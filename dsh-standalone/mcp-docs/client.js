// client.js — gateway transport for the MCP docs server.
//
// Responsibilities:
//   * talk to mirror-gateway's docs routes over the task-scoped Unix socket
//     (`MUSE_MCP_SOCKET` + `X-Mirror-Token`, v82 pattern) and fall back to the
//     loopback HTTP API only when the socket/token pair is unavailable
//     (offline tests / non-netns development; inside the DSH sandbox the
//     network is unshared so the Unix socket is the ONLY working transport);
//   * map the four doc tools onto the gateway's internal docs routes:
//       GET  /internal/docs/list
//       GET  /internal/docs/:docId
//       GET  /internal/docs/:docId/changes?since=N
//       POST /internal/docs/:docId/edits
//     (`doc_edit` never applies edits locally: uniqueness, atomicity and
//     compare-and-swap all happen inside the gateway's per-doc lock);
//   * keep credentials in process memory only: never log a token, never put
//     one in an error message or a returned value;
//   * bounded retries for idempotent reads only. Writes (edits) are NEVER
//     retried automatically — the gateway does not deduplicate them for us,
//     and a stale base must surface as STALE_REVISION, not be replayed.
//
// Zero dependencies; Node ESM (node:* builtins only).

import http from 'node:http';
import { randomUUID } from 'node:crypto';

function clampEnvInt(raw, fallback, min, max) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback;
}

const GATEWAY_URL = (process.env.MIRROR_GATEWAY_URL || 'http://127.0.0.1:8790').replace(/\/+$/, '');
const MCP_SOCKET = typeof process.env.MUSE_MCP_SOCKET === 'string' ? process.env.MUSE_MCP_SOCKET.trim() : '';
const MCP_TOKEN = typeof process.env.MUSE_MCP_TOKEN === 'string' ? process.env.MUSE_MCP_TOKEN.trim() : '';
// Socket + token is the primary (and sandbox-only) transport. Without the pair
// we fall back to loopback HTTP identity headers (X-User-Id / X-Tenant-Id /
// X-Conversation-Id) — exactly the existing MCP-browser offline/fake-test mode.
const USE_SOCKET = Boolean(MCP_SOCKET && MCP_TOKEN);

const REQUEST_TIMEOUT_MS = clampEnvInt(process.env.MCP_GATEWAY_TIMEOUT_MS, 30_000, 1_000, 120_000);

// v84-tools style bounded retry policy: idempotent reads only.
export const HTTP_RETRY_POLICY = Object.freeze({
  maxRetries: 2,
  backoffMs: Object.freeze([300, 900]),
  totalRetryWindowMs: 3000,
});
const RETRYABLE_HTTP_STATUSES = new Set([408, 502, 503, 504]);

const MUSE_TASK_ID = typeof process.env.MUSE_TASK_ID === 'string' ? process.env.MUSE_TASK_ID.trim() : '';
const MUSE_CONVERSATION_ID = typeof process.env.MUSE_CONVERSATION_ID === 'string'
  ? process.env.MUSE_CONVERSATION_ID.trim()
  : '';

// Identity headers are never credentials. They let the TCP fallback scope the
// request and let the socket path assert the same identity as the token; the
// gateway overwrites them from the token after validating consistency.
const IDENTITY_HEADERS = Object.freeze({
  ...(process.env.MUSE_USER_ID ? { 'X-User-Id': process.env.MUSE_USER_ID } : {}),
  ...(process.env.MUSE_TENANT_ID ? { 'X-Tenant-Id': process.env.MUSE_TENANT_ID } : {}),
  ...(MUSE_CONVERSATION_ID ? { 'X-Conversation-Id': MUSE_CONVERSATION_ID } : {}),
  ...(MUSE_TASK_ID ? { 'X-Task-Id': MUSE_TASK_ID } : {}),
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Error raised by the docs gateway transport. `code` is the gateway's error
 * code (e.g. STALE_REVISION / NO_MATCH / DOC_NOT_FOUND) or a transport code
 * (TIMEOUT / GATEWAY_UNAVAILABLE). `details` is the parsed gateway JSON body
 * (for HTTP failures) and is consumed by server.js to build the MCP envelope.
 */
export class DocsGatewayError extends Error {
  constructor(message, { code = 'GATEWAY_ERROR', status = 0, details } = {}) {
    super(message);
    this.name = 'DocsGatewayError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.retryable = typeof details?.retryable === 'boolean' ? details.retryable : undefined;
    this.hint = typeof details?.hint === 'string' ? details.hint : undefined;
  }
}

// ---------------------------------------------------------------------------
// Low-level transport
// ---------------------------------------------------------------------------

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Minimal HTTP-over-Unix-socket GET/POST. Returns the same surface request()
// uses from fetch: { ok, status, text() }.
function socketRequest({ method, path: requestPath, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = http.request(
      {
        socketPath: MCP_SOCKET,
        path: requestPath,
        method,
        headers: { ...headers, 'X-Mirror-Token': MCP_TOKEN },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const status = res.statusCode || 0;
          finish(resolve, {
            ok: status >= 200 && status < 300,
            status,
            text: async () => Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (error) => finish(reject, error));
      },
    );
    req.setTimeout(timeoutMs || REQUEST_TIMEOUT_MS, () => {
      const error = new Error('timeout');
      error.name = 'TimeoutError';
      req.destroy(error);
    });
    req.on('error', (error) => finish(reject, error));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function statusFallbackCode(status) {
  switch (status) {
    case 400: return 'INVALID_ARGUMENT';
    case 401: return 'FORBIDDEN';
    case 403: return 'FORBIDDEN';
    case 404: return 'DOC_NOT_FOUND';
    case 405: return 'INVALID_ARGUMENT';
    case 409: return 'CONFLICT';
    case 413: return 'CONTENT_TOO_LARGE';
    case 415: return 'UNSUPPORTED_DOCUMENT';
    case 429: return 'RATE_LIMITED';
    case 500: return 'INTERNAL';
    case 502:
    case 503: return 'GATEWAY_UNAVAILABLE';
    case 504: return 'TIMEOUT';
    default: return status >= 500 ? 'INTERNAL' : `HTTP_${status}`;
  }
}

function scrubMessageText(text) {
  return String(text ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/X-Mirror-Token\s*[:=]\s*\S+/gi, 'X-Mirror-Token: [redacted]')
    .slice(0, 1000);
}

async function request(method, requestPath, {
  body,
  idempotent = false,
  timeoutMs,
} = {}) {
  const baseTimeoutMs = timeoutMs || REQUEST_TIMEOUT_MS;
  const logicalRequestId = `docs-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const target = USE_SOCKET
    ? 'mirror-gateway docs socket'
    : `mirror-gateway docs（${GATEWAY_URL}）`;
  let retries = 0;
  let retryStartedAt = 0;
  let lastTransientError = null;

  const scheduleTransientRetry = async () => {
    if (!idempotent || retries >= HTTP_RETRY_POLICY.maxRetries) return false;
    const delay = HTTP_RETRY_POLICY.backoffMs[retries]
      ?? HTTP_RETRY_POLICY.backoffMs[HTTP_RETRY_POLICY.backoffMs.length - 1];
    if (!retryStartedAt) retryStartedAt = Date.now();
    const spent = Date.now() - retryStartedAt;
    if (spent + delay >= HTTP_RETRY_POLICY.totalRetryWindowMs) return false;
    await sleepMs(delay);
    retries += 1;
    return true;
  };

  for (;;) {
    let attemptTimeoutMs = baseTimeoutMs;
    if (retries > 0) {
      const remaining = HTTP_RETRY_POLICY.totalRetryWindowMs - (Date.now() - retryStartedAt);
      if (remaining <= 0) {
        throw lastTransientError || new DocsGatewayError('文档网关请求重试失败', { code: 'TIMEOUT' });
      }
      attemptTimeoutMs = Math.max(200, Math.min(baseTimeoutMs, remaining));
    }
    const headers = {
      Accept: 'application/json',
      'X-Request-Id': logicalRequestId,
      ...IDENTITY_HEADERS,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      if (USE_SOCKET) {
        response = await socketRequest({
          method,
          path: requestPath,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          timeoutMs: attemptTimeoutMs,
        });
      } else {
        response = await fetch(GATEWAY_URL + requestPath, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(attemptTimeoutMs),
        });
      }
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const detail = timedOut ? '请求超时' : scrubMessageText(error?.message || '网络错误');
      const failure = new DocsGatewayError(`无法连接 ${target}：${detail}`, {
        code: timedOut ? 'TIMEOUT' : 'GATEWAY_UNAVAILABLE',
      });
      lastTransientError = failure;
      if (await scheduleTransientRetry()) continue;
      throw failure;
    }

    let data;
    try {
      const text = await response.text();
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }
    if (!response.ok) {
      const code = typeof data?.error === 'string' && data.error
        ? data.error
        : statusFallbackCode(response.status);
      const rawMessage = typeof data?.message === 'string' && data.message
        ? data.message
        : `网关返回 HTTP ${response.status}`;
      const failure = new DocsGatewayError(scrubMessageText(rawMessage), {
        code,
        status: response.status,
        details: data && typeof data === 'object' ? data : undefined,
      });
      if (RETRYABLE_HTTP_STATUSES.has(response.status)) {
        lastTransientError = failure;
        if (await scheduleTransientRetry()) continue;
      }
      throw failure;
    }
    if (data && typeof data === 'object' && data.ok === false) {
      const code = typeof data.error === 'string' && data.error ? data.error : 'INTERNAL';
      throw new DocsGatewayError(
        scrubMessageText(typeof data.message === 'string' ? data.message : '文档网关返回失败'),
        { code, status: response.status, details: data },
      );
    }
    return data && typeof data === 'object' ? data : {};
  }
}

// ---------------------------------------------------------------------------
// Route mapping
// ---------------------------------------------------------------------------

// The gateway serves the AI-only docs routes on the MCP socket at
// /internal/docs/* and the user HTTP API at /api/mirror/docs/*. Only the
// socket path is allowed to write AI edits (actor=ai + task binding enforced
// there); the TCP fallback is read-only in practice and is for offline tests.
function basePath() {
  return USE_SOCKET ? '/internal/docs' : '/api/mirror/docs';
}

function listPath() {
  return USE_SOCKET ? '/internal/docs/list' : '/api/mirror/docs';
}

function docPath(docId) {
  return `${basePath()}/${encodeURIComponent(docId)}`;
}

function changesPath(docId, since) {
  const path = `${docPath(docId)}/changes`;
  if (since === undefined || since === null) return path;
  return `${path}?since=${encodeURIComponent(String(since))}`;
}

function editsPath(docId) {
  return `${docPath(docId)}/edits`;
}

// ---------------------------------------------------------------------------
// Public gateway operations
// ---------------------------------------------------------------------------

/** List the current conversation's workspace documents. Read-only. */
export async function listDocs() {
  const data = await request('GET', listPath(), { idempotent: true });
  return data;
}

/**
 * Resolve a workspace-relative POSIX path to its docId (and list metadata).
 * The gateway computes docId = 'doc_' + sha256(tenant\0user\0conversation\0relPath)[:16];
 * listing is the authoritative path->docId mapping because it also tells us
 * whether the document is tracked / editable / a PDF.
 */
export async function resolveDocByPath(relPath) {
  const data = await listDocs();
  const docs = Array.isArray(data?.docs) ? data.docs : [];
  const hit = docs.find((doc) => doc && (doc.relPath === relPath || doc.path === relPath));
  if (!hit) {
    throw new DocsGatewayError('当前会话 workspace 中不存在该文档（或类型不支持）', {
      code: 'DOC_NOT_FOUND',
      status: 404,
    });
  }
  if (typeof hit.docId !== 'string' || !hit.docId) {
    throw new DocsGatewayError('文档列表缺少 docId', { code: 'INTERNAL' });
  }
  return hit;
}

/**
 * Read a document by resolved docId. On the MCP socket the gateway reconciles
 * the workspace file, builds `changesSinceLastRead` from the AI's previous
 * seenRevision, and only advances seenRevision after a successful read.
 * Read-only (bounded retries allowed).
 */
export async function readDocById(docId) {
  return request('GET', docPath(docId), { idempotent: true });
}

/** List revisions in (sinceRevision, head]; omitted since = the AI's seenRevision. */
export async function changesByDocId(docId, sinceRevision) {
  return request('GET', changesPath(docId, sinceRevision), { idempotent: true });
}

/**
 * Submit anchored edits by resolved docId (never applied locally). This is a
 * write: no automatic retry. `body` must contain baseRevision + edits (+
 * optional summary/clientEditId); actor/actorTaskId are forced server-side.
 */
export async function editByDocId(docId, body) {
  return request('POST', editsPath(docId), {
    body,
    idempotent: false,
  });
}

export async function readDocByPath(relPath) {
  const item = await resolveDocByPath(relPath);
  const data = await readDocById(item.docId);
  return { item, data };
}

export async function changesByPath(relPath, sinceRevision) {
  const item = await resolveDocByPath(relPath);
  const data = await changesByDocId(item.docId, sinceRevision);
  return { item, data };
}

export async function editByPath(relPath, body) {
  const item = await resolveDocByPath(relPath);
  const data = await editByDocId(item.docId, body);
  return { item, data };
}

// Diagnostics only: booleans, never the token/socket value itself.
export const gatewayInfo = Object.freeze({
  transport: USE_SOCKET ? 'unix-socket' : 'tcp',
  socketConfigured: Boolean(MCP_SOCKET),
  tokenConfigured: Boolean(MCP_TOKEN),
  gatewayUrl: GATEWAY_URL,
});
