/**
 * mirror-gateway/kernel.js — embeddable kernel entry point (v68-portable).
 *
 * The kernel is everything the product needs to run an agent:
 *   agent-core + sandbox + stores + task engine + knowledge/grader/receipts
 *   + ws-server + REST API (+ the internal /internal/* routes).
 * The product shell is web/ (static UI + demo UI scripts); it is optional.
 *
 *   import { startKernel } from './mirror-gateway/kernel.js';
 *   const kernel = await startKernel({ port: 8790, serveWeb: false });
 *   // kernel.server, kernel.manager, kernel.bridge, kernel.url, kernel.close()
 *
 * CLI:
 *   node mirror-gateway/kernel.js
 *   MIRROR_SERVE_WEB=0 MIRROR_PORT=8790 node mirror-gateway/kernel.js
 *
 * server.js still owns the actual HTTP/WS server and auto-starts on import.
 * startKernel() maps its options onto the environment FIRST, then imports
 * server.js, so config.js (a snapshot) sees the overrides. One kernel per
 * process: a second call returns the already-started handle.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Option key -> environment variable consumed by config.js / server.js.
const ENV_BY_OPTION = Object.freeze({
  root: 'MIRROR_ROOT',
  dataDir: 'MIRROR_DATA_DIR',
  connectorDir: 'MIRROR_CONNECTOR_DIR',
  workspacesRoot: 'MIRROR_WORKSPACES_ROOT',
  dshHome: 'MIRROR_DSH_HOME',
  dshBin: 'MIRROR_DSH_BIN',
  modelEnv: 'MIRROR_MODEL_ENV',
  mcpBrowserServer: 'MIRROR_MCP_BROWSER_SERVER',
  nodeBin: 'MIRROR_NODE_BIN',
  chromePath: 'CHROME_PATH',
  playwrightRoot: 'MIRROR_PLAYWRIGHT_ROOT',
  port: 'MIRROR_PORT',
  host: 'MIRROR_HOST',
  webRoot: 'MIRROR_WEB_ROOT',
  bridgeToken: 'MIRROR_BRIDGE_TOKEN',
  internalToken: 'MIRROR_INTERNAL_TOKEN',
  taskTimeoutMs: 'MIRROR_TASK_TIMEOUT_MS',
  softDeadlineRatio: 'MIRROR_SOFT_DEADLINE_RATIO',
});

function applyOptionsToEnv(options = {}) {
  for (const [key, envName] of Object.entries(ENV_BY_OPTION)) {
    const value = options[key];
    if (value === undefined || value === null) continue;
    process.env[envName] = String(value);
  }
  if (options.serveWeb !== undefined) {
    process.env.MIRROR_SERVE_WEB = options.serveWeb ? '1' : '0';
  }
  if (options.autoGrade !== undefined) {
    process.env.MIRROR_AUTO_GRADE = options.autoGrade ? '1' : '0';
  }
  if (options.env && typeof options.env === 'object') {
    for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined || value === null) continue;
      process.env[key] = String(value);
    }
  }
}

let kernelPromise = null;

/**
 * Start the mirror gateway kernel in this process.
 *
 * @param {object} [options]
 * @param {string} [options.root]              repo root (MIRROR_ROOT)
 * @param {string} [options.dataDir]           gateway data dir (MIRROR_DATA_DIR)
 * @param {string} [options.workspacesRoot]    agent workspaces root (MIRROR_WORKSPACES_ROOT)
 * @param {string} [options.dshHome]           DSH home (MIRROR_DSH_HOME / DSH_HOME)
 * @param {string} [options.dshBin]            DSH executable (MIRROR_DSH_BIN)
 * @param {string} [options.modelEnv]          model.env path (MIRROR_MODEL_ENV)
 * @param {string} [options.mcpBrowserServer]  MCP browser server path (MIRROR_MCP_BROWSER_SERVER)
 * @param {string} [options.nodeBin]           node binary for MCP (MIRROR_NODE_BIN)
 * @param {string} [options.chromePath]        Chrome binary (CHROME_PATH)
 * @param {string} [options.playwrightRoot]    Playwright cache root (MIRROR_PLAYWRIGHT_ROOT)
 * @param {number|string} [options.port]       listen port (MIRROR_PORT)
 * @param {string} [options.host]              listen host (MIRROR_HOST)
 * @param {string} [options.webRoot]           static web root (MIRROR_WEB_ROOT)
 * @param {boolean} [options.serveWeb]         false = API-only (MIRROR_SERVE_WEB=0)
 * @param {boolean} [options.autoGrade]        false disables auto grading (MIRROR_AUTO_GRADE=0)
 * @param {object} [options.env]               extra raw env vars (applied last)
 * @returns {Promise<object>} kernel handle
 */
export async function startKernel(options = {}) {
  if (kernelPromise) return kernelPromise;
  kernelPromise = (async () => {
    applyOptionsToEnv(options);
    const mod = await import('./server.js');
    const { server, manager, bridge, approvals, tenantRegistry, accountStore, approvalScopes } = mod;
    if (!server.listening) {
      await new Promise((resolve, reject) => {
        let timer = null;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          timer = null;
          server.off('listening', onListening);
          server.off('error', onError);
        };
        const onListening = () => { cleanup(); resolve(); };
        const onError = (error) => { cleanup(); reject(error); };
        server.once('listening', onListening);
        server.once('error', onError);
        timer = setTimeout(() => {
          cleanup();
          reject(new Error('KERNEL_LISTEN_TIMEOUT'));
        }, 15000);
        timer.unref?.();
      });
    }
    const { getConfig } = await import('./config.js');
    const config = getConfig();
    const address = server.address();
    const host = typeof address === 'object' && address ? address.address : config.host;
    const port = typeof address === 'object' && address ? address.port : config.port;
    const close = async () => {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        try {
          server.close(finish);
          server.closeIdleConnections?.();
        } catch {
          finish();
        }
        const timer = setTimeout(finish, 1000);
        timer.unref?.();
      });
      try { await manager.shutdown(); } catch { /* best effort */ }
    };
    return {
      server,
      manager,
      bridge,
      approvals,
      tenantRegistry,
      accountStore,
      approvalScopes,
      config,
      address,
      host,
      port,
      url: `http://${host}:${port}`,
      close,
    };
  })();
  return kernelPromise;
}

export default startKernel;

// CLI: `node mirror-gateway/kernel.js` (works from any cwd; paths are derived
// from the module location unless MIRROR_* env overrides are set).
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  startKernel()
    .then((kernel) => {
      console.log(`[kernel] listening ${kernel.url} (serveWeb=${kernel.config.serveWeb})`);
    })
    .catch((error) => {
      console.error('[kernel] failed to start:', error?.stack || error?.message || String(error));
      process.exit(1);
    });
}
