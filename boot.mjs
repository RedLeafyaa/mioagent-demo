#!/usr/bin/env node
/**
 * MioAgent v4 Pure-Node.js Unified Bootstrapper (zero Python dependencies).
 * Usage: node boot.mjs [--host=127.0.0.1] [--port=8790] [--data-dir=./.mio-node-data]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMioNodeServer } from './apps/mio-node/src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function arg(name, fallback) {
  const pref = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : fallback;
}

const host = arg('host', process.env.MIRROR_HOST || '127.0.0.1');
const port = Number(arg('port', process.env.MIRROR_PORT || '8790')) || 8790;
const dataDir = arg('data-dir', process.env.MIRROR_DATA_DIR || path.join(__dirname, '.mio-node-data'));
const v4BrowserUrl = arg('browser-url', process.env.SANDBOX_BROWSER_URL || 'http://127.0.0.1:8902');

const { server, gracefulShutdown } = createMioNodeServer({
  repoRoot: __dirname,
  host,
  port,
  dataDir,
  v4BrowserUrl,
  serveWeb: true,
});

server.listen(port, host, () => {
  console.log(`[boot.mjs] MioAgent v4 Pure-Node.js (${process.version}, zero Python) listening on http://${host}:${port}`);
});

let shuttingDown = false;
const onSignal = (sig) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[boot.mjs] Received ${sig}, draining active turns (up to 30s)...`);
  gracefulShutdown(30_000)
    .catch((err) => { console.error('[boot.mjs] shutdown error:', err); })
    .finally(() => { process.exit(0); });
};
process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGTERM', () => onSignal('SIGTERM'));
