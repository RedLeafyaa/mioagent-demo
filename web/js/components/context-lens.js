/* ==========================================================================
   MioAgent v5.1 — context lens (本次上下文透视)
   Shows what the gateway is about to inject ("将注入") or did inject
   ("已注入") for one task: identity/soul, memory, custom instructions,
   skills, knowledge hits (with source titles), attachments, the time
   budget and the browser policy. Every section can be expanded; togglable
   sections can be switched off for the next send only.

   Data sources (all optional, safe when the host has not wired them yet):
     - state.contextPreview / state.preview / state.context / state.sections
       shaped like POST /api/mirror/context/preview
       { ok, sections:[{id,title,chars,limit,text,togglable,injected,reason,
       truncated}], totals:{maxChars,usedChars,hintChars,overBudget,omitted},
       notWired:[{id,title,message}] }
     - state.contextByTask[taskId] / state.taskContext (WS context.applied)
     - ctx.api.previewContext(body) or ctx.api.getContextPreview(convId, opts)
     - ctx.api.getMemory() / listSkills() / getIdentity() as a fallback
     - plain state fields (identity/memory/skills/knowledge/attachments/
       timeBudget/browserPolicy/...) when no API is available
     - toggles: localStorage + ctx.actions.saveContextOverrides?.(overrides, meta)

   Zero-build ES module. DOM is built with el()/textContent only — no
   innerHTML, no eval. Styling lives in web/css/v51-context.css and uses the
   v35-skin token layer.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';

const LOCAL_PREFIX = 'mioagent.contextLens.overrides.v1';
const DISPLAY_TEXT_LIMIT = 2000;
const DEFAULT_MAX_CHARS = 6000;

let uidCounter = 0;

const KNOWN = {
  compaction: { get label() { return t('context.section.compaction'); }, icon: 'layers', togglable: true },
  plan: { get label() { return t('context.section.plan'); }, icon: 'list', togglable: false },
  planDraft: { get label() { return t('context.section.planDraft'); }, icon: 'list', togglable: false },
  identity: { get label() { return t('context.section.identity'); }, icon: 'user', togglable: true },
  memory: { get label() { return t('context.section.memory'); }, icon: 'fingerprint', togglable: true },
  instructions: { get label() { return t('context.section.instructions'); }, icon: 'sliders', togglable: true },
  skills: { get label() { return t('context.section.skills'); }, icon: 'sparkles', togglable: true },
  knowledge: { get label() { return t('context.section.knowledge'); }, icon: 'search', togglable: true },
  notes: { get label() { return t('context.section.notes'); }, icon: 'globe', togglable: true },
  preferences: { get label() { return t('context.section.preferences'); }, icon: 'sliders', togglable: true },
  attachments: { get label() { return t('context.section.attachments'); }, icon: 'paperclip', togglable: false },
  goals: { get label() { return t('context.section.goals'); }, icon: 'target', togglable: true },
  budget: { get label() { return t('context.section.budget'); }, icon: 'clock', togglable: false, kind: 'info' },
  hint: { get label() { return t('context.section.hint'); }, icon: 'globe', togglable: false },
};

/* Compact (lowercase, separators stripped) aliases → canonical section id. */
const ID_ALIASES = {
  identity: 'identity',
  persona: 'identity',
  soul: 'identity',
  name: 'identity',
  agentname: 'identity',
  profile: 'identity',
  身份: 'identity',
  身份人设: 'identity',
  人设: 'identity',
  memory: 'memory',
  memories: 'memory',
  usermemory: 'memory',
  使用者记忆: 'memory',
  记忆: 'memory',
  instructions: 'instructions',
  instruction: 'instructions',
  custominstructions: 'instructions',
  custom: 'instructions',
  directives: 'instructions',
  自定义指令: 'instructions',
  自訂指令: 'instructions',
  skills: 'skills',
  skill: 'skills',
  技能: 'skills',
  knowledge: 'knowledge',
  knowledgehits: 'knowledge',
  related: 'knowledge',
  references: 'knowledge',
  retrieval: 'knowledge',
  docs: 'knowledge',
  相关资料: 'knowledge',
  资料: 'knowledge',
  notes: 'notes',
  sitenotes: 'notes',
  siteexperience: 'notes',
  站点经验: 'notes',
  preferences: 'preferences',
  preference: 'preferences',
  preferencehints: 'preferences',
  feedback: 'preferences',
  偏好参考: 'preferences',
  attachments: 'attachments',
  attachment: 'attachments',
  files: 'attachments',
  uploads: 'attachments',
  附件: 'attachments',
  budget: 'budget',
  timebudget: 'budget',
  time: 'budget',
  timeout: 'budget',
  时间预算: 'budget',
  hint: 'hint',
  browser: 'hint',
  browserpolicy: 'hint',
  policy: 'hint',
  浏览器策略: 'hint',
  compaction: 'compaction',
  compactionsummary: 'compaction',
  compact: 'compaction',
  上下文压缩摘要: 'compaction',
  plan: 'plan',
  执行计划指令: 'plan',
  plandraft: 'planDraft',
  计划草稿: 'planDraft',
  goals: 'goals',
  goal: 'goals',
  目标: 'goals',
};

const REQUIRED_IDS = ['identity', 'memory', 'instructions', 'skills', 'knowledge', 'attachments', 'budget', 'hint'];

const RANK = {
  compaction: 10,
  plan: 20,
  planDraft: 25,
  identity: 30,
  memory: 40,
  instructions: 50,
  skills: 60,
  knowledge: 70,
  notes: 72,
  preferences: 75,
  attachments: 80,
  goals: 85,
  budget: 90,
  hint: 100,
};

const COUNT_UNITS = {
  memory: 'context.unit.memory',
  skills: 'context.unit.skills',
  knowledge: 'context.unit.knowledge',
  attachments: 'context.unit.attachments',
  goals: 'context.unit.goals',
};

const PARSABLE_IDS = new Set(['memory', 'skills', 'knowledge', 'attachments', 'goals']);

/* --------------------------------------------------------------------------
   small pure helpers
   -------------------------------------------------------------------------- */

function textValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function firstText(...values) {
  for (const value of values) {
    const text = textValue(value);
    if (text) return text;
  }
  return '';
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clampText(text, max) {
  const source = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (source.length <= max) return source;
  return `${source.slice(0, Math.max(0, max - 1))}…`;
}

function normalizeId(raw) {
  const rawText = String(raw == null ? '' : raw).trim();
  if (!rawText) return '';
  const compact = rawText.toLowerCase().replace(/[\s_-]+/g, '');
  return ID_ALIASES[compact] || rawText;
}

function rankOf(id) {
  return Object.prototype.hasOwnProperty.call(RANK, id) ? RANK[id] : 110;
}

function errorText(error) {
  if (!error) return t('common.unknownError');
  if (typeof error === 'string') return error.slice(0, 240);
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : null;
  const message = error.message || (payload && (payload.message || payload.error)) || error.error || error.code;
  return String(message || error).slice(0, 240);
}

function formatBytes(bytes) {
  const n = numberOrNull(bytes);
  if (n == null || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1000) return t('duration.ms', { n: Math.round(n) });
  const totalSec = Math.round(n / 1000);
  if (totalSec < 60) return t('duration.sec', { n: totalSec });
  const minutes = Math.floor(totalSec / 60);
  const restSec = totalSec % 60;
  if (minutes < 60) {
    return restSec
      ? t('duration.minSec', { n: minutes, s: restSec })
      : t('duration.min', { n: minutes });
  }
  const hours = Math.floor(minutes / 60);
  const restMin = minutes % 60;
  return restMin
    ? t('duration.hourMin', { n: hours, m: restMin })
    : t('duration.hour', { n: hours });
}

/** Accept ms / seconds / a label / an object; return a short readable string. */
function formatBudget(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '';
    if (/^\d+(\.\d+)?$/.test(trimmed)) return formatBudget(Number(trimmed));
    return trimmed;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return '';
    // Bare numbers < 1000 are far more likely to be seconds than milliseconds.
    return formatDuration(value >= 1000 ? value : value * 1000);
  }
  if (typeof value === 'object') {
    const direct = firstText(value.label, value.text, value.summary, value.display);
    if (direct) return direct;
    const ms = numberOrNull(value.ms ?? value.timeoutMs ?? value.timeBudgetMs ?? value.milliseconds);
    if (ms != null) return formatDuration(ms);
    const seconds = numberOrNull(value.seconds ?? value.timeBudgetSeconds ?? value.timeoutSeconds);
    if (seconds != null) return formatDuration(seconds * 1000);
    const minutes = numberOrNull(value.minutes ?? value.timeBudgetMinutes);
    if (minutes != null) return formatDuration(minutes * 60000);
    return describeValue(value);
  }
  return '';
}

/** Turn an arbitrary policy / hint value into safe, human-readable text. */
function describeValue(value, depth = 0) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'function') return '';
  if (depth > 2) return '';
  if (Array.isArray(value)) {
    return value.map((entry) => describeValue(entry, depth + 1)).filter(Boolean).join('\n');
  }
  if (typeof value === 'object') {
    for (const key of ['summary', 'label', 'text', 'title', 'content', 'description']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key];
    }
    const lines = [];
    for (const [key, entry] of Object.entries(value)) {
      if (entry == null || entry === '' || typeof entry === 'function') continue;
      const described = describeValue(entry, depth + 1);
      if (!described) continue;
      lines.push(`${key}: ${Array.isArray(entry) ? described.replace(/\n/g, '、') : described.replace(/\n/g, ' ')}`);
    }
    return lines.join('\n');
  }
  return '';
}

function computeChars(text, items) {
  if (text) return text.length;
  return items.reduce((sum, item) => sum + String(item.title || '').length + String(item.text || '').length, 0);
}

/* --------------------------------------------------------------------------
   item normalisation
   -------------------------------------------------------------------------- */

function normalizeItem(raw, sectionId) {
  if (raw == null) return null;
  if (typeof raw === 'string' || typeof raw === 'number') {
    const text = String(raw).trim();
    if (!text) return null;
    return { title: sectionId === 'attachments' ? text : '', text: sectionId === 'attachments' ? '' : text, meta: '' };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;

  const metaParts = [];
  let title = '';
  let text = '';

  if (sectionId === 'knowledge') {
    title = firstText(raw.sourceTitle, raw.title, raw.source, raw.name, raw.sourceName);
    text = firstText(raw.snippet, raw.text, raw.excerpt, raw.content, raw.summary, raw.description);
    const sourceType = firstText(raw.sourceType, raw.type, raw.kind);
    if (sourceType) metaParts.push(sourceType);
    if (raw.sourceId != null && raw.sourceId !== '') {
      metaParts.push(t('context.meta.source', { id: String(raw.sourceId) }));
    }
    if (raw.url) metaParts.push(String(raw.url));
    if (raw.score != null && Number.isFinite(Number(raw.score))) {
      metaParts.push(t('context.meta.relevance', { score: Number(raw.score).toFixed(2) }));
    }
  } else if (sectionId === 'memory') {
    title = firstText(raw.title, raw.name, raw.label);
    text = firstText(raw.text, raw.content, raw.value, raw.memory);
  } else if (sectionId === 'skills') {
    title = firstText(raw.name, raw.title, raw.label, raw.skill);
    const description = firstText(raw.description, raw.summary);
    const instructions = firstText(raw.instructions, raw.instruction, raw.content, raw.text, raw.prompt);
    text = [
      description,
      instructions ? t('context.meta.instructions', { text: instructions }) : '',
    ].filter(Boolean).join('\n');
    if (!text) text = firstText(raw.value);
  } else if (sectionId === 'attachments') {
    title = firstText(raw.name, raw.filename, raw.title, raw.path, raw.relPath);
    text = firstText(raw.text, raw.description, raw.summary);
    const kind = firstText(raw.kind, raw.type, raw.mimeType);
    const size = raw.size != null ? formatBytes(raw.size) : '';
    if (kind) metaParts.push(kind);
    if (size) metaParts.push(size);
  } else {
    title = firstText(raw.title, raw.name, raw.label, raw.sourceTitle, raw.source, raw.path, raw.relPath);
    text = firstText(raw.text, raw.content, raw.snippet, raw.description, raw.summary, raw.value);
    const type = firstText(raw.sourceType, raw.type, raw.kind);
    if (type) metaParts.push(type);
  }

  if (!title && !text) {
    const described = describeValue(raw);
    const [first, ...rest] = described.split('\n');
    title = first || t('context.item.untitled');
    text = rest.join('\n');
  }
  if (!title) title = sectionId === 'memory' ? '' : t('context.item.untitled');
  return { title: String(title || ''), text: String(text || ''), meta: metaParts.join(' · ') };
}

/** Best-effort structured view for preview sections that only return text. */
function parseTextItems(sectionId, text) {
  const source = typeof text === 'string' ? text : '';
  if (!source) return [];

  if (sectionId === 'knowledge') {
    const hits = [];
    const hitPattern = /^-\s*\(sourceId=([^)]+)\)\s*《([^》]*)》\s*(?:\[([^\]]*)\])?\s*[：:]\s*(.*)$/;
    for (const line of source.split(/\r?\n/)) {
      const match = hitPattern.exec(line.trim());
      if (!match) continue;
      const meta = [
        match[3] || '',
        t('context.meta.source', { id: match[1] }),
      ].filter(Boolean).join(' · ');
      hits.push({
        title: match[2] || t('context.item.untitledMaterial'),
        text: match[4] || '',
        meta,
      });
    }
    return hits;
  }

  if (sectionId === 'skills') {
    const items = [];
    for (const line of source.split(/\r?\n/)) {
      if (/^-\s+\S/.test(line)) {
        const body = line.replace(/^-\s+/, '');
        const index = body.search(/[：:]/);
        const title = index > 0 ? body.slice(0, index).trim() : body.trim();
        const itemText = index > 0 ? body.slice(index + 1).trim() : '';
        items.push({ title: title || t('context.section.skills'), text: itemText, meta: '' });
      } else if (items.length && /^\s+指令[：:]/.test(line)) {
        const previous = items[items.length - 1];
        previous.text = [previous.text, line.trim()].filter(Boolean).join('\n');
      }
    }
    return items;
  }

  if (sectionId === 'memory' || sectionId === 'attachments' || sectionId === 'goals') {
    const items = [];
    for (const line of source.split(/\r?\n/)) {
      const match = /^-\s+(.+)$/.exec(line);
      if (!match) continue;
      const body = match[1].trim();
      if (sectionId === 'attachments') items.push({ title: body, text: '', meta: '' });
      else items.push({ title: '', text: body, meta: '' });
    }
    return items;
  }
  return [];
}

/* --------------------------------------------------------------------------
   section normalisation
   -------------------------------------------------------------------------- */

function placeholderFor(id) {
  const meta = KNOWN[id] || {};
  if (id === 'budget') {
    return {
      id,
      title: meta.label || t('context.section.budget'),
      text: '',
      togglable: false,
      kind: 'info',
      configured: false,
      reason: 'unset',
      injected: false,
    };
  }
  return {
    id,
    title: meta.label || t('context.title.fallback'),
    text: '',
    togglable: meta.togglable === true,
    count: Object.prototype.hasOwnProperty.call(COUNT_UNITS, id) ? 0 : undefined,
    reason: 'empty',
    injected: false,
  };
}

function normalizeSection(raw, index, opts = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawId = firstText(src.id, src.key, src.type, src.name) || `section-${index}`;
  const id = normalizeId(rawId) || `section-${index}`;
  const meta = KNOWN[id] || {};
  const title = firstText(src.title, src.label, meta.label) || rawId || t('context.title.fallback');

  let items = [];
  let hadExplicitList = false;
  for (const key of ['items', 'hits', 'entries', 'memories', 'skills', 'attachments', 'files', 'docs', 'results', 'sources']) {
    if (Array.isArray(src[key])) {
      hadExplicitList = true;
      items = src[key].map((entry) => normalizeItem(entry, id)).filter(Boolean);
      if (items.length) break;
    }
  }

  let text = '';
  for (const value of [src.text, src.content, src.summary]) {
    if (typeof value === 'string' && value.trim()) {
      text = value;
      break;
    }
  }

  let parsedFromText = false;
  if (!items.length && text && PARSABLE_IDS.has(id)) {
    const parsed = parseTextItems(id, text);
    if (parsed.length) {
      items = parsed;
      parsedFromText = true;
    }
  }

  const reasonRaw = typeof src.reason === 'string' ? src.reason : '';
  const notWired = src.notWired === true || src.not_wired === true || reasonRaw === 'not_wired' || reasonRaw === 'notWired';
  const kind = meta.kind === 'info' || src.kind === 'info' ? 'info' : 'context';
  const togglable = src.togglable != null
    ? Boolean(src.togglable)
    : meta.togglable === true;

  const overrideOff = !opts.readOnly && togglable && Boolean(opts.overrides) && opts.overrides[id] === false;

  let enabled;
  if (notWired) enabled = false;
  else if (src.enabled != null) enabled = Boolean(src.enabled);
  else if (reasonRaw === 'disabled') enabled = false;
  else enabled = true;
  if (overrideOff) enabled = false;

  // Disabled by the server / global setting rather than by a local toggle:
  // keep the switch off but non-interactive instead of letting clicks no-op.
  const lockedOff = !notWired && !overrideOff && togglable && enabled === false;

  const hasContent = Boolean(text.trim())
    || items.length > 0
    || src.hasContent === true
    || (kind === 'info' && (src.configured === true || (numberOrNull(src.chars) || 0) > 0));

  let injected;
  if (src.injected != null) injected = Boolean(src.injected);
  else if (notWired || overrideOff || !enabled) injected = false;
  else if (reasonRaw === 'disabled' || reasonRaw === 'empty' || reasonRaw === 'omitted' || reasonRaw === 'error') injected = false;
  else injected = hasContent;
  if (overrideOff || notWired) injected = false;
  if (overrideOff || reasonRaw === 'disabled') injected = false;

  let reason = reasonRaw;
  if (notWired) reason = 'not_wired';
  else if (overrideOff) reason = 'disabled';
  else if (!reason && !hasContent) reason = kind === 'info' ? 'unset' : 'empty';

  const charsRaw = numberOrNull(src.chars);
  let chars = charsRaw != null ? charsRaw : numberOrNull(src.length);
  if (chars == null) chars = computeChars(text, items);

  const limit = numberOrNull(src.limit);
  const countRaw = numberOrNull(src.count);
  let count = countRaw;
  if (count == null && hadExplicitList) count = items.length;
  if (count == null && parsedFromText) count = items.length;

  const configured = kind === 'info' ? (src.configured != null ? Boolean(src.configured) : hasContent) : undefined;

  return {
    id,
    title: String(title),
    chars: Math.max(0, Math.round(chars)),
    limit,
    text: String(text || ''),
    items,
    count,
    hasContent,
    togglable,
    enabled,
    lockedOff,
    injected,
    reason,
    notWired,
    truncated: src.truncated === true,
    omitted: src.omitted === true || reasonRaw === 'omitted',
    kind,
    configured,
    parsedFromText,
    sourceOrder: index,
  };
}

function mergeSections(a, b) {
  const merged = { ...a };
  if (!merged.text && b.text) merged.text = b.text;
  if (b.items && b.items.length) merged.items = [...(merged.items || []), ...b.items];
  merged.chars = Math.max(merged.chars || 0, b.chars || 0);
  if (merged.count == null) merged.count = b.count;
  merged.hasContent = merged.hasContent || b.hasContent;
  merged.injected = merged.injected || b.injected;
  merged.togglable = merged.togglable || b.togglable;
  merged.truncated = merged.truncated || b.truncated;
  merged.omitted = merged.omitted || b.omitted;
  if (b.enabled === false && merged.enabled !== false) {
    merged.enabled = false;
    merged.reason = b.reason || 'disabled';
  }
  if (merged.reason === 'empty' && b.reason && b.reason !== 'empty') merged.reason = b.reason;
  if (merged.configured !== true && b.configured === true) merged.configured = true;
  if (merged.parsedFromText && b.text && !merged.text) merged.parsedFromText = b.parsedFromText;
  return merged;
}

/** If the gateway folds the time budget into the fixed hint, surface it too. */
function enrichBudgetFromHint(sections) {
  const budget = sections.find((section) => section.id === 'budget');
  const hint = sections.find((section) => section.id === 'hint');
  if (!budget || budget.hasContent || !hint || !hint.text) return;
  const match = /\[时间预算\]\s*\n?([\s\S]*?)(?=\n\[|$)/.exec(hint.text);
  if (!match || !match[1].trim()) return;
  budget.text = match[0].trim();
  budget.chars = budget.text.length;
  budget.hasContent = true;
  budget.injected = true;
  budget.configured = true;
  budget.reason = 'configured';
}

function normalizeSections(rawList, opts = {}) {
  const list = Array.isArray(rawList) ? rawList : [];
  const result = [];

  list.forEach((raw, index) => {
    if (!raw) return;
    const section = normalizeSection(raw, index, opts);
    const existingIndex = result.findIndex((entry) => entry.id === section.id);
    if (existingIndex >= 0) result[existingIndex] = mergeSections(result[existingIndex], section);
    else result.push(section);
  });

  const notWiredList = Array.isArray(opts.notWired) ? opts.notWired : [];
  notWiredList.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return;
    const raw = {
      ...entry,
      id: entry.id || entry.key || `notWired-${index}`,
      title: entry.title || entry.label || '',
      text: firstText(entry.message, entry.text, entry.reason, t('context.notInjectedSaved')),
      togglable: false,
      injected: false,
      notWired: true,
      reason: 'not_wired',
      chars: 0,
    };
    const section = normalizeSection(raw, list.length + index, opts);
    const existing = result.find((item) => item.id === section.id);
    if (existing) {
      existing.notWired = true;
      existing.injected = false;
      existing.enabled = false;
      existing.reason = 'not_wired';
      existing.togglable = false;
      if (!existing.text) existing.text = section.text;
      if (!existing.title) existing.title = section.title;
    } else {
      result.push(section);
    }
  });

  const present = new Set(result.map((section) => section.id));
  REQUIRED_IDS.forEach((id, index) => {
    if (present.has(id)) return;
    result.push(normalizeSection(placeholderFor(id), 1000 + index, opts));
  });

  enrichBudgetFromHint(result);

  const omittedIds = new Set(
    (Array.isArray(opts.totals && opts.totals.omitted) ? opts.totals.omitted : [])
      .map((entry) => normalizeId(entry && typeof entry === 'object' ? (entry.id || entry.key) : entry))
      .filter(Boolean),
  );
  if (omittedIds.size) {
    for (const section of result) {
      if (!omittedIds.has(section.id) || section.notWired || section.reason === 'disabled') continue;
      section.omitted = true;
      section.injected = false;
      section.reason = 'omitted';
    }
  }

  result.sort((a, b) => (rankOf(a.id) - rankOf(b.id)) || (a.sourceOrder - b.sourceOrder));
  return result;
}

/* --------------------------------------------------------------------------
   payload parsing, totals, status
   -------------------------------------------------------------------------- */

function wrapPayload(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) return { sections: raw, totals: null, notWired: [] };
  if (typeof raw !== 'object') return null;
  const inner = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
    && (Array.isArray(raw.data.sections) || raw.data.totals || raw.data.notWired || raw.data.not_wired)
    ? raw.data
    : raw;
  const sections = Array.isArray(inner.sections) ? inner.sections : null;
  if (!sections) return null;
  const totals = inner.totals && typeof inner.totals === 'object'
    ? inner.totals
    : (raw.totals && typeof raw.totals === 'object' ? raw.totals : null);
  const notWired = Array.isArray(inner.notWired)
    ? inner.notWired
    : (Array.isArray(inner.notWiredList)
      ? inner.notWiredList
      : (Array.isArray(inner.not_wired)
        ? inner.not_wired
        : (Array.isArray(raw.notWired) ? raw.notWired : [])));
  return { sections, totals, notWired };
}

function exactSectionsFromState(state) {
  const source = state && typeof state === 'object' ? state : {};
  const candidates = [
    source.contextPreview,
    source.contextLens && source.contextLens.preview,
    source.preview,
    source.context,
  ];
  for (const candidate of candidates) {
    const parsed = wrapPayload(candidate);
    if (parsed) return parsed;
  }
  if (Array.isArray(source.sections)) {
    return {
      sections: source.sections,
      totals: source.totals && typeof source.totals === 'object' ? source.totals : null,
      notWired: Array.isArray(source.notWired) ? source.notWired : [],
    };
  }
  return null;
}

function appliedFromState(state, taskId) {
  const source = state && typeof state === 'object' ? state : {};
  let record = null;
  if (taskId && source.contextByTask && typeof source.contextByTask === 'object' && source.contextByTask[taskId]) {
    record = source.contextByTask[taskId];
  }
  if (!record) record = source.appliedContext || source.contextApplied || source.taskContext || null;
  if (!record) return null;
  return wrapPayload(record);
}

function overridesFromState(state) {
  const source = state && typeof state === 'object' ? state : {};
  let raw = source.ui && typeof source.ui === 'object' ? source.ui.contextOverrides : undefined;
  if (raw == null) raw = source.contextOverrides;
  if (raw == null) raw = source.overrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === false) {
      const id = normalizeId(key);
      if (id) out[id] = false;
    }
  }
  return out;
}

function stableOverrides(overrides) {
  const out = {};
  for (const key of Object.keys(overrides || {}).sort()) out[key] = overrides[key];
  return out;
}

function computeTotals(sections, suppliedTotals, state) {
  const source = state && typeof state === 'object' ? state : {};
  const fallbackMax = numberOrNull(source.contextMaxChars)
    ?? numberOrNull(source.maxContextChars)
    ?? numberOrNull(source.contextBudget && source.contextBudget.maxChars)
    ?? numberOrNull(source.totals && source.totals.maxChars)
    ?? DEFAULT_MAX_CHARS;
  const maxChars = numberOrNull(suppliedTotals && suppliedTotals.maxChars) ?? fallbackMax;
  let usedChars = numberOrNull(suppliedTotals && suppliedTotals.usedChars);
  if (usedChars == null) {
    usedChars = sections.reduce((sum, section) => {
      if (section.kind === 'info') return sum;
      if (!section.enabled || !section.injected) return sum;
      return sum + (Number.isFinite(section.chars) ? section.chars : 0);
    }, 0);
  }
  const hintChars = numberOrNull(suppliedTotals && suppliedTotals.hintChars) ?? 0;
  let omitted = [];
  if (suppliedTotals && Array.isArray(suppliedTotals.omitted)) {
    omitted = suppliedTotals.omitted.map((entry) => (entry && typeof entry === 'object'
      ? String(entry.id || entry.title || '')
      : String(entry)));
  } else {
    omitted = sections.filter((section) => section.omitted).map((section) => section.id);
  }
  const overBudget = Boolean(suppliedTotals && suppliedTotals.overBudget) || usedChars > maxChars;
  return { maxChars, usedChars, hintChars, overBudget, omitted: omitted.filter(Boolean) };
}

function omittedLabel(entry, sections) {
  if (entry && typeof entry === 'object') {
    const id = normalizeId(entry.id || entry.key || '');
    const title = firstText(entry.title, entry.label);
    if (title) return title;
    entry = id || entry.id || '';
  }
  const raw = String(entry == null ? '' : entry);
  const id = normalizeId(raw);
  const section = sections.find((item) => item.id === id);
  if (section) return section.title;
  if (KNOWN[id]) return KNOWN[id].label;
  return raw || id;
}

function statusOf(section) {
  if (section.notWired) return { key: 'notwired', label: t('context.status.notWired') };
  if (section.reason === 'error') return { key: 'error', label: t('context.status.error') };
  if (section.omitted) return { key: 'omitted', label: t('context.status.omitted') };
  if (section.kind === 'info') {
    return section.configured
      ? { key: 'info', label: t('context.status.configured') }
      : { key: 'empty', label: t('context.status.unset') };
  }
  if (!section.enabled || section.reason === 'disabled') {
    return { key: 'off', label: t('context.status.off') };
  }
  if (section.truncated) return { key: 'truncated', label: t('context.status.truncated') };
  if (section.injected) return { key: 'injected', label: t('context.status.injected') };
  return { key: 'empty', label: t('context.status.empty') };
}

function iconFor(section) {
  if (KNOWN[section.id] && KNOWN[section.id].icon) return KNOWN[section.id].icon;
  return 'layers';
}

function metaFor(section) {
  const parts = [];
  const unit = COUNT_UNITS[section.id];
  if (unit && section.count != null) {
    parts.push(t('context.meta.count', { count: section.count, unit: t(unit) }));
  }
  if (section.kind === 'info') {
    if (section.configured && section.text) {
      const firstLine = section.text.replace(/^\[[^\]]+\]\s*/, '').split(/\r?\n/).find((line) => line.trim());
      if (firstLine) parts.push(clampText(firstLine, 48));
    }
  } else if (section.limit != null) {
    parts.push(t('context.meta.charsLimit', { chars: section.chars, limit: section.limit }));
  } else if (section.chars > 0) {
    parts.push(t('context.meta.chars', { chars: section.chars }));
  }
  if (section.notWired) parts.push(t('context.meta.savedNotInjected'));
  return parts.join(' · ');
}

/* --------------------------------------------------------------------------
   pure renderer
   -------------------------------------------------------------------------- */

/**
 * Render a context lens from preview / applied sections.
 * @param {Array|object} input section array or {sections,totals,notWired}
 * @param {object} [options]
 * @param {Function} [options.onToggle] (id, nextEnabled, section) => void
 * @param {object} [options.totals] {maxChars,usedChars,hintChars,overBudget,omitted}
 * @param {Array} [options.notWired] [{id,title,message}]
 * @param {boolean} [options.readOnly] hide switches (also implied by no onToggle)
 * @param {Set|Array} [options.expanded] expanded section ids (a Set is mutated)
 * @param {object} [options.overrides] {id:false} applied to togglable sections
 * @param {'preview'|'applied'} [options.mode]
 * @param {boolean} [options.normalized] sections are already normalized
 * @param {boolean} [options.loading]
 * @param {string} [options.error]
 * @param {Function} [options.onRetry]
 * @param {string} [options.title]
 * @param {string} [options.note]
 * @param {string} [options.emptyText]
 * @returns {HTMLElement}
 */
export function renderContextLens(input, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let rawSections = [];
  let totals = opts.totals || null;
  let notWired = Array.isArray(opts.notWired) ? opts.notWired : [];

  if (Array.isArray(input)) {
    rawSections = input;
  } else if (input && typeof input === 'object') {
    const parsed = wrapPayload(input);
    if (parsed) {
      rawSections = parsed.sections;
      if (!totals) totals = parsed.totals;
      if (!notWired.length) notWired = parsed.notWired;
    } else if (Array.isArray(input.sections)) {
      rawSections = input.sections;
    }
  }

  const readOnly = opts.readOnly === true || typeof opts.onToggle !== 'function';
  const mode = opts.mode === 'applied' ? 'applied' : (opts.mode === 'preview' ? 'preview' : (readOnly ? 'applied' : 'preview'));
  const title = firstText(opts.title) || t('context.title.default');
  const note = typeof opts.note === 'string' && opts.note
    ? opts.note
    : t('context.note.default');
  const emptyText = firstText(opts.emptyText) || t('context.empty.default');
  const loading = opts.loading === true;
  const error = typeof opts.error === 'string' ? opts.error : '';
  const errorMessage = error ? clampText(error, 240) : '';
  const expanded = opts.expanded instanceof Set
    ? opts.expanded
    : new Set(Array.isArray(opts.expanded) ? opts.expanded : []);
  const overrides = opts.overrides && typeof opts.overrides === 'object' ? opts.overrides : {};

  const sections = opts.normalized === true
    ? rawSections.filter((section) => section && typeof section === 'object')
    : normalizeSections(rawSections, { overrides, readOnly, notWired, totals });

  const computedTotals = computeTotals(sections, totals, {});
  const uid = `ctx-lens-${++uidCounter}`;

  const root = el('section', { class: 'ctx-lens', attrs: { 'aria-label': title } });

  /* ---- header ---------------------------------------------------------- */
  const head = el('header', { class: 'ctx-lens__head' });
  const titleRow = el(
    'div',
    { class: 'ctx-lens__title-row' },
    el('span', { class: 'ctx-lens__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('layers', 16)),
    el('h2', { class: 'ctx-lens__title', text: title }),
    el('span', {
      class: `ctx-badge ctx-badge--${mode === 'applied' ? 'injected' : 'preview'}`,
      text: opts.modeLabel || (mode === 'applied' ? t('context.mode.applied') : t('context.mode.preview')),
    }),
  );
  head.append(titleRow);
  head.append(el('p', { class: 'ctx-lens__note', text: note }));

  const injectedCount = sections.filter((section) => section.kind !== 'info' && section.injected).length;
  const offCount = sections.filter((section) => section.togglable && section.enabled === false && !section.notWired).length;
  const summaryParts = [
    t(mode === 'applied' ? 'context.summary.applied' : 'context.summary.preview', {
      count: injectedCount,
    }),
  ];
  if (offCount) summaryParts.push(t('context.summary.off', { count: offCount }));
  summaryParts.push(t('context.summary.total', { count: sections.length }));
  head.append(el('div', { class: 'ctx-lens__summary', text: summaryParts.join(' · ') }));

  const { maxChars, usedChars, overBudget, omitted } = computedTotals;
  const ratio = maxChars > 0 ? Math.min(100, Math.round((usedChars / maxChars) * 100)) : 0;
  const progress = el('div', {
    class: 'ctx-preview-bar',
    attrs: {
      role: 'progressbar',
      'aria-label': t('context.budget.aria'),
      'aria-valuemin': '0',
      'aria-valuemax': String(maxChars),
      'aria-valuenow': String(Math.min(usedChars, maxChars)),
      'aria-valuetext': t('context.budget.text', { used: usedChars, max: maxChars }),
    },
  });
  progress.append(el('div', {
    class: `ctx-preview-bar__fill${overBudget ? ' is-over' : ''}`,
    style: { width: `${ratio}%` },
  }));
  head.append(el(
    'div',
    { class: 'ctx-lens__budget' },
    progress,
    el('span', {
      class: 'ctx-lens__budget-text',
      text: t('context.budget.text', { used: usedChars, max: maxChars }),
    }),
  ));

  if (overBudget || omitted.length) {
    const over = Math.max(0, usedChars - maxChars);
    const omittedLabels = omitted.map((entry) => omittedLabel(entry, sections));
    const labels = omittedLabels.join(t('context.listSeparator'));
    let warnText = '';
    if (overBudget) {
      warnText = over > 0
        ? t('context.warn.overBy', { over })
        : t('context.warn.over');
    }
    if (omittedLabels.length) {
      warnText = warnText
        ? t('context.warn.omittedList', { warn: warnText, labels })
        : t('context.warn.omittedOnly', { labels });
    } else if (overBudget) {
      warnText = t('context.warn.truncated', { warn: warnText });
    }
    head.append(el(
      'div',
      { class: 'ctx-warn', attrs: { role: 'status' } },
      svgIcon('alert-triangle', 15),
      el('span', { class: 'ctx-warn__text', text: warnText }),
    ));
  }

  if (loading) {
    head.append(el(
      'div',
      { class: 'ctx-lens__status', attrs: { role: 'status', 'aria-live': 'polite' } },
      svgIcon('refresh', 14),
      el('span', { text: t('context.loading') }),
    ));
  }

  if (errorMessage) {
    const errorBox = el(
      'div',
      { class: 'ctx-warn ctx-warn--danger', attrs: { role: 'alert' } },
      svgIcon('alert-triangle', 15),
      el('span', { class: 'ctx-warn__text', text: t('context.previewFailed', { detail: errorMessage }) }),
    );
    if (typeof opts.onRetry === 'function') {
      errorBox.append(el(
        'button',
        { class: 'ctx-retry', type: 'button', on: { click: () => { try { const r = opts.onRetry(); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* ignore */ } } } },
        svgIcon('refresh', 14),
        el('span', { text: t('common.retry') }),
      ));
    }
    head.append(errorBox);
  }
  root.append(head);

  /* ---- rows ------------------------------------------------------------ */
  const list = el('div', { class: 'ctx-lens__list', attrs: { role: 'list' } });

  function appendDetailContent(detail, section) {
    const notes = [];
    if (section.notWired) {
      notes.push(t('context.note.notWired'));
    } else if (!section.enabled) {
      notes.push(section.togglable ? t('context.note.toggledOff') : t('context.note.notInjected'));
    }
    if (section.omitted) notes.push(t('context.note.omitted'));
    if (section.truncated && !section.omitted) notes.push(t('context.note.truncated'));
    if (section.reason === 'error') notes.push(t('context.note.readError'));
    for (const noteText of notes) {
      detail.append(el('p', { class: 'ctx-row__note', text: noteText }));
    }

    const showItems = section.items.length > 0 && (section.id === 'knowledge' || !section.parsedFromText);
    if (showItems) {
      const items = el('ul', { class: 'ctx-row__items' });
      for (const item of section.items) {
        const row = el('li', { class: 'ctx-row__item' });
        if (item.title) row.append(el('span', { class: 'ctx-row__item-title', text: item.title }));
        if (item.meta) row.append(el('span', { class: 'ctx-row__item-meta', text: item.meta }));
        if (item.text) row.append(el('span', { class: 'ctx-row__item-text', text: item.text }));
        if (!item.title && !item.text) {
          row.append(el('span', {
            class: 'ctx-row__item-text',
            text: item.meta || t('context.item.untitled'),
          }));
        }
        items.append(row);
      }
      detail.append(items);
    }

    const showText = Boolean(section.text);
    if (showText) {
      const long = section.text.length > DISPLAY_TEXT_LIMIT;
      const shown = long ? `${section.text.slice(0, DISPLAY_TEXT_LIMIT)}\n…` : section.text;
      detail.append(el('pre', { class: 'ctx-row__text', text: shown }));
      if (long) {
        detail.append(el('p', {
          class: 'ctx-row__note',
          text: t('context.truncatedDisplay', {
            limit: DISPLAY_TEXT_LIMIT,
            total: section.text.length,
          }),
        }));
      }
    }

    if (!showItems && !showText) {
      const emptyLine = section.reason === 'error'
        ? t('context.emptyLine.readError')
        : (section.kind === 'info'
          ? t('context.emptyLine.budgetUnset')
          : (section.notWired
            ? ''
            : (section.enabled ? t('context.emptyLine.noContent') : '')));
      if (emptyLine) detail.append(el('p', { class: 'ctx-row__empty', text: emptyLine }));
    }
  }

  function renderRow(section, index) {
    const status = statusOf(section);
    const row = el('div', {
      class: [
        'ctx-row',
        section.notWired ? 'is-notwired' : '',
        !section.enabled ? 'is-off' : '',
        section.omitted ? 'is-omitted' : '',
      ].filter(Boolean).join(' '),
      dataset: { sectionId: section.id },
      attrs: { role: 'listitem' },
    });

    const panelId = `${uid}-panel-${index}`;
    const initiallyOpen = expanded.has(section.id);
    const detail = el('div', {
      class: 'ctx-row__detail',
      attrs: { id: panelId },
    });
    detail.hidden = !initiallyOpen;

    const expandButton = el(
      'button',
      {
        class: `ctx-row__expand${initiallyOpen ? ' is-open' : ''}`,
        type: 'button',
        attrs: {
          'aria-expanded': String(initiallyOpen),
          'aria-controls': panelId,
        },
      },
      el('span', { class: 'ctx-row__icon', attrs: { 'aria-hidden': 'true' } }, svgIcon(iconFor(section), 16)),
      el(
        'span',
        { class: 'ctx-row__label' },
        el(
          'span',
          { class: 'ctx-row__titleline' },
          el('span', { class: 'ctx-row__name', text: section.title }),
          el('span', { class: `ctx-badge ctx-badge--${status.key}`, text: status.label }),
        ),
        (() => {
          const meta = metaFor(section);
          return meta ? el('span', { class: 'ctx-row__meta', text: meta }) : null;
        })(),
      ),
      el('span', { class: 'ctx-row__chevron', attrs: { 'aria-hidden': 'true' } }, svgIcon('chevron-right', 16)),
    );

    expandButton.addEventListener('click', () => {
      const nextOpen = !expanded.has(section.id);
      if (nextOpen) expanded.add(section.id);
      else expanded.delete(section.id);
      detail.hidden = !nextOpen;
      expandButton.setAttribute('aria-expanded', String(nextOpen));
      expandButton.classList.toggle('is-open', nextOpen);
    });

    appendDetailContent(detail, section);

    const main = el('div', { class: 'ctx-row__main' });
    main.append(expandButton);

    const showToggle = section.togglable && !readOnly && typeof opts.onToggle === 'function';
    if (showToggle) {
      const locked = section.lockedOff === true;
      const toggle = el('button', {
        class: `ctx-row__toggle${locked ? ' is-locked' : ''}`,
        type: 'button',
        disabled: locked,
        attrs: {
          role: 'switch',
          'aria-checked': String(section.enabled),
          'aria-disabled': locked ? 'true' : undefined,
          'aria-label': t(section.enabled ? 'context.toggle.offAria' : 'context.toggle.onAria', {
            title: section.title,
          }),
          title: locked ? t('context.toggle.lockedTitle') : undefined,
        },
      });
      toggle.addEventListener('click', () => {
        if (locked) return;
        try {
          const result = opts.onToggle(section.id, !section.enabled, section);
          if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch {
          /* a broken host handler must not break the lens */
        }
      });
      main.append(toggle);
    } else if (!readOnly && !section.togglable && !section.notWired) {
      main.append(el(
        'span',
        { class: 'ctx-row__fixed', attrs: { title: t('context.toggle.fixedTitle'), 'aria-hidden': 'true' } },
        svgIcon('lock', 14),
      ));
    }

    row.append(main, detail);
    return row;
  }

  if (!sections.length) {
    list.append(el('div', { class: 'ctx-lens__empty', text: emptyText }));
  } else {
    sections.forEach((section, index) => list.append(renderRow(section, index)));
  }
  root.append(list);

  /* ---- footer ---------------------------------------------------------- */
  const foot = el('footer', { class: 'ctx-lens__foot' });
  if (readOnly) {
    foot.append(el('p', {
      class: 'ctx-lens__foot-note',
      text: t('context.footer.readOnly'),
    }));
  } else {
    foot.append(el('p', {
      class: 'ctx-lens__foot-note',
      text: t('context.footer.editable'),
    }));
  }
  root.append(foot);

  return root;
}

/* --------------------------------------------------------------------------
   state fallback ("build from existing fields")
   -------------------------------------------------------------------------- */

function unwrapMemoryPayload(payload) {
  if (!payload) return null;
  if (Array.isArray(payload)) return { enabled: true, memories: payload, customInstructions: '' };
  if (typeof payload !== 'object') return null;
  if (payload.memory && typeof payload.memory === 'object' && !Array.isArray(payload.memory)) return payload.memory;
  if (payload.data && payload.data.memory && typeof payload.data.memory === 'object') return payload.data.memory;
  return payload;
}

function unwrapSkillsPayload(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (typeof payload !== 'object') return [];
  if (Array.isArray(payload.skills)) return payload.skills;
  if (Array.isArray(payload.items)) return payload.items;
  if (payload.data && Array.isArray(payload.data.skills)) return payload.data.skills;
  return [];
}

function unwrapIdentityPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.identity && typeof payload.identity === 'object') return payload.identity;
  if (payload.data && payload.data.identity && typeof payload.data.identity === 'object') return payload.data.identity;
  return payload;
}

function extractArray(payload, key) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload[key])) return payload[key];
  if (Array.isArray(payload.items)) return payload.items;
  if (payload.data && Array.isArray(payload.data[key])) return payload.data[key];
  return [];
}

function buildFallbackSections(state, remote, ctx) {
  const src = state && typeof state === 'object' ? state : {};
  const rem = remote && typeof remote === 'object' ? remote : {};
  const out = [];

  /* identity / persona (name + soul) */
  const identitySources = [
    rem.identity,
    src.identity,
    src.persona,
    ctx && ctx.state && typeof ctx.state === 'object' ? ctx.state.identity : null,
  ].filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry));
  let agentName = '';
  let soul = '';
  for (const entry of identitySources) {
    agentName = agentName || firstText(entry.name, entry.agentName, entry.displayName);
    soul = soul || firstText(entry.soul, entry.persona, entry.prompt, entry.tone);
  }
  agentName = agentName || firstText(src.agentName, src.name, src.identityName);
  soul = soul || firstText(src.soul, src.persona);
  const identityItems = [];
  if (agentName) identityItems.push({ title: t('context.item.name'), text: agentName, meta: '' });
  if (soul) identityItems.push({ title: t('context.item.soul'), text: soul, meta: '' });
  out.push({
    id: 'identity',
    title: t('context.section.identity'),
    items: identityItems,
    togglable: true,
    notWired: src.identityNotWired === true,
  });

  /* memory + custom instructions */
  const memorySource = rem.memory && typeof rem.memory === 'object' && !Array.isArray(rem.memory)
    ? rem.memory
    : (src.memory && typeof src.memory === 'object' && !Array.isArray(src.memory) ? src.memory : null);
  const rawMemories = Array.isArray(rem.memory)
    ? rem.memory
    : (Array.isArray(src.memory)
      ? src.memory
      : (Array.isArray(src.memories)
        ? src.memories
        : (memorySource
          ? (Array.isArray(memorySource.memories) ? memorySource.memories : (Array.isArray(memorySource.items) ? memorySource.items : []))
          : [])));
  const memoryEnabled = !(memorySource && memorySource.enabled === false)
    && src.memoryEnabled !== false
    && !(src.memory && src.memory.enabled === false);
  const customInstructions = firstText(
    memorySource && memorySource.customInstructions,
    memorySource && memorySource.instructions,
    src.customInstructions,
    src.instructions,
    src.memory && !Array.isArray(src.memory) ? src.memory.customInstructions : '',
  );
  const memoryError = firstText(rem.memoryError, src.memoryError);
  out.push({
    id: 'memory',
    title: t('context.section.memory'),
    items: rawMemories.map((entry) => normalizeItem(entry, 'memory')).filter(Boolean),
    count: rawMemories.length,
    togglable: true,
    enabled: memoryEnabled,
    reason: memoryError && !rawMemories.length ? 'error' : (memoryEnabled ? undefined : 'disabled'),
    text: memoryError && !rawMemories.length ? memoryError : '',
    injected: memoryError && !rawMemories.length ? false : undefined,
  });
  out.push({
    id: 'instructions',
    title: t('context.section.instructions'),
    text: customInstructions,
    togglable: true,
    enabled: memoryEnabled,
    reason: !memoryEnabled ? 'disabled' : (customInstructions ? undefined : 'empty'),
  });

  /* skills */
  const skillsRaw = rem.skills && rem.skills.length
    ? rem.skills
    : (Array.isArray(src.skills) ? src.skills : extractArray(src.skills, 'skills'));
  const skillsError = firstText(rem.skillsError, src.skillsError);
  out.push({
    id: 'skills',
    title: t('context.section.skills'),
    items: (Array.isArray(skillsRaw) ? skillsRaw : []).map((entry) => normalizeItem(entry, 'skills')).filter(Boolean),
    count: Array.isArray(skillsRaw) ? skillsRaw.length : 0,
    togglable: true,
    enabled: src.skillsEnabled !== false,
    reason: skillsError && !(skillsRaw && skillsRaw.length) ? 'error' : undefined,
    text: skillsError && !(skillsRaw && skillsRaw.length) ? skillsError : '',
  });

  /* knowledge hits */
  const knowledgeSource = [
    src.knowledgeHits,
    src.knowledge,
    src.retrieval,
    src.knowledgeResults,
    src.references,
    src.relatedKnowledge,
  ].find((entry) => entry != null);
  let knowledgeHits = [];
  if (Array.isArray(knowledgeSource)) knowledgeHits = knowledgeSource;
  else if (knowledgeSource && typeof knowledgeSource === 'object') {
    for (const key of ['hits', 'items', 'results', 'sources', 'docs', 'entries']) {
      if (Array.isArray(knowledgeSource[key])) {
        knowledgeHits = knowledgeSource[key];
        break;
      }
    }
  }
  out.push({
    id: 'knowledge',
    title: t('context.section.knowledge'),
    items: knowledgeHits.map((entry) => normalizeItem(entry, 'knowledge')).filter(Boolean),
    count: knowledgeHits.length,
    togglable: true,
    enabled: src.knowledgeEnabled !== false,
  });

  /* attachments */
  const attachmentSource = [
    src.attachments,
    src.uploads,
    src.pendingAttachments,
    src.message && src.message.attachments,
    src.task && src.task.attachments,
    src.composer && src.composer.attachments,
  ].find((entry) => entry != null);
  const attachments = Array.isArray(attachmentSource)
    ? attachmentSource
    : extractArray(attachmentSource, 'attachments');
  out.push({
    id: 'attachments',
    title: t('context.section.attachments'),
    items: attachments.map((entry) => normalizeItem(entry, 'attachments')).filter(Boolean),
    count: attachments.length,
    togglable: false,
  });

  /* time budget */
  const budgetRaw = [
    src.timeBudget,
    src.timeBudgetMs,
    src.timeBudgetSeconds,
    src.timeoutMs,
    src.timeoutSeconds,
    src.budget,
    src.taskBudget,
    src.task && src.task.timeBudget,
    src.task && src.task.timeBudgetMs,
    src.task && src.task.timeBudgetSeconds,
    src.limits && src.limits.timeBudget,
    src.limits && src.limits.timeoutMs,
    src.sandbox && src.sandbox.timeoutMs,
  ].find((entry) => entry != null && entry !== '');
  const budgetText = formatBudget(budgetRaw);
  out.push({
    id: 'budget',
    title: t('context.section.budget'),
    text: budgetText,
    togglable: false,
    kind: 'info',
    configured: Boolean(budgetText),
    reason: budgetText ? 'configured' : 'unset',
  });

  /* compaction summary (only when present in state) */
  if (src.compaction != null || src.compactionSummary != null) {
    const compactionText = describeValue(
      typeof src.compaction === 'string'
        ? src.compaction
        : (src.compactionSummary ?? (src.compaction && (src.compaction.summary || src.compaction.text))),
    );
    if (compactionText) {
      out.push({
        id: 'compaction',
        title: t('context.section.compaction'),
        text: compactionText,
        togglable: true,
      });
    }
  }

  /* goals (only when present; wired by the gateway or not) */
  if (src.goals != null) {
    const goalsRaw = src.goals;
    const goalItems = Array.isArray(goalsRaw)
      ? goalsRaw
      : (typeof goalsRaw === 'string'
        ? [{ text: goalsRaw }]
        : (Array.isArray(goalsRaw.items) ? goalsRaw.items : []));
    if (goalsRaw) {
      out.push({
        id: 'goals',
        title: t('context.section.goals'),
        items: goalItems.map((entry) => normalizeItem(entry, 'goals')).filter(Boolean),
        count: goalItems.length,
        togglable: true,
        notWired: src.goalsNotWired === true,
      });
    }
  }

  /* browser policy */
  const browserRaw = [
    src.browserPolicy,
    src.browser_policy,
    src.browser && typeof src.browser === 'object' ? (src.browser.policy ?? src.browser.mode) : src.browser,
    src.toolPolicy,
    src.policy,
  ].find((entry) => entry != null && entry !== '');
  const browserText = describeValue(browserRaw);
  out.push({
    id: 'hint',
    title: t('context.section.hint'),
    text: browserText,
    togglable: false,
  });

  return out;
}

/* --------------------------------------------------------------------------
   summarize helper (for message chips)
   -------------------------------------------------------------------------- */

/**
 * Short summary for a message chip, e.g. "记忆 2 条 · 技能 1 个 · 压缩摘要".
 * @param {Array|object} input sections or a preview/applied payload
 * @returns {string}
 */
export function summarizeContext(input) {
  const parsed = wrapPayload(input) || { sections: [], totals: null, notWired: [] };
  const sections = normalizeSections(parsed.sections, { readOnly: true, overrides: {}, notWired: parsed.notWired, totals: parsed.totals });
  const parts = [];
  const countKeys = {
    memory: 'context.summary.memory',
    skills: 'context.summary.skills',
    knowledge: 'context.summary.knowledge',
    attachments: 'context.summary.attachments',
    goals: 'context.summary.goals',
  };
  for (const id of ['memory', 'skills', 'compaction', 'knowledge', 'attachments']) {
    const section = sections.find((entry) => entry.id === id);
    if (!section) continue;
    const base = KNOWN[id] ? KNOWN[id].label : id;
    if (!section.enabled || section.reason === 'disabled' || section.notWired) {
      parts.push(t('context.summary.offLabel', { label: base }));
      continue;
    }
    if (!section.injected && !section.hasContent) continue;
    if (id === 'compaction') {
      parts.push(t('context.summary.compaction'));
      continue;
    }
    if (section.count != null && countKeys[id]) {
      parts.push(t(countKeys[id], { count: section.count }));
    } else {
      parts.push(base);
    }
  }
  if (!parts.length) return t('context.summary.none');
  return parts.join(' · ');
}

/* --------------------------------------------------------------------------
   stateful component
   -------------------------------------------------------------------------- */

/**
 * @param {{api?:object, actions?:object, toast?:Function, state?:object}} ctx
 * @returns {{el:HTMLElement, update:Function, refresh:Function, getOverrides:Function}}
 */
export function createContextLens(ctx) {
  const host = el('div', { class: 'ctx-lens-host' });

  let state = {};
  let conversationId = '';
  let taskId = '';
  let overrides = {};
  let lastStateOverridesSig = '';
  let lastStateOverrides = {};
  let explicitPreview = null;
  let appliedData = null;
  let useApplied = false;
  let fetchedPreview = null;
  let readOnly = false;
  let loading = false;
  let error = '';
  let requestSeq = 0;
  let lastPreviewKey = '';
  let lastSignature = '';

  let lensTitle = '';
  let lensNote = '';
  let lensEmptyText = '';

  const expanded = new Set();

  const remote = { memory: null, skills: [], identity: null, memoryError: '', skillsError: '' };
  let remoteLoadedFor = '';
  let remoteLoadingFor = '';

  function notify(message, kind) {
    try {
      if (ctx && typeof ctx.toast === 'function') ctx.toast(message, kind || 'info');
    } catch {
      /* a broken toast must never break the lens */
    }
  }

  function apiOf() {
    return (ctx && ctx.api) || {};
  }

  function hasPreviewApi() {
    const api = apiOf();
    return typeof api.previewContext === 'function' || typeof api.getContextPreview === 'function';
  }

  function hasFallbackApi() {
    const api = apiOf();
    return typeof api.getMemory === 'function' || typeof api.listSkills === 'function' || typeof api.getIdentity === 'function';
  }

  function resolveConversationId(source) {
    const stateObj = source && typeof source === 'object' ? source : {};
    const explicit = firstText(
      stateObj.conversationId,
      stateObj.conversation && stateObj.conversation.id,
      stateObj.activeConversationId,
      stateObj.currentConversationId,
      stateObj.session && stateObj.session.conversationId,
    );
    if (explicit) return explicit;
    try {
      if (ctx && ctx.identity && typeof ctx.identity.getConversationId === 'function') {
        return String(ctx.identity.getConversationId() || '');
      }
    } catch {
      /* ignore */
    }
    return '';
  }

  function resolveTaskId(source) {
    const stateObj = source && typeof source === 'object' ? source : {};
    return firstText(
      stateObj.taskId,
      stateObj.message && stateObj.message.taskId,
      stateObj.task && (stateObj.task.taskId || stateObj.task.id),
      stateObj.contextTaskId,
    );
  }

  function currentPrompt() {
    return firstText(state.prompt, state.composer && state.composer.text, state.draft);
  }

  function currentPlanMode() {
    return firstText(state.planMode, state.ui && state.ui.planMode, state.plan && state.plan.mode);
  }

  function currentModel() {
    return firstText(state.model, state.ui && state.ui.model);
  }

  function localKey() {
    return `${LOCAL_PREFIX}:${conversationId || 'default'}`;
  }

  function loadLocalOverrides() {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return {};
      const raw = window.localStorage.getItem(localKey());
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (value === false) {
          const id = normalizeId(key);
          if (id) out[id] = false;
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  function persistLocalOverrides() {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      if (Object.keys(overrides).length) {
        window.localStorage.setItem(localKey(), JSON.stringify(stableOverrides(overrides)));
      } else {
        window.localStorage.removeItem(localKey());
      }
    } catch {
      /* private mode / quota — host callback may still keep state */
    }
  }

  function previewKey() {
    const stateObj = state && typeof state === 'object' ? state : {};
    return JSON.stringify([
      conversationId,
      stableOverrides(overrides),
      currentPlanMode(),
      currentModel(),
      stateObj.contextVersion ?? stateObj.contextNonce ?? '',
    ]);
  }

  function resetConversation(nextConv) {
    conversationId = nextConv;
    requestSeq += 1;
    explicitPreview = null;
    appliedData = null;
    fetchedPreview = null;
    useApplied = false;
    loading = false;
    error = '';
    lastPreviewKey = '';
    lastSignature = '';
    expanded.clear();
    remote.memory = null;
    remote.skills = [];
    remote.identity = null;
    remote.memoryError = '';
    remote.skillsError = '';
    remoteLoadedFor = '';
    remoteLoadingFor = '';
    overrides = loadLocalOverrides();
    lastStateOverridesSig = '';
    lastStateOverrides = {};
  }

  /* ---- async: preview endpoint ---------------------------------------- */
  async function loadPreview() {
    const api = apiOf();
    const previewFn = typeof api.previewContext === 'function' ? api.previewContext : null;
    const getFn = typeof api.getContextPreview === 'function' ? api.getContextPreview : null;
    if (!previewFn && !getFn) return;

    const seq = ++requestSeq;
    const convAt = conversationId;
    const overridesAt = { ...overrides };
    const prompt = currentPrompt();
    const planMode = currentPlanMode();
    const model = currentModel();

    loading = true;
    error = '';
    renderNow();

    try {
      let result;
      if (previewFn) {
        const body = { conversationId: convAt, overrides: overridesAt };
        if (prompt) body.prompt = prompt;
        if (planMode) body.planMode = planMode;
        if (model) body.model = model;
        result = await previewFn.call(api, body);
      } else {
        result = await getFn.call(api, convAt, { overrides: overridesAt, prompt, planMode, model });
      }
      if (seq !== requestSeq || convAt !== conversationId) return;
      if (result && typeof result === 'object' && result.ok === false) {
        throw new Error(result.message || result.error || t('context.previewFailedShort'));
      }
      const parsed = wrapPayload(result);
      if (!parsed) throw new Error(t('context.previewMissingSections'));
      fetchedPreview = parsed;
    } catch (err) {
      if (seq !== requestSeq || convAt !== conversationId) return;
      error = errorText(err);
      void loadRemote(false);
    } finally {
      if (seq === requestSeq && convAt === conversationId) {
        loading = false;
        renderNow();
      }
    }
  }

  /* ---- async: memory / skills / identity fallback --------------------- */
  async function loadRemote(force) {
    const api = apiOf();
    if (!api) return;
    const convAt = conversationId;
    if (!force && remoteLoadedFor === convAt) return;
    if (remoteLoadingFor === convAt) return;

    const jobs = [];
    const track = (key, promise, transform) => {
      if (!promise || typeof promise.then !== 'function') return;
      jobs.push(Promise.resolve(promise).then((payload) => {
        if (convAt !== conversationId) return;
        remote[key] = transform(payload);
      }).catch((err) => {
        if (convAt !== conversationId) return;
        remote[`${key}Error`] = errorText(err);
      }));
    };

    if (typeof api.getMemory === 'function') track('memory', api.getMemory(), unwrapMemoryPayload);
    if (typeof api.listSkills === 'function') track('skills', api.listSkills(), unwrapSkillsPayload);
    if (typeof api.getIdentity === 'function') track('identity', api.getIdentity(), unwrapIdentityPayload);

    if (!jobs.length) {
      remoteLoadedFor = convAt;
      return;
    }
    remoteLoadingFor = convAt;
    try {
      await Promise.all(jobs);
    } catch {
      /* each job handles its own failure */
    }
    if (remoteLoadingFor !== convAt) return;
    remoteLoadingFor = '';
    remoteLoadedFor = convAt;
    if (convAt === conversationId) renderNow();
  }

  function refresh() {
    lastPreviewKey = previewKey();
    if (hasPreviewApi()) {
      error = '';
      void loadPreview();
    } else {
      void loadRemote(true);
    }
  }

  /* ---- model ----------------------------------------------------------- */
  function buildModel() {
    let rawSections = [];
    let totals = null;
    let notWired = [];
    let sourceKind = 'fallback';

    if (explicitPreview) {
      rawSections = explicitPreview.sections || [];
      totals = explicitPreview.totals || null;
      notWired = explicitPreview.notWired || [];
      sourceKind = 'preview';
    } else if (useApplied && appliedData) {
      rawSections = appliedData.sections || [];
      totals = appliedData.totals || null;
      notWired = appliedData.notWired || [];
      sourceKind = 'applied';
    } else if (fetchedPreview) {
      rawSections = fetchedPreview.sections || [];
      totals = fetchedPreview.totals || null;
      notWired = fetchedPreview.notWired || [];
      sourceKind = 'preview';
    } else {
      rawSections = buildFallbackSections(state, remote, ctx);
    }

    const modelReadOnly = readOnly || sourceKind === 'applied';
    const sections = normalizeSections(rawSections, {
      overrides,
      readOnly: modelReadOnly,
      notWired,
      totals,
    });
    const computedTotals = computeTotals(sections, totals, state);
    return { sections, totals: computedTotals, modelReadOnly, sourceKind };
  }

  function modelSignature(model) {
    return JSON.stringify({
      t: lensTitle,
      n: lensNote,
      e: lensEmptyText,
      ro: model.modelReadOnly,
      loading,
      error,
      ov: stableOverrides(overrides),
      totals: model.totals,
      sections: model.sections.map((section) => [
        section.id,
        section.title,
        section.kind,
        section.enabled,
        section.injected,
        section.reason,
        section.chars,
        section.limit,
        section.count,
        section.truncated,
        section.omitted,
        section.notWired,
        section.text.length,
        section.items.length,
        section.configured,
      ]),
    });
  }

  function captureFocus() {
    try {
      if (typeof document === 'undefined' || !document.activeElement) return null;
      const active = document.activeElement;
      if (!active || !host.contains || !host.contains(active)) return null;
      const isToggle = Boolean(active.classList && active.classList.contains('ctx-row__toggle'));
      const isExpand = Boolean(active.classList && active.classList.contains('ctx-row__expand'));
      if (!isToggle && !isExpand) return null;
      const row = active.closest ? active.closest('.ctx-row') : null;
      const id = row && row.dataset ? row.dataset.sectionId : '';
      return id ? { id, kind: isToggle ? 'toggle' : 'expand' } : null;
    } catch {
      return null;
    }
  }

  function restoreFocus(info) {
    if (!info || !info.id) return;
    try {
      for (const row of host.querySelectorAll('.ctx-row')) {
        if (!row.dataset || row.dataset.sectionId !== info.id) continue;
        const target = info.kind === 'toggle'
          ? row.querySelector('.ctx-row__toggle')
          : row.querySelector('.ctx-row__expand');
        if (target && typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }); } catch { target.focus(); }
        }
        return;
      }
    } catch {
      /* ignore */
    }
  }

  function renderNow(forceFocus) {
    const model = buildModel();
    const signature = modelSignature(model);
    if (!forceFocus && signature === lastSignature) return;
    lastSignature = signature;

    const pendingFocus = forceFocus || captureFocus();
    const node = renderContextLens(model.sections, {
      normalized: true,
      totals: model.totals,
      readOnly: model.modelReadOnly,
      mode: model.modelReadOnly ? 'applied' : 'preview',
      title: lensTitle || undefined,
      note: lensNote || undefined,
      emptyText: lensEmptyText || undefined,
      loading,
      error,
      onRetry: refresh,
      onToggle: model.modelReadOnly ? undefined : handleToggle,
      expanded,
      overrides,
    });
    clear(host);
    host.append(node);
    restoreFocus(pendingFocus);
  }

  /* ---- toggles --------------------------------------------------------- */
  function handleToggle(id, nextEnabled) {
    if (readOnly || !id) return;
    const currentlyOff = overrides[id] === false;
    const nextOff = !nextEnabled;
    if (currentlyOff === nextOff) return;

    const next = { ...overrides };
    if (nextOff) next[id] = false;
    else delete next[id];
    overrides = next;
    persistLocalOverrides();

    const save = ctx && ctx.actions && ctx.actions.saveContextOverrides;
    if (typeof save === 'function') {
      try {
        const result = save.call(ctx.actions, { ...overrides }, {
          conversationId,
          taskId: taskId || undefined,
        });
        if (result && typeof result.then === 'function') {
          result.catch((err) => notify(t('context.saveOverridesFailed', {
            detail: errorText(err),
          }), 'error'));
        }
      } catch (err) {
        notify(t('context.saveOverridesFailed', { detail: errorText(err) }), 'error');
      }
    }

    renderNow({ id, kind: 'toggle' });
    if (hasPreviewApi()) {
      lastPreviewKey = previewKey();
      void loadPreview();
    } else {
      void loadRemote(false);
    }
  }

  /* ---- update ---------------------------------------------------------- */
  function update(nextState) {
    state = nextState && typeof nextState === 'object' ? nextState : {};
    const nextConv = resolveConversationId(state);
    if (nextConv !== conversationId) resetConversation(nextConv);

    taskId = resolveTaskId(state);

    // State-provided overrides win for the keys they manage (false = off);
    // local toggles survive host re-renders and keys the host never tracks.
    const stateOverrides = overridesFromState(state) || {};
    const stateSig = JSON.stringify(stableOverrides(stateOverrides));
    if (stateSig !== lastStateOverridesSig) {
      for (const key of Object.keys(lastStateOverrides)) {
        if (!Object.prototype.hasOwnProperty.call(stateOverrides, key)) delete overrides[key];
      }
      for (const [key, value] of Object.entries(stateOverrides)) {
        if (value === false) overrides[key] = false;
      }
      lastStateOverrides = { ...stateOverrides };
      lastStateOverridesSig = stateSig;
      persistLocalOverrides();
    }

    const explicit = exactSectionsFromState(state);
    explicitPreview = explicit && explicit.sections.length ? explicit : null;

    const applied = appliedFromState(state, taskId);
    const wantsApplied = state.mode === 'applied'
      || state.viewMode === 'applied'
      || state.applied === true
      || Boolean(state.appliedContext || state.contextApplied || state.taskContext);
    useApplied = Boolean(applied) && (wantsApplied || !explicitPreview);

    const readOnlyRequested = state.readOnly === true || state.editable === false || wantsApplied;
    readOnly = readOnlyRequested || (useApplied && state.editable !== true) || state.mode === 'applied';
    if (!readOnly && explicitPreview && explicitPreview.readOnly === true) readOnly = true;

    appliedData = applied;

    lensTitle = firstText(state.title, state.lensTitle);
    lensNote = typeof state.note === 'string' ? state.note : '';
    lensEmptyText = firstText(state.emptyText);

    // Explicit previews make the host the source of truth; otherwise let the
    // preview endpoint drive (with local toggles). Read-only/applied views
    // never trigger a preview request.
    if (!readOnly && !explicitPreview && !useApplied) {
      if (hasPreviewApi() && conversationId) {
        const key = previewKey();
        if (key !== lastPreviewKey) {
          lastPreviewKey = key;
          void loadPreview();
        }
      } else if (hasFallbackApi()) {
        void loadRemote(false);
      }
    }

    renderNow();
  }

  function getOverrides() {
    return { ...overrides };
  }

  return { el: host, update, refresh, getOverrides };
}

export default createContextLens;
