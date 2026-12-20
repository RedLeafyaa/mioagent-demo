#!/usr/bin/env node
// v87-auth-test.mjs — H2-A (account login gate + register protection + login
// rate limit + admin password CLI + artifact/proof token plumbing).
//
// Runs against isolated temporary gateways only (dynamic port, temp data dir,
// temp workspace/DSH_HOME/MCP socket, fake browser manager). Never touches the
// live :8790 gateway. Also unit-tests the frontend api-client with a mock fetch
// and a minimal fake DOM (no browser needed).
//
// Run: node tests/v87-auth-test.mjs
// (the experiment entry .lead-chrome-test/v87-auth-test.mjs runs this same file)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SERVER = path.join(REPO, 'mirror-gateway', 'server.js');
const CLI = path.join(REPO, 'scripts', 'set-password.mjs');

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 20000, stepMs = 150) {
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v87-auth-'));
const fakeDir = path.join(tmpRoot, 'fake');
fs.mkdirSync(fakeDir, { recursive: true });
const fakeDsh = path.join(fakeDir, 'fake-dsh.mjs');
fs.writeFileSync(
  fakeDsh,
  "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'V87_FAKE' }) + '\\n'); });\n",
  'utf8',
);
const modelEnvFile = path.join(tmpRoot, 'model.env');
fs.writeFileSync(
  modelEnvFile,
  'DEEPSEEK_API_KEY=v87-auth-test-placeholder\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n',
  { mode: 0o600 },
);
const wrapperPath = path.join(tmpRoot, 'gateway-wrapper.mjs');
fs.writeFileSync(
  wrapperPath,
  `import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(process.argv[2]).href);
const fakeSession = {
  sessionId: 'sid-v87-fake',
  runtime: 'fake',
  viewport: { width: 1280, height: 800 },
  quality: 'normal',
  closing: false,
  lastActivityAt: Date.now(),
  sandboxKeep: true,
};
mod.manager.createSession = async () => fakeSession;
mod.manager.getSession = () => fakeSession;
mod.manager.touch = () => {};
mod.manager.listSessions = () => [fakeSession];
fs.writeFileSync(process.argv[3], 'ready');
`,
  'utf8',
);
const headlessSrc = path.join(REPO, 'dsh-standalone/.dsh-home/profiles/headless');
const patchSrc = path.join(REPO, 'dsh-standalone/.dsh-home/cordis.patch.yml');

async function startGateway(label, envOverrides = {}) {
  const root = path.join(tmpRoot, label);
  const dataDir = path.join(root, 'data');
  const dshHome = path.join(root, 'dsh-home');
  const workspacesRoot = path.join(root, 'ws');
  const sockDir = path.join(root, 'sock');
  const sockPath = path.join(sockDir, 'mcp-gateway.sock');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dshHome, 'profiles'), { recursive: true });
  fs.mkdirSync(workspacesRoot, { recursive: true });
  fs.mkdirSync(sockDir, { recursive: true });
  if (fs.existsSync(headlessSrc)) {
    fs.cpSync(headlessSrc, path.join(dshHome, 'profiles/headless'), { recursive: true });
  }
  if (fs.existsSync(patchSrc)) fs.copyFileSync(patchSrc, path.join(dshHome, 'cordis.patch.yml'));
  fs.writeFileSync(path.join(dshHome, '.anonymous-user-id'), `v87-auth-${label}\n`);

  const port = await freePort();
  if (port === 8790) throw new Error('refusing to use live gateway port 8790');
  const base = `http://127.0.0.1:${port}`;
  const logPath = path.join(root, 'gateway.log');
  const logFd = fs.openSync(logPath, 'w');
  const gw = spawn(process.execPath, [wrapperPath, SERVER, path.join(root, 'fake-manager.ready')], {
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
      MIRROR_TOKEN_SECRET: crypto.randomBytes(24).toString('hex'),
      MIRROR_MODEL_ENV: modelEnvFile,
      MIRROR_REQUIRE_LOGIN: '0',
      MIRROR_ALLOW_OPEN_REGISTER: '1',
      MIRROR_ADMIN_TOKEN: '',
      ...envOverrides,
    },
    stdio: ['ignore', logFd, logFd],
  });
  let exited = false;
  gw.on('exit', () => { exited = true; });
  const up = await waitFor(async () => {
    if (exited) return false;
    try {
      const r = await fetch(`${base}/api/mirror/health`);
      return r.status === 200;
    } catch {
      return false;
    }
  }, 20000, 150);
  if (!up) {
    try { gw.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').split('\n').slice(-20).join('\n'); } catch { /* ignore */ }
    throw new Error(`gateway ${label} did not boot (port=${port}):\n${tail}`);
  }
  return {
    label,
    port,
    base,
    dataDir,
    logPath,
    async stop() {
      try { gw.kill('SIGTERM'); } catch { /* ignore */ }
      await sleep(350);
      try { gw.kill('SIGKILL'); } catch { /* ignore */ }
      try { fs.closeSync(logFd); } catch { /* ignore */ }
    },
  };
}

async function withGateway(label, env, fn) {
  const gw = await startGateway(label, env);
  try {
    await fn(gw);
  } finally {
    await gw.stop();
  }
}

async function call(gw, method, pathname, {
  user,
  tenant = 'default',
  token,
  bearer,
  adminToken,
  body,
  headers = {},
} = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (user) h['X-User-Id'] = user;
  h['X-Tenant-Id'] = tenant;
  if (token) h['X-Session-Token'] = token;
  if (bearer) h.Authorization = `Bearer ${bearer}`;
  if (adminToken) h['X-Admin-Token'] = adminToken;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(gw.base + pathname, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* raw */ }
  return { status: res.status, json, text, headers: res.headers };
}

function runCli(dataDir, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO,
    env: { ...process.env, MIRROR_DATA_DIR: dataDir },
    encoding: 'utf8',
    timeout: 30000,
  });
}

async function testDefaultMode() {
  await withGateway('default', {
    MIRROR_REQUIRE_LOGIN: '0',
    MIRROR_ALLOW_OPEN_REGISTER: '1',
    MIRROR_ADMIN_TOKEN: '',
  }, async (gw) => {
    const health = await call(gw, 'GET', '/api/mirror/health');
    check('default: health stays anonymous 200', health.status === 200, `status=${health.status}`);

    const aOpen = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A' });
    check('default: account A without password is open (200)', aOpen.status === 200, `status=${aOpen.status}`);

    const regA = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', body: { userId: 'A', password: 'secretA1' },
    });
    check('default: open register sets A password -> 200 + token',
      regA.status === 200 && typeof regA.json?.token === 'string' && regA.json.token.length > 0,
      `status=${regA.status}`);
    const tokenA1 = regA.json?.token || '';

    const aNoTok = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A' });
    check('default: A after password without token -> 401 LOGIN_REQUIRED',
      aNoTok.status === 401 && aNoTok.json?.error === 'LOGIN_REQUIRED',
      `status=${aNoTok.status} error=${aNoTok.json?.error} hint=${aNoTok.json?.hint}`);

    const aTok = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A', token: tokenA1 });
    check('default: A with X-Session-Token -> 200', aTok.status === 200, `status=${aTok.status}`);

    const aBearer = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A', bearer: tokenA1 });
    check('default: A with Authorization: Bearer -> 200 (v87)',
      aBearer.status === 200, `status=${aBearer.status} error=${aBearer.json?.error}`);

    const bOpen = await call(gw, 'GET', '/api/mirror/tasks', { user: 'B' });
    check('default: B without password stays open (200)', bOpen.status === 200, `status=${bOpen.status}`);

    const overwrite = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', body: { userId: 'A', password: 'secretA2' },
    });
    check('default: open register overwrite stays compatible (200, demo)',
      overwrite.status === 200 && typeof overwrite.json?.token === 'string',
      `status=${overwrite.status}`);
    const tokenA2 = overwrite.json?.token || '';

    // Login rate limit (5 failures / 5 min per tenant+user, success clears).
    const regC = await call(gw, 'POST', '/api/auth/register', {
      user: 'C', body: { userId: 'C', password: 'secretC1' },
    });
    check('default: open register C -> 200', regC.status === 200, `status=${regC.status}`);
    const badLogin = (user, password) => call(gw, 'POST', '/api/auth/login', {
      user, body: { userId: user, password },
    });

    const firstFour = [];
    for (let i = 0; i < 4; i += 1) firstFour.push((await badLogin('C', 'wrong-pass')).status);
    check('rate limit: first 4 failures are 401', firstFour.every((s) => s === 401),
      `statuses=${firstFour.join(',')}`);
    const okLogin = await badLogin('C', 'secretC1');
    check('rate limit: correct login succeeds (200)', okLogin.status === 200, `status=${okLogin.status}`);

    const afterReset = [];
    for (let i = 0; i < 4; i += 1) afterReset.push((await badLogin('C', 'wrong-pass')).status);
    check('rate limit: success cleared the counter (next 4 failures 401)',
      afterReset.every((s) => s === 401), `statuses=${afterReset.join(',')}`);
    const fifth = await badLogin('C', 'wrong-pass');
    const retryAfter = fifth.headers.get('retry-after');
    check('rate limit: 5th failure -> 429 TOO_MANY_ATTEMPTS + Retry-After',
      fifth.status === 429 && fifth.json?.error === 'TOO_MANY_ATTEMPTS'
        && Boolean(retryAfter) && Number(retryAfter) >= 1,
      `status=${fifth.status} error=${fifth.json?.error} retry-after=${retryAfter}`);
    const lockedCorrect = await badLogin('C', 'secretC1');
    check('rate limit: correct password while locked -> 429',
      lockedCorrect.status === 429 && lockedCorrect.json?.error === 'TOO_MANY_ATTEMPTS',
      `status=${lockedCorrect.status}`);

    const regD = await call(gw, 'POST', '/api/auth/register', {
      user: 'D', body: { userId: 'D', password: 'secretD1' },
    });
    const loginD = await badLogin('D', 'secretD1');
    check('rate limit: another account is unaffected (D login 200)',
      regD.status === 200 && loginD.status === 200,
      `register=${regD.status} login=${loginD.status}`);

    // /api/auth/me and logout accept Bearer too.
    const meBearer = await call(gw, 'GET', '/api/auth/me', { bearer: tokenA2 });
    check('default: /api/auth/me with Bearer token -> 200',
      meBearer.status === 200 && meBearer.json?.userId === 'A',
      `status=${meBearer.status} userId=${meBearer.json?.userId}`);
    const logout = await call(gw, 'POST', '/api/auth/logout', { bearer: tokenA2, body: {} });
    const meAfterLogout = await call(gw, 'GET', '/api/auth/me', { bearer: tokenA2 });
    check('default: logout with Bearer revokes the session',
      logout.status === 200 && meAfterLogout.status === 401,
      `logout=${logout.status} meAfter=${meAfterLogout.status}`);
  });
}

async function testRequireLoginNoAdmin() {
  await withGateway('require-no-admin', {
    MIRROR_REQUIRE_LOGIN: '1',
    MIRROR_ALLOW_OPEN_REGISTER: '1',
    MIRROR_ADMIN_TOKEN: '',
  }, async (gw) => {
    const health = await call(gw, 'GET', '/api/mirror/health');
    check('require-login: health stays anonymous 200', health.status === 200, `status=${health.status}`);

    const aNoPw = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A' });
    check('require-login: no-password A -> 401 LOGIN_REQUIRED + SET_PASSWORD_REQUIRED',
      aNoPw.status === 401 && aNoPw.json?.error === 'LOGIN_REQUIRED'
        && aNoPw.json?.hint === 'SET_PASSWORD_REQUIRED' && aNoPw.json?.setupRequired === true,
      `status=${aNoPw.status} hint=${aNoPw.json?.hint} setupRequired=${aNoPw.json?.setupRequired}`);

    const anonRegister = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', body: { userId: 'A', password: 'anon-pw' },
    });
    check('require-login: anonymous register for no-password A -> 403 ADMIN_REQUIRED',
      anonRegister.status === 403 && anonRegister.json?.error === 'ADMIN_REQUIRED',
      `status=${anonRegister.status} error=${anonRegister.json?.error}`);

    const cliA = runCli(gw.dataDir, ['--user', 'A', '--tenant', 'default', '--password', 'secretA1']);
    check('CLI set-password A --password -> exit 0', cliA.status === 0,
      `exit=${cliA.status} stderr=${String(cliA.stderr || '').trim().slice(0, 120)}`);

    const aStillNoTok = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A' });
    check('require-login: after CLI preset A without token -> 401 LOGIN_REQUIRED (no setup hint)',
      aStillNoTok.status === 401 && aStillNoTok.json?.error === 'LOGIN_REQUIRED'
        && aStillNoTok.json?.hint !== 'SET_PASSWORD_REQUIRED',
      `status=${aStillNoTok.status} hint=${aStillNoTok.json?.hint}`);

    const loginA = await call(gw, 'POST', '/api/auth/login', {
      user: 'A', body: { userId: 'A', password: 'secretA1' },
    });
    check('require-login: CLI-set password logs in -> 200 + token',
      loginA.status === 200 && typeof loginA.json?.token === 'string',
      `status=${loginA.status}`);
    const tokenA = loginA.json?.token || '';

    const aTok = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A', token: tokenA });
    const aBearer = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A', bearer: tokenA });
    check('require-login: A with X-Session-Token -> 200 and Bearer -> 200',
      aTok.status === 200 && aBearer.status === 200,
      `session=${aTok.status} bearer=${aBearer.status}`);

    const changeNoTok = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', body: { userId: 'A', password: 'changed-pw' },
    });
    check('require-login: changing existing password without login -> 401 LOGIN_REQUIRED',
      changeNoTok.status === 401 && changeNoTok.json?.error === 'LOGIN_REQUIRED',
      `status=${changeNoTok.status} error=${changeNoTok.json?.error}`);

    const changeWithTok = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', token: tokenA, body: { userId: 'A', password: 'changed-pw' },
    });
    check('require-login: changing existing password with own session -> 200 + new token',
      changeWithTok.status === 200 && typeof changeWithTok.json?.token === 'string',
      `status=${changeWithTok.status}`);
    const oldTokAfter = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A', token: tokenA });
    check('require-login: old session token revoked after password change -> 401',
      oldTokAfter.status === 401, `status=${oldTokAfter.status}`);

    const cliB = runCli(gw.dataDir, ['--user', 'B', '--generate']);
    const generated = /Generated password: (\S+)/.exec(cliB.stdout || '');
    check('CLI set-password B --generate -> exit 0 + prints generated password',
      cliB.status === 0 && Boolean(generated),
      `exit=${cliB.status} stdout=${String(cliB.stdout || '').split('\n')[0]}`);
    const loginB = await call(gw, 'POST', '/api/auth/login', {
      user: 'B', body: { userId: 'B', password: generated ? generated[1] : 'missing' },
    });
    check('require-login: generated password logs in B -> 200',
      loginB.status === 200 && typeof loginB.json?.token === 'string',
      `status=${loginB.status}`);
  });
}

async function testRequireLoginWithAdmin() {
  const adminToken = crypto.randomBytes(18).toString('hex');
  await withGateway('require-admin', {
    MIRROR_REQUIRE_LOGIN: '1',
    MIRROR_ALLOW_OPEN_REGISTER: '0',
    MIRROR_ADMIN_TOKEN: adminToken,
  }, async (gw) => {
    const noAdmin = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', body: { userId: 'A', password: 'secretA1' },
    });
    check('admin mode: register without admin token -> 403 ADMIN_REQUIRED',
      noAdmin.status === 403 && noAdmin.json?.error === 'ADMIN_REQUIRED',
      `status=${noAdmin.status} error=${noAdmin.json?.error}`);

    const wrongAdmin = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', adminToken: 'wrong-admin', body: { userId: 'A', password: 'secretA1' },
    });
    check('admin mode: wrong X-Admin-Token -> 403 ADMIN_REQUIRED',
      wrongAdmin.status === 403 && wrongAdmin.json?.error === 'ADMIN_REQUIRED',
      `status=${wrongAdmin.status}`);

    const regA = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', adminToken, body: { userId: 'A', password: 'secretA1' },
    });
    check('admin mode: X-Admin-Token sets A password -> 200 + token',
      regA.status === 200 && typeof regA.json?.token === 'string',
      `status=${regA.status}`);
    const tokenA = regA.json?.token || '';

    const regB = await call(gw, 'POST', '/api/auth/register', {
      user: 'B', bearer: adminToken, body: { userId: 'B', password: 'secretB1' },
    });
    check('admin mode: Authorization Bearer <admin token> sets B password -> 200 + token',
      regB.status === 200 && typeof regB.json?.token === 'string',
      `status=${regB.status}`);
    const tokenB = regB.json?.token || '';

    const aTok = await call(gw, 'GET', '/api/mirror/tasks', { user: 'A', token: tokenA });
    const bBearer = await call(gw, 'GET', '/api/mirror/tasks', { user: 'B', bearer: tokenB });
    check('admin mode: account tokens work via X-Session-Token / Bearer',
      aTok.status === 200 && bBearer.status === 200,
      `A=${aTok.status} B=${bBearer.status}`);

    const adminAsSession = await call(gw, 'GET', '/api/mirror/tasks', {
      user: 'A', bearer: adminToken,
    });
    check('admin mode: admin token is NOT accepted as an account session token -> 401',
      adminAsSession.status === 401 && adminAsSession.json?.error === 'LOGIN_REQUIRED',
      `status=${adminAsSession.status} error=${adminAsSession.json?.error}`);

    const sessionNoAdmin = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', token: tokenA, body: { userId: 'A', password: 'changed-pw' },
    });
    check('admin mode: session token without admin token -> 403 ADMIN_REQUIRED (admin configured)',
      sessionNoAdmin.status === 403 && sessionNoAdmin.json?.error === 'ADMIN_REQUIRED',
      `status=${sessionNoAdmin.status}`);

    const sessionWithAdmin = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', token: tokenA, adminToken, body: { userId: 'A', password: 'changed-pw' },
    });
    check('admin mode: session + admin token changes password -> 200',
      sessionWithAdmin.status === 200 && typeof sessionWithAdmin.json?.token === 'string',
      `status=${sessionWithAdmin.status}`);

    const health = await call(gw, 'GET', '/api/mirror/health');
    check('admin mode: health stays anonymous 200', health.status === 200, `status=${health.status}`);
  });
}

async function testOpenRegisterDisabled() {
  await withGateway('closed-register', {
    MIRROR_REQUIRE_LOGIN: '0',
    MIRROR_ALLOW_OPEN_REGISTER: '0',
    MIRROR_ADMIN_TOKEN: '',
  }, async (gw) => {
    const newA = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', body: { userId: 'A', password: 'secretA1' },
    });
    check('closed-register: new account without admin/CLI -> 403 ADMIN_REQUIRED',
      newA.status === 403 && newA.json?.error === 'ADMIN_REQUIRED',
      `status=${newA.status} error=${newA.json?.error}`);

    const cliA = runCli(gw.dataDir, ['--user', 'A', '--password', 'secretA1']);
    check('closed-register: CLI presets A -> exit 0', cliA.status === 0, `exit=${cliA.status}`);

    const changeNoTok = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', body: { userId: 'A', password: 'changed-pw' },
    });
    check('closed-register: existing password change without login -> 401 LOGIN_REQUIRED',
      changeNoTok.status === 401 && changeNoTok.json?.error === 'LOGIN_REQUIRED',
      `status=${changeNoTok.status}`);

    const loginA = await call(gw, 'POST', '/api/auth/login', {
      user: 'A', body: { userId: 'A', password: 'secretA1' },
    });
    const tokenA = loginA.json?.token || '';
    const changeWithTok = await call(gw, 'POST', '/api/auth/register', {
      user: 'A', token: tokenA, body: { userId: 'A', password: 'changed-pw' },
    });
    check('closed-register: existing password change with login -> 200',
      loginA.status === 200 && changeWithTok.status === 200,
      `login=${loginA.status} change=${changeWithTok.status}`);

    const bOpen = await call(gw, 'GET', '/api/mirror/tasks', { user: 'B' });
    check('closed-register: REQUIRE_LOGIN off keeps no-password B open (200)',
      bOpen.status === 200, `status=${bOpen.status}`);
  });
}

async function testArtifactAndProofClient() {
  const { createApiClient, ApiError } = await import('../web/js/net/api-client.js');
  const identity = {
    headers: () => ({
      'X-User-Id': 'A',
      'X-Tenant-Id': 'default',
      'X-Conversation-Id': 'conv-1',
      'X-Session-Token': 'tok-artifact',
    }),
  };

  // --- artifact download: fetch + X-Session-Token + blob + filename ---
  const requests = [];
  const mockFetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(new Blob(['hello artifact']), {
      status: 200,
      headers: {
        'Content-Type': 'text/plain',
        'Content-Disposition': "attachment; filename=\"fallback.txt\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.txt",
      },
    });
  };
  const origDocument = globalThis.document;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  let clicked = null;
  let removed = false;
  let capturedBlob = null;
  const anchor = {
    href: '',
    download: '',
    rel: '',
    style: {},
    click() { clicked = anchor; },
    remove() { removed = true; },
  };
  let appended = null;
  globalThis.document = {
    body: { appendChild(node) { appended = node; } },
    createElement(tag) { return tag === 'a' ? anchor : { tag }; },
  };
  URL.createObjectURL = (blob) => {
    capturedBlob = blob;
    return 'blob:mock-artifact';
  };
  URL.revokeObjectURL = () => {};
  try {
    const api = createApiClient({ fetchImpl: mockFetch, identity });
    const result = await api.downloadArtifact('reports/q1.txt');
    const req = requests[0] || { options: { headers: {} } };
    check('artifact: fetch URL + GET',
      requests.length === 1
        && req.url === '/api/mirror/artifacts/download?path=reports%2Fq1.txt'
        && req.options.method === 'GET',
      `url=${req.url}`);
    check('artifact: fetch carries X-Session-Token and no Authorization',
      req.options.headers['X-Session-Token'] === 'tok-artifact'
        && req.options.headers['X-User-Id'] === 'A'
        && !('Authorization' in req.options.headers),
      `headers=${Object.keys(req.options.headers).join(',')}`);
    check('artifact: browser download uses Content-Disposition filename',
      appended === anchor && clicked === anchor && removed === true
        && anchor.href === 'blob:mock-artifact' && anchor.download === '报告.txt'
        && result && result.url === '' && result.filename === '报告.txt',
      `download=${anchor.download} result=${JSON.stringify(result)}`);
    const blobText = capturedBlob ? await capturedBlob.text() : '';
    check('artifact: response blob content preserved', blobText === 'hello artifact',
      `bytes=${blobText.length}`);

    // 401 LOGIN_REQUIRED keeps code/payload/hint for app.js setup routing.
    const errApi = createApiClient({
      fetchImpl: async () => new Response(JSON.stringify({
        ok: false,
        error: 'LOGIN_REQUIRED',
        hint: 'SET_PASSWORD_REQUIRED',
        setupRequired: true,
        message: 'no password yet',
      }), { status: 401, headers: { 'Content-Type': 'application/json' } }),
      identity,
    });
    let err = null;
    try {
      await errApi.downloadArtifact('a.txt');
    } catch (error) {
      err = error;
    }
    check('artifact: 401 LOGIN_REQUIRED throws ApiError with code + setup hint',
      err instanceof ApiError && err.status === 401 && err.code === 'LOGIN_REQUIRED'
        && err.payload?.hint === 'SET_PASSWORD_REQUIRED' && err.payload?.setupRequired === true,
      `code=${err?.code} hint=${err?.payload?.hint}`);

    // proof helpers go through request() and therefore carry X-Session-Token.
    const proofRequests = [];
    const proofApi = createApiClient({
      fetchImpl: async (url, options) => {
        proofRequests.push({ url, options });
        return new Response(JSON.stringify({ ok: true, proof: { rootHash: 'r' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      identity,
    });
    await proofApi.getProof('receipt-1');
    await proofApi.verifyProof({ rootHash: 'r' });
    check('proof: api.getProof/verifyProof exist and send X-Session-Token',
      proofRequests.length === 2
        && proofRequests[0].url === '/api/mirror/receipts/receipt-1/proof'
        && proofRequests[1].url === '/api/mirror/proof/verify'
        && proofRequests[1].options.method === 'POST'
        && proofRequests.every((r) => r.options.headers['X-Session-Token'] === 'tok-artifact'),
      `urls=${proofRequests.map((r) => r.url).join(' ')}`);
  } finally {
    globalThis.document = origDocument;
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
}

try {
  await testDefaultMode();
  await testRequireLoginNoAdmin();
  await testRequireLoginWithAdmin();
  await testOpenRegisterDisabled();
  await testArtifactAndProofClient();
} catch (error) {
  check('test harness completed', false, String(error && error.stack || error));
} finally {
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n== v87-auth test: ${checks.length - failed.length}/${checks.length} passed ==`);
  console.log(`tmp root: ${tmpRoot}`);
  if (failed.length) {
    console.log('--- failed checks ---');
    for (const f of failed) console.log(`FAIL ${f.name} :: ${f.detail}`);
  }
  process.exitCode = failed.length ? 1 : 0;
}
