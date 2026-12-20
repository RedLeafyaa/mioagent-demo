// Independent rubric-grader results, per (tenant, user), gateway side.
// ROADMAP #12 / RESEARCH-v48 Top 2: the grader runs in a fresh DSH session and
// stores its verdict OUTSIDE the sandbox; the raw grader output never goes into
// conversation messages. One record per taskId (re-running a task's grade
// overwrites that record). Zero third-party dependencies; every write is atomic
// (tmp file + rename), mirroring mirror-gateway/feedback/store.js.
//
// Record shape:
//   { id, taskId, conversationId, prompt, finalText, verdict, score,
//     success, failureReason, gotchas:[{origin,text}],
//     criteria:[{id,pass,reason,evidence?}], injectionDetected,
//     createdAt, updatedAt }
// `verdict` accepts either a normalised label ('pass'|'fail'|'ungraded') or
// the full object returned by gradeTask(); when it is an object the other
// fields are derived from it. `success` is true/false/null (null = 未验收,
// which must NOT be displayed as a pass).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';
// v80-hashid: grader records carry a derived, verifiable gradeTraceId.
import { getDefaultTrace } from '../trace-id.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'grader.json');

const MAX_ITEMS = 200;
const MAX_ID = 200;
const MAX_PROMPT = 8000;
const MAX_FINAL_TEXT = 20000;
const MAX_FAILURE_REASON = 1000;
const MAX_GOTCHAS = 10;
const MAX_GOTCHA_ORIGIN = 200;
const MAX_GOTCHA_TEXT = 400;
const MAX_CRITERIA = 20;
const MAX_CRITERION_ID = 64;
const MAX_CRITERION_REASON = 500;
const MAX_CRITERION_EVIDENCE = 300;
const VERDICTS = new Set(['pass', 'fail', 'ungraded']);

function nowIso() { return new Date().toISOString(); }

function newId() { return crypto.randomBytes(6).toString('hex'); }

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'grader',
    fallback: () => ({ version: 1, users: {} }),
    validate: (value) => Boolean(value && typeof value === 'object' && value.users && typeof value.users === 'object' && !Array.isArray(value.users)),
  });
}

function writeStore(store) {
  writeJsonFile(STORE_FILE, store, { label: 'grader' });
}

function ownerKey(ctx) {
  return `${ctx?.tenantId || 'default'}\u0000${ctx?.userId || 'default'}`;
}

function cleanLine(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// Prompt/finalText are multi-line; keep newlines, drop other control chars.
function cleanMultiline(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanId(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_ID);
}

function deepClone(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return null; }
}

function normalizeSuccess(value) {
  if (value === true) return true;
  if (value === false) return false;
  if (typeof value === 'number') return value === 1 ? true : (value === 0 ? false : null);
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (['true', 'pass', 'passed', 'yes', 'success', 'ok', 'accepted'].includes(t)) return true;
    if (['false', 'fail', 'failed', 'no', 'error', 'rejected'].includes(t)) return false;
  }
  return null;
}

// 0..100; a bare fraction (0 < n < 1) is treated as a percentage.
function normalizeScore(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  let v = n;
  if (v > 0 && v < 1) v *= 100;
  return Math.min(100, Math.max(0, Math.round(v * 10) / 10));
}

function normalizeVerdictLabel(value, success) {
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (t === 'pass' || t === 'passed' || t === 'accepted' || t === 'success' || t === 'ok') return 'pass';
    if (t === 'fail' || t === 'failed' || t === 'rejected' || t === 'error') return 'fail';
    if (t === 'ungraded' || t === 'unknown' || t === 'pending') return 'ungraded';
  }
  return success === true ? 'pass' : (success === false ? 'fail' : 'ungraded');
}

function sanitizeGotchas(raw) {
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    let origin = '';
    let text = '';
    if (typeof item === 'string') {
      text = cleanLine(item, MAX_GOTCHA_TEXT);
    } else if (item && typeof item === 'object') {
      origin = cleanLine(item.origin ?? item.site ?? item.domain ?? item.url ?? '', MAX_GOTCHA_ORIGIN);
      text = cleanLine(item.text ?? item.tip ?? item.message ?? item.note ?? '', MAX_GOTCHA_TEXT);
    }
    if (!text) continue;
    out.push({ origin, text });
    if (out.length >= MAX_GOTCHAS) break;
  }
  return out;
}

function normalizeCriterionPass(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : (value === 0 ? false : null);
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (['true', 'pass', 'passed', 'yes', 'ok'].includes(t)) return true;
    if (['false', 'fail', 'failed', 'no'].includes(t)) return false;
  }
  return null;
}

function sanitizeCriteria(raw) {
  const out = [];
  for (let i = 0; i < (Array.isArray(raw) ? raw : []).length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const pass = normalizeCriterionPass(item.pass ?? item.passed ?? item.ok);
    if (pass === null) continue;
    const idRaw = item.id ?? item.criterionId ?? (i + 1);
    const id = cleanLine(String(idRaw), MAX_CRITERION_ID) || String(i + 1);
    const entry = {
      id,
      pass,
      reason: cleanLine(item.reason ?? item.explanation ?? item.detail ?? '', MAX_CRITERION_REASON),
    };
    const evidence = cleanLine(item.evidence ?? item.evidenceText ?? '', MAX_CRITERION_EVIDENCE);
    if (evidence) entry.evidence = evidence;
    out.push(entry);
    if (out.length >= MAX_CRITERIA) break;
  }
  return out;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/** Normalise the verdict when it is a full grade object. */
function sanitizeVerdictObject(obj, fallbackSuccess, fallbackScore, fallbackFailureReason, fallbackGotchas, fallbackCriteria, fallbackInjection) {
  const success = normalizeSuccess(firstDefined(obj.success, obj.passed, obj.pass, obj.overall)) ?? fallbackSuccess;
  const score = normalizeScore(obj.score) ?? fallbackScore;
  const failureReason = cleanMultiline(obj.failureReason ?? obj.failure_reason ?? obj.reason ?? '', MAX_FAILURE_REASON) || fallbackFailureReason;
  const gotchasRaw = obj.gotchas !== undefined ? obj.gotchas : fallbackGotchas;
  const gotchas = sanitizeGotchas(gotchasRaw);
  const criteriaRaw = obj.criteria !== undefined ? obj.criteria : fallbackCriteria;
  const criteria = sanitizeCriteria(criteriaRaw);
  const injectionDetected = typeof obj.injectionDetected === 'boolean'
    ? obj.injectionDetected
    : (typeof obj.injection_detected === 'boolean' ? obj.injection_detected : fallbackInjection);
  return {
    success,
    score,
    failureReason,
    gotchas,
    criteria,
    injectionDetected,
    verdict: normalizeVerdictLabel('', success),
  };
}

/** Build the normalised fields shared by add() and read-time sanitising. */
function buildFields(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const vObj = raw.verdict && typeof raw.verdict === 'object' && !Array.isArray(raw.verdict) ? raw.verdict : null;

  let success = normalizeSuccess(firstDefined(
    raw.success,
    vObj ? firstDefined(vObj.success, vObj.passed, vObj.pass, vObj.overall) : undefined,
  ));
  let score = normalizeScore(firstDefined(raw.score, vObj ? vObj.score : undefined));
  let failureReason = cleanMultiline(firstDefined(raw.failureReason, vObj ? firstDefined(vObj.failureReason, vObj.failure_reason, vObj.reason) : undefined) ?? '', MAX_FAILURE_REASON);
  let gotchas = sanitizeGotchas(firstDefined(raw.gotchas, vObj ? vObj.gotchas : undefined));
  let criteria = sanitizeCriteria(firstDefined(raw.criteria, vObj ? vObj.criteria : undefined));
  let injectionDetected = typeof raw.injectionDetected === 'boolean'
    ? raw.injectionDetected
    : (typeof raw.injection_detected === 'boolean' ? raw.injection_detected : (vObj ? (vObj.injectionDetected ?? vObj.injection_detected) : undefined));
  if (typeof injectionDetected !== 'boolean') injectionDetected = false;

  let verdict;
  if (vObj) {
    verdict = sanitizeVerdictObject(vObj, success, score, failureReason, gotchas, criteria, injectionDetected);
    success = verdict.success;
    score = verdict.score;
    failureReason = verdict.failureReason;
    gotchas = verdict.gotchas;
    criteria = verdict.criteria;
    injectionDetected = verdict.injectionDetected;
  } else {
    verdict = normalizeVerdictLabel(typeof raw.verdict === 'string' ? raw.verdict : '', success);
    // A string verdict can disambiguate a missing success flag.
    if (success === null) success = verdict === 'pass' ? true : (verdict === 'fail' ? false : null);
  }

  return {
    conversationId: cleanId(raw.conversationId),
    prompt: cleanMultiline(raw.prompt, MAX_PROMPT),
    finalText: cleanMultiline(raw.finalText, MAX_FINAL_TEXT),
    verdict,
    score,
    success,
    failureReason,
    gotchas,
    criteria,
    injectionDetected,
  };
}

function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const taskId = cleanId(raw.taskId);
  if (!taskId) return null;
  const fields = buildFields(raw);
  const createdAt = typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso();
  return {
    id: typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : newId(),
    taskId,
    ...fields,
    createdAt,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : createdAt,
  };
}

/** Sanitise a stored list for one owner; keep only the newest MAX_ITEMS. */
function sanitizeList(raw) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    const entry = sanitizeEntry(item);
    if (!entry || seen.has(entry.taskId)) continue;
    seen.add(entry.taskId);
    out.push(entry);
  }
  if (out.length > MAX_ITEMS) out.splice(0, out.length - MAX_ITEMS);
  return out;
}

function cloneEntry(entry) {
  return {
    ...entry,
    verdict: deepClone(entry.verdict),
    gotchas: (entry.gotchas || []).map((g) => ({ ...g })),
    criteria: (entry.criteria || []).map((c) => ({ ...c })),
  };
}

export class GraderStore {
  constructor({ trace = null } = {}) {
    // v80-hashid: shared trace registry (injectable for tests).
    this.trace = trace || getDefaultTrace();
  }

  /** v80-hashid: backfill trace fields for grades written before v80. */
  _withTrace(ctx, entry) {
    if (!entry || typeof entry !== 'object' || !entry.taskId) return entry;
    if (entry.gradeTraceId && entry.traceId) return entry;
    try {
      const traceId = entry.gradeTraceId || this.trace.gradeTraceId(ctx, entry.taskId, {
        meta: {
          taskId: entry.taskId,
          conversationId: entry.conversationId || '',
          legacy: !entry.gradeTraceId,
        },
      });
      if (traceId) {
        entry.gradeTraceId = traceId;
        entry.traceId = traceId;
      }
    } catch { /* tracing is additive */ }
    return entry;
  }

  /**
   * Insert or replace the grade for one task (key: taskId).
   * @param {object} ctx {tenantId,userId}
   * @param {object} input {taskId, conversationId, prompt, finalText, verdict,
   *   score, success, failureReason, gotchas, criteria, injectionDetected}
   * @returns {{ok:boolean, created?:boolean, grade?:object, error?:string, message?:string}}
   */
  add(ctx, input = {}) {
    const taskId = cleanId(input?.taskId ?? input?.id);
    if (!taskId) {
      return { ok: false, error: 'MISSING_TASK_ID', message: 'taskId 不能为空' };
    }
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = sanitizeList(store.users[key]);
      const now = nowIso();
      const fields = buildFields(input);

      // v80-hashid: one stable trace id per (owner, task); the record's own
      // id is now the derived grader id for new entries.
      let gradeTraceId = null;
      try {
        gradeTraceId = this.trace.gradeTraceId(ctx, taskId, {
          meta: { taskId, conversationId: fields.conversationId },
        });
      } catch {
        gradeTraceId = null;
      }
      const existing = list.find((entry) => entry.taskId === taskId);
      let entry;
      let created;
      if (existing) {
        entry = {
          ...existing,
          ...fields,
          ...(gradeTraceId ? { traceId: gradeTraceId, gradeTraceId } : {}),
          updatedAt: now,
        };
        Object.assign(existing, entry);
        created = false;
      } else {
        entry = {
          id: gradeTraceId || newId(),
          ...(gradeTraceId ? { traceId: gradeTraceId, gradeTraceId } : {}),
          taskId,
          ...fields,
          createdAt: now,
          updatedAt: now,
        };
        list.push(entry);
        created = true;
      }
      while (list.length > MAX_ITEMS) list.shift(); // drop oldest by insertion order
      store.users[key] = list;
      writeStore(store);
      return { ok: true, created, grade: cloneEntry(entry) };
    }, { label: 'grader' });
  }

  /**
   * List grades for one owner, newest first.
   * @param {object} ctx
   * @param {{limit?:number}} [options] default 50, clamped to 1..200
   * @returns {Array<object>}
   */
  list(ctx, options = {}) {
    const store = readStore();
    const list = sanitizeList(store.users[ownerKey(ctx)]);
    const rawLimit = Number(options?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), MAX_ITEMS)
      : 50;
    return list.slice().reverse().slice(0, limit).map((entry) => this._withTrace(ctx, cloneEntry(entry)));
  }

  /** Return the grade for one task, or null. */
  get(ctx, taskId) {
    const id = cleanId(taskId);
    if (!id) return null;
    const store = readStore();
    const list = sanitizeList(store.users[ownerKey(ctx)]);
    const entry = list.find((item) => item.taskId === id);
    return entry ? this._withTrace(ctx, cloneEntry(entry)) : null;
  }

  /** Remove the grade for one task. */
  remove(ctx, taskId) {
    const id = cleanId(taskId);
    if (!id) return { ok: false, error: 'MISSING_TASK_ID', message: 'taskId 不能为空' };
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = sanitizeList(store.users[key]);
      const next = list.filter((entry) => entry.taskId !== id);
      if (next.length === list.length) {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这条验收结果' };
      }
      store.users[key] = next;
      writeStore(store);
      return { ok: true, removed: id };
    }, { label: 'grader' });
  }
}

export default GraderStore;
