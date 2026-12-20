// v84-proof: Ed25519 signing + verification for verifiable receipts.
//
// Key management:
//   - one gateway-local keypair at <MIRROR_DATA_DIR>/proof-key.json (0600)
//   - generated lazily on first use, then loaded and cached
//   - the private key NEVER leaves this module; publicKey is SPKI DER base64
//   - a damaged key file is backed up as proof-key.json.corrupt-<ts> and a new
//     keypair is generated (old proofs remain self-verifiable via their
//     embedded publicKey, but the gateway's pinned verify will reject them)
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

function validRecordShape(record) {
  return isPlainObject(record)
    && record.version === 1
    && record.algorithm === 'ed25519'
    && typeof record.publicKey === 'string' && record.publicKey.length > 0
    && typeof record.privateKey === 'string' && record.privateKey.length > 0
    && typeof record.keyId === 'string' && record.keyId.length > 0;
}

function writeKeyFileAtomic(file, record) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const data = `${JSON.stringify(record, null, 2)}\n`;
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

/**
 * Gateway-local Ed25519 signer. The private key is read once and cached in
 * memory; callers can only obtain signatures or the public key.
 */
export class ProofSigner {
  constructor({ dataDir = null } = {}) {
    this.dataDir = resolveProofDataDir(dataDir);
    this.keyFile = path.join(this.dataDir, KEY_FILE_NAME);
    this._key = null;
  }

  _backupCorrupt() {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let backup = `${this.keyFile}.corrupt-${stamp}`;
      for (let i = 1; fs.existsSync(backup); i += 1) backup = `${this.keyFile}.corrupt-${stamp}-${i}`;
      fs.copyFileSync(this.keyFile, backup, fs.constants.COPYFILE_EXCL);
      try { fs.chmodSync(backup, 0o600); } catch { /* best effort */ }
      logger.warn('[proof] proof-key.json was invalid; backed up and regenerated', {
        backup: path.basename(backup),
      });
    } catch (error) {
      logger.warn('[proof] could not back up invalid proof key', { error: error?.message || String(error) });
    }
  }

  _readExisting() {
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
      this._backupCorrupt();
      return null;
    }
  }

  _createRecord() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicDer = publicKey.export({ format: 'der', type: 'spki' });
    const privateDer = privateKey.export({ format: 'der', type: 'pkcs8' });
    return {
      version: 1,
      algorithm: 'ed25519',
      publicKey: publicDer.toString('base64'),
      privateKey: privateDer.toString('base64'),
      keyId: sha256Hex(publicDer).slice(0, DEFAULT_KEY_ID_LENGTH),
      createdAt: new Date().toISOString(),
    };
  }

  /** Load the existing keypair or generate one (under a cross-process lock). */
  loadOrCreate() {
    if (this._key) return this._key;
    const key = withFileLockSync(this.keyFile, () => {
      let record = this._readExisting();
      if (!record) {
        record = this._createRecord();
        writeKeyFileAtomic(this.keyFile, record);
      }
      return materializeRecord(record);
    }, { label: 'proof-key' });
    this._key = key;
    return key;
  }

  /** Public, distributable key material only (never the private key). */
  getPublicKeyInfo() {
    const key = this.loadOrCreate();
    return {
      algorithm: 'ed25519',
      publicKey: key.publicKey,
      publicKeyFormat: 'spki-der-base64',
      keyId: key.keyId,
    };
  }

  /** Sign a rootHash (64 hex chars) with Ed25519. */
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
 * Pass `{ publicKey }` to pin a trusted gateway key: proofs signed by any
 * other key are rejected even if their chain and signature are internally
 * consistent. The gateway's POST /proof/verify always pins its own key.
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
  if (typeof options.publicKey === 'string' && options.publicKey && options.publicKey !== proof.publicKey) {
    return { valid: false, reason: 'PUBLIC_KEY_MISMATCH' };
  }
  let computedKeyId;
  try {
    const publicDer = Buffer.from(proof.publicKey, 'base64');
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
