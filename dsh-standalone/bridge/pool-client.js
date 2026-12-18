'use strict';

/*
 * dsh-standalone pool client.
 *
 * - DockerPool: one task -> one cloned Chrome container -> one loopback CDP
 *   endpoint. Containers are created/destroyed by the bridge; nothing here
 *   ever publishes CDP on a public interface.
 * - CdpClient: a tiny dependency-free Chrome DevTools Protocol client built
 *   on Node's global WebSocket (Node >= 22). It is used for page-session
 *   probes, navigation/checkpoint restore, input forwarding and viewport
 *   changes.
 *
 * No npm dependencies. If Docker is missing every operation fails loudly with
 * a truthful reason instead of pretending a browser exists.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

function run(file, args, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: opts.timeoutMs || 15000,
        maxBuffer: opts.maxBuffer || 2 * 1024 * 1024,
        encoding: 'utf8'
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
          return;
        }
        const detail = String(stderr || stdout || error.message || '').trim();
        const wrapped = new Error(
          `${file} ${args.slice(0, 2).join(' ')} failed: ${detail || error.code || 'unknown error'}`
        );
        wrapped.code = error.code;
        wrapped.signal = error.signal || null;
        wrapped.killed = Boolean(error.killed);
        wrapped.stdout = String(stdout || '');
        wrapped.stderr = String(stderr || '');
        reject(wrapped);
      }
    );
  });
}

async function httpGetJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 3000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error('invalid JSON response');
    }
  } finally {
    clearTimeout(timer);
  }
}

function normalizeWsUrl(wsUrl, endpoint) {
  if (!wsUrl) throw new Error('CDP target has no webSocketDebuggerUrl');
  const endpointUrl = new URL(endpoint);
  const target = new URL(wsUrl);
  if (target.protocol !== 'ws:' && target.protocol !== 'wss:') {
    throw new Error(`unexpected CDP WebSocket protocol: ${target.protocol}`);
  }
  target.hostname = endpointUrl.hostname;
  target.port = endpointUrl.port || (target.protocol === 'wss:' ? '443' : '80');
  return target.toString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class CdpClient {
  constructor(wsUrl, options) {
    const opts = options || {};
    this.wsUrl = wsUrl;
    this.timeoutMs = opts.timeoutMs || 5000;
    this.onClose = typeof opts.onClose === 'function' ? opts.onClose : null;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.waiters = [];
    this.opened = false;
    this.closed = false;
  }

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === 1 && this.opened && !this.closed);
  }

  connect(timeoutMs) {
    if (this.isOpen()) return Promise.resolve(this);
    if (typeof WebSocket === 'undefined') {
      return Promise.reject(new Error('global WebSocket is unavailable in this Node.js runtime'));
    }
    if (this.ws) {
      try { this.ws.close(); } catch (err) { /* ignore */ }
      this.ws = null;
    }
    this.closed = false;
    this.opened = false;
    const limit = timeoutMs || this.timeoutMs;
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch (err) { /* ignore */ }
        reject(new Error('CDP WebSocket connect timeout'));
      }, limit);

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.opened = true;
        resolve(this);
      });

      ws.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('CDP WebSocket connection error'));
      });

      ws.addEventListener('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('CDP WebSocket closed before it opened'));
        }
        this._handleClose();
      });

      ws.addEventListener('message', (event) => {
        this._handleMessage(event);
      });
    });
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.opened = false;
    const error = new Error('CDP connection closed');
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters = [];
    if (this.onClose) {
      try { this.onClose(error); } catch (err) { /* ignore */ }
    }
  }

  _handleMessage(event) {
    let text = event && event.data;
    if (typeof text !== 'string') {
      try {
        if (Buffer.isBuffer(text)) text = text.toString('utf8');
        else if (text instanceof ArrayBuffer) text = Buffer.from(text).toString('utf8');
        else text = String(text);
      } catch (err) {
        return;
      }
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch (err) {
      return;
    }
    if (message.id !== undefined && message.id !== null) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const err = new Error(
          `CDP ${pending.method} failed: ${message.error.message || 'unknown error'}`
        );
        err.cdpCode = message.error.code;
        err.cdpData = message.error.data;
        pending.reject(err);
      } else {
        pending.resolve(message.result || {});
      }
      return;
    }
    if (typeof message.method === 'string') {
      const remaining = [];
      for (const waiter of this.waiters) {
        if (waiter.method === message.method) {
          clearTimeout(waiter.timer);
          waiter.resolve(message.params || {});
        } else {
          remaining.push(waiter);
        }
      }
      this.waiters = remaining;
    }
  }

  send(method, params, timeoutMs) {
    if (!this.isOpen()) return Promise.reject(new Error('CDP connection is not open'));
    const id = this.nextId;
    this.nextId += 1;
    const limit = timeoutMs || this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, limit);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  waitForEvent(method, timeoutMs) {
    if (!this.isOpen()) return Promise.reject(new Error('CDP connection is not open'));
    return new Promise((resolve, reject) => {
      const waiter = { method, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((item) => item !== waiter);
        reject(new Error(`CDP event ${method} timed out`));
      }, timeoutMs || this.timeoutMs);
      this.waiters.push(waiter);
    });
  }

  async evaluate(expression, timeoutMs) {
    const result = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: false },
      timeoutMs || this.timeoutMs
    );
    if (result.exceptionDetails) {
      throw new Error('Runtime.evaluate threw an exception');
    }
    return result.result ? result.result.value : undefined;
  }

  async navigate(url, options) {
    const opts = options || {};
    const loadTimeout = opts.timeoutMs || 15000;
    try {
      await this.send('Page.enable', {}, 3000);
    } catch (err) {
      // Page.enable is best-effort; some builds reject it on odd targets.
    }
    let loadSettled = false;
    const loadPromise = this.waitForEvent('Page.loadEventFired', loadTimeout)
      .then(() => { loadSettled = true; return { loaded: true, timedOut: false }; })
      .catch(() => { loadSettled = true; return { loaded: false, timedOut: true }; });
    try {
      const result = await this.send('Page.navigate', { url }, loadTimeout);
      if (result.errorText) {
        return {
          frameId: result.frameId || null,
          errorText: result.errorText,
          loaded: false,
          loadTimedOut: false
        };
      }
      const load = await loadPromise;
      return {
        frameId: result.frameId || null,
        errorText: null,
        loaded: load.loaded,
        loadTimedOut: load.timedOut && !loadSettled ? true : Boolean(load.timedOut)
      };
    } catch (err) {
      if (!loadSettled) {
        // Avoid an unhandled rejection from the load waiter.
        loadPromise.catch(() => {});
      }
      throw err;
    }
  }

  dispatchMouse(params, timeoutMs) {
    return this.send('Input.dispatchMouseEvent', params, timeoutMs || this.timeoutMs);
  }

  dispatchKey(params, timeoutMs) {
    return this.send('Input.dispatchKeyEvent', params, timeoutMs || this.timeoutMs);
  }

  insertText(text, timeoutMs) {
    return this.send('Input.insertText', { text }, timeoutMs || this.timeoutMs);
  }

  applyViewport(width, height) {
    return this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false
    });
  }

  close() {
    this.closed = true;
    this.opened = false;
    if (this.ws) {
      try { this.ws.close(); } catch (err) { /* ignore */ }
    }
    const error = new Error('CDP client closed');
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters = [];
  }
}

class DockerPool {
  constructor(options) {
    const opts = options || {};
    this.dockerBin = opts.dockerBin || 'docker';
    this.image = opts.image || 'dockerdemo/chrome-node:latest';
    this.network = opts.network || '';
    this.portMin = Number.isInteger(opts.portMin) ? opts.portMin : 19222;
    this.portMax = Number.isInteger(opts.portMax) ? opts.portMax : 19299;
    this.usedPorts = new Set();
    this.instanceId = opts.instanceId || crypto.randomBytes(4).toString('hex');
    this.cdpReadyTimeoutMs = opts.cdpReadyTimeoutMs || 30000;
    this.containerMemory = opts.containerMemory || '2g';
    this.containerShmSize = opts.containerShmSize || '1g';
    this.containerPidsLimit = opts.containerPidsLimit || 256;
    this.seedProfileHostDir = opts.seedProfileHostDir ? path.resolve(opts.seedProfileHostDir) : null;
    this.seedProfileContainerPath = opts.seedProfileContainerPath || '/seed/profile';
    this.dockerAvailable = false;
    this.dockerVersion = null;
    this.reason = 'docker availability not checked yet';
    this.imageAvailable = null;
    this.imageId = null;
    this.imageReason = null;
    this.lastImageCheckAt = 0;
    this.detectInFlight = null;
    this.imageCheckInFlight = null;
  }

  getSeedProfileInfo() {
    const hostDir = this.seedProfileHostDir;
    if (!hostDir) {
      return {
        hostDir: null,
        containerPath: this.seedProfileContainerPath,
        available: false,
        reason: 'disabled or not configured'
      };
    }
    try {
      const stat = fs.statSync(hostDir);
      if (!stat.isDirectory()) {
        return {
          hostDir,
          containerPath: this.seedProfileContainerPath,
          available: false,
          reason: 'not a directory'
        };
      }
      const entries = fs.readdirSync(hostDir);
      return {
        hostDir,
        containerPath: this.seedProfileContainerPath,
        available: entries.length > 0,
        reason: entries.length > 0 ? null : 'directory is empty'
      };
    } catch (err) {
      return {
        hostDir,
        containerPath: this.seedProfileContainerPath,
        available: false,
        reason: err && err.code === 'ENOENT' ? 'directory not found' : (err && err.message ? err.message : 'unreadable')
      };
    }
  }

  async detect() {
    if (this.detectInFlight) return this.detectInFlight;
    this.detectInFlight = (async () => {
      try {
        const { stdout } = await run(this.dockerBin, ['info', '--format', '{{.ServerVersion}}'], {
          timeoutMs: 6000
        });
        this.dockerAvailable = true;
        this.dockerVersion = String(stdout).trim() || 'unknown';
        this.reason = null;
      } catch (err) {
        this.dockerAvailable = false;
        this.dockerVersion = null;
        if (err.code === 'ENOENT') {
          this.reason = 'docker CLI not found';
        } else {
          const detail = String(err.stderr || err.stdout || err.message || '')
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(0, 2)
            .join('; ');
          this.reason = detail || 'docker daemon unavailable';
        }
      }
      return { available: this.dockerAvailable, version: this.dockerVersion, reason: this.reason };
    })();
    try {
      return await this.detectInFlight;
    } finally {
      this.detectInFlight = null;
    }
  }

  async checkImage(options) {
    const opts = options || {};
    const now = Date.now();
    if (!opts.force && this.imageAvailable !== null && now - this.lastImageCheckAt < 10000) {
      return { available: this.imageAvailable, id: this.imageId, reason: this.imageReason };
    }
    if (this.imageCheckInFlight) return this.imageCheckInFlight;
    this.imageCheckInFlight = (async () => {
      try {
        const { stdout } = await run(this.dockerBin, ['image', 'inspect', this.image, '--format', '{{.Id}}'], {
          timeoutMs: 8000
        });
        this.imageAvailable = true;
        this.imageId = String(stdout).trim() || null;
        this.imageReason = null;
      } catch (err) {
        this.imageAvailable = false;
        this.imageId = null;
        this.imageReason = String(err.stderr || err.stdout || err.message || 'image not found')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 2)
          .join('; ') || 'image not found';
      }
      this.lastImageCheckAt = Date.now();
      return { available: this.imageAvailable, id: this.imageId, reason: this.imageReason };
    })();
    try {
      return await this.imageCheckInFlight;
    } finally {
      this.imageCheckInFlight = null;
    }
  }

  async isPortFree(port) {
    return new Promise((resolve) => {
      const server = net.createServer();
      let done = false;
      server.once('error', () => {
        if (done) return;
        done = true;
        resolve(false);
      });
      server.once('listening', () => {
        server.close(() => {
          if (done) return;
          done = true;
          resolve(true);
        });
      });
      try {
        server.listen(port, '127.0.0.1');
      } catch (err) {
        if (!done) {
          done = true;
          resolve(false);
        }
      }
    });
  }

  async allocatePort() {
    for (let port = this.portMin; port <= this.portMax; port += 1) {
      if (this.usedPorts.has(port)) continue;
      // Reserve first so concurrent allocations cannot pick the same port.
      this.usedPorts.add(port);
      // eslint-disable-next-line no-await-in-loop
      const free = await this.isPortFree(port);
      if (free) return port;
      this.usedPorts.delete(port);
    }
    throw new Error(`no free CDP port in range ${this.portMin}-${this.portMax}`);
  }

  releasePort(port) {
    if (Number.isInteger(port)) this.usedPorts.delete(port);
  }

  containerNameFor(taskId) {
    const safe = String(taskId || 'task')
      .replace(/[^A-Za-z0-9_.-]/g, '-')
      .replace(/^[^A-Za-z0-9]+/, '')
      .slice(0, 28) || 'task';
    const suffix = `${this.instanceId.slice(0, 6)}-${crypto.randomBytes(2).toString('hex')}`;
    return `dsh-lease-${safe}-${suffix}`.slice(0, 63);
  }

  async createContainer(input) {
    const { taskId, port } = input;
    if (!taskId) throw new Error('createContainer requires taskId');
    if (!Number.isInteger(port)) throw new Error('createContainer requires a port');
    const name = this.containerNameFor(taskId);
    const args = [
      'run',
      '-d',
      '--rm',
      '--name', name,
      '--label', 'dsh.managed=true',
      '--label', 'dsh.bridge=standalone',
      '--label', `dsh.task.id=${taskId}`,
      '--label', `dsh.bridge.instance=${this.instanceId}`,
      '--publish', `127.0.0.1:${port}:9222`,
      '--memory', this.containerMemory,
      '--shm-size', this.containerShmSize,
      '--pids-limit', String(this.containerPidsLimit),
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges:true'
    ];
    if (this.network) args.push('--network', this.network);
    // A read-only seed profile is copied by the image entrypoint into a
    // writable /data/profile. Mount only when the host directory exists and is
    // non-empty; otherwise the container starts from its built-in state.
    const seed = this.getSeedProfileInfo();
    if (seed.available) {
      args.push('-v', `${seed.hostDir}:${seed.containerPath}:ro`);
    }
    args.push(this.image);
    const { stdout } = await run(this.dockerBin, args, { timeoutMs: 30000 });
    const containerId = String(stdout).trim().split(/\s+/)[0] || null;
    return {
      name,
      id: containerId,
      port,
      cdpEndpoint: `http://127.0.0.1:${port}`
    };
  }

  async destroyContainer(name) {
    if (!name) return { removed: false, alreadyGone: true };
    try {
      await run(this.dockerBin, ['rm', '-f', name], { timeoutMs: 15000 });
      return { removed: true, alreadyGone: false };
    } catch (err) {
      const detail = String(err.stderr || err.stdout || err.message || '');
      if (/no such container/i.test(detail)) {
        return { removed: false, alreadyGone: true };
      }
      return { removed: false, alreadyGone: false, error: detail.trim().slice(0, 500) };
    }
  }

  async inspectContainer(name) {
    if (!name) return { ok: false, reason: 'no container name recorded' };
    try {
      const { stdout } = await run(
        this.dockerBin,
        [
          'inspect',
          '--format',
          '{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.Status}}',
          name
        ],
        { timeoutMs: 5000 }
      );
      const [runningRaw, healthRaw, statusRaw] = String(stdout).trim().split('|');
      const running = runningRaw === 'true';
      const health = healthRaw || null;
      const status = statusRaw || 'unknown';
      if (!running) {
        return {
          ok: false,
          running: false,
          health,
          status,
          reason: `container is not running (status=${status})`
        };
      }
      if (health === 'unhealthy') {
        return {
          ok: false,
          running: true,
          health,
          status,
          reason: 'container healthcheck reports unhealthy'
        };
      }
      return { ok: true, running: true, health, status };
    } catch (err) {
      const detail = String(err.stderr || err.stdout || err.message || 'docker inspect failed')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 2)
        .join('; ');
      return { ok: false, running: false, health: null, status: 'missing', reason: detail };
    }
  }

  async waitForCdp(endpoint, timeoutMs) {
    const limit = timeoutMs || this.cdpReadyTimeoutMs;
    const deadline = Date.now() + limit;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const version = await httpGetJson(`${endpoint}/json/version`, 2000);
        if (version && (version.Browser || version['Protocol-Version'])) {
          return version;
        }
        lastError = new Error('CDP /json/version returned no browser version');
      } catch (err) {
        lastError = err;
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(500);
    }
    throw new Error(
      `CDP endpoint ${endpoint} did not become ready within ${limit}ms` +
      (lastError ? `: ${lastError.message}` : '')
    );
  }

  async getVersion(endpoint) {
    return httpGetJson(`${endpoint}/json/version`, 3000);
  }

  async listTargets(endpoint) {
    return httpGetJson(`${endpoint}/json/list`, 3000);
  }

  async getPageTarget(endpoint) {
    let targets = await this.listTargets(endpoint);
    if (!Array.isArray(targets)) targets = [];
    let page = targets.find((target) => target && target.type === 'page' && target.webSocketDebuggerUrl);
    if (page) {
      return {
        id: page.id || null,
        type: page.type,
        title: page.title || '',
        url: page.url || '',
        wsUrl: normalizeWsUrl(page.webSocketDebuggerUrl, endpoint),
        rawWsUrl: page.webSocketDebuggerUrl
      };
    }
    // No page target yet: ask the browser endpoint to create one, then retry.
    const version = await this.getVersion(endpoint);
    const browserWsUrl = normalizeWsUrl(version.webSocketDebuggerUrl, endpoint);
    const browser = new CdpClient(browserWsUrl, { timeoutMs: 5000 });
    try {
      await browser.connect(5000);
      await browser.send('Target.createTarget', { url: 'about:blank' }, 5000);
    } finally {
      browser.close();
    }
    targets = await this.listTargets(endpoint);
    if (!Array.isArray(targets)) targets = [];
    page = targets.find((target) => target && target.type === 'page' && target.webSocketDebuggerUrl);
    if (!page) throw new Error('no CDP page target is available');
    return {
      id: page.id || null,
      type: page.type,
      title: page.title || '',
      url: page.url || '',
      wsUrl: normalizeWsUrl(page.webSocketDebuggerUrl, endpoint),
      rawWsUrl: page.webSocketDebuggerUrl
    };
  }

  async connectPage(endpoint, options) {
    const page = await this.getPageTarget(endpoint);
    const client = new CdpClient(page.wsUrl, options);
    await client.connect();
    return { client, page };
  }

  async getCdpInfo(endpoint) {
    const version = await this.getVersion(endpoint);
    let targets = [];
    try {
      targets = await this.listTargets(endpoint);
    } catch (err) {
      targets = [];
    }
    if (!Array.isArray(targets)) targets = [];
    const page = targets.find((target) => target && target.type === 'page' && target.webSocketDebuggerUrl);
    return {
      version,
      browserWsUrl: version && version.webSocketDebuggerUrl
        ? normalizeWsUrl(version.webSocketDebuggerUrl, endpoint)
        : null,
      pageWsUrl: page ? normalizeWsUrl(page.webSocketDebuggerUrl, endpoint) : null,
      pageTarget: page ? { id: page.id || null, title: page.title || '', url: page.url || '' } : null,
      targetCount: targets.length
    };
  }

  async getContainerLogs(name, tail) {
    if (!name) return '';
    try {
      const { stdout, stderr } = await run(
        this.dockerBin,
        ['logs', '--tail', String(tail || 40), name],
        { timeoutMs: 5000, maxBuffer: 512 * 1024 }
      );
      return `${stdout}\n${stderr}`.trim().slice(0, 4000);
    } catch (err) {
      return '';
    }
  }
}

module.exports = {
  DockerPool,
  CdpClient,
  httpGetJson,
  normalizeWsUrl,
  run,
  sleep
};
