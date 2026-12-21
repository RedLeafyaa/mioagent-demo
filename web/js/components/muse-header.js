/* ==========================================================================
   MioAgent v3.2 — top header
   Desktop: session title (left) + compact status pill (center) + actions.
   Mobile: aligned MioAgent avatar + status; no overlapping capsule.
   v76 — status/label text resolves through ../i18n.js.
   ========================================================================== */

import { el, svgIcon, clear } from '../utils/dom.js';
import { t } from '../i18n.js';

const APPEARANCE_KEY = 'mio_v3_appearance';
function readAppearance() {
  try {
    return localStorage.getItem(APPEARANCE_KEY) === 'night' ? 'night' : 'day';
  } catch {
    return 'day';
  }
}
function applyAppearance(mode) {
  const next = mode === 'night' ? 'night' : 'day';
  document.documentElement.dataset.appearance = next;
  try {
    localStorage.setItem(APPEARANCE_KEY, next);
  } catch {
    /* ignore */
  }
  return next;
}
applyAppearance(readAppearance());

const PHASE = {
  idle: { labelKey: 'header.idle', variant: 'idle' },
  planning: { labelKey: 'header.planning', variant: 'blue' },
  browsing: { labelKey: 'header.browsing', variant: 'blue' },
  awaiting_approval: { labelKey: 'header.awaitingApproval', variant: 'amber' },
  human_control: { labelKey: 'header.humanControl', variant: 'amber' },
  done: { labelKey: 'header.done', variant: 'green' },
  error: { labelKey: 'header.error', variant: 'red' },
};

// app.js stores a few human phase labels in Chinese state; map the known ones
// so the English header never shows stale Chinese copy.
const PHASE_LABEL_KEYS = {
  'MioAgent 正在回复': 'header.phase.planning',
  '正在取消': 'header.phase.cancelling',
  '等待你的确认': 'header.phase.awaiting',
  '等待批准': 'header.phase.waitingApproval',
  '已停止': 'header.phase.stopped',
  '任务已结束': 'header.phase.ended',
  '取消失败，任务仍在运行': 'header.phase.cancelFailed',
};

function phaseLabelFor(state, phase) {
  const raw = state.phaseLabel || '';
  if (raw && PHASE_LABEL_KEYS[raw]) return t(PHASE_LABEL_KEYS[raw]);
  if (raw) return raw;
  return t(phase.labelKey);
}

/** v3.2 status: grounded in real connection / model / browser state. */
export function museStatus(state) {
  if (state.ui && state.ui.creatingSession) {
    return {
      label: t('header.preparingBrowser'),
      variant: 'blue',
      title: t('header.title.preparingBrowser'),
    };
  }
  if (state.ui && (state.ui.sending || state.ui.loadingIdeaId)) {
    return { label: t('header.planning'), variant: 'blue', title: t('header.title.replying') };
  }
  if (state.connection === 'booting') {
    return { label: t('header.connecting'), variant: 'idle', title: t('header.title.connecting') };
  }
  if (state.connection === 'offline') {
    return {
      label: t('header.error'),
      variant: 'red',
      title: state.healthError || t('header.title.offline'),
    };
  }
  const health = state.health;
  if (health && (health.mode === 'local-fallback' || health.browserAvailable === false)) {
    return {
      label: t('header.browserUnavailable'),
      variant: 'red',
      title: health.reason || t('header.title.browserUnavailable'),
    };
  }
  const pending = state.approvals.some((approval) => approval.status === 'pending');
  if (pending) {
    return {
      label: t('header.awaitingApproval'),
      variant: 'amber',
      title: t('header.title.awaitingApproval'),
    };
  }
  const active = state.activeSessionId
    ? state.localSessions.find((session) => session.sessionId === state.activeSessionId)
    : null;
  if (active) {
    if (state.ws.state === 'error') {
      return {
        label: t('header.error'),
        variant: 'red',
        title: state.ws.error || t('header.title.wsError'),
      };
    }
    if (state.ws.state === 'connecting' || state.ws.state === 'reconnecting') {
      return {
        label: t('header.connectingBrowser'),
        variant: 'blue',
        title: t('header.title.connectingBrowser'),
      };
    }
    if (state.owner === 'human') {
      return {
        label: t('header.humanControl'),
        variant: 'amber',
        title: t('header.title.humanControl'),
      };
    }
  }
  // A live, connected browser session with no active task reads as connected.
  if (active && state.ws.state === 'open' && (state.agentPhase === 'idle' || state.agentPhase === 'done')) {
    return {
      label: t('header.connected'),
      variant: 'green',
      title: t('header.title.connected'),
    };
  }
  const phase = PHASE[state.agentPhase] || PHASE.idle;
  const label = phaseLabelFor(state, phase);
  return {
    label,
    variant: phase.variant,
    title: `${label} · ${health ? health.mode : 'unknown'}`,
  };
}

export function createMuseHeader(ctx) {
  // Mobile: compact aligned avatar + status (single row, no overlap).
  const avatar = el('img', {
    class: 'muse-status__avatar',
    src: './assets/mio-avatar.svg',
    alt: '',
    attrs: { 'aria-hidden': 'true', draggable: 'false' },
  });
  const dot = el('span', {
    class: 'status-dot',
    attrs: { 'aria-hidden': 'true' },
  });
  const phaseNode = el('span', { class: 'muse-status__phase', text: t('header.idle') });
  const capsule = el('span', { class: 'muse-status__capsule' }, dot, phaseNode);
  const statusBtn = el(
    'button',
    {
      class: 'muse-status',
      type: 'button',
      attrs: { 'aria-label': t('header.openActivity') },
      on: { click: () => ctx.actions.openActivity() },
    },
    avatar,
    capsule,
  );

  const menuBtn = el(
    'button',
    {
      class: 'round-btn round-btn--menu',
      type: 'button',
      attrs: { 'aria-label': t('header.openMenu'), title: t('header.menu') },
      on: { click: () => ctx.actions.openDrawer() },
    },
    svgIcon('equals', 19),
  );

  const moreBtn = el(
    'button',
    {
      class: 'round-btn round-btn--more',
      type: 'button',
      attrs: { 'aria-label': t('header.moreOptions'), title: t('header.more') },
      on: { click: () => ctx.actions.openMoreMenu() },
    },
    svgIcon('more-horizontal', 19),
  );

  // Desktop header: title pill (left), status (center), actions (right).
  const titleLabel = el('span', { class: 'chat-pill__title', text: t('header.mainConversation') });
  const titlePill = el(
    'button',
    {
      class: 'chat-pill chat-pill--menu',
      type: 'button',
      attrs: { 'aria-label': t('header.conversationTitle') },
      on: { click: () => ctx.actions.openDrawer() },
    },
    svgIcon('message', 15),
    titleLabel,
  );
  // v86 — header search entry. Lives in the desktop action cluster so the
  // existing responsive rules hide it on narrow / mobile viewports (the rail
  // and drawer keep their own search entry there).
  const searchPill = el(
    'button',
    {
      class: 'chat-pill chat-pill--search',
      type: 'button',
      attrs: { 'aria-label': t('search.open'), title: t('search.open') },
      on: {
        click: () => {
          if (ctx.actions && typeof ctx.actions.openSearchPalette === 'function') {
            ctx.actions.openSearchPalette();
          } else if (ctx.actions && typeof ctx.actions.openDrawerSearch === 'function') {
            ctx.actions.openDrawerSearch();
          }
        },
      },
    },
    svgIcon('search', 15),
    el('span', { text: t('search.open') }),
  );
  const activityPill = el(
    'button',
    {
      class: 'chat-pill',
      type: 'button',
      attrs: { 'aria-label': t('header.activityTasks'), title: t('header.activityTasks') },
      on: { click: () => ctx.actions.openActivity() },
    },
    svgIcon('panel-right', 15),
    el('span', { text: t('header.activity') }),
  );
  const newPill = el(
    'button',
    {
      class: 'chat-pill',
      type: 'button',
      attrs: { 'aria-label': t('header.newConversation'), title: t('header.newConversation') },
      on: { click: () => ctx.actions.newConversation() },
    },
    svgIcon('plus', 15),
    el('span', { text: t('header.newConversation') }),
  );
  const desktopStatus = el('span', { class: 'desktop-status' });
  const desktopStatusDot = el('span', { class: 'status-dot' });
  const desktopStatusText = el('span', { text: t('header.idle') });
  desktopStatus.append(desktopStatusDot, desktopStatusText);

  const themeBtn = el('button', {
    class: 'chat-pill chat-pill--theme',
    type: 'button',
    dataset: { test: 'toggle-theme' },
    on: {
      click: () => {
        const next = document.documentElement.dataset.appearance === 'night' ? 'day' : 'night';
        applyAppearance(next);
        syncThemeBtn();
      },
    },
  });
  function syncThemeBtn() {
    const isNight = document.documentElement.dataset.appearance === 'night';
    const label = isNight ? '纸感' : '暮色';
    const title = isNight ? '切换为温润纸感（日间）' : '切换为柔暮书斋（夜间）';
    clear(themeBtn);
    themeBtn.append(svgIcon(isNight ? 'sun' : 'moon', 15), el('span', { text: label }));
    themeBtn.setAttribute('aria-label', title);
    themeBtn.setAttribute('title', title);
  }
  syncThemeBtn();

  const inner = el(
    'div',
    { class: 'muse-header__inner' },
    el('div', { class: 'desktop-chat-actions desktop-chat-actions--left' }, titlePill),
    statusBtn,
    desktopStatus,
    el('div', { class: 'desktop-chat-actions' }, themeBtn, searchPill, activityPill, newPill),
    menuBtn,
    moreBtn,
  );
  const root = el('header', { class: 'muse-header' }, inner);

  let lastStatusKey = '';
  let lastName = '';

  function update(state) {
    const status = museStatus(state);
    const key = `${status.label}|${status.variant}|${status.title}`;
    if (key !== lastStatusKey) {
      phaseNode.textContent = status.label;
      desktopStatusText.textContent = status.label;
      desktopStatus.className = `desktop-status is-${status.variant}`;
      statusBtn.className = `muse-status is-${status.variant}`;
      statusBtn.title = status.title;
      statusBtn.setAttribute(
        'aria-label',
        t('header.openActivityStatus', { status: status.label }),
      );
      lastStatusKey = key;
    }

    const title = String(state.conversationTitle || t('header.mainConversation')).slice(0, 40);
    if (titleLabel.textContent !== title) titleLabel.textContent = title;
  }

  return { el: root, update };
}
