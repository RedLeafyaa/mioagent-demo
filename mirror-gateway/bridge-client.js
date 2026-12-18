// Optional HTTP client for the independent DSH bridge (agent C).
// BRIDGE_URL defaults to http://127.0.0.1:18791; set BRIDGE_URL=off to disable.
// The gateway never requires the bridge to serve preview/no-Docker requests.
import { logger } from './logger.js';

function normalizeBaseUrl(value) {
  if (value === undefined || value === null) return 'http://127.0.0.1:18791';
  const raw = String(value).trim();
  if (!raw || raw.toLowerCase() === 'off' || raw.toLowerCase() === 'disabled') return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function describeFetchError(error) {
  if (!error) return 'bridge request failed';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'bridge 请求超时';
  const cause = error.cause;
  if (cause && (cause.code || cause.message)) return `${cause.code || ''} ${cause.message || ''}`.trim();
  return error.message || 'bridge request failed';
}

export class BridgeClient {
  constructor({
    baseUrl = process.env.BRIDGE_URL,
    token = process.env.MIRROR_BRIDGE_TOKEN || '',
    healthTtlMs = 3000,
    timeoutMs = 2500,
  } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = token || '';
    this.healthTtlMs = healthTtlMs;
    this.timeoutMs = timeoutMs;
    this.healthCache = null;
    this.healthCheckedAt = 0;
    if (this.baseUrl) {
      logger.info('[bridge] configured', { baseUrl: this.baseUrl, token: Boolean(this.token) });
    } else {
      logger.info('[bridge] disabled (BRIDGE_URL=off)');
    }
  }

  get configured() {
    return Boolean(this.baseUrl);
  }

  async request(method, path, body, { timeoutMs = this.timeoutMs } = {}) {
    if (!this.baseUrl) {
      return { ok: false, status: 0, unavailable: true, skipped: true, reason: 'bridge 未配置' };
    }
    const headers = { Accept: 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    try {
      const response = await fetch(`${this.baseUrl}${path}`, init);
      let data = null;
      const text = await response.text();
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      return {
        ok: response.ok && (data === null || data.ok !== false),
        status: response.status,
        data,
        unavailable: false,
      };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        data: null,
        unavailable: true,
        reason: describeFetchError(error),
      };
    }
  }

  // Cached bridge health. `ready` is true only when the bridge reports
  // ok:true and dockerAvailable:true (preview-mode bridge is not "ready" for
  // Docker sessions).
  async health() {
    if (!this.baseUrl) {
      return { reachable: false, ready: false, reason: 'bridge 未配置', data: null };
    }
    const now = Date.now();
    if (this.healthCache && now - this.healthCheckedAt < this.healthTtlMs) {
      return this.healthCache;
    }
    const result = await this.request('GET', '/healthz', undefined, { timeoutMs: 1500 });
    let cache;
    if (result.unavailable) {
      cache = { reachable: false, ready: false, reason: result.reason || 'bridge 不可达', data: null };
    } else if (!result.ok) {
      cache = {
        reachable: true,
        ready: false,
        reason: result.data?.error || `bridge health HTTP ${result.status}`,
        data: result.data,
      };
    } else {
      const data = result.data || {};
      cache = {
        reachable: true,
        ready: data.ok === true && data.dockerAvailable === true,
        reason: data.ok === true ? (data.dockerAvailable === true ? null : `bridge mode=${data.mode || 'unknown'}`) : 'bridge health not ok',
        data,
      };
    }
    this.healthCache = cache;
    this.healthCheckedAt = now;
    return cache;
  }

  // Register a gateway-managed (external) session so bridge control/approval
  // endpoints know it. Failure is non-fatal; control uses registerIfMissing.
  async registerSession(session, idleTtlSec) {
    if (!this.baseUrl) return { ok: false, skipped: true, reason: 'bridge 未配置' };
    return this.request(
      'POST',
      '/api/sessions/register',
      {
        sessionId: session.sessionId,
        mode: session.mode || 'docker',
        cdpEndpoint: `http://${session.cdpHost}:${session.cdpPort}`,
        containerName: session.containerName,
        initialUrl: session.initialUrl || undefined,
        viewport: session.viewport,
        quality: session.quality,
        customQuality: session.customQuality ?? undefined,
        idleTtlSec,
      },
      { timeoutMs: 2000 },
    );
  }

  async forwardControl({ sessionId, owner, note }) {
    return this.request(
      'POST',
      '/control',
      { sessionId, owner, note, registerIfMissing: true },
      { timeoutMs: 4000 },
    );
  }

  async decideApproval(approvalId, body) {
    return this.request(
      'POST',
      `/approvals/${encodeURIComponent(approvalId)}`,
      body,
      { timeoutMs: 4000 },
    );
  }

  async createTask(body) {
    return this.request('POST', '/tasks', body, { timeoutMs: 5000 });
  }
}
