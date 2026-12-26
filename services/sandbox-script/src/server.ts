import http from 'node:http';
import type { SandboxRuntimeDriver, SandboxRuntimeType } from '../../../packages/shared-protocol/src/index.ts';
import { DockerRuntimeDriver, NoopRuntimeDriver } from '../../../packages/adapters-local/src/index.ts';
import { KataMicroVmDriver } from '../../../packages/adapters-cloud/src/index.ts';

export function createRuntimeDriver(type: SandboxRuntimeType): SandboxRuntimeDriver {
  if (type === 'firecracker') return new KataMicroVmDriver('firecracker');
  if (type === 'cloud-hypervisor') return new KataMicroVmDriver('cloud-hypervisor');
  if (type === 'docker') return new DockerRuntimeDriver();
  return new NoopRuntimeDriver();
}

export function createScriptSandboxServer(defaultDriver: SandboxRuntimeType = 'docker'): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'sandbox-script', defaultDriver, supported: ['docker', 'firecracker', 'cloud-hypervisor'] }));
    }
    if (req.method === 'POST' && url.pathname === '/v1/sandboxes/run') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const driverType = (body.driver ?? defaultDriver) as SandboxRuntimeType;
      const driver = createRuntimeDriver(driverType);
      try {
        const sbxId = await driver.create(String(body.convId ?? 'req'), {
          image: String(body.image ?? 'mio-py-sandbox:latest'),
          memoryMb: Number(body.memoryMb ?? 256),
          vcpu: Number(body.vcpu ?? 0.5),
          networkEnabled: false,
          tenantId: String(req.headers['x-mio-tenant-id'] ?? 'default'),
          ownerKey: String(req.headers['x-mio-owner-key'] ?? 'default'),
        });
        try {
          const out = await driver.exec(sbxId, Array.isArray(body.cmd) ? body.cmd.map(String) : ['python3', '-V'], Number(body.timeoutMs ?? 30_000));
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(out));
        } finally {
          await driver.destroy(sbxId);
        }
      } catch (err: unknown) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.SANDBOX_SCRIPT_PORT ?? '8901');
  const drv = (process.env.SANDBOX_DRIVER ?? 'docker') as SandboxRuntimeType;
  createScriptSandboxServer(drv).listen(port, '127.0.0.1', () => {
    console.log(`[Script Sandbox Pool] listening on http://127.0.0.1:${port} (driver=${drv})`);
  });
}