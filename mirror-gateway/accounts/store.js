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
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.accounts &&
      typeof parsed.accounts === 'object' &&
      !Array.isArray(parsed.accounts)
    ) {
      return { version: 1, accounts: parsed.accounts };
    }
  } catch {
    /* missing or corrupt -> fresh store */
  }
  return { version: 1, accounts: {} };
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
    return validRecord(readStore().accounts[ownerKey(ctx)]);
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
    // Re-read after the async hash so concurrent writes to other accounts are kept.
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
    writeStore(store);
    return { ok: true, createdAt, updatedAt: now };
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
    const store = readStore();
    const key = ownerKey(ctx);
    if (!Object.prototype.hasOwnProperty.call(store.accounts, key)) return false;
    delete store.accounts[key];
    writeStore(store);
    return true;
  }
}

export default AccountStore;
