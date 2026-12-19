// v74 script sandbox prototype.
//
// Standalone, dependency-free prototype for running short Python/Node/Bash
// snippets in a per-conversation sandbox. server.js does NOT import this file
// yet; it is intentionally kept out of the product path until the gateway
// routes, MCP tools and approval UI are wired.
//
// Isolation is layered:
//   1. bubblewrap (bwrap): user/pid/ipc/uts/cgroup/net namespaces, a minimal
//      read-only root, a tmpfs over /home (only the conversation workspace is
//      bind-mounted back read-write), curated read-only /etc, no host /tmp,
//      no /var/run (Docker socket), no /mnt, and --clearenv so gateway secrets
//      never reach the script. Network is a fresh netns unless the caller
//      explicitly requested (and was granted) network access.
//   2. systemd-run --user --scope: cgroup v2 MemoryMax/MemorySwapMax=0,
//      CPUQuota and TasksMax for the whole sandbox tree. This is what bounds
//      memory for Node (RLIMIT_AS breaks V8) and process count. RLIMIT_NPROC
//      is deliberately NOT used: it is per real UID and would throttle the
//      gateway itself.
//   3. prlimit: RLIMIT_CPU, RLIMIT_FSIZE, RLIMIT_NOFILE, RLIMIT_CORE as a hard
//      backstop; RLIMIT_AS for Python/Bash when no cgroup is available.
//   4. A wall-clock timeout that SIGKILLs the process group (and asks systemd
//      to stop the scope), plus an output cap that kills a flooding script.
//
// Fail closed: without bwrap (or an explicit allowUnsafeNoIsolation opt-in)
// no script runs. Without a network namespace a network-denied run is
// refused. On hosts where unprivileged user namespaces are disabled, use the
// Docker backend described in SCRIPT-SANDBOX.md instead.
//
// Network approval is a separate gate from sandbox creation. runScript()
// never grants network on its own: it consults the sandbox's in-memory
// "always" grant or the authorizeNetwork() callback supplied by the gateway
// (which is where the 拒绝/仅此一次/一直允许 approval flow lives).

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const SCRIPT_SANDBOX_VERSION = 'v74';

/** Global hard caps. Per-sandbox/per-run limits may only lower these. */
export const DEFAULT_LIMITS = Object.freeze({
  timeoutMs: 10_000,
  maxTimeoutMs: 120_000,
  memoryMb: 256,
  maxMemoryMb: 2_048,
  cpuQuotaPercent: 100,
  maxCpuQuotaPercent: 400,
  tasksMax: 64,
  maxTasksMax: 512,
  maxFileSizeMb: 16,
  maxFileSizeMaxMb: 1_024,
  maxOutputBytes: 64 * 1024,
  maxOutputBytesLimit: 4 * 1024 * 1024,
  maxCodeBytes: 256 * 1024,
  maxCodeBytesLimit: 1024 * 1024,
});

/** Same idle TTL as the browser sandbox (SANDBOX_IDLE_TTL_SEC = 600). */
export const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;

const LANGUAGE_ALIASES = Object.freeze({
  python: 'python',
  py: 'python',
  python3: 'python',
  node: 'node',
  nodejs: 'node',
  js: 'node',
  javascript: 'node',
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
});

const LANGUAGE_DEFS = Object.freeze({
  python: { label: 'Python 3', args: ['-'] },
  node: { label: 'Node.js', args: ['-'] },
  bash: { label: 'Bash', args: ['-s'] },
});

export const SCRIPT_LANGUAGES = Object.freeze(Object.keys(LANGUAGE_DEFS));

// /etc is rebuilt as a tmpfs plus only these read-only entries. Everything
// else (/etc/shadow, /etc/sudoers, /etc/apt/auth.conf, ...) is simply absent.
const CURATED_ETC = Object.freeze([
  '/etc/passwd',
  '/etc/group',
  '/etc/nsswitch.conf',
  '/etc/hosts',
  '/etc/resolv.conf',
  '/etc/host.conf',
  '/etc/protocols',
  '/etc/services',
  '/etc/networks',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/alternatives',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/localtime',
  '/etc/locale.alias',
  '/etc/mime.types',
  '/etc/fonts',
  '/etc/terminfo',
]);

// The only environment a script sees. Values are static: no gateway secrets,
// no tokens, no host paths other than the workspace cwd.
const SCRIPT_ENV = Object.freeze([
  ['PATH', '/usr/local/bin:/usr/bin:/bin'],
  ['HOME', '/tmp'],
  ['TMPDIR', '/tmp'],
  ['LANG', 'C.UTF-8'],
  ['LC_ALL', 'C.UTF-8'],
  ['PYTHONUNBUFFERED', '1'],
  ['PYTHONDONTWRITEBYTECODE', '1'],
  ['NODE_NO_WARNINGS', '1'],
]);

const HIDDEN_ROOTS = Object.freeze([
  '/home',
  '/root',
  '/mnt',
  '/media',
  '/var',
  '/run',
  '/boot',
  '/srv',
  '/sys',
  '/tmp',
  '/etc',
]);

function codeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeLanguage(value) {
  if (typeof value !== 'string') return null;
  return LANGUAGE_ALIASES[value.trim().toLowerCase()] || null;
}

function normalizeNetworkDecision(value) {
  let decision = value;
  let scope = null;
  if (value && typeof value === 'object') {
    decision = value.decision ?? value.grant ?? value.scope;
    scope = value.scope ?? null;
  }
  const text = String(decision || '').trim().toLowerCase();
  if (text === 'always') return 'always';
  if (text === 'approve' || text === 'approved' || text === 'allow' || text === 'allowed' || text === 'once') {
    return scope === 'always' ? 'always' : 'once';
  }
  if (text === 'task' || text === 'conversation' || text === 'session') return 'always';
  return 'deny';
}

// ---------------------------------------------------------------------------
// Executable discovery + capability probes
// ---------------------------------------------------------------------------

function findExecutable(name, extraDirs = []) {
  if (typeof name !== 'string' || !name) return null;
  if (name.includes(path.sep) || name.includes('/')) {
    try {
      const stat = fs.statSync(name);
      if (stat.isFile() && (stat.mode & 0o111)) return name;
    } catch {
      return null;
    }
    return null;
  }
  const dirs = [
    ...extraDirs,
    ...String(process.env.PATH || '').split(path.delimiter),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && (stat.mode & 0o111)) return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

function resolveBinaries() {
  let node = null;
  try {
    node = fs.realpathSync(process.execPath);
  } catch {
    node = process.execPath || null;
  }
  if (node && !fs.existsSync(node)) node = findExecutable('node');
  return {
    python: findExecutable('python3'),
    node,
    bash: findExecutable('bash') || (fs.existsSync('/bin/bash') ? '/bin/bash' : null),
    bwrap: findExecutable('bwrap'),
    unshare: findExecutable('unshare'),
    systemdRun: findExecutable('systemd-run'),
    systemctl: findExecutable('systemctl'),
    prlimit: findExecutable('prlimit'),
    env: findExecutable('env') || '/usr/bin/env',
    docker: findExecutable('docker'),
    nsjail: findExecutable('nsjail'),
    true: findExecutable('true') || '/bin/true',
  };
}

function runProbe(binary, args, timeoutMs = 2500, env = process.env) {
  if (!binary) {
    return { ok: false, status: null, signal: null, stdout: '', stderr: '', error: 'ENOENT' };
  }
  const result = spawnSync(binary, args, {
    timeout: timeoutMs,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    windowsHide: true,
  });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    signal: result.signal || null,
    stdout,
    stderr,
    error: result.error ? (result.error.code || result.error.message || String(result.error)) : null,
  };
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/).find(Boolean) || null;
}

function probeVersion(binary, args) {
  if (!binary) return null;
  const result = runProbe(binary, args, 2500);
  return result.ok ? firstLine(result.stdout) : null;
}

let cachedCapabilities = null;

/**
 * Probe what this host can actually enforce. Cached process-wide; pass
 * {refresh:true} for a fresh probe. `docker` is opt-in because `docker info`
 * can block for seconds on a broken daemon and the script backend does not
 * depend on Docker.
 */
export function detectCapabilities({ refresh = false, docker = false, timeoutMs = 3000 } = {}) {
  if (cachedCapabilities && !refresh) return cachedCapabilities;
  const bins = resolveBinaries();

  const bwrapProbe = bins.bwrap
    ? runProbe(bins.bwrap, ['--unshare-all', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', bins.true], timeoutMs)
    : { ok: false };
  const disableUsernsProbe = bwrapProbe.ok
    ? runProbe(bins.bwrap, ['--unshare-all', '--unshare-user', '--disable-userns', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', bins.true], timeoutMs)
    : { ok: false };
  const unshareRaw = bins.unshare ? runProbe(bins.unshare, ['-n', bins.true], timeoutMs) : { ok: false };
  const unshareUserNet = bins.unshare ? runProbe(bins.unshare, ['-rn', bins.true], timeoutMs) : { ok: false };
  const systemdProbe = bins.systemdRun
    ? runProbe(
      bins.systemdRun,
      [
        '--user', '--scope', '--quiet', '--collect',
        `--unit=script-sandbox-probe-${crypto.randomBytes(4).toString('hex')}.scope`,
        '-p', 'MemoryMax=33554432', '-p', 'MemorySwapMax=0',
        bins.true,
      ],
      4000,
    )
    : { ok: false };
  const rlimitProbe = bins.prlimit
    ? runProbe(bins.prlimit, ['--cpu=1', '--fsize=1048576', '--as=67108864', '--nofile=64', '--', bins.true], timeoutMs)
    : { ok: false };
  const dockerProbe = docker && bins.docker
    ? runProbe(bins.docker, ['info', '--format', '{{.ServerVersion}}'], 2000)
    : null;

  let cgroupWritable = false;
  try {
    fs.accessSync('/sys/fs/cgroup', fs.constants.W_OK);
    cgroupWritable = true;
  } catch {
    cgroupWritable = false;
  }

  const capabilities = {
    platform: process.platform,
    arch: process.arch,
    kernel: os.release(),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    binaries: bins,
    bwrap: {
      available: bwrapProbe.ok,
      version: probeVersion(bins.bwrap, ['--version']),
      disableUserns: disableUsernsProbe.ok,
      error: bwrapProbe.ok ? null : firstLine(bwrapProbe.stderr) || bwrapProbe.error || null,
    },
    unshareNet: {
      // `unshare -rn` (new user namespace + new network namespace) is what a
      // non-root user can do here; bare `unshare -n` needs CAP_SYS_ADMIN.
      available: unshareUserNet.ok,
      rawAvailable: unshareRaw.ok,
      error: unshareUserNet.ok ? null : firstLine(unshareUserNet.stderr) || unshareUserNet.error || null,
    },
    systemdRun: {
      available: systemdProbe.ok,
      version: probeVersion(bins.systemdRun, ['--version']),
      error: systemdProbe.ok ? null : firstLine(systemdProbe.stderr) || systemdProbe.error || null,
    },
    cgroup: {
      v2: fs.existsSync('/sys/fs/cgroup/cgroup.controllers'),
      writableByUser: cgroupWritable,
    },
    rlimits: {
      prlimit: rlimitProbe.ok,
      error: rlimitProbe.ok ? null : firstLine(rlimitProbe.stderr) || rlimitProbe.error || null,
    },
    runtimes: {
      python: {
        available: Boolean(bins.python),
        binary: bins.python,
        version: probeVersion(bins.python, ['--version']),
      },
      node: {
        available: Boolean(bins.node),
        binary: bins.node,
        version: probeVersion(bins.node, ['--version']),
      },
      bash: {
        available: Boolean(bins.bash),
        binary: bins.bash,
        version: probeVersion(bins.bash, ['--version']),
      },
    },
    nsjail: { available: Boolean(bins.nsjail) },
    docker: dockerProbe
      ? {
        probed: true,
        available: dockerProbe.ok,
        serverVersion: firstLine(dockerProbe.stdout),
        error: dockerProbe.ok ? null : firstLine(dockerProbe.stderr) || dockerProbe.error || null,
      }
      : { probed: false, available: null },
    checkedAt: new Date().toISOString(),
  };
  cachedCapabilities = capabilities;
  return capabilities;
}

function resolveCapabilities(override) {
  const base = detectCapabilities();
  if (!override || typeof override !== 'object') return base;
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const baseValue = base[key];
    if (
      value && typeof value === 'object' && !Array.isArray(value)
      && baseValue && typeof baseValue === 'object' && !Array.isArray(baseValue)
    ) {
      merged[key] = { ...baseValue, ...value };
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function normalizeLimits(raw) {
  const limits = raw && typeof raw === 'object' ? raw : {};
  const defaults = DEFAULT_LIMITS;
  return {
    timeoutMs: clampInt(limits.timeoutMs, 100, defaults.maxTimeoutMs, defaults.timeoutMs),
    maxTimeoutMs: defaults.maxTimeoutMs,
    memoryMb: clampInt(limits.memoryMb, 32, defaults.maxMemoryMb, defaults.memoryMb),
    maxMemoryMb: defaults.maxMemoryMb,
    cpuQuotaPercent: clampInt(limits.cpuQuotaPercent, 5, defaults.maxCpuQuotaPercent, defaults.cpuQuotaPercent),
    maxCpuQuotaPercent: defaults.maxCpuQuotaPercent,
    tasksMax: clampInt(limits.tasksMax, 8, defaults.maxTasksMax, defaults.tasksMax),
    maxTasksMax: defaults.maxTasksMax,
    maxFileSizeMb: clampInt(limits.maxFileSizeMb, 1, defaults.maxFileSizeMaxMb, defaults.maxFileSizeMb),
    maxFileSizeMaxMb: defaults.maxFileSizeMaxMb,
    maxOutputBytes: clampInt(limits.maxOutputBytes, 256, defaults.maxOutputBytesLimit, defaults.maxOutputBytes),
    maxOutputBytesLimit: defaults.maxOutputBytesLimit,
    maxCodeBytes: clampInt(limits.maxCodeBytes, 1024, defaults.maxCodeBytesLimit, defaults.maxCodeBytes),
    maxCodeBytesLimit: defaults.maxCodeBytesLimit,
  };
}

// ---------------------------------------------------------------------------
// Workspace + audit file validation
// ---------------------------------------------------------------------------

function assertWorkspace(workspace, workspaceRoot) {
  if (typeof workspace !== 'string' || !workspace || workspace.includes('\0')) {
    throw codeError('INVALID_WORKSPACE', 'workspace 必须是非空绝对路径');
  }
  const absolute = path.resolve(workspace);
  let lstat = null;
  try {
    lstat = fs.lstatSync(absolute);
  } catch {
    throw codeError('WORKSPACE_NOT_FOUND', `workspace 不存在: ${absolute}`);
  }
  if (lstat.isSymbolicLink()) throw codeError('WORKSPACE_SYMLINK', 'workspace 不能是符号链接');
  let real;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    throw codeError('WORKSPACE_NOT_FOUND', `workspace 无法解析: ${absolute}`);
  }
  if (!fs.statSync(real).isDirectory()) throw codeError('WORKSPACE_NOT_DIRECTORY', 'workspace 必须是目录');
  if (workspaceRoot) {
    let rootReal;
    try {
      rootReal = fs.realpathSync(path.resolve(workspaceRoot));
    } catch {
      throw codeError('WORKSPACE_ROOT_NOT_FOUND', `workspaceRoot 不存在: ${workspaceRoot}`);
    }
    const relative = path.relative(rootReal, real);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw codeError('WORKSPACE_OUT_OF_ROOT', 'workspace 必须严格位于 workspaceRoot 之内');
    }
  }
  const parts = real.split(path.sep).filter(Boolean);
  if (real === '/' || parts.length < 2) throw codeError('WORKSPACE_TOO_BROAD', '拒绝把根目录或顶层目录作为 workspace');
  if (!workspaceRoot && /^\/home\/[^/]+$/.test(real)) {
    throw codeError('WORKSPACE_TOO_BROAD', '拒绝把整个用户 home 作为 workspace；请传 workspaceRoot 或更深的目录');
  }
  if (!workspaceRoot && HIDDEN_ROOTS.includes(real)) {
    throw codeError('WORKSPACE_TOO_BROAD', '拒绝把系统目录作为 workspace');
  }
  return real;
}

function prepareAuditFile(auditFile, workspace) {
  const absolute = path.resolve(String(auditFile));
  try {
    fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw codeError('AUDIT_FILE_UNAVAILABLE', `无法创建审计目录: ${error.message}`);
  }
  let lstat = null;
  try {
    lstat = fs.lstatSync(absolute);
  } catch {
    // not created yet
  }
  if (lstat && lstat.isSymbolicLink()) throw codeError('AUDIT_FILE_SYMLINK', '审计文件不能是符号链接');
  const realDir = fs.realpathSync(path.dirname(absolute));
  const realFile = path.join(realDir, path.basename(absolute));
  const relative = path.relative(workspace, realFile);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw codeError('AUDIT_FILE_IN_WORKSPACE', '审计文件必须放在 workspace 之外，防止脚本篡改');
  }
  return realFile;
}

// ---------------------------------------------------------------------------
// Sandbox object
// ---------------------------------------------------------------------------

/**
 * Create a per-conversation script sandbox (metadata only; no process is
 * started). Callers should create one lazily per (tenant, user, conversation)
 * and reuse it; see ScriptSandboxRegistry.
 *
 * @param {object} options
 * @param {string} options.workspace Absolute conversation workspace directory.
 * @param {string} [options.workspaceRoot] If set, workspace must be inside it.
 * @param {string} [options.tenantId]
 * @param {string} [options.userId]
 * @param {string} [options.conversationId]
 * @param {string} [options.subagentId] Attribution only; never part of the key.
 * @param {object} [options.limits] Partial DEFAULT_LIMITS override.
 * @param {boolean} [options.allowNetwork=true] Admin switch; false hard-denies.
 * @param {(req:object)=>Promise<'deny'|'once'|'always'|object>} [options.authorizeNetwork]
 * @param {boolean} [options.allowUnsafeNoIsolation=false] Explicit opt-in for
 *   hosts without bwrap; fail closed by default.
 * @param {string} [options.auditFile] JSONL audit path outside the workspace.
 * @param {(entry:object)=>void} [options.onAudit]
 * @param {object} [options.capabilities] Test override for detectCapabilities().
 */
export function createScriptSandbox(options = {}) {
  if (!options || typeof options !== 'object') throw codeError('INVALID_OPTIONS', 'options 必须是对象');
  const capabilities = resolveCapabilities(options.capabilities);
  const limits = normalizeLimits(options.limits);
  const workspace = assertWorkspace(options.workspace, options.workspaceRoot);
  const auditFile = options.auditFile ? prepareAuditFile(options.auditFile, workspace) : null;
  const now = Date.now();

  const sandbox = {
    id: `ss_${crypto.randomBytes(8).toString('hex')}`,
    tenantId: String(options.tenantId || 'default').slice(0, 200),
    userId: String(options.userId || 'default').slice(0, 200),
    conversationId: String(options.conversationId || '').slice(0, 200),
    subagentId: typeof options.subagentId === 'string' && options.subagentId ? options.subagentId.slice(0, 120) : null,
    workspace,
    limits,
    allowNetwork: options.allowNetwork !== false,
    authorizeNetwork: typeof options.authorizeNetwork === 'function' ? options.authorizeNetwork : null,
    allowUnsafeNoIsolation: options.allowUnsafeNoIsolation === true,
    capabilities,
    auditFile,
    onAudit: typeof options.onAudit === 'function' ? options.onAudit : null,
    auditPreviewChars: clampInt(options.auditPreviewChars, 0, 1000, 200),
    maxAuditEntries: clampInt(options.maxAuditEntries, 10, 5000, 500),
    idleTtlMs: clampInt(options.idleTtlMs, 1000, 24 * 60 * 60 * 1000, DEFAULT_IDLE_TTL_MS),
    createdAtMs: now,
    lastUsedAtMs: now,
    networkGrant: 'none',
    destroyed: false,
    runCount: 0,
    audit: [],
  };

  sandbox.touch = () => {
    sandbox.lastUsedAtMs = Date.now();
    return sandbox.lastUsedAtMs;
  };
  sandbox.isExpired = (at = Date.now()) => sandbox.destroyed || (at - sandbox.lastUsedAtMs) > sandbox.idleTtlMs;
  sandbox.destroy = () => {
    sandbox.destroyed = true;
    sandbox.networkGrant = 'none';
    sandbox.destroyedAtMs = Date.now();
    return sandbox.id;
  };
  sandbox.describe = () => ({
    id: sandbox.id,
    tenantId: sandbox.tenantId,
    userId: sandbox.userId,
    conversationId: sandbox.conversationId,
    subagentId: sandbox.subagentId,
    workspace: sandbox.workspace,
    limits: { ...sandbox.limits },
    allowNetwork: sandbox.allowNetwork,
    networkGrant: sandbox.networkGrant,
    runCount: sandbox.runCount,
    createdAt: new Date(sandbox.createdAtMs).toISOString(),
    lastUsedAt: new Date(sandbox.lastUsedAtMs).toISOString(),
    idleTtlMs: sandbox.idleTtlMs,
    destroyed: sandbox.destroyed,
    capabilities: {
      bwrap: sandbox.capabilities.bwrap?.available === true,
      unshareNet: sandbox.capabilities.unshareNet?.available === true,
      systemdRun: sandbox.capabilities.systemdRun?.available === true,
      prlimit: sandbox.capabilities.rlimits?.prlimit === true,
    },
  });
  sandbox.runScript = (request = {}) => runScript(sandbox, request);
  return sandbox;
}

// ---------------------------------------------------------------------------
// Command construction
// ---------------------------------------------------------------------------

function hiddenRuntimeRoots(capabilities) {
  const roots = [];
  for (const key of ['node', 'python', 'bash']) {
    const binary = capabilities.runtimes?.[key]?.binary || capabilities.binaries?.[key];
    if (!binary) continue;
    let real = binary;
    try {
      real = fs.realpathSync(binary);
    } catch {
      // keep the unresolved path
    }
    if (!HIDDEN_ROOTS.some((dir) => real === dir || real.startsWith(`${dir}/`))) continue;
    const root = path.dirname(path.dirname(real));
    if (!root || root === '/' || root === real) continue;
    // Never re-expose a whole user home; only a runtime prefix below it.
    if (root === '/home' || root === '/root' || /^\/home\/[^/]+$/.test(root)) continue;
    if (!roots.includes(root)) roots.push(root);
  }
  return roots;
}

function buildBwrapArgs({ capabilities, workspace, network, inner }) {
  const args = ['--unshare-all'];
  if (capabilities.bwrap?.disableUserns) args.push('--unshare-user', '--disable-userns');
  if (network) args.push('--share-net');
  args.push(
    '--die-with-parent',
    '--new-session',
    '--cap-drop', 'ALL',
    '--clearenv',
    '--ro-bind', '/', '/',
  );
  for (const dir of HIDDEN_ROOTS) args.push('--tmpfs', dir);
  // If the gateway's own node/python lives below a hidden root (nvm, pyenv),
  // bind only its runtime prefix back read-only so the script can start.
  for (const root of hiddenRuntimeRoots(capabilities)) {
    try {
      if (fs.existsSync(root)) args.push('--ro-bind', root, root);
    } catch {
      // runtime unavailable inside the sandbox; the run will fail clearly
    }
  }
  for (const entry of CURATED_ETC) {
    try {
      if (fs.existsSync(entry)) args.push('--ro-bind', entry, entry);
    } catch {
      // a missing /etc entry only removes a convenience, never isolation
    }
  }
  args.push('--proc', '/proc', '--dev', '/dev');
  args.push('--bind', workspace, workspace, '--chdir', workspace);
  for (const [key, value] of SCRIPT_ENV) args.push('--setenv', key, value);
  args.push('--', ...inner);
  return args;
}

function wrapWithRlimits(commandArgs, { usePrlimit, binaries, applyAs, memoryBytes, fsizeBytes, cpuSeconds }) {
  if (usePrlimit) {
    const args = [
      binaries.prlimit,
      `--fsize=${fsizeBytes}`,
      `--cpu=${cpuSeconds}`,
      '--nofile=256',
      '--core=0',
    ];
    if (applyAs) args.push(`--as=${memoryBytes}`);
    args.push('--', ...commandArgs);
    return args;
  }
  if (binaries.bash) {
    // Fallback when util-linux prlimit is missing. Bash's ulimit -f is in
    // 1024-byte blocks and ulimit -v in KiB.
    const fsizeBlocks = Math.max(1, Math.floor(fsizeBytes / 1024));
    const asKiB = Math.max(1024, Math.floor(memoryBytes / 1024));
    let script = `ulimit -f ${fsizeBlocks}; ulimit -t ${cpuSeconds}; ulimit -n 256; ulimit -c 0;`;
    if (applyAs) script += ` ulimit -v ${asKiB};`;
    script += ' exec "$@"';
    return [binaries.bash, '-c', script, 'sh', ...commandArgs];
  }
  return commandArgs;
}

function buildCommand({ sandbox, languageKey, network, timeoutMs, memoryMb, cpuQuotaPercent, tasksMax, maxFileSizeMb, unit }) {
  const capabilities = sandbox.capabilities;
  const binaries = capabilities.binaries || {};
  const bwrapAvailable = capabilities.bwrap?.available === true && Boolean(binaries.bwrap);
  const unshareNetAvailable = capabilities.unshareNet?.available === true && Boolean(binaries.unshare);
  const useSystemd = capabilities.systemdRun?.available === true && Boolean(binaries.systemdRun);
  const usePrlimit = capabilities.rlimits?.prlimit === true && Boolean(binaries.prlimit);
  const unsafeAllowed = sandbox.allowUnsafeNoIsolation === true;

  if (!bwrapAvailable && !unsafeAllowed) {
    throw codeError('NO_FILESYSTEM_ISOLATION', 'bwrap 不可用，拒绝在无文件系统隔离的宿主机上执行脚本（可显式 allowUnsafeNoIsolation 降级）');
  }
  if (!network && !bwrapAvailable && !unshareNetAvailable) {
    throw codeError('NO_NETWORK_ISOLATION', '无法创建网络命名空间，拒绝执行默认禁网的脚本');
  }
  const runtime = capabilities.runtimes?.[languageKey];
  const runtimeBinary = runtime?.binary || binaries[languageKey];
  if (!runtimeBinary || !fs.existsSync(runtimeBinary)) {
    throw codeError('LANGUAGE_UNAVAILABLE', `运行时不可用: ${languageKey}`);
  }

  const memoryBytes = memoryMb * 1024 * 1024;
  const fsizeBytes = maxFileSizeMb * 1024 * 1024;
  const cpuSeconds = Math.max(1, Math.ceil(timeoutMs / 1000) + 1);
  const cgroupMemory = useSystemd;
  const applyAs = !cgroupMemory && languageKey !== 'node';

  const inner = [runtimeBinary, ...LANGUAGE_DEFS[languageKey].args];
  if (languageKey === 'node' && !cgroupMemory) {
    // No cgroup: V8's RLIMIT_AS is unusable, so bound the old-space heap.
    inner.splice(1, 0, `--max-old-space-size=${Math.max(16, memoryMb - 64)}`);
  }

  let commandArgs;
  if (bwrapAvailable) {
    const bwrapArgs = buildBwrapArgs({ capabilities, workspace: sandbox.workspace, network, inner });
    commandArgs = [binaries.bwrap, ...bwrapArgs];
  } else {
    // Unsafe fallback: no filesystem isolation. Network is still put in a
    // fresh netns when possible and the request did not ask for egress.
    const envArgs = [
      binaries.env || '/usr/bin/env',
      '-i',
      ...SCRIPT_ENV.map(([key, value]) => `${key}=${value}`),
      ...inner,
    ];
    commandArgs = envArgs;
    if (!network && unshareNetAvailable) commandArgs = [binaries.unshare, '-rn', ...envArgs];
  }

  commandArgs = wrapWithRlimits(commandArgs, {
    usePrlimit,
    binaries,
    applyAs,
    memoryBytes,
    fsizeBytes,
    cpuSeconds,
  });

  let command;
  let args;
  if (useSystemd) {
    const systemdArgs = [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      `--unit=${unit}`,
      '-p', `MemoryMax=${memoryBytes}`,
      '-p', 'MemorySwapMax=0',
      '-p', `CPUQuota=${cpuQuotaPercent}%`,
      '-p', `TasksMax=${tasksMax}`,
      '--',
      ...commandArgs,
    ];
    command = binaries.systemdRun;
    args = systemdArgs;
  } else {
    command = commandArgs[0];
    args = commandArgs.slice(1);
  }

  const isolation = {
    filesystem: bwrapAvailable ? 'bwrap' : 'host',
    network: network ? 'egress-allowed' : (bwrapAvailable || unshareNetAvailable ? 'namespace-isolated' : 'host'),
    systemdScope: useSystemd,
    memory: useSystemd ? 'cgroup-v2' : (languageKey === 'node' ? 'v8-heap' : 'rlimit-as'),
    cpu: useSystemd ? 'cgroup-v2+rlimit' : 'rlimit',
    processes: useSystemd ? 'cgroup-v2-tasksmax' : 'none',
    fileSize: usePrlimit ? 'rlimit' : (binaries.bash ? 'rlimit' : 'none'),
    unsafe: !bwrapAvailable,
  };

  return {
    command,
    args,
    useSystemd,
    cgroupMemory,
    bwrapAvailable,
    networkIsolated: !network && (bwrapAvailable || unshareNetAvailable),
    unsafe: !bwrapAvailable,
    isolation,
    spawnEnv: useSystemd
      ? process.env
      : { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8' },
  };
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

async function recordAudit(sandbox, entry) {
  sandbox.audit.push(entry);
  while (sandbox.audit.length > sandbox.maxAuditEntries) sandbox.audit.shift();
  if (sandbox.onAudit) {
    try {
      sandbox.onAudit(entry);
    } catch {
      // an audit listener must never break a run
    }
  }
  if (sandbox.auditFile) {
    try {
      await fsp.appendFile(sandbox.auditFile, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      return error?.code || error?.message || 'AUDIT_WRITE_FAILED';
    }
  }
  return null;
}

function failureResult(sandbox, error, message, extra = {}) {
  return {
    ok: false,
    error,
    message,
    sandboxId: sandbox?.id || null,
    exitCode: null,
    signal: null,
    timedOut: false,
    outputLimitExceeded: false,
    failureKind: null,
    stdout: '',
    stderr: '',
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

/**
 * Run a snippet inside a sandbox created by createScriptSandbox().
 *
 * @param {object} sandbox
 * @param {object} request
 * @param {string} request.code Source code (or request.command as an alias).
 * @param {'python'|'node'|'bash'} [request.language='python']
 * @param {number} [request.timeoutMs]
 * @param {number} [request.memoryMb]
 * @param {boolean} [request.network=false] Requires approval unless the
 *   sandbox already has an in-memory "always" grant.
 * @param {string} [request.subagentId] Audit attribution only.
 * @returns {Promise<object>} { ok, exitCode, signal, stdout, stderr, timedOut,
 *   outputLimitExceeded, failureKind, network, isolation, durationMs, ... }
 */
export async function runScript(sandbox, request = {}) {
  if (!sandbox || typeof sandbox !== 'object' || !sandbox.limits || !sandbox.workspace || !sandbox.capabilities) {
    return failureResult(sandbox, 'INVALID_SANDBOX', 'runScript(sandbox, request) 需要 createScriptSandbox() 返回的沙盒');
  }
  if (sandbox.destroyed) return failureResult(sandbox, 'SANDBOX_DESTROYED', '脚本沙盒已销毁');
  if (!request || typeof request !== 'object') request = {};

  const runId = `ssrun_${crypto.randomBytes(8).toString('hex')}`;
  const unit = `script-sandbox-${crypto.randomBytes(8).toString('hex')}.scope`;
  const startedAtMs = Date.now();
  const languageKey = normalizeLanguage(request.language || 'python');
  if (!languageKey) {
    return failureResult(sandbox, 'UNSUPPORTED_LANGUAGE', `不支持的语言: ${request.language}`, { runId });
  }
  const code = typeof request.code === 'string'
    ? request.code
    : (typeof request.command === 'string' ? request.command : '');
  if (!code) return failureResult(sandbox, 'EMPTY_CODE', 'code 不能为空', { runId });
  const codeBytes = Buffer.byteLength(code, 'utf8');
  if (codeBytes > sandbox.limits.maxCodeBytes) {
    return failureResult(sandbox, 'CODE_TOO_LARGE', `代码超过 ${sandbox.limits.maxCodeBytes} 字节`, { runId });
  }

  const timeoutMs = clampInt(request.timeoutMs, 100, sandbox.limits.maxTimeoutMs, sandbox.limits.timeoutMs);
  const memoryMb = clampInt(request.memoryMb, 32, sandbox.limits.maxMemoryMb, sandbox.limits.memoryMb);
  const cpuQuotaPercent = clampInt(request.cpuQuotaPercent, 5, sandbox.limits.maxCpuQuotaPercent, sandbox.limits.cpuQuotaPercent);
  const tasksMax = clampInt(request.tasksMax, 8, sandbox.limits.maxTasksMax, sandbox.limits.tasksMax);
  const maxFileSizeMb = clampInt(request.maxFileSizeMb, 1, sandbox.limits.maxFileSizeMaxMb, sandbox.limits.maxFileSizeMb);
  const maxOutputBytes = clampInt(request.maxOutputBytes, 256, sandbox.limits.maxOutputBytesLimit, sandbox.limits.maxOutputBytes);
  const network = request.network === true;
  const subagentId = request.subagentId
    ? String(request.subagentId).slice(0, 120)
    : (sandbox.subagentId || null);
  const codeSha256 = sha256(code);
  const codePreview = sandbox.auditPreviewChars > 0 ? code.slice(0, sandbox.auditPreviewChars) : '';
  const networkInfo = { requested: network, granted: false, scope: null };

  const auditBase = {
    at: new Date(startedAtMs).toISOString(),
    event: 'script.run',
    sandboxId: sandbox.id,
    tenantId: sandbox.tenantId,
    userId: sandbox.userId,
    conversationId: sandbox.conversationId,
    subagentId,
    runId,
    language: languageKey,
    workspace: sandbox.workspace,
    network: networkInfo,
    codeSha256,
    codeBytes,
    ...(codePreview ? { codePreview } : {}),
    timeoutMs,
    memoryMb,
    cpuQuotaPercent,
    tasksMax,
    maxFileSizeMb,
    maxOutputBytes,
  };

  const auditAndFail = async (errorCode, message, extra = {}) => {
    const entry = {
      ...auditBase,
      ok: false,
      error: errorCode,
      message,
      durationMs: Date.now() - startedAtMs,
      stdoutBytes: 0,
      stderrBytes: 0,
      ...extra,
    };
    const auditError = await recordAudit(sandbox, entry);
    return failureResult(sandbox, errorCode, message, {
      runId,
      network: networkInfo,
      ...(auditError ? { auditError } : {}),
      ...extra,
    });
  };

  // Sandbox approval already happened when the sandbox object was created.
  // Network is a second, independent approval.
  if (network) {
    if (!sandbox.allowNetwork) {
      networkInfo.scope = 'deny';
      return auditAndFail('NETWORK_DISABLED', '该沙盒被策略禁止联网');
    }
    if (sandbox.networkGrant === 'always') {
      networkInfo.scope = 'always';
    } else if (sandbox.authorizeNetwork) {
      let decision = 'deny';
      try {
        decision = normalizeNetworkDecision(await sandbox.authorizeNetwork({
          runId,
          sandboxId: sandbox.id,
          tenantId: sandbox.tenantId,
          userId: sandbox.userId,
          conversationId: sandbox.conversationId,
          subagentId,
          language: languageKey,
          codeSha256,
          codePreview,
          codeBytes,
          timeoutMs,
          memoryMb,
          workspace: sandbox.workspace,
        }));
      } catch {
        networkInfo.scope = 'deny';
        return auditAndFail('NETWORK_APPROVAL_FAILED', '联网审批失败，按拒绝处理');
      }
      networkInfo.scope = decision;
      if (decision === 'always') sandbox.networkGrant = 'always';
      if (decision === 'deny') {
        return auditAndFail('NETWORK_DENIED', '用户拒绝了本次脚本联网申请');
      }
    } else {
      networkInfo.scope = 'deny';
      return auditAndFail('NETWORK_APPROVAL_REQUIRED', '联网需要单独审批：未提供 authorizeNetwork 回调');
    }
  }
  networkInfo.granted = network;

  let built;
  try {
    built = buildCommand({
      sandbox,
      languageKey,
      network,
      timeoutMs,
      memoryMb,
      cpuQuotaPercent,
      tasksMax,
      maxFileSizeMb,
      unit,
    });
  } catch (error) {
    const errorCode = error?.code || 'BUILD_FAILED';
    return auditAndFail(errorCode, error?.message || String(error), { isolation: null });
  }

  sandbox.touch();
  sandbox.runCount += 1;

  return await new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let outputLimitExceeded = false;
    let killRequested = false;
    let timer = null;
    let forceTimer = null;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let child = null;

    const stopUnit = () => {
      if (!built.useSystemd || !sandbox.capabilities.binaries?.systemctl) return;
      try {
        const stopper = spawn(
          sandbox.capabilities.binaries.systemctl,
          ['--user', 'stop', unit],
          { detached: true, stdio: 'ignore', env: process.env, windowsHide: true },
        );
        stopper.on('error', () => {});
        stopper.unref();
      } catch {
        // best effort; the process-group kill below is authoritative
      }
    };

    const killTree = () => {
      if (killRequested) return;
      killRequested = true;
      stopUnit();
      if (!child) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // fall through to the direct kill
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    };

    const finalize = async ({ exitCode = null, signal = null, spawnError = null, forced = false } = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      const durationMs = Date.now() - startedAtMs;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      let failureKind = null;
      if (spawnError) failureKind = 'spawn';
      else if (timedOut) failureKind = 'timeout';
      else if (outputLimitExceeded) failureKind = 'output_limit';
      else if (exitCode !== 0 || signal) {
        // With a cgroup MemoryMax, OOM kills the process; systemd-run can
        // surface that as 137/143. Timeout/output kills are handled above, so
        // treat these codes as a likely memory kill. (Heuristic, not a
        // security decision.)
        const likelyMemory = built.cgroupMemory
          && (exitCode === 137 || exitCode === 143 || signal === 'SIGKILL' || signal === 'SIGTERM');
        failureKind = likelyMemory ? 'memory' : 'exit';
      }
      let errorCode = null;
      let message = null;
      if (spawnError) {
        errorCode = 'SPAWN_FAILED';
        message = `启动沙盒进程失败: ${spawnError}`;
      } else if (failureKind === 'timeout') {
        errorCode = 'TIMEOUT';
        message = `脚本超过 ${timeoutMs}ms，已终止`;
      } else if (failureKind === 'output_limit') {
        errorCode = 'OUTPUT_LIMIT';
        message = `输出超过 ${maxOutputBytes} 字节上限，已终止`;
      } else if (failureKind === 'memory') {
        errorCode = 'MEMORY_LIMIT';
        message = `疑似超过 ${memoryMb}MB 内存上限，已被终止`;
      } else if (failureKind === 'exit') {
        errorCode = 'NONZERO_EXIT';
        message = `脚本退出码 ${exitCode}${signal ? `，信号 ${signal}` : ''}`;
      }
      const ok = failureKind === null && exitCode === 0 && !signal && !timedOut && !outputLimitExceeded;
      const auditEntry = {
        ...auditBase,
        ok,
        error: errorCode,
        exitCode,
        signal,
        timedOut,
        outputLimitExceeded,
        failureKind,
        durationMs,
        stdoutBytes,
        stderrBytes,
        stdoutTruncated,
        stderrTruncated,
        isolation: built.isolation,
        unit,
        ...(forced ? { forced: true } : {}),
      };
      const auditError = await recordAudit(sandbox, auditEntry);
      sandbox.lastUsedAtMs = Date.now();
      resolve({
        ok,
        error: errorCode,
        message,
        runId,
        sandboxId: sandbox.id,
        language: languageKey,
        exitCode,
        signal,
        timedOut,
        outputLimitExceeded,
        failureKind,
        memoryLimitLikely: failureKind === 'memory',
        stdout,
        stderr,
        stdoutBytes,
        stderrBytes,
        stdoutTruncated,
        stderrTruncated,
        durationMs,
        network: networkInfo,
        isolation: built.isolation,
        unit,
        limits: {
          timeoutMs,
          memoryMb,
          cpuQuotaPercent,
          tasksMax,
          maxFileSizeMb,
          maxOutputBytes,
        },
        ...(auditError ? { auditError } : {}),
      });
    };

    try {
      child = spawn(built.command, built.args, {
        cwd: sandbox.workspace,
        env: built.spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      void finalize({ spawnError: error?.code || error?.message || String(error) });
      return;
    }

    child.on('error', (error) => {
      void finalize({ spawnError: error?.code || error?.message || String(error) });
    });
    child.on('close', (exitCode, signal) => {
      void finalize({ exitCode, signal });
    });

    const capture = (stream, chunks, isStdout) => {
      stream.on('data', (chunk) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        const observed = isStdout ? stdoutBytes : stderrBytes;
        const remaining = Math.max(0, maxOutputBytes - observed);
        if (remaining > 0) {
          chunks.push(buffer.length <= remaining ? buffer : buffer.subarray(0, remaining));
        }
        if (isStdout) {
          stdoutBytes += buffer.length;
          if (stdoutBytes > maxOutputBytes) stdoutTruncated = true;
        } else {
          stderrBytes += buffer.length;
          if (stderrBytes > maxOutputBytes) stderrTruncated = true;
        }
        if ((stdoutBytes > maxOutputBytes || stderrBytes > maxOutputBytes) && !outputLimitExceeded) {
          outputLimitExceeded = true;
          killTree();
        }
      });
    };
    capture(child.stdout, stdoutChunks, true);
    capture(child.stderr, stderrChunks, false);

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree();
      // If close never arrives (a stuck descendant), resolve after a grace
      // period; the process group has already been SIGKILLed.
      forceTimer = setTimeout(() => {
        void finalize({ exitCode: null, signal: 'SIGKILL', forced: true });
      }, 2000);
    }, timeoutMs);

    child.stdin.on('error', () => {});
    child.stdin.end(code);
  });
}

// ---------------------------------------------------------------------------
// Per-conversation registry (lazy creation + idle TTL)
// ---------------------------------------------------------------------------

/**
 * One script sandbox per (tenant, user, conversation), created lazily and
 * swept after the idle TTL. The key deliberately excludes subagentId: a
 * subagent shares the parent conversation's sandbox and workspace.
 */
export class ScriptSandboxRegistry {
  constructor(options = {}) {
    this.idleTtlMs = clampInt(options.idleTtlMs, 1000, 24 * 60 * 60 * 1000, DEFAULT_IDLE_TTL_MS);
    this.workspaceFor = typeof options.workspaceFor === 'function' ? options.workspaceFor : null;
    this.defaults = { ...options };
    delete this.defaults.workspaceFor;
    this.defaults.idleTtlMs = this.idleTtlMs;
    this.byKey = new Map();
  }

  _key(ctx) {
    return `${ctx?.tenantId || 'default'}\u0000${ctx?.userId || 'default'}\u0000${ctx?.conversationId || ''}`;
  }

  get(ctx) {
    const key = this._key(ctx);
    const sandbox = this.byKey.get(key);
    if (!sandbox) return null;
    if (sandbox.isExpired()) {
      sandbox.destroy();
      this.byKey.delete(key);
      return null;
    }
    return sandbox;
  }

  /**
   * Return the conversation's existing sandbox or create one. The workspace
   * comes from options.workspaceFor(ctx) unless overrides.workspace is set.
   * A subagent must pass the parent conversation context; subagentId is only
   * carried for audit attribution and is not part of the key.
   */
  getOrCreate(ctx, overrides = {}) {
    const existing = this.get(ctx);
    if (existing) {
      existing.touch();
      return existing;
    }
    const workspace = overrides.workspace || (this.workspaceFor ? this.workspaceFor(ctx) : ctx?.workspace);
    if (!workspace) throw codeError('WORKSPACE_REQUIRED', 'workspaceFor(ctx) 未返回 workspace');
    const sandbox = createScriptSandbox({
      ...this.defaults,
      ...overrides,
      tenantId: ctx?.tenantId || 'default',
      userId: ctx?.userId || 'default',
      conversationId: ctx?.conversationId || '',
      workspace,
    });
    this.byKey.set(this._key(ctx), sandbox);
    return sandbox;
  }

  sweep(at = Date.now()) {
    const removed = [];
    for (const [key, sandbox] of [...this.byKey]) {
      if (!sandbox.isExpired(at)) continue;
      sandbox.destroy();
      this.byKey.delete(key);
      removed.push(sandbox.id);
    }
    return removed;
  }

  destroy(ctx) {
    const key = this._key(ctx);
    const sandbox = this.byKey.get(key);
    if (!sandbox) return false;
    sandbox.destroy();
    this.byKey.delete(key);
    return true;
  }

  destroyAll() {
    const removed = [];
    for (const [key, sandbox] of [...this.byKey]) {
      sandbox.destroy();
      this.byKey.delete(key);
      removed.push(sandbox.id);
    }
    return removed;
  }

  list() {
    return [...this.byKey.values()].map((sandbox) => sandbox.describe());
  }

  get size() {
    return this.byKey.size;
  }
}

export default {
  SCRIPT_SANDBOX_VERSION,
  DEFAULT_LIMITS,
  DEFAULT_IDLE_TTL_MS,
  SCRIPT_LANGUAGES,
  detectCapabilities,
  createScriptSandbox,
  runScript,
  ScriptSandboxRegistry,
};
