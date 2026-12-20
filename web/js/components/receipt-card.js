/* ==========================================================================
   MioAgent v5.1 — task receipt card (任务回执：浏览轨迹 + 引用核验)
   Renders one task receipt under an assistant message: title/status, elapsed
   time, tool steps, citations with verification state, visited/seen URLs and
   the final-answer summary. Collapsible via native <details>. Zero-build ES
   module. Every string goes through el()/textContent — no HTML strings.
   Data comes from ctx.api.getReceipt?.(taskId) / ctx.api.listReceipts?.(cid);
   missing APIs fall back to an honest empty state.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { isSafeHttpUrl, sanitizeInline, sanitizeText } from '../utils/sanitize.js';

const MAX_TITLE = 160;
const MAX_LABEL = 100;
const MAX_URL = 400;
const MAX_DETAIL = 180;
const MAX_SUMMARY = 600;
const MAX_STEPS = 60;
const MAX_CITATIONS = 40;
const MAX_VISITS = 200;

const RECEIPT_STATUS = {
  success: { key: 'success', label: '成功', icon: 'check-circle' },
  failed: { key: 'failed', label: '失败', icon: 'alert-triangle' },
  cancelled: { key: 'cancelled', label: '已取消', icon: 'minus' },
  running: { key: 'running', label: '进行中', icon: 'clock' },
  unknown: { key: 'unknown', label: '未知', icon: 'circle' },
};

const STEP_STATUS = {
  success: { key: 'success', label: '成功' },
  failed: { key: 'failed', label: '失败' },
  running: { key: 'running', label: '进行中' },
  pending: { key: 'pending', label: '待执行' },
  skipped: { key: 'skipped', label: '已跳过' },
  unknown: { key: 'unknown', label: '已记录' },
};

const CITATION_STATUS = {
  visited: { key: 'visited', label: '已打开' },
  seen: { key: 'seen', label: '仅搜索结果' },
  unverified: { key: 'unverified', label: '未核验' },
};

// v57-failreceipt: failure diagnosis vocabulary (INNOVATION-v47 §2.5).
const DIAGNOSIS_KINDS = {
  timeout: { key: 'timeout', label: '任务超时' },
  no_sources: { key: 'no_sources', label: '未取得来源' },
  tool_errors: { key: 'tool_errors', label: '工具调用失败' },
  stale_ref: { key: 'stale_ref', label: '引用已失效' },
  blocked: { key: 'blocked', label: '操作被阻断' },
};

const RETRY_SUGGESTIONS = {
  timeout: '可缩小目标范围或换用更直接的来源后重试。',
  no_sources: '可调整搜索关键词或补充一个来源链接后重试。',
  tool_errors: '可按以上建议调整操作方式后重试，避免重复同一失败路径。',
  stale_ref: '可重新打开页面或重新搜索最新来源后重试。',
  blocked: '可到审批/权限中心处理，或由你接管后重试。',
};

const DEFAULT_RETRY_SUGGESTION = '可修改任务描述或补充信息后重试。';
const DEFAULT_FAILURE_HINTS = [
  '任务失败，但现有步骤中没有归纳出明确的失败类别。',
  '请查看步骤与错误信息，调整任务描述后重试。',
];

const MAX_DIAGNOSIS_HINTS = 8;
const MAX_HINT = 200;
const MAX_ERROR = 240;

const TOOL_LABELS = {
  browser_navigate: '打开网页',
  browser_search: '搜索网页',
  browser_screenshot: '页面截图',
  browser_locate: '扫描页面元素',
  browser_click: '点击页面',
  browser_fill: '填写页面',
  browser_type: '输入文本',
  browser_scroll: '滚动页面',
  browser_wait: '等待页面',
  browser_tabs: '管理标签页',
  browser_back: '返回上一页',
  web_search: '网页搜索',
  web_fetch: '读取网页',
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  list_dir: '查看目录',
  bash: '执行命令',
  terminal: '执行命令',
  todo_write: '更新计划',
  artifact: '生成交付物',
};

const VIA_LABELS = {
  browser_search: '浏览器搜索',
  browser_navigate: '浏览器打开',
  search: '搜索结果',
  web_search: '网页搜索',
};

const URL_PATTERN = /https?:\/\/[^\s)」』<>"']+/g;
const URL_TRAILING_PUNCTUATION = /[.,;:!?*。，；：！？]+$/;

/* ---------- small pure helpers ---------- */

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function firstArray(...values) {
  for (const value of values) {
    if (Array.isArray(value) && value.length) return value;
  }
  return [];
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function cleanId(value, max = 128) {
  const raw =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : '';
  if (!raw || raw.length > max) return '';
  return raw.replace(/[\u0000-\u001F\u007F\s]/g, '');
}

function firstId(...values) {
  for (const value of values) {
    const id = cleanId(value);
    if (id) return id;
  }
  return '';
}

function cleanText(value, max) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return sanitizeText(String(value), max).trim();
}

function clampInline(value, max) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const text = sanitizeInline(String(value), max * 2).trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Convert epoch seconds/ms, ISO strings and Date objects to milliseconds. */
function toMs(value) {
  if (value === null || value === undefined || value === '') return NaN;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : NaN;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return NaN;
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return NaN;
    if (/^\d+(\.\d+)?$/.test(text)) {
      const n = Number(text);
      return n < 1e11 ? n * 1000 : n;
    }
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatTime(value) {
  const ms = toMs(value);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();
  const year = date.getFullYear() !== now.getFullYear() ? `${date.getFullYear()}-` : '';
  return `${year}${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function parseDurationText(text) {
  const s = String(text || '').trim().toLowerCase();
  if (!s) return NaN;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  let total = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒|m|min|分|h|小时)/g;
  let m;
  while ((m = re.exec(s))) {
    matched = true;
    const value = Number(m[1]);
    const unit = m[2];
    if (unit === 'ms' || unit === '毫秒') total += value;
    else if (unit === 's' || unit === '秒') total += value * 1000;
    else if (unit === 'm' || unit === 'min' || unit === '分') total += value * 60000;
    else total += value * 3600000;
  }
  return matched ? total : NaN;
}

/** Best-effort duration in ms from durationMs/duration/start+end fields. */
function durationMsOf(source) {
  const obj = asObject(source);
  if (!obj) return NaN;
  for (const key of ['durationMs', 'duration_ms', 'elapsedMs', 'elapsed_ms']) {
    const n = typeof obj[key] === 'number' ? obj[key] : NaN;
    if (Number.isFinite(n) && n >= 0) return n;
  }
  if (typeof obj.duration === 'string') {
    const parsed = parseDurationText(obj.duration);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  if (typeof obj.duration === 'number' && Number.isFinite(obj.duration) && obj.duration >= 0) {
    return obj.duration; // convention: numeric `duration` is milliseconds
  }
  const start = toMs(obj.startedAt ?? obj.startAt ?? obj.createdAt);
  const end = toMs(obj.finishedAt ?? obj.endedAt ?? obj.completedAt ?? obj.ts);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start;
  return NaN;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  if (ms < 60000) {
    const seconds = (ms / 1000).toFixed(ms < 10000 ? 1 : 0).replace(/\.0$/, '');
    return `${seconds} 秒`;
  }
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes} 分 ${seconds} 秒`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return `${hours} 小时 ${restMinutes} 分`;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '') || url;
  } catch {
    return url;
  }
}

function displayUrl(url, max = 72) {
  const text = String(url || '')
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function urlKey(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    url.hash = '';
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${path}${url.search}`.toLowerCase();
  } catch {
    return text.toLowerCase();
  }
}

function viaLabel(via) {
  const text = clampInline(via, 40);
  if (!text) return '';
  return VIA_LABELS[text.toLowerCase()] || text;
}

/** Normalize the diagnosis payload the store writes for failed receipts. */
function resolveDiagnosis(raw) {
  const obj = asObject(raw);
  if (!obj) return null;
  const kindKey = String(obj.kind ?? '').trim().toLowerCase();
  const kindInfo = DIAGNOSIS_KINDS[kindKey] || null;
  const rawHints = firstArray(obj.hints, obj.tips);
  const hints = [];
  for (const entry of rawHints) {
    if (hints.length >= MAX_DIAGNOSIS_HINTS) break;
    const text = cleanText(entry, MAX_HINT);
    if (text && !hints.includes(text)) hints.push(text);
  }
  return {
    kind: kindInfo ? kindInfo.key : null,
    kindLabel: kindInfo ? kindInfo.label : '',
    hints,
    partial: typeof obj.partial === 'boolean' ? obj.partial : null,
  };
}

function retrySuggestion(kind) {
  return (kind && RETRY_SUGGESTIONS[kind]) || DEFAULT_RETRY_SUGGESTION;
}

/* ---------- status resolution ---------- */

function resolveReceiptStatus(raw) {
  const obj = asObject(raw) || {};
  let value = obj.status ?? obj.state ?? '';
  if (typeof value === 'boolean') value = value ? 'success' : 'failed';
  const key = String(value || '').trim().toLowerCase();
  if (['success', 'succeeded', 'ok', 'done', 'completed', 'complete', 'finished', 'passed'].includes(key)) {
    return RECEIPT_STATUS.success;
  }
  if (['error', 'failed', 'failure', 'fail', 'timeout', 'errored', 'killed'].includes(key)) {
    return RECEIPT_STATUS.failed;
  }
  if (['cancel', 'cancelled', 'canceled', 'aborted', 'stopped', 'interrupted'].includes(key)) {
    return RECEIPT_STATUS.cancelled;
  }
  if (['running', 'pending', 'queued', 'in_progress', 'started', 'working'].includes(key)) {
    return RECEIPT_STATUS.running;
  }
  if (obj.ok === true) return RECEIPT_STATUS.success;
  if (obj.ok === false) return RECEIPT_STATUS.failed;
  if (obj.error) return RECEIPT_STATUS.failed;
  return RECEIPT_STATUS.unknown;
}

function resolveStepStatus(step, statusValue) {
  let value = statusValue;
  if (typeof value === 'boolean') value = value ? 'success' : 'failed';
  const key = String(value || '').trim().toLowerCase();
  if (['success', 'succeeded', 'ok', 'done', 'completed', 'complete', 'finished', 'passed'].includes(key)) {
    return STEP_STATUS.success;
  }
  if (['error', 'failed', 'failure', 'fail', 'timeout', 'errored'].includes(key)) {
    return STEP_STATUS.failed;
  }
  if (['running', 'in_progress', 'started', 'working', 'active'].includes(key)) {
    return STEP_STATUS.running;
  }
  if (['pending', 'queued', 'waiting', 'scheduled'].includes(key)) {
    return STEP_STATUS.pending;
  }
  if (['skipped', 'cancel', 'cancelled', 'canceled', 'aborted', 'stopped', 'interrupted'].includes(key)) {
    return STEP_STATUS.skipped;
  }
  if (step.ok === true) return STEP_STATUS.success;
  if (step.ok === false || step.error) return STEP_STATUS.failed;
  return STEP_STATUS.unknown;
}

function resolveCitationStatus(raw, item, key, visitedByKey, seenByKey) {
  const value = String(raw || '').trim().toLowerCase();
  if (['visited', 'verified', 'opened', 'opened_in_browser', 'browsed'].includes(value)) {
    return CITATION_STATUS.visited;
  }
  if (['seen', 'search', 'search_result', 'snippet', 'from_search'].includes(value)) {
    return CITATION_STATUS.seen;
  }
  if (['unverified', 'unseen', 'not_visited', 'unopened', 'not_opened', 'unknown'].includes(value)) {
    return CITATION_STATUS.unverified;
  }
  if (item.visitedAt !== undefined && item.visitedAt !== null) return CITATION_STATUS.visited;
  if (key && visitedByKey.has(key)) return CITATION_STATUS.visited;
  if (key && seenByKey.has(key)) return CITATION_STATUS.seen;
  return CITATION_STATUS.unverified;
}

/* ---------- receipt normalization ---------- */

function normalizeVisited(source) {
  const trail = asObject(source.trail) || {};
  const rawList = firstArray(source.visited, trail.visited);
  const out = [];
  const seen = new Set();
  for (const entry of rawList) {
    if (out.length >= MAX_VISITS) break;
    const item = typeof entry === 'string' ? { url: entry } : asObject(entry);
    if (!item) continue;
    const rawUrl = cleanText(firstString(item.url, item.href, item.link), MAX_URL);
    if (!rawUrl) continue;
    const key = urlKey(rawUrl);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const safe = isSafeHttpUrl(rawUrl);
    const title = clampInline(firstString(item.title, item.name, item.label), MAX_LABEL);
    const time = formatTime(item.at ?? item.visitedAt ?? item.ts ?? item.time);
    out.push({ url: rawUrl, safe, title, time, label: title || (safe ? hostOf(rawUrl) : displayUrl(rawUrl)) });
  }
  return out;
}

function normalizeSeen(source) {
  const trail = asObject(source.trail) || {};
  const rawList = firstArray(source.seen, trail.seen);
  const out = [];
  const seenKeys = new Set();
  for (const entry of rawList) {
    if (out.length >= MAX_VISITS) break;
    const item = typeof entry === 'string' ? { url: entry } : asObject(entry);
    if (!item) continue;
    const rawUrl = cleanText(firstString(item.url, item.href, item.link), MAX_URL);
    if (!rawUrl) continue;
    const key = urlKey(rawUrl);
    if (key && seenKeys.has(key)) continue;
    if (key) seenKeys.add(key);
    const safe = isSafeHttpUrl(rawUrl);
    const via = firstString(item.via, item.from, item.source, item.tool);
    const title = clampInline(firstString(item.title, item.name, item.label), MAX_LABEL);
    out.push({
      url: rawUrl,
      safe,
      title,
      via: clampInline(via, 40),
      viaText: viaLabel(via),
      label: title || (safe ? hostOf(rawUrl) : displayUrl(rawUrl)),
    });
  }
  return out;
}

function normalizeSteps(source) {
  const trail = asObject(source.trail) || {};
  const rawSteps = firstArray(source.steps, trail.steps, source.toolSteps, source.toolCalls);
  const out = [];
  rawSteps.forEach((entry, index) => {
    if (out.length >= MAX_STEPS) return;
    const step = asObject(entry);
    if (!step) {
      const name = typeof entry === 'string' ? clampInline(entry, 60) : '';
      if (!name) return;
      out.push({
        label: TOOL_LABELS[name] || name,
        tool: TOOL_LABELS[name] ? name : '',
        status: STEP_STATUS.unknown,
        detail: '',
        durationText: '',
      });
      return;
    }
    const rawName = clampInline(
      firstString(step.tool, step.name, step.toolName, step.tool_name, step.id, step.type),
      60,
    );
    const label = rawName ? TOOL_LABELS[rawName] || rawName : `步骤 ${index + 1}`;
    const tool = rawName && TOOL_LABELS[rawName] ? rawName : '';
    const statusValue = step.status ?? step.state ?? step.phase ?? '';
    const status = resolveStepStatus(step, statusValue);
    const detail = cleanText(
      firstString(step.detail, step.summary, step.message, step.error, step.result, step.output),
      MAX_DETAIL,
    );
    const durationText = formatDuration(durationMsOf(step));
    out.push({ label, tool, status, detail, durationText });
  });
  return out;
}

function normalizeCitations(source, visited, seen) {
  const trail = asObject(source.trail) || {};
  const rawList = firstArray(source.citations, source.sources, trail.citations, trail.sources);
  const visitedByKey = new Map();
  for (const visit of visited) {
    const key = urlKey(visit.url);
    if (key && !visitedByKey.has(key)) visitedByKey.set(key, visit);
  }
  const seenByKey = new Map();
  for (const entry of seen) {
    const key = urlKey(entry.url);
    if (key && !seenByKey.has(key)) seenByKey.set(key, entry);
  }
  const out = [];
  const dedupe = new Set();
  for (const entry of rawList) {
    if (out.length >= MAX_CITATIONS) break;
    const item = typeof entry === 'string' ? { url: entry } : asObject(entry);
    if (!item) continue;
    const rawUrl = cleanText(firstString(item.url, item.href, item.link), MAX_URL);
    if (!rawUrl) continue;
    const key = urlKey(rawUrl);
    if (key && dedupe.has(key)) continue;
    if (key) dedupe.add(key);
    const safe = isSafeHttpUrl(rawUrl);
    const visitedInfo = key ? visitedByKey.get(key) : null;
    const seenInfo = key ? seenByKey.get(key) : null;
    const statusInfo = resolveCitationStatus(item.status, item, key, visitedByKey, seenByKey);
    const label =
      clampInline(firstString(item.label, item.title, item.name), MAX_LABEL) ||
      (safe ? hostOf(rawUrl) : displayUrl(rawUrl));
    let visitedAt = '';
    if (statusInfo.key === 'visited') {
      visitedAt =
        formatTime(item.visitedAt ?? item.openedAt ?? item.at) ||
        (visitedInfo && visitedInfo.time) ||
        '';
    }
    const via = clampInline(firstString(item.via, item.from, item.source), 40) || (seenInfo && seenInfo.via) || '';
    out.push({
      url: rawUrl,
      safe,
      label,
      status: statusInfo,
      visitedAt,
      via: clampInline(via, 40),
      viaText: viaLabel(via),
    });
  }
  return out;
}

/** Extract up to MAX_CITATIONS unique http(s) URLs from final answer text. */
function urlsFromText(text) {
  const matches = String(text || '').match(URL_PATTERN) || [];
  const seen = new Set();
  const out = [];
  for (const match of matches) {
    if (out.length >= MAX_CITATIONS) break;
    const url = match.replace(URL_TRAILING_PUNCTUATION, '');
    if (!url || !isSafeHttpUrl(url) || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/**
 * Compatibility fallback for payloads that only carry visited URLs (v52
 * receipts: `sources: [{url,title?}]` + `finalText`) or no citations array:
 * derive citations from links in the final answer and mark each one opened /
 * search-seen / unverified by matching the visited/seen sets.
 */
function deriveCitations(text, visited, seen) {
  const visitedByKey = new Map();
  for (const visit of visited) {
    const key = urlKey(visit.url);
    if (key && !visitedByKey.has(key)) visitedByKey.set(key, visit);
  }
  const seenByKey = new Map();
  for (const entry of seen) {
    const key = urlKey(entry.url);
    if (key && !seenByKey.has(key)) seenByKey.set(key, entry);
  }
  const out = [];
  const dedupe = new Set();
  for (const url of urlsFromText(text)) {
    const key = urlKey(url);
    if (key && dedupe.has(key)) continue;
    if (key) dedupe.add(key);
    const visit = key ? visitedByKey.get(key) : null;
    const seenInfo = key ? seenByKey.get(key) : null;
    const statusInfo = visit
      ? CITATION_STATUS.visited
      : seenInfo
        ? CITATION_STATUS.seen
        : CITATION_STATUS.unverified;
    out.push({
      url,
      safe: true,
      label: (visit && visit.title) || (seenInfo && seenInfo.label) || hostOf(url),
      status: statusInfo,
      visitedAt: visit ? visit.time : '',
      via: seenInfo ? seenInfo.via : '',
      viaText: seenInfo ? seenInfo.viaText : '',
    });
  }
  return out;
}

function normalizeReceipt(raw) {
  const source = asObject(raw);
  if (!source) return null;
  const trail = asObject(source.trail) || {};
  const rawSummary = firstString(
    source.finalText,
    source.summary,
    source.text,
    source.answer,
    source.finalAnswer,
    source.content,
  );
  const summaryText = sanitizeText(rawSummary, MAX_SUMMARY).trim();

  // v47 spec shape has visited/seen/citations (or counts); older/v52 payloads
  // only have `sources: [{url,title?}]` whose entries are browser-opened URLs.
  const hasTrailShape =
    ['visited', 'seen', 'citations'].some(
      (key) => Array.isArray(source[key]) || Array.isArray(trail[key]),
    ) || Boolean(asObject(source.counts));
  const rawSources = firstArray(source.sources, trail.sources);
  let visited;
  let seen;
  let citations;
  if (hasTrailShape) {
    visited = normalizeVisited(source);
    seen = normalizeSeen(source);
    citations = normalizeCitations(source, visited, seen);
    // Spec payload with only visited/seen and no citations array: derive the
    // citation list from links in the final answer instead of showing none.
    const citationsProvided =
      Array.isArray(source.citations) || Array.isArray(trail.citations) || rawSources.length > 0;
    if (!citationsProvided && citations.length === 0 && summaryText) {
      citations = deriveCitations(rawSummary, visited, seen);
    }
  } else {
    visited = rawSources.length ? normalizeVisited({ visited: rawSources }) : [];
    seen = [];
    citations = deriveCitations(rawSummary, visited, seen);
  }

  const steps = normalizeSteps(source);
  const status = resolveReceiptStatus(source);
  const rawDiagnosis = resolveDiagnosis(source.diagnosis);
  const errorText = cleanText(firstString(source.error), MAX_ERROR);
  // Failed receipts must render even when no steps/sources made it into the
  // record (e.g. a timeout right after start): the card itself is the result.
  const hasContent =
    visited.length ||
    seen.length ||
    citations.length ||
    steps.length ||
    summaryText ||
    status.key === 'failed';
  if (!hasContent) return null;

  const task = asObject(source.task) || {};
  const title =
    sanitizeInline(
      firstString(source.title, source.taskTitle, source.prompt, source.question, task.title),
      MAX_TITLE,
    ) || '任务回执';
  const durationText = formatDuration(durationMsOf(source));

  const diagnosis = rawDiagnosis
    ? {
        kind: rawDiagnosis.kind,
        kindLabel: rawDiagnosis.kindLabel,
        hints: rawDiagnosis.hints.length ? rawDiagnosis.hints : DEFAULT_FAILURE_HINTS,
        partial: rawDiagnosis.partial,
      }
    : status.key === 'failed'
      ? { kind: null, kindLabel: '', hints: DEFAULT_FAILURE_HINTS, partial: null }
      : null;

  const rawCounts = asObject(source.counts) || {};
  const countOf = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  };
  const visitedCount = visited.length || countOf(rawCounts.visited);
  const citationCount = citations.length || countOf(rawCounts.citations);
  const unverifiedCount = citations.length
    ? citations.filter((entry) => entry.status.key === 'unverified').length
    : countOf(rawCounts.unverified);
  const seenCount = seen.length || countOf(rawCounts.seen);

  return {
    id: cleanId(source.id ?? ''),
    traceId: cleanId(source.traceId ?? source.receiptTraceId ?? ''),
    taskId: cleanId(source.taskId ?? task.taskId ?? ''),
    title,
    status,
    durationText,
    steps,
    citations,
    visited,
    seen,
    summaryText,
    diagnosis,
    errorText,
    counts: {
      visited: visitedCount,
      citations: citationCount,
      unverified: unverifiedCount,
      seen: seenCount,
      steps: steps.length,
    },
    countsText: `已浏览 ${visitedCount} 个页面 · 引用 ${citationCount} 条 · ${unverifiedCount} 条本次未打开`,
  };
}

/* ---------- DOM builders ---------- */

function stateCard({ kind = 'empty', icon = 'info', title, hint, onRetry } = {}) {
  const card = el('section', {
    class: `receipt-card receipt-card--state receipt-card--${kind}`,
    attrs: { role: 'note', 'aria-label': title || '任务回执' },
  });
  card.append(
    el('span', { class: 'receipt-card__state-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon(icon, 16)),
    el(
      'div',
      { class: 'receipt-card__state-copy' },
      el('div', { class: 'receipt-card__state-title', text: title || '暂无任务回执' }),
      hint ? el('div', { class: 'receipt-card__state-hint', text: hint }) : null,
    ),
  );
  if (typeof onRetry === 'function') {
    card.append(
      el(
        'button',
        { class: 'receipt-card__retry', type: 'button', on: { click: () => onRetry() } },
        svgIcon('refresh', 12),
        el('span', { text: '重试' }),
      ),
    );
  }
  return card;
}

function linkNode({ url, safe, label, item, onOpen, className = 'receipt-card__link' }) {
  if (!safe) {
    return el(
      'span',
      { class: `${className} receipt-card__link--disabled`, attrs: { title: url } },
      el('span', { class: 'receipt-card__link-text', text: label || displayUrl(url) }),
    );
  }
  return el(
    'a',
    {
      class: className,
      attrs: { href: url, target: '_blank', rel: 'noopener noreferrer', title: url },
      on: {
        click: (event) => {
          if (typeof onOpen !== 'function') return; // let the native anchor open
          if (event && typeof event.preventDefault === 'function') event.preventDefault();
          onOpen(url, item);
        },
      },
    },
    el('span', { class: 'receipt-card__link-text', text: label || displayUrl(url) }),
    svgIcon('external-link', 12),
  );
}

// v84-proof: offline-verifiable receipt proof. The button is only rendered
// when renderReceipt() receives an onProof handler, so pure/predicate tests
// that call renderReceipt(receipt) keep their existing DOM.
function proofSection(receiptId, onProof) {
  const status = el('span', {
    class: 'receipt-card__proof-status',
    attrs: { role: 'status', 'aria-live': 'polite', 'data-status': 'idle' },
    text: '哈希链 + Ed25519 签名，可离线独立校验',
  });
  const button = el(
    'button',
    {
      class: 'receipt-card__verify',
      type: 'button',
      attrs: { 'aria-label': '验证这份执行回执的哈希链与签名' },
      on: {
        click: () => {
          if (button.disabled) return;
          button.disabled = true;
          status.setAttribute('data-status', 'checking');
          status.textContent = '正在读取证明并校验哈希链与签名…';
          Promise.resolve()
            .then(() => onProof(receiptId))
            .then((result) => {
              if (result && result.valid === true) {
                const shortRoot = typeof result.rootHash === 'string' && result.rootHash
                  ? ` · root ${result.rootHash.slice(0, 16)}…`
                  : '';
                status.setAttribute('data-status', 'valid');
                status.textContent = `验证通过：哈希链完整、Ed25519 签名有效${shortRoot}`;
              } else {
                const reason = result && result.reason ? String(result.reason).slice(0, 120) : '校验未通过';
                status.setAttribute('data-status', 'invalid');
                status.textContent = `验证失败：${reason}`;
              }
            })
            .catch((error) => {
              const detail = error && error.message ? String(error.message).slice(0, 120) : '请求出错';
              status.setAttribute('data-status', 'error');
              status.textContent = `验证失败：${detail}`;
            })
            .finally(() => {
              button.disabled = false;
            });
        },
      },
    },
    svgIcon('shield', 12),
    el('span', { text: '验证回执' }),
  );
  const row = el(
    'div',
    {
      class: 'receipt-card__proof-row',
      style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
    },
    button,
    status,
  );
  return sectionNode('可验证回执', 'shield', undefined, row, 'receipt-card__section--proof');
}

function sectionNode(title, iconName, count, content, extraClass = '') {
  return el(
    'section',
    { class: `receipt-card__section${extraClass ? ` ${extraClass}` : ''}` },
    el(
      'div',
      { class: 'receipt-card__section-head' },
      el('span', { class: 'receipt-card__section-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon(iconName, 14)),
      el('span', { class: 'receipt-card__section-title', text: title }),
      Number.isFinite(count) ? el('span', { class: 'receipt-card__section-count', text: String(count) }) : null,
    ),
    content,
  );
}

function statusDot() {
  return el('span', { class: 'receipt-card__dot', attrs: { 'aria-hidden': 'true' } });
}

function stepsSection(model) {
  const list = el('ol', { class: 'receipt-card__steps' });
  for (const step of model.steps) {
    const top = el(
      'div',
      { class: 'receipt-card__step-top' },
      el('span', { class: 'receipt-card__step-name', text: step.label }),
      step.tool ? el('code', { class: 'receipt-card__step-tool', text: step.tool }) : null,
    );
    const main = el('div', { class: 'receipt-card__step-main' }, top);
    if (step.detail) main.append(el('div', { class: 'receipt-card__step-detail', text: step.detail }));
    if (step.durationText) {
      main.append(el('div', { class: 'receipt-card__step-meta', text: `耗时 ${step.durationText}` }));
    }
    list.append(
      el(
        'li',
        { class: 'receipt-card__step', attrs: { 'data-status': step.status.key } },
        main,
        el(
          'span',
          { class: 'receipt-card__step-status', attrs: { 'data-status': step.status.key } },
          statusDot(),
          el('span', { text: step.status.label }),
        ),
      ),
    );
  }
  return sectionNode('步骤', 'list', model.steps.length, list);
}

function citationsSection(model, { onOpen, onVerify }) {
  const list = el('ul', { class: 'receipt-card__citations' });
  for (const cite of model.citations) {
    const top = el(
      'div',
      { class: 'receipt-card__cite-top' },
      el(
        'span',
        { class: 'receipt-card__cite-status', attrs: { 'data-status': cite.status.key } },
        statusDot(),
        el('span', { text: cite.status.label }),
      ),
    );
    if (typeof onVerify === 'function' && cite.safe) {
      top.append(
        el(
          'button',
          {
            class: 'receipt-card__verify',
            type: 'button',
            attrs: { 'aria-label': `核验引用：${cite.label}`, title: '核验该引用' },
            on: { click: () => onVerify(cite.url, cite) },
          },
          svgIcon('shield', 12),
          el('span', { text: '核验' }),
        ),
      );
    }
    const main = el(
      'div',
      { class: 'receipt-card__cite-main' },
      linkNode({
        url: cite.url,
        safe: cite.safe,
        label: cite.label,
        item: cite,
        onOpen,
        className: 'receipt-card__cite-link',
      }),
      el('div', { class: 'receipt-card__cite-url', text: displayUrl(cite.url, 84), attrs: { title: cite.url } }),
    );
    const footParts = [];
    if (cite.status.key === 'visited' && cite.visitedAt) {
      footParts.push(el('span', { class: 'receipt-card__cite-meta', text: `打开时间 ${cite.visitedAt}` }));
    }
    if (cite.status.key === 'seen') {
      footParts.push(
        el('span', {
          class: 'receipt-card__cite-meta',
          text: `来源：${cite.viaText || '搜索结果'} · 本次浏览器未打开`,
        }),
      );
    }
    if (cite.status.key === 'unverified') {
      footParts.push(el('span', { class: 'receipt-card__cite-hint', text: '本次浏览器未打开此链接' }));
    }
    list.append(
      el(
        'li',
        {
          class: `receipt-card__cite receipt-card__cite--${cite.status.key}`,
          attrs: { 'data-status': cite.status.key },
        },
        top,
        main,
        footParts.length ? el('div', { class: 'receipt-card__cite-foot' }, footParts) : null,
      ),
    );
  }
  return sectionNode('引用来源', 'globe', model.citations.length, list);
}

function visitedSection(model, { onOpen }) {
  const list = el('ul', { class: 'receipt-card__visits' });
  for (const visit of model.visited) {
    const main = el(
      'div',
      { class: 'receipt-card__visit-main' },
      linkNode({
        url: visit.url,
        safe: visit.safe,
        label: displayUrl(visit.url, 64),
        item: visit,
        onOpen,
        className: 'receipt-card__visit-link',
      }),
      visit.title ? el('span', { class: 'receipt-card__visit-title', text: visit.title }) : null,
    );
    list.append(
      el(
        'li',
        { class: 'receipt-card__visit' },
        main,
        el('span', { class: 'receipt-card__visit-time', text: visit.time || '时间未记录' }),
      ),
    );
  }
  return sectionNode('浏览轨迹', 'eye', model.visited.length, list);
}

function seenSection(model, { onOpen }) {
  const list = el('ul', { class: 'receipt-card__seen-list' });
  for (const entry of model.seen) {
    list.append(
      el(
        'li',
        { class: 'receipt-card__seen' },
        linkNode({
          url: entry.url,
          safe: entry.safe,
          label: displayUrl(entry.url, 64),
          item: entry,
          onOpen,
          className: 'receipt-card__seen-link',
        }),
        el('div', { class: 'receipt-card__seen-meta' },
          el('span', {
            class: 'receipt-card__seen-hint',
            text: `来源：${entry.viaText || '搜索结果'} · 本次浏览器未打开`,
          }),
        ),
      ),
    );
  }
  return sectionNode('搜索结果中见到', 'search', model.seen.length, list);
}

function summarySection(model) {
  return sectionNode(
    '最终答复摘要',
    'newspaper',
    undefined,
    el('p', { class: 'receipt-card__summary-text', text: model.summaryText }),
  );
}

/** Deduplicated sources/citations/visits that survived a failed task. */
function partialSourcesOf(model) {
  const out = [];
  const seen = new Set();
  for (const list of [model.citations, model.visited, model.seen]) {
    for (const entry of list) {
      const key = urlKey(entry.url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({
        url: entry.url,
        safe: entry.safe,
        label: entry.label || (entry.safe ? hostOf(entry.url) : displayUrl(entry.url)),
        item: entry,
      });
    }
  }
  return out;
}

/**
 * v57-failreceipt: failure receipts show what was already collected (successful
 * steps + obtained sources) and the automated diagnosis hints. Only called for
 * failed receipts; successful receipts render exactly as before.
 */
function failureSections(model, { onOpen, onRetry } = {}) {
  const successfulSteps = model.steps.filter((step) => step.status.key === 'success');
  const sources = partialSourcesOf(model);
  const partialCount = successfulSteps.length + sources.length;

  const partialBody = el('div', { class: 'receipt-card__partial-body' });
  if (successfulSteps.length) {
    const stepList = el('ul', { class: 'receipt-card__partial-list' });
    for (const step of successfulSteps) {
      stepList.append(
        el(
          'li',
          { class: 'receipt-card__partial-item receipt-card__partial-step' },
          el('span', { class: 'receipt-card__partial-step-label', text: step.label }),
          step.tool ? el('code', { class: 'receipt-card__step-tool', text: step.tool }) : null,
        ),
      );
    }
    partialBody.append(
      el(
        'div',
        { class: 'receipt-card__partial-group' },
        el('div', {
          class: 'receipt-card__partial-group-title',
          text: `成功的步骤（${successfulSteps.length}）`,
        }),
        stepList,
      ),
    );
  }
  if (sources.length) {
    const sourceList = el('ul', { class: 'receipt-card__partial-list' });
    for (const source of sources) {
      sourceList.append(
        el(
          'li',
          { class: 'receipt-card__partial-item receipt-card__partial-source' },
          linkNode({
            url: source.url,
            safe: source.safe,
            label: source.label,
            item: source.item,
            onOpen,
            className: 'receipt-card__partial-link',
          }),
        ),
      );
    }
    partialBody.append(
      el(
        'div',
        { class: 'receipt-card__partial-group' },
        el('div', {
          class: 'receipt-card__partial-group-title',
          text: `已拿到的来源（${sources.length}）`,
        }),
        sourceList,
      ),
    );
  }
  if (!successfulSteps.length && !sources.length) {
    partialBody.append(
      el('p', {
        class: 'receipt-card__partial-empty',
        text: '暂无已拿到的部分成果（没有成功的步骤或来源）。',
      }),
    );
  }

  const diagnosis = model.diagnosis || {
    kind: null,
    kindLabel: '',
    hints: DEFAULT_FAILURE_HINTS,
    partial: null,
  };
  const hints = diagnosis.hints.length ? diagnosis.hints : DEFAULT_FAILURE_HINTS;
  const diagnosisBody = el('div', { class: 'receipt-card__diagnosis-body' });
  if (diagnosis.kindLabel) {
    diagnosisBody.append(
      el('div', {
        class: 'receipt-card__diagnosis-kind',
        text: `可能的原因：${diagnosis.kindLabel}`,
      }),
    );
  }
  if (model.errorText) {
    diagnosisBody.append(
      el('div', {
        class: 'receipt-card__diagnosis-error',
        text: `错误信息：${model.errorText}`,
        attrs: { title: model.errorText },
      }),
    );
  }
  const hintList = el('ul', { class: 'receipt-card__diagnosis-hints' });
  for (const hint of hints) {
    hintList.append(el('li', { class: 'receipt-card__diagnosis-hint', text: hint }));
  }
  diagnosisBody.append(
    el(
      'div',
      { class: 'receipt-card__diagnosis-hints-wrap' },
      el('div', { class: 'receipt-card__diagnosis-subtitle', text: '建议' }),
      hintList,
    ),
    el('div', {
      class: 'receipt-card__diagnosis-retry',
      text: `重试建议：${retrySuggestion(diagnosis.kind)}`,
    }),
  );
  // v6.4 (P0-3): turn the diagnosis advice into an actionable retry. The
  // handler is injected by createReceiptCard (ctx.actions.retryRun) or by a
  // direct renderReceipt({ onRetryRun }) caller; no handler => no dead button.
  if (typeof onRetry === 'function') {
    diagnosisBody.append(
      el(
        'div',
        { class: 'receipt-card__diagnosis-actions' },
        el(
          'button',
          {
            class: 'receipt-card__run-retry',
            type: 'button',
            attrs: { title: '重试本次任务', 'aria-label': '重试本次任务' },
            on: {
              click: () => {
                try {
                  const result = onRetry(model.taskId);
                  if (result && typeof result.catch === 'function') result.catch(() => {});
                } catch {
                  /* retry errors are surfaced by the action / card */
                }
              },
            },
          },
          svgIcon('refresh', 12),
          el('span', { text: '重试' }),
        ),
      ),
    );
  }

  return [
    sectionNode(
      '部分成果',
      'layers',
      partialCount || undefined,
      partialBody,
      'receipt-card__section--partial',
    ),
    sectionNode(
      '失败诊断',
      'alert-triangle',
      undefined,
      diagnosisBody,
      'receipt-card__section--diagnosis',
    ),
  ];
}

/**
 * Pure renderer: build a receipt card node (collapsed by default).
 * @param {object|null} receipt
 * @param {{onOpen?:Function,onVerify?:Function,onRetryRun?:Function,onProof?:Function,open?:boolean,onToggle?:Function}} [options]
 *   onOpen(url, item) fires when a citation/visited link is clicked (if omitted
 *   the anchor opens natively); onVerify(url, citation) fires from the 核验
 *   button (button is only rendered when the handler exists); onRetryRun(taskId)
 *   renders the v6.4 retry button in a failed receipt's diagnosis section;
 *   onProof(receiptId) → Promise<{valid, reason?, rootHash?}> drives the v84
 *   「验证回执」 button (hash chain + Ed25519 signature); open/onToggle are
 *   optional extras used by the stateful factory to preserve expansion.
 * @returns {HTMLElement}
 */
export function renderReceipt(receipt, options = {}) {
  const opts = asObject(options) || {};
  const onOpen = typeof opts.onOpen === 'function' ? opts.onOpen : null;
  const onVerify = typeof opts.onVerify === 'function' ? opts.onVerify : null;
  const onRetryRun = typeof opts.onRetryRun === 'function' ? opts.onRetryRun : null;
  const onProof = typeof opts.onProof === 'function' ? opts.onProof : null;
  const model = normalizeReceipt(receipt);
  if (!model) {
    return stateCard({
      kind: 'empty',
      icon: 'info',
      title: '暂无任务回执',
      hint: '任务完成后，这里会显示浏览轨迹与引用核验。',
    });
  }

  const summaryEl = el(
    'summary',
    { class: 'receipt-card__summary' },
    el('span', { class: 'receipt-card__summary-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('history', 16)),
    el(
      'span',
      { class: 'receipt-card__summary-main' },
      el(
        'span',
        { class: 'receipt-card__summary-top' },
        el('span', { class: 'receipt-card__title', text: model.title, attrs: { title: model.title } }),
        el(
          'span',
          { class: 'receipt-card__status', attrs: { 'data-status': model.status.key } },
          svgIcon(model.status.icon, 12),
          el('span', { text: model.status.label }),
        ),
      ),
      el(
        'span',
        { class: 'receipt-card__summary-meta' },
        model.durationText
          ? el(
              'span',
              { class: 'receipt-card__meta-item' },
              svgIcon('clock', 12),
              el('span', { text: `耗时 ${model.durationText}` }),
            )
          : null,
        el('span', { class: 'receipt-card__meta-item receipt-card__counts', text: model.countsText }),
      ),
    ),
    el('span', { class: 'receipt-card__chevron', attrs: { 'aria-hidden': 'true' } }, svgIcon('chevron-down', 16)),
  );

  const body = el('div', { class: 'receipt-card__body' });
  if (model.status.key === 'failed') {
    for (const node of failureSections(model, { onOpen, onRetry: onRetryRun })) body.append(node);
  }
  if (model.steps.length) body.append(stepsSection(model));
  if (model.citations.length) body.append(citationsSection(model, { onOpen, onVerify }));
  if (model.visited.length) body.append(visitedSection(model, { onOpen }));
  if (model.seen.length) body.append(seenSection(model, { onOpen }));
  if (model.summaryText) body.append(summarySection(model));
  if (onProof && model.id) body.append(proofSection(model.id, onProof));
  if (model.steps.length || model.citations.length || model.visited.length || model.seen.length) {
    body.append(
      el('div', {
        class: 'receipt-card__footnote',
        text: '仅统计本次任务中 agent 的浏览器工具轨迹，不包含你手动打开的页面。',
      }),
    );
  }

  const details = el(
    'details',
    {
      class: 'receipt-card__details',
      open: opts.open === true,
      on: typeof opts.onToggle === 'function' ? { toggle: opts.onToggle } : undefined,
    },
    summaryEl,
    body,
  );

  return el(
    'section',
    {
      class: `receipt-card receipt-card--${model.status.key}`,
      attrs: { 'aria-label': `任务回执：${model.title}`, 'data-status': model.status.key },
    },
    details,
  );
}

/* ---------- API result extraction ---------- */

function listFromResult(result) {
  if (Array.isArray(result)) return result;
  const obj = asObject(result);
  if (!obj) return null;
  if (obj.ok === false) return null;
  for (const key of ['receipts', 'items', 'list', 'data']) {
    if (Array.isArray(obj[key])) return obj[key];
  }
  const data = asObject(obj.data);
  if (data) {
    for (const key of ['receipts', 'items', 'list']) {
      if (Array.isArray(data[key])) return data[key];
    }
  }
  return null;
}

function unwrapSingle(result) {
  const obj = asObject(result);
  if (!obj) return null;
  if (obj.ok === false) return null;
  if (asObject(obj.receipt)) return obj.receipt;
  // v52 GET /api/mirror/receipts/:id returns { ok: true, item: {...} }.
  if (asObject(obj.item)) return obj.item;
  const data = asObject(obj.data);
  if (data) {
    if (asObject(data.receipt)) return data.receipt;
    if (asObject(data.item)) return data.item;
    if (data.visited || data.citations || data.steps || data.finalText || data.summary) return data;
  }
  return obj;
}

/**
 * The repo api-client (v52) defines `listReceipts({ conversationId, limit })`
 * while simple callers/mocks may expose `listReceipts(conversationId)`.
 * Detect a destructured options-object first parameter and call accordingly.
 */
function wantsOptionsObject(fn) {
  try {
    const source = Function.prototype.toString.call(fn).trim();
    return /^[^(]*\(\s*\{/.test(source);
  } catch {
    return false;
  }
}

function callListReceipts(api, conversationId) {
  const fn = api && api.listReceipts;
  if (typeof fn !== 'function') return Promise.reject(new Error('listReceipts 不可用'));
  if (wantsOptionsObject(fn)) {
    return Promise.resolve(fn(conversationId ? { conversationId } : undefined));
  }
  return Promise.resolve(conversationId ? fn(conversationId) : fn());
}

function newestReceipt(items) {
  let best = null;
  let bestTime = -Infinity;
  for (const item of items) {
    const obj = asObject(item);
    if (!obj) continue;
    const time = toMs(obj.createdAt ?? obj.ts ?? obj.finishedAt ?? 0);
    const numeric = Number.isFinite(time) ? time : 0;
    if (!best || numeric > bestTime) {
      best = obj;
      bestTime = numeric;
    }
  }
  return best;
}

function pickReceiptFromResult(result, taskId) {
  if (!result) return null;
  const list = listFromResult(result);
  if (list) {
    const items = list.map(asObject).filter(Boolean);
    if (taskId) {
      return items.find((entry) => String(entry.taskId ?? entry.id ?? '') === taskId) || null;
    }
    return newestReceipt(items);
  }
  return unwrapSingle(result);
}

function errorSummary(error) {
  const raw =
    error && typeof error === 'object'
      ? firstString(error.message, error.error, error.reason)
      : typeof error === 'string'
        ? error
        : '';
  const text = clampInline(raw, 120);
  return text ? `回执加载失败：${text}` : '回执暂时无法加载，请稍后重试。';
}

/* ---------- stateful component ---------- */

/* ---------- v84-proof: proof fetch / verify fallback ---------- */

const PROOF_USER_KEY = 'muse.mirror.userId.v3';
const PROOF_TENANT_KEY = 'muse.mirror.tenantId.v3';
const PROOF_SESSION_KEY = 'muse.mirror.sessionToken.v3';

/** Same identity headers the api-client sends (used only when api.getProof /
 *  api.verifyProof are not provided by the host). */
function proofIdentityHeaders() {
  const headers = { Accept: 'application/json' };
  try {
    const userId = window.localStorage.getItem(PROOF_USER_KEY) || '';
    const tenantId = window.localStorage.getItem(PROOF_TENANT_KEY) || '';
    if (userId) headers['X-User-Id'] = userId;
    if (tenantId) headers['X-Tenant-Id'] = tenantId;
  } catch { /* storage unavailable */ }
  try {
    const token = window.sessionStorage.getItem(PROOF_SESSION_KEY) || '';
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch { /* storage unavailable */ }
  return headers;
}

async function proofFetchJson(url, { method = 'GET', body } = {}) {
  const headers = proofIdentityHeaders();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await globalThis.fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'omit',
    cache: 'no-store',
  });
  let payload = null;
  try {
    const text = await response.text();
    payload = text ? JSON.parse(text) : null;
  } catch { payload = null; }
  if (!response.ok) {
    const detail = payload && (payload.message || payload.error)
      ? String(payload.message || payload.error)
      : `HTTP ${response.status}`;
    throw new Error(detail);
  }
  return payload;
}

/** Accept {proof}, a bare proof object, or the GET /proof response. */
function proofFromResult(result) {
  const obj = asObject(result);
  if (!obj) return null;
  if (asObject(obj.proof)) return obj.proof;
  if (Array.isArray(obj.chain) && typeof obj.signature === 'string') return obj;
  return null;
}

/**
 * Create a stateful receipt card for the chat stream.
 * `update(state)` accepts one of:
 *   - { receipt } / { message: { taskId, conversationId, receipt? } }
 *   - { taskId, conversationId } → fetches ctx.api.getReceipt(taskId)
 *   - { conversationId } → fetches ctx.api.listReceipts(conversationId)
 *   - { receipts: { [taskId]: receipt } } (session snapshot map)
 *   - a receipt object itself
 * Failure/missing APIs render an empty state; request failures render a
 * retryable error state. `setReceipt(receipt)` renders an explicit receipt.
 *
 * @param {{api?:object,toast?:Function,onOpen?:Function,onVerify?:Function,taskId?:string,conversationId?:string}} [ctx]
 * @returns {{el:HTMLElement,update:Function,setReceipt:Function}}
 */
export function createReceiptCard(ctx) {
  const apiCtx = asObject(ctx) || {};
  const host = el('div', { class: 'receipt-card-host' });

  let receipt = null;
  let phase = 'empty'; // empty | loading | ready | error
  let emptyHint = '任务完成后，这里会显示浏览轨迹与引用核验。';
  let errorHint = '';
  let expanded = false;
  let reqSeq = 0;
  let attemptedKey = '';
  let currentTaskId = '';
  let currentConversationId = '';
  let lastShownTaskId = '';

  /** v77 (P1-2): the dedupe key includes the conversation so the same taskId
      in two conversations can never reuse the other conversation's result. */
  function attemptKeyFor(taskId, conversationId) {
    if (taskId) return `task:${conversationId || ''}:${taskId}`;
    return conversationId ? `conv:${conversationId}` : '';
  }

  function notify(message, kind) {
    try {
      if (typeof apiCtx.toast === 'function') apiCtx.toast(message, kind || 'info');
    } catch {
      /* toast must never break the card */
    }
  }

  function wrapHandler(name) {
    const handler = apiCtx[name];
    if (typeof handler !== 'function') return null;
    return (url, item) => {
      try {
        const result = handler(url, item);
        if (result && typeof result.catch === 'function') {
          result.catch((error) => {
            const detail = error && error.message ? String(error.message) : '操作失败';
            notify(`${name === 'onVerify' ? '核验' : '打开链接'}失败：${detail}`, 'error');
          });
        }
      } catch (error) {
        const detail = error && error.message ? String(error.message) : '操作失败';
        notify(`${name === 'onVerify' ? '核验' : '打开链接'}失败：${detail}`, 'error');
      }
    };
  }

  const onOpenHandler = wrapHandler('onOpen');
  const onVerifyHandler = wrapHandler('onVerify');

  // v6.4 (P0-3): the failure diagnosis retry button delegates to the app's
  // ctx.actions.retryRun(taskId) (retryTask is accepted as an alias). The
  // action is read at click/render time because ctx.actions is assigned after
  // the component is created in app.js.
  function retryRunAction() {
    const actions = asObject(apiCtx.actions);
    if (actions && typeof actions.retryRun === 'function') return actions.retryRun;
    if (actions && typeof actions.retryTask === 'function') return actions.retryTask;
    if (typeof apiCtx.onRetry === 'function') return apiCtx.onRetry;
    return null;
  }

  function receiptTaskId() {
    const raw = asObject(receipt) || {};
    const task = asObject(raw.task) || {};
    return cleanId(raw.taskId ?? task.taskId ?? '') || '';
  }

  // v84-proof: fetch the signed proof for one receipt, then ask the gateway
  // (pinned key) to verify its hash chain + Ed25519 signature. Hosts may wire
  // api.getProof / api.verifyProof; otherwise use the same-origin endpoints.
  async function runReceiptProof(receiptId) {
    const id = cleanId(receiptId);
    if (!id) throw new Error('缺少回执 ID');
    const api = asObject(apiCtx.api);
    let raw = null;
    if (api && typeof api.getProof === 'function') {
      raw = await api.getProof(id);
    } else {
      raw = await proofFetchJson(`/api/mirror/receipts/${encodeURIComponent(id)}/proof`);
    }
    const proof = proofFromResult(raw);
    if (!proof) throw new Error('回执证明格式无效');
    let verified = null;
    if (api && typeof api.verifyProof === 'function') {
      verified = await api.verifyProof(proof);
    } else {
      verified = await proofFetchJson('/api/mirror/proof/verify', {
        method: 'POST',
        body: { proof },
      });
    }
    const result = asObject(verified);
    return {
      valid: Boolean(result && (result.valid === true || (result.valid === undefined && result.ok === true))),
      reason: result && result.reason ? String(result.reason) : '',
      rootHash: result && result.rootHash ? String(result.rootHash) : (proof.rootHash || ''),
    };
  }

  function handleRetryRun(taskId) {
    const handler = retryRunAction();
    const id = cleanId(taskId) || currentTaskId || receiptTaskId();
    if (!handler || !id) {
      notify('暂时无法重试该任务。', 'warn');
      return false;
    }
    try {
      const result = handler(id);
      if (result && typeof result.catch === 'function') {
        result.catch((error) => {
          const detail = error && error.message ? String(error.message) : '操作失败';
          notify(`重试失败：${detail}`, 'error');
        });
      }
      return true;
    } catch (error) {
      const detail = error && error.message ? String(error.message) : '操作失败';
      notify(`重试失败：${detail}`, 'error');
      return false;
    }
  }

  function handleToggle(event) {
    const target = event && event.target;
    if (target && typeof target.open === 'boolean') expanded = target.open;
    else expanded = !expanded;
  }

  function render() {
    clear(host);
    if (phase === 'ready' && receipt) {
      const options = { open: expanded, onToggle: handleToggle };
      if (onOpenHandler) options.onOpen = onOpenHandler;
      if (onVerifyHandler) options.onVerify = onVerifyHandler;
      if (retryRunAction()) options.onRetryRun = handleRetryRun;
      options.onProof = runReceiptProof;
      host.append(renderReceipt(receipt, options));
      return;
    }
    if (phase === 'loading') {
      host.append(
        stateCard({
          kind: 'loading',
          icon: 'clock',
          title: '正在加载任务回执…',
          hint: '正在读取本次任务的浏览轨迹与引用核验。',
        }),
      );
      return;
    }
    if (phase === 'error') {
      host.append(
        stateCard({
          kind: 'error',
          icon: 'alert-triangle',
          title: '回执加载失败',
          hint: errorHint || '回执暂时无法加载，请稍后重试。',
          onRetry: retry,
        }),
      );
      return;
    }
    host.append(
      stateCard({
        kind: 'empty',
        icon: 'info',
        title: '暂无任务回执',
        hint: emptyHint,
      }),
    );
  }

  function setReceipt(next) {
    const model = normalizeReceipt(next);
    if (!model) {
      receipt = null;
      phase = 'empty';
      emptyHint = '该任务暂无回执记录。';
      attemptedKey = '';
      render();
      return;
    }
    const taskId = model.taskId || '';
    if (lastShownTaskId && taskId && taskId !== lastShownTaskId) expanded = false;
    lastShownTaskId = taskId;
    receipt = next;
    phase = 'ready';
    render();
  }

  async function load(key, taskId, conversationId) {
    const api = asObject(apiCtx.api);
    if (!api) {
      phase = 'empty';
      receipt = null;
      emptyHint = '当前版本暂未提供任务回执。';
      render();
      return;
    }
    const seq = ++reqSeq;
    currentTaskId = taskId;
    currentConversationId = conversationId;
    expanded = false;
    phase = 'loading';
    errorHint = '';
    render();

    const hasGet = typeof api.getReceipt === 'function';
    const hasList = typeof api.listReceipts === 'function';
    let result = null;
    let picked = null;

    try {
      if (taskId && hasGet) {
        try {
          result = await api.getReceipt(taskId);
          picked = pickReceiptFromResult(result, taskId);
        } catch (error) {
          // v52 getReceipt looks up a receipt id while callers usually know the
          // taskId; when listReceipts is wired, fall back to the scoped list.
          if (!hasList) throw error;
        }
      }
      if (!picked && hasList) {
        result = await callListReceipts(api, conversationId);
        picked = pickReceiptFromResult(result, taskId);
      }
      if (seq !== reqSeq) return;
    } catch (error) {
      if (seq !== reqSeq) return;
      receipt = null;
      phase = 'error';
      errorHint = errorSummary(error);
      render();
      return;
    }

    if (seq !== reqSeq) return;
    if (picked && normalizeReceipt(picked)) {
      setReceipt(picked);
      return;
    }
    receipt = null;
    phase = 'empty';
    emptyHint = '该任务暂无回执记录。';
    render();
  }

  function retry() {
    const taskId = currentTaskId;
    const conversationId = currentConversationId;
    if (!taskId && !conversationId) return;
    attemptedKey = attemptKeyFor(taskId, conversationId);
    void load(attemptedKey, taskId, conversationId);
  }

  function update(state) {
    const input = asObject(state) || {};
    const message = asObject(input.message) || {};
    const rawMap = asObject(input.receipts);
    let inline = asObject(input.receipt) || asObject(message.receipt);
    if (!inline) {
      const looksLikeReceipt =
        (input.visited || input.citations || input.steps || input.finalText || input.summary) &&
        !input.messages &&
        !input.message;
      if (looksLikeReceipt) inline = input;
    }
    const taskId = firstId(input.taskId, message.taskId, inline && inline.taskId, apiCtx.taskId);
    const conversationId = firstId(
      input.conversationId,
      message.conversationId,
      inline && inline.conversationId,
      apiCtx.conversationId,
    );

    if (inline) {
      currentTaskId = taskId;
      currentConversationId = conversationId;
      attemptedKey = attemptKeyFor(taskId, conversationId);
      setReceipt(inline);
      return;
    }

    if (rawMap) {
      let mapped = null;
      if (taskId && asObject(rawMap[taskId])) {
        mapped = rawMap[taskId];
      } else if (!taskId) {
        const candidates = Object.values(rawMap)
          .map(asObject)
          .filter(Boolean);
        mapped = newestReceipt(candidates);
      }
      if (mapped) {
        currentTaskId = taskId || cleanId(mapped.taskId || '');
        currentConversationId = conversationId;
        attemptedKey = currentTaskId && taskId ? attemptKeyFor(taskId, conversationId) : '';
        setReceipt(mapped);
        return;
      }
    }

    currentTaskId = taskId;
    currentConversationId = conversationId;
    const api = asObject(apiCtx.api);
    const canGet = Boolean(api && typeof api.getReceipt === 'function');
    const canList = Boolean(api && typeof api.listReceipts === 'function');
    if (!canGet && !canList) {
      reqSeq++;
      attemptedKey = '';
      receipt = null;
      phase = 'empty';
      emptyHint = '当前版本暂未提供任务回执接口。';
      render();
      return;
    }
    const key = attemptKeyFor(taskId, conversationId);
    if (!key) {
      reqSeq++;
      attemptedKey = '';
      receipt = null;
      phase = 'empty';
      emptyHint = '任务完成后，这里会显示浏览轨迹与引用核验。';
      render();
      return;
    }
    if (key === attemptedKey) return;
    attemptedKey = key;
    void load(key, taskId, conversationId);
  }

  return { el: host, update, setReceipt };
}

export default createReceiptCard;
