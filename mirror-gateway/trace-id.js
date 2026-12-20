// mirror-gateway/trace-id.js
//
// Deterministic, verifiable trace IDs for every traceable product resource
// (v80-hashid). Every id is
//
//     <prefix>_<base32(HMAC-SHA256(secret, canonical(spec)))[0..16]>
//
// where `canonical(spec)` is the JSON array
//
//     [namespace, tenantId, userId, conversationId, parentId, seq, createdAt]
//
// The prefix names the resource kind and the 16-char lowercase RFC4648 base32
// body carries 80 bits of keyed MAC. The same logical resource therefore
// yields the same id on every call (and after a restart when
// MIRROR_TOKEN_SECRET is stable), while a forged/edited id is rejected by
// verify() / verifyTraceId(). When MIRROR_TOKEN_SECRET is absent a random
// per-process secret is generated and a warning is printed once; ids still
// work inside that process but cannot be recomputed after a restart.
//
// Resource kinds / prefixes:
//   conversation  -> cv_    task          -> tsk_   group      -> grp_
//   sandbox       -> sbx_   scriptSandbox -> scr_   approval   -> apr_
//   approvalGrant -> apr_   connector     -> cn_    receipt    -> rcp_
//   grader        -> grd_   source        -> src_
//
// `TraceIdService` keeps an optional bounded LRU registry (`nodes`). When
// persistence is enabled it is written atomically to `.data/trace-index.json`
// (see store-io.js) and reloaded + pruned on startup. The default singleton
// used by the stores is memory-only in standalone/unit-test processes and is
// switched to persistent mode by server.js, so existing isolated store tests
// never see an unexpected extra file in their temp data dir.
//
// Zero third-party dependencies, Node 24 ESM.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile } from './store-io.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const TRACE_PREFIXES = Object.freeze({
  conversation: 'cv',
  task: 'tsk',
  group: 'grp',
  sandbox: 'sbx',
  scriptSandbox: 'scr',
  approval: 'apr',
  approvalGrant: 'apr',
  connector: 'cn',
  receipt: 'rcp',
  grader: 'grd',
  source: 'src',
});

/** Allowed kinds for each prefix (apr is shared by approval + approvalGrant). */
const KINDS_BY_PREFIX = Object.freeze({
  cv: Object.freeze(['conversation']),
  tsk: Object.freeze(['task']),
  grp: Object.freeze(['group']),
  sbx: Object.freeze(['sandbox']),
  scr: Object.freeze(['scriptSandbox']),
  apr: Object.freeze(['approval', 'approvalGrant']),
  cn: Object.freeze(['connector']),
  rcp: Object.freeze(['receipt']),
  grd: Object.freeze(['grader']),
  src: Object.freeze(['source']),
});

const PREFIXES = Object.freeze(Object.values(TRACE_PREFIXES).filter((v, i, a) => a.indexOf(v) === i));
const PREFIX_ALT = PREFIXES.join('|');
const TRACE_ID_RE = new RegExp(`^(${PREFIX_ALT})_([a-z2-7]{16})$`);
const BODY_LEN = 16;
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export const TRACE_DEFAULTS = Object.freeze({
  maxEntries: 5000,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  minWriteIntervalMs: 400,
  persistFile: 'trace-index.json',
  secretEnv: 'MIRROR_TOKEN_SECRET',
});

const UNSAFE_META_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function nowIsoFrom(now) {
  return new Date(now()).toISOString();
}

function normalizeTenant(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || 'default';
}

function normalizeUser(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || 'default';
}

function normalizeConversation(value) {
  return typeof value === 'string' ? value.slice(0, 200) : '';
}

function normalizeIdPart(value) {
  if (value === undefined || value === null) return '';
  return String(value).slice(0, 400);
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function validIso(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  return Number.isFinite(Date.parse(value)) ? value : fallback;
}

/** base32 (lowercase a-z2-7) of the first `len` chars of a buffer. */
export function base32(buffer, len = BODY_LEN) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < len) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (bits > 0) value &= (1 << bits) - 1;
    else value = 0;
    if (out.length >= len) break;
  }
  return out;
}

/**
 * Parse the textual shape of a trace id. This does NOT verify the HMAC.
 * @returns {{ok:boolean, id?:string, prefix?:string, body?:string, kinds?:string[]}}
 */
export function parseTraceId(value) {
  if (typeof value !== 'string' || !value || value.length > 80) return { ok: false };
  const match = TRACE_ID_RE.exec(value);
  if (!match) return { ok: false };
  const prefix = match[1];
  const kinds = KINDS_BY_PREFIX[prefix];
  if (!kinds) return { ok: false };
  return { ok: true, id: value, prefix, body: match[2], kinds: [...kinds] };
}

function safeMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const out = {};
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(meta)) {
    if (count >= 24) break;
    const key = String(rawKey).slice(0, 40);
    if (!key || UNSAFE_META_KEYS.has(key)) continue;
    if (rawValue === undefined || rawValue === null) continue;
    if (typeof rawValue === 'string') {
      out[key] = rawValue.slice(0, 500);
    } else if (typeof rawValue === 'number' || typeof rawValue === 'boolean') {
      out[key] = rawValue;
    } else if (Array.isArray(rawValue)) {
      out[key] = rawValue.slice(0, 20).map((item) => (
        typeof item === 'string' ? item.slice(0, 200)
          : (typeof item === 'number' || typeof item === 'boolean' ? item : String(item).slice(0, 200))
      ));
    } else if (typeof rawValue === 'object') {
      const nested = {};
      let nestedCount = 0;
      for (const [nestedKey, nestedValue] of Object.entries(rawValue)) {
        if (nestedCount >= 10) break;
        const cleanKey = String(nestedKey).slice(0, 40);
        if (!cleanKey || UNSAFE_META_KEYS.has(cleanKey)) continue;
        if (typeof nestedValue === 'string') nested[cleanKey] = nestedValue.slice(0, 200);
        else if (typeof nestedValue === 'number' || typeof nestedValue === 'boolean') nested[cleanKey] = nestedValue;
        else continue;
        nestedCount += 1;
      }
      out[key] = nested;
    }
    count += 1;
  }
  return out;
}

function sanitizeStoredSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!TRACE_PREFIXES[raw.kind]) return null;
  return {
    kind: raw.kind,
    namespace: typeof raw.namespace === 'string' ? raw.namespace.slice(0, 120) : raw.kind,
    tenantId: normalizeTenant(raw.tenantId),
    userId: normalizeUser(raw.userId),
    conversationId: normalizeConversation(raw.conversationId),
    parentId: typeof raw.parentId === 'string' ? raw.parentId.slice(0, 80) : '',
    seq: normalizeIdPart(raw.seq),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt.slice(0, 60) : '',
  };
}

function publicNode(node) {
  if (!node) return null;
  return {
    id: node.id,
    kind: node.kind,
    prefix: TRACE_PREFIXES[node.kind] || '',
    tenantId: node.tenantId,
    userId: node.userId,
    conversationId: node.conversationId,
    parentId: node.parentId,
    createdAt: node.createdAt,
    meta: { ...(node.meta || {}) },
  };
}

function defaultWarn(message) {
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // logging must never break id generation
  }
}

/**
 * Derive + verify trace ids and maintain the optional bounded registry.
 */
export class TraceIdService {
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.warn = opts.warn === false
      ? () => {}
      : (typeof opts.warn === 'function' ? opts.warn : defaultWarn);

    const secretValue = opts.secret !== undefined
      ? opts.secret
      : (typeof process.env[TRACE_DEFAULTS.secretEnv] === 'string' ? process.env[TRACE_DEFAULTS.secretEnv] : '');
    if (typeof secretValue === 'string' && secretValue.length > 0) {
      this.hasSecret = true;
      this.secret = Buffer.from(secretValue, 'utf8');
      if (secretValue.length < 16) {
        this.warn('[trace-id] MIRROR_TOKEN_SECRET 长度不足 16，建议使用至少 32 字节随机密钥');
      }
    } else {
      this.hasSecret = false;
      this.secret = crypto.randomBytes(32);
      this.warn('[trace-id] MIRROR_TOKEN_SECRET 未设置，已生成进程内随机密钥；重启后历史 trace id 无法重算校验（密钥不打印）');
    }

    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.maxEntries = positiveInt(opts.maxEntries, TRACE_DEFAULTS.maxEntries);
    this.maxAgeMs = positiveInt(opts.maxAgeMs, TRACE_DEFAULTS.maxAgeMs);
    this.minWriteIntervalMs = Number.isFinite(Number(opts.minWriteIntervalMs)) && Number(opts.minWriteIntervalMs) >= 0
      ? Number(opts.minWriteIntervalMs)
      : TRACE_DEFAULTS.minWriteIntervalMs;

    /** @type {Map<string, object>} id -> node */
    this.nodes = new Map();
    this.dirty = false;
    this.persistEnabled = false;
    this.file = null;
    this.timer = null;
    this.lastPersistAt = 0;
    this.evictions = 0;
    this.prunes = 0;
    this.registerCount = 0;

    const persistWanted = opts.persist !== undefined
      ? Boolean(opts.persist)
      : (process.env.MIRROR_TRACE_INDEX_PERSIST === '1');
    if (persistWanted) {
      const dataDir = typeof opts.dataDir === 'string' && opts.dataDir
        ? opts.dataDir
        : (process.env.MIRROR_DATA_DIR || path.join(__dirname, '.data'));
      this.enablePersistence(opts.file || path.join(dataDir, TRACE_DEFAULTS.persistFile));
    }
  }

  // ---- derive / verify ----------------------------------------------------

  /** Validate and normalise a derivation spec. */
  _normalizeSpec(spec) {
    if (!spec || typeof spec !== 'object') throw new TypeError('trace spec must be an object');
    const kind = spec.kind;
    if (!TRACE_PREFIXES[kind]) throw new Error(`Unknown trace kind: ${String(kind)}`);
    return {
      kind,
      namespace: spec.namespace === undefined || spec.namespace === null || spec.namespace === ''
        ? kind
        : String(spec.namespace).slice(0, 120),
      tenantId: normalizeTenant(spec.tenantId),
      userId: normalizeUser(spec.userId),
      conversationId: normalizeConversation(spec.conversationId),
      parentId: typeof spec.parentId === 'string' ? spec.parentId.slice(0, 80) : '',
      seq: normalizeIdPart(spec.seq),
      createdAt: spec.createdAt === undefined || spec.createdAt === null ? '' : String(spec.createdAt).slice(0, 60),
    };
  }

  /** Deterministic id for one derivation spec (no registration). */
  derive(spec) {
    const s = this._normalizeSpec(spec);
    const prefix = TRACE_PREFIXES[s.kind];
    const canonical = JSON.stringify([
      s.namespace, s.tenantId, s.userId, s.conversationId, s.parentId, s.seq, s.createdAt,
    ]);
    const digest = crypto.createHmac('sha256', this.secret).update(canonical, 'utf8').digest();
    return `${prefix}_${base32(digest, BODY_LEN)}`;
  }

  /** Alias for derive(). */
  deriveTraceId(spec) {
    return this.derive(spec);
  }

  _expectedFor(specOrNode, prefixKinds) {
    const candidates = [];
    if (specOrNode && specOrNode.kind) {
      if (!TRACE_PREFIXES[specOrNode.kind]) return [];
      if (!prefixKinds || prefixKinds.includes(specOrNode.kind)) candidates.push(specOrNode.kind);
    } else if (prefixKinds) {
      candidates.push(...prefixKinds);
    }
    return candidates.map((kind) => ({
      kind,
      expected: this.derive({ ...specOrNode, kind }),
    }));
  }

  /**
   * Verify an id.
   *  - verify(id, spec): recompute from the supplied spec (kind required, or
   *    inferred from the id prefix when unambiguous).
   *  - verify(id): look up the registry and recompute from the stored spec.
   * Returns {ok, kind?, verified?, code?, reason?} and never throws.
   */
  verify(id, spec) {
    const text = typeof id === 'string' ? id : '';
    const parsed = parseTraceId(text);
    const node = this.nodes.get(text) || null;

    if (spec && typeof spec === 'object') {
      if (!parsed.ok) return { ok: false, code: 'TRACE_ID_MALFORMED', reason: 'trace id has an invalid format' };
      const candidates = this._expectedFor(spec, parsed.kinds);
      if (!candidates.length) return { ok: false, code: 'UNKNOWN_TRACE_KIND', reason: 'unknown trace kind' };
      const matched = candidates.find((candidate) => {
        const left = Buffer.from(text, 'utf8');
        const right = Buffer.from(candidate.expected, 'utf8');
        return left.length === right.length && crypto.timingSafeEqual(left, right);
      });
      if (!matched) return { ok: false, code: 'TRACE_ID_MISMATCH', reason: 'trace id does not match its derivation spec' };
      return { ok: true, kind: matched.kind, verified: 'hmac' };
    }

    if (!node) return { ok: false, code: 'UNKNOWN_TRACE', reason: 'trace id is not registered' };
    if (node.spec) {
      const recomputed = this.derive(node.spec);
      const left = Buffer.from(text, 'utf8');
      const right = Buffer.from(recomputed, 'utf8');
      const ok = left.length === right.length && crypto.timingSafeEqual(left, right);
      if (!ok) return { ok: false, code: 'TRACE_ID_MISMATCH', reason: 'stored trace id does not match its derivation spec' };
      return { ok: true, kind: node.kind, verified: 'hmac' };
    }
    if (node.legacy === true) return { ok: true, kind: node.kind, verified: 'registry' };
    return { ok: false, code: 'NOT_VERIFIABLE', reason: 'trace id has no derivation spec' };
  }

  /** Alias for verify(). */
  verifyTraceId(id, spec) {
    return this.verify(id, spec);
  }

  // ---- registry -----------------------------------------------------------

  /**
   * Register a node. With `spec.id` the id is used verbatim (legacy/external);
   * otherwise the id is derived from the spec and the spec is stored so the id
   * can be recomputed later.
   * @param {object} spec derivation fields (+ optional id, meta)
   * @param {{meta?:object, at?:string}} [options]
   * @returns {object} stored node
   */
  register(spec = {}, options = {}) {
    if (!spec || typeof spec !== 'object') throw new TypeError('trace spec must be an object');
    const explicitId = typeof spec.id === 'string' && spec.id.length > 0;
    const derivedSpec = explicitId ? null : this._normalizeSpec(spec);
    const id = explicitId ? spec.id : this.derive(derivedSpec);
    const parsed = parseTraceId(id);
    const kind = spec.kind || (parsed.ok ? parsed.kinds[0] : '');
    if (!TRACE_PREFIXES[kind]) throw new Error(`Unknown trace kind: ${String(kind)}`);

    const meta = {
      ...(spec.meta && typeof spec.meta === 'object' ? safeMeta(spec.meta) : {}),
      ...(options.meta && typeof options.meta === 'object' ? safeMeta(options.meta) : {}),
    };
    const existing = this.nodes.get(id);
    if (existing) {
      let changed = false;
      if (Object.keys(meta).length) {
        for (const [key, value] of Object.entries(meta)) {
          if (JSON.stringify(existing.meta[key]) !== JSON.stringify(value)) {
            existing.meta[key] = value;
            changed = true;
          }
        }
      }
      if (spec.parentId && !existing.parentId) {
        existing.parentId = normalizeIdPart(spec.parentId);
        changed = true;
      }
      existing.lastAccessAt = nowIsoFrom(this.now);
      if (changed) this.schedulePersist();
      return existing;
    }

    const at = options.at
      || (typeof spec.at === 'string' && spec.at ? spec.at : '')
      || (derivedSpec && derivedSpec.createdAt ? derivedSpec.createdAt : '')
      || nowIsoFrom(this.now);
    const node = {
      id,
      kind,
      prefix: parsed.ok ? parsed.prefix : (TRACE_PREFIXES[kind] || ''),
      tenantId: normalizeTenant(spec.tenantId),
      userId: normalizeUser(spec.userId),
      conversationId: normalizeConversation(spec.conversationId),
      parentId: normalizeIdPart(spec.parentId),
      createdAt: validIso(at, nowIsoFrom(this.now)),
      meta,
      spec: derivedSpec,
      legacy: explicitId ? true : false,
      lastAccessAt: nowIsoFrom(this.now),
    };

    this.nodes.set(id, node);
    this.registerCount += 1;
    if (this.nodes.size > this.maxEntries) this._evictToCap();
    if (this.registerCount % 500 === 0) this.prune();
    this.schedulePersist();
    return node;
  }

  _evictToCap() {
    if (this.nodes.size <= this.maxEntries) return 0;
    const ordered = [...this.nodes.values()].sort((a, b) => {
      const ag = a.kind === 'group' ? 0 : 1;
      const bg = b.kind === 'group' ? 0 : 1;
      if (ag !== bg) return ag - bg; // message groups are evicted first
      return String(a.lastAccessAt || '').localeCompare(String(b.lastAccessAt || ''));
    });
    let removed = 0;
    while (this.nodes.size > this.maxEntries && removed < ordered.length) {
      const victim = ordered[removed];
      if (victim) this.nodes.delete(victim.id);
      removed += 1;
    }
    this.evictions += removed;
    if (removed) this.schedulePersist();
    return removed;
  }

  /** Remove entries older than maxAgeMs and enforce maxEntries. */
  prune(at = this.now()) {
    let removed = 0;
    for (const [id, node] of [...this.nodes]) {
      const stamp = Date.parse(node.lastAccessAt || node.createdAt || '');
      if (Number.isFinite(stamp) && at - stamp > this.maxAgeMs) {
        this.nodes.delete(id);
        removed += 1;
      }
    }
    this.prunes += removed;
    const evicted = this._evictToCap();
    if (removed || evicted) this.schedulePersist();
    return removed + evicted;
  }

  /** Registry lookup with optional owner check. Returns the live node. */
  get(id, owner = null, { touch = true } = {}) {
    const node = this.nodes.get(typeof id === 'string' ? id : '');
    if (!node) return null;
    if (owner && typeof owner === 'object') {
      if (node.tenantId !== normalizeTenant(owner.tenantId)) return null;
      if (node.userId !== normalizeUser(owner.userId)) return null;
    }
    if (touch) node.lastAccessAt = nowIsoFrom(this.now);
    return node;
  }

  /** Public lookup for an API caller (ownership enforced). */
  lookup(id, owner = null) {
    return this.get(id, owner, { touch: true });
  }

  /**
   * Walk parentId links up to the root. Only nodes owned by `owner` are
   * returned, so a cross-user parent can never leak through the chain.
   * The returned array starts with the requested node.
   */
  chain(id, owner = null, { maxDepth = 16 } = {}) {
    const out = [];
    const seen = new Set();
    let current = typeof id === 'string' ? id : '';
    for (let depth = 0; current && depth < maxDepth && !seen.has(current); depth += 1) {
      seen.add(current);
      const node = this.get(current, owner, { touch: true });
      if (!node) break;
      out.push(publicNode(node));
      current = node.parentId || '';
    }
    return out;
  }

  remove(id) {
    const text = typeof id === 'string' ? id : '';
    const existed = this.nodes.delete(text);
    if (existed) this.schedulePersist();
    return existed;
  }

  forgetOwner(ctx) {
    const tenantId = normalizeTenant(ctx && ctx.tenantId);
    const userId = normalizeUser(ctx && ctx.userId);
    let removed = 0;
    for (const [id, node] of [...this.nodes]) {
      if (node.tenantId === tenantId && node.userId === userId) {
        this.nodes.delete(id);
        removed += 1;
      }
    }
    if (removed) this.schedulePersist();
    return removed;
  }

  forgetConversation(ctx) {
    const tenantId = normalizeTenant(ctx && ctx.tenantId);
    const userId = normalizeUser(ctx && ctx.userId);
    const conversationId = normalizeConversation(ctx && ctx.conversationId);
    if (!conversationId) return 0;
    let removed = 0;
    for (const [id, node] of [...this.nodes]) {
      if (node.tenantId !== tenantId || node.userId !== userId) continue;
      if (node.conversationId !== conversationId) continue;
      this.nodes.delete(id);
      removed += 1;
    }
    if (removed) this.schedulePersist();
    return removed;
  }

  stats() {
    return {
      nodes: this.nodes.size,
      maxEntries: this.maxEntries,
      evictions: this.evictions,
      prunes: this.prunes,
      registered: this.registerCount,
      persistent: this.persistEnabled,
      file: this.file ? path.basename(this.file) : null,
    };
  }

  // ---- higher-level resource helpers -------------------------------------

  _owner(ctx) {
    return {
      tenantId: normalizeTenant(ctx && ctx.tenantId),
      userId: normalizeUser(ctx && ctx.userId),
      conversationId: normalizeConversation(ctx && ctx.conversationId),
    };
  }

  _ensureConversation(ctx, { register, at } = {}) {
    return this.conversationTraceId(ctx, { register, at });
  }

  /** Conversation trace id (parent = none). Stable for tenant+user+conversation. */
  conversationTraceId(ctx, { register = true, meta = {}, at } = {}) {
    const o = this._owner(ctx);
    const spec = {
      kind: 'conversation',
      namespace: 'conversation',
      ...o,
      parentId: '',
      seq: '',
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: { conversationId: o.conversationId, ...meta },
    }).id;
  }

  /** Task/turn trace id (parent = conversation). Stable for ctx + taskId. */
  taskTraceId(ctx, taskId, { register = true, meta = {}, at } = {}) {
    const task = normalizeIdPart(taskId);
    if (!task) return null;
    const o = this._owner(ctx);
    const parentId = this._ensureConversation(ctx, { register, at });
    const spec = {
      kind: 'task',
      namespace: 'task',
      ...o,
      parentId,
      seq: task,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: { taskId: task, conversationId: o.conversationId, ...meta },
    }).id;
  }

  /**
   * Message-group trace id. Without messageId it is the turn's user-message
   * group; with messageId it is the group of one agent message inside the
   * same task (parent = task, both linked to the userMessageId).
   */
  groupTraceId(ctx, taskId, {
    userMessageId = '', messageId = '', register = true, meta = {}, at,
  } = {}) {
    const task = normalizeIdPart(taskId);
    if (!task) return null;
    const o = this._owner(ctx);
    const parentId = this.taskTraceId(ctx, task, { register, at });
    const userMessage = normalizeIdPart(userMessageId);
    const message = normalizeIdPart(messageId);
    const namespace = message ? 'group.message' : 'group.userMessage';
    const seq = message ? `${userMessage}:${message}` : userMessage;
    const spec = {
      kind: 'group',
      namespace,
      ...o,
      parentId,
      seq,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: {
        taskId: task,
        ...(userMessage ? { userMessageId: userMessage } : {}),
        ...(message ? { messageId: message } : {}),
        ...meta,
      },
    }).id;
  }

  /** Approval request trace id (parent = task when known, else conversation). */
  approvalTraceId(ctx, {
    requestId, taskId = null, requestKind = '', register = true, meta = {}, at,
  } = {}) {
    const rid = normalizeIdPart(requestId);
    if (!rid) return null;
    const o = this._owner(ctx);
    const task = normalizeIdPart(taskId);
    const parentId = task
      ? this.taskTraceId(ctx, task, { register, at })
      : this._ensureConversation(ctx, { register, at });
    const spec = {
      kind: 'approval',
      namespace: requestKind ? `approval.${requestKind}` : 'approval',
      ...o,
      parentId,
      seq: rid,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: {
        requestId: rid,
        ...(task ? { taskId: task } : {}),
        ...(requestKind ? { requestKind } : {}),
        ...meta,
      },
    }).id;
  }

  /**
   * Approval grant (authorization) trace id. Site grants are account-scoped
   * (parent = none); conversation "一直允许" grants and auto-approve switches
   * are parented by the conversation.
   */
  approvalGrantTraceId(ctx, {
    scope = 'site', host = '*', mode = 'always', grantKind = 'browser',
    conversationId = null, register = true, meta = {}, at,
  } = {}) {
    const o = this._owner(ctx);
    const needsConversation = scope === 'conversation' || scope === 'auto' || conversationId !== null;
    // Account-level grants (site / auto / account) must not depend on whatever
    // conversation header happened to be present on the request.
    const conv = !needsConversation
      ? ''
      : (conversationId === null || conversationId === undefined
        ? o.conversationId
        : normalizeConversation(conversationId));
    const parentId = needsConversation
      ? this.conversationTraceId({ ...o, conversationId: conv }, { register, at })
      : '';
    const spec = {
      kind: 'approvalGrant',
      namespace: `approvalGrant.${grantKind}`,
      tenantId: o.tenantId,
      userId: o.userId,
      conversationId: conv,
      parentId,
      seq: `${scope}:${normalizeIdPart(host)}:${mode}`,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: {
        scope,
        host: normalizeIdPart(host) || '*',
        mode,
        grantKind,
        ...(conv ? { conversationId: conv } : {}),
        ...meta,
      },
    }).id;
  }

  /** Browser sandbox session trace id (parent = conversation). */
  sandboxTraceId(ctx, sessionId, { register = true, meta = {}, at } = {}) {
    const sid = normalizeIdPart(sessionId);
    if (!sid) return null;
    const o = this._owner(ctx);
    const parentId = this._ensureConversation(ctx, { register, at });
    const spec = {
      kind: 'sandbox',
      namespace: 'sandbox',
      ...o,
      parentId,
      seq: sid,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: { sessionId: sid, ...meta },
    }).id;
  }

  /** Script sandbox trace id (parent = conversation). */
  scriptSandboxTraceId(ctx, sandboxId, { register = true, meta = {}, at } = {}) {
    const sid = normalizeIdPart(sandboxId);
    if (!sid) return null;
    const o = this._owner(ctx);
    const parentId = this._ensureConversation(ctx, { register, at });
    const spec = {
      kind: 'scriptSandbox',
      namespace: 'scriptSandbox',
      ...o,
      parentId,
      seq: sid,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: { sandboxId: sid, ...meta },
    }).id;
  }

  /** MCP connector trace id (account-scoped, parent = none). */
  connectorTraceId(ctx, connectorId, { register = true, meta = {}, at } = {}) {
    const cid = normalizeIdPart(connectorId);
    if (!cid) return null;
    const o = this._owner(ctx);
    const spec = {
      kind: 'connector',
      namespace: 'connector',
      tenantId: o.tenantId,
      userId: o.userId,
      conversationId: '',
      parentId: '',
      seq: cid,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: { connectorId: cid, ...meta },
    }).id;
  }

  /** Receipt trace id (parent = task when known, else conversation). */
  receiptTraceId(ctx, {
    taskId = '', receiptId = '', register = true, meta = {}, at,
  } = {}) {
    const rid = normalizeIdPart(receiptId);
    const task = normalizeIdPart(taskId);
    if (!rid && !task) return null;
    const o = this._owner(ctx);
    const parentId = task
      ? this.taskTraceId(ctx, task, { register, at })
      : this._ensureConversation(ctx, { register, at });
    const spec = {
      kind: 'receipt',
      namespace: 'receipt',
      ...o,
      parentId,
      seq: rid || task,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: {
        ...(rid ? { receiptId: rid } : {}),
        ...(task ? { taskId: task } : {}),
        conversationId: o.conversationId,
        ...meta,
      },
    }).id;
  }

  /** Grader trace id (parent = task; one grade per task). */
  gradeTraceId(ctx, taskId, { register = true, meta = {}, at } = {}) {
    const task = normalizeIdPart(taskId);
    if (!task) return null;
    const o = this._owner(ctx);
    const parentId = this.taskTraceId(ctx, task, { register, at });
    const spec = {
      kind: 'grader',
      namespace: 'grader',
      ...o,
      parentId,
      seq: task,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: { taskId: task, conversationId: o.conversationId, ...meta },
    }).id;
  }

  /**
   * Knowledge source trace id (parent = conversation of the source). The
   * existing `sourceId` (`lib_|upl_|art_<sha1-16>`) is kept unchanged; this is
   * the keyed, verifiable alias.
   */
  sourceTraceId(ctx, {
    sourceId = '', sourceType = '', conversationId = null, title = '',
    register = true, meta = {}, at,
  } = {}) {
    const sid = normalizeIdPart(sourceId);
    if (!sid) return null;
    const o = this._owner(ctx);
    const conv = conversationId === null || conversationId === undefined
      ? o.conversationId
      : normalizeConversation(conversationId);
    const parentId = this.conversationTraceId({ ...o, conversationId: conv }, { register, at });
    const spec = {
      kind: 'source',
      namespace: 'source',
      ...o,
      conversationId: conv,
      parentId,
      seq: sid,
      createdAt: '',
    };
    if (!register) return this.derive(spec);
    return this.register(spec, {
      at,
      meta: {
        sourceId: sid,
        ...(sourceType ? { sourceType } : {}),
        ...(title ? { title: String(title).slice(0, 200) } : {}),
        conversationId: conv,
        ...meta,
      },
    }).id;
  }

  // ---- persistence --------------------------------------------------------

  enablePersistence(file = null, { load = true } = {}) {
    const fallbackDir = process.env.MIRROR_DATA_DIR || path.join(__dirname, '.data');
    const target = path.resolve(file || path.join(fallbackDir, TRACE_DEFAULTS.persistFile));
    if (this.persistEnabled && this.file === target) return this;
    this.file = target;
    this.persistEnabled = true;
    if (load) {
      this.loadFromDisk();
      this.prune();
    }
    return this;
  }

  loadFromDisk() {
    if (!this.file) return 0;
    let exists = false;
    try { exists = fs.existsSync(this.file); } catch { exists = false; }
    if (!exists) return 0;
    const parsed = readJsonFile(this.file, { label: 'trace-index', fallback: () => null });
    let rawNodes = null;
    if (Array.isArray(parsed)) rawNodes = parsed;
    else if (parsed && Array.isArray(parsed.nodes)) rawNodes = parsed.nodes;
    else if (parsed && parsed.nodes && typeof parsed.nodes === 'object') rawNodes = Object.values(parsed.nodes);
    if (!Array.isArray(rawNodes)) return 0;

    let loaded = 0;
    for (const raw of rawNodes) {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id || this.nodes.has(raw.id)) continue;
      if (!TRACE_PREFIXES[raw.kind]) continue;
      const parsedId = parseTraceId(raw.id);
      const spec = sanitizeStoredSpec(raw.spec);
      const node = {
        id: raw.id,
        kind: raw.kind,
        prefix: parsedId.ok ? parsedId.prefix : TRACE_PREFIXES[raw.kind],
        tenantId: normalizeTenant(raw.tenantId),
        userId: normalizeUser(raw.userId),
        conversationId: normalizeConversation(raw.conversationId),
        parentId: typeof raw.parentId === 'string' ? raw.parentId.slice(0, 80) : '',
        createdAt: validIso(raw.createdAt, nowIsoFrom(this.now)),
        meta: safeMeta(raw.meta),
        spec,
        legacy: raw.legacy === true || !spec,
        lastAccessAt: validIso(raw.lastAccessAt, validIso(raw.createdAt, nowIsoFrom(this.now))),
      };
      this.nodes.set(node.id, node);
      loaded += 1;
    }
    if (loaded) this._evictToCap();
    return loaded;
  }

  _snapshot() {
    const nodes = [...this.nodes.values()].map((node) => {
      const out = {
        id: node.id,
        kind: node.kind,
        tenantId: node.tenantId,
        userId: node.userId,
        conversationId: node.conversationId,
        parentId: node.parentId,
        createdAt: node.createdAt,
        meta: node.meta,
      };
      if (node.spec) out.spec = node.spec;
      if (node.legacy) out.legacy = true;
      out.lastAccessAt = node.lastAccessAt;
      return out;
    });
    return {
      version: 1,
      updatedAt: nowIsoFrom(this.now),
      stats: { nodes: nodes.length, maxEntries: this.maxEntries },
      nodes,
    };
  }

  /** Write the registry to disk now (no-op when persistence is disabled). */
  flushSync() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.persistEnabled || !this.file) {
      this.dirty = false;
      return false;
    }
    try {
      writeJsonFile(this.file, this._snapshot(), { label: 'trace-index' });
      this.dirty = false;
      this.lastPersistAt = this.now();
      return true;
    } catch (error) {
      this.warn(`[trace-id] trace-index 写入失败：${error && error.message ? error.message : String(error)}`);
      return false;
    }
  }

  schedulePersist() {
    if (!this.persistEnabled || !this.file) return;
    this.dirty = true;
    if (this.timer) return;
    let fileExists = false;
    try { fileExists = fs.existsSync(this.file); } catch { fileExists = false; }
    const elapsed = this.now() - this.lastPersistAt;
    if (!fileExists || this.lastPersistAt === 0 || elapsed >= this.minWriteIntervalMs) {
      this.flushSync();
      return;
    }
    const wait = Math.max(1, this.minWriteIntervalMs - elapsed);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.dirty) this.flushSync();
    }, wait);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  /** Flush and stop any pending timer. */
  close() {
    this.flushSync();
    return this.stats();
  }
}

// ---- default singleton + convenience wrappers ------------------------------

let defaultTrace = null;

/** Shared process-wide service (stores + server use the same registry). */
export function getDefaultTrace() {
  if (!defaultTrace) {
    defaultTrace = new TraceIdService({
      secret: process.env[TRACE_DEFAULTS.secretEnv],
      dataDir: process.env.MIRROR_DATA_DIR || undefined,
    });
  }
  return defaultTrace;
}

/** Drop the default singleton (tests only). */
export function resetDefaultTrace() {
  if (defaultTrace) {
    try { defaultTrace.close(); } catch { /* ignore */ }
  }
  defaultTrace = null;
}

export function deriveTraceId(spec) {
  return getDefaultTrace().derive(spec);
}

/** Register + derive; returns the stored node. */
export function registerTrace(spec, options) {
  return getDefaultTrace().register(spec, options);
}

export function verifyTraceId(id, spec) {
  return getDefaultTrace().verify(id, spec);
}

/** Owner-checked registry lookup (returns null when absent / other owner). */
export function getTrace(id, owner = null) {
  return getDefaultTrace().lookup(id, owner);
}

export function traceChain(id, owner = null, options) {
  return getDefaultTrace().chain(id, owner, options);
}

export function flushTraceIndex() {
  return getDefaultTrace().flushSync();
}

export function enableTracePersistence(file = null) {
  return getDefaultTrace().enablePersistence(file);
}

export function forgetTraceOwner(ctx) {
  return getDefaultTrace().forgetOwner(ctx);
}

export function forgetTraceConversation(ctx) {
  return getDefaultTrace().forgetConversation(ctx);
}

export function conversationTraceId(ctx, options) {
  return getDefaultTrace().conversationTraceId(ctx, options);
}

export function taskTraceId(ctx, taskId, options) {
  return getDefaultTrace().taskTraceId(ctx, taskId, options);
}

export function groupTraceId(ctx, taskId, options) {
  return getDefaultTrace().groupTraceId(ctx, taskId, options);
}

export function approvalTraceId(ctx, options) {
  return getDefaultTrace().approvalTraceId(ctx, options);
}

export function approvalGrantTraceId(ctx, options) {
  return getDefaultTrace().approvalGrantTraceId(ctx, options);
}

export function sandboxTraceId(ctx, sessionId, options) {
  return getDefaultTrace().sandboxTraceId(ctx, sessionId, options);
}

export function scriptSandboxTraceId(ctx, sandboxId, options) {
  return getDefaultTrace().scriptSandboxTraceId(ctx, sandboxId, options);
}

export function connectorTraceId(ctx, connectorId, options) {
  return getDefaultTrace().connectorTraceId(ctx, connectorId, options);
}

export function receiptTraceId(ctx, options) {
  return getDefaultTrace().receiptTraceId(ctx, options);
}

export function gradeTraceId(ctx, taskId, options) {
  return getDefaultTrace().gradeTraceId(ctx, taskId, options);
}

export function sourceTraceId(ctx, options) {
  return getDefaultTrace().sourceTraceId(ctx, options);
}

export default {
  TRACE_PREFIXES,
  TRACE_DEFAULTS,
  TraceIdService,
  base32,
  parseTraceId,
  getDefaultTrace,
  resetDefaultTrace,
  deriveTraceId,
  registerTrace,
  verifyTraceId,
  getTrace,
  traceChain,
  flushTraceIndex,
  enableTracePersistence,
  forgetTraceOwner,
  forgetTraceConversation,
  conversationTraceId,
  taskTraceId,
  groupTraceId,
  approvalTraceId,
  approvalGrantTraceId,
  sandboxTraceId,
  scriptSandboxTraceId,
  connectorTraceId,
  receiptTraceId,
  gradeTraceId,
  sourceTraceId,
};
