// TENANT: in-memory registry of agent runs, isolated by tenant/user/conversation.
//
// Storage key: `${tenantId}:${userId}:${conversationId}` (see tenantKey in
// user-context.js). Every public read is additionally checked against the
// caller's identity, so even a guessed taskId from another user is invisible.
//
// The registry deliberately holds no DSH internals except the opaque
// dshSessionId returned by agent-core. Profile isolation is conceptual here:
// the real browser profile comes from local-chrome-manager's per-session
// directory, and DSH memory is namespaced by the session id we pass back.
import crypto from 'node:crypto';

const MAX_TASKS_PER_CONVERSATION = 100;
const MAX_LOG_ENTRIES = 300;
const TERMINAL = new Set(['done', 'error', 'cancelled', 'failed']);

export class TenantRegistry {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    // key -> ordered array of task records (oldest first)
    this.byKey = new Map();
    // taskId -> key ; lets internal cleanup find a record without trusting a caller
    this.byTaskId = new Map();
    // `${tenantId}:${userId}:${conversationId}` -> last real DSH session id
    this.dshSessionByConversation = new Map();
  }

  static taskKey(ctx) {
    return `${ctx.tenantId}:${ctx.userId}:${ctx.conversationId}`;
  }

  static ownerKey(ctx) {
    return `${ctx.tenantId}:${ctx.userId}`;
  }

  _keyOf(ctx) {
    return TenantRegistry.taskKey(ctx);
  }

  _assertVisible(record, ctx) {
    if (!record) return false;
    if (record.tenantId !== ctx.tenantId) return false;
    if (record.userId !== ctx.userId) return false;
    if (record.conversationId !== ctx.conversationId) return false;
    return true;
  }

  /** Create a queued task record. Does not start any work. */
  create(ctx, {
    taskId = crypto.randomUUID(),
    prompt,
    browserSessionId,
    dshSessionId = null,
    userId = ctx.userId,
    tenantId = ctx.tenantId,
    conversationId = ctx.conversationId,
    controller = null,
    mode = null,
  } = {}) {
    const key = this._keyOf(ctx);
    const record = {
      taskId,
      tenantId,
      userId,
      conversationId,
      key,
      prompt,
      browserSessionId,
      // Real DSH session id from a previous turn, if any. CORE requires that
      // the first turn passes none; it returns the real id for us to store.
      dshSessionId,
      status: 'queued',
      phase: 'queued',
      mode,
      createdAt: new Date(this.now()).toISOString(),
      createdAtMs: this.now(),
      updatedAt: new Date(this.now()).toISOString(),
      startedAt: null,
      finishedAt: null,
      controller,
      cancelRequested: false,
      finalText: null,
      result: null,
      error: null,
      log: [],
    };
    let list = this.byKey.get(key);
    if (!list) {
      list = [];
      this.byKey.set(key, list);
    }
    list.push(record);
    this.byTaskId.set(taskId, key);
    this._prune(key, list);
    this.appendLog(ctx, taskId, { type: 'task.created', browserSessionId, prompt });
    return record;
  }

  _prune(key, list) {
    if (list.length <= MAX_TASKS_PER_CONVERSATION) return;
    // Keep active tasks even when pruning; drop the oldest finished ones.
    const keep = new Set();
    for (let i = list.length - 1; i >= 0 && keep.size < MAX_TASKS_PER_CONVERSATION; i -= 1) {
      keep.add(list[i]);
    }
    for (const record of list) {
      if (keep.has(record)) continue;
      if (TERMINAL.has(record.status)) this.byTaskId.delete(record.taskId);
      else keep.add(record); // never drop an active task
    }
    this.byKey.set(
      key,
      list.filter((record) => keep.has(record)),
    );
  }

  /** Internal lookup by taskId only; used by lifecycle hooks, not by API. */
  getByIdUnsafe(taskId) {
    const key = this.byTaskId.get(taskId);
    if (!key) return null;
    const list = this.byKey.get(key);
    if (!list) return null;
    return list.find((record) => record.taskId === taskId) || null;
  }

  /** Public lookup: full identity (tenant + user + conversation) must match. */
  get(ctx, taskId) {
    const record = this.getByIdUnsafe(taskId);
    return this._assertVisible(record, ctx) ? record : null;
  }

  /**
   * Owner-scoped lookup: only tenant + user must match, conversationId may
   * differ. Used by cancel-by-taskId, where the caller has no conversation
   * context but ownership still must be enforced across users/tenants.
   */
  getOwned(ctx, taskId) {
    const record = this.getByIdUnsafe(taskId);
    if (!record) return null;
    if (record.tenantId !== ctx.tenantId || record.userId !== ctx.userId) return null;
    return record;
  }

  /** List tasks for the current user (optionally one conversation). */
  list(ctx, { conversationId = null, includeLog = false } = {}) {
    const owner = TenantRegistry.ownerKey(ctx);
    const out = [];
    for (const [key, list] of this.byKey) {
      if (!key.startsWith(`${owner}:`)) continue;
      for (const record of list) {
        if (conversationId && record.conversationId !== conversationId) continue;
        const item = this._public(record, { includeLog });
        out.push(item);
      }
    }
    out.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return out;
  }

  _public(record, { includeLog = false } = {}) {
    const item = {
      taskId: record.taskId,
      tenantId: record.tenantId,
      userId: record.userId,
      conversationId: record.conversationId,
      browserSessionId: record.browserSessionId,
      dshSessionId: record.dshSessionId,
      status: record.status,
      phase: record.phase,
      prompt: record.prompt,
      mode: record.mode,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      updatedAt: record.updatedAt,
      finishedAt: record.finishedAt,
      finalText: record.finalText,
      error: record.error,
    };
    if (includeLog) item.log = [...record.log];
    return item;
  }

  update(ctx, taskId, patch = {}) {
    const record = this.get(ctx, taskId);
    if (!record) return null;
    const allowed = [
      'status',
      'phase',
      'mode',
      'dshSessionId',
      'startedAt',
      'finalText',
      'result',
      'error',
    ];
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) record[key] = patch[key];
    }
    record.updatedAt = new Date(this.now()).toISOString();
    return record;
  }

  _appendToRecord(record, entry) {
    if (!record) return null;
    const item = {
      at: new Date(this.now()).toISOString(),
      ...(entry && typeof entry === 'object' ? entry : { message: String(entry) }),
    };
    record.log.push(item);
    if (record.log.length > MAX_LOG_ENTRIES) {
      record.log.splice(0, record.log.length - MAX_LOG_ENTRIES);
    }
    record.updatedAt = item.at;
    return item;
  }

  appendLog(ctx, taskId, entry) {
    const record = this.get(ctx, taskId) || this.getByIdUnsafe(taskId);
    return this._appendToRecord(record, entry);
  }

  markRunning(ctx, taskId) {
    const record = this.get(ctx, taskId);
    if (!record) return null;
    record.status = 'running';
    record.phase = 'running';
    record.startedAt = new Date(this.now()).toISOString();
    record.updatedAt = record.startedAt;
    return record;
  }

  /**
   * Finish a task and remember the real DSH session id for its conversation so
   * the next task in that conversation can continue the same DSH memory.
   */
  finish(ctx, taskId, result = {}) {
    const record = this.get(ctx, taskId);
    if (!record) return null;
    const ok = result.ok !== false;
    const aborted = record.cancelRequested === true || result.error === 'ABORTED';
    record.status = aborted ? 'cancelled' : ok ? 'done' : 'failed';
    record.phase = aborted ? 'cancelled' : ok ? 'done' : 'error';
    record.finishedAt = new Date(this.now()).toISOString();
    record.updatedAt = record.finishedAt;
    if (typeof result.sessionId === 'string' && result.sessionId !== '') {
      record.dshSessionId = result.sessionId;
      this.rememberDshSession(ctx, result.sessionId);
    }
    if (typeof result.finalText === 'string') record.finalText = result.finalText;
    if (result.error) record.error = String(result.error);
    record.result = result;
    this.appendLog(ctx, taskId, {
      type: 'task.finished',
      status: record.status,
      dshSessionId: record.dshSessionId,
      error: record.error || null,
    });
    return record;
  }

  rememberDshSession(ctx, sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    this.dshSessionByConversation.set(this._keyOf(ctx), sessionId);
  }

  /** The DSH session id to pass into the NEXT run of this conversation. */
  dshSessionFor(ctx) {
    return this.dshSessionByConversation.get(this._keyOf(ctx)) || null;
  }

  /**
   * Cancel a task owned by the caller. Returns {ok,reason}. The actual
   * AbortController.abort() is performed here so cancellation is atomic with
   * the status update.
   */
  cancel(ctx, taskId) {
    const record = this.getOwned(ctx, taskId);
    if (!record) return { ok: false, reason: 'NOT_FOUND' };
    if (TERMINAL.has(record.status)) {
      return { ok: false, reason: 'ALREADY_FINISHED', status: record.status };
    }
    record.cancelRequested = true;
    record.status = 'cancelling';
    record.phase = 'cancelling';
    record.updatedAt = new Date(this.now()).toISOString();
    if (record.controller && typeof record.controller.abort === 'function') {
      try {
        record.controller.abort();
      } catch (error) {
        record.error = `abort failed: ${error?.message || String(error)}`;
      }
    }
    this.appendLog(ctx, taskId, { type: 'task.cancel.requested' });
    return { ok: true, status: record.status };
  }

  /** Called when a browser session closes; mark its unowned tasks finished. */
  onBrowserSessionClosed(sessionId, reason = 'session closed') {
    const affected = [];
    for (const [, list] of this.byKey) {
      for (const record of list) {
        if (record.browserSessionId !== sessionId) continue;
        if (TERMINAL.has(record.status)) continue;
        record.cancelRequested = true;
        record.status = 'cancelled';
        record.phase = 'cancelled';
        record.finishedAt = new Date(this.now()).toISOString();
        record.updatedAt = record.finishedAt;
        record.error = reason;
        try {
          record.controller?.abort?.();
        } catch {
          // ignore
        }
        this._appendToRecord(record, { type: 'browser.session.closed', reason });
        affected.push(record);
      }
    }
    return affected;
  }
}

export default TenantRegistry;
