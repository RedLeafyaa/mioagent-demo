/* ==========================================================================
   MioAgent — local-only conversation history & UI preferences
   Only text snapshots are stored. Tokens, cookies and browser content never are.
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

// v68 (P2-10): legacy history is READ-ONLY migration input now. The app no
// longer writes it; after importing it into per-conversation snapshots the key
// is removed (see clearLegacyHistory + migrateLegacyHistory in app.js).
export const HISTORY_KEY = 'muse.mirror.history.v1';
const PREFS_KEY = 'muse.mirror.prefs.v1';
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
  return {
    taskId,
    title: sanitizeInline(raw.title, 160) || '历史任务',
    mode: raw.mode === 'preview' ? 'preview' : 'docker',
    preview: raw.preview === true,
    demo: raw.demo === true,
    caseId: sanitizeId(raw.caseId) || null,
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
    preview: raw.preview === true,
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
    caseId: sanitizeId(raw.caseId) || null,
    createdAt: normalizeTimestamp(raw.createdAt, Date.now()),
    updatedAt: normalizeTimestamp(raw.updatedAt, Date.now()),
    messages,
    tasks,
    steps,
  };
}

export function loadHistory() {
  if (!storageAvailable()) {
    return { items: [], storage: 'unavailable', maxSeq: 0 };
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
  return { items, storage: 'ok', maxSeq };
}

export function saveHistory(items) {
  try {
    const trimmed = (Array.isArray(items) ? items : [])
      .slice(0, MAX_HISTORY)
      .map((item) => ({
        id: item.id,
        title: sanitizeInline(item.title, 80),
        caseId: item.caseId || null,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        messages: (item.messages || []).slice(-LIMITS.messages).map((message) => ({
          id: message.id,
          role: message.role,
          text: sanitizeText(message.text, 12000),
          ts: message.ts,
          seq: message.seq,
          ...(message.kind ? { kind: message.kind } : {}),
        })),
        tasks: (item.tasks || []).slice(-LIMITS.tasks).map((task) => ({
          taskId: task.taskId,
          title: task.title,
          mode: task.mode,
          preview: task.preview === true,
          demo: task.demo === true,
          caseId: task.caseId || null,
          createdAt: task.createdAt,
          seq: task.seq,
        })),
        steps: (item.steps || []).slice(-LIMITS.steps).map((step) => ({
          taskId: step.taskId,
          stepId: step.stepId,
          title: step.title,
          status: step.status,
          detail: step.detail,
          preview: step.preview === true,
          ts: step.ts,
        })),
      }));
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(trimmed));
    return true;
  } catch {
    return false;
  }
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

export function loadPrefs() {
  const defaults = {
    rightWidthPx: null,
    viewportCollapsed: false,
    sidebarCollapsed: false,
  };
  try {
    const parsed = JSON.parse(window.localStorage.getItem(PREFS_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object') return defaults;
    return {
      rightWidthPx:
        typeof parsed.rightWidthPx === 'number' && Number.isFinite(parsed.rightWidthPx)
          ? parsed.rightWidthPx
          : null,
      viewportCollapsed: parsed.viewportCollapsed === true,
      sidebarCollapsed: parsed.sidebarCollapsed === true,
    };
  } catch {
    return defaults;
  }
}

export function savePrefs(prefs) {
  try {
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        rightWidthPx: prefs.rightWidthPx,
        viewportCollapsed: prefs.viewportCollapsed === true,
        sidebarCollapsed: prefs.sidebarCollapsed === true,
      }),
    );
    return true;
  } catch {
    return false;
  }
}
