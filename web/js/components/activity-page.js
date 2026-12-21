/* ==========================================================================
   MioAgent v2 — activity & tasks page (full-screen, no bottom nav)
   ========================================================================== */

import { el, clear, svgIcon, formatClock } from '../utils/dom.js';
import { t } from '../i18n.js';
import { createTaskTracePanel } from './task-trace.js';
import { createIdentityPanel } from './identity-page.js';
import {
  createTaskDetailDialog,
  subscribeSubagentEvents,
  subagentEventMatches,
} from './task-detail.js';
const SUBAGENT_REFRESH_MS = 300;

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
  aborted: 'activity.taskStatus.cancelled',
  abort: 'activity.taskStatus.cancelled',
  cancel: 'activity.taskStatus.cancelled',
  error: 'activity.taskStatus.error',
  failed: 'activity.taskStatus.error',
  timeout: 'activity.taskStatus.error',
};

// v95 (N2): cancellation can arrive in more than one shape. Gateway task
// records and traces use status 'cancelled' (or ABORTED as the error code),
// while the final agent.phase broadcast historically carried phase:'error'
// with code/message ABORTED. Resolve every cancellation shape to 'cancelled'
// before the label mapping so an API/remote cancel never renders as Failed.
const CANCEL_TEXT = /^(ABORTED|ABORT|CANCEL|CANCELLED|CANCELED|USER_CANCEL+ED|TASK_CANCEL+ED)$/i;

function isCancelText(value) {
  return CANCEL_TEXT.test(String(value == null ? '' : value).trim());
}

/** Normalize a task record (status/cancelled/error/code fields) for display. */
export function taskDisplayStatus(task) {
  if (task == null) return '';
  if (typeof task === 'string') {
    return isCancelText(task) || /^cancel(?:l)?ed$|^aborted$/i.test(task.trim())
      ? 'cancelled'
      : task;
  }
  if (typeof task !== 'object') return '';
  if (task.cancelled === true || task.canceled === true || task.aborted === true) return 'cancelled';
  const status = String(task.status == null ? '' : task.status).trim();
  if (isCancelText(status)) return 'cancelled';
  if (isCancelText(task.errorCode) || isCancelText(task.code) || isCancelText(task.error)) {
    // A terminal error whose only failure signal is an abort/cancel code is a
    // cancellation even when the coarse status says error/failed.
    const lower = status.toLowerCase();
    if (!lower || lower === 'error' || lower === 'failed' || lower === 'timeout') return 'cancelled';
  }
  return status;
}

export function taskStatusLabel(status) {
  const raw = String(status == null ? '' : status).trim();
  if (!raw) return '';
  const normalized = isCancelText(raw) ? 'cancelled' : raw;
  const key = TASK_STATUS_KEYS[normalized.toLowerCase()];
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
        task,
        title: task.title || t('activity.realTask'),
        body: taskStatusLabel(taskDisplayStatus(task)),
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
        ts: approval.receivedAt || Date.now(),
      });
    }
  } else if (segment === 'permissions') {
    entries.push({
      icon: 'lock',
      id: 'permission-control',
      title: t('activity.browserControl'),
      body: state.owner === 'human' ? t('activity.browserHuman') : t('activity.browserAgent'),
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
        ts: item.ts,
      });
    }
  }
  return entries;
}

export function createActivityPage(ctx, options = {}) {
  // v95 (N1): the desktop right-panel instance and the overlay page are both
  // mounted at once, so DOM ids must be per-instance. `idPrefix` defaults to
  // the historical 'activity' ids (desktop panel) and the overlay instance
  // passes its own prefix; aria-controls / aria-labelledby always reference
  // ids generated from this same prefix.
  const rawPrefix = options && typeof options.idPrefix === 'string' ? options.idPrefix.trim() : '';
  const idPrefix = rawPrefix || 'activity';
  const tabId = (segmentId) => `${idPrefix}-tab-${segmentId}`;
  const contentId = `${idPrefix}-content`;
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

  // v93 (P2-6): the initial tab must be marked selected on first render (the
  // old code hardcoded aria-selected="false" on all four tabs), and each tab
  // now points at the shared tabpanel and participates in roving tabindex.
  let activeSegment = 'tasks';
  const segButtons = new Map();
  const segBar = el(
    'div',
    { class: 'activity-seg', attrs: { role: 'tablist', 'aria-label': t('activity.tabs') } },
  );
  for (const segment of SEGMENTS) {
    const labelText = t(segment.labelKey);
    const selected = segment.id === activeSegment;
    const button = el(
      'button',
      {
        class: 'activity-seg__btn',
        type: 'button',
        attrs: {
          role: 'tab',
          id: tabId(segment.id),
          'aria-selected': String(selected),
          'aria-controls': contentId,
          'aria-label': labelText,
          tabindex: selected ? '0' : '-1',
        },
        on: { click: () => setSegment(segment.id) },
      },
      svgIcon(segment.icon, 18),
      el('span', { text: labelText }),
    );
    segButtons.set(segment.id, button);
    segBar.append(button);
  }
  segBar.addEventListener('keydown', (event) => {
    const key = String((event && event.key) || '');
    if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return;
    const ids = SEGMENTS.map((segment) => segment.id);
    let index = ids.indexOf(activeSegment);
    if (index < 0) index = 0;
    if (key === 'ArrowRight') index = (index + 1) % ids.length;
    else if (key === 'ArrowLeft') index = (index - 1 + ids.length) % ids.length;
    else if (key === 'Home') index = 0;
    else if (key === 'End') index = ids.length - 1;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const next = ids[index];
    setSegment(next);
    const button = segButtons.get(next);
    if (button && typeof button.focus === 'function') {
      try {
        button.focus();
      } catch {
        /* ignore */
      }
    }
  });

  const content = el('div', {
    class: 'activity-content',
    attrs: {
      id: contentId,
      role: 'tabpanel',
      'aria-labelledby': tabId('tasks'),
    },
  });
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

  // v103 — the 「身份」 (permissions) tab now hosts the Muse-style identity
  // summary + 人设 (SOUL.md) card instead of generic permission rows. It owns
  // its own async load; the runtime rows are kept inside the panel.
  const identityPanel = createIdentityPanel(ctx, { idPrefix });

  let lastKey = '';
  let lastName = '';
  let lastStatus = '';
  // v88-ui-trace: one open inline trace panel per activity-page instance.
  let openTraceTaskId = '';
  let tracePanel = null;
  // v103 — task detail dialog + realtime trace refresh subscription.
  let detailDialog = null;
  let detailTaskId = '';
  let traceUnsubscribe = null;
  let traceRefreshTimer = null;

  function destroyTracePanel() {
    if (traceRefreshTimer) {
      clearTimeout(traceRefreshTimer);
      traceRefreshTimer = null;
    }
    if (typeof traceUnsubscribe === 'function') {
      try {
        traceUnsubscribe();
      } catch {
        /* ignore */
      }
      traceUnsubscribe = null;
    }
    if (tracePanel && typeof tracePanel.destroy === 'function') tracePanel.destroy();
    tracePanel = null;
  }

  function taskById(taskId) {
    const id = String(taskId || '');
    if (!id) return null;
    try {
      const state = ctx.store.getState();
      const tasks = Array.isArray(state.tasks) ? state.tasks : [];
      const task = tasks.find((item) => item && String(item.taskId) === id) || null;
      if (!task) return null;
      if (typeof task.finalText === 'string' && task.finalText.trim()) return task;
      // state.tasks only keeps a small server summary; the agent answer bubble
      // for this task carries the final text that the detail summary shows.
      const messages = Array.isArray(state.messages) ? state.messages : [];
      const answer = [...messages].reverse().find((message) => (
        message && message.role === 'agent' && String(message.taskId || '') === id
        && typeof message.text === 'string' && message.text.trim()
      ));
      return answer ? { ...task, finalText: answer.text } : task;
    } catch {
      return null;
    }
  }

  function tracePanelDetached() {
    // A shell rebuild (locale switch) removes the activity DOM without calling
    // this page's destroy (attachDocsTab wraps it). Stop the inline trace
    // realtime subscription as soon as the panel is no longer in the document.
    return Boolean(root && root.isConnected === false);
  }

  function dropDetachedTrace() {
    destroyTracePanel();
    openTraceTaskId = '';
  }

  function scheduleTraceRefresh() {
    if (traceRefreshTimer) return;
    traceRefreshTimer = setTimeout(() => {
      traceRefreshTimer = null;
      if (tracePanelDetached()) {
        dropDetachedTrace();
        return;
      }
      if (!tracePanel || typeof tracePanel.refresh !== 'function') return;
      void tracePanel.refresh();
    }, SUBAGENT_REFRESH_MS);
  }

  function watchTraceEvents(taskId) {
    if (typeof traceUnsubscribe === 'function') traceUnsubscribe();
    traceUnsubscribe = subscribeSubagentEvents((event) => {
      if (tracePanelDetached()) {
        dropDetachedTrace();
        return;
      }
      if (!openTraceTaskId || openTraceTaskId !== String(taskId || '')) return;
      const task = taskById(taskId);
      const target = {
        taskId,
        conversationId: task ? task.conversationId : '',
      };
      if (!subagentEventMatches(event, target)) return;
      scheduleTraceRefresh();
    });
  }

  function closeDetail() {
    if (!detailDialog) {
      detailTaskId = '';
      return;
    }
    const dialog = detailDialog;
    detailDialog = null;
    detailTaskId = '';
    try {
      dialog.close();
    } catch {
      /* ignore */
    }
  }

  function openDetail(taskId, title) {
    const id = String(taskId || '');
    if (!id) return;
    if (detailDialog && detailTaskId === id) {
      detailDialog.close();
      return;
    }
    closeDetail();
    const task = taskById(id);
    detailTaskId = id;
    detailDialog = createTaskDetailDialog(ctx.api, {
      taskId: id,
      task: task || { taskId: id, title: title || '' },
      title: title || '',
      conversationId: task ? task.conversationId : '',
      onClose: () => {
        detailDialog = null;
        detailTaskId = '';
      },
    });
    void detailDialog.open();
  }

  function focusNode(node) {
    if (!node || typeof node.focus !== 'function') return;
    try {
      node.focus();
    } catch {
      /* ignore */
    }
  }

  function focusTraceButton(taskId) {
    const id = String(taskId || '');
    if (!id) return;
    let target = null;
    try {
      const buttons = [...content.querySelectorAll('.activity-card__trace-btn')];
      target = buttons.find((button) => button && button.dataset && button.dataset.taskId === id) || null;
    } catch {
      target = null;
    }
    focusNode(target);
  }

  function closeTrace() {
    if (!openTraceTaskId && !tracePanel) return;
    const taskId = openTraceTaskId;
    destroyTracePanel();
    openTraceTaskId = '';
    lastKey = '';
    update(ctx.store.getState());
    // v93 (P2-6): closing rebuilds the cards, so put focus back on the
    // "view trace" button that opened the panel.
    focusTraceButton(taskId);
  }

  function toggleTrace(taskId) {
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
      onClose: closeTrace,
      onOpenDetail: () => {
        const task = taskById(id);
        openDetail(id, task && task.title ? task.title : '');
      },
    });
    watchTraceEvents(id);
    lastKey = '';
    update(ctx.store.getState());
    void tracePanel.load();
    // v93 (P2-6): the clicked button is replaced by update(); move focus into
    // the newly opened panel so keyboard/screen-reader users stay in context.
    let closeBtn = null;
    try {
      closeBtn = tracePanel.el.querySelector('.task-trace__close');
    } catch {
      closeBtn = null;
    }
    focusNode(closeBtn);
  }

  function setSegment(id) {
    if (!SEGMENTS.some((item) => item.id === id)) return;
    closeDetail();
    if (openTraceTaskId || tracePanel) {
      destroyTracePanel();
      openTraceTaskId = '';
    }
    activeSegment = id;
    for (const [key, button] of segButtons) {
      const selected = key === id;
      button.setAttribute('aria-selected', String(selected));
      button.setAttribute('tabindex', selected ? '0' : '-1');
    }
    if (typeof content.setAttribute === 'function') {
      content.setAttribute('aria-labelledby', tabId(id));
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
              dataset: { taskId: entry.taskId },
              attrs: {
                'aria-expanded': String(expanded),
                'aria-label': t('trace.openAria', { title: entry.title }),
              },
              on: { click: () => toggleTrace(entry.taskId) },
            },
            svgIcon('activity', 12),
            el('span', { text: expanded ? t('trace.hide') : t('trace.open') }),
          ),
          el(
            'button',
            {
              class: 'activity-card__detail-btn',
              type: 'button',
              dataset: { taskId: entry.taskId, title: entry.title },
              attrs: { 'aria-label': t('taskDetail.openAria', { title: entry.title }) },
              on: { click: () => openDetail(entry.taskId, entry.title) },
            },
            svgIcon('expand', 12),
            el('span', { text: t('taskDetail.open') }),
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

    // v103: keep the identity panel's load/refresh state in sync with the
    // active segment before the generic entries path (which is skipped below).
    const permissionsActive = activeSegment === 'permissions';
    identityPanel.update(state, permissionsActive);
    if (permissionsActive) {
      const panelKey = 'permissions|identity-panel';
      if (panelKey !== lastKey) {
        lastKey = panelKey;
        clear(content);
        content.append(identityPanel.el);
      }
      return;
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
