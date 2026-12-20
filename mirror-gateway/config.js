/**
 * mirror-gateway/config.js
 *
 * Single source of truth for the gateway's filesystem / runtime / network
 * configuration. Everything is derived from the module location (the repo
 * root) and can be overridden through environment variables, so the kernel
 * can be moved to another machine, container or temp directory without any
 * hard-coded /home/... or /opt/... path.
 *
 * Compatibility:
 *   - MIRROR_* names win; legacy names (PORT, HOST, WEB_ROOT, DSH_HOME) are
 *     still accepted when the MIRROR_* name is unset.
 *   - Defaults for the DSH runtime / model env / MCP server / workspaces are
 *     derived from MIRROR_ROOT; MIRROR_DATA_DIR defaults to the module-relative
 *     mirror-gateway/.data (the same default the existing stores use).
 *
 * NOTE: config is a snapshot evaluated at import time. Set process.env before
 * importing this module (the kernel entry does this for its options). Use
 * getConfig(env) to compute a fresh snapshot for tests/tools.
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function firstString(env, names) {
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// v86-browser-slots: duration in milliseconds from env. New millisecond names
// win; legacy second-based names (IDLE_TTL_SEC, DETACHED_TTL_SEC, ...) are
// still accepted as fallbacks. 0 is a valid duration (immediate expiry).
function durationMsFromEnv(env, msNames, secNames, fallback) {
  for (const name of msNames) {
    const raw = env[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  for (const name of secNames) {
    const raw = env[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n * 1000);
  }
  return fallback;
}

function boolFromEnv(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const raw = String(value).trim().toLowerCase();
  if (['0', 'false', 'off', 'no', 'disabled'].includes(raw)) return false;
  if (['1', 'true', 'on', 'yes', 'enabled'].includes(raw)) return true;
  return fallback;
}

function resolveDir(value, fallback) {
  return path.resolve(value || fallback);
}

function isPathInsideOrEqual(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Build a configuration snapshot from an environment object.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function loadConfig(env = process.env) {
  const root = resolveDir(firstString(env, ['MIRROR_ROOT']), path.resolve(__dirname, '..'));
  const dataDir = resolveDir(firstString(env, ['MIRROR_DATA_DIR']), path.join(__dirname, '.data'));
  const connectorDirRaw = firstString(env, ['MIRROR_CONNECTOR_DIR']);
  const connectorDir = connectorDirRaw ? path.resolve(connectorDirRaw) : null;
  const workspacesRoot = resolveDir(
    firstString(env, ['MIRROR_WORKSPACES_ROOT', 'MIRROR_WORKSPACES_DIR']),
    path.join(root, '.agent-workspaces'),
  );
  // DSH_HOME is a legacy alias, but the gateway must never follow a host
  // ~/.dsh leak from the surrounding environment (CONTRACTS §0). Honour the
  // legacy name only when it points inside MIRROR_ROOT; for an external DSH
  // home use the explicit MIRROR_DSH_HOME override.
  const explicitDshHome = firstString(env, ['MIRROR_DSH_HOME']);
  const legacyDshHome = firstString(env, ['DSH_HOME']);
  let dshHome;
  let ignoredDshHome = null;
  if (explicitDshHome) {
    dshHome = path.resolve(explicitDshHome);
  } else if (legacyDshHome) {
    const candidate = path.resolve(legacyDshHome);
    if (isPathInsideOrEqual(root, candidate)) {
      dshHome = candidate;
    } else {
      ignoredDshHome = candidate;
      dshHome = path.join(root, 'dsh-standalone', '.dsh-home');
    }
  } else {
    dshHome = path.join(root, 'dsh-standalone', '.dsh-home');
  }
  const dshBinRaw = firstString(env, ['MIRROR_DSH_BIN']);
  // v72-dshupgrade: the bundled DSH runtime is versioned under
  // dsh-standalone/.dsh-runtimes/<version>/ and selected by a pointer file.
  // The pre-upgrade .dsh-runtime prefix stays as the legacy fallback.
  const dshLegacyDir = path.join(root, 'dsh-standalone', '.dsh-runtime');
  const dshLegacyBin = path.join(dshLegacyDir, 'node_modules', '.bin', 'dsh');
  const dshBin = dshBinRaw || dshLegacyBin;
  const dshRuntimesDir = resolveDir(
    firstString(env, ['MIRROR_DSH_RUNTIME_DIR']),
    path.join(root, 'dsh-standalone', '.dsh-runtimes'),
  );
  const dshRuntimePointer = path.resolve(
    firstString(env, ['MIRROR_DSH_RUNTIME_POINTER']) ||
      path.join(root, 'dsh-standalone', '.dsh-runtime.json'),
  );
  const modelEnv = resolveDir(
    firstString(env, ['MIRROR_MODEL_ENV']),
    path.join(root, 'dsh-standalone', 'config', 'model.env'),
  );
  const mcpBrowserServer = resolveDir(
    firstString(env, ['MIRROR_MCP_BROWSER_SERVER']),
    path.join(root, 'dsh-standalone', 'mcp-browser', 'server.js'),
  );
  // A bare command name (e.g. "node") is kept as-is so it resolves through
  // PATH; the default is the running Node binary (absolute).
  const nodeBin = firstString(env, ['MIRROR_NODE_BIN']) || process.execPath;
  const chromePath = firstString(env, ['CHROME_PATH']);
  const playwrightRoot = resolveDir(
    firstString(env, ['MIRROR_PLAYWRIGHT_ROOT']),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  );
  // Port 0 is valid (OS-assigned ephemeral port) for embedded kernels.
  const portRaw = firstString(env, ['MIRROR_PORT', 'PORT']);
  let port = 8790;
  if (portRaw) {
    const parsedPort = Number(portRaw);
    if (Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535) port = parsedPort;
  }
  const host = firstString(env, ['MIRROR_HOST', 'HOST']) || '127.0.0.1';
  // v82-gateway-auth: the MCP child (and only the MCP child) talks to the
  // gateway over a filesystem Unix socket carrying a task-scoped HMAC token.
  // Default location is <MIRROR_ROOT>/.tmp/mcp-gateway.sock. Non-default
  // ports get their own file so ephemeral test gateways can never unlink or
  // steal a live gateway's socket.
  const explicitMcpSocket = firstString(env, ['MIRROR_MCP_SOCKET']);
  const defaultMcpSocketName = port === 8790 ? 'mcp-gateway.sock' : `mcp-gateway-${port}.sock`;
  const mcpSocket = explicitMcpSocket
    ? path.resolve(explicitMcpSocket)
    : path.join(root, '.tmp', defaultMcpSocketName);
  const webRoot = resolveDir(
    firstString(env, ['MIRROR_WEB_ROOT', 'WEB_ROOT']),
    path.join(root, 'web'),
  );
  const serveWeb = boolFromEnv(env.MIRROR_SERVE_WEB, true);
  const bridgeToken = firstString(env, ['MIRROR_BRIDGE_TOKEN']);
  const internalToken = firstString(env, ['MIRROR_INTERNAL_TOKEN']) || bridgeToken;
  const autoGrade = boolFromEnv(env.MIRROR_AUTO_GRADE, true);
  // v87-auth (H2-A): password-login gate + account lifecycle protection.
  // Defaults keep the single-user demo behaviour (no password => open, open
  // register). Multi-tenant deployments set MIRROR_REQUIRE_LOGIN=1 and either
  // MIRROR_ADMIN_TOKEN or pre-seed passwords with scripts/set-password.mjs.
  // Never log/print adminToken.
  const requireLogin = boolFromEnv(env.MIRROR_REQUIRE_LOGIN, false);
  const allowOpenRegister = boolFromEnv(env.MIRROR_ALLOW_OPEN_REGISTER, true);
  const adminToken = firstString(env, ['MIRROR_ADMIN_TOKEN']);
  const taskTimeoutMs = positiveInt(env.MIRROR_TASK_TIMEOUT_MS, 600_000);
  const softDeadlineRatioRaw = Number(env.MIRROR_SOFT_DEADLINE_RATIO);
  const softDeadlineRatio = Number.isFinite(softDeadlineRatioRaw) && softDeadlineRatioRaw > 0.5 && softDeadlineRatioRaw < 1
    ? softDeadlineRatioRaw
    : 0.85;
  // v86-browser-slots: local-chrome session slots / TTLs. Defaults: 5
  // concurrent sessions (was 3), 600s idle, 120s detached, released TTL =
  // detached TTL, 1h max session lifetime, 5s reaper sweep.
  const browserMaxSessions = positiveInt(
    firstString(env, ['MIRROR_MAX_BROWSER_SESSIONS', 'MIRROR_MAX_SESSIONS', 'MAX_SESSIONS']),
    5,
  );
  const browserIdleTtlMs = durationMsFromEnv(
    env,
    ['MIRROR_BROWSER_IDLE_TTL_MS'],
    ['IDLE_TTL_SEC'],
    600_000,
  );
  const browserDetachedTtlMs = durationMsFromEnv(
    env,
    ['MIRROR_BROWSER_DETACHED_TTL_MS'],
    ['DETACHED_TTL_SEC'],
    120_000,
  );
  const browserReleasedTtlMs = durationMsFromEnv(
    env,
    ['MIRROR_BROWSER_RELEASED_TTL_MS'],
    [],
    browserDetachedTtlMs,
  );
  const browserMaxSessionTtlMs = durationMsFromEnv(
    env,
    ['MIRROR_BROWSER_MAX_SESSION_TTL_MS'],
    ['MAX_SESSION_TTL_SEC'],
    3_600_000,
  );
  const browserReaperIntervalMs = positiveInt(
    firstString(env, ['MIRROR_BROWSER_REAPER_INTERVAL_MS', 'MIRROR_REAPER_INTERVAL_MS']),
    5_000,
  );
  // v88-slots2: under slot pressure (all slots full) a sandboxKeep session may
  // be reclaimed only after it has been idle for this long with no WS client.
  // The normal (no-pressure) retention path stays at browserIdleTtlMs (600s).
  const browserPressureIdleMs = durationMsFromEnv(
    env,
    ['MIRROR_BROWSER_PRESSURE_IDLE_MS'],
    [],
    60_000,
  );
  // v88-slots2: startup cleanup age for stale .tmp/*.sock files (model-proxy
  // sockets left behind by a killed run, dead ephemeral gateways, etc.).
  const staleSocketMaxAgeMs = durationMsFromEnv(
    env,
    ['MIRROR_STALE_SOCKET_MAX_AGE_MS'],
    [],
    10 * 60_000,
  );

  return Object.freeze({
    // repo / filesystem
    root,
    dataDir,
    connectorDir,
    workspacesRoot,
    dshHome,
    ignoredDshHome,
    dshBin,
    dshBinExplicit: Boolean(dshBinRaw),
    dshLegacyDir,
    dshLegacyBin,
    dshRuntimesDir,
    dshRuntimePointer,
    modelEnv,
    mcpBrowserServer,
    nodeBin,
    chromePath,
    playwrightRoot,
    // network / product shell
    port,
    host,
    mcpSocket,
    webRoot,
    serveWeb,
    // shared feature switches
    bridgeToken,
    internalToken,
    autoGrade,
    taskTimeoutMs,
    softDeadlineRatio,
    // v87-auth (H2-A): account login gate / register protection
    requireLogin,
    allowOpenRegister,
    adminToken,
    // browser session slots / TTLs (local-chrome manager, v86-browser-slots)
    browserMaxSessions,
    browserIdleTtlMs,
    browserDetachedTtlMs,
    browserReleasedTtlMs,
    browserMaxSessionTtlMs,
    browserReaperIntervalMs,
    browserPressureIdleMs,
    staleSocketMaxAgeMs,
    // backward-compatible aliases used by older call sites/tests
    PROJECT_ROOT: root,
    WORKSPACES_ROOT: workspacesRoot,
    DSH_HOME: dshHome,
    DSH_BIN: dshBin,
    MODEL_ENV: modelEnv,
    NPM_CACHE: path.join(root, 'dsh-standalone', '.npm-cache'),
  });
}

/** Configuration snapshot for the current process environment. */
export const config = loadConfig();

/** Compute a fresh snapshot (useful for tests and tools that change env). */
export function getConfig(env = process.env) {
  return loadConfig(env);
}

export default config;
