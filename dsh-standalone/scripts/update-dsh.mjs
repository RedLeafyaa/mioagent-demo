#!/usr/bin/env node
/**
 * dsh-standalone/scripts/update-dsh.mjs — v72-dshupgrade
 *
 * In-place updater for the bundled DeepSeek Harness CLI. Each version gets its
 * own workspace-local npm prefix:
 *
 *   dsh-standalone/.dsh-runtimes/<version>/node_modules/.bin/dsh
 *
 * and the active version is selected by an atomically written pointer file:
 *
 *   dsh-standalone/.dsh-runtime.json
 *   { "current": "<version>", "previous": "<version|null>",
 *     "updatedAt": "ISO", "bin": "<path relative to MIRROR_ROOT>" }
 *
 * The pre-upgrade dsh-standalone/.dsh-runtime prefix is kept untouched as the
 * legacy fallback. DSH_HOME (sessions / user data) is never migrated or
 * rewritten by an upgrade. The npm cache and every install prefix live inside
 * the workspace; there is no global installation.
 *
 * Usage:
 *   node dsh-standalone/scripts/update-dsh.mjs            # --check (default)
 *   node dsh-standalone/scripts/update-dsh.mjs --check
 *   node dsh-standalone/scripts/update-dsh.mjs --list
 *   node dsh-standalone/scripts/update-dsh.mjs --latest
 *   node dsh-standalone/scripts/update-dsh.mjs --to 0.3.0-rc.4
 *   node dsh-standalone/scripts/update-dsh.mjs --rollback
 *
 * Guarantees:
 *   - An install goes into a temporary directory first; the version directory
 *     only appears after `dsh --version` confirms the target version.
 *   - Before the pointer may switch, a compatibility preflight runs
 *     `dsh --version` plus `dsh --help` / `dsh --profile headless --help` /
 *     `dsh web --help` and checks the CLI flags this project depends on. A
 *     missing flag aborts the switch with the exact diff.
 *   - Any failure leaves the pointer byte-for-byte unchanged. The pointer is
 *     written via tmp file + fsync + rename only after every check passed.
 *   - The DSH package under node_modules is never patched or forked; only the
 *     public CLI surface / NDJSON events / patch YAML / MCP stdio / DSH_HOME
 *     layout are used (see CONTRACTS.md v4.11).
 *   - `--check` / `--latest` need the npm registry; `--list` / `--rollback`
 *     work offline. A registry failure never modifies anything.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
// Standalone pure-Node v4 config & runtime helpers (no mirror-gateway dependency)
function loadConfig() {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const dshDir = path.join(root, 'dsh-standalone');
  const dshHome = path.join(dshDir, '.dsh-home');
  const dshRuntimesDir = path.join(dshDir, '.dsh-runtimes');
  const dshRuntimePointer = path.join(dshDir, '.dsh-runtime.json');
  const dshLegacyBin = path.join(dshDir, '.dsh-runtime', 'node_modules', '.bin', 'dsh');
  const NPM_CACHE = path.join(dshDir, '.npm-cache');
  const dshBinExplicit = Boolean((process.env.MIRROR_DSH_BIN || '').trim());
  return { root, dshDir, dshHome, dshRuntimesDir, dshRuntimePointer, dshLegacyBin, NPM_CACHE, dshBinExplicit, dshBin: process.env.MIRROR_DSH_BIN || '' };
}
function isSafeDshVersion(v) {
  return typeof v === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(v.trim());
}
function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch { return false; }
}
function readDshRuntimePointer(pointerPath) {
  try {
    if (!fs.existsSync(pointerPath)) return null;
    const data = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
}
function runtimeBinForVersion(cfg, version) {
  return path.join(cfg.dshRuntimesDir, String(version), 'node_modules', '.bin', 'dsh');
}
function legacyDshVersion(cfg) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cfg.dshDir, '.dsh-runtime', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'));
    return pkg?.version || null;
  } catch { return null; }
}

const PACKAGE = '@deepseek-ai/dsh';
const config = loadConfig();

function log(message) {
  console.log(`[update-dsh] ${message}`);
}
function warn(message) {
  console.warn(`[update-dsh] 提示: ${message}`);
}
function fail(message) {
  throw new Error(message);
}

function tail(text, max = 600) {
  const value = String(text || '').trim().split(/\r?\n/).filter(Boolean).slice(-4).join(' | ');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** Isolated npm environment: empty npmrc files + cache directory. */
function npmEnv(extra = {}, cacheDir = config.NPM_CACHE) {
  ensureDir(cacheDir);
  const emptyUser = path.join(cacheDir, 'empty-user-npmrc');
  const emptyGlobal = path.join(cacheDir, 'empty-global-npmrc');
  if (!fs.existsSync(emptyUser)) fs.writeFileSync(emptyUser, '', 'utf8');
  if (!fs.existsSync(emptyGlobal)) fs.writeFileSync(emptyGlobal, '', 'utf8');
  return {
    ...process.env,
    DSH_HOME: config.dshHome,
    DSH_TELEMETRY_MODE: 'DISABLED',
    npm_config_cache: cacheDir,
    NPM_CONFIG_CACHE: cacheDir,
    npm_config_userconfig: emptyUser,
    NPM_CONFIG_USERCONFIG: emptyUser,
    npm_config_globalconfig: emptyGlobal,
    NPM_CONFIG_GLOBALCONFIG: emptyGlobal,
    npm_config_audit: 'false',
    NPM_CONFIG_AUDIT: 'false',
    npm_config_fund: 'false',
    NPM_CONFIG_FUND: 'false',
    npm_config_update_notifier: 'false',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    npm_config_progress: 'false',
    NPM_CONFIG_PROGRESS: 'false',
    npm_config_global: 'false',
    NPM_CONFIG_GLOBAL: 'false',
    ...extra,
  };
}

function runNpm(args, { timeoutMs = 300_000, env = {}, cacheDir = config.NPM_CACHE } = {}) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, args, {
    cwd: config.root,
    env: npmEnv(env, cacheDir),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return result;
}

/** Ephemeral npm cache for read-only registry lookups (no workspace writes). */
function withTempNpmCache(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-update-npm-'));
  try {
    fs.writeFileSync(path.join(dir, 'empty-user-npmrc'), '', 'utf8');
    fs.writeFileSync(path.join(dir, 'empty-global-npmrc'), '', 'utf8');
    return fn(dir);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Ask npm for the registry's latest @deepseek-ai/dsh version. */
function registryLatest() {
  let result;
  try {
    result = withTempNpmCache((cacheDir) =>
      runNpm(['view', PACKAGE, 'version', 'dist-tags', '--json'], { timeoutMs: 60_000, cacheDir }),
    );
  } catch (error) {
    fail(`无法访问 npm registry：${error?.message || error}`);
  }
  if (result.error) {
    fail(`无法访问 npm registry：${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = tail(`${result.stderr || ''}\n${result.stdout || ''}`);
    fail(
      `无法从 npm registry 获取 ${PACKAGE} 版本（npm 退出码 ${result.status}）` +
        (detail ? `：${detail}` : ''),
    );
  }
  let data;
  try {
    data = JSON.parse(String(result.stdout || '').trim());
  } catch {
    fail('npm registry 返回了无法解析的版本信息');
  }
  const candidates = [];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const distTags = data['dist-tags'];
    if (distTags && typeof distTags.latest === 'string') candidates.push(distTags.latest);
    if (typeof data.version === 'string') candidates.push(data.version);
    else if (Array.isArray(data.version)) candidates.push(...data.version);
  } else if (typeof data === 'string') {
    candidates.push(data);
  }
  for (const candidate of candidates) {
    if (isSafeDshVersion(candidate)) return candidate;
  }
  fail(`npm registry 返回的版本号无法识别：${JSON.stringify(data).slice(0, 200)}`);
}

/** Current managed runtime (pointer first, then legacy). Env override is not used here. */
function managedCurrent() {
  const pointer = readDshRuntimePointer(config.dshRuntimePointer);
  if (pointer && pointer.current) {
    const bin = pointer.bin
      ? (path.isAbsolute(pointer.bin) ? pointer.bin : path.resolve(config.root, pointer.bin))
      : runtimeBinForVersion(config, pointer.current);
    return {
      version: pointer.current,
      previous: pointer.previous,
      bin,
      source: isExecutableFile(bin) ? 'pointer' : 'pointer-missing',
      pointer,
    };
  }
  const legacyVersion = legacyDshVersion(config);
  if (isExecutableFile(config.dshLegacyBin)) {
    return { version: legacyVersion, previous: null, bin: config.dshLegacyBin, source: 'legacy', pointer: null };
  }
  return { version: legacyVersion, previous: null, bin: config.dshLegacyBin, source: 'none', pointer: null };
}

function formatCurrent(current) {
  const version = current.version || '未知';
  const where = current.source === 'legacy'
    ? 'legacy .dsh-runtime'
    : current.source === 'pointer'
      ? '指针 .dsh-runtime.json'
      : current.source === 'pointer-missing'
        ? '指针（二进制缺失）'
        : '未安装';
  return `${version}（${where}）`;
}

function printHeader() {
  log(`工作区: ${config.root}`);
  log(`运行时目录: ${config.dshRuntimesDir}`);
  log(`指针文件: ${config.dshRuntimePointer}`);
  if (config.dshBinExplicit) {
    warn(`已设置 MIRROR_DSH_BIN=${config.dshBin}；网关会优先使用该二进制，升级指针不会覆盖它。`);
  }
}

/** Installed version directories (newest name last), plus legacy if present. */
function installedVersions() {
  const versions = [];
  let entries = [];
  try {
    entries = fs.readdirSync(config.dshRuntimesDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeDshVersion(entry.name)) continue;
    const bin = runtimeBinForVersion(config, entry.name);
    versions.push({ version: entry.name, bin, ok: isExecutableFile(bin), legacy: false });
  }
  versions.sort((a, b) => a.version.localeCompare(b.version));
  const legacyVersion = legacyDshVersion(config);
  if (isExecutableFile(config.dshLegacyBin)) {
    versions.push({
      version: legacyVersion || 'unknown',
      bin: config.dshLegacyBin,
      ok: true,
      legacy: true,
    });
  }
  return versions;
}

function list() {
  printHeader();
  const current = managedCurrent();
  const versions = installedVersions();
  if (!versions.length) {
    log('尚未安装任何 DSH 运行时。');
  } else {
    log('已安装版本:');
    for (const item of versions) {
      const isCurrent = item.version === current.version &&
        (current.source === 'legacy' ? item.legacy : !item.legacy);
      const tags = [
        item.legacy ? 'legacy' : '',
        isCurrent ? '当前' : '',
        item.ok ? '' : '二进制缺失',
      ].filter(Boolean).join(', ');
      console.log(`  ${isCurrent ? '*' : ' '} ${item.version}${tags ? `  [${tags}]` : ''}`);
    }
  }
  log(`当前版本: ${formatCurrent(current)}`);
  if (current.previous) log(`上一版本（可回滚）: ${current.previous}`);
  return 0;
}

function check() {
  printHeader();
  const current = managedCurrent();
  log(`当前版本: ${formatCurrent(current)}`);
  // Compatibility preflight of the active runtime: the flags the gateway
  // relies on must still exist. Read-only (throwaway DSH_HOME).
  if (current.version && current.bin && isExecutableFile(current.bin)) {
    try {
      const report = checkCompatibility(current.bin, current.version);
      log(`当前运行时兼容性预检: 通过（${report.flagSummary}）`);
    } catch (error) {
      console.warn(`[update-dsh] 警告: 当前运行时兼容性预检未通过：${error?.message || error}`);
    }
  } else {
    log('当前运行时二进制不存在，跳过兼容性预检。');
  }
  let latest;
  try {
    latest = registryLatest();
  } catch (error) {
    console.error(`[update-dsh] 错误: ${error?.message || error}`);
    console.error('[update-dsh] 未修改任何文件。请检查网络或 npm registry 配置后重试；离线时可用 --list 查看已安装版本。');
    return 1;
  }
  log(`npm registry 最新版本: ${latest}`);
  if (current.version === latest) {
    log('已是最新版本，无需升级。');
  } else {
    log(`可升级: ${current.version || '未知'} -> ${latest}`);
    log(`运行 node dsh-standalone/scripts/update-dsh.mjs --to ${latest} 或 --latest 执行升级。`);
  }
  return 0;
}

/** Path to write into the pointer: relative to MIRROR_ROOT when possible. */
function relativeBin(bin) {
  const rel = path.relative(config.root, bin);
  if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return bin;
}

/** tmp + fsync + rename. A failure before rename leaves the old pointer intact. */
function writePointerAtomic(data) {
  const pointerPath = config.dshRuntimePointer;
  ensureDir(path.dirname(pointerPath));
  const tmp = `${pointerPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* fsync is best effort on some filesystems */ }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, pointerPath);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Public/stable interface surface the gateway depends on. Keep this list in
 * sync with CONTRACTS.md (v4.11) and dsh-standalone/README.md. A missing flag
 * means the new DSH release needs an adapter before the pointer may switch.
 */
const COMPATIBILITY_GROUPS = [
  {
    id: 'top-level',
    label: 'dsh --help',
    args: ['--help'],
    flags: ['--profile', '--patch', '--version'],
  },
  {
    id: 'headless',
    label: 'dsh --profile headless --help',
    args: ['--profile', 'headless', '--help'],
    flags: ['--json', '--session-id', '--permission-mode', '--approval-policy', '--add-dir'],
  },
  {
    id: 'web',
    label: 'dsh web --help',
    args: ['web', '--help'],
    flags: ['--port', '--host', '--no-open'],
  },
];

/** Run `fn(dshHome)` with an existing or throwaway DSH_HOME (never ~/.dsh). */
function withDshHome(existing, fn) {
  if (existing) return fn(existing);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-update-precheck-'));
  try {
    return fn(home);
  } finally {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function runDsh(bin, args, { dshHome, timeoutMs = 30_000 } = {}) {
  return spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    env: {
      ...process.env,
      DSH_HOME: dshHome || config.dshHome,
      DSH_TELEMETRY_MODE: 'DISABLED',
      npm_config_cache: config.NPM_CACHE,
    },
  });
}

/** `<bin> --version` must contain the expected version. */
function verifyVersion(bin, expected, { dshHome } = {}) {
  if (!isExecutableFile(bin)) fail(`DSH 二进制不存在或不可执行：${bin}`);
  return withDshHome(dshHome, (home) => {
    const result = runDsh(bin, ['--version'], { dshHome: home });
    if (result.error) fail(`无法运行 ${bin} --version：${result.error.message}`);
    if (result.status !== 0) {
      const detail = tail(result.stderr || result.stdout);
      fail(`${bin} --version 退出码 ${result.status}${detail ? `：${detail}` : ''}`);
    }
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    if (!output.includes(expected)) {
      fail(`版本校验失败：期望 ${expected}，实际输出 "${tail(output, 200)}"`);
    }
  });
}

/**
 * Compatibility preflight run before the pointer may switch:
 *   dsh --version                    -> target version
 *   dsh --help                       -> --profile --patch --version
 *   dsh --profile headless --help    -> --json --session-id --permission-mode
 *                                       --approval-policy --add-dir
 *   dsh web --help                   -> --port --host --no-open
 * Uses a throwaway DSH_HOME so user data is never touched. Throws with the
 * exact missing flags; callers must not write the pointer on failure.
 */
function checkCompatibility(bin, version) {
  if (!isExecutableFile(bin)) fail(`DSH 二进制不存在或不可执行：${bin}`);
  return withDshHome(undefined, (home) => {
    const versionResult = runDsh(bin, ['--version'], { dshHome: home });
    if (versionResult.error) {
      fail(`兼容性预检无法运行 ${bin} --version：${versionResult.error.message}`);
    }
    if (versionResult.status !== 0) {
      const detail = tail(versionResult.stderr || versionResult.stdout);
      fail(`兼容性预检：${bin} --version 退出码 ${versionResult.status}${detail ? `：${detail}` : ''}`);
    }
    const versionOutput = `${versionResult.stdout || ''}\n${versionResult.stderr || ''}`;
    if (!versionOutput.includes(version)) {
      fail(`兼容性预检：版本校验失败（期望 ${version}，实际 "${tail(versionOutput, 200)}"）`);
    }
    const missing = [];
    const passedFlags = [];
    for (const group of COMPATIBILITY_GROUPS) {
      const result = runDsh(bin, group.args, { dshHome: home });
      const output = `${result.stdout || ''}\n${result.stderr || ''}`;
      if (result.error) {
        missing.push(`${group.label}: 无法运行（${result.error.message}）`);
        continue;
      }
      if (result.status !== 0) {
        const detail = tail(result.stderr || result.stdout);
        missing.push(`${group.label}: 退出码 ${result.status}${detail ? `（${detail}）` : ''}`);
        continue;
      }
      for (const flag of group.flags) {
        if (output.includes(flag)) passedFlags.push(flag);
        else missing.push(`${group.label}: 缺少 ${flag}`);
      }
    }
    if (missing.length) {
      fail(`兼容性预检未通过，拒绝切换指针：${missing.join('；')}`);
    }
    return { version, passedFlags, flagSummary: passedFlags.join(' ') };
  });
}

/** Find an installed binary for a version: version prefix first, then legacy. */
function findBinForVersion(version) {
  const versionBin = runtimeBinForVersion(config, version);
  if (versionBin && isExecutableFile(versionBin)) return versionBin;
  if (legacyDshVersion(config) === version && isExecutableFile(config.dshLegacyBin)) {
    return config.dshLegacyBin;
  }
  return null;
}

/** Point `current` at a verified binary and record the old version. */
function switchPointer(version, bin, { prechecked = false } = {}) {
  if (!isExecutableFile(bin)) fail(`目标二进制不存在或不可执行：${bin}`);
  if (!prechecked) checkCompatibility(bin, version);
  const pointer = readDshRuntimePointer(config.dshRuntimePointer);
  if (pointer && pointer.current === version) {
    log(`指针已指向 ${version}，未修改指针。`);
    return;
  }
  let previous = pointer ? pointer.previous : null;
  if (pointer && pointer.current && pointer.current !== version) {
    previous = pointer.current;
  } else if (!pointer) {
    // No pointer yet: the legacy prefix is the old version (if any).
    const legacyVersion = legacyDshVersion(config);
    if (legacyVersion && legacyVersion !== version) previous = legacyVersion;
  }
  if (previous === version) previous = null;
  const next = {
    current: version,
    previous: previous || null,
    updatedAt: new Date().toISOString(),
    bin: relativeBin(bin),
  };
  writePointerAtomic(next);
  log(`已切换指针: current=${next.current}, previous=${next.previous || 'null'}`);
  log(`指针文件: ${config.dshRuntimePointer}`);
  log(`bin: ${next.bin}`);
}

/** Install a version into its own prefix, verify it, then switch the pointer. */
function installVersion(version) {
  if (!isSafeDshVersion(version)) fail(`非法版本号：${version}`);
  const finalDir = path.join(config.dshRuntimesDir, version);
  const finalBin = runtimeBinForVersion(config, version);

  if (fs.existsSync(finalDir)) {
    log(`版本目录已存在：${finalDir}`);
    if (!isExecutableFile(finalBin)) {
      fail(`版本目录已存在但缺少可执行文件：${finalBin}。请先手动清理该目录后重试。`);
    }
    try {
      checkCompatibility(finalBin, version);
    } catch (error) {
      fail(`${error?.message || error}（版本目录已存在，未自动删除；请修复或手动清理 ${finalDir} 后重试）`);
    }
    log(`兼容性预检通过（${version}）`);
    switchPointer(version, finalBin, { prechecked: true });
    return;
  }

  ensureDir(config.dshRuntimesDir);
  ensureDir(config.NPM_CACHE);
  const tmpDir = path.join(
    config.dshRuntimesDir,
    `.tmp-${version}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  );
  let moved = false;
  let published = false;
  try {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      `${JSON.stringify({ name: 'dsh-runtime', private: true, dependencies: { [PACKAGE]: version } }, null, 2)}\n`,
      'utf8',
    );
    log(`开始安装 ${PACKAGE}@${version}`);
    log(`临时目录: ${tmpDir}`);
    log(`npm 缓存: ${config.NPM_CACHE}（仅工作区，禁止全局安装）`);

    const result = runNpm(
      [
        'install',
        '--prefix', tmpDir,
        '--cache', config.NPM_CACHE,
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '--save-exact',
        '--no-progress',
        `${PACKAGE}@${version}`,
      ],
      { env: { npm_config_prefix: tmpDir, NPM_CONFIG_PREFIX: tmpDir } },
    );
    if (result.error) fail(`npm 安装失败：${result.error.message}`);
    if (result.status !== 0) {
      fail(`npm 安装失败（退出码 ${result.status}）${tail(result.stderr || result.stdout) ? `：${tail(result.stderr || result.stdout)}` : ''}`);
    }

    const tmpBin = path.join(tmpDir, 'node_modules', '.bin', 'dsh');
    if (!isExecutableFile(tmpBin)) {
      fail(`安装完成但未找到可执行文件：${tmpBin}`);
    }
    verifyVersion(tmpBin, version);

    // Publish the version directory only after the binary passed verification.
    try {
      fs.renameSync(tmpDir, finalDir);
      moved = true;
      published = true;
    } catch (error) {
      if (fs.existsSync(finalDir) && isExecutableFile(finalBin)) {
        // Another updater won the race; the temp copy is removed by finally
        // and the existing copy is preflighted below.
      } else {
        throw error;
      }
    }

    // Compatibility preflight after the version directory is in place. On
    // failure the pointer is untouched; a directory created by this run is
    // removed so no incompatible runtime is left behind.
    try {
      checkCompatibility(finalBin, version);
    } catch (error) {
      if (published) {
        try { fs.rmSync(finalDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
      throw error;
    }
    log(`兼容性预检通过（${version}）`);
    log(`版本目录就绪: ${finalDir}`);
    switchPointer(version, finalBin, { prechecked: true });
  } finally {
    if (!moved) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

/** Switch back to `previous`; the pointer is only touched after verification. */
function rollback() {
  const pointer = readDshRuntimePointer(config.dshRuntimePointer);
  if (!pointer) {
    fail('没有可回滚的指针记录（.dsh-runtime.json 不存在或无效），未修改任何文件。');
  }
  if (!pointer.previous) {
    fail('指针没有记录 previous，无法回滚，未修改任何文件。');
  }
  const target = pointer.previous;
  if (pointer.current === target) {
    fail('current 与 previous 相同，无法回滚，未修改任何文件。');
  }
  const bin = findBinForVersion(target);
  if (!bin) {
    fail(`上一版本 ${target} 的二进制不存在（版本目录与 legacy 均不可用），未修改指针。`);
  }
  checkCompatibility(bin, target);
  log(`兼容性预检通过（${target}）`);
  switchPointer(target, bin, { prechecked: true });
  log(`已回滚到 ${target}（previous=${pointer.current}）`);
}

function usage() {
  console.log(`用法:
  node dsh-standalone/scripts/update-dsh.mjs [--check]   查看当前版本与 registry 最新版本（默认）
  node dsh-standalone/scripts/update-dsh.mjs --list      列出已安装版本与当前版本（离线可用）
  node dsh-standalone/scripts/update-dsh.mjs --latest    安装 registry 最新版本并切换
  node dsh-standalone/scripts/update-dsh.mjs --to <版本> 安装指定版本并切换（如 0.3.0-rc.4）
  node dsh-standalone/scripts/update-dsh.mjs --rollback  切回指针记录的 previous（离线可用）

说明:
  - 每个版本安装在 dsh-standalone/.dsh-runtimes/<version>/，使用工作区 .npm-cache；
    禁止全局安装。旧 dsh-standalone/.dsh-runtime 保留为 legacy 回退。
  - 指针文件 dsh-standalone/.dsh-runtime.json 采用 tmp+rename 原子写入；
    任何安装/校验失败都不会改动指针。
  - 兼容性预检（--check / --to / --latest / --rollback）：
      dsh --version                    目标版本
      dsh --help                       --profile --patch --version
      dsh --profile headless --help    --json --session-id --permission-mode
                                       --approval-policy --add-dir
      dsh web --help                   --port --host --no-open
    预检使用临时 DSH_HOME；任一 flag 缺失或命令失败都会拒绝切换指针并列出差异。
  - 升级只切换可执行文件，不迁移、不修改 DSH_HOME 中的会话与用户数据。
  - 环境变量: MIRROR_ROOT / MIRROR_DSH_RUNTIME_DIR / MIRROR_DSH_RUNTIME_POINTER
    可改变工作区、版本目录与指针位置；npm registry 沿用 npm 配置。`);
}

function parseArgs(argv) {
  const actions = [];
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { help = true; continue; }
    if (arg === '--check') { actions.push({ action: 'check' }); continue; }
    if (arg === '--list') { actions.push({ action: 'list' }); continue; }
    if (arg === '--rollback') { actions.push({ action: 'rollback' }); continue; }
    if (arg === '--latest') { actions.push({ action: 'latest' }); continue; }
    if (arg === '--to') {
      if (i + 1 >= argv.length) fail('--to 需要一个版本号参数');
      actions.push({ action: 'to', version: argv[i + 1] });
      i += 1;
      continue;
    }
    if (arg.startsWith('--to=')) {
      actions.push({ action: 'to', version: arg.slice('--to='.length) });
      continue;
    }
    fail(`未知参数：${arg}（使用 --help 查看用法）`);
  }
  if (help) return { help: true, action: null, version: null };
  if (actions.length > 1) {
    fail('一次只能执行一个操作（--check / --list / --rollback / --to / --latest）');
  }
  const selected = actions[0] || { action: 'check' };
  if (selected.action === 'to' && !isSafeDshVersion(selected.version)) {
    fail(`非法版本号：${selected.version}`);
  }
  return { help: false, action: selected.action, version: selected.version || null };
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`[update-dsh] 错误: ${error?.message || error}`);
    console.error('[update-dsh] 未修改任何文件。');
    return 2;
  }
  if (args.help) {
    usage();
    return 0;
  }
  try {
    switch (args.action) {
      case 'check':
        return check();
      case 'list':
        return list();
      case 'rollback':
        rollback();
        return 0;
      case 'to':
        printHeader();
        installVersion(args.version);
        return 0;
      case 'latest': {
        printHeader();
        const latest = registryLatest();
        log(`npm registry 最新版本: ${latest}`);
        installVersion(latest);
        return 0;
      }
      default:
        fail(`未知操作：${args.action}`);
    }
  } catch (error) {
    console.error(`[update-dsh] 错误: ${error?.message || error}`);
    console.error('[update-dsh] 操作失败；指针未被修改（临时目录已清理）。');
    return 1;
  }
  return 0;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error(`[update-dsh] 未预期的错误: ${error?.stack || error}`);
  process.exitCode = 1;
});
