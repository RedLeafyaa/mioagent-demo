/* ==========================================================================
   MioAgent v3.5 — goals page (long-term goals: progress + status + due date)
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.
   ========================================================================== */

import { el, clear, svgIcon, formatRelative } from '../utils/dom.js';
import { t } from '../i18n.js';

const VIEW_ID = 'goals';
const LOAD_INTERVAL = 3000;
const STATUS_LABELS = {
  active: 'goals.status.active',
  paused: 'goals.status.paused',
  done: 'goals.status.done',
};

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

/** Accept either a bare array or {ok, items} / {ok, goals} envelopes. */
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

function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function percentOf(item) {
  // The gateway forces a done goal to 100% (goals/store.js); mirror that here
  // so a completed goal does not show a stale current/target ratio.
  if (item && item.status === 'done') return 100;
  const current = asNumber(item.current);
  const target = asNumber(item.target);
  if (current !== null && target !== null && target !== 0) {
    return Math.min(100, Math.max(0, Math.round((current / target) * 100)));
  }
  const progress = asNumber(item.progress);
  return progress === null ? 0 : Math.min(100, Math.max(0, Math.round(progress)));
}

function formatNumber(value) {
  const n = asNumber(value);
  return n === null ? '' : String(n);
}

function displayTime(value) {
  if (!value) return '';
  const raw = typeof value === 'number' || /^\d+$/.test(String(value)) ? Number(value) : String(value);
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return '';
  return formatRelative(date.getTime());
}

function dueText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '';
  const date = new Date(`${text}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) return text;
  const today = new Date();
  const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const due = Date.parse(`${text}T00:00:00Z`);
  const days = Math.round((due - todayUtc) / 86400000);
  if (days < 0) return t('goals.dueOverdue', { days: Math.abs(days), text });
  if (days === 0) return t('goals.dueToday', { text });
  return t('goals.dueIn', { text, days });
}

export function createGoalsPage(ctx) {
  // --- Create form ---------------------------------------------------------
  const titleInput = el('input', {
    type: 'text',
    maxlength: 80,
    placeholder: t('goals.titlePlaceholder'),
    attrs: { 'aria-label': t('goals.titleLabel'), autocomplete: 'off' },
  });
  const descInput = el('input', {
    type: 'text',
    maxlength: 500,
    placeholder: t('goals.descPlaceholder'),
    attrs: { 'aria-label': t('goals.description'), autocomplete: 'off' },
  });
  const metricInput = el('input', {
    type: 'text',
    maxlength: 40,
    placeholder: t('goals.metricPlaceholder'),
    attrs: { 'aria-label': t('goals.metric'), autocomplete: 'off' },
  });
  const currentInput = el('input', {
    type: 'number',
    step: 'any',
    placeholder: t('goals.currentPlaceholder'),
    attrs: { 'aria-label': t('goals.current') },
  });
  const targetInput = el('input', {
    type: 'number',
    step: 'any',
    placeholder: t('goals.targetPlaceholder'),
    attrs: { 'aria-label': t('goals.target') },
  });
  const dateInput = el('input', {
    type: 'date',
    attrs: { 'aria-label': t('goals.deadline') },
  });
  const submitBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'submit' },
    svgIcon('plus', 16),
    el('span', { text: t('goals.add') }),
  );
  const form = el(
    'form',
    { class: 'v35-form', attrs: { 'aria-label': t('goals.add') } },
    el('div', { class: 'sheet-field' }, el('label', { text: t('goals.titleLabel') }), titleInput),
    el('div', { class: 'sheet-field' }, el('label', { text: t('goals.description') }), descInput),
    el('div', { class: 'sheet-field' }, el('label', { text: t('goals.metric') }), metricInput),
    el('div', { class: 'v35-form__row' },
      el('div', { class: 'sheet-field' }, el('label', { text: t('goals.current') }), currentInput),
      el('div', { class: 'sheet-field' }, el('label', { text: t('goals.target') }), targetInput),
    ),
    el('div', { class: 'sheet-field' }, el('label', { text: t('goals.deadline') }), dateInput),
    el('div', { class: 'v35-form__actions' }, submitBtn),
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = String(titleInput.value || '').trim();
    if (!title) {
      notify(ctx, t('goals.titleRequired'), 'warn');
      try { titleInput.focus(); } catch { /* ignore */ }
      return;
    }
    const payload = {
      title,
      description: String(descInput.value || '').trim(),
      metric: String(metricInput.value || '').trim(),
      current: currentInput.value === '' ? null : Number(currentInput.value),
      target: targetInput.value === '' ? null : Number(targetInput.value),
      targetDate: String(dateInput.value || '').trim() || null,
    };
    submitBtn.disabled = true;
    try {
      const result = await call(ctx, 'addGoal', payload);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('goals.add'));
      titleInput.value = '';
      descInput.value = '';
      metricInput.value = '';
      currentInput.value = '';
      targetInput.value = '';
      dateInput.value = '';
      notify(ctx, t('goals.added', { title }), 'success');
      void load(true);
    } catch (error) {
      notify(ctx, t('goals.addFailed', { detail: errorText(error) }), 'error');
    } finally {
      if (submitBtn.isConnected) submitBtn.disabled = false;
    }
  });

  // --- List ----------------------------------------------------------------
  const statusNode = el('div', {
    class: 'v35-status',
    attrs: { 'aria-live': 'polite' },
  });
  const listHost = el('div', { class: 'v35-list' });

  const root = el(
    'section',
    { class: 'v35-page v35-page--goals', attrs: { role: 'region', 'aria-label': t('goals.title') } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('target', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: t('goals.title') }),
          el('p', {
            class: 'v35-page__subtitle',
            text: t('goals.subtitle'),
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('goals.add') }),
        form,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('goals.tracking') }),
        statusNode,
        listHost,
      ),
    ),
  );

  let lastLoadedAt = 0;
  let loading = false;
  let items = [];

  function goalCard(item) {
    const id = String(item.id || '');
    const title = String(item.title || t('goals.untitled'));
    const description = String(item.description || '');
    const metric = String(item.metric || '');
    const status = STATUS_LABELS[item.status] ? item.status : 'active';
    const percent = percentOf(item);
    const current = formatNumber(item.current);
    const target = formatNumber(item.target);
    const due = dueText(item.targetDate);
    const updated = displayTime(item.updatedAt || item.createdAt);

    const completeBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: {
        'aria-label': `${status === 'done' ? t('goals.markActive') : t('goals.markDone')}: ${title}`,
        title: status === 'done' ? t('goals.markActive') : t('goals.markDone'),
      },
      on: { click: () => { void patchGoal(id, { status: status === 'done' ? 'active' : 'done' }); } },
    }, svgIcon(status === 'done' ? 'circle' : 'check-circle', 16));

    const editBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: { 'aria-label': `${t('goals.edit')}: ${title}`, title: t('goals.edit') },
      on: { click: () => openEditor(item) },
    }, svgIcon('pencil', 16));

    const delBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: { 'aria-label': `${t('goals.delete')}: ${title}`, title: t('goals.delete') },
      on: { click: () => { void removeGoal(id, title); } },
    }, svgIcon('trash', 16));

    const statusBadge = el('span', {
      class: `goal-badge goal-badge--${status}`,
      text: t(STATUS_LABELS[status]),
      attrs: { 'aria-label': t('goals.statusAria', { status: t(STATUS_LABELS[status]) }) },
    });

    const progressTrack = el('div', { class: 'goal-progress__track' },
      el('div', { class: `goal-progress__fill goal-progress__fill--${status}`, style: { width: `${percent}%` } }),
    );
    const progressRow = el('div', { class: 'goal-progress' },
      el('div', { class: 'goal-progress__head' },
        el('span', { text: metric ? t('goals.metricLine', { metric }) : t('goals.progress') }),
        el('span', { text: `${percent}%` }),
      ),
      progressTrack,
    );

    const metaParts = [];
    if (current !== '' || target !== '') {
      metaParts.push(t('goals.currentTarget', { current: current || '—', target: target || '—' }));
    }
    if (due) metaParts.push(due);
    if (updated) metaParts.push(t('goals.updatedAt', { time: updated }));

    return el(
      'article',
      { class: 'v35-item card goal-card' },
      el('div', { class: 'v35-item__main' },
        el('div', { class: 'goal-card__head' },
          el('div', { class: 'v35-item__title', text: title }),
          statusBadge,
        ),
        description ? el('div', { class: 'v35-item__meta', text: description }) : null,
        progressRow,
        metaParts.length ? el('div', { class: 'v35-item__time', text: metaParts.join(' · ') }) : null,
      ),
      el('div', { class: 'v35-item__actions goal-card__actions' }, completeBtn, editBtn, delBtn),
    );
  }

  function render(list) {
    items = list.slice();
    clear(listHost);
    if (!items.length) {
      listHost.append(
        el('div', { class: 'empty-state v35-empty' },
          el('div', { class: 'empty-state__icon' }, svgIcon('target', 22)),
          el('div', { class: 'empty-state__title', text: t('goals.empty') }),
          el('p', {
            class: 'empty-state__text',
            text: t('goals.emptyText'),
          }),
        ),
      );
      return;
    }
    for (const item of items) {
      listHost.append(goalCard(item && typeof item === 'object' ? item : {}));
    }
  }

  async function patchGoal(id, patch) {
    try {
      const result = await call(ctx, 'updateGoal', id, patch);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('goals.updated'));
      notify(ctx, t('goals.updated'), 'success');
      void load(true);
    } catch (error) {
      notify(ctx, t('goals.updateFailed', { detail: errorText(error) }), 'error');
    }
  }

  async function removeGoal(id, title) {
    try {
      const result = await call(ctx, 'removeGoal', id);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('common.delete'));
      notify(ctx, t('goals.deleted', { title }), 'success');
      void load(true);
    } catch (error) {
      notify(ctx, t('goals.deleteFailed', { detail: errorText(error) }), 'error');
    }
  }

  function openEditor(item) {
    const editor = el('div', { class: 'goal-editor' });
    const titleField = el('input', {
      type: 'text',
      maxlength: 80,
      value: String(item.title || ''),
      attrs: { 'aria-label': t('goals.titleLabel') },
    });
    const descField = el('textarea', {
      maxlength: 500,
      attrs: { 'aria-label': t('goals.description'), rows: 3, spellcheck: 'false' },
    });
    descField.value = String(item.description || '');
    const statusField = el('select', { attrs: { 'aria-label': t('goals.status.active') } },
      el('option', { value: 'active', text: t('goals.status.active') }),
      el('option', { value: 'paused', text: t('goals.status.paused') }),
      el('option', { value: 'done', text: t('goals.status.done') }),
    );
    statusField.value = STATUS_LABELS[item.status] ? item.status : 'active';
    const percentField = el('input', {
      type: 'number',
      min: '0',
      max: '100',
      step: '1',
      value: String(percentOf(item)),
      attrs: { 'aria-label': t('goals.progressAria') },
    });
    const dateField = el('input', {
      type: 'date',
      value: /^\d{4}-\d{2}-\d{2}$/.test(String(item.targetDate || '')) ? item.targetDate : '',
      attrs: { 'aria-label': t('goals.deadline') },
    });
    const saveBtn = el('button', { class: 'btn btn--primary', type: 'button', text: t('common.save') });
    const cancelBtn = el('button', { class: 'btn btn--ghost', type: 'button', text: t('common.cancel') });

    const overlay = el('div', {
      class: 'goal-editor__overlay',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': `${t('goals.editTitle')}: ${item.title || ''}`,
      },
    }, editor);
    editor.append(
      el('div', { class: 'goal-editor__title', text: t('goals.editTitle') }),
      el('div', { class: 'sheet-field' }, el('label', { text: t('goals.titleLabel') }), titleField),
      el('div', { class: 'sheet-field' }, el('label', { text: t('goals.description') }), descField),
      el('div', { class: 'v35-form__row' },
        el('div', { class: 'sheet-field' }, el('label', { text: t('goals.status.active') }), statusField),
        el('div', { class: 'sheet-field' }, el('label', { text: t('goals.progress') }), percentField),
      ),
      el('div', { class: 'sheet-field' }, el('label', { text: t('goals.deadline') }), dateField),
      el('div', { class: 'v35-form__actions' }, saveBtn, cancelBtn),
    );

    function close() {
      try { overlay.remove(); } catch { /* ignore */ }
    }
    cancelBtn.addEventListener('click', close);
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) close();
    });
    saveBtn.addEventListener('click', () => {
      const title = String(titleField.value || '').trim();
      if (!title) {
        notify(ctx, t('goals.titleRequired'), 'warn');
        return;
      }
      // Progress is stored in two shapes by the gateway: current/target when a
      // numeric target exists, and progress otherwise. percentOf() renders the
      // current/target ratio first, so a progress-only patch was invisible.
      // Mirror the percentage into current when a target exists; the gateway
      // accepts both fields (goals/store.js update()).
      const rawPercent = Number(percentField.value);
      const percent = Number.isFinite(rawPercent)
        ? Math.min(100, Math.max(0, Math.round(rawPercent)))
        : 0;
      const patch = {
        title,
        description: String(descField.value || '').trim(),
        status: statusField.value,
        progress: percent,
        targetDate: String(dateField.value || '').trim() || null,
      };
      const target = asNumber(item.target);
      if (target !== null && target !== 0) {
        patch.current = Number(((target * percent) / 100).toFixed(4));
      }
      saveBtn.disabled = true;
      void patchGoal(String(item.id || ''), patch).then(close);
    });
    document.body.appendChild(overlay);
    try { titleField.focus(); } catch { /* ignore */ }
  }

  async function load(force) {
    if (loading) return;
    if (!force && Date.now() - lastLoadedAt < LOAD_INTERVAL) return;
    loading = true;
    lastLoadedAt = Date.now();
    statusNode.textContent = t('common.loading');
    try {
      const payload = await call(ctx, 'listGoals');
      render(asList(payload, 'goals'));
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(ctx, t('goals.loadFailed', { detail: errorText(error) }), 'error');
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
