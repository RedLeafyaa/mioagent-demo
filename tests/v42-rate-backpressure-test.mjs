// v42-control verification: prove the input channel no longer emits
// RATE_LIMITED under a high-frequency input storm, and that all discrete
// inputs are executed in order (back-pressure is absorbed by a paced FIFO).
//
// Runs fully offline: an in-process HTTP server + createWsGateway() with a
// fake manager/attachment. Does NOT touch the live gateway on port 8790.
//
// Run: node tests/v42-rate-backpressure-test.mjs
import http from 'node:http';
import { createRequire } from 'node:module';
import { createWsGateway } from '../mirror-gateway/ws-server.js';
import { issueToken } from '../mirror-gateway/auth.js';

const require = createRequire(import.meta.url);
const WebSocket = require('../dsh-standalone/.dsh-runtime/node_modules/ws');

const SESSION = 'v42-test-session';
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// --- fake manager / attachment ---------------------------------------------
const executed = [];
const attachment = {
  mouse: async (msg) => { executed.push(`mouse:${msg.event}`); },
  key: async (msg) => { executed.push(`key:${msg.event}:${msg.key}`); },
  text: async (text) => { executed.push(`text:${text}`); },
  navigate: async (url) => { executed.push(`navigate:${url}`); },
  setQuality: async () => {},
  close: async () => {},
};
const manager = {
  getSession: () => ({ sessionId: SESSION, closing: false, cdpHost: '127.0.0.1', cdpPort: 1 }),
  attachClient: () => true,
  detachClient: () => {},
  touch: () => {},
};

const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const wsGateway = createWsGateway({
  server,
  manager,
  onAuthenticated: async () => attachment,
});

const { token } = issueToken(SESSION, 300);
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/mirror/${SESSION}`, {
  headers: { Origin: 'http://127.0.0.1:8790' },
});

const received = [];
ws.on('message', (raw) => {
  try { received.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
});
await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
});
// Authenticate within the 5s window, then wait for the attachment to be ready.
ws.send(JSON.stringify({ type: 'auth', token }));
await new Promise((r) => setTimeout(r, 100));

// --- blast 400 inputs as fast as possible (old limiter: 120/s -> floods) ---
const N = 400;
for (let i = 0; i < N; i += 1) {
  ws.send(JSON.stringify({ type: 'text', text: `s${i}` }));
}

// Wait until all N inputs drain. At 600/s that is ~670ms; allow generous 8s.
const deadline = Date.now() + 8000;
while (executed.length < N && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 25));
}

check('all discrete inputs executed (none dropped)', executed.length === N,
  `executed=${executed.length}/${N}`);
check('execution order preserved',
  executed.length === N && executed.every((v, i) => v === `text:s${i}`),
  executed.length ? `first=${executed[0]} last=${executed[executed.length - 1]}` : 'empty');

const rateFrames = received.filter(
  (m) => m.code === 'RATE_LIMITED' ||
    (m.type === 'error' && /rate.?limit/i.test(String(m.message || ''))) ||
    m.status === 'input_throttled',
);
check('zero RATE_LIMITED / throttle frames', rateFrames.length === 0,
  `frames=${JSON.stringify(rateFrames.slice(0, 3))}`);

const errorFrames = received.filter((m) => m.type === 'error');
check('zero error frames from input storm', errorFrames.length === 0,
  `errors=${errorFrames.length}`);

// --- move coalescing: a 500-move burst must not create 500 CDP dispatches ---
executed.length = 0;
for (let i = 0; i < 500; i += 1) {
  ws.send(JSON.stringify({ type: 'mouse', event: 'move', x: i / 500, y: 0.5 }));
}
await new Promise((r) => setTimeout(r, 1500));
check('move flood coalesced (bounded work)', executed.length <= 40,
  `dispatched=${executed.length} of 500 moves`);

const rateAfterMoves = received.filter(
  (m) => m.code === 'RATE_LIMITED' || m.status === 'input_throttled',
);
check('move flood emits no throttle frames', rateAfterMoves.length === 0,
  `frames=${rateAfterMoves.length}`);

ws.close();
wsGateway.closeAll(1000, 'test done');
await new Promise((r) => server.close(r));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
