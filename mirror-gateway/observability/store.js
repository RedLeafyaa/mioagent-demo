// v85-obs: task-level observability (spans + failure attribution).
//
// This module is the storage and aggregation layer for per-task traces. The
// gateway's task pipeline feeds it structured, content-free events (never
// prompt text, tool payloads, model reasoning or secrets); it turns them into
// spans, persists one JSON document per task under `<dataDir>/traces/`, and
// exposes owner-scoped reads + aggregate failure statistics.
//
// Span shape (all fields always present):
//   {
//     spanId, traceId, parentSpanId,
//     name, kind,
//     startedAt, endedAt, durationMs,
//     status,        // ok | error | cancelled | running (only while active)
//     attrs: {...}   // bounded, sanitized, no free-form content
//   }
//
// A trace document associates every span with the v80 `taskTraceId` and
// `conversationTraceId` (and carries the task/group ids for correlation).
//
// Persistence is deliberately not part of the tamper-evident proof chain:
// `proof/` signs receipts with Ed25519 for verification; spans here are
// debugging/performance records. See OBSERVABILITY.md.
//
// Zero third-party dependencies, Node ESM.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile } from '../store-io.js';
import { logger } from '../logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FALLBACK_DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));

export const OBSERVABILITY_VERSION = 1;
export const OBSERVABILITY_DEFAULTS = Object.freeze({
  maxTasksPerOwner: 200,
  maxTotalFiles: 2000,
  maxSpansPerTrace: 2000,
  maxAttrKeys: 30,
  maxAttrString: 300,
  maxErrorChars: 300,
});

const SAFE_TASK_ID = /^[A-Za-z0-9_-]{1,120}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Content-bearing attribute names are dropped defensively even if a caller
// accidentally passes them. Spans are for timing/status, not replaying text.
const DROP_ATTR_KEYS = new Set([
  'text', 'prompt', 'finaltext', 'code', 'stdout', 'stderr', 'result', 'input',
  'output', 'content', 'body', 'token', 'secret', 'password', 'authorization',
  'headers', 'apikey', 'api_key', 'messages', 'reasoning', 'thinking',
  'completion', 'answer', 'message', 'error', 'inputvalue', 'outputvalue',
]);

const SECRET_REDACTIONS = [
  [/\bsk-[A-Za-z0-9_-]{6,}\b/g, 'sk-***'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, 'gh*_***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, 'eyJ***'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***'],
  // Env-style secrets: MIRROR_TOKEN_SECRET=..., DEEPSEEK_API_KEY: ..., etc.
  [/(\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)[A-Za-z0-9_]*)(\s*[=:]\s*)([^\s,;]+)/gi, '$1$2***'],
  [/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, '$1?***'],
  // v93 (P2-9): prompt / answer fragments embedded in error or grader text.
  [/(["']?(?:prompt|userPrompt|systemPrompt|system_prompt|finalText)["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\n]+)/gi, '$1***'],
  [/((?:用户提示|提示词|系统提示|用户消息|原始问题|prompt)\s*[:：]\s*)[^\n]+/gi, '$1***'],
];

function nowMsDefault() { return Date.now(); }

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function envPositiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function positiveInt(value, fallback, min = 1, max = 1_000_000) {
  const n = value === null || value === undefined || value === '' ? NaN : Number(value);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(Math.floor(n), max);
}

function toMs(value, fallback = null) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return fallback;
}

function iso(ms) {
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

function finiteInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(Math.trunc(n), 2_000_000_000);
}

function cleanText(value, max = OBSERVABILITY_DEFAULTS.maxErrorChars) {
  let s = value === undefined || value === null ? '' : String(value);
  // Strip control chars (except tab/newline) and normalize CRLF.
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');
  s = s.replace(/\r\n?/g, '\n');
  for (const [pattern, replacement] of SECRET_REDACTIONS) s = s.replace(pattern, replacement);
  if (s.length > max) s = `${s.slice(0, max)}…`;
  return s;
}

function cleanCode(value, max = 80) {
  if (typeof value !== 'string') return '';
  const text = value.trim().replace(/[^A-Za-z0-9_.:-]/g, '_');
  return text.slice(0, max);
}

// v93 (P2-9): recursively sanitize diagnostic free-text fields that are loaded
// from disk or read back through the API, so older/unsanitized traces cannot
// leak secrets or prompt fragments. Numbers/booleans are preserved for
// diagnostics; shapes are bounded.
function sanitizeDiagnostic(value, depth = 0) {
  if (value === null) return null;
  if (value === undefined) return undefined;
  const type = typeof value;
  if (type === 'string') return cleanText(value, OBSERVABILITY_DEFAULTS.maxErrorChars);
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'boolean') return value;
  if (Array.isArray(value)) {
    if (depth >= 3) return undefined;
    return value.slice(0, 50).map((item) => sanitizeDiagnostic(item, depth + 1)).filter((item) => item !== undefined);
  }
  if (isObject(value)) {
    if (depth >= 3) return undefined;
    const out = {};
    let count = 0;
    for (const [rawKey, rawValue] of Object.entries(value)) {
      if (count >= 50) break;
      const key = String(rawKey).slice(0, 60);
      if (!key || UNSAFE_KEYS.has(key)) continue;
      const cleaned = sanitizeDiagnostic(rawValue, depth + 1);
      if (cleaned === undefined) continue;
      out[key] = cleaned;
      count += 1;
    }
    return out;
  }
  return undefined;
}

function safeStr(value, max = 200) {
  if (value === undefined || value === null) return '';
  return cleanText(value, max);
}

function normalizeTenant(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.slice(0, 120) || 'default';
}

function normalizeUser(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.slice(0, 120) || 'default';
}

function normalizeConversation(value) {
  return typeof value === 'string' ? value.slice(0, 200) : '';
}

// v103-subagent-trace: every span produced by a subagent carries a
// `subagent` reference `{ id, name, description, index, label }`. Main-task
// spans have no such field. `index` is the 1-based first-seen order; `label`
// is the zero-padded display form ("01", "02", ...).
function subagentLabel(index) {
  const n = Number.isFinite(Number(index)) && Number(index) >= 1 ? Math.floor(Number(index)) : 1;
  return String(n).padStart(2, '0');
}

function sanitizeSubagentRef(raw) {
  if (!isObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 200) : '';
  if (!id) return null;
  const rawIndex = Number(raw.index);
  const index = Number.isFinite(rawIndex) && rawIndex >= 1 ? Math.min(Math.floor(rawIndex), 9999) : 1;
  return {
    id,
    name: cleanText(typeof raw.name === 'string' ? raw.name : '', 120),
    description: cleanText(typeof raw.description === 'string' ? raw.description : '', 200),
    index,
    label: subagentLabel(index),
  };
}

/** Parse a tool input that may be an object or a JSON string. */
function parseRawToolInput(value) {
  if (isObject(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return isObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function sanitizeAttrValue(value, depth = 0) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return cleanText(value, OBSERVABILITY_DEFAULTS.maxAttrString);
  if (Array.isArray(value)) {
    if (depth >= 2) return undefined;
    return value.slice(0, 20)
      .map((item) => sanitizeAttrValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (isObject(value)) {
    if (depth >= 2) return undefined;
    const out = {};
    let count = 0;
    for (const [rawKey, rawValue] of Object.entries(value)) {
      if (count >= 20) break;
      const key = String(rawKey).slice(0, 40);
      if (!key || UNSAFE_KEYS.has(key) || DROP_ATTR_KEYS.has(key.toLowerCase())) continue;
      const cleaned = sanitizeAttrValue(rawValue, depth + 1);
      if (cleaned === undefined) continue;
      out[key] = cleaned;
      count += 1;
    }
    return out;
  }
  return undefined;
}

function sanitizeAttrs(raw) {
  if (!isObject(raw)) return {};
  const out = {};
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (count >= OBSERVABILITY_DEFAULTS.maxAttrKeys) break;
    const key = String(rawKey).slice(0, 40);
    if (!key || UNSAFE_KEYS.has(key) || DROP_ATTR_KEYS.has(key.toLowerCase())) continue;
    const value = sanitizeAttrValue(rawValue);
    if (value === undefined) continue;
    out[key] = value;
    count += 1;
  }
  return out;
}

function normalizeTokens(raw) {
  const out = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    uncachedInputTokens: 0,
    totalTokens: 0,
  };
  if (!isObject(raw)) return out;
  for (const key of Object.keys(out)) {
    const n = Number(raw[key]);
    if (Number.isFinite(n) && n >= 0) out[key] = Math.min(Math.trunc(n), 2_000_000_000);
  }
  if (!out.totalTokens) out.totalTokens = out.inputTokens + out.outputTokens + out.cacheReadTokens;
  return out;
}

function cloneSpan(span) {
  if (!span || typeof span !== 'object') return null;
  const out = {
    spanId: span.spanId,
    traceId: span.traceId || '',
    parentSpanId: span.parentSpanId || null,
    name: span.name,
    kind: span.kind,
    startedAt: span.startedAt,
    endedAt: span.endedAt === undefined ? null : span.endedAt,
    durationMs: span.durationMs === undefined ? null : span.durationMs,
    status: span.status,
    // v93 (P2-9): re-sanitize attrs on every read/clone so traces written by
    // older versions (or tampered on disk) cannot bypass redaction.
    attrs: sanitizeAttrs(span.attrs || {}),
  };
  // v103-subagent-trace: subagent attribution is re-validated on every read.
  const subagent = sanitizeSubagentRef(span.subagent);
  if (subagent) out.subagent = subagent;
  return out;
}

function normalizeStatus(value, fallback = 'ok') {
  const text = typeof value === 'string' ? value.toLowerCase() : '';
  if (['ok', 'done', 'completed', 'success'].includes(text)) return 'ok';
  if (['error', 'failed', 'failure', 'denied', 'expired'].includes(text)) return 'error';
  if (['cancelled', 'canceled'].includes(text)) return 'cancelled';
  if (text === 'running') return 'running';
  return fallback;
}

function normalizeTaskStatus(value, ok) {
  const text = typeof value === 'string' ? value.toLowerCase() : '';
  if (text === 'cancelled' || text === 'canceled') return 'cancelled';
  if (text === 'done' || text === 'completed' || text === 'ok') return 'done';
  if (text === 'error' || text === 'failed' || text === 'failure') return 'error';
  if (text === 'running') return 'running';
  return ok === true ? 'done' : 'error';
}

function deriveErrorCode(explicit, message) {
  const clean = cleanCode(explicit || '');
  if (clean) return clean;
  if (typeof message === 'string' && message.trim()) {
    const match = /^([A-Z][A-Z0-9_.:-]{2,80})/.exec(message.trim());
    if (match) return cleanCode(match[1].replace(/[:-]+$/, ''));
  }
  return '';
}

/** Deterministic failure attribution for a finished trace. */
export function classifyFailure(trace) {
  if (!trace || trace.status === 'done') return null;
  const status = trace.status || 'error';
  const errorCode = trace.error && trace.error.code ? String(trace.error.code) : '';
  const errorMessage = trace.error && trace.error.message ? String(trace.error.message) : '';
  const text = `${errorCode} ${errorMessage}`.toUpperCase();
  const spans = Array.isArray(trace.spans) ? trace.spans : [];
  const reverse = [...spans].reverse();
  const failedTool = reverse.find((s) => s && s.name === 'tool_result' && s.status === 'error');
  const failedScript = reverse.find((s) => s && s.name === 'script.run' && s.status === 'error');
  const failedApproval = reverse.find((s) => s && s.name === 'approval.decided' && s.status === 'error');
  const make = (category, extra = {}) => ({ category, ...extra });

  if (trace.budgetHit === 'time' || /TIME_UP|TIMEOUT|TIMED_OUT|BUDGET/.test(text)) {
    return make('budget', {
      evidence: { errorCode: errorCode || null, budgetHit: trace.budgetHit || null },
    });
  }
  if (status === 'cancelled' || /CANCEL|ABORT/.test(text)) {
    return make('policy-user', { evidence: { errorCode: errorCode || null, status } });
  }
  if (/USER_DENIED|SANDBOX_DENIED|SANDBOX_REQUEST_EXPIRED|NETWORK_DENIED|NETWORK_REQUEST_EXPIRED|APPROVAL_DENIED|APPROVAL_EXPIRED|POLICY/.test(text)) {
    return make('policy-user', {
      ...(failedApproval ? { spanId: failedApproval.spanId } : {}),
      evidence: {
        errorCode: errorCode || null,
        ...(failedApproval ? {
          requestId: (failedApproval.attrs && failedApproval.attrs.requestId) || null,
          decision: (failedApproval.attrs && failedApproval.attrs.decision) || null,
          approvalSpanId: failedApproval.spanId,
        } : {}),
      },
    });
  }
  if (/SANDBOX_UNAVAILABLE|SANDBOX_SESSION_FAILED|SANDBOX_TASK_FINISHED|SCRIPT_SANDBOX|SCRIPT_RUN_FAILED|AGENT_CORE_|DSH_|ENOENT|ENOSPC|EACCES|EPERM|SPAWN|UNAVAILABLE|ECONN|FETCH_FAILED|NETWORK_ERROR/.test(text)) {
    return make('environment', { evidence: { errorCode: errorCode || null } });
  }
  if (/GRADER|GRADE_/.test(text)) {
    return make('grader', { evidence: { errorCode: errorCode || null } });
  }
  if (/MODEL|LLM|PROVIDER|RATE_LIMIT|CONTEXT_|TOKEN_LIMIT/.test(text)) {
    return make('model', { evidence: { errorCode: errorCode || null } });
  }
  if (failedTool) {
    const attrs = failedTool.attrs || {};
    const tool = attrs.tool || 'tool';
    const callId = attrs.callId || '';
    const toolCalls = spans.filter((s) => s && s.name === 'tool_call');
    const callIndex = callId ? toolCalls.findIndex((s) => s && s.attrs && s.attrs.callId === callId) : -1;
    return make('tool', {
      spanId: failedTool.spanId,
      stepIndex: callIndex >= 0 ? callIndex + 1 : toolCalls.length,
      evidence: {
        tool,
        callId: callId || null,
        errorCode: attrs.errorCode || null,
        durationMs: failedTool.durationMs === undefined ? null : failedTool.durationMs,
        taskErrorCode: errorCode || null,
      },
    });
  }
  if (failedScript) {
    const attrs = failedScript.attrs || {};
    return make('tool', {
      spanId: failedScript.spanId,
      evidence: {
        tool: 'script_run',
        errorCode: attrs.errorCode || null,
        runId: attrs.runId || null,
        taskErrorCode: errorCode || null,
      },
    });
  }
  return make('unknown', { evidence: { errorCode: errorCode || null, status } });
}

/** Aggregate span-derived metrics for one trace (also used for live traces). */
export function computeMetrics(trace) {
  const spans = Array.isArray(trace && trace.spans) ? trace.spans : [];
  const named = (name) => spans.filter((s) => s && s.name === name);
  const chat = named('chat.message');
  const toolCalls = named('tool_call');
  const toolResults = named('tool_result');
  const approvalRequests = named('approval.required');
  const approvalDecisions = named('approval.decided');
  const sandboxAcquires = named('sandbox.acquire');
  const scriptRuns = named('script.run');
  const graderRuns = named('grader.run');
  const sumDuration = (list) => list.reduce((sum, span) => {
    const n = Number(span && span.durationMs);
    return sum + (Number.isFinite(n) && n > 0 ? n : 0);
  }, 0);
  const startedMs = toMs(trace && trace.startedAt, null);
  const endedMs = toMs(trace && trace.endedAt, null);
  let firstChatMs = null;
  for (const span of chat) {
    const ms = toMs(span && span.startedAt, null);
    if (ms !== null && (firstChatMs === null || ms < firstChatMs)) firstChatMs = ms;
  }
  const tokens = normalizeTokens(trace && trace.tokens);
  const usage = isObject(trace && trace.usage) ? trace.usage : {};
  const toolCallsFallback = Number.isFinite(Number(usage.toolCalls)) ? Number(usage.toolCalls) : 0;
  const toolErrorsFallback = Number.isFinite(Number(usage.toolErrors)) ? Number(usage.toolErrors) : 0;
  return {
    llmTurns: chat.length,
    toolCalls: Math.max(toolCalls.length, toolCallsFallback),
    toolErrors: Math.max(toolResults.filter((s) => s && s.status === 'error').length, toolErrorsFallback),
    approvalsRequested: approvalRequests.length,
    approvalsDecided: approvalDecisions.length,
    approvalWaitMs: sumDuration(approvalDecisions),
    sandboxAcquireMs: sumDuration(sandboxAcquires),
    sandboxReady: named('sandbox.ready').length,
    scriptRuns: scriptRuns.length,
    scriptErrors: scriptRuns.filter((s) => s && s.status === 'error').length,
    graderRuns: graderRuns.length,
    graderErrors: graderRuns.filter((s) => s && s.status === 'error').length,
    totalDurationMs: startedMs !== null && endedMs !== null ? Math.max(0, endedMs - startedMs) : null,
    timeToFirstUsableMs: startedMs !== null && firstChatMs !== null
      ? Math.max(0, firstChatMs - startedMs)
      : null,
    tokens,
    totalTokens: tokens.totalTokens,
  };
}

export class ObservabilityStore {
  constructor({
    dataDir = null,
    maxTasksPerOwner = null,
    maxTotalFiles = null,
    now = nowMsDefault,
  } = {}) {
    this.dataDir = path.resolve(dataDir || FALLBACK_DATA_DIR);
    this.tracesDir = path.join(this.dataDir, 'traces');
    this.maxTasksPerOwner = positiveInt(
      maxTasksPerOwner,
      envPositiveInt('MIRROR_OBS_MAX_TASKS_PER_USER', OBSERVABILITY_DEFAULTS.maxTasksPerOwner),
      1,
      100_000,
    );
    this.maxTotalFiles = positiveInt(
      maxTotalFiles,
      envPositiveInt('MIRROR_OBS_MAX_TRACE_FILES', OBSERVABILITY_DEFAULTS.maxTotalFiles),
      1,
      1_000_000,
    );
    this.now = typeof now === 'function' ? now : nowMsDefault;
    // taskId -> trace document (active and recently read/finished)
    this.cache = new Map();
    // v93 (P2-3): lightweight in-memory retention/list index. It is built once
    // lazily from the traces directory, then maintained incrementally on every
    // persist/delete so the write hot path never readdir/read/parses all files.
    // taskId -> { taskId, file, ownerKey, tenantId, userId, conversationId,
    //             startedMs, updatedMs, mtimeMs, summary }
    this.traceIndex = new Map();
    this._indexLoaded = false;
    // taskId -> Map<callId, {tool, startedAtMs}>
    this.pendingTools = new Map();
    // v103-subagent-trace: taskId -> Map<`${subagentId}\u0000${callId}`, {tool, subagentId, callId, startedAtMs}>
    this.pendingSubagentTools = new Map();
    // v103-subagent-trace: taskId -> { nextIndex, byId: Map<subagentId, ref> }
    this.subagentState = new Map();
    // requestId -> {taskId, spanId}
    this.pendingApprovals = new Map();
    this.pendingAcquires = new Map();
  }

  // -------------------------------------------------------------------------
  // internal helpers
  // -------------------------------------------------------------------------

  _ownerKey(tenantId, userId) {
    return `${normalizeTenant(tenantId)}\u0000${normalizeUser(userId)}`;
  }

  traceFileName(taskId) {
    const id = String(taskId || '');
    if (SAFE_TASK_ID.test(id)) return `${id}.json`;
    const digest = crypto.createHash('sha256').update(id).digest('hex').slice(0, 32);
    return `t_${digest}.json`;
  }

  _fileFor(taskId) {
    return path.join(this.tracesDir, this.traceFileName(taskId));
  }

  _attachInternals(trace) {
    if (!trace || typeof trace !== 'object') return trace;
    if (!Array.isArray(trace.spans)) trace.spans = [];
    let maxSeq = 0;
    for (const span of trace.spans) {
      const match = span && typeof span.spanId === 'string' ? /^sp_(\d+)$/.exec(span.spanId) : null;
      if (match) maxSeq = Math.max(maxSeq, Number(match[1]));
    }
    Object.defineProperty(trace, '_seq', {
      value: maxSeq + 1, writable: true, enumerable: false, configurable: true,
    });
    const root = trace.spans.find((span) => span && span.name === 'task.start');
    Object.defineProperty(trace, '_rootSpanId', {
      value: root && typeof root.spanId === 'string' ? root.spanId : null,
      writable: true, enumerable: false, configurable: true,
    });
    Object.defineProperty(trace, '_autoCallSeq', {
      value: 0, writable: true, enumerable: false, configurable: true,
    });
    return trace;
  }

  _serialize(trace) {
    return {
      version: OBSERVABILITY_VERSION,
      taskId: trace.taskId,
      tenantId: trace.tenantId,
      userId: trace.userId,
      conversationId: trace.conversationId,
      taskTraceId: trace.taskTraceId || '',
      conversationTraceId: trace.conversationTraceId || '',
      groupTraceId: trace.groupTraceId || '',
      userMessageId: trace.userMessageId || '',
      status: trace.status,
      startedAt: trace.startedAt,
      endedAt: trace.endedAt === undefined ? null : trace.endedAt,
      durationMs: trace.durationMs === undefined ? null : trace.durationMs,
      spans: trace.spans,
      metrics: trace.metrics,
      // v93 (P2-9): sanitize free-text diagnostics again at the write boundary.
      failureAttribution: sanitizeDiagnostic(trace.failureAttribution) || null,
      error: sanitizeDiagnostic(trace.error) || null,
      grader: sanitizeDiagnostic(trace.grader) || null,
      tokens: normalizeTokens(trace.tokens),
      usage: trace.usage || null,
      budgetHit: trace.budgetHit || null,
      partial: trace.partial === true,
      createdAt: trace.createdAt,
      updatedAt: trace.updatedAt,
    };
  }

  _normalizeLoaded(raw) {
    if (!isObject(raw) || typeof raw.taskId !== 'string' || !raw.taskId) return null;
    const trace = {
      version: OBSERVABILITY_VERSION,
      taskId: raw.taskId,
      tenantId: normalizeTenant(raw.tenantId),
      userId: normalizeUser(raw.userId),
      conversationId: normalizeConversation(raw.conversationId),
      taskTraceId: typeof raw.taskTraceId === 'string' ? raw.taskTraceId : '',
      conversationTraceId: typeof raw.conversationTraceId === 'string' ? raw.conversationTraceId : '',
      groupTraceId: typeof raw.groupTraceId === 'string' ? raw.groupTraceId : '',
      userMessageId: typeof raw.userMessageId === 'string' ? raw.userMessageId : '',
      status: typeof raw.status === 'string' ? raw.status : 'error',
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : iso(this.now()),
      endedAt: typeof raw.endedAt === 'string' ? raw.endedAt : null,
      durationMs: Number.isFinite(Number(raw.durationMs)) ? Number(raw.durationMs) : null,
      spans: Array.isArray(raw.spans) ? raw.spans.filter((span) => isObject(span)).map(cloneSpan).filter(Boolean) : [],
      metrics: isObject(raw.metrics) ? raw.metrics : null,
      // v93 (P2-9): traces loaded from disk are re-sanitized, not trusted.
      failureAttribution: sanitizeDiagnostic(isObject(raw.failureAttribution) ? raw.failureAttribution : null),
      error: sanitizeDiagnostic(isObject(raw.error) ? raw.error : null),
      grader: sanitizeDiagnostic(isObject(raw.grader) ? raw.grader : null),
      tokens: normalizeTokens(raw.tokens),
      usage: isObject(raw.usage) ? raw.usage : null,
      budgetHit: typeof raw.budgetHit === 'string' ? raw.budgetHit : null,
      partial: raw.partial === true,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : iso(this.now()),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : iso(this.now()),
    };
    return this._attachInternals(trace);
  }

  _loadTrace(taskId) {
    const id = typeof taskId === 'string' ? taskId : '';
    if (!id) return null;
    const raw = readJsonFile(this._fileFor(id), { label: 'task-trace', fallback: null });
    const trace = this._normalizeLoaded(raw);
    if (!trace || trace.taskId !== id) return null;
    this.cache.set(id, trace);
    return trace;
  }

  _getTrace(taskId) {
    const id = typeof taskId === 'string' ? taskId : '';
    if (!id) return null;
    const cached = this.cache.get(id);
    if (cached) return cached;
    return this._loadTrace(id);
  }

  _makeRoom(trace) {
    if (!trace || !Array.isArray(trace.spans)) return false;
    if (trace.spans.length < OBSERVABILITY_DEFAULTS.maxSpansPerTrace) return true;
    const index = trace.spans.findIndex((span) => span
      && span.status !== 'running'
      && span.name !== 'task.start'
      && span.name !== 'task.finish');
    if (index === -1) return false;
    trace.spans.splice(index, 1);
    return true;
  }

  _newSpan(trace, spec = {}) {
    if (!trace || !this._makeRoom(trace)) return null;
    const startedMs = toMs(spec.startedAtMs !== undefined && spec.startedAtMs !== null ? spec.startedAtMs : spec.startedAt, this.now());
    const hasEnd = (spec.endedAtMs !== undefined && spec.endedAtMs !== null)
      || (spec.endedAt !== undefined && spec.endedAt !== null);
    const endedMs = hasEnd
      ? toMs(spec.endedAtMs !== undefined && spec.endedAtMs !== null ? spec.endedAtMs : spec.endedAt, startedMs)
      : null;
    const seq = trace._seq || 1;
    trace._seq = seq + 1;
    const spanId = `sp_${String(seq).padStart(4, '0')}`;
    const name = safeStr(spec.name, 80) || 'span';
    const status = spec.status ? normalizeStatus(spec.status, endedMs !== null ? 'ok' : 'running') : (endedMs !== null ? 'ok' : 'running');
    const span = {
      spanId,
      traceId: trace.taskTraceId || '',
      parentSpanId: spec.parentSpanId !== undefined
        ? spec.parentSpanId
        : (name === 'task.start' ? null : (trace._rootSpanId || null)),
      name,
      kind: safeStr(spec.kind, 40) || 'internal',
      startedAt: iso(startedMs),
      endedAt: endedMs !== null ? iso(endedMs) : null,
      durationMs: endedMs !== null ? Math.max(0, endedMs - startedMs) : null,
      status,
      attrs: sanitizeAttrs(spec.attrs || {}),
    };
    // v103-subagent-trace: only subagent spans carry this field.
    const subagent = sanitizeSubagentRef(spec.subagent);
    if (subagent) span.subagent = subagent;
    trace.spans.push(span);
    trace.updatedAt = iso(endedMs !== null ? endedMs : startedMs);
    if (trace.status !== 'running' && !trace._finishing) this._persistTrace(trace, { touch: true });
    return span;
  }

  _appendSpan(trace, spec) {
    return this._newSpan(trace, spec);
  }

  _recomputeMetrics(trace) {
    if (!trace) return null;
    trace.metrics = computeMetrics(trace);
    return trace.metrics;
  }

  _hasSpan(trace, name, predicate = null) {
    if (!trace || !Array.isArray(trace.spans)) return false;
    return trace.spans.some((span) => span && span.name === name && (typeof predicate !== 'function' || predicate(span)));
  }

  _closeSpanById(taskId, spanId, { status = 'ok', endedAtMs = null, attrs = null } = {}) {
    const trace = this._getTrace(taskId);
    if (!trace || !spanId) return null;
    const span = trace.spans.find((item) => item && item.spanId === spanId);
    if (!span) return null;
    const endedMs = toMs(endedAtMs, this.now());
    if (!span.endedAt) {
      span.endedAt = iso(endedMs);
      span.durationMs = Math.max(0, endedMs - toMs(span.startedAt, endedMs));
    }
    span.status = normalizeStatus(status, 'ok');
    if (isObject(attrs)) span.attrs = { ...sanitizeAttrs(span.attrs || {}), ...sanitizeAttrs(attrs) };
    trace.updatedAt = iso(endedMs);
    if (trace.status !== 'running' && !trace._finishing) this._persistTrace(trace, { touch: true });
    return span;
  }

  _indexEntryFor(trace, mtimeMs = null) {
    const updatedMs = toMs(trace.updatedAt, this.now()) || 0;
    return {
      taskId: trace.taskId,
      file: this._fileFor(trace.taskId),
      ownerKey: this._ownerKey(trace.tenantId, trace.userId),
      tenantId: trace.tenantId,
      userId: trace.userId,
      conversationId: trace.conversationId || '',
      startedMs: toMs(trace.startedAt, 0) || 0,
      updatedMs,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : updatedMs,
      summary: this._summary(trace),
    };
  }

  _indexTrace(trace, { mtimeMs = null } = {}) {
    if (!trace || typeof trace.taskId !== 'string' || !trace.taskId) return;
    this.traceIndex.set(trace.taskId, this._indexEntryFor(trace, mtimeMs));
  }

  /**
   * v93 (P2-3): build the in-memory index once (lazy). Only this one-time
   * warm-up scans/reads the traces directory; every later persist/prune/list
   * uses the index. Runs after downtime or when pre-existing files exist.
   */
  _ensureIndex() {
    if (this._indexLoaded) return;
    this._indexLoaded = true;
    let entries = [];
    try {
      entries = fs.readdirSync(this.tracesDir, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      logger.warn('[observability] trace index scan failed', { error: error?.message || String(error) });
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = path.join(this.tracesDir, entry.name);
      try {
        const raw = readJsonFile(file, { label: 'task-trace', fallback: null });
        const trace = this._normalizeLoaded(raw);
        if (!trace) continue;
        if (path.basename(this._fileFor(trace.taskId)) !== entry.name) continue;
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* vanished */ }
        this.traceIndex.set(trace.taskId, this._indexEntryFor(trace, mtimeMs));
      } catch { /* skip unreadable individual traces */ }
    }
  }

  _persistTrace(trace, { touch = true } = {}) {
    if (!trace || typeof trace.taskId !== 'string' || !trace.taskId) return false;
    try {
      if (touch) trace.updatedAt = iso(this.now());
      trace.metrics = computeMetrics(trace);
      fs.mkdirSync(this.tracesDir, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(this.tracesDir, 0o700); } catch { /* best effort */ }
      // v93 (P2-3): warm the index once before writing the new trace, then
      // update it incrementally; prune() below only touches the index.
      this._ensureIndex();
      writeJsonFile(this._fileFor(trace.taskId), this._serialize(trace), { label: 'task-trace' });
      this.cache.set(trace.taskId, trace);
      this._indexTrace(trace, { mtimeMs: toMs(trace.updatedAt, this.now()) || this.now() });
      this.prune();
      return true;
    } catch (error) {
      logger.warn('[observability] trace persist failed', {
        taskId: trace.taskId,
        error: error?.message || String(error),
      });
      return false;
    }
  }

  /**
   * Enforce per-owner and global retention using the in-memory index only
   * (v93 P2-3: no readdir/read/parse-per-file on the persist hot path). Newest
   * `updatedAt` (tie-break: index mtime/touch time) survive; older files are
   * unlinked and evicted from cache/index.
   */
  prune() {
    this._ensureIndex();
    const entries = [...this.traceIndex.values()];
    if (!entries.length) return { removed: 0, kept: 0 };
    entries.sort((a, b) => (b.updatedMs - a.updatedMs) || (b.mtimeMs - a.mtimeMs));
    const perOwner = new Map();
    let kept = 0;
    let removed = 0;
    for (const entry of entries) {
      const ownerCount = perOwner.get(entry.ownerKey) || 0;
      const keep = ownerCount < this.maxTasksPerOwner && kept < this.maxTotalFiles;
      if (keep) {
        perOwner.set(entry.ownerKey, ownerCount + 1);
        kept += 1;
        continue;
      }
      try {
        fs.unlinkSync(entry.file);
        removed += 1;
      } catch { /* another process may have removed it */ }
      this.traceIndex.delete(entry.taskId);
      this.cache.delete(entry.taskId);
    }
    return { removed, kept };
  }

  // -------------------------------------------------------------------------
  // task lifecycle
  // -------------------------------------------------------------------------

  /**
   * Create (or return the existing) trace document for a task. Idempotent.
   * `startedAt` may be an ISO string or ms; defaults to now.
   */
  startTask({
    taskId,
    tenantId,
    userId,
    conversationId,
    taskTraceId = '',
    conversationTraceId = '',
    groupTraceId = '',
    userMessageId = '',
    promptLength = 0,
    model = null,
    startedAt = null,
  } = {}) {
    if (typeof taskId !== 'string' || !taskId) return null;
    const existing = this._getTrace(taskId);
    if (existing) return existing;
    const startedMs = toMs(startedAt, this.now());
    const startedIso = iso(startedMs);
    const trace = this._attachInternals({
      version: OBSERVABILITY_VERSION,
      taskId,
      tenantId: normalizeTenant(tenantId),
      userId: normalizeUser(userId),
      conversationId: normalizeConversation(conversationId),
      taskTraceId: safeStr(taskTraceId, 80),
      conversationTraceId: safeStr(conversationTraceId, 80),
      groupTraceId: safeStr(groupTraceId, 80),
      userMessageId: safeStr(userMessageId, 120),
      status: 'running',
      startedAt: startedIso,
      endedAt: null,
      durationMs: null,
      spans: [],
      metrics: null,
      failureAttribution: null,
      error: null,
      grader: null,
      tokens: normalizeTokens(null),
      usage: null,
      budgetHit: null,
      partial: false,
      createdAt: startedIso,
      updatedAt: startedIso,
    });
    this.cache.set(taskId, trace);
    this._appendSpan(trace, {
      name: 'task.start',
      kind: 'task',
      startedAtMs: startedMs,
      endedAtMs: startedMs,
      status: 'ok',
      parentSpanId: null,
      attrs: {
        taskId,
        conversationId: trace.conversationId || null,
        taskTraceId: trace.taskTraceId || null,
        conversationTraceId: trace.conversationTraceId || null,
        groupTraceId: trace.groupTraceId || null,
        userMessageId: trace.userMessageId || null,
        promptLength: finiteInt(promptLength) || 0,
        model: safeStr(model, 100) || null,
      },
    });
    trace._rootSpanId = trace.spans[0] ? trace.spans[0].spanId : null;
    trace.metrics = computeMetrics(trace);
    return trace;
  }

  // -------------------------------------------------------------------------
  // event / span ingestion
  // -------------------------------------------------------------------------

  /**
   * Raw DSH event hook: tool_call -> `tool_call` span; tool_result ->
   * `tool_result` span with duration / status / errorCode. Correlation follows
   * the same callId-first, FIFO-fallback rule as agent-core/event-stream.js.
   */
  recordRawEvent(taskId, raw) {
    if (!raw || typeof raw !== 'object') return null;
    const trace = this._getTrace(taskId);
    if (!trace) return null;
    const atMs = toMs(raw.ts, this.now());
    const pickCallId = () => {
      const explicit = raw.callId ?? raw.toolCallId ?? raw.stepId ?? '';
      return typeof explicit === 'string' && explicit.trim() ? explicit.trim().slice(0, 200) : '';
    };
    if (raw.type === 'tool_call') {
      const tool = safeStr(raw.tool, 120).trim() || 'tool';
      let callId = pickCallId();
      if (!callId) {
        trace._autoCallSeq = (trace._autoCallSeq || 0) + 1;
        callId = `auto-${trace._autoCallSeq}`;
      }
      const inputObj = parseRawToolInput(raw.input);
      const inputKeys = Object.keys(inputObj).slice(0, 20).map((key) => safeStr(key, 40));
      const attrs = { tool, callId, inputKeys };
      // v103-subagent-trace: the main-flow delegation tool call carries the
      // child's display label / prompt preview (bounded + redacted by
      // sanitizeAttrs). `subagentId` is attached later when the child's
      // started/meta event reveals the matching description.
      if (tool === 'subagent' || tool === 'subagent_fork') {
        const description = cleanText(typeof inputObj.description === 'string' ? inputObj.description : '', 200);
        const childName = cleanText(typeof inputObj.name === 'string' ? inputObj.name : '', 80);
        const promptPreview = cleanText(typeof inputObj.prompt === 'string' ? inputObj.prompt : '', 200);
        if (description) attrs.description = description;
        if (childName) attrs.subagentName = childName;
        if (promptPreview) attrs.promptPreview = promptPreview;
      }
      const callSpan = this._appendSpan(trace, {
        name: 'tool_call',
        kind: 'tool',
        startedAtMs: atMs,
        endedAtMs: atMs,
        status: 'ok',
        attrs,
      });
      let map = this.pendingTools.get(taskId);
      if (!map) {
        map = new Map();
        this.pendingTools.set(taskId, map);
      }
      if (map.size >= 200) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(callId, { tool, startedAtMs: atMs });
      return callSpan;
    }
    if (raw.type === 'tool_result') {
      let callId = pickCallId();
      let pending = null;
      const map = this.pendingTools.get(taskId);
      if (map) {
        if (callId && map.has(callId)) {
          pending = map.get(callId);
          map.delete(callId);
        } else if (!callId && map.size) {
          const firstKey = map.keys().next().value;
          pending = map.get(firstKey);
          callId = firstKey;
          map.delete(firstKey);
        }
        if (map.size === 0) this.pendingTools.delete(taskId);
      }
      if (!callId) {
        trace._autoCallSeq = (trace._autoCallSeq || 0) + 1;
        callId = `auto-${trace._autoCallSeq}`;
      }
      const tool = (pending && pending.tool) || safeStr(raw.tool, 120).trim() || 'tool';
      const startedMs = pending ? pending.startedAtMs : atMs;
      const failed = Boolean(raw.error) || raw.status === 'failed' || raw.status === 'error';
      const errorCode = failed ? this._extractErrorCode(raw) : null;
      // v103-subagent-trace: keep the result span attributed when its call
      // span was already linked to a subagent.
      let linkedSubagentId = '';
      let linkedSubagentName = '';
      for (const span of trace.spans) {
        if (!span || span.name !== 'tool_call' || !isObject(span.attrs)) continue;
        if (span.attrs.callId !== callId || !span.attrs.subagentId) continue;
        linkedSubagentId = span.attrs.subagentId;
        linkedSubagentName = span.attrs.subagentName || '';
        break;
      }
      return this._appendSpan(trace, {
        name: 'tool_result',
        kind: 'tool',
        startedAtMs: startedMs,
        endedAtMs: atMs,
        status: failed ? 'error' : 'ok',
        attrs: {
          tool,
          callId,
          ...(linkedSubagentId ? { subagentId: linkedSubagentId } : {}),
          ...(linkedSubagentName ? { subagentName: linkedSubagentName } : {}),
          ...(errorCode ? { errorCode } : {}),
        },
      });
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // v103-subagent-trace: per-subagent spans + attribution
  // -------------------------------------------------------------------------

  _subagentState(trace) {
    let state = this.subagentState.get(trace.taskId);
    if (!state) {
      state = { nextIndex: 1, byId: new Map() };
      for (const span of trace.spans) {
        const ref = sanitizeSubagentRef(span && span.subagent);
        if (!ref) continue;
        state.byId.set(ref.id, ref);
        state.nextIndex = Math.max(state.nextIndex, ref.index + 1);
      }
      this.subagentState.set(trace.taskId, state);
    }
    return state;
  }

  /** Upsert one subagent ref (assigning 01, 02, ... in first-seen order). */
  _upsertSubagentRef(trace, event) {
    const id = safeStr(event.subagentId, 200).trim();
    if (!id) return null;
    const state = this._subagentState(trace);
    const incomingName = cleanText(typeof event.subagentName === 'string' ? event.subagentName : '', 120);
    const incomingDesc = cleanText(typeof event.description === 'string' ? event.description : '', 200);
    let ref = state.byId.get(id);
    let changed = false;
    if (!ref) {
      ref = {
        id,
        name: incomingName,
        description: incomingDesc,
        index: state.nextIndex,
        label: subagentLabel(state.nextIndex),
      };
      state.nextIndex += 1;
      state.byId.set(id, ref);
      changed = true;
    } else {
      if (incomingName && ref.name !== incomingName) { ref.name = incomingName; changed = true; }
      if (incomingDesc && ref.description !== incomingDesc) { ref.description = incomingDesc; changed = true; }
    }
    if (changed) {
      // Backfill metadata on spans emitted before the label arrived.
      for (const span of trace.spans) {
        if (!span || !span.subagent || span.subagent.id !== id) continue;
        span.subagent = { ...ref };
        if (isObject(span.attrs)) {
          if (ref.name) span.attrs.subagentName = cleanText(ref.name, 120);
          if (ref.description) span.attrs.description = cleanText(ref.description, 200);
        }
      }
    }
    return ref;
  }

  /** Attach subagentId to the main-flow `subagent` tool_call span(s) matching label. */
  _linkSubagentToolCall(trace, ref) {
    if (!trace || !ref || !ref.description) return;
    const want = ref.description;
    for (let i = trace.spans.length - 1; i >= 0; i -= 1) {
      const span = trace.spans[i];
      if (!span || span.name !== 'tool_call' || !isObject(span.attrs)) continue;
      const tool = span.attrs.tool;
      if (tool !== 'subagent' && tool !== 'subagent_fork') continue;
      if (span.attrs.subagentId) continue;
      const desc = typeof span.attrs.description === 'string' ? span.attrs.description : '';
      if (!desc) continue;
      if (!(desc === want || desc.startsWith(want) || want.startsWith(desc))) continue;
      span.attrs.subagentId = cleanText(ref.id, 200);
      if (ref.name) span.attrs.subagentName = cleanText(ref.name, 120);
      if (span.attrs.callId) {
        for (const sibling of trace.spans) {
          if (!sibling || sibling.name !== 'tool_result' || !isObject(sibling.attrs)) continue;
          if (sibling.attrs.callId === span.attrs.callId && !sibling.attrs.subagentId) {
            sibling.attrs.subagentId = cleanText(ref.id, 200);
            if (ref.name) sibling.attrs.subagentName = cleanText(ref.name, 120);
          }
        }
      }
      break;
    }
  }

  _closePendingSubagentTools(trace, ref, atMs, event) {
    const map = this.pendingSubagentTools.get(trace.taskId);
    if (!map) return;
    for (const [key, entry] of [...map]) {
      if (!entry || entry.subagentId !== ref.id) continue;
      map.delete(key);
      this._appendSpan(trace, {
        name: 'subagent.tool_result',
        kind: 'tool',
        startedAtMs: entry.startedAtMs,
        endedAtMs: atMs,
        status: event && event.status === 'cancelled' ? 'cancelled' : 'error',
        subagent: { ...ref },
        attrs: {
          subagentId: ref.id,
          subagentName: ref.name || null,
          description: ref.description || null,
          tool: entry.tool,
          callId: entry.callId,
          errorCode: 'TOOL_RESULT_MISSING',
        },
      });
    }
    if (map.size === 0) this.pendingSubagentTools.delete(trace.taskId);
  }

  /**
   * v103-subagent-trace: ingest one normalized subagent event (from
   * agent-core/event-stream.js normalizeEvent) and turn it into
   * `subagent.start` / `subagent.message` / `subagent.tool_call` /
   * `subagent.tool_result` / `subagent.finish` spans on the parent task trace.
   * Each span carries `subagent: { id, name, description, index, label }`.
   * `eventType:'meta'` and `thinking` only update metadata / are ignored.
   */
  recordSubagentEvent(taskId, event) {
    if (!event || typeof event !== 'object' || event.type !== 'subagent') return null;
    const trace = this._getTrace(taskId);
    if (!trace) return null;
    const ref = this._upsertSubagentRef(trace, event);
    if (!ref) return null;
    const atMs = toMs(event.ts, this.now());
    const subagent = { ...ref };
    const commonAttrs = {
      subagentId: ref.id,
      subagentName: ref.name || null,
      description: ref.description || null,
    };

    if (event.phase === 'started') {
      this._linkSubagentToolCall(trace, ref);
      const existing = trace.spans.find((span) => span && span.name === 'subagent.start'
        && span.subagent && span.subagent.id === ref.id);
      if (existing) {
        if (isObject(existing.attrs)) {
          if (ref.name) existing.attrs.subagentName = cleanText(ref.name, 120);
          if (ref.description) existing.attrs.description = cleanText(ref.description, 200);
          if (event.promptPreview) existing.attrs.promptPreview = cleanText(event.promptPreview, 200);
        }
        return existing;
      }
      return this._appendSpan(trace, {
        name: 'subagent.start',
        kind: 'subagent',
        startedAtMs: atMs,
        endedAtMs: atMs,
        status: 'ok',
        subagent,
        attrs: {
          ...commonAttrs,
          promptPreview: event.promptPreview ? cleanText(event.promptPreview, 200) : null,
          parentSessionId: safeStr(event.parentSessionId, 200) || null,
          origin: safeStr(event.origin, 20) || null,
          ...(event.delegationDepth !== undefined ? { delegationDepth: finiteInt(event.delegationDepth) } : {}),
          ...(event.provider ? { provider: safeStr(event.provider, 80) } : {}),
        },
      });
    }

    if (event.phase === 'finished') {
      this._linkSubagentToolCall(trace, ref);
      this._closePendingSubagentTools(trace, ref, atMs, event);
      return this._appendSpan(trace, {
        name: 'subagent.finish',
        kind: 'subagent',
        startedAtMs: atMs,
        endedAtMs: atMs,
        status: event.status === 'cancelled' ? 'cancelled' : event.status === 'error' ? 'error' : 'ok',
        subagent,
        attrs: {
          ...commonAttrs,
          stopReason: safeStr(event.stopReason, 40) || null,
          status: safeStr(event.status, 20) || null,
          ...(event.finalTextPreview ? { finalTextPreview: cleanText(event.finalTextPreview, 200) } : {}),
          ...(event.errorCode ? { errorCode: cleanCode(event.errorCode) } : {}),
        },
      });
    }

    const eventType = safeStr(event.eventType, 40) || '';
    if (eventType === 'meta') {
      this._linkSubagentToolCall(trace, ref);
      return null;
    }
    if (eventType === 'text') {
      const text = typeof event.text === 'string' ? event.text : '';
      if (!text.trim()) return null;
      const messageIndex = trace.spans.filter((span) => span && span.name === 'subagent.message'
        && span.subagent && span.subagent.id === ref.id).length + 1;
      return this._appendSpan(trace, {
        name: 'subagent.message',
        kind: 'llm_turn',
        startedAtMs: atMs,
        endedAtMs: atMs,
        status: 'ok',
        subagent,
        attrs: { ...commonAttrs, messageIndex, textLength: text.length },
      });
    }
    if (eventType === 'thinking' || eventType === 'status') return null;
    if (eventType === 'tool_call') {
      const tool = safeStr(event.tool, 120).trim() || 'tool';
      let callId = safeStr(event.callId, 200).trim();
      if (!callId) {
        trace._autoCallSeq = (trace._autoCallSeq || 0) + 1;
        callId = `sub-${ref.id.slice(0, 40)}-${trace._autoCallSeq}`;
      }
      const inputKeys = Array.isArray(event.inputKeys)
        ? event.inputKeys.slice(0, 20).map((key) => safeStr(key, 40))
        : [];
      const callSpan = this._appendSpan(trace, {
        name: 'subagent.tool_call',
        kind: 'tool',
        startedAtMs: atMs,
        endedAtMs: atMs,
        status: 'ok',
        subagent,
        attrs: {
          ...commonAttrs,
          tool,
          callId,
          inputKeys,
          ...(event.inputPreview ? { inputPreview: cleanText(event.inputPreview, 300) } : {}),
        },
      });
      let map = this.pendingSubagentTools.get(taskId);
      if (!map) {
        map = new Map();
        this.pendingSubagentTools.set(taskId, map);
      }
      if (map.size >= 400) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(`${ref.id}\x00${callId}`, { tool, subagentId: ref.id, callId, startedAtMs: atMs });
      return callSpan;
    }
    if (eventType === 'tool_result') {
      let callId = safeStr(event.callId, 200).trim();
      let pending = null;
      const map = this.pendingSubagentTools.get(taskId);
      if (map) {
        if (callId && map.has(`${ref.id}\x00${callId}`)) {
          pending = map.get(`${ref.id}\x00${callId}`);
          map.delete(`${ref.id}\x00${callId}`);
        } else if (!callId) {
          for (const [key, value] of map) {
            if (value && value.subagentId === ref.id) {
              pending = value;
              callId = value.callId;
              map.delete(key);
              break;
            }
          }
        }
        if (map.size === 0) this.pendingSubagentTools.delete(taskId);
      }
      const tool = (pending && pending.tool) || safeStr(event.tool, 120).trim() || 'tool';
      if (!callId) {
        trace._autoCallSeq = (trace._autoCallSeq || 0) + 1;
        callId = `sub-${ref.id.slice(0, 40)}-${trace._autoCallSeq}`;
      }
      const failed = event.status === 'error' || event.status === 'failed' || Boolean(event.errorCode);
      const errorCode = failed ? (cleanCode(event.errorCode || 'TOOL_ERROR') || 'TOOL_ERROR') : null;
      return this._appendSpan(trace, {
        name: 'subagent.tool_result',
        kind: 'tool',
        startedAtMs: pending ? pending.startedAtMs : atMs,
        endedAtMs: atMs,
        status: failed ? 'error' : 'ok',
        subagent,
        attrs: {
          ...commonAttrs,
          tool,
          callId,
          ...(errorCode ? { errorCode } : {}),
          ...(event.resultPreview ? { resultPreview: cleanText(event.resultPreview, 300) } : {}),
        },
      });
    }
    return null;
  }

  _extractErrorCode(raw) {
    const err = raw && raw.error;
    if (isObject(err)) {
      for (const key of ['code', 'errorCode', 'error', 'type', 'kind']) {
        const value = err[key];
        if (typeof value === 'string' && value.trim()) {
          const code = cleanCode(value);
          if (code) return code;
        }
      }
    }
    if (typeof err === 'string' && err.trim()) {
      const match = /^([A-Za-z][A-Za-z0-9_.-]{1,60})/.exec(err.trim());
      if (match && /^[A-Z0-9_.-]+$/.test(match[1])) return cleanCode(match[1]);
      return 'TOOL_ERROR';
    }
    for (const key of ['errorCode', 'code']) {
      const value = raw && raw[key];
      if (typeof value === 'string' && value.trim()) {
        const code = cleanCode(value);
        if (code) return code;
      }
    }
    return 'TOOL_ERROR';
  }

  /** Normalized gateway event hook: chat.message + agent.phase + error. */
  recordAgentEvent(taskId, event) {
    if (!event || typeof event !== 'object') return null;
    const trace = this._getTrace(taskId);
    if (!trace) return null;
    const atMs = toMs(event.ts, this.now());
    if (event.type === 'chat.message') {
      const index = trace.spans.filter((span) => span && span.name === 'chat.message').length + 1;
      return this._appendSpan(trace, {
        name: 'chat.message',
        kind: 'llm_turn',
        startedAtMs: atMs,
        endedAtMs: atMs,
        status: 'ok',
        attrs: {
          role: safeStr(event.role, 20) || 'agent',
          messageId: safeStr(event.messageId, 160) || null,
          groupTraceId: safeStr(event.groupTraceId, 80) || null,
          messageIndex: index,
          textLength: typeof event.text === 'string' ? event.text.length : 0,
          stream: safeStr(event.stream, 20) || 'snapshot',
        },
      });
    }
    if (event.type === 'agent.phase') {
      const phase = safeStr(event.phase, 40) || 'unknown';
      return this._appendSpan(trace, {
        name: 'agent.phase',
        kind: 'agent',
        startedAtMs: atMs,
        endedAtMs: atMs,
        status: phase === 'error' ? 'error' : 'ok',
        attrs: {
          phase,
          label: safeStr(event.label, 120) || null,
          final: event.final === true,
          ...(event.code ? { errorCode: cleanCode(event.code) } : {}),
        },
      });
    }
    if (event.type === 'error') {
      return this._appendSpan(trace, {
        name: 'error',
        kind: 'agent',
        startedAtMs: atMs,
        endedAtMs: atMs,
        status: 'error',
        attrs: {
          errorCode: cleanCode(event.code || 'DSH_ERROR'),
          messageLength: typeof event.message === 'string' ? event.message.length : 0,
        },
      });
    }
    return null;
  }

  /** Approval card requested: instant `approval.required` + open wait span. */
  recordApprovalRequired(taskId, record) {
    if (!record || typeof record !== 'object') return null;
    const trace = this._getTrace(taskId);
    if (!trace) return null;
    const requestId = safeStr(record.requestId, 120);
    if (!requestId) return null;
    if (this.pendingApprovals.has(requestId)) return null;
    const atMs = toMs(record.createdAtMs, this.now());
    const kind = safeStr(record.kind, 32) || 'browser';
    const host = safeStr(record.host, 200) || '*';
    const baseAttrs = {
      requestId,
      kind,
      host,
      autoApproved: record.autoApproved === true,
      autoApproveReason: safeStr(record.autoApproveReason, 40) || null,
      approvalTraceId: safeStr(record.traceId, 80) || null,
    };
    const required = this._appendSpan(trace, {
      name: 'approval.required',
      kind: 'approval',
      startedAtMs: atMs,
      endedAtMs: atMs,
      status: 'ok',
      attrs: baseAttrs,
    });
    const waitSpan = this._appendSpan(trace, {
      name: 'approval.decided',
      kind: 'approval',
      startedAtMs: atMs,
      endedAtMs: null,
      status: 'running',
      attrs: baseAttrs,
    });
    this.pendingApprovals.set(requestId, {
      taskId: trace.taskId,
      spanId: waitSpan ? waitSpan.spanId : null,
    });
    if (kind === 'browser') {
      const acquireSpan = this._appendSpan(trace, {
        name: 'sandbox.acquire',
        kind: 'sandbox',
        startedAtMs: atMs,
        endedAtMs: null,
        status: 'running',
        attrs: {
          requestId,
          host,
          autoApproved: record.autoApproved === true,
          approvalTraceId: safeStr(record.traceId, 80) || null,
        },
      });
      this.pendingAcquires.set(requestId, {
        taskId: trace.taskId,
        spanId: acquireSpan ? acquireSpan.spanId : null,
      });
    }
    return required;
  }

  /**
   * Approval card decided (approved / denied / expired / cancelled). Closes the
   * `approval.decided` wait span and, for browser requests, the
   * `sandbox.acquire` span. When a browser session already exists, records
   * `sandbox.ready` too (the acquire handler also reports it explicitly).
   */
  recordApprovalDecided(taskId, record, eventType) {
    if (!record || typeof record !== 'object') return null;
    const requestId = safeStr(record.requestId, 120);
    if (!requestId) return null;
    const pending = this.pendingApprovals.get(requestId);
    const effectiveTaskId = pending ? pending.taskId : taskId;
    const trace = this._getTrace(effectiveTaskId);
    if (!trace) {
      this.pendingApprovals.delete(requestId);
      return null;
    }
    const atMs = toMs(record.decidedAtMs, this.now());
    const approved = eventType === 'sandbox.ready';
    const cancelled = eventType === 'sandbox.cancelled';
    const decision = approved ? 'approved'
      : eventType === 'sandbox.denied' ? 'denied'
        : eventType === 'sandbox.expired' ? 'expired'
          : 'cancelled';
    const status = approved ? 'ok' : (cancelled ? 'cancelled' : 'error');
    const errorCode = approved ? null
      : decision === 'denied' ? 'APPROVAL_DENIED'
        : decision === 'expired' ? 'APPROVAL_EXPIRED'
          : 'APPROVAL_CANCELLED';
    const kind = safeStr(record.kind, 32) || 'browser';
    const attrs = {
      requestId,
      decision,
      scope: safeStr(record.decisionScope || record.scope, 32) || null,
      autoApproved: record.autoApproved === true,
      kind,
      host: safeStr(record.host, 200) || '*',
      approvalTraceId: safeStr(record.traceId, 80) || null,
      ...(errorCode ? { errorCode } : {}),
    };
    if (pending && pending.spanId) {
      this._closeSpanById(effectiveTaskId, pending.spanId, { status, endedAtMs: atMs, attrs });
    } else if (!this._hasSpan(trace, 'approval.decided', (span) => span.attrs && span.attrs.requestId === requestId)) {
      this._appendSpan(trace, {
        name: 'approval.decided',
        kind: 'approval',
        startedAtMs: toMs(record.createdAtMs, atMs),
        endedAtMs: atMs,
        status,
        attrs,
      });
    }
    this.pendingApprovals.delete(requestId);

    const acquirePending = this.pendingAcquires.get(requestId);
    if (kind === 'browser' || acquirePending) {
      if (approved && record.sessionId) {
        this._recordSandboxReady(trace, {
          requestId,
          sessionId: record.sessionId,
          sandboxTraceId: record.sandboxTraceId || null,
          reused: false,
          host: record.host || '*',
          autoApproved: record.autoApproved === true,
          atMs,
        });
      } else if (!approved) {
        if (acquirePending && acquirePending.spanId) {
          this._closeSpanById(effectiveTaskId, acquirePending.spanId, {
            status: cancelled ? 'cancelled' : 'error',
            endedAtMs: atMs,
            attrs: { errorCode },
          });
        }
        this.pendingAcquires.delete(requestId);
      }
      // approved without a session yet: keep sandbox.acquire open until
      // recordSandboxReady() reports the real browser session.
    }
    return trace;
  }

  _recordSandboxReady(trace, info = {}) {
    if (!trace) return null;
    const atMs = toMs(info.atMs, this.now());
    const requestId = safeStr(info.requestId, 120);
    const sessionId = safeStr(info.sessionId, 200);
    const sandboxTraceId = safeStr(info.sandboxTraceId, 80) || null;
    const host = safeStr(info.host, 200) || '*';
    const reused = info.reused === true;
    if (requestId) {
      const acquirePending = this.pendingAcquires.get(requestId);
      if (acquirePending && acquirePending.spanId) {
        this._closeSpanById(trace.taskId, acquirePending.spanId, {
          status: 'ok',
          endedAtMs: atMs,
          attrs: {
            sessionId: sessionId || null,
            sandboxTraceId,
            reused,
            host,
            ...(info.autoApproved === true ? { autoApproved: true } : {}),
          },
        });
      }
      this.pendingAcquires.delete(requestId);
      if (this._hasSpan(trace, 'sandbox.ready', (span) => span.attrs
        && span.attrs.requestId === requestId
        && (!sessionId || span.attrs.sessionId === sessionId))) {
        return null;
      }
    } else if (reused) {
      this._appendSpan(trace, {
        name: 'sandbox.acquire',
        kind: 'sandbox',
        startedAtMs: atMs,
        endedAtMs: atMs,
        status: 'ok',
        attrs: { reused: true, sessionId: sessionId || null, sandboxTraceId, host },
      });
    }
    return this._appendSpan(trace, {
      name: 'sandbox.ready',
      kind: 'sandbox',
      startedAtMs: atMs,
      endedAtMs: atMs,
      status: 'ok',
      attrs: {
        requestId: requestId || null,
        sessionId: sessionId || null,
        sandboxTraceId,
        reused,
        host,
        ...(info.autoApproved === true ? { autoApproved: true } : {}),
      },
    });
  }

  /**
   * Explicit browser-sandbox-ready report from the gateway (session exists).
   * `reused:true` + no requestId also records the acquire event for a live
   * session that was reused without an approval card.
   */
  recordSandboxReady(taskId, info = {}) {
    const trace = this._getTrace(taskId);
    if (!trace) return null;
    return this._recordSandboxReady(trace, info);
  }

  recordScriptOpen(taskId, info = {}) {
    const trace = this._getTrace(taskId);
    if (!trace) return null;
    const startedMs = toMs(info.startedAtMs, this.now());
    const endedMs = toMs(info.endedAtMs, this.now());
    const ok = info.ok !== false;
    return this._appendSpan(trace, {
      name: 'script.sandbox.open',
      kind: 'script',
      startedAtMs: startedMs,
      endedAtMs: endedMs,
      status: ok ? 'ok' : 'error',
      attrs: {
        sandboxId: safeStr(info.sandboxId, 80) || null,
        scriptSandboxTraceId: safeStr(info.scriptSandboxTraceId, 80) || null,
        reused: info.reused === true,
        temporary: info.temporary === true,
        decisionScope: safeStr(info.decisionScope, 32) || null,
        autoApproved: info.autoApproved === true,
        requestId: safeStr(info.requestId, 120) || null,
        ...(ok ? {} : { errorCode: cleanCode(info.errorCode || 'SCRIPT_SANDBOX_OPEN_FAILED') }),
      },
    });
  }

  recordScriptRun(taskId, info = {}) {
    const trace = this._getTrace(taskId);
    if (!trace) return null;
    const endedMs = toMs(info.endedAtMs, this.now());
    let startedMs = toMs(info.startedAtMs, null);
    if (startedMs === null) {
      const duration = Number(info.durationMs);
      startedMs = Number.isFinite(duration) && duration >= 0 ? Math.max(0, endedMs - duration) : endedMs;
    }
    const ok = info.ok === true;
    const errorCode = ok ? null : cleanCode(info.errorCode || 'SCRIPT_RUN_FAILED');
    return this._appendSpan(trace, {
      name: 'script.run',
      kind: 'script',
      startedAtMs: startedMs,
      endedAtMs: endedMs,
      status: ok ? 'ok' : 'error',
      attrs: {
        runId: safeStr(info.runId, 80) || null,
        sandboxId: safeStr(info.sandboxId, 80) || null,
        scriptSandboxTraceId: safeStr(info.scriptSandboxTraceId, 80) || null,
        language: safeStr(info.language, 32) || null,
        network: safeStr(info.network, 20) || null,
        exitCode: Number.isFinite(Number(info.exitCode)) ? Number(info.exitCode) : null,
        signal: safeStr(info.signal, 32) || null,
        timedOut: info.timedOut === true,
        failureKind: safeStr(info.failureKind, 32) || null,
        temporary: info.temporary === true,
        ...(errorCode ? { errorCode } : {}),
      },
    });
  }

  /**
   * Grader completion (auto or manual). Appends a `grader.run` span and folds
   * the sanitized grade summary into the finished trace, re-persisting it.
   */
  recordGrader(taskId, info = {}, ctx = null) {
    const trace = this._getTrace(taskId);
    if (!trace) return null;
    if (ctx) {
      const tenantId = normalizeTenant(ctx.tenantId);
      const userId = normalizeUser(ctx.userId);
      if (trace.tenantId !== tenantId || trace.userId !== userId) return null;
    }
    const startedMs = toMs(info.startedAtMs, this.now());
    const endedMs = toMs(info.endedAtMs, this.now());
    const ok = info.ok !== false;
    const success = info.success === true ? true : info.success === false ? false : null;
    const errorCode = ok ? null : cleanCode(info.error || info.ungradedReason || 'GRADER_FAILED');
    const score = Number.isFinite(Number(info.score)) ? Number(info.score) : null;
    const verdict = safeStr(info.verdict, 40) || null;
    const failureReason = cleanText(info.failureReason || '', OBSERVABILITY_DEFAULTS.maxErrorChars) || null;
    const gradeTraceId = safeStr(info.gradeTraceId, 80) || null;
    const attrs = {
      success,
      verdict,
      score,
      failureReason,
      gradeTraceId,
      ungraded: success === null,
      criteriaCount: finiteInt(info.criteriaCount),
      gotchasCount: finiteInt(info.gotchasCount),
      injectionDetected: info.injectionDetected === true,
      auto: info.auto === true,
      ...(errorCode ? { errorCode } : {}),
    };
    trace._finishing = true;
    let span;
    try {
      span = this._appendSpan(trace, {
        name: 'grader.run',
        kind: 'grader',
        startedAtMs: startedMs,
        endedAtMs: endedMs,
        status: ok ? 'ok' : 'error',
        attrs,
      });
      trace.grader = {
        ok,
        success,
        verdict,
        score,
        failureReason,
        gradeTraceId,
        ...(errorCode ? { errorCode } : {}),
        updatedAt: iso(endedMs),
      };
      trace.metrics = computeMetrics(trace);
    } finally {
      trace._finishing = false;
    }
    if (trace.status !== 'running') this._persistTrace(trace, { touch: true });
    return span;
  }

  // -------------------------------------------------------------------------
  // finish / failure attribution
  // -------------------------------------------------------------------------

  finishTask(taskId, {
    status = null,
    ok = null,
    error = null,
    message = null,
    errorCode = null,
    budgetHit = null,
    partial = false,
    tokens = null,
    toolCalls = null,
    toolErrors = null,
    endedAt = null,
  } = {}) {
    const trace = this._getTrace(taskId);
    if (!trace) return null;
    if (trace.status !== 'running') return this.publicTrace(trace);
    const endedMs = toMs(endedAt, this.now());
    const finalStatus = normalizeTaskStatus(status, ok);
    const rawError = error !== null && error !== undefined ? error : message;
    let finalCode = deriveErrorCode(errorCode, rawError);
    if (!finalCode && finalStatus === 'cancelled') finalCode = 'CANCELLED';
    if (!finalCode && finalStatus === 'error') finalCode = 'TASK_FAILED';
    const finalMessage = cleanText(rawError === null || rawError === undefined ? '' : rawError, OBSERVABILITY_DEFAULTS.maxErrorChars);

    trace._finishing = true;
    try {
      // Close tool calls that never produced a result.
      const toolMap = this.pendingTools.get(taskId);
      if (toolMap) {
        for (const [callId, entry] of toolMap) {
          this._appendSpan(trace, {
            name: 'tool_result',
            kind: 'tool',
            startedAtMs: entry.startedAtMs,
            endedAtMs: endedMs,
            status: finalStatus === 'cancelled' ? 'cancelled' : 'error',
            attrs: { tool: entry.tool, callId, errorCode: 'TOOL_RESULT_MISSING' },
          });
        }
        this.pendingTools.delete(taskId);
      }
      // v103-subagent-trace: drop per-task subagent correlation state.
      this.pendingSubagentTools.delete(taskId);
      this.subagentState.delete(taskId);
      // Close approvals / acquires still waiting for this task.
      for (const [requestId, pending] of [...this.pendingApprovals]) {
        if (!pending || pending.taskId !== taskId) continue;
        if (pending.spanId) {
          this._closeSpanById(taskId, pending.spanId, {
            status: finalStatus === 'cancelled' ? 'cancelled' : 'error',
            endedAtMs: endedMs,
            attrs: { decision: 'task_ended', errorCode: 'TASK_ENDED' },
          });
        }
        this.pendingApprovals.delete(requestId);
      }
      for (const [requestId, pending] of [...this.pendingAcquires]) {
        if (!pending || pending.taskId !== taskId) continue;
        if (pending.spanId) {
          this._closeSpanById(taskId, pending.spanId, {
            status: finalStatus === 'cancelled' ? 'cancelled' : 'error',
            endedAtMs: endedMs,
            attrs: { errorCode: 'TASK_ENDED' },
          });
        }
        this.pendingAcquires.delete(requestId);
      }
      // Close any other still-running span (e.g. a span whose handler threw).
      for (const span of trace.spans) {
        if (!span || span.status !== 'running' || span.endedAt) continue;
        const startedMs = toMs(span.startedAt, endedMs);
        span.endedAt = iso(endedMs);
        span.durationMs = Math.max(0, endedMs - startedMs);
        span.status = finalStatus === 'cancelled' ? 'cancelled' : 'error';
        if (!isObject(span.attrs)) span.attrs = {};
        if (!span.attrs.errorCode) span.attrs.errorCode = 'TASK_ENDED';
      }
      // Ensure the terminal agent.phase is represented even for paths that
      // never emitted a normalized final event (e.g. agent-core unavailable).
      if (!trace.spans.some((span) => span && span.name === 'agent.phase' && span.attrs && span.attrs.final === true)) {
        this._appendSpan(trace, {
          name: 'agent.phase',
          kind: 'agent',
          startedAtMs: endedMs,
          endedAtMs: endedMs,
          status: finalStatus === 'done' ? 'ok' : (finalStatus === 'cancelled' ? 'cancelled' : 'error'),
          attrs: {
            phase: finalStatus === 'done' ? 'done' : (finalStatus === 'cancelled' ? 'cancelled' : 'error'),
            label: finalStatus,
            final: true,
            ...(finalCode ? { errorCode: finalCode } : {}),
          },
        });
      }
      trace.status = finalStatus;
      trace.endedAt = iso(endedMs);
      trace.durationMs = Math.max(0, endedMs - toMs(trace.startedAt, endedMs));
      trace.tokens = normalizeTokens(tokens || trace.tokens);
      trace.usage = { toolCalls: finiteInt(toolCalls), toolErrors: finiteInt(toolErrors) };
      trace.error = (finalCode || finalMessage)
        ? { code: finalCode || 'TASK_FAILED', message: finalMessage || finalCode || '' }
        : null;
      trace.budgetHit = typeof budgetHit === 'string' && budgetHit ? budgetHit : null;
      trace.partial = partial === true;
      trace.metrics = computeMetrics(trace);
      const finishSpan = this._appendSpan(trace, {
        name: 'task.finish',
        kind: 'task',
        startedAtMs: toMs(trace.startedAt, endedMs),
        endedAtMs: endedMs,
        status: finalStatus === 'done' ? 'ok' : (finalStatus === 'cancelled' ? 'cancelled' : 'error'),
        attrs: {
          status: finalStatus,
          ok: finalStatus === 'done',
          ...(finalCode ? { errorCode: finalCode } : {}),
          ...(finalMessage ? { errorMessage: finalMessage } : {}),
          budgetHit: trace.budgetHit,
          partial: trace.partial,
          llmTurns: trace.metrics.llmTurns,
          toolCalls: trace.metrics.toolCalls,
          toolErrors: trace.metrics.toolErrors,
          totalTokens: trace.metrics.totalTokens,
        },
      });
      if (!finishSpan) {
        // Trace was already at the span cap; keep the terminal event anyway by
        // replacing the oldest completed non-task span.
        const index = trace.spans.findIndex((span) => span
          && span.status !== 'running'
          && span.name !== 'task.start'
          && span.name !== 'task.finish');
        if (index !== -1) {
          trace.spans.splice(index, 1);
          this._appendSpan(trace, {
            name: 'task.finish',
            kind: 'task',
            startedAtMs: toMs(trace.startedAt, endedMs),
            endedAtMs: endedMs,
            status: finalStatus === 'done' ? 'ok' : (finalStatus === 'cancelled' ? 'cancelled' : 'error'),
            attrs: {
              status: finalStatus,
              ok: finalStatus === 'done',
              ...(finalCode ? { errorCode: finalCode } : {}),
              ...(finalMessage ? { errorMessage: finalMessage } : {}),
              budgetHit: trace.budgetHit,
              partial: trace.partial,
              llmTurns: trace.metrics.llmTurns,
              toolCalls: trace.metrics.toolCalls,
              toolErrors: trace.metrics.toolErrors,
              totalTokens: trace.metrics.totalTokens,
            },
          });
        }
      }
      trace.metrics = computeMetrics(trace);
      trace.failureAttribution = classifyFailure(trace);
      trace.updatedAt = iso(endedMs);
    } finally {
      trace._finishing = false;
    }
    this._persistTrace(trace, { touch: false });
    return this.publicTrace(trace);
  }

  // -------------------------------------------------------------------------
  // owner-scoped reads / cleanup
  // -------------------------------------------------------------------------

  _matchesOwner(trace, tenantId, userId) {
    return Boolean(trace)
      && trace.tenantId === normalizeTenant(tenantId)
      && trace.userId === normalizeUser(userId);
  }

  _collectTraces(ctx, { conversationId = '' } = {}) {
    const tenantId = normalizeTenant(ctx && ctx.tenantId);
    const userId = normalizeUser(ctx && ctx.userId);
    const ownerKey = this._ownerKey(tenantId, userId);
    const byTask = new Map();
    // v93 (P2-3): select the owner's taskIds from the in-memory index instead
    // of readdir/parsing every trace file. Traces are loaded lazily via the
    // cache (one read per trace on first use, then cached).
    this._ensureIndex();
    for (const entry of this.traceIndex.values()) {
      if (entry.ownerKey !== ownerKey) continue;
      if (conversationId && entry.conversationId !== conversationId) continue;
      const trace = this._getTrace(entry.taskId);
      if (!trace || !this._matchesOwner(trace, tenantId, userId)) continue;
      if (conversationId && trace.conversationId !== conversationId) continue;
      byTask.set(trace.taskId, trace);
    }
    for (const trace of this.cache.values()) {
      if (!this._matchesOwner(trace, tenantId, userId)) continue;
      if (conversationId && trace.conversationId !== conversationId) continue;
      byTask.set(trace.taskId, trace);
    }
    return [...byTask.values()].sort((a, b) => {
      const aMs = toMs(a.startedAt, 0) || 0;
      const bMs = toMs(b.startedAt, 0) || 0;
      return bMs - aMs;
    });
  }

  publicTrace(trace) {
    if (!trace) return null;
    return {
      version: OBSERVABILITY_VERSION,
      taskId: trace.taskId,
      tenantId: trace.tenantId,
      userId: trace.userId,
      conversationId: trace.conversationId,
      taskTraceId: trace.taskTraceId || '',
      conversationTraceId: trace.conversationTraceId || '',
      groupTraceId: trace.groupTraceId || '',
      userMessageId: trace.userMessageId || '',
      status: trace.status,
      startedAt: trace.startedAt,
      endedAt: trace.endedAt === undefined ? null : trace.endedAt,
      durationMs: trace.durationMs === undefined ? null : trace.durationMs,
      spans: (trace.spans || []).map(cloneSpan).filter(Boolean),
      metrics: computeMetrics(trace),
      failureAttribution: sanitizeDiagnostic(trace.failureAttribution) || null,
      error: sanitizeDiagnostic(trace.error) || null,
      grader: sanitizeDiagnostic(trace.grader) || null,
      tokens: normalizeTokens(trace.tokens),
      budgetHit: trace.budgetHit || null,
      partial: trace.partial === true,
      createdAt: trace.createdAt,
      updatedAt: trace.updatedAt,
    };
  }

  _summary(trace) {
    return {
      taskId: trace.taskId,
      taskTraceId: trace.taskTraceId || '',
      conversationTraceId: trace.conversationTraceId || '',
      groupTraceId: trace.groupTraceId || '',
      userMessageId: trace.userMessageId || '',
      conversationId: trace.conversationId,
      status: trace.status,
      startedAt: trace.startedAt,
      endedAt: trace.endedAt === undefined ? null : trace.endedAt,
      durationMs: trace.durationMs === undefined ? null : trace.durationMs,
      metrics: computeMetrics(trace),
      failureAttribution: sanitizeDiagnostic(trace.failureAttribution) || null,
      error: sanitizeDiagnostic(trace.error) || null,
      grader: sanitizeDiagnostic(trace.grader) || null,
      budgetHit: trace.budgetHit || null,
      partial: trace.partial === true,
      spanCount: Array.isArray(trace.spans) ? trace.spans.length : 0,
      createdAt: trace.createdAt,
      updatedAt: trace.updatedAt,
    };
  }

  /** Owner-scoped full trace. Cross-user / unknown taskId -> null. */
  get(ctx, taskId) {
    if (typeof taskId !== 'string' || !taskId) return null;
    const trace = this._getTrace(taskId);
    if (!trace || !this._matchesOwner(trace, ctx && ctx.tenantId, ctx && ctx.userId)) return null;
    return this.publicTrace(trace);
  }

  /** Owner-scoped summaries, newest task first. */
  list(ctx, { limit = 20, conversationId = '' } = {}) {
    const max = positiveInt(limit, 20, 0, 100);
    if (max === 0) return [];
    const conv = normalizeConversation(conversationId);
    const tenantId = normalizeTenant(ctx && ctx.tenantId);
    const userId = normalizeUser(ctx && ctx.userId);
    const ownerKey = this._ownerKey(tenantId, userId);
    // v93 (P2-3): list serves summaries from the index (+ live cache) without
    // reading/parsing every trace file.
    this._ensureIndex();
    const byTask = new Map();
    for (const entry of this.traceIndex.values()) {
      if (entry.ownerKey !== ownerKey) continue;
      if (conv && entry.conversationId !== conv) continue;
      byTask.set(entry.taskId, entry.summary);
    }
    for (const trace of this.cache.values()) {
      if (!this._matchesOwner(trace, tenantId, userId)) continue;
      if (conv && trace.conversationId !== conv) continue;
      byTask.set(trace.taskId, this._summary(trace));
    }
    return [...byTask.values()]
      .sort((a, b) => {
        const aMs = toMs(a.startedAt, 0) || 0;
        const bMs = toMs(b.startedAt, 0) || 0;
        return bMs - aMs;
      })
      .slice(0, max);
  }

  /** Owner-scoped aggregate failure / tool / error-code statistics. */
  stats(ctx) {
    const traces = this._collectTraces(ctx);
    const out = {
      tasks: traces.length,
      completed: 0,
      failed: 0,
      cancelled: 0,
      running: 0,
      failureCategories: {},
      errorCodes: {},
      tools: {},
      spanCounts: {},
      totalDurationMs: 0,
      finishedTasks: 0,
      avgDurationMs: null,
      totalTokens: 0,
      totalLlmTurns: 0,
      totalToolCalls: 0,
      totalToolErrors: 0,
      approvalWaitMs: 0,
      sandboxAcquireMs: 0,
      graderRuns: 0,
      graderErrors: 0,
    };
    const bump = (map, key, by = 1) => {
      if (!key) return;
      map[key] = (map[key] || 0) + by;
    };
    for (const trace of traces) {
      if (trace.status === 'done') out.completed += 1;
      else if (trace.status === 'cancelled') out.cancelled += 1;
      else if (trace.status === 'running') out.running += 1;
      else out.failed += 1;
      if (trace.failureAttribution && trace.failureAttribution.category) {
        bump(out.failureCategories, trace.failureAttribution.category);
      }
      if (trace.error && trace.error.code) bump(out.errorCodes, trace.error.code);
      const metrics = computeMetrics(trace);
      out.totalLlmTurns += metrics.llmTurns;
      out.totalToolCalls += metrics.toolCalls;
      out.totalToolErrors += metrics.toolErrors;
      out.totalTokens += metrics.totalTokens;
      out.approvalWaitMs += metrics.approvalWaitMs;
      out.sandboxAcquireMs += metrics.sandboxAcquireMs;
      out.graderRuns += metrics.graderRuns;
      out.graderErrors += metrics.graderErrors;
      if (metrics.totalDurationMs !== null) {
        out.totalDurationMs += metrics.totalDurationMs;
        out.finishedTasks += 1;
      }
      for (const span of trace.spans || []) {
        if (!span || typeof span.name !== 'string') continue;
        bump(out.spanCounts, span.name);
        const attrs = span.attrs || {};
        if (span.name === 'tool_call') {
          const tool = attrs.tool || 'tool';
          if (!out.tools[tool]) out.tools[tool] = { calls: 0, failures: 0 };
          out.tools[tool].calls += 1;
        } else if (span.name === 'tool_result') {
          const tool = attrs.tool || 'tool';
          if (!out.tools[tool]) out.tools[tool] = { calls: 0, failures: 0 };
          if (span.status === 'error') {
            out.tools[tool].failures += 1;
            if (attrs.errorCode) bump(out.errorCodes, attrs.errorCode);
          }
        } else if (span.status === 'error' && attrs.errorCode
          && span.name !== 'task.finish' && span.name !== 'agent.phase') {
          // Task-level error codes are counted once via trace.error above;
          // only leaf failures contribute additional span-level counts.
          bump(out.errorCodes, attrs.errorCode);
        }
      }
    }
    out.avgDurationMs = out.finishedTasks > 0
      ? Math.round(out.totalDurationMs / out.finishedTasks)
      : null;
    out.errorCodes = Object.entries(out.errorCodes)
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => (b.count - a.count) || a.code.localeCompare(b.code));
    out.tools = Object.entries(out.tools)
      .map(([tool, value]) => ({ tool, calls: value.calls, failures: value.failures }))
      .sort((a, b) => (b.calls - a.calls) || (b.failures - a.failures) || a.tool.localeCompare(b.tool));
    return out;
  }

  removeOwner(ctx) {
    const tenantId = normalizeTenant(ctx && ctx.tenantId);
    const userId = normalizeUser(ctx && ctx.userId);
    const ownerKey = this._ownerKey(tenantId, userId);
    let removed = 0;
    // v93 (P2-3): use the index (no readdir/read/parse per file).
    this._ensureIndex();
    for (const entry of [...this.traceIndex.values()]) {
      if (entry.ownerKey !== ownerKey) continue;
      try {
        fs.unlinkSync(entry.file);
        removed += 1;
      } catch { /* ignore */ }
      this.traceIndex.delete(entry.taskId);
      this.cache.delete(entry.taskId);
    }
    for (const trace of [...this.cache.values()]) {
      if (!this._matchesOwner(trace, tenantId, userId)) continue;
      this.cache.delete(trace.taskId);
    }
    return removed;
  }

  removeConversation(ctx) {
    const tenantId = normalizeTenant(ctx && ctx.tenantId);
    const userId = normalizeUser(ctx && ctx.userId);
    const conversationId = normalizeConversation(ctx && ctx.conversationId);
    if (!conversationId) return 0;
    const ownerKey = this._ownerKey(tenantId, userId);
    let removed = 0;
    this._ensureIndex();
    for (const entry of [...this.traceIndex.values()]) {
      if (entry.ownerKey !== ownerKey) continue;
      if (entry.conversationId !== conversationId) continue;
      try {
        fs.unlinkSync(entry.file);
        removed += 1;
      } catch { /* ignore */ }
      this.traceIndex.delete(entry.taskId);
      this.cache.delete(entry.taskId);
    }
    for (const trace of [...this.cache.values()]) {
      if (!this._matchesOwner(trace, tenantId, userId)) continue;
      if (trace.conversationId !== conversationId) continue;
      this.cache.delete(trace.taskId);
    }
    return removed;
  }
}

export default ObservabilityStore;
