/**
 * mirror-gateway/dsh-runtime.js
 *
 * Resolve the DSH executable at call time so an in-place upgrade of the bundled
 * runtime (dsh-standalone/scripts/update-dsh.mjs) takes effect for the next
 * task without restarting the gateway.
 *
 * Resolution order:
 *   1. MIRROR_DSH_BIN (explicit override, kept for tests / external runtimes)
 *   2. dsh-standalone/.dsh-runtime.json -> current version prefix
 *   3. legacy dsh-standalone/.dsh-runtime (the pre-upgrade layout)
 *   4. the configured default (may be missing; spawn then reports ENOENT)
 *
 * A pointer whose binary is missing never blocks the gateway: it falls back to
 * the legacy prefix and warns. DSH_HOME is untouched by upgrades, so sessions
 * are never migrated or lost when the binary changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config as mirrorConfig } from './config.js';
import { logger } from './logger.js';

const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;

/** True for a plain version token such as 0.3.0-rc.4 (no path separators). */
export function isSafeDshVersion(version) {
  return typeof version === 'string' && SAFE_VERSION.test(version);
}

/** True when `file` is an existing executable regular file (symlinks followed). */
export function isExecutableFile(file) {
  if (typeof file !== 'string' || !file) return false;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Read and normalize the runtime pointer. Returns null when the file is
 * missing, unreadable, malformed or lacks a safe `current` version.
 * @param {string} [pointerPath]
 */
export function readDshRuntimePointer(pointerPath = mirrorConfig.dshRuntimePointer) {
  const raw = readJson(pointerPath);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const current = isSafeDshVersion(raw.current) ? raw.current : null;
  if (!current) return null;
  const previous = isSafeDshVersion(raw.previous) ? raw.previous : null;
  const bin = typeof raw.bin === 'string' && raw.bin.trim() ? raw.bin.trim() : null;
  return {
    current,
    previous,
    bin,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    path: pointerPath,
  };
}

/** Version recorded by the legacy prefix's package.json, if readable. */
export function legacyDshVersion(config = mirrorConfig) {
  return versionFromPackageDir(config.dshLegacyDir);
}

/** `.../node_modules/@deepseek-ai/dsh/package.json` version under a prefix. */
function versionFromPackageDir(prefixDir) {
  if (!prefixDir) return null;
  const pkg = readJson(path.join(prefixDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
  if (pkg && isSafeDshVersion(pkg.version)) return pkg.version;
  // Fall back to an exact dependency declaration (a range such as ^x is not
  // a concrete installed version and is deliberately ignored).
  const top = readJson(path.join(prefixDir, 'package.json'));
  const dep = top && top.dependencies ? top.dependencies['@deepseek-ai/dsh'] : null;
  return isSafeDshVersion(dep) ? dep : null;
}

/** Derive the installed version from the npm prefix that contains `bin`. */
function versionFromBin(bin) {
  if (typeof bin !== 'string' || !bin) return null;
  const binDir = path.dirname(bin);
  if (path.basename(binDir) !== '.bin') return null;
  const nodeModules = path.dirname(binDir);
  if (path.basename(nodeModules) !== 'node_modules') return null;
  return versionFromPackageDir(path.dirname(nodeModules));
}

/** Absolute bin path for an installed version prefix. */
export function runtimeBinForVersion(config, version) {
  if (!isSafeDshVersion(version)) return null;
  return path.join(config.dshRuntimesDir, version, 'node_modules', '.bin', 'dsh');
}

/**
 * Absolute path of the pointer's current binary, or null when it is missing.
 * `pointer.bin` wins (it may legitimately point at the legacy prefix after a
 * rollback); otherwise the version prefix is derived from `pointer.current`.
 */
export function pointerBinPath(config, pointer) {
  if (!pointer || !pointer.current) return null;
  if (pointer.bin) {
    const candidate = path.isAbsolute(pointer.bin)
      ? pointer.bin
      : path.resolve(config.root, pointer.bin);
    if (isExecutableFile(candidate)) return candidate;
  }
  const candidate = runtimeBinForVersion(config, pointer.current);
  return candidate && isExecutableFile(candidate) ? candidate : null;
}

/**
 * Resolve the DSH executable for the next spawn.
 *
 * @param {object} [options]
 * @param {object} [options.config] config snapshot (defaults to the gateway's)
 * @param {object|null} [options.pointer] pre-read pointer (undefined = read it)
 * @param {Function} [options.warn] warning sink (defaults to logger.warn)
 * @returns {{bin:string, version:string|null, source:'env'|'pointer'|'legacy'|'missing', pointer:object|null, exists:boolean, warnings:string[]}}
 */
export function resolveDshBin({ config = mirrorConfig, pointer, warn } = {}) {
  const warnFn = typeof warn === 'function' ? warn : logger.warn;
  const warnings = [];
  const ptr = pointer === undefined ? readDshRuntimePointer(config.dshRuntimePointer) : pointer;

  // 1) Explicit MIRROR_DSH_BIN always wins, even when it points at a missing
  //    file: the caller asked for that exact binary.
  if (config.dshBinExplicit) {
    return {
      bin: config.dshBin,
      version: versionFromBin(config.dshBin),
      source: 'env',
      pointer: ptr,
      exists: isExecutableFile(config.dshBin),
      warnings,
    };
  }

  // 2) Pointer -> versioned prefix (or the bin recorded in the pointer).
  if (ptr && ptr.current) {
    const candidate = pointerBinPath(config, ptr);
    if (candidate) {
      return {
        bin: candidate,
        version: ptr.current,
        source: 'pointer',
        pointer: ptr,
        exists: true,
        warnings,
      };
    }
    const message = `DSH runtime pointer current=${ptr.current} has no usable binary; falling back to legacy ${config.dshLegacyBin}`;
    warnings.push(message);
    warnFn(message);
  } else if (fs.existsSync(config.dshRuntimePointer)) {
    const message = `DSH runtime pointer ${config.dshRuntimePointer} is invalid; falling back to legacy ${config.dshLegacyBin}`;
    warnings.push(message);
    warnFn(message);
  }

  // 3) Legacy prefix from the pre-upgrade layout.
  if (isExecutableFile(config.dshLegacyBin)) {
    return {
      bin: config.dshLegacyBin,
      version: legacyDshVersion(config),
      source: 'legacy',
      pointer: ptr,
      exists: true,
      warnings,
    };
  }

  // 4) Nothing usable; report honestly. Spawning this path yields ENOENT.
  const message = `no DSH runtime binary found (pointer=${ptr ? ptr.current : 'none'}, legacy=${config.dshLegacyBin})`;
  warnings.push(message);
  warnFn(message);
  return {
    bin: config.dshBin,
    version: versionFromBin(config.dshBin),
    source: 'missing',
    pointer: ptr,
    exists: false,
    warnings,
  };
}

/**
 * Run `<bin> --version` and extract the first x.y.z[-pre] token.
 * Never rejects; resolves null on failure/timeout.
 */
export function probeDshVersion(bin, { config = mirrorConfig, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    if (!isExecutableFile(bin)) return resolve(null);
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const child = execFile(
        bin,
        ['--version'],
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
          env: {
            ...process.env,
            DSH_HOME: config.dshHome,
            DSH_TELEMETRY_MODE: 'DISABLED',
            npm_config_cache: config.NPM_CACHE,
          },
        },
        (error, stdout, stderr) => {
          if (error) return done(null);
          const text = `${stdout || ''}\n${stderr || ''}`;
          const match = text.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
          done(match ? match[1] : null);
        },
      );
      child.on('error', () => done(null));
    } catch {
      done(null);
    }
  });
}

let versionCache = null;

/** Drop the cached health version (tests / manual diagnostics). */
export function clearDshVersionCache() {
  versionCache = null;
}

/**
 * Version for /api/mirror/health. Cheap when the pointer/package metadata
 * already names the version; otherwise `<bin> --version` runs once and is
 * cached per resolved binary. It never spawns on every health request.
 *
 * @param {object} [options]
 * @param {object} [options.config]
 * @param {number} [options.ttlMs]
 * @param {boolean} [options.force]
 */
export async function getDshVersion({ config = mirrorConfig, ttlMs = 300_000, force = false } = {}) {
  // Health must stay quiet: a broken pointer warning is emitted by the spawn
  // path (resolveDshBin) rather than on every health poll.
  const runtime = resolveDshBin({ config, warn: () => {} });
  const now = Date.now();
  // The key uses the version known without spawning (pointer/package.json), so
  // a probed version is still a cache hit on the next poll. A pointer switch
  // changes bin and/or source and invalidates the entry immediately.
  const key = `${runtime.source}|${runtime.bin}|${runtime.version || ''}`;
  if (!force && versionCache && versionCache.key === key && now - versionCache.at < ttlMs) {
    return { version: versionCache.version, bin: runtime.bin, source: runtime.source, cached: true };
  }
  let version = runtime.version || null;
  if (!version && runtime.exists) version = await probeDshVersion(runtime.bin, { config });
  versionCache = { key, bin: runtime.bin, source: runtime.source, version, at: now };
  return { version, bin: runtime.bin, source: runtime.source, cached: false };
}
