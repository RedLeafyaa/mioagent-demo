// Shared JSON store I/O for the gateway's `.data` files (v68-datap2).
//
// What this module provides
//   - readJsonFile(): JSON parse / shape failures are NOT silently treated as
//     an empty store. The damaged file is copied to `<file>.corrupt-<ts>`
//     (the original is left in place, so a later write cannot erase the only
//     copy before the backup exists) and a warning is logged. A missing file
//     (ENOENT) is the normal first-run case and is not backed up.
//   - writeJsonFile(): atomic tmp + fsync + rename, file mode 0600, parent
//     directory 0700.
//   - withFileLockSync() / withFileLock(): cross-process advisory lock using
//     an O_EXCL `<file>.lock` file, so a read-modify-write in one process is
//     not interleaved with another process sharing MIRROR_DATA_DIR.
//   - withProcessMutex(): in-process promise queue for async read-modify-write
//     (e.g. connectors OAuth refresh) where two callers can await in between.
//
// Concurrency model: the locks are advisory and best-effort. A lock older
// than `staleMs` is treated as abandoned and stolen, so a crashed holder does
// not wedge the store forever. The gateway is still designed around one writer
// per data directory; the lock protects against a second process / a script
// sharing MIRROR_DATA_DIR, not against heavy multi-writer contention.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const WARN_PREFIX = '[store-io]';
const lastBackupSignature = new Map();
const processQueues = new Map();

function warn(message, meta) {
  try {
    const suffix = meta && Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
    process.stderr.write(`${WARN_PREFIX} ${message}${suffix}\n`);
  } catch {
    /* logging must never break the store */
  }
}

function cloneFallback(fallback) {
  if (typeof fallback === 'function') return fallback();
  if (fallback === undefined) return null;
  try {
    return structuredClone(fallback);
  } catch {
    try { return JSON.parse(JSON.stringify(fallback)); } catch { return fallback; }
  }
}

/** Copy a damaged store file aside, preserving the original for recovery. */
export function backupCorruptFile(file, { label = '', reason = '' } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const signature = `${stat.mtimeMs}:${stat.size}`;
  if (lastBackupSignature.get(file) === signature) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backup = `${file}.corrupt-${stamp}`;
  for (let i = 1; fs.existsSync(backup); i += 1) backup = `${file}.corrupt-${stamp}-${i}`;
  try {
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    try { fs.chmodSync(backup, 0o600); } catch { /* best effort */ }
    lastBackupSignature.set(file, signature);
    warn(`corrupt store backed up, returning empty fallback`, {
      label: label || path.basename(file),
      file: path.basename(file),
      backup: path.basename(backup),
      reason,
    });
    return backup;
  } catch (error) {
    warn(`could not back up corrupt store`, {
      label: label || path.basename(file),
      file: path.basename(file),
      reason,
      error: error?.message || String(error),
    });
    return null;
  }
}

/**
 * Read a JSON store file.
 * @param {string} file
 * @param {{fallback?:any, validate?:(value:any)=>boolean, label?:string}} [options]
 * @returns {any} parsed value, or a fresh copy of `fallback` on missing/corrupt
 */
export function readJsonFile(file, options = {}) {
  const { fallback, validate, label = '' } = options || {};
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return cloneFallback(fallback);
    warn(`store unreadable, returning empty fallback`, {
      label: label || path.basename(file),
      file: path.basename(file),
      error: error?.message || String(error),
    });
    return cloneFallback(fallback);
  }
  try {
    const parsed = JSON.parse(raw);
    if (typeof validate === 'function' && !validate(parsed)) {
      throw new Error('INVALID_STORE_SHAPE');
    }
    return parsed;
  } catch (error) {
    backupCorruptFile(file, { label, reason: error?.message || 'JSON_PARSE_ERROR' });
    return cloneFallback(fallback);
  }
}

/**
 * Atomically write a JSON store file (tmp + fsync + rename, 0600).
 * @param {string} file
 * @param {any} value
 * @param {{label?:string}} [options]
 */
export function writeJsonFile(file, value, options = {}) {
  const { label = '' } = options || {};
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const data = JSON.stringify(value, null, 2);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, data, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* fsync is best effort (some filesystems) */ }
    fs.closeSync(fd);
    fd = null;
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    lastBackupSignature.delete(file);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    warn(`store write failed`, {
      label: label || path.basename(file),
      file: path.basename(file),
      error: error?.message || String(error),
    });
    throw error;
  }
}

function sleepSync(ms) {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockIsStale(lockFile, staleMs) {
  try {
    const stat = fs.statSync(lockFile);
    return Date.now() - stat.mtimeMs > staleMs;
  } catch {
    return false;
  }
}

function lockTimeoutError(lockFile, timeoutMs) {
  const error = new Error(`store lock timeout after ${timeoutMs}ms: ${path.basename(lockFile)}`);
  error.code = 'STORE_LOCK_TIMEOUT';
  return error;
}

function makeLockToken() {
  return `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
}

function writeLockFile(lockFile, token) {
  const fd = fs.openSync(lockFile, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function releaseLockFile(lockFile, token) {
  try {
    const info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (info && info.token === token) fs.unlinkSync(lockFile);
  } catch {
    /* best effort; stale locks are reclaimed by age */
  }
}

/**
 * Run `fn` while holding the cross-process lock for `file` (synchronous).
 * @template T
 * @param {string} file
 * @param {() => T} fn
 * @param {{timeoutMs?:number, staleMs?:number, label?:string}} [options]
 * @returns {T}
 */
export function withFileLockSync(file, fn, options = {}) {
  const { timeoutMs = 5000, staleMs = 30000 } = options || {};
  const lockFile = `${file}.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const token = makeLockToken();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      writeLockFile(lockFile, token);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (lockIsStale(lockFile, staleMs)) {
        try { fs.unlinkSync(lockFile); } catch { /* raced */ }
        continue;
      }
      if (Date.now() >= deadline) throw lockTimeoutError(lockFile, timeoutMs);
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }
  try {
    return fn();
  } finally {
    releaseLockFile(lockFile, token);
  }
}

/**
 * Async variant of withFileLockSync. Prefer this when the critical section
 * contains an await; combine with withProcessMutex for in-process ordering.
 * @template T
 * @param {string} file
 * @param {() => Promise<T>|T} fn
 * @param {{timeoutMs?:number, staleMs?:number, label?:string}} [options]
 * @returns {Promise<T>}
 */
export async function withFileLock(file, fn, options = {}) {
  const { timeoutMs = 5000, staleMs = 30000 } = options || {};
  const lockFile = `${file}.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const token = makeLockToken();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      writeLockFile(lockFile, token);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (lockIsStale(lockFile, staleMs)) {
        try { fs.unlinkSync(lockFile); } catch { /* raced */ }
        continue;
      }
      if (Date.now() >= deadline) throw lockTimeoutError(lockFile, timeoutMs);
      await sleep(5 + Math.floor(Math.random() * 10));
    }
  }
  try {
    return await fn();
  } finally {
    releaseLockFile(lockFile, token);
  }
}

/**
 * Serialize async work within this process (promise queue keyed by `key`).
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withProcessMutex(key, fn) {
  const previous = processQueues.get(key) || Promise.resolve();
  const gate = previous.then(() => undefined, () => undefined);
  const result = gate.then(() => fn());
  const tail = result.then(() => undefined, () => undefined);
  processQueues.set(key, tail);
  tail.then(() => {
    if (processQueues.get(key) === tail) processQueues.delete(key);
  });
  return result;
}

/**
 * In-process + cross-process lock for an async read-modify-write section.
 * @template T
 * @param {string} file
 * @param {() => Promise<T>|T} fn
 * @param {{timeoutMs?:number, staleMs?:number, label?:string}} [options]
 * @returns {Promise<T>}
 */
export function withStoreLock(file, fn, options = {}) {
  const key = path.resolve(file);
  return withProcessMutex(key, () => withFileLock(file, fn, options));
}

export default {
  readJsonFile,
  writeJsonFile,
  backupCorruptFile,
  withFileLockSync,
  withFileLock,
  withProcessMutex,
  withStoreLock,
};
