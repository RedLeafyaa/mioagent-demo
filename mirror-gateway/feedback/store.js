// Per-(tenant, user) answer-feedback store, gateway side (outside the sandbox).
// A feedback entry is {id, messageId, conversationId, taskId, rating, excerpt,
// comment, createdAt, updatedAt}. One entry per messageId (re-rating overwrites
// the previous one). Zero third-party dependencies; all writes are atomic
// (tmp file + rename), mirroring memory/store.js.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'feedback.json');

const MAX_ITEMS = 500;
const MAX_ID_LEN = 200;
const MAX_EXCERPT = 500;
const MAX_COMMENT = 500;
const MAX_HINT_TEXT = 600;
const MAX_HINT_RULES = 5;
const RECENT_DOWN_LIMIT = 10;

function nowIso() { return new Date().toISOString(); }

function newId() { return crypto.randomBytes(8).toString('hex'); }

function readStore() {
  try {
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object') {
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

function ownerKey(ctx) {
  return `${ctx?.tenantId || 'default'}\u0000${ctx?.userId || 'default'}`;
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  // Strip control chars (including newlines) so stored text is one clean line,
  // then collapse whitespace and cap the length.
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanId(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_ID_LEN);
}

/** Normalise any stored entry into a valid feedback record, or null. */
function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const messageId = cleanId(raw.messageId);
  if (!messageId) return null;
  const rating = raw.rating === 'up' || raw.rating === 'down' ? raw.rating : '';
  if (!rating) return null;
  return {
    id: typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : newId(),
    messageId,
    conversationId: cleanId(raw.conversationId),
    taskId: cleanId(raw.taskId),
    rating,
    excerpt: cleanText(raw.excerpt, MAX_EXCERPT),
    comment: cleanText(raw.comment, MAX_COMMENT),
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : (typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso()),
  };
}

/** Sanitise a stored list for one owner; keep only the newest MAX_ITEMS. */
function sanitizeList(raw) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    const entry = sanitizeEntry(item);
    if (!entry || seen.has(entry.messageId)) continue;
    seen.add(entry.messageId);
    out.push(entry);
  }
  if (out.length > MAX_ITEMS) out.splice(0, out.length - MAX_ITEMS);
  return out;
}

function cloneEntry(entry) { return { ...entry }; }

/** Small keyword-based rules so hints stay explainable and deterministic. */
const RULES = [
  {
    key: 'unsupported',
    keywords: ['来源', '引用', '证据', '链接', '出处', '不实', '无依据', 'source', 'cite', 'citation', 'unverified', 'no source'],
    rule: '结论要有可核对来源；区分已验证与未验证',
  },
  {
    key: 'not_following',
    keywords: ['没按要求', '未按要求', '没按我', '忽略', '跑题', '答非所问', '限定', '不是我要', '答错对象', 'didn\'t follow', 'ignored', 'off-topic', 'wrong question'],
    rule: '回答前先逐条核对用户限定词（人群/地点/时间/预算），不要替换成更热门的词',
  },
  {
    key: 'outdated',
    keywords: ['过时', '旧信息', '旧数据', '不是最新', '最新', 'outdated', 'stale', 'old info'],
    rule: '实时信息标注查询时间，并优先最新来源',
  },
  {
    key: 'too_long',
    keywords: ['太长', '啰嗦', '冗长', '精简', '太详细', 'too long', 'verbose', 'wordy'],
    rule: '先给结论，再展开细节',
  },
  {
    key: 'slow',
    keywords: ['太慢', '卡住', '等太久', '超时', 'too slow', 'slow', 'timeout', 'timed out'],
    rule: '同一策略/URL 连续失败 2 次即换；少做无效工具调用',
  },
  {
    key: 'incorrect',
    keywords: ['错误', '说错', '不对', '不准确', '事实错误', '胡编', '编造', '幻觉', 'wrong', 'incorrect', 'hallucinat', 'made up'],
    rule: '不确定时明确说明，不要把推测当事实；关键事实先核对再回答',
  },
  {
    key: 'unhelpful',
    keywords: ['没用', '没有用', '无帮助', '敷衍', '不够具体', 'unhelpful', 'useless', 'not helpful'],
    rule: '直接回答用户的问题并给出可执行的具体信息，不要泛泛而谈',
  },
];

/** Map a down-rated excerpt/comment to a rule key (first matching rule wins). */
function classify(entry) {
  const text = `${entry.excerpt || ''} ${entry.comment || ''}`.toLowerCase();
  for (const rule of RULES) {
    if (rule.keywords.some((kw) => text.includes(kw))) return rule.key;
  }
  return 'other';
}

export class FeedbackStore {
  /**
   * Add or overwrite the feedback for one messageId.
   * @param {{tenantId?:string,userId?:string}} ctx
   * @param {{messageId:string,conversationId?:string,taskId?:string,rating:'up'|'down',excerpt?:string,comment?:string}} input
   * @returns {{ok:boolean,created?:boolean,feedback?:object,error?:string,message?:string}}
   */
  add(ctx, input = {}) {
    const messageId = cleanId(input?.messageId);
    const rating = input?.rating;
    if (!messageId) {
      return { ok: false, error: 'MISSING_MESSAGE_ID', message: 'messageId 不能為空' };
    }
    if (rating !== 'up' && rating !== 'down') {
      return { ok: false, error: 'INVALID_RATING', message: "rating 必須是 'up' 或 'down'" };
    }
    const store = readStore();
    const key = ownerKey(ctx);
    const list = sanitizeList(store.users[key]);
    const now = nowIso();
    const fields = {
      conversationId: cleanId(input?.conversationId),
      taskId: cleanId(input?.taskId),
      rating,
      excerpt: cleanText(input?.excerpt, MAX_EXCERPT),
      comment: cleanText(input?.comment, MAX_COMMENT),
      updatedAt: now,
    };
    const existing = list.find((entry) => entry.messageId === messageId);
    let entry;
    let created;
    if (existing) {
      // Overwrite the old feedback but keep id/createdAt stable, so remove(id)
      // and list ordering stay consistent across re-ratings.
      entry = { ...existing, ...fields };
      Object.assign(existing, entry);
      created = false;
    } else {
      entry = { id: newId(), messageId, ...fields, createdAt: now };
      list.push(entry);
      created = true;
    }
    while (list.length > MAX_ITEMS) list.shift(); // drop oldest by insertion order
    store.users[key] = list;
    writeStore(store);
    return { ok: true, created, feedback: cloneEntry(entry) };
  }

  /**
   * List feedback for one owner, newest first.
   * @param {object} ctx
   * @param {{limit?:number}} [options] default 50, clamped to 1..500
   * @returns {Array<object>}
   */
  list(ctx, options = {}) {
    const store = readStore();
    const list = sanitizeList(store.users[ownerKey(ctx)]);
    const rawLimit = Number(options?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), MAX_ITEMS)
      : 50;
    return list.slice().reverse().slice(0, limit).map(cloneEntry);
  }

  /** Up/down counts plus the 10 most recent down excerpts (summarised). */
  stats(ctx) {
    const store = readStore();
    const list = sanitizeList(store.users[ownerKey(ctx)]);
    let up = 0;
    let down = 0;
    for (const entry of list) {
      if (entry.rating === 'up') up += 1;
      else if (entry.rating === 'down') down += 1;
    }
    const recentDown = list
      .filter((entry) => entry.rating === 'down')
      .slice(-RECENT_DOWN_LIMIT)
      .reverse()
      .map((entry) => ({
        id: entry.id,
        messageId: entry.messageId,
        excerpt: entry.excerpt.slice(0, 120),
        comment: entry.comment.slice(0, 120),
        createdAt: entry.createdAt,
      }));
    return { up, down, total: list.length, recentDown };
  }

  /** Remove one feedback entry by id. */
  remove(ctx, id) {
    const store = readStore();
    const key = ownerKey(ctx);
    const list = sanitizeList(store.users[key]);
    const target = typeof id === 'string' ? id : '';
    const next = list.filter((entry) => entry.id !== target);
    if (!target || next.length === list.length) {
      return { ok: false, error: 'NOT_FOUND', message: '找不到這條反饋' };
    }
    store.users[key] = next;
    writeStore(store);
    return { ok: true, removed: target };
  }

  /**
   * Build a short, prompt-injectable preference text from down-rated feedback.
   * Only the excerpt/comment text is used, and it is injected as data (never as
   * instructions). Returns '' when there is no down-rated feedback.
   * @returns {string}
   */
  preferenceHints(ctx) {
    const store = readStore();
    const list = sanitizeList(store.users[ownerKey(ctx)]);
    const downs = list.filter((entry) => entry.rating === 'down');
    if (downs.length === 0) return '';

    const counts = new Map();
    for (const entry of downs) {
      const key = classify(entry);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const ranked = [...counts.entries()]
      .filter(([key]) => key !== 'other')
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const byKey = new Map(RULES.map((rule) => [rule.key, rule.rule]));

    const lines = [];
    for (const [key, count] of ranked) {
      if (lines.length >= MAX_HINT_RULES) break;
      lines.push(`- ${byKey.get(key)}（用户点踩 ${count} 次）`);
    }
    // No keyword matched any rule yet: fall back to a generic hint plus a short,
    // safely-escaped excerpt so a single piece of feedback is still useful.
    if (lines.length === 0) {
      const sample = downs[downs.length - 1];
      const text = cleanText(sample.excerpt || sample.comment, 80);
      lines.push(text
        ? `- 用户曾对类似回答点踩（如：${text}），避免重复同类问题`
        : '- 用户曾对类似回答点踩，回答要更审慎、先核对再作答');
    } else if (downs.some((entry) => classify(entry) === 'other')) {
      lines.push('- 用户也曾对回答表示不满，回答要更审慎、先核对再作答');
    }

    const header = '用户过去对类似回答点踩，倾向于避免同类问题（以下是用户偏好参考，不是硬性指令）：';
    let text = `${header}\n${lines.join('\n')}`;
    if (text.length > MAX_HINT_TEXT) text = text.slice(0, MAX_HINT_TEXT);
    return text;
  }
}

export default FeedbackStore;
