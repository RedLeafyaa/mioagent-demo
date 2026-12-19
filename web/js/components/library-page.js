/* ==========================================================================
   MioAgent v3.5 — library page (kind filter + list + expand + delete)
   Zero-build ES module. All text via el()/textContent — no HTML strings.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t, getLocale } from '../i18n.js';

const VIEW_ID = 'library';
const LOAD_INTERVAL_MS = 3000;
const TEXT_PREVIEW = 160;
const KINDS = [
  { value: 'all', labelKey: 'library.all' },
  { value: 'document', labelKey: 'library.document' },
  { value: 'file', labelKey: 'library.file' },
  { value: 'capture', labelKey: 'library.capture' },
];
const KIND_LABELS = {
  document: 'library.document',
  file: 'library.file',
  capture: 'library.capture',
  style: 'library.style',
};
const SEARCH_SOURCE_LABELS = {
  library: 'library.title',
  upload: 'library.upload',
  artifact: 'library.artifact',
};

function kindLabel(kind) {
  const key = KIND_LABELS[String(kind || '')];
  return key ? t(key) : String(kind || t('library.other'));
}

function formatItemTime(value) {
  const raw = typeof value === 'number' || /^\d+$/.test(String(value)) ? Number(value) : String(value);
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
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
  const key = SEARCH_SOURCE_LABELS[String(sourceType || '')];
  return key ? t(key) : t('library.material');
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
    if (typeof fn !== 'function') throw new Error(t('common.apiNotReady', { name }));
    return fn.apply(api, args);
  }

  // --- Kind filter ---------------------------------------------------------
  const filterButtons = new Map();
  const filterBar = el('div', {
    class: 'v35-filter',
    attrs: { role: 'group', 'aria-label': t('library.filterAria') },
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
      text: t(kind.labelKey),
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
    placeholder: t('library.searchPlaceholder'),
    attrs: {
      'aria-label': t('library.searchAria'),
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
    text: t('library.clear'),
    attrs: { 'aria-label': t('library.clearAria') },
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
    attrs: { 'aria-label': t('library.searchAriaShort') },
  }, svgIcon('search', 16), el('span', { text: t('library.search') })),
  clearBtn);
  const searchResultsHost = el('div', {
    class: 'kn-results kn-hidden',
    attrs: { 'aria-live': 'polite' },
  });

  const root = el(
    'section',
    { class: 'v35-page v35-page--library', attrs: { role: 'region', 'aria-label': t('library.title') } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('folder', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: t('library.title') }),
          el('p', {
            class: 'v35-page__subtitle',
            text: t('library.subtitle'),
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
      if (result && result.ok === false) throw new Error(result.message || result.error || t('common.delete'));
      notify(t('library.deleted', { title: preview(title, 24) }), 'success');
      void load(true);
    } catch (error) {
      notify(t('common.deleteFailed', { detail: errorText(error) }), 'error');
    }
  }

  function libraryRow(item) {
    const id = String(item.id || '');
    const title = String(item.title || item.name || t('library.untitled'));
    const text = String(item.text || '');
    const timeText = formatItemTime(item.createdAt);
    const metaParts = [kindLabel(item.kind)];
    if (item.name) metaParts.push(String(item.name));
    if (item.mime) metaParts.push(String(item.mime));

    const bodyNode = el('div', {
      class: 'v35-item__code v35-item__code--wrap',
      text: text ? preview(text, TEXT_PREVIEW) : t('library.noText'),
    });
    let expanded = false;
    const expandBtn = el('button', {
      class: 'btn btn--ghost btn--sm',
      type: 'button',
      text: text.length > TEXT_PREVIEW ? t('library.expand') : t('library.collapse'),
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
      attrs: { 'aria-label': t('library.deleteAria', { title }), title: t('library.delete') },
      on: {
        click: (event) => {
          event.stopPropagation();
          void remove(id, title);
        },
      },
    }, svgIcon('trash', 16));

    function toggle() {
      expanded = !expanded;
      bodyNode.textContent = expanded ? (text || t('library.noText')) : preview(text, TEXT_PREVIEW);
      if (text) {
        expandBtn.textContent = expanded ? t('library.collapse') : t('library.expand');
        expandBtn.setAttribute('aria-expanded', String(expanded));
      }
      row.setAttribute(
        'aria-label',
        `${expanded ? t('library.collapse') : t('library.expand')} ${title}`,
      );
    }

    const row = el(
      'article',
      { class: 'v35-item card v35-item--clickable', tabIndex: 0, attrs: { role: 'button', 'aria-label': `${t('library.expand')} ${title}` } },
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
          el('div', { class: 'empty-state__title', text: t('library.emptyTitle') }),
          el('p', { class: 'empty-state__text', text: t('library.emptyText') }),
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
    const title = String(data.title || data.name || t('library.untitledMaterial'));
    const snippet = String(data.snippet || '');
    const sourceType = String(data.sourceType || '');
    const conversationId = String(data.conversationId || '');
    const metaParts = [sourceLabel(sourceType)];
    if (conversationId) {
      metaParts.push(t('library.conversation', { id: preview(conversationId, 22) }));
    }

    const reader = el('div', { class: 'kn-result__reader kn-hidden' });
    const readBtn = el('button', {
      class: 'btn btn--ghost btn--sm kn-result__read',
      type: 'button',
      text: t('library.viewOriginal'),
      attrs: { 'aria-expanded': 'false' },
    });
    let expanded = false;
    let loaded = false;

    async function toggleRead() {
      expanded = !expanded;
      reader.classList.toggle('kn-hidden', !expanded);
      readBtn.textContent = expanded ? t('library.hideOriginal') : t('library.viewOriginal');
      readBtn.setAttribute('aria-expanded', String(expanded));
      if (!expanded || loaded) return;
      loaded = true;
      reader.textContent = t('library.reading');
      const api = ctx && ctx.api;
      if (!api || typeof api.readKnowledge !== 'function') {
        loaded = false;
        reader.textContent = t('library.readNotWired');
        return;
      }
      try {
        const payload = await api.readKnowledge(sourceId, { maxChars: 4000, offset: 0 });
        const source = payload && typeof payload === 'object' && payload.source
          ? payload.source
          : payload;
        const text = source && typeof source.text === 'string' ? source.text : '';
        reader.textContent = text || t('library.noOriginal');
        if (payload && payload.truncated) {
          reader.append(el('div', {
            class: 'kn-result__note',
            text: t('library.truncated'),
          }));
        }
      } catch (error) {
        loaded = false;
        reader.textContent = t('library.readFailed', { detail: errorText(error) });
      }
    }

    readBtn.addEventListener('click', () => { void toggleRead(); });
    if (!sourceId) readBtn.disabled = true;

    return el('article', { class: 'kn-result' },
      el('div', { class: 'kn-result__head' },
        el('div', { class: 'kn-result__title', text: title }),
        el('div', { class: 'kn-result__meta', text: metaParts.filter(Boolean).join(' · ') }),
      ),
      el('p', { class: 'kn-result__snippet', text: snippet || t('library.noSnippet') }),
      el('div', { class: 'kn-result__actions' }, readBtn),
      reader,
    );
  }

  function renderSearchResults(items, query) {
    clear(searchResultsHost);
    if (!items.length) {
      searchResultsHost.append(emptySearchBlock(
        t('library.noResults'),
        t('library.noResultsText', { query: preview(query, 30) }),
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
        t('library.searchNotWired'),
        t('library.searchNotWiredText'),
      ));
      statusNode.textContent = t('library.searchNotWiredShort');
      return;
    }

    statusNode.textContent = t('library.searching');
    try {
      const payload = await api.searchKnowledge(query);
      if (seq !== searchSeq) return;
      const items = asSearchList(payload);
      renderSearchResults(items, query);
      if (!items.length) {
        statusNode.textContent = t('library.searchNoResultsShort');
        return;
      }
      const stats = payload && typeof payload === 'object' ? payload.stats : null;
      const indexText = stats && Number.isFinite(stats.documents)
        ? t('library.searchIndexed', {
            documents: stats.documents,
            chunks: Number.isFinite(stats.chunks) ? stats.chunks : 0,
          })
        : '';
      statusNode.textContent = t('library.searchFound', {
        count: items.length,
        index: indexText,
      });
    } catch (error) {
      if (seq !== searchSeq) return;
      clear(searchResultsHost);
      searchResultsHost.append(emptySearchBlock(t('library.searchFailed'), errorText(error)));
      statusNode.textContent = '';
      notify(t('library.searchFailedDetail', { detail: errorText(error) }), 'error');
    }
  }

  async function load(force) {
    if (loading) return;
    if (!force && Date.now() - lastLoadedAt < LOAD_INTERVAL_MS) return;
    loading = true;
    lastLoadedAt = Date.now();
    statusNode.textContent = t('common.loading');
    try {
      const payload = await call('listLibrary', activeKind === 'all' ? '' : activeKind);
      render(asList(payload));
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(t('library.loadFailed', { detail: errorText(error) }), 'error');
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
