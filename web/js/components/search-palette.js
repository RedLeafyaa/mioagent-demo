/* ==========================================================================
   MioAgent v85 — global search / command palette (⌘K / Ctrl+K)

   One surface for "find my things":
     - conversations: titles + message bodies from local snapshots
     - knowledge:     existing /api/mirror/knowledge/search (account scoped)
     - pages / commands: NAV_ITEMS + a few app actions

   No backend changes. All text is rendered with el()/textContent; matches are
   wrapped in <mark> by building nodes (never innerHTML).
   ========================================================================== */

import { el, clear, svgIcon, formatRelative } from '../utils/dom.js';
import { t } from '../i18n.js';
import { NAV_ITEMS } from './desktop-rail.js';
import { loadConversationState } from '../state/conversations.js';

const MAX_CONVERSATION_RESULTS = 8;
const MAX_MESSAGE_HITS_PER_CONVERSATION = 2;
const MAX_KNOWLEDGE_RESULTS = 8;
const MAX_PAGE_RESULTS = 8;
const SNIPPET_CONTEXT = 36;
const DEFAULT_DEBOUNCE_MS = 220;
const SOURCE_LABEL_KEYS = {
  library: 'library.title',
  upload: 'library.upload',
  artifact: 'library.artifact',
};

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

function errorText(error) {
  if (!error) return t('common.unknownError');
  if (typeof error === 'string') return error.slice(0, 200);
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : null;
  const message = error.message || (payload && payload.message) || error.error || error.code;
  return String(message || error).slice(0, 200);
}

function sourceLabel(sourceType) {
  const key = SOURCE_LABEL_KEYS[String(sourceType || '')];
  if (key) return t(key);
  return String(sourceType || '') || t('library.title');
}

/** Build a span with the first case-insensitive match wrapped in <mark>. */
function highlightNode(text, query) {
  const value = String(text == null ? '' : text);
  const needle = String(query == null ? '' : query).trim();
  if (!needle) return el('span', { text: value });
  const lower = value.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const at = lower.indexOf(lowerNeedle);
  if (at < 0) return el('span', { text: value });
  const node = el('span', { class: 'search-palette__snippet-text' });
  if (at > 0) node.append(value.slice(0, at));
  node.append(
    el('mark', {
      class: 'search-palette__mark',
      text: value.slice(at, at + needle.length),
    }),
  );
  if (at + needle.length < value.length) node.append(value.slice(at + needle.length));
  return node;
}

function dispatchDomEvent(node, type) {
  if (!node || typeof node.dispatchEvent !== 'function') return;
  let event = null;
  try {
    event = new Event(type, { bubbles: true, cancelable: true });
  } catch {
    event = {
      type,
      bubbles: true,
      cancelable: true,
      target: node,
      preventDefault() {},
      stopPropagation() {},
    };
  }
  node.dispatchEvent(event);
}

function locateMessageNode(messageId, messageText) {
  if (messageId) {
    try {
      const escaped = String(messageId).replace(/["\\]/g, '\\$&');
      const byId = document.querySelector(`[data-message-id="${escaped}"]`);
      if (byId) return byId.closest('.msg') || byId;
    } catch {
      /* fall through to text matching */
    }
  }
  const full = String(messageText || '').replace(/\s+/g, ' ').trim();
  if (!full) return null;
  // Markdown-rendered bubbles may not match the raw snapshot byte-for-byte;
  // try the full prefix first, then a short prefix that survives formatting.
  const needles = [full.slice(0, 80), full.slice(0, 24)].filter(Boolean);
  let bubbles = [];
  try {
    bubbles = Array.from(document.querySelectorAll('.msg__bubble'));
  } catch {
    bubbles = [];
  }
  for (const needle of needles) {
    for (const bubble of bubbles) {
      const value = String(bubble.textContent || '').replace(/\s+/g, ' ').trim();
      if (!value) continue;
      if (value === needle || value.includes(needle)) {
        return (typeof bubble.closest === 'function' && bubble.closest('.msg')) || bubble;
      }
    }
  }
  return null;
}

function highlightMessageNode(node) {
  if (!node) return;
  try {
    node.classList.add('is-search-hit');
  } catch {
    /* ignore */
  }
  try {
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    try {
      node.classList.remove('is-search-hit');
    } catch {
      /* ignore */
    }
  }, 2400);
}

export function createSearchPalette(ctx, options = {}) {
  const debounceMs = Number.isFinite(options.debounceMs)
    ? Math.max(0, options.debounceMs)
    : DEFAULT_DEBOUNCE_MS;

  let openState = false;
  let previousFocus = null;
  let activeIndex = 0;
  let flat = [];
  let knowledgeTimer = null;
  let knowledgeSeq = 0;
  let knowledge = { status: 'idle', query: '', items: [], error: '' };
  let indexCache = null;
  let indexSignature = '';
  let indexConversationsRef = null;

  const input = el('input', {
    type: 'search',
    class: 'search-palette__input',
    placeholder: t('search.placeholder'),
    attrs: {
      'aria-label': t('search.aria'),
      'aria-controls': 'search-palette-results',
      'aria-expanded': 'true',
      'aria-autocomplete': 'list',
      role: 'combobox',
      autocomplete: 'off',
      spellcheck: 'false',
      enterkeyhint: 'search',
    },
  });

  const closeBtn = el(
    'button',
    {
      class: 'search-palette__close',
      type: 'button',
      attrs: { 'aria-label': t('common.close'), title: t('common.close') },
      on: { click: () => close() },
    },
    svgIcon('x', 16),
  );

  const head = el(
    'div',
    { class: 'search-palette__head' },
    el('span', { class: 'search-palette__head-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('search', 18)),
    input,
    closeBtn,
  );

  const resultsHost = el('div', {
    class: 'search-palette__results',
    attrs: {
      id: 'search-palette-results',
      role: 'listbox',
      'aria-label': t('search.aria'),
      'aria-live': 'polite',
    },
  });

  const hintMove = el('span', { class: 'search-palette__hint', text: t('search.hintMove') });
  const hintOpen = el('span', { class: 'search-palette__hint', text: t('search.hintOpen') });
  const hintClose = el('span', { class: 'search-palette__hint', text: t('search.hintClose') });
  const foot = el('div', { class: 'search-palette__foot' }, hintMove, hintOpen, hintClose);

  const dialog = el(
    'div',
    {
      class: 'search-palette',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('search.aria') },
    },
    head,
    resultsHost,
    foot,
  );

  const backdrop = el('div', {
    class: 'search-palette__backdrop',
    attrs: { 'aria-hidden': 'true' },
  });

  const root = el(
    'div',
    { class: 'search-palette-layer', attrs: { 'aria-hidden': 'true' } },
    backdrop,
    dialog,
  );
  root.inert = true;
  backdrop.addEventListener('click', () => close());
  input.addEventListener('input', () => handleQuery());

  // ---------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------
  function getState() {
    try {
      if (ctx.store && typeof ctx.store.getState === 'function') return ctx.store.getState() || {};
    } catch {
      /* ignore */
    }
    return ctx.state || {};
  }

  function conversationSignature(conversations) {
    return conversations
      .map((item) => `${item.id}:${item.kind}:${item.title}:${item.updatedAt || ''}`)
      .join('|');
  }

  function loadConversationIndex(state) {
    const conversations = Array.isArray(state.conversations) ? state.conversations : [];
    const signature = conversationSignature(conversations);
    if (
      indexCache &&
      indexConversationsRef === conversations &&
      signature === indexSignature
    ) {
      return indexCache;
    }
    const entries = conversations.map((item) => {
      let messages = [];
      try {
        const snapshot = loadConversationState(item.id);
        if (snapshot && Array.isArray(snapshot.messages)) {
          messages = snapshot.messages
            .filter((message) => message && typeof message.text === 'string' && message.text.trim())
            .map((message) => ({
              id: String(message.id || ''),
              role: String(message.role || ''),
              text: message.text,
            }));
        }
      } catch {
        messages = [];
      }
      return {
        id: String(item.id || ''),
        kind: item.kind === 'main' ? 'main' : 'sub',
        title: String(item.title || ''),
        updatedAt: Number(item.updatedAt) || 0,
        messages,
      };
    });
    indexCache = entries;
    indexSignature = signature;
    indexConversationsRef = conversations;
    return entries;
  }

  function searchConversations(lowerQuery, state) {
    const entries = loadConversationIndex(state);
    const titleHits = [];
    const messageHits = [];
    for (const entry of entries) {
      if (entry.title.toLowerCase().includes(lowerQuery)) {
        titleHits.push({
          conversationId: entry.id,
          kind: entry.kind,
          title: entry.title,
          matchKind: 'title',
          messageId: '',
          messageText: '',
          snippet: entry.title,
          role: '',
          updatedAt: entry.updatedAt,
        });
      }
    }
    titleHits.sort((a, b) => b.updatedAt - a.updatedAt);
    const byRecent = [...entries].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const entry of byRecent) {
      let count = 0;
      for (let i = entry.messages.length - 1; i >= 0 && count < MAX_MESSAGE_HITS_PER_CONVERSATION; i -= 1) {
        const message = entry.messages[i];
        const textLower = message.text.toLowerCase();
        const at = textLower.indexOf(lowerQuery);
        if (at < 0) continue;
        count += 1;
        const start = Math.max(0, at - SNIPPET_CONTEXT);
        const end = Math.min(message.text.length, at + lowerQuery.length + SNIPPET_CONTEXT);
        const snippet = `${start > 0 ? '…' : ''}${message.text
          .slice(start, end)
          .replace(/\s+/g, ' ')
          .trim()}${end < message.text.length ? '…' : ''}`;
        messageHits.push({
          conversationId: entry.id,
          kind: entry.kind,
          title: entry.title,
          matchKind: 'message',
          messageId: message.id,
          messageText: message.text,
          snippet,
          role: message.role,
          updatedAt: entry.updatedAt,
        });
      }
    }
    const all = [...titleHits, ...messageHits];
    return { items: all.slice(0, MAX_CONVERSATION_RESULTS), total: all.length };
  }

  function pageEntries() {
    const entries = [];
    for (const item of NAV_ITEMS) {
      if (!item || item.id === 'search') continue;
      const label = t(item.tipKey);
      entries.push({
        type: 'page',
        id: `page:${item.id}`,
        icon: item.icon || 'search',
        label,
        sub: t('search.pageSub'),
        keywords: `${item.id} ${label}`,
        run: () => runAction(() => ctx.actions?.setView?.(item.id)),
      });
    }
    return entries;
  }

  function commandEntries() {
    return [
      {
        type: 'command',
        id: 'cmd:new',
        icon: 'plus',
        label: t('search.cmdNew'),
        sub: t('search.cmdNewSub'),
        keywords: 'new chat conversation 新建 会话',
        run: () => runAction(() => ctx.actions?.newConversation?.()),
      },
      {
        type: 'command',
        id: 'cmd:settings',
        icon: 'settings',
        label: t('search.cmdSettings'),
        sub: t('search.cmdSettingsSub'),
        keywords: 'settings preferences 设置 偏好',
        run: () => runAction(() => ctx.actions?.openSettings?.()),
      },
      {
        type: 'command',
        id: 'cmd:switchUser',
        icon: 'user',
        label: t('search.cmdSwitchUser'),
        sub: t('search.cmdSwitchUserSub'),
        keywords: 'switch account user 切换 账号 用户',
        run: () => runAction(() => ctx.actions?.openSwitchUser?.()),
      },
      {
        type: 'command',
        id: 'cmd:activity',
        icon: 'activity',
        label: t('search.cmdActivity'),
        sub: t('search.cmdActivitySub'),
        keywords: 'activity tasks 活动 任务',
        run: () =>
          runAction(() => {
            const fn = ctx.actions?.showActivity || ctx.actions?.openActivity;
            if (typeof fn === 'function') fn();
          }),
      },
      {
        type: 'command',
        id: 'cmd:browser',
        icon: 'globe',
        label: t('search.cmdBrowser'),
        sub: t('search.cmdBrowserSub'),
        keywords: 'browser 浏览器',
        run: () => runAction(() => ctx.actions?.openBrowser?.()),
      },
    ];
  }

  function quickEntries() {
    const pages = pageEntries();
    const commands = commandEntries();
    return [
      commands.find((entry) => entry.id === 'cmd:new'),
      commands.find((entry) => entry.id === 'cmd:settings'),
      pages.find((entry) => entry.id === 'page:library'),
      commands.find((entry) => entry.id === 'cmd:switchUser'),
    ].filter(Boolean);
  }

  function matchesQuery(entry, lowerQuery) {
    const haystack = `${entry.label || ''} ${entry.sub || ''} ${entry.keywords || ''} ${entry.id || ''}`.toLowerCase();
    return haystack.includes(lowerQuery);
  }

  // ---------------------------------------------------------------------
  // Knowledge search (existing API; debounced + sequenced)
  // ---------------------------------------------------------------------
  async function runKnowledgeSearch(query) {
    const api = ctx && ctx.api;
    const seq = ++knowledgeSeq;
    if (!api || typeof api.searchKnowledge !== 'function') {
      if (!openState) return;
      knowledge = { status: 'unavailable', query, items: [], error: '' };
      render();
      return;
    }
    try {
      const payload = await api.searchKnowledge(query, 20);
      if (seq !== knowledgeSeq || !openState) return;
      if (String(input.value || '').trim() !== query) return;
      const items = asSearchList(payload).slice(0, MAX_KNOWLEDGE_RESULTS);
      knowledge = { status: 'done', query, items, error: '' };
      render();
    } catch (error) {
      if (seq !== knowledgeSeq || !openState) return;
      knowledge = { status: 'error', query, items: [], error: errorText(error) };
      render();
    }
  }

  function retryKnowledge(query) {
    if (!openState) return;
    knowledge = { status: 'loading', query, items: [], error: '' };
    render();
    knowledgeSeq += 1;
    const seq = knowledgeSeq;
    const api = ctx && ctx.api;
    if (!api || typeof api.searchKnowledge !== 'function') {
      knowledge = { status: 'unavailable', query, items: [], error: '' };
      render();
      return;
    }
    Promise.resolve()
      .then(() => api.searchKnowledge(query, 20))
      .then((payload) => {
        if (seq !== knowledgeSeq || !openState) return;
        knowledge = {
          status: 'done',
          query,
          items: asSearchList(payload).slice(0, MAX_KNOWLEDGE_RESULTS),
          error: '',
        };
        render();
      })
      .catch((error) => {
        if (seq !== knowledgeSeq || !openState) return;
        knowledge = { status: 'error', query, items: [], error: errorText(error) };
        render();
      });
  }

  // ---------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------
  function runAction(fn) {
    close();
    try {
      const result = fn();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      /* one broken action must not break the palette */
    }
  }

  function openConversationResult(hit) {
    const conversationId = String((hit && hit.conversationId) || '');
    const messageId = String((hit && hit.messageId) || '');
    const messageText = String((hit && hit.messageText) || '');
    close();
    if (!conversationId) return;
    const actions = ctx.actions || {};
    try {
      if (typeof actions.openConversation === 'function') {
        actions.openConversation(conversationId);
      } else {
        if (typeof actions.switchConversation === 'function') actions.switchConversation(conversationId);
        if (typeof actions.setView === 'function') actions.setView('chat');
      }
    } catch {
      /* ignore */
    }
    if (!messageText && !messageId) return;
    let attempts = 0;
    const tryLocate = () => {
      const node = locateMessageNode(messageId, messageText);
      if (node) {
        highlightMessageNode(node);
        return;
      }
      attempts += 1;
      if (attempts < 8) setTimeout(tryLocate, 90);
    };
    setTimeout(tryLocate, 60);
  }

  function openKnowledgeSearch(query) {
    const q = String(query || '').trim();
    close();
    try {
      ctx.actions?.setView?.('library');
    } catch {
      /* ignore */
    }
    if (!q) return;
    const apply = () => {
      try {
        const target = document.querySelector('.kn-search__input');
        if (!target) return false;
        target.value = q;
        dispatchDomEvent(target, 'input');
        const form = typeof target.closest === 'function' ? target.closest('form') : null;
        if (form) dispatchDomEvent(form, 'submit');
        try {
          target.focus?.({ preventScroll: true });
        } catch {
          /* ignore */
        }
        return true;
      } catch {
        return false;
      }
    };
    const schedule = () => {
      if (apply()) return;
      setTimeout(() => {
        apply();
      }, 60);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(schedule);
    else setTimeout(schedule, 0);
  }

  // ---------------------------------------------------------------------
  // Entries
  // ---------------------------------------------------------------------
  function conversationEntry(hit, query) {
    const title = hit.title || t('search.untitledConversation');
    const relative = formatRelative(hit.updatedAt);
    const sub =
      hit.matchKind === 'title'
        ? [t('search.matchTitle'), hit.kind === 'main' ? t('drawer.mainConversation') : relative]
            .filter(Boolean)
            .join(' · ')
        : [hit.role === 'user' ? t('search.roleUser') : t('search.roleAgent'), relative]
            .filter(Boolean)
            .join(' · ');
    return {
      type: 'conversation',
      icon: hit.matchKind === 'title' ? 'message' : 'search',
      label: title,
      titleNode: highlightNode(title, query),
      sub,
      snippetNode: hit.matchKind === 'message' ? highlightNode(hit.snippet, query) : null,
      run: () => openConversationResult(hit),
    };
  }

  function recentConversationEntries(state) {
    const conversations = (Array.isArray(state.conversations) ? state.conversations : [])
      .slice()
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .slice(0, 5);
    return conversations.map((item) => {
      const title = String(item.title || t('search.untitledConversation'));
      return {
        type: 'conversation',
        icon: item.kind === 'main' ? 'lock' : 'message',
        label: title,
        titleNode: el('span', { text: title }),
        sub:
          item.kind === 'main'
            ? t('drawer.mainConversation')
            : formatRelative(item.updatedAt),
        snippetNode: null,
        run: () =>
          openConversationResult({
            conversationId: item.id,
            messageId: '',
            messageText: '',
          }),
      };
    });
  }

  function knowledgeEntry(item, query) {
    const data = item && typeof item === 'object' ? item : {};
    const title = String(data.title || data.name || t('library.untitledMaterial'));
    const snippet = String(data.snippet || '');
    return {
      type: 'knowledge',
      icon: 'folder',
      label: title,
      titleNode: highlightNode(title, query),
      sub: sourceLabel(data.sourceType),
      snippetNode: snippet ? highlightNode(snippet, query) : null,
      run: () => openKnowledgeSearch(query),
    };
  }

  function buildKnowledgeSection(query) {
    const items = [];
    let note = '';
    let error = '';
    let retry = null;
    if (knowledge.status === 'loading') {
      note = t('search.knowledgeLoading');
    } else if (knowledge.status === 'unavailable') {
      note = t('search.knowledgeNotWired');
    } else if (knowledge.status === 'error') {
      error = t('search.knowledgeFailed', { detail: knowledge.error || t('common.unknownError') });
      retry = () => retryKnowledge(query);
    } else if (knowledge.status === 'done') {
      if (!knowledge.items.length) return null;
      for (const item of knowledge.items) items.push(knowledgeEntry(item, query));
    } else {
      return null;
    }
    if (!items.length && !note && !error) return null;
    return {
      key: 'knowledge',
      title: t('search.groups.knowledge'),
      items,
      note,
      error,
      retry,
    };
  }

  // ---------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------
  function optionNode(entry, index) {
    return el(
      'button',
      {
        class: 'search-palette__option',
        type: 'button',
        attrs: {
          role: 'option',
          id: `search-palette-option-${index}`,
          'aria-selected': 'false',
          tabindex: '-1',
        },
        on: {
          click: () => {
            activeIndex = index;
            syncActive();
            runItem(entry);
          },
          mouseenter: () => {
            activeIndex = index;
            syncActive();
          },
        },
      },
      el(
        'span',
        { class: 'search-palette__option-icon', attrs: { 'aria-hidden': 'true' } },
        svgIcon(entry.icon || 'search', 16),
      ),
      el(
        'span',
        { class: 'search-palette__option-body' },
        el(
          'span',
          { class: 'search-palette__option-title' },
          entry.titleNode || el('span', { text: entry.label || '' }),
        ),
        entry.sub ? el('span', { class: 'search-palette__option-meta', text: entry.sub }) : null,
        entry.snippetNode
          ? el('span', { class: 'search-palette__snippet' }, entry.snippetNode)
          : null,
      ),
    );
  }

  function syncActive() {
    for (let i = 0; i < flat.length; i += 1) {
      const entry = flat[i];
      const active = i === activeIndex;
      entry.node.classList.toggle('is-active', active);
      entry.node.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    const current = flat[activeIndex];
    if (current) {
      input.setAttribute(
        'aria-activedescendant',
        current.node.id || `search-palette-option-${activeIndex}`,
      );
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }

  function runItem(entry) {
    if (!entry || typeof entry.run !== 'function') return;
    try {
      entry.run();
    } catch {
      /* ignore */
    }
  }

  function renderSections(sections) {
    for (const section of sections) {
      const sectionEl = el('section', { class: 'search-palette__section' });
      const titleText = section.items.length
        ? t('search.sectionTitle', { title: section.title, count: section.items.length })
        : section.title;
      sectionEl.append(
        el('div', { class: 'search-palette__section-title', text: titleText }),
      );
      if (section.note) {
        sectionEl.append(el('div', { class: 'search-palette__note', text: section.note }));
      }
      if (section.error) {
        sectionEl.append(
          el('div', {
            class: 'search-palette__note search-palette__note--error',
            attrs: { role: 'alert' },
            text: section.error,
          }),
        );
        if (typeof section.retry === 'function') {
          sectionEl.append(
            el('button', {
              class: 'search-palette__retry',
              type: 'button',
              text: t('common.retry'),
              on: { click: () => section.retry() },
            }),
          );
        }
      }
      for (const entry of section.items) {
        const index = flat.length;
        const node = optionNode(entry, index);
        flat.push({ entry, node });
        sectionEl.append(node);
      }
      resultsHost.append(sectionEl);
    }
    if (activeIndex >= flat.length) activeIndex = flat.length ? flat.length - 1 : 0;
    if (activeIndex < 0) activeIndex = 0;
    syncActive();
  }

  function renderEmpty(query) {
    resultsHost.append(
      el(
        'div',
        { class: 'search-palette__empty' },
        el('div', {
          class: 'search-palette__empty-title',
          text: t('search.noResults', { query }),
        }),
        el('p', { class: 'search-palette__empty-hint', text: t('search.noResultsHint') }),
      ),
    );
    flat = [];
    syncActive();
  }

  function render() {
    const state = getState();
    const query = String(input.value || '').trim();
    const lower = query.toLowerCase();
    const sections = [];
    flat = [];
    clear(resultsHost);

    if (!query) {
      const recent = recentConversationEntries(state);
      if (recent.length) {
        sections.push({ key: 'recent', title: t('search.recent'), items: recent });
      }
      const quick = quickEntries();
      if (quick.length) {
        sections.push({ key: 'commands', title: t('search.commands'), items: quick });
      }
    } else {
      const conv = searchConversations(lower, state);
      if (conv.items.length) {
        sections.push({
          key: 'conversations',
          title: t('search.groups.conversations'),
          items: conv.items.map((hit) => conversationEntry(hit, query)),
        });
      }
      const knowledgeSection = buildKnowledgeSection(query);
      if (knowledgeSection) sections.push(knowledgeSection);
      const pageMatches = [...pageEntries(), ...commandEntries()]
        .filter((entry) => matchesQuery(entry, lower))
        .slice(0, MAX_PAGE_RESULTS);
      if (pageMatches.length) {
        sections.push({
          key: 'pages',
          title: t('search.groups.pages'),
          items: pageMatches.map((entry) => ({
            ...entry,
            titleNode: highlightNode(entry.label, query),
          })),
        });
      }
      if (!sections.length) {
        renderEmpty(query);
        return;
      }
    }

    if (!sections.length) {
      renderEmpty(query);
      return;
    }
    renderSections(sections);
  }

  // ---------------------------------------------------------------------
  // Query / keyboard
  // ---------------------------------------------------------------------
  function handleQuery() {
    const query = String(input.value || '').trim();
    activeIndex = 0;
    knowledgeSeq += 1;
    if (knowledgeTimer) {
      clearTimeout(knowledgeTimer);
      knowledgeTimer = null;
    }
    if (!query) {
      knowledge = { status: 'idle', query: '', items: [], error: '' };
      render();
      return;
    }
    knowledge = { status: 'loading', query, items: [], error: '' };
    render();
    knowledgeTimer = setTimeout(() => {
      knowledgeTimer = null;
      void runKnowledgeSearch(query);
    }, debounceMs);
  }

  function move(delta) {
    if (!flat.length) return;
    activeIndex = (activeIndex + delta + flat.length) % flat.length;
    syncActive();
    const current = flat[activeIndex];
    if (current && current.node && typeof current.node.scrollIntoView === 'function') {
      try {
        current.node.scrollIntoView({ block: 'nearest' });
      } catch {
        /* ignore */
      }
    }
  }

  function onWindowKeydown(event) {
    if (!event) return;
    const key = String(event.key || '');
    const lower = key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && lower === 'k') {
      if (event.isComposing || event.repeat) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (openState) close();
      else open();
      return;
    }
    if (!openState) return;
    if (event.isComposing) return;
    if (key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      close();
      return;
    }
    if (key === 'ArrowDown') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      move(1);
      return;
    }
    if (key === 'ArrowUp') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      move(-1);
      return;
    }
    if (key === 'Enter') {
      // v93 (P2-7): Tab moves focus to the close button; Enter must activate
      // that focused control (native click) instead of running the current
      // result. Only handle Enter when focus is on the search input itself
      // (or no focus owner is tracked in a minimal shim).
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      const target =
        event.target && event.target !== document ? event.target : active;
      const focusedControl =
        target &&
        target !== input &&
        target !== document.body &&
        target !== document.documentElement;
      if (focusedControl) return;
      if (flat.length && flat[activeIndex]) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        runItem(flat[activeIndex].entry);
      }
      return;
    }
    if (key === 'Tab') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      const active = document.activeElement;
      if (active === input) {
        try {
          closeBtn.focus();
        } catch {
          /* ignore */
        }
      } else {
        try {
          input.focus();
        } catch {
          /* ignore */
        }
      }
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onWindowKeydown, true);
  }

  // ---------------------------------------------------------------------
  // Open / close / refresh
  // ---------------------------------------------------------------------
  function open(initialQuery) {
    // v92 (P1-1): a modal sheet (including the 401 login / set-password
    // prompt) owns the top layer; the palette must not open over or under it.
    if (ctx && ctx.sheet && typeof ctx.sheet.isOpen === 'function' && ctx.sheet.isOpen()) {
      return;
    }
    if (typeof document !== 'undefined' && document.body && !root.parentNode) {
      document.body.append(root);
    }
    openState = true;
    // v85 — search is its own surface: never leave the navigation drawer open
    // behind it (Ctrl/Cmd+K can be pressed while the drawer is showing).
    try {
      const current = getState();
      if (
        current &&
        current.ui &&
        current.ui.drawerOpen &&
        ctx.actions &&
        typeof ctx.actions.closeDrawer === 'function'
      ) {
        ctx.actions.closeDrawer();
      }
    } catch {
      /* ignore */
    }
    previousFocus = document.activeElement;
    root.classList.add('is-open');
    root.setAttribute('aria-hidden', 'false');
    root.inert = false;
    input.value = typeof initialQuery === 'string' ? initialQuery : '';
    indexCache = null;
    indexSignature = '';
    indexConversationsRef = null;
    if (knowledgeTimer) {
      clearTimeout(knowledgeTimer);
      knowledgeTimer = null;
    }
    knowledgeSeq += 1;
    knowledge = { status: 'idle', query: '', items: [], error: '' };
    activeIndex = 0;
    handleQuery();
    try {
      input.focus({ preventScroll: true });
      if (typeof input.select === 'function') input.select();
    } catch {
      /* ignore */
    }
  }

  function close() {
    if (!openState) return;
    openState = false;
    if (knowledgeTimer) {
      clearTimeout(knowledgeTimer);
      knowledgeTimer = null;
    }
    knowledgeSeq += 1;
    root.classList.remove('is-open');
    root.setAttribute('aria-hidden', 'true');
    root.inert = true;
    if (
      previousFocus &&
      (previousFocus.isConnected === undefined || previousFocus.isConnected)
    ) {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    previousFocus = null;
  }

  function refresh() {
    input.placeholder = t('search.placeholder');
    input.setAttribute('aria-label', t('search.aria'));
    input.setAttribute('aria-controls', 'search-palette-results');
    dialog.setAttribute('aria-label', t('search.aria'));
    resultsHost.setAttribute('aria-label', t('search.aria'));
    closeBtn.setAttribute('aria-label', t('common.close'));
    closeBtn.title = t('common.close');
    hintMove.textContent = t('search.hintMove');
    hintOpen.textContent = t('search.hintOpen');
    hintClose.textContent = t('search.hintClose');
    if (openState) render();
  }

  function destroy() {
    close();
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', onWindowKeydown, true);
    }
    if (root.parentNode) root.parentNode.removeChild(root);
  }

  return {
    el: root,
    open,
    close,
    isOpen: () => openState,
    refresh,
    destroy,
  };
}
