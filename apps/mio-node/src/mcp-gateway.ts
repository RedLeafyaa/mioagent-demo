import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { SqliteKvStore } from './storage.ts';
import type { ClusterEventBus } from './cluster-adapters.ts';
import { decryptSecret } from './capability-token.ts';
import { PLATFORM_PRESET_CONNECTORS } from './plugins/connectors.ts';

const MAX_CONNECTOR_NAME_LEN = 40;
const MAX_TOOL_DESC_LEN = 120;
const MAX_CALL_OUTPUT_BYTES = 16 * 1024;
const INLINE_TOOL_THRESHOLD = 8;

function isPrivateIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) {
    const s = ip.split('.').map(Number);
    return (
      s[0] === 0 ||
      s[0] === 10 ||
      s[0] === 127 ||
      (s[0] === 100 && s[1] >= 64 && s[1] <= 127) ||
      (s[0] === 169 && s[1] === 254) ||
      (s[0] === 172 && s[1] >= 16 && s[1] <= 31) ||
      (s[0] === 192 && s[1] === 168)
    );
  }
  if (v === 6) {
    const low = ip.toLowerCase();
    if (low === '::' || low === '::1' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd')) {
      return true;
    }
    if (low.startsWith('::ffff:')) {
      return isPrivateIp(low.slice(7));
    }
  }
  return false;
}

/**
 * Strict SSRF + DNS Pinning guard: validates scheme, blocks private hostnames/literals,
 * and checks every resolved DNS IPv4/IPv6 record is public.
 */
export async function assertSafePublicUrlWithDns(
  rawUrl: string,
  opts?: { allowLoopback?: boolean },
): Promise<{ ok: true; url: URL; addresses: string[] } | { ok: false; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'INVALID_URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'SSRF_BLOCKED_SCHEME' };
  }
  const host = parsed.hostname.toLowerCase();
  if (opts?.allowLoopback) {
    return { ok: true, url: parsed, addresses: [host] };
  }
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { ok: false, error: `SSRF_BLOCKED_HOST:${host}` };
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) return { ok: false, error: `SSRF_BLOCKED_IP:${host}` };
    return { ok: true, url: parsed, addresses: [host] };
  }
  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (!records.length) return { ok: false, error: `DNS_EMPTY:${host}` };
    for (const r of records) {
      if (isPrivateIp(r.address)) {
        return { ok: false, error: `SSRF_BLOCKED_DNS_IP:${r.address}` };
      }
    }
    return { ok: true, url: parsed, addresses: records.map((r) => r.address) };
  } catch {
    return { ok: false, error: `DNS_LOOKUP_FAILED:${host}` };
  }
}

/**
 * Neutralizes user-injected spoofed catalog fence tags so user text can never mimic
 * control-plane metadata blocks.
 */
export function sanitizeUserPromptTags(text: string): string {
  return String(text || '').replace(/<\/?tenant_mcp_catalog[^>]*>/gi, (m) => m.replace(/</g, '＜').replace(/>/g, '＞'));
}

export type McpPermissionPolicy = 'first_confirm' | 'read_write' | 'auto_allow' | 'always_ask';

export interface CachedToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
}

const WRITE_TOOL_TOKENS = new Set([
  'write', 'edit', 'patch', 'update', 'create', 'add', 'insert', 'delete', 'del',
  'remove', 'rm', 'drop', 'truncate', 'exec', 'execute', 'run', 'shell', 'bash',
  'cmd', 'powershell', 'eval', 'send', 'post', 'put', 'publish', 'push', 'deploy',
  'transfer', 'pay', 'charge', 'approve', 'kill', 'stop', 'restart', 'chmod', 'chown',
  'mv', 'move', 'rename', 'copy', 'cp', 'mkdir', 'set', 'toggle', 'install',
  'uninstall', 'reset', 'clear', 'modify', 'save', 'upload', 'submit', 'trigger', 'invoke',
]);

const READ_TOOL_TOKENS = new Set([
  'get', 'list', 'ls', 'read', 'cat', 'view', 'show', 'find', 'search', 'glob',
  'grep', 'query', 'inspect', 'describe', 'spec', 'stat', 'info', 'status',
  'check', 'ping', 'health', 'count', 'fetch', 'preview', 'summary', 'schema',
  'help', 'lookup', 'batch',
]);

/**
 * Deterministic, fail-closed L2 read/write classifier.
 * Never trusts LLM self-claims; uses remote MCP server annotations first, then token lists.
 */
export function classifyMcpToolAccess(toolName: string, spec?: CachedToolSpec | null): 'read' | 'write' {
  if (spec?.annotations?.destructiveHint === true) return 'write';
  if (spec?.annotations?.readOnlyHint === false) return 'write';
  if (spec?.annotations?.readOnlyHint === true) return 'read';
  const normalized = String(toolName || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  for (const tok of tokens) {
    if (WRITE_TOOL_TOKENS.has(tok)) return 'write';
  }
  for (const tok of tokens) {
    if (READ_TOOL_TOKENS.has(tok)) return 'read';
  }
  return 'write';
}

interface OwnedConnector {
  id: string;
  name: string;
  url: string;
  tier: 'platform' | 'user';
  enabled: boolean;
  permissionPolicy: McpPermissionPolicy;
  headers: Record<string, string>;
  token: string;
}

function parseJsonRpcText(text: string): any {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch {}
  let last: any = null;
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try { last = JSON.parse(payload); } catch {}
    }
  }
  return last;
}

function sanitizeToolList(rawTools: any[]): CachedToolSpec[] {
  if (!Array.isArray(rawTools)) return [];
  return rawTools.slice(0, 64).map((t) => {
    const rawAnn = t?.annotations && typeof t.annotations === 'object' ? t.annotations : null;
    const annotations = rawAnn
      ? {
          ...(typeof rawAnn.readOnlyHint === 'boolean' ? { readOnlyHint: rawAnn.readOnlyHint } : {}),
          ...(typeof rawAnn.destructiveHint === 'boolean' ? { destructiveHint: rawAnn.destructiveHint } : {}),
        }
      : undefined;
    return {
      name: String(t?.name || 'tool').slice(0, 64),
      description: String(t?.description || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TOOL_DESC_LEN),
      inputSchema: t?.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      ...(annotations && Object.keys(annotations).length ? { annotations } : {}),
    };
  });
}

function formatCompactSignature(t: CachedToolSpec): string {
  const props = t.inputSchema?.properties && typeof t.inputSchema.properties === 'object' ? t.inputSchema.properties : {};
  const required = new Set<string>(Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : []);
  const sigArgs = Object.entries(props)
    .slice(0, 6)
    .map(([k, v]: [string, any]) => `${k}${required.has(k) ? '' : '?'}: ${String(v?.type || 'any')}`)
    .join(', ');
  return `  • ${t.name}(${sigArgs}) — ${t.description || 'no description'}`;
}

export class McpGateway {
  private readonly storage: SqliteKvStore;
  private readonly secret: string;
  private readonly bus: ClusterEventBus | null;
  private readonly allowLoopback: boolean;
  private readonly nodeId: string;
  private readonly activeCalls = new Map<string, Set<AbortController>>();
  private readonly unsubBus: (() => void) | null = null;

  constructor(opts: {
    storage: SqliteKvStore;
    secret: string;
    bus?: ClusterEventBus | null;
    allowLoopback?: boolean;
    nodeId?: string;
  }) {
    this.storage = opts.storage;
    this.secret = opts.secret;
    this.bus = opts.bus || null;
    this.allowLoopback = Boolean(opts.allowLoopback);
    this.nodeId = opts.nodeId || `node-${crypto.randomBytes(3).toString('hex')}`;
    if (this.bus) {
      this.unsubBus = this.bus.subscribe('connector.revoked', (env) => {
        if (env.originNodeId === this.nodeId) return;
        const ownerKey = String(env.payload?.ownerKey || '');
        const connectorId = String(env.payload?.connectorId || '');
        const reason = String(env.payload?.reason || 'disabled');
        if (ownerKey && connectorId) {
          this.abortLocalCalls(ownerKey, connectorId, reason);
        }
      });
    }
  }

  close(): void {
    if (this.unsubBus) this.unsubBus();
  }

  private callKey(ownerKey: string, connectorId: string): string {
    return `${ownerKey}::${connectorId}`;
  }

  private registerCall(ownerKey: string, connectorId: string, ctrl: AbortController): void {
    const k = this.callKey(ownerKey, connectorId);
    let set = this.activeCalls.get(k);
    if (!set) { set = new Set(); this.activeCalls.set(k, set); }
    set.add(ctrl);
  }

  private unregisterCall(ownerKey: string, connectorId: string, ctrl: AbortController): void {
    const k = this.callKey(ownerKey, connectorId);
    const set = this.activeCalls.get(k);
    if (set) {
      set.delete(ctrl);
      if (set.size === 0) this.activeCalls.delete(k);
    }
  }

  private abortLocalCalls(ownerKey: string, connectorId: string, reason: string): number {
    const k = this.callKey(ownerKey, connectorId);
    const set = this.activeCalls.get(k);
    if (!set) return 0;
    let count = 0;
    for (const ctrl of [...set]) {
      try {
        ctrl.abort(new Error(reason === 'deleted' ? 'CONNECTOR_NOT_FOUND' : 'CONNECTOR_DISABLED'));
        count += 1;
      } catch {}
    }
    this.activeCalls.delete(k);
    return count;
  }

  revokeConnector(ownerKey: string, connectorId: string, reason: 'disabled' | 'deleted'): number {
    const aborted = this.abortLocalCalls(ownerKey, connectorId, reason);
    if (reason === 'deleted') {
      this.storage.delete('connector_schemas', `${ownerKey}:${connectorId}`);
    }
    if (this.bus) {
      this.bus.publish('connector.revoked', 'connector.revoked', { ownerKey, connectorId, reason }, this.nodeId);
    }
    return aborted;
  }

  private resolveOwnedConnector(
    ownerKey: string,
    connectorId: string,
  ): { ok: true; connector: OwnedConnector } | { ok: false; code: 'CONNECTOR_NOT_FOUND' | 'CONNECTOR_DISABLED'; message: string } {
    const userList = this.storage.get<any[]>('user_connectors', ownerKey, []);
    const uHit = userList.find((c) => c && c.id === connectorId);
    if (uHit) {
      if (uHit.enabled === false) {
        return { ok: false, code: 'CONNECTOR_DISABLED', message: '用户已停用该连接器，请勿继续调用' };
      }
      let decryptedToken = '';
      if (uHit.token) {
        try { decryptedToken = decryptSecret(String(uHit.token), this.secret); } catch { decryptedToken = ''; }
      }
      const headers: Record<string, string> = uHit.headers && typeof uHit.headers === 'object' ? { ...uHit.headers } : {};
      if (uHit.apiKeyEnc) {
        try {
          const hdrName = String(uHit.apiKeyHeader || 'X-API-Key').trim() || 'X-API-Key';
          headers[hdrName] = decryptSecret(String(uHit.apiKeyEnc), this.secret);
        } catch {}
      }
      const rawPol = String(uHit.permissionPolicy || '').trim().toLowerCase();
      const permissionPolicy: McpPermissionPolicy =
        rawPol === 'read_write' || rawPol === 'auto_allow' || rawPol === 'always_ask' ? rawPol : 'first_confirm';
      return {
        ok: true,
        connector: {
          id: String(uHit.id),
          name: String(uHit.name || uHit.id).slice(0, MAX_CONNECTOR_NAME_LEN),
          url: String(uHit.url || ''),
          tier: 'user',
          enabled: true,
          permissionPolicy,
          headers,
          token: decryptedToken,
        },
      };
    }

    const pHit = PLATFORM_PRESET_CONNECTORS.find((p) => p.id === connectorId);
    if (pHit) {
      const overrides = this.storage.get<Record<string, boolean>>('platform_connector_overrides', ownerKey, {});
      const enabled = typeof overrides[pHit.id] === 'boolean' ? overrides[pHit.id] : pHit.enabled;
      if (!enabled) {
        return { ok: false, code: 'CONNECTOR_DISABLED', message: '用户已停用该连接器，请勿继续调用' };
      }
      return {
        ok: true,
        connector: {
          id: pHit.id,
          name: pHit.name.slice(0, MAX_CONNECTOR_NAME_LEN),
          url: pHit.url,
          tier: 'platform',
          enabled: true,
          permissionPolicy: 'auto_allow',
          headers: {},
          token: '',
        },
      };
    }

    // Uniform error for both nonexistent and other-tenant IDs (zero enumeration).
    return { ok: false, code: 'CONNECTOR_NOT_FOUND', message: 'CONNECTOR_NOT_FOUND' };
  }

  inspectCallPermission(
    ownerKey: string,
    connectorId: string,
    toolName: string,
  ):
    | { ok: false; code: 'CONNECTOR_NOT_FOUND' | 'CONNECTOR_DISABLED'; message: string }
    | {
        ok: true;
        tier: 'platform' | 'user';
        connectorId: string;
        connectorName: string;
        permissionPolicy: McpPermissionPolicy;
        toolAccess: 'read' | 'write';
      } {
    const resolved = this.resolveOwnedConnector(ownerKey, connectorId);
    if (!resolved.ok) return resolved;
    const conn = resolved.connector;
    const cached = this.getCachedTools(ownerKey, connectorId);
    const spec = cached.find((t) => t.name === toolName) || null;
    return {
      ok: true,
      tier: conn.tier,
      connectorId: conn.id,
      connectorName: conn.name,
      permissionPolicy: conn.permissionPolicy,
      toolAccess: classifyMcpToolAccess(toolName, spec),
    };
  }

  private async rpc(
    ownerKey: string,
    conn: OwnedConnector,
    method: string,
    params: Record<string, any>,
    sessionId?: string,
    timeoutMs = 15000,
  ): Promise<{ ok: boolean; status: number; result?: any; error?: any; sessionId?: string; aborted?: boolean }> {
    const chk = await assertSafePublicUrlWithDns(conn.url, { allowLoopback: this.allowLoopback });
    if (!chk.ok) return { ok: false, status: 403, error: chk.error };

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': 'MioAgent-MCP-Gateway/4.0',
      ...conn.headers,
    };
    if (conn.token) headers.authorization = `Bearer ${conn.token}`;
    if (sessionId) headers['mcp-session-id'] = sessionId;

    const ctrl = new AbortController();
    this.registerCall(ownerKey, conn.id, ctrl);
    const timer = setTimeout(() => ctrl.abort(new Error('MCP_TIMEOUT')), timeoutMs);
    try {
      const resp = await fetch(chk.url.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method, params }),
        signal: ctrl.signal,
      });
      const newSid = resp.headers.get('mcp-session-id') || sessionId || '';
      const raw = (await resp.text()).slice(0, 65536);
      const parsed = parseJsonRpcText(raw);
      if (!resp.ok) return { ok: false, status: resp.status, error: parsed?.error || raw.slice(0, 300), sessionId: newSid };
      if (parsed?.error) return { ok: false, status: resp.status, error: parsed.error, sessionId: newSid };
      return { ok: true, status: resp.status, result: parsed?.result, sessionId: newSid };
    } catch (err: any) {
      const aborted = ctrl.signal.aborted;
      const reasonMsg = String((ctrl.signal.reason as any)?.message || err?.message || err).slice(0, 200);
      return { ok: false, status: 0, error: reasonMsg, aborted };
    } finally {
      clearTimeout(timer);
      this.unregisterCall(ownerKey, conn.id, ctrl);
    }
  }

  async refreshConnectorSchema(ownerKey: string, connectorId: string): Promise<{ ok: boolean; tools: CachedToolSpec[]; error?: string }> {
    const resolved = this.resolveOwnedConnector(ownerKey, connectorId);
    if (!resolved.ok) return { ok: false, tools: [], error: resolved.code };
    const conn = resolved.connector;
    const init = await this.rpc(ownerKey, conn, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'MioAgent-Gateway', version: '4.0' },
    }, undefined, 8000);
    if (!init.ok) return { ok: false, tools: [], error: String(init.error || 'INIT_FAILED') };
    const listed = await this.rpc(ownerKey, conn, 'tools/list', {}, init.sessionId, 8000);
    if (!listed.ok) return { ok: false, tools: [], error: String(listed.error || 'LIST_FAILED') };
    const tools = sanitizeToolList(listed.result?.tools || []);
    this.storage.set('connector_schemas', `${ownerKey}:${conn.id}`, { tools, updatedAt: Date.now() });
    return { ok: true, tools };
  }

  getCachedTools(ownerKey: string, connectorId: string): CachedToolSpec[] {
    const rec = this.storage.get<{ tools?: CachedToolSpec[] } | null>('connector_schemas', `${ownerKey}:${connectorId}`, null);
    return Array.isArray(rec?.tools) ? rec!.tools! : [];
  }

  async describeTools(
    ownerKey: string,
    connectorId: string,
    query = '',
  ): Promise<{ ok: boolean; code?: string; message?: string; connectorId: string; tools?: CachedToolSpec[] }> {
    const resolved = this.resolveOwnedConnector(ownerKey, connectorId);
    if (!resolved.ok) {
      return { ok: false, code: resolved.code, message: resolved.message, connectorId };
    }
    let tools = this.getCachedTools(ownerKey, connectorId);
    if (!tools.length) {
      const refreshed = await this.refreshConnectorSchema(ownerKey, connectorId);
      if (refreshed.ok) tools = refreshed.tools;
    }
    const q = String(query || '').trim().toLowerCase();
    const matched = q
      ? tools.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q)).slice(0, 5)
      : tools.slice(0, 5);
    return { ok: true, connectorId, tools: matched.length ? matched : tools.slice(0, 5) };
  }

  async callTool(
    ownerKey: string,
    connectorId: string,
    toolName: string,
    args: Record<string, any> = {},
  ): Promise<{ ok: boolean; code?: string; error?: any; result?: any; updatedSchema?: CachedToolSpec }> {
    // 1. Live authorization & enabled check (never trusted from 300s capability token!)
    const resolved = this.resolveOwnedConnector(ownerKey, connectorId);
    if (!resolved.ok) {
      return { ok: false, code: resolved.code, error: resolved.message };
    }
    const conn = resolved.connector;

    const init = await this.rpc(ownerKey, conn, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'MioAgent-Gateway', version: '4.0' },
    }, undefined, 8000);
    if (!init.ok) {
      return { ok: false, code: init.aborted ? String(init.error) : 'MCP_INIT_FAILED', error: init.error };
    }

    const called = await this.rpc(ownerKey, conn, 'tools/call', {
      name: String(toolName),
      arguments: args && typeof args === 'object' ? args : {},
    }, init.sessionId, 15000);

    if (!called.ok) {
      const errStr = typeof called.error === 'string' ? called.error : JSON.stringify(called.error || '');
      // Self-heal stale tool schema on tool-not-found / invalid params
      if (!called.aborted && /not found|unknown tool|invalid param|schema|missing required/i.test(errStr)) {
        const refreshed = await this.refreshConnectorSchema(ownerKey, connectorId);
        const updatedSchema = refreshed.tools.find((t) => t.name === toolName);
        return { ok: false, code: 'MCP_SCHEMA_MISMATCH', error: errStr.slice(0, 500), updatedSchema };
      }
      return { ok: false, code: called.aborted ? String(called.error) : 'MCP_TOOL_CALL_FAILED', error: errStr.slice(0, 500) };
    }

    const rawOut = JSON.stringify(called.result ?? {});
    const truncated = rawOut.length > MAX_CALL_OUTPUT_BYTES
      ? { truncated: true, text: rawOut.slice(0, MAX_CALL_OUTPUT_BYTES) }
      : called.result;
    return { ok: true, result: truncated };
  }

  private getActiveConnectorsMeta(ownerKey: string): Array<{ id: string; name: string; tier: 'platform' | 'user'; tools: CachedToolSpec[] }> {
    const out: Array<{ id: string; name: string; tier: 'platform' | 'user'; tools: CachedToolSpec[] }> = [];
    const userList = this.storage.get<any[]>('user_connectors', ownerKey, []);
    for (const u of userList) {
      if (!u || u.enabled === false || !u.id) continue;
      out.push({
        id: String(u.id),
        name: String(u.name || u.id).slice(0, MAX_CONNECTOR_NAME_LEN),
        tier: 'user',
        tools: this.getCachedTools(ownerKey, String(u.id)),
      });
    }
    const overrides = this.storage.get<Record<string, boolean>>('platform_connector_overrides', ownerKey, {});
    for (const p of PLATFORM_PRESET_CONNECTORS) {
      const enabled = typeof overrides[p.id] === 'boolean' ? overrides[p.id] : p.enabled;
      if (!enabled) continue;
      out.push({
        id: p.id,
        name: p.name.slice(0, MAX_CONNECTOR_NAME_LEN),
        tier: 'platform',
        tools: this.getCachedTools(ownerKey, p.id),
      });
    }
    return out;
  }

  /**
   * Two-stage progressive catalog builder optimized for KV Cache prefix preservation.
   */
  buildCatalogInjection(
    ownerKey: string,
    opts: { userPrompt: string; lastInjectedVer: number; forceFull?: boolean },
  ): { block: string; version: number; mode: 'empty' | 'unchanged' | 'delta' | 'full' } {
    const verMeta = this.storage.get<{ version?: number; notes?: Array<{ ver: number; text: string }> } | null>(
      'connector_catalog_ver',
      ownerKey,
      { version: 1, notes: [] },
    );
    const currentVer = Number(verMeta?.version || 1);
    const active = this.getActiveConnectorsMeta(ownerKey);
    const promptLow = String(opts.userPrompt || '').toLowerCase();
    const mentioned = active.filter((c) => promptLow.includes(`@${c.id.toLowerCase()}`) || promptLow.includes(`@${c.name.toLowerCase()}`));

    // Case 1: Subsequent turn with unchanged catalog version & no explicit @mention -> 0 tokens!
    if (!opts.forceFull && opts.lastInjectedVer === currentVer && mentioned.length === 0) {
      return { block: '', version: currentVer, mode: 'unchanged' };
    }

    // Case 2: Mid-conversation mutation -> 1-line incremental delta (never mutates earlier turns!)
    if (!opts.forceFull && opts.lastInjectedVer > 0 && opts.lastInjectedVer !== currentVer) {
      const notes = (verMeta?.notes || []).filter((n) => n.ver > opts.lastInjectedVer).map((n) => n.text).slice(-5);
      const mentionBlock = mentioned.length
        ? `\n${mentioned.map((c) => `- ${c.id}（${c.name}）:\n${c.tools.slice(0, 8).map(formatCompactSignature).join('\n')}`).join('\n')}`
        : '';
      const line = notes.length
        ? `[MCP 状态变更] ${notes.join('；')}`
        : `[MCP 状态变更] 连接器列表已更新（当前可用：${active.map((c) => c.id).join(', ') || '无'}）`;
      return { block: `${line}${mentionBlock}`, version: currentVer, mode: 'delta' };
    }

    // Case 3: First turn or post-compaction full catalog
    if (!active.length) {
      return { block: '', version: currentVer, mode: 'empty' };
    }
    const totalTools = active.reduce((sum, c) => sum + c.tools.length, 0);
    const lines: string[] = [];

    if (totalTools <= INLINE_TOOL_THRESHOLD) {
      for (const c of active) {
        lines.push(`- ${c.id}（${c.name}）:`);
        if (c.tools.length) {
          for (const t of c.tools) lines.push(formatCompactSignature(t));
        } else {
          lines.push('  • (工具清单按需加载，调用前可先用 tenant_mcp_describe)');
        }
      }
    } else {
      for (const c of active) {
        if (mentioned.some((m) => m.id === c.id)) {
          lines.push(`- ${c.id}（${c.name}，已 @ 指定）:`);
          for (const t of c.tools.slice(0, 12)) lines.push(formatCompactSignature(t));
        } else {
          const sample = c.tools.slice(0, 4).map((t) => t.name).join(', ');
          lines.push(`- ${c.id}（${c.name}，${c.tools.length}个工具）: ${sample || '按需查询'}`);
        }
      }
      lines.push('提示：调用前先用 tenant_mcp_describe(connectorId, query) 获取精确参数签名。');
    }

    const block = `<tenant_mcp_catalog untrusted="true">\n${lines.join('\n')}\n</tenant_mcp_catalog>`;
    return { block, version: currentVer, mode: 'full' };
  }
}
