/* ==========================================================================
   MioAgent v3.5 — skills page (list + create + delete)
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.
   ========================================================================== */

import { el, clear, svgIcon, formatRelative } from '../utils/dom.js';
import { t } from '../i18n.js';

const VIEW_ID = 'skills';
const LOAD_INTERVAL = 3000;
const PREVIEW_LEN = 220;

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
  if (typeof fn !== 'function') throw new Error(t('common.apiNotReady', { name }));
  return fn.apply(api, args);
}

function errorText(error) {
  if (!error) return t('common.unknownError');
  if (typeof error === 'string') return error.slice(0, 200);
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : null;
  const message = error.message || (payload && payload.message) || error.error || error.code;
  return String(message || error).slice(0, 200);
}

/** Accept either a bare array or {ok, skills} / {ok, items} envelopes. */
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

function displayTime(value) {
  if (!value) return '';
  const raw = typeof value === 'number' || /^\d+$/.test(String(value)) ? Number(value) : String(value);
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return '';
  return formatRelative(date.getTime());
}

function preview(text, limit) {
  const value = String(text || '');
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

export function createSkillsPage(ctx) {
  const nameInput = el('input', {
    type: 'text',
    maxlength: 60,
    placeholder: t('skills.namePlaceholder'),
    attrs: { 'aria-label': t('skills.name'), autocomplete: 'off' },
  });
  const descInput = el('input', {
    type: 'text',
    maxlength: 300,
    placeholder: t('skills.descPlaceholder'),
    attrs: { 'aria-label': t('skills.description'), autocomplete: 'off' },
  });
  const instrInput = el('textarea', {
    maxlength: 8000,
    placeholder: t('skills.instructionPlaceholder'),
    attrs: { 'aria-label': t('skills.instruction'), spellcheck: 'false' },
  });
  const submitBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'submit' },
    svgIcon('plus', 16),
    el('span', { text: t('skills.add') }),
  );
  const form = el(
    'form',
    { class: 'v35-form', attrs: { 'aria-label': t('skills.add') } },
    el('div', { class: 'sheet-field' }, el('label', { text: t('skills.name') }), nameInput),
    el('div', { class: 'sheet-field' }, el('label', { text: t('skills.description') }), descInput),
    el('div', { class: 'sheet-field' }, el('label', { text: t('skills.instruction') }), instrInput),
    el('div', { class: 'v35-form__actions' }, submitBtn),
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = String(nameInput.value || '').trim();
    const description = String(descInput.value || '').trim();
    const instructions = String(instrInput.value || '');
    if (!name) {
      notify(ctx, t('skills.nameRequired'), 'warn');
      try { nameInput.focus(); } catch { /* ignore */ }
      return;
    }
    if (!instructions.trim()) {
      notify(ctx, t('skills.instructionRequired'), 'warn');
      try { instrInput.focus(); } catch { /* ignore */ }
      return;
    }
    submitBtn.disabled = true;
    try {
      const result = await call(ctx, 'addSkill', { name, description, instructions });
      if (result && result.ok === false) {
        throw new Error(result.message || result.error || t('skills.add'));
      }
      nameInput.value = '';
      descInput.value = '';
      instrInput.value = '';
      notify(ctx, t('skills.added', { name }), 'success');
      void load(true);
    } catch (error) {
      notify(ctx, t('skills.addFailed', { detail: errorText(error) }), 'error');
    } finally {
      if (submitBtn.isConnected) submitBtn.disabled = false;
    }
  });

  const statusNode = el('div', {
    class: 'v35-status',
    attrs: { 'aria-live': 'polite' },
  });
  const listHost = el('div', { class: 'v35-list' });

  const root = el(
    'section',
    { class: 'v35-page v35-page--skills', attrs: { role: 'region', 'aria-label': t('skills.title') } },
    el(
      'header',
      { class: 'v35-page__head' },
      el(
        'div',
        { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('sparkles', 20)),
        el(
          'div',
          {},
          el('h2', { class: 'v35-page__title', text: t('skills.title') }),
          el('p', {
            class: 'v35-page__subtitle',
            text: t('skills.subtitle'),
          }),
        ),
      ),
    ),
    el(
      'div',
      { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('skills.add') }),
        form,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('skills.mine') }),
        statusNode,
        listHost,
      ),
    ),
  );

  let lastLoadedAt = 0;
  let loading = false;

  async function remove(id, name) {
    try {
      const result = await call(ctx, 'removeSkill', id);
      if (result && result.ok === false) {
        throw new Error(result.message || result.error || t('common.delete'));
      }
      notify(ctx, t('skills.deleted', { name }), 'success');
      void load(true);
    } catch (error) {
      notify(ctx, t('skills.deleteFailed', { detail: errorText(error) }), 'error');
    }
  }

  function skillRow(skill) {
    const id = String(skill.id || '');
    const name = String(skill.name || t('skills.untitled'));
    const description = String(skill.description || '');
    const instructions = String(skill.instructions || '');
    const meta = displayTime(skill.updatedAt || skill.createdAt);
    const hasMore = instructions.length > PREVIEW_LEN;

    const codeNode = el('pre', {
      class: 'v35-item__code',
      text: preview(instructions, PREVIEW_LEN),
    });
    let expanded = false;
    const toggle = el('button', {
      class: 'btn btn--ghost btn--sm',
      type: 'button',
      text: t('skills.expand'),
      attrs: {
        'aria-expanded': 'false',
        'aria-label': t('skills.expandAria', { name }),
      },
      on: {
        click: () => {
          expanded = !expanded;
          codeNode.textContent = expanded ? instructions : preview(instructions, PREVIEW_LEN);
          toggle.textContent = expanded ? t('skills.collapse') : t('skills.expand');
          toggle.setAttribute('aria-expanded', String(expanded));
        },
      },
    });

    const delBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: { 'aria-label': t('skills.deleteAria', { name }), title: t('skills.delete') },
      on: { click: () => { void remove(id, name); } },
    }, svgIcon('trash', 16));

    return el(
      'article',
      { class: 'v35-item card' },
      el(
        'div',
        { class: 'v35-item__main' },
        el('div', { class: 'v35-item__title', text: name }),
        description ? el('div', { class: 'v35-item__meta', text: description }) : null,
        meta ? el('div', { class: 'v35-item__time', text: meta }) : null,
        instructions ? el('div', { class: 'v35-item__body' }, codeNode, hasMore ? toggle : null) : null,
      ),
      el('div', { class: 'v35-item__actions' }, delBtn),
    );
  }

  function render(items) {
    clear(listHost);
    if (!items.length) {
      listHost.append(
        el('div', { class: 'empty-state v35-empty' },
          el('div', { class: 'empty-state__icon' }, svgIcon('sparkles', 22)),
          el('div', { class: 'empty-state__title', text: t('skills.empty') }),
          el('p', {
            class: 'empty-state__text',
            text: t('skills.emptyText'),
          }),
        ),
      );
      return;
    }
    for (const skill of items) listHost.append(skillRow(skill && typeof skill === 'object' ? skill : {}));
  }

  async function load(force) {
    if (loading) return;
    if (!force && Date.now() - lastLoadedAt < LOAD_INTERVAL) return;
    loading = true;
    lastLoadedAt = Date.now();
    statusNode.textContent = t('common.loading');
    try {
      const payload = await call(ctx, 'listSkills');
      render(asList(payload, 'skills'));
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(ctx, t('skills.loadFailed', { detail: errorText(error) }), 'error');
    } finally {
      loading = false;
    }
  }

  function isActive(state) {
    if (!state) return true;
    const view = state.view;
    return !view || view === VIEW_ID;
  }

  function update(state) {
    if (!isActive(state)) return;
    void load(false);
  }

  return { el: root, update };
}
