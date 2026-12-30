/* ==========================================================================
   MioAgent — WebSocket client (protocol mirror-v1)
   - binary S→C frames: 16-byte big-endian header + JPEG payload
   - auth via Sec-WebSocket-Protocol or {type:"auth"} fallback
   - ping/pong heartbeat, quality, normalized input helpers
   ========================================================================== */

import {
  sanitizeId,
  sanitizeToken,
  isSubprotocolToken,
  sanitizeText,
  normalizeQuality,
  validateNavigateUrl,
} from '../utils/sanitize.js?v=20261230v134';

export const FRAME_HEADER_BYTES = 16;

/**
 * Parse the frozen 16-byte S→C binary header.
 * version u8 | codec u8 | width u16 | height u16 | seq u32 | tsMs u48 (big-endian)
 */
export function parseFrameHeader(buffer) {
  let view;
  if (buffer instanceof ArrayBuffer) {
    view = new DataView(buffer);
  } else if (ArrayBuffer.isView(buffer)) {
    view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } else {
    throw new TypeError('frame buffer must be an ArrayBuffer or view');
  }
  if (view.byteLength < FRAME_HEADER_BYTES) {
    throw new RangeError('frame is shorter than the 16-byte header');
  }
  const version = view.getUint8(0);
  const codec = view.getUint8(1);
  const width = view.getUint16(2, false);
  const height = view.getUint16(4, false);
  const frameSeq = view.getUint32(6, false);
  const tsHigh = view.getUint16(10, false);
  const tsLow = view.getUint32(12, false);
  const tsMs = tsHigh * 4294967296 + tsLow;
  return { version, codec, width, height, frameSeq, tsMs, headerBytes: FRAME_HEADER_BYTES };
}

function safeWsPath(wsPath, sessionId) {
  if (typeof wsPath === 'string' && /^\/ws\/mirror\/[A-Za-z0-9_.~-]{1,128}$/.test(wsPath)) {
    return wsPath;
  }
  return `/ws/mirror/${encodeURIComponent(sessionId)}`;
}

const MOUSE_EVENTS = new Set(['move', 'down', 'up', 'click', 'wheel']);
const MOUSE_BUTTONS = new Set(['left', 'middle', 'right']);
const KEY_EVENTS = new Set(['down', 'up', 'press']);

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

export class MirrorSocket {
  constructor({
    sessionId,
    token,
    wsPath,
    WebSocketImpl = globalThis.WebSocket,
    locationImpl = globalThis.location,
  } = {}) {
    this.sessionId = sanitizeId(sessionId);
    this.token = sanitizeToken(token);
    this.wsPath = safeWsPath(wsPath, this.sessionId);
    this.WebSocketImpl = WebSocketImpl;
    this.location = locationImpl;
    this.ws = null;
    this.state = 'idle';
    this.listeners = new Map();
    this.authViaProtocol = false;
    this.closedByUs = false;
    this.pingTimer = null;
    this.lastPingAt = 0;
    this.lastPongAt = 0;
    this.heartbeatMs = 15000;
    this.staleAfterMs = 45000;
  }

  on(type, handler) {
    if (typeof handler !== 'function') return () => {};
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
    return () => this.off(type, handler);
  }

  off(type, handler) {
    const set = this.listeners.get(type);
    if (set) set.delete(handler);
  }

  emit(type, detail) {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(detail);
      } catch (error) {
        console.error('[mirror-socket] listener failed', error);
      }
    }
  }

  setState(state) {
    this.state = state;
    this.emit('state', state);
  }

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === 1);
  }

  buildUrl() {
    const loc = this.location;
    if (!loc || !loc.host) throw new Error('无法确定 WebSocket 地址：缺少 location.host');
    const protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${loc.host}${this.wsPath}`;
  }

  connect() {
    if (!this.WebSocketImpl) throw new Error('当前环境不支持 WebSocket');
    if (!this.sessionId) throw new Error('缺少 sessionId，无法连接实时画面');
    if (!this.token) throw new Error('缺少访问令牌，无法连接实时画面');

    this.close(false);
    this.closedByUs = false;
    const protocols = ['mirror-v1'];
    this.authViaProtocol = isSubprotocolToken(this.token);
    if (this.authViaProtocol) protocols.push(`bearer.${this.token}`);

    const ws = new this.WebSocketImpl(this.buildUrl(), protocols);
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    this.setState('connecting');

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.lastPongAt = Date.now();
      this.setState('open');
      if (!this.authViaProtocol) this.send({ type: 'auth', token: this.token });
      this.startHeartbeat();
      this.emit('open');
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      this.handleMessage(event.data);
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.emit('socketError');
    });

    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      this.setState('closed');
      this.emit('close', {
        code: typeof event.code === 'number' ? event.code : 0,
        reason: typeof event.reason === 'string' ? event.reason : '',
        wasClean: event.wasClean === true,
        byUs: this.closedByUs,
      });
    });
  }

  close(code = 1000, reason = 'client closed') {
    this.closedByUs = true;
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(code, reason);
      } catch {
        /* ignore */
      }
    }
    this.setState('closed');
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.lastPongAt = Date.now();
    this.pingTimer = setInterval(() => {
      if (!this.isOpen()) return;
      this.lastPingAt = Date.now();
      this.send({ type: 'ping', ts: this.lastPingAt });
      if (Date.now() - this.lastPongAt > this.staleAfterMs) {
        this.emit('stale');
      }
    }, this.heartbeatMs);
  }

  stopHeartbeat() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  handleMessage(data) {
    if (typeof data === 'string') {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        this.emit('protocolError', { message: '收到无法解析的 JSON 文本消息' });
        return;
      }
      if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
        this.emit('protocolError', { message: '收到缺少 type 字段的 JSON 消息' });
        return;
      }
      if (message.type === 'pong') {
        const now = Date.now();
        this.lastPongAt = now;
        if (this.lastPingAt) {
          this.emit('latency', Math.max(0, now - this.lastPingAt));
        }
      }
      this.emit('json', message);
      return;
    }

    if (data instanceof ArrayBuffer) {
      this.handleBinary(data);
      return;
    }

    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      data
        .arrayBuffer()
        .then((buffer) => this.handleBinary(buffer))
        .catch(() => this.emit('protocolError', { message: '无法读取二进制帧' }));
      return;
    }

    this.emit('protocolError', { message: '收到未知类型的 WebSocket 消息' });
  }

  handleBinary(buffer) {
    try {
      const header = parseFrameHeader(buffer);
      if (header.version !== 1) {
        throw new Error(`不支持的帧版本 0x${header.version.toString(16)}`);
      }
      if (header.codec !== 1) {
        throw new Error(`不支持的帧编码 0x${header.codec.toString(16)}`);
      }
      if (buffer.byteLength <= FRAME_HEADER_BYTES) {
        throw new Error('帧不包含 JPEG 数据');
      }
      if (!header.width || !header.height) {
        throw new Error('帧尺寸无效');
      }
      const jpeg = new Uint8Array(buffer, FRAME_HEADER_BYTES);
      const blob = new Blob([jpeg], { type: 'image/jpeg' });
      this.emit('frame', {
        ...header,
        byteLength: jpeg.byteLength,
        blob,
      });
    } catch (error) {
      this.emit('protocolError', {
        message: `二进制帧解析失败：${error && error.message ? error.message : '未知错误'}`,
      });
    }
  }

  send(message) {
    if (!this.isOpen()) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  sendAuth(token) {
    const safe = sanitizeToken(token);
    if (!safe) return false;
    return this.send({ type: 'auth', token: safe });
  }

  setQuality(quality, customQuality) {
    const value = normalizeQuality(quality, 'normal');
    if (value === 'custom') {
      const n = Number(customQuality);
      if (!Number.isInteger(n) || n < 10 || n > 100) return false;
      return this.send({ type: 'set_quality', quality: 'custom', customQuality: n });
    }
    return this.send({ type: 'set_quality', quality: value });
  }

  mouse(event, x, y, extra = {}) {
    if (!MOUSE_EVENTS.has(event)) return false;
    const message = {
      type: 'mouse',
      event,
      x: Number(clamp01(x).toFixed(4)),
      y: Number(clamp01(y).toFixed(4)),
    };
    if (MOUSE_BUTTONS.has(extra.button)) message.button = extra.button;
    if (event === 'wheel') {
      const deltaX = Number(extra.deltaX);
      const deltaY = Number(extra.deltaY);
      message.deltaX = Number.isFinite(deltaX) ? Math.max(-4000, Math.min(4000, deltaX)) : 0;
      message.deltaY = Number.isFinite(deltaY) ? Math.max(-4000, Math.min(4000, deltaY)) : 0;
    }
    return this.send(message);
  }

  key(event, key, code, text, modifiers = 0) {
    if (!KEY_EVENTS.has(event)) return false;
    const message = {
      type: 'key',
      event,
      key: sanitizeText(key, 48),
      modifiers: Math.max(0, Math.min(15, Number(modifiers) || 0)),
    };
    if (!message.key) return false;
    if (code) message.code = sanitizeText(code, 48);
    if (text) message.text = sanitizeText(text, 16);
    return this.send(message);
  }

  text(value) {
    const text = sanitizeText(value, 512);
    if (!text) return false;
    return this.send({ type: 'text', text });
  }

  navigate(url) {
    const check = validateNavigateUrl(url);
    if (!check.ok) return false;
    return this.send({ type: 'navigate', url: check.url });
  }
}
