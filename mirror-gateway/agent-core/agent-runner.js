/**
 * agent-core/agent-runner.js
 *
 * Spawn DSH headless as the "brain" for the mirror gateway and stream its
 * `--json` NDJSON events back through onEvent(). Zero third-party dependencies.
 *
 * Isolation model:
 *   - env: forced DSH_HOME / npm_config_cache / DSH_TELEMETRY_MODE + key/baseURL
 *          loaded from dsh-standalone/config/model.env (never printed)
 *   - cwd: one workspace directory per (tenantId, userId, conversationId); created on disk
 *   - session: DSH `--session-id` is only passed when the given id is known to
 *              exist (persisted under $DSH_HOME/sessions). Otherwise a fresh
 *              `session-<uuid>` is created and returned to the caller, who must
 *              pass it back on the next turn to resume memory.
 *   - timeout / AbortSignal: kills the child and resolves ok:false.
 */

import { spawn, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants as fsConstants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as mirrorConfig } from '../config.js';
import { resolveDshBin } from '../dsh-runtime.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// v68-portable: every path comes from config.js (MIRROR_ROOT + MIRROR_* env),
// never from a hard-coded repo/home absolute path. The defaults derive from
// this module's location, so the kernel can be copied/mounted anywhere.
// v44-back: MIRROR_DSH_BIN lets tests point at a fake DSH binary without
// touching the real runtime.
// v72-dshupgrade: the DSH binary is resolved at spawn time (MIRROR_DSH_BIN ->
// runtime pointer -> legacy .dsh-runtime), so an upgrade applied while the
// gateway is running is picked up by the next task without a restart.
const DSH_HOME = mirrorConfig.dshHome;
const NPM_CACHE = mirrorConfig.NPM_CACHE;
const MODEL_ENV = mirrorConfig.modelEnv;
const WORKSPACES_ROOT = mirrorConfig.workspacesRoot;

/** Absolute `.agent-workspaces` root shared by uploads/artifacts/knowledge. */
export function getWorkspacesRoot() {
  return WORKSPACES_ROOT;
}
const SESSIONS_ROOT = path.join(DSH_HOME, 'sessions');
const PROJ_CACHE_SESSIONS = path.join(DSH_HOME, 'storages/session_projcache/sessions');
// The checked-in YAML is a TEMPLATE: node + MCP server paths are rendered per
// run from config (see renderMcpBrowserPatch / writeDefaultMcpPatch below).
const DEFAULT_PATCH_TEMPLATE = path.join(__dirname, 'mcp-browser.patch.yml');
const NODE_BIN_TOKEN = '@@MIRROR_NODE_BIN@@';
const MCP_SERVER_TOKEN = '@@MIRROR_MCP_BROWSER_SERVER@@';
// v99-coedit: MCP docs patch template. Independent of the browser patch /
// connector switch; rendered with the same per-run literal MUSE_* env values.
const DOCS_PATCH_TEMPLATE = path.join(__dirname, 'mcp-docs.patch.yml');
const MCP_DOCS_SERVER_TOKEN = '@@MIRROR_MCP_DOCS_SERVER@@';
const MCP_DOCS_ENV = 'MIRROR_DOCS_MCP';
// v79: the one-layer subagent policy is always applied, independently of the
// MCP browser patch (see renderSubagentPolicyPatch / writeSubagentPolicyPatch).
const SUBAGENT_POLICY_TEMPLATE = path.join(__dirname, 'subagent-policy.patch.yml');
const SUBAGENT_GUARD_TOKEN = '@@MIRROR_SUBAGENT_GUARD@@';
const SUBAGENT_GUARD_FILE = path.join(__dirname, 'subagent-guard.js');
// v103-subagent-trace: always-on observer plugin that mirrors subagent
// Session events to stdout as JSON lines. MIRROR_SUBAGENT_TRACE=off removes
// only this insert row; the depth guard keeps applying.
const SUBAGENT_TRACE_TOKEN = '@@MIRROR_SUBAGENT_TRACE@@';
const SUBAGENT_TRACE_FILE = path.join(__dirname, 'subagent-trace.js');
const SUBAGENT_TRACE_ENV = 'MIRROR_SUBAGENT_TRACE';
const SUBAGENT_TRACE_ROW_ID = 'muse-subagent-trace';
// v109-stream: always-on live assistant-stream bridge plugin. It mirrors the
// root Agent's provider chunks to stdout as NDJSON because headless `--json`
// only projects committed messages (and disables streamReasoning()).
// MIRROR_STREAM_BRIDGE=off opts out; the run still works, just without deltas.
const STREAM_BRIDGE_FILE = path.join(__dirname, 'assistant-stream-bridge.js');
const STREAM_BRIDGE_ROW_ID = 'muse-assistant-stream';
const STREAM_BRIDGE_ENV = 'MIRROR_STREAM_BRIDGE';
// v101-fs-policy: enable DSH's built-in fs-observation-policy in an always-on
// patch layer (dsh-base ships the row disabled: true). Built-in write/edit/
// apply_patch then require a prior read and reject a stale version with
// FS_STALE_VERSION instead of silently overwriting a user's saved edit.
const FS_OBSERVATION_TEMPLATE = path.join(__dirname, 'fs-observation.patch.yml');
const FS_OBSERVATION_ENV = 'MIRROR_FS_OBSERVATION';
const FS_OBSERVATION_ROW_ID = 'fs-observation-policy';
const FS_OBSERVATION_PLUGIN = '@deepseek-ai/dsh-fs-observation-policy';
// v4.2-compact: mark DSH runs that only produce a context checkpoint.
const COMPACT_RUN_ENV = 'MUSE_COMPACT_RUN';
// v3.5: temporary per-run model patch files live inside the isolated DSH home
// (never in the web tree); fall back to the OS temp dir if that is unwritable.
const DSH_TMP_DIR = path.join(DSH_HOME, 'tmp');
// v58-delivery: per-run delivery-only state file. Its path is passed to the
// DSH child (and from there, via scrubbed parent env, to the MCP browser
// child) as MUSE_DELIVERY_STATE_FILE. The MCP server refuses browser_* calls
// once the file reports finalizing / its soft deadline has passed.
const DELIVERY_STATE_DIR = path.join(DSH_TMP_DIR, 'delivery');

// v82-gateway-auth: the MCP child talks to the gateway over a filesystem Unix
// socket with a per-task HMAC capability token. The token is bound to
// (tenantId, userId, conversationId, taskId); v93 (P2-7) gives it a long
// wall-clock TTL (decoupled from the pausable hard timeout), so even if the
// agent reads its own token from env it can only reach its own
// conversation/task on the MCP socket. Format:
//   base64url(JSON{v,tenantId,userId,conversationId,taskId,exp}) + '.' +
//   base64url(HMAC-SHA256(secret, payload))[:32]
// The secret is MIRROR_TOKEN_SECRET (shared with auth.js in the gateway
// process); when unset a process-local random secret is used so issue+verify
// still agree inside one gateway process.
const MCP_SOCKET_ENV = 'MUSE_MCP_SOCKET';
const MCP_TOKEN_ENV = 'MUSE_MCP_TOKEN';
// Inside the bwrap sandbox the gateway socket is mounted here (same filesystem
// path is not visible: the project root's .tmp is hidden).
const MCP_SANDBOX_SOCKET = '/tmp/mcp-gateway.sock';
const MCP_TOKEN_SECRET_ENV = 'MIRROR_TOKEN_SECRET';
const MCP_TOKEN_SIG_CHARS = 32;
const MCP_TOKEN_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MCP_TOKEN_CONV_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
let mcpFallbackSecret = null;

// v83-h1fix: the MCP child env is rendered as YAML literals per run instead of
// being evaluated with `!!js` inside the DSH process. These are the only
// variables the MCP browser server needs; they live in the per-run patch file
// (mode 0600, inside the DSH tmp dir) and never in the DSH process env.
const MCP_ENV_TEMPLATE_KEYS = [
  'MUSE_BROWSER_SESSION_ID',
  'MUSE_BROWSER_SESSION_TOKEN',
  'MUSE_USER_ID',
  'MUSE_TENANT_ID',
  'MUSE_CONVERSATION_ID',
  'MUSE_TASK_ID',
  'MUSE_MCP_TOKEN',
  'MUSE_MCP_SOCKET',
  'MUSE_DELIVERY_STATE_FILE',
  'MUSE_SOFT_DEADLINE_AT',
  'MUSE_HARD_DEADLINE_AT',
];
const MCP_ENV_TOKEN_PREFIX = '@@MCP_ENV_';
const MCP_ENV_TOKEN_SUFFIX = '@@';

// v83-h1fix: keep the real model API key out of the DSH process environment by
// pointing the DSH model transport at a tiny gateway-owned loopback proxy that
// injects the upstream Authorization header. DSH receives only a random
// per-run placeholder as DEEPSEEK_API_KEY.
// v93 (P2-5): per-run defaults; overridable via env for tests/operators.
const MODEL_PROXY_MAX_REQUESTS = 200;
const MODEL_PROXY_MAX_REQUEST_BYTES = 160 * 1024 * 1024;
const MODEL_PROXY_IDLE_TIMEOUT_MS = 300_000;
const MODEL_PROXY_ALLOWED_METHODS = new Set(['GET', 'POST', 'DELETE', 'HEAD']);
// v87-netns: the DSH sandbox runs in its own network namespace (--unshare-net),
// so the gateway model proxy is exposed over a host Unix socket (bind-mounted
// at /tmp/model-proxy.sock) and a tiny in-sandbox Node relay bridges the
// loopback TCP baseURL DSH expects to that socket. The old TCP listener is
// kept for non-netns / explicit fallback runs (MIRROR_MODEL_PROXY_TCP=1).
const MODEL_PROXY_SOCKET_PREFIX = 'model-proxy-';
const MODEL_PROXY_SANDBOX_SOCKET = '/tmp/model-proxy.sock';
const MODEL_RELAY_SANDBOX_SCRIPT = '/tmp/model-relay.mjs';
const MODEL_RELAY_SCRIPT = path.join(__dirname, 'model-relay.mjs');
const MODEL_RELAY_DEFAULT_PORT = 18080;
const MODEL_RELAY_FAIL_EXIT = 86;
const MODEL_RELAY_FAIL_MARKER = 'DSH_MODEL_PROXY_UNAVAILABLE';
const DSH_UNSHARE_NET_ENV = 'MIRROR_DSH_UNSHARE_NET';
const MODEL_PROXY_TCP_ENV = 'MIRROR_MODEL_PROXY_TCP';
const MODEL_RELAY_PORT_ENV = 'MIRROR_MODEL_RELAY_PORT';

function mcpTokenSecret() {
  const fromEnv = process.env[MCP_TOKEN_SECRET_ENV];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return Buffer.from(fromEnv, 'utf8');
  if (!mcpFallbackSecret) mcpFallbackSecret = crypto.randomBytes(32);
  return mcpFallbackSecret;
}

function mcpTokenSign(body) {
  return crypto.createHmac('sha256', mcpTokenSecret()).update(body).digest('base64url').slice(0, MCP_TOKEN_SIG_CHARS);
}

function envPositiveInt(name, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(Math.floor(n), max);
}

const MCP_TOKEN_PAUSE_ALLOWANCE_ENV = 'MIRROR_MCP_TOKEN_PAUSE_ALLOWANCE_MS';
const MCP_TOKEN_PAUSE_ALLOWANCE_DEFAULT_MS = 24 * 60 * 60 * 1000;
const MCP_TOKEN_BASE_MARGIN_MS = 120_000;

/**
 * v93 (P2-7): the hard task timeout is suspended while paused (SIGSTOP), but
 * the MCP token's wall-clock `exp` cannot follow pause/resume without a
 * renewal endpoint. Decouple the token TTL from the short task timeout: give
 * it a long wall-clock lifetime (default 24h, env override) so a long pause
 * does not expire every MCP tool call. The token stays bound to
 * (tenant,user,conversation,task) and is only injected into this run.
 */
export function mcpTokenTtlMs(timeoutMs) {
  const base = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.floor(Number(timeoutMs))
    : 0;
  const allowance = envPositiveInt(
    MCP_TOKEN_PAUSE_ALLOWANCE_ENV,
    MCP_TOKEN_PAUSE_ALLOWANCE_DEFAULT_MS,
    60_000,
    30 * 24 * 60 * 60 * 1000,
  );
  return Math.max(base + MCP_TOKEN_BASE_MARGIN_MS, allowance);
}

/**
 * Issue a scoped MCP gateway capability token. Exported for tests and server.js.
 * @param {{tenantId?:string,userId?:string,conversationId:string,taskId?:string,ttlMs?:number,nowMs?:number}} options
 */
export function issueMcpToken({
  tenantId = 'default',
  userId = 'default',
  conversationId,
  taskId = '',
  ttlMs = 600_000,
  nowMs = Date.now(),
} = {}) {
  if (typeof conversationId !== 'string' || !conversationId) {
    throw new Error('issueMcpToken requires conversationId');
  }
  const ttl = Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : 0;
  const exp = Math.floor((Number(nowMs) + ttl) / 1000);
  const payload = {
    v: 1,
    tenantId: String(tenantId),
    userId: String(userId),
    conversationId: String(conversationId),
    taskId: typeof taskId === 'string' ? taskId : '',
    exp,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return { token: `${body}.${mcpTokenSign(body)}`, payload };
}

/** Verify an MCP gateway token. Never throws. */
export function verifyMcpToken(token, { nowMs = Date.now() } = {}) {
  const invalid = (message = 'MCP 令牌无效') => ({ ok: false, code: 'MCP_TOKEN_INVALID', message });
  try {
    if (typeof token !== 'string' || !token.trim() || token.length > 4096) {
      return { ok: false, code: 'MCP_TOKEN_REQUIRED', message: '缺少 MCP 令牌' };
    }
    const parts = token.trim().split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return invalid('MCP 令牌格式错误');
    const [body, signature] = parts;
    const expected = mcpTokenSign(body);
    if (signature.length !== expected.length) return invalid('MCP 令牌签名无效');
    const a = Buffer.from(signature, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return invalid('MCP 令牌签名无效');
    let payload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return invalid('MCP 令牌载荷无法解析');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.v !== 1) {
      return invalid('MCP 令牌载荷不完整');
    }
    if (
      typeof payload.tenantId !== 'string' || !MCP_TOKEN_ID_RE.test(payload.tenantId) ||
      typeof payload.userId !== 'string' || !MCP_TOKEN_ID_RE.test(payload.userId) ||
      typeof payload.conversationId !== 'string' || !MCP_TOKEN_CONV_RE.test(payload.conversationId) ||
      typeof payload.taskId !== 'string' || payload.taskId.length > 200 ||
      typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)
    ) {
      return invalid('MCP 令牌载荷字段非法');
    }
    if (nowMs >= payload.exp * 1000) {
      return { ok: false, code: 'MCP_TOKEN_EXPIRED', message: 'MCP 令牌已过期' };
    }
    return { ok: true, payload };
  } catch {
    return invalid();
  }
}

function parseEnvFlag(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const raw = String(value).trim().toLowerCase();
  if (['0', 'false', 'off', 'no', 'disabled'].includes(raw)) return false;
  if (['1', 'true', 'on', 'yes', 'enabled'].includes(raw)) return true;
  return fallback;
}

/** Port the in-sandbox relay listens on (each sandbox has its own netns). */
function modelRelayPort() {
  const raw = process.env[MODEL_RELAY_PORT_ENV];
  if (raw === undefined || raw === null || String(raw).trim() === '') return MODEL_RELAY_DEFAULT_PORT;
  const n = Number(raw);
  // An out-of-range/invalid port is passed through so the relay fails closed
  // with DSH_MODEL_PROXY_UNAVAILABLE instead of silently using another port.
  return Number.isInteger(n) ? n : MODEL_RELAY_DEFAULT_PORT;
}

function modelRelayBaseURL() {
  return `http://127.0.0.1:${modelRelayPort()}/v1`;
}

/** Per-run short Unix socket path under <ROOT>/.tmp (mode 0600, <108 bytes). */
function modelProxySocketPath() {
  const runId = `${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  let candidate = path.join(mirrorConfig.root, '.tmp', `${MODEL_PROXY_SOCKET_PREFIX}${runId}.sock`);
  if (Buffer.byteLength(candidate, 'utf8') > 100) {
    candidate = path.join(os.tmpdir(), `mirror-model-${process.pid}-${crypto.randomBytes(6).toString('hex')}.sock`);
  }
  return candidate;
}

/**
 * v83-h1fix: gateway-owned loopback model proxy. DSH's model transport points
 * at this listener instead of the real upstream; only requests carrying the
 * per-run placeholder credential are accepted, only the DeepSeek Messages /
 * Files API paths under /v1 are forwarded, and the real provider key is
 * injected here. The real key therefore never appears in the DSH (or sandbox)
 * process environment.
 *
 * Residual risk (documented in SECURITY-FIX-H1.md): the agent's bash shares
 * the host network and can read the placeholder from its own /proc environ,
 * so it can still spend model tokens through the proxy, but it cannot obtain
 * the provider key. Exfiltration of arbitrary URLs is blocked by the path
 * allowlist.
 */
export function startModelProxy({ apiKey, upstreamBaseURL, socketPath = '', tcp = true, forceTcp = false } = {}) {
  return new Promise((resolve, reject) => {
    // v93 (P2-5): per-run request quota + single-request size/duration limits.
    const proxyLimits = {
      maxRequests: envPositiveInt('MIRROR_MODEL_PROXY_MAX_REQUESTS', MODEL_PROXY_MAX_REQUESTS, 1, 100_000),
      maxRequestBytes: envPositiveInt('MIRROR_MODEL_PROXY_MAX_REQUEST_BYTES', MODEL_PROXY_MAX_REQUEST_BYTES, 64, 512 * 1024 * 1024),
      idleTimeoutMs: envPositiveInt('MIRROR_MODEL_PROXY_IDLE_TIMEOUT_MS', MODEL_PROXY_IDLE_TIMEOUT_MS, 50, 3_600_000),
    };
    let requestCount = 0;
    let upstream;
    try {
      upstream = new URL(upstreamBaseURL);
      if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username ||
          upstream.password || upstream.search || upstream.hash) {
        throw new Error('invalid upstream');
      }
    } catch {
      reject(new Error('MODEL_PROXY_INVALID_UPSTREAM'));
      return;
    }
    const upstreamPath = upstream.pathname.replace(/\/+$/, '');
    const upstreamRootPath = upstreamPath.endsWith('/v1') ? upstreamPath : `${upstreamPath}/v1`;
    const transport = upstream.protocol === 'https:' ? https : http;
    const placeholder = `dsh-local-${crypto.randomBytes(24).toString('hex')}`;
    const servers = [];
    const makeServer = () => {
      const server = http.createServer((req, res) => {
      const sendJson = (status, error) => {
        try {
          if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error }));
        } catch { /* ignore */ }
      };
      const rejectRequest = (status, error) => {
        try { req.resume(); } catch { /* ignore */ }
        sendJson(status, error);
      };
      // DSH's api-key provider sends the key as `x-api-key` (Messages style);
      // accept the placeholder there or as a Bearer Authorization header.
      const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
      const provided = String(req.headers['x-api-key'] || '') || (bearer ? bearer[1].trim() : '');
      if (provided !== placeholder) {
        rejectRequest(401, 'MODEL_PROXY_UNAUTHORIZED');
        return;
      }
      if (!MODEL_PROXY_ALLOWED_METHODS.has(String(req.method || '').toUpperCase())) {
        rejectRequest(405, 'MODEL_PROXY_METHOD_NOT_ALLOWED');
        return;
      }
      let parsed;
      try {
        parsed = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        rejectRequest(400, 'MODEL_PROXY_BAD_URL');
        return;
      }
      const pathname = parsed.pathname;
      const allowedPath = pathname === '/v1/messages'
        || pathname === '/v1/files'
        || /^\/v1\/files\/[A-Za-z0-9._~%-]+$/.test(pathname);
      if (!allowedPath || pathname.includes('..') || /%2e|%2f|%5c/i.test(pathname)) {
        rejectRequest(403, 'MODEL_PROXY_PATH_NOT_ALLOWED');
        return;
      }
      const declaredLength = Number(req.headers['content-length'] || 0);
      if (Number.isFinite(declaredLength) && declaredLength > proxyLimits.maxRequestBytes) {
        rejectRequest(413, 'MODEL_PROXY_REQUEST_TOO_LARGE');
        return;
      }
      // v93 (P2-5): count every authenticated, allowlisted request forwarded
      // for this run; exceeding the per-task quota fails closed with 429.
      requestCount += 1;
      if (requestCount > proxyLimits.maxRequests) {
        rejectRequest(429, 'MODEL_PROXY_QUOTA_EXCEEDED');
        return;
      }
      const targetPath = `${upstreamRootPath}${pathname.slice(3)}${parsed.search || ''}`;
      const headers = {};
      for (const [name, value] of Object.entries(req.headers)) {
        const lower = name.toLowerCase();
        if (['host', 'authorization', 'x-api-key', 'cookie', 'connection', 'keep-alive',
          'proxy-authorization', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'].includes(lower)) {
          continue;
        }
        if (value !== undefined) headers[name] = value;
      }
      headers.host = upstream.host;
      // Inject the real provider credential (both wire styles carry the same key).
      headers['x-api-key'] = apiKey;
      headers.authorization = `Bearer ${apiKey}`;
      let upstreamReq;
      try {
        upstreamReq = transport.request({
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
          method: req.method,
          path: targetPath,
          headers,
        }, (upstreamRes) => {
          const responseHeaders = {};
          for (const [name, value] of Object.entries(upstreamRes.headers)) {
            const lower = name.toLowerCase();
            if (['connection', 'keep-alive', 'proxy-authenticate', 'transfer-encoding', 'upgrade'].includes(lower)) continue;
            if (value !== undefined) responseHeaders[name] = value;
          }
          try {
            res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
          } catch {
            upstreamRes.destroy();
            return;
          }
          upstreamRes.pipe(res);
          upstreamRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
        });
      } catch {
        rejectRequest(502, 'MODEL_PROXY_UPSTREAM_FAILED');
        return;
      }
      let received = 0;
      let rejected = false;
      req.on('data', (chunk) => {
        received += chunk.length;
        if (received > proxyLimits.maxRequestBytes && !rejected) {
          rejected = true;
          try { upstreamReq.destroy(); } catch { /* ignore */ }
          if (!res.headersSent) sendJson(413, 'MODEL_PROXY_REQUEST_TOO_LARGE');
          else { try { res.destroy(); } catch { /* ignore */ } }
          try { req.destroy(); } catch { /* ignore */ }
        }
      });
      // v105: request.setTimeout() starts from socket creation, which fires
      // during a slow TLS handshake (observed ~5s on llm.mioai.cloud) and
      // aborts healthy upstream calls. Only arm the idle timer once the
      // socket is connected, so the handshake window is not counted.
      upstreamReq.on('socket', (socket) => {
        if (socket.connecting) {
          socket.once('connect', () => {
            try { socket.setTimeout(proxyLimits.idleTimeoutMs, () => {
              try { upstreamReq.destroy(new Error('MODEL_PROXY_UPSTREAM_TIMEOUT')); } catch { /* ignore */ }
              if (!res.headersSent) sendJson(504, 'MODEL_PROXY_UPSTREAM_TIMEOUT');
              else { try { res.destroy(); } catch { /* ignore */ } }
            }); } catch { /* ignore */ }
          });
        } else {
          try { socket.setTimeout(proxyLimits.idleTimeoutMs, () => {
            try { upstreamReq.destroy(new Error('MODEL_PROXY_UPSTREAM_TIMEOUT')); } catch { /* ignore */ }
            if (!res.headersSent) sendJson(504, 'MODEL_PROXY_UPSTREAM_TIMEOUT');
            else { try { res.destroy(); } catch { /* ignore */ } }
          }); } catch { /* ignore */ }
        }
      });
      upstreamReq.on('error', () => {
        if (!res.headersSent) sendJson(502, 'MODEL_PROXY_UPSTREAM_FAILED');
        else { try { res.destroy(); } catch { /* ignore */ } }
      });
      req.on('aborted', () => { try { upstreamReq.destroy(); } catch { /* ignore */ } });
      res.on('close', () => {
        if (!res.writableEnded) { try { upstreamReq.destroy(); } catch { /* ignore */ } }
      });
      req.pipe(upstreamReq);
      });
      servers.push(server);
      return server;
    };
    const closeServers = () => {
      for (const server of servers) {
        try { server.close(); } catch { /* ignore */ }
        try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* ignore */ }
      }
    };
    const listenTcp = () => new Promise((resolveTcp, rejectTcp) => {
      const server = makeServer();
      const onError = () => rejectTcp(new Error('MODEL_PROXY_LISTEN_FAILED'));
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError);
        server.on('error', () => { /* runtime socket error */ });
        let port = 0;
        try { port = server.address().port; } catch { port = 0; }
        if (!port) {
          try { server.close(); } catch { /* ignore */ }
          rejectTcp(new Error('MODEL_PROXY_LISTEN_FAILED'));
          return;
        }
        resolveTcp(port);
      });
    });
    const listenUds = () => new Promise((resolveUds, rejectUds) => {
      try {
        mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        try { if (existsSync(socketPath)) rmSync(socketPath, { force: true }); } catch { /* ignore */ }
      } catch {
        rejectUds(new Error('MODEL_PROXY_SOCKET_DIR_FAILED'));
        return;
      }
      const server = makeServer();
      const onError = () => {
        try { server.close(); } catch { /* ignore */ }
        rejectUds(new Error('MODEL_PROXY_LISTEN_FAILED'));
      };
      server.once('error', onError);
      try {
        server.listen(socketPath, () => {
          server.removeListener('error', onError);
          server.on('error', () => { /* runtime socket error */ });
          try {
            chmodSync(socketPath, 0o600);
            const st = lstatSync(socketPath);
            if (!st.isSocket()) throw new Error('not a socket');
          } catch {
            try { server.close(); } catch { /* ignore */ }
            rejectUds(new Error('MODEL_PROXY_SOCKET_INVALID'));
            return;
          }
          resolveUds();
        });
      } catch {
        rejectUds(new Error('MODEL_PROXY_LISTEN_FAILED'));
      }
    });
    (async () => {
      const wantUds = !forceTcp && typeof socketPath === 'string' && socketPath.length > 0;
      let udsOk = false;
      let udsError = '';
      let tcpPort = 0;
      let tcpError = '';
      if (wantUds) {
        try {
          await listenUds();
          udsOk = true;
        } catch (e) {
          udsError = e.message || 'MODEL_PROXY_UDS_FAILED';
        }
      }
      // TCP is the fallback when UDS was not requested, failed, or explicitly
      // enabled (non-sandbox runs still need an http:// baseURL for DSH).
      if (tcp || !wantUds || !udsOk) {
        try {
          tcpPort = await listenTcp();
        } catch (e) {
          tcpError = e.message || 'MODEL_PROXY_LISTEN_FAILED';
        }
      }
      if (!udsOk && !tcpPort) {
        closeServers();
        reject(new Error(tcpError || udsError || 'MODEL_PROXY_LISTEN_FAILED'));
        return;
      }
      const tcpBaseURL = tcpPort ? `http://127.0.0.1:${tcpPort}/v1` : null;
      resolve({
        baseURL: tcpBaseURL,
        tcpBaseURL,
        udsPath: udsOk ? socketPath : null,
        placeholder,
        fallbackReason: wantUds && !udsOk ? udsError : '',
        close() {
          closeServers();
          if (udsOk) { try { rmSync(socketPath, { force: true }); } catch { /* ignore */ } }
        },
      });
    })().catch(() => {
      closeServers();
      reject(new Error('MODEL_PROXY_LISTEN_FAILED'));
    });
  });
}

function writeRunTmpPatch(prefix, text) {
  const filename = `${prefix}-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.yml`;
  let targetDir = DSH_TMP_DIR;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = os.tmpdir();
  }
  const file = path.join(targetDir, filename);
  try {
    writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `PATCH_GENERATE_FAILED: ${e.message}` };
  }
  return { ok: true, path: file };
}

/**
 * v109-stream: parse DSH headless's provider-reasoning projection from stderr.
 *
 * DSH 0.3.0-rc.4 `streamReasoning()` writes the exact marker line
 * `dsh: reasoning:\n` and then the raw reasoning chunks; when the block ends it
 * appends a newline if needed. That projection is only installed when
 * `--json` is absent, so the gateway's normal `--json` path uses the stdout
 * assistant-stream bridge instead. This parser keeps the documented stderr
 * format usable (older runtimes, plain-mode probes, future changes) and is
 * deliberately strict:
 *   - only the exact marker line opens a block;
 *   - any other `dsh: ...` line is a diagnostic and is not streamed;
 *   - ordinary stderr lines outside a block are ignored;
 *   - output is streamed as text arrives, holding only a short marker prefix.
 *
 * @param {{ onDelta?: (chunk: {text: string, thoughtId: string}) => void }} options
 * @returns {{ push(chunk: string): void, end(): void, readonly reasoning: boolean }}
 */
export function createReasoningStderrParser({ onDelta } = {}) {
  const HEADER = 'dsh: reasoning:';
  let inReasoning = false;
  let lineStart = true;
  let prefix = '';
  let blockSeq = 0;
  let currentId = '';
  let out = '';

  const flush = () => {
    if (!out) return;
    const text = out;
    out = '';
    if (typeof onDelta === 'function') {
      try { onDelta({ text, thoughtId: currentId }); } catch { /* ignore */ }
    }
  };
  const startBlock = () => {
    flush();
    blockSeq += 1;
    currentId = `stderr-r${blockSeq}`;
    inReasoning = true;
    lineStart = true;
    prefix = '';
  };
  const stopBlock = () => {
    flush();
    inReasoning = false;
    lineStart = true;
    prefix = '';
    currentId = '';
  };

  const push = (chunk) => {
    if (typeof chunk !== 'string' || !chunk) return;
    for (let i = 0; i < chunk.length; i += 1) {
      const c = chunk[i];
      if (!inReasoning) {
        if (c === '\n') {
          if (prefix.replace(/\r$/, '') === HEADER) startBlock();
          prefix = '';
        } else {
          prefix += c;
          // A header line is short; anything longer cannot be the marker.
          if (prefix.length > HEADER.length + 2) prefix = '';
        }
        continue;
      }
      if (lineStart) {
        prefix += c;
        if (c !== '\n') {
          if (HEADER.startsWith(prefix)) continue; // still a possible marker
          if (prefix.startsWith('dsh: ')) {
            stopBlock(); // diagnostic line ended the reasoning block
            continue;
          }
          out += prefix;
          prefix = '';
          lineStart = false;
          continue;
        }
        const line = prefix.slice(0, -1).replace(/\r$/, '');
        if (line === HEADER) {
          startBlock(); // a new reasoning block (flush the old id first)
        } else if (line.startsWith('dsh: ')) {
          stopBlock(); // diagnostic, never reasoning text
        } else {
          out += `${line}\n`;
          lineStart = true;
          prefix = '';
        }
        continue;
      }
      if (c === '\n') {
        out += '\n';
        lineStart = true;
        prefix = '';
      } else {
        out += c;
      }
    }
    flush();
  };

  const end = () => {
    if (!inReasoning) {
      prefix = '';
      return;
    }
    if (lineStart && prefix
      && !prefix.startsWith('dsh:') && !HEADER.startsWith(prefix)) {
      out += prefix;
    }
    prefix = '';
    stopBlock();
  };

  return { push, end, get reasoning() { return inReasoning; } };
}

/**
 * Render the per-run overlay that loads the assistant-stream bridge plugin.
 * Returns `{ok:true, path:null, text:null}` when the plugin file is absent so
 * a stripped checkout keeps working without live deltas.
 */
function writeAssistantStreamPatch() {
  if (!existsSync(STREAM_BRIDGE_FILE)) return { ok: true, path: null, text: null };
  const text = [
    '# v109-stream: mirror the root Agent\'s live assistant-stream chunks to stdout',
    '- insert:',
    `    - id: ${STREAM_BRIDGE_ROW_ID}`,
    `      name: ${JSON.stringify(STREAM_BRIDGE_FILE)}`,
    '',
  ].join('\n');
  const written = writeRunTmpPatch('assistant-stream', text);
  return written.ok
    ? { ok: true, path: written.path, text }
    : { ok: false, path: null, text: null, error: written.error };
}

/**
 * Render a per-run overlay that overrides only the `llm-deepseek` baseURL so
 * DSH talks to the local model proxy. DSH row patches replace the whole config,
 * so the user's other llm-deepseek config (models, ...) is preserved verbatim.
 * Returns `{ok:true, text:null}` when the user patch has no llm-deepseek row
 * (then the DEEPSEEK_BASE_URL env fallback is used instead).
 */
function renderLlmDeepseekProxyPatch(proxyBaseURL) {
  let text;
  try {
    text = readFileSync(path.join(DSH_HOME, 'cordis.patch.yml'), 'utf8');
  } catch {
    return { ok: true, text: null };
  }
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^-\s+id:\s*['"]?llm-deepseek['"]?\s*$/.test(line));
  if (start < 0) return { ok: true, text: null };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^-\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start, end);
  const configIdx = block.findIndex((line) => /^\s+config:\s*$/.test(line));
  const out = [block[0]];
  if (configIdx < 0) {
    out.push(...block.slice(1).filter((line) => line.trim() !== ''));
    out.push('  config:');
    out.push(`    baseURL: ${JSON.stringify(proxyBaseURL)}`);
  } else {
    out.push(...block.slice(1, configIdx));
    const configLine = block[configIdx];
    const indent = /^(\s*)/.exec(configLine)?.[1] || '  ';
    out.push(configLine);
    out.push(`${indent}  baseURL: ${JSON.stringify(proxyBaseURL)}`);
    for (const line of block.slice(configIdx + 1)) {
      if (/^\s+baseURL\s*:/.test(line)) continue;
      out.push(line);
    }
  }
  const yaml = `${out.join('\n').replace(/\n+$/, '')}\n`;
  return { ok: true, text: yaml };
}

// v81-dsh-sandbox: launch the WHOLE DSH process tree (headless CLI, its file
// tools, the managed bash tool and the MCP browser child) inside a bubblewrap
// mount namespace. The agent can only see the read-only system/runtime plus
// this conversation's workspace; DSH_HOME is rebuilt with just the profile,
// this cwd-slug's session directory and tmp files for this run. Everything
// else under the project root (gateway .data, model.env, other workspaces,
// other session slugs) and the host home directory is hidden. MIRROR_DSH_SANDBOX=off
// disables it; when bwrap is missing/unusable the runner degrades to the old
// host launch and warns once.
const DSH_SANDBOX_ENV = 'MIRROR_DSH_SANDBOX';
const DSH_SANDBOX_HOME = '/tmp/dsh-home';
const DSH_SANDBOX_SYSTEM_ROOTS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt'];
// Relative to the project root. `.lead-*` entries and workspacesRoot are
// appended dynamically below.
const DSH_SANDBOX_PROJECT_HIDDEN_DIRS = [
  '.git',
  '.agent-workspaces',
  'mirror-gateway/.data',
  'dsh-standalone/config',
  'dsh-standalone/logs',
  '.lead-chrome-test',
  '.lead-dsh-home',
  '.local-docker',
  '.tmp',
];
const DSH_SANDBOX_PROJECT_HIDDEN_FILES = [
  '.env',
  '.env.local',
  '.gateway-sandbox2.log',
  '.lead-model-test.env',
];
let dshBwrapProbeCache = null;
let dshSandboxDegradeWarned = false;

/** Atomically publish the run's delivery state so the MCP child can read it. */
function writeDeliveryState(file, state) {
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), ...state }),
      { encoding: 'utf8', mode: 0o600 },
    );
    renameSync(tmp, file);
  } catch {
    // Best effort: the prompt budget and hard timeout still apply.
  }
}

// Real browser tasks (multi-step search/navigate/read/click) routinely take
// more than 3 minutes. A too-short hard timeout kills the DSH child mid-flush
// and surfaces as "flush on a closed handle". 10 minutes is the new default.
// v49-budget: allow tests / operators to shorten the hard timeout without
// editing the module; production keeps 600_000ms.
const DEFAULT_TIMEOUT_MS = mirrorConfig.taskTimeoutMs;
// v49-budget: at ~85% of the hard timeout try to nudge the agent to wrap up.
const SOFT_DEADLINE_RATIO = mirrorConfig.softDeadlineRatio;
const SOFT_DEADLINE_FOLLOWUP_TEXT = '时间快到了，请立即用一句话给出已确认结论';
const MAX_PROMPT_CHARS = 20_000;
// v3.5: prefix (memory / instructions / skills / attachments / hint) is capped
// by the gateway at 6000 chars; the prompt itself keeps its 20000-char limit.
const MAX_PROMPT_PREFIX_CHARS = 6_000;
const MAX_STDERR_CHARS = 8_000;
const MAX_EVENTS = 5_000;
// Model ids / provider ids are plain identifiers; refuse anything else so the
// generated YAML can never be broken out of.
const SAFE_MODEL_TOKEN = /^[A-Za-z0-9._-]{1,120}$/;

// v4.2 — recoverable error events must not fail a task that DSH completed.
const RECOVERABLE_EVENT_ERROR_CODES = new Set([
  'RATE_LIMITED', 'NOT_READY', 'TASK_NOT_READY', 'TOKEN_EXPIRED', 'TIMEOUT', 'NETWORK',
]);
function isRecoverableEventError(event) {
  if (!event || typeof event !== 'object') return false;
  const code = String(event.code || '').toUpperCase();
  if (RECOVERABLE_EVENT_ERROR_CODES.has(code)) return true;
  if (event.recoverable === true) return true;
  // Fallback for error events without a code: a recoverable marker in message.
  const message = String(event.message || '');
  return /rate.?limit|token.?expired|browser.?not.?ready|temporarily|retry/i.test(message);
}

/** Parse `KEY=value` lines (with optional quotes / inline comments). Never logs values. */
function parseEnvFile(file) {
  const out = Object.create(null);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    if (key && value) out[key] = value;
  }
  return out;
}

// v83-h1fix: DSH child env is an explicit allowlist. The old
// `{ ...process.env }` inherited MIRROR_TOKEN_SECRET (the gateway HMAC signing
// key for session/task/MCP tokens), MIRROR_DATA_DIR, MIRROR_HOST/PORT, provider
// keys from the launching shell, and other gateway internals; DSH's grep tool
// could read them through /proc/<dsh-node>/environ.
const DSH_ENV_PASSTHROUGH_EXACT = new Set(['PATH', 'HOME', 'TZ']);
const DSH_ENV_PASSTHROUGH_PREFIXES = ['LC_'];
// Non-secret delivery/budget hints consumed by the MCP child (the v58
// regression asserts they reach the DSH child env; they reveal no credentials).
const DSH_ENV_DELIVERY_KEYS = new Set(['MUSE_DELIVERY_STATE_FILE', 'MUSE_SOFT_DEADLINE_AT', 'MUSE_HARD_DEADLINE_AT']);
const DSH_ENV_OVERRIDE_ALLOW = new Set([COMPACT_RUN_ENV, 'MUSE_GRADER_RUN', ...DSH_ENV_DELIVERY_KEYS]);
// Offline tests pass FAKE_DSH_* / V<n>_* capture hooks through the gateway env.
// Keep those working without opening the door to arbitrary host variables.
const DSH_ENV_TEST_HOOK_RE = /^(?:FAKE_DSH_|V\d+_[A-Z0-9_]+$)/;
const DSH_ENV_SENSITIVE_RE = /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|APIKEY|API_KEY|CREDENTIALS?|COOKIE|AUTH)(?:$|_)/i;
const DSH_ENV_FORBIDDEN_PREFIXES = ['MIRROR_', 'DSH_', 'MUSE_'];

function isSafeDshOverrideName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (DSH_ENV_OVERRIDE_ALLOW.has(name)) return true;
  if (DSH_ENV_FORBIDDEN_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  if (DSH_ENV_SENSITIVE_RE.test(name)) return false;
  return DSH_ENV_TEST_HOOK_RE.test(name);
}

/**
 * Build the isolated environment for a DSH headless child.
 * Exported so the gateway/tests can inspect it without spawning. The API key is
 * injected from model.env (or replaced by the local model proxy placeholder by
 * runAgentTask) but never printed by this module.
 *
 * Only an explicit allowlist is forwarded: PATH/HOME/TZ/LC_*, the DSH_* home
 * and telemetry switch, model route variables, the delivery budget hints, and
 * test-hook variables. Gateway secrets (MIRROR_TOKEN_SECRET, all MIRROR_*) are
 * never included.
 *
 * @param {object} [overrides] extra env vars (opts.env)
 * @returns {object} child env
 */
export function buildDshEnv(overrides = {}) {
  const model = parseEnvFile(MODEL_ENV);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue;
    if (DSH_ENV_PASSTHROUGH_EXACT.has(key) || DSH_ENV_PASSTHROUGH_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      env[key] = value;
    } else if (DSH_ENV_TEST_HOOK_RE.test(key) && !DSH_ENV_SENSITIVE_RE.test(key)) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides && typeof overrides === 'object' ? overrides : {})) {
    if (typeof value !== 'string') continue;
    if (!isSafeDshOverrideName(key)) continue;
    env[key] = value;
  }
  // Hard isolation: these cannot be overridden by callers.
  env.DSH_HOME = DSH_HOME;
  env.DSH_TELEMETRY_MODE = 'DISABLED';
  // A compaction-only run carries a provider hint; the gateway sanitizes output.
  if (typeof overrides?.[COMPACT_RUN_ENV] !== 'undefined') env[COMPACT_RUN_ENV] = '1';
  env.npm_config_cache = NPM_CACHE;
  // Force the model route from model.env; never fall back to host ~/.dsh creds.
  if (model.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = model.DEEPSEEK_API_KEY;
  if (model.DEEPSEEK_BASE_URL) env.DEEPSEEK_BASE_URL = model.DEEPSEEK_BASE_URL;
  return env;
}

/** Restrict a path segment to [A-Za-z0-9._-], bounded length (prevents traversal). */
export function safeSegment(value, fallback = 'default') {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return fallback;
  // Reject traversal segments and path separators outright instead of silently
  // rewriting them; a workspace path segment is always one plain directory name.
  if (s === '.' || s === '..' || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw new Error('INVALID_WORKSPACE_SEGMENT');
  }
  const cleaned = s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('INVALID_WORKSPACE_SEGMENT');
  }
  return cleaned;
}

/**
 * Check whether a DSH session id exists on disk.
 * DSH stores sessions in `$DSH_HOME/sessions/<cwd-slug>/<sessionId>` and records
 * them in `$DSH_HOME/storages/session_projcache/sessions/<id>.json`.
 */
function dshSessionExists(sessionId) {
  if (typeof sessionId !== 'string' || !/^session-[A-Za-z0-9_-]+$/.test(sessionId)) return false;
  try {
    if (existsSync(path.join(PROJ_CACHE_SESSIONS, `${sessionId}.json`))) return true;
    if (!existsSync(SESSIONS_ROOT)) return false;
    for (const entry of readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(path.join(SESSIONS_ROOT, entry.name, sessionId))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isPathInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isPathInsideOrEqual(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Find an executable on PATH (honours PATH order); null when absent. */
function findExecutableOnPath(name) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (lstatSync(candidate).isFile() || lstatSync(candidate).isSymbolicLink()) return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

/** Run a tiny bwrap probe once per process; cached per binary. */
function probeBwrap(binary) {
  if (dshBwrapProbeCache && dshBwrapProbeCache.binary === binary) return dshBwrapProbeCache.ok;
  let ok = false;
  try {
    const r = spawnSync(binary, [
      // Probe the full default namespace set including --unshare-net (v87).
      '--unshare-all', '--die-with-parent',
      '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev',
      '--', '/bin/true',
    ], { timeout: 4000, stdio: 'ignore' });
    ok = r.status === 0;
  } catch {
    ok = false;
  }
  dshBwrapProbeCache = { binary, ok };
  return ok;
}

/**
 * Decide whether the DSH sandbox should wrap this run.
 * MIRROR_DSH_SANDBOX=off explicitly opts into the legacy UNSAFE host launch;
 * any other value enables the sandbox when a working bwrap is available.
 * v83-h1fix (H3): missing/unusable bwrap is FAIL-CLOSED — resolveDshSandbox
 * reports `blocked: true` and runAgentTask refuses to start instead of
 * silently running DSH with host filesystem access. The only ways past it are
 * installing bubblewrap or explicitly setting MIRROR_DSH_SANDBOX=off (which
 * logs an UNSAFE MODE warning).
 */
export function resolveDshSandbox() {
  const raw = String(process.env[DSH_SANDBOX_ENV] ?? '').trim().toLowerCase();
  if (['off', '0', 'false', 'no', 'disabled'].includes(raw)) {
    return { enabled: false, binary: null, reason: 'disabled-by-env', warn: true, blocked: false, unsafe: true };
  }
  const forced = ['on', '1', 'true', 'yes', 'enabled'].includes(raw);
  // Compatibility: the offline fake-DSH tests point MIRROR_DSH_BIN at a
  // throwaway script under os.tmpdir() and rely on host PIDs in capture
  // filenames. Keep that dev/test override on the legacy launch unless the
  // caller explicitly forces MIRROR_DSH_SANDBOX=on. The bundled runtime (and
  // any other MIRROR_DSH_BIN outside the temp dir) is sandboxed by default.
  if (!forced && mirrorConfig.dshBinExplicit) {
    let bin = mirrorConfig.dshBin;
    let tmp = os.tmpdir();
    try { bin = realpathSync(bin); } catch { /* keep */ }
    try { tmp = realpathSync(tmp); } catch { /* keep */ }
    if (isPathInsideOrEqual(tmp, bin)) {
      return { enabled: false, binary: null, reason: 'fake-dsh-test-override', warn: false, blocked: false };
    }
  }
  const binary = findExecutableOnPath('bwrap');
  if (!binary) return { enabled: false, binary: null, reason: 'bwrap-not-found', warn: false, blocked: true };
  if (!probeBwrap(binary)) return { enabled: false, binary: null, reason: 'bwrap-probe-failed', warn: false, blocked: true };
  return { enabled: true, binary, reason: 'bwrap', warn: false, blocked: false };
}

function warnDshSandboxUnsafe(reason) {
  if (dshSandboxDegradeWarned) return;
  dshSandboxDegradeWarned = true;
  console.warn(`[agent-runner] WARN: 不安全模式 (UNSAFE MODE): DSH sandbox disabled (${reason}); DSH runs with host filesystem access`);
}

/** DSH's session directory key for a cwd (mirrors dsh-session-persistence-jsonl). */
export function dshProjectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

/** Own session directory for a workspace (canonical cwd, like DSH's getcwd). */
function dshSessionDirFor(workspace) {
  let cwd = workspace;
  try { cwd = realpathSync(workspace); } catch { /* keep the given path */ }
  return path.join(SESSIONS_ROOT, dshProjectKey(cwd));
}

/**
 * Directory that must be re-exposed for a runtime binary that lives outside
 * the read-only system roots and the project root (e.g. a fake DSH in /tmp or
 * an nvm node). Refuses whole home/tmp roots.
 */
function runtimeDirForBin(bin, projectRoot) {
  if (typeof bin !== 'string' || !bin) return null;
  let real = bin;
  try { real = realpathSync(bin); } catch { /* keep the given path */ }
  const visible = [...DSH_SANDBOX_SYSTEM_ROOTS, projectRoot];
  if (visible.some((root) => real === root || real.startsWith(`${root}${path.sep}`))) return null;
  let dir = path.dirname(real);
  if (path.basename(dir) === 'bin') dir = path.dirname(dir);
  if (!dir || dir === path.sep || dir === path.dirname(dir)) return null;
  if (dir === os.homedir() || dir === path.dirname(os.homedir()) || dir === os.tmpdir() ||
      dir === '/home' || dir === '/tmp' || dir === '/root') return null;
  try {
    if (!lstatSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  return dir;
}

/**
 * Build throwaway host directories used to make hidden paths fail rather than
 * merely appear empty:
 *   - a mode-000 dir/file, bind-mounted over sensitive dirs/files
 *     (gateway .data, .git, model.env's config dir, .lead-*, ...);
 *   - a mode-0111 "veil" for /home ancestors down to the project root and for
 *     the workspace root chain, so `ls /home/aoi`, `ls .agent-workspaces` and
 *     `ls ..` fail with EACCES while the exact project/workspace paths remain
 *     traversable and bindable.
 * The temp root lives in the host /tmp and is never visible inside the sandbox
 * (the sandbox has its own tmpfs /tmp). Caller must invoke cleanup().
 */
export function createDshSandboxVeil(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || mirrorConfig.root);
  const workspacesRoot = path.resolve(options.workspacesRoot || WORKSPACES_ROOT);
  const workspace = path.resolve(options.workspace);
  const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-dsh-veil-'));
  const zeroDir = path.join(root, 'zero-dir');
  const zeroFile = path.join(root, 'zero-file');
  mkdirSync(zeroDir, { mode: 0o700 });
  writeFileSync(zeroFile, '', { mode: 0o600 });
  chmodSync(zeroDir, 0o000);
  chmodSync(zeroFile, 0o000);

  // DSH rewrites profiles/headless/cordis.yml on every boot. Give it a
  // throwaway copy (bound read-write) so the real profile files stay
  // immutable and the agent cannot persist profile/policy changes.
  let profileShadow = null;
  if (options.dshHome) {
    const sourceProfile = path.join(path.resolve(options.dshHome), 'profiles', 'headless');
    if (existsSync(sourceProfile)) {
      const target = path.join(root, 'profile-headless');
      try {
        cpSync(sourceProfile, target, { recursive: true });
        chmodSync(target, 0o700);
        profileShadow = target;
      } catch {
        profileShadow = null;
      }
    }
  }

  const makeChain = (name, base, target) => {
    const relParts = path.relative(base, target).split(path.sep).filter(Boolean);
    if (relParts.length === 0) return null;
    const chainRoot = path.join(root, name);
    mkdirSync(chainRoot, { recursive: true, mode: 0o700 });
    const chain = [chainRoot];
    let current = chainRoot;
    for (const part of relParts) {
      current = path.join(current, part);
      mkdirSync(current, { mode: 0o700 });
      chain.push(current);
    }
    // Every ancestor is execute-only; only the final target (overmounted by
    // the real project/workspace bind) is readable.
    for (let i = 0; i < chain.length; i += 1) {
      chmodSync(chain[i], i === chain.length - 1 ? 0o755 : 0o111);
    }
    return chainRoot;
  };

  let homeSkeleton = null;
  if (projectRoot === '/home' || projectRoot.startsWith('/home/')) {
    homeSkeleton = makeChain('home', '/home', projectRoot);
  }
  let workspacesSkeleton = null;
  if (workspace !== workspacesRoot && isPathInsideOrEqual(workspacesRoot, workspace)) {
    workspacesSkeleton = makeChain('workspaces', workspacesRoot, workspace);
  }
  return {
    root,
    zeroDir,
    zeroFile,
    homeSkeleton,
    workspacesSkeleton,
    profileShadow,
    cleanup() {
      const restore = (target, depth = 0) => {
        if (depth > 16) return;
        let st = null;
        try { st = lstatSync(target); } catch { return; }
        if (!st.isDirectory()) return;
        try { chmodSync(target, 0o700); } catch { /* ignore */ }
        let entries = [];
        try { entries = readdirSync(target); } catch { return; }
        for (const entry of entries) restore(path.join(target, entry), depth + 1);
      };
      restore(root);
      try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    },
  };
}

/**
 * Build the bubblewrap argv prefix for one DSH run (without the bwrap binary
 * itself and without the final command). Exported so the v81 regression test
 * can assert the exact boundary without spawning a model.
 *
 * @param {object} options
 * @param {string} options.workspace absolute conversation workspace
 * @param {string} [options.projectRoot]
 * @param {string} [options.dshHome]
 * @param {string} [options.workspacesRoot]
 * @param {string} [options.runtimeBin] resolved DSH executable
 * @param {string} [options.nodeBin]
 * @param {string[]} [options.patchPaths] per-run --patch files that must stay readable
 * @param {string} [options.sessionDir] own cwd-slug directory under DSH_HOME/sessions
 * @param {string} [options.sandboxHome]
 * @param {boolean} [options.unshareNet=true] run in a private network namespace
 * @param {string} [options.modelProxySocket] host UDS of the model proxy
 * @param {string} [options.modelRelayScript] host path of the in-sandbox relay
 * @returns {string[]} bwrap args, ending with `--`
 */
export function buildDshSandboxArgs(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || mirrorConfig.root);
  const dshHome = path.resolve(options.dshHome || DSH_HOME);
  const workspacesRoot = path.resolve(options.workspacesRoot || WORKSPACES_ROOT);
  const workspace = path.resolve(options.workspace);
  const sandboxHome = options.sandboxHome || DSH_SANDBOX_HOME;
  const unshareNet = options.unshareNet !== false;
  const args = [
    // Explicit namespaces: PID is separate (host processes / /proc/<pid> are
    // invisible). v87-netns: the network namespace is private by default, so
    // the agent cannot reach any host loopback/TCP service (8790, other local
    // ports, or the host model proxy). DSH's only network path is the
    // in-sandbox model relay -> bind-mounted model proxy UDS below; the MCP
    // gateway is already a Unix socket. MIRROR_DSH_UNSHARE_NET=off restores
    // the old shared-net behavior for explicit unsafe debugging only.
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--unshare-cgroup', unshareNet ? '--unshare-net' : '--share-net',
    '--hostname', 'dsh-sandbox',
    '--die-with-parent', '--new-session',
    '--cap-drop', 'ALL',
    // Minimal root: only the explicit bind mounts below exist in the sandbox.
    // /home, /root, /var, /run, /mnt, /media, /boot, /srv and /sys are absent
    // by construction; /opt is mounted read-only for the bundled node runtime.
    '--tmpfs', '/',
  ];
  for (const dir of DSH_SANDBOX_SYSTEM_ROOTS) {
    if (existsSync(dir)) args.push('--ro-bind', dir, dir);
  }
  // Private PID namespace: /proc/1 inside is the sandbox reaper, never the
  // host gateway process, and the agent cannot enumerate host processes.
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', sandboxHome);

  // v82-gateway-auth: expose the gateway's MCP Unix socket inside the sandbox
  // at a fixed path (MUSE_MCP_SOCKET points here). Only the socket inode is
  // mounted; the host .tmp directory and every TCP gateway port stay outside.
  const mcpSocket = typeof options.mcpSocket === 'string' && options.mcpSocket
    ? path.resolve(options.mcpSocket)
    : mirrorConfig.mcpSocket;
  if (mcpSocket) {
    let st = null;
    try { st = lstatSync(mcpSocket); } catch { /* gateway may not have started it yet */ }
    if (st && (st.isSocket() || st.isFile())) args.push('--bind', mcpSocket, MCP_SANDBOX_SOCKET);
  }

  // v87-netns: the model proxy is a host Unix socket bind-mounted at a fixed
  // sandbox path. The relay script (Node) listens on the sandbox loopback and
  // forwards to it, so DSH keeps an http:// baseURL without host TCP access.
  if (typeof options.modelProxySocket === 'string' && options.modelProxySocket) {
    const modelProxySocket = path.resolve(options.modelProxySocket);
    let st = null;
    try { st = lstatSync(modelProxySocket); } catch { /* absent */ }
    if (st && st.isSocket()) args.push('--bind', modelProxySocket, MODEL_PROXY_SANDBOX_SOCKET);
  }
  if (typeof options.modelRelayScript === 'string' && options.modelRelayScript) {
    const relayScript = path.resolve(options.modelRelayScript);
    let st = null;
    try { st = lstatSync(relayScript); } catch { /* absent */ }
    if (st && st.isFile()) args.push('--ro-bind', relayScript, MODEL_RELAY_SANDBOX_SCRIPT);
  }

  const veil = options.veil && typeof options.veil === 'object' ? options.veil : null;

  // Parents of the project path under /home: execute-only chain so that
  // `ls /home`, `ls /home/aoi` fail, while the exact project path can be bound.
  if (veil && veil.homeSkeleton) args.push('--ro-bind', veil.homeSkeleton, '/home');

  // Runtime binaries living outside /usr,/opt and the project (fake DSH in
  // tests, nvm node). Node is read-only; the DSH binary directory is writable
  // because the fake-DSH tests write their capture/env files beside the binary.
  if (typeof options.nodeBin === 'string' && options.nodeBin) {
    const nodeDir = runtimeDirForBin(options.nodeBin, projectRoot);
    if (nodeDir) args.push('--ro-bind', nodeDir, nodeDir);
  }
  if (typeof options.runtimeBin === 'string' && options.runtimeBin) {
    const runtimeDir = runtimeDirForBin(options.runtimeBin, projectRoot);
    if (runtimeDir) args.push('--bind', runtimeDir, runtimeDir);
  }

  if (existsSync(projectRoot)) {
    args.push('--ro-bind', projectRoot, projectRoot);
    const hidden = new Set();
    const addHidden = (candidate) => {
      const abs = path.resolve(projectRoot, candidate);
      if (abs === projectRoot || !isPathInsideOrEqual(projectRoot, abs)) return;
      hidden.add(abs);
    };
    for (const rel of DSH_SANDBOX_PROJECT_HIDDEN_DIRS) addHidden(rel);
    for (const rel of DSH_SANDBOX_PROJECT_HIDDEN_FILES) addHidden(rel);
    try {
      for (const name of readdirSync(projectRoot)) {
        if (name.startsWith('.lead-')) addHidden(name);
      }
    } catch { /* best effort */ }
    // workspacesRoot is handled below with an execute-only chain instead.
    if (isPathInsideOrEqual(projectRoot, workspacesRoot) && workspacesRoot !== projectRoot) {
      hidden.delete(path.resolve(workspacesRoot));
    }
    for (const abs of hidden) {
      let st = null;
      try { st = lstatSync(abs); } catch { continue; }
      if (st.isDirectory()) {
        if (veil && veil.zeroDir) args.push('--ro-bind', veil.zeroDir, abs);
        else args.push('--tmpfs', abs);
      } else if (veil && veil.zeroFile) {
        args.push('--ro-bind', veil.zeroFile, abs);
      } else {
        args.push('--ro-bind', os.devNull, abs);
      }
    }
  }

  // Workspace root chain: execute-only ancestors (tenant/user) so other
  // workspaces and even `ls .agent-workspaces` fail; the own workspace itself
  // is bound read-write below.
  if (veil && veil.workspacesSkeleton) {
    args.push('--ro-bind', veil.workspacesSkeleton, workspacesRoot);
  } else if (existsSync(workspacesRoot) && workspacesRoot !== projectRoot &&
             isPathInsideOrEqual(projectRoot, workspacesRoot)) {
    args.push('--tmpfs', workspacesRoot);
  }

  // Hide the outer PID 1 (bubblewrap's reaper, which still carries the
  // launcher environment) from tools that read the sandbox's /proc directly.
  if (veil && veil.zeroDir) args.push('--ro-bind', veil.zeroDir, '/proc/1');

  // The conversation workspace is the only writable project data.
  args.push('--bind', workspace, workspace);

  // Rebuild DSH_HOME from scratch: profile + user patch read-only, own
  // cwd-slug session directory writable, plus per-run tmp files. Other
  // session slugs, .credentials.yaml, storages and caches live in a fresh
  // tmpfs (ephemeral scratch, no cross-session data visible).
  args.push('--tmpfs', dshHome);
  if (veil && veil.profileShadow) {
    // Throwaway copy: writable only inside the sandbox, discarded after the run.
    args.push('--bind', veil.profileShadow, path.join(dshHome, 'profiles', 'headless'));
  } else {
    const profilesDir = path.join(dshHome, 'profiles');
    if (existsSync(profilesDir)) args.push('--ro-bind', profilesDir, profilesDir);
  }
  for (const rel of ['cordis.patch.yml', '.anonymous-user-id']) {
    const abs = path.join(dshHome, rel);
    let st = null;
    try { st = lstatSync(abs); } catch { continue; }
    if (st.isDirectory() || st.isFile()) args.push('--ro-bind', abs, abs);
  }
  let workspaceCwd = workspace;
  try { workspaceCwd = realpathSync(workspace); } catch { /* keep */ }
  const sessionDir = options.sessionDir || path.join(dshHome, 'sessions', dshProjectKey(workspaceCwd));
  if (existsSync(sessionDir)) args.push('--bind', sessionDir, sessionDir);

  const seenFiles = new Set();
  for (const file of Array.isArray(options.patchPaths) ? options.patchPaths : []) {
    if (typeof file !== 'string' || !file) continue;
    const abs = path.resolve(file);
    if (seenFiles.has(abs) || !existsSync(abs)) continue;
    seenFiles.add(abs);
    try {
      if (!lstatSync(abs).isFile()) continue;
    } catch { continue; }
    args.push('--ro-bind', abs, abs);
  }
  const deliveryDir = path.join(dshHome, 'tmp', 'delivery');
  if (existsSync(deliveryDir)) args.push('--bind', deliveryDir, deliveryDir);

  // All destination directories already exist; the sandbox root itself does
  // not need to be writable (tmpfs /tmp and the workspace stay writable).
  args.push('--remount-ro', '/', '--chdir', workspace, '--');
  return args;
}

/**
 * Stable per-(tenant, user, conversation) workspace directory. Exported for
 * other gateway modules (e.g. uploads/artifacts/knowledge) that must agree on
 * the same sandbox dir. The resolved path is asserted to stay inside the fixed
 * `.agent-workspaces` root; `.`/`..`, empty or separator-bearing segments are
 * rejected by safeSegment().
 *
 * @param {string} tenantId
 * @param {string} userId
 * @param {string} conversationId
 * @returns {string} absolute directory path
 */
export function stableWorkspace(tenantId, userId, conversationId) {
  const root = path.resolve(WORKSPACES_ROOT);
  const tenant = safeSegment(tenantId, 'default');
  const user = safeSegment(userId, 'default');
  const conversation = safeSegment(conversationId, 'default');
  const resolved = path.resolve(root, tenant, user, conversation);
  const parts = path.relative(root, resolved).split(path.sep).filter(Boolean);
  if (!isPathInside(root, resolved) || parts.length !== 3) {
    throw new Error('WORKSPACE_OUT_OF_ROOT');
  }
  return resolved;
}

/**
 * Create the tenant/user/conversation workspace without ever following a
 * symlink below the fixed workspace root. Returns the validated directory.
 */
export function ensureWorkspaceDir(tenantId, userId, conversationId) {
  const workspace = stableWorkspace(tenantId, userId, conversationId);
  const root = path.resolve(WORKSPACES_ROOT);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    throw new Error('WORKSPACE_ROOT_INVALID');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('WORKSPACE_ROOT_INVALID');
  }
  let current = root;
  for (const part of path.relative(root, workspace).split(path.sep).filter(Boolean)) {
    if (part === '.' || part === '..') throw new Error('INVALID_WORKSPACE_SEGMENT');
    const next = path.join(current, part);
    let stat = null;
    try {
      stat = lstatSync(next);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (stat) {
      if (stat.isSymbolicLink()) throw new Error('WORKSPACE_SYMLINK');
      if (!stat.isDirectory()) throw new Error('WORKSPACE_NOT_DIRECTORY');
    } else {
      mkdirSync(next, { mode: 0o700 });
    }
    current = next;
  }
  const realRoot = realpathSync(root);
  const realWorkspace = realpathSync(workspace);
  if (!isPathInside(realRoot, realWorkspace)) throw new Error('WORKSPACE_OUT_OF_ROOT');
  return workspace;
}

/**
 * Render the checked-in MCP browser patch template with the runtime node and
 * MCP server paths. The template contains @@MIRROR_NODE_BIN@@ and
 * @@MIRROR_MCP_BROWSER_SERVER@@ placeholders; values are inserted as quoted
 * YAML scalars via JSON.stringify so spaces/backslashes stay valid.
 *
 * v83-h1fix: every @@MCP_ENV_<NAME>@@ placeholder is replaced with a YAML-safe
 * JSON string literal, so the rendered patch carries the task-scoped MCP token
 * / socket / identity directly. No `!!js process.env.*` expression remains: the
 * DSH process env no longer needs (or gets) any MUSE_* gateway value.
 *
 * @param {{nodeBin?:string, mcpBrowserServer?:string, templatePath?:string, env?:object}} [options]
 * @returns {{ok:true,text:string}|{ok:false,error:string}}
 */
export function renderMcpBrowserPatch(options = {}) {
  const nodeBin = options.nodeBin || mirrorConfig.nodeBin;
  const mcpBrowserServer = options.mcpBrowserServer || mirrorConfig.mcpBrowserServer;
  const templatePath = options.templatePath || DEFAULT_PATCH_TEMPLATE;
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  let template;
  try {
    template = readFileSync(templatePath, 'utf8');
  } catch {
    return { ok: false, error: `PATCH_TEMPLATE_MISSING: ${path.basename(templatePath)}` };
  }
  if (!template.includes(NODE_BIN_TOKEN) || !template.includes(MCP_SERVER_TOKEN)) {
    return { ok: false, error: 'PATCH_TEMPLATE_INVALID' };
  }
  if (typeof nodeBin !== 'string' || !nodeBin.trim() || typeof mcpBrowserServer !== 'string' || !mcpBrowserServer.trim()) {
    return { ok: false, error: 'PATCH_RENDER_INVALID' };
  }
  let text = template
    .replaceAll(NODE_BIN_TOKEN, JSON.stringify(nodeBin))
    .replaceAll(MCP_SERVER_TOKEN, JSON.stringify(mcpBrowserServer));
  for (const key of MCP_ENV_TEMPLATE_KEYS) {
    const raw = env[key];
    const value = typeof raw === 'string' ? raw : (raw === undefined || raw === null ? '' : String(raw));
    text = text.replaceAll(`${MCP_ENV_TOKEN_PREFIX}${key}${MCP_ENV_TOKEN_SUFFIX}`, JSON.stringify(value));
  }
  if (text.includes(MCP_ENV_TOKEN_PREFIX)) {
    return { ok: false, error: 'PATCH_TEMPLATE_INVALID' };
  }
  return { ok: true, text };
}

/**
 * v99-coedit: resolve the mcp-docs server path. Same portability rule as
 * mcp-browser: derive from MIRROR_ROOT, allow a test/operator override.
 */
function resolveMcpDocsServer() {
  const raw = process.env.MIRROR_MCP_DOCS_SERVER;
  if (typeof raw === 'string' && raw.trim()) return path.resolve(raw.trim());
  return path.join(mirrorConfig.root, 'dsh-standalone', 'mcp-docs', 'server.js');
}

/**
 * Render the checked-in MCP docs patch template (v99-coedit). Same literal-env
 * contract as renderMcpBrowserPatch: @@MIRROR_NODE_BIN@@,
 * @@MIRROR_MCP_DOCS_SERVER@@ and every @@MCP_ENV_<NAME>@@ placeholder become
 * YAML-safe JSON string literals. The MCP token/socket/identity therefore live
 * only in the per-run 0600 patch file, never in the DSH process env, and
 * MIRROR_TOKEN_SECRET is never rendered.
 *
 * @param {{nodeBin?:string, mcpDocsServer?:string, templatePath?:string, env?:object}} [options]
 * @returns {{ok:true,text:string}|{ok:false,error:string}}
 */
export function renderMcpDocsPatch(options = {}) {
  const nodeBin = options.nodeBin || mirrorConfig.nodeBin;
  const mcpDocsServer = options.mcpDocsServer || resolveMcpDocsServer();
  const templatePath = options.templatePath || DOCS_PATCH_TEMPLATE;
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  let template;
  try {
    template = readFileSync(templatePath, 'utf8');
  } catch {
    return { ok: false, error: `PATCH_TEMPLATE_MISSING: ${path.basename(templatePath)}` };
  }
  if (!template.includes(NODE_BIN_TOKEN) || !template.includes(MCP_DOCS_SERVER_TOKEN)) {
    return { ok: false, error: 'PATCH_TEMPLATE_INVALID' };
  }
  if (typeof nodeBin !== 'string' || !nodeBin.trim() || typeof mcpDocsServer !== 'string' || !mcpDocsServer.trim()) {
    return { ok: false, error: 'PATCH_RENDER_INVALID' };
  }
  let text = template
    .replaceAll(NODE_BIN_TOKEN, JSON.stringify(nodeBin))
    .replaceAll(MCP_DOCS_SERVER_TOKEN, JSON.stringify(mcpDocsServer));
  for (const key of MCP_ENV_TEMPLATE_KEYS) {
    const raw = env[key];
    const value = typeof raw === 'string' ? raw : (raw === undefined || raw === null ? '' : String(raw));
    text = text.replaceAll(`${MCP_ENV_TOKEN_PREFIX}${key}${MCP_ENV_TOKEN_SUFFIX}`, JSON.stringify(value));
  }
  if (text.includes(MCP_ENV_TOKEN_PREFIX)) {
    return { ok: false, error: 'PATCH_TEMPLATE_INVALID' };
  }
  return { ok: true, text };
}

/**
 * v83-h1fix: rewrite the MUSE_* `env:` entries of an MCP patch that was
 * rendered elsewhere (e.g. the connector-store patch, which has no access to
 * the per-run token) with this run's literal values. Also converts legacy
 * `!!js process.env.X` lines to literals. Returns the original text unchanged
 * when nothing matched.
 */
function rewriteMcpEnvInPatchText(text, env) {
  const known = new Set(MCP_ENV_TEMPLATE_KEYS);
  let changed = false;
  const out = String(text).split('\n').map((line) => {
    const m = /^(\s+)(MUSE_[A-Z0-9_]+):(?:\s.*)?$/.exec(line);
    if (!m || !known.has(m[2])) return line;
    const raw = env[m[2]];
    const value = typeof raw === 'string' ? raw : (raw === undefined || raw === null ? '' : String(raw));
    changed = true;
    return `${m[1]}${m[2]}: ${JSON.stringify(value)}`;
  }).join('\n');
  return { text: changed ? out : text, changed };
}

/** Remove the `muse-subagent-trace` insert row (id + its indented properties). */
function stripSubagentTraceRow(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  let skipping = false;
  let skipIndent = 0;
  for (const line of lines) {
    if (!skipping) {
      const match = /^(\s*)-\s+id:\s*['"]?muse-subagent-trace['"]?\s*$/.exec(line);
      if (match) {
        skipping = true;
        skipIndent = match[1].length;
        continue;
      }
    } else {
      const indent = /^(\s*)/.exec(line)[1].length;
      if (line.trim() === '' || indent > skipIndent) continue;
      skipping = false;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Render the checked-in one-layer subagent policy template. The guard and
 * trace plugins are loaded by absolute path (DSH's include importer converts
 * each to a file URL), so the rendered file can live in DSH_HOME/tmp or
 * os.tmpdir().
 *
 * v103-subagent-trace: `includeTrace` defaults to true; false strips only the
 * observer row (MIRROR_SUBAGENT_TRACE=off), never the depth guard.
 *
 * @param {{guardPath?:string, tracePath?:string, templatePath?:string, includeTrace?:boolean}} [options]
 * @returns {{ok:true,text:string}|{ok:false,error:string}}
 */
export function renderSubagentPolicyPatch(options = {}) {
  const guardPath = options.guardPath || SUBAGENT_GUARD_FILE;
  const tracePath = options.tracePath || SUBAGENT_TRACE_FILE;
  const includeTrace = options.includeTrace !== false;
  const templatePath = options.templatePath || SUBAGENT_POLICY_TEMPLATE;
  let template;
  try {
    template = readFileSync(templatePath, 'utf8');
  } catch {
    return { ok: false, error: 'SUBAGENT_PATCH_TEMPLATE_MISSING' };
  }
  if (!template.includes(SUBAGENT_GUARD_TOKEN) || !template.includes(SUBAGENT_TRACE_TOKEN)) {
    return { ok: false, error: 'SUBAGENT_PATCH_TEMPLATE_INVALID' };
  }
  if (typeof guardPath !== 'string' || !guardPath.trim() || !existsSync(guardPath)) {
    return { ok: false, error: 'SUBAGENT_GUARD_MISSING' };
  }
  let text = template.replaceAll(SUBAGENT_GUARD_TOKEN, JSON.stringify(guardPath));
  if (includeTrace) {
    if (typeof tracePath !== 'string' || !tracePath.trim() || !existsSync(tracePath)) {
      return { ok: false, error: 'SUBAGENT_TRACE_MISSING' };
    }
    text = text.replaceAll(SUBAGENT_TRACE_TOKEN, JSON.stringify(tracePath));
  } else {
    text = stripSubagentTraceRow(text);
    const body = text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
    if (body.includes(SUBAGENT_TRACE_TOKEN)) {
      return { ok: false, error: 'SUBAGENT_PATCH_TEMPLATE_INVALID' };
    }
  }
  return { ok: true, text };
}

/**
 * v101-fs-policy: render the checked-in fs-observation policy patch. The
 * template is a static one-layer overlay that flips the dsh-base
 * `fs-observation-policy` row to `disabled: false`; it has no per-run
 * placeholders. A template that does not enable the row is rejected rather
 * than silently layering a no-op.
 *
 * @param {{templatePath?:string}} [options]
 * @returns {{ok:true,text:string}|{ok:false,error:string}}
 */
export function renderFsObservationPatch(options = {}) {
  const templatePath = options.templatePath || FS_OBSERVATION_TEMPLATE;
  let template;
  try {
    template = readFileSync(templatePath, 'utf8');
  } catch {
    return { ok: false, error: 'FS_OBSERVATION_PATCH_TEMPLATE_MISSING' };
  }
  const body = template.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  if (!body.includes(`id: ${FS_OBSERVATION_ROW_ID}`)
    || !body.includes(FS_OBSERVATION_PLUGIN)
    || !/^\s+disabled:\s*false\s*$/m.test(body)) {
    return { ok: false, error: 'FS_OBSERVATION_PATCH_TEMPLATE_INVALID' };
  }
  return { ok: true, text: template };
}

/**
 * Write a throwaway rendered MCP browser patch for one run. Returns
 * `{ok:true, path}` or `{ok:false, error}`. Callers must delete the file once
 * the DSH child has exited.
 */
function writeDefaultMcpPatch(env) {
  const rendered = renderMcpBrowserPatch({ env });
  if (!rendered.ok) return rendered;
  const filename = `mcp-browser-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.yml`;
  let targetDir = DSH_TMP_DIR;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = os.tmpdir();
  }
  const file = path.join(targetDir, filename);
  try {
    writeFileSync(file, rendered.text, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `PATCH_GENERATE_FAILED: ${e.message}` };
  }
  return { ok: true, path: file };
}

/**
 * v99-coedit: write a throwaway rendered MCP docs patch for one run (0600).
 * Returns `{ok:true, path}` or `{ok:false, error}`. Callers must delete the
 * file once the DSH child has exited.
 */
function writeDefaultMcpDocsPatch(env) {
  const rendered = renderMcpDocsPatch({ env });
  if (!rendered.ok) return rendered;
  const filename = `mcp-docs-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.yml`;
  let targetDir = DSH_TMP_DIR;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = os.tmpdir();
  }
  const file = path.join(targetDir, filename);
  try {
    writeFileSync(file, rendered.text, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `PATCH_GENERATE_FAILED: ${e.message}` };
  }
  return { ok: true, path: file };
}

/**
 * Write the throwaway one-layer subagent policy patch for one run. Always
 * applied (unlike the browser patch, which callers may disable). Returns
 * `{ok:true, path}` or `{ok:false, error}`. Callers must delete the file once
 * the DSH child has exited.
 */
function writeSubagentPolicyPatch() {
  const includeTrace = parseEnvFlag(process.env[SUBAGENT_TRACE_ENV], true);
  const rendered = renderSubagentPolicyPatch({ includeTrace });
  if (!rendered.ok) return rendered;
  const filename = `subagent-policy-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.yml`;
  let targetDir = DSH_TMP_DIR;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = os.tmpdir();
  }
  const file = path.join(targetDir, filename);
  try {
    writeFileSync(file, rendered.text, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `SUBAGENT_PATCH_GENERATE_FAILED: ${e.message}` };
  }
  return { ok: true, path: file };
}

/**
 * v101-fs-policy: write the throwaway fs-observation policy patch for one run
 * (0600). Callers must delete the file once the DSH child has exited.
 * Returns `{ok:true, path}` or `{ok:false, error}`.
 */
function writeFsObservationPatch() {
  const rendered = renderFsObservationPatch();
  if (!rendered.ok) return rendered;
  const filename = `fs-observation-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.yml`;
  let targetDir = DSH_TMP_DIR;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = os.tmpdir();
  }
  const file = path.join(targetDir, filename);
  try {
    writeFileSync(file, rendered.text, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `FS_OBSERVATION_PATCH_GENERATE_FAILED: ${e.message}` };
  }
  return { ok: true, path: file };
}

/**
 * Write a throwaway overlay patch that overrides `agent-default-model`.
 * Returns `{ok:true, path}` or `{ok:false, error}`. Callers must delete the
 * file once the DSH child has exited.
 *
 * @param {{provider?:string, model?:string}} model
 */
function writeModelPatch(model) {
  if (!model || typeof model !== 'object') return { ok: false, error: 'INVALID_MODEL' };
  const provider = typeof model.provider === 'string' ? model.provider.trim() : '';
  const modelId = typeof model.model === 'string' ? model.model.trim() : '';
  if (!SAFE_MODEL_TOKEN.test(provider) || !SAFE_MODEL_TOKEN.test(modelId)) {
    return { ok: false, error: 'INVALID_MODEL' };
  }
  const yaml = [
    '- id: agent-default-model',
    '  config:',
    `    provider: ${provider}`,
    `    model: ${modelId}`,
    '',
  ].join('\n');
  const filename = `model-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.yml`;
  let targetDir = DSH_TMP_DIR;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = os.tmpdir();
  }
  const file = path.join(targetDir, filename);
  try {
    writeFileSync(file, yaml, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `MODEL_PATCH_FAILED: ${e.message}` };
  }
  return { ok: true, path: file };
}

/**
 * Run one DSH headless task and stream its events.
 *
 * @param {object} opts
 * @param {string} opts.prompt                 task text (sent on stdin)
 * @param {string} [opts.tenantId='default']   tenant namespace for workspace + DSH session
 * @param {string} [opts.userId='default']
 * @param {string} [opts.conversationId]       conversation namespace; defaults to a fresh id
 * @param {string} [opts.sessionId]            DSH session id to RESUME (pass the id from a prior call)
 * @param {string} [opts.browserSessionId]     gateway browser session (metadata only)
 * @param {string} [opts.permissionMode='workspace-write']
 * @param {'ask'|'never'} [opts.approvalPolicy='ask']
 * @param {string} [opts.promptPrefix]        prepended to prompt on stdin (memory/instructions/...)
 * @param {{provider:string,model:string}} [opts.model]  override agent-default-model for this run
 * @param {string} [opts.extraPatchPath]       path to a --patch overlay (MCP browser config)
 * @param {AbortSignal} [opts.signal]          cancellation
 * @param {number} [opts.timeout=600000]       hard timeout in ms
 * @param {number} [opts.softDeadlineMs]       soft deadline in ms (default 85% of timeout);
 *                                             when reached the runner tries to send a
 *                                             follow-up on stdin and records softDeadline
 * @param {function(object):void} [opts.onSoftDeadline] called when the soft deadline fires
 * @param {object} [opts.control]              caller-owned handle; populated with
 *                                             pause()/resume()/terminate()/pid/child
 *                                             so the gateway can SIGSTOP the DSH child
 * @param {boolean} [opts.startPaused]         spawn the child already stopped
 * @param {function(object):void} [opts.onEvent] called once per raw NDJSON event
 * @param {object} [opts.env]                  extra child env vars
 * @returns {Promise<{ok:boolean,sessionId:string,finalText:string,reason:object|null,events:object[],error?:string,stderr?:string,durationMs:number}>}
 */
export async function runAgentTask(opts = {}) {
  const startedAt = Date.now();
  const {
    prompt,
    promptPrefix,
    model,
    tenantId = 'default',
    userId = 'default',
    conversationId = `conv-${Date.now().toString(36)}`,
    taskId: taskIdOption,
    permissionMode = 'workspace-write',
    approvalPolicy = 'ask',
    extraPatchPath,
    connectorPatchPath,
    onEvent,
    signal,
    env: extraEnv,
  } = opts;

  const emptyResult = (error) => ({
    ok: false,
    sessionId: typeof opts.sessionId === 'string' ? opts.sessionId : '',
    finalText: '',
    reason: null,
    events: [],
    error,
    durationMs: Date.now() - startedAt,
  });

  if (typeof prompt !== 'string' || !prompt.trim()) return emptyResult('EMPTY_PROMPT');
  if (prompt.length > MAX_PROMPT_CHARS) return emptyResult('PROMPT_TOO_LONG');

  // v3.5: optional prefix (memory / instructions / skills / attachments / hint)
  // is prepended to the stdin prompt; it never replaces the user's prompt.
  const rawPrefix = typeof promptPrefix === 'string' ? promptPrefix : '';
  const prefix = rawPrefix.slice(0, MAX_PROMPT_PREFIX_CHARS);
  const fullPrompt = prefix + prompt;

  const timeout = Number.isFinite(opts.timeout) && opts.timeout > 0 ? opts.timeout : DEFAULT_TIMEOUT_MS;
  const requestedSoftDeadline = Number(opts.softDeadlineMs);
  const softDeadlineMs = Number.isFinite(requestedSoftDeadline) && requestedSoftDeadline > 0 && requestedSoftDeadline < timeout
    ? Math.floor(requestedSoftDeadline)
    : Math.floor(timeout * SOFT_DEADLINE_RATIO);
  // v81-dsh-sandbox / v83-h1fix (H3): decide once per run. When bwrap is
  // missing or unusable the run is refused (fail-closed) before any workspace
  // or patch side effect; only an explicit MIRROR_DSH_SANDBOX=off opts into the
  // legacy host launch (which logs an UNSAFE MODE warning).
  const sandboxDecision = resolveDshSandbox();
  if (sandboxDecision.warn) {
    warnDshSandboxUnsafe(sandboxDecision.reason);
  }
  if (sandboxDecision.blocked) {
    return emptyResult(`DSH_SANDBOX_UNAVAILABLE: ${sandboxDecision.reason}; install bubblewrap (bwrap) or set ${DSH_SANDBOX_ENV}=off to run in UNSAFE mode without the sandbox`);
  }

  // v87-netns: default to a private network namespace for sandboxed DSH. Only
  // an explicit MIRROR_DSH_UNSHARE_NET=off restores the legacy shared network
  // (and with it the old TCP model proxy, no relay). The escape hatch is for
  // debugging/rollback; H2 mitigation requires the default (on).
  const unshareNet = sandboxDecision.enabled && parseEnvFlag(process.env[DSH_UNSHARE_NET_ENV], true);
  const useModelRelay = unshareNet;

  let workspace;
  try {
    workspace = ensureWorkspaceDir(tenantId, userId, conversationId);
  } catch (e) {
    return emptyResult(`INVALID_WORKSPACE: ${e.message}`);
  }
  const mkdirError = null;

  // Ensure the own cwd-slug session directory exists on the host so DSH's
  // session files created inside the bind mount persist and can be resumed.
  let sandboxVeil = null;
  const sandboxPatchCopies = [];
  const cleanupVeil = () => {
    if (!sandboxVeil) return;
    try { sandboxVeil.cleanup(); } catch { /* best effort */ }
    sandboxVeil = null;
  };
  if (sandboxDecision.enabled) {
    try {
      mkdirSync(dshSessionDirFor(workspace), { recursive: true, mode: 0o700 });
    } catch {
      // Best effort: DSH can still run, but the session may not persist.
    }
    try {
      sandboxVeil = createDshSandboxVeil({
        projectRoot: path.resolve(mirrorConfig.root),
        workspacesRoot: WORKSPACES_ROOT,
        dshHome: DSH_HOME,
        workspace,
      });
    } catch (e) {
      console.warn(`[agent-runner] WARN: could not create DSH sandbox veil: ${e.message}`);
      sandboxVeil = null;
    }
  }

  // v3.5: optional model override -> throwaway patch layered last so it wins
  // over the agent-default-model entry in cordis.patch.yml.
  let modelPatchPath = null;
  if (model) {
    const built = writeModelPatch(model);
    if (!built.ok) {
      cleanupVeil();
      return emptyResult(built.error);
    }
    modelPatchPath = built.path;
  }
  const cleanupModelPatch = () => {
    if (!modelPatchPath) return;
    try { rmSync(modelPatchPath, { force: true }); } catch { /* best effort */ }
    modelPatchPath = null;
  };

  // v83-h1fix: keep the real DEEPSEEK_API_KEY out of the DSH process env by
  // pointing the DSH model transport at a loopback proxy owned by the gateway.
  // The proxy injects the upstream Authorization header; DSH only receives a
  // random per-run placeholder. Any failure falls back to direct key injection
  // with a loud warning (see SECURITY-FIX-H1.md residual risks).
  let modelProxy = null;
  let modelProxyPatchPath = null;
  const cleanupModelProxyPatch = () => {
    if (!modelProxyPatchPath) return;
    try { rmSync(modelProxyPatchPath, { force: true }); } catch { /* best effort */ }
    modelProxyPatchPath = null;
  };
  const cleanupModelProxy = () => {
    cleanupModelProxyPatch();
    if (!modelProxy) return;
    try { modelProxy.close(); } catch { /* best effort */ }
    modelProxy = null;
  };
  {
    const modelEnv = parseEnvFile(MODEL_ENV);
    const forceModelProxyTcp = parseEnvFlag(process.env[MODEL_PROXY_TCP_ENV], false);
    const relayBaseURL = modelRelayBaseURL();
    if (modelEnv.DEEPSEEK_API_KEY && modelEnv.DEEPSEEK_BASE_URL) {
      let started = null;
      let writtenPath = null;
      try {
        started = await startModelProxy({
          apiKey: modelEnv.DEEPSEEK_API_KEY,
          upstreamBaseURL: modelEnv.DEEPSEEK_BASE_URL,
          // v87-netns: in a private netns the proxy must be a UDS (TCP on the
          // host loopback is unreachable); the sandbox relay bridges to it.
          socketPath: useModelRelay || !forceModelProxyTcp ? modelProxySocketPath() : '',
          tcp: !useModelRelay || forceModelProxyTcp,
          forceTcp: forceModelProxyTcp && !useModelRelay,
        });
        if (useModelRelay && !started.udsPath) {
          throw new Error(`MODEL_PROXY_UDS_UNAVAILABLE${started.fallbackReason ? `: ${started.fallbackReason}` : ''}`);
        }
        const proxyBaseURL = useModelRelay ? relayBaseURL : started.baseURL;
        if (!proxyBaseURL) throw new Error('MODEL_PROXY_BASE_URL_MISSING');
        const rendered = renderLlmDeepseekProxyPatch(proxyBaseURL);
        if (!rendered.ok) throw new Error(rendered.error || 'MODEL_PROXY_PATCH_FAILED');
        if (rendered.text) {
          const written = writeRunTmpPatch('model-proxy', rendered.text);
          if (!written.ok) throw new Error(written.error);
          writtenPath = written.path;
        }
        modelProxy = started;
        modelProxyPatchPath = writtenPath;
      } catch (e) {
        try { if (started) started.close(); } catch { /* ignore */ }
        try { if (writtenPath) rmSync(writtenPath, { force: true }); } catch { /* ignore */ }
        modelProxy = null;
        modelProxyPatchPath = null;
        if (useModelRelay) {
          // v87-netns fail-closed: never fall back to a direct provider key or
          // the host network when the netns relay path is unavailable.
          cleanupModelPatch();
          cleanupVeil();
          return emptyResult(`DSH_MODEL_PROXY_UNAVAILABLE: ${e.message}`);
        }
        console.warn(`[agent-runner] WARN: local model proxy unavailable (${e.message}); DEEPSEEK_API_KEY remains in the DSH process environment`);
      }
    } else if (useModelRelay) {
      cleanupModelPatch();
      cleanupVeil();
      return emptyResult('DSH_MODEL_PROXY_UNAVAILABLE: DEEPSEEK_API_KEY/DEEPSEEK_BASE_URL missing from model.env');
    }
  }
  if (useModelRelay && !modelProxy) {
    cleanupModelPatch();
    cleanupVeil();
    return emptyResult('DSH_MODEL_PROXY_UNAVAILABLE: model proxy did not start');
  }

  const requestedSessionId = typeof opts.sessionId === 'string' && opts.sessionId
    ? opts.sessionId
    : null;
  const namespaceId = `muse-${safeSegment(tenantId, 'default')}-${safeSegment(userId, 'default')}-${safeSegment(conversationId, 'default')}`;
  // Only pass --session-id for a real persisted DSH session; a fresh conversation
  // starts without the flag and returns its real id for the caller to reuse.
  const resumeId = dshSessionExists(requestedSessionId)
    ? requestedSessionId
    : (dshSessionExists(namespaceId) ? namespaceId : null);

  // v83-h1fix: compute the per-run MCP child env and delivery state BEFORE
  // rendering the patch, so the patch carries task-scoped values as literals
  // and the DSH process env no longer needs any MUSE_* gateway value.
  const deliveryStateFile = path.join(
    DELIVERY_STATE_DIR,
    `delivery-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}.json`,
  );
  const deliveryState = {
    finalizing: false,
    paused: false,
    softDeadlineAt: startedAt + softDeadlineMs,
    hardDeadlineAt: startedAt + timeout,
    startedAt,
  };
  const mcpTaskId = typeof taskIdOption === 'string' && taskIdOption
    ? taskIdOption
    : (typeof extraEnv?.MUSE_TASK_ID === 'string' ? extraEnv.MUSE_TASK_ID : '');
  const issuedMcpToken = issueMcpToken({
    tenantId,
    userId,
    conversationId,
    taskId: mcpTaskId,
    // v93 (P2-7): decoupled from the short hard timeout so a long pause
    // (which suspends the hard timeout timer) does not expire MCP tools.
    ttlMs: mcpTokenTtlMs(timeout),
  });
  const mcpEnv = {
    MUSE_BROWSER_SESSION_ID: typeof extraEnv?.MUSE_BROWSER_SESSION_ID === 'string' ? extraEnv.MUSE_BROWSER_SESSION_ID : '',
    MUSE_BROWSER_SESSION_TOKEN: typeof extraEnv?.MUSE_BROWSER_SESSION_TOKEN === 'string' ? extraEnv.MUSE_BROWSER_SESSION_TOKEN : '',
    MUSE_USER_ID: typeof extraEnv?.MUSE_USER_ID === 'string' ? extraEnv.MUSE_USER_ID : String(userId),
    MUSE_TENANT_ID: typeof extraEnv?.MUSE_TENANT_ID === 'string' ? extraEnv.MUSE_TENANT_ID : String(tenantId),
    MUSE_CONVERSATION_ID: typeof extraEnv?.MUSE_CONVERSATION_ID === 'string' ? extraEnv.MUSE_CONVERSATION_ID : String(conversationId),
    MUSE_TASK_ID: mcpTaskId,
    MUSE_MCP_TOKEN: issuedMcpToken.token,
    MUSE_MCP_SOCKET: sandboxDecision.enabled ? MCP_SANDBOX_SOCKET : mirrorConfig.mcpSocket,
    MUSE_DELIVERY_STATE_FILE: deliveryStateFile,
    MUSE_SOFT_DEADLINE_AT: String(deliveryState.softDeadlineAt),
    MUSE_HARD_DEADLINE_AT: String(deliveryState.hardDeadlineAt),
  };

  // Default: inject the MCP browser patch so DSH can drive the real browser.
  // Callers may override by passing extraPatchPath explicitly ('' disables).
  // v68-portable: the checked-in YAML is a template; render node + MCP server
  // paths from config into a throwaway file for this run.
  let resolvedPatchPath = extraPatchPath;
  let defaultPatchPath = null;
  const cleanupDefaultPatch = () => {
    if (!defaultPatchPath) return;
    try { rmSync(defaultPatchPath, { force: true }); } catch { /* best effort */ }
    defaultPatchPath = null;
  };
  if (resolvedPatchPath === undefined) {
    const built = writeDefaultMcpPatch(mcpEnv);
    if (!built.ok) {
      cleanupModelPatch();
      cleanupModelProxy();
      cleanupVeil();
      return { ...emptyResult(built.error), sessionId: resumeId || namespaceId };
    }
    defaultPatchPath = built.path;
    resolvedPatchPath = defaultPatchPath;
  }

  // --patch is a launcher-level flag: commander must see it before --profile,
  // otherwise the headless app parser rejects it as "unknown option".
  let resolvedConnectorPatchPath = connectorPatchPath;
  let connectorPatchCopyPath = null;
  const cleanupConnectorPatchCopy = () => {
    if (!connectorPatchCopyPath) return;
    try { rmSync(connectorPatchCopyPath, { force: true }); } catch { /* best effort */ }
    connectorPatchCopyPath = null;
  };
  // v99-coedit: the docs MCP patch is independent of the browser patch /
  // connector switch. It is created below unless MIRROR_DOCS_MCP=off.
  let docsPatchPath = null;
  const cleanupDocsPatch = () => {
    if (!docsPatchPath) return;
    try { rmSync(docsPatchPath, { force: true }); } catch { /* best effort */ }
    docsPatchPath = null;
  };
  // v101-fs-policy: always-on fs-observation policy patch (unless
  // MIRROR_FS_OBSERVATION=off). Independent of the browser/docs switches.
  let fsObservationPatchPath = null;
  const cleanupFsObservationPatch = () => {
    if (!fsObservationPatchPath) return;
    try { rmSync(fsObservationPatchPath, { force: true }); } catch { /* best effort */ }
    fsObservationPatchPath = null;
  };
  // v109-stream: per-run patch that loads the live assistant-stream bridge.
  let streamBridgePatchPath = null;
  const cleanupStreamBridgePatch = () => {
    if (!streamBridgePatchPath) return;
    try { rmSync(streamBridgePatchPath, { force: true }); } catch { /* best effort */ }
    streamBridgePatchPath = null;
  };
  const patchArgs = [];
  const cleanupBeforeSpawn = () => {
    cleanupModelPatch();
    cleanupModelProxy();
    cleanupDefaultPatch();
    cleanupConnectorPatchCopy();
    cleanupDocsPatch();
    cleanupFsObservationPatch();
    cleanupStreamBridgePatch();
    cleanupVeil();
  };
  if (typeof resolvedPatchPath === 'string' && resolvedPatchPath) {
    if (!existsSync(resolvedPatchPath)) {
      cleanupBeforeSpawn();
      return { ...emptyResult(`PATCH_NOT_FOUND: ${path.basename(resolvedPatchPath)}`), sessionId: resumeId || namespaceId };
    }
    patchArgs.push('--patch', resolvedPatchPath);
  }
  // v3.4: per-user HTTPS MCP connectors are layered as an extra patch. The
  // file is generated by the gateway (outside the sandbox) from that user's
  // stored connectors only. v83-h1fix: because that file was rendered without
  // the per-run MCP token, rewrite its MUSE_* env lines to literals in a
  // throwaway copy for this run.
  if (typeof connectorPatchPath === 'string' && connectorPatchPath) {
    if (existsSync(connectorPatchPath)) {
      resolvedConnectorPatchPath = connectorPatchPath;
      try {
        const originalText = readFileSync(connectorPatchPath, 'utf8');
        const rewritten = rewriteMcpEnvInPatchText(originalText, mcpEnv);
        if (rewritten.changed) {
          const written = writeRunTmpPatch('mcp-connector', rewritten.text);
          if (written.ok) {
            connectorPatchCopyPath = written.path;
            resolvedConnectorPatchPath = connectorPatchCopyPath;
          }
        }
      } catch {
        // Fall through with the original path; the sandbox copy below still
        // applies if it is readable.
      }
      patchArgs.push('--patch', resolvedConnectorPatchPath);
    } else {
      cleanupBeforeSpawn();
      return { ...emptyResult(`CONNECTOR_PATCH_NOT_FOUND: ${path.basename(connectorPatchPath)}`), sessionId: resumeId || namespaceId };
    }
  }
  // v99-coedit: always layer the docs MCP patch for a task (independent of
  // the browser patch/connector switch). MIRROR_DOCS_MCP=off opts out; the
  // rendered file carries the per-run token/socket/identity as literals.
  if (parseEnvFlag(process.env[MCP_DOCS_ENV], true)) {
    const builtDocs = writeDefaultMcpDocsPatch(mcpEnv);
    if (!builtDocs.ok) {
      cleanupBeforeSpawn();
      return { ...emptyResult(builtDocs.error), sessionId: resumeId || namespaceId };
    }
    docsPatchPath = builtDocs.path;
    patchArgs.push('--patch', docsPatchPath);
  }
  // v101-fs-policy: always enable DSH's built-in read-before-write/edit guard.
  // This makes the built-in write/edit/apply_patch tools see the version the
  // agent read: a later user save makes the AI's stale mutation fail with
  // FS_STALE_VERSION instead of overwriting it. It is independent of the MCP
  // browser/docs switches; MIRROR_FS_OBSERVATION=off opts out (one env flip).
  // Failure to render the overlay fails the run closed.
  if (parseEnvFlag(process.env[FS_OBSERVATION_ENV], true)) {
    const builtFs = writeFsObservationPatch();
    if (!builtFs.ok) {
      cleanupBeforeSpawn();
      return { ...emptyResult(builtFs.error), sessionId: resumeId || namespaceId };
    }
    fsObservationPatchPath = builtFs.path;
    patchArgs.push('--patch', fsObservationPatchPath);
  }
  // v109-stream: always layer the live assistant-stream bridge. Headless
  // `--json` only emits committed assistant/message snapshots, so this plugin
  // is what turns provider text/reasoning chunks into live stdout NDJSON
  // deltas. It is inserted before the policy patch (which must stay last) and
  // is non-fatal: a missing plugin file only loses live streaming.
  if (parseEnvFlag(process.env[STREAM_BRIDGE_ENV], true)) {
    const builtStream = writeAssistantStreamPatch();
    if (builtStream.ok && builtStream.path) {
      streamBridgePatchPath = builtStream.path;
      patchArgs.push('--patch', streamBridgePatchPath);
    }
  }
  // v79: the one-layer subagent policy is always layered last. It must not
  // depend on the MCP browser patch (which callers can disable) or on a
  // connector overlay. Failure to render it fails the run closed.
  let policyPatchPath = null;
  const cleanupPolicyPatch = () => {
    if (!policyPatchPath) return;
    try { rmSync(policyPatchPath, { force: true }); } catch { /* best effort */ }
    policyPatchPath = null;
  };
  {
    const built = writeSubagentPolicyPatch();
    if (!built.ok) {
      cleanupBeforeSpawn();
      return { ...emptyResult(built.error), sessionId: resumeId || namespaceId };
    }
    policyPatchPath = built.path;
  }
  if (modelProxyPatchPath) patchArgs.push('--patch', modelProxyPatchPath);
  if (modelPatchPath) patchArgs.push('--patch', modelPatchPath);
  patchArgs.push('--patch', policyPatchPath);
  const args = [...patchArgs, '--profile', 'headless', '--json'];
  if (permissionMode) args.push('--permission-mode', String(permissionMode));
  if (approvalPolicy === 'ask' || approvalPolicy === 'never') args.push('--approval-policy', approvalPolicy);
  if (resumeId) args.push('--session-id', resumeId);
  // Grant only this conversation's workspace; never the whole project.
  args.push('--add-dir', workspace);
  args.push('-'); // read task from stdin

  const env = buildDshEnv(extraEnv || {});
  // v83-h1fix: with the loopback model proxy active, DSH only ever sees a
  // random placeholder credential (and the proxy URL); the real provider key
  // stays in the gateway process.
  if (modelProxy) {
    env.DEEPSEEK_API_KEY = modelProxy.placeholder;
    // In netns mode DSH's baseURL is the in-sandbox relay's loopback listener.
    env.DEEPSEEK_BASE_URL = useModelRelay ? modelRelayBaseURL() : modelProxy.baseURL;
  }
  // v58-delivery: the budget hints stay in the DSH env (non-secret, consumed by
  // the MCP child via DSH's scrubbed parent env and asserted by v58 tests).
  // The MUSE_* identity/MCP token/socket values are NOT set here anymore: they
  // are rendered as literals into the per-run patch file instead.
  env.MUSE_DELIVERY_STATE_FILE = deliveryStateFile;
  env.MUSE_SOFT_DEADLINE_AT = String(deliveryState.softDeadlineAt);
  env.MUSE_HARD_DEADLINE_AT = String(deliveryState.hardDeadlineAt);
  writeDeliveryState(deliveryStateFile, deliveryState);
  const cleanupDeliveryState = () => {
    try { rmSync(deliveryStateFile, { force: true }); } catch { /* best effort */ }
  };
  const events = [];
  let stderr = '';
  let finalText = '';
  // v49-budget: last non-empty assistant text; returned as finalText when the
  // hard timeout kills DSH before it can emit a `final` event.
  let lastAgentText = '';
  let sessionId = resumeId || namespaceId;
  let reason = null;
  let timedOut = false;
  let aborted = false;
  let settled = false;
  let softDeadlineState = { fired: false, sent: false, atMs: null };

  const onAbort = () => { aborted = true; };
  if (signal) {
    if (signal.aborted) aborted = true;
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  return await new Promise((resolve) => {
    let child;
    try {
      // v72-dshupgrade: resolve on every spawn; a pointer switched by
      // update-dsh.mjs applies to the next task without a gateway restart.
      const runtime = resolveDshBin();
      let command = runtime.bin;
      let commandArgs = args;
      let spawnEnv = env;
      let detached = false;
      if (sandboxDecision.enabled) {
        // The DSH runtime and its --patch overlays must stay readable inside
        // the mount namespace. Overlays outside DSH_HOME/tmp (notably the
        // gateway-generated connector patch under .data) are copied to a
        // per-run file in DSH_HOME/tmp, so .data itself stays fully hidden.
        const originalPatches = [resolvedPatchPath, modelProxyPatchPath, modelPatchPath, policyPatchPath, resolvedConnectorPatchPath, docsPatchPath, fsObservationPatchPath, streamBridgePatchPath]
          .filter((value) => typeof value === 'string' && value);
        const patchMap = new Map();
        for (const original of originalPatches) {
          if (!existsSync(original)) continue;
          const abs = path.resolve(original);
          if (isPathInsideOrEqual(path.resolve(DSH_TMP_DIR), abs)) continue;
          const copyName = `sandbox-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}-${path.basename(abs)}`;
          const copyPath = path.join(DSH_TMP_DIR, copyName);
          try {
            mkdirSync(DSH_TMP_DIR, { recursive: true, mode: 0o700 });
            writeFileSync(copyPath, readFileSync(abs), { mode: 0o600 });
            patchMap.set(original, copyPath);
            patchMap.set(abs, copyPath);
            sandboxPatchCopies.push(copyPath);
          } catch {
            // Keep the original path; the bind below may still work when the
            // file is not inside a hidden directory.
          }
        }
        const mappedArgs = patchMap.size > 0 ? args.map((value) => patchMap.get(value) ?? value) : args;
        const patchPaths = [...new Set(originalPatches.map((value) => patchMap.get(value) || value))];
        const bwrapArgs = buildDshSandboxArgs({
          workspace,
          projectRoot: path.resolve(mirrorConfig.root),
          dshHome: DSH_HOME,
          workspacesRoot: WORKSPACES_ROOT,
          runtimeBin: runtime.bin,
          nodeBin: mirrorConfig.nodeBin,
          patchPaths,
          sessionDir: dshSessionDirFor(workspace),
          sandboxHome: DSH_SANDBOX_HOME,
          veil: sandboxVeil,
          unshareNet,
          modelProxySocket: useModelRelay && modelProxy?.udsPath ? modelProxy.udsPath : '',
          modelRelayScript: useModelRelay ? MODEL_RELAY_SCRIPT : '',
        });
        command = sandboxDecision.binary;
        if (useModelRelay) {
          // v87-netns: relay is PID 1 of the sandbox's PID namespace; it keeps
          // the loopback TCP->UDS bridge alive while DSH runs as its child.
          commandArgs = [
            ...bwrapArgs,
            mirrorConfig.nodeBin,
            MODEL_RELAY_SANDBOX_SCRIPT,
            '--port', String(modelRelayPort()),
            '--uds', MODEL_PROXY_SANDBOX_SOCKET,
            '--',
            runtime.bin, ...mappedArgs,
          ];
        } else {
          commandArgs = [...bwrapArgs, runtime.bin, ...mappedArgs];
        }
        spawnEnv = {
          ...env,
          HOME: DSH_SANDBOX_HOME,
          TMPDIR: '/tmp',
          npm_config_cache: path.join(DSH_SANDBOX_HOME, '.npm'),
        };
        // New process group so SIGSTOP/SIGCONT/SIGTERM/SIGKILL reach bwrap's
        // PID-namespace child (node/DSH), not only the bwrap monitor process.
        detached = true;
      }
      child = spawn(command, commandArgs, {
        cwd: workspace,
        env: spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached,
      });
      if (sandboxDecision.enabled) child.__dshProcessGroup = true;
    } catch (e) {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ ...emptyResult(`SPAWN_FAILED: ${e.message}`), sessionId });
      return;
    }

    try {
      child.stdin.write(fullPrompt.slice(0, MAX_PROMPT_CHARS + MAX_PROMPT_PREFIX_CHARS), 'utf8');
      child.stdin.end();
    } catch {
      // Child may have exited early; exit handling reports it.
    }

    // v44-back P1-1: real pause/resume. The control handle parks the DSH child
    // with SIGSTOP and resumes it with SIGCONT; the hard timeout is suspended
    // while parked so a long pause never turns into a TIMEOUT kill.
    const control = opts.control && typeof opts.control === 'object' ? opts.control : null;
    let paused = false;
    let timer = null;
    let timerRemaining = timeout;
    let timerStartedAt = Date.now();
    let softTimer = null;
    let softTimerRemaining = softDeadlineMs;
    let softTimerStartedAt = Date.now();
    // v49-budget: the prompt is written and stdin is closed immediately because
    // DSH headless is one-shot (it reads stdin to EOF, runs a single turn, then
    // exits). There is no interactive follow-up channel; this helper only writes
    // if some future runner keeps stdin open, and reports false otherwise.
    const sendFollowup = (text) => {
      const message = typeof text === 'string' && text.trim() ? text.trim() : SOFT_DEADLINE_FOLLOWUP_TEXT;
      try {
        if (!child.stdin || !child.stdin.writable || child.stdin.writableEnded || child.stdin.destroyed) return false;
        child.stdin.write(`${message}\n`, 'utf8');
        return true;
      } catch {
        return false;
      }
    };
    const signalChild = (sig) => {
      if (!child || !child.pid) return false;
      // Sandboxed DSH runs in a new process group: signal the whole group so
      // the PID-namespace child (not just bwrap) is paused/resumed.
      if (child.__dshProcessGroup) {
        try { process.kill(-child.pid, sig); return true; } catch { /* fall through */ }
      }
      try { process.kill(child.pid, sig); return true; } catch { return false; }
    };
    const onSoftDeadline = () => {
      softTimer = null;
      if (settled) return;
      softDeadlineState = { fired: true, sent: false, atMs: Date.now() - startedAt };
      softDeadlineState.sent = sendFollowup(SOFT_DEADLINE_FOLLOWUP_TEXT);
      // v58-delivery: this is the runtime switch to delivery-only. The MCP
      // browser child sees `finalizing:true` on its next tool call and refuses
      // every browser_* call with a TIME_UP tool error, so the model is forced
      // to answer with the evidence it already has (no followup channel exists).
      deliveryState.finalizing = true;
      deliveryState.finalizingAt = Date.now();
      writeDeliveryState(deliveryStateFile, deliveryState);
      if (typeof opts.onSoftDeadline === 'function') {
        try {
          opts.onSoftDeadline({
            ...softDeadlineState,
            message: SOFT_DEADLINE_FOLLOWUP_TEXT,
            deliveryOnly: true,
            lastAgentText,
          });
        } catch { /* ignore */ }
      }
    };
    const armTimer = () => {
      if (settled) return;
      const now = Date.now();
      if (!timer && timerRemaining > 0) {
        timerStartedAt = now;
        timer = setTimeout(() => { timer = null; timedOut = true; killChild(child); }, timerRemaining);
        if (typeof timer.unref === 'function') timer.unref();
      }
      if (!softTimer && !softDeadlineState.fired && softTimerRemaining > 0) {
        softTimerStartedAt = now;
        softTimer = setTimeout(onSoftDeadline, softTimerRemaining);
        if (typeof softTimer.unref === 'function') softTimer.unref();
      }
    };
    const disarmTimer = () => {
      const now = Date.now();
      if (timer) {
        clearTimeout(timer);
        timer = null;
        timerRemaining = Math.max(0, timerRemaining - (now - timerStartedAt));
      }
      if (softTimer) {
        clearTimeout(softTimer);
        softTimer = null;
        softTimerRemaining = Math.max(0, softTimerRemaining - (now - softTimerStartedAt));
      }
    };
    const pauseRun = () => {
      if (settled || paused) return false;
      if (!signalChild('SIGSTOP')) return false;
      paused = true;
      disarmTimer();
      // Paused timers are suspended; clear the wall-clock deadlines so the
      // MCP child does not start refusing tools while the run is parked.
      deliveryState.paused = true;
      deliveryState.softDeadlineAt = null;
      deliveryState.hardDeadlineAt = null;
      writeDeliveryState(deliveryStateFile, deliveryState);
      if (control) control.paused = true;
      return true;
    };
    const resumeRun = () => {
      if (settled || !paused) return false;
      if (!signalChild('SIGCONT')) return false;
      paused = false;
      armTimer();
      const now = Date.now();
      deliveryState.paused = false;
      deliveryState.softDeadlineAt = deliveryState.finalizing ? null : now + softTimerRemaining;
      deliveryState.hardDeadlineAt = now + timerRemaining;
      writeDeliveryState(deliveryStateFile, deliveryState);
      if (control) control.paused = false;
      return true;
    };
    if (control) {
      control.child = child;
      control.pid = child.pid || null;
      control.isPaused = () => paused;
      control.alive = () => !settled;
      control.signal = signalChild;
      control.sendFollowup = sendFollowup;
      control.pause = pauseRun;
      control.resume = resumeRun;
      control.terminate = () => { paused = false; killChild(child); };
    }
    armTimer();
    if (aborted) killChild(child);
    // A pause requested before the child existed sticks: park it right away.
    if ((control && control.paused === true) || opts.startPaused === true) {
      if (control) control.paused = true;
      pauseRun();
    }

    // v109-stream: live delta pipeline. Deltas are transient UI events: they
    // are forwarded to onEvent() (coalesced for at most one short timer tick)
    // but never appended to `events` or finalText, so a long answer cannot
    // fill MAX_EVENTS and hide the final/error events, and the committed
    // snapshot stays the authoritative text.
    const deltaState = {
      kind: '',
      thoughtId: '',
      parts: [],
      size: 0,
      timer: null,
      bridgeReasoningActive: false,
      reasoningBlocks: new Map(), // thoughtId -> accumulated delta text
      lastReasoningId: '',
    };
    const rememberReasoning = (id, text) => {
      if (!id || !text) return;
      const next = `${deltaState.reasoningBlocks.get(id) || ''}${text}`;
      deltaState.reasoningBlocks.delete(id);
      deltaState.reasoningBlocks.set(id, next.slice(0, 200_000));
      while (deltaState.reasoningBlocks.size > 64) {
        const oldest = deltaState.reasoningBlocks.keys().next().value;
        if (oldest === undefined) break;
        deltaState.reasoningBlocks.delete(oldest);
      }
    };
    const matchReasoningId = (text) => {
      if (typeof text !== 'string' || !text) return '';
      let best = '';
      let bestLen = -1;
      for (const [id, block] of deltaState.reasoningBlocks) {
        if (!block) continue;
        const matches = block === text || block.startsWith(text) || text.startsWith(block);
        if (matches && block.length >= bestLen) {
          best = id;
          bestLen = block.length;
        }
      }
      if (!best) return '';
      // A committed snapshot consumes the block; a later stray delta must not
      // be able to rewrite it under the same id.
      deltaState.reasoningBlocks.delete(best);
      return best;
    };
    const flushPendingDeltas = () => {
      if (deltaState.timer) {
        clearTimeout(deltaState.timer);
        deltaState.timer = null;
      }
      if (!deltaState.kind || !deltaState.parts.length) {
        deltaState.kind = '';
        deltaState.thoughtId = '';
        deltaState.parts = [];
        deltaState.size = 0;
        return;
      }
      const kind = deltaState.kind;
      const thoughtId = deltaState.thoughtId;
      const text = deltaState.parts.join('');
      deltaState.kind = '';
      deltaState.thoughtId = '';
      deltaState.parts = [];
      deltaState.size = 0;
      if (!text) return;
      const event = {
        type: kind,
        text,
        delta: true,
        ...(thoughtId ? { thoughtId } : {}),
        sessionId,
      };
      if (typeof onEvent === 'function') {
        try { onEvent(event); } catch { /* broken consumer must not kill the run */ }
      }
    };
    const queueDelta = (kind, text, thoughtId = '') => {
      if (!text) return;
      if (deltaState.kind && (deltaState.kind !== kind || deltaState.thoughtId !== thoughtId)) {
        flushPendingDeltas();
      }
      if (!deltaState.kind) {
        deltaState.kind = kind;
        deltaState.thoughtId = thoughtId;
      }
      deltaState.parts.push(text);
      deltaState.size += text.length;
      if (deltaState.size >= 2048) {
        flushPendingDeltas();
        return;
      }
      if (!deltaState.timer) {
        deltaState.timer = setTimeout(() => {
          deltaState.timer = null;
          flushPendingDeltas();
        }, 40);
        if (typeof deltaState.timer.unref === 'function') deltaState.timer.unref();
      }
    };
    // stderr reasoning is only present when DSH is NOT run with --json; when a
    // future runtime emits it anyway, prefer the stdout bridge (already active)
    // and ignore the duplicate channel. Ordinary stderr logs never become text.
    const reasoningParser = createReasoningStderrParser({
      onDelta: ({ text, thoughtId }) => {
        if (!text || deltaState.bridgeReasoningActive) return;
        if (thoughtId) deltaState.lastReasoningId = thoughtId;
        rememberReasoning(thoughtId, text);
        queueDelta('thinking', text, thoughtId);
      },
    });

    const ingest = (event) => {
      if (!event || typeof event !== 'object') return;
      if ((event.type === 'session' || event.type === 'final') && event.sessionId) {
        sessionId = event.sessionId;
      }
      const enriched = { ...event, sessionId: event.sessionId || sessionId };

      // v109-stream: the assistant-stream bridge writes {type,text,delta:true}
      // lines to stdout. Forward them without touching the durable capture.
      if (enriched.delta === true && (enriched.type === 'text' || enriched.type === 'thinking')) {
        const text = typeof enriched.text === 'string' ? enriched.text : '';
        if (!text) return;
        if (enriched.type === 'thinking') {
          deltaState.bridgeReasoningActive = true;
          const block = Number(enriched.block);
          const thoughtId = Number.isFinite(block) && block > 0
            ? `bridge-r${block}`
            : (deltaState.lastReasoningId || 'bridge-r1');
          deltaState.lastReasoningId = thoughtId;
          rememberReasoning(thoughtId, text);
          queueDelta('thinking', text, thoughtId);
        } else {
          queueDelta('text', text, '');
        }
        return;
      }

      // A committed/snapshot event is ordered after every delta that preceded
      // it, so flush the coalesced tail before forwarding it.
      flushPendingDeltas();

      // Pair the committed reasoning snapshot with the block that produced its
      // streamed deltas (prefix match tolerates DSH's 8 KiB snapshot cap), so
      // the snapshot replaces the live thought instead of duplicating it.
      if (enriched.type === 'thinking' && typeof enriched.text === 'string') {
        const matched = matchReasoningId(enriched.text);
        if (matched) enriched.thoughtId = matched;
        else if (deltaState.lastReasoningId) enriched.thoughtId = deltaState.lastReasoningId;
      }

      if (events.length < MAX_EVENTS) events.push(enriched);
      if (enriched.type === 'text' && typeof enriched.text === 'string') {
        finalText += enriched.text;
        if (enriched.text.trim()) lastAgentText = enriched.text;
      }
      if (enriched.type === 'final') {
        reason = enriched.reason ?? null;
        if (typeof enriched.text === 'string' && enriched.text) finalText = enriched.text;
      }
      if (typeof onEvent === 'function') {
        try { onEvent(enriched); } catch { /* broken consumer must not kill the run */ }
      }
    };

    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        try { ingest(JSON.parse(line)); } catch { /* ignore malformed NDJSON line */ }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr = (stderr + chunk).slice(0, MAX_STDERR_CHARS);
      // v109-stream: stream the reasoning projection when a runtime emits it
      // (plain mode / future versions); never let parsing break the run.
      try { reasoningParser.push(chunk); } catch { /* ignore parser failure */ }
    });
    child.on('error', (e) => {
      stderr = (stderr + `\nspawn error: ${e.message}`).slice(0, MAX_STDERR_CHARS);
    });

    const abortTimer = setInterval(() => { if (aborted && !settled) killChild(child); }, 200);
    if (typeof abortTimer.unref === 'function') abortTimer.unref();

    child.on('close', (code) => {
      disarmTimer();
      clearInterval(abortTimer);
      if (control) {
        control.paused = false;
        control.child = null;
        control.pid = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      // v109-stream: drain the reasoning parser and the coalesced delta tail
      // before the final snapshot/tail is ingested, so the UI always receives
      // deltas first and the committed snapshot last.
      try { reasoningParser.end(); } catch { /* ignore parser failure */ }
      flushPendingDeltas();

      if (buffer.trim()) {
        try { ingest(JSON.parse(buffer)); } catch { /* ignore malformed tail */ }
      }

      const errorEvent = events.find((e) => e.type === 'error');
      const finalEvent = events.find((e) => e.type === 'final');
      const completed = reason && typeof reason === 'object' && reason.kind === 'completed';
      // v4.2: a transient error event (recoverable browser/tool error) must not
      // fail a run that DSH otherwise completed. The error is still surfaced
      // through onEvent(); only a non-completed final reason is authoritative.
      const fatalErrorEvent = errorEvent && !isRecoverableEventError(errorEvent) ? errorEvent : null;
      const ok = code === 0 && Boolean(finalEvent) && Boolean(completed) && !timedOut && !aborted;
      // v87-netns fail-closed: the relay exits with 86 and prints this marker
      // when it cannot listen or the model proxy UDS is unreachable.
      const relayFailed = useModelRelay
        && (code === MODEL_RELAY_FAIL_EXIT || stderr.includes(MODEL_RELAY_FAIL_MARKER));
      let error;
      if (timedOut) error = `TIMEOUT after ${timeout}ms`;
      else if (aborted) error = 'ABORTED';
      else if (relayFailed) error = 'DSH_MODEL_PROXY_UNAVAILABLE: sandbox model relay failed';
      else if (fatalErrorEvent) error = String(fatalErrorEvent.message || 'DSH_ERROR');
      else if (!ok) error = code === 0 ? 'NO_COMPLETED_FINAL' : `DSH_EXIT_${code}`;

      // v49-budget: when the hard timeout (or a cancel) kills DSH mid-turn it
      // never emits a `final` event. Preserve the last assistant text as the
      // partial answer instead of an empty string or the concatenation of
      // every earlier progress message (v48 postmortem: only step-1's opening
      // line survived). A genuine `final` event's text always wins.
      const finalEventText = finalEvent && typeof finalEvent.text === 'string' ? finalEvent.text : '';
      if (!finalEventText && (timedOut || aborted) && lastAgentText) {
        finalText = lastAgentText;
      }

      // v58-delivery: a run that crossed the soft deadline is reported as a
      // budget hit. If DSH still emitted a completed final answer in the
      // remaining window, ok stays true but partial=true and budgetHit='time'
      // (it was delivered in delivery-only mode). If the hard timeout killed
      // it, ok is already false and finalText is the last assistant text.
      const budgetHit = softDeadlineState.fired || timedOut ? 'time' : null;
      const hasPartialText = typeof finalText === 'string' && finalText.trim().length > 0;
      const partial = Boolean(budgetHit) && hasPartialText;
      const deliveryOnly = {
        entered: Boolean(softDeadlineState.fired),
        finalizing: Boolean(softDeadlineState.fired || timedOut),
        atMs: softDeadlineState.fired ? softDeadlineState.atMs : null,
        budgetHit,
      };
      resolve({
        ok,
        success: ok,
        sessionId,
        finalText,
        reason: reason ?? null,
        events,
        ...(error ? { error } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        softDeadline: softDeadlineState,
        budgetHit,
        partial,
        deliveryOnly,
        ...(stderr && !ok ? { stderr } : {}),
        durationMs: Date.now() - startedAt,
        ...(mkdirError ? { workspaceError: mkdirError.message } : {}),
      });
    });
  }).finally(() => {
    cleanupModelProxy();
    cleanupModelPatch();
    cleanupDefaultPatch();
    cleanupDocsPatch();
    cleanupFsObservationPatch();
    cleanupPolicyPatch();
    cleanupStreamBridgePatch();
    cleanupConnectorPatchCopy();
    cleanupDeliveryState();
    for (const copy of sandboxPatchCopies) {
      try { rmSync(copy, { force: true }); } catch { /* best effort */ }
    }
    cleanupVeil();
  });
}

function killChild(child) {
  const send = (sig) => {
    // Sandboxed runs use a dedicated process group (see spawn); bwrap itself
    // is only the monitor, so signals must reach the whole group.
    if (child.__dshProcessGroup && child.pid) {
      try { process.kill(-child.pid, sig); return true; } catch { /* group gone */ }
    }
    try { child.kill(sig); return true; } catch { return false; }
  };
  const alreadyKilled = Boolean(child.killed);
  // A SIGSTOPped child would leave SIGTERM pending forever; wake it first.
  send('SIGCONT');
  if (!alreadyKilled) send('SIGTERM');
  const t = setTimeout(() => {
    send('SIGKILL');
  }, 1000);
  if (typeof t.unref === 'function') t.unref();
}

export default runAgentTask;
