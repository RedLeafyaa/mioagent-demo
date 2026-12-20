#!/usr/bin/env node
// v101-docs-hunks-test.mjs — per-hunk AI review (COEDIT-DESIGN P1).
//
// Runs against an isolated temporary gateway (dynamic port, temp data dir,
// temp workspaces root, temp DSH_HOME, temp MCP Unix socket, fake browser
// manager). Never touches the live :8790 gateway or real user data.
//
// Covers:
//   - multi-hunk AI edit -> detail/changes expose hunks with index/oldText/newText;
//   - partial review selecting hunk 0 only -> new user partial-ai revision,
//     workspace updated with only that hunk, pending cleared;
//   - action=keep + hunks alias;
//   - selecting all hunks == Keep (no new revision), selecting none == Undo;
//   - stale / non-pending / head moved / external change -> 409 with
//     currentContent + diff + hint;
//   - corrupt base snapshot / truncated diff -> 409 HUNK_CONFLICT;
//   - concurrent partial requests create exactly one revision;
//   - clientEditId idempotency replay;
//   - api-client reviewDoc('partial') -> POST /api/mirror/docs/review;
//   - node --check on the changed source files.
//
// Run: node tests/v101-docs-hunks-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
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
const short = (value, max = 260) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text && text.length > max ? `${text.slice(0, max)}…` : text;
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v101-docs-hunks-'));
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
fs.writeFileSync(path.join(dshHome, '.anonymous-user-id'), 'v101-docs-hunks\n');
fs.writeFileSync(
  modelEnvFile,
  'DEEPSEEK_API_KEY=v101-docs-test-placeholder\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n',
  { mode: 0o600 },
);
const fakeDsh = path.join(fakeDir, 'fake-dsh.mjs');
fs.writeFileSync(
  fakeDsh,
  "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'V101_FAKE' }) + '\\n'); });\n",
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
    sessionId: 'sid-v101-hunks-fake-' + (sessions.length + 1),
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
    MIRROR_TRACE_INDEX: '0',
  },
  stdio: ['ignore', logFd, logFd],
});

function socketCall(pathname, { method = 'GET', token, headers = {}, body } = {}) {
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

async function tcpCall(method, pathname, { user = 'alice', tenant = 'default', conversation, body } = {}) {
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

const CONV = 'conv-v101-hunks';
const wsBase = path.join(workspacesRoot, 'default', 'alice', CONV);
const docsDir = path.join(dataDir, 'docs');
const indexFile = path.join(docsDir, 'index.json');
const readIndex = () => {
  try { return JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch { return { docs: {} }; }
};
const readRevisionsFile = (docId) => {
  try { return JSON.parse(fs.readFileSync(path.join(docsDir, `${docId}.revisions.json`), 'utf8')); } catch { return null; }
};
const readFile = (relPath) => fs.readFileSync(path.join(wsBase, ...relPath.split('/')), 'utf8');
const writeFile = (relPath, text) => {
  const target = path.join(wsBase, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, 'utf8');
};
const H = { conversation: CONV };

async function detailOf(docId, conversation = CONV) {
  const r = await tcpCall('GET', `/api/mirror/docs/${encodeURIComponent(docId)}`, { conversation });
  if (r.status !== 200) throw new Error(`detailOf failed ${r.status} ${short(r.text)}`);
  return r.data;
}

async function registerDoc(relPath, content) {
  writeFile(relPath, content);
  const r = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent(relPath)}`, H);
  if (r.status !== 200) throw new Error(`registerDoc failed ${relPath}: ${r.status} ${short(r.text)}`);
  return r.data.doc;
}

let aiToken = '';
async function aiEdit(docId, baseRevision, edits, summary = 'AI multi-hunk edit') {
  const r = await socketCall(`/internal/docs/${encodeURIComponent(docId)}/edits`, {
    method: 'POST',
    token: aiToken,
    body: { baseRevision, edits, summary, taskId: 'task-v101-hunks' },
  });
  return r;
}

try {
  const ready = await waitFor(async () => {
    try {
      const r = await fetch(`${BASE}/api/mirror/health`);
      return r.status === 200 && fs.existsSync(sockPath) && fs.existsSync(fakeManagerMarker);
    } catch {
      return false;
    }
  }, 30000, 150);
  if (!ready) {
    throw new Error(`temp gateway did not become ready; log:\n${fs.readFileSync(gwLog, 'utf8').slice(-3000)}`);
  }
  check('gateway: isolated temp gateway + MCP socket ready (not :8790)', true, `port=${port}`);

  aiToken = issueMcpToken({
    tenantId: 'default',
    userId: 'alice',
    conversationId: CONV,
    taskId: 'task-v101-hunks',
    ttlMs: 600000,
    nowMs: Date.now(),
  }).token;

  // =========================================================================
  // 1) Multi-hunk AI edit exposes index/oldText/newText in detail + changes
  // =========================================================================
  const multiRel = 'notes/multi.txt';
  const baseMulti = 'line one\nline two\nline three\nline four\nline five\nline six\n';
  const multi = await registerDoc(multiRel, baseMulti);
  const multiId = multi.docId;
  {
    const r = await aiEdit(multiId, 1, [
      { oldText: 'line one', newText: 'LINE ONE' },
      { oldText: 'line five', newText: 'LINE FIVE' },
    ], 'two hunks');
    const rev = r.data?.revision;
    const detail = await detailOf(multiId);
    const pendingHunks = detail.doc?.pendingHunks;
    check('AI: multi-hunk edit succeeds with pending review + 2 hunks with index',
      r.status === 200 && r.data?.ok === true && r.data?.actor === 'ai' && rev === 2
        && r.data?.pendingReviewRevision === 2
        && Array.isArray(r.data?.hunks) && r.data.hunks.length === 2
        && r.data.hunks.every((h, i) => h.index === i && typeof h.oldText === 'string' && typeof h.newText === 'string'),
      short(r.data));
    check('detail: pendingReviewRevision + pendingHunks (index/oldText/newText) + summary',
      detail.doc?.pendingReviewRevision === 2
        && detail.doc?.pendingReview === true
        && detail.doc?.pendingSummary === 'two hunks'
        && Array.isArray(pendingHunks) && pendingHunks.length === 2
        && pendingHunks[0].index === 0 && pendingHunks[0].oldText === 'line one\n' && pendingHunks[0].newText === 'LINE ONE\n'
        && pendingHunks[1].index === 1 && pendingHunks[1].oldText === 'line five\n' && pendingHunks[1].newText === 'LINE FIVE\n'
        && detail.pendingReview?.revision === 2 && detail.pendingReview?.summary === 'two hunks'
        && detail.pendingReview?.hunks?.length === 2 && detail.pendingReview.hunks[1].index === 1,
      short({ doc: detail.doc?.pendingHunks, pendingReview: detail.pendingReview }));
    const changes = await tcpCall('GET', `/api/mirror/docs/${encodeURIComponent(multiId)}/changes?since=1`, H);
    const change = (changes.data?.changes || []).find((c) => c.revision === 2);
    check('changes: pending revision hunks carry index/oldText/newText + summary',
      changes.status === 200 && change
        && change.summary === 'two hunks'
        && Array.isArray(change.hunks) && change.hunks.length === 2
        && change.hunks[0].index === 0 && change.hunks[0].oldText === 'line one\n' && change.hunks[0].newText === 'LINE ONE\n'
        && change.hunks[1].index === 1
        && changes.data?.pendingReview?.revision === 2,
      short(change));
  }

  // =========================================================================
  // 2) Partial: apply only hunk 0 -> new user partial-ai revision
  // =========================================================================
  {
    const aiContent = readFile(multiRel);
    const r = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: multiId, revision: 2, action: 'partial', hunks: [0], clientEditId: 'cid-partial-1' },
    });
    const expected = 'LINE ONE\nline two\nline three\nline four\nline five\nline six\n';
    const revs = readRevisionsFile(multiId)?.revisions || [];
    const newEntry = revs.find((rev) => rev.revision === 3);
    check('partial: selecting hunk 0 creates new user partial-ai revision (rev 3)',
      r.status === 200 && r.data?.ok === true && r.data?.revision === 3 && r.data?.headRevision === 3
        && r.data?.actor === 'user' && r.data?.changeKind === 'partial-ai'
        && r.data?.content === expected && r.data?.pendingReviewRevision === null
        && Array.isArray(r.data?.hunks) && r.data.hunks.every((h, i) => h.index === i),
      short(r.data));
    check('partial: workspace file updated with only hunk 0 applied',
      readFile(multiRel) === expected && aiContent !== expected);
    check('partial: revision ledger + index cleared pending; old AI rev marked undone',
      newEntry?.actor === 'user' && newEntry?.changeKind === 'partial-ai'
        && typeof newEntry?.summary === 'string' && newEntry.summary.includes('rev 2')
        && revs.find((rev) => rev.revision === 2)?.reviewState === 'undone'
        && readIndex().docs[multiId]?.pendingReviewRevision === undefined
        && readIndex().docs[multiId]?.headRevision === 3,
      short(newEntry));
    const after = await detailOf(multiId);
    check('partial: detail shows new head/content and no pending review',
      after.doc?.headRevision === 3 && after.doc?.content === expected
        && after.doc?.pendingReviewRevision === null && after.pendingReview === null,
      short(after.doc));

    // Idempotent replay with the same clientEditId must not create another revision.
    const replay = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: multiId, revision: 2, action: 'partial', hunks: [0], clientEditId: 'cid-partial-1' },
    });
    check('partial: clientEditId replay returns the same revision without a new write',
      replay.status === 200 && replay.data?.ok === true && replay.data?.revision === 3
        && replay.data?.idempotent === true && replay.data?.changed === false
        && replay.data?.content === expected
        && readRevisionsFile(multiId).revisions.at(-1).revision === 3,
      short(replay.data));
  }

  // =========================================================================
  // 3) action=keep + hunks alias applies the selected subset
  // =========================================================================
  {
    const ai = await aiEdit(multiId, 3, [
      { oldText: 'line two', newText: 'LINE TWO' },
      { oldText: 'line six', newText: 'LINE SIX' },
    ], 'alias hunks');
    const rev = ai.data?.revision;
    const r = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: multiId, revision: rev, action: 'keep', hunks: [1] },
    });
    const expected = 'LINE ONE\nline two\nline three\nline four\nline five\nLINE SIX\n';
    check('alias: action=keep with hunks applies only the selected hunk',
      ai.status === 200 && rev === 4 && r.status === 200 && r.data?.ok === true
        && r.data?.revision === 5 && r.data?.headRevision === 5
        && r.data?.actor === 'user' && r.data?.changeKind === 'partial-ai'
        && r.data?.content === expected && r.data?.pendingReviewRevision === null
        && readFile(multiRel) === expected
        && readIndex().docs[multiId]?.pendingReviewRevision === undefined
        && readRevisionsFile(multiId).revisions.find((x) => x.revision === rev)?.reviewState === 'undone',
      short(r.data));
  }

  // =========================================================================
  // 4) Selecting all hunks == Keep (no new revision)
  // =========================================================================
  {
    const beforeDetail = await detailOf(multiId);
    const ai = await aiEdit(multiId, beforeDetail.doc.headRevision, [
      { oldText: 'line two', newText: 'LINE TWO' },
      { oldText: 'line four', newText: 'LINE FOUR' },
    ], 'select all');
    const rev = ai.data?.revision;
    const aiContent = readFile(multiRel);
    const all = await detailOf(multiId);
    const indexes = (all.doc?.pendingHunks || []).map((h) => h.index);
    const r = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: multiId, revision: rev, action: 'partial', hunks: indexes },
    });
    const revs = readRevisionsFile(multiId).revisions;
    check('all-selected: keep semantics (no new revision, pending cleared, content unchanged)',
      ai.status === 200 && indexes.length === 2 && r.status === 200 && r.data?.ok === true
        && r.data?.acceptedRevision === rev && r.data?.headRevision === rev && r.data?.revision === rev
        && r.data?.reviewState === 'kept' && r.data?.reviewAction === 'keep'
        && r.data?.changed === false && r.data?.content === aiContent
        && r.data?.pendingReviewRevision === null && Array.isArray(r.data?.hunks)
        && readFile(multiRel) === aiContent
        && revs.at(-1).revision === rev
        && revs.find((x) => x.revision === rev)?.reviewState === 'kept'
        && readIndex().docs[multiId]?.pendingReviewRevision === undefined,
      short(r.data));
  }

  // =========================================================================
  // 5) Selecting 0 hunks == Undo (new revert-ai revision restoring base)
  // =========================================================================
  {
    const beforeDetail = await detailOf(multiId);
    const preAi = beforeDetail.doc.content;
    const ai = await aiEdit(multiId, beforeDetail.doc.headRevision, [
      { oldText: 'line three', newText: 'LINE THREE' },
    ], 'select none');
    const rev = ai.data?.revision;
    const r = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: multiId, revision: rev, action: 'partial', hunks: [] },
    });
    const revs = readRevisionsFile(multiId).revisions;
    check('none-selected: undo semantics (new revert-ai revision, base content restored)',
      ai.status === 200 && r.status === 200 && r.data?.ok === true
        && r.data?.revision === rev + 1 && r.data?.headRevision === rev + 1
        && r.data?.changeKind === 'revert-ai' && r.data?.revertedRevisionId === rev
        && r.data?.actor === 'user' && r.data?.content === preAi
        && r.data?.pendingReviewRevision === null
        && readFile(multiRel) === preAi
        && revs.at(-1)?.changeKind === 'revert-ai' && revs.at(-1)?.actor === 'user'
        && revs.find((x) => x.revision === rev)?.reviewState === 'undone'
        && readIndex().docs[multiId]?.pendingReviewRevision === undefined,
      short(r.data));
  }

  // =========================================================================
  // 6) Stale / non-pending / head moved / external edit -> 409 with content+diff
  // =========================================================================
  {
    const headBefore = (await detailOf(multiId)).doc.headRevision;
    // Replaying a revision that is no longer pending.
    const nonPending = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: multiId, revision: headBefore - 1, action: 'partial', hunks: [0] },
    });
    const beforeContent = readFile(multiRel);
    check('409: partial on a non-pending revision -> NOT_PENDING_REVIEW with hint/current/diff',
      nonPending.status === 409 && nonPending.data?.ok === false
        && nonPending.data?.error === 'NOT_PENDING_REVIEW'
        && nonPending.data?.retryable === false
        && typeof nonPending.data?.hint === 'string'
        && nonPending.data?.currentRevision === headBefore
        && Array.isArray(nonPending.data?.changesSinceBase)
        && typeof nonPending.data?.currentContent === 'string'
        && readFile(multiRel) === beforeContent,
      short(nonPending.data));

    // AI edit pending rev R; user saves based on R -> head moves, pending clears.
    const ai = await aiEdit(multiId, headBefore, [
      { oldText: 'line five', newText: 'LINE FIVE' },
    ], 'head moved');
    const pendingRev = ai.data?.revision;
    const userSave = await tcpCall('PUT', `/api/mirror/docs/${encodeURIComponent(multiId)}`, {
      ...H,
      body: { baseRevision: pendingRev, content: 'user override after pending\n' },
    });
    const headMoved = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: multiId, revision: pendingRev, action: 'partial', hunks: [0] },
    });
    check('409: head moved after pending -> conflict with currentRevision/content/diff',
      ai.status === 200 && userSave.status === 200
        && headMoved.status === 409
        && ['NOT_PENDING_REVIEW', 'REVERT_CONFLICT'].includes(headMoved.data?.error)
        && headMoved.data?.currentRevision === pendingRev + 1
        && typeof headMoved.data?.hint === 'string'
        && headMoved.data?.currentContent === 'user override after pending\n'
        && Array.isArray(headMoved.data?.changesSinceBase)
        && readFile(multiRel) === 'user override after pending\n'
        && readIndex().docs[multiId]?.pendingReviewRevision === undefined,
      short(headMoved.data));

    // External workspace edit after pending: reconcile clears pending and 409s.
    const headNow = (await detailOf(multiId)).doc.headRevision;
    const ai2 = await aiEdit(multiId, headNow, [
      { oldText: 'user override', newText: 'AI override' },
    ], 'external conflict');
    const pendingRev2 = ai2.data?.revision;
    writeFile(multiRel, 'external file change\n');
    const external = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: multiId, revision: pendingRev2, action: 'partial', hunks: [0] },
    });
    check('409: external edit while pending -> reconcile + conflict with current content/diff',
      ai2.status === 200 && external.status === 409
        && ['NOT_PENDING_REVIEW', 'REVERT_CONFLICT'].includes(external.data?.error)
        && external.data?.currentRevision >= pendingRev2 + 1
        && external.data?.currentContent === 'external file change\n'
        && typeof external.data?.hint === 'string'
        && Array.isArray(external.data?.changesSinceBase)
        && external.data.changesSinceBase.some((c) => c.actor === 'external')
        && readFile(multiRel) === 'external file change\n'
        && readIndex().docs[multiId]?.pendingReviewRevision === undefined,
      short(external.data));

    // Invalid selection -> 400 INVALID_ARGUMENT (never writes).
    const headBad = (await detailOf(multiId)).doc.headRevision;
    const aiBad = await aiEdit(multiId, headBad, [
      { oldText: 'external file change', newText: 'pending bad index' },
    ], 'bad index');
    const badIndex = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: multiId, revision: aiBad.data?.revision, action: 'partial', hunks: [99] },
    });
    check('400: out-of-range hunk index -> INVALID_ARGUMENT, nothing written',
      badIndex.status === 400 && badIndex.data?.error === 'INVALID_ARGUMENT'
        && readFile(multiRel) === 'pending bad index\n',
      short(badIndex.data));
    // Leave this doc clean for cleanup; not used further.
  }

  // =========================================================================
  // 7) HUNK_CONFLICT: corrupt base snapshot + truncated diff
  // =========================================================================
  {
    const rel = 'notes/conflict.txt';
    const base = 'a\nb\nc\nd\n';
    const doc = await registerDoc(rel, base);
    const id = doc.docId;
    const ai = await aiEdit(id, 1, [
      { oldText: 'a', newText: 'A' },
      { oldText: 'd', newText: 'D' },
    ], 'conflict doc');
    const rev = ai.data?.revision;
    const aiContent = readFile(rel);
    // Corrupt the pre-AI base snapshot so hunks no longer match.
    fs.writeFileSync(path.join(docsDir, `${id}.rev-${rev}.base`), 'garbage base\n', 'utf8');
    const r = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: id, revision: rev, action: 'partial', hunks: [0] },
    });
    const revsAfter = readRevisionsFile(id).revisions;
    check('HUNK_CONFLICT: hunk/base mismatch -> 409 with hint/currentContent/diff, no write',
      ai.status === 200 && r.status === 409 && r.data?.ok === false
        && r.data?.error === 'HUNK_CONFLICT' && r.data?.retryable === false
        && typeof r.data?.hint === 'string' && r.data.hint.length > 0
        && r.data?.currentRevision === rev
        && r.data?.currentContent === aiContent
        && Array.isArray(r.data?.changesSinceBase)
        && r.data.changesSinceBase.some((c) => c.revision === rev)
        && readFile(rel) === aiContent
        && revsAfter.at(-1).revision === rev
        && readIndex().docs[id]?.pendingReviewRevision === rev,
      short(r.data));

    // Truncated hunk list: proper subset is unsafe -> HUNK_CONFLICT.
    const truncRel = 'notes/trunc.txt';
    const rows = Array.from({ length: 30 }, (_, i) => `row ${String(i + 1).padStart(2, '0')}`).join('\n') + '\n';
    const truncDoc = await registerDoc(truncRel, rows);
    const edits = [];
    for (let line = 1; line <= 27; line += 2) {
      const from = `row ${String(line).padStart(2, '0')}`;
      edits.push({ oldText: from, newText: `ROW ${String(line).padStart(2, '0')}` });
    }
    const truncAi = await aiEdit(truncDoc.docId, 1, edits, 'many hunks');
    const truncRev = truncAi.data?.revision;
    const truncEntry = readRevisionsFile(truncDoc.docId).revisions.find((x) => x.revision === truncRev);
    const truncDetail = await detailOf(truncDoc.docId);
    const truncAiContent = readFile(truncRel);
    const truncPartial = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H,
      body: { docId: truncDoc.docId, revision: truncRev, action: 'partial', hunks: [0] },
    });
    check('HUNK_CONFLICT: truncated diff rejects a proper subset with 409 + hint/current/diff',
      truncAi.status === 200 && truncEntry?.truncated === true
        && Array.isArray(truncEntry?.hunks) && truncEntry.hunks.length === 12
        && Array.isArray(truncDetail.doc?.pendingHunks) && truncDetail.doc.pendingHunks.length === 12
        && truncDetail.doc.pendingHunks.every((h, i) => h.index === i)
        && truncPartial.status === 409 && truncPartial.data?.error === 'HUNK_CONFLICT'
        && typeof truncPartial.data?.hint === 'string' && truncPartial.data.hint.includes('截断')
        && truncPartial.data?.currentRevision === truncRev
        && typeof truncPartial.data?.currentContent === 'string'
        && truncPartial.data.currentContent === truncAiContent
        && Array.isArray(truncPartial.data?.changesSinceBase)
        && readFile(truncRel) === truncAiContent
        && readIndex().docs[truncDoc.docId]?.pendingReviewRevision === truncRev,
      short({ entry: truncEntry && { truncated: truncEntry.truncated, hunks: truncEntry.hunks?.length }, partial: truncPartial.data }));
  }

  // =========================================================================
  // 8) Concurrency: simultaneous partial requests create exactly one revision
  // =========================================================================
  {
    const rel = 'notes/concurrent.txt';
    const base = 'one\ntwo\nthree\nfour\n';
    const doc = await registerDoc(rel, base);
    const id = doc.docId;
    const ai = await aiEdit(id, 1, [
      { oldText: 'one', newText: 'ONE' },
      { oldText: 'three', newText: 'THREE' },
    ], 'concurrent');
    const rev = ai.data?.revision;
    const beforeCount = readRevisionsFile(id).revisions.length;
    const requests = await Promise.all([
      tcpCall('POST', '/api/mirror/docs/review', {
        ...H, body: { docId: id, revision: rev, action: 'partial', hunks: [0] },
      }),
      tcpCall('POST', '/api/mirror/docs/review', {
        ...H, body: { docId: id, revision: rev, action: 'partial', hunks: [1] },
      }),
      tcpCall('POST', '/api/mirror/docs/review', {
        ...H, body: { docId: id, revision: rev, action: 'partial', hunks: [0, 1] },
      }),
    ]);
    const winners = requests.filter((r) => r.status === 200);
    const losers = requests.filter((r) => r.status === 409);
    const winner = winners[0];
    const revsAfter = readRevisionsFile(id).revisions;
    check('concurrency: exactly one partial wins, others 409; one new revision + consistent file',
      ai.status === 200 && winners.length === 1 && losers.length === 2
        && losers.every((r) => ['NOT_PENDING_REVIEW', 'REVERT_CONFLICT'].includes(r.data?.error)
          && typeof r.data?.currentRevision === 'number' && typeof r.data?.hint === 'string')
        && winner.data?.actor === 'user' && winner.data?.headRevision === rev + 1
        && readIndex().docs[id]?.headRevision === rev + 1
        && readIndex().docs[id]?.pendingReviewRevision === undefined
        && revsAfter.length === beforeCount + 1 && revsAfter.at(-1).revision === rev + 1
        && readFile(rel) === winner.data?.content
        && readRevisionsFile(id).revisions.find((x) => x.revision === rev)?.reviewState === 'undone',
      short({ wins: winners.length, statuses: requests.map((r) => r.status), content: winner.data?.content }));
  }

  // =========================================================================
  // 9) api-client: reviewDoc('partial') -> POST /api/mirror/docs/review
  // =========================================================================
  {
    const apiMod = await import(pathToFileURL(path.join(REPO, 'web/js/net/api-client.js')).href);
    const calls = [];
    const api = apiMod.createApiClient({
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({ ok: true, revision: 8, headRevision: 8 }),
          blob: async () => new Blob(['{}']),
        };
      },
      identity: { headers: () => ({ 'X-User-Id': 'alice', 'X-Conversation-Id': CONV }) },
    });
    await api.reviewDoc('doc_abc', 7, 'partial', { hunks: [0, 2], clientEditId: 'cid-x' });
    const call = calls[0];
    const body = JSON.parse(call?.init?.body || '{}');
    check('api-client: partial posts {action,docId,revision,hunks,clientEditId} to /api/mirror/docs/review',
      call?.url === '/api/mirror/docs/review' && call.init.method === 'POST'
        && body.action === 'partial' && body.docId === 'doc_abc' && body.revision === 7
        && Array.isArray(body.hunks) && body.hunks.join(',') === '0,2'
        && body.clientEditId === 'cid-x'
        && call.init.headers['X-User-Id'] === 'alice' && call.init.headers['X-Conversation-Id'] === CONV,
      short({ url: call?.url, body }));
    await api.reviewDoc('doc_abc', 7, 'keep');
    await api.reviewDoc('doc_abc', 7, 'undo');
    check('api-client: keep/undo still hit /accept and /revert routes',
      calls[1]?.url === '/api/mirror/docs/doc_abc/accept' && calls[1]?.init.method === 'POST'
        && JSON.parse(calls[1].init.body).revision === 7
        && calls[2]?.url === '/api/mirror/docs/doc_abc/revert'
        && JSON.parse(calls[2].init.body).revision === 7,
      calls.slice(1).map((c) => c.url).join(','));
  }

  // =========================================================================
  // 10) node --check on the changed source files
  // =========================================================================
  {
    const files = [
      'mirror-gateway/docs/store.js',
      'mirror-gateway/server.js',
      'web/js/components/docs-viewer.js',
      'web/js/net/api-client.js',
      'web/js/i18n.js',
    ];
    const bad = [];
    for (const rel of files) {
      const r = spawnSync(process.execPath, ['--check', path.join(REPO, rel)], { encoding: 'utf8' });
      if (r.status !== 0) bad.push(`${rel}: ${(r.stderr || '').trim()}`);
    }
    check('node --check passes for changed JS files', bad.length === 0, bad.join(' | '));
  }
} catch (error) {
  check('test harness completed without exception', false, String(error?.stack || error));
} finally {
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
console.log(`\n== v101 docs hunks: ${checks.length - failed.length}/${checks.length} passed ==`);
if (failed.length) {
  for (const f of failed) console.log(`FAILED: ${f.name} :: ${f.detail}`);
  process.exit(1);
}
