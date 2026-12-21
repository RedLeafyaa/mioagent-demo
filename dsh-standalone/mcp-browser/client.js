// client.js — gateway transport for the MCP browser server.
//
// Responsibilities:
//   * wrap every HTTP call to mirror-gateway (fetch, zero dependencies);
//   * keep session tokens ONLY in this process's memory (never logged, never
//     returned to the model); one process serves one DSH user/session, so the
//     map is naturally isolated from other processes;
//   * validate navigation URLs with the same rules as the gateway's
//     input-validator.js (http(s) only; reject loopback / RFC1918 / link-local
//     / CGNAT / cloud-metadata / IPv6-private, including DNS rebinding).
//
// This file never writes a token to stdout/stderr and never includes one in a
// returned value. The model only ever sees sessionId / wsPath / status.

import net from 'node:net';
import http from 'node:http';
import dns from 'node:dns/promises';
import { randomUUID } from 'node:crypto';

const GATEWAY_URL = (process.env.MIRROR_GATEWAY_URL || 'http://127.0.0.1:8790').replace(/\/+$/, '');
// v82-gateway-auth: when launched by agent-core inside the task sandbox the MCP
// child talks to the gateway over a filesystem Unix socket with a task-scoped
// capability token (MUSE_MCP_TOKEN -> X-Mirror-Token). No MUSE_MCP_SOCKET
// keeps the legacy fetch + X-User-Id path used by offline/fake tests.
const MCP_SOCKET = typeof process.env.MUSE_MCP_SOCKET === 'string' ? process.env.MUSE_MCP_SOCKET.trim() : '';
const MCP_TOKEN = typeof process.env.MUSE_MCP_TOKEN === 'string' ? process.env.MUSE_MCP_TOKEN.trim() : '';
// Optional override Bearer token for the internal /internal/browser/* endpoints.
// When absent, the per-session token captured at session creation is used.
const INTERNAL_TOKEN = typeof process.env.MIRROR_TOKEN === 'string' && process.env.MIRROR_TOKEN
  ? process.env.MIRROR_TOKEN
  : '';

const REQUEST_TIMEOUT_MS = clampEnvInt(process.env.MCP_GATEWAY_TIMEOUT_MS, 30_000, 1_000, 120_000);
// v79 script sandbox: open/run can block while a human reviews an approval card
// (gateway approval TTL is ~5 min). open timeout >= approval wait + margin; run
// timeout >= approval wait + max run (120s) + margin. The DSH client's
// toolCallTimeoutMs (mcp-browser.patch.yml) must also cover these — see README.
const SCRIPT_SANDBOX_OPEN_TIMEOUT_MS = clampEnvInt(process.env.MCP_SCRIPT_SANDBOX_OPEN_TIMEOUT_MS, 320_000, 30_000, 600_000);
const SCRIPT_SANDBOX_RUN_TIMEOUT_MS = clampEnvInt(process.env.MCP_SCRIPT_SANDBOX_RUN_TIMEOUT_MS, 460_000, 60_000, 900_000);
const SCRIPT_SANDBOX_CLOSE_TIMEOUT_MS = clampEnvInt(process.env.MCP_SCRIPT_SANDBOX_CLOSE_TIMEOUT_MS, 30_000, 1_000, 120_000);
const MAX_URL_LENGTH = 4096;
const DNS_TIMEOUT_MS = 12_000; // v105: WSL resolver needs ~8s cold; 3s was false timeout
// v55: browser_session_open no longer returns `status:"starting"` and lets the
// model hit the same failing URL again. After acquire it waits for the initial
// navigation (or polls readiness when no initialUrl was given) for at most
// this long, then reports ready / navigation_failed / navigation_timeout.
const SESSION_OPEN_WAIT_MS = clampEnvInt(process.env.MCP_SESSION_OPEN_WAIT_MS, 8000, 500, 30_000);
const READY_POLL_INTERVAL_MS = 150;
const READY_MIN_SETTLE_MS = 150;

// v84-tools: bounded transport retry policy (see TOOL-CONTRACT.md).
// Only *idempotent/read-only* gateway calls are retried. Side-effect calls
// (sandbox/acquire, navigate, script-sandbox/open|run|close, session DELETE)
// are never retried because the gateway does not implement idempotency keys
// for them; a retried approval/create/run could duplicate a side effect.
// Retry phase wall-clock is bounded: backoff sleeps + retry attempts together
// stay under totalRetryWindowMs (the initial attempt keeps its own timeout).
export const HTTP_RETRY_POLICY = Object.freeze({
  maxRetries: 2,
  backoffMs: Object.freeze([300, 900]),
  totalRetryWindowMs: 3000,
});
const RETRYABLE_HTTP_STATUSES = new Set([408, 502, 503, 504]);

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampEnvInt(raw, fallback, min, max) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class GatewayError extends Error {
  constructor(message, { code = 'GATEWAY_ERROR', status = 0, details } = {}) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// In-process session token store (sessionId -> token). Never serialized.
// ---------------------------------------------------------------------------

const sessionTokens = new Map();
let lastSessionId = '';

// The gateway may hand its already-created browser session to this MCP child
// via process env (token is process-local only, never logged or returned to
// the model). This lets the agent reuse the session it is already streaming
// instead of burning the MAX_SESSIONS limit by opening duplicates.
const INJECTED_SESSION_ID = process.env.MUSE_BROWSER_SESSION_ID || '';
const INJECTED_SESSION_TOKEN = process.env.MUSE_BROWSER_SESSION_TOKEN || '';
if (INJECTED_SESSION_ID) {
  rememberSession(INJECTED_SESSION_ID, INJECTED_SESSION_TOKEN);
}

// v64 (P1-2): the task this MCP child belongs to. The gateway revokes pending
// sandbox approvals when the task ends/cancels, so acquire must carry it.
const MUSE_TASK_ID = typeof process.env.MUSE_TASK_ID === 'string'
  ? process.env.MUSE_TASK_ID.trim()
  : '';
const MUSE_CONVERSATION_ID = typeof process.env.MUSE_CONVERSATION_ID === 'string'
  ? process.env.MUSE_CONVERSATION_ID.trim()
  : '';

// v79 script sandbox: optional subagent attribution. The gateway's SandboxRegistry
// key ignores subagentId (child shares the parent conversation sandbox); this is
// audit/display metadata only.
const MUSE_SUBAGENT_ID = typeof process.env.MUSE_SUBAGENT_ID === 'string'
  ? process.env.MUSE_SUBAGENT_ID.trim()
  : '';

// v3.2 tool-level sandbox: the acting identity (forwarded from agent-core via
// mcp-browser.patch.yml env) is sent as X-User-Id / X-Tenant-Id /
// X-Conversation-Id so the gateway can scope the approval request and reuse a
// live sandbox. These are identity headers, never credentials.
// v79: script sandbox routes also identify the task via X-Task-Id.
const IDENTITY_HEADERS = Object.freeze({
  ...(process.env.MUSE_USER_ID ? { 'X-User-Id': process.env.MUSE_USER_ID } : {}),
  ...(process.env.MUSE_TENANT_ID ? { 'X-Tenant-Id': process.env.MUSE_TENANT_ID } : {}),
  ...(process.env.MUSE_CONVERSATION_ID ? { 'X-Conversation-Id': process.env.MUSE_CONVERSATION_ID } : {}),
  ...(MUSE_TASK_ID ? { 'X-Task-Id': MUSE_TASK_ID } : {}),
});

export function rememberSession(sessionId, token) {
  if (typeof sessionId === 'string' && sessionId) {
    sessionTokens.set(sessionId, typeof token === 'string' ? token : '');
    lastSessionId = sessionId;
  }
}

export function forgetSession(sessionId) {
  if (typeof sessionId === 'string' && sessionId) {
    sessionTokens.delete(sessionId);
    if (lastSessionId === sessionId) {
      lastSessionId = [...sessionTokens.keys()].pop() || '';
    }
  }
}

export function hasSession(sessionId) {
  return typeof sessionId === 'string' && sessionId && sessionTokens.has(sessionId);
}

// Resolve the session a tool should act on: explicit id, else this process's
// most recently opened session. A single MCP process is bound to one DSH
// user/session, so this is safe and keeps the tools ergonomic for the model.
export function resolveSessionId(explicit) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  if (lastSessionId) return lastSessionId;
  throw new GatewayError('没有可用的浏览器会话，请先调用 browser_session_open', {
    code: 'NO_SESSION',
  });
}

function tokenFor(sessionId) {
  return sessionTokens.get(sessionId) || '';
}

function authHeaders(sessionId, { internal = false, identity = false } = {}) {
  const headers = {};
  // For internal endpoints prefer the configured shared internal token; fall
  // back to the session token. Both stay in memory only.
  const token = internal && INTERNAL_TOKEN ? INTERNAL_TOKEN : tokenFor(sessionId);
  if (token) headers.Authorization = `Bearer ${token}`;
  if (identity) Object.assign(headers, IDENTITY_HEADERS);
  return headers;
}

// ---------------------------------------------------------------------------
// Low-level transport (HTTP fetch, or Unix socket when MUSE_MCP_SOCKET is set)
// ---------------------------------------------------------------------------

// Minimal HTTP-over-Unix-socket POST/GET. Returns the same surface request()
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
        headers: { ...headers, ...(MCP_TOKEN ? { 'X-Mirror-Token': MCP_TOKEN } : {}) },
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

// v4.2: a browser task can outlive the 300s session token TTL. The gateway
// exposes a renewal endpoint that accepts an HMAC-valid but EXPIRED token, so
// renew transparently and retry once. Without this, long agent runs drown in
// TOKEN_EXPIRED tool errors (exactly what the Macau ticket task hit).
async function renewSessionToken(sessionId) {
  if (!sessionId || !sessionTokens.has(sessionId)) return false;
  const expired = tokenFor(sessionId);
  if (!expired) return false;
  try {
    const data = await request(
      'POST',
      `/api/mirror/sessions/${encodeURIComponent(sessionId)}/token`,
      { sessionId, noRenewal: true, timeoutMs: REQUEST_TIMEOUT_MS },
    );
    if (data?.ok !== true || typeof data.token !== 'string') return false;
    rememberSession(sessionId, data.token);
    return true;
  } catch {
    return false;
  }
}

function isTokenExpired(response, data) {
  if (response.status === 401 && data?.error === 'UNAUTHORIZED') {
    // Some proxies normalize the code; still treat 401 as expiry when the
    // message names it, otherwise let the normal error path handle it.
    return /token/i.test(String(data?.message || ''));
  }
  return response.status === 401 && data?.error === 'TOKEN_EXPIRED';
}

async function request(method, path, {
  body,
  sessionId,
  internal = false,
  identity = false,
  timeoutMs,
  noRenewal = false,
  idempotent = false,
  requestId,
} = {}) {
  const url = GATEWAY_URL + path;
  const baseTimeoutMs = timeoutMs || REQUEST_TIMEOUT_MS;
  // v84-tools: one logical request id, reused by every attempt (token-renewal
  // replay + transient retries). It travels as X-Request-Id so the gateway can
  // correlate/deduplicate safe replays. Side-effect calls are never retried.
  const logicalRequestId = requestId || `mcp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const target = MCP_SOCKET ? `mirror-gateway socket（${MCP_SOCKET}）` : `mirror-gateway（${GATEWAY_URL}）`;
  let renewed = false;
  let retries = 0;
  let retryStartedAt = 0;
  let lastTransientError = null;

  const scheduleTransientRetry = async () => {
    if (!idempotent || retries >= HTTP_RETRY_POLICY.maxRetries) return false;
    const delay = HTTP_RETRY_POLICY.backoffMs[retries]
      ?? HTTP_RETRY_POLICY.backoffMs[HTTP_RETRY_POLICY.backoffMs.length - 1];
    if (!retryStartedAt) retryStartedAt = Date.now();
    const spent = Date.now() - retryStartedAt;
    // Backoff plus retry attempts must fit inside the retry window.
    if (spent + delay >= HTTP_RETRY_POLICY.totalRetryWindowMs) return false;
    await sleepMs(delay);
    retries += 1;
    return true;
  };

  for (;;) {
    let attemptTimeoutMs = baseTimeoutMs;
    if (retries > 0) {
      // Bound the retry phase's wall clock: a retry attempt never gets more
      // timeout than what is left of totalRetryWindowMs.
      const remaining = HTTP_RETRY_POLICY.totalRetryWindowMs - (Date.now() - retryStartedAt);
      if (remaining <= 0) {
        throw lastTransientError
          || new GatewayError('网关请求重试失败', { code: 'TIMEOUT' });
      }
      attemptTimeoutMs = Math.max(200, Math.min(baseTimeoutMs, remaining));
    }
    const headers = {
      Accept: 'application/json',
      'X-Request-Id': logicalRequestId,
      ...authHeaders(sessionId || '', { internal, identity }),
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      if (MCP_SOCKET) {
        response = await socketRequest({
          method,
          path,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          timeoutMs: attemptTimeoutMs,
        });
      } else {
        response = await fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          // sandbox/acquire waits for a human decision (up to 5 min); allow a
          // per-call timeout override instead of the default 30s tool timeout.
          signal: AbortSignal.timeout(attemptTimeoutMs),
        });
      }
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const detail = timedOut ? '请求超时' : (error?.message || '网络错误');
      const failure = new GatewayError(`无法连接 ${target}：${detail}`, {
        code: timedOut ? 'TIMEOUT' : 'GATEWAY_UNREACHABLE',
        details: { stage: 'transport', timeoutMs: attemptTimeoutMs, retries },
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
      if (!renewed && !noRenewal && sessionId && isTokenExpired(response, data)) {
        renewed = true;
        if (await renewSessionToken(sessionId)) continue;
      }
      const code = data?.error || `HTTP_${response.status}`;
      const message = data?.message || `网关返回 HTTP ${response.status}`;
      const failure = new GatewayError(`网关错误 ${code}：${message}`, {
        code,
        status: response.status,
        details: data,
      });
      // Only transient gateway statuses on read-only/idempotent calls are
      // retried. 4xx business errors (403 SANDBOX_DENIED, 409, 400 INVALID_*,
      // 200 body {ok:false,error:STALE_REF}, ...) are never retried.
      if (RETRYABLE_HTTP_STATUSES.has(response.status)) {
        lastTransientError = failure;
        if (await scheduleTransientRetry()) continue;
      }
      throw failure;
    }
    return data;
  }
}

function expectOk(data, fallbackMessage) {
  if (!data || data.ok !== true) {
    const code = data?.error || 'GATEWAY_ERROR';
    const message = data?.message || fallbackMessage;
    throw new GatewayError(message, { code, details: data });
  }
  return data;
}

// ---------------------------------------------------------------------------
// Public gateway operations
// ---------------------------------------------------------------------------

// v3.2 tool-level sandbox: when the agent decides it needs a browser, acquire a
// sandbox. The gateway reuses a live/within-TTL session (no approval) or raises
// a sandbox.request and waits for the user's approve/deny. The error is
// propagated faithfully to the model (it can answer with non-browser means).
const SANDBOX_ACQUIRE_TIMEOUT_MS = clampEnvInt(process.env.MCP_SANDBOX_ACQUIRE_TIMEOUT_MS, 320_000, 30_000, 600_000);

export async function openSession({ viewport, quality } = {}) {
  const body = {};
  // v55: mirror-gateway's /sandbox/acquire ignores initialUrl (it creates the
  // session without navigating). The MCP server owns the initial navigation
  // via navigateAndWait() after acquire so it can await load/error and report
  // ready or failed immediately. Never send initialUrl here: a future gateway
  // that honors it would navigate twice.
  if (viewport !== undefined) body.viewport = viewport;
  if (quality !== undefined) body.quality = quality;
  if (MUSE_TASK_ID) body.taskId = MUSE_TASK_ID;

  const data = await request('POST', '/api/mirror/sandbox/acquire', {
    body,
    identity: true,
    timeoutMs: SANDBOX_ACQUIRE_TIMEOUT_MS,
  });
  expectOk(data, '沙盒申请未成功');
  if (!data || typeof data.sessionId !== 'string') {
    throw new GatewayError('沙盒申请未返回 sessionId', { code: 'BAD_RESPONSE' });
  }
  rememberSession(data.sessionId, data.token);
  // Strip token / tokenExpiresAt / internal request id from what the model
  // sees. Token stays in map; the sandbox request id is an internal approval
  // correlation field the model has no use for (v92 P1-2).
  return {
    ok: true,
    sessionId: data.sessionId,
    wsPath: data.wsPath || `/ws/mirror/${data.sessionId}`,
    status: data.status === 'reused' ? 'reused' : 'acquired',
    runtime: data.runtime || data.mode || null,
    mode: data.mode || data.runtime || null,
    viewport: data.viewport || null,
    quality: quality || data.quality || 'normal',
    ...(data.reused ? { reused: true } : {}),
  };
}

export async function navigate(sessionId, url) {
  const validatedUrl = await validateNavigationUrl(url);
  const data = await request('POST', `/api/mirror/sessions/${encodeURIComponent(sessionId)}/navigate`, {
    body: { url: validatedUrl },
    sessionId,
  });
  return { ok: true, url: data?.url || validatedUrl };
}

// ---------------------------------------------------------------------------
// v55 readiness probing (initial navigation / post-navigation wait)
// ---------------------------------------------------------------------------

const PAGE_PROBE_EXPRESSION =
  '(()=>{const b=document.body;return {url:(typeof location!=="undefined"?location.href:""),'
  + 'title:(typeof document!=="undefined"?document.title:""),'
  + 'readyState:(typeof document!=="undefined"?document.readyState:""),'
  + 'text:(b?(b.innerText||b.textContent||""):"").slice(0,800)};})()';

// Chromium network-error pages (ERR_CONNECTION_RESET, DNS_PROBE_*, "This site
// can't be reached", 中文"无法访问此网站") are network failures, not search
// results. Keep the check tight so a query *about* an error code still works.
const ERROR_PHRASE_PATTERNS = [
  /This site can(?:'|\u2019)t be reached/i,
  /This page isn(?:'|\u2019)t working/i,
  /无法访问此网站|网页无法正常运作|无法连接到/,
  /DNS_PROBE_(?:FINISHED_)?[A-Z_]+/,
  /\bnet::ERR_[A-Z_]+/,
  /\bERR_(?:CONNECTION_RESET|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|TIMED_OUT|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|TOO_MANY_REDIRECTS|EMPTY_RESPONSE|SSL_[A-Z_]+|CERT_[A-Z_]+|QUIC_PROTOCOL_ERROR)\b/,
];

export function isNetworkErrorPage(text, url = '') {
  const body = typeof text === 'string' ? text : String(text ?? '');
  const href = typeof url === 'string' ? url : '';
  if (href.startsWith('chrome-error://')) return true;
  if (body.length > 2000) return false;
  return ERROR_PHRASE_PATTERNS.some((re) => re.test(body));
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function firstErrorLine(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const hit = lines.find((line) => /ERR_|This site can|This page isn|无法访问此网站|网页无法正常运作|无法连接到|DNS_PROBE/i.test(line));
  return (hit || lines[0] || '').slice(0, 160);
}

// Poll the live page until document.readyState === "complete" and (when
// requireNonBlank) the page is no longer about:blank. Returns a structured
// outcome instead of throwing so callers can report ready/failed to the model.
export async function waitForPageReady(sessionId, { timeoutMs, requireNonBlank = true } = {}) {
  const limit = Number.isFinite(Number(timeoutMs))
    ? Math.max(100, Math.floor(Number(timeoutMs)))
    : SESSION_OPEN_WAIT_MS;
  const started = Date.now();
  let last = { url: '', title: '', readyState: '', text: '' };
  let lastError = null;
  let lastProbeAt = 0;

  while (Date.now() - started < limit) {
    const elapsed = Date.now() - started;
    if (elapsed < READY_MIN_SETTLE_MS) {
      await waitMs(READY_MIN_SETTLE_MS - elapsed);
    }
    const remaining = Math.max(150, limit - (Date.now() - started));
    let value = null;
    try {
      // Cap each probe so one slow evaluate cannot blow past our wait budget.
      const data = await evaluate(sessionId, PAGE_PROBE_EXPRESSION, {
        timeoutMs: Math.max(500, Math.min(5000, remaining)),
      });
      lastProbeAt = Date.now();
      value = data?.value && typeof data.value === 'object' ? data.value : null;
    } catch (error) {
      lastError = error;
      if (error?.code === 'SESSION_NOT_FOUND' || error?.code === 'NO_SESSION') {
        return {
          ok: false,
          status: 'navigation_failed',
          code: error.code || 'SESSION_NOT_FOUND',
          url: last.url,
          title: last.title,
          waitedMs: Date.now() - started,
          message: error.message || '浏览器会话不可用',
        };
      }
    }
    if (value) {
      last = {
        url: typeof value.url === 'string' ? value.url : '',
        title: typeof value.title === 'string' ? value.title : '',
        readyState: typeof value.readyState === 'string' ? value.readyState : '',
        text: typeof value.text === 'string' ? value.text : '',
      };
      const href = last.url;
      const blank = href === '' || href === 'about:blank';
      const alreadyComplete = lastProbeAt - started >= READY_MIN_SETTLE_MS;
      if (alreadyComplete && isNetworkErrorPage(`${last.title}\n${last.text}`, href)) {
        const detail = firstErrorLine(`${last.title}\n${last.text}`);
        return {
          ok: false,
          status: 'navigation_failed',
          code: 'NAVIGATION_ERROR',
          url: href,
          title: last.title,
          waitedMs: Date.now() - started,
          message: `页面加载失败（网络错误）${detail ? `：${detail}` : ''}`,
        };
      }
      if (last.readyState === 'complete' && !blank) {
        return {
          ok: true,
          status: 'ready',
          url: href,
          title: last.title,
          readyState: last.readyState,
          waitedMs: Date.now() - started,
        };
      }
      // about:blank is an acceptable idle page only when the caller asked for
      // no meaningful navigation (e.g. session_open without initialUrl).
      if (last.readyState === 'complete' && !requireNonBlank && blank && alreadyComplete) {
        return {
          ok: true,
          status: 'ready',
          url: href || 'about:blank',
          title: last.title,
          readyState: last.readyState,
          waitedMs: Date.now() - started,
        };
      }
    }
    if (Date.now() - started >= limit) break;
    await waitMs(READY_POLL_INTERVAL_MS);
  }

  const timedOut = {
    ok: false,
    status: 'navigation_timeout',
    code: 'NAVIGATION_TIMEOUT',
    url: last.url,
    title: last.title,
    waitedMs: Date.now() - started,
    message: `页面在 ${limit}ms 内未完成加载`,
  };
  if (lastError) timedOut.detail = lastError.message || String(lastError);
  return timedOut;
}

// Navigate and wait for the destination (or its error page) to settle. Never
// throws for navigation/validation failures: returns the same structured
// ready/failed shape as waitForPageReady so the tool can report it once.
export async function navigateAndWait(sessionId, url, { timeoutMs } = {}) {
  const limit = Number.isFinite(Number(timeoutMs))
    ? Math.max(100, Math.floor(Number(timeoutMs)))
    : SESSION_OPEN_WAIT_MS;
  const started = Date.now();
  let validatedUrl;
  try {
    validatedUrl = await validateNavigationUrl(url);
  } catch (error) {
    return {
      ok: false,
      status: 'navigation_failed',
      code: error?.code || 'INVALID_URL',
      url: typeof url === 'string' ? url.slice(0, 1000) : '',
      waitedMs: Date.now() - started,
      message: error?.message || String(error),
    };
  }
  try {
    await request('POST', `/api/mirror/sessions/${encodeURIComponent(sessionId)}/navigate`, {
      body: { url: validatedUrl },
      sessionId,
      // Keep the whole open-call bounded by the wait budget.
      timeoutMs: Math.max(1000, limit),
    });
  } catch (error) {
    return {
      ok: false,
      status: 'navigation_failed',
      code: error?.code || 'NAVIGATE_FAILED',
      url: validatedUrl,
      waitedMs: Date.now() - started,
      message: error?.message || String(error),
    };
  }
  const remaining = Math.max(200, limit - (Date.now() - started));
  const ready = await waitForPageReady(sessionId, { timeoutMs: remaining, requireNonBlank: true });
  if (ready.ok) {
    return { ...ready, requestedUrl: validatedUrl, waitedMs: Date.now() - started };
  }
  return {
    ...ready,
    requestedUrl: validatedUrl,
    ...(ready.url ? {} : { url: validatedUrl }),
    waitedMs: Date.now() - started,
  };
}

export async function closeSession(sessionId) {
  let data;
  try {
    data = await request('DELETE', `/api/mirror/sessions/${encodeURIComponent(sessionId)}`, { sessionId });
  } finally {
    forgetSession(sessionId);
  }
  return { ok: true, sessionId, status: data?.status || 'closed' };
}

export async function evaluate(sessionId, expression, { timeoutMs } = {}) {
  if (typeof expression !== 'string' || !expression) {
    throw new GatewayError('expression 必须是非空字符串', { code: 'INVALID_EXPRESSION' });
  }
  if (Array.from(expression).length > 8000) {
    throw new GatewayError('expression 过长（上限 8000 字符）', { code: 'INVALID_EXPRESSION' });
  }
  const data = await request(
    'POST',
    `/internal/browser/${encodeURIComponent(sessionId)}/evaluate`,
    {
      body: { expression },
      sessionId,
      internal: true,
      // Server-built expressions are read-only probes/extractions.
      idempotent: true,
      ...(timeoutMs ? { timeoutMs } : {}),
    },
  );
  if (data && data.ok === false) {
    throw new GatewayError(String(data.message || data.error || 'evaluate failed'), {
      code: String(data.error || 'EVALUATE_FAILED'),
      details: data,
    });
  }
  return data;
}

export async function action(sessionId, payload) {
  // Only read-only actions may be retried on transient transport errors.
  // click/fill/scroll/key mutate page state and are never replayed.
  const readOnlyAction = payload?.type === 'locate' || payload?.type === 'find'
    || payload?.type === 'screenshot';
  const data = await request('POST', `/internal/browser/${encodeURIComponent(sessionId)}/action`, {
    body: payload,
    sessionId,
    internal: true,
    idempotent: readOnlyAction,
  });
  if (data && data.ok === false) {
    let message = String(data.message || data.error || '浏览器动作执行失败');
    // v48: surface candidate elements to the model even if a gateway returns
    // the structured list without pre-formatting it in `message`.
    if (Array.isArray(data.candidates) && data.candidates.length && !message.includes('候选')) {
      const lines = data.candidates.slice(0, 10).map((candidate, i) => {
        const parts = [
          `#${Number.isInteger(candidate?.index) ? candidate.index : i}`,
          `<${candidate?.tag || '?'}>`,
        ];
        if (candidate?.role) parts.push(`role=${candidate.role}`);
        parts.push(`text=${JSON.stringify(candidate?.text || '')}`);
        if (candidate?.selector) parts.push(`selector=${candidate.selector}`);
        return parts.join(' ');
      });
      message += `\n候选：\n${lines.join('\n')}`;
    }
    throw new GatewayError(message, {
      code: String(data.error || 'ACTION_FAILED'),
      details: data,
    });
  }
  return data;
}

// ---------------------------------------------------------------------------
// v4.8 personal knowledge tools (internal routes; identity from MUSE_* env)
// ---------------------------------------------------------------------------

export async function knowledgeSearch(query, limit) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new GatewayError('query 必须是非空字符串', { code: 'INVALID_QUERY' });
  }
  const body = { query: query.trim() };
  if (limit !== undefined && limit !== null) body.limit = limit;
  const data = await request('POST', '/internal/knowledge/search', {
    body,
    internal: true,
    identity: true,
    idempotent: true,
  });
  return expectOk(data, '资料检索失败');
}

export async function knowledgeRead(sourceId, { offset, maxChars } = {}) {
  if (typeof sourceId !== 'string' || !sourceId.trim()) {
    throw new GatewayError('sourceId 必须是非空字符串', { code: 'INVALID_SOURCE' });
  }
  const body = { sourceId: sourceId.trim() };
  if (offset !== undefined) body.offset = offset;
  if (maxChars !== undefined) body.maxChars = maxChars;
  const data = await request('POST', '/internal/knowledge/read', {
    body,
    internal: true,
    identity: true,
    idempotent: true,
  });
  return expectOk(data, '资料原文读取失败');
}

// ---------------------------------------------------------------------------
// v79 script sandbox (python / node / bash)
//
// The MCP tools below call mirror-gateway's /api/mirror/script-sandbox/*
// routes. Identity is carried by the MUSE_* env headers (never by model args);
// the gateway owns approval (sandbox.request card), the conversation workspace
// and resource policy. The model only ever sees sandboxId / workspace / limits
// / run output, never an internal approval record or another conversation's
// sandbox.
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function scriptIdentityBody(extra = {}) {
  const body = { ...extra };
  if (MUSE_TASK_ID) body.taskId = MUSE_TASK_ID;
  if (MUSE_SUBAGENT_ID) body.subagentId = MUSE_SUBAGENT_ID;
  return body;
}

// A response that actually executed a script always carries a failureKind or an
// exitCode (NONZERO_EXIT / TIMEOUT / MEMORY_LIMIT / OUTPUT_LIMIT / SPAWN_FAILED).
// Pre-run refusals (SANDBOX_DENIED / NETWORK_DENIED / INVALID_LIMIT / ...) have
// neither; they must surface as tool errors, not as an empty "successful" run.
function isExecutedScriptResult(data) {
  if (!isPlainObject(data)) return false;
  return (data.failureKind !== null && data.failureKind !== undefined)
    || (data.exitCode !== null && data.exitCode !== undefined)
    || data.timedOut === true
    || data.outputLimitExceeded === true;
}

// The gateway may wrap the result as {ok, data:{...}} / {ok, result:{...}};
// unwrap defensively so the MCP server always sees the flat run result.
function scriptPayload(data) {
  if (isPlainObject(data?.result)) return data.result;
  if (isPlainObject(data?.data)) return data.data;
  return data;
}

// Audit-level network.requests can be up to 200 entries/run. Keep the tool
// result bounded; the full record stays in the gateway audit log.
function trimScriptNetwork(network) {
  if (!isPlainObject(network)) return network ?? null;
  const out = { ...network };
  if (Array.isArray(out.requests) && out.requests.length > 50) {
    out.requests = out.requests.slice(0, 50);
    out.requestsTruncated = true;
  }
  return out;
}

function scriptGatewayFailure(data, fallbackMessage) {
  const code = typeof data?.error === 'string' && data.error ? data.error : 'GATEWAY_ERROR';
  const message = typeof data?.message === 'string' && data.message ? data.message : fallbackMessage;
  return new GatewayError(message, { code, details: data });
}

export async function scriptSandboxOpen({ reason } = {}) {
  const body = scriptIdentityBody();
  if (typeof reason === 'string' && reason.trim()) body.reason = reason.trim().slice(0, 500);
  const raw = await request('POST', '/api/mirror/script-sandbox/open', {
    body,
    identity: true,
    internal: true,
    timeoutMs: SCRIPT_SANDBOX_OPEN_TIMEOUT_MS,
  });
  const data = scriptPayload(raw);
  if (!isPlainObject(data)) {
    throw new GatewayError('脚本沙盒申请返回了无法识别的响应', { code: 'BAD_RESPONSE', details: raw });
  }
  if (data.ok !== true) throw scriptGatewayFailure(data, '脚本沙盒申请未成功');
  const merged = isPlainObject(data.sandbox) ? { ...data.sandbox, ...data } : data;
  return {
    ok: true,
    sandboxId: typeof merged.sandboxId === 'string' ? merged.sandboxId : null,
    workspace: typeof merged.workspace === 'string' ? merged.workspace : null,
    languages: Array.isArray(merged.languages) ? merged.languages : null,
    limits: isPlainObject(merged.limits) ? merged.limits : null,
    networkGrant: typeof merged.networkGrant === 'string' ? merged.networkGrant : 'none',
    // Approval "once" creates a temporary sandbox destroyed after this run;
    // "always" keeps it until the idle TTL. Useful for the agent's next step.
    temporary: merged.temporary === true,
    decisionScope: merged.decisionScope === 'once' || merged.decisionScope === 'always'
      ? merged.decisionScope
      : null,
    ...(Array.isArray(merged.networkHostGrants) ? { networkHostGrants: merged.networkHostGrants } : {}),
    ...(merged.reused === true ? { reused: true } : {}),
    // v92 (P1-2): sandboxRequestId stays an internal approval correlation id,
    // never part of the model-visible tool result.
  };
}

export async function scriptRun({
  language,
  code,
  timeoutMs,
  memoryMb,
  network,
} = {}) {
  const body = scriptIdentityBody({ language, code });
  if (timeoutMs !== undefined) body.timeoutMs = timeoutMs;
  if (memoryMb !== undefined) body.memoryMb = memoryMb;
  // Default is no network. 'allowlist' is allowlist-only (no upfront approval,
  // non-allowlisted public hosts go through per-host approval); true is full
  // egress (separate approval). Send false explicitly so an intermediate route
  // can never mistake "omitted" for "allowed".
  body.network = network === undefined ? false : network;

  const raw = await request('POST', '/api/mirror/script-sandbox/run', {
    body,
    identity: true,
    internal: true,
    timeoutMs: SCRIPT_SANDBOX_RUN_TIMEOUT_MS,
  });
  const data = scriptPayload(raw);
  if (!isPlainObject(data)) {
    throw new GatewayError('脚本运行返回了无法识别的响应', { code: 'BAD_RESPONSE', details: raw });
  }
  if (data.ok !== true && !isExecutedScriptResult(data)) {
    throw scriptGatewayFailure(data, '脚本运行失败');
  }
  return {
    ok: data.ok === true,
    ...(data.error ? { error: String(data.error) } : {}),
    ...(data.message ? { message: String(data.message) } : {}),
    sandboxId: typeof data.sandboxId === 'string' ? data.sandboxId : null,
    runId: typeof data.runId === 'string' ? data.runId : null,
    language: typeof data.language === 'string' ? data.language : null,
    exitCode: Number.isInteger(data.exitCode) ? data.exitCode : null,
    signal: data.signal ?? null,
    timedOut: data.timedOut === true,
    outputLimitExceeded: data.outputLimitExceeded === true,
    failureKind: data.failureKind ?? null,
    memoryLimitLikely: data.memoryLimitLikely === true || data.failureKind === 'memory',
    stdout: typeof data.stdout === 'string' ? data.stdout : '',
    stderr: typeof data.stderr === 'string' ? data.stderr : '',
    stdoutBytes: Number.isFinite(data.stdoutBytes) ? data.stdoutBytes : null,
    stderrBytes: Number.isFinite(data.stderrBytes) ? data.stderrBytes : null,
    stdoutTruncated: data.stdoutTruncated === true,
    stderrTruncated: data.stderrTruncated === true,
    durationMs: Number.isFinite(data.durationMs) ? data.durationMs : null,
    network: trimScriptNetwork(data.network),
    isolation: isPlainObject(data.isolation) ? data.isolation : null,
    limits: isPlainObject(data.limits) ? data.limits : null,
    ...(data.temporary === true ? { temporary: true } : {}),
    ...(data.auditError ? { auditError: data.auditError } : {}),
  };
}

export async function scriptSandboxClose() {
  const raw = await request('POST', '/api/mirror/script-sandbox/close', {
    body: scriptIdentityBody(),
    identity: true,
    internal: true,
    timeoutMs: SCRIPT_SANDBOX_CLOSE_TIMEOUT_MS,
  });
  const data = scriptPayload(raw);
  if (!isPlainObject(data)) {
    throw new GatewayError('关闭脚本沙盒返回了无法识别的响应', { code: 'BAD_RESPONSE', details: raw });
  }
  if (data.ok !== true) throw scriptGatewayFailure(data, '关闭脚本沙盒失败');
  return {
    ok: true,
    closed: data.closed !== false,
    ...(typeof data.sandboxId === 'string' ? { sandboxId: data.sandboxId } : {}),
    ...(typeof data.message === 'string' ? { message: data.message } : {}),
  };
}

// v79: read-only gateway status for the current conversation sandbox. Never
// triggers an approval. GET /api/mirror/script-sandbox/status?conversationId=...
export async function scriptSandboxStatus() {
  const query = MUSE_CONVERSATION_ID
    ? `?conversationId=${encodeURIComponent(MUSE_CONVERSATION_ID)}`
    : '';
  const raw = await request('GET', `/api/mirror/script-sandbox/status${query}`, {
    identity: true,
    internal: true,
    idempotent: true,
  });
  const data = scriptPayload(raw);
  if (!isPlainObject(data)) {
    throw new GatewayError('读取脚本沙盒状态返回了无法识别的响应', { code: 'BAD_RESPONSE', details: raw });
  }
  if (data.ok !== true) throw scriptGatewayFailure(data, '读取脚本沙盒状态失败');
  const sandbox = isPlainObject(data.sandbox) ? data.sandbox : null;
  return {
    ok: true,
    exists: data.exists === true,
    conversationId: typeof data.conversationId === 'string' && data.conversationId
      ? data.conversationId
      : (MUSE_CONVERSATION_ID || null),
    sandbox: sandbox
      ? {
          sandboxId: typeof sandbox.id === 'string' ? sandbox.id : null,
          workspace: typeof sandbox.workspace === 'string' ? sandbox.workspace : null,
          limits: isPlainObject(sandbox.limits) ? sandbox.limits : null,
          allowNetwork: sandbox.allowNetwork === true,
          networkGrant: typeof sandbox.networkGrant === 'string' ? sandbox.networkGrant : 'none',
          networkHostGrants: Array.isArray(sandbox.networkHostGrants) ? sandbox.networkHostGrants : [],
          runCount: Number.isFinite(sandbox.runCount) ? sandbox.runCount : null,
          createdAt: typeof sandbox.createdAt === 'string' ? sandbox.createdAt : null,
          lastUsedAt: typeof sandbox.lastUsedAt === 'string' ? sandbox.lastUsedAt : null,
          idleTtlMs: Number.isFinite(sandbox.idleTtlMs) ? sandbox.idleTtlMs : null,
          destroyed: sandbox.destroyed === true,
          capabilities: isPlainObject(sandbox.capabilities) ? sandbox.capabilities : null,
        }
      : null,
    grants: isPlainObject(data.grants) ? data.grants : null,
  };
}

// ---------------------------------------------------------------------------
// URL validation (mirrors mirror-gateway/input-validator.js)
// ---------------------------------------------------------------------------

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
]);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function isBlockedHostname(hostname) {
  if (typeof hostname !== 'string') return true;
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  return false;
}

function isBlockedIPv4(address, { allowFakeIp = false } = {}) {
  const parts = String(address).split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0) return true;                                   // 0.0.0.0/8
  if (a === 10) return true;                                  // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true;          // CGNAT (Alibaba metadata)
  if (a === 127) return true;                                 // loopback
  if (a === 169 && b === 254) return true;                    // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;           // RFC1918
  if (a === 192 && b === 0 && c === 0) return true;           // 192.0.0.0/24 (Oracle metadata)
  if (a === 192 && b === 0 && c === 2) return true;           // TEST-NET-1
  if (a === 192 && b === 168) return true;                    // RFC1918
  if (a === 192 && b === 88 && c === 99) return true;         // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return !allowFakeIp; // TUN/Clash Fake-IP allowed for resolved public domains only
  if (a === 198 && b === 51 && c === 100) return true;        // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true;         // TEST-NET-3
  if (a === 168 && b === 63 && c === 129 && parts[3] === 16) return true; // Azure wire server
  if (a >= 224) return true;                                  // multicast / reserved
  return false;
}

function ipv6Bytes(address) {
  let text = String(address).trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  if (text.includes('%')) text = text.slice(0, text.indexOf('%'));
  if (!text.includes(':')) return null;
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = text.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    const value = parseInt(groups[i], 16);
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function isBlockedIPv6(address) {
  const b = ipv6Bytes(address);
  if (!b) return true;
  // ::1 loopback, :: unspecified
  if (b.every((x) => x === 0) || (b.slice(0, 15).every((x) => x === 0) && b[15] === 1)) return true;
  // IPv4-mapped (::ffff:a.b.c.d): the 16-byte form has 10 zero bytes, then
  // 0xff 0xff, then the 4 IPv4 bytes (v90: offset fix — was b[6]/b[7]/b[8..11]).
  if (b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 0 && b[4] === 0 && b[5] === 0
    && b[6] === 0 && b[7] === 0 && b[8] === 0 && b[9] === 0 && b[10] === 0xff && b[11] === 0xff) {
    return isBlockedIPv4(`${b[12]}.${b[13]}.${b[14]}.${b[15]}`);
  }
  // Unique-local fc00::/7
  if ((b[0] & 0xfe) === 0xfc) return true;
  // Link-local fe80::/10
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true;
  // Multicast ff00::/8
  if (b[0] === 0xff) return true;
  // 6to4 2002::/16 -> check embedded IPv4
  if (b[0] === 0x20 && b[1] === 0x02) {
    return isBlockedIPv4(`${b[2]}.${b[3]}.${b[4]}.${b[5]}`);
  }
  return false;
}

function isBlockedIp(address) {
  const kind = net.isIP(address);
  if (kind === 4) return isBlockedIPv4(address);
  if (kind === 6) return isBlockedIPv6(address);
  return true;
}

async function resolveHost(hostname, timeoutMs = DNS_TIMEOUT_MS) {
  const withTimeout = (promise) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS 解析超时')), timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  };
  // v105: prefer UDP nameserver queries over getaddrinfo (see input-validator).
  try {
    const results = await withTimeout(Promise.allSettled([
      dns.resolve4(hostname), dns.resolve6(hostname),
    ]));
    const addresses = [];
    for (const r of results) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        for (const address of r.value) addresses.push({ address });
      }
    }
    if (addresses.length) return addresses;
  } catch { /* fall through */ }
  return withTimeout(dns.lookup(hostname, { all: true, verbatim: true }));
}

export class UrlValidationError extends Error {
  constructor(message, { blocked = false } = {}) {
    super(message);
    this.name = 'UrlValidationError';
    // blocked = SSRF/private-host policy refusal (NAVIGATION_BLOCKED); other
    // validation failures keep the legacy INVALID_URL detail code.
    this.code = blocked ? 'NAVIGATION_BLOCKED' : 'INVALID_URL';
    this.blocked = blocked;
  }
}

// Returns the normalized URL string, or throws UrlValidationError.
export async function validateNavigationUrl(input) {
  if (typeof input !== 'string') throw new UrlValidationError('url 必须是字符串');
  const raw = input.trim();
  if (!raw) throw new UrlValidationError('url 不能为空');
  if (raw.length > MAX_URL_LENGTH) throw new UrlValidationError('url 过长');

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlValidationError('url 不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UrlValidationError('仅允许 http:// 或 https:// 地址');
  }
  if (!url.hostname) throw new UrlValidationError('url 缺少主机名');

  let hostname = url.hostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  hostname = hostname.replace(/\.$/, '').toLowerCase();

  if (isBlockedHostname(hostname)) {
    throw new UrlValidationError('禁止访问本机、内网或云元数据主机', { blocked: true });
  }
  if (net.isIP(hostname) !== 0) {
    if (isBlockedIp(hostname)) {
      throw new UrlValidationError('禁止访问回环、私网、链路本地或云元数据 IP', { blocked: true });
    }
    return url.toString();
  }

  let addresses;
  try {
    addresses = await resolveHost(hostname);
  } catch (error) {
    // v89: the MCP child runs inside the DSH sandbox, which is network-isolated
    // (no DNS). The gateway performs the authoritative SSRF/DNS validation on
    // its own (validateUrl), so defer DNS failures to it instead of blocking
    // every navigation from inside the sandbox.
    if (error && /^(EAI_|ENOTFOUND|ETIMEOUT|ESERVFAIL|ECONNREFUSED|ENETUNREACH)/.test(String(error.code || ''))) {
      return url.toString();
    }
    throw new UrlValidationError(`域名解析失败：${error?.message || 'unknown error'}`);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new UrlValidationError('域名未解析到任何地址');
  }
  // Some resolvers in this environment return synthetic/placeholder IPv6
  // records (e.g. google.com -> 2001::1 Teredo) alongside a real public IPv4
  // address. Chromium connects over the public IPv4, so accept the hostname
  // when at least one resolved address is a safe public address. Still refuse
  // when EVERY address is private/loopback/metadata (classic SSRF).
  const safe = addresses
    .map((entry) => (typeof entry === 'string' ? entry : entry?.address))
    .filter((address) => {
      if (!address) return false;
      if (net.isIP(address) === 4) return !isBlockedIPv4(address, { allowFakeIp: true });
      return !isBlockedIp(address);
    });
  if (safe.length === 0) {
    throw new UrlValidationError('域名解析结果全部指向回环、私网、链路本地或云元数据地址，已拦截', { blocked: true });
  }
  return url.toString();
}

export const gatewayInfo = Object.freeze({
  gatewayUrl: GATEWAY_URL,
  hasInternalTokenOverride: Boolean(INTERNAL_TOKEN),
  transport: MCP_SOCKET ? 'unix-socket' : 'http',
  socketPath: MCP_SOCKET || null,
  hasMcpToken: Boolean(MCP_TOKEN),
});
