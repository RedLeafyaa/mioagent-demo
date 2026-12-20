/**
 * mirror-gateway/knowledge/store.js
 *
 * Per-(tenant, user) personal knowledge index (v4.8 / INNOVATION-v47 §3.3):
 * text retrieval over
 *   1. libraryStore.list(ctx) items that carry text (library docs / answers), and
 *   2. text files inside the user's TENANT-scoped workspace root
 *      `.agent-workspaces/<safe tenant>/<safe user>/<safe conversation>/`.
 *
 * v82 (F-KNOWLEDGE-CROSS-CONV / T17): queries are conversation-scoped by
 * default. `retrieve()` (prompt injection) and `search()` (agent MCP tool /
 * internal route) only return library items whose `conversationId` matches
 * `ctx.conversationId`; legacy/unmarked library items without a conversation
 * are excluded instead of leaking across chats. Workspace files keep their
 * existing per-conversation-path behaviour. Only the explicit `scope: 'user'`
 * option (used by the media-library UI search, where the user actively
 * searches all of their own material) widens the library source to every
 * conversation of the same tenant+user.
 *      The pre-tenant legacy layout `.agent-workspaces/<safe user>/...` is
 *      opt-in and marked: only the literal `default` tenant may scan it, and
 *      only when the legacy user dir carries an explicit `.legacy-workspace`
 *      marker file (one-time migration). Non-default tenants never read the
 *      legacy layout, so two tenants with the same userId cannot read each
 *      other's files.
 *
 * Design notes:
 *   - Zero third-party dependencies, Node 24 ESM, pure JS tokenisation/scoring
 *     (Latin words + Han bigrams/unigrams, BM25-like TF-IDF, title boost).
 *   - Index is a MEMORY-ONLY cache with a 5 minute TTL plus explicit
 *     invalidate(). No JSON cache file: avoids stale on-disk indexes and
 *     avoids writing user text outside the existing stores. Trade-off: the
 *     gateway rebuilds on restart and after invalidation (bounded scans).
 *   - Clients never pass paths. `sourceId` is `(lib|upl|art)_<sha1 prefix>`
 *     and internal `sourceRef` values are never returned by public methods.
 *   - Every file read is checked against the user's real workspace root
 *     (realpath containment) and symlinks / hidden / sensitive / oversized /
 *     binary files are skipped.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { LibraryStore } from '../library/store.js';
import { getWorkspacesRoot } from '../agent-core/agent-runner.js';
// v80-hashid: knowledge sources keep their existing `sourceId`
// (`lib_|upl_|art_<sha1-16>`) and gain a keyed, verifiable `sourceTraceId`
// (`src_...`) registered with its conversation parent.
import { getDefaultTrace } from '../trace-id.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

// `<project>/.agent-workspaces` is the fixed root shared with agent-runner.
// Tenant-scoped workspaces live at `.agent-workspaces/<tenant>/<user>/...`;
// legacy (pre-tenant) workspaces live at `.agent-workspaces/<user>/...`.
// v68 (DATA P2-3): honour the portable workspace override so a relocated
// workspace root is scanned here too; it must match agent-runner's own root
// (config.js owns MIRROR_WORKSPACES_ROOT; the legacy DIR alias is accepted).
const DEFAULT_WORKSPACES_ROOT = path.resolve(
  process.env.MIRROR_WORKSPACES_ROOT
  || process.env.MIRROR_WORKSPACES_DIR
  || getWorkspacesRoot(),
);

/** Tunable defaults (all overridable through the constructor for tests). */
export const DEFAULTS = Object.freeze({
  ttlMs: 5 * 60 * 1000,
  maxFileBytes: 256 * 1024,
  maxFiles: 500,
  maxTextChars: 2 * 1024 * 1024,
  maxChunks: 400,
  chunkSize: 750,
  chunkOverlap: 80,
  maxDepth: 8,
  maxScanEntries: 5000,
  fileTimeoutMs: 2000,
  // Total wall-clock budget for one index build. Keeps a slow disk from
  // delaying task startup indefinitely (partial/empty index on timeout).
  buildTimeoutMs: 3000,
  maxQueryChars: 2000,
  maxQueryTokens: 48,
  // v68 (DATA P2-6): bound the number of cached per-conversation indexes so
  // long-running gateways do not retain every historical conversation forever.
  maxCacheEntries: 32,
});

const ALLOWED_EXTS = new Set(['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.log', '.yml', '.yaml']);
const SKIP_DIRS = new Set(['node_modules', 'evidence', '.git']);
// Names that must never enter the index: dotenv/config/secret/credential-like.
const SENSITIVE_NAME_RE = /(^|[._-])env([._-]|$)|secret|credential|token|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|^id_(rsa|ed25519|ecdsa|dsa)|\.pem$|\.key$|\.p12$|\.pfx$/i;

const HAN_RE = /[\p{Script=Han}]/u;
const HAN_RUN_RE = /[\p{Script=Han}]+/gu;
const WORD_RE = /[a-z0-9]+/g;
const MAX_TOKENIZE_CHARS = 24000;

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
  'you', 'your', 'have', 'has', 'had', 'not', 'but', 'can', 'will', 'would',
  'could', 'should', 'about', 'into', 'over', 'than', 'then', 'them', 'they',
  'their', 'there', 'here', 'what', 'when', 'where', 'which', 'who', 'how',
  'why', 'all', 'any', 'may', 'also', 'its', 'it', 'is', 'be', 'to', 'of',
  'in', 'on', 'at', 'by', 'as', 'or', 'if', 'do', 'does', 'did', 'we', 'our',
  'my', 'me', 'an', 'so', 'up', 'out', 'no', 'yes', 'please',
]);

const MIN_SCORE = 0.3;
const TITLE_WEIGHT = 0.75;
const SNIPPET_LEN = Object.freeze({ retrieve: 240, search: 140 });
const SOURCE_PREFIX = Object.freeze({ library: 'lib', upload: 'upl', artifact: 'art' });
const SOURCE_ID_RE = /^(lib|upl|art)_[0-9a-f]{16}$/;

// v94 (knowledge injection relevance): auto-injected [相关资料] must not be
// polluted by trivial historical Q&A ("只回复 V93-OK" -> "V93-OK").
// The minimum is counted in visible (non-whitespace) characters and stays low
// enough for real Chinese questions such as "澳门今晚有什么电影场次" (11 chars),
// while echo instructions are rejected by pattern at any length.
const KNOWLEDGE_PROMPT_MIN_CHARS = 10;
const ARCHIVE_ANSWER_MIN_CHARS = 20;

/** Number of non-whitespace characters. */
function visibleChars(text) {
  return Array.from(String(text || '').replace(/\s+/g, '')).length;
}

const CHITCHAT_PROMPT_RE = /^(?:你好|您好|嗨|哈喽|hi|hello|hey|ok|okay|好的|好|嗯|哦|谢谢|多谢|thanks|thankyou|thx|在吗|在不在|收到|明白|了解|测试|test|继续|重试|停止|取消|确认|是的|对)[!！。.，,~～?？…\s]*$/i;

/**
 * "只回复 X" / "回复 OK" style echo instructions. Deliberately narrow: a bare
 * "回复…" only counts when the payload is a short literal token, so a real
 * request such as "回复这封邮件的要点并给出英文版本" is not treated as echo.
 */
function isEchoInstruction(text) {
  const s = String(text || '').replace(/[\s"'“”‘’「」『』《》]+/g, '');
  if (!s) return false;
  if (/^(?:请|麻烦)?(?:只需要?|只要|只需)?只(?:回复|回答|输出|说|重复|发)/.test(s)) return true;
  if (/^(?:请|麻烦)?(?:只需要?|只要|只需)(?:回复|回答|输出|说|重复|发)/.test(s)) return true;
  const m = s.match(/^(?:请|麻烦)?(?:回复|回答|输出)\s*[:：]?\s*(.+)$/);
  if (!m) return false;
  const payload = m[1].replace(/[。.!！]+$/g, '');
  const chars = Array.from(payload);
  if (!chars.length || chars.length > 20) return false;
  if (/[，,；;。.！!？?]/.test(payload)) return false;
  if (/^[\x20-\x7E]+$/.test(payload)) return true;
  return Array.from(payload).filter((ch) => /\p{Script=Han}/u.test(ch)).length <= 8;
}

/**
 * v94: current task prompt gate for [相关资料] auto-injection. True for empty
 * prompts, very short prompts, pure greetings/acks and echo-only instructions.
 * Only prompt injection skips these; knowledge_search is unaffected.
 */
export function isTrivialKnowledgePrompt(text) {
  const raw = typeof text === 'string' ? text : '';
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (visibleChars(trimmed) < KNOWLEDGE_PROMPT_MIN_CHARS) return true;
  if (CHITCHAT_PROMPT_RE.test(trimmed)) return true;
  if (isEchoInstruction(trimmed)) return true;
  return false;
}

/**
 * v94: historical prompt (auto-archived library title) that should not be
 * auto-injected. Deliberately does NOT reject short titles in general, because
 * a manually saved document may legitimately have a short title with long
 * useful content; the answer-length check handles short answers separately.
 */
export function isLowValueArchiveTitle(title) {
  const raw = typeof title === 'string' ? title.trim() : '';
  if (!raw) return false;
  if (CHITCHAT_PROMPT_RE.test(raw)) return true;
  return isEchoInstruction(raw);
}

/** v94: normalise a prompt/title for the "same prompt rerun" guard. */
export function normalizePromptForCompare(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** v94: true when `title` names the very same task prompt as `prompt`. */
export function promptsNearlySame(title, prompt) {
  const a = normalizePromptForCompare(title);
  const b = normalizePromptForCompare(prompt);
  if (!a || !b) return false;
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  if (min < 20) return false;
  // Server auto-archive titles are the prompt clipped to 60 chars; also treat
  // a longer prompt that starts with the archived title (or vice versa) as the
  // same task being re-run.
  return a.startsWith(b) || b.startsWith(a);
}

// --- small helpers ---------------------------------------------------------

/** Restrict a path segment the same way agent-runner does (safeSegment). */
function safeSegment(value, fallback) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return fallback;
  if (s === '.' || s === '..' || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw new Error('INVALID_WORKSPACE_SEGMENT');
  }
  const cleaned = s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('INVALID_WORKSPACE_SEGMENT');
  }
  return cleaned;
}

function tenantOf(ctx) {
  return ctx && typeof ctx.tenantId === 'string' && ctx.tenantId ? ctx.tenantId : 'default';
}

function userOf(ctx) {
  return ctx && typeof ctx.userId === 'string' && ctx.userId ? ctx.userId : 'default';
}

function conversationOf(ctx) {
  return ctx && typeof ctx.conversationId === 'string' ? ctx.conversationId : '';
}

function ownerKey(ctx) {
  return `${tenantOf(ctx)}\u0000${userOf(ctx)}`;
}

// v82: retrieval scope. `conversation` (default) keeps prompt injection and
// the agent knowledge tool inside the current chat; `user` is the explicit
// media-library scope that spans every conversation of the same account.
function normalizeScope(value) {
  return value === 'user' ? 'user' : 'conversation';
}

// Cache is keyed per conversation because _build orders the current
// conversation's files/library items first before applying the chunk caps.
// Sharing one index across conversations would leak that truncation order.
function cacheKey(ctx) {
  return `${ownerKey(ctx)}\u0000${conversationOf(ctx)}`;
}

function ownerOfCacheKey(key) {
  const parts = String(key).split('\u0000');
  return parts.length >= 2 ? `${parts[0]}\u0000${parts[1]}` : String(key);
}

function clampInt(value, fallback, min, max) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function normalizeForHash(text) {
  return text.replace(/\r\n?/g, '\n');
}

function hashContent(text) {
  return crypto.createHash('sha1').update(normalizeForHash(text), 'utf8').digest('hex');
}

function makeSourceId(sourceType, sourceRef) {
  const prefix = SOURCE_PREFIX[sourceType] || 'art';
  const digest = crypto.createHash('sha1').update(`${sourceType}\u0000${sourceRef}`, 'utf8').digest('hex');
  return `${prefix}_${digest.slice(0, 16)}`;
}

function truncateTitle(value, max = 200) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Decode bytes as UTF-8 text, rejecting binary content (NUL bytes) and files
 * with too many replacement characters. Returns `{ok:true,text}` or
 * `{ok:false,reason}` where reason is 'binary' | 'decode' | 'empty'.
 */
function decodeTextBuffer(buffer) {
  if (!buffer || !buffer.length) return { ok: false, reason: 'empty' };
  if (buffer.includes(0)) return { ok: false, reason: 'binary' };
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) return { ok: false, reason: 'empty' };
  const replacements = (text.match(/\uFFFD/g) || []).length;
  if (replacements > 0 && (replacements > 8 || replacements / text.length > 0.02)) {
    return { ok: false, reason: 'decode' };
  }
  return { ok: true, text };
}

// --- pure tokenizer / chunker (exported for unit tests) --------------------

/**
 * Tokenise mixed Chinese/English text:
 *  - Latin/digit words are lowercased, require length >= 2, English stopwords dropped;
 *  - continuous Han runs become bigrams; a single-char run is kept as a unigram.
 */
export function tokenize(text) {
  const tokens = [];
  if (typeof text !== 'string' || !text) return tokens;
  const source = text.length > MAX_TOKENIZE_CHARS ? text.slice(0, MAX_TOKENIZE_CHARS) : text;

  for (const match of source.matchAll(HAN_RUN_RE)) {
    const chars = Array.from(match[0]);
    if (chars.length === 1) {
      tokens.push(chars[0]);
    } else {
      for (let i = 0; i < chars.length - 1; i += 1) tokens.push(chars[i] + chars[i + 1]);
    }
  }

  const latin = source.replace(HAN_RUN_RE, ' ').toLowerCase();
  for (const match of latin.matchAll(WORD_RE)) {
    const word = match[0];
    if (word.length < 2) continue;
    if (EN_STOPWORDS.has(word)) continue;
    tokens.push(word);
  }
  return tokens;
}

/**
 * Split text into ~`size`-character chunks with `overlap` characters shared
 * between neighbours. Never splits a surrogate pair.
 */
export function chunkText(text, { size = DEFAULTS.chunkSize, overlap = DEFAULTS.chunkOverlap } = {}) {
  const chunks = [];
  if (typeof text !== 'string') return chunks;
  const clean = text.replace(/\r\n?/g, '\n');
  if (!clean.length) return chunks;

  const chunkSize = Math.max(1, Math.trunc(Number(size) || DEFAULTS.chunkSize));
  const chunkOverlap = Math.max(0, Math.min(chunkSize - 1, Math.trunc(Number(overlap) || 0)));
  if (clean.length <= chunkSize) {
    if (clean.trim()) chunks.push(clean);
    return chunks;
  }

  let start = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + chunkSize);
    if (end < clean.length) {
      const code = clean.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    const piece = clean.slice(start, end);
    if (piece.trim()) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - chunkOverlap);
  }
  return chunks;
}

/**
 * Query tokens: same tokenizer, but single-character Han unigrams are dropped
 * so a one-character query never produces hits (v47 §3.3.7).
 */
function queryTokensFor(query) {
  const text = typeof query === 'string' ? query.slice(0, DEFAULTS.maxQueryChars) : '';
  if (!text.trim()) return [];
  const seen = new Set();
  const out = [];
  for (const token of tokenize(text)) {
    if (token.length < 2) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= DEFAULTS.maxQueryTokens) break;
  }
  return out;
}

/** Pick a snippet around the most informative matched token (or the start). */
function makeSnippet(text, matchedTokens, maxLen) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const limit = Math.max(24, Math.trunc(maxLen) || SNIPPET_LEN.retrieve);
  if (normalized.length <= limit) return normalized;

  const lower = normalized.toLowerCase();
  let bestPos = -1;
  let bestIdf = -Infinity;
  for (const item of matchedTokens) {
    if (!item || typeof item.token !== 'string') continue;
    const pos = lower.indexOf(item.token.toLowerCase());
    if (pos < 0) continue;
    if (item.idf > bestIdf || (item.idf === bestIdf && (bestPos < 0 || pos < bestPos))) {
      bestIdf = item.idf;
      bestPos = pos;
    }
  }

  let start = bestPos < 0 ? 0 : Math.max(0, bestPos - Math.floor(limit * 0.35));
  let end = Math.min(normalized.length, start + limit);
  if (end - start < limit) start = Math.max(0, end - limit);
  if (start > 0) {
    const code = normalized.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  if (end < normalized.length) {
    const code = normalized.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

function emptyIndex() {
  return {
    builtAt: Date.now(),
    indexedAt: new Date().toISOString(),
    chunks: [],
    df: new Map(),
    N: 0,
    sources: new Map(),
    documentCount: 0,
    fileCount: 0,
    textChars: 0,
    skipped: {
      sensitive: 0, binary: 0, tooLarge: 0, unreadable: 0, symlink: 0,
      duplicates: 0, truncated: 0, excluded: 0,
    },
  };
}

function publicStats(entry) {
  return {
    documents: entry.documentCount,
    chunks: entry.N,
    indexedAt: entry.indexedAt,
  };
}

// --- store -----------------------------------------------------------------

export class KnowledgeStore {
  /**
   * @param {object} [options]
   * @param {import('../library/store.js').LibraryStore} [options.libraryStore]
   * @param {string} [options.workspacesRoot] default `<project>/.agent-workspaces`
   * @param {number} [options.ttlMs]
   * @param {number} [options.maxFileBytes]
   * @param {number} [options.maxFiles]
   * @param {number} [options.maxTextChars]
   * @param {number} [options.maxChunks]
   * @param {number} [options.chunkSize]
   * @param {number} [options.chunkOverlap]
   * @param {number} [options.fileTimeoutMs]
   * @param {number} [options.buildTimeoutMs]
   * @param {string} [options.legacyTenant] must be `default` for the marked
   *   legacy `.agent-workspaces/<user>` fallback to be active (default `default`)
   * @param {string} [options.legacyMarker] marker file that opts a legacy user
   *   dir into the fallback (default `.legacy-workspace`)
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.libraryStore = opts.libraryStore || new LibraryStore();
    this.workspacesRoot = path.resolve(
      typeof opts.workspacesRoot === 'string' && opts.workspacesRoot
        ? opts.workspacesRoot
        : DEFAULT_WORKSPACES_ROOT,
    );
    this.ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0 ? opts.ttlMs : DEFAULTS.ttlMs;
    this.maxFileBytes = Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? opts.maxFileBytes : DEFAULTS.maxFileBytes;
    this.maxFiles = Number.isFinite(opts.maxFiles) && opts.maxFiles > 0
      ? Math.trunc(opts.maxFiles) : DEFAULTS.maxFiles;
    this.maxTextChars = Number.isFinite(opts.maxTextChars) && opts.maxTextChars > 0
      ? Math.trunc(opts.maxTextChars) : DEFAULTS.maxTextChars;
    this.maxChunks = Number.isFinite(opts.maxChunks) && opts.maxChunks > 0
      ? Math.trunc(opts.maxChunks) : DEFAULTS.maxChunks;
    this.chunkSize = Number.isFinite(opts.chunkSize) && opts.chunkSize > 0
      ? Math.trunc(opts.chunkSize) : DEFAULTS.chunkSize;
    this.chunkOverlap = Number.isFinite(opts.chunkOverlap) && opts.chunkOverlap >= 0
      ? Math.trunc(opts.chunkOverlap) : DEFAULTS.chunkOverlap;
    this.maxDepth = Number.isFinite(opts.maxDepth) && opts.maxDepth >= 0
      ? Math.trunc(opts.maxDepth) : DEFAULTS.maxDepth;
    this.maxScanEntries = Number.isFinite(opts.maxScanEntries) && opts.maxScanEntries > 0
      ? Math.trunc(opts.maxScanEntries) : DEFAULTS.maxScanEntries;
    this.fileTimeoutMs = Number.isFinite(opts.fileTimeoutMs) && opts.fileTimeoutMs > 0
      ? Math.trunc(opts.fileTimeoutMs) : DEFAULTS.fileTimeoutMs;
    this.buildTimeoutMs = Number.isFinite(opts.buildTimeoutMs) && opts.buildTimeoutMs > 0
      ? Math.trunc(opts.buildTimeoutMs) : DEFAULTS.buildTimeoutMs;
    this.legacyTenant = typeof opts.legacyTenant === 'string' && opts.legacyTenant
      ? opts.legacyTenant : 'default';
    this.legacyMarker = typeof opts.legacyMarker === 'string' && opts.legacyMarker
      ? opts.legacyMarker : '.legacy-workspace';
    this.maxCacheEntries = Number.isFinite(opts.maxCacheEntries) && opts.maxCacheEntries > 0
      ? Math.trunc(opts.maxCacheEntries) : DEFAULTS.maxCacheEntries;
    // v80-hashid: shared trace registry (injectable for tests).
    this.trace = opts.trace || getDefaultTrace();

    /** @type {Map<string, object>} cacheKey -> index entry */
    this.cache = new Map();
    /** @type {Map<string, Promise<object>>} single-flight builds */
    this.building = new Map();
    /** @type {Map<string, number>} generation guard against stale builds */
    this.generations = new Map();
  }

  /** Absolute tenant-scoped `.agent-workspaces/<tenant>/<user>` directory. */
  _userRoot(ctx) {
    return path.join(
      this.workspacesRoot,
      safeSegment(tenantOf(ctx), 'default'),
      safeSegment(userOf(ctx), 'default'),
    );
  }

  /** Legacy (pre-tenant) `.agent-workspaces/<user>` directory. */
  _legacyUserRoot(ctx) {
    return path.join(this.workspacesRoot, safeSegment(userOf(ctx), 'default'));
  }

  /** True only when a pre-tenant user dir carries the explicit legacy marker. */
  _legacyMarked(root) {
    try {
      const stat = fs.lstatSync(path.join(root, this.legacyMarker));
      return stat.isFile() && !stat.isSymbolicLink();
    } catch {
      return false;
    }
  }

  /**
   * Workspace roots visible to this context. Every tenant is confined to its
   * own `<tenant>/<user>` directory. Only the literal default tenant may add
   * the legacy unscoped layout, and only when the user dir is explicitly
   * marked (see `_legacyMarked`); non-default tenants never read legacy data.
   */
  _rootsFor(ctx) {
    const roots = [this._userRoot(ctx)];
    if (tenantOf(ctx) === 'default' && this.legacyTenant === 'default') {
      const legacy = this._legacyUserRoot(ctx);
      if (legacy !== roots[0] && this._legacyMarked(legacy)) roots.push(legacy);
    }
    return roots;
  }

  /**
   * Build (or reuse) the index for the current user/conversation and return
   * the internal entry. Single-flight: concurrent callers share one build.
   * If invalidate() runs mid-build the build promise rebuilds before resolving
   * so callers never receive an index that predates their mutation.
   */
  async _ensureIndex(ctx) {
    const owner = ownerKey(ctx);
    const key = cacheKey(ctx);
    this._sweepCache(Date.now());
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.builtAt < this.ttlMs) {
      // Refresh LRU position (Map keeps insertion order).
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }

    const pending = this.building.get(key);
    if (pending) return pending;

    let promise;
    promise = (async () => {
      let entry = emptyIndex();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const generation = this.generations.get(owner) || 0;
        entry = await this._buildWithTimeout(ctx);
        if ((this.generations.get(owner) || 0) === generation) {
          this.cache.delete(key);
          this.cache.set(key, entry);
          this._evictCache();
          return entry;
        }
      }
      // Still racing with invalidations after two attempts: return the latest
      // result without caching it so the next call starts a clean build.
      return entry;
    })().finally(() => {
      if (this.building.get(key) === promise) this.building.delete(key);
    });
    this.building.set(key, promise);
    return promise;
  }

  /** Drop cache entries whose TTL has elapsed (v68 P2-6 active sweep). */
  _sweepCache(now = Date.now()) {
    for (const [key, entry] of this.cache) {
      if (!entry || now - entry.builtAt >= this.ttlMs) this.cache.delete(key);
    }
  }

  /** Enforce the LRU entry cap by dropping the least recently used keys. */
  _evictCache() {
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /** Build with the total wall-clock budget; never throws. */
  async _buildWithTimeout(ctx) {
    const deadline = Date.now() + this.buildTimeoutMs;
    let timer = null;
    try {
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), this.buildTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
      const entry = await Promise.race([this._build(ctx, deadline), timeout]);
      if (!entry) return { ...emptyIndex(), timedOut: true };
      return entry;
    } catch {
      return emptyIndex();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Scan tenant-scoped (and marked legacy, for the default tenant) roots. */
  async _scanWorkspace(ctx, deadline = Infinity) {
    const result = {
      files: [],
      counters: { sensitive: 0, symlink: 0, excluded: 0, truncated: 0 },
      timedOut: false,
    };

    const conversationId = conversationOf(ctx);
    const currentDirName = conversationId ? safeSegment(conversationId, 'default') : '';

    let workspacesReal;
    try {
      workspacesReal = await fsp.realpath(this.workspacesRoot);
    } catch {
      workspacesReal = path.resolve(this.workspacesRoot);
    }

    const files = result.files;
    let visited = 0;
    let stopped = false;

    for (const root of this._rootsFor(ctx)) {
      if (stopped) break;
      if (Date.now() >= deadline) {
        result.timedOut = true;
        result.counters.truncated += 1;
        break;
      }
      let rootReal;
      try {
        rootReal = await fsp.realpath(root);
      } catch {
        continue;
      }
      if (!isInside(workspacesReal, rootReal)) continue;
      let rootStat;
      try {
        rootStat = await fsp.stat(rootReal);
      } catch {
        continue;
      }
      if (!rootStat.isDirectory()) continue;

      let entries;
      try {
        entries = await fsp.readdir(rootReal, { withFileTypes: true });
      } catch {
        continue;
      }

      // Conversation directory names are conversation ids (not user filenames),
      // so the sensitive-name filter is only applied to entries INSIDE them.
      const dirs = entries
        .filter((entry) => entry.isDirectory()
          && !entry.name.startsWith('.')
          && !SKIP_DIRS.has(entry.name))
        .sort((a, b) => {
          if (currentDirName) {
            const ac = a.name === currentDirName ? 0 : 1;
            const bc = b.name === currentDirName ? 0 : 1;
            if (ac !== bc) return ac - bc;
          }
          return a.name.localeCompare(b.name);
        });

      const walk = async (absDir, relDir, depth) => {
        if (stopped) return;
        if (Date.now() >= deadline) {
          result.timedOut = true;
          result.counters.truncated += 1;
          stopped = true;
          return;
        }
        let list;
        try {
          list = await fsp.readdir(absDir, { withFileTypes: true });
        } catch {
          result.counters.excluded += 1;
          return;
        }
        list.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of list) {
          if (stopped) return;
          if (Date.now() >= deadline) {
            result.timedOut = true;
            result.counters.truncated += 1;
            stopped = true;
            return;
          }
          visited += 1;
          if (visited > this.maxScanEntries) {
            result.counters.excluded += 1;
            stopped = true;
            return;
          }
          const name = entry.name;
          if (name.startsWith('.')) continue;
          const absPath = path.join(absDir, name);
          if (entry.isSymbolicLink()) {
            result.counters.symlink += 1;
            continue;
          }
          if (entry.isDirectory()) {
            if (SKIP_DIRS.has(name)) continue;
            if (SENSITIVE_NAME_RE.test(name)) {
              result.counters.sensitive += 1;
              continue;
            }
            if (depth >= this.maxDepth) continue;
            await walk(absPath, relDir ? `${relDir}/${name}` : name, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          if (SENSITIVE_NAME_RE.test(name)) {
            result.counters.sensitive += 1;
            continue;
          }
          if (!ALLOWED_EXTS.has(path.extname(name).toLowerCase())) continue;
          const relPath = relDir ? `${relDir}/${name}` : name;
          const sourceType = relPath === 'uploads' || relPath.startsWith('uploads/') ? 'upload' : 'artifact';
          files.push({
            absPath,
            relPath,
            sourceType,
            rootReal,
            conversationId: dirNameFromRel(absPath, rootReal) || '',
          });
          if (files.length >= this.maxFiles) {
            stopped = true;
            return;
          }
        }
      };

      // Track the conversation directory alongside each file by walking each
      // conversation dir separately.
      for (const dir of dirs) {
        if (stopped) break;
        const before = files.length;
        await walk(path.join(rootReal, dir.name), '', 0);
        for (let i = before; i < files.length; i += 1) {
          if (!files[i].conversationId) files[i].conversationId = dir.name;
        }
      }
    }
    return result;
  }

  /** Read and validate one candidate file; returns `{text}` or null. */
  async _readFileText(absPath, rootReal, skipped, timeoutMs = this.fileTimeoutMs) {
    let stat;
    try {
      stat = await fsp.lstat(absPath);
    } catch {
      skipped.unreadable += 1;
      return null;
    }
    if (stat.isSymbolicLink()) {
      skipped.symlink += 1;
      return null;
    }
    if (!stat.isFile()) {
      skipped.excluded += 1;
      return null;
    }
    if (stat.size > this.maxFileBytes) {
      skipped.tooLarge += 1;
      return null;
    }
    let realPath;
    try {
      realPath = await fsp.realpath(absPath);
    } catch {
      skipped.unreadable += 1;
      return null;
    }
    if (!rootReal || !isInside(rootReal, realPath)) {
      skipped.excluded += 1;
      return null;
    }
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(this.fileTimeoutMs, Math.max(1, Math.trunc(timeoutMs)))
      : this.fileTimeoutMs;
    let buffer;
    try {
      buffer = await withTimeout(fsp.readFile(realPath), budget);
    } catch {
      skipped.unreadable += 1;
      return null;
    }
    if (buffer.length > this.maxFileBytes) {
      skipped.tooLarge += 1;
      return null;
    }
    const decoded = decodeTextBuffer(buffer);
    if (!decoded.ok) {
      if (decoded.reason === 'binary' || decoded.reason === 'decode') skipped.binary += 1;
      else skipped.excluded += 1;
      return null;
    }
    return { text: decoded.text };
  }

  /** Build the index for one (tenant, user, conversation). Never throws. */
  async _build(ctx, deadline = Infinity) {
    const skipped = {
      sensitive: 0, binary: 0, tooLarge: 0, unreadable: 0, symlink: 0,
      duplicates: 0, truncated: 0, excluded: 0,
    };
    const chunks = [];
    const sources = new Map();
    const seenHashes = new Set();
    let fileCount = 0;
    let textChars = 0;

    // Source 1: library items that carry text.
    let libraryItems = [];
    try {
      const list = this.libraryStore && typeof this.libraryStore.list === 'function'
        ? this.libraryStore.list(ctx)
        : [];
      if (Array.isArray(list)) {
        libraryItems = list.filter((item) => item && typeof item === 'object'
          && typeof item.text === 'string' && item.text.trim().length > 0);
      }
    } catch {
      skipped.unreadable += 1;
    }

    // Source 2: workspace text files.
    const scan = await this._scanWorkspace(ctx, deadline);
    skipped.sensitive += scan.counters.sensitive;
    skipped.symlink += scan.counters.symlink;
    skipped.excluded += scan.counters.excluded;
    if (scan.timedOut) skipped.truncated += scan.counters.truncated;

    const currentConv = ctx && typeof ctx.conversationId === 'string' ? ctx.conversationId : '';
    const currentDir = currentConv ? safeSegment(currentConv, 'default') : '';
    for (const file of scan.files) file.isCurrent = currentDir !== '' && file.conversationId === currentDir;

    const filesSorted = scan.files.slice().sort((a, b) => {
      const ac = a.isCurrent ? 0 : 1;
      const bc = b.isCurrent ? 0 : 1;
      if (ac !== bc) return ac - bc;
      return a.absPath.localeCompare(b.absPath);
    });

    const isCurrentLib = (item) => currentConv !== '' && item.conversationId === currentConv;
    const currentLib = libraryItems.filter(isCurrentLib);
    const otherLib = libraryItems.filter((item) => !isCurrentLib(item));

    const ordered = [
      ...filesSorted.filter((file) => file.isCurrent).map((file) => ({ kind: 'file', file })),
      ...currentLib.map((item) => ({ kind: 'library', item })),
      ...filesSorted.filter((file) => !file.isCurrent).map((file) => ({ kind: 'file', file })),
      ...otherLib.map((item) => ({ kind: 'library', item })),
    ];

    for (const candidate of ordered) {
      if (chunks.length >= this.maxChunks) break;
      if (textChars >= this.maxTextChars) break;
      if (Date.now() >= deadline) {
        skipped.truncated += 1;
        break;
      }

      let text = '';
      let sourceType = '';
      let sourceRef = '';
      let title = '';
      let conversationId = '';

      if (candidate.kind === 'file') {
        if (fileCount >= this.maxFiles) continue;
        const file = candidate.file;
        const remaining = deadline === Infinity ? this.fileTimeoutMs : deadline - Date.now();
        if (remaining <= 0) {
          skipped.truncated += 1;
          break;
        }
        const read = await this._readFileText(file.absPath, file.rootReal, skipped, remaining);
        if (!read) continue;
        text = read.text;
        sourceType = file.sourceType;
        sourceRef = file.absPath;
        title = truncateTitle(file.relPath);
        conversationId = file.conversationId;
      } else {
        const item = candidate.item;
        if (typeof item.text !== 'string' || item.text.includes('\u0000')) {
          skipped.binary += 1;
          continue;
        }
        text = item.text;
        sourceType = 'library';
        sourceRef = typeof item.id === 'string' && item.id ? item.id : '';
        if (!sourceRef) {
          skipped.excluded += 1;
          continue;
        }
        title = truncateTitle(item.title || item.name || '未命名文档');
        conversationId = typeof item.conversationId === 'string' ? item.conversationId : '';
      }

      if (typeof text !== 'string' || !text.trim()) continue;
      if (textChars + text.length > this.maxTextChars) {
        skipped.truncated += 1;
        continue;
      }
      const contentHash = hashContent(text);
      if (seenHashes.has(contentHash)) {
        skipped.duplicates += 1;
        continue;
      }
      const sourceId = makeSourceId(sourceType, sourceRef);
      if (sources.has(sourceId)) continue;

      // v80-hashid: source trace id (parent = the source's conversation).
      let sourceTraceId = null;
      try {
        const sourceConversation = conversationId || currentConv;
        sourceTraceId = this.trace.sourceTraceId(
          { tenantId: tenantOf(ctx), userId: userOf(ctx), conversationId: currentConv },
          { sourceId, sourceType, conversationId: sourceConversation, title },
        );
      } catch {
        sourceTraceId = null;
      }

      const pieces = chunkText(text, { size: this.chunkSize, overlap: this.chunkOverlap });
      const titleTokens = new Set(tokenize(title));
      const sourceEntry = {
        sourceId,
        sourceTraceId,
        sourceType,
        sourceRef,
        title,
        conversationId,
        titleTokens,
        textLength: text.length,
        chunkCount: 0,
      };

      let added = 0;
      for (const piece of pieces) {
        if (chunks.length >= this.maxChunks) break;
        const tokens = new Map();
        for (const token of tokenize(piece)) tokens.set(token, (tokens.get(token) || 0) + 1);
        if (!tokens.size) continue;
        chunks.push({ sourceId, text: piece, tokens });
        added += 1;
      }
      if (!added) continue;

      seenHashes.add(contentHash);
      sourceEntry.chunkCount = added;
      sources.set(sourceId, sourceEntry);
      textChars += text.length;
      if (candidate.kind === 'file') fileCount += 1;
    }

    const df = new Map();
    for (const chunk of chunks) {
      for (const token of chunk.tokens.keys()) df.set(token, (df.get(token) || 0) + 1);
    }

    return {
      builtAt: Date.now(),
      indexedAt: new Date().toISOString(),
      chunks,
      df,
      N: chunks.length,
      sources,
      documentCount: sources.size,
      fileCount,
      textChars,
      skipped,
    };
  }

  /**
   * Score and rank one user's chunks against `query`. Returns hit array.
   *
   * v82 (T17): `scope: 'conversation'` (default) hides library items that
   * belong to another conversation or carry no conversation id at all, so a
   * task prompt / MCP search in one chat never sees Q&A archived by another.
   * Workspace files keep the existing behaviour. `scope: 'user'` returns all
   * library items of the account (media-library UI search).
   */
  _query(entry, query, { limit, snippetLen, scope = 'conversation', conversationId = '', minScore = MIN_SCORE }) {
    const tokens = queryTokensFor(query);
    if (!tokens.length || !entry.N) return [];
    const threshold = Number.isFinite(Number(minScore)) ? Math.max(0, Number(minScore)) : MIN_SCORE;
    const { chunks, df, N, sources } = entry;
    const bestBySource = new Map();
    const required = Math.min(2, tokens.length);
    const resolvedScope = normalizeScope(scope);
    const currentConv = typeof conversationId === 'string' ? conversationId : '';
    // Library entries are session-bound: conversation scope requires an exact
    // match, and unmarked/legacy entries (no conversationId) never cross chats.
    const sourceVisible = (source) => {
      if (resolvedScope === 'user') return true;
      if (source.sourceType !== 'library') return true;
      return currentConv !== '' && source.conversationId === currentConv;
    };

    for (const chunk of chunks) {
      const source = sources.get(chunk.sourceId);
      if (!source) continue;
      if (!sourceVisible(source)) continue;
      let score = 0;
      let matched = 0;
      const matchedTokens = [];

      for (const token of tokens) {
        const tf = chunk.tokens.get(token) || 0;
        const titleHit = !!(source.titleTokens && source.titleTokens.has(token));
        if (tf <= 0 && !titleHit) continue;
        matched += 1;
        const d = df.get(token) || 0;
        const idf = Math.log(1 + N / (1 + d));
        let part = 0;
        if (tf > 0) part += (1 + Math.log(tf)) * idf;
        if (titleHit) part += idf * TITLE_WEIGHT;
        score += part;
        matchedTokens.push({ token, idf });
      }

      if (matched < required) continue;
      if (score < threshold) continue;

      const previous = bestBySource.get(chunk.sourceId);
      if (previous && previous.score >= score) continue;
      bestBySource.set(chunk.sourceId, { chunk, source, score, matchedTokens });
    }

    return [...bestBySource.values()]
      .sort((a, b) => b.score - a.score
        || a.source.sourceId.localeCompare(b.source.sourceId))
      .slice(0, limit)
      .map((entryItem) => ({
        sourceId: entryItem.source.sourceId,
        // v80-hashid: verifiable trace alias; sourceId keeps its legacy shape.
        sourceTraceId: entryItem.source.sourceTraceId || null,
        sourceType: entryItem.source.sourceType,
        title: entryItem.source.title,
        conversationId: entryItem.source.conversationId,
        snippet: makeSnippet(entryItem.chunk.text, entryItem.matchedTokens, snippetLen),
        score: Math.round(entryItem.score * 1000) / 1000,
      }));
  }

  /**
   * Drop hits whose workspace file disappeared since the last build (e.g. a
   * deleted artifact without a server-side invalidate). Also invalidates the
   * cache so the next call rebuilds without the ghost source.
   */
  async _filterAvailable(ctx, entry, hits) {
    if (!hits.length) return hits;
    const rootReals = [];
    for (const root of this._rootsFor(ctx)) {
      try {
        rootReals.push(await fsp.realpath(root));
      } catch { /* root may not exist */ }
    }
    let missing = false;
    const out = [];
    for (const hit of hits) {
      const source = entry.sources.get(hit.sourceId);
      if (!source || source.sourceType === 'library') {
        out.push(hit);
        continue;
      }
      let available = false;
      try {
        const stat = await fsp.lstat(source.sourceRef);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          const real = await fsp.realpath(source.sourceRef);
          available = rootReals.some((rootReal) => isInside(rootReal, real));
        }
      } catch {
        available = false;
      }
      if (available) out.push(hit);
      else missing = true;
    }
    if (missing) this.invalidate(ctx);
    return out;
  }

  /**
   * v94: drop low-value library Q&A from auto-injection only.
   * A library item is excluded when its answer is too short (< 20 visible
   * chars), its archived prompt/title is a greeting/ack or echo instruction
   * ("只回复 V93-OK"), or the title is the very prompt being run again.
   * Workspace files (user uploads/artifacts) are never dropped here, and the
   * default retrieve()/search() paths stay untouched so knowledge_search and
   * the media library can still find low-value entries.
   */
  _filterInjectionHits(ctx, entry, query, hits, max) {
    let libraryItems = [];
    try {
      libraryItems = this.libraryStore && typeof this.libraryStore.list === 'function'
        ? this.libraryStore.list(ctx)
        : [];
    } catch {
      libraryItems = [];
    }
    const byId = new Map();
    for (const item of Array.isArray(libraryItems) ? libraryItems : []) {
      if (item && typeof item.id === 'string' && item.id) byId.set(item.id, item);
    }
    const out = [];
    for (const hit of hits) {
      if (out.length >= max) break;
      if (!hit) continue;
      if (hit.sourceType !== 'library') {
        out.push(hit);
        continue;
      }
      const source = entry.sources.get(hit.sourceId);
      const item = source ? byId.get(source.sourceRef) : null;
      const answer = item ? String(item.text || '').trim() : '';
      const title = item && typeof item.title === 'string' && item.title
        ? item.title
        : String(hit.title || '');
      if (item) {
        if (visibleChars(answer) < ARCHIVE_ANSWER_MIN_CHARS) continue;
      } else {
        // Library item vanished from the store between build and query: fall
        // back to the hit's own snippet so injection still fails closed.
        if (visibleChars(String(hit.snippet || '')) < ARCHIVE_ANSWER_MIN_CHARS) continue;
      }
      if (isLowValueArchiveTitle(title)) continue;
      if (promptsNearlySame(title, query)) continue;
      out.push(hit);
    }
    return out;
  }

  /**
   * Retrieve top fragments for a task prompt.
   * v82 (T17): defaults to `scope: 'conversation'` (current chat only).
   * v94: `forPromptInjection: true` adds the auto-injection-only library filter
   * and lets callers raise the score threshold; the defaults are unchanged.
   * @param {object} ctx
   * @param {string} query
   * @param {{limit?:number, scope?:'conversation'|'user', minScore?:number, forPromptInjection?:boolean}} [options]
   * @returns {Promise<{hits:Array<{sourceId,sourceType,title,conversationId,snippet,score}>, stats:{documents,chunks,indexedAt}}>}
   */
  async retrieve(ctx, query, { limit = 4, scope = 'conversation', minScore = MIN_SCORE, forPromptInjection = false } = {}) {
    const max = clampInt(limit, 4, 1, 20);
    const threshold = Number.isFinite(Number(minScore)) ? Math.max(0, Number(minScore)) : MIN_SCORE;
    const entry = await this._ensureIndex(ctx);
    // Over-fetch a little when injection filtering is on so dropped low-value
    // hits do not starve the remaining budget.
    const candidateLimit = forPromptInjection ? Math.min(50, Math.max(max * 4, max)) : max;
    let rawHits = this._query(entry, query, {
      limit: candidateLimit,
      snippetLen: SNIPPET_LEN.retrieve,
      scope: normalizeScope(scope),
      conversationId: conversationOf(ctx),
      minScore: threshold,
    });
    if (forPromptInjection) {
      rawHits = this._filterInjectionHits(ctx, entry, query, rawHits, max);
    }
    const hits = await this._filterAvailable(ctx, entry, rawHits);
    return { hits, stats: publicStats(entry) };
  }

  /**
   * Search indexed material (shorter snippets, never full text).
   * v82 (T17): defaults to `scope: 'conversation'` (agent MCP
   * knowledge_search / internal route). The media-library UI route passes
   * `scope: 'user'` to search all of the account's own conversations.
   * @param {object} ctx
   * @param {string} query
   * @param {{limit?:number, scope?:'conversation'|'user'}} [options]
   * @returns {Promise<{items:Array<{sourceId,sourceType,title,conversationId,snippet,score}>, stats:{documents,chunks,indexedAt}}>}
   */
  async search(ctx, query, { limit = 10, scope = 'conversation' } = {}) {
    const max = clampInt(limit, 10, 1, 50);
    const resolvedScope = normalizeScope(scope);
    const entry = await this._ensureIndex(ctx);
    const rawItems = this._query(entry, query, {
      limit: max,
      snippetLen: SNIPPET_LEN.search,
      scope: resolvedScope,
      conversationId: conversationOf(ctx),
    });
    const items = await this._filterAvailable(ctx, entry, rawItems);
    return { items, stats: publicStats(entry) };
  }

  /**
   * Read a source's original text by indexed sourceId. Never accepts paths:
   * the sourceId must already be present in the current user's index.
   * v92 (P1-1): optional `scope: 'conversation'` restricts the source to the
   * caller's current conversation (matching search/retrieve). The default
   * stays `'user'` to preserve the existing UI/library behavior for callers
   * that do not pass a scope; the agent/MCP path always passes conversation.
   * @returns {Promise<{ok:true,source:{sourceId,sourceType,title,conversationId,text},truncated:boolean,totalChars:number}|{ok:false,error:string,message:string}>}
   */
  async read(ctx, sourceId, { maxChars = 4000, offset = 0, scope = 'user' } = {}) {
    const sid = typeof sourceId === 'string' ? sourceId.trim() : '';
    if (!SOURCE_ID_RE.test(sid)) {
      return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
    }
    const entry = await this._ensureIndex(ctx);
    const source = entry.sources.get(sid);
    if (!source) {
      return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
    }
    if (normalizeScope(scope) === 'conversation') {
      const currentConv = conversationOf(ctx);
      const currentDir = currentConv ? safeSegment(currentConv, 'default') : '';
      const srcConv = typeof source.conversationId === 'string' ? source.conversationId : '';
      const allowed = srcConv !== '' && (srcConv === currentConv || (currentDir !== '' && srcConv === currentDir));
      if (!allowed) {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
      }
    }

    let text = '';
    if (source.sourceType === 'library') {
      let items = [];
      try {
        items = this.libraryStore && typeof this.libraryStore.list === 'function'
          ? this.libraryStore.list(ctx)
          : [];
      } catch {
        items = [];
      }
      const item = Array.isArray(items) ? items.find((it) => it && it.id === source.sourceRef) : null;
      if (!item || typeof item.text !== 'string') {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
      }
      text = item.text;
    } else {
      // File source: re-validate containment inside one of this context's
      // tenant-allowed real roots.
      let fileReal;
      try {
        fileReal = await fsp.realpath(source.sourceRef);
      } catch {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
      }
      let contained = false;
      for (const root of this._rootsFor(ctx)) {
        try {
          const rootReal = await fsp.realpath(root);
          if (isInside(rootReal, fileReal)) {
            contained = true;
            break;
          }
        } catch { /* root may not exist */ }
      }
      if (!contained) {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
      }
      const baseName = path.basename(source.sourceRef);
      if (!ALLOWED_EXTS.has(path.extname(baseName).toLowerCase()) || SENSITIVE_NAME_RE.test(baseName)) {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
      }
      let stat;
      try {
        stat = await fsp.lstat(source.sourceRef);
      } catch {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
      }
      let buffer;
      try {
        buffer = await withTimeout(fsp.readFile(fileReal), this.fileTimeoutMs);
      } catch {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
      }
      if (buffer.length > this.maxFileBytes) buffer = buffer.subarray(0, this.maxFileBytes);
      const decoded = decodeTextBuffer(buffer);
      if (!decoded.ok) {
        return { ok: false, error: 'NOT_FOUND', message: '找不到这份资料' };
      }
      text = decoded.text;
    }

    const max = clampInt(maxChars, 4000, 1, 8000);
    const start = clampInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const slice = text.slice(start, start + max);
    return {
      ok: true,
      source: {
        sourceId: sid,
        sourceTraceId: source.sourceTraceId || null,
        sourceType: source.sourceType,
        title: source.title,
        conversationId: source.conversationId,
        text: slice,
      },
      truncated: start + slice.length < text.length,
      totalChars: text.length,
    };
  }

  /**
   * Drop the cached index for one user (or everyone when ctx is omitted).
   * Call after uploads, library adds/removes, task end, account deletion.
   */
  invalidate(ctx) {
    if (!ctx || (typeof ctx !== 'object')) {
      const owners = new Set();
      for (const key of this.cache.keys()) owners.add(ownerOfCacheKey(key));
      for (const key of this.building.keys()) owners.add(ownerOfCacheKey(key));
      for (const owner of owners) {
        this.generations.set(owner, (this.generations.get(owner) || 0) + 1);
      }
      this.cache.clear();
      // In-flight builders stay registered: their generation check makes them
      // rebuild before resolving, and new callers share that fresh promise.
      return { ok: true };
    }
    const owner = ownerKey(ctx);
    this.generations.set(owner, (this.generations.get(owner) || 0) + 1);
    const prefix = `${owner}\u0000`;
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    return { ok: true };
  }

  /** Index statistics (builds the index on demand). */
  async stats(ctx) {
    const entry = await this._ensureIndex(ctx);
    return {
      ...publicStats(entry),
      files: entry.fileCount,
      textChars: entry.textChars,
      skipped: { ...entry.skipped },
    };
  }
}

// Helper used while tagging scanned files with their conversation directory.
// The conversation directory is the first path segment below the user root.
function dirNameFromRel(absPath, rootReal) {
  try {
    const rel = path.relative(rootReal, absPath);
    const parts = rel.split(path.sep);
    return parts.length > 1 ? parts[0] : '';
  } catch {
    return '';
  }
}

export default KnowledgeStore;
