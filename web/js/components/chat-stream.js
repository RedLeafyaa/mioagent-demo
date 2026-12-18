/* ==========================================================================
   MioAgent v2 — chat stream: bubbles, real task steps, Sentinel approvals
   ========================================================================== */

import {
  el,
  clear,
  svgIcon,
  formatClock,
  shortId,
  captureFocusKey,
  restoreFocusKey,
} from '../utils/dom.js';
import { renderMarkdown, isImageFileUrl } from '../utils/markdown.js';
import { createAskUserCard } from './ask-user-card.js';
import { createPlanReview } from './plan-review.js';
import { createArtifactStrip } from './artifact-strip.js';
import { createReceiptCard } from './receipt-card.js';
import { createGraderCard } from './grader-card.js';

const URL_PATTERN = /https?:\/\/[^\s)」』]+/g;
const URL_TRAILING_PUNCTUATION = /[.,;:!?*。，；：！？]+$/;

/** Extract at most six unique http(s) URLs from message text. */
function extractSources(text) {
  const matches = String(text || '').match(URL_PATTERN) || [];
  const seen = new Set();
  const sources = [];
  for (const match of matches) {
    const url = match.replace(URL_TRAILING_PUNCTUATION, '');
    if (!url || seen.has(url)) continue;
    // v42: bare image URLs are rendered as preview cards by markdown.js;
    // including them again as "来源" chips would duplicate the same picture.
    if (isImageFileUrl(url)) continue;
    let label = '';
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      label = parsed.hostname.replace(/^www\./i, '');
    } catch {
      continue;
    }
    if (!label) continue;
    seen.add(url);
    sources.push({ url, label });
    if (sources.length >= 6) break;
  }
  return sources;
}

function sourcesNode(sources) {
  const row = el(
    'div',
    { class: 'msg__sources', attrs: { 'aria-label': '来源' } },
    el(
      'span',
      { class: 'msg__sources-label' },
      svgIcon('globe', 12),
      el('span', { text: '来源' }),
    ),
  );
  for (const source of sources) {
    row.append(
      el('a', {
        class: 'msg__source',
        attrs: {
          href: source.url,
          target: '_blank',
          rel: 'noopener noreferrer',
          title: source.url,
        },
        text: source.label,
      }),
    );
  }
  return row;
}

// v5.1 — personal-history references injected into the prompt. The gateway
// broadcasts `knowledge.applied` before the answer; app.js stores hits by
// taskId, and the agent bubble for that task renders them as 《title》 chips.
const KNOWLEDGE_PREVIEW = 3;
const expandedKnowledge = new Set();
const openKnowledgeSnippets = new Set();

function knowledgeRowKey(message) {
  return message && message.taskId ? String(message.taskId) : String((message && message.id) || '');
}

function knowledgeNode(message, state) {
  const applied =
    message && message.taskId && state && state.knowledgeApplied
      ? state.knowledgeApplied[message.taskId]
      : null;
  const hits =
    applied && Array.isArray(applied.hits)
      ? applied.hits.filter((hit) => hit && (hit.title || hit.snippet))
      : [];
  if (!hits.length) return null;
  const rowKey = knowledgeRowKey(message);
  const showAll = expandedKnowledge.has(rowKey);
  const visible = hits.slice(0, showAll ? hits.length : KNOWLEDGE_PREVIEW);
  const wrap = el('div', { class: 'msg__knowledge-wrap' });
  const row = el(
    'div',
    { class: 'msg__sources msg__knowledge', attrs: { 'aria-label': '参考资料' } },
    el(
      'span',
      { class: 'msg__sources-label' },
      svgIcon('newspaper', 12),
      el('span', { text: '参考资料' }),
    ),
  );
  const openEntries = [];
  visible.forEach((hit, index) => {
    const key = `${rowKey}:${index}`;
    const open = openKnowledgeSnippets.has(key);
    if (open) openEntries.push(hit);
    const title = String(hit.title || '未命名资料');
    row.append(
      el(
        'button',
        {
          class: `msg__knowledge-chip${open ? ' is-open' : ''}`,
          type: 'button',
          dataset: { focusKey: `knowledge:${key}` },
          attrs: {
            title: hit.snippet || title,
            'aria-expanded': String(open),
          },
          on: {
            click: () => {
              if (openKnowledgeSnippets.has(key)) openKnowledgeSnippets.delete(key);
              else openKnowledgeSnippets.add(key);
              if (typeof forceUpdateRef === 'function') forceUpdateRef();
            },
          },
        },
        el('span', { class: 'msg__knowledge-title', text: `《${title}》` }),
      ),
    );
  });
  if (hits.length > KNOWLEDGE_PREVIEW) {
    row.append(
      el(
        'button',
        {
          class: 'msg__knowledge-more',
          type: 'button',
          dataset: { focusKey: `knowledge-more:${rowKey}` },
          attrs: {
            title: showAll ? '收起参考资料' : '显示全部参考资料',
            'aria-expanded': String(showAll),
          },
          on: {
            click: () => {
              if (expandedKnowledge.has(rowKey)) expandedKnowledge.delete(rowKey);
              else expandedKnowledge.add(rowKey);
              if (typeof forceUpdateRef === 'function') forceUpdateRef();
            },
          },
        },
        el('span', { text: showAll ? '收起' : `更多 ${hits.length - KNOWLEDGE_PREVIEW}` }),
      ),
    );
  }
  wrap.append(row);
  if (openEntries.length) {
    const snippets = el('div', { class: 'msg__knowledge-snippets' });
    for (const hit of openEntries) {
      const title = String(hit.title || '未命名资料');
      snippets.append(
        el(
          'div',
          { class: 'msg__knowledge-snippet' },
          el(
            'div',
            { class: 'msg__knowledge-snippet-head' },
            el('span', { class: 'msg__knowledge-snippet-title', text: `《${title}》` }),
            hit.sourceType
              ? el('span', { class: 'msg__knowledge-snippet-meta', text: String(hit.sourceType) })
              : null,
          ),
          el('p', {
            class: 'msg__knowledge-snippet-text',
            text: hit.snippet || '（没有可展示的摘要）',
          }),
        ),
      );
    }
    wrap.append(snippets);
  }
  return wrap;
}

function actionButton(message, { action, icon, label, iconClass, run }) {
  const messageId = message && message.id ? String(message.id) : '';
  return el(
    'button',
    {
      class: 'msg__action',
      type: 'button',
      dataset: { focusKey: `msg-action:${messageId}:${action}` },
      attrs: { title: label, 'aria-label': label },
      on: { click: run },
    },
    svgIcon(icon, 13, iconClass || ''),
    el('span', { class: 'msg__action-label', text: label }),
  );
}

function agentActions(message) {
  return el(
    'div',
    { class: 'msg__actions', attrs: { role: 'group', 'aria-label': '消息操作' } },
    actionButton(message, {
      action: 'copy',
      icon: 'layers',
      label: '复制',
      run: () => ctxActions?.copyMessage?.(message),
    }),
    actionButton(message, {
      action: 'retry',
      icon: 'refresh',
      label: '重试',
      run: () => ctxActions?.retryMessage?.(message),
    }),
    actionButton(message, {
      action: 'up',
      icon: 'arrow-up',
      label: '赞',
      run: () => ctxActions?.rateMessage?.(message, 'up'),
    }),
    actionButton(message, {
      action: 'down',
      icon: 'arrow-up',
      iconClass: 'msg__action-icon--down',
      label: '踩',
      run: () => ctxActions?.rateMessage?.(message, 'down'),
    }),
    actionButton(message, {
      action: 'share',
      icon: 'share',
      label: '分享',
      run: () => ctxActions?.shareMessage?.(message),
    }),
  );
}

function userActions(message) {
  return el(
    'div',
    { class: 'msg__actions', attrs: { role: 'group', 'aria-label': '消息操作' } },
    actionButton(message, {
      action: 'edit',
      icon: 'pencil',
      label: '编辑',
      run: () => ctxActions?.editMessage?.(message),
    }),
  );
}

function messageNode(message, state) {
  if (message.role === 'system') {
    const cls =
      message.kind === 'error'
        ? 'msg__system is-error'
        : message.kind === 'preview'
          ? 'msg__system is-preview'
          : 'msg__system';
    return el('div', { class: 'msg msg--system' }, el('div', { class: cls, text: message.text }));
  }
  if (message.role === 'user') {
    const body = el('div', { class: 'msg__body' });
    body.append(el('div', { class: 'msg__bubble', text: message.text }));
    if (/^(嗨|你好|哈啰|hi|hello)/i.test(String(message.text || '').trim())) {
      body.append(el('span', { class: 'msg__reaction', attrs: { 'aria-label': '挥手回应' } }, svgIcon('sparkles', 15)));
    }
    if (message.pending) body.append(el('div', { class: 'msg__sending', text: '仍在发送中' }));
    body.append(userActions(message));
    return el('div', { class: 'msg msg--user' }, body);
  }

  const body = el('div', { class: 'msg__body' });
  body.append(el('div', { class: 'msg__bubble' }, renderMarkdown(message.text)));
  const sources = extractSources(message.text);
  if (sources.length) body.append(sourcesNode(sources));
  const knowledge = knowledgeNode(message, state);
  if (knowledge) body.append(knowledge);
  body.append(agentActions(message));
  if (Array.isArray(message.suggestions) && message.suggestions.length) {
    const list = el('div', { class: 'msg__suggestions' });
    for (const label of message.suggestions) {
      list.append(
        el(
          'button',
          {
            class: 'msg__suggestion',
            type: 'button',
            on: { click: () => ctxActions?.sendPrompt?.(label) },
          },
          el('span', { text: label }),
        ),
      );
    }
    body.append(list);
  }
  // v5.3 — task receipt slot (ROADMAP #10). A persistent card instance is
  // moved into this slot by syncReceiptCards() when the message carries a
  // taskId; messages without a taskId render no receipt.
  if (message.taskId) {
    body.append(
      el('div', {
        class: 'receipt-card-slot',
        dataset: { taskId: String(message.taskId) },
      }),
    );
    // v5.5 — independent grader slot (independent acceptance). The card is
    // moved into this slot by syncGraderCards() and stays hidden until a
    // grade exists; the original answer is never modified.
    body.append(
      el('div', {
        class: 'grader-card-slot',
        dataset: { taskId: String(message.taskId) },
      }),
    );
  }
  return el('div', { class: 'msg msg--agent' }, body);
}

const TOOL_LABELS = [
  [/browser_search/i, '搜索网页'],
  [/browser_navigate|navigate/i, '打开网页'],
  [/browser_extract|extract/i, '读取页面'],
  [/browser_locate|locate/i, '扫描页面元素'],
  [/browser_click|click/i, '点击'],
  [/browser_fill|fill/i, '填写表单'],
  [/browser_snapshot|snapshot/i, '查看页面'],
  [/browser_scroll|scroll/i, '滚动页面'],
  [/browser_screenshot|screenshot/i, '截取画面'],
  [/mcp__.*browser/i, '浏览器工具'],
];

function toolLabel(tool) {
  const value = String(tool || '');
  for (const [re, label] of TOOL_LABELS) if (re.test(value)) return label;
  return value.slice(0, 22) || '工具';
}

/* --------------------------------------------------------------------------
   v6.0 chat timeline — run-group state derivation (P0 #8–#13)

   The pure state helpers live in ../state/timeline.js when that module has
   been loaded (it is optional: this file ships safe local fallbacks with the
   same contracts, so the stream renders correctly before/without it).
   -------------------------------------------------------------------------- */

let timelineModule = null;
let timelineImportStarted = false;
let timelineReadyCallback = null;

function parseTimelineText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    const raw = value.text ?? value.summary ?? value.label ?? value.title ?? value.message ?? '';
    return typeof raw === 'string' ? raw.trim() : '';
  }
  return '';
}

function timelineLoadedInPage() {
  try {
    if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
      const entries = performance.getEntriesByType('resource') || [];
      if (entries.some((entry) => /\/state\/timeline\.js(\?|$)/.test(String((entry && entry.name) || '')))) {
        return true;
      }
    }
  } catch {
    /* performance may be unavailable in isolated tests */
  }
  return false;
}

// Only import when the page already knows the module (app.js loaded it).
// Probing a missing URL would produce a 404 network error during boot; the
// local fallbacks are behaviour-compatible until timeline.js ships.
function ensureTimeline() {
  if (timelineImportStarted || timelineModule) return;
  if (!timelineLoadedInPage()) return;
  timelineImportStarted = true;
  try {
    import('../state/timeline.js')
      .then((mod) => {
        timelineModule = mod && typeof mod === 'object' ? mod : null;
        const cb = timelineReadyCallback;
        timelineReadyCallback = null;
        if (typeof cb === 'function') {
          try {
            cb();
          } catch {
            /* ignore */
          }
        }
      })
      .catch(() => {
        timelineModule = null;
      });
  } catch {
    /* optional module */
  }
}

function timelineFn(name) {
  if (!timelineModule) return null;
  const fn = timelineModule[name];
  return typeof fn === 'function' ? fn : null;
}

function sequenceOf(value) {
  const seq = Number(value);
  return Number.isFinite(seq) ? seq : 0;
}

/** Normalize a taskRun from state.taskRuns (tolerates legacy status-only rows). */
function normalizeRunState(run) {
  if (!run || typeof run !== 'object') return null;
  const status = String(run.status || '');
  let terminal = Boolean(run.terminal) || status === 'done' || status === 'error';
  let outcome = run.outcome ? String(run.outcome) : '';
  if (!outcome) {
    if (status === 'done') outcome = 'done';
    else if (status === 'error') {
      const hay = `${run.errorCode || ''} ${run.errorText || ''}`;
      outcome = /timeout|timed[_\s-]?out|超时/i.test(hay) ? 'timeout' : 'failed';
    }
  }
  if (outcome === 'done' || outcome === 'failed' || outcome === 'cancelled' || outcome === 'timeout') {
    terminal = true;
  }
  return { ...run, status, terminal, outcome: outcome || null };
}

function fallbackFormatDuration(ms) {
  const total = Number(ms);
  if (!Number.isFinite(total) || total < 0) return '';
  const seconds = Math.round(total / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} 分 ${seconds % 60} 秒`;
}

function formatDurationMs(ms) {
  const fn = timelineFn('formatDuration');
  if (fn) {
    try {
      const out = parseTimelineText(fn(ms));
      if (out) return out;
    } catch {
      /* fall through */
    }
  }
  return fallbackFormatDuration(ms);
}

function formatElapsedClock(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function fallbackSummarizeActivity(entries) {
  const counts = new Map();
  let thinkCount = 0;
  for (const entry of entries || []) {
    if (!entry) continue;
    if (entry.kind === 'think') {
      thinkCount += 1;
      continue;
    }
    if (entry.kind !== 'step') continue;
    const payload = entry.payload || {};
    const name = toolLabel(payload.tool || payload.title || '');
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const parts = ordered.slice(0, 3).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  if (parts.length) return parts.join('、');
  if (thinkCount > 0) return '思考';
  return '';
}

function summarizeEntries(entries) {
  let out = '';
  const fn = timelineFn('summarizeActivity');
  if (fn) {
    try {
      out = parseTimelineText(fn(entries));
    } catch {
      out = '';
    }
  }
  if (!out) out = fallbackSummarizeActivity(entries);
  // Never present the old "思考 1" count as a primary summary.
  if (/^思考\s*\d+$/.test(out)) out = '思考';
  return out;
}

function activityCountsDetail(entries) {
  const counts = new Map();
  let thinkCount = 0;
  let toolCount = 0;
  for (const entry of entries || []) {
    if (!entry) continue;
    if (entry.kind === 'think') {
      thinkCount += 1;
      continue;
    }
    if (entry.kind !== 'step') continue;
    toolCount += 1;
    const payload = entry.payload || {};
    const name = toolLabel(payload.tool || payload.title || '');
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const parts = [];
  if (thinkCount) parts.push(`思考 ×${thinkCount}`);
  if (toolCount) parts.push(`工具 ×${toolCount}`);
  for (const [name, count] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    parts.push(`${name} ×${count}`);
  }
  return parts.join(' · ');
}

function fallbackDescribeRunError(code, message) {
  const text = String(message || '').trim();
  if (text) return text;
  const value = String(code || '').toUpperCase();
  if (/TIMEOUT|TIMED_OUT|TIMEDOUT|STUCK|超时/.test(value)) return '任务执行超时，请稍后重试。';
  if (/RATE|THROTTL|LIMIT/.test(value)) return '请求过于频繁，请稍后重试。';
  if (/QUOTA|CREDIT|BALANCE|USAGE|额度/.test(value)) return '额度不足或已用尽，请检查后重试。';
  if (/NETWORK|CONNECTION|SOCKET|OFFLINE|UNREACHABLE|DNS/.test(value)) return '网络连接异常，请检查网络后重试。';
  if (/MODEL|LLM|PROVIDER|UPSTREAM/.test(value)) return '模型服务暂时不可用，请稍后重试。';
  if (/SANDBOX|BROWSER|BROWSERLESS|PAGE/.test(value)) return '浏览器沙箱异常，请稍后重试。';
  return '任务执行失败，请稍后重试。';
}

function describeRunErrorText(code, run) {
  const errorCode = String(code || (run && run.errorCode) || '');
  const errorText = String((run && run.errorText) || '');
  const fn = timelineFn('describeRunError');
  if (fn) {
    try {
      const out = fn(errorCode, errorText);
      const text = parseTimelineText(out);
      if (text) return text;
      if (out && typeof out === 'object') {
        const extra = out.detail || out.description || out.reason || '';
        if (extra) return String(extra);
      }
    } catch {
      /* fall through */
    }
  }
  return fallbackDescribeRunError(errorCode, errorText);
}

function fallbackGroupState(group, run) {
  if (!run) return 'done';
  if (!run.terminal && group.isTrailingOfTask && !group.closed) return 'running';
  if (run.outcome === 'cancelled' && group.isTrailingOfTask) return 'cancelled';
  if (run.outcome === 'failed' && group.isTrailingOfTask && group.containsActiveStep) return 'failed';
  return 'done';
}

function deriveGroupState(group, run) {
  let state = '';
  const fn = timelineFn('groupState');
  if (fn) {
    try {
      state = String(fn(group, run) || '');
    } catch {
      state = '';
    }
  }
  if (!state) state = fallbackGroupState(group, run);
  // An explicit terminal outcome on the tail group must never read as success.
  if (run && run.terminal && group.isTrailingOfTask && state === 'done') {
    if (run.outcome === 'failed' || run.outcome === 'timeout') state = 'failed';
    else if (run.outcome === 'cancelled') state = 'cancelled';
  }
  if (state !== 'running' && state !== 'done' && state !== 'failed' && state !== 'cancelled') {
    state = 'done';
  }
  // Running requires a live run owning the open tail group of its task.
  if (state === 'running' && (!run || run.terminal || !group.isTrailingOfTask || group.closed)) {
    if (run && run.outcome === 'cancelled') state = 'cancelled';
    else if (run && (run.outcome === 'failed' || run.outcome === 'timeout')) state = 'failed';
    else state = 'done';
  }
  return state;
}

/**
 * Build the ordered chat items from state, replacing the old "split on every
 * message" grouping with turn/task-aware run groups.
 *   - thinking/steps belong to the turn recorded in taskTurns (legacy fallback:
 *     the nearest preceding user message);
 *   - a group never spans two taskIds; a non-empty agent reply, approval, or
 *     user message closes the current group;
 *   - only the trailing, still-open group of a live taskRun can be running.
 */
function deriveChatItems(state) {
  const runs = {};
  if (state && state.taskRuns && typeof state.taskRuns === 'object') {
    for (const [taskId, run] of Object.entries(state.taskRuns)) {
      if (!taskId || !run) continue;
      const normalized = normalizeRunState(run);
      if (normalized) runs[String(taskId)] = normalized;
    }
  }
  const taskTurns =
    state && state.taskTurns && typeof state.taskTurns === 'object' ? state.taskTurns : {};
  const messages = Array.isArray(state && state.messages) ? state.messages : [];
  const thinking = Array.isArray(state && state.thinking) ? state.thinking : [];
  const steps = Array.isArray(state && state.steps) ? state.steps : [];
  const approvals = Array.isArray(state && state.approvals) ? state.approvals : [];

  // ---- retry attempts: several taskIds may share one userMessageId --------
  const attemptsByTurn = new Map();
  for (const [taskId, run] of Object.entries(runs)) {
    const turnKey = String(run.userMessageId || taskTurns[taskId] || '');
    if (!turnKey) continue;
    if (!attemptsByTurn.has(turnKey)) attemptsByTurn.set(turnKey, []);
    attemptsByTurn.get(turnKey).push({ taskId, startedAt: Number(run.startedAt) || 0 });
  }
  const attemptByTask = new Map();
  for (const list of attemptsByTurn.values()) {
    list.sort((a, b) => a.startedAt - b.startedAt || String(a.taskId).localeCompare(String(b.taskId)));
    list.forEach((item, index) => {
      attemptByTask.set(item.taskId, { index, count: list.length });
    });
  }

  // ---- fallback turn attribution: nearest preceding user message ----------
  const userMarkers = messages
    .filter((message) => message && message.role === 'user')
    .map((message) => ({ id: message.id ? String(message.id) : '', seq: sequenceOf(message.seq) }))
    .sort((a, b) => a.seq - b.seq);
  function fallbackTurn(seq) {
    let id = '';
    for (const marker of userMarkers) {
      if (marker.seq <= seq) id = marker.id;
      else break;
    }
    return id;
  }
  function turnForEntry(kind, payload, seq) {
    if (kind === 'message' && payload && payload.role === 'user') {
      return payload.id ? String(payload.id) : '';
    }
    const taskId = payload && payload.taskId ? String(payload.taskId) : '';
    if (taskId && taskTurns[taskId]) return String(taskTurns[taskId]);
    if (taskId && runs[taskId] && runs[taskId].userMessageId) return String(runs[taskId].userMessageId);
    return fallbackTurn(seq);
  }

  const raw = [];
  for (const message of messages) {
    if (!message) continue;
    const seq = sequenceOf(message.seq);
    raw.push({ seq, kind: 'message', payload: message, turnKey: turnForEntry('message', message, seq) });
  }
  for (const thought of thinking) {
    if (!thought) continue;
    // Empty / whitespace-only reasoning never enters a group (no empty groups).
    if (!String(thought.text || '').trim()) continue;
    const seq = sequenceOf(thought.seq);
    raw.push({ seq, kind: 'think', payload: thought, turnKey: turnForEntry('think', thought, seq) });
  }
  for (const step of steps) {
    if (!step) continue;
    const seq = sequenceOf(step.seq);
    raw.push({ seq, kind: 'step', payload: step, turnKey: turnForEntry('step', step, seq) });
  }
  for (const approval of approvals) {
    if (!approval) continue;
    const seq = sequenceOf(approval.seq);
    raw.push({ seq, kind: 'approval', payload: approval, turnKey: turnForEntry('approval', approval, seq) });
  }
  raw.sort((a, b) => a.seq - b.seq);

  const built = [];
  let current = null;
  function closeCurrent() {
    if (current) {
      current.closed = true;
      current = null;
    }
  }
  function lastGroupItemForTask(taskId) {
    for (let i = built.length - 1; i >= 0; i -= 1) {
      const item = built[i];
      if (item.type === 'run' && item.group.taskId === taskId) return item.group;
    }
    return null;
  }

  for (const entry of raw) {
    if (entry.kind === 'think' || entry.kind === 'step') {
      const payload = entry.payload || {};
      const tid = payload.taskId ? String(payload.taskId) : '';
      // Late event for an older turn/task: keep it with its own task's last
      // group instead of splitting the currently streaming group.
      if (current && tid && current.taskId && current.taskId !== tid) {
        const currentTurn = current.turnKey || '';
        const entryTurn = entry.turnKey || '';
        if (currentTurn && entryTurn && currentTurn !== entryTurn) {
          const oldGroup = lastGroupItemForTask(tid);
          if (oldGroup) {
            oldGroup.entries.push(entry);
            continue;
          }
        }
      }
      if (current) {
        const currentTask = current.taskId || '';
        const taskChanged = Boolean(currentTask && tid && currentTask !== tid);
        const turnChanged = Boolean(
          current.turnKey && entry.turnKey && current.turnKey !== entry.turnKey,
        );
        if (taskChanged || turnChanged) closeCurrent();
      }
      // Trailing orphan thought after a terminal task / final reply: fold it
      // into that turn's last process group (or drop it) — never a new group.
      if (!current && entry.kind === 'think' && tid) {
        const run = runs[tid] || null;
        const terminalOrUnknown = !run || run.terminal;
        if (terminalOrUnknown) {
          const target = lastGroupItemForTask(tid);
          if (target) {
            target.entries.push(entry);
            target.orphanMerged = true;
            continue;
          }
          if (run && run.terminal) continue;
        }
      }
      if (!current) {
        current = {
          taskId: tid,
          turnKey: entry.turnKey || '',
          entries: [],
          closed: false,
          firstSeq: entry.seq,
          seq: entry.seq,
          key: '',
        };
        built.push({ type: 'run', group: current, seq: entry.seq });
      }
      if (!current.taskId && tid) current.taskId = tid;
      if (!current.turnKey && entry.turnKey) current.turnKey = entry.turnKey;
      current.entries.push(entry);
    } else if (entry.kind === 'message') {
      const payload = entry.payload || {};
      if (payload.role === 'user') closeCurrent();
      else if (payload.role === 'agent' && String(payload.text || '').trim()) closeCurrent();
      built.push({ type: 'message', payload, seq: entry.seq, turnKey: entry.turnKey });
    } else if (entry.kind === 'approval') {
      closeCurrent();
      built.push({ type: 'approval', payload: entry.payload, seq: entry.seq, turnKey: entry.turnKey });
    }
  }
  closeCurrent();

  // ---- stable keys + task metadata ---------------------------------------
  const runGroups = [];
  for (const item of built) {
    if (item.type !== 'run') continue;
    const group = item.group;
    if (!group.entries.length) continue;
    let taskId = group.taskId || '';
    if (!taskId) {
      for (const entry of group.entries) {
        const tid = entry && entry.payload && entry.payload.taskId;
        if (tid) {
          taskId = String(tid);
          break;
        }
      }
    }
    group.taskId = taskId;
    // Key is derived from the first *surviving* member, so filtered empty
    // entries can never shift a group's identity.
    const firstSeq = sequenceOf(group.entries[0] && group.entries[0].seq);
    group.firstSeq = firstSeq;
    group.seq = firstSeq;
    group.key = `run:${taskId}:${firstSeq}`;
    runGroups.push(group);
  }

  const groupsByTask = new Map();
  for (const group of runGroups) {
    if (!group.taskId) continue;
    if (!groupsByTask.has(group.taskId)) groupsByTask.set(group.taskId, []);
    groupsByTask.get(group.taskId).push(group);
  }

  for (const group of runGroups) {
    const siblings = group.taskId ? groupsByTask.get(group.taskId) || [] : [];
    const isLastOfTask = siblings.length > 0 && siblings[siblings.length - 1] === group;
    if (!isLastOfTask) group.closed = true;
    group.containsActiveStep = group.entries.some(
      (entry) =>
        entry &&
        entry.kind === 'step' &&
        entry.payload &&
        (entry.payload.status === 'active' || entry.payload.interrupted === true),
    );
    group.attempt = group.taskId ? attemptByTask.get(group.taskId) || null : null;
  }

  // trailing = last group of a task with no later same-task reply/approval.
  for (const [taskId, groups] of groupsByTask) {
    const lastGroup = groups[groups.length - 1];
    let lastIndex = -1;
    for (let i = 0; i < built.length; i += 1) {
      if (built[i].type === 'run' && built[i].group === lastGroup) {
        lastIndex = i;
        break;
      }
    }
    let trailing = true;
    for (let i = lastIndex + 1; i < built.length && trailing; i += 1) {
      const item = built[i];
      if (item.type === 'run') {
        if (item.group.taskId === taskId) trailing = false;
        continue;
      }
      const payloadTask = item.payload && item.payload.taskId ? String(item.payload.taskId) : '';
      if (payloadTask !== taskId) continue;
      if (item.type === 'approval') trailing = false;
      else if (
        item.type === 'message' &&
        item.payload &&
        item.payload.role === 'agent' &&
        String(item.payload.text || '').trim()
      ) {
        trailing = false;
      }
    }
    lastGroup.isTrailingOfTask = trailing;
  }

  // ---- run state (single source: state.taskRuns) --------------------------
  for (const group of runGroups) {
    if (!group.taskId) {
      group.run = null;
      if (!group.legacyRunning) group.state = 'done';
      continue;
    }
    const rawRun = runs[group.taskId] || null;
    const attempt = group.attempt;
    let run = rawRun;
    if (run && attempt && attempt.count > 1 && attempt.index < attempt.count - 1) {
      // An older retry attempt in the same turn never comes back to life.
      run = { ...run, terminal: true, outcome: run.outcome || 'cancelled' };
      group.isOldAttempt = true;
    }
    if (run && run.terminal) group.closed = true;
    group.run = run;
    group.state = deriveGroupState(group, run);
  }

  // Legacy fallback: only the single last, task-less run group may be active,
  // only while agentPhase says running and no activeTaskId owns the stream.
  const runningPhase = RUNNING_PHASES.includes(state && state.agentPhase);
  const activeTaskId = runningPhase && state && state.activeTaskId ? String(state.activeTaskId) : '';
  if (runningPhase && !activeTaskId) {
    let lastRunIndex = -1;
    for (let i = built.length - 1; i >= 0; i -= 1) {
      if (built[i].type === 'run') {
        lastRunIndex = i;
        break;
      }
    }
    if (lastRunIndex >= 0) {
      const group = built[lastRunIndex].group;
      let blocked = Boolean(group.taskId) || Boolean(group.closed);
      for (let i = lastRunIndex + 1; i < built.length && !blocked; i += 1) {
        const item = built[i];
        if (item.type === 'run') {
          blocked = true;
        } else if (item.type === 'approval') {
          blocked = true;
        } else if (item.type === 'message' && item.payload) {
          if (item.payload.role === 'agent' && String(item.payload.text || '').trim()) blocked = true;
          else if (item.payload.role === 'user') blocked = true;
        }
      }
      if (!blocked) {
        group.legacyRunning = true;
        group.state = 'running';
        group.isTrailingOfTask = true;
      }
    }
  }

  return built;
}

function stepIcon(status) {
  if (status === 'done') return svgIcon('check', 12);
  if (status === 'failed') return svgIcon('x', 12);
  if (status === 'skipped') return svgIcon('minus', 12);
  if (status === 'active') return el('span', { class: 'step__spinner' });
  return svgIcon('circle', 12);
}

function traceChevron(expanded) {
  return el('span', { class: 'trace__chev' }, svgIcon(expanded ? 'chevron-down' : 'chevron-right', 12));
}

function toolStepNode(step) {
  const key = `tool:${step.stepId}`;
  const expanded = Boolean(ctxState && ctxState.ui && ctxState.ui.collapsedTools && ctxState.ui.collapsedTools[key]);
  const bodyId = `tool-body-${step.stepId}`;
  const label = toolLabel(step.tool || step.title);
  const statusText = step.status === 'active' ? '进行中' : step.status === 'done' ? '完成' : step.status === 'failed' ? '失败' : '等待';
  return el(
    'div',
    { class: `trace trace--tool trace--${step.status}`, attrs: { 'aria-label': '工具调用' } },
    el(
      'button',
      {
        class: 'trace__head',
        type: 'button',
        dataset: { focusKey: 'tool-toggle:' + step.stepId },
        attrs: { 'aria-expanded': String(expanded), 'aria-controls': bodyId },
        on: { click: () => ctxActions.toggleTool(key) },
      },
      traceChevron(expanded),
      el('span', { class: 'trace__label', text: '工具调用' }),
      el('span', { class: 'trace__name', text: label }),
      el('span', { class: 'trace__status' },
        step.status === 'active' ? el('span', { class: 'spinner spinner--xs' }) : null,
        el('span', { text: statusText })),
    ),
    el('div', { class: 'trace__body', id: bodyId, hidden: !expanded },
      step.inputDetail
        ? el('div', { class: 'trace__section' },
            el('span', { class: 'trace__section-label', text: '参数' }),
            el('pre', { class: 'trace__text', text: step.inputDetail }))
        : null,
      step.resultDetail
        ? el('div', { class: 'trace__section' },
            el('span', { class: 'trace__section-label', text: '结果' }),
            el('pre', { class: 'trace__text', text: step.resultDetail }))
        : (!step.inputDetail && step.detail
            ? el('pre', { class: 'trace__text', text: step.detail })
            : null),
    ),
  );
}

function thinkingNode(thought) {
  const key = `think:${thought.thoughtId}`;
  const expanded = Boolean(ctxState && ctxState.ui && ctxState.ui.expandedThinking && ctxState.ui.expandedThinking[key]);
  const length = Array.from(thought.text || '').length;
  const bodyId = `think-body-${thought.thoughtId}`;
  return el(
    'div',
    { class: 'trace trace--think', attrs: { 'aria-label': '思考' } },
    el(
      'button',
      {
        class: 'trace__head',
        type: 'button',
        dataset: { focusKey: 'think-toggle:' + thought.thoughtId },
        attrs: { 'aria-expanded': String(expanded), 'aria-controls': bodyId },
        on: { click: () => ctxActions.toggleThinking(key) },
      },
      traceChevron(expanded),
      el('span', { class: 'trace__label', text: '思考' }),
      el('span', { class: 'trace__meta', text: length ? `已思考 ${length} 字` : '思考中…' }),
    ),
    el('div', { class: 'trace__body', id: bodyId, hidden: !expanded },
      el('pre', { class: 'trace__text', text: thought.text || '思考中…' })),
  );
}

function planStatusLabel(status) {
  if (status === 'completed') return '已完成';
  if (status === 'in_progress') return '进行中';
  return '待办';
}

// v3.6 Plan Mode: todo_write snapshot rendered above the task's run group.
// The card is derived from state.plans[taskId]; repeated agent.plan events
// replace the snapshot in place, so there is always at most one card per task.
function planCardNode(plan) {
  const todos = Array.isArray(plan && plan.todos) ? plan.todos : [];
  const done = todos.filter((item) => item && item.status === 'completed').length;
  const list = el('ol', { class: 'plan-card__list' });
  for (const item of todos) {
    const status =
      item && (item.status === 'completed' || item.status === 'in_progress')
        ? item.status
        : 'pending';
    const icon =
      status === 'completed'
        ? el(
            'span',
            { class: 'plan-card__icon plan-card__icon--done', attrs: { 'aria-hidden': 'true' } },
            svgIcon('check', 12),
          )
        : status === 'in_progress'
          ? el(
              'span',
              { class: 'plan-card__icon plan-card__icon--active', attrs: { 'aria-hidden': 'true' } },
              el('span', { class: 'spinner spinner--xs' }),
            )
          : el(
              'span',
              { class: 'plan-card__icon plan-card__icon--pending', attrs: { 'aria-hidden': 'true' } },
              svgIcon('circle', 12),
            );
    list.append(
      el(
        'li',
        { class: `plan-card__item plan-card__item--${status}` },
        icon,
        el('span', { class: 'plan-card__text', text: String(item?.content || '') }),
        el('span', { class: 'plan-card__status', text: planStatusLabel(status) }),
      ),
    );
  }
  return el(
    'section',
    { class: 'plan-card', attrs: { 'aria-label': '执行计划' } },
    el(
      'div',
      { class: 'plan-card__head' },
      el('span', { class: 'plan-card__title', text: '执行计划' }),
      el('span', { class: 'plan-card__progress', text: `已完成 ${done}/${todos.length}` }),
    ),
    list,
  );
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Icon set has no "pause" glyph and dom.js is outside this module's write
 * scope, so draw the two bars with the same DOM-only SVG contract as svgIcon
 * (no HTML strings). Play reuses the shared svgIcon.
 */
function pauseGlyph(size = 12) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'run-group__pause-icon');
  for (const x of ['9', '15']) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', `M${x} 5v14`);
    svg.appendChild(path);
  }
  return svg;
}

function runGroupKey(firstSeq) {
  return `run:${firstSeq}`;
}

function runGroupNode(group, state) {
  const key = runGroupKey(group.seq);
  const expanded = Boolean(ctxState && ctxState.ui && ctxState.ui.expandedRuns && ctxState.ui.expandedRuns[key]);
  const bodyId = `run-body-${group.seq}`;
  const taskId = groupTaskId(group);
  let thinkCount = 0;
  let toolCount = 0;
  for (const entry of group.entries) {
    if (entry.kind === 'think') thinkCount += 1;
    else if (entry.kind === 'step') toolCount += 1;
  }
  const metaParts = [];
  if (thinkCount) metaParts.push(`思考 ${thinkCount}`);
  if (toolCount) metaParts.push(`工具 ${toolCount}`);
  const title = group.active ? '运行中' : '已完成';
  const body = el('div', { class: 'run-group__body', id: bodyId, hidden: !expanded },
    group.entries.map((entry) => (entry.kind === 'think' ? thinkingNode(entry.payload) : toolStepNode(entry.payload))));
  // v3.8 slots host the persistent ask-card / plan-review instances. They are
  // siblings of the collapsible body so the cards stay visible by default;
  // syncV38Cards moves them into the group whose taskId matches.
  const v38Slots = el('div', { class: 'run-group__v38' },
    el('div', { class: 'ask-card-slot', attrs: { 'data-kind': 'ask' } }),
    el('div', { class: 'plan-review-slot', attrs: { 'data-kind': 'plan' } }),
  );
  const head = el(
    'button',
    {
      class: 'run-group__head',
      type: 'button',
      dataset: { focusKey: 'run-toggle:' + group.seq },
      attrs: { 'aria-expanded': String(expanded), 'aria-controls': bodyId },
      on: { click: () => ctxActions.toggleRun(key) },
    },
    el('span', { class: 'run-group__chev' }, svgIcon(expanded ? 'chevron-down' : 'chevron-right', 13)),
    el('span', { class: 'run-group__title', text: title }),
    group.active ? el('span', { class: 'spinner spinner--xs' }) : null,
    el('span', { class: 'run-group__meta', text: metaParts.join(' · ') }),
  );
  // v3.9 — pause/resume sits at the right end of the header row as a quiet
  // icon-only button, instead of a full-width row of its own below the fold.
  // Optional chaining keeps an unwired backend safe.
  const paused = taskId ? pausedTasks.has(taskId) : false;
  const pauseButton = taskId
    ? el(
        'button',
        {
          class: `run-group__pause${paused ? ' is-paused' : ''}`,
          type: 'button',
          dataset: { focusKey: `run-pause:${taskId}` },
          attrs: {
            title: paused ? '继续执行该任务' : '暂停该任务',
            'aria-label': paused ? '继续' : '暂停',
          },
          on: {
            click: async (event) => {
              event.stopPropagation();
              const wasPaused = pausedTasks.has(taskId);
              // v44: no silent optional-chaining success. If the action is not
              // wired (or the gateway rejects it), leave the icon untouched /
              // roll the optimistic toggle back.
              const action = wasPaused ? ctxActions?.resumeTask : ctxActions?.pauseTask;
              if (typeof action !== 'function') return;
              if (wasPaused) pausedTasks.delete(taskId);
              else pausedTasks.add(taskId);
              if (typeof forceUpdateRef === 'function') forceUpdateRef();
              let ok = true;
              try {
                ok = (await action(taskId)) !== false;
              } catch {
                ok = false;
              }
              if (!ok) {
                if (wasPaused) pausedTasks.add(taskId);
                else pausedTasks.delete(taskId);
                if (typeof forceUpdateRef === 'function') forceUpdateRef();
              }
            },
          },
        },
        paused ? svgIcon('play', 12, 'run-group__pause-icon') : pauseGlyph(12),
      )
    : null;
  return el(
    'section',
    {
      class: `run-group${group.active ? ' is-active' : ''}`,
      attrs: { 'aria-label': '执行过程' },
    },
    el('div', { class: 'run-group__header' }, head, pauseButton),
    v38Slots,
    body,
  );
}

function approvalExpired(approval) {
  if (approval.status !== 'pending' || !approval.expiresAt) return false;
  const time = Date.parse(approval.expiresAt);
  return Number.isFinite(time) && time <= Date.now();
}

function approvalNode(approval, state) {
  const actions = ctxActions;
  const expired = approvalExpired(approval);
  const submitting = approval.status === 'submitting';
  const takeoverSubmitting = approval.takeover === 'submitting';
  const decided = approval.status === 'approved' || approval.status === 'denied';
  const stale = approval.status === 'stale';
  const disabled = submitting || expired;

  const children = [
    el(
      'div',
      { class: 'approval__head' },
      el('span', { class: 'approval__icon' }, svgIcon('shield', 16)),
      el(
        'div',
        { class: 'approval__heading' },
        el('div', { class: 'approval__kicker', text: 'SENTINEL · 审批请求' }),
        el('div', {
          class: 'approval__title',
          text: approval.risk === 'L2' ? '高风险操作需要确认' : '需要你的确认',
        }),
      ),
      el('span', {
        class: 'approval__risk',
        text: approval.risk === 'L2' ? 'L2 · 高风险' : 'L1 · 需确认',
      }),
    ),
    el(
      'div',
      { class: 'approval__body' },
      el('p', { class: 'approval__summary', text: approval.summary }),
      el('code', { class: 'approval__action', text: approval.action }),
      el(
        'div',
        { class: 'approval__meta' },
        approval.taskId
          ? el(
              'span',
              { class: 'approval__meta-item' },
              svgIcon('terminal', 12),
              el('span', { text: `任务 ${shortId(approval.taskId)}` }),
            )
          : null,
        approval.expiresAt
          ? el(
              'span',
              { class: 'approval__meta-item' },
              svgIcon('clock', 12),
              el('span', {
                text: expired
                  ? `已过期（${formatClock(Date.parse(approval.expiresAt))}）`
                  : `有效至 ${formatClock(Date.parse(approval.expiresAt))}`,
              }),
            )
          : null,
        approval.url
          ? el(
              'span',
              { class: 'approval__meta-item' },
              svgIcon('globe', 12),
              el('span', { text: approval.url }),
            )
          : null,
      ),
    ),
  ];

  if (approval.risk === 'L2' && !decided && !stale) {
    children.push(
      el('p', {
        class: 'approval__note approval__note--warn',
        text: 'L2 高风险操作：Sentinel 策略预设拒绝；即使这里提交批准，也可能被服务端强制拒绝或要求人工接管。',
      }),
    );
  }

  if (approval.status === 'pending' && (approval.takeover === 'done' || state.owner === 'human')) {
    children.push(
      el('p', {
        class: 'approval__note approval__note--ok',
        text: '你正在接管浏览器；这张审批仍需单独决定。',
      }),
    );
  }

  if (decided) {
    const approved = approval.status === 'approved';
    const label = approved
      ? approval.scope === 'task'
        ? '已批准 · 本任务允许'
        : '已批准 · 仅此一次'
      : '已拒绝，未执行该操作';
    children.push(
      el(
        'div',
        {
          class: `approval__resolved approval__resolved--${approved ? 'approved' : 'denied'}`,
        },
        svgIcon(approved ? 'check-circle' : 'x', 15),
        el('span', { text: label }),
      ),
    );
  } else if (stale) {
    children.push(
      el(
        'div',
        { class: 'approval__resolved approval__resolved--stale' },
        svgIcon('info', 15),
        el('span', { text: approval.error || '该审批已处理或已失效，未执行任何操作。' }),
      ),
    );
  } else {
    children.push(
      el(
        'div',
        { class: 'approval__actions' },
        el(
          'button',
          {
            class: 'btn btn--primary btn--sm',
            type: 'button',
            disabled,
            dataset: { focusKey: `approval:${approval.approvalId}:once` },
            attrs: { title: approval.risk === 'L2' ? 'L2 操作可能被策略拒绝' : '仅批准这一次操作' },
            on: { click: () => actions.decideApproval(approval.approvalId, 'approve', 'once') },
          },
          el('span', { text: '批准一次' }),
        ),
        el(
          'button',
          {
            class: 'btn btn--secondary btn--sm',
            type: 'button',
            disabled,
            dataset: { focusKey: `approval:${approval.approvalId}:task` },
            attrs: { title: approval.risk === 'L2' ? 'L2 操作可能被策略拒绝' : '在本任务内允许同类操作' },
            on: { click: () => actions.decideApproval(approval.approvalId, 'approve', 'task') },
          },
          el('span', { text: '本任务允许' }),
        ),
        el(
          'button',
          {
            class: 'btn btn--danger btn--sm',
            type: 'button',
            disabled,
            dataset: { focusKey: `approval:${approval.approvalId}:deny` },
            attrs: { title: '拒绝该操作' },
            on: { click: () => actions.decideApproval(approval.approvalId, 'deny') },
          },
          el('span', { text: '拒绝' }),
        ),
        el(
          'button',
          {
            class: 'approval__takeover',
            type: 'button',
            disabled:
              disabled ||
              takeoverSubmitting ||
              approval.takeover === 'done' ||
              state.owner === 'human',
            dataset: { focusKey: `approval:${approval.approvalId}:takeover` },
            attrs: { title: '接管克隆浏览器，自己完成这一步' },
            on: { click: () => actions.takeoverFromApproval(approval.approvalId) },
          },
          takeoverSubmitting ? el('span', { class: 'spinner spinner--sm' }) : svgIcon('hand', 13),
          el('span', {
            text: takeoverSubmitting
              ? '接管中…'
              : approval.takeover === 'done' || state.owner === 'human'
                ? '你已接管浏览器'
                : '接管浏览器',
          }),
        ),
      ),
    );
  }

  if (approval.error) {
    children.push(
      el('p', { class: 'approval__error', attrs: { role: 'alert' }, text: approval.error }),
    );
  }
  if (approval.takeoverError) {
    children.push(
      el('p', {
        class: 'approval__error',
        attrs: { role: 'alert' },
        text: `接管浏览器失败：${approval.takeoverError}`,
      }),
    );
  }

  if (!decided && !stale) {
    let footText = '';
    if (submitting) footText = '正在提交审批决定…';
    else if (expired) footText = '审批已过期，未执行任何操作。';
    else if (takeoverSubmitting) footText = '正在请求接管浏览器…';
    else if (approval.taskId) footText = `任务 ${shortId(approval.taskId)}`;
    else footText = '决定只会提交一次；已决审批不会重放。';
    children.push(
      el(
        'div',
        { class: 'approval__foot' },
        el(
          'span',
          { class: 'approval__meta-item' },
          submitting || takeoverSubmitting ? el('span', { class: 'spinner spinner--sm' }) : null,
          el('span', { text: footText }),
        ),
        el('span', { text: 'Sentinel 审批 · 一次性' }),
      ),
    );
  }

  return el(
    'section',
    {
      class: `approval${approval.risk === 'L2' ? ' is-L2' : ''}`,
      attrs: { 'aria-label': 'Sentinel 审批卡' },
    },
    children,
  );
}

let ctxActions = null;
let ctxState = null;
let ctxRef = null;
let forceUpdateRef = null;
// v3.8 — stateful cards persist across the stream's full re-render; they are
// moved into the run group whose taskId matches the question / draft plan.
let askCard = null;
let planReview = null;
let artifactStrip = null;
// v5.3 — taskId -> receipt card instance (one persistent card per task) and
// the small retry bookkeeping used when the receipt is persisted just after
// the final agent event arrives.
const receiptCards = new Map();
const receiptRetries = new Map();
// v5.5 — taskId -> grader card instance (independent acceptance verdict).
const graderCards = new Map();
const RUNNING_PHASES = ['planning', 'running', 'browsing', 'awaiting_approval', 'cancelling'];
const pausedTasks = new Set();

function groupTaskId(group) {
  for (const entry of group.entries || []) {
    const taskId = entry && entry.payload ? entry.payload.taskId : '';
    if (taskId) return String(taskId);
  }
  return '';
}

function v38Cards() {
  if (!askCard && ctxRef) askCard = createAskUserCard(ctxRef);
  if (!planReview && ctxRef) planReview = createPlanReview(ctxRef);
  if (!artifactStrip && ctxRef) artifactStrip = createArtifactStrip(ctxRef);
  return { askCard, planReview, artifactStrip };
}

export function createChatStream(ctx, { scrollRoot } = {}) {
  ctxRef = ctx;
  forceUpdateRef = () => { if (ctxState) update(ctxState, ctxState, true); };
  const root = el('div', { class: 'stream', attrs: { role: 'log', 'aria-label': '对话与任务' } });
  let lastSlices = null;
  let lastState = null;
  let lastCounts = null;
  let expiryTimer = null;
  const expiredSeen = new Set();

  function buildItems(state) {
    const raw = [];
    for (const message of state.messages) {
      raw.push({ seq: Number.isFinite(message.seq) ? message.seq : 0, kind: 'message', payload: message });
    }
    for (const thought of state.thinking || []) {
      raw.push({ seq: Number.isFinite(thought.seq) ? thought.seq : 0, kind: 'think', payload: thought });
    }
    for (const step of state.steps || []) {
      raw.push({ seq: Number.isFinite(step.seq) ? step.seq : 0, kind: 'step', payload: step });
    }
    for (const approval of state.approvals) {
      raw.push({ seq: Number.isFinite(approval.seq) ? approval.seq : 0, kind: 'approval', payload: approval });
    }
    raw.sort((a, b) => a.seq - b.seq);

    // WorkBuddy-style grouping: consecutive thinking/tool entries between
    // messages form one collapsible "执行中"/"已完成" run group.
    const built = [];
    let current = null;
    for (const entry of raw) {
      if (entry.kind === 'think' || entry.kind === 'step') {
        if (!current) {
          current = { seq: entry.seq, entries: [], active: false };
          built.push({ type: 'run', group: current });
        }
        current.entries.push(entry);
        if (entry.kind === 'step' && entry.payload && entry.payload.status === 'active') current.active = true;
      } else {
        current = null;
        built.push({ type: entry.kind, payload: entry.payload, seq: entry.seq });
      }
    }
    // v57: a run group is 「运行中」 ONLY when it actually belongs to the
    // currently running task. Previously the global agentPhase marked the
    // last run group active regardless of ownership, so an old finished task
    // showed 运行中 above newer 已完成 groups.
    const running = RUNNING_PHASES.includes(state.agentPhase);
    const activeTaskId = running ? String(state.activeTaskId || '') : '';
    for (const item of built) {
      if (item.type !== 'run') continue;
      const taskIds = new Set();
      for (const entry of item.group.entries) {
        const id = entry && entry.payload ? entry.payload.taskId : '';
        if (id) taskIds.add(String(id));
      }
      item.group.taskIds = taskIds;
      if (running && activeTaskId && taskIds.size) {
        item.group.active = taskIds.has(activeTaskId);
      } else if (!running) {
        item.group.active = false;
      } else if (!taskIds.size) {
        item.group.active = false;
      }
    }
    if (running) {
      // Fallback for legacy groups with no taskId metadata: only the trailing
      // group after the last user message (and not followed by an agent
      // message) may be the running one.
      let lastIndex = -1;
      for (let i = built.length - 1; i >= 0; i -= 1) {
        if (built[i].type === 'run') { lastIndex = i; break; }
        if (built[i].type === 'message' && built[i].payload && built[i].payload.role === 'agent') break;
      }
      if (lastIndex >= 0) {
        const g = built[lastIndex].group;
        if (!g.taskIds || !g.taskIds.size) g.active = true;
      }
    }

    const plans = state.plans && typeof state.plans === 'object' ? state.plans : {};
    const renderedPlanTasks = new Set();
    const items = [];
    for (const item of built) {
      if (item.type === 'run') {
        let plan = null;
        for (const entry of item.group.entries) {
          const taskId = entry && entry.payload ? entry.payload.taskId : '';
          if (taskId && plans[taskId]) {
            plan = plans[taskId];
            break;
          }
        }
        if (plan && plan.taskId && !renderedPlanTasks.has(plan.taskId)) {
          renderedPlanTasks.add(plan.taskId);
          items.push({ seq: item.group.seq - 0.5, create: () => planCardNode(plan) });
        }
        items.push({ seq: item.group.seq, create: () => {
          const node = runGroupNode(item.group, state);
          node.__v38Group = item.group;
          return node;
        } });
      } else if (item.type === 'message') {
        items.push({ seq: item.seq, create: () => messageNode(item.payload, state) });
      } else if (item.type === 'approval') {
        items.push({ seq: item.seq, create: () => approvalNode(item.payload, state) });
      } else {
        items.push({ seq: item.seq, create: () => null });
      }
    }

    const hasAgent = state.messages.some((m) => m.role === 'agent' && !m.pending);
    if (hasAgent && !running) {
      items.push({
        seq: Number.MAX_SAFE_INTEGER,
        create: () => el('div', { class: 'stream-end', attrs: { 'aria-label': '结束' } },
          el('span', { text: '结束' })),
      });
    }
    return items;
  }

  function scrollToLatest() {
    if (!scrollRoot) return;
    const reduce =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    requestAnimationFrame(() => {
      try {
        scrollRoot.scrollTo({
          top: scrollRoot.scrollHeight,
          behavior: reduce ? 'auto' : 'smooth',
        });
      } catch {
        scrollRoot.scrollTop = scrollRoot.scrollHeight;
      }
    });
  }

  // v3.8 — move the persistent cards into the run group owning their taskId,
  // then feed them the latest question / draft-plan data.
  function syncV38Cards(state) {
    const pair = v38Cards();
    const questions = state.questions && typeof state.questions === 'object' ? state.questions : {};
    const plans = state.planReviews && typeof state.planReviews === 'object' ? state.planReviews : {};
    const groups = [...root.querySelectorAll('.run-group')];
    const groupsByTask = new Map();
    for (const groupNode of groups) {
      const group = groupNode.__v38Group;
      if (!group) continue;
      const tid = groupTaskId(group);
      if (tid && !groupsByTask.has(tid)) groupsByTask.set(tid, groupNode);
    }
    // A group's slot may be hidden (collapsed) but is always present.
    const questionEntry = Object.entries(questions).find(([, value]) => value && (value.questions || value.question));
    if (questionEntry && pair.askCard) {
      const [tid, value] = questionEntry;
      const host = groupsByTask.get(String(tid)) || groupsByTask.get(String(value.taskId || ''));
      pair.askCard.update(value);
      if (host) {
        const slot = host.querySelector('.ask-card-slot');
        if (slot && pair.askCard.el.parentNode !== slot) slot.append(pair.askCard.el);
      } else if (pair.askCard.el.parentNode) {
        pair.askCard.el.remove();
      }
    } else if (pair.askCard && pair.askCard.el.parentNode) {
      pair.askCard.el.remove();
    }
    const planEntry = Object.entries(plans).find(([, value]) => value && value.id);
    if (planEntry && pair.planReview) {
      const [, value] = planEntry;
      const host = groupsByTask.get(String(value.taskId || ''));
      pair.planReview.update(value);
      if (host) {
        const slot = host.querySelector('.plan-review-slot');
        if (slot && pair.planReview.el.parentNode !== slot) slot.append(pair.planReview.el);
      } else if (pair.planReview.el.parentNode) {
        pair.planReview.el.remove();
      }
    } else if (pair.planReview && pair.planReview.el.parentNode) {
      pair.planReview.el.remove();
    }
  }

  // v44 — one artifact strip, mounted under the latest agent bubble. The
  // gateway is the source of truth (state.artifacts, refreshed on load/end).
  function syncArtifactStrip(state) {
    const pair = v38Cards();
    const strip = pair.artifactStrip;
    if (!strip) return;
    const items = Array.isArray(state.artifacts) ? state.artifacts : [];
    if (!items.length) {
      strip.update({ artifacts: [] });
      if (strip.el.parentNode) strip.el.remove();
      return;
    }
    const bodies = root.querySelectorAll('.msg--agent > .msg__body');
    const host = bodies.length ? bodies[bodies.length - 1] : null;
    if (!host) {
      if (strip.el.parentNode) strip.el.remove();
      return;
    }
    strip.update({ artifacts: items });
    if (strip.el.parentNode !== host) host.append(strip.el);
  }

  function receiptConversationId(state) {
    try {
      if (ctx.identity && typeof ctx.identity.getConversationId === 'function') {
        const id = ctx.identity.getConversationId();
        if (id) return String(id);
      }
    } catch {
      /* identity may be unavailable in isolated tests */
    }
    return state && typeof state.activeConversationId === 'string' ? state.activeConversationId : '';
  }

  function receiptReady(card) {
    return Boolean(card && card.el && card.el.querySelector('.receipt-card:not(.receipt-card--state)'));
  }

  function receiptUnavailable(card) {
    return Boolean(card && card.el && card.el.querySelector('.receipt-card--empty, .receipt-card--error'));
  }

  // The receipt is persisted right after the task's final agent event; if the
  // first fetch lands in that gap (empty) or on a transient error, retry a
  // couple of times with card.setReceipt(null) resetting its attemptedKey.
  function scheduleReceiptRetry(taskId, conversationId, card) {
    if (!taskId || !card || receiptRetries.has(taskId)) return;
    const entry = { attempts: 0, ticks: 0, timer: null };
    receiptRetries.set(taskId, entry);
    const stop = () => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      if (receiptRetries.get(taskId) === entry) receiptRetries.delete(taskId);
    };
    const tick = () => {
      entry.timer = null;
      if (receiptCards.get(taskId) !== card) { stop(); return; }
      if (receiptReady(card)) { stop(); return; }
      entry.ticks += 1;
      if (receiptUnavailable(card) && entry.attempts < 2) {
        entry.attempts += 1;
        card.setReceipt(null);
        card.update({ taskId, conversationId, message: { taskId } });
      }
      if (entry.ticks >= 6 || (entry.attempts >= 2 && receiptUnavailable(card))) {
        stop();
        return;
      }
      entry.timer = setTimeout(tick, entry.attempts ? 1800 : 900);
    };
    entry.timer = setTimeout(tick, 900);
  }

  function syncReceiptCards(state) {
    if (!ctxRef) return;
    const slots = Array.from(root.querySelectorAll('.receipt-card-slot'));
    const conversationId = receiptConversationId(state);
    const runningTaskId =
      state && RUNNING_PHASES.includes(state.agentPhase) ? String(state.activeTaskId || '') : '';
    const keep = new Set();
    for (const slot of slots) {
      const taskId = String(slot.getAttribute('data-task-id') || '');
      if (!taskId) continue;
      keep.add(taskId);
      if (runningTaskId && taskId === runningTaskId) {
        const busyCard = receiptCards.get(taskId);
        if (busyCard && busyCard.el.parentNode) busyCard.el.remove();
        continue;
      }
      let card = receiptCards.get(taskId);
      if (!card) {
        card = createReceiptCard(ctxRef);
        receiptCards.set(taskId, card);
      }
      card.update({ taskId, conversationId, message: { taskId } });
      if (card.el.parentNode !== slot) slot.append(card.el);
      if (!receiptReady(card)) scheduleReceiptRetry(taskId, conversationId, card);
    }
    for (const [taskId, card] of [...receiptCards.entries()]) {
      if (keep.has(taskId)) continue;
      if (card.el && card.el.parentNode) card.el.remove();
      receiptCards.delete(taskId);
      const retry = receiptRetries.get(taskId);
      if (retry) {
        if (retry.timer) clearTimeout(retry.timer);
        receiptRetries.delete(taskId);
      }
    }
  }

  function syncGraderCards(state) {
    if (!ctxRef) return;
    const slots = Array.from(root.querySelectorAll('.grader-card-slot'));
    const grades =
      state && state.grades && typeof state.grades === 'object' ? state.grades : {};
    const runningTaskId =
      state && RUNNING_PHASES.includes(state.agentPhase) ? String(state.activeTaskId || '') : '';
    const conversationId =
      state && typeof state.activeConversationId === 'string' && state.activeConversationId
        ? state.activeConversationId
        : '';
    const keep = new Set();
    for (const slot of slots) {
      const taskId = String(slot.getAttribute('data-task-id') || '');
      if (!taskId) continue;
      keep.add(taskId);
      // Wait until the task is over; the grader only runs on completed tasks.
      if (runningTaskId && taskId === runningTaskId) {
        const busyCard = graderCards.get(taskId);
        if (busyCard && busyCard.el.parentNode) busyCard.el.remove();
        continue;
      }
      let card = graderCards.get(taskId);
      if (!card) {
        card = createGraderCard(ctxRef);
        graderCards.set(taskId, card);
      }
      card.update({ taskId, conversationId, grades });
      if (card.el.parentNode !== slot) slot.append(card.el);
    }
    for (const [taskId, card] of [...graderCards.entries()]) {
      if (keep.has(taskId)) continue;
      if (card.el && card.el.parentNode) card.el.remove();
      if (typeof card.destroy === 'function') card.destroy();
      graderCards.delete(taskId);
    }
  }

  function update(state, prev, force = false) {
    ctxActions = ctx.actions;
    ctxState = state;
    const slices = [
      state.messages.map((m) => `${m.id}:${m.taskId || ''}:${m.text}:${m.pending ? 'p' : ''}:${(m.suggestions || []).join(',')}`).join('|'),
      state.tasks,
      JSON.stringify(state.plans || {}),
      state.steps.map((x) => `${x.stepId}:${x.status}:${x.inputDetail}:${x.resultDetail}:${x.seq}`).join('|'),
      (state.thinking || []).map((x) => `${x.thoughtId}:${x.text}:${x.seq}`).join('|'),
      state.approvals,
      state.ui.collapsedTasks,
      state.ui.expandedThinking,
      state.ui.collapsedTools,
      state.ui.expandedRuns,
      state.owner,
      JSON.stringify(state.questions || {}),
      JSON.stringify(state.planReviews || {}),
      JSON.stringify(state.artifacts || []),
      JSON.stringify(state.knowledgeApplied || {}),
      JSON.stringify(state.grades || {}),
      state.agentPhase,
      state.activeTaskId,
    ];
    const unchanged = lastSlices && slices.every((value, index) => value === lastSlices[index]);
    if (unchanged && !force) {
      lastState = state;
      return;
    }

    const wasNearBottom = scrollRoot
      ? scrollRoot.scrollHeight - scrollRoot.scrollTop - scrollRoot.clientHeight < 180
      : false;
    const focusKey = captureFocusKey(root);
    clear(root);
    for (const item of buildItems(state)) root.append(item.create());
    syncV38Cards(state);
    syncArtifactStrip(state);
    syncReceiptCards(state);
    syncGraderCards(state);
    restoreFocusKey(root, focusKey);

    let forceScroll = false;
    if (!lastCounts) {
      // Don't scroll an empty conversation to the bottom — keep the
      // guiding welcome card and case chips at the top of the view.
      forceScroll = state.messages.length > 0 || (state.steps || []).length > 0;
    } else {
      if (state.messages.length > lastCounts.messages) {
        const lastMessage = state.messages[state.messages.length - 1];
        if (lastMessage && lastMessage.role === 'user') forceScroll = true;
      }
      if (state.approvals.length > lastCounts.approvals) forceScroll = true;
      if (state.tasks.length > lastCounts.tasks) forceScroll = true;
      if ((state.steps || []).length > (lastCounts.steps || 0)) forceScroll = true;
      if ((state.thinking || []).length > (lastCounts.thinking || 0)) forceScroll = true;
    }
    if (forceScroll || wasNearBottom) scrollToLatest();

    lastCounts = {
      messages: state.messages.length,
      approvals: state.approvals.length,
      tasks: state.tasks.length,
      steps: (state.steps || []).length,
      thinking: (state.thinking || []).length,
    };
    lastSlices = slices;
    lastState = state;
  }

  if (typeof setInterval === 'function') {
    expiryTimer = setInterval(() => {
      if (!lastState) return;
      const now = Date.now();
      let changed = false;
      for (const approval of lastState.approvals) {
        if (approval.status !== 'pending' || !approval.expiresAt) continue;
        const time = Date.parse(approval.expiresAt);
        if (Number.isFinite(time) && time <= now && !expiredSeen.has(approval.approvalId)) {
          expiredSeen.add(approval.approvalId);
          changed = true;
        }
      }
      if (changed) update(lastState, lastState, true);
    }, 20000);
  }

  function destroy() {
    if (expiryTimer) clearInterval(expiryTimer);
    expiryTimer = null;
    for (const retry of receiptRetries.values()) {
      if (retry && retry.timer) clearTimeout(retry.timer);
    }
    receiptRetries.clear();
    for (const card of graderCards.values()) {
      if (card && typeof card.destroy === 'function') card.destroy();
    }
    graderCards.clear();
  }

  return { el: root, update, destroy, scrollToLatest };
}
