// v48 offline test for semantic/visual dual-channel locating.
//
// Part A: global page-locator expressions + gateway action functions against a
//         real headless Chromium on static data: URLs (no network, no 8790).
// Part B: MCP browser server over stdio against a fake gateway (no Chromium).
//
// Run: node tests/v48-locate-test.mjs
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
  LOCATE_EXPRESSION,
  buildResolveExpression,
  buildHitTestExpression,
  buildFillExpression,
  buildVerifyExpression,
  runLocateAction,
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
<html><head><meta charset="utf-8"><title>v48 locator fixture</title>
<style>
  body { margin: 0; font-family: sans-serif; }
  #bar { position: fixed; top: 0; left: 0; right: 0; height: 40px; background: #fff; z-index: 10; }
  .wrap { position: relative; height: 200px; }
  .overlay { position: absolute; left: 300px; top: 80px; width: 120px; height: 50px; background: rgba(0,0,0,.5); z-index: 5; }
  #canvas { display: block; width: 400px; height: 200px; background: #eee; }
</style></head>
<body>
  <div id="bar">sticky header</div>
  <div style="height:40px"></div>
  <button id="buy" style="width:120px;height:40px">立即购票</button>
  <button class="dup" style="width:100px;height:40px">提交</button>
  <button class="dup" style="width:100px;height:40px">提交</button>
  <button id="submitOrder" style="width:120px;height:40px">提交订单</button>
  <div role="link" id="navshow" style="width:120px;height:40px">场次</div>
  <div class="clickable" style="width:120px;height:40px;cursor:pointer">自定义按钮</div>
  <label for="email">邮箱</label>
  <input id="email" name="email" placeholder="请输入邮箱" style="width:200px;height:30px">
  <div id="state">state:none</div>
  <div class="wrap">
    <button id="covered" style="position:absolute;left:300px;top:80px;width:120px;height:50px">被遮挡</button>
    <div class="overlay" aria-label="遮罩">overlay</div>
  </div>
  <button id="disabledBtn" disabled>禁用按钮</button>
  <button id="hiddenBtn" style="display:none">隐藏按钮</button>
  <button id="ariaHidden" aria-hidden="true">屏幕阅读器隐藏</button>
  <input id="ro" readonly value="x">
  <button id="pointBtn" style="position:fixed;left:600px;top:100px;width:120px;height:40px">坐标按钮</button>
  <canvas id="canvas" width="400" height="200"></canvas>
  <button id="offscreen" style="margin-top:1100px;width:120px;height:40px">滚动后可见</button>
  <script>
    document.getElementById('buy').addEventListener('click', function () {
      document.getElementById('state').textContent = 'clicked:buy';
    });
    document.getElementById('navshow').addEventListener('click', function () {
      document.getElementById('state').textContent = 'clicked:nav';
    });
    document.querySelectorAll('.dup').forEach(function (b, i) {
      b.addEventListener('click', function () {
        document.getElementById('state').textContent = 'clicked:dup' + (i + 1);
      });
    });
    document.querySelector('.clickable').addEventListener('click', function () {
      document.getElementById('state').textContent = 'clicked:custom';
    });
    document.getElementById('email').addEventListener('input', function (e) {
      document.getElementById('state').textContent = 'email:' + e.target.value;
    });
    document.getElementById('covered').addEventListener('click', function () {
      document.getElementById('state').textContent = 'clicked:covered';
    });
    document.getElementById('offscreen').addEventListener('click', function () {
      document.getElementById('state').textContent = 'clicked:offscreen';
    });
    document.getElementById('canvas').addEventListener('click', function (e) {
      document.getElementById('state').textContent = 'canvas:' + Math.round(e.offsetX) + ',' + Math.round(e.offsetY);
    });
    document.getElementById('pointBtn').addEventListener('click', function () {
      document.getElementById('state').textContent = 'clicked:point';
    });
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

function resolve(cdp, options) {
  return evalValue(cdp, buildResolveExpression(options));
}

async function runChromePart() {
  check('locate: LOCATE_EXPRESSION is a self-contained IIFE', typeof LOCATE_EXPRESSION === 'string'
    && /^\(function\(\)\{return /.test(LOCATE_EXPRESSION)
    && LOCATE_EXPRESSION.includes("op:'locate'"));
  check('locate: expressions do not use eval/new Function', !/\beval\s*\(|new Function/.test(LOCATE_EXPRESSION)
    && !/\beval\s*\(|new Function/.test(buildResolveExpression({ by: 'text', text: 'x' })));

  if (!CHROME_PATH) {
    console.log('SKIP chrome part: no Chromium binary found (set CHROME_PATH)');
    return;
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v48-locate-chrome-'));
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

    // ---- locate ----------------------------------------------------------
    const located = await runLocateAction(cdp, { limit: 80 });
    check('locate: returns ok + page + viewport', located.ok === true
      && typeof located.page?.url === 'string' && located.page.url.startsWith('data:')
      && located.page.title === 'v48 locator fixture'
      && located.viewport.width > 0 && located.viewport.height > 0,
    JSON.stringify({ page: located.page, viewport: located.viewport }));
    const elements = Array.isArray(located.elements) ? located.elements : [];
    const findText = (text) => elements.find((el) => el.text === text);
    const buy = findText('立即购票');
    const dupEls = elements.filter((el) => el.text === '提交');
    const nav = elements.find((el) => el.text === '场次');
    const email = elements.find((el) => el.tag === 'input' && el.placeholder === '请输入邮箱');
    const custom = findText('自定义按钮');
    const offscreen = findText('滚动后可见');
    const pointBtn = findText('坐标按钮');

    check('locate: finds button by visible text (no semantic class)', Boolean(buy) && buy.role === 'button'
      && buy.tag === 'button' && typeof buy.selector === 'string' && buy.selector.length > 0);
    check('locate: selector is unique in the DOM', buy
      ? (await evalValue(cdp, `document.querySelectorAll(${JSON.stringify(buy.selector)}).length`)) === 1
      : false);
    check('locate: duplicate buttons are both listed', dupEls.length === 2,
      `count=${dupEls.length}`);
    check('locate: div[role=link] is listed with role=link', Boolean(nav) && nav.role === 'link'
      && nav.tag === 'div');
    check('locate: input carries placeholder/label/role/name',
      Boolean(email) && email.role === 'textbox' && email.label.includes('邮箱')
        && email.placeholder === '请输入邮箱' && email.name === 'email');
    check('locate: cursor:pointer non-semantic element is listed', Boolean(custom),
      custom ? `selector=${custom.selector}` : 'missing');
    check('locate: elements include rect + inViewport', Boolean(buy)
      && buy.rect && typeof buy.rect.x === 'number' && typeof buy.rect.width === 'number'
      && buy.inViewport === true);
    check('locate: offscreen element is kept with inViewport=false',
      Boolean(offscreen) && offscreen.inViewport === false,
      offscreen ? `y=${offscreen.rect.y}` : 'missing');
    check('locate: disabled/hidden/aria-hidden/readonly are excluded',
      !elements.some((el) => ['禁用按钮', '隐藏按钮', '屏幕阅读器隐藏'].includes(el.text))
        && !elements.some((el) => el.selector === '#ro' || el.tag === 'input' && el.name === '' && el.placeholder === ''));
    check('locate: indices are sequential from 0', elements.every((el, i) => el.index === i));

    const filtered = await runLocateAction(cdp, { query: '购票', limit: 30 });
    check('locate: query filters by visible text', filtered.ok === true
      && filtered.elements.length === 1 && filtered.elements[0].text === '立即购票',
    JSON.stringify(filtered.elements?.map((e) => e.text)));
    const limited = await runLocateAction(cdp, { limit: 2 });
    check('locate: limit truncates + sets truncated', limited.elements.length === 2
      && limited.truncated === true);

    // ---- resolve ---------------------------------------------------------
    const byText = await resolve(cdp, { by: 'text', text: '立即购票' });
    check('resolve: text match returns one unique element', byText.ok === true && byText.found === true
      && byText.element.text === '立即购票' && byText.element.selector === '#buy');
    const ambiguous = await resolve(cdp, { by: 'text', text: '提交' });
    check('resolve: duplicate text returns AMBIGUOUS with candidates', ambiguous.ok === false
      && ambiguous.error === 'AMBIGUOUS' && ambiguous.matchCount === 2
      && Array.isArray(ambiguous.candidates) && ambiguous.candidates.length === 2,
    JSON.stringify(ambiguous.candidates?.map((c) => c.selector)));
    check('resolve: exact matches win over contains (提交订单 ignored)', ambiguous.candidates
      && ambiguous.candidates.every((c) => c.text === '提交'));
    const nth1 = await resolve(cdp, { by: 'text', text: '提交', nth: 1 });
    check('resolve: nth selects matching candidate', nth1.ok === true
      && nth1.element.selector === dupEls[1]?.selector,
    `nth1=${nth1.element?.selector} locateNth1=${dupEls[1]?.selector}`);
    const outOfRange = await resolve(cdp, { by: 'text', text: '提交', nth: 9 });
    check('resolve: nth out of range -> NTH_OUT_OF_RANGE', outOfRange.ok === false
      && outOfRange.error === 'NTH_OUT_OF_RANGE' && Array.isArray(outOfRange.candidates));
    const byRole = await resolve(cdp, { by: 'role', role: 'link', text: '场次' });
    check('resolve: role + text finds div[role=link]', byRole.ok === true
      && byRole.element.selector === '#navshow');
    const byRoleTextbox = await resolve(cdp, { by: 'role', role: 'textbox', text: '请输入邮箱' });
    check('resolve: role=textbox resolves the input', byRoleTextbox.ok === true
      && byRoleTextbox.element.selector === '#email');
    const byLabel = await resolve(cdp, { by: 'label', label: '邮箱' });
    check('resolve: label finds associated input', byLabel.ok === true
      && byLabel.element.selector === '#email');
    const byPlaceholder = await resolve(cdp, { by: 'placeholder', placeholder: '请输入邮箱' });
    check('resolve: placeholder finds input', byPlaceholder.ok === true
      && byPlaceholder.element.selector === '#email');
    const byName = await resolve(cdp, { by: 'name', name: 'email' });
    check('resolve: name finds input', byName.ok === true && byName.element.selector === '#email');
    const noMatch = await resolve(cdp, { by: 'text', text: '不存在的按钮' });
    check('resolve: no match -> NO_MATCH with similar candidates', noMatch.ok === false
      && noMatch.error === 'NO_MATCH' && Array.isArray(noMatch.candidates)
      && noMatch.candidates.length > 0);
    const bySelector = await resolve(cdp, { selector: '#buy' });
    check('resolve: legacy selector still resolves first match', bySelector.ok === true
      && bySelector.element.selector === '#buy');
    const hiddenSelector = await resolve(cdp, { selector: '#hiddenBtn' });
    check('resolve: hidden selector -> NO_MATCH', hiddenSelector.ok === false
      && hiddenSelector.error === 'NO_MATCH');
    const disabledText = await resolve(cdp, { by: 'text', text: '禁用按钮' });
    check('resolve: disabled match -> ELEMENT_DISABLED', disabledText.ok === false
      && disabledText.error === 'ELEMENT_DISABLED');

    const pointRect = await evalValue(cdp,
      "(()=>{const r=document.getElementById('pointBtn').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()");
    const byPoint = await resolve(cdp, { by: 'point', point: pointRect });
    check('resolve: point uses elementFromPoint at viewport CSS coords', byPoint.ok === true
      && byPoint.element?.text === '坐标按钮',
    JSON.stringify({ pointRect, elem: byPoint.element?.text }));

    // ---- click -----------------------------------------------------------
    const session = { viewport: located.viewport };
    const state = () => evalValue(cdp, "document.getElementById('state').textContent");

    const clickedBuy = await runClickAction(cdp, session, { type: 'click', by: 'text', text: '立即购票' });
    check('click: by text fires real click', clickedBuy.ok === true && clickedBuy.clicked === true
      && clickedBuy.element?.selector === '#buy' && await state() === 'clicked:buy',
    `state=${await state()}`);
    check('click: success metadata includes page url', typeof clickedBuy.page?.url === 'string'
      && clickedBuy.page.url.startsWith('data:'));

    const clickAmbiguous = await runClickAction(cdp, session, { type: 'click', by: 'text', text: '提交' });
    check('click: AMBIGUOUS does not click and returns candidates',
      clickAmbiguous.ok === false && clickAmbiguous.error === 'AMBIGUOUS'
        && Array.isArray(clickAmbiguous.candidates) && clickAmbiguous.candidates.length === 2
        && typeof clickAmbiguous.message === 'string' && clickAmbiguous.message.includes('候选')
        && await state() === 'clicked:buy',
    `state=${await state()}`);
    const clickNth = await runClickAction(cdp, session, { type: 'click', by: 'text', text: '提交', nth: 1 });
    check('click: nth=1 clicks the second duplicate', clickNth.ok === true
      && await state() === 'clicked:dup2', `state=${await state()}`);

    const clickRole = await runClickAction(cdp, session, { type: 'click', by: 'role', role: 'link', text: '场次' });
    check('click: by role+text clicks div[role=link]', clickRole.ok === true
      && await state() === 'clicked:nav', `state=${await state()}`);

    const clickLegacy = await runClickAction(cdp, session, { type: 'click', selector: '#navshow' });
    check('click: legacy selector payload still works', clickLegacy.ok === true
      && await state() === 'clicked:nav');

    const clickPoint = await runClickAction(cdp, session, {
      type: 'click',
      by: 'point',
      point: { x: pointRect.x, y: pointRect.y },
    });
    check('click: by point dispatches real mouse click', clickPoint.ok === true
      && await state() === 'clicked:point', `state=${await state()}`);

    const canvasPoint = await evalValue(cdp,
      "(()=>{const r=document.getElementById('canvas').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()");
    const clickCanvas = await runClickAction(cdp, session, {
      type: 'click',
      by: 'point',
      point: canvasPoint,
    });
    check('click: by point works on canvas (no text target)', clickCanvas.ok === true
      && (await state()).startsWith('canvas:'), `state=${await state()}`);

    const clickObscured = await runClickAction(cdp, session, { type: 'click', by: 'text', text: '被遮挡' });
    check('click: obscured target -> OBSCURED with obscurer summary', clickObscured.ok === false
      && clickObscured.error === 'OBSCURED' && clickObscured.obscurer
      && typeof clickObscured.message === 'string' && clickObscured.message.includes('遮挡'),
    JSON.stringify(clickObscured.obscurer?.text));

    const clickOutOfBounds = await runClickAction(cdp, session, {
      type: 'click',
      by: 'point',
      point: { x: located.viewport.width + 50, y: 10 },
    });
    check('click: out-of-bounds point -> POINT_OUT_OF_BOUNDS', clickOutOfBounds.ok === false
      && clickOutOfBounds.error === 'POINT_OUT_OF_BOUNDS');
    const clickNegativePoint = await runClickAction(cdp, session, {
      type: 'click',
      by: 'point',
      point: { x: -1, y: 10 },
    });
    check('click: negative point -> POINT_OUT_OF_BOUNDS', clickNegativePoint.ok === false
      && clickNegativePoint.error === 'POINT_OUT_OF_BOUNDS');
    const clickDisabled = await runClickAction(cdp, session, { type: 'click', by: 'text', text: '禁用按钮' });
    check('click: disabled element -> ELEMENT_DISABLED', clickDisabled.ok === false
      && clickDisabled.error === 'ELEMENT_DISABLED');
    const clickHidden = await runClickAction(cdp, session, { type: 'click', by: 'text', text: '隐藏按钮' });
    check('click: hidden element is not a candidate', clickHidden.ok === false
      && clickHidden.error === 'NO_MATCH');
    const clickOffscreen = await runClickAction(cdp, session, { type: 'click', by: 'text', text: '滚动后可见' });
    check('click: offscreen target is scrolled into view then clicked', clickOffscreen.ok === true
      && await state() === 'clicked:offscreen', `state=${await state()}`);

    // ---- fill ------------------------------------------------------------
    await evalValue(cdp, 'window.scrollTo(0, 0)');
    const secret = 'p@ss"\\\'😀';
    const fillLabel = await runFillAction(cdp, session, {
      type: 'fill', by: 'label', label: '邮箱', text: secret,
    });
    check('fill: by label updates framework state via input event', fillLabel.ok === true
      && fillLabel.filled === true && fillLabel.length === Array.from(secret).length
      && await state() === `email:${secret}`,
    `state=${await state()}`);
    check('fill: response never echoes the value', !JSON.stringify(fillLabel).includes(secret)
      && !JSON.stringify(fillLabel).includes('p@ss'));

    const fillPlaceholder = await runFillAction(cdp, session, {
      type: 'fill', by: 'placeholder', placeholder: '请输入邮箱', text: 'a@b.com',
    });
    check('fill: by placeholder works', fillPlaceholder.ok === true
      && await state() === 'email:a@b.com');
    const fillText = await runFillAction(cdp, session, {
      type: 'fill', by: 'text', locatorText: '邮箱', text: 'x@y.z',
    });
    check('fill: by text uses locatorText (text stays the value)', fillText.ok === true
      && await state() === 'email:x@y.z');
    const fillName = await runFillAction(cdp, session, {
      type: 'fill', by: 'name', name: 'email', text: 'name@test',
    });
    check('fill: by name works', fillName.ok === true && await state() === 'email:name@test');
    const fillLegacy = await runFillAction(cdp, session, {
      type: 'fill', selector: '#email', text: 'legacy@test',
    });
    check('fill: legacy selector payload still works', fillLegacy.ok === true
      && await state() === 'email:legacy@test');
    const fillNonFillable = await runFillAction(cdp, session, {
      type: 'fill', by: 'text', locatorText: '立即购票', text: 'x',
    });
    check('fill: non-fillable text target -> NO_MATCH', fillNonFillable.ok === false
      && fillNonFillable.error === 'NO_MATCH');
    const fillReadonly = await runFillAction(cdp, session, {
      type: 'fill', selector: '#ro', text: 'x',
    });
    check('fill: readonly input -> ELEMENT_DISABLED', fillReadonly.ok === false
      && fillReadonly.error === 'ELEMENT_DISABLED');
    const fillMissing = await runFillAction(cdp, session, {
      type: 'fill', selector: '#missing', text: 'x',
    });
    check('fill: missing selector -> NO_MATCH', fillMissing.ok === false
      && fillMissing.error === 'NO_MATCH');

    // Direct expression sanity checks (builders are also exported for tests).
    const fillDirect = await evalValue(cdp, buildFillExpression('#email', 'direct'));
    const verifyDirect = await evalValue(cdp, buildVerifyExpression('#email', 'direct'));
    const hitDirect = await evalValue(cdp, buildHitTestExpression('#email'));
    check('expressions: direct fill/verify/hit builders work', fillDirect?.matched === true
      && verifyDirect?.matched === true && hitDirect?.ok === true && hitDirect.hit === true);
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
let actionMode = 'ok';
const gateway = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.method === 'POST' && /\/action$/.test(req.url || '')) {
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
    actions.push(body);
    let payload;
    if (body.type === 'locate') {
      payload = {
        ok: true,
        page: { url: 'https://example.test/spa', title: 'SPA 示例' },
        viewport: { width: 1280, height: 800 },
        elements: [
          {
            index: 0, tag: 'button', role: 'button', text: '立即购票', label: '',
            selector: '#buy', rect: { x: 10, y: 20, width: 100, height: 40 },
            disabled: false, inViewport: true,
          },
          {
            index: 1, tag: 'input', role: 'textbox', text: '请输入邮箱', label: '邮箱',
            placeholder: '请输入邮箱', name: 'email', selector: '#email',
            rect: { x: 10, y: 80, width: 200, height: 30 },
            disabled: false, inViewport: true,
          },
        ],
        truncated: false,
      };
    } else if (body.type === 'click' && actionMode === 'ambiguous') {
      payload = {
        ok: false,
        error: 'AMBIGUOUS',
        message: '',
        matchCount: 2,
        candidates: [
          { index: 0, tag: 'button', role: 'button', text: '提交', selector: '#d1' },
          { index: 1, tag: 'button', role: 'button', text: '提交', selector: '#d2' },
        ],
      };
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
        page: { url: 'https://example.test/spa', title: 'SPA 示例' },
      };
    } else if (body.type === 'fill') {
      payload = {
        ok: true,
        filled: true,
        element: { tag: 'input', role: 'textbox', text: '请输入邮箱', label: '邮箱', selector: '#email' },
        length: Array.from(body.text || '').length,
        page: { url: 'https://example.test/spa', title: 'SPA 示例' },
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
    MUSE_BROWSER_SESSION_ID: 'v48-locate-session',
    MUSE_BROWSER_SESSION_TOKEN: 'v48-locate-token',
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
    clientInfo: { name: 'v48-locate-test', version: '1' },
  });
  check('mcp: initialize ok', init.result?.protocolVersion === '2025-06-18');
  const instructions = init.result?.instructions || '';
  check('mcp: instructions require locate / by text / nth / point',
    instructions.includes('browser_locate') && instructions.includes('nth')
      && instructions.includes('by="text"') && instructions.includes('by:"point"')
      && instructions.includes('SPA 页面策略') && instructions.includes('硬规则'));
  notify('notifications/initialized', {});

  const listed = await rpc('tools/list', {});
  const tools = listed.result?.tools || [];
  const locateTool = tools.find((t) => t.name === 'browser_locate');
  const clickTool = tools.find((t) => t.name === 'browser_click');
  const fillTool = tools.find((t) => t.name === 'browser_fill');
  check('mcp: tools/list includes browser_locate', Boolean(locateTool));
  check('mcp: locate schema has query/limit/sessionId', Boolean(locateTool)
    && locateTool.inputSchema.properties.query?.type === 'string'
    && locateTool.inputSchema.properties.limit?.maximum === 80
    && Boolean(locateTool.inputSchema.properties.sessionId)
    && locateTool.inputSchema.additionalProperties === false);
  check('mcp: click schema accepts by/text/nth/point and selector is optional',
    Boolean(clickTool)
      && !(clickTool.inputSchema.required || []).includes('selector')
      && clickTool.inputSchema.properties.by?.enum?.includes('text')
      && clickTool.inputSchema.properties.by?.enum?.includes('point')
      && clickTool.inputSchema.properties.nth?.minimum === 0
      && clickTool.inputSchema.properties.point?.required?.includes('x')
      && clickTool.inputSchema.properties.selector?.type === 'string');
  check('mcp: fill schema requires text only + has locatorText/by',
    Boolean(fillTool)
      && JSON.stringify(fillTool.inputSchema.required) === JSON.stringify(['text'])
      && fillTool.inputSchema.properties.locatorText?.type === 'string'
      && fillTool.inputSchema.properties.by?.enum?.includes('label')
      && fillTool.inputSchema.properties.by?.enum?.includes('text'));

  // locate
  const locateResult = await callTool('browser_locate', { query: '购票', limit: 5 });
  const locateText = resultText(locateResult);
  check('mcp: locate sends {type:locate,query,limit}', locateResult.isError !== true
    && lastAction()?.type === 'locate' && lastAction()?.query === '购票' && lastAction()?.limit === 5,
  JSON.stringify(lastAction()));
  check('mcp: locate formats page/url/elements/selector/rect',
    locateText.includes('https://example.test/spa') && locateText.includes('立即购票')
      && locateText.includes('selector=#buy') && locateText.includes('rect=10,20 100x40')
      && locateText.includes('#0'), locateText.slice(0, 300));
  const badLocate = await callTool('browser_locate', { limit: 0 });
  check('mcp: locate rejects limit 0 without calling gateway', badLocate.isError === true
    && /limit/.test(resultText(badLocate)));
  const beforeBadLocate = actions.length;
  await callTool('browser_locate', { query: 123 });
  check('mcp: locate rejects non-string query', actions.length === beforeBadLocate);

  // click
  const clickText = await callTool('browser_click', { by: 'text', text: '立即购票' });
  check('mcp: click by text sends {type,by,text} (no selector)', clickText.isError !== true
    && lastAction()?.type === 'click' && lastAction()?.by === 'text'
    && lastAction()?.text === '立即购票' && lastAction()?.selector === undefined,
  JSON.stringify(lastAction()));
  check('mcp: click result includes page URL', resultText(clickText).includes('https://example.test/spa'));

  const clickLegacy = await callTool('browser_click', { selector: '#buy' });
  check('mcp: click legacy selector is fully compatible', clickLegacy.isError !== true
    && lastAction()?.type === 'click' && lastAction()?.selector === '#buy'
    && lastAction()?.by === undefined && resultText(clickLegacy).includes('已点击元素：#buy'),
  JSON.stringify(lastAction()));

  const clickRoleNth = await callTool('browser_click', { by: 'role', role: 'button', text: '提交', nth: 1 });
  check('mcp: click role + text + nth payload', clickRoleNth.isError !== true
    && lastAction()?.by === 'role' && lastAction()?.role === 'button'
    && lastAction()?.text === '提交' && lastAction()?.nth === 1,
  JSON.stringify(lastAction()));

  const clickPoint = await callTool('browser_click', { by: 'point', point: { x: 10, y: 20 } });
  check('mcp: click point payload', clickPoint.isError !== true
    && lastAction()?.by === 'point' && lastAction()?.point?.x === 10
    && lastAction()?.point?.y === 20 && resultText(clickPoint).includes('坐标 (10, 20)'),
  JSON.stringify(lastAction()));
  const clickPointBad = await callTool('browser_click', { by: 'point', point: { x: 'a', y: 20 } });
  check('mcp: click point rejects non-numeric coordinates', clickPointBad.isError === true);
  const actionsBeforeNoLocator = actions.length;
  const clickNoLocator = await callTool('browser_click', {});
  check('mcp: click without selector/by is an error and does not call gateway',
    clickNoLocator.isError === true && actions.length === actionsBeforeNoLocator);
  const clickBadNth = await callTool('browser_click', { by: 'text', text: '提交', nth: -1 });
  check('mcp: click rejects negative nth', clickBadNth.isError === true);

  actionMode = 'ambiguous';
  const ambiguousClick = await callTool('browser_click', { by: 'text', text: '提交' });
  actionMode = 'ok';
  const ambiguousText = resultText(ambiguousClick);
  check('mcp: gateway AMBIGUOUS surfaces candidates as isError',
    ambiguousClick.isError === true && ambiguousText.includes('候选')
      && ambiguousText.includes('#0') && ambiguousText.includes('#1')
      && ambiguousText.includes('提交') && ambiguousText.includes('#d2'),
  ambiguousText.slice(0, 300));

  // fill
  const fillLegacy = await callTool('browser_fill', { selector: '#email', text: 'legacy-value' });
  check('mcp: fill legacy selector payload', fillLegacy.isError !== true
    && lastAction()?.type === 'fill' && lastAction()?.selector === '#email'
    && lastAction()?.text === 'legacy-value'
    && resultText(fillLegacy).includes('已向 #email 填入文本（长度 12 字符）'),
  resultText(fillLegacy));
  const fillLabel = await callTool('browser_fill', { by: 'label', label: '邮箱', text: 'secret-value' });
  const fillLabelText = resultText(fillLabel);
  check('mcp: fill by label payload + no value echo', fillLabel.isError !== true
    && lastAction()?.by === 'label' && lastAction()?.label === '邮箱'
    && lastAction()?.text === 'secret-value'
    && !fillLabelText.includes('secret-value') && fillLabelText.includes('长度 12 字符'),
  fillLabelText);
  const fillTextBy = await callTool('browser_fill', {
    by: 'text', locatorText: '邮箱', text: 'x@y.z',
  });
  check('mcp: fill by text sends locatorText (not text as locator)', fillTextBy.isError !== true
    && lastAction()?.by === 'text' && lastAction()?.locatorText === '邮箱'
    && lastAction()?.text === 'x@y.z'
    && !resultText(fillTextBy).includes('x@y.z'));
  const fillPlaceholder = await callTool('browser_fill', {
    by: 'placeholder', placeholder: '请输入邮箱', text: 'p@ss',
  });
  check('mcp: fill by placeholder payload', fillPlaceholder.isError !== true
    && lastAction()?.by === 'placeholder' && lastAction()?.placeholder === '请输入邮箱'
    && !resultText(fillPlaceholder).includes('p@ss'));
  const actionsBeforeFillNoLocator = actions.length;
  const fillNoLocator = await callTool('browser_fill', { text: 'x' });
  check('mcp: fill without selector/by errors without gateway call',
    fillNoLocator.isError === true && actions.length === actionsBeforeFillNoLocator);
  const fillTextMissingLocator = await callTool('browser_fill', { by: 'text', text: 'x' });
  check('mcp: fill by text without locatorText errors without gateway call',
    fillTextMissingLocator.isError === true && actions.length === actionsBeforeFillNoLocator);
  const fillMissingText = await callTool('browser_fill', { by: 'label', label: '邮箱' });
  check('mcp: fill without text value errors', fillMissingText.isError === true
    && actions.length === actionsBeforeFillNoLocator);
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
console.log(`\n== v48 locate test: ${results.length - failed.length}/${results.length} passed ==`);
process.exit(failed.length ? 1 : 0);
