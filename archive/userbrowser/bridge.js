#!/usr/bin/env node
// bridge.js — local, zero-dependency bridge between the userbrowser MCP server
// and the UserBrowser browser extension.
//
//   MCP server --HTTP JSON--> bridge --WebSocket--> extension --> user's tabs
//
// Endpoints (bound to 127.0.0.1 by default):
//   GET  /health           liveness probe (no auth, no state)
//   GET  /status           {connected, control, extension, activeTab, ...}
//   POST /command          {tool, args, timeoutMs?} -> {ok, data} | {ok:false, error}
//   GET  /audit            recent audit entries (tool/origin/ok only — no page data)
//   WS   /ws[?token=...]   extension connection (one at a time; newest wins)
//
// The WebSocket frame codec below is a small RFC 6455 subset (text, ping,
// pong, close, fragmentation) implemented directly, so this file can be
// copied into another project without importing the kernel / mirror-gateway.
//
// Privacy: cookies / login state never leave the user's browser. Page text and
// screenshots only live in this process's memory while a command is in flight.
// The audit ring records tool + origin + outcome + duration, never page text.
//
// Env:
//   USERBROWSER_BRIDGE_HOST       default 127.0.0.1
//   USERBROWSER_BRIDGE_PORT       default 8798 (0 = pick a free port, printed on start)
//   USERBROWSER_BRIDGE_TOKEN      optional shared token (extension ?token=, HTTP x-userbrowser-token)
//   USERBROWSER_TIMEOUT_MS        default per-command timeout when the caller omits one (default 15000)
//
// Run: node archive/userbrowser/bridge.js

import http from 'node:http';
import crypto from 'node:crypto';

const BRIDGE_NAME = 'userbrowser-bridge';
const BRIDGE_VERSION = '0.1.0';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const HOST = process.env.USERBROWSER_BRIDGE_HOST || '127.0.0.1';
const TOKEN = typeof process.env.USERBROWSER_BRIDGE_TOKEN === 'string'
  ? process.env.USERBROWSER_BRIDGE_TOKEN.trim()
  : '';
const DEFAULT_TIMEOUT_MS = clampInt(process.env.USERBROWSER_TIMEOUT_MS, 15000, 100, 120000);
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WS_PAYLOAD = 8 * 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 20000;
const AUDIT_RING_SIZE = 200;
const STARTED_AT = Date.now();
const KNOWN_TOOLS = new Set(['tabs', 'open', 'navigate', 'read', 'click', 'type', 'scroll', 'screenshot']);
const CONTROL_VALUES = new Set(['ai', 'user', 'none']);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clampPort(raw, fallback) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return fallback;
  return n;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(value, max = 2000) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function safeMessage(error) {
  let message = error && error.message ? String(error.message) : String(error);
  message = message.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  return message.slice(0, 1000);
}

// Audit only ever sees the origin (scheme + host + port), never path, query,
// title, page text, cookies or tokens. Empty when the URL is not parseable.
function originOf(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const u = new URL(url);
    return u.origin === 'null' ? '' : u.origin;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// State: all of it is in-memory. One extension connection at a time.
// ---------------------------------------------------------------------------

const state = {
  conn: null,            // active extension WebSocket connection (or null)
  connected: false,      // true only after the extension sent `hello`
  control: 'none',       // 'none' (no extension) | 'user' | 'ai'
  extension: null,       // { name, version, connectedAt }
  activeTab: null,       // { id, url, title } of the extension's active tab
  tabsCount: null,
};

const pending = new Map(); // command id -> { resolve, timer, tool, startedAt, origin }
let seq = 0;

const auditRing = [];
function audit(entry) {
  const record = {
    ts: new Date().toISOString(),
    ...entry,
  };
  auditRing.push(record);
  if (auditRing.length > AUDIT_RING_SIZE) auditRing.shift();
  const parts = ['[bridge] audit'];
  if (record.tool) parts.push(`tool=${record.tool}`);
  if (record.origin) parts.push(`origin=${record.origin}`);
  if (record.control) parts.push(`control=${record.control}`);
  if (record.ok !== undefined) parts.push(`ok=${record.ok}`);
  if (record.code) parts.push(`code=${record.code}`);
  if (record.ms !== undefined) parts.push(`ms=${record.ms}`);
  process.stderr.write(`${parts.join(' ')}\n`);
}

function normalizeTab(tab) {
  if (!isPlainObject(tab)) return null;
  const id = Number.isInteger(tab.id) ? tab.id : null;
  if (id === null) return null;
  return {
    id,
    title: str(tab.title, 500),
    url: str(tab.url, 2048),
  };
}

function statusPayload() {
  return {
    ok: true,
    bridge: { name: BRIDGE_NAME, version: BRIDGE_VERSION, uptimeMs: Date.now() - STARTED_AT },
    connected: state.connected === true,
    control: CONTROL_VALUES.has(state.control) ? state.control : 'none',
    extension: state.extension,
    activeTab: state.activeTab,
    tabsCount: Number.isInteger(state.tabsCount) ? state.tabsCount : null,
    pendingCommands: pending.size,
  };
}

// ---------------------------------------------------------------------------
// WebSocket framing (RFC 6455 subset)
// ---------------------------------------------------------------------------

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function sendFrame(conn, opcode, payload) {
  if (!conn || conn.closed || conn.socket.destroyed) return false;
  try {
    conn.socket.write(encodeFrame(opcode, payload));
    return true;
  } catch {
    return false;
  }
}

function sendJsonFrame(conn, obj) {
  return sendFrame(conn, 0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
}

function sendCloseFrame(conn, code, reason) {
  if (!conn || conn.closed || conn.socket.destroyed) return;
  const reasonBuf = Buffer.from(str(reason, 123), 'utf8');
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  sendFrame(conn, 0x8, payload);
}

function safeCloseSocket(socket) {
  try { socket.end(); } catch { /* ignore */ }
  setTimeout(() => {
    try { socket.destroy(); } catch { /* ignore */ }
  }, 500).unref?.();
}

function createConnection(socket) {
  const conn = {
    socket,
    buf: Buffer.alloc(0),
    closed: false,
    helloReceived: false,
    fragments: null,
    fragOpcode: 0x1,
    fragSize: 0,
  };
  socket.on('data', (chunk) => onSocketData(conn, chunk));
  socket.on('close', () => onConnClosed(conn));
  socket.on('end', () => onConnClosed(conn));
  socket.on('error', () => onConnClosed(conn));
  return conn;
}

function dropConnection(conn, code, reason) {
  if (conn.closed) return;
  sendCloseFrame(conn, code, reason);
  safeCloseSocket(conn.socket);
  onConnClosed(conn);
}

function onSocketData(conn, chunk) {
  if (conn.closed || !chunk || chunk.length === 0) return;
  conn.buf = conn.buf.length ? Buffer.concat([conn.buf, chunk]) : chunk;
  while (!conn.closed) {
    const buf = conn.buf;
    if (buf.length < 2) return;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(MAX_WS_PAYLOAD)) {
        dropConnection(conn, 1009, 'message too large');
        return;
      }
      len = Number(big);
      offset = 10;
    }
    if (len > MAX_WS_PAYLOAD) {
      dropConnection(conn, 1009, 'message too large');
      return;
    }
    // RFC 6455: every frame sent by a client MUST be masked.
    if (!masked) {
      dropConnection(conn, 1002, 'client frames must be masked');
      return;
    }
    if (buf.length < offset + 4 + len) return; // wait for the rest of the frame
    const mask = buf.subarray(offset, offset + 4);
    const payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) payload[i] = buf[offset + 4 + i] ^ mask[i & 3];
    conn.buf = buf.subarray(offset + 4 + len);
    handleFrame(conn, fin, opcode, payload);
  }
}

function handleFrame(conn, fin, opcode, payload) {
  switch (opcode) {
    case 0x8: { // close
      let code = 1000;
      if (payload.length >= 2) {
        const parsed = payload.readUInt16BE(0);
        if (Number.isInteger(parsed) && parsed !== 1005) code = parsed;
      }
      if (!conn.closed) {
        sendCloseFrame(conn, code, '');
        safeCloseSocket(conn.socket);
      }
      onConnClosed(conn);
      return;
    }
    case 0x9: // ping -> pong
      sendFrame(conn, 0xA, payload);
      return;
    case 0xA: // pong
      return;
    case 0x1: // text
    case 0x2: // binary (unsupported)
      if (fin) {
        if (opcode === 0x1) handleTextMessage(conn, payload);
        return;
      }
      conn.fragments = [payload];
      conn.fragOpcode = opcode;
      conn.fragSize = payload.length;
      return;
    case 0x0: { // continuation
      if (!conn.fragments) {
        dropConnection(conn, 1002, 'unexpected continuation frame');
        return;
      }
      conn.fragSize += payload.length;
      if (conn.fragSize > MAX_WS_PAYLOAD) {
        dropConnection(conn, 1009, 'message too large');
        return;
      }
      conn.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(conn.fragments);
        const op = conn.fragOpcode;
        conn.fragments = null;
        conn.fragOpcode = 0x1;
        conn.fragSize = 0;
        if (op === 0x1) handleTextMessage(conn, full);
      }
      return;
    }
    default:
      dropConnection(conn, 1002, 'unsupported opcode');
  }
}

// ---------------------------------------------------------------------------
// Extension protocol
// ---------------------------------------------------------------------------

function handleTextMessage(conn, payload) {
  let message;
  try {
    message = JSON.parse(payload.toString('utf8'));
  } catch {
    return; // ignore malformed frame; do not crash the bridge
  }
  if (!isPlainObject(message) || typeof message.type !== 'string') return;
  switch (message.type) {
    case 'hello': {
      conn.helloReceived = true;
      state.connected = true;
      // A connected extension is always either user- or ai-controlled.
      state.control = message.control === 'ai' ? 'ai' : 'user';
      state.extension = {
        name: str(message.name, 100) || 'userbrowser-extension',
        version: str(message.version, 40) || '0',
        connectedAt: new Date().toISOString(),
      };
      state.activeTab = normalizeTab(message.activeTab);
      state.tabsCount = Number.isInteger(message.tabsCount) ? message.tabsCount : null;
      sendJsonFrame(conn, { type: 'hello-ack', control: state.control });
      audit({ tool: 'hello', ok: true, control: state.control });
      return;
    }
    case 'control': {
      if (!conn.helloReceived) return;
      const next = message.control === 'ai' ? 'ai' : 'user';
      if (next === state.control) return;
      state.control = next;
      audit({ tool: 'control', ok: true, control: next });
      // In-flight commands are allowed to finish; new commands are rejected
      // immediately by /command because control !== 'ai'.
      return;
    }
    case 'state': {
      if (!conn.helloReceived) return;
      if (message.control === 'ai' || message.control === 'user') state.control = message.control;
      if (message.activeTab !== undefined) state.activeTab = normalizeTab(message.activeTab);
      if (Number.isInteger(message.tabsCount)) state.tabsCount = message.tabsCount;
      return;
    }
    case 'result': {
      const id = typeof message.id === 'string' ? message.id : '';
      const waiter = pending.get(id);
      if (!waiter) return; // late result after a timeout — ignore
      pending.delete(id);
      clearTimeout(waiter.timer);
      let response;
      if (message.ok === true) {
        response = { ok: true, data: isPlainObject(message.data) ? message.data : {} };
      } else {
        const err = isPlainObject(message.error) ? message.error : {};
        response = {
          ok: false,
          error: {
            code: str(err.code, 100) || 'EXTENSION_ERROR',
            message: str(err.message, 1000) || '扩展执行失败',
          },
        };
      }
      waiter.resolve(response);
      audit({
        tool: waiter.tool,
        origin: waiter.origin,
        ok: response.ok,
        code: response.ok ? undefined : response.error.code,
        ms: Date.now() - waiter.startedAt,
      });
      return;
    }
    case 'heartbeat':
      sendJsonFrame(conn, { type: 'heartbeat-ack' });
      return;
    case 'pong':
    default:
      return;
  }
}

function rejectAllPending(code, message) {
  for (const [id, waiter] of pending) {
    pending.delete(id);
    clearTimeout(waiter.timer);
    waiter.resolve({ ok: false, error: { code, message } });
    audit({
      tool: waiter.tool,
      origin: waiter.origin,
      ok: false,
      code,
      ms: Date.now() - waiter.startedAt,
    });
  }
}

function onConnClosed(conn) {
  if (conn.closed) return;
  conn.closed = true;
  conn.fragments = null;
  if (state.conn !== conn) return; // replaced or already detached
  const wasConnected = state.connected;
  state.conn = null;
  state.connected = false;
  state.control = 'none';
  state.extension = null;
  state.activeTab = null;
  state.tabsCount = null;
  if (wasConnected) audit({ tool: 'disconnect', ok: true });
  rejectAllPending('NO_USERBROWSER', '浏览器扩展连接已断开（浏览器/扩展被关闭，或扩展正在重连）');
}

function attachConnection(conn) {
  const old = state.conn;
  state.conn = conn;
  if (old && old !== conn) {
    // One extension at a time: the newest connection wins, so a reloaded
    // extension can reconnect without waiting for the old socket's timeout.
    rejectAllPending('NO_USERBROWSER', '扩展连接被新的连接替换');
    state.connected = false;
    state.control = 'none';
    state.extension = null;
    state.activeTab = null;
    state.tabsCount = null;
    sendCloseFrame(old, 4001, 'replaced by a newer extension connection');
    safeCloseSocket(old.socket);
    onConnClosed(old);
  }
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    try { res.destroy(); } catch { /* ignore */ }
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        const error = new Error('body too large');
        error.code = 'TOO_LARGE';
        reject(error);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

async function handleCommandRequest(req, res, body) {
  const tool = typeof body.tool === 'string' ? body.tool : '';
  const args = isPlainObject(body.args) ? body.args : {};
  const timeoutMs = clampInt(body.timeoutMs, DEFAULT_TIMEOUT_MS, 100, 120000);
  const origin = originOf(args.url) || originOf(state.activeTab && state.activeTab.url);
  const startedAt = Date.now();

  const reject = (code, message) => {
    audit({ tool: tool || '?', origin, ok: false, code, ms: Date.now() - startedAt });
    sendJson(res, 200, { ok: false, error: { code, message } });
  };

  if (!KNOWN_TOOLS.has(tool)) {
    return reject('INVALID_ARGUMENT', `未知的桥接工具：${tool || '(空)'}`);
  }
  if (!state.connected || !state.conn || !state.conn.helloReceived) {
    return reject('NO_USERBROWSER', '浏览器扩展尚未连接本地 bridge；请用户打开浏览器并启用 UserBrowser 扩展');
  }
  if (state.control !== 'ai') {
    return reject('USER_CONTROLLING', '当前控制权在用户手中（control=user），AI 不能操作；请等待用户交还控制权');
  }

  const id = `cmd-${++seq}-${crypto.randomBytes(4).toString('hex')}`;
  const response = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      audit({ tool, origin, ok: false, code: 'TIMEOUT', ms: Date.now() - startedAt });
      resolve({
        ok: false,
        error: { code: 'TIMEOUT', message: `扩展在 ${timeoutMs}ms 内没有返回结果（命令 ${tool}）` },
      });
    }, timeoutMs);
    pending.set(id, { resolve, timer, tool, startedAt, origin });
    const sent = sendJsonFrame(state.conn, { type: 'command', id, tool, args });
    if (!sent) {
      pending.delete(id);
      clearTimeout(timer);
      audit({ tool, origin, ok: false, code: 'NO_USERBROWSER', ms: Date.now() - startedAt });
      resolve({ ok: false, error: { code: 'NO_USERBROWSER', message: '浏览器扩展连接不可用' } });
    }
  });
  sendJson(res, 200, response);
}

async function handleHttp(req, res) {
  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: '非法 URL' } });
  }

  // Browser pages must never be able to drive the bridge (CSRF / CSWSH).
  // Only the extension (chrome-extension://) and non-browser local clients
  // (no Origin header, e.g. the MCP server / tests) are accepted.
  const origin = req.headers.origin;
  if (origin && !String(origin).startsWith('chrome-extension://')) {
    return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '不接受网页来源的请求' } });
  }
  if (req.method === 'OPTIONS') {
    return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '不提供 CORS' } });
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, { ok: true, name: BRIDGE_NAME, version: BRIDGE_VERSION });
  }

  if (TOKEN) {
    const provided = req.headers['x-userbrowser-token'];
    if (typeof provided !== 'string' || provided !== TOKEN) {
      return sendJson(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: '缺少或错误的 x-userbrowser-token' } });
    }
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    return sendJson(res, 200, statusPayload());
  }
  if (req.method === 'GET' && url.pathname === '/audit') {
    return sendJson(res, 200, { ok: true, entries: auditRing.slice(-100) });
  }
  if (req.method === 'POST' && url.pathname === '/command') {
    // Requiring JSON forces a CORS preflight from web pages; we never answer
    // preflights with CORS headers, so a page cannot send this request.
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return sendJson(res, 415, { ok: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type 必须是 application/json' } });
    }
    let raw;
    try {
      raw = await readBody(req, MAX_BODY_BYTES);
    } catch (error) {
      if (error && error.code === 'TOO_LARGE') {
        return sendJson(res, 413, { ok: false, error: { code: 'INVALID_ARGUMENT', message: '请求体过大' } });
      }
      return sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: safeMessage(error) } });
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { ok: false, error: { code: 'INVALID_ARGUMENT', message: '请求体不是合法 JSON' } });
    }
    if (!isPlainObject(body)) {
      return sendJson(res, 400, { ok: false, error: { code: 'INVALID_ARGUMENT', message: '请求体必须是 JSON 对象' } });
    }
    return handleCommandRequest(req, res, body);
  }
  return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `未知端点：${req.method} ${url.pathname}` } });
}

const server = http.createServer((req, res) => {
  handleHttp(req, res).catch((error) => {
    sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: `bridge 内部错误：${safeMessage(error)}` } });
  });
});

function rejectUpgrade(socket, status, code, message) {
  const body = JSON.stringify({ ok: false, error: { code, message } });
  const head = `HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}\r\n`
    + 'Content-Type: application/json; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n`
    + 'Connection: close\r\n\r\n';
  try { socket.end(head + body); } catch { /* ignore */ }
  setTimeout(() => {
    try { socket.destroy(); } catch { /* ignore */ }
  }, 500).unref?.();
}

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => { /* handled by close */ });
  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return rejectUpgrade(socket, 400, 'BAD_REQUEST', '非法 URL');
  }
  if (url.pathname !== '/ws') {
    return rejectUpgrade(socket, 404, 'NOT_FOUND', 'WebSocket 端点只有 /ws');
  }
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    return rejectUpgrade(socket, 400, 'BAD_REQUEST', '需要 WebSocket 升级');
  }
  const key = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : '';
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key)) {
    return rejectUpgrade(socket, 400, 'BAD_REQUEST', 'Sec-WebSocket-Key 缺失或非法');
  }
  if (String(req.headers['sec-websocket-version'] || '') !== '13') {
    return rejectUpgrade(socket, 426, 'UPGRADE_REQUIRED', '需要 Sec-WebSocket-Version: 13');
  }
  const origin = req.headers.origin;
  if (origin && !String(origin).startsWith('chrome-extension://')) {
    return rejectUpgrade(socket, 403, 'FORBIDDEN', '只接受浏览器扩展的 WebSocket 连接（拒绝网页 Origin）');
  }
  if (TOKEN && url.searchParams.get('token') !== TOKEN) {
    return rejectUpgrade(socket, 401, 'UNAUTHORIZED', 'bridge token 不匹配');
  }

  const accept = wsAccept(key);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n`
    + '\r\n',
  );
  const conn = createConnection(socket);
  attachConnection(conn);
  audit({ tool: 'connect', ok: true });
  if (head && head.length) onSocketData(conn, head);
});

// Application-level heartbeat keeps Chrome MV3's service worker alive while
// the WebSocket is open (Chrome 116+ extends the lifetime on WS activity).
const heartbeatTimer = setInterval(() => {
  const conn = state.conn;
  if (!conn || conn.closed) return;
  sendJsonFrame(conn, { type: 'ping', ts: Date.now() });
}, HEARTBEAT_INTERVAL_MS);
heartbeatTimer.unref?.();

// ---------------------------------------------------------------------------
// Start / stop
// ---------------------------------------------------------------------------

function shutdown() {
  clearInterval(heartbeatTimer);
  const conn = state.conn;
  if (conn) {
    sendCloseFrame(conn, 1001, 'bridge shutting down');
    safeCloseSocket(conn.socket);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref?.();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.on('error', (error) => {
  process.stderr.write(`[bridge] listen error: ${safeMessage(error)}\n`);
  process.exit(1);
});

server.listen(clampPort(process.env.USERBROWSER_BRIDGE_PORT, 8798), HOST, () => {
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : clampPort(process.env.USERBROWSER_BRIDGE_PORT, 8798);
  process.stderr.write(
    `[bridge] ${BRIDGE_NAME} v${BRIDGE_VERSION} listening http://${HOST}:${port} (ws: /ws${TOKEN ? ', token required' : ', no token'})\n`,
  );
});
