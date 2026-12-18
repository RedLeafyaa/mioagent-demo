/* ==========================================================================
   MioAgent v3.5 — goals page (long-term goals: progress + status + due date)
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.
   ========================================================================== */

import { el, clear, svgIcon, formatRelative } from '../utils/dom.js';

const VIEW_ID = 'goals';
const LOAD_INTERVAL = 3000;
const STATUS_LABELS = {
  active: '进行中',
  paused: '已暂停',
  done: '已完成',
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
  if (typeof fn !== 'function') throw new Error(`API 尚未就绪：${name}`);
  return fn.apply(api, args);
}

function errorText(error) {
  if (!error) return '未知错误';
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
  if (days < 0) return `已逾期 ${Math.abs(days)} 天 · ${text}`;
  if (days === 0) return `今天截止 · ${text}`;
  return `截止 ${text} · 还剩 ${days} 天`;
}

export function createGoalsPage(ctx) {
  // --- Create form ---------------------------------------------------------
  const titleInput = el('input', {
    type: 'text',
    maxlength: 80,
    placeholder: '目标标题（最多 80 字）',
    attrs: { 'aria-label': '目标标题', autocomplete: 'off' },
  });
  const descInput = el('input', {
    type: 'text',
    maxlength: 500,
    placeholder: '描述 / 当前进展（可选）',
    attrs: { 'aria-label': '目标描述', autocomplete: 'off' },
  });
  const metricInput = el('input', {
    type: 'text',
    maxlength: 40,
    placeholder: '指标名，如「已存金额 / 天数」',
    attrs: { 'aria-label': '指标名', autocomplete: 'off' },
  });
  const currentInput = el('input', {
    type: 'number',
    step: 'any',
    placeholder: '当前值',
    attrs: { 'aria-label': '当前值' },
  });
  const targetInput = el('input', {
    type: 'number',
    step: 'any',
    placeholder: '目标值',
    attrs: { 'aria-label': '目标值' },
  });
  const dateInput = el('input', {
    type: 'date',
    attrs: { 'aria-label': '截止日期' },
  });
  const submitBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'submit' },
    svgIcon('plus', 16),
    el('span', { text: '新增目标' }),
  );
  const form = el(
    'form',
    { class: 'v35-form', attrs: { 'aria-label': '新增目标' } },
    el('div', { class: 'sheet-field' }, el('label', { text: '标题' }), titleInput),
    el('div', { class: 'sheet-field' }, el('label', { text: '描述' }), descInput),
    el('div', { class: 'sheet-field' }, el('label', { text: '指标名' }), metricInput),
    el('div', { class: 'v35-form__row' },
      el('div', { class: 'sheet-field' }, el('label', { text: '当前值' }), currentInput),
      el('div', { class: 'sheet-field' }, el('label', { text: '目标值' }), targetInput),
    ),
    el('div', { class: 'sheet-field' }, el('label', { text: '截止日期' }), dateInput),
    el('div', { class: 'v35-form__actions' }, submitBtn),
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = String(titleInput.value || '').trim();
    if (!title) {
      notify(ctx, '请输入目标标题。', 'warn');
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
      if (result && result.ok === false) throw new Error(result.message || result.error || '新增失败');
      titleInput.value = '';
      descInput.value = '';
      metricInput.value = '';
      currentInput.value = '';
      targetInput.value = '';
      dateInput.value = '';
      notify(ctx, `已新增目标「${title}」。`, 'success');
      void load(true);
    } catch (error) {
      notify(ctx, `新增目标失败：${errorText(error)}`, 'error');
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
    { class: 'v35-page v35-page--goals', attrs: { role: 'region', 'aria-label': '目标' } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('target', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: '目标' }),
          el('p', {
            class: 'v35-page__subtitle',
            text: '记录你在追踪的长期目标：进展、状态和截止日期一目了然。',
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '新增目标' }),
        form,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '追踪中的目标' }),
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
    const title = String(item.title || '未命名目标');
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
        'aria-label': `${status === 'done' ? '标记为进行中' : '标记完成'}：${title}`,
        title: status === 'done' ? '标记为进行中' : '标记完成',
      },
      on: { click: () => { void patchGoal(id, { status: status === 'done' ? 'active' : 'done' }); } },
    }, svgIcon(status === 'done' ? 'circle' : 'check-circle', 16));

    const editBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: { 'aria-label': `编辑目标：${title}`, title: '编辑目标' },
      on: { click: () => openEditor(item) },
    }, svgIcon('pencil', 16));

    const delBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: { 'aria-label': `删除目标：${title}`, title: '删除目标' },
      on: { click: () => { void removeGoal(id, title); } },
    }, svgIcon('trash', 16));

    const statusBadge = el('span', {
      class: `goal-badge goal-badge--${status}`,
      text: STATUS_LABELS[status],
      attrs: { 'aria-label': `状态：${STATUS_LABELS[status]}` },
    });

    const progressTrack = el('div', { class: 'goal-progress__track' },
      el('div', { class: `goal-progress__fill goal-progress__fill--${status}`, style: { width: `${percent}%` } }),
    );
    const progressRow = el('div', { class: 'goal-progress' },
      el('div', { class: 'goal-progress__head' },
        el('span', { text: metric ? `指标：${metric}` : '进度' }),
        el('span', { text: `${percent}%` }),
      ),
      progressTrack,
    );

    const metaParts = [];
    if (current !== '' || target !== '') metaParts.push(`当前 ${current || '—'} / 目标 ${target || '—'}`);
    if (due) metaParts.push(due);
    if (updated) metaParts.push(`更新于 ${updated}`);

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
          el('div', { class: 'empty-state__title', text: '还没有目标' }),
          el('p', {
            class: 'empty-state__text',
            text: '新增一个长期目标，让 MioAgent 帮你持续追踪进展和截止日期。',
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
      if (result && result.ok === false) throw new Error(result.message || result.error || '更新失败');
      notify(ctx, '目标已更新。', 'success');
      void load(true);
    } catch (error) {
      notify(ctx, `更新目标失败：${errorText(error)}`, 'error');
    }
  }

  async function removeGoal(id, title) {
    try {
      const result = await call(ctx, 'removeGoal', id);
      if (result && result.ok === false) throw new Error(result.message || result.error || '删除失败');
      notify(ctx, `已删除目标「${title}」。`, 'success');
      void load(true);
    } catch (error) {
      notify(ctx, `删除目标失败：${errorText(error)}`, 'error');
    }
  }

  function openEditor(item) {
    const editor = el('div', { class: 'goal-editor' });
    const titleField = el('input', {
      type: 'text',
      maxlength: 80,
      value: String(item.title || ''),
      attrs: { 'aria-label': '目标标题' },
    });
    const descField = el('textarea', {
      maxlength: 500,
      attrs: { 'aria-label': '目标描述', rows: 3, spellcheck: 'false' },
    });
    descField.value = String(item.description || '');
    const statusField = el('select', { attrs: { 'aria-label': '状态' } },
      el('option', { value: 'active', text: '进行中' }),
      el('option', { value: 'paused', text: '已暂停' }),
      el('option', { value: 'done', text: '已完成' }),
    );
    statusField.value = STATUS_LABELS[item.status] ? item.status : 'active';
    const percentField = el('input', {
      type: 'number',
      min: '0',
      max: '100',
      step: '1',
      value: String(percentOf(item)),
      attrs: { 'aria-label': '进度百分比' },
    });
    const dateField = el('input', {
      type: 'date',
      value: /^\d{4}-\d{2}-\d{2}$/.test(String(item.targetDate || '')) ? item.targetDate : '',
      attrs: { 'aria-label': '截止日期' },
    });
    const saveBtn = el('button', { class: 'btn btn--primary', type: 'button', text: '保存' });
    const cancelBtn = el('button', { class: 'btn btn--ghost', type: 'button', text: '取消' });

    const overlay = el('div', {
      class: 'goal-editor__overlay',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': `编辑目标：${item.title || ''}` },
    }, editor);
    editor.append(
      el('div', { class: 'goal-editor__title', text: '编辑目标' }),
      el('div', { class: 'sheet-field' }, el('label', { text: '标题' }), titleField),
      el('div', { class: 'sheet-field' }, el('label', { text: '描述' }), descField),
      el('div', { class: 'v35-form__row' },
        el('div', { class: 'sheet-field' }, el('label', { text: '状态' }), statusField),
        el('div', { class: 'sheet-field' }, el('label', { text: '进度 %' }), percentField),
      ),
      el('div', { class: 'sheet-field' }, el('label', { text: '截止日期' }), dateField),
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
        notify(ctx, '请输入目标标题。', 'warn');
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
    statusNode.textContent = '载入中…';
    try {
      const payload = await call(ctx, 'listGoals');
      render(asList(payload, 'goals'));
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(ctx, `载入目标失败：${errorText(error)}`, 'error');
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
