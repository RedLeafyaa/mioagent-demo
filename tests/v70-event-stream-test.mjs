// v70-event-stream-test: P2-7 event ownership / tool call-result alignment.
//
// DSH may omit callId on tool_call/tool_result. The old fallback generated
// `call-<ts>` separately for each event, so one tool produced two task.step
// rows. These tests pin the shared fallback correlation and the taskId on both
// events (the UI groups late steps by taskId).
//
// Run: node tests/v70-event-stream-test.mjs
import {
  normalizeEvent,
  normalizeEvents,
  resetToolCallCorrelation,
} from '../mirror-gateway/agent-core/event-stream.js';

const results = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok });
  if (!ok) console.error(`FAIL ${name}${detail ? ` :: ${detail}` : ''}`);
  else console.log(`PASS ${name}`);
}
const ctx = { taskId: 'task-1', sessionId: 'sess-1' };

resetToolCallCorrelation();
{
  const call = normalizeEvent({ type: 'tool_call', tool: 'browser_navigate', input: { url: 'https://example.com' } }, ctx);
  const result = normalizeEvent({ type: 'tool_result', status: 'done', result: 'ok' }, ctx);
  check('tool_call without callId still emits a step',
    call && call.type === 'task.step' && call.stepId && call.title === 'browser_navigate');
  check('tool_result without callId reuses the pending call stepId',
    result && result.type === 'task.step' && result.stepId === call.stepId,
    `call=${call && call.stepId} result=${result && result.stepId}`);
  check('tool_result carries the same taskId as the call',
    result.taskId === 'task-1' && call.taskId === 'task-1');
  check('tool_result is marked done', result.status === 'done' && result.title === 'tool result');
}

resetToolCallCorrelation();
{
  const call = normalizeEvent({ type: 'tool_call', callId: 'call-explicit', tool: 'browser_click', input: { x: 1 } }, ctx);
  const result = normalizeEvent({ type: 'tool_result', status: 'done', result: 'clicked' }, ctx);
  check('explicit callId call is preserved', call.stepId === 'call-explicit');
  check('result missing callId reuses the explicit pending callId',
    result.stepId === 'call-explicit');
}

resetToolCallCorrelation();
{
  const call = normalizeEvent({ type: 'tool_call', tool: 'browser_extract', input: {} }, ctx);
  const result = normalizeEvent({ type: 'tool_result', callId: 'call-from-result', status: 'done', result: 'x' }, ctx);
  check('result with its own callId uses that id', result.stepId === 'call-from-result');
  check('result with its own callId still carries taskId', result.taskId === 'task-1');
  check('call without callId is still a valid step', Boolean(call.stepId));
}

resetToolCallCorrelation();
{
  // Two consecutive calls without callId must not collapse into one row, and
  // each result must consume the oldest pending call (FIFO).
  const callA = normalizeEvent({ type: 'tool_call', tool: 'tool_a', input: {} }, ctx);
  const callB = normalizeEvent({ type: 'tool_call', tool: 'tool_b', input: {} }, ctx);
  const resultA = normalizeEvent({ type: 'tool_result', status: 'done', result: 'a' }, ctx);
  const resultB = normalizeEvent({ type: 'tool_result', status: 'done', result: 'b' }, ctx);
  check('two callId-less calls get distinct stepIds', callA.stepId !== callB.stepId);
  check('first result aligns with first call', resultA.stepId === callA.stepId);
  check('second result aligns with second call', resultB.stepId === callB.stepId);
}

resetToolCallCorrelation();
{
  // turn/step is a stable shared key when both events carry it.
  const call = normalizeEvent({ type: 'tool_call', tool: 'tool_c', input: {}, turn: 1, step: 2 }, ctx);
  const result = normalizeEvent({ type: 'tool_result', status: 'done', result: 'c', turn: 1, step: 2 }, ctx);
  check('turn+step key aligns call and result without callId',
    call.stepId === 'call:t1:s2' && result.stepId === call.stepId);
}

resetToolCallCorrelation();
{
  // batch helper still works and the correlation survives per event.
  const events = normalizeEvents([
    { type: 'tool_call', tool: 'tool_d', input: {} },
    { type: 'tool_result', status: 'done', result: 'd' },
    { type: 'text', text: 'done' },
  ], ctx);
  check('normalizeEvents: tool call/result batch yields one aligned step pair + message',
    events.length === 3
    && events[0].stepId === events[1].stepId
    && events[2].type === 'chat.message'
    && events[2].taskId === 'task-1');
}

{
  const result = normalizeEvent({ type: 'tool_result', status: 'failed', error: 'boom' }, { taskId: 'task-2', sessionId: 's2' });
  check('failed tool_result is marked failed and keeps taskId',
    result.status === 'failed' && result.title === 'tool error' && result.taskId === 'task-2');
}

const failed = results.filter((r) => !r.ok);
console.log(`\nv70 event-stream test: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
