// Docker-backed session manager.
// - clones the chrome-node image (label managed_by=mirror-gateway)
// - cleans orphaned clones on startup
// - publishes CDP only on host loopback 127.0.0.1:19222-19299
// - enforces DETACHED_TTL_SEC / IDLE_TTL_SEC / MAX_SESSION_TTL_SEC
// - never invents a session when Docker is unavailable
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getDockerProbe, getDockerStatus } from './docker-probe.js';
import { CdpClient, getCdpTarget, getCdpVersion } from './cdp-client.js';
import { validateQuality, validateViewport } from './quality.js';
import { validateUrl } from './input-validator.js';
import { logger } from './logger.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(MODULE_DIR, '..');

function resolveSeedProfileDir() {
  // The seed lives on the Docker host. In host mode the default project path
  // works; in the gateway container compose should pass an absolute
  // SEED_PROFILE_HOST_DIR (or mount it at the same path). Empty/missing dirs
  // are ignored so clones fall back to a clean profile.
  const candidates = [];
  for (const name of ['SEED_PROFILE_HOST_DIR', 'MIRROR_SEED_PROFILE_DIR']) {
    const value = process.env[name];
    if (value && value.trim()) {
      const raw = value.trim();
      candidates.push(path.isAbsolute(raw) ? raw : path.resolve(PROJECT_ROOT, raw));
    }
  }
  candidates.push(path.resolve(PROJECT_ROOT, 'docker', 'chrome-node', 'seed-profile'));
  candidates.push('/app/docker/chrome-node/seed-profile');
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isDirectory() && fs.readdirSync(candidate).length > 0) return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export class DockerUnavailableError extends Error {
  constructor(reason) {
    super(reason || 'docker unavailable');
    this.name = 'DockerUnavailableError';
    this.code = 'DOCKER_UNAVAILABLE';
    this.reason = reason || 'docker unavailable';
  }
}

export class SessionLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionLimitError';
    this.code = 'MAX_SESSIONS';
  }
}

export class SessionCreateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionCreateError';
    this.code = 'SESSION_CREATE_FAILED';
  }
}

export class SessionNotFoundError extends Error {
  constructor(sessionId) {
    super(`session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
    this.code = 'SESSION_NOT_FOUND';
  }
}

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function isDockerDaemonMessage(message) {
  return /cannot connect to the docker daemon|is the docker daemon running|error during connect|docker daemon/i.test(String(message || ''));
}

function isNoSuchContainer(message) {
  return /no such container|no such object/i.test(String(message || ''));
}

function isPortConflict(message) {
  return /port is already allocated|address already in use|failed to bind host port/i.test(String(message || ''));
}

export class ContainerManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.image = options.image || process.env.MIRROR_CHROME_IMAGE || process.env.CHROME_IMAGE || 'dockerdemo/chrome-node:latest';
    this.network = options.network || process.env.MIRROR_DOCKER_NETWORK || process.env.DOCKER_NETWORK || 'muse_internal';
    this.egressNetwork =
      options.egressNetwork !== undefined
        ? options.egressNetwork
        : process.env.MIRROR_DOCKER_EGRESS_NETWORK !== undefined
          ? process.env.MIRROR_DOCKER_EGRESS_NETWORK
          : 'chrome_egress';
    this.maxSessions = options.maxSessions || envInt('MIRROR_MAX_SESSIONS', envInt('MAX_SESSIONS', 3));
    this.detachedTtlSec = options.detachedTtlSec || envInt('DETACHED_TTL_SEC', 120);
    this.idleTtlSec = options.idleTtlSec || envInt('IDLE_TTL_SEC', 600);
    this.maxSessionTtlSec = options.maxSessionTtlSec || envInt('MAX_SESSION_TTL_SEC', 3600);
    this.cdpPortMin = options.cdpPortMin || envInt('MIRROR_CDP_PORT_MIN', 19222);
    this.cdpPortMax = options.cdpPortMax || envInt('MIRROR_CDP_PORT_MAX', 19299);
    this.containerPort = 9222;
    this.cdpReadyTimeoutMs = options.cdpReadyTimeoutMs || envInt('MIRROR_CDP_READY_TIMEOUT_MS', 30000);
    this.reaperIntervalMs = options.reaperIntervalMs || envInt('MIRROR_REAPER_INTERVAL_MS', 5000);
    this.hardening = process.env.MIRROR_CONTAINER_HARDENING !== '0';
    this.containerPrefix = process.env.MIRROR_CONTAINER_PREFIX || 'mirror-chrome';
    this.seedProfileDir = options.seedProfileDir !== undefined ? options.seedProfileDir : resolveSeedProfileDir();
    this.seedDiscoveryAttempted = false;

    const explicitMode = process.env.MIRROR_CDP_CONNECT_MODE;
    if (explicitMode === 'network' || explicitMode === 'host') {
      this.cdpConnectMode = explicitMode;
    } else if (process.env.MIRROR_GATEWAY_IN_DOCKER === '1' || fs.existsSync('/.dockerenv')) {
      this.cdpConnectMode = 'network';
    } else {
      this.cdpConnectMode = 'host';
    }

    this.sessions = new Map();
    this.reservedPorts = new Set();
    this.creating = 0;
    this.orphanCleanupDone = false;
    this.orphanCleanupPromise = null;
    this.stopping = false;
    this.reaperTimer = null;

    this.probeListener = (status) => {
      if (status?.available && this.sessions.size === 0 && this.creating === 0) {
        this.cleanupOrphans().catch(() => {});
      }
    };
    getDockerProbe().on('change', this.probeListener);
    this.startReaper();
  }

  startReaper() {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => this.reap(), this.reaperIntervalMs);
    this.reaperTimer.unref?.();
  }

  async init() {
    const docker = await getDockerStatus();
    logger.info('[docker] probe', {
      available: docker.available,
      reason: docker.reason,
      serverVersion: docker.serverVersion,
    });
    if (docker.available) {
      await this.cleanupOrphans();
    }
  }

  docker(args, { timeoutMs = 15000 } = {}) {
    logger.debug('[docker]', `docker ${args.join(' ')}`);
    return new Promise((resolve, reject) => {
      execFile(
        'docker',
        args,
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
            return;
          }
          const message = (stderr && String(stderr).trim()) || error.message || 'docker command failed';
          const wrapped = new Error(message);
          wrapped.code = error.code;
          wrapped.stderr = String(stderr || '');
          wrapped.stdout = String(stdout || '');
          wrapped.killed = error.killed;
          reject(wrapped);
        },
      );
    });
  }

  // Remove containers left behind by a previous gateway process. Never runs
  // while this manager has live sessions (daemon restart must not kill them).
  async cleanupOrphans() {
    if (this.orphanCleanupDone) return false;
    if (this.orphanCleanupPromise) return this.orphanCleanupPromise;
    const promise = (async () => {
      const docker = await getDockerStatus();
      if (!docker.available) return false;
      if (this.sessions.size > 0 || this.creating > 0) return false;
      const listed = await this.docker(
        ['ps', '-aq', '--filter', 'label=managed_by=mirror-gateway'],
        { timeoutMs: 10000 },
      );
      const ids = listed.stdout.split(/\s+/).map((id) => id.trim()).filter(Boolean);
      for (const id of ids) {
        try {
          await this.docker(['rm', '-f', id], { timeoutMs: 15000 });
          logger.info('[docker] removed orphan container', { container: id.slice(0, 12) });
        } catch (error) {
          logger.warn('[docker] failed to remove orphan container', error?.message || String(error));
        }
      }
      this.orphanCleanupDone = true;
      return true;
    })();
    this.orphanCleanupPromise = promise;
    try {
      return await promise;
    } catch (error) {
      logger.warn('[docker] orphan cleanup failed', error?.message || String(error));
      return false;
    } finally {
      if (this.orphanCleanupPromise === promise) this.orphanCleanupPromise = null;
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
    for (const session of this.sessions.values()) used.add(session.hostPort);
    for (const port of this.reservedPorts) used.add(port);
    for (let port = this.cdpPortMin; port <= this.cdpPortMax; port += 1) {
      if (used.has(port)) continue;
      this.reservedPorts.add(port);
      if (await this.isPortFree(port)) return port;
      this.reservedPorts.delete(port);
    }
    throw new SessionCreateError(`没有可用的 CDP 宿主机端口 (${this.cdpPortMin}-${this.cdpPortMax})`);
  }

  buildRunArgs({ name, sessionId, hostPort }) {
    const args = [
      'run',
      '-d',
      '--name',
      name,
      '--label',
      'managed_by=mirror-gateway',
      '--label',
      `mirror.session_id=${sessionId}`,
      '--network',
      this.network,
      '-p',
      `127.0.0.1:${hostPort}:${this.containerPort}`,
    ];
    if (this.seedProfileDir) {
      // Read-only seed; A's entrypoint does a COW copy into /data/profile.
      args.push('-v', `${this.seedProfileDir}:/seed/profile:ro`);
    }
    if (this.hardening) {
      args.push(
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges:true',
        '--shm-size',
        '1g',
        '--pids-limit',
        '256',
        '--memory',
        '2g',
      );
    }
    args.push(this.image);
    return args;
  }

  async resolveContainerIp(containerId) {
    const inspect = await this.docker(
      ['inspect', '-f', '{{json .NetworkSettings.Networks}}', containerId],
      { timeoutMs: 5000 },
    );
    let networks;
    try {
      networks = JSON.parse(inspect.stdout.trim());
    } catch {
      throw new SessionCreateError('无法解析容器网络信息');
    }
    let ip = networks?.[this.network]?.IPAddress;
    if (!ip) {
      ip = Object.values(networks || {})
        .map((entry) => entry?.IPAddress)
        .find((value) => typeof value === 'string' && value.length > 0);
    }
    if (!ip) throw new SessionCreateError('容器没有可用的内部 IP（CDP 无法访问）');
    return ip;
  }

  // In the compose deployment the gateway container cannot see the host seed
  // directory directly. If the chrome-node compose service is running, inspect
  // its /seed/profile mount source and reuse that host path for clones.
  async discoverSeedProfileDir() {
    try {
      const listed = await this.docker(
        ['ps', '-q', '--filter', 'label=com.docker.compose.service=chrome-node'],
        { timeoutMs: 5000 },
      );
      const ids = listed.stdout.split(/\s+/).map((id) => id.trim()).filter(Boolean);
      for (const id of ids) {
        const inspected = await this.docker(
          [
            'inspect',
            '-f',
            '{{range .Mounts}}{{if eq .Destination "/seed/profile"}}{{.Source}}{{end}}{{end}}',
            id,
          ],
          { timeoutMs: 5000 },
        );
        const source = inspected.stdout.trim();
        if (source) return source;
      }
    } catch (error) {
      logger.debug('[docker] seed profile discovery skipped', error?.message || String(error));
    }
    return null;
  }

  async waitForCdp(host, port) {
    const deadline = Date.now() + this.cdpReadyTimeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const version = await getCdpVersion(host, port, { timeoutMs: 1500 });
        if (version && (version.Browser || version['Protocol-Version'])) {
          return version;
        }
      } catch (error) {
        lastError = error;
      }
      await sleep(250);
    }
    throw new SessionCreateError(
      `CDP endpoint ${host}:${port} 在 ${this.cdpReadyTimeoutMs}ms 内未就绪${lastError ? `：${lastError.message}` : ''}`,
    );
  }

  async removeContainerQuietly(containerIdOrName) {
    if (!containerIdOrName) return;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.docker(['rm', '-f', containerIdOrName], { timeoutMs: 15000 });
        return true;
      } catch (error) {
        if (isNoSuchContainer(error?.message)) return true;
        logger.warn('[docker] rm -f failed', {
          container: String(containerIdOrName).slice(0, 12),
          attempt,
          error: error?.message || String(error),
        });
        if (attempt === 0) await sleep(200);
      }
    }
    return false;
  }

  async createSession({ initialUrl, viewport, quality, customQuality } = {}) {
    const viewportResult = validateViewport(viewport);
    if (!viewportResult.ok) throw new SessionCreateError(viewportResult.message);
    const qualityResult = validateQuality(quality, customQuality);
    if (!qualityResult.ok) throw new SessionCreateError(qualityResult.message);
    let normalizedInitialUrl = null;
    if (initialUrl !== undefined && initialUrl !== null) {
      // Defense in depth: the HTTP layer validates first, then the manager
      // validates again before the browser is allowed to navigate.
      normalizedInitialUrl = (await validateUrl(initialUrl)).url;
    }

    const docker = await getDockerStatus();
    if (!docker.available) {
      throw new DockerUnavailableError(docker.reason || 'docker unavailable');
    }

    // Clean orphans once before any container of this process exists. Do not
    // run while this manager already has sessions/in-flight creates, otherwise
    // a daemon restart could kill live clones.
    if (this.sessions.size === 0 && this.creating === 0) {
      await this.cleanupOrphans();
    }

    if (!this.seedProfileDir && !this.seedDiscoveryAttempted) {
      this.seedDiscoveryAttempted = true;
      const discovered = await this.discoverSeedProfileDir();
      if (discovered) {
        this.seedProfileDir = discovered;
        logger.info('[docker] discovered seed profile mount', { seedProfileDir: discovered });
      }
    }

    if (this.sessions.size + this.creating >= this.maxSessions) {
      throw new SessionLimitError(`并发会话已达上限 ${this.maxSessions}`);
    }

    this.creating += 1;
    const sessionId = crypto.randomBytes(12).toString('hex');
    const name = `${this.containerPrefix}-${sessionId}`;
    let containerId = null;
    let hostPort = null;
    let sessionAdded = false;
    try {
      // Retry with a different loopback port if Docker reports a bind conflict.
      let lastPortError = null;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        hostPort = await this.reservePort();
        try {
          const run = await this.docker(
            this.buildRunArgs({ name, sessionId, hostPort }),
            { timeoutMs: 30000 },
          );
          containerId = run.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || null;
          if (!containerId) throw new SessionCreateError('docker run 未返回容器 ID');
          break;
        } catch (error) {
          this.reservedPorts.delete(hostPort);
          hostPort = null;
          containerId = null;
          const message = error?.message || String(error);
          if (isPortConflict(message) && attempt < 7) {
            lastPortError = error;
            logger.warn('[docker] host port conflict, retrying', { attempt, error: message });
            continue;
          }
          if (error?.code === 'ENOENT') throw new DockerUnavailableError('docker CLI not found');
          if (isDockerDaemonMessage(message)) throw new DockerUnavailableError(message);
          throw new SessionCreateError(`docker run 失败：${message}`);
        }
      }
      if (!containerId || !hostPort) {
        throw new SessionCreateError(`无法分配 CDP 宿主机端口${lastPortError ? `：${lastPortError.message}` : ''}`);
      }

      // Attach the egress network so Chrome can reach public web pages.
      if (this.egressNetwork && this.egressNetwork !== this.network) {
        try {
          await this.docker(['network', 'connect', this.egressNetwork, containerId], { timeoutMs: 10000 });
        } catch (error) {
          throw new SessionCreateError(
            `无法将容器连接到出口网络 ${this.egressNetwork}：${error?.message || String(error)}`,
          );
        }
      }

      let cdpHost;
      let cdpPort;
      if (this.cdpConnectMode === 'network') {
        cdpHost = await this.resolveContainerIp(containerId);
        cdpPort = this.containerPort;
      } else {
        cdpHost = '127.0.0.1';
        cdpPort = hostPort;
      }

      await this.waitForCdp(cdpHost, cdpPort);

      if (normalizedInitialUrl) {
        try {
          const { wsUrl } = await getCdpTarget(cdpHost, cdpPort, { timeoutMs: 4000 });
          const cdp = await CdpClient.connect(wsUrl, { timeoutMs: 8000 });
          try {
            await cdp.send('Page.enable', {}, { timeoutMs: 5000 });
            await cdp.send('Page.navigate', { url: normalizedInitialUrl }, { timeoutMs: 15000 });
          } finally {
            cdp.close(1000, 'initial navigation done');
          }
        } catch (error) {
          // Public pages inside chrome-node may need longer on a cold egress
          // network. A slow initial page must not fail a healthy browser
          // session; callers can navigate again at any time.
          logger.warn('[docker] initial navigation timed out; session stays available', {
            sessionId,
            url: normalizedInitialUrl,
            error: error?.message || String(error),
          });
        }
      }

      const now = Date.now();
      const session = {
        sessionId,
        status: 'active',
        runtime: 'docker',
        mode: 'docker',
        containerId,
        containerName: name,
        image: this.image,
        network: this.network,
        hostPort,
        cdpHost,
        cdpPort,
        createdAt: new Date(now).toISOString(),
        createdAtMs: now,
        expiresAt: new Date(now + this.maxSessionTtlSec * 1000).toISOString(),
        expiresAtMs: now + this.maxSessionTtlSec * 1000,
        viewport: viewportResult.viewport,
        quality: qualityResult.quality,
        customQuality: qualityResult.customQuality,
        initialUrl: normalizedInitialUrl,
        initialNavigationDone: Boolean(normalizedInitialUrl),
        seedProfileDir: this.seedProfileDir,
        owner: 'agent',
        controlChangedAt: new Date(now).toISOString(),
        clients: 0,
        lastActivityAt: now,
        detachedSince: now,
        closing: false,
        closePromise: null,
      };
      this.sessions.set(sessionId, session);
      sessionAdded = true;
      this.reservedPorts.delete(hostPort);
      logger.info('[docker] session created', {
        sessionId,
        container: containerId.slice(0, 12),
        hostPort,
        cdpHost,
        cdpPort,
        viewport: session.viewport,
        quality: session.quality,
        seedProfile: session.seedProfileDir,
      });
      this.emit('sessionCreated', session);
      return session;
    } catch (error) {
      if (sessionAdded) this.sessions.delete(sessionId);
      if (containerId) await this.removeContainerQuietly(containerId);
      if (hostPort) this.reservedPorts.delete(hostPort);
      if (error instanceof DockerUnavailableError || error instanceof SessionLimitError || error instanceof SessionCreateError) {
        throw error;
      }
      if (error?.code === 'ENOENT') throw new DockerUnavailableError('docker CLI not found');
      if (isDockerDaemonMessage(error?.message)) throw new DockerUnavailableError(error.message);
      throw new SessionCreateError(`创建会话失败：${error?.message || String(error)}`);
    } finally {
      this.creating -= 1;
    }
  }

  async navigateSession(sessionId, url) {
    const session = this.getSession(sessionId);
    if (!session || session.closing) throw new SessionNotFoundError(sessionId);
    const { wsUrl } = await getCdpTarget(session.cdpHost, session.cdpPort, { timeoutMs: 4000 });
    const cdp = await CdpClient.connect(wsUrl, { timeoutMs: 8000 });
    try {
      const result = await cdp.send('Page.navigate', { url }, { timeoutMs: 15000 });
      session.lastActivityAt = Date.now();
      if (result?.errorText) {
        logger.warn('[docker] navigate returned errorText', { sessionId, url, errorText: result.errorText });
      }
      return result;
    } finally {
      cdp.close(1000, 'navigate done');
    }
  }

  attachClient(sessionId) {
    const session = this.getSession(sessionId);
    if (!session || session.closing) return false;
    // One viewer per session keeps the CDP screencast deterministic.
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

  async destroySession(sessionId, { reason = 'user' } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) return { found: false, removed: false, containerRemoved: true };
    if (session.closePromise) {
      const result = await session.closePromise;
      return { found: true, removed: true, ...result };
    }
    session.closing = true;
    this.sessions.delete(sessionId);
    // Close viewers immediately, then remove the container.
    this.emit('sessionClosed', { sessionId, reason, containerRemoved: null });
    const promise = (async () => {
      const containerRemoved = await this.removeContainerQuietly(session.containerId || session.containerName);
      if (!containerRemoved) {
        logger.error('[docker] container removal failed; container may leak', {
          sessionId,
          container: String(session.containerId || session.containerName).slice(0, 12),
        });
      }
      return { containerRemoved };
    })();
    session.closePromise = promise;
    const result = await promise;
    this.reservedPorts.delete(session.hostPort);
    this.emit('sessionRemoved', { sessionId, reason, ...result });
    logger.info('[docker] session closed', { sessionId, reason, containerRemoved: result.containerRemoved });
    return { found: true, removed: true, ...result };
  }

  async destroyAll(reason = 'shutdown') {
    const ids = [...this.sessions.keys()];
    const results = [];
    for (const id of ids) {
      try {
        results.push({ sessionId: id, ...(await this.destroySession(id, { reason })) });
      } catch (error) {
        logger.error('[docker] destroyAll failed', { sessionId: id, error: error?.message || String(error) });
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
        // v3.2 sandbox sessions are retained for idle_ttl after the last op;
        // detached_ttl must not kill them while no WS viewer is attached.
        !session.sandboxKeep &&
        session.clients === 0 &&
        session.detachedSince !== null &&
        now - session.detachedSince >= this.detachedTtlSec * 1000
      ) {
        reason = 'detached_ttl';
      } else if (
        now - session.lastActivityAt >= this.idleTtlSec * 1000 &&
        (session.sandboxKeep
          ? true
          : session.owner !== 'human' && session.clients > 0)
      ) {
        reason = 'idle_ttl';
      }
      if (reason) {
        logger.info('[docker] reaping session', { sessionId: session.sessionId, reason });
        this.destroySession(session.sessionId, { reason }).catch((error) => {
          logger.error('[docker] reap failed', { sessionId: session.sessionId, error: error?.message || String(error) });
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
    getDockerProbe().off('change', this.probeListener);
    return this.destroyAll('shutdown');
  }
}
