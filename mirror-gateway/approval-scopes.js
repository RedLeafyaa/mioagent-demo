// v3.7 approval scopes + permission center.
//
// Per-(tenant, user) memory of sandbox approval choices:
//   { sites: { [host]: 'always' | 'never' }, actions: {...}, autoApproveAll: boolean }
//
// `sites[host] === 'always'` auto-approves later sandbox requests whose
// url/target host matches; `autoApproveAll` does the same for every site.
// Deny never writes a grant (the caller forces scope 'once').
//
// Zero third-party dependencies; reads/writes go through ../store-io.js so a
// corrupt file is backed up (`.corrupt-<ts>`) before returning an empty
// fallback and writes stay atomic (tmp + fsync + rename, 0600).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile } from './store-io.js';
// v80-hashid: authorization records (site / auto / conversation grants) get
// derived, verifiable trace ids (prefix apr_, kind approvalGrant).
import { getDefaultTrace } from './trace-id.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '.data'));
const STORE_FILE = path.join(DATA_DIR, 'approval-scopes.json');

const MODES = new Set(['always', 'never']);
const MAX_SITES = 200;
const MAX_ACTIONS = 100;
// Hostnames (lowercase), optional port, IPv6 brackets, and the '*' wildcard.
const HOST_RE = /^[a-z0-9*_.:\-\[\]]{1,255}$/;
const ACTION_RE = /^[A-Za-z0-9_.:/-]{1,120}$/;

function readStore(file) {
  return readJsonFile(file, {
    label: 'approval-scopes',
    fallback: () => ({ version: 1, users: {} }),
    validate: (parsed) => Boolean(
      parsed
      && typeof parsed === 'object'
      && parsed.users
      && typeof parsed.users === 'object'
      && !Array.isArray(parsed.users),
    ),
  });
}

function writeStore(file, store) {
  writeJsonFile(file, store, { label: 'approval-scopes' });
}

function ownerKey(ctx) {
  return `${ctx?.tenantId || 'default'}\u0000${ctx?.userId || 'default'}`;
}

/**
 * Normalise a site identity to a bare lowercase host (optionally with port).
 * Accepts 'example.com', 'example.com:8443', a full URL, or the '*' wildcard.
 * Returns '' for anything that cannot be used as a safe host key.
 */
export function normalizeHost(value) {
  if (typeof value !== 'string') return '';
  let text = value.trim().toLowerCase();
  if (!text) return '';
  if (text === '*') return '*';
  if (text.includes('://')) {
    try {
      text = new URL(text).host.toLowerCase();
    } catch {
      return '';
    }
  }
  const slash = text.indexOf('/');
  if (slash >= 0) text = text.slice(0, slash);
  const at = text.lastIndexOf('@');
  if (at >= 0) text = text.slice(at + 1);
  if (!text || text.length > 255) return '';
  if (!HOST_RE.test(text)) return '';
  if (text.startsWith('.') || text.includes('..')) return '';
  return text;
}

function emptyScope() {
  return { sites: {}, actions: {}, autoApproveAll: false };
}

function sanitizeScope(raw) {
  const base = emptyScope();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

  const sites = {};
  if (raw.sites && typeof raw.sites === 'object' && !Array.isArray(raw.sites)) {
    for (const [rawHost, mode] of Object.entries(raw.sites)) {
      if (Object.keys(sites).length >= MAX_SITES) break;
      const host = normalizeHost(rawHost);
      if (!host || !MODES.has(mode)) continue;
      sites[host] = mode;
    }
  }

  const actions = {};
  if (raw.actions && typeof raw.actions === 'object' && !Array.isArray(raw.actions)) {
    for (const [action, mode] of Object.entries(raw.actions)) {
      if (Object.keys(actions).length >= MAX_ACTIONS) break;
      if (typeof action !== 'string' || !ACTION_RE.test(action) || !MODES.has(mode)) continue;
      actions[action] = mode;
    }
  }

  return { sites, actions, autoApproveAll: raw.autoApproveAll === true };
}

function cloneScope(scope) {
  return {
    sites: { ...scope.sites },
    actions: { ...scope.actions },
    autoApproveAll: scope.autoApproveAll,
  };
}

/**
 * v78 (P1-4): does this scope explicitly forbid `host`? A host-specific
 * 'never' or the '*' wildcard 'never' always wins over every grant, including
 * the conversation-scoped "一直允许" grant and the autoApproveAll master switch.
 */
function scopeExplicitlyDenies(scope, host) {
  const normalized = normalizeHost(host) || '*';
  return scope.sites[normalized] === 'never' || scope.sites['*'] === 'never';
}

/** v78 (P1-4): scope grants only (never > autoApproveAll/site always). */
function scopeMatches(scope, host) {
  if (scopeExplicitlyDenies(scope, host)) return false;
  const normalized = normalizeHost(host) || '*';
  if (scope.autoApproveAll) return true;
  if (scope.sites[normalized] === 'always') return true;
  if (scope.sites['*'] === 'always') return true;
  return false;
}

/**
 * Persistent approval-scope store keyed by `${tenant}\0${user}`.
 * One JSON file, atomic writes, no in-memory cache (same read-modify-write
 * style as the other gateway stores so a restart is transparent).
 */
export class ApprovalScopeStore {
  constructor({ file = STORE_FILE, trace = null } = {}) {
    this.file = file;
    // v80-hashid: shared trace registry (injectable for tests).
    this.trace = trace || getDefaultTrace();
    // v74: "一直允许" for the browser sandbox is conversation-scoped and lives
    // only as long as the sandbox that was approved for it. Keeping these in
    // memory (not in the file) makes a gateway restart drop them too, exactly
    // like the browser sessions themselves.
    this.conversationGrants = new Map();
  }

  _read() {
    return readStore(this.file);
  }

  _write(store) {
    writeStore(this.file, store);
  }

  _conversationKey(ctx, kind = 'sandbox') {
    return `${ownerKey(ctx)}\u0000${String((ctx && ctx.conversationId) || '')}\u0000${kind}`;
  }

  /** v80-hashid: trace id for one authorization record (never throws). */
  _grantTraceId(ctx, options = {}) {
    try {
      return this.trace.approvalGrantTraceId(ctx, { grantKind: 'browser', ...options });
    } catch {
      return null;
    }
  }

  /**
   * v74: remember "一直允许" for one conversation + resource kind. The caller
   * revokes it when the sandbox is reclaimed (idle timeout or manual reclaim).
   */
  grantConversation(ctx, kind = 'sandbox') {
    const conversationId = String(ctx?.conversationId || '');
    const traceId = this._grantTraceId(ctx, {
      scope: 'conversation',
      conversationId,
      host: '*',
      mode: 'always',
      grantKind: kind,
      meta: { conversationId, grantKind: kind },
    });
    this.conversationGrants.set(this._conversationKey(ctx, kind), {
      tenantId: ctx?.tenantId || 'default',
      userId: ctx?.userId || 'default',
      conversationId,
      kind,
      ...(traceId ? { traceId } : {}),
      grantedAtMs: Date.now(),
    });
    return { ok: true, conversationId, kind, ...(traceId ? { traceId } : {}) };
  }

  hasConversationGrant(ctx, kind = 'sandbox') {
    return this.conversationGrants.has(this._conversationKey(ctx, kind));
  }

  revokeConversation(ctx, kind = 'sandbox') {
    const key = this._conversationKey(ctx, kind);
    const removed = this.conversationGrants.delete(key);
    return { ok: true, removed, conversationId: String(ctx?.conversationId || ''), kind };
  }

  /** Account deletion: drop every conversation grant owned by this user. */
  revokeAllConversations(ctx) {
    const prefix = `${ownerKey(ctx)}\u0000`;
    let removed = 0;
    for (const key of [...this.conversationGrants.keys()]) {
      if (!key.startsWith(prefix)) continue;
      this.conversationGrants.delete(key);
      removed += 1;
    }
    return removed;
  }

  /** @returns {{sites:Object<string,'always'|'never'>,actions:Object,autoApproveAll:boolean}} */
  get(ctx) {
    const store = this._read();
    return cloneScope(sanitizeScope(store.users[ownerKey(ctx)]));
  }

  /** Public shape for the permission center: sorted site list + flag. */
  list(ctx) {
    const scope = this.get(ctx);
    const sites = Object.entries(scope.sites)
      .map(([host, mode]) => ({
        host,
        mode,
        // v80-hashid: each remembered site authorization is traceable.
        traceId: this._grantTraceId(ctx, { scope: 'site', host, mode }),
      }))
      .sort((a, b) => a.host.localeCompare(b.host));
    return { autoApproveAll: scope.autoApproveAll, sites, actions: scope.actions };
  }

  /** Remember a site choice. mode is 'always' (auto-approve) or 'never'. */
  setSite(ctx, host, mode) {
    const normalized = normalizeHost(host);
    if (!normalized) return { ok: false, error: 'INVALID_HOST' };
    if (!MODES.has(mode)) return { ok: false, error: 'INVALID_MODE' };
    const store = this._read();
    const key = ownerKey(ctx);
    const next = sanitizeScope(store.users[key]);
    if (
      !Object.prototype.hasOwnProperty.call(next.sites, normalized) &&
      Object.keys(next.sites).length >= MAX_SITES
    ) {
      return { ok: false, error: 'TOO_MANY_SITES' };
    }
    next.sites[normalized] = mode;
    store.users[key] = next;
    this._write(store);
    const traceId = this._grantTraceId(ctx, {
      scope: 'site', host: normalized, mode, meta: { host: normalized, mode },
    });
    return { ok: true, host: normalized, mode, ...(traceId ? { traceId } : {}), scopes: this.list(ctx) };
  }

  /** Master switch: auto-approve every new sandbox request for this account. */
  setAutoApproveAll(ctx, on) {
    const store = this._read();
    const key = ownerKey(ctx);
    const next = sanitizeScope(store.users[key]);
    next.autoApproveAll = on === true;
    store.users[key] = next;
    this._write(store);
    const traceId = this._grantTraceId(ctx, {
      scope: 'account', host: '*', mode: next.autoApproveAll ? 'on' : 'off',
      meta: { autoApproveAll: next.autoApproveAll },
    });
    return {
      ok: true, autoApproveAll: next.autoApproveAll,
      ...(traceId ? { traceId } : {}),
      scopes: this.list(ctx),
    };
  }

  /** Forget one site (idempotent; removed=false when it was not stored). */
  removeSite(ctx, host) {
    const normalized = normalizeHost(host);
    if (!normalized) return { ok: false, error: 'INVALID_HOST' };
    const store = this._read();
    const key = ownerKey(ctx);
    const next = sanitizeScope(store.users[key]);
    const removed = Object.prototype.hasOwnProperty.call(next.sites, normalized);
    if (removed) {
      delete next.sites[normalized];
      store.users[key] = next;
      this._write(store);
    }
    return { ok: true, removed, host: normalized, scopes: this.list(ctx) };
  }

  /**
   * Does a new sandbox request for `host` get approved without asking?
   * Explicit 'never' beats the master switch; '*' grants match every site.
   */
  matches(ctx, { host } = {}) {
    return scopeMatches(this.get(ctx), host);
  }

  /**
   * v78 (P1-4): true when the user explicitly set this site (or '*') to
   * 'never'. Callers that also consult conversation-scoped grants must check
   * this first so an explicit site deny can never be overridden.
   */
  isExplicitlyDenied(ctx, { host } = {}) {
    return scopeExplicitlyDenies(this.get(ctx), host);
  }

  /**
   * v78 (P1-4): full auto-approval decision for a sandbox request, read in one
   * snapshot so precedence is unambiguous:
   *   explicit site 'never' > conversation "一直允许" grant > scope grant.
   * An explicit deny returns autoApproved:false (the request still raises the
   * approval card / can be approved manually) rather than silently allowing it.
   */
  evaluateSandboxRequest(ctx, { host } = {}) {
    const scope = this.get(ctx);
    if (scopeExplicitlyDenies(scope, host)) {
      return { autoApproved: false, reason: 'site-never', deniedBySite: true };
    }
    if (this.hasConversationGrant(ctx, 'sandbox')) {
      return { autoApproved: true, reason: 'conversation', deniedBySite: false };
    }
    if (scopeMatches(scope, host)) {
      return { autoApproved: true, reason: 'scope', deniedBySite: false };
    }
    return { autoApproved: false, reason: null, deniedBySite: false };
  }
}
