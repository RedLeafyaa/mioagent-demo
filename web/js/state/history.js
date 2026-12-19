/* ==========================================================================
   MioAgent — legacy local-only conversation history (read-only migration input)
   Only text snapshots are stored. Tokens, cookies and browser content never are.
   v71: the old write path (saveHistory) and the unused prefs helpers were
   removed; v68 already made this module migration-only.
   ========================================================================== */

import {
  sanitizeText,
  sanitizeInline,
  sanitizeId,
  sanitizeRole,
  sanitizeStepStatus,
  normalizeTimestamp,
} from '../utils/sanitize.js';
import { LIMITS } from './limits.js';
import { localId } from './ids.js';

// v68 (P2-10): legacy history is READ-ONLY migration input now. The app no
// longer writes it; after importing it into per-conversation snapshots the key
// is removed (see clearLegacyHistory + migrateLegacyHistory in app.js).
// v73: the key is private to this migration module; nothing imports it.
const HISTORY_KEY = 'muse.mirror.history.v1';
const MAX_HISTORY = LIMITS.legacyHistoryItems;

function storageAvailable() {
  try {
    const probe = '__muse_probe__';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

function normalizeMessage(raw, counter) {
  if (!raw || typeof raw !== 'object') return null;
  const role = sanitizeRole(raw.role);
  const text = sanitizeText(raw.text, 12000);
  if (!text) return null;
  const kind =
    raw.kind === 'preview' || raw.kind === 'error' ? raw.kind : undefined;
  const seq = Number.isInteger(raw.seq) ? raw.seq : counter.next++;
  const ts = normalizeTimestamp(raw.ts, Date.now());
  return {
    id: sanitizeId(raw.id) || localId('m'),
    role,
    text,
    ts,
    seq,
    ...(kind ? { kind } : {}),
  };
}

function normalizeTask(raw, counter) {
  if (!raw || typeof raw !== 'object') return null;
  const taskId = sanitizeId(raw.taskId);
  if (!taskId) return null;
  // v73: only fields consumed by migrateLegacyHistory() ->
  // normalizeConversationState() are kept. The old mode/preview/demo/caseId
  // fields were always dropped by that normalizer (history is migration-only).
  return {
    taskId,
    title: sanitizeInline(raw.title, 160) || '历史任务',
    createdAt: normalizeTimestamp(raw.createdAt, Date.now()),
    seq: Number.isInteger(raw.seq) ? raw.seq : counter.next++,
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
    status: sanitizeStepStatus(raw.status),
    detail: sanitizeText(raw.detail, 2000),
    // v73: `preview` was dropped by normalizeConversationState().
    ts: normalizeTimestamp(raw.ts, Date.now()),
  };
}

function normalizeHistoryItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const messagesRaw = Array.isArray(raw.messages) ? raw.messages : [];
  const tasksRaw = Array.isArray(raw.tasks) ? raw.tasks : [];
  const stepsRaw = Array.isArray(raw.steps) ? raw.steps : [];

  const counter = { next: 1 };
  for (const item of [...messagesRaw, ...tasksRaw]) {
    if (item && Number.isInteger(item.seq) && item.seq >= counter.next) {
      counter.next = item.seq + 1;
    }
  }

  const messages = messagesRaw
    .map((item) => normalizeMessage(item, counter))
    .filter(Boolean)
    .slice(-LIMITS.messages);
  const tasks = tasksRaw
    .map((item) => normalizeTask(item, counter))
    .filter(Boolean)
    .slice(-LIMITS.tasks);
  const steps = stepsRaw.map(normalizeStep).filter(Boolean).slice(-LIMITS.steps);

  if (!messages.length) return null;
  const title =
    sanitizeInline(raw.title, 80) ||
    messages.find((message) => message.role === 'user')?.text.slice(0, 40) ||
    '历史对话';

  return {
    id: sanitizeId(raw.id) || localId('conv'),
    title,
    // v73: `caseId` was dropped by normalizeConversationState() (migration
    // imports messages/tasks/steps only; the active case is not preserved).
    createdAt: normalizeTimestamp(raw.createdAt, Date.now()),
    updatedAt: normalizeTimestamp(raw.updatedAt, Date.now()),
    messages,
    tasks,
    steps,
  };
}

export function loadHistory() {
  if (!storageAvailable()) {
    // v73: the unused `storage: 'unavailable'|'ok'` field was removed; the
    // only consumer (app.js) reads items + maxSeq.
    return { items: [], maxSeq: 0 };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(window.localStorage.getItem(HISTORY_KEY) || '[]');
  } catch {
    parsed = [];
  }
  if (!Array.isArray(parsed)) parsed = [];
  const items = parsed
    .map(normalizeHistoryItem)
    .filter(Boolean)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_HISTORY);

  let maxSeq = 0;
  for (const item of items) {
    for (const message of item.messages) {
      if (Number.isInteger(message.seq) && message.seq > maxSeq) maxSeq = message.seq;
    }
    for (const task of item.tasks) {
      if (Number.isInteger(task.seq) && task.seq > maxSeq) maxSeq = task.seq;
    }
  }
  return { items, maxSeq };
}

/**
 * v68 (P2-10): delete the legacy history key after a successful migration so
 * the same content is never stored twice (and never written again).
 */
export function clearLegacyHistory() {
  try {
    if (window.localStorage.getItem(HISTORY_KEY) === null) return false;
    window.localStorage.removeItem(HISTORY_KEY);
    return true;
  } catch {
    return false;
  }
}
