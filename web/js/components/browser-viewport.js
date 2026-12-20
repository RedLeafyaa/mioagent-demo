/* ==========================================================================
   MioAgent v2 — inline browser card + expanded real-browser overlay
   v43: the inline view is a compact, secondary card (status + thumbnail +
   "打开浏览器"). The full screencast lives in a separate canvas and is only
   shown after the user opens the browser overlay. Both canvases receive each
   screencast frame so the thumbnail stays fresh.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';
import { createInputBridge } from './input-bridge.js';
import { getActiveSession } from '../state/store.js';
import { onSandboxEvent } from '../net/api-client.js';

const QUALITY_VALUE = { low: 35, normal: 70, high: 90 };
const QUALITY_LABEL_KEYS = {
  low: 'browser.quality.low',
  normal: 'browser.quality.mid',
  high: 'browser.quality.high',
};
const TAB_REFRESH_MS = 2500;

/**
 * v43: derive a human-readable host from the latest URL for the card status.
 * Returns '' when there is no usable http(s) URL yet.
 */
function hostFromUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.host || '';
  } catch {
    return '';
  }
}

/**
 * v73: update() runs on every store notification, but most text chips do not
 * change. Setting textContent to the same string still replaces the text node
 * in a real DOM, so guard the write.
 */
function setText(node, value) {
  if (node && node.textContent !== value) node.textContent = value;
}

function qualityPercent(quality) {
  if (!quality) return 70;
  if (quality.preset === 'custom') {
    const value = Number(quality.custom);
    return Number.isFinite(value) ? Math.min(100, Math.max(10, value)) : 70;
  }
  return QUALITY_VALUE[quality.preset] || 70;
}

export function createBrowserCard(ctx) {
  const stage = el('div', { class: 'browser-stage browser-expanded-only' });
  const canvas = el('canvas', { attrs: { 'aria-label': t('browser.canvasAria') } });
  const empty = el('div', { class: 'browser-empty' });
  const capture = el('input', {
    class: 'browser-capture',
    type: 'text',
    disabled: true,
    tabindex: '-1',
    attrs: {
      'aria-label': t('browser.keyboardAria'),
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
    },
  });

  const ownerChip = el('span', { class: 'hud-chip hud-chip--agent', text: t('browser.owner.agent') });
  const frameChip = el('span', { class: 'hud-chip hud-chip--muted', text: t('browser.frame.waiting') });
  const hintChip = el('span', { class: 'hud-chip', text: t('browser.hint.takeover') });
  const hudTL = el('div', { class: 'browser-hud browser-hud--tl' }, ownerChip);
  const hudBL = el('div', { class: 'browser-hud browser-hud--bl' }, frameChip);
  const hudBR = el('div', { class: 'browser-hud browser-hud--br' }, hintChip);
  for (const hud of [hudTL, hudBL, hudBR]) hud.hidden = true;

  stage.append(canvas, empty, hudTL, hudBL, hudBR, capture);

  // v43: compact thumbnail shown in the inline card. It never receives input;
  // it is a read-only preview of the most recent screencast frame.
  const cardStage = el(
    'div',
    { class: 'browser-card__thumb browser-inline-only', attrs: { 'aria-label': t('browser.previewAria') } },
  );
  const thumbCanvas = el('canvas', { attrs: { 'aria-label': t('browser.thumbAria') } });
  const thumbPlaceholder = el(
    'div',
    { class: 'browser-card__thumb-placeholder', text: t('browser.sub.waiting') },
  );
  cardStage.append(thumbCanvas, thumbPlaceholder);

  const livePill = el('span', { class: 'browser-card__live', text: t('browser.live'), hidden: true });
  const title = el('div', { class: 'browser-card__title' }, el('span', { text: t('browser.title') }), livePill);
  const sub = el('div', { class: 'browser-card__sub', text: t('browser.sub.notOpen') });
  const modeChip = el('span', { class: 'browser-card__mode', text: 'local-chrome', hidden: true });
  const closeBtn = el(
    'button',
    {
      class: 'browser-card__close browser-expanded-only',
      type: 'button',
      attrs: { 'aria-label': t('browser.collapseAria'), title: t('browser.collapse') },
      on: { click: () => ctx.actions.closeBrowser() },
    },
    svgIcon('chevron-down', 18),
  );
  const head = el(
    'div',
    { class: 'browser-card__head' },
    el('span', { class: 'browser-card__icon' }, svgIcon('globe', 18)),
    el('div', { class: 'browser-card__titles' }, title, sub),
    modeChip,
    closeBtn,
  );

  // address
  const addressInput = el('input', {
    class: 'browser-address__input',
    type: 'text',
    placeholder: 'https://…',
    attrs: {
      'aria-label': t('browser.addressAria'),
      autocomplete: 'off',
      spellcheck: 'false',
      inputmode: 'url',
    },
  });
  const goBtn = el(
    'button',
    { class: 'browser-address__go', type: 'submit', attrs: { 'aria-label': t('browser.goAria'), title: t('browser.go') } },
    svgIcon('arrow-up-right', 16),
  );
  const addressForm = el(
    'form',
    { class: 'browser-address', attrs: { 'aria-label': t('browser.addressFormAria') } },
    el('span', { class: 'browser-address__icon' }, svgIcon('globe', 15)),
    addressInput,
    goBtn,
  );
  addressForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = addressInput.value.trim();
    if (!value) return;
    ctx.actions.navigateBrowser(value);
  });

  // quality
  const qualityButtons = new Map();
  const qualitySeg = el('div', {
    class: 'browser-quality__seg',
    attrs: { role: 'radiogroup', 'aria-label': t('browser.qualityAria') },
  });
  for (const preset of ['low', 'normal', 'high']) {
    const button = el('button', {
      class: 'browser-quality__btn',
      type: 'button',
      text: t(QUALITY_LABEL_KEYS[preset] || QUALITY_LABEL_KEYS.normal),
      attrs: { role: 'radio', 'aria-checked': 'false' },
    });
    button.addEventListener('click', () => ctx.actions.setQuality(preset));
    qualityButtons.set(preset, button);
    qualitySeg.append(button);
  }
  const range = el('input', {
    class: 'browser-quality__range',
    type: 'range',
    min: '10',
    max: '100',
    step: '5',
    value: '70',
    attrs: { 'aria-label': t('browser.customQualityAria') },
  });
  range.addEventListener('input', () => {
    const value = Math.min(100, Math.max(10, Number(range.value) || 70));
    range.style.setProperty('--range-fill', `${value}%`);
    ctx.actions.setQuality('custom', value);
  });
  const qualityValue = el('span', { class: 'browser-quality__value', text: `${t('browser.quality.mid')} · 70%` });
  const quality = el(
    'div',
    { class: 'browser-quality' },
    el('span', { class: 'browser-quality__label' }, svgIcon('sliders', 14), el('span', { text: t('browser.quality') })),
    qualitySeg,
    range,
    qualityValue,
    el('span', {
      class: 'browser-quality__hint',
      text: t('browser.qualityHint'),
    }),
  );

  // session actions
  const cloneBtn = el(
    'button',
    {
      class: 'btn btn--secondary btn--sm',
      type: 'button',
      attrs: { title: t('browser.cloneTitle') },
      on: { click: () => ctx.actions.cloneSession() },
    },
    svgIcon('layers', 14),
    el('span', { text: t('browser.clone') }),
  );
  const switchSelect = el('select', {
    class: 'browser-actions__select',
    attrs: { 'aria-label': t('browser.switchAria') },
  });
  switchSelect.addEventListener('change', () => {
    const id = switchSelect.value;
    if (id) ctx.actions.switchSession(id);
  });
  const destroyBtn = el(
    'button',
    {
      class: 'btn btn--danger btn--sm',
      type: 'button',
      attrs: { title: t('browser.destroyTitle') },
      on: { click: () => ctx.actions.destroyActiveSession() },
    },
    svgIcon('trash', 14),
    el('span', { text: t('browser.destroy') }),
  );
  const controlLabel = el('span', { text: t('browser.takeover') });
  const controlBtn = el(
    'button',
    {
      class: 'btn btn--secondary btn--sm',
      type: 'button',
      attrs: { title: t('browser.controlTitle') },
      on: { click: () => ctx.actions.toggleControl() },
    },
    svgIcon('hand', 14),
    controlLabel,
  );
  const captureBtn = el(
    'button',
    {
      class: 'btn btn--secondary btn--sm',
      type: 'button',
      attrs: { title: t('browser.captureTitle') },
      on: { click: () => ctx.actions.captureScreenshot() },
    },
    svgIcon('camera', 14),
    el('span', { text: t('browser.capture') }),
  );
  const actions = el(
    'div',
    { class: 'browser-actions' },
    cloneBtn,
    switchSelect,
    destroyBtn,
    controlBtn,
    captureBtn,
  );
  const errorLine = el('p', { class: 'browser-card__error', hidden: true });

  // v3.2 tool-level sandbox: after the task ends the backend keeps the sandbox
  // warm for 10 minutes (sandbox.idle). Show a light hint with a manual reclaim
  // button; the card stays mounted until sandbox.release arrives.
  const idleText = el('span', { class: 'sandbox-idle__text', text: '' });
  const reclaimBtn = el(
    'button',
    {
      class: 'sandbox-idle__reclaim',
      type: 'button',
      attrs: { title: t('browser.reclaimTitle') },
      on: { click: () => ctx.actions.destroyActiveSession() },
    },
    el('span', { text: t('browser.reclaim') }),
  );
  const idleBanner = el(
    'div',
    { class: 'sandbox-idle', hidden: true, attrs: { role: 'status' } },
    svgIcon('clock', 14),
    idleText,
    reclaimBtn,
  );
  const controls = el(
    'div',
    { class: 'browser-card__controls browser-expanded-only' },
    addressForm,
    quality,
    actions,
    errorLine,
  );

  // v42-tabs: a real tab strip for the whole browser. One tab per CDP page
  // target; clicking a tab switches the live screencast to that page.
  const tabStrip = el('div', {
    class: 'browser-tabs__strip',
    attrs: { role: 'tablist', 'aria-label': t('browser.tabsAria') },
  });
  const newTabBtn = el(
    'button',
    {
      class: 'browser-tabs__new',
      type: 'button',
      attrs: { title: t('browser.newTab'), 'aria-label': t('browser.newTab') },
      on: { click: () => onNewTab() },
    },
    svgIcon('plus', 14),
  );
  const tabBar = el('div', { class: 'browser-tabs browser-expanded-only', hidden: true }, tabStrip, newTabBtn);

  const openLabel = el('span', { text: t('browser.open') });
  const openBtn = el(
    'button',
    {
      class: 'browser-open-btn',
      type: 'button',
      attrs: { 'aria-label': t('browser.open') },
      on: { click: () => ctx.actions.openBrowser() },
    },
    svgIcon('external-link', 17),
    openLabel,
  );
  const footer = el('div', { class: 'browser-card__footer browser-inline-only' }, openBtn);
  const note = el('p', {
    class: 'browser-card__note browser-expanded-only',
    text: t('browser.note'),
  });

  const root = el(
    'section',
    { class: 'browser-card sandbox-browser', attrs: { 'aria-label': t('browser.title') } },
    head,
    cardStage,
    controls,
    tabBar,
    stage,
    idleBanner,
    note,
    footer,
  );
  // v3.2: the browser is an on-demand sandbox resource. It stays unmounted
  // and invisible until sandbox.ready arrives — never a resident card.
  root.hidden = true;
  let sandboxReady = false;
  let sandboxRequestId = null;
  let lastReadyKey = '';

  function setIdle(event) {
    if (!sandboxReady) return; // ignore idle for a card that was never shown
    const ttlSec = Number(event && event.ttlSec);
    const minutes = Number.isFinite(ttlSec) && ttlSec > 0 ? Math.max(1, Math.round(ttlSec / 60)) : 10;
    idleText.textContent = t('browser.idle', { minutes });
    idleBanner.hidden = false;
  }

  function clearIdle() {
    idleBanner.hidden = true;
    idleText.textContent = '';
  }

  const offSandboxEvent = onSandboxEvent((event) => {
    if (!event || typeof event.type !== 'string') return;
    switch (event.type) {
      case 'sandbox.request': {
        // A new request supersedes any previous sandbox view.
        sandboxReady = false;
        clearIdle();
        sandboxRequestId = event.requestId || null;
        lastReadyKey = '';
        resetFrame();
        root.hidden = true;
        if (root.parentNode) root.parentNode.removeChild(root);
        break;
      }
      case 'sandbox.ready': {
        // Idempotent: the same event may arrive on both the control WS and the
        // per-session MirrorSocket. v65: the control wire is credential-free
        // (v64 P0-2), so key on requestId and ask the orchestrator to resolve
        // sessionId/token/wsPath through GET /api/mirror/sandbox/:requestId.
        const requestId = event.requestId || event.sandboxRequestId || null;
        const key = String(requestId || event.sessionId || event.taskId || '');
        if (sandboxReady && key && key === lastReadyKey) break;
        lastReadyKey = key;
        sandboxReady = true;
        sandboxRequestId = requestId;
        if (
          requestId
          && (!event.sessionId || !event.token)
          && ctx.actions
          && typeof ctx.actions.resolveSandboxReady === 'function'
        ) {
          try {
            void ctx.actions.resolveSandboxReady(requestId);
          } catch {
            /* the app shows a toast if credential resolution fails */
          }
        }
        clearIdle();
        resetFrame();
        root.hidden = false;
        const parent = document.getElementById('browser-slot') || document.getElementById('stream-slot');
        // v43: when expanded, app.js moves this same node into the overlay host;
        // never pull it back into the chat slot merely because sandbox.ready
        // arrived twice (the event is broadcast on multiple channels).
        const overlayHost = Boolean(
          root.parentNode && root.parentNode.classList &&
          root.parentNode.classList.contains('browser-overlay-host'),
        );
        if (parent && !overlayHost && root.parentNode !== parent) parent.append(root);
        break;
      }
      case 'sandbox.idle':
        // Keep the card mounted; just show the TTL hint + reclaim button.
        if (!sandboxReady) break;
        setIdle(event);
        break;
      case 'sandbox.denied':
      case 'sandbox.release':
        sandboxReady = false;
        clearIdle();
        if (event.requestId) sandboxRequestId = event.requestId;
        resetFrame();
        root.hidden = true;
        if (root.parentNode) root.parentNode.removeChild(root);
        break;
      default:
        break;
    }
  });

  createInputBridge({
    store: ctx.store,
    getSocket: ctx.getSocket,
    toast: ctx.toast,
    stage,
    canvas,
    capture,
  });

  let lastState = null;
  let lastSessionId = null;
  let lastEmptyKey = '';
  let lastOptionsKey = '';
  let lastAddress = '';
  let hasFrame = false;
  let decoding = false;
  let pendingFrame = null;
  let lastReportAt = 0;
  let lastFrameInfo = null;
  // v42-tabs state
  let tabs = [];
  let activeTargetId = '';
  let lastTabsKey = '';
  let lastTabRefreshAt = 0;
  let tabBusy = false;

  root.addEventListener('click', (event) => {
    if (!lastState || lastState.ui.browserExpanded) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('button, input, select, textarea, a, form')) return;
    // v43: the whole compact card (including the thumbnail) opens the full
    // browser; only interactive controls in the expanded overlay are excluded.
    ctx.actions.openBrowser();
  });

  function sessionFor(state) {
    return getActiveSession(state);
  }

  function emptyInfo(state, session) {
    if (state.demo) {
      return {
        icon: 'info',
        title: t('browser.demoTitle'),
        text: t('browser.demoText'),
        actions: [],
      };
    }
    if (state.ui.creatingSession) {
      return {
        icon: 'spinner',
        title: t('browser.creatingTitle'),
        text: t('browser.creatingText'),
        actions: [],
      };
    }
    if (state.connection === 'booting') {
      return {
        icon: 'spinner',
        title: t('browser.readingGatewayTitle'),
        text: t('browser.readingGatewayText'),
        actions: [],
      };
    }
    if (state.connection === 'offline') {
      return {
        icon: 'wifi-off',
        title: t('browser.offlineTitle'),
        text: state.healthError || t('browser.offlineText'),
        actions: [{ label: t('browser.recheck'), icon: 'refresh', onClick: () => ctx.actions.refreshAll() }],
      };
    }
    const health = state.health;
    if (health && (health.mode === 'local-fallback' || health.browserAvailable === false)) {
      return {
        icon: 'alert-triangle',
        title: t('browser.unavailableTitle'),
        text: t('browser.unavailableText', {
          mode: health.mode,
          reason: health.reason ? t('browser.reasonSuffix', { reason: health.reason }) : '',
        }),
        actions: [{ label: t('browser.recheck'), icon: 'refresh', onClick: () => ctx.actions.refreshAll() }],
      };
    }
    if (!session) {
      return {
        icon: 'globe',
        title: t('browser.notOpenTitle'),
        text: t('browser.notOpenText'),
        actions: [],
      };
    }
    if (session.status === 'closed') {
      return {
        icon: 'alert-triangle',
        title: t('browser.closedTitle'),
        text: t('browser.closedText'),
        actions: [{ label: t('browser.reopen'), icon: 'refresh', onClick: () => ctx.actions.cloneSession() }],
      };
    }
    if (state.ws.state === 'error') {
      return {
        icon: 'alert-triangle',
        title: t('browser.wsErrorTitle'),
        text: state.ws.error || t('browser.wsErrorText'),
        actions: [{ label: t('browser.reconnect'), icon: 'refresh', onClick: () => ctx.actions.reconnectSocket() }],
      };
    }
    if (state.ws.state === 'connecting' || state.ws.state === 'reconnecting' || state.ws.state === 'idle') {
      return {
        icon: 'spinner',
        title: t('browser.connectingTitle'),
        text: t('browser.connectingText', { sessionId: session.sessionId }),
        actions: [],
      };
    }
    if (!hasFrame) {
      return {
        icon: 'spinner',
        title: t('browser.waitingFrameTitle'),
        text: t('browser.waitingFrameText'),
        actions: [],
      };
    }
    return null;
  }

  function renderEmpty(info) {
    clear(empty);
    if (!info) {
      empty.hidden = true;
      return;
    }
    const icon =
      info.icon === 'spinner'
        ? el('span', { class: 'spinner' })
        : svgIcon(info.icon || 'globe', 21);
    const actionButtons = (info.actions || []).map((action) =>
      el(
        'button',
        {
          class: 'btn btn--secondary btn--sm',
          type: 'button',
          on: { click: action.onClick },
        },
        action.icon ? svgIcon(action.icon, 14) : null,
        el('span', { text: action.label }),
      ),
    );
    const children = [
      el('div', { class: 'browser-empty__icon' }, icon),
      el('div', { class: 'browser-empty__title', text: info.title }),
      el('div', { class: 'browser-empty__text', text: info.text }),
    ];
    if (actionButtons.length) {
      children.push(el('div', { class: 'browser-empty__actions' }, actionButtons));
    }
    empty.replaceChildren(...children);
    empty.hidden = false;
  }

  // ---- v42-tabs: whole-browser tab strip --------------------------------
  function currentSession() {
    const state = ctx.store.getState();
    return getActiveSession(state);
  }

  function reconnectSocketDeferred() {
    // Let the old MirrorSocket finish its close handshake server-side before
    // opening a new one; otherwise the gateway sees SESSION_BUSY (clients>0).
    setTimeout(() => {
      if (typeof ctx.actions.reconnectSocket === 'function') ctx.actions.reconnectSocket();
    }, 250);
  }

  function tabsKey(list, activeId) {
    return JSON.stringify({
      a: activeId,
      t: list.map((tab) => [tab.id, tab.title, tab.url, tab.active]),
    });
  }

  function renderTabs() {
    clear(tabStrip);
    for (const tab of tabs) {
      const isActive = tab.id === activeTargetId;
      const item = el(
        'div',
        { class: 'browser-tabs__tab' + (isActive ? ' is-active' : ''), attrs: { role: 'presentation' } },
      );
      const select = el(
        'button',
        {
          class: 'browser-tabs__select',
          type: 'button',
          attrs: {
            role: 'tab',
            'aria-selected': isActive ? 'true' : 'false',
            title: `${tab.title || ''}\n${tab.url || ''}`.trim().slice(0, 400),
          },
          on: { click: () => onActivateTab(tab.id) },
        },
        el('span', { class: 'browser-tabs__favicon' }, svgIcon('globe', 13)),
        el('span', { class: 'browser-tabs__label', text: tab.title || tab.url || t('browser.tab.untitled') }),
      );
      const close = el(
        'button',
        {
          class: 'browser-tabs__close',
          type: 'button',
          attrs: {
            title: t('browser.tab.close'),
            'aria-label': t('browser.tab.closeAria', { title: tab.title || '' }),
          },
          on: {
            click: (event) => {
              event.preventDefault();
              event.stopPropagation();
              onCloseTab(tab.id);
            },
          },
        },
        svgIcon('x', 12),
      );
      item.append(select, close);
      tabStrip.append(item);
    }
    newTabBtn.disabled = tabBusy;
  }

  async function refreshTabs(force) {
    const session = currentSession();
    if (!sandboxReady || !session || !session.token) {
      tabBar.hidden = true;
      return;
    }
    const now = performance.now();
    if (!force && now - lastTabRefreshAt < TAB_REFRESH_MS) return;
    if (tabBusy) return;
    lastTabRefreshAt = now;
    tabBusy = true;
    try {
      const result = await ctx.api.listTabs(session.sessionId, session.token);
      if (result && result.ok) {
        tabs = Array.isArray(result.tabs) ? result.tabs : [];
        activeTargetId = String(result.activeId || '') ||
          (tabs.find((tab) => tab.active) || {}).id || '';
      }
    } catch {
      // transient tab-list failure: keep the previous strip rather than flashing
    } finally {
      tabBusy = false;
    }
    const key = tabsKey(tabs, activeTargetId);
    if (key !== lastTabsKey) {
      lastTabsKey = key;
      renderTabs();
    }
    tabBar.hidden = false;
  }

  async function onActivateTab(targetId) {
    if (!targetId || targetId === activeTargetId || tabBusy) return;
    const session = currentSession();
    if (!session || !session.token) return;
    tabBusy = true;
    newTabBtn.disabled = true;
    try {
      const result = await ctx.api.activateTab(session.sessionId, targetId, session.token);
      if (!result || !result.ok) throw new Error((result && result.message) || t('browser.tab.activateFailedShort'));
      tabs = Array.isArray(result.tabs) ? result.tabs : tabs;
      activeTargetId = targetId;
      lastTabsKey = '';
      renderTabs();
      resetFrame();
      // The live screencast is bound to one CDP target at connect time. Reconnect
      // so it attaches to the newly activated tab (server remembers the choice).
      reconnectSocketDeferred();
    } catch (error) {
      if (typeof ctx.toast === 'function') {
        ctx.toast(t('browser.tab.activateFailed', {
          detail: error && error.message ? error.message : t('common.unknownError'),
        }), 'error');
      }
    } finally {
      tabBusy = false;
      newTabBtn.disabled = false;
    }
  }

  async function onNewTab() {
    if (tabBusy) return;
    const session = currentSession();
    if (!session || !session.token) return;
    tabBusy = true;
    newTabBtn.disabled = true;
    try {
      const result = await ctx.api.createTab(session.sessionId, 'about:blank', session.token);
      if (!result || !result.ok) throw new Error((result && result.message) || t('browser.tab.createFailedShort'));
      tabs = Array.isArray(result.tabs) ? result.tabs : tabs;
      activeTargetId = String(result.activeId || activeTargetId);
      lastTabsKey = '';
      renderTabs();
      resetFrame();
      reconnectSocketDeferred();
    } catch (error) {
      if (typeof ctx.toast === 'function') {
        ctx.toast(t('browser.tab.createFailed', {
          detail: error && error.message ? error.message : t('common.unknownError'),
        }), 'error');
      }
    } finally {
      tabBusy = false;
      newTabBtn.disabled = false;
    }
  }

  async function onCloseTab(targetId) {
    if (!targetId || tabBusy) return;
    const session = currentSession();
    if (!session || !session.token) return;
    tabBusy = true;
    try {
      const result = await ctx.api.closeTab(session.sessionId, targetId, session.token);
      if (!result || !result.ok) throw new Error((result && result.message) || t('browser.tab.closeFailedShort'));
      tabs = Array.isArray(result.tabs) ? result.tabs : tabs.filter((tab) => tab.id !== targetId);
      const closingActive = targetId === activeTargetId;
      activeTargetId = String(result.activeId || activeTargetId);
      lastTabsKey = '';
      renderTabs();
      if (closingActive) {
        resetFrame();
        reconnectSocketDeferred();
      }
    } catch (error) {
      if (typeof ctx.toast === 'function') {
        ctx.toast(t('browser.tab.closeFailed', {
          detail: error && error.message ? error.message : t('common.unknownError'),
        }), 'error');
      }
    } finally {
      tabBusy = false;
    }
  }

  const tabTimer = setInterval(() => {
    if (sandboxReady && (typeof document === 'undefined' || !document.hidden)) {
      void refreshTabs(false);
    }
  }, TAB_REFRESH_MS);
  if (tabTimer.unref) tabTimer.unref();

  function update(state) {
    lastState = state;
    if (!sandboxReady) {
      root.hidden = true;
      return;
    }
    root.hidden = false;
    const session = sessionFor(state);
    const expanded = Boolean(state.ui.browserExpanded);
    root.classList.toggle('is-expanded', expanded);

    if ((state.activeSessionId || null) !== lastSessionId) {
      lastSessionId = state.activeSessionId || null;
      tabs = [];
      activeTargetId = '';
      lastTabsKey = '';
      hasFrame = false;
      lastFrameInfo = null;
      stage.classList.remove('has-frame');
      cardStage.classList.remove('has-frame');
      for (const hud of [hudTL, hudBL, hudBR]) hud.hidden = true;
      try {
        canvas.width = 0;
        canvas.height = 0;
        thumbCanvas.width = 0;
        thumbCanvas.height = 0;
      } catch {
        /* ignore */
      }
    }

    const hasAnyFrame = hasFrame;
    stage.classList.toggle('has-frame', hasAnyFrame);
    cardStage.classList.toggle('has-frame', hasAnyFrame);
    thumbPlaceholder.hidden = hasAnyFrame;

    // header
    const health = state.health;
    const runtime = (session && session.runtime) || (health && health.mode) || '';
    modeChip.hidden = !runtime || runtime === 'local-fallback';
    if (runtime) setText(modeChip, runtime);
    livePill.hidden = !(session && state.ws.state === 'open' && hasAnyFrame);

    // v43: Muse-like status — wait → browsing host → done. The text is the
    // secondary line of the compact card, not a full browser control header.
    let subText = t('browser.sub.waiting');
    if (state.connection === 'offline') subText = t('browser.sub.offline');
    else if (health && (health.mode === 'local-fallback' || health.browserAvailable === false) && !session) {
      subText = t('browser.sub.unavailable');
    } else if (session && session.status === 'closed') subText = t('browser.sub.ended');
    else if (session) {
      const activeTab =
        tabs.find((tab) => tab.id === activeTargetId) || tabs.find((tab) => tab.active) || tabs[0];
      const host = hostFromUrl(state.lastUrl) || (activeTab ? hostFromUrl(activeTab.url) : '');
      const running =
        state.ui.sending ||
        ['planning', 'browsing', 'awaiting_approval'].includes(state.agentPhase);
      if (host) {
        subText = running
          ? t('browser.sub.browsing', { host })
          : t('browser.sub.doneHost', { host });
      } else if (running) subText = t('browser.sub.browsingPreparing');
      else subText = hasAnyFrame ? t('browser.sub.done') : t('browser.sub.waiting');
    }
    if (sub.textContent !== subText) sub.textContent = subText;
    if (thumbPlaceholder.textContent !== subText) thumbPlaceholder.textContent = subText;

    // controls
    addressInput.disabled = !session || state.connection !== 'online';
    goBtn.disabled = !session || state.connection !== 'online' || state.ui.navigatePending;
    if (document.activeElement !== addressInput) {
      const nextAddress = state.lastUrl || '';
      if (nextAddress !== lastAddress) {
        addressInput.value = nextAddress;
        lastAddress = nextAddress;
      }
    }

    const qualityDisabled = !session || state.ws.state !== 'open';
    const currentPreset = state.quality ? state.quality.preset : 'normal';
    for (const [preset, button] of qualityButtons) {
      const checked = String(preset === currentPreset);
      if (button.getAttribute('aria-checked') !== checked) {
        button.setAttribute('aria-checked', checked);
      }
      button.disabled = qualityDisabled;
    }
    const percent = qualityPercent(state.quality);
    if (document.activeElement !== range) {
      range.value = String(percent);
    }
    range.disabled = qualityDisabled;
    range.style.setProperty('--range-fill', `${percent}%`);
    const presetLabel = currentPreset === 'custom'
      ? t('browser.quality.custom')
      : currentPreset === 'low'
        ? t('browser.quality.low')
        : currentPreset === 'high'
          ? t('browser.quality.high')
          : t('browser.quality.mid');
    setText(qualityValue, `${presetLabel} · ${percent}%`);

    const browserUnavailable = Boolean(health && health.browserAvailable === false);
    cloneBtn.disabled = Boolean(
      state.ui.creatingSession ||
        state.connection !== 'online' ||
        browserUnavailable,
    );
    destroyBtn.disabled = !session || state.ui.destroying;
    setText(
      controlLabel,
      state.ui.controlPending
        ? t('browser.control.pending')
        : state.owner === 'human'
          ? t('browser.control.return')
          : t('browser.takeover'),
    );
    controlBtn.disabled = !session || state.ui.controlPending || state.connection !== 'online';
    captureBtn.disabled = !session || !hasAnyFrame || state.ui.capturePending;

    const optionsKey = [
      state.activeSessionId || '',
      state.localSessions.map((item) => `${item.sessionId}:${item.label || ''}:${item.status || ''}`).join('|'),
    ].join('|');
    if (optionsKey !== lastOptionsKey) {
      lastOptionsKey = optionsKey;
      clear(switchSelect);
      if (!state.localSessions.length) {
        switchSelect.append(el('option', { value: '', text: t('browser.noSessions') }));
      } else {
        for (const item of state.localSessions) {
          const suffix = item.sessionId === state.activeSessionId ? t('browser.session.currentSuffix') : '';
          switchSelect.append(
            el('option', {
              value: item.sessionId,
              text: `${item.label || item.sessionId}${suffix}`,
            }),
          );
        }
      }
      switchSelect.value = state.activeSessionId || '';
    } else if (switchSelect.value !== (state.activeSessionId || '')) {
      switchSelect.value = state.activeSessionId || '';
    }
    switchSelect.disabled = state.localSessions.length < 2 || state.ui.switching || state.connection !== 'online';

    errorLine.hidden = !state.ui.browserError;
    setText(errorLine, state.ui.browserError || '');

    const openDisabled = Boolean(
      state.ui.creatingSession ||
        state.connection !== 'online' ||
        (!session && browserUnavailable),
    );
    openBtn.disabled = openDisabled;
    setText(openLabel, state.ui.creatingSession ? t('browser.opening') : t('browser.open'));

    // hud
    for (const hud of [hudTL, hudBL, hudBR]) hud.hidden = !hasAnyFrame;
    setText(ownerChip, state.owner === 'human' ? t('browser.owner.human') : t('browser.owner.agent'));
    ownerChip.classList.toggle('hud-chip--agent', state.owner !== 'human');
    ownerChip.classList.toggle('hud-chip--human', state.owner === 'human');
    if (hasAnyFrame) {
      const info = state.frame && state.frame.seq ? state.frame : lastFrameInfo;
      if (info && info.width && info.height) {
        setText(frameChip, `${info.width}×${info.height} · #${info.seq || info.frameSeq || 0}`);
      } else {
        setText(frameChip, t('browser.frame.waiting'));
      }
    }
    setText(hintChip, state.owner === 'human' ? t('browser.hint.human') : t('browser.hint.takeover'));

    // empty state
    const info = hasAnyFrame ? null : emptyInfo(state, session);
    const key = info
      ? [
          info.icon,
          info.title,
          info.text,
          (info.actions || []).map((action) => action.label).join(','),
          state.ui.browserError || '',
        ].join('|')
      : 'frame';
    if (key !== lastEmptyKey) {
      lastEmptyKey = key;
      renderEmpty(info);
    } else if (empty.hidden === hasAnyFrame) {
      empty.hidden = hasAnyFrame;
    }
    // v42-tabs: keep the tab strip in sync with the real browser's target set.
    if (expanded) void refreshTabs(false);
    else tabBar.hidden = true;
  }

  function handleFrame(frame) {
    if (!sandboxReady) return;
    if (!frame || !frame.blob) return;
    if (decoding) {
      pendingFrame = frame;
      return;
    }
    decoding = true;
    (async () => {
      try {
        const bitmap = await createImageBitmap(frame.blob);
        const width = Math.max(1, Number(frame.width) || bitmap.width);
        const height = Math.max(1, Number(frame.height) || bitmap.height);
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        const context = canvas.getContext('2d', { alpha: false });
        if (context) {
          context.drawImage(bitmap, 0, 0, width, height);
        }
        // v43: keep the compact thumbnail in sync. Its internal resolution is
        // capped so a huge screencast does not waste memory in the chat view.
        const thumbRatio = Math.min(1, 480 / Math.max(width, height));
        const thumbWidth = Math.max(1, Math.round(width * thumbRatio));
        const thumbHeight = Math.max(1, Math.round(height * thumbRatio));
        if (thumbCanvas.width !== thumbWidth || thumbCanvas.height !== thumbHeight) {
          thumbCanvas.width = thumbWidth;
          thumbCanvas.height = thumbHeight;
        }
        const thumbContext = thumbCanvas.getContext('2d', { alpha: false });
        if (thumbContext) {
          thumbContext.drawImage(bitmap, 0, 0, thumbWidth, thumbHeight);
        }
        bitmap.close();
        hasFrame = true;
        lastFrameInfo = {
          width,
          height,
          seq: Number(frame.frameSeq) || 0,
          frameSeq: Number(frame.frameSeq) || 0,
        };
        stage.classList.add('has-frame');
        cardStage.classList.add('has-frame');
        thumbPlaceholder.hidden = true;
        empty.hidden = true;
        for (const hud of [hudTL, hudBL, hudBR]) hud.hidden = false;
        frameChip.textContent = `${width}×${height} · #${lastFrameInfo.seq}`;
        const now = performance.now();
        if (now - lastReportAt > 350) {
          lastReportAt = now;
          if (typeof ctx.actions.reportFrame === 'function') {
            ctx.actions.reportFrame({
              sessionId: lastState ? lastState.activeSessionId : null,
              width,
              height,
              seq: lastFrameInfo.seq,
              frameSeq: lastFrameInfo.seq,
              tsMs: frame.tsMs || 0,
              byteLength: frame.byteLength || 0,
            });
          }
        }
      } catch (error) {
        if (typeof ctx.toast === 'function') {
          ctx.toast(t('browser.decodeFailed', {
            detail: error && error.message ? error.message : t('common.unknownError'),
          }), 'error');
        }
      } finally {
        decoding = false;
        if (pendingFrame) {
          const next = pendingFrame;
          pendingFrame = null;
          handleFrame(next);
        }
      }
    })();
  }

  function captureFrame() {
    if (!hasFrame) return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        canvas.toBlob(
          (blob) => resolve(blob || null),
          'image/jpeg',
          0.92,
        );
      } catch {
        resolve(null);
      }
    });
  }

  function focusCapture() {
    if (!hasFrame || !capture || capture.disabled) return;
    try {
      capture.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }

  function resetFrame() {
    hasFrame = false;
    lastFrameInfo = null;
    if (typeof clearIdle === 'function') clearIdle();
    stage.classList.remove('has-frame');
    cardStage.classList.remove('has-frame');
    thumbPlaceholder.hidden = false;
  }

  function destroy() {
    try { offSandboxEvent(); } catch { /* ignore */ }
    try { clearInterval(tabTimer); } catch { /* ignore */ }
    if (root.parentNode) root.parentNode.removeChild(root);
  }

  return { el: root, update, handleFrame, captureFrame, focusCapture, resetFrame, destroy };
}
