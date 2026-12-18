/* ==========================================================================
   MioAgent v3.5 — skills page (list + create + delete)
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.
   ========================================================================== */

import { el, clear, svgIcon, formatRelative } from '../utils/dom.js';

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
    placeholder: '技能名称（最多 60 字）',
    attrs: { 'aria-label': '技能名称', autocomplete: 'off' },
  });
  const descInput = el('input', {
    type: 'text',
    maxlength: 300,
    placeholder: '简短描述（可选）',
    attrs: { 'aria-label': '技能描述', autocomplete: 'off' },
  });
  const instrInput = el('textarea', {
    maxlength: 8000,
    placeholder: '技能指令：请描述 MioAgent 使用了这个技能时该怎么做…',
    attrs: { 'aria-label': '技能指令', spellcheck: 'false' },
  });
  const submitBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'submit' },
    svgIcon('plus', 16),
    el('span', { text: '新增技能' }),
  );
  const form = el(
    'form',
    { class: 'v35-form', attrs: { 'aria-label': '新增技能' } },
    el('div', { class: 'sheet-field' }, el('label', { text: '名称' }), nameInput),
    el('div', { class: 'sheet-field' }, el('label', { text: '描述' }), descInput),
    el('div', { class: 'sheet-field' }, el('label', { text: '指令' }), instrInput),
    el('div', { class: 'v35-form__actions' }, submitBtn),
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = String(nameInput.value || '').trim();
    const description = String(descInput.value || '').trim();
    const instructions = String(instrInput.value || '');
    if (!name) {
      notify(ctx, '请输入技能名称。', 'warn');
      try { nameInput.focus(); } catch { /* ignore */ }
      return;
    }
    if (!instructions.trim()) {
      notify(ctx, '请输入技能指令。', 'warn');
      try { instrInput.focus(); } catch { /* ignore */ }
      return;
    }
    submitBtn.disabled = true;
    try {
      const result = await call(ctx, 'addSkill', { name, description, instructions });
      if (result && result.ok === false) {
        throw new Error(result.message || result.error || '新增失败');
      }
      nameInput.value = '';
      descInput.value = '';
      instrInput.value = '';
      notify(ctx, `已新增技能「${name}」。`, 'success');
      void load(true);
    } catch (error) {
      notify(ctx, `新增技能失败：${errorText(error)}`, 'error');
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
    { class: 'v35-page v35-page--skills', attrs: { role: 'region', 'aria-label': '技能' } },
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
          el('h2', { class: 'v35-page__title', text: '技能' }),
          el('p', {
            class: 'v35-page__subtitle',
            text: '新增自定义指令，让 MioAgent 在任务中依照你的方式执行。',
          }),
        ),
      ),
    ),
    el(
      'div',
      { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '新增技能' }),
        form,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '我的技能' }),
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
        throw new Error(result.message || result.error || '删除失败');
      }
      notify(ctx, `已删除技能「${name}」。`, 'success');
      void load(true);
    } catch (error) {
      notify(ctx, `删除技能失败：${errorText(error)}`, 'error');
    }
  }

  function skillRow(skill) {
    const id = String(skill.id || '');
    const name = String(skill.name || '未命名技能');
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
      text: '展开',
      attrs: { 'aria-expanded': 'false', 'aria-label': `展开 ${name} 的完整指令` },
      on: {
        click: () => {
          expanded = !expanded;
          codeNode.textContent = expanded ? instructions : preview(instructions, PREVIEW_LEN);
          toggle.textContent = expanded ? '收合' : '展开';
          toggle.setAttribute('aria-expanded', String(expanded));
        },
      },
    });

    const delBtn = el('button', {
      class: 'icon-btn',
      type: 'button',
      attrs: { 'aria-label': `删除技能：${name}`, title: '删除技能' },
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
          el('div', { class: 'empty-state__title', text: '还没有技能' }),
          el('p', {
            class: 'empty-state__text',
            text: '新增一个技能，让 MioAgent 在任务中使用你的专属指令。',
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
    statusNode.textContent = '载入中…';
    try {
      const payload = await call(ctx, 'listSkills');
      render(asList(payload, 'skills'));
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(ctx, `载入技能失败：${errorText(error)}`, 'error');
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
