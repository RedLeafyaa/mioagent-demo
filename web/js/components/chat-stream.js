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
// v6.0 — pure timeline helpers (single source of truth for run state, activity
// summary, duration wording and error copy). Safe fallbacks live below.
import {
  groupState as timelineGroupState,
  summarizeActivity as timelineSummarizeActivity,
  formatDuration as timelineFormatDuration,
  describeRunError as timelineDescribeRunError,
  buildTurns,
  AGENT_RUNNING_PHASES,
  messageGroupId,
} from '../state/timeline.js';
// v7.4 — user display mode for the run timeline (collapsed / current /
// detailed). The settings page writes it; this module only reads it and
// re-renders when it changes.
import { getTimelineMode, onTimelineModeChange } from '../state/ui-prefs.js';
// v76 — user-facing labels resolve through the shared i18n layer.
import { t, getLocale } from '../i18n.js';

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
    { class: 'msg__sources', attrs: { 'aria-label': t('msg.sources') } },
    el(
      'span',
      { class: 'msg__sources-label' },
      svgIcon('globe', 12),
      el('span', { text: t('msg.sources') }),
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
    { class: 'msg__sources msg__knowledge', attrs: { 'aria-label': t('msg.references') } },
    el(
      'span',
      { class: 'msg__sources-label' },
      svgIcon('newspaper', 12),
      el('span', { text: t('msg.references') }),
    ),
  );
  const openEntries = [];
  visible.forEach((hit, index) => {
    const key = `${rowKey}:${index}`;
    const open = openKnowledgeSnippets.has(key);
    if (open) openEntries.push(hit);
    const title = String(hit.title || t('msg.untitledReference'));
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
      const title = String(hit.title || t('msg.untitledReference'));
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
      dataset: { focusKey: `msg-action:${messageId}:${action}`, action },
      attrs: { title: label, 'aria-label': label },
      on: { click: run },
    },
    svgIcon(icon, 13, iconClass || ''),
    el('span', { class: 'msg__action-label', text: label }),
  );
}

/* --------------------------------------------------------------------------
   v7.4 — message-group hash, usage and finish time.
   v77 (P1-1): the fallback uses the same immutable-identity hash as app.js,
   so the hash shown here always matches the one reportMessage submits.
   -------------------------------------------------------------------------- */

/** Prefer the persisted/server groupId; fall back to the shared 20-hex hash. */
function messageGroupHash(message) {
  const groupId = message && message.groupId != null ? String(message.groupId).trim() : '';
  return groupId || messageGroupId(message);
}

function tokenNumber(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    // v77: DSH status events arrive as meta.usage serialized JSON; parse it
    // before falling back to the human-readable "12.3k" form.
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = tokenNumber(JSON.parse(trimmed));
        if (parsed != null) return parsed;
      } catch {
        /* not JSON; try the numeric text path below */
      }
    }
    const match = /(-?\d+(?:\.\d+)?)/.exec(trimmed);
    if (!match) return null;
    let number = Number(match[1]);
    if (!Number.isFinite(number) || number <= 0) return null;
    if (/k/i.test(trimmed)) number *= 1000;
    else if (/m/i.test(trimmed)) number *= 1000000;
    return number;
  }
  if (typeof value !== 'object') return null;
  for (const key of ['total', 'totalTokens', 'total_tokens', 'tokens', 'count', 'used', 'sum']) {
    if (value[key] != null) {
      const number = tokenNumber(value[key]);
      if (number != null) return number;
    }
  }
  const pairs = [
    ['inputTokens', 'outputTokens'],
    ['input_tokens', 'output_tokens'],
    ['promptTokens', 'completionTokens'],
    ['prompt_tokens', 'completion_tokens'],
    ['input', 'output'],
  ];
  for (const [inputKey, outputKey] of pairs) {
    const input = tokenNumber(value[inputKey]);
    const output = tokenNumber(value[outputKey]);
    if (input != null || output != null) return (input || 0) + (output || 0);
  }
  if (value.usage != null) return tokenNumber(value.usage);
  return null;
}

function messageTokenCount(message) {
  if (!message) return null;
  const tokens = tokenNumber(message.tokens);
  if (tokens != null) return tokens;
  return tokenNumber(message.usage);
}

function formatTokenCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '';
  if (number >= 1000000) return `${(number / 1000000).toFixed(1)}m tok`;
  if (number >= 1000) return `${(number / 1000).toFixed(1)}k tok`;
  return `${Math.round(number)} tok`;
}

/** HH:MM in the viewer's local clock; empty when finishedAt is unusable. */
function finishedClock(value) {
  if (value == null || value === '') return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function copyHashToClipboard(hash, message) {
  const value = String(hash || '');
  if (!value) return;
  const action = ctxActions && (ctxActions.copyHash || ctxActions.copyText);
  if (typeof action === 'function') {
    try {
      const result = action(value);
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return;
    } catch {
      /* fall through to the browser clipboard */
    }
  }
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      const result = navigator.clipboard.writeText(value);
      if (result && typeof result.catch === 'function') result.catch(() => fallbackCopyHash(value, message));
      else if (ctxRef && typeof ctxRef.toast === 'function') ctxRef.toast('已复制消息组哈希。', 'success');
      return;
    }
  } catch {
    /* fall through */
  }
  fallbackCopyHash(value, message);
}

function fallbackCopyHash(value, message) {
  const copy = ctxActions && ctxActions.copyMessage;
  if (typeof copy === 'function') {
    try {
      const result = copy({ ...(message || {}), text: value });
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return;
    } catch {
      /* fall through */
    }
  }
  if (ctxRef && typeof ctxRef.toast === 'function') {
    ctxRef.toast('复制失败，请手动复制消息组哈希。', 'warn');
  }
}

function staticAction({ action, icon, text, title, ariaLabel }) {
  return el(
    'span',
    {
      class: `msg__action msg__action--static msg__action--${action}`,
      dataset: { action },
      attrs: { title: title || text, 'aria-label': ariaLabel || text },
    },
    svgIcon(icon, 13),
    el('span', { class: 'msg__action-label', text }),
  );
}

function agentActions(message, state) {
  const row = el(
    'div',
    { class: 'msg__actions', attrs: { role: 'group', 'aria-label': t('msg.actions') } },
    actionButton(message, {
      action: 'copy',
      icon: 'layers',
      label: t('msg.copy'),
      run: () => ctxActions?.copyMessage?.(message),
    }),
    actionButton(message, {
      action: 'retry',
      icon: 'refresh',
      label: t('msg.retry'),
      run: () => ctxActions?.retryMessage?.(message),
    }),
    actionButton(message, {
      action: 'up',
      icon: 'arrow-up',
      label: t('msg.like'),
      run: () => ctxActions?.rateMessage?.(message, 'up'),
    }),
    actionButton(message, {
      action: 'down',
      icon: 'arrow-up',
      iconClass: 'msg__action-icon--down',
      label: t('msg.dislike'),
      run: () => ctxActions?.rateMessage?.(message, 'down'),
    }),
    actionButton(message, {
      action: 'share',
      icon: 'share',
      label: t('msg.share'),
      run: () => ctxActions?.shareMessage?.(message),
    }),
    actionButton(message, {
      action: 'branch',
      icon: 'message',
      label: t('msg.branch'),
      run: () => ctxActions?.branchMessage?.(message),
    }),
    actionButton(message, {
      action: 'regenerate',
      icon: 'refresh',
      label: t('msg.regenerate'),
      run: () => ctxActions?.regenerateMessage?.(message),
    }),
  );

  // v77 (P1-1): usage and finish time live on the task run as well as on the
  // message; prefer the message, then the run, and hide both when absent.
  const run =
    message && message.taskId && state && state.taskRuns && typeof state.taskRuns === 'object'
      ? state.taskRuns[String(message.taskId)] || null
      : null;
  const tokenCount =
    messageTokenCount(message) ??
    tokenNumber(run && run.tokens) ??
    tokenNumber(run && run.usage);
  const usageText = formatTokenCount(tokenCount);
  if (usageText) {
    row.append(
      staticAction({
        action: 'usage',
        icon: 'circleDollar',
        text: t('msg.usage', { usage: usageText }),
        title: t('msg.usageTitle'),
      }),
    );
  }

  const finished =
    finishedClock(message && message.finishedAt) || finishedClock(run && run.finishedAt);
  if (finished) {
    row.append(
      staticAction({
        action: 'end-time',
        icon: 'clock',
        text: finished,
        title: t('msg.endTime', { time: finished }),
        ariaLabel: t('msg.endTime', { time: finished }),
      }),
    );
  }

  const hash = messageGroupHash(message);
  const messageId = message && message.id ? String(message.id) : '';
  row.append(
    el(
      'button',
      {
        class: 'msg__action msg__action--hash',
        type: 'button',
        dataset: { focusKey: `msg-action:${messageId}:hash`, action: 'hash' },
        attrs: {
          title: t('msg.copyHash', { hash }),
          'aria-label': t('msg.copyHash', { hash }),
        },
        on: { click: () => copyHashToClipboard(hash, message) },
      },
      svgIcon('fingerprint', 13),
      el('span', { class: 'msg__action-label', text: `#${hash}` }),
    ),
  );

  row.append(
    actionButton(message, {
      action: 'report',
      icon: 'alert-triangle',
      label: t('msg.report'),
      run: () => ctxActions?.reportMessage?.(message, hash),
    }),
  );

  return row;
}

function userActions(message) {
  return el(
    'div',
    { class: 'msg__actions', attrs: { role: 'group', 'aria-label': t('msg.actions') } },
    actionButton(message, {
      action: 'edit',
      icon: 'pencil',
      label: t('msg.edit'),
      run: () => ctxActions?.editMessage?.(message),
    }),
  );
}

function messageNode(message, state) {
  // v93 (P2-7): expose the message id so search-palette can locate the exact
  // bubble instead of relying on a text-prefix fallback.
  const messageId = message && message.id != null ? String(message.id) : '';
  const idProp = messageId ? { dataset: { messageId } } : {};
  if (message.role === 'system') {
    const cls =
      message.kind === 'error'
        ? 'msg__system is-error'
        : message.kind === 'preview'
          ? 'msg__system is-preview'
          : 'msg__system';
    return el('div', { class: 'msg msg--system', ...idProp }, el('div', { class: cls, text: message.text }));
  }
  if (message.role === 'user') {
    const body = el('div', { class: 'msg__body' });
    body.append(el('div', { class: 'msg__bubble', text: message.text }));
    if (/^(嗨|你好|哈啰|hi|hello)/i.test(String(message.text || '').trim())) {
      body.append(el('span', { class: 'msg__reaction', attrs: { 'aria-label': t('msg.wave') } }, svgIcon('sparkles', 15)));
    }
    if (message.pending) body.append(el('div', { class: 'msg__sending', text: t('msg.stillSending') }));
    body.append(userActions(message));
    return el('div', { class: 'msg msg--user', ...idProp }, body);
  }

  const body = el('div', { class: 'msg__body' });
  body.append(el('div', { class: 'msg__bubble' }, renderMarkdown(message.text)));
  const sources = extractSources(message.text);
  if (sources.length) body.append(sourcesNode(sources));
  const knowledge = knowledgeNode(message, state);
  if (knowledge) body.append(knowledge);
  body.append(agentActions(message, state));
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
  return el('div', { class: 'msg msg--agent', ...idProp }, body);
}

const TOOL_LABELS = [
  [/browser_search/i, 'timeline.tool.search'],
  [/browser_navigate|navigate/i, 'timeline.tool.navigate'],
  [/browser_extract|extract/i, 'timeline.tool.extract'],
  [/browser_locate|locate/i, 'timeline.tool.locate'],
  [/browser_click|click/i, 'timeline.tool.click'],
  [/browser_fill|fill/i, 'timeline.tool.fill'],
  [/browser_snapshot|snapshot/i, 'timeline.tool.snapshot'],
  [/browser_scroll|scroll/i, 'timeline.tool.scroll'],
  [/browser_screenshot|screenshot/i, 'timeline.tool.screenshot'],
  [/mcp__.*browser/i, 'timeline.tool.browser'],
];

function toolLabel(tool) {
  const value = String(tool || '');
  for (const [re, key] of TOOL_LABELS) if (re.test(value)) return t(key);
  return value.slice(0, 22) || t('timeline.toolGeneric');
}

/* --------------------------------------------------------------------------
   v6.0 chat timeline — run-group state derivation (P0 #8–#13)

   The pure state helpers live in ../state/timeline.js when that module has
   been loaded (it is optional: this file ships safe local fallbacks with the
   same contracts, so the stream renders correctly before/without it).
   -------------------------------------------------------------------------- */

function parseTimelineText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    const raw = value.text ?? value.summary ?? value.label ?? value.title ?? value.message ?? '';
    return typeof raw === 'string' ? raw.trim() : '';
  }
  return '';
}

function timelineFn(name) {
  if (name === 'groupState') return typeof timelineGroupState === 'function' ? timelineGroupState : null;
  if (name === 'summarizeActivity') {
    return typeof timelineSummarizeActivity === 'function' ? timelineSummarizeActivity : null;
  }
  if (name === 'formatDuration') {
    return typeof timelineFormatDuration === 'function' ? timelineFormatDuration : null;
  }
  if (name === 'describeRunError') {
    return typeof timelineDescribeRunError === 'function' ? timelineDescribeRunError : null;
  }
  return null;
}

function sequenceOf(value) {
  const seq = Number(value);
  return Number.isFinite(seq) ? seq : 0;
}

/**
 * v63 (P1-7): does the latest turn have an agent answer?
 *
 * Evidence is keyed by taskId first (messages belonging to the turn's task(s)),
 * with the old "seq after the last user message" rule kept only as a legacy
 * fallback for messages that predate taskId. A non-empty agent message whose
 * taskId is not present in taskRuns is treated as possibly belonging to this
 * turn (the task registry may have pruned it) so the footer never claims
 * "本轮未生成回答" when an answer is visible but misattributed.
 */
export function turnHasAgentAnswer({ messages, runs, taskTurns, latest, lastUser } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!lastUser) return false;
  const runMap = runs && typeof runs === 'object' ? runs : {};
  const turns = taskTurns && typeof taskTurns === 'object' ? taskTurns : {};
  const turnId = lastUser.id ? String(lastUser.id) : '';
  const lastUserSeq = sequenceOf(lastUser.seq);
  const turnTaskIds = new Set();
  const latestTaskId = latest && latest.taskId ? String(latest.taskId) : '';
  if (latestTaskId) turnTaskIds.add(latestTaskId);
  if (turnId) {
    for (const [taskId, run] of Object.entries(runMap)) {
      const key = String((run && run.userMessageId) || turns[taskId] || '');
      if (key === turnId) turnTaskIds.add(String(taskId));
    }
  }
  for (const message of list) {
    if (!message || message.role !== 'agent') continue;
    if (!String(message.text || '').trim()) continue;
    const taskId = message.taskId ? String(message.taskId) : '';
    if (taskId) {
      if (turnTaskIds.has(taskId)) return true;
      if (!runMap[taskId]) return true; // unowned legacy answer: do not over-claim
      continue;
    }
    if (sequenceOf(message.seq) > lastUserSeq) return true; // legacy task-less answer
  }
  return false;
}

/* --------------------------------------------------------------------------
   v6.4 (P0-3) — retry closure.

   A retry is a NEW task attempt for the SAME user turn: the user bubble is
   reused (no duplicate question) and every attempt is linked through
   taskRuns[taskId].userMessageId, so the existing "第 N 次尝试" group/attempt
   UI works without another data model. These helpers are pure/injected and
   shared by app.js (retryRun) and the offline retry test.
   -------------------------------------------------------------------------- */

/** Resolve the existing user message a retry attempt should reuse. */
export function resolveRetryReuse(state, retryOf, turnKeyHint = '') {
  const s = state && typeof state === 'object' ? state : {};
  const targetId = String(retryOf == null ? '' : retryOf).trim();
  if (!targetId) return null;
  const runs = s.taskRuns && typeof s.taskRuns === 'object' ? s.taskRuns : {};
  const turns = s.taskTurns && typeof s.taskTurns === 'object' ? s.taskTurns : {};
  const run = runs[targetId] || null;
  const turnKey = String(
    turnKeyHint || turns[targetId] || (run && run.userMessageId) || '',
  ).trim();
  if (!turnKey) return null;
  const messages = Array.isArray(s.messages) ? s.messages : [];
  const message = messages.find(
    (item) => item && item.role === 'user' && String(item.id) === turnKey,
  );
  return message ? { userMessageId: turnKey, message } : null;
}

/**
 * Resolve everything retryRun needs for one taskId: the original prompt, the
 * turn to reuse, the next attempt number, and the sendPrompt options carrying
 * the retryOf marker. Returns null when no prompt can be found.
 */
export function resolveRetryTarget(state, taskId) {
  const s = state && typeof state === 'object' ? state : {};
  const targetId = String(taskId == null ? '' : taskId).trim();
  if (!targetId) return null;
  const runs = s.taskRuns && typeof s.taskRuns === 'object' ? s.taskRuns : {};
  const turns = s.taskTurns && typeof s.taskTurns === 'object' ? s.taskTurns : {};
  const targetRun = runs[targetId] || null;
  const reuse = resolveRetryReuse(s, targetId);
  let userMessageId = reuse ? reuse.userMessageId : '';
  let prompt =
    reuse && reuse.message && typeof reuse.message.text === 'string'
      ? reuse.message.text.trim()
      : '';

  if (!prompt) {
    // Legacy fallback: no turn link survived (old snapshot / pruned taskTurns).
    // Use the last user message before the task's first known event.
    const messages = Array.isArray(s.messages) ? s.messages : [];
    const lists = [
      messages,
      Array.isArray(s.steps) ? s.steps : [],
      Array.isArray(s.thinking) ? s.thinking : [],
      Array.isArray(s.approvals) ? s.approvals : [],
    ];
    let firstSeq = Infinity;
    for (const list of lists) {
      for (const item of list) {
        if (!item || String(item.taskId || '') !== targetId) continue;
        const seq = Number(item.seq);
        if (Number.isFinite(seq) && seq < firstSeq) firstSeq = seq;
      }
    }
    let best = null;
    if (Number.isFinite(firstSeq)) {
      for (const message of messages) {
        if (!message || message.role !== 'user') continue;
        const seq = Number(message.seq);
        if (!Number.isFinite(seq) || seq >= firstSeq) continue;
        if (!best || seq >= Number(best.seq)) best = message;
      }
    }
    if (best && typeof best.text === 'string' && best.text.trim()) {
      prompt = best.text.trim();
      userMessageId = String(best.id || '');
    }
  }
  if (!prompt) {
    // v67: a task that failed before emitting any event may also have lost its
    // turn link. Attribute the last user message only when the run cannot
    // belong to an older turn (single user message, or it started after it).
    const messages = Array.isArray(s.messages) ? s.messages : [];
    const userMessages = messages.filter(
      (message) =>
        message &&
        message.role === 'user' &&
        typeof message.text === 'string' &&
        message.text.trim(),
    );
    const lastUser = userMessages[userMessages.length - 1] || null;
    if (lastUser && lastUser.pending !== true) {
      const owns = String((targetRun && targetRun.userMessageId) || turns[targetId] || '');
      const startedAt = Number(targetRun && targetRun.startedAt) || 0;
      const lastTs = Number(lastUser.ts) || 0;
      const unambiguous =
        userMessages.length === 1 ||
        (startedAt > 0 && lastTs > 0 && startedAt >= lastTs - 1000);
      if (!owns && unambiguous) {
        prompt = lastUser.text.trim();
        userMessageId = String(lastUser.id || '');
      }
    }
  }
  if (!prompt) return null;

  // Attempt count for this turn (includes the failed attempt being retried):
  // the next attempt is count + 1. Run-group titles and the footer use it.
  let attemptCount = 0;
  for (const [id, run] of Object.entries(runs)) {
    if (!run) continue;
    const key = String(run.userMessageId || turns[id] || '');
    if (key && key === userMessageId) attemptCount += 1;
  }
  const attempt = attemptCount + 1;
  const opts = {
    retryOf: targetId,
    retryUserMessageId: userMessageId,
    retryAttempt: attempt,
  };
  return { taskId: targetId, userMessageId, text: prompt, attempt, opts, run: targetRun };
}

// Single-flight guard: a double click / two surfaces cannot send twice.
const retryInFlight = new Set();

function retryToast(toast, message, kind) {
  try {
    if (typeof toast === 'function') toast(message, kind || 'info');
  } catch {
    /* a toast must never break the retry flow */
  }
}

/**
 * v6.4 — shared retry runner. Resolves the original prompt, never cancels the
 * currently running task (retry queues instead), and calls sendPrompt once
 * with the same prompt plus { retryOf, retryUserMessageId, retryAttempt }.
 * Dependencies are injected so app.js owns the state/toast/send wiring and
 * the offline test can exercise the exact control flow.
 */
export async function performRetryRun({
  taskId,
  getState,
  sendPrompt,
  toast,
  queuePrompt,
  isRunning,
} = {}) {
  const targetId = String(taskId == null ? '' : taskId).trim();
  if (!targetId) {
    retryToast(toast, t('msg.retryNoTask'), 'warn');
    return false;
  }
  if (retryInFlight.has(targetId)) return false;
  retryInFlight.add(targetId);
  try {
    const state = typeof getState === 'function' ? getState() : null;
    if (!state || typeof state !== 'object') {
      retryToast(toast, t('msg.retryNoState'), 'warn');
      return false;
    }
    if (state.connection && state.connection !== 'online') {
      retryToast(
        toast,
        state.connection === 'offline' ? t('msg.retryOffline') : t('msg.retryBooting'),
        'warn',
      );
      return false;
    }
    const target = resolveRetryTarget(state, targetId);
    if (!target) {
      retryToast(toast, t('msg.retryNoQuestion'), 'warn');
      return false;
    }
    const targetRun = (state.taskRuns || {})[targetId] || null;
    if (targetRun && !targetRun.terminal) {
      retryToast(toast, t('msg.retryRunning'), 'info');
      return false;
    }
    // Never start a second live attempt for the same turn.
    const turns = state.taskTurns && typeof state.taskTurns === 'object' ? state.taskTurns : {};
    for (const [id, run] of Object.entries(state.taskRuns || {})) {
      if (id === targetId || !run || run.terminal) continue;
      const key = String(run.userMessageId || turns[id] || '');
      if (key && target.userMessageId && key === target.userMessageId) {
        retryToast(toast, t('msg.retryTurnRunning'), 'info');
        return false;
      }
    }
    if (
      targetRun &&
      (targetRun.outcome === 'cancelled' || targetRun.status === 'cancelled') &&
      typeof toast === 'function'
    ) {
      retryToast(toast, t('msg.retryCancelled'), 'info');
    }
    const busy = typeof isRunning === 'function' ? Boolean(isRunning(state)) : false;
    if (busy) {
      const queue = Array.isArray(state.promptQueue) ? state.promptQueue : [];
      if (queue.some((item) => item && item.opts && item.opts.retryOf === targetId)) {
        retryToast(toast, t('msg.retryAlreadyQueued'), 'info');
        return false;
      }
      if (typeof queuePrompt === 'function') {
        queuePrompt({
          text: target.text,
          caseId: null,
          ideaId: null,
          opts: target.opts,
          at: Date.now(),
        });
        retryToast(toast, t('msg.retryQueued'), 'info');
        return true;
      }
      retryToast(toast, t('msg.retryBusy'), 'info');
      return false;
    }
    if (state.ui && state.ui.sending) {
      retryToast(toast, t('msg.retrySending'), 'info');
      return false;
    }
    if (typeof sendPrompt !== 'function') {
      retryToast(toast, t('msg.retryNotReady'), 'error');
      return false;
    }
    const sent = await sendPrompt(target.text, null, null, target.opts);
    return Boolean(sent);
  } catch (error) {
    retryToast(
      toast,
      t('msg.retryFailed', {
        detail: error && error.message ? error.message : t('common.unknownError'),
      }),
      'error',
    );
    return false;
  } finally {
    retryInFlight.delete(targetId);
  }
}

/** Normalize a taskRun from state.taskRuns (tolerates legacy status-only rows). */
function normalizeRunState(run) {
  if (!run || typeof run !== 'object') return null;
  const status = String(run.status || '');
  const hay = `${run.errorCode || ''} ${run.errorText || ''}`;
  let terminal = Boolean(run.terminal) || status === 'done' || status === 'error';
  let outcome = run.outcome ? String(run.outcome) : '';
  if (!outcome) {
    if (status === 'done') outcome = 'done';
    else if (status === 'error') outcome = /timeout|timed[_\s-]?out|超时/i.test(hay) ? 'timeout' : 'failed';
  }
  // v67: an explicit error status is authoritative. A stale/optimistic
  // `outcome:'done'` must never render a failed task as 「已完成」 just because
  // no answer text or steps exist.
  if (status === 'error' && outcome === 'done') {
    outcome = /timeout|timed[_\s-]?out|超时/i.test(hay) ? 'timeout' : 'failed';
  }
  if (outcome === 'done' || outcome === 'failed' || outcome === 'cancelled' || outcome === 'timeout') {
    terminal = true;
  }
  return { ...run, status, terminal, outcome: outcome || null };
}

/**
 * v70 (P2-3): card visibility follows only this task's own run. A stale
 * global agentPhase/activeTaskId can no longer hide receipts or grades.
 */
function taskRunIsLive(state, taskId) {
  const id = String(taskId || '');
  if (!id) return false;
  const runs =
    state && state.taskRuns && typeof state.taskRuns === 'object' ? state.taskRuns : {};
  const run = normalizeRunState(runs[id]);
  return Boolean(run && !run.terminal);
}

function fallbackFormatDuration(ms) {
  const total = Number(ms);
  if (!Number.isFinite(total) || total < 0) return '';
  const seconds = Math.round(total / 1000);
  if (getLocale() === 'en') {
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  }
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} 分 ${seconds % 60} 秒`;
}

function formatDurationMs(ms) {
  // state/timeline.js returns Chinese duration wording; keep the English UI
  // English by formatting locally when the locale is English.
  if (getLocale() === 'en') return fallbackFormatDuration(ms);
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
  if (parts.length) return parts.join(getLocale() === 'en' ? ', ' : '、');
  if (thinkCount > 0) return t('timeline.thinking');
  return '';
}

// state/timeline.js is a pure, Chinese-worded helper (and is outside this
// module's write scope). Translate its known category labels for English.
const TIMELINE_SUMMARY_EN = {
  '搜索网页': 'Web search',
  '打开网页': 'Open page',
  '读取页面': 'Read page',
  '扫描页面元素': 'Scan page',
  '点击': 'Click',
  '填写表单': 'Fill form',
  '查看页面': 'View page',
  '滚动页面': 'Scroll page',
  '截取画面': 'Screenshot',
  '浏览器工具': 'Browser tool',
  '其他工具': 'Other tool',
  '思考': 'Thinking',
};

function translateTimelineSummary(text) {
  if (getLocale() !== 'en') return text;
  let out = String(text || '');
  for (const [zh, en] of Object.entries(TIMELINE_SUMMARY_EN)) {
    if (zh === '思考') {
      out = out.replace(new RegExp(zh, 'g'), en);
    } else {
      out = out.split(zh).join(en);
    }
  }
  return out.replace(/、/g, ', ');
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
  if (/^思考\s*\d+$/.test(out)) out = t('timeline.thinking');
  return translateTimelineSummary(out);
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
  if (thinkCount) parts.push(`${t('timeline.thinking')} ×${thinkCount}`);
  if (toolCount) parts.push(`${t('timeline.toolGeneric')} ×${toolCount}`);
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
 *   - task-owned thinking/steps/messages belong to the turn recorded in
 *     taskTurns / taskRuns.userMessageId; a missing link never guesses the
 *     nearest user message (it stays an orphan). Only task-less legacy data
 *     falls back to the nearest preceding user message;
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
    if (taskId) {
      // v70 (P2-6/P2-7): task-owned entries use explicit ownership only. A
      // missing link stays orphan (turnKey '') instead of being guessed onto
      // the nearest user message — another tab's task must not land in an old
      // local turn. Only task-less legacy data uses fallbackTurn below.
      if (taskTurns[taskId]) return String(taskTurns[taskId]);
      if (runs[taskId] && runs[taskId].userMessageId) return String(runs[taskId].userMessageId);
      return '';
    }
    return fallbackTurn(seq);
  }

  // v70 (P2-7): seq of the last non-empty agent answer for this task (or, for
  // task-less legacy answers, for its turn). A process event after this seq is
  // "late" and must never open a new group after the final answer.
  function lastAgentReplySeq(taskId, turnKey) {
    let taskSeq = -Infinity;
    let turnSeq = -Infinity;
    for (const message of messages) {
      if (!message || message.role !== 'agent') continue;
      if (!String(message.text || '').trim()) continue;
      const seq = sequenceOf(message.seq);
      const mtid = message.taskId ? String(message.taskId) : '';
      if (mtid) {
        if (mtid === taskId && seq > taskSeq) taskSeq = seq;
      } else if (turnKey) {
        const key = turnForEntry('message', message, seq);
        if (key === turnKey && seq > turnSeq) turnSeq = seq;
      }
    }
    return Math.max(taskSeq, turnSeq);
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
      // v70 (P2-7): a late process event for a terminal task (or a run whose
      // state was pruned) folds into that task's last group no matter what is
      // currently streaming; with no existing group it is hidden. A task is
      // late when it arrives after the task's last agent answer or after the
      // run's terminal timestamp. Events before the final answer still form
      // normal split groups (a mid-process stage reply is not "late").
      if (tid) {
        const run = runs[tid] || null;
        const taskTerminal = !run || Boolean(run.terminal);
        if (taskTerminal) {
          const lastReply = lastAgentReplySeq(tid, entry.turnKey || '');
          const payloadTs = Number(payload.ts) || 0;
          const finishedAt = run ? Number(run.finishedAt) || 0 : 0;
          const lateByTime =
            Boolean(run && run.terminal) && finishedAt > 0 && payloadTs > finishedAt;
          const lateByReply = lastReply > -Infinity && entry.seq > lastReply;
          if (lateByTime || lateByReply) {
            const target = lastGroupItemForTask(tid);
            if (target) target.entries.push(entry);
            continue;
          }
        }
      }
      // Late event for an older live turn/task: keep it with its own task's
      // last group instead of splitting the currently streaming group.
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
  // The trailing group stays open until a boundary/terminal state closes it.
  // (closing it here would make every last group look finished)

  // ---- v70 (P2-7): keep late items inside their own turn ------------------
  // Agent messages/approvals/groups carry a taskId whose turn is known from
  // taskTurns/taskRuns. Move them back into that turn's block so a late
  // message never renders after a later user message. Items without a known
  // turn keep their arrival position (explicit legacy task-less data).
  {
    const userOrder = [];
    const userItems = new Map();
    for (const item of built) {
      if (item.type === 'message' && item.payload && item.payload.role === 'user') {
        const rawKey = item.turnKey || (item.payload.id ? String(item.payload.id) : '');
        const key = rawKey || `__user_${userOrder.length}`;
        if (!item.turnKey) item.turnKey = key;
        userOrder.push(key);
        userItems.set(key, item);
      }
    }
    if (userOrder.length) {
      const known = new Set(userOrder);
      const pre = [];
      const buckets = new Map();
      const bucketFor = (key) => {
        if (!buckets.has(key)) buckets.set(key, []);
        return buckets.get(key);
      };
      let currentKey = '';
      for (const item of built) {
        if (item.type === 'message' && item.payload && item.payload.role === 'user') {
          currentKey = item.turnKey || currentKey;
          continue;
        }
        let home = '';
        if (item.type === 'message' || item.type === 'approval') home = item.turnKey || '';
        else if (item.type === 'run') home = (item.group && item.group.turnKey) || '';
        if (home && known.has(home)) {
          bucketFor(home).push(item);
        } else if (currentKey) {
          bucketFor(currentKey).push(item);
        } else {
          pre.push(item);
        }
      }
      built.length = 0;
      built.push(...pre);
      for (const key of userOrder) {
        const userItem = userItems.get(key);
        if (userItem) built.push(userItem);
        built.push(...(buckets.get(key) || []));
      }
    }
  }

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
    // v68 (P2-5): per-group timing only borrows the task-wide start/end for
    // the FIRST/LAST group of the task. Split groups no longer all show the
    // whole task duration.
    group.isFirstOfTask = siblings.length > 0 && siblings[0] === group;
    // Only groups owned by a task can be superseded by a later group of that
    // task; task-less legacy groups stay open for the legacy fallback below.
    if (group.taskId && !isLastOfTask) group.closed = true;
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

  // Legacy fallback: only an explicit pre-timeline snapshot (no taskRuns and
  // no taskTurns at all) may use the global phase to mark the single last
  // task-less group running. Any state with run data is governed solely by
  // taskRuns, so a stale agentPhase can never make a group look live.
  // AGENT_RUNNING_PHASES is the same exported set as timeline/app and
  // deliberately excludes human_control (the human is driving the browser).
  const legacySnapshot =
    Object.keys(runs).length === 0 && Object.keys(taskTurns).length === 0;
  const runningPhase =
    legacySnapshot && AGENT_RUNNING_PHASES.includes(state && state.agentPhase);
  if (runningPhase) {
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

  // v7.4 — mark the newest run group and the newest live group. The detailed
  // mode expands only the newest live group; every older group stays level 1.
  if (runGroups.length) {
    runGroups[runGroups.length - 1].isLatestRun = true;
    for (let i = runGroups.length - 1; i >= 0; i -= 1) {
      if (runGroups[i].state === 'running') {
        runGroups[i].isLatestRunning = true;
        break;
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

function toolStepNode(step, groupState) {
  const key = `tool:${step.stepId}`;
  const expanded = Boolean(ctxState && ctxState.ui && ctxState.ui.collapsedTools && ctxState.ui.collapsedTools[key]);
  const bodyId = `tool-body-${step.stepId}`;
  const label = toolLabel(step.tool || step.title);
  // A step that was still "active" when its group stopped running is
  // interrupted (cancel/fail/legacy snapshot) — never keep a live spinner.
  const status =
    step.status === 'active' && groupState !== 'running' ? 'interrupted' : step.status;
  const statusText =
    status === 'active'
      ? t('timeline.stepActive')
      : status === 'done'
        ? t('timeline.stepDone')
        : status === 'failed'
          ? t('timeline.stepFailed')
          : status === 'interrupted'
            ? t('timeline.stepInterrupted')
            : status === 'skipped'
              ? t('timeline.stepSkipped')
              : t('timeline.stepWaiting');
  return el(
    'div',
    { class: `trace trace--tool trace--${status}`, attrs: { 'aria-label': t('timeline.toolCall') } },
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
      el('span', { class: 'trace__label', text: t('timeline.toolCall') }),
      el('span', { class: 'trace__name', text: label }),
      el('span', { class: 'trace__status' },
        status === 'active' ? el('span', { class: 'spinner spinner--xs' }) : null,
        el('span', { text: statusText })),
    ),
    el('div', { class: 'trace__body', id: bodyId, hidden: !expanded },
      step.inputDetail
        ? el('div', { class: 'trace__section' },
            el('span', { class: 'trace__section-label', text: t('timeline.toolArgs') }),
            el('pre', { class: 'trace__text', text: step.inputDetail }))
        : null,
      step.resultDetail
        ? el('div', { class: 'trace__section' },
            el('span', { class: 'trace__section-label', text: t('timeline.toolResult') }),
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
    { class: 'trace trace--think', attrs: { 'aria-label': t('timeline.thinking') } },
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
      el('span', { class: 'trace__label', text: t('timeline.thinking') }),
      el('span', {
        class: 'trace__meta',
        text: length
          ? t('timeline.thinkingDone', { count: length })
          : t('timeline.thinkingNow'),
      }),
    ),
    el('div', { class: 'trace__body', id: bodyId, hidden: !expanded },
      el('pre', {
        class: 'trace__text',
        text: thought.text || t('timeline.thinkingNow'),
      })),
  );
}

function planStatusLabel(status) {
  if (status === 'completed') return t('timeline.planCompleted');
  if (status === 'in_progress') return t('timeline.planInProgress');
  return t('timeline.planPending');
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
    { class: 'plan-card', attrs: { 'aria-label': t('timeline.plan') } },
    el(
      'div',
      { class: 'plan-card__head' },
      el('span', { class: 'plan-card__title', text: t('timeline.plan') }),
      el('span', {
        class: 'plan-card__progress',
        text: t('timeline.planProgress', { done, total: todos.length }),
      }),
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

function stallTextForIdle(ms) {
  const idle = Number(ms) || 0;
  if (idle >= 90000) return t('timeline.stallLong');
  if (idle >= 30000) return t('timeline.stallSome', { seconds: Math.floor(idle / 1000) });
  return '';
}

function groupTimingInfo(group) {
  const run = group.run || null;
  let firstTs = 0;
  let lastTs = 0;
  for (const entry of group.entries || []) {
    const payload = entry && entry.payload ? entry.payload : {};
    const start = Number(payload.startedAt || payload.ts) || 0;
    const end = Number(payload.finishedAt || payload.startedAt || payload.ts) || 0;
    if (start > 0 && (!firstTs || start < firstTs)) firstTs = start;
    if (end > 0 && end > lastTs) lastTs = end;
  }
  const runStarted = Number(run && run.startedAt) || 0;
  const runFinished = Number(run && run.finishedAt) || 0;
  const runLast = Number(run && run.lastEventAt) || 0;
  // v68 (P2-5): a group's own entries define its span. Only the first group
  // of a task may include the task's submission time and only the trailing
  // group may include the task's finish time; middle/split groups stay local.
  let startedAt = firstTs || runStarted || runLast || 0;
  if (group.isFirstOfTask && runStarted > 0 && (startedAt <= 0 || runStarted < startedAt)) {
    startedAt = runStarted;
  }
  let finishedAt = 0;
  if (group.state !== 'running') {
    finishedAt = lastTs || runFinished || runLast || startedAt;
    if (group.isTrailingOfTask && runFinished > finishedAt) finishedAt = runFinished;
    if (finishedAt < startedAt) finishedAt = startedAt;
  }
  // Stall detection still uses the run's liveness (which may include events
  // not rendered inside this group, e.g. a streaming agent message).
  const lastEventAt = Math.max(lastTs || 0, runLast || 0) || startedAt;
  return { startedAt, finishedAt, lastEventAt };
}

/* --------------------------------------------------------------------------
   v7.4 — running copy in the agent's own words.
   Priority: current plan todo -> recent thinking -> stage reply -> tool label.
   Tool names remain only as a fallback, never the primary "正在浏览器工具".
   -------------------------------------------------------------------------- */

function cleanActivityText(value, limit = 32) {
  let text = String(value == null ? '' : value)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  const stop = text.search(/[。！？!?；;]\s*/);
  if (stop > 0) text = text.slice(0, stop);
  text = text.replace(/^[-•·\d.\s]+/, '').trim();
  const chars = Array.from(text);
  if (chars.length > limit) text = `${chars.slice(0, limit).join('')}…`;
  return text;
}

function planActivityText(state, taskId) {
  if (!taskId || !state) return '';
  const plan = state.plans && typeof state.plans === 'object' ? state.plans[taskId] : null;
  const todos = Array.isArray(plan && plan.todos) ? plan.todos : [];
  if (!todos.length) return '';
  const active = todos.find((item) => item && item.status === 'in_progress');
  const next = todos.find((item) => item && item.status !== 'completed' && item.status !== 'in_progress');
  const content = cleanActivityText((active || next || {}).content, 30);
  if (!content) return '';
  return /^(正在|在|准备|已)/.test(content)
    ? content
    : t('timeline.ongoingTodo', { content });
}

function recentThinkingActivity(group, state, taskId) {
  const entries = group.entries || [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || entry.kind !== 'think') continue;
    const text = cleanActivityText(entry.payload && entry.payload.text, 34);
    if (text) return text;
  }
  if (!taskId) return '';
  const thoughts = Array.isArray(state && state.thinking) ? state.thinking : [];
  let best = '';
  let bestSeq = -Infinity;
  for (const thought of thoughts) {
    if (!thought || String(thought.taskId || '') !== taskId) continue;
    const text = cleanActivityText(thought.text, 34);
    if (!text) continue;
    const seq = Number(thought.seq) || 0;
    if (seq >= bestSeq) {
      bestSeq = seq;
      best = text;
    }
  }
  return best;
}

function stageReplyActivity(state, taskId) {
  if (!taskId) return '';
  const messages = Array.isArray(state && state.messages) ? state.messages : [];
  let best = '';
  let bestSeq = -Infinity;
  for (const message of messages) {
    if (!message || message.role !== 'agent') continue;
    if (String(message.taskId || '') !== taskId) continue;
    const text = cleanActivityText(message.text, 34);
    if (!text) continue;
    const seq = Number(message.seq) || 0;
    if (seq >= bestSeq) {
      bestSeq = seq;
      best = text;
    }
  }
  return best;
}

function latestToolActivity(group) {
  const entries = group.entries || [];
  let chosen = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || entry.kind !== 'step' || !entry.payload) continue;
    chosen = entry.payload;
    if (entry.payload.status === 'active') break;
  }
  if (!chosen) return '';
  const label = toolLabel(chosen.tool || chosen.title || '');
  if (!label) return '';
  return t('timeline.ongoingTool', { label });
}

function runGroupActivityText(group, run, state) {
  if (run && run.status === 'cancelling') return t('timeline.cancelling');
  const taskId = group.taskId || '';
  return (
    planActivityText(state, taskId) ||
    recentThinkingActivity(group, state, taskId) ||
    stageReplyActivity(state, taskId) ||
    latestToolActivity(group) ||
    t('timeline.executing')
  );
}

function runGroupTitle(group, run, mode = 'current', state = null) {
  const stateName = group.state;
  let title;
  if (stateName === 'running') {
    if (run && run.status === 'cancelling') {
      title = mode === 'collapsed' ? t('timeline.runningCancel') : t('timeline.cancelling');
    } else {
      const activity = runGroupActivityText(group, run, state);
      title = mode === 'collapsed'
        ? t('timeline.runningActivity', { activity })
        : activity;
    }
  } else if (stateName === 'failed') {
    title = run && run.outcome === 'timeout' ? t('timeline.timeout') : t('timeline.failed');
  } else if (stateName === 'cancelled') {
    title = group.isOldAttempt ? t('timeline.interrupted') : t('timeline.cancelled');
  } else {
    title = t('timeline.done');
  }
  const attempt = group.attempt;
  if (attempt && attempt.count > 1) {
    title = t('timeline.attempt', { n: attempt.index + 1, title });
  }
  return title;
}

// toggleRun in app.js flips the stored boolean, while an unstored key has a
// mode-dependent default (v7.4: current/collapsed closed, detailed opens the
// newest live group). Resolve that mismatch here so the first click always
// lands on the opposite of what the user is looking at, without touching
// app.js. A stored value that already equals the desired state is left alone:
// the mode map above already marks the override for the current mode.
function toggleRunGroup(key, expanded) {
  const toggle = ctxActions && ctxActions.toggleRun;
  if (typeof toggle !== 'function') return;
  const stored =
    ctxState && ctxState.ui && ctxState.ui.expandedRuns
      ? ctxState.ui.expandedRuns[key]
      : undefined;
  const desired = !expanded;
  if (typeof stored !== 'boolean') {
    toggle(key);
    if (!desired) toggle(key);
    return;
  }
  if (stored !== desired) toggle(key);
}

function prefersReducedMotion() {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  } catch {
    return false;
  }
}

/**
 * v7.4 — local expand/collapse for the run group. The store still records the
 * override via ctxActions.toggleRun (so it survives a re-render), while the
 * transient class drives the CSS pill-slide + grid-row transition. No JS frame
 * loop: the browser interpolates transform and grid-template-rows.
 */
function applyRunExpanded(groupEl, next, animate) {
  if (!groupEl) return;
  const headEl = groupEl.querySelector('.run-group__head');
  const bodyEl = groupEl.querySelector('.run-group__body');
  groupEl.classList.toggle('is-open', next);
  if (groupEl.dataset) groupEl.dataset.expanded = next ? 'true' : 'false';
  if (headEl) headEl.setAttribute('aria-expanded', String(next));
  // A 0fr grid row hides the traces visually, but their buttons would stay in
  // the tab order; `inert` removes the collapsed body from focus and AT.
  if (bodyEl) {
    if (next) {
      if (typeof bodyEl.removeAttribute === 'function') bodyEl.removeAttribute('inert');
      else bodyEl.inert = false;
    } else if (typeof bodyEl.setAttribute === 'function') {
      bodyEl.setAttribute('inert', '');
    }
  }
  if (!animate || prefersReducedMotion()) return;
  groupEl.classList.remove('is-expanding', 'is-collapsing');
  groupEl.classList.add(next ? 'is-expanding' : 'is-collapsing');
  if (typeof setTimeout === 'function') {
    const timer = setTimeout(() => {
      groupEl.classList.remove('is-expanding', 'is-collapsing');
    }, 640);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
}

function runGroupNode(group, state) {
  const key = group.key || `run:${group.taskId || ''}:${group.seq}`;
  const groupState = group.state || 'done';
  const mode = getTimelineMode();
  const run =
    group.run ||
    (group.taskId && state && state.taskRuns ? normalizeRunState(state.taskRuns[group.taskId]) : null);
  const expandedRuns = (ctxState && ctxState.ui && ctxState.ui.expandedRuns) || {};
  const hasOverride = Object.prototype.hasOwnProperty.call(expandedRuns, key);
  const hasModeOverride = hasOverride && expandedRunModes.get(key) === mode;
  // v7.4 — mode decides the default level-2 state:
  //   collapsed: never open unless the user opened it;
  //   current:   level 1 only (header + current action), body closed;
  //   detailed:  the newest live group opens its body; older ones stay level 1.
  // An explicit user toggle wins inside the mode where it was made and
  // survives re-renders; a mode switch starts from the new mode's default.
  const modeDefaultExpanded =
    mode === 'detailed' &&
    groupState === 'running' &&
    Boolean(group.isLatestRunning || group.isLatestRun);
  const expanded = hasModeOverride ? Boolean(expandedRuns[key]) : modeDefaultExpanded;
  const bodyId = `run-body-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const taskId = group.taskId || groupTaskId(group);
  const entries = group.entries || [];
  const now = Date.now();
  const timing = groupTimingInfo(group);
  const titleText = runGroupTitle(group, run, mode, state);
  const summary = summarizeEntries(entries);
  const detail = activityCountsDetail(entries);
  const durationMs = timing.finishedAt > timing.startedAt && timing.startedAt > 0
    ? timing.finishedAt - timing.startedAt
    : 0;
  const durationText = durationMs > 0 ? formatDurationMs(durationMs) : '';
  const failedError =
    groupState === 'failed' && run ? describeRunErrorText(run.errorCode, run) : '';
  const titleChars = Array.from(titleText).length;
  const marquee =
    mode !== 'collapsed' && groupState === 'running' && titleChars > 20;
  const marqueeShift = marquee ? -Math.min(220, (titleChars - 20) * 12) : 0;

  // ---- meta: running shows live elapsed + stall hint, terminal shows duration
  let metaText = '';
  const metaChildren = [];
  if (groupState === 'running') {
    const startedAt = timing.startedAt;
    if (startedAt > 0) {
      metaChildren.push(
        el('span', {
          class: 'run-group__elapsed',
          dataset: {
            runElapsed: '',
            runKey: key,
            taskId: taskId || '',
            startedAt: String(startedAt),
          },
          attrs: { 'aria-hidden': 'true' },
          text: formatElapsedClock(now - startedAt),
        }),
      );
    }
    const stallText = startedAt > 0 ? stallTextForIdle(now - timing.lastEventAt) : '';
    metaChildren.push(
      el('span', {
        class: 'run-group__stall',
        dataset: { runStall: '', runKey: key },
        attrs: { 'aria-hidden': 'true' },
        text: stallText,
        hidden: !stallText,
      }),
    );
    metaText = `${startedAt > 0 ? formatElapsedClock(now - startedAt) : ''}${stallText}`;
  } else {
    const parts = [];
    if (durationText) parts.push(t('timeline.duration', { duration: durationText }));
    else if (groupState === 'done' && summary) parts.push(summary);
    metaText = parts.length ? `· ${parts.join(' · ')}` : '';
    metaChildren.push(el('span', { class: 'run-group__meta-text', text: metaText }));
    // The activity summary is optional and low-key: only shown once the row
    // is opened, so the collapsed bar stays "已完成 · 用时 12 秒".
    if (groupState === 'done' && summary && durationText) {
      metaChildren.push(el('span', { class: 'run-group__summary', text: `· ${summary}` }));
    }
  }
  const meta = el('span', { class: 'run-group__meta' }, metaChildren);
  if (detail) meta.setAttribute('title', detail);

  const ariaBits = [titleText];
  if (groupState === 'done' && summary) ariaBits.push(summary);
  if (durationText) ariaBits.push(t('timeline.duration', { duration: durationText }));
  if (failedError) ariaBits.push(failedError);
  const ariaLabel = ariaBits.join('，');

  const body = el(
    'div',
    { class: 'run-group__body', id: bodyId, attrs: expanded ? null : { inert: true } },
    el(
      'div',
      { class: 'run-group__body-inner' },
      entries.map((entry) =>
        entry.kind === 'think' ? thinkingNode(entry.payload) : toolStepNode(entry.payload, groupState),
      ),
    ),
  );
  // v3.8 slots host the persistent ask-card / plan-review instances. They are
  // siblings of the collapsible body so the cards stay visible by default;
  // syncV38Cards moves them into the group whose taskId matches.
  const v38Slots = el('div', { class: 'run-group__v38' },
    el('div', { class: 'ask-card-slot', attrs: { 'data-kind': 'ask' } }),
    el('div', { class: 'plan-review-slot', attrs: { 'data-kind': 'plan' } }),
  );
  let groupEl = null;
  const head = el(
    'button',
    {
      class: 'run-group__head',
      type: 'button',
      dataset: { focusKey: 'run-toggle:' + key },
      attrs: {
        'aria-expanded': String(expanded),
        'aria-controls': bodyId,
        'aria-label': ariaLabel,
        title: detail || ariaLabel,
      },
      on: {
        click: () => {
          const open = groupEl ? groupEl.classList.contains('is-open') : expanded;
          applyRunExpanded(groupEl, !open, true);
          expandedRunModes.set(key, mode);
          toggleRunGroup(key, open);
        },
      },
    },
    el('span', { class: 'run-group__chev' }, svgIcon('chevron-right', 13)),
    groupState === 'running'
      ? el('span', { class: 'run-group__spinner spinner spinner--xs', attrs: { 'aria-hidden': 'true' } })
      : el(
          'span',
          {
            class: `run-group__status-icon run-group__status-icon--${groupState}`,
            attrs: { 'aria-hidden': 'true' },
          },
          svgIcon(groupState === 'done' ? 'check' : groupState === 'failed' ? 'x' : 'minus', 12),
        ),
    el(
      'span',
      {
        class: 'run-group__title',
        attrs: { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
        style: marquee ? { '--v74-marquee-shift': `${marqueeShift}px` } : undefined,
      },
      el('span', { class: 'run-group__title-text', text: titleText }),
    ),
    meta,
  );
  // v3.9 — pause/resume sits at the right end of the header row. Only a live,
  // non-terminal run may be paused; finished/failed/cancelled groups lose it.
  const paused = taskId ? pausedTasks.has(taskId) : false;
  const canPause = groupState === 'running' && Boolean(taskId) && Boolean(run) && !run.terminal;
  const pauseButton = canPause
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
  const errorLine = failedError
    ? el(
        'div',
        { class: 'run-group__error', attrs: { role: 'alert' } },
        el('span', { text: failedError }),
      )
    : null;
  const classes = [
    'run-group',
    `is-${groupState}`,
    groupState === 'running' ? 'is-active' : '',
    group.isOldAttempt ? 'is-old-attempt' : '',
    `is-mode-${mode}`,
    expanded ? 'is-open' : '',
    marquee ? 'is-marquee' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const section = el(
    'section',
    {
      class: classes,
      dataset: {
        runKey: key,
        taskId: taskId || '',
        runState: groupState,
        startedAt: String(timing.startedAt || 0),
        lastEventAt: String(timing.lastEventAt || 0),
        timelineMode: mode,
        expanded: expanded ? 'true' : 'false',
      },
      attrs: { 'aria-label': `执行过程：${titleText}` },
    },
    el('div', { class: 'run-group__header' }, head, pauseButton),
    errorLine,
    v38Slots,
    body,
  );
  groupEl = section;
  return section;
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
        el('div', { class: 'approval__kicker', text: t('sentinel.kicker') }),
        el('div', {
          class: 'approval__title',
          text: approval.risk === 'L2' ? t('sentinel.highRiskTitle') : t('sentinel.confirmTitle'),
        }),
      ),
      el('span', {
        class: 'approval__risk',
        text: approval.risk === 'L2' ? t('sentinel.riskL2') : t('sentinel.riskL1'),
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
              el('span', { text: t('sentinel.task', { id: shortId(approval.taskId) }) }),
            )
          : null,
        approval.expiresAt
          ? el(
              'span',
              { class: 'approval__meta-item' },
              svgIcon('clock', 12),
              el('span', {
                text: expired
                  ? t('sentinel.expiredAt', { time: formatClock(Date.parse(approval.expiresAt)) })
                  : t('sentinel.validUntil', { time: formatClock(Date.parse(approval.expiresAt)) }),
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
        text: t('sentinel.l2Note'),
      }),
    );
  }

  if (approval.status === 'pending' && (approval.takeover === 'done' || state.owner === 'human')) {
    children.push(
      el('p', {
        class: 'approval__note approval__note--ok',
        text: t('sentinel.takeoverNote'),
      }),
    );
  }

  if (decided) {
    const approved = approval.status === 'approved';
    const label = approved
      ? approval.scope === 'task'
        ? t('sentinel.resolvedTask')
        : t('sentinel.resolvedOnce')
      : t('sentinel.resolvedDenied');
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
        el('span', { text: approval.error || t('sentinel.staleFallback') }),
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
            attrs: {
              title: approval.risk === 'L2'
                ? t('sentinel.l2PolicyTitle')
                : t('sentinel.approveOnceTitle'),
            },
            on: { click: () => actions.decideApproval(approval.approvalId, 'approve', 'once') },
          },
          el('span', { text: t('sentinel.approveOnce') }),
        ),
        el(
          'button',
          {
            class: 'btn btn--secondary btn--sm',
            type: 'button',
            disabled,
            dataset: { focusKey: `approval:${approval.approvalId}:task` },
            attrs: {
              title: approval.risk === 'L2'
                ? t('sentinel.l2PolicyTitle')
                : t('sentinel.allowTaskTitle'),
            },
            on: { click: () => actions.decideApproval(approval.approvalId, 'approve', 'task') },
          },
          el('span', { text: t('sentinel.allowTask') }),
        ),
        el(
          'button',
          {
            class: 'btn btn--danger btn--sm',
            type: 'button',
            disabled,
            dataset: { focusKey: `approval:${approval.approvalId}:deny` },
            attrs: { title: t('sentinel.denyTitle') },
            on: { click: () => actions.decideApproval(approval.approvalId, 'deny') },
          },
          el('span', { text: t('sentinel.deny') }),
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
            attrs: { title: t('sentinel.takeoverTitle') },
            on: { click: () => actions.takeoverFromApproval(approval.approvalId) },
          },
          takeoverSubmitting ? el('span', { class: 'spinner spinner--sm' }) : svgIcon('hand', 13),
          el('span', {
            text: takeoverSubmitting
              ? t('sentinel.takingOver')
              : approval.takeover === 'done' || state.owner === 'human'
                ? t('sentinel.takeoverDone')
                : t('sentinel.takeover'),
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
        text: t('sentinel.takeoverFailed', { detail: approval.takeoverError }),
      }),
    );
  }

  if (!decided && !stale) {
    let footText = '';
    if (submitting) footText = t('sentinel.submitting');
    else if (expired) footText = t('sentinel.expired');
    else if (takeoverSubmitting) footText = t('sentinel.requestingTakeover');
    else if (approval.taskId) footText = t('sentinel.task', { id: shortId(approval.taskId) });
    else footText = t('sentinel.oneShotNote');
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
        el('span', { text: t('sentinel.footer') }),
      ),
    );
  }

  return el(
    'section',
    {
      class: `approval${approval.risk === 'L2' ? ' is-L2' : ''}`,
      attrs: { 'aria-label': t('sentinel.aria') },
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
// v5.3 — conversationId + taskId -> receipt card instance (one persistent
// card per task) and the small retry bookkeeping used when the receipt is
// persisted just after the final agent event arrives. v77 (P1-2): the
// conversation dimension keeps a card from being reused across conversations.
const receiptCards = new Map();
const receiptRetries = new Map();
// v5.5 — conversationId + taskId -> grader card instance.
const graderCards = new Map();
let lastReceiptConversationId = null;
let lastGraderConversationId = null;

function cardKeyFor(conversationId, taskId) {
  return `${conversationId || ''}\u0000${taskId || ''}`;
}
const pausedTasks = new Set();
// v7.4 — run key -> mode in which the user last toggled it. A manual
// expansion is honored only inside that mode, so switching to "全部收起"
// starts collapsed instead of inheriting an open row from another mode.
const expandedRunModes = new Map();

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

/**
 * v70 (P2-4): one quiet 12px footer per turn. The retry action is read at
 * click time so a re-render can never hold a stale closure. Status/outcome
 * come only from taskRuns (never the global agentPhase).
 */
function makeTurnFooterItem({ taskId, kind, parts, retryable, turnKey, seq, noreply = false }) {
  return {
    seq,
    create: () => {
      const classes = ['turn-footer', `is-${kind}`];
      if (noreply && kind !== 'noreply') classes.push('is-noreply');
      const footer = el(
        'div',
        {
          class: classes.join(' '),
          attrs: { role: 'status', 'aria-live': 'polite' },
          dataset: { turnFooter: kind, taskId: taskId || '', turnKey: turnKey || '' },
        },
        el('span', { class: 'turn-footer__text', text: parts.join(' · ') }),
      );
      if (retryable && taskId) {
        footer.append(
          el(
            'button',
            {
              class: 'turn-footer__retry',
              type: 'button',
              dataset: {
                focusKey: `turn-retry:${taskId}`,
                action: 'retry-run',
                taskId,
              },
              attrs: { title: t('msg.retryTurn'), 'aria-label': t('msg.retryTurn') },
              on: {
                click: () => {
                  const retry = ctxActions?.retryRun || ctxActions?.retryTask;
                  if (typeof retry !== 'function') return;
                  try {
                    const result = retry(taskId);
                    if (result && typeof result.catch === 'function') result.catch(() => {});
                  } catch {
                    /* the retry action reports its own errors */
                  }
                },
              },
            },
            svgIcon('refresh', 12),
            el('span', { class: 'turn-footer__retry-label', text: t('msg.retryTurnLabel') }),
          ),
        );
      }
      return footer;
    },
  };
}

export function createChatStream(ctx, { scrollRoot } = {}) {
  ctxRef = ctx;
  forceUpdateRef = () => { if (ctxState) update(ctxState, ctxState, true); };
  const root = el('div', { class: 'stream', attrs: { role: 'log', 'aria-label': t('msg.streamAria') } });
  let lastSlices = null;
  let lastState = null;
  let lastCounts = null;
  let expiryTimer = null;
  let clockTimer = null;
  // v73: cache the live-timer DOM targets at rebuild time. The 1s tick used to
  // re-run querySelectorAll('[data-run-elapsed]') over the whole stream (plus
  // closest/querySelector per node) every second, which grows with the
  // conversation length. The nodes only change on update(), so cache them.
  let clockTargets = [];
  // v73: coalesce same-frame updates. Multiple store notifications per task
  // event (message + run touch + phase) used to rebuild the whole stream once
  // each. Non-forced updates now render on the next animation frame; forced
  // updates (clicks) still render synchronously, and environments without
  // requestAnimationFrame keep the old synchronous behaviour.
  let pendingState = null;
  let pendingForce = false;
  let rafId = 0;
  const expiredSeen = new Set();

  function startClock() {
    if (clockTimer || typeof setInterval !== 'function') return;
    clockTimer = setInterval(() => syncRunClocks(), 1000);
  }

  function stopClock() {
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = null;
  }

  // Rebuild the clock target cache after the stream DOM is rebuilt. Reads the
  // static taskId/startedAt attributes once instead of on every 1s tick.
  function refreshClockTargets() {
    const targets = [];
    for (const node of root.querySelectorAll('[data-run-elapsed]')) {
      const groupEl = node.closest('.run-group');
      targets.push({
        node,
        taskId: node.getAttribute('data-task-id') || '',
        startedAt: Number(node.getAttribute('data-started-at')) || 0,
        groupEl,
        stallNode: groupEl ? groupEl.querySelector('[data-run-stall]') : null,
      });
    }
    clockTargets = targets;
  }

  // 1s UI-only tick: updates elapsed text + stall hint in place, never calls
  // update() (which would rebuild DOM, drop focus and reset scroll/expansion).
  // v73: iterate the cached targets and only touch textContent when the text
  // actually changed (setting textContent re-creates the text node in a real
  // DOM). Query cost no longer grows with the rest of the stream.
  function syncRunClocks() {
    if (!lastState) return;
    if (!clockTargets.length) {
      stopClock();
      return;
    }
    const now = Date.now();
    const runs =
      lastState.taskRuns && typeof lastState.taskRuns === 'object' ? lastState.taskRuns : {};
    const normalized = new Map();
    for (const target of clockTargets) {
      let run = null;
      if (target.taskId) {
        if (!normalized.has(target.taskId)) {
          normalized.set(target.taskId, normalizeRunState(runs[target.taskId]));
        }
        run = normalized.get(target.taskId);
      }
      if (run && run.terminal) continue; // terminal groups lose their live timer
      const startedAt = Number(run && run.startedAt) || target.startedAt;
      if (!startedAt) continue;
      const elapsed = Math.max(0, now - startedAt);
      const elapsedText = formatElapsedClock(elapsed);
      if (target.node.textContent !== elapsedText) target.node.textContent = elapsedText;
      const groupEl = target.groupEl;
      if (!groupEl) continue;
      const stallNode = target.stallNode;
      if (stallNode) {
        const lastEventAt =
          Number(run && run.lastEventAt) ||
          Number(groupEl.getAttribute('data-last-event-at')) ||
          startedAt;
        const stallText = stallTextForIdle(now - lastEventAt);
        if (stallNode.textContent !== stallText) stallNode.textContent = stallText;
        stallNode.hidden = !stallText;
        groupEl.classList.toggle('is-stalled', Boolean(stallText) && now - lastEventAt < 90000);
        groupEl.classList.toggle('is-stuck', now - lastEventAt >= 90000);
      }
    }
  }

  function buildItems(state) {
    const built = deriveChatItems(state);
    const plans = state.plans && typeof state.plans === 'object' ? state.plans : {};
    const renderedPlanTasks = new Set();
    const items = [];
    for (const item of built) {
      if (item.type === 'run') {
        const group = item.group;
        let plan = group.taskId && plans[group.taskId] ? plans[group.taskId] : null;
        if (!plan) {
          for (const entry of group.entries) {
            const taskId = entry && entry.payload ? entry.payload.taskId : '';
            if (taskId && plans[taskId]) {
              plan = plans[taskId];
              break;
            }
          }
        }
        if (plan && plan.taskId && !renderedPlanTasks.has(plan.taskId)) {
          renderedPlanTasks.add(plan.taskId);
          items.push({
            seq: group.seq - 0.5,
            create: () => planCardNode(plan),
            turnKey: group.turnKey || '',
            taskId: plan.taskId || group.taskId || '',
          });
        }
        items.push({
          seq: group.seq,
          create: () => {
            const node = runGroupNode(group, state);
            node.__v38Group = group;
            return node;
          },
          turnKey: group.turnKey || '',
          taskId: group.taskId || '',
        });
      } else if (item.type === 'message') {
        const taskId = item.payload && item.payload.taskId ? String(item.payload.taskId) : '';
        items.push({
          seq: item.seq,
          create: () => messageNode(item.payload, state),
          turnKey: item.turnKey || '',
          taskId,
        });
      } else if (item.type === 'approval') {
        const taskId = item.payload && item.payload.taskId ? String(item.payload.taskId) : '';
        items.push({
          seq: item.seq,
          create: () => approvalNode(item.payload, state),
          turnKey: item.turnKey || '',
          taskId,
        });
      } else {
        items.push({
          seq: item.seq,
          create: () => null,
          turnKey: item.turnKey || '',
          taskId: '',
        });
      }
    }

    // ---- v70 (P2-4): one footer per turn, grouped by buildTurns -----------
    // Runs are normalized first so legacy status-only rows (terminal flag
    // missing) still produce a correct footer. No branch here reads the
    // global agentPhase or activeTaskId.
    const messages = Array.isArray(state.messages) ? state.messages : [];
    const runs = {};
    if (state.taskRuns && typeof state.taskRuns === 'object') {
      for (const [taskId, rawRun] of Object.entries(state.taskRuns)) {
        const run = normalizeRunState(rawRun);
        if (taskId && run) runs[String(taskId)] = run;
      }
    }
    const taskTurns =
      state.taskTurns && typeof state.taskTurns === 'object' ? state.taskTurns : {};
    const turns =
      typeof buildTurns === 'function'
        ? buildTurns({ ...state, taskRuns: runs, taskTurns })
        : [];

    function attemptsOfTurn(turn) {
      const out = [];
      if (turn && Array.isArray(turn.attempts)) {
        for (const attempt of turn.attempts) {
          const taskId = attempt && attempt.taskId ? String(attempt.taskId) : '';
          const run = attempt && attempt.run ? attempt.run : taskId ? runs[taskId] : null;
          if (taskId && run) out.push({ taskId, run });
        }
      }
      if (!out.length && turn && Array.isArray(turn.taskIds)) {
        for (const taskId of turn.taskIds) {
          const id = String(taskId);
          if (runs[id]) out.push({ taskId: id, run: runs[id] });
        }
      }
      if (!out.length && turn && turn.run && turn.run.taskId && runs[String(turn.run.taskId)]) {
        const id = String(turn.run.taskId);
        out.push({ taskId: id, run: runs[id] });
      }
      out.sort(
        (a, b) =>
          (Number(a.run.startedAt) || 0) - (Number(b.run.startedAt) || 0) ||
          String(a.taskId).localeCompare(String(b.taskId)),
      );
      return out;
    }

    function taskIdsOfTurn(turn, attempts) {
      const ids = new Set();
      for (const attempt of attempts) ids.add(attempt.taskId);
      if (turn && turn.run && turn.run.taskId) ids.add(String(turn.run.taskId));
      if (turn && Array.isArray(turn.taskIds)) {
        for (const taskId of turn.taskIds) ids.add(String(taskId));
      }
      return ids;
    }

    function findAnchorIndex(turnKey, taskIds) {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i];
        if (turnKey && item.turnKey === turnKey) return i;
        if (item.taskId && taskIds.has(item.taskId)) return i;
      }
      return -1;
    }

    const legacyRunningTurnKeys = new Set();
    for (const item of built) {
      if (
        item.type === 'run' &&
        item.group &&
        item.group.state === 'running' &&
        !item.group.taskId
      ) {
        legacyRunningTurnKeys.add(item.group.turnKey || '');
      }
    }

    const turnInfos = [];
    for (const turn of turns) {
      if (!turn) continue;
      const attempts = attemptsOfTurn(turn);
      const turnKey = String(
        turn.key || turn.userMessageId || (turn.userMessage && turn.userMessage.id) || '',
      );
      const taskIds = taskIdsOfTurn(turn, attempts);
      const userMessage =
        turn.userMessage ||
        (turn.userMessageId
          ? messages.find(
              (message) =>
                message &&
                message.role === 'user' &&
                String(message.id) === String(turn.userMessageId),
            )
          : null);
      const live =
        attempts.some((attempt) => attempt.run && !attempt.run.terminal) ||
        (!attempts.length && legacyRunningTurnKeys.has(turnKey));
      let anchorIndex = findAnchorIndex(turnKey, taskIds);
      if (anchorIndex < 0 && !userMessage && attempts.length) {
        // Orphan task turn (no local user message, e.g. a task started in
        // another tab): keep its footer visible at the end of the stream
        // rather than guessing which user turn it belongs to. A negative
        // anchor (-1) means "before index 0" for an empty stream.
        anchorIndex = items.length - 1;
      }
      turnInfos.push({
        turn,
        attempts,
        turnKey,
        taskIds,
        userMessage,
        live,
        anchorIndex,
      });
    }

    const insertions = [];
    let footerAdded = false;
    let anyLiveTurn = false;
    for (const info of turnInfos) {
      if (info.live) {
        anyLiveTurn = true;
        continue;
      }
      if (info.anchorIndex < 0 && !info.attempts.length) continue;
      const { turn, attempts, turnKey, userMessage } = info;
      const anchorSeq = Number(items[info.anchorIndex] && items[info.anchorIndex].seq) || 0;
      const latestAttempt = attempts[attempts.length - 1] || null;
      const run = latestAttempt ? latestAttempt.run : null;
      let footerItem = null;
      if (run) {
        const outcome = run.outcome || (run.status === 'error' ? 'failed' : 'done');
        const label =
          outcome === 'failed'
            ? t('timeline.failed')
            : outcome === 'timeout'
              ? t('timeline.timeout')
              : outcome === 'cancelled'
                ? t('timeline.cancelled')
                : t('timeline.done');
        const startedAt = Number(run.startedAt) || 0;
        const finishedAt = Number(run.finishedAt) || 0;
        const duration =
          startedAt > 0 && finishedAt > startedAt
            ? formatDurationMs(finishedAt - startedAt)
            : '';
        const parts = [label];
        if (duration) parts.push(t('timeline.duration', { duration }));
        // v63 (P1-7): taskId-based evidence first; the seq rule is a legacy fallback.
        const noAnswer =
          outcome === 'done' && userMessage
            ? !turnHasAgentAnswer({
                messages,
                runs,
                taskTurns,
                latest: { taskId: latestAttempt.taskId, run },
                lastUser: userMessage,
              })
            : false;
        if (noAnswer) parts.push(t('timeline.noAnswer'));
        if (outcome === 'failed' || outcome === 'timeout') {
          const reason = describeRunErrorText(run.errorCode, run);
          if (reason) parts.push(reason);
        }
        // v6.4 (P0-3): show the attempt count in the turn footer as well.
        if (attempts.length > 1) {
          parts.push(t('timeline.attemptShort', { n: attempts.length }));
        }
        const kind =
          outcome === 'failed' || outcome === 'timeout'
            ? 'failed'
            : outcome === 'cancelled'
              ? 'cancelled'
              : 'done';
        const retryable =
          outcome === 'failed' ||
          outcome === 'timeout' ||
          outcome === 'cancelled' ||
          noAnswer;
        footerItem = makeTurnFooterItem({
          taskId: latestAttempt.taskId,
          kind,
          parts,
          retryable,
          turnKey,
          seq: anchorSeq + 0.01,
          noreply: noAnswer,
        });
      } else if (userMessage && userMessage.pending !== true) {
        // Legacy snapshot (no taskRuns): keep the "process finished without
        // an answer" hint per turn, independent of the global phase.
        const entries = Array.isArray(turn.entries) ? turn.entries : [];
        const hasAnswer = entries.some(
          (entry) =>
            entry &&
            entry.kind === 'message' &&
            entry.payload &&
            entry.payload.role === 'agent' &&
            String(entry.payload.text || '').trim(),
        );
        const hasActivity = entries.some(
          (entry) =>
            entry &&
            (entry.kind === 'step' ||
              entry.kind === 'think' ||
              (entry.kind === 'message' &&
                entry.payload &&
                entry.payload.role === 'agent' &&
                String(entry.payload.text || '').trim())),
        );
        if (hasActivity && !hasAnswer) {
          footerItem = makeTurnFooterItem({
            taskId: '',
            kind: 'noreply',
            parts: [t('timeline.noAnswer')],
            retryable: false,
            turnKey,
            seq: anchorSeq + 0.01,
            noreply: true,
          });
        }
      }
      if (footerItem) {
        insertions.push({ index: info.anchorIndex, item: footerItem, order: insertions.length });
        footerAdded = true;
      }
    }

    // Insert per-turn footers after each turn's last item. Descending index
    // keeps earlier positions stable; equal indices keep turn order.
    insertions.sort((a, b) => b.index - a.index || b.order - a.order);
    for (const insertion of insertions) {
      items.splice(insertion.index + 1, 0, insertion.item);
    }

    // Demoted global "结束": only a quiet conversation-end marker when there
    // is no per-turn footer and the stream does not end on a user message.
    const anyLiveGroup = built.some(
      (item) => item.type === 'run' && item.group && item.group.state === 'running',
    );
    const anyLive = anyLiveTurn || anyLiveGroup;
    const lastMessage = messages[messages.length - 1];
    const lastIsUser = lastMessage && lastMessage.role === 'user';
    const hasAnyAgent = messages.some(
      (message) =>
        message &&
        message.role === 'agent' &&
        !message.pending &&
        String(message.text || '').trim(),
    );
    if (hasAnyAgent && !anyLive && !footerAdded && !lastIsUser) {
      items.push({
        seq: Number.MAX_SAFE_INTEGER,
        create: () =>
          el('div', { class: 'stream-end', attrs: { 'aria-label': t('msg.streamEnd') } },
            el('span', { text: t('msg.streamEnd') })),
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
  function scheduleReceiptRetry(key, taskId, conversationId, card) {
    if (!key || !taskId || !card || receiptRetries.has(key)) return;
    const entry = { attempts: 0, ticks: 0, timer: null };
    receiptRetries.set(key, entry);
    const stop = () => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      if (receiptRetries.get(key) === entry) receiptRetries.delete(key);
    };
    const tick = () => {
      entry.timer = null;
      if (receiptCards.get(key) !== card) { stop(); return; }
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

  function clearReceiptCards() {
    for (const card of receiptCards.values()) {
      if (card && card.el && card.el.parentNode) card.el.remove();
    }
    receiptCards.clear();
    for (const retry of receiptRetries.values()) {
      if (retry && retry.timer) clearTimeout(retry.timer);
    }
    receiptRetries.clear();
  }

  function syncReceiptCards(state) {
    if (!ctxRef) return;
    const slots = Array.from(root.querySelectorAll('.receipt-card-slot'));
    const conversationId = receiptConversationId(state);
    // v77 (P1-2): a conversation switch must never reuse a card (or a retry
    // timer) that was loaded for another conversation.
    if (lastReceiptConversationId !== null && lastReceiptConversationId !== conversationId) {
      clearReceiptCards();
    }
    lastReceiptConversationId = conversationId;
    const keep = new Set();
    for (const slot of slots) {
      const taskId = String(slot.getAttribute('data-task-id') || '');
      if (!taskId) continue;
      const key = cardKeyFor(conversationId, taskId);
      keep.add(key);
      // v70 (P2-3): hide the receipt only while this task's own run is live.
      if (taskRunIsLive(state, taskId)) {
        const busyCard = receiptCards.get(key);
        if (busyCard && busyCard.el.parentNode) busyCard.el.remove();
        continue;
      }
      let card = receiptCards.get(key);
      if (!card) {
        card = createReceiptCard(ctxRef);
        receiptCards.set(key, card);
      }
      card.update({ taskId, conversationId, message: { taskId } });
      if (card.el.parentNode !== slot) slot.append(card.el);
      if (!receiptReady(card)) scheduleReceiptRetry(key, taskId, conversationId, card);
    }
    for (const [key, card] of [...receiptCards.entries()]) {
      if (keep.has(key)) continue;
      if (card.el && card.el.parentNode) card.el.remove();
      receiptCards.delete(key);
      const retry = receiptRetries.get(key);
      if (retry) {
        if (retry.timer) clearTimeout(retry.timer);
        receiptRetries.delete(key);
      }
    }
  }

  function syncGraderCards(state) {
    if (!ctxRef) return;
    const slots = Array.from(root.querySelectorAll('.grader-card-slot'));
    const grades =
      state && state.grades && typeof state.grades === 'object' ? state.grades : {};
    const conversationId = receiptConversationId(state);
    // v77 (P1-2): reset cards/timers when the active conversation changes.
    if (lastGraderConversationId !== null && lastGraderConversationId !== conversationId) {
      for (const card of graderCards.values()) {
        if (card && card.el && card.el.parentNode) card.el.remove();
        if (card && typeof card.destroy === 'function') card.destroy();
      }
      graderCards.clear();
    }
    lastGraderConversationId = conversationId;
    const keep = new Set();
    for (const slot of slots) {
      const taskId = String(slot.getAttribute('data-task-id') || '');
      if (!taskId) continue;
      const key = cardKeyFor(conversationId, taskId);
      keep.add(key);
      // Wait until this task's own run is over; the grader only runs on
      // completed tasks. v70 (P2-3): read taskRuns, not the global phase.
      if (taskRunIsLive(state, taskId)) {
        const busyCard = graderCards.get(key);
        if (busyCard && busyCard.el.parentNode) busyCard.el.remove();
        continue;
      }
      let card = graderCards.get(key);
      if (!card) {
        card = createGraderCard(ctxRef);
        graderCards.set(key, card);
      }
      card.update({ taskId, conversationId, grades });
      if (card.el.parentNode !== slot) slot.append(card.el);
    }
    for (const [key, card] of [...graderCards.entries()]) {
      if (keep.has(key)) continue;
      if (card.el && card.el.parentNode) card.el.remove();
      if (typeof card.destroy === 'function') card.destroy();
      graderCards.delete(key);
    }
  }

  // v73: compare slice references instead of re-serializing them. Every store
  // updater in the app replaces the slices it changes (new array/object
  // reference) and leaves the others untouched, so reference equality is both
  // cheaper and sufficient. The previous implementation ran JSON.stringify on
  // taskRuns/taskTurns/plans/... and built full message/step/thinking strings
  // on EVERY store notification — including activity/health/session updates
  // that cannot change the stream.
  function slicesOf(state) {
    const ui = state.ui || {};
    return [
      state.messages,
      state.tasks,
      state.plans,
      state.steps,
      state.thinking,
      state.taskRuns,
      state.taskTurns,
      state.approvals,
      ui.collapsedTasks,
      ui.expandedThinking,
      ui.collapsedTools,
      ui.expandedRuns,
      state.owner,
      state.questions,
      state.planReviews,
      state.artifacts,
      state.knowledgeApplied,
      state.grades,
      state.agentPhase,
      state.activeTaskId,
    ];
  }

  function slicesUnchanged(slices) {
    if (!lastSlices || slices.length !== lastSlices.length) return false;
    for (let i = 0; i < slices.length; i += 1) {
      if (slices[i] !== lastSlices[i]) return false;
    }
    return true;
  }

  // v73: every agent message / thinking event calls touchRun(), which only
  // bumps taskRuns[taskId].lastEventAt. That field drives the live stall hint
  // (refreshed by the 1s clock tick), not any node built by buildItems(), so
  // a lastEventAt-only change must not rebuild the whole stream. Compare all
  // other fields of the run objects; any real change still forces a rebuild.
  function runRenderSame(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (key === 'lastEventAt') continue;
      if (a[key] !== b[key]) return false;
    }
    return true;
  }

  function taskRunsRenderSame(a, b) {
    if (a === b) return true;
    const prev = a && typeof a === 'object' ? a : {};
    const next = b && typeof b === 'object' ? b : {};
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    if (prevKeys.length !== nextKeys.length) return false;
    for (const key of nextKeys) {
      if (!Object.prototype.hasOwnProperty.call(prev, key)) return false;
      if (!runRenderSame(prev[key], next[key])) return false;
    }
    return true;
  }

  function onlyTaskRunsLivenessChanged(slices) {
    if (!lastSlices || slices.length !== lastSlices.length) return false;
    if (slices[5] === lastSlices[5]) return false;
    for (let i = 0; i < slices.length; i += 1) {
      if (i === 5) continue;
      if (slices[i] !== lastSlices[i]) return false;
    }
    return taskRunsRenderSame(lastSlices[5], slices[5]);
  }

  // v7.4 — an expand/collapse click updates ui.expandedRuns AND the local DOM
  // (so the CSS pill-slide/grid transition can run). Rebuilding the stream for
  // that one slice would destroy the node mid-animation, so treat it like the
  // liveness-only case: remember the new state, keep the DOM. The next real
  // event re-renders from the stored override and keeps the same open state.
  function onlyExpandedRunsChanged(slices) {
    if (!lastSlices || slices.length !== lastSlices.length) return false;
    const index = 11;
    if (slices[index] === lastSlices[index]) return false;
    for (let i = 0; i < slices.length; i += 1) {
      if (i === index) continue;
      if (slices[i] !== lastSlices[i]) return false;
    }
    return true;
  }

  function flushPending() {
    rafId = 0;
    const state = pendingState;
    const force = pendingForce;
    pendingState = null;
    pendingForce = false;
    if (!state) return;
    const slices = slicesOf(state);
    if (!force && slicesUnchanged(slices)) {
      lastState = state;
      return;
    }
    if (!force && onlyExpandedRunsChanged(slices)) {
      lastSlices = slices;
      lastState = state;
      return;
    }
    renderNow(state, slices);
  }

  function renderNow(state, slices) {
    ctxActions = ctx.actions;
    ctxState = state;
    const wasNearBottom = scrollRoot
      ? scrollRoot.scrollHeight - scrollRoot.scrollTop - scrollRoot.clientHeight < 180
      : false;
    const focusKey = captureFocusKey(root);
    clear(root);
    for (const item of buildItems(state)) root.append(item.create());
    // Running bodies follow the newest step inside their own scroll box. v7.4
    // moves the scroll container inside the grid wrapper, so scroll the inner
    // element (and only when the group is actually open).
    for (const body of root.querySelectorAll('.run-group.is-running .run-group__body')) {
      const group = body.closest('.run-group');
      if (group && !group.classList.contains('is-open')) continue;
      const inner = body.querySelector('.run-group__body-inner') || body;
      inner.scrollTop = inner.scrollHeight;
    }
    syncV38Cards(state);
    syncArtifactStrip(state);
    syncReceiptCards(state);
    syncGraderCards(state);
    restoreFocusKey(root, focusKey);
    lastState = state;
    lastSlices = slices;
    refreshClockTargets();
    syncRunClocks();
    if (clockTargets.length) startClock();
    else stopClock();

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
  }

  function update(state, prev, force = false) {
    ctxActions = ctx.actions;
    ctxState = state;
    const slices = slicesOf(state);
    if (!force && slicesUnchanged(slices)) {
      lastState = state;
      // A newer no-op state supersedes any older deferred rebuild.
      pendingState = null;
      pendingForce = false;
      return;
    }
    if (!force && onlyTaskRunsLivenessChanged(slices)) {
      // Liveness-only change: keep the DOM, just let the clock refresh the
      // stall hint/classes from the newer lastEventAt.
      lastSlices = slices;
      lastState = state;
      pendingState = null;
      pendingForce = false;
      syncRunClocks();
      return;
    }
    if (!force && onlyExpandedRunsChanged(slices)) {
      // Expand/collapse is applied locally for the CSS transition; do not
      // rebuild the node the user just clicked.
      lastSlices = slices;
      lastState = state;
      pendingState = null;
      pendingForce = false;
      return;
    }
    if (!force && typeof requestAnimationFrame === 'function') {
      pendingState = state;
      pendingForce = false;
      if (!rafId) rafId = requestAnimationFrame(flushPending);
      return;
    }
    // Forced (click) updates and environments without rAF render now.
    pendingState = null;
    pendingForce = false;
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
    renderNow(state, slices);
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

  // v7.4 — the settings page only calls setTimelineMode(); the stream listens
  // and re-renders itself, so no shell-side stream wiring is needed.
  const unsubscribeTimelineMode = onTimelineModeChange(() => {
    if (lastState) update(lastState, lastState, true);
  });

  function destroy() {
    if (expiryTimer) clearInterval(expiryTimer);
    expiryTimer = null;
    stopClock();
    pendingState = null;
    pendingForce = false;
    if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    rafId = 0;
    clockTargets = [];
    unsubscribeTimelineMode();
    clearReceiptCards();
    lastReceiptConversationId = null;
    for (const card of graderCards.values()) {
      if (card && typeof card.destroy === 'function') card.destroy();
    }
    graderCards.clear();
    lastGraderConversationId = null;
  }

  return { el: root, update, destroy, scrollToLatest };
}
