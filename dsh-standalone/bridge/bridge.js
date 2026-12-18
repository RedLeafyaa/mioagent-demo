#!/usr/bin/env node
'use strict';

/*
 * dsh-standalone bridge
 * ---------------------
 * Loopback-only orchestration bridge for the dockerdemo project.
 *
 * Responsibilities:
 *   - one task -> one cloned Chrome container -> one loopback CDP endpoint
 *     (Docker mode); preview mode only registers truthful preview leases;
 *   - three-level health probe every 3s (container, CDP /json/version, page
 *     session); degradation and at most two automatic recoveries from the
 *     last checkpoint;
 *   - agent -> human -> agent control state machine with idle-TTL pause;
 *   - Sentinel risk policy (L0 allow, L1 approval, L2 deny) with one-shot
 *     approvals and idempotent/replay-safe decisions;
 *   - optional event push to mirror-gateway plus an always-available SSE feed.
 *
 * It never reads DSH configuration and never claims a browser exists when
 * Docker is unavailable. Runtime dependencies: Node.js built-ins only.
 */

const http = require('node:http');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

const { DockerPool, httpGetJson, sleep } = require('./pool-client');
const { Sentinel, SentinelError, loadPolicy } = require('./sentinel-hook');

const VERSION = '1.0.0';
const TERMINAL_STATUSES = new Set(['closed', 'failed', 'expired']);
const KNOWN_CASES = new Set(['macau-avengers5', 'hk-kids-dining', 'ny-marriott-xmas']);
const QUALITIES = new Set(['low', 'normal', 'high', 'custom']);
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RELAY_EVENT_TYPES = new Set(['agent.phase', 'chat.message', 'task.step', 'activity.log']);
const AGENT_PHASES = new Set(['idle', 'planning', 'browsing', 'awaiting_approval', 'human_control', 'done', 'error']);
const CHAT_ROLES = new Set(['agent', 'user', 'system']);
const STEP_STATUSES = new Set(['pending', 'active', 'done', 'failed', 'skipped']);
const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);
const KEY_VIRTUAL_CODES = {
  Enter: 13,
  Tab: 9,
  Escape: 27,
  Backspace: 8,
  Delete: 46,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  ' ': 32,
  Space: 32
};

let config = null;
let pool = null;
let sentinel = null;
let eventHub = null;
let resolvedMode = 'preview';
let tasks = new Map();
let routes = [];
let shuttingDown = false;
let server = null;
let sweepTimer = null;
let dockerTimer = null;
let policyInfo = { source: null, loadError: null };
const startedAt = Date.now();

/* -------------------------------------------------------------------------- */
/* Errors and small utilities                                                 */
/* -------------------------------------------------------------------------- */

class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

function iso(ms) {
  return new Date(ms === undefined ? Date.now() : ms).toISOString();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function envInt(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    console.warn(`[bridge] ${name}=${raw} 不合法，使用默认值 ${fallback}`);
    return fallback;
  }
  return Math.floor(value);
}

function envStr(name, fallback) {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? fallback : raw;
}

function resolveGatewayUrl() {
  if (process.env.GATEWAY_URL === undefined) return 'http://127.0.0.1:8790';
  const raw = process.env.GATEWAY_URL.trim();
  if (!raw || ['off', 'none', 'disabled', '0', 'false'].includes(raw.toLowerCase())) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad protocol');
    return parsed.toString().replace(/\/+$/, '');
  } catch (err) {
    console.warn(`[bridge] GATEWAY_URL=${raw} 不合法，已关闭事件推送`);
    return null;
  }
}

function parseCli(argv) {
  const result = { mode: null, port: null, host: null, help: false, version: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg === '--version') result.version = true;
    else if (arg === '--mode') result.mode = argv[++i];
    else if (arg.startsWith('--mode=')) result.mode = arg.slice('--mode='.length);
    else if (arg === '--port') result.port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) result.port = Number(arg.slice('--port='.length));
    else if (arg === '--host') result.host = argv[++i];
    else if (arg.startsWith('--host=')) result.host = arg.slice('--host='.length);
    else {
      console.error(`[bridge] 未知参数：${arg}`);
      process.exit(2);
    }
  }
  return result;
}

function printUsage() {
  console.log(`dsh-bridge ${VERSION} — dsh-standalone task lease / CDP / Sentinel bridge

用法:
  node bridge/bridge.js [--mode auto|preview|docker] [--host 127.0.0.1] [--port 18791]

模式:
  auto     检测 Docker；不可用时以 preview 启动（默认）
  preview  只登记任务租约与审批/控制状态，不启动任何浏览器
  docker   需要 Docker 可用；每个任务启动一个克隆 Chrome 容器

常用环境变量:
  BRIDGE_HOST=127.0.0.1 BRIDGE_PORT=18791 BRIDGE_MODE=auto
  CHROME_IMAGE=dockerdemo/chrome-node:latest DOCKER_NETWORK=
  CDP_PORT_MIN=19222 CDP_PORT_MAX=19299
  PROBE_INTERVAL_MS=3000 MAX_AUTO_RECOVERIES=2 TASK_IDLE_TTL_SEC=600
  GATEWAY_URL=http://127.0.0.1:8790 (设为 off 可关闭事件推送)
  MIRROR_BRIDGE_TOKEN= (可选，推送到网关时作为 Bearer token)
  SENTINEL_POLICY_FILE=../config/sentinel-policy.yml

接口文档: dsh-standalone/README.md
`);
}

/* -------------------------------------------------------------------------- */
/* URL / input validation                                                     */
/* -------------------------------------------------------------------------- */

function isPrivateIPv4(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIPv6(host) {
  const ip = String(host).toLowerCase();
  if (ip === '::1' || ip === '::') return true;
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice('::ffff:'.length);
    if (net.isIP(tail) === 4) return isPrivateIPv4(tail);
    const parts = tail.split(':');
    if (parts.length === 2) {
      const hi = parseInt(parts[0], 16);
      const lo = parseInt(parts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isPrivateIPv4([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.'));
      }
    }
    return true;
  }
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(ip)) return true;
  if (ip.startsWith('ff')) return true;
  return false;
}

function validatePublicHttpUrl(raw) {
  if (typeof raw !== 'string') throw new HttpError(400, 'INVALID_URL', 'url 必须是字符串');
  const text = raw.trim();
  if (!text || text.length > 2048) throw new HttpError(400, 'INVALID_URL', 'url 为空或过长');
  let parsed;
  try {
    parsed = new URL(text);
  } catch (err) {
    throw new HttpError(400, 'INVALID_URL', 'url 不是合法 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'INVALID_URL', '只允许 http: / https: URL');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'INVALID_URL', 'url 不允许包含用户名/密码');
  }
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) throw new HttpError(400, 'INVALID_URL', 'url 缺少主机名');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === 'instance-data'
  ) {
    throw new HttpError(400, 'INVALID_URL', 'url 指向本地/内部主机，已拦截');
  }
  const version = net.isIP(host);
  if (version === 4 && isPrivateIPv4(host)) {
    throw new HttpError(400, 'INVALID_URL', 'url 指向私网/回环/链路本地/云元数据地址，已拦截');
  }
  if (version === 6 && isPrivateIPv6(host)) {
    throw new HttpError(400, 'INVALID_URL', 'url 指向私网/回环/链路本地/云元数据地址，已拦截');
  }
  return parsed.toString();
}

function validateLoopbackHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, 'INVALID_URL', 'cdpEndpoint 不合法');
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch (err) {
    throw new HttpError(400, 'INVALID_URL', 'cdpEndpoint 不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'INVALID_URL', 'cdpEndpoint 只允许 http/https');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new HttpError(400, 'INVALID_URL', 'cdpEndpoint 必须指向回环地址');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function assertId(value, name) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new HttpError(400, 'INVALID_ID', `${name || 'id'} 格式不合法`);
  }
  return value;
}

function normalizePrompt(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new HttpError(400, 'INVALID_PROMPT', 'prompt 必须是字符串');
  const text = value.trim();
  if (text.length > 2000) throw new HttpError(400, 'PROMPT_TOO_LONG', 'prompt 最多 2000 字符');
  return text;
}

function normalizeCaseId(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !KNOWN_CASES.has(value)) {
    throw new HttpError(400, 'INVALID_CASE_ID', `caseId 必须是 ${Array.from(KNOWN_CASES).join('/')} 之一`);
  }
  return value;
}

function normalizeQuality(quality, customQuality) {
  const value = quality === undefined || quality === null || quality === '' ? 'normal' : String(quality);
  if (!QUALITIES.has(value)) {
    throw new HttpError(400, 'INVALID_QUALITY', 'quality 必须是 low/normal/high/custom');
  }
  let custom = null;
  if (value === 'custom') {
    if (!Number.isInteger(customQuality) || customQuality < 10 || customQuality > 100) {
      throw new HttpError(400, 'INVALID_CUSTOM_QUALITY', 'custom 质量需要 10-100 的整数 customQuality');
    }
    custom = customQuality;
  }
  return { quality: value, customQuality: custom };
}

function normalizeViewport(value, fallback) {
  const base = fallback || DEFAULT_VIEWPORT;
  if (value === undefined || value === null) return { width: base.width, height: base.height };
  if (!isPlainObject(value)) throw new HttpError(400, 'INVALID_VIEWPORT', 'viewport 必须是对象');
  const width = value.width === undefined ? base.width : value.width;
  const height = value.height === undefined ? base.height : value.height;
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    throw new HttpError(400, 'INVALID_VIEWPORT', 'viewport.width/height 必须是整数');
  }
  if (width < 640 || width > 1920 || height < 480 || height > 1200) {
    throw new HttpError(400, 'INVALID_VIEWPORT', 'viewport 宽 640-1920、高 480-1200');
  }
  return { width, height };
}

function normalizeIdleTtl(value) {
  if (value === undefined || value === null) return config.idleTtlSec;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 86400) {
    throw new HttpError(400, 'INVALID_IDLE_TTL', 'idleTtlSec 必须在 0-86400 之间（0 表示不自动回收）');
  }
  return Math.floor(number);
}

function normalizeOwner(value) {
  if (value !== 'agent' && value !== 'human') {
    throw new HttpError(400, 'INVALID_OWNER', 'owner 必须是 agent 或 human');
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                               */
/* -------------------------------------------------------------------------- */

function sendJson(res, status, body, extraHeaders) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  const headers = Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload)
  }, extraHeaders || {});
  res.writeHead(status, headers);
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > config.requestBodyLimitBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new HttpError(413, 'BODY_TOO_LARGE', '请求体过大'));
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        reject(new HttpError(400, 'INVALID_JSON', '请求体不是合法 JSON'));
        return;
      }
      if (!isPlainObject(parsed)) {
        reject(new HttpError(400, 'INVALID_BODY', '请求体必须是 JSON 对象'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (err) => reject(new HttpError(400, 'REQUEST_ERROR', err.message)));
  });
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && config.allowedOrigins.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, authorization');
  }
}

function handleError(res, err) {
  if (res.headersSent) {
    try { res.end(); } catch (e) { /* ignore */ }
    if (!(err instanceof HttpError) && !(err instanceof SentinelError)) {
      console.error('[bridge] error after headers:', err && err.stack ? err.stack : err);
    }
    return;
  }
  if (err instanceof HttpError) {
    sendJson(res, err.status, Object.assign({ ok: false, error: err.code, message: err.message }, err.extra || {}));
    return;
  }
  if (err instanceof SentinelError) {
    sendJson(res, err.status, Object.assign({ ok: false, error: err.code, message: err.message }, err.extra || {}));
    return;
  }
  console.error('[bridge] unhandled error:', err && err.stack ? err.stack : err);
  sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR', message: '内部错误' });
}

/* -------------------------------------------------------------------------- */
/* Event hub: SSE pull + optional best-effort push to mirror-gateway          */
/* -------------------------------------------------------------------------- */

class EventHub {
  constructor(options) {
    const opts = options || {};
    this.gatewayUrl = opts.gatewayUrl || null;
    this.gatewayEventPath = opts.gatewayEventPath || '/internal/bridge/events';
    this.gatewayToken = opts.gatewayToken || '';
    this.timeoutMs = opts.timeoutMs || 1500;
    this.mode = opts.mode || 'preview';
    this.sseClients = new Set();
    this.seq = 0;
    this.pushFailureLoggedAt = 0;
    this.heartbeat = setInterval(() => this._heartbeat(), 15000);
    if (this.heartbeat.unref) this.heartbeat.unref();
  }

  _writeSse(res, type, data) {
    try {
      res.write(`event: ${type}\ndata: ${JSON.stringify(data === undefined ? {} : data)}\n\n`);
    } catch (err) {
      this.sseClients.delete(res);
    }
  }

  addSse(req, res, hello) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write('retry: 3000\n\n');
    this._writeSse(res, 'hello', hello || { service: 'dsh-bridge', mode: this.mode, timestamp: iso() });
    this.sseClients.add(res);
    const remove = () => this.sseClients.delete(res);
    req.on('close', remove);
    res.on('close', remove);
    res.on('error', remove);
  }

  _heartbeat() {
    for (const res of this.sseClients) {
      try {
        res.write(': ping\n\n');
      } catch (err) {
        this.sseClients.delete(res);
      }
    }
  }

  broadcast(type, data) {
    this.seq += 1;
    const payload = data === undefined ? {} : data;
    const envelope = {
      type,
      data: payload,
      ts: iso(),
      source: 'dsh-bridge',
      seq: this.seq
    };
    for (const res of this.sseClients) this._writeSse(res, type, payload);
    this._push(envelope);
    return envelope;
  }

  _push(envelope) {
    if (!this.gatewayUrl) return;
    const url = `${this.gatewayUrl}${this.gatewayEventPath}`;
    const headers = { 'content-type': 'application/json; charset=utf-8' };
    if (this.gatewayToken) headers.authorization = `Bearer ${this.gatewayToken}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(envelope),
      signal: controller.signal
    })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      })
      .catch((err) => {
        const now = Date.now();
        if (now - this.pushFailureLoggedAt > 60000) {
          this.pushFailureLoggedAt = now;
          console.warn(`[bridge] gateway 事件推送失败（${url}）：${err && err.message ? err.message : err}`);
        }
      })
      .finally(() => clearTimeout(timer));
  }

  close() {
    clearInterval(this.heartbeat);
    for (const res of this.sseClients) {
      try { res.end(); } catch (err) { /* ignore */ }
    }
    this.sseClients.clear();
  }
}

/* -------------------------------------------------------------------------- */
/* Task helpers                                                               */
/* -------------------------------------------------------------------------- */

function countActive() {
  let count = 0;
  for (const task of tasks.values()) {
    if (!TERMINAL_STATUSES.has(task.status)) count += 1;
  }
  return count;
}

function touchTask(task, reason) {
  const nowMs = Date.now();
  task.lastActivityAtMs = nowMs;
  task.lastActivityAt = iso(nowMs);
  task.updatedAt = task.lastActivityAt;
  if (reason) task.lastActivityReason = reason;
}

function taskExpiresAt(task) {
  if (TERMINAL_STATUSES.has(task.status)) return null;
  if (task.external || task.autoReclaim === false) return null;
  if (task.control.owner === 'human') return null;
  if (!task.idleTtlSec || task.idleTtlSec <= 0) return null;
  return iso(task.lastActivityAtMs + task.idleTtlSec * 1000);
}

function controlView(task) {
  return {
    owner: task.control.owner,
    since: task.control.since,
    changedAt: task.control.changedAt,
    note: task.control.note,
    pausedIdleReclaim: task.control.owner === 'human',
    history: task.control.history.slice(-10)
  };
}

function taskView(task) {
  return {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    mode: task.mode,
    external: Boolean(task.external),
    managed: task.managed !== false,
    dockerAvailable: Boolean(pool && pool.dockerAvailable),
    prompt: task.prompt,
    caseId: task.caseId,
    quality: task.quality,
    customQuality: task.customQuality,
    viewport: task.viewport,
    viewportExplicit: Boolean(task.viewportExplicit),
    idleTtlSec: task.idleTtlSec,
    autoReclaim: task.autoReclaim !== false,
    initialUrl: task.initialUrl || null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    lastActivityAt: task.lastActivityAt,
    lastActivityReason: task.lastActivityReason || null,
    expiresAt: taskExpiresAt(task),
    control: controlView(task),
    health: task.health,
    checkpoint: task.checkpoint,
    recovery: {
      attempts: task.recovery.attempts,
      manualAttempts: task.recovery.manualAttempts,
      maxAttempts: task.recovery.maxAttempts,
      inFlight: Boolean(task.recoveryInFlight),
      lastAttemptAt: task.recovery.lastAttemptAt,
      lastError: task.recovery.lastError,
      history: task.recovery.history.slice(-20)
    },
    container: task.container ? {
      name: task.container.name,
      id: task.container.id,
      port: task.container.port
    } : null,
    cdpEndpoint: task.cdpEndpoint || null,
    externalSession: task.external ? {
      managed: false,
      containerName: task.externalContainerName || null,
      note: '外部会话由创建方（例如 mirror-gateway container-manager）管理；bridge 不探测、不销毁、不自动回收'
    } : null,
    sentinel: {
      lastCheck: task.sentinel.lastCheck,
      lastL2DeniedAt: task.sentinel.lastL2DeniedAt,
      lastL2ApprovalId: task.sentinel.lastL2ApprovalId,
      l2Blocked: Boolean(task.sentinel.l2Blocked),
      l2BlockedAt: task.sentinel.l2BlockedAt || null,
      l2BlockedClearedAt: task.sentinel.l2BlockedClearedAt || null
    },
    lastNavigationError: task.lastNavigationError || null,
    error: task.error || null,
    failedAt: task.failedAt || null,
    closedAt: task.closedAt || null,
    closedReason: task.closedReason || null,
    containerCleanupError: task.containerCleanupError || null,
    approvals: sentinel ? sentinel.list({ taskId: task.taskId }) : []
  };
}

function taskSummary(task) {
  return {
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    mode: task.mode,
    external: Boolean(task.external),
    managed: task.managed !== false,
    prompt: task.prompt,
    caseId: task.caseId,
    quality: task.quality,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    lastActivityAt: task.lastActivityAt,
    expiresAt: taskExpiresAt(task),
    controlOwner: task.control.owner,
    healthStatus: task.health.status,
    container: task.container ? task.container.name : null
  };
}

function leaseResponse(task, options) {
  const opts = options || {};
  return {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    mode: task.mode,
    external: Boolean(task.external),
    managed: task.managed !== false,
    reused: Boolean(opts.reused),
    dockerAvailable: Boolean(pool && pool.dockerAvailable),
    caseId: task.caseId,
    prompt: task.prompt,
    quality: task.quality,
    customQuality: task.customQuality,
    viewport: task.viewport,
    idleTtlSec: task.idleTtlSec,
    createdAt: task.createdAt,
    expiresAt: taskExpiresAt(task),
    message: opts.message || null
  };
}

function setTaskStatus(task, status) {
  const previousStatus = task.status;
  if (previousStatus === status) return false;
  task.status = status;
  task.updatedAt = iso();
  broadcast('task.updated', {
    taskId: task.taskId,
    sessionId: task.sessionId,
    status,
    previousStatus,
    mode: task.mode,
    external: Boolean(task.external),
    error: task.error || null,
    at: task.updatedAt
  });
  return true;
}

function broadcast(type, data) {
  if (eventHub) eventHub.broadcast(type, data);
}

function emitActivity(level, message, meta) {
  broadcast('activity.log', {
    level,
    message,
    ts: iso(),
    meta: meta || null
  });
}

function generateTaskId() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const id = `task_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    if (!tasks.has(id)) return id;
  }
  throw new Error('unable to generate a unique task id');
}

function startProbeTimer(task) {
  if (task.probeTimer) {
    clearInterval(task.probeTimer);
    task.probeTimer = null;
  }
  if (task.external || task.mode === 'preview' || shuttingDown) return;
  task.probeTimer = setInterval(() => {
    probeTask(task).catch((err) => console.error('[bridge] probe error:', err && err.message ? err.message : err));
  }, config.probeIntervalMs);
  if (task.probeTimer.unref) task.probeTimer.unref();
}

function stopProbeTimer(task) {
  if (task.probeTimer) {
    clearInterval(task.probeTimer);
    task.probeTimer = null;
  }
}

function createBaseTask(input, options) {
  const opts = options || {};
  const nowMs = Date.now();
  const taskId = opts.taskId;
  const mode = opts.mode;
  const external = Boolean(opts.external);
  const owner = opts.owner === 'human' ? 'human' : 'agent';
  const now = iso(nowMs);
  return {
    taskId,
    sessionId: taskId,
    mode,
    external,
    managed: !external,
    autoReclaim: !external,
    status: opts.status,
    prompt: opts.prompt === undefined ? null : opts.prompt,
    caseId: opts.caseId === undefined ? null : opts.caseId,
    quality: opts.quality || 'normal',
    customQuality: opts.customQuality === undefined ? null : opts.customQuality,
    viewport: opts.viewport || { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height },
    viewportExplicit: Boolean(opts.viewportExplicit),
    idleTtlSec: opts.idleTtlSec === undefined ? config.idleTtlSec : opts.idleTtlSec,
    initialUrl: opts.initialUrl || null,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    lastActivityAtMs: nowMs,
    lastActivityReason: 'created',
    control: {
      owner,
      since: now,
      changedAt: now,
      note: null,
      history: [{
        at: now,
        from: null,
        to: owner,
        note: external ? 'external session registered' : 'lease created'
      }]
    },
    health: {
      status: opts.healthStatus || (external ? 'external' : mode === 'preview' ? 'preview' : 'unknown'),
      consecutiveFailures: 0,
      lastProbeAt: null,
      checks: {},
      reason: opts.healthReason || null,
      degradedAt: null,
      recoveredAt: null
    },
    checkpoint: {
      url: opts.initialUrl || null,
      note: null,
      savedAt: now,
      source: opts.initialUrl ? 'initial' : 'none',
      restoreCount: 0,
      restoredAt: null,
      restoreError: null
    },
    recovery: {
      attempts: 0,
      manualAttempts: 0,
      maxAttempts: config.maxAutoRecoveries,
      inFlight: false,
      lastAttemptAt: null,
      lastError: null,
      history: []
    },
    container: null,
    containerName: null,
    cdpEndpoint: opts.cdpEndpoint || null,
    cdpPort: null,
    cdpClient: null,
    pageTarget: null,
    externalContainerName: opts.externalContainerName || null,
    sentinel: {
      lastCheck: null,
      lastL2DeniedAt: null,
      lastL2ApprovalId: null,
      l2Blocked: false,
      l2BlockedAt: null,
      l2BlockedClearedAt: null
    },
    error: null,
    failedAt: null,
    closedAt: null,
    closedReason: null,
    containerCleanupError: null,
    lastNavigationError: null,
    probeTimer: null,
    probeInFlight: false,
    recoveryTimer: null,
    recoveryInFlight: false,
    provisionPromise: null,
    recoveryPromise: null
  };
}

function createExternalLease(input, requestedId) {
  const body = input || {};
  const nowMs = Date.now();
  const modeRaw = body.mode === undefined || body.mode === null || body.mode === '' ? resolvedMode : String(body.mode);
  if (modeRaw !== 'docker' && modeRaw !== 'preview') {
    throw new HttpError(400, 'INVALID_MODE', 'mode 必须是 docker 或 preview');
  }
  const viewport = normalizeViewport(body.viewport);
  const quality = normalizeQuality(body.quality, body.customQuality);
  const cdpEndpoint = body.cdpEndpoint ? validateLoopbackHttpUrl(body.cdpEndpoint) : null;
  const initialUrl = body.initialUrl ? validatePublicHttpUrl(body.initialUrl) : null;
  const taskId = requestedId || generateTaskId();
  const task = createBaseTask(body, {
    taskId,
    mode: modeRaw,
    external: true,
    status: 'external',
    prompt: normalizePrompt(body.prompt),
    caseId: normalizeCaseId(body.caseId),
    quality: quality.quality,
    customQuality: quality.customQuality,
    viewport,
    viewportExplicit: body.viewport !== undefined && body.viewport !== null,
    idleTtlSec: normalizeIdleTtl(body.idleTtlSec),
    initialUrl,
    owner: body.owner,
    cdpEndpoint,
    externalContainerName: typeof body.containerName === 'string' ? body.containerName.slice(0, 128) : null,
    healthStatus: 'external',
    healthReason: 'external session: bridge does not probe or manage this container'
  });
  tasks.set(taskId, task);
  broadcast('task.created', {
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    mode: task.mode,
    external: true,
    managed: false,
    caseId: task.caseId,
    prompt: task.prompt,
    createdAt: task.createdAt
  });
  emitActivity('info', `登记外部会话租约 ${task.taskId}（bridge 不管理容器）`, {
    taskId: task.taskId,
    mode: task.mode
  });
  return { task, created: true, reused: false };
}

async function createLease(body, kind) {
  const input = body || {};
  const requestedIdRaw = input.sessionId || input.taskId || null;
  if (input.sessionId && input.taskId && input.sessionId !== input.taskId) {
    throw new HttpError(400, 'INVALID_ID', 'sessionId 与 taskId 必须一致');
  }
  const requestedId = requestedIdRaw === null || requestedIdRaw === undefined
    ? null
    : assertId(String(requestedIdRaw), 'sessionId');
  const existing = requestedId ? tasks.get(requestedId) : null;

  if (existing) {
    if (TERMINAL_STATUSES.has(existing.status)) {
      throw new HttpError(409, 'TASK_ID_CONFLICT', `任务/会话 ${requestedId} 已处于终态 ${existing.status}`);
    }
    if (input.prompt !== undefined) existing.prompt = normalizePrompt(input.prompt);
    if (input.caseId !== undefined) existing.caseId = normalizeCaseId(input.caseId);
    if (input.quality !== undefined || input.customQuality !== undefined) {
      const quality = normalizeQuality(input.quality, input.customQuality);
      existing.quality = quality.quality;
      existing.customQuality = quality.customQuality;
    }
    if (input.viewport !== undefined) {
      existing.viewport = normalizeViewport(input.viewport, existing.viewport);
      existing.viewportExplicit = true;
    }
    if (input.idleTtlSec !== undefined) existing.idleTtlSec = normalizeIdleTtl(input.idleTtlSec);
    if (input.initialUrl !== undefined) {
      const url = validatePublicHttpUrl(input.initialUrl);
      existing.initialUrl = url;
      if (!existing.checkpoint.url) existing.checkpoint.url = url;
    }
    if (input.owner !== undefined) {
      // Reuse may carry an initial owner only for external registration; do not
      // silently rewrite control on a live bridge-managed lease.
      if (existing.external) existing.control.owner = normalizeOwner(input.owner);
    }
    touchTask(existing, 'lease_reused');
    return { task: existing, created: false, reused: true };
  }

  const external = input.external === true || input.managed === false;
  if (external) return createExternalLease(input, requestedId);

  if (resolvedMode === 'preview') {
    const nowMs = Date.now();
    const quality = normalizeQuality(input.quality, input.customQuality);
    const viewport = normalizeViewport(input.viewport);
    const initialUrl = input.initialUrl ? validatePublicHttpUrl(input.initialUrl) : null;
    const taskId = requestedId || generateTaskId();
    const task = createBaseTask(input, {
      taskId,
      mode: 'preview',
      external: false,
      status: 'preview',
      prompt: normalizePrompt(input.prompt),
      caseId: normalizeCaseId(input.caseId),
      quality: quality.quality,
      customQuality: quality.customQuality,
      viewport,
      viewportExplicit: input.viewport !== undefined && input.viewport !== null,
      idleTtlSec: normalizeIdleTtl(input.idleTtlSec),
      initialUrl,
      healthStatus: 'preview',
      healthReason: 'preview mode: no browser container started; no live data is fetched'
    });
    tasks.set(taskId, task);
    broadcast('task.created', {
      taskId: task.taskId,
      sessionId: task.sessionId,
      status: task.status,
      mode: task.mode,
      external: false,
      caseId: task.caseId,
      prompt: task.prompt,
      createdAt: task.createdAt
    });
    emitActivity('info', `预览任务租约 ${task.taskId} 已登记；未启动隔离浏览器`, {
      taskId: task.taskId,
      mode: 'preview'
    });
    return { task, created: true, reused: false };
  }

  // Docker mode.
  if (!pool || !pool.dockerAvailable) {
    throw new HttpError(503, 'DOCKER_UNAVAILABLE', `Docker 不可用：${pool ? pool.reason : 'pool not ready'}`, {
      mode: resolvedMode,
      dockerAvailable: false
    });
  }
  const image = await pool.checkImage();
  if (!image.available) {
    throw new HttpError(503, 'CHROME_IMAGE_UNAVAILABLE',
      `Chrome 镜像 ${pool.image} 不可用：${image.reason || 'unknown'}。请先构建镜像（见 dsh-standalone/README.md 与 docker/chrome-node 相关脚本）。`,
      { image: pool.image, reason: image.reason || 'unknown' });
  }
  if (config.maxActiveTasks > 0 && countActive() >= config.maxActiveTasks) {
    throw new HttpError(429, 'TOO_MANY_TASKS', `活动任务已达上限 ${config.maxActiveTasks}`);
  }
  const nowMs = Date.now();
  const quality = normalizeQuality(input.quality, input.customQuality);
  const viewport = normalizeViewport(input.viewport);
  const initialUrl = input.initialUrl ? validatePublicHttpUrl(input.initialUrl) : null;
  const taskId = requestedId || generateTaskId();
  const task = createBaseTask(input, {
    taskId,
    mode: 'docker',
    external: false,
    status: 'starting',
    prompt: normalizePrompt(input.prompt),
    caseId: normalizeCaseId(input.caseId),
    quality: quality.quality,
    customQuality: quality.customQuality,
    viewport,
    viewportExplicit: input.viewport !== undefined && input.viewport !== null,
    idleTtlSec: normalizeIdleTtl(input.idleTtlSec),
    initialUrl,
    healthStatus: 'unknown',
    healthReason: 'container is starting'
  });
  tasks.set(taskId, task);
  broadcast('task.created', {
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    mode: task.mode,
    external: false,
    caseId: task.caseId,
    prompt: task.prompt,
    createdAt: task.createdAt
  });
  emitActivity('info', `任务 ${task.taskId} 开始启动隔离浏览器容器`, {
    taskId: task.taskId,
    image: pool.image,
    mode: 'docker'
  });
  task.provisionPromise = provisionTask(task).catch((err) => {
    console.error('[bridge] provisioning crashed:', err && err.stack ? err.stack : err);
    return failTask(task, err && err.message ? err.message : String(err), 'provision_crashed');
  });
  return { task, created: true, reused: false };
}

/* -------------------------------------------------------------------------- */
/* Provision / probe / recover / fail / close                                 */
/* -------------------------------------------------------------------------- */

async function provisionTask(task) {
  let container = null;
  let port = null;
  try {
    if (shuttingDown || TERMINAL_STATUSES.has(task.status)) throw new Error('task is not active');
    port = await pool.allocatePort();
    task.cdpPort = port;
    container = await pool.createContainer({ taskId: task.taskId, port });
    task.container = container;
    task.cdpEndpoint = container.cdpEndpoint;
    task.updatedAt = iso();
    if (shuttingDown || TERMINAL_STATUSES.has(task.status)) throw new Error('task was closed while provisioning');
    await pool.waitForCdp(container.cdpEndpoint, config.cdpReadyTimeoutMs);
    if (shuttingDown || TERMINAL_STATUSES.has(task.status)) throw new Error('task was closed while provisioning');
    const { client, page } = await pool.connectPage(container.cdpEndpoint, { timeoutMs: 5000 });
    task.cdpClient = client;
    task.pageTarget = page;
    if (task.viewportExplicit) {
      try {
        await client.applyViewport(task.viewport.width, task.viewport.height);
      } catch (err) {
        console.warn(`[bridge] viewport apply failed for ${task.taskId}: ${err.message}`);
      }
    }
    if (task.initialUrl) {
      try {
        const nav = await client.navigate(task.initialUrl, { timeoutMs: 20000 });
        task.checkpoint = {
          ...task.checkpoint,
          url: task.initialUrl,
          savedAt: iso(),
          source: 'initial'
        };
        if (nav.errorText) task.lastNavigationError = nav.errorText;
        else if (nav.loadTimedOut) task.lastNavigationError = 'initial navigation load event timed out';
      } catch (err) {
        task.lastNavigationError = err.message;
      }
    }
    if (shuttingDown || TERMINAL_STATUSES.has(task.status)) throw new Error('task was closed while provisioning');
    task.error = null;
    task.health = {
      status: 'ok',
      consecutiveFailures: 0,
      lastProbeAt: iso(),
      checks: {
        container: { ok: true, detail: 'running', checkedAt: iso() },
        cdp: { ok: true, detail: '/json/version reachable', checkedAt: iso() },
        page: { ok: true, detail: 'page target connected', checkedAt: iso() }
      },
      reason: null,
      degradedAt: null,
      recoveredAt: null
    };
    setTaskStatus(task, 'running');
    startProbeTimer(task);
    emitActivity('info', `任务 ${task.taskId} 隔离浏览器已就绪`, {
      taskId: task.taskId,
      container: container.name,
      cdpEndpoint: container.cdpEndpoint
    });
  } catch (err) {
    if (task.cdpClient) {
      task.cdpClient.close();
      task.cdpClient = null;
    }
    if (container) {
      const result = await pool.destroyContainer(container.name);
      if (result && result.error) {
        console.warn(`[bridge] failed to remove provisioning container ${container.name}: ${result.error}`);
      }
    }
    if (port) pool.releasePort(port);
    task.container = null;
    task.cdpEndpoint = null;
    task.cdpPort = null;
    task.pageTarget = null;
    if (shuttingDown || TERMINAL_STATUSES.has(task.status)) return;
    let detail = err && err.message ? err.message : String(err);
    if (container) {
      const logs = await pool.getContainerLogs(container.name, 30);
      if (logs) detail += ` | docker logs: ${logs}`;
    }
    await failTask(task, detail, 'provision_failed');
  }
}

async function probeTask(task) {
  if (!task || shuttingDown) return task ? task.health : null;
  if (task.external || task.mode === 'preview' || TERMINAL_STATUSES.has(task.status)) return task.health;
  if (task.probeInFlight) return task.health;
  if (task.status === 'starting' || task.status === 'recovering') return task.health;
  task.probeInFlight = true;
  try {
    const previousHealthStatus = task.health.status;
    const now = iso();
    const checks = {};
    let ok = true;
    let reason = null;

    const containerCheck = await pool.inspectContainer(task.container ? task.container.name : null);
    checks.container = {
      ok: containerCheck.ok,
      detail: containerCheck.ok
        ? `running${containerCheck.health ? ` (health=${containerCheck.health})` : ''}`
        : containerCheck.reason,
      checkedAt: now
    };
    if (!containerCheck.ok) {
      ok = false;
      reason = containerCheck.reason || 'container is not running';
      checks.cdp = { ok: false, detail: 'skipped: container not running', checkedAt: now };
      checks.page = { ok: false, detail: 'skipped: container not running', checkedAt: now };
    } else {
      try {
        const version = await httpGetJson(`${task.cdpEndpoint}/json/version`, 2500);
        checks.cdp = {
          ok: true,
          detail: `Browser=${version.Browser || 'unknown'} Protocol=${version['Protocol-Version'] || 'unknown'}`,
          checkedAt: now
        };
      } catch (err) {
        ok = false;
        reason = `CDP /json/version failed: ${err.message}`;
        checks.cdp = { ok: false, detail: err.message, checkedAt: now };
        checks.page = { ok: false, detail: 'skipped: CDP unavailable', checkedAt: now };
      }
      if (checks.cdp && checks.cdp.ok) {
        try {
          if (!task.cdpClient || !task.cdpClient.isOpen()) {
            if (task.cdpClient) task.cdpClient.close();
            const { client, page } = await pool.connectPage(task.cdpEndpoint, { timeoutMs: 4000 });
            task.cdpClient = client;
            task.pageTarget = page;
          }
          const value = await task.cdpClient.evaluate('1+1', 3000);
          if (value !== 2) throw new Error(`unexpected Runtime.evaluate result: ${String(value)}`);
          checks.page = {
            ok: true,
            detail: `Runtime.evaluate ok (page target ${task.pageTarget && task.pageTarget.id ? task.pageTarget.id : 'unknown'})`,
            checkedAt: now
          };
        } catch (err) {
          ok = false;
          reason = `page session probe failed: ${err.message}`;
          checks.page = { ok: false, detail: err.message, checkedAt: now };
          if (task.cdpClient) {
            task.cdpClient.close();
            task.cdpClient = null;
          }
        }
      }
    }

    task.health = {
      status: ok ? 'ok' : 'degraded',
      consecutiveFailures: ok ? 0 : (task.health.consecutiveFailures || 0) + 1,
      lastProbeAt: iso(),
      checks,
      reason: ok ? null : reason,
      degradedAt: ok ? null : (task.health.degradedAt || now),
      recoveredAt: ok && previousHealthStatus === 'degraded' ? now : task.health.recoveredAt
    };

    if (ok) {
      if (task.status === 'degraded') {
        task.error = null;
        setTaskStatus(task, 'running');
        broadcast('health.recovered', {
          taskId: task.taskId,
          sessionId: task.sessionId,
          health: task.health,
          at: iso()
        });
        emitActivity('info', `任务 ${task.taskId} 探针恢复正常`, { taskId: task.taskId });
      }
      return task.health;
    }

    if (task.status !== 'degraded') {
      setTaskStatus(task, 'degraded');
      broadcast('health.degraded', {
        taskId: task.taskId,
        sessionId: task.sessionId,
        health: task.health,
        at: iso()
      });
      emitActivity('warn', `任务 ${task.taskId} 探针失败：${reason}`, {
        taskId: task.taskId,
        consecutiveFailures: task.health.consecutiveFailures
      });
    } else {
      task.updatedAt = iso();
    }

    if (
      task.health.consecutiveFailures >= config.probeFailureThreshold &&
      !task.recoveryInFlight &&
      !task.recoveryTimer
    ) {
      if (task.recovery.attempts >= config.maxAutoRecoveries) {
        await failTask(
          task,
          `container/CDP failed after ${task.recovery.attempts} automatic recoveries: ${reason}`,
          'auto_recovery_exhausted'
        );
      } else {
        recoverTask(task, 'probe_failure').catch((err) => {
          console.error('[bridge] automatic recovery error:', err && err.message ? err.message : err);
        });
      }
    }
    return task.health;
  } finally {
    task.probeInFlight = false;
  }
}

async function recoverTask(task, reason, options) {
  const opts = options || {};
  const manual = opts.manual === true;
  if (!task || shuttingDown || TERMINAL_STATUSES.has(task.status)) return false;
  if (task.external || task.mode === 'preview') return false;
  if (task.recoveryInFlight) return false;
  if (!manual && task.recovery.attempts >= config.maxAutoRecoveries) {
    await failTask(
      task,
      `automatic recovery limit reached (${config.maxAutoRecoveries})`,
      'auto_recovery_exhausted'
    );
    return false;
  }

  task.recoveryInFlight = true;
  task.recovery.inFlight = true;
  if (task.recoveryTimer) {
    clearTimeout(task.recoveryTimer);
    task.recoveryTimer = null;
  }
  const attemptNo = manual ? task.recovery.manualAttempts + 1 : task.recovery.attempts + 1;
  if (manual) task.recovery.manualAttempts += 1;
  else task.recovery.attempts += 1;
  task.recovery.lastAttemptAt = iso();
  task.recovery.lastError = null;
  task.recovery.history.push({
    at: iso(),
    reason,
    attempt: attemptNo,
    manual
  });
  if (task.recovery.history.length > 20) task.recovery.history.shift();

  setTaskStatus(task, 'recovering');
  emitActivity('warn', `任务 ${task.taskId} 开始${manual ? '手动' : '自动'}恢复（第 ${attemptNo} 次，原因：${reason}）`, {
    taskId: task.taskId,
    attempt: attemptNo,
    manual
  });

  const oldContainer = task.container;
  const oldPort = task.cdpPort;
  if (task.cdpClient) {
    task.cdpClient.close();
    task.cdpClient = null;
  }
  task.container = null;
  task.cdpEndpoint = null;
  task.cdpPort = null;
  task.pageTarget = null;
  if (oldContainer && task.managed !== false) {
    const result = await pool.destroyContainer(oldContainer.name);
    if (result && result.error) {
      console.warn(`[bridge] failed to destroy old container ${oldContainer.name}: ${result.error}`);
    }
  }
  if (oldPort) pool.releasePort(oldPort);

  let container = null;
  let port = null;
  const recoveryPromise = (async () => {
    try {
      if (shuttingDown || TERMINAL_STATUSES.has(task.status)) return;
      port = await pool.allocatePort();
      task.cdpPort = port;
      container = await pool.createContainer({ taskId: task.taskId, port });
      task.container = container;
      task.cdpEndpoint = container.cdpEndpoint;
      if (shuttingDown || TERMINAL_STATUSES.has(task.status)) throw new Error('task was closed while recovering');
      await pool.waitForCdp(container.cdpEndpoint, config.cdpReadyTimeoutMs);
      if (shuttingDown || TERMINAL_STATUSES.has(task.status)) throw new Error('task was closed while recovering');
      const { client, page } = await pool.connectPage(container.cdpEndpoint, { timeoutMs: 5000 });
      task.cdpClient = client;
      task.pageTarget = page;
      if (task.viewportExplicit) {
        try {
          await client.applyViewport(task.viewport.width, task.viewport.height);
        } catch (err) {
          console.warn(`[bridge] viewport apply failed during recovery for ${task.taskId}: ${err.message}`);
        }
      }
      const restoreUrl = task.checkpoint && task.checkpoint.url
        ? task.checkpoint.url
        : task.initialUrl;
      if (restoreUrl) {
        try {
          const nav = await client.navigate(restoreUrl, { timeoutMs: 20000 });
          task.checkpoint.restoreCount = (task.checkpoint.restoreCount || 0) + 1;
          task.checkpoint.restoredAt = iso();
          task.checkpoint.restoreError = nav.errorText || (nav.loadTimedOut ? 'load event timed out' : null);
          task.checkpoint.url = restoreUrl;
          task.checkpoint.source = 'recovery';
          task.checkpoint.savedAt = iso();
        } catch (err) {
          task.checkpoint.restoreError = err.message;
          task.checkpoint.restoredAt = iso();
          // The new page session itself is alive; a navigation error is
          // recorded rather than turning a usable browser into a failure.
        }
      }
      if (shuttingDown || TERMINAL_STATUSES.has(task.status)) throw new Error('task was closed while recovering');
      task.error = null;
      task.recovery.lastError = null;
      task.health = {
        status: 'ok',
        consecutiveFailures: 0,
        lastProbeAt: iso(),
        checks: {
          container: { ok: true, detail: 'running', checkedAt: iso() },
          cdp: { ok: true, detail: '/json/version reachable', checkedAt: iso() },
          page: { ok: true, detail: 'page target connected', checkedAt: iso() }
        },
        reason: null,
        degradedAt: null,
        recoveredAt: iso()
      };
      setTaskStatus(task, 'running');
      broadcast('health.recovered', {
        taskId: task.taskId,
        sessionId: task.sessionId,
        health: task.health,
        at: iso()
      });
      broadcast('task.recovered', {
        taskId: task.taskId,
        sessionId: task.sessionId,
        attempt: attemptNo,
        manual,
        reason,
        checkpoint: task.checkpoint,
        cdpEndpoint: task.cdpEndpoint,
        container: task.container ? {
          name: task.container.name,
          port: task.container.port
        } : null,
        at: iso()
      });
      emitActivity('info', `任务 ${task.taskId} 恢复成功（第 ${attemptNo} 次）`, {
        taskId: task.taskId,
        cdpEndpoint: task.cdpEndpoint
      });
    } catch (err) {
      if (task.cdpClient) {
        task.cdpClient.close();
        task.cdpClient = null;
      }
      if (container) {
        const result = await pool.destroyContainer(container.name);
        if (result && result.error) {
          console.warn(`[bridge] failed to clean recovery container ${container.name}: ${result.error}`);
        }
      }
      if (port) pool.releasePort(port);
      task.container = null;
      task.cdpEndpoint = null;
      task.cdpPort = null;
      task.pageTarget = null;
      if (shuttingDown || TERMINAL_STATUSES.has(task.status)) return;
      const detail = err && err.message ? err.message : String(err);
      task.recovery.lastError = detail;
      const exhausted = task.recovery.attempts >= config.maxAutoRecoveries;
      if (exhausted) {
        await failTask(task, `recovery attempt ${attemptNo} failed: ${detail}`, 'recovery_failed');
      } else {
        setTaskStatus(task, 'degraded');
        task.error = `recovery attempt ${attemptNo} failed: ${detail}`;
        emitActivity('warn', `任务 ${task.taskId} 恢复失败（第 ${attemptNo} 次）：${detail}`, {
          taskId: task.taskId
        });
        if (!shuttingDown && !TERMINAL_STATUSES.has(task.status)) {
          task.recoveryTimer = setTimeout(() => {
            task.recoveryTimer = null;
            recoverTask(task, 'recovery_retry').catch((e) => {
              console.error('[bridge] recovery retry error:', e && e.message ? e.message : e);
            });
          }, config.recoveryRetryMs);
          if (task.recoveryTimer.unref) task.recoveryTimer.unref();
        }
      }
    } finally {
      task.recoveryInFlight = false;
      task.recovery.inFlight = false;
    }
  })();
  task.recoveryPromise = recoveryPromise;
  await recoveryPromise;
  return true;
}

async function failTask(task, error, reason) {
  if (!task || TERMINAL_STATUSES.has(task.status)) return;
  stopProbeTimer(task);
  if (task.recoveryTimer) {
    clearTimeout(task.recoveryTimer);
    task.recoveryTimer = null;
  }
  const previousStatus = task.status;
  const container = task.container;
  const port = task.cdpPort;
  if (task.cdpClient) {
    task.cdpClient.close();
    task.cdpClient = null;
  }
  task.container = null;
  task.cdpEndpoint = null;
  task.cdpPort = null;
  task.pageTarget = null;
  if (container && task.managed !== false) {
    const result = await pool.destroyContainer(container.name);
    if (result && result.error) task.containerCleanupError = result.error;
  }
  if (port) pool.releasePort(port);
  task.error = String(error || 'task failed');
  task.failedAt = iso();
  task.status = 'failed';
  task.updatedAt = task.failedAt;
  task.health = {
    ...task.health,
    status: 'failed',
    reason: task.error,
    lastProbeAt: iso()
  };
  sentinel.cancelTask(task.taskId, 'TASK_FAILED');
  broadcast('task.failed', {
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: 'failed',
    previousStatus,
    error: task.error,
    reason: reason || 'failed',
    recoveries: task.recovery.attempts,
    at: iso()
  });
  broadcast('task.updated', {
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: 'failed',
    previousStatus,
    error: task.error,
    at: iso()
  });
  emitActivity('error', `任务 ${task.taskId} 失败：${task.error}`, {
    taskId: task.taskId,
    recoveries: task.recovery.attempts
  });
}

async function closeTask(task, reason, options) {
  const opts = options || {};
  if (!task) return { previousStatus: null, containerUntouched: false, alreadyClosed: false };
  if (task.status === 'closed') {
    return { previousStatus: 'closed', containerUntouched: task.managed === false, alreadyClosed: true };
  }
  const previousStatus = task.status;
  stopProbeTimer(task);
  if (task.recoveryTimer) {
    clearTimeout(task.recoveryTimer);
    task.recoveryTimer = null;
  }
  const container = task.container;
  const port = task.cdpPort;
  if (task.cdpClient) {
    task.cdpClient.close();
    task.cdpClient = null;
  }
  task.container = null;
  task.cdpEndpoint = null;
  task.cdpPort = null;
  task.pageTarget = null;
  const containerUntouched = task.managed === false;
  if (container && !containerUntouched) {
    const result = await pool.destroyContainer(container.name);
    if (result && result.error) {
      task.containerCleanupError = result.error;
      console.warn(`[bridge] container cleanup failed for ${container.name}: ${result.error}`);
    }
  }
  if (port) pool.releasePort(port);
  sentinel.cancelTask(task.taskId, 'TASK_CLOSED');
  task.status = opts.expired ? 'expired' : 'closed';
  task.closedAt = iso();
  task.closedReason = reason || 'closed';
  task.updatedAt = task.closedAt;
  task.health = {
    ...task.health,
    status: task.status,
    reason: task.closedReason
  };
  broadcast('task.closed', {
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    previousStatus,
    reason: task.closedReason,
    containerUntouched,
    at: task.closedAt
  });
  emitActivity('info', `任务 ${task.taskId} ${opts.expired ? '因空闲过期' : '已关闭'}（${task.closedReason}）`, {
    taskId: task.taskId
  });
  return { previousStatus, containerUntouched, alreadyClosed: false };
}

function sweepIdleTasks() {
  const now = Date.now();
  for (const task of tasks.values()) {
    if (TERMINAL_STATUSES.has(task.status)) continue;
    if (task.external || task.autoReclaim === false) continue;
    if (task.control.owner === 'human') continue;
    if (!task.idleTtlSec || task.idleTtlSec <= 0) continue;
    if (now - task.lastActivityAtMs > task.idleTtlSec * 1000) {
      closeTask(task, 'idle_ttl', { expired: true }).catch((err) => {
        console.error('[bridge] idle close error:', err && err.message ? err.message : err);
      });
    }
  }
}

function setControl(task, body) {
  const input = body || {};
  const owner = normalizeOwner(input.owner);
  let note = input.note;
  if (note !== undefined && note !== null) {
    note = String(note);
    if (note.length > 500) throw new HttpError(400, 'NOTE_TOO_LONG', 'note 最多 500 字符');
  } else {
    note = null;
  }
  const now = iso();
  const previousOwner = task.control.owner;
  let changed = false;
  if (previousOwner !== owner) {
    task.control.owner = owner;
    task.control.since = now;
    task.control.changedAt = now;
    task.control.note = note;
    task.control.history.push({ at: now, from: previousOwner, to: owner, note });
    if (task.control.history.length > 20) task.control.history.shift();
    changed = true;
    if (owner === 'agent') {
      task.lastActivityAtMs = Date.now();
      task.lastActivityAt = now;
    } else {
      // Human takeover acknowledges the L2 policy stop and lets the human
      // operate the browser. A later L2 check will block agent input again.
      if (task.sentinel.l2Blocked) {
        task.sentinel.l2Blocked = false;
        task.sentinel.l2BlockedClearedAt = now;
      }
    }
  } else if (note !== null && note !== task.control.note) {
    task.control.note = note;
    task.control.changedAt = now;
    task.control.history.push({ at: now, from: previousOwner, to: owner, note });
    if (task.control.history.length > 20) task.control.history.shift();
    changed = true;
  }
  task.updatedAt = now;
  if (changed) {
    broadcast('control.changed', {
      taskId: task.taskId,
      sessionId: task.sessionId,
      owner,
      previousOwner,
      note: task.control.note,
      pausedIdleReclaim: owner === 'human',
      at: now
    });
    emitActivity('info', `任务 ${task.taskId} 控制权：${previousOwner} -> ${owner}`, {
      taskId: task.taskId,
      owner,
      previousOwner,
      note: task.control.note
    });
  }
  return {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    owner,
    previousOwner,
    controlChangedAt: task.control.changedAt,
    note: task.control.note,
    pausedIdleReclaim: owner === 'human',
    control: controlView(task)
  };
}

/* -------------------------------------------------------------------------- */
/* CDP input forwarding                                                       */
/* -------------------------------------------------------------------------- */

async function ensureCdpClient(task) {
  if (task.cdpClient && task.cdpClient.isOpen()) return task.cdpClient;
  if (!task.cdpEndpoint) {
    throw new HttpError(503, 'CDP_UNAVAILABLE', '任务没有可用的 CDP endpoint');
  }
  if (task.cdpClient) {
    task.cdpClient.close();
    task.cdpClient = null;
  }
  try {
    const { client, page } = await pool.connectPage(task.cdpEndpoint, { timeoutMs: 5000 });
    task.cdpClient = client;
    task.pageTarget = page;
    return client;
  } catch (err) {
    throw new HttpError(502, 'CDP_UNAVAILABLE', `无法连接 CDP：${err.message}`);
  }
}

function resolvePoint(task, body) {
  const width = task.viewport.width;
  const height = task.viewport.height;
  let x = Number(body.x);
  let y = Number(body.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new HttpError(400, 'INVALID_INPUT', 'mouse 需要数字 x/y');
  }
  if (x >= 0 && x <= 1 && y >= 0 && y <= 1) {
    x *= width;
    y *= height;
  }
  x = Math.min(Math.max(x, 0), width);
  y = Math.min(Math.max(y, 0), height);
  return { x, y };
}

function mapButton(value) {
  if (value === 1) return 'left';
  if (value === 2) return 'middle';
  if (value === 3) return 'right';
  if (value === 'left' || value === 'middle' || value === 'right') return value;
  return 'left';
}

function buttonMask(button) {
  if (button === 'left') return 1;
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 0;
}

function defaultKeyText(key) {
  if (key === 'Enter') return '\r';
  if (key === ' ' || key === 'Space') return ' ';
  return undefined;
}

async function forwardInput(task, body) {
  const input = body || {};
  const type = input.type;
  if (typeof type !== 'string' || !type) {
    throw new HttpError(400, 'INVALID_INPUT', '缺少 input.type');
  }
  const client = await ensureCdpClient(task);

  if (type === 'navigate') {
    const url = validatePublicHttpUrl(input.url);
    let nav;
    try {
      nav = await client.navigate(url, { timeoutMs: 20000 });
    } catch (err) {
      throw new HttpError(502, 'NAVIGATION_FAILED', `导航失败：${err.message}`);
    }
    if (!nav.errorText) {
      task.checkpoint = {
        ...task.checkpoint,
        url,
        savedAt: iso(),
        source: 'navigate',
        restoreError: null
      };
    }
    return {
      type,
      url,
      navigated: !nav.errorText,
      errorText: nav.errorText || null,
      loaded: Boolean(nav.loaded),
      loadTimedOut: Boolean(nav.loadTimedOut)
    };
  }

  if (type === 'mouse') {
    const event = input.event;
    if (!['move', 'down', 'up', 'click', 'wheel'].includes(event)) {
      throw new HttpError(400, 'INVALID_INPUT', 'mouse.event 必须是 move/down/up/click/wheel');
    }
    const point = resolvePoint(task, input);
    if (event === 'wheel') {
      const deltaX = Number(input.deltaX === undefined ? 0 : input.deltaX);
      const deltaY = Number(input.deltaY === undefined ? 0 : input.deltaY);
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
        throw new HttpError(400, 'INVALID_INPUT', 'wheel 需要数字 deltaX/deltaY');
      }
      await client.dispatchMouse({
        type: 'mouseWheel',
        x: point.x,
        y: point.y,
        deltaX,
        deltaY
      });
      return { type, event, x: point.x, y: point.y };
    }
    const button = mapButton(input.button);
    const mask = buttonMask(button);
    if (event === 'move') {
      await client.dispatchMouse({
        type: 'mouseMoved',
        x: point.x,
        y: point.y,
        button: 'none',
        buttons: 0
      });
    } else if (event === 'down') {
      await client.dispatchMouse({
        type: 'mousePressed',
        x: point.x,
        y: point.y,
        button,
        buttons: mask,
        clickCount: 1
      });
    } else if (event === 'up') {
      await client.dispatchMouse({
        type: 'mouseReleased',
        x: point.x,
        y: point.y,
        button,
        buttons: 0,
        clickCount: 1
      });
    } else {
      await client.dispatchMouse({
        type: 'mousePressed',
        x: point.x,
        y: point.y,
        button,
        buttons: mask,
        clickCount: 1
      });
      await client.dispatchMouse({
        type: 'mouseReleased',
        x: point.x,
        y: point.y,
        button,
        buttons: 0,
        clickCount: 1
      });
    }
    return { type, event, x: point.x, y: point.y, button };
  }

  if (type === 'key') {
    const event = input.event;
    if (!['down', 'up', 'press'].includes(event)) {
      throw new HttpError(400, 'INVALID_INPUT', 'key.event 必须是 down/up/press');
    }
    if (typeof input.key !== 'string' || !input.key) {
      throw new HttpError(400, 'INVALID_INPUT', 'key 需要非空 key');
    }
    const key = input.key;
    const code = typeof input.code === 'string' && input.code ? input.code : key;
    const modifiers = input.modifiers === undefined ? 0 : Number(input.modifiers);
    if (!Number.isInteger(modifiers) || modifiers < 0 || modifiers > 15) {
      throw new HttpError(400, 'INVALID_INPUT', 'modifiers 必须是 0-15 的整数');
    }
    const text = typeof input.text === 'string' ? input.text : defaultKeyText(key);
    const virtualKeyCode = KEY_VIRTUAL_CODES[key] || 0;
    const down = {
      type: text ? 'keyDown' : 'rawKeyDown',
      key,
      code,
      modifiers
    };
    if (virtualKeyCode) {
      down.windowsVirtualKeyCode = virtualKeyCode;
      down.nativeVirtualKeyCode = virtualKeyCode;
    }
    if (text) {
      down.text = text;
      down.unmodifiedText = text;
    }
    const up = {
      type: 'keyUp',
      key,
      code,
      modifiers
    };
    if (virtualKeyCode) {
      up.windowsVirtualKeyCode = virtualKeyCode;
      up.nativeVirtualKeyCode = virtualKeyCode;
    }
    if (event === 'down') await client.dispatchKey(down);
    else if (event === 'up') await client.dispatchKey(up);
    else {
      await client.dispatchKey(down);
      await client.dispatchKey(up);
    }
    return { type, event, key, code, modifiers };
  }

  if (type === 'text') {
    if (typeof input.text !== 'string') {
      throw new HttpError(400, 'INVALID_INPUT', 'text 必须是字符串');
    }
    if (input.text.length > 512) {
      throw new HttpError(400, 'TEXT_TOO_LONG', 'text 最多 512 字符');
    }
    if (!input.text) throw new HttpError(400, 'INVALID_INPUT', 'text 不能为空');
    await client.insertText(input.text);
    return { type, length: input.text.length };
  }

  throw new HttpError(400, 'UNSUPPORTED_INPUT', `不支持的 input.type：${type}`);
}

/* -------------------------------------------------------------------------- */
/* Route handlers                                                             */
/* -------------------------------------------------------------------------- */

async function handleRoot(req, res) {
  sendJson(res, 200, {
    ok: true,
    service: 'dsh-bridge',
    version: VERSION,
    mode: resolvedMode,
    dockerAvailable: Boolean(pool && pool.dockerAvailable),
    healthz: '/healthz',
    info: '/api/info',
    docs: 'dsh-standalone/README.md'
  });
}

function handleHealthz(req, res) {
  sendJson(res, 200, {
    ok: true,
    service: 'dsh-bridge',
    mode: resolvedMode,
    dockerAvailable: Boolean(pool && pool.dockerAvailable),
    activeTasks: countActive(),
    timestamp: iso()
  });
}

function handleHealth(req, res) {
  const counts = {
    total: tasks.size,
    active: 0,
    preview: 0,
    starting: 0,
    running: 0,
    degraded: 0,
    recovering: 0,
    external: 0,
    failed: 0,
    closed: 0,
    expired: 0
  };
  let managedContainers = 0;
  let externalLeases = 0;
  for (const task of tasks.values()) {
    if (counts[task.status] !== undefined) counts[task.status] += 1;
    if (task.external) externalLeases += 1;
    if (task.container && task.managed !== false) managedContainers += 1;
  }
  counts.active = countActive();
  counts.externalLeases = externalLeases;
  sendJson(res, 200, {
    ok: true,
    service: 'dsh-bridge',
    version: VERSION,
    mode: resolvedMode,
    configuredMode: config.mode,
    dockerAvailable: Boolean(pool && pool.dockerAvailable),
    docker: {
      available: Boolean(pool && pool.dockerAvailable),
      version: pool ? pool.dockerVersion : null,
      reason: pool ? pool.reason : 'pool not ready',
      image: pool ? pool.image : null,
      imageAvailable: pool ? pool.imageAvailable : null,
      imageId: pool ? pool.imageId : null,
      imageReason: pool ? pool.imageReason : null,
      network: pool && pool.network ? pool.network : null,
      cdpPortRange: pool ? { min: pool.portMin, max: pool.portMax } : null,
      managedContainers,
      seedProfile: pool ? pool.getSeedProfileInfo() : null
    },
    activeTasks: counts.active,
    tasks: counts,
    sentinel: {
      policyId: sentinel ? sentinel.policy.policyId : null,
      policySource: policyInfo.source,
      policyLoadError: policyInfo.loadError,
      pendingApprovals: sentinel ? sentinel.pendingCount() : 0,
      totalApprovals: sentinel ? sentinel.approvals.size : 0,
      taskGrants: sentinel ? sentinel.taskGrantCount() : 0
    },
    gatewayPush: {
      enabled: Boolean(eventHub && eventHub.gatewayUrl),
      url: eventHub ? eventHub.gatewayUrl : null,
      eventPath: eventHub ? eventHub.gatewayEventPath : null,
      tokenConfigured: Boolean(eventHub && eventHub.gatewayToken)
    },
    config: {
      probeIntervalMs: config.probeIntervalMs,
      probeFailureThreshold: config.probeFailureThreshold,
      maxAutoRecoveries: config.maxAutoRecoveries,
      idleTtlSec: config.idleTtlSec,
      sweepIntervalMs: config.sweepIntervalMs,
      maxActiveTasks: config.maxActiveTasks,
      cdpReadyTimeoutMs: config.cdpReadyTimeoutMs
    },
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: iso()
  });
}

function handleInfo(req, res) {
  sendJson(res, 200, {
    ok: true,
    service: 'dsh-bridge',
    version: VERSION,
    mode: resolvedMode,
    dockerAvailable: Boolean(pool && pool.dockerAvailable),
    docs: 'dsh-standalone/README.md',
    note: '所有路径同时支持 /api 前缀（例如 /api/healthz、/api/tasks）；除 SSE 外响应均为 JSON。',
    endpoints: routes.map((route) => ({
      method: route.method,
      path: route.path,
      description: route.description
    }))
  });
}

function handleSse(req, res) {
  eventHub.addSse(req, res, {
    service: 'dsh-bridge',
    version: VERSION,
    mode: resolvedMode,
    activeTasks: countActive(),
    timestamp: iso()
  });
}

async function handleTasksList(req, res, ctx) {
  const activeOnly = ['1', 'true', 'yes'].includes((ctx.query.get('active') || '').toLowerCase());
  const statusFilter = ctx.query.get('status');
  const modeFilter = ctx.query.get('mode');
  const externalFilter = ctx.query.get('external');
  const list = [];
  for (const task of tasks.values()) {
    if (activeOnly && TERMINAL_STATUSES.has(task.status)) continue;
    if (statusFilter && task.status !== statusFilter) continue;
    if (modeFilter && task.mode !== modeFilter) continue;
    if (externalFilter === '1' || externalFilter === 'true') {
      if (!task.external) continue;
    }
    if (externalFilter === '0' || externalFilter === 'false') {
      if (task.external) continue;
    }
    list.push(taskSummary(task));
  }
  list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  sendJson(res, 200, {
    ok: true,
    tasks: list,
    count: list.length,
    activeTasks: countActive(),
    timestamp: iso()
  });
}

async function handleCreateTask(req, res, ctx) {
  const result = await createLease(ctx.body, 'task');
  const task = result.task;
  let message = null;
  if (result.reused) message = '已复用同名活动租约。';
  else if (task.status === 'preview') message = '当前为预览模式：任务租约已登记，但未启动隔离浏览器，也未抓取任何实时数据。';
  else if (task.status === 'external') message = '已登记外部会话租约；bridge 不管理其容器。';
  else if (task.status === 'starting') message = '容器正在异步启动；请轮询 GET /api/tasks/:id 直到 running/degraded/failed。';
  sendJson(res, 202, leaseResponse(task, { reused: result.reused, message }));
}

async function handleCreateSession(req, res, ctx) {
  const body = ctx.body || {};
  const external = body.external === true || body.managed === false;
  if (!external && resolvedMode !== 'docker') {
    const error = pool && pool.dockerAvailable ? 'PREVIEW_MODE' : 'DOCKER_UNAVAILABLE';
    const reason = pool && pool.dockerAvailable
      ? 'bridge was started with BRIDGE_MODE=preview'
      : (pool ? pool.reason : 'Docker unavailable');
    throw new HttpError(503, error, `无法创建隔离浏览器会话：${reason}`, {
      mode: resolvedMode,
      dockerAvailable: Boolean(pool && pool.dockerAvailable),
      reason
    });
  }
  const result = await createLease(body, 'session');
  const task = result.task;
  let message = null;
  if (result.reused) message = '已复用同名活动租约。';
  else if (task.status === 'external') message = '已登记外部会话租约；bridge 不管理其容器。';
  else if (task.status === 'starting') message = '容器正在异步启动；请轮询 GET /api/sessions/:id 直到 running/degraded/failed。';
  else if (task.status === 'preview') message = '预览模式：仅登记租约，未启动浏览器。';
  sendJson(res, result.created ? 201 : 202, leaseResponse(task, { reused: result.reused, message }));
}

async function handleRegisterSession(req, res, ctx) {
  const body = ctx.body || {};
  if (!body.sessionId) throw new HttpError(400, 'MISSING_SESSION_ID', 'register 需要 sessionId');
  assertId(body.sessionId, 'sessionId');
  const result = await createLease({ ...body, external: true }, 'session');
  const task = result.task;
  const message = task.external
    ? '已登记外部会话租约；bridge 不管理其容器。'
    : '该会话已由 bridge 管理，未改变其容器归属。';
  sendJson(res, result.created ? 201 : 200, leaseResponse(task, { reused: result.reused, message }));
}

function getTaskById(id) {
  const task = tasks.get(id);
  if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', `任务/会话 ${id} 不存在`);
  return task;
}

async function handleTaskGet(req, res, ctx) {
  sendJson(res, 200, taskView(getTaskById(ctx.params[0])));
}

async function handleTaskDelete(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  const result = await closeTask(task, 'deleted');
  sendJson(res, 200, {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    previousStatus: result.previousStatus,
    closedAt: task.closedAt,
    containerUntouched: Boolean(result.containerUntouched),
    alreadyClosed: Boolean(result.alreadyClosed)
  });
}

async function handleTaskApprovals(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  sentinel.expireDue();
  const approvals = sentinel.list({ taskId: task.taskId });
  sendJson(res, 200, {
    ok: true,
    taskId: task.taskId,
    approvals,
    count: approvals.length
  });
}

async function handleControl(req, res, ctx) {
  const body = ctx.body || {};
  let taskId = ctx.params && ctx.params[0] ? ctx.params[0] : null;
  if (!taskId) {
    if (body.sessionId && body.taskId && body.sessionId !== body.taskId) {
      throw new HttpError(400, 'INVALID_ID', 'sessionId 与 taskId 必须一致');
    }
    taskId = body.sessionId || body.taskId || null;
  }
  if (!taskId) throw new HttpError(400, 'MISSING_SESSION_ID', '需要 sessionId 或 taskId');
  assertId(String(taskId), 'sessionId');
  let task = tasks.get(taskId);
  if (!task) {
    if (body.registerIfMissing === true) {
      const result = await createLease({
        sessionId: taskId,
        external: true,
        mode: body.mode,
        cdpEndpoint: body.cdpEndpoint,
        containerName: body.containerName,
        initialUrl: body.initialUrl,
        viewport: body.viewport,
        quality: body.quality,
        owner: body.owner,
        note: body.note
      }, 'session');
      task = result.task;
    } else {
      throw new HttpError(
        404,
        'TASK_NOT_FOUND',
        `任务/会话 ${taskId} 不存在；外部会话请先 POST /api/sessions/register 或传 registerIfMissing:true`
      );
    }
  }
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${taskId} 已处于终态 ${task.status}`);
  }
  const result = setControl(task, body);
  touchTask(task, 'control');
  sendJson(res, 200, result);
}

async function handleInput(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${task.taskId} 已处于终态 ${task.status}`);
  }
  if (task.mode === 'preview' && !task.external) {
    throw new HttpError(409, 'PREVIEW_MODE', '预览模式未启动浏览器，未转发任何输入；不会伪造浏览器结果。');
  }
  if (task.external && !task.cdpEndpoint) {
    throw new HttpError(409, 'EXTERNAL_SESSION_NOT_MANAGED', '外部会话未登记 cdpEndpoint，bridge 不转发其输入；请由会话创建方处理。');
  }
  if (task.control.owner === 'agent' && task.sentinel.l2Blocked) {
    throw new HttpError(403, 'L2_POLICY_DENY',
      '任务出现 L2 高风险动作，agent 输入已被阻断；请人工接管浏览器后再操作。',
      {
        taskId: task.taskId,
        requiresHumanTakeover: true,
        approvalId: task.sentinel.lastL2ApprovalId || null
      });
  }
  if (!['running', 'degraded', 'external'].includes(task.status)) {
    throw new HttpError(409, 'TASK_NOT_READY', `任务 ${task.taskId} 当前状态为 ${task.status}，浏览器尚不可用`);
  }
  let result;
  try {
    result = await forwardInput(task, ctx.body || {});
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, 'CDP_ERROR', `CDP 转发失败：${err.message}`);
  }
  touchTask(task, 'input');
  sendJson(res, 200, {
    ok: true,
    forwarded: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    owner: task.control.owner,
    ...result
  });
}

async function handleNavigate(req, res, ctx) {
  await handleInput(req, res, {
    ...ctx,
    body: { ...(ctx.body || {}), type: 'navigate' }
  });
}

async function handleViewport(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${task.taskId} 已处于终态 ${task.status}`);
  }
  const body = ctx.body || {};
  if (body.width === undefined && body.height === undefined) {
    throw new HttpError(400, 'INVALID_VIEWPORT', '需要 width/height');
  }
  const viewport = normalizeViewport(body, task.viewport);
  task.viewport = viewport;
  task.viewportExplicit = true;
  touchTask(task, 'viewport');
  let applied = false;
  if (task.cdpEndpoint && ['running', 'degraded', 'external'].includes(task.status)) {
    try {
      const client = await ensureCdpClient(task);
      await client.applyViewport(viewport.width, viewport.height);
      applied = true;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, 'CDP_ERROR', `设置视口失败：${err.message}`);
    }
  }
  sendJson(res, 200, {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    viewport,
    applied
  });
}

async function handleHeartbeat(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${task.taskId} 已处于终态 ${task.status}`);
  }
  touchTask(task, 'heartbeat');
  sendJson(res, 200, {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    lastActivityAt: task.lastActivityAt,
    expiresAt: taskExpiresAt(task)
  });
}

async function handleCheckpoint(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${task.taskId} 已处于终态 ${task.status}`);
  }
  const body = ctx.body || {};
  if (body.url !== undefined) {
    task.checkpoint.url = validatePublicHttpUrl(body.url);
    task.checkpoint.source = 'api';
    task.checkpoint.restoreError = null;
  }
  if (body.note !== undefined) {
    if (typeof body.note !== 'string') throw new HttpError(400, 'INVALID_NOTE', 'note 必须是字符串');
    if (body.note.length > 500) throw new HttpError(400, 'NOTE_TOO_LONG', 'note 最多 500 字符');
    task.checkpoint.note = body.note;
  }
  task.checkpoint.savedAt = iso();
  touchTask(task, 'checkpoint');
  sendJson(res, 200, {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    checkpoint: task.checkpoint
  });
}

async function handleRecover(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${task.taskId} 已处于终态 ${task.status}`);
  }
  if (task.mode === 'preview' && !task.external) {
    throw new HttpError(409, 'PREVIEW_MODE', '预览模式没有浏览器可恢复');
  }
  if (task.external) {
    throw new HttpError(409, 'EXTERNAL_SESSION_NOT_MANAGED', '外部会话由创建方管理，bridge 不执行恢复');
  }
  if (task.recoveryInFlight || task.recoveryTimer) {
    throw new HttpError(409, 'RECOVERY_IN_PROGRESS', '该任务已有恢复进行中');
  }
  recoverTask(task, 'manual', { manual: true }).catch((err) => {
    console.error('[bridge] manual recovery error:', err && err.message ? err.message : err);
  });
  sendJson(res, 202, {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    message: '手动恢复已开始；请查询 GET /api/tasks/:id 或订阅事件。'
  });
}

async function handleProbe(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${task.taskId} 已处于终态 ${task.status}`);
  }
  if (task.external || task.mode === 'preview') {
    sendJson(res, 200, {
      ok: true,
      taskId: task.taskId,
      sessionId: task.sessionId,
      status: task.status,
      health: task.health,
      probed: false,
      message: task.external ? '外部会话不归 bridge 探测' : '预览模式没有容器可探测'
    });
    return;
  }
  await probeTask(task);
  sendJson(res, 200, {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    health: task.health,
    probed: true
  });
}

async function handleCdpInfo(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${task.taskId} 已处于终态 ${task.status}`);
  }
  const base = {
    ok: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    mode: task.mode,
    external: Boolean(task.external),
    container: task.container ? {
      name: task.container.name,
      id: task.container.id,
      port: task.container.port
    } : null,
    cdpEndpoint: task.cdpEndpoint || null
  };
  if (!task.cdpEndpoint) {
    sendJson(res, 200, {
      ...base,
      browserWsUrl: null,
      pageWsUrl: null,
      pageTarget: null,
      targetCount: 0,
      message: task.mode === 'preview'
        ? 'preview mode: no browser container'
        : task.external
          ? 'external session has no cdpEndpoint registered'
          : 'CDP endpoint is not ready'
    });
    return;
  }
  try {
    const info = await pool.getCdpInfo(task.cdpEndpoint);
    sendJson(res, 200, {
      ...base,
      browserWsUrl: info.browserWsUrl,
      pageWsUrl: info.pageWsUrl,
      pageTarget: info.pageTarget,
      targetCount: info.targetCount,
      version: {
        Browser: info.version ? info.version.Browser : null,
        protocolVersion: info.version ? info.version['Protocol-Version'] : null
      }
    });
  } catch (err) {
    throw new HttpError(503, 'CDP_UNAVAILABLE', `无法读取 CDP 信息：${err.message}`);
  }
}

async function handleSentinelCheck(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${task.taskId} 已处于终态 ${task.status}`);
  }
  const body = ctx.body || {};
  const result = sentinel.check({ taskId: task.taskId, sessionId: task.sessionId }, body);
  touchTask(task, 'sentinel_check');
  task.sentinel.lastCheck = {
    at: iso(),
    risk: result.risk,
    decision: result.decision,
    status: result.status,
    approvalId: result.approvalId || null,
    action: result.action || body.action || null,
    reason: result.reason || null
  };
  if (result.risk === 'L2' && result.approvalId) {
    task.sentinel.lastL2DeniedAt = iso();
    task.sentinel.lastL2ApprovalId = result.approvalId;
    task.sentinel.l2Blocked = true;
    task.sentinel.l2BlockedAt = iso();
    emitActivity('warn', `任务 ${task.taskId} 命中 L2 策略，agent 输入已阻断，等待人工接管`, {
      taskId: task.taskId,
      approvalId: result.approvalId,
      action: result.action || body.action || null
    });
  }
  sendJson(res, 200, result);
}

async function handleEventsIngest(req, res, ctx) {
  const task = getTaskById(ctx.params[0]);
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new HttpError(409, 'TASK_NOT_ACTIVE', `任务 ${task.taskId} 已处于终态 ${task.status}`);
  }
  const body = ctx.body || {};
  const type = body.type;
  if (typeof type !== 'string' || !RELAY_EVENT_TYPES.has(type)) {
    throw new HttpError(400, 'UNSUPPORTED_EVENT_TYPE', `type 必须是 ${Array.from(RELAY_EVENT_TYPES).join('/')}`);
  }
  if (type === 'agent.phase' && body.phase !== undefined && !AGENT_PHASES.has(body.phase)) {
    throw new HttpError(400, 'INVALID_PHASE', `phase 必须是 ${Array.from(AGENT_PHASES).join('/')}`);
  }
  if (type === 'chat.message') {
    if (body.role !== undefined && !CHAT_ROLES.has(body.role)) {
      throw new HttpError(400, 'INVALID_ROLE', 'role 必须是 agent/user/system');
    }
    if (body.text !== undefined && typeof body.text !== 'string') {
      throw new HttpError(400, 'INVALID_TEXT', 'text 必须是字符串');
    }
  }
  if (type === 'task.step' && body.status !== undefined && !STEP_STATUSES.has(body.status)) {
    throw new HttpError(400, 'INVALID_STEP_STATUS', `status 必须是 ${Array.from(STEP_STATUSES).join('/')}`);
  }
  if (type === 'activity.log') {
    if (body.level !== undefined && !LOG_LEVELS.has(body.level)) {
      throw new HttpError(400, 'INVALID_LEVEL', 'level 必须是 debug/info/warn/error');
    }
    if (body.message !== undefined && typeof body.message !== 'string') {
      throw new HttpError(400, 'INVALID_MESSAGE', 'message 必须是字符串');
    }
  }
  const data = { ...body };
  delete data.type;
  data.taskId = task.taskId;
  data.sessionId = task.sessionId;
  if (data.ts === undefined) data.ts = iso();
  broadcast(type, data);
  touchTask(task, 'event_ingest');
  sendJson(res, 202, {
    ok: true,
    accepted: true,
    taskId: task.taskId,
    sessionId: task.sessionId,
    type
  });
}

async function handleApprovalList(req, res, ctx) {
  sentinel.expireDue();
  const approvals = sentinel.list({
    status: ctx.query.get('status') || undefined,
    taskId: ctx.query.get('taskId') || undefined,
    risk: ctx.query.get('risk') || undefined
  });
  sendJson(res, 200, {
    ok: true,
    approvals,
    count: approvals.length
  });
}

async function handleApprovalGet(req, res, ctx) {
  sentinel.expireDue();
  const approval = sentinel.publicApproval(ctx.params[0]);
  if (!approval) throw new HttpError(404, 'APPROVAL_NOT_FOUND', '审批不存在');
  sendJson(res, 200, { ok: true, approval });
}

async function handleApprovalDecision(req, res, ctx) {
  const record = sentinel.decide(ctx.params[0], ctx.body || {});
  const task = tasks.get(record.taskId);
  if (task) touchTask(task, 'approval_decision');
  emitActivity('info', `审批 ${record.approvalId} 已${record.decision === 'approve' ? '批准' : '拒绝'}（scope=${record.scope || 'n/a'}）`, {
    taskId: record.taskId,
    approvalId: record.approvalId,
    decision: record.decision,
    scope: record.scope
  });
  sendJson(res, 200, {
    ok: true,
    approvalId: record.approvalId,
    taskId: record.taskId,
    sessionId: record.sessionId,
    decision: record.decision,
    scope: record.scope,
    status: record.status,
    decidedAt: record.decidedAt,
    decidedBy: record.decidedBy,
    risk: record.risk,
    action: record.action,
    reason: record.reason
  });
}

async function handleApprovalConsume(req, res, ctx) {
  const result = sentinel.consume(ctx.params[0], (ctx.body || {}).taskId);
  if (result.taskId) {
    const task = tasks.get(result.taskId);
    if (task) touchTask(task, 'approval_consume');
  }
  sendJson(res, 200, result);
}

/* -------------------------------------------------------------------------- */
/* Router                                                                     */
/* -------------------------------------------------------------------------- */

function compilePath(pathText) {
  const escaped = pathText.split('/').map((segment) => {
    if (segment.startsWith(':')) return '([^/]+)';
    return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  return new RegExp(`^${escaped}$`);
}

function route(method, pathText, description, handler) {
  routes.push({
    method,
    path: pathText,
    description,
    pattern: compilePath(pathText),
    handler
  });
}

function setupRoutes() {
  route('GET', '/', '服务信息', handleRoot);
  route('GET', '/healthz', '固定形状健康检查', handleHealthz);
  route('GET', '/health', '详细健康信息', handleHealth);
  route('GET', '/info', '接口清单', handleInfo);
  route('GET', '/events', 'SSE 事件流', handleSse);

  route('GET', '/tasks', '列出任务租约', handleTasksList);
  route('POST', '/tasks', '创建任务租约', handleCreateTask);
  route('GET', '/tasks/:id', '查询任务租约', handleTaskGet);
  route('DELETE', '/tasks/:id', '销毁任务租约', handleTaskDelete);
  route('POST', '/tasks/:id/control', '切换 agent/human 控制权', handleControl);
  route('POST', '/tasks/:id/input', '转发浏览器输入事件', handleInput);
  route('POST', '/tasks/:id/navigate', '导航到 http(s) URL', handleNavigate);
  route('POST', '/tasks/:id/viewport', '设置视口', handleViewport);
  route('POST', '/tasks/:id/heartbeat', '续期活动时间', handleHeartbeat);
  route('POST', '/tasks/:id/checkpoint', '保存检查点', handleCheckpoint);
  route('POST', '/tasks/:id/recover', '手动恢复浏览器', handleRecover);
  route('POST', '/tasks/:id/probe', '立即执行探针', handleProbe);
  route('GET', '/tasks/:id/cdp', '获取 CDP endpoint 与页面 WebSocket', handleCdpInfo);
  route('GET', '/tasks/:id/approvals', '列出任务审批', handleTaskApprovals);
  route('POST', '/tasks/:id/sentinel/check', 'Sentinel 风险检查', handleSentinelCheck);
  route('POST', '/tasks/:id/events', '注入 agent/UI 事件并广播', handleEventsIngest);

  route('POST', '/sessions/register', '登记外部会话租约', handleRegisterSession);
  route('POST', '/sessions', '创建浏览器会话（Docker）', handleCreateSession);
  route('GET', '/sessions/:id', '查询会话租约', handleTaskGet);
  route('DELETE', '/sessions/:id', '销毁会话租约', handleTaskDelete);
  route('POST', '/sessions/:id/control', '切换控制权', handleControl);
  route('POST', '/sessions/:id/input', '转发输入事件', handleInput);
  route('POST', '/sessions/:id/navigate', '导航', handleNavigate);
  route('POST', '/sessions/:id/viewport', '设置视口', handleViewport);
  route('POST', '/sessions/:id/heartbeat', '续期', handleHeartbeat);
  route('POST', '/sessions/:id/checkpoint', '保存检查点', handleCheckpoint);
  route('POST', '/sessions/:id/recover', '手动恢复', handleRecover);
  route('POST', '/sessions/:id/probe', '立即探针', handleProbe);
  route('GET', '/sessions/:id/cdp', '获取 CDP endpoint', handleCdpInfo);
  route('GET', '/sessions/:id/approvals', '列出会话审批', handleTaskApprovals);
  route('POST', '/sessions/:id/sentinel/check', 'Sentinel 检查', handleSentinelCheck);
  route('POST', '/sessions/:id/events', '注入事件', handleEventsIngest);

  route('POST', '/control', '按 sessionId 切换控制权', handleControl);

  route('GET', '/approvals', '列出审批', handleApprovalList);
  route('GET', '/approvals/:id', '查询审批', handleApprovalGet);
  route('POST', '/approvals/:id', '决策审批', handleApprovalDecision);
  route('POST', '/approvals/:id/decision', '决策审批（别名）', handleApprovalDecision);
  route('POST', '/approvals/:id/consume', '消费一次性审批', handleApprovalConsume);
}

async function handleRequest(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  let url;
  try {
    url = new URL(req.url, 'http://127.0.0.1');
  } catch (err) {
    sendJson(res, 400, { ok: false, error: 'INVALID_URL', message: '请求 URL 不合法' });
    return;
  }
  let pathname = url.pathname;
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  const candidates = [pathname];
  if (pathname.startsWith('/api/')) candidates.push(pathname.slice(4));
  if (pathname === '/api') candidates.push('/');

  let matchedRoute = null;
  let matched = null;
  let pathMatched = false;
  const allowed = new Set();
  outer:
  for (const candidate of candidates) {
    for (const item of routes) {
      const match = item.pattern.exec(candidate);
      if (!match) continue;
      pathMatched = true;
      allowed.add(item.method);
      if (item.method === req.method) {
        matchedRoute = item;
        matched = match;
        break outer;
      }
    }
  }
  if (!matchedRoute) {
    if (pathMatched) {
      const allowHeader = Array.from(allowed).sort().join(', ');
      sendJson(res, 405, {
        ok: false,
        error: 'METHOD_NOT_ALLOWED',
        message: `方法 ${req.method} 不支持`,
        allow: Array.from(allowed).sort()
      }, { allow: allowHeader });
    } else {
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: '未知 API' });
    }
    return;
  }

  try {
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJsonBody(req) : {};
    const ctx = {
      params: matched.slice(1),
      query: url.searchParams,
      body,
      path: pathname
    };
    await matchedRoute.handler(req, res, ctx);
  } catch (err) {
    handleError(res, err);
  }
}

/* -------------------------------------------------------------------------- */
/* Configuration and startup                                                  */
/* -------------------------------------------------------------------------- */

function loadConfig(cli) {
  const modeRaw = String(cli.mode || process.env.BRIDGE_MODE || 'auto').toLowerCase();
  if (!['auto', 'preview', 'docker'].includes(modeRaw)) {
    console.error(`[bridge] 不支持的 mode：${modeRaw}（可选 auto/preview/docker）`);
    process.exit(2);
  }
  let host = cli.host || process.env.BRIDGE_HOST || '127.0.0.1';
  if (host === 'localhost') host = '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '::1') {
    console.error('[bridge] BRIDGE_HOST 必须是回环地址（127.0.0.1 或 ::1）');
    process.exit(2);
  }
  const port = cli.port !== null && cli.port !== undefined
    ? Number(cli.port)
    : envInt('BRIDGE_PORT', 18791, 1, 65535);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[bridge] 端口不合法：${cli.port}`);
    process.exit(2);
  }
  const portMin = envInt('CDP_PORT_MIN', 19222, 1024, 65535);
  const portMax = envInt('CDP_PORT_MAX', 19299, 1024, 65535);
  if (portMin > portMax) {
    console.error(`[bridge] CDP_PORT_MIN(${portMin}) 不能大于 CDP_PORT_MAX(${portMax})`);
    process.exit(2);
  }
  const seedProfileRaw = envStr(
    'SEED_PROFILE_HOST_DIR',
    path.resolve(__dirname, '..', '..', 'docker', 'chrome-node', 'seed-profile')
  );
  let seedProfileHostDir = null;
  if (!['off', 'none', 'disabled', '0'].includes(seedProfileRaw.toLowerCase())) {
    seedProfileHostDir = path.isAbsolute(seedProfileRaw)
      ? path.resolve(seedProfileRaw)
      : path.resolve(__dirname, '..', '..', seedProfileRaw);
  }
  return {
    mode: modeRaw,
    host,
    port,
    gatewayUrl: resolveGatewayUrl(),
    gatewayEventPath: envStr('GATEWAY_EVENT_PATH', '/internal/bridge/events'),
    gatewayToken: process.env.MIRROR_BRIDGE_TOKEN || '',
    gatewayPushTimeoutMs: envInt('GATEWAY_PUSH_TIMEOUT_MS', 1500, 200, 10000),
    probeIntervalMs: envInt('PROBE_INTERVAL_MS', 3000, 500, 60000),
    probeFailureThreshold: envInt('PROBE_FAILURE_THRESHOLD', 2, 1, 10),
    maxAutoRecoveries: envInt('MAX_AUTO_RECOVERIES', 2, 0, 10),
    recoveryRetryMs: envInt('RECOVERY_RETRY_MS', 3000, 500, 60000),
    idleTtlSec: envInt('TASK_IDLE_TTL_SEC', 600, 0, 86400),
    sweepIntervalMs: envInt('TASK_SWEEP_INTERVAL_MS', 5000, 1000, 60000),
    dockerRefreshMs: envInt('DOCKER_REFRESH_MS', 30000, 5000, 300000),
    requestBodyLimitBytes: envInt('BRIDGE_MAX_BODY_BYTES', 1024 * 1024, 1024, 16 * 1024 * 1024),
    maxActiveTasks: envInt('MAX_ACTIVE_TASKS', 0, 0, 1000),
    cdpReadyTimeoutMs: envInt('CDP_READY_TIMEOUT_MS', 30000, 1000, 300000),
    allowedOrigins: envStr('BRIDGE_ALLOWED_ORIGINS', 'http://127.0.0.1:8790,http://localhost:8790')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    sentinelPolicyFile: envStr(
      'SENTINEL_POLICY_FILE',
      path.resolve(__dirname, '..', 'config', 'sentinel-policy.yml')
    ),
    docker: {
      bin: envStr('DOCKER_BIN', 'docker'),
      image: envStr('CHROME_IMAGE', envStr('DOCKER_IMAGE', 'dockerdemo/chrome-node:latest')),
      network: envStr('DOCKER_NETWORK', ''),
      portMin,
      portMax,
      memory: envStr('CONTAINER_MEMORY', '2g'),
      shmSize: envStr('CONTAINER_SHM_SIZE', '1g'),
      pidsLimit: envInt('CONTAINER_PIDS_LIMIT', 256, 16, 4096),
      seedProfileHostDir
    }
  };
}

function loadSentinel() {
  let policy = null;
  try {
    policy = loadPolicy(config.sentinelPolicyFile);
    policyInfo = { source: config.sentinelPolicyFile, loadError: null };
  } catch (err) {
    policyInfo = {
      source: config.sentinelPolicyFile,
      loadError: err && err.message ? err.message : String(err)
    };
    console.warn(`[bridge] 无法加载 Sentinel 策略 ${config.sentinelPolicyFile}，改用内置策略：${policyInfo.loadError}`);
  }
  sentinel = new Sentinel({
    policy: policy || undefined,
    onEvent: (type, data) => {
      if (eventHub) eventHub.broadcast(type, data);
    }
  });
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[bridge] ${signal} 收到，开始清理`);
  clearInterval(sweepTimer);
  clearInterval(dockerTimer);
  if (eventHub) eventHub.close();
  for (const task of tasks.values()) {
    stopProbeTimer(task);
    if (task.recoveryTimer) {
      clearTimeout(task.recoveryTimer);
      task.recoveryTimer = null;
    }
  }
  if (server) {
    try { server.close(); } catch (err) { /* ignore */ }
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  }
  const pending = [];
  for (const task of tasks.values()) {
    if (task.provisionPromise) pending.push(task.provisionPromise);
    if (task.recoveryPromise) pending.push(task.recoveryPromise);
  }
  if (pending.length > 0) {
    await Promise.race([
      Promise.allSettled(pending),
      sleep(5000)
    ]);
  }
  const cleanups = [];
  for (const task of tasks.values()) {
    if (task.cdpClient) {
      task.cdpClient.close();
      task.cdpClient = null;
    }
    if (task.container && task.managed !== false) {
      cleanups.push(pool.destroyContainer(task.container.name));
    }
  }
  if (cleanups.length > 0) await Promise.allSettled(cleanups);
  console.log('[bridge] 清理完成');
  process.exit(0);
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  if (cli.version) {
    console.log(VERSION);
    process.exit(0);
  }
  if (cli.help) {
    printUsage();
    process.exit(0);
  }
  config = loadConfig(cli);

  pool = new DockerPool({
    dockerBin: config.docker.bin,
    image: config.docker.image,
    network: config.docker.network,
    portMin: config.docker.portMin,
    portMax: config.docker.portMax,
    cdpReadyTimeoutMs: config.cdpReadyTimeoutMs,
    containerMemory: config.docker.memory,
    containerShmSize: config.docker.shmSize,
    containerPidsLimit: config.docker.pidsLimit,
    seedProfileHostDir: config.docker.seedProfileHostDir
  });

  await pool.detect();
  if (config.mode === 'docker' && !pool.dockerAvailable) {
    console.error(`[bridge] 以 docker 模式启动，但 Docker 不可用：${pool.reason}`);
    console.error('[bridge] 请安装/启动 Docker（WSL 需启用集成），确认 `docker info` 成功后再启动；');
    console.error('[bridge] 或使用 `--mode preview` / `BRIDGE_MODE=preview` 在无 Docker 环境运行预览编排。');
    process.exit(1);
  }
  resolvedMode = config.mode === 'auto'
    ? (pool.dockerAvailable ? 'docker' : 'preview')
    : config.mode;
  if (resolvedMode === 'docker') {
    const image = await pool.checkImage({ force: true });
    if (!image.available) {
      console.warn(`[bridge] Docker 可用，但 Chrome 镜像 ${pool.image} 不可用：${image.reason || 'unknown'}`);
      console.warn('[bridge] 仍会启动；创建任务时会明确返回 503 CHROME_IMAGE_UNAVAILABLE。');
    }
  }

  loadSentinel();
  eventHub = new EventHub({
    gatewayUrl: config.gatewayUrl,
    gatewayEventPath: config.gatewayEventPath,
    gatewayToken: config.gatewayToken,
    timeoutMs: config.gatewayPushTimeoutMs,
    mode: resolvedMode
  });
  setupRoutes();

  sweepTimer = setInterval(() => {
    sweepIdleTasks();
    try {
      sentinel.expireDue();
    } catch (err) {
      console.error('[bridge] approval expiry error:', err && err.message ? err.message : err);
    }
  }, config.sweepIntervalMs);
  if (sweepTimer.unref) sweepTimer.unref();

  dockerTimer = setInterval(() => {
    pool.detect().then(() => {
      if (config.mode === 'auto' && resolvedMode === 'preview' && pool.dockerAvailable) {
        console.log('[bridge] Docker 现在可用；请重启 bridge 以切换到 docker 模式（当前模式保持 preview）。');
      }
    }).catch(() => {});
  }, config.dockerRefreshMs);
  if (dockerTimer.unref) dockerTimer.unref();

  server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => handleError(res, err));
  });
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`[bridge] 端口 ${config.host}:${config.port} 已被占用`);
    } else {
      console.error('[bridge] HTTP server error:', err && err.message ? err.message : err);
    }
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    console.log(`[bridge] dsh-bridge ${VERSION} listening on http://${config.host}:${config.port}`);
    console.log(`[bridge] mode=${resolvedMode} configuredMode=${config.mode} dockerAvailable=${pool.dockerAvailable}${pool.reason ? ` reason=${pool.reason}` : ''}`);
    console.log(`[bridge] image=${pool.image} network=${pool.network || '(docker default)'} cdpPorts=${pool.portMin}-${pool.portMax}`);
    const seedInfo = pool.getSeedProfileInfo();
    console.log(`[bridge] seedProfile=${seedInfo.hostDir || 'disabled'} available=${seedInfo.available}${seedInfo.reason ? ` (${seedInfo.reason})` : ''}`);
    console.log(`[bridge] sentinelPolicy=${policyInfo.source}${policyInfo.loadError ? ' (fallback: built-in)' : ''}`);
    console.log(`[bridge] gatewayPush=${config.gatewayUrl || 'disabled'} probeIntervalMs=${config.probeIntervalMs} maxAutoRecoveries=${config.maxAutoRecoveries} idleTtlSec=${config.idleTtlSec}`);
    if (resolvedMode === 'preview') {
      console.log('[bridge] preview 模式：只登记租约/审批/控制状态，不启动浏览器，不产生任何实时结果。');
    }
  });

  process.on('SIGINT', () => { shutdown('SIGINT').catch((err) => { console.error(err); process.exit(1); }); });
  process.on('SIGTERM', () => { shutdown('SIGTERM').catch((err) => { console.error(err); process.exit(1); }); });
  process.on('unhandledRejection', (err) => {
    console.error('[bridge] unhandled rejection:', err && err.stack ? err.stack : err);
  });
}

main().catch((err) => {
  console.error('[bridge] fatal startup error:', err && err.stack ? err.stack : err);
  process.exit(1);
});
