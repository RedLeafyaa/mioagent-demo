// Local Chromium runtime (v2.0).
// - detects a real Chromium/Chrome binary (CHROME_PATH -> ms-playwright ->
//   PATH), preferring the newest ms-playwright build
// - one Chromium child process per session with an isolated profile under
//   /tmp/muse-profiles/<sessionId>
// - one Xvfb display per session (headed mode preferred); headless=new is only
//   used when Xvfb is unavailable or the headed launch fails
// - loopback CDP on 19222-19299, reusing cdp-client.js / screencast-session.js
// - DELETE kills the Chromium/Xvfb process groups and removes the profile
import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { CdpClient, getCdpTarget, getCdpVersion } from './cdp-client.js';
import { validateQuality, validateViewport } from './quality.js';
import { validateUrl } from './input-validator.js';
import { SessionCreateError, SessionLimitError, SessionNotFoundError } from './container-manager.js';
import { logger } from './logger.js';
import { getConfig } from './config.js';

const execFileAsync = promisify(execFile);
const DEFAULT_PROFILE_ROOT = '/tmp/muse-profiles';
const DEFAULT_DISPLAY_MIN = 100;
const DEFAULT_DISPLAY_MAX = 199;
const XVFB_SCREEN = '1920x1200x24';
const DETECTION_TTL_MS = 5000;

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isExecutableFile(file) {
  try {
    return fs.statSync(file).isFile() && (fs.accessSync(file, fs.constants.X_OK), true);
  } catch {
    return false;
  }
}

function findPlaywrightChrome(playwrightRoot = getConfig().playwrightRoot) {
  try {
    const entries = fs.readdirSync(playwrightRoot, { withFileTypes: true });
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const match = /^chromium-(\d+)$/.exec(entry.name);
      if (!match) continue;
      const full = path.join(playwrightRoot, entry.name, 'chrome-linux64', 'chrome');
      if (!isExecutableFile(full)) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(full).mtimeMs;
      } catch {
        // ignore
      }
      candidates.push({ full, version: Number(match[1]), mtime });
    }
    candidates.sort((a, b) => b.version - a.version || b.mtime - a.mtime);
    return candidates[0]?.full || null;
  } catch {
    return null;
  }
}

function findInPath(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    if (name.includes('/')) {
      if (isExecutableFile(name)) return name;
      continue;
    }
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

let detectionCache = null;
let detectionAt = 0;

export function detectLocalChrome({ force = false } = {}) {
  if (!force && detectionCache && Date.now() - detectionAt < DETECTION_TTL_MS) {
    return detectionCache;
  }
  let chromePath = null;
  let reason = null;
  // v68-portable: CHROME_PATH / MIRROR_PLAYWRIGHT_ROOT come from config.js.
  const cfg = getConfig();
  const envPath = cfg.chromePath;
  if (envPath && envPath.trim()) {
    const candidate = path.resolve(envPath.trim());
    if (isExecutableFile(candidate)) {
      chromePath = candidate;
    } else {
      reason = `CHROME_PATH 不可执行：${candidate}`;
      logger.warn('[local-chrome] CHROME_PATH is not executable', { path: candidate });
    }
  }
  if (!chromePath) chromePath = findPlaywrightChrome(cfg.playwrightRoot);
  if (!chromePath) {
    chromePath = findInPath(['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']);
  }
  const xvfbPath = findInPath(['Xvfb']) || (isExecutableFile('/usr/bin/Xvfb') ? '/usr/bin/Xvfb' : null);
  const result = {
    available: Boolean(chromePath),
    path: chromePath,
    reason: chromePath ? null : reason || 'local Chromium not found (CHROME_PATH / ms-playwright / PATH)',
    xvfbAvailable: Boolean(xvfbPath),
    xvfbPath,
    headlessFallback: !xvfbPath,
  };
  detectionCache = result;
  detectionAt = Date.now();
  return result;
}

export class LocalChromeUnavailableError extends Error {
  constructor(reason) {
    super(reason || 'local Chromium unavailable');
    this.name = 'LocalChromeUnavailableError';
    this.code = 'BROWSER_UNAVAILABLE';
    this.reason = reason || 'local Chromium unavailable';
  }
}

function captureOutput(child, maxBytes = 32 * 1024) {
  let buffer = '';
  const append = (chunk) => {
    buffer += chunk.toString('utf8');
    if (buffer.length > maxBytes) buffer = buffer.slice(-maxBytes);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return { tail: () => buffer.trim() };
}

function signalGroup(pid, signal) {
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        // ignore
      }
    }
    return false;
  }
}

function groupAlive(pid) {
  if (!pid) return false;
  // A process that has exited but not yet been reaped (zombie) still answers
  // kill(-pgid, 0), so the naive check reports the group as alive. Scan /proc
  // and only count non-zombie members. Fall back to kill(-pid, 0) if /proc is
  // unavailable.
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      let stat;
      try {
        stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      } catch {
        continue; // process vanished while scanning
      }
      // /proc/<pid>/stat: pid (comm) state ppid pgrp ...
      const close = stat.lastIndexOf(')');
      if (close < 0) continue;
      const rest = stat.slice(close + 2).trim().split(' ');
      const state = rest[0];
      const pgrp = Number(rest[2]);
      if (pgrp === pid && state !== 'Z') return true;
    }
    return false;
  } catch {
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

async function terminateProcessTree(child, { graceMs = 3000, label = 'process' } = {}) {
  if (!child || !child.pid) return { ok: true, alreadyGone: true };
  const pid = child.pid;
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  if (child.exitCode !== null || child.signalCode !== null) resolveExit();
  else child.once('exit', () => resolveExit());
  signalGroup(pid, 'SIGTERM');
  const exited = await Promise.race([
    exitPromise.then(() => true),
    sleep(graceMs).then(() => false),
  ]);
  if (!exited || groupAlive(pid)) {
    signalGroup(pid, 'SIGKILL');
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    await Promise.race([exitPromise, sleep(1000)]);
  }
  // SIGKILL is delivered asynchronously: give the kernel/init a short window
  // to reap the group before declaring cleanup failed. Remaining zombies are
  // ignored by groupAlive() above.
  if (groupAlive(pid)) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && groupAlive(pid)) {
      await sleep(100);
    }
  }
  const gone = child.exitCode !== null || child.signalCode !== null;
  const groupGone = !groupAlive(pid);
  if (!gone || !groupGone) {
    logger.warn(`[local-chrome] ${label} still alive after kill`, {
      pid,
      exited: gone,
      groupGone,
    });
  }
  return { ok: gone && groupGone, exited };
}

async function waitForDisplay(display, child, timeoutMs) {
  const lockPath = `/tmp/.X${display}-lock`;
  const socketPath = `/tmp/.X11-unix/X${display}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(lockPath) || fs.existsSync(socketPath)) {
      // Give Xvfb a moment to finish initializing before Chrome connects.
      await sleep(200);
      return child.exitCode === null && child.signalCode === null;
    }
    if (child.exitCode !== null || child.signalCode !== null) return false;
    await sleep(100);
  }
  return false;
}

export class LocalChromeManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.profileRoot = options.profileRoot || process.env.MIRROR_PROFILE_ROOT || DEFAULT_PROFILE_ROOT;
    this.maxSessions = options.maxSessions || envInt('MIRROR_MAX_SESSIONS', envInt('MAX_SESSIONS', 3));
    this.detachedTtlSec = options.detachedTtlSec || envInt('DETACHED_TTL_SEC', 120);
    this.idleTtlSec = options.idleTtlSec || envInt('IDLE_TTL_SEC', 600);
    this.maxSessionTtlSec = options.maxSessionTtlSec || envInt('MAX_SESSION_TTL_SEC', 3600);
    this.cdpPortMin = options.cdpPortMin || envInt('MIRROR_CDP_PORT_MIN', 19222);
    this.cdpPortMax = options.cdpPortMax || envInt('MIRROR_CDP_PORT_MAX', 19299);
    this.displayMin = options.displayMin || envInt('MIRROR_XVFB_DISPLAY_MIN', DEFAULT_DISPLAY_MIN);
    this.displayMax = options.displayMax || envInt('MIRROR_XVFB_DISPLAY_MAX', DEFAULT_DISPLAY_MAX);
    this.cdpReadyTimeoutMs = options.cdpReadyTimeoutMs || envInt('MIRROR_CDP_READY_TIMEOUT_MS', 30000);
    this.xvfbReadyTimeoutMs = options.xvfbReadyTimeoutMs || envInt('MIRROR_XVFB_READY_TIMEOUT_MS', 5000);
    this.reaperIntervalMs = options.reaperIntervalMs || envInt('MIRROR_REAPER_INTERVAL_MS', 5000);
    this.forceHeadless = process.env.MIRROR_LOCAL_HEADLESS === '1';
    this.chromePathOverride = options.chromePath || null;
    this.xvfbPathOverride = options.xvfbPath || null;
    // Optional seed profile: a real, logged-in Chrome profile whose cookies
    // (e.g. Akamai _abck/bm_sz) are cloned into every sandbox so sites that
    // block cold automation profiles (OpenTable, etc.) load normally.
    this.seedProfileDir = options.seedProfileDir || process.env.MIRROR_SEED_PROFILE_DIR || '';
    this.chromeInfo = detectLocalChrome({ force: true });

    this.sessions = new Map();
    this.reservedPorts = new Set();
    this.reservedDisplays = new Set();
    this.creating = 0;
    this.stopping = false;
    this.reaperTimer = null;
    this.startReaper();
  }

  getInfo() {
    const detected = detectLocalChrome();
    const chromePath = this.chromePathOverride || detected.path;
    const xvfbPath = this.xvfbPathOverride || detected.xvfbPath;
    const available = this.chromePathOverride ? isExecutableFile(this.chromePathOverride) : detected.available;
    return {
      available,
      path: chromePath || null,
      reason: available ? null : this.chromePathOverride ? 'CHROME_PATH 不可执行' : detected.reason,
      xvfbAvailable: Boolean(xvfbPath),
      xvfbPath: xvfbPath || null,
      headlessFallback: !xvfbPath,
    };
  }

  startReaper() {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => this.reap(), this.reaperIntervalMs);
    this.reaperTimer.unref?.();
  }

  async init() {
    this.chromeInfo = this.getInfo();
    if (!this.chromeInfo.available) {
      logger.info('[local-chrome] unavailable', { reason: this.chromeInfo.reason });
      return;
    }
    try {
      await fsp.mkdir(this.profileRoot, { recursive: true, mode: 0o700 });
    } catch (error) {
      logger.warn('[local-chrome] cannot create profile root', {
        root: this.profileRoot,
        error: error?.message || String(error),
      });
    }
    try {
      const { stdout } = await execFileAsync(this.chromeInfo.path, ['--version'], { timeout: 3000 });
      logger.info('[local-chrome] detected', {
        chromePath: this.chromeInfo.path,
        version: String(stdout || '').trim(),
        xvfbPath: this.chromeInfo.xvfbPath,
        headedPreferred: !this.forceHeadless && this.chromeInfo.xvfbAvailable,
        profileRoot: this.profileRoot,
      });
    } catch (error) {
      logger.warn('[local-chrome] chrome --version failed', {
        chromePath: this.chromeInfo.path,
        error: error?.message || String(error),
      });
    }
  }

  getSession(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  listSessions() {
    return [...this.sessions.values()]
      .filter((session) => session.status === 'active')
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .map((session) => ({
        sessionId: session.sessionId,
        status: session.status,
        runtime: session.runtime,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        viewport: { ...session.viewport },
        quality: session.quality,
        // v3.2 sandbox lifecycle observability (used by smoke/E2E TTL checks).
        sandboxKeep: session.sandboxKeep === true,
        idleTtlSec: this.idleTtlSec,
        lastActivityAt: new Date(session.lastActivityAt || session.createdAtMs).toISOString(),
        clients: session.clients || 0,
      }));
  }

  async isPortFree(port) {
    return new Promise((resolve) => {
      const tester = net.createServer();
      tester.once('error', () => resolve(false));
      tester.once('listening', () => {
        tester.close(() => resolve(true));
      });
      tester.listen({ port, host: '127.0.0.1', exclusive: true });
    });
  }

  async reservePort() {
    const used = new Set();
    for (const session of this.sessions.values()) used.add(session.cdpPort);
    for (const port of this.reservedPorts) used.add(port);
    for (let port = this.cdpPortMin; port <= this.cdpPortMax; port += 1) {
      if (used.has(port)) continue;
      this.reservedPorts.add(port);
      if (await this.isPortFree(port)) return port;
      this.reservedPorts.delete(port);
    }
    throw new SessionCreateError(`没有可用的本地 CDP 端口 (${this.cdpPortMin}-${this.cdpPortMax})`);
  }

  displayLockPath(display) {
    return `/tmp/.X${display}-lock`;
  }

  displaySocketPath(display) {
    return `/tmp/.X11-unix/X${display}`;
  }

  isDisplayFree(display) {
    return (
      !this.reservedDisplays.has(display) &&
      !fs.existsSync(this.displayLockPath(display)) &&
      !fs.existsSync(this.displaySocketPath(display))
    );
  }

  reserveDisplay() {
    for (let display = this.displayMin; display <= this.displayMax; display += 1) {
      if (this.isDisplayFree(display)) {
        this.reservedDisplays.add(display);
        return display;
      }
    }
    return null;
  }

  async cleanupDisplay(display) {
    this.reservedDisplays.delete(display);
    for (const file of [this.displayLockPath(display), this.displaySocketPath(display)]) {
      try {
        await fsp.rm(file, { force: true });
      } catch {
        // ignore
      }
    }
  }

  async removeProfileDir(profileDir) {
    if (!profileDir) return true;
    try {
      await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      logger.warn('[local-chrome] profile removal failed', {
        profileDir,
        error: error?.message || String(error),
      });
    }
    return !fs.existsSync(profileDir);
  }

  // Clone the seed profile (COW when possible) into a per-session directory,
  // then strip singleton locks / WAL leftovers so Chrome can reopen it safely.
  // Falls back to an empty profile when no seed is configured or cloning fails.
  async prepareProfileDir(profileDir) {
    await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    const seed = this.seedProfileDir;
    let cloned = false;
    if (seed && fs.existsSync(seed)) {
      try {
        await fsp.cp(seed, profileDir, { recursive: true, force: false, dereference: false });
        cloned = true;
        logger.info('[local-chrome] cloned seed profile', { seed, profileDir });
      } catch (error) {
        logger.warn('[local-chrome] seed profile clone failed; using empty profile', {
          seed, error: error?.message || String(error),
        });
      }
    }
    if (!cloned) await fsp.mkdir(profileDir, { recursive: true, mode: 0o700 });
    // Remove Chrome singleton locks and SQLite WAL/SHM residue from the clone.
    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('find', [profileDir, '-depth', '(', '-name', 'Singleton*', '-o', '-name', '*.lock',
        '-o', '-name', '*-wal', '-o', '-name', '*-shm', ')', '-delete'], { stdio: 'ignore', timeout: 10000 });
    } catch { /* best effort */ }
    return { cloned };
  }

  buildChromeArgs({ profileDir, port, viewport, headless }) {
    const args = [
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-infobars',
      '--disable-search-engine-choice-screen',
      '--disable-session-crashed-bubble',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-breakpad',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--disable-translate',
      '--disable-quic',
      '--metrics-recording-only',
      '--mute-audio',
      '--password-store=basic',
      '--use-mock-keychain',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      `--window-size=${viewport.width},${viewport.height}`,
      '--window-position=0,0',
      '--app=about:blank',
    ];
    if (headless) args.unshift('--headless=new');
    return args;
  }

  async startXvfb(display) {
    const xvfbPath = this.xvfbPathOverride || this.chromeInfo.xvfbPath;
    if (!xvfbPath) return { ok: false, error: 'Xvfb not found' };
    let child;
    try {
      child = spawn(
        xvfbPath,
        [`:${display}`, '-screen', '0', XVFB_SCREEN, '-nolisten', 'tcp', '-ac'],
        { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } },
      );
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
    const output = captureOutput(child);
    let spawnError = null;
    child.once('error', (error) => {
      spawnError = error;
    });
    const ready = await waitForDisplay(display, child, this.xvfbReadyTimeoutMs);
    if (!ready) {
      const detail = spawnError?.message || output.tail() || 'Xvfb did not create a display socket';
      await terminateProcessTree(child, { graceMs: 1000, label: 'xvfb' });
      return { ok: false, error: detail };
    }
    return { ok: true, child, display, output };
  }

  async startChromeRuntime({ profileDir, port, viewport, useXvfb }) {
    const startedAt = Date.now();
    let xvfb = null;
    let display = null;
    if (useXvfb) {
      display = this.reserveDisplay();
      if (display === null) {
        logger.warn('[local-chrome] no free Xvfb display; falling back to headless');
      } else {
        xvfb = await this.startXvfb(display);
        if (!xvfb.ok) {
          logger.warn('[local-chrome] Xvfb start failed; falling back to headless', {
            display,
            error: xvfb.error,
          });
          await this.cleanupDisplay(display);
          display = null;
          xvfb = null;
        }
      }
    }

    try {
      await this.prepareProfileDir(profileDir);
    } catch (error) {
      if (xvfb?.ok) {
        await terminateProcessTree(xvfb.child, { graceMs: 1000, label: 'xvfb' });
        await this.cleanupDisplay(display);
      }
      return { ok: false, error: `无法创建临时 Profile：${error?.message || String(error)}` };
    }

    const headless = !xvfb;
    const env = { ...process.env };
    if (xvfb) {
      env.DISPLAY = `:${display}`;
      env.XDG_SESSION_TYPE = 'x11';
      delete env.WAYLAND_DISPLAY;
    } else {
      delete env.DISPLAY;
      delete env.WAYLAND_DISPLAY;
    }

    const chromePath = this.chromePathOverride || this.getInfo().path;
    if (!chromePath) {
      if (xvfb?.ok) {
        await terminateProcessTree(xvfb.child, { graceMs: 1000, label: 'xvfb' });
        await this.cleanupDisplay(display);
      }
      return { ok: false, error: '本地 Chromium 路径缺失' };
    }

    let chromeChild;
    try {
      chromeChild = spawn(
        chromePath,
        this.buildChromeArgs({ profileDir, port, viewport, headless }),
        { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      if (xvfb?.ok) {
        await terminateProcessTree(xvfb.child, { graceMs: 1000, label: 'xvfb' });
        await this.cleanupDisplay(display);
      }
      return { ok: false, error: error?.message || String(error) };
    }
    const output = captureOutput(chromeChild);
    let spawnError = null;
    chromeChild.once('error', (error) => {
      spawnError = error;
    });

    let version = null;
    const deadline = Date.now() + this.cdpReadyTimeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      if (spawnError) break;
      if (chromeChild.exitCode !== null || chromeChild.signalCode !== null) break;
      try {
        version = await getCdpVersion('127.0.0.1', port, { timeoutMs: 1000 });
        if (version && (version.Browser || version['Protocol-Version'])) break;
      } catch (error) {
        lastError = error;
      }
      await sleep(200);
    }

    if (!version) {
      const detail = spawnError?.message || output.tail() || lastError?.message || 'CDP endpoint not ready';
      await terminateProcessTree(chromeChild, { graceMs: 1500, label: 'chrome' });
      if (xvfb?.ok) {
        await terminateProcessTree(xvfb.child, { graceMs: 1000, label: 'xvfb' });
        await this.cleanupDisplay(display);
      }
      return { ok: false, error: detail };
    }

    return {
      ok: true,
      chromeChild,
      xvfbChild: xvfb?.ok ? xvfb.child : null,
      display: xvfb?.ok ? display : null,
      headless,
      output,
      version,
      chromePid: chromeChild.pid,
      xvfbPid: xvfb?.ok ? xvfb.child.pid : null,
      startupMs: Date.now() - startedAt,
    };
  }

  async cleanupRuntime(runtime) {
    const result = { chromeGone: true, xvfbGone: true, displayCleaned: true, profileGone: true };
    if (runtime?.chromeChild) {
      const chrome = await terminateProcessTree(runtime.chromeChild, { graceMs: 3000, label: 'chrome' });
      result.chromeGone = chrome.ok;
    }
    if (runtime?.xvfbChild) {
      const xvfb = await terminateProcessTree(runtime.xvfbChild, { graceMs: 2000, label: 'xvfb' });
      result.xvfbGone = xvfb.ok;
    }
    if (runtime?.display !== null && runtime?.display !== undefined) {
      await this.cleanupDisplay(runtime.display);
    }
    return result;
  }

  async createSession({ initialUrl, viewport, quality, customQuality } = {}) {
    const viewportResult = validateViewport(viewport);
    if (!viewportResult.ok) throw new SessionCreateError(viewportResult.message);
    const qualityResult = validateQuality(quality, customQuality);
    if (!qualityResult.ok) throw new SessionCreateError(qualityResult.message);
    let normalizedInitialUrl = null;
    if (initialUrl !== undefined && initialUrl !== null) {
      normalizedInitialUrl = (await validateUrl(initialUrl)).url;
    }

    const info = this.getInfo();
    if (!info.available) {
      throw new LocalChromeUnavailableError(info.reason || 'local Chromium unavailable');
    }
    if (this.sessions.size + this.creating >= this.maxSessions) {
      throw new SessionLimitError(`并发会话已达上限 ${this.maxSessions}`);
    }

    this.creating += 1;
    const sessionId = crypto.randomBytes(12).toString('hex');
    const profileDir = path.join(this.profileRoot, sessionId);
    let port = null;
    let runtime = null;
    try {
      await fsp.mkdir(this.profileRoot, { recursive: true, mode: 0o700 });
      port = await this.reservePort();
      const startedAt = Date.now();

      let useXvfb = !this.forceHeadless && info.xvfbAvailable;
      let attempt = await this.startChromeRuntime({
        profileDir,
        port,
        viewport: viewportResult.viewport,
        useXvfb,
      });
      if (!attempt.ok && useXvfb) {
        logger.warn('[local-chrome] headed launch failed; retrying headless', {
          error: attempt.error,
        });
        attempt = await this.startChromeRuntime({
          profileDir,
          port,
          viewport: viewportResult.viewport,
          useXvfb: false,
        });
      }
      if (!attempt.ok) {
        throw new SessionCreateError(`无法启动本地 Chromium：${attempt.error}`);
      }
      runtime = attempt;

      if (normalizedInitialUrl) {
        try {
          const { wsUrl } = await getCdpTarget('127.0.0.1', port, { timeoutMs: 4000 });
          const cdp = await CdpClient.connect(wsUrl, { timeoutMs: 8000 });
          try {
            await cdp.send('Page.enable', {}, { timeoutMs: 5000 });
            await cdp.send('Page.navigate', { url: normalizedInitialUrl }, { timeoutMs: 15000 });
          } finally {
            cdp.close(1000, 'initial navigation done');
          }
        } catch (error) {
          throw new SessionCreateError(`初始导航失败：${error?.message || String(error)}`);
        }
      }

      const startupMs = Date.now() - startedAt;
      const now = Date.now();
      const session = {
        sessionId,
        status: 'active',
        runtime: 'local-chrome',
        mode: 'local-chrome',
        chromePath: info.path,
        chromePid: attempt.chromePid,
        xvfbPid: attempt.xvfbPid,
        display: attempt.display,
        headless: attempt.headless,
        profileDir,
        chromeChild: attempt.chromeChild,
        xvfbChild: attempt.xvfbChild,
        cdpHost: '127.0.0.1',
        cdpPort: port,
        hostPort: port,
        createdAt: new Date(now).toISOString(),
        createdAtMs: now,
        expiresAt: new Date(now + this.maxSessionTtlSec * 1000).toISOString(),
        expiresAtMs: now + this.maxSessionTtlSec * 1000,
        viewport: viewportResult.viewport,
        quality: qualityResult.quality,
        customQuality: qualityResult.customQuality,
        initialUrl: normalizedInitialUrl,
        initialNavigationDone: Boolean(normalizedInitialUrl),
        startupMs,
        owner: 'agent',
        controlChangedAt: new Date(now).toISOString(),
        clients: 0,
        lastActivityAt: now,
        detachedSince: now,
        closing: false,
        closePromise: null,
      };
      this.sessions.set(sessionId, session);
      this.reservedPorts.delete(port);
      logger.info('[local-chrome] session created', {
        sessionId,
        chromePid: session.chromePid,
        xvfbPid: session.xvfbPid,
        display: session.display,
        cdpPort: session.cdpPort,
        profileDir: session.profileDir,
        headless: session.headless,
        startupMs: session.startupMs,
        chromeVersion: attempt.version?.Browser || null,
        viewport: session.viewport,
        quality: session.quality,
      });
      this.emit('sessionCreated', session);
      return session;
    } catch (error) {
      if (runtime) await this.cleanupRuntime(runtime);
      if (port) this.reservedPorts.delete(port);
      await this.removeProfileDir(profileDir);
      if (
        error instanceof LocalChromeUnavailableError ||
        error instanceof SessionLimitError ||
        error instanceof SessionCreateError
      ) {
        throw error;
      }
      throw new SessionCreateError(`创建本地浏览器会话失败：${error?.message || String(error)}`);
    } finally {
      this.creating -= 1;
    }
  }

  async navigateSession(sessionId, url) {
    const session = this.getSession(sessionId);
    if (!session || session.closing) throw new SessionNotFoundError(sessionId);
    const { wsUrl } = await getCdpTarget('127.0.0.1', session.cdpPort, { timeoutMs: 4000 });
    const cdp = await CdpClient.connect(wsUrl, { timeoutMs: 8000 });
    try {
      // Page.navigate resolves with an errorText for transport errors (e.g.
      // ERR_QUIC_PROTOCOL_ERROR) instead of throwing. Disable QUIC at launch;
      // surface the real error so the agent can react honestly.
      const result = await cdp.send('Page.navigate', { url }, { timeoutMs: 25000 });
      session.lastActivityAt = Date.now();
      if (result?.errorText) {
        logger.warn('[local-chrome] navigate returned errorText', {
          sessionId, url, errorText: result.errorText,
        });
        throw new Error(`导航失败：${result.errorText}`);
      }
      return result;
    } finally {
      cdp.close(1000, 'navigate done');
    }
  }

  attachClient(sessionId) {
    const session = this.getSession(sessionId);
    if (!session || session.closing) return false;
    if (session.clients > 0) return false;
    session.clients = 1;
    session.detachedSince = null;
    session.lastActivityAt = Date.now();
    return true;
  }

  detachClient(sessionId) {
    const session = this.getSession(sessionId);
    if (!session) return;
    session.clients = Math.max(0, session.clients - 1);
    if (session.clients === 0) session.detachedSince = Date.now();
  }

  touch(sessionId) {
    const session = this.getSession(sessionId);
    if (session) session.lastActivityAt = Date.now();
  }

  setOwner(sessionId, owner, controlChangedAt) {
    const session = this.getSession(sessionId);
    if (!session) return null;
    session.owner = owner;
    session.controlChangedAt = controlChangedAt || new Date().toISOString();
    session.lastActivityAt = Date.now();
    return session;
  }

  async cleanupSession(session) {
    const result = {
      chromeGone: true,
      xvfbGone: true,
      profileGone: true,
      displayCleaned: true,
      cleanupOk: false,
    };
    if (session.chromeChild) {
      const chrome = await terminateProcessTree(session.chromeChild, { graceMs: 3000, label: 'chrome' });
      result.chromeGone = chrome.ok;
    }
    if (session.xvfbChild) {
      const xvfb = await terminateProcessTree(session.xvfbChild, { graceMs: 2000, label: 'xvfb' });
      result.xvfbGone = xvfb.ok;
    }
    if (session.display !== null && session.display !== undefined) {
      await this.cleanupDisplay(session.display);
    }
    result.profileGone = await this.removeProfileDir(session.profileDir);
    result.cleanupOk = result.chromeGone && result.xvfbGone && result.profileGone;
    return result;
  }

  async destroySession(sessionId, { reason = 'user' } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) return { found: false, removed: false, cleanupOk: true };
    if (session.closePromise) {
      const result = await session.closePromise;
      return { found: true, removed: true, ...result };
    }
    session.closing = true;
    this.sessions.delete(sessionId);
    this.emit('sessionClosed', { sessionId, reason, runtime: 'local-chrome' });
    const promise = this.cleanupSession(session);
    session.closePromise = promise;
    const result = await promise;
    this.reservedPorts.delete(session.cdpPort);
    this.emit('sessionRemoved', { sessionId, reason, ...result });
    logger.info('[local-chrome] session closed', {
      sessionId,
      reason,
      chromePid: session.chromePid,
      xvfbPid: session.xvfbPid,
      display: session.display,
      cdpPort: session.cdpPort,
      profileDir: session.profileDir,
      ...result,
    });
    return { found: true, removed: true, ...result };
  }

  async destroyAll(reason = 'shutdown') {
    const ids = [...this.sessions.keys()];
    const results = [];
    for (const id of ids) {
      try {
        results.push({ sessionId: id, ...(await this.destroySession(id, { reason })) });
      } catch (error) {
        logger.error('[local-chrome] destroyAll failed', {
          sessionId: id,
          error: error?.message || String(error),
        });
      }
    }
    return results;
  }

  reap() {
    if (this.stopping) return;
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      if (session.closing) continue;
      let reason = null;
      if (now >= session.expiresAtMs) {
        reason = 'max_ttl';
      } else if (
        // v3.2 sandbox sessions outlive the task by 10 min (idle TTL). They
        // must not be reaped by the 120s detached_ttl when no WS viewer is
        // attached; only lastActivityAt + idle_ttl or an explicit DELETE ends
        // them.
        !session.sandboxKeep &&
        session.clients === 0 &&
        session.detachedSince !== null &&
        now - session.detachedSince >= this.detachedTtlSec * 1000
      ) {
        reason = 'detached_ttl';
      } else if (
        now - session.lastActivityAt >= this.idleTtlSec * 1000 &&
        // Normal sessions only idle-reap while agent-owned and viewed. Sandbox
        // sessions (sandboxKeep) are reaped on idle even with no WS viewer,
        // because the user asked for a 10-minute retention after the last op.
        (session.sandboxKeep
          ? true
          : session.owner !== 'human' && session.clients > 0)
      ) {
        reason = 'idle_ttl';
      }
      if (reason) {
        logger.info('[local-chrome] reaping session', { sessionId: session.sessionId, reason });
        this.destroySession(session.sessionId, { reason }).catch((error) => {
          logger.error('[local-chrome] reap failed', {
            sessionId: session.sessionId,
            error: error?.message || String(error),
          });
        });
      }
    }
  }

  async shutdown() {
    this.stopping = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    return this.destroyAll('shutdown');
  }
}
