import http from 'node:http';
import crypto from 'node:crypto';
import type { SandboxRuntimeType } from '../../../packages/shared-protocol/src/index.ts';

interface BrowserLease {
  sessionId: string;
  tenantId: string;
  ownerKey: string;
  driver: SandboxRuntimeType;
  createdAt: string;
  novncPath: string;
}

export function createBrowserSandboxServer(defaultDriver: SandboxRuntimeType = 'docker'): http.Server {
  const leases = new Map<string, BrowserLease>();
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'sandbox-browser', defaultDriver, activeLeases: leases.size, supported: ['docker', 'cloud-hypervisor'] }));
    }
    if (req.method === 'POST' && url.pathname === '/v1/browser/sessions') {
      const sessionId = `brw_${crypto.randomBytes(5).toString('hex')}`;
      const lease: BrowserLease = {
        sessionId,
        tenantId: String(req.headers['x-mio-tenant-id'] ?? 'default'),
        ownerKey: String(req.headers['x-mio-owner-key'] ?? 'default'),
        driver: defaultDriver,
        createdAt: new Date().toISOString(),
        novncPath: `/novnc/${sessionId}`,
      };
      leases.set(sessionId, lease);
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(lease));
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/v1/browser/sessions/')) {
      const id = url.pathname.split('/').pop() ?? '';
      const deleted = leases.delete(id);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: deleted, sessionId: id }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.SANDBOX_BROWSER_PORT ?? '8902');
  const drv = (process.env.BROWSER_SANDBOX_DRIVER ?? 'docker') as SandboxRuntimeType;
  createBrowserSandboxServer(drv).listen(port, '127.0.0.1', () => {
    console.log(`[Browser Sandbox Pool] listening on http://127.0.0.1:${port} (driver=${drv})`);
  });
}