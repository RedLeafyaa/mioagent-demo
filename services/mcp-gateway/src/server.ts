import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import type { McpServerSpec } from '../../../packages/shared-protocol/src/index.ts';

/** Blocks loopback, link-local, and RFC1918 private IPs for user (`usr__`) MCPs */
export function assertSafeUserMcpUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('SSRF_BLOCKED: only http/https allowed for user MCP');
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`SSRF_BLOCKED: forbidden host ${host}`);
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(Number);
    const isPrivate =
      parts[0] === 10 ||
      parts[0] === 127 ||
      parts[0] === 0 ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168);
    if (isPrivate) throw new Error(`SSRF_BLOCKED: private IPv4 ${host}`);
  } else if (ipVer === 6) {
    if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      throw new Error(`SSRF_BLOCKED: private IPv6 ${host}`);
    }
  }
  return parsed;
}

export class McpGateway {
  private registry = new Map<string, McpServerSpec>();

  register(spec: McpServerSpec): void {
    const existing = this.registry.get(spec.id);
    if (existing?.scope === 'system' && existing.readOnly) {
      throw new Error('SYSTEM_CONNECTOR_READONLY');
    }
    if (spec.scope === 'user') {
      assertSafeUserMcpUrl(spec.url);
    }
    this.registry.set(spec.id, spec);
  }

  list(): McpServerSpec[] {
    return [...this.registry.values()];
  }

  async invoke(
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
    caller: { tenantId: string; userId: string; roles: string[] }
  ): Promise<unknown> {
    const spec = this.registry.get(serverId);
    if (!spec) throw new Error(`MCP_NOT_FOUND: ${serverId}`);
    if (spec.allowedRoles && spec.allowedRoles.length > 0) {
      const ok = caller.roles.includes('admin') || spec.allowedRoles.some((r) => caller.roles.includes(r));
      if (!ok) throw new Error('MCP_RBAC_DENIED');
    }
    const resp = await fetch(`${spec.url.replace(/\/+$/, '')}/mcp/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-mio-tenant-id': caller.tenantId,
        'x-mio-user-id': caller.userId,
        'x-mio-roles': caller.roles.join(','),
      },
      body: JSON.stringify({ tool, arguments: args }),
    });
    if (!resp.ok) throw new Error(`MCP_UPSTREAM_HTTP_${resp.status}`);
    return resp.json();
  }

  createHttpServer(): http.Server {
    return http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      try {
        if (url.pathname === '/healthz') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, servers: this.list().length }));
        }
        if (req.method === 'POST' && url.pathname === '/v1/mcp/register') {
          this.register(body as McpServerSpec);
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }
        if (req.method === 'POST' && url.pathname === '/v1/mcp/invoke') {
          const roles = String(req.headers['x-mio-roles'] ?? 'member').split(',').filter(Boolean);
          const result = await this.invoke(String(body.serverId), String(body.tool), body.arguments ?? {}, {
            tenantId: String(req.headers['x-mio-tenant-id'] ?? 'default'),
            userId: String(req.headers['x-mio-user-id'] ?? 'default-user'),
            roles,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, result }));
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'NOT_FOUND' }));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes('READONLY') || msg.includes('DENIED') || msg.includes('SSRF') ? 403 : 400;
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: msg }));
      }
    });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const gw = new McpGateway();
  const port = Number(process.env.MCP_GATEWAY_PORT ?? '8810');
  gw.createHttpServer().listen(port, '127.0.0.1', () => {
    console.log(`[MCP Gateway] persistent HTTP/SSE gateway listening on http://127.0.0.1:${port}`);
  });
}