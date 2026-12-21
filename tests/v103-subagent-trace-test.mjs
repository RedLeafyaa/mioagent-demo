#!/usr/bin/env node
// v103-subagent-trace-test.mjs — offline regression for the subagent trace
// plugin + gateway wiring.
//
// Self-contained: temp DSH home / workspaces / data dirs, an isolated temp
// gateway on an ephemeral port, and a mock loopback Messages API for a REAL
// DSH subagent run. Never touches the live :8790 gateway, real DSH home, real
// workspaces or a real LLM.
//
// Covered:
//   - node --check all touched modules
//   - subagent-policy.patch.yml contains guard + trace insert rows; renderer
//     substitutes both paths; MIRROR_SUBAGENT_TRACE=off strips only trace
//   - fake DSH: default run layers the rendered trace plugin (0600, cleaned up)
//   - plugin unit (fake ctx): started/meta/text/tool_call/tool_result/status/
//     finished lines are complete JSON; thinking is clipped; secret tool input
//     is redacted; side/rewind sessions are not subagents
//   - event-stream: normalizeEvent maps subagent lines without disturbing main
//     task.step/chat.message parsing
//   - observability: subagent spans (start/message/tool_call/tool_result/
//     finish) carry `subagent {id,name,description,index,label}`, index 01/02,
//     main spans have no subagent field, main subagent tool_call attrs get
//     subagentName/description/promptPreview/subagentId, trace persists/reloads
//   - real DSH + mock model (direct): captures subagent.started, subagent
//     tool_call(read)/tool_result, text, finished; guard still removes
//     delegation tools from the child; events write the task trace
//   - isolated gateway + real DSH + mock model: trace API returns subagent
//     spans and the control WebSocket receives live `type:'subagent'` events
//
// Run: node tests/v103-subagent-trace-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const RUNNER = path.join(REPO, 'mirror-gateway/agent-core/agent-runner.js');
const PLUGIN = path.join(REPO, 'mirror-gateway/agent-core/subagent-trace.js');
const TEMPLATE = path.join(REPO, 'mirror-gateway/agent-core/subagent-policy.patch.yml');
const HEADLESS_PROFILE = path.join(REPO, 'dsh-standalone/.dsh-home/profiles/headless');
const RUNTIME_POINTER = path.join(REPO, 'dsh-standalone/.dsh-runtime.json');
const WS_MODULE = path.join(REPO, 'dsh-standalone/.dsh-runtime/node_modules/ws');

let checks = 0;
let failed = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${String(detail).slice(0, 500)}` : ''}`);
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v103-subagent-trace-'));
const cleanupFns = [];
const savedEnv = {};
for (const key of [
  'MIRROR_SUBAGENT_TRACE', 'MIRROR_FS_OBSERVATION', 'MIRROR_DOCS_MCP',
  'MIRROR_DSH_HOME', 'MIRROR_WORKSPACES_ROOT', 'MIRROR_DSH_BIN', 'MIRROR_DSH_SANDBOX',
  'MIRROR_TOKEN_SECRET', 'MIRROR_MODEL_ENV', 'MIRROR_DATA_DIR',
]) {
  savedEnv[key] = process.env[key];
  delete process.env[key];
}
cleanupFns.push(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ===========================================================================
// 1) Static checks + template/render
// ===========================================================================
for (const file of [
  'mirror-gateway/agent-core/subagent-trace.js',
  'mirror-gateway/agent-core/agent-runner.js',
  'mirror-gateway/agent-core/event-stream.js',
  'mirror-gateway/server.js',
  'mirror-gateway/observability/store.js',
  'mirror-gateway/receipt/store.js',
]) {
  const r = spawnSync(process.execPath, ['--check', path.join(REPO, file)], { encoding: 'utf8' });
  check(`node --check ${path.basename(file)}`, r.status === 0, r.stderr.trim());
}

{
  let text = '';
  try { text = fs.readFileSync(TEMPLATE, 'utf8'); } catch { /* missing */ }
  const body = text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  check('template: exists', text.length > 0);
  check('template: keeps the depth guard insert row',
    /-\s+id:\s*muse-subagent-depth-guard/.test(body) && body.includes('@@MIRROR_SUBAGENT_GUARD@@'), body);
  check('template: adds the trace plugin insert row',
    /-\s+id:\s*muse-subagent-trace/.test(body) && body.includes('@@MIRROR_SUBAGENT_TRACE@@'), body);
  check('template: no !!js expressions', !body.includes('!!js'));
  check('template: still caps delegation at maxDepth 1', /maxDepth:\s*1/.test(body));
}

// Configure BEFORE importing agent-runner: config.js snapshots MIRROR_*.
const dshHome = path.join(tmpRoot, 'dsh-home');
const workspacesRoot = path.join(tmpRoot, 'ws');
const dataDir = path.join(tmpRoot, 'data');
const modelEnvFile = path.join(tmpRoot, 'model.env');
const captureDir = path.join(tmpRoot, 'captures');
for (const dir of [dshHome, workspacesRoot, dataDir, captureDir]) fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(path.join(dshHome, 'profiles'), { recursive: true });
fs.cpSync(HEADLESS_PROFILE, path.join(dshHome, 'profiles/headless'), { recursive: true });
const patchSrc = path.join(REPO, 'dsh-standalone/.dsh-home/cordis.patch.yml');
if (fs.existsSync(patchSrc)) fs.copyFileSync(patchSrc, path.join(dshHome, 'cordis.patch.yml'));
fs.writeFileSync(path.join(dshHome, '.anonymous-user-id'), 'v103-subagent-trace\n');
fs.writeFileSync(
  modelEnvFile,
  'DEEPSEEK_API_KEY=v103-subagent-model-placeholder\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n',
  { mode: 0o600 },
);

// Fake DSH for the patch/env/cleanup wiring checks.
const fakeDshJs = path.join(tmpRoot, 'fake-dsh.mjs');
const fakeDshWrapper = path.join(tmpRoot, 'fake-dsh.sh');
fs.writeFileSync(fakeDshJs, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const dir = process.env.V103_CAPTURE_DIR || '';
  const argv = process.argv.slice(2);
  const patches = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--patch' && argv[i + 1]) {
      try {
        patches.push({
          path: argv[i + 1],
          text: fs.readFileSync(argv[i + 1], 'utf8'),
          mode: fs.statSync(argv[i + 1]).mode & 0o777,
        });
      } catch { /* missing */ }
    }
  }
  const env = {};
  for (const k of Object.keys(process.env)) {
    if (/^(MUSE_|MIRROR_|DEEPSEEK_|V103_)/.test(k)) env[k] = process.env[k];
  }
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, process.pid + '.json'), JSON.stringify({ argv, env, prompt, patches }), 'utf8');
    } catch { /* best effort */ }
  }
  process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'session-v103-fake' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'V103_FAKE_FINAL' }) + '\\n');
  setTimeout(() => process.exit(0), 5);
});
`, 'utf8');
fs.writeFileSync(fakeDshWrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeDshJs}" "$@"\n`, 'utf8');
fs.chmodSync(fakeDshWrapper, 0o755);

const runnerSecret = crypto.randomBytes(24).toString('hex');
process.env.MIRROR_DSH_HOME = dshHome;
process.env.MIRROR_WORKSPACES_ROOT = workspacesRoot;
process.env.MIRROR_DSH_BIN = fakeDshWrapper;
process.env.MIRROR_DSH_SANDBOX = 'off';
process.env.MIRROR_TOKEN_SECRET = runnerSecret;
process.env.MIRROR_MODEL_ENV = modelEnvFile;
process.env.MIRROR_DATA_DIR = dataDir;

const runner = await import(pathToFileURL(RUNNER).href);
check('runner: exports renderSubagentPolicyPatch', typeof runner.renderSubagentPolicyPatch === 'function');

{
  const rendered = runner.renderSubagentPolicyPatch();
  check('render: ok', rendered.ok === true, rendered.error || '');
  if (rendered.ok) {
    check('render: substitutes both plugin paths and leaves no placeholder',
      rendered.text.includes('subagent-guard.js') && rendered.text.includes('subagent-trace.js')
      && !rendered.text.includes('@@'));
    check('render: trace row keeps the muse-subagent-trace id',
      /-\s+id:\s*muse-subagent-trace/.test(rendered.text));
  }
  const off = runner.renderSubagentPolicyPatch({ includeTrace: false });
  check('render: includeTrace=false succeeds', off.ok === true, off.error || '');
  if (off.ok) {
    const offBody = off.text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    check('render: includeTrace=false removes only the trace row',
      offBody.includes('muse-subagent-depth-guard')
      && !offBody.includes('muse-subagent-trace')
      && !offBody.includes('subagent-trace.js')
      && !offBody.includes('@@'), offBody.slice(-260));
  }
  const missingTrace = runner.renderSubagentPolicyPatch({ tracePath: path.join(tmpRoot, 'nope-trace.js') });
  check('render: missing trace plugin -> SUBAGENT_TRACE_MISSING',
    missingTrace.ok === false && missingTrace.error === 'SUBAGENT_TRACE_MISSING', missingTrace.error || '');
  const missingGuard = runner.renderSubagentPolicyPatch({ guardPath: path.join(tmpRoot, 'nope-guard.js') });
  check('render: missing guard plugin -> SUBAGENT_GUARD_MISSING',
    missingGuard.ok === false && missingGuard.error === 'SUBAGENT_GUARD_MISSING', missingGuard.error || '');
  const badTemplate = path.join(tmpRoot, 'bad-policy.patch.yml');
  fs.writeFileSync(badTemplate, '- insert:\n    - id: muse-subagent-depth-guard\n      name: @@MIRROR_SUBAGENT_GUARD@@\n');
  const bad = runner.renderSubagentPolicyPatch({ templatePath: badTemplate });
  check('render: template without trace token -> SUBAGENT_PATCH_TEMPLATE_INVALID',
    bad.ok === false && bad.error === 'SUBAGENT_PATCH_TEMPLATE_INVALID', bad.error || '');
}

async function runFakeRunner() {
  const before = new Set(fs.existsSync(captureDir) ? fs.readdirSync(captureDir) : []);
  const result = await runner.runAgentTask({
    prompt: 'v103 fake capture',
    userId: 'v103capture',
    conversationId: 'conv-v103-capture',
    timeout: 15000,
    softDeadlineMs: 8000,
    env: { V103_CAPTURE_DIR: captureDir },
  });
  const captured = await waitFor(() => {
    const fresh = fs.existsSync(captureDir) ? fs.readdirSync(captureDir).filter((f) => !before.has(f)) : [];
    for (const name of fresh) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(captureDir, name), 'utf8'));
        if (String(data.prompt || '').includes('v103 fake capture')) return data;
      } catch { /* still flushing */ }
    }
    return null;
  }, 5000, 50);
  return { result, captured };
}

{
  const { result, captured } = await runFakeRunner();
  check('runner: default direct run completes', result.ok === true, result.error || '');
  if (captured) {
    const policyPatch = captured.patches.find((p) => p.text.includes('muse-subagent-depth-guard'));
    check('runner: default run layers guard + trace in the same policy patch',
      Boolean(policyPatch) && policyPatch.text.includes('muse-subagent-trace')
      && policyPatch.text.includes('subagent-trace.js')
      && policyPatch.text.includes('subagent-guard.js'));
    check('runner: policy patch is 0600 and has a subagent-policy filename',
      Boolean(policyPatch) && /^subagent-policy-/.test(path.basename(policyPatch.path))
      && policyPatch.mode === 0o600,
      policyPatch ? `${policyPatch.path} mode=${policyPatch.mode.toString(8)}` : 'missing');
    check('runner: run patches cleaned up after exit',
      captured.patches.every((p) => !fs.existsSync(p.path)));
    check('runner: policy patch is the last --patch',
      captured.patches.length > 0 && captured.patches[captured.patches.length - 1].text.includes('muse-subagent-depth-guard'));
    check('runner: DSH child env carries no gateway signing secret / MIRROR switch',
      !('MIRROR_TOKEN_SECRET' in captured.env) && !Object.values(captured.env).includes(runnerSecret)
      && !('MIRROR_SUBAGENT_TRACE' in captured.env));
  } else {
    check('runner: captured argv present', false, result.stderr || '');
  }
}

{
  process.env.MIRROR_SUBAGENT_TRACE = 'off';
  const { result, captured } = await runFakeRunner();
  delete process.env.MIRROR_SUBAGENT_TRACE;
  check('runner: MIRROR_SUBAGENT_TRACE=off run completes', result.ok === true, result.error || '');
  if (captured) {
    const policyPatch = captured.patches.find((p) => p.text.includes('muse-subagent-depth-guard'));
    const policyBody = policyPatch
      ? policyPatch.text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
      : '';
    check('runner: MIRROR_SUBAGENT_TRACE=off disables only the trace row',
      Boolean(policyPatch) && !policyBody.includes('muse-subagent-trace')
      && !policyBody.includes('subagent-trace.js')
      && policyBody.includes('subagent-guard.js'), policyBody.slice(-260));
  }
}

// ===========================================================================
// 2) Plugin unit test (fake DSH host context + captured stdout)
// ===========================================================================
const plugin = await import(pathToFileURL(PLUGIN).href);
check('plugin: exports apply', typeof plugin.apply === 'function');
check('plugin: isSubagentHeader distinguishes side/rewind',
  plugin.isSubagentHeader({ origin: 'subagent', parentSession: 'p', id: 'c' }) === true
  && plugin.isSubagentHeader({ origin: 'side', parentSession: 'p', id: 's' }) === false
  && plugin.isSubagentHeader({ origin: 'rewind', parentSession: 'p', id: 'r' }) === false
  && plugin.isSubagentHeader({ id: 'main', isSeeded: false }) === false);

{
  const handlers = {};
  const fakeCtx = {
    on(name, fn) { (handlers[name] ||= []).push(fn); },
    effect(fn) { fn(); },
    logger: { warn() {} },
  };
  plugin.apply(fakeCtx, {});
  const fire = (name, ...args) => { for (const fn of handlers[name] || []) fn(...args); };
  const chunks = [];
  const origWrite = process.stdout.write;
  let sideLines = 999;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const parent = { id: 'session-main', header: { id: 'session-main', origin: undefined, isSeeded: false } };
    const child = { id: 'session-child', header: { id: 'session-child', origin: 'subagent', parentSession: 'session-main', delegationDepth: 1, isSeeded: false } };
    const side = { id: 'session-side', header: { id: 'session-side', origin: 'side', parentSession: 'session-main', isSeeded: false } };
    fire('session/created', child);
    fire('session/event', child, { type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'Inspect the local file' } });
    fire('session/event', child, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Read report.txt and summarize it. Bearer abc.def.ghi' }] } });
    fire('session/event', child, { type: 'turn/start', data: { turn: 1 } });
    fire('session/event', child, { type: 'step/start', data: { turn: 1, step: 1 } });
    fire('session/event', child, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'report.txt', api_key: 'sk-secret-123456789', token: 'supersecret-value' }) },
    });
    fire('session/event', child, { type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'hello from report' }], toolCallId: 'c1', isError: false } } });
    fire('session/event', child, { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'x'.repeat(600) }, { type: 'text', text: 'CHILD_SUMMARY_LONG' }] } } });
    fire('session/event', child, { type: 'step/end', data: { turn: 1, step: 1 } });
    fire('session/event', child, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    fire('session/event', parent, { type: 'subagent/catalog', data: { version: 3, childId: 'session-child', childCreatedAt: 2, mode: 'continuable', label: 'Inspect the local file', name: 'reader' } });
    // Non-subagent session events must not leak into subagent lines.
    const beforeSide = chunks.join('').split('\n').filter(Boolean).length;
    fire('session/event', parent, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'm0', name: 'read', arguments: '{}' } });
    fire('session/event', side, { type: 'tool/call', data: { turn: 1, step: 1, callId: 's0', name: 'read', arguments: '{}' } });
    sideLines = chunks.join('').split('\n').filter(Boolean).length - beforeSide;
    fire('subagent/end', { runId: 'r1', provider: 'spawn', parentSessionId: 'session-main', id: 'session-child', local: true, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'CHILD_SUMMARY_LONG' }] });
  } finally {
    process.stdout.write = origWrite;
  }
  const rawLines = chunks.join('').split('\n').filter(Boolean);
  let parsed = [];
  let allJson = true;
  for (const line of rawLines) {
    try { parsed.push(JSON.parse(line)); } catch { allJson = false; }
  }
  check('plugin: every stdout line is complete JSON', allJson && rawLines.length > 0, rawLines.find((l) => { try { JSON.parse(l); return false; } catch { return true; } }) || '');
  check('plugin: emits started/meta/text/tool_call/tool_result/status/finished',
    parsed.some((l) => l.phase === 'started')
    && parsed.some((l) => l.phase === 'event' && l.event?.type === 'meta')
    && parsed.some((l) => l.phase === 'event' && l.event?.type === 'tool_call' && l.event?.tool === 'read')
    && parsed.some((l) => l.phase === 'event' && l.event?.type === 'tool_result' && l.event?.callId === 'c1' && l.event?.status === 'done')
    && parsed.some((l) => l.phase === 'event' && l.event?.type === 'text' && l.event?.text === 'CHILD_SUMMARY_LONG')
    && parsed.some((l) => l.phase === 'event' && l.event?.type === 'status' && l.event?.phase === 'turn_end')
    && parsed.some((l) => l.phase === 'finished' && l.stopReason === 'completed' && l.status === 'ok'));
  check('plugin: subagent lines identify parent/child sessions',
    parsed.every((l) => l.type === 'subagent' && l.childSessionId === 'session-child' && l.parentSessionId === 'session-main'));
  check('plugin: catalog name + descriptor label are attached',
    parsed.some((l) => l.subagentName === 'reader' && l.description === 'Inspect the local file')
    && parsed.some((l) => l.phase === 'finished' && l.subagentName === 'reader'));
  check('plugin: prompt preview is captured with Bearer token redacted',
    parsed.some((l) => typeof l.promptPreview === 'string' && l.promptPreview.includes('Read report.txt')
      && !l.promptPreview.includes('abc.def.ghi')));
  const thinkingLine = parsed.find((l) => l.phase === 'event' && l.event?.type === 'thinking');
  check('plugin: reasoning is clipped and flagged, never full text',
    Boolean(thinkingLine) && thinkingLine.event.text.length <= 300
    && !thinkingLine.event.text.includes('x'.repeat(400)) && thinkingLine.event.truncated === true
    && thinkingLine.event.thinking === true,
    thinkingLine ? String(thinkingLine.event.text.length) : 'missing');
  const callLine = parsed.find((l) => l.phase === 'event' && l.event?.type === 'tool_call');
  check('plugin: tool input secret keys are redacted',
    Boolean(callLine) && callLine.event.input?.api_key === '***' && callLine.event.input?.token === '***'
    && !JSON.stringify(callLine).includes('sk-secret-123456789')
    && !JSON.stringify(callLine).includes('supersecret-value'), JSON.stringify(callLine?.event?.input));
  check('plugin: non-subagent session events emit no subagent lines', sideLines <= 0, `extra=${sideLines}`);
}

// ===========================================================================
// 3) event-stream normalization
// ===========================================================================
const { normalizeEvent, normalizeEvents, normalizeSubagentEvent } = await import(
  pathToFileURL(path.join(REPO, 'mirror-gateway/agent-core/event-stream.js')).href
);
{
  const started = normalizeEvent({
    type: 'subagent', phase: 'started', parentSessionId: 'session-main', childSessionId: 'session-child',
    origin: 'subagent', delegationDepth: 1, ts: new Date().toISOString(),
  }, { taskId: 'task-1' });
  check('event-stream: started line -> normalized subagent event',
    started && started.type === 'subagent' && started.phase === 'started'
    && started.subagentId === 'session-child' && started.parentSessionId === 'session-main'
    && started.taskId === 'task-1' && started.ts);

  const call = normalizeEvent({
    type: 'subagent', phase: 'event', parentSessionId: 'session-main', childSessionId: 'session-child',
    subagentName: 'reader', description: 'Inspect the local file',
    event: { type: 'tool_call', callId: 'c1', tool: 'read', input: { file_path: 'report.txt', url: 'https://example.com/a?x=1' } },
  }, { taskId: 'task-1' });
  check('event-stream: tool_call line -> eventType/tool/callId/inputPreview/inputKeys',
    call && call.phase === 'event' && call.eventType === 'tool_call' && call.tool === 'read'
    && call.callId === 'c1' && typeof call.inputPreview === 'string'
    && call.inputPreview.includes('report.txt') && Array.isArray(call.inputKeys)
    && call.inputKeys.includes('file_path') && call.subagentName === 'reader'
    && call.description === 'Inspect the local file');

  const result = normalizeSubagentEvent({
    type: 'subagent', phase: 'event', childSessionId: 'session-child',
    event: { type: 'tool_result', callId: 'c1', status: 'error', result: 'ignored', error: { code: 'E_READ', name: 'ReadError', reason: 'denied' } },
  }, { taskId: 'task-1' });
  check('event-stream: failed tool_result -> status error + errorCode + resultPreview',
    result && result.eventType === 'tool_result' && result.status === 'error'
    && result.callId === 'c1' && result.errorCode === 'E_READ' && result.error?.name === 'ReadError'
    && typeof result.resultPreview === 'string' && result.resultPreview.includes('E_READ'));

  const text = normalizeSubagentEvent({ type: 'subagent', phase: 'event', childSessionId: 'session-child', event: { type: 'text', text: 'hello' } });
  check('event-stream: text line -> text field', text && text.eventType === 'text' && text.text === 'hello');

  const status = normalizeSubagentEvent({ type: 'subagent', phase: 'event', childSessionId: 'session-child', event: { type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } } });
  check('event-stream: status line -> eventPhase/turn/reason',
    status && status.eventType === 'status' && status.eventPhase === 'turn_end' && status.turn === 1 && status.reason === 'completed');

  const finished = normalizeEvent({
    type: 'subagent', phase: 'finished', childSessionId: 'session-child', parentSessionId: 'session-main',
    status: 'ok', stopReason: 'completed', finalTextPreview: 'done',
  }, { taskId: 'task-1' });
  check('event-stream: finished line -> status/stopReason/finalTextPreview',
    finished && finished.phase === 'finished' && finished.status === 'ok'
    && finished.stopReason === 'completed' && finished.finalTextPreview === 'done');

  const meta = normalizeSubagentEvent({
    type: 'subagent', phase: 'event', childSessionId: 'session-child', subagentName: 'reader',
    description: 'Inspect the local file', promptPreview: 'Read report.txt',
    event: { type: 'meta' }, provider: 'spawn', mode: 'continuable',
  });
  check('event-stream: meta line -> eventType meta + metadata fields',
    meta && meta.eventType === 'meta' && meta.subagentName === 'reader'
    && meta.description === 'Inspect the local file' && meta.promptPreview === 'Read report.txt'
    && meta.provider === 'spawn' && meta.mode === 'continuable');

  check('event-stream: missing childSessionId -> null',
    normalizeSubagentEvent({ type: 'subagent', phase: 'event', event: { type: 'text', text: 'x' } }) === null);

  // Main parsing must be unaffected by interleaved subagent lines.
  const batch = normalizeEvents([
    { type: 'text', text: 'main one' },
    { type: 'subagent', phase: 'event', childSessionId: 'session-child', event: { type: 'tool_call', callId: 'c1', tool: 'read', input: {} } },
    { type: 'text', text: 'main two' },
  ], { taskId: 'task-1', sessionId: 'sess-1' });
  check('event-stream: main messageIndex unaffected by subagent lines',
    batch.length === 3 && batch[0].type === 'chat.message' && batch[1].type === 'subagent'
    && batch[2].type === 'chat.message' && batch[0].messageId !== batch[2].messageId
    && batch[0].messageId.includes(':m0') && batch[2].messageId.includes(':m1'), batch.map((e) => `${e.type}:${e.messageId || ''}`).join(','));
  const mainCall = normalizeEvent({ type: 'tool_call', tool: 'read', input: { file_path: 'a' }, callId: 'x1' }, { taskId: 'task-1' });
  check('event-stream: main tool_call still yields task.step', mainCall && mainCall.type === 'task.step' && mainCall.title === 'read');
}

// ===========================================================================
// 4) Observability store: subagent spans + attribution
// ===========================================================================
{
  const { ObservabilityStore } = await import(
    pathToFileURL(path.join(REPO, 'mirror-gateway/observability/store.js')).href
  );
  const storeDir = path.join(tmpRoot, 'obs');
  const store = new ObservabilityStore({ dataDir: storeDir });
  const ctx = { tenantId: 't1', userId: 'u1' };
  store.startTask({ taskId: 'task-obs-1', tenantId: 't1', userId: 'u1', conversationId: 'conv-obs' });

  // Main-flow delegation tool call carries bounded lineage hints.
  store.recordRawEvent('task-obs-1', {
    type: 'tool_call', callId: 'm1', tool: 'subagent',
    input: {
      description: 'Inspect the local file',
      name: 'reader',
      prompt: 'Read report.txt with sk-abcdef123456 and report the answer.',
    },
  });
  // Subagent A: started before its catalog name/description arrived.
  const norm = (line) => normalizeEvent(line, { taskId: 'task-obs-1' });
  const eventsA = [
    { type: 'subagent', phase: 'started', childSessionId: 'child-a', parentSessionId: 'session-main', origin: 'subagent', ts: new Date().toISOString() },
    { type: 'subagent', phase: 'event', childSessionId: 'child-a', parentSessionId: 'session-main', subagentName: 'reader', description: 'Inspect the local file', promptPreview: 'Read report.txt', event: { type: 'meta' }, ts: new Date().toISOString() },
    { type: 'subagent', phase: 'event', childSessionId: 'child-a', subagentName: 'reader', description: 'Inspect the local file', event: { type: 'tool_call', callId: 'c1', tool: 'read', input: { file_path: 'report.txt', api_key: '***' } }, ts: new Date().toISOString() },
    { type: 'subagent', phase: 'event', childSessionId: 'child-a', subagentName: 'reader', description: 'Inspect the local file', event: { type: 'tool_result', callId: 'c1', status: 'done', result: 'Report body: Bearer abc.def.ghi' }, ts: new Date().toISOString() },
    { type: 'subagent', phase: 'event', childSessionId: 'child-a', subagentName: 'reader', description: 'Inspect the local file', event: { type: 'text', text: 'CHILD_SUMMARY' }, ts: new Date().toISOString() },
    { type: 'subagent', phase: 'finished', childSessionId: 'child-a', subagentName: 'reader', description: 'Inspect the local file', status: 'ok', stopReason: 'completed', finalTextPreview: 'CHILD_SUMMARY', ts: new Date().toISOString() },
  ];
  for (const line of eventsA) store.recordSubagentEvent('task-obs-1', norm(line));
  // A second subagent gets index 02 / label 02.
  store.recordSubagentEvent('task-obs-1', norm({ type: 'subagent', phase: 'started', childSessionId: 'child-b', parentSessionId: 'session-main', subagentName: 'second', description: 'Second task', ts: new Date().toISOString() }));
  store.recordRawEvent('task-obs-1', { type: 'tool_result', callId: 'm1', status: 'completed', result: 'activation started' });

  const trace = store.get(ctx, 'task-obs-1');
  check('obs: trace returned with spans', Boolean(trace) && Array.isArray(trace.spans) && trace.spans.length > 0);
  const subSpans = trace.spans.filter((s) => s.subagent);
  const names = subSpans.filter((s) => s.subagent.id === 'child-a').map((s) => s.name);
  check('obs: subagent spans include start/tool_call/tool_result/message/finish',
    ['subagent.start', 'subagent.tool_call', 'subagent.tool_result', 'subagent.message', 'subagent.finish']
      .every((name) => names.includes(name)), names.join(','));
  check('obs: subagent span shape {id,name,description,index,label}',
    subSpans.every((s) => s.subagent.id && typeof s.subagent.name === 'string'
      && typeof s.subagent.description === 'string' && Number.isInteger(s.subagent.index)
      && typeof s.subagent.label === 'string'));
  check('obs: first subagent index 01, second 02',
    subSpans.filter((s) => s.subagent.id === 'child-a').every((s) => s.subagent.index === 1 && s.subagent.label === '01')
    && subSpans.filter((s) => s.subagent.id === 'child-b').every((s) => s.subagent.index === 2 && s.subagent.label === '02'));
  const startSpan = subSpans.find((s) => s.name === 'subagent.start' && s.subagent.id === 'child-a');
  check('obs: start span got backfilled name/description',
    startSpan && startSpan.subagent.name === 'reader' && startSpan.subagent.description === 'Inspect the local file'
    && startSpan.attrs.subagentName === 'reader');
  const toolCall = subSpans.find((s) => s.name === 'subagent.tool_call' && s.subagent.id === 'child-a');
  const toolResult = subSpans.find((s) => s.name === 'subagent.tool_result' && s.subagent.id === 'child-a');
  check('obs: subagent tool_call/tool_result attrs',
    toolCall && toolCall.attrs.tool === 'read' && toolCall.attrs.callId === 'c1'
    && toolCall.status === 'ok' && toolResult && toolResult.attrs.callId === 'c1'
    && toolResult.status === 'ok' && toolResult.attrs.tool === 'read');
  check('obs: subagent result preview redacts Bearer token',
    toolResult && typeof toolResult.attrs.resultPreview === 'string'
    && !toolResult.attrs.resultPreview.includes('abc.def.ghi'), toolResult?.attrs?.resultPreview);
  const finishSpan = subSpans.find((s) => s.name === 'subagent.finish' && s.subagent.id === 'child-a');
  check('obs: finish span records stopReason + status',
    finishSpan && finishSpan.status === 'ok' && finishSpan.attrs.stopReason === 'completed'
    && finishSpan.attrs.finalTextPreview === 'CHILD_SUMMARY');

  const mainSpans = trace.spans.filter((s) => !s.subagent);
  check('obs: main spans have no subagent field',
    mainSpans.length > 0 && mainSpans.every((s) => !('subagent' in s)));
  const mainCallSpan = trace.spans.find((s) => s.name === 'tool_call' && s.attrs.tool === 'subagent');
  check('obs: main subagent tool_call span carries bounded lineage attrs',
    mainCallSpan && mainCallSpan.attrs.subagentName === 'reader'
    && mainCallSpan.attrs.description === 'Inspect the local file'
    && typeof mainCallSpan.attrs.promptPreview === 'string'
    && mainCallSpan.attrs.promptPreview.includes('Read report.txt')
    && !mainCallSpan.attrs.promptPreview.includes('sk-abcdef123456')
    && mainCallSpan.attrs.subagentId === 'child-a', JSON.stringify(mainCallSpan?.attrs));
  const mainResultSpan = trace.spans.find((s) => s.name === 'tool_result' && s.attrs.callId === 'm1');
  check('obs: main tool_result span linked to subagentId', mainResultSpan && mainResultSpan.attrs.subagentId === 'child-a');

  // finishTask keeps subagent spans and still computes failure attribution.
  store.finishTask('task-obs-1', { status: 'done', ok: true, toolCalls: 1, toolErrors: 0 });
  const finished = store.get(ctx, 'task-obs-1');
  check('obs: finishTask keeps subagent spans and marks task done',
    finished && finished.status === 'done' && finished.spans.some((s) => s.name === 'subagent.finish' && s.subagent)
    && finished.spans.some((s) => s.name === 'task.finish' && !s.subagent));

  // Persisted trace reloads with the subagent fields intact.
  const store2 = new ObservabilityStore({ dataDir: storeDir });
  const reloaded = store2.get(ctx, 'task-obs-1');
  const expectedSubSpans = finished ? finished.spans.filter((s) => s.subagent).length : 0;
  check('obs: trace reload preserves subagent refs and index',
    Boolean(reloaded) && expectedSubSpans > 0
    && reloaded.spans.filter((s) => s.subagent).length === expectedSubSpans
    && reloaded.spans.some((s) => s.subagent && s.subagent.id === 'child-a' && s.subagent.label === '01')
    && reloaded.spans.some((s) => s.subagent && s.subagent.id === 'child-b' && s.subagent.index === 2),
    `expected=${expectedSubSpans} got=${reloaded ? reloaded.spans.filter((s) => s.subagent).length : 0}`);
}

// ===========================================================================
// 5) Real DSH + mock model helpers
// ===========================================================================
let RUNTIME_BIN = '';
try {
  const pointer = JSON.parse(fs.readFileSync(RUNTIME_POINTER, 'utf8'));
  RUNTIME_BIN = path.resolve(REPO, String(pointer.bin || ''));
} catch { /* absent */ }
const runtimeAvailable = Boolean(RUNTIME_BIN) && fs.existsSync(RUNTIME_BIN);
check('real DSH: runtime binary present (pointer resolves)', runtimeAvailable, RUNTIME_BIN);

function sendSse(res, blocks) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', {
    message: {
      id: 'msg_mock', type: 'message', role: 'assistant', content: [], model: 'mock-model',
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  let index = 0;
  for (const block of blocks) {
    if (block.type === 'tool_use') {
      send('content_block_start', { index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
      send('content_block_stop', { index });
    } else {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
      send('content_block_stop', { index });
    }
    index += 1;
  }
  const stopReason = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
  send('message_delta', { delta: { stop_reason: stopReason }, usage: { output_tokens: 5 } });
  send('message_stop', {});
  res.end();
}

async function startMockModel() {
  const requests = [];
  let mainStep = 0;
  let childStep = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const names = tools.map((t) => t.name);
      const isMain = names.includes('subagent');
      const isChild = !isMain && names.includes('read') && !names.includes('subagent');
      const kind = isMain ? 'main' : isChild ? 'child' : 'other';
      const step = isMain ? ++mainStep : isChild ? ++childStep : 0;
      requests.push({ kind, step, toolNames: names });
      if (!isMain && !isChild) return sendSse(res, [{ type: 'text', text: 'title' }]);
      if (isMain) {
        if (step === 1) {
          return sendSse(res, [{
            type: 'tool_use', id: 'm1', name: 'subagent',
            input: { description: 'Inspect the local file', name: 'reader', prompt: 'Read report.txt and summarize it in one sentence.' },
          }]);
        }
        if (step === 2) {
          return sendSse(res, [{ type: 'tool_use', id: 'm2', name: 'wait_agent', input: { timeout_ms: 10000 } }]);
        }
        return sendSse(res, [{ type: 'text', text: 'MAIN_FINAL: child summarized report.' }]);
      }
      if (step === 1) {
        return sendSse(res, [{ type: 'tool_use', id: 'c1', name: 'read', input: { file_path: 'report.txt' } }]);
      }
      return sendSse(res, [{ type: 'text', text: 'CHILD_SUMMARY: cinema opens at 9am.' }]);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });
    },
  };
}

function prepareRealHome(root, name) {
  const home = path.join(root, `${name}-home`);
  const workspace = path.join(root, `${name}-ws`);
  fs.mkdirSync(path.join(home, 'profiles'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.cpSync(HEADLESS_PROFILE, path.join(home, 'profiles/headless'), { recursive: true });
  fs.writeFileSync(path.join(home, 'cordis.patch.yml'), [
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official',
    '    model: mock-model',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(home, '.anonymous-user-id'), 'v103-subagent-trace\n');
  fs.writeFileSync(path.join(workspace, 'report.txt'), 'Report body: cinema opens at 9am.\n');
  return { home, workspace };
}

function parseJsonLines(text) {
  const lines = [];
  const bad = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    try { lines.push(JSON.parse(line)); } catch { bad.push(line); }
  }
  return { lines, bad };
}

async function runRealDshDirect() {
  const mock = await startMockModel();
  const root = fs.mkdtempSync(path.join(tmpRoot, 'real-direct-'));
  const { home, workspace } = prepareRealHome(root, 'direct');
  const rendered = runner.renderSubagentPolicyPatch();
  if (!rendered.ok) throw new Error(rendered.error);
  const patchPath = path.join(root, 'subagent-policy.patch.yml');
  fs.writeFileSync(patchPath, rendered.text, { mode: 0o600 });
  const child = spawn(RUNTIME_BIN, ['--patch', patchPath, '--profile', 'headless', '--json', '--permission-mode', 'danger-full-access', '-'], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_HOME: home,
      DEEPSEEK_API_KEY: 'mock-key',
      DEEPSEEK_BASE_URL: mock.baseURL,
      HOME: root,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 45000);
  child.stdin.end('Please delegate reading report.txt to a subagent and report the summary.');
  const code = await new Promise((resolve) => child.on('exit', resolve));
  clearTimeout(timer);
  await mock.close();
  return { code, stdout, stderr, requests: mock.requests, root };
}

if (runtimeAvailable) {
  // --dump-config proves the real DSH config loader accepts the two-plugin patch.
  {
    const dumpRoot = fs.mkdtempSync(path.join(tmpRoot, 'dump-'));
    const { home, workspace } = prepareRealHome(dumpRoot, 'dump');
    const rendered = runner.renderSubagentPolicyPatch();
    const patchPath = path.join(dumpRoot, 'subagent-policy.patch.yml');
    fs.writeFileSync(patchPath, rendered.text, { mode: 0o600 });
    const dump = spawnSync(RUNTIME_BIN, ['--profile', 'headless', '--patch', patchPath, '--dump-config'], {
      cwd: workspace,
      env: { ...process.env, DSH_HOME: home, HOME: dumpRoot },
      encoding: 'utf8',
      timeout: 30000,
    });
    const out = String(dump.stdout || '');
    check('real DSH: --dump-config accepts the rendered guard+trace patch',
      dump.status === 0 && out.includes('muse-subagent-depth-guard')
      && out.includes('muse-subagent-trace') && out.includes('subagent-trace.js')
      && out.includes('subagent-guard.js'),
      `status=${dump.status} stderr=${String(dump.stderr || '').slice(0, 200)}`);
    try { fs.rmSync(dumpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const r = await runRealDshDirect();
  const { lines, bad } = parseJsonLines(r.stdout);
  check('real DSH (direct): exits 0 with a completed final',
    r.code === 0 && lines.some((e) => e.type === 'final' && e.reason?.kind === 'completed'),
    `code=${r.code} stderr=${r.stderr.slice(0, 200)}`);
  check('real DSH (direct): stdout is line-delimited JSON only', bad.length === 0, bad.slice(0, 2).join(' | ').slice(0, 300));
  const mainSession = lines.find((e) => e.type === 'session')?.sessionId || '';
  const subLines = lines.filter((e) => e.type === 'subagent');
  const started = subLines.find((e) => e.phase === 'started');
  const childId = started?.childSessionId || '';
  const childEvents = subLines.filter((e) => e.phase === 'event' && e.event);
  const subCall = childEvents.find((e) => e.event.type === 'tool_call' && e.event.tool === 'read');
  const subResult = childEvents.find((e) => e.event.type === 'tool_result' && e.event.callId === subCall?.event?.callId);
  const subText = childEvents.find((e) => e.event.type === 'text');
  const finished = subLines.find((e) => e.phase === 'finished');
  check('real DSH (direct): captured subagent started/finished',
    Boolean(started) && started.parentSessionId === mainSession && Boolean(childId) && childId !== mainSession
    && finished?.stopReason === 'completed' && finished?.status === 'ok' && finished?.childSessionId === childId,
    `main=${mainSession} child=${childId} finished=${JSON.stringify(finished)?.slice(0, 200)}`);
  check('real DSH (direct): captured child tool_call(read) + tool_result + text',
    Boolean(subCall) && subCall.event.input?.file_path === 'report.txt'
    && Boolean(subResult) && subResult.event.status === 'done'
    && String(subResult.event.result || '').includes('cinema opens at 9am')
    && Boolean(subText) && String(subText.event.text || '').includes('CHILD_SUMMARY'),
    JSON.stringify({ call: subCall?.event, result: subResult?.event }).slice(0, 400));
  check('real DSH (direct): catalog name + description + prompt preview captured',
    subLines.some((e) => e.subagentName === 'reader' && e.description === 'Inspect the local file')
    && subLines.some((e) => e.phase === 'started' || (e.phase === 'event' && e.event?.type === 'meta'))
    && subLines.some((e) => typeof e.promptPreview === 'string' && e.promptPreview.includes('Read report.txt')));
  const childReq = r.requests.find((q) => q.kind === 'child');
  const mainReq = r.requests.find((q) => q.kind === 'main');
  check('real DSH (direct): guard still removes delegation tools from the child',
    Boolean(childReq) && !childReq.toolNames.includes('subagent')
    && !childReq.toolNames.includes('subagent_fork')
    && !childReq.toolNames.includes('workflow')
    && !childReq.toolNames.includes('ralph'),
    childReq ? childReq.toolNames.join(',') : 'no child request');
  check('real DSH (direct): main flow still calls subagent + wait_agent',
    Boolean(mainReq) && mainReq.toolNames.includes('subagent') && mainReq.toolNames.includes('wait_agent')
    && lines.some((e) => e.type === 'tool_call' && e.tool === 'subagent')
    && lines.some((e) => e.type === 'tool_call' && e.tool === 'wait_agent' && e.input?.timeout_ms === 10000)
    && lines.some((e) => e.type === 'final' && String(e.text || '').includes('MAIN_FINAL')));

  // Write the captured real lines into a task trace.
  {
    const { ObservabilityStore } = await import(
      pathToFileURL(path.join(REPO, 'mirror-gateway/observability/store.js')).href
    );
    const store = new ObservabilityStore({ dataDir: path.join(tmpRoot, 'obs-real') });
    const ctx = { tenantId: 't-real', userId: 'u-real' };
    store.startTask({ taskId: 'task-real-1', tenantId: 't-real', userId: 'u-real', conversationId: 'conv-real' });
    for (const line of lines) {
      if (line.type === 'subagent') {
        const normalized = normalizeEvent(line, { taskId: 'task-real-1' });
        store.recordSubagentEvent('task-real-1', normalized);
      } else {
        store.recordRawEvent('task-real-1', line);
      }
    }
    store.finishTask('task-real-1', { status: 'done', ok: true });
    const trace = store.get(ctx, 'task-real-1');
    const subSpans = trace.spans.filter((s) => s.subagent);
    check('real DSH trace: subagent.start/tool_call/tool_result/finish written',
      subSpans.some((s) => s.name === 'subagent.start' && s.subagent.id === childId && s.subagent.index === 1 && s.subagent.label === '01')
      && subSpans.some((s) => s.name === 'subagent.tool_call' && s.subagent.id === childId && s.attrs.tool === 'read' && s.attrs.callId === 'c1')
      && subSpans.some((s) => s.name === 'subagent.tool_result' && s.subagent.id === childId && s.attrs.callId === 'c1' && s.status === 'ok')
      && subSpans.some((s) => s.name === 'subagent.finish' && s.subagent.id === childId && s.attrs.stopReason === 'completed'),
      subSpans.map((s) => `${s.name}:${s.subagent.id}:${s.subagent.label}`).join(','));
    check('real DSH trace: subagent spans carry {id,name,description,index,label}',
      subSpans.every((s) => s.subagent.name === 'reader' && s.subagent.description === 'Inspect the local file'
        && s.subagent.index === 1 && s.subagent.label === '01'));
    const mainCall = trace.spans.find((s) => s.name === 'tool_call' && s.attrs.tool === 'subagent');
    check('real DSH trace: main subagent tool_call span enriched + linked',
      mainCall && mainCall.attrs.subagentName === 'reader'
      && mainCall.attrs.description === 'Inspect the local file'
      && String(mainCall.attrs.promptPreview || '').includes('Read report.txt')
      && mainCall.attrs.subagentId === childId, JSON.stringify(mainCall?.attrs));
    check('real DSH trace: main spans remain without subagent field',
      trace.spans.filter((s) => !s.subagent).length > 0 && trace.spans.filter((s) => !s.subagent).every((s) => !('subagent' in s)));
  }
  try { fs.rmSync(r.root, { recursive: true, force: true }); } catch { /* ignore */ }
}

// ===========================================================================
// 6) Isolated gateway + real DSH + mock model + control WebSocket + trace API
// ===========================================================================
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

if (runtimeAvailable) {
  const require = createRequire(import.meta.url);
  let WebSocket = null;
  try { WebSocket = require(WS_MODULE); } catch { /* absent */ }
  check('gateway: ws client module available', typeof WebSocket === 'function', WS_MODULE);

  const gRoot = fs.mkdtempSync(path.join(tmpRoot, 'gateway-'));
  const mock = await startMockModel();
  const gHome = path.join(gRoot, 'dsh-home');
  const gWorkspaces = path.join(gRoot, 'workspaces');
  const gData = path.join(gRoot, 'data');
  fs.mkdirSync(path.join(gHome, 'profiles'), { recursive: true });
  for (const dir of [gWorkspaces, gData]) fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(HEADLESS_PROFILE, path.join(gHome, 'profiles/headless'), { recursive: true });
  fs.writeFileSync(path.join(gHome, 'cordis.patch.yml'), [
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official',
    '    model: mock-model',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(gHome, '.anonymous-user-id'), 'v103-subagent-gateway\n');
  const gModelEnv = path.join(gRoot, 'model.env');
  fs.writeFileSync(gModelEnv, `DEEPSEEK_API_KEY=v103-gateway-mock-key\nDEEPSEEK_BASE_URL=${mock.baseURL}\n`, { mode: 0o600 });
  const port = await freePort();
  if (port === 8790) throw new Error('refusing to use live gateway port 8790');
  const BASE = `http://127.0.0.1:${port}`;
  const logFile = path.join(gRoot, 'gateway.log');
  const logFd = fs.openSync(logFile, 'w');
  const gw = spawn(process.execPath, [path.join(REPO, 'mirror-gateway/server.js')], {
    cwd: path.join(REPO, 'mirror-gateway'),
    env: {
      ...process.env,
      MIRROR_PORT: String(port),
      MIRROR_HOST: '127.0.0.1',
      MIRROR_DATA_DIR: gData,
      MIRROR_WORKSPACES_ROOT: gWorkspaces,
      MIRROR_DSH_HOME: gHome,
      MIRROR_DSH_BIN: RUNTIME_BIN,
      MIRROR_MODEL_ENV: gModelEnv,
      MIRROR_DSH_SANDBOX: 'off',
      MIRROR_AUTO_GRADE: '0',
      MIRROR_DOCS_MCP: 'off',
      WEB_ROOT: path.join(REPO, 'web'),
    },
    stdio: ['ignore', logFd, logFd],
  });
  let gwExit = null;
  gw.on('exit', (code) => { gwExit = code; });
  const user = 'v103user';
  const conv = 'conv-v103-subagent';
  async function api(method, urlPath, body, headers = {}) {
    const res = await fetch(`${BASE}${urlPath}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-user-id': user, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    return { status: res.status, json };
  }
  let ws = null;
  try {
    const up = await waitFor(async () => {
      try {
        const res = await fetch(`${BASE}/api/cases`);
        return res.status === 200;
      } catch { return false; }
    }, 20000, 150);
    check('gateway: isolated temp gateway booted', Boolean(up), `port=${port}`);
    if (up) {
      // Pre-create the conversation workspace + file the child will read.
      const wsDir = path.join(gWorkspaces, 'default', user, conv);
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'report.txt'), 'Report body: cinema opens at 9am.\n');

      const control = await api('POST', '/api/mirror/sandbox/control', { conversationId: conv });
      check('gateway: control WS token issued',
        control.status === 200 && Boolean(control.json?.token) && Boolean(control.json?.wsPath),
        `status=${control.status} body=${JSON.stringify(control.json).slice(0, 160)}`);
      const wsMessages = [];
      if (control.json?.token && WebSocket) {
        ws = new WebSocket(`ws://127.0.0.1:${port}${control.json.wsPath}`, {
          headers: {
            Origin: 'http://127.0.0.1:8790',
            Authorization: `Bearer ${control.json.token}`,
          },
        });
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('control WS open timeout')), 10000);
          ws.once('open', () => { clearTimeout(t); resolve(); });
          ws.once('error', (err) => { clearTimeout(t); reject(err); });
        });
        ws.on('message', (raw) => {
          try { wsMessages.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
        });
        const hello = await waitFor(() => wsMessages.find((m) => m.type === 'hello') || null, 8000, 50);
        check('gateway: control WS hello received', Boolean(hello));
      }

      const task = await api('POST', '/api/mirror/tasks', {
        prompt: 'Please delegate reading report.txt to a subagent and report the summary.',
        conversationId: conv,
        sandboxMode: 'auto',
      });
      check('gateway: task created', task.status === 202 && Boolean(task.json?.taskId),
        `status=${task.status} body=${JSON.stringify(task.json).slice(0, 220)}`);
      const taskId = task.json?.taskId;
      if (taskId) {
        const done = await waitFor(async () => {
          const r = await api('GET', `/api/mirror/tasks?conversationId=${conv}`);
          const found = (r.json?.tasks || []).find((t) => t.taskId === taskId);
          return found && ['done', 'error', 'failed', 'cancelled'].includes(found.status) ? found : null;
        }, 60000, 200);
        check('gateway: real DSH subagent task finished done',
          done?.status === 'done' && String(done.finalText || '').includes('MAIN_FINAL'),
          `status=${done?.status} error=${done?.error || ''} final=${String(done?.finalText || '').slice(0, 120)}`);

        const subWs = wsMessages.filter((m) => m.type === 'subagent');
        const finishedWs = await waitFor(
          () => wsMessages.find((m) => m.type === 'subagent' && m.phase === 'finished') || null,
          8000, 50,
        );
        check('gateway: control WS received subagent started/tool_call/tool_result/finished',
          subWs.some((m) => m.phase === 'started')
          && subWs.some((m) => m.phase === 'event' && m.eventType === 'tool_call' && m.tool === 'read')
          && subWs.some((m) => m.phase === 'event' && m.eventType === 'tool_result' && m.status === 'done')
          && Boolean(finishedWs),
          JSON.stringify(subWs.slice(0, 3)).slice(0, 400));
        check('gateway: subagent WS events carry task/conversation/trace filtering fields',
          subWs.length > 0 && subWs.every((m) => m.taskId === taskId && m.conversationId === conv && Boolean(m.subagentId))
          && subWs.some((m) => typeof m.taskTraceId === 'string' && m.taskTraceId.length > 0),
          JSON.stringify(subWs[0]).slice(0, 300));
        check('gateway: WS subagent event carries name/description from catalog+descriptor',
          subWs.some((m) => m.subagentName === 'reader' && m.description === 'Inspect the local file'));

        const traceRes = await api('GET', `/api/mirror/tasks/${encodeURIComponent(taskId)}/trace`);
        check('gateway: GET task trace returns 200', traceRes.status === 200 && traceRes.json?.ok === true,
          `status=${traceRes.status} body=${JSON.stringify(traceRes.json).slice(0, 200)}`);
        const spans = Array.isArray(traceRes.json?.spans) ? traceRes.json.spans : [];
        const subSpans = spans.filter((s) => s.subagent);
        const childId = subWs.find((m) => m.subagentId)?.subagentId || '';
        check('gateway: trace contains subagent.start/tool_call/tool_result/finish spans',
          subSpans.some((s) => s.name === 'subagent.start' && s.subagent.id === childId && s.subagent.label === '01')
          && subSpans.some((s) => s.name === 'subagent.tool_call' && s.subagent.id === childId && s.attrs.tool === 'read')
          && subSpans.some((s) => s.name === 'subagent.tool_result' && s.subagent.id === childId && s.attrs.callId === 'c1' && s.status === 'ok')
          && subSpans.some((s) => s.name === 'subagent.finish' && s.subagent.id === childId && s.attrs.stopReason === 'completed'),
          subSpans.map((s) => `${s.name}:${s.subagent?.label}:${s.attrs?.tool || s.attrs?.stopReason || ''}`).join(','));
        check('gateway: trace subagent span shape has id/name/description/index',
          subSpans.length > 0 && subSpans.every((s) => s.subagent.id === childId
            && s.subagent.name === 'reader' && s.subagent.description === 'Inspect the local file'
            && Number.isInteger(s.subagent.index)));
        const mainCall = spans.find((s) => s.name === 'tool_call' && s.attrs.tool === 'subagent');
        check('gateway: trace main subagent tool_call linked with bounded attrs',
          mainCall && mainCall.attrs.subagentId === childId && mainCall.attrs.subagentName === 'reader'
          && mainCall.attrs.description === 'Inspect the local file'
          && typeof mainCall.attrs.promptPreview === 'string' && mainCall.attrs.promptPreview.length <= 300,
          JSON.stringify(mainCall?.attrs));
      }
    }
  } catch (error) {
    check('gateway: harness completed', false, error?.message || String(error));
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { gw.kill('SIGTERM'); } catch { /* ignore */ }
    const exited = await waitFor(() => gwExit !== null, 5000, 100);
    if (!exited) { try { gw.kill('SIGKILL'); } catch { /* ignore */ } }
    await mock.close();
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    if (failed > 0) {
      try {
        const log = fs.readFileSync(logFile, 'utf8');
        console.error('\n--- temp gateway log tail ---\n' + log.split('\n').slice(-40).join('\n'));
      } catch { /* ignore */ }
    }
  }
}

// ===========================================================================
// Summary
// ===========================================================================
for (const fn of cleanupFns.reverse()) {
  try { fn(); } catch { /* ignore */ }
}
try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }

console.log(`\n=== v103-subagent-trace summary: ${checks - failed}/${checks} checks passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
