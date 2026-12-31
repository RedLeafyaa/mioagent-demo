import crypto from 'node:crypto';
import type http from 'node:http';
import net from 'node:net';
import type { ClusterEventBus } from './cluster-adapters.ts';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface WsClient {
  id: string;
  socket: net.Socket;
  channel: string;
  ownerKey: string;
  alive: boolean;
}

export interface SseClient {
  id: string;
  res: http.ServerResponse;
  ownerKey: string;
}

export function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function encodeWsPongFrame(payload: Buffer): Buffer {
  const len = Math.min(payload.length, 125);
  return Buffer.concat([Buffer.from([0x8a, len]), payload.subarray(0, len)]);
}

export class ControlWsHub {
  private readonly channels = new Map<string, Set<WsClient>>();
  private readonly sseByOwner = new Map<string, Set<SseClient>>();
  private readonly ownerBacklog = new Map<string, Array<{ seq: number; data: string }>>();
  private readonly nodeId: string;
  private clusterBus: ClusterEventBus | null = null;
  private unsubBus: (() => void) | null = null;
  private seq = 1;

  constructor(nodeId?: string) {
    this.nodeId = nodeId || `node-${crypto.randomBytes(3).toString('hex')}`;
  }

  attachClusterBus(bus: ClusterEventBus): void {
    if (this.unsubBus) this.unsubBus();
    this.clusterBus = bus;
    this.unsubBus = bus.subscribe('*', (env) => {
      if (env.originNodeId === this.nodeId) return;
      if (!env.channel.startsWith('owner:')) return;
      const ownerKey = env.channel.slice('owner:'.length);
      if (!ownerKey) return;
      this.deliverLocalOwner(ownerKey, env.payload);
    });
  }

  close(): void {
    if (this.unsubBus) { this.unsubBus(); this.unsubBus = null; }
    for (const clients of this.sseByOwner.values()) {
      for (const { res } of clients) {
        if (!res.writableEnded) res.end();
      }
    }
    this.sseByOwner.clear();
  }

  acceptUpgrade(req: http.IncomingMessage, socket: net.Socket, ownerKey: string, convId: string): WsClient | null {
    return this.upgrade(req, socket, ownerKey, convId);
  }

  channelKey(ownerKey: string, convId: string): string {
    return `${ownerKey}::${convId || 'conv-default'}`;
  }

  upgrade(req: http.IncomingMessage, socket: net.Socket, ownerKey: string, convId: string): WsClient | null {
    const key = req.headers['sec-websocket-key'];
    if (!key || typeof key !== 'string') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return null;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const channel = this.channelKey(ownerKey, convId);
    const client: WsClient = { id: crypto.randomUUID(), socket, channel, ownerKey, alive: true };
    if (!this.channels.has(channel)) this.channels.set(channel, new Set());
    this.channels.get(channel)!.add(client);

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        buf = buf.subarray(offset + maskLen + len);
        if (mask) { for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]; }
        if (opcode === 0x8) { this.remove(client); socket.end(); return; }
        if (opcode === 0x9) { try { socket.write(encodeWsPongFrame(payload)); } catch {} }
        if (opcode === 0x1) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg?.type === 'ping') this.send(client, { type: 'pong', ts: Date.now() });
          } catch {}
        }
      }
    });
    socket.on('close', () => this.remove(client));
    socket.on('error', () => this.remove(client));
    this.send(client, { type: 'ws.connected', channel, ts: Date.now() });
    return client;
  }

  subscribeSse(ownerKey: string, res: http.ServerResponse, afterSeq = 0): SseClient {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const client: SseClient = { id: crypto.randomUUID(), res, ownerKey };
    if (!this.sseByOwner.has(ownerKey)) this.sseByOwner.set(ownerKey, new Set());
    this.sseByOwner.get(ownerKey)!.add(client);
    res.write(`: connected\n\n`);
    if (afterSeq > 0) {
      const backlog = this.ownerBacklog.get(ownerKey) || [];
      for (const item of backlog) {
        if (item.seq > afterSeq) {
          res.write(`id: ${item.seq}\ndata: ${item.data}\n\n`);
        }
      }
    }
    const ping = setInterval(() => {
      if (res.writableEnded) { clearInterval(ping); return; }
      try { res.write(`: ping ${Date.now()}\n\n`); } catch { clearInterval(ping); }
    }, 20000);
    res.on('close', () => {
      clearInterval(ping);
      const set = this.sseByOwner.get(ownerKey);
      if (set) { set.delete(client); if (set.size === 0) this.sseByOwner.delete(ownerKey); }
    });
    return client;
  }

  send(client: WsClient, payload: unknown): void {
    if (!client.alive || client.socket.destroyed) return;
    try { client.socket.write(encodeWsTextFrame(JSON.stringify(payload))); } catch { this.remove(client); }
  }

  broadcast(channel: string, payload: unknown): void {
    const ownerKey = channel.includes('::') ? channel.split('::')[0] : '';
    const enriched = payload && typeof payload === 'object' ? { ...(payload as any), seq: this.seq++ } : payload;
    const text = JSON.stringify(enriched);
    const frame = encodeWsTextFrame(text);
    const set = this.channels.get(channel);
    if (set) {
      for (const c of [...set]) {
        if (!c.alive || c.socket.destroyed) { this.remove(c); continue; }
        try { c.socket.write(frame); } catch { this.remove(c); }
      }
    }
    if (ownerKey) this.emitSse(ownerKey, (enriched as any)?.seq || this.seq++, text);
  }

  broadcastOwner(ownerKey: string, payload: unknown): void {
    this.deliverLocalOwner(ownerKey, payload);
    if (this.clusterBus && payload && typeof payload === 'object') {
      this.clusterBus.publish(`owner:${ownerKey}`, String((payload as any).type || 'event'), payload as Record<string, unknown>, this.nodeId);
    }
  }

  private deliverLocalOwner(ownerKey: string, payload: unknown): void {
    const seq = this.seq++;
    const enriched = payload && typeof payload === 'object' ? { ...(payload as any), seq } : payload;
    const text = JSON.stringify(enriched);
    const frame = encodeWsTextFrame(text);
    for (const [ch, set] of this.channels.entries()) {
      if (!ch.startsWith(`${ownerKey}::`)) continue;
      for (const c of [...set]) {
        if (!c.alive || c.socket.destroyed) { this.remove(c); continue; }
        try { c.socket.write(frame); } catch { this.remove(c); }
      }
    }
    this.emitSse(ownerKey, seq, text);
  }

  private emitSse(ownerKey: string, seq: number, text: string): void {
    let backlog = this.ownerBacklog.get(ownerKey);
    if (!backlog) { backlog = []; this.ownerBacklog.set(ownerKey, backlog); }
    backlog.push({ seq, data: text });
    if (backlog.length > 80) backlog.splice(0, backlog.length - 80);
    const set = this.sseByOwner.get(ownerKey);
    if (!set) return;
    const chunk = `id: ${seq}\ndata: ${text}\n\n`;
    for (const c of [...set]) {
      if (c.res.writableEnded) { set.delete(c); continue; }
      try { c.res.write(chunk); } catch { set.delete(c); }
    }
  }

  remove(client: WsClient): void {
    client.alive = false;
    const set = this.channels.get(client.channel);
    if (set) { set.delete(client); if (set.size === 0) this.channels.delete(client.channel); }
  }
}

export function proxyWebSocketUpgrade(
  req: http.IncomingMessage,
  clientSocket: net.Socket,
  head: Buffer,
  upstreamHost: string,
  upstreamPort: number,
  upstreamPath: string,
): void {
  const startedAt = Date.now();
  let got101 = false;
  let loggedClose = false;
  const logClosedBefore101 = () => {
    if (!got101 && !loggedClose) {
      loggedClose = true;
      console.warn(`[ws-proxy] closed before 101 (${Date.now() - startedAt}ms) for ${upstreamHost}:${upstreamPort}${upstreamPath}`);
    }
  };
  const upstream = net.connect(upstreamPort, upstreamHost, () => {
    const hdrLines = [
      `GET ${upstreamPath} HTTP/1.1`,
      `Host: ${upstreamHost}:${upstreamPort}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
    ];
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (!v || lk === 'host' || lk === 'connection' || lk === 'upgrade' || lk === 'sec-websocket-extensions') continue;
      hdrLines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    }
    upstream.write(hdrLines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    let checkedStatus = false;
    upstream.once('data', (chunk) => {
      if (!checkedStatus) {
        checkedStatus = true;
        const firstLine = chunk.toString('latin1').split('\r\n')[0] || '';
        if (/^HTTP\/1\.[01]\s+101\b/.test(firstLine)) {
          got101 = true;
        } else {
          console.warn(`[ws-proxy] non-101 upstream response for ${upstreamHost}:${upstreamPort}${upstreamPath}: ${firstLine}`);
        }
      }
    });
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.setTimeout(0);
  clientSocket.setTimeout(0);
  try { upstream.setNoDelay(true); } catch {}
  try { clientSocket.setNoDelay(true); } catch {}
  upstream.on('error', (err) => {
    console.warn(`[ws-proxy] upstream error ${upstreamHost}:${upstreamPort}${upstreamPath}: ${err.message}`);
    try { clientSocket.destroy(); } catch {}
  });
  clientSocket.on('error', (err) => {
    console.warn(`[ws-proxy] client error ${upstreamHost}:${upstreamPort}${upstreamPath}: ${err.message}`);
    try { upstream.destroy(); } catch {}
  });
  clientSocket.on('close', () => { logClosedBefore101(); try { upstream.destroy(); } catch {} });
  upstream.on('close', () => { logClosedBefore101(); try { clientSocket.destroy(); } catch {} });
}
