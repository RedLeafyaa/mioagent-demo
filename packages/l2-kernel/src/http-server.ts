import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { MioKernel } from './kernel.ts';

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export function buildKernelHttpServer(kernel: MioKernel): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname === '/healthz') {
        return sendJson(res, 200, {
          ok: true,
          profile: kernel.config.profile,
          drivers: {
            storage: kernel.storage.driverName,
            eventBus: kernel.eventBus.driverName,
            sessionBlob: kernel.blobStore.driverName,
            sandbox: `${kernel.sandboxProvider.mode}:${kernel.sandboxProvider.driverType}`,
            auth: kernel.auth.driverName,
          },
          features: kernel.config.features,
          dshPool: kernel.dshPool.getStats(),
        });
      }
      const ctx = await kernel.auth.authenticate(req.headers);
      if (!ctx) return sendJson(res, 401, { error: 'UNAUTHORIZED' });

      if (req.method === 'GET' && url.pathname === '/api/v4/conversations') {
        const keys = await kernel.storage.listKeys('conversations', `${ctx.ownerKey}:`, ctx);
        return sendJson(res, 200, { tenantId: ctx.tenantId, ownerKey: ctx.ownerKey, keys });
      }
      if (req.method === 'POST' && url.pathname === '/api/v4/chat/turn') {
        const body = await readJsonBody(req);
        const convId = String(body.convId ?? `conv_${crypto.randomBytes(4).toString('hex')}`);
        return sendJson(res, 200, await kernel.runConversationTurn(ctx, convId, String(body.text ?? ''), body.toolCall as never));
      }
      if (req.method === 'POST' && url.pathname === '/api/v4/sandboxes/exec') {
        if (!kernel.config.features.scriptSandbox) {
          return sendJson(res, 403, { error: 'FEATURE_DISABLED', message: 'Script sandbox disabled in slim profile' });
        }
        if (!kernel.rbac.can(ctx, 'exec', 'sandbox:script')) {
          await kernel.audit.record({ tenantId: ctx.tenantId, userId: ctx.userId, action: 'sandbox.exec', resource: 'sandbox:script', status: 'denied' });
          return sendJson(res, 403, { error: 'RBAC_DENIED' });
        }
        const body = await readJsonBody(req);
        const cmd = Array.isArray(body.cmd) ? body.cmd.map(String) : ['python3', '-c', 'print("ok")'];
        return sendJson(res, 200, await kernel.sandboxProvider.runScript(ctx, String(body.convId ?? 'default'), cmd));
      }
      if (req.method === 'GET' && url.pathname === '/api/v4/audit') {
        if (!kernel.config.features.auditLog || !kernel.rbac.can(ctx, 'read', 'admin:audit')) {
          return sendJson(res, 403, { error: 'AUDIT_FORBIDDEN_OR_DISABLED' });
        }
        const keys = await kernel.storage.listKeys('audit', '', ctx);
        return sendJson(res, 200, { count: keys.length, keys });
      }
      return sendJson(res, 404, { error: 'NOT_FOUND', path: url.pathname });
    } catch (err: unknown) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}