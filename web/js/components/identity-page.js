/* ==========================================================================
   MioAgent v3.7 — identity page (name / soul / tone / language + import-export)
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.
   ========================================================================== */

import { el, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';

const VIEW_ID = 'identity';
const MAX_NAME = 60;
const MAX_SOUL = 4000;

const TONE_OPTIONS = [
  { value: 'default', labelKey: 'identity.tone.default' },
  { value: 'concise', labelKey: 'identity.tone.concise' },
  { value: 'friendly', labelKey: 'identity.tone.friendly' },
  { value: 'professional', labelKey: 'identity.tone.professional' },
];

const LANGUAGE_OPTIONS = [
  { value: 'auto', labelKey: 'identity.lang.auto' },
  { value: 'zh-CN', labelKey: 'identity.lang.zh' },
  { value: 'en', labelKey: 'identity.lang.en' },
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
  return list.map((item) => el('option', { value: item.value, text: t(item.labelKey) }));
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
    placeholder: t('identity.namePlaceholder'),
    attrs: { 'aria-label': t('identity.name'), autocomplete: 'off' },
  });
  const nameCount = el('span', { class: 'v37e-counter', text: `0 / ${MAX_NAME}` });

  const soulInput = el('textarea', {
    class: 'v37e-soul',
    maxlength: MAX_SOUL,
    rows: 9,
    placeholder: '例如：\n- 回答先给结论，再给理由；\n- 不确定时直说，不编造；\n- 语气轻松，不用敬语。',
    attrs: { 'aria-label': t('identity.persona'), spellcheck: 'false' },
  });
  const soulCount = el('span', { class: 'v37e-counter', text: `0 / ${MAX_SOUL}` });

  const toneSelect = el('select', { attrs: { 'aria-label': t('identity.tone') } }, optionsOf(TONE_OPTIONS));
  const languageSelect = el('select', { attrs: { 'aria-label': t('identity.language') } }, optionsOf(LANGUAGE_OPTIONS));

  const saveBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'submit' },
    svgIcon('check', 16),
    el('span', { text: t('identity.save') }),
  );
  const resetBtn = el(
    'button',
    { class: 'btn btn--ghost', type: 'button' },
    svgIcon('refresh', 16),
    el('span', { text: t('identity.reset') }),
  );

  const identityStatus = el('div', {
    class: 'v35-status v37e-status',
    attrs: { 'aria-live': 'polite' },
  });

  const form = el(
    'form',
    { class: 'v35-form v37e-form', attrs: { 'aria-label': t('identity.formAria') } },
    el('div', { class: 'sheet-field v37e-field' },
      el('div', { class: 'v37e-field__head' },
        el('label', { text: t('identity.name') }),
        nameCount,
      ),
      nameInput,
      el('div', { class: 'v37e-hint', text: t('identity.nameHint') }),
    ),
    el('div', { class: 'sheet-field v37e-field' },
      el('div', { class: 'v37e-field__head' },
        el('label', { text: t('identity.persona') }),
        soulCount,
      ),
      soulInput,
      el('div', { class: 'v37e-hint', text: t('identity.personaHint') }),
    ),
    el('div', { class: 'v35-form__row' },
      el('div', { class: 'sheet-field' }, el('label', { text: t('identity.tone') }), toneSelect),
      el('div', { class: 'sheet-field' }, el('label', { text: t('identity.language') }), languageSelect),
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
    el('span', { text: t('identity.downloadJson') }),
  );
  const copyBtn = el(
    'button',
    { class: 'btn btn--ghost', type: 'button' },
    svgIcon('layers', 16),
    el('span', { text: t('identity.copyJson') }),
  );

  const importInput = el('textarea', {
    class: 'v37e-import',
    rows: 7,
    placeholder: t('identity.importPlaceholder'),
    attrs: { 'aria-label': t('identity.importAria'), spellcheck: 'false' },
  });
  const importBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'button' },
    svgIcon('inbox', 16),
    el('span', { text: t('identity.import') }),
  );
  const importStatus = el('div', {
    class: 'v35-status v37e-status',
    attrs: { 'aria-live': 'polite' },
  });

  const transferPanel = el(
    'section',
    { class: 'v35-panel v37e-transfer' },
    el('div', { class: 'v35-panel__title', text: t('identity.importExport') }),
    el('p', {
      class: 'v37e-hint',
      text: t('identity.exportNote'),
    }),
    el('div', { class: 'v37e-export-row' }, exportBtn, copyBtn),
    exportStatus,
    el('div', { class: 'sheet-field v37e-field' },
      el('label', { text: t('identity.importLabel') }),
      importInput,
    ),
    el('div', { class: 'v35-form__actions v37e-actions' }, importBtn),
    importStatus,
  );

  const root = el(
    'section',
    { class: 'v35-page v37e-page', attrs: { role: 'region', 'aria-label': t('identity.title') } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('fingerprint', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: t('identity.title') }),
          el('p', {
            class: 'v35-page__subtitle',
            text: t('identity.subtitle'),
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('identity.title') }),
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
    identityStatus.textContent = t('common.loading');
    try {
      const result = await call(ctx, 'getIdentity');
      const record = identityOf(result);
      if (Object.keys(record).length) applyIdentity(record, true);
      loaded = true;
      identityStatus.textContent = '';
    } catch (error) {
      identityStatus.textContent = '';
      notify(ctx, t('identity.loadFailed', { detail: errorText(error) }), 'error');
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
      notify(ctx, t('identity.nameMax', { max: MAX_NAME }), 'warn');
      try { nameInput.focus(); } catch { /* ignore */ }
      return;
    }
    if (charCount(payload.soul) > MAX_SOUL) {
      notify(ctx, t('identity.personaMax', { max: MAX_SOUL }), 'warn');
      try { soulInput.focus(); } catch { /* ignore */ }
      return;
    }
    saveBtn.disabled = true;
    identityStatus.textContent = t('identity.saving');
    try {
      const result = await call(ctx, 'saveIdentity', payload);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('identity.save'));
      const saved = identityOf(result);
      if (Object.keys(saved).length) applyIdentity(saved, true);
      else applyIdentity(payload, true);
      dirty = false;
      loaded = true;
      identityStatus.textContent = t('identity.saved');
      notify(ctx, t('identity.saved'), 'success');
    } catch (error) {
      identityStatus.textContent = '';
      notify(ctx, t('identity.saveFailed', { detail: errorText(error) }), 'error');
    } finally {
      if (saveBtn.isConnected) saveBtn.disabled = false;
    }
  }

  async function reset() {
    if (typeof ctx.confirm === 'function') {
      let ok = false;
      try {
        ok = await ctx.confirm({
          title: t('identity.resetTitle'),
          message: t('identity.resetMessage'),
          confirmLabel: t('identity.reset'),
          danger: true,
        });
      } catch {
        ok = false;
      }
      if (!ok) return;
    }
    resetBtn.disabled = true;
    identityStatus.textContent = t('identity.resetting');
    try {
      const result = await call(ctx, 'resetIdentity');
      if (result && result.ok === false) throw new Error(result.message || result.error || t('identity.reset'));
      const record = identityOf(result);
      applyIdentity(
        Object.keys(record).length ? record : { name: '', soul: '', tone: 'default', language: 'auto' },
        true,
      );
      dirty = false;
      loaded = true;
      identityStatus.textContent = t('identity.resetDone');
      notify(ctx, t('identity.resetDone'), 'success');
    } catch (error) {
      identityStatus.textContent = '';
      notify(ctx, t('identity.resetFailed', { detail: errorText(error) }), 'error');
    } finally {
      if (resetBtn.isConnected) resetBtn.disabled = false;
    }
  }

  async function exportData() {
    exportBtn.disabled = true;
    copyBtn.disabled = true;
    exportStatus.textContent = t('identity.exporting');
    try {
      const data = await call(ctx, 'exportMirror');
      if (data && data.ok === false) throw new Error(data.message || data.error || t('identity.exportFailed', { detail: '' }));
      exportStatus.textContent = t('identity.exported');
      return data;
    } catch (error) {
      exportStatus.textContent = '';
      notify(ctx, t('identity.exportFailed', { detail: errorText(error) }), 'error');
      return null;
    } finally {
      if (exportBtn.isConnected) exportBtn.disabled = false;
      if (copyBtn.isConnected) copyBtn.disabled = false;
    }
  }

  async function importData() {
    const raw = String(importInput.value || '').trim();
    if (!raw) {
      notify(ctx, t('identity.pasteJson'), 'warn');
      try { importInput.focus(); } catch { /* ignore */ }
      return;
    }
    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      notify(ctx, t('identity.invalidJson'), 'warn');
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      notify(ctx, t('identity.objectJson'), 'warn');
      return;
    }
    if (typeof ctx.confirm === 'function') {
      let ok = false;
      try {
        ok = await ctx.confirm({
          title: t('identity.importTitle'),
          message: t('identity.importMessage'),
          confirmLabel: t('identity.import'),
          danger: true,
        });
      } catch {
        ok = false;
      }
      if (!ok) return;
    }
    importBtn.disabled = true;
    importStatus.textContent = t('identity.importing');
    try {
      const result = await call(ctx, 'importMirror', payload);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('identity.import'));
      const imported = (result && result.imported) || {};
      const parts = [
        imported.identity ? t('identity.identityUpdated') : t('identity.identityNotImported'),
        t('identity.memoryCount', { count: Number(imported.memory) || 0 }),
        t('identity.skillCount', { count: Number(imported.skills) || 0 }),
      ];
      const summary = parts.join(t('identity.listSeparator'));
      importStatus.textContent = t('identity.imported', { summary });
      notify(ctx, t('identity.imported', { summary }), 'success');
      importInput.value = '';
      dirty = false;
      loaded = false;
      void load(true);
    } catch (error) {
      importStatus.textContent = '';
      notify(ctx, t('identity.importFailed', { detail: errorText(error) }), 'error');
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
      exportStatus.textContent = t('identity.downloaded');
    } catch (error) {
      notify(ctx, t('identity.downloadFailed', { detail: errorText(error) }), 'error');
    }
  });

  copyBtn.addEventListener('click', async () => {
    const data = await exportData();
    if (!data) return;
    const text = JSON.stringify(data, null, 2);
    try {
      await copyText(text);
      exportStatus.textContent = t('identity.copied', { count: text.length });
      notify(ctx, t('identity.copied', { count: text.length }), 'success');
    } catch {
      notify(ctx, t('identity.copyFailed'), 'warn');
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
