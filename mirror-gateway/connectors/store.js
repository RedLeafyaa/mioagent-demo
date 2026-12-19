// Per-user HTTPS MCP connectors, stored on the gateway side (outside the
// sandbox). Each tenant+user has its own list; the DSH patch generated from a
// user's connectors is attached only to that user's agent runs.
//
// v3.5: connectors can carry custom headers and either a static bearer token
// or OAuth 2.0 client-credentials (token endpoint + client id/secret). Secrets
// never leave the gateway except into the generated DSH patch file.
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

// Universal local MCP servers provided by our own host — every user has them.
const BUILTIN_CONNECTORS = Object.freeze([
  {
    id: 'local-browser',
    name: '瀏覽器 MCP（本機）',
    kind: 'local',
    enabled: true,
    description: '本機 stdio MCP 伺服器（mcp-browser），隔離瀏覽器沙盒，所有帳號預設可用。',
  },
]);

function nowIso() { return new Date().toISOString(); }

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'connectors',
    fallback: () => ({ version: 1, users: {} }),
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

/** Public view: never leaks secrets. */
function publicConnector(record) {
  return {
    id: record.id,
    name: record.name,
    url: record.url,
    kind: record.kind || 'https',
    enabled: record.enabled !== false,
    authType: record.authType || 'none',
    hasHeaders: Boolean(record.headers && Object.keys(record.headers).length),
    hasToken: Boolean(record.token || record.accessToken),
    hasOAuth: Boolean(record.oauthClientId),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export class ConnectorStore {
  list(ctx) {
    const store = readStore();
    const list = store.users[ownerKey(ctx)] || [];
    return list.map(publicConnector);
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
        name: title,
        url: parsed.url,
        kind: 'https',
        enabled: true,
        authType: type,
        headers: checkedHeaders.headers,
        ...stored,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      store.users[key] = [...list, record];
      writeStore(store);
      return { ok: true, connector: publicConnector(record) };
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
   * Write a DSH --patch YAML with one streamable-http mcp-client entry per
   * enabled connector for this user. Returns the file path, or null when the
   * user has no connectors. Config lives on the host (outside the sandbox).
   * v3.5: async, because OAuth tokens may need a refresh.
   */
  async buildPatchFor(ctx) {
    const key = ownerKey(ctx);
    // v66 (DATA P1-4): take a snapshot for iteration but never write it back.
    // OAuth refreshes below await the network; meanwhile add()/remove() may
    // have changed the store. Writing the old snapshot would silently revert
    // those concurrent writes. Refreshed tokens are merged by connector id
    // into a freshly read store after the loop.
    const snapshot = readStore();
    const rawList = snapshot.users[key] || [];
    const connectors = rawList
      .filter((item) => item && item.enabled !== false)
      .map((item) => ({ ...item, headers: { ...(item.headers || {}) } }));
    if (!connectors.length) return null;

    const lines = [];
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
