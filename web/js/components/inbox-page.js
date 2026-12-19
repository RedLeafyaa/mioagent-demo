/* ==========================================================================
   MioAgent v3.7c — notification inbox page
   Zero-build ES module. All text via el()/textContent — no HTML strings.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t, getLocale } from '../i18n.js';

const VIEW_ID = 'inbox';
const LOAD_INTERVAL_MS = 2000;
const PREVIEW_LIMIT = 140;

const TYPE_META = {
  task_done: { icon: 'check-circle', labelKey: 'inbox.type.task_done', cls: 'is-done' },
  task_failed: { icon: 'alert-triangle', labelKey: 'inbox.type.task_failed', cls: 'is-failed' },
  approval: { icon: 'hand', labelKey: 'inbox.type.approval', cls: 'is-approval' },
  scheduled: { icon: 'clock', labelKey: 'inbox.type.scheduled', cls: 'is-scheduled' },
  system: { icon: 'info', labelKey: 'inbox.type.system', cls: 'is-system' },
};

function metaFor(type) {
  return TYPE_META[type] || TYPE_META.system;
}

function formatTime(value) {
  const raw = typeof value === 'number' || /^\d+$/.test(String(value || '')) ? Number(value) : String(value || '');
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return String(value || '');
  return date.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

function preview(text, limit) {
  const value = String(text || '');
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function errorText(error) {
  if (!error) return t('common.unknownError');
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
    if (typeof fn !== 'function') throw new Error(t('common.apiNotReady', { name }));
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
      attrs: { 'aria-pressed': 'false', title: t('inbox.unreadOnly') },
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
    el('span', { text: t('inbox.unreadOnly') }),
  );

  const readAllBtn = el(
    'button',
    {
      class: 'v37-chip',
      type: 'button',
      attrs: { title: t('inbox.markAllReadTitle') },
      on: { click: () => { void markAllRead(); } },
    },
    svgIcon('check', 15),
    el('span', { text: t('inbox.markAllRead') }),
  );

  // --- Page shell ----------------------------------------------------------
  const statusNode = el('div', { class: 'v35-status', attrs: { 'aria-live': 'polite' } });
  const listHost = el('div', { class: 'v35-list v37-list' });

  const root = el(
    'section',
    { class: 'v35-page v37-inbox-page', attrs: { role: 'region', 'aria-label': t('inbox.title') } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('inbox', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: t('inbox.title') }),
          el('p', {
            class: 'v35-page__subtitle',
            text: t('inbox.subtitle'),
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
      if (result && result.ok === false) throw new Error(result.message || result.error || t('inbox.markFailed'));
      item.readAt = (result && result.item && result.item.readAt) || new Date().toISOString();
      void load(true);
    } catch (error) {
      notify(t('inbox.markReadFailed', { detail: errorText(error) }), 'error');
    }
  }

  async function markAllRead() {
    try {
      const result = await call('markAllInboxRead');
      if (result && result.ok === false) throw new Error(result.message || result.error || t('inbox.actionFailed'));
      notify(t('inbox.markedAll'), 'success');
      void load(true);
    } catch (error) {
      notify(t('inbox.markAllFailed', { detail: errorText(error) }), 'error');
    }
  }

  async function remove(id) {
    try {
      const result = await call('removeInboxItem', id);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('inbox.deleteFailed'));
      void load(true);
    } catch (error) {
      notify(t('inbox.deleteFailedDetail', { detail: errorText(error) }), 'error');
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
    const title = String(item.title || t('inbox.notification'));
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
        el('span', { class: 'v37-kind', text: t(info.labelKey) }),
        el('span', { class: 'v37-time', text: formatTime(item.createdAt) }),
      ),
      el('div', { class: 'v37-title-row' },
        el('span', { class: 'v37-title', text: preview(title, 120) }),
        unread ? el('span', { class: 'v37-dot', attrs: { 'aria-label': t('inbox.unread'), title: t('inbox.unread') } }) : null,
      ),
      body ? el('p', { class: 'v37-body', text: preview(body, PREVIEW_LIMIT) }) : null,
      item.conversationId
        ? el('span', { class: 'v37-conv', text: t('inbox.conversation', { id: preview(item.conversationId, 8) }) })
        : null,
    );

    const delBtn = el(
      'button',
      {
        class: 'icon-btn',
        type: 'button',
        attrs: {
          'aria-label': t('inbox.deleteAria', { title: preview(title, 30) }),
          title: t('inbox.deleteNotification'),
        },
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
        attrs: { role: 'button', tabIndex: 0, 'aria-label': `${t(info.labelKey)}: ${title}` },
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
          el('div', {
            class: 'empty-state__title',
            text: unreadOnly ? t('inbox.emptyUnread') : t('inbox.empty'),
          }),
          el('p', {
            class: 'empty-state__text',
            text: unreadOnly ? t('inbox.emptyUnreadHint') : t('inbox.emptyHint'),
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
    statusNode.textContent = t('common.loading');
    try {
      const payload = await call('listInbox', { unreadOnly });
      const items = asList(payload, 'items');
      render(items);
      reportUnread(payload, items);
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(t('inbox.loadFailed', { detail: errorText(error) }), 'error');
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
