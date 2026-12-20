#!/usr/bin/env node
// v101-fs-policy-test.mjs — offline regression for the always-on
// fs-observation policy (DSH built-in read-before-write/edit guard).
//
// Self-contained: temp DSH home / workspaces / data dirs, a fake DSH wrapper
// to capture argv + rendered patches, and isolated temp DSH_HOME + workspace +
// loopback mock Messages API for the real-DSH behavior checks. Never touches
// the live :8790 gateway, real DSH home, real workspaces or a real LLM.
//
// Covered:
//   - node --check agent-runner.js
//   - template content: id/name override row with disabled: false, no !!js
//   - renderFsObservationPatch: ok + content; invalid template rejected
//   - fake DSH: default run layers the fs-observation patch (0600) after the
//     browser/docs patches and before the subagent policy patch, unique paths
//   - fake DSH: MIRROR_FS_OBSERVATION=off suppresses only the fs patch;
//     browser-disabled runs still layer the fs patch
//   - fake DSH: run patch files are cleaned up after exit
//   - real DSH: --dump-config with the rendered patch shows
//     fs-observation-policy disabled: false (baseline shows disabled: true)
//   - real DSH + mock model, isolated temp home/workspace:
//       read -> external (user) save -> edit   => FS_STALE_VERSION, user file kept
//       read -> external (user) save -> write  => FS_STALE_VERSION, user file kept
//       edit without prior read                => FS_NOT_OBSERVED
//       write a new file without read          => allowed
//       same stale write WITHOUT the patch     => overwrites (proves effect)
//
// Run: node tests/v101-fs-policy-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const RUNNER = path.join(REPO, 'mirror-gateway/agent-core/agent-runner.js');
const TEMPLATE = path.join(REPO, 'mirror-gateway/agent-core/fs-observation.patch.yml');
const HEADLESS_PROFILE = path.join(REPO, 'dsh-standalone/.dsh-home/profiles/headless');
const RUNTIME_POINTER = path.join(REPO, 'dsh-standalone/.dsh-runtime.json');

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v101-fs-policy-'));
const cleanupFns = [];
// The default-run assertions require the policy on; do not inherit an
// operator's MIRROR_FS_OBSERVATION=off from the invoking shell.
const savedFsObservationEnv = process.env.MIRROR_FS_OBSERVATION;
delete process.env.MIRROR_FS_OBSERVATION;
cleanupFns.push(() => {
  if (savedFsObservationEnv === undefined) delete process.env.MIRROR_FS_OBSERVATION;
  else process.env.MIRROR_FS_OBSERVATION = savedFsObservationEnv;
});

// ===========================================================================
// 1) Static checks + template/render
// ===========================================================================
{
  const r = spawnSync(process.execPath, ['--check', RUNNER], { encoding: 'utf8' });
  check('node --check agent-runner.js', r.status === 0, r.stderr.trim());
}

{
  let text = '';
  try { text = fs.readFileSync(TEMPLATE, 'utf8'); } catch { /* missing */ }
  const body = text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  check('template: exists', text.length > 0);
  check('template: id-targeted fs-observation-policy row',
    /^- id: fs-observation-policy\s*$/m.test(body), body);
  check('template: names the DSH policy plugin',
    body.includes("name: '@deepseek-ai/dsh-fs-observation-policy'"), body);
  check('template: enables the row with disabled: false (not true)',
    /^\s+disabled:\s*false\s*$/m.test(body) && !/^\s+disabled:\s*true\s*$/m.test(body), body);
  check('template: no !!js expressions', !body.includes('!!js'));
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
fs.writeFileSync(path.join(dshHome, '.anonymous-user-id'), 'v101-fs-policy\n');
fs.writeFileSync(
  modelEnvFile,
  'DEEPSEEK_API_KEY=v101-fs-policy-model-placeholder\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n',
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
  const dir = process.env.V101_CAPTURE_DIR || '';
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
    if (/^(MUSE_|MIRROR_|DEEPSEEK_|V101_)/.test(k)) env[k] = process.env[k];
  }
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, process.pid + '.json'), JSON.stringify({ argv, env, prompt, patches }), 'utf8');
    } catch { /* best effort */ }
  }
  process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'V101_FAKE_FINAL' }) + '\\n');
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
check('runner: exports renderFsObservationPatch', typeof runner.renderFsObservationPatch === 'function');

{
  const rendered = runner.renderFsObservationPatch();
  check('render: ok', rendered.ok === true, rendered.error || '');
  if (rendered.ok) {
    const body = rendered.text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
    check('render: contains enabled fs-observation-policy row',
      /id: fs-observation-policy/.test(body)
      && /name: '@deepseek-ai\/dsh-fs-observation-policy'/.test(body)
      && /disabled:\s*false/.test(body));
    check('render: no placeholders / !!js',
      !rendered.text.includes('@@') && !body.includes('!!js'));
  }
  const missing = runner.renderFsObservationPatch({ templatePath: path.join(tmpRoot, 'nope.yml') });
  check('render: missing template -> FS_OBSERVATION_PATCH_TEMPLATE_MISSING',
    missing.ok === false && missing.error === 'FS_OBSERVATION_PATCH_TEMPLATE_MISSING', missing.error || '');
  const badPath = path.join(tmpRoot, 'bad-fs-obs.patch.yml');
  fs.writeFileSync(badPath, '- id: something-else\n  disabled: false\n');
  const bad = runner.renderFsObservationPatch({ templatePath: badPath });
  check('render: template without the enabled row -> FS_OBSERVATION_PATCH_TEMPLATE_INVALID',
    bad.ok === false && bad.error === 'FS_OBSERVATION_PATCH_TEMPLATE_INVALID', bad.error || '');
}

// ===========================================================================
// 2) Fake DSH: argv / patch layering / env off / cleanup
// ===========================================================================
async function runDirect(extra = {}, envExtra = {}) {
  const before = new Set(fs.existsSync(captureDir) ? fs.readdirSync(captureDir) : []);
  const result = await runner.runAgentTask({
    prompt: 'v101 fs policy capture',
    userId: 'v101fspolicy',
    conversationId: 'conv-v101-fsp',
    timeout: 15000,
    softDeadlineMs: 8000,
    env: { V101_CAPTURE_DIR: captureDir, ...envExtra },
    ...extra,
  });
  const captured = await waitFor(() => {
    const fresh = fs.existsSync(captureDir) ? fs.readdirSync(captureDir).filter((f) => !before.has(f)) : [];
    for (const name of fresh) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(captureDir, name), 'utf8'));
        if (String(data.prompt || '').includes('v101 fs policy capture')) return data;
      } catch { /* still flushing */ }
    }
    return null;
  }, 5000, 50);
  return { result, captured };
}
const hasRow = (p, id) => p && new RegExp(`id:\\s*${id}(\\s|$)`).test(p.text);

// Default run: browser + docs + fs-observation + subagent policy.
{
  const { result, captured } = await runDirect();
  check('runner: default direct run completes', result.ok === true, result.error || '');
  check('runner: DSH spawned with a captured argv', Boolean(captured), result.stderr || '');
  if (captured) {
    const fsPatch = captured.patches.find((p) => hasRow(p, 'fs-observation-policy'));
    const docsPatch = captured.patches.find((p) => hasRow(p, 'mcp-docs'));
    const browserPatch = captured.patches.find((p) => hasRow(p, 'mcp-browser'));
    const policyPatch = captured.patches.find((p) => p.text.includes('muse-subagent-depth-guard'));
    check('runner: default run layers the fs-observation patch', Boolean(fsPatch));
    check('runner: fs-observation patch enables the row (disabled: false)',
      Boolean(fsPatch) && /disabled:\s*false/.test(fsPatch.text), fsPatch ? fsPatch.text : '');
    check('runner: fs-observation patch filename + 0600 mode',
      Boolean(fsPatch) && /fs-observation-/.test(path.basename(fsPatch.path)) && fsPatch.mode === 0o600,
      fsPatch ? `${fsPatch.path} mode=${fsPatch.mode.toString(8)}` : 'missing');
    check('runner: default run still layers browser/docs/subagent patches',
      Boolean(browserPatch) && Boolean(docsPatch) && Boolean(policyPatch));
    const patchPaths = captured.patches.map((p) => p.path);
    check('runner: every --patch path is unique', new Set(patchPaths).size === patchPaths.length);
    // Model / model-proxy overlays may sit between the policy layers; what
    // matters is that browser < docs < fs-observation < subagent policy.
    const order = captured.patches.map((p) => (
      hasRow(p, 'mcp-browser') ? 'browser'
        : hasRow(p, 'mcp-docs') ? 'docs'
          : hasRow(p, 'fs-observation-policy') ? 'fs-observation'
            : p.text.includes('muse-subagent-depth-guard') ? 'policy' : 'other'));
    const bIdx = order.indexOf('browser');
    const dIdx = order.indexOf('docs');
    const fIdx = order.indexOf('fs-observation');
    const pIdx = order.indexOf('policy');
    check('runner: patch order browser < docs < fs-observation < subagent policy (last)',
      bIdx >= 0 && dIdx > bIdx && fIdx > dIdx && pIdx > fIdx && pIdx === order.length - 1,
      order.join(','));
    check('runner: run patches cleaned up after exit',
      captured.patches.every((p) => !fs.existsSync(p.path)));
    check('runner: DSH child env carries no gateway signing secret',
      !('MIRROR_TOKEN_SECRET' in captured.env) && !Object.values(captured.env).includes(runnerSecret));
  }
}

// Browser patch disabled: fs-observation stays.
{
  const { result, captured } = await runDirect({ extraPatchPath: '' });
  check('runner: browser-disabled run completes', result.ok === true, result.error || '');
  if (captured) {
    const fsPatch = captured.patches.find((p) => hasRow(p, 'fs-observation-policy'));
    const browserPatch = captured.patches.find((p) => hasRow(p, 'mcp-browser'));
    check('runner: fs-observation patch independent of browser patch',
      Boolean(fsPatch) && !browserPatch);
  }
}

// MIRROR_FS_OBSERVATION=off suppresses only the fs patch.
{
  process.env.MIRROR_FS_OBSERVATION = 'off';
  const { result, captured } = await runDirect();
  delete process.env.MIRROR_FS_OBSERVATION;
  check('runner: MIRROR_FS_OBSERVATION=off run completes', result.ok === true, result.error || '');
  if (captured) {
    const fsPatch = captured.patches.find((p) => hasRow(p, 'fs-observation-policy'));
    const docsPatch = captured.patches.find((p) => hasRow(p, 'mcp-docs'));
    const browserPatch = captured.patches.find((p) => hasRow(p, 'mcp-browser'));
    const policyPatch = captured.patches.find((p) => p.text.includes('muse-subagent-depth-guard'));
    check('runner: MIRROR_FS_OBSERVATION=off suppresses only the fs patch',
      !fsPatch && Boolean(docsPatch) && Boolean(browserPatch) && Boolean(policyPatch));
  }
}

// ===========================================================================
// 3) Real DSH: isolated temp DSH_HOME + workspace + mock Messages model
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

function prepareRealHome() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, 'real-'));
  const home = path.join(tmp, 'dsh-home');
  const workspace = path.join(tmp, 'ws');
  fs.mkdirSync(path.join(home, 'profiles'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.cpSync(HEADLESS_PROFILE, path.join(home, 'profiles/headless'), { recursive: true });
  // Isolated user layer: only the default model route; baseURL/key come from
  // env so the mock server is used. Never reads the live DSH home's settings.
  fs.writeFileSync(path.join(home, 'cordis.patch.yml'), [
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official',
    '    model: mock-model',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(home, '.anonymous-user-id'), 'v101-fs-policy\n');
  return { tmp, home, workspace };
}

function toolResultEvent(events, callId) {
  return events.find((e) => e.type === 'tool_result' && e.callId === callId) || null;
}

async function runRealDsh({ mode, policy }) {
  const env = prepareRealHome();
  const docPath = path.join(env.workspace, 'doc.md');
  const newPath = path.join(env.workspace, 'new.md');
  fs.writeFileSync(docPath, 'original line\nsecond line\n');
  let agentStep = 0;
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const isAgent = tools.length > 0;
      if (isAgent) agentStep += 1;
      requests.push({ isAgent, agentStep, toolNames: tools.map((t) => t.name) });
      // Session-title generation also calls /v1/messages; answer it plainly.
      if (!isAgent) return sendSse(res, [{ type: 'text', text: 'title' }]);
      if (mode === 'create-new') {
        if (agentStep === 1) return sendSse(res, [{ type: 'tool_use', id: 't1', name: 'write', input: { file_path: 'new.md', content: 'hello new\n' } }]);
        return sendSse(res, [{ type: 'text', text: 'FINAL' }]);
      }
      if (mode === 'no-read-edit') {
        if (agentStep === 1) return sendSse(res, [{ type: 'tool_use', id: 't1', name: 'edit', input: { file_path: 'doc.md', old_string: 'original line', new_string: 'AI line' } }]);
        return sendSse(res, [{ type: 'text', text: 'FINAL' }]);
      }
      if (agentStep === 1) {
        return sendSse(res, [{ type: 'tool_use', id: 't1', name: 'read', input: { file_path: 'doc.md' } }]);
      }
      if (agentStep === 2) {
        // Simulate the user saving the file after the AI's read and before the
        // AI's write/edit tool call is issued.
        fs.writeFileSync(docPath, 'USER SAVED line\nsecond line\n');
        if (mode === 'stale-edit') {
          return sendSse(res, [{ type: 'tool_use', id: 't2', name: 'edit', input: { file_path: 'doc.md', old_string: 'original line', new_string: 'AI line' } }]);
        }
        return sendSse(res, [{ type: 'tool_use', id: 't2', name: 'write', input: { file_path: 'doc.md', content: 'AI overwrite\n' } }]);
      }
      // Any later step (e.g. title/compaction) just finishes the turn.
      return sendSse(res, [{ type: 'text', text: 'FINAL' }]);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const patches = [];
  if (policy) {
    const rendered = runner.renderFsObservationPatch();
    if (!rendered.ok) throw new Error(rendered.error);
    const patchPath = path.join(env.tmp, 'fs-observation.patch.yml');
    fs.writeFileSync(patchPath, rendered.text, { mode: 0o600 });
    patches.push('--patch', patchPath);
  }
  const args = [...patches, '--profile', 'headless', '--json', '--permission-mode', 'danger-full-access', '-'];
  const child = spawn(RUNTIME_BIN, args, {
    cwd: env.workspace,
    env: {
      ...process.env,
      DSH_HOME: env.home,
      DEEPSEEK_API_KEY: 'mock-key',
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}/v1`,
      HOME: env.tmp,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const timeout = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 30000);
  child.stdin.end('please edit the file');
  const code = await new Promise((resolve) => child.on('exit', resolve));
  clearTimeout(timeout);
  try { server.close(); } catch { /* ignore */ }
  const events = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* non-JSON line */ }
  }
  const result = {
    code,
    events,
    requests,
    stdout,
    stderr,
    docContent: fs.readFileSync(docPath, 'utf8'),
    newExists: fs.existsSync(newPath),
    newContent: fs.existsSync(newPath) ? fs.readFileSync(newPath, 'utf8') : null,
  };
  try { fs.rmSync(env.tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  return result;
}

if (runtimeAvailable) {
  // --dump-config proves the rendered overlay flips the base row.
  {
    const env = prepareRealHome();
    const rendered = runner.renderFsObservationPatch();
    const patchPath = path.join(env.tmp, 'fs-observation.patch.yml');
    fs.writeFileSync(patchPath, rendered.text, { mode: 0o600 });
    const dump = spawnSync(RUNTIME_BIN, ['--profile', 'headless', '--patch', patchPath, '--dump-config'], {
      cwd: env.workspace,
      env: { ...process.env, DSH_HOME: env.home, HOME: env.tmp },
      encoding: 'utf8',
      timeout: 30000,
    });
    const out = String(dump.stdout || '');
    const idx = out.indexOf('- id: fs-observation-policy');
    const near = idx >= 0 ? out.slice(idx, idx + 200) : '';
    check('real DSH: --dump-config with rendered patch exits 0', dump.status === 0, String(dump.stderr || '').slice(0, 300));
    check('real DSH: composed config shows fs-observation-policy disabled: false',
      idx >= 0 && /disabled:\s*false/.test(near) && !/disabled:\s*true/.test(near), near);
    const base = spawnSync(RUNTIME_BIN, ['--profile', 'headless', '--dump-config'], {
      cwd: env.workspace,
      env: { ...process.env, DSH_HOME: env.home, HOME: env.tmp },
      encoding: 'utf8',
      timeout: 30000,
    });
    const baseOut = String(base.stdout || '');
    const bIdx = baseOut.indexOf('- id: fs-observation-policy');
    const bNear = bIdx >= 0 ? baseOut.slice(bIdx, bIdx + 200) : '';
    check('real DSH: baseline composed config shows fs-observation-policy disabled: true',
      base.status === 0 && bIdx >= 0 && /disabled:\s*true/.test(bNear), bNear);
    try { fs.rmSync(env.tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  {
    const r = await runRealDsh({ mode: 'stale-edit', policy: true });
    const tr = toolResultEvent(r.events, 't2');
    check('real DSH: stale edit run exits 0 with final event',
      r.code === 0 && r.events.some((e) => e.type === 'final'), `code=${r.code} stderr=${r.stderr.slice(0, 200)}`);
    check('real DSH: edit after external save -> FS_STALE_VERSION',
      Boolean(tr) && tr.error?.code === 'FS_STALE_VERSION'
      && /re-read the file, then retry/.test(String(tr.result || '')),
      tr ? `${tr.error?.code} ${String(tr.result || '').slice(0, 160)}` : 'no tool_result t2');
    check('real DSH: stale edit did not overwrite the user save',
      r.docContent === 'USER SAVED line\nsecond line\n', JSON.stringify(r.docContent));
    check('real DSH: policy keeps read/write/edit tools registered',
      r.requests.some((q) => q.isAgent && q.toolNames.includes('read') && q.toolNames.includes('write') && q.toolNames.includes('edit')));
  }

  {
    const r = await runRealDsh({ mode: 'stale-write', policy: true });
    const tr = toolResultEvent(r.events, 't2');
    check('real DSH: write after external save -> FS_STALE_VERSION',
      r.code === 0 && Boolean(tr) && tr.error?.code === 'FS_STALE_VERSION'
      && /re-read the file, then retry/.test(String(tr.result || '')),
      tr ? `${tr.error?.code} ${String(tr.result || '').slice(0, 160)}` : 'no tool_result t2');
    check('real DSH: stale write did not overwrite the user save',
      r.docContent === 'USER SAVED line\nsecond line\n', JSON.stringify(r.docContent));
  }

  {
    const r = await runRealDsh({ mode: 'no-read-edit', policy: true });
    const tr = toolResultEvent(r.events, 't1');
    check('real DSH: edit without prior read -> FS_NOT_OBSERVED',
      r.code === 0 && Boolean(tr) && tr.error?.code === 'FS_NOT_OBSERVED'
      && /file has not been read/.test(String(tr.result || '')),
      tr ? `${tr.error?.code} ${String(tr.result || '').slice(0, 160)}` : 'no tool_result t1');
    check('real DSH: unread edit left the file untouched',
      r.docContent === 'original line\nsecond line\n', JSON.stringify(r.docContent));
  }

  {
    const r = await runRealDsh({ mode: 'create-new', policy: true });
    const tr = toolResultEvent(r.events, 't1');
    check('real DSH: write of a new file without prior read is allowed',
      r.code === 0 && Boolean(tr) && tr.status === 'completed' && r.newExists && r.newContent === 'hello new\n',
      tr ? `${tr.status} ${String(tr.result || '').slice(0, 120)}` : 'no tool_result t1');
  }

  {
    const r = await runRealDsh({ mode: 'stale-write', policy: false });
    const tr = toolResultEvent(r.events, 't2');
    check('real DSH: without the patch the same stale write overwrites (control)',
      r.code === 0 && Boolean(tr) && tr.status === 'completed' && r.docContent === 'AI overwrite\n',
      tr ? `${tr.status} content=${JSON.stringify(r.docContent)}` : 'no tool_result t2');
  }
}

// ===========================================================================
// Summary
// ===========================================================================
for (const fn of cleanupFns.reverse()) {
  try { fn(); } catch { /* ignore */ }
}
try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }

console.log(`\n=== v101-fs-policy summary: ${checks - failed}/${checks} checks passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
