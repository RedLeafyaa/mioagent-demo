/* ==========================================================================
   MioAgent v3.4 — conversation rail (desktop left sidebar)
   Chat + search + new conversation, a live conversation list (main + subs)
   and settings. No placeholder destinations are rendered here.
   ========================================================================== */

import { el, svgIcon, clear, shortAccountName } from '../utils/dom.js';

const TOP = [
  { id: 'chat', icon: 'message', tip: '聊天', action: 'setView' },
  { id: 'search', icon: 'search', tip: '搜索', action: 'openDrawerSearch' },
  { id: 'connectors', icon: 'plug', tip: '连接器', action: 'setView' },
  { id: 'skills', icon: 'sparkles', tip: '技能', action: 'setView' },
  { id: 'scheduled', icon: 'clock', tip: '已排定', action: 'setView' },
  { id: 'library', icon: 'folder', tip: '媒体库', action: 'setView' },
  { id: 'goals', icon: 'target', tip: '目标', action: 'setView' },
  { id: 'ideas', icon: 'lightbulb', tip: '灵感', action: 'setView' },
  // v3.7 — notification inbox, usage and identity (all real pages).
  { id: 'inbox', icon: 'inbox', tip: '收件箱', action: 'setView' },
  { id: 'usage', icon: 'activity', tip: '用量', action: 'setView' },
  { id: 'identity', icon: 'user', tip: '身份', action: 'setView' },
];
// Shared page navigation (also rendered in the mobile drawer). Keep every
// real page entry here so mobile users get the same destinations as desktop.
export const NAV_ITEMS = TOP;
const NEW = { id: 'new', icon: 'plus', tip: '新建会话', action: 'newConversation' };
const BOTTOM = [{ id: 'menu', icon: 'settings', tip: '设置', action: 'openSettings' }];

function navButton(item, ctx, buttons) {
  const label = el('span', { class: 'rail-item__label', text: item.tip });
  const btn = el(
    'button',
    {
      class: 'rail-item',
      type: 'button',
      attrs: { 'aria-label': item.tip, title: item.tip },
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
      attrs: { 'aria-label': '收窄侧栏', title: '收窄侧栏' },
      on: { click: () => ctx.actions.toggleRail?.() },
    },
    svgIcon('panel-left', 17),
  );
  const brand = el('div', { class: 'rail-brand' }, brandMark, brandName, collapseBtn);

  const topGroup = el('div', { class: 'rail-group' }, TOP.map((i) => navButton(i, ctx, buttons)));

  const newBtn = navButton(NEW, ctx, buttons);

  // Conversation list: main conversation (always present, never deletable) and
  // user-created sub conversations (each deletable).
  const convTitle = el('div', { class: 'rail-convs__title', text: '会话' });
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
            'aria-label': `切换到会话：${item.title}`,
            title: item.title,
            ...(active ? { 'aria-current': 'true' } : {}),
          },
          on: { click: () => ctx.actions.switchConversation?.(item.id) },
        },
        item.kind === 'main'
          ? el('span', { class: 'rail-conv__badge', text: '主' })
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
            attrs: { 'aria-label': `删除会话：${item.title}`, title: '删除会话' },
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

  const avatarKind = el('span', { class: 'rail-account__kind', text: '账号' });
  const avatarName = el('span', { class: 'rail-account__name', text: '用户' });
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
      attrs: { 'aria-label': '切换用户', title: '切换用户' },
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
      avatarName.textContent = shortAccountName(userId);
      avatarBtn.setAttribute('aria-label', `当前账号：${userId}，点击切换账号`);
      avatarBtn.title = `当前账号：${userId}`;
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
