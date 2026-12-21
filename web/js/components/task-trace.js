/* ==========================================================================
   MioAgent v88 — task trace panel (spans timeline + metrics + failure
   attribution), backed by GET /api/mirror/tasks/:id/trace.

   Zero-build ES module. Every string goes through el()/textContent — no HTML
   strings. Data is structured metadata only (see OBSERVABILITY.md): names,
   statuses, durations, error codes and whitelisted attrs.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';

const MAX_SPANS = 200;
const MAX_ATTR_VALUE = 140;
const MAX_NAME = 90;
const MAX_DEPTH = 8;

const STATUS_KEYS = {
  running: 'trace.status.running',
  ok: 'trace.status.ok',
  done: 'trace.status.done',
  success: 'trace.status.done',
  error: 'trace.status.error',
  failed: 'trace.status.error',
  cancelled: 'trace.status.cancelled',
  canceled: 'trace.status.cancelled',
  pending: 'trace.status.pending',
  queued: 'trace.status.queued',
};

const KIND_KEYS = {
  task: 'trace.kind.task',
  agent: 'trace.kind.agent',
  llm_turn: 'trace.kind.llm_turn',
  tool: 'trace.kind.tool',
  approval: 'trace.kind.approval',
  sandbox: 'trace.kind.sandbox',
  script: 'trace.kind.script',
  grader: 'trace.kind.grader',
};

const CATEGORY_KEYS = {
  budget: 'trace.category.budget',
  'policy-user': 'trace.category.policy_user',
  environment: 'trace.category.environment',
  grader: 'trace.category.grader',
  model: 'trace.category.model',
  tool: 'trace.category.tool',
  unknown: 'trace.category.unknown',
};

// Only whitelisted, structured attrs are surfaced. Order is display order.
const ATTR_KEYS = [
  ['tool', 'trace.attr.tool'],
  ['errorCode', 'trace.attr.errorCode'],
  ['taskErrorCode', 'trace.attr.taskErrorCode'],
  ['errorMessage', 'trace.attr.errorMessage'],
  ['decision', 'trace.attr.decision'],
  ['host', 'trace.attr.host'],
  ['phase', 'trace.attr.phase'],
  ['exitCode', 'trace.attr.exitCode'],
  ['language', 'trace.attr.language'],
  ['model', 'trace.attr.model'],
  ['score', 'trace.attr.score'],
  ['verdict', 'trace.attr.verdict'],
  ['failureReason', 'trace.attr.failureReason'],
  ['failureKind', 'trace.attr.failureKind'],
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
];

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export function finiteNumber(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return fallback;
}

export function timeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

export function clampText(value, max) {
  const text = String(value == null ? '' : value).trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export function attrText(value) {
  if (value === true) return t('trace.yes');
  if (value === false) return t('trace.no');
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'string') return clampText(value, MAX_ATTR_VALUE);
  return '';
}

/** Format a millisecond duration as ms (<1s) or s (>=1s). */
export function formatTraceDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return t('trace.duration.ms', { n: Math.round(n) });
  const seconds = n / 1000;
  let text;
  if (seconds >= 60) text = seconds.toFixed(0);
  else if (seconds >= 10) text = seconds.toFixed(1);
  else text = seconds.toFixed(2);
  text = text.replace(/\.0+$/, '').replace(/(\.\d*?[1-9])0+$/, '$1');
  return t('trace.duration.s', { n: text });
}

export function durationMsOf(span) {
  const direct = finiteNumber(span.durationMs, NaN);
  if (Number.isFinite(direct)) return direct;
  const start = timeMs(span.startedAt);
  const end = timeMs(span.endedAt);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start;
  return NaN;
}

export function statusKeyOf(value) {
  const key = String(value == null ? '' : value).trim().toLowerCase();
  return STATUS_KEYS[key] ? key : 'unknown';
}

export function statusLabel(value) {
  const key = statusKeyOf(value);
  return STATUS_KEYS[key] ? t(STATUS_KEYS[key]) : t('trace.unknown');
}

export function kindLabel(kind) {
  const key = String(kind == null ? '' : kind).trim().toLowerCase();
  if (!key) return '';
  return KIND_KEYS[key] ? t(KIND_KEYS[key]) : clampText(key, 24);
}

export function categoryLabel(category) {
  const key = String(category == null ? '' : category).trim().toLowerCase();
  return t(CATEGORY_KEYS[key] || CATEGORY_KEYS.unknown);
}

export function traceSpans(trace, limit = MAX_SPANS) {
  const raw = Array.isArray(trace.spans) ? trace.spans : [];
  const out = [];
  for (let index = 0; index < raw.length && out.length < limit; index += 1) {
    const span = asObject(raw[index]);
    if (span) out.push({ span, index });
  }
  return out;
}

/**
 * v92 (P2-2): the panel renders at most MAX_SPANS spans. The gateway returns
 * the full span list (up to its own 2000 cap) plus `metrics`, so use the raw
 * length / optional server total to tell the user how many spans exist instead
 * of silently dropping the rest. `totalKnown` is false when the server only
 * flags truncation without reporting a total.
 */
function spanSummary(trace) {
  const raw = Array.isArray(trace.spans) ? trace.spans : [];
  const rawTotal = raw.length;
  const serverTotal = finiteNumber(
    trace.totalSpans,
    finiteNumber(trace.spanCount, finiteNumber(trace.total, NaN)),
  );
  const shown = traceSpans(trace).length;
  const flagged = trace.truncated === true || trace.spansTruncated === true;
  const totalKnown = Number.isFinite(serverTotal) ? serverTotal >= rawTotal : rawTotal > shown;
  const total = Math.max(
    Number.isFinite(serverTotal) && serverTotal >= rawTotal ? serverTotal : rawTotal,
    shown,
  );
  return {
    total,
    shown,
    totalKnown,
    truncated: shown < total || flagged,
  };
}

export function sortSpans(entries) {
  return entries
    .map(({ span, index }) => ({ span, index, start: timeMs(span.startedAt) }))
    .sort((a, b) => {
      const aTime = Number.isFinite(a.start) ? a.start : Number.MAX_SAFE_INTEGER;
      const bTime = Number.isFinite(b.start) ? b.start : Number.MAX_SAFE_INTEGER;
      if (aTime !== bTime) return aTime - bTime;
      return a.index - b.index;
    });
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function firstPositiveInt(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return Math.trunc(n);
  }
  return 0;
}

/**
 * v103 — defensive adapter for subagent metadata on a trace span.
 *
 * Contract (SUBAGENT-TRACE.md): subagent spans carry `span.subagent =
 * {id, name, description, index}` and names like `subagent.start` /
 * `subagent.tool_call` / `subagent.tool_result` / `subagent.finish`. Main-flow
 * `subagent` tool-call spans have attrs.subagentName/description/promptPreview
 * but MUST stay in the main list, so flat attrs.subagentName alone never
 * classifies a span as a subagent step. Returns null for main-flow spans.
 */
export function subagentMetaOf(span) {
  const source = asObject(span);
  if (!source) return null;
  const attrs = asObject(source.attrs) || {};
  const nested = asObject(source.subagent);
  const nestedString = typeof source.subagent === 'string' ? source.subagent.trim() : '';
  const attrsNested = asObject(attrs.subagent);
  const attrsNestedString = typeof attrs.subagent === 'string' ? attrs.subagent.trim() : '';
  const spanName = String(source.name || '');
  const looksLikeSubagentSpan = /^subagent[._]/i.test(spanName);
  // The backend links main-flow `subagent`/`subagent_fork` tool_call and
  // tool_result spans to the child via attrs.subagentId (and attrs.subagentName
  // / description / promptPreview). Those spans MUST stay in the main list, so
  // only an explicit nested `subagent` reference or a `subagent.*` span name
  // classifies a span as a subagent step; flat attrs are read as metadata only
  // after that classification.
  const explicit = Boolean(nested || nestedString || attrsNested || attrsNestedString);
  if (!explicit && !looksLikeSubagentSpan) return null;
  const id = firstText(
    nested && nested.id, nested && nested.subagentId,
    attrsNested && attrsNested.id, attrsNested && attrsNested.subagentId,
    nestedString, attrsNestedString,
    source.subagentId, attrs.subagentId,
  );
  const name = firstText(
    nested && nested.name, nested && nested.subagentName,
    attrsNested && attrsNested.name, attrsNested && attrsNested.subagentName,
    source.subagentName, attrs.subagentName,
  );
  const description = firstText(
    nested && nested.description, nested && nested.desc,
    attrsNested && attrsNested.description, attrsNested && attrsNested.desc,
    source.subagentDescription, attrs.subagentDescription,
    looksLikeSubagentSpan || explicit ? attrs.description : '',
  );
  const index = firstPositiveInt(
    nested && nested.index, nested && nested.subagentIndex,
    attrsNested && attrsNested.index, attrsNested && attrsNested.subagentIndex,
    source.subagentIndex, attrs.subagentIndex,
  );
  return { id, name, description, index };
}

/**
 * v103 — split trace spans into the main flow timeline and per-subagent
 * groups. Pure and defensive: works with the SUBAGENT-TRACE.md contract and
 * older traces (no subagent fields) alike. Groups are ordered by their
 * 1-based index (missing indexes are filled in first-appearance order).
 *
 * @param {object|null} trace
 * @param {{limit?:number}} [options]
 * @returns {{main:Array<{span:object,index:number}>, groups:Array<{id:string,index:number,name:string,description:string,spans:Array<{span:object,index:number}>}>, truncated:boolean}}
 */
export function groupTraceBySubagent(trace, options = {}) {
  const source = asObject(trace) || {};
  const opts = asObject(options) || {};
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0
    ? Math.trunc(Number(opts.limit))
    : MAX_SPANS;
  const entries = traceSpans(source, limit);
  const totalRaw = Array.isArray(source.spans) ? source.spans.length : 0;
  const ownMeta = new Map();
  const metaBySpanId = new Map();
  const nameOnly = new Set();
  for (const entry of entries) {
    const meta = subagentMetaOf(entry.span);
    if (!meta) continue;
    if (!meta.id && !meta.name && !meta.index && !meta.description) {
      // Name looks like `subagent.*` but the span carries no group metadata:
      // let it inherit from its parent first, and only fall back to an
      // anonymous group when no ancestor identifies the subagent.
      nameOnly.add(entry);
      continue;
    }
    ownMeta.set(entry, meta);
    const spanId = String(entry.span.spanId || '');
    if (spanId && !metaBySpanId.has(spanId)) metaBySpanId.set(spanId, meta);
  }
  // Inherit through parentSpanId so a child span of a marked subagent span
  // (e.g. an inner tool span without its own `subagent` field) still lands in
  // the right group. Several passes handle unordered parent/child spans.
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;
    for (const entry of entries) {
      if (ownMeta.has(entry)) continue;
      let parentId = String(entry.span.parentSpanId || '');
      const seen = new Set();
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parentMeta = metaBySpanId.get(parentId);
        if (parentMeta) {
          ownMeta.set(entry, parentMeta);
          const spanId = String(entry.span.spanId || '');
          if (spanId && !metaBySpanId.has(spanId)) metaBySpanId.set(spanId, parentMeta);
          changed = true;
          break;
        }
        const parentEntry = entries.find((item) => String(item.span.spanId || '') === parentId);
        parentId = parentEntry ? String(parentEntry.span.parentSpanId || '') : '';
      }
    }
    if (!changed) break;
  }
  // Remaining name-only subagent spans form one anonymous group.
  for (const entry of nameOnly) {
    if (!ownMeta.has(entry)) ownMeta.set(entry, { id: '', name: '', description: '', index: 0 });
  }

  const main = [];
  const groups = [];
  const byKey = new Map();
  for (const entry of entries) {
    const meta = ownMeta.get(entry);
    if (!meta) {
      main.push(entry);
      continue;
    }
    const key = meta.id ? `id:${meta.id}` : meta.index ? `idx:${meta.index}` : 'unknown';
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        id: meta.id || '',
        indexHint: meta.index || 0,
        name: meta.name || '',
        description: meta.description || '',
        spans: [],
        order: groups.length,
      };
      byKey.set(key, group);
      groups.push(group);
    } else {
      if (!group.name && meta.name) group.name = meta.name;
      if (!group.description && meta.description) group.description = meta.description;
      if (!group.indexHint && meta.index) group.indexHint = meta.index;
    }
    group.spans.push(entry);
  }

  // Optional trace-level metadata (defensive: backend may expose a
  // `subagents: [{id,name,description,index}]` directory instead of / in
  // addition to per-span meta).
  const directory = Array.isArray(source.subagents) ? source.subagents : [];
  for (const raw of directory) {
    const item = asObject(raw);
    if (!item) continue;
    const id = firstText(item.id, item.subagentId);
    const index = firstPositiveInt(item.index, item.subagentIndex);
    const match = groups.find((group) => (id && group.id === id) || (index && group.indexHint === index));
    if (!match) continue;
    if (!match.name) match.name = firstText(item.name, item.subagentName);
    if (!match.description) match.description = firstText(item.description, item.desc);
    if (!match.indexHint && index) match.indexHint = index;
  }

  // Assign indexes: explicit (1-based) indexes win; groups without one get
  // the smallest unused positive index in first-appearance order. Duplicate
  // explicit indexes fall back to the same free-slot rule.
  const byFirstSeen = groups.slice().sort((a, b) => a.order - b.order);
  const used = new Set();
  for (const group of byFirstSeen) {
    if (group.indexHint > 0 && !used.has(group.indexHint)) {
      group.index = group.indexHint;
      used.add(group.indexHint);
    } else {
      group.index = 0;
    }
  }
  let nextIndex = 1;
  for (const group of byFirstSeen) {
    if (group.index > 0) continue;
    while (used.has(nextIndex)) nextIndex += 1;
    group.index = nextIndex;
    used.add(nextIndex);
  }
  groups.sort((a, b) => a.index - b.index || a.order - b.order);
  for (const group of groups) {
    if (!group.id) group.id = `subagent-${group.index}`;
    group.spans = sortSpans(group.spans);
    delete group.key;
    delete group.indexHint;
    delete group.order;
  }
  return { main: sortSpans(main), groups, truncated: limit < totalRaw };
}

function spanDepths(entries) {
  const byId = new Map();
  for (const entry of entries) {
    const id = String(entry.span.spanId || '');
    if (id && !byId.has(id)) byId.set(id, entry.span);
  }
  const cache = new Map();
  function depthOf(span, guard) {
    if (cache.has(span)) return cache.get(span);
    if (guard > 16) return 0;
    const parentId = String(span.parentSpanId || '');
    if (!parentId) return 0;
    const parent = byId.get(parentId);
    if (!parent) return 0;
    const depth = Math.min(MAX_DEPTH, 1 + depthOf(parent, guard + 1));
    cache.set(span, depth);
    return depth;
  }
  return (span) => depthOf(span, 0);
}

function closeButton(onClose) {
  if (typeof onClose !== 'function') return null;
  return el(
    'button',
    {
      class: 'task-trace__close',
      type: 'button',
      attrs: { 'aria-label': t('trace.close'), title: t('common.close') },
      on: { click: () => onClose() },
    },
    svgIcon('x', 14),
  );
}

function detailButton(onOpenDetail) {
  if (typeof onOpenDetail !== 'function') return null;
  const label = t('taskDetail.open');
  return el(
    'button',
    {
      class: 'task-trace__detail',
      type: 'button',
      attrs: { 'aria-label': label, title: label },
      on: { click: () => onOpenDetail() },
    },
    svgIcon('expand', 12),
    el('span', { text: label }),
  );
}

function headNode({ taskId, status, subtitle, onClose, onOpenDetail }) {
  const titleWrap = el(
    'div',
    { class: 'task-trace__head-main' },
    el('span', { class: 'task-trace__head-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('activity', 16)),
    el(
      'div',
      { class: 'task-trace__head-copy' },
      el(
        'div',
        { class: 'task-trace__head-top' },
        el('span', { class: 'task-trace__title', text: t('trace.title') }),
        status
          ? el('span', {
              class: 'task-trace__status',
              dataset: { status: statusKeyOf(status) },
              text: statusLabel(status),
            })
          : null,
      ),
      subtitle ? el('div', { class: 'task-trace__subtitle', text: subtitle, attrs: { title: subtitle } }) : null,
    ),
  );
  return el('header', { class: 'task-trace__head' }, titleWrap, detailButton(onOpenDetail), closeButton(onClose));
}

function metricNode(key, label, value, title) {
  return el(
    'div',
    { class: 'task-trace__metric', dataset: { metric: key } },
    el('span', { class: 'task-trace__metric-label', text: label }),
    el('span', {
      class: 'task-trace__metric-value',
      text: value,
      attrs: title ? { title } : undefined,
    }),
  );
}

function metricsSection(trace) {
  const metrics = asObject(trace.metrics) || {};
  const traceTokens = asObject(trace.tokens) || {};
  const metricTokens = asObject(metrics.tokens) || {};
  const inputTokens = finiteNumber(metricTokens.inputTokens, finiteNumber(traceTokens.inputTokens, 0));
  const outputTokens = finiteNumber(metricTokens.outputTokens, finiteNumber(traceTokens.outputTokens, 0));
  const totalTokens = finiteNumber(
    metrics.totalTokens,
    finiteNumber(metricTokens.totalTokens, finiteNumber(traceTokens.totalTokens, inputTokens + outputTokens)),
  );
  const llmTurns = finiteNumber(metrics.llmTurns, 0);
  const toolCalls = finiteNumber(metrics.toolCalls, 0);
  // v92 (P2-2): server metrics always win. Only when they are missing do we
  // derive fallbacks — and then from ALL raw spans, not just the first 200
  // rendered ones, so failures/duration are never silently undercounted.
  const rawSpans = (Array.isArray(trace.spans) ? trace.spans : [])
    .map((span) => asObject(span))
    .filter(Boolean);
  const spanErrors = rawSpans.filter((span) => String(span.status || '').toLowerCase() === 'error').length;
  const failures = finiteNumber(metrics.toolErrors, spanErrors);
  const fallbackDuration = rawSpans.reduce(
    (max, span) => Math.max(max, finiteNumber(durationMsOf(span), 0)),
    0,
  );
  const durationMs = finiteNumber(
    metrics.totalDurationMs,
    finiteNumber(trace.durationMs, fallbackDuration),
  );

  const tokensTitle = t('trace.tokensDetail', {
    input: inputTokens,
    output: outputTokens,
    total: totalTokens,
  });

  return el(
    'div',
    { class: 'task-trace__metrics-wrap' },
    el('div', { class: 'task-trace__section-title', text: t('trace.metrics.title') }),
    el(
      'div',
      { class: 'task-trace__metrics' },
      metricNode('llm-turns', t('trace.metrics.llmTurns'), String(llmTurns)),
      metricNode('tool-calls', t('trace.metrics.toolCalls'), String(toolCalls)),
      metricNode('failures', t('trace.metrics.failures'), String(failures)),
      metricNode('duration', t('trace.metrics.duration'), formatTraceDuration(durationMs) || '—'),
      metricNode('tokens', t('trace.metrics.tokens'), String(totalTokens), tokensTitle),
    ),
  );
}

function detailRow(label, value, { mono = false, code = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const node = code
    ? el('code', { class: 'task-trace__detail-value task-trace__detail-value--mono', text: value })
    : el('span', {
        class: `task-trace__detail-value${mono ? ' task-trace__detail-value--mono' : ''}`,
        text: value,
      });
  return el(
    'div',
    { class: 'task-trace__detail' },
    el('span', { class: 'task-trace__detail-label', text: label }),
    node,
  );
}

function failureSection(trace) {
  const attribution = asObject(trace.failureAttribution);
  const error = asObject(trace.error);
  if (!attribution && !error) return null;

  const rows = [];
  let evidenceErrorCode = '';
  if (attribution) {
    const category = String(attribution.category || 'unknown');
    rows.push(
      el(
        'div',
        { class: 'task-trace__detail' },
        el('span', { class: 'task-trace__detail-label', text: t('trace.failure.category') }),
        el('span', {
          class: 'task-trace__category',
          dataset: { category: category },
          text: categoryLabel(category),
        }),
      ),
    );
    if (attribution.stepIndex !== undefined && attribution.stepIndex !== null) {
      rows.push(detailRow(t('trace.failure.step'), String(attribution.stepIndex), { mono: true }));
    }
    if (attribution.spanId) {
      rows.push(detailRow(t('trace.failure.span'), String(attribution.spanId), { code: true }));
    }
    const evidence = asObject(attribution.evidence) || {};
    if (evidence.tool) rows.push(detailRow(t('trace.attr.tool'), String(evidence.tool), { code: true }));
    if (evidence.callId) rows.push(detailRow(t('trace.attr.callId'), String(evidence.callId), { code: true }));
    if (evidence.errorCode) {
      evidenceErrorCode = String(evidence.errorCode).trim();
      rows.push(detailRow(t('trace.attr.errorCode'), String(evidence.errorCode), { code: true }));
    }
    if (evidence.taskErrorCode) {
      rows.push(detailRow(t('trace.attr.taskErrorCode'), String(evidence.taskErrorCode), { code: true }));
    }
    const evidenceDuration = finiteNumber(evidence.durationMs, NaN);
    if (Number.isFinite(evidenceDuration)) {
      rows.push(detailRow(t('trace.metrics.duration'), formatTraceDuration(evidenceDuration)));
    }
  }
  if (error) {
    // v91 (F2): the attribution evidence and the task error often carry the
    // same code (e.g. ABORTED); show it once instead of duplicating the row.
    const errorCode = error.code ? String(error.code).trim() : '';
    if (
      errorCode
      && errorCode.toLowerCase() !== evidenceErrorCode.toLowerCase()
    ) {
      rows.push(detailRow(t('trace.error.code'), String(error.code), { code: true }));
    }
    if (error.message) {
      rows.push(detailRow(t('trace.error.message'), clampText(error.message, 200)));
    }
  }

  return el(
    'section',
    { class: 'task-trace__failure' },
    el(
      'div',
      { class: 'task-trace__section-title' },
      el('span', { class: 'task-trace__failure-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('alert-triangle', 14)),
      el('span', { text: t('trace.failure.title') }),
    ),
    el('div', { class: 'task-trace__details' }, rows),
  );
}

function attrsNode(span) {
  const attrs = asObject(span.attrs);
  if (!attrs) return null;
  const chips = [];
  for (const [key, labelKey] of ATTR_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(attrs, key)) continue;
    const text = attrText(attrs[key]);
    if (!text) continue;
    chips.push(
      el(
        'span',
        { class: 'task-trace__attr', dataset: { attr: key } },
        el('span', { class: 'task-trace__attr-key', text: t(labelKey) }),
        el('code', { class: 'task-trace__attr-value', text, attrs: { title: text } }),
      ),
    );
  }
  if (!chips.length) return null;
  return el('div', { class: 'task-trace__attrs' }, chips);
}

function spanNode({ span, depth, offsetMs }) {
  const rawName = clampText(span.name || '', MAX_NAME);
  const name = rawName || t('trace.span.unknown');
  const statusKey = statusKeyOf(span.status);
  const kind = kindLabel(span.kind);
  const durationMs = durationMsOf(span);
  const durationText = formatTraceDuration(durationMs);
  const offsetText = Number.isFinite(offsetMs) && offsetMs >= 0 ? `+${formatTraceDuration(offsetMs)}` : '';

  const meta = [];
  if (offsetText) meta.push(el('span', { class: 'task-trace__offset', text: offsetText }));
  if (durationText) meta.push(el('span', { class: 'task-trace__duration', text: durationText }));

  const main = el(
    'div',
    { class: 'task-trace__span-main' },
    el(
      'div',
      { class: 'task-trace__span-top' },
      el('span', { class: 'task-trace__span-name', text: name }),
      kind ? el('span', { class: 'task-trace__kind', text: kind }) : null,
      el('span', {
        class: 'task-trace__span-status',
        dataset: { status: statusKey },
        text: statusLabel(span.status),
      }),
    ),
    attrsNode(span),
    meta.length ? el('div', { class: 'task-trace__span-meta' }, meta) : null,
  );

  return el(
    'li',
    {
      class: 'task-trace__span',
      dataset: {
        status: statusKey,
        depth: String(depth),
        spanId: String(span.spanId || ''),
      },
    },
    el('span', { class: 'task-trace__span-dot', attrs: { 'aria-hidden': 'true' } }),
    main,
  );
}

function spansSection(trace, spans, summary = {}) {
  const total = Math.max(Number(summary.total) || 0, spans.length);
  const totalKnown = summary.totalKnown !== false;
  const truncated = Boolean(summary.truncated) || total > spans.length;
  const shown = spans.length;
  const countText = () => {
    if (!truncated) return t('trace.spans.count', { count: shown });
    return totalKnown
      ? t('trace.spans.countTruncated', { shown, total })
      : t('trace.spans.countTruncatedUnknown', { shown });
  };
  const countNode = el('span', { class: 'task-trace__section-count', text: countText() });
  const title = el(
    'div',
    { class: 'task-trace__section-title' },
    el('span', { text: t('trace.spans.title') }),
    shown ? countNode : null,
  );
  if (!spans.length) {
    return el(
      'div',
      { class: 'task-trace__spans-wrap' },
      title,
      el(
        'div',
        { class: 'task-trace__empty' },
        el('span', { class: 'task-trace__empty-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('info', 16)),
        el('span', { class: 'task-trace__empty-text', text: t('trace.empty') }),
      ),
    );
  }

  const traceStart = timeMs(trace.startedAt);
  const list = el('ol', { class: 'task-trace__spans' });
  const appendEntries = (entries, depthFor) => {
    for (const entry of entries) {
      const start = timeMs(entry.span.startedAt);
      const offsetMs =
        Number.isFinite(traceStart) && Number.isFinite(start) && start >= traceStart ? start - traceStart : NaN;
      list.append(spanNode({ span: entry.span, depth: depthFor(entry.span), offsetMs }));
    }
  };
  const sorted = sortSpans(spans);
  appendEntries(sorted, spanDepths(sorted));
  const wrap = el('div', { class: 'task-trace__spans-wrap' }, title, list);

  if (truncated) {
    const hintText = totalKnown
      ? t('trace.spans.truncatedHint', { shown, total })
      : t('trace.spans.truncatedUnknownHint', { shown });
    const hint = el(
      'div',
      { class: 'task-trace__truncated', attrs: { role: 'status' } },
      el('span', { class: 'task-trace__truncated-text', text: hintText }),
    );
    const allEntries = traceSpans(trace, Infinity);
    if (allEntries.length > shown) {
      const expand = el(
        'button',
        { class: 'task-trace__expand', type: 'button' },
        el('span', { text: t('trace.spans.showAll') }),
      );
      expand.addEventListener('click', () => {
        const allSorted = sortSpans(allEntries);
        clear(list);
        appendEntries(allSorted, spanDepths(allSorted));
        countNode.textContent = t('trace.spans.count', { count: allSorted.length });
        if (hint.parentNode) hint.parentNode.removeChild(hint);
      });
      hint.append(expand);
    }
    wrap.append(hint);
  }
  return wrap;
}

function stateNode({ kind, icon, title, hint, onRetry, onClose, taskId }) {
  const body = el(
    'div',
    { class: `task-trace__state task-trace__state--${kind}`, attrs: { role: 'status' } },
    el(
      'span',
      { class: 'task-trace__state-icon', attrs: { 'aria-hidden': 'true' } },
      svgIcon(icon, 18),
    ),
    el(
      'div',
      { class: 'task-trace__state-copy' },
      el('div', { class: 'task-trace__state-title', text: title }),
      hint ? el('div', { class: 'task-trace__state-hint', text: hint }) : null,
    ),
  );
  if (typeof onRetry === 'function') {
    body.append(
      el(
        'button',
        { class: 'task-trace__retry', type: 'button', on: { click: () => onRetry() } },
        svgIcon('refresh', 12),
        el('span', { text: t('common.retry') }),
      ),
    );
  }
  return el(
    'section',
    {
      class: `task-trace task-trace--${kind}`,
      attrs: { 'aria-label': t('trace.title'), 'data-task-id': String(taskId || '') },
    },
    headNode({ taskId, onClose }),
    body,
  );
}

/**
 * Pure renderer: build the trace panel for a loaded trace document.
 * @param {object|null} trace
 * @param {{taskId?:string,onClose?:Function}} [options]
 * @returns {HTMLElement}
 */
export function renderTaskTrace(trace, options = {}) {
  const opts = asObject(options) || {};
  const source = asObject(trace);
  if (!source) {
    return stateNode({
      kind: 'empty',
      icon: 'info',
      title: t('trace.emptyTitle'),
      hint: t('trace.empty'),
      onClose: opts.onClose,
      taskId: opts.taskId,
    });
  }
  const taskId = String(source.taskId || opts.taskId || '');
  const status = source.status ? String(source.status) : '';
  const spans = traceSpans(source);
  const summary = spanSummary(source);
  const subtitleParts = [taskId, source.taskTraceId ? String(source.taskTraceId) : ''].filter(Boolean);

  const body = el('div', { class: 'task-trace__body' });
  body.append(metricsSection(source));
  const failure = failureSection(source);
  if (failure) body.append(failure);
  body.append(spansSection(source, spans, summary));

  return el(
    'section',
    {
      class: 'task-trace',
      attrs: {
        'aria-label': t('trace.title'),
        'data-task-id': taskId,
        'data-status': statusKeyOf(status),
      },
    },
    headNode({
      taskId,
      status,
      subtitle: subtitleParts.join(' · '),
      onClose: opts.onClose,
      onOpenDetail: typeof opts.onOpenDetail === 'function' ? () => opts.onOpenDetail(taskId) : null,
    }),
    body,
  );
}

export function unwrapTrace(result) {
  const obj = asObject(result);
  if (!obj) return null;
  if (obj.ok === false) return null;
  if (asObject(obj.trace)) return obj.trace;
  if (asObject(obj.item)) return obj.item;
  if (
    Array.isArray(obj.spans) ||
    asObject(obj.metrics) ||
    asObject(obj.failureAttribution) ||
    typeof obj.taskId === 'string'
  ) {
    return obj;
  }
  return null;
}

export function errorDetail(error) {
  if (error && typeof error === 'object') {
    const message = typeof error.message === 'string' && error.message ? error.message : '';
    const code = typeof error.code === 'string' && error.code && !message.includes(error.code) ? error.code : '';
    const text = [message, code].filter(Boolean).join(' · ');
    if (text) return clampText(text, 160);
  }
  return t('trace.unknownError');
}

/**
 * Stateful trace panel: handles loading / error (retry) / empty / unavailable
 * and swaps to the rendered timeline once `api.getTaskTrace(taskId)` resolves.
 *
 * @param {{getTaskTrace?:Function}|null} api
 * @param {{taskId:string,onClose?:Function}} [options]
 * @returns {{el:HTMLElement,load:Function,retry:Function,destroy:Function}}
 */
export function createTaskTracePanel(api, options = {}) {
  const opts = asObject(options) || {};
  const taskId = String(opts.taskId || '');
  const host = el('div', { class: 'task-trace-host', dataset: { taskId } });
  let phase = 'loading';
  let trace = null;
  let errorText = '';
  let seq = 0;

  function render() {
    // v93 (P2-6): loading -> ready/error re-renders replace the close button.
    // If focus was on that button, move it to the new one so keyboard users
    // are not dropped back to <body> when getTaskTrace resolves.
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const refocusClose = Boolean(
      active &&
        typeof host.contains === 'function' &&
        host.contains(active) &&
        active.classList &&
        typeof active.classList.contains === 'function' &&
        active.classList.contains('task-trace__close'),
    );
    const restoreCloseFocus = () => {
      if (!refocusClose) return;
      let button = null;
      try {
        button = host.querySelector('.task-trace__close');
      } catch {
        button = null;
      }
      if (button && typeof button.focus === 'function') {
        try {
          button.focus();
        } catch {
          /* ignore */
        }
      }
    };
    clear(host);
    if (phase === 'ready' && trace) {
      host.append(renderTaskTrace(trace, {
        taskId,
        onClose: opts.onClose,
        onOpenDetail: opts.onOpenDetail,
      }));
      restoreCloseFocus();
      return;
    }
    if (phase === 'loading') {
      host.append(
        stateNode({
          kind: 'loading',
          icon: 'clock',
          title: t('trace.loading'),
          onClose: opts.onClose,
          taskId,
        }),
      );
      restoreCloseFocus();
      return;
    }
    if (phase === 'error') {
      host.append(
        stateNode({
          kind: 'error',
          icon: 'alert-triangle',
          title: t('trace.error'),
          hint: t('trace.errorDetail', { detail: errorText || t('trace.unknownError') }),
          onRetry: retry,
          onClose: opts.onClose,
          taskId,
        }),
      );
      restoreCloseFocus();
      return;
    }
    if (phase === 'unavailable') {
      host.append(
        stateNode({
          kind: 'unavailable',
          icon: 'info',
          title: t('trace.unavailableTitle'),
          hint: t('trace.unavailable'),
          onClose: opts.onClose,
          taskId,
        }),
      );
      restoreCloseFocus();
      return;
    }
    host.append(
      stateNode({
        kind: 'empty',
        icon: 'info',
        title: t('trace.emptyTitle'),
        hint: t('trace.empty'),
        onClose: opts.onClose,
        taskId,
      }),
    );
    restoreCloseFocus();
  }

  async function load() {
    const my = ++seq;
    if (!api || typeof api.getTaskTrace !== 'function') {
      phase = 'unavailable';
      render();
      return;
    }
    phase = 'loading';
    trace = null;
    errorText = '';
    render();
    try {
      const result = await api.getTaskTrace(taskId);
      if (my !== seq) return;
      const doc = unwrapTrace(result);
      if (!doc) {
        phase = 'empty';
        trace = null;
        render();
        return;
      }
      trace = doc;
      phase = 'ready';
      render();
    } catch (error) {
      if (my !== seq) return;
      trace = null;
      phase = 'error';
      errorText = errorDetail(error);
      render();
    }
  }

  function retry() {
    void load();
  }

  // v103 — silent refresh used by realtime subagent events: while the panel
  // is already showing a trace, refetch and swap the rendered timeline
  // without flashing the loading state. A failure keeps the current view.
  async function refresh() {
    if (phase !== 'ready' || !trace) return;
    if (!api || typeof api.getTaskTrace !== 'function') return;
    const my = ++seq;
    try {
      const result = await api.getTaskTrace(taskId);
      if (my !== seq) return;
      const doc = unwrapTrace(result);
      if (!doc) return;
      trace = doc;
      render();
    } catch {
      /* keep the previous trace on a transient refresh failure */
    }
  }

  function destroy() {
    seq += 1;
  }

  render();
  return { el: host, load, retry, refresh, destroy };
}

export default createTaskTracePanel;
