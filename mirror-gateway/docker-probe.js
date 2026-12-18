// Docker availability probe.
// Runs `docker info` at startup and every 10 seconds, caches the result for
// 10 seconds and exposes getDockerStatus(). A missing CLI is reported honestly
// as `docker CLI not found`; nothing here ever invents a Docker daemon.
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';

const PROBE_INTERVAL_MS = 10_000;
const CACHE_TTL_MS = 10_000;
const PROBE_TIMEOUT_MS = 4_000;

function firstLine(text) {
  if (!text) return '';
  return String(text).trim().split(/\r?\n/).find(Boolean) || '';
}

function probeOnce() {
  return new Promise((resolve) => {
    execFile(
      'docker',
      ['info', '--format', '{{.ServerVersion}}'],
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            available: true,
            reason: null,
            serverVersion: String(stdout || '').trim() || null,
            checkedAt: new Date().toISOString(),
          });
          return;
        }
        let reason;
        if (error.code === 'ENOENT') {
          reason = 'docker CLI not found';
        } else if (error.killed || error.signal === 'SIGTERM' || /ETIMEDOUT/i.test(String(error.code || ''))) {
          reason = 'docker info timed out';
        } else {
          const detail = firstLine(stderr) || firstLine(error.message);
          if (/cannot connect to the docker daemon|is the docker daemon running|error during connect|permission denied/i.test(detail)) {
            reason = detail;
          } else {
            reason = detail || `docker info failed (code ${error.code ?? 'unknown'})`;
          }
        }
        resolve({
          available: false,
          reason,
          serverVersion: null,
          checkedAt: new Date().toISOString(),
        });
      },
    );
  });
}

export class DockerProbe extends EventEmitter {
  constructor({ intervalMs = PROBE_INTERVAL_MS, cacheTtlMs = CACHE_TTL_MS } = {}) {
    super();
    this.intervalMs = intervalMs;
    this.cacheTtlMs = cacheTtlMs;
    this.status = null;
    this.checkedAtMs = 0;
    this.inflight = null;
    this.timer = null;
  }

  // Always performs a fresh `docker info` probe (deduplicated while in flight).
  async refresh() {
    if (this.inflight) return this.inflight;
    this.inflight = probeOnce()
      .then((status) => {
        const previous = this.status;
        this.status = status;
        this.checkedAtMs = Date.now();
        if (!previous || previous.available !== status.available) {
          this.emit('change', status);
        }
        return status;
      })
      .catch((error) => {
        const status = {
          available: false,
          reason: `docker probe failed: ${firstLine(error?.message) || 'unknown error'}`,
          serverVersion: null,
          checkedAt: new Date().toISOString(),
        };
        this.status = status;
        this.checkedAtMs = Date.now();
        return status;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  // Returns the cached status, refreshing when the cache is older than 10s.
  async get() {
    if (!this.status || Date.now() - this.checkedAtMs >= this.cacheTtlMs) {
      return this.refresh();
    }
    return this.status;
  }

  // Synchronous peek used only for logging; never used for API decisions.
  peek() {
    return this.status;
  }

  start() {
    if (this.timer) return this;
    this.refresh().catch(() => {});
    this.timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

const singleton = new DockerProbe();

export async function getDockerStatus() {
  return singleton.get();
}

export function startDockerProbe() {
  return singleton.start();
}

export function stopDockerProbe() {
  singleton.stop();
}

export function getDockerProbe() {
  return singleton;
}

export { probeOnce };
