/* ==========================================================================
   MioAgent v3.7c — notification inbox page
   Zero-build ES module. All text via el()/textContent — no HTML strings.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';

const VIEW_ID = 'inbox';
const LOAD_INTERVAL_MS = 2000;
const PREVIEW_LIMIT = 140;

const TYPE_META = {
  task_done: { icon: 'check-circle', label: '任务完成', cls: 'is-done' },
  task_failed: { icon: 'alert-triangle', label: '任务失败', cls: 'is-failed' },
  approval: { icon: 'hand', label: '需要审批', cls: 'is-approval' },
  scheduled: { icon: 'clock', label: '排定任务', cls: 'is-scheduled' },
  system: { icon: 'info', label: '系统通知', cls: 'is-system' },
};

function metaFor(type) {
  return TYPE_META[type] || TYPE_META.system;
}

function formatTime(value) {
  const raw = typeof value === 'number' || /^\d+$/.test(String(value || '')) ? Number(value) : String(value || '');
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return String(value || '');
  return date.toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

function preview(text, limit) {
  const value = String(text || '');
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function errorText(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error.slice(0, 200);
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : null;
  const message = error.message || (payload && payload.message) || error.error || error.code;
  return String(message || error).slice(0, 200);
}

function asList(payload, key) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload[key])) return payload[key];
    if (Array.isArray(payload.items)) return payload.items;
    if (payload.data && typeof payload.data === 'object' && Array.isArray(payload.data[key])) {
      return payload.data[key];
    }
  }
  return [];
}

export function createInboxPage(ctx) {
  function notify(message, kind) {
    try {
      if (ctx && typeof ctx.toast === 'function') ctx.toast(message, kind || 'info');
    } catch { /* ignore */ }
  }

  async function call(name, ...args) {
    const api = ctx && ctx.api;
    const fn = api && api[name];
    if (typeof fn !== 'function') throw new Error(`API 尚未就绪：${name}`);
    return fn.apply(api, args);
  }

  let unreadOnly = false;
  let lastLoadedAt = 0;
  let loading = false;
  let pendingRefresh = false;

  /** Push the gateway's unread count to app state for the rail/drawer badge. */
  function reportUnread(payload, items) {
    const actions = (ctx && ctx.actions) || {};
    if (typeof actions.setInboxUnread !== 'function') return;
    const numeric = Number(payload && payload.unreadCount);
    const count = Number.isFinite(numeric)
      ? numeric
      : (Array.isArray(items) ? items.filter((item) => item && !item.readAt).length : 0);
    actions.setInboxUnread(count);
  }

  // --- Toolbar -------------------------------------------------------------
  const filterBtn = el(
    'button',
    {
      class: 'v37-chip',
      type: 'button',
      attrs: { 'aria-pressed': 'false', title: '只看未读' },
      on: {
        click: () => {
          unreadOnly = !unreadOnly;
          filterBtn.classList.toggle('is-active', unreadOnly);
          filterBtn.setAttribute('aria-pressed', String(unreadOnly));
          void load(true);
        },
      },
    },
    svgIcon('inbox', 15),
    el('span', { text: '只看未读' }),
  );

  const readAllBtn = el(
    'button',
    {
      class: 'v37-chip',
      type: 'button',
      attrs: { title: '把所有通知标为已读' },
      on: { click: () => { void markAllRead(); } },
    },
    svgIcon('check', 15),
    el('span', { text: '全部已读' }),
  );

  // --- Page shell ----------------------------------------------------------
  const statusNode = el('div', { class: 'v35-status', attrs: { 'aria-live': 'polite' } });
  const listHost = el('div', { class: 'v35-list v37-list' });

  const root = el(
    'section',
    { class: 'v35-page v37-inbox-page', attrs: { role: 'region', 'aria-label': '收件箱' } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('inbox', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: '收件箱' }),
          el('p', {
            class: 'v35-page__subtitle',
            text: '任务完成、审批请求与排定任务的结果都会留在这里。',
          }),
        ),
      ),
      el('div', { class: 'v37-toolbar' }, filterBtn, readAllBtn),
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' }, statusNode, listHost),
    ),
  );

  // --- Actions -------------------------------------------------------------
  async function markRead(item) {
    if (!item || item.readAt) return;
    try {
      const result = await call('markInboxRead', item.id);
      if (result && result.ok === false) throw new Error(result.message || result.error || '标记失败');
      item.readAt = (result && result.item && result.item.readAt) || new Date().toISOString();
      void load(true);
    } catch (error) {
      notify(`标记已读失败：${errorText(error)}`, 'error');
    }
  }

  async function markAllRead() {
    try {
      const result = await call('markAllInboxRead');
      if (result && result.ok === false) throw new Error(result.message || result.error || '操作失败');
      notify('已将所有通知标为已读。', 'success');
      void load(true);
    } catch (error) {
      notify(`全部已读失败：${errorText(error)}`, 'error');
    }
  }

  async function remove(id) {
    try {
      const result = await call('removeInboxItem', id);
      if (result && result.ok === false) throw new Error(result.message || result.error || '删除失败');
      void load(true);
    } catch (error) {
      notify(`删除通知失败：${errorText(error)}`, 'error');
    }
  }

  function openItem(item) {
    const actions = (ctx && ctx.actions) || {};
    if (typeof actions.openConversation === 'function' && item.conversationId) {
      actions.openConversation(item.conversationId);
      return;
    }
    if (typeof actions.setView === 'function') actions.setView('chat');
  }

  function activate(item) {
    if (!item.readAt) void markRead(item);
    openItem(item);
  }

  // --- Row -----------------------------------------------------------------
  function inboxRow(item) {
    const info = metaFor(item.type);
    const unread = !item.readAt;
    const title = String(item.title || '通知');
    const body = String(item.body || '');

    const iconNode = el(
      'span',
      { class: `v37-icon ${info.cls}` },
      svgIcon(info.icon, 18),
    );

    const main = el(
      'div',
      { class: 'v37-main' },
      el('div', { class: 'v37-head' },
        el('span', { class: 'v37-kind', text: info.label }),
        el('span', { class: 'v37-time', text: formatTime(item.createdAt) }),
      ),
      el('div', { class: 'v37-title-row' },
        el('span', { class: 'v37-title', text: preview(title, 120) }),
        unread ? el('span', { class: 'v37-dot', attrs: { 'aria-label': '未读', title: '未读' } }) : null,
      ),
      body ? el('p', { class: 'v37-body', text: preview(body, PREVIEW_LIMIT) }) : null,
      item.conversationId
        ? el('span', { class: 'v37-conv', text: `会话 ${preview(item.conversationId, 8)}` })
        : null,
    );

    const delBtn = el(
      'button',
      {
        class: 'icon-btn',
        type: 'button',
        attrs: { 'aria-label': `删除通知：${preview(title, 30)}`, title: '删除通知' },
        on: {
          click: (event) => {
            event.stopPropagation();
            void remove(item.id);
          },
        },
      },
      svgIcon('trash', 16),
    );

    return el(
      'article',
      {
        class: `v35-item v37-item${unread ? ' is-unread' : ''}`,
        attrs: { role: 'button', tabIndex: 0, 'aria-label': `${info.label}：${title}` },
        on: {
          click: () => { activate(item); },
          keydown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              activate(item);
            }
          },
        },
      },
      iconNode,
      main,
      el('div', { class: 'v35-item__actions' }, delBtn),
    );
  }

  function render(items) {
    clear(listHost);
    if (!items.length) {
      listHost.append(
        el('div', { class: 'empty-state v35-empty' },
          el('div', { class: 'empty-state__icon' }, svgIcon('inbox', 22)),
          el('div', { class: 'empty-state__title', text: unreadOnly ? '没有未读通知' : '收件箱是空的' }),
          el('p', {
            class: 'empty-state__text',
            text: unreadOnly
              ? '所有通知都已读，点「只看未读」查看全部。'
              : '任务完成、需要审批或排定任务有结果时，会显示在这里。',
          }),
        ),
      );
      return;
    }
    for (const item of items) {
      listHost.append(inboxRow(item && typeof item === 'object' ? item : {}));
    }
  }

  async function load(force) {
    if (loading) {
      if (force) pendingRefresh = true;
      return;
    }
    if (!force && Date.now() - lastLoadedAt < LOAD_INTERVAL_MS) return;
    loading = true;
    lastLoadedAt = Date.now();
    statusNode.textContent = '载入中…';
    try {
      const payload = await call('listInbox', { unreadOnly });
      const items = asList(payload, 'items');
      render(items);
      reportUnread(payload, items);
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(`载入收件箱失败：${errorText(error)}`, 'error');
    } finally {
      loading = false;
      if (pendingRefresh) {
        pendingRefresh = false;
        void load(true);
      }
    }
  }

  /** Force a reload (used by the inbox.item WS event). */
  async function refresh() {
    await load(true);
  }

  /** Fetch only the unread count for the badge without touching the list. */
  async function refreshUnread() {
    try {
      const payload = await call('listInbox', { unreadOnly: true });
      reportUnread(payload, asList(payload, 'items'));
    } catch {
      /* the unread badge is best effort */
    }
  }

  function update(state) {
    if (state && state.view && state.view !== VIEW_ID) return;
    void load(false);
  }

  return { el: root, update, refresh, refreshUnread };
}
