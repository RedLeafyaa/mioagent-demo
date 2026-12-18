// v3.7 approval scopes + permission center.
//
// Per-(tenant, user) memory of sandbox approval choices:
//   { sites: { [host]: 'always' | 'never' }, actions: {...}, autoApproveAll: boolean }
//
// `sites[host] === 'always'` auto-approves later sandbox requests whose
// url/target host matches; `autoApproveAll` does the same for every site.
// Deny never writes a grant (the caller forces scope 'once').
//
// Zero third-party dependencies; every write is atomic (tmp file + rename),
// mirroring mirror-gateway/memory/store.js.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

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
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object') {
      return parsed;
    }
  } catch { /* missing or corrupt -> fresh */ }
  return { version: 1, users: {} };
}

function writeStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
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
 * Persistent approval-scope store keyed by `${tenant}\0${user}`.
 * One JSON file, atomic writes, no in-memory cache (same read-modify-write
 * style as the other gateway stores so a restart is transparent).
 */
export class ApprovalScopeStore {
  constructor({ file = STORE_FILE } = {}) {
    this.file = file;
  }

  _read() {
    return readStore(this.file);
  }

  _write(store) {
    writeStore(this.file, store);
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
      .map(([host, mode]) => ({ host, mode }))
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
    return { ok: true, host: normalized, mode, scopes: this.list(ctx) };
  }

  /** Master switch: auto-approve every new sandbox request for this account. */
  setAutoApproveAll(ctx, on) {
    const store = this._read();
    const key = ownerKey(ctx);
    const next = sanitizeScope(store.users[key]);
    next.autoApproveAll = on === true;
    store.users[key] = next;
    this._write(store);
    return { ok: true, autoApproveAll: next.autoApproveAll, scopes: this.list(ctx) };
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
    const scope = this.get(ctx);
    const normalized = normalizeHost(host) || '*';
    if (scope.sites[normalized] === 'never') return false;
    if (scope.sites['*'] === 'never') return false;
    if (scope.autoApproveAll) return true;
    if (scope.sites[normalized] === 'always') return true;
    if (scope.sites['*'] === 'always') return true;
    return false;
  }
}
