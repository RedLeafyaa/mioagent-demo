// v84-proof: durable, owner-scoped storage for signed execution proofs.
//
// Layout (mirrors receipt/store.js):
//   <MIRROR_DATA_DIR>/proof-keys.json       Ed25519 keyring, mode 0600 (v93)
//   <MIRROR_DATA_DIR>/proof-key.json        legacy/mirror of the active key
//   <MIRROR_DATA_DIR>/proofs/<receiptId>.json  one self-contained proof
//
// A proof file is wrapped as { version, ownerKey, updatedAt, proof }; the
// ownerKey is never returned by the API. Retention follows the receipt store:
// the gateway deletes a proof whenever its receipt is removed or trimmed.
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';
import { logger } from '../logger.js';
import {
  PAYLOAD_VERSION,
  PROOF_VERSION,
  buildReceiptChain,
} from './chain.js';
import {
  ProofSigner,
  resolveProofDataDir,
  verifyProof,
} from './sign.js';

const SAFE_RECEIPT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const WRAPPER_VERSION = 1;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownerKey(ctx) {
  const tenantId = ctx && ctx.tenantId ? ctx.tenantId : 'default';
  const userId = ctx && ctx.userId ? ctx.userId : 'default';
  return `${tenantId}\u0000${userId}`;
}

function cloneProof(proof) {
  try { return structuredClone(proof); } catch { return JSON.parse(JSON.stringify(proof)); }
}

function receiptTraceId(receipt) {
  const value = receipt.traceId || receipt.receiptTraceId || '';
  return typeof value === 'string' ? value : '';
}

export class ProofStore {
  constructor({ dataDir = null, signer = null } = {}) {
    this.dataDir = resolveProofDataDir(dataDir);
    this.proofDir = path.join(this.dataDir, 'proofs');
    this.signer = signer || new ProofSigner({ dataDir: this.dataDir });
  }

  /** Public key material for distribution / pinning (never the private key). */
  getPublicKeyInfo() {
    return this.signer.getPublicKeyInfo();
  }

  getPublicKey() {
    return this.signer.getPublicKeyInfo().publicKey;
  }

  /** Map of keyId -> publicKey for every key in the gateway keyring. */
  getPublicKeyMap() {
    return this.signer.getPublicKeyMap();
  }

  _fileFor(receiptId) {
    if (typeof receiptId !== 'string' || !SAFE_RECEIPT_ID.test(receiptId)) return null;
    return path.join(this.proofDir, `${receiptId}.json`);
  }

  /** Deterministic rootHash for a receipt (unsigned; used for staleness checks). */
  expectedRoot(receipt) {
    return buildReceiptChain(receipt).rootHash;
  }

  /**
   * Build, sign, self-verify and persist a proof for one receipt.
   * The caller owns the receipt (ctx is only used for scoping). Returns a
   * cloned proof object; throws when the receipt id is invalid, another owner
   * already owns a proof file with the same id, or signing is unavailable.
   */
  issue(ctx, receipt) {
    if (!isPlainObject(receipt)) throw new Error('INVALID_RECEIPT');
    const receiptId = typeof receipt.id === 'string' ? receipt.id : '';
    const file = this._fileFor(receiptId);
    if (!file) throw new Error('INVALID_RECEIPT_ID');
    const built = buildReceiptChain(receipt);
    const signed = this.signer.signHash(built.rootHash);
    const proof = {
      version: PROOF_VERSION,
      payloadVersion: PAYLOAD_VERSION,
      receiptId,
      traceId: receiptTraceId(receipt),
      taskId: typeof receipt.taskId === 'string' ? receipt.taskId : '',
      algorithm: 'ed25519',
      publicKey: signed.publicKey,
      publicKeyFormat: 'spki-der-base64',
      keyId: signed.keyId,
      rootHash: built.rootHash,
      signature: signed.signature,
      signatureEncoding: 'base64',
      chain: built.chain,
      createdAt: new Date().toISOString(),
    };
    const selfCheck = verifyProof(proof, { publicKey: signed.publicKey });
    if (!selfCheck.valid) throw new Error(`PROOF_SELF_VERIFY_FAILED: ${selfCheck.reason}`);
    const wrapper = {
      version: WRAPPER_VERSION,
      ownerKey: ownerKey(ctx),
      updatedAt: new Date().toISOString(),
      proof,
    };
    withFileLockSync(file, () => {
      const existing = readJsonFile(file, { label: 'proof', fallback: null });
      if (isPlainObject(existing) && typeof existing.ownerKey === 'string'
        && existing.ownerKey !== ownerKey(ctx)) {
        throw new Error('PROOF_OWNER_CONFLICT');
      }
      writeJsonFile(file, wrapper, { label: 'proof' });
    }, { label: 'proof' });
    return cloneProof(proof);
  }

  /** Owner-scoped read; returns null for missing, corrupt or foreign proofs. */
  get(ctx, receiptId) {
    const file = this._fileFor(receiptId);
    if (!file) return null;
    const wrapper = readJsonFile(file, { label: 'proof', fallback: null });
    if (!isPlainObject(wrapper) || !isPlainObject(wrapper.proof)) return null;
    if (wrapper.ownerKey !== ownerKey(ctx)) return null;
    if (wrapper.proof.receiptId !== receiptId) return null;
    return cloneProof(wrapper.proof);
  }

  /** Delete one proof for its owner. Returns true when a file was removed. */
  remove(ctx, receiptId) {
    const file = this._fileFor(receiptId);
    if (!file) return false;
    let removed = false;
    try {
      withFileLockSync(file, () => {
        const wrapper = readJsonFile(file, { label: 'proof', fallback: null });
        if (!isPlainObject(wrapper) || wrapper.ownerKey !== ownerKey(ctx)) return;
        try {
          fs.unlinkSync(file);
          removed = true;
        } catch { /* already gone */ }
      }, { label: 'proof' });
    } catch (error) {
      logger.warn('[proof] remove failed', { receiptId, error: error?.message || String(error) });
    }
    return removed;
  }

  /** Account-deletion helper: drop every proof owned by ctx. Returns count. */
  removeByOwner(ctx) {
    let entries = [];
    try {
      entries = fs.readdirSync(this.proofDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    const target = ownerKey(ctx);
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) continue;
      const receiptId = entry.name.slice(0, -'.json'.length);
      const file = this._fileFor(receiptId);
      if (!file) continue;
      try {
        const wrapper = readJsonFile(file, { label: 'proof', fallback: null });
        if (!isPlainObject(wrapper) || wrapper.ownerKey !== target) continue;
        withFileLockSync(file, () => {
          const fresh = readJsonFile(file, { label: 'proof', fallback: null });
          if (!isPlainObject(fresh) || fresh.ownerKey !== target) return;
          try {
            fs.unlinkSync(file);
            removed += 1;
          } catch { /* already gone */ }
        }, { label: 'proof' });
      } catch { /* best effort per file */ }
    }
    return removed;
  }

  /**
   * Verify a proof. By default the gateway keyring is authoritative: the
   * proof's keyId selects a gateway public key, so old proofs signed by a
   * rotated (still-retained) key verify while unknown/attacker keyIds are
   * rejected (the embedded publicKey is never trusted for this check). Pass
   * `{ useProofKey: true }` for portable verification against the embedded key.
   */
  verify(proof, { useProofKey = false } = {}) {
    if (useProofKey) return verifyProof(proof);
    return verifyProof(proof, { publicKeys: this.signer.getPublicKeyMap() });
  }
}

export { ownerKey as proofOwnerKey };
