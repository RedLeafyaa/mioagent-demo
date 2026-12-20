#!/usr/bin/env node
// v93 (P2-2): rotate the gateway proof signing key.
//
// Generates a new Ed25519 key, marks it active, and keeps every previous key
// in <MIRROR_DATA_DIR>/proof-keys.json so proofs signed before the rotation
// still verify through POST /api/mirror/proof/verify. The legacy
// proof-key.json mirror is updated to the new active key.
//
// Usage:
//   node scripts/rotate-proof-key.mjs [--data-dir <dir>] [--json]
//   MIRROR_DATA_DIR=/path/to/.data node scripts/rotate-proof-key.mjs
//
// The output never contains private key material.
import path from 'node:path';
import { ProofSigner, resolveProofDataDir } from '../mirror-gateway/proof/sign.js';

function parseArgs(argv) {
  let dataDir = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      dataDir = argv[i + 1] || '';
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: node scripts/rotate-proof-key.mjs [--data-dir <dir>] [--json]\n');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { dataDir, json };
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(2);
}

const dataDir = resolveProofDataDir(args.dataDir || null);
const signer = new ProofSigner({ dataDir });
let info;
try {
  info = signer.rotateKey();
} catch (error) {
  process.stderr.write(`rotate-proof-key failed: ${error?.message || String(error)}\n`);
  process.exit(1);
}

const result = {
  ok: true,
  dataDir,
  keyring: path.join(dataDir, 'proof-keys.json'),
  activeKeyId: info.keyId,
  activePublicKey: info.publicKey,
  keyCount: Array.isArray(info.keys) ? info.keys.length : 0,
  keys: (info.keys || []).map((key) => ({
    keyId: key.keyId,
    publicKey: key.publicKey,
    createdAt: key.createdAt,
    active: key.active === true,
  })),
};

if (args.json) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  process.stdout.write(`proof key rotated\n`);
  process.stdout.write(`  data dir : ${dataDir}\n`);
  process.stdout.write(`  active   : ${result.activeKeyId}\n`);
  process.stdout.write(`  keyring  : ${result.keyring}\n`);
  process.stdout.write(`  keys     : ${result.keyCount} (old keys retained for verification)\n`);
}
