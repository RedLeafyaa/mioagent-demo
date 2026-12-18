// v50 offline test for page revision + refs + STALE_REF protection + browser_find
// + incremental locate.
//
// Part A: global page-locator expressions + gateway action functions against a
//         real headless Chromium on static data: URLs (no network, no 8790).
// Part B: MCP browser server over stdio against a fake gateway (no Chromium).
//
// Run: node tests/v50-ref-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { CdpClient } from '../mirror-gateway/cdp-client.js';
import {
  runLocateAction,
  runFindAction,
  runClickAction,
  runFillAction,
} from '../mirror-gateway/page-locator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const MCP_SERVER = path.join(REPO, 'dsh-standalone/mcp-browser/server.js');

const results = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Part A: page locator against a real offline Chromium
// ---------------------------------------------------------------------------

const PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>v50 ref fixture</title>
<style>
  body { margin: 0; font-family: sans-serif; }
  button { width: 120px; height: 36px; margin: 2px; }
</style></head>
<body>
  <button id="buy">立即购票</button>
  <button id="submit">提交</button>
  <label for="email">邮箱</label>
  <input id="email" name="email" placeholder="请输入邮箱" style="width:200px;height:30px">
  <div id="state">state:none</div>
  <div id="extra"></div>
  <script>
    var stateEl = document.getElementById('state');
    document.getElementById('buy').addEventListener('click', function () {
      stateEl.textContent = 'clicked:buy';
    });
    document.getElementById('submit').addEventListener('click', function () {
      stateEl.textContent = 'clicked:submit';
    });
    document.getElementById('email').addEventListener('input', function (e) {
      stateEl.textContent = 'email:' + e.target.value;
    });
    window.__addDynamic = function (label) {
      var b = document.createElement('button');
      b.id = 'dyn' + Math.random().toString(36).slice(2, 7);
      b.textContent = label;
      b.addEventListener('click', function () { stateEl.textContent = 'clicked:dyn'; });
      document.getElementById('extra').appendChild(b);
      return b.id;
    };
  </script>
</body></html>`;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/home/aoi/chrome-install/opt/google/chrome/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME_PATH = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function evalValue(cdp, expression) {
  const response = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
  }, { timeoutMs: 15000 });
  if (response?.exceptionDetails) {
    throw new Error(`evaluate failed: ${response.exceptionDetails.exception?.description || response.exceptionDetails.text}`);
  }
  return response?.result?.value;
}

async function loadHtml(cdp, html) {
  let loaded = false;
  const onLoad = () => { loaded = true; };
  cdp.on('Page.loadEventFired', onLoad);
  const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  await cdp.send('Page.navigate', { url }, { timeoutMs: 10000 });
  const started = Date.now();
  while (!loaded && Date.now() - started < 5000) await sleep(30);
  cdp.off('Page.loadEventFired', onLoad);
  await sleep(120);
}

async function runChromePart() {
  if (!CHROME_PATH) {
    console.log('SKIP chrome part: no Chromium binary found (set CHROME_PATH)');
    return;
  }
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v50-ref-chrome-'));
  const port = await freePort();
  const chrome = spawn(CHROME_PATH, [
    '--headless=new',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--window-size=1280,800',
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeStderr = '';
  chrome.stderr.on('data', (chunk) => { chromeStderr += chunk; });

  let cdp = null;
  try {
    let pageTarget = null;
    const started = Date.now();
    while (!pageTarget && Date.now() - started < 12000) {
      if (chrome.exitCode !== null) {
        throw new Error(`Chromium exited early (${chrome.exitCode}): ${chromeStderr.slice(0, 500)}`);
      }
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        pageTarget = Array.isArray(list)
          ? list.find((target) => target.type === 'page' && target.webSocketDebuggerUrl)
          : null;
      } catch {
        // not ready yet
      }
      if (!pageTarget) await sleep(100);
    }
    if (!pageTarget) throw new Error(`Chromium did not expose a page target: ${chromeStderr.slice(0, 500)}`);

    cdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl, { timeoutMs: 8000 });
    await cdp.send('Page.enable', {}, { timeoutMs: 5000 });
    await loadHtml(cdp, PAGE_HTML);

    const state = () => evalValue(cdp, "document.getElementById('state').textContent");
    const session = {};

    // ---- locate: ref + revision ----------------------------------------
    const located = await runLocateAction(cdp, { session, limit: 80 });
    session.viewport = located.viewport;
    const elements = Array.isArray(located.elements) ? located.elements : [];
    check('locate: returns ok + revision + page', located.ok === true
      && Number.isInteger(located.revision) && located.revision >= 1
      && located.page?.title === 'v50 ref fixture',
    JSON.stringify({ revision: located.revision, page: located.page }));
    check('locate: every candidate has a unique eN ref', elements.length >= 4
      && elements.every((el) => /^e[0-9]+$/.test(el.ref || ''))
      && new Set(elements.map((el) => el.ref)).size === elements.length,
    elements.map((el) => `${el.ref}:${el.text}`).join(','));
    const buy = elements.find((el) => el.text === '立即购票');
    const submit = elements.find((el) => el.text === '提交');
    const email = elements.find((el) => el.tag === 'input' && el.name === 'email');
    check('locate: buy/submit/email carry refs + selectors', Boolean(buy?.ref) && Boolean(submit?.ref)
      && Boolean(email?.ref) && buy.selector === '#buy' && email.selector === '#email');

    // ---- click by ref (valid revision) ---------------------------------
    const clickRef = await runClickAction(cdp, session, {
      type: 'click', ref: buy.ref, revision: located.revision,
    });
    check('click ref: succeeds with matching revision and clicks the right element',
      clickRef.ok === true && clickRef.clicked === true && clickRef.by === 'ref'
        && clickRef.ref === buy.ref && await state() === 'clicked:buy',
      JSON.stringify({ error: clickRef.error, message: clickRef.message, state: await state() }));

    // ---- fill by ref (valid revision) -----------------------------------
    await evalValue(cdp, "document.getElementById('state').textContent = 'before-fill'");
    const secret = 'ref-secret@test';
    const fillRef = await runFillAction(cdp, session, {
      type: 'fill', ref: email.ref, revision: located.revision, text: secret,
    });
    check('fill ref: succeeds with matching revision and updates the input',
      fillRef.ok === true && fillRef.filled === true && fillRef.by === 'ref'
        && fillRef.ref === email.ref && await state() === `email:${secret}`
        && !JSON.stringify(fillRef).includes(secret),
      JSON.stringify({ error: fillRef.error, state: await state() }));

    // ---- second locate: revision increments, refs stay stable -----------
    const located2 = await runLocateAction(cdp, { session, limit: 80 });
    const buy2 = located2.elements.find((el) => el.ref === buy.ref);
    check('locate: revision increments on each locate and same DOM element keeps ref',
      located2.revision === located.revision + 1 && Boolean(buy2) && buy2.changed === false,
      JSON.stringify({ r1: located.revision, r2: located2.revision, changed: buy2?.changed }));

    // ---- old revision must be rejected ----------------------------------
    await evalValue(cdp, "document.getElementById('state').textContent = 'before-stale-rev'");
    const staleRevClick = await runClickAction(cdp, session, {
      type: 'click', ref: buy.ref, revision: located.revision,
    });
    check('click ref: old revision -> STALE_REF, no click, tells to re-locate',
      staleRevClick.ok === false && staleRevClick.error === 'STALE_REF'
        && String(staleRevClick.message).includes('STALE_REF')
        && String(staleRevClick.message).includes('请重新 browser_locate')
        && await state() === 'before-stale-rev',
      JSON.stringify({ error: staleRevClick.error, message: staleRevClick.message, state: await state() }));
    const staleRevFill = await runFillAction(cdp, session, {
      type: 'fill', ref: email.ref, revision: located.revision, text: 'must-not-write',
    });
    const emailValAfterStaleRev = await evalValue(cdp, "document.getElementById('email').value");
    check('fill ref: old revision -> STALE_REF and value unchanged',
      staleRevFill.ok === false && staleRevFill.error === 'STALE_REF'
        && String(staleRevFill.message).includes('请重新 browser_locate')
        && emailValAfterStaleRev === secret,
      JSON.stringify({ error: staleRevFill.error, value: emailValAfterStaleRev }));

    // ---- current revision still works -----------------------------------
    await evalValue(cdp, "document.getElementById('state').textContent = 'before-ok2'");
    const clickRef2 = await runClickAction(cdp, session, {
      type: 'click', ref: buy.ref, revision: located2.revision,
    });
    check('click ref: refreshed revision works', clickRef2.ok === true && await state() === 'clicked:buy',
      JSON.stringify({ error: clickRef2.error, state: await state() }));

    // ---- DOM change without a new locate -> STALE_REF (signature) -------
    const located3 = await runLocateAction(cdp, { session, limit: 80 });
    await evalValue(cdp, "document.getElementById('state').textContent = 'before-dom-change'");
    await evalValue(cdp, "window.__addDynamic('动态按钮')");
    const staleDomClick = await runClickAction(cdp, session, {
      type: 'click', ref: buy.ref, revision: located3.revision,
    });
    check('click ref: DOM changed between locate and click -> STALE_REF and no click',
      staleDomClick.ok === false && staleDomClick.error === 'STALE_REF'
        && String(staleDomClick.message).includes('请重新 browser_locate')
        && await state() === 'before-dom-change',
      JSON.stringify({ error: staleDomClick.error, message: staleDomClick.message, state: await state() }));

    // ---- incremental locate: only added/changed after since -------------
    const inc = await runLocateAction(cdp, { session, limit: 80, since: located3.revision });
    check('locate: since=<prev revision> returns only added/changed elements',
      inc.ok === true && inc.incremental === true && inc.baseRevision === located3.revision
        && inc.revision === located3.revision + 1
        && inc.elements.length === 1 && inc.elements[0].text === '动态按钮'
        && inc.elements[0].changed === true && inc.elements[0].added === true
        && inc.unchanged >= 3,
      JSON.stringify({ revision: inc.revision, total: inc.total, unchanged: inc.unchanged,
        elements: inc.elements.map((el) => `${el.ref}:${el.text}:changed=${el.changed}`) }));

    const located4 = await runLocateAction(cdp, { session, limit: 80 });
    const incNoChange = await runLocateAction(cdp, { session, limit: 80, incremental: true });
    check('locate: incremental with no DOM change returns empty list + unchanged count',
      incNoChange.incremental === true && incNoChange.elements.length === 0
        && incNoChange.changed === 0 && incNoChange.unchanged === located4.elements.length
        && incNoChange.revision === located4.revision + 1,
      JSON.stringify({ unchanged: incNoChange.unchanged, revision: incNoChange.revision }));

    // ---- removed element: ref is stale ----------------------------------
    const beforeRemove = await runLocateAction(cdp, { session, limit: 80 });
    await evalValue(cdp, "document.getElementById('state').textContent = 'before-removed'; document.getElementById('buy').remove()");
    const staleRemoved = await runClickAction(cdp, session, {
      type: 'click', ref: buy.ref, revision: beforeRemove.revision,
    });
    check('click ref: element removed after locate -> STALE_REF and no click',
      staleRemoved.ok === false && staleRemoved.error === 'STALE_REF'
        && String(staleRemoved.message).includes('请重新 browser_locate')
        && await state() === 'before-removed',
      JSON.stringify({ error: staleRemoved.error, state: await state() }));

    // ---- fill stale after DOM mutation ----------------------------------
    const beforeFillStale = await runLocateAction(cdp, { session, limit: 80 });
    const email2 = beforeFillStale.elements.find((el) => el.tag === 'input' && el.name === 'email');
    await evalValue(cdp,
      "document.getElementById('state').textContent = 'before-fill-stale';"
      + "document.getElementById('extra').appendChild(Object.assign(document.createElement('button'), { textContent: '又一个新按钮' }));");
    const fillStale = await runFillAction(cdp, session, {
      type: 'fill', ref: email2.ref, revision: beforeFillStale.revision, text: 'should-not-write',
    });
    const emailVal = await evalValue(cdp, "document.getElementById('email').value");
    check('fill ref: DOM changed before fill -> STALE_REF and value unchanged',
      fillStale.ok === false && fillStale.error === 'STALE_REF'
        && String(fillStale.message).includes('请重新 browser_locate')
        && emailVal === secret && await state() === 'before-fill-stale',
      JSON.stringify({ error: fillStale.error, value: emailVal }));

    // ---- browser_find (query-only) --------------------------------------
    const beforeFind = await runLocateAction(cdp, { session, limit: 80 });
    await evalValue(cdp, "document.getElementById('state').textContent = 'before-find'");
    const findText = await runFindAction(cdp, { session, text: '提交' });
    check('find: text returns only matching candidates with refs + revision',
      findText.ok === true && Number.isInteger(findText.revision)
        && findText.elements.length >= 1
        && findText.elements.every((el) => /^e[0-9]+$/.test(el.ref || ''))
        && findText.elements.every((el) => [el.text, el.label, el.ariaLabel, el.name, el.placeholder]
          .some((value) => String(value || '').toLowerCase().includes('提交')))
        && findText.elements.some((el) => el.text === '提交'),
      JSON.stringify(findText.elements?.map((el) => `${el.ref}:${el.text}`)));
    check('find: does not execute any action and reuses current snapshot revision',
      await state() === 'before-find' && findText.revision === beforeFind.revision,
      JSON.stringify({ state: await state(), findRev: findText.revision, locateRev: beforeFind.revision }));

    const findRole = await runFindAction(cdp, { session, role: 'textbox' });
    check('find: role filter matches the input(s) only',
      findRole.ok === true && findRole.elements.length >= 1
        && findRole.elements.every((el) => el.role === 'textbox' || el.role === 'searchbox')
        && findRole.elements.some((el) => el.name === 'email'));
    const findLabel = await runFindAction(cdp, { session, label: '邮箱' });
    check('find: label filter matches by label', findLabel.ok === true
      && findLabel.elements.some((el) => el.name === 'email' || el.label === '邮箱'));

    const submitRef = findText.elements.find((el) => el.text === '提交');
    await evalValue(cdp, "document.getElementById('state').textContent = 'before-find-click'");
    const clickFromFind = await runClickAction(cdp, session, {
      type: 'click', ref: submitRef.ref, revision: findText.revision,
    });
    check('find ref: usable for click with the revision returned by find',
      clickFromFind.ok === true && await state() === 'clicked:submit',
      JSON.stringify({ error: clickFromFind.error, message: clickFromFind.message, state: await state() }));

    // ---- multi-session isolation ----------------------------------------
    const sessionA = { viewport: located.viewport };
    const sessionB = { viewport: located.viewport };
    const a1 = await runLocateAction(cdp, { session: sessionA, limit: 80 });
    const b1 = await runLocateAction(cdp, { session: sessionB, limit: 80 });
    check('sessions: revision counters and snapshots are isolated per session',
      a1.revision === 1 && b1.revision === 1 && a1.revision === b1.revision,
      JSON.stringify({ a: a1.revision, b: b1.revision }));
    const a2 = await runLocateAction(cdp, { session: sessionA, limit: 80 });
    const submitB = b1.elements.find((el) => el.text === '提交');
    await evalValue(cdp, "document.getElementById('state').textContent = 'before-b-click'");
    const bClick = await runClickAction(cdp, sessionB, {
      type: 'click', ref: submitB.ref, revision: b1.revision,
    });
    check('sessions: locating in session A does not invalidate session B refs',
      a2.revision === 2 && bClick.ok === true && await state() === 'clicked:submit',
      JSON.stringify({ a2: a2.revision, bClickError: bClick.error, state: await state() }));
  } catch (error) {
    check('chrome harness completed without exception', false, error?.stack || String(error));
  } finally {
    try { cdp?.close(1000, 'test done'); } catch { /* ignore */ }
    try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(150);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

await runChromePart();

// ---------------------------------------------------------------------------
// Part B: MCP browser server against a fake gateway
// ---------------------------------------------------------------------------

const actions = [];
let staleClickMode = false;
let staleFillMode = false;
const pageInfo = { url: 'https://example.test/spa', title: 'SPA 示例' };
const viewport = { width: 1280, height: 800 };

const gateway = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.method === 'POST' && /\/action$/.test(req.url || '')) {
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
    actions.push(body);
    let payload;
    if (body.type === 'locate') {
      if (body.incremental === true || body.since !== undefined) {
        payload = {
          ok: true,
          page: pageInfo,
          viewport,
          revision: 4,
          incremental: true,
          baseRevision: 3,
          unchanged: 5,
          removed: 1,
          removedRefs: ['e7'],
          elements: [{
            index: 0, ref: 'e9', tag: 'button', role: 'button', text: '新按钮', label: '',
            selector: '#new', rect: { x: 10, y: 60, width: 100, height: 40 },
            disabled: false, inViewport: true, changed: true, added: true,
          }],
          truncated: false,
        };
      } else {
        payload = {
          ok: true,
          page: pageInfo,
          viewport,
          revision: 3,
          elements: [
            {
              index: 0, ref: 'e1', tag: 'button', role: 'button', text: '立即购票', label: '',
              selector: '#buy', rect: { x: 10, y: 20, width: 100, height: 40 },
              disabled: false, inViewport: true, changed: true,
            },
            {
              index: 1, ref: 'e2', tag: 'input', role: 'textbox', text: '请输入邮箱', label: '邮箱',
              placeholder: '请输入邮箱', name: 'email', selector: '#email',
              rect: { x: 10, y: 80, width: 200, height: 30 },
              disabled: false, inViewport: true, changed: true,
            },
          ],
          truncated: false,
          changed: 2,
          unchanged: 0,
        };
      }
    } else if (body.type === 'find') {
      payload = {
        ok: true,
        page: pageInfo,
        viewport,
        revision: 3,
        elements: [{
          index: 0, ref: 'e1', tag: 'button', role: 'button', text: '提交',
          selector: '#submit', rect: { x: 10, y: 20, width: 100, height: 40 },
          disabled: false, inViewport: true,
        }],
        total: 1,
        truncated: false,
      };
    } else if (body.type === 'click' && body.ref) {
      if (staleClickMode) {
        payload = {
          ok: false,
          error: 'STALE_REF',
          message: 'STALE_REF：页面已变化，本次未执行任何点击；请重新 browser_locate 获取最新候选与 ref。',
          revision: 3,
          currentRevision: 4,
        };
      } else {
        payload = {
          ok: true,
          clicked: true,
          by: 'ref',
          ref: body.ref,
          revision: body.revision,
          element: {
            tag: 'button', role: 'button', text: '立即购票', selector: '#buy',
            rect: { x: 10, y: 20, width: 100, height: 40 },
          },
          page: pageInfo,
        };
      }
    } else if (body.type === 'click') {
      payload = {
        ok: true,
        clicked: true,
        by: body.by || 'selector',
        element: {
          tag: 'button', role: 'button',
          text: body.by === 'text' ? body.text : '按钮',
          selector: body.selector || '#buy',
          rect: { x: 10, y: 20, width: 100, height: 40 },
        },
        page: pageInfo,
      };
    } else if (body.type === 'fill' && body.ref) {
      if (staleFillMode) {
        payload = {
          ok: false,
          error: 'STALE_REF',
          message: 'STALE_REF：页面已变化，本次未执行任何填写；请重新 browser_locate 获取最新候选与 ref。',
          currentRevision: 4,
        };
      } else {
        payload = {
          ok: true,
          filled: true,
          by: 'ref',
          ref: body.ref,
          revision: body.revision,
          element: { tag: 'input', role: 'textbox', text: '请输入邮箱', label: '邮箱', selector: '#email' },
          length: Array.from(body.text || '').length,
          page: pageInfo,
        };
      }
    } else if (body.type === 'fill') {
      payload = {
        ok: true,
        filled: true,
        element: { tag: 'input', role: 'textbox', text: '请输入邮箱', label: '邮箱', selector: '#email' },
        length: Array.from(body.text || '').length,
        page: pageInfo,
      };
    } else {
      payload = { ok: false, error: 'BAD_ACTION', message: 'unexpected action' };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
});

const gatewayPort = await new Promise((resolve) => gateway.listen(0, '127.0.0.1', () => resolve(gateway.address().port)));
const child = spawn(process.execPath, [MCP_SERVER], {
  env: {
    ...process.env,
    MIRROR_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}`,
    MUSE_BROWSER_SESSION_ID: 'v50-ref-session',
    MUSE_BROWSER_SESSION_TOKEN: 'v50-ref-token',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
let childStderr = '';
child.stderr.on('data', (chunk) => { childStderr += chunk; });

const pendingRpc = new Map();
let nextRpcId = 1;
const rl = readline.createInterface({ input: child.stdout });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const waiter = pendingRpc.get(msg.id);
  if (waiter) {
    pendingRpc.delete(msg.id);
    clearTimeout(waiter.timer);
    waiter.resolve(msg);
  }
});
child.on('exit', (code) => {
  for (const waiter of pendingRpc.values()) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error(`MCP server exited early: ${code}; stderr=${childStderr}`));
  }
  pendingRpc.clear();
});
function rpc(method, params) {
  const id = nextRpcId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRpc.delete(id);
      reject(new Error(`RPC timeout: ${method}`));
    }, 15000);
    pendingRpc.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}
async function callTool(name, args = {}) {
  const reply = await rpc('tools/call', { name, arguments: args });
  if (reply.error) throw new Error(`JSON-RPC error: ${JSON.stringify(reply.error)}`);
  return reply.result;
}
const resultText = (result) => (result?.content || []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
const lastAction = () => actions[actions.length - 1];

try {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'v50-ref-test', version: '1' },
  });
  check('mcp: initialize ok', init.result?.protocolVersion === '2025-06-18');
  const instructions = init.result?.instructions || '';
  check('mcp: instructions teach ref/revision reuse + STALE_REF + re-locate + browser_find + since',
    instructions.includes('ref') && instructions.includes('revision')
      && instructions.includes('STALE_REF') && instructions.includes('请重新 browser_locate')
      && instructions.includes('browser_find') && instructions.includes('since')
      && instructions.includes('browser_locate') && instructions.includes('nth')
      && instructions.includes('by="text"') && instructions.includes('SPA 页面策略') && instructions.includes('硬规则'));
  notify('notifications/initialized', {});

  const listed = await rpc('tools/list', {});
  const tools = listed.result?.tools || [];
  const locateTool = tools.find((t) => t.name === 'browser_locate');
  const findTool = tools.find((t) => t.name === 'browser_find');
  const clickTool = tools.find((t) => t.name === 'browser_click');
  const fillTool = tools.find((t) => t.name === 'browser_fill');
  check('mcp: tools/list includes browser_find', Boolean(findTool));
  check('mcp: locate schema keeps query/limit/sessionId and adds since/incremental',
    Boolean(locateTool)
      && locateTool.inputSchema.properties.query?.type === 'string'
      && locateTool.inputSchema.properties.limit?.maximum === 80
      && Boolean(locateTool.inputSchema.properties.sessionId)
      && locateTool.inputSchema.properties.since?.type === 'integer'
      && locateTool.inputSchema.properties.incremental?.type === 'boolean'
      && locateTool.inputSchema.additionalProperties === false);
  check('mcp: click schema adds ref/revision and keeps old optional fields',
    Boolean(clickTool)
      && !(clickTool.inputSchema.required || []).includes('selector')
      && clickTool.inputSchema.properties.ref?.type === 'string'
      && clickTool.inputSchema.properties.revision?.minimum === 0
      && clickTool.inputSchema.properties.by?.enum?.includes('text')
      && clickTool.inputSchema.properties.nth?.minimum === 0
      && clickTool.inputSchema.properties.selector?.type === 'string');
  check('mcp: fill schema keeps required text + adds ref/revision',
    Boolean(fillTool)
      && JSON.stringify(fillTool.inputSchema.required) === JSON.stringify(['text'])
      && fillTool.inputSchema.properties.ref?.type === 'string'
      && fillTool.inputSchema.properties.revision?.minimum === 0
      && fillTool.inputSchema.properties.by?.enum?.includes('label'));
  check('mcp: find schema exposes text/role/label/limit/sessionId',
    Boolean(findTool)
      && findTool.inputSchema.properties.text?.type === 'string'
      && findTool.inputSchema.properties.role?.type === 'string'
      && findTool.inputSchema.properties.label?.type === 'string'
      && findTool.inputSchema.properties.limit?.maximum === 80
      && Boolean(findTool.inputSchema.properties.sessionId)
      && findTool.inputSchema.additionalProperties === false);

  // ---- locate full -----------------------------------------------------
  const locateResult = await callTool('browser_locate', { query: '购票', limit: 5 });
  const locateText = resultText(locateResult);
  check('mcp: locate sends {type:locate,query,limit} and formats revision+ref',
    locateResult.isError !== true && lastAction()?.type === 'locate'
      && lastAction()?.query === '购票' && lastAction()?.limit === 5
      && locateText.includes('revision=3') && locateText.includes('ref=e1')
      && locateText.includes('https://example.test/spa') && locateText.includes('立即购票')
      && locateText.includes('selector=#buy') && locateText.includes('rect=10,20 100x40'),
    locateText.slice(0, 400));

  // ---- locate incremental ---------------------------------------------
  const incResult = await callTool('browser_locate', { since: 3 });
  const incText = resultText(incResult);
  check('mcp: locate sends since/incremental and formats incremental diff',
    incResult.isError !== true && lastAction()?.type === 'locate'
      && lastAction()?.since === 3 && lastAction()?.limit === 30
      && incText.includes('增量结果') && incText.includes('新按钮')
      && incText.includes('ref=e9') && incText.includes('未变化 5'),
    incText.slice(0, 300));
  const incFlagResult = await callTool('browser_locate', { incremental: true });
  check('mcp: locate passes incremental=true', incFlagResult.isError !== true
    && lastAction()?.incremental === true);

  // ---- browser_find ----------------------------------------------------
  const beforeFindActions = actions.length;
  const findResult = await callTool('browser_find', { text: '提交', role: 'button' });
  const findTextOut = resultText(findResult);
  check('mcp: browser_find sends only {type:find,text,role,limit} and never click/fill',
    findResult.isError !== true && actions.length === beforeFindActions + 1
      && lastAction()?.type === 'find' && lastAction()?.text === '提交'
      && lastAction()?.role === 'button' && lastAction()?.limit === 20
      && !actions.slice(-5).some((a) => a.type === 'click' || a.type === 'fill'),
    JSON.stringify(lastAction()));
  check('mcp: browser_find formats matches with ref + revision + query-only note',
    findTextOut.includes('只查询') && findTextOut.includes('ref=e1')
      && findTextOut.includes('revision=3') && findTextOut.includes('提交'),
    findTextOut.slice(0, 300));
  const beforeBadFind = actions.length;
  const badFind = await callTool('browser_find', {});
  check('mcp: browser_find requires a filter and does not call gateway',
    badFind.isError === true && actions.length === beforeBadFind);
  const badFindLimit = await callTool('browser_find', { text: '提交', limit: 0 });
  check('mcp: browser_find rejects limit 0 without calling gateway',
    badFindLimit.isError === true && actions.length === beforeBadFind);
  const labelFind = await callTool('browser_find', { label: '邮箱' });
  check('mcp: browser_find sends label filter', labelFind.isError !== true
    && lastAction()?.type === 'find' && lastAction()?.label === '邮箱');

  // ---- click by ref ----------------------------------------------------
  const beforeRefClick = actions.length;
  const refClick = await callTool('browser_click', { ref: 'e1', revision: 3 });
  const refClickText = resultText(refClick);
  check('mcp: click by ref sends {type:click,ref,revision} (no selector/by)',
    refClick.isError !== true && actions.length === beforeRefClick + 1
      && lastAction()?.type === 'click' && lastAction()?.ref === 'e1'
      && lastAction()?.revision === 3 && lastAction()?.selector === undefined
      && lastAction()?.by === undefined,
    JSON.stringify(lastAction()));
  check('mcp: click by ref result includes ref + page URL',
    refClickText.includes('ref=e1') && refClickText.includes('https://example.test/spa'));

  staleClickMode = true;
  const staleClick = await callTool('browser_click', { ref: 'e1', revision: 3 });
  staleClickMode = false;
  const staleClickText = resultText(staleClick);
  check('mcp: STALE_REF surfaces as isError with re-locate hint',
    staleClick.isError === true && staleClickText.includes('STALE_REF')
      && staleClickText.includes('请重新 browser_locate')
      && lastAction()?.ref === 'e1' && lastAction()?.revision === 3,
    staleClickText.slice(0, 300));

  // ---- fill by ref -----------------------------------------------------
  const secretValue = 'secret-ref-value';
  const refFill = await callTool('browser_fill', { ref: 'e2', revision: 3, text: secretValue });
  const refFillText = resultText(refFill);
  check('mcp: fill by ref sends {type:fill,ref,revision,text} and never echoes the value',
    refFill.isError !== true && lastAction()?.type === 'fill' && lastAction()?.ref === 'e2'
      && lastAction()?.revision === 3 && lastAction()?.text === secretValue
      && !refFillText.includes(secretValue) && refFillText.includes('ref=e2')
      && refFillText.includes(`长度 ${Array.from(secretValue).length} 字符`),
    refFillText.slice(0, 300));

  staleFillMode = true;
  const staleFill = await callTool('browser_fill', { ref: 'e2', revision: 3, text: 'x' });
  staleFillMode = false;
  check('mcp: stale fill surfaces STALE_REF as isError with re-locate hint',
    staleFill.isError === true && resultText(staleFill).includes('STALE_REF')
      && resultText(staleFill).includes('请重新 browser_locate'));

  // ---- validation ------------------------------------------------------
  const beforeInvalid = actions.length;
  const badRefClick = await callTool('browser_click', { ref: 'not-a-ref' });
  const badRefFill = await callTool('browser_fill', { ref: 'not-a-ref', text: 'x' });
  const badRevision = await callTool('browser_click', { ref: 'e1', revision: -1 });
  check('mcp: invalid ref/revision rejected locally without gateway call',
    badRefClick.isError === true && badRefFill.isError === true && badRevision.isError === true
      && actions.length === beforeInvalid);

  // ---- legacy compatibility -------------------------------------------
  const legacyClick = await callTool('browser_click', { by: 'text', text: '立即购票' });
  check('mcp: legacy click by text still sends old payload (no ref/revision)',
    legacyClick.isError !== true && lastAction()?.type === 'click'
      && lastAction()?.by === 'text' && lastAction()?.text === '立即购票'
      && lastAction()?.ref === undefined && lastAction()?.revision === undefined);
  const legacySelector = await callTool('browser_click', { selector: '#buy' });
  check('mcp: legacy click selector still works',
    legacySelector.isError !== true && lastAction()?.selector === '#buy'
      && resultText(legacySelector).includes('已点击元素：#buy'));
  const legacyFill = await callTool('browser_fill', { selector: '#email', text: 'legacy-value' });
  check('mcp: legacy fill selector still works and hides value',
    legacyFill.isError !== true && lastAction()?.type === 'fill'
      && lastAction()?.selector === '#email'
      && resultText(legacyFill).includes('已向 #email 填入文本（长度 12 字符）')
      && !resultText(legacyFill).includes('legacy-value'));
} catch (error) {
  check('mcp harness completed without exception', false, error?.stack || String(error));
} finally {
  rl.close();
  try { child.stdin.end(); } catch { /* ignore */ }
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve(); }, 2000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  await new Promise((resolve) => gateway.close(() => resolve()));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n== v50 ref test: ${results.length - failed.length}/${results.length} passed ==`);
process.exit(failed.length ? 1 : 0);
