// Optional per-(tenant, user) account passwords.
//
// A password is opt-in: users without a record keep the legacy X-User-Id demo
// behaviour. Records live in mirror-gateway/.data/accounts.json keyed by
// `tenant\0user` and hold only a salted scrypt hash — never the password.
// Zero third-party dependencies; every write is atomic (tmp file + rename).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'accounts.json');

export const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 256;
const SALT_BYTES = 16;
const KEY_BYTES = 64;
// N=16384, r=8, p=1 (16 MiB) — Node's scrypt default maxmem is 32 MiB.
const SCRYPT_OPTIONS = Object.freeze({ N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
// Used to keep the cost of a lookup for a missing account roughly comparable.
const DUMMY_SALT = Buffer.alloc(SALT_BYTES, 0);

export class AccountError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'AccountError';
    this.code = code;
    this.status = status;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function ownerKey(ctx) {
  const tenantId = typeof ctx?.tenantId === 'string' && ctx.tenantId ? ctx.tenantId : 'default';
  const userId = typeof ctx?.userId === 'string' && ctx.userId ? ctx.userId : 'default';
  return `${tenantId}\u0000${userId}`;
}

function readStore() {
  const parsed = readJsonFile(STORE_FILE, {
    label: 'accounts',
    fallback: () => ({ version: 1, accounts: {}, deleted: {} }),
    validate: (value) => Boolean(
      value
      && typeof value === 'object'
      && value.accounts
      && typeof value.accounts === 'object'
      && !Array.isArray(value.accounts),
    ),
  });
  if (!parsed.deleted || typeof parsed.deleted !== 'object' || Array.isArray(parsed.deleted)) {
    parsed.deleted = {};
  }
  return parsed;
}

function writeStore(store) {
  writeJsonFile(STORE_FILE, store, { label: 'accounts' });
}

function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_BYTES, SCRYPT_OPTIONS, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

function validatePassword(password) {
  if (typeof password !== 'string') {
    throw new AccountError('PASSWORD_REQUIRED', '密碼必須是字串');
  }
  const length = Array.from(password).length;
  if (length < MIN_PASSWORD_LENGTH) {
    throw new AccountError(
      'PASSWORD_TOO_SHORT',
      `密碼至少需要 ${MIN_PASSWORD_LENGTH} 個字元`,
    );
  }
  if (length > MAX_PASSWORD_LENGTH) {
    throw new AccountError(
      'PASSWORD_TOO_LONG',
      `密碼不能超過 ${MAX_PASSWORD_LENGTH} 個字元`,
    );
  }
  return password;
}

function validRecord(record) {
  return Boolean(
    record &&
      typeof record === 'object' &&
      typeof record.passwordHash === 'string' &&
      /^[a-f0-9]{32,512}$/.test(record.passwordHash) &&
      typeof record.salt === 'string' &&
      /^[a-f0-9]{16,128}$/.test(record.salt),
  );
}

export class AccountStore {
  /** True when this (tenant, user) has opted in to password login. */
  has(ctx) {
    const store = readStore();
    const key = ownerKey(ctx);
    if (store.deleted && store.deleted[key]) return false;
    return validRecord(store.accounts[key]);
  }

  /** True when this identity was deleted and has a tombstone record. */
  isDeleted(ctx) {
    const store = readStore();
    return Boolean(store.deleted && store.deleted[ownerKey(ctx)]);
  }

  /**
   * Create or overwrite the account password.
   * @param {{tenantId?:string,userId?:string}} ctx
   * @param {string} password at least MIN_PASSWORD_LENGTH characters
   * @returns {Promise<{ok:true,createdAt:string,updatedAt:string}>}
   */
  async set(ctx, password) {
    validatePassword(password);
    const salt = crypto.randomBytes(SALT_BYTES);
    const derived = await scryptAsync(password, salt);
    // Re-read after the async hash so concurrent writes to other accounts are
    // kept. The lock spans the read-modify-write so two processes sharing
    // MIRROR_DATA_DIR cannot drop each other's account updates.
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const now = nowIso();
      const previous = store.accounts[key];
      const createdAt =
        previous && typeof previous.createdAt === 'string' && previous.createdAt
          ? previous.createdAt
          : now;
      store.accounts[key] = {
        passwordHash: derived.toString('hex'),
        salt: salt.toString('hex'),
        createdAt,
        updatedAt: now,
      };
      if (store.deleted) delete store.deleted[key];
      writeStore(store);
      return { ok: true, createdAt, updatedAt: now };
    }, { label: 'accounts' });
  }

  /**
   * Check a password against the stored scrypt hash. Never throws on bad input.
   * @returns {Promise<boolean>}
   */
  async verify(ctx, password) {
    if (typeof password !== 'string' || password.length === 0) return false;
    if (Array.from(password).length > MAX_PASSWORD_LENGTH) return false;
    const record = readStore().accounts[ownerKey(ctx)];
    if (!validRecord(record)) {
      try {
        await scryptAsync(password, DUMMY_SALT);
      } catch {
        /* ignore */
      }
      return false;
    }
    try {
      const expected = Buffer.from(record.passwordHash, 'hex');
      const derived = await scryptAsync(password, Buffer.from(record.salt, 'hex'));
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }

  /** Remove the account password (the account returns to open demo mode). */
  remove(ctx) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      if (!Object.prototype.hasOwnProperty.call(store.accounts, key)) return false;
      delete store.accounts[key];
      writeStore(store);
      return true;
    }, { label: 'accounts' });
  }

  /**
   * Delete an account: remove its password record, write a tombstone and run
   * an optional cascade-cleanup callback. The gateway has no HTTP route for
   * this yet, so callers (server.js / an admin script) must invoke it and
   * pass a `cleanup(ctx)` that purges the user's data in the other stores and
   * workspaces. The tombstone records whether that cascade finished, so a
   * failed cleanup can be retried instead of silently leaking data.
   *
   * @param {{tenantId?:string,userId?:string}} ctx
   * @param {{cleanup?:(ctx:object)=>Promise<any>|any}} [options]
   * @returns {Promise<{ok:boolean,removed:boolean,tombstone:object,cleanup?:string,cleanupResult?:any}>}
   */
  async deleteAccount(ctx, { cleanup } = {}) {
    const key = ownerKey(ctx);
    const result = withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const removed = Object.prototype.hasOwnProperty.call(store.accounts, key);
      delete store.accounts[key];
      const tombstone = {
        deletedAt: nowIso(),
        cleanup: typeof cleanup === 'function' ? 'pending' : 'skipped',
      };
      if (!store.deleted || typeof store.deleted !== 'object') store.deleted = {};
      store.deleted[key] = tombstone;
      writeStore(store);
      return { removed, tombstone: { ...tombstone } };
    }, { label: 'accounts' });

    if (typeof cleanup !== 'function') {
      return { ok: true, removed: result.removed, tombstone: result.tombstone, cleanup: 'skipped' };
    }

    let cleanupResult;
    try {
      cleanupResult = await cleanup(ctx);
    } catch (error) {
      cleanupResult = { ok: false, error: error?.message || String(error) };
    }
    const ok = cleanupResult !== false && cleanupResult?.ok !== false;
    withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const current = store.deleted && store.deleted[key];
      if (!current) return;
      current.cleanup = ok ? 'done' : 'failed';
      current.cleanupAt = nowIso();
      if (!ok) {
        current.cleanupError = String(cleanupResult?.error || 'cleanup failed').slice(0, 500);
      } else {
        delete current.cleanupError;
      }
      writeStore(store);
    }, { label: 'accounts' });
    return {
      ok,
      removed: result.removed,
      tombstone: result.tombstone,
      cleanup: ok ? 'done' : 'failed',
      cleanupResult,
    };
  }
}

export default AccountStore;
