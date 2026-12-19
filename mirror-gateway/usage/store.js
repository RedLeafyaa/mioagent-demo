/**
 * mirror-gateway/usage/store.js
 *
 * Per-user usage metering + daily task quota (v3.7 / FEATURE-RESEARCH §3.12).
 * Gateway-side, isolated by tenant+user, stored in `mirror-gateway/.data/usage.json`.
 *
 * Record shape (per owner key `${tenant}\0${user}`):
 *   {
 *     days:   { 'YYYY-MM-DD': { tasks, prompts, promptChars, toolCalls, errors,
 *                              inputTokens, outputTokens, cacheReadTokens,
 *                              uncachedInputTokens, totalTokens } },
 *     totals: { ...same counters... }
 *   }
 *
 * Token counters follow DSH's TokenUsage semantics: counts are disjoint, so
 * `inputTokens` is uncached input only and cached input is `cacheReadTokens`.
 * `uncachedInputTokens` is kept as an explicit alias for `inputTokens` (DSH's
 * session snapshot calls the same number that), so either spelling can be
 * recorded. `totalTokens` is the reported full-call total, or the sum of
 * input + output + cache-read when a caller does not report one.
 *
 * Only counters are stored — never prompt text or model output — so the file
 * cannot leak conversation content. Dates use Asia/Shanghai (fixed +08:00, no
 * DST), so "today" flips at 00:00 Shanghai time regardless of host timezone.
 * Writes are atomic (temp file + rename). Third-party dependencies: none.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'usage.json');

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 14;
const MAX_DAYS = 90;
const MAX_KEPT_DAYS = 400;
const DEFAULT_DAILY_TASKS = 50;
const MAX_DAILY_TASKS = 100000;
const MAX_COUNTER = 1_000_000_000_000;

/** The five activity counters every day bucket / total carries. */
const COUNTER_KEYS = Object.freeze(['tasks', 'prompts', 'promptChars', 'toolCalls', 'errors']);
/** Token counters added in v53 (ROADMAP #9). */
const TOKEN_KEYS = Object.freeze([
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'uncachedInputTokens',
  'totalTokens',
]);
/** Every counter a day bucket / total carries (legacy activity + tokens). */
const ALL_KEYS = Object.freeze([...COUNTER_KEYS, ...TOKEN_KEYS]);

function emptyCounters() {
  return {
    tasks: 0,
    prompts: 0,
    promptChars: 0,
    toolCalls: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    uncachedInputTokens: 0,
    totalTokens: 0,
  };
}

/** Non-negative integer counter; anything else collapses to 0. */
function toCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.trunc(n), MAX_COUNTER);
}

function normalizeCounters(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const tokens = source.tokens && typeof source.tokens === 'object' && !Array.isArray(source.tokens)
    ? source.tokens
    : {};
  const out = emptyCounters();
  for (const key of COUNTER_KEYS) out[key] = toCount(source[key]);
  // Accept tokens nested under `tokens` (record() contract) or flat (the
  // shape written to usage.json and returned by get()).
  const hasTokenSource = (key) => tokens[key] !== undefined && tokens[key] !== null;
  const hasFlatSource = (key) => source[key] !== undefined && source[key] !== null;
  for (const key of TOKEN_KEYS) {
    out[key] = toCount(hasTokenSource(key) ? tokens[key] : (hasFlatSource(key) ? source[key] : 0));
  }
  // Keep the inputTokens / uncachedInputTokens aliases in sync when a caller
  // supplies just one spelling.
  if (!hasTokenSource('uncachedInputTokens') && !hasFlatSource('uncachedInputTokens')) {
    out.uncachedInputTokens = out.inputTokens;
  } else if (!hasTokenSource('inputTokens') && !hasFlatSource('inputTokens')) {
    out.inputTokens = out.uncachedInputTokens;
  }
  // Derive a total only when the caller did not report one; stored buckets
  // always carry `totalTokens`, so reading them back never rewrites history.
  if (!hasTokenSource('totalTokens') && !hasFlatSource('totalTokens')) {
    const sum = out.inputTokens + out.outputTokens + out.cacheReadTokens;
    out.totalTokens = Math.min(sum, MAX_COUNTER);
  }
  return out;
}

/** YYYY-MM-DD in Asia/Shanghai (fixed +08:00 offset, no DST). */
function shanghaiDate(date = new Date()) {
  const time = date instanceof Date ? date.getTime() : new Date(date).getTime();
  const shifted = new Date((Number.isFinite(time) ? time : Date.now()) + SHANGHAI_OFFSET_MS);
  return shifted.toISOString().slice(0, 10);
}

function ownerKey(ctx) {
  const tenantId = ctx && typeof ctx.tenantId === 'string' && ctx.tenantId ? ctx.tenantId : 'default';
  const userId = ctx && typeof ctx.userId === 'string' && ctx.userId ? ctx.userId : 'default';
  return `${tenantId}\u0000${userId}`;
}

function readStore() {
  try {
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object' && !Array.isArray(parsed.users)) {
      return parsed;
    }
  } catch { /* missing or corrupt -> fresh */ }
  return { version: 1, users: {} };
}

function writeStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DATA_DIR, 0o700); } catch { /* best effort */ }
  const tmp = `${STORE_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
  fs.renameSync(tmp, STORE_FILE);
  try { fs.chmodSync(STORE_FILE, 0o600); } catch { /* best effort */ }
}

/** Fetch (or create in memory) one user's record inside an already-read store. */
function ensureUser(store, key) {
  let rec = store.users[key];
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) rec = {};
  if (!rec.days || typeof rec.days !== 'object' || Array.isArray(rec.days)) rec.days = {};
  rec.totals = normalizeCounters(rec.totals);
  store.users[key] = rec;
  return rec;
}

/** Read one day bucket without creating it. */
function readDay(rec, date) {
  return normalizeCounters(rec.days[date]);
}

/** Get (or create) one day bucket. */
function ensureDay(rec, date) {
  const day = normalizeCounters(rec.days[date]);
  rec.days[date] = day;
  return day;
}

/** Keep only the newest MAX_KEPT_DAYS buckets so the file cannot grow forever. */
function pruneDays(rec) {
  const keys = Object.keys(rec.days).sort();
  if (keys.length <= MAX_KEPT_DAYS) return;
  for (const date of keys.slice(0, keys.length - MAX_KEPT_DAYS)) delete rec.days[date];
}

/**
 * Daily task limit from the environment. `MIRROR_DAILY_TASK_QUOTA` overrides
 * the default of 50; `0` / `unlimited` / `off` / `none` means no limit.
 */
function dailyLimit() {
  const raw = process.env.MIRROR_DAILY_TASK_QUOTA;
  const text = raw === undefined || raw === null ? '' : String(raw).trim().toLowerCase();
  if (!text) return { limit: DEFAULT_DAILY_TASKS, unlimited: false };
  if (text === 'unlimited' || text === 'off' || text === 'none') return { limit: 0, unlimited: true };
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) return { limit: DEFAULT_DAILY_TASKS, unlimited: false };
  if (n === 0) return { limit: 0, unlimited: true };
  return { limit: Math.min(Math.trunc(n), MAX_DAILY_TASKS), unlimited: false };
}

function clampDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_DAYS;
  return Math.min(Math.trunc(n), MAX_DAYS);
}

function quotaFrom(rec) {
  const today = shanghaiDate();
  const usedToday = rec ? readDay(rec, today).tasks : 0;
  const { limit, unlimited } = dailyLimit();
  return {
    plan: 'free',
    dailyTasks: unlimited ? 0 : limit,
    usedToday,
    remaining: unlimited ? null : Math.max(0, limit - usedToday),
    unlimited,
  };
}

export class UsageStore {
  /**
   * Add usage to today's bucket (Asia/Shanghai) and to the all-time totals.
   * A call whose counters are all zero is a no-op (nothing is written).
   *
   * Token deltas go under `tokens`:
   *   record(ctx, { toolCalls: 2, tokens: { inputTokens, outputTokens,
   *     cacheReadTokens, uncachedInputTokens, totalTokens } })
   * Flat token keys on `delta` are accepted too; all counters are additive.
   *
   * @param {{tenantId?:string,userId?:string}} ctx
   * @param {{tasks?:number,prompts?:number,promptChars?:number,toolCalls?:number,errors?:number,
   *   tokens?:{inputTokens?:number,outputTokens?:number,cacheReadTokens?:number,
   *   uncachedInputTokens?:number,totalTokens?:number}}} [delta]
   * @returns {{ok:true,date:string,day:object,totals:object}}
   */
  record(ctx, delta = {}) {
    const add = normalizeCounters(delta);
    const date = shanghaiDate();
    const key = ownerKey(ctx);
    const store = readStore();
    const rec = ensureUser(store, key);
    const changed = ALL_KEYS.some((name) => add[name] > 0);
    if (!changed) {
      return { ok: true, date, day: readDay(rec, date), totals: { ...rec.totals } };
    }
    const day = ensureDay(rec, date);
    for (const name of ALL_KEYS) {
      day[name] = Math.min(day[name] + add[name], MAX_COUNTER);
      rec.totals[name] = Math.min(rec.totals[name] + add[name], MAX_COUNTER);
    }
    pruneDays(rec);
    writeStore(store);
    return { ok: true, date, day: { ...day }, totals: { ...rec.totals } };
  }

  /**
   * Recent N day buckets (oldest first, zero-filled, always exactly N) plus
   * the persisted all-time totals and the current quota snapshot.
   *
   * @param {{tenantId?:string,userId?:string}} ctx
   * @param {number} [days]
   */
  get(ctx, days = DEFAULT_DAYS) {
    const count = clampDays(days);
    const store = readStore();
    const key = ownerKey(ctx);
    const rec = store.users[key] && typeof store.users[key] === 'object' && !Array.isArray(store.users[key])
      ? store.users[key]
      : null;
    const now = Date.now();
    const list = [];
    for (let i = count - 1; i >= 0; i -= 1) {
      const date = shanghaiDate(new Date(now - i * DAY_MS));
      const day = rec ? readDay(rec, date) : emptyCounters();
      list.push({ date, ...day });
    }
    const totals = rec ? normalizeCounters(rec.totals) : emptyCounters();
    return {
      ok: true,
      today: shanghaiDate(),
      days: list,
      totals,
      quota: quotaFrom(rec),
    };
  }

  /**
   * Current quota snapshot for the owner.
   * @returns {{plan:'free',dailyTasks:number,usedToday:number,remaining:number|null,unlimited:boolean}}
   */
  quota(ctx) {
    const store = readStore();
    const rec = ensureUser(store, ownerKey(ctx));
    return quotaFrom(rec);
  }

  /**
   * Gate before creating a task. `ok:false` means today's task quota is spent.
   * @returns {{ok:boolean,remaining:number|null,message?:string}}
   */
  checkQuota(ctx) {
    const q = this.quota(ctx);
    if (q.unlimited) return { ok: true, remaining: null };
    if (q.remaining > 0) return { ok: true, remaining: q.remaining };
    return {
      ok: false,
      remaining: 0,
      message: `今日任务配额已用完（${q.usedToday}/${q.dailyTasks}），请明天再试。`,
    };
  }

  /**
   * Drop one owner's record (used by tests and by "clear usage" tooling).
   * @param {{tenantId?:string,userId?:string}} ctx
   */
  reset(ctx) {
    const store = readStore();
    const key = ownerKey(ctx);
    if (!store.users[key]) return { ok: true, cleared: false };
    delete store.users[key];
    writeStore(store);
    return { ok: true, cleared: true };
  }
}

export default UsageStore;
