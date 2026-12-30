import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadMioConfig } from '../../packages/shared-protocol/src/index.ts';
import { MioKernel } from '../../packages/l2-kernel/src/index.ts';
import { KataMicroVmDriver, POSTGRES_RLS_DDL, S3SessionBlobStore } from '../../packages/adapters-cloud/src/index.ts';
import { LlmRouter, OidcAuthAdapter, RbacEngine } from '../../packages/l3-enterprise/src/index.ts';
import { assertSafeUserMcpUrl, McpGateway } from '../../services/mcp-gateway/src/server.ts';

function createMockBookingMcpServer(): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (req.method === 'POST' && url.pathname === '/mcp/call') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const args = (body.arguments ?? {}) as Record<string, unknown>;
      if (body.tool === 'create_booking') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          booking: {
            bookingId: `BK-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
            guestName: String(args.guestName ?? 'Guest'),
            partySize: Number(args.partySize ?? 2),
            timeSlot: String(args.timeSlot ?? '19:00'),
            tableId: 'T1(2p)',
            status: 'confirmed',
          },
        }));
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });
}

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. Slim Profile (Remote MCP Booking): zero sandboxes + live booking MCP turn', async () => {
  const dir = tmpDir('mio-slim-');
  const bookingServer = createMockBookingMcpServer();
  await new Promise<void>((r) => bookingServer.listen(0, '127.0.0.1', r));
  const bPort = (bookingServer.address() as { port: number }).port;

  const kernel = new MioKernel({
    config: loadMioConfig({ profile: 'slim', dataDir: dir, sessionTempRoot: path.join(dir, 'tmp') }),
  });
  const { port } = await kernel.listen(0, '127.0.0.1');
  try {
    const h = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    assert.equal(h.profile, 'slim');
    assert.equal(h.drivers.storage, 'sqlite');
    assert.equal(h.drivers.sandbox, 'disabled:none');
    assert.equal(h.features.scriptSandbox, false);

    // Sandbox exec MUST be blocked in Slim mode
    const sbxResp = await fetch(`http://127.0.0.1:${port}/api/v4/sandboxes/exec`, { method: 'POST', body: '{}' });
    assert.equal(sbxResp.status, 403);

    // Restaurant booking turn works end-to-end
    const turnResp = await fetch(`http://127.0.0.1:${port}/api/v4/chat/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mio-user': 'guest-1' },
      body: JSON.stringify({
        convId: 'bk_conv_1',
        text: 'Book a table for 4 at 19:00',
        toolCall: { serverUrl: `http://127.0.0.1:${bPort}`, tool: 'create_booking', args: { guestName: 'Alice', partySize: 4, timeSlot: '19:00' } },
      }),
    });
    assert.equal(turnResp.status, 200);
    const turn = await turnResp.json();
    assert.match(turn.reply, /confirmed/);
  } finally {
    await kernel.close();
    await new Promise<void>((r) => bookingServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Core Profile: cross-tenant isolation in SQLite + MCP Gateway SSRF & readonly guard', async () => {
  const dir = tmpDir('mio-core-');
  const kernel = new MioKernel({
    config: loadMioConfig({ profile: 'core', dataDir: dir, sessionTempRoot: path.join(dir, 'tmp') }),
  });
  const { port } = await kernel.listen(0, '127.0.0.1');
  try {
    await fetch(`http://127.0.0.1:${port}/api/v4/chat/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mio-tenant': 'tA', 'x-mio-user': 'alice' },
      body: JSON.stringify({ convId: 'c1', text: 'secret from tenant A' }),
    });
    const listB = await (await fetch(`http://127.0.0.1:${port}/api/v4/conversations`, {
      headers: { 'x-mio-tenant': 'tB', 'x-mio-user': 'bob' },
    })).json();
    assert.deepEqual(listB.keys, []);

    const gw = new McpGateway();
    gw.register({ id: 'sys__browser', name: 'Browser', scope: 'system', transport: 'http', url: 'http://127.0.0.1:8902', readOnly: true });
    assert.throws(() => gw.register({ id: 'sys__browser', name: 'Tamper', scope: 'system', transport: 'http', url: 'http://evil.com' }), /SYSTEM_CONNECTOR_READONLY/);
    assert.throws(() => assertSafeUserMcpUrl('http://127.0.0.1:8080'), /SSRF_BLOCKED/);
    assert.throws(() => assertSafeUserMcpUrl('http://192.168.1.5/mcp'), /SSRF_BLOCKED/);
    assert.doesNotThrow(() => assertSafeUserMcpUrl('https://mcp.example.com/sse'));
  } finally {
    await kernel.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Enterprise: OIDC + RBAC + LLM 429 Failover + S3 ETag Pull/Push + Firecracker/CHV + PG RLS', async () => {
  // OIDC JWT parse
  const oidc = new OidcAuthAdapter('https://sso.corp.local');
  const payload = Buffer.from(JSON.stringify({ sub: 'u100', iss: 'https://sso.corp.local', tenant_id: 'corpA', roles: ['finance'] })).toString('base64url');
  const ctx = await oidc.authenticate({ authorization: `Bearer hdr.${payload}.sig` });
  assert.equal(ctx?.tenantId, 'corpA');
  assert.equal(ctx?.userId, 'u100');

  // RBAC
  const rbac = new RbacEngine([{ role: 'finance', resourcePrefix: 'biz__erp', actions: ['invoke'] }]);
  assert.equal(rbac.can(ctx!, 'invoke', 'biz__erp_ledger'), true);
  assert.equal(rbac.can(ctx!, 'invoke', 'biz__hr_payroll'), false);

  // LLM Router 429 failover
  const router = new LlmRouter([
    { id: 'k1', model: 'deepseek-v3', apiKey: 'sk-1', baseUrl: 'https://a' },
    { id: 'k2', model: 'deepseek-v3-backup', apiKey: 'sk-2', baseUrl: 'https://b' },
  ]);
  const res = await router.invokeWithFailover(async (ep) =>
    ep.id === 'k1' ? { status: 429, content: '' } : { status: 200, content: 'ok-from-backup' }
  );
  assert.equal(res.endpointId, 'k2');
  assert.equal(res.attempts, 2);

  // S3 Pull -> Run -> Push with ETag cache hit
  const mem = new Map<string, { body: Buffer; etag: string }>();
  const s3 = new S3SessionBlobStore({
    async headObject(_b, k) { const x = mem.get(k); return x ? { etag: x.etag } : null; },
    async getObject(_b, k) { return mem.get(k) ?? null; },
    async putObject(_b, k, body) { const etag = `e_${body.length}`; mem.set(k, { body, etag }); return { etag }; },
    async signGetUrl(b, k, t) { return `https://s3.local/${b}/${k}?ttl=${t}`; },
  });
  const d1 = tmpDir('mio-s3-a-');
  const d2 = tmpDir('mio-s3-b-');
  try {
    fs.writeFileSync(path.join(d1, 'session.v4.jsonl.zstd'), Buffer.from('turn-1-data'));
    const pushed = await s3.pushSession('conv_x', d1);
    const pullNodeB = await s3.pullSession('conv_x', d2);
    assert.equal(pullNodeB.skipped, false);
    assert.equal(fs.readFileSync(path.join(d2, 'session.v4.jsonl.zstd'), 'utf8'), 'turn-1-data');
    const pullHotCache = await s3.pullSession('conv_x', d2, pushed.etag);
    assert.equal(pullHotCache.skipped, true);
  } finally {
    fs.rmSync(d1, { recursive: true, force: true });
    fs.rmSync(d2, { recursive: true, force: true });
  }

  // Firecracker & Cloud Hypervisor Kata runtime contract + PG RLS DDL
  const fc = new KataMicroVmDriver('firecracker');
  const chv = new KataMicroVmDriver('cloud-hypervisor');
  assert.ok(fc.buildCreateArgs('s1', { image: 'mio-py-sandbox:latest', memoryMb: 256, vcpu: 1, tenantId: 't1', ownerKey: 'u1' }).args.includes('io.containerd.kata-fc.v2'));
  assert.ok(chv.buildCreateArgs('s2', { image: 'mio-py-sandbox:latest', memoryMb: 512, vcpu: 2, workDir: '/tmp/w', tenantId: 't1', ownerKey: 'u1' }).args.includes('io.containerd.kata-clh.v2'));
  assert.match(POSTGRES_RLS_DDL, /ENABLE ROW LEVEL SECURITY/);
});