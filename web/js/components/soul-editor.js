/* ==========================================================================
   MioAgent v103 — persona (SOUL.md) editor + persona card
   - body-level overlay editor: title 人设 / SOUL.md, markdown toolbar
     (B / I / H1 / H2 / H3 / bullet list / numbered list), textarea, preview
     toggle via the existing safe `renderMarkdown()` (DOM-only nodes), explicit
     save (PUT /api/mirror/identity {soul}), Ctrl/Cmd+S, unsaved-close
     confirmation, focus trap + focus restore, role="dialog"/aria-modal.
   - reusable Muse-style "人设" card: renders the saved soul as markdown via
     renderMarkdown(), shows updatedAt, opens the editor on click, and has an
     explicit empty state.
   No HTML strings are ever parsed; every untrusted string goes through
   textContent and renderMarkdown()'s safe DOM builder.
   ========================================================================== */

import { el, clear, svgIcon, uid } from '../utils/dom.js';
import { t } from '../i18n.js';
import { renderMarkdown } from '../utils/markdown.js';
import { describeApiError } from '../net/api-client.js';

export const MAX_SOUL = 4000;

const TONES = ['default', 'concise', 'friendly', 'professional'];
const LANGUAGES = ['auto', 'zh-CN', 'en'];

const FORMAT_TOOLS = [
  { action: 'bold', labelKey: 'soul.format.bold', text: 'B' },
  { action: 'italic', labelKey: 'soul.format.italic', text: 'I' },
  { action: 'h1', labelKey: 'soul.format.h1', text: 'H1' },
  { action: 'h2', labelKey: 'soul.format.h2', text: 'H2' },
  { action: 'h3', labelKey: 'soul.format.h3', text: 'H3' },
  { action: 'ul', labelKey: 'soul.format.ul', icon: 'list' },
  { action: 'ol', labelKey: 'soul.format.ol', text: '1.' },
];

/* --------------------------------------------------------------------------
   Pure helpers (exported for offline tests)
   -------------------------------------------------------------------------- */

/** Count user-visible characters (code points), matching the gateway limit. */
export function soulCharCount(value) {
  return [...String(value == null ? '' : value)].length;
}

/** Accept {identity}, {data:{identity}} or a bare identity record. */
export function identityOf(payload) {
  if (!payload || typeof payload !== 'object') return {};
  if (payload.identity && typeof payload.identity === 'object') return payload.identity;
  if (
    payload.data && typeof payload.data === 'object'
    && payload.data.identity && typeof payload.data.identity === 'object'
  ) {
    return payload.data.identity;
  }
  if (
    'name' in payload || 'soul' in payload || 'tone' in payload
    || 'language' in payload || 'updatedAt' in payload
  ) {
    return payload;
  }
  return {};
}

/** Short markdown excerpt for the persona card (first lines, capped chars). */
export function soulExcerpt(soul, maxLines = 6, maxChars = 520) {
  const raw = String(soul == null ? '' : soul).replace(/\r\n?/g, '\n').trim();
  if (!raw) return '';
  const lines = raw.split('\n');
  const lineLimit = Math.max(1, Math.trunc(Number(maxLines)) || 6);
  const charLimit = Math.max(40, Math.trunc(Number(maxChars)) || 520);
  let out = lines.slice(0, lineLimit).join('\n');
  let cut = lines.length > lineLimit;
  if (soulCharCount(out) > charLimit) {
    out = [...out].slice(0, charLimit).join('');
    cut = true;
  }
  return cut ? `${out.replace(/\s+$/u, '')}…` : out;
}

/** Local `YYYY-MM-DD HH:mm` for the saved timestamp; '' when unknown. */
export function formatSavedAt(value) {
  if (value === null || value === undefined || value === '') return '';
  let date;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) date = new Date(Number(value));
  else date = new Date(String(value));
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function toneLabel(tone) {
  const value = TONES.includes(tone) ? tone : 'default';
  return t(`identity.tone.${value}`);
}

export function languageLabel(language) {
  const value = LANGUAGES.includes(language) ? language : 'auto';
  return t(`identity.lang.${value}`);
}

function clampRange(text, start, end) {
  const length = text.length;
  const toInt = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  };
  let a = Math.max(0, Math.min(length, toInt(start, 0)));
  let b = Math.max(0, Math.min(length, toInt(end, a)));
  if (b < a) {
    const swap = a;
    a = b;
    b = swap;
  }
  return [a, b];
}

function toggleWrap(text, start, end, marker, placeholder) {
  const len = marker.length;
  const selected = text.slice(start, end);
  if (
    start - len >= 0 && text.slice(start - len, start) === marker
    && text.slice(end, end + len) === marker
  ) {
    const next = text.slice(0, start - len) + selected + text.slice(end + len);
    return { text: next, selectionStart: start - len, selectionEnd: end - len };
  }
  if (selected.length > len * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(len, selected.length - len);
    return {
      text: text.slice(0, start) + inner + text.slice(end),
      selectionStart: start,
      selectionEnd: start + inner.length,
    };
  }
  const body = selected || placeholder;
  const next = text.slice(0, start) + marker + body + marker + text.slice(end);
  const innerStart = start + len;
  return { text: next, selectionStart: innerStart, selectionEnd: innerStart + body.length };
}

function lineBounds(text, start, end) {
  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  let lineEnd = text.indexOf('\n', end);
  if (lineEnd === -1) lineEnd = text.length;
  return { lineStart, lineEnd };
}

const HEADING_PREFIX_RE = /^\s{0,3}#{1,6}\s+/;
const LIST_PREFIX_RE = /^\s{0,3}(?:[-*+]|\d{1,9}\.)\s+/;

function applyHeading(text, start, end, level) {
  const { lineStart, lineEnd } = lineBounds(text, start, end);
  const block = text.slice(lineStart, lineEnd);
  const lines = block.split('\n');
  const prefix = `${'#'.repeat(level)} `;
  const nextLines = lines.map((line) => {
    const stripped = line.replace(HEADING_PREFIX_RE, '');
    if (!stripped.trim() && lines.length > 1) return line;
    return `${prefix}${stripped}`;
  });
  const nextBlock = nextLines.join('\n');
  const next = text.slice(0, lineStart) + nextBlock + text.slice(lineEnd);
  if (start === end) {
    const offset = start - lineStart;
    const strippedLen = (lines[0] || '').replace(HEADING_PREFIX_RE, '').length;
    const caret = lineStart + prefix.length + Math.min(offset, strippedLen);
    return { text: next, selectionStart: caret, selectionEnd: caret };
  }
  return {
    text: next,
    selectionStart: lineStart,
    selectionEnd: lineStart + nextBlock.length,
  };
}

function applyList(text, start, end, ordered) {
  const { lineStart, lineEnd } = lineBounds(text, start, end);
  const block = text.slice(lineStart, lineEnd);
  const lines = block.split('\n');
  const nextLines = [];
  let index = 1;
  for (const line of lines) {
    if (!line.trim()) {
      nextLines.push(line);
      continue;
    }
    const stripped = line.replace(LIST_PREFIX_RE, '');
    nextLines.push(ordered ? `${index}. ${stripped}` : `- ${stripped}`);
    index += 1;
  }
  const nextBlock = nextLines.join('\n');
  const next = text.slice(0, lineStart) + nextBlock + text.slice(lineEnd);
  if (start === end) {
    const marker = ordered ? '1. ' : '- ';
    const strippedLen = (lines[0] || '').replace(LIST_PREFIX_RE, '').length;
    const caret = lineStart + marker.length + Math.min(start - lineStart, strippedLen);
    return { text: next, selectionStart: caret, selectionEnd: caret };
  }
  return {
    text: next,
    selectionStart: lineStart,
    selectionEnd: lineStart + nextBlock.length,
  };
}

/**
 * Apply one markdown toolbar action to a textarea value/selection.
 * Pure: returns `{text, selectionStart, selectionEnd}`; never touches the DOM.
 * action: bold | italic | h1 | h2 | h3 | ul | ol
 */
export function applySoulFormat(value, selectionStart, selectionEnd, action) {
  const text = String(value == null ? '' : value);
  const [start, end] = clampRange(text, selectionStart, selectionEnd);
  switch (action) {
    case 'bold':
      return toggleWrap(text, start, end, '**', t('soul.placeholderBold'));
    case 'italic':
      return toggleWrap(text, start, end, '*', t('soul.placeholderItalic'));
    case 'h1':
      return applyHeading(text, start, end, 1);
    case 'h2':
      return applyHeading(text, start, end, 2);
    case 'h3':
      return applyHeading(text, start, end, 3);
    case 'ul':
      return applyList(text, start, end, false);
    case 'ol':
      return applyList(text, start, end, true);
    default:
      return { text, selectionStart: start, selectionEnd: end };
  }
}

/**
 * Render persona markdown for previews. Delegates every non-heading block to
 * the shared safe `renderMarkdown()`; heading lines (`#` … `######`) are built
 * here as plain heading elements because the shared renderer has no heading
 * block yet. Output is DOM nodes only; no HTML string is parsed.
 */
const SOUL_HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;

export function renderSoulMarkdown(text) {
  const source = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  const out = document.createDocumentFragment();
  let buffer = [];
  let inFence = false;
  const flush = () => {
    if (!buffer.length) return;
    const chunk = buffer.join('\n');
    buffer = [];
    if (chunk.trim()) out.append(renderMarkdown(chunk));
  };
  for (const line of source.split('\n')) {
    if (/^\s{0,3}```/.test(line)) {
      inFence = !inFence;
      buffer.push(line);
      continue;
    }
    if (!inFence) {
      const match = SOUL_HEADING_RE.exec(line);
      if (match) {
        flush();
        const level = Math.min(6, match[1].length);
        out.append(el(`h${level}`, {
          class: `soul-preview__heading soul-preview__h${level}`,
          text: match[2] || '',
        }));
        continue;
      }
    }
    buffer.push(line);
  }
  flush();
  return out;
}

function errorText(error) {
  if (!error) return t('common.unknownError');
  if (typeof error === 'string') return error.slice(0, 200);
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : null;
  const message = error.message || (payload && payload.message) || error.error || error.code;
  return String(message || (typeof describeApiError === 'function' ? describeApiError(error) : error)).slice(0, 200);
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

/* --------------------------------------------------------------------------
   Editor overlay
   -------------------------------------------------------------------------- */

const openEditors = new Set();

export function isSoulEditorOpen() {
  return openEditors.size > 0;
}

/** Close every open persona editor (used on locale remount / user switch). */
export function closeSoulEditor() {
  for (const editor of [...openEditors]) {
    try {
      editor.close(true);
    } catch {
      /* ignore */
    }
  }
}

export function createSoulEditor(ctx, options = {}) {
  const titleId = uid('soul-title');
  const editor = {};
  let open = false;
  let record = {};
  let baseSoul = '';
  let dirty = false;
  let saving = false;
  let confirmOpen = false;
  let inlineConfirmCancel = null;
  let inlineConfirmBox = null;
  let previousFocus = null;
  let viewMode = 'edit';
  let onSaved = null;
  let onClosed = null;

  const layer = el('div', {
    class: 'soul-layer',
    hidden: true,
    attrs: { 'aria-hidden': 'true' },
  });
  const backdrop = el('div', { class: 'soul-layer__backdrop' });

  const titleNode = el('h2', { class: 'soul-editor__title', id: titleId, text: t('soul.title') });
  const fileNode = el('span', { class: 'soul-editor__file', text: t('soul.fileName') });
  const metaNode = el('div', { class: 'soul-editor__meta' });
  const closeBtn = el(
    'button',
    {
      class: 'soul-icon-btn soul-editor__close',
      type: 'button',
      attrs: { 'aria-label': t('soul.closeAria'), title: t('soul.closeAria') },
      on: { click: () => { void requestClose(); } },
    },
    svgIcon('x', 18),
  );

  const toolbar = el('div', {
    class: 'soul-editor__toolbar',
    attrs: { role: 'toolbar', 'aria-label': t('soul.toolbarAria') },
  });
  for (const tool of FORMAT_TOOLS) {
    const label = t(tool.labelKey);
    const content = tool.icon
      ? svgIcon(tool.icon, 15)
      : el('span', { class: 'soul-tool__text', text: tool.text });
    toolbar.append(el(
      'button',
      {
        class: `soul-tool soul-tool--${tool.action}`,
        type: 'button',
        dataset: { action: tool.action },
        attrs: { 'aria-label': label, title: label },
        on: { click: () => applyToolbar(tool.action) },
      },
      content,
    ));
  }

  const viewEditBtn = el(
    'button',
    {
      class: 'soul-view__btn is-active',
      type: 'button',
      dataset: { view: 'edit' },
      attrs: { 'aria-pressed': 'true' },
      on: { click: () => setView('edit') },
    },
    el('span', { text: t('soul.editTab') }),
  );
  const viewPreviewBtn = el(
    'button',
    {
      class: 'soul-view__btn',
      type: 'button',
      dataset: { view: 'preview' },
      attrs: { 'aria-pressed': 'false' },
      on: { click: () => setView('preview') },
    },
    el('span', { text: t('soul.preview') }),
  );
  const viewToggle = el(
    'div',
    { class: 'soul-view', attrs: { role: 'group', 'aria-label': t('soul.viewAria') } },
    viewEditBtn,
    viewPreviewBtn,
  );

  const textarea = el('textarea', {
    class: 'soul-editor__textarea',
    maxlength: MAX_SOUL,
    rows: 16,
    placeholder: t('soul.placeholder'),
    attrs: {
      'aria-label': t('soul.textareaAria'),
      spellcheck: 'false',
    },
    on: {
      input: () => { onInput(); },
    },
  });
  const editorPane = el('div', { class: 'soul-editor__pane' }, textarea);

  const previewHost = el('div', { class: 'soul-editor__preview' });
  const previewPane = el('div', { class: 'soul-editor__previewpane', hidden: true }, previewHost);

  const charCount = el('span', { class: 'soul-editor__count' });
  const statusNode = el('span', {
    class: 'soul-editor__status',
    attrs: { role: 'status', 'aria-live': 'polite' },
  });

  const resetBtn = el(
    'button',
    {
      class: 'btn btn--ghost soul-editor__reset',
      type: 'button',
      on: { click: () => { resetDraft(); } },
    },
    el('span', { text: t('soul.reset') }),
  );
  const cancelBtn = el(
    'button',
    {
      class: 'btn btn--secondary soul-editor__cancel',
      type: 'button',
      on: { click: () => { void requestClose(); } },
    },
    el('span', { text: t('soul.cancel') }),
  );
  const saveBtn = el(
    'button',
    {
      class: 'btn btn--primary soul-editor__save',
      type: 'button',
      on: { click: () => { void save(); } },
    },
    svgIcon('check', 15),
    el('span', { text: t('soul.save') }),
  );

  const panel = el(
    'div',
    {
      class: 'soul-editor',
      tabindex: '-1',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        'aria-label': t('soul.editorAria'),
      },
    },
    el(
      'div',
      { class: 'soul-editor__head' },
      el(
        'div',
        { class: 'soul-editor__titlewrap' },
        el('span', { class: 'soul-editor__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('user', 18)),
        el(
          'div',
          { class: 'soul-editor__titles' },
          el('div', { class: 'soul-editor__titleline' }, titleNode, fileNode),
          metaNode,
        ),
      ),
      el('div', { class: 'soul-editor__head-actions' }, viewToggle, closeBtn),
    ),
    toolbar,
    el(
      'div',
      { class: 'soul-editor__body' },
      editorPane,
      previewPane,
    ),
    el(
      'div',
      { class: 'soul-editor__foot' },
      el('div', { class: 'soul-editor__foot-info' }, charCount, statusNode),
      el('div', { class: 'soul-editor__foot-actions' }, resetBtn, cancelBtn, saveBtn),
    ),
  );
  layer.append(backdrop, panel);

  backdrop.addEventListener('click', () => { void requestClose(); });

  /* ---- state / chrome ---------------------------------------------------- */

  function setStatus(kind, detail) {
    if (typeof statusNode.classList?.remove === 'function') {
      for (const name of ['is-ok', 'is-dirty', 'is-saving', 'is-error']) {
        statusNode.classList.remove(name);
      }
    }
    let text = '';
    if (kind === 'saved') {
      text = t('soul.savedAt', { time: formatSavedAt(record.updatedAt) || t('soul.savedJustNow') });
      statusNode.classList?.add?.('is-ok');
    } else if (kind === 'dirty') {
      text = t('soul.unsaved');
      statusNode.classList?.add?.('is-dirty');
    } else if (kind === 'saving') {
      text = t('soul.saving');
      statusNode.classList?.add?.('is-saving');
    } else if (kind === 'error') {
      text = detail || t('soul.saveFailed', { detail: t('common.unknownError') });
      statusNode.classList?.add?.('is-error');
    } else {
      const stamp = formatSavedAt(record.updatedAt);
      text = stamp ? t('soul.savedAt', { time: stamp }) : t('soul.notSavedYet');
      if (stamp) statusNode.classList?.add?.('is-ok');
    }
    statusNode.textContent = text;
  }

  function updateChrome() {
    const count = soulCharCount(textarea.value);
    charCount.textContent = t('soul.charCount', { count, max: MAX_SOUL });
    resetBtn.disabled = !dirty || saving;
    saveBtn.disabled = saving;
    panel.setAttribute('aria-busy', saving ? 'true' : 'false');
  }

  function renderPreview() {
    clear(previewHost);
    const text = String(textarea.value || '');
    if (!text.trim()) {
      previewHost.append(el('p', { class: 'soul-editor__empty', text: t('soul.previewEmpty') }));
      return;
    }
    previewHost.append(renderSoulMarkdown(text));
  }

  function setView(mode) {
    viewMode = mode === 'preview' ? 'preview' : 'edit';
    editorPane.hidden = viewMode !== 'edit';
    previewPane.hidden = viewMode !== 'preview';
    viewEditBtn.classList.toggle('is-active', viewMode === 'edit');
    viewPreviewBtn.classList.toggle('is-active', viewMode === 'preview');
    viewEditBtn.setAttribute('aria-pressed', String(viewMode === 'edit'));
    viewPreviewBtn.setAttribute('aria-pressed', String(viewMode === 'preview'));
    if (viewMode === 'preview') renderPreview();
  }

  function onInput() {
    dirty = textarea.value !== baseSoul;
    setStatus(dirty ? 'dirty' : (record.updatedAt ? 'saved' : 'idle'));
    updateChrome();
  }

  function applyToolbar(action) {
    if (!open || saving) return;
    const result = applySoulFormat(
      textarea.value,
      textarea.selectionStart,
      textarea.selectionEnd,
      action,
    );
    textarea.value = result.text;
    try {
      textarea.setSelectionRange(result.selectionStart, result.selectionEnd);
    } catch {
      /* ignore */
    }
    focusNode(textarea);
    onInput();
  }

  function resetDraft() {
    if (!open || saving) return;
    textarea.value = baseSoul;
    try {
      textarea.setSelectionRange(baseSoul.length, baseSoul.length);
    } catch {
      /* ignore */
    }
    dirty = false;
    setStatus(record.updatedAt ? 'saved' : 'idle');
    updateChrome();
    focusNode(textarea);
  }

  /* ---- save -------------------------------------------------------------- */

  async function save() {
    if (!open || saving) return false;
    const draft = String(textarea.value == null ? '' : textarea.value);
    if (soulCharCount(draft) > MAX_SOUL) {
      setStatus('error', t('soul.tooLong', { max: MAX_SOUL }));
      updateChrome();
      return false;
    }
    const api = ctx && ctx.api ? ctx.api : null;
    const saveFn = api
      ? (typeof api.saveIdentity === 'function'
        ? api.saveIdentity
        : (typeof api.updateIdentity === 'function' ? api.updateIdentity : null))
      : null;
    if (!saveFn) {
      setStatus('error', t('soul.saveFailed', { detail: t('common.apiNotReady', { name: 'saveIdentity' }) }));
      updateChrome();
      return false;
    }
    saving = true;
    setStatus('saving');
    updateChrome();
    try {
      const result = await saveFn.call(api, { soul: draft });
      if (result && result.ok === false) {
        throw new Error(result.message || result.error || t('soul.save'));
      }
      const saved = identityOf(result);
      const nextSoul = typeof saved.soul === 'string' ? saved.soul : draft;
      const stamp = typeof saved.updatedAt === 'string' && saved.updatedAt
        ? saved.updatedAt
        : (record.updatedAt || new Date().toISOString());
      record = { ...record, ...saved, soul: nextSoul, updatedAt: stamp };
      baseSoul = nextSoul;
      if (textarea.value !== nextSoul) textarea.value = nextSoul;
      dirty = false;
      saving = false;
      setStatus('saved');
      updateChrome();
      if (viewMode === 'preview') renderPreview();
      if (typeof onSaved === 'function') {
        try {
          onSaved({ ...record });
        } catch {
          /* a broken listener must not break saving */
        }
      }
      if (ctx && typeof ctx.toast === 'function') {
        try {
          ctx.toast(t('soul.savedToast'), 'success');
        } catch {
          /* ignore */
        }
      }
      return true;
    } catch (error) {
      saving = false;
      setStatus('error', t('soul.saveFailed', { detail: errorText(error) }));
      updateChrome();
      return false;
    }
  }

  /* ---- close / confirm --------------------------------------------------- */

  function inlineConfirm() {
    return new Promise((resolve) => {
      const box = el(
        'div',
        {
          class: 'soul-confirm',
          attrs: {
            role: 'alertdialog',
            'aria-modal': 'true',
            'aria-label': t('soul.discardTitle'),
          },
        },
        el('h3', { class: 'soul-confirm__title', text: t('soul.discardTitle') }),
        el('p', { class: 'soul-confirm__text', text: t('soul.discardMessage') }),
        el(
          'div',
          { class: 'soul-confirm__actions' },
          el(
            'button',
            {
              class: 'btn btn--secondary soul-confirm__keep',
              type: 'button',
              on: { click: () => finish(false) },
            },
            el('span', { text: t('soul.keepEditing') }),
          ),
          el(
            'button',
            {
              class: 'btn btn--danger soul-confirm__discard',
              type: 'button',
              on: { click: () => finish(true) },
            },
            el('span', { text: t('soul.discardConfirm') }),
          ),
        ),
      );
      function finish(value) {
        inlineConfirmCancel = null;
        inlineConfirmBox = null;
        if (box.parentNode) box.parentNode.removeChild(box);
        resolve(Boolean(value));
      }
      inlineConfirmBox = box;
      inlineConfirmCancel = () => finish(false);
      layer.append(box);
      focusNode(box.querySelector('.soul-confirm__keep'));
    });
  }

  function close(force) {
    if (!open) return false;
    open = false;
    confirmOpen = false;
    inlineConfirmCancel = null;
    inlineConfirmBox = null;
    detachKeys();
    layer.classList.remove('is-open');
    layer.setAttribute('aria-hidden', 'true');
    layer.hidden = true;
    if (layer.parentNode) layer.parentNode.removeChild(layer);
    clear(previewHost);
    const previous = previousFocus;
    previousFocus = null;
    const closed = onClosed;
    onSaved = null;
    onClosed = null;
    openEditors.delete(editor);
    textarea.value = '';
    dirty = false;
    saving = false;
    if (previous && typeof previous.focus === 'function') {
      try {
        if (previous.isConnected !== false) previous.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    if (force !== 'silent' && typeof closed === 'function') {
      try {
        closed();
      } catch {
        /* ignore */
      }
    }
    return true;
  }

  async function requestClose() {
    if (!open || saving) return false;
    if (dirty) {
      confirmOpen = true;
      let discard = false;
      try {
        if (ctx && typeof ctx.confirm === 'function') {
          discard = Boolean(await ctx.confirm({
            title: t('soul.discardTitle'),
            message: t('soul.discardMessage'),
            confirmLabel: t('soul.discardConfirm'),
            cancelLabel: t('soul.keepEditing'),
            danger: true,
          }));
        } else {
          discard = await inlineConfirm();
        }
      } catch {
        discard = false;
      }
      confirmOpen = false;
      if (!discard) {
        focusNode(textarea);
        return false;
      }
    }
    close(true);
    return true;
  }

  /* ---- open / keys ------------------------------------------------------- */

  function focusableIn(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return [];
    let nodes = [];
    try {
      nodes = [...container.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )];
    } catch {
      nodes = [];
    }
    return nodes.filter((node) => {
      if (!node || node.hidden) return false;
      if (node.closest && node.closest('[hidden]')) return false;
      if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return false;
      return true;
    });
  }

  function trapFocus(event) {
    if (confirmOpen && inlineConfirmBox) {
      const nodes = focusableIn(inlineConfirmBox);
      if (!nodes.length) return;
      const active = document.activeElement;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey) {
        if (active === first || !inlineConfirmBox.contains(active)) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          focusNode(last);
        }
      } else if (active === last || !inlineConfirmBox.contains(active)) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        focusNode(first);
      }
      return;
    }
    const nodes = focusableIn(panel);
    if (!nodes.length) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return;
    }
    const active = document.activeElement;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (event.shiftKey) {
      if (active === first || !panel.contains(active)) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        focusNode(last);
      }
    } else if (active === last || !panel.contains(active)) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      focusNode(first);
    }
  }

  function onDocKeydown(event) {
    if (!open) return;
    const key = String((event && event.key) || '');
    if (confirmOpen) {
      if (key === 'Escape' && inlineConfirmCancel) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        inlineConfirmCancel();
      }
      if (key === 'Tab') trapFocus(event);
      return;
    }
    if (key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      void requestClose();
      return;
    }
    if (key === 'Tab') {
      trapFocus(event);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && key.toLowerCase() === 's') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      void save();
    }
  }

  function attachKeys() {
    document.addEventListener('keydown', onDocKeydown, true);
  }

  function detachKeys() {
    document.removeEventListener('keydown', onDocKeydown, true);
  }

  function openEditor(identity, openOptions = {}) {
    if (open) close(true);
    record = identityOf(identity);
    baseSoul = typeof record.soul === 'string' ? record.soul : '';
    textarea.value = baseSoul;
    dirty = false;
    saving = false;
    confirmOpen = false;
    viewMode = 'edit';
    onSaved = typeof openOptions.onSaved === 'function'
      ? openOptions.onSaved
      : (typeof options.onSaved === 'function' ? options.onSaved : null);
    onClosed = typeof openOptions.onClosed === 'function'
      ? openOptions.onClosed
      : (typeof options.onClosed === 'function' ? options.onClosed : null);
    previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
    const savedStamp = formatSavedAt(record.updatedAt);
    metaNode.textContent = [
      record.name ? String(record.name) : t('identity.card.defaultName'),
      savedStamp ? t('soul.savedAt', { time: savedStamp }) : t('soul.notSavedYet'),
    ].join(' · ');
    setView('edit');
    setStatus(record.updatedAt ? 'saved' : 'idle');
    updateChrome();
    if (!layer.parentNode) document.body.append(layer);
    layer.hidden = false;
    layer.classList.add('is-open');
    layer.setAttribute('aria-hidden', 'false');
    open = true;
    openEditors.add(editor);
    attachKeys();
    focusNode(textarea);
    return editor;
  }

  // `open` is both the state flag and the public method name; keep the flag in
  // a closure variable and expose the method on the controller.
  Object.assign(editor, {
    el: layer,
    open: openEditor,
    close,
    requestClose,
    save,
    isOpen: () => open,
    isDirty: () => dirty,
    elements: { textarea, toolbar, previewHost, statusNode, saveBtn, resetBtn, cancelBtn, closeBtn, panel, backdrop },
  });
  return editor;
}

/** Open a fresh persona editor overlay. Closes any previously opened one. */
export function openSoulEditor(ctx, identity, options = {}) {
  closeSoulEditor();
  const editor = createSoulEditor(ctx, options);
  return editor.open(identity, options);
}

/* --------------------------------------------------------------------------
   Persona card (Muse-style "人设 / Persona" card)
   -------------------------------------------------------------------------- */

export function createSoulCard(ctx, options = {}) {
  let record = {};
  let editor = null;

  const timeNode = el('div', { class: 'soul-card__time' });
  const previewHost = el('div', { class: 'soul-card__preview' });
  const card = el(
    'article',
    { class: 'soul-card is-empty' },
    el(
      'div',
      { class: 'soul-card__head' },
      el(
        'div',
        { class: 'soul-card__heading' },
        el('span', { class: 'soul-card__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('sparkles', 16)),
        el(
          'div',
          { class: 'soul-card__titles' },
          el('h3', { class: 'soul-card__title', text: t('soul.cardTitle') }),
          el('span', { class: 'soul-card__file', text: t('soul.fileName') }),
        ),
      ),
      el(
        'button',
        {
          class: 'soul-card__edit',
          type: 'button',
          attrs: { 'aria-label': t('soul.editAria'), title: t('soul.editAria') },
          on: {
            click: (event) => {
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
              openEditor();
            },
          },
        },
        svgIcon('pencil', 14),
        el('span', { text: t('soul.edit') }),
      ),
    ),
    previewHost,
    el(
      'div',
      { class: 'soul-card__foot' },
      timeNode,
      el('span', { class: 'soul-card__chevron', attrs: { 'aria-hidden': 'true' } }, svgIcon('chevron-right', 14)),
    ),
  );

  card.addEventListener('click', (event) => {
    const target = event && event.target;
    if (target && typeof target.closest === 'function' && target.closest('a, button')) return;
    openEditor();
  });

  function setIdentity(value) {
    record = identityOf(value);
    const soul = typeof record.soul === 'string' ? record.soul : '';
    clear(previewHost);
    if (soul.trim()) {
      card.classList.remove('is-empty');
      previewHost.classList.add('is-filled');
      previewHost.append(renderSoulMarkdown(soulExcerpt(soul)));
    } else {
      card.classList.add('is-empty');
      previewHost.classList.remove('is-filled');
      previewHost.append(el(
        'div',
        { class: 'soul-card__empty' },
        svgIcon('pencil', 15),
        el('span', { text: t('soul.empty') }),
      ));
    }
    const stamp = formatSavedAt(record.updatedAt);
    timeNode.textContent = stamp ? t('soul.savedAt', { time: stamp }) : t('soul.notSavedYet');
    timeNode.classList.toggle('is-empty', !stamp);
  }

  function openEditor() {
    if (!editor) {
      editor = createSoulEditor(ctx, {
        onSaved: (saved) => {
          setIdentity(saved);
          if (typeof options.onSaved === 'function') options.onSaved(saved);
        },
      });
    }
    editor.open(record, {
      onSaved: (saved) => {
        setIdentity(saved);
        if (typeof options.onSaved === 'function') options.onSaved(saved);
      },
    });
    return editor;
  }

  setIdentity({});

  return {
    el: card,
    setIdentity,
    open: openEditor,
    getIdentity: () => ({ ...record }),
    getEditor: () => editor,
  };
}
