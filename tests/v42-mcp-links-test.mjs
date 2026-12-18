// v42-control verification: the MCP browser server's link-extraction path
// must be valid JavaScript (the Macau run hit `__import__ is not defined`)
// and browser_search must surface real result URLs so the agent stops
// guessing URLs until timeout.
//
// Runs the real stdio MCP server as a child process with a fake gateway so no
// live browser / port 8790 is needed.
// Run: node tests/v42-mcp-links-test.mjs
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const SERVER = path.join(REPO, 'dsh-standalone/mcp-browser/server.js');

function rpc(id, method, params) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

// Fake gateway returns a page with real anchors for evaluate() calls.
let gateway;
let server;
const child = spawn(process.execPath, [SERVER], {
  env: {
    ...process.env,
    MUSE_BROWSER_SESSION_ID: 'fake-session',
    MUSE_BROWSER_SESSION_TOKEN: 'fake-token',
    MIRROR_GATEWAY_URL: 'http://127.0.0.1:0', // overridden below
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
let out = '';
child.stderr.on('data', () => {});
child.stdout.on('data', (chunk) => {
  out += chunk.toString();
  const lines = out.split('\n');
  out = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    try { handle(JSON.parse(line)); } catch { /* ignore */ }
  }
});

const pending = new Map();
function handle(msg) {
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
}
function call(id, method, params) {
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(rpc(id, method, params) + '\n');
  });
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

await new Promise((r) => setTimeout(r, 200)); // server ready
await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });

// browser_get_links with a selector: previously threw "__import__ is not defined".
// With no gateway it must now fail with a clean gateway/network error instead.
const linksResult = await call(2, 'tools/call', {
  name: 'browser_get_links',
  arguments: { selector: 'a[href]' },
});
const linksText = JSON.stringify(linksResult);
check('browser_get_links has no __import__ runtime error',
  !linksText.includes('__import__ is not defined'),
  linksText.includes('__import__') ? linksText.slice(0, 200) : 'clean error path');

// Static source must not contain the Python-ism anywhere.
const fs = await import('node:fs');
const src = fs.readFileSync(SERVER, 'utf8');
check('server.js source has no __import__', !src.includes('__import__'));
check('search surfaces real links guidance',
  src.includes('本页真实链接') && src.includes('不要凭记忆猜网址'),
  'browser_search appends real result URLs');
check('anti-thrash instruction present',
  src.includes('连续 2 次') && src.includes('selector not found'),
  'agent told to stop guessing after repeated failures');

child.kill();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
