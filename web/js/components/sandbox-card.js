/* ==========================================================================
   MioAgent v3.2 — on-demand browser sandbox approval card
   Browser is NOT resident. This card appears in the chat stream only when
   the backend parks a task at the task-level sandbox gate, and disappears
   once the request is decided.
   ========================================================================== */

import { el, svgIcon } from '../utils/dom.js?v=20261229v107';
import { onSandboxRequest, onSandboxEvent, emitSandboxEvent } from '../net/api-client.js?v=20261229v107';
import { t } from '../i18n.js?v=20261229v107';

const MAX_REASON = 500;
const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000;
// v79: script approval cards show a bounded, escaped preview only. The card
// never executes the code and never parses it as HTML.
const MAX_CODE_PREVIEW = 1600;
const SCRIPT_KINDS = new Set(['script', 'script.network']);
const LANGUAGE_LABELS = {
  python: 'Python',
  python3: 'Python',
  node: 'Node.js',
  nodejs: 'Node.js',
  javascript: 'JavaScript',
  bash: 'Bash',
  sh: 'Bash',
  shell: 'Bash',
};

/** v79: browser (default/legacy); script / script.network (script sandbox). */
function requestKind(request) {
  const raw = request && typeof request.kind === 'string' ? request.kind.trim() : '';
  return SCRIPT_KINDS.has(raw) ? raw : 'browser';
}

/**
 * v79: script metadata may sit top-level on the approval record or nested
 * under `script`. Merge both without letting an absent top-level field erase
 * a nested one.
 */
function scriptMetadata(request) {
  const base = request && typeof request === 'object' ? request : {};
  const nested = base.script && typeof base.script === 'object' ? base.script : {};
  const merged = { ...nested, ...base };
  const fields = [
    'language', 'codePreview', 'preview', 'code', 'codeSha256', 'network',
    'timeoutMs', 'memoryMb', 'reason', 'subagentId', 'subagentName', 'host',
    'networkHost',
  ];
  for (const key of fields) {
    const value = merged[key];
    if ((value === undefined || value === null || value === '') && nested[key] !== undefined) {
      merged[key] = nested[key];
    }
  }
  return merged;
}

function scriptReasonDefault(kind) {
  return kind === 'script.network'
    ? t('sandbox.script.reasonNetwork')
    : t('sandbox.script.reasonSandbox');
}

function languageLabel(value) {
  const raw = String(value == null ? '' : value).trim().slice(0, 32);
  if (!raw) return t('sandbox.script.languageUnspecified');
  return LANGUAGE_LABELS[raw.toLowerCase()] || raw;
}

/** Normalize false / 'allowlist' / true / {mode} into a coarse mode. */
function networkModeKind(network) {
  if (network === true) return 'full';
  if (network === false || network === null || network === undefined || network === '') return 'none';
  if (typeof network === 'string') {
    const value = network.toLowerCase();
    if (value === 'true' || value === 'full') return 'full';
    if (value === 'allowlist') return 'allowlist';
    if (value === 'false' || value === 'none' || value === 'off') return 'none';
    return 'unknown';
  }
  if (typeof network === 'object') {
    const mode = String(network.mode || network.requestedMode || '').toLowerCase();
    if (mode === 'allowlist') return 'allowlist';
    if (mode === 'full' || network.requested === true) return 'full';
    if (mode === 'none' || mode === 'false' || network.requested === false) return 'none';
  }
  return 'unknown';
}

function networkModeLabel(network) {
  const mode = networkModeKind(network);
  if (mode === 'allowlist') return t('sandbox.script.networkAllowlist');
  if (mode === 'full') return t('sandbox.script.networkFull');
  return t('sandbox.script.networkNone');
}

function scriptLimitsText(script) {
  const parts = [];
  const timeoutMs = Number(script.timeoutMs);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    parts.push(
      timeoutMs % 1000 === 0
        ? t('sandbox.script.timeoutSeconds', { seconds: timeoutMs / 1000 })
        : t('sandbox.script.timeoutMs', { ms: Math.round(timeoutMs) }),
    );
  }
  const memoryMb = Number(script.memoryMb);
  if (Number.isFinite(memoryMb) && memoryMb > 0) {
    parts.push(t('sandbox.script.memoryMb', { mb: Math.round(memoryMb) }));
  }
  parts.push(t('sandbox.script.networkPart', { mode: networkModeLabel(script.network) }));
  return parts.join(' · ');
}

function normalizeHostValue(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw === '*') return '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).host.toLowerCase();
    } catch {
      return '';
    }
  }
  const bare = raw.toLowerCase().split('/')[0];
  if (/^[a-z0-9*_.:\-\[\]]{1,255}$/.test(bare) && !bare.includes('..')) return bare;
  return '';
}

function scriptNetworkHost(script) {
  const candidates = [
    script && script.host,
    script && script.networkHost,
    script && script.network && typeof script.network === 'object' ? script.network.host : '',
    script && script.target,
  ];
  for (const candidate of candidates) {
    const host = normalizeHostValue(candidate);
    if (host) return host;
  }
  return '';
}

function scriptPreview(script) {
  const raw = [script.codePreview, script.preview, script.code]
    .find((candidate) => typeof candidate === 'string' && candidate.trim().length > 0);
  if (!raw) return { text: '', truncated: false };
  const normalized = raw.replace(/\r\n?/g, '\n');
  if (normalized.length <= MAX_CODE_PREVIEW) return { text: normalized, truncated: false };
  return { text: `${normalized.slice(0, MAX_CODE_PREVIEW)}…`, truncated: true };
}

function scriptDetailRow(label, value, title) {
  return el(
    'div',
    { class: 'sandbox-card__script-row' },
    el('span', { class: 'sandbox-card__script-label', text: label }),
    el('span', {
      class: 'sandbox-card__script-value',
      text: value,
      attrs: title ? { title } : undefined,
    }),
  );
}

function codePreviewNode(script) {
  const preview = scriptPreview(script);
  if (!preview.text) {
    return el('p', {
      class: 'sandbox-card__script-empty',
      text: t('sandbox.script.noPreview'),
    });
  }
  const label = preview.truncated
    ? t('sandbox.script.previewTruncated', { n: MAX_CODE_PREVIEW })
    : t('sandbox.script.previewLabel');
  return el(
    'div',
    { class: 'sandbox-card__code-wrap' },
    el('div', { class: 'sandbox-card__code-label', text: label }),
    el(
      'pre',
      { class: 'sandbox-card__code', attrs: { 'aria-label': t('sandbox.script.previewAria') } },
      el('code', { text: preview.text }),
    ),
  );
}

function codeHashRow(script) {
  const hash = String(script.codeSha256 == null ? '' : script.codeSha256).trim().slice(0, 128);
  if (!hash) return null;
  return scriptDetailRow(t('sandbox.script.codeHash'), hash.length > 16 ? `${hash.slice(0, 16)}…` : hash, hash);
}

function buildScriptDetails(script) {
  return el(
    'div',
    { class: 'sandbox-card__script' },
    scriptDetailRow(t('sandbox.script.language'), languageLabel(script.language)),
    scriptDetailRow(t('sandbox.script.limits'), scriptLimitsText(script)),
    codeHashRow(script),
    codePreviewNode(script),
  );
}

function buildScriptNetworkDetails(script) {
  const host = scriptNetworkHost(script);
  const mode = networkModeKind(script.network);
  let label = t('sandbox.script.networkScope');
  let value = t('sandbox.script.networkFullValue');
  let note = t('sandbox.script.networkFullNote');
  if (host) {
    label = t('sandbox.script.networkTarget');
    value = host;
    note = mode === 'full'
      ? t('sandbox.script.networkFullNoteHost')
      : t('sandbox.script.networkHostNote');
  }
  const children = [
    el(
      'div',
      { class: 'sandbox-card__script-row' },
      el('span', { class: 'sandbox-card__script-label', text: label }),
      el('span', {
        class: 'sandbox-card__script-value',
        text: value,
        attrs: { 'data-network-target': host || 'full' },
      }),
    ),
    el('p', { class: 'sandbox-card__network-note', text: note }),
  ];
  if (script.language) children.push(scriptDetailRow(t('sandbox.script.language'), languageLabel(script.language)));
  const hashRow = codeHashRow(script);
  if (hashRow) children.push(hashRow);
  if (scriptPreview(script).text) children.push(codePreviewNode(script));
  return el('div', { class: 'sandbox-card__script sandbox-card__script--network' }, ...children);
}

function scriptScopeNote(kind) {
  return kind === 'script.network'
    ? t('sandbox.script.scopeNoteNetwork')
    : t('sandbox.script.scopeNoteSandbox');
}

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

function safeText(value, max = MAX_REASON, fallback = t('sandbox.defaultReason')) {
  return String(value == null ? '' : value).trim().slice(0, max) || fallback;
}

/**
 * Mount a single approval card for a pending sandbox request. The card is
 * idempotent per requestId and protects against double-submit.
 */
export function createSandboxCard(request, api) {
  const kind = requestKind(request);
  const isScript = kind !== 'browser';
  const script = isScript ? scriptMetadata(request) : null;
  const requestId = String(request.requestId || request.sandboxRequestId || '').slice(0, 128);
  const taskId = String(request.taskId || '').slice(0, 128);
  // v68 (P2-8): remember the owning scope so a release/prune for one
  // conversation/task/session can never remove another one's approval card.
  const conversationId = String(request.conversationId || '').slice(0, 128);
  const sessionId = String(request.sessionId || '').slice(0, 128);
  const reason = safeText(
    request.reason,
    MAX_REASON,
    isScript ? scriptReasonDefault(kind) : t('sandbox.defaultReason'),
  );
  const cardClass = kind === 'script.network'
    ? 'sandbox-card sandbox-card--script sandbox-card--network'
    : kind === 'script'
      ? 'sandbox-card sandbox-card--script'
      : 'sandbox-card';
  const card = el('section', {
    class: cardClass,
    attrs: {
      'aria-label': isScript
        ? kind === 'script.network' ? t('sandbox.script.ariaNetwork') : t('sandbox.script.ariaSandbox')
        : t('sandbox.aria'),
      'data-request-id': requestId,
      'data-kind': kind,
    },
  });

  const titleText = kind === 'script.network'
    ? t('sandbox.script.titleNetwork')
    : kind === 'script'
      ? t('sandbox.script.titleSandbox')
      : t('sandbox.title');
  const titleIcon = kind === 'script.network' ? 'globe' : kind === 'script' ? 'terminal' : 'plug';
  const title = el('div', { class: 'sandbox-card__title' }, svgIcon(titleIcon, 16), el('span', { text: titleText }));
  const kicker = el('span', { class: 'sandbox-card__kicker', text: t('sandbox.kicker') });
  const head = el('div', { class: 'sandbox-card__head' }, kicker, title);

  const reasonText = el('p', { class: 'sandbox-card__reason', text: t('sandbox.reason', { reason }) });

  let meta;
  let bodyNodes;
  if (!isScript) {
    // v64 (FLOW-REVIEW #2): an approval card must state the target site and how
    // long the request stays valid before the user grants anything.
    const hostValue = requestHost(request);
    const hostText = hostValue === '*'
      ? t('sandbox.targetAny')
      : t('sandbox.targetSite', { host: hostValue });
    meta = el(
      'div',
      { class: 'sandbox-card__meta' },
      taskId ? el('span', { text: t('sandbox.task', { id: taskId.slice(0, 8) }) }) : null,
      el('span', { text: hostText }),
      el('span', { text: validityText(request) }),
      el('span', { text: t('sandbox.scope') }),
      el('span', { text: t('sandbox.chromium') }),
    );
    bodyNodes = [head, reasonText, meta];
  } else {
    // v79: script sandbox / script network cards carry script metadata instead
    // of a browser target host.
    const metaItems = [];
    if (taskId) metaItems.push(el('span', { text: t('sandbox.task', { id: taskId.slice(0, 8) }) }));
    const subagent = String(script.subagentId || script.subagentName || '').trim().slice(0, 48);
    if (subagent) metaItems.push(el('span', { text: t('sandbox.script.subagent', { name: subagent }) }));
    metaItems.push(el('span', { text: validityText(request) }));
    metaItems.push(el('span', { text: t('sandbox.scope') }));
    metaItems.push(el('span', {
      text: kind === 'script.network'
        ? t('sandbox.script.metaNetwork')
        : t('sandbox.script.metaSandbox'),
    }));
    meta = el('div', { class: 'sandbox-card__meta' }, ...metaItems);
    const details = kind === 'script.network'
      ? buildScriptNetworkDetails(script)
      : buildScriptDetails(script);
    bodyNodes = [head, reasonText, details, meta];
  }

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
    text: isScript ? scriptScopeNote(kind) : t('sandbox.scopeNote'),
  });
  const status = el('p', { class: 'sandbox-card__status', text: t('sandbox.waiting'), attrs: { role: 'status' } });
  const actions = el('div', { class: 'sandbox-card__actions' }, denyBtn, onceBtn, alwaysBtn);
  card.append(...bodyNodes, scopeNote, actions, status);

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
  function settle(outcome) {
    if (settled) return;
    settled = true;
    submitting = false;
    for (const btn of [denyBtn, onceBtn, alwaysBtn]) btn.disabled = true;
    card.classList.add(`is-${outcome}`);
    if (outcome === 'approved') {
      status.textContent = isScript
        ? kind === 'script.network'
          ? t('sandbox.script.approvedNetwork')
          : t('sandbox.script.approvedSandbox')
        : t('sandbox.approved');
      // v64: once approved, the pending approval card is no longer needed.
      // Remove it from the stream/active map; the browser card takes over.
      setTimeout(removeCard, 0);
    } else if (outcome === 'denied') {
      status.textContent = isScript
        ? kind === 'script.network'
          ? t('sandbox.script.deniedNetwork')
          : t('sandbox.script.deniedSandbox')
        : t('sandbox.denied');
    } else if (outcome === 'expired') {
      // v64 (FLOW-REVIEW #2): expiry is not a user denial and must say so.
      status.textContent = isScript
        ? t('sandbox.script.expired')
        : t('sandbox.expired');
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
    kind,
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
        if (!error) error = new Error(t('sandbox.script.uiNotReady'));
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
