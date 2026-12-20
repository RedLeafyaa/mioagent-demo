/* ==========================================================================
   MioAgent v3.8 — "澄清提问" card rendered inside the chat stream.
   Shows the agent's question, optional choice buttons, an optional free-text
   input + send, and the answer once submitted. Answering goes through
   ctx.api.answerQuestion?.(taskId, questionId, answer); feedback via ctx.toast.
   Zero-build ES module. Everything uses el()/textContent — no innerHTML.
   ========================================================================== */

import { el, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';

function notify(ctx, message, kind = 'info') {
  try {
    if (ctx && typeof ctx.toast === 'function') ctx.toast(message, kind);
  } catch { /* ignore */ }
}

function optionLabel(option) {
  if (option && typeof option === 'object') {
    const value = option.label != null ? option.label : option.text;
    return String(value == null ? '' : value);
  }
  return String(option == null ? '' : option);
}

function optionDescription(option) {
  return option && typeof option === 'object' ? String(option.description || '') : '';
}

function stringifyAnswer(answer) {
  if (answer == null) return '';
  if (typeof answer === 'string') return answer;
  if (typeof answer === 'object') {
    if (typeof answer.label === 'string') return answer.label;
    if (typeof answer.text === 'string') return answer.text;
    if (typeof answer.value === 'string') return answer.value;
  }
  return String(answer);
}

/**
 * Pure renderer for a single clarification question.
 * `onAnswer(answer)` receives either an option's label or the typed text.
 * @param {object} question {id,question,options,allowFreeText,answer}
 * @param {{onAnswer?:Function}} handlers
 * @returns {HTMLElement}
 */
export function renderAskUserCard(question, { onAnswer } = {}) {
  const source = question && typeof question === 'object' ? question : {};
  const questionId = String(source.id == null ? '' : source.id);
  const text = String(source.question || t('ask.defaultQuestion'));
  const options = Array.isArray(source.options) ? source.options : [];
  const answered = source.answer != null && String(source.answer) !== '';
  const answeredText = answered ? String(source.answer) : '';
  const allowFreeText = options.length === 0 || source.allowFreeText !== false;

  const card = el('section', {
    class: 'ask-card',
    attrs: {
      'aria-label': t('ask.aria'),
      ...(questionId ? { 'data-question-id': questionId } : {}),
    },
  });

  const head = el(
    'div',
    { class: 'ask-card__head' },
    el('span', { class: 'ask-card__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('message', 15)),
    el('span', { class: 'ask-card__kicker', text: t('ask.kicker') }),
  );
  const prompt = el('p', { class: 'ask-card__question', text });
  card.append(head, prompt);

  let submitting = false;
  let settled = answered;

  function submit(answer) {
    if (submitting || settled) return;
    const value = String(answer == null ? '' : answer).trim();
    if (!value) return;
    submitting = true;
    if (typeof onAnswer === 'function') onAnswer(value);
  }

  if (answered) {
    const resolved = el(
      'div',
      { class: 'ask-card__resolved' },
      svgIcon('check-circle', 15),
      el('span', { class: 'ask-card__resolved-label', text: t('ask.yourAnswer') }),
      el('span', { class: 'ask-card__resolved-value', text: answeredText }),
    );
    card.append(resolved);
    card.classList.add('is-answered');
  } else {
    if (options.length) {
      const optionWrap = el('div', { class: 'ask-card__options', attrs: { role: 'group', 'aria-label': t('ask.optionsAria') } });
      for (const option of options) {
        const label = optionLabel(option);
        if (!label) continue;
        const desc = optionDescription(option);
        const button = el(
          'button',
          {
            class: 'ask-card__option',
            type: 'button',
            attrs: { 'data-answer': label },
            on: {
              click: () => {
                if (submitting || settled) return;
                settled = true;
                optionWrap.querySelectorAll('button').forEach((b) => { b.disabled = true; });
                for (const b of optionWrap.querySelectorAll('button')) b.classList.toggle('is-chosen', b === button);
                submit(label);
              },
            },
          },
          el('span', { class: 'ask-card__option-label', text: label }),
          desc ? el('span', { class: 'ask-card__option-desc', text: desc }) : null,
        );
        optionWrap.append(button);
      }
      card.append(optionWrap);
    }

    if (allowFreeText) {
      const input = el('input', {
        class: 'ask-card__input',
        type: 'text',
        attrs: {
          placeholder: options.length ? t('ask.placeholderWithOptions') : t('ask.placeholder'),
          'aria-label': t('ask.inputAria'),
          maxlength: '8000',
        },
      });
      const sendBtn = el(
        'button',
        { class: 'ask-card__send', type: 'button', attrs: { 'aria-label': t('ask.sendAria') } },
        svgIcon('send', 15),
      );
      const send = () => {
        const value = String(input.value || '').trim();
        if (!value || submitting || settled) return;
        settled = true;
        input.disabled = true;
        sendBtn.disabled = true;
        submit(value);
      };
      sendBtn.addEventListener('click', send);
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          send();
        }
      });
      const freeRow = el('div', { class: 'ask-card__free' }, input, sendBtn);
      card.append(freeRow);
    }

    card._askUi = {
      markAnswered(value) {
        settled = true;
        submitting = false;
        card.replaceChildren(
          head,
          prompt,
          el(
            'div',
            { class: 'ask-card__resolved' },
            svgIcon('check-circle', 15),
            el('span', { class: 'ask-card__resolved-label', text: t('ask.yourAnswer') }),
            el('span', { class: 'ask-card__resolved-value', text: stringifyAnswer(value) || t('ask.submitted') }),
          ),
        );
        card.classList.add('is-answered');
      },
      setError(message) {
        submitting = false;
        settled = false;
        const existing = card.querySelector('.ask-card__error');
        if (existing) existing.remove();
        card.append(el('p', { class: 'ask-card__error', text: String(message || t('ask.submitFailedRetry')) }));
        for (const b of card.querySelectorAll('.ask-card__option, .ask-card__send')) b.disabled = false;
        const field = card.querySelector('.ask-card__input');
        if (field) field.disabled = false;
      },
    };
  }

  return card;
}

/**
 * Create a stateful clarification card for the chat stream.
 * `update(state)` accepts { taskId, questions:[…] } / { question } / a bare
 * question object and re-renders only when it changes.
 * @param {{api?:object, toast?:Function}} ctx
 * @returns {{el:HTMLElement, update:Function, setQuestion:Function}}
 */
export function createAskUserCard(ctx) {
  const host = el('div', { class: 'ask-card-host' });
  let currentQuestion = null;
  let questionNode = null;
  let currentTaskId = '';
  let lastSignature = '';

  function liveUi() {
    return questionNode && questionNode._askUi ? questionNode._askUi : null;
  }

  async function answer(taskId, questionId, value) {
    const api = ctx && ctx.api;
    if (!api || typeof api.answerQuestion !== 'function') {
      notify(ctx, t('ask.apiNotReady'), 'error');
      const ui = liveUi();
      if (ui) ui.setError(t('ask.apiNotReady'));
      return;
    }
    try {
      const result = await api.answerQuestion(taskId, questionId, value);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('ask.submitFailed'));
      notify(ctx, t('ask.answeredToast'), 'success');
      const ui = liveUi();
      if (ui) ui.markAnswered(value);
    } catch (error) {
      const message = t('ask.answerFailed', {
        detail: (error && error.message) || t('common.unknownError'),
      });
      notify(ctx, message, 'error');
      const ui = liveUi();
      if (ui) ui.setError(message);
    }
  }

  function render() {
    host.replaceChildren();
    questionNode = null;
    if (!currentQuestion) return;
    const qid = String(currentQuestion.id || '');
    const node = renderAskUserCard(currentQuestion, {
      onAnswer: (value) => answer(currentTaskId, qid, value),
    });
    questionNode = node;
    host.append(node);
  }

  function setQuestion(question, taskId) {
    const source = question && typeof question === 'object' ? question : null;
    const id = source ? String(source.id || '') : '';
    const text = source ? String(source.question || '') : '';
    const answerValue = source && source.answer != null ? stringifyAnswer(source.answer) : '';
    const signature = [id, text, answerValue, taskId || ''].join('\u0000');
    if (signature === lastSignature && currentQuestion) return;
    lastSignature = signature;
    currentTaskId = taskId || (source && String(source.taskId || '')) || currentTaskId;
    currentQuestion = source;
    render();
  }

  function update(state) {
    if (!state || typeof state !== 'object') return;
    const taskId = String(state.taskId || '');
    if (Array.isArray(state.questions)) {
      const pending = state.questions.find((q) => q && q.answer == null) || state.questions[state.questions.length - 1];
      setQuestion(pending || null, taskId);
      return;
    }
    if (state.question) {
      setQuestion(state.question, taskId);
      return;
    }
    setQuestion(state, taskId);
  }

  return { el: host, update, setQuestion };
}

export default createAskUserCard;
