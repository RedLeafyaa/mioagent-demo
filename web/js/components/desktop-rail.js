/* ==========================================================================
   MioAgent v3.4 — conversation rail (desktop left sidebar)
   Chat + search + new conversation, a live conversation list (main + subs)
   and settings. No placeholder destinations are rendered here.
   v76 — labels resolve through ../i18n.js at render time; the shell is
   remounted by app.js when the locale changes.
   ========================================================================== */

import { el, svgIcon, clear, shortAccountName } from '../utils/dom.js';
import { t, localizeAccountName } from '../i18n.js';

const TOP = [
  { id: 'chat', icon: 'message', tipKey: 'nav.chat', action: 'setView' },
  { id: 'search', icon: 'search', tipKey: 'nav.search', action: 'openDrawerSearch' },
  { id: 'connectors', icon: 'plug', tipKey: 'nav.connectors', action: 'setView' },
  { id: 'skills', icon: 'sparkles', tipKey: 'nav.skills', action: 'setView' },
  { id: 'scheduled', icon: 'clock', tipKey: 'nav.scheduled', action: 'setView' },
  { id: 'library', icon: 'folder', tipKey: 'nav.library', action: 'setView' },
  { id: 'goals', icon: 'target', tipKey: 'nav.goals', action: 'setView' },
  { id: 'ideas', icon: 'lightbulb', tipKey: 'nav.ideas', action: 'setView' },
  // v3.7 — notification inbox, usage and identity (all real pages).
  { id: 'inbox', icon: 'inbox', tipKey: 'nav.inbox', action: 'setView' },
  { id: 'usage', icon: 'activity', tipKey: 'nav.usage', action: 'setView' },
  { id: 'identity', icon: 'user', tipKey: 'nav.identity', action: 'setView' },
];
// Shared page navigation (also rendered in the mobile drawer). Keep every
// real page entry here so mobile users get the same destinations as desktop.
export const NAV_ITEMS = TOP;
const NEW = { id: 'new', icon: 'plus', tipKey: 'nav.newConversation', action: 'newConversation' };
const BOTTOM = [{ id: 'menu', icon: 'settings', tipKey: 'nav.settings', action: 'openSettings' }];

function navButton(item, ctx, buttons) {
  const labelText = t(item.tipKey);
  const label = el('span', { class: 'rail-item__label', text: labelText });
  const btn = el(
    'button',
    {
      class: 'rail-item',
      type: 'button',
      attrs: { 'aria-label': labelText, title: labelText },
      on: {
        click: () => {
          const fn = ctx.actions[item.action];
          if (typeof fn === 'function') fn(item.id);
        },
      },
    },
    el('span', { class: 'rail-item__icon' }, svgIcon(item.icon, 19)),
    label,
  );
  buttons.set(item.id, btn);
  return btn;
}

export function createDesktopRail(ctx) {
  const buttons = new Map();

  // Brand header with collapse toggle.
  const brandMark = el('img', {
    class: 'rail-brand__avatar',
    src: './assets/mio-avatar.svg',
    alt: '',
    attrs: { 'aria-hidden': 'true' },
  });
  const brandName = el('span', { class: 'rail-brand__name', text: 'MioAgent' });
  const collapseBtn = el(
    'button',
    {
      class: 'rail-collapse',
      type: 'button',
      attrs: { 'aria-label': t('nav.collapseRail'), title: t('nav.collapseRail') },
      on: { click: () => ctx.actions.toggleRail?.() },
    },
    svgIcon('panel-left', 17),
  );
  const brand = el('div', { class: 'rail-brand' }, brandMark, brandName, collapseBtn);

  const topGroup = el('div', { class: 'rail-group' }, TOP.map((i) => navButton(i, ctx, buttons)));

  const newBtn = navButton(NEW, ctx, buttons);

  // Conversation list: main conversation (always present, never deletable) and
  // user-created sub conversations (each deletable).
  const convTitle = el('div', { class: 'rail-convs__title', text: t('nav.conversations') });
  const convList = el('div', { class: 'rail-convs__list' });
  const convRoot = el('div', { class: 'rail-convs' }, convTitle, convList);

  function conversationRow(item, active) {
    const row = el('div', { class: `rail-conv${active ? ' is-active' : ''}` });
    row.append(
      el(
        'button',
        {
          class: 'rail-conv__btn',
          type: 'button',
          attrs: {
            'aria-label': t('nav.switchConversationAria', { title: item.title }),
            title: item.title,
            ...(active ? { 'aria-current': 'true' } : {}),
          },
          on: { click: () => ctx.actions.switchConversation?.(item.id) },
        },
        item.kind === 'main'
          ? el('span', { class: 'rail-conv__badge', text: t('nav.main') })
          : el('span', { class: 'rail-conv__icon' }, svgIcon('message', 14)),
        el('span', { class: 'rail-conv__title', text: item.title }),
      ),
    );
    if (item.kind !== 'main') {
      row.append(
        el(
          'button',
          {
            class: 'rail-conv__delete',
            type: 'button',
            attrs: {
              'aria-label': t('nav.deleteConversationAria', { title: item.title }),
              title: t('nav.deleteConversation'),
            },
            on: {
              click: (event) => {
                event.stopPropagation();
                ctx.actions.deleteConversation?.(item.id);
              },
            },
          },
          svgIcon('trash', 13),
        ),
      );
    }
    return row;
  }

  const avatarKind = el('span', { class: 'rail-account__kind', text: t('nav.account') });
  const avatarName = el('span', { class: 'rail-account__name', text: t('nav.user') });
  const avatarLabel = el(
    'span',
    { class: 'rail-item__label rail-account__label' },
    avatarKind,
    avatarName,
  );
  const avatarBtn = el(
    'button',
    {
      class: 'rail-item rail-item--account',
      type: 'button',
      attrs: { 'aria-label': t('nav.switchUser'), title: t('nav.switchUser') },
      on: { click: () => ctx.actions.openSwitchUser?.() },
    },
    el('span', { class: 'rail-item__icon rail-avatar' }, el('img', {
      src: './assets/mio-avatar.svg',
      alt: '',
      attrs: { 'aria-hidden': 'true' },
    })),
    avatarLabel,
  );

  const bottomGroup = el(
    'div',
    { class: 'rail-group rail-group--bottom' },
    [avatarBtn, ...BOTTOM.map((i) => navButton(i, ctx, buttons))],
  );

  const root = el(
    'aside',
    { class: 'desktop-rail-inner' },
    brand,
    topGroup,
    newBtn,
    convRoot,
    bottomGroup,
  );
  let lastView = null;
  let lastConversationKey = '';
  let lastUser = '';

  function update(state) {
    const view = state.view === 'activity' ? state.previousView || 'chat' : state.view;
    if (view !== lastView) {
      lastView = view;
      for (const [id, btn] of buttons) {
        if (id === view) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
      }
    }

    const userId = state.userId || 'default';
    if (userId !== lastUser) {
      lastUser = userId;
      avatarName.textContent = localizeAccountName(shortAccountName(userId));
      avatarBtn.setAttribute('aria-label', t('nav.switchUserAria', { userId }));
      avatarBtn.title = t('nav.currentAccountTitle', { userId });
    }

    const key = [
      state.activeConversationId || '',
      (state.conversations || []).map((item) => `${item.id}:${item.kind}:${item.title}`).join('|'),
    ].join('|');
    if (key !== lastConversationKey) {
      lastConversationKey = key;
      clear(convList);
      for (const item of state.conversations || []) {
        convList.append(conversationRow(item, item.id === state.activeConversationId));
      }
    }
  }

  return { el: root, update };
}
