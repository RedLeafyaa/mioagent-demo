// Per-user HTTPS MCP connectors, stored on the gateway side (outside the
// sandbox). Each tenant+user has its own list; the DSH patch generated from a
// user's connectors is attached only to that user's agent runs.
//
// v3.5: connectors can carry custom headers and either a static bearer token
// or OAuth 2.0 client-credentials (token endpoint + client id/secret). Secrets
// never leave the gateway except into the generated DSH patch file.
//
// v74: the same store also owns (a) per-account enable/disable preferences for
// system connectors and (b) per-conversation allow/deny decisions for the
// user's HTTPS connectors. Both are written next to the connector records.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  readJsonFile,
  writeJsonFile,
  withFileLockSync,
  withStoreLock,
} from '../store-io.js';
// v80-hashid: connectors carry a derived, verifiable connectorTraceId.
import { getDefaultTrace } from '../trace-id.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// v68 (DATA P2-3): MIRROR_CONNECTOR_DIR stays supported for existing
// deployments, but when it is unset the connectors (and their patches) follow
// MIRROR_DATA_DIR like every other store instead of always landing in .data.
const DATA_DIR = path.resolve(
  process.env.MIRROR_CONNECTOR_DIR
  || process.env.MIRROR_DATA_DIR
  || path.join(__dirname, '..', '.data'),
);
const STORE_FILE = path.join(DATA_DIR, 'connectors.json');
const PATCH_DIR = path.join(DATA_DIR, 'connector-patches');

const AUTH_TYPES = new Set(['none', 'bearer', 'oauth']);

// v78 (P1-2): per-conversation connector allow/deny choices are "this
// conversation" grants, not permanent ones. Each entry expires after 24h and
// each owner keeps at most 50 conversations (oldest evicted). Expired/over-limit
// entries are pruned on read (conversationApprovals/pendingApprovals) and on
// write. Legacy v74 entries are plain { connectorId: decision } maps; they are
// migrated to the timestamped shape on the next pruned read/write with a fresh
// 24h window.
export const CONNECTOR_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CONVERSATION_APPROVALS = 50;

// Universal local MCP servers provided by our own host — every user has them.
// v74: a builtin is more than a label. `approval` tells the gateway how the
// tools behind it may be used:
//   'none'    — always available, no extra confirmation (e.g. a hosted search)
//   'sandbox' — the tool use itself must go through the browser sandbox gate
//   'confirm' — the user must confirm per conversation (user HTTPS connectors)
// The list is intentionally an array: new system connectors (web search,
// mongo, weather, ...) only need another entry here plus a `patch` descriptor.
const BUILTIN_CONNECTORS = Object.freeze([
  Object.freeze({
    id: 'local-browser',
    name: '浏览器',
    kind: 'local',
    approval: 'sandbox',
    enabled: true,
    description: '让智能体可以打开网页、搜索并读取页面内容。',
    patch: Object.freeze({ type: 'mcp-browser' }),
  }),
]);

function nowIso() { return new Date().toISOString(); }

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'connectors',
    fallback: () => ({ version: 1, users: {}, builtinPrefs: {}, approvals: {} }),
    validate: (value) => Boolean(value && typeof value === 'object' && value.users && typeof value.users === 'object' && !Array.isArray(value.users)),
  });
}

function writeStore(store) {
  writeJsonFile(STORE_FILE, store, { label: 'connectors' });
}

function ownerKey(ctx) {
  return `${ctx?.tenantId || 'default'}\u0000${ctx?.userId || 'default'}`;
}

function parseHttpsUrl(raw) {
  if (typeof raw !== 'string') return { ok: false, message: 'MCP 伺服器網址必須是字串' };
  const text = raw.trim();
  if (!text || text.length > 2000) return { ok: false, message: 'MCP 伺服器網址長度無效' };
  let url;
  try { url = new URL(text); } catch { return { ok: false, message: 'MCP 伺服器網址格式無效' }; }
  if (url.protocol !== 'https:') return { ok: false, message: '連接器網址必須使用 https://' };
  if (url.username || url.password) return { ok: false, message: '網址不能包含帳號密碼' };
  if (!url.hostname) return { ok: false, message: '網址缺少主機名' };
  return { ok: true, url: url.toString() };
}

function safeServerName(id) {
  // dsh-mcp-client serverName: [A-Za-z0-9_-]{1,32}
  const clean = String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  return `conn-${clean || 'x'}`.slice(0, 32);
}

function cleanHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: true, headers: {} };
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= 10) break;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(key)) {
      return { ok: false, message: `header 名稱無效：${String(key).slice(0, 40)}` };
    }
    if (typeof value !== 'string' || value.length > 2000) {
      return { ok: false, message: `header ${key} 的值必須是不超過 2000 字的字串` };
    }
    if (/[\r\n]/.test(value)) return { ok: false, message: `header ${key} 的值不能包含換行` };
    out[key] = value;
    count += 1;
  }
  return { ok: true, headers: out };
}

async function fetchClientCredentialsToken({ tokenUrl, clientId, clientSecret }) {
  const parsed = parseHttpsUrl(tokenUrl);
  if (!parsed.ok) throw new Error('tokenUrl 必須是 https 網址');
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const body = new URLSearchParams({ grant_type: 'client_credentials' });
  const response = await fetch(parsed.url, {
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || typeof data.access_token !== 'string') {
    const detail = data && (data.error_description || data.error) ? String(data.error_description || data.error).slice(0, 200) : `HTTP ${response.status}`;
    throw new Error(`換取 token 失敗：${detail}`);
  }
  const ttl = Number.isFinite(Number(data.expires_in)) && Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
  return { accessToken: data.access_token, expiresAtMs: Date.now() + ttl * 1000 };
}

function connectorTrace(trace, ctx, id, meta = {}) {
  if (!trace || !id) return null;
  try {
    return trace.connectorTraceId(
      { tenantId: (ctx && ctx.tenantId) || 'default', userId: (ctx && ctx.userId) || 'default' },
      id,
      { meta: { connectorId: id, ...meta } },
    );
  } catch {
    return null;
  }
}

/** Public view: never leaks secrets. */
function publicConnector(record, trace = null, ctx = null) {
  const connectorTraceId = record.connectorTraceId || connectorTrace(trace, ctx, record.id, { kind: record.kind || 'https' });
  return {
    id: record.id,
    // v80-hashid: keyed trace id for MCP connectors (id itself is unchanged).
    connectorTraceId,
    name: record.name,
    url: record.url,
    kind: record.kind || 'https',
    enabled: record.enabled !== false,
    // v74: user-owned HTTPS MCP connectors require a per-conversation confirm.
    approval: record.approval === 'none' || record.approval === 'sandbox' ? record.approval : 'confirm',
    authType: record.authType || 'none',
    hasHeaders: Boolean(record.headers && Object.keys(record.headers).length),
    hasToken: Boolean(record.token || record.accessToken),
    hasOAuth: Boolean(record.oauthClientId),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** Public view of a system connector, merged with this account's preference. */
function publicBuiltin(builtin, prefs, trace = null, ctx = null) {
  return {
    id: builtin.id,
    // v80-hashid: system connectors get a trace id too (stable per account).
    connectorTraceId: connectorTrace(trace, ctx, builtin.id, { kind: builtin.kind || 'local', system: true }),
    name: builtin.name,
    description: builtin.description || '',
    kind: builtin.kind || 'local',
    approval: builtin.approval === 'none' || builtin.approval === 'sandbox' ? builtin.approval : 'sandbox',
    enabled: !prefs || prefs[builtin.id] !== false,
    system: true,
  };
}

function publicBuiltinPrefs(store, key) {
  const prefs = store.builtinPrefs && typeof store.builtinPrefs === 'object' ? store.builtinPrefs[key] : null;
  return prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
}

/**
 * v78 (P1-2): normalize one stored conversation approval entry. Accepts the
 * current `{ decisions, updatedAtMs, expiresAtMs }` shape and the legacy v74
 * plain `{ connectorId: 'allow'|'deny' }` map. Returns `record:null` when the
 * entry is empty, malformed or expired; `migrated` tells the caller to persist
 * the normalized shape.
 */
function normalizeApprovalEntry(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { record: null, migrated: false };
  }
  let decisionsRaw;
  let updatedAtMs;
  let expiresAtMs;
  let migrated = false;
  if (raw.decisions && typeof raw.decisions === 'object' && !Array.isArray(raw.decisions)) {
    decisionsRaw = raw.decisions;
    updatedAtMs = Number.isFinite(Number(raw.updatedAtMs)) ? Number(raw.updatedAtMs) : now;
    expiresAtMs = Number.isFinite(Number(raw.expiresAtMs))
      ? Number(raw.expiresAtMs)
      : updatedAtMs + CONNECTOR_APPROVAL_TTL_MS;
  } else {
    decisionsRaw = raw;
    updatedAtMs = now;
    expiresAtMs = now + CONNECTOR_APPROVAL_TTL_MS;
    migrated = true;
  }
  const decisions = {};
  for (const [id, decision] of Object.entries(decisionsRaw)) {
    if (typeof id === 'string' && id && (decision === 'allow' || decision === 'deny')) {
      decisions[id] = decision;
    } else {
      migrated = true;
    }
  }
  if (!Object.keys(decisions).length) return { record: null, migrated };
  if (expiresAtMs <= now) return { record: null, migrated };
  return { record: { decisions, updatedAtMs, expiresAtMs }, migrated };
}

/**
 * v78 (P1-2): drop expired entries and trim one owner to the newest 50
 * conversations in place. Returns true when the store should be written back.
 */
function pruneOwnerApprovals(store, key, now = Date.now()) {
  const approvals = store.approvals && typeof store.approvals === 'object' && !Array.isArray(store.approvals)
    ? store.approvals
    : null;
  if (!approvals) return false;
  const owner = approvals[key];
  if (owner === undefined) return false;
  if (!owner || typeof owner !== 'object' || Array.isArray(owner)) {
    delete approvals[key];
    return true;
  }
  let changed = false;
  const kept = [];
  for (const [conversationId, raw] of Object.entries(owner)) {
    const normalized = normalizeApprovalEntry(raw, now);
    if (normalized.migrated) changed = true;
    if (!normalized.record) {
      delete owner[conversationId];
      changed = true;
      continue;
    }
    if (normalized.migrated) owner[conversationId] = normalized.record;
    kept.push([conversationId, normalized.record]);
  }
  if (kept.length > MAX_CONVERSATION_APPROVALS) {
    kept.sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);
    for (const [conversationId] of kept.slice(0, kept.length - MAX_CONVERSATION_APPROVALS)) {
      delete owner[conversationId];
      changed = true;
    }
  }
  if (!Object.keys(owner).length) {
    delete approvals[key];
    changed = true;
  }
  return changed;
}

function publicApprovals(store, key, conversationId, now = Date.now()) {
  const owner = store.approvals && typeof store.approvals === 'object' ? store.approvals[key] : null;
  const raw = owner && typeof owner === 'object' ? owner[String(conversationId || '')] : null;
  const normalized = normalizeApprovalEntry(raw, now);
  return normalized.record ? { ...normalized.record.decisions } : {};
}

/**
 * v74: render one system connector's `--patch` entry. Unknown patch types are
 * skipped (never break every task's patch); new system connectors add their
 * own descriptor in BUILTIN_CONNECTORS.
 */
async function renderBuiltinPatch(builtin) {
  if (!builtin || !builtin.patch || typeof builtin.patch !== 'object') return '';
  if (builtin.patch.type === 'mcp-browser') {
    const { renderMcpBrowserPatch } = await import('../agent-core/agent-runner.js');
    const rendered = renderMcpBrowserPatch();
    if (!rendered.ok) throw new Error(rendered.error || 'MCP_BROWSER_PATCH_FAILED');
    return rendered.text;
  }
  return '';
}

export class ConnectorStore {
  constructor({ trace = null } = {}) {
    // v80-hashid: shared trace registry (injectable for tests).
    this.trace = trace || getDefaultTrace();
  }

  /**
   * v78 (P1-2): read the store and prune this owner's expired/over-limit
   * conversation approvals, persisting the cleanup when anything changed.
   * Used by the read paths so a stale grant cannot keep being honoured.
   */
  _readPruned(ctx) {
    const key = ownerKey(ctx);
    const now = Date.now();
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const changed = pruneOwnerApprovals(store, key, now);
      if (changed) writeStore(store);
      return { store, key, now };
    }, { label: 'connectors' });
  }

  list(ctx) {
    const store = readStore();
    const list = store.users[ownerKey(ctx)] || [];
    return list.map((record) => publicConnector(record, this.trace, ctx));
  }

  /** v74: every system connector with this account's enable/disable state. */
  listBuiltins(ctx) {
    const store = readStore();
    const prefs = publicBuiltinPrefs(store, ownerKey(ctx));
    return BUILTIN_CONNECTORS.map((builtin) => publicBuiltin(builtin, prefs, this.trace, ctx));
  }

  isBuiltinEnabled(ctx, id) {
    const builtin = BUILTIN_CONNECTORS.find((item) => item.id === id);
    if (!builtin) return false;
    const store = readStore();
    return publicBuiltinPrefs(store, ownerKey(ctx))[id] !== false;
  }

  /** v74: per-account enable/disable switch for one system connector. */
  setBuiltinEnabled(ctx, id, enabled) {
    const builtin = BUILTIN_CONNECTORS.find((item) => item.id === id);
    if (!builtin) return { ok: false, error: 'BUILTIN_NOT_FOUND', message: '系统连接器不存在' };
    if (typeof enabled !== 'boolean') return { ok: false, error: 'INVALID_ENABLED', message: 'enabled 必须是布尔值' };
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      if (!store.builtinPrefs || typeof store.builtinPrefs !== 'object' || Array.isArray(store.builtinPrefs)) {
        store.builtinPrefs = {};
      }
      const prefs = { ...publicBuiltinPrefs(store, key) };
      prefs[id] = enabled;
      store.builtinPrefs[key] = prefs;
      writeStore(store);
      return { ok: true, connector: publicBuiltin(builtin, prefs, this.trace, ctx) };
    }, { label: 'connectors' });
  }

  /** v74: this conversation's allow/deny choices for HTTPS connectors. */
  conversationApprovals(ctx) {
    const { store, key, now } = this._readPruned(ctx);
    const raw = publicApprovals(store, key, ctx && ctx.conversationId, now);
    const out = {};
    for (const [id, decision] of Object.entries(raw)) {
      if (typeof id === 'string' && id && (decision === 'allow' || decision === 'deny')) out[id] = decision;
    }
    return out;
  }

  /**
   * v74: remember a per-conversation connector decision. 'allow' = 本对话始终
   * 允许; 'deny' = 拒绝（之后的任务不再带该连接器，也不再重复询问）。
   */
  setConversationApproval(ctx, connectorIds, decision) {
    if (decision !== 'allow' && decision !== 'deny') {
      return { ok: false, error: 'INVALID_DECISION', message: 'decision 只能是 allow 或 deny' };
    }
    if (!ctx || !ctx.conversationId) {
      return { ok: false, error: 'INVALID_CONVERSATION', message: '缺少 conversationId' };
    }
    const ids = Array.isArray(connectorIds)
      ? [...new Set(connectorIds.filter((id) => typeof id === 'string' && id))]
      : [];
    if (!ids.length) return { ok: false, error: 'INVALID_CONNECTOR_IDS', message: '缺少 connectorIds' };
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const owned = new Set((store.users[key] || []).map((item) => item && item.id).filter(Boolean));
      const valid = ids.filter((id) => owned.has(id));
      if (!valid.length) return { ok: false, error: 'CONNECTOR_NOT_FOUND', message: '连接器不存在' };
      if (!store.approvals || typeof store.approvals !== 'object' || Array.isArray(store.approvals)) {
        store.approvals = {};
      }
      const now = Date.now();
      // v78 (P1-2): expire/trim before adding so the cap is enforced and stale
      // entries cannot occupy a slot.
      pruneOwnerApprovals(store, key, now);
      const owner = store.approvals[key] && typeof store.approvals[key] === 'object' && !Array.isArray(store.approvals[key])
        ? store.approvals[key]
        : {};
      const conversationId = String(ctx.conversationId);
      const existing = normalizeApprovalEntry(owner[conversationId], now);
      const current = existing.record ? { ...existing.record.decisions } : {};
      if (
        !Object.prototype.hasOwnProperty.call(owner, conversationId)
        && Object.keys(owner).length >= MAX_CONVERSATION_APPROVALS
      ) {
        const oldest = Object.entries(owner)
          .filter(([, record]) => record && typeof record === 'object' && Number.isFinite(Number(record.updatedAtMs)))
          .sort((a, b) => Number(a[1].updatedAtMs) - Number(b[1].updatedAtMs))[0];
        if (oldest) delete owner[oldest[0]];
      }
      for (const id of valid) current[id] = decision;
      owner[conversationId] = {
        decisions: current,
        updatedAtMs: now,
        expiresAtMs: now + CONNECTOR_APPROVAL_TTL_MS,
      };
      store.approvals[key] = owner;
      writeStore(store);
      // v80-hashid: record a trace id for this connector authorization too.
      let traceId = null;
      try {
        traceId = this.trace.approvalGrantTraceId(
          { tenantId: ctx.tenantId || 'default', userId: ctx.userId || 'default', conversationId: String(conversationId) },
          {
            scope: 'conversation',
            grantKind: 'connector',
            conversationId: String(conversationId),
            host: valid.join(','),
            mode: decision,
            meta: { connectorIds: valid, decision },
          },
        );
      } catch {
        traceId = null;
      }
      return {
        ok: true, conversationId, connectorIds: valid, decision, approvals: { ...current },
        ...(traceId ? { traceId } : {}),
      };
    }, { label: 'connectors' });
  }

  /**
   * v78 (P1-2): revoke one conversation's connector approvals. With
   * connectorIds only those decisions are removed; without it the whole
   * conversation entry is dropped. Idempotent (removed:false when absent).
   */
  resetConversationApprovals(ctx, connectorIds) {
    if (!ctx || !ctx.conversationId) {
      return { ok: false, error: 'INVALID_CONVERSATION', message: '缺少 conversationId' };
    }
    const key = ownerKey(ctx);
    const conversationId = String(ctx.conversationId);
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const now = Date.now();
      pruneOwnerApprovals(store, key, now);
      const owner = store.approvals && typeof store.approvals === 'object' && !Array.isArray(store.approvals)
        ? store.approvals[key]
        : null;
      const record = owner && typeof owner === 'object' && !Array.isArray(owner)
        && owner[conversationId] && typeof owner[conversationId] === 'object'
        ? owner[conversationId]
        : null;
      let removed = false;
      if (record && record.decisions && typeof record.decisions === 'object') {
        const ids = Array.isArray(connectorIds)
          ? [...new Set(connectorIds.filter((id) => typeof id === 'string' && id))]
          : [];
        if (ids.length) {
          for (const id of ids) {
            if (Object.prototype.hasOwnProperty.call(record.decisions, id)) {
              delete record.decisions[id];
              removed = true;
            }
          }
          if (!Object.keys(record.decisions).length) delete owner[conversationId];
        } else {
          removed = true;
          delete owner[conversationId];
        }
        if (!Object.keys(owner).length) delete store.approvals[key];
      }
      if (removed) writeStore(store);
      const remaining = owner && owner[conversationId] && owner[conversationId].decisions
        ? { ...owner[conversationId].decisions }
        : {};
      return { ok: true, conversationId, removed, approvals: remaining };
    }, { label: 'connectors' });
  }

  /**
   * v74: enabled HTTPS connectors that still need this conversation's
   * confirmation. A 'once' approval is passed in for the current task only.
   */
  pendingApprovals(ctx, { oneTimeConnectorIds = [] } = {}) {
    if (!ctx || !ctx.conversationId) return [];
    const { store, key, now } = this._readPruned(ctx);
    const list = store.users[key] || [];
    const approvals = publicApprovals(store, key, ctx.conversationId, now);
    const once = new Set(Array.isArray(oneTimeConnectorIds) ? oneTimeConnectorIds : []);
    return list
      .filter((item) => item && item.enabled !== false)
      .map((record) => publicConnector(record, this.trace, ctx))
      .filter((item) => item.approval === 'confirm')
      .filter((item) => approvals[item.id] !== 'allow' && approvals[item.id] !== 'deny' && !once.has(item.id));
  }

  async add(ctx, {
    name,
    url,
    headers,
    authType,
    token,
    oauthClientId,
    oauthClientSecret,
    tokenUrl,
  } = {}) {
    const parsed = parseHttpsUrl(url);
    if (!parsed.ok) return { ok: false, error: 'INVALID_URL', message: parsed.message };
    let title = typeof name === 'string' ? name.trim().slice(0, 60) : '';
    if (!title) {
      try { title = new URL(parsed.url).hostname.slice(0, 60); } catch { title = 'HTTPS Connector'; }
    }
    const type = AUTH_TYPES.has(authType) ? authType : 'none';
    const checkedHeaders = cleanHeaders(headers);
    if (!checkedHeaders.ok) return { ok: false, error: 'INVALID_HEADERS', message: checkedHeaders.message };

    let stored = {};
    if (type === 'bearer') {
      if (typeof token !== 'string' || !token.trim()) {
        return { ok: false, error: 'INVALID_TOKEN', message: 'bearer 認證需要 token' };
      }
      stored = { token: token.trim().slice(0, 4000) };
    } else if (type === 'oauth') {
      const clientId = typeof oauthClientId === 'string' ? oauthClientId.trim() : '';
      const clientSecret = typeof oauthClientSecret === 'string' ? oauthClientSecret.trim() : '';
      if (!clientId || !clientSecret || !tokenUrl) {
        return { ok: false, error: 'INVALID_OAUTH', message: 'oauth 需要 oauthClientId、oauthClientSecret 與 tokenUrl' };
      }
      let granted;
      try {
        granted = await fetchClientCredentialsToken({ tokenUrl, clientId, clientSecret });
      } catch (error) {
        return { ok: false, error: 'OAUTH_TOKEN_FAILED', message: error?.message || '換取 token 失敗' };
      }
      stored = {
        oauthClientId: clientId,
        oauthClientSecret: clientSecret,
        tokenUrl: String(tokenUrl).trim(),
        accessToken: granted.accessToken,
        accessTokenExpiresAtMs: granted.expiresAtMs,
      };
    }

    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = store.users[key] || [];
      if (list.length >= 12) return { ok: false, error: 'TOO_MANY_CONNECTORS', message: '每個帳號最多 12 個連接器' };
      if (list.some((item) => item.url === parsed.url)) {
        return { ok: false, error: 'DUPLICATE_CONNECTOR', message: '此連接器網址已存在' };
      }
      const id = crypto.randomBytes(6).toString('hex');
      const record = {
        id,
        // v80-hashid: stored for direct readers; publicConnector recomputes
        // for records written before this field existed.
        connectorTraceId: connectorTrace(this.trace, ctx, id, { kind: 'https' }),
        name: title,
        url: parsed.url,
        kind: 'https',
        enabled: true,
        approval: 'confirm',
        authType: type,
        headers: checkedHeaders.headers,
        ...stored,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      store.users[key] = [...list, record];
      writeStore(store);
      return { ok: true, connector: publicConnector(record, this.trace, ctx) };
    }, { label: 'connectors' });
  }

  remove(ctx, id) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = store.users[key] || [];
      const next = list.filter((item) => item.id !== id);
      if (next.length === list.length) return { ok: false, error: 'NOT_FOUND', message: '連接器不存在' };
      store.users[key] = next;
      // v74: drop this connector's per-conversation approvals as well.
      // v78 (P1-2): prune first so the entries are in the timestamped shape.
      pruneOwnerApprovals(store, key, Date.now());
      const owner = store.approvals && typeof store.approvals === 'object' ? store.approvals[key] : null;
      if (owner && typeof owner === 'object' && !Array.isArray(owner)) {
        for (const conversationId of Object.keys(owner)) {
          const record = owner[conversationId];
          const decisions = record && typeof record === 'object' ? record.decisions : null;
          if (decisions && typeof decisions === 'object' && !Array.isArray(decisions)) {
            delete decisions[id];
            if (!Object.keys(decisions).length) delete owner[conversationId];
          } else {
            delete owner[conversationId];
          }
        }
        if (!Object.keys(owner).length) delete store.approvals[key];
      }
      writeStore(store);
      return { ok: true, id };
    }, { label: 'connectors' });
  }

  /** Build the effective header map for one connector, refreshing OAuth tokens. */
  async effectiveHeaders(record) {
    const headers = { ...(record.headers || {}) };
    if (record.authType === 'bearer' && record.token) {
      headers.Authorization = `Bearer ${record.token}`;
    } else if (record.authType === 'oauth') {
      let accessToken = record.accessToken;
      const expiresAt = Number(record.accessTokenExpiresAtMs || 0);
      if (!accessToken || expiresAt - Date.now() < 60_000) {
        const granted = await fetchClientCredentialsToken({
          tokenUrl: record.tokenUrl,
          clientId: record.oauthClientId,
          clientSecret: record.oauthClientSecret,
        });
        accessToken = granted.accessToken;
        record.accessToken = accessToken;
        record.accessTokenExpiresAtMs = granted.expiresAtMs;
      }
      headers.Authorization = `Bearer ${accessToken}`;
    }
    return headers;
  }

  /**
   * Write a DSH --patch YAML with one mcp-client entry per enabled system
   * connector and per approved streamable-http connector for this user.
   * Returns the file path, or null when there is nothing to inject. Config
   * lives on the host (outside the sandbox).
   * v3.5: async, because OAuth tokens may need a refresh.
   * v74: disabled system connectors are skipped; 'confirm' HTTPS connectors
   * require a per-conversation allow (or a one-shot option for this task).
   */
  async buildPatchFor(ctx, options = {}) {
    const key = ownerKey(ctx);
    // v66 (DATA P1-4): take a snapshot for iteration but never write it back.
    // OAuth refreshes below await the network; meanwhile add()/remove() may
    // have changed the store. Writing the old snapshot would silently revert
    // those concurrent writes. Refreshed tokens are merged by connector id
    // into a freshly read store after the loop.
    const snapshot = readStore();
    const prefs = publicBuiltinPrefs(snapshot, key);
    const conversationId = ctx && ctx.conversationId ? String(ctx.conversationId) : '';
    const approvals = conversationId ? publicApprovals(snapshot, key, conversationId) : {};
    const oneTime = new Set(Array.isArray(options.oneTimeConnectorIds) ? options.oneTimeConnectorIds : []);
    const rawList = snapshot.users[key] || [];
    const connectors = rawList
      .filter((item) => item && item.enabled !== false)
      .filter((item) => {
        const approval = item.approval === 'none' || item.approval === 'sandbox' ? item.approval : 'confirm';
        if (approval !== 'confirm') return true;
        // Legacy callers without a conversation (unit tests / direct patch
        // checks) keep the old "include everything enabled" behaviour.
        if (!conversationId) return true;
        if (approvals[item.id] === 'deny') return false;
        return approvals[item.id] === 'allow' || oneTime.has(item.id);
      })
      .map((item) => ({ ...item, headers: { ...(item.headers || {}) } }));

    // v74: system connectors are injected from the same patch. A disabled
    // system connector is skipped here, so it never reaches that account's DSH
    // run. `local-browser` renders the shared mcp-browser template.
    const lines = [];
    for (const builtin of BUILTIN_CONNECTORS) {
      if (prefs[builtin.id] === false) continue;
      const text = await renderBuiltinPatch(builtin);
      if (text) lines.push(text.replace(/\n+$/, ''));
    }
    if (!connectors.length && !lines.length) return null;

    const refreshedTokens = [];
    for (const connector of connectors) {
      let headers = {};
      try {
        headers = await this.effectiveHeaders(connector);
        if (connector.authType === 'oauth' && typeof connector.accessToken === 'string' && connector.accessToken) {
          refreshedTokens.push({
            id: connector.id,
            accessToken: connector.accessToken,
            accessTokenExpiresAtMs: connector.accessTokenExpiresAtMs,
          });
        }
      } catch {
        headers = { ...(connector.headers || {}) };
      }
      const vendorId = `connector-${connector.id}`;
      lines.push('- insert:');
      lines.push(`    - id: ${vendorId}`);
      lines.push("      name: '@deepseek-ai/dsh-mcp-client'");
      lines.push('      config:');
      lines.push(`        serverName: ${safeServerName(connector.id)}`);
      lines.push('        transport: streamable-http');
      lines.push(`        url: ${JSON.stringify(connector.url)}`);
      const headerKeys = Object.keys(headers);
      if (headerKeys.length) {
        lines.push('        headers:');
        for (const headerName of headerKeys) {
          lines.push(`          ${JSON.stringify(headerName)}: ${JSON.stringify(String(headers[headerName]))}`);
        }
      }
      lines.push('        toolCallTimeoutMs: 60000');
      lines.push('        startupTimeoutMs: 20000');
      lines.push('        failOnStartupError: false');
    }
    if (refreshedTokens.length) {
      // v68 (DATA P2-2): the read-modify-write below happens after awaited
      // network calls, so it needs both the in-process queue and the file lock
      // to avoid racing add()/remove() in this or another process.
      await withStoreLock(STORE_FILE, () => {
        const latest = readStore();
        const list = Array.isArray(latest.users[key]) ? latest.users[key] : null;
        if (list) {
          const byId = new Map();
          for (const entry of refreshedTokens) byId.set(entry.id, entry);
          let changed = false;
          const merged = list.map((item) => {
            if (!item || item.authType !== 'oauth') return item;
            const fresh = byId.get(item.id);
            if (!fresh) return item;
            if (
              item.accessToken === fresh.accessToken
              && item.accessTokenExpiresAtMs === fresh.accessTokenExpiresAtMs
            ) return item;
            changed = true;
            return {
              ...item,
              accessToken: fresh.accessToken,
              accessTokenExpiresAtMs: fresh.accessTokenExpiresAtMs,
            };
          });
          if (changed) {
            latest.users[key] = merged;
            writeStore(latest);
          }
        }
      }, { label: 'connectors' });
    }

    const content = `${lines.join('\n')}\n`;
    const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
    fs.mkdirSync(PATCH_DIR, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(PATCH_DIR, 0o700); } catch { /* best effort */ }
    const filePath = path.join(PATCH_DIR, `connectors-${hash}.yml`);
    if (!fs.existsSync(filePath)) {
      const tmpPatch = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmpPatch, content, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tmpPatch, 0o600); } catch { /* best effort */ }
        fs.renameSync(tmpPatch, filePath);
      } catch (error) {
        try { fs.unlinkSync(tmpPatch); } catch { /* best effort */ }
        throw error;
      }
    }
    try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
    return filePath;
  }
}

export function builtinConnectors() {
  return BUILTIN_CONNECTORS.map((item) => ({ ...item }));
}
