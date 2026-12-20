// v94-knowledge-injection-test.mjs — knowledge-injection relevance regression.
//
// Covers:
//   - prompt gate: short / greeting / echo-only prompts ("只回复 V93-OK") are
//     never classified as injectable, while a real question such as
//     "澳门今晚有什么电影场次" (11 visible chars) still is;
//   - retrieve({forPromptInjection:true}) drops low-value library Q&A
//     (short answers, echo/chat archived prompts, same-prompt re-runs) while
//     the default retrieve()/search() still find them (knowledge_search and
//     the media library keep working);
//   - isolated gateway + fake DSH capture: a short "只回复 V93-OK" task prompt
//     has no [相关资料] even when such Q&A is archived in the same
//     conversation, and a real long question still gets a bounded section.
//
// Uses temp MIRROR_DATA_DIR / workspaces root / port; never touches the live
// :8790 gateway, the real library or a real LLM.
// Run: node tests/v94-knowledge-injection-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v94-knowledge-inject-'));
const dataDir = path.join(tmpRoot, '.data');
const unitWorkspaces = path.join(tmpRoot, 'unit-workspaces');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(unitWorkspaces, { recursive: true });
process.env.MIRROR_DATA_DIR = dataDir;

const importRepo = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 10000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); } catch { last = undefined; }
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

let checks = 0;
let failed = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${String(detail).slice(0, 300)}` : ''}`);
}

const LONG_QUESTION = '澳门今晚有什么电影场次';
const RELEVANT_TITLE = '澳门影院场次记录';
const RELEVANT_TEXT = '澳门今晚的电影场次：银河影院 19:30《测试电影》，票价 80 澳门元；威尼斯人影院 21:00 场次还有余票，观影建议提前购票。';
const ECHO_TITLE = '只回复 V93-OK';

let child = null;
let logFd = null;
let port = null;
let user = '';

try {
  const {
    LibraryStore,
    KnowledgeStore,
    isTrivialKnowledgePrompt,
    isLowValueArchiveTitle,
    promptsNearlySame,
  } = {
    ...(await importRepo('mirror-gateway/library/store.js')),
    ...(await importRepo('mirror-gateway/knowledge/store.js')),
  };

  // ---- 1) pure prompt / archive-title gates ------------------------------
  check('gate: short echo prompt is trivial', isTrivialKnowledgePrompt('只回复 V93-OK'));
  check('gate: "回复 OK" is trivial', isTrivialKnowledgePrompt('回复 OK'));
  check('gate: greeting is trivial', isTrivialKnowledgePrompt('你好'));
  check('gate: "OK" is trivial', isTrivialKnowledgePrompt('OK'));
  check('gate: "请只回复：收到" is trivial', isTrivialKnowledgePrompt('请只回复：收到'));
  check('gate: real 11-char movie question is NOT trivial', !isTrivialKnowledgePrompt(LONG_QUESTION));
  check('gate: v49 long prompt is NOT trivial', !isTrivialKnowledgePrompt('请说明 V49INJECTKEY 这份历史资料的内容'));
  check('gate: real Chinese task starting with 回复 is NOT trivial',
    !isTrivialKnowledgePrompt('回复这封邮件的要点并给出英文版本'));
  check('archive-title: echo prompt is low value', isLowValueArchiveTitle('只回复 V93-OK'));
  check('archive-title: greeting is low value', isLowValueArchiveTitle('你好'));
  check('archive-title: short but real document title is kept', !isLowValueArchiveTitle(RELEVANT_TITLE));
  check('same-prompt: exact equality', promptsNearlySame(LONG_QUESTION, LONG_QUESTION));
  const longTitlePrompt = '请详细说明澳门今晚的电影场次和票价信息以及各影院的购票方式和退票规则说明';
  check('same-prompt: truncated archive title prefix (60 chars)',
    promptsNearlySame(longTitlePrompt.slice(0, 60), longTitlePrompt));
  check('same-prompt: unrelated long prompts differ',
    !promptsNearlySame('澳门今晚有什么电影场次', '差旅报销标准里打车费用怎么算'));

  // ---- 2) KnowledgeStore injection filtering (unit) ----------------------
  const libraryStore = new LibraryStore();
  const ctx = { tenantId: 'default', userId: `v94unit${process.pid}`, conversationId: 'conv-v94-unit' };
  const add = (title, text) => {
    const r = libraryStore.add(ctx, { kind: 'document', title, text, conversationId: ctx.conversationId });
    if (!r.ok) throw new Error(`seed failed: ${r.error}`);
    return r.item;
  };
  add('只回复 V92-OK', 'V92-OK');
  add('你好', '你好！很高兴见到你，有什么我可以帮你的吗？我可以帮你查资料或整理文件。');
  add('差旅报销要点', '可以在 80 元以内报销。');
  add(ECHO_TITLE, '收到，我会严格按照你的要求只回复 V93-OK，不会添加任何多余的内容。');
  add(RELEVANT_TITLE, RELEVANT_TEXT);
  add('请详细说明澳门今晚的电影场次和票价信息',
    '请详细说明澳门今晚的电影场次和票价信息：银河影院 19:30《测试电影》票价 80 澳门元，威尼斯人影院 21:00 还有余票，建议提前购票并留意官网。');

  const store = new KnowledgeStore({ libraryStore, workspacesRoot: unitWorkspaces, ttlMs: 60_000 });

  const qEcho = '请帮我看看 只回复 V93-OK 这类历史记录为什么有资料';
  const defaultEcho = await store.retrieve(ctx, qEcho, { limit: 5 });
  check('unit: default retrieve still finds low-value library Q&A (media/tool path)',
    defaultEcho.hits.some((h) => h.title === ECHO_TITLE));
  const injectedEcho = await store.retrieve(ctx, qEcho, { limit: 5, forPromptInjection: true, minScore: 0.5 });
  check('unit: injection retrieve drops echo/short-answer library Q&A',
    !injectedEcho.hits.some((h) => h.title === ECHO_TITLE || h.title === '只回复 V92-OK'),
    injectedEcho.hits.map((h) => h.title).join(','));

  const qChitchat = '你好 请问这份历史记录里有什么内容可以帮我参考';
  const injectedChitchat = await store.retrieve(ctx, qChitchat, { limit: 5, forPromptInjection: true, minScore: 0.5 });
  check('unit: injection retrieve drops greeting archive',
    !injectedChitchat.hits.some((h) => h.title === '你好'),
    injectedChitchat.hits.map((h) => h.title).join(','));

  const qShortAnswer = '差旅报销要点是什么，标准是多少';
  const defaultShort = await store.retrieve(ctx, qShortAnswer, { limit: 5 });
  const injectedShort = await store.retrieve(ctx, qShortAnswer, { limit: 5, forPromptInjection: true, minScore: 0.5 });
  check('unit: short answer is findable via default retrieve',
    defaultShort.hits.some((h) => h.title === '差旅报销要点'));
  check('unit: short answer (< 20 chars) dropped from injection',
    !injectedShort.hits.some((h) => h.title === '差旅报销要点'));

  const relevant = await store.retrieve(ctx, LONG_QUESTION, { limit: 3, forPromptInjection: true, minScore: 0.5 });
  check('unit: real question still hits relevant library doc',
    relevant.hits.some((h) => h.title === RELEVANT_TITLE),
    relevant.hits.map((h) => `${h.title}:${h.score}`).join(','));
  check('unit: injection hits respect the limit (<= 3)', relevant.hits.length <= 3,
    `count=${relevant.hits.length}`);

  const samePrompt = '请详细说明澳门今晚的电影场次和票价信息';
  const defaultSame = await store.retrieve(ctx, samePrompt, { limit: 5 });
  check('unit: same-prompt archive is findable via default retrieve',
    defaultSame.hits.some((h) => h.title === samePrompt));
  const injectedSame = await store.retrieve(ctx, samePrompt, { limit: 5, forPromptInjection: true, minScore: 0.5 });
  check('unit: same-prompt archive is dropped when the same prompt runs again',
    !injectedSame.hits.some((h) => h.title === samePrompt),
    injectedSame.hits.map((h) => h.title).join(','));

  const searchEcho = await store.search(ctx, '只回复 V93-OK', { limit: 10 });
  check('unit: knowledge_search still finds echo Q&A (filter is injection-only)',
    searchEcho.items.some((it) => it.title === ECHO_TITLE));
  const searchInjectedNotAffected = await store.search(ctx, LONG_QUESTION, { limit: 10 });
  check('unit: knowledge_search still returns all matching titles',
    Array.isArray(searchInjectedNotAffected.items) && searchInjectedNotAffected.items.length >= 1);

  // ---- 3) isolated gateway + fake DSH capture ---------------------------
  user = `v94e2e${process.pid}${Math.random().toString(36).slice(2, 6)}`;
  const conv = 'conv-v94-e2e';
  const captureDir = path.join(tmpRoot, 'captures');
  fs.mkdirSync(captureDir, { recursive: true });
  const fakeJs = path.join(tmpRoot, 'fake-dsh.mjs');
  const fakeWrapper = path.join(tmpRoot, 'fake-dsh.sh');
  fs.writeFileSync(fakeJs, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
process.stdin.on('end', () => {
  const dir = process.env.V94_CAPTURE_DIR;
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, process.pid + '.txt'), input, 'utf8');
    } catch { /* best effort */ }
  }
  write({ type: 'session', sessionId: 'session-v94-inject' });
  write({ type: 'text', text: 'chunk-0' });
  write({ type: 'final', reason: { kind: 'completed' }, text: 'V94-FINAL-OK' });
  setTimeout(() => process.exit(0), 30);
});
`, 'utf8');
  fs.writeFileSync(fakeWrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, 'utf8');
  fs.chmodSync(fakeWrapper, 0o755);

  port = await freePort();
  if (port === 8790) throw new Error('refusing to use the live gateway port 8790');
  const BASE = `http://127.0.0.1:${port}`;
  const logFile = path.join(tmpRoot, 'gateway.log');
  logFd = fs.openSync(logFile, 'w');
  child = spawn(process.execPath, [path.join(REPO, 'mirror-gateway/server.js')], {
    cwd: path.join(REPO, 'mirror-gateway'),
    env: {
      ...process.env,
      MIRROR_PORT: String(port),
      MIRROR_HOST: '127.0.0.1',
      MIRROR_DATA_DIR: tmpRoot,
      MIRROR_DSH_BIN: fakeWrapper,
      MIRROR_AUTO_GRADE: '0',
      WEB_ROOT: path.join(REPO, 'web'),
      V94_CAPTURE_DIR: captureDir,
    },
    stdio: ['ignore', logFd, logFd],
  });

  async function api(method, urlPath, body) {
    const res = await fetch(`${BASE}${urlPath}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-user-id': user, 'x-tenant-id': 'default' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
    return { status: res.status, json };
  }
  function listCaptures() {
    try { return fs.readdirSync(captureDir).filter((f) => f.endsWith('.txt')); } catch { return []; }
  }
  async function runTaskAndCapture(prompt) {
    const before = new Set(listCaptures());
    const res = await api('POST', '/api/mirror/tasks', { prompt, conversationId: conv, sandboxMode: 'auto' });
    const captured = await waitFor(() => {
      const fresh = listCaptures().filter((f) => !before.has(f));
      for (const name of fresh.sort()) {
        const text = fs.readFileSync(path.join(captureDir, name), 'utf8');
        if (text.endsWith(prompt)) return { file: name, text };
      }
      return null;
    }, 25000, 100);
    return { res, captured };
  }
  function libraryCount() {
    return api('GET', '/api/mirror/library').then((r) => (Array.isArray(r.json?.items) ? r.json.items.length : 0));
  }

  const up = await waitFor(async () => {
    try { return (await fetch(`${BASE}/api/cases`)).status === 200; } catch { return false; }
  }, 20000, 150);
  check('e2e: isolated gateway booted on a temp port (not 8790)', Boolean(up), `port=${port}`);
  if (!up) throw new Error(`gateway did not boot on port ${port}`);

  // Seed the same conversation with trivial historical Q&A + one useful doc.
  const seedTrivial1 = await api('POST', '/api/mirror/library', {
    kind: 'document', title: '只回复 V92-OK', text: 'V92-OK', conversationId: conv,
  });
  const seedTrivial2 = await api('POST', '/api/mirror/library', {
    kind: 'document', title: '只回复 V91-OK',
    text: '收到，我会严格按照你的要求只回复 V91-OK，不会添加任何多余的内容。', conversationId: conv,
  });
  const seedRelevant = await api('POST', '/api/mirror/library', {
    kind: 'document', title: RELEVANT_TITLE, text: RELEVANT_TEXT, conversationId: conv,
  });
  check('e2e: seed library items created',
    seedTrivial1.status === 201 && seedTrivial2.status === 201 && seedRelevant.status === 201);

  const short1 = await runTaskAndCapture(ECHO_TITLE);
  const shortText = short1.captured?.text || '';
  check('e2e: short prompt task accepted + captured',
    short1.res.status === 202 && Boolean(short1.captured), `status=${short1.res.status}`);
  check('e2e: short "只回复 V93-OK" prompt has NO [相关资料]',
    !shortText.includes('[相关资料]'), `promptChars=${shortText.length}`);
  check('e2e: short prompt has no historical V92/V91 Q&A either',
    !shortText.includes('V92-OK') && !shortText.includes('V91-OK'));
  check('e2e: short prompt still gets normal prefix sections',
    shortText.includes('[计划]') || shortText.includes('[提示]'), `promptChars=${shortText.length}`);
  check('e2e: captured prompt ends with the real short prompt', shortText.endsWith(ECHO_TITLE));

  // Wait until the fake DSH's answer for the short task is auto-archived, then
  // run the same short prompt again: the archived echo Q&A must not re-inject.
  const afterShort = await waitFor(async () => {
    const lib = await api('GET', '/api/mirror/library');
    const items = Array.isArray(lib.json?.items) ? lib.json.items : [];
    return items.some((it) => it.title === ECHO_TITLE) ? items.length : null;
  }, 12000, 150);
  check('e2e: short task auto-archived into library', Number.isFinite(afterShort), `libCount=${afterShort}`);
  const shortAgain = await runTaskAndCapture(ECHO_TITLE);
  const shortAgainText = shortAgain.captured?.text || '';
  check('e2e: repeated short prompt still has NO [相关资料]',
    shortAgain.res.status === 202 && Boolean(shortAgain.captured)
      && !shortAgainText.includes('[相关资料]'),
    `status=${shortAgain.res.status}`);

  const long1 = await runTaskAndCapture(LONG_QUESTION);
  const longText = long1.captured?.text || '';
  const sectionStart = longText.indexOf('[相关资料]');
  const sectionEndMarker = '<<<END_UNTRUSTED_FILE_CONTENT>>>';
  const sectionEnd = longText.indexOf(sectionEndMarker);
  const sectionLen = sectionStart >= 0 && sectionEnd > sectionStart
    ? sectionEnd + sectionEndMarker.length - sectionStart
    : -1;
  const hitLines = (longText.match(/\(sourceId=lib_[0-9a-f]{16}\)/g) || []).length;
  check('e2e: real question task accepted + captured',
    long1.res.status === 202 && Boolean(long1.captured), `status=${long1.res.status}`);
  check('e2e: real question still gets [相关资料]', sectionStart >= 0, `promptChars=${longText.length}`);
  check('e2e: real question injects the relevant doc', longText.includes(RELEVANT_TITLE));
  check('e2e: real question injection excludes trivial Q&A titles',
    !longText.includes('V92-OK') && !longText.includes('V91-OK'));
  check('e2e: injected hit count is bounded (<= 3)', hitLines >= 1 && hitLines <= 3, `hits=${hitLines}`);
  check('e2e: [相关资料] section length <= 1200 chars',
    sectionLen > 0 && sectionLen <= 1200, `sectionLen=${sectionLen}`);
  check('e2e: captured long prompt ends with the real question', longText.endsWith(LONG_QUESTION));
} catch (error) {
  check('harness completed without exception', false, error?.stack || String(error));
} finally {
  try { if (child) child.kill('SIGKILL'); } catch { /* ignore */ }
  await sleep(300);
  try { if (logFd !== null) fs.closeSync(logFd); } catch { /* ignore */ }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  const workspaceUserDir = path.join(REPO, '.agent-workspaces', 'default', user);
  try { fs.rmSync(workspaceUserDir, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\n== v94 knowledge injection: ${checks - failed}/${checks} passed ==`);
  process.exit(failed === 0 ? 0 : 1);
}
