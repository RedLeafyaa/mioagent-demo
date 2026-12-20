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
import { validateUrl, validateNavigationUrl, isBlockedIp } from './input-validator.js';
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

// v86-browser-slots: accept milliseconds or legacy seconds in constructor
// options (tests pass either), falling back to the env-derived config value.
function optionDurationMs(options, msKey, secKey, fallback) {
  const ms = options[msKey];
  if (ms !== undefined && ms !== null && ms !== '') {
    const n = Number(ms);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  const sec = options[secKey];
  if (sec !== undefined && sec !== null && sec !== '') {
    const n = Number(sec);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n * 1000);
  }
  return fallback;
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

// ---------------------------------------------------------------------------
// v77 (P0-1): browser-wide URL guard
// ---------------------------------------------------------------------------
//
// The entry-point validateUrl() check is not enough: Chromium follows 3xx
// redirects, page JS navigations and <a href> clicks on its own. This guard
// keeps ONE browser-level CDP connection, auto-attaches (flattened) to every
// page/iframe/worker target and enables Fetch interception at the Request
// stage. Every request URL is re-validated (scheme + DNS + blocked IP ranges)
// before Chromium may connect; forbidden requests are failed with
// BlockedByClient. Network.responseReceived additionally checks the real
// remoteIPAddress (DNS-rebinding defence) and 3xx Location targets, while
// Page.frameNavigated / loadEventFired re-check the committed URL. A blocked
// main-frame navigation is stopped and the page is reset to about:blank, and
// the blocked event is recorded on the session so callers can return
// BLOCKED_URL / NAVIGATION_BLOCKED.
const GUARDED_TARGET_TYPES = new Set(['page', 'iframe', 'worker', 'shared_worker', 'service_worker']);
const GUARD_SKIP_URL_PREFIXES = ['chrome-extension://', 'chrome://', 'chrome-untrusted://', 'devtools://'];
const GUARD_LOCAL_PROTOCOLS = new Set(['data:', 'blob:', 'about:', 'chrome-error:']);
const GUARD_MAX_BLOCKED = 100;
const GUARD_RESET_DELAY_MS = 30;
const GUARD_MAX_PAUSED = 2000;

export class BlockedNavigationError extends Error {
  constructor(url, reason) {
    super(`已拦截禁止访问的导航：${reason || '目标地址不在允许范围'}`);
    this.name = 'BlockedNavigationError';
    this.code = 'BLOCKED_URL';
    this.url = typeof url === 'string' ? url : '';
    this.reason = typeof reason === 'string' ? reason : '';
  }
}

function guardableTarget(targetInfo) {
  if (!targetInfo || !GUARDED_TARGET_TYPES.has(targetInfo.type)) return false;
  const url = String(targetInfo.url || '');
  if (GUARD_SKIP_URL_PREFIXES.some((prefix) => url.startsWith(prefix))) return false;
  return true;
}

function cdpWsUrlFor(host, port, pathname, search = '') {
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `ws://${h}:${port}${pathname}${search}`;
}

export class BrowserUrlGuard extends EventEmitter {
  static async create({
    host = '127.0.0.1',
    port,
    validateUrl: validator = validateNavigationUrl,
    log = logger,
    dnsCacheTtlMs = 30_000,
  } = {}) {
    if (!port) throw new Error('URL 防护缺少 CDP 端口');
    const version = await getCdpVersion(host, port, { timeoutMs: 3000 });
    const rawWs = typeof version?.webSocketDebuggerUrl === 'string' ? version.webSocketDebuggerUrl : '';
    if (!rawWs) throw new Error('浏览器没有暴露 browser WebSocket 调试地址');
    let wsUrl = rawWs;
    try {
      const parsed = new URL(rawWs);
      wsUrl = cdpWsUrlFor(host, port, parsed.pathname, parsed.search);
    } catch {
      // keep the raw URL as a best-effort fallback
    }
    const cdp = await CdpClient.connect(wsUrl, { timeoutMs: 8000 });
    const guard = new BrowserUrlGuard({ cdp, validateUrl: validator, log, dnsCacheTtlMs });
    try {
      await guard.start();
    } catch (error) {
      guard.close();
      throw error;
    }
    return guard;
  }

  constructor({
    cdp,
    validateUrl: validator = validateNavigationUrl,
    log = logger,
    dnsCacheTtlMs = 30_000,
  } = {}) {
    super();
    this.cdp = cdp;
    this.validateUrl = typeof validator === 'function' ? validator : validateNavigationUrl;
    this.log = log || logger;
    this.dnsCache = new Map();
    this.dnsCacheTtlMs = dnsCacheTtlMs;
    this.targets = new Map(); // sessionId -> target state
    this.ready = new Set(); // sessionIds with Fetch interception enabled
    this.blocked = [];
    this.closed = false;
    this.pausedIds = new Set();
    this._onSessionEvent = (event) => this.handleSessionEvent(event);
    this._onAttached = (params) => { void this.handleAttached(params).catch(() => {}); };
    this._onDetached = (params) => {
      if (params?.sessionId) {
        this.targets.delete(params.sessionId);
        this.ready.delete(params.sessionId);
      }
    };
    this._onClose = () => {
      this.closed = true;
      this.targets.clear();
      this.ready.clear();
    };
  }

  async start() {
    this.cdp.on('cdp:session-event', this._onSessionEvent);
    this.cdp.on('Target.attachedToTarget', this._onAttached);
    this.cdp.on('Target.detachedFromTarget', this._onDetached);
    this.cdp.on('close', this._onClose);
    await this.cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    }, { timeoutMs: 5000 });
    // setAutoAttach attaches to pre-existing related targets as well; wait
    // until the initial page has Fetch interception enabled before any
    // navigation can start.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if ([...this.targets.values()].some((t) => t.type === 'page' && this.ready.has(t.sessionId))) break;
      await sleep(50);
    }
    // Safety net for Chrome builds that do not auto-attach existing pages.
    let infos = [];
    try {
      const result = await this.cdp.send('Target.getTargets', {}, { timeoutMs: 5000 });
      infos = Array.isArray(result?.targetInfos) ? result.targetInfos : [];
    } catch {
      infos = [];
    }
    for (const info of infos) {
      if (!guardableTarget(info) || this.hasTarget(info.targetId)) continue;
      try {
        const attached = await this.cdp.send(
          'Target.attachToTarget',
          { targetId: info.targetId, flatten: true },
          { timeoutMs: 5000 },
        );
        if (attached?.sessionId) await this.setupTarget(attached.sessionId, info, false);
      } catch (error) {
        this.log.warn('[url-guard] attach existing target failed', {
          targetId: info.targetId,
          error: error?.message || String(error),
        });
      }
    }
  }

  hasTarget(targetId) {
    if (!targetId) return false;
    for (const info of this.targets.values()) {
      if (info.targetId === targetId) return true;
    }
    return false;
  }

  async handleAttached(params) {
    const sessionId = params?.sessionId;
    const targetInfo = params?.targetInfo;
    if (!sessionId || !targetInfo) return;
    if (!guardableTarget(targetInfo)) {
      // Never leave a target paused just because we do not guard it.
      if (params.waitingForDebugger) {
        try {
          await this.cdp.send('Runtime.runIfWaitingForDebugger', {}, { sessionId, timeoutMs: 3000 });
        } catch { /* ignore */ }
      }
      return;
    }
    if (this.targets.has(sessionId)) return;
    await this.setupTarget(sessionId, targetInfo, Boolean(params.waitingForDebugger));
  }

  async setupTarget(sessionId, targetInfo, waitingForDebugger) {
    if (this.closed) return;
    const info = {
      sessionId,
      targetId: String(targetInfo?.targetId || ''),
      type: String(targetInfo?.type || ''),
      url: String(targetInfo?.url || ''),
      mainFrameId: null,
      resetting: false,
    };
    this.targets.set(sessionId, info);
    try {
      if (info.type === 'page' || info.type === 'iframe') {
        await this.cdp.send('Page.enable', {}, { sessionId, timeoutMs: 5000 }).catch(() => {});
        try {
          const tree = await this.cdp.send('Page.getFrameTree', {}, { sessionId, timeoutMs: 5000 });
          info.mainFrameId = tree?.frameTree?.frame?.id || null;
        } catch {
          // mainFrameId stays null; isMainFrame falls back to target type
        }
        await this.cdp.send('Network.enable', {}, { sessionId, timeoutMs: 5000 }).catch(() => {});
      }
      await this.cdp.send('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Request' }],
      }, { sessionId, timeoutMs: 5000 });
      this.ready.add(sessionId);
    } catch (error) {
      // Fail closed: a target we cannot intercept must not browse. Closing it
      // also makes window.open() to a private URL fail instead of leaking.
      this.log.warn('[url-guard] cannot guard target; closing it', {
        type: info.type,
        targetId: info.targetId,
        error: error?.message || String(error),
      });
      try {
        await this.cdp.send('Target.closeTarget', { targetId: info.targetId }, { timeoutMs: 3000 });
      } catch { /* ignore */ }
      this.targets.delete(sessionId);
      this.ready.delete(sessionId);
      if (waitingForDebugger) {
        try {
          await this.cdp.send('Runtime.runIfWaitingForDebugger', {}, { sessionId, timeoutMs: 3000 });
        } catch { /* ignore */ }
      }
      return;
    }
    if (waitingForDebugger) {
      try {
        await this.cdp.send('Runtime.runIfWaitingForDebugger', {}, { sessionId, timeoutMs: 3000 });
      } catch { /* ignore */ }
    }
  }

  handleSessionEvent({ sessionId, method, params } = {}) {
    if (this.closed || !sessionId || !method) return;
    const info = this.targets.get(sessionId);
    if (!info) return;
    if (method === 'Fetch.requestPaused') {
      void this.handleRequestPaused(sessionId, info, params || {}).catch((error) => {
        this.log.warn('[url-guard] request handler failed', { error: error?.message || String(error) });
      });
    } else if (method === 'Page.frameNavigated') {
      void this.handleFrameNavigated(sessionId, info, params || {}).catch(() => {});
    } else if (method === 'Network.requestWillBeSent') {
      void this.handleRequestWillBeSent(sessionId, info, params || {}).catch(() => {});
    } else if (method === 'Network.responseReceived') {
      void this.handleResponseReceived(sessionId, info, params || {}).catch(() => {});
    } else if (method === 'Page.loadEventFired') {
      void this.handleLoadEventFired(sessionId, info).catch(() => {});
    }
  }

  /**
   * Decide whether a URL may be fetched. data:/blob:/about: never reach the
   * network and are allowed locally; ws(s) is validated as http(s); every
   * other scheme (file:, chrome:, chrome-extension:, javascript:, ...) is
   * rejected. http(s) goes through the unified DNS + IP-range validator.
   */
  async classifyRequestUrl(url) {
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      return { allow: false, reason: '无效 URL' };
    }
    const protocol = parsed.protocol.toLowerCase();
    if (GUARD_LOCAL_PROTOCOLS.has(protocol)) return { allow: true, local: true };
    if (protocol === 'ws:' || protocol === 'wss:') {
      parsed.protocol = protocol === 'ws:' ? 'http:' : 'https:';
    } else if (protocol !== 'http:' && protocol !== 'https:') {
      return { allow: false, reason: `禁止的协议 ${protocol}` };
    }
    try {
      await this.validateUrl(parsed.toString(), {
        dnsCache: this.dnsCache,
        dnsCacheTtlMs: this.dnsCacheTtlMs,
      });
    } catch (error) {
      return { allow: false, reason: error?.message || 'URL 校验失败' };
    }
    return { allow: true };
  }

  isMainFrame(info, frameId) {
    if (!info) return false;
    if (frameId && info.mainFrameId) return String(frameId) === String(info.mainFrameId);
    return info.type === 'page';
  }

  recordBlocked(entry = {}) {
    const at = Date.now();
    const last = this.blocked[this.blocked.length - 1];
    if (
      last
      && last.url === entry.url
      && Boolean(last.isMainFrame) === Boolean(entry.isMainFrame)
      && last.kind === entry.kind
      && at - last.at < 500
    ) return last;
    const record = {
      at,
      url: String(entry.url || '').slice(0, 4096),
      reason: String(entry.reason || ''),
      kind: String(entry.kind || 'request'),
      isMainFrame: Boolean(entry.isMainFrame),
      resourceType: String(entry.resourceType || ''),
      targetId: String(entry.targetId || ''),
      ...(entry.remoteIP ? { remoteIP: String(entry.remoteIP) } : {}),
    };
    this.blocked.push(record);
    if (this.blocked.length > GUARD_MAX_BLOCKED) {
      this.blocked.splice(0, this.blocked.length - GUARD_MAX_BLOCKED);
    }
    this.log.warn('[url-guard] blocked browser request', {
      url: record.url.slice(0, 300),
      reason: record.reason,
      kind: record.kind,
      isMainFrame: record.isMainFrame,
      resourceType: record.resourceType,
    });
    this.emit('blocked', record);
    return record;
  }

  scheduleReset(sessionId, info, url, reason) {
    if (!info || info.resetting) return;
    info.resetting = true;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          await this.cdp.send('Page.stopLoading', {}, { sessionId, timeoutMs: 2000 }).catch(() => {});
          await this.cdp.send('Page.navigate', { url: 'about:blank' }, { sessionId, timeoutMs: 5000 }).catch(() => {});
        } finally {
          info.resetting = false;
        }
      })();
    }, GUARD_RESET_DELAY_MS);
    timer.unref?.();
  }

  async handleRequestPaused(sessionId, info, params) {
    if (this.closed) return;
    const requestId = params?.requestId;
    const url = String(params?.request?.url || '');
    if (!requestId) return;
    if (this.pausedIds.has(requestId)) return;
    this.pausedIds.add(requestId);
    if (this.pausedIds.size > GUARD_MAX_PAUSED) {
      const oldest = this.pausedIds.values().next().value;
      if (oldest !== undefined) this.pausedIds.delete(oldest);
    }
    const decision = await this.classifyRequestUrl(url);
    if (decision.allow) {
      try {
        await this.cdp.send('Fetch.continueRequest', { requestId }, { sessionId, timeoutMs: 8000 });
      } catch {
        // Request may already be gone (navigation cancelled); nothing to do.
      }
      return;
    }
    const isMainFrame = params?.resourceType === 'Document' && this.isMainFrame(info, params?.frameId);
    this.recordBlocked({
      url,
      reason: decision.reason,
      kind: 'fetch',
      isMainFrame,
      resourceType: String(params?.resourceType || ''),
      targetId: info.targetId,
    });
    try {
      await this.cdp.send('Fetch.failRequest', {
        requestId,
        errorReason: 'BlockedByClient',
      }, { sessionId, timeoutMs: 5000 });
    } catch {
      // ignore
    }
    if (isMainFrame && info.type === 'page') {
      this.scheduleReset(sessionId, info, url, decision.reason);
    } else if (isMainFrame) {
      try {
        await this.cdp.send('Page.stopLoading', {}, { sessionId, timeoutMs: 2000 });
      } catch { /* ignore */ }
    }
  }

  async handleFrameNavigated(sessionId, info, params) {
    const frame = params?.frame;
    if (!frame) return;
    const isMain = !frame.parentId;
    if (isMain && frame.id) info.mainFrameId = String(frame.id);
    const url = String(frame.url || '');
    if (!url) return;
    const decision = await this.classifyRequestUrl(url);
    if (decision.allow) return;
    this.recordBlocked({
      url,
      reason: decision.reason,
      kind: 'frame',
      isMainFrame: isMain,
      resourceType: 'Document',
      targetId: info.targetId,
    });
    if (isMain && info.type === 'page') this.scheduleReset(sessionId, info, url, decision.reason);
    else {
      try {
        await this.cdp.send('Page.stopLoading', {}, { sessionId, timeoutMs: 2000 });
      } catch { /* ignore */ }
    }
  }

  async handleRequestWillBeSent(sessionId, info, params) {
    const request = params?.request;
    if (!request || typeof request.url !== 'string') return;
    const type = String(params?.type || '');
    const isRedirect = Boolean(params?.redirectResponse);
    if (type !== 'Document' && !isRedirect) return;
    const url = request.url;
    const decision = await this.classifyRequestUrl(url);
    if (decision.allow) return;
    const isMainFrame = type === 'Document' && this.isMainFrame(info, params?.frameId);
    this.recordBlocked({
      url,
      reason: decision.reason,
      kind: isRedirect ? 'redirect' : 'request',
      isMainFrame,
      resourceType: type || 'Document',
      targetId: info.targetId,
    });
    if (isMainFrame && info.type === 'page') this.scheduleReset(sessionId, info, url, decision.reason);
    else {
      try {
        await this.cdp.send('Page.stopLoading', {}, { sessionId, timeoutMs: 2000 });
      } catch { /* ignore */ }
    }
  }

  async handleResponseReceived(sessionId, info, params) {
    const response = params?.response;
    if (!response) return;
    const url = String(response.url || '');
    const isMainFrame = this.isMainFrame(info, params?.frameId);
    const remoteIP = String(response.remoteIPAddress || '').replace(/^\[|\]$/g, '');
    if (remoteIP && isBlockedIp(remoteIP)) {
      // DNS rebinding: our lookup said public, but Chromium actually
      // connected to a blocked address.
      this.recordBlocked({
        url,
        reason: '响应来自被禁止的内网/回环/链路本地地址',
        kind: 'response',
        isMainFrame,
        resourceType: String(params?.type || ''),
        targetId: info.targetId,
        remoteIP,
      });
      if (info.type === 'page') this.scheduleReset(sessionId, info, url, 'remote-ip');
      return;
    }
    const status = Number(response.status) || 0;
    if (status < 300 || status >= 400) return;
    const headers = response.headers || {};
    let location = '';
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === 'location') {
        location = String(value || '');
        break;
      }
    }
    if (!location) return;
    let target = location;
    try {
      target = new URL(location, url || undefined).toString();
    } catch {
      target = location;
    }
    const decision = await this.classifyRequestUrl(target);
    if (decision.allow) return;
    this.recordBlocked({
      url: target,
      reason: decision.reason,
      kind: 'redirect',
      isMainFrame,
      resourceType: String(params?.type || ''),
      targetId: info.targetId,
    });
    if (info.type === 'page') this.scheduleReset(sessionId, info, target, decision.reason);
  }

  async handleLoadEventFired(sessionId, info) {
    if (info.type !== 'page') return;
    let tree;
    try {
      tree = await this.cdp.send('Page.getFrameTree', {}, { sessionId, timeoutMs: 3000 });
    } catch {
      return;
    }
    const main = tree?.frameTree?.frame;
    if (!main || !main.url) return;
    const decision = await this.classifyRequestUrl(main.url);
    if (decision.allow) return;
    this.recordBlocked({
      url: main.url,
      reason: decision.reason,
      kind: 'load',
      isMainFrame: true,
      resourceType: 'Document',
      targetId: info.targetId,
    });
    this.scheduleReset(sessionId, info, main.url, decision.reason);
  }

  /**
   * Resolve with the first main-frame blocked entry at/after sinceMs, or
   * null after timeoutMs. Used by click/fill callers so they can report
   * NAVIGATION_BLOCKED.
   */
  waitForBlockedSince(sinceMs, timeoutMs = 600) {
    const immediate = this.blocked.find((item) => item.at >= sinceMs && item.isMainFrame);
    if (immediate) return Promise.resolve(immediate);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.off('blocked', onBlocked);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onBlocked = (entry) => {
        if (entry && entry.isMainFrame && entry.at >= sinceMs) finish(entry);
      };
      this.on('blocked', onBlocked);
      timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
    });
  }

  /**
   * Wait for a main-frame navigation to commit/load or be blocked. Returns
   * { promise, cancel } so the caller can stop listening early.
   */
  waitForNavigationOutcome({ sinceMs = Date.now(), timeoutMs = 4000, cdp = null } = {}) {
    let settled = false;
    let timer = null;
    let resolvePromise;
    const promise = new Promise((resolve) => { resolvePromise = resolve; });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      this.off('blocked', onBlocked);
      if (cdp) {
        cdp.off('Page.frameNavigated', onFrame);
        cdp.off('Page.loadEventFired', onLoad);
        cdp.off('Page.navigatedWithinDocument', onWithin);
      }
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ cancelled: true });
    };
    const checkBlocked = () => {
      const entry = this.blocked.find((item) => item.at >= sinceMs && item.isMainFrame);
      if (entry) {
        finish({ blocked: true, entry });
        return true;
      }
      return false;
    };
    const onBlocked = (entry) => {
      if (entry && entry.isMainFrame && entry.at >= sinceMs) finish({ blocked: true, entry });
    };
    const onFrame = (params) => {
      if (params?.frame && !params.frame.parentId) {
        if (!checkBlocked()) finish({ navigated: true });
      }
    };
    const onLoad = () => {
      if (!checkBlocked()) finish({ loaded: true });
    };
    const onWithin = () => {
      if (!checkBlocked()) finish({ navigatedWithinDocument: true });
    };
    this.on('blocked', onBlocked);
    if (cdp) {
      cdp.on('Page.frameNavigated', onFrame);
      cdp.on('Page.loadEventFired', onLoad);
      cdp.on('Page.navigatedWithinDocument', onWithin);
    }
    timer = setTimeout(() => {
      if (!checkBlocked()) finish({ timedOut: true });
    }, Math.max(50, timeoutMs));
    timer.unref?.();
    checkBlocked();
    return { promise, cancel };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.cdp.off('cdp:session-event', this._onSessionEvent); } catch { /* ignore */ }
    try { this.cdp.off('Target.attachedToTarget', this._onAttached); } catch { /* ignore */ }
    try { this.cdp.off('Target.detachedFromTarget', this._onDetached); } catch { /* ignore */ }
    try { this.cdp.off('close', this._onClose); } catch { /* ignore */ }
    this.targets.clear();
    this.ready.clear();
    try {
      this.cdp.close(1000, 'url guard closed');
    } catch {
      try { this.cdp.destroy(); } catch { /* ignore */ }
    }
  }
}

export class LocalChromeManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.profileRoot = options.profileRoot || process.env.MIRROR_PROFILE_ROOT || DEFAULT_PROFILE_ROOT;
    // v86-browser-slots: slots and TTLs come from config.js (env-derived) so
    // they can be tuned without touching code. Env names:
    //   MIRROR_MAX_BROWSER_SESSIONS (default 5; legacy MIRROR_MAX_SESSIONS/MAX_SESSIONS)
    //   MIRROR_BROWSER_IDLE_TTL_MS (default 600000; legacy IDLE_TTL_SEC)
    //   MIRROR_BROWSER_DETACHED_TTL_MS (default 120000; legacy DETACHED_TTL_SEC)
    //   MIRROR_BROWSER_RELEASED_TTL_MS (default = detached TTL)
    //   MIRROR_BROWSER_MAX_SESSION_TTL_MS (default 3600000; legacy MAX_SESSION_TTL_SEC)
    //   MIRROR_BROWSER_REAPER_INTERVAL_MS (default 5000; legacy MIRROR_REAPER_INTERVAL_MS)
    //   MIRROR_BROWSER_PRESSURE_IDLE_MS (default 60000; only used under slot pressure)
    const cfg = getConfig(process.env);
    const maxSessionsOpt = Number(options.maxSessions);
    this.maxSessions = Number.isFinite(maxSessionsOpt) && maxSessionsOpt > 0
      ? Math.floor(maxSessionsOpt)
      : cfg.browserMaxSessions;
    this.detachedTtlMs = optionDurationMs(options, 'detachedTtlMs', 'detachedTtlSec', cfg.browserDetachedTtlMs);
    this.idleTtlMs = optionDurationMs(options, 'idleTtlMs', 'idleTtlSec', cfg.browserIdleTtlMs);
    this.maxSessionTtlMs = optionDurationMs(options, 'maxSessionTtlMs', 'maxSessionTtlSec', cfg.browserMaxSessionTtlMs);
    this.releasedTtlMs = optionDurationMs(options, 'releasedTtlMs', 'releasedTtlSec', cfg.browserReleasedTtlMs);
    this.pressureIdleMs = optionDurationMs(options, 'pressureIdleMs', 'pressureIdleSec', cfg.browserPressureIdleMs);
    // Keep the second-based aliases (server.js / bridge registerSession read
    // manager.idleTtlSec; older callers may read the others).
    this.detachedTtlSec = Math.ceil(this.detachedTtlMs / 1000);
    this.idleTtlSec = Math.ceil(this.idleTtlMs / 1000);
    this.maxSessionTtlSec = Math.ceil(this.maxSessionTtlMs / 1000);
    this.releasedTtlSec = Math.ceil(this.releasedTtlMs / 1000);
    this.cdpPortMin = options.cdpPortMin || envInt('MIRROR_CDP_PORT_MIN', 19222);
    this.cdpPortMax = options.cdpPortMax || envInt('MIRROR_CDP_PORT_MAX', 19299);
    this.displayMin = options.displayMin || envInt('MIRROR_XVFB_DISPLAY_MIN', DEFAULT_DISPLAY_MIN);
    this.displayMax = options.displayMax || envInt('MIRROR_XVFB_DISPLAY_MAX', DEFAULT_DISPLAY_MAX);
    this.cdpReadyTimeoutMs = options.cdpReadyTimeoutMs || envInt('MIRROR_CDP_READY_TIMEOUT_MS', 30000);
    this.xvfbReadyTimeoutMs = options.xvfbReadyTimeoutMs || envInt('MIRROR_XVFB_READY_TIMEOUT_MS', 5000);
    const reaperOpt = Number(options.reaperIntervalMs);
    this.reaperIntervalMs = Number.isFinite(reaperOpt) && reaperOpt > 0
      ? Math.floor(reaperOpt)
      : cfg.browserReaperIntervalMs;
    this.forceHeadless = process.env.MIRROR_LOCAL_HEADLESS === '1';
    this.chromePathOverride = options.chromePath || null;
    this.xvfbPathOverride = options.xvfbPath || null;
    // v77 (P0-1): single validator used by the entry-point checks and by the
    // in-browser request guard. Injectable for offline tests; production uses
    // the shared input-validator implementation.
    this.urlValidator = typeof options.urlValidator === 'function' ? options.urlValidator : validateNavigationUrl;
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
    logger.info('[local-chrome] reaper config', {
      maxSessions: this.maxSessions,
      reaperIntervalMs: this.reaperIntervalMs,
      idleTtlMs: this.idleTtlMs,
      detachedTtlMs: this.detachedTtlMs,
      releasedTtlMs: this.releasedTtlMs,
      maxSessionTtlMs: this.maxSessionTtlMs,
      pressureIdleMs: this.pressureIdleMs,
    });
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
        // v86-browser-slots: expose the other TTLs and release/detach state so
        // callers can see why a session is about to be reclaimed.
        detachedTtlSec: this.detachedTtlSec,
        releasedTtlSec: this.releasedTtlSec,
        maxSessionTtlSec: this.maxSessionTtlSec,
        lastActivityAt: new Date(session.lastActivityAt || session.createdAtMs).toISOString(),
        ...(session.releasedAtMs ? { releasedAt: new Date(session.releasedAtMs).toISOString() } : {}),
        ...(session.detachedSince ? { detachedSince: new Date(session.detachedSince).toISOString() } : {}),
        clients: session.clients || 0,
      }));
  }

  /**
   * v86-browser-slots: compact manager summary for health/observability.
   * GET /api/mirror/health currently builds its own payload in server.js and
   * does not call this; wiring it in is a one-line server change.
   */
  getSummary() {
    const sessions = this.listSessions();
    return {
      activeSessions: sessions.length,
      maxSessions: this.maxSessions,
      creating: this.creating,
      idleTtlMs: this.idleTtlMs,
      detachedTtlMs: this.detachedTtlMs,
      releasedTtlMs: this.releasedTtlMs,
      maxSessionTtlMs: this.maxSessionTtlMs,
      reaperIntervalMs: this.reaperIntervalMs,
      pressureIdleMs: this.pressureIdleMs,
      sessions,
    };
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
      normalizedInitialUrl = (await this.urlValidator(initialUrl)).url;
    }

    const info = this.getInfo();
    if (!info.available) {
      throw new LocalChromeUnavailableError(info.reason || 'local Chromium unavailable');
    }
    // v86-browser-slots: when slots are full, reclaim idle/completed sessions
    // first; if every slot is still held by a kept/active session, fail fast
    // with MAX_SESSIONS instead of waiting for the idle TTL.
    // v92 (P1-3): the capacity check + `creating` reservation is atomic. The
    // check and increment below have no await between them, so two concurrent
    // createSession() calls can never both pass the limit. ensureCapacity()
    // also counts `creating` and closing sessions (which stay in `sessions`
    // until cleanup finishes).
    if (this.sessions.size + this.creating >= this.maxSessions) {
      await this.ensureCapacity();
    }
    if (this.sessions.size + this.creating >= this.maxSessions) {
      throw new SessionLimitError(
        `并发浏览器会话已达上限 ${this.maxSessions}（已尝试回收空闲/已完成会话及空闲超过 ${this.pressureIdleMs}ms 的保留会话；请稍后重试或调整 MIRROR_MAX_BROWSER_SESSIONS / MIRROR_BROWSER_PRESSURE_IDLE_MS）`,
      );
    }

    this.creating += 1;
    const sessionId = crypto.randomBytes(12).toString('hex');
    const profileDir = path.join(this.profileRoot, sessionId);
    let port = null;
    let runtime = null;
    let urlGuard = null;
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

      // v77 (P0-1): install the browser-wide URL guard BEFORE any navigation.
      // If interception cannot be enabled the session is not exposed at all.
      try {
        urlGuard = await BrowserUrlGuard.create({
          host: '127.0.0.1',
          port,
          validateUrl: this.urlValidator,
        });
      } catch (error) {
        throw new SessionCreateError(`无法启动浏览器 URL 防护：${error?.message || String(error)}`);
      }

      if (normalizedInitialUrl) {
        try {
          const { wsUrl } = await getCdpTarget('127.0.0.1', port, { timeoutMs: 4000 });
          const cdp = await CdpClient.connect(wsUrl, { timeoutMs: 8000 });
          try {
            await cdp.send('Page.enable', {}, { timeoutMs: 5000 });
            await this.performNavigation(cdp, urlGuard, normalizedInitialUrl, { timeoutMs: 4000 });
          } finally {
            cdp.close(1000, 'initial navigation done');
          }
        } catch (error) {
          if (error instanceof BlockedNavigationError) throw error;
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
        expiresAt: new Date(now + this.maxSessionTtlMs).toISOString(),
        expiresAtMs: now + this.maxSessionTtlMs,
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
        // v77 (P0-1): browser-wide URL guard + recent blocked-request records.
        urlGuard,
        blockedNavigations: urlGuard ? urlGuard.blocked : [],
      };
      urlGuard.sessionId = sessionId;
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
      if (urlGuard) {
        try { urlGuard.close(); } catch { /* ignore */ }
      }
      if (runtime) await this.cleanupRuntime(runtime);
      if (port) this.reservedPorts.delete(port);
      await this.removeProfileDir(profileDir);
      if (
        error instanceof LocalChromeUnavailableError ||
        error instanceof SessionLimitError ||
        error instanceof SessionCreateError ||
        error instanceof BlockedNavigationError
      ) {
        throw error;
      }
      throw new SessionCreateError(`创建本地浏览器会话失败：${error?.message || String(error)}`);
    } finally {
      this.creating -= 1;
    }
  }

  /**
   * Navigate through the guarded path. The entry URL is re-validated here
   * (defence in depth: callers already validate), then we wait briefly for a
   * main-frame block, commit or load so a redirect to a forbidden address can
   * be reported to the caller as BLOCKED_URL.
   */
  async performNavigation(cdp, guard, url, { timeoutMs = 4000 } = {}) {
    if (!guard) throw new BlockedNavigationError(url, '浏览器 URL 防护未启用');
    const sinceMs = Date.now();
    const waiter = guard.waitForNavigationOutcome({ sinceMs, timeoutMs, cdp });
    let result;
    try {
      result = await cdp.send('Page.navigate', { url }, { timeoutMs: 25000 });
    } catch (error) {
      waiter.cancel();
      throw error;
    }
    if (result?.errorText) {
      const outcome = await Promise.race([
        waiter.promise,
        sleep(250).then(() => ({ timedOut: true })),
      ]);
      waiter.cancel();
      if (outcome && outcome.blocked) {
        throw new BlockedNavigationError(outcome.entry.url || url, outcome.entry.reason || 'blocked');
      }
      throw new Error(`导航失败：${result.errorText}`);
    }
    const outcome = await waiter.promise;
    if (outcome && outcome.blocked) {
      throw new BlockedNavigationError(outcome.entry.url || url, outcome.entry.reason || 'blocked');
    }
    // Final-URL check: if a navigation slipped past Fetch interception (or the
    // redirect completed before the guard saw it), stop and reset now.
    let finalUrl = '';
    try {
      const evaluated = await cdp.send('Runtime.evaluate', {
        expression: 'String(location.href || "")',
        returnByValue: true,
      }, { timeoutMs: 3000 });
      finalUrl = String(evaluated?.result?.value || '');
    } catch {
      finalUrl = '';
    }
    if (finalUrl && finalUrl !== 'about:blank') {
      try {
        await guard.validateUrl(finalUrl, {
          dnsCache: guard.dnsCache,
          dnsCacheTtlMs: guard.dnsCacheTtlMs,
        });
      } catch (error) {
        guard.recordBlocked({
          url: finalUrl,
          reason: error?.message || '最终 URL 不允许',
          kind: 'final',
          isMainFrame: true,
          resourceType: 'Document',
        });
        try { await cdp.send('Page.stopLoading', {}, { timeoutMs: 2000 }); } catch { /* ignore */ }
        try { await cdp.send('Page.navigate', { url: 'about:blank' }, { timeoutMs: 5000 }); } catch { /* ignore */ }
        throw new BlockedNavigationError(finalUrl, error?.message || '最终 URL 不允许');
      }
    }
    return result;
  }

  async navigateSession(sessionId, url) {
    const session = this.getSession(sessionId);
    if (!session || session.closing) throw new SessionNotFoundError(sessionId);
    try {
      await this.urlValidator(url);
    } catch (error) {
      throw new BlockedNavigationError(url, error?.message || 'URL 被拦截');
    }
    const { wsUrl } = await getCdpTarget('127.0.0.1', session.cdpPort, { timeoutMs: 4000 });
    const cdp = await CdpClient.connect(wsUrl, { timeoutMs: 8000 });
    try {
      await cdp.send('Page.enable', {}, { timeoutMs: 5000 });
      // Page.navigate resolves with an errorText for transport errors (e.g.
      // ERR_QUIC_PROTOCOL_ERROR) instead of throwing. Disable QUIC at launch;
      // surface the real error so the agent can react honestly.
      const result = await this.performNavigation(cdp, session.urlGuard, url, { timeoutMs: 4000 });
      session.lastActivityAt = Date.now();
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
    // v77: detach the URL guard before the browser process goes away so no
    // Fetch interception handler is left holding a closed connection.
    if (session.urlGuard) {
      try { session.urlGuard.close(); } catch { /* ignore */ }
      session.urlGuard = null;
    }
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
    // v92 (P1-3): keep the closing session in `sessions` until cleanup has
    // actually finished. The slot (and CDP port) stays accounted for while
    // Chromium/Xvfb/profile cleanup is in flight, so a concurrent create can
    // never overshoot maxSessions. listSessions() filters on status 'active'.
    session.status = 'closing';
    this.emit('sessionClosed', { sessionId, reason, runtime: 'local-chrome' });
    const promise = this.cleanupSession(session);
    session.closePromise = promise;
    let result;
    try {
      result = await promise;
    } finally {
      // Release the slot/port only after cleanup settles (success or failure),
      // so a failed cleanup never leaves an invisible occupied slot.
      this.sessions.delete(sessionId);
      this.reservedPorts.delete(session.cdpPort);
    }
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

  /**
   * v86-browser-slots: decide which sessions are reclaimable at `now`.
   *
   * - max_ttl: absolute lifetime expired.
   * - released_ttl: a sandbox session whose sandboxKeep was cleared by the
   *   task end (server.js markSandboxSession(id, false)) is reclaimed after
   *   the short released TTL instead of holding a slot for the 600s idle TTL.
   * - detached_ttl: non-sandbox session with no WS viewer.
   * - idle_ttl: sandboxKeep (or viewed agent) session with no activity.
   * - pressure_detached (only with pressure=true): non-kept session with no
   *   WS viewer, reclaimed immediately when all slots are full.
   * - pressure_keep_idle (only with keepPressure=true): kept sandbox session
   *   with no WS viewer that has been idle for at least pressureIdleMs. Used by
   *   ensureCapacity() only after the normal pressure pass failed to free a
   *   slot, and only for the oldest kept sessions needed to make room.
   *
   * sandboxKeep sessions are never reclaimed by detached/pressure rules; on the
   * normal (no-pressure) path they only expire via max_ttl or idle_ttl (10 min).
   */
  collectReapable(now = Date.now(), { pressure = false, keepPressure = false } = {}) {
    const candidates = [];
    for (const session of this.sessions.values()) {
      if (session.closing) continue;
      // sandboxKeep is a plain property toggled by server.js
      // (markSandboxSession). Observe transitions here so a released sandbox
      // gets the short released TTL from the moment we see it cleared.
      if (session.sandboxKeep === true) {
        session.keepObserved = true;
        session.releasedAtMs = null;
        delete session.releasedTtlMsOverride;
      } else if (session.keepObserved === true && session.releasedAtMs == null) {
        session.releasedAtMs = now;
      }
      const releasedTtlMs = Number.isFinite(session.releasedTtlMsOverride)
        ? session.releasedTtlMsOverride
        : this.releasedTtlMs;
      const clients = session.clients || 0;
      let reason = null;
      if (now >= session.expiresAtMs) {
        reason = 'max_ttl';
      } else if (session.releasedAtMs != null && now - session.releasedAtMs >= releasedTtlMs) {
        reason = 'released_ttl';
      } else if (
        !session.sandboxKeep &&
        clients === 0 &&
        session.detachedSince !== null &&
        session.detachedSince !== undefined &&
        now - session.detachedSince >= this.detachedTtlMs
      ) {
        reason = 'detached_ttl';
      } else if (
        now - (session.lastActivityAt || session.createdAtMs || 0) >= this.idleTtlMs &&
        // Normal sessions only idle-reap while agent-owned and viewed. Sandbox
        // sessions (sandboxKeep) are reaped on idle even with no WS viewer,
        // because the user asked for a retention window after the last op.
        (session.sandboxKeep
          ? true
          : session.owner !== 'human' && clients > 0)
      ) {
        reason = 'idle_ttl';
      } else if (pressure && !session.sandboxKeep && clients === 0) {
        reason = 'pressure_detached';
      } else if (
        keepPressure &&
        session.sandboxKeep &&
        clients === 0 &&
        now - (session.lastActivityAt || session.createdAtMs || 0) >= this.pressureIdleMs
      ) {
        reason = 'pressure_keep_idle';
      }
      if (reason) candidates.push({ session, reason });
    }
    if (pressure || keepPressure) {
      candidates.sort(
        (a, b) => (a.session.lastActivityAt || 0) - (b.session.lastActivityAt || 0),
      );
    }
    return candidates;
  }

  /**
   * Make room for a new session. Reclaims idle/completed sessions first; if
   * every slot is still held by kept sandboxes, reclaims only the oldest kept
   * sessions that have been idle (clients===0) for at least pressureIdleMs.
   * Throws MAX_SESSIONS if no slot can be freed (never waits for TTL).
   */
  async ensureCapacity({ now = Date.now() } = {}) {
    if (this.sessions.size + this.creating < this.maxSessions) {
      return { ok: true, reaped: [] };
    }
    // Phase 1: TTL reclaims + immediate reclaim of non-kept detached sessions.
    const reaped = await this.reapIdle({ now, pressure: true });
    if (this.sessions.size + this.creating < this.maxSessions) {
      return { ok: true, reaped };
    }
    // Phase 2: still full — reclaim the oldest kept-but-idle sessions, one
    // slot at a time, so a burst of new conversations does not wipe every
    // retained sandbox at once. Active (clients>0) and recently used kept
    // sessions are never touched; the 10-minute retention path stays intact
    // whenever there is no pressure.
    const keepReaped = [];
    for (let attempt = 0; attempt <= this.maxSessions; attempt += 1) {
      if (this.sessions.size + this.creating < this.maxSessions) break;
      const needed = this.sessions.size + this.creating - this.maxSessions + 1;
      const before = this.sessions.size;
      const batch = await this.reapIdle({ now, keepPressure: true, limit: needed });
      keepReaped.push(...batch);
      if (batch.length === 0) break;
      if (this.sessions.size >= before) break;
    }
    if (this.sessions.size + this.creating < this.maxSessions) {
      return { ok: true, reaped: [...reaped, ...keepReaped] };
    }
    throw new SessionLimitError(
      `并发浏览器会话已达上限 ${this.maxSessions}（已尝试回收空闲/已完成会话及空闲超过 ${this.pressureIdleMs}ms 的保留会话；请稍后重试或调整 MIRROR_MAX_BROWSER_SESSIONS / MIRROR_BROWSER_PRESSURE_IDLE_MS）`,
    );
  }

  /**
   * v86-browser-slots: explicitly release a session (e.g. task ended and the
   * caller wants the short released TTL instead of waiting for idle_ttl).
   * `ttlMs: 0` destroys it immediately. server.js may keep calling
   * markSandboxSession(id, false); the reaper observes that transition too.
   */
  async releaseSession(sessionId, { ttlMs = null } = {}) {
    const session = this.getSession(sessionId);
    if (!session || session.closing) return { found: false, released: false };
    const now = Date.now();
    session.sandboxKeep = false;
    session.keepObserved = true;
    session.releasedAtMs = now;
    if (ttlMs !== null && ttlMs !== undefined) {
      const n = Number(ttlMs);
      if (Number.isFinite(n) && n >= 0) session.releasedTtlMsOverride = Math.floor(n);
    } else {
      delete session.releasedTtlMsOverride;
    }
    const effectiveTtlMs = Number.isFinite(session.releasedTtlMsOverride)
      ? session.releasedTtlMsOverride
      : this.releasedTtlMs;
    if (effectiveTtlMs <= 0) {
      const result = await this.destroySession(sessionId, { reason: 'released' });
      return { found: true, released: true, destroyed: true, ...result };
    }
    return {
      found: true,
      released: true,
      destroyed: false,
      releasedAt: new Date(now).toISOString(),
      releasedTtlMs: effectiveTtlMs,
    };
  }

  /** Periodic sweep (called by the reaper timer); fire-and-forget cleanup. */
  reap(now = Date.now()) {
    if (this.stopping) return [];
    const candidates = this.collectReapable(now);
    const reaped = [];
    for (const { session, reason } of candidates) {
      logger.info('[local-chrome] reaping session', { sessionId: session.sessionId, reason });
      reaped.push({ sessionId: session.sessionId, reason });
      this.destroySession(session.sessionId, { reason }).catch((error) => {
        logger.error('[local-chrome] reap failed', {
          sessionId: session.sessionId,
          error: error?.message || String(error),
        });
      });
    }
    return reaped;
  }

  /**
   * v86-browser-slots: deterministic sweep that waits for cleanup. Used by
   * tests/tools and by ensureCapacity(); returns one result per session.
   */
  async reapIdle({ now = Date.now(), pressure = false, keepPressure = false, limit = null } = {}) {
    if (this.stopping) return [];
    const candidates = this.collectReapable(now, { pressure, keepPressure });
    const maxReaps = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : null;
    const results = [];
    for (const { session, reason } of candidates) {
      if (maxReaps !== null && results.length >= maxReaps) break;
      if (!this.sessions.has(session.sessionId)) continue;
      if (reason === 'pressure_keep_idle') {
        const idleMs = now - (session.lastActivityAt || session.createdAtMs || 0);
        logger.warn('[local-chrome] pressure reclaiming kept idle session', {
          sessionId: session.sessionId,
          reason,
          idleMs,
          pressureIdleMs: this.pressureIdleMs,
          clients: session.clients || 0,
          maxSessions: this.maxSessions,
        });
        this.emit('pressureReclaim', {
          sessionId: session.sessionId,
          reason,
          idleMs,
          pressureIdleMs: this.pressureIdleMs,
          clients: session.clients || 0,
        });
      } else {
        logger.info('[local-chrome] reaping session', { sessionId: session.sessionId, reason });
      }
      try {
        const result = await this.destroySession(session.sessionId, { reason });
        results.push({ sessionId: session.sessionId, reason, ...result });
      } catch (error) {
        logger.error('[local-chrome] reap failed', {
          sessionId: session.sessionId,
          error: error?.message || String(error),
        });
        results.push({
          sessionId: session.sessionId,
          reason,
          error: error?.message || String(error),
        });
      }
    }
    return results;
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
