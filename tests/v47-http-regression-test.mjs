// v47 offline HTTP/WS regression test against an ISOLATED temp gateway.
// Uses a dynamic free temp port (never 8790), a temp MIRROR_DATA_DIR, and a
// fake DSH binary (no network / real LLM / real Chromium). Covers:
//   1) TaskControl pause/resume with real SIGSTOP/SIGCONT (child /proc state T)
//   2) Plan approve twice -> 409 INVALID_STATE (and no second execute task)
//   3) approval-scopes HTTP setSite / auto / matches-via-sandbox/request / remove
//   4) inbox.item broadcast over the conversation control WebSocket
//   5) artifacts list / download / delete via API
//   6) compaction store checkpoint injected as prompt prefix on the next task
// Run: node tests/v47-http-regression-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const WebSocket = require(path.join(REPO, 'dsh-standalone/.dsh-runtime/node_modules/ws'));

const results = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 12000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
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
function procState(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = /^State:\s*(.+)$/m.exec(text);
    return m ? m[1].trim() : '';
  } catch { return ''; }
}
// Match both fake-DSH forms: the `/bin/sh fake-dsh.sh` wrapper and the exec'd
// `node fake-dsh.mjs`. A pause can SIGSTOP the wrapper before it execs (so
// cmdline only has the .sh path); matching the temp dir covers both.
function findFakeProcs(marker) {
  const out = [];
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch { return out; }
  for (const pid of pids) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (!cmd.includes(marker)) continue;
      out.push({ pid, cmd, state: procState(pid) });
    } catch { /* process gone */ }
  }
  return out;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v47-http-'));
process.env.MIRROR_DATA_DIR = tmpDir;
const user = `v47http${process.pid}${Math.random().toString(36).slice(2, 6)}`;
const workspaceRoot = path.join(REPO, '.agent-workspaces');
const workspaceUserDir = path.join(workspaceRoot, 'default', user);
const captureDir = path.join(tmpDir, 'captures');
fs.mkdirSync(captureDir, { recursive: true });

// ---- fake DSH ---------------------------------------------------------------
const fakeJs = path.join(tmpDir, 'fake-dsh.mjs');
const fakeWrapper = path.join(tmpDir, 'fake-dsh.sh');
fs.writeFileSync(fakeJs, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
process.stdin.on('end', () => {
  const captureDir = process.env.V47_CAPTURE_DIR;
  if (captureDir) {
    try {
      fs.mkdirSync(captureDir, { recursive: true });
      fs.writeFileSync(path.join(captureDir, process.pid + '.txt'), input, 'utf8');
    } catch { /* best effort */ }
  }
  write({ type: 'session', sessionId: 'session-v47-regression' });
  write({ type: 'text', text: 'chunk-0' });
  const chunks = Number(process.env.V47_FAKE_CHUNKS || 8);
  const tick = Number(process.env.V47_FAKE_TICK_MS || 100);
  let i = 1;
  const timer = setInterval(() => {
    if (i < chunks) { write({ type: 'text', text: 'chunk-' + i }); i += 1; return; }
    clearInterval(timer);
    write({ type: 'final', reason: { kind: 'completed' }, text: 'FINAL_OK' });
    setTimeout(() => process.exit(0), 10);
  }, tick);
});
`, 'utf8');
fs.writeFileSync(fakeWrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, 'utf8');
fs.chmodSync(fakeWrapper, 0o755);

const port = await freePort();
if (port === 8790) throw new Error('refusing to use live gateway port 8790');
const BASE = `http://127.0.0.1:${port}`;

const logFile = path.join(tmpDir, 'gateway.log');
const logFd = fs.openSync(logFile, 'w');
const child = spawn(process.execPath, [path.join(REPO, 'mirror-gateway/server.js')], {
  cwd: path.join(REPO, 'mirror-gateway'),
  env: {
    ...process.env,
    MIRROR_PORT: String(port),
    MIRROR_HOST: '127.0.0.1',
    MIRROR_DATA_DIR: tmpDir,
    MIRROR_DSH_BIN: fakeWrapper,
    MIRROR_AUTO_GRADE: '0',
    WEB_ROOT: path.join(REPO, 'web'),
    V47_CAPTURE_DIR: captureDir,
  },
  stdio: ['ignore', logFd, logFd],
});
let exitCode = null;
child.on('exit', (code) => { exitCode = code; });

async function api(method, urlPath, body, headers = {}) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-user-id': user,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  const text = await res.text();
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 1000) }; }
  return { status: res.status, json };
}

let ws = null;
let fatal = null;
try {
  const up = await waitFor(async () => {
    try {
      const res = await fetch(`${BASE}/api/cases`);
      return res.status === 200;
    } catch { return false; }
  }, 20000, 150);
  check('http: isolated temp gateway booted', Boolean(up), `port=${port}`);
  if (!up) throw new Error(`gateway did not boot on port ${port}`);

  // ==========================================================================
  // 1) TaskControl pause/resume -> real SIGSTOP/SIGCONT
  // ==========================================================================
  {
    const conv = 'conv-v47-pause';
    const create = await api('POST', '/api/mirror/tasks', {
      prompt: 'PAUSE_MARKER please stream slowly', conversationId: conv, sandboxMode: 'auto',
    });
    check('pause: POST /tasks -> 202 taskId', create.status === 202 && Boolean(create.json?.taskId),
      `status=${create.status} body=${JSON.stringify(create.json).slice(0, 200)}`);
    const taskId = create.json?.taskId;
    if (taskId) {
      const pause = await api('POST', `/api/mirror/task-control/${encodeURIComponent(taskId)}/pause`, { conversationId: conv });
      check('pause: API pause -> 200 paused',
        pause.status === 200 && pause.json?.ok === true && pause.json?.item?.status === 'paused',
        `status=${pause.status} body=${JSON.stringify(pause.json).slice(0, 200)}`);

      const stopped = await waitFor(
        () => findFakeProcs(tmpDir).find((p) => /^T/.test(p.state)) || null,
        15000, 100,
      );
      const procs = findFakeProcs(tmpDir);
      check('pause: fake DSH child SIGSTOPped (/proc state T)', Boolean(stopped),
        JSON.stringify(procs.map((p) => ({ pid: p.pid, state: p.state.slice(0, 20) }))));

      await sleep(1200); // > full fake run (~800ms), so unpaused would be done
      const still = findFakeProcs(tmpDir);
      check('pause: child still stopped after 1.2s', still.some((p) => /^T/.test(p.state)),
        JSON.stringify(still.map((p) => ({ pid: p.pid, state: p.state.slice(0, 20) }))));
      const listDuring = await api('GET', `/api/mirror/tasks?conversationId=${conv}`);
      const recDuring = (listDuring.json?.tasks || []).find((t) => t.taskId === taskId);
      check('pause: task not done while paused',
        recDuring && ['running', 'queued'].includes(recDuring.status), `status=${recDuring?.status}`);
      const ctlDuring = await api('GET', `/api/mirror/task-control?conversationId=${conv}&taskId=${encodeURIComponent(taskId)}`);
      check('pause: task-control record stays paused', ctlDuring.json?.item?.status === 'paused',
        `status=${ctlDuring.json?.item?.status}`);

      const resume = await api('POST', `/api/mirror/task-control/${encodeURIComponent(taskId)}/resume`, { conversationId: conv });
      check('resume: API resume -> 200 running',
        resume.status === 200 && resume.json?.ok === true && resume.json?.item?.status === 'running',
        `status=${resume.status} body=${JSON.stringify(resume.json).slice(0, 200)}`);
      const resumedProc = await waitFor(() => {
        const procs = findFakeProcs(tmpDir);
        return procs.length === 0 || procs.some((p) => !/^T/.test(p.state));
      }, 8000, 50);
      check('resume: child left state T (SIGCONT)', Boolean(resumedProc));
      const done = await waitFor(async () => {
        const r = await api('GET', `/api/mirror/tasks?conversationId=${conv}`);
        const found = (r.json?.tasks || []).find((t) => t.taskId === taskId);
        return found && ['done', 'error', 'cancelled'].includes(found.status) ? found : null;
      }, 15000, 150);
      check('resume: task reaches done', done?.status === 'done',
        `status=${done?.status} error=${done?.error || ''}`);
      check('resume: finalText contains FINAL_OK', String(done?.finalText || '').includes('FINAL_OK'),
        `finalText=${JSON.stringify(String(done?.finalText || '').slice(0, 80))}`);
      const ctlDone = await api('GET', `/api/mirror/task-control?conversationId=${conv}&taskId=${encodeURIComponent(taskId)}`);
      check('resume: task-control record done', ctlDone.json?.item?.status === 'done',
        `status=${ctlDone.json?.item?.status}`);
    }
  }

  // ==========================================================================
  // 2) Plan approve second time -> 409 INVALID_STATE
  // ==========================================================================
  {
    const conv = 'conv-v47-plan';
    const draftTask = await api('POST', '/api/mirror/tasks', {
      prompt: 'give me a short draft plan', conversationId: conv, planMode: 'draft', sandboxMode: 'auto',
    });
    check('plan: draft task accepted (202)', draftTask.status === 202 && Boolean(draftTask.json?.taskId),
      `status=${draftTask.status} body=${JSON.stringify(draftTask.json).slice(0, 200)}`);
    const draftTaskId = draftTask.json?.taskId;
    if (draftTaskId) {
      const draft = await waitFor(async () => {
        const list = await api('GET', `/api/mirror/plans?conversationId=${conv}`);
        return (list.json?.items || []).find((p) => p.taskId === draftTaskId && p.status === 'draft') || null;
      }, 15000, 150);
      check('plan: draft plan created by planMode task', Boolean(draft),
        draft ? `id=${draft.id} status=${draft.status}` : 'no draft plan');
      if (draft) {
        const a1 = await api('POST', `/api/mirror/plans/${encodeURIComponent(draft.id)}/approve`, { conversationId: conv });
        check('plan: first approve -> 200 + execution taskId',
          a1.status === 200 && Boolean(a1.json?.taskId),
          `status=${a1.status} body=${JSON.stringify(a1.json).slice(0, 200)}`);
        const a2 = await api('POST', `/api/mirror/plans/${encodeURIComponent(draft.id)}/approve`, { conversationId: conv });
        check('plan: second approve -> 409 INVALID_STATE',
          a2.status === 409 && a2.json?.error === 'INVALID_STATE',
          `status=${a2.status} body=${JSON.stringify(a2.json).slice(0, 200)}`);
        const rejectAfter = await api('POST', `/api/mirror/plans/${encodeURIComponent(draft.id)}/reject`, { conversationId: conv });
        check('plan: reject after approve -> 409 INVALID_STATE',
          rejectAfter.status === 409 && rejectAfter.json?.error === 'INVALID_STATE',
          `status=${rejectAfter.status} body=${JSON.stringify(rejectAfter.json).slice(0, 200)}`);
        const tasks = await api('GET', `/api/mirror/tasks?conversationId=${conv}`);
        const taskList = tasks.json?.tasks || [];
        check('plan: second approve does not spawn a third task (exactly 2)',
          taskList.length === 2, `tasks=${taskList.length}`);
        const settled = await waitFor(async () => {
          const r = await api('GET', `/api/mirror/tasks?conversationId=${conv}`);
          const list = r.json?.tasks || [];
          return list.length && list.every((t) => ['done', 'error', 'cancelled'].includes(t.status)) ? list : null;
        }, 15000, 150);
        check('plan: both plan tasks settle', Boolean(settled),
          JSON.stringify((settled || []).map((t) => t.status)));
        const plans = await api('GET', `/api/mirror/plans?conversationId=${conv}`);
        check('plan: stored status approved',
          (plans.json?.items || []).find((p) => p.id === draft.id)?.status === 'approved');
      }
    }
  }

  // ==========================================================================
  // 3) approval-scopes API + matches through sandbox/request
  // ==========================================================================
  {
    const host = 'v47-scope.example.com';
    const otherHost = 'other-v47.example.com';
    const setSite = await api('POST', '/api/mirror/approval-scopes/site', {
      host: `https://${host}/some/path`, mode: 'always',
    });
    check('scopes: POST site -> 200 normalized host/mode',
      setSite.status === 200 && setSite.json?.ok === true && setSite.json?.host === host
      && setSite.json?.mode === 'always'
      && (setSite.json?.scopes?.sites || []).some((s) => s.host === host && s.mode === 'always'),
      `status=${setSite.status} body=${JSON.stringify(setSite.json).slice(0, 240)}`);
    const list = await api('GET', '/api/mirror/approval-scopes');
    check('scopes: GET list reflects added site',
      (list.json?.scopes?.sites || []).some((s) => s.host === host && s.mode === 'always')
      && list.json?.scopes?.autoApproveAll === false,
      JSON.stringify(list.json?.scopes));

    const autoOn = await api('POST', '/api/mirror/approval-scopes/auto', { on: true });
    check('scopes: POST auto on -> autoApproveAll true',
      autoOn.status === 200 && autoOn.json?.ok === true && autoOn.json?.autoApproveAll === true,
      `status=${autoOn.status} body=${JSON.stringify(autoOn.json).slice(0, 200)}`);
    const reqAuto = await api('POST', '/api/mirror/sandbox/request', {
      taskId: 'v47-sandbox-auto', url: `https://${otherHost}/x`,
    });
    check('scopes: matches() true under autoApproveAll via sandbox/request',
      reqAuto.status === 201 && reqAuto.json?.autoApproved === true,
      `status=${reqAuto.status} autoApproved=${reqAuto.json?.autoApproved}`);

    const autoOff = await api('POST', '/api/mirror/approval-scopes/auto', { on: false });
    check('scopes: POST auto off -> autoApproveAll false',
      autoOff.status === 200 && autoOff.json?.autoApproveAll === false);
    const reqSite = await api('POST', '/api/mirror/sandbox/request', {
      taskId: 'v47-sandbox-site', url: `https://${host}/x`,
    });
    check('scopes: matches() true for explicit always site via sandbox/request',
      reqSite.status === 201 && reqSite.json?.autoApproved === true,
      `status=${reqSite.status} autoApproved=${reqSite.json?.autoApproved}`);
    const reqOther = await api('POST', '/api/mirror/sandbox/request', {
      taskId: 'v47-sandbox-other', url: `https://${otherHost}/x`,
    });
    check('scopes: matches() false for unrelated host',
      reqOther.status === 201 && reqOther.json?.autoApproved !== true,
      `status=${reqOther.status} autoApproved=${reqOther.json?.autoApproved}`);

    const setNever = await api('POST', '/api/mirror/approval-scopes/site', { host, mode: 'never' });
    check('scopes: mode can switch to never',
      setNever.status === 200 && setNever.json?.mode === 'never');
    const reqNever = await api('POST', '/api/mirror/sandbox/request', {
      taskId: 'v47-sandbox-never', url: `https://${host}/x`,
    });
    check('scopes: explicit never overrides (matches false)',
      reqNever.status === 201 && reqNever.json?.autoApproved !== true,
      `status=${reqNever.status} autoApproved=${reqNever.json?.autoApproved}`);

    const badMode = await api('POST', '/api/mirror/approval-scopes/site', { host, mode: 'sometimes' });
    check('scopes: invalid mode -> 400 INVALID_MODE',
      badMode.status === 400 && badMode.json?.error === 'INVALID_MODE',
      `status=${badMode.status} body=${JSON.stringify(badMode.json).slice(0, 120)}`);
    const badOn = await api('POST', '/api/mirror/approval-scopes/auto', { on: 'yes' });
    check('scopes: non-boolean auto -> 400 INVALID_ON',
      badOn.status === 400 && badOn.json?.error === 'INVALID_ON',
      `status=${badOn.status} body=${JSON.stringify(badOn.json).slice(0, 120)}`);
    const del = await api('DELETE', `/api/mirror/approval-scopes/site/${encodeURIComponent(host)}`);
    check('scopes: DELETE site -> removed true',
      del.status === 200 && del.json?.ok === true && del.json?.removed === true);
  }

  // ==========================================================================
  // 4) inbox.item broadcast over the conversation control WebSocket
  // ==========================================================================
  {
    const conv = 'conv-v47-inbox';
    const control = await api('POST', '/api/mirror/sandbox/control', { conversationId: conv });
    check('inbox: control token issued',
      control.status === 200 && Boolean(control.json?.token) && Boolean(control.json?.wsPath),
      `status=${control.status} body=${JSON.stringify(control.json).slice(0, 160)}`);
    const wsMessages = [];
    if (control.json?.token) {
      ws = new WebSocket(`ws://127.0.0.1:${port}${control.json.wsPath}`, {
        headers: {
          Origin: 'http://127.0.0.1:8790', // default allow-listed origin
          Authorization: `Bearer ${control.json.token}`,
        },
      });
      const opened = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('control WS open timeout')), 10000);
        ws.once('open', () => { clearTimeout(timer); resolve(); });
        ws.once('error', (err) => { clearTimeout(timer); reject(err); });
      });
      ws.on('message', (raw) => {
        try { wsMessages.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
      });
      await opened;
      const hello = await waitFor(() => wsMessages.find((m) => m.type === 'hello') || null, 8000, 50);
      check('inbox: control WS hello received', Boolean(hello),
        JSON.stringify(hello || wsMessages.slice(0, 2)));

      const task = await api('POST', '/api/mirror/tasks', {
        prompt: 'INBOX_MARKER', conversationId: conv, sandboxMode: 'auto',
      });
      check('inbox: task created', task.status === 202 && Boolean(task.json?.taskId));
      const taskId = task.json?.taskId;
      const done = taskId ? await waitFor(async () => {
        const r = await api('GET', `/api/mirror/tasks?conversationId=${conv}`);
        const found = (r.json?.tasks || []).find((t) => t.taskId === taskId);
        return found && ['done', 'error', 'cancelled'].includes(found.status) ? found : null;
      }, 15000, 150) : null;
      check('inbox: task finished', done?.status === 'done', `status=${done?.status}`);
      const broadcast = await waitFor(
        () => wsMessages.find((m) => m.type === 'inbox.item') || null, 8000, 50,
      );
      check('inbox: control WS received inbox.item broadcast', Boolean(broadcast),
        JSON.stringify(wsMessages.filter((m) => m.type === 'inbox.item').slice(0, 2)));
      const inbox = await api('GET', '/api/mirror/inbox');
      const items = (inbox.json?.items || []).filter(
        (i) => i.conversationId === conv && i.taskId === taskId,
      );
      check('inbox: task_done notification stored',
        items.some((i) => i.type === 'task_done') && (inbox.json?.unreadCount || 0) >= 1,
        JSON.stringify(items.map((i) => ({ type: i.type, title: i.title, id: i.id }))));
    }
  }

  // ==========================================================================
  // 5) artifacts API: list / download / delete
  // ==========================================================================
  {
    const conv = 'conv-v47-art';
    const artWs = path.join(workspaceRoot, 'default', user, conv);
    fs.mkdirSync(path.join(artWs, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(artWs, 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(artWs, 'report.md'), '# Report\nhello v47 artifacts\n', 'utf8');
    fs.writeFileSync(path.join(artWs, 'sub', 'data.csv'), 'a,b\n1,2\n', 'utf8');
    fs.writeFileSync(path.join(artWs, 'shot.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(artWs, 'uploads', 'hidden.txt'), 'excluded', 'utf8');
    fs.writeFileSync(path.join(artWs, '.dotfile'), 'excluded', 'utf8');
    const artHeaders = { 'x-conversation-id': conv };

    const list = await api('GET', `/api/mirror/artifacts?conversationId=${conv}`, undefined, artHeaders);
    const items = list.json?.items || [];
    const rels = items.map((i) => i.relPath);
    check('artifacts: list includes files',
      list.status === 200 && list.json?.ok === true
      && rels.includes('report.md') && rels.includes('sub/data.csv') && rels.includes('shot.png'),
      JSON.stringify(rels));
    check('artifacts: list excludes uploads and hidden files',
      !rels.some((r) => r.startsWith('uploads/') || r === '.dotfile'));
    const byRel = new Map(items.map((i) => [i.relPath, i]));
    check('artifacts: kind mapping',
      byRel.get('report.md')?.kind === 'document'
      && byRel.get('sub/data.csv')?.kind === 'data'
      && byRel.get('shot.png')?.kind === 'image');

    const dl = await fetch(
      `${BASE}/api/mirror/artifacts/download?path=${encodeURIComponent('report.md')}`,
      { headers: { 'x-user-id': user, ...artHeaders } },
    );
    const dlText = await dl.text();
    check('artifacts: download returns 200 + content + mime',
      dl.status === 200 && dlText === '# Report\nhello v47 artifacts\n'
      && String(dl.headers.get('content-type')).includes('text/markdown')
      && /attachment/.test(dl.headers.get('content-disposition') || ''),
      `status=${dl.status} ct=${dl.headers.get('content-type')}`);
    const dlNested = await fetch(
      `${BASE}/api/mirror/artifacts/download?path=${encodeURIComponent('sub/data.csv')}`,
      { headers: { 'x-user-id': user, ...artHeaders } },
    );
    const dlNestedText = await dlNested.text();
    check('artifacts: nested download works',
      dlNested.status === 200 && dlNestedText === 'a,b\n1,2\n'
      && String(dlNested.headers.get('content-type')).includes('text/csv'),
      `status=${dlNested.status}`);
    const dlTraversal = await fetch(
      `${BASE}/api/mirror/artifacts/download?path=${encodeURIComponent('../package.json')}`,
      { headers: { 'x-user-id': user, ...artHeaders } },
    );
    const traversalBody = await dlTraversal.text();
    check('artifacts: traversal download rejected', dlTraversal.status >= 400 && dlTraversal.status < 500
      && !traversalBody.includes('"dependencies"'),
      `status=${dlTraversal.status} body=${traversalBody.slice(0, 100)}`);

    const del = await api('DELETE', `/api/mirror/artifacts?path=${encodeURIComponent('report.md')}`,
      undefined, artHeaders);
    check('artifacts: delete returns ok + removes file',
      del.status === 200 && del.json?.ok === true && del.json?.relPath === 'report.md'
      && !fs.existsSync(path.join(artWs, 'report.md')),
      `status=${del.status} body=${JSON.stringify(del.json).slice(0, 160)}`);
    const listAfter = await api('GET', `/api/mirror/artifacts?conversationId=${conv}`, undefined, artHeaders);
    check('artifacts: deleted file absent from list',
      !(listAfter.json?.items || []).some((i) => i.relPath === 'report.md'));
    const delAgain = await api('DELETE', `/api/mirror/artifacts?path=${encodeURIComponent('report.md')}`,
      undefined, artHeaders);
    check('artifacts: deleting missing file -> 404',
      delAgain.status === 404, `status=${delAgain.status}`);
  }

  // ==========================================================================
  // 6) compaction store checkpoint -> prompt prefix injection
  // ==========================================================================
  {
    const { CompactionStore } = await import(
      pathToFileURL(path.join(REPO, 'mirror-gateway/compaction/store.js')).href
    );
    const conv = 'conv-v47-compact';
    const compStore = new CompactionStore();
    const cctx = { tenantId: 'default', userId: user, conversationId: conv };
    const saved = compStore.save(cctx, {
      summary: 'V47_COMPACT_SUMMARY 之前确认了部署步骤与回滚方案。',
      method: 'manual', sourceMessages: 4, sourceChars: 120,
    });
    check('compaction: checkpoint seeded in temp data dir',
      Boolean(saved?.id) && fs.existsSync(path.join(tmpDir, 'compaction.json')),
      `id=${saved?.id} file=${path.join(tmpDir, 'compaction.json')}`);

    const create = await api('POST', '/api/mirror/tasks', {
      prompt: 'V47_COMPACT_PROMPT 继续任务', conversationId: conv, sandboxMode: 'auto',
    });
    check('compaction: task accepted (202)', create.status === 202 && Boolean(create.json?.taskId),
      `status=${create.status}`);
    const taskId = create.json?.taskId;
    if (taskId) {
      const done = await waitFor(async () => {
        const r = await api('GET', `/api/mirror/tasks?conversationId=${conv}`);
        const found = (r.json?.tasks || []).find((t) => t.taskId === taskId);
        return found && ['done', 'error', 'cancelled'].includes(found.status) ? found : null;
      }, 15000, 150);
      check('compaction: task settles done', done?.status === 'done', `status=${done?.status}`);
      const captures = fs.readdirSync(captureDir)
        .map((name) => fs.readFileSync(path.join(captureDir, name), 'utf8'));
      const captured = captures.find((text) => text.includes('V47_COMPACT_PROMPT'));
      check('compaction: fake DSH received prompt via stdin', Boolean(captured));
      check('compaction: prefix injected before user prompt',
        Boolean(captured)
        && captured.includes('[上下文压缩记录]')
        && captured.includes('<compacted-summary>')
        && captured.includes('V47_COMPACT_SUMMARY')
        && captured.indexOf('[上下文压缩记录]') < captured.indexOf('V47_COMPACT_PROMPT'),
        captured ? JSON.stringify(captured.slice(0, 160)) : 'no capture');
    }
  }
} catch (error) {
  fatal = error;
  check('v47 http harness completed without exception', false, error?.stack || String(error));
} finally {
  try { if (ws) ws.close(); } catch { /* ignore */ }
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  const exited = await waitFor(() => exitCode !== null, 5000, 100);
  if (!exited) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  await sleep(300);
  // Clean up any fake DSH child left from a failed test (unique temp marker).
  let leftovers = findFakeProcs(tmpDir);
  for (const p of leftovers) {
    try { process.kill(p.pid, 'SIGCONT'); } catch { /* ignore */ }
    try { process.kill(p.pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  await sleep(200);
  leftovers = findFakeProcs(tmpDir);
  check('http: temp gateway exited', exited === true, `exitCode=${exitCode} port=${port}`);
  check('http: no orphan fake DSH child after shutdown', leftovers.length === 0,
    JSON.stringify(leftovers.map((p) => ({ pid: p.pid, state: p.state.slice(0, 20) }))));
  // Cleanup only our unique workspace user tree.
  try {
    if (workspaceUserDir === path.join(workspaceRoot, 'default', user)) {
      fs.rmSync(workspaceUserDir, { recursive: true, force: true });
    }
  } catch { /* best effort */ }
  try { fs.closeSync(logFd); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  if (results.some((r) => !r.ok)) {
    try {
      const log = fs.readFileSync(logFile, 'utf8');
      console.error('\n--- temp gateway log tail ---\n' + log.split('\n').slice(-30).join('\n'));
    } catch { /* ignore */ }
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n== v47 HTTP/WS regression: ${results.length - failed.length}/${results.length} passed ==`);
if (fatal) console.error(`fatal: ${fatal?.stack || fatal}`);
process.exit(failed.length ? 1 : 0);
