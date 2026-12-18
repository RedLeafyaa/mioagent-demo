// RFC 6455 WebSocket frame codec + handshake helpers, implemented with only
// node:crypto. Supports text/binary/continuation/ping/pong/close, client
// masking and fragmented messages. permessage-deflate is intentionally not
// supported (RSV bits are rejected).
import crypto from 'node:crypto';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const OP = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});
export const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;

const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function acceptKey(clientKey) {
  return crypto.createHash('sha1').update(clientKey + WS_GUID).digest('base64');
}

export function generateKey() {
  return crypto.randomBytes(16).toString('base64');
}

export function isValidClientKey(key) {
  if (typeof key !== 'string') return false;
  try {
    return Buffer.from(key, 'base64').length === 16;
  } catch {
    return false;
  }
}

export function encodeFrame(opcode, payload = Buffer.alloc(0), { mask = false, fin = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (!mask) return Buffer.concat([header, data]);

  header[1] |= 0x80;
  const maskKey = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 1) {
    masked[i] = data[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

export function encodeText(text) {
  return encodeFrame(OP.TEXT, Buffer.from(text, 'utf8'));
}

export function encodeJson(value) {
  return encodeText(JSON.stringify(value));
}

function truncateUtf8(text, maxBytes) {
  const buffer = Buffer.from(String(text), 'utf8');
  if (buffer.length <= maxBytes) return buffer;
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end);
}

export function encodeClose(code = 1000, reason = '') {
  const reasonBuffer = truncateUtf8(reason, 123);
  const payload = Buffer.alloc(2 + reasonBuffer.length);
  payload.writeUInt16BE(code, 0);
  reasonBuffer.copy(payload, 2);
  return encodeFrame(OP.CLOSE, payload);
}

export function parseClosePayload(payload) {
  if (!payload || payload.length === 0) return { code: 1005, reason: '' };
  if (payload.length === 1) return { code: 1002, reason: 'invalid close payload', invalid: true };
  const code = payload.readUInt16BE(0);
  let reason = '';
  try {
    reason = textDecoder.decode(payload.subarray(2));
  } catch {
    reason = '';
  }
  return { code, reason };
}

// Incremental parser. Feed arbitrary chunks with push(); callbacks receive
// complete messages. `requireMask` should be true for server-side connections.
export class FrameParser {
  constructor({
    maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
    requireMask = true,
    onFrame = () => {},
    onError = () => {},
  } = {}) {
    this.maxMessageBytes = maxMessageBytes;
    this.requireMask = requireMask;
    this.onFrame = onFrame;
    this.onError = onError;
    this.buffer = Buffer.alloc(0);
    this.fragmentOpcode = null;
    this.fragments = [];
    this.fragmentBytes = 0;
    this.failed = false;
  }

  fail(code, reason) {
    if (this.failed) return;
    this.failed = true;
    try {
      this.onError(code, reason);
    } catch {
      // never let a callback crash the parser
    }
  }

  push(chunk) {
    if (this.failed) return;
    if (!chunk || chunk.length === 0) return;
    try {
      this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
      this.drain();
    } catch (error) {
      this.fail(1011, `frame parser error: ${error?.message || 'unknown'}`);
    }
  }

  drain() {
    while (!this.failed) {
      if (this.buffer.length < 2) return;
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.fail(1002, 'RSV bits set (permessage-deflate is not supported)');
        return;
      }
      if (![OP.CONTINUATION, OP.TEXT, OP.BINARY, OP.CLOSE, OP.PING, OP.PONG].includes(opcode)) {
        this.fail(1002, 'unknown opcode');
        return;
      }
      if (this.requireMask && !masked) {
        this.fail(1002, 'client frames must be masked');
        return;
      }
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessageBytes)) {
          this.fail(1009, 'frame too large');
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (length > this.maxMessageBytes) {
        this.fail(1009, 'frame too large');
        return;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (this.buffer.length < offset + length) return;

      let payload = this.buffer.subarray(offset, offset + length);
      if (masked) {
        const mask = this.buffer.subarray(maskOffset, maskOffset + 4);
        const unmasked = Buffer.allocUnsafe(length);
        for (let i = 0; i < length; i += 1) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this.buffer = this.buffer.subarray(offset + length);

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (!fin) {
          this.fail(1002, 'control frames must not be fragmented');
          return;
        }
        if (length > 125) {
          this.fail(1002, 'control frame too large');
          return;
        }
        this.handleControl(opcode, payload);
        continue;
      }

      this.handleData(opcode, fin, payload);
    }
  }

  handleControl(opcode, payload) {
    if (opcode === OP.CLOSE) {
      const parsed = parseClosePayload(payload);
      if (parsed.invalid) {
        this.fail(1002, 'invalid close frame');
        return;
      }
      this.onFrame({ opcode: OP.CLOSE, data: payload, code: parsed.code, reason: parsed.reason });
      return;
    }
    if (opcode === OP.PING || opcode === OP.PONG) {
      this.onFrame({ opcode, data: payload });
      return;
    }
    this.fail(1002, 'unexpected control opcode');
  }

  handleData(opcode, fin, payload) {
    if (opcode === OP.CONTINUATION) {
      if (this.fragmentOpcode === null) {
        this.fail(1002, 'unexpected continuation frame');
        return;
      }
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > this.maxMessageBytes) {
        this.fail(1009, 'message too large');
        return;
      }
      this.fragments.push(payload);
      if (!fin) return;
      const complete = Buffer.concat(this.fragments);
      const messageOpcode = this.fragmentOpcode;
      this.fragmentOpcode = null;
      this.fragments = [];
      this.fragmentBytes = 0;
      this.emitData(messageOpcode, complete);
      return;
    }

    if (this.fragmentOpcode !== null) {
      this.fail(1002, 'new data frame while fragmented message is incomplete');
      return;
    }
    if (fin) {
      this.emitData(opcode, payload);
      return;
    }
    this.fragmentOpcode = opcode;
    this.fragments = [payload];
    this.fragmentBytes = payload.length;
  }

  emitData(opcode, payload) {
    if (opcode === OP.TEXT) {
      let text;
      try {
        text = textDecoder.decode(payload);
      } catch {
        this.fail(1007, 'invalid UTF-8 in text frame');
        return;
      }
      this.onFrame({ opcode: OP.TEXT, data: payload, text });
      return;
    }
    if (opcode === OP.BINARY) {
      this.onFrame({ opcode: OP.BINARY, data: payload });
      return;
    }
    this.fail(1002, 'invalid data opcode');
  }
}
