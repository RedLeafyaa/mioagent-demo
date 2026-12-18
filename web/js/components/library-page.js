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
const SEARCH_SOURCE_LABELS = {
  library: '媒体库',
  upload: '上传文件',
  artifact: '工作区文件',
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

function asSearchList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.items)) return payload.items;
    if (Array.isArray(payload.hits)) return payload.hits;
    if (payload.data && typeof payload.data === 'object') {
      if (Array.isArray(payload.data.items)) return payload.data.items;
      if (Array.isArray(payload.data.hits)) return payload.data.hits;
    }
  }
  return [];
}

function sourceLabel(sourceType) {
  return SEARCH_SOURCE_LABELS[String(sourceType || '')] || '资料';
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

  // --- v4.8 knowledge search ----------------------------------------------
  // Calls ctx.api.searchKnowledge?.(q) / readKnowledge?.(sourceId, options).
  // Both are optional until the lead wires api-client; the UI degrades to a
  // clear "not wired" state instead of throwing.
  const searchInput = el('input', {
    class: 'kn-search__input',
    type: 'search',
    placeholder: '搜索我的资料/历史答案',
    attrs: {
      'aria-label': '搜索我的资料与历史答案',
      autocomplete: 'off',
      spellcheck: 'false',
      enterkeyhint: 'search',
    },
    on: {
      input: () => {
        if (!searchInput.value.trim() && searchQuery) void runSearch('');
      },
    },
  });
  const clearBtn = el('button', {
    class: 'kn-search__clear btn btn--ghost btn--sm kn-hidden',
    type: 'button',
    text: '清空',
    attrs: { 'aria-label': '清空搜索并返回媒体库列表' },
    on: {
      click: () => {
        searchInput.value = '';
        void runSearch('');
        try { searchInput.focus(); } catch { /* ignore */ }
      },
    },
  });
  const searchForm = el('form', {
    class: 'kn-search',
    attrs: { role: 'search' },
    on: {
      submit: (event) => {
        event.preventDefault();
        void runSearch(searchInput.value);
      },
    },
  },
  searchInput,
  el('button', {
    class: 'kn-search__submit btn btn--ghost btn--sm',
    type: 'submit',
    attrs: { 'aria-label': '搜索资料' },
  }, svgIcon('search', 16), el('span', { text: '搜索' })),
  clearBtn);
  const searchResultsHost = el('div', {
    class: 'kn-results kn-hidden',
    attrs: { 'aria-live': 'polite' },
  });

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
        searchForm,
        filterBar,
        statusNode,
        searchResultsHost,
        listHost,
      ),
    ),
  );

  let lastLoadedAt = 0;
  let loading = false;
  let searchQuery = '';
  let searchSeq = 0;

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

  // --- search rendering / state -------------------------------------------
  function emptySearchBlock(title, text) {
    return el('div', { class: 'empty-state v35-empty kn-empty' },
      el('div', { class: 'empty-state__icon' }, svgIcon('search', 22)),
      el('div', { class: 'empty-state__title', text: title }),
      el('p', { class: 'empty-state__text', text }),
    );
  }

  function searchResultRow(item) {
    const data = item && typeof item === 'object' ? item : {};
    const sourceId = String(data.sourceId || '');
    const title = String(data.title || data.name || '未命名资料');
    const snippet = String(data.snippet || '');
    const sourceType = String(data.sourceType || '');
    const conversationId = String(data.conversationId || '');
    const metaParts = [sourceLabel(sourceType)];
    if (conversationId) metaParts.push(`会话 ${preview(conversationId, 22)}`);

    const reader = el('div', { class: 'kn-result__reader kn-hidden' });
    const readBtn = el('button', {
      class: 'btn btn--ghost btn--sm kn-result__read',
      type: 'button',
      text: '查看原文',
      attrs: { 'aria-expanded': 'false' },
    });
    let expanded = false;
    let loaded = false;

    async function toggleRead() {
      expanded = !expanded;
      reader.classList.toggle('kn-hidden', !expanded);
      readBtn.textContent = expanded ? '收起原文' : '查看原文';
      readBtn.setAttribute('aria-expanded', String(expanded));
      if (!expanded || loaded) return;
      loaded = true;
      reader.textContent = '载入原文中…';
      const api = ctx && ctx.api;
      if (!api || typeof api.readKnowledge !== 'function') {
        loaded = false;
        reader.textContent = '原文读取接口尚未接线（需要网关 API）。';
        return;
      }
      try {
        const payload = await api.readKnowledge(sourceId, { maxChars: 4000, offset: 0 });
        const source = payload && typeof payload === 'object' && payload.source
          ? payload.source
          : payload;
        const text = source && typeof source.text === 'string' ? source.text : '';
        reader.textContent = text || '（没有可显示的原文）';
        if (payload && payload.truncated) {
          reader.append(el('div', {
            class: 'kn-result__note',
            text: '已截断，仅显示前 4000 字。',
          }));
        }
      } catch (error) {
        loaded = false;
        reader.textContent = `读取失败：${errorText(error)}`;
      }
    }

    readBtn.addEventListener('click', () => { void toggleRead(); });
    if (!sourceId) readBtn.disabled = true;

    return el('article', { class: 'kn-result' },
      el('div', { class: 'kn-result__head' },
        el('div', { class: 'kn-result__title', text: title }),
        el('div', { class: 'kn-result__meta', text: metaParts.filter(Boolean).join(' · ') }),
      ),
      el('p', { class: 'kn-result__snippet', text: snippet || '（没有可显示的片段）' }),
      el('div', { class: 'kn-result__actions' }, readBtn),
      reader,
    );
  }

  function renderSearchResults(items, query) {
    clear(searchResultsHost);
    if (!items.length) {
      searchResultsHost.append(emptySearchBlock(
        '没有找到相关资料',
        `没有与「${preview(query, 30)}」匹配的资料。换个关键词，或清空搜索返回媒体库列表。`,
      ));
      return;
    }
    for (const item of items) searchResultsHost.append(searchResultRow(item));
  }

  async function runSearch(raw) {
    const query = String(raw || '').trim();
    searchQuery = query;
    clearBtn.classList.toggle('kn-hidden', !query);
    const seq = ++searchSeq;

    if (!query) {
      clear(searchResultsHost);
      searchResultsHost.classList.add('kn-hidden');
      filterBar.classList.remove('kn-hidden');
      listHost.classList.remove('kn-hidden');
      statusNode.textContent = '';
      await load(true);
      return;
    }

    filterBar.classList.add('kn-hidden');
    listHost.classList.add('kn-hidden');
    searchResultsHost.classList.remove('kn-hidden');
    clear(searchResultsHost);

    const api = ctx && ctx.api;
    if (!api || typeof api.searchKnowledge !== 'function') {
      searchResultsHost.append(emptySearchBlock(
        '搜索功能尚未接线',
        '搜索接口尚未接入，仍可清空搜索后按分类浏览媒体库。',
      ));
      statusNode.textContent = '搜索接口尚未接线。';
      return;
    }

    statusNode.textContent = '搜索中…';
    try {
      const payload = await api.searchKnowledge(query);
      if (seq !== searchSeq) return;
      const items = asSearchList(payload);
      renderSearchResults(items, query);
      if (!items.length) {
        statusNode.textContent = '没有找到相关资料。';
        return;
      }
      const stats = payload && typeof payload === 'object' ? payload.stats : null;
      const indexText = stats && Number.isFinite(stats.documents)
        ? ` · 已索引 ${stats.documents} 篇 / ${Number.isFinite(stats.chunks) ? stats.chunks : 0} 段`
        : '';
      statusNode.textContent = `找到 ${items.length} 条相关资料${indexText}`;
    } catch (error) {
      if (seq !== searchSeq) return;
      clear(searchResultsHost);
      searchResultsHost.append(emptySearchBlock('搜索失败', errorText(error)));
      statusNode.textContent = '';
      notify(`搜索失败：${errorText(error)}`, 'error');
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
    if (searchQuery) return; // keep active search results on periodic updates
    void load(false);
  }

  return { el: root, update };
}
