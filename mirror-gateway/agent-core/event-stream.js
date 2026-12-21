/**
 * agent-core/event-stream.js
 *
 * Normalize raw DSH headless `--json` NDJSON events into mirror-gateway WS protocol
 * events (CONTRACTS.md §5.3). Zero third-party dependencies, Node ESM.
 *
 * DSH --json event vocabulary (verified against @deepseek-ai/dsh-headless):
 *   session    { type, sessionId, cwd }
 *   status     { type, phase:'turn_start'|'step_start'|'step_end'|'turn_end', turn?, step?, reason?, usage? }
 *   thinking   { type, text }                       // committed reasoning snapshot, NOT a delta
 *   text       { type, text }                       // full committed-message snapshot, NOT a delta
 *   tool_call  { type, callId, tool, input }
 *   tool_result{ type, callId, status, result?, error? }
 *   final      { type, sessionId, reason, text }
 *   error      { type, message, code? }
 *
 * v109-stream live deltas (injected by assistant-stream-bridge.js, or by a
 * future DSH runtime that streams reasoning to stderr):
 *   text       { type, text, delta:true }           // one live token chunk
 *   thinking   { type, text, delta:true }           // one live reasoning chunk
 *   Deltas normalize to their own WS types (chat.delta / thinking.delta) so
 *   the gateway's messageIndex advances only on committed snapshots; the UI
 *   appends by the same derivable id and a later snapshot replaces the text.
 *
 * Every string / structured field is truncated and sanitized before it reaches WS.
 */

// Limits keep a single WS frame well under any practical cap.
const LIMITS = Object.freeze({
  text: 8000,        // chat.message / activity.log body
  detail: 2000,      // task.step detail
  title: 200,        // task.step title
  label: 200,        // agent.phase label
  message: 2000,     // error.message
  json: 1500,        // serialized tool input / result
  arrayItems: 20,    // max elements rendered from an array
});

/** Strip control chars that would break JSON / confuse the renderer, normalize CRLF. */
function cleanString(value, max = LIMITS.text) {
  if (value === undefined || value === null) return '';
  let s = typeof value === 'string' ? value : String(value);
  // Drop C0/C1 control characters except \t \n \r; collapse CRLF.
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');
  s = s.replace(/\r\n?/g, '\n');
  if (s.length > max) return s.slice(0, max) + '…[truncated]';
  return s;
}

/** Deterministic, bounded JSON preview for tool inputs / results. */
function preview(value, max = LIMITS.json) {
  if (value === undefined) return '';
  if (typeof value === 'string') return cleanString(value, max);
  try {
    let out;
    if (Array.isArray(value)) {
      const items = value.slice(0, LIMITS.arrayItems).map((v) =>
        typeof v === 'string' ? cleanString(v, 200) : v
      );
      out = JSON.stringify(items);
      if (value.length > LIMITS.arrayItems) out += `…(+${value.length - LIMITS.arrayItems} items)`;
    } else {
      out = JSON.stringify(value);
    }
    if (out === undefined) out = String(value);
    if (out.length > max) out = out.slice(0, max) + '…[truncated]';
    return out;
  } catch {
    return cleanString(String(value), max);
  }
}

function nowTs() {
  return new Date().toISOString();
}

// v109-stream: monotonic sequence for delta events. The frontend's short-window
// deduper hashes the whole payload; a sequence keeps two identical token chunks
// that land in the same millisecond from being folded into one.
let deltaSeq = 0;

/** Test helper: reset the delta sequence. */
export function resetDeltaSequence() {
  deltaSeq = 0;
}

/** v109: the one id rule shared by committed snapshots and their live deltas. */
function streamMessageId(sessionId, taskId, ctx) {
  const index = Number.isInteger(ctx.messageIndex) ? ctx.messageIndex : 0;
  return `${sessionId || 'ctl'}:${taskId || 'task'}:m${index}`;
}

/* --------------------------------------------------------------------------
   v70 (P2-7): tool_call / tool_result correlation when DSH omits callId.
   Both events must land on the SAME task.step row. The old fallback generated
   a timestamp-based id separately for the call and the result, producing two
   rows.
   We now prefer, in order: an explicit callId, a turn/step key, and finally a
   per-task FIFO of pending call ids (a result without callId consumes the
   oldest pending call). The queue is tiny and bounded; it only exists for
   malformed/partial DSH events.
   -------------------------------------------------------------------------- */
let toolFallbackSeq = 0;
// v71-perf: this map is keyed by task and used to grow with every task that
// produced a tool event without an explicit callId. It is now a bounded LRU:
// empty queues are dropped immediately and the map holds at most 200 tasks.
const MAX_PENDING_TOOL_TASKS = 200;
const pendingToolStepIds = new Map();

function touchToolQueue(taskKey, queue) {
  if (pendingToolStepIds.get(taskKey) === queue) pendingToolStepIds.delete(taskKey);
  pendingToolStepIds.set(taskKey, queue);
  while (pendingToolStepIds.size > MAX_PENDING_TOOL_TASKS) {
    const oldest = pendingToolStepIds.keys().next().value;
    if (oldest === undefined) break;
    pendingToolStepIds.delete(oldest);
  }
}

function dropToolQueueIfEmpty(taskKey, queue) {
  if (queue && queue.length === 0 && pendingToolStepIds.get(taskKey) === queue) {
    pendingToolStepIds.delete(taskKey);
  }
}

function fallbackToolStepId(event, ctx, role) {
  const explicit =
    cleanString(event.callId, 200) ||
    cleanString(event.stepId, 200) ||
    cleanString(event.toolCallId, 200) ||
    cleanString(ctx.stepId, 200) ||
    cleanString(ctx.toolCallId, 200);
  const taskKey = cleanString(ctx.taskId || event.taskId, 200) || 'agent-task';
  let queue = pendingToolStepIds.get(taskKey);
  if (role === 'result') {
    if (explicit) {
      if (queue) {
        const index = queue.indexOf(explicit);
        if (index !== -1) queue.splice(index, 1);
        if (queue.length) touchToolQueue(taskKey, queue);
        else dropToolQueueIfEmpty(taskKey, queue);
      }
      return explicit;
    }
    if (queue && queue.length) {
      const id = queue.shift();
      if (queue.length) touchToolQueue(taskKey, queue);
      else dropToolQueueIfEmpty(taskKey, queue);
      return id;
    }
  }
  let id = explicit;
  if (!id) {
    const turn = event.turn !== undefined && event.turn !== null ? event.turn : ctx.turn;
    const step = event.step !== undefined && event.step !== null ? event.step : ctx.step;
    if (turn !== undefined && turn !== null && step !== undefined && step !== null) {
      id = `call:t${cleanString(turn, 40)}:s${cleanString(step, 40)}`;
    } else if (step !== undefined && step !== null) {
      id = `call:step-${cleanString(step, 40)}`;
    } else {
      toolFallbackSeq += 1;
      id = `call:auto-${toolFallbackSeq}`;
    }
  }
  if (role === 'call') {
    if (!queue) {
      queue = [];
      pendingToolStepIds.set(taskKey, queue);
    }
    queue.push(id);
    if (queue.length > 50) queue.shift();
    touchToolQueue(taskKey, queue);
  }
  return id;
}

/** Test helper: clear the tool_call/tool_result correlation queue. */
export function resetToolCallCorrelation() {
  toolFallbackSeq = 0;
  pendingToolStepIds.clear();
}

/** Test helper: number of per-task tool correlation queues currently retained. */
export function pendingToolCallQueueSize() {
  return pendingToolStepIds.size;
}

/** Map DSH status.phase to the CONTRACTS agent.phase vocabulary. */
function phaseFromStatus(status) {
  switch (status) {
    case 'turn_start':
    case 'step_start':
    case 'step_end':
      return 'planning';
    case 'turn_end':
      return 'done';
    default:
      return 'planning';
  }
}

function reasonKind(reason) {
  if (reason && typeof reason === 'object' && typeof reason.kind === 'string') return reason.kind;
  if (typeof reason === 'string') return reason;
  return null;
}

/* --------------------------------------------------------------------------
   v103-subagent-trace: subagent JSON lines produced by subagent-trace.js.
   Shape (plugin -> gateway):
     { type:'subagent', phase:'started'|'event'|'finished', parentSessionId,
       childSessionId, subagentName?, description?, promptPreview?,
       event?: { type:'text'|'thinking'|'tool_call'|'tool_result'|'status'|'meta', ... },
       status?, stopReason?, finalTextPreview? }
   Normalized shape (gateway WS -> frontend, one object per line):
     { type:'subagent', phase, subagentId, subagentName?, description?,
       eventType?, tool?, callId?, status?, text?, ... , taskId?, ts }
   -------------------------------------------------------------------------- */
const SUBAGENT_LIMITS = Object.freeze({
  name: 120,
  description: 200,
  preview: 1000,
  text: 4000,
  thinking: 300,
  prompt: 300,
  finalText: 400,
  keys: 20,
});

/**
 * Normalize one plugin `{type:'subagent'}` line. Returns null for lines that
 * carry no user-visible step (blank text/thinking, missing child id).
 * @param {object} raw plugin line (already parsed from JSON)
 * @param {object} [ctx] { taskId? }
 * @returns {object|null}
 */
export function normalizeSubagentEvent(raw, ctx = {}) {
  if (!raw || typeof raw !== 'object' || raw.type !== 'subagent') return null;
  const phaseRaw = cleanString(raw.phase, 20);
  const phase = phaseRaw === 'started' || phaseRaw === 'finished' ? phaseRaw : 'event';
  const subagentId = cleanString(raw.childSessionId || raw.subagentId, 200);
  if (!subagentId) return null;
  const ts = nowTs();
  const taskId = cleanString(ctx.taskId || raw.taskId, 200) || undefined;
  const event = {
    type: 'subagent',
    phase,
    subagentId,
    ts,
    ...(taskId ? { taskId } : {}),
  };
  const parentSessionId = cleanString(raw.parentSessionId, 200);
  if (parentSessionId) event.parentSessionId = parentSessionId;
  const subagentName = cleanString(raw.subagentName || raw.name, SUBAGENT_LIMITS.name);
  if (subagentName) event.subagentName = subagentName;
  const description = cleanString(raw.description, SUBAGENT_LIMITS.description);
  if (description) event.description = description;

  if (phase === 'started') {
    if (raw.promptPreview) event.promptPreview = cleanString(raw.promptPreview, SUBAGENT_LIMITS.prompt);
    if (raw.origin) event.origin = cleanString(raw.origin, 20);
    if (Number.isSafeInteger(raw.delegationDepth)) event.delegationDepth = raw.delegationDepth;
    if (raw.provider) event.provider = cleanString(raw.provider, 80);
    return event;
  }

  if (phase === 'finished') {
    const stopReason = cleanString(raw.stopReason, 40) || undefined;
    const rawStatus = cleanString(raw.status, 20);
    const status = rawStatus === 'ok' || rawStatus === 'error' || rawStatus === 'cancelled'
      ? rawStatus
      : (stopReason === 'completed' ? 'ok' : stopReason === 'aborted' ? 'cancelled' : 'error');
    event.status = status;
    if (stopReason) event.stopReason = stopReason;
    if (raw.finalTextPreview) event.finalTextPreview = cleanString(raw.finalTextPreview, SUBAGENT_LIMITS.finalText);
    return event;
  }

  // phase === 'event': unwrap the mapped session event.
  const inner = raw.event && typeof raw.event === 'object' ? raw.event : raw;
  const eventType = cleanString(inner.type, 40);
  if (!eventType) return null;
  event.eventType = eventType;

  switch (eventType) {
    case 'meta': {
      if (raw.promptPreview) event.promptPreview = cleanString(raw.promptPreview, SUBAGENT_LIMITS.prompt);
      if (raw.provider) event.provider = cleanString(raw.provider, 80);
      if (raw.mode) event.mode = cleanString(raw.mode, 32);
      return event;
    }
    case 'text': {
      const text = cleanString(inner.text, SUBAGENT_LIMITS.text);
      if (!text) return null;
      event.text = text;
      return event;
    }
    case 'thinking': {
      const text = cleanString(inner.text, SUBAGENT_LIMITS.thinking);
      if (!text) return null;
      event.text = text;
      event.thinking = true;
      if (inner.truncated === true) event.truncated = true;
      return event;
    }
    case 'tool_call': {
      event.tool = cleanString(inner.tool, SUBAGENT_LIMITS.name) || 'tool';
      const callId = cleanString(inner.callId, 200);
      if (callId) event.callId = callId;
      event.inputPreview = preview(inner.input, SUBAGENT_LIMITS.preview);
      if (inner.input && typeof inner.input === 'object' && !Array.isArray(inner.input)) {
        event.inputKeys = Object.keys(inner.input).slice(0, SUBAGENT_LIMITS.keys)
          .map((key) => cleanString(key, 40));
      } else {
        event.inputKeys = [];
      }
      return event;
    }
    case 'tool_result': {
      const callId = cleanString(inner.callId, 200);
      if (callId) event.callId = callId;
      const failed = inner.status === 'error' || inner.status === 'failed' || Boolean(inner.error);
      event.status = failed ? 'error' : 'done';
      const body = inner.error !== undefined && inner.error !== null ? inner.error : inner.result;
      event.resultPreview = preview(body, SUBAGENT_LIMITS.preview);
      if (inner.error && typeof inner.error === 'object') {
        const err = {};
        const name = cleanString(inner.error.name, 80);
        const code = cleanString(inner.error.code, 80);
        const reason = cleanString(inner.error.reason, 300);
        if (name) err.name = name;
        if (code) err.code = code;
        if (reason) err.reason = reason;
        if (Object.keys(err).length) event.error = err;
        if (code) event.errorCode = code;
      } else if (typeof inner.error === 'string' && inner.error.trim()) {
        const match = /^([A-Za-z][A-Za-z0-9_.:-]{1,80})/.exec(inner.error.trim());
        if (match && /^[A-Z0-9_.:-]+$/.test(match[1])) event.errorCode = match[1];
      }
      return event;
    }
    case 'status': {
      const statusPhase = cleanString(inner.phase, 40);
      if (statusPhase) event.eventPhase = statusPhase;
      if (Number.isFinite(Number(inner.turn))) event.turn = Number(inner.turn);
      if (Number.isFinite(Number(inner.step))) event.step = Number(inner.step);
      const kind = reasonKind(inner.reason);
      if (kind) event.reason = cleanString(kind, 60);
      return event;
    }
    default:
      return event;
  }
}

/**
 * Normalize one raw DSH event into exactly one (or zero) gateway WS events.
 *
 * @param {object} event  raw DSH NDJSON event (agent-runner has added `.sessionId`)
 * @param {object} [ctx]  { taskId?, sessionId?, conversationId?, userId?, messageIndex? }
 * @returns {object|null} gateway WS event object, or null when nothing should be broadcast
 */
export function normalizeEvent(event, ctx = {}) {
  if (!event || typeof event !== 'object') return null;
  const type = event.type;
  const sessionId = cleanString(ctx.sessionId || event.sessionId, 200) || undefined;
  const taskId = cleanString(ctx.taskId, 200) || undefined;
  const ts = nowTs();

  switch (type) {
    case 'text': {
      const text = cleanString(event.text, LIMITS.text);
      if (!text) return null;
      // v61/v63: always include the taskId so an answer bubble from a later
      // task never overwrites an earlier task's answer — even in auto mode
      // where the task runs without a DSH sessionId.
      const messageId = streamMessageId(sessionId, taskId, ctx);
      // v109-stream: a live token chunk is its own WS type. It must NOT be a
      // chat.message: the gateway increments messageIndex for every chat.message,
      // which would give the following snapshot a different id and orphan the
      // streamed bubble. chat.delta leaves the counter alone, so the committed
      // snapshot reuses the exact id and replaces the partial text.
      if (event.delta === true) {
        deltaSeq += 1;
        return {
          type: 'chat.delta',
          role: 'agent',
          delta: text,
          ts,
          messageId,
          stream: 'delta',
          deltaSeq,
          ...(taskId ? { taskId } : {}),
          ...(sessionId ? { sessionId } : {}),
        };
      }
      // DSH emits full committed-message snapshots. UI keys by messageId and
      // REPLACES the bubble text on repeat, never appends.
      return {
        type: 'chat.message',
        role: 'agent',
        text,
        ts,
        messageId,
        stream: 'snapshot',
        ...(taskId ? { taskId } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
    }

    case 'thinking': {
      const text = cleanString(event.text, LIMITS.text);
      if (!text) return null;
      // v109: live reasoning uses a stable block id supplied by the runner
      // (the stderr parser or the stdout bridge). The committed snapshot
      // carries the same id, so the UI appends deltas then replaces with it.
      // Without a block id the snapshot/delta pair still shares the messageId
      // rule via the current messageIndex.
      const thoughtId = cleanString(event.thoughtId || event.messageId, 200)
        || streamMessageId(sessionId, taskId, ctx);
      if (event.delta === true) {
        deltaSeq += 1;
        return {
          type: 'thinking.delta',
          kind: 'thinking',
          delta: text,
          ts,
          messageId: thoughtId,
          thoughtId,
          stream: 'delta',
          deltaSeq,
          ...(taskId ? { taskId } : {}),
          ...(sessionId ? { sessionId } : {}),
        };
      }
      return {
        type: 'activity.log',
        level: 'debug',
        message: text,
        stream: 'snapshot',
        ts,
        ...(taskId ? { taskId } : {}),
        ...(sessionId ? { sessionId } : {}),
        // The app's dsh.thinking branch keys its thinking entry by meta.messageId,
        // which is what lets the snapshot replace the streamed thought in place.
        meta: { source: 'dsh.thinking', messageId: thoughtId },
      };
    }

    case 'tool_call': {
      const tool = cleanString(event.tool, LIMITS.title) || 'tool';
      const detail = preview(event.input, LIMITS.detail);
      return {
        type: 'task.step',
        taskId: taskId || 'agent-task',
        stepId: fallbackToolStepId(event, ctx, 'call'),
        title: tool,
        status: 'active',
        detail,
        ...(sessionId ? { sessionId } : {}),
      };
    }

    case 'tool_result': {
      const ok = !event.error && event.status !== 'failed' && event.status !== 'error';
      const body = event.error ? event.error : event.result;
      const detail = preview(body, LIMITS.detail);
      return {
        type: 'task.step',
        taskId: taskId || 'agent-task',
        stepId: fallbackToolStepId(event, ctx, 'result'),
        title: ok ? 'tool result' : 'tool error',
        status: ok ? 'done' : 'failed',
        detail,
        ...(sessionId ? { sessionId } : {}),
      };
    }

    case 'status': {
      const phase = phaseFromStatus(event.phase);
      const label = cleanString(event.phase, LIMITS.label);
      return {
        type: 'agent.phase',
        phase,
        label,
        ts,
        ...(taskId ? { taskId } : {}),
        ...(sessionId ? { sessionId } : {}),
        meta: {
          turn: event.turn,
          step: event.step,
          ...(event.usage ? { usage: preview(event.usage, 500) } : {}),
        },
      };
    }

    case 'final': {
      const kind = reasonKind(event.reason);
      const ok = kind === 'completed';
      return {
        type: 'agent.phase',
        phase: ok ? 'done' : 'error',
        label: ok ? 'completed' : cleanString(kind || 'error', LIMITS.label),
        ts,
        final: true,
        ...(event.text ? { text: cleanString(event.text, LIMITS.text) } : {}),
        ...(taskId ? { taskId } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
    }

    case 'error': {
      return {
        type: 'error',
        code: cleanString(event.code || 'DSH_ERROR', 200),
        message: cleanString(event.message, LIMITS.message),
        recoverable: false,
        ...(taskId ? { taskId } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
    }

    case 'session':
      // Session identity is metadata; no WS payload needed.
      return null;

    case 'subagent':
      // v103-subagent-trace: subagent child-session lines from subagent-trace.js.
      return normalizeSubagentEvent(event, { ...ctx, taskId: taskId || ctx.taskId });

    default:
      // Unknown future event: surface as debug log, truncated.
      return {
        type: 'activity.log',
        level: 'debug',
        message: `dsh event: ${cleanString(type, 100)}`,
        ts,
        meta: { source: 'dsh.unknown' },
        ...(sessionId ? { sessionId } : {}),
      };
  }
}

/** Plan item statuses accepted from todo_write; anything else falls back to pending. */
const PLAN_STATUSES = new Set(['pending', 'in_progress', 'completed']);
const PLAN_MAX_ITEMS = 40;

function parsePlanInput(input) {
  if (typeof input !== 'string') return input;
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
}

/**
 * v3.6 Plan Mode: derive an `agent.plan` preview from a `todo_write` tool call.
 *
 * Kept separate from normalizeEvent so that function's one-event contract is
 * untouched: a todo_write call still produces its normal task.step as well.
 * `raw.input` may be an object or a stringified JSON object, and `todos` may
 * itself be stringified, so both shapes are tolerated.
 *
 * @param {object} raw  raw DSH NDJSON event
 * @param {object} [ctx] { taskId?, sessionId?, conversationId?, userId? }
 * @returns {{type:'agent.plan', taskId:string, todos:Array<{content:string,status:string}>}|null}
 */
export function normalizePlanEvent(raw, ctx = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type !== 'tool_call' || raw.tool !== 'todo_write') return null;
  const input = parsePlanInput(raw.input);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  let rawTodos = input.todos;
  if (typeof rawTodos === 'string') rawTodos = parsePlanInput(rawTodos);
  if (!Array.isArray(rawTodos)) return null;
  const todos = [];
  for (const item of rawTodos.slice(0, PLAN_MAX_ITEMS)) {
    if (!item || typeof item !== 'object') continue;
    const content = cleanString(item.content, 300).trim();
    if (!content) continue;
    const status = PLAN_STATUSES.has(item.status) ? item.status : 'pending';
    todos.push({ content, status });
  }
  if (!todos.length) return null;
  const taskId = cleanString(ctx.taskId || raw.taskId, 200) || 'agent-task';
  return { type: 'agent.plan', taskId, todos };
}

/**
 * v3.8: derive an `agent.question` card from an `ask_user_question` tool call.
 * Mirrors normalizePlanEvent's tolerant style: `raw.input` may be an object or
 * stringified JSON, `questions` may itself be stringified, and a bare
 * `question` field is accepted. normalizeEvent is deliberately left untouched.
 *
 * @param {object} raw  raw DSH NDJSON event
 * @param {object} [ctx] { taskId?, sessionId?, conversationId?, userId? }
 * @returns {{type:'agent.question', taskId:string, questions:Array}|null}
 */
const QUESTION_MAX_ITEMS = 20;
const QUESTION_MAX_OPTIONS = 20;

function parseQuestionInput(input) {
  if (typeof input !== 'string') return input;
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
}

export function normalizeQuestionEvent(raw, ctx = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type !== 'tool_call' || raw.tool !== 'ask_user_question') return null;
  const input = parseQuestionInput(raw.input);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  let rawQuestions = input.questions;
  if (typeof rawQuestions === 'string') rawQuestions = parseQuestionInput(rawQuestions);
  if (!Array.isArray(rawQuestions)) {
    if (typeof input.question === 'string' && input.question.trim()) rawQuestions = [input];
    else return null;
  }
  const questions = [];
  for (const item of rawQuestions.slice(0, QUESTION_MAX_ITEMS)) {
    if (typeof item === 'string') {
      const question = cleanString(item, 2000).trim();
      if (question) questions.push({ question, options: [], allowFreeText: true });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const question = cleanString(item.question ?? item.text ?? item.prompt, 2000).trim();
    if (!question) continue;
    const options = [];
    if (Array.isArray(item.options)) {
      for (const option of item.options.slice(0, QUESTION_MAX_OPTIONS)) {
        if (option && typeof option === 'object') {
          const label = cleanString(option.label ?? option.text, 200).trim();
          if (!label) continue;
          const entry = { label };
          const description = cleanString(option.description, 500).trim();
          if (description) entry.description = description;
          options.push(entry);
        } else {
          const label = cleanString(option, 200).trim();
          if (label) options.push(label);
        }
      }
    }
    questions.push({
      question,
      options,
      // A question with no choices must always remain answerable.
      allowFreeText: options.length ? Boolean(item.allowFreeText) : true,
    });
  }
  if (!questions.length) return null;
  const taskId = cleanString(ctx.taskId || raw.taskId, 200) || 'agent-task';
  return { type: 'agent.question', taskId, questions };
}

/** Normalize a batch of events (skips nulls). Useful for replaying `events`. */
export function normalizeEvents(events, ctx = {}) {
  if (!Array.isArray(events)) return [];
  const out = [];
  let messageIndex = Number.isInteger(ctx.messageIndex) ? ctx.messageIndex : 0;
  for (const event of events) {
    const normalized = normalizeEvent(event, { ...ctx, messageIndex });
    if (normalized) {
      out.push(normalized);
      if (normalized.type === 'chat.message') messageIndex += 1;
    }
  }
  return out;
}

export { cleanString, preview, LIMITS };
