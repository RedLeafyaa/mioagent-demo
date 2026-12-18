/* ==========================================================================
   MioAgent v3.2 — on-demand browser sandbox approval card
   Browser is NOT resident. This card appears in the chat stream only when
   the backend parks a task at the task-level sandbox gate, and disappears
   once the request is decided.
   ========================================================================== */

import { el, svgIcon } from '../utils/dom.js';
import { onSandboxRequest, onSandboxEvent, emitSandboxEvent } from '../net/api-client.js';

const MAX_REASON = 500;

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
  return String(value == null ? '' : value).trim().slice(0, max) || 'MioAgent 需要访问网页来完成这个任务。';
}

/**
 * Mount a single approval card for a pending sandbox request. The card is
 * idempotent per requestId and protects against double-submit.
 */
export function createSandboxCard(request, api) {
  const requestId = String(request.requestId || request.sandboxRequestId || '').slice(0, 128);
  const taskId = String(request.taskId || '').slice(0, 128);
  const reason = safeText(request.reason);
  const card = el('section', {
    class: 'sandbox-card',
    attrs: { 'aria-label': '浏览器沙盒申请', 'data-request-id': requestId },
  });

  const title = el('div', { class: 'sandbox-card__title' }, svgIcon('plug', 16), el('span', { text: 'MioAgent 想打开浏览器沙盒' }));
  const kicker = el('span', { class: 'sandbox-card__kicker', text: '按需资源 · 用完回收' });
  const head = el('div', { class: 'sandbox-card__head' }, kicker, title);

  const reasonText = el('p', { class: 'sandbox-card__reason', text: `原因：${reason}` });
  const meta = el(
    'div',
    { class: 'sandbox-card__meta' },
    taskId ? el('span', { text: `任务 ${taskId.slice(0, 8)}` }) : null,
    el('span', { text: '批准后才启动真实 Chromium' }),
  );

  const approveBtn = el(
    'button',
    { class: 'sandbox-card__btn sandbox-card__btn--primary', type: 'button' },
    svgIcon('check', 15),
    el('span', { text: '批准' }),
  );
  // v3.7: approval scope selector. Defaults to 'once' (this request only);
  // the backend validates all four values and remembers site/always grants.
  const scopeSelect = el('select', {
    class: 'sandbox-card__scope',
    attrs: { 'aria-label': '批准作用域' },
  });
  for (const [value, label] of [
    ['once', '本次'],
    ['task', '本任务'],
    ['site', '本站点始终'],
    ['always', '始终允许'],
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    scopeSelect.appendChild(option);
  }
  const scopeWrap = el('span', { class: 'sandbox-card__scope-wrap' }, scopeSelect);
  const denyBtn = el(
    'button',
    { class: 'sandbox-card__btn sandbox-card__btn--danger', type: 'button' },
    svgIcon('x', 15),
    el('span', { text: '拒绝' }),
  );
  const status = el('p', { class: 'sandbox-card__status', text: '等待你的决定…', attrs: { role: 'status' } });
  const actions = el('div', { class: 'sandbox-card__actions' }, approveBtn, scopeWrap, denyBtn);
  card.append(head, reasonText, meta, actions, status);

  let submitting = false;
  let settled = false;

  function setBusy(text) {
    submitting = true;
    status.textContent = text;
    for (const btn of [approveBtn, denyBtn]) btn.disabled = true;
    scopeSelect.disabled = true;
  }
  function settle(kind) {
    settled = true;
    submitting = false;
    for (const btn of [approveBtn, denyBtn]) btn.disabled = true;
    scopeSelect.disabled = true;
    card.classList.add(`is-${kind}`);
    if (kind === 'approved') {
      status.textContent = '已批准 · 正在启动隔离浏览器…';
    } else if (kind === 'denied') {
      status.textContent = '已拒绝 · 未启动浏览器，也不会伪造结果。';
    } else {
      status.textContent = '该申请已失效。';
    }
  }

  async function decide(decision, scope) {
    if (submitting || settled) return;
    setBusy(decision === 'approve' ? '正在批准并启动沙盒…' : '正在拒绝…');
    try {
      const body = {};
      if (decision === 'approve') {
        body.scope = scope;
        // v3.7: the site scope needs the host the grant applies to. The WS
        // broadcast may omit a URL, so fall back to the '*' wildcard.
        if (scope === 'site') body.host = requestHost(request);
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
        try {
          const current = await api.getSandboxRequest(requestId);
          if (current && current.status === 'approved') {
            settle('approved');
            return; // authoritative ready arrives over WS
          }
        } catch { /* fall through */ }
        settle('denied');
        emitSandboxEvent({ type: 'sandbox.denied', requestId, taskId, status: 'denied' });
        return;
      }
      submitting = false;
      status.textContent = `提交失败：${error && error.message ? error.message : '未知错误'}，可重试。`;
      for (const btn of [approveBtn, denyBtn]) btn.disabled = false;
      scopeSelect.disabled = false;
    }
  }

  approveBtn.addEventListener('click', () => decide('approve', scopeSelect.value || 'once'));
  denyBtn.addEventListener('click', () => decide('deny', 'once'));

  const offEvent = onSandboxEvent((event) => {
    if (!event || event.requestId !== requestId || settled) return;
    if (event.type === 'sandbox.ready' || event.status === 'approved') settle('approved');
    else if (event.type === 'sandbox.denied' || event.status === 'denied' || event.status === 'expired') settle('denied');
  });

  function destroy() {
    offEvent();
    if (card.parentNode) card.parentNode.removeChild(card);
  }

  return { el: card, requestId, taskId, destroy, settle };
}

const activeCards = new Map();

/** Register the card with the api-client bridge. Safe to call more than once. */
export function autoMountSandboxUi(api) {
  if (!api || !host()) return;
  // The card is appended to the chat stream; no browser viewport is created
  // until sandbox.ready arrives (handled by browser-viewport.js).
  function mountRequest(request) {
    const requestId = String(request.requestId || request.sandboxRequestId || '');
    if (!requestId || activeCards.has(requestId)) return;
    const card = createSandboxCard(request, api);
    activeCards.set(requestId, card);
    const parent = host();
    parent.append(card.el);
    try {
      parent.scrollTop = parent.scrollHeight;
    } catch { /* ignore */ }
  }
  // Legacy task-level `ask` flow (kept for compatibility only).
  onSandboxRequest((request) => mountRequest(request));
  // v3.2 tool-level flow: the backend broadcasts `sandbox.request` over WS
  // (control channel and/or session socket) when the agent calls a browser
  // tool. This is the default path in `sandboxMode:'auto'`.
  onSandboxEvent((event) => {
    if (!event || event.type !== 'sandbox.request') return;
    mountRequest(event);
  });
  // The app emits sandbox.release when a task finishes or the user switches
  // conversation: the transient approval card must not leak into the next view.
  onSandboxEvent((event) => {
    if (!event || event.type !== 'sandbox.release') return;
    for (const card of activeCards.values()) card.destroy();
    activeCards.clear();
  });
}
