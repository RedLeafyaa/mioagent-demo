/* ==========================================================================
   MioAgent v3.7 — identity page (name / soul / tone / language + import-export)
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.
   ========================================================================== */

import { el, svgIcon } from '../utils/dom.js';

const VIEW_ID = 'identity';
const MAX_NAME = 60;
const MAX_SOUL = 4000;

const TONE_OPTIONS = [
  { value: 'default', label: '默认' },
  { value: 'concise', label: '简洁' },
  { value: 'friendly', label: '友好' },
  { value: 'professional', label: '专业' },
];

const LANGUAGE_OPTIONS = [
  { value: 'auto', label: '自动（跟随界面）' },
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en', label: 'English' },
];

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

function charCount(value) {
  return [...String(value || '')].length;
}

/** Accept {identity}, {data:{identity}} or a bare identity record. */
function identityOf(payload) {
  if (!payload || typeof payload !== 'object') return {};
  if (payload.identity && typeof payload.identity === 'object') return payload.identity;
  if (
    payload.data && typeof payload.data === 'object'
    && payload.data.identity && typeof payload.data.identity === 'object'
  ) {
    return payload.data.identity;
  }
  if ('name' in payload || 'soul' in payload || 'tone' in payload || 'language' in payload) {
    return payload;
  }
  return {};
}

function optionsOf(list) {
  return list.map((item) => el('option', { value: item.value, text: item.label }));
}

function stamp() {
  const date = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function downloadJson(filename, text) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }, 1000);
}

async function copyText(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  const helper = document.createElement('textarea');
  helper.value = text;
  helper.setAttribute('readonly', '');
  helper.style.position = 'fixed';
  helper.style.top = '-1000px';
  document.body.appendChild(helper);
  try {
    helper.select();
    const ok = document.execCommand('copy');
    if (!ok) throw new Error('COPY_FAILED');
  } finally {
    helper.remove();
  }
}

export function createIdentityPage(ctx) {
  // --- Identity form -------------------------------------------------------
  const nameInput = el('input', {
    type: 'text',
    maxlength: MAX_NAME,
    placeholder: '例如：Mio',
    attrs: { 'aria-label': '名字', autocomplete: 'off' },
  });
  const nameCount = el('span', { class: 'v37e-counter', text: `0 / ${MAX_NAME}` });

  const soulInput = el('textarea', {
    class: 'v37e-soul',
    maxlength: MAX_SOUL,
    rows: 9,
    placeholder: '例如：\n- 回答先给结论，再给理由；\n- 不确定时直说，不编造；\n- 语气轻松，不用敬语。',
    attrs: { 'aria-label': '人格 / 准则', spellcheck: 'false' },
  });
  const soulCount = el('span', { class: 'v37e-counter', text: `0 / ${MAX_SOUL}` });

  const toneSelect = el('select', { attrs: { 'aria-label': '语气' } }, optionsOf(TONE_OPTIONS));
  const languageSelect = el('select', { attrs: { 'aria-label': '语言' } }, optionsOf(LANGUAGE_OPTIONS));

  const saveBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'submit' },
    svgIcon('check', 16),
    el('span', { text: '保存' }),
  );
  const resetBtn = el(
    'button',
    { class: 'btn btn--ghost', type: 'button' },
    svgIcon('refresh', 16),
    el('span', { text: '重置' }),
  );

  const identityStatus = el('div', {
    class: 'v35-status v37e-status',
    attrs: { 'aria-live': 'polite' },
  });

  const form = el(
    'form',
    { class: 'v35-form v37e-form', attrs: { 'aria-label': '身份设置' } },
    el('div', { class: 'sheet-field v37e-field' },
      el('div', { class: 'v37e-field__head' },
        el('label', { text: '名字' }),
        nameCount,
      ),
      nameInput,
      el('div', { class: 'v37e-hint', text: 'MioAgent 对自己的称呼，会写进每次对话的提示词；留空则使用默认名字。' }),
    ),
    el('div', { class: 'sheet-field v37e-field' },
      el('div', { class: 'v37e-field__head' },
        el('label', { text: '人格 / 准则' }),
        soulCount,
      ),
      soulInput,
      el('div', { class: 'v37e-hint', text: '描述人格、语气与做事准则；保存后会作为 [SOUL] 注入每次对话的提示词。' }),
    ),
    el('div', { class: 'v35-form__row' },
      el('div', { class: 'sheet-field' }, el('label', { text: '语气' }), toneSelect),
      el('div', { class: 'sheet-field' }, el('label', { text: '语言' }), languageSelect),
    ),
    el('div', { class: 'v35-form__actions v37e-actions' }, saveBtn, resetBtn),
    identityStatus,
  );

  // --- Import / export -----------------------------------------------------
  const exportStatus = el('div', {
    class: 'v35-status v37e-status',
    attrs: { 'aria-live': 'polite' },
  });
  const exportBtn = el(
    'button',
    { class: 'btn btn--secondary', type: 'button' },
    svgIcon('download', 16),
    el('span', { text: '下载 JSON' }),
  );
  const copyBtn = el(
    'button',
    { class: 'btn btn--ghost', type: 'button' },
    svgIcon('layers', 16),
    el('span', { text: '复制 JSON' }),
  );

  const importInput = el('textarea', {
    class: 'v37e-import',
    rows: 7,
    placeholder: '在这里粘贴导出的 JSON…',
    attrs: { 'aria-label': '导入 JSON', spellcheck: 'false' },
  });
  const importBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'button' },
    svgIcon('inbox', 16),
    el('span', { text: '导入' }),
  );
  const importStatus = el('div', {
    class: 'v35-status v37e-status',
    attrs: { 'aria-live': 'polite' },
  });

  const transferPanel = el(
    'section',
    { class: 'v35-panel v37e-transfer' },
    el('div', { class: 'v35-panel__title', text: '导入 / 导出' }),
    el('p', {
      class: 'v37e-hint',
      text: '导出会打包三块：身份（名字 / 人格 / 语气 / 语言）、记忆、技能。导入时只写入 JSON 里出现的块：记忆和技能按内容去重合并，不会清空现有数据；身份设置会被覆盖。',
    }),
    el('div', { class: 'v37e-export-row' }, exportBtn, copyBtn),
    exportStatus,
    el('div', { class: 'sheet-field v37e-field' },
      el('label', { text: '粘贴 JSON 导入' }),
      importInput,
    ),
    el('div', { class: 'v35-form__actions v37e-actions' }, importBtn),
    importStatus,
  );

  const root = el(
    'section',
    { class: 'v35-page v37e-page', attrs: { role: 'region', 'aria-label': '身份' } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('fingerprint', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: '身份' }),
          el('p', {
            class: 'v35-page__subtitle',
            text: '设定 MioAgent 对自己的称呼、人格与做事准则；这些内容会注入每次对话的提示词。',
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '身份' }),
        form,
      ),
      transferPanel,
    ),
  );

  // --- State ---------------------------------------------------------------
  let loaded = false;
  let loading = false;
  let wasActive = false;
  let dirty = false;

  function updateCounters() {
    nameCount.textContent = `${charCount(nameInput.value)} / ${MAX_NAME}`;
    soulCount.textContent = `${charCount(soulInput.value)} / ${MAX_SOUL}`;
  }

  function applyIdentity(record, force) {
    if (!record || typeof record !== 'object') return;
    if (dirty && !force) return;
    nameInput.value = typeof record.name === 'string' ? record.name : '';
    soulInput.value = typeof record.soul === 'string' ? record.soul : '';
    toneSelect.value = TONE_OPTIONS.some((item) => item.value === record.tone) ? record.tone : 'default';
    languageSelect.value = LANGUAGE_OPTIONS.some((item) => item.value === record.language)
      ? record.language
      : 'auto';
    dirty = false;
    updateCounters();
  }

  async function load(force) {
    if (loading) return;
    if (!force && loaded) return;
    loading = true;
    identityStatus.textContent = '载入中…';
    try {
      const result = await call(ctx, 'getIdentity');
      const record = identityOf(result);
      if (Object.keys(record).length) applyIdentity(record, true);
      loaded = true;
      identityStatus.textContent = '';
    } catch (error) {
      identityStatus.textContent = '';
      notify(ctx, `载入身份失败：${errorText(error)}`, 'error');
    } finally {
      loading = false;
    }
  }

  async function save() {
    const payload = {
      name: String(nameInput.value || '').trim(),
      soul: String(soulInput.value || ''),
      tone: String(toneSelect.value || 'default'),
      language: String(languageSelect.value || 'auto'),
    };
    if (charCount(payload.name) > MAX_NAME) {
      notify(ctx, `名字最多 ${MAX_NAME} 字。`, 'warn');
      try { nameInput.focus(); } catch { /* ignore */ }
      return;
    }
    if (charCount(payload.soul) > MAX_SOUL) {
      notify(ctx, `人格 / 准则最多 ${MAX_SOUL} 字。`, 'warn');
      try { soulInput.focus(); } catch { /* ignore */ }
      return;
    }
    saveBtn.disabled = true;
    identityStatus.textContent = '保存中…';
    try {
      const result = await call(ctx, 'saveIdentity', payload);
      if (result && result.ok === false) throw new Error(result.message || result.error || '保存失败');
      const saved = identityOf(result);
      if (Object.keys(saved).length) applyIdentity(saved, true);
      else applyIdentity(payload, true);
      dirty = false;
      loaded = true;
      identityStatus.textContent = '已保存。';
      notify(ctx, '身份已保存。', 'success');
    } catch (error) {
      identityStatus.textContent = '';
      notify(ctx, `保存身份失败：${errorText(error)}`, 'error');
    } finally {
      if (saveBtn.isConnected) saveBtn.disabled = false;
    }
  }

  async function reset() {
    if (typeof ctx.confirm === 'function') {
      let ok = false;
      try {
        ok = await ctx.confirm({
          title: '重置身份',
          message: '会清空名字和人格 / 准则，并恢复默认语气与语言。记忆和技能不受影响。',
          confirmLabel: '重置',
          danger: true,
        });
      } catch {
        ok = false;
      }
      if (!ok) return;
    }
    resetBtn.disabled = true;
    identityStatus.textContent = '重置中…';
    try {
      const result = await call(ctx, 'resetIdentity');
      if (result && result.ok === false) throw new Error(result.message || result.error || '重置失败');
      const record = identityOf(result);
      applyIdentity(
        Object.keys(record).length ? record : { name: '', soul: '', tone: 'default', language: 'auto' },
        true,
      );
      dirty = false;
      loaded = true;
      identityStatus.textContent = '已重置。';
      notify(ctx, '身份已重置。', 'success');
    } catch (error) {
      identityStatus.textContent = '';
      notify(ctx, `重置身份失败：${errorText(error)}`, 'error');
    } finally {
      if (resetBtn.isConnected) resetBtn.disabled = false;
    }
  }

  async function exportData() {
    exportBtn.disabled = true;
    copyBtn.disabled = true;
    exportStatus.textContent = '正在整理导出数据…';
    try {
      const data = await call(ctx, 'exportMirror');
      if (data && data.ok === false) throw new Error(data.message || data.error || '导出失败');
      exportStatus.textContent = '已生成导出数据。';
      return data;
    } catch (error) {
      exportStatus.textContent = '';
      notify(ctx, `导出失败：${errorText(error)}`, 'error');
      return null;
    } finally {
      if (exportBtn.isConnected) exportBtn.disabled = false;
      if (copyBtn.isConnected) copyBtn.disabled = false;
    }
  }

  async function importData() {
    const raw = String(importInput.value || '').trim();
    if (!raw) {
      notify(ctx, '请先粘贴要导入的 JSON。', 'warn');
      try { importInput.focus(); } catch { /* ignore */ }
      return;
    }
    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      notify(ctx, '这不是有效的 JSON，请检查粘贴内容。', 'warn');
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      notify(ctx, '导入内容必须是 JSON 对象。', 'warn');
      return;
    }
    if (typeof ctx.confirm === 'function') {
      let ok = false;
      try {
        ok = await ctx.confirm({
          title: '导入数据',
          message: '导入会合并记忆与技能（重复项会跳过），并覆盖当前身份设置。确定继续？',
          confirmLabel: '导入',
          danger: true,
        });
      } catch {
        ok = false;
      }
      if (!ok) return;
    }
    importBtn.disabled = true;
    importStatus.textContent = '正在导入…';
    try {
      const result = await call(ctx, 'importMirror', payload);
      if (result && result.ok === false) throw new Error(result.message || result.error || '导入失败');
      const imported = (result && result.imported) || {};
      const parts = [
        imported.identity ? '身份已更新' : '未导入身份',
        `记忆 ${Number(imported.memory) || 0} 条`,
        `技能 ${Number(imported.skills) || 0} 个`,
      ];
      const summary = parts.join('，');
      importStatus.textContent = `导入完成：${summary}。`;
      notify(ctx, `导入完成：${summary}。`, 'success');
      importInput.value = '';
      dirty = false;
      loaded = false;
      void load(true);
    } catch (error) {
      importStatus.textContent = '';
      notify(ctx, `导入失败：${errorText(error)}`, 'error');
    } finally {
      if (importBtn.isConnected) importBtn.disabled = false;
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void save();
  });
  resetBtn.addEventListener('click', () => { void reset(); });

  for (const input of [nameInput, soulInput]) {
    input.addEventListener('input', () => {
      dirty = true;
      updateCounters();
    });
  }
  for (const select of [toneSelect, languageSelect]) {
    select.addEventListener('change', () => { dirty = true; });
  }

  exportBtn.addEventListener('click', async () => {
    const data = await exportData();
    if (!data) return;
    try {
      downloadJson(`mioagent-export-${stamp()}.json`, JSON.stringify(data, null, 2));
      exportStatus.textContent = '已下载 JSON 文件。';
    } catch (error) {
      notify(ctx, `下载失败：${errorText(error)}`, 'error');
    }
  });

  copyBtn.addEventListener('click', async () => {
    const data = await exportData();
    if (!data) return;
    const text = JSON.stringify(data, null, 2);
    try {
      await copyText(text);
      exportStatus.textContent = `已复制 JSON（${text.length} 字符）。`;
      notify(ctx, '已复制导出 JSON。', 'success');
    } catch {
      notify(ctx, '复制失败，请改用「下载 JSON」。', 'warn');
    }
  });

  importBtn.addEventListener('click', () => { void importData(); });

  function isActive(state) {
    if (!state) return true;
    const view = state.view;
    return !view || view === VIEW_ID;
  }

  function update(state) {
    const active = isActive(state);
    if (active && !wasActive) {
      wasActive = true;
      void load(false);
    } else if (active && !loaded) {
      void load(false);
    }
    wasActive = active;
  }

  return { el: root, update };
}
