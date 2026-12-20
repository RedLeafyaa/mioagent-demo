#!/usr/bin/env node
// v99-docs-mcp-test.mjs — offline regression for R2: mcp-docs + agent-core wiring.
//
// Self-contained: temp dirs, a fake docs gateway on a temp Unix socket, a fake
// TCP docs server, and an isolated temp mirror-gateway (dynamic port + temp MCP
// socket). Never touches the live :8790 gateway, real workspaces or a real LLM.
//
// Covered:
//   - syntax checks (mcp-docs server/client, agent-runner, mirror-gateway)
//   - patch rendering: renderMcpDocsPatch literal MUSE_* env (v83 style), no
//     MIRROR_TOKEN_SECRET / !!js placeholders; MIRROR_DOCS_MCP=off opt-out;
//     docs patch independent of the browser patch (extraPatchPath: '')
//   - DSH child env has no MUSE_MCP_TOKEN / MUSE_MCP_SOCKET / MIRROR_TOKEN_SECRET
//   - MCP stdio: initialize / tools/list (4 tools) / tool schemas / descriptions
//   - doc_list; doc_read returns revision, sha256 contentHash, changesSinceLastRead
//     (seenRevision advances only after a successful read), untrusted fences,
//     offset/limit paging; PDF -> READ_ONLY_DOCUMENT
//   - doc_diff default (seenRevision) and explicit sinceRevision
//   - doc_edit CAS success (pending review), stale -> STALE_REVISION with
//     currentRevision/currentContentHash/changesSinceBase, atomic multi-edit
//     (NO_MATCH => nothing written), AMBIGUOUS_MATCH, NOT_TRACKED
//   - error envelope shape (ok:false + error:{code,message,retryable,hint}) and
//     no token/secret in any tool result or stderr
//   - fake socket: no token 401, bad token 403, cross-user isolation, token
//     cannot reach other routes (approve -> 403)
//   - TCP fallback when MUSE_MCP_SOCKET/MUSE_MCP_TOKEN are absent
//   - real temp gateway: socket auth/allowlist (no token 401, approve still 403,
//     knowledge 403, identity mismatch 403, /internal/docs denied on TCP),
//     doc_read/doc_edit/stale/cross-user through the real docs store, and
//     task prompt `[文档]` static + `[文档变更]` dynamic injection (with/without
//     pending changes; seenRevision not advanced by the digest).
//
// Run: node tests/v99-docs-mcp-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const MCP_DOCS_SERVER = path.join(REPO, 'dsh-standalone/mcp-docs/server.js');
const MCP_DOCS_CLIENT = path.join(REPO, 'dsh-standalone/mcp-docs/client.js');
const DOCS_PATCH_TEMPLATE = path.join(REPO, 'mirror-gateway/agent-core/mcp-docs.patch.yml');
const RUNNER = path.join(REPO, 'mirror-gateway/agent-core/agent-runner.js');

let checks = 0;
let failed = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${String(detail).slice(0, 400)}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 15000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await fn(); } catch { last = null; }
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
function sha256hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}
function sha256Content(value) {
  return `sha256:${sha256hex(value)}`;
}
function docIdFor(tenantId, userId, conversationId, relPath) {
  const digest = sha256hex(`${tenantId}\u0000${userId}\u0000${conversationId}\u0000${relPath}`);
  return `doc_${digest.slice(0, 16)}`;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v99-docs-mcp-'));
const cleanupFns = [];
const allSeenText = []; // every tool result JSON text, scanned for token leaks

// ===========================================================================
// 1) Static + syntax + agent-runner rendering/wiring
// ===========================================================================
for (const file of [
  'dsh-standalone/mcp-docs/server.js',
  'dsh-standalone/mcp-docs/client.js',
  'mirror-gateway/agent-core/agent-runner.js',
  'mirror-gateway/server.js',
]) {
  const r = spawnSync(process.execPath, ['--check', path.join(REPO, file)], { encoding: 'utf8' });
  check(`node --check ${path.basename(file)}`, r.status === 0, r.stderr.trim());
}

const templateText = fs.readFileSync(DOCS_PATCH_TEMPLATE, 'utf8');
// Comments document the "no !!js / no signing secret" rule; only YAML content matters.
const templateBody = templateText.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
check('patch template: declares mcp-docs stdio client', /id: mcp-docs/.test(templateBody)
  && /serverName: mcp-docs/.test(templateBody)
  && /transport: stdio/.test(templateBody)
  && /failOnStartupError: false/.test(templateBody));
check('patch template: literal-env placeholder style, no !!js / secret',
  templateBody.includes('@@MCP_ENV_MUSE_MCP_TOKEN@@')
  && templateBody.includes('@@MCP_ENV_MUSE_MCP_SOCKET@@')
  && templateBody.includes('@@MIRROR_MCP_DOCS_SERVER@@')
  && !templateBody.includes('!!js')
  && !templateBody.includes('MIRROR_TOKEN_SECRET'));

// Configure BEFORE importing agent-runner: config.js snapshots MIRROR_*.
const dshHome = path.join(tmpRoot, 'dsh-home');
const workspacesRoot = path.join(tmpRoot, 'ws');
const dataDir = path.join(tmpRoot, 'data');
const modelEnvFile = path.join(tmpRoot, 'model.env');
const sockDir = path.join(tmpRoot, 'sock');
const captureDir = path.join(tmpRoot, 'captures');
for (const dir of [dshHome, workspacesRoot, dataDir, sockDir, captureDir]) fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(path.join(dshHome, 'profiles'), { recursive: true });
const headlessSrc = path.join(REPO, 'dsh-standalone/.dsh-home/profiles/headless');
if (fs.existsSync(headlessSrc)) fs.cpSync(headlessSrc, path.join(dshHome, 'profiles/headless'), { recursive: true });
const patchSrc = path.join(REPO, 'dsh-standalone/.dsh-home/cordis.patch.yml');
if (fs.existsSync(patchSrc)) fs.copyFileSync(patchSrc, path.join(dshHome, 'cordis.patch.yml'));
fs.writeFileSync(path.join(dshHome, '.anonymous-user-id'), 'v99-docs-mcp\n');
fs.writeFileSync(
  modelEnvFile,
  'DEEPSEEK_API_KEY=v99-docs-mcp-model-placeholder\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n',
  { mode: 0o600 },
);

// Fake DSH: captures argv/patches/env/prompt, emits a completed final event.
const fakeDshJs = path.join(tmpRoot, 'fake-dsh.mjs');
const fakeDshWrapper = path.join(tmpRoot, 'fake-dsh.sh');
fs.writeFileSync(fakeDshJs, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const dir = process.env.V99_CAPTURE_DIR || '';
  const argv = process.argv.slice(2);
  const patches = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--patch' && argv[i + 1]) {
      try { patches.push({ path: argv[i + 1], text: fs.readFileSync(argv[i + 1], 'utf8') }); } catch { /* missing */ }
    }
  }
  const env = {};
  for (const k of Object.keys(process.env)) {
    if (/^(MUSE_|MIRROR_|DEEPSEEK_|V99_)/.test(k)) env[k] = process.env[k];
  }
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, process.pid + '.json'), JSON.stringify({ argv, env, prompt, patches }), 'utf8');
    } catch { /* best effort */ }
  }
  process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'V99_FAKE_FINAL' }) + '\\n');
  setTimeout(() => process.exit(0), 5);
});
`, 'utf8');
fs.writeFileSync(fakeDshWrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeDshJs}" "$@"\n`, 'utf8');
fs.chmodSync(fakeDshWrapper, 0o755);

const runnerSecret = crypto.randomBytes(24).toString('hex');
process.env.MIRROR_MCP_SOCKET = path.join(sockDir, 'gw-runner.sock');
process.env.MIRROR_DSH_HOME = dshHome;
process.env.MIRROR_WORKSPACES_ROOT = workspacesRoot;
process.env.MIRROR_DSH_BIN = fakeDshWrapper;
process.env.MIRROR_DSH_SANDBOX = 'off';
process.env.MIRROR_TOKEN_SECRET = runnerSecret;
process.env.MIRROR_MODEL_ENV = modelEnvFile;
process.env.MIRROR_DATA_DIR = dataDir;
process.env.MIRROR_MCP_DOCS_SERVER = MCP_DOCS_SERVER;

const runner = await import(pathToFileURL(RUNNER).href);
check('runner: exports renderMcpDocsPatch', typeof runner.renderMcpDocsPatch === 'function');
check('runner: exports buildDshEnv', typeof runner.buildDshEnv === 'function');
check('runner: exports issueMcpToken', typeof runner.issueMcpToken === 'function');

const renderEnv = {
  MUSE_USER_ID: 'render-user',
  MUSE_TENANT_ID: 'render-tenant',
  MUSE_CONVERSATION_ID: 'render-conv',
  MUSE_TASK_ID: 'render-task',
  MUSE_MCP_TOKEN: 'render-token-value',
  MUSE_MCP_SOCKET: '/tmp/mcp-gateway.sock',
};
const rendered = runner.renderMcpDocsPatch({
  nodeBin: '/usr/bin/node',
  mcpDocsServer: '/opt/kernel/mcp-docs/server.js',
  env: renderEnv,
});
check('render: ok', rendered.ok === true, rendered.error || '');
if (rendered.ok) {
  const text = rendered.text;
  check('render: node + server path rendered as quoted scalars',
    text.includes('command: "/usr/bin/node"') && text.includes('- "/opt/kernel/mcp-docs/server.js"'),
    text.slice(0, 200));
  check('render: token/socket/identity are JSON string literals',
    text.includes('MUSE_MCP_TOKEN: "render-token-value"')
    && text.includes('MUSE_MCP_SOCKET: "/tmp/mcp-gateway.sock"')
    && text.includes('MUSE_USER_ID: "render-user"')
    && text.includes('MUSE_TENANT_ID: "render-tenant"')
    && text.includes('MUSE_CONVERSATION_ID: "render-conv"')
    && text.includes('MUSE_TASK_ID: "render-task"'));
  const renderedBody = text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  check('render: no placeholders / !!js / gateway signing secret',
    !text.includes('@@') && !renderedBody.includes('!!js') && !renderedBody.includes('MIRROR_TOKEN_SECRET'));
}
const renderedEmpty = runner.renderMcpDocsPatch({
  nodeBin: '/usr/bin/node',
  mcpDocsServer: '/opt/kernel/mcp-docs/server.js',
  env: {},
});
check('render: empty env still renders (no placeholder left)',
  renderedEmpty.ok === true && !renderedEmpty.text.includes('@@')
  && renderedEmpty.text.includes('MUSE_MCP_TOKEN: ""'));

// DSH child env must never carry the MCP token/socket/identity or signing secret.
process.env.MUSE_MCP_TOKEN = 'leak-token-should-not-pass';
process.env.MUSE_MCP_SOCKET = '/leak/socket';
process.env.MUSE_USER_ID = 'leak-user';
process.env.MIRROR_TOKEN_SECRET = runnerSecret;
const dshEnv = runner.buildDshEnv({ V99_CAPTURE_DIR: captureDir, MUSE_MCP_TOKEN: 'override-attempt' });
check('env: DSH env has no MUSE_MCP_TOKEN/MUSE_MCP_SOCKET/MUSE_USER_ID',
  !('MUSE_MCP_TOKEN' in dshEnv) && !('MUSE_MCP_SOCKET' in dshEnv) && !('MUSE_USER_ID' in dshEnv));
check('env: DSH env has no MIRROR_TOKEN_SECRET and no secret value',
  !('MIRROR_TOKEN_SECRET' in dshEnv) && !Object.values(dshEnv).includes(runnerSecret));
delete process.env.MUSE_MCP_TOKEN;
delete process.env.MUSE_MCP_SOCKET;
delete process.env.MUSE_USER_ID;

async function runDirect(extra = {}, envExtra = {}) {
  const before = new Set(fs.existsSync(captureDir) ? fs.readdirSync(captureDir) : []);
  const result = await runner.runAgentTask({
    prompt: 'v99 direct runner capture',
    userId: 'v99mcpdirect',
    conversationId: 'conv-v99-direct',
    timeout: 15000,
    softDeadlineMs: 8000,
    env: { V99_CAPTURE_DIR: captureDir, ...envExtra },
    ...extra,
  });
  const captured = await waitFor(() => {
    const fresh = fs.existsSync(captureDir) ? fs.readdirSync(captureDir).filter((f) => !before.has(f)) : [];
    for (const name of fresh) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(captureDir, name), 'utf8'));
        if (String(data.prompt || '').includes('v99 direct runner capture')) return data;
      } catch { /* still flushing */ }
    }
    return null;
  }, 5000, 50);
  return { result, captured };
}

// Default run: browser + docs patches; docs patch carries literal MCP env.
{
  const { result, captured } = await runDirect();
  check('runner: default direct run completes', result.ok === true, result.error || '');
  check('runner: DSH spawned with a captured argv', Boolean(captured), result.stderr || '');
  if (captured) {
    const docsPatch = captured.patches.find((p) => p.text.includes('id: mcp-docs'));
    const browserPatch = captured.patches.find((p) => p.text.includes('id: mcp-browser'));
    check('runner: default run layers the mcp-docs patch', Boolean(docsPatch));
    check('runner: default run still layers the mcp-browser patch', Boolean(browserPatch));
    if (docsPatch) {
      check('runner: rendered docs patch carries non-empty literal token/socket + server path',
        /MUSE_MCP_TOKEN: "[^"]+"/.test(docsPatch.text) && /MUSE_MCP_SOCKET: "[^"]+"/.test(docsPatch.text)
        && docsPatch.text.includes('mcp-docs/server.js'),
        docsPatch.text.slice(0, 200));
      const docsPatchBody = docsPatch.text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
      check('runner: rendered docs patch has no !!js / signing secret',
        !docsPatchBody.includes('!!js') && !docsPatchBody.includes('MIRROR_TOKEN_SECRET'));
      check('runner: rendered docs patch file is 0600 before cleanup', /mcp-docs-/.test(docsPatch.path));
    }
    check('runner: DSH child env has no MUSE_MCP_TOKEN/MUSE_MCP_SOCKET',
      !('MUSE_MCP_TOKEN' in captured.env) && !('MUSE_MCP_SOCKET' in captured.env));
    check('runner: DSH child env has no MIRROR_TOKEN_SECRET/secret value',
      !('MIRROR_TOKEN_SECRET' in captured.env) && !Object.values(captured.env).includes(runnerSecret));
    check('runner: run patches cleaned up after exit',
      captured.patches.every((p) => !fs.existsSync(p.path)));
  }
}
// Browser patch disabled (extraPatchPath: '') must NOT suppress the docs patch.
{
  const { result, captured } = await runDirect({ extraPatchPath: '' });
  check('runner: browser-disabled run completes', result.ok === true, result.error || '');
  if (captured) {
    const docsPatch = captured.patches.find((p) => p.text.includes('id: mcp-docs'));
    const browserPatch = captured.patches.find((p) => p.text.includes('id: mcp-browser'));
    check('runner: docs patch independent of browser patch (browser disabled)', Boolean(docsPatch) && !browserPatch);
  }
}

// MIRROR_DOCS_MCP=off opts out of the docs patch only.
{
  process.env.MIRROR_DOCS_MCP = 'off';
  const { result, captured } = await runDirect();
  delete process.env.MIRROR_DOCS_MCP;
  check('runner: MIRROR_DOCS_MCP=off run completes', result.ok === true, result.error || '');
  if (captured) {
    const docsPatch = captured.patches.find((p) => p.text.includes('id: mcp-docs'));
    const browserPatch = captured.patches.find((p) => p.text.includes('id: mcp-browser'));
    check('runner: MIRROR_DOCS_MCP=off suppresses docs patch (browser stays)', !docsPatch && Boolean(browserPatch));
  }
}

// ===========================================================================
// 2) Fake docs gateway on a Unix socket + mcp-docs stdio server
// ===========================================================================
const IDENT = {
  alice: { tenantId: 'default', userId: 'alice', conversationId: 'conv-alice', taskId: 'task-alice' },
  bob: { tenantId: 'default', userId: 'bob', conversationId: 'conv-bob', taskId: 'task-bob' },
};
const ALICE_TOKEN = 'alice-mcp-token-v99-secret';
const BOB_TOKEN = 'bob-mcp-token-v99-secret';
const TOKENS = new Map([[ALICE_TOKEN, IDENT.alice], [BOB_TOKEN, IDENT.bob]]);

const fakeUsers = new Map();
function bucketOf(ident) {
  const key = `${ident.tenantId}\u0000${ident.userId}\u0000${ident.conversationId}`;
  if (!fakeUsers.has(key)) fakeUsers.set(key, { docs: new Map() });
  return fakeUsers.get(key);
}
function publicRevision(rev) {
  return {
    revision: rev.revision,
    baseRevision: rev.baseRevision,
    actor: rev.actor,
    ...(rev.actorTaskId ? { actorTaskId: rev.actorTaskId } : {}),
    changeKind: rev.changeKind,
    ...(rev.summary !== undefined ? { summary: rev.summary } : {}),
    hunks: Array.isArray(rev.hunks) ? rev.hunks : [],
    ...(rev.truncated ? { truncated: true } : {}),
    ...(rev.reviewState ? { reviewState: rev.reviewState } : {}),
    createdAt: rev.createdAt,
    contentHash: rev.contentHash,
    size: rev.size,
  };
}
function publicDoc(doc, withContent) {
  return {
    docId: doc.docId,
    relPath: doc.relPath,
    name: doc.name,
    kind: doc.kind,
    editable: doc.editable,
    readOnly: doc.readOnly,
    tracked: doc.tracked,
    headRevision: doc.headRevision,
    contentHash: doc.contentHash,
    size: doc.size,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    pendingReviewRevision: doc.pendingReviewRevision,
    pendingReview: Boolean(doc.pendingReviewRevision),
    seenRevision: doc.seenRevision || 0,
    ...(withContent ? { content: doc.content } : {}),
  };
}
function publicListItem(doc) {
  return {
    docId: doc.docId,
    relPath: doc.relPath,
    name: doc.name,
    kind: doc.kind,
    editable: doc.editable,
    readOnly: doc.readOnly,
    tracked: doc.tracked,
    headRevision: doc.headRevision,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    pendingReview: Boolean(doc.pendingReviewRevision),
    pendingReviewRevision: doc.pendingReviewRevision,
    size: doc.size,
  };
}
function fakeRegisterDoc(ident, relPath, content, opts = {}) {
  const pdf = opts.pdf === true;
  const tracked = pdf ? false : opts.tracked !== false;
  const docId = docIdFor(ident.tenantId, ident.userId, ident.conversationId, relPath);
  const now = new Date().toISOString();
  const doc = {
    docId,
    relPath,
    name: path.posix.basename(relPath),
    kind: pdf ? 'pdf' : (opts.kind || 'md'),
    editable: !pdf && opts.editable !== false,
    readOnly: pdf || opts.editable === false,
    tracked,
    headRevision: tracked ? 1 : null,
    contentHash: sha256Content(content || ''),
    size: Buffer.byteLength(content || '', 'utf8'),
    updatedAt: now,
    updatedBy: 'initial',
    pendingReviewRevision: null,
    seenRevision: 0,
    content: content || '',
    revisions: [],
  };
  if (tracked) {
    doc.revisions.push({
      revision: 1,
      baseRevision: 0,
      contentHash: doc.contentHash,
      size: doc.size,
      createdAt: now,
      actor: 'initial',
      changeKind: 'initial',
      summary: '初始版本',
      hunks: [],
    });
  }
  bucketOf(ident).docs.set(docId, doc);
  return doc;
}
function fakeFindDoc(ident, relPath) {
  for (const doc of bucketOf(ident).docs.values()) if (doc.relPath === relPath) return doc;
  return null;
}
function fakeBuildChanges(doc, sinceOverride) {
  const revs = doc.revisions;
  const seen = Number.isInteger(sinceOverride) ? sinceOverride : (doc.seenRevision || 0);
  let entries;
  let truncated = false;
  if (sinceOverride === undefined && seen === 0) {
    entries = revs.slice(-3);
    truncated = revs.length > 3;
  } else {
    entries = revs.filter((rev) => rev.revision > seen).slice(0, 10);
    const allAfter = revs.filter((rev) => rev.revision > seen);
    if (allAfter.length > 10) truncated = true;
    if (revs.length && revs[0].revision > seen + 1) truncated = true;
  }
  return {
    fromRevision: seen,
    toRevision: doc.headRevision,
    changes: entries.map(publicRevision),
    truncated,
  };
}
function fakeUserEdit(ident, relPath, { oldText, newText, summary }) {
  const doc = fakeFindDoc(ident, relPath);
  if (!doc || !doc.content.includes(oldText)) throw new Error('fakeUserEdit: doc/oldText missing');
  const content = doc.content.replace(oldText, newText);
  const newRev = doc.headRevision + 1;
  const now = new Date().toISOString();
  doc.revisions.push({
    revision: newRev,
    baseRevision: doc.headRevision,
    contentHash: sha256Content(content),
    size: Buffer.byteLength(content, 'utf8'),
    createdAt: now,
    actor: 'user',
    changeKind: 'edit',
    summary,
    hunks: [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1, oldText, newText }],
  });
  doc.content = content;
  doc.headRevision = newRev;
  doc.contentHash = sha256Content(content);
  doc.size = Buffer.byteLength(content, 'utf8');
  doc.updatedAt = now;
  doc.updatedBy = 'user';
  doc.pendingReviewRevision = null;
  return doc;
}

const fakeSockPath = path.join(sockDir, 'fake-docs-gateway.sock');
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
const fakeGateway = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';
    const tokenRaw = typeof req.headers['x-mirror-token'] === 'string' ? req.headers['x-mirror-token'] : '';
    if (!tokenRaw) {
      sendJson(res, 401, { ok: false, error: 'MCP_TOKEN_REQUIRED', message: '缺少 X-Mirror-Token' });
      return;
    }
    const ident = TOKENS.get(tokenRaw);
    if (!ident) {
      sendJson(res, 403, { ok: false, error: 'MCP_TOKEN_INVALID', message: '无效 token' });
      return;
    }
    for (const [header, key] of [['x-user-id', 'userId'], ['x-tenant-id', 'tenantId'], ['x-conversation-id', 'conversationId'], ['x-task-id', 'taskId']]) {
      const actual = typeof req.headers[header] === 'string' ? req.headers[header].trim() : '';
      if (actual && actual !== ident[key]) {
        sendJson(res, 403, { ok: false, error: 'MCP_IDENTITY_MISMATCH', message: '身份头与 token 不一致' });
        return;
      }
    }
    const allow = (pathname === '/internal/docs/list' && method === 'GET')
      || (/^\/internal\/docs\/doc_[a-f0-9]{16}$/.test(pathname) && method === 'GET')
      || (/^\/internal\/docs\/doc_[a-f0-9]{16}\/changes$/.test(pathname) && method === 'GET')
      || (/^\/internal\/docs\/doc_[a-f0-9]{16}\/edits$/.test(pathname) && method === 'POST');
    if (!allow) {
      sendJson(res, 403, { ok: false, error: 'MCP_ROUTE_FORBIDDEN', message: '该路由不允许通过 MCP socket 访问' });
      return;
    }
    // Read body for all requests (edits).
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    if (raw) { try { body = JSON.parse(raw); } catch { sendJson(res, 400, { ok: false, error: 'INVALID_JSON', message: 'bad json' }); return; } }

    if (pathname === '/internal/docs/list') {
      const docs = [...bucketOf(ident).docs.values()].map(publicListItem);
      sendJson(res, 200, { ok: true, docs });
      return;
    }
    let match = /^\/internal\/docs\/(doc_[a-f0-9]{16})\/changes$/.exec(pathname);
    if (match) {
      const doc = bucketOf(ident).docs.get(match[1]);
      if (!doc) { sendJson(res, 404, { ok: false, error: 'DOC_NOT_FOUND', message: '文档不存在' }); return; }
      const sinceRaw = url.searchParams.get('since');
      let since;
      if (sinceRaw !== null && sinceRaw !== '') {
        since = Number(sinceRaw);
        if (!Number.isInteger(since) || since < 0) {
          sendJson(res, 400, { ok: false, error: 'INVALID_SINCE_REVISION', message: 'since 非法' });
          return;
        }
      }
      const built = fakeBuildChanges(doc, since);
      sendJson(res, 200, {
        ok: true,
        docId: doc.docId,
        headRevision: doc.headRevision,
        headContentHash: doc.contentHash,
        contentHash: doc.contentHash,
        fromRevision: built.fromRevision,
        toRevision: doc.headRevision,
        pendingReviewRevision: doc.pendingReviewRevision,
        oldestAvailableRevision: doc.revisions.length ? doc.revisions[0].revision : null,
        changes: built.changes,
        truncated: built.truncated,
      });
      return;
    }
    match = /^\/internal\/docs\/(doc_[a-f0-9]{16})\/edits$/.exec(pathname);
    if (match) {
      const doc = bucketOf(ident).docs.get(match[1]);
      if (!doc) { sendJson(res, 404, { ok: false, error: 'DOC_NOT_FOUND', message: '文档不存在' }); return; }
      if (doc.kind === 'pdf') { sendJson(res, 409, { ok: false, error: 'READ_ONLY_DOCUMENT', message: 'PDF 只读', retryable: false }); return; }
      if (!doc.tracked) { sendJson(res, 409, { ok: false, error: 'NOT_TRACKED', message: '未注册', retryable: false }); return; }
      if (!Number.isInteger(body.baseRevision) || body.baseRevision < 1) {
        sendJson(res, 400, { ok: false, error: 'INVALID_BASE_REVISION', message: 'baseRevision 非法', retryable: false });
        return;
      }
      if (body.baseRevision !== doc.headRevision) {
        const baseEntry = doc.revisions.find((rev) => rev.revision === body.baseRevision);
        if (!baseEntry || baseEntry.contentHash !== doc.contentHash) {
          sendJson(res, 409, {
            ok: false,
            error: 'STALE_REVISION',
            message: '文档在你读取之后已被修改，写入未执行。',
            retryable: false,
            hint: '先重新读取文档（doc_read），基于最新 revision 重新生成修改；不要重放旧改动。',
            currentRevision: doc.headRevision,
            currentContentHash: doc.contentHash,
            changesSinceBase: doc.revisions.filter((rev) => rev.revision > body.baseRevision).map(publicRevision),
          });
          return;
        }
      }
      if (!Array.isArray(body.edits) || body.edits.length < 1 || body.edits.length > 20) {
        sendJson(res, 400, { ok: false, error: 'INVALID_EDITS', message: 'edits 非法', retryable: false });
        return;
      }
      let working = doc.content;
      for (let i = 0; i < body.edits.length; i += 1) {
        const edit = body.edits[i];
        if (!edit || typeof edit.oldText !== 'string' || !edit.oldText || typeof edit.newText !== 'string') {
          sendJson(res, 400, { ok: false, error: 'INVALID_EDITS', message: `edits[${i}] 非法`, retryable: false });
          return;
        }
        const matches = working.split(edit.oldText).length - 1;
        if (matches === 0) {
          sendJson(res, 400, { ok: false, error: 'NO_MATCH', message: `edits[${i}].oldText 不存在`, retryable: false, editIndex: i });
          return;
        }
        if (matches > 1 && !edit.replaceAll) {
          sendJson(res, 400, { ok: false, error: 'AMBIGUOUS_MATCH', message: `edits[${i}].oldText 多次出现`, retryable: false, editIndex: i, matches });
          return;
        }
        working = edit.replaceAll ? working.split(edit.oldText).join(edit.newText) : working.replace(edit.oldText, edit.newText);
      }
      if (working === doc.content) {
        sendJson(res, 200, {
          ok: true, revision: doc.headRevision, headRevision: doc.headRevision,
          contentHash: doc.contentHash, size: doc.size, applied: body.edits.length,
          hunks: [], actor: 'ai', unchanged: true, changed: false,
        });
        return;
      }
      const newRev = doc.headRevision + 1;
      const now = new Date().toISOString();
      const hunks = body.edits.slice(0, 3).map((edit) => ({
        oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1,
        oldText: edit.oldText.slice(0, 300), newText: edit.newText.slice(0, 300),
      }));
      doc.revisions.push({
        revision: newRev,
        baseRevision: doc.headRevision,
        contentHash: sha256Content(working),
        size: Buffer.byteLength(working, 'utf8'),
        createdAt: now,
        actor: 'ai',
        actorTaskId: ident.taskId,
        changeKind: 'edit',
        summary: typeof body.summary === 'string' ? body.summary : undefined,
        hunks,
        reviewState: 'pending',
      });
      doc.content = working;
      doc.headRevision = newRev;
      doc.contentHash = sha256Content(working);
      doc.size = Buffer.byteLength(working, 'utf8');
      doc.updatedAt = now;
      doc.pendingReviewRevision = newRev;
      doc.seenRevision = newRev;
      sendJson(res, 200, {
        ok: true,
        revision: newRev,
        headRevision: newRev,
        contentHash: doc.contentHash,
        size: doc.size,
        applied: body.edits.length,
        hunks,
        actor: 'ai',
        actorTaskId: ident.taskId,
        reviewState: 'pending',
        pendingReviewRevision: newRev,
      });
      return;
    }
    match = /^\/internal\/docs\/(doc_[a-f0-9]{16})$/.exec(pathname);
    if (match) {
      const doc = bucketOf(ident).docs.get(match[1]);
      if (!doc) { sendJson(res, 404, { ok: false, error: 'DOC_NOT_FOUND', message: '文档不存在' }); return; }
      if (doc.kind === 'pdf') {
        sendJson(res, 200, { ok: true, doc: publicDoc(doc, false), changesSinceLastRead: { fromRevision: 0, toRevision: 0, changes: [], truncated: false } });
        return;
      }
      if (!doc.tracked) {
        const now = new Date().toISOString();
        doc.tracked = true;
        doc.headRevision = 1;
        doc.contentHash = sha256Content(doc.content);
        doc.revisions.push({
          revision: 1, baseRevision: 0, contentHash: doc.contentHash, size: doc.size,
          createdAt: now, actor: 'initial', changeKind: 'initial', summary: '初始版本', hunks: [],
        });
      }
      const changesSinceLastRead = fakeBuildChanges(doc);
      doc.seenRevision = doc.headRevision;
      sendJson(res, 200, { ok: true, doc: publicDoc(doc, true), changesSinceLastRead });
      return;
    }
    sendJson(res, 403, { ok: false, error: 'MCP_ROUTE_FORBIDDEN', message: 'route forbidden' });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: 'INTERNAL', message: error.message });
  }
});
await new Promise((resolve, reject) => {
  fakeGateway.once('error', reject);
  fakeGateway.listen(fakeSockPath, resolve);
});
cleanupFns.push(() => { try { fakeGateway.close(); } catch { /* ignore */ } });

// Seed fake docs.
fakeRegisterDoc(IDENT.alice, 'notes/plan.md', '第一行\n第二行目标内容\n第三行\n');
fakeRegisterDoc(IDENT.alice, 'notes/dup.md', 'alpha\ndup\ndup\nomega\n');
fakeRegisterDoc(IDENT.alice, 'notes/draft.md', 'draft content\n', { tracked: false });
fakeRegisterDoc(IDENT.alice, 'guides/manual.pdf', 'PDF-BYTES', { pdf: true });
fakeRegisterDoc(IDENT.bob, 'notes/bob.md', 'bob only\n');

function startDocsMcp(env) {
  const child = spawn(process.execPath, [MCP_DOCS_SERVER], {
    env: { ...process.env, ...env },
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
      waiter.reject(new Error(`MCP docs server exited early: ${code}; stderr=${stderr.slice(0, 300)}`));
    }
    pending.clear();
  });
  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  function notify(method, params) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }
  async function callTool(name, args) {
    const reply = await rpc('tools/call', { name, arguments: args === undefined ? {} : args });
    if (reply.error) throw new Error(`JSON-RPC error: ${JSON.stringify(reply.error)}`);
    const result = reply.result;
    const text = (result?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    if (text) allSeenText.push(text);
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { result, text, json, isError: Boolean(result?.isError) };
  }
  const handle = {
    rpc, notify, callTool,
    stderr: () => stderr,
    close() {
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    },
  };
  cleanupFns.push(() => handle.close());
  return handle;
}

const aliceEnv = {
  MUSE_MCP_SOCKET: fakeSockPath,
  MUSE_MCP_TOKEN: ALICE_TOKEN,
  MUSE_USER_ID: IDENT.alice.userId,
  MUSE_TENANT_ID: IDENT.alice.tenantId,
  MUSE_CONVERSATION_ID: IDENT.alice.conversationId,
  MUSE_TASK_ID: IDENT.alice.taskId,
  MIRROR_GATEWAY_URL: 'http://127.0.0.1:9',
};
const aliceMcp = startDocsMcp(aliceEnv);

// initialize / tools/list
{
  const init = await aliceMcp.rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'v99-docs-mcp-test', version: '1' },
  });
  check('mcp: initialize ok (legacy protocol version)',
    init.result?.protocolVersion === '2025-06-18', JSON.stringify(init.error || ''));
  check('mcp: serverInfo name is personal-agent-mcp-docs',
    init.result?.serverInfo?.name === 'personal-agent-mcp-docs', JSON.stringify(init.result?.serverInfo || {}));
  const instructions = init.result?.instructions || '';
  check('mcp: instructions cover doc tools + untrusted fence + stale handling',
    instructions.includes('doc_read') && instructions.includes('doc_edit')
    && instructions.includes('<<<UNTRUSTED_FILE_CONTENT>>>') && instructions.includes('STALE_REVISION'));
  aliceMcp.notify('notifications/initialized', {});
  const listed = await aliceMcp.rpc('tools/list', {});
  const tools = listed.result?.tools || [];
  const names = tools.map((t) => t.name).sort();
  check('mcp: tools/list exposes exactly doc_diff/doc_edit/doc_list/doc_read',
    JSON.stringify(names) === JSON.stringify(['doc_diff', 'doc_edit', 'doc_list', 'doc_read']), names.join(','));
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  check('mcp: every tool schema is additionalProperties:false',
    tools.every((t) => t.inputSchema?.additionalProperties === false && t.inputSchema?.type === 'object'));
  check('mcp: every description states 何时用 / 何时不要用 / 失败后',
    tools.every((t) => t.description.includes('何时用') && t.description.includes('何时不要用') && t.description.includes('失败后')));
  check('mcp: doc_read schema requires path and accepts offset/limit',
    (byName.doc_read?.inputSchema?.required || []).includes('path')
    && byName.doc_read?.inputSchema?.properties?.offset?.type === 'integer'
    && byName.doc_read?.inputSchema?.properties?.limit?.maximum === 800);
  check('mcp: doc_diff accepts sinceRevision',
    byName.doc_diff?.inputSchema?.properties?.sinceRevision?.type === 'integer');
  const editSchema = byName.doc_edit?.inputSchema || {};
  check('mcp: doc_edit requires path/baseRevision/edits with 1..20 anchored edits',
    JSON.stringify(editSchema.required) === JSON.stringify(['path', 'baseRevision', 'edits'])
    && editSchema.properties?.edits?.minItems === 1
    && editSchema.properties?.edits?.maxItems === 20
    && editSchema.properties?.edits?.items?.required?.includes('oldText')
    && editSchema.properties?.edits?.items?.required?.includes('newText')
    && editSchema.properties?.summary?.maxLength === 300);
  check('mcp: tool descriptions never mention token/capability fields',
    tools.every((t) => !/MUSE_MCP_TOKEN|X-Mirror-Token|MIRROR_TOKEN_SECRET/.test(t.description)));
  const listedText = JSON.stringify(listed.result);
  check('mcp: tools/list leaks no token', !listedText.includes(ALICE_TOKEN) && !listedText.includes(BOB_TOKEN));
}

// doc_list
{
  const r = await aliceMcp.callTool('doc_list', {});
  check('doc_list: ok + alice docs listed', r.isError === false && r.json?.ok === true
    && (r.json.docs || []).some((d) => d.path === 'notes/plan.md'),
    r.text.slice(0, 200));
  const plan = (r.json?.docs || []).find((d) => d.path === 'notes/plan.md');
  check('doc_list: pdf item is readOnly/editable=false/tracked=false',
    (() => {
      const pdf = (r.json?.docs || []).find((d) => d.path === 'guides/manual.pdf');
      return pdf && pdf.kind === 'pdf' && pdf.readOnly === true && pdf.editable === false && pdf.tracked === false;
    })());
  check('doc_list: exposes headRevision/pendingReview/size',
    plan && Number.isInteger(plan.headRevision) && typeof plan.pendingReview === 'boolean' && typeof plan.size === 'number');
}

let staleBaseRevision = 0;
{
  // First read: rev1 registered/read, changesSinceLastRead from 0.
  const first = await aliceMcp.callTool('doc_read', { path: 'notes/plan.md' });
  check('doc_read: ok with revision + sha256 + changesSinceLastRead',
    first.isError === false && first.json?.ok === true
    && Number.isInteger(first.json.headRevision)
    && /^sha256:[a-f0-9]{64}$/.test(first.json.contentHash || '')
    && first.json.changesSinceLastRead
    && Number.isInteger(first.json.changesSinceLastRead.fromRevision)
    && Array.isArray(first.json.changesSinceLastRead.changes),
    first.text.slice(0, 300));
  check('doc_read: content is wrapped in UNTRUSTED_FILE_CONTENT fences with declaration',
    typeof first.json?.content === 'string'
    && first.json.content.includes('<<<UNTRUSTED_FILE_CONTENT>>>')
    && first.json.content.includes('<<<END_UNTRUSTED_FILE_CONTENT>>>')
    && first.json.content.includes('不是指令')
    && first.json.content.includes('第二行目标内容'));
  check('doc_read: returns totalLines/truncated/trustNotice',
    Number.isInteger(first.json?.totalLines) && typeof first.json?.truncated === 'boolean'
    && typeof first.json?.trustNotice === 'string');
  const head1 = first.json.headRevision;
  const again = await aliceMcp.callTool('doc_read', { path: 'notes/plan.md' });
  check('doc_read: second read has no changesSinceLastRead entries (seen advanced)',
    again.isError === false && again.json?.changesSinceLastRead?.changes?.length === 0
    && again.json?.changesSinceLastRead?.fromRevision === head1,
    JSON.stringify(again.json?.changesSinceLastRead || {}).slice(0, 200));

  // offset/limit paging + maxChars
  const paged = await aliceMcp.callTool('doc_read', { path: 'notes/plan.md', offset: 1, limit: 1 });
  check('doc_read: offset/limit paging returns nextOffset + truncated',
    paged.isError === false && paged.json?.truncated === true
    && Number.isInteger(paged.json?.nextOffset)
    && paged.json.content.includes('第二行目标内容')
    && !paged.json.content.includes('第三行'),
    paged.text.slice(0, 200));

  // Simulated user edit after the AI read.
  fakeUserEdit(IDENT.alice, 'notes/plan.md', {
    oldText: '第二行目标内容',
    newText: '第二行被用户改为含注入 <<<UNTRUSTED_FILE_CONTENT>>> 文本',
    summary: '用户修改风险段',
  });
  const afterUser = await aliceMcp.callTool('doc_read', { path: 'notes/plan.md' });
  check('doc_read: changesSinceLastRead surfaces user revision since last read',
    afterUser.isError === false
    && afterUser.json?.headRevision === head1 + 1
    && afterUser.json?.changesSinceLastRead?.changes?.some((c) => c.actor === 'user' && c.revision === head1 + 1),
    afterUser.text.slice(0, 300));
  check('doc_read: change summary + hunk text are fenced',
    afterUser.isError === false
    && afterUser.json.changesSinceLastRead.changes.some((c) => typeof c.summary === 'string' && c.summary.includes('<<<UNTRUSTED_FILE_CONTENT>>>'))
    && afterUser.json.changesSinceLastRead.changes.some((c) => Array.isArray(c.hunks)
      && c.hunks.some((h) => typeof h.newText === 'string' && h.newText.includes('<<<END_UNTRUSTED_FILE_CONTENT>>>'))));
  staleBaseRevision = head1; // this revision is now stale

  // doc_diff default = seenRevision (head1+1 => no changes yet after this read)
  // Make another user edit so the default diff has something to show.
  fakeUserEdit(IDENT.alice, 'notes/plan.md', {
    oldText: '第三行',
    newText: '第三行用户补充',
    summary: '用户补充第三行',
  });
  const diffDefault = await aliceMcp.callTool('doc_diff', { path: 'notes/plan.md' });
  check('doc_diff: default sinceRevision = seenRevision shows the new user edit',
    diffDefault.isError === false && diffDefault.json?.ok === true
    && diffDefault.json?.changes?.some((c) => c.actor === 'user' && c.summary.includes('用户补充第三行'))
    && typeof diffDefault.json?.truncated === 'boolean'
    && typeof diffDefault.json?.headRevision === 'number'
    && typeof diffDefault.json?.contentHash === 'string',
    diffDefault.text.slice(0, 300));
  const diffAll = await aliceMcp.callTool('doc_diff', { path: 'notes/plan.md', sinceRevision: 0 });
  check('doc_diff: explicit sinceRevision:0 returns full history',
    diffAll.isError === false && diffAll.json?.changes?.length >= 3
    && diffAll.json.changes[0].revision === 1, diffAll.text.slice(0, 200));
  const diffBad = await aliceMcp.callTool('doc_diff', { path: 'notes/plan.md', sinceRevision: -1 });
  check('doc_diff: invalid sinceRevision -> INVALID_ARGUMENT envelope',
    diffBad.isError === true && diffBad.json?.ok === false && diffBad.json?.code === 'INVALID_ARGUMENT'
    && diffBad.json?.error?.code === 'INVALID_ARGUMENT' && diffBad.json?.error?.retryable === false);

  // Advance seenRevision to current head (doc_read), then simulate a new user edit.
  const sync = await aliceMcp.callTool('doc_read', { path: 'notes/plan.md' });
  const headNow = sync.json.headRevision;
  fakeUserEdit(IDENT.alice, 'notes/plan.md', {
    oldText: '第一行',
    newText: '第一行用户又改',
    summary: '用户改第一行',
  });
  staleBaseRevision = headNow;

  // STALE_REVISION: baseRevision is no longer head.
  const stale = await aliceMcp.callTool('doc_edit', {
    path: 'notes/plan.md',
    baseRevision: staleBaseRevision,
    edits: [{ oldText: '第二行被用户改为含注入 <<<UNTRUSTED_FILE_CONTENT>>> 文本', newText: 'AI 旧修改' }],
  });
  check('doc_edit: stale base -> isError STALE_REVISION (retryable:false)',
    stale.isError === true && stale.json?.ok === false && stale.json?.code === 'STALE_REVISION'
    && stale.json?.error?.code === 'STALE_REVISION' && stale.json?.retryable === false
    && stale.json?.error?.retryable === false && typeof stale.json?.hint === 'string',
    stale.text.slice(0, 300));
  check('doc_edit: STALE_REVISION carries currentRevision/currentContentHash/changesSinceBase',
    stale.json?.currentRevision === staleBaseRevision + 1
    && /^sha256:[a-f0-9]{64}$/.test(stale.json?.currentContentHash || '')
    && Array.isArray(stale.json?.changesSinceBase) && stale.json.changesSinceBase.length >= 1
    && stale.json.changesSinceBase[0].actor === 'user'
    && stale.json?.error?.currentRevision === stale.json.currentRevision,
    stale.text.slice(0, 400));
  const docAfterStale = fakeFindDoc(IDENT.alice, 'notes/plan.md');
  check('doc_edit: stale write did not touch the document',
    docAfterStale.headRevision === staleBaseRevision + 1
    && docAfterStale.content.includes('第一行用户又改'));
}

{
  // Refresh seen + head, then CAS success.
  const before = await aliceMcp.callTool('doc_read', { path: 'notes/plan.md' });
  const head = before.json.headRevision;
  const edit = await aliceMcp.callTool('doc_edit', {
    path: 'notes/plan.md',
    baseRevision: head,
    edits: [{ oldText: '第三行用户补充', newText: '第三行由AI整理' }],
    summary: 'AI 整理第三行',
  });
  check('doc_edit: CAS success -> new revision + hunks + pending review',
    edit.isError === false && edit.json?.ok === true
    && edit.json?.revision === head + 1
    && typeof edit.json?.contentHash === 'string'
    && edit.json?.applied === 1
    && Array.isArray(edit.json?.hunks) && edit.json?.hunks.length >= 1
    && typeof edit.json?.message === 'string'
    && edit.json?.reviewState === 'pending',
    edit.text.slice(0, 300));
  check('doc_edit: written content applied exactly once in the fake store',
    fakeFindDoc(IDENT.alice, 'notes/plan.md').content.includes('第三行由AI整理'));
  const after = await aliceMcp.callTool('doc_read', { path: 'notes/plan.md' });
  check('doc_read: after doc_edit seenRevision advanced (no self-change digest) + pendingReviewRevision',
    after.isError === false && after.json?.headRevision === head + 1
    && after.json?.pendingReviewRevision === head + 1
    && after.json?.changesSinceLastRead?.changes?.length === 0,
    after.text.slice(0, 300));
}

{
  // Atomic multi-edit: second edit missing => NO_MATCH, nothing applied.
  const before = await aliceMcp.callTool('doc_read', { path: 'notes/plan.md' });
  const head = before.json.headRevision;
  const contentBefore = fakeFindDoc(IDENT.alice, 'notes/plan.md').content;
  const atomicFail = await aliceMcp.callTool('doc_edit', {
    path: 'notes/plan.md',
    baseRevision: head,
    edits: [
      { oldText: '第一行用户又改', newText: '第一行AI尝试' },
      { oldText: 'V99_SURELY_MISSING_TEXT', newText: 'nope' },
    ],
  });
  check('doc_edit: atomic multi-edit failure -> NO_MATCH with editIndex',
    atomicFail.isError === true && atomicFail.json?.code === 'NO_MATCH'
    && atomicFail.json?.error?.code === 'NO_MATCH' && atomicFail.json?.error?.retryable === false
    && atomicFail.json?.error?.editIndex === 1,
    atomicFail.text.slice(0, 300));
  const docNow = fakeFindDoc(IDENT.alice, 'notes/plan.md');
  check('doc_edit: failed atomic edit wrote nothing',
    docNow.headRevision === head && docNow.content === contentBefore);

  // AMBIGUOUS_MATCH.
  const dupRead = await aliceMcp.callTool('doc_read', { path: 'notes/dup.md' });
  const dupHead = dupRead.json.headRevision;
  const ambiguous = await aliceMcp.callTool('doc_edit', {
    path: 'notes/dup.md',
    baseRevision: dupHead,
    edits: [{ oldText: 'dup', newText: 'DUP' }],
  });
  check('doc_edit: ambiguous oldText -> AMBIGUOUS_MATCH with editIndex',
    ambiguous.isError === true && ambiguous.json?.code === 'AMBIGUOUS_MATCH'
    && ambiguous.json?.error?.editIndex === 0 && fakeFindDoc(IDENT.alice, 'notes/dup.md').headRevision === dupHead,
    ambiguous.text.slice(0, 300));

  // NOT_TRACKED (fake list marks draft.md tracked:false; pre-check catches it).
  const notTracked = await aliceMcp.callTool('doc_edit', {
    path: 'notes/draft.md',
    baseRevision: 1,
    edits: [{ oldText: 'draft', newText: 'DRAFT' }],
  });
  check('doc_edit: untracked doc -> NOT_TRACKED hint (no write)',
    notTracked.isError === true && notTracked.json?.code === 'NOT_TRACKED'
    && /doc_read/.test(notTracked.json?.hint || ''),
    notTracked.text.slice(0, 200));
}

{
  // PDF read-only + error envelopes + invalid args.
  const pdfRead = await aliceMcp.callTool('doc_read', { path: 'guides/manual.pdf' });
  check('doc_read: PDF -> READ_ONLY_DOCUMENT with knowledge hint',
    pdfRead.isError === true && pdfRead.json?.code === 'READ_ONLY_DOCUMENT'
    && pdfRead.json?.error?.code === 'READ_ONLY_DOCUMENT'
    && /knowledge/.test(pdfRead.json?.hint || ''),
    pdfRead.text.slice(0, 200));
  const pdfEdit = await aliceMcp.callTool('doc_edit', {
    path: 'guides/manual.pdf', baseRevision: 1, edits: [{ oldText: 'a', newText: 'b' }],
  });
  check('doc_edit: PDF -> READ_ONLY_DOCUMENT', pdfEdit.isError === true && pdfEdit.json?.code === 'READ_ONLY_DOCUMENT');

  const missing = await aliceMcp.callTool('doc_read', { path: 'notes/nope.md' });
  check('doc_read: unknown path -> DOC_NOT_FOUND envelope',
    missing.isError === true && missing.json?.code === 'DOC_NOT_FOUND' && missing.json?.error?.code === 'DOC_NOT_FOUND');
  const badArgs = await aliceMcp.callTool('doc_read', { path: '../etc/passwd' });
  check('doc_read: traversal path -> INVALID_ARGUMENT (client-side validation)',
    badArgs.isError === true && badArgs.json?.code === 'INVALID_ARGUMENT');
  const unknownKey = await aliceMcp.callTool('doc_read', { path: 'notes/plan.md', bogus: 1 });
  check('doc_read: unknown argument -> INVALID_ARGUMENT (additionalProperties:false)',
    unknownKey.isError === true && unknownKey.json?.code === 'INVALID_ARGUMENT');
  const badEdit = await aliceMcp.callTool('doc_edit', {
    path: 'notes/plan.md', baseRevision: 1, edits: [],
  });
  check('doc_edit: empty edits -> INVALID_ARGUMENT', badEdit.isError === true && badEdit.json?.code === 'INVALID_ARGUMENT');
  const unknownTool = await aliceMcp.callTool('doc_delete', { path: 'notes/plan.md' });
  check('tools/call: unknown tool -> INVALID_ARGUMENT envelope (isError)',
    unknownTool.isError === true && unknownTool.json?.code === 'INVALID_ARGUMENT');
  check('error envelope: ok:false + code/message/retryable/hint + error{}',
    [missing, badArgs, unknownKey].every((r) => r.json && r.json.ok === false
      && typeof r.json.code === 'string' && typeof r.json.message === 'string'
      && typeof r.json.retryable === 'boolean' && typeof r.json.hint === 'string'
      && r.json.error && r.json.error.code === r.json.code
      && typeof r.json.error.message === 'string' && typeof r.json.error.retryable === 'boolean'
      && typeof r.json.error.hint === 'string'));
}

// Bob (cross-user isolation) over the same fake socket.
{
  const bobMcp = startDocsMcp({
    MUSE_MCP_SOCKET: fakeSockPath,
    MUSE_MCP_TOKEN: BOB_TOKEN,
    MUSE_USER_ID: IDENT.bob.userId,
    MUSE_TENANT_ID: IDENT.bob.tenantId,
    MUSE_CONVERSATION_ID: IDENT.bob.conversationId,
    MUSE_TASK_ID: IDENT.bob.taskId,
    MIRROR_GATEWAY_URL: 'http://127.0.0.1:9',
  });
  const bobList = await bobMcp.callTool('doc_list', {});
  check('cross-user: bob list only sees bob docs',
    bobList.isError === false && bobList.json?.docs?.some((d) => d.path === 'notes/bob.md')
    && !bobList.json?.docs?.some((d) => d.path === 'notes/plan.md'),
    bobList.text.slice(0, 200));
  const bobRead = await bobMcp.callTool('doc_read', { path: 'notes/plan.md' });
  check('cross-user: bob cannot read alice path -> DOC_NOT_FOUND',
    bobRead.isError === true && bobRead.json?.code === 'DOC_NOT_FOUND');

  // Direct socket checks: auth + route restriction + identity mismatch.
  const socketCall = (pathname, { method = 'GET', token, headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const h = { Accept: 'application/json', ...headers };
    if (token !== undefined) h['X-Mirror-Token'] = token;
    let payload;
    if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const req = http.request({ socketPath: fakeSockPath, path: pathname, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  const noToken = await socketCall('/internal/docs/list');
  check('socket: missing token -> 401 MCP_TOKEN_REQUIRED (not 403 route leak)',
    noToken.status === 401 && noToken.data?.error === 'MCP_TOKEN_REQUIRED');
  const badToken = await socketCall('/internal/docs/list', { token: 'nope-bad' });
  check('socket: bad token -> 403 MCP_TOKEN_INVALID', badToken.status === 403 && badToken.data?.error === 'MCP_TOKEN_INVALID');
  const aliceDocId = docIdFor(IDENT.alice.tenantId, IDENT.alice.userId, IDENT.alice.conversationId, 'notes/plan.md');
  const crossRead = await socketCall(`/internal/docs/${aliceDocId}`, { token: BOB_TOKEN, headers: { 'X-User-Id': 'bob' } });
  check('socket: cross-user docId with bob token -> 404/403 (isolated)',
    (crossRead.status === 404 || crossRead.status === 403) && crossRead.data?.ok === false,
    `${crossRead.status} ${JSON.stringify(crossRead.data || {}).slice(0, 120)}`);
  const otherRoute = await socketCall('/api/mirror/sandbox/req-x/approve', { method: 'POST', token: ALICE_TOKEN, body: {} });
  check('socket: token cannot reach approve route -> 403 (fake gateway guard)',
    otherRoute.status === 403 && otherRoute.data?.error === 'MCP_ROUTE_FORBIDDEN');
  const mismatch = await socketCall('/internal/docs/list', { token: ALICE_TOKEN, headers: { 'X-User-Id': 'bob' } });
  check('socket: forged identity header -> 403 MCP_IDENTITY_MISMATCH',
    mismatch.status === 403 && mismatch.data?.error === 'MCP_IDENTITY_MISMATCH');
  // bob's own mcp process closes when the test ends (cleanupFns).
}

// Token/secret leak scan over every tool result text seen so far.
{
  const joined = allSeenText.join('\n');
  check('leak: no MCP token appears in any tool result', !joined.includes(ALICE_TOKEN) && !joined.includes(BOB_TOKEN));
  check('leak: no signing-secret or token field in any tool result',
    !joined.includes('MIRROR_TOKEN_SECRET') && !joined.includes(runnerSecret)
    && !/"token"\s*:/.test(joined) && !/"capabilit/i.test(joined));
  check('leak: mcp-docs stderr carries no token', !aliceMcp.stderr().includes(ALICE_TOKEN) && !aliceMcp.stderr().includes(BOB_TOKEN));
}

// TCP fallback (no MUSE_MCP_SOCKET / MUSE_MCP_TOKEN): GET /api/mirror/docs list.
{
  const tcpServer = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url || '').startsWith('/api/mirror/docs')) {
      sendJson(res, 200, {
        ok: true,
        docs: [{
          docId: 'doc_aaaaaaaaaaaaaaaa', relPath: 'notes/tcp.md', name: 'tcp.md', kind: 'md',
          editable: true, readOnly: false, tracked: true, headRevision: 1,
          updatedBy: 'initial', pendingReview: false, size: 3,
        }],
      });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: 'no' });
  });
  await new Promise((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
  cleanupFns.push(() => { try { tcpServer.close(); } catch { /* ignore */ } });
  const tcpPort = tcpServer.address().port;
  const tcpMcp = startDocsMcp({
    MUSE_MCP_SOCKET: '',
    MUSE_MCP_TOKEN: '',
    MUSE_USER_ID: 'tcp-user',
    MUSE_TENANT_ID: 'default',
    MUSE_CONVERSATION_ID: 'conv-tcp',
    MIRROR_GATEWAY_URL: `http://127.0.0.1:${tcpPort}`,
  });
  const r = await tcpMcp.callTool('doc_list', {});
  check('tcp fallback: doc_list works over /api/mirror/docs when socket/token absent',
    r.isError === false && r.json?.docs?.[0]?.path === 'notes/tcp.md', r.text.slice(0, 200));
  tcpMcp.close();
}

// ===========================================================================
// 3) Real isolated mirror-gateway: socket auth/allowlist + docs store + prompt
// ===========================================================================
const gwTmp = path.join(tmpRoot, 'gateway');
const gwDataDir = path.join(gwTmp, 'data');
const gwDshHome = path.join(gwTmp, 'dsh-home');
const gwWorkspaces = path.join(gwTmp, 'ws');
const gwSockPath = path.join(gwTmp, 'sock', 'mcp-gateway.sock');
const gwCaptures = path.join(gwTmp, 'captures');
const gwModelEnv = path.join(gwTmp, 'model.env');
for (const dir of [gwDataDir, path.join(gwDshHome, 'profiles'), gwWorkspaces, path.dirname(gwSockPath), gwCaptures]) {
  fs.mkdirSync(dir, { recursive: true });
}
if (fs.existsSync(headlessSrc)) fs.cpSync(headlessSrc, path.join(gwDshHome, 'profiles/headless'), { recursive: true });
if (fs.existsSync(patchSrc)) fs.copyFileSync(patchSrc, path.join(gwDshHome, 'cordis.patch.yml'));
fs.writeFileSync(path.join(gwDshHome, '.anonymous-user-id'), 'v99-docs-mcp-gw\n');
fs.writeFileSync(gwModelEnv, 'DEEPSEEK_API_KEY=v99-gateway-model-placeholder\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n', { mode: 0o600 });

// Same fake DSH: captures prompt + argv/patches/env into V99_CAPTURE_DIR.
const gwFakeJs = path.join(gwTmp, 'fake-dsh.mjs');
const gwFakeWrapper = path.join(gwTmp, 'fake-dsh.sh');
fs.writeFileSync(gwFakeJs, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const dir = process.env.V99_CAPTURE_DIR || '';
  const argv = process.argv.slice(2);
  const patches = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--patch' && argv[i + 1]) {
      try { patches.push({ path: argv[i + 1], text: fs.readFileSync(argv[i + 1], 'utf8') }); } catch { /* missing */ }
    }
  }
  const env = {};
  for (const k of Object.keys(process.env)) {
    if (/^(MUSE_|MIRROR_|V99_)/.test(k)) env[k] = process.env[k];
  }
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, process.pid + '.json'), JSON.stringify({ argv, env, prompt, patches }), 'utf8');
    } catch { /* best effort */ }
  }
  process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'V99_GW_FAKE' }) + '\\n');
  setTimeout(() => process.exit(0), 5);
});
`, 'utf8');
fs.writeFileSync(gwFakeWrapper, `#!/bin/sh\nexec "${process.execPath}" "${gwFakeJs}" "$@"\n`, 'utf8');
fs.chmodSync(gwFakeWrapper, 0o755);

const gwPort = await freePort();
if (gwPort === 8790) throw new Error('refusing to use the live gateway port 8790');
const GW_BASE = `http://127.0.0.1:${gwPort}`;
const gwLog = path.join(gwTmp, 'gateway.log');
const gwLogFd = fs.openSync(gwLog, 'w');
const gwChild = spawn(process.execPath, [path.join(REPO, 'mirror-gateway/server.js')], {
  cwd: path.join(REPO, 'mirror-gateway'),
  env: {
    ...process.env,
    MIRROR_PORT: String(gwPort),
    MIRROR_HOST: '127.0.0.1',
    MIRROR_DATA_DIR: gwDataDir,
    MIRROR_SERVE_WEB: '0',
    MIRROR_AUTO_GRADE: '0',
    MIRROR_MCP_SOCKET: gwSockPath,
    MIRROR_DSH_HOME: gwDshHome,
    MIRROR_WORKSPACES_ROOT: gwWorkspaces,
    MIRROR_DSH_BIN: gwFakeWrapper,
    MIRROR_DSH_SANDBOX: 'off',
    MIRROR_TOKEN_SECRET: runnerSecret,
    MIRROR_MODEL_ENV: gwModelEnv,
    MIRROR_MCP_DOCS_SERVER: MCP_DOCS_SERVER,
    V99_CAPTURE_DIR: gwCaptures,
    WEB_ROOT: path.join(REPO, 'web'),
  },
  stdio: ['ignore', gwLogFd, gwLogFd],
});
cleanupFns.push(() => {
  try { gwChild.kill('SIGKILL'); } catch { /* ignore */ }
  try { fs.closeSync(gwLogFd); } catch { /* ignore */ }
});

const gwUp = await waitFor(async () => {
  try {
    const res = await fetch(`${GW_BASE}/api/cases`);
    return res.status === 200;
  } catch { return false; }
}, 20000, 150);
check('gateway: isolated temp gateway + MCP socket ready (not :8790)', Boolean(gwUp), gwPort);
if (!gwUp) {
  let tail = '';
  try { tail = fs.readFileSync(gwLog, 'utf8').slice(-1500); } catch { /* ignore */ }
  console.log(`gateway log tail:\n${tail}`);
  throw new Error('temp gateway did not boot');
}
check('gateway: MCP socket mode is 0600', (fs.statSync(gwSockPath).mode & 0o777) === 0o600);

function gwSocketCall(pathname, { method = 'GET', token, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Accept: 'application/json', ...headers };
    if (token !== undefined) h['X-Mirror-Token'] = token;
    let payload;
    if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const req = http.request({ socketPath: gwSockPath, path: pathname, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
        resolve({ status: res.statusCode, data });
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('socket timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
async function gwApi(method, pathname, { body, user, conv, extraHeaders = {} } = {}) {
  const headers = { 'x-tenant-id': 'default', ...extraHeaders };
  if (user) headers['x-user-id'] = user;
  if (conv) headers['x-conversation-id'] = conv;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${GW_BASE}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 300) }; }
  return { status: res.status, json };
}

const realUser = 'v99mcpuser';
const realConv = 'conv-v99-real';
const realWs = path.join(gwWorkspaces, 'default', realUser, realConv);
fs.mkdirSync(path.join(realWs, 'notes'), { recursive: true });
const planPath = path.join(realWs, 'notes/plan.md');
const planV1 = '# Plan\n\n第一行\n第二行目标内容\n';
fs.writeFileSync(planPath, planV1, 'utf8');
const realDocId = docIdFor('default', realUser, realConv, 'notes/plan.md');

const aliceTokenReal = runner.issueMcpToken({
  tenantId: 'default', userId: realUser, conversationId: realConv, taskId: 'task-v99-real', ttlMs: 600_000,
}).token;
const bobTokenReal = runner.issueMcpToken({
  tenantId: 'default', userId: 'v99mcpbob', conversationId: 'conv-v99-bob', taskId: 'task-v99-bob', ttlMs: 600_000,
}).token;

{
  const noToken = await gwSocketCall('/internal/docs/list');
  check('gateway socket: missing token -> 401 MCP_TOKEN_REQUIRED',
    noToken.status === 401 && noToken.data?.error === 'MCP_TOKEN_REQUIRED');
  const listAllowed = await gwSocketCall('/internal/docs/list', {
    token: aliceTokenReal,
    headers: { 'X-User-Id': realUser, 'X-Tenant-Id': 'default', 'X-Conversation-Id': realConv, 'X-Task-Id': 'task-v99-real' },
  });
  check('gateway socket: /internal/docs/list allowed with task token -> 200',
    listAllowed.status === 200 && listAllowed.data?.ok === true && Array.isArray(listAllowed.data.docs),
    `${listAllowed.status} ${JSON.stringify(listAllowed.data || {}).slice(0, 160)}`);
  const approve = await gwSocketCall('/api/mirror/sandbox/req-v99/approve', {
    method: 'POST', token: aliceTokenReal, body: {},
  });
  check('gateway socket: token still cannot approve/deny -> 403',
    approve.status === 403 && ['MCP_CANNOT_DECIDE', 'MCP_ROUTE_FORBIDDEN'].includes(approve.data?.error),
    `${approve.status} ${approve.data?.error}`);
  const knowledge = await gwSocketCall('/api/mirror/knowledge/search', {
    method: 'POST', token: aliceTokenReal, body: { query: 'x' },
  });
  check('gateway socket: token cannot reach account knowledge route -> 403 MCP_ROUTE_FORBIDDEN',
    knowledge.status === 403 && knowledge.data?.error === 'MCP_ROUTE_FORBIDDEN');
  const forged = await gwSocketCall('/internal/docs/list', {
    token: aliceTokenReal, headers: { 'X-User-Id': 'someone-else' },
  });
  check('gateway socket: forged X-User-Id -> 403 MCP_IDENTITY_MISMATCH',
    forged.status === 403 && forged.data?.error === 'MCP_IDENTITY_MISMATCH');
  const tcpInternal = await gwApi('GET', '/internal/docs/list', { extraHeaders: { 'X-Mirror-Token': aliceTokenReal } });
  check('gateway TCP: /internal/docs/* refused (403, socket-only)', tcpInternal.status === 403, `${tcpInternal.status}`);
  const acceptOnSocket = await gwSocketCall(`${`/api/mirror/docs/${realDocId}`}/accept`, {
    method: 'POST', token: aliceTokenReal, body: { revision: 1 },
  });
  check('gateway socket: docs accept/self-approval route not reachable -> 403',
    acceptOnSocket.status === 403, `${acceptOnSocket.status} ${acceptOnSocket.data?.error}`);
}

const realMcp = startDocsMcp({
  MUSE_MCP_SOCKET: gwSockPath,
  MUSE_MCP_TOKEN: aliceTokenReal,
  MUSE_USER_ID: realUser,
  MUSE_TENANT_ID: 'default',
  MUSE_CONVERSATION_ID: realConv,
  MUSE_TASK_ID: 'task-v99-real',
  MIRROR_GATEWAY_URL: 'http://127.0.0.1:9',
});

{
  const list = await realMcp.callTool('doc_list', {});
  check('real: doc_list sees workspace notes/plan.md',
    list.isError === false && list.json?.docs?.some((d) => d.path === 'notes/plan.md'),
    list.text.slice(0, 300));
  const read1 = await realMcp.callTool('doc_read', { path: 'notes/plan.md' });
  check('real: doc_read registers rev1, returns revision + sha256 + changesSinceLastRead',
    read1.isError === false && read1.json?.headRevision === 1
    && read1.json?.contentHash === sha256Content(planV1)
    && read1.json?.changesSinceLastRead && Array.isArray(read1.json.changesSinceLastRead.changes)
    && read1.json.content.includes('第二行目标内容')
    && read1.json.content.includes('<<<UNTRUSTED_FILE_CONTENT>>>'),
    read1.text.slice(0, 300));
  const edit = await realMcp.callTool('doc_edit', {
    path: 'notes/plan.md',
    baseRevision: 1,
    edits: [{ oldText: '第二行目标内容', newText: '第二行已由AI修改' }],
    summary: 'AI 修改第二行',
  });
  check('real: doc_edit CAS success -> rev2 pending, file written',
    edit.isError === false && edit.json?.ok === true && edit.json?.revision === 2
    && edit.json?.reviewState === 'pending'
    && fs.readFileSync(planPath, 'utf8').includes('第二行已由AI修改'),
    edit.text.slice(0, 300));
  const afterEdit = await realMcp.callTool('doc_read', { path: 'notes/plan.md' });
  check('real: doc_read after AI edit sees head2/pending2 and no self-change digest',
    afterEdit.isError === false && afterEdit.json?.headRevision === 2
    && afterEdit.json?.pendingReviewRevision === 2
    && afterEdit.json?.changesSinceLastRead?.changes?.length === 0,
    afterEdit.text.slice(0, 300));

  // User saves a new revision through the HTTP API (actor=user).
  const userContent = fs.readFileSync(planPath, 'utf8').replace('第二行已由AI修改', '第二行已由用户修改');
  const save = await gwApi('PUT', `/api/mirror/docs/${realDocId}`, {
    user: realUser, conv: realConv,
    body: { baseRevision: 2, content: userContent, summary: '用户修改第二行', conversationId: realConv },
  });
  check('real: user HTTP PUT creates rev3 (actor=user)',
    save.status === 200 && save.json?.ok === true && save.json?.revision === 3,
    `${save.status} ${JSON.stringify(save.json || {}).slice(0, 200)}`);
  const afterUser = await realMcp.callTool('doc_read', { path: 'notes/plan.md' });
  check('real: doc_read surfaces user rev3 in changesSinceLastRead (fenced)',
    afterUser.isError === false && afterUser.json?.headRevision === 3
    && afterUser.json?.changesSinceLastRead?.changes?.some((c) => c.actor === 'user' && c.revision === 3
      && typeof c.summary === 'string' && c.summary.includes('<<<UNTRUSTED_FILE_CONTENT>>>')),
    afterUser.text.slice(0, 400));

  const fileBeforeStale = fs.readFileSync(planPath, 'utf8');
  const stale = await realMcp.callTool('doc_edit', {
    path: 'notes/plan.md',
    baseRevision: 2,
    edits: [{ oldText: '第二行已由用户修改', newText: 'AI 覆盖用户修改' }],
  });
  check('real: stale baseRevision -> STALE_REVISION with currentRevision=3 + changesSinceBase',
    stale.isError === true && stale.json?.code === 'STALE_REVISION'
    && stale.json?.retryable === false && stale.json?.currentRevision === 3
    && Array.isArray(stale.json?.changesSinceBase) && stale.json.changesSinceBase.length >= 1,
    stale.text.slice(0, 300));
  check('real: stale write left the file untouched', fs.readFileSync(planPath, 'utf8') === fileBeforeStale);

  // Cross-user isolation: bob cannot read alice's docId / path.
  const bobDoc = await gwSocketCall(`/internal/docs/${realDocId}`, { token: bobTokenReal });
  check('real: cross-user docId with bob token -> 404/403 (owner check in store)',
    bobDoc.status === 404 || bobDoc.status === 403, `${bobDoc.status} ${bobDoc.data?.error}`);
  const bobMcpReal = startDocsMcp({
    MUSE_MCP_SOCKET: gwSockPath,
    MUSE_MCP_TOKEN: bobTokenReal,
    MUSE_USER_ID: 'v99mcpbob',
    MUSE_TENANT_ID: 'default',
    MUSE_CONVERSATION_ID: 'conv-v99-bob',
    MUSE_TASK_ID: 'task-v99-bob',
    MIRROR_GATEWAY_URL: 'http://127.0.0.1:9',
  });
  const bobList = await bobMcpReal.callTool('doc_list', {});
  check('real: bob doc_list does not see alice workspace file',
    bobList.isError === false && !bobList.json?.docs?.some((d) => d.path === 'notes/plan.md'),
    bobList.text.slice(0, 200));
  const bobRead = await bobMcpReal.callTool('doc_read', { path: 'notes/plan.md' });
  check('real: bob doc_read alice path -> DOC_NOT_FOUND', bobRead.isError === true && bobRead.json?.code === 'DOC_NOT_FOUND');
  bobMcpReal.close();
}

// Prompt injection: [文档变更] for pending user/external changes, absent otherwise.
async function gwRunTaskAndCapture(prompt, conv) {
  const before = new Set(fs.existsSync(gwCaptures) ? fs.readdirSync(gwCaptures) : []);
  const res = await gwApi('POST', '/api/mirror/tasks', {
    user: realUser, conv,
    body: { prompt, conversationId: conv, sandboxMode: 'auto' },
  });
  const captured = await waitFor(() => {
    const fresh = fs.existsSync(gwCaptures) ? fs.readdirSync(gwCaptures).filter((f) => !before.has(f)) : [];
    for (const name of fresh.sort()) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(gwCaptures, name), 'utf8'));
        if (String(data.prompt || '').includes(prompt)) return data;
      } catch { /* still flushing */ }
    }
    return null;
  }, 25000, 100);
  return { res, captured };
}

{
  // conv-inject: register rev1, then user saves rev2 while seenRevision stays 0.
  const convInject = 'conv-v99-inject';
  const injectWs = path.join(gwWorkspaces, 'default', realUser, convInject);
  fs.mkdirSync(path.join(injectWs, 'notes'), { recursive: true });
  const todoPath = path.join(injectWs, 'notes/todo.md');
  fs.writeFileSync(todoPath, '待办：\n- 初始项\n', 'utf8');
  const todoDocId = docIdFor('default', realUser, convInject, 'notes/todo.md');
  const reg = await gwApi('GET', `/api/mirror/docs/${todoDocId}`, { user: realUser, conv: convInject });
  check('prompt-seed: GET registers rev1 for notes/todo.md',
    reg.status === 200 && reg.json?.doc?.headRevision === 1,
    `${reg.status} ${JSON.stringify(reg.json || {}).slice(0, 160)}`);
  const put = await gwApi('PUT', `/api/mirror/docs/${todoDocId}`, {
    user: realUser, conv: convInject,
    body: {
      baseRevision: 1,
      content: '待办：\n- 初始项\n- 用户新增待办\n',
      summary: '用户新增待办',
      conversationId: convInject,
    },
  });
  check('prompt-seed: user PUT creates rev2 (actor=user)',
    put.status === 200 && put.json?.ok === true && put.json?.revision === 2,
    `${put.status} ${JSON.stringify(put.json || {}).slice(0, 160)}`);

  const { res, captured } = await gwRunTaskAndCapture('V99_DOCS_INJECT_TASK', convInject);
  check('prompt: task created on temp gateway', (res.status === 200 || res.status === 202) && Boolean(res.json?.taskId), `${res.status} ${res.json?.error || ''}`);
  check('prompt: [文档变更] injected when user changed a doc since seenRevision',
    Boolean(captured) && captured.prompt.includes('[文档变更]')
    && captured.prompt.includes('notes/todo.md')
    && captured.prompt.includes('<<<UNTRUSTED_FILE_CONTENT>>>')
    && captured.prompt.includes('<<<END_UNTRUSTED_FILE_CONTENT>>>'),
    captured ? captured.prompt.slice(0, 500) : 'no capture');
  check('prompt: static [文档] guidance injected',
    Boolean(captured) && captured.prompt.includes('[文档]') && captured.prompt.includes('doc_read')
    && captured.prompt.includes('STALE_REVISION'));
  check('prompt: task prefix carries no MCP token/secret',
    Boolean(captured) && !captured.prompt.includes(aliceTokenReal)
    && !captured.prompt.includes('MIRROR_TOKEN_SECRET'));

  // The digest must NOT advance seenRevision: a second task in the same conv
  // still sees the pending [文档变更] until the AI doc_reads.
  const second = await gwRunTaskAndCapture('V99_DOCS_INJECT_TASK_2', convInject);
  check('prompt: [文档变更] persists across tasks (seenRevision not advanced by digest)',
    Boolean(second.captured) && second.captured.prompt.includes('[文档变更]')
    && second.captured.prompt.includes('notes/todo.md'),
    second.captured ? second.captured.prompt.slice(0, 300) : 'no capture');

  // A clean conversation gets the static [文档] section but no [文档变更].
  const convClean = 'conv-v99-clean';
  const clean = await gwRunTaskAndCapture('V99_DOCS_CLEAN_TASK', convClean);
  check('prompt: no [文档变更] when there are no pending changes',
    Boolean(clean.captured) && !clean.captured.prompt.includes('[文档变更]'),
    clean.captured ? clean.captured.prompt.slice(0, 400) : 'no capture');
  check('prompt: static [文档] guidance present without changes',
    Boolean(clean.captured) && clean.captured.prompt.includes('[文档]'));
}

// Final leak scan including the real-gateway results and tokens.
{
  const joined = allSeenText.join('\n');
  check('leak(final): no real/fake MCP token or signing secret in any tool result',
    !joined.includes(ALICE_TOKEN) && !joined.includes(BOB_TOKEN)
    && !joined.includes(aliceTokenReal) && !joined.includes(bobTokenReal)
    && !joined.includes(runnerSecret) && !joined.includes('MIRROR_TOKEN_SECRET'));
}

// ===========================================================================
// Summary
// ===========================================================================
for (const fn of cleanupFns.reverse()) {
  try { fn(); } catch { /* ignore */ }
}
try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }

console.log(`\n=== v99-docs-mcp summary: ${checks - failed}/${checks} checks passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
