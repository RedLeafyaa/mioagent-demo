/* ==========================================================================
   MioAgent v3.5 — scheduled tasks page (list + create + toggle + remove)
   Zero-build ES module. All text via el()/textContent — no HTML strings.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t, getLocale } from '../i18n.js';

const VIEW_ID = 'scheduled';
const LOAD_INTERVAL_MS = 3000;
const WEEKDAYS = [
  { value: 0, labelKey: 'scheduled.sun' },
  { value: 1, labelKey: 'scheduled.mon' },
  { value: 2, labelKey: 'scheduled.tue' },
  { value: 3, labelKey: 'scheduled.wed' },
  { value: 4, labelKey: 'scheduled.thu' },
  { value: 5, labelKey: 'scheduled.fri' },
  { value: 6, labelKey: 'scheduled.sat' },
];

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Sensible default: the current local time, rounded up to the next minute. */
function defaultTime() {
  const now = new Date(Date.now() + 60 * 1000);
  return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
}

/** Today's local date in YYYY-MM-DD. */
function defaultDate() {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** Human-readable schedule description in Traditional Chinese. */
function describeSchedule(schedule) {
  const s = schedule && typeof schedule === 'object' ? schedule : {};
  const time = String(s.time || '');
  if (s.type === 'daily') return t('scheduled.dailyAt', { time });
  if (s.type === 'weekly') {
    const day = WEEKDAYS.find((d) => d.value === Number(s.weekday));
    return t('scheduled.weeklyAt', { day: day ? t(day.labelKey) : '?', time });
  }
  if (s.type === 'once') {
    return t('scheduled.onceAt', { date: s.date || t('scheduled.noDate'), time });
  }
  return t('scheduled.noSchedule');
}

function formatMetaTime(value) {
  const raw = typeof value === 'number' || /^\d+$/.test(String(value)) ? Number(value) : String(value);
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return String(value);
  return date.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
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

export function createScheduledPage(ctx) {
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

  // --- Create form ---------------------------------------------------------
  const promptInput = el('textarea', {
    maxlength: 2000,
    placeholder: t('scheduled.promptPlaceholder'),
    attrs: { 'aria-label': t('scheduled.prompt'), rows: 3 },
  });

  const typeSelect = el(
    'select',
    { attrs: { 'aria-label': t('scheduled.repeat') } },
    el('option', { value: 'daily', text: t('scheduled.daily') }),
    el('option', { value: 'weekly', text: t('scheduled.weekly') }),
    el('option', { value: 'once', text: t('scheduled.once') }),
  );
  typeSelect.value = 'daily';

  const timeInput = el('input', {
    type: 'time',
    value: defaultTime(),
    attrs: { 'aria-label': t('scheduled.time') },
  });
  const dateInput = el('input', {
    type: 'date',
    value: defaultDate(),
    attrs: { 'aria-label': t('scheduled.date') },
  });
  const weekdaySelect = el(
    'select',
    { attrs: { 'aria-label': t('scheduled.weekday') } },
    ...WEEKDAYS.map((d) => el('option', { value: String(d.value), text: t(d.labelKey) })),
  );
  weekdaySelect.value = '1';

  const dateField = el(
    'div',
    { class: 'sheet-field v35-cond' },
    el('label', { text: t('scheduled.date') }),
    dateInput,
  );
  const weekdayField = el(
    'div',
    { class: 'sheet-field v35-cond' },
    el('label', { text: t('scheduled.weekday') }),
    weekdaySelect,
  );

  function syncConditionalFields() {
    const type = typeSelect.value;
    dateField.hidden = type !== 'once';
    weekdayField.hidden = type !== 'weekly';
  }
  typeSelect.addEventListener('change', syncConditionalFields);
  syncConditionalFields();

  const submitBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'submit' },
    svgIcon('plus', 16),
    el('span', { text: t('scheduled.add') }),
  );
  const form = el(
    'form',
    { class: 'v35-form', attrs: { 'aria-label': t('scheduled.addTitle') } },
    el('div', { class: 'sheet-field' }, el('label', { text: t('scheduled.prompt') }), promptInput),
    el('div', { class: 'v35-form__row' },
      el('div', { class: 'sheet-field' }, el('label', { text: t('scheduled.repeat') }), typeSelect),
      el('div', { class: 'sheet-field' }, el('label', { text: t('scheduled.time') }), timeInput),
    ),
    weekdayField,
    dateField,
    el('div', { class: 'v35-form__actions' }, submitBtn),
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const prompt = String(promptInput.value || '').trim();
    const time = String(timeInput.value || '').trim();
    if (!prompt) {
      notify(t('scheduled.promptRequired'), 'warn');
      try { promptInput.focus(); } catch { /* ignore */ }
      return;
    }
    if (!/^\d{2}:\d{2}$/.test(time)) {
      notify(t('scheduled.timeRequired'), 'warn');
      return;
    }
    const type = typeSelect.value;
    let schedule;
    if (type === 'once') {
      const date = String(dateInput.value || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        notify(t('scheduled.dateRequired'), 'warn');
        return;
      }
      schedule = { type: 'once', date, time };
    } else if (type === 'weekly') {
      schedule = { type: 'weekly', weekday: Number(weekdaySelect.value) || 0, time };
    } else {
      schedule = { type: 'daily', time };
    }

    submitBtn.disabled = true;
    try {
      const result = await call('addScheduled', { prompt, schedule });
      if (result && result.ok === false) throw new Error(result.message || result.error || t('scheduled.add'));
      promptInput.value = '';
      notify(t('scheduled.added'), 'success');
      void load(true);
    } catch (error) {
      notify(t('scheduled.addFailed', { detail: errorText(error) }), 'error');
    } finally {
      if (submitBtn.isConnected) submitBtn.disabled = false;
    }
  });

  // --- List ----------------------------------------------------------------
  const statusNode = el('div', { class: 'v35-status', attrs: { 'aria-live': 'polite' } });
  const listHost = el('div', { class: 'v35-list' });

  const root = el(
    'section',
    { class: 'v35-page v35-page--scheduled', attrs: { role: 'region', 'aria-label': t('scheduled.title') } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('clock', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: t('scheduled.title') }),
          el('p', {
            class: 'v35-page__subtitle',
            text: t('scheduled.subtitle'),
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('scheduled.addTitle') }),
        form,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('scheduled.list') }),
        statusNode,
        listHost,
      ),
    ),
  );

  let lastLoadedAt = 0;
  let loading = false;

  async function remove(id, prompt) {
    try {
      const result = await call('removeScheduled', id);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('common.delete'));
      notify(t('scheduled.deleted', { prompt: preview(prompt, 24) }), 'success');
      void load(true);
    } catch (error) {
      notify(t('scheduled.deleteFailed', { detail: errorText(error) }), 'error');
    }
  }

  async function toggle(item) {
    const next = !Boolean(item.enabled);
    try {
      const result = await call('toggleScheduled', item.id, next);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('scheduled.toggleFailed', { detail: '' }));
      item.enabled = next;
      notify(next ? t('scheduled.enabled') : t('scheduled.disabled'), 'success');
      void load(true);
    } catch (error) {
      notify(t('scheduled.toggleFailed', { detail: errorText(error) }), 'error');
    }
  }

  function scheduledRow(item) {
    const prompt = String(item.prompt || t('scheduled.untitled'));
    const enabled = Boolean(item.enabled);
    const metaParts = [describeSchedule(item.schedule)];
    if (item.nextRunAt) metaParts.push(t('scheduled.next', { time: formatMetaTime(item.nextRunAt) }));

    const toggleBtn = el('button', {
      class: `v35-switch${enabled ? ' is-on' : ''}`,
      type: 'button',
      attrs: {
        role: 'switch',
        'aria-checked': String(enabled),
        'aria-label': `${enabled ? t('scheduled.disable') : t('scheduled.enable')}: ${preview(prompt, 30)}`,
        title: enabled ? t('scheduled.disable') : t('scheduled.enable'),
      },
      on: { click: () => { void toggle(item); } },
    }, el('span', { class: 'v35-switch__knob' }));

    const delBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: {
        'aria-label': t('scheduled.deleteAria', { prompt: preview(prompt, 30) }),
        title: t('scheduled.delete'),
      },
      on: { click: () => { void remove(item.id, prompt); } },
    }, svgIcon('trash', 16));

    return el(
      'article',
      { class: `v35-item card${enabled ? '' : ' is-disabled'}` },
      el('div', { class: 'v35-item__main' },
        el('div', { class: 'v35-item__title', text: prompt }),
        el('div', { class: 'v35-item__meta', text: metaParts.join(' · ') }),
      ),
      el('div', { class: 'v35-item__actions' }, toggleBtn, delBtn),
    );
  }

  function render(items) {
    clear(listHost);
    if (!items.length) {
      listHost.append(
        el('div', { class: 'empty-state v35-empty' },
          el('div', { class: 'empty-state__icon' }, svgIcon('clock', 22)),
          el('div', { class: 'empty-state__title', text: t('scheduled.empty') }),
          el('p', {
            class: 'empty-state__text',
            text: t('scheduled.emptyText'),
          }),
        ),
      );
      return;
    }
    for (const item of items) {
      listHost.append(scheduledRow(item && typeof item === 'object' ? item : {}));
    }
  }

  async function load(force) {
    if (loading) return;
    if (!force && Date.now() - lastLoadedAt < LOAD_INTERVAL_MS) return;
    loading = true;
    lastLoadedAt = Date.now();
    statusNode.textContent = t('common.loading');
    try {
      const payload = await call('listScheduled');
      render(asList(payload, 'items'));
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(t('scheduled.loadFailed', { detail: errorText(error) }), 'error');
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
