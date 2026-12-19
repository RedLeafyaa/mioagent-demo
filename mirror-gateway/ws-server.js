// WebSocket endpoint /ws/mirror/:sessionId.
// Handshake + Origin (CSWSH) + HMAC token auth (Sec-WebSocket-Protocol
// `bearer.<token>` or an `auth` message within 5s) + input dispatch.
import { FrameParser, OP, acceptKey, encodeClose, encodeFrame, isValidClientKey } from './ws-codec.js';
import { verifyToken, isOriginAllowed, parseBearerToken } from './auth.js';
import { clamp01, validateText, validateUrl, UrlValidationError } from './input-validator.js';
import { validateQuality } from './quality.js';
import { logger } from './logger.js';

const AUTH_TIMEOUT_MS = 5000;
const INPUT_TYPES = new Set(['mouse', 'key', 'text', 'navigate']);
const MOUSE_EVENTS = new Set(['move', 'down', 'up', 'click', 'wheel']);
const MOUSE_BUTTONS = new Set(['left', 'right', 'middle', 'none', 'back', 'forward']);
const KEY_EVENTS = new Set(['down', 'up', 'press']);
// v4.2 — the input channel uses a paced FIFO, never a drop + RATE_LIMITED
// error. 600 inputs/s (~1.7ms apart) is far above any real human or agent
// input rate; it only bounds CPU/CDP load under a misbehaving client. Excess
// `mouse.move` frames are coalesced (latest wins) so a flood cannot grow the
// queue without bound, while every discrete click/key/text/navigate is kept
// and executed in order — back-pressure becomes invisible to the caller.
const INPUT_RATE_PER_SEC = 600;
const INPUT_MIN_INTERVAL_MS = 1000 / INPUT_RATE_PER_SEC;
const INPUT_QUEUE_MAX = 2000;
const INPUT_MOVE_COALESCE_AT = 32;

const STATUS_TEXT = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  426: 'Upgrade Required',
};

function rejectUpgrade(socket, status, body, extraHeaders = '') {
  try {
    socket.on('error', () => {});
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const head =
      `HTTP/1.1 ${status} ${STATUS_TEXT[status] || 'Error'}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${data.length}\r\n` +
      'Cache-Control: no-store\r\n' +
      'Connection: close\r\n' +
      extraHeaders +
      '\r\n';
    socket.write(head);
    socket.write(data);
    socket.end();
  } catch {
    socket.destroy();
  }
}

export class WsConnection {
  constructor(socket, { onMessage, onClose } = {}) {
    this.socket = socket;
    this.onMessage = onMessage || (() => {});
    this.onClose = onClose || (() => {});
    this.closed = false;
    this.closing = false;
    this.closeTimer = null;
    this.parser = new FrameParser({
      requireMask: true,
      onFrame: (frame) => this.handleFrame(frame),
      onError: (code, reason) => {
        this.log?.('[ws] protocol error', { code, reason });
        this.close(code, reason);
      },
    });
    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this.parser.push(chunk));
    socket.on('end', () => this.handleSocketClose());
    socket.on('close', () => this.handleSocketClose());
    socket.on('error', (error) => {
      logger.debug('[ws] socket error', error?.message || String(error));
      this.handleSocketClose();
    });
  }

  start(head) {
    if (head && head.length > 0) this.parser.push(head);
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0;
  }

  get isOpen() {
    return !this.closed && !this.closing && this.socket.writable;
  }

  sendFrame(buffer) {
    if (!this.isOpen) return false;
    try {
      this.socket.write(buffer);
      return true;
    } catch (error) {
      logger.debug('[ws] write failed', error?.message || String(error));
      this.handleSocketClose();
      return false;
    }
  }

  sendJson(value) {
    return this.sendFrame(encodeFrame(OP.TEXT, JSON.stringify(value)));
  }

  sendBinary(buffer) {
    return this.sendFrame(encodeFrame(OP.BINARY, buffer));
  }

  close(code = 1000, reason = '') {
    if (this.closed || this.closing) return;
    this.closing = true;
    try {
      this.socket.write(encodeClose(code, reason));
      this.socket.end();
    } catch {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
    }
    this.closeTimer = setTimeout(() => {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
    }, 1500);
    this.closeTimer.unref?.();
  }

  handleFrame(frame) {
    if (frame.opcode === OP.TEXT) {
      let message;
      try {
        message = JSON.parse(frame.text);
      } catch {
        this.sendJson({
          type: 'error',
          code: 'BAD_JSON',
          message: '消息不是合法 JSON',
          recoverable: true,
        });
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        this.sendJson({
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: '消息必须是 JSON 对象',
          recoverable: true,
        });
        return;
      }
      try {
        const result = this.onMessage(message);
        if (result && typeof result.catch === 'function') {
          result.catch((error) => {
            logger.error('[ws] message handler failed', error);
            this.sendJson({
              type: 'error',
              code: 'INTERNAL_ERROR',
              message: '消息处理失败',
              recoverable: true,
            });
          });
        }
      } catch (error) {
        logger.error('[ws] message handler threw', error);
        this.sendJson({
          type: 'error',
          code: 'INTERNAL_ERROR',
          message: '消息处理失败',
          recoverable: true,
        });
      }
      return;
    }
    if (frame.opcode === OP.BINARY) {
      this.sendJson({
        type: 'error',
        code: 'UNSUPPORTED_FRAME',
        message: '仅支持 JSON 文本消息',
        recoverable: true,
      });
      return;
    }
    if (frame.opcode === OP.PING) {
      this.sendFrame(encodeFrame(OP.PONG, frame.data));
      return;
    }
    if (frame.opcode === OP.PONG) return;
    if (frame.opcode === OP.CLOSE) {
      if (!this.closing) {
        const code = frame.code === 1005 || !Number.isInteger(frame.code) ? 1000 : frame.code;
        try {
          this.socket.write(encodeClose(code, ''));
          this.socket.end();
        } catch {
          // ignore
        }
      }
      this.handleSocketClose();
    }
  }

  handleSocketClose() {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    try {
      if (!this.socket.destroyed) this.socket.end();
    } catch {
      // ignore
    }
    try {
      this.onClose();
    } catch (error) {
      logger.error('[ws] close handler failed', error);
    }
  }
}

function parseSubprotocols(header) {
  if (typeof header !== 'string' || !header) return [];
  return header.split(',').map((item) => item.trim()).filter(Boolean);
}

export function createWsGateway({
  server,
  manager,
  onAuthenticated,
  log = logger,
  authTimeoutMs = AUTH_TIMEOUT_MS,
  resolveControlIdentity,
}) {
  const connectionsBySession = new Map();
  const allConnections = new Set();
  // Conversation-scoped control channel: browser-less agent events and
  // sandbox approval cards are delivered here (no MirrorSocket exists yet).
  const controlConnections = new Set();
  // v71-perf: owner-scoped index. broadcastControl used to walk every control
  // connection on every event (O(all connections) per event); this index makes
  // delivery O(connections of that owner+conversation) instead.
  const controlByOwner = new Map();
  let shuttingDown = false;

  function controlOwnerKey(conversationId, tenantId, userId) {
    return `${conversationId}\u0000${tenantId}\u0000${userId}`;
  }

  function addControlConnection(state) {
    controlConnections.add(state);
    const identity = state.identity || {};
    if (typeof identity.tenantId !== 'string' || !identity.tenantId
      || typeof identity.userId !== 'string' || !identity.userId) return;
    const key = controlOwnerKey(state.conversationId, identity.tenantId, identity.userId);
    let set = controlByOwner.get(key);
    if (!set) {
      set = new Set();
      controlByOwner.set(key, set);
    }
    set.add(state);
  }

  function removeControlConnection(state) {
    controlConnections.delete(state);
    const identity = state.identity || {};
    if (typeof identity.tenantId !== 'string' || !identity.tenantId
      || typeof identity.userId !== 'string' || !identity.userId) return;
    const key = controlOwnerKey(state.conversationId, identity.tenantId, identity.userId);
    const set = controlByOwner.get(key);
    if (!set) return;
    set.delete(state);
    if (set.size === 0) controlByOwner.delete(key);
  }

  // v71-perf: serialize a fan-out event ONCE, then write the same encoded frame
  // to every connection. sendJson() used to JSON.stringify + encode per socket.
  function encodeJsonEvent(event) {
    return encodeFrame(OP.TEXT, Buffer.from(JSON.stringify(event), 'utf8'));
  }

  function addConnection(state, conn) {
    let set = connectionsBySession.get(state.sessionId);
    if (!set) {
      set = new Set();
      connectionsBySession.set(state.sessionId, set);
    }
    set.add(conn);
    allConnections.add(conn);
  }

  function removeConnection(state, conn) {
    const set = connectionsBySession.get(state.sessionId);
    if (set) {
      set.delete(conn);
      if (set.size === 0) connectionsBySession.delete(state.sessionId);
    }
    allConnections.delete(conn);
  }

  function sendError(conn, code, message, recoverable = true) {
    conn.sendJson({ type: 'error', code, message, recoverable });
  }

  function clearAuthTimer(state) {
    if (state.authTimer) {
      clearTimeout(state.authTimer);
      state.authTimer = null;
    }
  }

  function clearInputQueue(state) {
    if (state.inputDrainTimer) {
      clearTimeout(state.inputDrainTimer);
      state.inputDrainTimer = null;
    }
    state.inputQueue = [];
  }

  async function cleanupState(state) {
    if (state.cleaned) return;
    state.cleaned = true;
    clearAuthTimer(state);
    clearInputQueue(state);
    if (state.conn) removeConnection(state, state.conn);
    if (state.attached) {
      state.attached = false;
      try {
        manager.detachClient(state.sessionId);
      } catch (error) {
        log.warn('[ws] detachClient failed', error?.message || String(error));
      }
    }
    const attachment = state.attachment;
    state.attachment = null;
    if (attachment && typeof attachment.close === 'function') {
      try {
        await attachment.close();
      } catch (error) {
        log.debug('[ws] attachment close failed', error?.message || String(error));
      }
    }
  }

  function handleClose(conn, state) {
    state.closed = true;
    clearAuthTimer(state);
    clearInputQueue(state);
    void cleanupState(state);
  }

  function startAuthTimer(conn, state) {
    clearAuthTimer(state);
    state.authTimer = setTimeout(() => {
      state.authTimer = null;
      if (state.authenticated || state.closed) return;
      log.warn('[ws] auth timeout', { sessionId: state.sessionId });
      sendError(conn, 'AUTH_TIMEOUT', '认证超时：请在握手后 5 秒内发送 auth 消息', false);
      conn.close(4401, 'auth timeout');
    }, authTimeoutMs);
    state.authTimer.unref?.();
  }

  async function authenticate(conn, state, token) {
    if (state.authenticated || state.closed) return;
    clearAuthTimer(state);
    const result = verifyToken(token, state.sessionId);
    if (!result.ok) {
      log.warn('[ws] auth failed', { sessionId: state.sessionId, code: result.code });
      sendError(conn, result.code, result.message, false);
      conn.close(4401, result.code === 'TOKEN_EXPIRED' ? 'token expired' : 'unauthorized');
      return;
    }
    const session = manager.getSession(state.sessionId);
    if (!session || session.closing) {
      sendError(conn, 'SESSION_NOT_FOUND', '会话不存在或已关闭', false);
      conn.close(4404, 'session not found');
      return;
    }
    let attached = false;
    try {
      attached = manager.attachClient(state.sessionId);
    } catch (error) {
      log.error('[ws] attachClient failed', error);
    }
    if (!attached) {
      sendError(conn, 'SESSION_BUSY', '该会话已有活跃的浏览器视图连接', false);
      conn.close(4409, 'session busy');
      return;
    }
    state.authenticated = true;
    state.attached = true;
    state.session = session;
    state.tokenPayload = result.payload;
    state.inputQueue = [];
    state.inputDrainTimer = null;
    state.inputDraining = false;
    state.lastInputAt = 0;
    try {
      const attachment = await onAuthenticated(conn, session);
      if (!attachment) throw new Error('onAuthenticated returned no attachment');
      if (state.closed || !conn.isOpen) {
        // The socket closed while CDP was connecting; release everything.
        if (typeof attachment.close === 'function') {
          try {
            await attachment.close();
          } catch {
            // ignore
          }
        }
        if (state.attached) {
          state.attached = false;
          try {
            manager.detachClient(state.sessionId);
          } catch {
            // ignore
          }
        }
        return;
      }
      state.attachment = attachment;
      addConnection(state, conn);
    } catch (error) {
      log.error('[ws] attach failed', { sessionId: state.sessionId, error: error?.message || String(error) });
      sendError(conn, 'ATTACH_FAILED', '无法连接到隔离浏览器，请稍后重试', false);
      conn.close(1011, 'attach failed');
      await cleanupState(state);
    }
  }

  function sendPong(conn, msg) {
    const pong = { type: 'pong', ts: Date.now() };
    if (msg.ts !== undefined) pong.echo = msg.ts;
    conn.sendJson(pong);
  }

  function validateMouse(msg) {
    if (!MOUSE_EVENTS.has(msg.event)) throw new Error('mouse.event 必须是 move/down/up/click/wheel');
    const x = Number(msg.x);
    const y = Number(msg.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('mouse.x/y 必须是数字');
    if (msg.button !== undefined && !MOUSE_BUTTONS.has(msg.button)) {
      throw new Error('mouse.button 非法');
    }
    const deltaX = msg.deltaX === undefined ? 0 : Number(msg.deltaX);
    const deltaY = msg.deltaY === undefined ? 0 : Number(msg.deltaY);
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) throw new Error('mouse.deltaX/deltaY 必须是数字');
    let modifiers = 0;
    if (msg.modifiers !== undefined) {
      if (!Number.isInteger(msg.modifiers) || msg.modifiers < 0 || msg.modifiers > 15) {
        throw new Error('mouse.modifiers 必须是 0-15 的整数');
      }
      modifiers = msg.modifiers;
    }
    return {
      event: msg.event,
      x: clamp01(x),
      y: clamp01(y),
      button: msg.button,
      deltaX,
      deltaY,
      modifiers,
    };
  }

  function validateKey(msg) {
    if (!KEY_EVENTS.has(msg.event)) throw new Error('key.event 必须是 down/up/press');
    if (typeof msg.key !== 'string' || msg.key.length === 0 || msg.key.length > 64) {
      throw new Error('key.key 必须是 1-64 字符的字符串');
    }
    if (msg.code !== undefined && (typeof msg.code !== 'string' || msg.code.length > 64)) {
      throw new Error('key.code 必须是不超过 64 字符的字符串');
    }
    if (msg.text !== undefined) {
      if (typeof msg.text !== 'string' || Array.from(msg.text).length > 512) {
        throw new Error('key.text 必须是不超过 512 字符的字符串');
      }
    }
    let modifiers = 0;
    if (msg.modifiers !== undefined) {
      if (!Number.isInteger(msg.modifiers) || msg.modifiers < 0 || msg.modifiers > 15) {
        throw new Error('key.modifiers 必须是 0-15 的整数');
      }
      modifiers = msg.modifiers;
    }
    return {
      event: msg.event,
      key: msg.key,
      code: msg.code,
      text: msg.text,
      modifiers,
    };
  }

  async function handleMessage(conn, state, msg) {
    if (state.closed) return;
    if (typeof msg.type !== 'string') {
      sendError(conn, 'INVALID_MESSAGE', '消息缺少字符串 type');
      return;
    }
    const type = msg.type;

    if (!state.authenticated) {
      if (type === 'auth') {
        if (typeof msg.token !== 'string' || msg.token.length === 0) {
          sendError(conn, 'UNAUTHORIZED', 'auth 消息缺少 token', false);
          conn.close(4401, 'unauthorized');
          return;
        }
        await authenticate(conn, state, msg.token);
        return;
      }
      if (type === 'ping') {
        sendPong(conn, msg);
        return;
      }
      sendError(conn, 'UNAUTHORIZED', '未认证：请先发送 auth 消息', false);
      conn.close(4401, 'unauthorized');
      return;
    }

    if (type === 'auth') {
      sendError(conn, 'AUTH_NOT_ALLOWED', '已认证，auth 消息仅在握手后 5 秒内允许');
      return;
    }
    if (type === 'ping') {
      sendPong(conn, msg);
      return;
    }

    if (INPUT_TYPES.has(type)) {
      // v4.2: absorb back-pressure into a paced FIFO. No error frame, no
      // dropped discrete event — the caller sees nothing and the task keeps
      // running. This is the root fix for the RATE_LIMITED flood.
      enqueueInput(state, conn, msg, type);
      return;
    }

    // Non-input control messages (set_quality) still execute inline.
    if (!state.attachment) {
      sendError(conn, 'NOT_READY', '浏览器尚未就绪');
      return;
    }
    if (type === 'set_quality') {
      const checked = validateQuality(msg.quality, msg.customQuality);
      if (!checked.ok) {
        sendError(conn, 'INVALID_QUALITY', checked.message);
        return;
      }
      try {
        await state.attachment.setQuality(checked.quality, checked.customQuality);
        manager.touch(state.sessionId);
      } catch (error) {
        log.warn('[ws] quality failed', { sessionId: state.sessionId, error: error?.message || String(error) });
        sendError(conn, 'QUALITY_FAILED', error?.message || '画质设置失败');
      }
      return;
    }
    sendError(conn, 'UNKNOWN_MESSAGE', `未知消息类型：${type}`);
  }

  // Execute one already-queued input. All failures are reported to the caller
  // exactly as before; the difference is that nothing is ever rejected for
  // rate — excess inputs wait their turn instead of becoming error frames.
  async function executeInput(conn, state, msg, type) {
    if (state.closed || !state.attachment) return;
    try {
      switch (type) {
        case 'mouse': {
          const normalized = validateMouse(msg);
          await state.attachment.mouse(normalized);
          manager.touch(state.sessionId);
          break;
        }
        case 'key': {
          const normalized = validateKey(msg);
          await state.attachment.key(normalized);
          manager.touch(state.sessionId);
          break;
        }
        case 'text': {
          let text;
          try {
            text = validateText(msg.text);
          } catch (error) {
            sendError(conn, error.code || 'INVALID_TEXT', error.message);
            return;
          }
          await state.attachment.text(text);
          manager.touch(state.sessionId);
          break;
        }
        case 'navigate': {
          let validated;
          try {
            validated = await validateUrl(msg.url);
          } catch (error) {
            sendError(conn, 'INVALID_URL', error instanceof UrlValidationError ? error.message : 'url 校验失败');
            return;
          }
          await state.attachment.navigate(validated.url);
          manager.touch(state.sessionId);
          break;
        }
        default:
          sendError(conn, 'UNKNOWN_MESSAGE', `未知消息类型：${type}`);
      }
    } catch (error) {
      if (error instanceof UrlValidationError) {
        sendError(conn, error.code || 'INVALID_URL', error.message);
        return;
      }
      const code = type === 'navigate' ? 'NAVIGATION_FAILED' : 'INPUT_FAILED';
      log.warn('[ws] input failed', { sessionId: state.sessionId, type, error: error?.message || String(error) });
      sendError(conn, code, error?.message || '输入处理失败');
    }
  }

  // Paced FIFO: inputs are executed at INPUT_RATE_PER_SEC with a minimum
  // inter-dispatch gap. `mouse.move` frames coalesce to the newest position
  // once the queue is deep, which keeps a genuine high-frequency pointer
  // stream cheap without ever dropping a click / key / text / navigate.
  function enqueueInput(state, conn, msg, type) {
    if (state.closed) return;
    const isMove = type === 'mouse' && msg.event === 'move';
    if (isMove && state.inputQueue.length >= INPUT_MOVE_COALESCE_AT) {
      for (let i = state.inputQueue.length - 1; i >= 0; i -= 1) {
        if (state.inputQueue[i].type === 'mouse' && state.inputQueue[i].msg.event === 'move') {
          state.inputQueue[i].msg = msg; // latest pointer position wins
          return;
        }
      }
    }
    if (state.inputQueue.length >= INPUT_QUEUE_MAX) {
      // Absolute upper bound against a hostile infinite stream. Prefer the
      // newest discrete input over stale moves; never emit RATE_LIMITED.
      let dropAt = state.inputQueue.findIndex((entry) => entry.type === 'mouse' && entry.msg.event === 'move');
      if (dropAt < 0) dropAt = 0;
      state.inputQueue.splice(dropAt, 1);
    }
    state.inputQueue.push({ msg, type, conn });
    scheduleInputDrain(state);
  }

  function scheduleInputDrain(state) {
    if (state.inputDrainTimer || state.inputDraining || state.closed) return;
    const wait = Math.max(0, INPUT_MIN_INTERVAL_MS - (Date.now() - (state.lastInputAt || 0)));
    state.inputDrainTimer = setTimeout(() => {
      state.inputDrainTimer = null;
      void drainInputQueue(state);
    }, wait);
    state.inputDrainTimer.unref?.();
  }

  async function drainInputQueue(state) {
    if (state.inputDraining || state.closed) return;
    state.inputDraining = true;
    try {
      const now = Date.now();
      // Do not dispatch faster than INPUT_MIN_INTERVAL_MS, but never hold the
      // queue for more than one tick per drain pass.
      if (now - (state.lastInputAt || 0) >= INPUT_MIN_INTERVAL_MS) {
        const entry = state.inputQueue.shift();
        if (entry) {
          state.lastInputAt = now;
          await executeInput(entry.conn, state, entry.msg, entry.type);
        }
      }
    } finally {
      state.inputDraining = false;
    }
    if (state.inputQueue.length > 0 && !state.closed) scheduleInputDrain(state);
  }

  function handleUpgrade(req, socket, head) {
    socket.on('error', () => {});
    if (shuttingDown) {
      rejectUpgrade(socket, 400, { ok: false, error: 'SHUTTING_DOWN', message: 'gateway 正在关闭' });
      return;
    }
    if (req.method !== 'GET') {
      rejectUpgrade(socket, 400, { ok: false, error: 'BAD_REQUEST', message: 'WebSocket 握手必须使用 GET' });
      return;
    }
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      rejectUpgrade(socket, 400, { ok: false, error: 'BAD_REQUEST', message: '缺少 Upgrade: websocket' });
      return;
    }
    if (String(req.headers['sec-websocket-version'] || '') !== '13') {
      rejectUpgrade(
        socket,
        426,
        { ok: false, error: 'BAD_WEBSOCKET_VERSION', message: '仅支持 WebSocket 版本 13' },
        'Sec-WebSocket-Version: 13\r\n',
      );
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!isValidClientKey(key)) {
      rejectUpgrade(socket, 400, { ok: false, error: 'BAD_REQUEST', message: 'Sec-WebSocket-Key 缺失或非法' });
      return;
    }

    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      rejectUpgrade(socket, 400, { ok: false, error: 'BAD_REQUEST', message: 'URL 非法' });
      return;
    }

    // v3.2 control channel: /ws/mirror/control/<conversationId>. Token in
    // subprotocol/header is verified by the gateway via resolveControlIdentity.
    // No browser session exists at this point, so it bypasses attachClient.
    const controlMatch = /^\/ws\/mirror\/control\/([^/]+)$/.exec(pathname);
    if (controlMatch && typeof resolveControlIdentity === 'function') {
      let conversationId;
      try {
        conversationId = decodeURIComponent(controlMatch[1]);
      } catch {
        rejectUpgrade(socket, 400, { ok: false, error: 'BAD_REQUEST', message: 'conversationId 编码非法' });
        return;
      }
      if (!isOriginAllowed(req.headers.origin)) {
        rejectUpgrade(socket, 403, { ok: false, error: 'ORIGIN_FORBIDDEN', message: 'Origin 不在允许列表中' });
        return;
      }
      const protocols = parseSubprotocols(req.headers['sec-websocket-protocol']);
      const bearerProtocol = protocols.find((item) => item.toLowerCase().startsWith('bearer.'));
      const headerToken = parseBearerToken(req.headers.authorization);
      const token = bearerProtocol !== undefined ? bearerProtocol.slice('bearer.'.length) : headerToken;
      let identity = null;
      try {
        identity = resolveControlIdentity(token, conversationId);
      } catch {
        identity = null;
      }
      if (!identity || !identity.ok) {
        rejectUpgrade(socket, 401, {
          ok: false,
          error: identity?.code || 'UNAUTHORIZED',
          message: identity?.message || '控制通道鉴权失败',
        });
        return;
      }
      const key = req.headers['sec-websocket-key'];
      if (!isValidClientKey(key)) {
        rejectUpgrade(socket, 400, { ok: false, error: 'BAD_REQUEST', message: 'Sec-WebSocket-Key 缺失或非法' });
        return;
      }
      const responseLines = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      ];
      // RFC 6455: the server must select exactly ONE subprotocol from the
      // client's offer. Prefer `mirror-v1`; otherwise echo the bearer.<token>
      // we authenticated with. Echoing multiple values makes browsers/Node
      // clients reject the handshake.
      const selectedProtocol = protocols.includes('mirror-v1')
        ? 'mirror-v1'
        : (bearerProtocol !== undefined ? bearerProtocol : null);
      if (selectedProtocol) responseLines.push(`Sec-WebSocket-Protocol: ${selectedProtocol}`);
      responseLines.push('', '');
      try {
        socket.write(responseLines.join('\r\n'));
      } catch {
        socket.destroy();
        return;
      }
      const controlState = {
        conversationId,
        identity,
        conn: null,
        closed: false,
        cleaned: false,
      };
      const conn = new WsConnection(socket, {
        onMessage: (message) => {
          if (!message || typeof message !== 'object') return;
          if (message.type === 'ping') {
            conn.sendJson({ type: 'pong', ts: Date.now(), echo: message.ts });
          }
        },
        onClose: () => {
          if (controlState.closed) return;
          controlState.closed = true;
          removeControlConnection(controlState);
        },
      });
      controlState.conn = conn;
      conn.start(head);
      addControlConnection(controlState);
      conn.sendJson({
        type: 'hello',
        channel: 'sandbox.control',
        conversationId,
        userId: identity.userId,
        tenantId: identity.tenantId,
        ts: Date.now(),
      });
      return;
    }

    const match = /^\/ws\/mirror\/([^/]+)$/.exec(pathname);
    if (!match) {
      rejectUpgrade(socket, 404, { ok: false, error: 'NOT_FOUND', message: '未知 WebSocket 路径' });
      return;
    }
    let sessionId;
    try {
      sessionId = decodeURIComponent(match[1]);
    } catch {
      rejectUpgrade(socket, 400, { ok: false, error: 'BAD_REQUEST', message: 'sessionId 编码非法' });
      return;
    }
    if (!sessionId || sessionId.includes('/')) {
      rejectUpgrade(socket, 404, { ok: false, error: 'NOT_FOUND', message: '未知会话' });
      return;
    }

    if (!isOriginAllowed(req.headers.origin)) {
      log.warn('[ws] origin rejected', { sessionId, origin: req.headers.origin });
      rejectUpgrade(socket, 403, { ok: false, error: 'ORIGIN_FORBIDDEN', message: 'Origin 不在允许列表中' });
      return;
    }

    const session = manager.getSession(sessionId);
    if (!session || session.closing) {
      rejectUpgrade(socket, 404, { ok: false, error: 'SESSION_NOT_FOUND', message: '会话不存在或已关闭' });
      return;
    }

    const protocols = parseSubprotocols(req.headers['sec-websocket-protocol']);
    const offeredMirror = protocols.includes('mirror-v1');
    const bearerProtocol = protocols.find((item) => item.toLowerCase().startsWith('bearer.'));
    const headerToken = parseBearerToken(req.headers.authorization);
    const token = bearerProtocol !== undefined ? bearerProtocol.slice('bearer.'.length) : headerToken;
    const hasToken = token !== undefined && token !== null;

    const responseLines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    ];
    // RFC 6455: select exactly ONE subprotocol. Prefer mirror-v1; else echo
    // the bearer.<token> used to authenticate. Echoing both breaks browsers.
    const selectedProtocol = offeredMirror
      ? 'mirror-v1'
      : (bearerProtocol !== undefined ? bearerProtocol : null);
    if (selectedProtocol) responseLines.push(`Sec-WebSocket-Protocol: ${selectedProtocol}`);
    responseLines.push('', '');
    try {
      socket.write(responseLines.join('\r\n'));
    } catch {
      socket.destroy();
      return;
    }

    const state = {
      sessionId,
      session,
      conn: null,
      authenticated: false,
      attached: false,
      attachment: null,
      authTimer: null,
      inputQueue: [],
      inputDrainTimer: null,
      inputDraining: false,
      lastInputAt: 0,
      closed: false,
      cleaned: false,
      tokenPayload: null,
    };

    const conn = new WsConnection(socket, {
      onMessage: (message) => handleMessage(conn, state, message),
      onClose: () => handleClose(conn, state),
    });
    state.conn = conn;
    conn.start(head);

    if (hasToken) {
      authenticate(conn, state, token).catch((error) => {
        log.error('[ws] authenticate failed', error);
        sendError(conn, 'INTERNAL_ERROR', '认证处理失败', false);
        conn.close(1011, 'auth failed');
      });
    } else {
      startAuthTimer(conn, state);
    }
  }

  server.on('upgrade', handleUpgrade);

  function closeSession(sessionId, code = 1000, reason = 'session closed') {
    const set = connectionsBySession.get(sessionId);
    if (!set) return;
    for (const conn of [...set]) {
      try {
        conn.sendJson({ type: 'status', status: 'closed' });
      } catch {
        // ignore
      }
      conn.close(code, reason);
    }
  }

  function closeAll(code = 1001, reason = 'gateway shutting down') {
    shuttingDown = true;
    for (const state of [...controlConnections]) {
      try {
        state.conn.close(code, reason);
      } catch {
        // ignore
      }
    }
    for (const conn of [...allConnections]) {
      try {
        conn.close(code, reason);
      } catch {
        // ignore
      }
    }
  }

  function broadcast(sessionId, event) {
    const set = connectionsBySession.get(sessionId);
    if (!set || set.size === 0) return 0;
    const frame = encodeJsonEvent(event);
    let delivered = 0;
    for (const conn of set) {
      if (conn.sendFrame(frame)) delivered += 1;
    }
    return delivered;
  }

  function getConnectionCount(sessionId) {
    return connectionsBySession.get(sessionId)?.size || 0;
  }

  /**
   * Broadcast to authenticated control connections of a conversation owned by
   * the SAME tenant+user. v64 (P0-2): conversationId alone is caller-chosen and
   * not an authorization boundary, so every event must carry (or pass) its
   * owner identity; a connection whose identity differs never receives it.
   */
  function broadcastControl(conversationId, event, identity = null) {
    if (!conversationId) return 0;
    const tenantId = identity?.tenantId ?? event?.tenantId;
    const userId = identity?.userId ?? event?.userId;
    // Fail closed: an un-attributed control event must not fan out to anyone.
    if (typeof tenantId !== 'string' || !tenantId || typeof userId !== 'string' || !userId) {
      logger.warn('[ws] control broadcast rejected without owner identity', {
        conversationId,
        type: event?.type || null,
      });
      return 0;
    }
    const set = controlByOwner.get(controlOwnerKey(conversationId, tenantId, userId));
    if (!set || set.size === 0) return 0;
    const frame = encodeJsonEvent(event);
    let delivered = 0;
    for (const state of set) {
      if (state.closed) continue;
      if (state.conn.sendFrame(frame)) delivered += 1;
    }
    return delivered;
  }

  function controlConnectionCount() {
    return controlConnections.size;
  }

  function activeConnectionCount() {
    return allConnections.size;
  }

  return {
    closeSession,
    closeAll,
    broadcast,
    broadcastControl,
    controlConnectionCount,
    getConnectionCount,
    activeConnectionCount,
    connectionsBySession,
  };
}
