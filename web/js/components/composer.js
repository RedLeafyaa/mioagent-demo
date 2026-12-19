/* ==========================================================================
   MioAgent v3.5 — floating composer pill
   (+ / input / send or stop) with attachments, voice, model picker and @mentions
   ========================================================================== */

import { el, svgIcon } from '../utils/dom.js';
import { sanitizeText, sanitizeInline } from '../utils/sanitize.js';
import { isAgentRunningPhase } from '../state/timeline.js';
import { t } from '../i18n.js';

const MAX_LENGTH = 2000;

export function createComposer(ctx) {
  const input = el('textarea', {
    class: 'composer__input',
    rows: 1,
    maxlength: MAX_LENGTH,
    placeholder: t('composer.placeholder'),
    attrs: {
      'aria-label': t('composer.inputAria'),
      spellcheck: 'false',
      autocomplete: 'off',
    },
  });

  const plusBtn = el(
    'button',
    {
      class: 'composer__plus',
      type: 'button',
      attrs: { 'aria-label': t('composer.moreActions'), title: t('composer.more') },
      on: { click: () => ctx.actions.openComposerMenu() },
    },
    svgIcon('plus', 20),
  );

  const sendBtn = el(
    'button',
    {
      class: 'composer__send',
      type: 'button',
      disabled: true,
      attrs: { 'aria-label': t('composer.send'), title: t('composer.sendTitle') },
      on: { click: () => onSendClick() },
    },
    svgIcon('arrow-up', 19),
  );

  // v5.3 — Plan Mode draft entry (ROADMAP #4). One-shot toggle: the next
  // message asks the gateway for a plan draft only; after it is accepted the
  // composer returns to its default direct-run behavior.
  let planMode = false;

  function togglePlanMode() {
    planMode = !planMode;
    if (planMode && typeof ctx.toast === 'function') {
      ctx.toast(t('composer.planOn'), 'info');
    }
    refresh();
    input.focus();
  }

  const planBtn = el(
    'button',
    {
      class: 'composer__tool-btn composer__plan-btn',
      type: 'button',
      attrs: {
        'aria-label': t('composer.planAria'),
        title: t('composer.planTitle'),
        'aria-pressed': 'false',
      },
      on: { click: () => togglePlanMode() },
    },
    svgIcon('list', 18),
  );

  const modeLabel = el('span', { text: t('composer.interject') });
  const modeBtn = el(
    'button',
    {
      class: 'composer__mode',
      type: 'button',
      hidden: true,
      attrs: { 'aria-label': t('composer.modeAria'), title: t('composer.modeTitle') },
      on: { click: () => { if (ctx.actions.toggleSendMode) ctx.actions.toggleSendMode(); } },
    },
    modeLabel,
  );
  const note = el('div', { class: 'composer__note', hidden: true });

  // --- v3.5: attachments ----------------------------------------------------
  const attachmentHost = el('div', { class: 'composer__attachments', hidden: true });
  const fileInput = el('input', {
    type: 'file',
    class: 'composer__file-input',
    attrs: { multiple: 'multiple', 'aria-label': t('composer.attach') },
  });
  const attachBtn = el(
    'button',
    {
      class: 'composer__tool-btn composer__attach-btn',
      type: 'button',
      attrs: { 'aria-label': t('composer.upload'), title: t('composer.upload') },
      on: { click: () => fileInput.click() },
    },
    svgIcon('paperclip', 18),
  );
  const attachments = [];

  function renderAttachments() {
    attachmentHost.replaceChildren();
    attachmentHost.hidden = attachments.length === 0;
    for (const item of attachments) {
      const thumb = item.kind === 'image' && item.previewUrl
        ? el('img', {
            class: 'composer__attach-thumb',
            src: item.previewUrl,
            alt: item.name,
            attrs: { loading: 'lazy' },
          })
        : null;
      const chip = el(
        'span',
        { class: 'composer__attach-chip' },
        thumb,
        el('span', { class: 'composer__attach-name', text: item.displayName || item.name }),
        el('button', {
          class: 'composer__attach-remove',
          type: 'button',
          attrs: {
            'aria-label': t('composer.removeAttachment', { name: item.name }),
            title: t('composer.removeAttachmentTitle'),
          },
          on: {
            click: () => {
              const idx = attachments.findIndex((a) => a.path === item.path && a.name === item.name);
              if (idx >= 0) attachments.splice(idx, 1);
              renderAttachments();
            },
          },
        }, '×'),
      );
      attachmentHost.append(chip);
    }
  }

  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = '';
    if (!files.length) return;
    if (typeof ctx.actions.uploadAttachment !== 'function') {
      ctx.toast(t('composer.attachmentsNotReady'), 'warn');
      return;
    }
    void (async () => {
      for (const file of files) {
        const uploaded = await ctx.actions.uploadAttachment(file);
        if (uploaded && uploaded.name && uploaded.path) {
          const item = {
            name: uploaded.name,
            path: uploaded.path,
            kind: uploaded.kind || 'file',
            mime: uploaded.mime || '',
            displayName: uploaded.displayName || uploaded.name,
          };
          if (item.kind === 'image' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            try { item.previewUrl = URL.createObjectURL(file); } catch { /* preview is optional */ }
          }
          attachments.push(item);
          renderAttachments();
        }
      }
    })();
  });

  // --- v3.5: voice input ----------------------------------------------------
  let recognition = null;
  let recognizing = false;
  const voiceBtn = el(
    'button',
    {
      class: 'composer__tool-btn composer__voice-btn',
      type: 'button',
      attrs: { 'aria-label': t('composer.voice'), title: t('composer.voice') },
      on: { click: () => toggleVoice() },
    },
    svgIcon('mic', 18),
  );

  function toggleVoice() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      ctx.toast(t('composer.voiceUnsupported'), 'warn');
      return;
    }
    if (recognizing) {
      if (recognition) {
        try { recognition.stop(); } catch { /* ignore */ }
      }
      return;
    }
    try {
      recognition = new SpeechRecognition();
      recognition.lang = t('composer.voiceLang');
      recognition.interimResults = false;
      recognition.continuous = false;
      recognition.onresult = (event) => {
        const result = event.results && event.results[0] && event.results[0][0];
        const transcript = result ? String(result.transcript || '') : '';
        if (transcript) {
          const current = input.value;
          input.value = sanitizeText(current ? `${current} ${transcript}` : transcript, MAX_LENGTH);
          resize();
          refresh();
        }
      };
      recognition.onerror = (event) => {
        ctx.toast(t('composer.voiceFailed', { detail: event.error || t('common.unknownError') }), 'error');
      };
      recognition.onend = () => {
        recognizing = false;
        voiceBtn.classList.remove('is-recording');
        voiceBtn.setAttribute('aria-label', t('composer.voice'));
        voiceBtn.title = t('composer.voice');
      };
      recognition.start();
      recognizing = true;
      voiceBtn.classList.add('is-recording');
      voiceBtn.setAttribute('aria-label', t('composer.voiceStop'));
      voiceBtn.title = t('composer.voiceStop');
      ctx.toast(t('composer.listening'), 'info');
    } catch (error) {
      recognizing = false;
      voiceBtn.classList.remove('is-recording');
      ctx.toast(
        t('composer.voiceStartFailed', { detail: (error && error.message) || t('common.unknownError') }),
        'error',
      );
    }
  }

  // --- v3.5: model picker ---------------------------------------------------
  const modelSelect = el('select', {
    class: 'composer__model',
    attrs: { 'aria-label': t('composer.chooseModel'), title: t('composer.chooseModel') },
  });
  let modelsLoaded = false;

  async function loadModels() {
    try {
      let result = null;
      if (typeof ctx.actions.loadModels === 'function') {
        result = await ctx.actions.loadModels();
      } else if (ctx.api && typeof ctx.api.getModels === 'function') {
        const payload = await ctx.api.getModels();
        const list = payload && Array.isArray(payload.models) ? payload.models : [];
        result = {
          default: typeof (payload && payload.default) === 'string' ? payload.default : '',
          models: list
            .filter((item) => item && typeof item.id === 'string' && item.id)
            .map((item) => ({ id: item.id, label: item.label || item.id })),
        };
      }
      if (!result || !Array.isArray(result.models)) return;
      const current = modelSelect.value;
      modelSelect.replaceChildren();
      modelSelect.append(el('option', { value: '', text: t('composer.presetModel') }));
      for (const model of result.models) {
        modelSelect.append(el('option', { value: model.id, text: model.label }));
      }
      const desired = current || result.default || '';
      if (desired && result.models.some((m) => m.id === desired)) modelSelect.value = desired;
      modelsLoaded = true;
    } catch {
      /* loadModels() already toasted; leave the default option in place */
    }
  }
  modelSelect.addEventListener('pointerdown', () => {
    if (!modelsLoaded) void loadModels();
  });
  modelSelect.addEventListener('focus', () => {
    if (!modelsLoaded) void loadModels();
  });
  void loadModels();

  // --- v3.5: @mentions ------------------------------------------------------
  const mentionHost = el('div', {
    class: 'composer__mentions',
    hidden: true,
    attrs: { role: 'listbox', 'aria-label': t('composer.mentionAria') },
  });
  let mentionCandidates = [];
  let mentionToken = '';
  let mentionActive = -1;
  let mentionLoading = false;
  let mentionCache = null;

  async function ensureMentionCandidates() {
    if (mentionCache) return mentionCache;
    if (mentionLoading) return null;
    mentionLoading = true;
    const names = [];
    try {
      if (ctx.api && typeof ctx.api.getConnectors === 'function') {
        const payload = await ctx.api.getConnectors();
        const connectors = payload && Array.isArray(payload.connectors) ? payload.connectors : [];
        for (const item of connectors) {
          if (item && typeof item.name === 'string' && item.name) names.push(item.name);
        }
        const builtin = payload && Array.isArray(payload.builtin) ? payload.builtin : [];
        for (const item of builtin) {
          if (item && typeof item.name === 'string' && item.name) names.push(item.name);
        }
      }
    } catch { /* connectors endpoint may be unavailable */ }
    try {
      if (ctx.api && typeof ctx.api.listSkills === 'function') {
        const payload = await ctx.api.listSkills();
        const skills = payload && Array.isArray(payload.skills) ? payload.skills : [];
        for (const item of skills) {
          if (item && typeof item.name === 'string' && item.name) names.push(item.name);
        }
      }
    } catch { /* skills endpoint may be unavailable */ }
    mentionLoading = false;
    const unique = [];
    for (const name of names) {
      if (!unique.includes(name)) unique.push(name);
    }
    mentionCache = unique.slice(0, 30);
    return mentionCache;
  }

  function detectMention() {
    if (!slashHost.hidden) hideSlash();
    const cursor = input.selectionStart == null ? input.value.length : input.selectionStart;
    const before = input.value.slice(0, cursor);
    const match = /@([^\s@]{0,40})$/.exec(before);
    if (!match) {
      mentionHost.hidden = true;
      mentionToken = '';
      mentionActive = -1;
      return;
    }
    mentionToken = match[1];
    void showMentionCandidates();
  }

  async function showMentionCandidates() {
    const list = await ensureMentionCandidates();
    if (!list) return;
    const token = mentionToken.toLowerCase();
    const matched = token ? list.filter((name) => name.toLowerCase().includes(token)) : list.slice(0, 8);
    mentionCandidates = matched.slice(0, 8);
    mentionActive = mentionCandidates.length ? 0 : -1;
    mentionHost.replaceChildren();
    if (!mentionCandidates.length) {
      mentionHost.append(el('div', { class: 'composer__mention-empty', text: t('composer.mentionEmpty') }));
      mentionHost.hidden = false;
      return;
    }
    mentionCandidates.forEach((name, index) => {
      const row = el('button', {
        class: `composer__mention-item${index === mentionActive ? ' is-active' : ''}`,
        type: 'button',
        attrs: { role: 'option', 'aria-selected': index === mentionActive ? 'true' : 'false' },
        on: {
          mousedown: (event) => { event.preventDefault(); insertMention(name); },
        },
      }, el('span', { text: `@${name}` }));
      mentionHost.append(row);
    });
    mentionHost.hidden = false;
  }

  function insertMention(name) {
    const cursor = input.selectionStart == null ? input.value.length : input.selectionStart;
    const before = input.value.slice(0, cursor);
    const match = /@([^\s@]{0,40})$/.exec(before);
    const start = match ? cursor - match[0].length : cursor;
    const insert = `@${name} `;
    input.value = sanitizeText(input.value.slice(0, start) + insert + input.value.slice(cursor), MAX_LENGTH);
    const nextCursor = Math.min(start + insert.length, input.value.length);
    try { input.setSelectionRange(nextCursor, nextCursor); } catch { /* ignore */ }
    mentionHost.hidden = true;
    mentionToken = '';
    mentionActive = -1;
    resize();
    refresh();
    input.focus();
  }

  function moveMention(delta) {
    if (!mentionCandidates.length || mentionHost.hidden) return false;
    mentionActive = (mentionActive + delta + mentionCandidates.length) % mentionCandidates.length;
    for (const [index, node] of Array.from(mentionHost.children).entries()) {
      const active = index === mentionActive;
      node.classList.toggle('is-active', active);
      node.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    return true;
  }

  // --- v4.2-compact: slash command menu ------------------------------------
  const SLASH_COMMANDS = [
    { name: '/plan', descriptionKey: 'composer.slashPlan' },
    { name: '/compact', descriptionKey: 'composer.slashCompact' },
  ];
  const slashHost = el('div', {
    class: 'composer__slash',
    hidden: true,
    attrs: { role: 'listbox', 'aria-label': t('composer.slashAria') },
  });
  let slashActive = -1;

  function hideSlash() {
    slashHost.hidden = true;
    slashActive = -1;
  }

  function chooseSlash(command) {
    const cursor = input.selectionStart == null ? input.value.length : input.selectionStart;
    const before = input.value.slice(0, cursor);
    const match = /\/([a-z_-]*)$/i.exec(before);
    const start = match ? cursor - match[0].length : cursor;
    const insert = `${command} `;
    input.value = sanitizeText(input.value.slice(0, start) + insert + input.value.slice(cursor), MAX_LENGTH);
    const nextCursor = Math.min(start + insert.length, input.value.length);
    try { input.setSelectionRange(nextCursor, nextCursor); } catch { /* ignore */ }
    hideSlash();
    resize();
    refresh();
    input.focus();
  }

  function detectSlash() {
    const cursor = input.selectionStart == null ? input.value.length : input.selectionStart;
    const before = input.value.slice(0, cursor);
    const match = /\/([a-z_-]*)$/i.exec(before);
    if (!match || before.trim() !== `/${match[1]}`) {
      hideSlash();
      return;
    }
    const token = match[1].toLowerCase();
    const matched = SLASH_COMMANDS.filter((item) => item.name.slice(1).startsWith(token));
    slashActive = matched.length ? 0 : -1;
    slashHost.replaceChildren();
    if (!matched.length) {
      slashHost.append(el('div', { class: 'composer__slash-empty', text: t('composer.slashEmpty') }));
      slashHost.hidden = false;
      return;
    }
    matched.forEach((item, index) => {
      slashHost.append(el('button', {
        class: `composer__slash-item${index === slashActive ? ' is-active' : ''}`,
        type: 'button',
        attrs: { role: 'option', 'aria-selected': index === slashActive ? 'true' : 'false', 'data-command': item.name },
        on: { mousedown: (event) => { event.preventDefault(); chooseSlash(item.name); } },
      },
        el('span', { class: 'composer__slash-name', text: item.name }),
        el('span', { class: 'composer__slash-desc', text: t(item.descriptionKey) }),
      ));
    });
    slashHost.hidden = false;
  }

  function moveSlash(delta) {
    if (slashHost.hidden || slashActive < 0) return false;
    const items = Array.from(slashHost.querySelectorAll('.composer__slash-item'));
    if (!items.length) return false;
    slashActive = (slashActive + delta + items.length) % items.length;
    for (const [index, node] of items.entries()) {
      const active = index === slashActive;
      node.classList.toggle('is-active', active);
      node.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    return true;
  }

  const pill = el('div', { class: 'composer' }, attachBtn, voiceBtn, plusBtn, planBtn, modeBtn, input, modelSelect, sendBtn);
  const root = el('div', { class: 'composer-wrap' }, attachmentHost, slashHost, pill, mentionHost, note, fileInput);

  let lastState = null;
  let localSending = false;

  function resize() {
    input.style.height = 'auto';
    const height = Math.min(Math.max(input.scrollHeight, 24), 120);
    input.style.height = `${height}px`;
  }

  function isAgentRunning() {
    // v63 (P1-4): use the shared phase set. `running` (task started) and
    // `cancelling` (cancel requested) must keep showing the stop button and
    // the interject/queue mode switch, matching app.js sendPrompt.
    const phase = lastState && lastState.agentPhase;
    return isAgentRunningPhase(phase);
  }

  function setSendMode(hasText, busy) {
    if (busy) {
      sendBtn.replaceChildren(el('span', { class: 'spinner' }));
      sendBtn.disabled = true;
      sendBtn.setAttribute('aria-label', t('composer.sending'));
      sendBtn.title = t('composer.sending');
      return;
    }
    if (isAgentRunning()) {
      if (hasText) {
        sendBtn.replaceChildren(svgIcon('arrow-up', 17));
        sendBtn.disabled = false;
        const queueMode = lastState && lastState.ui && lastState.ui.sendMode === 'queue';
        const label = queueMode ? t('composer.queueSend') : t('composer.sendInterject');
        sendBtn.setAttribute('aria-label', label);
        sendBtn.title = t('composer.titleEnter', { label });
      } else {
        sendBtn.replaceChildren(el('span', { class: 'composer__stop-ring' }));
        sendBtn.disabled = false;
        sendBtn.setAttribute('aria-label', t('composer.stop'));
        sendBtn.title = t('composer.stop');
      }
      return;
    }
    sendBtn.replaceChildren(svgIcon('arrow-up', 19));
    sendBtn.disabled = Boolean(
      !hasText || !lastState || lastState.connection !== 'online' || lastState.ui.sending || localSending,
    );
    sendBtn.setAttribute('aria-label', t('composer.send'));
    sendBtn.title = t('composer.sendTitle');
  }

  function refresh() {
    const value = input.value;
    const busy = localSending || Boolean(lastState && (lastState.ui.sending || lastState.ui.compacting));
    const hasText = value.trim().length > 0;
    setSendMode(hasText, busy);
    plusBtn.disabled = busy;
    attachBtn.disabled = busy;
    voiceBtn.disabled = busy;
    planBtn.disabled = busy;
    const planPrefixActive = /^\/plan(?:\s|$)/i.test(value.trim());
    const planActive = planMode || planPrefixActive;
    planBtn.classList.toggle('is-active', planActive);
    planBtn.setAttribute('aria-pressed', planActive ? 'true' : 'false');
    const running = isAgentRunning();
    modeBtn.hidden = !running;
    const queueMode = Boolean(lastState && lastState.ui && lastState.ui.sendMode === 'queue');
    modeLabel.textContent = queueMode ? t('composer.queue') : t('composer.interject');
    modeBtn.dataset.mode = queueMode ? 'queue' : 'interject';
    modeBtn.setAttribute(
      'aria-label',
      queueMode ? t('composer.modeAriaQueue') : t('composer.modeAriaInterject'),
    );
  }

  function noteTextFor() {
    if (!lastState) return '';
    if (lastState.ui && lastState.ui.compacting) return t('composer.compacting');
    if (lastState.demo) return t('composer.demoNote');
    if (lastState.connection === 'offline') return t('composer.offline');
    if (lastState.connection === 'booting') return t('composer.booting');
    const health = lastState.health;
    if (health && (health.mode === 'local-fallback' || health.browserAvailable === false)) {
      return t('composer.browserUnavailable', { reason: health.reason || 'local-fallback' });
    }
    const queued = Array.isArray(lastState.promptQueue) ? lastState.promptQueue.length : 0;
    if (queued > 0) return t('composer.queued', { count: queued });
    return '';
  }

  function update(state) {
    lastState = state;
    const noteText = noteTextFor();
    note.hidden = !noteText;
    note.textContent = noteText;
    refresh();
  }

  async function submit() {
    if (localSending) return;
    const value = input.value;
    let text = sanitizeText(value, MAX_LENGTH).trim();
    if (!text) return;
    // v5.3 — `/plan <prompt>` prefix: strip the command and request a draft.
    const planPrefix = /^\/plan(?:\s+|$)/i.exec(text);
    if (planPrefix) {
      text = text.slice(planPrefix[0].length).trim();
      if (!text) {
        ctx.toast(t('composer.planNeedInput'), 'warn');
        return;
      }
    }
    const wantsPlan = planMode || Boolean(planPrefix);
    if (!lastState || lastState.connection !== 'online' || lastState.ui.sending) return;
    localSending = true;
    refresh();
    let accepted = false;
    try {
      const model = modelSelect.value || undefined;
      const sendAttachments = attachments.map((item) => ({ name: item.name, path: item.path }));
      accepted = await ctx.actions.sendPrompt(text, null, null, {
        model,
        attachments: sendAttachments,
        ...(wantsPlan ? { planMode: 'draft' } : {}),
      });
    } catch {
      accepted = false;
    } finally {
      localSending = false;
    }
    if (accepted) {
      input.value = '';
      // One-shot: after a plan draft is accepted, default behavior returns.
      planMode = false;
      for (const item of attachments) {
        if (item.previewUrl) { try { URL.revokeObjectURL(item.previewUrl); } catch { /* ignore */ } }
      }
      attachments.length = 0;
      renderAttachments();
      resize();
    }
    refresh();
  }

  function onSendClick() {
    if (isAgentRunning() && !input.value.trim()) {
      if (typeof ctx.actions.cancelTask === 'function') ctx.actions.cancelTask();
      return;
    }
    if (input.value.trim().length > 0) {
      submit();
    }
  }

  input.addEventListener('input', () => {
    resize();
    refresh();
    detectMention();
    detectSlash();
  });

  input.addEventListener('click', () => { detectMention(); detectSlash(); });

  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (!slashHost.hidden && slashActive >= 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        moveSlash(event.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const items = slashHost.querySelectorAll('.composer__slash-item');
        const item = items[slashActive >= 0 ? slashActive : 0];
        const command = item && item.getAttribute('data-command');
        if (command) chooseSlash(command);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        hideSlash();
        return;
      }
    }
    if (!mentionHost.hidden && mentionCandidates.length) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        moveMention(event.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        insertMention(mentionCandidates[mentionActive >= 0 ? mentionActive : 0]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        mentionHost.hidden = true;
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      submit();
    }
  });

  function setText(value) {
    input.value = sanitizeText(value, MAX_LENGTH);
    resize();
    refresh();
  }

  function clear() {
    input.value = '';
    attachments.length = 0;
    renderAttachments();
    resize();
    refresh();
  }

  function focus() {
    input.focus();
    try {
      input.setSelectionRange(input.value.length, input.value.length);
    } catch {
      /* ignore */
    }
  }

  function getText() {
    return input.value;
  }

  return {
    el: root,
    update,
    setText,
    clear,
    focus,
    getText,
    submit,
    getPlanMode: () => planMode,
  };
}
