// Minimal Chrome DevTools Protocol client over our own RFC 6455 implementation.
// No external dependencies; supports request/response, CDP events, ping/pong
// and clean shutdown. All errors are surfaced to callers and logged by them.
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  FrameParser,
  OP,
  acceptKey,
  encodeClose,
  encodeFrame,
  generateKey,
} from './ws-codec.js';
import { logger } from './logger.js';

export class CdpError extends Error {
  constructor(message, code, method) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
    this.method = method;
  }
}

function formatHost(host) {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

export async function getCdpVersion(host, port, { timeoutMs = 1500 } = {}) {
  const response = await fetch(`http://${formatHost(host)}:${port}/json/version`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`CDP /json/version returned HTTP ${response.status}`);
  }
  return response.json();
}

export async function getCdpTarget(host, port, { timeoutMs = 4000 } = {}) {
  const base = `http://${formatHost(host)}:${port}`;
  let targets;
  try {
    const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    targets = await response.json();
  } catch (error) {
    throw new Error(`无法读取 CDP 目标列表：${error?.message || 'unknown error'}`);
  }
  if (!Array.isArray(targets)) targets = [];
  let target = null;
  // v42-tabs: if the user selected a specific tab, bind to it. Fall back to
  // the first page only when the preference is gone/stale.
  const preferredId = getPreferredCdpTarget(host, port);
  if (preferredId && Array.isArray(targets)) {
    target = targets.find((item) => item && item.type === 'page' && String(item.id) === String(preferredId)
      && item.webSocketDebuggerUrl) || null;
  }
  if (!target) {
    target = targets.find((item) => item && item.type === 'page' && item.webSocketDebuggerUrl);
  }

  if (!target) {
    try {
      const response = await fetch(`${base}/json/new?about:blank`, {
        method: 'PUT',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      target = await response.json();
    } catch (error) {
      throw new Error(`没有可用的 CDP page 目标，且创建新目标失败：${error?.message || 'unknown error'}`);
    }
  }
  if (!target || !target.webSocketDebuggerUrl) {
    throw new Error('CDP 没有返回 page 目标的 webSocketDebuggerUrl');
  }
  const parsed = new URL(target.webSocketDebuggerUrl);
  return {
    target,
    wsUrl: `ws://${formatHost(host)}:${port}${parsed.pathname}${parsed.search}`,
  };
}

// v42-tabs: list EVERY page target (one browser tab/window each). getCdpTarget()
// only picks the first page; the tab strip needs them all so the user can see
// and switch between the whole browser's pages.
export async function listCdpPageTargets(host, port, { timeoutMs = 4000 } = {}) {
  const base = `http://${formatHost(host)}:${port}`;
  let targets;
  try {
    const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    targets = await response.json();
  } catch (error) {
    throw new Error(`无法读取 CDP 目标列表：${error?.message || 'unknown error'}`);
  }
  return (Array.isArray(targets) ? targets : []).filter((item) => item && item.type === 'page');
}

// v42-tabs: per-host preferred target. server.js records the tab the user is
// looking at so every fresh CDP attachment (reconnect, navigate, screencast)
// binds to the SAME tab instead of silently falling back to the first page.
const preferredTargets = new Map();
function targetKey(host, port) {
  return `${host}:${port}`;
}
export function setPreferredCdpTarget(host, port, targetId) {
  if (!targetId) return;
  preferredTargets.set(targetKey(host, port), String(targetId));
}
export function clearPreferredCdpTarget(host, port) {
  preferredTargets.delete(targetKey(host, port));
}
export function getPreferredCdpTarget(host, port) {
  return preferredTargets.get(targetKey(host, port)) || null;
}

export function cdpTargetWsUrl(target, host, port) {
  if (!target) return null;
  const raw = target.webSocketDebuggerUrl;
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = new URL(raw);
      return `ws://${formatHost(host)}:${port}${parsed.pathname}${parsed.search}`;
    } catch {
      // fall through to the id-based endpoint
    }
  }
  if (target.id) {
    return `ws://${formatHost(host)}:${port}/devtools/page/${encodeURIComponent(target.id)}`;
  }
  return null;
}

// v42-tabs: best-effort native browser CDP helpers built on the DevTools HTTP
// endpoints. They need no browser-level websocket and work with any Chrome.
export async function activateCdpTarget(host, port, targetId, { timeoutMs = 4000 } = {}) {
  const base = `http://${formatHost(host)}:${port}`;
  const response = await fetch(`${base}/json/activate/${encodeURIComponent(targetId)}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  return response.ok;
}

export async function createCdpTarget(host, port, url = 'about:blank', { timeoutMs = 5000 } = {}) {
  const base = `http://${formatHost(host)}:${port}`;
  const endpoint = `${base}/json/new?${encodeURIComponent(url)}`;
  const response = await fetch(endpoint, {
    method: 'PUT',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`创建新标签页失败：HTTP ${response.status}`);
  return response.json();
}

export async function closeCdpTarget(host, port, targetId, { timeoutMs = 4000 } = {}) {
  const base = `http://${formatHost(host)}:${port}`;
  const response = await fetch(`${base}/json/close/${encodeURIComponent(targetId)}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  return response.ok;
}

export function summarizeTab(target, activeId) {
  if (!target) return null;
  const title = typeof target.title === 'string' && target.title.trim() ? target.title : '(无标题)';
  return {
    id: String(target.id || ''),
    title: title.slice(0, 200),
    url: typeof target.url === 'string' ? target.url.slice(0, 2000) : '',
    type: target.type === 'page' ? 'page' : String(target.type || 'page'),
    active: Boolean(activeId && String(target.id) === String(activeId)),
  };
}

export class CdpClient extends EventEmitter {
  static async connect(wsUrl, { timeoutMs = 8000 } = {}) {
    const url = new URL(wsUrl);
    if (url.protocol !== 'ws:') throw new Error('CdpClient 仅支持 ws://');
    const key = generateKey();
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || 80);
    const path = `${url.pathname}${url.search}`;

    const upgraded = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      const request = http.request(
        {
          host,
          port,
          path,
          method: 'GET',
          agent: false,
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': key,
            'Sec-WebSocket-Version': '13',
          },
        },
        (response) => {
          response.resume();
          finish(reject, new Error(`CDP WebSocket 握手被拒绝：HTTP ${response.statusCode}`));
        },
      );
      request.on('upgrade', (response, socket, head) => {
        if (response.statusCode !== 101) {
          socket.destroy();
          finish(reject, new Error(`CDP WebSocket 握手状态异常：HTTP ${response.statusCode}`));
          return;
        }
        if (response.headers['sec-websocket-accept'] !== acceptKey(key)) {
          socket.destroy();
          finish(reject, new Error('CDP WebSocket 握手 Sec-WebSocket-Accept 不匹配'));
          return;
        }
        socket.setNoDelay?.(true);
        finish(resolve, { socket, head });
      });
      request.on('error', (error) => finish(reject, error));
      request.on('timeout', () => {
        request.destroy(new Error('CDP WebSocket 握手超时'));
      });
      request.setTimeout(timeoutMs);
      request.end();
    });

    return new CdpClient(upgraded.socket, upgraded.head);
  }

  constructor(socket, head) {
    super();
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.closing = false;
    this.parser = new FrameParser({
      requireMask: false,
      maxMessageBytes: 32 * 1024 * 1024,
      onFrame: (frame) => this.handleFrame(frame),
      onError: (code, reason) => {
        logger.warn('[cdp] WebSocket protocol error', { code, reason });
        this.close(1002, reason);
      },
    });
    socket.on('data', (chunk) => this.parser.push(chunk));
    socket.on('close', () => this.handleSocketClose());
    socket.on('error', (error) => {
      logger.warn('[cdp] socket error', error?.message || String(error));
      this.handleSocketClose();
    });
    if (head && head.length > 0) this.parser.push(head);
  }

  handleFrame(frame) {
    if (frame.opcode === OP.TEXT) {
      let message;
      try {
        message = JSON.parse(frame.text);
      } catch {
        logger.warn('[cdp] received invalid JSON from browser');
        return;
      }
      if (message && Object.prototype.hasOwnProperty.call(message, 'id')) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(
            new CdpError(
              message.error.message || 'CDP command failed',
              message.error.code,
              pending.method,
            ),
          );
        } else {
          pending.resolve(message.result ?? {});
        }
        return;
      }
      if (message && typeof message.method === 'string') {
        const params = message.params ?? {};
        // v77: flattened sessions (Target.setAutoAttach flatten:true) carry a
        // top-level sessionId. Emit both the legacy method event and a
        // session-tagged event so the URL guard can tell targets apart.
        if (typeof message.sessionId === 'string' && message.sessionId) {
          this.emit('cdp:session-event', {
            sessionId: message.sessionId,
            method: message.method,
            params,
          });
        }
        this.emit(message.method, params);
      }
      return;
    }
    if (frame.opcode === OP.BINARY) {
      logger.warn('[cdp] unexpected binary frame from browser');
      return;
    }
    if (frame.opcode === OP.PING) {
      this.writeFrame(encodeFrame(OP.PONG, frame.data, { mask: true }));
      return;
    }
    if (frame.opcode === OP.CLOSE) {
      if (!this.closing) this.writeFrame(encodeClose(frame.code || 1000, ''));
      this.socket.end();
      this.handleSocketClose();
      return;
    }
  }

  writeFrame(buffer) {
    if (this.closed) return false;
    try {
      this.socket.write(buffer);
      return true;
    } catch (error) {
      logger.warn('[cdp] write failed', error?.message || String(error));
      return false;
    }
  }

  send(method, params = {}, { timeoutMs = 10000, sessionId } = {}) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = this.nextId;
    this.nextId += 1;
    // v77: flattened child sessions (iframes/workers/popups) are addressed by
    // attaching the CDP sessionId to the command envelope.
    const envelope = { id, method, params };
    if (sessionId) envelope.sessionId = sessionId;
    const payload = JSON.stringify(envelope);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      if (!this.writeFrame(encodeFrame(OP.TEXT, payload, { mask: true }))) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 写入失败`));
      }
    });
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    if (!this.closing) {
      this.closing = true;
      this.writeFrame(encodeClose(code, reason));
    }
    try {
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
  }

  destroy() {
    this.closing = true;
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    this.handleSocketClose();
  }

  handleSocketClose() {
    if (this.closed) return;
    this.closed = true;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`CDP 连接已关闭（${pending.method}）`));
      this.pending.delete(id);
    }
    this.emit('close');
  }
}
