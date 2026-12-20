/* ==========================================================================
   MioAgent v99 — sidebar Docs tab + file list panel.
   `attachDocsTab(page, ctx, options)` decorates an existing activity page
   (owned by activity-page.js) with a 5th "文档 / Docs" tab. The wrapper keeps
   the existing push/drawer/sheet behaviour and ARIA wiring of the 4 original
   tabs, and routes updates to the docs panel while the tab is active so the
   activity-page rebuild (`update()` clears its content) never destroys the
   list or its state.

   The panel polls only while the tab is active AND its page instance is
   visible, so the desktop push panel and the narrow-screen overlay never
   duplicate requests.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';
import { describeApiError } from '../net/api-client.js';
import {
  normalizeDoc,
  docsActorLabel,
  formatDocTime,
  formatBytes,
  openDocsViewer,
} from './docs-viewer.js';

export const DOCS_POLL_MS = 5000;
const DOCS_LIST_LIMIT = 100;
const KNOWN_TAB_IDS = ['tasks', 'sentinel', 'permissions', 'activity'];

function kindIcon(kind) {
  if (kind === 'md') return 'newspaper';
  if (kind === 'python') return 'cpu';
  if (kind === 'code') return 'terminal';
  if (kind === 'pdf') return 'layers';
  if (kind === 'text') return 'newspaper';
  return 'paperclip';
}

function kindLabelKey(kind) {
  return ['md', 'code', 'python', 'text', 'pdf'].includes(kind) ? `docs.kind.${kind}` : 'docs.kind.other';
}

function timeMs(value) {
  if (value === null || value === undefined || value === '') return -1;
  if (typeof value === 'number') return Number.isFinite(value) ? value : -1;
  if (/^\d+$/.test(String(value))) return Number(value);
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : -1;
}

function sortDocs(list) {
  return list.slice().sort((a, b) => {
    if (a.tracked !== b.tracked) return a.tracked ? -1 : 1;
    if (a.tracked) {
      const ta = timeMs(a.updatedAt);
      const tb = timeMs(b.updatedAt);
      if (ta !== tb) return tb - ta;
    }
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

function listError(error) {
  if (error && typeof error === 'object' && error.status === 404) {
    return t('docs.error', { detail: describeApiError(error) });
  }
  return t('docs.error', { detail: describeApiError(error) });
}

/**
 * The docs list panel. Returns { el, setActive(active, visible, state),
 * refresh(), destroy() }.
 */
export function createDocsPanel(ctx, options = {}) {
  const idPrefix = options && typeof options.idPrefix === 'string' && options.idPrefix ? options.idPrefix : 'activity';
  const listId = `${idPrefix}-docs-list`;
  const countNode = el('span', { class: 'docs-panel__count' });
  const refreshBtn = el(
    'button',
    {
      class: 'docs-icon-btn docs-panel__refresh',
      type: 'button',
      attrs: { 'aria-label': t('docs.refreshAria'), title: t('docs.refresh') },
    },
    svgIcon('refresh', 16),
  );
  const head = el(
    'div',
    { class: 'docs-panel__head' },
    el(
      'div',
      { class: 'docs-panel__titlewrap' },
      el('span', { class: 'docs-panel__title', text: t('docs.title') }),
      countNode,
    ),
    refreshBtn,
  );
  const listNode = el('div', {
    class: 'docs-panel__list',
    id: listId,
    attrs: { role: 'region', 'aria-label': t('docs.listAria') },
  });
  const root = el(
    'section',
    { class: 'docs-panel', attrs: { 'aria-label': t('docs.title') } },
    head,
    listNode,
  );

  let docs = [];
  let loaded = false;
  let loading = false;
  let error = '';
  let active = false;
  let visible = false;
  let destroyed = false;
  let listSeq = 0;
  let lastSignature = '';
  let lastConversationId = '';
  let openingDocId = '';
  let pollTimer = null;
  let onVisibility = null;
  let onFocus = null;

  function signature() {
    const rendered = docs
      .map((doc) =>
        [
          doc.docId,
          doc.name,
          doc.relPath,
          doc.kind,
          doc.headRevision,
          doc.tracked,
          doc.editable,
          doc.readOnly,
          doc.pendingReview,
          doc.pendingReviewRevision,
          doc.updatedBy,
          doc.updatedAt,
          doc.size,
        ].join('~'),
      )
      .join('|');
    return `${rendered}#${loaded ? 1 : 0}#${loading ? 1 : 0}#${error}#${openingDocId}`;
  }

  function stateNode(icon, title, text) {
    return el(
      'div',
      { class: 'docs-state' },
      el('span', { class: 'docs-state__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon(icon, 24)),
      el('div', { class: 'docs-state__title', text: title }),
      text ? el('p', { class: 'docs-state__text', text }) : null,
    );
  }

  function retryButton() {
    return el(
      'button',
      {
        class: 'docs-state__btn',
        type: 'button',
        on: {
          click: () => {
            void refresh({ force: true });
          },
        },
      },
      svgIcon('refresh', 14),
      el('span', { text: t('docs.retry') }),
    );
  }

  function openDoc(doc) {
    if (openingDocId || !doc || !doc.docId) return;
    openingDocId = doc.docId;
    render();
    const done = () => {
      if (openingDocId === doc.docId) openingDocId = '';
      if (destroyed) return;
      // The list is rebuilt on refresh, so the original trigger button may be
      // gone. Restore focus to the (new) item for the same doc once refreshed.
      void refresh({ silent: true }).then(() => {
        if (destroyed) return;
        const trigger = [...listNode.querySelectorAll('.docs-item')].find(
          (node) => node.dataset && node.dataset.docId === doc.docId,
        );
        if (trigger && typeof trigger.focus === 'function') {
          try {
            trigger.focus({ preventScroll: true });
          } catch {
            /* ignore */
          }
        }
      });
    };
    Promise.resolve(
      openDocsViewer(ctx, doc, {
        onChanged: () => {
          if (!destroyed) void refresh({ silent: true });
        },
        onClosed: done,
      }),
    )
      .catch(() => {
        /* the viewer renders its own load errors */
      })
      .finally(() => {
        if (openingDocId === doc.docId) {
          openingDocId = '';
          render();
        }
      });
  }

  function itemNode(doc) {
    const name = doc.name || doc.docId;
    const actor = docsActorLabel(doc.updatedBy);
    const when = formatDocTime(doc.updatedAt);
    const size = formatBytes(doc.size);
    const firstLine = [t(kindLabelKey(doc.kind))];
    if (doc.kind === 'pdf') firstLine.push(t('docs.readonly'));
    else if (doc.headRevision !== null && doc.headRevision !== undefined) firstLine.push(t('docs.rev', { n: doc.headRevision }));
    else firstLine.push(t('docs.untracked'));
    const secondLine = [];
    if (actor && actor !== t('docs.by.initial')) secondLine.push(actor);
    if (size) secondLine.push(size);
    if (when) secondLine.push(when);
    return el(
      'button',
      {
        class: `docs-item docs-item--${doc.kind}${openingDocId === doc.docId ? ' is-opening' : ''}`,
        type: 'button',
        disabled: Boolean(openingDocId),
        dataset: { docId: doc.docId, kind: doc.kind },
        attrs: {
          title: doc.relPath || name,
          'aria-label': t('docs.openDoc', { name }),
        },
        on: { click: () => openDoc(doc) },
      },
      el('span', { class: 'docs-item__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon(kindIcon(doc.kind), 18)),
      el(
        'span',
        { class: 'docs-item__main' },
        el('span', { class: 'docs-item__name', text: name }),
        doc.relPath && doc.relPath !== name
          ? el('span', { class: 'docs-item__path', text: doc.relPath })
          : null,
        el('span', { class: 'docs-item__meta', text: firstLine.join(' · ') }),
        secondLine.length ? el('span', { class: 'docs-item__meta docs-item__meta--soft', text: secondLine.join(' · ') }) : null,
        doc.pendingReview
          ? el('span', { class: 'docs-item__badge docs-item__badge--ai', text: t('docs.aiBadge') })
          : null,
      ),
      el('span', { class: 'docs-item__chevron', attrs: { 'aria-hidden': 'true' } }, svgIcon('chevron-right', 14)),
    );
  }

  function render() {
    if (destroyed) return;
    const sig = signature();
    if (sig === lastSignature) return;
    lastSignature = sig;
    countNode.textContent = loaded ? t('docs.count', { count: docs.length }) : '';
    countNode.hidden = !loaded;
    refreshBtn.disabled = loading;
    refreshBtn.classList.toggle('is-loading', loading);

    clear(listNode);
    if (openingDocId) listNode.classList.add('is-opening');
    else listNode.classList.remove('is-opening');

    if (loading && !loaded) {
      listNode.append(
        el(
          'div',
          { class: 'docs-state docs-state--loading', attrs: { role: 'status' } },
          el('span', { class: 'docs-spinner', attrs: { 'aria-hidden': 'true' } }),
          el('div', { class: 'docs-state__title', text: t('docs.loading') }),
        ),
      );
      return;
    }

    if (!loaded && !error) return;

    if (error) {
      const box = el(
        'div',
        { class: 'docs-state docs-state--error', attrs: { role: 'alert' } },
        el('span', { class: 'docs-state__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('alert-triangle', 24)),
        el('div', { class: 'docs-state__title', text: t('docs.title') }),
        el('p', { class: 'docs-state__text', text: error }),
        retryButton(),
      );
      listNode.append(box);
      if (!loaded) return;
    }

    if (!docs.length) {
      listNode.append(
        el(
          'div',
          { class: 'docs-state docs-state--empty' },
          el('span', { class: 'docs-state__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('newspaper', 24)),
          el('div', { class: 'docs-state__title', text: t('docs.empty') }),
          el('p', { class: 'docs-state__text', text: t('docs.emptyHint') }),
        ),
      );
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const doc of docs) fragment.append(itemNode(doc));
    listNode.append(fragment);
  }

  async function refresh({ silent = false, force = false } = {}) {
    if (destroyed) return;
    if (loading && !force) return;
    loading = true;
    const seq = ++listSeq;
    if (!silent) render();
    try {
      const state = ctx.store && typeof ctx.store.getState === 'function' ? ctx.store.getState() : null;
      const conversationId = state ? state.activeConversationId || state.conversationId || '' : '';
      const payload = await ctx.api.listDocs(conversationId || undefined);
      if (destroyed || seq !== listSeq) return;
      const rawList = payload && Array.isArray(payload.docs)
        ? payload.docs
        : payload && Array.isArray(payload.items)
          ? payload.items
          : [];
      const normalized = [];
      for (const raw of rawList) {
        const doc = normalizeDoc(raw);
        if (doc.docId) normalized.push(doc);
        if (normalized.length >= DOCS_LIST_LIMIT) break;
      }
      docs = sortDocs(normalized);
      loaded = true;
      error = '';
      loading = false;
      render();
    } catch (failure) {
      if (destroyed || seq !== listSeq) return;
      loading = false;
      error = listError(failure);
      render();
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refresh({ silent: true });
    }, DOCS_POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  onVisibility = () => {
    if (destroyed) return;
    if (active && visible && typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void refresh({ silent: true });
    }
  };
  onFocus = () => {
    if (destroyed) return;
    if (active && visible) void refresh({ silent: true });
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  if (typeof window !== 'undefined') window.addEventListener('focus', onFocus);
  refreshBtn.addEventListener('click', () => {
    void refresh({ force: true });
  });

  /**
   * Called from the activity-page wrapper on every render. `visible` reflects
   * the actual page instance (desktop push panel vs. narrow overlay); only an
   * active + visible instance polls and refreshes.
   */
  function setActive(nextActive, nextVisible, state) {
    if (destroyed) return;
    active = Boolean(nextActive);
    visible = Boolean(nextVisible);
    const conversationId = state
      ? String(state.activeConversationId || state.conversationId || '')
      : lastConversationId;
    if (conversationId !== lastConversationId) {
      lastConversationId = conversationId;
      docs = [];
      loaded = false;
      loading = false;
      error = '';
      listSeq += 1;
      lastSignature = '';
      if (active && visible) void refresh();
      else render();
    }
    const nowActive = active && visible;
    if (nowActive) {
      if (!pollTimer) {
        void refresh({ silent: loaded });
        startPolling();
      }
    } else {
      stopPolling();
    }
  }

  function destroy() {
    destroyed = true;
    stopPolling();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus);
    onVisibility = null;
    onFocus = null;
    docs = [];
    if (root.parentNode) root.parentNode.removeChild(root);
  }

  return { el: root, setActive, refresh, destroy, getDocs: () => docs.slice() };
}

function focusNode(node) {
  if (!node || typeof node.focus !== 'function') return;
  try {
    node.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
}

/**
 * Add the 5th "文档 / Docs" tab to an activity page instance created by
 * `createActivityPage`. Returns a page-shaped object whose update()/setSegment()
 * are wrapped. If the activity page DOM does not have the expected tab bar /
 * content nodes, the original page is returned untouched (safe fallback).
 */
export function attachDocsTab(page, ctx, options = {}) {
  if (!page || !page.el || typeof page.update !== 'function' || typeof page.setSegment !== 'function') {
    return page;
  }
  const idPrefix = options && typeof options.idPrefix === 'string' && options.idPrefix ? options.idPrefix : 'activity';
  const root = page.el;
  const pageEl = (typeof root.querySelector === 'function' && root.querySelector('.activity-page')) || root;
  const segBar = typeof root.querySelector === 'function' ? root.querySelector('.activity-seg') : null;
  const content = typeof root.querySelector === 'function' ? root.querySelector('.activity-content') : null;
  if (!segBar || !content) return page;

  const docsPanel = createDocsPanel(ctx, { idPrefix });
  docsPanel.el.hidden = true;
  const docsTabId = `${idPrefix}-tab-docs`;
  const contentId = content.id || `${idPrefix}-content`;
  const docsTab = el(
    'button',
    {
      class: 'activity-seg__btn activity-seg__btn--docs',
      type: 'button',
      attrs: {
        role: 'tab',
        id: docsTabId,
        'aria-selected': 'false',
        'aria-controls': contentId,
        'aria-label': t('activity.tab.docs'),
        tabindex: '-1',
      },
    },
    svgIcon('newspaper', 18),
    el('span', { text: t('activity.tab.docs') }),
  );
  segBar.append(docsTab);

  const rawSetSegment = page.setSegment;
  const rawUpdate = page.update;
  let docsActive = false;
  let currentVisible = true;

  // Tab order: derive the four original ids from the DOM, then docs last.
  const order = [...segBar.querySelectorAll('.activity-seg__btn')]
    .filter((button) => button !== docsTab)
    .map((button) => String(button.id || '').replace(`${idPrefix}-tab-`, ''))
    .filter(Boolean);
  if (!order.length) order.push(...KNOWN_TAB_IDS);
  order.push('docs');

  function tabButtonFor(id) {
    if (id === 'docs') return docsTab;
    const targetId = `${idPrefix}-tab-${id}`;
    let found = null;
    try {
      found = [...segBar.querySelectorAll('.activity-seg__btn')].find((button) => button !== docsTab && button.id === targetId) || null;
    } catch {
      found = null;
    }
    return found;
  }

  function syncAfterRaw() {
    docsTab.setAttribute('aria-selected', 'false');
    docsTab.setAttribute('tabindex', '-1');
  }

  function selectDocs() {
    if (docsActive) return;
    // Reset the activity page's own segment first: this clears its trace panel
    // and leaves its internal state on a real tab before we take over content.
    try {
      rawSetSegment('tasks');
    } catch {
      /* ignore */
    }
    docsActive = true;
    pageEl.classList.add('is-docs');
    clear(content);
    docsPanel.el.hidden = false;
    content.append(docsPanel.el);
    docsTab.setAttribute('aria-selected', 'true');
    docsTab.setAttribute('tabindex', '0');
    content.setAttribute('aria-labelledby', docsTabId);
    for (const button of segBar.querySelectorAll('.activity-seg__btn')) {
      if (button === docsTab) continue;
      button.setAttribute('aria-selected', 'false');
      button.setAttribute('tabindex', '-1');
    }
    const state = ctx.store && typeof ctx.store.getState === 'function' ? ctx.store.getState() : null;
    docsPanel.setActive(true, currentVisible, state);
    try {
      if (typeof pageEl.scrollTo === 'function') pageEl.scrollTo({ top: 0 });
    } catch {
      /* ignore */
    }
  }

  function leaveDocs() {
    if (!docsActive) return;
    docsActive = false;
    pageEl.classList.remove('is-docs');
    const state = ctx.store && typeof ctx.store.getState === 'function' ? ctx.store.getState() : null;
    docsPanel.setActive(false, false, state);
    if (docsPanel.el.parentNode) docsPanel.el.parentNode.removeChild(docsPanel.el);
    docsPanel.el.hidden = true;
    docsTab.setAttribute('aria-selected', 'false');
    docsTab.setAttribute('tabindex', '-1');
  }

  function selectTab(id, { focus = false } = {}) {
    if (id === 'docs') {
      selectDocs();
    } else {
      if (docsActive) leaveDocs();
      rawSetSegment(id);
      syncAfterRaw();
    }
    if (focus) focusNode(tabButtonFor(id));
  }

  docsTab.addEventListener('click', () => selectTab('docs'));

  // Capture-phase click: when another tab is clicked while docs is active,
  // leave docs before activity-page's own button handler runs.
  function onSegClickCapture(event) {
    const target = event && event.target;
    const button = target && typeof target.closest === 'function' ? target.closest('.activity-seg__btn') : null;
    if (!button || button === docsTab) return;
    if (docsActive) leaveDocs();
  }
  function onSegClickBubble(event) {
    const target = event && event.target;
    const button = target && typeof target.closest === 'function' ? target.closest('.activity-seg__btn') : null;
    if (!button || button === docsTab) return;
    syncAfterRaw();
  }
  segBar.addEventListener('click', onSegClickCapture, true);
  segBar.addEventListener('click', onSegClickBubble);

  // Capture-phase keyboard navigation across all five tabs (roving tabindex).
  // The activity page's own Arrow handling only knows its four segments.
  function onSegKeydownCapture(event) {
    const key = String((event && event.key) || '');
    if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return;
    const list = order.slice();
    let currentId = '';
    if (docsActive) currentId = 'docs';
    if (!currentId) {
      const selected = segBar.querySelector('.activity-seg__btn[aria-selected="true"]');
      currentId = selected ? String(selected.id || '').replace(`${idPrefix}-tab-`, '') : list[0];
    }
    let index = list.indexOf(currentId);
    if (index < 0) index = 0;
    if (key === 'ArrowRight') index = (index + 1) % list.length;
    else if (key === 'ArrowLeft') index = (index - 1 + list.length) % list.length;
    else if (key === 'Home') index = 0;
    else index = list.length - 1;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    selectTab(list[index], { focus: true });
  }
  segBar.addEventListener('keydown', onSegKeydownCapture, true);

  function update(state) {
    const nextVisible = typeof options.visible === 'function' ? Boolean(options.visible(state)) : currentVisible;
    currentVisible = nextVisible;
    if (docsActive) {
      docsPanel.setActive(true, currentVisible, state);
      return;
    }
    docsPanel.setActive(false, false, state);
    rawUpdate(state);
  }

  function setSegment(id) {
    if (id === 'docs') {
      selectTab('docs');
      return;
    }
    selectTab(id);
  }

  function destroy() {
    segBar.removeEventListener('click', onSegClickCapture, true);
    segBar.removeEventListener('click', onSegClickBubble);
    segBar.removeEventListener('keydown', onSegKeydownCapture, true);
    if (docsTab.parentNode) docsTab.parentNode.removeChild(docsTab);
    docsPanel.destroy();
  }

  return { ...page, el: page.el, update, setSegment, destroy, docs: docsPanel };
}
