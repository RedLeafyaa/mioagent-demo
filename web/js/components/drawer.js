/* ==========================================================================
   MioAgent v3.4 — left slide drawer (conversations / user / connectors)
   The old feed/ideas/goals/library nav was removed: every remaining entry
   is wired to real state.
   ========================================================================== */

import { el, clear, svgIcon, formatRelative, shortAccountName } from '../utils/dom.js';
import { NAV_ITEMS } from './desktop-rail.js';
import { t, localizeAccountName } from '../i18n.js';

export function createDrawer(ctx) {
  const nameBtn = el(
    'button',
    {
      class: 'drawer-name-btn',
      type: 'button',
      attrs: { 'aria-label': t('drawer.menu'), title: 'MioAgent' },
      on: { click: () => ctx.actions.openMoreMenu() },
    },
    el('span', { class: 'drawer-name', text: 'MioAgent' }),
    svgIcon('chevron-down', 18),
  );
  const head = el(
    'div',
    { class: 'drawer-head' },
    el('img', {
      class: 'drawer-avatar',
      src: './assets/mio-avatar.svg',
      alt: '',
      attrs: { 'aria-hidden': 'true', draggable: 'false' },
    }),
    nameBtn,
  );

  const searchInput = el('input', {
    type: 'search',
    placeholder: t('drawer.search'),
    attrs: { 'aria-label': t('drawer.search'), autocomplete: 'off' },
  });
  searchInput.addEventListener('input', () => update(ctx.store.getState()));
  const search = el(
    'div',
    { class: 'drawer-search' },
    el('div', { class: 'drawer-search__field' }, svgIcon('search', 16), searchInput),
  );

  // Page navigation — the mobile layout hides the desktop rail, so expose
  // every real page entry here. Uses the same NAV_ITEMS source as the rail.
  const navButtons = new Map();
  const pagesHost = el('div', { class: 'drawer-nav' });
  for (const item of NAV_ITEMS) {
    const labelText = t(item.tipKey);
    const btn = el(
      'button',
      {
        class: 'drawer-nav-item',
        type: 'button',
        attrs: { 'aria-label': labelText, title: labelText },
        on: {
          click: () => {
            if (item.id === 'search') ctx.actions.openDrawerSearch?.();
            else ctx.actions.setView?.(item.id);
            ctx.actions.closeDrawer?.();
          },
        },
      },
      el('span', { class: 'drawer-nav-item__icon' }, svgIcon(item.icon, 17)),
      el('span', { class: 'drawer-nav-item__label', text: labelText }),
    );
    navButtons.set(item.id, btn);
    pagesHost.append(btn);
  }
  const pagesSection = el(
    'section',
    { class: 'drawer-section' },
    el('div', { class: 'drawer-section__title', text: t('drawer.pages') }),
    pagesHost,
  );

  // Conversation list — main conversation (not deletable) + sub conversations.
  const conversationHost = el('div', { class: 'drawer-convs' });
  const conversationSection = el(
    'section',
    { class: 'drawer-section' },
    el('div', { class: 'drawer-section__title', text: t('drawer.chats') }),
    conversationHost,
  );

  const connectorCard = el('div', { class: 'connector-card' });
  const userRow = el(
    'button',
    {
      class: 'drawer-more-row',
      type: 'button',
      on: { click: () => ctx.actions.openSwitchUser() },
    },
    el('span', { class: 'drawer-more-row__icon' }, svgIcon('user', 15)),
    el('span', { text: t('drawer.user') }),
    el('span', { class: 'drawer-more-row__sub drawer-user-id', text: 'default' }),
  );
  const userIdNode = userRow.querySelector('.drawer-user-id');
  const moreSection = el(
    'section',
    { class: 'drawer-section' },
    el('div', { class: 'drawer-section__title', text: t('drawer.more') }),
    userRow,
    el(
      'button',
      {
        class: 'drawer-more-row',
        type: 'button',
        on: { click: () => ctx.actions.setView?.('connectors') },
      },
      el('span', { class: 'drawer-more-row__icon' }, svgIcon('plug', 15)),
      el('span', { text: t('drawer.connectors') }),
      el('span', { class: 'drawer-more-row__sub', text: t('drawer.connectorStatus') }),
    ),
    connectorCard,
  );

  const scroll = el(
    'div',
    { class: 'drawer-scroll' },
    pagesSection,
    conversationSection,
    moreSection,
  );

  const gearBtn = el(
    'button',
    {
      class: 'drawer-foot__btn',
      type: 'button',
      attrs: { 'aria-label': t('drawer.settings'), title: t('drawer.settings') },
      on: { click: () => ctx.actions.openSettings() },
    },
    svgIcon('settings', 18),
  );
  const searchBtn = el(
    'button',
    {
      class: 'drawer-foot__btn',
      type: 'button',
      attrs: { 'aria-label': t('drawer.searchTitle'), title: t('drawer.searchTitle') },
      on: {
        click: () => {
          try {
            searchInput.focus();
          } catch {
            /* ignore */
          }
        },
      },
    },
    svgIcon('search', 18),
  );
  const newBtn = el(
    'button',
    {
      class: 'drawer-foot__btn drawer-foot__btn--new',
      type: 'button',
      attrs: { 'aria-label': t('drawer.newChat'), title: t('drawer.newChat') },
      on: { click: () => ctx.actions.newConversation() },
    },
    svgIcon('plus', 17),
    el('span', { text: t('drawer.newChat') }),
  );
  const foot = el(
    'div',
    { class: 'drawer-foot' },
    gearBtn,
    searchBtn,
    newBtn,
  );

  const panel = el(
    'aside',
    { class: 'drawer-panel', attrs: { 'aria-label': t('drawer.sidebar') } },
    head,
    search,
    scroll,
    foot,
  );
  const backdrop = el('div', { class: 'drawer-backdrop', attrs: { 'aria-hidden': 'true' } });
  const root = el(
    'div',
    { class: 'drawer-layer', attrs: { 'aria-hidden': 'true' } },
    backdrop,
    panel,
  );
  root.inert = true;
  backdrop.addEventListener('click', () => ctx.actions.closeDrawer());

  let open = false;
  let lastName = '';
  let lastConversationKey = '';
  let lastConnectorKey = '';
  let lastUserId = '';
  let previousFocus = null;

  function setOpen(next) {
    if (open === next) return;
    open = next;
    root.classList.toggle('is-open', open);
    root.setAttribute('aria-hidden', String(!open));
    root.inert = !open;
    if (open) {
      previousFocus = document.activeElement;
      requestAnimationFrame(() => {
        try {
          searchInput.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      });
    } else if (previousFocus && previousFocus.isConnected) {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
      previousFocus = null;
    }
  }

  function connectorRow(label, value, status) {
    return el(
      'div',
      { class: 'connector-row' },
      el('span', { text: label }),
      el(
        'span',
        { class: 'connector-row__value' },
        el('span', { class: `connector-dot ${status || ''}`, attrs: { 'aria-hidden': 'true' } }),
        el('span', { class: 'connector-code', text: value }),
      ),
    );
  }

  function conversationRow(item, active) {
    const row = el('div', { class: `drawer-conv${active ? ' is-active' : ''}` });
    row.append(
      el(
        'button',
        {
          class: 'drawer-conv__btn',
          type: 'button',
          attrs: {
            'aria-label': t('nav.switchConversationAria', { title: item.title }),
            title: item.title,
            ...(active ? { 'aria-current': 'true' } : {}),
          },
          on: { click: () => ctx.actions.switchConversation(item.id) },
        },
        el(
          'span',
          { class: 'drawer-conv__icon' },
          svgIcon(item.kind === 'main' ? 'lock' : 'message', 16),
        ),
        el(
          'span',
          { class: 'drawer-conv__body' },
          el('span', { class: 'drawer-conv__title', text: item.title }),
          el('span', {
            class: 'drawer-conv__meta',
            text: item.kind === 'main' ? t('drawer.mainConversation') : formatRelative(item.updatedAt),
          }),
        ),
      ),
    );
    if (item.kind !== 'main') {
      row.append(
        el(
          'button',
          {
            class: 'drawer-conv__delete',
            type: 'button',
            attrs: {
              'aria-label': t('nav.deleteConversationAria', { title: item.title }),
              title: t('nav.deleteConversation'),
            },
            on: {
              click: (event) => {
                event.stopPropagation();
                ctx.actions.deleteConversation(item.id);
              },
            },
          },
          svgIcon('trash', 15),
        ),
      );
    }
    return row;
  }

  function update(state) {
    setOpen(Boolean(state.ui.drawerOpen));

    // Highlight the current page in the drawer nav. "activity" is an overlay
    // (the chat page remains underneath), so treat it as chat for highlighting.
    const activeView = ctx.state?.view || state.view;
    const navView = activeView === 'activity' ? 'chat' : activeView;
    for (const [id, btn] of navButtons) {
      if (id === navView) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }

    const userId = state.userId || 'default';
    if (userId !== lastUserId) {
      userIdNode.textContent = localizeAccountName(shortAccountName(userId));
      userRow.setAttribute('aria-label', t('nav.switchUserAria', { userId }));
      userRow.title = t('nav.currentAccountTitle', { userId });
      lastUserId = userId;
    }

    const name = state.museName || 'MioAgent';
    if (name !== lastName) {
      nameBtn.querySelector('.drawer-name').textContent = name;
      lastName = name;
    }

    const query = String(searchInput.value || '').trim().toLowerCase();
    const conversations = (state.conversations || []).filter(
      (item) => !query || String(item.title || '').toLowerCase().includes(query),
    );
    const conversationKey = [
      query,
      state.activeConversationId || '',
      conversations.map((item) => `${item.id}:${item.kind}:${item.title}:${item.updatedAt}`).join('|'),
    ].join('|');
    if (conversationKey !== lastConversationKey) {
      lastConversationKey = conversationKey;
      clear(conversationHost);
      if (!conversations.length) {
        conversationHost.append(
          el('div', {
            class: 'drawer-empty',
            text: query ? t('drawer.noMatches') : t('drawer.noChats'),
          }),
        );
      }
      for (const item of conversations) {
        conversationHost.append(conversationRow(item, item.id === state.activeConversationId));
      }
    }

    const health = state.health;
    const key = [
      state.connection,
      health ? health.mode : '',
      health ? String(health.browserAvailable) : '',
      health ? String(health.dockerAvailable) : '',
      health ? String(health.dshReady) : '',
      state.activeSessions || 0,
    ].join('|');
    if (key !== lastConnectorKey) {
      lastConnectorKey = key;
      clear(connectorCard);
      connectorCard.append(
        connectorRow(
          'local-chrome',
          health && health.browserAvailable ? (health.mode === 'local-chrome' ? 'ready' : 'fallback') : 'unknown',
          health && health.browserAvailable ? 'is-blue' : 'is-warn',
        ),
        connectorRow(
          'Docker',
          health && health.dockerAvailable ? 'available' : 'unavailable',
          health && health.dockerAvailable ? 'is-ok' : 'is-warn',
        ),
        connectorRow(
          'DSH',
          health && health.dshReady ? 'ready' : 'not-ready',
          health && health.dshReady ? 'is-ok' : 'is-warn',
        ),
        connectorRow(
          'Sessions',
          `${state.activeSessions || 0}/${health ? health.maxSessions || 3 : 3}`,
          'is-blue',
        ),
      );
    }
  }

  return { el: root, update, isOpen: () => open, focusSearch: () => {
    try {
      searchInput.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  } };
}
