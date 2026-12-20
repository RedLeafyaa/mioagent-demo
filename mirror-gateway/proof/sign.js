// v84-proof: Ed25519 signing + verification for verifiable receipts.
//
// v93 (P2-2): key rotation via a keyring.
//   - <MIRROR_DATA_DIR>/proof-keys.json is the source of truth:
//       [{ keyId, publicKey, privateKey, createdAt, active }]  (array, mode 0600)
//     Exactly one entry is active; signing always uses the active key, while
//     every historical key stays in the keyring so old proofs remain
//     verifiable after a rotation.
//   - Legacy <MIRROR_DATA_DIR>/proof-key.json is migrated automatically on
//     first use. A mirror of the active key is still written there for old
//     tooling/tests; the keyring wins whenever both exist.
//   - A damaged file is backed up as <name>.corrupt-<ts> and regenerated.
//   - The private key NEVER leaves this module; publicKey is SPKI DER base64.
//
// Signature: Ed25519 over the UTF-8 bytes of rootHash, base64 encoded.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLockSync } from '../store-io.js';
import { logger } from '../logger.js';
import {
  PAYLOAD_VERSION,
  PROOF_VERSION,
  sha256Hex,
  verifyChain,
} from './chain.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_KEY_ID_LENGTH = 16;
const KEY_FILE_NAME = 'proof-key.json';
const KEYRING_FILE_NAME = 'proof-keys.json';

export function resolveProofDataDir(explicit = null) {
  if (explicit) return path.resolve(explicit);
  return path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
}

export function keyIdForPublicKey(publicKeyBase64) {
  const der = Buffer.from(String(publicKeyBase64 || ''), 'base64');
  return sha256Hex(der).slice(0, DEFAULT_KEY_ID_LENGTH);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function materializeRecord(record) {
  const publicDer = Buffer.from(record.publicKey, 'base64');
  const privateDer = Buffer.from(record.privateKey, 'base64');
  const publicKeyObject = crypto.createPublicKey({ key: publicDer, format: 'der', type: 'spki' });
  const privateKeyObject = crypto.createPrivateKey({ key: privateDer, format: 'der', type: 'pkcs8' });
  if (publicKeyObject.asymmetricKeyType !== 'ed25519' || privateKeyObject.asymmetricKeyType !== 'ed25519') {
    throw new Error('UNSUPPORTED_KEY_TYPE');
  }
  const derivedPublic = crypto.createPublicKey(privateKeyObject).export({ format: 'der', type: 'spki' });
  if (!derivedPublic.equals(publicDer)) throw new Error('PROOF_KEY_PAIR_MISMATCH');
  const expectedKeyId = sha256Hex(publicDer).slice(0, DEFAULT_KEY_ID_LENGTH);
  if (record.keyId !== expectedKeyId) throw new Error('PROOF_KEY_ID_MISMATCH');
  return {
    algorithm: 'ed25519',
    publicKey: record.publicKey,
    keyId: record.keyId,
    createdAt: record.createdAt || '',
    publicKeyObject,
    privateKeyObject,
  };
}

/** Legacy single-key file shape (kept for migration). */
function validRecordShape(record) {
  return isPlainObject(record)
    && record.version === 1
    && record.algorithm === 'ed25519'
    && typeof record.publicKey === 'string' && record.publicKey.length > 0
    && typeof record.privateKey === 'string' && record.privateKey.length > 0
    && typeof record.keyId === 'string' && record.keyId.length > 0;
}

/** Keyring entry shape: { keyId, publicKey, privateKey, createdAt, active }. */
function validKeyringEntry(record) {
  return isPlainObject(record)
    && typeof record.publicKey === 'string' && record.publicKey.length > 0
    && typeof record.privateKey === 'string' && record.privateKey.length > 0
    && typeof record.keyId === 'string' && record.keyId.length > 0;
}

function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const data = `${JSON.stringify(value, null, 2)}\n`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, data, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
    fs.closeSync(fd);
    fd = null;
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw error;
  }
}

function errorText(error) {
  return error?.message || String(error);
}

/**
 * Gateway-local Ed25519 signer backed by a keyring. The private keys are read
 * once (and reloaded when the keyring file changes on disk); callers can only
 * obtain signatures or public key material.
 */
export class ProofSigner {
  constructor({ dataDir = null } = {}) {
    this.dataDir = resolveProofDataDir(dataDir);
    this.keyFile = path.join(this.dataDir, KEY_FILE_NAME);
    this.keyringFile = path.join(this.dataDir, KEYRING_FILE_NAME);
    this._entries = null; // [{ keyId, publicKey, privateKey, createdAt, active }]
    this._keysById = null; // Map<keyId, materialized key>
    this._activeKeyId = null;
    this._stamp = null;
  }

  _stampOf(file) {
    try {
      const stat = fs.statSync(file);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  _backupCorrupt(file = this.keyFile) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let backup = `${file}.corrupt-${stamp}`;
      for (let i = 1; fs.existsSync(backup); i += 1) backup = `${file}.corrupt-${stamp}-${i}`;
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      try { fs.chmodSync(backup, 0o600); } catch { /* best effort */ }
      logger.warn('[proof] proof key file was invalid; backed up', {
        file: path.basename(file),
        backup: path.basename(backup),
      });
    } catch (error) {
      logger.warn('[proof] could not back up invalid proof key', { error: errorText(error) });
    }
  }

  _readLegacyRecord() {
    let raw;
    try {
      raw = fs.readFileSync(this.keyFile, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    try {
      const record = JSON.parse(raw);
      if (!validRecordShape(record)) throw new Error('INVALID_KEY_SHAPE');
      materializeRecord(record); // validates keypair + keyId
      return record;
    } catch {
      this._backupCorrupt(this.keyFile);
      return null;
    }
  }

  _normalizeEntries(entries) {
    const seen = new Set();
    const out = [];
    for (const raw of entries) {
      if (!validKeyringEntry(raw)) continue;
      let mat;
      try {
        mat = materializeRecord(raw);
      } catch (error) {
        logger.warn('[proof] skipping invalid keyring entry', {
          keyId: typeof raw.keyId === 'string' ? raw.keyId.slice(0, 32) : '',
          error: errorText(error),
        });
        continue;
      }
      if (seen.has(mat.keyId)) continue;
      seen.add(mat.keyId);
      out.push({
        keyId: mat.keyId,
        publicKey: raw.publicKey,
        privateKey: raw.privateKey,
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
        active: raw.active === true,
      });
    }
    if (!out.length) return null;
    let changed = out.length !== entries.length;
    const actives = out.filter((entry) => entry.active);
    if (actives.length === 1) {
      // already normalized
    } else if (actives.length > 1) {
      const keep = actives[0].keyId;
      for (const entry of out) {
        const want = entry.keyId === keep;
        if (entry.active !== want) {
          entry.active = want;
          changed = true;
        }
      }
    } else {
      // No active key recorded: fall back to the newest key (last on tie).
      let best = out[out.length - 1];
      let bestTime = Date.parse(best.createdAt);
      for (const entry of out) {
        const time = Date.parse(entry.createdAt);
        if (Number.isFinite(time) && (!Number.isFinite(bestTime) || time > bestTime)) {
          best = entry;
          bestTime = time;
        }
      }
      best.active = true;
      changed = true;
    }
    return { entries: out, changed };
  }

  _readKeyringRecords() {
    let raw;
    try {
      raw = fs.readFileSync(this.keyringFile, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error('INVALID_KEYRING_SHAPE');
    } catch {
      this._backupCorrupt(this.keyringFile);
      return null;
    }
    const normalized = this._normalizeEntries(parsed);
    if (!normalized) {
      this._backupCorrupt(this.keyringFile);
      return null;
    }
    return {
      entries: normalized.entries,
      changed: normalized.changed || normalized.entries.length !== parsed.length,
    };
  }

  _createEntry(active = false) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicDer = publicKey.export({ format: 'der', type: 'spki' });
    const privateDer = privateKey.export({ format: 'der', type: 'pkcs8' });
    return {
      keyId: sha256Hex(publicDer).slice(0, DEFAULT_KEY_ID_LENGTH),
      publicKey: publicDer.toString('base64'),
      privateKey: privateDer.toString('base64'),
      createdAt: new Date().toISOString(),
      active: active === true,
    };
  }

  _writeKeyring(entries) {
    const clean = entries.map((entry) => ({
      keyId: entry.keyId,
      publicKey: entry.publicKey,
      privateKey: entry.privateKey,
      createdAt: entry.createdAt || '',
      active: entry.active === true,
    }));
    writeJsonAtomic(this.keyringFile, clean);
  }

  /**
   * Keep a legacy `proof-key.json` mirror of the active key so older tooling
   * and offline scripts that read that file still work. The keyring remains
   * authoritative for loading/verification.
   */
  _writeLegacyMirror(entry) {
    if (!entry) return;
    const record = {
      version: 1,
      algorithm: 'ed25519',
      publicKey: entry.publicKey,
      privateKey: entry.privateKey,
      keyId: entry.keyId,
      createdAt: entry.createdAt || '',
    };
    try {
      writeJsonAtomic(this.keyFile, record);
    } catch (error) {
      logger.warn('[proof] could not write legacy proof-key.json mirror', { error: errorText(error) });
    }
  }

  _loadEntriesLocked() {
    const read = this._readKeyringRecords();
    if (read) {
      if (read.changed) {
        this._writeKeyring(read.entries);
        this._writeLegacyMirror(read.entries.find((entry) => entry.active));
      }
      return read.entries;
    }
    const legacy = this._readLegacyRecord();
    if (legacy) {
      const entries = [{
        keyId: legacy.keyId,
        publicKey: legacy.publicKey,
        privateKey: legacy.privateKey,
        createdAt: typeof legacy.createdAt === 'string' ? legacy.createdAt : new Date().toISOString(),
        active: true,
      }];
      this._writeKeyring(entries);
      this._writeLegacyMirror(entries[0]);
      return entries;
    }
    const entry = this._createEntry(true);
    const entries = [entry];
    this._writeKeyring(entries);
    this._writeLegacyMirror(entry);
    return entries;
  }

  _applyEntries(entries, stamp) {
    const keysById = new Map();
    for (const entry of entries) keysById.set(entry.keyId, materializeRecord(entry));
    const active = entries.find((entry) => entry.active === true);
    this._entries = entries.map((entry) => ({
      keyId: entry.keyId,
      publicKey: entry.publicKey,
      privateKey: entry.privateKey,
      createdAt: entry.createdAt || '',
      active: entry.keyId === (active ? active.keyId : ''),
    }));
    this._keysById = keysById;
    this._activeKeyId = active ? active.keyId : null;
    this._stamp = stamp;
  }

  _maybeReload() {
    const stamp = this._stampOf(this.keyringFile);
    if (this._entries && stamp && stamp === this._stamp) return;
    const loaded = withFileLockSync(this.keyringFile, () => {
      const insideStamp = this._stampOf(this.keyringFile);
      if (this._entries && insideStamp && insideStamp === this._stamp) {
        return { entries: this._entries, stamp: insideStamp };
      }
      const entries = this._loadEntriesLocked();
      return { entries, stamp: this._stampOf(this.keyringFile) };
    }, { label: 'proof-keys' });
    this._applyEntries(loaded.entries, loaded.stamp);
  }

  _activeMaterialized() {
    this._maybeReload();
    const key = this._activeKeyId ? this._keysById?.get(this._activeKeyId) : null;
    if (!key) throw new Error('PROOF_KEY_UNAVAILABLE');
    return key;
  }

  /** Load the keyring (migrating/creating keys). Returns the active key. */
  loadOrCreate() {
    return this._activeMaterialized();
  }

  /**
   * Public, distributable key material only (never the private key).
   * Includes the active key at top level plus the full historical key list.
   */
  getPublicKeyInfo() {
    const active = this._activeMaterialized();
    const keys = this._entries.map((entry) => ({
      keyId: entry.keyId,
      publicKey: entry.publicKey,
      algorithm: 'ed25519',
      publicKeyFormat: 'spki-der-base64',
      createdAt: entry.createdAt || '',
      active: entry.keyId === this._activeKeyId,
    }));
    return {
      algorithm: 'ed25519',
      publicKey: active.publicKey,
      publicKeyFormat: 'spki-der-base64',
      keyId: active.keyId,
      keys,
    };
  }

  /** Map of keyId -> publicKey for every key in the keyring (for verification). */
  getPublicKeyMap() {
    this._maybeReload();
    const out = {};
    for (const entry of this._entries || []) out[entry.keyId] = entry.publicKey;
    return out;
  }

  /**
   * Generate a new active key and keep every previous key in the keyring so
   * proofs signed before the rotation still verify. Returns public key info.
   */
  rotateKey() {
    const loaded = withFileLockSync(this.keyringFile, () => {
      const read = this._readKeyringRecords();
      let entries;
      if (read) {
        entries = read.entries;
      } else {
        const legacy = this._readLegacyRecord();
        entries = legacy ? [{
          keyId: legacy.keyId,
          publicKey: legacy.publicKey,
          privateKey: legacy.privateKey,
          createdAt: typeof legacy.createdAt === 'string' ? legacy.createdAt : new Date().toISOString(),
          active: false,
        }] : [];
      }
      for (const entry of entries) entry.active = false;
      const fresh = this._createEntry(true);
      entries.push(fresh);
      this._writeKeyring(entries);
      this._writeLegacyMirror(fresh);
      return { entries, stamp: this._stampOf(this.keyringFile) };
    }, { label: 'proof-keys' });
    this._applyEntries(loaded.entries, loaded.stamp);
    return this.getPublicKeyInfo();
  }

  /** Sign a rootHash (64 hex chars) with Ed25519 using the active key. */
  signHash(rootHash) {
    const key = this.loadOrCreate();
    const value = String(rootHash || '');
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('INVALID_ROOT_HASH');
    const signature = crypto.sign(null, Buffer.from(value, 'utf8'), key.privateKeyObject);
    return {
      algorithm: 'ed25519',
      signature: signature.toString('base64'),
      signatureEncoding: 'base64',
      publicKey: key.publicKey,
      keyId: key.keyId,
    };
  }
}

/**
 * Verify a self-contained proof object.
 *
 * By default the proof's embedded publicKey is used (portable / CLI mode).
 * Pass `{ publicKey }` to pin a single trusted gateway key, or
 * `{ publicKeys }` (a keyId -> publicKey map from the gateway keyring) to
 * verify against the gateway's own key material: the proof's `keyId` selects
 * the trusted key and a proof signed by an unknown/attacker key is rejected
 * (even when the proof carries its own self-consistent publicKey).
 *
 * @returns {{valid:boolean, reason:string, rootHash?:string, receiptId?:string, keyId?:string}}
 */
export function verifyProof(proof, options = {}) {
  if (!isPlainObject(proof)) return { valid: false, reason: 'PROOF_INVALID' };
  if (proof.algorithm !== 'ed25519') return { valid: false, reason: 'UNSUPPORTED_ALGORITHM' };
  if (proof.version !== PROOF_VERSION) return { valid: false, reason: 'UNSUPPORTED_VERSION' };
  if (proof.payloadVersion !== PAYLOAD_VERSION) return { valid: false, reason: 'UNSUPPORTED_PAYLOAD_VERSION' };
  if (typeof proof.receiptId !== 'string' || !proof.receiptId) return { valid: false, reason: 'RECEIPT_ID_MISSING' };
  if (typeof proof.rootHash !== 'string' || !/^[0-9a-f]{64}$/.test(proof.rootHash)) {
    return { valid: false, reason: 'ROOT_HASH_INVALID' };
  }
  if (typeof proof.signature !== 'string' || !proof.signature) return { valid: false, reason: 'SIGNATURE_MISSING' };

  const chainResult = verifyChain(proof.chain);
  if (!chainResult.valid) {
    return {
      valid: false,
      reason: chainResult.reason || 'CHAIN_INVALID',
      ...(Number.isInteger(chainResult.index) ? { index: chainResult.index } : {}),
    };
  }
  if (chainResult.rootHash !== proof.rootHash) return { valid: false, reason: 'ROOT_HASH_MISMATCH' };

  const requestEntry = proof.chain[0];
  if (!requestEntry || requestEntry.kind !== 'request' || !isPlainObject(requestEntry.meta)) {
    return { valid: false, reason: 'MISSING_REQUEST_ENTRY' };
  }
  const requestMeta = requestEntry.meta;
  if (requestMeta.receiptId !== proof.receiptId) return { valid: false, reason: 'RECEIPT_ID_MISMATCH' };
  if (String(requestMeta.taskId || '') !== String(proof.taskId || '')) {
    return { valid: false, reason: 'TASK_ID_MISMATCH' };
  }
  if (String(requestMeta.traceId || '') !== String(proof.traceId || '')) {
    return { valid: false, reason: 'TRACE_ID_MISMATCH' };
  }

  if (typeof proof.publicKey !== 'string' || !proof.publicKey) return { valid: false, reason: 'PUBLIC_KEY_MISSING' };

  let pinnedKey = '';
  const keyring = options && options.publicKeys;
  if (keyring && typeof keyring === 'object' && !Array.isArray(keyring)) {
    const proofKeyId = typeof proof.keyId === 'string' ? proof.keyId : '';
    if (!proofKeyId) return { valid: false, reason: 'KEY_ID_MISSING' };
    if (!Object.prototype.hasOwnProperty.call(keyring, proofKeyId)
      || typeof keyring[proofKeyId] !== 'string' || !keyring[proofKeyId]) {
      return { valid: false, reason: 'UNKNOWN_KEY_ID' };
    }
    pinnedKey = keyring[proofKeyId];
  } else if (typeof options.publicKey === 'string' && options.publicKey) {
    pinnedKey = options.publicKey;
  }
  if (pinnedKey && pinnedKey !== proof.publicKey) {
    return { valid: false, reason: 'PUBLIC_KEY_MISMATCH' };
  }
  const keyMaterial = pinnedKey || proof.publicKey;
  let computedKeyId;
  try {
    const publicDer = Buffer.from(keyMaterial, 'base64');
    const publicKeyObject = crypto.createPublicKey({ key: publicDer, format: 'der', type: 'spki' });
    if (publicKeyObject.asymmetricKeyType !== 'ed25519') return { valid: false, reason: 'PUBLIC_KEY_INVALID' };
    computedKeyId = sha256Hex(publicDer).slice(0, DEFAULT_KEY_ID_LENGTH);
    if (proof.keyId !== undefined && proof.keyId !== computedKeyId) {
      return { valid: false, reason: 'KEY_ID_MISMATCH' };
    }
    if (proof.publicKeyFormat !== undefined && proof.publicKeyFormat !== 'spki-der-base64') {
      return { valid: false, reason: 'PUBLIC_KEY_FORMAT_UNSUPPORTED' };
    }
    let signatureBytes;
    try {
      signatureBytes = Buffer.from(proof.signature, 'base64');
    } catch {
      return { valid: false, reason: 'SIGNATURE_INVALID' };
    }
    if (!signatureBytes.length) return { valid: false, reason: 'SIGNATURE_INVALID' };
    const ok = crypto.verify(
      null,
      Buffer.from(proof.rootHash, 'utf8'),
      publicKeyObject,
      signatureBytes,
    );
    if (!ok) return { valid: false, reason: 'SIGNATURE_INVALID' };
  } catch {
    return { valid: false, reason: 'PUBLIC_KEY_INVALID' };
  }
  return {
    valid: true,
    reason: 'ok',
    rootHash: proof.rootHash,
    receiptId: proof.receiptId,
    keyId: computedKeyId,
  };
}

export { PAYLOAD_VERSION, PROOF_VERSION };
