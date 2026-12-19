/* ==========================================================================
   MioAgent — per-user conversation workspace.
   One always-present main conversation + user-created, deletable sub
   conversations. Every conversation has its own local snapshot (messages,
   tasks, steps, thinking, approvals, activity) keyed by conversationId, so
   switching conversations swaps the whole UI state. localStorage only.
   Tokens, cookies and browser content are never persisted here.
   ========================================================================== */

import {
  sanitizeText,
  sanitizeInline,
  sanitizeId,
  sanitizeRole,
  sanitizeStepStatus,
  sanitizeLevel,
  normalizeTimestamp,
} from '../utils/sanitize.js';

const WORKSPACE_KEY = 'mioagent.workspace.v1';
const MAX_CONVERSATIONS = 24;

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function localId(prefix) {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    /* ignore */
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function readRoot() {
  const store = storage();
  if (!store) return { version: 1, users: {}, states: {} };
  let parsed = null;
  try {
    parsed = JSON.parse(store.getItem(WORKSPACE_KEY) || 'null');
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object') parsed = {};
  const users = parsed.users && typeof parsed.users === 'object' ? parsed.users : {};
  const states = parsed.states && typeof parsed.states === 'object' ? parsed.states : {};
  return { version: 1, users, states };
}

let lastStorageErrorAt = 0;
/**
 * v63 (P1-9): a full/unavailable localStorage used to fail silently and the
 * newest conversation was lost on refresh with no hint. Notify the app so it
 * can show a visible warning (throttled; reads still never throw).
 */
function notifyStorageError(error) {
  const now = Date.now();
  if (now - lastStorageErrorAt < 15000) return;
  lastStorageErrorAt = now;
  try {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    const quota = Boolean(error && (
      error.name === 'QuotaExceededError'
      || error.name === 'NS_ERROR_DOM_QUOTA_REACHED'
      || error.code === 22
      || error.code === 1014
    ));
    const detail = {
      operation: 'workspace-save',
      quota,
      message: String((error && error.message) || ''),
    };
    if (typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('mioagent:storage-error', { detail }));
    }
  } catch {
    /* notification must never break persistence */
  }
}

function writeRoot(root) {
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(
      WORKSPACE_KEY,
      JSON.stringify({
        version: 1,
        users: root.users,
        states: root.states,
      }),
    );
    return true;
  } catch (error) {
    notifyStorageError(error);
    return false;
  }
}

function normalizeConversation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeId(raw.id);
  if (!id) return null;
  const kind = raw.kind === 'main' ? 'main' : 'sub';
  const createdAt = normalizeTimestamp(raw.createdAt, Date.now());
  return {
    id,
    kind,
    title: sanitizeInline(raw.title, 80) || (kind === 'main' ? '主会话' : '新会话'),
    createdAt,
    updatedAt: normalizeTimestamp(raw.updatedAt, createdAt),
  };
}

/** Guarantee exactly one main conversation. */
function normalizeWorkspace(raw) {
  const list = (Array.isArray(raw && raw.conversations) ? raw.conversations : [])
    .map(normalizeConversation)
    .filter(Boolean);
  const seen = new Set();
  const conversations = [];
  let main = null;
  for (const item of list) {
    if (seen.has(item.id)) continue;
    if (item.kind === 'main') {
      if (main) continue;
      main = item;
    }
    seen.add(item.id);
    conversations.push(item);
  }
  if (!main) {
    main = {
      id: localId('main'),
      kind: 'main',
      title: '主会话',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    conversations.unshift(main);
  } else {
    conversations.splice(conversations.indexOf(main), 1);
    conversations.unshift(main);
  }
  // Keep main + the newest sub conversations.
  const subs = conversations
    .filter((item) => item.kind !== 'main')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CONVERSATIONS - 1);
  // v3.5: migrate legacy Traditional-Chinese default titles saved in old workspaces.
  const legacyTitles = { '主會話': '主会话', '新會話': '新会话', '子會話': '子会话' };
  for (const item of [main, ...subs]) {
    if (item && typeof item.title === 'string' && legacyTitles[item.title]) item.title = legacyTitles[item.title];
  }
  const trimmed = [main, ...subs];
  const activeId =
    raw && typeof raw.activeId === 'string' && trimmed.some((item) => item.id === raw.activeId)
      ? raw.activeId
      : main.id;
  return { activeId, conversations: trimmed };
}

export function loadWorkspace(userId) {
  const key = String(userId || 'default');
  const root = readRoot();
  const normalized = normalizeWorkspace(root.users[key]);
  root.users[key] = normalized;
  writeRoot(root);
  return normalized;
}

/** Every user id that already has a stored conversation workspace. */
export function listWorkspaceUserIds() {
  const root = readRoot();
  return Object.keys(root.users).filter((id) => Boolean(id) && id !== 'default');
}

export function saveWorkspace(userId, workspace) {
  const key = String(userId || 'default');
  const root = readRoot();
  // Only snapshots that belonged to THIS user's workspace and were removed by
  // this write may be pruned. Other users' snapshots share the same storage
  // root and must survive (multi-user isolation).
  const previous = root.users[key] && Array.isArray(root.users[key].conversations)
    ? root.users[key].conversations.map((item) => (item && item.id ? String(item.id) : ''))
    : [];
  root.users[key] = normalizeWorkspace(workspace);
  const known = new Set(root.users[key].conversations.map((item) => item.id));
  for (const stateId of previous) {
    if (stateId && !known.has(stateId)) delete root.states[stateId];
  }
  return writeRoot(root);
}

// ---------------------------------------------------------------------------
// Conversation snapshots
// ---------------------------------------------------------------------------

function normalizeMessage(raw, counter) {
  if (!raw || typeof raw !== 'object') return null;
  const text = sanitizeText(raw.text, 12000);
  if (!text) return null;
  const role = sanitizeRole(raw.role);
  const kind = raw.kind === 'preview' || raw.kind === 'error' ? raw.kind : undefined;
  const messageId = sanitizeId(raw.messageId, 180);
  const suggestions = Array.isArray(raw.suggestions)
    ? raw.suggestions.map((item) => sanitizeInline(item, 160)).filter(Boolean).slice(0, 6)
    : [];
  const taskId = sanitizeId(raw.taskId, 120);
  const stream = raw.stream === 'snapshot' ? 'snapshot' : (raw.stream === 'stream' ? 'stream' : undefined);
  // v65: preserve the v64 retry linkage across reloads/snapshots.
  const retryOf = sanitizeId(raw.retryOf, 120);
  const retryAttempt = Number.isInteger(raw.retryAttempt) && raw.retryAttempt > 0
    ? Math.min(raw.retryAttempt, 1000)
    : 0;
  return {
    id: sanitizeId(raw.id) || localId('m'),
    ...(messageId ? { messageId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(stream ? { stream } : {}),
    ...(retryOf ? { retryOf } : {}),
    ...(retryAttempt ? { retryAttempt } : {}),
    role,
    text,
    ts: normalizeTimestamp(raw.ts, Date.now()),
    seq: Number.isInteger(raw.seq) ? raw.seq : counter.next++,
    ...(kind ? { kind } : {}),
    ...(role === 'agent' && suggestions.length ? { suggestions } : {}),
  };
}

function normalizeTask(raw, counter) {
  if (!raw || typeof raw !== 'object') return null;
  const taskId = sanitizeId(raw.taskId);
  if (!taskId) return null;
  // v65: retry linkage lives on the task/run snapshot too (v64-retry).
  const retryOf = sanitizeId(raw.retryOf, 120);
  const retryAttempt = Number.isInteger(raw.retryAttempt) && raw.retryAttempt > 0
    ? Math.min(raw.retryAttempt, 1000)
    : 0;
  return {
    taskId,
    title: sanitizeInline(raw.title, 160) || '任务',
    status: sanitizeInline(raw.status, 40) || 'queued',
    createdAt: normalizeTimestamp(raw.createdAt, Date.now()),
    seq: Number.isInteger(raw.seq) ? raw.seq : counter.next++,
    ...(retryOf ? { retryOf } : {}),
    ...(retryAttempt ? { retryAttempt } : {}),
  };
}

function normalizeStep(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const taskId = sanitizeId(raw.taskId);
  const stepId = sanitizeId(raw.stepId);
  if (!taskId || !stepId) return null;
  return {
    taskId,
    stepId,
    title: sanitizeText(raw.title, 300) || '步骤',
    tool: sanitizeText(raw.tool, 300),
    status: sanitizeStepStatus(raw.status),
    inputDetail: sanitizeText(raw.inputDetail, 4000),
    resultDetail: sanitizeText(raw.resultDetail, 4000),
    detail: sanitizeText(raw.detail, 4000),
    finished: raw.finished === true,
    // v63 (P1-2): keep the step timing/interruption fields so reload/switch
    // does not lose when a step started/ended or that it was interrupted.
    startedAt: normalizeTimestamp(raw.startedAt, 0),
    finishedAt: raw.finishedAt ? normalizeTimestamp(raw.finishedAt, 0) : null,
    interrupted: raw.interrupted === true,
    ts: normalizeTimestamp(raw.ts, Date.now()),
    seq: Number.isInteger(raw.seq) ? raw.seq : counter.next++,
  };
}

function normalizeThinking(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = sanitizeText(raw.text, 12000);
  if (!text) return null;
  return {
    thoughtId: sanitizeId(raw.thoughtId, 180) || localId('think'),
    kind: sanitizeInline(raw.kind, 40) || 'thinking',
    text,
    // v63 (P1-2): the owning task keeps its reasoning attached to the right
    // turn after a refresh.
    taskId: sanitizeId(raw.taskId, 200) || '',
    stream: raw.stream === 'delta' ? 'delta' : 'snapshot',
    ts: normalizeTimestamp(raw.ts, Date.now()),
    seq: Number.isInteger(raw.seq) ? raw.seq : 0,
  };
}

function normalizeApproval(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const approvalId = sanitizeId(raw.approvalId);
  if (!approvalId) return null;
  const statuses = ['pending', 'submitting', 'approved', 'denied', 'stale'];
  return {
    approvalId,
    taskId: sanitizeId(raw.taskId) || null,
    risk: raw.risk === 'L2' ? 'L2' : 'L1',
    action: sanitizeInline(raw.action, 300) || '敏感操作',
    summary: sanitizeText(raw.summary, 2000) || '需要确认的操作',
    url: '',
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : '',
    status: statuses.includes(raw.status) ? raw.status : 'pending',
    takeover: 'idle',
    takeoverError: '',
    error: '',
    receivedAt: normalizeTimestamp(raw.receivedAt, Date.now()),
    decidedAt: Number.isFinite(Number(raw.decidedAt)) ? Number(raw.decidedAt) : undefined,
    decision: raw.decision === 'approve' || raw.decision === 'deny' ? raw.decision : undefined,
    scope: raw.scope === 'task' ? 'task' : raw.scope === 'once' ? 'once' : undefined,
    seq: Number.isInteger(raw.seq) ? raw.seq : 0,
  };
}

function normalizeActivity(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const message = sanitizeText(raw.message, 1200);
  if (!message) return null;
  const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : null;
  return {
    id: sanitizeId(raw.id) || localId('act'),
    level: sanitizeLevel(raw.level),
    message,
    source: sanitizeInline(raw.source, 40) || 'client',
    meta,
    ts: normalizeTimestamp(raw.ts, Date.now()),
  };
}

function bump(counter, item) {
  if (item && Number.isInteger(item.seq) && item.seq > counter.max) counter.max = item.seq;
}

/** v60: timeline run state (per task) so it survives page reload. */
function normalizeTaskRuns(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw).slice(0, 200)) {
    if (!value || typeof value !== 'object') continue;
    const taskId = sanitizeId(value.taskId || key);
    if (!taskId) continue;
    // v65: retain the retry marker on the run so "第 N 次尝试" survives reload.
    const retryOf = sanitizeId(value.retryOf, 120);
    const retryAttempt = Number.isInteger(value.retryAttempt) && value.retryAttempt > 0
      ? Math.min(value.retryAttempt, 1000)
      : 0;
    out[taskId] = {
      taskId,
      userMessageId: sanitizeId(value.userMessageId) || '',
      status: sanitizeInline(value.status, 40) || 'queued',
      outcome: value.outcome ? sanitizeInline(value.outcome, 40) : null,
      label: sanitizeInline(value.label, 120) || '',
      // v63 (P1-2): missing times stay unknown (0/null); never invent a
      // "now" that would make an old snapshot look freshly started.
      startedAt: normalizeTimestamp(value.startedAt, 0),
      finishedAt: value.finishedAt ? normalizeTimestamp(value.finishedAt, 0) : null,
      lastEventAt: normalizeTimestamp(value.lastEventAt, 0),
      terminal: value.terminal === true,
      errorCode: sanitizeInline(value.errorCode, 80) || '',
      errorText: sanitizeText(value.errorText, 500) || '',
      currentStepId: sanitizeId(value.currentStepId) || '',
      ...(retryOf ? { retryOf } : {}),
      ...(retryAttempt ? { retryAttempt } : {}),
    };
  }
  return out;
}

function normalizeTaskTurns(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw).slice(0, 200)) {
    const id = sanitizeId(key);
    if (!id || value === null || value === undefined) continue;
    out[id] = sanitizeId(value) || sanitizeInline(value, 200) || '';
  }
  return out;
}

export function normalizeConversationState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const counter = { next: 1, max: 0 };
  for (const item of Array.isArray(source.messages) ? source.messages : []) bump(counter, item);
  for (const item of Array.isArray(source.tasks) ? source.tasks : []) bump(counter, item);
  for (const item of Array.isArray(source.steps) ? source.steps : []) bump(counter, item);
  for (const item of Array.isArray(source.thinking) ? source.thinking : []) bump(counter, item);
  for (const item of Array.isArray(source.approvals) ? source.approvals : []) bump(counter, item);

  const messages = (Array.isArray(source.messages) ? source.messages : [])
    .map((item) => normalizeMessage(item, counter))
    .filter(Boolean)
    .slice(-200);
  const tasks = (Array.isArray(source.tasks) ? source.tasks : [])
    .map((item) => normalizeTask(item, counter))
    .filter(Boolean)
    .slice(-30);
  const steps = (Array.isArray(source.steps) ? source.steps : [])
    .filter((item) => item && typeof item === 'object')
    .slice(-300)
    .map(normalizeStep)
    .filter(Boolean);
  const thinking = (Array.isArray(source.thinking) ? source.thinking : [])
    .slice(-120)
    .map(normalizeThinking)
    .filter(Boolean)
    .map((item) => {
      if (!item.seq) item.seq = counter.next++;
      return item;
    });
  const approvals = (Array.isArray(source.approvals) ? source.approvals : [])
    .slice(-60)
    .map(normalizeApproval)
    .filter(Boolean)
    .map((item) => {
      if (!item.seq) item.seq = counter.next++;
      if (item.status === 'submitting') item.status = 'pending';
      return item;
    });
  const activity = (Array.isArray(source.activity) ? source.activity : [])
    .slice(-160)
    .map(normalizeActivity)
    .filter(Boolean);

  return {
    title: sanitizeInline(source.title, 80) || '新会话',
    messages,
    tasks,
    steps,
    thinking,
    approvals,
    activity,
    activeCaseId: sanitizeId(source.activeCaseId) || null,
    createdAt: normalizeTimestamp(source.createdAt, Date.now()),
    updatedAt: normalizeTimestamp(source.updatedAt, Date.now()),
    maxSeq: counter.max,
    taskRuns: normalizeTaskRuns(source.taskRuns),
    taskTurns: normalizeTaskTurns(source.taskTurns),
  };
}

export function loadConversationState(conversationId) {
  const id = sanitizeId(conversationId);
  if (!id) return null;
  const root = readRoot();
  const raw = root.states[id];
  if (!raw || typeof raw !== 'object') return null;
  return normalizeConversationState(raw);
}

export function saveConversationState(conversationId, snapshot) {
  const id = sanitizeId(conversationId);
  if (!id) return false;
  const root = readRoot();
  root.states[id] = normalizeConversationState(snapshot);
  return writeRoot(root);
}

export function deleteConversationState(conversationId) {
  const id = sanitizeId(conversationId);
  if (!id) return false;
  const root = readRoot();
  if (!(id in root.states)) return false;
  delete root.states[id];
  return writeRoot(root);
}

/** A fresh empty snapshot for a brand-new sub conversation. */
export function emptyConversationState({ title = '新会话', createdAt = Date.now() } = {}) {
  return {
    title,
    messages: [],
    tasks: [],
    steps: [],
    thinking: [],
    approvals: [],
    activity: [],
    activeCaseId: null,
    createdAt,
    updatedAt: createdAt,
    maxSeq: 0,
    taskRuns: {},
    taskTurns: {},
  };
}

/** Remove one user's whole local workspace (used by "delete account"). */
export function deleteUserWorkspace(userId) {
  const key = String(userId || 'default');
  const root = readRoot();
  const workspace = root.users[key];
  if (workspace && Array.isArray(workspace.conversations)) {
    for (const conversation of workspace.conversations) {
      if (conversation && typeof conversation.id === 'string') {
        delete root.states[conversation.id];
      }
    }
  }
  delete root.users[key];
  return writeRoot(root);
}
