/* ==========================================================================
   MioAgent v2 — activity & tasks page (full-screen, no bottom nav)
   ========================================================================== */

import { el, clear, svgIcon, formatRelative, formatClock } from '../utils/dom.js';
import { t } from '../i18n.js';
import { createTaskTracePanel } from './task-trace.js';

const SEGMENTS = [
  { id: 'tasks', icon: 'list', labelKey: 'activity.tab.tasks' },
  { id: 'sentinel', icon: 'shield', labelKey: 'activity.tab.sentinel' },
  { id: 'permissions', icon: 'fingerprint', labelKey: 'activity.tab.permissions' },
  { id: 'activity', icon: 'activity', labelKey: 'activity.tab.activity' },
];

// v91 (F4): task cards used to print the raw server status (done / cancelled /
// error). Map every known lifecycle status through t(); unknown values fall
// back to the raw text so new server statuses stay visible instead of blank.
const TASK_STATUS_KEYS = {
  queued: 'activity.taskStatus.queued',
  running: 'activity.taskStatus.running',
  cancelling: 'activity.taskStatus.cancelling',
  pending: 'activity.taskStatus.pending',
  done: 'activity.taskStatus.done',
  ok: 'activity.taskStatus.done',
  success: 'activity.taskStatus.done',
  cancelled: 'activity.taskStatus.cancelled',
  canceled: 'activity.taskStatus.cancelled',
  error: 'activity.taskStatus.error',
  failed: 'activity.taskStatus.error',
  timeout: 'activity.taskStatus.error',
};

function taskStatusLabel(status) {
  const raw = String(status == null ? '' : status).trim();
  if (!raw) return '';
  const key = TASK_STATUS_KEYS[raw.toLowerCase()];
  return key ? t(key) : raw;
}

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
  if (sameDay(date, today)) return 'today';
  if (sameDay(date, yesterday)) return 'yesterday';
  return 'earlier';
}

function entriesFor(state, segment) {
  const entries = [];
  if (segment === 'tasks') {
    for (const task of state.tasks.slice().reverse()) {
      entries.push({
        icon: 'zap',
        id: `task:${task.taskId}`,
        taskId: task.taskId,
        title: task.title || t('activity.realTask'),
        body: taskStatusLabel(task.status),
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
        body: t('activity.submitted'),
        meta: [formatRelative(message.ts)],
        ts: message.ts,
      });
    }
  } else if (segment === 'sentinel') {
    for (const approval of state.approvals.slice().reverse()) {
      entries.push({
        icon: 'shield',
        id: `approval:${approval.approvalId}`,
        title: approval.summary || t('activity.sentinelApproval'),
        body: approval.action || '',
        meta: [approval.risk || 'L1', approval.status || 'pending', formatRelative(approval.receivedAt)],
        ts: approval.receivedAt || Date.now(),
      });
    }
  } else if (segment === 'permissions') {
    entries.push({
      icon: 'lock',
      id: 'permission-control',
      title: t('activity.browserControl'),
      body: state.owner === 'human' ? t('activity.browserHuman') : t('activity.browserAgent'),
      meta: [state.owner === 'human' ? 'human' : 'agent'],
      ts: Date.now(),
    });
    const health = state.health;
    entries.push({
      icon: 'monitor',
      id: 'permission-health',
      title: t('activity.runtime'),
      body: health
        ? `${health.mode} · browserAvailable=${Boolean(health.browserAvailable)} · Docker=${Boolean(health.dockerAvailable)} · DSH=${Boolean(health.dshReady)}`
        : t('activity.healthUnknown'),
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
      attrs: { 'aria-label': t('activity.close'), title: t('common.close') },
      on: { click: () => ctx.actions.closeActivity() },
    },
    svgIcon('x', 19),
  );
  const topBar = el(
    'div',
    { class: 'activity-top' },
    el('span', { class: 'activity-top__title', text: t('activity.title') }),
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
        attrs: { 'aria-label': t('activity.rename'), title: t('activity.renameShort') },
        on: { click: () => ctx.actions.renameMioAgent() },
      },
      svgIcon('pencil', 15),
    ),
  );
  const nameNode = el('div', { class: 'activity-name', text: 'MioAgent' });
  const statusNode = el('p', { class: 'activity-status', text: t('activity.ready') });

  const segButtons = new Map();
  const segBar = el(
    'div',
    { class: 'activity-seg', attrs: { role: 'tablist', 'aria-label': t('activity.tabs') } },
  );
  for (const segment of SEGMENTS) {
    const labelText = t(segment.labelKey);
    const button = el(
      'button',
      {
        class: 'activity-seg__btn',
        type: 'button',
        attrs: { role: 'tab', 'aria-selected': 'false', 'aria-label': labelText },
        on: { click: () => setSegment(segment.id) },
      },
      svgIcon(segment.icon, 18),
      el('span', { text: labelText }),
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
  const root = el('section', { class: 'view', 'aria-label': t('activity.title') }, scroll);

  let activeSegment = 'tasks';
  let lastKey = '';
  let lastName = '';
  let lastStatus = '';
  // v88-ui-trace: one open inline trace panel per activity-page instance.
  let openTraceTaskId = '';
  let tracePanel = null;

  function destroyTracePanel() {
    if (tracePanel && typeof tracePanel.destroy === 'function') tracePanel.destroy();
    tracePanel = null;
  }

  function closeTrace() {
    if (!openTraceTaskId && !tracePanel) return;
    destroyTracePanel();
    openTraceTaskId = '';
    lastKey = '';
    update(ctx.store.getState());
  }

  function toggleTrace(taskId, title) {
    const id = String(taskId || '');
    if (!id) return;
    if (openTraceTaskId === id) {
      closeTrace();
      return;
    }
    destroyTracePanel();
    openTraceTaskId = id;
    tracePanel = createTaskTracePanel(ctx.api, {
      taskId: id,
      title: title || '',
      onClose: closeTrace,
    });
    lastKey = '';
    update(ctx.store.getState());
    void tracePanel.load();
  }

  function setSegment(id) {
    if (!SEGMENTS.some((item) => item.id === id)) return;
    if (openTraceTaskId || tracePanel) {
      destroyTracePanel();
      openTraceTaskId = '';
    }
    activeSegment = id;
    for (const [key, button] of segButtons) {
      button.setAttribute('aria-selected', String(key === id));
    }
    lastKey = '';
    update(ctx.store.getState());
  }

  function cardNode(entry) {
    const time = entry.ts ? formatClock(entry.ts) : '';
    const main = el(
      'div',
      { class: 'activity-card__main' },
      el('div', { class: 'activity-card__title', text: entry.title }),
      entry.body ? el('div', { class: 'activity-card__body', text: entry.body }) : null,
    );
    if (entry.taskId && activeSegment === 'tasks') {
      const expanded = openTraceTaskId === entry.taskId;
      main.append(
        el(
          'div',
          { class: 'activity-card__trace-actions' },
          el(
            'button',
            {
              class: 'activity-card__trace-btn',
              type: 'button',
              attrs: {
                'aria-expanded': String(expanded),
                'aria-label': t('trace.openAria', { title: entry.title }),
              },
              on: { click: () => toggleTrace(entry.taskId, entry.title) },
            },
            svgIcon('activity', 12),
            el('span', { text: expanded ? t('trace.hide') : t('trace.open') }),
          ),
        ),
      );
    }
    return el(
      'article',
      { class: 'activity-card' },
      el('span', { class: 'activity-card__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon(entry.icon || 'circle', 16)),
      main,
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
    // v91 (F3): keep connection health and the task terminal state separate.
    // An agent error while online is a task failure, not a connection error.
    const connectionOffline = state.connection === 'offline';
    const taskFailed = !connectionOffline && state.agentPhase === 'error';
    if (connectionOffline) status = t('header.error');
    else if (taskFailed) status = t('activity.status.error');
    else if (state.agentPhase === 'planning') status = t('activity.status.planning');
    else if (state.agentPhase === 'running') status = t('activity.status.running');
    else if (state.agentPhase === 'browsing') status = t('header.browsing');
    else if (state.agentPhase === 'awaiting_approval') status = t('activity.status.awaitingApproval');
    else if (state.agentPhase === 'cancelling') status = t('timeline.cancelling');
    else if (state.owner === 'human') status = t('header.humanControl');
    else if (state.agentPhase === 'idle' || state.agentPhase === 'done') {
      status = state.activeSessionId ? t('header.connected') : t('header.idle');
    } else status = t('header.connected');
    if (statusNode.classList) {
      statusNode.classList.toggle('is-error', connectionOffline || taskFailed);
      statusNode.classList.toggle(
        'is-ok',
        !connectionOffline &&
          !taskFailed &&
          state.owner !== 'human' &&
          (state.agentPhase === 'idle' || state.agentPhase === 'done') &&
          Boolean(state.activeSessionId),
      );
    }
    if (status !== lastStatus) {
      statusNode.textContent = status;
      lastStatus = status;
    }

    const entries = entriesFor(state, activeSegment);
    if (openTraceTaskId && !entries.some((entry) => entry.taskId === openTraceTaskId)) {
      destroyTracePanel();
      openTraceTaskId = '';
    }
    const key = `${activeSegment}|${openTraceTaskId}|${entries.map((item) => `${item.id}:${item.title}:${item.body}`).join('|')}`;
    if (key === lastKey) return;
    lastKey = key;
    clear(content);

    if (!entries.length) {
      const empty = el(
        'div',
        { class: 'activity-empty' },
        el('div', { class: 'activity-empty__icon' }, svgIcon(SEGMENTS.find((s) => s.id === activeSegment).icon, 22)),
        el('div', { class: 'activity-empty__title', text: t('activity.emptyTitle') }),
        el('p', {
          class: 'activity-empty__text',
          text: activeSegment === 'tasks' ? t('activity.emptyTasks') : t('activity.emptyOther'),
        }),
      );
      if (activeSegment === 'tasks') {
        empty.append(
          el('button', {
            class: 'activity-empty__cta',
            type: 'button',
            text: t('activity.startFromChat'),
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
    const ordered = ['today', 'yesterday', 'earlier'].filter((group) => groups.has(group));
    for (const group of ordered) {
      const section = el('section', { class: 'activity-group' });
      const count = groups.get(group).length;
      const groupLabel = t(`activity.${group}`);
      section.append(
        el('div', {
          class: 'activity-group__title',
          text: activeSegment === 'tasks'
            ? t('activity.itemCount', { count, group: groupLabel })
            : groupLabel,
        }),
      );
      for (const entry of groups.get(group)) {
        section.append(cardNode(entry));
        if (entry.taskId && entry.taskId === openTraceTaskId && tracePanel) {
          section.append(tracePanel.el);
        }
      }
      content.append(section);
    }
  }

  return { el: root, update, setSegment };
}
