#!/usr/bin/env node
/**
 * model-relay.mjs — v87-netns sandbox-internal TCP -> Unix-socket relay.
 *
 * The DSH process runs inside a bubblewrap network namespace (`--unshare-net`):
 * only the loopback interface exists, so it cannot reach any host TCP service.
 * The gateway-owned model proxy listens on a host Unix socket that is bind
 * mounted at /tmp/model-proxy.sock. DSH's model transport still needs an
 * `http://` base URL, so this tiny Node process:
 *
 *   1. listens on 127.0.0.1:<port> inside the sandbox network namespace;
 *   2. forwards every TCP connection byte-for-byte to the bind-mounted UDS;
 *   3. spawns the real DSH command with inherited stdio and forwards signals;
 *   4. exits with DSH's exit code (and never starts DSH if the relay cannot
 *      listen or the model proxy socket is unreachable — fail-closed).
 *
 * Usage (argv only; no gateway secret/env is needed):
 *   node model-relay.mjs --port 18080 --uds /tmp/model-proxy.sock -- <dsh> <args...>
 *
 * Exit code 86 + stderr marker `DSH_MODEL_PROXY_UNAVAILABLE:` tells the host
 * runner to report DSH_MODEL_PROXY_UNAVAILABLE instead of a generic DSH exit.
 */
import net from 'node:net';
import { spawn } from 'node:child_process';

const RELAY_FAIL_EXIT = 86;
const MARKER = 'DSH_MODEL_PROXY_UNAVAILABLE';

function fail(message) {
  try { process.stderr.write(`${MARKER}: ${message}\n`); } catch { /* ignore */ }
  process.exit(RELAY_FAIL_EXIT);
}

function parseArgs(argv) {
  let port = 18080;
  let uds = '/tmp/model-proxy.sock';
  let command = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (arg === '--uds') {
      uds = String(argv[i + 1] || '');
      i += 1;
    } else if (arg === '--') {
      command = argv.slice(i + 1);
      break;
    }
  }
  return { port, uds, command };
}

function probeUds(udsPath) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    let sock;
    try {
      sock = net.connect(udsPath);
    } catch {
      resolve(false);
      return;
    }
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.setTimeout(2000, () => done(false));
  });
}

const { port, uds, command } = parseArgs(process.argv.slice(2));
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  fail(`invalid relay port ${String(port)}`);
}
if (!uds) fail('missing model proxy UDS path');
if (command.length === 0) fail('missing DSH command after --');

let child = null;
const relay = net.createServer((client) => {
  const upstream = net.connect(uds);
  client.on('error', () => { /* client went away */ });
  upstream.on('error', () => { try { client.destroy(); } catch { /* ignore */ } });
  client.pipe(upstream);
  upstream.pipe(client);
});

relay.on('error', (error) => {
  fail(`relay listen failed on 127.0.0.1:${port}: ${error.code || error.message}`);
});

try {
  relay.listen(port, '127.0.0.1', async () => {
    const proxyOk = await probeUds(uds);
    if (!proxyOk) {
      fail(`model proxy socket unavailable at ${uds}`);
      return;
    }
    try {
      child = spawn(command[0], command.slice(1), { stdio: 'inherit' });
    } catch (error) {
      fail(`failed to launch DSH: ${error.message}`);
      return;
    }
    const forward = (sig) => {
      try { if (child) child.kill(sig); } catch { /* ignore */ }
    };
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      process.on(sig, () => forward(sig));
    }
    child.on('error', (error) => fail(`failed to launch DSH: ${error.message}`));
    child.on('exit', (code, signal) => {
      try { relay.close(); } catch { /* ignore */ }
      if (signal) process.exit(1);
      process.exit(typeof code === 'number' ? code : 1);
    });
  });
} catch (error) {
  fail(`relay listen failed on 127.0.0.1:${port}: ${error.code || error.message}`);
}
