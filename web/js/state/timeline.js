/* ==========================================================================
   MioAgent — chat/task timeline data layer (pure, DOM-free).
   Single source of truth for per-task attempts (taskRuns) and turn ownership
   (taskTurns). All functions here are pure and safe to run under Node for
   tests; app.js wires them to the store and chat-stream.js reads the results.

   Run shape (state.taskRuns[taskId]):
     {
       taskId: string,
       userMessageId: string,          // turn key (user message id)
       status: 'queued' | 'planning' | 'running' | 'browsing'
             | 'awaiting_approval' | 'cancelling' | 'done' | 'error',
       outcome: null | 'done' | 'failed' | 'cancelled' | 'timeout',
       label: string,                  // current action text (display fallback)
       startedAt: number,              // epoch ms (submission time)
       finishedAt: number | null,
       lastEventAt: number,            // any step/thinking/message/phase event
       terminal: boolean,              // sticky: once true it never flips back
       errorCode: string,
       errorText: string,
       currentStepId: string,          // most recent active step (display only)
     }
   Terminal runs always use status 'done' or 'error'; a cancelled run is
   status 'done' + outcome 'cancelled'. `terminal` + `outcome` are authoritative.

   taskTurns shape: { [taskId]: userMessageId }
   ========================================================================== */

import {
  sanitizeText,
  sanitizeInline,
  sanitizeId,
  normalizeTimestamp,
} from '../utils/sanitize.js';
import { LIMITS } from './limits.js';

// Exported for the pure timeline tests (v60/v63/v70). Production app.js and
// chat-stream.js consume the reducers below; RUN_TERMINAL_STATUSES is also
// used by isTerminalRun, RUN_ACTIVE_STATUSES by applyServerTasks/buildTurns.
export const RUN_TERMINAL_STATUSES = ['done', 'error'];
export const RUN_ACTIVE_STATUSES = [
  'queued', 'planning', 'running', 'browsing', 'awaiting_approval', 'cancelling',
];
/**
 * v63: the single source of truth for "this phase means a task is running"
 * (composer stop button, global phase checks, legacy group fallback). Keep
 * human_control out: the human — not the agent — is driving the browser.
 */
export const AGENT_RUNNING_PHASES = Object.freeze([
  'planning', 'running', 'browsing', 'awaiting_approval', 'cancelling',
]);
export function isAgentRunningPhase(phase) {
  return AGENT_RUNNING_PHASES.includes(phase);
}

/** Synchronous FNV-1a (32-bit) used for message-group ids. */
function fnv1a32(input, seed = 0x811c9dc5) {
  const text = String(input == null ? '' : input);
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * v77 (P1-1): deterministic 20-char message-group id. It is derived only from
 * the immutable task/message identity (never from `text`), so a streamed delta,
 * a repeated snapshot or a reload can never change a reported group id. The
 * same function is used by app.js and chat-stream.js.
 */
export function messageGroupId(message) {
  const taskId = sanitizeId(message && message.taskId) || '';
  const messageId = sanitizeId(message && (message.messageId || message.id)) || '';
  const source = `${taskId}\u0000${messageId}`;
  const first = fnv1a32(source, 0x811c9dc5).toString(16).padStart(8, '0');
  const second = fnv1a32(source, 0x9e3779b9).toString(16).padStart(8, '0');
  const third = fnv1a32(`${source}\u0000${source.length}`, 0x85ebca6b).toString(16).padStart(8, '0');
  return `${first}${second}${third}`.slice(0, 20);
}

/**
 * v63 (P0-1): does an existing message own this agent `messageId`?
 * Matching requires the same taskId whenever both sides carry one, so two
 * auto-mode tasks that both emit `m0` cannot overwrite each other's answer.
 * Legacy messages without a taskId still match by messageId alone.
 */
export function messageMatchesAgentKey(message, messageId, taskId = '') {
  if (!message || typeof message !== 'object') return false;
  if (!messageId || message.messageId !== messageId) return false;
  if (!taskId) return true;
  const haveTask = sanitizeId(message.taskId);
  return !haveTask || haveTask === taskId;
}

const PHASE_LABELS = {
  idle: '就绪',
  planning: '正在回复',
  running: '执行中',
  browsing: '浏览网页中',
  awaiting_approval: '等待你的确认',
  human_control: '你正在接管',
  cancelling: '正在取消',
  done: '已完成',
  error: '发生错误',
};

const PHASE_TO_STATUS = {
  planning: 'planning',
  running: 'running',
  browsing: 'browsing',
  awaiting_approval: 'awaiting_approval',
  cancelling: 'cancelling',
  human_control: 'running',
};

const MAX_RUNS = LIMITS.runs;

/**
 * v73: delegate to the shared timestamp normalizer instead of keeping a
 * second parser. Missing/unknown values stay 0 (never "now"); seconds and ISO
 * strings are accepted like everywhere else in the state layer.
 */
function fixTime(value) {
  return normalizeTimestamp(value, 0);
}

function terminalStatusFor(outcome) {
  return outcome === 'failed' || outcome === 'timeout' ? 'error' : 'done';
}

/**
 * v68 (P2-11): cap runs while NEVER evicting a still-active run for an older
 * terminal one. Active runs sort first; within each group the newest start
 * wins. Only when there are more active runs than MAX_RUNS do the oldest
 * active ones get dropped (a pathological case; normal flow has one).
 */
function capRunsDetailed(runs) {
  const keys = Object.keys(runs);
  if (keys.length <= MAX_RUNS) return { runs, dropped: [] };
  const ordered = keys
    .map((key) => ({
      key,
      startedAt: Number(runs[key] && runs[key].startedAt) || 0,
      terminal: isTerminalRun(runs[key]),
    }))
    .sort((a, b) => {
      if (a.terminal !== b.terminal) return a.terminal ? 1 : -1;
      return b.startedAt - a.startedAt;
    });
  const keep = new Set(ordered.slice(0, MAX_RUNS).map((item) => item.key));
  const next = {};
  const dropped = [];
  for (const key of keys) {
    if (keep.has(key)) next[key] = runs[key];
    else dropped.push(key);
  }
  return { runs: next, dropped };
}

/**
 * Cap runs AND drop the taskTurns entries of the evicted runs, so a turn can
 * never outlive its run (P2-11: taskTurns used to keep orphan keys).
 */
function capTimeline(runs, turns) {
  const capped = capRunsDetailed(runs);
  if (!capped.dropped.length) return { taskRuns: capped.runs, taskTurns: turns, dropped: [] };
  const nextTurns = { ...(turns && typeof turns === 'object' ? turns : {}) };
  for (const id of capped.dropped) delete nextTurns[id];
  return { taskRuns: capped.runs, taskTurns: nextTurns, dropped: capped.dropped };
}

function runsOf(current) {
  if (current && typeof current === 'object' && current.taskRuns && typeof current.taskRuns === 'object') {
    return current.taskRuns;
  }
  return current && typeof current === 'object' ? current : {};
}

function turnsOf(current) {
  if (current && typeof current === 'object' && current.taskTurns && typeof current.taskTurns === 'object') {
    return current.taskTurns;
  }
  return {};
}

/** v67: is this taskRun already in a terminal state? */
function isTerminalRun(run) {
  if (!run || typeof run !== 'object') return false;
  if (run.terminal === true) return true;
  if (RUN_TERMINAL_STATUSES.includes(run.status)) return true;
  return (
    run.outcome === 'done' ||
    run.outcome === 'failed' ||
    run.outcome === 'cancelled' ||
    run.outcome === 'timeout'
  );
}

/**
 * v71: map a run to the activity page's display status. A terminal outcome
 * wins over the raw status so a cancelled task shows "cancelled" rather than
 * "done". Pure; app.js imports this instead of keeping a private copy.
 */
export function displayStatusForRun(run) {
  if (!run || typeof run !== 'object') return '';
  if (run.terminal) {
    if (run.outcome === 'cancelled') return 'cancelled';
    if (run.outcome === 'failed' || run.outcome === 'timeout') return 'error';
    return 'done';
  }
  return run.status || '';
}

/** A fresh queued run (submission time). */
export function createRun(taskId, userMessageId = '', now = Date.now()) {
  const id = String(taskId == null ? '' : taskId);
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return {
    taskId: id,
    userMessageId: sanitizeId(userMessageId, 200) || '',
    status: 'queued',
    outcome: null,
    label: '',
    startedAt: at,
    finishedAt: null,
    lastEventAt: at,
    terminal: false,
    errorCode: '',
    errorText: '',
    currentStepId: '',
  };
}

/**
 * Merge a patch into taskRuns[taskId] and return the new run object.
 * `current` may be the full state (preferred) or a runs map.
 * Terminal runs are sticky: late events never overwrite outcome/status/
 * finishedAt/error and never resurrect a terminal run. `patch.force` bypasses
 * this for explicit resets.
 */
export function patchRun(current, taskId, patch = {}, now = Date.now()) {
  const id = String(taskId == null ? '' : taskId);
  if (!id) return null;
  const runs = runsOf(current);
  const prev = runs[id];
  const base = prev || createRun(id, '', now);
  const clean = {};
  if (patch && typeof patch === 'object') {
    for (const key of Object.keys(patch)) {
      if (patch[key] !== undefined) clean[key] = patch[key];
    }
  }
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (base.terminal && !clean.force) {
    // Sticky terminal: keep the authoritative outcome; only allow the event
    // timestamp to advance (useful to silence stall hints).
    const lateLast = Number(clean.lastEventAt);
    return {
      ...base,
      lastEventAt:
        Number.isFinite(lateLast) && lateLast > (Number(base.lastEventAt) || 0)
          ? lateLast
          : base.lastEventAt,
    };
  }
  const { force, ...rest } = clean;
  void force;
  const next = { ...base, ...rest, taskId: id };
  if (rest.lastEventAt === undefined || rest.lastEventAt === null) next.lastEventAt = at;
  if (next.terminal) {
    if (!next.finishedAt) next.finishedAt = at;
    if (!next.outcome) {
      if (next.status === 'error') next.outcome = 'failed';
      else if (next.status === 'done') next.outcome = 'done';
    }
    next.status = terminalStatusFor(next.outcome);
    next.label = next.label || (next.outcome === 'cancelled' ? '已取消' : next.outcome === 'done' ? '已完成' : '发生错误');
  } else {
    // A non-terminal run may never claim a terminal status or outcome.
    if (next.status === 'done' || next.status === 'error') next.status = 'running';
    next.outcome = null;
    next.finishedAt = null;
    next.terminal = false;
  }
  return next;
}

/**
 * Register a newly submitted task attempt. Returns a state patch with both
 * taskRuns and taskTurns.
 *
 * v70 (P2-6): registration NEVER cancels other runs. The gateway allows more
 * than one active task per conversation (another tab, or a server-side race),
 * and a local submit is not an explicit cancel for them. Each active task keeps
 * its own non-terminal run and its own turn ownership. Only cancelTask /
 * interjectPrompt may write a terminal cancelled run (and only after the
 * gateway accepted the cancel, see beginCancel/cancelRun).
 */
export function registerRun(current, taskId, userMessageId = '', now = Date.now(), extra = {}) {
  const id = sanitizeId(taskId, 200) || '';
  if (!id) return {};
  const state = current || {};
  const runs = { ...runsOf(state) };
  const turns = { ...turnsOf(state) };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const options = extra && typeof extra === 'object' ? extra : {};
  const force = options.force === true;
  const userKey = sanitizeId(userMessageId, 200) || '';
  const prev = runs[id];

  // v63 (P1-1): registration happens AFTER the POST resolves, so a fast task
  // may already have emitted its terminal event (WS beat the HTTP response).
  // A terminal run is sticky: never downgrade it back to queued. Only fill
  // identity fields that are still missing. Re-submitting the same taskId is
  // an explicit opt-in via { force: true }.
  if (prev && prev.terminal && !force) {
    const patch = {};
    const turnKey = prev.userMessageId || userKey;
    let nextRun = prev;
    if (!prev.userMessageId && userKey) {
      nextRun = { ...prev, userMessageId: userKey };
      runs[id] = nextRun;
      patch.taskRuns = { ...runs };
    }
    if (!(Number(prev.startedAt) > 0) && Number.isFinite(Number(now))) {
      nextRun = { ...nextRun, startedAt: at };
      runs[id] = nextRun;
      patch.taskRuns = { ...runs };
    }
    if (turnKey && turns[id] !== turnKey) {
      turns[id] = turnKey;
      patch.taskTurns = turns;
    }
    return patch;
  }

  const base = prev ? prev : createRun(id, userKey, at);
  const { force: _force, ...extraRest } = options;
  const merged = {
    ...base,
    taskId: id,
    userMessageId: userKey || base.userMessageId || '',
    status: 'queued',
    outcome: null,
    terminal: false,
    finishedAt: null,
    startedAt: base.startedAt || at,
    lastEventAt: at,
    ...extraRest,
  };
  runs[id] = merged;
  if (merged.userMessageId) turns[id] = merged.userMessageId;
  const capped = capTimeline(runs, turns);
  return { taskRuns: capped.taskRuns, taskTurns: capped.taskTurns };
}

/** Whether a message's phase update may drive the global agentPhase. */
export function phaseTargetsActive(current, message) {
  const rawTaskId = sanitizeId(message && message.taskId, 200);
  if (!rawTaskId) return true; // legacy events without taskId
  const activeTaskId = sanitizeId(current && current.activeTaskId, 200);
  return Boolean(activeTaskId && rawTaskId === activeTaskId);
}

/**
 * Normalize a raw thinking/reasoning event. Keeps taskId (raw.taskId only;
 * the active-task fallback happens in applyThinkingItem), drops empty or
 * whitespace-only snapshots/deltas, and keeps the snapshot/delta merge shape.
 * Returns null when the event carries no text. thoughtId may be '' when raw
 * had no id — callers generate one (app.js uses uid('think')).
 */
export function normalizeThinkingItem(raw, { activeTaskId = '', now = Date.now(), seq = 0 } = {}) {
  void activeTaskId;
  if (!raw || typeof raw !== 'object') return null;
  const stream = raw.stream === 'delta' || raw.delta !== undefined ? 'delta' : 'snapshot';
  const snapshot = sanitizeText(raw.text ?? raw.reasoning ?? raw.thinking ?? raw.content, 12000);
  const delta = sanitizeText(raw.delta, 12000);
  const text = stream === 'delta' ? delta : (snapshot || delta);
  if (!String(text || '').trim()) return null;
  const thoughtId = sanitizeId(raw.thoughtId || raw.id || raw.stepId || raw.messageId, 180) || '';
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return {
    thoughtId,
    kind: sanitizeInline(raw.kind || raw.type || 'thinking', 40) || 'thinking',
    text,
    stream,
    taskId: sanitizeId(raw.taskId, 200) || '',
    ts: normalizeTimestamp(raw.ts, at),
    seq: Number(raw.seq) || (Number.isFinite(Number(seq)) && Number(seq) > 0 ? Number(seq) : 0),
  };
}

/**
 * Merge a normalized thinking item into state.thinking (by thoughtId),
 * attributing it to item.taskId || current.activeTaskId for new entries, and
 * touch the owning run's lastEventAt (sticky terminal runs are not revived).
 * Returns a state patch ({ thinking, taskRuns? }) or {} for empty text.
 */
export function applyThinkingItem(current, item, now = Date.now()) {
  if (!item || typeof item !== 'object') return {};
  const text = sanitizeText(item.text, 12000);
  if (!String(text || '').trim()) return {};
  const state = current || {};
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const thinking = Array.isArray(state.thinking) ? state.thinking : [];
  const taskId = sanitizeId(item.taskId, 200) || sanitizeId(state.activeTaskId, 200) || '';
  const thoughtId = item.thoughtId;
  if (!thoughtId) return {};
  const index = thinking.findIndex((entry) => entry && entry.thoughtId === thoughtId);
  let next;
  if (index === -1) {
    next = [...thinking, { ...item, text, taskId }];
  } else if (item.stream === 'delta') {
    next = thinking.map((entry, i) => (i === index
      ? {
          ...entry,
          text: sanitizeText(`${entry.text || ''}${text}`, 12000),
          taskId: entry.taskId || item.taskId || taskId,
        }
      : entry));
  } else {
    next = thinking.map((entry, i) => (i === index
      ? { ...entry, ...item, text, taskId: item.taskId || entry.taskId || taskId }
      : entry));
  }
  const result = { thinking: next.slice(-LIMITS.thinking) };
  if (taskId) Object.assign(result, touchRun(state, taskId, {}, at));
  return result;
}

function interruptStepsFor(steps, taskId, now) {
  if (!Array.isArray(steps)) return { steps, changed: false };
  const next = interruptActiveSteps(steps, taskId, now);
  return { steps: next, changed: next !== steps };
}

/**
 * agent.phase reducer. Returns { taskRuns } (+ steps when a terminal phase
 * interrupts active steps). Legacy fallback: when message.taskId is missing,
 * the current activeTaskId is used. "idle" never touches a run.
 */
export function applyPhaseEvent(current, message, now = Date.now()) {
  const msg = message && typeof message === 'object' ? message : {};
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const allowed = [
    'idle', 'planning', 'running', 'browsing', 'awaiting_approval',
    'human_control', 'cancelling', 'done', 'error',
  ];
  const phase = allowed.includes(msg.phase) ? msg.phase : 'idle';
  const rawTaskId = sanitizeId(msg.taskId, 200);
  const taskId = rawTaskId || sanitizeId(current && current.activeTaskId, 200);
  if (!taskId) return {};
  if (phase === 'idle' && !rawTaskId) return {};
  const runs = runsOf(current);
  const prev = runs[taskId];
  const label = sanitizeInline(msg.label, 120) || PHASE_LABELS[phase] || '';
  const isFinal = msg.final === true;
  // v77 (P1-1): DSH reports token usage on status events (meta.usage); keep
  // it on the run so the message action row can display real usage and it
  // survives a reload. Later phase events carry the latest value.
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : null;
  const usageFields = {};
  if (msg.tokens !== undefined) usageFields.tokens = msg.tokens;
  else if (meta && meta.tokens !== undefined) usageFields.tokens = meta.tokens;
  if (msg.usage !== undefined) usageFields.usage = msg.usage;
  else if (meta && meta.usage !== undefined) usageFields.usage = meta.usage;
  // v67: CORE maps DSH's per-turn `status.turn_end` to agent.phase done
  // WITHOUT final:true. That ends one turn, not the task attempt. Terminalizing
  // here made a later DSH process failure (DSH_EXIT_1) stick as 「已完成」.
  // Only an explicit final done (or a real error phase) ends the run.
  if (phase === 'done' && !isFinal) {
    if (!prev || isTerminalRun(prev)) return {};
    const merged = patchRun(
      { taskRuns: { ...runs, [taskId]: prev } },
      taskId,
      { lastEventAt: at, ...usageFields },
      at,
    );
    const capped = capTimeline({ ...runs, [taskId]: merged }, turnsOf(current));
    return capped.dropped.length
      ? { taskRuns: capped.taskRuns, taskTurns: capped.taskTurns }
      : { taskRuns: capped.taskRuns };
  }
  let patch = null;
  if ((phase === 'done' && isFinal) || (isFinal && phase !== 'error' && !PHASE_TO_STATUS[phase])) {
    patch = {
      terminal: true,
      outcome: 'done',
      status: 'done',
      label: label || '已完成',
      finishedAt: at,
      lastEventAt: at,
      ...usageFields,
    };
  } else if (phase === 'error') {
    patch = {
      terminal: true,
      outcome: 'failed',
      status: 'error',
      label: label || '发生错误',
      finishedAt: at,
      lastEventAt: at,
      errorCode: sanitizeInline(msg.errorCode || msg.code, 80) || '',
      errorText: sanitizeText(msg.error || msg.message || msg.errorText, 800) || '',
      ...usageFields,
    };
  } else if (PHASE_TO_STATUS[phase]) {
    patch = {
      status: PHASE_TO_STATUS[phase],
      label,
      lastEventAt: at,
      ...usageFields,
    };
  } else if (phase === 'idle') {
    return {};
  }
  if (!patch) return {};
  let baseRun = prev;
  if (!baseRun) {
    baseRun = {
      ...createRun(taskId, sanitizeId(turnsOf(current)[taskId], 200) || '', at),
      outcome: null,
      terminal: false,
      finishedAt: null,
    };
  }
  const merged = patchRun({ taskRuns: { ...runs, [taskId]: baseRun } }, taskId, patch, at);
  const capped = capTimeline({ ...runs, [taskId]: merged }, turnsOf(current));
  const result = { taskRuns: capped.taskRuns };
  if (capped.dropped.length) result.taskTurns = capped.taskTurns;
  if (merged && merged.terminal && !(prev && prev.terminal)) {
    const interrupted = interruptStepsFor(current && current.steps, taskId, at);
    if (interrupted.changed) result.steps = interrupted.steps;
  }
  return result;
}

/**
 * v67: does an `error` WS event belong to a task whose run is already terminal?
 * app.js uses this to drop late teardown errors (e.g. DSH's "flush on a closed
 * handle" after a cancel) instead of showing a red system message + toast.
 */
export function errorTargetsTerminalTask(current, message) {
  const msg = message && typeof message === 'object' ? message : {};
  const taskId =
    sanitizeId(msg.taskId, 200) ||
    sanitizeId(current && current.activeTaskId, 200);
  if (!taskId) return false;
  const runs =
    current && typeof current === 'object' && current.taskRuns && typeof current.taskRuns === 'object'
      ? current.taskRuns
      : {};
  const run = runs[taskId];
  return isTerminalRun(run);
}

/** error WS branch reducer: per-task terminal failed run. */
export function applyErrorEvent(current, message, now = Date.now()) {
  const msg = message && typeof message === 'object' ? message : {};
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const taskId = sanitizeId(msg.taskId, 200) || sanitizeId(current && current.activeTaskId, 200);
  if (!taskId) return {};
  const runs = runsOf(current);
  const prev = runs[taskId];
  // v67: a terminal run (cancelled/done/failed) must not be rewritten by a
  // late error event; the caller drops it as a debug-only note.
  if (isTerminalRun(prev)) return {};
  const base = prev || {
    ...createRun(taskId, sanitizeId(turnsOf(current)[taskId], 200) || '', at),
    outcome: null,
    terminal: false,
    finishedAt: null,
  };
  const code = sanitizeInline(msg.code || msg.errorCode, 80) || '';
  const text = sanitizeText(msg.message || msg.error || msg.errorText, 800) || '';
  const merged = patchRun(
    { taskRuns: { ...runs, [taskId]: base } },
    taskId,
    {
      terminal: true,
      outcome: 'failed',
      status: 'error',
      label: '发生错误',
      finishedAt: at,
      lastEventAt: at,
      errorCode: code,
      errorText: text,
    },
    at,
  );
  const capped = capTimeline({ ...runs, [taskId]: merged }, turnsOf(current));
  const result = { taskRuns: capped.taskRuns };
  if (capped.dropped.length) result.taskTurns = capped.taskTurns;
  if (!(prev && prev.terminal)) {
    const interrupted = interruptStepsFor(current && current.steps, taskId, at);
    if (interrupted.changed) result.steps = interrupted.steps;
  }
  return result;
}

/**
 * task.step reducer: update an existing run's liveness / currentStepId.
 * Never creates a run (steps alone must not produce a "running" task) and
 * never resurrects a terminal one.
 */
export function applyStepEvent(current, message, now = Date.now()) {
  const msg = message && typeof message === 'object' ? message : {};
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const taskId = sanitizeId(msg.taskId, 200);
  if (!taskId) return {};
  const runs = runsOf(current);
  const prev = runs[taskId];
  if (!prev) return {};
  if (prev.terminal) {
    // Late step/result: content handled by upsertStep; run stays terminal.
    return {};
  }
  const status = sanitizeInline(msg.status, 20) || 'active';
  const patch = { lastEventAt: at };
  const stepId = sanitizeId(msg.stepId, 200);
  if (status === 'active' && stepId) patch.currentStepId = stepId;
  else if (stepId && prev.currentStepId === stepId) patch.currentStepId = '';
  const merged = patchRun({ taskRuns: runs }, taskId, patch, at);
  const capped = capTimeline({ ...runs, [taskId]: merged }, turnsOf(current));
  return capped.dropped.length
    ? { taskRuns: capped.taskRuns, taskTurns: capped.taskTurns }
    : { taskRuns: capped.taskRuns };
}

/** Touch a known run (thinking/message liveness). Never creates a run. */
export function touchRun(current, taskId, patch = {}, now = Date.now()) {
  const id = sanitizeId(taskId, 200);
  if (!id) return {};
  const runs = runsOf(current);
  if (!runs[id]) return {};
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const merged = patchRun({ taskRuns: runs }, id, { ...(patch || {}), lastEventAt: at }, at);
  const capped = capTimeline({ ...runs, [id]: merged }, turnsOf(current));
  return capped.dropped.length
    ? { taskRuns: capped.taskRuns, taskTurns: capped.taskTurns }
    : { taskRuns: capped.taskRuns };
}

/**
 * Mark the active steps of a task as interrupted (user cancel / failure /
 * timeout / server terminal seeding). Idempotent; returns the same array ref
 * when nothing changed. Keeps `status` so renderers can decide how to display
 * it, but adds interrupted/finished/finishedAt.
 */
export function interruptActiveSteps(steps, taskId, now = Date.now()) {
  if (!Array.isArray(steps)) return steps;
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  let changed = false;
  const next = steps.map((step) => {
    if (!step || typeof step !== 'object') return step;
    if (step.taskId !== taskId) return step;
    if (step.status !== 'active' || step.interrupted === true) return step;
    changed = true;
    return {
      ...step,
      interrupted: true,
      finished: true,
      finishedAt: step.finishedAt || at,
    };
  });
  return changed ? next : steps;
}

/**
 * v70 (P2-1): a cancel request is not a terminal state yet. While the
 * gateway is handling it the run stays non-terminal in `cancelling`, so a
 * failed cancel can roll back instead of lying that the task stopped.
 * Never touches an already-terminal run.
 */
export function beginCancel(current, taskId, now = Date.now()) {
  const id = sanitizeId(taskId, 200);
  if (!id) return {};
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const runs = runsOf(current);
  const prev = runs[id];
  if (!prev || isTerminalRun(prev)) return {};
  const merged = patchRun(
    { taskRuns: { ...runs, [id]: prev } },
    id,
    {
      status: 'cancelling',
      label: '正在取消',
      terminal: false,
      outcome: null,
      finishedAt: null,
      cancelConfirmed: false,
      lastEventAt: at,
    },
    at,
  );
  const capped = capTimeline({ ...runs, [id]: merged }, turnsOf(current));
  const result = { taskRuns: capped.taskRuns };
  if (capped.dropped.length) result.taskTurns = capped.taskTurns;
  return result;
}

/**
 * v70 (P2-1): roll a still-cancelling run back to a live state after the
 * gateway rejected the cancel (or the server still reports it active). A
 * terminal run is never resurrected; a server-confirmed cancel stays put.
 */
export function rollbackCancel(current, taskId, status = 'running', now = Date.now()) {
  const id = sanitizeId(taskId, 200);
  if (!id) return {};
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const runs = runsOf(current);
  const prev = runs[id];
  if (!prev) return {};
  if (prev.terminal) return {};
  if (prev.status !== 'cancelling' && prev.cancelRequested !== true) return {};
  const nextStatus = RUN_ACTIVE_STATUSES.includes(status) && status !== 'cancelling'
    ? status
    : 'running';
  const merged = patchRun(
    { taskRuns: { ...runs, [id]: prev } },
    id,
    {
      status: nextStatus,
      label: '',
      terminal: false,
      outcome: null,
      finishedAt: null,
      cancelConfirmed: false,
      lastEventAt: at,
    },
    at,
  );
  const capped = capTimeline({ ...runs, [id]: merged }, turnsOf(current));
  const result = { taskRuns: capped.taskRuns };
  if (capped.dropped.length) result.taskTurns = capped.taskTurns;
  return result;
}

/**
 * Cancel the current task locally: terminal + outcome 'cancelled' + interrupt
 * in-flight steps. Sticky: an already-terminal run keeps its outcome.
 *
 * v70 (P2-1): callers should only write this AFTER `cancelAgent` resolved (or
 * the gateway reported the task terminal). Pass `{ confirmed: true }` so a
 * later task-list sync keeps the terminal cancelled state while the gateway
 * reports `cancelling`; an unconfirmed local cancel is rolled back if the
 * server still reports the task running.
 * Returns a state patch ({ taskRuns, taskTurns?, steps? }).
 */
export function cancelRun(current, taskId, now = Date.now(), options = {}) {
  const id = sanitizeId(taskId, 200);
  if (!id) return {};
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const runs = runsOf(current);
  const prev = runs[id];
  const base = prev || createRun(id, sanitizeId(turnsOf(current)[id], 200) || '', at);
  const confirmed = Boolean(options && options.confirmed === true);
  const merged = patchRun(
    { taskRuns: { ...runs, [id]: base } },
    id,
    {
      terminal: true,
      outcome: 'cancelled',
      status: 'done',
      label: '已取消',
      finishedAt: at,
      lastEventAt: at,
      ...(confirmed ? { cancelConfirmed: true } : {}),
    },
    at,
  );
  const capped = capTimeline({ ...runs, [id]: merged }, turnsOf(current));
  const result = { taskRuns: capped.taskRuns };
  if (capped.dropped.length) result.taskTurns = capped.taskTurns;
  const interrupted = interruptStepsFor(current && current.steps, id, at);
  if (interrupted.changed) result.steps = interrupted.steps;
  return result;
}

function pickUserMessageId(messages, task, startedAt) {
  // v70 (P2-6): prefer an explicit server-provided owner, then use the most
  // recent user message that is STRICTLY older than the task's creation time.
  // No ±1s window and no "last user message" fallback: guessing would attach
  // a task from another tab to an unrelated old turn. When the task carries a
  // prompt, the local user message must match it (a pending local message is
  // the only safe fallback if the text was sanitized/truncated). No owner -> ''.
  const explicit = sanitizeId(
    task && (task.userMessageId || task.userMsgId || task.turnUserMessageId),
    200,
  );
  if (explicit) return explicit;
  const all = (Array.isArray(messages) ? messages : []).filter(
    (m) => m && m.role === 'user' && typeof m.id === 'string' && m.id,
  );
  if (!all.length) return '';
  const prompt = typeof (task && task.prompt) === 'string' ? task.prompt.trim() : '';
  const matchesPrompt = (m) => !prompt || String(m.text || '').trim() === prompt;
  let list = all.filter(matchesPrompt);
  if (prompt && !list.length) {
    // A local just-sent message may have been sanitized/truncated; only an
    // explicitly pending local message is safe to adopt. Old finished user
    // messages from another tab must never be adopted.
    list = all.filter((m) => m.pending === true);
  }
  if (!list.length) return '';
  const createdMs = fixTime(task && task.createdAt) || fixTime(task && task.startedAt) || startedAt;
  if (createdMs) {
    let best = '';
    let bestTs = -Infinity;
    for (const m of list) {
      const ts = fixTime(m.ts);
      if (!ts || ts >= createdMs) continue;
      if (ts > bestTs) { bestTs = ts; best = m.id; }
    }
    if (best) return best;
  }
  // Fallback: last user message before the task's first related event (legacy
  // snapshots that carry no timestamps). Still never guesses a LATER turn.
  const taskId = sanitizeId(task && task.taskId, 200);
  let firstSeq = Infinity;
  if (taskId) {
    for (const m of Array.isArray(messages) ? messages : []) {
      if (!m || m.taskId !== taskId) continue;
      const seq = Number(m.seq);
      if (Number.isFinite(seq) && seq < firstSeq) firstSeq = seq;
    }
  }
  if (Number.isFinite(firstSeq)) {
    let best = '';
    let bestSeq = -Infinity;
    for (const m of list) {
      const seq = Number(m.seq);
      if (!Number.isFinite(seq) || seq >= firstSeq) continue;
      if (seq > bestSeq) { bestSeq = seq; best = m.id; }
    }
    if (best) return best;
  }
  return '';
}

/**
 * v70 (P2-7): an event that arrives after its task's turn has moved on must
 * sort INSIDE that task's existing turn, not at the end of the transcript.
 * Returns a seq between the owning user message and the next user message
 * (fractional, after the turn's latest entry), or null when the task has no
 * explicit turn ownership — callers must then append normally instead of
 * guessing an old turn.
 */
export function seqForTaskTurn(current, taskId) {
  const id = sanitizeId(taskId, 200);
  if (!id) return null;
  const state = current && typeof current === 'object' ? current : {};
  const uid =
    sanitizeId(turnsOf(state)[id], 200) ||
    sanitizeId((runsOf(state)[id] && runsOf(state)[id].userMessageId) || '', 200);
  if (!uid) return null;
  const messages = Array.isArray(state.messages) ? state.messages : [];
  const owner = messages.find((m) => m && m.role === 'user' && m.id === uid);
  if (!owner) return null;
  const ownerSeq = Number(owner.seq);
  if (!Number.isFinite(ownerSeq)) return null;
  let nextUserSeq = Infinity;
  for (const m of messages) {
    if (!m || m.role !== 'user' || m.id === uid) continue;
    const seq = Number(m.seq);
    if (Number.isFinite(seq) && seq > ownerSeq && seq < nextUserSeq) nextUserSeq = seq;
  }
  let maxSeq = ownerSeq;
  const consider = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item !== 'object') continue;
      const seq = Number(item.seq);
      if (!Number.isFinite(seq) || seq <= ownerSeq || seq >= nextUserSeq) continue;
      if (seq > maxSeq) maxSeq = seq;
    }
  };
  consider(messages);
  consider(state.thinking);
  consider(state.steps);
  consider(state.approvals);
  let candidate = maxSeq + 0.001;
  if (Number.isFinite(nextUserSeq) && candidate >= nextUserSeq) {
    candidate = maxSeq < nextUserSeq ? (maxSeq + nextUserSeq) / 2 : ownerSeq + 0.0005;
  }
  return candidate;
}

function mapServerTaskStatus(status) {
  switch (status) {
    case 'queued': return 'queued';
    case 'planning': return 'planning';
    case 'running': return 'running';
    case 'browsing': return 'browsing';
    case 'awaiting_approval': return 'awaiting_approval';
    case 'cancelling': return 'cancelling';
    default: return 'running';
  }
}

function serverOutcome(status, task) {
  if (status === 'done') return 'done';
  if (status === 'error' || status === 'failed') return 'failed';
  if (status === 'cancelled' || status === 'canceled') return 'cancelled';
  if (status === 'timeout' || status === 'timedout' || status === 'timed_out') return 'timeout';
  if (task && (task.timedOut === true || task.budgetHit === 'time')) return 'timeout';
  return null;
}

/**
 * Seed taskRuns/taskTurns from GET /api/mirror/tasks so a refresh never shows
 * a finished task as running. Terminal server tasks become terminal runs;
 * already-terminal local runs keep their outcome (sticky). Active server tasks
 * update a non-terminal run's status. Also interrupts active steps of terminal
 * tasks. Returns { taskRuns?, taskTurns?, steps? } or {} when nothing applies.
 *
 * v70 (P2-1/P2-6):
 *  - ALL active server tasks are processed; each keeps its own non-terminal
 *    run (the caller must not collapse them to one `runningTask`).
 *  - A locally cancelled run is NOT permanently sticky against the gateway:
 *    when the server still reports the task active, the run is reconciled to
 *    the server state (running/queued/...), or to a non-terminal `cancelling`
 *    while the server is cancelling. Only a cancel the gateway confirmed
 *    (`cancelConfirmed`) stays terminal while the server reports cancelling.
 *  - Turn ownership is never guessed from a nearby user message; see
 *    pickUserMessageId. Missing ownership stays '' (orphan turn).
 */
export function applyServerTasks(current, tasks, now = Date.now()) {
  const state = current || {};
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const runs = { ...runsOf(state) };
  const turns = { ...turnsOf(state) };
  const messages = Array.isArray(state.messages) ? state.messages : [];
  let runsChanged = false;
  let turnsChanged = false;
  const terminalTaskIds = [];
  const list = Array.isArray(tasks) ? tasks : [];
  for (const task of list) {
    if (!task || typeof task !== 'object') continue;
    const taskId = sanitizeId(task.taskId, 200) || sanitizeId(task.id, 200);
    if (!taskId) continue;
    const status = sanitizeInline(task.status, 40) || '';
    const active = RUN_ACTIVE_STATUSES.includes(status);
    const outcome = serverOutcome(status, task);
    const terminal = Boolean(outcome);
    if (!active && !terminal) continue;
    const prev = runs[taskId];
    const startedAt = fixTime(task.startedAt) || fixTime(task.createdAt) || (prev && prev.startedAt) || at;
    const updatedAt = fixTime(task.updatedAt);
    const finishedAt = terminal
      ? fixTime(task.finishedAt) || updatedAt || (prev && prev.finishedAt) || at
      : null;
    let userMessageId =
      sanitizeId(task.userMessageId, 200) ||
      sanitizeId(turns[taskId], 200) ||
      (prev && prev.userMessageId) ||
      '';
    if (!userMessageId) userMessageId = pickUserMessageId(messages, task, startedAt);
    if (userMessageId && turns[taskId] !== userMessageId) {
      turns[taskId] = userMessageId;
      turnsChanged = true;
    }
    if (terminal) terminalTaskIds.push(taskId);
    const errorCode = sanitizeInline(
      task.errorCode || (task.error && typeof task.error === 'object' ? task.error.code : ''),
      80,
    ) || '';
    const errorText = sanitizeText(
      (task.error && typeof task.error === 'object' ? (task.error.message || task.error.error) : task.error)
        || task.errorText || task.message || '',
      800,
    ) || '';
    if (!prev) {
      const run = {
        ...createRun(taskId, userMessageId, startedAt),
        status: terminal ? terminalStatusFor(outcome) : mapServerTaskStatus(status),
        outcome,
        startedAt,
        finishedAt,
        lastEventAt: updatedAt || finishedAt || at,
        terminal,
        errorCode,
        errorText,
      };
      runs[taskId] = run;
      runsChanged = true;
    } else if (prev.terminal) {
      const localCancel = prev.outcome === 'cancelled';
      if (active && localCancel) {
        // P2-1: reconcile a local cancel against the gateway's real state.
        if (status === 'cancelling' && prev.cancelConfirmed === true) {
          // The gateway accepted the cancel and is still winding down.
          if (!prev.userMessageId && userMessageId) {
            runs[taskId] = { ...prev, userMessageId };
            runsChanged = true;
          }
        } else {
          const nextStatus = status === 'cancelling' ? 'cancelling' : mapServerTaskStatus(status);
          runs[taskId] = {
            ...prev,
            status: nextStatus,
            outcome: null,
            terminal: false,
            finishedAt: null,
            label: nextStatus === 'cancelling' ? '正在取消' : '',
            errorCode: '',
            errorText: '',
            cancelConfirmed: false,
            lastEventAt: updatedAt || at,
            ...(userMessageId ? { userMessageId } : {}),
          };
          runsChanged = true;
        }
      } else if (!prev.userMessageId && userMessageId) {
        // Local terminal wins (sticky); only backfill missing turn ownership.
        runs[taskId] = { ...prev, userMessageId };
        runsChanged = true;
      }
    } else if (terminal) {
      runs[taskId] = patchRun(
        { taskRuns: runs },
        taskId,
        {
          terminal: true,
          outcome,
          status: terminalStatusFor(outcome),
          finishedAt,
          lastEventAt: updatedAt || finishedAt || at,
          ...(errorCode ? { errorCode } : {}),
          ...(errorText ? { errorText } : {}),
        },
        at,
      );
      runsChanged = true;
    } else {
      const nextStatus = mapServerTaskStatus(status);
      const nextLast = Math.max(Number(prev.lastEventAt) || 0, updatedAt || 0) || prev.lastEventAt;
      if (
        prev.status !== nextStatus
        || prev.lastEventAt !== nextLast
        || (userMessageId && prev.userMessageId !== userMessageId)
      ) {
        runs[taskId] = {
          ...prev,
          status: nextStatus,
          userMessageId,
          lastEventAt: nextLast,
          terminal: false,
          outcome: null,
        };
        runsChanged = true;
      }
    }
  }
  let stepsOut;
  // v63 (P1-8): the list is authoritative when it was fetched successfully.
  // A local non-terminal run absent from the server's task list can never
  // receive another event (gateway restart, registry prune, lost WS), so it
  // would stay "running" forever. Converge it to an honest terminal state.
  const serverTaskIds = new Set();
  for (const task of list) {
    if (!task || typeof task !== 'object') continue;
    const taskId = sanitizeId(task.taskId, 200) || sanitizeId(task.id, 200);
    if (taskId) serverTaskIds.add(taskId);
  }
  for (const [taskId, run] of Object.entries(runs)) {
    if (!run || run.terminal) continue;
    if (serverTaskIds.has(taskId)) continue;
    runs[taskId] = patchRun(
      { taskRuns: runs },
      taskId,
      {
        terminal: true,
        outcome: 'failed',
        status: 'error',
        label: '任务状态不可用',
        finishedAt: at,
        lastEventAt: at,
        errorCode: 'TASK_STATE_UNAVAILABLE',
        errorText: '任务状态不可用：服务端已不再跟踪该任务。',
      },
      at,
    );
    terminalTaskIds.push(taskId);
    runsChanged = true;
  }
  for (const taskId of terminalTaskIds) {
    const interrupted = interruptStepsFor(stepsOut || (state.steps), taskId, at);
    if (interrupted.changed) stepsOut = interrupted.steps;
  }
  const patch = {};
  if (runsChanged) {
    const capped = capTimeline(runs, turns);
    patch.taskRuns = capped.taskRuns;
    if (capped.dropped.length) patch.taskTurns = capped.taskTurns;
    else if (turnsChanged) patch.taskTurns = turns;
  } else if (turnsChanged) {
    patch.taskTurns = turns;
  }
  if (stepsOut) patch.steps = stepsOut;
  return patch;
}

/**
 * Insert/update one task step. Pure; returns { steps, step, created }.
 * New steps get startedAt; results set finishedAt; active steps of a terminal
 * run are flagged interrupted. Late results after a terminal still merge their
 * content (the caller keeps the run untouched via applyStepEvent/touchRun).
 *
 * input: { taskId, stepId, status, title, isToolResult, detail, seq, terminal }
 */
export function upsertStep(steps, input, now = Date.now()) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const src = input && typeof input === 'object' ? input : {};
  const taskId = sanitizeId(src.taskId, 200) || 'agent-task';
  const stepId = src.stepId;
  const stepStatus = sanitizeInline(src.status, 20) || 'active';
  const isToolResult = Boolean(src.isToolResult);
  const detail = sanitizeText(src.detail, 4000);
  const stepTitle = sanitizeText(src.title, 300) || '步骤';
  const list = Array.isArray(steps) ? steps : [];
  const index = list.findIndex((item) => item && item.taskId === taskId && item.stepId === stepId);
  if (index === -1) {
    const terminal = src.terminal === true;
    const interrupted = terminal && stepStatus === 'active';
    const step = {
      taskId,
      stepId,
      title: isToolResult ? '工具结果' : stepTitle,
      tool: stepTitle,
      status: stepStatus,
      inputDetail: isToolResult ? '' : detail,
      resultDetail: isToolResult ? detail : '',
      detail,
      ts: at,
      startedAt: at,
      finishedAt: stepStatus === 'active' && !interrupted ? null : at,
      interrupted,
      finished: stepStatus !== 'active' || interrupted,
      seq: Number.isFinite(Number(src.seq)) && Number(src.seq) > 0 ? Number(src.seq) : 0,
    };
    return { steps: [...list, step], step, created: true };
  }
  let updated = null;
  const next = list.map((item, i) => {
    if (i !== index) return item;
    const terminal = src.terminal === true;
    const finishedNow = isToolResult || stepStatus !== 'active';
    const interrupted = terminal && stepStatus === 'active' && !finishedNow;
    updated = {
      ...item,
      title: isToolResult
        ? (stepStatus === 'failed' ? '工具失败' : '工具结果')
        : (item.title === '工具结果' || item.title === '工具失败' ? stepTitle : item.title),
      tool: isToolResult ? item.tool : stepTitle,
      status: stepStatus,
      inputDetail: isToolResult ? item.inputDetail : detail,
      resultDetail: isToolResult ? detail : item.resultDetail,
      detail: isToolResult
        ? (item.inputDetail ? `${item.inputDetail}\n结果：${detail}` : detail)
        : detail,
      startedAt: item.startedAt || item.ts || at,
      finished: isToolResult ? true : item.finished,
      finishedAt: finishedNow ? (item.finishedAt || at) : item.finishedAt,
      // A late result proves the tool actually finished: clear the stale
      // interruption flag so the trace row shows 完成/失败 instead of 已中断.
      interrupted: finishedNow ? false : interrupted || item.interrupted === true,
      seq: item.seq || (Number.isFinite(Number(src.seq)) && Number(src.seq) > 0 ? Number(src.seq) : 0),
    };
    return updated;
  });
  return { steps: next, step: updated, created: false };
}

/* --------------------------------------------------------------------------
   Timeline state derivation (for chat-stream and tests)
   -------------------------------------------------------------------------- */

/**
 * Derive one group's state from its task run (single source of truth).
 * group: { closed, isTrailingOfTask, containsActiveStep }
 */
export function groupState(group, taskRun) {
  const g = group && typeof group === 'object' ? group : {};
  const trailing = Boolean(
    Object.prototype.hasOwnProperty.call(g, 'isTrailingOfTask') ? g.isTrailingOfTask : g.trailing,
  );
  const closed = Boolean(g.closed);
  if (!taskRun || typeof taskRun !== 'object') return 'done';
  if (!taskRun.terminal && trailing && !closed) return 'running';
  const outcome = taskRun.outcome;
  const failed = outcome === 'failed' || outcome === 'timeout'
    || (!outcome && taskRun.status === 'error');
  if (outcome === 'cancelled' && trailing) return 'cancelled';
  if (failed && trailing && g.containsActiveStep) return 'failed';
  // A failed task's earlier closed groups are done; the error row expresses
  // the failure for the whole turn.
  return 'done';
}

const TOOL_CATEGORIES = [
  [/browser_search|search/i, '搜索网页'],
  [/browser_navigate|navigate/i, '打开网页'],
  [/browser_extract|extract|read_page/i, '读取页面'],
  [/browser_locate|locate|find/i, '扫描页面元素'],
  [/browser_click|click/i, '点击'],
  [/browser_fill|fill/i, '填写表单'],
  [/browser_snapshot|snapshot/i, '查看页面'],
  [/browser_scroll|scroll/i, '滚动页面'],
  [/browser_screenshot|screenshot/i, '截取画面'],
  [/mcp__.*browser/i, '浏览器工具'],
];

/** Map a raw tool name/title to a friendly activity category. */
export function toolCategory(tool) {
  const value = String(tool || '');
  for (const [re, label] of TOOL_CATEGORIES) if (re.test(value)) return label;
  return value.trim().slice(0, 22) || '其他工具';
}

/**
 * Compact activity summary for a run group. Entries are buildItems entries
 * ({ kind: 'step' | 'think', payload }) or raw steps/thoughts.
 * Returns e.g. "搜索网页 ×2、读取页面 ×3"; falls back to "思考"; else "".
 */
export function summarizeActivity(entries) {
  const counts = new Map();
  const order = [];
  let thinking = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = entry.kind || entry.type || '';
    const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : entry;
    if (kind === 'think' || kind === 'thinking' || kind === 'reasoning' || payload.role === 'think') {
      thinking += 1;
      continue;
    }
    if (kind === 'step' || payload.tool || payload.title) {
      const label = toolCategory(payload.tool || payload.title || payload.name);
      if (!counts.has(label)) order.push(label);
      counts.set(label, (counts.get(label) || 0) + 1);
    }
  }
  if (!counts.size) return thinking > 0 ? '思考' : '';
  const ranked = [...counts.entries()]
    .map(([label, count], index) => ({ label, count, index }))
    .sort((a, b) => b.count - a.count || a.index - b.index)
    .slice(0, 3);
  return ranked
    .map((item) => (item.count > 1 ? `${item.label} ×${item.count}` : item.label))
    .join('、');
}

/** Human duration: "<60s" → "N 秒"; otherwise "M 分 S 秒" (or "H 小时 M 分"). */
export function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  const totalSeconds = Math.round(n / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes} 分 ${seconds} 秒`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return `${hours} 小时 ${restMinutes} 分`;
}

/** Friendly error text; the server-provided message wins when present. */
export function describeRunError(code, message) {
  const text = sanitizeText(message, 500).trim();
  if (text) return text;
  const c = String(code || '').toUpperCase();
  if (/RATE|429|TOO_MANY|THROTTL/.test(c)) return '请求过于频繁，请稍候重试';
  if (/QUOTA|BUDGET|INSUFFICIENT|EXCEED|USAGE_LIMIT|LIMIT_EXCEEDED/.test(c)) return '额度已用完或达到上限';
  if (/TIMEOUT|TIMED_OUT|STALL|DEADLINE/.test(c)) return '任务超时，未在限定时间内完成';
  if (/NETWORK|ECONN|ENOTFOUND|OFFLINE|CONNECT|WEBSOCKET|FETCH|DNS/.test(c)) return '网络连接异常，请检查网络后重试';
  if (/MODEL|LLM|PROVIDER|CONTEXT_LENGTH/.test(c)) return '模型调用失败，请稍后重试';
  if (/SANDBOX|BROWSER|APPROVAL|DENIED|PERMISSION|AUTH|UNAUTHORIZED/.test(c)) return '浏览器或沙箱权限受限';
  if (/ABORT|CANCEL/.test(c)) return '任务已取消';
  return c ? `任务执行失败（${c}）` : '任务执行失败';
}

function turnStatusOf(run) {
  if (!run) return null;
  if (run.terminal) {
    if (run.outcome === 'failed' || run.outcome === 'timeout') return 'failed';
    if (run.outcome === 'cancelled') return 'cancelled';
    if (run.outcome === 'done') return 'done';
    return run.status === 'error' ? 'failed' : 'done';
  }
  return run.status || 'queued';
}

/**
 * v70 (P2-10): group state into turns keyed by userMessageId. This is the
 * per-turn model the chat UI can build footers from; it is exercised by
 * tests/v70-chat-timeline-test.mjs.
 * Each turn: {
 *   key, userMessageId, userMessage, taskIds, attempts: [{ taskId, run, index }],
 *   entries: [{ seq, kind, payload, taskId }], status, outcome, errorCode,
 *   errorText, startedAt, finishedAt, durationMs, run (latest attempt)
 * }
 * A task without taskTurns/run.userMessageId ownership becomes its own turn
 * keyed `task:<taskId>` with userMessageId '' — never an older user turn.
 * Turn status: queued/planning/running/browsing/awaiting_approval/cancelling/
 * done/failed/cancelled/timeout. Events are sorted by seq and never reorder
 * turns by late event time.
 */
export function buildTurns(state) {
  const s = state && typeof state === 'object' ? state : {};
  const runs = s.taskRuns && typeof s.taskRuns === 'object' ? s.taskRuns : {};
  const turnsMap = s.taskTurns && typeof s.taskTurns === 'object' ? s.taskTurns : {};
  const messages = Array.isArray(s.messages) ? s.messages : [];
  const userMessages = messages
    .filter((m) => m && m.role === 'user' && typeof m.id === 'string' && m.id)
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  const turnByUser = new Map();
  const turns = [];
  for (const m of userMessages) {
    const turn = {
      key: m.id,
      userMessageId: m.id,
      userMessage: m,
      taskIds: [],
      attempts: [],
      entries: [],
      status: 'done',
      outcome: null,
      errorCode: '',
      errorText: '',
      startedAt: Number.isFinite(Number(m.ts)) ? Number(m.ts) : 0,
      finishedAt: null,
      durationMs: null,
      run: null,
    };
    if (m.pending) turn.status = 'queued';
    turns.push(turn);
    turnByUser.set(m.id, turn);
  }
  const orphanTurns = new Map();

  function lastUserBeforeSeq(seq) {
    let best = null;
    for (const m of userMessages) {
      if ((Number(m.seq) || 0) <= (Number(seq) || 0)) best = m;
    }
    return best;
  }

  function turnForTask(taskId) {
    if (!taskId) return null;
    // v70 (P2-6): ownership comes ONLY from taskTurns / run.userMessageId.
    // No seq-based or ±1s time-based guess: an unowned task (e.g. started in
    // another tab) gets its own `task:<id>` turn with userMessageId '' instead
    // of being attached to an unrelated old user message.
    const uid = sanitizeId(turnsMap[taskId], 200) || sanitizeId(runs[taskId] && runs[taskId].userMessageId, 200);
    if (uid && turnByUser.has(uid)) return turnByUser.get(uid);
    if (!orphanTurns.has(taskId)) {
      const turn = {
        key: `task:${taskId}`,
        userMessageId: '',
        userMessage: null,
        taskIds: [],
        attempts: [],
        entries: [],
        status: 'done',
        outcome: null,
        errorCode: '',
        errorText: '',
        startedAt: 0,
        finishedAt: null,
        durationMs: null,
        run: null,
      };
      orphanTurns.set(taskId, turn);
      turns.push(turn);
    }
    return orphanTurns.get(taskId);
  }

  // Attach attempts in start-time order.
  const taskIds = Object.keys(runs).sort((a, b) => {
    const sa = Number(runs[a] && runs[a].startedAt) || 0;
    const sb = Number(runs[b] && runs[b].startedAt) || 0;
    return sa - sb;
  });
  for (const taskId of taskIds) {
    const run = runs[taskId];
    if (!run) continue;
    const turn = turnForTask(taskId);
    if (!turn) continue;
    if (!turn.taskIds.includes(taskId)) turn.taskIds.push(taskId);
    turn.attempts.push({ taskId, run, index: turn.attempts.length + 1 });
  }

  const raw = [];
  for (const m of messages) {
    if (m && m.role === 'user') continue;
    raw.push({ seq: Number.isFinite(m && m.seq) ? m.seq : 0, kind: 'message', payload: m });
  }
  for (const t of Array.isArray(s.thinking) ? s.thinking : []) {
    raw.push({ seq: Number.isFinite(t && t.seq) ? t.seq : 0, kind: 'think', payload: t });
  }
  for (const step of Array.isArray(s.steps) ? s.steps : []) {
    raw.push({ seq: Number.isFinite(step && step.seq) ? step.seq : 0, kind: 'step', payload: step });
  }
  for (const approval of Array.isArray(s.approvals) ? s.approvals : []) {
    raw.push({ seq: Number.isFinite(approval && approval.seq) ? approval.seq : 0, kind: 'approval', payload: approval });
  }
  raw.sort((a, b) => a.seq - b.seq);
  for (const entry of raw) {
    const payload = entry.payload || {};
    const taskId = sanitizeId(payload.taskId, 200) || '';
    let turn = taskId ? turnForTask(taskId) : null;
    if (!turn) {
      const prior = lastUserBeforeSeq(entry.seq);
      turn = prior ? turnByUser.get(prior.id) : null;
    }
    if (!turn) continue;
    turn.entries.push({ ...entry, taskId });
  }

  for (const turn of turns) {
    if (turn.attempts.length) {
      const latest = turn.attempts[turn.attempts.length - 1];
      turn.run = latest.run;
      turn.status = turnStatusOf(latest.run) || 'done';
      turn.outcome = latest.run.outcome || null;
      turn.errorCode = latest.run.errorCode || '';
      turn.errorText = latest.run.errorText || '';
      const running = turn.attempts.some((a) => a.run && !a.run.terminal);
      if (!running) {
        const finished = turn.attempts
          .map((a) => Number(a.run && a.run.finishedAt) || 0)
          .reduce((a, b) => Math.max(a, b), 0);
        if (finished) turn.finishedAt = finished;
      }
      const started = turn.attempts
        .map((a) => Number(a.run && a.run.startedAt) || 0)
        .reduce((a, b) => (b && (!a || b < a) ? b : a), 0);
      if (started) turn.startedAt = turn.startedAt ? Math.min(turn.startedAt, started) : started;
    }
    if (!turn.finishedAt && turn.status && !RUN_ACTIVE_STATUSES.includes(turn.status) && turn.status !== 'failed' && turn.status !== 'cancelled' && turn.status !== 'timeout') {
      turn.finishedAt = turn.startedAt || null;
    }
    if (turn.finishedAt && turn.startedAt) {
      turn.durationMs = Math.max(0, turn.finishedAt - turn.startedAt);
    }
  }
  return turns;
}
