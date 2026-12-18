/* ==========================================================================
   MioAgent v3.8 — profiles page (site login profiles / credential isolation)
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.

   A "profile" stores only metadata in the gateway plus a private Chrome
   user-data-dir. The user logs in manually inside the sandbox browser; cookies
   stay in that directory. The agent never sees a password. This page never
   reads or renders cookie/credential material.

   Exports:
     VIEW_ID                    — page id for sidebar/app registration
     createProfilesPage(ctx)    — returns { el, update(state) }
   ========================================================================== */

import { el, clear, svgIcon, formatRelative } from '../utils/dom.js';

export const VIEW_ID = 'profiles';

const LOAD_INTERVAL = 3000;
const MAX_SITES = 20;

function notify(ctx, message, kind) {
  try {
    if (ctx && typeof ctx.toast === 'function') ctx.toast(message, kind || 'info');
  } catch {
    /* a broken toast must never break the page */
  }
}

function apiOf(ctx) {
  return (ctx && ctx.api) || {};
}

async function call(ctx, name, ...args) {
  const api = apiOf(ctx);
  const fn = api[name];
  if (typeof fn !== 'function') throw new Error(`API 尚未就绪：${name}`);
  return fn.apply(api, args);
}

function errorText(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error.slice(0, 200);
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : null;
  const message = error.message || (payload && payload.message) || error.error || error.code;
  return String(message || error).slice(0, 200);
}

/** Accept a bare array or {ok, profiles} / {ok, items} / {data:{profiles}} envelopes. */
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

function asProfile(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.profile && typeof payload.profile === 'object') return payload.profile;
  if (payload.data && typeof payload.data === 'object' && payload.data.profile && typeof payload.data.profile === 'object') {
    return payload.data.profile;
  }
  return null;
}

function displayTime(value) {
  if (!value) return '';
  const raw = typeof value === 'number' || /^\d+$/.test(String(value)) ? Number(value) : String(value);
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return '';
  return formatRelative(date.getTime());
}

/** Split a comma / whitespace separated string into a valid host list. */
function parseSites(text) {
  const raw = String(text || '');
  const pieces = raw.split(/[\s,，;；]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const seen = new Set();
  const sites = [];
  for (let piece of pieces) {
    // Tolerate pasted URLs by taking just the hostname.
    piece = piece.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#@:].*$/, '').replace(/\.+$/, '');
    if (!piece || piece.length > 253 || seen.has(piece) || sites.length >= MAX_SITES) continue;
    if (piece === 'localhost' || /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(piece)) {
      seen.add(piece);
      sites.push(piece);
    }
  }
  return sites;
}

export function createProfilesPage(ctx) {
  // --- Create form ---------------------------------------------------------
  const nameInput = el('input', {
    type: 'text',
    maxlength: 60,
    placeholder: '配置名称（最多 60 字）',
    attrs: { 'aria-label': '配置名称', autocomplete: 'off' },
  });
  const sitesInput = el('input', {
    type: 'text',
    placeholder: '关联站点，如 example.com, mail.example.com',
    attrs: { 'aria-label': '关联站点', autocomplete: 'off' },
  });
  const descInput = el('input', {
    type: 'text',
    maxlength: 500,
    placeholder: '备注（可选）',
    attrs: { 'aria-label': '备注', autocomplete: 'off' },
  });
  const nameCount = el('span', { class: 'v38-profiles__count', text: '0 / 60' });
  const sitesHint = el('div', {
    class: 'v38-profiles__hint',
    text: `站点用逗号分隔，最多 ${MAX_SITES} 个；留空表示通用配置。`,
  });
  const createBtn = el('button', {
    class: 'btn btn--primary',
    type: 'button',
    text: '新建配置',
  });
  const createStatus = el('div', { class: 'v35-status', attrs: { 'aria-live': 'polite' } });

  function updateNameCount() {
    nameCount.textContent = `${[...String(nameInput.value || '')].length} / 60`;
  }
  nameInput.addEventListener('input', updateNameCount);

  const createForm = el('div', { class: 'v38-profiles__create' },
    el('div', { class: 'sheet-field v38-profiles__field' },
      el('div', { class: 'v38-profiles__field-head' },
        el('label', { text: '名称' }), nameCount,
      ),
      nameInput,
    ),
    el('div', { class: 'sheet-field v38-profiles__field' },
      el('label', { text: '关联站点' }),
      sitesInput,
      sitesHint,
    ),
    el('div', { class: 'sheet-field v38-profiles__field' },
      el('label', { text: '备注' }),
      descInput,
    ),
    el('div', { class: 'v35-form__actions v38-profiles__actions' }, createBtn, createStatus),
  );

  const createPanel = el('section', { class: 'v35-panel' },
    el('div', { class: 'v35-panel__title', text: '新建登录配置' }),
    createForm,
  );

  // --- List ----------------------------------------------------------------
  const listNode = el('div', { class: 'v38-profiles__list' });
  const listStatus = el('div', { class: 'v35-status', attrs: { 'aria-live': 'polite' } });
  const listPanel = el('section', { class: 'v35-panel v38-profiles__list-panel' },
    el('div', { class: 'v35-panel__title', text: '我的配置' }),
    listNode,
    listStatus,
  );

  const privacyNote = el('p', {
    class: 'v38-profiles__privacy',
    text: '登录态是本机敏感数据：cookie 保存在该配置的沙盒浏览器目录中，不会出现在对话、文件或分享页里。删除配置会同时清除这些登录态。',
  });

  const root = el(
    'section',
    {
      class: 'v35-page v38-profiles',
      attrs: { role: 'region', 'aria-label': '登录态' },
    },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('lock', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: '登录态' }),
          el('p', {
            class: 'v35-page__subtitle',
            text: '在沙盒浏览器里登录后，cookie 会保存在这个配置中；Agent 不会看到你的密码',
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      createPanel,
      listPanel,
      el('section', { class: 'v35-panel v38-profiles__note' }, privacyNote),
    ),
  );

  // --- State ---------------------------------------------------------------
  let items = [];
  let loading = false;
  let lastLoadedAt = 0;

  function siteChips(sites) {
    const wrap = el('div', { class: 'v38-profiles__sites' });
    const list = Array.isArray(sites) ? sites : [];
    if (!list.length) {
      wrap.appendChild(el('span', { class: 'v38-profiles__site v38-profiles__site--none', text: '通用（不限站点）' }));
      return wrap;
    }
    for (const host of list.slice(0, 8)) {
      wrap.appendChild(el('span', { class: 'v38-profiles__site', text: String(host) }));
    }
    if (list.length > 8) {
      wrap.appendChild(el('span', { class: 'v38-profiles__site v38-profiles__site--more', text: `+${list.length - 8}` }));
    }
    return wrap;
  }

  function renderItem(item) {
    const id = String(item.id || '');
    const name = String(item.name || '未命名配置');
    const desc = String(item.description || '');
    const usedAt = displayTime(item.lastUsedAt);
    const createdAt = displayTime(item.createdAt);

    const loginBtn = el('button', {
      class: 'btn btn--primary btn--sm',
      type: 'button',
      text: '在新沙盒中登录',
    });
    loginBtn.addEventListener('click', () => {
      const actions = (ctx && ctx.actions) || {};
      if (typeof actions.openProfileInSandbox !== 'function') {
        notify(ctx, '沙盒登录入口尚未就绪（openProfileInSandbox）。', 'warn');
        return;
      }
      void touchProfile(id).then(() => actions.openProfileInSandbox(id));
    });

    const deleteBtn = el('button', {
      class: 'btn btn--danger btn--sm',
      type: 'button',
      text: '删除',
    });
    deleteBtn.addEventListener('click', () => {
      const ok = typeof window === 'undefined' || typeof window.confirm !== 'function'
        ? true
        : window.confirm(`删除「${name}」及其保存的登录态？此操作不可撤销。`);
      if (!ok) return;
      deleteBtn.disabled = true;
      void removeProfile(id).then((success) => {
        if (!success) deleteBtn.disabled = false;
      });
    });

    const meta = el('div', { class: 'v38-profiles__meta' },
      el('span', { text: `最近使用：${usedAt || '尚未使用'}` }),
      createdAt ? el('span', { text: `创建于 ${createdAt}` }) : null,
    );

    return el('div', { class: 'v35-item v38-profiles__item', dataset: { profileId: id } },
      el('div', { class: 'v38-profiles__item-head' },
        el('div', { class: 'v35-item__title v38-profiles__item-title', text: name }),
        el('div', { class: 'v38-profiles__item-actions' }, loginBtn, deleteBtn),
      ),
      desc ? el('div', { class: 'v38-profiles__desc', text: desc }) : null,
      el('div', { class: 'v38-profiles__sites-label', text: '关联站点' }),
      siteChips(item.sites),
      meta,
    );
  }

  function render(listPayload) {
    items = asList(listPayload, 'profiles').filter((p) => p && typeof p === 'object');
    clear(listNode);
    if (!items.length) {
      listNode.appendChild(el('div', {
        class: 'v38-profiles__empty',
        text: '还没有登录配置。新建一个配置，然后在沙盒浏览器里登录，下次就能复用登录态。',
      }));
      listStatus.textContent = '';
      return;
    }
    for (const item of items) listNode.appendChild(renderItem(item));
    listStatus.textContent = `共 ${items.length} 个配置`;
  }

  async function load(force) {
    if (loading) return;
    if (!force && Date.now() - lastLoadedAt < LOAD_INTERVAL) return;
    loading = true;
    lastLoadedAt = Date.now();
    listStatus.textContent = '载入中…';
    try {
      const payload = await call(ctx, 'listProfiles');
      render(payload);
    } catch (error) {
      listStatus.textContent = '';
      notify(ctx, `载入登录配置失败：${errorText(error)}`, 'error');
    } finally {
      loading = false;
    }
  }

  async function createProfile() {
    const name = String(nameInput.value || '').trim();
    if (!name) {
      notify(ctx, '请输入配置名称。', 'warn');
      return;
    }
    const sites = parseSites(sitesInput.value);
    const description = String(descInput.value || '').trim();
    createBtn.disabled = true;
    createStatus.textContent = '创建中…';
    try {
      const payload = await call(ctx, 'createProfile', { name, description, sites });
      const profile = asProfile(payload);
      if (!profile && payload && payload.ok === false) {
        throw new Error(errorText(payload));
      }
      nameInput.value = '';
      sitesInput.value = '';
      descInput.value = '';
      updateNameCount();
      createStatus.textContent = '';
      notify(ctx, '配置已创建。点「在新沙盒中登录」完成登录。', 'success');
      await load(true);
    } catch (error) {
      createStatus.textContent = '';
      notify(ctx, `创建失败：${errorText(error)}`, 'error');
    } finally {
      createBtn.disabled = false;
    }
  }

  async function touchProfile(id) {
    const api = apiOf(ctx);
    if (typeof api.touchProfile !== 'function') return;
    try {
      await call(ctx, 'touchProfile', id);
    } catch { /* best effort: never block a login just because touch failed */ }
  }

  async function removeProfile(id) {
    try {
      await call(ctx, 'removeProfile', id);
      notify(ctx, '配置及其登录态已删除。', 'success');
      await load(true);
      return true;
    } catch (error) {
      notify(ctx, `删除失败：${errorText(error)}`, 'error');
      return false;
    }
  }

  createBtn.addEventListener('click', () => { void createProfile(); });
  nameInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void createProfile();
    }
  });
  sitesInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void createProfile();
    }
  });

  function isActive(state) {
    if (!state) return true;
    const view = state.view;
    return !view || view === VIEW_ID;
  }

  function update(state) {
    if (!isActive(state)) return;
    void load(false);
  }

  void load(true);

  return { el: root, update };
}

export default createProfilesPage;
