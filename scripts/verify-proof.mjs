#!/usr/bin/env node
// v84-proof: standalone verifier for verifiable execution receipts.
//
// Zero dependencies. Does NOT contact the gateway, does NOT need the server's
// private key. Recomputes the canonical hash chain from the proof's own
// payload and verifies the Ed25519 signature with the embedded public key
// (or a pinned key supplied with --public-key / --public-key-file).
//
// Usage:
//   node scripts/verify-proof.mjs <proof.json> [--public-key <spki-der-base64>]
//                                [--public-key-file <file>] [--key-id <id>]
//                                [--json] [--quiet]
//
// Input may be: a raw proof object, { proof: {...} }, the gateway's GET
// /api/mirror/receipts/:id/proof response ({ok:true, ...proof}), or the
// on-disk wrapper { version, ownerKey, proof }. Pass '-' to read stdin.
//
// Exit codes: 0 = PASS, 1 = FAIL (invalid/tampered/unsupported), 2 = usage.
import fs from 'node:fs';
import crypto from 'node:crypto';

const PROOF_VERSION = 1;
const PAYLOAD_VERSION = 1;
const GENESIS_HASH = '0'.repeat(64);
const MAX_CHAIN_ENTRIES = 500;
const CHAIN_KINDS = new Set(['request', 'step', 'approval', 'sources', 'answer', 'usage', 'grader']);

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (type === 'object') {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`unsupported type ${type}`);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function computeEntryHash(prevHash, seq, kind, meta) {
  return sha256Hex(`${prevHash}${canonicalJson({ seq, kind, meta })}`);
}

function verifyChain(chain) {
  if (!Array.isArray(chain) || chain.length === 0) return { valid: false, reason: 'CHAIN_EMPTY' };
  if (chain.length > MAX_CHAIN_ENTRIES) return { valid: false, reason: 'CHAIN_TOO_LONG' };
  let prevHash = GENESIS_HASH;
  for (let seq = 0; seq < chain.length; seq += 1) {
    const entry = chain[seq];
    if (!isPlainObject(entry)) return { valid: false, reason: 'ENTRY_INVALID', index: seq };
    if (entry.seq !== seq) return { valid: false, reason: 'SEQ_MISMATCH', index: seq };
    if (typeof entry.kind !== 'string' || !CHAIN_KINDS.has(entry.kind)) {
      return { valid: false, reason: 'KIND_INVALID', index: seq };
    }
    if (entry.prevHash !== prevHash) return { valid: false, reason: 'PREV_HASH_MISMATCH', index: seq };
    if (!isPlainObject(entry.meta)) return { valid: false, reason: 'META_INVALID', index: seq };
    if (typeof entry.hash !== 'string' || !/^[0-9a-f]{64}$/.test(entry.hash)) {
      return { valid: false, reason: 'ENTRY_HASH_INVALID', index: seq };
    }
    let expected;
    try {
      expected = computeEntryHash(prevHash, seq, entry.kind, entry.meta);
    } catch {
      return { valid: false, reason: 'UNHASHABLE_META', index: seq };
    }
    if (entry.hash !== expected) return { valid: false, reason: 'ENTRY_HASH_MISMATCH', index: seq };
    prevHash = expected;
  }
  return { valid: true, rootHash: prevHash, reason: 'ok' };
}

/**
 * @param {object} proof
 * @param {{publicKey?:string|null, keyId?:string|null}} [options]
 */
function verifyProof(proof, options = {}) {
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
      reason: chainResult.reason,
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
  const pinnedKey = typeof options.publicKey === 'string' && options.publicKey ? options.publicKey : '';
  if (pinnedKey && pinnedKey !== proof.publicKey) return { valid: false, reason: 'PUBLIC_KEY_MISMATCH' };
  const publicKeyBase64 = pinnedKey || proof.publicKey;

  let computedKeyId;
  try {
    const publicDer = Buffer.from(publicKeyBase64, 'base64');
    const publicKeyObject = crypto.createPublicKey({ key: publicDer, format: 'der', type: 'spki' });
    if (publicKeyObject.asymmetricKeyType !== 'ed25519') return { valid: false, reason: 'PUBLIC_KEY_INVALID' };
    computedKeyId = sha256Hex(publicDer).slice(0, 16);
    if (proof.keyId !== undefined && proof.keyId !== computedKeyId) {
      return { valid: false, reason: 'KEY_ID_MISMATCH' };
    }
    if (typeof options.keyId === 'string' && options.keyId && options.keyId !== computedKeyId) {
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

function usage() {
  return [
    'Usage: node scripts/verify-proof.mjs <proof.json> [options]',
    '',
    'Verifies a verifiable execution receipt offline (no gateway, no private key).',
    'Recomputes every chain hash + rootHash and verifies the Ed25519 signature.',
    '',
    'Options:',
    '  --public-key <base64>       Pin the expected SPKI DER base64 public key',
    '  --public-key-file <file>    Read the pinned public key (base64) from a file',
    '  --key-id <id>               Require the 16-hex-char key fingerprint',
    '  --json                      Print the machine-readable result',
    '  --quiet                     Print only PASS/FAIL',
    '  -h, --help                  Show this help',
    '',
    'Exit codes: 0 PASS, 1 FAIL, 2 usage.',
  ].join('\n');
}

function parseArgs(argv) {
  const options = { file: '', publicKey: '', keyId: '', json: false, quiet: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') { options.help = true; continue; }
    if (arg === '--json') { options.json = true; continue; }
    if (arg === '--quiet') { options.quiet = true; continue; }
    if (arg === '--public-key') {
      const value = argv[i + 1];
      if (!value) throw new Error('--public-key requires a value');
      options.publicKey = value;
      i += 1;
      continue;
    }
    if (arg === '--public-key-file') {
      const value = argv[i + 1];
      if (!value) throw new Error('--public-key-file requires a value');
      options.publicKey = fs.readFileSync(value, 'utf8').trim();
      i += 1;
      continue;
    }
    if (arg === '--key-id') {
      const value = argv[i + 1];
      if (!value) throw new Error('--key-id requires a value');
      options.keyId = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw new Error(`unknown option: ${arg}`);
    if (options.file) throw new Error('only one proof file may be given');
    options.file = arg;
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`verify-proof: ${error.message}`);
    console.error(usage());
    process.exit(2);
  }
  if (options.help) {
    console.log(usage());
    process.exit(0);
  }
  if (!options.file) {
    console.error('verify-proof: missing proof file');
    console.error(usage());
    process.exit(2);
  }

  let raw;
  try {
    raw = options.file === '-'
      ? fs.readFileSync(0, 'utf8')
      : fs.readFileSync(options.file, 'utf8');
  } catch (error) {
    console.error(`verify-proof: cannot read ${options.file}: ${error.message}`);
    process.exit(2);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const result = { valid: false, reason: 'INVALID_JSON', detail: error.message };
    if (options.json) console.log(JSON.stringify(result));
    else console.log(`FAIL\nreason: ${result.reason}`);
    process.exit(1);
  }
  let proof = parsed;
  if (isPlainObject(parsed) && isPlainObject(parsed.proof)) proof = parsed.proof;
  const result = verifyProof(proof, { publicKey: options.publicKey || null, keyId: options.keyId || null });
  if (options.json) {
    console.log(JSON.stringify(result));
  } else if (result.valid) {
    if (options.quiet) {
      console.log('PASS');
    } else {
      console.log('PASS');
      console.log(`receiptId: ${result.receiptId}`);
      console.log(`rootHash:  ${result.rootHash}`);
      console.log(`keyId:     ${result.keyId}`);
      console.log('chain:     all entries recomputed, rootHash matches, Ed25519 signature valid');
    }
  } else {
    if (options.quiet) {
      console.log('FAIL');
    } else {
      console.log('FAIL');
      console.log(`reason: ${result.reason}${Number.isInteger(result.index) ? ` (chain index ${result.index})` : ''}`);
    }
  }
  process.exit(result.valid ? 0 : 1);
}

main();
