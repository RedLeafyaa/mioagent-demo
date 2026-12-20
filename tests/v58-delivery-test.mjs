// v58-delivery-test: runtime-enforced delivery-only tail (ROADMAP #2).
// Covers: runner publishes the delivery state + budget env; MCP browser
// refuses browser_* with TIME_UP once finalizing/soft deadline passes; a final
// answer delivered after the soft deadline is ok+budgetHit+partial; a hard
// timeout with no final answer is failed with the last text + timeout diagnosis.
// Run: node tests/v58-delivery-test.mjs
// Uses a fake DSH binary, a direct stdio MCP client and an ISOLATED temp
// gateway (OS-assigned free port, or V58_TEST_PORT override, temp
// MIRROR_DATA_DIR). Never touches the real 8790 gateway or a real browser.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, '..');
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}
// v94 stability: port 8797 was fixed and could be occupied by a stale isolate
// gateway or a parallel test run. Use an OS-assigned port unless overridden.
const PORT = process.env.V58_TEST_PORT ? Number(process.env.V58_TEST_PORT) : await freePort();
if (!Number.isInteger(PORT) || PORT <= 0) throw new Error(`invalid V58_TEST_PORT: ${process.env.V58_TEST_PORT}`);
if (PORT === 8790) throw new Error('refusing to use the live gateway port 8790');
const BASE = `http://127.0.0.1:${PORT}`;

const EARLIER_TEXT = '我先打开官网看看。';
const LAST_TEXT = '已确认结论：英皇戏院官网显示《復仇者聯盟5：末日降臨》预售，澳门 2D 票价 MOP 60；今晚具体场次未能确认。';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond), detail });
  if (!cond) console.error(`FAIL ${name}${detail ? ` :: ${detail}` : ''}`);
  else console.log(`PASS ${name}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  return last;
}
function findFakeProcs(marker) {
  const out = [];
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch { return out; }
  for (const pid of pids) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (!cmd.includes(marker)) continue;
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = /^State:\s*(.+)$/m.exec(status);
      out.push({ pid, cmd, state: m ? m[1].trim() : '' });
    } catch { /* process gone */ }
  }
  return out;
}

// 1) syntax checks on the three edited files.
for (const file of [
  'mirror-gateway/server.js',
  'mirror-gateway/agent-core/agent-runner.js',
  'dsh-standalone/mcp-browser/server.js',
]) {
  const r = spawnSync(process.execPath, ['--check', path.join(REPO, file)], { encoding: 'utf8' });
  check(`node --check ${path.basename(file)}`, r.status === 0, r.stderr.trim());
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v58-delivery-'));
const fakeJs = path.join(tmpDir, 'fake-dsh.mjs');
const fakeWrapper = path.join(tmpDir, 'fake-dsh.sh');
const fakeSource = `#!/usr/bin/env node
import fs from 'node:fs';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const write = (o) => { process.stdout.write(JSON.stringify(o) + '\\n'); };
  const stateFile = process.env.MUSE_DELIVERY_STATE_FILE || '';
  const envPath = process.env.FAKE_DSH_ENV_FILE || '';
  if (envPath) {
    try {
      fs.writeFileSync(envPath, JSON.stringify({
        stateFile,
        softAt: process.env.MUSE_SOFT_DEADLINE_AT || '',
        hardAt: process.env.MUSE_HARD_DEADLINE_AT || '',
        prompt,
        cwd: process.cwd(),
      }));
    } catch {}
  }
  const archive = process.env.FAKE_DSH_ARCHIVE || '';
  const readState = () => {
    if (!stateFile) return null;
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; }
  };
  const record = (tag, state) => {
    if (!archive) return;
    try { fs.appendFileSync(archive, JSON.stringify({ tag, at: Date.now(), state }) + '\\n'); } catch {}
  };
  record('start', readState());
  const mode = process.env.FAKE_DSH_MODE || (/HANG_NOOUT/.test(prompt) ? 'hang-no-text' : (/HANG/.test(prompt) ? 'hang' : 'deliver-after-soft'));
  write({ type: 'session', sessionId: 'session-v58-test' });
  if (mode !== 'hang-no-text') write({ type: 'text', text: ${JSON.stringify(EARLIER_TEXT)} });
  if (mode === 'hang-no-text') {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'hang') {
    write({ type: 'text', text: ${JSON.stringify(LAST_TEXT)} });
    let seen = false;
    setInterval(() => {
      const s = readState();
      const finalizing = Boolean(s && (s.finalizing === true || (s.paused !== true && typeof s.softDeadlineAt === 'number' && Date.now() >= s.softDeadlineAt)));
      if (!seen && finalizing) { seen = true; record('finalizing', s); }
    }, 25);
    setInterval(() => {}, 1000);
    return;
  }
  // deliver-after-soft: keep working until the runner flips finalizing, then
  // deliver the final answer within the remaining budget window.
  const started = Date.now();
  const timer = setInterval(() => {
    const s = readState();
    const finalizing = Boolean(s && (s.finalizing === true || (s.paused !== true && typeof s.softDeadlineAt === 'number' && Date.now() >= s.softDeadlineAt)));
    if (!finalizing && Date.now() - started < 8000) return;
    clearInterval(timer);
    record('finalizing', s);
    write({ type: 'text', text: ${JSON.stringify(LAST_TEXT)} });
    write({ type: 'final', reason: { kind: 'completed' }, text: ${JSON.stringify(LAST_TEXT)} });
    setTimeout(() => process.exit(0), 10);
  }, 20);
});
`;
fs.writeFileSync(fakeJs, fakeSource, 'utf8');
fs.writeFileSync(fakeWrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, 'utf8');
fs.chmodSync(fakeWrapper, 0o755);

// Point the runner at the fake DSH BEFORE importing it (DSH_BIN is captured at
// module load time). Never touches the real runtime.
process.env.MIRROR_DSH_BIN = fakeWrapper;
const { runAgentTask } = await import(pathToFileURL(path.join(REPO, 'mirror-gateway/agent-core/agent-runner.js')).href);

function readArchive(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}
// v94 stability: read the fake-DSH env snapshot after the runner returns.
// Normally it already exists; waiting briefly avoids a spurious ENOENT when a
// child is slow to flush under parallel load (historical v58 flake).
async function readJsonFile(file, label) {
  const text = await waitFor(() => {
    try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
  }, 2000, 25);
  if (!text) throw new Error(`missing ${label}: ${file}`);
  return JSON.parse(text);
}
const directTimeoutMs = 2400;
const directSoftMs = 750;
const directDeadlineGapMs = directTimeoutMs - directSoftMs;

// 2) Direct runner: hard timeout keeps the last text + budgetHit/partial.
{
  const envFile = path.join(tmpDir, 'runner-env-1.json');
  const archive = path.join(tmpDir, 'runner-state-1.log');
  const startedAt = Date.now();
  const result = await runAgentTask({
    prompt: 'v58 direct timeout test',
    userId: 'v58-delivery-test',
    conversationId: 'conv-runner-timeout',
    timeout: directTimeoutMs,
    softDeadlineMs: directSoftMs,
    env: { FAKE_DSH_MODE: 'hang', FAKE_DSH_ENV_FILE: envFile, FAKE_DSH_ARCHIVE: archive },
  });
  const wallMs = Date.now() - startedAt;
  check('runner(timeout): ok=false + TIMEOUT', result.ok === false && new RegExp(`TIMEOUT after ${directTimeoutMs}ms`).test(result.error || ''), `error=${result.error}`);
  check('runner(timeout): finalText is the last assistant text', result.finalText === LAST_TEXT, `finalText=${JSON.stringify(result.finalText)}`);
  check('runner(timeout): budgetHit=time + partial=true + deliveryOnly entered', result.budgetHit === 'time' && result.partial === true && result.deliveryOnly?.entered === true, JSON.stringify(result.deliveryOnly));
  check('runner(timeout): soft deadline fired before hard kill', result.softDeadline?.fired === true && result.softDeadline?.sent === false && result.softDeadline.atMs < directTimeoutMs - 100, JSON.stringify(result.softDeadline));
  check('runner(timeout): waited for the hard deadline', wallMs >= directTimeoutMs - 100, `wall=${wallMs}ms`);
  const envInfo = await readJsonFile(envFile, 'runner env snapshot');
  check('runner: child env carries MUSE_DELIVERY_STATE_FILE', Boolean(envInfo.stateFile) && envInfo.stateFile.endsWith('.json'), envInfo.stateFile);
  const softAt = Number(envInfo.softAt);
  const hardAt = Number(envInfo.hardAt);
  check('runner: child env carries absolute soft/hard deadlines', softAt > 0 && hardAt > softAt && Math.abs((hardAt - softAt) - directDeadlineGapMs) <= 20, `softAt=${envInfo.softAt} hardAt=${envInfo.hardAt}`);
  const archiveRows = readArchive(archive);
  check('runner: state file existed at spawn (finalizing=false)', archiveRows[0]?.tag === 'start' && archiveRows[0]?.state?.finalizing === false, JSON.stringify(archiveRows[0]));
  check('runner: state file reached delivery-only at the soft deadline', archiveRows.some((row) => row.tag === 'finalizing' && (row.state?.finalizing === true || (row.state?.paused !== true && row.at >= Number(row.state?.softDeadlineAt)))), JSON.stringify(archiveRows.slice(-1)));
  check('runner: delivery state file cleaned up after the run', !fs.existsSync(envInfo.stateFile), envInfo.stateFile);
}

// 3) Direct runner: a final answer delivered after the soft deadline is still
// a completed run, but marked budgetHit/partial.
{
  const envFile = path.join(tmpDir, 'runner-env-2.json');
  const archive = path.join(tmpDir, 'runner-state-2.log');
  const result = await runAgentTask({
    prompt: 'v58 direct deliver-after-soft test',
    userId: 'v58-delivery-test',
    conversationId: 'conv-runner-deliver',
    timeout: 4000,
    softDeadlineMs: 500,
    env: { FAKE_DSH_MODE: 'deliver-after-soft', FAKE_DSH_ENV_FILE: envFile, FAKE_DSH_ARCHIVE: archive },
  });
  check('runner(deliver): ok=true after soft deadline', result.ok === true, `ok=${result.ok} error=${result.error}`);
  check('runner(deliver): final answer returned', result.finalText === LAST_TEXT, `finalText=${JSON.stringify(result.finalText)}`);
  check('runner(deliver): marked budgetHit=time + partial=true', result.budgetHit === 'time' && result.partial === true && result.softDeadline?.fired === true, JSON.stringify({ budgetHit: result.budgetHit, partial: result.partial, soft: result.softDeadline }));
  check('runner(deliver): deliveryOnly entered + finalizing', result.deliveryOnly?.entered === true && result.deliveryOnly?.finalizing === true, JSON.stringify(result.deliveryOnly));
  const archiveRows = readArchive(archive);
  check('runner(deliver): fake DSH observed delivery-only before emitting final', archiveRows.some((row) => row.tag === 'finalizing' && (row.state?.finalizing === true || (row.state?.paused !== true && row.at >= Number(row.state?.softDeadlineAt)))), JSON.stringify(archiveRows.slice(-1)));
}

// 4) Direct runner: timeout with no assistant text at all -> partial=false.
{
  const result = await runAgentTask({
    prompt: 'v58 direct no-text timeout test',
    userId: 'v58-delivery-test',
    conversationId: 'conv-runner-noout',
    timeout: 1500,
    softDeadlineMs: 400,
    env: { FAKE_DSH_MODE: 'hang-no-text' },
  });
  check('runner(no text): ok=false + budgetHit=time', result.ok === false && result.budgetHit === 'time' && /TIMEOUT after 1500ms/.test(result.error || ''), `error=${result.error}`);
  check('runner(no text): finalText empty + partial=false', result.finalText === '' && result.partial === false, `finalText=${JSON.stringify(result.finalText)} partial=${result.partial}`);
}

// ---------------------------------------------------------------------------
// MCP browser stdio client helpers
// ---------------------------------------------------------------------------
function startMcp(env = {}) {
  const child = spawn(process.execPath, [path.join(REPO, 'dsh-standalone/mcp-browser/server.js')], {
    env: {
      ...process.env,
      MUSE_USER_ID: 'v58',
      MUSE_TENANT_ID: 'v58',
      MUSE_CONVERSATION_ID: 'conv-mcp',
      MUSE_DELIVERY_STATE_FILE: '',
      MUSE_SOFT_DEADLINE_AT: '',
      MUSE_HARD_DEADLINE_AT: '',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let nextId = 1;
  const waiters = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message && message.id !== undefined && waiters.has(message.id)) {
        const waiter = waiters.get(message.id);
        waiters.delete(message.id);
        waiter(message);
      }
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`MCP timeout: ${method}`)); }, 12000);
    waiters.set(id, (message) => { clearTimeout(timer); resolve(message); });
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    } catch (error) {
      clearTimeout(timer);
      waiters.delete(id);
      reject(error);
    }
  });
  const tool = (name, args = {}) => call('tools/call', { name, arguments: args });
  const close = () => new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } finish(); }, 2000);
    child.once('exit', finish);
    try { child.stdin.end(); } catch { finish(); }
  });
  return { child, call, tool, close };
}
const toolText = (message) => message?.result?.content?.[0]?.text || '';
const isToolError = (message) => message?.result?.isError === true;
const isTimeUp = (message) => {
  if (!isToolError(message)) return false;
  const text = toolText(message);
  try {
    const parsed = JSON.parse(text);
    return parsed.ok === false && parsed.code === 'TIME_UP' && typeof parsed.message === 'string' && parsed.message.includes('最终答复');
  } catch { return false; }
};

// 5) mcp-browser: browser_* allowed before deadline, refused with TIME_UP after.
{
  const stateFile = path.join(tmpDir, 'mcp-delivery-state.json');
  const writeState = (state) => fs.writeFileSync(stateFile, JSON.stringify({ version: 1, ...state }), 'utf8');
  const mcp = startMcp({
    MUSE_DELIVERY_STATE_FILE: stateFile,
    MUSE_SOFT_DEADLINE_AT: String(Date.now() + 60_000),
    MUSE_HARD_DEADLINE_AT: String(Date.now() + 120_000),
  });
  try {
    await mcp.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v58-test', version: '1' } });
    mcp.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    writeState({ finalizing: false, paused: false, softDeadlineAt: Date.now() + 60_000, hardDeadlineAt: Date.now() + 120_000 });
    let r = await mcp.tool('browser_navigate', {});
    check('mcp: browser tool allowed before deadline (normal validation error)', isToolError(r) && /url 必须是/.test(toolText(r)) && !toolText(r).includes('TIME_UP'), toolText(r));

    writeState({ finalizing: true, paused: false, softDeadlineAt: Date.now() + 60_000, hardDeadlineAt: Date.now() + 120_000 });
    r = await mcp.tool('browser_session_open', {});
    check('mcp: finalizing rejects browser_session_open with TIME_UP', isTimeUp(r), toolText(r));
    r = await mcp.tool('browser_navigate', { url: 'https://example.com' });
    check('mcp: finalizing rejects browser_navigate with TIME_UP', isTimeUp(r), toolText(r));

    writeState({ finalizing: false, paused: false, softDeadlineAt: Date.now() + 250, hardDeadlineAt: Date.now() + 5000 });
    r = await mcp.tool('browser_navigate', {});
    check('mcp: soft deadline not yet reached -> not TIME_UP', isToolError(r) && !toolText(r).includes('TIME_UP'), toolText(r));
    await sleep(380);
    r = await mcp.tool('browser_navigate', {});
    check('mcp: soft deadline elapsed -> TIME_UP without explicit finalizing', isTimeUp(r), toolText(r));

    writeState({ finalizing: false, paused: true, softDeadlineAt: Date.now() - 1000, hardDeadlineAt: Date.now() - 1000 });
    r = await mcp.tool('browser_navigate', {});
    check('mcp: paused run suspends the deadline (no TIME_UP)', isToolError(r) && !toolText(r).includes('TIME_UP'), toolText(r));
  } finally {
    await mcp.close();
  }
}

// 6) mcp-browser: absolute env deadline fallback when no state file is present.
{
  const mcp = startMcp({
    MUSE_SOFT_DEADLINE_AT: String(Date.now() - 1000),
    MUSE_HARD_DEADLINE_AT: String(Date.now() - 500),
  });
  try {
    await mcp.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v58-test', version: '1' } });
    const r = await mcp.tool('browser_navigate', {});
    check('mcp: env deadline fallback rejects browser_* with TIME_UP', isTimeUp(r), toolText(r));
  } finally {
    await mcp.close();
  }
}

// ---------------------------------------------------------------------------
// 7) Isolated gateway E2E
// ---------------------------------------------------------------------------
const gatewayTmp = path.join(tmpDir, 'gateway');
fs.mkdirSync(gatewayTmp, { recursive: true });
const gwEnvFile = path.join(gatewayTmp, 'fake-dsh-env.json');
const gwArchive = path.join(gatewayTmp, 'fake-dsh-state.log');
const logFile = path.join(gatewayTmp, 'gateway.log');
const logFd = fs.openSync(logFile, 'w');
const GATEWAY_TIMEOUT_MS = 2600;
const child = spawn(process.execPath, [path.join(REPO, 'mirror-gateway/server.js')], {
  cwd: path.join(REPO, 'mirror-gateway'),
  env: {
    ...process.env,
    MIRROR_PORT: String(PORT),
    MIRROR_HOST: '127.0.0.1',
    MIRROR_DATA_DIR: gatewayTmp,
    MIRROR_DSH_BIN: fakeWrapper,
    MIRROR_TASK_TIMEOUT_MS: String(GATEWAY_TIMEOUT_MS),
    MIRROR_AUTO_GRADE: '0',
    FAKE_DSH_MODE: '',
    FAKE_DSH_ENV_FILE: gwEnvFile,
    FAKE_DSH_ARCHIVE: gwArchive,
    WEB_ROOT: path.join(REPO, 'web'),
  },
  stdio: ['ignore', logFd, logFd],
});
let exitCode = null;
child.on('exit', (code) => { exitCode = code; });

async function api(method, urlPath, body, headers = {}) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-user-id': 'v58http', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json };
}

async function runGatewayTask(prompt, conversationId) {
  try { fs.rmSync(gwEnvFile, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(gwArchive, { force: true }); } catch { /* ignore */ }
  const createRes = await api('POST', '/api/mirror/tasks', {
    prompt,
    conversationId,
    sandboxMode: 'auto',
  });
  if (createRes.status !== 202 || !createRes.json?.taskId) {
    return { createRes, taskId: null, task: null };
  }
  const taskId = createRes.json.taskId;
  const task = await waitFor(async () => {
    const r = await api('GET', `/api/mirror/tasks?conversationId=${conversationId}`);
    const found = (r.json?.tasks || []).find((t) => t.taskId === taskId);
    return found && ['done', 'failed', 'cancelled', 'error'].includes(found.status) ? found : null;
  }, 20000, 100);
  return { createRes, taskId, task };
}

try {
  const up = await waitFor(async () => {
    try {
      const res = await fetch(`${BASE}/api/cases`);
      return res.status === 200;
    } catch { return false; }
  }, 20000, 150);
  check(`http: isolated gateway (${PORT}) booted`, Boolean(up));
  if (!up) throw new Error('gateway did not boot');

  // 7a) Soft deadline crossed, final answer delivered in the remaining window.
  {
    const conv = 'conv-v58-done';
    const { createRes, taskId, task } = await runGatewayTask('v58 gateway partial done', conv);
    check('http(done): POST /tasks returns 202', createRes.status === 202 && Boolean(taskId), `status=${createRes.status}`);
    // The task can be observed terminal just before its derived budget
    // metadata is visible (historical race in /tmp/v81-runall3.log). Poll
    // briefly for the complete terminal record; the same assertions below
    // still require every field to be present.
    const settledTask = task?.status === 'done' ? await waitFor(async () => {
      const r = await api('GET', `/api/mirror/tasks?conversationId=${conv}`);
      const found = (r.json?.tasks || []).find((t) => t.taskId === taskId);
      return found && found.status === 'done'
        && found.budgetHit === 'time' && found.partial === true
        && found.deliveryOnly?.entered === true
        && found.finalText === LAST_TEXT ? found : null;
    }, 4000, 100) : null;
    const doneTask = settledTask || task;
    check('http(done): task finishes done', doneTask?.status === 'done', `status=${doneTask?.status} error=${doneTask?.error}`);
    check('http(done): task marked budgetHit=time + partial=true', doneTask?.budgetHit === 'time' && doneTask?.partial === true, JSON.stringify({ budgetHit: doneTask?.budgetHit, partial: doneTask?.partial }));
    check('http(done): task keeps the delivered final text', doneTask?.finalText === LAST_TEXT, `finalText=${JSON.stringify(doneTask?.finalText)}`);
    check('http(done): task exposes deliveryOnly.entered', doneTask?.deliveryOnly?.entered === true, JSON.stringify(doneTask?.deliveryOnly));

    const envInfo = JSON.parse(fs.readFileSync(gwEnvFile, 'utf8'));
    const softAt = Number(envInfo.softAt);
    const hardAt = Number(envInfo.hardAt);
    check('http(done): prompt carries the [时间预算] + TIME_UP runtime note', envInfo.prompt.includes('[时间预算]') && envInfo.prompt.includes('TIME_UP'), envInfo.prompt.slice(0, 200));
    check('http(done): gateway passed explicit soft/hard budget env', softAt > 0 && hardAt > softAt && Math.abs((hardAt - softAt) - Math.round(GATEWAY_TIMEOUT_MS * 0.15)) <= 20, `softAt=${envInfo.softAt} hardAt=${envInfo.hardAt}`);
    check('http(done): MCP delivery state file was provided', Boolean(envInfo.stateFile) && !fs.existsSync(envInfo.stateFile), envInfo.stateFile);
    const archiveRows = readArchive(gwArchive);
    check('http(done): fake DSH saw delivery-only before final', archiveRows.some((row) => row.tag === 'finalizing' && (row.state?.finalizing === true || (row.state?.paused !== true && row.at >= Number(row.state?.softDeadlineAt)))), JSON.stringify(archiveRows.slice(-1)));

    // Receipts are saved right after the task record becomes terminal, so poll
    // for persistence instead of assuming the same tick (historical race).
    const receipt = await waitFor(async () => {
      const receipts = await api('GET', `/api/mirror/receipts?conversationId=${conv}`);
      return (receipts.json?.items || []).find((item) => item.taskId === taskId) || null;
    }, 5000, 100) || undefined;
    check('http(done): receipt saved with partial=true', Boolean(receipt) && receipt.status === 'done' && receipt.partial === true && receipt.finalText === LAST_TEXT, JSON.stringify(receipt)?.slice(0, 300));
    check('http(done): receipt records timeout-kind diagnosis', receipt?.diagnosis?.kind === 'timeout' && receipt?.diagnosis?.partial === true, JSON.stringify(receipt?.diagnosis));
  }

  // 7b) Hard timeout before any final answer: failed + last text preserved + diagnosis.
  {
    const conv = 'conv-v58-hang';
    const { taskId, task } = await runGatewayTask('v58 gateway HANG partial', conv);
    check('http(hang): task finishes failed (not done)', task?.status === 'failed', `status=${task?.status} error=${task?.error}`);
    check('http(hang): error is TIMEOUT', new RegExp(`TIMEOUT after ${GATEWAY_TIMEOUT_MS}ms`).test(String(task?.error || '')), `error=${task?.error}`);
    check('http(hang): last assistant text persisted as finalText', task?.finalText === LAST_TEXT, `finalText=${JSON.stringify(task?.finalText)}`);
    check('http(hang): task marked budgetHit=time + partial=true + timedOut', task?.budgetHit === 'time' && task?.partial === true && task?.timedOut === true, JSON.stringify({ budgetHit: task?.budgetHit, partial: task?.partial, timedOut: task?.timedOut }));

    const receipt = await waitFor(async () => {
      const receipts = await api('GET', `/api/mirror/receipts?conversationId=${conv}`);
      return (receipts.json?.items || []).find((item) => item.taskId === taskId) || null;
    }, 5000, 100) || undefined;
    check('http(hang): receipt is error + partial=true + last text', Boolean(receipt) && receipt.status === 'error' && receipt.partial === true && receipt.finalText === LAST_TEXT && /TIMEOUT/.test(receipt.error || ''), JSON.stringify(receipt)?.slice(0, 300));
    check('http(hang): receipt diagnosis is timeout + partial', receipt?.diagnosis?.kind === 'timeout' && receipt?.diagnosis?.partial === true, JSON.stringify(receipt?.diagnosis));

    const ctl = await waitFor(async () => {
      const r = await api('GET', `/api/mirror/task-control?conversationId=${conv}&taskId=${encodeURIComponent(taskId)}`);
      return r.json?.item || null;
    }, 4000, 100);
    check('http(hang): task-control status failed + summary keeps last text', ctl?.status === 'failed' && ctl?.summary === LAST_TEXT, JSON.stringify(ctl)?.slice(0, 300));
  }

  // 7c) Hard timeout with no assistant text: success=false, empty partial, diagnosis still present.
  {
    const conv = 'conv-v58-noout';
    const { taskId, task } = await runGatewayTask('v58 gateway HANG_NOOUT', conv);
    check('http(noout): task failed with TIMEOUT', task?.status === 'failed' && new RegExp(`TIMEOUT after ${GATEWAY_TIMEOUT_MS}ms`).test(String(task?.error || '')), `status=${task?.status} error=${task?.error}`);
    check('http(noout): no text -> finalText empty + partial=false + budgetHit=time', task?.finalText === '' && task?.partial === false && task?.budgetHit === 'time', JSON.stringify({ finalText: task?.finalText, partial: task?.partial, budgetHit: task?.budgetHit }));

    const receipt = await waitFor(async () => {
      const receipts = await api('GET', `/api/mirror/receipts?conversationId=${conv}`);
      return (receipts.json?.items || []).find((item) => item.taskId === taskId) || null;
    }, 5000, 100) || undefined;
    check('http(noout): receipt is error + partial=false + timeout diagnosis', receipt?.status === 'error' && receipt?.partial === false && receipt?.diagnosis?.kind === 'timeout' && receipt?.diagnosis?.partial === false, JSON.stringify({ status: receipt?.status, partial: receipt?.partial, diagnosis: receipt?.diagnosis })?.slice(0, 300));
  }
} catch (error) {
  check('http: test harness completed', false, error?.message || String(error));
} finally {
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  const exited = await waitFor(() => exitCode !== null, 5000, 100);
  if (!exited) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  await sleep(300);
  const leftovers = findFakeProcs(fakeJs);
  check('http: temp gateway exited', exited === true, `exitCode=${exitCode}`);
  check('http: no orphan fake DSH child after shutdown', leftovers.length === 0, JSON.stringify(leftovers));
  try { fs.closeSync(logFd); } catch { /* ignore */ }
  if (results.some((r) => !r.ok)) {
    try {
      const log = fs.readFileSync(logFile, 'utf8');
      console.error('\n--- temp gateway log tail ---\n' + log.split('\n').slice(-30).join('\n'));
    } catch { /* ignore */ }
  }
}

try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best effort */ }
const failed = results.filter((r) => !r.ok);
console.log(`\n== v58-delivery test: ${results.length - failed.length}/${results.length} passed ==`);
// Exit explicitly so a leaked handle (e.g. a stuck child pipe) can never hang
// the suite until the runner timeout after all assertions/cleanup have run.
process.exit(failed.length ? 1 : 0);
