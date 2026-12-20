#!/usr/bin/env node
// v93-backend-p2-test.mjs — offline regression for CODE-REVIEW-v91 P2 fixes:
//   - P2-2 proof keyring rotation (legacy migration, old proof still verifies,
//          new signatures use the active key, unknown keyId rejected, HTTP
//          verify uses gateway keyring, GET proof re-signs invalid proofs)
//   - P2-3 observability in-memory index: writes/prunes do not scan all traces
//   - P2-9 observability redaction of secrets/prompt fragments + load sanitize
//   - P2-8 MCP error envelope >8000 chars stays valid JSON
//   - browser_session_open initial navigation_timeout is ok:true (timedOut+hint),
//     navigation_failed remains ok:false, v55 semantics preserved
//   - P2-5 model proxy per-run request quota + request size/timeout limits
//   - P2-6 PDF extraction async spawn (non-blocking, timeout, output cap)
//   - P2-7 MCP token TTL decoupled from the pausable task hard timeout
//
// Zero third-party deps. Uses only temp dirs / dynamic ports; never touches
// the live :8790 gateway or real user data. Run: node tests/v93-backend-p2-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import readline from 'node:readline';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, '..');
const MCP_SERVER = path.join(REPO, 'dsh-standalone/mcp-browser/server.js');
const importRepo = (relativePath) => import(pathToFileURL(path.join(REPO, relativePath)).href);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v93-bp2-'));
// config.js snapshots env at import time; set isolated paths before imports.
process.env.MIRROR_DATA_DIR = path.join(tmpRoot, 'data');
process.env.MIRROR_WORKSPACES_ROOT = path.join(tmpRoot, 'workspaces');
process.env.MIRROR_DSH_HOME = path.join(tmpRoot, 'dsh-home');
fs.mkdirSync(process.env.MIRROR_DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.MIRROR_WORKSPACES_ROOT, { recursive: true });
fs.mkdirSync(process.env.MIRROR_DSH_HOME, { recursive: true });

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL ${name}`);
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function withEnv(vars, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const { ProofSigner, verifyProof } = await importRepo('mirror-gateway/proof/sign.js');
const { ProofStore } = await importRepo('mirror-gateway/proof/store.js');
const { ReceiptStore } = await importRepo('mirror-gateway/receipt/store.js');
const { ObservabilityStore } = await importRepo('mirror-gateway/observability/store.js');
const { extractPdfText } = await importRepo('mirror-gateway/uploads/pdf-text.js');
const { UploadStore } = await importRepo('mirror-gateway/uploads/store.js');
const {
  startModelProxy,
  mcpTokenTtlMs,
  issueMcpToken,
  verifyMcpToken,
} = await importRepo('mirror-gateway/agent-core/agent-runner.js');

const alice = { tenantId: 't1', userId: 'alice' };
const aliceCtx = { tenantId: 't1', userId: 'alice', conversationId: 'c1' };
const sampleReceipt = (id = 'r-v93-proof-1') => ({
  id,
  taskId: 'task-v93-1',
  conversationId: 'conv-v93-1',
  traceId: 'tr-v93-1',
  prompt: 'v93 proof prompt',
  status: 'done',
  steps: [{ tool: 'browser_navigate', status: 'ok', detail: 'https://example.com' }],
  approvals: [],
  sources: [{ url: 'https://example.com', title: 'Example' }],
  finalText: 'v93 answer',
  createdAt: '2026-12-20T00:00:00.000Z',
});

// ===========================================================================
// P2-2: proof keyring / rotation
// ===========================================================================
await check('P2-2: legacy proof-key.json migrates into proof-keys.json keyring', () => {
  const dir = path.join(tmpRoot, 'proof-legacy');
  fs.mkdirSync(dir, { recursive: true });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicDer = publicKey.export({ format: 'der', type: 'spki' });
  const privateDer = privateKey.export({ format: 'der', type: 'pkcs8' });
  const keyId = crypto.createHash('sha256').update(publicDer).digest('hex').slice(0, 16);
  const legacy = {
    version: 1,
    algorithm: 'ed25519',
    publicKey: publicDer.toString('base64'),
    privateKey: privateDer.toString('base64'),
    keyId,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  fs.writeFileSync(path.join(dir, 'proof-key.json'), JSON.stringify(legacy), { mode: 0o600 });
  const signer = new ProofSigner({ dataDir: dir });
  const info = signer.getPublicKeyInfo();
  assert.equal(info.keyId, keyId);
  assert.equal(info.publicKey, legacy.publicKey);
  const keyringFile = path.join(dir, 'proof-keys.json');
  assert.ok(fs.existsSync(keyringFile), 'keyring file created');
  const keyring = JSON.parse(fs.readFileSync(keyringFile, 'utf8'));
  assert.ok(Array.isArray(keyring) && keyring.length === 1);
  assert.equal(keyring[0].keyId, keyId);
  assert.equal(keyring[0].active, true);
  assert.equal(fs.statSync(keyringFile).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(info).includes('privateKey'));
  const signed = signer.signHash('a'.repeat(64));
  assert.equal(signed.keyId, keyId);
});

await check('P2-2: rotation keeps old proofs verifiable and signs new proofs with the new key', () => {
  const dir = path.join(tmpRoot, 'proof-rotate');
  const store = new ProofStore({ dataDir: dir });
  const receipt = sampleReceipt();
  const oldProof = store.issue(alice, receipt);
  const keyA = oldProof.keyId;
  const infoA = store.getPublicKeyInfo();
  assert.equal(infoA.keys.length, 1);
  assert.equal(infoA.keys[0].active, true);
  assert.equal(store.verify(oldProof).valid, true);

  const rotated = store.signer.rotateKey();
  assert.notEqual(rotated.keyId, keyA);
  assert.equal(rotated.keys.length, 2);
  assert.equal(rotated.keys.filter((key) => key.active).length, 1);
  assert.ok(rotated.keys.some((key) => key.keyId === keyA && !key.active));
  assert.ok(rotated.keys.some((key) => key.keyId === rotated.keyId && key.active));
  assert.ok(!JSON.stringify(rotated).includes('privateKey'));

  // Old proof still verifies through the gateway keyring.
  const oldVerify = store.verify(oldProof);
  assert.equal(oldVerify.valid, true, `old proof verify failed: ${oldVerify.reason}`);
  // Keyring map path rejects proofs whose keyId is not in the gateway keyring,
  // even when their embedded publicKey/signature are self-consistent.
  const attackerDir = path.join(tmpRoot, 'proof-attacker');
  const attackerStore = new ProofStore({ dataDir: attackerDir });
  const attackerProof = attackerStore.issue(alice, receipt);
  assert.equal(verifyProof(attackerProof).valid, true);
  const unknown = store.verify(attackerProof);
  assert.equal(unknown.valid, false);
  assert.equal(unknown.reason, 'UNKNOWN_KEY_ID');
  const forged = { ...attackerProof, keyId: keyA };
  const forgedResult = verifyProof(forged, { publicKeys: store.getPublicKeyMap() });
  assert.equal(forgedResult.valid, false);
  assert.equal(forgedResult.reason, 'PUBLIC_KEY_MISMATCH');
  const missingKid = { ...oldProof };
  delete missingKid.keyId;
  assert.equal(verifyProof(missingKid, { publicKeys: store.getPublicKeyMap() }).reason, 'KEY_ID_MISSING');

  // New signatures use the new active key.
  const newProof = store.issue(alice, receipt);
  assert.equal(newProof.keyId, rotated.keyId);
  assert.equal(newProof.publicKey, rotated.publicKey);
  assert.notEqual(newProof.publicKey, oldProof.publicKey);
  assert.equal(store.verify(newProof).valid, true);

  // Rotate again through the CLI script: active changes, old keys retained,
  // no private material printed.
  const run = spawnSync(process.execPath, [
    path.join(REPO, 'scripts/rotate-proof-key.mjs'),
    '--data-dir', dir,
    '--json',
  ], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.ok(!run.stdout.includes('privateKey'));
  const cli = JSON.parse(run.stdout);
  assert.notEqual(cli.activeKeyId, rotated.keyId);
  assert.equal(cli.keyCount, 3);
  assert.ok(cli.keys.some((key) => key.keyId === keyA && !key.active));
  assert.ok(cli.keys.some((key) => key.keyId === rotated.keyId && !key.active));
  // The store reloads the externally rotated keyring on next verify.
  assert.equal(store.verify(oldProof).valid, true);
  assert.equal(store.verify(newProof).valid, true);
  const keyring = JSON.parse(fs.readFileSync(path.join(dir, 'proof-keys.json'), 'utf8'));
  assert.equal(keyring.length, 3);
  assert.equal(keyring.filter((entry) => entry.active).length, 1);
  assert.equal(keyring.find((entry) => entry.active).keyId, cli.activeKeyId);
  assert.equal(fs.statSync(path.join(dir, 'proof-keys.json')).mode & 0o777, 0o600);
  const mirror = JSON.parse(fs.readFileSync(path.join(dir, 'proof-key.json'), 'utf8'));
  assert.equal(mirror.publicKey, cli.activePublicKey);
});

await check('P2-2: HTTP proof endpoints use the keyring (old proof verifies, unknown keyId rejected, invalid proof re-signed)', async () => {
  const dir = process.env.MIRROR_DATA_DIR;
  const apiProofStore = new ProofStore({ dataDir: dir });
  const apiReceiptStore = new ReceiptStore({ proof: apiProofStore });
  const added = apiReceiptStore.add(alice, {
    taskId: 'api-task-v93',
    conversationId: 'api-conv-v93',
    prompt: 'api proof prompt',
    status: 'done',
    steps: [{ tool: 'browser_navigate', status: 'ok', detail: 'https://example.com' }],
    approvals: [],
    sources: [{ url: 'https://example.com', title: 'Example' }],
    finalText: 'api answer',
  });
  assert.equal(added.ok, true);
  const receiptId = added.item.id;
  const initialProof = apiProofStore.get(alice, receiptId);
  assert.ok(initialProof && initialProof.keyId);

  const port = await freePort();
  if (port === 8790) throw new Error('refusing to use the live :8790 port');
  const fakeDsh = path.join(tmpRoot, 'fake-dsh-proof.sh');
  fs.writeFileSync(
    fakeDsh,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "dsh 0.0.0-fake"; exit 0; fi\n'
    + 'echo \'{"type":"final","reason":{"kind":"completed"},"text":"FAKE_OK"}\'\n',
    { mode: 0o755 },
  );
  const logFile = path.join(tmpRoot, 'proof-gateway.log');
  const logFd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [path.join(REPO, 'mirror-gateway/server.js')], {
    cwd: path.join(REPO, 'mirror-gateway'),
    env: {
      ...process.env,
      MIRROR_PORT: String(port),
      MIRROR_HOST: '127.0.0.1',
      MIRROR_DATA_DIR: dir,
      MIRROR_WORKSPACES_ROOT: process.env.MIRROR_WORKSPACES_ROOT,
      MIRROR_DSH_HOME: process.env.MIRROR_DSH_HOME,
      MIRROR_DSH_BIN: fakeDsh,
      MIRROR_AUTO_GRADE: '0',
      MIRROR_TRACE_INDEX: '0',
      MIRROR_SERVE_WEB: '0',
      MIRROR_MCP_SOCKET: path.join(tmpRoot, 'proof-mcp.sock'),
      MIRROR_WEB_ROOT: path.join(REPO, 'web'),
    },
    stdio: ['ignore', logFd, logFd],
  });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, urlPath, body, user = 'alice', tenant = 't1') => {
    const headers = { 'x-user-id': user, 'x-tenant-id': tenant };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${urlPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 300) }; }
    return { status: response.status, json, text };
  };
  try {
    let up = false;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (exited) break;
      try {
        const res = await fetch(`${base}/api/cases`);
        if (res.status === 200) { up = true; break; }
      } catch { /* booting */ }
      await sleep(150);
    }
    if (!up) {
      const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-1500) : '';
      throw new Error(`isolated gateway did not boot: ${log}`);
    }

    let res = await api('GET', `/api/mirror/receipts/${receiptId}/proof`);
    assert.equal(res.status, 200, res.text.slice(0, 200));
    assert.equal(res.json.keyId, initialProof.keyId);
    assert.ok(!res.text.includes('privateKey'));
    res = await api('POST', '/api/mirror/proof/verify', { proof: res.json });
    assert.equal(res.status, 200);
    assert.equal(res.json.valid, true);

    res = await api('GET', '/api/mirror/proof/public-key');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json.keys) && res.json.keys.length === 1);
    assert.equal(res.json.keys[0].keyId, initialProof.keyId);
    assert.ok(!res.text.includes('privateKey'));

    // Rotate externally while the gateway is running.
    const rot = spawnSync(process.execPath, [
      path.join(REPO, 'scripts/rotate-proof-key.mjs'),
      '--data-dir', dir,
      '--json',
    ], { encoding: 'utf8' });
    assert.equal(rot.status, 0, rot.stderr || rot.stdout);
    assert.ok(!rot.stdout.includes('privateKey'));
    const rotJson = JSON.parse(rot.stdout);
    assert.notEqual(rotJson.activeKeyId, initialProof.keyId);

    res = await api('GET', '/api/mirror/proof/public-key');
    assert.equal(res.json.keyId, rotJson.activeKeyId);
    assert.equal(res.json.keys.length, 2);
    assert.ok(res.json.keys.some((key) => key.keyId === initialProof.keyId && !key.active));

    // Old proof still verifies via HTTP against the retained historical key.
    res = await api('POST', '/api/mirror/proof/verify', { proof: initialProof });
    assert.equal(res.json.valid, true, `old proof HTTP verify failed: ${res.json.reason}`);

    // A newly issued proof is signed with the new active key.
    const newProof = apiProofStore.issue(alice, added.item);
    assert.equal(newProof.keyId, rotJson.activeKeyId);
    res = await api('POST', '/api/mirror/proof/verify', { proof: newProof });
    assert.equal(res.json.valid, true);

    // Unknown keyId is rejected even though the proof is self-consistent.
    const attackerStore = new ProofStore({ dataDir: path.join(tmpRoot, 'proof-attacker-http') });
    const attackerProof = attackerStore.issue(alice, added.item);
    res = await api('POST', '/api/mirror/proof/verify', { proof: attackerProof });
    assert.equal(res.status, 200);
    assert.equal(res.json.valid, false);
    assert.equal(res.json.reason, 'UNKNOWN_KEY_ID');

    // GET proof re-signs an invalid/unknown-key proof so verification works.
    const proofFile = path.join(dir, 'proofs', `${receiptId}.json`);
    const wrapper = JSON.parse(fs.readFileSync(proofFile, 'utf8'));
    wrapper.proof = attackerProof;
    fs.writeFileSync(proofFile, JSON.stringify(wrapper, null, 2));
    res = await api('GET', `/api/mirror/receipts/${receiptId}/proof`);
    assert.equal(res.status, 200);
    assert.equal(res.json.keyId, rotJson.activeKeyId);
    assert.equal(res.json.publicKey, rotJson.activePublicKey);
    res = await api('POST', '/api/mirror/proof/verify', { proof: res.json });
    assert.equal(res.json.valid, true);
  } finally {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    const stopBy = Date.now() + 4000;
    while (!exited && Date.now() < stopBy) await sleep(50);
    if (!exited) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    try { fs.closeSync(logFd); } catch { /* ignore */ }
  }
});

// ===========================================================================
// P2-3 / P2-9: observability index + redaction
// ===========================================================================
await check('P2-3: persist/prune uses the in-memory index (no readdir/read of all traces) and still enforces caps', async () => {
  const dir = path.join(tmpRoot, 'obs-index');
  let clock = 1_700_000_000_000;
  const seed = new ObservabilityStore({ dataDir: dir, maxTasksPerOwner: 1000, maxTotalFiles: 1000, now: () => clock });
  const finishSeed = (taskId, userId) => {
    seed.startTask({ taskId, tenantId: 't1', userId, conversationId: 'c1', startedAt: clock });
    clock += 1000;
    seed.finishTask(taskId, { status: 'done', ok: true, endedAt: clock });
  };
  for (let i = 0; i < 24; i += 1) finishSeed(`seed-a-${String(i).padStart(2, '0')}`, 'alice');
  for (let i = 0; i < 8; i += 1) finishSeed(`seed-b-${String(i).padStart(2, '0')}`, 'bob');
  const tracesDir = path.join(dir, 'traces');
  assert.equal(fs.readdirSync(tracesDir).filter((name) => name.endsWith('.json')).length, 32);

  const store = new ObservabilityStore({ dataDir: dir, maxTasksPerOwner: 10, maxTotalFiles: 12 });
  // Warm the one-time index (also validates list from index summaries).
  assert.equal(store.list({ tenantId: 't1', userId: 'alice' }, { limit: 100 }).length, 24);
  store.startTask({ taskId: 'idx-new-1', tenantId: 't1', userId: 'alice', conversationId: 'c1' });

  const origReaddir = fs.readdirSync;
  const origReadFile = fs.readFileSync;
  let readdirCalls = 0;
  let readFileCalls = 0;
  fs.readdirSync = function patchedReaddir(...args) {
    readdirCalls += 1;
    return origReaddir.apply(fs, args);
  };
  fs.readFileSync = function patchedReadFile(...args) {
    readFileCalls += 1;
    return origReadFile.apply(fs, args);
  };
  try {
    store.finishTask('idx-new-1', { status: 'done', ok: true });
  } finally {
    fs.readdirSync = origReaddir;
    fs.readFileSync = origReadFile;
  }
  assert.equal(readdirCalls, 0, `persist/prune must not readdir traces (got ${readdirCalls})`);
  assert.equal(readFileCalls, 0, `persist/prune must not read trace files (got ${readFileCalls})`);

  const files = fs.readdirSync(tracesDir).filter((name) => name.endsWith('.json'));
  assert.ok(files.length <= 12, `global cap enforced (got ${files.length})`);
  assert.ok(files.length === 12, `expected 12 files after prune, got ${files.length}: ${files.join(',')}`);
  assert.ok(files.includes('idx-new-1.json'), 'new trace kept');
  assert.ok(!files.includes('seed-a-00.json'), 'oldest alice trace evicted');
  const aliceFiles = files.filter((name) => name.startsWith('seed-a-') || name === 'idx-new-1.json');
  assert.ok(aliceFiles.length <= 10, `per-owner cap enforced (got ${aliceFiles.length})`);
  // Newest survive: new alice task + 3 newest alice seeds; bob's 8 are newer
  // than alice's seeds, so the global cap keeps all bob + 4 alice = 12.
  assert.equal(store.list({ tenantId: 't1', userId: 'alice' }).length, 4);
  assert.equal(store.list({ tenantId: 't1', userId: 'bob' }).length, 8);
  // Re-read from disk after eviction via a fresh store also sees the caps.
  const reloaded = new ObservabilityStore({ dataDir: dir, maxTasksPerOwner: 10, maxTotalFiles: 12 });
  assert.equal(reloaded.list({ tenantId: 't1', userId: 'alice' }).length, 4);
  assert.equal(reloaded.list({ tenantId: 't1', userId: 'bob' }).length, 8);
  assert.equal(reloaded.get({ tenantId: 't1', userId: 'alice' }, 'idx-new-1')?.status, 'done');
});

await check('P2-9: failureReason/error secrets and prompt fragments are redacted on write and on load', async () => {
  const dir = path.join(tmpRoot, 'obs-redact');
  const store = new ObservabilityStore({ dataDir: dir });
  store.startTask({ taskId: 'redact-1', tenantId: 't1', userId: 'alice', conversationId: 'c1' });
  const finish = store.finishTask('redact-1', {
    status: 'failed',
    ok: false,
    error: 'FAILED DEEPSEEK_API_KEY=sk-zzzzzzzzzzzzzzzz and Bearer zzz.secret.token',
    errorCode: 'MODEL_UPSTREAM',
  });
  assert.ok(finish);
  store.recordGrader('redact-1', {
    ok: true,
    success: false,
    verdict: 'fail',
    score: 10,
    failureReason: 'model error MIRROR_TOKEN_SECRET=topsecret123 DEEPSEEK_API_KEY:sk-abcdefghijklmnop '
      + 'Bearer abc.def.ghi prompt: "请帮我读取文件" 用户提示：这是秘密提示',
  }, alice);
  const trace = store.get(alice, 'redact-1');
  assert.ok(trace);
  const raw = fs.readFileSync(path.join(dir, 'traces', 'redact-1.json'), 'utf8');
  for (const needle of [
    'topsecret123', 'sk-abcdefghijklmnop', 'abc.def.ghi', '请帮我读取文件', '这是秘密提示',
    'sk-zzzzzzzzzzzzzzzz', 'zzz.secret.token',
  ]) {
    assert.ok(!JSON.stringify(trace).includes(needle), `API trace leaked ${needle}`);
    assert.ok(!raw.includes(needle), `persisted trace leaked ${needle}`);
  }
  assert.equal(trace.error?.code, 'MODEL_UPSTREAM');
  assert.equal(trace.failureAttribution?.category, 'model');
  assert.match(String(trace.grader?.failureReason || ''), /model error/);
  assert.match(String(trace.grader?.failureReason || ''), /DEEPSEEK_API_KEY/);

  // Traces written by older versions are re-sanitized when loaded.
  const legacyDir = path.join(tmpRoot, 'obs-legacy');
  fs.mkdirSync(path.join(legacyDir, 'traces'), { recursive: true });
  const legacyTrace = {
    version: 1,
    taskId: 'legacy-1',
    tenantId: 't1',
    userId: 'alice',
    conversationId: 'c1',
    status: 'error',
    startedAt: '2026-12-20T00:00:00.000Z',
    endedAt: '2026-12-20T00:00:01.000Z',
    spans: [{
      spanId: 'sp_0001', traceId: '', parentSpanId: null, name: 'x', kind: 'internal',
      startedAt: '2026-12-20T00:00:00.000Z', endedAt: '2026-12-20T00:00:01.000Z',
      durationMs: 1000, status: 'error',
      attrs: {
        note: 'MIRROR_TOKEN_SECRET=rawsecret-1 prompt: "legacy prompt text"',
        prompt: 'legacy raw prompt',
        failureReason: '用户提示：legacy grader prompt',
      },
    }],
    metrics: null,
    failureAttribution: { category: 'model', evidence: { errorCode: 'sk-legacysecret999' } },
    error: { code: 'LEGACY_ERR', message: 'Bearer legacytoken12345 DEEPSEEK_API_KEY=sk-legacysecret999' },
    grader: { verdict: 'fail', failureReason: '用户提示：legacy grader prompt' },
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:01.000Z',
  };
  fs.writeFileSync(path.join(legacyDir, 'traces', 'legacy-1.json'), JSON.stringify(legacyTrace));
  const legacyStore = new ObservabilityStore({ dataDir: legacyDir });
  const loaded = legacyStore.get(alice, 'legacy-1');
  assert.ok(loaded);
  const loadedJson = JSON.stringify(loaded);
  assert.ok(!loadedJson.includes('rawsecret-1'));
  assert.ok(!loadedJson.includes('legacy prompt text'));
  assert.ok(!loadedJson.includes('legacy raw prompt'));
  assert.ok(!loadedJson.includes('legacy grader prompt'));
  assert.ok(!loadedJson.includes('legacysecret999'));
  assert.ok(!loadedJson.includes('legacytoken12345'));
  assert.equal(loaded.error?.code, 'LEGACY_ERR');
  assert.equal(loaded.failureAttribution?.category, 'model');
});

// ===========================================================================
// P2-8 + browser_session_open semantics (MCP stdio server vs fake gateway)
// ===========================================================================
function parseMcpJson(result) {
  const text = (result?.content || []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { text, json };
}

async function startMcpHarness() {
  const state = {
    page: { url: 'about:blank', title: '', readyState: 'complete', text: '', loading: false },
    acquires: 0,
    navigations: [],
  };
  // Very long message with quotes/backslashes so JSON escaping doubles it.
  const LONG_ERROR = `LONGERR ${'\\"'.repeat(1600)} END`;
  const sendJson = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  const gateway = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
    const url = req.url || '';
    if (req.method === 'POST' && url === '/api/mirror/sandbox/acquire') {
      state.acquires += 1;
      state.page = { url: 'about:blank', title: '', readyState: 'complete', text: '', loading: false };
      return sendJson(res, 200, {
        ok: true,
        sessionId: 'v93-session',
        wsPath: '/ws/mirror/v93-session',
        token: 'v93-token',
        status: 'starting',
        runtime: 'local-chrome',
        mode: 'local-chrome',
        viewport: body.viewport || { width: 1280, height: 800 },
        quality: body.quality || 'normal',
      });
    }
    if (req.method === 'POST' && /^\/api\/mirror\/sessions\/[^/]+\/navigate$/.test(url)) {
      const target = typeof body.url === 'string' ? body.url : '';
      state.navigations.push(target);
      if (/\/slow\b/.test(target)) {
        state.page = { url: target, title: 'Slow', readyState: 'loading', text: '', loading: true };
        return sendJson(res, 200, { ok: true, url: target });
      }
      if (/\/longfail\b/.test(target)) {
        return sendJson(res, 502, { ok: false, error: 'NAV_LONG_ERR', message: LONG_ERROR });
      }
      if (/\/fail\b/.test(target)) {
        return sendJson(res, 502, { ok: false, error: 'CDP_UNAVAILABLE', message: '导航失败：net::ERR_CONNECTION_RESET' });
      }
      state.page = { url: target, title: 'OK', readyState: 'complete', text: 'V93_PAGE_TEXT', loading: false };
      return sendJson(res, 200, { ok: true, url: target });
    }
    if (req.method === 'POST' && /^\/internal\/browser\/[^/]+\/evaluate$/.test(url)) {
      const expr = typeof body.expression === 'string' ? body.expression : '';
      if (expr.includes('readyState') && expr.includes('location')) {
        const p = state.page;
        return sendJson(res, 200, {
          ok: true,
          value: { url: p.url, title: p.title, readyState: p.readyState, text: p.text },
        });
      }
      return sendJson(res, 200, { ok: true, value: 'V93_EXTRACTED_TEXT' });
    }
    return sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: `no fake route ${req.method} ${url}` });
  });
  await new Promise((resolve, reject) => {
    gateway.once('error', reject);
    gateway.listen(0, '127.0.0.1', resolve);
  });
  const port = gateway.address().port;
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: {
      ...process.env,
      MIRROR_GATEWAY_URL: `http://127.0.0.1:${port}`,
      MCP_SESSION_OPEN_WAIT_MS: '600',
      MCP_SEARCH_WAIT_MS: '0',
      MUSE_BROWSER_SESSION_ID: '',
      MUSE_BROWSER_SESSION_TOKEN: '',
      MUSE_MCP_TOKEN: '',
      MUSE_MCP_SOCKET: '',
      MUSE_DELIVERY_STATE_FILE: '',
      MUSE_SOFT_DEADLINE_AT: '',
      MUSE_HARD_DEADLINE_AT: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
    }
  });
  child.on('exit', (code) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`MCP server exited early: ${code}; stderr=${stderr.slice(-400)}`));
    }
    pending.clear();
  });
  const rpc = (method, params, timeout = 15000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };
  const callTool = async (name, args = {}, timeout = 15000) => {
    const reply = await rpc('tools/call', { name, arguments: args }, timeout);
    if (reply.error) throw new Error(`JSON-RPC error: ${JSON.stringify(reply.error)}`);
    return reply.result;
  };
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'v93-backend-p2', version: '1' },
  });
  if (!init.result) throw new Error(`MCP initialize failed: ${JSON.stringify(init.error)}`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
  const close = async () => {
    try { child.stdin.end(); } catch { /* ignore */ }
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(100);
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    try { rl.close(); } catch { /* ignore */ }
    try { if (typeof gateway.closeAllConnections === 'function') gateway.closeAllConnections(); } catch { /* ignore */ }
    await new Promise((resolve) => gateway.close(() => resolve()));
  };
  return { rpc, callTool, init, state, close };
}

let mcpHarness = null;
try {
  mcpHarness = await startMcpHarness();
  await check('MCP contract: instructions/tool description explain timeout is ok:true and failure stays ok:false', async () => {
    const instructions = mcpHarness.init.result?.instructions || '';
    assert.ok(instructions.includes('navigation_timeout'), 'instructions mention navigation_timeout');
    assert.ok(/navigation_timeout[^。]{0,40}ok:true/.test(instructions), 'instructions say timeout returns ok:true');
    assert.ok(instructions.includes('navigation_failed'), 'instructions still mention navigation_failed');
    const listed = await mcpHarness.rpc('tools/list', {});
    const openTool = (listed.result?.tools || []).find((tool) => tool.name === 'browser_session_open');
    assert.ok(openTool, 'browser_session_open tool present');
    assert.match(openTool.description || '', /等待初始导航完成/);
    assert.match(openTool.description || '', /navigation_failed/);
    assert.match(openTool.description || '', /navigation_timeout/);
    assert.match(openTool.description || '', /ok:true/);
  });

  await check('browser_session_open: initial navigation timeout returns ok:true + status/navigation.timedOut/hint, session usable', async () => {
    const openReady = await mcpHarness.callTool('browser_session_open', {});
    const ready = parseMcpJson(openReady);
    assert.equal(ready.json?.ok, true, ready.text.slice(0, 200));
    assert.equal(ready.json?.status, 'ready');

    const started = Date.now();
    const openTimeout = await mcpHarness.callTool('browser_session_open', { initialUrl: 'https://93.184.216.34/slow' });
    const elapsed = Date.now() - started;
    const timeout = parseMcpJson(openTimeout);
    assert.equal(openTimeout.isError, undefined, 'timeout is not an MCP isError result');
    assert.equal(timeout.json?.ok, true, timeout.text.slice(0, 300));
    assert.equal(timeout.json?.status, 'navigation_timeout');
    assert.equal(timeout.json?.navigation?.timedOut, true);
    assert.equal(timeout.json?.navigation?.ok, false, 'navigation outcome itself is still not ok');
    assert.match(String(timeout.json?.hint || ''), /browser_extract_page/);
    assert.ok(!timeout.json?.error, 'timeout must not carry the failure error envelope');
    assert.ok(elapsed >= 400 && elapsed < 4000, `timeout bounded by wait budget (${elapsed}ms)`);

    // The session is usable after the timeout (page may still be loading).
    const extracted = await mcpHarness.callTool('browser_extract_page', {});
    const extractText = (extracted?.content || []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
    assert.ok(extractText.includes('V93_EXTRACTED_TEXT'), extractText.slice(0, 200));
  });

  await check('browser_session_open: genuine navigation failure keeps ok:false + navigation_failed error envelope', async () => {
    const openFail = await mcpHarness.callTool('browser_session_open', { initialUrl: 'https://93.184.216.34/fail' });
    const fail = parseMcpJson(openFail);
    assert.equal(fail.json?.ok, false, fail.text.slice(0, 300));
    assert.equal(fail.json?.status, 'navigation_failed');
    assert.equal(fail.json?.navigation?.ok, false);
    assert.ok(fail.json?.error && typeof fail.json.error.code === 'string');
    assert.equal(typeof fail.json?.code, 'string');
    assert.match(String(fail.json?.hint || ''), /不要再次调用 browser_session_open/);
    assert.ok(!fail.text.includes('"starting"'));
  });

  await check('P2-8: tool error envelope >8000 chars stays valid JSON with error.code preserved', async () => {
    const result = await mcpHarness.callTool('browser_navigate', { url: 'https://93.184.216.34/longfail' });
    assert.equal(result.isError, true);
    const text = (result.content || []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
    assert.ok(text.length <= 8000, `envelope too long: ${text.length}`);
    let parsed;
    assert.doesNotThrow(() => { parsed = JSON.parse(text); }, 'truncated error envelope must be valid JSON');
    assert.equal(parsed.ok, false);
    assert.equal(typeof parsed.error?.code, 'string');
    assert.ok(parsed.error.code.length > 0);
    assert.equal(parsed.messageTruncated, true);
    assert.equal(typeof parsed.code, 'string');
    assert.equal(parsed.error?.message, parsed.message, 'top-level and nested messages stay consistent');
    assert.equal(parsed.error?.hint, parsed.hint);
  });
} finally {
  if (mcpHarness) await mcpHarness.close();
}

// ===========================================================================
// P2-5: model proxy quota/size/duration + P2-7 token TTL
// ===========================================================================
async function listenServer(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function closeServer(server) {
  try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* ignore */ }
  await new Promise((resolve) => server.close(() => resolve()));
}

await check('P2-5: model proxy enforces per-run request quota (429), request size (413) and upstream timeout (504)', async () => {
  const hits = [];
  const upstream = http.createServer((req, res) => {
    hits.push(req.url);
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url, got: raw.length }));
    });
  });
  const port = await listenServer(upstream);
  const proxyPost = async (proxy, body, auth = true) => {
    const response = await fetch(`${proxy.baseURL}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(auth ? { 'x-api-key': proxy.placeholder } : {}),
      },
      body,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: response.status, json, text };
  };
  try {
    await withEnv({ MIRROR_MODEL_PROXY_MAX_REQUESTS: '2', MIRROR_MODEL_PROXY_MAX_REQUEST_BYTES: undefined, MIRROR_MODEL_PROXY_IDLE_TIMEOUT_MS: undefined }, async () => {
      const proxy = await startModelProxy({
        apiKey: 'real-upstream-key',
        upstreamBaseURL: `http://127.0.0.1:${port}/v1`,
        socketPath: '',
        tcp: true,
        forceTcp: true,
      });
      try {
        assert.equal((await proxyPost(proxy, '{}', false)).status, 401, 'missing placeholder rejected');
        assert.equal((await proxyPost(proxy, '{"a":1}')).status, 200);
        assert.equal((await proxyPost(proxy, '{"a":2}')).status, 200);
        const third = await proxyPost(proxy, '{"a":3}');
        assert.equal(third.status, 429);
        assert.equal(third.json?.error, 'MODEL_PROXY_QUOTA_EXCEEDED');
        assert.equal(hits.length, 2, 'quota-exceeded request must not reach upstream');
      } finally {
        proxy.close();
      }
    });

    await withEnv({ MIRROR_MODEL_PROXY_MAX_REQUESTS: undefined, MIRROR_MODEL_PROXY_MAX_REQUEST_BYTES: '64', MIRROR_MODEL_PROXY_IDLE_TIMEOUT_MS: undefined }, async () => {
      const proxy = await startModelProxy({
        apiKey: 'real-upstream-key',
        upstreamBaseURL: `http://127.0.0.1:${port}/v1`,
        socketPath: '',
        tcp: true,
        forceTcp: true,
      });
      try {
        const big = await proxyPost(proxy, `{"pad":"${'x'.repeat(300)}"}`);
        assert.equal(big.status, 413);
        assert.equal(big.json?.error, 'MODEL_PROXY_REQUEST_TOO_LARGE');
        const small = await proxyPost(proxy, '{}');
        assert.equal(small.status, 200);
      } finally {
        proxy.close();
      }
    });
  } finally {
    await closeServer(upstream);
  }

  // Upstream that never responds -> proxy idle timeout (single-request duration rule).
  const hangUpstream = http.createServer(() => { /* intentionally never respond */ });
  const hangPort = await listenServer(hangUpstream);
  try {
    await withEnv({ MIRROR_MODEL_PROXY_MAX_REQUESTS: undefined, MIRROR_MODEL_PROXY_MAX_REQUEST_BYTES: undefined, MIRROR_MODEL_PROXY_IDLE_TIMEOUT_MS: '200' }, async () => {
      const proxy = await startModelProxy({
        apiKey: 'real-upstream-key',
        upstreamBaseURL: `http://127.0.0.1:${hangPort}/v1`,
        socketPath: '',
        tcp: true,
        forceTcp: true,
      });
      try {
        const started = Date.now();
        const res = await proxyPost(proxy, '{}');
        const elapsed = Date.now() - started;
        assert.equal(res.status, 504);
        assert.equal(res.json?.error, 'MODEL_PROXY_UPSTREAM_TIMEOUT');
        assert.ok(elapsed >= 120 && elapsed < 3000, `timeout bounded (${elapsed}ms)`);
      } finally {
        proxy.close();
      }
    });
  } finally {
    await closeServer(hangUpstream);
  }
});

await check('P2-7: MCP token TTL is decoupled from the pausable task hard timeout', () => {
  return withEnv({ MIRROR_MCP_TOKEN_PAUSE_ALLOWANCE_MS: undefined }, async () => {
    const ttlShort = mcpTokenTtlMs(600_000);
    assert.ok(ttlShort >= 24 * 60 * 60 * 1000, `default TTL should cover long pauses, got ${ttlShort}`);
    const issued = issueMcpToken({ tenantId: 't1', userId: 'alice', conversationId: 'c1', taskId: 'task1', ttlMs: ttlShort });
    const farFuture = Date.now() + 12 * 60 * 60 * 1000;
    assert.equal(verifyMcpToken(issued.token, { nowMs: farFuture }).ok, true, 'token survives a 12h pause');
    // Still expires eventually (not an unbounded token).
    assert.equal(verifyMcpToken(issued.token, { nowMs: Date.now() + ttlShort + 5000 }).code, 'MCP_TOKEN_EXPIRED');
    await withEnv({ MIRROR_MCP_TOKEN_PAUSE_ALLOWANCE_MS: '300000' }, async () => {
      assert.equal(mcpTokenTtlMs(600_000), 720_000, 'env override keeps base timeout + margin');
    });
  });
});

// ===========================================================================
// P2-6: PDF extraction uses async spawn with timeout/output cap
// ===========================================================================
function writeStub(binDir, name, body) {
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

const pdfBuffer = Buffer.from('%PDF-1.1\n% v93 fake pdf bytes\n', 'latin1');
const basePath = '/usr/bin:/bin';
const fastBin = path.join(tmpRoot, 'bin-fast');
writeStub(fastBin, 'pdfinfo', 'echo "Pages: 2"');
writeStub(fastBin, 'pdftotext', "cat >/dev/null\nprintf 'V93PDFALPHA\\fV93PDFBETA\\n\\f'");
const emptyBin = path.join(tmpRoot, 'bin-empty');
fs.mkdirSync(emptyBin, { recursive: true });
const sleepBin = path.join(tmpRoot, 'bin-sleep');
writeStub(sleepBin, 'pdfinfo', 'echo "Pages: 1"');
writeStub(sleepBin, 'pdftotext', "cat >/dev/null\nsleep 0.8\nprintf 'LATE_TEXT'");
const timeoutBin = path.join(tmpRoot, 'bin-timeout');
writeStub(timeoutBin, 'pdfinfo', 'echo "Pages: 1"');
writeStub(timeoutBin, 'pdftotext', 'exec sleep 5');
const bigOutBin = path.join(tmpRoot, 'bin-bigout');
writeStub(bigOutBin, 'pdfinfo', 'echo "Pages: 1"');
writeStub(bigOutBin, 'pdftotext', "cat >/dev/null\nhead -c 4096 /dev/zero | tr '\\0' 'A'");

await check('P2-6: PDF extraction degradation path (non-PDF / missing poppler) works asynchronously', async () => {
  const notPdf = await extractPdfText(Buffer.from('not a pdf'));
  assert.equal(notPdf.ok, false);
  assert.equal(notPdf.reason, 'NOT_PDF');
  await withEnv({ PATH: emptyBin }, async () => {
    const noTool = await extractPdfText(pdfBuffer);
    assert.equal(noTool.ok, false);
    assert.equal(noTool.reason, 'NO_EXTRACTOR');
    assert.match(String(noTool.message || ''), /pdftotext|poppler|\.txt/);
  });
});

await check('P2-6: PDF extraction with stub poppler does not block the event loop and returns pages', async () => {
  await withEnv({ PATH: `${sleepBin}:${basePath}` }, async () => {
    let timerAt = null;
    const started = Date.now();
    const pending = extractPdfText(pdfBuffer, { infoTimeoutMs: 2000, extractTimeoutMs: 3000 });
    await new Promise((resolve) => setTimeout(() => { timerAt = Date.now(); resolve(); }, 30));
    assert.ok(timerAt !== null && timerAt - started < 400, `timer fired late (blocked?): ${timerAt - started}ms`);
    const result = await pending;
    assert.equal(result.ok, true);
    assert.ok(result.text.includes('LATE_TEXT'));
  });
  await withEnv({ PATH: `${fastBin}:${basePath}` }, async () => {
    const result = await extractPdfText(pdfBuffer);
    assert.equal(result.ok, true);
    assert.equal(result.pages, 2);
    assert.equal(result.extractedPages, 2);
    assert.ok(result.text.includes('V93PDFALPHA'));
    assert.ok(result.text.includes('V93PDFBETA'));
    assert.equal(result.text.split('\f').length, 2);
  });
  // UploadStore.save awaits the async extraction and persists parts.
  await withEnv({ PATH: `${fastBin}:${basePath}` }, async () => {
    const uploadStore = new UploadStore();
    const saved = await uploadStore.save(aliceCtx, {
      name: 'v93-small.pdf',
      mime: 'application/pdf',
      dataBase64: pdfBuffer.toString('base64'),
    });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.file.kind, 'pdf');
    assert.equal(saved.file.pdf?.status, 'extracted');
    assert.equal(saved.file.pdf?.pages, 2);
    assert.ok(saved.file.pdf?.partCount >= 1);
  });
});

await check('P2-6: PDF extraction timeout and output cap are enforced without blocking', async () => {
  await withEnv({ PATH: `${timeoutBin}:${basePath}` }, async () => {
    const started = Date.now();
    const result = await extractPdfText(pdfBuffer, { infoTimeoutMs: 300, extractTimeoutMs: 250 });
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'EXTRACT_TIMEOUT');
    assert.ok(elapsed < 2500, `timeout took too long: ${elapsed}ms`);
  });
  await withEnv({ PATH: `${bigOutBin}:${basePath}` }, async () => {
    const result = await extractPdfText(pdfBuffer, { maxOutputBytes: 512, extractTimeoutMs: 3000 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'TOO_LARGE');
  });
});

// ===========================================================================
// cleanup
// ===========================================================================
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
} catch { /* best effort */ }

console.log(`\nv93-backend-p2: ${passed} checks passed, ${failures.length} failed`);
if (failures.length) {
  for (const failure of failures) console.error(`- ${failure.name}`);
  process.exit(1);
}
