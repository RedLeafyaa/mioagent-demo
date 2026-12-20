/* ==========================================================================
   MioAgent v5.5 — independent rubric-grader verdict card (独立验收)
   The grader runs in a separate session and NEVER edits the original answer;
   this card only reports its result under the agent message. Data comes from
   ctx.api.getGrade?.(taskId) or state.grades[taskId]; when there is no grade
   the host stays empty and hidden. Every string goes through el()/textContent
   — no HTML strings.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { sanitizeText, sanitizeInline } from '../utils/sanitize.js';
import { t } from '../i18n.js';

const MAX_CRITERIA = 20;
const MAX_GOTCHAS = 10;
const MAX_ID = 80;
const MAX_REASON = 500;
const MAX_TEXT = 400;
const MAX_ORIGIN = 160;
const MAX_TASK_ID = 200;

const VERDICT = {
  pass: { key: 'pass', get label() { return t('grader.verdict.pass'); }, icon: 'check-circle' },
  fail: { key: 'fail', get label() { return t('grader.verdict.fail'); }, icon: 'alert-triangle' },
  ungraded: { key: 'ungraded', get label() { return t('grader.verdict.ungraded'); }, icon: 'minus' },
};

const CRITERION_STATE = {
  pass: { get label() { return t('grader.criterion.pass'); }, mark: '✓' },
  fail: { get label() { return t('grader.criterion.fail'); }, mark: '✕' },
  unknown: { get label() { return t('grader.criterion.unknown'); }, mark: '·' },
};

/* ---------- pure helpers ---------- */

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function cleanText(value, max) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return sanitizeText(String(value), max).trim();
}

function clampInline(value, max) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const text = sanitizeInline(String(value), max * 2);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function cleanId(value, max = MAX_TASK_ID) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id || id.length > max) return '';
  return id;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

function resolveSuccess(value) {
  if (value === true) return true;
  if (value === false) return false;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : null;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (['true', 'pass', 'passed', 'yes', 'success', 'ok', 'accepted'].includes(t)) return true;
    if (['false', 'fail', 'failed', 'no', 'error', 'rejected'].includes(t)) return false;
  }
  return null;
}

function verdictKeyFromLabel(value) {
  if (typeof value !== 'string') return '';
  const t = value.trim().toLowerCase();
  if (['pass', 'passed', 'accepted', 'success', 'ok'].includes(t)) return 'pass';
  if (['fail', 'failed', 'rejected', 'error'].includes(t)) return 'fail';
  return '';
}

function resolveVerdict(source, vObj) {
  const explicit = firstDefined(source.success, vObj.success, vObj.passed, vObj.pass, vObj.overall);
  const success = resolveSuccess(explicit);
  // An explicit null means ungraded and must NEVER be rendered as a pass.
  if (success === true) return VERDICT.pass;
  if (success === false) return VERDICT.fail;
  if (explicit !== undefined) return VERDICT.ungraded;
  // No success flag at all: fall back to the verdict label when it is usable.
  const label = verdictKeyFromLabel(
    typeof source.verdict === 'string' ? source.verdict : vObj.verdict,
  );
  if (label === 'pass') return VERDICT.pass;
  if (label === 'fail') return VERDICT.fail;
  return VERDICT.ungraded;
}

function resolveScore(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const n = Number(value);
    if (!Number.isFinite(n)) continue;
    const v = n > 0 && n < 1 ? n * 100 : n;
    return Math.min(100, Math.max(0, Math.round(v * 10) / 10));
  }
  return null;
}

function resolveCriterionPass(value) {
  if (value === true) return true;
  if (value === false) return false;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : null;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (['true', 'pass', 'passed', 'yes', 'ok'].includes(t)) return true;
    if (['false', 'fail', 'failed', 'no'].includes(t)) return false;
  }
  return null;
}

function normalizeCriteria(raw) {
  const out = [];
  for (let i = 0; i < (Array.isArray(raw) ? raw : []).length; i += 1) {
    if (out.length >= MAX_CRITERIA) break;
    const entry = raw[i];
    const item = asObject(entry);
    if (!item) {
      if (typeof entry === 'string') {
        const text = cleanText(entry, MAX_REASON);
        if (text) out.push({ id: t('grader.criterion.id', { index: i + 1 }), pass: null, reason: text, evidence: '' });
      }
      continue;
    }
    const pass = resolveCriterionPass(firstDefined(item.pass, item.passed, item.ok));
    const fallbackId = t('grader.criterion.id', { index: i + 1 });
    const id = clampInline(firstDefined(item.id, item.criterionId, fallbackId), MAX_ID) || fallbackId;
    const reason = cleanText(firstDefined(item.reason, item.explanation, item.detail, ''), MAX_REASON);
    const evidence = cleanText(firstDefined(item.evidence, item.evidenceText, ''), MAX_TEXT);
    out.push({ id, pass, reason, evidence });
  }
  return out;
}

function normalizeGotchas(raw, vObj) {
  const list = Array.isArray(raw) ? raw : Array.isArray(vObj.gotchas) ? vObj.gotchas : [];
  const out = [];
  for (const entry of list) {
    if (out.length >= MAX_GOTCHAS) break;
    if (typeof entry === 'string') {
      const text = cleanText(entry, MAX_TEXT);
      if (text) out.push({ origin: '', text });
      continue;
    }
    const item = asObject(entry);
    if (!item) continue;
    const origin = clampInline(firstDefined(item.origin, item.site, item.domain, item.url, ''), MAX_ORIGIN);
    const text = cleanText(firstDefined(item.text, item.tip, item.message, item.note, ''), MAX_TEXT);
    if (text) out.push({ origin, text });
  }
  return out;
}

/**
 * Normalise any supported grade shape into a display model.
 * Accepts the stored record (verdict string), a grade event body, or a raw
 * gradeTask() object (verdict object). Returns null when there is nothing.
 */
export function normalizeGrade(raw) {
  const source = asObject(raw);
  if (!source) return null;
  const nested = asObject(source.grade);
  const vObj = asObject(source.verdict) || (nested ? asObject(nested.verdict) : null) || {};
  const base = nested ? { ...nested, ...source } : source;
  const verdict = resolveVerdict(base, vObj);
  // (base already merges a nested grade wrapper over its own fields)
  const criteriaRaw = Array.isArray(source.criteria)
    ? source.criteria
    : Array.isArray(vObj.criteria)
      ? vObj.criteria
      : Array.isArray(base.criteria)
        ? base.criteria
        : [];
  const criteria = normalizeCriteria(criteriaRaw);
  const total = criteria.length;
  const passed = criteria.filter((item) => item.pass === true).length;
  const failureReason = cleanText(
    firstDefined(base.failureReason, vObj.failureReason, vObj.failure_reason, vObj.reason, ''),
    1000,
  );
  const gotchas = normalizeGotchas(
    firstDefined(source.gotchas, vObj.gotchas, base.gotchas, []),
    vObj,
  );
  const score = resolveScore(
    firstDefined(base.score, vObj.score),
    nested ? nested.score : undefined,
  );
  const taskId = cleanId(
    firstDefined(source.taskId, nested ? nested.taskId : undefined, ''),
    MAX_TASK_ID,
  );
  const updatedAt = clampInline(
    firstDefined(base.updatedAt, base.createdAt, source.updatedAt, source.createdAt, ''),
    40,
  );
  const injectionDetected =
    source.injectionDetected === true ||
    base.injectionDetected === true ||
    vObj.injectionDetected === true;
  const key = [
    taskId,
    verdict.key,
    score === null ? '' : score,
    `${passed}/${total}`,
    failureReason,
    String(gotchas.length),
    updatedAt,
  ].join('|');
  return {
    taskId,
    verdict,
    score,
    scoreText: score === null ? '' : t('grader.score', { score }),
    criteria,
    passed,
    total,
    countText: total > 0 ? t('grader.count', { passed, total }) : '',
    failureReason,
    gotchas,
    injectionDetected,
    updatedAt,
    key,
  };
}

/* ---------- pure rendering ---------- */

/**
 * Pure renderer: build a grader card node for a grade object.
 * @param {object|null} grade
 * @param {{onClose?:Function}} [options]
 * @returns {HTMLElement|null} null when there is no grade to show
 */
export function renderGraderCard(grade, options = {}) {
  const model = normalizeGrade(grade);
  if (!model) return null;
  const opts = asObject(options) || {};

  const titleRow = el(
    'div',
    { class: 'grader-card__title-row' },
    el('span', { class: 'grader-card__title', text: t('grader.title') }),
    el(
      'span',
      { class: 'grader-card__verdict', attrs: { 'data-verdict': model.verdict.key } },
      svgIcon(model.verdict.icon, 12),
      el('span', { text: model.verdict.label }),
    ),
    model.countText
      ? el('span', { class: 'grader-card__count', text: model.countText })
      : null,
    model.scoreText
      ? el('span', { class: 'grader-card__score', text: model.scoreText })
      : null,
  );

  const head = el(
    'header',
    { class: 'grader-card__head' },
    el(
      'span',
      {
        class: 'grader-card__icon',
        attrs: { 'aria-hidden': 'true', 'data-verdict': model.verdict.key },
      },
      svgIcon(model.verdict.icon, 16),
    ),
    el(
      'div',
      { class: 'grader-card__main' },
      titleRow,
      el('div', { class: 'grader-card__disclaimer', text: t('grader.disclaimer') }),
    ),
    typeof opts.onClose === 'function'
      ? el(
          'button',
          {
            class: 'grader-card__close',
            type: 'button',
            attrs: { 'aria-label': t('grader.closeAria'), title: t('common.close') },
            on: { click: () => opts.onClose() },
          },
          svgIcon('x', 14),
        )
      : null,
  );

  const body = el('div', { class: 'grader-card__body' });

  if (model.injectionDetected) {
    body.append(
      el('div', {
        class: 'grader-card__injection',
        attrs: { role: 'note' },
        text: t('grader.injection'),
      }),
    );
  }

  if (model.failureReason) {
    body.append(
      el(
        'div',
        { class: 'grader-card__failure' },
        el('div', { class: 'grader-card__failure-label', text: t('grader.failureReason') }),
        el('p', { class: 'grader-card__failure-text', text: model.failureReason }),
      ),
    );
  }

  if (model.criteria.length) {
    const list = el('ul', {
      class: 'grader-card__criteria',
      attrs: { 'aria-label': t('grader.criteriaAria') },
    });
    model.criteria.forEach((criterion, index) => {
      const state = criterion.pass === true ? 'pass' : criterion.pass === false ? 'fail' : 'unknown';
      const info = CRITERION_STATE[state];
      const item = el('li', {
        class: `grader-card__criterion grader-card__criterion--${state}`,
        attrs: { 'data-status': state },
      });
      const critHead = el(
        'div',
        { class: 'grader-card__crit-head' },
        el('span', {
          class: 'grader-card__crit-mark',
          attrs: { 'aria-hidden': 'true' },
          text: info.mark,
        }),
        el('span', {
          class: 'grader-card__crit-id',
          text: criterion.id || t('grader.criterion.id', { index: index + 1 }),
          attrs: { title: criterion.id || '' },
        }),
        el(
          'span',
          { class: 'grader-card__crit-status', attrs: { 'data-status': state } },
          el('span', { text: info.label }),
        ),
      );
      item.append(critHead);
      if (criterion.reason) {
        item.append(el('p', { class: 'grader-card__crit-reason', text: criterion.reason }));
      }
      if (criterion.evidence) {
        item.append(
          el('div', {
            class: 'grader-card__crit-evidence',
            text: t('grader.evidence', { text: criterion.evidence }),
          }),
        );
      }
      list.append(item);
    });
    body.append(
      el(
        'section',
        { class: 'grader-card__section' },
        el('div', { class: 'grader-card__section-title', text: t('grader.criteriaTitle') }),
        list,
      ),
    );
  } else {
    body.append(
      el('p', {
        class: 'grader-card__empty',
        text:
          model.verdict.key === 'ungraded'
            ? t('grader.emptyUngraded')
            : t('grader.emptyNoCriteria'),
      }),
    );
  }

  if (model.gotchas.length) {
    const list = el('ul', {
      class: 'grader-card__gotchas',
      attrs: { 'aria-label': t('grader.gotchasTitle') },
    });
    for (const gotcha of model.gotchas) {
      list.append(
        el(
          'li',
          { class: 'grader-card__gotcha' },
          gotcha.origin
            ? el('span', {
                class: 'grader-card__gotcha-origin',
                text: gotcha.origin,
                attrs: { title: gotcha.origin },
              })
            : null,
          el('span', { class: 'grader-card__gotcha-text', text: gotcha.text }),
        ),
      );
    }
    body.append(
      el(
        'section',
        { class: 'grader-card__section grader-card__section--gotchas' },
        el('div', { class: 'grader-card__section-title', text: t('grader.gotchasTitle') }),
        list,
      ),
    );
  }

  return el(
    'section',
    {
      class: `grader-card grader-card--${model.verdict.key}`,
      attrs: {
        role: 'note',
        'aria-label': t('grader.aria', { verdict: model.verdict.label }),
        'data-verdict': model.verdict.key,
        'data-task-id': model.taskId,
      },
    },
    head,
    body,
  );
}

/* ---------- API result extraction ---------- */

function looksLikeGrade(obj) {
  const item = asObject(obj);
  if (!item) return false;
  return ['success', 'verdict', 'criteria', 'gotchas', 'failureReason', 'score'].some(
    (key) => key in item,
  ) || ('taskId' in item && 'grade' in item);
}

function unwrapGrade(result) {
  if (!result) return null;
  if (Array.isArray(result)) return result;
  const obj = asObject(result);
  if (!obj) return null;
  if (obj.ok === false) return null;
  if (Array.isArray(obj.items)) return obj.items;
  if (Array.isArray(obj.grades)) return obj.grades;
  if (asObject(obj.grade)) return obj.grade;
  if (asObject(obj.item)) return obj.item;
  if (asObject(obj.data)) {
    const nested = unwrapGrade(obj.data);
    if (nested) return nested;
  }
  if (looksLikeGrade(obj)) return obj;
  return null;
}

function pickGrade(result, taskId) {
  const unwrapped = unwrapGrade(result);
  if (Array.isArray(unwrapped)) {
    const list = unwrapped.map(asObject).filter(Boolean);
    if (!taskId) return list[0] || null;
    return list.find((entry) => cleanId(entry.taskId) === taskId) || null;
  }
  const obj = asObject(unwrapped);
  if (!obj) return null;
  const ownTaskId = cleanId(obj.taskId);
  if (taskId && ownTaskId && ownTaskId !== taskId) return null;
  return looksLikeGrade(obj) || normalizeGrade(obj) ? obj : null;
  // (looksLikeGrade / normalizeGrade both reject unrelated API envelopes)
}

/* ---------- stateful component ---------- */

/**
 * Create a stateful grader card for the chat stream.
 * `update(state)` accepts:
 *   - { taskId, grade?, grades?: { [taskId]: grade } } (session snapshot map)
 *   - { taskId, grades } / { message: { taskId, grade? } }
 *   - a grade object itself
 * With no inline grade and no map entry it lazily calls
 * ctx.api.getGrade?.(taskId); no API and no grade keeps the host empty/hidden.
 * `setGrade(grade|null)` renders an explicit grade or hides the card.
 *
 * @param {{api?:object,state?:object,taskId?:string,conversationId?:string,toast?:Function}} [ctx]
 * @returns {{el:HTMLElement,update:Function,setGrade:Function,destroy:Function}}
 */
export function createGraderCard(ctx) {
  const apiCtx = asObject(ctx) || {};
  const host = el('div', { class: 'grader-card-host' });
  host.hidden = true;

  let grade = null;
  let taskId = cleanId(apiCtx.taskId);
  let conversationId = cleanId(apiCtx.conversationId);
  let attemptedKey = '';
  let reqSeq = 0;
  let dismissedKey = '';
  let retryTimer = null;
  let retryCount = 0;

  function cancelRetry() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function hide() {
    clear(host);
    host.hidden = true;
  }

  function render() {
    clear(host);
    const model = normalizeGrade(grade);
    if (!model) {
      host.hidden = true;
      return;
    }
    if (dismissedKey && model.key === dismissedKey) {
      host.hidden = true;
      return;
    }
    const node = renderGraderCard(grade, { onClose: close });
    if (!node) {
      host.hidden = true;
      return;
    }
    host.append(node);
    host.hidden = false;
  }

  function close() {
    const model = normalizeGrade(grade);
    if (model) dismissedKey = model.key;
    hide();
  }

  function applyGrade(next, { resetDismiss = true } = {}) {
    const model = normalizeGrade(next);
    if (!model) {
      grade = null;
      hide();
      return;
    }
    grade = next;
    if (resetDismiss && dismissedKey && dismissedKey !== model.key) dismissedKey = '';
    render();
  }

  function fetchGrade(currentTaskId, key) {
    const api = asObject(apiCtx.api);
    const fn = api && api.getGrade;
    if (typeof fn !== 'function' || !currentTaskId) return;
    cancelRetry();
    const seq = ++reqSeq;
    let request;
    try {
      request = Promise.resolve(fn.call(api, currentTaskId));
    } catch (error) {
      request = Promise.reject(error);
    }
    request.then(
      (result) => {
        if (seq !== reqSeq) return;
        const picked = pickGrade(result, currentTaskId);
        if (picked) {
          applyGrade(picked);
          return;
        }
        scheduleRetry(key);
      },
      (error) => {
        if (seq !== reqSeq) return;
        // 404 means this task simply has no grade yet; retrying history
        // entries would only spam the gateway.
        const status = error && typeof error === 'object' ? Number(error.status) : 0;
        if (status === 404) return;
        scheduleRetry(key);
      },
    );
  }

  function scheduleRetry(key) {
    if (!key || retryCount >= 3) return;
    retryCount += 1;
    cancelRetry();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (key !== attemptedKey) return;
      fetchGrade(taskId, key);
    }, 1500);
    if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  function setTaskId(next) {
    if (!next || next === taskId) return;
    taskId = next;
    attemptedKey = '';
    retryCount = 0;
    dismissedKey = '';
    reqSeq += 1;
    cancelRetry();
    grade = null;
    hide();
  }

  function setGrade(next) {
    reqSeq += 1;
    cancelRetry();
    retryCount = 0;
    if (next) {
      const model = normalizeGrade(next);
      if (model) {
        if (model.taskId) taskId = model.taskId;
        if (dismissedKey && dismissedKey !== model.key) dismissedKey = '';
      }
    }
    applyGrade(next, { resetDismiss: false });
  }

  function update(state) {
    const input = asObject(state) || {};
    const message = asObject(input.message) || {};
    const map = asObject(input.grades) || asObject(apiCtx.state && apiCtx.state.grades);
    const direct =
      asObject(input.grade) ||
      asObject(message.grade) ||
      (looksLikeGrade(input) && !map ? input : null);

    const nextTaskId = cleanId(
      firstDefined(
        input.taskId,
        message.taskId,
        direct && direct.taskId,
        map ? undefined : apiCtx.taskId,
        '',
      ),
    );
    if (nextTaskId) setTaskId(nextTaskId);
    const nextConversationId = cleanId(
      firstDefined(input.conversationId, message.conversationId, apiCtx.conversationId, ''),
    );
    if (nextConversationId) conversationId = nextConversationId;

    if (direct) {
      reqSeq += 1;
      cancelRetry();
      attemptKeyFor(taskId);
      applyGrade(direct);
      return;
    }

    const mapped = map && taskId ? asObject(map[taskId]) : null;
    if (mapped) {
      reqSeq += 1;
      cancelRetry();
      attemptKeyFor(taskId);
      applyGrade(mapped);
      return;
    }

    // No inline grade. Only the GET fallback remains; absent API -> hidden.
    const api = asObject(apiCtx.api);
    if (typeof (api && api.getGrade) !== 'function' || !taskId) {
      reqSeq += 1;
      cancelRetry();
      attemptedKey = '';
      applyGrade(null);
      return;
    }
    // v77 (P1-2): include the conversation in the dedupe key so switching
    // conversations re-fetches instead of reusing the other conversation's
    // "no grade" state.
    const key = `task:${conversationId || ''}:${taskId}`;
    if (key === attemptedKey) return;
    attemptedKey = key;
    retryCount = 0;
    applyGrade(null);
    fetchGrade(taskId, key);
  }

  function attemptKeyFor(id) {
    attemptedKey = id ? `task:${conversationId || ''}:${id}` : '';
    retryCount = 0;
  }

  function destroy() {
    reqSeq += 1;
    cancelRetry();
    clear(host);
  }

  return { el: host, update, setGrade, destroy };
}

export default createGraderCard;
