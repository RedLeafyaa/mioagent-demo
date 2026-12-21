/* ==========================================================================
   MioAgent v103 — Muse-style task detail dialog.

   Left column: the main task step tree plus collapsible per-subagent groups
   ("子智能体 01", "子智能体 02", …) fed by GET /api/mirror/tasks/:id/trace
   (see SUBAGENT-TRACE.md). Right column: the task summary (finalText /
   execution summary / failure attribution) or the selected step's details.
   Realtime: control-WS `subagent` events are published by app.js and trigger
   a debounced silent trace refresh while the dialog is open for that task.

   Zero-build ES module. Every node is built with el()/textContent — no HTML
   strings. Structured metadata only; sensitive attrs stay hidden.
   ========================================================================== */

import { el, clear, svgIcon, uid } from '../utils/dom.js';
import { t, getLocale } from '../i18n.js';
import {
  formatTraceDuration,
  statusKeyOf,
  statusLabel,
  kindLabel,
  categoryLabel,
  durationMsOf,
  clampText,
  finiteNumber,
  timeMs,
  groupTraceBySubagent,
  subagentMetaOf,
  unwrapTrace,
  errorDetail,
} from './task-trace.js';

const MAX_TITLE = 140;
const MAX_VALUE = 320;
const MAX_FINAL = 4000;
const REFRESH_DEBOUNCE_MS = 300;
const DETAIL_SPAN_LIMIT = 1000;

// ---------------------------------------------------------------------------
// Realtime subagent event bus (app.js -> any open detail/trace view)
// ---------------------------------------------------------------------------

const subagentListeners = new Set();
// Open dialog controllers, so a shell rebuild / locale switch can tear down
// body-mounted dialogs from a single call.
const openDialogs = new Set();

/** Close every mounted task detail dialog (shell teardown / locale remount). */
export function closeAllTaskDetailDialogs() {
  for (const token of [...openDialogs]) {
    try {
      if (token && typeof token.close === 'function') token.close();
    } catch {
      /* ignore */
    }
  }
  openDialogs.clear();
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function eventPayload(message) {
  const source = asObject(message);
  if (!source) return null;
  const inner = asObject(source.payload) || asObject(source.data) || asObject(source.event);
  if (inner && (inner.taskId || inner.subagentId || inner.subagentName || inner.phase || inner.tool)) {
    // Keep top-level fields as a fallback when the nested payload lacks them.
    return { ...source, ...inner };
  }
  return source;
}

/** Publish a control-WS `subagent` event to every current listener. */
export function publishSubagentEvent(message) {
  const source = asObject(message);
  if (!source) return false;
  if (source.type !== undefined && source.type !== 'subagent') return false;
  const event = eventPayload(source);
  if (!event) return false;
  let delivered = 0;
  for (const listener of [...subagentListeners]) {
    try {
      listener(event);
      delivered += 1;
    } catch {
      /* one broken listener must not break WS handling or other listeners */
    }
  }
  return delivered > 0;
}

/** Subscribe to realtime subagent events; returns an unsubscribe function. */
export function subscribeSubagentEvents(listener) {
  if (typeof listener !== 'function') return () => {};
  subagentListeners.add(listener);
  return () => {
    subagentListeners.delete(listener);
  };
}

/** True when a realtime subagent event belongs to the given task/trace. */
export function subagentEventMatches(message, target) {
  const event = eventPayload(message);
  const want = asObject(target);
  if (!event || !want) return false;
  const eventTaskId = firstText(event.taskId, event.taskID);
  const targetTaskId = firstText(want.taskId);
  if (eventTaskId && targetTaskId) return eventTaskId === targetTaskId;
  if (eventTaskId || targetTaskId) return false;
  const eventConversation = firstText(event.conversationId, event.conversationID);
  const targetConversation = firstText(want.conversationId);
  return Boolean(eventConversation && targetConversation && eventConversation === targetConversation);
}

// ---------------------------------------------------------------------------
// Pure normalization helpers (exported for tests)
// ---------------------------------------------------------------------------

const CANCEL_TEXT = /^(ABORTED|ABORT|CANCEL|CANCELLED|CANCELED|USER_CANCEL+ED|TASK_CANCEL+ED)$/i;
const TASK_TONES = {
  done: 'done',
  ok: 'done',
  success: 'done',
  completed: 'done',
  complete: 'done',
  running: 'running',
  planning: 'running',
  browsing: 'running',
  awaiting_approval: 'running',
  cancelling: 'running',
  in_progress: 'running',
  pending: 'pending',
  queued: 'pending',
  error: 'failed',
  failed: 'failed',
  failure: 'failed',
  timeout: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  aborted: 'cancelled',
  abort: 'cancelled',
  cancel: 'cancelled',
};

/** Normalize task + trace status into done|failed|cancelled|running|pending|''. */
export function taskTone(task, trace) {
  const taskObj = asObject(task) || {};
  const traceObj = asObject(trace) || {};
  if (taskObj.cancelled === true || taskObj.canceled === true || taskObj.aborted === true) {
    return 'cancelled';
  }
  const raw = firstText(traceObj.status, taskObj.status);
  let tone = TASK_TONES[raw.toLowerCase()] || '';
  const taskCode = firstText(taskObj.errorCode, taskObj.code, taskObj.error);
  if (!tone && CANCEL_TEXT.test(raw)) tone = 'cancelled';
  if (CANCEL_TEXT.test(raw) || CANCEL_TEXT.test(taskCode)) {
    if (!raw || ['error', 'failed', 'failure', 'timeout'].includes(raw.toLowerCase())) {
      tone = 'cancelled';
    }
  }
  return tone;
}

export function taskStatusText(task, trace) {
  const tone = taskTone(task, trace);
  if (tone) return t(`taskDetail.status.${tone}`);
  const raw = firstText(asObject(trace) && trace.status, asObject(task) && task.status);
  return raw || t('taskDetail.status.unknown');
}

function firstLine(value, max = MAX_TITLE) {
  const text = String(value == null ? '' : value).replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  const line = text.split('\n').find((part) => part.trim()) || text;
  return clampText(line.trim(), max);
}

/** Pick the dialog title: prompt summary first, then finalText / task title. */
export function taskTitleOf(task, trace, fallbackTitle = '') {
  const taskObj = asObject(task) || {};
  const traceObj = asObject(trace) || {};
  const candidates = [
    taskObj.prompt,
    traceObj.prompt,
    taskObj.title,
    traceObj.taskTitle,
    fallbackTitle,
    traceObj.finalText,
    taskObj.finalText,
    asObject(taskObj.result) && taskObj.result.finalText,
  ];
  for (const value of candidates) {
    const line = firstLine(value);
    if (line) return line;
  }
  return t('taskDetail.untitled');
}

/** Pick the task final text from task/trace (defensive across shapes). */
export function taskFinalTextOf(task, trace) {
  const taskObj = asObject(task) || {};
  const traceObj = asObject(trace) || {};
  const resultObj = asObject(taskObj.result) || {};
  const traceResult = asObject(traceObj.result) || {};
  const raw = firstText(
    traceObj.finalText,
    taskObj.finalText,
    traceResult.finalText,
    resultObj.finalText,
    resultObj.summary,
    traceObj.summary,
  );
  if (!raw) return '';
  return raw.length > MAX_FINAL ? `${raw.slice(0, MAX_FINAL - 1)}…` : raw;
}

function durationOf(trace, task) {
  const traceObj = asObject(trace) || {};
  const taskObj = asObject(task) || {};
  const metrics = asObject(traceObj.metrics) || {};
  const result = asObject(taskObj.result) || {};
  const candidates = [
    metrics.totalDurationMs,
    traceObj.durationMs,
    taskObj.durationMs,
    result.durationMs,
  ];
  for (const value of candidates) {
    const n = finiteNumber(value, NaN);
    if (Number.isFinite(n)) return n;
  }
  const spans = Array.isArray(traceObj.spans) ? traceObj.spans : [];
  let max = NaN;
  for (const raw of spans) {
    const span = asObject(raw);
    if (!span) continue;
    const n = finiteNumber(durationMsOf(span), NaN);
    if (Number.isFinite(n) && !(n <= max)) max = n;
  }
  return max;
}

function tokensOf(trace, task) {
  const traceObj = asObject(trace) || {};
  const taskObj = asObject(task) || {};
  const metrics = asObject(traceObj.metrics) || {};
  const metricTokens = asObject(metrics.tokens) || {};
  const traceTokens = asObject(traceObj.tokens) || {};
  const result = asObject(taskObj.result) || {};
  const candidates = [
    metrics.totalTokens,
    metricTokens.totalTokens,
    traceTokens.totalTokens,
    taskObj.totalTokens,
    result.totalTokens,
  ];
  for (const value of candidates) {
    const n = finiteNumber(value, NaN);
    if (Number.isFinite(n)) return n;
  }
  const input = finiteNumber(metricTokens.inputTokens, finiteNumber(traceTokens.inputTokens, 0));
  const output = finiteNumber(metricTokens.outputTokens, finiteNumber(traceTokens.outputTokens, 0));
  return input + output > 0 ? input + output : NaN;
}

export function formatDetailTime(value) {
  const ms = timeMs(value);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return date.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return date.toISOString();
  }
}

function spanTone(status) {
  const key = statusKeyOf(status);
  if (key === 'ok' || key === 'done' || key === 'success') return 'ok';
  if (key === 'error' || key === 'failed') return 'error';
  if (key === 'running') return 'running';
  if (key === 'cancelled' || key === 'canceled') return 'cancelled';
  if (key === 'pending' || key === 'queued') return 'pending';
  return 'unknown';
}

const STEP_ICONS = {
  ok: 'check',
  error: 'x',
  running: 'circle',
  cancelled: 'minus',
  pending: 'clock',
  unknown: 'circle',
};

function padIndex(index) {
  const n = Number(index);
  if (!Number.isFinite(n) || n <= 0) return '01';
  return String(Math.trunc(n)).padStart(2, '0');
}

function stepKeyOf(span, fallbackIndex) {
  const spanId = String((span && span.spanId) || '').trim();
  return spanId || `span-${fallbackIndex}`;
}

/** Display label for a step: tool name for tool steps, phase labels for subagent lifecycle steps. */
export function stepLabelOf(span) {
  const source = asObject(span) || {};
  const attrs = asObject(source.attrs) || {};
  const rawName = String(source.name || '');
  const tool = firstText(attrs.tool);
  const subagent = subagentMetaOf(source);
  if (subagent) {
    if (/tool[._]?call/i.test(rawName) || /call$/i.test(rawName)) {
      return clampText(tool || t('subagent.step.toolCall'), 90);
    }
    if (/tool[._]?result/i.test(rawName) || /result$/i.test(rawName)) {
      return clampText(tool || t('subagent.step.toolResult'), 90);
    }
    if (/(^|[._])start$/i.test(rawName)) return t('subagent.step.start');
    if (/(finish|end|done|complete)/i.test(rawName)) return t('subagent.step.finish');
    if (/message/i.test(rawName)) return t('subagent.step.message');
    return clampText(rawName || t('subagent.step.other'), 90);
  }
  if (tool && /^(subagent|subagent_fork|workflow)$/i.test(tool)) {
    const name = firstText(attrs.subagentName, tool);
    return clampText(`${t('subagent.tool')} · ${name}`, 90);
  }
  if (tool && /tool/i.test(rawName)) return clampText(tool, 90);
  return clampText(rawName || t('trace.span.unknown'), 90);
}

function groupStatusOf(entries) {
  let running = false;
  let failed = false;
  for (const entry of entries) {
    const key = statusKeyOf(entry && entry.span && entry.span.status);
    if (key === 'running') running = true;
    if (key === 'error' || key === 'failed') failed = true;
  }
  if (running) return 'running';
  if (failed) return 'error';
  return 'ok';
}

// Ordered attr rows. Only whitelisted structured attrs are surfaced; unknown
// primitive attrs are appended defensively (minus content-bearing keys).
const ATTR_ROWS = [
  ['tool', 'trace.attr.tool'],
  ['subagentName', 'taskDetail.attr.subagentName'],
  ['description', 'taskDetail.attr.description'],
  ['promptPreview', 'taskDetail.attr.promptPreview'],
  ['argumentsPreview', 'taskDetail.attr.argumentsPreview'],
  ['argsPreview', 'taskDetail.attr.argumentsPreview'],
  ['inputPreview', 'taskDetail.attr.inputPreview'],
  ['resultPreview', 'taskDetail.attr.resultPreview'],
  ['outputPreview', 'taskDetail.attr.resultPreview'],
  ['errorPreview', 'taskDetail.attr.errorPreview'],
  ['errorCode', 'trace.attr.errorCode'],
  ['taskErrorCode', 'trace.attr.taskErrorCode'],
  ['errorMessage', 'trace.attr.errorMessage'],
  ['status', 'taskDetail.attr.status'],
  ['phase', 'trace.attr.phase'],
  ['decision', 'trace.attr.decision'],
  ['exitCode', 'trace.attr.exitCode'],
  ['language', 'trace.attr.language'],
  ['model', 'trace.attr.model'],
  ['score', 'trace.attr.score'],
  ['verdict', 'trace.attr.verdict'],
  ['failureReason', 'trace.attr.failureReason'],
  ['failureKind', 'trace.attr.failureKind'],
  ['finalTextPreview', 'taskDetail.attr.finalTextPreview'],
  ['stopReason', 'taskDetail.attr.stopReason'],
  ['callId', 'trace.attr.callId'],
  ['requestId', 'trace.attr.requestId'],
  ['runId', 'trace.attr.runId'],
  ['role', 'trace.attr.role'],
  ['messageId', 'trace.attr.messageId'],
  ['timedOut', 'trace.attr.timedOut'],
  ['reused', 'trace.attr.reused'],
  ['autoApproved', 'trace.attr.autoApproved'],
  ['budgetHit', 'trace.attr.budgetHit'],
  ['signal', 'trace.attr.signal'],
  ['host', 'trace.attr.host'],
];
const ATTR_ROW_KEYS = new Set(ATTR_ROWS.map(([key]) => key));
const BLOCKED_ATTR_KEYS = new Set([
  'text', 'prompt', 'finaltext', 'finalText', 'code', 'stdout', 'stderr', 'result', 'input',
  'output', 'content', 'body', 'token', 'secret', 'password', 'authorization', 'headers',
  'apikey', 'api_key', 'apiKey', 'messages', 'reasoning', 'thinking', 'completion', 'answer',
  'message', 'error', 'inputvalue', 'outputvalue', 'inputValue', 'outputValue', 'subagent',
  'taskid', 'taskId', 'conversationid', 'conversationId', 'tasktraceid', 'taskTraceId',
  'conversationtraceid', 'conversationTraceId', 'grouptraceid', 'groupTraceId',
  'usermessageid', 'userMessageId', 'traceid', 'traceId', 'spanid', 'spanId',
]);

function attrValueText(value, max = MAX_VALUE) {
  if (value === true) return t('trace.yes');
  if (value === false) return t('trace.no');
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'string') return clampText(value, max);
  return '';
}

/** Rows of [label, value, mono] for a selected span's attrs (defensive). */
export function attrRowsForSpan(span) {
  const source = asObject(span) || {};
  const attrs = asObject(source.attrs) || {};
  const rows = [];
  const seen = new Set();
  for (const [key, labelKey] of ATTR_ROWS) {
    if (seen.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(attrs, key)) continue;
    const text = attrValueText(attrs[key]);
    if (!text) continue;
    seen.add(key);
    rows.push({
      key,
      label: t(labelKey),
      value: text,
      mono: ['tool', 'errorCode', 'taskErrorCode', 'callId', 'requestId', 'runId', 'messageId', 'signal'].includes(key),
    });
  }
  let extras = 0;
  for (const [rawKey, rawValue] of Object.entries(attrs)) {
    if (extras >= 16) break;
    if (ATTR_ROW_KEYS.has(rawKey) || BLOCKED_ATTR_KEYS.has(rawKey)) continue;
    if (rawKey.length > 40 || /[^A-Za-z0-9_.-]/.test(rawKey)) continue;
    if (/id$/i.test(rawKey) || /ids$/i.test(rawKey)) continue;
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number' && typeof rawValue !== 'boolean') continue;
    const text = attrValueText(rawValue, 160);
    if (!text) continue;
    extras += 1;
    rows.push({ key: rawKey, label: clampText(rawKey, 40), value: text, mono: false });
  }
  return rows;
}

// Attribute label lookup used by the row renderer (keeps the ordered list
// above as the single source of truth).
const ATTR_LABELS = new Map(ATTR_ROWS.map(([key, labelKey]) => [key, labelKey]));
function attrLabelFor(key) {
  const labelKey = ATTR_LABELS.get(key);
  return labelKey ? t(labelKey) : key;
}

// ---------------------------------------------------------------------------
// DOM rendering helpers
// ---------------------------------------------------------------------------

function statusIcon(tone) {
  return svgIcon(STEP_ICONS[tone] || 'circle', 14);
}

function rowNode(label, value, { mono = false } = {}) {
  const text = String(value == null ? '' : value);
  if (!text) return null;
  return el(
    'div',
    { class: 'td-row' },
    el('span', { class: 'td-row__label', text: label }),
    mono
      ? el('code', { class: 'td-row__value td-row__value--mono', text, attrs: { title: text } })
      : el('span', { class: 'td-row__value', text, attrs: { title: text } }),
  );
}

function stepNode(entry, ctx) {
  const { span, index } = entry;
  const key = stepKeyOf(span, index);
  const selected = ctx.selectedKey === key;
  const tone = spanTone(span.status);
  const label = stepLabelOf(span);
  const durationText = formatTraceDuration(durationMsOf(span));
  const kindText = kindLabel(span.kind);
  const rawName = clampText(String(span.name || ''), 90);
  const statusText = statusLabel(span.status);
  const statusKey = statusKeyOf(span.status);
  const subLine = kindText && rawName && rawName !== label ? kindText : (kindText || rawName);
  const button = el(
    'button',
    {
      class: `td-step td-step--${tone}${selected ? ' is-selected' : ''}`,
      type: 'button',
      dataset: {
        stepKey: key,
        spanId: String(span.spanId || ''),
        status: statusKey,
        focusKey: `step:${key}`,
      },
      attrs: {
        'aria-pressed': String(selected),
        'aria-label': t('taskDetail.stepAria', {
          name: label,
          status: statusText,
          duration: durationText || t('taskDetail.durationUnknown'),
        }),
        title: rawName || label,
      },
      on: {
        click: () => {
          if (typeof ctx.onSelect === 'function') ctx.onSelect(key);
        },
      },
    },
    el(
      'span',
      { class: `td-step__icon td-step__icon--${tone}`, attrs: { 'aria-hidden': 'true' } },
      statusIcon(tone),
    ),
    el(
      'span',
      { class: 'td-step__copy' },
      el('span', { class: 'td-step__name', text: label }),
      subLine ? el('span', { class: 'td-step__sub', text: subLine }) : null,
    ),
    el(
      'span',
      { class: 'td-step__side' },
      durationText ? el('span', { class: 'td-step__duration', text: durationText }) : null,
      el('span', { class: `td-step__status td-step__status--${tone}`, text: statusText }),
    ),
  );
  return el(
    'li',
    { class: `td-step-item${selected ? ' is-selected' : ''}` },
    button,
  );
}

function groupNode(group, ctx) {
  const collapsed = ctx.collapsed.has(group.id);
  const bodyId = uid('td-group');
  const groupLabel = t('subagent.group', { index: padIndex(group.index) });
  const statusTone = groupStatusOf(group.spans);
  const header = el(
    'button',
    {
      class: 'td-group__head',
      type: 'button',
      dataset: { groupId: group.id, focusKey: `group:${group.id}`, status: statusTone },
      attrs: {
        'aria-expanded': String(!collapsed),
        'aria-controls': bodyId,
        'aria-label': collapsed
          ? t('taskDetail.expandGroup', { name: groupLabel })
          : t('taskDetail.collapseGroup', { name: groupLabel }),
      },
      on: { click: () => ctx.onToggleGroup(group.id) },
    },
    el(
      'span',
      { class: 'td-group__chevron', attrs: { 'aria-hidden': 'true' } },
      svgIcon(collapsed ? 'chevron-right' : 'chevron-down', 14),
    ),
    el(
      'span',
      { class: 'td-group__icon', attrs: { 'aria-hidden': 'true' } },
      svgIcon('users', 15),
    ),
    el(
      'span',
      { class: 'td-group__copy' },
      el(
        'span',
        { class: 'td-group__top' },
        el('span', { class: 'td-group__title', text: groupLabel }),
        el('span', { class: `td-group__status td-group__status--${statusTone}`, text: statusLabel(group.spans.some((e) => statusKeyOf(e.span.status) === 'running') ? 'running' : statusTone) }),
        el('span', { class: 'td-group__count', text: t('subagent.stepsCount', { count: group.spans.length }) }),
      ),
      group.name ? el('span', { class: 'td-group__name', text: clampText(group.name, 100) }) : null,
      group.description
        ? el('span', { class: 'td-group__desc', text: clampText(group.description, 180), attrs: { title: group.description } })
        : null,
    ),
  );
  const section = el('section', {
    class: `td-group${collapsed ? ' is-collapsed' : ''}`,
    dataset: {
      subagentId: group.id,
      subagentIndex: String(group.index),
    },
  }, header);
  if (!collapsed) {
    if (group.spans.length) {
      const list = el('ol', { class: 'td-steps td-steps--sub', attrs: { id: bodyId } });
      for (const entry of group.spans) list.append(stepNode(entry, ctx));
      section.append(list);
    } else {
      section.append(
        el('div', { class: 'td-group__empty', attrs: { id: bodyId } }, el('span', { text: t('subagent.noSteps') })),
      );
    }
  }
  return section;
}

function headerNode({ titleId, title, statusText, tone, durationMs, tokens, onClose }) {
  const chips = [];
  if (Number.isFinite(durationMs)) {
    chips.push(
      el(
        'span',
        { class: 'td-chip', dataset: { chip: 'duration' } },
        el('span', { class: 'td-chip__label', text: t('taskDetail.duration') }),
        el('span', { class: 'td-chip__value', text: formatTraceDuration(durationMs) }),
      ),
    );
  }
  if (Number.isFinite(tokens)) {
    chips.push(
      el(
        'span',
        { class: 'td-chip', dataset: { chip: 'tokens' } },
        el('span', { class: 'td-chip__label', text: t('taskDetail.tokens') }),
        el('span', { class: 'td-chip__value', text: String(tokens) }),
      ),
    );
  }
  const closeBtn = el(
    'button',
    {
      class: 'td-close',
      type: 'button',
      dataset: { focusKey: 'close' },
      attrs: { 'aria-label': t('taskDetail.close'), title: t('common.close') },
      on: { click: () => onClose() },
    },
    svgIcon('x', 18),
  );
  return el(
    'header',
    { class: 'td-head' },
    el(
      'div',
      { class: 'td-head__main' },
      el(
        'span',
        { class: 'td-head__icon', attrs: { 'aria-hidden': 'true' } },
        svgIcon('activity', 18),
      ),
      el(
        'div',
        { class: 'td-head__copy' },
        el(
          'div',
          { class: 'td-head__top' },
          el('span', {
            class: `td-status td-status--${tone || 'unknown'}`,
            dataset: { status: tone || 'unknown' },
            text: statusText,
          }),
          el('h2', {
            class: 'td-title',
            id: titleId,
            text: title,
            attrs: { title },
          }),
        ),
        chips.length ? el('div', { class: 'td-head__meta' }, chips) : null,
      ),
    ),
    el('div', { class: 'td-head__actions' }, closeBtn),
  );
}

function stateBody({ kind, icon, title, hint, onRetry }) {
  const body = el(
    'div',
    { class: `td-state td-state--${kind}`, attrs: { role: 'status' } },
    el('span', { class: 'td-state__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon(icon, 20)),
    el(
      'div',
      { class: 'td-state__copy' },
      el('div', { class: 'td-state__title', text: title }),
      hint ? el('div', { class: 'td-state__hint', text: hint }) : null,
    ),
  );
  if (typeof onRetry === 'function') {
    body.append(
      el(
        'button',
        {
          class: 'td-retry',
          type: 'button',
          dataset: { focusKey: 'retry' },
          on: { click: () => onRetry() },
        },
        svgIcon('refresh', 13),
        el('span', { text: t('common.retry') }),
      ),
    );
  }
  return body;
}

function summaryNode(trace, task, grouped) {
  const wrap = el(
    'section',
    { class: 'td-summary', attrs: { 'aria-label': t('taskDetail.summary') } },
    el('div', { class: 'td-section-title', text: t('taskDetail.summary') }),
  );
  const finalText = taskFinalTextOf(task, trace);
  if (finalText) {
    wrap.append(
      el(
        'div',
        { class: 'td-block td-block--final' },
        el('div', { class: 'td-block__label', text: t('taskDetail.finalText') }),
        el('div', { class: 'td-block__text', text: finalText }),
      ),
    );
  }

  let subSteps = 0;
  for (const group of grouped.groups) subSteps += group.spans.length;

  if (!finalText) {
    const traceObj = asObject(trace) || {};
    const failure = asObject(traceObj.failureAttribution);
    const error = asObject(traceObj.error);
    if (failure || error) {
      const failWrap = el(
        'div',
        { class: 'td-block td-block--failure' },
        el('div', { class: 'td-block__label', text: t('taskDetail.failure.title') }),
      );
      if (failure) {
        const category = firstText(failure.category) || 'unknown';
        failWrap.append(
          el(
            'div',
            { class: 'td-kv' },
            el('span', { class: 'td-kv__key', text: t('trace.failure.category') }),
            el('span', { class: 'td-category', dataset: { category }, text: categoryLabel(category) }),
          ),
        );
        if (failure.stepIndex !== undefined && failure.stepIndex !== null) {
          const node = rowNode(t('trace.failure.step'), String(failure.stepIndex), { mono: true });
          if (node) failWrap.append(node);
        }
        if (failure.spanId) {
          const node = rowNode(t('trace.failure.span'), String(failure.spanId), { mono: true });
          if (node) failWrap.append(node);
        }
        const evidence = asObject(failure.evidence) || {};
        const evidenceRows = [
          [t('trace.attr.tool'), evidence.tool],
          [t('trace.attr.callId'), evidence.callId],
          [t('trace.attr.errorCode'), evidence.errorCode],
          [t('trace.attr.taskErrorCode'), evidence.taskErrorCode],
        ];
        for (const [label, value] of evidenceRows) {
          if (value === undefined || value === null || value === '') continue;
          const node = rowNode(label, clampText(String(value), MAX_VALUE), { mono: true });
          if (node) failWrap.append(node);
        }
      }
      if (error) {
        if (error.code) {
          const node = rowNode(t('taskDetail.error.code'), clampText(String(error.code), 120), { mono: true });
          if (node) failWrap.append(node);
        }
        if (error.message) {
          const node = rowNode(t('taskDetail.error.message'), clampText(String(error.message), MAX_VALUE));
          if (node) failWrap.append(node);
        }
      }
      wrap.append(failWrap);
    }
  }

  wrap.append(
    el(
      'div',
      { class: 'td-block td-block--exec' },
      el('div', { class: 'td-block__label', text: t('taskDetail.execution') }),
      el('div', {
        class: 'td-block__text td-block__text--exec',
        text: t('taskDetail.summary.execution', {
          main: grouped.main.length,
          groups: grouped.groups.length,
          subSteps,
        }),
      }),
    ),
  );
  if (!finalText) {
    wrap.append(el('div', { class: 'td-hint', text: t('taskDetail.summary.empty') }));
  }
  return wrap;
}

function detailNode(span, group, trace, task) {
  const tone = spanTone(span.status);
  const attrs = asObject(span.attrs) || {};
  const label = stepLabelOf(span);
  const wrap = el(
    'section',
    { class: 'td-detail', attrs: { 'aria-label': t('taskDetail.summary.selected') } },
    el('div', { class: 'td-section-title', text: t('taskDetail.summary.selected') }),
  );
  const head = el(
    'div',
    { class: 'td-detail__head' },
    el(
      'span',
      { class: `td-step__icon td-step__icon--${tone}`, attrs: { 'aria-hidden': 'true' } },
      statusIcon(tone),
    ),
    el('span', { class: 'td-detail__title', text: label }),
    el('span', {
      class: `td-badge td-badge--${tone}`,
      dataset: { status: tone },
      text: statusLabel(span.status),
    }),
  );
  wrap.append(head);
  if (span.name) {
    wrap.append(el('div', { class: 'td-detail__raw', text: String(span.name) }));
  }
  if (group) {
    wrap.append(
      el(
        'div',
        { class: 'td-subagent-chip' },
        el('span', { class: 'td-subagent-chip__title', text: t('subagent.group', { index: padIndex(group.index) }) }),
        group.name ? el('span', { class: 'td-subagent-chip__name', text: clampText(group.name, 120) }) : null,
        group.description
          ? el('span', { class: 'td-subagent-chip__desc', text: clampText(group.description, 220), attrs: { title: group.description } })
          : null,
      ),
    );
  }
  const rows = [];
  const tool = firstText(attrs.tool);
  if (tool) {
    const node = rowNode(t('taskDetail.detail.tool'), clampText(tool, 90), { mono: true });
    if (node) rows.push(node);
  }
  const statusNode = rowNode(t('taskDetail.detail.status'), statusLabel(span.status));
  if (statusNode) rows.push(statusNode);
  const durationMs = durationMsOf(span);
  if (Number.isFinite(durationMs)) {
    const node = rowNode(t('taskDetail.detail.duration'), formatTraceDuration(durationMs));
    if (node) rows.push(node);
  }
  if (span.kind) {
    const node = rowNode(t('taskDetail.detail.kind'), kindLabel(span.kind));
    if (node) rows.push(node);
  }
  const started = formatDetailTime(span.startedAt);
  if (started) {
    const node = rowNode(t('taskDetail.detail.startedAt'), started);
    if (node) rows.push(node);
  }
  const ended = formatDetailTime(span.endedAt);
  if (ended) {
    const node = rowNode(t('taskDetail.detail.endedAt'), ended);
    if (node) rows.push(node);
  }
  if (span.spanId) {
    const node = rowNode(t('taskDetail.detail.spanId'), String(span.spanId), { mono: true });
    if (node) rows.push(node);
  }
  if (span.parentSpanId) {
    const node = rowNode(t('taskDetail.detail.parent'), String(span.parentSpanId), { mono: true });
    if (node) rows.push(node);
  }
  if (rows.length) wrap.append(el('div', { class: 'td-rows' }, rows));

  const attrsBlock = el(
    'div',
    { class: 'td-attrs' },
    el('div', { class: 'td-block__label', text: t('taskDetail.detail.attrs') }),
  );
  const attrRows = attrRowsForSpan(span);
  if (!attrRows.length) {
    attrsBlock.append(el('div', { class: 'td-hint', text: t('taskDetail.detail.noAttrs') }));
  } else {
    const list = el('div', { class: 'td-rows' });
    for (const row of attrRows) {
      // Re-label from the ordered ATTR_ROWS table so extra/unlabelled keys
      // stay readable; values are always textContent.
      const labelText = ATTR_LABELS.has(row.key) ? attrLabelFor(row.key) : row.label;
      const node = rowNode(labelText, row.value, { mono: row.mono });
      if (node) list.append(node);
    }
    attrsBlock.append(list);
  }
  wrap.append(attrsBlock);
  // Keep `trace`/`task` referenced for future fields (and to make the data
  // dependency explicit to readers): the selected-span view is self-contained
  // today, while the summary view consumes task/trace.
  void trace;
  void task;
  return wrap;
}

// ---------------------------------------------------------------------------
// Dialog controller
// ---------------------------------------------------------------------------

/**
 * Create (not yet mounted) a task detail dialog.
 * Call open() to mount it on document.body and load the trace.
 *
 * @param {{getTaskTrace?:Function}|null} api
 * @param {{taskId:string, task?:object, title?:string, conversationId?:string, onClose?:Function}} options
 * @returns {{el:HTMLElement, open:Function, close:Function, isOpen:Function, refresh:Function, destroy:Function, subscribe:Function}}
 */
export function createTaskDetailDialog(api, options = {}) {
  const opts = asObject(options) || {};
  const task = asObject(opts.task) || null;
  const taskId = String(opts.taskId || (task && task.taskId) || '');
  const titleId = uid('task-detail-title');
  const panelId = uid('task-detail-panel');
  const root = el('div', { class: 'td-layer', attrs: { 'aria-hidden': 'true' } });
  const backdrop = el('div', { class: 'td-backdrop', attrs: { 'aria-hidden': 'true' } });
  const panel = el('div', {
    class: 'td-dialog',
    id: panelId,
    role: 'dialog',
    attrs: {
      'aria-modal': 'true',
      'aria-labelledby': titleId,
    },
  });
  root.append(backdrop, panel);

  let open = false;
  let phase = 'idle';
  let trace = null;
  let errorText = '';
  let seq = 0;
  let selectedKey = '';
  let collapsed = new Set();
  let previousFocus = null;
  let unsubscribeEvents = null;
  let refreshTimer = null;
  let mounted = false;
  let eventCount = 0;
  const dialogToken = { close: () => close() };

  function targetInfo() {
    return {
      taskId,
      conversationId: firstText(
        opts.conversationId,
        trace && trace.conversationId,
        task && task.conversationId,
      ),
    };
  }

  function buildHeader() {
    return headerNode({
      titleId,
      title: taskTitleOf(task, trace, opts.title || ''),
      statusText: taskStatusText(task, trace),
      tone: taskTone(task, trace),
      durationMs: durationOf(trace, task),
      tokens: tokensOf(trace, task),
      onClose: close,
    });
  }

  function buildBody() {
    if (phase === 'loading') {
      return stateBody({
        kind: 'loading',
        icon: 'clock',
        title: t('taskDetail.loading'),
      });
    }
    if (phase === 'unavailable') {
      return stateBody({
        kind: 'unavailable',
        icon: 'info',
        title: t('taskDetail.unavailableTitle'),
        hint: t('taskDetail.unavailable'),
      });
    }
    if (phase === 'error') {
      return stateBody({
        kind: 'error',
        icon: 'alert-triangle',
        title: t('taskDetail.error'),
        hint: t('taskDetail.errorDetail', { detail: errorText || t('trace.unknownError') }),
        onRetry: () => {
          void load();
        },
      });
    }
    if (phase === 'empty' || !trace) {
      return stateBody({
        kind: 'empty',
        icon: 'info',
        title: t('taskDetail.emptyTitle'),
        hint: t('taskDetail.empty'),
      });
    }
    const grouped = groupTraceBySubagent(trace, { limit: DETAIL_SPAN_LIMIT });
    if (!grouped.main.length && !grouped.groups.length) {
      return stateBody({
        kind: 'empty',
        icon: 'info',
        title: t('taskDetail.emptyTitle'),
        hint: t('taskDetail.empty'),
      });
    }
    const lookup = new Map();
    for (const entry of grouped.main) lookup.set(stepKeyOf(entry.span, entry.index), { entry, group: null });
    for (const group of grouped.groups) {
      for (const entry of group.spans) lookup.set(stepKeyOf(entry.span, entry.index), { entry, group });
    }
    if (selectedKey && !lookup.has(selectedKey)) selectedKey = '';
    const selected = selectedKey ? lookup.get(selectedKey) : null;

    const left = el('div', { class: 'td-col td-col--left', attrs: { 'aria-label': t('taskDetail.steps') } });
    const leftHead = el(
      'div',
      { class: 'td-col__head' },
      el('span', { class: 'td-section-title', text: t('taskDetail.steps') }),
      el('span', { class: 'td-section-count', text: t('taskDetail.stepCount', { count: grouped.main.length + grouped.groups.reduce((n, g) => n + g.spans.length, 0) }) }),
    );
    left.append(leftHead);
    const scroll = el('div', { class: 'td-col__scroll' });
    left.append(scroll);

    if (!grouped.main.length && !grouped.groups.length) {
      left.append(
        el(
          'div',
          { class: 'td-col__empty' },
          el('span', { class: 'td-empty-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('info', 18)),
          el('span', { text: t('taskDetail.empty') }),
        ),
      );
    } else {
      if (grouped.main.length) {
        scroll.append(el('div', { class: 'td-subhead', text: t('taskDetail.mainSteps') }));
        const mainList = el('ol', { class: 'td-steps td-steps--main' });
        const ctx = {
          selectedKey,
          collapsed,
          onSelect: selectStep,
          onToggleGroup: toggleGroup,
        };
        for (const entry of grouped.main) mainList.append(stepNode(entry, ctx));
        scroll.append(mainList);
      }
      if (grouped.groups.length) {
        scroll.append(el('div', { class: 'td-subhead td-subhead--groups', text: t('taskDetail.subagents') }));
        const ctx = {
          selectedKey,
          collapsed,
          onSelect: selectStep,
          onToggleGroup: toggleGroup,
        };
        for (const group of grouped.groups) scroll.append(groupNode(group, ctx));
      }
    }

    const right = el('div', { class: 'td-col td-col--right' });
    const rightScroll = el('div', { class: 'td-col__scroll td-col__scroll--right' });
    right.append(rightScroll);
    if (selected) {
      rightScroll.append(detailNode(selected.entry.span, selected.group, trace, task));
    } else {
      rightScroll.append(summaryNode(trace, task, grouped));
    }

    return el('div', { class: 'td-body' }, left, right);
  }

  function render() {
    if (!open) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    let focusKey = '';
    if (active && panel.contains(active) && active.dataset && active.dataset.focusKey) {
      focusKey = String(active.dataset.focusKey);
    }
    clear(panel);
    panel.append(buildHeader(), buildBody());
    if (focusKey) {
      let next = null;
      try {
        next = [...panel.querySelectorAll('[data-focus-key]')]
          .find((node) => node.dataset && node.dataset.focusKey === focusKey) || null;
      } catch {
        next = null;
      }
      if (next && typeof next.focus === 'function') {
        try {
          next.focus();
        } catch {
          /* ignore */
        }
      }
    }
  }

  function focusInitial() {
    if (!open) return;
    let target = null;
    try {
      target = panel.querySelector('[data-focus-key="close"]');
    } catch {
      target = null;
    }
    if (target && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }

  function selectStep(key) {
    selectedKey = String(key || '');
    render();
    // The clicked step button is rebuilt; keep keyboard focus on it.
    let target = null;
    try {
      target = [...panel.querySelectorAll('[data-step-key]')]
        .find((node) => node.dataset && node.dataset.stepKey === selectedKey) || null;
    } catch {
      target = null;
    }
    if (target && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }

  function toggleGroup(groupId) {
    const id = String(groupId || '');
    if (!id) return;
    if (collapsed.has(id)) collapsed.delete(id);
    else collapsed.add(id);
    render();
    let target = null;
    try {
      target = [...panel.querySelectorAll('[data-group-id]')]
        .find((node) => node.dataset && node.dataset.groupId === id && node.classList && node.classList.contains('td-group__head')) || null;
    } catch {
      target = null;
    }
    if (target && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }

  function focusableNodes() {
    let nodes = [];
    try {
      nodes = [...panel.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      )];
    } catch {
      nodes = [];
    }
    return nodes.filter((node) => {
      if (!node || node.disabled === true) return false;
      if (node.hidden === true) return false;
      if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return false;
      return true;
    });
  }

  function onKeydown(event) {
    if (!open || !event) return;
    const key = String(event.key || '');
    if (key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      close();
      return;
    }
    if (key !== 'Tab') return;
    const items = focusableNodes();
    if (!items.length) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      try {
        panel.focus();
      } catch {
        /* ignore */
      }
      return;
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    let index = items.indexOf(active);
    if (typeof event.preventDefault === 'function') event.preventDefault();
    let next;
    if (index < 0) next = event.shiftKey ? items[items.length - 1] : items[0];
    else if (event.shiftKey) next = items[(index - 1 + items.length) % items.length];
    else next = items[(index + 1) % items.length];
    if (next && typeof next.focus === 'function') {
      try {
        next.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }

  function onSubagentEvent(event) {
    eventCount += 1;
    if (!subagentEventMatches(event, targetInfo())) return;
    scheduleRefresh();
  }

  function scheduleRefresh() {
    if (refreshTimer) return;
    const timer = setTimeout(() => {
      refreshTimer = null;
      if (!open) return;
      void load({ silent: true });
    }, REFRESH_DEBOUNCE_MS);
    refreshTimer = timer;
  }

  async function load({ silent = false } = {}) {
    const my = ++seq;
    if (!api || typeof api.getTaskTrace !== 'function') {
      phase = 'unavailable';
      trace = null;
      render();
      return;
    }
    if (!silent) {
      phase = 'loading';
      trace = null;
      errorText = '';
      selectedKey = '';
      collapsed = new Set();
      render();
    }
    try {
      const result = await api.getTaskTrace(taskId);
      if (my !== seq) return;
      const doc = unwrapTrace(result);
      if (!doc) {
        if (silent) return;
        trace = null;
        phase = 'empty';
        render();
        return;
      }
      trace = doc;
      phase = 'ready';
      errorText = '';
      render();
    } catch (error) {
      if (my !== seq) return;
      if (silent) return;
      trace = null;
      phase = 'error';
      errorText = errorDetail(error);
      render();
    }
  }

  function openDialog() {
    if (open) return Promise.resolve();
    open = true;
    openDialogs.add(dialogToken);
    previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
    root.setAttribute('aria-hidden', 'false');
    if (!mounted) {
      try {
        document.body.append(root);
        mounted = true;
      } catch {
        /* ignore */
      }
    }
    try {
      document.addEventListener('keydown', onKeydown);
    } catch {
      /* ignore */
    }
    if (!unsubscribeEvents) {
      unsubscribeEvents = subscribeSubagentEvents(onSubagentEvent);
    }
    eventCount = 0;
    const promise = load();
    try {
      focusInitial();
    } catch {
      /* ignore */
    }
    return promise;
  }

  function close() {
    if (!open) return;
    open = false;
    openDialogs.delete(dialogToken);
    seq += 1;
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    try {
      document.removeEventListener('keydown', onKeydown);
    } catch {
      /* ignore */
    }
    if (unsubscribeEvents) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    root.setAttribute('aria-hidden', 'true');
    if (root.parentNode) root.parentNode.removeChild(root);
    mounted = false;
    const focusTarget = previousFocus;
    previousFocus = null;
    if (focusTarget && focusTarget.isConnected !== false && typeof focusTarget.focus === 'function') {
      try {
        focusTarget.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    if (typeof opts.onClose === 'function') {
      try {
        opts.onClose();
      } catch {
        /* ignore */
      }
    }
  }

  function refresh() {
    if (!open) return Promise.resolve();
    return load({ silent: true });
  }

  function destroy() {
    close();
    unsubscribeEvents = null;
  }

  backdrop.addEventListener('click', () => close());

  return {
    el: root,
    panel,
    open: openDialog,
    close,
    refresh,
    destroy,
    isOpen: () => open,
    getPhase: () => phase,
    getTrace: () => trace,
    getSelectedKey: () => selectedKey,
    getEventCount: () => eventCount,
    subscribe: (listener) => subscribeSubagentEvents(listener),
  };
}

export default createTaskDetailDialog;
