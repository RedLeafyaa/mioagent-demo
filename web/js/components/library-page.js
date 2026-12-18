/* ==========================================================================
   MioAgent v3.5 — library page (kind filter + list + expand + delete)
   Zero-build ES module. All text via el()/textContent — no HTML strings.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';

const VIEW_ID = 'library';
const LOAD_INTERVAL_MS = 3000;
const TEXT_PREVIEW = 160;
const KINDS = [
  { value: 'all', label: '全部' },
  { value: 'document', label: '文档' },
  { value: 'file', label: '文件' },
  { value: 'capture', label: '截图' },
];
const KIND_LABELS = {
  document: '文档',
  file: '文件',
  capture: '截图',
  style: '风格',
};

function kindLabel(kind) {
  return KIND_LABELS[String(kind || '')] || String(kind || '其他');
}

function formatItemTime(value) {
  const raw = typeof value === 'number' || /^\d+$/.test(String(value)) ? Number(value) : String(value);
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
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

function asList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.items)) return payload.items;
    if (Array.isArray(payload.library)) return payload.library;
    if (payload.data && typeof payload.data === 'object' && Array.isArray(payload.data.items)) {
      return payload.data.items;
    }
  }
  return [];
}

export function createLibraryPage(ctx) {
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

  // --- Kind filter ---------------------------------------------------------
  const filterButtons = new Map();
  const filterBar = el('div', {
    class: 'v35-filter',
    attrs: { role: 'group', 'aria-label': '媒体库分类筛选' },
  });
  let activeKind = 'all';
  for (const kind of KINDS) {
    const button = el('button', {
      class: `v35-filter__btn${kind.value === 'all' ? ' is-active' : ''}`,
      type: 'button',
      attrs: { 'aria-pressed': String(kind.value === 'all') },
      on: {
        click: () => {
          if (activeKind === kind.value) return;
          activeKind = kind.value;
          for (const [value, btn] of filterButtons) {
            const active = value === activeKind;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
          }
          void load(true);
        },
      },
      text: kind.label,
    });
    filterButtons.set(kind.value, button);
    filterBar.append(button);
  }

  const statusNode = el('div', { class: 'v35-status', attrs: { 'aria-live': 'polite' } });
  const listHost = el('div', { class: 'v35-list' });

  const root = el(
    'section',
    { class: 'v35-page v35-page--library', attrs: { role: 'region', 'aria-label': '媒体库' } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('folder', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: '媒体库' }),
          el('p', {
            class: 'v35-page__subtitle',
            text: '集中查看 MioAgent 产生的文档、文件与截图。',
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        filterBar,
        statusNode,
        listHost,
      ),
    ),
  );

  let lastLoadedAt = 0;
  let loading = false;

  async function remove(id, title) {
    try {
      const result = await call('removeLibrary', id);
      if (result && result.ok === false) throw new Error(result.message || result.error || '删除失败');
      notify(`已删除「${preview(title, 24)}」。`, 'success');
      void load(true);
    } catch (error) {
      notify(`删除失败：${errorText(error)}`, 'error');
    }
  }

  function libraryRow(item) {
    const id = String(item.id || '');
    const title = String(item.title || item.name || '未命名项目');
    const text = String(item.text || '');
    const timeText = formatItemTime(item.createdAt);
    const metaParts = [kindLabel(item.kind)];
    if (item.name) metaParts.push(String(item.name));
    if (item.mime) metaParts.push(String(item.mime));

    const bodyNode = el('div', {
      class: 'v35-item__code v35-item__code--wrap',
      text: text ? preview(text, TEXT_PREVIEW) : '（没有文字内容）',
    });
    let expanded = false;
    const expandBtn = el('button', {
      class: 'btn btn--ghost btn--sm',
      type: 'button',
      text: text.length > TEXT_PREVIEW ? '展开' : '收合',
      attrs: { 'aria-expanded': 'false' },
      on: {
        click: (event) => {
          event.stopPropagation();
          toggle();
        },
      },
    });

    const delBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: { 'aria-label': `删除：${title}`, title: '删除' },
      on: {
        click: (event) => {
          event.stopPropagation();
          void remove(id, title);
        },
      },
    }, svgIcon('trash', 16));

    function toggle() {
      expanded = !expanded;
      bodyNode.textContent = expanded ? (text || '（没有文字内容）') : preview(text, TEXT_PREVIEW);
      if (text) {
        expandBtn.textContent = expanded ? '收合' : '展开';
        expandBtn.setAttribute('aria-expanded', String(expanded));
      }
      row.setAttribute('aria-label', `${expanded ? '收合' : '展开'} ${title}`);
    }

    const row = el(
      'article',
      { class: 'v35-item card v35-item--clickable', tabIndex: 0, attrs: { role: 'button', 'aria-label': `展开 ${title}` } },
      el('div', { class: 'v35-item__main' },
        el('div', { class: 'v35-item__title', text: title }),
        el('div', { class: 'v35-item__meta', text: metaParts.filter(Boolean).join(' · ') }),
        timeText ? el('div', { class: 'v35-item__time', text: timeText }) : null,
        el('div', { class: 'v35-item__body' }, bodyNode, text ? expandBtn : null),
      ),
      el('div', { class: 'v35-item__actions' }, delBtn),
    );

    row.addEventListener('click', toggle);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
    return row;
  }

  function render(items) {
    clear(listHost);
    if (!items.length) {
      listHost.append(
        el('div', { class: 'empty-state v35-empty' },
          el('div', { class: 'empty-state__icon' }, svgIcon('folder', 22)),
          el('div', { class: 'empty-state__title', text: '此分类没有项目' }),
          el('p', { class: 'empty-state__text', text: 'MioAgent 产生的内容会自动收录在这里。' }),
        ),
      );
      return;
    }
    for (const item of items) {
      listHost.append(libraryRow(item && typeof item === 'object' ? item : {}));
    }
  }

  async function load(force) {
    if (loading) return;
    if (!force && Date.now() - lastLoadedAt < LOAD_INTERVAL_MS) return;
    loading = true;
    lastLoadedAt = Date.now();
    statusNode.textContent = '载入中…';
    try {
      const payload = await call('listLibrary', activeKind === 'all' ? '' : activeKind);
      render(asList(payload));
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(`载入媒体库失败：${errorText(error)}`, 'error');
    } finally {
      loading = false;
    }
  }

  function update(state) {
    if (state && state.view && state.view !== VIEW_ID) return;
    void load(false);
  }

  return { el: root, update };
}
