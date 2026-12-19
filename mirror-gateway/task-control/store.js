// v3.8 task control — per-conversation task-control state
// (pause / resume / ask / answer). Keyed by `${tenant}\0${user}\0${conversationId}`
// and persisted to mirror-gateway/.data/task-control.json with atomic tmp+rename
// writes. Zero dependencies, Node 24 ESM, same style as scheduler/store.js.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'task-control.json');

const SEP = '\u0000';
// v49-budget: 'failed' marks tasks whose agent run ended in TIMEOUT/error so
// the control record stays consistent with the task registry/inbox.
const STATUSES = new Set(['running', 'paused', 'done', 'cancelled', 'failed']);
// Terminal states: pause/resume/cancel must never resurrect or relabel them.
const TERMINAL_STATUSES = new Set(['done', 'cancelled', 'failed']);
const MAX_TASKS = 200;
const MAX_QUESTIONS = 50;
const MAX_OPTIONS = 20;
const MAX_ID = 200;
const MAX_PROMPT = 2000;
const MAX_TEXT = 2000;
const MAX_DESC = 300;
const MAX_ANSWER = 8000;

function nowIso() {
  return new Date().toISOString();
}

function cleanText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'task-control',
    fallback: () => ({ version: 1, conversations: {} }),
    validate: (value) => Boolean(
      value && typeof value === 'object' && value.conversations
      && typeof value.conversations === 'object' && !Array.isArray(value.conversations),
    ),
  });
}

function writeStore(store) {
  // v68 (DATA P2-2): every mutator holds withFileLockSync(STORE_FILE) around
  // its read-modify-write; a second process sharing MIRROR_DATA_DIR can no
  // longer interleave between the read and this atomic tmp+rename.
  writeJsonFile(STORE_FILE, store, { label: 'task-control' });
}

function ownerKey(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  return `${c.tenantId || 'default'}${SEP}${c.userId || 'default'}${SEP}${c.conversationId || 'default'}`;
}

function cloneItem(item) {
  const source = item && typeof item === 'object' ? item : {};
  return {
    ...source,
    questions: (Array.isArray(source.questions) ? source.questions : []).map((q) => ({
      ...q,
      options: Array.isArray(q.options) ? q.options.slice() : [],
    })),
  };
}

function findTask(store, key, taskId) {
  const list = store.conversations[key] || [];
  return list.find((item) => item && item.taskId === taskId) || null;
}

function normalizeOptions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const opt of raw.slice(0, MAX_OPTIONS)) {
    if (opt && typeof opt === 'object') {
      const label = cleanText(opt.label == null ? opt.text : opt.label, MAX_ID);
      if (!label) continue;
      const entry = { label };
      const description = cleanText(opt.description, MAX_DESC);
      if (description) entry.description = description;
      out.push(entry);
    } else {
      const label = cleanText(opt, MAX_ID);
      if (label) out.push(label);
    }
  }
  return out;
}

function normalizeAnswer(answer) {
  if (answer == null) return '';
  if (typeof answer === 'string') return cleanText(answer, MAX_ANSWER);
  return answer;
}

export class TaskControlStore {
  /** Register a task as running. Idempotent: an existing record is returned. */
  create(ctx, opts = {}) {
    return withFileLockSync(STORE_FILE, () => this._createLocked(ctx, opts), { label: 'task-control' });
  }

  _createLocked(ctx, opts = {}) {
    const taskId = cleanText(opts.taskId, MAX_ID);
    if (!taskId) return { ok: false, error: 'INVALID_TASK_ID', message: '需要 taskId' };
    const store = readStore();
    const key = ownerKey(ctx);
    const list = store.conversations[key] || [];
    const existing = findTask(store, key, taskId);
    if (existing) return { ok: true, item: cloneItem(existing), existed: true };
    if (list.length >= MAX_TASKS) {
      return { ok: false, error: 'TOO_MANY_TASKS', message: `每个会话最多 ${MAX_TASKS} 个受控任务` };
    }
    const ts = nowIso();
    const item = {
      taskId,
      prompt: cleanText(opts.prompt, MAX_PROMPT),
      status: 'running',
      pausedAt: null,
      questions: [],
      summary: '',
      createdAt: ts,
      updatedAt: ts,
    };
    store.conversations[key] = [...list, item];
    writeStore(store);
    return { ok: true, item: cloneItem(item) };
  }

  pause(ctx, taskId) {
    return this._setStatus(ctx, taskId, 'paused', { pausedAt: nowIso() });
  }

  resume(ctx, taskId) {
    return this._setStatus(ctx, taskId, 'running', { pausedAt: null });
  }

  cancel(ctx, taskId) {
    return this._setStatus(ctx, taskId, 'cancelled', { pausedAt: null });
  }

  /**
   * Generic patch used by the gateway when a task finishes (status:'done' |
   * 'failed', summary:'…'). Only the whitelisted fields are accepted.
   */
  update(ctx, taskId, patch = {}) {
    return withFileLockSync(STORE_FILE, () => this._updateLocked(ctx, taskId, patch), { label: 'task-control' });
  }

  _updateLocked(ctx, taskId, patch = {}) {
    const id = cleanText(taskId, MAX_ID);
    const store = readStore();
    const key = ownerKey(ctx);
    const existing = findTask(store, key, id);
    if (!existing) return { ok: false, error: 'NOT_FOUND' };
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'status') && !STATUSES.has(patch.status)) {
      return { ok: false, error: 'INVALID_STATUS', message: 'status 必须是 running|paused|done|cancelled|failed' };
    }
    // v66 (P1-4): terminal states are sticky for update() too. The runner's
    // finish call must never overwrite an already-recorded done/failed/cancelled
    // outcome (e.g. a cancel that raced a normal completion).
    if (TERMINAL_STATUSES.has(existing.status)) {
      return {
        ok: false,
        error: 'INVALID_STATE',
        message: `任务已结束（${existing.status}），无法变更状态`,
        item: cloneItem(existing),
      };
    }
    const next = {
      ...existing,
      ...(patch && typeof patch.status === 'string' ? { status: patch.status } : {}),
      ...(patch && typeof patch.summary === 'string' ? { summary: cleanText(patch.summary, MAX_TEXT) } : {}),
      ...(patch && typeof patch.prompt === 'string' ? { prompt: cleanText(patch.prompt, MAX_PROMPT) } : {}),
      ...(patch && Object.prototype.hasOwnProperty.call(patch, 'pausedAt') ? { pausedAt: patch.pausedAt || null } : {}),
      updatedAt: nowIso(),
    };
    store.conversations[key] = (store.conversations[key] || []).map((item) => (item === existing ? next : item));
    writeStore(store);
    return { ok: true, item: cloneItem(next) };
  }

  _setStatus(ctx, taskId, status, extra = {}) {
    return withFileLockSync(STORE_FILE, () => this._setStatusLocked(ctx, taskId, status, extra), { label: 'task-control' });
  }

  _setStatusLocked(ctx, taskId, status, extra = {}) {
    const id = cleanText(taskId, MAX_ID);
    const store = readStore();
    const key = ownerKey(ctx);
    const existing = findTask(store, key, id);
    if (!existing) return { ok: false, error: 'NOT_FOUND' };
    const item = cloneItem(existing);
    // v54 P2-1: only running/paused tasks may be paused/resumed/cancelled.
    // Terminal records (done/failed/cancelled) keep their real outcome.
    if (TERMINAL_STATUSES.has(existing.status)) {
      return {
        ok: false,
        error: 'INVALID_STATE',
        message: `任务已结束（${existing.status}），无法变更状态`,
        item,
      };
    }
    if (!STATUSES.has(existing.status)) {
      return { ok: false, error: 'INVALID_STATE', message: '任务状态无效', item };
    }
    // pause on paused / resume on running are idempotent no-ops.
    if (existing.status === status) return { ok: true, item };
    const ts = nowIso();
    const next = { ...existing, ...extra, status, updatedAt: ts };
    store.conversations[key] = (store.conversations[key] || []).map((entry) => (entry === existing ? next : entry));
    writeStore(store);
    return { ok: true, item: cloneItem(next) };
  }

  /** Append a pending question. Returns the questionId string, or null. */
  ask(ctx, taskId, opts = {}) {
    return withFileLockSync(STORE_FILE, () => this._askLocked(ctx, taskId, opts), { label: 'task-control' });
  }

  _askLocked(ctx, taskId, opts = {}) {
    const id = cleanText(taskId, MAX_ID);
    const question = cleanText(opts.question, MAX_TEXT);
    if (!question) return null;
    const store = readStore();
    const key = ownerKey(ctx);
    const existing = findTask(store, key, id);
    if (!existing || existing.questions.length >= MAX_QUESTIONS) return null;
    const options = normalizeOptions(opts.options);
    const ts = nowIso();
    const questionId = crypto.randomBytes(6).toString('hex');
    const entry = {
      id: questionId,
      question,
      options,
      // A question without choices must always remain answerable.
      allowFreeText: options.length ? Boolean(opts.allowFreeText) : true,
      answer: null,
      answeredAt: null,
      createdAt: ts,
    };
    const next = {
      ...existing,
      questions: [...existing.questions, entry],
      updatedAt: ts,
    };
    store.conversations[key] = (store.conversations[key] || []).map((item) => (item === existing ? next : item));
    writeStore(store);
    return questionId;
  }

  /** Fill in an answer. Idempotent: an already-answered question is returned. */
  answer(ctx, taskId, questionId, answer) {
    return withFileLockSync(STORE_FILE, () => this._answerLocked(ctx, taskId, questionId, answer), { label: 'task-control' });
  }

  _answerLocked(ctx, taskId, questionId, answer) {
    const id = cleanText(taskId, MAX_ID);
    const qid = cleanText(questionId, MAX_ID);
    const store = readStore();
    const key = ownerKey(ctx);
    const existing = findTask(store, key, id);
    if (!existing) return { ok: false, error: 'NOT_FOUND' };
    const index = existing.questions.findIndex((q) => q && q.id === qid);
    if (index === -1) return { ok: false, error: 'QUESTION_NOT_FOUND' };
    const current = existing.questions[index];
    if (current.answer != null) return { ok: true, question: { ...current } };
    const ts = nowIso();
    const answered = { ...current, answer: normalizeAnswer(answer), answeredAt: ts };
    const next = {
      ...existing,
      questions: existing.questions.map((q, i) => (i === index ? answered : q)),
      updatedAt: ts,
    };
    store.conversations[key] = (store.conversations[key] || []).map((item) => (item === existing ? next : item));
    writeStore(store);
    return { ok: true, question: { ...answered } };
  }

  /** List conversation tasks, optionally filtered by status. */
  list(ctx, { status } = {}) {
    const store = readStore();
    const list = store.conversations[ownerKey(ctx)] || [];
    const items = list.filter((item) => item && (status ? item.status === status : true));
    return items.map(cloneItem);
  }

  get(ctx, taskId) {
    const store = readStore();
    const found = findTask(store, ownerKey(ctx), cleanText(taskId, MAX_ID));
    return found ? cloneItem(found) : null;
  }

  /** Remove every task-control record for one conversation (session delete). */
  removeConversation(ctx) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      if (!(key in store.conversations)) return { ok: true, removed: 0 };
      const list = store.conversations[key];
      const removed = Array.isArray(list) ? list.length : 0;
      delete store.conversations[key];
      writeStore(store);
      return { ok: true, removed };
    }, { label: 'task-control' });
  }

  /** Questions still awaiting an answer (answer === null). */
  pendingQuestions(ctx, taskId) {
    const item = this.get(ctx, taskId);
    if (!item) return [];
    return item.questions.filter((q) => q && q.answer == null).map((q) => ({ ...q }));
  }
}

export { ownerKey, STATUSES };
