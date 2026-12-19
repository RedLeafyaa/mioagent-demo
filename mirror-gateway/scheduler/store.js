// Scheduled ("已排定") agent tasks, per tenant+user. Schedules are evaluated in
// Asia/Shanghai (fixed +08:00, no DST) so the result never depends on the
// host timezone.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'scheduled.json');
const TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_ITEMS = 50;

function nowMs() { return Date.now(); }

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'scheduler',
    fallback: () => ({ version: 1, users: {} }),
    validate: (value) => Boolean(value && typeof value === 'object' && value.users && typeof value.users === 'object' && !Array.isArray(value.users)),
  });
}

function writeStore(store) {
  writeJsonFile(STORE_FILE, store, { label: 'scheduler' });
}

function ownerKey(ctx) {
  return `${ctx?.tenantId || 'default'}\u0000${ctx?.userId || 'default'}`;
}

// A due once schedule is kept for a short grace period so the 30s ticker can
// still execute it; only executed (disabled) or long-expired one-shots are
// reclaimed from the quota.
const ONCE_EXPIRY_GRACE_MS = 5 * 60 * 1000;

/**
 * v68 (DATA P2-4): executed or already-expired once schedules must not hold
 * the 50-item quota forever. They are dropped from the list (the run result is
 * still observable via task history); recurring schedules are untouched.
 */
function pruneOnce(list, nowMsValue) {
  let changed = false;
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') { changed = true; continue; }
    const schedule = item.schedule;
    if (schedule && schedule.type === 'once') {
      const at = Date.parse(item.nextRunAt || '');
      const expired = Number.isFinite(at) && at <= nowMsValue - ONCE_EXPIRY_GRACE_MS;
      if (item.enabled === false || expired) { changed = true; continue; }
    }
    out.push(item);
  }
  return { list: out, changed };
}

/** UTC ms -> wall-clock parts in +08:00. */
function localParts(ms) {
  const d = new Date(ms + TZ_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    weekday: d.getUTCDay(),
  };
}

/** Wall-clock parts in +08:00 -> UTC ms. */
function fromLocal(year, month, day, hour, minute) {
  return Date.UTC(year, month - 1, day, hour, minute, 0, 0) - TZ_OFFSET_MS;
}

function parseTime(value) {
  const m = TIME_RE.exec(String(value || ''));
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/** Validate + normalise a schedule object. */
function normalizeSchedule(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, message: '排程格式無效' };
  const type = raw.type === 'weekly' ? 'weekly' : raw.type === 'once' ? 'once' : raw.type === 'daily' ? 'daily' : '';
  if (!type) return { ok: false, message: '排程類型只能是 once / daily / weekly' };
  const time = parseTime(raw.time);
  if (!time) return { ok: false, message: '時間必須是 HH:MM（24 小時制）' };
  if (type === 'weekly') {
    const weekday = Number(raw.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      return { ok: false, message: 'weekly 需要 weekday 0-6（0=週日）' };
    }
    return { ok: true, schedule: { type, weekday, time: String(raw.time) } };
  }
  if (type === 'once') {
    const date = String(raw.date || '');
    const m = DATE_RE.exec(date);
    if (!m) return { ok: false, message: 'once 需要 date（YYYY-MM-DD）' };
    const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return { ok: false, message: 'date 無效' };
    const check = new Date(Date.UTC(y, mo - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
      return { ok: false, message: 'date 無效' };
    }
    return { ok: true, schedule: { type, date, time: String(raw.time) } };
  }
  return { ok: true, schedule: { type, time: String(raw.time) } };
}

/** Next occurrence (UTC ms) strictly after `afterMs`, or null for an expired once. */
function computeNextRun(schedule, afterMs) {
  const t = parseTime(schedule.time);
  if (!t) return null;
  if (schedule.type === 'once') {
    const m = DATE_RE.exec(schedule.date || '');
    if (!m) return null;
    return fromLocal(Number(m[1]), Number(m[2]), Number(m[3]), t.hour, t.minute);
  }
  const now = localParts(afterMs);
  if (schedule.type === 'daily') {
    let candidate = fromLocal(now.year, now.month, now.day, t.hour, t.minute);
    if (candidate <= afterMs) {
      const next = new Date(afterMs + TZ_OFFSET_MS + 24 * 60 * 60 * 1000);
      candidate = fromLocal(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), t.hour, t.minute);
    }
    return candidate;
  }
  // weekly: walk forward up to 8 days from today.
  const todayStart = fromLocal(now.year, now.month, now.day, 0, 0);
  for (let offset = 0; offset <= 8; offset += 1) {
    const candidateDay = todayStart + offset * 24 * 60 * 60 * 1000;
    const p = localParts(candidateDay);
    if (p.weekday !== schedule.weekday) continue;
    const candidate = fromLocal(p.year, p.month, p.day, t.hour, t.minute);
    if (candidate > afterMs) return candidate;
  }
  return null;
}

export class SchedulerStore {
  list(ctx) {
    const store = readStore();
    return (store.users[ownerKey(ctx)] || []).map((item) => ({ ...item }));
  }

  add(ctx, { prompt, schedule, conversationId } = {}) {
    const text = typeof prompt === 'string' ? prompt.trim() : '';
    if (!text) return { ok: false, error: 'INVALID_PROMPT', message: '需要任務內容' };
    if (text.length > 2000) return { ok: false, error: 'INVALID_PROMPT', message: '任務內容不能超過 2000 字' };
    const normalized = normalizeSchedule(schedule);
    if (!normalized.ok) return { ok: false, error: 'INVALID_SCHEDULE', message: normalized.message };

    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const now = nowMs();
      const pruned = pruneOnce(store.users[key], now);
      const list = pruned.list;
      if (list.length >= MAX_ITEMS) {
        if (pruned.changed) {
          store.users[key] = list;
          writeStore(store);
        }
        return { ok: false, error: 'TOO_MANY_SCHEDULED', message: `每個帳號最多 ${MAX_ITEMS} 個排定任務` };
      }
      const next = computeNextRun(normalized.schedule, now);
      const item = {
        id: crypto.randomBytes(6).toString('hex'),
        prompt: text,
        schedule: normalized.schedule,
        enabled: true,
        conversationId: typeof conversationId === 'string' && conversationId ? conversationId : '',
        createdAt: new Date(now).toISOString(),
        lastRunAt: null,
        nextRunAt: next ? new Date(next).toISOString() : null,
      };
      store.users[key] = [...list, item];
      writeStore(store);
      return { ok: true, item: { ...item } };
    }, { label: 'scheduler' });
  }

  remove(ctx, id) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = store.users[key] || [];
      const next = list.filter((item) => item.id !== id);
      if (next.length === list.length) return { ok: false, error: 'NOT_FOUND' };
      store.users[key] = next;
      writeStore(store);
      return { ok: true };
    }, { label: 'scheduler' });
  }

  setEnabled(ctx, id, enabled) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = store.users[key] || [];
      const index = list.findIndex((item) => item.id === id);
      if (index === -1) return { ok: false, error: 'NOT_FOUND' };
      const item = { ...list[index], enabled: Boolean(enabled) };
      if (item.enabled) {
        const next = computeNextRun(item.schedule, nowMs());
        item.nextRunAt = next ? new Date(next).toISOString() : null;
      }
      store.users[key] = list.map((entry, i) => (i === index ? item : entry));
      writeStore(store);
      return { ok: true, item: { ...item } };
    }, { label: 'scheduler' });
  }

  /** All due items across users (used by the gateway ticker). */
  due(now = nowMs()) {
    const store = readStore();
    const out = [];
    for (const [key, list] of Object.entries(store.users)) {
      const [tenantId, userId] = key.split('\u0000');
      for (const item of Array.isArray(list) ? list : []) {
        if (!item || item.enabled !== true) continue;
        const at = Date.parse(item.nextRunAt || '');
        if (!Number.isFinite(at) || at > now) continue;
        out.push({
          ctx: {
            tenantId: tenantId || 'default',
            userId: userId || 'default',
            conversationId: item.conversationId || 'default',
          },
          item: { ...item },
        });
      }
    }
    return out;
  }

  /**
   * Record a run and advance the schedule. A `once` schedule is removed after
   * it runs (v68 P2-4) so executed one-shots stop consuming the 50-item quota.
   */
  markRun(ctx, id, nextRunAtIso) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = store.users[key] || [];
      const index = list.findIndex((item) => item.id === id);
      if (index === -1) return { ok: false, error: 'NOT_FOUND' };
      const current = list[index];
      const item = {
        ...current,
        lastRunAt: new Date(nowMs()).toISOString(),
        nextRunAt: nextRunAtIso || null,
      };
      if (current.schedule && current.schedule.type === 'once') {
        item.enabled = false;
        store.users[key] = list.filter((entry, i) => i !== index);
        writeStore(store);
        return { ok: true, item: { ...item }, removed: true };
      }
      store.users[key] = list.map((entry, i) => (i === index ? item : entry));
      writeStore(store);
      return { ok: true, item: { ...item } };
    }, { label: 'scheduler' });
  }
}

export { computeNextRun, normalizeSchedule };
