// v70-chat-timeline-test: pure data-layer regression for the v70 state work.
//
// Covers P2-1 (cancel is non-terminal until the gateway confirms, failed cancel
// rolls back, server tasks reconcile a local cancelled run), P2-6 (all active
// tasks keep their own run/turn; registerRun never cancels other runs;
// pickUserMessageId is strict and unowned tasks stay unowned), P2-7 (late
// events keep task ownership; seqForTaskTurn inserts inside the old turn) and
// P2-10 (buildTurns / timeline API tests).
//
// Run: node tests/v70-chat-timeline-test.mjs
import {
  RUN_ACTIVE_STATUSES,
  RUN_TERMINAL_STATUSES,
  registerRun,
  beginCancel,
  rollbackCancel,
  cancelRun,
  applyPhaseEvent,
  applyStepEvent,
  applyErrorEvent,
  applyThinkingItem,
  applyServerTasks,
  seqForTaskTurn,
  buildTurns,
  groupState,
} from '../web/js/state/timeline.js';

const results = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok });
  if (!ok) console.error(`FAIL ${name}${detail ? ` :: ${detail}` : ''}`);
  else console.log(`PASS ${name}`);
}
function applyPatch(state, patch) {
  return { ...state, ...(patch || {}) };
}
const T0 = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// P2-10: constants / registerRun / phase events / terminal stickiness
// ---------------------------------------------------------------------------
check('constants: terminal and active status sets stay disjoint',
  RUN_TERMINAL_STATUSES.every((s) => !RUN_ACTIVE_STATUSES.includes(s)));
check('constants: cancelling is active (not terminal)',
  RUN_ACTIVE_STATUSES.includes('cancelling') && !RUN_TERMINAL_STATUSES.includes('cancelling'));

{
  let state = {};
  state = applyPatch(state, registerRun(state, 't1', 'u1', T0));
  check('registerRun: creates queued non-terminal run and taskTurns',
    state.taskRuns.t1.status === 'queued'
    && state.taskRuns.t1.terminal === false
    && state.taskTurns.t1 === 'u1');

  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't1', phase: 'planning' }, T0 + 10));
  check('applyPhaseEvent: planning updates the run status',
    state.taskRuns.t1.status === 'planning' && state.taskRuns.t1.terminal === false);

  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't1', phase: 'done' }, T0 + 20));
  check('applyPhaseEvent: non-final done does not terminalize a task attempt',
    state.taskRuns.t1.terminal === false && state.taskRuns.t1.status === 'planning');

  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't1', phase: 'done', final: true }, T0 + 30));
  check('applyPhaseEvent: final done terminalizes with outcome done',
    state.taskRuns.t1.terminal === true
    && state.taskRuns.t1.outcome === 'done'
    && state.taskRuns.t1.status === 'done');

  const latePhase = applyPhaseEvent(state, { taskId: 't1', phase: 'running' }, T0 + 40);
  state = applyPatch(state, latePhase);
  check('terminal sticky: late running phase cannot revive a done run',
    state.taskRuns.t1.terminal === true && state.taskRuns.t1.outcome === 'done');

  const lateError = applyErrorEvent(state, { taskId: 't1', code: 'LATE', message: 'late' }, T0 + 50);
  check('terminal sticky: late error event is ignored', Object.keys(lateError).length === 0);

  const lateStep = applyStepEvent(state, { taskId: 't1', stepId: 's1', status: 'active' }, T0 + 60);
  check('terminal sticky: late step event does not touch the run', Object.keys(lateStep).length === 0);

  state = applyPatch(state, cancelRun(state, 't1', T0 + 70));
  check('terminal sticky: cancelRun keeps an earlier done outcome',
    state.taskRuns.t1.outcome === 'done' && state.taskRuns.t1.status === 'done');

  const rereg = registerRun(state, 't1', 'u1', T0 + 80);
  state = applyPatch(state, rereg);
  check('registerRun: same terminal taskId is not downgraded',
    state.taskRuns.t1.terminal === true && state.taskRuns.t1.outcome === 'done');
}

// ---------------------------------------------------------------------------
// applyStepEvent / applyErrorEvent on a live run
// ---------------------------------------------------------------------------
{
  let state = applyPatch({}, registerRun({}, 't2', 'u2', T0));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't2', phase: 'running' }, T0 + 10));
  state = applyPatch(state, applyStepEvent(state, { taskId: 't2', stepId: 'step-a', status: 'active' }, T0 + 20));
  check('applyStepEvent: live step becomes currentStepId',
    state.taskRuns.t2.currentStepId === 'step-a'
    && state.taskRuns.t2.terminal === false
    && state.taskRuns.t2.lastEventAt === T0 + 20);

  state = applyPatch(state, applyErrorEvent(state, { taskId: 't2', code: 'BOOM', message: '炸了' }, T0 + 30));
  check('applyErrorEvent: marks a terminal failed run with code/text',
    state.taskRuns.t2.terminal === true
    && state.taskRuns.t2.outcome === 'failed'
    && state.taskRuns.t2.status === 'error'
    && state.taskRuns.t2.errorCode === 'BOOM'
    && state.taskRuns.t2.errorText === '炸了');
}

// ---------------------------------------------------------------------------
// P2-1: beginCancel -> rollback / confirmed cancel; server reconciliation
// ---------------------------------------------------------------------------
{
  let state = applyPatch({}, registerRun({}, 't3', 'u3', T0));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't3', phase: 'running' }, T0 + 10));

  state = applyPatch(state, beginCancel(state, 't3', T0 + 20));
  check('P2-1 beginCancel: run is cancelling but still non-terminal',
    state.taskRuns.t3.status === 'cancelling'
    && state.taskRuns.t3.terminal === false
    && state.taskRuns.t3.outcome === null);

  state = applyPatch(state, rollbackCancel(state, 't3', 'running', T0 + 30));
  check('P2-1 rollbackCancel: failed cancel returns to running',
    state.taskRuns.t3.status === 'running'
    && state.taskRuns.t3.terminal === false
    && state.taskRuns.t3.outcome === null
    && state.taskRuns.t3.cancelConfirmed !== true);

  state = applyPatch(state, cancelRun(state, 't3', T0 + 40, { confirmed: true }));
  check('P2-1 cancelRun(confirmed): writes terminal cancelled',
    state.taskRuns.t3.terminal === true
    && state.taskRuns.t3.outcome === 'cancelled'
    && state.taskRuns.t3.status === 'done'
    && state.taskRuns.t3.cancelConfirmed === true);

  const noResurrect = rollbackCancel(state, 't3', 'running', T0 + 50);
  check('P2-1 rollbackCancel: never resurrects a terminal run', Object.keys(noResurrect).length === 0);
}

{
  // A locally cancelled run (unconfirmed) must follow a server task that is
  // still running, not stay sticky forever.
  let state = applyPatch({}, registerRun({}, 't4', 'u4', T0));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't4', phase: 'running' }, T0 + 10));
  state = applyPatch(state, cancelRun(state, 't4', T0 + 20));
  const patch = applyServerTasks(state, [
    { taskId: 't4', status: 'running', createdAt: iso(T0), startedAt: iso(T0), updatedAt: iso(T0 + 30) },
  ], T0 + 30);
  const run = (patch.taskRuns || state.taskRuns).t4;
  check('P2-1 applyServerTasks: local cancelled + server running rolls back to running',
    run.terminal === false
    && run.status === 'running'
    && run.outcome === null
    && run.cancelConfirmed !== true);
}

{
  // Even a confirmed cancel is rolled back if the server later reports the
  // task running again (e.g. the abort did not take effect / a stale list).
  let state = applyPatch({}, registerRun({}, 't4c', 'u4c', T0));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't4c', phase: 'running' }, T0 + 10));
  state = applyPatch(state, cancelRun(state, 't4c', T0 + 20, { confirmed: true }));
  const patch = applyServerTasks(state, [
    { taskId: 't4c', status: 'running', createdAt: iso(T0), updatedAt: iso(T0 + 30) },
  ], T0 + 30);
  const run = (patch.taskRuns || state.taskRuns).t4c;
  check('P2-1 applyServerTasks: server running still rolls back a confirmed local cancel',
    run.terminal === false && run.status === 'running' && run.outcome === null && run.cancelConfirmed !== true);
}

{
  // A gateway-confirmed cancel stays terminal while the server reports
  // `cancelling` (the gateway accepted the request but the task is winding down).
  let state = applyPatch({}, registerRun({}, 't5', 'u5', T0));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't5', phase: 'running' }, T0 + 10));
  state = applyPatch(state, cancelRun(state, 't5', T0 + 20, { confirmed: true }));
  const patch = applyServerTasks(state, [
    { taskId: 't5', status: 'cancelling', createdAt: iso(T0), updatedAt: iso(T0 + 30) },
  ], T0 + 30);
  const run = (patch.taskRuns || state.taskRuns).t5;
  check('P2-1 applyServerTasks: confirmed cancel stays terminal while server cancels',
    run.terminal === true && run.outcome === 'cancelled' && run.cancelConfirmed === true);
}

{
  // An unconfirmed local cancel against a server `cancelling` is downgraded to
  // the honest non-terminal state instead of pretending it finished.
  let state = applyPatch({}, registerRun({}, 't6', 'u6', T0));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't6', phase: 'running' }, T0 + 10));
  state = applyPatch(state, cancelRun(state, 't6', T0 + 20));
  const patch = applyServerTasks(state, [
    { taskId: 't6', status: 'cancelling', createdAt: iso(T0), updatedAt: iso(T0 + 30) },
  ], T0 + 30);
  const run = (patch.taskRuns || state.taskRuns).t6;
  check('P2-1 applyServerTasks: unconfirmed local cancel + server cancelling becomes non-terminal cancelling',
    run.terminal === false && run.status === 'cancelling' && run.outcome === null);
}

// ---------------------------------------------------------------------------
// P2-6: all active tasks, turn ownership, strict pickUserMessageId
// ---------------------------------------------------------------------------
{
  const messages = [
    { id: 'u1', role: 'user', text: '第一个问题', ts: T0 + 1000, seq: 1 },
    { id: 'a1', role: 'agent', text: '旧回答', taskId: 't1', ts: T0 + 1500, seq: 3 },
    { id: 'u2', role: 'user', text: '第二个问题', ts: T0 + 2000, seq: 5 },
  ];
  const tasks = [
    { taskId: 't1', status: 'running', createdAt: iso(T0 + 1500), updatedAt: iso(T0 + 1600) },
    { taskId: 't2', status: 'running', createdAt: iso(T0 + 2500), updatedAt: iso(T0 + 2600) },
  ];
  const patch = applyServerTasks({ messages, taskRuns: {}, taskTurns: {} }, tasks, T0 + 3000);
  const runs = patch.taskRuns || {};
  check('P2-6 applyServerTasks: every active task gets its own non-terminal run',
    Object.keys(runs).length === 2
    && runs.t1 && runs.t1.terminal === false && runs.t1.status === 'running'
    && runs.t2 && runs.t2.terminal === false && runs.t2.status === 'running');
  check('P2-6 applyServerTasks: each active task keeps its own turn ownership',
    patch.taskTurns && patch.taskTurns.t1 === 'u1' && patch.taskTurns.t2 === 'u2');
}

{
  // No ±1s window: a user message at the same timestamp is NOT an owner, and
  // an unowned task does not fall back to the most recent user message.
  const messages = [
    { id: 'old', role: 'user', text: '更早的问题', ts: T0 + 500, seq: 1 },
    { id: 'same', role: 'user', text: '同毫秒的问题', ts: T0 + 1000, seq: 2 },
  ];
  const patch = applyServerTasks({ messages, taskRuns: {}, taskTurns: {} }, [
    { taskId: 'tx', status: 'running', createdAt: iso(T0 + 1000), updatedAt: iso(T0 + 1100) },
  ], T0 + 1200);
  const run = (patch.taskRuns || {}).tx;
  check('P2-6 pickUserMessageId: strictly earlier message wins over equal timestamp',
    run && run.userMessageId === 'old');
  check('P2-6 pickUserMessageId: strict owner is recorded in taskTurns',
    patch.taskTurns && patch.taskTurns.tx === 'old');

  const patch2 = applyServerTasks({ messages: [messages[1]], taskRuns: {}, taskTurns: {} }, [
    { taskId: 'ty', status: 'running', createdAt: iso(T0 + 1000), updatedAt: iso(T0 + 1100) },
  ], T0 + 1200);
  const run2 = (patch2.taskRuns || {}).ty;
  check('P2-6 pickUserMessageId: no earlier user means no ownership (not the newest user)',
    run2 && run2.userMessageId === '' && !(patch2.taskTurns && patch2.taskTurns.ty));

  const patch3 = applyServerTasks({ messages: [messages[1]], taskRuns: {}, taskTurns: {} }, [
    { taskId: 'tz', status: 'running', userMessageId: 'server-owner', createdAt: iso(T0 + 1000) },
  ], T0 + 1200);
  const run3 = (patch3.taskRuns || {}).tz;
  check('P2-6 pickUserMessageId: explicit server userMessageId wins',
    run3 && run3.userMessageId === 'server-owner'
    && patch3.taskTurns && patch3.taskTurns.tz === 'server-owner');
}

{
  // A task started in another tab has no local user message. An older local
  // user message must NOT become its owner just because it is earlier.
  const messages = [{ id: 'old', role: 'user', text: '旧问题', ts: T0 + 500, seq: 1 }];
  const otherTab = applyServerTasks({ messages, taskRuns: {}, taskTurns: {} }, [
    { taskId: 'tab2', status: 'running', prompt: '另一个标签页的新问题', createdAt: iso(T0 + 1000) },
  ], T0 + 1200);
  const otherRun = (otherTab.taskRuns || {}).tab2;
  check('P2-6 another-tab task: no local user message -> no ownership, not the old turn',
    otherRun && otherRun.userMessageId === ''
    && !(otherTab.taskTurns && otherTab.taskTurns.tab2));

  const samePrompt = applyServerTasks({ messages, taskRuns: {}, taskTurns: {} }, [
    { taskId: 'tab3', status: 'running', prompt: '旧问题', createdAt: iso(T0 + 1000) },
  ], T0 + 1200);
  const sameRun = (samePrompt.taskRuns || {}).tab3;
  check('P2-6 matching local prompt still gives ownership',
    sameRun && sameRun.userMessageId === 'old'
    && samePrompt.taskTurns && samePrompt.taskTurns.tab3 === 'old');
}

{
  // registerRun for a new attempt must not cancel other active runs.
  let state = applyPatch({}, registerRun({}, 't1', 'u1', T0));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't1', phase: 'running' }, T0 + 10));
  state = applyPatch(state, registerRun(state, 't2', 'u2', T0 + 20));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 't2', phase: 'running' }, T0 + 30));
  state = applyPatch(state, registerRun(state, 't3', 'u3', T0 + 40));
  check('P2-6 registerRun: new run leaves other active runs alive',
    state.taskRuns.t1.terminal === false && state.taskRuns.t1.status === 'running'
    && state.taskRuns.t2.terminal === false && state.taskRuns.t2.status === 'running'
    && state.taskRuns.t3.terminal === false && state.taskRuns.t3.status === 'queued');
}

{
  // Two active tasks both remain live after a list sync; neither is cancelled.
  let state = applyPatch({}, registerRun({}, 'ta', 'ua', T0));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 'ta', phase: 'running' }, T0 + 10));
  state = applyPatch(state, registerRun(state, 'tb', 'ub', T0 + 20));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 'tb', phase: 'running' }, T0 + 30));
  const patch = applyServerTasks(state, [
    { taskId: 'ta', status: 'running', createdAt: iso(T0) },
    { taskId: 'tb', status: 'running', createdAt: iso(T0 + 20) },
  ], T0 + 40);
  const runs = patch.taskRuns || state.taskRuns;
  check('P2-6 applyServerTasks: two active tasks both stay non-terminal',
    runs.ta.terminal === false && runs.ta.status === 'running'
    && runs.tb.terminal === false && runs.tb.status === 'running');
}

// ---------------------------------------------------------------------------
// P2-7: late event ownership and seq insertion
// ---------------------------------------------------------------------------
{
  const state = {
    messages: [
      { id: 'u1', role: 'user', text: 'q1', ts: T0 + 1000, seq: 1 },
      { id: 'a1', role: 'agent', text: 'a1', taskId: 't1', ts: T0 + 1300, seq: 3 },
      { id: 'u2', role: 'user', text: 'q2', ts: T0 + 2000, seq: 5 },
    ],
    taskRuns: {
      t1: { taskId: 't1', userMessageId: 'u1', terminal: true, outcome: 'done', status: 'done', startedAt: T0 + 1100, finishedAt: T0 + 1500, lastEventAt: T0 + 1500 },
      t2: { taskId: 't2', userMessageId: '', terminal: true, outcome: 'done', status: 'done', startedAt: T0 + 2100, finishedAt: T0 + 2500, lastEventAt: T0 + 2500 },
    },
    taskTurns: { t1: 'u1' },
    steps: [],
    thinking: [],
    approvals: [],
  };
  const seq = seqForTaskTurn(state, 't1');
  check('P2-7 seqForTaskTurn: late message seq lands inside the old turn',
    Number.isFinite(seq) && seq > 3 && seq < 5, `seq=${seq}`);
  check('P2-7 seqForTaskTurn: no ownership -> null (never guesses an old user)',
    seqForTaskTurn(state, 't2') === null && seqForTaskTurn(state, 'missing') === null);

  // Insert the late message with the computed seq and verify buildTurns keeps
  // it in u1's turn, before u2.
  const lateState = {
    ...state,
    messages: [...state.messages, { id: 'late', role: 'agent', text: 'late answer', taskId: 't1', ts: T0 + 4000, seq }],
  };
  const turns = buildTurns(lateState);
  const u1Turn = turns.find((t) => t.userMessageId === 'u1');
  const u2Turn = turns.find((t) => t.userMessageId === 'u2');
  check('P2-7 late message stays in the owning turn after buildTurns',
    Boolean(u1Turn) && u1Turn.entries.some((e) => e.payload && e.payload.id === 'late')
    && Boolean(u2Turn) && !u2Turn.entries.some((e) => e.payload && e.payload.id === 'late'));
}

// ---------------------------------------------------------------------------
// P2-7: late thinking for a terminal task keeps its taskId and does not revive
// ---------------------------------------------------------------------------
{
  let state = applyPatch({}, registerRun({}, 'tlate', 'ulate', T0));
  state = applyPatch(state, applyPhaseEvent(state, { taskId: 'tlate', phase: 'done', final: true }, T0 + 10));
  const patch = applyThinkingItem(state, {
    thoughtId: 'late-thought', taskId: 'tlate', kind: 'thinking', text: 'late thought', stream: 'snapshot', ts: T0 + 20, seq: 2,
  }, T0 + 20);
  const thinking = patch.thinking || [];
  const run = (patch.taskRuns || state.taskRuns).tlate;
  check('P2-7 late thinking: keeps the terminal taskId and never revives the run',
    thinking.some((item) => item.thoughtId === 'late-thought' && item.taskId === 'tlate')
    && run.terminal === true && run.outcome === 'done');
}

// ---------------------------------------------------------------------------
// P2-10: buildTurns, orphan turns, no guessed ownership
// ---------------------------------------------------------------------------
{
  const messages = [
    { id: 'u1', role: 'user', text: 'q1', ts: T0 + 1000, seq: 1 },
    { id: 'a1', role: 'agent', text: 'a1', taskId: 't1', ts: T0 + 1300, seq: 3 },
    { id: 'u2', role: 'user', text: 'q2', ts: T0 + 2000, seq: 5 },
    { id: 'a2', role: 'agent', text: 'a2', taskId: 't2', ts: T0 + 2300, seq: 7 },
    { id: 'u3', role: 'user', text: 'q3', ts: T0 + 3000, seq: 9 },
  ];
  const state = {
    messages,
    taskRuns: {
      t1: { taskId: 't1', userMessageId: 'u1', terminal: true, outcome: 'done', status: 'done', startedAt: T0 + 1100, finishedAt: T0 + 1500, lastEventAt: T0 + 1500, errorCode: '', errorText: '' },
      t2: { taskId: 't2', userMessageId: 'u2', terminal: false, outcome: null, status: 'running', startedAt: T0 + 2100, finishedAt: null, lastEventAt: T0 + 2300, errorCode: '', errorText: '' },
      t3: { taskId: 't3', userMessageId: '', terminal: false, outcome: null, status: 'running', startedAt: T0 + 3100, finishedAt: null, lastEventAt: T0 + 3300, errorCode: '', errorText: '' },
    },
    taskTurns: { t1: 'u1', t2: 'u2' },
    steps: [
      { taskId: 't1', stepId: 's1', title: '步骤一', seq: 2 },
      { taskId: 't3', stepId: 's3', title: '步骤三', seq: 10 },
    ],
    thinking: [
      { taskId: 't3', thoughtId: 'th3', text: '思考三', seq: 11 },
    ],
    approvals: [],
  };
  const turns = buildTurns(state);
  const u1Turn = turns.find((t) => t.userMessageId === 'u1');
  const u2Turn = turns.find((t) => t.userMessageId === 'u2');
  const u3Turn = turns.find((t) => t.userMessageId === 'u3');
  const orphan = turns.find((t) => t.key === 'task:t3');
  check('buildTurns: one turn per user message plus one orphan turn',
    turns.length === 4 && Boolean(u1Turn) && Boolean(u2Turn) && Boolean(u3Turn) && Boolean(orphan));
  check('buildTurns: attempts map to their owning turn',
    u1Turn.taskIds.includes('t1') && u2Turn.taskIds.includes('t2')
    && orphan.taskIds.includes('t3') && !u2Turn.taskIds.includes('t3'));
  check('buildTurns: turn status/outcome follows the latest attempt',
    u1Turn.status === 'done' && u1Turn.outcome === 'done'
    && u2Turn.status === 'running' && u2Turn.terminal === undefined);
  check('buildTurns: unowned task keeps userMessageId "" (no fallback to old user)',
    orphan.userMessageId === '' && orphan.userMessage === null && orphan.key === 'task:t3');
  check('buildTurns: unowned task entries stay in its own orphan turn',
    orphan.entries.some((e) => e.kind === 'step' && e.payload.stepId === 's3')
    && orphan.entries.some((e) => e.kind === 'think' && e.payload.thoughtId === 'th3')
    && u2Turn.entries.every((e) => e.taskId !== 't3')
    && u3Turn.entries.length === 0);
  check('buildTurns: entries are sorted by seq within a turn',
    u1Turn.entries.map((e) => e.seq).join(',') === '2,3');
  check('buildTurns: terminal turn has duration; running turn has no finish',
    u1Turn.finishedAt === T0 + 1500 && u1Turn.durationMs === 500 && u2Turn.finishedAt === null);
}

// ---------------------------------------------------------------------------
// applyServerTasks: terminal server task + absent local run convergence
// ---------------------------------------------------------------------------
{
  const state = {
    messages: [],
    taskRuns: {
      done: { taskId: 'done', userMessageId: '', terminal: false, outcome: null, status: 'running', startedAt: T0, finishedAt: null, lastEventAt: T0 },
      gone: { taskId: 'gone', userMessageId: '', terminal: false, outcome: null, status: 'running', startedAt: T0, finishedAt: null, lastEventAt: T0 },
    },
    taskTurns: {},
  };
  const patch = applyServerTasks(state, [
    { taskId: 'done', status: 'done', createdAt: iso(T0), finishedAt: iso(T0 + 500) },
  ], T0 + 600);
  const runs = patch.taskRuns;
  check('applyServerTasks: terminal server task becomes a terminal done run',
    runs.done.terminal === true && runs.done.outcome === 'done' && runs.done.finishedAt === T0 + 500);
  check('applyServerTasks: absent local live run converges to failed TASK_STATE_UNAVAILABLE',
    runs.gone.terminal === true
    && runs.gone.outcome === 'failed'
    && runs.gone.errorCode === 'TASK_STATE_UNAVAILABLE');
}

// ---------------------------------------------------------------------------
// groupState: cancelling is still "running" for the trailing group
// ---------------------------------------------------------------------------
{
  const run = { terminal: false, status: 'cancelling', outcome: null };
  check('groupState: cancelling trailing group renders as running',
    groupState({ isTrailingOfTask: true, closed: false }, run) === 'running');
}

const failed = results.filter((r) => !r.ok);
console.log(`\nv70 timeline test: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
