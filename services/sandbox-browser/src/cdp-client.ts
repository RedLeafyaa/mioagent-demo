import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ChromePageTarget {
  id: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
}

export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const INTERNAL_PORTS = new Set(['8790', '8902']);

function isBlockedIpv4String(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a > 255 || b > 255 || Number(m[3]) > 255 || Number(m[4]) > 255) return true;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

export function isBlockedBrowserUrl(rawUrl: string, resourceType = 'document'): { blocked: boolean; reason?: string } {
  const s = String(rawUrl || '').trim();
  if (!s) return { blocked: false };
  if (s === 'about:blank') return { blocked: false };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { blocked: true, reason: 'INVALID_URL' };
  }
  const proto = u.protocol.toLowerCase();
  if (proto === 'data:' || proto === 'blob:') {
    return resourceType === 'document'
      ? { blocked: true, reason: `DISALLOWED_DOCUMENT_SCHEME:${proto}` }
      : { blocked: false };
  }
  if (proto !== 'http:' && proto !== 'https:') {
    return { blocked: true, reason: `DISALLOWED_SCHEME:${proto}` };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.azure.com' ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    return { blocked: true, reason: `BLOCKED_HOST:${host}` };
  }
  if (isBlockedIpv4String(host)) {
    return { blocked: true, reason: `BLOCKED_PRIVATE_IP:${host}` };
  }
  if (host.startsWith('::ffff:')) {
    const tail = host.slice(7);
    if (isBlockedIpv4String(tail)) {
      return { blocked: true, reason: `BLOCKED_IPV6_MAPPED:${host}` };
    }
    const hm = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hm) {
      const hi = parseInt(hm[1], 16);
      const lo = parseInt(hm[2], 16);
      const mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isBlockedIpv4String(mapped)) {
        return { blocked: true, reason: `BLOCKED_IPV6_MAPPED:${mapped}` };
      }
    } else {
      return { blocked: true, reason: `BLOCKED_IPV6_MAPPED:${host}` };
    }
  }
  if (/^fe80:/i.test(host) || /^f[cd][0-9a-f]{0,2}:/i.test(host)) {
    return { blocked: true, reason: `BLOCKED_IPV6_LOCAL:${host}` };
  }
  if (u.port && INTERNAL_PORTS.has(u.port)) {
    return { blocked: true, reason: `BLOCKED_INTERNAL_PORT:${u.port}` };
  }
  return { blocked: false };
}

export function assertSafeTargetUrl(rawUrl: string): string {
  const chk = isBlockedBrowserUrl(rawUrl, 'document');
  if (chk.blocked) {
    throw new Error(`SSRF_BLOCKED: ${chk.reason || 'forbidden URL'}`);
  }
  return new URL(rawUrl).toString();
}

export async function dockerRun(args: string[], timeoutMs = 20_000): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('docker', args, { timeout: timeoutMs });
}

export async function ensureSandboxNetwork(networkName: string): Promise<void> {
  try {
    await dockerRun(['network', 'inspect', networkName], 5_000);
  } catch {
    await dockerRun(
      ['network', 'create', '--driver', 'bridge', '-o', 'com.docker.network.bridge.enable_icc=false', networkName],
      10_000
    );
  }
}

export async function fetchChromePageTargets(port: number): Promise<ChromePageTarget[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) return [];
  const raw = (await res.json()) as Array<Record<string, unknown>>;
  return raw
    .filter((t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && typeof t.id === 'string')
    .map((t) => ({
      id: String(t.id),
      title: String(t.title ?? ''),
      url: String(t.url ?? ''),
      webSocketDebuggerUrl: String(t.webSocketDebuggerUrl),
    }));
}

export async function createChromeTab(port: number, url = 'about:blank'): Promise<ChromePageTarget> {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`CREATE_TAB_FAILED:${res.status}`);
  const t = (await res.json()) as Record<string, unknown>;
  return {
    id: String(t.id),
    title: String(t.title ?? ''),
    url: String(t.url ?? url),
    webSocketDebuggerUrl: String(t.webSocketDebuggerUrl ?? ''),
  };
}

export async function closeChromeTab(port: number, targetId: string): Promise<boolean> {
  const res = await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`);
  return res.ok;
}

export async function waitForChromeCdp(
  port: number,
  timeoutMs = 18_000
): Promise<{ chromeVersion: string; targets: ChromePageTarget[] }> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'CDP_NOT_READY';
  while (Date.now() < deadline) {
    try {
      const verRes = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (verRes.ok) {
        const ver = (await verRes.json()) as { Browser?: string };
        const targets = await fetchChromePageTargets(port);
        if (targets.length > 0) {
          return { chromeVersion: ver.Browser ?? 'Chrome', targets };
        }
      }
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`CHROME_CDP_TIMEOUT: ${lastErr}`);
}

/** Persistent CDP WebSocket connection supporting commands + Page.screencastFrame events */
export class CdpConnection {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private eventHandlers = new Map<string, Array<(params: Record<string, unknown>) => void>>();

  async connect(wsUrl: string, timeoutMs = 10_000): Promise<void> {
    this.close();
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP_CONNECT_TIMEOUT')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); this.ws = ws; resolve(); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP_CONNECT_ERROR')); });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: Record<string, unknown>;
            error?: { message?: string };
          };
          if (typeof msg.id === 'number') {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              if (msg.error) p.reject(new Error(`CDP_ERROR:${msg.error.message ?? 'unknown'}`));
              else p.resolve(msg.result ?? {});
            }
          } else if (msg.method) {
            const list = this.eventHandlers.get(msg.method);
            if (list) for (const fn of list) fn(msg.params ?? {});
          }
        } catch {}
      });
      ws.addEventListener('close', () => {
        for (const [, p] of this.pending) p.reject(new Error('CDP_CLOSED'));
        this.pending.clear();
      });
    });
  }

  on(method: string, cb: (params: Record<string, unknown>) => void): void {
    const arr = this.eventHandlers.get(method) ?? [];
    arr.push(cb);
    this.eventHandlers.set(method, arr);
  }

  call(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP_NOT_OPEN:${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP_TIMEOUT:${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  isOpen(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  close(): void {
    if (this.ws) { try { this.ws.close(); } catch {} this.ws = null; }
    this.pending.clear();
    this.eventHandlers.clear();
  }
}