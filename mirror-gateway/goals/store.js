// Long-term goals, per tenant+user. A goal is a small status record —
// `{id,title,description,status,progress,metric,current,target,targetDate,
//  createdAt,updatedAt}` — that the gateway keeps outside the sandbox and
// that the UI shows as "tracked goals" (progress + status + due date).
// Zero third-party dependencies; all writes are atomic (tmp file + rename).
// Style follows mirror-gateway/memory/store.js and scheduler/store.js.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'goals.json');

const MAX_ITEMS = 20;
const MAX_TITLE = 80;
const MAX_DESCRIPTION = 500;
const MAX_METRIC = 40;
const STATUSES = new Set(['active', 'paused', 'done']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function nowIso() { return new Date().toISOString(); }

function newId() { return crypto.randomBytes(6).toString('hex'); }

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'goals',
    fallback: () => ({ version: 1, users: {} }),
    validate: (value) => Boolean(value && typeof value === 'object' && value.users && typeof value.users === 'object' && !Array.isArray(value.users)),
  });
}

function writeStore(store) {
  writeJsonFile(STORE_FILE, store, { label: 'goals' });
}

function ownerKey(ctx) {
  return `${ctx?.tenantId || 'default'}\u0000${ctx?.userId || 'default'}`;
}

function cloneItem(item) { return { ...item }; }

function finiteOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function validDate(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (!DATE_RE.test(text)) return null;
  const date = new Date(`${text}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== text) return null;
  return text;
}

function clampPercent(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(0, Math.round(n)));
}

/** Normalise any stored/patched shape into a valid goal record. */
function sanitizeGoal(raw) {
  const base = {
    id: newId(),
    title: '',
    description: '',
    status: 'active',
    progress: 0,
    metric: '',
    current: null,
    target: null,
    targetDate: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  if (!raw || typeof raw !== 'object') return base;

  const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : base.id;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, MAX_TITLE) : '';
  const status = STATUSES.has(raw.status) ? raw.status : base.status;
  const current = finiteOrNull(raw.current);
  const target = finiteOrNull(raw.target);
  let progress = clampPercent(raw.progress, null);
  if (progress === null) {
    progress = current !== null && target !== null && target !== 0
      ? clampPercent((current / target) * 100)
      : 0;
  }
  if (status === 'done') progress = 100;

  return {
    id,
    title,
    description: typeof raw.description === 'string' ? raw.description.trim().slice(0, MAX_DESCRIPTION) : '',
    status,
    progress,
    metric: typeof raw.metric === 'string' ? raw.metric.trim().slice(0, MAX_METRIC) : '',
    current,
    target,
    targetDate: validDate(raw.targetDate),
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : base.createdAt,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : base.updatedAt,
  };
}

function goalsOf(store, ctx) {
  const raw = store.users[ownerKey(ctx)];
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const items = [];
  for (const entry of raw) {
    const goal = sanitizeGoal(entry);
    if (!goal.title || seen.has(goal.id)) continue;
    seen.add(goal.id);
    items.push(goal);
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

export class GoalStore {
  /** @param {{tenantId?:string,userId?:string,conversationId?:string}} ctx */
  list(ctx) {
    return goalsOf(readStore(), ctx).map(cloneItem);
  }

  /**
   * Add one goal. Rejects empty title, bad dates and over-limit lists.
   * @param {object} ctx
   * @param {{title:string,description?:string,metric?:string,current?:number|null,
   *          target?:number|null,targetDate?:string|null}} input
   * @returns {{ok:boolean,item:object,error?:string,message?:string}}
   */
  add(ctx, input) {
    return withFileLockSync(STORE_FILE, () => this._addLocked(ctx, input), { label: 'goals' });
  }

  _addLocked(ctx, input) {
    const store = readStore();
    const key = ownerKey(ctx);
    const items = goalsOf(store, ctx);
    const body = input && typeof input === 'object' ? input : {};

    const title = typeof body.title === 'string' ? body.title.trim().slice(0, MAX_TITLE) : '';
    if (!title) {
      return { ok: false, error: 'EMPTY_TITLE', message: '目标标题不能为空', item: items.map(cloneItem)[0] || null };
    }
    const targetDate = validDate(body.targetDate);
    if (body.targetDate !== undefined && body.targetDate !== null && body.targetDate !== '' && !targetDate) {
      return { ok: false, error: 'BAD_DATE', message: '截止日期必须是 YYYY-MM-DD', item: null };
    }
    if (items.length >= MAX_ITEMS) {
      return { ok: false, error: 'TOO_MANY', message: `最多 ${MAX_ITEMS} 个目标`, item: null };
    }

    const timestamp = nowIso();
    const item = sanitizeGoal({
      id: newId(),
      title,
      description: body.description,
      metric: body.metric,
      current: body.current,
      target: body.target,
      targetDate,
      status: 'active',
      progress: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    items.push(item);
    store.users[key] = items;
    writeStore(store);
    return { ok: true, item: cloneItem(item) };
  }

  /**
   * Patch an existing goal. Only the documented fields are mutable.
   * @param {object} ctx
   * @param {string} id
   * @param {{title?:string,description?:string,status?:string,progress?:number,
   *          current?:number|null,target?:number|null,targetDate?:string|null}} patch
   * @returns {{ok:boolean,item:object,error?:string,message?:string}}
   */
  update(ctx, id, patch) {
    return withFileLockSync(STORE_FILE, () => this._updateLocked(ctx, id, patch), { label: 'goals' });
  }

  _updateLocked(ctx, id, patch) {
    const store = readStore();
    const key = ownerKey(ctx);
    const items = goalsOf(store, ctx);
    const index = items.findIndex((goal) => goal.id === String(id || ''));
    if (index < 0) {
      return { ok: false, error: 'NOT_FOUND', message: '找不到这个目标', item: null };
    }
    const body = patch && typeof patch === 'object' ? patch : {};
    const next = { ...items[index] };

    if (body.title !== undefined) {
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, MAX_TITLE) : '';
      if (!title) return { ok: false, error: 'EMPTY_TITLE', message: '目标标题不能为空', item: cloneItem(next) };
      next.title = title;
    }
    if (body.description !== undefined) {
      next.description = typeof body.description === 'string'
        ? body.description.trim().slice(0, MAX_DESCRIPTION)
        : '';
    }
    if (body.metric !== undefined) {
      next.metric = typeof body.metric === 'string' ? body.metric.trim().slice(0, MAX_METRIC) : '';
    }
    if (body.current !== undefined) next.current = finiteOrNull(body.current);
    if (body.target !== undefined) next.target = finiteOrNull(body.target);
    if (body.targetDate !== undefined) {
      const date = validDate(body.targetDate);
      if (body.targetDate !== null && body.targetDate !== '' && !date) {
        return { ok: false, error: 'BAD_DATE', message: '截止日期必须是 YYYY-MM-DD', item: cloneItem(next) };
      }
      next.targetDate = date;
    }
    if (body.progress !== undefined) {
      const numeric = Number(body.progress);
      if (body.progress !== null && body.progress !== '' && Number.isFinite(numeric)) {
        next.progress = clampPercent(numeric);
      }
    }
    if (body.status !== undefined) {
      if (!STATUSES.has(body.status)) {
        return { ok: false, error: 'BAD_STATUS', message: '状态只能是 active / paused / done', item: cloneItem(next) };
      }
      next.status = body.status;
    }
    if (next.status === 'done') next.progress = 100;
    next.updatedAt = nowIso();

    items[index] = sanitizeGoal(next);
    store.users[key] = items;
    writeStore(store);
    return { ok: true, item: cloneItem(items[index]) };
  }

  /** Remove one goal by id. @returns {{ok:boolean,error?:string,message?:string}} */
  remove(ctx, id) {
    return withFileLockSync(STORE_FILE, () => this._removeLocked(ctx, id), { label: 'goals' });
  }

  _removeLocked(ctx, id) {
    const store = readStore();
    const key = ownerKey(ctx);
    const items = goalsOf(store, ctx);
    const target = String(id || '');
    const next = items.filter((goal) => goal.id !== target);
    if (!target || next.length === items.length) {
      return { ok: false, error: 'NOT_FOUND', message: '找不到这个目标' };
    }
    store.users[key] = next;
    writeStore(store);
    return { ok: true };
  }
}

export default GoalStore;
