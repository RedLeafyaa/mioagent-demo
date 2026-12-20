/* ==========================================================================
   MioAgent v99 — documents viewer/editor overlay (COEDIT-DESIGN §6)
   - body-level full-screen overlay: MD preview (existing renderer), code /
     text with line numbers, PDF via authenticated fetch -> Blob -> blob: URL
     iframe (CSP frame-src 'self' blob:).
   - explicit save (PUT, baseRevision CAS), 409 STALE_REVISION conflict dialog
     (load latest / overwrite with my version / keep draft), pending AI
     revision bar (Keep / Undo) and lightweight 5s change polling.
   - no HTML-string parsing; every untrusted string goes through textContent.
   ========================================================================== */

import { el, clear, svgIcon, uid } from '../utils/dom.js';
import { t, getLocale } from '../i18n.js';
import { renderMarkdown } from '../utils/markdown.js';
import { describeApiError } from '../net/api-client.js';

export const DOC_VIEWER_POLL_MS = 5000;
const DIFF_MAX_LINES_PER_HUNK = 60;
const CODE_EXT_RE = /\.(py|js|mjs|cjs|ts|tsx|jsx|css|html?|sh|sql|java|go|rs|c|h|cpp|hpp)$/i;
const MD_EXT_RE = /\.(md|markdown)$/i;
const TEXT_EXT_RE = /\.(txt|json|ya?ml|toml|ini|xml|csv|tsv|log)$/i;

/** Coarse display kind: md | code | python | text | pdf | other. */
export function docKindOf(doc) {
  const src = doc && typeof doc === 'object' ? doc : {};
  const rawKind = String(src.kind || src.type || '').toLowerCase();
  const path = String(src.relPath || src.path || src.name || '').toLowerCase();
  if (rawKind === 'pdf' || /\.pdf$/.test(path)) return 'pdf';
  if (rawKind === 'md' || rawKind === 'markdown' || MD_EXT_RE.test(path)) return 'md';
  if (rawKind === 'python' || /\.py$/.test(path)) return 'python';
  if (rawKind === 'code' || CODE_EXT_RE.test(path)) return 'code';
  if (rawKind === 'text' || TEXT_EXT_RE.test(path)) return 'text';
  if (rawKind) return rawKind === 'other' ? 'other' : rawKind;
  return 'other';
}

/** Opaque document handle used in /api/mirror/docs/:docId URLs. */
export function docHandle(doc) {
  const src = doc && typeof doc === 'object' ? doc : {};
  return String(src.docId ?? src.id ?? src.relPath ?? src.path ?? '');
}

function basenameOf(relPath) {
  const raw = String(relPath || '').replace(/\\/g, '/');
  const base = raw.slice(raw.lastIndexOf('/') + 1);
  return base && base !== '.' && base !== '..' ? base : '';
}

function toRevisionNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : null;
}

function toPendingNumber(value) {
  if (value === null || value === undefined || value === '' || value === false) return 0;
  if (value === true) return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** Normalize a revision hunk list; each hunk keeps a stable selection index. */
export function normalizeHunks(hunks) {
  return (Array.isArray(hunks) ? hunks : []).map((raw, position) => {
    const hunk = raw && typeof raw === 'object' ? raw : {};
    const rawIndex = Number(hunk.index);
    const index = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < Math.max(1, hunks.length)
      ? rawIndex
      : position;
    return {
      index,
      oldStart: hunk.oldStart ?? null,
      oldEnd: hunk.oldEnd ?? null,
      newStart: hunk.newStart ?? null,
      newEnd: hunk.newEnd ?? null,
      oldText: typeof hunk.oldText === 'string' ? hunk.oldText : '',
      newText: typeof hunk.newText === 'string' ? hunk.newText : '',
    };
  });
}

/** Normalize both DocListItem and doc detail payloads. */
export function normalizeDoc(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const kind = docKindOf(src);
  const headRevision = toRevisionNumber(src.headRevision ?? src.head_revision ?? src.revision);
  const pendingReviewRevision = toPendingNumber(
    src.pendingReviewRevision ??
      src.pendingAiRevision ??
      (typeof src.pendingReview === 'number' ? src.pendingReview : 0),
  );
  const relPath = String(src.relPath ?? src.path ?? '');
  const name = String(src.name || basenameOf(relPath) || '');
  const hasContent = typeof src.content === 'string';
  const readOnly = src.readOnly === true || kind === 'pdf' || src.editable === false;
  const pendingReviewObject = src.pendingReview && typeof src.pendingReview === 'object' && !Array.isArray(src.pendingReview)
    ? src.pendingReview
    : null;
  const pendingHunksRaw = Array.isArray(src.pendingHunks)
    ? src.pendingHunks
    : pendingReviewObject && Array.isArray(pendingReviewObject.hunks)
      ? pendingReviewObject.hunks
      : [];
  const pendingSummaryRaw = typeof src.pendingSummary === 'string'
    ? src.pendingSummary
    : pendingReviewObject && typeof pendingReviewObject.summary === 'string'
      ? pendingReviewObject.summary
      : '';
  return {
    raw: src,
    docId: docHandle(src),
    relPath,
    name,
    kind,
    rawKind: String(src.kind || ''),
    editable: src.editable !== false && !readOnly,
    readOnly,
    tracked: src.tracked !== false && kind !== 'pdf',
    headRevision,
    contentHash: String(src.contentHash || ''),
    size: Number(src.size) > 0 ? Number(src.size) : 0,
    updatedAt: src.updatedAt ?? src.updated_at ?? src.mtime ?? null,
    updatedBy: String(src.updatedBy || src.actor || ''),
    pendingReviewRevision,
    pendingReview: src.pendingReview === true || pendingReviewRevision > 0,
    pendingHunks: normalizeHunks(pendingHunksRaw),
    pendingSummary: pendingSummaryRaw,
    content: hasContent ? src.content : '',
    hasContent,
  };
}

/** Map the server's updatedBy actor to a localized label ('' when unknown). */
export function docsActorLabel(actor) {
  const key = String(actor || '').toLowerCase();
  if (key === 'user') return t('docs.by.user');
  if (key === 'ai') return t('docs.by.ai');
  if (key === 'external') return t('docs.by.external');
  if (key === 'initial') return t('docs.by.initial');
  return key ? String(actor) : '';
}

/** Localized, compact timestamp for list meta / viewer header. */
export function formatDocTime(value) {
  if (value === null || value === undefined || value === '') return '';
  let ms = NaN;
  if (typeof value === 'number') ms = value;
  else if (/^\d+$/.test(String(value))) ms = Number(value);
  else ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const now = new Date();
  const locale = getLocale() === 'en' ? 'en-US' : 'zh-CN';
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  try {
    return sameDay
      ? date.toLocaleTimeString(locale, { hour12: false, hour: '2-digit', minute: '2-digit' })
      : date.toLocaleString(locale, {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
  } catch {
    return '';
  }
}

export function formatBytes(size) {
  const n = Number(size);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${Math.trunc(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 1..n one per line (line-number gutter and tests). */
export function lineNumbersFor(text) {
  const count = Math.max(1, String(text == null ? '' : text).split('\n').length);
  let out = '';
  for (let i = 1; i <= count; i += 1) out += i === 1 ? String(i) : `\n${i}`;
  return out;
}

function kindIcon(kind) {
  if (kind === 'md') return 'newspaper';
  if (kind === 'python') return 'cpu';
  if (kind === 'code') return 'terminal';
  if (kind === 'pdf') return 'layers';
  if (kind === 'text') return 'newspaper';
  return 'paperclip';
}

function errorText(error, key) {
  const code = error && typeof error === 'object' ? String(error.code || '') : '';
  const status = error && typeof error === 'object' ? Number(error.status) : 0;
  if (code === 'DOC_NOT_FOUND' || status === 404) return t('docs.notFound');
  if (code === 'READ_ONLY_DOCUMENT') return t('docs.readonly');
  if (code === 'CONTENT_TOO_LARGE' || status === 413) return t('docs.tooLarge');
  return t(key, { detail: describeApiError(error) });
}

function isStaleRevision(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      error.code === 'STALE_REVISION' &&
      (error.status === 409 || error.status === 0 || error.status === undefined),
  );
}

export function conflictFromError(error) {
  const payload = error && error.payload && typeof error.payload === 'object' ? error.payload : {};
  const changes = Array.isArray(payload.changesSinceBase)
    ? payload.changesSinceBase
    : Array.isArray(payload.changes)
      ? payload.changes
      : [];
  return {
    currentRevision: toRevisionNumber(
      payload.currentRevision ?? payload.revision ?? payload.headRevision,
    ),
    currentContentHash: String(payload.currentContentHash || ''),
    currentContent: typeof payload.currentContent === 'string' ? payload.currentContent : null,
    changes,
    message: typeof payload.message === 'string' ? payload.message : '',
    truncated: payload.truncated === true,
    error: '',
  };
}

/* --------------------------------------------------------------------------
   Diff / change summary rendering (textContent only; '-' / '+' text prefixes
   so the meaning does not depend on color).
   -------------------------------------------------------------------------- */

function hunkLines(change) {
  const out = [];
  const hunks = Array.isArray(change && change.hunks) ? change.hunks : [];
  for (const hunk of hunks) {
    if (!hunk || typeof hunk !== 'object') continue;
    const oldLines = String(hunk.oldText ?? '').replace(/\r\n?/g, '\n').split('\n');
    if (oldLines.length && oldLines[oldLines.length - 1] === '') oldLines.pop();
    const newLines = String(hunk.newText ?? '').replace(/\r\n?/g, '\n').split('\n');
    if (newLines.length && newLines[newLines.length - 1] === '') newLines.pop();
    if (!oldLines.length && !newLines.length) {
      const oldStart = hunk.oldStart ?? '?';
      const oldEnd = hunk.oldEnd ?? '?';
      const newStart = hunk.newStart ?? '?';
      const newEnd = hunk.newEnd ?? '?';
      out.push({ prefix: '~', text: `${oldStart}-${oldEnd} → ${newStart}-${newEnd}`, kind: 'meta' });
      continue;
    }
    let count = 0;
    for (const line of oldLines) {
      if (count >= DIFF_MAX_LINES_PER_HUNK) break;
      out.push({ prefix: '-', text: line, kind: 'del' });
      count += 1;
    }
    for (const line of newLines) {
      if (count >= DIFF_MAX_LINES_PER_HUNK * 2) break;
      out.push({ prefix: '+', text: line, kind: 'add' });
      count += 1;
    }
    if (oldLines.length + newLines.length > DIFF_MAX_LINES_PER_HUNK * 2) {
      out.push({ prefix: '…', text: '', kind: 'meta' });
    }
    out.push({ prefix: '', text: '', kind: 'gap' });
  }
  return out;
}

/** Build the changes list from revision changes (changes[] with hunks). */
export function renderChanges(changes, { truncated = false } = {}) {
  const list = Array.isArray(changes) ? changes : [];
  const wrap = el('div', { class: 'docs-changes' });
  if (truncated) {
    wrap.append(el('p', { class: 'docs-diff__truncated', text: t('docs.diff.truncated') }));
  }
  if (!list.length) {
    wrap.append(el('p', { class: 'docs-diff__empty', text: t('docs.diff.empty') }));
    return wrap;
  }
  for (const change of list) {
    const revision = toRevisionNumber(change && change.revision);
    const actor = docsActorLabel(change && change.actor) || String((change && change.actor) || '');
    const section = el('section', { class: 'docs-diff' });
    const headParts = [];
    if (actor) headParts.push(actor);
    if (revision !== null) headParts.push(t('docs.rev', { n: revision }));
    const head = el('div', { class: 'docs-diff__head' });
    if (headParts.length) {
      head.append(el('span', { class: 'docs-diff__who', text: headParts.join(' · ') }));
    }
    if (change && change.summary) {
      head.append(el('span', { class: 'docs-diff__summary', text: String(change.summary) }));
    }
    if (change && change.changeKind === 'revert-ai') {
      head.append(el('span', { class: 'docs-diff__tag', text: t('docs.undoAi') }));
    }
    section.append(head);
    const hunkWrap = el('pre', { class: 'docs-diff__hunks' });
    for (const line of hunkLines(change)) {
      if (line.kind === 'gap') {
        hunkWrap.append(el('span', { class: 'docs-diff__gap', text: '\n' }));
        continue;
      }
      hunkWrap.append(
        el('span', {
          class: `docs-diff__line docs-diff__line--${line.kind}`,
          text: line.prefix ? `${line.prefix} ${line.text}` : line.text,
        }),
        document.createTextNode('\n'),
      );
    }
    if (hunkWrap.childNodes.length) section.append(hunkWrap);
    wrap.append(section);
  }
  return wrap;
}

/* --------------------------------------------------------------------------
   Shared viewer singleton
   -------------------------------------------------------------------------- */

let singleton = null;

/**
 * Open the body-level overlay. `docLike` is a list item (docId + meta); the
 * viewer fetches the full detail itself. Returns a promise resolving once the
 * initial load (or load error) is rendered.
 */
export function openDocsViewer(ctx, docLike, options = {}) {
  if (!singleton) singleton = createDocsViewer(ctx);
  return singleton.open(docLike, options);
}

/** Is a docs viewer currently open? */
export function isDocsViewerOpen() {
  return Boolean(singleton && singleton.isOpen());
}

/**
 * Close the viewer. Returns false when closing was cancelled (dirty draft and
 * the user chose to keep editing). When `force` is true no confirm is shown.
 */
export function closeDocsViewer(force = false) {
  if (!singleton) return Promise.resolve(true);
  return singleton.close(force);
}

/** Force-close and detach the viewer element (locale switch / teardown). */
export function destroyDocsViewer() {
  if (!singleton) return;
  const current = singleton;
  singleton = null;
  try {
    current.dispose();
  } catch {
    /* teardown must never break the shell remount */
  }
}

export function createDocsViewer(ctx) {
  const instanceId = uid('docs-viewer');
  const titleId = `${instanceId}-title`;
  const conflictTitleId = `${instanceId}-conflict-title`;
  const statusId = `${instanceId}-status`;

  const titleNode = el('h2', { class: 'docs-viewer__name', id: titleId });
  const metaNode = el('div', { class: 'docs-viewer__meta' });
  const iconHost = el('span', { class: 'docs-viewer__fileicon', attrs: { 'aria-hidden': 'true' } });
  const headActions = el('div', { class: 'docs-viewer__actions' });
  const head = el(
    'header',
    { class: 'docs-viewer__head' },
    el('div', { class: 'docs-viewer__titles' }, iconHost, el('div', { class: 'docs-viewer__titlewrap' }, titleNode, metaNode)),
    headActions,
  );
  const statusNode = el('div', {
    class: 'docs-viewer__status',
    id: statusId,
    attrs: { role: 'status', 'aria-live': 'polite' },
  });
  const banners = el('div', { class: 'docs-viewer__banners' });
  const body = el('div', { class: 'docs-viewer__body' });
  const foot = el('footer', { class: 'docs-viewer__foot' });
  const conflictBackdrop = el('div', {
    class: 'docs-conflict',
    attrs: { hidden: true },
  });
  const panel = el(
    'section',
    {
      class: 'docs-viewer',
      tabIndex: -1,
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        'aria-describedby': statusId,
      },
    },
    head,
    statusNode,
    banners,
    body,
    foot,
    conflictBackdrop,
  );
  const backdrop = el('div', { class: 'docs-viewer__backdrop', attrs: { 'aria-hidden': 'true' } });
  const layer = el(
    'div',
    { class: 'docs-viewer-layer', attrs: { 'aria-hidden': 'true' } },
    backdrop,
    panel,
  );
  layer.inert = true;

  // Footer (save) is static so typing never replaces the focused button.
  const footStatus = el('span', { class: 'docs-viewer__foot-status' });
  const footHint = el('span', { class: 'docs-viewer__foot-hint', text: t('docs.shortcut') });
  const saveLabel = el('span', {});
  const saveBtn = el(
    'button',
    {
      class: 'docs-viewer__btn docs-viewer__btn--primary',
      type: 'button',
      attrs: { 'aria-label': t('docs.save') },
    },
    svgIcon('check', 14),
    saveLabel,
  );
  saveBtn.addEventListener('click', () => {
    void save();
  });
  foot.append(
    el('div', { class: 'docs-viewer__foot-info' }, footStatus, footHint),
    saveBtn,
  );

  let closeBtn = null;

  const state = {
    open: false,
    openToken: 0,
    docId: '',
    title: '',
    doc: null,
    item: null,
    kind: 'other',
    mode: 'view',
    content: '',
    draft: '',
    dirty: false,
    loading: false,
    loadError: '',
    saving: false,
    saveError: '',
    conflict: null,
    conflictBusy: false,
    pendingReviewRevision: 0,
    pendingChanges: null,
    pendingHunks: [],
    pendingSelectedHunks: [],
    pendingHunksRevision: 0,
    pendingSummary: '',
    pendingHunksOpen: true,
    showPendingDiff: false,
    remote: null,
    showRemoteDiff: false,
    bannerError: '',
    reviewBusy: false,
    confirmOpen: false,
    polling: false,
    pollTimer: null,
    onVisibility: null,
    onFocus: null,
    keyHandler: null,
    previousFocus: null,
    callbacks: {},
    pdf: { status: 'idle', url: '', error: '', contentType: '', filename: '' },
    editor: null,
    status: { text: '', kind: '' },
  };
  let pendingHunkRefs = null;

  /* ---- helpers ---------------------------------------------------------- */

  function current(docId, token) {
    return Boolean(
      state.open &&
        state.docId === docId &&
        state.openToken === token,
    );
  }

  function setStatus(text, kind = '') {
    state.status = { text: String(text || ''), kind: String(kind || '') };
    statusNode.textContent = state.status.text;
    statusNode.className = `docs-viewer__status${kind ? ` is-${kind}` : ''}`;
  }

  function askConfirm(options) {
    state.confirmOpen = true;
    let result;
    try {
      result = ctx.confirm(options);
    } catch (error) {
      state.confirmOpen = false;
      throw error;
    }
    return Promise.resolve(result).finally(() => {
      state.confirmOpen = false;
    });
  }

  function notifyChanged() {
    const callback = state.callbacks && state.callbacks.onChanged;
    if (typeof callback === 'function') {
      try {
        callback();
      } catch {
        /* a list refresh failure must not break the viewer */
      }
    }
  }

  /* ---- pending review hunk selection (v101-docs-hunks) ------------------ */

  function resetPendingReviewState() {
    state.pendingChanges = null;
    state.pendingHunks = [];
    state.pendingSelectedHunks = [];
    state.pendingHunksRevision = 0;
    state.pendingSummary = '';
    state.showPendingDiff = false;
    pendingHunkRefs = null;
  }

  function pendingHunkIndex(hunk, position) {
    const index = Number(hunk && hunk.index);
    return Number.isInteger(index) && index >= 0 ? index : position;
  }

  function selectedHunkIndices() {
    const total = state.pendingHunks.length;
    const valid = new Set(state.pendingHunks.map((hunk, position) => pendingHunkIndex(hunk, position)));
    return [...new Set(Array.isArray(state.pendingSelectedHunks) ? state.pendingSelectedHunks : [])]
      .filter((index) => Number.isInteger(index) && valid.has(index) && index >= 0 && index < total)
      .sort((a, b) => a - b);
  }

  function setPendingHunks(revision, hunks, summary = '') {
    const list = normalizeHunks(hunks);
    const sameShape =
      state.pendingHunksRevision === revision
      && state.pendingHunks.length === list.length
      && state.pendingHunks.every((hunk, position) => (
        pendingHunkIndex(hunk, position) === pendingHunkIndex(list[position], position)
        && hunk.oldText === list[position].oldText
        && hunk.newText === list[position].newText
      ));
    state.pendingHunks = list;
    state.pendingHunksRevision = revision;
    if (summary) state.pendingSummary = String(summary);
    if (!sameShape) {
      state.pendingSelectedHunks = list.map((hunk, position) => pendingHunkIndex(hunk, position));
    } else {
      const valid = new Set(list.map((hunk, position) => pendingHunkIndex(hunk, position)));
      state.pendingSelectedHunks = (state.pendingSelectedHunks || []).filter((index) => valid.has(index));
    }
  }

  function hunkPreviewText(text) {
    const source = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    if (!source) return '';
    const max = 320;
    return source.length > max ? `${source.slice(0, max)}…` : source;
  }

  function updatePendingHunkControls() {
    if (!pendingHunkRefs) return;
    const total = state.pendingHunks.length;
    const selected = selectedHunkIndices().length;
    if (pendingHunkRefs.countNode) {
      pendingHunkRefs.countNode.textContent = t('docs.review.selectedCount', { selected, total });
    }
    if (pendingHunkRefs.applyLabel) {
      pendingHunkRefs.applyLabel.textContent = t('docs.review.applySelected');
    }
    if (pendingHunkRefs.applyBtn) {
      pendingHunkRefs.applyBtn.disabled = state.reviewBusy || total === 0;
      pendingHunkRefs.applyBtn.setAttribute(
        'aria-label',
        t('docs.review.applySelectedAria', { count: selected, total }),
      );
      pendingHunkRefs.applyBtn.setAttribute(
        'title',
        t('docs.review.applySelectedCount', { count: selected }),
      );
    }
  }

  function renderPendingHunks() {
    const hunks = Array.isArray(state.pendingHunks) ? state.pendingHunks : [];
    const selected = new Set(selectedHunkIndices());
    const details = el('details', {
      class: 'docs-review-hunks',
      attrs: state.pendingHunksOpen === false ? {} : { open: 'open' },
    });
    details.addEventListener('toggle', () => {
      state.pendingHunksOpen = Boolean(details.open);
    });
    const countNode = el('span', {
      class: 'docs-review-hunks__count',
      text: t('docs.review.selectedCount', { selected: selected.size, total: hunks.length }),
    });
    const summary = el(
      'summary',
      {
        class: 'docs-review-hunks__summary',
        attrs: { 'aria-label': t('docs.review.hunksToggleAria') },
      },
      svgIcon('chevron-right', 14),
      el('span', { class: 'docs-review-hunks__title', text: t('docs.review.hunksTitle') }),
      countNode,
    );
    details.append(summary);
    if (state.pendingSummary) {
      details.append(
        el('p', { class: 'docs-review-hunks__note', text: String(state.pendingSummary) }),
      );
    }
    if (!hunks.length) {
      details.append(
        el('p', { class: 'docs-review-hunks__empty', text: t('docs.review.hunksEmpty') }),
      );
      pendingHunkRefs = { root: details, countNode, applyBtn: null, applyLabel: null };
      return details;
    }
    const list = el('ul', {
      class: 'docs-review-hunks__list',
      attrs: { 'aria-label': t('docs.review.hunksListAria') },
    });
    hunks.forEach((hunk, position) => {
      const index = pendingHunkIndex(hunk, position);
      const checkbox = el('input', {
        class: 'docs-review-hunk__check',
        type: 'checkbox',
        dataset: { hunkIndex: String(index) },
        attrs: {
          'aria-label': t('docs.review.hunkAria', { n: index + 1 }),
        },
      });
      checkbox.checked = selected.has(index);
      checkbox.addEventListener('change', () => {
        const next = new Set(state.pendingSelectedHunks || []);
        if (checkbox.checked) next.add(index);
        else next.delete(index);
        state.pendingSelectedHunks = [...next].sort((a, b) => a - b);
        updatePendingHunkControls();
      });
      const oldText = hunkPreviewText(hunk.oldText);
      const newText = hunkPreviewText(hunk.newText);
      const body = el(
        'span',
        { class: 'docs-review-hunk__body' },
        el(
          'span',
          { class: 'docs-review-hunk__head' },
          el('span', {
            class: 'docs-review-hunk__label',
            text: t('docs.review.hunkLabel', { n: index + 1 }),
          }),
        ),
        el(
          'span',
          { class: 'docs-review-hunk__lines' },
          el(
            'span',
            { class: 'docs-review-hunk__line docs-review-hunk__line--old' },
            el('span', { class: 'docs-review-hunk__tag', text: t('docs.review.hunkOld') }),
            el('code', {
              class: 'docs-review-hunk__text',
              text: oldText || t('docs.review.hunkEmpty'),
            }),
          ),
          el(
            'span',
            { class: 'docs-review-hunk__line docs-review-hunk__line--new' },
            el('span', { class: 'docs-review-hunk__tag', text: t('docs.review.hunkNew') }),
            el('code', {
              class: 'docs-review-hunk__text',
              text: newText || t('docs.review.hunkEmpty'),
            }),
          ),
        ),
      );
      list.append(
        el(
          'li',
          { class: 'docs-review-hunk' },
          el('label', { class: 'docs-review-hunk__labelwrap' }, checkbox, body),
        ),
      );
    });
    details.append(list);
    pendingHunkRefs = { root: details, countNode, applyBtn: null, applyLabel: null };
    return details;
  }

  function focusNode(node) {
    if (!node || typeof node.focus !== 'function') return;
    try {
      node.focus({ preventScroll: true });
    } catch {
      try {
        node.focus();
      } catch {
        /* ignore */
      }
    }
  }

  // Re-rendering the header replaces the focused close/toggle button. Keep
  // keyboard focus inside the dialog after async loads/refreshes.
  function ensureFocusInViewer() {
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    if (active && typeof panel.contains === 'function' && panel.contains(active)) return;
    focusNode(closeBtn || panel);
  }

  /* ---- header ----------------------------------------------------------- */

  function makeHeadButton({ icon, label, title, ariaLabel, className = '', disabled = false, onClick, dataset = {} }) {
    const button = el(
      'button',
      {
        class: `docs-viewer__btn ${className}`.trim(),
        type: 'button',
        disabled: Boolean(disabled),
        dataset,
        attrs: { 'aria-label': ariaLabel || label || title || '', title: title || label || ariaLabel || '' },
        on: { click: onClick },
      },
      icon ? svgIcon(icon, 15) : null,
      label ? el('span', { text: label }) : null,
    );
    return button;
  }

  function renderHead() {
    const doc = state.doc;
    const name = doc ? doc.name || basenameOf(doc.relPath) || state.title || t('docs.title') : state.title || t('docs.title');
    titleNode.textContent = name;
    titleNode.setAttribute('title', (doc && doc.relPath) || name);
    clear(iconHost);
    iconHost.append(svgIcon(kindIcon(state.kind), 20));
    iconHost.className = `docs-viewer__fileicon docs-kind--${state.kind}`;

    const metaParts = [];
    if (doc) {
      if (doc.readOnly) metaParts.push(t('docs.readonly'));
      if (doc.headRevision !== null && doc.headRevision !== undefined) {
        metaParts.push(t('docs.rev', { n: doc.headRevision }));
      } else {
        metaParts.push(t('docs.untracked'));
      }
      const actor = docsActorLabel(doc.updatedBy);
      if (actor && actor !== t('docs.by.initial')) metaParts.push(actor);
      const when = formatDocTime(doc.updatedAt);
      if (when) metaParts.push(when);
      const kindKey = ['md', 'code', 'python', 'text', 'pdf'].includes(state.kind) ? state.kind : 'other';
      metaParts.push(t(`docs.kind.${kindKey}`));
      if (doc.size) metaParts.push(formatBytes(doc.size));
    }
    metaNode.textContent = metaParts.join(' · ');

    clear(headActions);
    if (doc && !state.loading) {
      if (doc.editable && state.kind !== 'pdf') {
        const editing = state.mode === 'edit';
        headActions.append(
          makeHeadButton({
            icon: editing ? 'eye' : 'pencil',
            label: editing ? t('docs.preview') : t('docs.edit'),
            ariaLabel: editing ? t('docs.preview') : t('docs.edit'),
            className: 'docs-viewer__toggle',
            disabled: state.saving,
            onClick: () => toggleMode(),
          }),
        );
      }
      headActions.append(
        makeHeadButton({
          icon: 'refresh',
          label: '',
          ariaLabel: t('docs.reloadAria'),
          title: t('docs.reload'),
          disabled: state.loading || state.saving || state.conflictBusy,
          dataset: { docsAction: 'reload' },
          onClick: () => {
            void onRefreshClick();
          },
        }),
      );
      if (state.kind === 'pdf') {
        headActions.append(
          makeHeadButton({
            icon: 'external-link',
            label: t('docs.pdfFallback'),
            ariaLabel: t('docs.pdfFallback'),
            disabled: !(state.pdf && state.pdf.status === 'ready' && state.pdf.url),
            onClick: () => openPdfInNewTab(),
          }),
        );
      }
    }
    closeBtn = makeHeadButton({
      icon: 'x',
      label: '',
      ariaLabel: t('docs.closeAria'),
      title: t('docs.close'),
      className: 'docs-viewer__close',
      onClick: () => {
        void close(false);
      },
    });
    headActions.append(closeBtn);
  }

  /* ---- banners ---------------------------------------------------------- */

  function renderBanners() {
    clear(banners);
    if (state.bannerError) {
      const errorNode = el('div', {
        class: 'docs-banner docs-banner--error',
        attrs: { role: 'alert' },
      });
      errorNode.append(
        el('span', { class: 'docs-banner__text', text: state.bannerError }),
        el(
          'button',
          {
            class: 'docs-banner__close',
            type: 'button',
            attrs: { 'aria-label': t('docs.close') },
            on: {
              click: () => {
                state.bannerError = '';
                renderBanners();
              },
            },
          },
          '×',
        ),
      );
      banners.append(errorNode);
    }

    if (state.doc && state.pendingReviewRevision > 0) {
      const bar = el('div', {
        class: 'docs-banner docs-banner--ai',
        attrs: { role: 'group', 'aria-label': t('docs.review.pendingAria') },
      });
      const selectedCount = selectedHunkIndices().length;
      const applyLabel = el('span', {
        text: t('docs.review.applySelected'),
      });
      const applyBtn = el(
        'button',
        {
          class: 'docs-banner__btn docs-banner__btn--primary',
          type: 'button',
          disabled: state.reviewBusy || state.pendingHunks.length === 0,
          dataset: { docsAction: 'review-apply' },
          attrs: {
            'aria-label': t('docs.review.applySelectedAria', {
              count: selectedCount,
              total: state.pendingHunks.length,
            }),
            title: t('docs.review.applySelectedCount', { count: selectedCount }),
          },
          on: {
            click: () => {
              void applySelectedHunks();
            },
          },
        },
        svgIcon('check', 14),
        applyLabel,
      );
      bar.append(
        el('span', {
          class: 'docs-banner__icon',
          attrs: { 'aria-hidden': 'true' },
        }, svgIcon('sparkles', 15)),
        el('span', {
          class: 'docs-banner__text',
          text: t('docs.review.aiPending', { n: state.pendingReviewRevision }),
        }),
        el(
          'div',
          { class: 'docs-banner__actions' },
          el(
            'button',
            {
              class: 'docs-banner__btn',
              type: 'button',
              disabled: state.reviewBusy,
              dataset: { docsAction: 'review-diff' },
              attrs: {
                'aria-expanded': String(Boolean(state.showPendingDiff)),
                'aria-label': state.showPendingDiff ? t('docs.diff.hide') : t('docs.diff.show'),
              },
              on: {
                click: () => {
                  state.showPendingDiff = !state.showPendingDiff;
                  if (state.showPendingDiff && !state.pendingChanges) void loadPendingChanges();
                  renderBanners();
                },
              },
            },
            svgIcon('eye', 14),
            el('span', { text: state.showPendingDiff ? t('docs.diff.hide') : t('docs.diff.show') }),
          ),
          applyBtn,
          el(
            'button',
            {
              class: 'docs-banner__btn',
              type: 'button',
              disabled: state.reviewBusy,
              dataset: { docsAction: 'review-keep' },
              attrs: { 'aria-label': t('docs.review.keepAll') },
              on: {
                click: () => {
                  void keepAi();
                },
              },
            },
            svgIcon('check', 14),
            el('span', { text: t('docs.review.keepAll') }),
          ),
          el(
            'button',
            {
              class: 'docs-banner__btn docs-banner__btn--danger',
              type: 'button',
              disabled: state.reviewBusy,
              dataset: { docsAction: 'review-undo' },
              attrs: { 'aria-label': t('docs.review.undoAll') },
              on: {
                click: () => {
                  void undoAi();
                },
              },
            },
            svgIcon('history', 14),
            el('span', { text: t('docs.review.undoAll') }),
          ),
        ),
      );
      banners.append(bar);
      banners.append(renderPendingHunks());
      if (pendingHunkRefs) {
        pendingHunkRefs.applyBtn = applyBtn;
        pendingHunkRefs.applyLabel = applyLabel;
      }
      updatePendingHunkControls();
      if (state.showPendingDiff) {
        if (state.pendingChanges) {
          banners.append(
            renderChanges(state.pendingChanges.changes, { truncated: state.pendingChanges.truncated }),
          );
        } else {
          banners.append(el('p', { class: 'docs-diff__empty', text: t('docs.loading') }));
        }
      }
    }

    if (state.doc && state.remote && state.dirty) {
      const changes = state.remote.changes || [];
      const last = changes.length ? changes[changes.length - 1] : null;
      const actor = docsActorLabel(last && last.actor) || t('docs.by.external');
      const bar = el('div', {
        class: 'docs-banner docs-banner--remote',
        attrs: { role: 'status' },
      });
      bar.append(
        el('span', {
          class: 'docs-banner__text',
          text: t('docs.remoteUpdated', { actor, n: state.remote.headRevision }),
        }),
        el(
          'div',
          { class: 'docs-banner__actions' },
          el(
            'button',
            {
              class: 'docs-banner__btn',
              type: 'button',
              dataset: { docsAction: 'remote-view' },
              attrs: { 'aria-expanded': String(Boolean(state.showRemoteDiff)) },
              on: {
                click: () => {
                  state.showRemoteDiff = !state.showRemoteDiff;
                  renderBanners();
                },
              },
            },
            svgIcon('eye', 14),
            el('span', { text: t('docs.remoteUpdated.viewChanges') }),
          ),
          el(
            'button',
            {
              class: 'docs-banner__btn',
              type: 'button',
              dataset: { docsAction: 'remote-dismiss' },
              on: {
                click: () => {
                  state.remote = null;
                  state.showRemoteDiff = false;
                  renderBanners();
                },
              },
            },
            el('span', { text: t('docs.remoteUpdated.dismiss') }),
          ),
        ),
      );
      banners.append(bar);
      if (state.showRemoteDiff) {
        banners.append(renderChanges(changes, { truncated: state.remote.truncated === true }));
      }
    }
  }

  /* ---- body ------------------------------------------------------------- */

  function codeViewNode(text) {
    const value = String(text == null ? '' : text);
    return el(
      'div',
      { class: 'docs-codeview' },
      el('pre', {
        class: 'docs-code__gutter',
        attrs: { 'aria-hidden': 'true' },
        text: lineNumbersFor(value),
      }),
      el('pre', { class: 'docs-code__text' }, el('code', { text: value })),
    );
  }

  function mdViewNode(text) {
    const wrap = el('div', { class: 'docs-md' });
    wrap.append(renderMarkdown(String(text == null ? '' : text)));
    return wrap;
  }

  function updateGutter() {
    if (!state.editor) return;
    const value = state.editor.textarea.value;
    state.editor.gutter.textContent = lineNumbersFor(value);
    state.editor.gutter.scrollTop = state.editor.textarea.scrollTop || 0;
  }

  function onEditorInput() {
    if (!state.editor) return;
    const textarea = state.editor.textarea;
    const wasDirty = state.dirty;
    state.draft = textarea.value;
    state.dirty = state.draft !== state.content;
    updateGutter();
    if (state.dirty !== wasDirty) {
      if (state.dirty) setStatus(t('docs.unsaved'), 'dirty');
      else setStatus(t('docs.saved'), 'ok');
    }
    renderFoot();
  }

  function onEditorScroll() {
    if (state.editor) state.editor.gutter.scrollTop = state.editor.textarea.scrollTop || 0;
  }

  function onEditorKeydown(event) {
    if (!event || event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key || '').toLowerCase() === 's') {
      event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      void save();
    }
  }

  function buildEditor() {
    const gutter = el('pre', { class: 'docs-editor__gutter', attrs: { 'aria-hidden': 'true' } });
    const textarea = el('textarea', {
      class: 'docs-editor__input',
      spellcheck: false,
      attrs: {
        'aria-label': t('docs.editorAria', { name: state.doc ? state.doc.name || state.title : state.title }),
        wrap: 'off',
        autocomplete: 'off',
        autocapitalize: 'off',
      },
    });
    textarea.value = state.draft;
    textarea.addEventListener('input', onEditorInput);
    textarea.addEventListener('scroll', onEditorScroll);
    textarea.addEventListener('keydown', onEditorKeydown);
    const wrap = el('div', { class: 'docs-editor' }, gutter, textarea);
    state.editor = { wrap, gutter, textarea };
    updateGutter();
    return wrap;
  }

  function renderBody({ preserveScroll = false } = {}) {
    const doc = state.doc;
    const scroller = body;
    body.classList.toggle(
      'is-editor',
      Boolean(doc && state.mode === 'edit' && doc.editable && state.kind !== 'pdf' && !state.loading && !state.loadError),
    );
    body.classList.toggle(
      'is-pdf',
      Boolean(doc && state.kind === 'pdf' && state.pdf.status === 'ready' && state.pdf.url),
    );
    const ratio =
      preserveScroll && scroller.scrollHeight > scroller.clientHeight
        ? scroller.scrollTop / (scroller.scrollHeight - scroller.clientHeight)
        : 0;

    if (state.loading && !doc) {
      state.editor = null;
      clear(body);
      body.append(
        el(
          'div',
          { class: 'docs-viewer__placeholder', attrs: { role: 'status' } },
          el('span', { class: 'docs-spinner', attrs: { 'aria-hidden': 'true' } }),
          el('span', { text: t('docs.loadingFile') }),
        ),
      );
      return;
    }

    if (state.loadError) {
      state.editor = null;
      clear(body);
      const retry = el(
        'button',
        {
          class: 'docs-viewer__btn docs-viewer__btn--primary',
          type: 'button',
          on: {
            click: () => {
              void reloadDoc({ force: true });
            },
          },
        },
        svgIcon('refresh', 14),
        el('span', { text: t('docs.retry') }),
      );
      body.append(
        el(
          'div',
          { class: 'docs-viewer__error', attrs: { role: 'alert' } },
          el('span', { class: 'docs-viewer__error-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('alert-triangle', 22)),
          el('p', { class: 'docs-viewer__error-text', text: state.loadError }),
          retry,
        ),
      );
      return;
    }

    if (!doc) {
      state.editor = null;
      clear(body);
      return;
    }

    if (state.kind === 'pdf') {
      state.editor = null;
      clear(body);
      if (state.pdf.status === 'ready' && state.pdf.url) {
        const frame = el('iframe', {
          class: 'docs-pdf',
          attrs: {
            title: t('docs.pdfTitle', { name: doc.name || state.title }),
          },
        });
        // el()'s attr whitelist rejects blob: src; set the property directly.
        frame.src = state.pdf.url;
        body.append(
          el(
            'div',
            { class: 'docs-pdf-wrap' },
            frame,
            el(
              'div',
              { class: 'docs-pdf__fallback' },
              el(
                'button',
                {
                  class: 'docs-viewer__btn',
                  type: 'button',
                  on: { click: () => openPdfInNewTab() },
                },
                svgIcon('external-link', 14),
                el('span', { text: t('docs.pdfFallback') }),
              ),
              state.pdf.filename
                ? el('span', { class: 'docs-pdf__filename', text: state.pdf.filename })
                : null,
            ),
          ),
        );
      } else if (state.pdf.status === 'error') {
        body.append(
          el(
            'div',
            { class: 'docs-viewer__error', attrs: { role: 'alert' } },
            el('span', { class: 'docs-viewer__error-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('alert-triangle', 22)),
            el('p', { class: 'docs-viewer__error-text', text: state.pdf.error || t('docs.pdfFailed', { detail: '' }) }),
            el(
              'button',
              {
                class: 'docs-viewer__btn docs-viewer__btn--primary',
                type: 'button',
                on: { click: () => void loadPdf() },
              },
              svgIcon('refresh', 14),
              el('span', { text: t('docs.retry') }),
            ),
          ),
        );
      } else {
        body.append(
          el(
            'div',
            { class: 'docs-viewer__placeholder', attrs: { role: 'status' } },
            el('span', { class: 'docs-spinner', attrs: { 'aria-hidden': 'true' } }),
            el('span', { text: t('docs.pdfLoading') }),
          ),
        );
      }
      return;
    }

    if (state.mode === 'edit' && doc.editable) {
      if (!state.editor) buildEditor();
      if (state.editor.wrap.parentNode !== body) {
        clear(body);
        body.append(state.editor.wrap);
      }
      return;
    }

    // view mode
    state.editor = null;
    const text = state.dirty ? state.draft : state.content;
    clear(body);
    const view =
      state.kind === 'md'
        ? mdViewNode(text)
        : codeViewNode(text);
    body.append(view);
    if (preserveScroll && scroller.scrollHeight > scroller.clientHeight) {
      const max = scroller.scrollHeight - scroller.clientHeight;
      scroller.scrollTop = Math.round(ratio * max);
    }
  }

  /* ---- footer ----------------------------------------------------------- */

  function renderFoot() {
    const doc = state.doc;
    const show = Boolean(doc && doc.editable && state.kind !== 'pdf' && (state.mode === 'edit' || state.dirty));
    foot.hidden = !show;
    if (!show) return;
    saveLabel.textContent = state.saving ? t('docs.saving') : t('docs.save');
    saveBtn.disabled = state.saving || !state.dirty;
    saveBtn.setAttribute('aria-label', state.saving ? t('docs.saving') : t('docs.save'));
    footHint.hidden = state.mode !== 'edit';
    footStatus.className = `docs-viewer__foot-status${state.dirty ? ' is-dirty' : state.saving ? ' is-saving' : ' is-saved'}`;
    footStatus.textContent = state.saving
      ? t('docs.saving')
      : state.dirty
        ? t('docs.unsaved')
        : t('docs.saved');
  }

  /* ---- PDF -------------------------------------------------------------- */

  function openPdfInNewTab() {
    const url = state.pdf && state.pdf.url;
    if (!url) return;
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      /* popup blocked: the iframe is still shown */
    }
  }

  function revokePdfUrl() {
    const url = state.pdf && state.pdf.url;
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
    if (state.pdf) state.pdf.url = '';
  }

  async function loadPdf() {
    const token = state.openToken;
    const docId = state.docId;
    revokePdfUrl();
    state.pdf = { status: 'loading', url: '', error: '', contentType: '', filename: '' };
    renderHead();
    renderBody();
    try {
      const result = await ctx.api.rawDocUrl(docId);
      if (!current(docId, token)) {
        if (result && result.url) {
          try { URL.revokeObjectURL(result.url); } catch { /* ignore */ }
        }
        return;
      }
      revokePdfUrl();
      state.pdf = {
        status: 'ready',
        url: result && result.url ? result.url : '',
        error: '',
        contentType: result && result.contentType ? result.contentType : 'application/pdf',
        filename: result && result.filename ? result.filename : '',
      };
      if (!state.pdf.url) {
        state.pdf.status = 'error';
        state.pdf.error = t('docs.pdfFailed', { detail: 'blob URL unavailable' });
      }
      renderHead();
      renderBody();
    } catch (error) {
      if (!current(docId, token)) return;
      state.pdf = {
        status: 'error',
        url: '',
        error: errorText(error, 'docs.pdfFailed'),
        contentType: '',
        filename: '',
      };
      renderHead();
      renderBody();
    }
  }

  /* ---- mode toggle ------------------------------------------------------ */

  function toggleMode() {
    const doc = state.doc;
    if (!doc || !doc.editable || state.kind === 'pdf') return;
    state.mode = state.mode === 'edit' ? 'view' : 'edit';
    renderHead();
    renderBody();
    renderFoot();
    if (state.mode === 'edit' && state.editor) {
      focusNode(state.editor.textarea);
    } else {
      const toggle = headActions.querySelector('.docs-viewer__toggle');
      focusNode(toggle);
    }
  }

  /* ---- detail application / reload -------------------------------------- */

  function applyDetail(detail, { forceContent = false } = {}) {
    const previousPending = state.pendingReviewRevision;
    const wasDirty = state.dirty;
    const replaceContent = forceContent || !wasDirty;
    const previousHead = state.doc ? state.doc.headRevision : null;
    const previousContentHash = state.doc ? state.doc.contentHash : '';
    state.doc = { ...(state.doc || {}), ...detail, docId: detail.docId || state.docId };
    state.kind = state.doc.kind;
    state.doc.content = replaceContent ? detail.content : state.content;
    if (replaceContent) {
      state.content = detail.content;
      state.draft = detail.content;
      state.dirty = false;
    }
    state.pendingReviewRevision = detail.pendingReviewRevision;
    if (state.pendingReviewRevision > 0) {
      if (previousPending !== state.pendingReviewRevision) {
        resetPendingReviewState();
      }
      if (Array.isArray(detail.pendingHunks) && detail.pendingHunks.length) {
        setPendingHunks(state.pendingReviewRevision, detail.pendingHunks, detail.pendingSummary || '');
      }
      if (!state.pendingChanges) void loadPendingChanges();
    } else {
      resetPendingReviewState();
    }
    // If the remote head moved while we hold a dirty draft, pollRemote sets
    // state.remote; here we only clear stale remote markers when head matches.
    if (state.doc && (previousHead !== state.doc.headRevision || previousContentHash !== state.doc.contentHash)) {
      if (!state.dirty) {
        state.remote = null;
        state.showRemoteDiff = false;
      }
    }
    return { replaceContent };
  }

  function syncEditorWithContent() {
    if (!state.editor) return;
    const textarea = state.editor.textarea;
    const next = state.draft;
    const start = Math.min(Number(textarea.selectionStart) || 0, next.length);
    const end = Math.min(Number(textarea.selectionEnd) || start, next.length);
    const scrollTop = textarea.scrollTop || 0;
    textarea.value = next;
    try {
      if (typeof textarea.setSelectionRange === 'function') textarea.setSelectionRange(start, end);
      textarea.scrollTop = scrollTop;
    } catch {
      /* ignore */
    }
    updateGutter();
  }

  async function reloadDoc({ force = false, silent = false } = {}) {
    if (!state.open || !state.docId) return false;
    if (state.dirty && !force) return false;
    const docId = state.docId;
    const token = state.openToken;
    if (!silent && !state.doc) {
      state.loading = true;
      renderBody();
    }
    try {
      const payload = await ctx.api.readDoc(docId);
      if (!current(docId, token)) return false;
      const detail = normalizeDoc(payload && payload.doc ? payload.doc : payload);
      if (!detail.name) detail.name = state.doc ? state.doc.name : state.title;
      state.loading = false;
      state.loadError = '';
      state.bannerError = '';
      state.remote = null;
      state.showRemoteDiff = false;
      const { replaceContent } = applyDetail(detail, { forceContent: true });
      if (state.mode === 'edit' && state.editor) {
        if (replaceContent) syncEditorWithContent();
      } else {
        renderBody({ preserveScroll: !silent });
      }
      renderHead();
      renderBanners();
      renderFoot();
      renderConflict();
      ensureFocusInViewer();
      if (state.kind === 'pdf') void loadPdf();
      return true;
    } catch (error) {
      if (!current(docId, token)) return false;
      state.loading = false;
      if (silent) return false;
      if (!state.doc) {
        state.loadError = errorText(error, 'docs.error');
      } else {
        state.bannerError = errorText(error, 'docs.error');
      }
      renderHead();
      renderBanners();
      renderBody();
      renderFoot();
      return false;
    }
  }

  async function onRefreshClick() {
    if (state.dirty) {
      const ok = await askConfirm({
        title: t('docs.conflict.confirmDiscardTitle'),
        message: t('docs.conflict.confirmDiscard'),
        confirmLabel: t('docs.conflict.loadLatest'),
        cancelLabel: t('common.cancel'),
        danger: true,
      });
      if (!ok) return;
      state.mode = 'view';
      state.editor = null;
      await reloadDoc({ force: true });
      return;
    }
    await reloadDoc({ force: true });
  }

  /* ---- save / conflict -------------------------------------------------- */

  function renderFootStateOnly() {
    renderFoot();
  }

  async function save() {
    if (!state.open || !state.doc || state.saving) return false;
    if (!state.doc.editable || state.kind === 'pdf') return false;
    if (!state.dirty) {
      setStatus(t('docs.saved'), 'ok');
      renderFoot();
      return true;
    }
    const docId = state.docId;
    const token = state.openToken;
    const content = state.draft;
    const baseRevision = state.doc.headRevision;
    state.saving = true;
    state.saveError = '';
    state.bannerError = '';
    renderFoot();
    renderHead();
    try {
      const payload = await ctx.api.saveDoc(docId, {
        baseRevision,
        content,
        clientEditId: uid('edit'),
      });
      if (!current(docId, token)) return false;
      const newHead = toRevisionNumber(payload && (payload.headRevision ?? payload.revision));
      state.saving = false;
      state.content = content;
      state.draft = content;
      state.dirty = false;
      state.conflict = null;
      state.conflictBusy = false;
      state.doc = {
        ...state.doc,
        headRevision: newHead !== null ? newHead : (state.doc.headRevision || 0) + 1,
        contentHash: String((payload && payload.contentHash) || state.doc.contentHash),
        updatedBy: 'user',
        updatedAt: new Date().toISOString(),
        tracked: true,
        pendingReviewRevision: 0,
        pendingReview: false,
        pendingHunks: [],
        pendingSummary: '',
      };
      state.pendingReviewRevision = 0;
      resetPendingReviewState();
      setStatus(t('docs.saved'), 'ok');
      if (typeof ctx.toast === 'function') {
        ctx.toast(t('docs.savedToast', { name: state.doc.name || state.title }), 'success');
      }
      renderHead();
      renderBanners();
      renderFoot();
      renderConflict();
      if (state.mode !== 'edit') renderBody();
      notifyChanged();
      return true;
    } catch (error) {
      if (!current(docId, token)) return false;
      state.saving = false;
      if (isStaleRevision(error)) {
        state.conflict = conflictFromError(error);
        state.conflictBusy = false;
        state.saveError = '';
        setStatus(t('docs.conflict.title'), 'error');
        renderHead();
        renderFoot();
        renderConflict();
        return false;
      }
      state.saveError = errorText(error, 'docs.saveFailed');
      setStatus(state.saveError, 'error');
      state.bannerError = state.saveError;
      renderHead();
      renderBanners();
      renderFoot();
      return false;
    }
  }

  function keepDraft() {
    state.conflict = null;
    state.conflictBusy = false;
    renderConflict();
    if (state.editor) focusNode(state.editor.textarea);
    else focusNode(panel);
  }

  async function onConflictAction(action) {
    if (!state.conflict || state.conflictBusy) return;
    const conflict = state.conflict;
    if (action === 'keep') {
      keepDraft();
      return;
    }
    if (action === 'loadLatest') {
      const ok = await askConfirm({
        title: t('docs.conflict.confirmDiscardTitle'),
        message: t('docs.conflict.confirmDiscard'),
        confirmLabel: t('docs.conflict.loadLatest'),
        cancelLabel: t('common.cancel'),
        danger: true,
      });
      if (!ok || !state.open || !state.conflict) return;
      const docId = state.docId;
      const token = state.openToken;
      state.conflictBusy = true;
      renderConflict();
      try {
        const payload = await ctx.api.readDoc(docId);
        if (!current(docId, token)) return;
        const detail = normalizeDoc(payload && payload.doc ? payload.doc : payload);
        if (!detail.name) detail.name = state.doc ? state.doc.name : state.title;
        state.conflict = null;
        state.conflictBusy = false;
        state.remote = null;
        state.showRemoteDiff = false;
        state.bannerError = '';
        applyDetail(detail, { forceContent: true });
        if (state.mode === 'edit' && state.editor) syncEditorWithContent();
        else renderBody({ preserveScroll: true });
        setStatus(t('docs.saved'), 'ok');
        renderHead();
        renderBanners();
        renderFoot();
        renderConflict();
        notifyChanged();
      } catch (error) {
        if (!current(docId, token)) return;
        state.conflictBusy = false;
        if (state.conflict) state.conflict.error = errorText(error, 'docs.error');
        renderConflict();
      }
      return;
    }
    if (action === 'overwrite') {
      const ok = await askConfirm({
        title: t('docs.conflict.confirmOverwriteTitle'),
        message: t('docs.conflict.confirmOverwrite'),
        confirmLabel: t('docs.conflict.overwrite'),
        cancelLabel: t('common.cancel'),
        danger: true,
      });
      if (!ok || !state.open || !state.conflict) return;
      const docId = state.docId;
      const token = state.openToken;
      const content = state.draft;
      const baseRevision = state.conflict.currentRevision;
      state.conflictBusy = true;
      renderConflict();
      try {
        const payload = await ctx.api.saveDoc(docId, {
          baseRevision,
          content,
          clientEditId: uid('edit'),
        });
        if (!current(docId, token)) return;
        const newHead = toRevisionNumber(payload && (payload.headRevision ?? payload.revision));
        state.conflict = null;
        state.conflictBusy = false;
        state.saving = false;
        state.content = content;
        state.draft = content;
        state.dirty = false;
        state.bannerError = '';
        state.remote = null;
        state.showRemoteDiff = false;
        state.doc = {
          ...state.doc,
          headRevision: newHead !== null ? newHead : (baseRevision || 0) + 1,
          contentHash: String((payload && payload.contentHash) || state.doc.contentHash),
          updatedBy: 'user',
          updatedAt: new Date().toISOString(),
          tracked: true,
          pendingReviewRevision: 0,
          pendingReview: false,
          pendingHunks: [],
          pendingSummary: '',
        };
        state.pendingReviewRevision = 0;
        resetPendingReviewState();
        setStatus(t('docs.saved'), 'ok');
        if (typeof ctx.toast === 'function') {
          ctx.toast(t('docs.savedToast', { name: state.doc.name || state.title }), 'success');
        }
        renderHead();
        renderBanners();
        renderFoot();
        renderConflict();
        if (state.mode !== 'edit') renderBody();
        notifyChanged();
      } catch (error) {
        if (!current(docId, token)) return;
        state.conflictBusy = false;
        if (isStaleRevision(error)) {
          // Someone saved again: show the new conflict payload, never loop.
          state.conflict = conflictFromError(error);
          renderConflict();
        } else if (state.conflict) {
          state.conflict.error = errorText(error, 'docs.saveFailed');
          renderConflict();
        }
      }
      return;
    }
  }

  function renderConflict() {
    clear(conflictBackdrop);
    if (!state.conflict) {
      conflictBackdrop.hidden = true;
      conflictBackdrop.classList.remove('is-open');
      return;
    }
    const conflict = state.conflict;
    conflictBackdrop.hidden = false;
    conflictBackdrop.classList.add('is-open');
    const dialog = el('div', {
      class: 'docs-conflict__panel',
      attrs: {
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': conflictTitleId,
      },
    });
    dialog.append(
      el('h3', { class: 'docs-conflict__title', id: conflictTitleId, text: t('docs.conflict.title') }),
      el('p', {
        class: 'docs-conflict__message',
        text: t('docs.conflict.message', {
          n: conflict.currentRevision !== null ? conflict.currentRevision : '?',
        }),
      }),
    );
    if (conflict.error) {
      dialog.append(
        el('p', { class: 'docs-conflict__error', attrs: { role: 'alert' }, text: conflict.error }),
      );
    }
    if (conflict.changes && conflict.changes.length) {
      dialog.append(
        el('div', { class: 'docs-conflict__diff' },
          el('div', { class: 'docs-conflict__diff-title', text: t('docs.conflict.diffTitle') }),
          renderChanges(conflict.changes, { truncated: conflict.truncated === true }),
        ),
      );
    }
    const actions = el('div', { class: 'docs-conflict__actions' });
    const mk = (action, labelKey, className) =>
      el(
        'button',
        {
          class: `docs-viewer__btn ${className}`.trim(),
          type: 'button',
          disabled: state.conflictBusy,
          dataset: { docsConflict: action },
          attrs: { 'aria-label': t(labelKey) },
          on: {
            click: () => {
              void onConflictAction(action);
            },
          },
        },
        el('span', { text: t(labelKey) }),
      );
    actions.append(
      mk('loadLatest', 'docs.conflict.loadLatest', ''),
      mk('overwrite', 'docs.conflict.overwrite', 'docs-viewer__btn--danger'),
      mk('keep', 'docs.conflict.keepMine', 'docs-viewer__btn--primary'),
    );
    dialog.append(actions);
    conflictBackdrop.append(dialog);
    const keepBtn = dialog.querySelector('[data-docs-conflict="keep"]');
    focusNode(keepBtn);
  }

  /* ---- AI pending review ------------------------------------------------- */

  async function loadPendingChanges() {
    const revision = state.pendingReviewRevision;
    if (!revision || !state.open) return;
    const docId = state.docId;
    const token = state.openToken;
    try {
      const payload = await ctx.api.docDiff(docId, Math.max(0, revision - 1));
      if (!current(docId, token) || state.pendingReviewRevision !== revision) return;
      const changes = Array.isArray(payload && payload.changes) ? payload.changes : [];
      const mine = changes.filter((change) => Number(change && change.revision) === revision);
      state.pendingChanges = {
        changes: mine.length ? mine : changes,
        truncated: Boolean(payload && payload.truncated),
      };
      const pendingChange = mine.length ? mine[mine.length - 1] : null;
      const pendingHunks = pendingChange && Array.isArray(pendingChange.hunks)
        ? pendingChange.hunks
        : Array.isArray(payload && payload.pendingReview && payload.pendingReview.hunks)
          ? payload.pendingReview.hunks
          : [];
      if (pendingChange || pendingHunks.length) {
        setPendingHunks(
          revision,
          pendingHunks,
          pendingChange && typeof pendingChange.summary === 'string' ? pendingChange.summary : '',
        );
      }
      renderBanners();
    } catch {
      /* the diff summary is best-effort; the review bar still works */
    }
  }

  async function keepAi() {
    if (!state.doc || state.reviewBusy || !state.pendingReviewRevision) return;
    const revision = state.pendingReviewRevision;
    const docId = state.docId;
    const token = state.openToken;
    state.reviewBusy = true;
    state.bannerError = '';
    renderBanners();
    try {
      const payload = await ctx.api.reviewDoc(docId, revision, 'keep');
      if (!current(docId, token)) return;
      state.reviewBusy = false;
      state.pendingReviewRevision = toPendingNumber(payload && payload.pendingReviewRevision);
      if (state.doc) {
        state.doc.pendingReviewRevision = state.pendingReviewRevision;
        state.doc.pendingReview = state.pendingReviewRevision > 0;
        state.doc.pendingHunks = [];
        state.doc.pendingSummary = '';
        const head = toRevisionNumber(payload && payload.headRevision);
        if (head !== null) state.doc.headRevision = head;
      }
      resetPendingReviewState();
      setStatus(t('docs.review.keepDone'), 'ok');
      renderHead();
      renderBanners();
      renderFoot();
      notifyChanged();
    } catch (error) {
      if (!current(docId, token)) return;
      state.reviewBusy = false;
      const code = error && typeof error === 'object' ? String(error.code || '') : '';
      state.bannerError =
        code === 'NOT_PENDING_REVIEW'
          ? t('docs.review.stale')
          : t('docs.review.failed', { detail: describeApiError(error) });
      renderBanners();
      // The pending marker may be stale; refresh metadata without clobbering a draft.
      void syncMeta();
    }
  }

  async function syncMeta() {
    if (!state.open || !state.docId) return;
    const docId = state.docId;
    const token = state.openToken;
    try {
      const payload = await ctx.api.readDoc(docId);
      if (!current(docId, token)) return;
      const detail = normalizeDoc(payload && payload.doc ? payload.doc : payload);
      const wasDirty = state.dirty;
      state.pendingReviewRevision = detail.pendingReviewRevision;
      if (state.doc) {
        state.doc = {
          ...state.doc,
          headRevision: detail.headRevision,
          contentHash: detail.contentHash || state.doc.contentHash,
          updatedBy: detail.updatedBy || state.doc.updatedBy,
          updatedAt: detail.updatedAt,
          size: detail.size || state.doc.size,
          pendingReviewRevision: detail.pendingReviewRevision,
          pendingReview: detail.pendingReview,
        };
      }
      if (!wasDirty && detail.hasContent) {
        state.content = detail.content;
        state.draft = detail.content;
        state.doc.content = detail.content;
        if (state.mode === 'edit' && state.editor) syncEditorWithContent();
        else if (state.mode !== 'edit') renderBody({ preserveScroll: true });
      } else if (detail.hasContent) {
        // keep the dirty draft, but the saved baseline is the new head
        state.content = detail.content;
        state.doc.content = detail.content;
      }
      if (state.pendingReviewRevision > 0) {
        if (Array.isArray(detail.pendingHunks) && detail.pendingHunks.length) {
          setPendingHunks(state.pendingReviewRevision, detail.pendingHunks, detail.pendingSummary || '');
        }
        state.pendingChanges = null;
        void loadPendingChanges();
      } else {
        resetPendingReviewState();
      }
      renderHead();
      renderBanners();
      renderFoot();
    } catch {
      /* metadata sync is best-effort */
    }
  }

  async function undoAi() {
    if (!state.doc || state.reviewBusy || !state.pendingReviewRevision) return;
    const revision = state.pendingReviewRevision;
    const ok = await askConfirm({
      title: t('docs.undoAi.confirmTitle'),
      message: t('docs.undoAi.confirm', { n: revision }),
      confirmLabel: t('docs.undoAi'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    if (!state.open || state.pendingReviewRevision !== revision) return;
    const docId = state.docId;
    const token = state.openToken;
    state.reviewBusy = true;
    state.bannerError = '';
    renderBanners();
    try {
      const payload = await ctx.api.reviewDoc(docId, revision, 'undo');
      if (!current(docId, token)) return;
      state.reviewBusy = false;
      const newHead = toRevisionNumber(payload && (payload.headRevision ?? payload.revision));
      const content = payload && typeof payload.content === 'string' ? payload.content : state.content;
      state.doc = {
        ...state.doc,
        headRevision: newHead !== null ? newHead : revision + 1,
        contentHash: String((payload && payload.contentHash) || state.doc.contentHash),
        updatedBy: 'user',
        updatedAt: new Date().toISOString(),
        pendingReviewRevision: 0,
        pendingReview: false,
        pendingHunks: [],
        pendingSummary: '',
        tracked: true,
      };
      state.pendingReviewRevision = 0;
      resetPendingReviewState();
      state.remote = null;
      state.showRemoteDiff = false;
      if (!state.dirty) {
        state.content = content;
        state.draft = content;
        state.doc.content = content;
        if (state.mode === 'edit' && state.editor) syncEditorWithContent();
        else if (state.mode !== 'edit') renderBody({ preserveScroll: true });
      } else {
        // Dirty draft: never replace the textarea; the next save will go
        // through the normal CAS conflict flow against the new head.
        state.content = content;
        state.doc.content = content;
      }
      setStatus(t('docs.undoAi.done'), 'ok');
      renderHead();
      renderBanners();
      renderFoot();
      notifyChanged();
    } catch (error) {
      if (!current(docId, token)) return;
      state.reviewBusy = false;
      if (error && error.code === 'REVERT_CONFLICT') {
        state.bannerError = t('docs.undoAi.conflict');
        renderBanners();
        void syncMeta();
      } else if (error && error.code === 'NOT_PENDING_REVIEW') {
        state.bannerError = t('docs.review.stale');
        renderBanners();
        void syncMeta();
      } else {
        state.bannerError = t('docs.review.failed', { detail: describeApiError(error) });
        renderBanners();
      }
    }
  }

  function applyReviewResult(payload, { action = 'partial' } = {}) {
    const result = payload && typeof payload === 'object' ? payload : {};
    const newHead = toRevisionNumber(result.headRevision ?? result.revision);
    const newContent = typeof result.content === 'string' ? result.content : state.content;
    const pending = toPendingNumber(result.pendingReviewRevision);
    const changeKind = String(result.changeKind || '');
    const kept =
      result.reviewState === 'kept'
      || (result.acceptedRevision !== undefined && result.changed === false && changeKind !== 'revert-ai');
    if (state.doc) {
      state.doc = {
        ...state.doc,
        headRevision: newHead !== null ? newHead : state.doc.headRevision,
        contentHash: String(result.contentHash || state.doc.contentHash || ''),
        updatedBy: 'user',
        updatedAt: new Date().toISOString(),
        tracked: true,
        pendingReviewRevision: pending,
        pendingReview: pending > 0,
        pendingHunks: [],
        pendingSummary: '',
      };
    }
    state.pendingReviewRevision = pending;
    resetPendingReviewState();
    state.remote = null;
    state.showRemoteDiff = false;
    if (state.doc && typeof newContent === 'string') {
      state.doc.content = newContent;
      if (!state.dirty) {
        state.content = newContent;
        state.draft = newContent;
        state.dirty = false;
        if (state.mode === 'edit' && state.editor) syncEditorWithContent();
        else if (state.mode !== 'edit') renderBody({ preserveScroll: true });
      } else {
        // Dirty draft: never replace the textarea; update the saved baseline.
        state.content = newContent;
      }
    }
    let statusText;
    if (changeKind === 'revert-ai') statusText = t('docs.undoAi.done');
    else if (changeKind === 'partial-ai') statusText = t('docs.review.partialDone');
    else if (kept) statusText = t('docs.review.keepDone');
    else statusText = action === 'keep' ? t('docs.review.keepDone') : t('docs.review.partialDone');
    setStatus(statusText, 'ok');
    renderHead();
    renderBanners();
    renderFoot();
    notifyChanged();
  }

  async function applySelectedHunks() {
    if (!state.doc || state.reviewBusy || !state.pendingReviewRevision) return;
    const revision = state.pendingReviewRevision;
    const docId = state.docId;
    const token = state.openToken;
    const selected = selectedHunkIndices();
    state.reviewBusy = true;
    state.bannerError = '';
    renderBanners();
    try {
      const payload = await ctx.api.reviewDoc(docId, revision, 'partial', {
        hunks: selected,
        clientEditId: uid('review'),
      });
      if (!current(docId, token)) return;
      state.reviewBusy = false;
      applyReviewResult(payload, { action: 'partial' });
    } catch (error) {
      if (!current(docId, token)) return;
      state.reviewBusy = false;
      const code = error && typeof error === 'object' ? String(error.code || '') : '';
      if (code === 'HUNK_CONFLICT' || code === 'STALE_REVISION') {
        state.bannerError = t('docs.review.conflict');
      } else if (code === 'REVERT_CONFLICT' || code === 'NOT_PENDING_REVIEW') {
        state.bannerError = t('docs.review.stale');
      } else {
        state.bannerError = t('docs.review.failed', { detail: describeApiError(error) });
      }
      renderBanners();
      void syncMeta();
    }
  }

  /* ---- polling ----------------------------------------------------------- */

  async function pollRemote() {
    if (
      !state.open ||
      !state.doc ||
      state.kind === 'pdf' ||
      state.polling ||
      state.loading ||
      state.saving ||
      state.confirmOpen
    ) {
      return;
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const docId = state.docId;
    const token = state.openToken;
    const since = state.doc.headRevision !== null ? state.doc.headRevision : 0;
    state.polling = true;
    try {
      const payload = await ctx.api.docDiff(docId, since);
      if (!current(docId, token)) return;
      const head = toRevisionNumber(payload && payload.headRevision);
      const localHead = state.doc.headRevision !== null ? state.doc.headRevision : 0;
      if (head !== null && head > localHead) {
        if (!state.dirty) {
          await reloadDoc({ force: false, silent: true });
        } else {
          state.remote = {
            headRevision: head,
            changes: Array.isArray(payload && payload.changes) ? payload.changes : [],
            truncated: Boolean(payload && payload.truncated),
          };
          renderBanners();
          notifyChanged();
        }
      }
      if (payload && payload.pendingReviewRevision !== undefined) {
        const pending = toPendingNumber(payload.pendingReviewRevision);
        if (pending !== state.pendingReviewRevision) {
          state.pendingReviewRevision = pending;
          if (state.doc) {
            state.doc.pendingReviewRevision = pending;
            state.doc.pendingReview = pending > 0;
          }
          if (pending > 0) {
            state.pendingChanges = null;
            void loadPendingChanges();
          } else {
            resetPendingReviewState();
          }
          renderBanners();
        }
      }
    } catch {
      /* polling is best-effort; explicit refresh reports errors */
    } finally {
      state.polling = false;
    }
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(() => {
      void pollRemote();
    }, DOC_VIEWER_POLL_MS);
    state.onVisibility = () => {
      if (document.visibilityState === 'visible') void pollRemote();
    };
    document.addEventListener('visibilitychange', state.onVisibility);
    state.onFocus = () => {
      if (document.visibilityState !== 'hidden') void pollRemote();
    };
    window.addEventListener('focus', state.onFocus);
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
    if (state.onVisibility) document.removeEventListener('visibilitychange', state.onVisibility);
    state.onVisibility = null;
    if (state.onFocus) window.removeEventListener('focus', state.onFocus);
    state.onFocus = null;
    state.polling = false;
  }

  /* ---- focus trap / keys ------------------------------------------------- */

  function focusableIn(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return [];
    let nodes = [];
    try {
      nodes = [...container.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])',
      )];
    } catch {
      nodes = [];
    }
    return nodes.filter((node) => {
      if (!node || node.hidden) return false;
      if (node.closest && node.closest('[hidden]')) return false;
      if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return false;
      if (typeof node.getClientRects === 'function') {
        try {
          if (!node.getClientRects().length && node !== document.activeElement) return false;
        } catch {
          /* ignore */
        }
      }
      return true;
    });
  }

  function trapFocus(event) {
    const container = state.conflict ? conflictBackdrop : panel;
    const nodes = focusableIn(container);
    if (!nodes.length) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return;
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (event.shiftKey) {
      if (active === first || !container.contains(active)) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        focusNode(last);
      }
    } else if (active === last || !container.contains(active)) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      focusNode(first);
    }
  }

  function onDocKeydown(event) {
    if (!state.open) return;
    const key = String((event && event.key) || '');
    if (state.confirmOpen) return;
    if (key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      if (state.conflict) {
        if (!state.conflictBusy) keepDraft();
        return;
      }
      void close(false);
      return;
    }
    if (key === 'Tab') {
      trapFocus(event);
      return;
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      key.toLowerCase() === 's'
    ) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      if (state.doc && state.doc.editable && state.kind !== 'pdf') void save();
    }
  }

  function attachListeners() {
    if (!state.keyHandler) {
      state.keyHandler = onDocKeydown;
      document.addEventListener('keydown', state.keyHandler, true);
    }
  }

  function detachListeners() {
    if (state.keyHandler) {
      document.removeEventListener('keydown', state.keyHandler, true);
      state.keyHandler = null;
    }
  }

  /* ---- common render ----------------------------------------------------- */

  function renderAll({ preserveScroll = false } = {}) {
    renderHead();
    renderBanners();
    renderBody({ preserveScroll });
    renderFoot();
    renderConflict();
  }

  function initialLoad(token) {
    const docId = state.docId;
    return ctx.api
      .readDoc(docId)
      .then((payload) => {
        if (!current(docId, token)) return;
        const detail = normalizeDoc(payload && payload.doc ? payload.doc : payload);
        if (!detail.name) detail.name = basenameOf(detail.relPath) || state.title || t('docs.title');
        state.item = { ...(state.item || {}), ...detail };
        state.doc = detail;
        state.docId = detail.docId || docId;
        state.kind = detail.kind;
        state.content = detail.content;
        state.draft = detail.content;
        state.dirty = false;
        state.loading = false;
        state.loadError = '';
        state.mode = 'view';
        state.editor = null;
        state.pendingReviewRevision = detail.pendingReviewRevision;
        if (state.pendingReviewRevision > 0) {
          if (detail.pendingHunks.length) {
            setPendingHunks(state.pendingReviewRevision, detail.pendingHunks, detail.pendingSummary || '');
          }
        } else {
          resetPendingReviewState();
        }
        renderAll();
        ensureFocusInViewer();
        if (detail.kind === 'pdf') void loadPdf();
        if (state.pendingReviewRevision > 0) void loadPendingChanges();
      })
      .catch((error) => {
        if (!current(docId, token)) return;
        state.loading = false;
        state.loadError = errorText(error, 'docs.error');
        renderAll();
        ensureFocusInViewer();
      });
  }

  /* ---- open / close ------------------------------------------------------ */

  async function open(docLike, options = {}) {
    const item = normalizeDoc(docLike);
    const handle = item.docId;
    if (!handle) return false;
    if (state.open) finalizeClose({ silent: true });
    state.open = true;
    state.openToken += 1;
    const token = state.openToken;
    state.docId = handle;
    state.item = item;
    state.title = item.name || basenameOf(item.relPath) || handle;
    state.doc = null;
    state.kind = item.kind;
    state.mode = 'view';
    state.content = '';
    state.draft = '';
    state.dirty = false;
    state.loading = true;
    state.loadError = '';
    state.saving = false;
    state.saveError = '';
    state.conflict = null;
    state.conflictBusy = false;
    state.pendingReviewRevision = 0;
    resetPendingReviewState();
    state.remote = null;
    state.showRemoteDiff = false;
    state.bannerError = '';
    state.reviewBusy = false;
    state.confirmOpen = false;
    state.polling = false;
    state.editor = null;
    state.pdf = { status: 'idle', url: '', error: '', contentType: '', filename: '' };
    state.callbacks = {
      onChanged: typeof options.onChanged === 'function' ? options.onChanged : null,
      onClosed: typeof options.onClosed === 'function' ? options.onClosed : null,
    };
    state.previousFocus = typeof document !== 'undefined' ? document.activeElement : null;

    if (!layer.parentNode) document.body.append(layer);
    layer.classList.add('is-open');
    layer.setAttribute('aria-hidden', 'false');
    layer.inert = false;
    titleNode.textContent = state.title;
    metaNode.textContent = '';
    clear(iconHost);
    iconHost.className = 'docs-viewer__fileicon';
    clear(banners);
    clear(body);
    clear(conflictBackdrop);
    conflictBackdrop.hidden = true;
    conflictBackdrop.classList.remove('is-open');
    panel.setAttribute('aria-label', t('docs.viewerAria', { name: state.title }));
    clear(headActions);
    renderHead();
    setStatus(t('docs.loadingFile'), '');
    renderBanners();
    renderBody();
    renderFoot();
    attachListeners();
    startPolling();
    focusNode(closeBtn || panel);
    await initialLoad(token);
    return true;
  }

  function finalizeClose({ silent = false } = {}) {
    const callbacks = state.callbacks || {};
    state.open = false;
    state.openToken += 1;
    stopPolling();
    detachListeners();
    revokePdfUrl();
    state.dirty = false;
    state.conflict = null;
    state.conflictBusy = false;
    state.saving = false;
    state.reviewBusy = false;
    state.editor = null;
    state.doc = null;
    state.item = null;
    state.remote = null;
    state.pendingReviewRevision = 0;
    resetPendingReviewState();
    state.callbacks = {};
    layer.classList.remove('is-open');
    layer.setAttribute('aria-hidden', 'true');
    layer.inert = true;
    clear(banners);
    clear(body);
    clear(conflictBackdrop);
    conflictBackdrop.hidden = true;
    conflictBackdrop.classList.remove('is-open');
    clear(headActions);
    setStatus('', '');
    renderFoot();
    const previous = state.previousFocus;
    state.previousFocus = null;
    if (previous && typeof previous.focus === 'function') {
      try {
        if (previous.isConnected !== false) previous.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    if (silent) return true;
    if (typeof callbacks.onClosed === 'function') {
      try {
        callbacks.onClosed();
      } catch {
        /* ignore */
      }
    }
    return true;
  }

  async function close(force = false) {
    if (!state.open) return true;
    if (!force && state.dirty) {
      const ok = await askConfirm({
        title: t('docs.unsavedLeaveTitle'),
        message: t('docs.unsavedLeaveMessage'),
        confirmLabel: t('docs.unsavedLeaveConfirm'),
        cancelLabel: t('docs.keepEditing'),
        danger: true,
      });
      if (!ok) return false;
    }
    if (!state.open) return true;
    finalizeClose();
    return true;
  }

  function dispose() {
    if (state.open) finalizeClose({ silent: true });
    stopPolling();
    detachListeners();
    revokePdfUrl();
    if (layer.parentNode) layer.parentNode.removeChild(layer);
    layer.classList.remove('is-open');
  }

  return {
    el: layer,
    open,
    close,
    dispose,
    isOpen: () => state.open,
    // Test/debug helpers (not part of the UI contract).
    _state: state,
  };
}
