// Task receipts: durable record of each finished agent task's run evidence
// (steps, cited/opened sources, final answer), per tenant+user. This is the
// backend store for INNOVATION-v47 §2.2 "任务回执". Layout mirrors
// scheduler/store.js: one JSON file, atomic tmp+rename, owner key tenant\0user.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';
// v80-hashid: receipts carry a derived, verifiable receiptTraceId.
import { getDefaultTrace } from '../trace-id.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'receipts.json');

const RECEIPT_LIMITS = Object.freeze({
  items: 100,          // per tenant+user, oldest dropped
  prompt: 4000,
  finalText: 8000,
  taskId: 120,
  conversationId: 120,
  status: 32,
  steps: 100,
  stepTool: 64,
  stepStatus: 32,
  stepDetail: 500,
  sources: 30,
  sourceUrl: 2048,
  sourceTitle: 200,
  error: 1000,
  diagnosisHints: 12,
  diagnosisHint: 400,
});

// v57-failreceipt: failure diagnosis kinds (INNOVATION-v47 §2.5). Kept as a
// fixed vocabulary so the store and the receipt card agree on labels.
const DIAGNOSIS_KINDS = Object.freeze(['timeout', 'no_sources', 'tool_errors', 'stale_ref', 'blocked']);

function nowIso() { return new Date().toISOString(); }

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clip(value, max) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : String(value);
  return text.length > max ? text.slice(0, max) : text;
}

function clipTrim(value, max) {
  return clip(value, max).trim();
}

function textField(value, max) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : String(value);
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'receipt',
    fallback: () => ({ version: 1, users: {} }),
    validate: (value) => Boolean(
      value && typeof value === 'object' && value.users && typeof value.users === 'object'
      && !Array.isArray(value.users),
    ),
  });
}

function writeStore(store) {
  writeJsonFile(STORE_FILE, store, { label: 'receipt' });
}

function ownerKey(ctx) {
  const tenantId = ctx && ctx.tenantId ? ctx.tenantId : 'default';
  const userId = ctx && ctx.userId ? ctx.userId : 'default';
  return `${tenantId}\u0000${userId}`;
}

/** Keep only well-formed `{ tool, status, detail? }` entries, bounded. */
function normalizeSteps(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (out.length >= RECEIPT_LIMITS.steps) break;
    if (!isObject(entry)) continue;
    const tool = clipTrim(entry.tool, RECEIPT_LIMITS.stepTool);
    if (!tool) continue;
    const status = clipTrim(entry.status, RECEIPT_LIMITS.stepStatus) || 'done';
    const step = { tool, status };
    if (entry.detail !== undefined && entry.detail !== null) {
      const detail = textField(entry.detail, RECEIPT_LIMITS.stepDetail);
      if (detail) step.detail = detail;
    }
    out.push(step);
  }
  return out;
}

/** Keep only well-formed `{ url, title? }` entries, bounded. */
function normalizeSources(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (out.length >= RECEIPT_LIMITS.sources) break;
    if (!isObject(entry)) continue;
    const url = clipTrim(entry.url, RECEIPT_LIMITS.sourceUrl);
    if (!url) continue;
    const source = { url };
    const title = clipTrim(entry.title, RECEIPT_LIMITS.sourceTitle);
    if (title) source.title = title;
    out.push(source);
  }
  return out;
}

const STEP_SUCCESS_STATUSES = new Set([
  'ok', 'success', 'succeeded', 'done', 'completed', 'complete', 'finished', 'passed',
]);
const STEP_FAILURE_STATUSES = new Set([
  'error', 'failed', 'failure', 'fail', 'timeout', 'timedout', 'errored', 'killed', 'aborted',
]);
const FAILURE_STATUSES = new Set(['error', 'failed', 'failure', 'timeout', 'errored', 'killed']);

function stepStatusKey(step) {
  if (!step || step.status === undefined || step.status === null) return '';
  return String(step.status).trim().toLowerCase();
}

function isSuccessfulStep(step) {
  return STEP_SUCCESS_STATUSES.has(stepStatusKey(step));
}

function isFailedStep(step) {
  return STEP_FAILURE_STATUSES.has(stepStatusKey(step));
}

/** Chinese, neutral (never asserting a single root cause) hints per kind. */
function hintsForKind(kind, failedStepCount) {
  switch (kind) {
    case 'timeout':
      return [
        '任务执行超时，可能是目标网站响应慢或步骤过多。',
        '可以缩小目标范围、减少重复操作，或换一个更直接的来源后重试。',
      ];
    case 'no_sources':
      return [
        '本次任务没有拿到可核验的来源。',
        '可以放宽搜索条件、换一个信息源，或直接提供目标链接后重试。',
      ];
    case 'tool_errors':
      return [
        failedStepCount > 0
          ? `有 ${failedStepCount} 个工具步骤失败，最后一步可能已无效。`
          : '部分工具调用失败。',
        '可以查看失败步骤的错误摘要，避免重复同一操作；页面元素定位失败时改用按文字定位或重新扫描页面。',
      ];
    case 'stale_ref':
      return [
        '引用的页面、元素或链接可能已失效或过期。',
        '可以重新打开页面或重新搜索最新来源后再试。',
      ];
    case 'blocked':
      return [
        '当前操作被权限、审批或访问限制阻断。',
        '可以查看审批/权限中心，或由用户接管后重试。',
      ];
    default:
      return [
        '任务失败，但现有步骤中没有归纳出明确的失败类别。',
        '请查看步骤与错误信息，调整任务描述后重试。',
      ];
  }
}

function normalizeDiagnosisKind(value) {
  const key = clipTrim(value, 32).toLowerCase();
  return DIAGNOSIS_KINDS.includes(key) ? key : null;
}

/** Normalize a caller-supplied diagnosis, filling hints/partial when absent. */
function normalizeDiagnosis(raw, fallbackPartial, failedStepCount) {
  if (!isObject(raw)) return null;
  const kind = normalizeDiagnosisKind(raw.kind);
  const rawHints = Array.isArray(raw.hints) ? raw.hints : Array.isArray(raw.tips) ? raw.tips : [];
  const hints = [];
  for (const entry of rawHints) {
    if (hints.length >= RECEIPT_LIMITS.diagnosisHints) break;
    const text = textField(entry, RECEIPT_LIMITS.diagnosisHint);
    if (text && !hints.includes(text)) hints.push(text);
  }
  if (!hints.length) hints.push(...hintsForKind(kind, failedStepCount));
  return {
    kind,
    hints,
    partial: typeof raw.partial === 'boolean' ? raw.partial : fallbackPartial,
  };
}

/**
 * Derive a failure diagnosis from evidence we already have: step
 * success/failure, error details, sources and the optional result flags.
 * Pure and deterministic (no LLM call). Returns `{ kind, hints, partial }`,
 * where kind is one of timeout / no_sources / tool_errors / stale_ref /
 * blocked or null when the evidence does not fit a category.
 */
export function deriveFailureDiagnosis({ steps, sources, error, timedOut, partial } = {}) {
  const safeSteps = Array.isArray(steps) ? steps : [];
  const safeSources = Array.isArray(sources) ? sources : [];
  const failedSteps = safeSteps.filter(isFailedStep);
  const successCount = safeSteps.filter(isSuccessfulStep).length;
  const computedPartial = successCount > 0 || safeSources.length > 0;
  const effectivePartial = typeof partial === 'boolean' ? partial : computedPartial;
  const errorText = typeof error === 'string' ? error : '';
  const failedText = failedSteps
    .map((step) => `${step.tool || ''} ${step.status || ''} ${step.detail || ''}`)
    .join(' ');
  const evidence = `${errorText} ${failedText}`.toLowerCase();
  let kind = null;
  if (
    timedOut === true ||
    /timeout|timed ?out|deadline exceeded|超时|超時/.test(evidence)
  ) {
    kind = 'timeout';
  } else if (
    /blocked|permission denied|forbidden|unauthorized|approval required|access denied|not allowed|\b401\b|\b403\b|权限|拒絕|拒绝|审批|審批|拦截|禁止/.test(evidence)
  ) {
    kind = 'blocked';
  } else if (
    /stale|detached|expired|outdated|no longer (?:exists|attached)|not found|\b404\b|失效|过期|過期|陈旧|不存在/.test(evidence)
  ) {
    kind = 'stale_ref';
  } else if (failedSteps.length > 0) {
    kind = 'tool_errors';
  } else if (safeSources.length === 0) {
    kind = 'no_sources';
  }
  return {
    kind,
    hints: hintsForKind(kind, failedSteps.length),
    partial: effectivePartial,
  };
}

/** Deep-enough copy so callers cannot mutate the in-memory record shape. */
function cloneItem(item) {
  const copy = {
    ...item,
    steps: Array.isArray(item.steps) ? item.steps.map((step) => ({ ...step })) : [],
    sources: Array.isArray(item.sources) ? item.sources.map((source) => ({ ...source })) : [],
  };
  if (isObject(item.diagnosis)) {
    copy.diagnosis = {
      ...item.diagnosis,
      hints: Array.isArray(item.diagnosis.hints) ? [...item.diagnosis.hints] : [],
    };
  }
  return copy;
}

export class ReceiptStore {
  constructor({ trace = null } = {}) {
    // v80-hashid: shared trace registry (injectable for tests).
    this.trace = trace || getDefaultTrace();
  }

  /** v80-hashid: backfill trace fields for receipts written before v80. */
  _withTrace(ctx, item) {
    if (!item || typeof item !== 'object') return item;
    if (item.receiptTraceId && item.traceId) return item;
    try {
      const traceId = item.receiptTraceId || this.trace.receiptTraceId(ctx, {
        taskId: item.taskId || '',
        receiptId: item.id || '',
        meta: {
          receiptId: item.id || '',
          taskId: item.taskId || '',
          conversationId: item.conversationId || '',
          status: item.status || '',
          legacy: !item.receiptTraceId,
        },
      });
      if (traceId) {
        item.receiptTraceId = traceId;
        item.traceId = traceId;
      }
    } catch { /* tracing is additive */ }
    return item;
  }

  /**
   * Append one task receipt for the ctx owner. Oldest entries are dropped once
   * the owner has more than RECEIPT_LIMITS.items receipts.
   * @returns {{ok:true,item:object}|{ok:false,error:string,message:string}}
   */
  add(ctx, {
    taskId,
    conversationId,
    prompt,
    status,
    steps,
    sources,
    finalText,
    diagnosis,
    error,
    timedOut,
    partial,
  } = {}) {
    const task = clipTrim(taskId, RECEIPT_LIMITS.taskId);
    if (!task) {
      return { ok: false, error: 'INVALID_TASK', message: '需要 taskId' };
    }
    return withFileLockSync(STORE_FILE, () => this._addLocked(ctx, {
      taskId, conversationId, prompt, status, steps, sources, finalText,
      diagnosis, error, timedOut, partial,
    }), { label: 'receipt' });
  }

  _addLocked(ctx, {
    taskId,
    conversationId,
    prompt,
    status,
    steps,
    sources,
    finalText,
    diagnosis,
    error,
    timedOut,
    partial,
  } = {}) {
    const task = clipTrim(taskId, RECEIPT_LIMITS.taskId);
    if (!task) {
      return { ok: false, error: 'INVALID_TASK', message: '需要 taskId' };
    }
    const store = readStore();
    const key = ownerKey(ctx);
    const list = Array.isArray(store.users[key]) ? store.users[key] : [];
    let id = crypto.randomBytes(6).toString('hex');
    while (list.some((item) => item && item.id === id)) {
      id = crypto.randomBytes(6).toString('hex');
    }
    const normalizedSteps = normalizeSteps(steps);
    const normalizedSources = normalizeSources(sources);
    const statusValue = clipTrim(status, RECEIPT_LIMITS.status) || 'done';
    // v80-hashid: derived receipt trace id (parent = task when known, else
    // the conversation). `id` stays the existing opaque receipt key.
    let receiptTraceId = null;
    try {
      receiptTraceId = this.trace.receiptTraceId(ctx, {
        taskId: task,
        receiptId: id,
        meta: {
          receiptId: id,
          taskId: task,
          conversationId: clipTrim(conversationId, RECEIPT_LIMITS.conversationId),
          status: statusValue,
        },
      });
    } catch {
      receiptTraceId = null;
    }
    const failedStatus = FAILURE_STATUSES.has(statusValue.toLowerCase());
    const errorText = textField(error, RECEIPT_LIMITS.error);
    const successCount = normalizedSteps.filter(isSuccessfulStep).length;
    const failedCount = normalizedSteps.filter(isFailedStep).length;
    const computedPartial = successCount > 0 || normalizedSources.length > 0;
    const effectivePartial = typeof partial === 'boolean' ? partial : computedPartial;
    let diagnosisOut = null;
    if (failedStatus) {
      // v57-failreceipt: failures always carry a diagnosis. Caller-provided
      // diagnoses are normalized; otherwise derive from steps/sources/error.
      if (isObject(diagnosis)) {
        diagnosisOut = normalizeDiagnosis(diagnosis, effectivePartial, failedCount);
      } else {
        diagnosisOut = deriveFailureDiagnosis({
          steps: normalizedSteps,
          sources: normalizedSources,
          error: errorText,
          timedOut: timedOut === true,
          partial: effectivePartial,
        });
      }
    } else if (isObject(diagnosis)) {
      diagnosisOut = normalizeDiagnosis(diagnosis, effectivePartial, failedCount);
    }
    const item = {
      id,
      // v80-hashid: traceable, verifiable hash id (generic + kind-specific).
      traceId: receiptTraceId,
      receiptTraceId,
      taskId: task,
      conversationId: clipTrim(conversationId, RECEIPT_LIMITS.conversationId),
      prompt: textField(prompt, RECEIPT_LIMITS.prompt),
      status: statusValue,
      steps: normalizedSteps,
      sources: normalizedSources,
      diagnosis: diagnosisOut,
      partial: effectivePartial,
      finalText: textField(finalText, RECEIPT_LIMITS.finalText),
      ...(errorText ? { error: errorText } : {}),
      createdAt: nowIso(),
    };
    // Keep insertion order (oldest first); list() reverses for display.
    store.users[key] = [...list, item].slice(-RECEIPT_LIMITS.items);
    writeStore(store);
    return { ok: true, item: cloneItem(item) };
  }

  /**
   * Newest first. `limit` is clamped to [0, RECEIPT_LIMITS.items]; omitted or
   * non-numeric means "all" (at most the per-owner cap).
   */
  list(ctx, options = {}) {
    const store = readStore();
    const raw = store.users[ownerKey(ctx)];
    const items = Array.isArray(raw) ? raw : [];
    let max = items.length;
    const limit = isObject(options) ? options.limit : undefined;
    const numeric = Number(limit);
    if (limit !== undefined && limit !== null && limit !== '' && Number.isFinite(numeric)) {
      max = Math.max(0, Math.min(RECEIPT_LIMITS.items, Math.trunc(numeric)));
    }
    const result = [];
    for (let i = items.length - 1; i >= 0 && result.length < max; i -= 1) {
      const item = items[i];
      if (!item) continue;
      result.push(this._withTrace(ctx, cloneItem(item)));
    }
    return result;
  }

  /** Look up one receipt by id within the ctx owner; null when absent. */
  get(ctx, id) {
    const target = typeof id === 'string' ? id : '';
    if (!target) return null;
    const store = readStore();
    const raw = store.users[ownerKey(ctx)];
    const list = Array.isArray(raw) ? raw : [];
    const found = list.find((item) => item && item.id === target);
    return found ? this._withTrace(ctx, cloneItem(found)) : null;
  }

  remove(ctx, id) {
    const target = typeof id === 'string' ? id : '';
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = Array.isArray(store.users[key]) ? store.users[key] : [];
      const next = list.filter((item) => item && item.id !== target);
      if (!target || next.length === list.length) return { ok: false, error: 'NOT_FOUND' };
      store.users[key] = next;
      writeStore(store);
      return { ok: true };
    }, { label: 'receipt' });
  }
}

export { RECEIPT_LIMITS, ownerKey as receiptOwnerKey };
