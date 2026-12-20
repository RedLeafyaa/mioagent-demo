#!/usr/bin/env node
// v99-docs-backend-test.mjs — offline regression for the R1 docs backend
// (COEDIT-DESIGN.md §4/§5.1): store + HTTP API + MCP-socket AI edits + cleanup.
//
// Runs against an isolated temporary gateway (dynamic port, temp data dir,
// temp workspaces root, temp DSH_HOME, temp MCP Unix socket, fake browser
// manager). Never touches the live :8790 gateway or real user data.
//
// Run: node tests/v99-docs-backend-test.mjs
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
const short = (value, max = 200) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text && text.length > max ? `${text.slice(0, max)}…` : text;
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v99-docs-backend-'));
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
fs.writeFileSync(path.join(dshHome, '.anonymous-user-id'), 'v99-docs-backend\n');
fs.writeFileSync(
  modelEnvFile,
  'DEEPSEEK_API_KEY=v99-docs-test-placeholder\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n',
  { mode: 0o600 },
);
const fakeDsh = path.join(fakeDir, 'fake-dsh.mjs');
fs.writeFileSync(
  fakeDsh,
  "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'V99_DOCS_FAKE' }) + '\\n'); });\n",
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
    sessionId: 'sid-v99-docs-fake-' + (sessions.length + 1),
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

// Configure BEFORE importing agent-runner: config snapshots MIRROR_* at import.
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
const { DocsStore } = await import(pathToFileURL(path.join(REPO, 'mirror-gateway/docs/store.js')).href);

const MAX_REVISIONS = 3; // gateway env override so pruning is cheap to test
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
    MIRROR_DOCS_MAX_REVISIONS: String(MAX_REVISIONS),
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

async function tcpRaw(pathname, { user = 'alice', tenant = 'default', conversation } = {}) {
  const headers = {};
  if (user) headers['X-User-Id'] = user;
  headers['X-Tenant-Id'] = tenant;
  if (conversation) headers['X-Conversation-Id'] = conversation;
  const res = await fetch(BASE + pathname, { headers });
  const buffer = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buffer };
}

const CONV = 'conv-docs';
const wsBase = path.join(workspacesRoot, 'default', 'alice', CONV);
const docsDir = path.join(dataDir, 'docs');
const indexFile = path.join(docsDir, 'index.json');
const readIndex = () => {
  try { return JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch { return { docs: {} }; }
};
const docFilesFor = (docId) => {
  try { return fs.readdirSync(docsDir).filter((name) => name.startsWith(`${docId}.`)); } catch { return []; }
};
const readRevisionsFile = (docId) => {
  try { return JSON.parse(fs.readFileSync(path.join(docsDir, `${docId}.revisions.json`), 'utf8')); } catch { return null; }
};
const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'ascii');

// Seed the workspace files.
fs.mkdirSync(path.join(wsBase, 'notes'), { recursive: true });
fs.mkdirSync(path.join(wsBase, 'src'), { recursive: true });
fs.mkdirSync(path.join(wsBase, 'uploads', 'parts'), { recursive: true });
fs.mkdirSync(path.join(wsBase, 'node_modules', 'pkg'), { recursive: true });
fs.mkdirSync(path.join(wsBase, 'sub'), { recursive: true });
fs.writeFileSync(path.join(wsBase, 'notes', 'plan.md'), '# Plan\nline2\nTODO one TODO two\n', 'utf8');
fs.writeFileSync(path.join(wsBase, 'src', 'app.js'), 'const a = 1;\nconsole.log(a);\n', 'utf8');
fs.writeFileSync(path.join(wsBase, 'uploads', 'report.pdf'), pdfBytes);
fs.writeFileSync(path.join(wsBase, 'uploads', 'note.txt'), 'upload note text\n', 'utf8');
fs.writeFileSync(path.join(wsBase, 'uploads', 'fake.pdf'), '<html>not a pdf</html>', 'utf8');
fs.writeFileSync(path.join(wsBase, 'uploads', 'parts', 'seg1.txt'), 'part text', 'utf8');
fs.writeFileSync(path.join(wsBase, '.hidden.md'), 'hidden', 'utf8');
fs.writeFileSync(path.join(wsBase, 'secret.md'), 'secret', 'utf8');
fs.writeFileSync(path.join(wsBase, 'node_modules', 'pkg', 'readme.md'), 'nm', 'utf8');
fs.writeFileSync(path.join(wsBase, 'sub', 'binary.txt'), Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
fs.writeFileSync(path.join(wsBase, 'large.txt'), 'L'.repeat(600 * 1024), 'utf8');
fs.writeFileSync(path.join(wsBase, 'huge.txt'), 'H'.repeat(1600 * 1024), 'utf8');
fs.writeFileSync(path.join(tmpRoot, 'outside.md'), 'outside secret\n', 'utf8');
try {
  fs.symlinkSync(path.join(tmpRoot, 'outside.md'), path.join(wsBase, 'link.md'));
} catch { /* symlink may be unavailable */ }

const H = { conversation: CONV };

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

  let planDocId = '';
  let head = 0;
  let planContent = '';
  const reloadPlan = async (conversation = CONV) => {
    const r = await tcpCall('GET', `/api/mirror/docs/${planDocId}`, { conversation });
    if (r.status !== 200) throw new Error(`reloadPlan failed ${r.status} ${short(r.text)}`);
    head = r.data.doc.headRevision;
    planContent = r.data.doc.content;
    return r;
  };

  // =========================================================================
  // 1) list (scan rules, kinds, pagination)
  // =========================================================================
  {
    const r = await tcpCall('GET', `/api/mirror/docs?conversationId=${CONV}`, { conversation: CONV });
    const docs = r.data?.docs || [];
    const byRel = new Map(docs.map((d) => [d.relPath, d]));
    check('list: 200 + docs[]', r.status === 200 && r.data?.ok === true && Array.isArray(docs), short(r.text));
    check('list: includes workspace text/code + uploads top-level + pdf',
      byRel.has('notes/plan.md') && byRel.get('notes/plan.md').kind === 'md'
        && byRel.has('src/app.js') && byRel.get('src/app.js').kind === 'code'
        && byRel.has('uploads/note.txt') && byRel.get('uploads/note.txt').kind === 'text'
        && byRel.has('uploads/report.pdf') && byRel.get('uploads/report.pdf').kind === 'pdf',
      JSON.stringify([...byRel.keys()]));
    check('list: PDF read-only/untracked, text untracked with null revision',
      byRel.get('uploads/report.pdf')?.editable === false
        && byRel.get('uploads/report.pdf')?.readOnly === true
        && byRel.get('uploads/report.pdf')?.tracked === false
        && byRel.get('uploads/report.pdf')?.headRevision === null
        && byRel.get('notes/plan.md')?.tracked === false
        && byRel.get('notes/plan.md')?.headRevision === null
        && byRel.get('notes/plan.md')?.pendingReview === false,
      short(byRel.get('notes/plan.md')));
    check('list: excludes uploads/parts, hidden, sensitive, node_modules, symlink, >1.5MB',
      !docs.some((d) => d.relPath.startsWith('uploads/parts/'))
        && !byRel.has('.hidden.md') && !byRel.has('secret.md')
        && !docs.some((d) => d.relPath.startsWith('node_modules/'))
        && !byRel.has('link.md') && !byRel.has('huge.txt'),
      JSON.stringify([...byRel.keys()]));
    check('list: 512KB-1.5MB text listed but editable:false',
      byRel.has('large.txt') && byRel.get('large.txt').editable === false,
      short(byRel.get('large.txt')));
    check('list: never exposes host absolute paths', !r.text.includes(tmpRoot) && !r.text.includes(workspacesRoot));
    const page = await tcpCall('GET', `/api/mirror/docs?conversationId=${CONV}&limit=1&offset=0`, { conversation: CONV });
    check('list: limit/offset pagination', page.status === 200 && (page.data?.docs || []).length === 1
      && page.data?.total === docs.length && page.data?.limit === 1, short(page.data?.total));
  }

  // =========================================================================
  // 2) read / register
  // =========================================================================
  {
    const r = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('notes/plan.md')}`, H);
    planDocId = r.data?.doc?.docId || '';
    check('read: GET /file?path registers rev1',
      r.status === 200 && r.data?.ok === true && /^doc_[a-f0-9]{16}$/.test(planDocId)
        && r.data.doc.headRevision === 1 && r.data.doc.tracked === true
        && r.data.doc.content === '# Plan\nline2\nTODO one TODO two\n'
        && typeof r.data.doc.contentHash === 'string' && r.data.doc.contentHash.startsWith('sha256:'),
      short(r.data?.doc));
    check('read: initial changesSinceLastRead has the initial revision',
      r.data?.changesSinceLastRead?.toRevision === 1
        && r.data.changesSinceLastRead.changes.some((c) => c.revision === 1 && c.actor === 'initial'),
      short(r.data?.changesSinceLastRead));
    const byId = await tcpCall('GET', `/api/mirror/docs/${planDocId}`, H);
    check('read: GET /:docId returns content + meta', byId.status === 200
      && byId.data?.doc?.content === '# Plan\nline2\nTODO one TODO two\n'
      && byId.data.doc.relPath === 'notes/plan.md'
      && byId.data.doc.pendingReviewRevision === null);
    const alias = await tcpCall('GET', `/api/mirror/docs/read?path=${encodeURIComponent('notes/plan.md')}`, H);
    check('read: /read alias works', alias.status === 200 && alias.data?.doc?.headRevision === 1);
    const mode = fs.statSync(indexFile).mode & 0o777;
    const dirMode = fs.statSync(docsDir).mode & 0o777;
    check('storage: index.json 0600 and .data/docs 0700', mode === 0o600 && dirMode === 0o700,
      `index=${mode.toString(8)} dir=${dirMode.toString(8)}`);
    check('read: TCP UI GET does not advance AI seenRevision',
      readIndex().docs[planDocId]?.seenRevision === 0,
      `seen=${readIndex().docs[planDocId]?.seenRevision}`);
  }

  // =========================================================================
  // 3) save CAS success / STALE_REVISION / idempotency / concurrency
  // =========================================================================
  {
    const content2 = '# Plan\nline2 user\nline3\nTODO one TODO two\n';
    const save = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, {
      ...H,
      body: { baseRevision: 1, content: content2, summary: 'user edit' },
    });
    check('save: PUT with matching base succeeds (rev2, actor user, hunks)',
      save.status === 200 && save.data?.ok === true && save.data?.revision === 2
        && save.data?.headRevision === 2 && save.data?.actor === 'user'
        && Array.isArray(save.data?.hunks) && save.data.hunks.length > 0,
      short(save.data));
    check('save: workspace file updated atomically', fs.readFileSync(path.join(wsBase, 'notes', 'plan.md'), 'utf8') === content2);

    const stale = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, {
      ...H,
      body: { baseRevision: 1, content: '# Plan\nstale overwrite\n' },
    });
    check('save: stale base -> 409 STALE_REVISION with currentRevision/content/diff',
      stale.status === 409 && stale.data?.ok === false && stale.data?.error === 'STALE_REVISION'
        && stale.data?.retryable === false && typeof stale.data?.hint === 'string'
        && stale.data?.currentRevision === 2
        && String(stale.data?.currentContentHash || '').startsWith('sha256:')
        && Array.isArray(stale.data?.changesSinceBase) && stale.data.changesSinceBase.length === 1
        && stale.data.changesSinceBase[0].revision === 2 && stale.data.changesSinceBase[0].actor === 'user'
        && stale.data?.currentContent === content2,
      short(stale.data));
    check('save: stale write did not touch the file',
      fs.readFileSync(path.join(wsBase, 'notes', 'plan.md'), 'utf8') === content2);

    const noBase = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, { ...H, body: { content: 'x' } });
    const zeroBase = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, { ...H, body: { baseRevision: 0, content: 'x' } });
    const badBase = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, { ...H, body: { baseRevision: '2', content: 'x' } });
    check('save: missing/0/non-int baseRevision -> 400 INVALID_BASE_REVISION',
      noBase.status === 400 && noBase.data?.error === 'INVALID_BASE_REVISION'
        && zeroBase.status === 400 && zeroBase.data?.error === 'INVALID_BASE_REVISION'
        && badBase.status === 400 && badBase.data?.error === 'INVALID_BASE_REVISION',
      `${noBase.status}/${zeroBase.status}/${badBase.status}`);

    const same = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, { ...H, body: { baseRevision: 2, content: content2 } });
    check('save: unchanged content is a no-op (no new revision)',
      same.status === 200 && same.data?.revision === 2 && same.data?.unchanged === true, short(same.data));

    const content3 = '# Plan\nv3\nTODO one TODO two\n';
    const idem1 = await tcpCall('POST', '/api/mirror/docs/save', {
      ...H,
      body: { path: 'notes/plan.md', baseRevision: 2, content: content3, clientEditId: 'cid-1' },
    });
    const idem2 = await tcpCall('POST', '/api/mirror/docs/save', {
      ...H,
      body: { path: 'notes/plan.md', baseRevision: 2, content: content3, clientEditId: 'cid-1' },
    });
    check('save: clientEditId idempotency replays the same revision',
      idem1.status === 200 && idem1.data?.revision === 3
        && idem2.status === 200 && idem2.data?.revision === 3 && idem2.data?.idempotent === true
        && readRevisionsFile(planDocId)?.revisions?.at(-1)?.revision === 3,
      `${short(idem1.data)} / ${short(idem2.data)}`);
    const idemConflict = await tcpCall('POST', '/api/mirror/docs/save', {
      ...H,
      body: { path: 'notes/plan.md', baseRevision: 3, content: '# Plan\nother\n', clientEditId: 'cid-1' },
    });
    check('save: same clientEditId with different request -> 409 IDEMPOTENCY_CONFLICT',
      idemConflict.status === 409 && idemConflict.data?.error === 'IDEMPOTENCY_CONFLICT', short(idemConflict.data));

    const cA = '# Plan\nconcurrent A\n';
    const cB = '# Plan\nconcurrent B\n';
    const [rA, rB] = await Promise.all([
      tcpCall('PUT', `/api/mirror/docs/${planDocId}`, { ...H, body: { baseRevision: 3, content: cA } }),
      tcpCall('PUT', `/api/mirror/docs/${planDocId}`, { ...H, body: { baseRevision: 3, content: cB } }),
    ]);
    const successes = [rA, rB].filter((r) => r.status === 200);
    const staleR = [rA, rB].filter((r) => r.status === 409 && r.data?.error === 'STALE_REVISION');
    const winner = successes[0];
    check('concurrency: two saves on the same base -> exactly one 200 + one 409 STALE_REVISION',
      successes.length === 1 && staleR.length === 1 && winner.data?.revision === 4,
      `${rA.status}/${rA.data?.error || ''} vs ${rB.status}/${rB.data?.error || ''}`);
    await reloadPlan();
    const expectedWinner = winner === rA ? cA : cB;
    check('concurrency: workspace file equals the winning save', planContent === expectedWinner && head === 4);

    const ch = await tcpCall('GET', `/api/mirror/docs/${planDocId}/changes?since=0`, H);
    check('changes: retention trimmed to MAX_REVISIONS and truncated:true',
      ch.status === 200 && ch.data?.headRevision === 4 && ch.data?.truncated === true
        && ch.data?.oldestAvailableRevision === 2
        && ch.data.changes.map((c) => c.revision).join(',') === '2,3,4',
      short(ch.data));
    const chFresh = await tcpCall('GET', `/api/mirror/docs/${planDocId}/changes?since=3`, H);
    check('changes: since within retained range is not truncated',
      chFresh.status === 200 && chFresh.data?.truncated === false
        && chFresh.data.changes.map((c) => c.revision).join(',') === '4',
      short(chFresh.data));
    const badSince = await tcpCall('GET', `/api/mirror/docs/${planDocId}/changes?since=abc`, H);
    check('changes: invalid since -> 400', badSince.status === 400, short(badSince.data));
  }

  // =========================================================================
  // 4) external reconciliation
  // =========================================================================
  {
    await reloadPlan();
    fs.writeFileSync(path.join(wsBase, 'notes', 'plan.md'), `${planContent}\nexternal line\n`, 'utf8');
    const ext = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('notes/plan.md')}`, H);
    check('external: access-time reconcile records actor=external revision + hunks',
      ext.status === 200 && ext.data?.externalChanged === true
        && ext.data.doc.headRevision === head + 1 && ext.data.doc.updatedBy === 'external'
        && ext.data.changesSinceLastRead.changes.some((c) => c.actor === 'external'
          && Array.isArray(c.hunks) && c.hunks.some((h) => String(h.newText).includes('external line'))),
      short(ext.data?.doc));
    const extHead = ext.data.doc.headRevision;
    const list = await tcpCall('GET', `/api/mirror/docs?conversationId=${CONV}`, { conversation: CONV });
    const item = (list.data?.docs || []).find((d) => d.docId === planDocId);
    check('external: list light-reconciles tracked docs and exposes updatedBy',
      item?.headRevision === extHead && item?.updatedBy === 'external', short(item));
    const listAgain = await tcpCall('GET', `/api/mirror/docs?conversationId=${CONV}`, { conversation: CONV });
    const itemAgain = (listAgain.data?.docs || []).find((d) => d.docId === planDocId);
    check('external: repeated list does not add revisions (hash stable)',
      itemAgain?.headRevision === extHead);
    const ch = await tcpCall('GET', `/api/mirror/docs/${planDocId}/changes?since=${extHead - 1}`, H);
    check('external: changes endpoint exposes external revision',
      ch.status === 200 && ch.data.changes.at(-1)?.actor === 'external'
        && ch.data.changes.at(-1)?.changeKind === 'external', short(ch.data.changes?.at(-1)));
    await reloadPlan();
  }

  // =========================================================================
  // 5) AI via MCP socket: seen, edits, CAS, atomic failure, actor enforcement
  // =========================================================================
  const nowMs = Date.now();
  const aiToken = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: CONV, taskId: 'task-ai', ttlMs: 600000, nowMs,
  }).token;
  {
    const mcpList = await socketCall('/api/mirror/docs', { token: aiToken });
    check('MCP: GET /api/mirror/docs allowed and scoped to token conversation',
      mcpList.status === 200 && (mcpList.data?.docs || []).some((d) => d.docId === planDocId),
      `${mcpList.status} ${short(mcpList.data)}`);
    const internalList = await socketCall('/internal/docs/list', { token: aiToken });
    check('MCP: GET /internal/docs/list returns docs',
      internalList.status === 200 && internalList.data?.ok === true
        && (internalList.data.docs || []).some((d) => d.docId === planDocId), short(internalList.data));

    const read1 = await socketCall(`/internal/docs/${planDocId}`, { token: aiToken });
    check('MCP: internal docs GET returns content + changesSinceLastRead, advances seen',
      read1.status === 200 && read1.data?.ok === true
        && read1.data.doc.docId === planDocId && typeof read1.data.doc.content === 'string'
        && Array.isArray(read1.data.changesSinceLastRead?.changes)
        && readIndex().docs[planDocId]?.seenRevision === head,
      `${read1.status} seen=${readIndex().docs[planDocId]?.seenRevision} head=${head}`);

    // User saves after the AI read; TCP GET must not hide it from the AI.
    const userContent = '# Plan\nuser after ai read\nTODO one TODO two\n';
    const userSave = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, {
      ...H, body: { baseRevision: head, content: userContent },
    });
    check('setup: user save after AI read -> rev', userSave.status === 200 && userSave.data?.revision === head + 1,
      short(userSave.data));
    const tcpGet = await tcpCall('GET', `/api/mirror/docs/${planDocId}`, H);
    check('seen: TCP UI GET still leaves seenRevision untouched',
      tcpGet.status === 200 && readIndex().docs[planDocId]?.seenRevision === head,
      `seen=${readIndex().docs[planDocId]?.seenRevision}`);
    const read2 = await socketCall(`/internal/docs/${planDocId}`, { token: aiToken });
    check('seen: MCP doc_read returns changesSinceLastRead with the user revision',
      read2.status === 200
        && read2.data.changesSinceLastRead.changes.some((c) => c.actor === 'user' && c.revision === head + 1),
      short(read2.data?.changesSinceLastRead));
    const read3 = await socketCall(`/internal/docs/${planDocId}`, { token: aiToken });
    check('seen: second MCP doc_read has empty changesSinceLastRead',
      read3.status === 200 && (read3.data.changesSinceLastRead.changes || []).length === 0,
      short(read3.data?.changesSinceLastRead));
    await reloadPlan();

    // STALE for AI
    const staleAi = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST',
      token: aiToken,
      body: { baseRevision: head - 1, edits: [{ oldText: 'user after ai read', newText: 'nope' }] },
    });
    check('AI: stale base -> 409 STALE_REVISION with currentRevision + changesSinceBase',
      staleAi.status === 409 && staleAi.data?.error === 'STALE_REVISION'
        && staleAi.data?.currentRevision === head
        && Array.isArray(staleAi.data?.changesSinceBase) && staleAi.data.changesSinceBase.length >= 1,
      short(staleAi.data));
    check('AI: stale edit did not write the file',
      fs.readFileSync(path.join(wsBase, 'notes', 'plan.md'), 'utf8') === planContent);

    // successful AI edit
    const aiEdit = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST',
      token: aiToken,
      body: {
        baseRevision: head,
        edits: [{ oldText: 'user after ai read', newText: 'AI edited line' }],
        summary: 'ai edit',
        actor: 'user', // must be ignored: actor is forced by the MCP route
      },
    });
    const aiRev = aiEdit.data?.revision;
    check('AI: anchored edit succeeds with actor=ai, taskId, pending review',
      aiEdit.status === 200 && aiEdit.data?.ok === true && aiEdit.data?.actor === 'ai'
        && aiEdit.data?.actorTaskId === 'task-ai' && aiEdit.data?.reviewState === 'pending'
        && aiEdit.data?.pendingReviewRevision === aiRev && aiRev === head + 1,
      short(aiEdit.data));
    const aiRevs = readRevisionsFile(planDocId)?.revisions || [];
    const aiEntry = aiRevs.find((r) => r.revision === aiRev);
    check('AI: revision log records actor=ai/changeKind=edit/reviewState=pending',
      aiEntry?.actor === 'ai' && aiEntry?.actorTaskId === 'task-ai'
        && aiEntry?.changeKind === 'edit' && aiEntry?.reviewState === 'pending',
      short(aiEntry));
    check('AI: pre-edit base snapshot .rev-<n>.base written',
      fs.existsSync(path.join(docsDir, `${planDocId}.rev-${aiRev}.base`))
        && fs.readFileSync(path.join(docsDir, `${planDocId}.rev-${aiRev}.base`), 'utf8') === planContent);
    const detail = await tcpCall('GET', `/api/mirror/docs/${planDocId}`, H);
    check('AI: detail shows pendingReviewRevision/pendingAiRevision',
      detail.status === 200 && detail.data.doc.pendingReviewRevision === aiRev
        && detail.data.doc.pendingAiRevision === aiRev && detail.data.doc.pendingReview === true,
      short(detail.data?.doc));
    await reloadPlan();

    // atomic failure: NO_MATCH on the second edit
    const before = planContent;
    const beforeHead = head;
    const fail1 = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST',
      token: aiToken,
      body: {
        baseRevision: head,
        edits: [
          { oldText: 'AI edited line', newText: 'SHOULD_NOT_APPLY' },
          { oldText: 'NO_SUCH_TEXT_ANYWHERE', newText: 'x' },
        ],
      },
    });
    check('AI: second edit NO_MATCH -> 400 with editIndex, nothing written',
      fail1.status === 400 && fail1.data?.error === 'NO_MATCH' && fail1.data?.editIndex === 1
        && readRevisionsFile(planDocId).revisions.at(-1).revision === beforeHead
        && fs.readFileSync(path.join(wsBase, 'notes', 'plan.md'), 'utf8') === before,
      short(fail1.data));
    const fail2 = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST',
      token: aiToken,
      body: { baseRevision: head, edits: [{ oldText: 'TODO', newText: 'DONE' }] },
    });
    check('AI: non-unique oldText -> 400 AMBIGUOUS_MATCH with editIndex, nothing written',
      fail2.status === 400 && fail2.data?.error === 'AMBIGUOUS_MATCH' && fail2.data?.editIndex === 0
        && readRevisionsFile(planDocId).revisions.at(-1).revision === beforeHead
        && fs.readFileSync(path.join(wsBase, 'notes', 'plan.md'), 'utf8') === before,
      short(fail2.data));

    const replaceAll = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST',
      token: aiToken,
      body: { baseRevision: head, edits: [{ oldText: 'TODO', newText: 'DONE', replaceAll: true }] },
    });
    const replaceRev = replaceAll.data?.revision;
    const revsAfter = readRevisionsFile(planDocId).revisions;
    check('AI: replaceAll applies both matches and marks previous pending kept',
      replaceAll.status === 200 && replaceAll.data?.actor === 'ai'
        && AI_HAS_DONE(fs.readFileSync(path.join(wsBase, 'notes', 'plan.md'), 'utf8'))
        && revsAfter.find((r) => r.revision === aiRev)?.reviewState === 'kept',
      short(replaceAll.data));
    check('AI: only one pending revision (the newest) in meta',
      readIndex().docs[planDocId]?.pendingReviewRevision === replaceRev
        && readIndex().docs[planDocId]?.seenRevision === replaceRev,
      `pending=${readIndex().docs[planDocId]?.pendingReviewRevision}`);
    await reloadPlan();
  }

  // =========================================================================
  // 6) review: Keep / Undo + conflict + auto-kept
  // =========================================================================
  {
    const pendingRev = readIndex().docs[planDocId]?.pendingReviewRevision;
    const keep = await tcpCall('POST', `/api/mirror/docs/${planDocId}/accept`, { ...H, body: { revision: pendingRev } });
    check('review: accept marks kept without a new revision',
      keep.status === 200 && keep.data?.ok === true && keep.data?.acceptedRevision === pendingRev
        && keep.data?.headRevision === pendingRev
        && readRevisionsFile(planDocId).revisions.find((r) => r.revision === pendingRev)?.reviewState === 'kept'
        && readIndex().docs[planDocId]?.pendingReviewRevision === undefined,
      short(keep.data));
    const keepAgain = await tcpCall('POST', `/api/mirror/docs/${planDocId}/accept`, { ...H, body: { revision: pendingRev } });
    check('review: accepting a non-pending revision -> 409 NOT_PENDING_REVIEW',
      keepAgain.status === 409 && keepAgain.data?.error === 'NOT_PENDING_REVIEW'
        && keepAgain.data?.currentRevision === pendingRev,
      short(keepAgain.data));

    // AI edit then Undo
    const preAiContent = planContent;
    const aiEdit2 = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST',
      token: aiToken,
      body: { baseRevision: head, edits: [{ oldText: 'DONE one DONE two', newText: 'final ai line' }] },
    });
    const undoRev = aiEdit2.data?.revision;
    check('setup: second AI edit pending', aiEdit2.status === 200 && typeof undoRev === 'number', short(aiEdit2.data));
    await reloadPlan();
    const afterAiEditContent = planContent;
    const undo = await tcpCall('POST', `/api/mirror/docs/${planDocId}/revert`, { ...H, body: { revision: undoRev } });
    check('review: undo generates a new user revert-ai revision restoring pre-AI content',
      undo.status === 200 && undo.data?.ok === true && undo.data?.revision === undoRev + 1
        && undo.data?.revertedRevisionId === undoRev && undo.data?.changeKind === 'revert-ai'
        && undo.data?.actor === 'user' && undo.data?.content === preAiContent
        && afterAiEditContent !== preAiContent
        && fs.readFileSync(path.join(wsBase, 'notes', 'plan.md'), 'utf8') === preAiContent,
      short(undo.data));
    const revs = readRevisionsFile(planDocId).revisions;
    check('review: undone target reviewState=undone, pending cleared',
      revs.find((r) => r.revision === undoRev)?.reviewState === 'undone'
        && readIndex().docs[planDocId]?.pendingReviewRevision === undefined
        && revs.at(-1)?.changeKind === 'revert-ai' && revs.at(-1)?.actor === 'user',
      short(revs.at(-1)));
    const undoAgain = await tcpCall('POST', `/api/mirror/docs/${planDocId}/revert`, { ...H, body: { revision: undoRev } });
    check('review: undo when target is no longer head -> 409 REVERT_CONFLICT',
      undoAgain.status === 409 && undoAgain.data?.error === 'REVERT_CONFLICT'
        && undoAgain.data?.currentRevision === undoRev + 1 && typeof undoAgain.data?.hint === 'string',
      short(undoAgain.data));
    await reloadPlan();

    // path-based /review alias: keep then undo
    const aiEdit3 = await socketCall(`/api/mirror/docs/${planDocId}/edits`, {
      method: 'POST',
      token: aiToken,
      body: { baseRevision: head, edits: [{ oldText: 'AI edited line', newText: 'Another AI line' }] },
    });
    const rev3 = aiEdit3.data?.revision;
    const reviewKeep = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H, body: { path: 'notes/plan.md', revision: rev3, action: 'keep' },
    });
    check('review: POST /review action=keep works by path',
      reviewKeep.status === 200 && reviewKeep.data?.acceptedRevision === rev3,
      short(reviewKeep.data));
    const aiEdit4 = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST',
      token: aiToken,
      body: { baseRevision: rev3, edits: [{ oldText: 'Another AI line', newText: 'Third AI line' }] },
    });
    const rev4 = aiEdit4.data?.revision;
    const reviewUndo = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H, body: { path: 'notes/plan.md', revision: rev4, action: 'undo' },
    });
    check('review: POST /review action=undo works by path',
      reviewUndo.status === 200 && reviewUndo.data?.revertRevisionId === undefined
        && reviewUndo.data?.revertedRevisionId === rev4 && reviewUndo.data?.revision === rev4 + 1,
      short(reviewUndo.data));
    const badReview = await tcpCall('POST', '/api/mirror/docs/review', {
      ...H, body: { path: 'notes/plan.md', revision: rev4, action: 'maybe' },
    });
    check('review: invalid action -> 400', badReview.status === 400, short(badReview.data));
    await reloadPlan();

    // user revision cannot be reverted; pending auto-kept on user save
    const userSave = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, {
      ...H, body: { baseRevision: head, content: '# Plan\nuser final\n' },
    });
    const userRev = userSave.data?.revision;
    const revertUser = await tcpCall('POST', `/api/mirror/docs/${planDocId}/revert`, { ...H, body: { revision: userRev } });
    check('review: revert on a user revision -> 409 REVERT_CONFLICT',
      userSave.status === 200 && revertUser.status === 409 && revertUser.data?.error === 'REVERT_CONFLICT',
      short(revertUser.data));
    await reloadPlan();
    const pend = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST', token: aiToken,
      body: { baseRevision: head, edits: [{ oldText: 'user final', newText: 'pending ai' }] },
    });
    const pendRev = pend.data?.revision;
    const userSave2 = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, {
      ...H, body: { baseRevision: pendRev, content: '# Plan\nuser after pending\n' },
    });
    check('review: new user write implicitly keeps the old pending AI revision',
      pend.status === 200 && userSave2.status === 200
        && readRevisionsFile(planDocId).revisions.find((r) => r.revision === pendRev)?.reviewState === 'kept'
        && readIndex().docs[planDocId]?.pendingReviewRevision === undefined,
      short(userSave2.data));
    await reloadPlan();

    // external change implicitly accepts a pending AI revision
    const pend2 = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST', token: aiToken,
      body: { baseRevision: head, edits: [{ oldText: 'user after pending', newText: 'pending before external' }] },
    });
    const pend2Rev = pend2.data?.revision;
    fs.writeFileSync(path.join(wsBase, 'notes', 'plan.md'), '# Plan\nexternal overrides\n', 'utf8');
    const extGet = await tcpCall('GET', `/api/mirror/docs/${planDocId}`, H);
    check('review: external reconcile implicitly keeps pending AI revision',
      pend2.status === 200 && extGet.status === 200 && extGet.data.externalChanged === true
        && readRevisionsFile(planDocId).revisions.find((r) => r.revision === pend2Rev)?.reviewState === 'kept'
        && readIndex().docs[planDocId]?.pendingReviewRevision === undefined,
      short(extGet.data?.doc));
    await reloadPlan();

    // base snapshot pruning on revision trim
    const revFile = readRevisionsFile(planDocId);
    const oldestRetained = revFile.revisions[0].revision;
    const retainedBaseFiles = revFile.revisions
      .filter((r) => r.actor === 'ai' && r.changeKind === 'edit')
      .map((r) => r.revision);
    const baseFiles = fs.readdirSync(docsDir).filter((n) => n.startsWith(`${planDocId}.rev-`) && n.endsWith('.base'));
    const baseRevs = baseFiles.map((n) => Number(/\.rev-(\d+)\.base$/.exec(n)?.[1]));
    check('retention: revisions capped at MAX_REVISIONS; old .base snapshots pruned',
      revFile.revisions.length === MAX_REVISIONS
        && baseRevs.every((n) => Number.isInteger(n) && n >= oldestRetained && baseRevs.length <= retainedBaseFiles.length)
        && revFile.revisions.every((r) => !(r.actor === 'ai' && baseRevs.includes(r.revision) === false && r.revision >= oldestRetained)),
      `oldest=${oldestRetained} baseFiles=${baseRevs.join(',')} retainedAi=${retainedBaseFiles.join(',')}`);
  }

  // Need fresh doc ids after all AI edits: reload plan doc id remains same.
  let afterAiHead = head;
  let afterAiContent = planContent;

  // Missing helper used above (declared as function for hoisting).
  function AI_HAS_DONE(text) { return text.includes('DONE one DONE two'); }

  // =========================================================================
  // 7) MCP security: forbidden routes, actor enforcement, TCP rejected
  // =========================================================================
  {
    const raw = await socketCall(`/api/mirror/docs/${planDocId}/raw`, { token: aiToken });
    check('MCP: GET raw (PDF bytes) is forbidden -> 403 MCP_ROUTE_FORBIDDEN',
      raw.status === 403 && raw.data?.error === 'MCP_ROUTE_FORBIDDEN', `${raw.status} ${raw.data?.error}`);
    const put = await socketCall(`/api/mirror/docs/${planDocId}`, {
      method: 'PUT', token: aiToken, body: { baseRevision: afterAiHead, content: 'x' },
    });
    check('MCP: PUT whole-document save is forbidden -> 403 MCP_ROUTE_FORBIDDEN',
      put.status === 403 && put.data?.error === 'MCP_ROUTE_FORBIDDEN', `${put.status} ${put.data?.error}`);
    const accept = await socketCall(`/api/mirror/docs/${planDocId}/accept`, {
      method: 'POST', token: aiToken, body: { revision: afterAiHead },
    });
    check('MCP: accept is forbidden -> 403 MCP_ROUTE_FORBIDDEN',
      accept.status === 403 && accept.data?.error === 'MCP_ROUTE_FORBIDDEN', `${accept.status} ${accept.data?.error}`);
    const revert = await socketCall(`/api/mirror/docs/${planDocId}/revert`, {
      method: 'POST', token: aiToken, body: { revision: afterAiHead },
    });
    check('MCP: revert is forbidden -> 403 MCP_ROUTE_FORBIDDEN',
      revert.status === 403 && revert.data?.error === 'MCP_ROUTE_FORBIDDEN', `${revert.status} ${revert.data?.error}`);
    const review = await socketCall('/api/mirror/docs/review', {
      method: 'POST', token: aiToken, body: { path: 'notes/plan.md', revision: afterAiHead, action: 'keep' },
    });
    check('MCP: /api/mirror/docs/review is forbidden -> 403 MCP_ROUTE_FORBIDDEN',
      review.status === 403 && review.data?.error === 'MCP_ROUTE_FORBIDDEN', `${review.status} ${review.data?.error}`);
    const aiEditPath = await socketCall('/api/mirror/docs/ai/edit', {
      method: 'POST', token: aiToken,
      body: { path: 'notes/plan.md', baseRevision: afterAiHead, oldText: 'external overrides', newText: 'x' },
    });
    check('MCP: path-based /ai/edit is not in the allowlist -> 403',
      aiEditPath.status === 403 && aiEditPath.data?.error === 'MCP_ROUTE_FORBIDDEN', `${aiEditPath.status}`);
    const tcpEdits = await tcpCall('POST', `/api/mirror/docs/${planDocId}/edits`, {
      ...H, body: { baseRevision: afterAiHead, edits: [{ oldText: 'external overrides', newText: 'x' }] },
    });
    check('TCP: POST /:docId/edits without MCP token -> 403 MCP_REQUIRED',
      tcpEdits.status === 403 && tcpEdits.data?.error === 'MCP_REQUIRED', short(tcpEdits.data));
    const tcpAiEdit = await tcpCall('POST', '/api/mirror/docs/ai/edit', {
      ...H, body: { path: 'notes/plan.md', baseRevision: afterAiHead, oldText: 'external overrides', newText: 'x' },
    });
    check('TCP: POST /ai/edit without MCP token -> 403 MCP_REQUIRED',
      tcpAiEdit.status === 403 && tcpAiEdit.data?.error === 'MCP_REQUIRED', short(tcpAiEdit.data));
    const tcpInternal = await tcpCall('GET', `/internal/docs/${planDocId}`, H);
    check('TCP: /internal/docs/* is MCP-socket only -> 403',
      tcpInternal.status === 403 && tcpInternal.data?.error === 'MCP_ROUTE_FORBIDDEN', short(tcpInternal.data));
    const mismatch = await socketCall(`/internal/docs/${planDocId}/edits`, {
      method: 'POST', token: aiToken,
      body: { baseRevision: afterAiHead, edits: [{ oldText: 'x', newText: 'y' }], taskId: 'not-my-task' },
    });
    check('MCP: body taskId mismatch -> 403 MCP_SCOPE_MISMATCH',
      mismatch.status === 403 && mismatch.data?.error === 'MCP_SCOPE_MISMATCH', short(mismatch.data));

    // The design §5.1 route POST /api/mirror/docs/:id/edits over the socket works and forces actor=ai.
    const apiEdit = await socketCall(`/api/mirror/docs/${planDocId}/edits`, {
      method: 'POST', token: aiToken,
      body: { baseRevision: afterAiHead, edits: [{ oldText: 'external overrides', newText: 'socket edit' }], actor: 'user' },
    });
    const socketRev = apiEdit.data?.revision;
    const socketEntry = readRevisionsFile(planDocId).revisions.find((r) => r.revision === socketRev);
    check('MCP: POST /api/mirror/docs/:docId/edits works and forces actor=ai',
      apiEdit.status === 200 && apiEdit.data?.actor === 'ai' && apiEdit.data?.actorTaskId === 'task-ai'
        && socketEntry?.actor === 'ai' && socketEntry?.actorTaskId === 'task-ai',
      short(apiEdit.data));
    await reloadPlan();
    afterAiHead = head;
    afterAiContent = planContent;
  }

  // =========================================================================
  // 8) size limits / binary rejection
  // =========================================================================
  {
    const bin = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('sub/binary.txt')}`, H);
    check('binary: text read rejects binary file -> 415 NOT_TEXT',
      bin.status === 415 && bin.data?.error === 'NOT_TEXT', short(bin.data));
    const binSave = await tcpCall('POST', '/api/mirror/docs/save', {
      ...H, body: { path: 'sub/binary.txt', baseRevision: 1, content: 'text now' },
    });
    check('binary: saving an untracked binary file -> 415 NOT_TEXT',
      binSave.status === 415 && binSave.data?.error === 'NOT_TEXT', short(binSave.data));
    const huge = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('huge.txt')}`, H);
    check('size: >1.5MB file read -> 413 CONTENT_TOO_LARGE',
      huge.status === 413 && huge.data?.error === 'CONTENT_TOO_LARGE', short(huge.data));
    const large = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('large.txt')}`, H);
    check('size: 512KB-1.5MB file readable but editable:false',
      large.status === 200 && large.data?.doc?.editable === false, short(large.data?.doc));
    const largeSave = await tcpCall('POST', '/api/mirror/docs/save', {
      ...H, body: { path: 'large.txt', baseRevision: 1, content: 'small' },
    });
    check('size: saving a >512KB text doc -> 413 CONTENT_TOO_LARGE',
      largeSave.status === 413 && largeSave.data?.error === 'CONTENT_TOO_LARGE', short(largeSave.data));
    const bigContent = 'z'.repeat(513 * 1024);
    const bigSave = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, {
      ...H, body: { baseRevision: afterAiHead, content: bigContent },
    });
    check('size: >512KB content on save -> 413 CONTENT_TOO_LARGE, file unchanged',
      bigSave.status === 413 && bigSave.data?.error === 'CONTENT_TOO_LARGE'
        && fs.readFileSync(path.join(wsBase, 'notes', 'plan.md'), 'utf8') === afterAiContent,
      short(bigSave.data));
    const nul = await tcpCall('POST', '/api/mirror/docs/save', {
      ...H, body: { path: 'notes/plan.md', baseRevision: afterAiHead, content: 'bad\u0000content' },
    });
    check('binary: NUL content on save -> 415 NOT_TEXT',
      nul.status === 415 && nul.data?.error === 'NOT_TEXT', short(nul.data));
    const hugeBody = 'q'.repeat(2 * 1024 * 1024 + 100);
    const bodyLimit = await tcpCall('POST', '/api/mirror/docs/save', {
      ...H, body: { path: 'notes/plan.md', baseRevision: afterAiHead, content: hugeBody },
    });
    check('size: >2MB JSON body -> 413 PAYLOAD_TOO_LARGE',
      bodyLimit.status === 413, short(bodyLimit.data));
  }

  // =========================================================================
  // 9) PDF raw + read-only
  // =========================================================================
  {
    const raw = await tcpRaw(`/api/mirror/docs/raw?path=${encodeURIComponent('uploads/report.pdf')}`, H);
    check('PDF: raw?path returns bytes with application/pdf + inline + nosniff + no-store',
      raw.status === 200
        && raw.headers.get('content-type') === 'application/pdf'
        && /^inline;/.test(raw.headers.get('content-disposition') || '')
        && (raw.headers.get('content-disposition') || '').includes("filename*=UTF-8''report.pdf")
        && raw.headers.get('cache-control') === 'no-store'
        && raw.headers.get('x-content-type-options') === 'nosniff'
        && raw.buffer.equals(pdfBytes),
      `${raw.status} ct=${raw.headers.get('content-type')} cd=${raw.headers.get('content-disposition')}`);
    const list = await tcpCall('GET', `/api/mirror/docs?conversationId=${CONV}`, { conversation: CONV });
    const pdfItem = (list.data?.docs || []).find((d) => d.relPath === 'uploads/report.pdf');
    const pdfDocId = pdfItem?.docId;
    const rawById = await tcpRaw(`/api/mirror/docs/${pdfDocId}/raw`, H);
    check('PDF: GET /:docId/raw works for untracked PDF',
      rawById.status === 200 && rawById.buffer.equals(pdfBytes)
        && rawById.headers.get('content-type') === 'application/pdf', `${rawById.status}`);
    const detail = await tcpCall('GET', `/api/mirror/docs/${pdfDocId}`, H);
    check('PDF: detail is read-only, untracked, no content',
      detail.status === 200 && detail.data?.doc?.kind === 'pdf' && detail.data.doc.readOnly === true
        && detail.data.doc.editable === false && detail.data.doc.tracked === false
        && detail.data.doc.headRevision === null && !('content' in detail.data.doc),
      short(detail.data?.doc));
    check('PDF: never registered in the index', !readIndex().docs[pdfDocId]);
    const pdfSave = await tcpCall('POST', '/api/mirror/docs/save', {
      ...H, body: { path: 'uploads/report.pdf', baseRevision: 1, content: 'not pdf' },
    });
    check('PDF: save -> 409 READ_ONLY_DOCUMENT',
      pdfSave.status === 409 && pdfSave.data?.error === 'READ_ONLY_DOCUMENT', short(pdfSave.data));
    const fake = await tcpRaw(`/api/mirror/docs/raw?path=${encodeURIComponent('uploads/fake.pdf')}`, H);
    check('PDF: non-PDF bytes behind .pdf -> 415 NOT_A_PDF (never served as application/pdf)',
      fake.status === 415 && fake.headers.get('content-type')?.includes('application/json'), `${fake.status}`);
    const noteRaw = await tcpRaw(`/api/mirror/docs/raw?path=${encodeURIComponent('uploads/note.txt')}`, H);
    check('raw: text class also returns bytes inline as text/plain',
      noteRaw.status === 200 && String(noteRaw.headers.get('content-type')).startsWith('text/plain')
        && noteRaw.buffer.toString('utf8') === 'upload note text\n');
  }

  // =========================================================================
  // 10) path traversal / ownership
  // =========================================================================
  {
    for (const [label, rel] of [
      ['../', '../outside.md'],
      ['absolute', '/etc/passwd'],
      ['hidden', '.hidden.md'],
      ['sensitive', 'secret.md'],
      ['node_modules', 'node_modules/pkg/readme.md'],
      ['uploads/parts', 'uploads/parts/seg1.txt'],
      ['symlink', 'link.md'],
    ]) {
      const r = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent(rel)}`, H);
      check(`path: ${label} read rejected 403/404`, [403, 404].includes(r.status)
        && r.data?.ok === false, `${r.status} ${r.data?.error}`);
    }
    const saveTraversal = await tcpCall('POST', '/api/mirror/docs/save', {
      ...H, body: { path: '../evil.md', baseRevision: 1, content: 'x' },
    });
    check('path: saving ../evil.md rejected 403', saveTraversal.status === 403, short(saveTraversal.data));

    const bobList = await tcpCall('GET', `/api/mirror/docs?conversationId=${CONV}`, { user: 'bob', conversation: CONV });
    check('isolation: other user sees none of alice\'s docs', bobList.status === 200 && (bobList.data?.docs || []).length === 0,
      short(bobList.data?.docs));
    const bobGet = await tcpCall('GET', `/api/mirror/docs/${planDocId}`, { user: 'bob', conversation: CONV });
    check('isolation: other user GET by docId -> 404 DOC_NOT_FOUND',
      bobGet.status === 404 && bobGet.data?.error === 'DOC_NOT_FOUND', short(bobGet.data));
    const bobRead = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('notes/plan.md')}`, { user: 'bob', conversation: CONV });
    check('isolation: other user read by path -> 404', bobRead.status === 404, short(bobRead.data));
    const bobPut = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, {
      user: 'bob', conversation: CONV, body: { baseRevision: afterAiHead, content: 'x' },
    });
    check('isolation: other user PUT by docId -> 404', bobPut.status === 404, short(bobPut.data));
    const unknown = await tcpCall('GET', '/api/mirror/docs/doc_0000000000000000', H);
    check('isolation: unknown docId -> 404 DOC_NOT_FOUND',
      unknown.status === 404 && unknown.data?.error === 'DOC_NOT_FOUND', short(unknown.data));

    const bobToken = issueMcpToken({
      tenantId: 'default', userId: 'bob', conversationId: 'conv-bob-other', taskId: 'task-bob', ttlMs: 600000, nowMs: Date.now(),
    }).token;
    const bobSocketGet = await socketCall(`/internal/docs/${planDocId}`, { token: bobToken });
    check('isolation: foreign MCP token GET -> 404 DOC_NOT_FOUND',
      bobSocketGet.status === 404 && bobSocketGet.data?.error === 'DOC_NOT_FOUND', short(bobSocketGet.data));
    const bobScope = await socketCall(`/api/mirror/docs?conversationId=${CONV}`, { token: bobToken });
    check('isolation: MCP token query conversationId mismatch -> 403 MCP_SCOPE_MISMATCH',
      bobScope.status === 403 && bobScope.data?.error === 'MCP_SCOPE_MISMATCH', short(bobScope.data));
  }

  // =========================================================================
  // 11) diff/changes path aliases
  // =========================================================================
  {
    const ch = await tcpCall('GET', `/api/mirror/docs/changes?path=${encodeURIComponent('notes/plan.md')}&sinceRevision=${afterAiHead - 1}`, H);
    check('alias: GET /docs/changes?path&sinceRevision works',
      ch.status === 200 && ch.data?.ok === true && ch.data?.headRevision >= afterAiHead
        && ch.data.changes.some((c) => c.revision === afterAiHead), short(ch.data?.headRevision));
    const diff = await tcpCall('GET', `/api/mirror/docs/diff?path=${encodeURIComponent('notes/plan.md')}&from=${afterAiHead - 1}&to=${afterAiHead}`, H);
    check('alias: GET /docs/diff?path&from&to returns the revision window',
      diff.status === 200 && diff.data?.ok === true
        && diff.data.changes.map((c) => c.revision).join(',') === String(afterAiHead),
      short(diff.data));
    const badDiff = await tcpCall('GET', `/api/mirror/docs/diff?path=${encodeURIComponent('notes/plan.md')}&from=abc`, H);
    check('alias: invalid diff bound -> 400', badDiff.status === 400, short(badDiff.data));
    const staleShape = await tcpCall('PUT', `/api/mirror/docs/${planDocId}`, { ...H, body: { baseRevision: 1, content: 'x' } });
    check('STALE_REVISION shape includes hint/retryable/changesSinceBase/currentRevision',
      staleShape.status === 409
        && typeof staleShape.data?.currentRevision === 'number'
        && typeof staleShape.data?.hint === 'string'
        && staleShape.data?.retryable === false
        && Array.isArray(staleShape.data?.changesSinceBase)
        && typeof staleShape.data?.message === 'string',
      short(staleShape.data).slice(0, 160));
  }

  // =========================================================================
  // 12) pendingDigest (store-level, same data dir)
  // =========================================================================
  {
    fs.writeFileSync(path.join(wsBase, 'notes', 'digest.md'), '# Digest\ninitial\n', 'utf8');
    const reg = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('notes/digest.md')}`, H);
    const dId = reg.data?.doc?.docId;
    const save = await tcpCall('PUT', `/api/mirror/docs/${dId}`, {
      ...H, body: { baseRevision: 1, content: '# Digest\nuser changed\n', summary: 'user digest edit' },
    });
    const store = new DocsStore({ dataDir, maxRevisions: MAX_REVISIONS });
    const ctx = { tenantId: 'default', userId: 'alice', conversationId: CONV };
    const digest = await store.pendingDigest(ctx);
    check('digest: pendingDigest lists user revision > seenRevision with fence, does not advance seen',
      reg.status === 200 && save.status === 200
        && typeof digest === 'string' && digest.startsWith('[文档变更]')
        && digest.includes('<<<UNTRUSTED_FILE_CONTENT>>>') && digest.includes('<<<END_UNTRUSTED_FILE_CONTENT>>>')
        && digest.includes('notes/digest.md') && digest.includes('user digest edit')
        && digest.length <= 1600
        && readIndex().docs[dId]?.seenRevision === 0,
      `${digest.length}chars seen=${readIndex().docs[dId]?.seenRevision}`);
    const emptyCtx = { tenantId: 'default', userId: 'nobody-here', conversationId: 'no-conv' };
    const emptyDigest = await store.pendingDigest(emptyCtx);
    check('digest: no pending changes -> empty string', emptyDigest === '', short(emptyDigest));
  }

  // =========================================================================
  // 13) cleanup hooks: artifact delete, conversation delete, account delete
  // =========================================================================
  {
    // artifact delete drops docs meta/snapshots
    fs.writeFileSync(path.join(wsBase, 'notes', 'art.md'), '# Art\n', 'utf8');
    const reg = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('notes/art.md')}`, H);
    const artDocId = reg.data?.doc?.docId;
    const del = await tcpCall('DELETE', `/api/mirror/artifacts?path=${encodeURIComponent('notes/art.md')}`, H);
    const after = await tcpCall('GET', `/api/mirror/docs/${artDocId}`, H);
    check('cleanup: artifact delete removes doc meta + data files',
      reg.status === 200 && del.status === 200 && after.status === 404
        && !readIndex().docs[artDocId] && docFilesFor(artDocId).length === 0,
      `${del.status} files=${docFilesFor(artDocId).join(',')}`);

    // conversation delete
    const delConv = 'conv-docs-del';
    const delWs = path.join(workspacesRoot, 'default', 'alice', delConv);
    fs.mkdirSync(delWs, { recursive: true });
    fs.writeFileSync(path.join(delWs, 'note.md'), '# Delete me\n', 'utf8');
    const regConv = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('note.md')}`, { conversation: delConv });
    const delDocId = regConv.data?.doc?.docId;
    const preFiles = docFilesFor(delDocId);
    const convDelRes = await tcpCall('DELETE', `/api/mirror/conversations/${delConv}`, { conversation: delConv });
    check('cleanup: conversation delete removes docs + docs files',
      regConv.status === 200 && preFiles.length >= 2 && convDelRes.status === 200
        && (convDelRes.data?.removed?.docs || 0) >= 1
        && !readIndex().docs[delDocId] && docFilesFor(delDocId).length === 0
        && !fs.existsSync(delWs),
      `docsRemoved=${convDelRes.data?.removed?.docs} filesLeft=${docFilesFor(delDocId).length}`);

    // account delete (bob's docs cleaned by alice calling DELETE /accounts/bob)
    const bobConv = 'conv-bob';
    const bobWs = path.join(workspacesRoot, 'default', 'bob', bobConv);
    fs.mkdirSync(bobWs, { recursive: true });
    fs.writeFileSync(path.join(bobWs, 'bob.md'), '# Bob\n', 'utf8');
    const regBob = await tcpCall('GET', `/api/mirror/docs/file?path=${encodeURIComponent('bob.md')}`, { user: 'bob', conversation: bobConv });
    const bobDocId = regBob.data?.doc?.docId;
    const bobFiles = docFilesFor(bobDocId);
    const acctDel = await tcpCall('DELETE', '/api/mirror/accounts/bob', { user: 'alice' });
    const remainingBobDocs = Object.values(readIndex().docs || {}).filter((m) => m.userId === 'bob').length;
    check('cleanup: account delete removes all docs of that account + files',
      regBob.status === 200 && bobFiles.length >= 2 && acctDel.status === 200 && acctDel.data?.ok === true
        && (acctDel.data?.cleanupResult?.removed?.docs || 0) >= 1
        && remainingBobDocs === 0 && docFilesFor(bobDocId).length === 0 && !fs.existsSync(bobWs),
      `${acctDel.status} removed=${acctDel.data?.cleanupResult?.removed?.docs} left=${docFilesFor(bobDocId).length}`);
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
console.log(`\n== v99 docs backend: ${checks.length - failed.length}/${checks.length} passed ==`);
if (failed.length) {
  for (const f of failed) console.log(`FAILED: ${f.name} :: ${f.detail}`);
  process.exit(1);
}
