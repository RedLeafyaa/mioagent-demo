/* ==========================================================================
   MioAgent v2 — activity & tasks page (full-screen, no bottom nav)
   ========================================================================== */

import { el, clear, svgIcon, formatRelative, formatClock } from '../utils/dom.js';

const SEGMENTS = [
  { id: 'tasks', icon: 'list', label: '列表' },
  { id: 'sentinel', icon: 'shield', label: '批准' },
  { id: 'permissions', icon: 'fingerprint', label: '身份' },
  { id: 'activity', icon: 'activity', label: '活动' },
];

function sameDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function groupFor(ts) {
  const time = Number(ts) || Date.now();
  const date = new Date(time);
  const today = new Date();
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  if (sameDay(date, today)) return '今天';
  if (sameDay(date, yesterday)) return '昨天';
  return '较早';
}

function entriesFor(state, segment) {
  const entries = [];
  if (segment === 'tasks') {
    for (const task of state.tasks.slice().reverse()) {
      entries.push({
        icon: 'zap',
        id: `task:${task.taskId}`,
        title: task.title || '真实任务',
        body: task.status === 'queued' ? '等待真实浏览器执行。' : task.status || '',
        meta: [task.taskId, formatRelative(task.createdAt)],
        ts: task.createdAt || Date.now(),
      });
    }
    for (const message of state.messages) {
      if (message.role !== 'user') continue;
      entries.push({
        icon: 'message',
        id: `prompt:${message.id}`,
        title: message.text.slice(0, 80),
        body: '已提交给 MioAgent',
        meta: [formatRelative(message.ts)],
        ts: message.ts,
      });
    }
  } else if (segment === 'sentinel') {
    for (const approval of state.approvals.slice().reverse()) {
      entries.push({
        icon: 'shield',
        id: `approval:${approval.approvalId}`,
        title: approval.summary || 'Sentinel 审批',
        body: approval.action || '',
        meta: [approval.risk || 'L1', approval.status || 'pending', formatRelative(approval.receivedAt)],
        ts: approval.receivedAt || Date.now(),
      });
    }
  } else if (segment === 'browser') {
    for (const session of state.localSessions.slice().reverse()) {
      entries.push({
        id: `session:${session.sessionId}`,
        title: session.label || '浏览器会话',
        body: `${session.status || 'active'} · ${session.sessionId}`,
        meta: [session.runtime || 'local-chrome', formatRelative(session.createdAt)],
        ts: session.createdAt || Date.now(),
      });
    }
  } else if (segment === 'permissions') {
    entries.push({
      icon: 'lock',
      id: 'permission-control',
      title: '浏览器控制权',
      body: state.owner === 'human' ? '你正在接管真实浏览器。' : 'MioAgent 正在控制真实浏览器。',
      meta: [state.owner === 'human' ? 'human' : 'agent'],
      ts: Date.now(),
    });
    const health = state.health;
    entries.push({
      icon: 'monitor',
      id: 'permission-health',
      title: '执行环境',
      body: health
        ? `${health.mode} · browserAvailable=${Boolean(health.browserAvailable)} · Docker=${Boolean(health.dockerAvailable)} · DSH=${Boolean(health.dshReady)}`
        : '尚未读取 gateway 健康状态。',
      meta: [health ? health.mode : 'unknown'],
      ts: Date.now(),
    });
  } else {
    for (const item of state.activity
      .filter((entry) => entry.level !== 'debug')
      .reverse()
      .slice(0, 40)) {
      entries.push({
        icon: item.level === 'error' ? 'alert-triangle' : item.level === 'warn' ? 'info' : 'circle',
        id: `activity:${item.id}`,
        title: item.message,
        body: '',
        meta: [item.level || 'info', formatClock(item.ts)],
        ts: item.ts,
      });
    }
  }
  return entries;
}

export function createActivityPage(ctx) {
  const closeBtn = el(
    'button',
    {
      class: 'round-btn',
      type: 'button',
      attrs: { 'aria-label': '关闭活动页', title: '关闭' },
      on: { click: () => ctx.actions.closeActivity() },
    },
    svgIcon('x', 19),
  );
  const topBar = el(
    'div',
    { class: 'activity-top' },
    el('span', { class: 'activity-top__title', text: '活动与任务' }),
    el('div', { class: 'browser-actions' }, closeBtn),
  );

  const avatarWrap = el(
    'div',
    { class: 'activity-avatar-wrap' },
    el('img', {
      class: 'activity-avatar',
      src: './assets/mio-avatar.svg',
      alt: '',
      attrs: { 'aria-hidden': 'true', draggable: 'false' },
    }),
    el(
      'button',
      {
        class: 'activity-pencil',
        type: 'button',
        attrs: { 'aria-label': '重新命名 MioAgent', title: '重新命名' },
        on: { click: () => ctx.actions.renameMioAgent() },
      },
      svgIcon('pencil', 15),
    ),
  );
  const nameNode = el('div', { class: 'activity-name', text: 'MioAgent' });
  const statusNode = el('p', { class: 'activity-status', text: '就绪' });

  const segButtons = new Map();
  const segBar = el(
    'div',
    { class: 'activity-seg', attrs: { role: 'tablist', 'aria-label': '活动分类' } },
  );
  for (const segment of SEGMENTS) {
    const button = el(
      'button',
      {
        class: 'activity-seg__btn',
        type: 'button',
        attrs: { role: 'tab', 'aria-selected': 'false', 'aria-label': segment.label },
        on: { click: () => setSegment(segment.id) },
      },
      svgIcon(segment.icon, 18),
      el('span', { text: segment.label }),
    );
    segButtons.set(segment.id, button);
    segBar.append(button);
  }

  const content = el('div', { class: 'activity-content' });
  const scroll = el(
    'div',
    { class: 'activity-page' },
    topBar,
    avatarWrap,
    nameNode,
    statusNode,
    segBar,
    content,
  );
  const root = el('section', { class: 'view', 'aria-label': '活动与任务' }, scroll);

  let activeSegment = 'tasks';
  let lastKey = '';
  let lastName = '';
  let lastStatus = '';

  function setSegment(id) {
    if (!SEGMENTS.some((item) => item.id === id)) return;
    activeSegment = id;
    for (const [key, button] of segButtons) {
      button.setAttribute('aria-selected', String(key === id));
    }
    lastKey = '';
    update(ctx.store.getState());
  }

  function cardNode(entry) {
    const time = entry.ts ? formatClock(entry.ts) : '';
    return el(
      'article',
      { class: 'activity-card' },
      el('span', { class: 'activity-card__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon(entry.icon || 'circle', 16)),
      el('div', { class: 'activity-card__main' },
        el('div', { class: 'activity-card__title', text: entry.title }),
        entry.body ? el('div', { class: 'activity-card__body', text: entry.body }) : null,
      ),
      time ? el('span', { class: 'activity-card__time', text: time }) : null,
    );
  }

  function update(state) {
    const name = state.museName || 'MioAgent';
    if (name !== lastName) {
      nameNode.textContent = name;
      lastName = name;
    }
    let status;
    if (state.connection === 'offline' || state.agentPhase === 'error') status = '连接错误';
    else if (state.agentPhase === 'planning') status = '正在规划';
    else if (state.agentPhase === 'browsing') status = '浏览网页中';
    else if (state.agentPhase === 'awaiting_approval') status = '等待批准';
    else if (state.owner === 'human') status = '你正在接管';
    else if (state.agentPhase === 'idle' || state.agentPhase === 'done') {
      status = state.activeSessionId ? '已连接' : '空闲中';
    } else status = '已连接';
    if (statusNode.classList) {
      statusNode.classList.toggle('is-error', status.indexOf('错误') >= 0);
      statusNode.classList.toggle('is-ok', status.indexOf('已连接') >= 0);
    }
    if (status !== lastStatus) {
      statusNode.textContent = status;
      lastStatus = status;
    }

    const entries = entriesFor(state, activeSegment);
    const key = `${activeSegment}|${entries.map((item) => `${item.id}:${item.title}:${item.body}`).join('|')}`;
    if (key === lastKey) return;
    lastKey = key;
    clear(content);

    if (!entries.length) {
      const empty = el(
        'div',
        { class: 'activity-empty' },
        el('div', { class: 'activity-empty__icon' }, svgIcon(SEGMENTS.find((s) => s.id === activeSegment).icon, 22)),
        el('div', { class: 'activity-empty__title', text: '暂时没有项目' }),
        el('p', {
          class: 'activity-empty__text',
          text: activeSegment === 'tasks' ? '等待你送出第一个真实请求，活动纪录会出现在这里。' : '这个分类当前没有活动纪录。',
        }),
      );
      if (activeSegment === 'tasks') {
        empty.append(
          el('button', {
            class: 'activity-empty__cta',
            type: 'button',
            text: '从主对话开始',
            on: { click: () => { ctx.actions.closeActivity(); ctx.actions.setView('chat'); } },
          }),
        );
      }
      content.append(empty);
      return;
    }

    const groups = new Map();
    for (const entry of entries) {
      const group = groupFor(entry.ts);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(entry);
    }
    const ordered = ['今天', '昨天', '较早'].filter((group) => groups.has(group));
    for (const group of ordered) {
      const section = el('section', { class: 'activity-group' });
      section.append(
        el('div', {
          class: 'activity-group__title',
          text: group === '今天' && activeSegment === 'tasks' ? '1 项排定任务 · 今天' : group,
        }),
      );
      for (const entry of groups.get(group)) section.append(cardNode(entry));
      content.append(section);
    }
  }

  return { el: root, update, setSegment };
}
