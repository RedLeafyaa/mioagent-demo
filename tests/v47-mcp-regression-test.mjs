// v47 offline MCP-browser regression test.
// Covers:
//   - SPA browsing strategy copy in dsh-standalone/mcp-browser/server.js INSTRUCTIONS
//     (static source assertions + MCP initialize.instructions protocol check)
//   - browser_screenshot MCP image block structure (fake gateway, no Chromium / 8790):
//     [text metadata, image block], canonical base64, mime sniffing, includeImage=false,
//     oversize graceful degradation, invalid image -> isError.
// Run: node tests/v47-mcp-regression-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const SERVER = path.join(REPO, 'dsh-standalone/mcp-browser/server.js');

const results = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

// ---- 1) SPA strategy copy (static source) ---------------------------------
const src = fs.readFileSync(SERVER, 'utf8');
const instructionsMatch = /const INSTRUCTIONS = \[([\s\S]*?)\]\.join\(/.exec(src);
const instructionsBlock = instructionsMatch ? instructionsMatch[1] : '';
check('spa: INSTRUCTIONS block found in server.js', Boolean(instructionsBlock));
const spaPhrases = [
  'SPA 页面策略',
  '当前页面没有匹配的可访问链接',
  'bash/curl',
  'main.js',
  'browser_extract_page',
  'browser_search',
  '场次/购票/showtimes',
  '/showtimes',
  '/cinema',
  '/tickets',
  '/movie',
  '硬规则',
  '连续失败 2 次',
  '最多尝试 3 次',
  '第 3 次失败必须换策略',
  '非视觉模型会自动降级为文本元数据',
];
for (const phrase of spaPhrases) {
  check(`spa: INSTRUCTIONS contains "${phrase}"`, instructionsBlock.includes(phrase));
}

// ---- 2) MCP protocol: initialize instructions + screenshot ----------------
const tinyJpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);
const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
const oversizeJpeg = Buffer.concat([tinyJpeg, Buffer.alloc(70_000, 0x41)]);
const TEST_MAX_BYTES = 64_000;

let mode = 'jpeg';
let lastActionBody = null;
const gateway = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.method === 'POST' && /\/action$/.test(req.url || '')) {
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
    lastActionBody = body;
    let payload;
    if (body.type !== 'screenshot') {
      payload = { ok: false, error: 'BAD_ACTION', message: 'unexpected action' };
    } else if (mode === 'jpeg') {
      payload = { data: tinyJpeg.toString('base64'), mimeType: 'image/jpeg' };
    } else if (mode === 'png') {
      payload = { data: tinyPng.toString('base64'), mimeType: 'image/jpeg' }; // wrong mime on purpose
    } else if (mode === 'oversize') {
      payload = { data: oversizeJpeg.toString('base64'), mimeType: 'image/jpeg' };
    } else if (mode === 'garbage') {
      payload = { data: Buffer.from('not-an-image').toString('base64'), mimeType: 'image/jpeg' };
    } else {
      payload = { ok: false, error: 'UNKNOWN_MODE', message: String(mode) };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: payload.ok !== false, ...payload }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
});

const port = await new Promise((resolve) => gateway.listen(0, '127.0.0.1', () => resolve(gateway.address().port)));
const child = spawn(process.execPath, [SERVER], {
  env: {
    ...process.env,
    MIRROR_GATEWAY_URL: `http://127.0.0.1:${port}`,
    MUSE_BROWSER_SESSION_ID: 'v47-regression-session',
    MUSE_BROWSER_SESSION_TOKEN: 'v47-regression-token',
    MCP_SCREENSHOT_MAX_BYTES: String(TEST_MAX_BYTES),
  },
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
    waiter.reject(new Error(`MCP server exited early: ${code}; stderr=${stderr}`));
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
async function screenshot(args = {}) {
  const reply = await rpc('tools/call', { name: 'browser_screenshot', arguments: args });
  if (reply.error) throw new Error(`JSON-RPC error: ${JSON.stringify(reply.error)}`);
  return reply.result;
}
const imageBlocks = (result) => (result?.content || []).filter((b) => b?.type === 'image');
const textBlocks = (result) => (result?.content || []).filter((b) => b?.type === 'text');
const parseMeta = (result) => JSON.parse(textBlocks(result)[0]?.text || '{}');
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

try {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'v47-mcp-regression', version: '1' },
  });
  check('mcp: initialize ok', init.result?.protocolVersion === '2025-06-18', JSON.stringify(init.error || '').slice(0, 120));
  const instructions = init.result?.instructions || '';
  check('mcp: initialize.instructions carry SPA strategy',
    instructions.includes('SPA 页面策略')
    && instructions.includes('browser_extract_page')
    && instructions.includes('bash/curl')
    && instructions.includes('硬规则')
    && instructions.includes('第 3 次失败必须换策略'),
    `len=${instructions.length}`);
  notify('notifications/initialized', {});

  const listed = await rpc('tools/list', {});
  const tools = listed.result?.tools || [];
  const shot = tools.find((t) => t.name === 'browser_screenshot');
  check('mcp: tools/list includes browser_screenshot', Boolean(shot));
  check('mcp: screenshot description documents image block',
    /image block/.test(shot?.description || '')
    && !/不返回图片|仅返回截图元数据|图片不返回给模型/.test(shot?.description || ''));
  check('mcp: screenshot schema accepts includeImage boolean',
    shot?.inputSchema?.properties?.includeImage?.type === 'boolean');

  // Normal JPEG -> [text metadata, image block]
  mode = 'jpeg';
  const normal = await screenshot({});
  const normalImages = imageBlocks(normal);
  const meta = parseMeta(normal);
  check('shot: normal result is not isError', normal.isError !== true);
  check('shot: exactly one image block', normalImages.length === 1,
    JSON.stringify((normal.content || []).map((b) => b?.type)));
  check('shot: text block before image block',
    normal.content?.[0]?.type === 'text' && normal.content?.[1]?.type === 'image');
  const image = normalImages[0];
  check('shot: image block keys are exactly {type,data,mimeType}',
    image && JSON.stringify(Object.keys(image).sort()) === JSON.stringify(['data', 'mimeType', 'type'])
    && image.type === 'image');
  check('shot: image mimeType is image/jpeg', image?.mimeType === 'image/jpeg', image?.mimeType);
  check('shot: image.data is canonical base64 matching original bytes',
    typeof image?.data === 'string' && CANONICAL_BASE64.test(image.data)
    && !/\s/.test(image.data)
    && Buffer.from(image.data, 'base64').equals(tinyJpeg));
  check('shot: metadata has imageIncluded=true + bytes',
    meta.ok === true && meta.imageIncluded === true && meta.mimeType === 'image/jpeg'
    && meta.bytes === tinyJpeg.length,
    JSON.stringify(meta).slice(0, 200));
  check('shot: text metadata does not duplicate base64',
    !textBlocks(normal).some((b) => String(b.text).includes(tinyJpeg.toString('base64'))));
  check('shot: gateway received type=screenshot action',
    lastActionBody?.type === 'screenshot', JSON.stringify(lastActionBody));

  // includeImage=false -> text metadata only
  const noImage = await screenshot({ includeImage: false });
  const noImageMeta = parseMeta(noImage);
  check('shot: includeImage=false returns no image block', imageBlocks(noImage).length === 0);
  check('shot: includeImage=false metadata imageIncluded=false',
    noImageMeta.imageIncluded === false, JSON.stringify(noImageMeta).slice(0, 160));

  // Declared mime mismatch -> sniff bytes, return image/png + matching bytes
  mode = 'png';
  const png = await screenshot({});
  const pngImage = imageBlocks(png)[0];
  check('shot: png bytes sniffed as image/png despite declared jpeg',
    pngImage?.mimeType === 'image/png' && Buffer.from(pngImage?.data || '', 'base64').equals(tinyPng),
    `mime=${pngImage?.mimeType}`);

  // Oversize -> graceful text degradation (not isError)
  mode = 'oversize';
  const over = await screenshot({});
  const overMeta = parseMeta(over);
  check('shot: oversize returns no image block and is not isError',
    imageBlocks(over).length === 0 && over.isError !== true);
  check('shot: oversize metadata imageIncluded=false with maxBytes',
    overMeta.imageIncluded === false && overMeta.bytes === oversizeJpeg.length
    && overMeta.maxBytes === TEST_MAX_BYTES,
    JSON.stringify(overMeta).slice(0, 200));

  // Garbage -> isError
  mode = 'garbage';
  const garbage = await screenshot({});
  check('shot: non-image data returns isError', garbage.isError === true);
  check('shot: non-image error message is clear',
    /不是受支持的图片格式/.test(textBlocks(garbage)[0]?.text || ''),
    String(textBlocks(garbage)[0]?.text || '').slice(0, 120));

  // Bad argument -> isError
  const badArg = await screenshot({ includeImage: 'yes' });
  check('shot: non-boolean includeImage -> isError', badArg.isError === true);
} catch (error) {
  check('v47 mcp harness completed without exception', false, error?.stack || String(error));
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
console.log(`\n== v47 MCP regression: ${results.length - failed.length}/${results.length} passed ==`);
process.exit(failed.length ? 1 : 0);
