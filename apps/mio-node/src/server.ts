import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { SqliteKvStore } from './storage.ts';
import { ControlWsHub, proxyWebSocketUpgrade } from './ws-hub.ts';
import { hashPassword, makeSessionCookie, readJsonBody, resolveCtx, sendJson, verifyPassword, type RequestCtx } from './auth.ts';
import { DEFAULT_MODELS, loadLlmConfig } from './models.ts';
import { WorkspacePlugin } from './plugins/workspace.ts';
import { UserFilesPlugin } from './plugins/user-files.ts';
import { ConnectorsPlugin } from './plugins/connectors.ts';
import { PersonaMemoryPlugin } from './plugins/persona-memory.ts';
import { ApprovalsPlugin, classifyApprovalCategory } from './plugins/approvals.ts';
import { QuestionsPlugin } from './plugins/questions.ts';
import { BrowserV4Proxy } from './browser-proxy.ts';
import { ScriptSandboxRunner } from './script-runner.ts';
import { NodeAgentRunner, isInternalWakeupMessage, type AgentTaskExecutor } from './dsh-runner.ts';
import { ClusterEventBus, TenantConcurrencyLimiter } from './cluster-adapters.ts';
import { McpGateway, assertSafePublicUrlWithDns } from './mcp-gateway.ts';
import { DelegationOrchestrator } from './delegation.ts';
import { verifyCapabilityToken, type CapabilityClaims } from './capability-token.ts';
import type { DshWarmPool } from './dsh-pool.ts';
import { FetchSpinTracker, readAndExtractResponse, type CurlFetchMode } from './web-extract.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

export interface NodeServerOpts {
  repoRoot: string;
  host?: string;
  port?: number;
  dataDir?: string;
  v4BrowserUrl?: string;
  serveWeb?: boolean;
  nodeId?: string;
  internalSecret?: string;
  storage?: SqliteKvStore;
  clusterBus?: ClusterEventBus;
  mcpGateway?: McpGateway;
  allowLoopbackMcp?: boolean;
  dshPool?: DshWarmPool;
  taskExecutor?: AgentTaskExecutor;
  maxTenantConcurrency?: { maxGuest?: number; maxAccount?: number };
  maxSubagentFanout?: number;
  lockLeaseMs?: number;
  staleSubagentMs?: number;
}

export function createMioNodeServer(opts: NodeServerOpts) {
  const repoRoot = path.resolve(opts.repoRoot);
  const dataDir = path.resolve(opts.dataDir || path.join(repoRoot, '.mio-node-data'));
  const v4BrowserUrl = (opts.v4BrowserUrl || process.env.SANDBOX_BROWSER_URL || 'http://127.0.0.1:8902').replace(/\/+$/, '');
  const serveWeb = opts.serveWeb !== false;
  const nodeId = opts.nodeId || process.env.MIO_NODE_ID || `node-${crypto.randomBytes(3).toString('hex')}`;
  const internalSecret = opts.internalSecret || process.env.MIO_INTERNAL_SECRET || crypto.randomBytes(24).toString('hex');
  let draining = false;

  const ownsStorage = !opts.storage;
  const storage = opts.storage || new SqliteKvStore(path.join(dataDir, 'mio.sqlite'));
  const clusterBus = opts.clusterBus || new ClusterEventBus();
  const limiter = new TenantConcurrencyLimiter(opts.maxTenantConcurrency);
  const wsHub = new ControlWsHub(nodeId);
  wsHub.attachClusterBus(clusterBus);

  const ownsGateway = !opts.mcpGateway;
  const mcpGateway = opts.mcpGateway || new McpGateway({
    storage,
    secret: internalSecret,
    bus: clusterBus,
    allowLoopback: opts.allowLoopbackMcp,
    nodeId,
  });

  const llm = loadLlmConfig(repoRoot);
  const workspace = new WorkspacePlugin(storage, wsHub);
  const userFiles = new UserFilesPlugin(dataDir);
  const connectors = new ConnectorsPlugin(storage, {
    secret: internalSecret,
    allowLoopback: opts.allowLoopbackMcp,
    onMutate: (ev) => {
      if (ev.action === 'disabled' || ev.action === 'deleted') {
        mcpGateway.revokeConnector(ev.ownerKey, ev.connectorId, ev.action);
      } else {
        void mcpGateway.refreshConnectorSchema(ev.ownerKey, ev.connectorId).catch(() => {});
      }
      wsHub.broadcastOwner(ev.ownerKey, {
        type: 'connectors.updated',
        connectorId: ev.connectorId,
        action: ev.action,
        catalogVersion: ev.version,
      });
    },
  });
  const personaMemory = new PersonaMemoryPlugin(storage, wsHub);
  const approvals = new ApprovalsPlugin(storage, wsHub, workspace, connectors, personaMemory);
  const questions = new QuestionsPlugin(storage, wsHub);
  const browser = new BrowserV4Proxy(v4BrowserUrl, wsHub, {
    resolveConversationTitle: (ownerKey: string, convId: string) => {
      if (!convId || convId === 'default' || convId === 'conv-default') return '默认对话';
      const conv = storage.getConversation(ownerKey, convId);
      const t = String(conv?.title || '').trim();
      if (!t || /^conv-[0-9a-f-]{8,}$/i.test(t)) return '未命名对话';
      return t;
    },
  });
  const scriptRunner = new ScriptSandboxRunner(wsHub);
  const spinTracker = new FetchSpinTracker();

  const safeDocSlug = (raw: string, fallback = 'chat'): string =>
    String(raw || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || fallback;
  const safeMdFilename = (rawTitle: string): string => {
    const cleaned = String(rawTitle || 'document')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'document';
    return /\.(md|markdown|txt)$/i.test(cleaned) ? cleaned : `${cleaned}.md`;
  };
  const syncDocToTempFile = (targetCtx: RequestCtx, uiConvId: string, doc: any): any => {
    if (!doc || !doc.id) return doc;
    try {
      const convSlug = safeDocSlug(uiConvId || doc.conversationId || 'chat', 'chat');
      const filename = safeMdFilename(doc.title || 'document');
      const up = userFiles.upload(targetCtx, {
        scope: 'temp',
        folder: convSlug,
        filename,
        content: String(doc.content || ''),
      }).body;
      if (up?.ok && up.path) {
        const updated = workspace.updateDoc(targetCtx, String(doc.id), {
          conversationId: uiConvId || doc.conversationId || '',
          tempPath: String(up.path),
        }).body;
        return updated?.doc || { ...doc, conversationId: uiConvId, tempPath: String(up.path) };
      }
    } catch { /* non-fatal mirror failure */ }
    return doc;
  };
  const deleteDocAndMirror = (targetCtx: RequestCtx, docId: string) => {
    const prev = workspace.getDoc(targetCtx, docId).body?.doc || null;
    const del = workspace.deleteDoc(targetCtx, docId);
    if (del.deleted && prev) {
      if (prev.tempPath) {
        try { userFiles.remove(targetCtx, 'temp', String(prev.tempPath)); } catch { /* ignore */ }
      }
      const hasVault = Boolean(prev.vaultPath && userFiles.statFile(targetCtx.ownerKey, 'vault', String(prev.vaultPath)).exists);
      wsHub.broadcastOwner(targetCtx.ownerKey, {
        type: 'doc.deleted',
        docId: String(prev.id || docId),
        vaultPath: hasVault ? String(prev.vaultPath) : '',
        promotedToVault: hasVault,
      });
    }
    return del;
  };
  const delegation = new DelegationOrchestrator({
    storage,
    wsHub,
    bus: clusterBus,
    nodeId,
    maxFanout: opts.maxSubagentFanout,
    staleSubagentMs: opts.staleSubagentMs,
  });
  const loopbackUrl = `http://127.0.0.1:${opts.port || process.env.PORT || process.env.MIRROR_PORT || 8790}`;
  const runner = new NodeAgentRunner({
    repoRoot,
    dataDir,
    loopbackUrl,
    internalSecret,
    nodeId,
    llm,
    storage,
    wsHub,
    clusterBus,
    limiter,
    mcpGateway,
    delegation,
    workspace,
    userFiles,
    connectors,
    personaMemory,
    approvals,
    browser,
    dshPool: opts.dshPool,
    taskExecutor: opts.taskExecutor,
    lockLeaseMs: opts.lockLeaseMs,
  });

  const webRoot = path.join(repoRoot, 'web');
  const staticCache = new Map<string, { mtimeMs: number; size: number; etag: string; raw: Buffer; gz?: Buffer; br?: Buffer }>();
  const COMPRESSIBLE_EXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);
  const LONG_CACHE_EXT = new Set(['.svg', '.png', '.jpg', '.jpeg', '.webp', '.ico', '.woff2']);

  function getStaticEntry(full: string, ext: string) {
    const st = fs.statSync(full);
    if (!st.isFile()) return null;
    const cached = staticCache.get(full);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
    const raw = fs.readFileSync(full);
    const etag = `"${crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"`;
    const entry: { mtimeMs: number; size: number; etag: string; raw: Buffer; gz?: Buffer; br?: Buffer } = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      etag,
      raw,
    };
    if (COMPRESSIBLE_EXT.has(ext) && raw.length >= 256) {
      entry.gz = zlib.gzipSync(raw, { level: 6 });
      entry.br = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
    }
    staticCache.set(full, entry);
    return entry;
  }

  function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string, searchParams: URLSearchParams): boolean {
    if (!serveWeb || !fs.existsSync(webRoot)) return false;
    const rel = (urlPath === '/login' || urlPath === '/login/' || urlPath === '/register') ? 'login.html' : (urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, ''));
    const full = path.resolve(webRoot, rel);
    if (!full.startsWith(webRoot) || !fs.existsSync(full)) return false;
    const ext = path.extname(full).toLowerCase();
    const entry = getStaticEntry(full, ext);
    if (!entry) return false;

    const cacheControl = ext !== '.html' && searchParams.has('v')
      ? 'public, max-age=31536000, immutable'
      : (LONG_CACHE_EXT.has(ext) ? 'public, max-age=86400' : 'no-cache');

    const baseHeaders: Record<string, string | number> = {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': cacheControl,
      etag: entry.etag,
      vary: 'Accept-Encoding',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'referrer-policy': 'no-referrer',
    };

    const inm = String(req.headers['if-none-match'] || '').trim();
    if (inm && inm === entry.etag) {
      res.writeHead(304, baseHeaders);
      res.end();
      return true;
    }

    const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
    let payload = entry.raw;
    if (entry.br && ae.includes('br')) {
      payload = entry.br;
      baseHeaders['content-encoding'] = 'br';
    } else if (entry.gz && ae.includes('gzip')) {
      payload = entry.gz;
      baseHeaders['content-encoding'] = 'gzip';
    }
    baseHeaders['content-length'] = payload.length;
    res.writeHead(200, baseHeaders);
    if (req.method === 'HEAD') res.end();
    else res.end(payload);
    return true;
  }

  /**
   * Authoritatively verifies the signed out-of-band capability token for `/api/internal/*` routes.
   * Completely ignores any LLM-supplied `tenantId`/`userId` fields in the request body or headers.
   */
  function maybeSpillToolResponse<T extends Record<string, any>>(
    capCtx: RequestCtx,
    toolName: string,
    payload: T,
    thresholdChars = 32768,
  ): T | Record<string, any> {
    let serialized = '';
    try {
      serialized = JSON.stringify(payload);
    } catch {
      return payload;
    }
    if (serialized.length <= thresholdChars) return payload;
    const fname = `${toolName.replace(/[^a-z0-9_-]+/gi, '_')}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.txt`;
    const up = userFiles.upload(capCtx, {
      scope: 'temp',
      folder: 'tool-outputs',
      filename: fname,
      content: serialized,
    });
    if (up.status >= 400 || !up.body?.ok) {
      return payload;
    }
    const spillPath = String(up.body.path || `tool-outputs/${fname}`);
    return {
      ok: payload?.ok !== false,
      spilled: true,
      tool: toolName,
      fullChars: serialized.length,
      spillScope: 'temp',
      spillPath,
      previewHead: serialized.slice(0, 12000),
      previewTail: serialized.slice(-4000),
      hint: `Full output (${serialized.length} chars) saved untruncated to temp space. Call workspace_tool(action="file_read", params={ scope: "temp", path: "${spillPath}", offset: 0, limit: 24576 }) or file_search to inspect any section without data loss.`,
    };
  }

  function resolveInternalCapability(req: http.IncomingMessage): { ok: true; claims: CapabilityClaims; capCtx: RequestCtx } | { ok: false; status: number; error: string } {
    const capHeader = String(req.headers['x-mio-capability-token'] || '').trim();
    const verified = verifyCapabilityToken(capHeader, internalSecret);
    if (!verified.ok) {
      return { ok: false, status: 401, error: verified.error };
    }
    const c = verified.claims;
    const hdrLang = String(req.headers['x-accept-language'] || req.headers['accept-language'] || '').toLowerCase();
    const resolvedLang: 'en' | 'zh-CN' = c.lang || (hdrLang.startsWith('en') ? 'en' : 'zh-CN');
    const capCtx: RequestCtx = {
      tenantId: c.tenantId,
      userId: c.userId,
      ownerKey: c.ownerKey,
      conversationId: c.conversationId,
      sessionToken: '',
      lang: resolvedLang,
      authenticated: true,
      isGuest: c.userId.startsWith('guest-'),
    };
    return { ok: true, claims: c, capCtx };
  }

  function pushInboxItem(ownerKey: string, item: Record<string, any>) {
    const cur = storage.get<any[]>('inbox', ownerKey, []);
    const list = Array.isArray(cur) ? cur.slice() : [];
    if (item.dedupeKey && list.some((x: any) => x?.dedupeKey === item.dedupeKey)) {
      return null;
    }
    const rec = {
      id: item.id || `inbox-${crypto.randomBytes(4).toString('hex')}`,
      read: false,
      createdAt: Date.now(),
      ...item,
    };
    list.unshift(rec);
    const trimmed = list.slice(0, 100);
    storage.set('inbox', ownerKey, trimmed);
    const unreadCount = trimmed.filter((x: any) => !x.read).length;
    wsHub.broadcastOwner(ownerKey, { type: 'inbox.updated', unreadCount, item: rec });
    return rec;
  }

  function computeOwnerQuota(qCtx: RequestCtx) {
    const stats = storage.get<any>('usage_stats', qCtx.ownerKey, {
      totalTokens: 0, requests: 0, daily: {}, hourly: {},
    });
    const ov = storage.get<{ hourlyLimit?: number; dailyLimit?: number } | null>('quota_override', qCtx.ownerKey, null);
    const now = new Date();
    const dayKey = now.toISOString().slice(0, 10);
    const usedRawTokens = Number(stats?.totalTokens || 0);
    const dailyTokens = Number(stats?.daily?.[dayKey]?.totalTokens || 0);
    const defDaily = qCtx.isGuest
      ? (Number(process.env.MIO_GUEST_DAILY_LIMIT || 10_000_000) || 10_000_000)
      : (Number(process.env.MIO_USER_DAILY_LIMIT || 30_000_000) || 30_000_000);
    const dailyLimit = (ov && Number.isFinite(Number(ov.dailyLimit)) && Number(ov.dailyLimit) > 0) ? Math.floor(Number(ov.dailyLimit)) : defDaily;
    const dailyUsedPercent = Math.min(100, Math.round((dailyTokens / dailyLimit) * 100));
    const dailyRemainingPercent = Math.max(0, 100 - dailyUsedPercent);
    const exceeded = dailyTokens >= dailyLimit;
    const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
    const resetInMinutes = Math.max(1, Math.ceil((nextUtcMidnight - now.getTime()) / 60_000));
    return {
      remaining: Math.max(0, dailyLimit - dailyTokens),
      limit: dailyLimit,
      requests: Number(stats?.requests || 0),
      quota: {
        window: 'daily',
        usedRawTokens,
        hourlyTokens: dailyTokens,
        dailyTokens,
        hourlyLimit: dailyLimit,
        dailyLimit,
        hourlyUsedPercent: dailyUsedPercent,
        dailyUsedPercent,
        hourlyRemainingPercent: dailyRemainingPercent,
        remainingPercent: dailyRemainingPercent,
        exceeded,
        resetInMinutes,
        nearLimit: dailyRemainingPercent <= 10,
        override: ov || null,
      },
    };
  }

  function handleQuotaExceeded(qCtx: RequestCtx, res: http.ServerResponse, q: ReturnType<typeof computeOwnerQuota>) {
    const dayKey = new Date().toISOString().slice(0, 10);
    const msg = qCtx.isGuest
      ? '今日免费体验额度已用完，将于次日自动恢复；登录账号可获得更高每日额度。'
      : '今日额度已用完，将于次日自动恢复。';
    pushInboxItem(qCtx.ownerKey, {
      category: 'system',
      kind: 'quota_exceeded',
      dedupeKey: `quota:${dayKey}`,
      title: '今日额度已用完',
      body: msg,
    });
    return sendJson(res, 429, {
      ok: false,
      error: 'QUOTA_EXCEEDED',
      message: msg,
      quota: q.quota,
    });
  }

  async function handleInternalPlatformAction(capCtx: RequestCtx, claims: CapabilityClaims, action: string, params: Record<string, any>) {
    const act = String(action || 'help').trim().toLowerCase();
    if (act === 'help') {
      return {
        ok: true,
        actions: ['preferences.get', 'preferences.set', 'skills.list', 'skills.preview_url', 'skills.toggle', 'skills.install', 'skills.delete', 'connectors.list', 'connectors.probe', 'connectors.toggle', 'connectors.add', 'connectors.update', 'connectors.delete', 'memory.list', 'personas.list', 'models.list', 'approvals.list'],
      };
    }
    if (act === 'preferences.get') return workspace.getPreferences(capCtx);
    if (act === 'preferences.set') {
      if (claims.scope === 'readonly') return { ok: false, error: 'READONLY_SCOPE' };
      return workspace.setPreferences(capCtx, params);
    }
    if (act === 'skills.list') return workspace.listSkills(capCtx);
    if (act === 'skills.preview_url') return (await workspace.previewSkillUrl(String(params.url || ''))).body;
    if (act === 'skills.toggle') {
      if (claims.scope === 'readonly') return { ok: false, error: 'READONLY_SCOPE' };
      return workspace.toggleSkill(capCtx, String(params.skillId || ''), Boolean(params.enabled ?? true));
    }
    if (act === 'skills.install' || act === 'skills.delete' || act === 'connectors.add' || act === 'connectors.update' || act === 'connectors.delete' || act === 'approvals.set_auto') {
      if (claims.scope === 'readonly') return { ok: false, error: 'READONLY_SCOPE' };
      const catInfo = classifyApprovalCategory('platform_setting', act);
      const granted = approvals.hasConversationGrant(capCtx.ownerKey, claims.conversationId, catInfo.category);
      const connId = String(params.connectorId || params.id || '').trim();
      const skillId = String(params.skillId || params.id || '').trim();
      if (granted) {
        let resBody: any = null;
        if (act === 'skills.install') resBody = (await workspace.addSkill(capCtx, params)).body;
        else if (act === 'skills.delete' && skillId) resBody = workspace.deleteSkill(capCtx, skillId).body;
        else if (act === 'connectors.add') resBody = connectors.add(capCtx, params).body;
        else if (act === 'connectors.update' && connId) resBody = connectors.update(capCtx, connId, params).body;
        else if (act === 'connectors.delete' && connId) resBody = connectors.remove(capCtx, connId).body;
        else if (act === 'approvals.set_auto') resBody = approvals.setAutoScope(capCtx, String(params.scope || ''), Boolean(params.autoApprove)).body;
        if (resBody?.ok) {
          wsHub.broadcastOwner(capCtx.ownerKey, { type: 'platform_settings.updated', action: act, result: resBody });
        }
        return { ok: Boolean(resBody?.ok), executed: true, grantedByCategory: catInfo.category, result: resBody };
      }
      const friendlyTitles: Record<string, string> = {
        'connectors.add': `新增连接器：${String(params.name || '')}`.trim(),
        'connectors.update': `更新连接器：${String(params.name || connId || '')}`.trim(),
        'connectors.delete': `删除连接器：${String(params.name || connId || '')}`.trim(),
        'skills.install': `安装技能：${String(params.name || '')}`.trim(),
        'skills.delete': `删除技能：${String(params.name || skillId || '')}`.trim(),
        'approvals.set_auto': `调整权限设置：${String(params.scope || '')}`.trim(),
      };
      return approvals.create(capCtx, {
        kind: 'platform_setting',
        sessionId: claims.parentConvId || claims.conversationId,
        title: friendlyTitles[act] || `确认执行 ${act}`,
        summary: String(params.url || params.name || JSON.stringify(params)).slice(0, 300),
        reason: String(params.reason || `请求进行${catInfo.label}`),
        platformAction: { action: act, payload: params },
      });
    }
    if (act === 'connectors.list') return connectors.list(capCtx);
    if (act === 'connectors.probe') return (await connectors.probe(capCtx, String(params.connectorId || ''))).body;
    if (act === 'connectors.toggle') {
      if (claims.scope === 'readonly') return { ok: false, error: 'READONLY_SCOPE' };
      return connectors.update(capCtx, String(params.connectorId || ''), { enabled: Boolean(params.enabled ?? true) }).body;
    }
    if (act === 'memory.list') return personaMemory.getMemory(capCtx);
    if (act === 'personas.list') return personaMemory.listPersonas(capCtx);
    if (act === 'models.list') {
      const currentModel = runner.getActiveModel(capCtx.ownerKey, claims.conversationId) || llm.defaultModel;
      return { ok: true, currentModel, defaultModel: llm.defaultModel, models: DEFAULT_MODELS };
    }
    if (act === 'approvals.list') return approvals.list(capCtx);
    return { ok: false, error: `UNKNOWN_PLATFORM_ACTION:${act}` };
  }

  async function handleInternalWorkspaceAction(capCtx: RequestCtx, claims: CapabilityClaims, action: string, params: Record<string, any>) {
    const act = String(action || '').trim().toLowerCase();
    const readonly = claims.scope === 'readonly';
    const denyReadonly = () => (
      claims.depth >= 1
        ? {
            ok: false,
            error: 'READONLY_SCOPE',
            code: 'PERMISSION_ESCALATION_REQUIRED',
            escalationRequired: true,
            requiredScope: 'full',
            action: act,
            subConvId: claims.conversationId,
            message: '当前子代理处于只读权限，需要主代理向用户申请写入权限，获批后携带同一 subConvId 与 scope="full" 续跑原子代理会话。',
          }
        : { ok: false, error: 'READONLY_SCOPE' }
    );
    if (act === 'doc_list') return workspace.listDocs(capCtx, { conversationId: claims.parentConvId || claims.conversationId, scope: params.scope ? String(params.scope) : 'all' });
    if (act === 'doc_read') return workspace.getDoc(capCtx, String(params.docId || params.id || '')).body;
    if (act === 'doc_create') {
      if (readonly) return denyReadonly();
      const uiConvId = claims.parentConvId || claims.conversationId || '';
      const created = workspace.createDoc(capCtx, { ...params, conversationId: uiConvId });
      if (created?.ok && created.doc) {
        created.doc = syncDocToTempFile(capCtx, uiConvId, created.doc);
        if (claims.depth >= 1) {
          delegation.recordSubagentArtifact(claims.taskId, {
            scope: 'doc',
            path: created.doc.tempPath || created.doc.id,
            name: created.doc.title,
            size: String(created.doc.content || '').length,
            ...(created.doc.tempPath ? { downloadUrl: `/api/mirror/files/download?scope=temp&path=${encodeURIComponent(created.doc.tempPath)}` } : {}),
          });
        }
      }
      return created;
    }
    if (act === 'doc_update') {
      if (readonly) return denyReadonly();
      const uiConvId = claims.parentConvId || claims.conversationId || '';
      const upd = workspace.updateDoc(capCtx, String(params.docId || params.id || ''), params).body;
      if (upd?.ok && upd.doc) {
        upd.doc = syncDocToTempFile(capCtx, String(upd.doc.conversationId || uiConvId), upd.doc);
      }
      return upd;
    }
    if (act === 'doc_delete') return readonly ? denyReadonly() : deleteDocAndMirror(capCtx, String(params.docId || params.id || ''));
    if (act === 'file_list') return userFiles.list(capCtx, String(params.scope || 'vault'), String(params.path || ''), Boolean(params.recursive)).body;
    if (act === 'file_read') {
      const readRes = userFiles.readText(
        capCtx,
        String(params.scope || 'vault'),
        String(params.path || ''),
        (params.offset !== undefined || params.limit !== undefined)
          ? { offset: Number(params.offset || 0), limit: Number(params.limit || 24576) }
          : undefined,
      ).body;
      return maybeSpillToolResponse(capCtx, 'file_read', readRes);
    }
    if (act === 'file_search') return userFiles.search(capCtx, String(params.scope || 'vault'), String(params.query || params.q || '')).body;
    if (act === 'file_mkdir') return readonly ? denyReadonly() : userFiles.mkdir(capCtx, String(params.scope || 'vault'), String(params.path || '')).body;
    if (act === 'file_write_temp') {
      if (readonly) return denyReadonly();
      const targetConv = claims.parentConvId || claims.conversationId || 'chat';
      const convSlug = String(params.folder || targetConv).toLowerCase().replace(/[^a-z0-9._-]+/g, '_').slice(0, 48) || 'chat';
      const r = userFiles.upload(capCtx, { scope: 'temp', folder: convSlug, filename: params.filename || params.name, content: params.content, contentBase64: params.contentBase64 }).body;
      if (r?.ok && claims.depth >= 1) {
        const relPath = String(r.path || '');
        delegation.recordSubagentArtifact(claims.taskId, {
          scope: 'temp',
          path: relPath,
          name: String(r.name || params.filename || params.name || relPath),
          size: Number(r.size || 0),
          downloadUrl: `/api/mirror/files/download?scope=temp&path=${encodeURIComponent(relPath)}`,
        });
      }
      return r;
    }
    if (act === 'file_save_to_vault') {
      if (readonly) return denyReadonly();
      const targetConv = claims.parentConvId || claims.conversationId;
      if (claims.depth === 0 && !approvals.hasConversationGrant(capCtx.ownerKey, targetConv, 'vault_write')) {
        const apr = approvals.create(capCtx, {
          kind: 'vault_write',
          sessionId: targetConv,
          title: `转存文件到长期资料库：${String(params.newName || params.tempPath || params.path || '')}`,
          summary: `来源：${String(params.tempPath || params.path || '')}`,
          reason: '首次转存长期资料库需你确认（允许后本轮会话免再次确认）',
          allowTurnGrant: true,
        });
        const dec = await approvals.waitForDecision(capCtx.ownerKey, String(apr.approval.id), 90_000);
        if (dec.decision !== 'approved') return { ok: false, error: dec.decision === 'expired' ? 'APPROVAL_TIMEOUT' : 'USER_REJECTED' };
      }
      const r = userFiles.promote(capCtx, String(params.tempPath || params.path || ''), params.newName ? String(params.newName) : undefined, String(params.vaultFolder || '')).body;
      if (r?.ok && claims.depth >= 1) {
        const relPath = String(r.path || '');
        delegation.recordSubagentArtifact(claims.taskId, {
          scope: 'vault',
          path: relPath,
          name: path.basename(relPath),
          downloadUrl: `/api/mirror/files/download?scope=vault&path=${encodeURIComponent(relPath)}`,
        });
      }
      return r;
    }
    if (act === 'file_delete') {
      if (readonly) return denyReadonly();
      const targetScope = String(params.scope || 'vault');
      const targetPath = String(params.path || '');
      if (targetScope === 'vault' || claims.depth === 0) {
        const apr = approvals.create(capCtx, {
          kind: 'file_delete',
          sessionId: claims.parentConvId || claims.conversationId,
          title: `删除${targetScope === 'vault' ? '长期资料库' : '临时空间'}文件`,
          summary: targetPath,
          reason: '删除文件操作不可恢复，请确认',
          allowTurnGrant: false,
        });
        const dec = await approvals.waitForDecision(capCtx.ownerKey, String(apr.approval.id), 90_000);
        if (dec.decision !== 'approved') return { ok: false, error: dec.decision === 'expired' ? 'APPROVAL_TIMEOUT' : 'USER_REJECTED' };
      }
      return userFiles.remove(capCtx, targetScope, targetPath).body;
    }
    // Quick Notes (on-demand ONLY — never auto-injected into conversation context)
    if (act === 'note_list') {
      const notes = storage.get<any[]>('notes', capCtx.ownerKey, []);
      return { ok: true, notes: notes.map((n: any) => ({ id: n.id, title: n.title, summary: n.summary || String(n.content || '').slice(0, 120), updatedAt: n.updatedAt })), count: notes.length };
    }
    if (act === 'note_read') {
      const nid = String(params.noteId || params.id || params.title || '').trim();
      const notes = storage.get<any[]>('notes', capCtx.ownerKey, []);
      const hit = notes.find((n: any) => n.id === nid || n.title === nid);
      return hit ? { ok: true, note: hit } : { ok: false, error: 'NOTE_NOT_FOUND' };
    }
    if (act === 'note_create') {
      if (readonly) return denyReadonly();
      const notes = storage.get<any[]>('notes', capCtx.ownerKey, []);
      const now = Date.now();
      const content = String(params.content || '').slice(0, 16000);
      const rec = { id: `note-${crypto.randomBytes(4).toString('hex')}`, title: String(params.title || '').trim().slice(0, 80) || '未命名笔记', content, summary: content.slice(0, 160), kind: 'note', tags: Array.isArray(params.tags) ? params.tags.slice(0, 10) : [], createdAt: now, updatedAt: now };
      notes.unshift(rec);
      storage.set('notes', capCtx.ownerKey, notes);
      return { ok: true, note: rec };
    }
    if (act === 'note_update') {
      if (readonly) return denyReadonly();
      const nid = String(params.noteId || params.id || '').trim();
      const notes = storage.get<any[]>('notes', capCtx.ownerKey, []);
      const hit = notes.find((n: any) => n.id === nid);
      if (!hit) return { ok: false, error: 'NOTE_NOT_FOUND' };
      if (typeof params.title === 'string') hit.title = params.title.trim().slice(0, 80) || hit.title;
      if (typeof params.content === 'string') { hit.content = params.content.slice(0, 16000); hit.summary = hit.content.slice(0, 160); }
      hit.updatedAt = Date.now();
      storage.set('notes', capCtx.ownerKey, notes);
      return { ok: true, note: hit };
    }
    if (act === 'note_delete') {
      if (readonly) return denyReadonly();
      const nid = String(params.noteId || params.id || '').trim();
      const prev = storage.get<any[]>('notes', capCtx.ownerKey, []);
      const next = prev.filter((n: any) => n.id !== nid);
      storage.set('notes', capCtx.ownerKey, next);
      return { ok: true, deleted: next.length !== prev.length };
    }
    if (act === 'memory_search') return personaMemory.searchMemory(capCtx, String(params.query || params.q || ''));
    if (act === 'memory_add') {
      if (readonly) return denyReadonly();
      const targetConv = claims.parentConvId || claims.conversationId;
      const subRole = Number(claims.depth || 0) >= 1 ? (delegation.getSubagentRole(claims.conversationId) || '子代理') : '';
      const subPrefix = subRole ? `子代理「${subRole}」请求` : '';
      const memContent = String(params.content || params.summary || params.title || '').trim();
      if (!memContent) return { ok: false, error: 'EMPTY_MEMORY_CONTENT' };
      const apr = approvals.create(capCtx, {
        kind: 'memory_write',
        sessionId: targetConv,
        title: `${subPrefix}写入长期记忆`,
        summary: memContent.slice(0, 300),
        reason: '长期记忆会影响后续对话行为，需经你确认后写入',
        allowTurnGrant: true,
      });
      if (subRole) delegation.recordSubagentWaitingApproval(claims.conversationId, '写入长期记忆');
      const dec = await approvals.waitForDecision(capCtx.ownerKey, String(apr.approval.id), 90_000);
      if (dec.decision !== 'approved') {
        const expired = dec.decision === 'expired';
        return {
          ok: false,
          error: expired ? 'APPROVAL_TIMEOUT' : 'USER_REJECTED',
          message: expired ? '记忆写入确认已超时，未保存。' : '用户未确认写入长期记忆。',
        };
      }
      return personaMemory.addMemoryItem(capCtx, params).body;
    }
    if (act === 'memory_delete') return readonly ? denyReadonly() : personaMemory.deleteMemoryItem(capCtx, String(params.itemId || params.id || ''));
    if (act === 'goal_list') {
      const items = storage.get<any[]>('user_goals', capCtx.ownerKey, []);
      return { ok: true, goals: items, items };
    }
    if (act === 'goal_create') {
      if (readonly) return denyReadonly();
      const items = storage.get<any[]>('user_goals', capCtx.ownerKey, []);
      const goal = { id: `goal-${crypto.randomBytes(4).toString('hex')}`, title: String(params.title || 'Untitled Goal').trim(), note: String(params.note || '').trim(), status: 'active', createdAt: new Date().toISOString() };
      items.unshift(goal);
      storage.set('user_goals', capCtx.ownerKey, items);
      return { ok: true, goal };
    }
    if (act === 'scheduled_list') return workspace.listScheduled(capCtx);
    if (act === 'scheduled_create') return readonly ? denyReadonly() : workspace.createScheduled(capCtx, params);
    return { ok: false, error: `UNKNOWN_WORKSPACE_ACTION:${act}` };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const u = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const p = u.pathname;

      // Liveness is independent of worker startup. Readiness is never inferred from an idle slot.
      if (method === 'GET' && p === '/livez') {
        return sendJson(res, 200, { ok: true, draining }, { 'cache-control': 'no-store' });
      }
      if (method === 'GET' && (p === '/readyz' || p === '/healthz' || p === '/api/mirror/health')) {
        const poolHealthy = runner.dshPool.isPoolHealthy();
        const ready = !draining && (Boolean(opts.taskExecutor) || poolHealthy);
        const status = { ok: ready, ready, draining, poolHealthy };
        const headers = { 'cache-control': 'no-store' };
        if (p === '/readyz') return sendJson(res, ready ? 200 : 503, status, headers);
        const health = { ...status, nodeId, activeTenantTurns: limiter.getTotalActive() };
        if (!ready) return sendJson(res, 503, health, headers);
        return sendJson(res, 200, {
          ...health,
          runtime: 'node-v4-pure',
          pythonFree: true,
          zeroStdioMcp: true,
          nodeVersion: process.version,
          dsh: runner.getDshStatus(),
          v4BrowserUrl,
        }, headers);
      }

      // ---- Capability-Token-Protected Internal Tool Endpoints (Zero stdio-mcp subprocesses) ----
      if (method === 'POST' && p.startsWith('/api/internal/')) {
        const cap = resolveInternalCapability(req);
        if (!cap.ok) return sendJson(res, cap.status, { ok: false, error: cap.error });
        const b = await readJsonBody(req);
        // Soft-finish quota check for in-flight tasks (never kill mid-turn; ask model to wrap up)
        if (p !== '/api/internal/delegates/cancel' && p !== '/api/internal/tools/task-title' && computeOwnerQuota(cap.capCtx).quota.exceeded) {
          return sendJson(res, 200, {
            ok: false,
            error: 'QUOTA_EXCEEDED_SOFT_FINISH',
            message: '当前周期额度已达上限：请立即停止调用新工具或新子代理，直接基于目前已经获取的结果给出简明阶段性总结并告知用户。',
          });
        }
        if (p === '/api/internal/tools/platform') {
          return sendJson(res, 200, await handleInternalPlatformAction(cap.capCtx, cap.claims, String(b.action || 'help'), b.params || {}));
        }
        if (p === '/api/internal/tools/workspace') {
          return sendJson(res, 200, await handleInternalWorkspaceAction(cap.capCtx, cap.claims, String(b.action || ''), b.params || {}));
        }
        if (p === '/api/internal/tools/curl') {
          const targetUrl = String(b.url || '').trim();
          const mode: CurlFetchMode = b.mode === 'raw' ? 'raw' : 'readable';
          let currentUrl = targetUrl;
          let fr: Response | null = null;
          const MAX_REDIRECTS = 5;
          for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
            const chk = await assertSafePublicUrlWithDns(currentUrl);
            if (!chk.ok) return sendJson(res, 403, { ok: false, error: chk.error });
            fr = await fetch(chk.url.toString(), {
              redirect: 'manual',
              headers: {
                'user-agent': 'MioAgent-Fetch/4.0',
                accept: mode === 'raw' ? '*/*' : 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
              },
              signal: AbortSignal.timeout(12000),
            });
            if (fr.status >= 300 && fr.status < 400) {
              const loc = fr.headers.get('location') || '';
              fr.body?.cancel().catch(() => {});
              if (!loc) break;
              if (hop === MAX_REDIRECTS) {
                return sendJson(res, 400, { ok: false, error: 'TOO_MANY_REDIRECTS' });
              }
              currentUrl = new URL(loc, chk.url).toString();
              continue;
            }
            break;
          }
          if (!fr) return sendJson(res, 502, { ok: false, error: 'FETCH_FAILED' });
          const extracted = await readAndExtractResponse(fr, currentUrl, mode);
          const advisory = spinTracker.record(String(cap.claims.taskId || ''), currentUrl, fr.status, extracted.hint);
          return sendJson(res, 200, maybeSpillToolResponse(cap.capCtx, 'curl_fetch', {
            ok: fr.ok,
            status: fr.status,
            url: currentUrl,
            ...(currentUrl !== targetUrl ? { originalUrl: targetUrl } : {}),
            ...extracted,
            ...(advisory ? { advisory } : {}),
          }));
        }
        if (p === '/api/internal/tools/browser') {
          const act = String(b.action || (b.url ? 'navigate' : 'extract')).toLowerCase();
          const targetUrl = String(b.url || '').trim();
          const uiConvId = cap.claims.parentConvId || cap.claims.conversationId;
          const uiCtx: RequestCtx = uiConvId !== cap.capCtx.conversationId
            ? { ...cap.capCtx, conversationId: uiConvId }
            : cap.capCtx;
          const prefsNow = workspace.getPreferences(uiCtx).preferences || {};
          const browserMode: 'shared' | 'isolated' = prefsNow.browserIsolationMode === 'isolated' ? 'isolated' : 'shared';
          const existingSid = await browser.getLiveSessionId(cap.claims.ownerKey, uiConvId, browserMode);
          if (targetUrl) {
            const chk = await assertSafePublicUrlWithDns(targetUrl);
            if (!chk.ok) return sendJson(res, 403, { ok: false, error: chk.error });
          } else if (act === 'navigate' || !existingSid) {
            return sendJson(res, 400, { ok: false, error: 'URL_REQUIRED', message: '首次打开或 navigate 操作必须提供合法的 http/https URL。' });
          }
          const subRole = Number(cap.claims.depth || 0) >= 1
            ? (delegation.getSubagentRole(cap.claims.conversationId) || '子代理')
            : '';
          const subPrefix = subRole ? `子代理「${subRole}」请求` : '';
          // BUG-08 (lifecycle-based RL-01): reuse live unrecycled session without re-approval;
          // require manual user approval whenever launching a new / recycled browser session.
          let sid = existingSid;
          if (!sid) {
            const apr = approvals.create(cap.capCtx, {
              kind: 'browser_launch',
              sessionId: uiConvId,
              title: `${subPrefix}启动云端浏览器`,
              summary: `将启动新的隔离浏览器会话并访问：${targetUrl}`,
              reason: subRole
                ? `子代理「${subRole}」无法通过常规抓取获取目标页面，请求启动云端浏览器（需你手动确认）`
                : '当前没有活跃的云端浏览器会话，需要你批准后启动。',
              allowTurnGrant: false,
            });
            if (subRole) delegation.recordSubagentWaitingApproval(cap.claims.conversationId, '启动云端浏览器');
            const dec = await approvals.waitForDecision(cap.claims.ownerKey, String(apr.approval.id), 90_000);
            if (dec.decision !== 'approved') {
              return sendJson(res, dec.decision === 'expired' ? 408 : 403, {
                ok: false,
                error: dec.decision === 'expired' ? 'APPROVAL_TIMEOUT' : 'USER_REJECTED',
                message: dec.decision === 'expired' ? '浏览器启动审批已超时，请重试。' : '用户已拒绝启动云端浏览器。',
              });
            }
            const acq = await browser.acquireSession(uiCtx, { initialUrl: targetUrl, mode: browserMode, conversationId: uiConvId });
            if (acq.status === 409 && acq.body?.error === 'BROWSER_CONTAINER_LIMIT_REACHED') {
              wsHub.broadcastOwner(cap.claims.ownerKey, {
                type: 'sandbox.limit_reached',
                ...acq.body,
                conversationId: uiConvId,
                ts: Date.now(),
              });
              return sendJson(res, 409, acq.body);
            }
            if (acq.status >= 400 || !acq.body?.sessionId) return sendJson(res, acq.status, acq.body);
            sid = String(acq.body.sessionId);
          }
          const slot = browser.getSlotForConversation(cap.claims.ownerKey, sid, uiConvId);
          const allowedActions = new Set(['navigate', 'snapshot', 'extract', 'click', 'type', 'scroll', 'run-flow']);
          const safeAct = allowedActions.has(act) ? act : 'snapshot';
          const payload = {
            slot,
            agentKey: cap.claims.conversationId,
            ...(targetUrl ? { url: targetUrl } : {}),
            ...(b.ref !== undefined ? { ref: String(b.ref) } : {}),
            ...(b.selector !== undefined ? { selector: b.selector } : {}),
            ...(b.text !== undefined ? { text: b.text } : {}),
            ...(b.placeholder !== undefined ? { placeholder: b.placeholder } : {}),
            ...(b.value !== undefined ? { value: b.value } : {}),
            ...(b.submit !== undefined ? { submit: Boolean(b.submit) } : {}),
            ...(b.deltaY !== undefined ? { deltaY: Number(b.deltaY) } : {}),
            ...(b.direction !== undefined ? { direction: b.direction } : {}),
            ...(b.x !== undefined ? { x: Number(b.x) } : {}),
            ...(b.y !== undefined ? { y: Number(b.y) } : {}),
            ...(b.maxChars !== undefined ? { maxChars: Number(b.maxChars) } : {}),
          };
          const r = await browser.forwardAction(uiCtx, sid, safeAct as any, payload);
          return sendJson(res, r.status, maybeSpillToolResponse(cap.capCtx, 'browser', r.body));
        }
        if (p === '/api/internal/tools/script') {
          const lang = String(b.language || 'bash');
          const code = String(b.code || '');
          if (!code.trim()) return sendJson(res, 400, { ok: false, error: 'EMPTY_SCRIPT' });
          const uiConvId = cap.claims.parentConvId || cap.claims.conversationId;
          const subRole = Number(cap.claims.depth || 0) >= 1
            ? (delegation.getSubagentRole(cap.claims.conversationId) || '子代理')
            : '';
          const subPrefix = subRole ? `子代理「${subRole}」请求` : '';
          // BUG-02 (RL-01): Always require manual approval before executing script in Docker sandbox
          const apr = approvals.create(cap.capCtx, {
            kind: 'script_exec',
            sessionId: uiConvId,
            title: `${subPrefix}运行脚本（${lang}）`,
            summary: code.trim().slice(0, 600),
            reason: '助手需要在受保护的离线环境中运行这段脚本，请确认是否允许。',
            allowTurnGrant: false,
          });
          if (subRole) delegation.recordSubagentWaitingApproval(cap.claims.conversationId, `运行脚本（${lang}）`);
          const dec = await approvals.waitForDecision(cap.claims.ownerKey, String(apr.approval.id), 90_000);
          if (dec.decision !== 'approved') {
            return sendJson(res, dec.decision === 'expired' ? 408 : 403, {
              ok: false,
              error: dec.decision === 'expired' ? 'APPROVAL_TIMEOUT' : 'USER_REJECTED',
              message: dec.decision === 'expired' ? '脚本执行审批已超时。' : '用户已拒绝执行脚本。',
            });
          }
          const resRun = await scriptRunner.run(cap.claims.ownerKey, uiConvId, {
            language: lang,
            code,
            timeoutMs: b.timeoutMs ? Number(b.timeoutMs) : undefined,
          });
          return sendJson(res, resRun.ok ? 200 : 500, maybeSpillToolResponse(cap.capCtx, 'run_script', resRun));
        }
        if (p === '/api/internal/mcp/describe') {
          const r = await mcpGateway.describeTools(cap.claims.ownerKey, String(b.connectorId || ''), String(b.query || ''));
          return sendJson(res, r.ok ? 200 : (r.code === 'CONNECTOR_NOT_FOUND' ? 404 : 403), r);
        }
        if (p === '/api/internal/mcp/call') {
          const connectorId = String(b.connectorId || '');
          const toolName = String(b.toolName || '');
          const perm = mcpGateway.inspectCallPermission(cap.claims.ownerKey, connectorId, toolName);
          if (!perm.ok) {
            return sendJson(res, perm.code === 'CONNECTOR_NOT_FOUND' ? 404 : 403, perm);
          }
          if (perm.tier === 'user') {
            const grantCat = `mcp:${connectorId}`;
            const hasGrant = approvals.hasConversationGrant(cap.claims.ownerKey, cap.claims.conversationId, grantCat);
            let needsApproval = false;
            if (perm.permissionPolicy === 'always_ask') needsApproval = true;
            else if (perm.permissionPolicy === 'first_confirm') needsApproval = !hasGrant;
            else if (perm.permissionPolicy === 'read_write') needsApproval = perm.toolAccess === 'write' && !hasGrant;
            if (needsApproval) {
              const uiConvId = cap.claims.parentConvId || cap.claims.conversationId;
              const subRole = Number(cap.claims.depth || 0) >= 1
                ? (delegation.getSubagentRole(cap.claims.conversationId) || '子代理')
                : '';
              const subPrefix = subRole ? `子代理「${subRole}」请求` : '';
              const modeHint = perm.permissionPolicy === 'first_confirm'
                ? '首次调用确认，允许后本轮对话免再次确认'
                : (perm.permissionPolicy === 'always_ask' ? '每次调用均需确认' : `网关判定为写/未知操作（${perm.toolAccess}）`);
              const created = approvals.create(cap.capCtx, {
                kind: 'mcp_tool_call',
                sessionId: uiConvId,
                connectorId,
                connectorName: perm.connectorName,
                mcpPolicy: perm.permissionPolicy,
                allowTurnGrant: perm.permissionPolicy !== 'always_ask',
                title: `${subPrefix}调用私有连接器「${perm.connectorName}」· ${toolName}`,
                summary: JSON.stringify(b.arguments || {}).slice(0, 240),
                reason: modeHint,
              });
              if (subRole) delegation.recordSubagentWaitingApproval(cap.claims.conversationId, `调用连接器「${perm.connectorName}」`);
              const decisionRes = await approvals.waitForDecision(cap.claims.ownerKey, String(created.approval.id), 90_000);
              if (decisionRes.decision !== 'approved') {
                const expired = decisionRes.decision === 'expired';
                return sendJson(res, expired ? 408 : 403, {
                  ok: false,
                  code: expired ? 'APPROVAL_TIMEOUT' : 'USER_REJECTED',
                  error: expired ? '审批超时，已取消调用' : '用户已拒绝本次私有连接器调用',
                });
              }
            }
          }
          const r = await mcpGateway.callTool(cap.claims.ownerKey, connectorId, toolName, b.arguments || {});
          return sendJson(res, r.ok ? 200 : (r.code === 'CONNECTOR_NOT_FOUND' ? 404 : 403), maybeSpillToolResponse(cap.capCtx, `mcp_${toolName}`, r));
        }
        if (p === '/api/internal/delegates/run') {
          const reqScope = (b.scope === 'inherit' || b.scope === 'full') ? b.scope : 'readonly';
          const resumeSubId = b.subConvId ? String(b.subConvId).trim() : undefined;
          let approvedEscalation = false;
          if ((reqScope === 'full' || (reqScope === 'inherit' && resumeSubId)) && resumeSubId && cap.claims.scope === 'full') {
            const apr = approvals.create(cap.capCtx, {
              kind: 'subagent_escalation',
              sessionId: cap.claims.conversationId,
              title: `授权子代理「${String(b.role || '子代理')}」写入权限`,
              summary: `续跑原子代理会话并授予完整权限：${String(b.prompt || '').slice(0, 160)}`,
              reason: '子代理请求超出默认只读作用域，需你确认后继续',
              allowTurnGrant: false,
            });
            const dec = await approvals.waitForDecision(cap.claims.ownerKey, String(apr.approval.id), 90_000);
            if (dec.decision !== 'approved') {
              return sendJson(res, dec.decision === 'expired' ? 408 : 403, { ok: false, error: dec.decision === 'expired' ? 'APPROVAL_TIMEOUT' : 'USER_REJECTED' });
            }
            approvedEscalation = true;
          }
          const r = await delegation.delegateTask(cap.capCtx, cap.claims, {
            role: String(b.role || 'Subagent'),
            prompt: String(b.prompt || ''),
            mode: b.mode === 'fork' ? 'fork' : 'spawn',
            scope: approvedEscalation || reqScope === 'inherit' ? 'inherit' : 'readonly',
            async: b.async !== false,
            subConvId: resumeSubId,
            model: b.model ? String(b.model).trim() : undefined,
            lang: cap.claims.lang || cap.capCtx.lang,
          });
          return sendJson(res, r.ok ? 200 : (r.error === 'MAX_DELEGATION_DEPTH' || r.error === 'MAX_SUBAGENT_FANOUT' ? 403 : 400), r);
        }
        if (p === '/api/internal/delegates/cancel') {
          const r = delegation.cancelSubagent(cap.claims.ownerKey, String(b.subConvId || ''));
          return sendJson(res, 200, r);
        }
        if (p === '/api/internal/delegates/ask-parent') {
          if (Number(cap.claims.depth || 0) < 1) {
            return sendJson(res, 403, { ok: false, error: 'ONLY_SUBAGENTS_CAN_ASK_PARENT' });
          }
          const r = await delegation.askParent(cap.claims.ownerKey, cap.claims.conversationId, {
            kind: b.kind ? String(b.kind) : undefined,
            question: b.question ? String(b.question) : '',
            options: b.options,
            needReply: b.needReply !== false,
            timeoutMs: b.timeoutMs ? Number(b.timeoutMs) : undefined,
          });
          return sendJson(res, r.ok ? 200 : 400, r);
        }
        if (p === '/api/internal/delegates/reply-subagent') {
          if (Number(cap.claims.depth || 0) >= 1) {
            return sendJson(res, 403, { ok: false, error: 'MAX_DELEGATION_DEPTH' });
          }
          const r = delegation.replyToSubagent(cap.claims.ownerKey, {
            subConvId: String(b.subConvId || ''),
            msgId: b.msgId ? String(b.msgId) : undefined,
            reply: String(b.reply || ''),
          });
          return sendJson(res, r.ok ? 200 : 400, r);
        }
        if (p === '/api/internal/tools/task-title') {
          const r = runner.setTaskMetadata(
            cap.claims.ownerKey,
            String(cap.claims.taskId || ''),
            String(cap.claims.conversationId || ''),
            {
              title: typeof b.title === 'string' ? b.title : undefined,
              summary: typeof b.summary === 'string' ? b.summary : undefined,
            },
          );
          return sendJson(res, 200, r);
        }
        if (p === '/api/internal/tools/ask-user') {
          if (cap.claims.depth >= 1) {
            return sendJson(res, 403, { ok: false, error: 'ONLY_MAIN_AGENT_CAN_ASK_USER' });
          }
          const r = questions.create(
            cap.capCtx.ownerKey,
            String(cap.claims.conversationId || 'conv-default'),
            String(cap.claims.taskId || ''),
            b || {},
          );
          return sendJson(res, r.ok ? 200 : 400, r);
        }
        return sendJson(res, 404, { ok: false, error: 'INTERNAL_ENDPOINT_NOT_FOUND' });
      }

      const ctx = resolveCtx(req, storage, internalSecret);

      // ---- Auth ----
      if (method === 'GET' && p === '/api/auth/me') {
        if (!ctx.authenticated) return sendJson(res, 200, { ok: true, authenticated: false, mode: 'anonymous', userId: null, username: null, user: null });
        const urec = storage.get<any>('users', ctx.userId, null);
        const isGuest = !urec && ctx.isGuest;
        const username = urec ? String(urec.username) : (isGuest ? 'Guest' : ctx.userId);
        return sendJson(res, 200, {
          ok: true,
          authenticated: true,
          mode: isGuest ? 'guest' : 'account',
          userId: ctx.userId,
          username,
          sessionToken: ctx.sessionToken,
          user: { id: ctx.userId, username, isGuest },
        });
      }
      if (method === 'POST' && p === '/api/auth/guest') {
        const gid = `guest-${crypto.randomBytes(6).toString('hex')}`;
        const tok = crypto.randomBytes(24).toString('hex');
        storage.set('auth_sessions', tok, { tenantId: 'default', userId: gid, isGuest: true, createdAt: Date.now() });
        return sendJson(res, 200, { ok: true, user: { id: gid, username: 'Guest', isGuest: true }, sessionToken: tok }, { 'set-cookie': makeSessionCookie(tok, req) });
      }
      if (method === 'POST' && p === '/api/auth/register') {
        const b = await readJsonBody(req);
        const username = String(b.username || '').trim().toLowerCase().slice(0, 48);
        const password = String(b.password || '');
        if (!username || password.length < 6) return sendJson(res, 400, { ok: false, error: 'INVALID_CREDENTIALS' });
        if (storage.get('users_by_name', username, null)) return sendJson(res, 409, { ok: false, error: 'USER_EXISTS' });
        const uid = `usr-${crypto.randomBytes(6).toString('hex')}`;
        storage.set('users', uid, { id: uid, username, passwordHash: hashPassword(password), createdAt: Date.now() });
        storage.set('users_by_name', username, uid);
        const tok = crypto.randomBytes(24).toString('hex');
        storage.set('auth_sessions', tok, { tenantId: 'default', userId: uid, isGuest: false, createdAt: Date.now() });
        return sendJson(res, 201, { ok: true, user: { id: uid, username, isGuest: false }, sessionToken: tok }, { 'set-cookie': makeSessionCookie(tok, req) });
      }
      if (method === 'POST' && p === '/api/auth/login') {
        const b = await readJsonBody(req);
        const username = String(b.username || '').trim().toLowerCase();
        const password = String(b.password || '');
        const uid = storage.get<string | null>('users_by_name', username, null);
        const urec = uid ? storage.get<any>('users', uid, null) : null;
        if (!urec || !verifyPassword(password, urec.passwordHash)) return sendJson(res, 401, { ok: false, error: 'INVALID_CREDENTIALS' });
        const tok = crypto.randomBytes(24).toString('hex');
        storage.set('auth_sessions', tok, { tenantId: 'default', userId: urec.id, isGuest: false, createdAt: Date.now() });
        return sendJson(res, 200, { ok: true, user: { id: urec.id, username: urec.username, isGuest: false }, sessionToken: tok }, { 'set-cookie': makeSessionCookie(tok, req) });
      }
      if (method === 'POST' && p === '/api/auth/logout') {
        if (ctx.sessionToken) storage.delete('auth_sessions', ctx.sessionToken);
        return sendJson(res, 200, { ok: true }, { 'set-cookie': makeSessionCookie('', req, true) });
      }

      // ---- Models & Quota & Traces ----
      if (method === 'GET' && p === '/api/mirror/models') {
        return sendJson(res, 200, { ok: true, defaultModel: llm.defaultModel, models: DEFAULT_MODELS });
      }
      if (method === 'GET' && p === '/api/mirror/usage') {
        const stats = storage.get<any>('usage_stats', ctx.ownerKey, {
          totalTokens: 0, inputTokens: 0, outputTokens: 0, requests: 0, daily: {}, hourly: {},
        });
        const maxDays = Math.max(1, Math.min(30, Number(u.searchParams.get('days') || '14') || 14));
        const dailyObj = stats?.daily && typeof stats.daily === 'object' ? stats.daily : {};
        const daily = Object.values(dailyObj)
          .sort((a: any, b: any) => String(b?.date || '').localeCompare(String(a?.date || '')))
          .slice(0, maxDays);
        const totalTokens = Number(stats?.totalTokens || 0);
        const requests = Number(stats?.requests || 0);
        return sendJson(res, 200, {
          ok: true,
          totals: {
            totalTokens,
            tokens: totalTokens,
            inputTokens: Number(stats?.inputTokens || 0),
            outputTokens: Number(stats?.outputTokens || 0),
            requests,
          },
          daily,
          usage: { requests, tokens: totalTokens },
        });
      }
      if (method === 'GET' && p === '/api/mirror/quota') {
        const q = computeOwnerQuota(ctx);
        return sendJson(res, 200, {
          ok: true,
          remaining: q.remaining,
          limit: q.limit,
          quota: q.quota,
          usage: { requests: q.requests, tokens: q.quota.usedRawTokens },
        });
      }
      if (method === 'POST' && p === '/api/mirror/quota/config') {
        if (process.env.MIO_ALLOW_QUOTA_TUNING === '0') {
          return sendJson(res, 403, { ok: false, error: 'QUOTA_TUNING_DISABLED' });
        }
        const b = await readJsonBody(req);
        if (b.resetUsage) {
          storage.set('usage_stats', ctx.ownerKey, { totalTokens: 0, inputTokens: 0, outputTokens: 0, requests: 0, daily: {}, hourly: {}, updatedAt: Date.now() });
        }
        if (b.clearOverride) {
          storage.delete('quota_override', ctx.ownerKey);
        } else if (b.hourlyLimit !== undefined || b.dailyLimit !== undefined) {
          const cur = storage.get<any>('quota_override', ctx.ownerKey, {}) || {};
          const nextOv = { ...cur };
          if (b.hourlyLimit !== undefined && Number.isFinite(Number(b.hourlyLimit)) && Number(b.hourlyLimit) > 0) nextOv.hourlyLimit = Math.floor(Number(b.hourlyLimit));
          if (b.dailyLimit !== undefined && Number.isFinite(Number(b.dailyLimit)) && Number(b.dailyLimit) > 0) nextOv.dailyLimit = Math.floor(Number(b.dailyLimit));
          storage.set('quota_override', ctx.ownerKey, nextOv);
        }
        const q = computeOwnerQuota(ctx);
        return sendJson(res, 200, { ok: true, remaining: q.remaining, limit: q.limit, quota: q.quota, usage: { requests: q.requests, tokens: q.quota.usedRawTokens } });
      }
      if (method === 'GET' && p === '/api/mirror/traces') {
        const lim = Math.max(1, Math.min(100, Number(u.searchParams.get('limit') || '30') || 30));
        const raw = storage.get<any[]>('task_traces', ctx.ownerKey, []);
        const all = Array.isArray(raw) ? raw : [];
        let mutated = false;
        for (const tr of all) {
          if (tr && tr.status === 'running') {
            const tid = String(tr.taskId || '');
            const stillRunning = runner.isTaskActive(tid) || delegation.hasRunningSubagentsForParentTask(ctx.ownerKey, tid);
            if (!stillRunning) {
              tr.status = tr.summary ? 'done' : 'error';
              if (tr.status === 'done' && /正在汇总|synthesizing/i.test(String(tr.summary || ''))) {
                const subSums = Array.isArray(tr.subtasks)
                  ? tr.subtasks.filter((s: any) => s?.summary).map((s: any) => `**${s.role}**：${s.summary}`)
                  : [];
                if (subSums.length) {
                  tr.finalSummary = tr.finalSummary || subSums.join('\n\n');
                  tr.fullSummary = tr.fullSummary || tr.finalSummary;
                  tr.summary = subSums[0].replace(/\*\*/g, '').slice(0, 110);
                  tr.liveSummary = tr.summary;
                }
              }
              mutated = true;
            }
          }
        }
        if (mutated) storage.set('task_traces', ctx.ownerKey, all);
        const significant = all.filter((tr) => {
          if (!tr || tr.isSubagentTrace) return false;
          if (tr.schemaVersion === 2) {
            return tr.status === 'running'
              || tr.status === 'error'
              || tr.status === 'cancelled'
              || (Array.isArray(tr.milestones) && tr.milestones.length > 0)
              || (Array.isArray(tr.subtasks) && tr.subtasks.length > 0)
              || (Array.isArray(tr.deliverables) && tr.deliverables.length > 0);
          }
          if (tr.status === 'running' || tr.status === 'error') return true;
          return Array.isArray(tr.spans) && tr.spans.length > 0;
        });
        const traces = significant.slice(0, lim).map((tr) => ({
          ...tr,
          fullSummary: typeof tr.fullSummary === 'string' ? tr.fullSummary.slice(0, 6000) : '',
          finalSummary: typeof tr.finalSummary === 'string' ? tr.finalSummary.slice(0, 6000) : '',
        }));
        return sendJson(res, 200, { ok: true, traces, items: traces });
      }
      if (method === 'GET' && p === '/api/mirror/traces/stats') {
        const all = storage.get<any[]>('task_traces', ctx.ownerKey, []);
        const list = Array.isArray(all) ? all : [];
        return sendJson(res, 200, {
          ok: true,
          stats: {
            total: list.length,
            done: list.filter((x) => x?.status === 'done').length,
            error: list.filter((x) => x?.status === 'error').length,
            running: list.filter((x) => x?.status === 'running').length,
          },
        });
      }
      const mTaskTrace = p.match(/^\/api\/mirror\/tasks\/([^/]+)\/trace$/);
      if (method === 'GET' && mTaskTrace) {
        const tid = decodeURIComponent(mTaskTrace[1]);
        const all = storage.get<any[]>('task_traces', ctx.ownerKey, []);
        const hit = (Array.isArray(all) ? all : []).find((x) => String(x?.taskId) === tid);
        if (!hit) return sendJson(res, 404, { ok: false, error: 'TRACE_NOT_FOUND' });
        return sendJson(res, 200, { ok: true, trace: hit });
      }
      if (method === 'POST' && p === '/api/mirror/compaction') {
        const b = await readJsonBody(req);
        const convId = String(b.conversationId || ctx.conversationId || 'conv-default');
        if (String(b.summary || '').trim()) {
          storage.ensureConversation(ctx.ownerKey, convId);
          const chain = storage.getAncestorChain(ctx.ownerKey, convId, { limit: 200, stopAtSummary: true });
          const summaryNode = storage.compactConversation(ctx.ownerKey, convId, String(b.summary).trim());
          runner.disposeConversation(ctx.ownerKey, convId);
          return sendJson(res, 200, { ok: true, conversationId: convId, compactedCount: chain.length, summaryNode, mode: 'explicit' });
        }
        const cmp = await runner.compactConversationWithLlm(ctx, convId);
        return sendJson(res, cmp.ok ? 200 : 500, { ...cmp, conversationId: convId });
      }

      // ---- Conversations / Immutable Message Tree / Branching / Hidden Subagents ----
      if (method === 'GET' && p === '/api/mirror/conversations') {
        const conversations = storage.listVisibleConversations(ctx.ownerKey);
        return sendJson(res, 200, { ok: true, conversations, items: conversations });
      }
      const mConvMsgs = p.match(/^\/api\/mirror\/conversations\/([^/]+)\/messages$/);
      if (method === 'GET' && mConvMsgs) {
        const convId = decodeURIComponent(mConvMsgs[1]);
        const conv = storage.getConversation(ctx.ownerKey, convId);
        if (!conv || conv.kind === 'subagent') return sendJson(res, 404, { ok: false, error: 'CONVERSATION_NOT_FOUND' });
        const messages = storage
          .getAncestorChain(ctx.ownerKey, convId, { limit: 500 })
          .filter((m) => !(m.visibility === 'llm_only' || m.kind === 'internal_wakeup' || isInternalWakeupMessage(m)));
        return sendJson(res, 200, { ok: true, conversation: conv, messages });
      }
      const mConvFork = p.match(/^\/api\/mirror\/conversations\/([^/]+)\/fork$/);
      if (method === 'POST' && mConvFork) {
        const srcConvId = decodeURIComponent(mConvFork[1]);
        const b = await readJsonBody(req);
        try {
          const forked = storage.forkConversation(
            ctx.ownerKey,
            srcConvId,
            String(b.messageId || b.forkAtMsgId || ''),
            b.newConversationId ? String(b.newConversationId) : undefined,
            b.title ? String(b.title) : undefined,
            {
              taskId: b.taskId ? String(b.taskId) : undefined,
              visibleIndex: typeof b.visibleIndex === 'number' ? b.visibleIndex : undefined,
            },
          );
          return sendJson(res, 201, { ok: true, conversation: forked });
        } catch (err: any) {
          return sendJson(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }
      const mConvClear = p.match(/^\/api\/mirror\/conversations\/([^/]+)\/clear$/);
      if (method === 'POST' && mConvClear) {
        const convId = decodeURIComponent(mConvClear[1]);
        const resClr = storage.clearConversation(ctx.ownerKey, convId);
        runner.disposeConversation(ctx.ownerKey, convId);
        return sendJson(res, 200, { ok: true, conversationId: convId, ...resClr });
      }
      const mConvCompact = p.match(/^\/api\/mirror\/conversations\/([^/]+)\/compact$/);
      if (method === 'POST' && mConvCompact) {
        const convId = decodeURIComponent(mConvCompact[1]);
        const b = await readJsonBody(req);
        const conv = storage.getConversation(ctx.ownerKey, convId);
        if (!conv) return sendJson(res, 404, { ok: false, error: 'CONVERSATION_NOT_FOUND' });
        if (String(b.summary || '').trim()) {
          const node = storage.compactConversation(ctx.ownerKey, convId, String(b.summary).trim());
          runner.disposeConversation(ctx.ownerKey, convId);
          return sendJson(res, 200, { ok: true, summaryNode: node });
        }
        const cmp = await runner.compactConversationWithLlm(ctx, convId);
        return sendJson(res, cmp.ok ? 200 : 500, { ...cmp, conversationId: convId });
      }
      const mConvId = p.match(/^\/api\/mirror\/conversations\/([^/]+)$/);
      if (method === 'DELETE' && mConvId) {
        const delConvId = decodeURIComponent(mConvId[1]);
        const resDel = storage.deleteConversationSafe(ctx.ownerKey, delConvId);
        runner.disposeConversation(ctx.ownerKey, delConvId);
        return sendJson(res, resDel.deleted ? 200 : 404, { ok: resDel.deleted, ...resDel });
      }
      const mSubCancel = p.match(/^\/api\/mirror\/subagents\/([^/]+)\/cancel$/);
      if (method === 'POST' && mSubCancel) {
        const subId = decodeURIComponent(mSubCancel[1]);
        const r = delegation.cancelSubagent(ctx.ownerKey, subId);
        return sendJson(res, 200, r);
      }
      const mSubId = p.match(/^\/api\/mirror\/subagents\/([^/]+)$/);
      if (method === 'GET' && mSubId) {
        const subId = decodeURIComponent(mSubId[1]);
        const conv = storage.getConversation(ctx.ownerKey, subId);
        if (!conv || conv.kind !== 'subagent') return sendJson(res, 404, { ok: false, error: 'SUBAGENT_NOT_FOUND' });
        const messages = storage.getAncestorChain(ctx.ownerKey, subId, { limit: 200 });
        return sendJson(res, 200, { ok: true, subagent: conv, messages });
      }

      // ---- Skills ----
      if (method === 'GET' && p === '/api/mirror/skills') return sendJson(res, 200, workspace.listSkills(ctx));
      if (method === 'POST' && p === '/api/mirror/skills/preview-url') {
        const b = await readJsonBody(req);
        const r = await workspace.previewSkillUrl(String(b.url || ''));
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/skills') {
        const r = await workspace.addSkill(ctx, await readJsonBody(req));
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/skills/check-updates') {
        return sendJson(res, 200, await workspace.checkAllSkillUpdates(ctx));
      }
      const mSkillCheck = p.match(/^\/api\/mirror\/skills\/([^/]+)\/check-update$/);
      if (method === 'POST' && mSkillCheck) {
        const b = await readJsonBody(req);
        const r = await workspace.checkSkillUpdate(ctx, decodeURIComponent(mSkillCheck[1]), Boolean(b.apply));
        return sendJson(res, r.status, r.body);
      }
      const mSkillToggle = p.match(/^\/api\/mirror\/skills\/([^/]+)\/toggle$/);
      if (method === 'POST' && mSkillToggle) {
        const b = await readJsonBody(req);
        return sendJson(res, 200, workspace.toggleSkill(ctx, decodeURIComponent(mSkillToggle[1]), Boolean(b.enabled ?? true)));
      }
      const mSkillId = p.match(/^\/api\/mirror\/skills\/([^/]+)$/);
      if (method === 'PUT' && mSkillId) {
        const r = workspace.updateSkill(ctx, decodeURIComponent(mSkillId[1]), await readJsonBody(req));
        return sendJson(res, r.status, r.body);
      }
      if (method === 'DELETE' && mSkillId) {
        const r = workspace.deleteSkill(ctx, decodeURIComponent(mSkillId[1]));
        return sendJson(res, r.status, r.body);
      }

      // ---- Connectors (RL-03 read-only L2 enforced + encrypted token + instant revocation) ----
      if (method === 'GET' && p === '/api/mirror/connectors') return sendJson(res, 200, connectors.list(ctx));
      if (method === 'POST' && p === '/api/mirror/connectors') {
        const r = connectors.add(ctx, await readJsonBody(req));
        return sendJson(res, r.status, r.body);
      }
      const mConnProbe = p.match(/^\/api\/mirror\/connectors\/([^/]+)\/probe$/);
      if (method === 'POST' && mConnProbe) {
        const r = await connectors.probe(ctx, decodeURIComponent(mConnProbe[1]));
        return sendJson(res, r.status, r.body);
      }
      const mConnId = p.match(/^\/api\/mirror\/connectors\/([^/]+)$/);
      if (mConnId && method === 'PATCH') {
        const r = connectors.update(ctx, decodeURIComponent(mConnId[1]), await readJsonBody(req));
        return sendJson(res, r.status, r.body);
      }
      if (mConnId && method === 'DELETE') {
        const r = connectors.remove(ctx, decodeURIComponent(mConnId[1]));
        return sendJson(res, r.status, r.body);
      }

      // ---- Docs, Preferences, Scheduled ----
      if (method === 'GET' && p === '/api/mirror/docs') {
        const scope = String(u.searchParams.get('scope') || 'all');
        const convId = String(u.searchParams.get('conversationId') || ctx.conversationId || '');
        return sendJson(res, 200, workspace.listDocs(ctx, { scope, conversationId: convId }));
      }
      if (method === 'POST' && p === '/api/mirror/docs') {
        const b = await readJsonBody(req);
        const uiConvId = String(b.conversationId || ctx.conversationId || '');
        const created = workspace.createDoc(ctx, { ...b, conversationId: uiConvId });
        if (created?.ok && created.doc) {
          created.doc = syncDocToTempFile(ctx, uiConvId, created.doc);
        }
        return sendJson(res, 201, created);
      }
      const mDocPromote = p.match(/^\/api\/mirror\/docs\/([^/]+)\/promote$/);
      if (mDocPromote && method === 'POST') {
        const docId = decodeURIComponent(mDocPromote[1]);
        const found = workspace.getDoc(ctx, docId);
        if (found.status !== 200 || !found.body?.doc) return sendJson(res, found.status, found.body);
        const doc = found.body.doc;
        let vaultPath = '';
        if (doc.tempPath) {
          const pr = userFiles.promote(ctx, String(doc.tempPath), safeMdFilename(doc.title || 'document'), '').body;
          if (pr?.ok && pr.path) vaultPath = String(pr.path);
        }
        if (!vaultPath) {
          const up = userFiles.upload(ctx, {
            scope: 'vault',
            folder: '',
            filename: safeMdFilename(doc.title || 'document'),
            content: String(doc.content || ''),
          }).body;
          if (!up?.ok || !up.path) return sendJson(res, 500, { ok: false, error: up?.error || 'PROMOTE_FAILED' });
          vaultPath = String(up.path);
        }
        const upd = workspace.updateDoc(ctx, String(doc.id), { vaultPath, promotedToVault: true }).body;
        const promoIdx = { ...(storage.get<Record<string, any>>('promoted_docs_index', ctx.ownerKey, {}) || {}) };
        promoIdx[String(doc.id)] = { vaultPath, title: String(doc.title || ''), promotedAt: Date.now() };
        storage.set('promoted_docs_index', ctx.ownerKey, promoIdx);
        return sendJson(res, 200, {
          ok: true,
          doc: upd?.doc || { ...doc, vaultPath, promotedToVault: true },
          vaultPath,
          downloadUrl: `/api/mirror/files/download?scope=vault&path=${encodeURIComponent(vaultPath)}`,
        });
      }
      const mDocId = p.match(/^\/api\/mirror\/docs\/([^/]+)$/);
      if (mDocId && method === 'GET') { const r = workspace.getDoc(ctx, decodeURIComponent(mDocId[1])); return sendJson(res, r.status, r.body); }
      if (mDocId && method === 'PUT') {
        const r = workspace.updateDoc(ctx, decodeURIComponent(mDocId[1]), await readJsonBody(req));
        if (r.status === 200 && r.body?.doc) {
          r.body.doc = syncDocToTempFile(ctx, String(r.body.doc.conversationId || ctx.conversationId || ''), r.body.doc);
        }
        return sendJson(res, r.status, r.body);
      }
      if (mDocId && method === 'DELETE') return sendJson(res, 200, deleteDocAndMirror(ctx, decodeURIComponent(mDocId[1])));

      if (method === 'GET' && p === '/api/mirror/preferences') return sendJson(res, 200, workspace.getPreferences(ctx));
      if (method === 'PUT' && p === '/api/mirror/preferences') return sendJson(res, 200, workspace.setPreferences(ctx, await readJsonBody(req)));

      if (method === 'GET' && p === '/api/mirror/scheduled') return sendJson(res, 200, workspace.listScheduled(ctx));
      if (method === 'POST' && p === '/api/mirror/scheduled') return sendJson(res, 201, workspace.createScheduled(ctx, await readJsonBody(req)));
      if (method === 'POST' && p === '/api/mirror/scheduled/unbind-conversation') {
        const b = await readJsonBody(req);
        return sendJson(res, 200, workspace.unbindScheduledConversation(ctx, String(b.conversationId || '')));
      }
      if (method === 'POST' && p === '/api/mirror/schedules/claim') {
        const b = await readJsonBody(req);
        const claimed = await clusterBus.claimScheduledRun(String(b.scheduleId || ''), String(b.windowKey || 'default'));
        return sendJson(res, 200, { ok: true, claimed, nodeId });
      }
      const mSchedToggle = p.match(/^\/api\/mirror\/scheduled\/([^/]+)\/toggle$/);
      if (method === 'POST' && mSchedToggle) {
        const b = await readJsonBody(req);
        const r = workspace.toggleScheduled(ctx, decodeURIComponent(mSchedToggle[1]), typeof b.enabled === 'boolean' ? b.enabled : undefined);
        return sendJson(res, r.status, r.body);
      }
      const mSchedRun = p.match(/^\/api\/mirror\/scheduled\/([^/]+)\/run$/);
      if (method === 'POST' && mSchedRun) {
        if (draining) return sendJson(res, 503, { ok: false, error: 'DRAINING' });
        const jobId = decodeURIComponent(mSchedRun[1]);
        const r = workspace.runScheduled(ctx, jobId);
        if (r.status !== 200 || !r.body?.job) return sendJson(res, r.status, r.body);
        const job = r.body.job;
        const convId = job.targetMode === 'main'
          ? (ctx.conversationId || 'conv-default')
          : String(job.conversationId || `conv-sched-${job.id}`);
        const convTitle = String(job.title || '定时任务').slice(0, 48);
        storage.ensureConversation(ctx.ownerKey, convId, { kind: 'user', title: convTitle });
        wsHub.broadcastOwner(ctx.ownerKey, { type: 'conversations.updated', conversationId: convId, title: convTitle });
        const q = computeOwnerQuota(ctx);
        if (q.quota.exceeded) {
          pushInboxItem(ctx.ownerKey, {
            category: 'system',
            kind: 'quota_exceeded',
            dedupeKey: `quota:${new Date().toISOString().slice(0, 10)}`,
            title: '今日额度已用完',
            body: `定时任务「${convTitle}」未执行：今日额度已用完。`,
          });
          return sendJson(res, 429, { ok: false, error: 'QUOTA_EXCEEDED', message: '今日额度已用完，定时任务暂未执行。', quota: q.quota });
        }
        const taskPrompt = String(job.prompt || job.title || '');
        const taskId = `task-sched-${crypto.randomBytes(4).toString('hex')}`;
        void runner
          .runTask(ctx, { conversationId: convId, prompt: taskPrompt }, undefined, taskId)
          .then(() => {
            const chain = storage.getAncestorChain(ctx.ownerKey, convId, { limit: 10 });
            const lastAssistant = [...chain].reverse().find((m) => m.role === 'assistant');
            const summaryPreview = String(lastAssistant?.content || '任务已执行完成').replace(/\s+/g, ' ').trim().slice(0, 160);
            pushInboxItem(ctx.ownerKey, {
              category: 'results',
              kind: 'scheduled_result',
              title: `定时任务已完成：${convTitle}`,
              body: summaryPreview || '点击前往对应会话查看详情。',
              sessionId: convId,
              conversationId: convId,
            });
          })
          .catch((err: any) => {
            pushInboxItem(ctx.ownerKey, {
              category: 'results',
              kind: 'scheduled_result',
              title: `定时任务执行异常：${convTitle}`,
              body: String(err?.message || err).slice(0, 160),
              sessionId: convId,
              conversationId: convId,
            });
          });
        return sendJson(res, 200, { ...r.body, conversationId: convId, taskId, queued: true });
      }
      const mSchedId = p.match(/^\/api\/mirror\/scheduled\/([^/]+)$/);
      if (mSchedId && method === 'PUT') {
        const r = workspace.updateScheduled(ctx, decodeURIComponent(mSchedId[1]), await readJsonBody(req));
        return sendJson(res, r.status, r.body);
      }
      if (mSchedId && method === 'DELETE') return sendJson(res, 200, workspace.deleteScheduled(ctx, decodeURIComponent(mSchedId[1])));

      // ---- Memory, Personas, Identity ----
      if (method === 'GET' && p === '/api/mirror/memory') return sendJson(res, 200, personaMemory.getMemory(ctx));
      if (method === 'PUT' && p === '/api/mirror/memory') return sendJson(res, 200, personaMemory.saveMemory(ctx, await readJsonBody(req)));
      if (method === 'POST' && p === '/api/mirror/memory/items') { const r = personaMemory.addMemoryItem(ctx, await readJsonBody(req)); return sendJson(res, r.status, r.body); }
      const mMemId = p.match(/^\/api\/mirror\/memory\/items\/([^/]+)$/);
      if (mMemId && method === 'PUT') { const r = personaMemory.updateMemoryItem(ctx, decodeURIComponent(mMemId[1]), await readJsonBody(req)); return sendJson(res, r.status, r.body); }
      if (mMemId && method === 'DELETE') return sendJson(res, 200, personaMemory.deleteMemoryItem(ctx, decodeURIComponent(mMemId[1])));
      if (method === 'POST' && p === '/api/mirror/memory/search') {
        const b = await readJsonBody(req);
        return sendJson(res, 200, personaMemory.searchMemory(ctx, String(b.q ?? b.query ?? ''), Number(b.limit || 8)));
      }
      if (method === 'POST' && p === '/api/mirror/memory/propose') {
        const b = await readJsonBody(req);
        return sendJson(res, 200, approvals.create(ctx, { kind: 'memory_write', title: '写入长期记忆', summary: String(b.title || b.summary || b.content || ''), reason: String(b.reason || '需确认后写入记忆'), memoryProposal: b }));
      }
      if (method === 'GET' && p === '/api/mirror/identity') return sendJson(res, 200, personaMemory.getIdentity(ctx));
      if (method === 'PUT' && p === '/api/mirror/identity') return sendJson(res, 200, personaMemory.saveIdentity(ctx, await readJsonBody(req)));
      if (method === 'POST' && p === '/api/mirror/identity/reset') return sendJson(res, 200, personaMemory.resetIdentity(ctx));
      if (method === 'GET' && p === '/api/mirror/personas') return sendJson(res, 200, personaMemory.listPersonas(ctx));
      if ((method === 'POST' || method === 'PUT') && p === '/api/mirror/personas/active') {
        const b = await readJsonBody(req);
        const r = personaMemory.setActivePersona(ctx, String(b.personaId || 'default'));
        return sendJson(res, 200, { ...r, activePersonaId: r.activeId });
      }
      if (method === 'POST' && p === '/api/mirror/personas') {
        const b = await readJsonBody(req);
        const list = personaMemory.listPersonas(ctx).personas.slice();
        const rec = {
          id: `persona-${crypto.randomBytes(4).toString('hex')}`,
          name: String(b.name || 'Custom Persona').slice(0, 64),
          markdown: String(b.markdown || b.soul || '').slice(0, 16000),
          isDefault: false,
          updatedAt: Date.now(),
        };
        list.push(rec);
        storage.set('personas', ctx.ownerKey, list);
        let activePersonaId = storage.get<string>('active_persona', ctx.ownerKey, 'default');
        if (b.activate) {
          personaMemory.setActivePersona(ctx, rec.id);
          activePersonaId = rec.id;
        }
        return sendJson(res, 201, { ok: true, persona: rec, personas: list, activePersonaId });
      }
      const mPersonaId = p.match(/^\/api\/mirror\/personas\/([^/]+)$/);
      if (mPersonaId && method === 'PUT') {
        const pid = decodeURIComponent(mPersonaId[1]);
        const b = await readJsonBody(req);
        const cur = personaMemory.listPersonas(ctx).personas;
        const hit = cur.find((x: any) => x.id === pid);
        if (!hit) return sendJson(res, 404, { ok: false, error: 'PERSONA_NOT_FOUND' });
        if (typeof b.name === 'string') hit.name = b.name.slice(0, 64);
        if (typeof b.markdown === 'string' || typeof b.soul === 'string') hit.markdown = String(b.markdown ?? b.soul ?? '').slice(0, 16000);
        hit.updatedAt = Date.now();
        storage.set('personas', ctx.ownerKey, cur);
        const activeId = storage.get<string>('active_persona', ctx.ownerKey, 'default');
        if (activeId === pid) {
          personaMemory.bumpPersonaVersion(ctx.ownerKey, `当前人格「${hit.name || pid}」设定已更新${hit.markdown ? ` — ${String(hit.markdown).slice(0, 240)}` : ''}`);
        }
        return sendJson(res, 200, { ok: true, persona: hit, personas: cur });
      }
      if (mPersonaId && method === 'DELETE') {
        const pid = decodeURIComponent(mPersonaId[1]);
        if (pid === 'default') return sendJson(res, 400, { ok: false, error: 'CANNOT_DELETE_DEFAULT_PERSONA' });
        const cur = personaMemory.listPersonas(ctx).personas.filter((x: any) => x.id !== pid);
        storage.set('personas', ctx.ownerKey, cur);
        let activePersonaId = storage.get<string>('active_persona', ctx.ownerKey, 'default');
        if (activePersonaId === pid) {
          personaMemory.setActivePersona(ctx, 'default');
          activePersonaId = 'default';
        }
        return sendJson(res, 200, { ok: true, deleted: true, personas: cur, activePersonaId });
      }

      // ---- User Files (Vault & 24h Temp Space, strictly tenant-isolated) ----
      if (method === 'GET' && p === '/api/mirror/files') {
        const r = userFiles.list(ctx, u.searchParams.get('scope') || 'vault', u.searchParams.get('path') || '', u.searchParams.get('recursive') === '1' || u.searchParams.get('recursive') === 'true');
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/files/mkdir') {
        const b = await readJsonBody(req);
        const r = userFiles.mkdir(ctx, String(b.scope || 'vault'), String(b.path || ''));
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/files/upload') {
        const b = await readJsonBody(req, 36 * 1024 * 1024);
        const r = userFiles.upload(ctx, b);
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/files/read') {
        const b = await readJsonBody(req);
        const r = userFiles.readText(ctx, String(b.scope || 'vault'), String(b.path || ''));
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/files/search') {
        const b = await readJsonBody(req);
        const r = userFiles.search(ctx, String(b.scope || 'vault'), String(b.query || b.q || ''));
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/files/rename') {
        const b = await readJsonBody(req);
        const r = userFiles.rename(ctx, String(b.scope || 'vault'), String(b.path || ''), String(b.newPath || ''));
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/uploads') {
        const b = await readJsonBody(req, 36 * 1024 * 1024);
        const convSlug = String(b.conversationId || ctx.conversationId || 'chat').toLowerCase().replace(/[^a-z0-9._-]+/g, '_').slice(0, 48) || 'chat';
        const r = userFiles.upload(ctx, { ...b, scope: 'temp', folder: convSlug });
        if (r.status >= 400 || !r.body?.ok) return sendJson(res, r.status, r.body);
        const relPath = String(r.body.path || '');
        return sendJson(res, 201, {
          ok: true,
          id: relPath,
          uploadId: relPath,
          fileId: relPath,
          path: relPath,
          relPath,
          name: r.body.name,
          filename: r.body.name,
          size: r.body.size,
          url: `/api/mirror/files/raw?scope=temp&path=${encodeURIComponent(relPath)}`,
        });
      }
      if (method === 'POST' && p === '/api/mirror/files/promote') {
        const b = await readJsonBody(req);
        const r = userFiles.promote(
          ctx,
          String(b.tempPath || b.path || ''),
          b.newName ? String(b.newName) : undefined,
          b.vaultFolder ? String(b.vaultFolder) : '',
        );
        return sendJson(res, r.status, r.body);
      }
      if (method === 'DELETE' && p === '/api/mirror/files') {
        const delScope = String(u.searchParams.get('scope') || 'vault').toLowerCase() === 'temp' ? 'temp' : 'vault';
        const r = userFiles.remove(ctx, delScope, u.searchParams.get('path') || '');
        if (r.status === 200 && r.body?.deleted) {
          const delPath = String(r.body.path || u.searchParams.get('path') || '');
          const docs = storage.get<any[]>('docs', ctx.ownerKey, []);
          const docIdSet = new Set<string>();
          for (const d of Array.isArray(docs) ? docs : []) {
            if (!d?.id) continue;
            docIdSet.add(String(d.id));
            if (delScope === 'vault' && d.vaultPath === delPath) {
              workspace.updateDoc(ctx, String(d.id), { vaultPath: '', promotedToVault: false });
            } else if (delScope === 'temp' && d.tempPath === delPath) {
              if (!d.promotedToVault) deleteDocAndMirror(ctx, String(d.id));
              else workspace.updateDoc(ctx, String(d.id), { tempPath: '' });
            }
          }
          if (delScope === 'vault') {
            const promoIdx = { ...(storage.get<Record<string, any>>('promoted_docs_index', ctx.ownerKey, {}) || {}) };
            let promoChanged = false;
            for (const [docId, entry] of Object.entries(promoIdx)) {
              if (entry?.vaultPath === delPath) {
                delete promoIdx[docId];
                promoChanged = true;
                if (!docIdSet.has(docId)) {
                  wsHub.broadcastOwner(ctx.ownerKey, { type: 'doc.deleted', docId, vaultPath: '', promotedToVault: false });
                }
              }
            }
            if (promoChanged) storage.set('promoted_docs_index', ctx.ownerKey, promoIdx);
          }
        }
        return sendJson(res, r.status, r.body);
      }
      if (method === 'GET' && (p === '/api/mirror/files/download' || p === '/api/mirror/files/raw')) {
        const r = userFiles.readBinary(ctx, u.searchParams.get('scope') || 'vault', u.searchParams.get('path') || '');
        if (!r.ok) return sendJson(res, r.status, { ok: false, error: r.error });
        const disp = p.endsWith('/download') ? `attachment; filename="${encodeURIComponent(r.name)}"` : 'inline';
        res.writeHead(200, { 'content-type': r.mime, 'content-disposition': disp, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=60' });
        return res.end(r.data);
      }

      // ---- Quick Notes & Library (shared 'notes' storage) ----
      if (method === 'GET' && (p === '/api/mirror/notes' || p === '/api/mirror/library')) {
        const kindFilter = u.searchParams.get('kind');
        const allNotes = storage.get<any[]>('notes', ctx.ownerKey, []);
        const filtered = kindFilter ? allNotes.filter((n: any) => !n.kind || n.kind === kindFilter) : allNotes;
        return sendJson(res, 200, { ok: true, notes: filtered, items: filtered });
      }
      if (method === 'POST' && (p === '/api/mirror/notes' || p === '/api/mirror/library')) {
        const b = await readJsonBody(req);
        const notes = storage.get<any[]>('notes', ctx.ownerKey, []);
        const now = Date.now();
        const content = String(b.content || b.summary || '').slice(0, 16000);
        const rec = {
          id: `note-${crypto.randomBytes(4).toString('hex')}`,
          title: String(b.title || b.name || '').trim().slice(0, 80) || '未命名笔记',
          content,
          summary: String(b.summary || content.slice(0, 160)).slice(0, 300),
          kind: String(b.kind || 'note').slice(0, 24),
          tags: Array.isArray(b.tags) ? b.tags.slice(0, 10) : [],
          createdAt: now,
          updatedAt: now,
        };
        notes.unshift(rec);
        storage.set('notes', ctx.ownerKey, notes);
        return sendJson(res, 201, { ok: true, note: rec, item: rec, notes, items: notes });
      }
      const mNoteId = p.match(/^\/api\/mirror\/(?:notes|library)\/([^/]+)$/);
      if (mNoteId && method === 'PUT') {
        const nid = decodeURIComponent(mNoteId[1]);
        const b = await readJsonBody(req);
        const notes = storage.get<any[]>('notes', ctx.ownerKey, []);
        const hit = notes.find((x: any) => x.id === nid);
        if (!hit) return sendJson(res, 404, { ok: false, error: 'NOTE_NOT_FOUND' });
        if (typeof b.title === 'string') hit.title = b.title.trim().slice(0, 80) || hit.title;
        if (typeof b.content === 'string') {
          hit.content = b.content.slice(0, 16000);
          hit.summary = hit.content.slice(0, 160);
        }
        if (typeof b.summary === 'string') hit.summary = b.summary.slice(0, 300);
        if (Array.isArray(b.tags)) hit.tags = b.tags.slice(0, 10);
        hit.updatedAt = Date.now();
        storage.set('notes', ctx.ownerKey, notes);
        return sendJson(res, 200, { ok: true, note: hit, item: hit, notes, items: notes });
      }
      if (mNoteId && method === 'DELETE') {
        const nid = decodeURIComponent(mNoteId[1]);
        const notes = storage.get<any[]>('notes', ctx.ownerKey, []).filter((x: any) => x.id !== nid);
        storage.set('notes', ctx.ownerKey, notes);
        return sendJson(res, 200, { ok: true, deleted: true, notes, items: notes });
      }

      // ---- Personal Knowledge Search & Read (tenant-scoped across docs, memory, notes, files) ----
      if (method === 'POST' && p === '/api/mirror/knowledge/search') {
        const b = await readJsonBody(req);
        const q = String(b.q ?? b.query ?? '').trim().toLowerCase();
        const maxHits = Math.max(1, Math.min(50, Number(b.limit || 12)));
        const hits: any[] = [];
        for (const d of storage.get<any[]>('docs', ctx.ownerKey, [])) {
          const text = `${d.title || ''}\n${d.content || ''}`;
          if (!q || text.toLowerCase().includes(q)) {
            hits.push({ sourceId: `doc:${d.id}`, title: d.title || d.id, snippet: String(d.content || '').slice(0, 180), kind: 'doc', updatedAt: d.updatedAt || d.createdAt || 0 });
          }
        }
        const mem = personaMemory.getMemory(ctx).memory;
        for (const m of (Array.isArray(mem.items) ? mem.items : [])) {
          const text = `${m.title || ''}\n${m.summary || ''}\n${m.body || ''}\n${m.content || ''}`;
          if (!q || text.toLowerCase().includes(q)) {
            hits.push({ sourceId: `mem:${m.id}`, title: m.title || String(m.content || '').slice(0, 30), snippet: String(m.summary || m.content || '').slice(0, 180), kind: 'memory', updatedAt: m.updatedAt || m.createdAt || 0 });
          }
        }
        for (const n of storage.get<any[]>('notes', ctx.ownerKey, [])) {
          const text = `${n.title || ''}\n${n.content || ''}`;
          if (!q || text.toLowerCase().includes(q)) {
            hits.push({ sourceId: `note:${n.id}`, title: n.title || '速记笔记', snippet: String(n.content || n.summary || '').slice(0, 180), kind: 'note', updatedAt: n.updatedAt || n.createdAt || 0 });
          }
        }
        for (const sc of ['vault', 'temp'] as const) {
          const fr = userFiles.search(ctx, sc, q);
          for (const f of (fr.body?.hits || []).slice(0, 10)) {
            if (f.kind === 'dir') continue;
            hits.push({ sourceId: `file:${sc}:${f.path}`, title: f.name || f.path, snippet: f.path, kind: sc === 'vault' ? 'file' : 'temp', updatedAt: f.updatedAt || 0 });
          }
        }
        hits.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
        const sliced = hits.slice(0, maxHits);
        return sendJson(res, 200, { ok: true, hits: sliced, items: sliced });
      }
      if (method === 'GET' && p === '/api/mirror/knowledge/read') {
        const sourceId = String(u.searchParams.get('sourceId') || '');
        const maxChars = Math.max(200, Math.min(20000, Number(u.searchParams.get('maxChars') || 4000)));
        const offset = Math.max(0, Number(u.searchParams.get('offset') || 0));
        let title = sourceId;
        let fullText = '';
        if (sourceId.startsWith('doc:')) {
          const id = sourceId.slice(4);
          const doc = storage.get<any[]>('docs', ctx.ownerKey, []).find((d: any) => d.id === id);
          if (!doc) return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
          title = doc.title || id; fullText = String(doc.content || '');
        } else if (sourceId.startsWith('mem:')) {
          const id = sourceId.slice(4);
          const mem = personaMemory.getMemory(ctx).memory;
          const m = (Array.isArray(mem.items) ? mem.items : []).find((x: any) => x.id === id);
          if (!m) return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
          title = m.title || id; fullText = [m.title, m.summary, m.body || m.content].filter(Boolean).join('\n\n');
        } else if (sourceId.startsWith('note:')) {
          const id = sourceId.slice(5);
          const n = storage.get<any[]>('notes', ctx.ownerKey, []).find((x: any) => x.id === id);
          if (!n) return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
          title = n.title || id; fullText = String(n.content || '');
        } else if (sourceId.startsWith('file:vault:') || sourceId.startsWith('file:temp:')) {
          const sc = sourceId.startsWith('file:temp:') ? 'temp' : 'vault';
          const rel = sourceId.slice(`file:${sc}:`.length);
          const fr = userFiles.readText(ctx, sc, rel);
          if (fr.status >= 400 || !fr.body?.ok) return sendJson(res, fr.status, fr.body);
          title = rel; fullText = String(fr.body.content || '');
        } else {
          return sendJson(res, 404, { ok: false, error: 'UNKNOWN_SOURCE' });
        }
        return sendJson(res, 200, { ok: true, sourceId, title, content: fullText.slice(offset, offset + maxChars), totalChars: fullText.length, offset });
      }

      // ---- Export / Import / Context Preview / Link Preview ----
      if (method === 'GET' && p === '/api/mirror/export') {
        const data = {
          version: 4,
          exportedAt: new Date().toISOString(),
          identity: personaMemory.getIdentity(ctx).identity,
          personas: storage.get<any[]>('personas', ctx.ownerKey, []),
          memory: personaMemory.getMemory(ctx).memory,
          notes: storage.get<any[]>('notes', ctx.ownerKey, []),
          goals: storage.get<any[]>('user_goals', ctx.ownerKey, []),
          docs: storage.get<any[]>('docs', ctx.ownerKey, []),
          scheduled: storage.get<any[]>('scheduled_jobs', ctx.ownerKey, []),
          preferences: storage.get<any>('preferences', ctx.ownerKey, {}),
        };
        return sendJson(res, 200, { ok: true, payload: data, ...data });
      }
      if (method === 'POST' && p === '/api/mirror/import') {
        const b = await readJsonBody(req, 5 * 1024 * 1024);
        const src = (b && typeof b.payload === 'object' && b.payload) ? b.payload : b;
        const imported: string[] = [];
        if (src?.identity && typeof src.identity === 'object') { storage.set('identity', ctx.ownerKey, src.identity); imported.push('identity'); }
        if (Array.isArray(src?.personas)) { storage.set('personas', ctx.ownerKey, src.personas.slice(0, 50)); imported.push('personas'); }
        if (src?.memory && typeof src.memory === 'object') { storage.set('memory', ctx.ownerKey, src.memory); imported.push('memory'); }
        if (Array.isArray(src?.notes)) { storage.set('notes', ctx.ownerKey, src.notes.slice(0, 500)); imported.push('notes'); }
        if (Array.isArray(src?.goals)) { storage.set('user_goals', ctx.ownerKey, src.goals.slice(0, 200)); imported.push('goals'); }
        if (Array.isArray(src?.docs)) { storage.set('docs', ctx.ownerKey, src.docs.slice(0, 200)); imported.push('docs'); }
        if (Array.isArray(src?.scheduled)) { storage.set('scheduled_jobs', ctx.ownerKey, src.scheduled.slice(0, 100)); imported.push('scheduled'); }
        if (src?.preferences && typeof src.preferences === 'object') { storage.set('preferences', ctx.ownerKey, src.preferences); imported.push('preferences'); }
        return sendJson(res, 200, { ok: true, imported });
      }
      if (method === 'POST' && p === '/api/mirror/context/preview') {
        return sendJson(res, 200, { ok: true, summary: '', items: [], memoryVersion: personaMemory.getMemoryVersion(ctx.ownerKey) });
      }
      if (method === 'POST' && p === '/api/links/preview') {
        const b = await readJsonBody(req);
        const rawUrl = String(b.url || '').trim();
        let parsed: URL | null = null;
        try { parsed = new URL(rawUrl); } catch { parsed = null; }
        if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
          return sendJson(res, 200, { ok: true, url: rawUrl, domain: '', title: rawUrl });
        }
        const domain = parsed.hostname;
        let title = domain;
        try {
          await assertSafePublicUrlWithDns(rawUrl);
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 3000);
          try {
            const resp = await fetch(rawUrl, { method: 'GET', redirect: 'follow', signal: ctrl.signal, headers: { 'user-agent': 'MioAgentLinkPreview/1.0' } });
            if (resp.ok && String(resp.headers.get('content-type') || '').includes('text/html')) {
              const chunk = (await resp.text()).slice(0, 16384);
              const mt = chunk.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
              if (mt && mt[1]) title = mt[1].replace(/\s+/g, ' ').trim().slice(0, 120) || domain;
            }
          } finally { clearTimeout(timer); }
        } catch { /* graceful fallback to domain */ }
        return sendJson(res, 200, { ok: true, url: rawUrl, domain, title });
      }

      // ---- Welcome Cards, Terminal, Feedback, Activity, Inbox & Sandbox Pending ----
      if (method === 'GET' && p === '/api/welcome/cards') {
        const lang = String(u.searchParams.get('lang') || ctx.lang || 'en').toLowerCase();
        const en = lang.startsWith('en');
        const tw = lang.includes('tw');
        const cards = en
          ? [
              { icon: 'sparkles', title: 'Compare ideas clearly', prompt: 'Compare three practical approaches for organizing a personal knowledge base.' },
              { icon: 'doc', title: 'Draft a structured note', prompt: 'Help me draft a concise project kickoff checklist in Markdown.' },
              { icon: 'globe', title: 'Research a live topic', prompt: 'Summarize the key considerations when deploying a stateless Node.js service.' },
            ]
          : tw
            ? [
                { icon: 'sparkles', title: '整理關鍵方案對比', prompt: '幫我對比三種實用的個人知識庫整理方法。' },
                { icon: 'doc', title: '起草結構化清單', prompt: '幫我用 Markdown 寫一份簡明的新專案啟動清單。' },
                { icon: 'globe', title: '檢索與總結重點', prompt: '總結部署無狀態 Node.js 服務最需要注意的幾個要點。' },
              ]
            : [
                { icon: 'sparkles', title: '对比整理方案', prompt: '帮我对比三种实用的个人知识库整理方法。' },
                { icon: 'doc', title: '起草结构化清单', prompt: '帮我用 Markdown 写一份简明的新项目启动清单。' },
                { icon: 'globe', title: '梳理关键要点', prompt: '总结部署无状态 Node.js 服务最需要注意的几个要点。' },
              ];
        return sendJson(res, 200, { ok: true, cards });
      }
      if (method === 'GET' && p === '/api/mirror/sandbox/terminal') {
        const sid = String(u.searchParams.get('sessionId') || u.searchParams.get('conversationId') || '');
        const listed = scriptRunner.listRuns(ctx.ownerKey, sid);
        return sendJson(res, 200, { ok: true, logs: listed.runs, runs: listed.runs, live: listed.live });
      }
      if (method === 'POST' && p === '/api/mirror/script-sandbox/stop') {
        const b = await readJsonBody(req);
        const stopped = scriptRunner.stopRun(ctx.ownerKey, String(b.runId || ''));
        return sendJson(res, 200, { ok: true, stopped });
      }
      if (method === 'POST' && p === '/api/mirror/feedback') {
        const b = await readJsonBody(req);
        const list = storage.get<any[]>('feedback', ctx.ownerKey, []);
        list.unshift({ ...b, ts: Date.now() });
        storage.set('feedback', ctx.ownerKey, list.slice(0, 100));
        return sendJson(res, 200, { ok: true });
      }
      const mConvAct = p.match(/^\/api\/mirror\/conversations\/([^/]+)\/activity$/);
      if (method === 'GET' && mConvAct) {
        const targetConvId = decodeURIComponent(mConvAct[1]);
        const act = runner.getConversationActivity(ctx.ownerKey, targetConvId);
        return sendJson(res, 200, {
          ...act,
          pendingQuestion: questions.getPending(ctx.ownerKey, targetConvId),
        });
      }
      // ---- Inbox (storage-backed) ----
      if (method === 'GET' && p === '/api/mirror/inbox') {
        const items = storage.get<any[]>('inbox', ctx.ownerKey, []);
        const unreadOnly = u.searchParams.get('unread') === '1';
        const filtered = unreadOnly ? items.filter((x: any) => !x.read) : items;
        const unreadCount = items.filter((x: any) => !x.read).length;
        return sendJson(res, 200, { ok: true, items: filtered, inbox: filtered, unreadCount });
      }
      if (method === 'POST' && p === '/api/mirror/inbox/read-all') {
        const items = storage.get<any[]>('inbox', ctx.ownerKey, []).map((x: any) => ({ ...x, read: true }));
        storage.set('inbox', ctx.ownerKey, items);
        return sendJson(res, 200, { ok: true, unreadCount: 0 });
      }
      const mInboxRead = p.match(/^\/api\/mirror\/inbox\/([^/]+)\/read$/);
      if (method === 'POST' && mInboxRead) {
        const iid = decodeURIComponent(mInboxRead[1]);
        const items = storage.get<any[]>('inbox', ctx.ownerKey, []);
        const hit = items.find((x: any) => x.id === iid);
        if (hit) { hit.read = true; storage.set('inbox', ctx.ownerKey, items); }
        return sendJson(res, 200, { ok: true, read: true });
      }
      const mInboxDel = p.match(/^\/api\/mirror\/inbox\/([^/]+)$/);
      if (method === 'DELETE' && mInboxDel) {
        const iid = decodeURIComponent(mInboxDel[1]);
        const items = storage.get<any[]>('inbox', ctx.ownerKey, []).filter((x: any) => x.id !== iid);
        storage.set('inbox', ctx.ownerKey, items);
        return sendJson(res, 200, { ok: true, deleted: true, items });
      }
      if (method === 'GET' && p === '/api/mirror/sandbox/pending') {
        return sendJson(res, 200, { ok: true, requests: [] });
      }

      // ---- Approvals (RL-01 enforced) ----
      if (method === 'GET' && p === '/api/mirror/approvals') return sendJson(res, 200, approvals.list(ctx));
      if (method === 'POST' && p === '/api/mirror/approvals') return sendJson(res, 200, approvals.create(ctx, await readJsonBody(req)));
      const mAprRes = p.match(/^\/api\/mirror\/approvals\/([^/]+)\/resolve$/);
      if (method === 'POST' && mAprRes) {
        const b = await readJsonBody(req);
        const r = await approvals.resolve(ctx, decodeURIComponent(mAprRes[1]), String(b.decision || ''));
        return sendJson(res, r.status, r.body);
      }
      const mAprLegacy = p.match(/^\/api\/mirror\/approvals\/([^/]+)$/);
      if (method === 'POST' && mAprLegacy) {
        const b = await readJsonBody(req);
        const rawDec = String(b.decision || (b.approved === true ? 'approve' : b.approved === false ? 'reject' : '')).trim().toLowerCase();
        const dec = (rawDec === 'deny' || rawDec === 'denied') ? 'reject' : rawDec;
        const r = await approvals.resolve(ctx, decodeURIComponent(mAprLegacy[1]), dec);
        return sendJson(res, r.status, r.body);
      }
      const mPlanAct = p.match(/^\/api\/mirror\/plans\/([^/]+)\/(approve|reject)$/);
      if (method === 'POST' && mPlanAct) {
        return sendJson(res, 200, { ok: true, id: decodeURIComponent(mPlanAct[1]), status: mPlanAct[2] === 'approve' ? 'approved' : 'rejected' });
      }
      if (method === 'GET' && p === '/api/mirror/approval-scopes') return sendJson(res, 200, approvals.listScopes(ctx));
      // ---- User Questions (DB-persisted, single-path zero-wait) ----
      if (method === 'GET' && p === '/api/mirror/questions') {
        const qConvId = String(u.searchParams.get('conversationId') || '').trim();
        return sendJson(res, 200, {
          ok: true,
          pending: qConvId ? questions.getPending(ctx.ownerKey, qConvId) : null,
          items: questions.list(ctx.ownerKey, qConvId || undefined),
        });
      }
      const mQAns = p.match(/^\/api\/mirror\/questions\/([^/]+)\/answer$/);
      if (method === 'POST' && mQAns) {
        const b = await readJsonBody(req);
        if (draining && b.autoContinue === true) return sendJson(res, 503, { ok: false, error: 'DRAINING' });
        const qLang: 'en' | 'zh-CN' = String(b.lang || ctx.lang || 'zh-CN').toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
        const r = questions.answer(ctx.ownerKey, decodeURIComponent(mQAns[1]), b.answers, Boolean(b.skipped), qLang);
        if (r.body.ok && b.autoContinue === true) {
          const taskId = `task-${crypto.randomBytes(5).toString('hex')}`;
          r.body.taskId = taskId;
          void runner.runTask(
            ctx,
            {
              conversationId: r.body.card.conversationId,
              prompt: r.body.prompt,
              displayPrompt: r.body.prompt,
              model: b.model,
              lang: qLang,
            },
            undefined,
            taskId,
          );
        }
        return sendJson(res, r.status, r.body);
      }
      const mQDis = p.match(/^\/api\/mirror\/questions\/([^/]+)\/dismiss$/);
      if (method === 'POST' && mQDis) {
        const r = questions.dismiss(ctx.ownerKey, decodeURIComponent(mQDis[1]));
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/approval-scopes/auto') {
        const b = await readJsonBody(req);
        const r = approvals.setAutoScope(ctx, String(b.scope || ''), Boolean(b.autoApprove));
        return sendJson(res, r.status, r.body);
      }

      // ---- Pure v4 Browser Sandbox Routes ----
      if (method === 'GET' && p === '/api/v4/browser/sessions') {
        if (!ctx.authenticated) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
        const prefs = workspace.getPreferences(ctx).preferences || {};
        return sendJson(res, 200, {
          ok: true,
          isGuest: ctx.isGuest,
          limit: 3,
          mode: prefs.browserIsolationMode === 'isolated' ? 'isolated' : 'shared',
          sessions: browser.listOwnerSessions(ctx.ownerKey),
        });
      }
      if (method === 'POST' && p === '/api/v4/browser/sessions') {
        if (!ctx.authenticated) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
        const body = await readJsonBody(req);
        const prefs = workspace.getPreferences(ctx).preferences || {};
        const r = await browser.acquireSession(ctx, { ...body, mode: body.mode || prefs.browserIsolationMode });
        return sendJson(res, r.status, r.body);
      }
      const mV4Viewer = p.match(/^\/api\/v4\/browser\/sessions\/([^/]+)\/viewer$/);
      if (method === 'GET' && mV4Viewer) {
        if (!ctx.authenticated) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
        const r = await browser.getViewerHtml(ctx, decodeURIComponent(mV4Viewer[1]), u.search);
        if (r.status === 403) return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
        res.writeHead(r.status, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'SAMEORIGIN' });
        return res.end(r.html);
      }
      const mV4Shot = p.match(/^\/api\/v4\/browser\/sessions\/([^/]+)\/screenshot$/);
      if (method === 'GET' && mV4Shot) {
        if (!ctx.authenticated) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
        const fmt = u.searchParams.get('format') === 'png' ? 'png' : 'jpeg';
        const slot = Number(u.searchParams.get('slot') || 0) || 0;
        const r = await browser.getScreenshot(ctx, decodeURIComponent(mV4Shot[1]), fmt, slot);
        res.writeHead(r.status, { 'content-type': r.contentType, 'cache-control': 'no-store' });
        return res.end(r.body);
      }
      const mV4Ctrl = p.match(/^\/api\/v4\/browser\/sessions\/([^/]+)\/(input|takeover|quality|reopen)$/);
      if (method === 'POST' && mV4Ctrl) {
        if (!ctx.authenticated) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
        const r = await browser.forwardControl(ctx, decodeURIComponent(mV4Ctrl[1]), mV4Ctrl[2] as 'input' | 'takeover' | 'quality' | 'reopen', await readJsonBody(req));
        return sendJson(res, r.status, r.body);
      }
      const mV4SlotDel = p.match(/^\/api\/v4\/browser\/sessions\/([^/]+)\/slots\/([^/]+)$/);
      if (method === 'DELETE' && mV4SlotDel) {
        if (!ctx.authenticated) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
        const r = await browser.releaseSlot(ctx, decodeURIComponent(mV4SlotDel[1]), decodeURIComponent(mV4SlotDel[2]));
        return sendJson(res, r.status, r.body);
      }
      const mV4Del = p.match(/^\/api\/v4\/browser\/sessions\/([^/]+)$/);
      if (method === 'DELETE' && mV4Del) {
        if (!ctx.authenticated) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
        const r = await browser.deleteSession(ctx, decodeURIComponent(mV4Del[1]));
        return sendJson(res, r.status, r.body);
      }
      if (method === 'POST' && p === '/api/mirror/sandbox/acquire') {
        const body = await readJsonBody(req);
        const prefs = workspace.getPreferences(ctx).preferences || {};
        const r = await browser.acquireSession(ctx, { ...body, mode: body.mode || prefs.browserIsolationMode });
        return sendJson(res, r.status, r.body);
      }
      const mBrAct = p.match(/^\/api\/mirror\/sessions\/([^/]+)\/(navigate|extract|run-flow)$/);
      if (method === 'POST' && mBrAct) {
        const r = await browser.forwardAction(ctx, decodeURIComponent(mBrAct[1]), mBrAct[2] as any, await readJsonBody(req));
        return sendJson(res, r.status, r.body);
      }
      const mBrDel = p.match(/^\/api\/mirror\/sessions\/([^/]+)$/);
      if (method === 'DELETE' && mBrDel) {
        const r = await browser.deleteSession(ctx, decodeURIComponent(mBrDel[1]));
        return sendJson(res, r.status, r.body);
      }

      // ---- Multiplexed SSE Event Stream (/api/events/stream) ----
      if (method === 'GET' && p === '/api/events/stream') {
        if (draining) return sendJson(res, 503, { ok: false, error: 'DRAINING' });
        const qTok = u.searchParams.get('sessionToken');
        let sseCtx = ctx;
        if (qTok && !ctx.authenticated) {
          req.headers['x-session-token'] = qTok;
          sseCtx = resolveCtx(req, storage, internalSecret);
        }
        const afterSeq = Number(u.searchParams.get('after') || '0') || 0;
        wsHub.subscribeSse(sseCtx.ownerKey, res, afterSeq);
        return;
      }

      // ---- Agent Tasks (Warm Pool + Async Streaming + Cross-Container Cancel) ----
      if (method === 'POST' && p === '/api/mirror/tasks') {
        if (draining) return sendJson(res, 503, { ok: false, error: 'DRAINING' });
        const q = computeOwnerQuota(ctx);
        if (q.quota.exceeded) {
          return handleQuotaExceeded(ctx, res, q);
        }
        const b = await readJsonBody(req);
        if (draining) return sendJson(res, 503, { ok: false, error: 'DRAINING' });
        const taskId = String(b.taskId || `task-${crypto.randomBytes(5).toString('hex')}`);
        const convId = String(b.conversationId || ctx.conversationId || 'conv-default');
        questions.dismissPendingForConversation(ctx.ownerKey, convId);
        sendJson(res, 200, { ok: true, taskId, conversationId: convId, status: 'started', nodeId });
        void runner.runTask(ctx, b, undefined, taskId);
        return;
      }
      if (method === 'POST' && p === '/api/mirror/tasks/steer') {
        const q = computeOwnerQuota(ctx);
        if (q.quota.exceeded) {
          return handleQuotaExceeded(ctx, res, q);
        }
        const b = await readJsonBody(req);
        const convId = String(b.conversationId || ctx.conversationId || 'conv-default');
        const text = String(b.text || b.prompt || b.message || '').trim();
        const queueId = b.queueId ? String(b.queueId) : undefined;
        if (!text) return sendJson(res, 400, { ok: false, error: 'EMPTY_TEXT' });
        const result = await runner.steerActiveTask(ctx, convId, text, queueId);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      const mQueueDel = p.match(/^\/api\/mirror\/tasks\/queue\/([^/]+)$/);
      if (method === 'DELETE' && mQueueDel) {
        const convId = String(u.searchParams.get('conversationId') || ctx.conversationId || 'conv-default');
        const removed = runner.removeQueued(ctx.ownerKey, convId, decodeURIComponent(mQueueDel[1]));
        return sendJson(res, 200, { ok: true, removed });
      }
      if (method === 'POST' && p === '/api/mirror/agent/cancel') {
        const b = await readJsonBody(req);
        return sendJson(res, 200, {
          ok: true,
          cancelled: runner.cancelTask(String(b.taskId || ''), ctx.ownerKey, String(b.conversationId || ctx.conversationId || '')),
        });
      }
      if (method === 'GET' && p === '/api/mirror/goals') {
        const items = storage.get<any[]>('user_goals', ctx.ownerKey, []);
        return sendJson(res, 200, { ok: true, goals: items, items });
      }
      if (method === 'POST' && p === '/api/mirror/goals') {
        const b = await readJsonBody(req);
        const items = storage.get<any[]>('user_goals', ctx.ownerKey, []);
        const goal = {
          id: `goal-${crypto.randomBytes(4).toString('hex')}`,
          title: String(b.title || b.name || 'Untitled Goal').trim(),
          note: String(b.note || b.description || '').trim(),
          status: 'active',
          done: false,
          progress: 0,
          subtasks: Array.isArray(b.subtasks) ? b.subtasks : [],
          createdAt: new Date().toISOString(),
        };
        items.unshift(goal);
        storage.set('user_goals', ctx.ownerKey, items);
        return sendJson(res, 201, { ok: true, goal, goals: items, items });
      }
      const mGoalId = p.match(/^\/api\/mirror\/goals\/([^/]+)$/);
      if (mGoalId && (method === 'PATCH' || method === 'PUT')) {
        const gid = decodeURIComponent(mGoalId[1]);
        const b = await readJsonBody(req);
        const items = storage.get<any[]>('user_goals', ctx.ownerKey, []);
        const goal = items.find((g: any) => g.id === gid);
        if (!goal) return sendJson(res, 404, { ok: false, error: 'GOAL_NOT_FOUND' });
        if (typeof b.title === 'string') goal.title = b.title.trim().slice(0, 160) || goal.title;
        if (typeof b.note === 'string') goal.note = b.note.trim().slice(0, 2000);
        if (typeof b.status === 'string') goal.status = b.status.slice(0, 32);
        if (typeof b.done === 'boolean') {
          goal.done = b.done;
          goal.status = b.done ? 'done' : 'active';
        }
        if (Array.isArray(b.subtasks)) {
          goal.subtasks = b.subtasks.slice(0, 100);
          if (b.progress === undefined) {
            const total = goal.subtasks.length;
            const doneCount = goal.subtasks.filter((s: any) => s && (s.done || s.completed)).length;
            goal.progress = total ? Math.round((doneCount / total) * 100) : (goal.done ? 100 : 0);
          }
        }
        if (b.progress !== undefined) goal.progress = Math.max(0, Math.min(100, Math.round(Number(b.progress) || 0)));
        else if (goal.status === 'done' || goal.done === true) goal.progress = 100;
        goal.updatedAt = new Date().toISOString();
        storage.set('user_goals', ctx.ownerKey, items);
        return sendJson(res, 200, { ok: true, goal, goals: items, items });
      }
      if (mGoalId && method === 'DELETE') {
        const gid = decodeURIComponent(mGoalId[1]);
        const items = storage.get<any[]>('user_goals', ctx.ownerKey, []).filter((g: any) => g.id !== gid);
        storage.set('user_goals', ctx.ownerKey, items);
        return sendJson(res, 200, { ok: true, deleted: true, goals: items, items });
      }
      if (method === 'GET' && p === '/api/mirror/schedules') {
        return sendJson(res, 200, workspace.listScheduled(ctx));
      }
      if (method === 'GET' && ['/api/mirror/tasks', '/api/mirror/sessions', '/api/mirror/artifacts', '/api/mirror/plans', '/api/mirror/receipts', '/api/cases'].includes(p)) {
        return sendJson(res, 200, { ok: true, items: [], tasks: [], sessions: [], cases: [] });
      }

      // ---- Static Web UI ----
      if ((method === 'GET' || method === 'HEAD') && serveStatic(req, res, p, u.searchParams)) return;
      return sendJson(res, 404, { ok: false, error: 'NOT_FOUND', path: p });
    } catch (err: any) {
      if (String(err?.message || '') === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, 413, { ok: false, error: 'FILE_TOO_LARGE', message: '文件超过单次上传限制（最大 25 MB），请压缩或拆分后再试。' });
      }
      return sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR', detail: String(err?.message || err) });
    }
  });

  // ---- WebSocket Upgrades (/ws/control & /ws/browser/sessions/:sid) ----
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const p = u.pathname;
    const ctx = resolveCtx(req, storage, internalSecret);
    if (p === '/ws/control' || p === '/ws/mirror') {
      wsHub.acceptUpgrade(req, socket as any, ctx.ownerKey, u.searchParams.get('conversationId') || ctx.conversationId);
      return;
    }
    const mBrWs = p.match(/^\/ws\/browser\/sessions\/([^/]+)$/);
    if (mBrWs) {
      const sid = decodeURIComponent(mBrWs[1]);
      if (!ctx.authenticated || !browser.isOwnedBy(sid, ctx.ownerKey)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const up = new URL(v4BrowserUrl);
      proxyWebSocketUpgrade(req, socket as any, head, up.hostname, Number(up.port || 8902), `/ws/browser/sessions/${mBrWs[1]}${u.search}`);
      return;
    }
    socket.destroy();
  });

  // The owner of an injected pool controls its lifecycle. Real servers warm
  // immediately on listen, without blocking the UI or sending a model request.
  const ownsRuntime = !opts.taskExecutor && !opts.dshPool;
  server.once('listening', () => {
    if (ownsRuntime && !draining) {
      void runner.dshPool.warmUpAll().catch(() => {
        if (!draining) console.warn('[dsh-pool] initial warmup incomplete; retrying unavailable workers');
      });
    }
  });

  function beginDrain(): void {
    draining = true;
    if (ownsRuntime) runner.dshPool.stopMaintaining();
  }

  async function shutdown() {
    beginDrain();
    delegation.stopWatchdog();
    await runner.shutdown();
    wsHub.close();
    if (ownsGateway) mcpGateway.close();
    if (ownsStorage) storage.close();
  }

  async function gracefulShutdown(drainTimeoutMs = 30_000): Promise<void> {
    beginDrain();
    await runner.waitForDrain(drainTimeoutMs);
    // Long-lived event streams otherwise keep server.close() waiting indefinitely.
    wsHub.close();
    await new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
    await shutdown();
  }

  return { server, storage, wsHub, clusterBus, mcpGateway, delegation, runner, internalSecret, nodeId, beginDrain, shutdown, gracefulShutdown };
}
