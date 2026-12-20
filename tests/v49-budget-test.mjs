// v49-budget verification: time-budget prompt + soft deadline + timeout
// last-text fallback + task-control 'failed' status.
// Run: node tests/v49-budget-test.mjs
// Uses a fake DSH binary and an ISOLATED temp gateway (OS-assigned free port,
// or V49_TEST_PORT override, temp MIRROR_DATA_DIR). Never touches the real 8790
// gateway or a real browser.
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
// v94 stability: port 8796 was fixed and could be occupied by a stale isolate
// gateway or a parallel test run. Use an OS-assigned port unless overridden.
const PORT = process.env.V49_TEST_PORT ? Number(process.env.V49_TEST_PORT) : await freePort();
if (!Number.isInteger(PORT) || PORT <= 0) throw new Error(`invalid V49_TEST_PORT: ${process.env.V49_TEST_PORT}`);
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
  'mirror-gateway/task-control/store.js',
]) {
  const r = spawnSync(process.execPath, ['--check', path.join(REPO, file)], { encoding: 'utf8' });
  check(`node --check ${path.basename(file)}`, r.status === 0, r.stderr.trim());
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v49-budget-'));
const storeDir = path.join(tmpDir, 'store');
fs.mkdirSync(storeDir, { recursive: true });
const fakeJs = path.join(tmpDir, 'fake-dsh.mjs');
const fakeWrapper = path.join(tmpDir, 'fake-dsh.sh');
fs.writeFileSync(fakeJs, `#!/usr/bin/env node
import fs from 'node:fs';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  try {
    if (process.env.FAKE_DSH_PROMPT_FILE) {
      fs.appendFileSync(process.env.FAKE_DSH_PROMPT_FILE, prompt + '\\n---END---\\n');
    }
  } catch {}
  const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  write({ type: 'session', sessionId: 'session-v49-budget-test' });
  write({ type: 'text', text: ${JSON.stringify(EARLIER_TEXT)} });
  write({ type: 'text', text: ${JSON.stringify(LAST_TEXT)} });
  if (process.env.FAKE_DSH_MODE === 'hang') {
    // Never emit a final event: the gateway hard timeout must kill us.
    setInterval(() => {}, 1000);
    return;
  }
  write({ type: 'final', reason: { kind: 'completed' }, text: ${JSON.stringify(LAST_TEXT)} });
  setTimeout(() => process.exit(0), 10);
});
`, 'utf8');
fs.writeFileSync(fakeWrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, 'utf8');
fs.chmodSync(fakeWrapper, 0o755);

process.env.MIRROR_DSH_BIN = fakeWrapper;
process.env.MIRROR_DATA_DIR = storeDir;

// 2) task-control store accepts 'failed' (new enum value).
{
  const { TaskControlStore, STATUSES } = await import(pathToFileURL(path.join(REPO, 'mirror-gateway/task-control/store.js')).href);
  check('store: STATUSES includes failed', STATUSES.has('failed'));
  const store = new TaskControlStore();
  const ctx = { tenantId: 'v49', userId: 'v49', conversationId: 'conv-store' };
  store.create(ctx, { taskId: 'v49-store-1', prompt: 'p' });
  const failed = store.update(ctx, 'v49-store-1', { status: 'failed', summary: 'partial answer' });
  check('store: update status failed accepted', failed.ok === true && failed.item?.status === 'failed', JSON.stringify(failed).slice(0, 200));
  const done = store.update(ctx, 'v49-store-1', { status: 'done' });
  check('store: terminal status is sticky (failed -> done rejected)',
    done.ok === false && done.error === 'INVALID_STATE' && done.item?.status === 'failed',
    JSON.stringify(done).slice(0, 200));
  store.create(ctx, { taskId: 'v49-store-2', prompt: 'p2' });
  const doneFresh = store.update(ctx, 'v49-store-2', { status: 'done' });
  check('store: update status done accepted for a running task',
    doneFresh.ok === true && doneFresh.item?.status === 'done');
  const invalid = store.update(ctx, 'v49-store-1', { status: 'bogus' });
  check('store: invalid status still rejected', invalid.ok === false && invalid.error === 'INVALID_STATUS');
}

// 3) Direct runner: soft deadline fires, stdin is closed (no DSH follow-up
// channel), and the hard timeout returns the LAST assistant text.
const { runAgentTask } = await import(pathToFileURL(path.join(REPO, 'mirror-gateway/agent-core/agent-runner.js')).href);
{
  const directPromptFile = path.join(tmpDir, 'prompt-direct.txt');
  const softCalls = [];
  const startedAt = Date.now();
  const result = await runAgentTask({
    prompt: 'v49 direct timeout test',
    userId: 'v49-budget-test',
    conversationId: 'conv-direct',
    timeout: 1400,
    softDeadlineMs: 500,
    env: { FAKE_DSH_MODE: 'hang', FAKE_DSH_PROMPT_FILE: directPromptFile },
    onSoftDeadline: (info) => softCalls.push(info),
  });
  const wallMs = Date.now() - startedAt;
  check('runner: timeout fails with TIMEOUT', result.ok === false && /TIMEOUT after 1400ms/.test(result.error || ''), `error=${result.error}`);
  check('runner: finalText is the LAST text, not the concatenation', result.finalText === LAST_TEXT, `finalText=${JSON.stringify(result.finalText)}`);
  check('runner: result flags timedOut', result.timedOut === true);
  check('runner: soft deadline fired once', softCalls.length === 1 && result.softDeadline?.fired === true, JSON.stringify({ softCalls, soft: result.softDeadline }));
  check('runner: soft deadline did NOT write to closed stdin (DSH one-shot)', result.softDeadline?.sent === false, `soft=${JSON.stringify(result.softDeadline)}`);
  check('runner: soft deadline fires before the hard timeout', result.softDeadline?.atMs >= 350 && result.softDeadline?.atMs < 1300, `soft=${JSON.stringify(result.softDeadline)} wall=${wallMs}`);
  check('runner: timeout waited for the hard deadline', wallMs >= 1300, `wall=${wallMs}ms`);
  const directPrompt = fs.readFileSync(directPromptFile, 'utf8');
  check('runner: captured stdin prompt', directPrompt.includes('v49 direct timeout test'));
}

// 4) Isolated gateway E2E: the prompt prefix carries the time budget, a fake
// DSH that hangs on timeout leaves task + task-control at failed (not done) and
// preserves the last agent text as finalText/summary.
const gatewayTmp = path.join(tmpDir, 'gateway');
fs.mkdirSync(gatewayTmp, { recursive: true });
const promptFile = path.join(gatewayTmp, 'prompt.txt');
const logFile = path.join(gatewayTmp, 'gateway.log');
const logFd = fs.openSync(logFile, 'w');
const TIMEOUT_MS = 1600;
const child = spawn(process.execPath, [path.join(REPO, 'mirror-gateway/server.js')], {
  cwd: path.join(REPO, 'mirror-gateway'),
  env: {
    ...process.env,
    MIRROR_PORT: String(PORT),
    MIRROR_HOST: '127.0.0.1',
    MIRROR_DATA_DIR: gatewayTmp,
    MIRROR_DSH_BIN: fakeWrapper,
    MIRROR_AUTO_GRADE: '0',
    MIRROR_TASK_TIMEOUT_MS: String(TIMEOUT_MS),
    FAKE_DSH_MODE: 'hang',
    FAKE_DSH_PROMPT_FILE: promptFile,
    WEB_ROOT: path.join(REPO, 'web'),
  },
  stdio: ['ignore', logFd, logFd],
});
let exitCode = null;
child.on('exit', (code) => { exitCode = code; });

async function api(method, urlPath, body, headers = {}) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-user-id': 'v49http', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json };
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

  const conv = 'conv-v49-budget';
  const createRes = await api('POST', '/api/mirror/tasks', {
    prompt: 'v49 budget timeout test',
    conversationId: conv,
    sandboxMode: 'auto',
  });
  check('http: POST /tasks returns 202', createRes.status === 202 && Boolean(createRes.json?.taskId), `status=${createRes.status} body=${JSON.stringify(createRes.json).slice(0, 200)}`);
  const taskId = createRes.json?.taskId;

  if (taskId) {
    const failedRec = await waitFor(async () => {
      const r = await api('GET', `/api/mirror/tasks?conversationId=${conv}`);
      const found = (r.json?.tasks || []).find((t) => t.taskId === taskId);
      return found && found.status === 'failed' ? found : null;
    }, 12000, 150);
    check('http: timed-out task reaches failed (not done)', Boolean(failedRec), `rec=${JSON.stringify(failedRec)?.slice(0, 300)}`);
    if (failedRec) {
      check('http: task finalText is the last agent text', failedRec.finalText === LAST_TEXT, `finalText=${JSON.stringify(failedRec.finalText)}`);
      check('http: task error is TIMEOUT', /TIMEOUT after/.test(String(failedRec.error || '')), `error=${failedRec.error}`);
    }
    const ctl = await waitFor(async () => {
      const r = await api('GET', `/api/mirror/task-control?conversationId=${conv}&taskId=${encodeURIComponent(taskId)}`);
      return r.json?.item || null;
    }, 4000, 100);
    check('http: task-control status is failed (not done)', ctl?.status === 'failed', `status=${ctl?.status} item=${JSON.stringify(ctl)?.slice(0, 300)}`);
    check('http: task-control summary keeps the partial answer', ctl?.summary === LAST_TEXT, `summary=${JSON.stringify(ctl?.summary)}`);

    const promptText = fs.readFileSync(promptFile, 'utf8');
    check('http: prompt carries [时间预算] section', promptText.includes('[时间预算]'));
    check('http: prompt states the 8-minute total budget', promptText.includes('任务总时限约 8 分钟'));
    check('http: prompt has the 6-minute stop instruction', promptText.includes('6 分钟内仍进不了目标页面/拿不到关键信息就停止尝试'));
    check('http: prompt says to output confirmed results (site/tickets)', promptText.includes('直接输出已确认结果（官网、场次/票价等）'));
    check('http: prompt asks to admit unconfirmed items honestly', promptText.includes('诚实说明未确认项与原因'));
    check('http: prompt mentions the 8.5-minute soft wrap-up', promptText.includes('8.5 分钟'));
    check('http: prompt still contains the user task', promptText.includes('v49 budget timeout test'));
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
console.log(`\n== v49-budget test: ${results.length - failed.length}/${results.length} passed ==`);
// Exit explicitly so a leaked handle (e.g. a stuck child pipe) can never hang
// the suite until the runner timeout after all assertions/cleanup have run.
process.exit(failed.length ? 1 : 0);
