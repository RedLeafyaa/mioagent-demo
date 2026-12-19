// Plan Mode "draft" plans, per tenant + user + conversation. A draft plan is
// produced by a plan-only task and kept until the user approves (with optional
// edits) or rejects it; approval starts the real execution task. Layout mirrors
// scheduler/store.js and inbox/store.js: one JSON file under .data/, atomic
// rename on every write, zero npm dependencies.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'plans.json');
const MAX_ITEMS = 100;
const MAX_PLAN_TEXT = 20000;
const MAX_STEPS = 50;
const MAX_FIELD = 1000;
const STATUSES = new Set(['draft', 'approved', 'rejected']);

function nowIso() { return new Date().toISOString(); }

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'plan',
    fallback: () => ({ version: 1, users: {} }),
    validate: (value) => Boolean(value && typeof value === 'object' && value.users && typeof value.users === 'object' && !Array.isArray(value.users)),
  });
}

function writeStore(store) {
  // v68 (DATA P2-2): every public mutator holds withFileLockSync(STORE_FILE)
  // around its read-modify-write, so a second process sharing
  // MIRROR_DATA_DIR cannot interleave between the read and this atomic write.
  writeJsonFile(STORE_FILE, store, { label: 'plan' });
}

/** tenant\0user\0conversationId — plans are scoped to a conversation. */
function ownerKey(ctx) {
  const source = ctx || {};
  return `${source.tenantId || 'default'}\u0000${source.userId || 'default'}\u0000${source.conversationId || 'default'}`;
}

function clip(value, max) {
  return String(value === undefined || value === null ? '' : value).slice(0, max);
}

function normalizeSteps(raw) {
  if (!Array.isArray(raw)) return [];
  const steps = [];
  for (const item of raw.slice(0, MAX_STEPS)) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      steps.push({
        content: clip(item.content !== undefined ? item.content : item.text, MAX_FIELD),
        status: ['pending', 'in_progress', 'completed'].includes(item.status) ? item.status : 'pending',
      });
    } else {
      const text = clip(item, MAX_FIELD);
      if (text) steps.push({ content: text, status: 'pending' });
    }
  }
  return steps;
}

function normalizePlan(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: String(raw.id || ''),
    taskId: String(raw.taskId || ''),
    planText: typeof raw.planText === 'string' ? raw.planText : '',
    steps: Array.isArray(raw.steps) ? raw.steps : [],
    status: STATUSES.has(raw.status) ? raw.status : 'draft',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
  };
}

export class PlanStore {
  /** Create a draft plan. Returns the created record (never throws). */
  create(ctx, { taskId, planText, steps } = {}) {
    return withFileLockSync(STORE_FILE, () => this._createLocked(ctx, { taskId, planText, steps }), { label: 'plan' });
  }

  _createLocked(ctx, { taskId, planText, steps } = {}) {
    const text = typeof planText === 'string' ? planText.trim() : '';
    if (!text) return { ok: false, error: 'INVALID_PLAN', message: '需要计划内容' };
    if (Array.from(text).length > MAX_PLAN_TEXT) {
      return { ok: false, error: 'INVALID_PLAN', message: `计划不能超过 ${MAX_PLAN_TEXT} 字` };
    }
    const store = readStore();
    const key = ownerKey(ctx);
    const list = Array.isArray(store.users[key]) ? store.users[key] : [];
    const at = nowIso();
    const item = {
      id: crypto.randomBytes(6).toString('hex'),
      taskId: clip(taskId, MAX_FIELD),
      planText: text,
      steps: normalizeSteps(steps),
      status: 'draft',
      createdAt: at,
      updatedAt: at,
    };
    store.users[key] = [...list, item].slice(-MAX_ITEMS);
    writeStore(store);
    return { ...item };
  }

  /**
   * Approve a draft, optionally replacing the plan text the user edited.
   * Returns the plan record, null when absent, or { ok:false, error:'INVALID_STATE' }
   * when the plan is no longer a draft (v44-back P2-1/P2-12: one-shot state
   * machine so an approved/rejected plan can never start a second task).
   */
  approve(ctx, id, { editedPlanText } = {}) {
    return withFileLockSync(STORE_FILE, () => this._approveLocked(ctx, id, { editedPlanText }), { label: 'plan' });
  }

  _approveLocked(ctx, id, { editedPlanText } = {}) {
    const store = readStore();
    const key = ownerKey(ctx);
    const list = Array.isArray(store.users[key]) ? store.users[key] : [];
    const index = list.findIndex((item) => item && item.id === id);
    if (index === -1) return null;
    const existing = list[index];
    if ((existing.status || 'draft') !== 'draft') {
      return { ok: false, error: 'INVALID_STATE', message: '计划已处理，不能重复批准', status: existing.status };
    }
    let planText = typeof existing.planText === 'string' ? existing.planText : '';
    if (typeof editedPlanText === 'string' && editedPlanText.trim()) {
      planText = editedPlanText.trim().slice(0, MAX_PLAN_TEXT);
    }
    const item = { ...existing, status: 'approved', planText, updatedAt: nowIso() };
    store.users[key] = list.map((entry, i) => (i === index ? item : entry));
    writeStore(store);
    return { ...item };
  }

  /**
   * Reject a plan so it can never be executed. Same one-shot guard as approve:
   * only a draft can be rejected; otherwise { ok:false, error:'INVALID_STATE' }.
   */
  reject(ctx, id) {
    return withFileLockSync(STORE_FILE, () => this._rejectLocked(ctx, id), { label: 'plan' });
  }

  _rejectLocked(ctx, id) {
    const store = readStore();
    const key = ownerKey(ctx);
    const list = Array.isArray(store.users[key]) ? store.users[key] : [];
    const index = list.findIndex((item) => item && item.id === id);
    if (index === -1) return null;
    const existing = list[index];
    if ((existing.status || 'draft') !== 'draft') {
      return { ok: false, error: 'INVALID_STATE', message: '计划已处理，不能重复拒绝', status: existing.status };
    }
    const item = { ...existing, status: 'rejected', updatedAt: nowIso() };
    store.users[key] = list.map((entry, i) => (i === index ? item : entry));
    writeStore(store);
    return { ...item };
  }

  /** Read one plan by id, or null. */
  get(ctx, id) {
    const store = readStore();
    const list = store.users[ownerKey(ctx)];
    const found = (Array.isArray(list) ? list : []).find((item) => item && item.id === id);
    return found ? normalizePlan(found) : null;
  }

  /** All plans for this owner, newest first; optional status filter. */
  list(ctx, { status } = {}) {
    const store = readStore();
    const list = store.users[ownerKey(ctx)];
    const items = Array.isArray(list) ? list : [];
    const result = [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (!item) continue;
      if (status && item.status !== status) continue;
      result.push(normalizePlan(item));
    }
    return result;
  }

  /** Delete a plan; returns { ok:false, error:'NOT_FOUND' } when absent. */
  remove(ctx, id) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = Array.isArray(store.users[key]) ? store.users[key] : [];
      const next = list.filter((item) => !item || item.id !== id);
      if (next.length === list.length) return { ok: false, error: 'NOT_FOUND' };
      store.users[key] = next;
      writeStore(store);
      return { ok: true };
    }, { label: 'plan' });
  }
}

export { ownerKey as planOwnerKey };
