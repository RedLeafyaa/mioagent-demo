// v51 (INNOVATION-v47 §2.7): Connector Doctor — static + optional online
// health checks for a user's enabled HTTPS MCP connectors.
//
// Zero dependencies, Node 24 ESM. Secrets (bearer token, OAuth client secret,
// access token, custom header values) are only used to build the outgoing probe
// request; they are never included in the report, issue messages, or logs.
//
// Wiring (for lead):
//   import { diagnoseConnectors } from './connectors/doctor.js';
//   const report = await diagnoseConnectors(connectorStore, ctx, { online: true });
//   // GET /api/mirror/connectors/doctor -> sendJson(res, 200, report)
//
// Raw records (token / oauthClientSecret / tokenUrl / headers) are needed to
// statically verify auth completeness without exposing them through the store's
// public list(). Resolution order:
//   1. opts.rawRecords (array | Map | object keyed by id)
//   2. connectorStore.listRaw(ctx) / listAllRaw(ctx) when present
//   3. the same connectors.json store file the connector store uses
//   4. fall back to the public view only (adds a CONFIG_UNVERIFIED warning)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_TIMEOUT_MS = 30000;
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_MAX_ONLINE = 12;
const MAX_URL_LENGTH = 2000;
const MAX_HEADERS = 10;
const MAX_HEADER_VALUE = 2000;
const HEADER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const AUTH_TYPES = new Set(['none', 'bearer', 'oauth']);
const RAW_FIELDS = ['token', 'oauthClientId', 'oauthClientSecret', 'tokenUrl', 'accessToken', 'accessTokenExpiresAtMs', 'headers'];

function nowIso() { return new Date().toISOString(); }

function resolveStoreFile() {
  // v69 (v68-datap2 consistency): MIRROR_CONNECTOR_DIR wins, then
  // MIRROR_DATA_DIR, then the module-relative .data default — the same order
  // connectors/store.js uses.
  const dataDir = path.resolve(
    process.env.MIRROR_CONNECTOR_DIR
    || process.env.MIRROR_DATA_DIR
    || path.join(__dirname, '..', '.data'),
  );
  return path.join(dataDir, 'connectors.json');
}

function ownerKey(ctx) {
  return `${(ctx && ctx.tenantId) || 'default'}\u0000${(ctx && ctx.userId) || 'default'}`;
}

function normalizeRawList(input) {
  if (!input) return null;
  if (Array.isArray(input)) return input;
  if (input instanceof Map) return Array.from(input.values());
  if (typeof input === 'object') return Object.values(input);
  return null;
}

function readRawRecordsFromFile(ctx, storeFile) {
  try {
    const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.users || typeof raw.users !== 'object') return null;
    const list = raw.users[ownerKey(ctx)];
    return Array.isArray(list) ? list : [];
  } catch {
    return null;
  }
}

async function resolveRawList(connectorStore, ctx, opts) {
  if (opts && opts.rawRecords !== undefined) return normalizeRawList(opts.rawRecords);
  if (connectorStore && typeof connectorStore.listRaw === 'function') {
    try {
      const list = await connectorStore.listRaw(ctx);
      if (Array.isArray(list)) return list;
    } catch { /* fall through to file */ }
  }
  if (connectorStore && typeof connectorStore.listAllRaw === 'function') {
    try {
      const list = await connectorStore.listAllRaw(ctx);
      if (Array.isArray(list)) return list;
    } catch { /* fall through to file */ }
  }
  if (opts && opts.storeFile === false) return null;
  return readRawRecordsFromFile(ctx, (opts && opts.storeFile) || resolveStoreFile());
}

function hasRawFields(record) {
  return Boolean(record) && RAW_FIELDS.some((key) => Object.prototype.hasOwnProperty.call(record, key));
}

function mergeRecords(publicList, rawList) {
  const rawById = new Map();
  for (const item of rawList || []) {
    if (item && typeof item === 'object' && item.id != null) rawById.set(String(item.id), item);
  }
  return publicList.map((pub) => {
    const base = pub && typeof pub === 'object' ? pub : {};
    let raw = null;
    if (base.id != null && rawById.has(String(base.id))) raw = rawById.get(String(base.id));
    if (!raw && hasRawFields(base)) raw = base;
    const merged = { ...base };
    if (raw) {
      for (const key of RAW_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(raw, key)) merged[key] = raw[key];
      }
    }
    merged._doctorRaw = raw;
    return merged;
  });
}

// ---------------------------------------------------------------------------
// Sanitizing helpers
// ---------------------------------------------------------------------------

function sanitizeText(value, limit = 240) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function collectSecrets(record, rawRecord) {
  const out = [];
  for (const source of [record, rawRecord]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of ['token', 'oauthClientSecret', 'accessToken', 'oauthClientId']) {
      const value = source[key];
      if (typeof value === 'string' && value.length >= 4) out.push(value);
    }
    if (source.headers && typeof source.headers === 'object' && !Array.isArray(source.headers)) {
      for (const value of Object.values(source.headers)) {
        if (typeof value === 'string' && value.length >= 4) out.push(value);
      }
    }
  }
  return Array.from(new Set(out)).sort((a, b) => b.length - a.length);
}

function redactSecrets(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const secret of secrets) {
    if (secret && out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Static validation helpers
// ---------------------------------------------------------------------------

function isPrivateHostname(hostnameRaw) {
  const h = String(hostnameRaw || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === 'metadata.google.internal' || h.endsWith('.internal') || h.endsWith('.local')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h === '::1' || h === '::') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
  if (h.startsWith('::ffff:')) return isPrivateHostname(h.slice(7));
  return false;
}

function urlKey(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  try {
    const u = new URL(text);
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol}//${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ''}${pathname}${u.search}`;
  } catch {
    return text;
  }
}

function safeDisplayUrl(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
    }
    return url.toString();
  } catch {
    return null;
  }
}

function validateUrl(raw, { allowPrivate = false } = {}) {
  const issues = [];
  let parsed = null;
  let usable = false;
  if (raw == null || (typeof raw === 'string' && !raw.trim())) {
    issues.push(['error', 'URL_MISSING', '缺少 MCP 服务器网址']);
    return { issues, parsed, usable };
  }
  if (typeof raw !== 'string') {
    issues.push(['error', 'URL_INVALID', 'MCP 服务器网址必须是字符串']);
    return { issues, parsed, usable };
  }
  const text = raw.trim();
  if (raw !== text) issues.push(['warn', 'URL_WHITESPACE', '网址首尾有多余空格']);
  if (text.length > MAX_URL_LENGTH) {
    issues.push(['error', 'URL_TOO_LONG', `网址过长（${text.length} 字，上限 ${MAX_URL_LENGTH}）`]);
    return { issues, parsed, usable };
  }
  try {
    parsed = new URL(text);
  } catch {
    issues.push(['error', 'URL_INVALID', 'MCP 服务器网址格式无效']);
    return { issues, parsed, usable };
  }
  if (parsed.protocol !== 'https:') issues.push(['error', 'URL_NOT_HTTPS', '连接器网址必须使用 https://']);
  if (parsed.username || parsed.password) issues.push(['error', 'URL_HAS_CREDENTIALS', '网址不能包含账号密码']);
  if (!parsed.hostname) issues.push(['error', 'URL_NO_HOST', '网址缺少主机名']);
  if (parsed.hostname) {
    if (isPrivateHostname(parsed.hostname)) {
      if (allowPrivate) {
        issues.push(['warn', 'URL_PRIVATE_HOST', `网址指向内网/回环主机（${parsed.hostname}），已按 allowPrivate 允许探测`]);
      } else {
        issues.push(['error', 'URL_PRIVATE_HOST', `网址指向内网/回环/云元数据主机（${parsed.hostname}），已拒绝探测`]);
      }
    }
  }
  usable = parsed.protocol === 'https:' && Boolean(parsed.hostname) && !parsed.username && !parsed.password
    && (allowPrivate || !isPrivateHostname(parsed.hostname));
  return { issues, parsed, usable };
}

function validateTokenUrl(tokenUrl, allowPrivate) {
  const issues = [];
  if (!tokenUrl.trim()) {
    issues.push(['error', 'OAUTH_TOKEN_URL_MISSING', 'oauth 认证缺少 tokenUrl']);
    return issues;
  }
  if (tokenUrl.length > MAX_URL_LENGTH) {
    issues.push(['error', 'OAUTH_TOKEN_URL_INVALID', 'oauth tokenUrl 过长']);
    return issues;
  }
  let parsed = null;
  try { parsed = new URL(tokenUrl); } catch {
    issues.push(['error', 'OAUTH_TOKEN_URL_INVALID', 'oauth tokenUrl 格式无效']);
    return issues;
  }
  if (parsed.protocol !== 'https:') issues.push(['error', 'OAUTH_TOKEN_URL_NOT_HTTPS', 'oauth tokenUrl 必须使用 https://']);
  if (parsed.username || parsed.password) issues.push(['error', 'OAUTH_TOKEN_URL_INVALID', 'oauth tokenUrl 不能包含账号密码']);
  if (parsed.hostname && isPrivateHostname(parsed.hostname) && !allowPrivate) {
    issues.push(['error', 'OAUTH_TOKEN_URL_PRIVATE_HOST', `oauth tokenUrl 指向内网/回环主机（${parsed.hostname}）`]);
  }
  return issues;
}

function validateHeaders(headers, authType) {
  const issues = [];
  if (headers === undefined || headers === null) return issues;
  if (typeof headers !== 'object' || Array.isArray(headers)) {
    issues.push(['error', 'HEADERS_INVALID', 'headers 必须是键值对象']);
    return issues;
  }
  const entries = Object.entries(headers);
  if (entries.length > MAX_HEADERS) {
    issues.push(['error', 'HEADER_COUNT_EXCEEDED', `headers 数量超过上限（${entries.length} > ${MAX_HEADERS}）`]);
  }
  const seen = new Set();
  for (const [key, value] of entries) {
    const keyLabel = typeof key === 'string' ? key.slice(0, 40) : String(key).slice(0, 40);
    if (typeof key !== 'string' || !HEADER_NAME_RE.test(key)) {
      issues.push(['error', 'HEADER_NAME_INVALID', `header 名称无效：${keyLabel}`]);
    }
    if (typeof key === 'string') {
      const lower = key.toLowerCase();
      if (seen.has(lower)) issues.push(['warn', 'HEADER_DUPLICATE', `header 名称重复（忽略大小写）：${keyLabel}`]);
      seen.add(lower);
      if (lower === 'authorization' && authType !== 'none' && AUTH_TYPES.has(authType)) {
        issues.push(['warn', 'HEADER_AUTHORIZATION_CONFLICT', `自定义 header「${keyLabel}」可能与 ${authType} 认证生成的 Authorization 冲突，建议移除`]);
      }
    }
    if (typeof value !== 'string') {
      issues.push(['error', 'HEADER_VALUE_INVALID', `header ${keyLabel} 的值必须是字符串`]);
    } else if (value.length > MAX_HEADER_VALUE) {
      issues.push(['error', 'HEADER_VALUE_TOO_LONG', `header ${keyLabel} 的值超过 ${MAX_HEADER_VALUE} 字`]);
    } else if (/[\r\n]/.test(value)) {
      issues.push(['error', 'HEADER_VALUE_INVALID', `header ${keyLabel} 的值不能包含换行`]);
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Online probe
// ---------------------------------------------------------------------------

function classifyFetchError(error) {
  const name = error && error.name ? String(error.name) : '';
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  const code = String((error && error.cause && error.cause.code) || (error && error.code) || '');
  const message = String((error && error.cause && error.cause.message) || (error && error.message) || '');
  if (/^(CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|HOSTNAME_MISMATCH)/.test(code) || /certificate|self[- ]signed|tls/i.test(message)) return 'tls';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (code === 'ECONNREFUSED') return 'refused';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'reset';
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') return 'timeout';
  return 'network';
}

async function readLimitedText(response, limit) {
  try {
    if (!response || !response.body || typeof response.body.getReader !== 'function') {
      if (response && typeof response.text === 'function') {
        const text = await response.text();
        return String(text || '').slice(0, limit);
      }
      return '';
    }
    const reader = response.body.getReader();
    let out = '';
    try {
      while (out.length < limit) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value) out += Buffer.from(chunk.value).toString('utf8');
      }
    } finally {
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    return out.slice(0, limit);
  } catch {
    return '';
  }
}

async function probeUrl(url, headers, fetchImpl, { timeoutMs, signal }) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const requestHeaders = {};
  const hasAccept = Object.keys(headers).some((key) => key.toLowerCase() === 'accept');
  if (!hasAccept) requestHeaders.accept = 'application/json, text/event-stream';
  for (const [key, value] of Object.entries(headers)) {
    if (typeof key === 'string' && typeof value === 'string') requestHeaders[key] = value;
  }
  const started = Date.now();
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: requestHeaders,
      redirect: 'manual',
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    const status = Number(response && response.status);
    let bodySnippet = '';
    if (status >= 400) {
      bodySnippet = sanitizeText(await readLimitedText(response, 300), 160);
    } else {
      try { if (response && response.body && typeof response.body.cancel === 'function') await response.body.cancel(); } catch { /* ignore */ }
    }
    return { reachable: true, status, latencyMs, bodySnippet, reason: null, detail: '' };
  } catch (error) {
    return {
      reachable: false,
      status: null,
      latencyMs: Date.now() - started,
      bodySnippet: '',
      reason: timedOut ? 'timeout' : classifyFetchError(error),
      detail: sanitizeText((error && (error.cause && error.cause.message)) || (error && error.message) || error, 160),
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

function raceTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('token request timed out');
      error.name = 'TimeoutError';
      error.code = 'TOKEN_TIMEOUT';
      reject(error);
    }, ms);
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => { if (timer) clearTimeout(timer); }),
    timeout,
  ]);
}

async function buildProbeHeaders(connectorStore, record, raw, timeoutMs) {
  const headers = {};
  const authType = AUTH_TYPES.has(record.authType) ? record.authType : 'none';
  if (raw && raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)) {
    for (const [key, value] of Object.entries(raw.headers)) {
      if (typeof key !== 'string' || !HEADER_NAME_RE.test(key)) continue;
      if (typeof value !== 'string' || /[\r\n]/.test(value) || value.length > MAX_HEADER_VALUE) continue;
      if (key.toLowerCase() === 'authorization' && authType !== 'none') continue;
      headers[key] = value;
    }
  }
  if (!raw || authType === 'none') return { headers, tokenError: null, unauthenticated: authType !== 'none' };

  if (authType === 'bearer') {
    if (typeof raw.token === 'string' && raw.token.trim()) headers.Authorization = `Bearer ${raw.token.trim()}`;
    else return { headers, tokenError: null, unauthenticated: true };
    return { headers, tokenError: null, unauthenticated: false };
  }

  // oauth: reuse the store's refresh logic (client_credentials) when possible,
  // bounded by our own timeout. Tokens are only used for this request.
  if (connectorStore && typeof connectorStore.effectiveHeaders === 'function') {
    try {
      const effective = await raceTimeout(connectorStore.effectiveHeaders(raw), timeoutMs);
      const authorization = effective && typeof effective === 'object'
        ? (effective.Authorization || effective.authorization)
        : null;
      if (typeof authorization === 'string' && authorization) headers.Authorization = authorization;
      else return { headers, tokenError: null, unauthenticated: true };
      return { headers, tokenError: null, unauthenticated: false };
    } catch (error) {
      return { headers, tokenError: sanitizeText((error && error.message) || error, 160), unauthenticated: true };
    }
  }
  if (typeof raw.accessToken === 'string' && raw.accessToken.trim()) {
    headers.Authorization = `Bearer ${raw.accessToken.trim()}`;
    return { headers, tokenError: null, unauthenticated: false };
  }
  return { headers, tokenError: null, unauthenticated: true };
}

const inFlightProbes = new Map();

async function runOnlineProbe(connectorStore, record, parsedUrl, id, opts, timeoutMs, owner) {
  const key = `${owner}\u0000${id}\u0000${parsedUrl.href}`;
  const existing = inFlightProbes.get(key);
  if (existing) return existing;
  const task = (async () => {
    const built = await buildProbeHeaders(connectorStore, record, record._doctorRaw, timeoutMs);
    const fetchImpl = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      return { skipped: 'no-fetch', tokenError: built.tokenError, unauthenticated: built.unauthenticated };
    }
    const probe = await probeUrl(parsedUrl.href, built.headers, fetchImpl, { timeoutMs, signal: opts.signal });
    return { probe, tokenError: built.tokenError, unauthenticated: built.unauthenticated };
  })();
  inFlightProbes.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlightProbes.get(key) === task) inFlightProbes.delete(key);
  }
}

// ---------------------------------------------------------------------------
// One connector
// ---------------------------------------------------------------------------

function applyOnlineIssues(add, outcome, timeoutMs) {
  if (outcome.tokenError) {
    add('error', 'OAUTH_TOKEN_FAILED', `OAuth 换取 token 失败：${outcome.tokenError}`);
  }
  if (outcome.unauthenticated) {
    add('info', 'ONLINE_UNAUTHENTICATED', '在线探测未携带认证凭据（凭据缺失或无法读取），结果仅代表端点可达性');
  }
  const probe = outcome.probe;
  if (!probe) return;
  if (!probe.reachable) {
    const detail = probe.detail ? `：${probe.detail}` : '';
    switch (probe.reason) {
      case 'timeout':
        add('error', 'ONLINE_TIMEOUT', `在线探测超时（${timeoutMs}ms）`);
        break;
      case 'tls':
        add('error', 'ONLINE_TLS_ERROR', `TLS 证书或握手错误${detail}`);
        break;
      case 'dns':
        add('error', 'ONLINE_DNS_FAILED', `域名无法解析${detail}`);
        break;
      case 'refused':
        add('error', 'ONLINE_CONNECTION_REFUSED', `连接被拒绝${detail}`);
        break;
      default:
        add('error', 'ONLINE_UNREACHABLE', `无法连接${detail}`);
    }
    return;
  }
  const { status, latencyMs } = probe;
  const suffix = probe.bodySnippet ? `（响应摘要：${probe.bodySnippet}）` : '';
  if (status >= 200 && status < 300) add('info', 'ONLINE_OK', `可达（HTTP ${status}，${latencyMs}ms）`);
  else if (status >= 300 && status < 400) add('warn', 'HTTP_REDIRECT', `返回 HTTP ${status} 重定向，未跟随（避免跳转到内网）`);
  else if (status === 401 || status === 403) add('error', 'HTTP_AUTH_FAILED', `认证被拒绝（HTTP ${status}）${suffix}`);
  else if (status === 405 || status === 406 || status === 415) add('info', 'HTTP_GET_NOT_ALLOWED', `端点可达（HTTP ${status}）；GET 探测不被该 MCP 端点接受，属常见情况`);
  else if (status === 404) add('warn', 'HTTP_NOT_FOUND', `端点返回 HTTP 404，请确认网址路径${suffix}`);
  else if (status >= 400 && status < 500) add('warn', 'HTTP_CLIENT_ERROR', `端点返回 HTTP ${status}${suffix}`);
  else if (status >= 500) add('error', 'HTTP_SERVER_ERROR', `端点返回 HTTP ${status}${suffix}`);
  else add('warn', 'HTTP_UNEXPECTED_STATUS', `端点返回 HTTP ${status}`);
}

async function diagnoseOne(connectorStore, record, state, opts) {
  const raw = record._doctorRaw || null;
  const rawAvailable = Boolean(raw);
  const secrets = collectSecrets(record, raw);
  const issues = [];
  const seen = new Set();
  const add = (level, code, message) => {
    const clean = sanitizeText(redactSecrets(message, secrets), 280);
    const key = `${level}\u0000${code}\u0000${clean}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ level, code, message: clean });
  };

  const id = record.id == null ? '' : String(record.id);
  const name = typeof record.name === 'string' ? record.name : '';
  const authType = typeof record.authType === 'string' && record.authType ? record.authType : 'none';
  const allowPrivate = opts.allowPrivate === true;
  const online = opts.online !== false;
  const timeoutMs = state.timeoutMs;

  // --- name / id -----------------------------------------------------------
  if (!name.trim()) add('warn', 'NAME_MISSING', '连接器缺少名称，页面与日志中难以辨认');
  if (name.length > 60) add('warn', 'NAME_TOO_LONG', `名称超过 60 字（${name.length} 字）`);
  if (!id.trim()) add('warn', 'ID_MISSING', '连接器缺少 id');
  if (id) {
    const count = state.idCounts.get(id) || 0;
    if (count > 1) add('error', 'DUPLICATE_ID', `连接器 id 重复（共 ${count} 个），配置可能损坏`);
  }
  if (name.trim()) {
    const nameCount = state.nameCounts.get(name.trim().toLowerCase()) || 0;
    if (nameCount > 1) add('info', 'NAME_DUPLICATE', `存在 ${nameCount} 个同名连接器，建议改名以便区分`);
  }

  // --- URL -----------------------------------------------------------------
  const urlResult = validateUrl(record.url, { allowPrivate });
  for (const [level, code, message] of urlResult.issues) add(level, code, message);
  const key = urlKey(record.url);
  if (key) {
    const enabledCount = state.enabledUrlCounts.get(key) || 0;
    const allCount = state.allUrlCounts.get(key) || 0;
    if (enabledCount > 1) add('error', 'DUPLICATE_URL', `与其他已启用连接器使用相同网址（共 ${enabledCount} 个）`);
    else if (allCount > 1) add('info', 'URL_DUPLICATES_DISABLED', '与已停用的连接器网址重复（不会同时生效）');
  }

  // --- auth ----------------------------------------------------------------
  if (!AUTH_TYPES.has(authType)) {
    add('error', 'AUTH_TYPE_UNKNOWN', `未知的认证方式：${String(authType).slice(0, 40)}`);
  } else if (authType === 'bearer') {
    const tokenPresent = rawAvailable
      ? typeof raw.token === 'string' && raw.token.trim().length > 0
      : record.hasToken === true;
    if (!tokenPresent) add('error', 'AUTH_TOKEN_MISSING', 'bearer 认证缺少 token');
    else if (rawAvailable && typeof raw.token === 'string' && raw.token.length > 4000) add('warn', 'AUTH_TOKEN_TOO_LONG', 'bearer token 超过 4000 字，可能被截断');
  } else if (authType === 'oauth') {
    if (rawAvailable) {
      const clientId = typeof raw.oauthClientId === 'string' ? raw.oauthClientId.trim() : '';
      const clientSecret = typeof raw.oauthClientSecret === 'string' ? raw.oauthClientSecret.trim() : '';
      const tokenUrl = typeof raw.tokenUrl === 'string' ? raw.tokenUrl.trim() : '';
      if (!clientId) add('error', 'OAUTH_CLIENT_ID_MISSING', 'oauth 认证缺少 oauthClientId');
      if (!clientSecret) add('error', 'OAUTH_CLIENT_SECRET_MISSING', 'oauth 认证缺少 oauthClientSecret');
      for (const [level, code, message] of validateTokenUrl(tokenUrl, allowPrivate)) add(level, code, message);
      const expiresAt = Number(raw.accessTokenExpiresAtMs || 0);
      if (!raw.accessToken) add('info', 'OAUTH_TOKEN_NOT_FETCHED', '尚未缓存 access token，首次使用时会自动换取');
      else if (expiresAt && expiresAt - Date.now() < 60_000) add('info', 'OAUTH_TOKEN_EXPIRING', 'OAuth access token 即将过期或已过期，使用时会自动刷新');
    } else if (record.hasOAuth !== true) {
      add('error', 'OAUTH_CLIENT_ID_MISSING', 'oauth 认证缺少 oauthClientId');
    }
  }

  // --- headers -------------------------------------------------------------
  if (rawAvailable) {
    for (const [level, code, message] of validateHeaders(raw.headers, authType)) add(level, code, message);
  }
  if (!rawAvailable) {
    add('warn', 'CONFIG_UNVERIFIED', '未能读取连接器原始配置，认证凭据与 headers 仅按公开摘要检查');
  }

  // --- online --------------------------------------------------------------
  const onlineInfo = { checked: false, reachable: null, status: null, latencyMs: null, skipped: null };
  if (!online) {
    onlineInfo.skipped = 'disabled';
  } else if (!urlResult.usable) {
    onlineInfo.skipped = 'invalid-url';
  } else {
    if (state.slots <= 0) {
      onlineInfo.skipped = 'limit';
      add('info', 'ONLINE_SKIPPED', `超出单次在线探测上限（${state.maxOnline} 个），未探测；可稍后重试`);
    } else if (Date.now() > state.deadline) {
      onlineInfo.skipped = 'deadline';
      add('info', 'ONLINE_SKIPPED', '超出单次体检总时限，未探测；可稍后重试');
    } else {
      state.slots -= 1;
      try {
        const outcome = await runOnlineProbe(connectorStore, record, urlResult.parsed, id || record.url, opts, timeoutMs, state.ownerKey);
        if (outcome.skipped === 'no-fetch') {
          onlineInfo.skipped = 'no-fetch';
          add('warn', 'ONLINE_UNAVAILABLE', '当前环境不支持 fetch，已跳过在线探测');
        } else {
          onlineInfo.checked = true;
          if (outcome.probe) {
            onlineInfo.reachable = outcome.probe.reachable === true;
            onlineInfo.status = outcome.probe.status;
            onlineInfo.latencyMs = outcome.probe.latencyMs;
          }
          applyOnlineIssues(add, outcome, timeoutMs);
        }
      } catch (error) {
        onlineInfo.checked = true;
        onlineInfo.reachable = false;
        add('error', 'ONLINE_PROBE_FAILED', `在线探测异常：${sanitizeText((error && error.message) || error, 160)}`);
      }
    }
  }

  const ok = !issues.some((issue) => issue.level === 'error');
  return {
    id,
    name,
    ok,
    issues,
    checkedAt: nowIso(),
    url: safeDisplayUrl(record.url),
    authType,
    latencyMs: onlineInfo.latencyMs,
    online: onlineInfo,
  };
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  const n = Math.max(1, Math.min(limit, items.length));
  let next = 0;
  const runners = Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        const record = items[index] || {};
        results[index] = {
          id: record.id == null ? '' : String(record.id),
          name: typeof record.name === 'string' ? record.name : '',
          ok: false,
          issues: [{ level: 'error', code: 'DOCTOR_FAILED', message: sanitizeText(`体检执行失败：${(error && error.message) || error}`, 200) }],
          checkedAt: nowIso(),
          url: safeDisplayUrl(record.url),
          authType: typeof record.authType === 'string' ? record.authType : 'none',
          latencyMs: null,
          online: { checked: false, reachable: null, status: null, latencyMs: null, skipped: 'error' },
        };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class ConnectorDoctor {
  constructor(connectorStore, opts = {}) {
    this.connectorStore = connectorStore;
    this.opts = opts || {};
  }

  async diagnose(ctx, opts = {}) {
    return diagnoseConnectors(this.connectorStore, ctx, { ...this.opts, ...opts });
  }
}

export async function diagnoseConnectors(connectorStore, ctx = {}, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const online = options.online !== false;
  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 100, MAX_TIMEOUT_MS);
  const concurrency = clampInt(options.concurrency, DEFAULT_CONCURRENCY, 1, 12);
  const maxOnline = clampInt(options.maxOnline, DEFAULT_MAX_ONLINE, 0, 50);
  const totalTimeoutMs = clampInt(options.totalTimeoutMs, Math.max(timeoutMs * 2, 1000), 100, 120000);

  let publicList = [];
  if (connectorStore && typeof connectorStore.list === 'function') {
    const listed = await connectorStore.list(ctx);
    if (Array.isArray(listed)) publicList = listed;
  } else if (Array.isArray(connectorStore)) {
    // Convenience for tests / callers that already hold records.
    publicList = connectorStore;
  }
  const all = mergeRecords(publicList, await resolveRawList(connectorStore, ctx, options));

  const isEnabledHttps = (record) => record
    && record.enabled !== false
    && (!record.kind || record.kind === 'https');
  const enabled = all.filter(isEnabledHttps);

  const idCounts = new Map();
  const nameCounts = new Map();
  const allUrlCounts = new Map();
  const enabledUrlCounts = new Map();
  for (const record of all) {
    if (!record) continue;
    if (record.id != null) {
      const id = String(record.id);
      idCounts.set(id, (idCounts.get(id) || 0) + 1);
    }
    if (typeof record.name === 'string' && record.name.trim()) {
      const name = record.name.trim().toLowerCase();
      nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    }
    const key = urlKey(record.url);
    if (key) {
      allUrlCounts.set(key, (allUrlCounts.get(key) || 0) + 1);
      if (isEnabledHttps(record)) enabledUrlCounts.set(key, (enabledUrlCounts.get(key) || 0) + 1);
    }
  }

  const state = {
    ownerKey: ownerKey(ctx),
    timeoutMs,
    maxOnline,
    slots: online ? maxOnline : 0,
    deadline: Date.now() + totalTimeoutMs,
    idCounts,
    nameCounts,
    allUrlCounts,
    enabledUrlCounts,
  };

  const results = await mapLimit(enabled, concurrency, (record) => diagnoseOne(connectorStore, record, state, options));

  const healthy = results.filter((item) => item.ok).length;
  const checkedOnline = results.filter((item) => item.online && item.online.checked).length;
  const reachableOnline = results.filter((item) => item.online && item.online.reachable === true).length;
  const skippedOnline = results.filter((item) => item.online && item.online.checked === false && item.online.skipped && item.online.skipped !== 'disabled').length;
  const summary = {
    total: results.length,
    healthy,
    unhealthy: results.length - healthy,
    errors: results.reduce((n, item) => n + item.issues.filter((issue) => issue.level === 'error').length, 0),
    warnings: results.reduce((n, item) => n + item.issues.filter((issue) => issue.level === 'warn').length, 0),
    infos: results.reduce((n, item) => n + item.issues.filter((issue) => issue.level === 'info').length, 0),
    skipped: all.length - results.length,
    online: {
      enabled: online,
      checked: checkedOnline,
      reachable: reachableOnline,
      failed: checkedOnline - reachableOnline,
      skipped: skippedOnline,
    },
    checkedAt: nowIso(),
  };

  return {
    ok: true,
    healthy: summary.unhealthy === 0,
    checkedAt: summary.checkedAt,
    online,
    timeoutMs,
    results,
    summary,
  };
}

export default ConnectorDoctor;
