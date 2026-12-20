/* ==========================================================================
   MioAgent v3.7 — artifact strip (交付物卡片条)
   Horizontal card strip rendered under an assistant message / task. Shows the
   files the agent produced inside the conversation workspace. Zero-build ES
   module. All text goes through el()/textContent — no HTML strings.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';

const KIND_ICONS = {
  image: 'image',
  document: 'newspaper',
  data: 'layers',
  code: 'terminal',
  other: 'paperclip',
};

const KIND_LABEL_KEYS = {
  image: 'artifacts.kind.image',
  document: 'artifacts.kind.document',
  data: 'artifacts.kind.data',
  code: 'artifacts.kind.code',
  other: 'artifacts.kind.other',
};

function kindLabel(kind) {
  return t(KIND_LABEL_KEYS[kind] || KIND_LABEL_KEYS.other);
}

/** Human-friendly byte size. */
function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function kindOf(item) {
  const kind = String((item && item.kind) || '').toLowerCase();
  return KIND_ICONS[kind] ? kind : 'other';
}

function nameOf(item) {
  const name = item && (item.name || item.relPath);
  return String(name || t('artifacts.untitled'));
}

function relPathOf(item) {
  return String((item && item.relPath) || '') || String((item && item.path) || '');
}

/**
 * Pure renderer: build a DOM node for a list of artifact items.
 * @param {Array<object>} items
 * @param {{onOpen?:Function,onDelete?:Function}} handlers
 * @returns {HTMLElement}
 */
export function renderArtifacts(items, { onOpen, onDelete } = {}) {
  const list = Array.isArray(items) ? items : [];
  const strip = el('div', {
    class: 'artifact-strip',
    attrs: { role: 'group', 'aria-label': t('artifacts.title') },
  });

  const head = el(
    'div',
    { class: 'artifact-strip__head' },
    el('span', { class: 'artifact-strip__icon' }, svgIcon('paperclip', 14)),
    el('span', { class: 'artifact-strip__title', text: t('artifacts.title') }),
    el('span', { class: 'artifact-strip__count', text: String(list.length) }),
  );
  strip.append(head);

  const track = el('div', { class: 'artifact-strip__track' });
  if (!list.length) {
    track.append(el('div', { class: 'artifact-strip__empty', text: t('artifacts.empty') }));
  }
  strip.append(track);

  for (const item of list) {
    const source = item && typeof item === 'object' ? item : {};
    const name = nameOf(source);
    const relPath = relPathOf(source);
    const kind = kindOf(source);
    const meta = [kindLabel(kind)];
    const size = formatSize(source.size);
    if (size) meta.push(size);

    const openBtn = el(
      'button',
      {
        class: 'artifact-card__action artifact-card__action--open',
        type: 'button',
        attrs: { 'aria-label': t('artifacts.downloadAria', { name }), title: t('artifacts.download') },
        on: {
          click: (event) => {
            event.stopPropagation();
            if (typeof onOpen === 'function') onOpen(relPath, source);
          },
        },
      },
      svgIcon('download', 15),
    );

    const delBtn = el(
      'button',
      {
        class: 'artifact-card__action artifact-card__action--delete',
        type: 'button',
        attrs: { 'aria-label': t('artifacts.deleteAria', { name }), title: t('common.delete') },
        on: {
          click: (event) => {
            event.stopPropagation();
            if (typeof onDelete === 'function') onDelete(relPath, source);
          },
        },
      },
      svgIcon('trash', 15),
    );

    const card = el(
      'article',
      {
        class: `artifact-card artifact-card--${kind}`,
        attrs: { role: 'listitem', 'aria-label': t('artifacts.cardAria', { kind: kindLabel(kind), name }) },
      },
      el(
        'div',
        { class: 'artifact-card__thumb' },
        svgIcon(KIND_ICONS[kind], 22),
      ),
      el(
        'div',
        { class: 'artifact-card__body' },
        el('div', { class: 'artifact-card__name', text: name, attrs: { title: name } }),
        el('div', { class: 'artifact-card__meta', text: meta.filter(Boolean).join(' · ') }),
      ),
      el(
        'div',
        { class: 'artifact-card__actions' },
        openBtn,
        delBtn,
      ),
    );
    track.append(card);
  }

  return strip;
}

/**
 * Create a stateful artifact strip component for the chat stream.
 * `update(state)` reads `state.artifacts` (or `state.message.artifacts`) and
 * re-renders; it is a no-op when there is nothing to show.
 *
 * @param {{api?:object,toast?:Function}} ctx
 * @returns {{el:HTMLElement,update:Function,setItems:Function}}
 */
export function createArtifactStrip(ctx) {
  const host = el('div', { class: 'artifact-strip-host' });
  let currentItems = [];
  let lastSignature = '';

  function notify(message, kind) {
    try {
      if (ctx && typeof ctx.toast === 'function') ctx.toast(message, kind || 'info');
    } catch { /* ignore */ }
  }

  function openWindow(url) {
    if (typeof url !== 'string' || !url) return;
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      notify(t('artifacts.openFailed'), 'error');
    }
  }

  async function open(relPath) {
    const api = ctx && ctx.api;
    if (!api || typeof api.downloadArtifact !== 'function') {
      notify(t('artifacts.downloadNotReady'), 'error');
      return;
    }
    try {
      // Support both a synchronous URL and a Promise<string> (e.g. a
      // fetch-with-headers -> blob: URL implementation).
      const url = await api.downloadArtifact(relPath);
      openWindow(url && typeof url === 'object' ? url.url : url);
    } catch (error) {
      notify(t('artifacts.downloadFailed', {
        detail: (error && error.message) || t('common.unknownError'),
      }), 'error');
    }
  }

  async function remove(relPath, item) {
    const api = ctx && ctx.api;
    if (!api || typeof api.removeArtifact !== 'function') {
      notify(t('artifacts.deleteNotReady'), 'error');
      return;
    }
    try {
      const result = await api.removeArtifact(relPath);
      if (result && result.ok === false) {
        throw new Error(result.message || result.error || t('artifacts.deleteFailedShort'));
      }
      notify(t('artifacts.deleted', { name: nameOf(item) }), 'success');
      currentItems = currentItems.filter((entry) => relPathOf(entry) !== relPath);
      render();
    } catch (error) {
      notify(t('artifacts.deleteFailed', {
        detail: (error && error.message) || t('common.unknownError'),
      }), 'error');
    }
  }

  function render() {
    clear(host);
    if (!currentItems.length) return;
    host.append(renderArtifacts(currentItems, { onOpen: open, onDelete: remove }));
  }

  function setItems(items) {
    const next = Array.isArray(items) ? items : [];
    const signature = next.map((item) => `${relPathOf(item)}:${(item && item.size) || 0}`).join('|');
    if (signature === lastSignature) return;
    lastSignature = signature;
    currentItems = next;
    render();
  }

  function update(state) {
    const source = state && (state.artifacts || (state.message && state.message.artifacts));
    setItems(source);
  }

  return { el: host, update, setItems };
}

export default createArtifactStrip;
