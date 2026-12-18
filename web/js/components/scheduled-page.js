/* ==========================================================================
   MioAgent v3.5 — scheduled tasks page (list + create + toggle + remove)
   Zero-build ES module. All text via el()/textContent — no HTML strings.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';

const VIEW_ID = 'scheduled';
const LOAD_INTERVAL_MS = 3000;
const WEEKDAYS = [
  { value: 0, label: '周日' },
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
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
  if (s.type === 'daily') return `每天 ${time}`;
  if (s.type === 'weekly') {
    const day = WEEKDAYS.find((d) => d.value === Number(s.weekday));
    return `每${day ? day.label : '周?'} ${time}`;
  }
  if (s.type === 'once') return `${s.date || '日期未定'} ${time}`;
  return '未设置时间表';
}

function formatMetaTime(value) {
  const raw = typeof value === 'number' || /^\d+$/.test(String(value)) ? Number(value) : String(value);
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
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
    if (typeof fn !== 'function') throw new Error(`API 尚未就绪：${name}`);
    return fn.apply(api, args);
  }

  // --- Create form ---------------------------------------------------------
  const promptInput = el('textarea', {
    maxlength: 2000,
    placeholder: '想要 MioAgent 定时执行的提示词…',
    attrs: { 'aria-label': '排定提示词', rows: 3 },
  });

  const typeSelect = el(
    'select',
    { attrs: { 'aria-label': '重复类型' } },
    el('option', { value: 'daily', text: '每天' }),
    el('option', { value: 'weekly', text: '每周' }),
    el('option', { value: 'once', text: '一次' }),
  );
  typeSelect.value = 'daily';

  const timeInput = el('input', {
    type: 'time',
    value: defaultTime(),
    attrs: { 'aria-label': '执行时间' },
  });
  const dateInput = el('input', {
    type: 'date',
    value: defaultDate(),
    attrs: { 'aria-label': '执行日期' },
  });
  const weekdaySelect = el(
    'select',
    { attrs: { 'aria-label': '星期几' } },
    ...WEEKDAYS.map((d) => el('option', { value: String(d.value), text: d.label })),
  );
  weekdaySelect.value = '1';

  const dateField = el(
    'div',
    { class: 'sheet-field v35-cond' },
    el('label', { text: '日期' }),
    dateInput,
  );
  const weekdayField = el(
    'div',
    { class: 'sheet-field v35-cond' },
    el('label', { text: '星期' }),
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
    el('span', { text: '新增排定' }),
  );
  const form = el(
    'form',
    { class: 'v35-form', attrs: { 'aria-label': '新增排定任务' } },
    el('div', { class: 'sheet-field' }, el('label', { text: '提示词' }), promptInput),
    el('div', { class: 'v35-form__row' },
      el('div', { class: 'sheet-field' }, el('label', { text: '重复' }), typeSelect),
      el('div', { class: 'sheet-field' }, el('label', { text: '时间' }), timeInput),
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
      notify('请输入提示词。', 'warn');
      try { promptInput.focus(); } catch { /* ignore */ }
      return;
    }
    if (!/^\d{2}:\d{2}$/.test(time)) {
      notify('请选择有效的执行时间。', 'warn');
      return;
    }
    const type = typeSelect.value;
    let schedule;
    if (type === 'once') {
      const date = String(dateInput.value || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        notify('请选择有效的执行日期。', 'warn');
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
      if (result && result.ok === false) throw new Error(result.message || result.error || '新增失败');
      promptInput.value = '';
      notify('已新增排定任务。', 'success');
      void load(true);
    } catch (error) {
      notify(`新增排定失败：${errorText(error)}`, 'error');
    } finally {
      if (submitBtn.isConnected) submitBtn.disabled = false;
    }
  });

  // --- List ----------------------------------------------------------------
  const statusNode = el('div', { class: 'v35-status', attrs: { 'aria-live': 'polite' } });
  const listHost = el('div', { class: 'v35-list' });

  const root = el(
    'section',
    { class: 'v35-page v35-page--scheduled', attrs: { role: 'region', 'aria-label': '已排定' } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('clock', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: '已排定' }),
          el('p', {
            class: 'v35-page__subtitle',
            text: '让 MioAgent 在每天、每周或指定时间自动执行任务。',
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '新增排定任务' }),
        form,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '任务列表' }),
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
      if (result && result.ok === false) throw new Error(result.message || result.error || '删除失败');
      notify(`已删除排定：「${preview(prompt, 24)}」。`, 'success');
      void load(true);
    } catch (error) {
      notify(`删除排定失败：${errorText(error)}`, 'error');
    }
  }

  async function toggle(item) {
    const next = !Boolean(item.enabled);
    try {
      const result = await call('toggleScheduled', item.id, next);
      if (result && result.ok === false) throw new Error(result.message || result.error || '切换失败');
      item.enabled = next;
      notify(next ? '已启用排定任务。' : '已停用排定任务。', 'success');
      void load(true);
    } catch (error) {
      notify(`切换失败：${errorText(error)}`, 'error');
    }
  }

  function scheduledRow(item) {
    const prompt = String(item.prompt || '未命名任务');
    const enabled = Boolean(item.enabled);
    const metaParts = [describeSchedule(item.schedule)];
    if (item.nextRunAt) metaParts.push(`下次：${formatMetaTime(item.nextRunAt)}`);

    const toggleBtn = el('button', {
      class: `v35-switch${enabled ? ' is-on' : ''}`,
      type: 'button',
      attrs: {
        role: 'switch',
        'aria-checked': String(enabled),
        'aria-label': `${enabled ? '停用' : '启用'}：${preview(prompt, 30)}`,
        title: enabled ? '停用' : '启用',
      },
      on: { click: () => { void toggle(item); } },
    }, el('span', { class: 'v35-switch__knob' }));

    const delBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: { 'aria-label': `删除排定：${preview(prompt, 30)}`, title: '删除排定' },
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
          el('div', { class: 'empty-state__title', text: '还没有排定任务' }),
          el('p', {
            class: 'empty-state__text',
            text: '建立第一个排定任务，让 MioAgent 按时为你工作。',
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
    statusNode.textContent = '载入中…';
    try {
      const payload = await call('listScheduled');
      render(asList(payload, 'items'));
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(`载入排定失败：${errorText(error)}`, 'error');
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
