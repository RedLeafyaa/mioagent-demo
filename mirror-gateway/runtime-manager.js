// Runtime selection (v2.0):
//   docker available            -> mode "docker"
//   else local Chromium found   -> mode "local-chrome"
//   else                        -> mode "local-fallback"
// Docker and local-chrome managers expose the same session API, so the HTTP
// and WebSocket layers stay runtime-agnostic.
import { EventEmitter } from 'node:events';
import { getDockerStatus } from './docker-probe.js';
import { ContainerManager, SessionNotFoundError } from './container-manager.js';
import { LocalChromeManager } from './local-chrome-manager.js';
import { logger } from './logger.js';

export class BrowserUnavailableError extends Error {
  constructor(reason) {
    super(reason || 'no browser runtime available');
    this.name = 'BrowserUnavailableError';
    this.code = 'BROWSER_UNAVAILABLE';
    this.reason = reason || 'no browser runtime available';
  }
}

export class RuntimeManager extends EventEmitter {
  constructor({ docker, local } = {}) {
    super();
    this.docker = docker || new ContainerManager();
    this.local = local || new LocalChromeManager();
    // v86-browser-slots: expose the active runtime's slot/TTL settings. The
    // local Chrome runtime is the primary mode here; fall back to Docker's
    // values only when the local manager has none.
    this.maxSessions = Number.isFinite(this.local.maxSessions)
      ? this.local.maxSessions
      : this.docker.maxSessions;
    this.idleTtlSec = Number.isFinite(this.local.idleTtlSec)
      ? this.local.idleTtlSec
      : this.docker.idleTtlSec;
    this.docker.on('sessionClosed', (info) => {
      this.emit('sessionClosed', { ...info, runtime: 'docker' });
    });
    this.local.on('sessionClosed', (info) => {
      this.emit('sessionClosed', { ...info, runtime: 'local-chrome' });
    });
  }

  async init() {
    const results = await Promise.allSettled([this.docker.init(), this.local.init()]);
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.warn('[runtime] manager init failed', result.reason?.message || String(result.reason));
      }
    }
  }

  async getRuntimeInfo() {
    const docker = await getDockerStatus();
    const chrome = this.local.getInfo();
    // MIRROR_FORCE_RUNTIME=local-chrome forces the host-network Chromium path.
    // Useful in WSL where docker bridge containers cannot reach the public
    // internet but the host (and local-chrome) can. Real sessions still run.
    const forcedLocal = process.env.MIRROR_FORCE_RUNTIME === 'local-chrome';
    const dockerUsable = docker.available && !forcedLocal;
    const mode = dockerUsable ? 'docker' : chrome.available ? 'local-chrome' : 'local-fallback';
    const browserAvailable = Boolean(dockerUsable || chrome.available);
    let reason = null;
    if (!browserAvailable) {
      const parts = [];
      if (docker.reason) parts.push(`docker: ${docker.reason}`);
      if (chrome.reason) parts.push(`local Chromium: ${chrome.reason}`);
      reason = parts.join('; ') || 'no browser runtime available';
    }
    return {
      dockerAvailable: Boolean(dockerUsable),
      mode,
      browserAvailable,
      chromePath: chrome.path || null,
      reason,
      dockerReason: dockerUsable ? docker.reason || null : (forcedLocal ? 'forced local-chrome via MIRROR_FORCE_RUNTIME' : docker.reason || null),
      chrome,
    };
  }

  getSessionWithManager(sessionId) {
    const dockerSession = this.docker.getSession(sessionId);
    if (dockerSession) return { session: dockerSession, manager: this.docker };
    const localSession = this.local.getSession(sessionId);
    if (localSession) return { session: localSession, manager: this.local };
    return null;
  }

  getSession(sessionId) {
    return this.getSessionWithManager(sessionId)?.session || null;
  }

  listSessions() {
    const all = [...this.docker.listSessions(), ...this.local.listSessions()];
    all.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return all;
  }

  async createSession(args = {}) {
    const info = await this.getRuntimeInfo();
    if (info.mode === 'docker') {
      try {
        return await this.docker.createSession(args);
      } catch (error) {
        if (error?.code === 'DOCKER_UNAVAILABLE') {
          const chrome = this.local.getInfo();
          if (chrome.available) {
            logger.warn('[runtime] Docker became unavailable; falling back to local-chrome', {
              reason: error.reason || error.message,
            });
            return this.local.createSession(args);
          }
          throw new BrowserUnavailableError(error.reason || info.reason || 'docker unavailable');
        }
        throw error;
      }
    }
    if (info.mode === 'local-chrome') {
      return this.local.createSession(args);
    }
    throw new BrowserUnavailableError(info.reason || 'no browser runtime available');
  }

  async navigateSession(sessionId, url) {
    const found = this.getSessionWithManager(sessionId);
    if (!found) throw new SessionNotFoundError(sessionId);
    return found.manager.navigateSession(sessionId, url);
  }

  attachClient(sessionId) {
    const found = this.getSessionWithManager(sessionId);
    if (!found) return false;
    return found.manager.attachClient(sessionId);
  }

  detachClient(sessionId) {
    const found = this.getSessionWithManager(sessionId);
    if (found) found.manager.detachClient(sessionId);
  }

  touch(sessionId) {
    const found = this.getSessionWithManager(sessionId);
    if (found) found.manager.touch(sessionId);
  }

  setOwner(sessionId, owner, controlChangedAt) {
    const found = this.getSessionWithManager(sessionId);
    if (!found) return null;
    return found.manager.setOwner(sessionId, owner, controlChangedAt);
  }

  async destroySession(sessionId, options = {}) {
    const found = this.getSessionWithManager(sessionId);
    if (!found) return { found: false, removed: false, cleanupOk: true };
    const result = await found.manager.destroySession(sessionId, options);
    const cleanupOk = result.cleanupOk ?? result.containerRemoved !== false;
    return { ...result, runtime: found.session.runtime, cleanupOk };
  }

  async destroyAll(reason = 'shutdown') {
    const [dockerResults, localResults] = await Promise.all([
      this.docker.destroyAll(reason),
      this.local.destroyAll(reason),
    ]);
    return [...dockerResults, ...localResults];
  }

  async shutdown() {
    const results = await Promise.allSettled([this.docker.shutdown(), this.local.shutdown()]);
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.warn('[runtime] manager shutdown failed', result.reason?.message || String(result.reason));
      }
    }
  }
}
