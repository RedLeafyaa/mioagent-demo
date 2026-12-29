import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_BINARY_BACKPRESSURE_BYTES = 512 * 1024;

export interface WsClient {
  sendText(text: string): void;
  sendBinary(data: Buffer): void;
  onText(cb: (msg: string) => void): void;
  onClose(cb: () => void): void;
  close(): void;
  readonly closed: boolean;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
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
  return Buffer.concat([header, payload]);
}

/** Zero-dependency RFC 6455 WebSocket upgrade for Node 24 http.Server */
export function upgradeToWebSocket(req: IncomingMessage, socket: Duplex): WsClient | null {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !key) { socket.destroy(); return null; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  let isClosed = false;
  let rxBuf = Buffer.alloc(0);
  let fragChunks: Buffer[] = [];
  let fragOpcode = 0;
  const textHandlers: Array<(msg: string) => void> = [];
  const closeHandlers: Array<() => void> = [];

  const pingTimer = setInterval(() => {
    if (!isClosed) try { socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch {}
  }, 25_000);
  pingTimer.unref?.();

  const markClosed = () => {
    if (isClosed) return;
    isClosed = true;
    clearInterval(pingTimer);
    for (const h of closeHandlers) h();
  };

  socket.on('close', markClosed);
  socket.on('error', markClosed);
  socket.on('end', markClosed);

  socket.on('data', (chunk: Buffer) => {
    rxBuf = Buffer.concat([rxBuf, chunk]);
    while (rxBuf.length >= 2) {
      const fin = (rxBuf[0] & 0x80) !== 0;
      const opcode = rxBuf[0] & 0x0f;
      const masked = (rxBuf[1] & 0x80) !== 0;
      let payloadLen = rxBuf[1] & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (rxBuf.length < 4) return;
        payloadLen = rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rxBuf.length < 10) return;
        payloadLen = Number(rxBuf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (rxBuf.length < offset + maskLen + payloadLen) return;
      const mask = masked ? rxBuf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(rxBuf.subarray(offset, offset + payloadLen));
      rxBuf = rxBuf.subarray(offset + payloadLen);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];

      if (opcode === 0x8) {
        try { socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch {}
        socket.end(); markClosed(); return;
      }
      if (opcode === 0x9) { try { socket.write(encodeFrame(0xA, payload)); } catch {} continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x1) {
        if (fin) {
          const text = payload.toString('utf8');
          for (const h of textHandlers) h(text);
        } else {
          fragOpcode = 0x1; fragChunks = [payload];
        }
      } else if (opcode === 0x0 && fragOpcode === 0x1) {
        fragChunks.push(payload);
        if (fin) {
          const text = Buffer.concat(fragChunks).toString('utf8');
          fragChunks = []; fragOpcode = 0;
          for (const h of textHandlers) h(text);
        }
      }
    }
  });

  return {
    get closed() { return isClosed; },
    sendText(text: string) {
      if (!isClosed) try { socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8'))); } catch {}
    },
    sendBinary(data: Buffer) {
      if (isClosed || socket.writableLength > MAX_BINARY_BACKPRESSURE_BYTES) return;
      try { socket.write(encodeFrame(0x2, data)); } catch {}
    },
    onText(cb) { textHandlers.push(cb); },
    onClose(cb) { closeHandlers.push(cb); },
    close() {
      if (!isClosed) {
        try { socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch {}
        socket.end(); markClosed();
      }
    },
  };
}