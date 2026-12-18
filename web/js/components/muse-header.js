/* ==========================================================================
   MioAgent v3.2 — top header
   Desktop: session title (left) + compact status pill (center) + actions.
   Mobile: aligned MioAgent avatar + status; no overlapping capsule.
   ========================================================================== */

import { el, svgIcon } from '../utils/dom.js';

const PHASE = {
  idle: { label: '空闲中', variant: 'idle' },
  planning: { label: '正在回复', variant: 'blue' },
  browsing: { label: '浏览网页中', variant: 'blue' },
  awaiting_approval: { label: '等待你的确认', variant: 'amber' },
  human_control: { label: '你正在接管', variant: 'amber' },
  done: { label: '已完成', variant: 'green' },
  error: { label: '连接错误', variant: 'red' },
};

/** v3.2 status: grounded in real connection / model / browser state. */
export function museStatus(state) {
  if (state.ui && state.ui.creatingSession) {
    return { label: '准备浏览器中…', variant: 'blue', title: '正在建立真实的浏览器会话。' };
  }
  if (state.ui && (state.ui.sending || state.ui.loadingIdeaId)) {
    return { label: '正在回复', variant: 'blue', title: '正在处理你的请求。' };
  }
  if (state.connection === 'booting') {
    return { label: '连接中', variant: 'idle', title: '正在读取 mirror-gateway 状态。' };
  }
  if (state.connection === 'offline') {
    return { label: '连接错误', variant: 'red', title: state.healthError || '无法连接 gateway。' };
  }
  const health = state.health;
  if (health && (health.mode === 'local-fallback' || health.browserAvailable === false)) {
    return {
      label: '浏览器不可用',
      variant: 'red',
      title: health.reason || '当前没有可用的浏览器执行环境。',
    };
  }
  const pending = state.approvals.some((approval) => approval.status === 'pending');
  if (pending) {
    return { label: '等待你的确认', variant: 'amber', title: 'Sentinel 需要你的审批。' };
  }
  const active = state.activeSessionId
    ? state.localSessions.find((session) => session.sessionId === state.activeSessionId)
    : null;
  if (active) {
    if (state.ws.state === 'error') {
      return { label: '连接错误', variant: 'red', title: state.ws.error || '实时画面连接异常。' };
    }
    if (state.ws.state === 'connecting' || state.ws.state === 'reconnecting') {
      return { label: '连接浏览器…', variant: 'blue', title: '正在连接实时浏览器画面。' };
    }
    if (state.owner === 'human') {
      return { label: '你正在接管', variant: 'amber', title: '你正在控制浏览器。' };
    }
  }
  // A live, connected browser session with no active task reads as 已连接.
  if (active && state.ws.state === 'open' && (state.agentPhase === 'idle' || state.agentPhase === 'done')) {
    return { label: '已连接', variant: 'green', title: '实时浏览器连接已建立。' };
  }
  const phase = PHASE[state.agentPhase] || PHASE.idle;
  const label = state.phaseLabel || phase.label;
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
  const phaseNode = el('span', { class: 'muse-status__phase', text: '空闲中' });
  const capsule = el('span', { class: 'muse-status__capsule' }, dot, phaseNode);
  const statusBtn = el(
    'button',
    {
      class: 'muse-status',
      type: 'button',
      attrs: { 'aria-label': '打开活动与任务' },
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
      attrs: { 'aria-label': '打开菜单', title: '菜单' },
      on: { click: () => ctx.actions.openDrawer() },
    },
    svgIcon('equals', 19),
  );

  const moreBtn = el(
    'button',
    {
      class: 'round-btn round-btn--more',
      type: 'button',
      attrs: { 'aria-label': '更多选项', title: '更多' },
      on: { click: () => ctx.actions.openMoreMenu() },
    },
    svgIcon('more-horizontal', 19),
  );

  // Desktop header: title pill (left), status (center), actions (right).
  const titleLabel = el('span', { class: 'chat-pill__title', text: '主会话' });
  const titlePill = el(
    'button',
    {
      class: 'chat-pill chat-pill--menu',
      type: 'button',
      attrs: { 'aria-label': '对话标题' },
      on: { click: () => ctx.actions.openDrawer() },
    },
    svgIcon('message', 15),
    titleLabel,
  );
  const activityPill = el(
    'button',
    {
      class: 'chat-pill',
      type: 'button',
      attrs: { 'aria-label': '活动与任务', title: '活动与任务' },
      on: { click: () => ctx.actions.openActivity() },
    },
    svgIcon('panel-right', 15),
    el('span', { text: '活动' }),
  );
  const newPill = el(
    'button',
    {
      class: 'chat-pill',
      type: 'button',
      attrs: { 'aria-label': '新建会话', title: '新建会话' },
      on: { click: () => ctx.actions.newConversation() },
    },
    svgIcon('plus', 15),
    el('span', { text: '新建会话' }),
  );
  const desktopStatus = el('span', { class: 'desktop-status' });
  const desktopStatusDot = el('span', { class: 'status-dot' });
  const desktopStatusText = el('span', { text: '空闲中' });
  desktopStatus.append(desktopStatusDot, desktopStatusText);

  const inner = el(
    'div',
    { class: 'muse-header__inner' },
    el('div', { class: 'desktop-chat-actions desktop-chat-actions--left' }, titlePill),
    statusBtn,
    desktopStatus,
    el('div', { class: 'desktop-chat-actions' }, activityPill, newPill),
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
      statusBtn.setAttribute('aria-label', `打开活动与任务，当前状态：${status.label}`);
      lastStatusKey = key;
    }

    const title = String(state.conversationTitle || '主会话').slice(0, 40);
    if (titleLabel.textContent !== title) titleLabel.textContent = title;
  }

  return { el: root, update };
}
