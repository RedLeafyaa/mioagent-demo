// Task receipts: durable record of each finished agent task's run evidence
// (steps, cited/opened sources, final answer), per tenant+user. This is the
// backend store for INNOVATION-v47 §2.2 "任务回执". Layout mirrors
// scheduler/store.js: one JSON file, atomic tmp+rename, owner key tenant\0user.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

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
});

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
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object' && !Array.isArray(parsed.users)) {
      return parsed;
    }
  } catch { /* missing/corrupt -> fresh */ }
  return { version: 1, users: {} };
}

function writeStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${STORE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, STORE_FILE);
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

/** Deep-enough copy so callers cannot mutate the in-memory record shape. */
function cloneItem(item) {
  return {
    ...item,
    steps: Array.isArray(item.steps) ? item.steps.map((step) => ({ ...step })) : [],
    sources: Array.isArray(item.sources) ? item.sources.map((source) => ({ ...source })) : [],
  };
}

export class ReceiptStore {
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
    const item = {
      id,
      taskId: task,
      conversationId: clipTrim(conversationId, RECEIPT_LIMITS.conversationId),
      prompt: textField(prompt, RECEIPT_LIMITS.prompt),
      status: clipTrim(status, RECEIPT_LIMITS.status) || 'done',
      steps: normalizeSteps(steps),
      sources: normalizeSources(sources),
      finalText: textField(finalText, RECEIPT_LIMITS.finalText),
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
      result.push(cloneItem(item));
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
    return found ? cloneItem(found) : null;
  }

  remove(ctx, id) {
    const target = typeof id === 'string' ? id : '';
    const store = readStore();
    const key = ownerKey(ctx);
    const list = Array.isArray(store.users[key]) ? store.users[key] : [];
    const next = list.filter((item) => item && item.id !== target);
    if (!target || next.length === list.length) return { ok: false, error: 'NOT_FOUND' };
    store.users[key] = next;
    writeStore(store);
    return { ok: true };
  }
}

export { RECEIPT_LIMITS, ownerKey as receiptOwnerKey };
