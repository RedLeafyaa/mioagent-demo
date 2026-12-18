// One screencast session = one WebSocket viewer + one CDP connection to the
// session's cloned Chrome. Implements the 16-byte binary frame header,
// backpressure dropping with delayed ACKs, dynamic quality and input dispatch.
import { CdpClient, getCdpTarget } from './cdp-client.js';
import { logger } from './logger.js';
import { clamp01 } from './input-validator.js';
import { resolveStreamProfile, validateQuality } from './quality.js';

export const FRAME_HEADER_BYTES = 16;
export const FRAME_VERSION = 0x01;
export const FRAME_CODEC_JPEG = 0x01;
export const BACKPRESSURE_THRESHOLD_BYTES = 512 * 1024;
export const DROPPED_FRAME_ACK_DELAY_MS = 100;

function clampUint16(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(0xffff, Math.round(number)));
}

// 16-byte big-endian header:
// [0] version=0x01, [1] codec=0x01, [2..3] width, [4..5] height,
// [6..9] uint32 frameSeq, [10..15] uint48 Unix ms timestamp.
export function buildFrameHeader({ width, height, frameSeq, tsMs }) {
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header[0] = FRAME_VERSION;
  header[1] = FRAME_CODEC_JPEG;
  header.writeUInt16BE(clampUint16(width), 2);
  header.writeUInt16BE(clampUint16(height), 4);
  header.writeUInt32BE(Number(frameSeq) >>> 0, 6);
  const ts = Math.max(0, Math.floor(Number(tsMs) || 0)) % 2 ** 48;
  header.writeUIntBE(ts, 10, 6);
  return header;
}

export function parseFrameHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < FRAME_HEADER_BYTES) {
    throw new Error(`frame header requires ${FRAME_HEADER_BYTES} bytes`);
  }
  return {
    version: buffer[0],
    codec: buffer[1],
    width: buffer.readUInt16BE(2),
    height: buffer.readUInt16BE(4),
    frameSeq: buffer.readUInt32BE(6),
    tsMs: buffer.readUIntBE(10, 6),
    payloadOffset: FRAME_HEADER_BYTES,
  };
}

const BUTTON_MAP = Object.freeze({
  left: 'left',
  right: 'right',
  middle: 'middle',
  none: 'none',
  back: 'back',
  forward: 'forward',
});

const BUTTON_BITS = Object.freeze({ left: 1, right: 2, middle: 4 });

const KEY_CODES = Object.freeze({
  Enter: 13,
  Tab: 9,
  Escape: 27,
  Backspace: 8,
  Delete: 46,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Meta: 91,
  ' ': 32,
});

function virtualKeyCode(key, code) {
  if (Object.prototype.hasOwnProperty.call(KEY_CODES, key)) return KEY_CODES[key];
  if (typeof key === 'string' && key.length === 1) {
    const upper = key.toUpperCase().charCodeAt(0);
    if (upper >= 48 && upper <= 90) return upper;
  }
  if (typeof code === 'string') {
    const letter = /^Key([A-Z])$/.exec(code);
    if (letter) return letter[1].charCodeAt(0);
    const digit = /^Digit([0-9])$/.exec(code);
    if (digit) return 48 + Number(digit[1]);
  }
  return undefined;
}

export class ScreencastSession {
  static async create({ conn, session }) {
    const host = session.cdpHost;
    const port = session.cdpPort;
    if (!host || !port) throw new Error('会话缺少 CDP endpoint');
    const { wsUrl } = await getCdpTarget(host, port, { timeoutMs: 5000 });
    const cdp = await CdpClient.connect(wsUrl, { timeoutMs: 8000 });
    const instance = new ScreencastSession({ conn, session, cdp });
    try {
      await instance.start();
    } catch (error) {
      instance.closed = true;
      try {
        cdp.destroy();
      } catch {
        // ignore
      }
      throw error;
    }
    return instance;
  }

  constructor({ conn, session, cdp }) {
    this.conn = conn;
    this.session = session;
    this.cdp = cdp;
    this.log = logger;
    this.baseViewport = session.viewport || { width: 1280, height: 800 };
    this.profile = resolveStreamProfile({
      quality: session.quality || 'normal',
      customQuality: session.customQuality ?? null,
      baseViewport: this.baseViewport,
    });
    this.frameSeq = 0;
    this.droppedFrames = 0;
    this.lastDropLogAt = 0;
    this.started = false;
    this.closed = false;
    this.delayedAckTimers = new Set();

    this.cdp.on('Page.screencastFrame', (params) => this.handleScreencastFrame(params));
    this.cdp.on('close', () => this.handleCdpClose());
  }

  async start() {
    await this.cdp.send('Page.enable');
    await this.applyMetrics();
    this.conn.sendJson({
      type: 'hello',
      sessionId: this.session.sessionId,
      mode: this.session.mode || 'docker',
      viewport: { width: this.profile.width, height: this.profile.height },
      quality: this.profile.quality,
      serverTime: new Date().toISOString(),
    });
    this.conn.sendJson({
      type: 'status',
      status: 'active',
      detail: {
        quality: this.profile.quality,
        customQuality: this.profile.customQuality,
        viewport: { width: this.profile.width, height: this.profile.height },
      },
    });
    await this.startScreencast();
    this.started = true;
  }

  async applyMetrics() {
    const { width, height } = this.profile;
    await this.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: width,
      screenHeight: height,
    });
  }

  async startScreencast() {
    await this.cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: this.profile.jpegQuality,
      maxWidth: this.profile.width,
      maxHeight: this.profile.height,
      everyNthFrame: this.profile.everyNthFrame,
    });
  }

  async stopScreencast() {
    try {
      await this.cdp.send('Page.stopScreencast', {}, { timeoutMs: 3000 });
    } catch (error) {
      // Chrome returns an error when no screencast is running; that is fine.
      this.log.debug('[screencast] stopScreencast ignored', error?.message || String(error));
    }
  }

  async restartScreencast() {
    await this.stopScreencast();
    await this.startScreencast();
  }

  sendAck(frameSessionId) {
    if (this.closed || frameSessionId === undefined || frameSessionId === null) return;
    this.cdp
      .send('Page.screencastFrameAck', { sessionId: frameSessionId }, { timeoutMs: 5000 })
      .catch((error) => {
        this.log.debug('[screencast] ack failed', error?.message || String(error));
      });
  }

  handleScreencastFrame(params) {
    if (this.closed) return;
    try {
      const frameSessionId = params?.sessionId;
      const metadata = params?.metadata || {};
      const buffered = this.conn.bufferedAmount;
      if (buffered >= BACKPRESSURE_THRESHOLD_BYTES) {
        // Drop the frame without incrementing frameSeq, then ACK 100ms later so
        // CDP resumes pushing instead of stopping permanently.
        this.droppedFrames += 1;
        const now = Date.now();
        if (now - this.lastDropLogAt >= 5000) {
          this.lastDropLogAt = now;
          this.log.warn('[screencast] backpressure drop', {
            sessionId: this.session.sessionId,
            bufferedBytes: buffered,
            droppedFrames: this.droppedFrames,
          });
        }
        const timer = setTimeout(() => {
          this.delayedAckTimers.delete(timer);
          this.sendAck(frameSessionId);
        }, DROPPED_FRAME_ACK_DELAY_MS);
        timer.unref?.();
        this.delayedAckTimers.add(timer);
        return;
      }

      if (typeof params?.data !== 'string' || params.data.length === 0) {
        this.sendAck(frameSessionId);
        return;
      }
      const jpeg = Buffer.from(params.data, 'base64');
      if (jpeg.length === 0) {
        this.sendAck(frameSessionId);
        return;
      }
      const width = clampUint16(metadata.deviceWidth, this.profile.width) || this.profile.width;
      const height = clampUint16(metadata.deviceHeight, this.profile.height) || this.profile.height;
      const nextSeq = (this.frameSeq + 1) >>> 0 || 1;
      const header = buildFrameHeader({
        width,
        height,
        frameSeq: nextSeq,
        tsMs: Date.now(),
      });
      const sent = this.conn.sendBinary(Buffer.concat([header, jpeg]));
      if (sent) this.frameSeq = nextSeq;
      this.sendAck(frameSessionId);
    } catch (error) {
      this.log.error('[screencast] frame handling failed', error);
      // Always try to ACK so the CDP stream does not wedge.
      this.sendAck(params?.sessionId);
    }
  }

  async setQuality(quality, customQuality) {
    if (this.closed) throw new Error('screencast session closed');
    const checked = validateQuality(quality, customQuality);
    if (!checked.ok) throw new Error(checked.message);
    const previous = this.profile;
    const next = resolveStreamProfile({
      quality: checked.quality,
      customQuality: checked.customQuality,
      baseViewport: this.baseViewport,
      current: this.profile,
    });
    this.profile = next;
    try {
      await this.applyMetrics();
      await this.restartScreencast();
    } catch (error) {
      this.profile = previous;
      try {
        await this.applyMetrics();
        await this.startScreencast();
      } catch (restoreError) {
        this.log.warn('[screencast] failed to restore previous quality', restoreError?.message || String(restoreError));
      }
      throw error;
    }
    this.conn.sendJson({
      type: 'status',
      status: 'active',
      detail: {
        quality: next.quality,
        customQuality: next.customQuality,
        viewport: { width: next.width, height: next.height },
        jpegQuality: next.jpegQuality,
        everyNthFrame: next.everyNthFrame,
      },
    });
    return { quality: next.quality, customQuality: next.customQuality, width: next.width, height: next.height };
  }

  // msg: { event, x, y, button?, deltaX?, deltaY?, modifiers? } with x/y 0-1.
  async mouse(msg) {
    if (this.closed) throw new Error('screencast session closed');
    const width = this.profile.width;
    const height = this.profile.height;
    const x = Math.max(0, Math.min(width - 1, Math.round(clamp01(msg.x) * width)));
    const y = Math.max(0, Math.min(height - 1, Math.round(clamp01(msg.y) * height)));
    const modifiers = Number.isInteger(msg.modifiers) ? Math.max(0, Math.min(15, msg.modifiers)) : 0;
    const requestedButton = BUTTON_MAP[msg.button] || null;
    const event = msg.event;

    const dispatch = async (type, button, buttons, clickCount, extra = {}) => {
      const params = { type, x, y, button, buttons, clickCount, modifiers, ...extra };
      await this.cdp.send('Input.dispatchMouseEvent', params);
    };

    if (event === 'move') {
      await dispatch('mouseMoved', 'none', 0, 0);
      return;
    }
    if (event === 'wheel') {
      await dispatch('mouseWheel', 'none', 0, 0, {
        deltaX: Number.isFinite(Number(msg.deltaX)) ? Number(msg.deltaX) : 0,
        deltaY: Number.isFinite(Number(msg.deltaY)) ? Number(msg.deltaY) : 0,
      });
      return;
    }
    const button = requestedButton || 'left';
    const bits = BUTTON_BITS[button] || 1;
    if (event === 'down') {
      await dispatch('mousePressed', button, bits, 1);
      return;
    }
    if (event === 'up') {
      await dispatch('mouseReleased', button, 0, 1);
      return;
    }
    if (event === 'click') {
      await dispatch('mousePressed', button, bits, 1);
      await dispatch('mouseReleased', button, 0, 1);
      return;
    }
    throw new Error(`unsupported mouse event: ${event}`);
  }

  // msg: { event: down|up|press, key, code?, text?, modifiers? }
  async key(msg) {
    if (this.closed) throw new Error('screencast session closed');
    const modifiers = Number.isInteger(msg.modifiers) ? Math.max(0, Math.min(15, msg.modifiers)) : 0;
    const key = msg.key;
    const code = typeof msg.code === 'string' ? msg.code : undefined;
    let text = typeof msg.text === 'string' ? msg.text : undefined;
    if (
      text === undefined &&
      typeof key === 'string' &&
      key.length === 1 &&
      (modifiers & (1 | 2 | 4)) === 0
    ) {
      text = key;
    }
    const base = {
      key,
      code,
      modifiers,
      windowsVirtualKeyCode: virtualKeyCode(key, code),
      nativeVirtualKeyCode: virtualKeyCode(key, code),
    };
    if (base.windowsVirtualKeyCode === undefined) delete base.windowsVirtualKeyCode;
    if (base.nativeVirtualKeyCode === undefined) delete base.nativeVirtualKeyCode;

    const downParams = { type: 'keyDown', ...base };
    if (text !== undefined) downParams.text = text;
    const upParams = { type: 'keyUp', ...base };

    if (msg.event === 'down') {
      await this.cdp.send('Input.dispatchKeyEvent', downParams);
      return;
    }
    if (msg.event === 'up') {
      await this.cdp.send('Input.dispatchKeyEvent', upParams);
      return;
    }
    if (msg.event === 'press') {
      await this.cdp.send('Input.dispatchKeyEvent', downParams);
      await this.cdp.send('Input.dispatchKeyEvent', upParams);
      return;
    }
    throw new Error(`unsupported key event: ${msg.event}`);
  }

  async text(text) {
    if (this.closed) throw new Error('screencast session closed');
    // Input.insertText is the correct path for Chinese/IME composition.
    await this.cdp.send('Input.insertText', { text });
  }

  async navigate(url) {
    if (this.closed) throw new Error('screencast session closed');
    const result = await this.cdp.send('Page.navigate', { url }, { timeoutMs: 15000 });
    if (result?.errorText) {
      this.log.warn('[screencast] Page.navigate returned errorText', { url, errorText: result.errorText });
    }
    return result;
  }

  handleCdpClose() {
    if (this.closed) return;
    this.closed = true;
    this.log.warn('[screencast] CDP connection closed unexpectedly', { sessionId: this.session.sessionId });
    try {
      this.conn.sendJson({
        type: 'error',
        code: 'CDP_DISCONNECTED',
        message: '与隔离浏览器的 CDP 连接已断开',
        recoverable: false,
      });
    } catch {
      // ignore
    }
    try {
      this.conn.close(1011, 'cdp disconnected');
    } catch {
      // ignore
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.delayedAckTimers) clearTimeout(timer);
    this.delayedAckTimers.clear();
    try {
      await this.stopScreencast();
    } catch {
      // ignore
    }
    try {
      this.cdp.close(1000, 'viewer closed');
    } catch {
      this.cdp.destroy();
    }
  }
}
