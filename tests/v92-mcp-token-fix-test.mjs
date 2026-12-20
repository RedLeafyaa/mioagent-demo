#!/usr/bin/env node
// v92-mcp-token-fix-test.mjs — offline regression for CODE-REVIEW-v91 backend
// P0-1 / P0-2 / P1-1 / P1-2 / P1-3 / P2-1 / P2-4.
//
// Runs against an isolated temporary gateway (dynamic port, temp data dir,
// temp workspaces root, temp DSH_HOME, temp MCP Unix socket, fake browser
// manager) plus in-process LocalChromeManager concurrency mocks. Never touches
// the live :8790 gateway or real user data.
//
// Covered:
//   - P0-1: MCP token cannot approve/deny its own pending sandbox request
//           (403 MCP_CANNOT_DECIDE) and no grant is written; pending list is
//           not reachable over the MCP socket.
//   - P0-2: MCP token cannot POST /api/mirror/sessions (403, no new session).
//   - P1-1: MCP token cannot call /api/mirror/knowledge/search|read (403);
//           /internal/knowledge/search|read stay conversation-scoped.
//   - P1-2: MCP GET /api/mirror/sandbox/:id has no token/sessionId/wsPath;
//           client.openSession() result has no token/sandboxRequestId.
//   - P1-3: concurrent LocalChromeManager.createSession() never exceeds
//           maxSessions; destroySession keeps the slot while cleanup runs.
//   - P2-1: POST /api/mirror/sessions registers the session owner.
//   - P2-4: sandbox/acquire rejects an explicit taskId not owned by ctx.
//
// Run: node tests/v92-mcp-token-fix-test.mjs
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v92-mcpfix-'));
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
fs.writeFileSync(path.join(dshHome, '.anonymous-user-id'), 'v92-mcpfix\n');
fs.writeFileSync(
  modelEnvFile,
  'DEEPSEEK_API_KEY=v92-mcpfix-test-placeholder\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n',
  { mode: 0o600 },
);

// Fake DSH is only a safety net: this test never starts a task.
const fakeDsh = path.join(fakeDir, 'fake-dsh.mjs');
fs.writeFileSync(
  fakeDsh,
  "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'V92_FAKE' }) + '\\n'); });\n",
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
const sessions = [];
mod.manager.getRuntimeInfo = async () => ({ browserAvailable: true, reason: null });
mod.manager.createSession = async (opts = {}) => {
  const session = {
    sessionId: 'sid-v92-fake-' + (sessions.length + 1),
    runtime: 'fake',
    viewport: opts.viewport || { width: 1280, height: 800 },
    quality: opts.quality || 'normal',
    closing: false,
    lastActivityAt: Date.now(),
    sandboxKeep: true,
  };
  sessions.push(session);
  return session;
};
mod.manager.getSession = (id) => sessions.find((s) => s.sessionId === id) || null;
mod.manager.touch = () => {};
mod.manager.listSessions = () => sessions.map((s) => ({ ...s }));
mod.manager.destroySession = async (id) => {
  const i = sessions.findIndex((s) => s.sessionId === id);
  if (i >= 0) sessions.splice(i, 1);
  return { found: true, removed: true, cleanupOk: true };
};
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
const { issueMcpToken } = runner;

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

async function tcpCall(method, pathname, { user, tenant = 'default', conversation, body, bearer } = {}) {
  const headers = { Accept: 'application/json' };
  if (user) headers['X-User-Id'] = user;
  headers['X-Tenant-Id'] = tenant;
  if (conversation) headers['X-Conversation-Id'] = conversation;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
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

let child = null;
let childOut = '';
let childErr = '';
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

  const nowMs = Date.now();
  const aliceToken = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: 'conv-a', taskId: 'task-a',
    ttlMs: 600000, nowMs,
  });
  const acqToken = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: 'conv-acq', taskId: '',
    ttlMs: 600000, nowMs,
  });

  // ---- P0-2: MCP token cannot create sessions directly ---------------------
  const mcpSessionsCreate = await socketCall('/api/mirror/sessions', {
    method: 'POST',
    token: acqToken.token,
    body: { viewport: { width: 1280, height: 800 }, quality: 'normal' },
  });
  check('[P0-2] MCP token POST /api/mirror/sessions -> 403 MCP_ROUTE_FORBIDDEN',
    mcpSessionsCreate.status === 403 && mcpSessionsCreate.data?.error === 'MCP_ROUTE_FORBIDDEN',
    `${mcpSessionsCreate.status} ${mcpSessionsCreate.data?.error}`);
  const sessionsAfterMcp = await tcpCall('GET', '/api/mirror/sessions', { user: 'alice', conversation: 'conv-owner' });
  check('[P0-2] MCP session-create attempt did not add a session',
    sessionsAfterMcp.status === 200 && (sessionsAfterMcp.data?.sessions || []).length === 0,
    `count=${(sessionsAfterMcp.data?.sessions || []).length}`);

  // ---- P2-1: TCP POST /sessions registers the owner ------------------------
  const tcpCreated = await tcpCall('POST', '/api/mirror/sessions', {
    user: 'alice',
    conversation: 'conv-owner',
    body: { viewport: { width: 1280, height: 800 }, quality: 'normal' },
  });
  check('[P2-1] TCP POST /api/mirror/sessions -> 201 with sessionId',
    tcpCreated.status === 201 && tcpCreated.data?.ok === true && typeof tcpCreated.data?.sessionId === 'string',
    `${tcpCreated.status} ${tcpCreated.data?.error || ''}`);
  const ownerSessionId = tcpCreated.data?.sessionId;
  const aliceList = await tcpCall('GET', '/api/mirror/sessions', { user: 'alice', conversation: 'conv-owner' });
  const bobList = await tcpCall('GET', '/api/mirror/sessions', { user: 'bob', conversation: 'conv-owner' });
  check('[P2-1] created session is visible to its owner via GET /sessions',
    (aliceList.data?.sessions || []).some((s) => s.sessionId === ownerSessionId),
    `alice=${(aliceList.data?.sessions || []).map((s) => s.sessionId).join(',')}`);
  check('[P2-1] created session is hidden from another user',
    !(bobList.data?.sessions || []).some((s) => s.sessionId === ownerSessionId),
    `bob=${(bobList.data?.sessions || []).map((s) => s.sessionId).join(',')}`);
  if (ownerSessionId && tcpCreated.data?.token) {
    const deleted = await tcpCall('DELETE', `/api/mirror/sessions/${encodeURIComponent(ownerSessionId)}`, {
      user: 'alice', conversation: 'conv-owner', bearer: tcpCreated.data.token,
    });
    check('[P2-1] created session can be deleted by its owner',
      deleted.status === 200 && deleted.data?.ok === true, `${deleted.status} ${deleted.data?.error || ''}`);
  }

  // ---- P1-1: knowledge routes are not reachable with an MCP token ----------
  const libAdd = await tcpCall('POST', '/api/mirror/library', {
    user: 'alice',
    conversation: 'conv-k1',
    body: { kind: 'document', title: 'K1 私密资料', text: 'CONVK1SECRET 这是 conv-k1 的资料。' },
  });
  check('setup: conv-k1 library item created',
    libAdd.status === 201 && libAdd.data?.ok === true, `${libAdd.status} ${libAdd.data?.error || ''}`);
  const k1Token = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: 'conv-k1', taskId: 'task-k1',
    ttlMs: 600000, nowMs: Date.now(),
  });
  const k2Token = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: 'conv-k2', taskId: 'task-k2',
    ttlMs: 600000, nowMs: Date.now(),
  });
  const internalK1Search = await socketCall('/internal/knowledge/search', {
    method: 'POST', token: k1Token.token, body: { query: 'CONVK1SECRET' },
  });
  const k1SourceId = internalK1Search.data?.items?.[0]?.sourceId || '';
  check('[P1-1] internal knowledge search works for the owning conversation',
    internalK1Search.status === 200 && internalK1Search.data?.ok === true
      && internalK1Search.data.items.some((it) => it.title === 'K1 私密资料'),
    `${internalK1Search.status} items=${(internalK1Search.data?.items || []).length}`);
  const internalK2Search = await socketCall('/internal/knowledge/search', {
    method: 'POST', token: k2Token.token, body: { query: 'CONVK1SECRET' },
  });
  check('[P1-1] internal knowledge search is conversation-scoped (conv-k2 cannot see conv-k1)',
    internalK2Search.status === 200 && (internalK2Search.data?.items || []).length === 0,
    `${internalK2Search.status} items=${(internalK2Search.data?.items || []).length}`);
  const internalK1Read = await socketCall('/internal/knowledge/read', {
    method: 'POST', token: k1Token.token, body: { sourceId: k1SourceId },
  });
  check('[P1-1] internal knowledge read works for the owning conversation',
    internalK1Read.status === 200 && internalK1Read.data?.ok === true
      && String(internalK1Read.data?.source?.text || '').includes('CONVK1SECRET'),
    `${internalK1Read.status} ${internalK1Read.data?.error || ''}`);
  const internalK2Read = await socketCall('/internal/knowledge/read', {
    method: 'POST', token: k2Token.token, body: { sourceId: k1SourceId },
  });
  check('[P1-1] internal knowledge read is conversation-scoped (conv-k2 -> 404)',
    internalK2Read.status === 404 && internalK2Read.data?.error === 'NOT_FOUND',
    `${internalK2Read.status} ${internalK2Read.data?.error}`);
  const mcpKnowledgeSearch = await socketCall('/api/mirror/knowledge/search', {
    method: 'POST', token: k2Token.token, body: { q: 'CONVK1SECRET' },
  });
  check('[P1-1] MCP token POST /api/mirror/knowledge/search -> 403 MCP_ROUTE_FORBIDDEN',
    mcpKnowledgeSearch.status === 403 && mcpKnowledgeSearch.data?.error === 'MCP_ROUTE_FORBIDDEN',
    `${mcpKnowledgeSearch.status} ${mcpKnowledgeSearch.data?.error}`);
  const mcpKnowledgeRead = await socketCall(`/api/mirror/knowledge/read?sourceId=${encodeURIComponent(k1SourceId)}`, {
    token: k2Token.token,
  });
  check('[P1-1] MCP token GET /api/mirror/knowledge/read -> 403 MCP_ROUTE_FORBIDDEN',
    mcpKnowledgeRead.status === 403 && mcpKnowledgeRead.data?.error === 'MCP_ROUTE_FORBIDDEN',
    `${mcpKnowledgeRead.status} ${mcpKnowledgeRead.data?.error}`);
  const uiReadK1 = await tcpCall('GET', `/api/mirror/knowledge/read?sourceId=${encodeURIComponent(k1SourceId)}`, {
    user: 'alice', conversation: 'conv-k2',
  });
  check('[P1-1] TCP UI account-scoped read still works (media-library behavior preserved)',
    uiReadK1.status === 200 && uiReadK1.data?.ok === true
      && String(uiReadK1.data?.source?.text || '').includes('CONVK1SECRET'),
    `${uiReadK1.status} ${uiReadK1.data?.error || ''}`);
  const uiReadConv = await tcpCall(
    'GET',
    `/api/mirror/knowledge/read?scope=conversation&sourceId=${encodeURIComponent(k1SourceId)}`,
    { user: 'alice', conversation: 'conv-k2' },
  );
  check('[P1-1] TCP UI read with scope=conversation excludes other conversations',
    uiReadConv.status === 404 && uiReadConv.data?.error === 'NOT_FOUND',
    `${uiReadConv.status} ${uiReadConv.data?.error}`);

  // ---- P0-1 / P1-2: acquire -> self-approve denied -> UI approve -> sanitize
  const childScript = path.join(tmpRoot, 'client-open.mjs');
  const clientUrl = pathToFileURL(path.join(REPO, 'dsh-standalone/mcp-browser/client.js')).href;
  fs.writeFileSync(
    childScript,
    `import { openSession } from ${JSON.stringify(clientUrl)};
try {
  const result = await openSession({ viewport: { width: 1280, height: 800 } });
  process.stdout.write(JSON.stringify({ ok: true, result }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error?.code || 'ERR', message: error?.message || String(error) }));
  process.exitCode = 1;
}
`,
    'utf8',
  );
  child = spawn(process.execPath, [childScript], {
    cwd: REPO,
    env: {
      ...process.env,
      MUSE_MCP_SOCKET: sockPath,
      MUSE_MCP_TOKEN: acqToken.token,
      MUSE_USER_ID: 'alice',
      MUSE_TENANT_ID: 'default',
      MUSE_CONVERSATION_ID: 'conv-acq',
      MUSE_TASK_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { childOut += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { childErr += chunk.toString('utf8'); });

  const pending = await waitFor(async () => {
    const r = await tcpCall('GET', '/api/mirror/sandbox/pending?conversationId=conv-acq', {
      user: 'alice', conversation: 'conv-acq',
    });
    return r.status === 200 && Array.isArray(r.data?.items) && r.data.items[0] ? r.data.items[0] : null;
  }, 15000, 100);
  check('setup: MCP client acquire raised a pending approval request', Boolean(pending),
    JSON.stringify(pending ? { requestId: pending.requestId, kind: pending.kind } : null));
  const pendingId = pending?.requestId || '';

  if (pendingId) {
    const mcpPendingList = await socketCall('/api/mirror/sandbox/pending?conversationId=conv-acq', {
      token: acqToken.token,
    });
    check('[P0-1] MCP token GET /api/mirror/sandbox/pending -> 403 MCP_ROUTE_FORBIDDEN',
      mcpPendingList.status === 403 && mcpPendingList.data?.error === 'MCP_ROUTE_FORBIDDEN',
      `${mcpPendingList.status} ${mcpPendingList.data?.error}`);

    for (const [decision, body] of [
      ['approve', { scope: 'always' }],
      ['approve', { scope: 'site' }],
      ['deny', {}],
    ]) {
      const r = await socketCall(`/api/mirror/sandbox/${encodeURIComponent(pendingId)}/${decision}`, {
        method: 'POST', token: acqToken.token, body,
      });
      check(`[P0-1] MCP token ${decision} (${JSON.stringify(body)}) own request -> 403 MCP_CANNOT_DECIDE`,
        r.status === 403 && r.data?.error === 'MCP_CANNOT_DECIDE',
        `${r.status} ${r.data?.error}`);
    }

    const stillPending = await tcpCall('GET', `/api/mirror/sandbox/${encodeURIComponent(pendingId)}`, {
      user: 'alice', conversation: 'conv-acq',
    });
    check('[P0-1] request is still pending after MCP self-approve attempts',
      stillPending.status === 200 && stillPending.data?.status === 'pending',
      `${stillPending.status} status=${stillPending.data?.status}`);

    const scopes = await tcpCall('GET', '/api/mirror/approval-scopes', {
      user: 'alice', conversation: 'conv-acq',
    });
    check('[P0-1] no site/auto grant was written by the MCP approve attempts',
      scopes.status === 200
        && (scopes.data?.scopes?.sites || []).length === 0
        && scopes.data?.scopes?.autoApproveAll === false,
      JSON.stringify(scopes.data?.scopes || null));
    let scopeFileOk = true;
    let scopeFileDetail = 'absent';
    const scopeFile = path.join(dataDir, 'approval-scopes.json');
    if (fs.existsSync(scopeFile)) {
      scopeFileDetail = fs.readFileSync(scopeFile, 'utf8');
      const parsed = JSON.parse(scopeFileDetail);
      for (const entry of Object.values(parsed?.users || {})) {
        if (entry && entry.sites && (entry.sites['*'] === 'always' || Object.values(entry.sites).includes('always'))) {
          scopeFileOk = false;
        }
      }
    }
    check('[P0-1] approval-scopes.json has no always grant', scopeFileOk, scopeFileDetail.slice(0, 160));

    const humanApprove = await tcpCall('POST', `/api/mirror/sandbox/${encodeURIComponent(pendingId)}/approve`, {
      user: 'alice', conversation: 'conv-acq', body: { scope: 'once' },
    });
    check('[P0-1] human TCP approve still succeeds',
      humanApprove.status === 200 && humanApprove.data?.status === 'approved',
      `${humanApprove.status} ${humanApprove.data?.error || ''}`);
  }

  const childResult = await withTimeout(new Promise((resolve) => {
    if (!child) { resolve(null); return; }
    child.once('exit', (code) => resolve({ code }));
  }), 20000, 'client openSession child').catch((error) => ({ error: error.message }));
  let clientJson = null;
  try { clientJson = JSON.parse(childOut || '{}'); } catch { clientJson = null; }
  check('[P1-2] client openSession returned a session result',
    Boolean(childResult) && !childResult.error && clientJson?.ok === true && typeof clientJson?.result?.sessionId === 'string',
    `out=${childOut.slice(0, 200)} err=${childErr.slice(0, 200)}`);
  if (clientJson?.ok === true) {
    const result = clientJson.result;
    const serialized = JSON.stringify(result);
    check('[P1-2] browser_session_open result has no token/controlToken/sandboxRequestId/requestId',
      !('token' in result) && !('controlToken' in result)
        && !('sandboxRequestId' in result) && !('requestId' in result)
        && !serialized.includes(acqToken.token),
      serialized.slice(0, 240));
  }

  if (pendingId) {
    const sanitizedGet = await socketCall(`/api/mirror/sandbox/${encodeURIComponent(pendingId)}`, {
      token: acqToken.token,
    });
    const forbiddenKeys = ['token', 'controlToken', 'sessionId', 'wsPath', 'controlSessionId', 'controlWsPath', 'tokenExpiresAt'];
    const leaked = forbiddenKeys.filter((key) => sanitizedGet.data && Object.prototype.hasOwnProperty.call(sanitizedGet.data, key));
    check('[P1-2] MCP GET /api/mirror/sandbox/:id -> 200 without capability fields',
      sanitizedGet.status === 200 && sanitizedGet.data?.ok === true && leaked.length === 0,
      `${sanitizedGet.status} leaked=${leaked.join(',')}`);
    const uiGet = await tcpCall('GET', `/api/mirror/sandbox/${encodeURIComponent(pendingId)}`, {
      user: 'alice', conversation: 'conv-acq',
    });
    check('[P1-2] TCP UI GET /api/mirror/sandbox/:id still returns the owner view',
      uiGet.status === 200 && uiGet.data?.ok === true,
      `${uiGet.status}`);
  }

  // ---- P2-4: sandbox/acquire rejects an explicit taskId not owned by ctx ----
  const foreignTask = await tcpCall('POST', '/api/mirror/sandbox/acquire', {
    user: 'alice',
    conversation: 'conv-taskcheck',
    body: { taskId: 'no-such-task', reason: 'v92 ownership check' },
  });
  check('[P2-4] sandbox/acquire with unknown/foreign taskId -> 403 SANDBOX_TASK_NOT_OWNED',
    foreignTask.status === 403 && foreignTask.data?.error === 'SANDBOX_TASK_NOT_OWNED',
    `${foreignTask.status} ${foreignTask.data?.error}`);

  // ---- P1-3: LocalChromeManager concurrency / cleanup slot accounting ------
  const { LocalChromeManager } = await import(
    pathToFileURL(path.join(REPO, 'mirror-gateway/local-chrome-manager.js')).href
  );
  const availableInfo = {
    available: true,
    path: '/bin/true',
    reason: null,
    xvfbAvailable: false,
    xvfbPath: null,
    headlessFallback: true,
  };
  const stopReaper = (mgr) => {
    if (mgr.reaperTimer) {
      clearInterval(mgr.reaperTimer);
      mgr.reaperTimer = null;
    }
  };

  {
    const mgr = new LocalChromeManager({ profileRoot: path.join(tmpRoot, 'profiles-conc'), maxSessions: 2 });
    stopReaper(mgr);
    mgr.getInfo = () => availableInfo;
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    mgr.reservePort = async () => { await gate; throw new Error('STOP_CONCURRENCY'); };
    const p1 = mgr.createSession({}).catch((error) => error);
    const p2 = mgr.createSession({}).catch((error) => error);
    const p3 = mgr.createSession({}).catch((error) => error);
    const r3 = await withTimeout(p3, 5000, 'third concurrent createSession').catch((error) => error);
    check('[P1-3] concurrent createSession (maxSessions=2): third fails with MAX_SESSIONS',
      r3?.code === 'MAX_SESSIONS',
      r3 ? `${r3.name}/${r3.code}/${r3.message}` : 'no error');
    check('[P1-3] concurrent createSession never exceeds maxSessions',
      mgr.creating === 2 && mgr.sessions.size === 0
        && mgr.sessions.size + mgr.creating <= mgr.maxSessions,
      `sessions=${mgr.sessions.size} creating=${mgr.creating} max=${mgr.maxSessions}`);
    releaseGate();
    const [r1, r2] = await Promise.all([p1, p2]);
    check('[P1-3] failed concurrent creations restore the creating counter',
      r1 instanceof Error && r2 instanceof Error && mgr.creating === 0,
      `creating=${mgr.creating}`);
  }

  {
    const mgr = new LocalChromeManager({ profileRoot: path.join(tmpRoot, 'profiles-closing'), maxSessions: 1 });
    stopReaper(mgr);
    mgr.getInfo = () => availableInfo;
    const now = Date.now();
    mgr.sessions.set('closing-s', {
      sessionId: 'closing-s',
      status: 'active',
      runtime: 'local-chrome',
      closing: false,
      closePromise: null,
      cdpPort: 19300,
      profileDir: path.join(tmpRoot, 'profile-closing-s'),
      chromeChild: null,
      xvfbChild: null,
      display: null,
      lastActivityAt: now,
      createdAtMs: now,
      expiresAtMs: now + 600000,
    });
    let releaseCleanup;
    const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve; });
    mgr.cleanupSession = async () => {
      await cleanupGate;
      return { chromeGone: true, xvfbGone: true, profileGone: true, displayCleaned: true, cleanupOk: true };
    };
    const destroyPromise = mgr.destroySession('closing-s', { reason: 'test' });
    await sleep(10);
    check('[P1-3] closing session stays in sessions map while cleanup is in flight',
      mgr.sessions.has('closing-s') && mgr.sessions.get('closing-s').closing === true,
      `size=${mgr.sessions.size}`);
    const duringCleanup = await withTimeout(mgr.createSession({}).catch((error) => error), 5000, 'create during cleanup')
      .catch((error) => error);
    check('[P1-3] create during cleanup sees the slot as occupied (MAX_SESSIONS)',
      duringCleanup?.code === 'MAX_SESSIONS',
      duringCleanup ? `${duringCleanup.name}/${duringCleanup.code}` : 'no error');
    releaseCleanup();
    const destroyed = await destroyPromise;
    check('[P1-3] session is removed only after cleanup completes',
      destroyed.removed === true && !mgr.sessions.has('closing-s') && mgr.creating === 0,
      `removed=${destroyed.removed} size=${mgr.sessions.size}`);
  }
} catch (error) {
  check('test harness completed without exception', false, String(error?.stack || error));
} finally {
  if (child) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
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
console.log(`\n== v92 mcp token fix regression: ${checks.length - failed.length}/${checks.length} passed ==`);
if (failed.length) {
  for (const f of failed) console.log(`FAILED: ${f.name} :: ${f.detail}`);
  process.exit(1);
}
