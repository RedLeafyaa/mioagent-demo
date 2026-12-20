#!/usr/bin/env node
// v85-security-gateway-test.mjs — offline security regression against an
// isolated temporary gateway: dynamic port (never :8790), temp data dir,
// temp workspaces root, temp DSH_HOME, temp MCP Unix socket, and a fake
// browser manager so no Chromium / bwrap / model / network is required.
//
// Covered findings (all system layer):
//   [v80-trace-id][system]        GET /api/mirror/trace/:id owner-scoped 404
//                                 (cross-user + forged/unknown indistinguishable)
//                                 and parent chain for a real approval trace
//   [v82-mcp-token][system]       MCP Unix socket: missing token 401, bad /
//                                 expired token 403, route allowlist 403,
//                                 forged identity headers 403, query/body
//                                 scope mismatch 403, cross-user/cross-task
//                                 sandbox 403, own sandbox 200, allowed
//                                 internal knowledge route 200
//   [v82-sessions-owner][system]  GET /api/mirror/sessions only returns the
//                                 caller's own browser session (T11a)
//
// Run: node tests/v85-security-gateway-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const FAKE_SESSION_ID = 'sid-v85-fake-owner';

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 15000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  return last;
}
function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v85-security-gw-'));
const dataDir = path.join(tmpRoot, 'data');
const dshHome = path.join(tmpRoot, 'dsh-home');
const workspacesRoot = path.join(tmpRoot, 'ws');
const sockDir = path.join(tmpRoot, 'sock');
const sockPath = path.join(sockDir, 'mcp-gateway.sock');
const fakeDir = path.join(tmpRoot, 'fake');
const modelEnvFile = path.join(tmpRoot, 'model.env');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(dshHome, 'profiles'), { recursive: true });
fs.mkdirSync(workspacesRoot, { recursive: true });
fs.mkdirSync(sockDir, { recursive: true });
fs.mkdirSync(fakeDir, { recursive: true });
const headlessSrc = path.join(REPO, 'dsh-standalone/.dsh-home/profiles/headless');
if (fs.existsSync(headlessSrc)) {
  fs.cpSync(headlessSrc, path.join(dshHome, 'profiles/headless'), { recursive: true });
}
const patchSrc = path.join(REPO, 'dsh-standalone/.dsh-home/cordis.patch.yml');
if (fs.existsSync(patchSrc)) fs.copyFileSync(patchSrc, path.join(dshHome, 'cordis.patch.yml'));
fs.writeFileSync(path.join(dshHome, '.anonymous-user-id'), 'v85-security-gateway\n');
fs.writeFileSync(
  modelEnvFile,
  'DEEPSEEK_API_KEY=v85-gateway-test-placeholder\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n',
  { mode: 0o600 },
);

// Fake DSH is only a safety net: this test never starts a task.
const fakeDsh = path.join(fakeDir, 'fake-dsh.mjs');
fs.writeFileSync(
  fakeDsh,
  "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'V85_FAKE' }) + '\\n'); });\n",
  'utf8',
);

const secret = crypto.randomBytes(24).toString('hex');
const fakeManagerMarker = path.join(tmpRoot, 'fake-manager.ready');
const gatewayWrapper = path.join(tmpRoot, 'gateway-wrapper.mjs');
fs.writeFileSync(
  gatewayWrapper,
  `import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(process.argv[2]).href);
const fakeSession = {
  sessionId: ${JSON.stringify(FAKE_SESSION_ID)},
  runtime: 'fake',
  viewport: { width: 1280, height: 800 },
  quality: 'normal',
  closing: false,
  lastActivityAt: Date.now(),
  sandboxKeep: true,
};
// Replace the real browser runtime with a deterministic fake: this test is
// about auth/ownership, not Chromium. The gateway code path (createSession ->
// rememberSessionOwner -> filterOwnedSessions) is otherwise unchanged.
mod.manager.createSession = async () => fakeSession;
mod.manager.getSession = () => fakeSession;
mod.manager.touch = () => {};
mod.manager.listSessions = () => [fakeSession];
fs.writeFileSync(process.argv[3], 'ready');
`,
  'utf8',
);

// Configure BEFORE importing agent-runner: config.js snapshots MIRROR_*.
process.env.MIRROR_MCP_SOCKET = sockPath;
process.env.MIRROR_DSH_HOME = dshHome;
process.env.MIRROR_WORKSPACES_ROOT = workspacesRoot;
process.env.MIRROR_DSH_BIN = fakeDsh;
process.env.MIRROR_DSH_SANDBOX = 'on';
process.env.MIRROR_TOKEN_SECRET = secret;
process.env.MIRROR_MODEL_ENV = modelEnvFile;
process.env.MIRROR_DATA_DIR = dataDir;

const runner = await import(pathToFileURL(path.join(REPO, 'mirror-gateway/agent-core/agent-runner.js')).href);
const { issueMcpToken, verifyMcpToken } = runner;

const port = await freePort();
if (port === 8790) throw new Error('refusing to use live gateway port 8790');
const BASE = `http://127.0.0.1:${port}`;
const gwLog = path.join(tmpRoot, 'gateway.log');
const logFd = fs.openSync(gwLog, 'w');
const gw = spawn(process.execPath, [gatewayWrapper, path.join(REPO, 'mirror-gateway/server.js'), fakeManagerMarker], {
  cwd: path.join(REPO, 'mirror-gateway'),
  env: {
    ...process.env,
    MIRROR_PORT: String(port),
    MIRROR_HOST: '127.0.0.1',
    MIRROR_DATA_DIR: dataDir,
    MIRROR_SERVE_WEB: '0',
    MIRROR_AUTO_GRADE: '0',
    MIRROR_MCP_SOCKET: sockPath,
    MIRROR_DSH_HOME: dshHome,
    MIRROR_WORKSPACES_ROOT: workspacesRoot,
    MIRROR_DSH_BIN: fakeDsh,
    MIRROR_DSH_SANDBOX: 'on',
    MIRROR_TOKEN_SECRET: secret,
    MIRROR_MODEL_ENV: modelEnvFile,
    MIRROR_TRACE_INDEX: '1',
  },
  stdio: ['ignore', logFd, logFd],
});

async function socketCall(pathname, { method = 'GET', token, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Accept: 'application/json', ...headers };
    if (token !== undefined) h['X-Mirror-Token'] = token;
    let payload;
    if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const req = http.request({ socketPath: sockPath, path: pathname, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* keep null */ }
        resolve({ status: res.statusCode, data, text });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function tcpCall(method, pathname, { user, tenant = 'default', conversation, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (user) headers['X-User-Id'] = user;
  headers['X-Tenant-Id'] = tenant;
  if (conversation) headers['X-Conversation-Id'] = conversation;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  return { status: res.status, data, text };
}

let acqPromise = null;
try {
  const ready = await waitFor(async () => {
    try {
      const r = await fetch(`${BASE}/api/mirror/health`);
      return r.status === 200
        && fs.existsSync(sockPath)
        && fs.existsSync(fakeManagerMarker);
    } catch {
      return false;
    }
  }, 30000, 150);
  if (!ready) {
    throw new Error(`temp gateway did not become ready; log:\n${fs.readFileSync(gwLog, 'utf8').slice(-3000)}`);
  }
  check('gateway: isolated temp gateway + MCP socket ready (not :8790)', true, `port=${port} socket=${sockPath}`);
  check('gateway: MCP socket mode is 0600', (fs.statSync(sockPath).mode & 0o777) === 0o600,
    `0${(fs.statSync(sockPath).mode & 0o777).toString(8)}`);

  // ---- token helpers (shared by the socket assertions below) ----------------
  const nowMs = Date.now();
  const aliceToken = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: 'conv-a', taskId: 'task-a',
    ttlMs: 600000, nowMs,
  });
  const bobToken = issueMcpToken({
    tenantId: 'default', userId: 'bob', conversationId: 'conv-b', taskId: 'task-b',
    ttlMs: 600000, nowMs,
  });
  const aliceOtherTaskToken = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: 'conv-a', taskId: 'task-a2',
    ttlMs: 600000, nowMs,
  });
  const expiredToken = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: 'conv-a', taskId: 'task-a',
    ttlMs: 1000, nowMs: nowMs - 600000,
  });
  check('token: issue/verify roundtrip inside the gateway test process',
    verifyMcpToken(aliceToken.token, { nowMs }).ok === true);

  // ---- MCP socket auth / route allowlist / identity forcing -----------------
  const noToken = await socketCall('/api/mirror/models');
  check('[v82-mcp-token][system] socket: missing token -> 401 MCP_TOKEN_REQUIRED',
    noToken.status === 401 && noToken.data?.error === 'MCP_TOKEN_REQUIRED',
    `${noToken.status} ${noToken.data?.error}`);
  const noTokenForbidden = await socketCall('/api/mirror/tasks');
  check('[v82-mcp-token][system] socket: missing token on forbidden route -> 401 (token checked first)',
    noTokenForbidden.status === 401, `${noTokenForbidden.status}`);

  const rawAlice = aliceToken.token;
  const tampered = rawAlice.slice(0, -1) + (rawAlice.endsWith('A') ? 'B' : 'A');
  const badToken = await socketCall('/api/mirror/models', { token: tampered });
  check('[v82-mcp-token][system] socket: bad signature -> 403 MCP_TOKEN_INVALID',
    badToken.status === 403 && badToken.data?.error === 'MCP_TOKEN_INVALID',
    `${badToken.status} ${badToken.data?.error}`);
  const oldToken = await socketCall('/api/mirror/models', { token: expiredToken.token });
  check('[v82-mcp-token][system] socket: expired token -> 403 MCP_TOKEN_EXPIRED',
    oldToken.status === 403 && oldToken.data?.error === 'MCP_TOKEN_EXPIRED',
    `${oldToken.status} ${oldToken.data?.error}`);
  const okModels = await socketCall('/api/mirror/models', { token: aliceToken.token });
  check('[v82-mcp-token][system] socket: valid token on allowed route -> 200',
    okModels.status === 200 && okModels.data?.ok === true, `${okModels.status}`);

  for (const [label, method, pathname, body] of [
    ['tasks', 'GET', '/api/mirror/tasks?conversationId=conv-a', undefined],
    ['connectors', 'GET', '/api/mirror/connectors', undefined],
    ['receipts', 'GET', '/api/mirror/receipts?conversationId=conv-a', undefined],
    ['library', 'GET', '/api/mirror/library', undefined],
    ['memory', 'GET', '/api/mirror/memory', undefined],
    ['sessions list', 'GET', '/api/mirror/sessions', undefined],
    ['auth login', 'POST', '/api/auth/login', { userId: 'alice', password: 'x' }],
    ['export', 'GET', '/api/mirror/export', undefined],
    ['uploads', 'POST', '/api/mirror/uploads', { name: 'x.txt', dataBase64: 'eA==' }],
    ['script-sandbox unknown', 'GET', '/api/mirror/script-sandbox/stats', undefined],
  ]) {
    const r = await socketCall(pathname, {
      method, token: aliceToken.token, ...(body !== undefined ? { body } : {}),
    });
    check(`[v82-mcp-token][system] socket: route denied (${label}) -> 403 MCP_ROUTE_FORBIDDEN`,
      r.status === 403 && r.data?.error === 'MCP_ROUTE_FORBIDDEN',
      `${r.status} ${r.data?.error}`);
  }

  const forgedHeader = await socketCall('/api/mirror/models', {
    token: aliceToken.token,
    headers: { 'X-User-Id': 'bob' },
  });
  check('[v82-mcp-token][system] socket: forged X-User-Id conflicts with token -> 403 MCP_IDENTITY_MISMATCH',
    forgedHeader.status === 403 && forgedHeader.data?.error === 'MCP_IDENTITY_MISMATCH',
    `${forgedHeader.status} ${forgedHeader.data?.error}`);
  const forgedConvHeader = await socketCall('/api/mirror/models', {
    token: aliceToken.token,
    headers: { 'X-Conversation-Id': 'conv-b' },
  });
  check('[v82-mcp-token][system] socket: forged X-Conversation-Id conflicts with token -> 403 MCP_IDENTITY_MISMATCH',
    forgedConvHeader.status === 403 && forgedConvHeader.data?.error === 'MCP_IDENTITY_MISMATCH',
    `${forgedConvHeader.status} ${forgedConvHeader.data?.error}`);

  const mismatchedQuery = await socketCall('/api/mirror/script-sandbox/status?conversationId=conv-b', {
    token: aliceToken.token,
  });
  check('[v82-mcp-token][system] socket: query conversationId mismatch -> 403 MCP_SCOPE_MISMATCH',
    mismatchedQuery.status === 403 && mismatchedQuery.data?.error === 'MCP_SCOPE_MISMATCH',
    `${mismatchedQuery.status} ${mismatchedQuery.data?.error}`);
  const mismatchedBodyConv = await socketCall('/api/mirror/context/preview', {
    method: 'POST', token: aliceToken.token, body: { conversationId: 'conv-b', q: 'hi' },
  });
  check('[v82-mcp-token][system] socket: body conversationId mismatch -> 403 MCP_SCOPE_MISMATCH',
    mismatchedBodyConv.status === 403 && mismatchedBodyConv.data?.error === 'MCP_SCOPE_MISMATCH',
    `${mismatchedBodyConv.status} ${mismatchedBodyConv.data?.error}`);
  const mismatchedBodyTask = await socketCall('/api/mirror/script-sandbox/open', {
    method: 'POST', token: aliceToken.token, body: { taskId: 'task-other', reason: 'x' },
  });
  check('[v82-mcp-token][system] socket: body taskId mismatch -> 403 MCP_SCOPE_MISMATCH',
    mismatchedBodyTask.status === 403 && mismatchedBodyTask.data?.error === 'MCP_SCOPE_MISMATCH',
    `${mismatchedBodyTask.status} ${mismatchedBodyTask.data?.error}`);
  const missingBodyTask = await socketCall('/api/mirror/script-sandbox/open', {
    method: 'POST', token: aliceToken.token, body: { reason: 'x' },
  });
  check('[v82-mcp-token][system] socket: task-bound route without token taskId -> 403 MCP_SCOPE_MISMATCH',
    missingBodyTask.status === 403 && missingBodyTask.data?.error === 'MCP_SCOPE_MISMATCH',
    `${missingBodyTask.status} ${missingBodyTask.data?.error}`);

  const internalKnowledge = await socketCall('/internal/knowledge/search', {
    method: 'POST', token: aliceToken.token, body: { query: 'V85-SOCKET-QUERY' },
  });
  check('[v82-mcp-token][system] socket: allowlisted internal knowledge search works (token gate)',
    internalKnowledge.status === 200 && internalKnowledge.data?.ok === true,
    `${internalKnowledge.status} ${internalKnowledge.data?.error || ''}`);

  // ---- sandbox request ownership + trace id --------------------------------
  const aliceReqResp = await tcpCall('POST', '/api/mirror/sandbox/request', {
    user: 'alice', conversation: 'conv-a', body: { taskId: 'task-a', reason: 'v85 alice pending' },
  });
  const bobReqResp = await tcpCall('POST', '/api/mirror/sandbox/request', {
    user: 'bob', conversation: 'conv-b', body: { taskId: 'task-b', reason: 'v85 bob pending' },
  });
  const aliceReqId = aliceReqResp.data?.requestId;
  const aliceTraceId = aliceReqResp.data?.traceId || aliceReqResp.data?.approvalTraceId || '';
  check('setup: pending sandbox requests created for alice/bob',
    aliceReqResp.status === 201 && bobReqResp.status === 201 && Boolean(aliceReqId) && Boolean(bobReqResp.data?.requestId),
    `${aliceReqResp.status}/${bobReqResp.status}`);

  const crossUserGet = await socketCall(`/api/mirror/sandbox/${aliceReqId}`, { token: bobToken.token });
  check('[v82-mcp-token][system] socket: cross-user sandbox get -> 403 MCP_SANDBOX_FORBIDDEN',
    crossUserGet.status === 403 && crossUserGet.data?.error === 'MCP_SANDBOX_FORBIDDEN',
    `${crossUserGet.status} ${crossUserGet.data?.error}`);
  const crossUserApprove = await socketCall(`/api/mirror/sandbox/${aliceReqId}/approve`, {
    method: 'POST', token: bobToken.token, body: { scope: 'always' },
  });
  check('[v82-mcp-token][system] socket: cross-user sandbox approve -> 403 MCP_SANDBOX_FORBIDDEN',
    crossUserApprove.status === 403 && crossUserApprove.data?.error === 'MCP_SANDBOX_FORBIDDEN',
    `${crossUserApprove.status} ${crossUserApprove.data?.error}`);
  const crossTaskGet = await socketCall(`/api/mirror/sandbox/${aliceReqId}`, { token: aliceOtherTaskToken.token });
  check('[v82-mcp-token][system] socket: same conversation different task -> 403 MCP_SCOPE_MISMATCH',
    crossTaskGet.status === 403 && crossTaskGet.data?.error === 'MCP_SCOPE_MISMATCH',
    `${crossTaskGet.status} ${crossTaskGet.data?.error}`);
  const ownGet = await socketCall(`/api/mirror/sandbox/${aliceReqId}`, { token: aliceToken.token });
  check('[v82-mcp-token][system] socket: own sandbox request get -> 200',
    ownGet.status === 200 && ownGet.data?.ok === true, `${ownGet.status}`);

  check('[v80-trace-id][system] setup: approval request carries an apr_ trace id',
    /^apr_[a-z2-7]{16}$/.test(aliceTraceId), aliceTraceId);
  const traceOwn = await tcpCall('GET', `/api/mirror/trace/${aliceTraceId}`, {
    user: 'alice', conversation: 'conv-a',
  });
  check('[v80-trace-id][system] HTTP trace: owner gets 200 + verified + parent chain',
    traceOwn.status === 200
      && traceOwn.data?.ok === true
      && traceOwn.data?.id === aliceTraceId
      && traceOwn.data?.verified === true
      && traceOwn.data?.verifiedVia === 'hmac'
      && Array.isArray(traceOwn.data?.chain)
      && traceOwn.data.chain[0]?.id === aliceTraceId
      && traceOwn.data.chain.some((node) => node.kind === 'task')
      && traceOwn.data.chain.some((node) => node.kind === 'conversation'),
    `status=${traceOwn.status} chain=${(traceOwn.data?.chain || []).map((n) => n.kind).join('>')}`);

  const traceForeign = await tcpCall('GET', `/api/mirror/trace/${aliceTraceId}`, {
    user: 'bob', conversation: 'conv-b',
  });
  const traceForged = await tcpCall(
    'GET',
    `/api/mirror/trace/${aliceTraceId.slice(0, -1)}${aliceTraceId.endsWith('a') ? 'b' : 'a'}`,
    { user: 'alice', conversation: 'conv-a' },
  );
  const traceUnknown = await tcpCall('GET', '/api/mirror/trace/apr_aaaaaaaaaaaaaaaa', {
    user: 'alice', conversation: 'conv-a',
  });
  check('[v80-trace-id][system] HTTP trace: cross-user / forged / unknown all 404 TRACE_NOT_FOUND',
    traceForeign.status === 404 && traceForeign.data?.error === 'TRACE_NOT_FOUND'
      && traceForged.status === 404 && traceForged.data?.error === 'TRACE_NOT_FOUND'
      && traceUnknown.status === 404 && traceUnknown.data?.error === 'TRACE_NOT_FOUND',
    `foreign=${traceForeign.status}/${traceForeign.data?.error} forged=${traceForged.status}/${traceForged.data?.error} unknown=${traceUnknown.status}/${traceUnknown.data?.error}`);

  // ---- sessions owner filter (v82 T11a) with a fake browser manager --------
  // Task-less token/body: the pending-approval list filters out requests bound
  // to a task that does not exist, and this test does not start a real task.
  const acqToken = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: 'conv-acq', taskId: '',
    ttlMs: 600000, nowMs: Date.now(),
  });
  acqPromise = socketCall('/api/mirror/sandbox/acquire', {
    method: 'POST', token: acqToken.token, body: { reason: 'v85 owner filter' },
  });
  acqPromise.catch(() => {});
  const pendingAcq = await waitFor(async () => {
    const r = await tcpCall('GET', '/api/mirror/sandbox/pending?conversationId=conv-acq', {
      user: 'alice', conversation: 'conv-acq',
    });
    return r.status === 200 && Array.isArray(r.data?.items) && r.data.items[0] ? r.data.items[0] : null;
  }, 15000, 150);
  check('setup: MCP sandbox.acquire raised a pending approval request', Boolean(pendingAcq),
    JSON.stringify(pendingAcq ? { requestId: pendingAcq.requestId, kind: pendingAcq.kind } : null));
  if (pendingAcq) {
    const approved = await tcpCall('POST', `/api/mirror/sandbox/${pendingAcq.requestId}/approve`, {
      user: 'alice', conversation: 'conv-acq', body: { scope: 'once' },
    });
    check('setup: owner approval of the browser request succeeded',
      approved.status === 200 && approved.data?.status === 'approved',
      `${approved.status} ${approved.data?.error || ''}`);
  }
  const acq = await withTimeout(acqPromise, 15000, 'sandbox acquire response');
  check('[v82-sessions-owner][system] acquire returns the (fake) browser session',
    acq.status === 200 && acq.data?.ok === true && acq.data?.sessionId === FAKE_SESSION_ID,
    `status=${acq.status} sessionId=${acq.data?.sessionId || ''}`);

  const aliceSessions = await tcpCall('GET', '/api/mirror/sessions', { user: 'alice', conversation: 'conv-acq' });
  const bobSessions = await tcpCall('GET', '/api/mirror/sessions', { user: 'bob', conversation: 'conv-b' });
  const aliceIds = (aliceSessions.data?.sessions || []).map((s) => s.sessionId);
  const bobIds = (bobSessions.data?.sessions || []).map((s) => s.sessionId);
  check('[v82-sessions-owner][system] GET /api/mirror/sessions shows the caller own session',
    aliceSessions.status === 200 && aliceIds.includes(FAKE_SESSION_ID),
    `status=${aliceSessions.status} ids=${aliceIds.join(',')}`);
  check('[v82-sessions-owner][system] GET /api/mirror/sessions hides another user session',
    bobSessions.status === 200 && !bobIds.includes(FAKE_SESSION_ID),
    `status=${bobSessions.status} ids=${bobIds.join(',')}`);
} catch (error) {
  check('test harness completed without exception', false, String(error?.stack || error));
} finally {
  if (acqPromise) acqPromise.catch(() => {});
  try { gw.kill('SIGTERM'); } catch { /* ignore */ }
  const exited = await Promise.race([
    new Promise((resolve) => gw.once('exit', () => resolve(true))),
    sleep(3000).then(() => false),
  ]);
  if (!exited) {
    try { gw.kill('SIGKILL'); } catch { /* ignore */ }
  }
  try { fs.closeSync(logFd); } catch { /* ignore */ }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n== v85 security gateway regression: ${checks.length - failed.length}/${checks.length} passed ==`);
if (failed.length) {
  for (const f of failed) console.log(`FAILED: ${f.name} :: ${f.detail}`);
  process.exit(1);
}
