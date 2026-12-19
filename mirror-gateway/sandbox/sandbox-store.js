// Task-level browser sandbox permission requests (v3.2).
//
// The browser is NOT a resident widget. In `sandboxMode:'ask'` the gateway
// parks the task here until a human approves; only then does it create a real
// browser session and start the agent. This is a TASK-level gate, not a
// per-tool gate: once approved the agent may use its browser tools freely for
// that task. Requests are keyed by (tenantId, userId, conversationId) so two
// users/tenants can never observe or decide each other's requests.

import crypto from 'node:crypto';

const TERMINAL = new Set(['approved', 'denied', 'expired', 'cancelled']);
const DEFAULT_TTL_MS = 5 * 60 * 1000;

function nowMs() {
  return Date.now();
}

function ownerKey(record) {
  return `${record.tenantId}\u0000${record.userId}\u0000${record.conversationId}`;
}

/**
 * In-memory sandbox request store. No npm deps, process-local like the rest
 * of the gateway state. Keeps the last MAX_REQUESTS terminal entries so a
 * late status poll can still see how a request ended.
 */
export class SandboxStore {
  constructor({ ttlMs = DEFAULT_TTL_MS, maxRequests = 200 } = {}) {
    this.ttlMs = ttlMs;
    this.maxRequests = maxRequests;
    this.byId = new Map();
    this.byOwner = new Map(); // ownerKey -> ordered array of requestIds
    // sessionId -> {ownerKey, tenantId, userId, conversationId, sessionId, attachedAtMs}
    this.sessionOwners = new Map();
    this.readyListeners = new Set();
    this.changeListeners = new Set();
  }

  onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onReady(listener) {
    if (typeof listener !== 'function') return () => {};
    this.readyListeners.add(listener);
    return () => this.readyListeners.delete(listener);
  }

  _emitChange(request, event) {
    for (const listener of [...this.changeListeners]) {
      try {
        listener(request, event);
      } catch {
        // a broken listener must never break the gateway
      }
    }
  }

  _emitReady(detail) {
    for (const listener of [...this.readyListeners]) {
      try {
        listener(detail);
      } catch {
        // ignore
      }
    }
  }

  _owner(ctx) {
    return `${ctx.tenantId || 'default'}\u0000${ctx.userId || 'default'}\u0000${ctx.conversationId || ''}`;
  }

  _expireIfNeeded(request) {
    if (request.status !== 'pending') return request;
    if (nowMs() - request.createdAtMs <= this.ttlMs) return request;
    request.status = 'expired';
    request.decidedAtMs = nowMs();
    request.updatedAt = new Date(request.decidedAtMs).toISOString();
    this._emitChange(request, 'sandbox.expired');
    return request;
  }

  create(ctx, {
    taskId,
    reason = '',
    scope = 'ask',
    sessionId = null,
    wsPath = null,
    token = null,
    // v3.7: site the request is about ('*' when no URL was supplied) and
    // whether a remembered approval scope already approved it.
    host = '*',
    autoApproved = false,
    autoApproveReason = null,
  } = {}) {
    const requestId = crypto.randomUUID();
    const createdAtMs = nowMs();
    const record = {
      requestId,
      taskId,
      reason: String(reason || '').slice(0, 500) || 'MioAgent 需要一個隔離瀏覽器來完成這個任務',
      host: typeof host === 'string' && host ? host.slice(0, 255) : '*',
      autoApproved: autoApproved === true,
      autoApproveReason: autoApproved === true ? String(autoApproveReason || 'scope').slice(0, 40) : null,
      status: 'pending',
      scope: scope === 'auto' ? 'auto' : 'ask',
      tenantId: ctx.tenantId || 'default',
      userId: ctx.userId || 'default',
      conversationId: ctx.conversationId || '',
      ownerKey: '',
      createdAtMs,
      createdAt: new Date(createdAtMs).toISOString(),
      updatedAt: new Date(createdAtMs).toISOString(),
      decidedAtMs: null,
      decisionScope: null,
      // Populated on approval (real browser session, created only after consent).
      sessionId: null,
      wsPath: null,
      token: null,
      runtime: null,
      viewport: null,
      quality: null,
      // Pre-created control channel metadata for the pending phase (no browser).
      controlSessionId: sessionId,
      controlWsPath: wsPath,
      controlToken: token,
      taskResult: null,
      taskPayload: null,
    };
    record.ownerKey = ownerKey(record);
    this.byId.set(requestId, record);
    let list = this.byOwner.get(record.ownerKey);
    if (!list) {
      list = [];
      this.byOwner.set(record.ownerKey, list);
    }
    list.push(requestId);
    this._prune(record.ownerKey, list);
    this._emitChange(record, 'sandbox.request');
    return this.publicView(record);
  }

  _prune(key, list) {
    while (list.length > this.maxRequests) {
      const oldestId = list.shift();
      const oldest = this.byId.get(oldestId);
      if (oldest && TERMINAL.has(oldest.status)) this.byId.delete(oldestId);
    }
  }

  get(ctx, requestId) {
    const record = this.byId.get(String(requestId || ''));
    if (!record) return null;
    if (record.ownerKey !== this._owner(ctx)) return null;
    this._expireIfNeeded(record);
    return this.publicView(record);
  }

  /**
   * v61: list every still-pending request owned by this tenant+user+conversation.
   * The approval card is normally pushed over WS; this is the pull side used by
   * the UI to recover a card whose broadcast was missed (WS reconnect, race at
   * task start, transient page state). Expired records are lazily expired and
   * omitted, and only the public view is ever returned.
   */
  listPending(ctx, { isTaskActive = null } = {}) {
    const key = this._owner(ctx || {});
    const ids = this.byOwner.get(key);
    if (!ids || !ids.length) return [];
    const pending = [];
    for (const requestId of [...ids]) {
      const record = this.byId.get(requestId);
      if (!record) continue;
      if (record.status !== 'pending') continue;
      this._expireIfNeeded(record);
      if (record.status !== 'pending') continue;
      // v64 (P1-2): a pending request whose task already ended (or was
      // cancelled) must never be resurrected as an approval card. The store
      // itself is task-agnostic, so callers pass an activity predicate.
      if (typeof isTaskActive === 'function') {
        let active = true;
        try {
          active = isTaskActive(record.taskId, record) !== false;
        } catch {
          active = false;
        }
        if (!active) continue;
      }
      pending.push(record);
    }
    pending.sort((a, b) => a.createdAtMs - b.createdAtMs);
    return pending.map((record) => this.publicView(record));
  }

  /**
   * v64 (P1-2): cancel/expire every still-pending request bound to taskId.
   * Called when a task reaches a terminal state (done/failed/cancelled/timeout)
   * so an old approval card cannot outlive the task it belongs to. Returns the
   * public views of the records that were transitioned.
   */
  cancelPendingByTask(taskId, { status = 'expired', reason = 'TASK_ENDED' } = {}) {
    if (typeof taskId !== 'string' || !taskId) return [];
    const next = status === 'cancelled' ? 'cancelled' : 'expired';
    const changed = [];
    for (const record of this.byId.values()) {
      if (record.taskId !== taskId) continue;
      if (record.status !== 'pending') continue;
      record.status = next;
      record.decidedAtMs = nowMs();
      record.updatedAt = new Date(record.decidedAtMs).toISOString();
      record.cancelReason = String(reason || 'TASK_ENDED').slice(0, 80);
      this._emitChange(record, next === 'cancelled' ? 'sandbox.cancelled' : 'sandbox.expired');
      changed.push(this.publicView(record));
    }
    return changed;
  }

  /** Find the most recent approved request for a task (for release events). */
  findByTask(taskId) {
    if (typeof taskId !== 'string' || !taskId) return null;
    let found = null;
    for (const record of this.byId.values()) {
      if (record.taskId === taskId && record.status === 'approved') {
        if (!found || record.createdAtMs > found.createdAtMs) found = record;
      }
    }
    return found ? this.publicView(found) : null;
  }

  getUnsafe(requestId) {
    const record = this.byId.get(String(requestId || ''));
    if (!record) return null;
    this._expireIfNeeded(record);
    return record;
  }

  /** Decide a pending request exactly once; returns null on conflict. */
  decide(ctx, requestId, decision, { scope = 'once', granted = null } = {}) {
    const record = this.getUnsafe(requestId);
    if (!record || record.ownerKey !== this._owner(ctx)) return null;
    if (record.status !== 'pending') return null;
    const at = nowMs();
    if (decision === 'approve') {
      record.status = 'approved';
      record.decisionScope = ['once', 'task', 'site', 'always'].includes(scope) ? scope : 'once';
      if (granted) {
        record.sessionId = granted.sessionId || null;
        record.wsPath = granted.wsPath || null;
        record.token = granted.token || null;
        record.runtime = granted.runtime || null;
        record.viewport = granted.viewport || null;
        record.quality = granted.quality || null;
      }
    } else {
      record.status = 'denied';
      record.decisionScope = null;
    }
    record.decidedAtMs = at;
    record.updatedAt = new Date(at).toISOString();
    this._emitChange(record, decision === 'approve' ? 'sandbox.ready' : 'sandbox.denied');
    if (decision === 'approve' && record.sessionId) {
      this._emitReady({
        requestId: record.requestId,
        taskId: record.taskId,
        sessionId: record.sessionId,
        wsPath: record.wsPath,
        token: record.token,
        runtime: record.runtime,
        viewport: record.viewport,
        quality: record.quality,
      });
    }
    return this.publicView(record);
  }

  /** Attach the spawned session to a task-scoped auto approval. */
  attachSession(requestId, granted) {
    const record = this.getUnsafe(requestId);
    if (!record || record.status !== 'approved') return null;
    record.sessionId = granted.sessionId || record.sessionId;
    record.wsPath = granted.wsPath || record.wsPath;
    record.token = granted.token || record.token;
    record.runtime = granted.runtime || record.runtime;
    record.viewport = granted.viewport || record.viewport;
    record.quality = granted.quality || record.quality;
    record.updatedAt = new Date().toISOString();
    return this.publicView(record);
  }

  /** Force a pending request to expire (e.g. an acquire timeout). */
  expire(requestId) {
    const record = this.getUnsafe(requestId);
    if (!record || record.status !== 'pending') return null;
    record.status = 'expired';
    record.decidedAtMs = nowMs();
    record.updatedAt = new Date(record.decidedAtMs).toISOString();
    this._emitChange(record, 'sandbox.expired');
    return this.publicView(record);
  }

  /**
   * Remember that a real browser session was granted to this owner. Used by
   * sandbox.acquire to reuse a live session within the idle TTL without asking
   * the user again. Kept here (not in the runtime manager) so the gateway does
   * not need to mutate session objects owned by another module.
   */
  rememberSession(ctx, sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    const rec = {
      tenantId: ctx.tenantId || 'default',
      userId: ctx.userId || 'default',
      conversationId: ctx.conversationId || '',
      ownerKey: this._owner(ctx),
      sessionId,
      attachedAtMs: nowMs(),
    };
    this.sessionOwners.set(sessionId, rec);
  }

  forgetSession(sessionId) {
    if (typeof sessionId === 'string') this.sessionOwners.delete(sessionId);
  }

  /**
   * v74: who owns a granted browser session? Used when the session closes
   * (idle timeout or manual reclaim) to revoke that conversation's
   * "一直允许" sandbox grant.
   */
  ownerForSession(sessionId) {
    const rec = this.sessionOwners.get(String(sessionId || ''));
    if (!rec) return null;
    return {
      tenantId: rec.tenantId,
      userId: rec.userId,
      conversationId: rec.conversationId,
    };
  }

  /** Find the newest live session granted to this owner (validated by caller). */
  findSessionForOwner(ctx) {
    const key = this._owner(ctx);
    let found = null;
    for (const rec of this.sessionOwners.values()) {
      if (rec.ownerKey !== key) continue;
      if (!found || rec.attachedAtMs > found.attachedAtMs) found = rec;
    }
    return found ? { ...found } : null;
  }

  setTaskResult(requestId, result) {
    const record = this.getUnsafe(requestId);
    if (!record) return null;
    record.taskResult = result && result.status ? result : null;
    record.updatedAt = new Date().toISOString();
    return this.publicView(record);
  }

  setTaskPayload(requestId, payload) {
    const record = this.getUnsafe(requestId);
    if (!record) return null;
    record.taskPayload = payload || null;
    record.updatedAt = new Date().toISOString();
    return this.publicView(record);
  }

  publicView(record) {
    return {
      requestId: record.requestId,
      taskId: record.taskId,
      reason: record.reason,
      host: record.host || '*',
      autoApproved: record.autoApproved === true,
      autoApproveReason: record.autoApproveReason || null,
      status: record.status,
      scope: record.scope,
      decisionScope: record.decisionScope,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      decidedAt: record.decidedAtMs ? new Date(record.decidedAtMs).toISOString() : null,
      // v64: the UI renders the approval validity window from these fields.
      expiresAt: Number.isFinite(record.createdAtMs)
        ? new Date(record.createdAtMs + this.ttlMs).toISOString()
        : null,
      ttlMs: this.ttlMs,
      cancelReason: record.cancelReason || null,
      sessionId: record.sessionId,
      wsPath: record.wsPath,
      token: record.token,
      runtime: record.runtime,
      viewport: record.viewport,
      quality: record.quality,
      controlSessionId: record.controlSessionId,
      controlWsPath: record.controlWsPath,
      controlToken: record.controlToken,
      taskResult: record.taskResult,
      taskPayload: record.taskPayload,
    };
  }
}
