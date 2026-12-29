import crypto from 'node:crypto';
import net from 'node:net';
import type { SqliteKvStore } from '../storage.ts';
import type { RequestCtx } from '../auth.ts';
import { decryptSecret, encryptSecret } from '../capability-token.ts';

interface LocalizedMeta {
  name: { en: string; 'zh-CN': string };
  description: { en: string; 'zh-CN': string };
}

const SYSTEM_CONNECTOR_DEFS: Array<LocalizedMeta & { id: string; internalId: string; transport: string }> = [
  {
    id: 'core.web_fetch', internalId: 'curl', transport: 'stdio',
    name: { en: 'Web Search & Fetch Sandbox', 'zh-CN': '公共联网检索沙盒' },
    description: { en: 'Fetch and inspect public web pages safely inside an isolated sandbox.', 'zh-CN': '在隔离沙盒中安全检索并读取公开网页内容。' },
  },
  {
    id: 'core.cloud_browser', internalId: 'browser', transport: 'stdio',
    name: { en: 'Cloud Browser Sandbox (v4)', 'zh-CN': '云端原生浏览器沙盒 (v4)' },
    description: { en: 'Isolated Chrome browser with live view, click/type control, and manual takeover.', 'zh-CN': '隔离容器化 Chrome 浏览器，支持实时画面、自动化操作与人工接管。' },
  },
  {
    id: 'core.workspace_docs', internalId: 'docs', transport: 'stdio',
    name: { en: 'Workspace Docs & Memory', 'zh-CN': '工作区文档与记忆助手' },
    description: { en: 'Create, search, and update workspace Markdown documents and long-term memory.', 'zh-CN': '创建、检索并更新工作区文档与个人长期记忆。' },
  },
  {
    id: 'core.script_sandbox', internalId: 'script', transport: 'stdio',
    name: { en: 'Script / Linux Sandbox', 'zh-CN': '脚本 / Linux 沙盒' },
    description: { en: 'Run isolated commands and data scripts with explicit per-action approval.', 'zh-CN': '在隔离环境中运行命令与数据处理脚本（每次执行均需确认）。' },
  },
  {
    id: 'core.platform_settings', internalId: 'platform', transport: 'stdio',
    name: { en: 'Platform Settings Assistant', 'zh-CN': '平台用户设置助手' },
    description: { en: 'Manage skills, MCP connectors, preferences, and approval policies from chat.', 'zh-CN': '在对话中直接管理技能、MCP 连接器、偏好设置与审批策略。' },
  },
];

const PLATFORM_PRESET_DEFS: Array<LocalizedMeta & { id: string; url: string; transport: string; defaultEnabled: boolean; category: string }> = [
  {
    id: 'platform.deepwiki', url: 'https://mcp.deepwiki.com/mcp', transport: 'streamable-http', defaultEnabled: true, category: 'domain',
    name: { en: 'DeepWiki Docs', 'zh-CN': 'DeepWiki 开源文档' },
    description: { en: 'Query documentation and architecture knowledge for public GitHub repositories.', 'zh-CN': '检索 GitHub 开源仓库的架构文档与代码问答。' },
  },
  {
    id: 'platform.weather_demo', url: 'https://demo-weather.sidetrip.ai/mcp', transport: 'streamable-http', defaultEnabled: false, category: 'tool',
    name: { en: 'Weather Forecast Demo', 'zh-CN': '天气预报示例服务' },
    description: { en: 'Sample Streamable HTTP MCP connector for live weather forecasts.', 'zh-CN': '用于演示 Streamable HTTP MCP 接入的天气查询服务。' },
  },
];

export const SYSTEM_CONNECTORS = SYSTEM_CONNECTOR_DEFS.map((d) => ({
  id: d.id, internalId: d.internalId, name: d.name.en, description: d.description.en,
  tier: 'system', scope: 'system', builtin: true, transport: d.transport, enabled: true, readonly: true,
}));

export const PLATFORM_PRESET_CONNECTORS = PLATFORM_PRESET_DEFS.map((d) => ({
  id: d.id, name: d.name.en, description: d.description.en, url: d.url,
  transport: d.transport, tier: 'platform', scope: 'platform', builtin: true, enabled: d.defaultEnabled, category: d.category,
}));

export function validateUserMcpUrl(rawUrl: string): { ok: boolean; reason?: string } {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return { ok: false, reason: 'Invalid URL format' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'Only http/https allowed' };
  const host = parsed.hostname.toLowerCase();
  if (['localhost', '0.0.0.0', '::1'].includes(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, reason: `SSRF blocked: ${host}` };
  }
  const v = net.isIP(host);
  if (v === 4) {
    const seg = host.split('.').map(Number);
    if (seg[0] === 10 || seg[0] === 127 || seg[0] === 0 || (seg[0] === 169 && seg[1] === 254) || (seg[0] === 172 && seg[1] >= 16 && seg[1] <= 31) || (seg[0] === 192 && seg[1] === 168)) {
      return { ok: false, reason: `SSRF blocked private IPv4: ${host}` };
    }
  } else if (v === 6 && (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd'))) {
    return { ok: false, reason: `SSRF blocked private IPv6: ${host}` };
  }
  return { ok: true };
}

function parseJsonRpcResponseText(text: string): any {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch {}
  let lastParsed: any = null;
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try { lastParsed = JSON.parse(payload); } catch {}
    }
  }
  return lastParsed;
}

async function mcpRpcCall(url: string, method: string, params: Record<string, any>, headers?: Record<string, string>, token?: string, sessionId?: string, timeoutMs = 8000): Promise<{ ok: boolean; status: number; result?: any; error?: any; sessionId?: string }> {
  const chk = validateUserMcpUrl(url);
  if (!chk.ok) return { ok: false, status: 400, error: chk.reason };
  const reqHeaders: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'user-agent': 'MioAgent-MCP/4.0',
    ...(headers || {}),
  };
  if (token) reqHeaders.authorization = `Bearer ${token.trim()}`;
  if (sessionId) reqHeaders['mcp-session-id'] = sessionId;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method, params }),
      signal: ctrl.signal,
    });
    const newSid = r.headers.get('mcp-session-id') || sessionId || '';
    const txt = (await r.text()).slice(0, 64000);
    const parsed = parseJsonRpcResponseText(txt);
    if (!r.ok) return { ok: false, status: r.status, error: parsed?.error || txt.slice(0, 300), sessionId: newSid };
    if (parsed?.error) return { ok: false, status: r.status, error: parsed.error, sessionId: newSid };
    return { ok: true, status: r.status, result: parsed?.result, sessionId: newSid };
  } catch (err: any) {
    return { ok: false, status: 0, error: String(err?.message || err).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeStreamableHttpMcp(url: string, headers?: Record<string, string>, token?: string): Promise<Record<string, any>> {
  const init = await mcpRpcCall(url, 'initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'MioAgent', version: '4.0' },
  }, headers, token, undefined, 10000);
  if (!init.ok) return { ok: false, url, isMcp: false, error: typeof init.error === 'string' ? init.error : JSON.stringify(init.error) };
  const serverInfo = init.result?.serverInfo || null;
  const isMcp = Boolean(serverInfo || init.result?.protocolVersion || init.result?.capabilities);
  return { ok: true, url, statusCode: init.status, isMcp, transport: isMcp ? 'streamable-http' : 'unknown', serverInfo, suggestedName: serverInfo?.name || new URL(url).hostname };
}

export async function listStreamableHttpMcpTools(url: string, headers?: Record<string, string>, token?: string): Promise<{ tools: any[]; sessionId?: string }> {
  const init = await mcpRpcCall(url, 'initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'MioAgent', version: '4.0' },
  }, headers, token, undefined, 5000);
  if (!init.ok) return { tools: [] };
  const listed = await mcpRpcCall(url, 'tools/list', {}, headers, token, init.sessionId, 5000);
  if (!listed.ok || !Array.isArray(listed.result?.tools)) return { tools: [], sessionId: init.sessionId };
  return { tools: listed.result.tools, sessionId: listed.sessionId };
}

export async function callStreamableHttpMcpTool(url: string, toolName: string, args: Record<string, any>, headers?: Record<string, string>, token?: string, sessionId?: string): Promise<any> {
  let sid = sessionId;
  if (!sid) {
    const init = await mcpRpcCall(url, 'initialize', {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'MioAgent', version: '4.0' },
    }, headers, token, undefined, 6000);
    if (!init.ok) return { ok: false, error: init.error || 'MCP_INIT_FAILED' };
    sid = init.sessionId;
  }
  const called = await mcpRpcCall(url, 'tools/call', { name: toolName, arguments: args || {} }, headers, token, sid, 15000);
  if (!called.ok) return { ok: false, error: called.error || 'MCP_TOOL_CALL_FAILED' };
  return { ok: true, result: called.result };
}

export type ConnectorMutationEvent = {
  ownerKey: string;
  connectorId: string;
  name: string;
  action: 'added' | 'enabled' | 'disabled' | 'deleted';
  version: number;
};

const VALID_MCP_PERM_POLICIES = new Set(['first_confirm', 'read_write', 'auto_allow', 'always_ask']);

function normalizePermPolicy(raw: unknown): string {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_MCP_PERM_POLICIES.has(s) ? s : 'first_confirm';
}

export class ConnectorsPlugin {
  private readonly storage: SqliteKvStore;
  private readonly secret: string;
  private readonly allowLoopback: boolean;
  private readonly onMutate?: (ev: ConnectorMutationEvent) => void;

  constructor(storage: SqliteKvStore, opts?: { secret?: string; allowLoopback?: boolean; onMutate?: (ev: ConnectorMutationEvent) => void }) {
    this.storage = storage;
    this.secret = opts?.secret || process.env.MIO_MASTER_KEY || process.env.MIO_INTERNAL_SECRET || 'mio-dev-secret-change-me';
    this.allowLoopback = Boolean(opts?.allowLoopback);
    this.onMutate = opts?.onMutate;
  }

  getCatalogVersion(ownerKey: string): number {
    const meta = this.storage.get<{ version?: number } | null>('connector_catalog_ver', ownerKey, null);
    return Number(meta?.version || 1);
  }

  private bumpCatalogVersion(ownerKey: string, note: string): number {
    const meta = this.storage.get<{ version?: number; notes?: Array<{ ver: number; text: string }> } | null>(
      'connector_catalog_ver',
      ownerKey,
      { version: 1, notes: [] },
    );
    const nextVer = Number(meta?.version || 1) + 1;
    const notes = [...(Array.isArray(meta?.notes) ? meta!.notes! : []), { ver: nextVer, text: note }].slice(-30);
    this.storage.set('connector_catalog_ver', ownerKey, { version: nextVer, notes, updatedAt: Date.now() });
    return nextVer;
  }

  private isSystemId(id: string): boolean {
    return id.startsWith('core.') || SYSTEM_CONNECTOR_DEFS.some((c) => c.id === id || c.internalId === id);
  }
  private isPlatformId(id: string): boolean {
    return PLATFORM_PRESET_DEFS.some((c) => c.id === id);
  }

  private publicize(raw: any) {
    const { token: _t, apiKeyEnc: _k, lastFour: _lf, ...pub } = raw || {};
    const authType = String(pub.authType || (pub.hasToken ? 'bearer' : (pub.headers && Object.keys(pub.headers).length ? 'custom' : 'none')));
    return {
      ...pub,
      authType,
      apiKeyHeader: pub.apiKeyHeader || '',
      hasToken: Boolean(pub.hasToken || raw?.token || raw?.apiKeyEnc),
      permissionPolicy: normalizePermPolicy(pub.permissionPolicy),
      tier: 'user',
      builtin: false,
    };
  }

  private applyAuthFields(item: any, body: Record<string, any>, isCreate: boolean): void {
    const hasExplicitAuth = typeof body.authType === 'string' && body.authType.trim() !== '';
    const rawTok = typeof body.token === 'string' ? body.token.trim() : '';
    const rawApiKey = typeof body.apiKey === 'string'
      ? body.apiKey.trim()
      : (typeof body.headerValue === 'string' ? body.headerValue.trim() : '');
    const hasHeadersObj = body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers) && Object.keys(body.headers).length > 0;

    let authType = hasExplicitAuth
      ? String(body.authType).trim().toLowerCase()
      : (isCreate
          ? (rawTok ? 'bearer' : (rawApiKey ? 'apikey' : (hasHeadersObj ? 'custom' : 'none')))
          : String(item.authType || (item.hasToken ? 'bearer' : 'none')));

    if (!['none', 'bearer', 'apikey', 'custom'].includes(authType)) {
      authType = rawTok ? 'bearer' : (rawApiKey ? 'apikey' : 'none');
    }

    item.authType = authType;
    delete item.lastFour;
    if (authType === 'none') {
      item.token = '';
      item.apiKeyEnc = '';
      item.apiKeyHeader = '';
      item.hasToken = false;
      item.headers = {};
      return;
    }

    if (authType === 'bearer') {
      item.apiKeyEnc = '';
      item.apiKeyHeader = '';
      if (rawTok) {
        item.token = encryptSecret(rawTok, this.secret);
        item.hasToken = true;
      } else if (isCreate) {
        item.token = '';
        item.hasToken = Boolean(item.token);
      }
      if (hasHeadersObj) item.headers = { ...body.headers };
      return;
    }

    // apikey or custom header
    const hdrName = String(body.apiKeyHeader || item.apiKeyHeader || 'X-API-Key').trim().slice(0, 64) || 'X-API-Key';
    item.apiKeyHeader = hdrName;
    if (rawApiKey) {
      item.apiKeyEnc = encryptSecret(rawApiKey, this.secret);
      item.token = '';
      item.hasToken = true;
    } else if (hasHeadersObj) {
      item.headers = { ...body.headers };
      item.hasToken = true;
    }
  }

  list(ctx: RequestCtx) {
    const lang: 'en' | 'zh-CN' = ctx.lang === 'zh-CN' ? 'zh-CN' : 'en';
    const platOverrides = this.storage.get<Record<string, boolean>>('platform_connector_overrides', ctx.ownerKey, {});
    const sysList = SYSTEM_CONNECTOR_DEFS.map((d) => ({
      id: d.id, internalId: d.internalId, name: d.name[lang] || d.name.en, description: d.description[lang] || d.description.en,
      tier: 'system', scope: 'system', builtin: true, transport: d.transport, enabled: true, readonly: true,
    }));
    const platList = PLATFORM_PRESET_DEFS.map((d) => ({
      id: d.id, name: d.name[lang] || d.name.en, description: d.description[lang] || d.description.en, url: d.url,
      transport: d.transport, tier: 'platform', scope: 'platform', builtin: true, category: d.category,
      enabled: typeof platOverrides[d.id] === 'boolean' ? platOverrides[d.id] : d.defaultEnabled,
    }));
    const rawUser = this.storage.get<any[]>('user_connectors', ctx.ownerKey, []);
    const userList = rawUser.map((u) => this.publicize(u));
    return {
      ok: true, tiers: { system: sysList, platform: platList, user: userList },
      systemConnectors: sysList, platformConnectors: platList, userConnectors: userList,
      connectors: [...sysList, ...platList, ...userList],
    };
  }

  listActiveRemoteMcp(ctx: RequestCtx): Array<{ id: string; name: string; url: string; headers?: Record<string, string>; token?: string; tier: string }> {
    const platOverrides = this.storage.get<Record<string, boolean>>('platform_connector_overrides', ctx.ownerKey, {});
    const platActive = PLATFORM_PRESET_DEFS
      .filter((d) => (typeof platOverrides[d.id] === 'boolean' ? platOverrides[d.id] : d.defaultEnabled))
      .map((d) => ({ id: d.id, name: d.name.en, url: d.url, tier: 'platform' }));
    const rawUser = this.storage.get<any[]>('user_connectors', ctx.ownerKey, []);
    const userActive = rawUser
      .filter((u) => u && u.enabled !== false && u.url)
      .map((u) => ({ id: u.id, name: u.name, url: u.url, headers: u.headers, token: u.token, tier: 'user' }));
    const seen = new Set<string>();
    const merged: Array<{ id: string; name: string; url: string; headers?: Record<string, string>; token?: string; tier: string }> = [];
    for (const item of [...userActive, ...platActive]) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      merged.push(item);
    }
    return merged;
  }

  add(ctx: RequestCtx, body: Record<string, any>) {
    const name = String(body.name || '').trim().slice(0, 80);
    const url = String(body.url || '').trim();
    const transport = String(body.transport || 'streamable-http').trim().toLowerCase();
    if (!name) return { status: 400, body: { ok: false, error: 'INVALID_NAME', message: ctx.lang === 'en' ? 'Please enter a connector name' : '请输入连接器名称' } };
    if (transport === 'stdio') return { status: 400, body: { ok: false, error: 'FORBIDDEN_TRANSPORT', message: 'Security policy: stdio is forbidden for user MCP connectors' } };
    if (transport !== 'streamable-http') return { status: 400, body: { ok: false, error: 'UNSUPPORTED_TRANSPORT', message: 'Only Streamable HTTP MCP is supported' } };
    if (String(body.authType || '').toLowerCase() === 'oauth') return { status: 400, body: { ok: false, error: 'OAUTH_NOT_SUPPORTED' } };
    const chk = this.allowLoopback ? { ok: /^https?:\/\//i.test(url), reason: 'Invalid URL format' } : validateUserMcpUrl(url);
    if (!chk.ok) return { status: 400, body: { ok: false, error: 'INVALID_URL', message: chk.reason } };
    const list = this.storage.get<any[]>('user_connectors', ctx.ownerKey, []);
    const item: any = {
      id: `umcp-${crypto.randomBytes(5).toString('hex')}`,
      name, url, transport: 'streamable-http', tier: 'user', builtin: false, enabled: true,
      headers: body.headers && typeof body.headers === 'object' ? { ...body.headers } : {},
      authType: 'none', apiKeyHeader: '', apiKeyEnc: '', hasToken: false, token: '',
      permissionPolicy: normalizePermPolicy(body.permissionPolicy),
      createdAt: Date.now(),
    };
    this.applyAuthFields(item, body, true);
    list.unshift(item);
    this.storage.set('user_connectors', ctx.ownerKey, list.slice(0, 50));
    const version = this.bumpCatalogVersion(ctx.ownerKey, `已新增连接器 ${name} (${item.id})`);
    try { this.onMutate?.({ ownerKey: ctx.ownerKey, connectorId: item.id, name, action: 'added', version }); } catch {}
    return { status: 201, body: { ok: true, connector: this.publicize(item), catalogVersion: version } };
  }

  update(ctx: RequestCtx, id: string, body: Record<string, any>) {
    if (this.isSystemId(id)) return { status: 403, body: { ok: false, error: 'SYSTEM_CONNECTOR_READONLY', message: 'L2 system connectors are strictly read-only (RL-03)' } };
    if (this.isPlatformId(id)) {
      const overrides = this.storage.get<Record<string, boolean>>('platform_connector_overrides', ctx.ownerKey, {});
      const def = PLATFORM_PRESET_DEFS.find((d) => d.id === id)!;
      const prevEnabled = typeof overrides[id] === 'boolean' ? overrides[id] : def.defaultEnabled;
      if (typeof body.enabled === 'boolean') overrides[id] = body.enabled;
      this.storage.set('platform_connector_overrides', ctx.ownerKey, overrides);
      const nextEnabled = overrides[id] ?? def.defaultEnabled;
      let version = this.getCatalogVersion(ctx.ownerKey);
      if (nextEnabled !== prevEnabled) {
        version = this.bumpCatalogVersion(ctx.ownerKey, `${nextEnabled ? '已启用' : '已停用'}连接器 ${def.name['zh-CN'] || def.name.en} (${id})`);
        try { this.onMutate?.({ ownerKey: ctx.ownerKey, connectorId: id, name: def.name.en, action: nextEnabled ? 'enabled' : 'disabled', version }); } catch {}
      }
      return { status: 200, body: { ok: true, connector: { id, name: def.name[ctx.lang] || def.name.en, url: def.url, tier: 'platform', builtin: true, enabled: nextEnabled }, catalogVersion: version } };
    }
    const list = this.storage.get<any[]>('user_connectors', ctx.ownerKey, []);
    const item = list.find((c) => c.id === id);
    if (!item) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    const prevEnabled = item.enabled !== false;
    let configChanged = false;
    if (typeof body.enabled === 'boolean') item.enabled = body.enabled;
    if (typeof body.name === 'string' && body.name.trim()) item.name = body.name.trim().slice(0, 80);
    if (body.permissionPolicy !== undefined) {
      item.permissionPolicy = normalizePermPolicy(body.permissionPolicy);
      configChanged = true;
    }
    if (typeof body.url === 'string' && body.url.trim() && body.url.trim() !== item.url) {
      const nextUrl = body.url.trim();
      const chk = this.allowLoopback ? { ok: /^https?:\/\//i.test(nextUrl), reason: 'Invalid URL format' } : validateUserMcpUrl(nextUrl);
      if (!chk.ok) return { status: 400, body: { ok: false, error: 'INVALID_URL', message: chk.reason } };
      item.url = nextUrl;
      configChanged = true;
    }
    if (
      body.authType !== undefined ||
      body.token !== undefined ||
      body.apiKey !== undefined ||
      body.apiKeyHeader !== undefined ||
      body.headerValue !== undefined ||
      body.headers !== undefined
    ) {
      this.applyAuthFields(item, body, false);
      configChanged = true;
    }
    item.updatedAt = Date.now();
    this.storage.set('user_connectors', ctx.ownerKey, list);
    const nextEnabled = item.enabled !== false;
    let version = this.getCatalogVersion(ctx.ownerKey);
    if (nextEnabled !== prevEnabled) {
      version = this.bumpCatalogVersion(ctx.ownerKey, `${nextEnabled ? '已启用' : '已停用'}连接器 ${item.name} (${id})`);
      try { this.onMutate?.({ ownerKey: ctx.ownerKey, connectorId: id, name: item.name, action: nextEnabled ? 'enabled' : 'disabled', version }); } catch {}
    } else if (configChanged) {
      version = this.bumpCatalogVersion(ctx.ownerKey, `已更新连接器 ${item.name} (${id})`);
      try { this.onMutate?.({ ownerKey: ctx.ownerKey, connectorId: id, name: item.name, action: 'added', version }); } catch {}
    }
    return { status: 200, body: { ok: true, connector: this.publicize(item), catalogVersion: version } };
  }

  async probe(ctx: RequestCtx, id: string) {
    const all = [...PLATFORM_PRESET_CONNECTORS, ...this.storage.get<any[]>('user_connectors', ctx.ownerKey, [])];
    const item: any = all.find((c) => c.id === id);
    if (!item) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    let plainToken = '';
    if (item.token) {
      try { plainToken = decryptSecret(String(item.token), this.secret); } catch { plainToken = String(item.token); }
    }
    const headers: Record<string, string> = item.headers && typeof item.headers === 'object' ? { ...item.headers } : {};
    if (item.apiKeyEnc && item.apiKeyHeader) {
      try { headers[String(item.apiKeyHeader)] = decryptSecret(String(item.apiKeyEnc), this.secret); } catch {}
    }
    return { status: 200, body: await probeStreamableHttpMcp(item.url, headers, plainToken || undefined) };
  }

  remove(ctx: RequestCtx, id: string) {
    if (this.isSystemId(id) || this.isPlatformId(id)) return { status: 403, body: { ok: false, error: 'SYSTEM_CONNECTOR_READONLY', message: 'L2 system/platform connectors cannot be deleted (RL-03)' } };
    const list = this.storage.get<any[]>('user_connectors', ctx.ownerKey, []);
    const target = list.find((c) => c.id === id);
    const next = list.filter((c) => c.id !== id);
    if (!target || next.length === list.length) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    this.storage.set('user_connectors', ctx.ownerKey, next);
    const version = this.bumpCatalogVersion(ctx.ownerKey, `已删除连接器 ${target.name || id} (${id})`);
    try { this.onMutate?.({ ownerKey: ctx.ownerKey, connectorId: id, name: target.name || id, action: 'deleted', version }); } catch {}
    return { status: 200, body: { ok: true, deleted: true, id, catalogVersion: version } };
  }
}
