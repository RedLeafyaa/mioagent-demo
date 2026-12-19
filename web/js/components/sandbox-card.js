/* ==========================================================================
   MioAgent v3.2 — on-demand browser sandbox approval card
   Browser is NOT resident. This card appears in the chat stream only when
   the backend parks a task at the task-level sandbox gate, and disappears
   once the request is decided.
   ========================================================================== */

import { el, svgIcon } from '../utils/dom.js';
import { onSandboxRequest, onSandboxEvent, emitSandboxEvent } from '../net/api-client.js';
import { t } from '../i18n.js';

const MAX_REASON = 500;
const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000;

/** v64: welcome the request's validity window for display. */
function requestExpiryMs(request) {
  const explicit = request && typeof request.expiresAt === 'string'
    ? Date.parse(request.expiresAt)
    : NaN;
  if (Number.isFinite(explicit)) return explicit;
  const created = request && typeof request.createdAt === 'string'
    ? Date.parse(request.createdAt)
    : NaN;
  const ttl = request && Number.isFinite(Number(request.ttlMs)) && Number(request.ttlMs) > 0
    ? Number(request.ttlMs)
    : DEFAULT_APPROVAL_TTL_MS;
  return Number.isFinite(created) ? created + ttl : Date.now() + ttl;
}

function validityText(request) {
  const expiresAt = requestExpiryMs(request);
  const ttl = request && Number.isFinite(Number(request.ttlMs)) && Number(request.ttlMs) > 0
    ? Number(request.ttlMs)
    : DEFAULT_APPROVAL_TTL_MS;
  const minutes = Math.max(1, Math.round(ttl / 60000));
  const date = new Date(expiresAt);
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return t('sandbox.validity', { minutes, clock });
}

function host() {
  return document.getElementById('stream-slot') || document.getElementById('chat-inner') || document.body;
}

/**
 * v3.7: the site this approval applies to. Mirrors the gateway's
 * sandboxRequestHost() so the `site` scope remembers the same host the
 * backend recorded on the pending request.
 */
function requestHost(request) {
  const candidates = [
    request && request.host,
    request && request.url,
    request && request.target,
    request && request.initialUrl,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const raw = candidate.trim();
    if (raw === '*') return '*';
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      return parsed.host.toLowerCase() || '*';
    } catch {
      const bare = raw.toLowerCase().split('/')[0];
      if (/^[a-z0-9*_.:\-\[\]]{1,255}$/.test(bare) && !bare.includes('..')) return bare;
    }
  }
  return '*';
}

function safeText(value, max = MAX_REASON) {
  return String(value == null ? '' : value).trim().slice(0, max) || t('sandbox.defaultReason');
}

/**
 * Mount a single approval card for a pending sandbox request. The card is
 * idempotent per requestId and protects against double-submit.
 */
export function createSandboxCard(request, api) {
  const requestId = String(request.requestId || request.sandboxRequestId || '').slice(0, 128);
  const taskId = String(request.taskId || '').slice(0, 128);
  // v68 (P2-8): remember the owning scope so a release/prune for one
  // conversation/task/session can never remove another one's approval card.
  const conversationId = String(request.conversationId || '').slice(0, 128);
  const sessionId = String(request.sessionId || '').slice(0, 128);
  const reason = safeText(request.reason);
  const card = el('section', {
    class: 'sandbox-card',
    attrs: { 'aria-label': t('sandbox.aria'), 'data-request-id': requestId },
  });

  const title = el('div', { class: 'sandbox-card__title' }, svgIcon('plug', 16), el('span', { text: t('sandbox.title') }));
  const kicker = el('span', { class: 'sandbox-card__kicker', text: t('sandbox.kicker') });
  const head = el('div', { class: 'sandbox-card__head' }, kicker, title);

  const reasonText = el('p', { class: 'sandbox-card__reason', text: t('sandbox.reason', { reason }) });
  // v64 (FLOW-REVIEW #2): an approval card must state the target site and how
  // long the request stays valid before the user grants anything.
  const hostValue = requestHost(request);
  const hostText = hostValue === '*'
    ? t('sandbox.targetAny')
    : t('sandbox.targetSite', { host: hostValue });
  const meta = el(
    'div',
    { class: 'sandbox-card__meta' },
    taskId ? el('span', { text: t('sandbox.task', { id: taskId.slice(0, 8) }) }) : null,
    el('span', { text: hostText }),
    el('span', { text: validityText(request) }),
    el('span', { text: t('sandbox.scope') }),
    el('span', { text: t('sandbox.chromium') }),
  );

  // v74: exactly three user-facing choices. "一直允许" is conversation-scoped
  // and stops working when this sandbox is reclaimed (idle timeout / reclaim).
  const denyBtn = el(
    'button',
    { class: 'sandbox-card__btn sandbox-card__btn--danger', type: 'button' },
    svgIcon('x', 15),
    el('span', { text: t('sandbox.deny') }),
  );
  const onceBtn = el(
    'button',
    { class: 'sandbox-card__btn sandbox-card__btn--primary', type: 'button' },
    svgIcon('check', 15),
    el('span', { text: t('sandbox.once') }),
  );
  const alwaysBtn = el(
    'button',
    { class: 'sandbox-card__btn sandbox-card__btn--ghost', type: 'button' },
    svgIcon('shield', 15),
    el('span', { text: t('sandbox.always') }),
  );
  const scopeNote = el('p', {
    class: 'sandbox-card__scope-note',
    text: t('sandbox.scopeNote'),
  });
  const status = el('p', { class: 'sandbox-card__status', text: t('sandbox.waiting'), attrs: { role: 'status' } });
  const actions = el('div', { class: 'sandbox-card__actions' }, denyBtn, onceBtn, alwaysBtn);
  card.append(head, reasonText, meta, scopeNote, actions, status);

  let submitting = false;
  let settled = false;
  let removed = false;
  let offEvent = () => {};

  function setBusy(text) {
    submitting = true;
    status.textContent = text;
    for (const btn of [denyBtn, onceBtn, alwaysBtn]) btn.disabled = true;
  }
  function destroy() {
    if (removed) return;
    removed = true;
    try { offEvent(); } catch { /* ignore */ }
    if (card.parentNode) card.parentNode.removeChild(card);
  }
  function removeCard() {
    destroy();
    const registered = activeCards.get(requestId);
    if (registered && registered.el === card) activeCards.delete(requestId);
  }
  function settle(kind) {
    if (settled) return;
    settled = true;
    submitting = false;
    for (const btn of [denyBtn, onceBtn, alwaysBtn]) btn.disabled = true;
    card.classList.add(`is-${kind}`);
    if (kind === 'approved') {
      status.textContent = t('sandbox.approved');
      // v64: once approved, the pending approval card is no longer needed.
      // Remove it from the stream/active map; the browser card takes over.
      setTimeout(removeCard, 0);
    } else if (kind === 'denied') {
      status.textContent = t('sandbox.denied');
    } else if (kind === 'expired') {
      // v64 (FLOW-REVIEW #2): expiry is not a user denial and must say so.
      status.textContent = t('sandbox.expired');
    } else {
      status.textContent = t('sandbox.stale');
    }
  }

  async function decide(decision, scope) {
    if (submitting || settled) return;
    setBusy(decision === 'approve' ? t('sandbox.approving') : t('sandbox.denying'));
    try {
      const body = {};
      if (decision === 'approve') {
        // v74: 'once' = this request only; 'always' = this conversation only
        // (the gateway revokes it when the sandbox is reclaimed).
        body.scope = scope === 'always' ? 'always' : 'once';
      }
      const payload =
        decision === 'approve'
          ? await api.approveSandbox(requestId, body)
          : await api.denySandbox(requestId, {});
      const finalStatus = payload && payload.status ? payload.status : decision === 'approve' ? 'approved' : 'denied';
      if (finalStatus === 'approved' || finalStatus === 'ok') {
        settle('approved');
        // The backend broadcasts the authoritative `sandbox.ready` (with the
        // real sessionId/token) over WS. Do NOT emit a local ready here: the
        // approve REST response may not include a browser session yet.
      } else {
        settle('denied');
        emitSandboxEvent({ type: 'sandbox.denied', requestId, taskId, status: 'denied', payload });
      }
    } catch (error) {
      // 409/404 means it was already decided elsewhere; treat as settled.
      if (error && (error.status === 409 || error.status === 404 || error.code === 'SANDBOX_ALREADY_DECIDED')) {
        let current = null;
        try {
          current = await api.getSandboxRequest(requestId);
        } catch { /* fall through */ }
        if (current && current.status === 'approved') {
          settle('approved');
          return; // authoritative ready arrives over WS
        }
        if (current && (current.status === 'expired' || current.status === 'cancelled')) {
          settle('expired');
          emitSandboxEvent({
            type: 'sandbox.expired',
            requestId,
            taskId,
            status: current.status,
            payload: current,
          });
          return;
        }
        settle('denied');
        emitSandboxEvent({
          type: 'sandbox.denied',
          requestId,
          taskId,
          status: current && current.status ? current.status : 'denied',
        });
        return;
      }
      submitting = false;
      status.textContent = t('sandbox.submitFailed', {
        detail: error && error.message ? error.message : t('common.unknownError'),
      });
      for (const btn of [denyBtn, onceBtn, alwaysBtn]) btn.disabled = false;
    }
  }

  denyBtn.addEventListener('click', () => decide('deny', 'once'));
  onceBtn.addEventListener('click', () => decide('approve', 'once'));
  alwaysBtn.addEventListener('click', () => decide('approve', 'always'));

  offEvent = onSandboxEvent((event) => {
    if (!event || event.requestId !== requestId || settled) return;
    if (event.type === 'sandbox.ready' || event.status === 'approved') settle('approved');
    else if (event.type === 'sandbox.denied' || event.status === 'denied') settle('denied');
    else if (
      event.type === 'sandbox.expired'
      || event.type === 'sandbox.cancelled'
      || event.status === 'expired'
      || event.status === 'cancelled'
    ) {
      settle('expired');
    }
  });

  return {
    el: card,
    requestId,
    taskId,
    conversationId,
    sessionId,
    destroy,
    settle,
    isSettled: () => settled,
  };
}

const activeCards = new Map();
let defaultSandboxApi = null;
let listenersBound = false;

/** Append a card; if its node was dropped from the DOM, re-attach it in place. */
function attachCard(card, parent) {
  if (card.el.parentNode !== parent) {
    if (card.el.parentNode) {
      try {
        card.el.parentNode.removeChild(card.el);
      } catch {
        /* ignore */
      }
    }
    parent.append(card.el);
    try {
      parent.scrollTop = parent.scrollHeight;
    } catch {
      /* ignore */
    }
  }
  return card;
}

/**
 * v61: idempotently mount a single approval card for requestId. A known card is
 * never duplicated; if its DOM node disappeared (stream reset / page state),
 * the same card is re-attached so pending approvals can always be recovered.
 */
export function mountPendingRequest(request, api = null, options = {}) {
  if (!request || typeof request !== 'object') return null;
  const requestId = String(request.requestId || request.sandboxRequestId || '').slice(0, 128);
  if (!requestId) return null;
  const parent = host();
  if (!parent) return null;
  const existing = activeCards.get(requestId);
  if (existing) {
    if (existing.el && !existing.el.parentNode) return attachCard(existing, parent);
    return existing;
  }
  const cardApi = api || defaultSandboxApi;
  if (!cardApi) return null;
  const card = createSandboxCard(request, cardApi);
  // v63: mountedAt lets polling reconciliation avoid pruning a card that was
  // mounted from WS while its (older) pending-list request was in flight.
  card.mountedAt = Date.now();
  if (!card.conversationId && options && options.conversationId) {
    card.conversationId = String(options.conversationId).slice(0, 128);
  }
  activeCards.set(requestId, card);
  return attachCard(card, parent);
}

/** True only when the card is known AND its node is currently in the DOM. */
export function hasMountedSandboxRequest(requestId) {
  const id = String(requestId || '').slice(0, 128);
  if (!id) return false;
  const card = activeCards.get(id);
  return Boolean(card && card.el && card.el.parentNode);
}

/**
 * v61: reconcile a pending list from GET /api/mirror/sandbox/pending. Mounts
 * only what is missing (or was dropped from the DOM), so it is safe to call on
 * boot, on every WS (re)connect and on the running-task poll.
 */
export function mountPendingSandboxRequests(items, api = null, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const isTaskTerminal =
    options && typeof options.isTaskTerminal === 'function' ? options.isTaskTerminal : null;
  let mounted = 0;
  let skipped = 0;
  let error = null;
  for (const request of list) {
    if (!request || typeof request !== 'object') continue;
    if (request.status && request.status !== 'pending') continue;
    // v63 (P1-6): a pending approval belonging to an already-finished task is
    // stale (the gateway does not expire it on cancel). Never mount it.
    const taskId = String(request.taskId || '');
    if (isTaskTerminal && taskId && isTaskTerminal(taskId)) {
      skipped += 1;
      continue;
    }
    const requestId = String(request.requestId || request.sandboxRequestId || '');
    if (!requestId) continue;
    if (hasMountedSandboxRequest(requestId)) {
      skipped += 1;
      continue;
    }
    try {
      const card = mountPendingRequest(request, api, {
        conversationId: options && options.conversationId ? options.conversationId : '',
      });
      if (card) mounted += 1;
      else {
        skipped += 1;
        if (!error) error = new Error('审批卡容器或 API 尚未就绪');
      }
    } catch (err) {
      if (!error) error = err;
    }
  }
  return { mounted, skipped, error };
}

/**
 * v63 (P1-6): reconciliation — remove still-undecided cards that are absent
 * from the authoritative pending list (approved/denied/expired while the WS
 * event was lost). `keepIds` is the requestId set of that list. Cards mounted
 * after `notBefore` (a fetch that raced the list request) are left alone.
 * Settled cards stay mounted, matching the existing retention behavior.
 */
export function prunePendingSandboxCards(keepIds, notBefore = Infinity, options = {}) {
  const keep = keepIds instanceof Set
    ? keepIds
    : new Set(Array.isArray(keepIds) ? keepIds.map(String) : []);
  const cutoff = Number.isFinite(Number(notBefore)) ? Number(notBefore) : Infinity;
  let removed = 0;
  for (const [requestId, card] of [...activeCards]) {
    if (!cardMatchesScope(card, options)) continue;
    if (card.isSettled && card.isSettled()) continue;
    if (keep.has(String(requestId))) continue;
    if (Number(card.mountedAt) > cutoff) continue;
    card.destroy();
    activeCards.delete(requestId);
    removed += 1;
  }
  return removed;
}

/**
 * v68 (P2-8): does a card belong to the requested release/prune scope?
 * An empty scope matches everything (legacy callers); any provided field
 * must match, so a conversation/task/session release never touches another
 * scope's approval cards.
 */
function cardMatchesScope(card, scope) {
  if (!scope || typeof scope !== 'object') return true;
  const conversationId = scope.conversationId ? String(scope.conversationId) : '';
  const taskId = scope.taskId ? String(scope.taskId) : '';
  const sessionId = scope.sessionId ? String(scope.sessionId) : '';
  if (conversationId && String(card.conversationId || '') !== conversationId) return false;
  if (taskId && String(card.taskId || '') !== taskId) return false;
  if (sessionId && String(card.sessionId || '') !== sessionId) return false;
  return true;
}

/**
 * Destroy only cards still waiting for a decision (task ended while its
 * approval was pending). Settled/approved cards stay mounted, matching the
 * existing sandbox.idle retention behavior. `options` narrows the scope to a
 * conversation / task / session (P2-8).
 */
export function releasePendingSandboxCards(options = {}) {
  let removed = 0;
  for (const [requestId, card] of [...activeCards]) {
    if (!cardMatchesScope(card, options)) continue;
    if (card.isSettled && card.isSettled()) continue;
    card.destroy();
    activeCards.delete(requestId);
    removed += 1;
  }
  return removed;
}

/** v68 (P2-8): destroy every card in scope (user reclaim / conversation leave). */
export function releaseSandboxCards(options = {}) {
  let removed = 0;
  for (const [requestId, card] of [...activeCards]) {
    if (!cardMatchesScope(card, options)) continue;
    card.destroy();
    activeCards.delete(requestId);
    removed += 1;
  }
  return removed;
}

/** Register the card with the api-client bridge. Safe to call more than once. */
export function autoMountSandboxUi(api) {
  if (!api) return;
  defaultSandboxApi = api;
  if (listenersBound) return;
  if (!host()) return;
  listenersBound = true;
  // Legacy task-level `ask` flow (kept for compatibility only).
  onSandboxRequest((request) => mountPendingRequest(request, defaultSandboxApi));
  // v3.2 tool-level flow: the backend broadcasts `sandbox.request` over WS
  // (control channel and/or session socket) when the agent calls a browser
  // tool. This is the default path in `sandboxMode:'auto'`.
  onSandboxEvent((event) => {
    if (!event || event.type !== 'sandbox.request') return;
    mountPendingRequest(event, defaultSandboxApi);
  });
  // The app emits sandbox.release when a task finishes or the user switches
  // conversation: the transient approval card must not leak into the next view.
  onSandboxEvent((event) => {
    if (!event || event.type !== 'sandbox.release') return;
    // v68 (P2-8): honour an optional scope on the release event. The app
    // emits conversation/task/session-scoped releases; an unscoped event
    // (legacy) still clears everything.
    releaseSandboxCards({
      conversationId: event.conversationId || '',
      taskId: event.taskId || '',
      sessionId: event.sessionId || '',
    });
  });
}
