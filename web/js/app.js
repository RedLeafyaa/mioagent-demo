/* ==========================================================================
   MioAgent v2 — application orchestrator
   Bright Meta MioAgent UI, real gateway/WS wiring. No default demo mode.
   ========================================================================== */

import { createStore, upsertByKey } from './state/store.js';
import {
  createApiClient,
  ApiError,
  describeApiError,
  apiErrorMeta,
  emitSandboxEvent,
} from './net/api-client.js';
import { MirrorSocket } from './net/ws-client.js';
import { createIdentity } from './state/identity.js';
import { createDesktopRail } from './components/desktop-rail.js';
import { createMuseHeader } from './components/muse-header.js';
import { createWelcomeView } from './components/welcome-view.js';
import {
  createChatStream,
  performRetryRun,
  resolveRetryTarget,
} from './components/chat-stream.js';
import { createComposer } from './components/composer.js';
import { createContextLens } from './components/context-lens.js';
import { createBrowserCard } from './components/browser-viewport.js';
// v61: approval-card recovery helpers (pull fallback when a WS broadcast is missed).
import {
  mountPendingSandboxRequests,
  prunePendingSandboxCards,
  releasePendingSandboxCards,
} from './components/sandbox-card.js';
import { createActivityPage } from './components/activity-page.js';
// v103 — realtime subagent events from the control WS drive open task-detail
// and inline task-trace views (debounced silent trace refresh).
import { publishSubagentEvent, closeAllTaskDetailDialogs } from './components/task-detail.js';
// v99 — sidebar Docs tab (5th activity segment) + body-level viewer/editor.
import { attachDocsTab } from './components/docs-panel.js';
import { destroyDocsViewer, isDocsViewerOpen } from './components/docs-viewer.js';
import { createDrawer } from './components/drawer.js';
import { createSearchPalette } from './components/search-palette.js';
import { createSkillsPage } from './components/skills-page.js';
import { createScheduledPage } from './components/scheduled-page.js';
import { createLibraryPage } from './components/library-page.js';
import { createConnectorsPage } from './components/connectors-page.js';
import { createGoalsPage } from './components/goals-page.js';
import { createIdeasPage } from './components/ideas-page.js';
// v3.7 — usage / identity / inbox pages.
import { createUsagePage } from './components/usage-page.js';
import { createIdentityPage } from './components/identity-page.js';
// v103 — persona (SOUL.md) overlay editor; closed on locale remount / user switch.
import { closeSoulEditor, isSoulEditorOpen } from './components/soul-editor.js';
import { createInboxPage } from './components/inbox-page.js';
import { createSheet } from './components/sheet.js';
import { createConfirmDialog } from './components/confirm-dialog.js';
import { el, uid, shortId, clamp, debounce, svgIcon, shortAccountName } from './utils/dom.js';
import {
  sanitizeText,
  sanitizeInline,
  sanitizeId,
  sanitizeToken,
  sanitizeLevel,
  sanitizeRole,
  sanitizeStepStatus,
  sanitizeOwner,
  normalizeTimestamp,
  normalizeQuality,
  validateNavigateUrl,
  firstGrapheme,
} from './utils/sanitize.js';
import { loadHistory, clearLegacyHistory } from './state/history.js';
import {
  loadWorkspace,
  saveWorkspace,
  loadConversationState,
  saveConversationState,
  deleteConversationState,
  emptyConversationState,
  listWorkspaceUserIds,
  deleteUserWorkspace,
  migrateLegacyHistory,
} from './state/conversations.js';
import { LIMITS } from './state/limits.js';
// v60 — timeline data layer (per-task runs / turn ownership; DOM-free pure
// helpers shared with chat-stream.js and the Node tests).
import {
  registerRun,
  applyPhaseEvent,
  applyErrorEvent,
  applyStepEvent,
  applyServerTasks,
  applyThinkingItem,
  normalizeThinkingItem,
  beginCancel,
  rollbackCancel,
  cancelRun,
  touchRun,
  seqForTaskTurn,
  phaseTargetsActive,
  errorTargetsTerminalTask,
  upsertStep,
  AGENT_RUNNING_PHASES,
  RUN_ACTIVE_STATUSES,
  messageMatchesAgentKey,
  messageGroupId as sharedMessageGroupId,
  isAgentRunningPhase,
  displayStatusForRun,
} from './state/timeline.js';
// v63 — server-event dedupe (pure, testable): key includes taskId + full-payload
// hash, normalizes ISO timestamps, and never collapses sandbox.ready updates.
import { createServerEventDeduper } from './state/dedup.js';
// v76 — bilingual UI (zh / en) with a settings-page language switch.
import { t, getLocale, setLocale, onLocaleChange, localizeAccountName } from './i18n.js';

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------
const dom = {
  app: document.getElementById('app'),
  viewRoot: document.getElementById('view-root'),
  header: document.getElementById('header-slot'),
  chatView: document.getElementById('chat-view'),
  chatScroll: document.getElementById('chat-scroll'),
  welcome: document.getElementById('welcome-slot'),
  stream: document.getElementById('stream-slot'),
  browserSlot: document.getElementById('browser-slot'),
  desktopRail: document.getElementById('desktop-rail'),
  desktopActivity: document.getElementById('desktop-activity'),
  composer: document.getElementById('composer-slot'),
  activity: document.getElementById('activity-slot'),
  drawer: document.getElementById('drawer-slot'),
  sheet: document.getElementById('sheet-slot'),
  dialog: document.getElementById('dialog-slot'),
  boot: document.getElementById('boot-screen'),
  toast: document.getElementById('toast-region'),
};

if (!dom.app || !dom.chatView) {
  throw new Error('MioAgent 页面结构缺少必要节点。');
}

// v74 — dimmed mask behind the narrow-screen right-panel drawer. Clicking it
// closes the drawer; it is display:none on the >=1100 push layout.
const workspaceRoot = document.getElementById('workspace');
const activityBackdrop = el('div', {
  class: 'v74-activity-backdrop',
  attrs: { 'aria-hidden': 'true' },
});
if (workspaceRoot) {
  activityBackdrop.addEventListener('click', () => closeActivity());
  workspaceRoot.append(activityBackdrop);
}

// v3.0: always use the real gateway. No mock/demo backend path exists.
const demo = false;

const historyLoaded = loadHistory();
let seqCounter = Math.max(1, historyLoaded.maxSeq + 1);
const QUALITY_VALUE = { low: 35, normal: 70, high: 90 };

function nextSeq() {
  return seqCounter++;
}

function localGet(key, fallback = '') {
  try {
    return window.localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function localSet(key, value) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    /* ignore */
  }
}

/** v76 — localized short account label (utils/dom.js keeps the zh prefix). */
function accountLabel(userId) {
  return localizeAccountName(shortAccountName(userId));
}

// ---------------------------------------------------------------------------
// v65 (FLOW-REVIEW P0-1) — per-conversation "本次上下文" switches.
// The context-lens owns the toggle UI and persists this same localStorage key;
// app.js mirrors it into ui.contextOverrides so sendPrompt can attach it to
// createTask. Only `false` entries are stored (absent = enabled).
// ---------------------------------------------------------------------------
const CONTEXT_OVERRIDES_PREFIX = 'mioagent.contextLens.overrides.v1';
const CONTEXT_OVERRIDE_KEYS = Object.freeze([
  'compaction',
  'identity',
  'memory',
  'instructions',
  'skills',
  'knowledge',
  'goals',
  'notes',
  'preferences',
  'attachments',
]);

function contextOverridesStorageKey(conversationId) {
  return `${CONTEXT_OVERRIDES_PREFIX}:${conversationId || 'default'}`;
}

function normalizeContextOverrideFlags(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of CONTEXT_OVERRIDE_KEYS) {
    if (source[key] === false) out[key] = false;
  }
  return out;
}

// The createTask wire shape is explicit for every known switch (the lens only
// carries disabled keys). `true` means "include this section".
function contextOverridesForSend(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of CONTEXT_OVERRIDE_KEYS) out[key] = source[key] !== false;
  return out;
}

function loadContextOverrides(conversationId) {
  try {
    const raw = window.localStorage.getItem(contextOverridesStorageKey(conversationId));
    if (!raw) return {};
    return normalizeContextOverrideFlags(JSON.parse(raw));
  } catch {
    return {};
  }
}

function persistContextOverrides(conversationId, overrides) {
  try {
    const key = contextOverridesStorageKey(conversationId);
    const clean = normalizeContextOverrideFlags(overrides);
    if (Object.keys(clean).length) window.localStorage.setItem(key, JSON.stringify(clean));
    else window.localStorage.removeItem(key);
  } catch {
    /* private mode / quota — the in-memory ui.contextOverrides still applies */
  }
}

/** v65: called by context-lens after a toggle; keeps localStorage + app state
    in lockstep and returns the normalized (false-only) map. */
function saveContextOverrides(overrides, meta = {}) {
  const clean = normalizeContextOverrideFlags(overrides);
  const info = meta && typeof meta === 'object' ? meta : {};
  const activeId = store.getState().activeConversationId || identity.getConversationId() || '';
  const targetId = typeof info.conversationId === 'string' && info.conversationId
    ? info.conversationId
    : activeId;
  persistContextOverrides(targetId, clean);
  if (!targetId || targetId === activeId) updateUi({ contextOverrides: clean });
  return clean;
}

// ---------------------------------------------------------------------------
// Known accounts (demo-level multi-user switcher)
// A local list of user IDs; the current identity is always included. IDs use
// the same safe alphabet as identity.js so switching back never re-encodes.
// ---------------------------------------------------------------------------
const KNOWN_USERS_KEY = 'mioagent.users.v1';
// Tombstones for explicitly deleted accounts. Kept separate from the known-user
// list so a stale workspace entry (or a pending debounced save) can never
// resurrect an account the user removed.
const DELETED_USERS_KEY = 'mioagent.users.deleted.v1';
const ACCOUNT_ID_RE = /^[A-Za-z0-9_.:@-]{1,64}$/;

function readDeletedUsers() {
  let parsed = [];
  try {
    parsed = JSON.parse(localGet(DELETED_USERS_KEY, '[]'));
  } catch {
    parsed = [];
  }
  const users = [];
  for (const item of Array.isArray(parsed) ? parsed : []) {
    const id = sanitizeInline(typeof item === 'string' ? item : item && item.id, 64);
    if (!id || !ACCOUNT_ID_RE.test(id) || users.includes(id)) continue;
    users.push(id);
  }
  return users;
}

function writeDeletedUsers(ids) {
  const clean = [];
  for (const id of ids) {
    const value = sanitizeInline(id, 64);
    if (ACCOUNT_ID_RE.test(value) && !clean.includes(value)) clean.push(value);
  }
  localSet(DELETED_USERS_KEY, JSON.stringify(clean.slice(-100)));
}

function markUserDeleted(userId) {
  const id = sanitizeInline(userId, 64);
  if (!id || !ACCOUNT_ID_RE.test(id)) return;
  const current = identity.getUserId();
  // Never tombstone the active account: it must remain usable for this session.
  if (id === current) return;
  const users = readDeletedUsers();
  if (!users.includes(id)) {
    users.push(id);
    writeDeletedUsers(users);
  }
}

function clearDeletedUser(userId) {
  const id = sanitizeInline(userId, 64);
  if (!id) return;
  const users = readDeletedUsers().filter((item) => item !== id);
  writeDeletedUsers(users);
}

function readKnownUsers() {
  let parsed = [];
  try {
    parsed = JSON.parse(localGet(KNOWN_USERS_KEY, '[]'));
  } catch {
    parsed = [];
  }
  const users = [];
  for (const item of Array.isArray(parsed) ? parsed : []) {
    const id = sanitizeInline(typeof item === 'string' ? item : item && item.id, 64);
    if (!id || !ACCOUNT_ID_RE.test(id) || users.includes(id)) continue;
    users.push(id);
  }
  return users;
}

function rememberUser(userId) {
  const id = sanitizeInline(userId, 64);
  if (!id || !ACCOUNT_ID_RE.test(id)) return;
  // Re-adding a previously deleted user is an explicit action (switch/add),
  // so it clears the tombstone.
  clearDeletedUser(id);
  const users = readKnownUsers();
  if (users.includes(id)) return;
  users.push(id);
  localSet(KNOWN_USERS_KEY, JSON.stringify(users.slice(-50)));
}

function forgetKnownUser(userId) {
  const id = sanitizeInline(userId, 64);
  if (!id) return;
  const users = readKnownUsers().filter((item) => item !== id);
  localSet(KNOWN_USERS_KEY, JSON.stringify(users));
  markUserDeleted(id);
}

function knownUsersWithCurrent() {
  const current = identity.getUserId();
  const deleted = readDeletedUsers();
  const users = readKnownUsers().filter((id) => !deleted.includes(id));
  // Include users that already have a stored conversation workspace, so a
  // browser that used the app before this account list existed shows them too.
  let workspaceUsers = [];
  try {
    workspaceUsers = listWorkspaceUserIds();
  } catch {
    workspaceUsers = [];
  }
  for (const id of workspaceUsers) {
    if (ACCOUNT_ID_RE.test(id) && !deleted.includes(id) && !users.includes(id)) users.push(id);
  }
  if (!users.includes(current)) users.unshift(current);
  return users;
}

const initialState = {
  view: 'chat',
  previousView: 'chat',
  museName: localGet('muse.mirror.name.v1', 'MioAgent'),
  connection: 'booting',
  healthError: '',
  demo,
  health: null,
  cases: [],
  casesState: 'loading',
  casesError: '',
  activeCaseId: null,
  activeTaskId: null,
  sandboxIdle: null,
  promptQueue: [],
  messages: [],
  steps: [],
  thinking: [],
  tasks: [],
  // v60 — timeline data layer: taskId -> run state machine + taskId -> userMessageId.
  taskRuns: {},
  taskTurns: {},
  // v3.6 Plan Mode: taskId -> { taskId, todos, updatedAt }
  plans: {},
  // v5.1 — taskId -> { taskId, hits: [{ sourceId, title, sourceType, snippet }], ts }
  // populated by the gateway's `knowledge.applied` WS broadcast so the answer
  // bubble can show which personal-history snippets were injected.
  knowledgeApplied: {},
  // v5.5 — taskId -> independent grader verdict (from `agent.grade` WS events
  // or GET getGrade). Shown in a standalone card; never edits the answer.
  grades: {},
  // v3.8 — taskId -> clarification questions; planId -> draft plan review.
  questions: {},
  planReviews: {},
  // v44 — conversation deliverables (refreshed after a task ends / on load).
  artifacts: [],
  approvals: [],
  activity: [],
  activityUnread: 0,
  // v44 — unread notification count for the rail / drawer badge.
  inboxUnread: 0,
  unreadCases: {},
  agentPhase: 'idle',
  phaseLabel: '',
  owner: 'agent',
  localSessions: [],
  activeSessionId: null,
  serverSessions: [],
  activeSessions: 0,
  ws: { state: 'idle', error: '', latencyMs: null, attempts: 0 },
  frame: { seq: 0, width: 0, height: 0, fps: 0, lastAt: 0, dropped: 0, error: '' },
  quality: { preset: 'normal', custom: 70 },
  browserLabel: '隔离浏览器',
  lastUrl: '',
  ui: {
    drawerOpen: false,
    browserExpanded: false,
    browserPanelVisible: true,
    browserPanelCollapsed: false,
    rightPanelVisible: true,
    railCollapsed: false,
    activityOpen: false,
    creatingSession: false,
    destroying: false,
    switching: false,
    sending: false,
    compacting: false,
    loadingIdeaId: null,
    controlPending: false,
    navigatePending: false,
    capturePending: false,
    collapsedTasks: {},
    expandedThinking: {},
    collapsedTools: {},
    expandedRuns: {},
    sendMode: localGet('mioagent.send-mode.v1', 'interject'),
    // v65 (FLOW-REVIEW P0-1): disabled "本次上下文" sections for the active
    // conversation; only `false` entries. Hydrated from localStorage per
    // conversation on boot/switch so a reload or user switch never leaks them.
    contextOverrides: {},
    browserError: '',
    sessionError: '',
  },
  userId: 'default',
  tenantId: 'default',
  conversations: [],
  activeConversationId: null,
  conversationId: '',
  conversationTitle: '主会话',
  conversationCreatedAt: Date.now(),
  booted: false,
};

const store = createStore(initialState);
const identity = createIdentity();
// v3.5d: optional account password login. rawApi talks to the gateway without
// interception; `api` is the proxy every call site uses. A LOGIN_REQUIRED
// response opens the login sheet (single-flight), then retries that request.
let loginPromptPromise = null;
let loginPromptSuppressedFor = '';
let setPasswordPromptPromise = null;
let setPasswordPromptSuppressedFor = '';
const rawApi = createApiClient({ identity });
const api = new Proxy(rawApi, {
  get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (typeof value !== 'function') return value;
    return (...args) => {
      const result = value.apply(target, args);
      if (!result || typeof result.then !== 'function') return result;
      return result.catch((error) => {
        if (!isLoginRequiredError(error)) throw error;
        // The gateway rejected our session: drop the stale client-side token
        // so a cancel followed by Settings shows the explicit login entry.
        identity.setSessionToken('');
        // v87-auth: an account with no password yet (MIRROR_REQUIRE_LOGIN)
        // cannot log in; send it to the set-password sheet instead.
        if (isSetupRequiredError(error)) {
          return promptSetPassword({ setupRequired: true }).then((ok) => {
            if (!ok) throw error;
            return value.apply(target, args);
          });
        }
        return promptLogin().then((ok) => {
          if (!ok) throw error;
          return value.apply(target, args);
        });
      });
    };
  },
});
// v91 (F1): remember sandbox approvals initiated from this page's UI. Raw API
// / other-tab approvals must not surface credential-resolution failures; only
// the local approval flow may show the credential error hint.
const LOCAL_SANDBOX_APPROVAL_TTL_MS = 10 * 60 * 1000;
const localSandboxApprovals = new Map();
function markLocalSandboxApproval(requestId) {
  const id = sanitizeId(requestId);
  if (!id) return;
  const now = Date.now();
  for (const [key, at] of localSandboxApprovals) {
    if (now - at > LOCAL_SANDBOX_APPROVAL_TTL_MS) localSandboxApprovals.delete(key);
  }
  localSandboxApprovals.set(id, now);
}
function isLocalSandboxApproval(requestId) {
  const id = sanitizeId(requestId);
  if (!id) return false;
  const at = localSandboxApprovals.get(id);
  if (!at) return false;
  if (Date.now() - at > LOCAL_SANDBOX_APPROVAL_TTL_MS) {
    localSandboxApprovals.delete(id);
    return false;
  }
  return true;
}
const approveSandboxBase = rawApi.approveSandbox;
if (typeof approveSandboxBase === 'function') {
  // The sandbox approval card holds the raw api-client object (not the login
  // proxy), so patch the method on rawApi itself to observe local approvals.
  rawApi.approveSandbox = function approveSandboxTracked(requestId, body) {
    const id = sanitizeId(requestId);
    if (id) markLocalSandboxApproval(id);
    return approveSandboxBase.call(rawApi, requestId, body).catch((error) => {
      // A rejected approve never produces credentials; drop the local marker.
      if (id) localSandboxApprovals.delete(id);
      throw error;
    });
  };
}
let conversationEpoch = 0;

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------
function updateUi(patch) {
  store.setState((state) => ({ ui: { ...state.ui, ...patch } }));
}

function updateWs(patch) {
  store.setState((state) => ({ ws: { ...state.ws, ...patch } }));
}

function updateLocalSession(sessionId, patch) {
  store.setState((state) => ({
    localSessions: state.localSessions.map((session) =>
      session.sessionId === sessionId ? { ...session, ...patch } : session,
    ),
  }));
}

function getLocalSession(sessionId) {
  return store.getState().localSessions.find((session) => session.sessionId === sessionId) || null;
}

function appendMessage(message) {
  const next = ensureMessageGroupId(message);
  store.setState((state) => ({ messages: [...state.messages, next].slice(-LIMITS.messages) }));
  scheduleHistorySave();
}

/**
 * Clear the still-sending marker for ONE task turn.
 * v70 (P2-6): clearing every pending user message broke multi-task/multi-tab
 * attribution — a late event for task A removed the pending marker of task B.
 * Resolve the turn from taskTurns/taskRuns and only clear that user message.
 * Without an owner (legacy event, or a POST that failed before a taskId was
 * known) only the newest pending user message is cleared.
 */
function clearPendingUser(taskId = '', userMessageId = '') {
  const id = sanitizeId(taskId);
  const explicit = sanitizeId(userMessageId);
  store.setState((current) => {
    let target = explicit;
    if (!target && id) {
      target =
        sanitizeId((current.taskTurns || {})[id]) ||
        sanitizeId(((current.taskRuns || {})[id] || {}).userMessageId);
    }
    const messages = Array.isArray(current.messages) ? current.messages : [];
    let index = -1;
    if (target) {
      index = messages.findIndex((m) => m && m.role === 'user' && m.pending && m.id === target);
    } else {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m && m.role === 'user' && m.pending) { index = i; break; }
      }
    }
    if (index === -1) return {};
    return {
      messages: messages.map((m, i) =>
        i === index ? { ...m, pending: false } : m,
      ),
    };
  });
}

// v74 — deterministic message-group ids.
// v77 (P1-1): the canonical hash lives in state/timeline.js and is derived
// only from the immutable task/message identity (never the mutable text), so
// the same value is shown by chat-stream.js and submitted by reportMessage().
function messageGroupId(message) {
  return sharedMessageGroupId(message).slice(0, 20);
}

/** Agent messages without a backend groupId get the deterministic one. */
function ensureMessageGroupId(message) {
  if (!message || typeof message !== 'object' || message.role !== 'agent') return message;
  if (typeof message.groupId === 'string' && message.groupId) return message;
  return { ...message, groupId: messageGroupId(message) };
}

/** Suggested reply chips from an agent message (optional backend field). */
function normalizeSuggestions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) =>
      typeof item === 'string'
        ? sanitizeInline(item, 160)
        : item && typeof item === 'object'
          ? sanitizeInline(item.label || item.text || item.title, 160)
          : '',
    )
    .filter(Boolean)
    .slice(0, 6);
}

function normalizeThinking(raw) {
  // v60: delegate to the timeline module; keeps taskId, drops empty text and
  // owns the snapshot/delta merge shape (see timeline.js).
  const item = normalizeThinkingItem(raw, {
    activeTaskId: '',
    now: Date.now(),
    seq: 0,
  });
  if (!item) return null;
  if (!item.thoughtId) item.thoughtId = uid('think');
  if (!item.seq) item.seq = nextSeq();
  // Keep the normalizeTimestamp contract for callers that inspect ts.
  item.ts = normalizeTimestamp(item.ts, Date.now());
  return item;
}

function applyThinking(raw) {
  const item = normalizeThinking(raw);
  if (!item) return;
  store.setState((current) => applyThinkingItem(current, item, Date.now()));
  scheduleHistorySave();
}

function makeConversationTitle(text, caseId, cases) {
  if (caseId) {
    const item = (cases || []).find((entry) => entry.id === caseId);
    if (item) return sanitizeInline(item.displayTitle || item.title, 14);
  }
  const value = String(text || '').trim();
  if (!value) return '新会话';
  if (/^(嗨|嗨呀|你好|您好|哈啰|哈喽|hi|hello|hey)[!！。.～~\s]*$/i.test(value)) {
    return '打招呼和闲聊';
  }
  const chars = Array.from(value);
  return chars.slice(0, 12).join('') + (chars.length > 12 ? '…' : '');
}

/** v77 (P1-1): bounded token/usage value from a gateway event. */
function cleanUsageValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? sanitizeInline(trimmed, 300) || undefined : undefined;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    try {
      if (JSON.stringify(value).length <= 2000) return value;
    } catch {
      /* circular / non-serializable metadata is dropped */
    }
  }
  return undefined;
}

/** Pull tokens/usage from a gateway event (top-level or DSH's meta.usage). */
function eventUsageFields(message) {
  const source = message && typeof message === 'object' ? message : {};
  const meta = source.meta && typeof source.meta === 'object' ? source.meta : null;
  const out = {};
  const tokensRaw = source.tokens !== undefined ? source.tokens : meta ? meta.tokens : undefined;
  const usageRaw = source.usage !== undefined ? source.usage : meta ? meta.usage : undefined;
  for (const [key, raw] of [['tokens', tokensRaw], ['usage', usageRaw]]) {
    if (raw === undefined || raw === null || raw === '') continue;
    let value = raw;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          value = JSON.parse(trimmed);
        } catch {
          value = trimmed;
        }
      } else {
        value = trimmed;
      }
    }
    const clean = cleanUsageValue(value);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

/** Append an agent message by messageId: same id replaces (snapshot semantics),
    new id appends. No id appends a fresh bubble. Defensively supports delta. */
function applyAgentMessage({
  messageId,
  text,
  delta,
  stream,
  ts,
  suggestions,
  taskId,
  groupId,
  tokens,
  usage,
  finishedAt,
}) {
  const state = store.getState();
  const id = sanitizeId(messageId, 180);
  const incoming = sanitizeText(text, 12000);
  const addition = sanitizeText(delta, 12000);
  const isDelta = !incoming && Boolean(addition) && stream !== 'snapshot';
  const safeSuggestions = normalizeSuggestions(suggestions);
  const safeGroupId = sanitizeInline(groupId, 120);
  const safeTokens = cleanUsageValue(tokens);
  const safeUsage = cleanUsageValue(usage);
  const safeFinishedAt = finishedAt ? normalizeTimestamp(finishedAt, 0) || null : null;
  const metaFields = {
    ...(safeTokens !== undefined ? { tokens: safeTokens } : {}),
    ...(safeUsage !== undefined ? { usage: safeUsage } : {}),
    ...(safeFinishedAt ? { finishedAt: safeFinishedAt } : {}),
  };
  // v5.1: tag the bubble with its task so chat-stream can look up the
  // knowledge.applied hits for this exact run.
  const safeTaskId = sanitizeId(taskId) || state.activeTaskId || '';
  // v70 (P2-7): a late message for an already-terminal task belongs to that
  // task's old turn. Insert its seq inside that turn (between the owning user
  // message and the next user message) instead of appending it at the bottom.
  const safeRun = safeTaskId ? (state.taskRuns || {})[safeTaskId] : null;
  const lateSeq = safeTaskId && safeRun && safeRun.terminal
    ? seqForTaskTurn(state, safeTaskId)
    : null;
  const messageSeq = Number.isFinite(lateSeq) ? lateSeq : nextSeq();
  if (!id) {
    appendMessage({
      id: uid('m'),
      role: 'agent',
      ...(safeTaskId ? { taskId: safeTaskId } : {}),
      ...(safeGroupId ? { groupId: safeGroupId } : {}),
      ...metaFields,
      text: incoming || addition,
      suggestions: safeSuggestions,
      ts: normalizeTimestamp(ts, Date.now()),
      seq: messageSeq,
    });
    return;
  }
  // v63: match on BOTH the task id and messageId. Older snapshots may carry
  // the same `m0` messageId for different tasks; the taskId keeps a later
  // task's answer from overwriting the earlier task's bubble.
  const matchesMessage = (m) => messageMatchesAgentKey(m, id, safeTaskId);
  const existing = state.messages.find(matchesMessage);
  if (!existing) {
    appendMessage({
      id: uid('m'),
      messageId: id,
      role: 'agent',
      ...(safeTaskId ? { taskId: safeTaskId } : {}),
      ...(safeGroupId ? { groupId: safeGroupId } : {}),
      ...metaFields,
      text: incoming || addition,
      stream: stream === 'snapshot' ? 'snapshot' : 'stream',
      suggestions: safeSuggestions,
      ts: normalizeTimestamp(ts, Date.now()),
      seq: messageSeq,
    });
    return;
  }
  store.setState((current) => ({
    messages: current.messages.map((m) => {
      if (!matchesMessage(m)) return m;
      const nextTaskId = m.taskId ? m.taskId : safeTaskId || '';
      // v77 (P1-1): a generated groupId is fixed for the life of the message;
      // later snapshots/deltas only fill it when it is still missing.
      const nextGroupId =
        (typeof m.groupId === 'string' && m.groupId) ||
        safeGroupId ||
        messageGroupId(nextTaskId ? { ...m, taskId: nextTaskId } : m);
      return {
        ...m,
        ...(m.taskId ? {} : safeTaskId ? { taskId: safeTaskId } : {}),
        groupId: nextGroupId,
        ...metaFields,
        text: isDelta
          ? sanitizeText(`${m.text || ''}${addition}`, 12000)
          : incoming || m.text,
        stream: stream === 'snapshot' ? 'snapshot' : m.stream,
        suggestions: safeSuggestions.length ? safeSuggestions : m.suggestions || [],
      };
    }),
  }));
  scheduleHistorySave();
}

/** v77 (P1-1): on a terminal task run, persist its finish time and usage on
    the task's latest agent answer so the action row survives reloads. */
function attachTaskMetaToAgentMessage(taskId, run) {
  const id = sanitizeId(taskId);
  if (!id) return;
  const source = run && typeof run === 'object' ? run : {};
  const finishedAt = source.finishedAt ? normalizeTimestamp(source.finishedAt, 0) || null : null;
  const tokens = cleanUsageValue(source.tokens);
  const usage = cleanUsageValue(source.usage);
  if (!finishedAt && tokens === undefined && usage === undefined) return;
  store.setState((current) => {
    const messages = Array.isArray(current.messages) ? current.messages : [];
    let index = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m && m.role === 'agent' && sanitizeId(m.taskId) === id) {
        index = i;
        break;
      }
    }
    if (index < 0) return {};
    const target = messages[index];
    const next = {
      ...target,
      ...(finishedAt ? { finishedAt } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(usage !== undefined ? { usage } : {}),
      groupId: target.groupId || messageGroupId(target),
    };
    if (
      next.finishedAt === target.finishedAt &&
      next.tokens === target.tokens &&
      next.usage === target.usage &&
      next.groupId === target.groupId
    ) {
      return {};
    }
    return { messages: messages.map((m, i) => (i === index ? next : m)) };
  });
  scheduleHistorySave();
}

function addSystemMessage(text, kind) {
  appendMessage({
    id: uid('m'),
    role: 'system',
    ...(kind ? { kind } : {}),
    text: sanitizeText(text, 4000),
    ts: Date.now(),
    seq: nextSeq(),
  });
}

function patchApproval(approvalId, patch) {
  store.setState((state) => ({
    approvals: state.approvals.map((approval) =>
      approval.approvalId === approvalId ? { ...approval, ...patch } : approval,
    ),
  }));
}

function addActivity(level, message, options = {}) {
  const entry = {
    id: uid('act'),
    level: sanitizeLevel(level),
    message: sanitizeText(message, 1200),
    source: sanitizeInline(options.source || 'client', 40),
    meta: options.meta && typeof options.meta === 'object' ? options.meta : null,
    ts: Number(options.ts) || Date.now(),
  };
  store.setState((state) => ({
    activity: [...state.activity, entry].slice(-LIMITS.activity),
    activityUnread: level === 'warn' || level === 'error' ? state.activityUnread + 1 : state.activityUnread,
  }));
}

// v4.1 — recoverable realtime errors must never be rendered as task failure.
// RATE_LIMITED / NOT_READY are transient back-pressure signals from the gateway;
// fatal auth / backend errors keep the original loud treatment.
const RECOVERABLE_WS_ERROR_CODES = new Set([
  'RATE_LIMITED',
  'NOT_READY',
  'TASK_NOT_READY',
]);
const TOAST_DEDUP_MS = 3000;
const TOAST_MAX_VISIBLE = 4;
const TOAST_TTL_MS = { error: 6000, warn: 6000, success: 5200, info: 5200 };
const activeToasts = new Map(); // text -> { node, timer, lastAt }

function dismissToast(node) {
  if (!node || !node.parentNode) return;
  const key = node.dataset.toastKey || '';
  const entry = activeToasts.get(key);
  if (entry && entry.node === node) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.node = null;
    entry.timer = null;
  }
  node.parentNode.removeChild(node);
}

function toast(message, kind = 'info') {
  const text = sanitizeText(message, 600);
  if (!text || !dom.toast) return;
  const key = text;
  const now = Date.now();
  const ttl = TOAST_TTL_MS[kind] || TOAST_TTL_MS.info;

  // Same wording within 3s: refresh the existing toast's timer instead of
  // stacking a new node. A previously dismissed message stays suppressed for
  // the rest of the window so a burst cannot re-open it.
  const existing = activeToasts.get(key);
  if (existing && now - existing.lastAt < TOAST_DEDUP_MS) {
    existing.lastAt = now;
    if (existing.node && existing.node.parentNode) {
      if (existing.timer) clearTimeout(existing.timer);
      existing.timer = setTimeout(() => dismissToast(existing.node), ttl);
    }
    return;
  }

  if (activeToasts.size > 64) {
    for (const [staleKey, stale] of activeToasts) {
      if ((!stale.node || !stale.node.parentNode) && now - stale.lastAt > TOAST_DEDUP_MS) {
        activeToasts.delete(staleKey);
      }
    }
  }

  const node = el(
    'div',
    {
      class: `toast${kind === 'error' || kind === 'warn' || kind === 'success' ? ` toast--${kind}` : ''}`,
      attrs: { role: kind === 'error' ? 'alert' : 'status' },
      dataset: { toastKey: key },
    },
    el('span', { class: 'toast__text', text }),
    el(
      'button',
      {
        class: 'toast__close',
        type: 'button',
        attrs: { 'aria-label': '关闭通知' },
        on: {
          click: () => dismissToast(node),
        },
      },
      '×',
    ),
  );
  dom.toast.append(node);

  // Hard cap: the container renders oldest-first, so trimming from the front
  // keeps at most four toasts on screen no matter how noisy the channel gets.
  const visible = Array.from(dom.toast.children);
  for (let i = 0; i < visible.length - TOAST_MAX_VISIBLE; i += 1) {
    dismissToast(visible[i]);
  }

  const entry = { node, timer: null, lastAt: now };
  activeToasts.set(key, entry);
  entry.timer = setTimeout(() => dismissToast(node), ttl);
}

const sheet = createSheet();
// v92 (P1-1): a sheet (login / set-password / settings) is the topmost modal.
// Closing the global search palette whenever any sheet opens guarantees the
// 401 login guidance triggered from a knowledge search is visible and usable
// instead of sitting underneath the palette layer.
const showSheet = sheet.show.bind(sheet);
sheet.show = (options) => {
  closeSearchPalette();
  return showSheet(options);
};
const confirmDialog = createConfirmDialog();
dom.sheet.append(sheet.el);
dom.dialog.append(confirmDialog.el);

const ctx = {
  store,
  identity,
  api,
  toast,
  sheet,
  confirm: (options) => confirmDialog.confirm(options),
  getSocket: () => getOpenSocket(),
  state: null,
  actions: {},
};

// ---------------------------------------------------------------------------
// v3.5d — optional account password login
// ---------------------------------------------------------------------------
function isLoginRequiredError(error) {
  return Boolean(
    error instanceof ApiError && error.status === 401 && error.code === 'LOGIN_REQUIRED',
  );
}

/** v87-auth: the gateway says this account has no password yet. */
function isSetupRequiredError(error) {
  if (!isLoginRequiredError(error)) return false;
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : {};
  return payload.hint === 'SET_PASSWORD_REQUIRED' || payload.setupRequired === true;
}

/**
 * Show the login sheet for the current account. Single-flight: parallel
 * LOGIN_REQUIRED failures share one prompt. After a cancel, background calls
 * stop re-prompting for this account until the user logs in explicitly or
 * switches account (settings has a "登录已设密码的账号" entry).
 */
function promptLogin({ force = false } = {}) {
  if (loginPromptPromise) return loginPromptPromise;
  const userId = identity.getUserId();
  if (!force && loginPromptSuppressedFor === userId) return Promise.resolve(false);
  loginPromptPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      loginPromptPromise = null;
      loginPromptSuppressedFor = value ? '' : userId;
      resolve(Boolean(value));
    };
    const passwordInput = el('input', {
      type: 'password',
      maxlength: 128,
      placeholder: t('settings.passwordPlaceholder'),
      attrs: { 'aria-label': t('settings.password'), autocomplete: 'current-password' },
    });
    const status = el('p', {
      class: 'sheet-note login-sheet__status',
      text: t('settings.loginHint'),
    });
    async function submit() {
      const password = passwordInput.value;
      if (!password) {
        status.classList.add('is-error');
        status.textContent = t('settings.passwordRequired');
        try { passwordInput.focus({ preventScroll: true }); } catch { /* ignore */ }
        return false;
      }
      try {
        const result = await rawApi.loginAccount(userId, password);
        const token = result && typeof result.token === 'string' ? result.token : '';
        if (!token) throw new ApiError(t('auth.loginInvalidResponse'), { code: 'INVALID_RESPONSE' });
        identity.setSessionToken(token);
        setPasswordPromptSuppressedFor = '';
        finish(true);
        toast(t('settings.loggedIn'), 'success');
        sheet.close(true);
        return true;
      } catch (error) {
        status.classList.add('is-error');
        status.textContent = t('settings.loginFailed', { detail: describeApiError(error) });
        try { passwordInput.select(); } catch { /* ignore */ }
        return false;
      }
    }
    passwordInput.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key !== 'Enter') return;
      event.preventDefault();
      void submit();
    });
    sheet.show({
      title: t('settings.loginTitle'),
      content: [
        el(
          'div',
          { class: 'login-sheet' },
          el('p', {
            class: 'login-sheet__account',
            text: t('settings.accountLabel', { account: accountLabel(userId) }),
          }),
          el(
            'div',
            { class: 'sheet-field login-sheet__field' },
            el('label', { text: t('settings.password') }),
            passwordInput,
          ),
          status,
        ),
      ],
      footer: [
        {
          label: t('common.cancel'),
          variant: 'btn--secondary',
          onClick: () => {
            finish(false);
            return true;
          },
        },
        { label: t('settings.login'), variant: 'btn--primary', onClick: () => submit() },
      ],
      onClose: () => {
        if (!settled) finish(false);
      },
    });
  });
  return loginPromptPromise;
}

/**
 * v87-auth — "设置账号密码": POST /api/auth/register, then keep the new
 * session. Returns a Promise<boolean> so the api proxy can retry the failed
 * request after the password has been set (401 LOGIN_REQUIRED with
 * hint SET_PASSWORD_REQUIRED). Single-flight; after a cancel, background calls
 * stop re-prompting for this account until a password is set or the user
 * switches account.
 */
function promptSetPassword({ force = false, setupRequired = false } = {}) {
  if (setPasswordPromptPromise) return setPasswordPromptPromise;
  const userId = identity.getUserId();
  if (!force && setupRequired && setPasswordPromptSuppressedFor === userId) {
    toast(t('settings.passwordSetupNeeded'), 'warn');
    return Promise.resolve(false);
  }
  setPasswordPromptPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      setPasswordPromptPromise = null;
      setPasswordPromptSuppressedFor = value ? '' : userId;
      resolve(Boolean(value));
    };
    const passwordInput = el('input', {
      type: 'password',
      maxlength: 128,
      placeholder: t('settings.passwordMinPlaceholder'),
      attrs: { 'aria-label': t('settings.newPassword'), autocomplete: 'new-password' },
    });
    const confirmInput = el('input', {
      type: 'password',
      maxlength: 128,
      placeholder: t('settings.passwordAgainPlaceholder'),
      attrs: { 'aria-label': t('settings.confirmPassword'), autocomplete: 'new-password' },
    });
    const status = el('p', {
      class: 'sheet-note login-sheet__status',
      text: setupRequired ? t('settings.passwordSetupHint') : t('settings.passwordHint'),
    });
    async function submit() {
      const password = passwordInput.value;
      if (Array.from(password).length < 6) {
        status.classList.add('is-error');
        status.textContent = t('settings.passwordTooShort');
        return false;
      }
      if (password !== confirmInput.value) {
        status.classList.add('is-error');
        status.textContent = t('settings.passwordMismatch');
        return false;
      }
      try {
        const result = await rawApi.registerAccount(userId, password);
        const token = result && typeof result.token === 'string' ? result.token : '';
        if (!token) throw new ApiError(t('auth.setPasswordInvalidResponse'), { code: 'INVALID_RESPONSE' });
        identity.setSessionToken(token);
        loginPromptSuppressedFor = '';
        setPasswordPromptSuppressedFor = '';
        toast(t('settings.passwordSet'), 'success');
        finish(true);
        sheet.close(true);
        return true;
      } catch (error) {
        status.classList.add('is-error');
        status.textContent = t('settings.setFailed', { detail: describeApiError(error) });
        return false;
      }
    }
    confirmInput.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key !== 'Enter') return;
      event.preventDefault();
      void submit().then((ok) => {
        if (ok) sheet.close(true);
      });
    });
    sheet.show({
      title: t('settings.setPassword'),
      content: [
        el(
          'div',
          { class: 'login-sheet' },
          el(
            'div',
            { class: 'sheet-field login-sheet__field' },
            el('label', { text: t('settings.newPassword') }),
            passwordInput,
          ),
          el(
            'div',
            { class: 'sheet-field login-sheet__field' },
            el('label', { text: t('settings.confirmPassword') }),
            confirmInput,
          ),
          status,
        ),
      ],
      footer: [
        {
          label: t('common.cancel'),
          variant: 'btn--secondary',
          onClick: () => {
            finish(false);
            return true;
          },
        },
        { label: t('settings.set'), variant: 'btn--primary', onClick: () => submit() },
      ],
      onClose: () => {
        if (!settled) finish(false);
      },
    });
  });
  return setPasswordPromptPromise;
}

function openSetPassword() {
  void promptSetPassword({ force: true });
}

// ---------------------------------------------------------------------------
// Components (v76: the shell is remountable so a locale switch can redraw the
// whole UI in place — no page reload).
// ---------------------------------------------------------------------------
let desktopRail = null;
let header = null;
let welcome = null;
let chatStream = null;
let composer = null;
let browserCard = null;
let activityPage = null;
let desktopActivityPage = null;
let drawer = null;
// v85 — one global search / command palette (⌘K) shared by the rail, drawer
// and keyboard shortcut. Mounted on <body>, so it survives locale remounts.
let searchPalette = null;
let skillsPage = null;
let scheduledPage = null;
let libraryPage = null;
let goalsPage = null;
let ideasPage = null;
let usagePage = null;
let identityPage = null;
let inboxPage = null;
let connectorsPage = null;
let pages = {};
let browserMounted = 'inline';
// v5.3 — 「本次上下文」sheet 的透视面板（按需创建，复用同一实例）。
let contextLens = null;
// v76 — true while the settings sheet is open; used to reopen it in the new
// language after a locale switch.
let settingsSheetOpen = false;
const overlayHost = el('div', { class: 'browser-overlay-host' });

function createShell() {
  desktopRail = createDesktopRail(ctx);
  dom.desktopRail.append(desktopRail.el);

  header = createMuseHeader(ctx);
  dom.header.append(header.el);

  welcome = createWelcomeView(ctx);
  dom.welcome.append(welcome.el);

  chatStream = createChatStream(ctx, { scrollRoot: dom.chatScroll });
  dom.stream.append(chatStream.el);

  composer = createComposer(ctx);
  dom.composer.append(composer.el);

  browserCard = createBrowserCard(ctx);

  // v95 (N1): keep each activity-page instance's DOM ids unique. The overlay
  // page (narrow screens) gets its own prefix; the desktop push panel keeps
  // the historical 'activity' ids for compatibility.
  // v99: decorate both instances with the 5th Docs tab. Visibility is passed
  // per render so only the on-screen instance polls the docs API.
  activityPage = attachDocsTab(
    createActivityPage(ctx, { idPrefix: 'overlay-activity' }),
    ctx,
    {
      idPrefix: 'overlay-activity',
      visible: (state) => !isDesktop() && Boolean(state.ui.activityOpen),
    },
  );
  desktopActivityPage = attachDocsTab(
    createActivityPage(ctx, { idPrefix: 'activity' }),
    ctx,
    {
      idPrefix: 'activity',
      visible: (state) => isDesktop() && state.ui.rightPanelVisible !== false,
    },
  );
  drawer = createDrawer(ctx);
  dom.activity.append(activityPage.el);
  dom.desktopActivity.append(desktopActivityPage.el);
  dom.drawer.append(drawer.el);

  // Only the chat view exists now. The old feed/ideas/goals/library pages were
  // placeholders with no real backend; they are no longer rendered at all.
  // v3.5: skills / scheduled / library pages (each its own agent view).
  skillsPage = createSkillsPage(ctx);
  scheduledPage = createScheduledPage(ctx);
  libraryPage = createLibraryPage(ctx);
  goalsPage = createGoalsPage(ctx);
  ideasPage = createIdeasPage(ctx);
  // v3.7 pages — usage / identity / inbox, all backed by real gateway routes.
  usagePage = createUsagePage(ctx);
  identityPage = createIdentityPage(ctx);
  inboxPage = createInboxPage(ctx);
  // v3.9: connectors as a first-class page (was a settings sheet).
  connectorsPage = createConnectorsPage(ctx);
  if (dom.viewRoot) dom.viewRoot.append(
    skillsPage.el, scheduledPage.el, libraryPage.el, goalsPage.el, ideasPage.el,
    usagePage.el, identityPage.el, inboxPage.el, connectorsPage.el,
  );

  pages = {
    chat: dom.chatView,
    skills: skillsPage.el,
    scheduled: scheduledPage.el,
    library: libraryPage.el,
    goals: goalsPage.el,
    ideas: ideasPage.el,
    usage: usagePage.el,
    identity: identityPage.el,
    inbox: inboxPage.el,
    connectors: connectorsPage.el,
  };
  browserMounted = 'inline';
  syncStaticChrome();
}

/** v76 — the static shell in index.html keeps a few accessible names; keep
    them in the current language after every remount. */
function syncStaticChrome() {
  const labels = [
    ['desktop-rail', 'chrome.rail'],
    ['chat-view', 'chrome.chat'],
    ['desktop-activity', 'activity.title'],
    ['toast-region', 'chrome.toast'],
  ];
  for (const [id, key] of labels) {
    const node = document.getElementById(id);
    if (node) node.setAttribute('aria-label', t(key));
  }
}

function destroyShell() {
  // v99: the docs viewer lives on <body>; close + detach it before the shell
  // is rebuilt so no stale-locale overlay survives a language switch.
  try {
    destroyDocsViewer();
  } catch {
    /* ignore */
  }
  // v103: task detail dialogs are mounted on <body> too.
  try {
    closeAllTaskDetailDialogs();
  } catch {
    /* ignore */
  }
  try {
    closeSoulEditor();
  } catch {
    /* ignore */
  }
  try {
    if (activityPage && typeof activityPage.destroy === 'function') activityPage.destroy();
  } catch {
    /* ignore */
  }
  try {
    if (desktopActivityPage && typeof desktopActivityPage.destroy === 'function') desktopActivityPage.destroy();
  } catch {
    /* ignore */
  }
  try {
    if (chatStream && typeof chatStream.destroy === 'function') chatStream.destroy();
  } catch {
    /* a broken teardown must not block the locale switch */
  }
  try {
    if (browserCard && typeof browserCard.destroy === 'function') browserCard.destroy();
  } catch {
    /* ignore */
  }
  for (const node of [
    desktopRail && desktopRail.el,
    header && header.el,
    welcome && welcome.el,
    chatStream && chatStream.el,
    composer && composer.el,
    browserCard && browserCard.el,
    activityPage && activityPage.el,
    desktopActivityPage && desktopActivityPage.el,
    drawer && drawer.el,
    skillsPage && skillsPage.el,
    scheduledPage && scheduledPage.el,
    libraryPage && libraryPage.el,
    goalsPage && goalsPage.el,
    ideasPage && ideasPage.el,
    usagePage && usagePage.el,
    identityPage && identityPage.el,
    inboxPage && inboxPage.el,
    connectorsPage && connectorsPage.el,
  ]) {
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }
  contextLens = null;
  pages = {};
}

createShell();

function mountBrowser(expanded) {
  const target = expanded ? overlayHost : dom.browserSlot;
  if (browserCard.el.parentNode === target) {
    if (expanded && overlayHost.parentNode !== document.body) document.body.append(overlayHost);
    return;
  }
  if (browserCard.el.parentNode) browserCard.el.parentNode.removeChild(browserCard.el);
  target.append(browserCard.el);
  if (expanded) {
    if (overlayHost.parentNode !== document.body) document.body.append(overlayHost);
  } else if (overlayHost.parentNode) {
    overlayHost.parentNode.removeChild(overlayHost);
  }
  browserMounted = expanded ? 'overlay' : 'inline';
}

function isDesktop() {
  // Three-column desktop starts at 1100px (v76). Below that the activity panel is a
  // toggleable drawer (1024–1279) or an overlay on smaller screens.
  return Boolean(window.matchMedia && window.matchMedia('(min-width: 1100px)').matches);
}

// ---------------------------------------------------------------------------
// Normalizers
// ---------------------------------------------------------------------------
function normalizeViewport(raw) {
  const width = Number(raw && raw.width);
  const height = Number(raw && raw.height);
  return {
    width: Number.isFinite(width) ? clamp(Math.round(width), 1, 4096) : 1280,
    height: Number.isFinite(height) ? clamp(Math.round(height), 1, 4096) : 800,
  };
}

function normalizeHealth(payload) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  let mode = raw.mode;
  if (mode !== 'docker' && mode !== 'local-chrome' && mode !== 'local-fallback') {
    mode = raw.dockerAvailable === true ? 'docker' : 'local-fallback';
  }
  const browserAvailable = mode === 'docker' || mode === 'local-chrome' ? true : raw.browserAvailable === true;
  return {
    ok: raw.ok === true,
    dockerAvailable: raw.dockerAvailable === true,
    browserAvailable,
    mode,
    chromePath: sanitizeInline(raw.chromePath, 400),
    reason: sanitizeText(raw.reason, 500),
    activeSessions: Number.isInteger(raw.activeSessions) && raw.activeSessions >= 0 ? raw.activeSessions : 0,
    maxSessions: Number.isInteger(raw.maxSessions) && raw.maxSessions > 0 ? raw.maxSessions : 3,
    dshReady: raw.dshReady === true,
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : '',
  };
}

function normalizeCase(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeId(raw.id);
  const prompt = sanitizeText(raw.prompt, 2000).trim();
  if (!id || !prompt) return null;
  return {
    id,
    title: sanitizeInline(raw.title, 160) || id,
    displayTitle: sanitizeInline(raw.displayTitle || raw.title, 160) || id,
    icon: firstGrapheme(raw.icon, ''),
    prompt,
    note: sanitizeInline(raw.note, 300),
  };
}

function normalizeServerSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sessionId = sanitizeId(raw.sessionId);
  if (!sessionId) return null;
  return {
    sessionId,
    status: sanitizeInline(raw.status, 40) || 'unknown',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : '',
    viewport: normalizeViewport(raw.viewport),
    quality: normalizeQuality(raw.quality, 'normal'),
  };
}

function sessionFromPayload(payload, label = '浏览器') {
  const sessionId = sanitizeId(payload && payload.sessionId);
  const token = sanitizeToken(payload && payload.token);
  if (!sessionId || !token) {
    throw new ApiError('浏览器会话信息不完整，请重试。', { code: 'INVALID_RESPONSE' });
  }
  return {
    sessionId,
    token,
    tokenExpiresAt: typeof payload.tokenExpiresAt === 'string' ? payload.tokenExpiresAt : '',
    wsPath: typeof payload.wsPath === 'string' ? payload.wsPath : '',
    viewport: normalizeViewport(payload.viewport),
    quality: normalizeQuality(payload.quality, 'normal'),
    status: sanitizeInline(payload.status, 40) || 'starting',
    runtime: sanitizeInline(payload.runtime, 40) || 'local-chrome',
    browserAvailable: payload.browserAvailable !== false,
    label,
    createdAt: Date.now(),
    expiresAt: typeof payload.expiresAt === 'string' ? payload.expiresAt : '',
    idleTtlSec: Number.isFinite(Number(payload.idleTtlSec)) ? Number(payload.idleTtlSec) : null,
    owner: 'agent',
    authError: '',
  };
}

function registerSession(session, { activate = true } = {}) {
  store.setState((state) => ({
    localSessions: upsertByKey(state.localSessions, 'sessionId', session),
    activeSessionId: activate ? session.sessionId : state.activeSessionId,
    owner: activate ? 'agent' : state.owner,
    quality: {
      ...state.quality,
      preset: session.quality,
      ...(session.quality === 'custom' ? {} : { custom: QUALITY_VALUE[session.quality] || 70 }),
    },
    ui: { ...state.ui, browserError: '', sessionError: '' },
  }));
  resetWsCounters();
  if (activate) openSocketFor(session.sessionId);
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------
let historySaveTimer = null;
function scheduleHistorySave() {
  if (historySaveTimer) clearTimeout(historySaveTimer);
  historySaveTimer = setTimeout(persistHistoryNow, 1200);
}

function persistHistoryNow() {
  historySaveTimer = null;
  // v68 (P2-10): the legacy `muse.mirror.history.v1` array was a second full
  // copy of the same messages/tasks/steps and had no render path. It is now
  // migration-only; a save writes just the active conversation snapshot.
  persistActiveConversation();
}

// ---------------------------------------------------------------------------
// Conversation workspace (one always-present main + deletable sub sessions)
// Each conversation is its own agent: its snapshot is swapped out of / into
// the UI, and X-Conversation-Id follows the active conversation.
// ---------------------------------------------------------------------------
const MAX_CONVERSATIONS = 24;

function sanitizeConversationTitle(value) {
  return sanitizeInline(value, 60) || '新会话';
}

/** Snapshot the current UI state for the active conversation. */
function persistActiveConversation() {
  const state = store.getState();
  const id = state.activeConversationId;
  if (!id) return;
  saveConversationState(id, {
    title: state.conversationTitle || '新会话',
    messages: state.messages,
    tasks: state.tasks,
    steps: state.steps,
    thinking: state.thinking,
    // v60: in-memory timeline state; the stored snapshot normalizer may drop
    // these fields, in which case syncConversationTasks re-seeds from the server.
    taskRuns: state.taskRuns || {},
    taskTurns: state.taskTurns || {},
    approvals: state.approvals,
    activity: state.activity,
    activeCaseId: state.activeCaseId || null,
    createdAt: state.conversationCreatedAt || Date.now(),
    updatedAt: Date.now(),
  });
  const conversations = state.conversations.map((item) =>
    item.id === id
      ? { ...item, title: state.conversationTitle || item.title, updatedAt: Date.now() }
      : item,
  );
  saveWorkspace(identity.getUserId(), { activeId: id, conversations });
}

function flushConversationSave() {
  if (historySaveTimer) {
    clearTimeout(historySaveTimer);
    historySaveTimer = null;
  }
  persistHistoryNow();
}

/** UI state hydrated from a conversation's stored snapshot. */
function conversationStateFor(conversation) {
  const snapshot =
    loadConversationState(conversation.id) ||
    emptyConversationState({ title: conversation.title, createdAt: conversation.createdAt });
  seqCounter = Math.max(seqCounter, Number(snapshot.maxSeq || 0) + 1);
  return {
    messages: (snapshot.messages || []).map(ensureMessageGroupId),
    tasks: snapshot.tasks,
    steps: snapshot.steps,
    thinking: snapshot.thinking,
    // v60: never leak the previous conversation's runs; sessions re-seed from
    // the gateway via syncConversationTasks after a switch/refresh.
    taskRuns: snapshot.taskRuns && typeof snapshot.taskRuns === 'object' ? snapshot.taskRuns : {},
    taskTurns: snapshot.taskTurns && typeof snapshot.taskTurns === 'object' ? snapshot.taskTurns : {},
    plans: {},
    knowledgeApplied: {},
    // v55 — grade results are per task and re-fetched/arrive via WS; never
    // leak the previous conversation's verdict cards across a switch.
    grades: {},
    // v44 — plan drafts / pending questions are re-fetched from the gateway
    // (listPlans / getTaskControl) because the local snapshot does not store
    // them. Reset here so a conversation switch never leaks the previous
    // conversation's cards.
    planReviews: {},
    questions: {},
    artifacts: [],
    approvals: snapshot.approvals,
    activity: snapshot.activity,
    activityUnread: 0,
    activeCaseId: snapshot.activeCaseId || null,
    activeTaskId: null,
    agentPhase: 'idle',
    phaseLabel: '',
    owner: 'agent',
    conversationTitle: conversation.title,
    conversationCreatedAt: conversation.createdAt,
    conversationId: conversation.id,
    activeConversationId: conversation.id,
    lastUrl: '',
    browserLabel: '隔离浏览器',
    frame: { seq: 0, width: 0, height: 0, fps: 0, lastAt: 0, dropped: 0, error: '' },
  };
}

function releaseSandboxUi(scope = {}) {
  try {
    // v68 (P2-8): carry the scope so releasing one conversation/session does
    // not unmount another conversation's still-pending approval card.
    const event = { type: 'sandbox.release' };
    if (scope && scope.conversationId) event.conversationId = String(scope.conversationId);
    if (scope && scope.taskId) event.taskId = String(scope.taskId);
    if (scope && scope.sessionId) event.sessionId = String(scope.sessionId);
    emitSandboxEvent(event);
  } catch {
    /* sandbox UI is optional */
  }
}

/** Close the current conversation's browser sessions so nothing leaks into
    the next conversation. Calls are made with the OLD identity headers. */
function destroyLocalSessions() {
  const state = store.getState();
  for (const session of state.localSessions) {
    if (!session || !session.sessionId || !session.token) continue;
    try {
      api.destroySession(session.sessionId, session.token).catch(() => {});
    } catch {
      /* ignore */
    }
  }
  if (state.localSessions.length || state.activeSessionId || state.owner !== 'agent') {
    store.setState({
      localSessions: [],
      activeSessionId: null,
      owner: 'agent',
      browserLabel: '隔离浏览器',
      lastUrl: '',
    });
  }
}

/** Close only the UI's view socket and reset visible browser state.
    Running tasks / browser sessions keep running server-side: leaving a
    conversation or the page must not stop the agent unless the user pressed
    the stop circle. */
function resetConversationRuntime() {
  pendingUserEcho = null;
  pendingInterject = null;
  // v63 (P1-5): dedupe keys are identity-scoped; a switch must not let the
  // previous conversation/user suppress a new event with the same id.
  serverEventDedup.reset();
  closeWs();
  releaseSandboxUi({ conversationId: activeSandboxConversationId() });
  store.setState({
    sandboxIdle: null,
    promptQueue: [],
    localSessions: [],
    activeSessionId: null,
    owner: 'agent',
    browserLabel: '隔离浏览器',
    lastUrl: '',
    frame: { seq: 0, width: 0, height: 0, fps: 0, lastAt: 0, dropped: 0, error: '' },
  });
  browserCard.resetFrame();
}

/**
 * v95 (N2): task records may carry cancellation in `status`, a cancelled
 * flag, or an ABORTED error (top-level or result.error). Resolve those to the
 * canonical 'cancelled' display status so the task card never says Failed.
 */
function serverTaskDisplayStatus(server) {
  if (!server || typeof server !== 'object') return '';
  if (server.cancelled === true || server.canceled === true || server.aborted === true) return 'cancelled';
  const raw = sanitizeInline(server.status, 40);
  if (isCancelSignalText(raw)) return 'cancelled';
  if (
    isCancelSignalText(server.errorCode) ||
    isCancelSignalText(server.code) ||
    isCancelSignalText(server.error) ||
    isCancelSignalText(server.result && server.result.error)
  ) {
    const lower = raw.toLowerCase();
    if (!lower || lower === 'error' || lower === 'failed' || lower === 'timeout' || lower === 'cancelling') {
      return 'cancelled';
    }
  }
  return raw;
}

/**
 * v68 (P2-2): mirror GET /api/mirror/tasks statuses onto state.tasks (the
 * activity page's display list). Tasks created by another tab are added too,
 * so their status is not invisible after a refresh.
 */
function syncTaskStatusesFromServer(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (!list.length) return;
  store.setState((current) => {
    const known = new Set(current.tasks.map((task) => task && task.taskId));
    let changed = false;
    const next = current.tasks.map((task) => {
      const server = list.find((item) => item && item.taskId === task.taskId);
      if (!server) return task;
      const status = serverTaskDisplayStatus(server) || task.status;
      if (status === task.status) return task;
      changed = true;
      return { ...task, status };
    });
    for (const server of list) {
      if (!server || typeof server.taskId !== 'string' || known.has(server.taskId)) continue;
      changed = true;
      next.push({
        taskId: server.taskId,
        title: sanitizeInline(server.title, 160) || '任务',
        status: serverTaskDisplayStatus(server) || 'queued',
        createdAt: normalizeTimestamp(server.createdAt, Date.now()),
        seq: nextSeq(),
      });
    }
    if (!changed) return {};
    return { tasks: next.slice(-LIMITS.tasks) };
  });
}

/**
 * v95 (N2): the gateway can finish a cancelled task with a normal final event
 * (phase done/error) while its authoritative registry record is cancelled.
 * The terminal event alone therefore cannot tell whether a remote/API cancel
 * happened. After any terminal phase, re-read the task list a few times and
 * let the server status win, then align state.tasks + taskRuns + the header.
 */
const TERMINAL_RECONCILE_DELAYS = [120, 400, 900, 1800];

function scheduleTerminalTaskReconcile(taskId, attempt = 0) {
  const id = sanitizeId(taskId);
  if (!id) return;
  if (attempt >= TERMINAL_RECONCILE_DELAYS.length) return;
  const delay = TERMINAL_RECONCILE_DELAYS[attempt];
  setTimeout(() => {
    void reconcileTerminalTaskStatus(id, attempt);
  }, delay);
}

async function reconcileTerminalTaskStatus(taskId, attempt = 0) {
  const state = store.getState();
  const conversationId = state.activeConversationId;
  if (!conversationId || state.connection !== 'online') return;
  try {
    const payload = await api.listTasks(conversationId);
    if (!payload || !Array.isArray(payload.tasks)) return;
    if (store.getState().activeConversationId !== conversationId) return;
    const server = payload.tasks.find((item) => item && item.taskId === taskId);
    if (!server) return;
    const status = serverTaskDisplayStatus(server);
    if (!['done', 'error', 'failed', 'cancelled'].includes(status)) {
      scheduleTerminalTaskReconcile(taskId, attempt + 1);
      return;
    }
    syncTaskStatusesFromServer(payload.tasks);
    if (status === 'cancelled') {
      updateTaskStatus(taskId, 'cancelled');
      const now = Date.now();
      store.setState((current) => {
        const runs = current.taskRuns || {};
        const run = runs[taskId];
        const active = current.activeTaskId === taskId;
        if (!run && !active) return {};
        const nextRun = run
          ? {
              ...run,
              terminal: true,
              outcome: 'cancelled',
              status: 'cancelled',
              label: t('timeline.cancelled'),
              finishedAt: run.finishedAt || now,
              lastEventAt: now,
              errorCode: '',
              errorText: '',
            }
          : run;
        return {
          ...(nextRun ? { taskRuns: { ...runs, [taskId]: nextRun } } : {}),
          ...(active ? { agentPhase: 'idle', phaseLabel: t('timeline.cancelled') } : {}),
        };
      });
      if (store.getState().activeTaskId === taskId) {
        clearPendingUser(taskId);
        cleanupPendingSandboxCards(taskId);
      }
      return;
    }
    if (status === 'error' || status === 'failed') {
      updateTaskStatus(taskId, 'error');
      return;
    }
    if (status === 'done') updateTaskStatus(taskId, 'done');
  } catch {
    /* best-effort reconciliation; the terminal event already rendered */
  }
}

async function syncConversationTasks() {
  const conversationId = store.getState().activeConversationId;
  if (!conversationId || store.getState().connection !== 'online') return;
  try {
    const payload = await api.listTasks(conversationId);
    if (!payload || !Array.isArray(payload.tasks)) return;
    if (store.getState().activeConversationId !== conversationId) return;
    const current = store.getState();
    const messages = [...current.messages];
    const knownTexts = new Set(
      messages.filter((m) => m.role === 'agent').map((m) => String(m.text || '').trim()),
    );
    const localRuns = current.taskRuns && typeof current.taskRuns === 'object' ? current.taskRuns : {};
    const localTurns = current.taskTurns && typeof current.taskTurns === 'object' ? current.taskTurns : {};
    const tasksWithAgentMessage = new Set(
      messages
        .filter((m) => m && m.role === 'agent' && String(m.text || '').trim() && m.taskId)
        .map((m) => String(m.taskId)),
    );
    const lastUser = [...messages].reverse().find((m) => m && m.role === 'user');
    const lastUserId = lastUser && lastUser.id ? String(lastUser.id) : '';
    // v70 (P2-6): keep EVERY active server task, not only the last one. Each
    // one gets its own non-terminal run in applyServerTasks; the global
    // activeTaskId/agentPhase below only decides which one the composer shows.
    const activeTasks = [];
    for (const task of payload.tasks) {
      if (!task || typeof task.taskId !== 'string') continue;
      if (RUN_ACTIVE_STATUSES.includes(task.status)) activeTasks.push(task);
      // v63 (P1-3): cap like applyAgentMessage so a >12000-char answer can
      // never be re-appended on every sync.
      const finalText =
        typeof task.finalText === 'string' ? sanitizeText(task.finalText, 12000).trim() : '';
      if (task.status !== 'done' || !finalText) continue;
      // Only backfill a task that has no local answer bubble at all. Old
      // answers from a trimmed/refreshed transcript must not be re-appended
      // at the end of the conversation (out of order).
      if (tasksWithAgentMessage.has(task.taskId)) continue;
      if (knownTexts.has(finalText)) continue;
      // Prove the task owns the LAST user message; only then is appending at
      // the end chronologically correct. No guess -> no backfill.
      const run = localRuns[task.taskId];
      const turnKey = String((run && run.userMessageId) || localTurns[task.taskId] || '');
      // v70 (P2-6): ownership must be explicit (run.userMessageId /
      // taskTurns). A prompt-text match is only a guess and could attach a
      // task started in another tab to this tab's old user turn.
      const owner = turnKey
        ? messages.find((m) => m && m.role === 'user' && m.id === turnKey)
        : null;
      if (!owner || !lastUserId || owner.id !== lastUserId) continue;
      messages.push(ensureMessageGroupId({
        id: uid('m'),
        role: 'agent',
        text: finalText,
        ts: normalizeTimestamp(task.finishedAt || task.updatedAt || task.createdAt, Date.now()),
        seq: nextSeq(),
        taskId: task.taskId,
      }));
      knownTexts.add(finalText);
      tasksWithAgentMessage.add(task.taskId);
    }
    if (messages.length !== current.messages.length) {
      store.setState({ messages: messages.slice(-LIMITS.messages) });
      scheduleHistorySave();
    }
    // v60: seed taskRuns/taskTurns from the server task statuses. A task that
    // already finished must never be rehydrated as running after a refresh.
    const latest = store.getState();
    if (latest.activeConversationId !== conversationId) return;
    const seedPatch = applyServerTasks(latest, payload.tasks, Date.now());
    if (Object.keys(seedPatch).length) store.setState(seedPatch);
    syncTaskStatusesFromServer(payload.tasks);
    const seeded = store.getState();
    const currentRun = seeded.activeTaskId ? (seeded.taskRuns || {})[seeded.activeTaskId] : null;
    const currentLive = Boolean(currentRun && !currentRun.terminal);
    // v63 (P1-8): after applyServerTasks converged stale local runs, no
    // non-terminal run may remain for a non-running conversation.
    const anyLiveRun = Object.values(seeded.taskRuns || {}).some(
      (run) => run && typeof run === 'object' && !run.terminal,
    );
    // Prefer an active server task whose local run is still live (a sticky
    // terminal run must not be presented as running).
    const liveActiveTasks = activeTasks.filter((task) => {
      const run = (seeded.taskRuns || {})[task.taskId];
      return Boolean(run && !run.terminal);
    });
    const latestActive = liveActiveTasks
      .slice()
      .sort((a, b) => {
        const ta = Date.parse(a.startedAt || a.createdAt || '') || 0;
        const tb = Date.parse(b.startedAt || b.createdAt || '') || 0;
        return tb - ta;
      })[0] || null;
    if (activeTasks.length && !currentLive && latestActive) {
      // No live focused task but the gateway still runs at least one: focus
      // the newest active task. All other active tasks keep their own runs.
      const run = (seeded.taskRuns || {})[latestActive.taskId];
      const restoredPhase =
        run && !run.terminal && AGENT_RUNNING_PHASES.includes(run.status)
          ? run.status
          : 'planning';
      store.setState({
        activeTaskId: latestActive.taskId,
        agentPhase: restoredPhase,
        phaseLabel:
          restoredPhase === 'planning'
            ? 'MioAgent 正在运行（后台恢复）'
            : (run && run.label) || 'MioAgent 正在运行（后台恢复）',
      });
    } else if (activeTasks.length && currentLive) {
      // Keep the focused live task; repair a global phase that a late event
      // from another task may have flipped (e.g. running while cancelling).
      const desired = AGENT_RUNNING_PHASES.includes(currentRun.status)
        ? currentRun.status
        : 'planning';
      if (seeded.agentPhase !== desired) {
        store.setState({
          agentPhase: desired,
          phaseLabel: currentRun.label || (desired === 'planning' ? 'MioAgent 正在回复' : ''),
        });
      }
    } else if (!anyLiveRun && isAgentRunningState(seeded)) {
      // No local run is live any more: a late/missed terminal event must not
      // leave the global phase stuck as running.
      store.setState({ agentPhase: 'idle', phaseLabel: '' });
      // v61: same cleanup as a normal task end.
      cleanupPendingSandboxCards();
    }
  } catch {
    /* sync is best-effort */
  }
}

// ---------------------------------------------------------------------------
// v44 — gateway-backed extras that are not part of the local snapshot
// ---------------------------------------------------------------------------
/** Rebuild pending plan reviews / clarification cards from the gateway. */
async function restoreConversationCards() {
  const conversationId = store.getState().activeConversationId;
  if (!conversationId || store.getState().connection !== 'online') return;
  try {
    const [plansPayload, controlPayload] = await Promise.all([
      api.listPlans(conversationId).catch(() => null),
      api.getTaskControl({ conversationId }).catch(() => null),
    ]);
    if (store.getState().activeConversationId !== conversationId) return;
    const planReviews = {};
    const planItems = plansPayload && Array.isArray(plansPayload.items) ? plansPayload.items : [];
    for (const item of planItems) {
      if (!item || typeof item !== 'object') continue;
      const id = sanitizeId(item.id, 180);
      // Only plans that still need a decision are worth restoring: resolved
      // plans have no action buttons and would only clutter the stream.
      if (!id || item.status !== 'draft') continue;
      const steps = [];
      for (const raw of Array.isArray(item.steps) ? item.steps.slice(0, 80) : []) {
        const text = sanitizeText(
          raw && typeof raw === 'object' ? (raw.content !== undefined ? raw.content : raw.text) : raw,
          1200,
        ).trim();
        if (text) steps.push({ content: text });
      }
      planReviews[id] = {
        id,
        taskId: sanitizeId(item.taskId) || '',
        planText: sanitizeText(item.planText, 12000),
        steps,
        status: 'draft',
        updatedAt: Date.now(),
      };
    }
    const questions = {};
    const controlItems = controlPayload && Array.isArray(controlPayload.items) ? controlPayload.items : [];
    for (const task of controlItems) {
      if (!task || typeof task !== 'object' || !Array.isArray(task.questions)) continue;
      const taskId = sanitizeId(task.taskId) || '';
      if (!taskId) continue;
      const pending = [];
      for (const question of task.questions) {
        if (!question || typeof question !== 'object' || question.answer != null) continue;
        const text = sanitizeText(question.question, 2000).trim();
        if (!text) continue;
        pending.push({
          id: sanitizeId(question.id, 180),
          question: text,
          options: Array.isArray(question.options) ? question.options : [],
          allowFreeText: question.allowFreeText !== false,
        });
      }
      if (pending.length) {
        questions[taskId] = { taskId, questions: pending, updatedAt: Date.now() };
      }
    }
    // Merge (live WS events that landed during these awaits win) instead of
    // replacing state outright.
    store.setState((current) => ({
      planReviews: { ...planReviews, ...(current.planReviews || {}) },
      questions: { ...questions, ...(current.questions || {}) },
    }));
  } catch {
    /* restoring cards is best effort; the WS path still fills them live */
  }
}

/** Fetch the active conversation's deliverables into state.artifacts. */
async function refreshConversationArtifacts() {
  const conversationId = store.getState().activeConversationId;
  if (!conversationId || store.getState().connection !== 'online') return;
  try {
    const payload = await api.listArtifacts(conversationId);
    if (store.getState().activeConversationId !== conversationId) return;
    const items = payload && Array.isArray(payload.items) ? payload.items : [];
    store.setState({ artifacts: items });
  } catch {
    /* artifacts are optional; a failure must not disturb the conversation */
  }
}

function syncConversationExtras() {
  void restoreConversationCards();
  void refreshConversationArtifacts();
}

function switchConversation(conversationId) {
  const state = store.getState();
  const target = state.conversations.find((item) => item.id === conversationId);
  if (!target || target.id === state.activeConversationId) return false;
  // v99: a document viewer belongs to the conversation workspace it was
  // opened from; never carry it across a conversation switch.
  try { destroyDocsViewer(); } catch { /* ignore */ }
  flushConversationSave();
  resetConversationRuntime();
  conversationEpoch += 1;
  identity.setConversationId(target.id);
  saveWorkspace(identity.getUserId(), {
    activeId: target.id,
    conversations: store.getState().conversations,
  });
  const workspace = loadWorkspace(identity.getUserId());
  const chosen =
    workspace.conversations.find((item) => item.id === workspace.activeId) ||
    workspace.conversations.find((item) => item.kind === 'main') ||
    workspace.conversations[0];
  if (!chosen) return false;
  identity.setConversationId(chosen.id);
  store.setState((current) => ({
    ...conversationStateFor(chosen),
    conversations: workspace.conversations,
    ui: {
      ...current.ui,
      drawerOpen: false,
      activityOpen: false,
      browserExpanded: false,
      browserError: '',
      sessionError: '',
      sending: false,
      loadingIdeaId: null,
      // v65: switches are per conversation — never carry them across a switch.
      contextOverrides: loadContextOverrides(chosen.id),
    },
  }));
  composer.clear();
  restartControlWs();
  void syncConversationTasks();
  syncConversationExtras();
  return true;
}

function createConversation(rawTitle, seed = null) {
  const state = store.getState();
  if (state.conversations.length >= MAX_CONVERSATIONS) {
    toast(`会话数量已达上限（${MAX_CONVERSATIONS}）。`, 'warn');
    return false;
  }
  // v99: close the old conversation's document viewer before switching.
  try { destroyDocsViewer(); } catch { /* ignore */ }
  flushConversationSave();
  const id = uid('conv');
  const now = Date.now();
  const title = sanitizeConversationTitle(rawTitle);
  const conversations = [
    ...store.getState().conversations,
    { id, kind: 'sub', title, createdAt: now, updatedAt: now },
  ];
  resetConversationRuntime();
  conversationEpoch += 1;
  identity.setConversationId(id);
  // v74: a branched turn seeds the new sub conversation before the switch so
  // conversationStateFor() hydrates exactly those messages.
  if (seed && Array.isArray(seed.messages)) {
    saveConversationState(id, {
      title,
      messages: seed.messages,
      createdAt: now,
      updatedAt: now,
    });
  }
  saveWorkspace(identity.getUserId(), { activeId: id, conversations });
  const workspace = loadWorkspace(identity.getUserId());
  const chosen =
    workspace.conversations.find((item) => item.id === workspace.activeId) ||
    workspace.conversations.find((item) => item.kind === 'main');
  if (!chosen) return false;
  identity.setConversationId(chosen.id);
  store.setState((current) => ({
    ...conversationStateFor(chosen),
    conversations: workspace.conversations,
    ui: {
      ...current.ui,
      drawerOpen: false,
      activityOpen: false,
      browserExpanded: false,
      browserError: '',
      sessionError: '',
      sending: false,
      loadingIdeaId: null,
      // v65: switches are per conversation — never carry them across a switch.
      contextOverrides: loadContextOverrides(chosen.id),
    },
  }));
  composer.clear();
  restartControlWs();
  void syncConversationTasks();
  syncConversationExtras();
  toast(`已建立新会话「${chosen.title}」。`, 'success');
  return true;
}

async function deleteConversation(conversationId) {
  const state = store.getState();
  const target = state.conversations.find((item) => item.id === conversationId);
  if (!target) return false;
  if (target.kind === 'main') {
    toast(t('app.mainCannotDelete'), 'info');
    return false;
  }
  const ok = await ctx.confirm({
    title: t('app.deleteConversationTitle'),
    message: t('app.deleteConversationMessage', { title: target.title }),
    confirmLabel: t('app.deleteConversation'),
    danger: true,
  });
  if (!ok) return false;
  const current = store.getState();
  if (current.activeConversationId === target.id) {
    const main = current.conversations.find((item) => item.kind === 'main');
    if (main) switchConversation(main.id);
  }
  const after = store.getState();
  saveWorkspace(identity.getUserId(), {
    activeId: after.activeConversationId,
    conversations: after.conversations.filter((item) => item.id !== target.id),
  });
  deleteConversationState(target.id);
  try {
    // v65: drop the deleted conversation's context switches too.
    window.localStorage.removeItem(contextOverridesStorageKey(target.id));
  } catch {
    /* storage may be unavailable */
  }
  const workspace = loadWorkspace(identity.getUserId());
  store.setState({
    conversations: workspace.conversations,
    activeConversationId: workspace.activeId,
    conversationId: workspace.activeId,
  });
  toast('已删除会话。', 'success');
  return true;
}

// ---------------------------------------------------------------------------
// REST loaders
// ---------------------------------------------------------------------------
async function refreshHealth() {
  try {
    const payload = await api.getHealth();
    const health = normalizeHealth(payload);
    const prev = store.getState().health;
    store.setState({ health, healthError: '', connection: 'online', activeSessions: health.activeSessions });
    if (!prev || prev.mode !== health.mode || prev.browserAvailable !== health.browserAvailable) {
      addActivity('info', `环境：${health.mode} · browserAvailable=${health.browserAvailable}`, {
        source: 'client',
      });
    }
    return health;
  } catch (error) {
    const message = describeApiError(error);
    store.setState({ health: null, healthError: message, connection: 'offline', activeSessions: 0 });
    toast(`无法连接服务：${message}`, 'warn');
    return null;
  }
}

async function loadCases() {
  store.setState({ casesState: 'loading', casesError: '' });
  try {
    const payload = await api.getCases();
    if (!payload || !Array.isArray(payload.cases)) {
      throw new ApiError('示例数据格式异常。', { code: 'INVALID_RESPONSE' });
    }
    const cases = payload.cases.map(normalizeCase).filter(Boolean).slice(0, 8);
    const unreadCases = {};
    for (const item of cases) unreadCases[item.id] = true;
    store.setState({ cases, casesState: 'ready', unreadCases });
  } catch (error) {
    store.setState({ cases: [], casesState: 'error', casesError: describeApiError(error) });
  }
}

async function refreshSessions() {
  try {
    const payload = await api.getSessions();
    const sessions = payload && Array.isArray(payload.sessions)
      ? payload.sessions.map(normalizeServerSession).filter(Boolean)
      : [];
    store.setState({ serverSessions: sessions });
  } catch {
    /* health covers connectivity */
  }
}

// ---------------------------------------------------------------------------
// WebSocket manager
// ---------------------------------------------------------------------------
let wsSocket = null;
let wsGeneration = 0;
let wsSessionId = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let authRecoveryCount = 0;
let pendingUserEcho = null;
let pendingInterject = null;
let flushingPrompt = false;
const renewingTokens = new Set();

function getOpenSocket() {
  return wsSocket && typeof wsSocket.isOpen === 'function' && wsSocket.isOpen() ? wsSocket : null;
}

function resetWsCounters() {
  reconnectAttempts = 0;
  authRecoveryCount = 0;
}

function closeWs() {
  wsGeneration += 1;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const socket = wsSocket;
  wsSocket = null;
  wsSessionId = null;
  if (socket) {
    try {
      socket.close(1000, 'client closed');
    } catch {
      /* ignore */
    }
  }
  browserCard.resetFrame();
  updateWs({ state: 'idle', error: '', attempts: 0, latencyMs: null });
}

function scheduleReconnect(info) {
  if (reconnectTimer || !wsSessionId) return;
  const session = getLocalSession(wsSessionId);
  if (!session || session.status === 'closed') return;
  reconnectAttempts += 1;
  if (reconnectAttempts > 8) {
    updateWs({ state: 'error', error: '自动重连次数已达上限。' });
    return;
  }
  const delay = Math.min(12000, 600 * 2 ** (reconnectAttempts - 1));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    const id = wsSessionId;
    if (id) openSocketFor(id);
  }, delay);
  if (info && info.reason) {
    updateWs({ error: `连接中断：${info.reason}` });
  }
}

function openSocketFor(sessionId) {
  const session = getLocalSession(sessionId);
  if (!session) {
    updateWs({ state: 'error', error: '会话不存在，无法连接实时画面。' });
    return;
  }
  wsGeneration += 1;
  const generation = wsGeneration;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (wsSocket) {
    const old = wsSocket;
    wsSocket = null;
    try {
      old.close(1000, 'client reconnect');
    } catch {
      /* ignore */
    }
  }
  wsSessionId = sessionId;
  updateWs({
    state: reconnectAttempts > 0 ? 'reconnecting' : 'connecting',
    error: '',
    attempts: reconnectAttempts,
    latencyMs: null,
  });
  browserCard.resetFrame();

  let socket;
  try {
    socket = new MirrorSocket({ sessionId, token: session.token, wsPath: session.wsPath });
  } catch (error) {
    updateWs({ state: 'error', error: describeApiError(error) });
    return;
  }
  wsSocket = socket;

  socket.on('open', () => {
    if (generation !== wsGeneration) return;
    reconnectAttempts = 0;
    authRecoveryCount = 0;
    updateWs({ state: 'open', error: '', attempts: 0 });
    addActivity('info', `实时画面已连接 ${shortId(sessionId, 8)}`, { source: 'client' });
  });
  socket.on('json', (message) => {
    if (generation === wsGeneration) handleServerMessage(message);
  });
  socket.on('frame', (frame) => {
    if (generation === wsGeneration) browserCard.handleFrame(frame);
  });
  socket.on('close', (info) => {
    if (generation !== wsGeneration) return;
    wsSocket = null;
    if (info && info.byUs) return;
    const current = getLocalSession(wsSessionId);
    if (current && current.status === 'closed') {
      updateWs({ state: 'closed', error: '会话已关闭。' });
      return;
    }
    updateWs({ state: 'reconnecting', error: info && info.reason ? info.reason : '' });
    scheduleReconnect(info);
  });
  socket.on('socketError', () => {
    if (generation === wsGeneration) updateWs({ error: '实时连接出错，正在等待重连。' });
  });
  socket.on('latency', (ms) => {
    if (generation === wsGeneration) updateWs({ latencyMs: ms });
  });
  socket.on('stale', () => {
    if (generation !== wsGeneration) return;
    addActivity('warn', '心跳超时，重新连接。', { source: 'client' });
    try {
      socket.close(4000, 'heartbeat timeout');
    } catch {
      /* ignore */
    }
    if (wsSocket === socket) wsSocket = null;
    updateWs({ state: 'reconnecting', error: 'heartbeat timeout' });
    scheduleReconnect({ reason: 'heartbeat timeout' });
  });
  socket.on('protocolError', (error) => {
    if (generation !== wsGeneration) return;
    addActivity('warn', `实时协定异常：${error && error.message ? error.message : '未知错误'}`, {
      source: 'client',
    });
  });

  try {
    socket.connect();
  } catch (error) {
    wsSocket = null;
    const message = describeApiError(error);
    updateWs({ state: 'error', error: message });
    addActivity('error', `实时连接失败：${message}`, { source: 'client' });
  }
}

async function renewSessionToken(sessionId) {
  const session = getLocalSession(sessionId);
  if (!session || renewingTokens.has(sessionId)) return session ? session.token : '';
  renewingTokens.add(sessionId);
  try {
    const payload = await api.renewToken(sessionId, session.token);
    const token = sanitizeToken(payload && payload.token);
    if (!token) throw new ApiError('登录状态续期失败，请重试。', { code: 'INVALID_RESPONSE' });
    updateLocalSession(sessionId, {
      token,
      tokenExpiresAt: typeof payload.tokenExpiresAt === 'string' ? payload.tokenExpiresAt : '',
      authError: '',
    });
    return token;
  } finally {
    renewingTokens.delete(sessionId);
  }
}

async function runAuthorized(sessionId, operation) {
  const session = getLocalSession(sessionId);
  if (!session) {
    throw new ApiError('会话不存在或已销毁。', { status: 404, code: 'SESSION_NOT_FOUND' });
  }
  try {
    return await operation(session.token);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    const token = await renewSessionToken(sessionId);
    return operation(token);
  }
}

async function recoverAuth() {
  const state = store.getState();
  if (!state.activeSessionId || authRecoveryCount >= 2) return;
  authRecoveryCount += 1;
  try {
    const token = await renewSessionToken(state.activeSessionId);
    const session = getLocalSession(state.activeSessionId);
    if (session) openSocketFor(state.activeSessionId);
    if (token) addActivity('info', '连接已续期，正在重新连接。', { source: 'client' });
  } catch (error) {
    updateWs({ state: 'error', error: `登录状态续期失败：${describeApiError(error)}` });
  }
}

// ---------------------------------------------------------------------------
// v3.2 sandbox control WebSocket (tool-level, agent-decided)
// A dedicated WS is required: `sandbox.request` is emitted mid-task, before
// any browser session exists, so the per-session MirrorSocket is not open yet.
// The token is short-lived and carried in the WS path; never persisted.
// ---------------------------------------------------------------------------
let controlWs = null;
let controlWsGeneration = 0;
let controlReconnectTimer = null;
let controlWsAttempts = 0;
let lastControlWsDropWarnAt = 0;

function closeControlWs() {
  controlWsGeneration += 1;
  if (controlReconnectTimer) {
    clearTimeout(controlReconnectTimer);
    controlReconnectTimer = null;
  }
  const socket = controlWs;
  controlWs = null;
  if (socket) {
    try { socket.close(1000, 'client closed'); } catch { /* ignore */ }
  }
}

function scheduleControlReconnect() {
  if (controlReconnectTimer) return;
  controlWsAttempts += 1;
  // Retry indefinitely with capped backoff: the control endpoint may only
  // become available after the gateway is upgraded; a failed attempt must
  // not block chat. Backoff caps at 15s, and a successful open resets it.
  const delayMs = Math.min(15000, 800 * 2 ** Math.min(controlWsAttempts - 1, 5));
  controlReconnectTimer = setTimeout(() => {
    controlReconnectTimer = null;
    connectControlWs();
  }, delayMs);
}

async function connectControlWs() {
  // Re-acquire a token every time. If the gateway has not implemented the
  // control endpoint yet, fail silently: the main chat flow is unaffected.
  try {
    const payload = await api.createSandboxControl();
    const token = typeof payload && typeof payload.token === 'string' ? payload.token : '';
    const convId = identity.getConversationId();
    const wsPath = `/ws/mirror/control/${encodeURIComponent(convId)}`;
    if (!token) throw new Error('invalid control channel');
    if (!window.location || !window.location.host) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}${wsPath}`;
    const generation = ++controlWsGeneration;
    // Session-level auth: token is bound to the conversationId in the path.
    // Offer ONLY the bearer subprotocol. The gateway now echoes every accepted
    // protocol it was offered; offering mirror-v1 as well makes the server
    // return two Sec-WebSocket-Protocol values, which browsers reject (the
    // spec requires the server to select exactly one).
    const socket = new WebSocket(url, [`bearer.${token}`]);
    controlWs = socket;
    socket.addEventListener('open', () => {
      if (generation !== controlWsGeneration) return;
      controlWsAttempts = 0;
      // v61: a sandbox.request broadcast may have been missed while the
      // control channel was connecting/reconnecting — reconcile immediately.
      void syncPendingSandboxRequests('control-open');
    });
    socket.addEventListener('message', (event) => {
      if (generation !== controlWsGeneration || typeof event.data !== 'string') return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!message || typeof message.type !== 'string') return;
      // The control channel's own `hello` is not a browser session handshake;
      // feeding it to the session hello handler would corrupt the active state.
      if (message.type === 'hello' && message.channel === 'sandbox.control') return;
      // In auto mode there is no browser session (no MirrorSocket), so ALL
      // agent events (chat.message/agent.phase/task.step/activity.log) arrive
      // over this control channel. Forward everything to the central handler;
      // handleServerMessage() also emits sandbox.* into the sandbox bus.
      handleServerMessage(message);
    });
    socket.addEventListener('close', () => {
      if (generation !== controlWsGeneration) return;
      controlWs = null;
      // v61: low-key observability; throttled so a reconnect loop cannot flood
      // the activity log. The next successful open pulls the pending list.
      const now = Date.now();
      if (now - lastControlWsDropWarnAt > 30000) {
        lastControlWsDropWarnAt = now;
        addActivity('warn', '审批事件通道断开，正在自动重连并补拉待审批申请。', { source: 'client' });
      }
      scheduleControlReconnect();
    });
    socket.addEventListener('error', () => { /* close handler drives reconnect */ });
  } catch {
    scheduleControlReconnect();
  }
}

// Identity changes (user/conversation switch) change the fan-out scope, so the
// control socket must be reconnected with fresh identity headers/token.
function restartControlWs() {
  closeControlWs();
  controlWsAttempts = 0;
  connectControlWs();
}

// ---------------------------------------------------------------------------
// v61 — approval-card recovery
// The approval card is pushed over the control WS. That push can be missed
// (channel still connecting, a dropped socket, transient page state) and an
// approval pending on the gateway has no retry of its own. Pulling the
// owner-scoped pending list on boot, on every control (re)connect and while a
// task runs makes a missed card recoverable instead of silently timing out.
// ---------------------------------------------------------------------------
const PENDING_SANDBOX_POLL_MS = 5000;
let pendingSandboxPollTimer = null;
// v63 (P1-6): single-flight per conversation. A poll still in flight for the
// previous conversation must not block the new conversation's immediate pull.
const pendingSandboxPollInFlight = new Set();
let pendingSandboxLastPollError = '';

function activeSandboxConversationId() {
  const state = store.getState();
  const id =
    (identity && typeof identity.getConversationId === 'function' ? identity.getConversationId() : '') ||
    state.activeConversationId ||
    state.conversationId ||
    '';
  return typeof id === 'string' ? id : '';
}

function syncPendingSandboxRequests(reason = 'poll') {
  const conversationId = activeSandboxConversationId();
  if (!conversationId) return Promise.resolve({ mounted: 0, pruned: 0, skipped: 0, error: null });
  if (pendingSandboxPollInFlight.has(conversationId)) {
    return Promise.resolve({ mounted: 0, pruned: 0, skipped: 0, error: null, inFlight: true });
  }
  const epoch = conversationEpoch;
  // v63 (P1-6): the list is authoritative. Cards mounted after this request
  // started are never pruned by its (possibly stale) response.
  const startedAt = Date.now();
  pendingSandboxPollInFlight.add(conversationId);
  return api
    .listPendingSandboxRequests(conversationId)
    .then((payload) => {
      if (epoch !== conversationEpoch || activeSandboxConversationId() !== conversationId) {
        return { mounted: 0, pruned: 0, skipped: 0, error: null };
      }
      const items = payload && Array.isArray(payload.items) ? payload.items : [];
      const runState = store.getState();
      const taskRuns =
        runState.taskRuns && typeof runState.taskRuns === 'object' ? runState.taskRuns : {};
      const isTaskTerminal = (taskId) =>
        Boolean(taskRuns[taskId] && taskRuns[taskId].terminal === true);
      const result = mountPendingSandboxRequests(items, api, {
        isTaskTerminal,
        conversationId,
      });
      // Reconcile both directions: a still-pending card whose request vanished
      // from the list (decided/expired while the WS event was lost) is removed;
      // a card for an already-terminal task is removed even if the gateway
      // still reports the request as pending (it does not expire on cancel).
      const keepIds = new Set();
      for (const request of items) {
        if (!request || typeof request !== 'object') continue;
        const requestId = String(request.requestId || request.sandboxRequestId || '');
        if (!requestId) continue;
        const taskId = String(request.taskId || '');
        if (taskId && isTaskTerminal(taskId)) continue;
        keepIds.add(requestId);
      }
      const pruned = prunePendingSandboxCards(keepIds, startedAt, { conversationId });
      if (pruned > 0) {
        addActivity('info', `已撤回 ${pruned} 张过期的待审批沙盒卡。`, { source: 'client' });
      }
      if (result.error) {
        addActivity('warn', `审批卡挂载失败（${reason}）：${describeApiError(result.error)}`, {
          source: 'client',
        });
      }
      pendingSandboxLastPollError = '';
      return { ...result, pruned };
    })
    .catch((error) => {
      // De-duplicated: a 5s poll must not flood the activity log while the
      // gateway is briefly unreachable.
      const message = describeApiError(error);
      if (reason !== 'poll' || pendingSandboxLastPollError !== message) {
        addActivity('warn', `待审批申请补拉失败（${reason}）：${message}`, { source: 'client' });
      }
      pendingSandboxLastPollError = message;
      return { mounted: 0, pruned: 0, skipped: 0, error: null };
    })
    .finally(() => {
      pendingSandboxPollInFlight.delete(conversationId);
    });
}

function startPendingSandboxWatch() {
  if (pendingSandboxPollTimer) return;
  pendingSandboxPollTimer = setInterval(() => {
    const state = store.getState();
    if (state.connection !== 'online') return;
    if (!isAgentRunningState(state)) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void syncPendingSandboxRequests('poll');
  }, PENDING_SANDBOX_POLL_MS);
}

function cleanupPendingSandboxCards(taskId = '') {
  try {
    // v68 (P2-8): only this conversation's card(s) for the finished task (or
    // the active task when the caller has no id) are stale. Other
    // conversations and other tasks keep their pending approval cards.
    const scope = {};
    const conversationId = activeSandboxConversationId();
    if (conversationId) scope.conversationId = conversationId;
    const id = sanitizeId(taskId) || sanitizeId(store.getState().activeTaskId);
    if (id) scope.taskId = id;
    const removed = releasePendingSandboxCards(scope);
    if (removed > 0) {
      addActivity('info', `已清理 ${removed} 张残留的待审批沙盒卡。`, { source: 'client' });
    }
  } catch {
    /* cleanup must never break task handling */
  }
}

// ---------------------------------------------------------------------------
// Server messages
// ---------------------------------------------------------------------------
function ensureTask(taskId, title) {
  let task = store.getState().tasks.find((item) => item.taskId === taskId);
  if (!task) {
    task = {
      taskId,
      title: sanitizeInline(title, 160) || '浏览任务',
      createdAt: Date.now(),
      status: 'running',
      seq: nextSeq(),
    };
    store.setState((state) => ({ tasks: [...state.tasks, task].slice(-LIMITS.tasks) }));
  }
  return task;
}

/**
 * v68 (P2-2): state.tasks[].status used to be written once at creation and
 * never updated, so the activity page showed stale queued/running statuses.
 * Keep the display status in sync with the authoritative run lifecycle.
 */
function updateTaskStatus(taskId, status) {
  const id = sanitizeId(taskId);
  const nextStatus = sanitizeInline(status, 40);
  if (!id || !nextStatus) return;
  store.setState((current) => {
    const index = current.tasks.findIndex((item) => item && item.taskId === id);
    if (index === -1 || current.tasks[index].status === nextStatus) return {};
    const tasks = current.tasks.slice();
    tasks[index] = { ...tasks[index], status: nextStatus };
    return { tasks };
  });
}

/**
 * v95 (N2): a cancelled task can arrive as phase:'error' with an ABORTED /
 * TASK_CANCELLED code, or as an explicit cancelled flag/phase. Recognize
 * those shapes so remote/API cancellations map to the cancelled terminal
 * state instead of a failed one.
 */
function isCancelSignalText(value) {
  const text = String(value == null ? '' : value).trim().toUpperCase();
  return (
    text === 'ABORTED' ||
    text === 'ABORT' ||
    text === 'CANCELLED' ||
    text === 'CANCELED' ||
    text === 'TASK_CANCELLED' ||
    text === 'TASK_CANCELED' ||
    text === 'USER_CANCELLED' ||
    text === 'USER_CANCELED'
  );
}

function isCancellationPhaseMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.cancelled === true || message.canceled === true || message.aborted === true) return true;
  const rawPhase = String(message.phase || '').trim().toLowerCase();
  if (rawPhase === 'cancelled' || rawPhase === 'canceled' || rawPhase === 'aborted') return true;
  const status = String(message.status || '').trim().toLowerCase();
  if (status === 'cancelled' || status === 'canceled' || status === 'aborted') return true;
  return (
    isCancelSignalText(message.code) ||
    isCancelSignalText(message.errorCode) ||
    isCancelSignalText(message.error) ||
    isCancelSignalText(message.message) ||
    isCancelSignalText(message.label)
  );
}

// v3.2: tool-level sandbox lifecycle handlers (see handleServerMessage below).
const sandboxReadyResolutions = new Map();

function registerSandboxSessionFromPayload(payload, label = t('app.sandbox.browserLabel')) {
  const session = sessionFromPayload(payload, label);
  const existing = getLocalSession(session.sessionId);
  if (existing && existing.token === session.token) return session;
  registerSession(session);
  addActivity('info', t('app.sandbox.started', { id: shortId(session.sessionId, 8) }), { source: 'server' });
  refreshSessions();
  refreshHealth();
  if (window.matchMedia && window.matchMedia('(min-width: 1100px)').matches) {
    updateUi({ browserPanelVisible: true });
  }
  return session;
}

/**
 * v65: the v64 control-channel fix deliberately strips token/sessionId/wsPath
 * from `sandbox.ready`. The owner-scoped GET /api/mirror/sandbox/:requestId
 * response is now the only place the UI can obtain the browser credentials.
 * Retry while the approved session is still being attached. Missing/ended
 * credentials degrade silently; only a real lookup failure for an approval
 * made on this page surfaces a hint. The shared promise never rejects.
 */
function sandboxCredentialError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function resolveSandboxReadyCredentials(requestId) {
  const id = sanitizeId(requestId);
  if (!id) return null;
  // The shared entry is already a handled, never-rejecting promise: sandbox.ready
  // can arrive on more than one channel (control WS + session socket/viewport),
  // and a second caller must not receive the raw in-flight rejection.
  if (sandboxReadyResolutions.has(id)) return sandboxReadyResolutions.get(id);
  const ownerUser = identity.getUserId();
  const ownerConversation = identity.getConversationId();
  const localApproval = isLocalSandboxApproval(id);
  const pending = (async () => {
    let lastError = null;
    const delays = [0, 350, 800, 1600];
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      if (delays[attempt] > 0) {
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
      try {
        const payload = await api.getSandboxRequest(id);
        if (!payload || payload.ok === false) {
          throw new ApiError(t('app.sandbox.requestUnreadable'), { code: 'INVALID_RESPONSE' });
        }
        // Never register credentials into a different user/conversation when
        // the user switched while this request was in flight.
        if (
          identity.getUserId() !== ownerUser
          || identity.getConversationId() !== ownerConversation
        ) {
          return null;
        }
        const sessionId = sanitizeId(payload.sessionId);
        const token = sanitizeToken(payload.token);
        if (sessionId && token) {
          registerSandboxSessionFromPayload(payload, t('app.sandbox.browserLabel'));
          return payload;
        }
        const ended = ['denied', 'expired', 'cancelled'].includes(String(payload.status || ''));
        lastError = ended
          ? sandboxCredentialError(
              'SANDBOX_REQUEST_ENDED',
              t('app.sandbox.credentialRequestEnded', { status: payload.status }),
            )
          : sandboxCredentialError('SANDBOX_CREDENTIALS_NOT_READY', t('app.sandbox.credentialsNotReady'));
        if (ended) break;
      } catch (error) {
        // getSandboxRequest() rejection is fully caught here; the loop retries
        // and the final failure is classified below.
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : sandboxCredentialError('SANDBOX_CREDENTIALS_NOT_READY', t('app.sandbox.credentialsFailed'));
  })();
  const handled = pending.then(
    (payload) => payload,
    (error) => {
      const code = error && typeof error === 'object' ? String(error.code || '') : '';
      // Missing credentials / ended requests / vanished requests are normal
      // degradation (e.g. a raw API approve with no parked browser acquire):
      // no toast, no error activity, no rejection.
      const expectedDegradation =
        code === 'SANDBOX_CREDENTIALS_NOT_READY'
        || code === 'SANDBOX_REQUEST_ENDED'
        || code === 'INVALID_RESPONSE'
        || Boolean(error && Number(error.status) === 404);
      // Only a real lookup failure for an approval made on this page is worth
      // surfacing; external/other-page approvals stay silent.
      if (!expectedDegradation && localApproval) {
        try {
          const detail = describeApiError(error);
          addActivity('error', t('app.sandbox.credentialLookupFailed', { detail }), { source: 'server' });
          toast(t('app.sandbox.approvedCredentialFailed', { detail }), 'error');
        } catch {
          /* a notification failure must not turn into an unhandled rejection */
        }
      }
      return null;
    },
  ).finally(() => {
    sandboxReadyResolutions.delete(id);
    // Do not repeat the local-approval hint if the same ready event is replayed.
    localSandboxApprovals.delete(id);
  });
  sandboxReadyResolutions.set(id, handled);
  return handled;
}

function onSandboxReady(message) {
  const payload = message.payload && typeof message.payload === 'object' ? message.payload : message;
  const requestId = sanitizeId(message.requestId || payload.requestId);
  const sessionId = sanitizeId(message.sessionId || payload.sessionId);
  const token = sanitizeToken(message.token || payload.token);
  // MirrorSocket / legacy events may still carry credentials; the redacted
  // control channel does not, so fall back to GET /api/mirror/sandbox/:id.
  if (sessionId && token) {
    try {
      registerSandboxSessionFromPayload({ ...payload, sessionId, token }, t('app.sandbox.browserLabel'));
    } catch (error) {
      addActivity(
        'error',
        t('app.sandbox.registerFailed', { detail: describeApiError(error) }),
        { source: 'server' },
      );
    }
    return;
  }
  if (!requestId) {
    addActivity('warn', t('app.sandbox.missingRequestId'), { source: 'server' });
    return;
  }
  // Never leave a rejecting promise behind: the resolver degrades silently.
  void resolveSandboxReadyCredentials(requestId).catch(() => null);
}

// v3.2 sandbox.idle (10-minute TTL): keep the card mounted; show a light hint.
function onSandboxIdle(message) {
  const sessionId = sanitizeId(message.sessionId);
  const ttlSec = Number(message.ttlSec);
  const minutes = Number.isFinite(ttlSec) && ttlSec > 0 ? Math.max(1, Math.round(ttlSec / 60)) : 10;
  store.setState((state) => ({
    sandboxIdle: { sessionId, ttlSec, minutes, at: Date.now() },
  }));
  addActivity('info', t('app.sandbox.idle', { minutes }), { source: 'server' });
}

// v63 (P1-5): see state/dedup.js. The key includes type + taskId + entity id +
// a stable hash of the full (normalized) payload, so a same-messageId event in
// another task, a sandbox.ready that gains its sessionId/token, or two events
// that only differ by ISO timestamp are not mistaken for replays. Clear it on
// conversation/user switches (resetConversationRuntime).
const serverEventDedup = createServerEventDeduper();
function isDuplicateServerEvent(message) {
  return serverEventDedup.isDuplicate(message);
}

function handleServerMessage(message) {
  if (!message || typeof message !== 'object') return;
  // The same event may arrive on both the control WS and a MirrorSocket.
  // Drop short-window duplicates so a chat bubble/task step never renders twice.
  if (isDuplicateServerEvent(message)) return;

  // v3.2 tool-level sandbox events arrive over WS (fanned out by tenant/user/
  // conversation). Forward every `sandbox.*` message to the sandbox event bus
  // so the approval card and the on-demand browser viewport react without
  // coupling createTask() to the approval flow. This is the ONLY path for
  // sandbox.request in `auto` mode: the agent requests a browser mid-task.
  if (typeof message.type === 'string' && message.type.startsWith('sandbox.')) {
    try {
      emitSandboxEvent({
        ...message,
        conversationId:
          sanitizeId(message.conversationId) || activeSandboxConversationId(),
      });
    } catch {
      /* a broken sandbox listener must not break WS handling */
    }
    // sandbox.request / denied / release are fully handled by the bus listeners.
    if (message.type !== 'sandbox.ready' && message.type !== 'sandbox.idle') return;
  }

  const state = store.getState();
  switch (message.type) {
    case 'sandbox.ready':
      onSandboxReady(message);
      break;
    case 'sandbox.idle':
      onSandboxIdle(message);
      break;
    case 'hello': {
      const session = getLocalSession(state.activeSessionId);
      if (!session) break;
      const helloSessionId = sanitizeId(message.sessionId);
      if (helloSessionId && helloSessionId !== session.sessionId) {
        addActivity('warn', '实时画面的会话信息与当前对话不一致。', { source: 'server' });
      }
      const quality = normalizeQuality(message.quality, state.quality.preset);
      updateLocalSession(session.sessionId, {
        status: 'active',
        viewport: normalizeViewport(message.viewport),
        quality,
      });
      store.setState((current) => ({
        quality: {
          ...current.quality,
          preset: quality,
          ...(quality === 'custom' ? {} : { custom: QUALITY_VALUE[quality] || 70 }),
        },
      }));
      break;
    }
    case 'status': {
      // v4.2 / v44: gateway back-pressure notices arrive wrapped as a generic
      // status event (input_throttled). They are informational, never failures.
      // This used to be a second, unreachable `case 'status'`.
      if (message.status === 'input_throttled' || message.code === 'RATE_LIMITED') {
        addActivity('debug', message.message || '输入频率限流，已丢弃部分输入。', { source: 'server' });
        break;
      }
      const status = sanitizeInline(message.status, 40) || 'unknown';
      const session = getLocalSession(state.activeSessionId);
      if (session) updateLocalSession(session.sessionId, { status });
      if (status === 'closed') {
        updateWs({ state: 'closed', error: '会话已关闭。' });
        const socket = wsSocket;
        wsSocket = null;
        if (socket) {
          try {
            socket.close(1000, 'session closed');
          } catch {
            /* ignore */
          }
        }
      }
      break;
    }
    case 'agent.phase': {
      // v44: the gateway also emits `running` (task started) and `cancelling`
      // (cancel requested). They used to be filtered down to idle.
      const allowed = [
        'idle', 'planning', 'running', 'browsing', 'awaiting_approval',
        'human_control', 'cancelling', 'done', 'error',
      ];
      const rawPhase = allowed.includes(message.phase) ? message.phase : 'idle';
      const rawPhaseText = String(message.phase || '').trim().toLowerCase();
      const cancelPhase =
        rawPhaseText === 'cancelled' ||
        rawPhaseText === 'canceled' ||
        rawPhaseText === 'aborted' ||
        (rawPhase === 'error' && isCancellationPhaseMessage(message));
      const phase = cancelPhase ? 'cancelled' : rawPhase;
      const labels = {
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
      // v60: per-task run state machine. The global agentPhase is ONLY driven
      // by the active task (or legacy events without taskId); a late terminal
      // from an old task updates its own run and nothing global.
      const now = Date.now();
      const rawTaskId = sanitizeId(message.taskId);
      const ownsGlobal = phaseTargetsActive(state, message);
      const targetTaskId = rawTaskId || sanitizeId(state.activeTaskId);
      const prevRun = targetTaskId ? (state.taskRuns || {})[targetTaskId] : null;
      // Once a run is terminal (local cancel, done, failed), late events for
      // it — terminal or not — never touch the global phase again.
      const lateTerminal = Boolean(prevRun && prevRun.terminal);
      // v67: a non-final `done` is DSH's per-turn `status.turn_end` mapped by
      // CORE; it is not the end of the task attempt. Only an explicit final
      // done or an error phase may finish the global phase / flush the queue.
      const isFinal = message.final === true;
      const endsTask = phase === 'error' || (phase === 'done' && isFinal) || phase === 'cancelled';
      // applyPhaseEvent has no cancelled phase; feed an explicit cancelled/
      // aborted phase as an error so the run is created/updated, then the
      // block below rewrites its terminal outcome to cancelled.
      const runMessage = phase === 'cancelled' && rawPhase !== 'error'
        ? { ...message, phase: 'error' }
        : message;
      const runPatch = applyPhaseEvent(state, runMessage, now);
      // applyPhaseEvent only knows failed/done; for a cancellation-coded final
      // event override the run to the cancelled terminal outcome so taskRuns,
      // the chat timeline and the activity card all agree.
      if (phase === 'cancelled' && targetTaskId && runPatch && runPatch.taskRuns) {
        const cancelledRun = runPatch.taskRuns[targetTaskId];
        if (cancelledRun) {
          runPatch.taskRuns = {
            ...runPatch.taskRuns,
            [targetTaskId]: {
              ...cancelledRun,
              terminal: true,
              outcome: 'cancelled',
              status: 'cancelled',
              label:
                sanitizeInline(message.label, 120) ||
                (cancelledRun.label && cancelledRun.label !== '发生错误' ? cancelledRun.label : t('timeline.cancelled')),
              finishedAt: cancelledRun.finishedAt || now,
              lastEventAt: now,
              errorCode: '',
              errorText: '',
            },
          };
        }
      }
      const nextPatch = { ...runPatch };
      if (ownsGlobal && !lateTerminal && !(phase === 'done' && !isFinal)) {
        nextPatch.agentPhase = phase === 'cancelled' ? 'idle' : phase;
        nextPatch.phaseLabel = phase === 'cancelled'
          ? (sanitizeInline(message.label, 120) || t('timeline.cancelled'))
          : (sanitizeInline(message.label, 120) || labels[phase]);
      }
      if (Object.keys(nextPatch).length) store.setState(nextPatch);
      if (targetTaskId && !lateTerminal) {
        const runAfter =
          (nextPatch.taskRuns && nextPatch.taskRuns[targetTaskId]) ||
          ((store.getState().taskRuns || {})[targetTaskId] || null);
        if (runAfter && runAfter.terminal) {
          attachTaskMetaToAgentMessage(targetTaskId, runAfter);
        }
        const taskStatus =
          phase === 'cancelled'
            ? 'cancelled'
            : phase === 'error'
              ? 'error'
              : phase === 'done'
                ? (isFinal ? 'done' : '')
                : phase === 'human_control'
                  ? 'running'
                  : phase === 'idle'
                    ? ''
                    : phase;
        if (taskStatus) updateTaskStatus(targetTaskId, taskStatus);
        if (endsTask) scheduleTerminalTaskReconcile(targetTaskId);
      }
      if (ownsGlobal && !lateTerminal && endsTask) {
        clearPendingUser(targetTaskId);
        void flushPendingPrompt();
        // v44: a finished task may have produced deliverables.
        void refreshConversationArtifacts();
        // v3.2 tool-level sandbox: keep the browser card mounted on task end.
        // The backend emits `sandbox.idle` with a 10-minute TTL; only
        // `sandbox.release` (user reclaim) actually unmounts the card.
        // v61: a card still waiting for a decision when the task is over is
        // stale — clean it up; settled/approved cards are retained.
        cleanupPendingSandboxCards(targetTaskId);
      }
      break;
    }
    case 'agent.grade': {
      // v5.5 — independent rubric-grader verdict. Stored per taskId outside
      // the answer; the chat stream shows it in a standalone card that never
      // modifies the original reply. Unknown/missing fields stay absent so
      // the UI honestly renders 未验收 instead of a pass.
      const gradeTaskId =
        sanitizeId(message.taskId) || sanitizeId(state.activeTaskId) || '';
      if (!gradeTaskId) break;
      const rawGrade =
        message.grade && typeof message.grade === 'object' && !Array.isArray(message.grade)
          ? message.grade
          : null;
      const source = rawGrade && typeof rawGrade === 'object' ? rawGrade : message;
      const pick = (key) => (source[key] !== undefined ? source[key] : message[key]);
      const rawVerdict = pick('verdict');
      const criteria = Array.isArray(source.criteria)
        ? source.criteria
        : Array.isArray(message.criteria)
          ? message.criteria
          : [];
      const gotchas = Array.isArray(source.gotchas)
        ? source.gotchas
        : Array.isArray(message.gotchas)
          ? message.gotchas
          : [];
      const grade = {
        taskId: gradeTaskId,
        conversationId:
          sanitizeId(pick('conversationId')) ||
          sanitizeId(message.conversationId) ||
          state.activeConversationId ||
          '',
        success: pick('success'),
        verdict:
          typeof rawVerdict === 'string' ||
          (rawVerdict && typeof rawVerdict === 'object' && !Array.isArray(rawVerdict))
            ? rawVerdict
            : '',
        score: pick('score'),
        failureReason:
          typeof pick('failureReason') === 'string' ? pick('failureReason') : '',
        criteria: criteria.slice(0, 20),
        gotchas: gotchas.slice(0, 10),
        injectionDetected: pick('injectionDetected') === true,
        createdAt: typeof pick('createdAt') === 'string' ? pick('createdAt') : '',
        updatedAt: typeof pick('updatedAt') === 'string' ? pick('updatedAt') : '',
      };
      store.setState((current) => {
        const next = { ...(current.grades || {}), [gradeTaskId]: grade };
        const keys = Object.keys(next);
        for (const key of keys.slice(0, Math.max(0, keys.length - 60))) delete next[key];
        return { grades: next };
      });
      break;
    }
    case 'agent.plan': {
      // v3.6 Plan Mode: todo_write snapshots are stored per task so the plan
      // card updates in place as steps complete.
      const taskId = sanitizeId(message.taskId) || state.activeTaskId || 'agent-task';
      const rawTodos = Array.isArray(message.todos) ? message.todos : [];
      const todos = [];
      for (const item of rawTodos.slice(0, 40)) {
        if (!item || typeof item !== 'object') continue;
        const content = sanitizeText(item.content, 300).trim();
        if (!content) continue;
        const status = ['pending', 'in_progress', 'completed'].includes(item.status)
          ? item.status
          : 'pending';
        todos.push({ content, status });
      }
      if (!todos.length) break;
      store.setState((current) => ({
        plans: {
          ...(current.plans || {}),
          [taskId]: { taskId, todos, updatedAt: Date.now() },
        },
      }));
      break;
    }
    case 'agent.question': {
      // v3.8 — clarification questions raised mid-task. Stored by taskId so
      // chat-stream can render an ask-card inside that task's run group.
      const taskId = sanitizeId(message.taskId) || state.activeTaskId || 'agent-task';
      const rawQuestions = Array.isArray(message.questions) ? message.questions : [];
      const questions = [];
      for (const item of rawQuestions.slice(0, 20)) {
        if (!item || typeof item !== 'object') continue;
        const qid = sanitizeId(item.id || item.questionId, 180);
        const text = sanitizeText(item.question || item.text, 2000).trim();
        if (!text) continue;
        const rawOptions = Array.isArray(item.options) ? item.options : [];
        const options = [];
        for (const option of rawOptions.slice(0, 12)) {
          if (option && typeof option === 'object') {
            const label = sanitizeInline(option.label || option.text || option.value, 300);
            if (!label) continue;
            options.push({
              label,
              ...(option.description ? { description: sanitizeText(option.description, 600) } : {}),
            });
          } else {
            const label = sanitizeInline(option, 300);
            if (label) options.push(label);
          }
        }
        questions.push({
          id: qid,
          question: text,
          options,
          allowFreeText: item.allowFreeText !== false,
          ...(item.answer != null ? { answer: item.answer } : {}),
        });
      }
      if (!questions.length) break;
      store.setState((current) => ({
        questions: {
          ...(current.questions || {}),
          [taskId]: { taskId, questions, updatedAt: Date.now() },
        },
      }));
      break;
    }
    case 'plan.draft': {
      // v3.8 — Plan Mode draft awaiting approval. Kept separate from the v3.6
      // todo snapshot in state.plans so the existing .plan-card stays intact.
      const id = sanitizeId(message.id, 180);
      if (!id) break;
      const rawSteps = Array.isArray(message.steps) ? message.steps : [];
      const steps = [];
      for (const item of rawSteps.slice(0, 80)) {
        if (item && typeof item === 'object') {
          const text = sanitizeText(item.content !== undefined ? item.content : item.text, 1200).trim();
          if (text) steps.push({ content: text });
        } else {
          const text = sanitizeText(item, 1200).trim();
          if (text) steps.push({ content: text });
        }
      }
      const plan = {
        id,
        taskId: sanitizeId(message.taskId) || state.activeTaskId || '',
        planText: sanitizeText(message.planText || message.text, 12000),
        steps,
        status: ['draft', 'approved', 'rejected'].includes(message.status) ? message.status : 'draft',
        updatedAt: Date.now(),
      };
      store.setState((current) => ({
        planReviews: { ...(current.planReviews || {}), [id]: plan },
      }));
      break;
    }
    case 'knowledge.applied': {
      // v5.1: the gateway injects personal-history snippets into the prompt
      // prefix and broadcasts this event right before the agent answer. Keep
      // the hits per taskId so chat-stream can show 《title》 chips on the
      // bubble that belongs to this run.
      const taskId = sanitizeId(message.taskId) || state.activeTaskId || 'agent-task';
      const rawHits = Array.isArray(message.hits) ? message.hits : [];
      const hits = [];
      for (const hit of rawHits.slice(0, 8)) {
        if (!hit || typeof hit !== 'object') continue;
        const title = sanitizeInline(hit.title, 200);
        const snippet = sanitizeText(hit.snippet, 1200);
        if (!title && !snippet) continue;
        hits.push({
          sourceId: sanitizeId(hit.sourceId, 180) || '',
          title: title || '未命名资料',
          sourceType: sanitizeInline(hit.sourceType, 40) || '',
          snippet,
        });
      }
      if (!hits.length) break;
      store.setState((current) => {
        const next = {
          ...(current.knowledgeApplied || {}),
          [taskId]: {
            taskId,
            hits,
            ts: normalizeTimestamp(message.ts, Date.now()),
          },
        };
        const keys = Object.keys(next);
        for (const key of keys.slice(0, Math.max(0, keys.length - 40))) delete next[key];
        return { knowledgeApplied: next };
      });
      break;
    }
    case 'chat.delta': {
      // v109-stream: live token append. The gateway keeps chat.delta out of the
      // messageIndex counter, so this messageId is the one the committed
      // snapshot (chat.message) later reuses and replaces.
      const delta = sanitizeText(message.delta, 12000);
      if (!delta) break;
      const msgTaskId = sanitizeId(message.taskId) || sanitizeId(state.activeTaskId);
      clearPendingUser(msgTaskId);
      applyAgentMessage({
        messageId: message.messageId || message.id,
        text: '',
        delta,
        stream: 'delta',
        ts: message.ts,
        taskId: message.taskId,
        groupId: message.groupId,
      });
      // v60: a streaming chunk counts as liveness for its task run too.
      if (msgTaskId) {
        store.setState((current) => touchRun(current, msgTaskId, {}, Date.now()));
      }
      break;
    }
    case 'chat.message': {
      const role = sanitizeRole(message.role);
      const text = sanitizeText(message.text, 12000).trim();
      const delta = sanitizeText(message.delta, 12000);
      if (!text && !delta) break;
      if (role === 'agent') {
        const msgTaskId = sanitizeId(message.taskId) || sanitizeId(state.activeTaskId);
        // Only the pending marker of THIS task's turn is cleared (P2-6).
        clearPendingUser(msgTaskId);
        applyAgentMessage({
          messageId: message.messageId || message.id,
          text,
          delta,
          stream: message.stream,
          ts: message.ts,
          suggestions: message.suggestions || message.options,
          taskId: message.taskId,
          groupId: message.groupId,
          ...eventUsageFields(message),
          finishedAt: message.finishedAt,
        });
        // v60: any agent message counts as liveness for its task run.
        if (msgTaskId) {
          store.setState((current) => touchRun(current, msgTaskId, {}, Date.now()));
        }
        break;
      }
      if (
        role === 'user' &&
        pendingUserEcho &&
        pendingUserEcho.text === text &&
        Date.now() - pendingUserEcho.ts < 15000
      ) {
        pendingUserEcho = null;
        break;
      }
      appendMessage({
        id: uid('m'),
        role,
        text: text || delta,
        ts: normalizeTimestamp(message.ts, Date.now()),
        seq: nextSeq(),
      });
      break;
    }
    case 'thinking':
    case 'reasoning':
    case 'agent.thinking':
    case 'thinking.delta':
    case 'reasoning.delta': {
      applyThinking({
        ...message,
        kind: sanitizeInline(message.kind || message.type, 40) || 'thinking',
        stream: message.stream || (message.type.endsWith('.delta') || message.delta !== undefined ? 'delta' : 'snapshot'),
      });
      break;
    }
    case 'task.step': {
      // v3: taskId/stepId are optional; synthesize stable ids when absent.
      const taskId = sanitizeId(message.taskId) || state.activeTaskId || 'agent-task';
      const stepId = sanitizeId(message.stepId) || uid('step');
      const activeCase = state.cases.find((item) => item.id === state.activeCaseId);
      ensureTask(taskId, activeCase ? activeCase.displayTitle : (message.taskTitle || 'Agent 任务'));
      const stepStatus = sanitizeStepStatus(message.status);
      const stepTitle = sanitizeText(message.title, 300) || '步骤';
      const detail = sanitizeText(message.detail, 4000);
      const isToolResult = /^tool (result|error)$/i.test(stepTitle);
      const now = Date.now();
      const seq = nextSeq();
      store.setState((current) => {
        // v60: new steps get startedAt; results get finishedAt; active steps
        // of a terminal run are flagged interrupted. Late results after a
        // terminal only fill step content — the run is left untouched.
        const run = (current.taskRuns || {})[taskId];
        const terminal = Boolean(run && run.terminal);
        const { steps } = upsertStep(current.steps, {
          taskId,
          stepId,
          status: stepStatus,
          title: stepTitle,
          isToolResult,
          detail,
          seq,
          terminal,
        }, now);
        const runPatch = applyStepEvent(current, { taskId, stepId, status: stepStatus }, now);
        return { steps: steps.slice(-LIMITS.steps), ...runPatch };
      });
      scheduleHistorySave();
      break;
    }
    case 'approval.required': {
      const approvalId = sanitizeId(message.approvalId);
      if (!approvalId || state.approvals.some((item) => item.approvalId === approvalId)) break;
      let expiresAt = '';
      if (message.expiresAt) {
        const ts = normalizeTimestamp(message.expiresAt, 0);
        if (ts > 0) expiresAt = new Date(ts).toISOString();
      }
      const approval = {
        approvalId,
        taskId: sanitizeId(message.taskId) || null,
        risk: message.risk === 'L2' ? 'L2' : 'L1',
        action: sanitizeInline(message.action, 300) || '敏感操作',
        summary: sanitizeText(message.summary, 2000) || '需要确认的操作',
        url: '',
        expiresAt,
        status: 'pending',
        takeover: 'idle',
        takeoverError: '',
        error: '',
        receivedAt: Date.now(),
        seq: nextSeq(),
      };
      if (typeof message.url === 'string') {
        const check = validateNavigateUrl(message.url);
        if (check.ok) approval.url = check.url;
      }
      store.setState((current) => ({
        approvals: [...current.approvals, approval],
        agentPhase: current.owner === 'human' ? current.agentPhase : 'awaiting_approval',
        phaseLabel: current.owner === 'human' ? current.phaseLabel : '等待你的确认',
      }));
      toast(`需要你的确认：${approval.action}`, 'warn');
      addActivity('warn', `Sentinel 审批（${approval.risk}）：${approval.summary}`, { source: 'server' });
      break;
    }
    case 'activity.log': {
      const text = sanitizeText(message.message, 12000);
      const ts = normalizeTimestamp(message.ts, Date.now());
      const meta = message.meta && typeof message.meta === 'object' ? message.meta : {};
      const source = sanitizeInline(meta.source || message.source, 80);
      if (source === 'dsh.thinking' || sanitizeInline(message.kind, 40) === 'thinking') {
        const givenId = sanitizeId(meta.messageId || message.messageId || meta.thoughtId, 180);
        const thoughtId = givenId || uid('think');
        applyThinking({
          thoughtId,
          kind: 'thinking',
          text,
          stream: message.stream || (message.delta !== undefined ? 'delta' : 'snapshot'),
          ts,
          taskId: message.taskId || meta.taskId || '',
        });
        break;
      }
      if (text) {
        addActivity(sanitizeLevel(message.level), text, {
          source: source || 'server',
          meta,
          ts,
        });
      }
      break;
    }
    case 'control.changed': {
      const owner = sanitizeOwner(message.owner);
      const session = getLocalSession(state.activeSessionId);
      if (session) updateLocalSession(session.sessionId, { owner });
      store.setState({ owner });
      addActivity('info', `控制权已${owner === 'human' ? '交给人工' : '交回 MioAgent'}`, { source: 'server' });
      toast(owner === 'human' ? '你已接管浏览器。' : '控制权已交回 MioAgent。', 'success');
      break;
    }
    case 'inbox.item': {
      // v44: a notification was stored (approval / scheduled task / task done).
      // Reload the inbox immediately instead of waiting for the page poll, and
      // let inbox-page report the new unread count for the rail/drawer badge.
      if (inboxPage && typeof inboxPage.refresh === 'function') void inboxPage.refresh();
      break;
    }
    case 'error': {
      const code = sanitizeInline(message.code, 80);
      const text = sanitizeText(message.message, 800) || '实时通道返回错误。';
      const recoverable = RECOVERABLE_WS_ERROR_CODES.has(code);
      const rawTaskId = sanitizeId(message.taskId);
      const targetTaskId = rawTaskId || sanitizeId(state.activeTaskId);
      // v67: a late teardown error for a task that already ended (cancel/done/
      // fail) is not a new failure. Keep it as a debug-only activity; no red
      // system message and no toast. This also absorbs the gateway's duplicate
      // re-emission of the same DSH error.
      if (errorTargetsTerminalTask(state, message)) {
        addActivity(
          'debug',
          `已忽略已结束任务的迟到错误${targetTaskId ? `（${shortId(targetTaskId, 8)}）` : ''}${code ? `：${code}` : ''}：${text}`,
          { source: 'server', meta: { taskId: targetTaskId || null, late: true } },
        );
        if (code === 'TOKEN_EXPIRED' || code === 'UNAUTHORIZED') recoverAuth();
        break;
      }
      addActivity(
        recoverable ? 'warn' : 'error',
        `实时错误${code ? `（${code}）` : ''}：${text}`,
        { source: 'server', ...(targetTaskId ? { meta: { taskId: targetTaskId } } : {}) },
      );
      if (recoverable) {
        // Transient gateway back-pressure: keep the user's task running.
        // No toast, no "任务失败" system message, no agentPhase flip.
        break;
      }
      toast(`实时错误：${text}`, 'error');
      // v60: write the failure onto the owning task run (by taskId, falling
      // back to the active task). Only the active task may flip global phase;
      // a run that already reached a terminal state keeps its outcome.
      const ownsGlobal = phaseTargetsActive(state, message);
      const prevRun = targetTaskId ? (state.taskRuns || {})[targetTaskId] : null;
      const lateTerminal = Boolean(prevRun && prevRun.terminal);
      if (targetTaskId) {
        const runPatch = applyErrorEvent(state, { ...message, taskId: targetTaskId }, Date.now());
        if (Object.keys(runPatch).length) {
          store.setState(ownsGlobal && !lateTerminal
            ? { ...runPatch, agentPhase: 'error', phaseLabel: text }
            : runPatch);
        }
        if (!lateTerminal) {
          const runAfter =
            (runPatch.taskRuns && runPatch.taskRuns[targetTaskId]) ||
            ((store.getState().taskRuns || {})[targetTaskId] || null);
          if (runAfter && runAfter.terminal) {
            attachTaskMetaToAgentMessage(targetTaskId, runAfter);
          }
        }
      }
      if (targetTaskId && !lateTerminal) updateTaskStatus(targetTaskId, 'error');
      if (ownsGlobal && !lateTerminal) {
        clearPendingUser(targetTaskId);
        store.setState({ agentPhase: 'error', phaseLabel: text });
        cleanupPendingSandboxCards(targetTaskId);
      }
      addSystemMessage('任务失败：' + (code ? code + ' · ' : '') + text, 'error');
      if (code === 'TOKEN_EXPIRED' || code === 'UNAUTHORIZED') recoverAuth();
      break;
    }
    case 'subagent': {
      // v103 — subagent lifecycle/tool progress broadcast. Only views that
      // currently show the matching task react (they refetch the trace);
      // everything else is a no-op, so this never mutates chat state.
      publishSubagentEvent(message);
      break;
    }
    case 'pong':
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Session/task lifecycle
// ---------------------------------------------------------------------------
async function createMirrorSession() {
  const state = store.getState();
  if (state.ui.creatingSession) throw new ApiError('正在建立浏览器，请稍候。', { code: 'BUSY' });
  if (state.connection !== 'online') throw new ApiError('服务暂时不可用，无法建立浏览器。', { code: 'GATEWAY_OFFLINE' });
  if (state.health && !state.health.browserAvailable) {
    throw new ApiError(
      state.health.reason ? `浏览器不可用：${state.health.reason}` : '浏览器不可用（local-fallback）。',
      { code: 'BROWSER_UNAVAILABLE', status: 503 },
    );
  }
  if (state.health && state.localSessions.length >= state.health.maxSessions) {
    throw new ApiError(`已达并发上限（${state.health.maxSessions}）。`, { code: 'SESSION_LIMIT' });
  }
  updateUi({ creatingSession: true, browserError: '' });
  try {
    const body = {
      viewport: { width: 1280, height: 800 },
      quality: state.quality.preset,
    };
    if (state.quality.preset === 'custom') body.customQuality = state.quality.custom;
    const payload = await api.createSession(body);
    const session = sessionFromPayload(payload, `浏览器 ${store.getState().localSessions.length + 1}`);
    registerSession(session);
    addActivity('info', `已建立真实 ${session.runtime} 会话 ${shortId(session.sessionId, 8)}`, {
      source: 'client',
    });
    refreshHealth();
    refreshSessions();
    return session;
  } catch (error) {
    updateUi({ browserError: describeApiError(error) });
    addActivity('error', `建立浏览器失败：${describeApiError(error)}`, { source: 'client', meta: apiErrorMeta(error) });
    throw error;
  } finally {
    updateUi({ creatingSession: false });
  }
}

async function ensureSessionForPrompt() {
  const state = store.getState();
  if (state.activeSessionId) {
    const existing = getLocalSession(state.activeSessionId);
    if (existing && existing.status !== 'closed') return existing;
  }
  return createMirrorSession();
}

async function destroySessionInternal(sessionId) {
  const session = getLocalSession(sessionId);
  if (!session) return false;
  updateUi({ destroying: true });
  let cleanupWarning = '';
  try {
    try {
      await runAuthorized(sessionId, (token) => api.destroySession(sessionId, token));
    } catch (error) {
      // 404 = already gone. 500 RUNTIME_CLEANUP_FAILED = the gateway already
      // closed the session but its browser process/profile cleanup reported a
      // warning. In both cases the session no longer exists, so the UI must
      // still drop it and unmount the on-demand sandbox card; only the cleanup
      // warning is surfaced honestly.
      if (error && error.status === 404) {
        /* already closed */
      } else if (error && error.code === 'RUNTIME_CLEANUP_FAILED') {
        cleanupWarning = describeApiError(error);
      } else {
        throw error;
      }
    }
    if (wsSessionId === sessionId) closeWs();
    store.setState((state) => ({
      localSessions: state.localSessions.filter((item) => item.sessionId !== sessionId),
      activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId,
    }));
    addActivity('info', `已销毁会话 ${shortId(sessionId, 8)}${cleanupWarning ? '（清理告警）' : ''}`, { source: 'client' });
    if (cleanupWarning) toast(cleanupWarning, 'warn');
    // v3.2: user reclaimed the sandbox — unmount this session's browser card.
    releaseSandboxUi({ sessionId });
    store.setState({ sandboxIdle: null });
    refreshHealth();
    refreshSessions();
    return true;
  } catch (error) {
    updateUi({ browserError: `销毁失败：${describeApiError(error)}` });
    toast(`销毁失败：${describeApiError(error)}`, 'error');
    return false;
  } finally {
    updateUi({ destroying: false });
  }
}

async function switchSession(sessionId) {
  const session = getLocalSession(sessionId);
  if (!session || session.sessionId === store.getState().activeSessionId) return;
  updateUi({ switching: true });
  try {
    store.setState({ activeSessionId: sessionId, owner: 'agent', browserLabel: session.label || '浏览器' });
    openSocketFor(sessionId);
    addActivity('info', `已切换到 ${session.label || shortId(sessionId, 8)}`, { source: 'client' });
  } finally {
    updateUi({ switching: false });
  }
}

function isAgentRunningState(state) {
  // v63: shared with the composer so running/cancelling never lose the stop
  // button. v71: delegate to the timeline's single phase predicate.
  return isAgentRunningPhase(state && state.agentPhase);
}

function toggleSendMode() {
  const current = store.getState().ui.sendMode === 'queue' ? 'queue' : 'interject';
  const next = current === 'queue' ? 'interject' : 'queue';
  localSet('mioagent.send-mode.v1', next);
  store.setState((state) => ({ ui: { ...state.ui, sendMode: next } }));
  toast(next === 'queue' ? '发送模式：排队（当前任务结束后发送）' : '发送模式：插话（中断当前任务并立即发送）', 'info');
}

async function flushPendingPrompt() {
  if (flushingPrompt) return;
  const state = store.getState();
  if (state.ui.sending || isAgentRunningState(state)) return;
  let next = null;
  if (pendingInterject) {
    next = pendingInterject;
    pendingInterject = null;
  } else if (Array.isArray(state.promptQueue) && state.promptQueue.length) {
    const [first, ...rest] = state.promptQueue;
    store.setState({ promptQueue: rest });
    next = first;
  }
  if (!next) return;
  flushingPrompt = true;
  try {
    await sendPrompt(next.text, next.caseId ?? null, next.ideaId ?? null, next.opts || {});
  } finally {
    flushingPrompt = false;
  }
}

/** Map a terminal/non-terminal run to the activity page's task status. */
function taskDisplayStatusForRun(run) {
  if (!run || typeof run !== 'object') return '';
  if (run.terminal) {
    if (run.outcome === 'cancelled') return 'cancelled';
    if (run.outcome === 'failed' || run.outcome === 'timeout') return 'error';
    return 'done';
  }
  return run.status || '';
}

/**
 * v70 (P2-1): after a rejected cancel, ask the gateway for the truth.
 * Returns { terminal, run }. applyServerTasks also rolls back a locally
 * cancelled run when the server still reports it active.
 */
async function reconcileCancelWithServer(taskId) {
  const conversationId = store.getState().activeConversationId;
  if (!conversationId || store.getState().connection !== 'online') {
    return { terminal: false, run: (store.getState().taskRuns || {})[taskId] || null };
  }
  try {
    const payload = await api.listTasks(conversationId);
    if (!payload || !Array.isArray(payload.tasks)) {
      return { terminal: false, run: (store.getState().taskRuns || {})[taskId] || null };
    }
    if (store.getState().activeConversationId !== conversationId) {
      return { terminal: false, run: (store.getState().taskRuns || {})[taskId] || null };
    }
    const patch = applyServerTasks(store.getState(), payload.tasks, Date.now());
    if (Object.keys(patch).length) store.setState(patch);
    syncTaskStatusesFromServer(payload.tasks);
    const run = (store.getState().taskRuns || {})[taskId] || null;
    return { terminal: Boolean(run && run.terminal), run };
  } catch {
    return { terminal: false, run: (store.getState().taskRuns || {})[taskId] || null };
  }
}

/**
 * v70 (P2-1): cancelAgent failed. Roll the run back to the live state the
 * user was in (never leave it stuck at `cancelling`), toast the honest
 * message, then reconcile with the gateway so a task that actually ended is
 * still marked terminal.
 */
async function handleCancelFailure(taskId, previousStatus) {
  const now = Date.now();
  store.setState((current) => {
    const patch = rollbackCancel(current, taskId, previousStatus, now);
    const next = { ...patch };
    if (current.activeTaskId === taskId) {
      next.agentPhase = previousStatus;
      next.phaseLabel = '取消失败，任务仍在运行';
    }
    return next;
  });
  const rolled = (store.getState().taskRuns || {})[taskId] || null;
  if (rolled && rolled.terminal) {
    // The task finished while the cancel request was in flight.
    if (store.getState().activeTaskId === taskId) {
      store.setState({ agentPhase: 'idle', phaseLabel: rolled.label || '任务已结束' });
    }
    updateTaskStatus(taskId, taskDisplayStatusForRun(rolled));
    clearPendingUser(taskId);
    cleanupPendingSandboxCards(taskId);
    toast('任务已结束。', 'info');
    return { terminal: true, run: rolled };
  }
  if (rolled) updateTaskStatus(taskId, rolled.status);
  addActivity('warn', '取消失败，任务仍在运行。', { source: 'client' });
  const { terminal, run } = await reconcileCancelWithServer(taskId);
  if (run) {
    updateTaskStatus(taskId, taskDisplayStatusForRun(run));
    if (terminal) {
      if (store.getState().activeTaskId === taskId) {
        store.setState({
          agentPhase: 'idle',
          phaseLabel: run.outcome === 'cancelled' ? '已停止' : (run.label || '任务已结束'),
        });
      }
      clearPendingUser(taskId);
      cleanupPendingSandboxCards(taskId);
      void flushPendingPrompt();
    } else if (store.getState().activeTaskId === taskId) {
      const phase = AGENT_RUNNING_PHASES.includes(run.status) ? run.status : 'running';
      store.setState({ agentPhase: phase, phaseLabel: run.label || '取消失败，任务仍在运行' });
    }
  }
  if (terminal) toast('任务已结束。', 'info');
  else toast('取消失败，任务仍在运行', 'error');
  return { terminal, run };
}

async function interjectPrompt(text, caseId, ideaId, opts = {}) {
  const state = store.getState();
  const taskId = state.activeTaskId;
  pendingInterject = { text, caseId, ideaId, opts, at: Date.now() };
  addActivity('info', '用户插话：将中断当前任务并立即发送。', { source: 'client' });
  if (taskId) {
    const run = (state.taskRuns || {})[taskId];
    if (run && run.terminal) {
      // The old task is already finished; nothing to cancel remotely.
      if (store.getState().activeTaskId === taskId && isAgentRunningState(store.getState())) {
        store.setState({ agentPhase: 'idle', phaseLabel: '' });
      }
      cleanupPendingSandboxCards(taskId);
    } else {
      // v70 (P2-1): show "正在取消" (non-terminal) while the gateway handles
      // the request. Only a successful cancelAgent writes terminal cancelled.
      const previousStatus =
        run && AGENT_RUNNING_PHASES.includes(run.status) && run.status !== 'cancelling'
          ? run.status
          : 'running';
      const now = Date.now();
      store.setState((current) => ({
        ...beginCancel(current, taskId, now),
        ...(current.activeTaskId === taskId ? { agentPhase: 'cancelling', phaseLabel: '正在取消' } : {}),
      }));
      updateTaskStatus(taskId, 'cancelling');
      try {
        await api.cancelAgent(taskId);
        const at = Date.now();
        store.setState((current) => {
          const patch = cancelRun(current, taskId, at, { confirmed: true });
          return current.activeTaskId === taskId
            ? { ...patch, agentPhase: 'idle', phaseLabel: '' }
            : patch;
        });
        const settled = (store.getState().taskRuns || {})[taskId];
        updateTaskStatus(taskId, taskDisplayStatusForRun(settled) || 'cancelled');
        clearPendingUser(taskId);
        // v61: the interrupted task can no longer consume its approval card.
        cleanupPendingSandboxCards(taskId);
      } catch {
        const result = await handleCancelFailure(taskId, previousStatus);
        if (!result.terminal) {
          // The old task is still running. Never send over it and never
          // silently auto-send later: drop the pending interjection and let
          // the composer keep the user's text for a manual retry.
          pendingInterject = null;
          return false;
        }
      }
    }
  }
  setTimeout(() => {
    if (pendingInterject && !isAgentRunningState(store.getState())) void flushPendingPrompt();
  }, 500);
  // v70: the old 5s timer forced agentPhase idle and could send over a task
  // whose cancel failed. Only retry when the composer is genuinely idle.
  setTimeout(() => {
    if (pendingInterject && !isAgentRunningState(store.getState())) void flushPendingPrompt();
  }, 5000);
  return true;
}

async function handleRunningPrompt(text, caseId, ideaId, opts = {}) {
  const state = store.getState();
  const mode = state.ui.sendMode === 'queue' ? 'queue' : 'interject';
  if (mode === 'queue') {
    store.setState((current) => ({
      promptQueue: [...(current.promptQueue || []), { text, caseId, ideaId, opts, at: Date.now() }],
    }));
    toast(`已排队（${(store.getState().promptQueue || []).length} 则），当前任务结束后自动发送。`, 'info');
    return true;
  }
  return interjectPrompt(text, caseId, ideaId, opts);
}

// v4.2-compact: `/compact` is a gateway command, not an agent task. It writes
// a real summary checkpoint that is injected into all subsequent task prompts.
async function compactContext() {
  const state = store.getState();
  if (state.ui.compacting) return false;
  if (state.connection !== 'online') {
    toast('服务暂时不可用，暂时无法压缩上下文。', 'warn');
    return false;
  }
  if (isAgentRunningState(state)) {
    toast('当前任务运行中，结束后才能压缩上下文。', 'warn');
    return false;
  }
  updateUi({ compacting: true });
  const messages = (state.messages || []).slice(-100).map((item) => ({
    role: item.role === 'system' ? 'system' : item.role === 'user' ? 'user' : 'agent',
    text: typeof item.text === 'string' ? item.text.slice(0, 12_000) : '',
  })).filter((item) => item.text);
  try {
    const result = await api.compactConversation({ messages });
    if (!result || result.ok === false) {
      const message = result && result.message ? result.message : '压缩失败。';
      toast(message, 'error');
      addSystemMessage(`上下文压缩失败：${message}`, 'error');
      return false;
    }
    if (!result.compacted) {
      addSystemMessage('暂时没有可压缩的上下文。', 'compact');
      toast('暂时没有可压缩的上下文。', 'info');
      return true;
    }
    addSystemMessage(
      `上下文已压缩：整理 ${result.sourceMessages || '多'} 条消息 / 约 ${result.sourceChars || 0} 字，后续任务将从摘要继续。`,
      'compact',
    );
    toast('上下文已压缩，后续对话会从摘要继续。', 'success');
    return true;
  } catch (error) {
    const message = describeApiError(error);
    addSystemMessage(`上下文压缩失败：${message}`, 'error');
    toast(`压缩失败：${message}`, 'error');
    return false;
  } finally {
    updateUi({ compacting: false });
  }
}

/**
 * v74: three-way confirmation for the user's own HTTPS MCP connectors.
 * Returns 'deny' | 'once' | 'conversation' | null (cancelled).
 */
function promptConnectorApproval(connectors) {
  return new Promise((resolve) => {
    const list = Array.isArray(connectors) ? connectors : [];
    const names = list.map((item) => item && (item.name || item.id)).filter(Boolean).join('、') || '连接器';
    const dialog = document.createElement('dialog');
    dialog.className = 'confirm connector-approval-dialog';
    const title = document.createElement('h2');
    title.className = 'confirm__title';
    title.textContent = '允许使用你的连接器？';
    const text = document.createElement('p');
    text.className = 'confirm__text';
    text.textContent = `这个对话将使用：${names}。是否允许？`;
    const actions = document.createElement('div');
    actions.className = 'confirm__actions';
    let settled = false;
    function finish(value) {
      if (settled) return;
      settled = true;
      try { if (dialog.open) dialog.close(); } catch { /* ignore */ }
      dialog.remove();
      resolve(value);
    }
    function button(label, value, cls) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn ${cls}`;
      btn.textContent = label;
      btn.addEventListener('click', () => finish(value));
      return btn;
    }
    actions.append(
      button('拒绝', 'deny', 'btn--secondary'),
      button('仅此一次', 'once', 'btn--primary'),
      button('本对话始终允许', 'conversation', 'btn--secondary'),
    );
    const body = document.createElement('div');
    body.className = 'confirm__body';
    body.append(title, text);
    dialog.append(body, actions);
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish(null); });
    document.body.append(dialog);
    try {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    } catch {
      finish(null);
    }
  });
}

async function sendPrompt(rawText, caseId = null, ideaId = null, opts = {}) {
  const state = store.getState();
  if (state.ui.sending) return false;
  let text = sanitizeText(rawText, 2000).trim();
  if (!text) return false;
  if (/^\/compact(?:\s|$)/iu.test(text)) return compactContext();
  // v5.3 — Plan Mode draft entry (ROADMAP #4). `/plan <prompt>` and the
  // composer's「先计划」button both ask the gateway for a plan draft only;
  // approving the plan card is what starts the real run. Plain prompts keep
  // their default behavior (no planMode field in the createTask body).
  let sendOpts = opts && typeof opts === 'object' ? opts : {};
  const planPrefix = /^\/plan(?:\s+|$)/i.exec(text);
  if (planPrefix) {
    text = text.slice(planPrefix[0].length).trim();
    if (!text) {
      toast('请在 /plan 后输入内容，例如：/plan 调研…', 'warn');
      return false;
    }
    sendOpts = { ...sendOpts, planMode: 'draft' };
  }
  if (state.connection !== 'online') {
    toast(state.connection === 'offline' ? '服务暂时不可用，请稍后再试。' : '正在连接服务，请稍候。', 'warn');
    return false;
  }
  const retryOf = sanitizeId(sendOpts.retryOf) || '';
  if (isAgentRunningState(state)) {
    if (retryOf) {
      // v6.4 (P0-3): a retry must never cancel the running task. Queue it
      // (flushed when the current task ends), never interject/cancel.
      const queue = Array.isArray(state.promptQueue) ? state.promptQueue : [];
      if (queue.some((item) => item && item.opts && item.opts.retryOf === retryOf)) {
        toast('该任务的重试已在排队中。', 'info');
        return false;
      }
      store.setState({
        promptQueue: [
          ...queue,
          { text, caseId: null, ideaId: null, opts: sendOpts, at: Date.now() },
        ],
      });
      toast('当前任务运行中，重试已排队，不会中断当前任务。', 'info');
      return true;
    }
    return handleRunningPrompt(text, caseId, ideaId, sendOpts);
  }

  // v6.4 (P0-3): a retry is a NEW attempt for the SAME user turn. Reuse the
  // existing user bubble (no duplicate question) and tag the attempt with
  // retryOf; the turn/attempt UI derives "第 N 次尝试" from the shared
  // userMessageId that registerRun records in taskTurns.
  let retryReuse = null;
  let retryAttempt = 0;
  if (retryOf) {
    const target = resolveRetryTarget(state, retryOf);
    if (target && target.text === text) {
      retryReuse =
        (state.messages || []).find(
          (message) =>
            message && message.role === 'user' && String(message.id) === target.userMessageId,
        ) || null;
      if (retryReuse) retryAttempt = target.attempt;
    }
  }
  const retryMarker = retryOf && retryReuse ? retryOf : '';

  const selectedModel = typeof sendOpts.model === 'string' && sendOpts.model ? sendOpts.model : '';
  const attachments = Array.isArray(sendOpts.attachments)
    ? sendOpts.attachments
        .filter((item) => item && typeof item === 'object' && typeof item.path === 'string' && item.path)
        .map((item) => ({ name: sanitizeInline(item.name, 120) || '附件', path: String(item.path).slice(0, 2000) }))
        .slice(0, 20)
    : [];

  updateUi({ sending: true, loadingIdeaId: ideaId });
  const epoch = conversationEpoch;
  const activeConversation = store.getState().conversations.find(
    (item) => item.id === store.getState().activeConversationId,
  );
  const now = Date.now();
  // v6.4: retries reuse the original user bubble; only a fresh prompt adds one.
  const userMsgId = retryReuse ? String(retryReuse.id) : uid('m');
  pendingUserEcho = { text, ts: now, id: userMsgId };
  if (!retryReuse) {
    appendMessage({ id: userMsgId, role: 'user', text, ts: now, seq: nextSeq(), pending: true });
  }
  // Only a still-untitled sub conversation gets an automatic title. The main
  // conversation keeps its fixed name; user-named sessions keep theirs.
  if (activeConversation && activeConversation.kind === 'sub' && activeConversation.title === '新会话') {
    setTimeout(() => {
      if (epoch !== conversationEpoch) return;
      const current = store.getState();
      const active = current.conversations.find(
        (item) => item.id === current.activeConversationId,
      );
      if (!active || active.kind !== 'sub' || active.title !== '新会话') return;
      const title = makeConversationTitle(text, caseId || current.activeCaseId, current.cases);
      store.setState({
        conversationTitle: title,
        conversations: current.conversations.map((item) =>
          item.id === active.id ? { ...item, title, updatedAt: Date.now() } : item,
        ),
      });
      scheduleHistorySave();
    }, 450);
  }

  try {
    // v3.0: every natural-language input is an agent task. No template routing,
    // no pre-created session. The backend creates/reuses the browser sandbox.
    const body = {
      prompt: text,
      quality: state.quality.preset === 'custom' ? 'custom' : state.quality.preset,
      conversationId: identity.getConversationId(),
      // v65 (FLOW-REVIEW P0-1): actually send the "本次上下文" switches the
      // user set in the lens; the gateway omits disabled sections from the
      // prompt and the preview uses the same override keys.
      // v74: regenerateMessage can pass a one-off override (e.g. memory:false)
      // without touching the persisted per-conversation switches.
      contextOverrides: contextOverridesForSend(
        sendOpts.contextOverrides && typeof sendOpts.contextOverrides === 'object'
          ? { ...(state.ui && state.ui.contextOverrides), ...sendOpts.contextOverrides }
          : (state.ui && state.ui.contextOverrides),
      ),
    };
    if (selectedModel) body.model = selectedModel;
    if (attachments.length) body.attachments = attachments;
    const effectiveCaseId = caseId || state.activeCaseId;
    if (effectiveCaseId) body.caseId = effectiveCaseId;
    const previousSession = getLocalSession(state.activeSessionId);
    if (previousSession && previousSession.status !== 'closed') body.sessionId = previousSession.sessionId;
    if (state.quality.preset === 'custom') body.customQuality = state.quality.custom;
    if (sendOpts.planMode === 'draft') body.planMode = 'draft';
    if (retryMarker) body.retryOf = retryMarker;

    // v74: an enabled HTTPS MCP connector needs a per-conversation confirmation
    // before the task starts. The server answers 409 CONNECTOR_APPROVAL_REQUIRED
    // with the pending connectors; ask the user and retry the same body.
    let payload = null;
    for (let attempt = 0; attempt < 4 && !payload; attempt += 1) {
      try {
        payload = await api.createTask(body);
      } catch (error) {
        const pending = error && error.code === 'CONNECTOR_APPROVAL_REQUIRED' && error.payload
          ? error.payload.connectors
          : null;
        if (!Array.isArray(pending) || !pending.length) throw error;
        const decision = await promptConnectorApproval(pending);
        if (!decision) throw error;
        body.connectorApproval = {
          decision,
          connectorIds: pending.map((item) => item && item.id).filter(Boolean),
        };
      }
    }
    if (!payload || typeof payload !== 'object' || payload.ok === false) {
      throw new ApiError('任务回应无法解析。', { code: 'INVALID_RESPONSE' });
    }
    if (epoch !== conversationEpoch) {
      // The user moved to another conversation while the task was being
      // prepared. Keep this task out of the newly selected conversation.
      const staleSessionId = sanitizeId(payload.sessionId);
      if (staleSessionId && payload.token) {
        try {
          api.destroySession(staleSessionId, payload.token).catch(() => {});
        } catch {
          /* ignore */
        }
      }
      releaseSandboxUi({ conversationId: activeConversation && activeConversation.id });
      return false;
    }
    const serverSessionId = sanitizeId(payload.sessionId);
    if (serverSessionId && payload.token) {
      const session = sessionFromPayload(
        payload,
        text.length > 24 ? `${text.slice(0, 24)}…` : text,
      );
      registerSession(session);
    }
    const taskId = sanitizeId(payload.taskId) || uid('task');
    store.setState((current) => {
      // v60: one authoritative run per task attempt + turn ownership.
      const runPatch = registerRun(current, taskId, userMsgId, now, {
        status: 'queued',
        outcome: null,
        label: '',
        startedAt: now,
        lastEventAt: now,
        ...(retryMarker ? { retryOf: retryMarker, retryAttempt } : {}),
      });
      const seededRun = (runPatch.taskRuns || current.taskRuns || {})[taskId];
      // v63 (P1-1): WS events can beat the POST response. If the run is
      // already terminal, do not set the global phase back to "planning".
      const finished = Boolean(seededRun && seededRun.terminal);
      const finishedError = finished && seededRun.status === 'error';
      return {
        ...runPatch,
        tasks: [
          ...current.tasks,
          {
            taskId,
            title: text.length > 32 ? `${text.slice(0, 32)}…` : text,
            createdAt: now,
            status: payload.status || 'queued',
            seq: nextSeq(),
            ...(retryMarker ? { retryOf: retryMarker, retryAttempt } : {}),
          },
        ].slice(-LIMITS.tasks),
        activeTaskId: taskId,
        activeCaseId: effectiveCaseId || current.activeCaseId,
        agentPhase: finished ? (finishedError ? 'error' : 'done') : 'planning',
        phaseLabel: finished
          ? seededRun.label || (finishedError ? '发生错误' : '已完成')
          : 'MioAgent 正在理解你的请求',
      };
    });
    // The early terminal event could not own the global phase (activeTaskId
    // was not set yet), so run the same end-of-task cleanup here.
    const settledRun = (store.getState().taskRuns || {})[taskId];
    if (settledRun && settledRun.terminal) {
      clearPendingUser(taskId);
      // Defer until updateUi({ sending: false }) runs in `finally`, otherwise
      // flushPendingPrompt would see ui.sending and bail out.
      setTimeout(() => { void flushPendingPrompt(); }, 0);
      cleanupPendingSandboxCards(taskId);
      void refreshConversationArtifacts();
    }
    addActivity('info', `Agent 任务已提交 ${shortId(taskId, 8)}`, {
      source: 'client',
      meta: { sessionId: serverSessionId ? shortId(serverSessionId, 8) : null },
    });
    // v61: a sandbox.approval may already be parked by the time the task POST
    // returns; reconcile now instead of waiting for the first 5s poll.
    void syncPendingSandboxRequests('task-start');
    if (ideaId) {
      const caseItem = state.cases.find((item) => item.id === effectiveCaseId);
      if (caseItem) {
        store.setState((current) => ({
          unreadCases: { ...current.unreadCases, [caseItem.id]: false },
        }));
      }
    }
    pendingUserEcho = null;
    // Desktop: reveal the right-hand browser panel as soon as a task exists.
    if (serverSessionId && window.matchMedia && window.matchMedia('(min-width: 1100px)').matches) {
      updateUi({ browserPanelVisible: true });
    }
    refreshSessions();
    refreshHealth();
    return true;
  } catch (error) {
    if (epoch !== conversationEpoch) return false;
    clearPendingUser('', userMsgId);
    const message = describeApiError(error);
    addSystemMessage(`任务未提交：${message}`, 'error');
    addActivity('error', `提交任务失败：${message}`, { source: 'client', meta: apiErrorMeta(error) });
    toast(`提交失败：${message}`, 'error');
    pendingUserEcho = null;
    return false;
  } finally {
    if (epoch === conversationEpoch) updateUi({ sending: false, loadingIdeaId: null });
  }
}

/**
 * v6.4 (P0-3): retry a failed/timed-out/cancelled task as a NEW attempt of the
 * same user turn. performRetryRun resolves the original prompt, reuses the
 * user bubble via { retryOf, retryUserMessageId }, never cancels a running
 * task (it queues instead), and guards against double sends. Cancelled tasks
 * get an explicit notice; missing prompts fail with a toast instead of sending
 * an empty task.
 */
async function retryRun(taskId) {
  return performRetryRun({
    taskId,
    getState: () => store.getState(),
    sendPrompt,
    toast,
    isRunning: (state) => isAgentRunningState(state),
    queuePrompt: (entry) =>
      store.setState((current) => ({
        promptQueue: [...(current.promptQueue || []), entry],
      })),
  });
}

async function decideApproval(approvalId, decision, scope) {
  const approval = store.getState().approvals.find((item) => item.approvalId === approvalId);
  if (!approval || approval.status !== 'pending') return;
  const finalDecision = decision === 'deny' ? 'deny' : 'approve';
  const finalScope = finalDecision === 'approve' && scope === 'task' ? 'task' : 'once';
  if (approval.expiresAt && Date.parse(approval.expiresAt) <= Date.now()) {
    patchApproval(approvalId, { status: 'stale', error: '审批已过期，未执行任何操作。' });
    return;
  }
  if (approval.risk === 'L2' && finalDecision === 'approve') {
    const ok = await ctx.confirm({
      title: '确认批准 L2 高风险操作？',
      message: '高风险操作默认会被拒绝；提交批准后仍可能被拒绝或需要你亲自接管。',
      confirmLabel: '仍要提交批准',
      danger: true,
    });
    if (!ok) return;
  }
  patchApproval(approvalId, { status: 'submitting', error: '' });
  try {
    const body = { decision: finalDecision };
    if (finalDecision === 'approve') body.scope = finalScope;
    const payload = await api.decideApproval(approvalId, body);
    patchApproval(approvalId, {
      status: finalDecision === 'approve' ? 'approved' : 'denied',
      decision: finalDecision,
      scope: payload && payload.scope === 'task' ? 'task' : finalScope,
      decidedAt: Date.now(),
      error: '',
    });
    toast(finalDecision === 'approve' ? '已提交批准。' : '已拒绝该操作。', 'success');
  } catch (error) {
    if (error && (error.status === 409 || error.status === 404)) {
      patchApproval(approvalId, { status: 'stale', error: describeApiError(error) });
    } else {
      patchApproval(approvalId, { status: 'pending', error: describeApiError(error) });
    }
    toast(`审批提交失败：${describeApiError(error)}`, 'error');
  }
}

async function setControl(owner) {
  const state = store.getState();
  const target = sanitizeOwner(owner);
  const session = getLocalSession(state.activeSessionId);
  if (!session || state.ui.controlPending) return;
  updateUi({ controlPending: true });
  try {
    await runAuthorized(session.sessionId, (token) =>
      api.setControl(session.sessionId, target, 'MioAgent 用户操作', token),
    );
    updateLocalSession(session.sessionId, { owner: target });
    store.setState({ owner: target });
    toast(target === 'human' ? '你已接管浏览器，可直接操作画面。' : '控制权已交回 MioAgent。', 'success');
    if (target === 'human') browserCard.focusCapture();
  } catch (error) {
    toast(`控制权切换失败：${describeApiError(error)}`, 'error');
  } finally {
    updateUi({ controlPending: false });
  }
}

async function takeoverFromApproval(approvalId) {
  const state = store.getState();
  const approval = state.approvals.find((item) => item.approvalId === approvalId);
  if (!approval || approval.status !== 'pending') return;
  if (approval.takeover === 'submitting' || approval.takeover === 'done') return;
  const session = getLocalSession(state.activeSessionId);
  if (!session) {
    patchApproval(approvalId, { takeoverError: '当前没有可接管的浏览器会话。' });
    return;
  }
  patchApproval(approvalId, { takeover: 'submitting', takeoverError: '' });
  try {
    await runAuthorized(session.sessionId, (token) =>
      api.setControl(session.sessionId, 'human', '从 Sentinel 审批卡接管', token),
    );
    updateLocalSession(session.sessionId, { owner: 'human' });
    store.setState({ owner: 'human' });
    patchApproval(approvalId, { takeover: 'done' });
    toast('你已接管浏览器。', 'success');
    browserCard.focusCapture();
  } catch (error) {
    patchApproval(approvalId, { takeover: 'error', takeoverError: describeApiError(error) });
    toast(`接管失败：${describeApiError(error)}`, 'error');
  }
}

function setQuality(preset, customValue) {
  const state = store.getState();
  const socket = getOpenSocket();
  if (!socket || !state.activeSessionId) {
    toast('实时连接尚未建立，画质设置未发送。', 'warn');
    return;
  }
  if (preset === 'custom') {
    const value = Math.round(Number(customValue));
    if (!Number.isFinite(value) || value < 10 || value > 100) return;
    store.setState((current) => ({ quality: { preset: 'custom', custom: value } }));
    socket.setQuality('custom', value);
    return;
  }
  if (!['low', 'normal', 'high'].includes(preset)) return;
  store.setState((current) => ({
    quality: { ...current.quality, preset, custom: QUALITY_VALUE[preset] || 70 },
  }));
  socket.setQuality(preset);
}

const debouncedNavigate = debounce(async (url) => {
  const state = store.getState();
  const check = validateNavigateUrl(url);
  if (!check.ok) {
    updateUi({ browserError: check.reason });
    return;
  }
  const session = getLocalSession(state.activeSessionId);
  if (!session || state.connection !== 'online') {
    updateUi({ browserError: '没有可用的浏览器会话。' });
    return;
  }
  updateUi({ navigatePending: true, browserError: '' });
  try {
    await runAuthorized(session.sessionId, (token) => api.navigate(session.sessionId, check.url, token));
    store.setState({ lastUrl: check.url });
    addActivity('info', `导航到 ${check.url}`, { source: 'client' });
  } catch (error) {
    updateUi({ browserError: `导航失败：${describeApiError(error)}` });
    toast(`导航失败：${describeApiError(error)}`, 'error');
  } finally {
    updateUi({ navigatePending: false });
  }
}, 200);

function navigateBrowser(url) {
  debouncedNavigate(url);
  debouncedNavigate.flush();
}

function reportFrame(frame) {
  store.setState((state) => ({
    frame: {
      seq: Number(frame.seq || frame.frameSeq) || state.frame.seq + 1,
      width: Number(frame.width) || 0,
      height: Number(frame.height) || 0,
      fps: state.frame.fps,
      lastAt: Date.now(),
      dropped: state.frame.dropped,
      error: '',
    },
  }));
}

async function captureScreenshot() {
  if (store.getState().ui.capturePending) return;
  updateUi({ capturePending: true });
  try {
    const blob = await browserCard.captureFrame();
    if (!blob) {
      toast('尚无真实画面可截取。', 'warn');
      return;
    }
    // Real screenshot: download the exact frame from the live browser. No
    // placeholder "library" storage is involved.
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `mioagent-capture-${Date.now()}.jpg`;
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('已下载当前画面。', 'success');
  } catch (error) {
    toast(`截取失败：${describeApiError(error)}`, 'error');
  } finally {
    updateUi({ capturePending: false });
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
function toggleRail() {
  updateUi({ railCollapsed: !store.getState().ui.railCollapsed });
}

function setView(view) {
  if (!pages[view]) return;
  store.setState((state) => ({
    view,
    previousView: view,
    ui: { ...state.ui, drawerOpen: false, browserExpanded: view === 'chat' ? state.ui.browserExpanded : false },
  }));
}

function openActivity() {
  // v74: on desktop the right panel is a push column, not an overlay. Opening
  // it restores the third grid track (the chat narrows); closing it via the
  // panel's close button animates the track back to 0px.
  if (isDesktop()) {
    // v77 (P1-3): desktop only uses the push column; never leave a stale
    // full-page activity flag behind after crossing the breakpoint.
    updateUi({ activityOpen: false, rightPanelVisible: true });
    const page = dom.desktopActivity.querySelector('.activity-page');
    if (page && typeof page.scrollTo === 'function') {
      page.scrollTo({ top: 0, behavior: 'smooth' });
    }
    store.setState({ activityUnread: 0 });
    return;
  }
  store.setState((state) => ({
    ui: { ...state.ui, activityOpen: true, drawerOpen: false, rightPanelVisible: true },
    activityUnread: 0,
  }));
}

/** Always reveal the right panel (used by the "更多" menu and the header pill). */
function showActivity() {
  openActivity();
}

function closeActivity() {
  // v77 (P1-3): clear BOTH flags. On desktop this collapses the push column;
  // on mobile it closes the drawer; a stale flag from the other breakpoint can
  // never keep a full-page activity overlay alive.
  updateUi({ activityOpen: false, rightPanelVisible: false });
}

function openDrawer() {
  updateUi({ drawerOpen: true });
}

function closeDrawer() {
  updateUi({ drawerOpen: false });
}

// v85 — global search / command palette. Created once and appended to <body>;
// openSearchPalette closes the drawer first so search never shows the duplicate
// navigation chrome. openDrawerSearch is kept as an alias for the rail button.
function ensureSearchPalette() {
  if (searchPalette) return searchPalette;
  searchPalette = createSearchPalette(ctx);
  document.body.append(searchPalette.el);
  return searchPalette;
}

function openSearchPalette(query) {
  // v92 (P1-1): never open search underneath a modal sheet (the palette's own
  // open() also enforces this for the Ctrl/Cmd+K shortcut).
  if (sheet.isOpen && sheet.isOpen()) return;
  const state = store.getState();
  if (state.ui && state.ui.drawerOpen) updateUi({ drawerOpen: false });
  ensureSearchPalette().open(query);
}

function closeSearchPalette() {
  if (searchPalette) searchPalette.close();
}

function openBrowser() {
  const state = store.getState();
  if (!state.activeSessionId) {
    toast('请先建立或选择一个真实浏览器会话。', 'warn');
    return;
  }
  updateUi({ browserExpanded: true });
}

function closeBrowser() {
  updateUi({ browserExpanded: false });
}

function toggleControl() {
  const state = store.getState();
  setControl(state.owner === 'human' ? 'agent' : 'human');
}

/** Prompt for an optional name, then create a sub conversation. */
function newConversation() {
  const input = el('input', {
    type: 'text',
    maxlength: 60,
    placeholder: t('app.newConversationName'),
    attrs: { 'aria-label': t('app.newConversationNameAria'), autocomplete: 'off' },
  });
  sheet.show({
    title: t('app.newConversationTitle'),
    content: el(
      'div',
      { class: 'sheet-field' },
      el('label', { text: t('app.newConversationNameLabel') }),
      input,
      el('p', {
        class: 'sheet-note',
        text: t('app.newConversationNote'),
      }),
    ),
    footer: [
      { label: t('common.cancel'), variant: 'btn--secondary', onClick: () => {} },
      {
        label: t('common.create'),
        variant: 'btn--primary',
        onClick: () => createConversation(input.value),
      },
    ],
  });
}

/** Switch the active user for multi-user isolation. Loads that user's
    conversation workspace and resets all live state so nothing leaks. */
function switchUser(next) {
  const targetId = sanitizeInline(next, 64);
  if (!targetId) return false;
  if (!ACCOUNT_ID_RE.test(targetId)) {
    toast('用户 ID 只能使用英文字母、数字与 _ . : @ -（最多 64 字）。', 'warn');
    return false;
  }
  const previousId = identity.getUserId();
  if (targetId === previousId) {
    toast(`已是用户 ${previousId}。`, 'info');
    return false;
  }
  // v99: the docs viewer is scoped to the previous user's workspace.
  try { destroyDocsViewer(); } catch { /* ignore */ }
  // v103: a persona draft belongs to the previous user; never save it to the new one.
  try { closeSoulEditor(); } catch { /* ignore */ }
  rememberUser(previousId);
  flushConversationSave();
  resetConversationRuntime();
  conversationEpoch += 1;
  const userId = identity.switchUser(targetId);
  if (!userId) return false;
  // v3.5d: a login session belongs to one account; never carry the old token.
  identity.setSessionToken('');
  loginPromptSuppressedFor = '';
  setPasswordPromptSuppressedFor = '';
  rememberUser(userId);
  const workspace = loadWorkspace(userId);
  const chosen =
    workspace.conversations.find((item) => item.id === workspace.activeId) ||
    workspace.conversations.find((item) => item.kind === 'main') ||
    workspace.conversations[0];
  if (!chosen) return false;
  identity.setConversationId(chosen.id);
  store.setState((current) => ({
    ...conversationStateFor(chosen),
    userId: identity.getUserId(),
    tenantId: identity.getTenantId(),
    conversations: workspace.conversations,
    serverSessions: [],
    unreadCases: {},
    ui: {
      ...current.ui,
      drawerOpen: false,
      activityOpen: false,
      browserExpanded: false,
      browserError: '',
      sessionError: '',
      sending: false,
      loadingIdeaId: null,
      // v65: switches are per conversation — never carry them across a switch.
      contextOverrides: loadContextOverrides(chosen.id),
    },
  }));
  composer.clear();
  refreshSessions();
  refreshHealth();
  restartControlWs();
  void syncConversationTasks();
  syncConversationExtras();
  toast(`已切换到 ${userId}，已载入其会话工作区。`, 'success');
  return true;
}

function fillCase(caseId) {
  const item = store.getState().cases.find((entry) => entry.id === caseId);
  if (!item) return;
  // v3: examples are prompt chips only — they fill the input and nothing else.
  // The user can edit freely; sending always goes through the same agent task.
  composer.setText(item.prompt);
  composer.focus();
  setView('chat');
}

async function startBrowserOnly() {
  setView('chat');
  try {
    await createMirrorSession();
    updateUi({ browserExpanded: true });
  } catch (error) {
    toast(`建立浏览器失败：${describeApiError(error)}`, 'error');
  }
}

function openMoreMenu() {
  sheet.show({
    title: t('app.more'),
    actions: [
      { label: t('app.activityTasks'), icon: 'activity', onClick: () => showActivity() },
      {
        label: t('app.connectors'),
        icon: 'plug',
        // v77 (P1-4): one connectors UI — the standalone page, not the legacy
        // read-only sheet. Returning undefined lets the menu close itself.
        onClick: () => {
          setView('connectors');
        },
      },
      {
        label: t('app.settings'),
        icon: 'settings',
        onClick: () => {
          openSettings();
          return false;
        },
      },
      {
        label: t('app.switchUser'),
        icon: 'user',
        onClick: () => {
          openSwitchUser();
          return false;
        },
      },
    ],
  });
}

// v5.3 — 「本次上下文」sheet (ROADMAP #6). The context-lens component owns the
// preview request (ctx.api.previewContext?.(...) with graceful fallbacks), so
// hosts without the route still render identity/memory/skills honestly.
function openContextLens() {
  try {
    if (!contextLens) contextLens = createContextLens(ctx);
    const state = store.getState();
    const conversationId = identity.getConversationId() || state.activeConversationId || '';
    const draftText =
      composer && typeof composer.getText === 'function' ? String(composer.getText() || '') : '';
    const planPrefix = /^\/plan(?:\s+|$)/i.test(draftText.trim());
    const planDraft =
      planPrefix ||
      Boolean(composer && typeof composer.getPlanMode === 'function' && composer.getPlanMode());
    contextLens.update({
      conversationId,
      prompt: draftText.replace(/^\/plan(?:\s+|$)/i, '').trim(),
      planMode: planDraft ? 'draft' : '',
      title: t('app.contextLensTitle'),
      note: t('app.contextLensNote'),
      // v65: the host state is the source of truth for the persisted switches.
      ui: state.ui,
      contextVersion: Date.now(),
    });
    sheet.show({
      title: t('app.contextLensTitle'),
      ariaLabel: t('app.contextLensAria'),
      content: [contextLens.el],
    });
  } catch (error) {
    toast(`无法打开本次上下文：${describeApiError(error)}`, 'error');
  }
}

function openComposerMenu() {
  sheet.show({
    title: t('app.add'),
    actions: [
      {
        label: t('common.newConversation'),
        icon: 'plus',
        onClick: () => {
          newConversation();
          return false;
        },
      },
      {
        label: t('app.planMode'),
        icon: 'list',
        sub: t('app.planModeSub'),
        onClick: () => {
          if (composer && typeof composer.setText === 'function') {
            composer.setText('/plan ');
            if (typeof composer.focus === 'function') composer.focus();
          }
        },
      },
      {
        label: t('app.contextLens'),
        icon: 'layers',
        sub: t('app.contextLensSub'),
        onClick: () => {
          openContextLens();
          return false;
        },
      },
      { label: t('app.openBrowser'), icon: 'globe', onClick: () => startBrowserOnly() },
      { label: t('app.captureScreen'), icon: 'camera', onClick: () => captureScreenshot() },
    ],
  });
}

function openConnectors() {
  const status = el('p', { class: 'sheet-note', text: t('connectors.loading') });
  const builtinHost = el('div', { class: 'connector-list' });
  const myHost = el('div', { class: 'connector-list' });
  const nameInput = el('input', {
    type: 'text',
    maxlength: 60,
    placeholder: t('connectors.namePlaceholder'),
    attrs: { 'aria-label': t('connectors.name'), autocomplete: 'off' },
  });
  const urlInput = el('input', {
    type: 'url',
    maxlength: 2000,
    placeholder: 'https://ext-agent-api.trip.com/mcp',
    attrs: { 'aria-label': t('connectors.mcpUrlAria'), autocomplete: 'off', spellcheck: 'false' },
  });

  const authSelect = el('select', { attrs: { 'aria-label': t('connectors.authType') } },
    el('option', { value: 'none', text: t('connectors.noAuth') }),
    el('option', { value: 'bearer', text: 'Bearer Token' }),
    el('option', { value: 'oauth', text: t('connectors.oauthClient') }),
  );
  const tokenInput = el('input', {
    type: 'password',
    maxlength: 4000,
    placeholder: 'Bearer Token',
    attrs: { 'aria-label': 'Bearer Token', autocomplete: 'off', spellcheck: 'false' },
  });
  const clientIdInput = el('input', {
    type: 'text',
    maxlength: 500,
    placeholder: 'OAuth Client ID',
    attrs: { 'aria-label': 'OAuth Client ID', autocomplete: 'off', spellcheck: 'false' },
  });
  const clientSecretInput = el('input', {
    type: 'password',
    maxlength: 500,
    placeholder: 'OAuth Client Secret',
    attrs: { 'aria-label': 'OAuth Client Secret', autocomplete: 'off', spellcheck: 'false' },
  });
  const tokenUrlInput = el('input', {
    type: 'url',
    maxlength: 2000,
    placeholder: 'https://example.com/oauth/token',
    attrs: { 'aria-label': 'OAuth Token URL', autocomplete: 'off', spellcheck: 'false' },
  });
  const bearerRow = el('div', { class: 'auth-form__row' },
    el('label', { text: 'Bearer Token' }), tokenInput);
  const oauthRows = el('div', { class: 'auth-form__oauth' },
    el('div', { class: 'auth-form__row' }, el('label', { text: 'Client ID' }), clientIdInput),
    el('div', { class: 'auth-form__row' }, el('label', { text: 'Client Secret' }), clientSecretInput),
    el('div', { class: 'auth-form__row' }, el('label', { text: 'Token URL' }), tokenUrlInput),
  );

  function syncAuthFields() {
    const mode = authSelect.value;
    bearerRow.hidden = mode !== 'bearer';
    oauthRows.hidden = mode !== 'oauth';
  }
  authSelect.addEventListener('change', syncAuthFields);
  syncAuthFields();

  function authLabel(item) {
    const mode = item && item.authType ? item.authType : 'none';
    return mode === 'bearer' ? 'Bearer' : mode === 'oauth' ? 'OAuth' : t('connectors.noAuth');
  }

  function renderBuiltin(items) {
    builtinHost.replaceChildren();
    for (const item of items || []) {
      builtinHost.append(
        el('div', { class: 'connector-row' },
          el('div', { class: 'connector-row__main' },
            el('span', { class: 'connector-row__name', text: item.name }),
            el('span', {
              class: 'connector-row__url',
              text: item.description || t('connectors.localDefault'),
            }),
          ),
          el('span', { class: 'connector-row__badge', text: t('connectors.builtinBadge') }),
        ),
      );
    }
  }

  function renderMine(items) {
    myHost.replaceChildren();
    if (!items || !items.length) {
      myHost.append(el('p', { class: 'connector-empty', text: t('connectors.emptyLegacy') }));
      return;
    }
    for (const item of items) {
      myHost.append(
        el('div', { class: 'connector-row' },
          el('div', { class: 'connector-row__main' },
            el('span', { class: 'connector-row__name', text: item.name }),
            el('span', { class: 'connector-row__url', text: item.url }),
          ),
          el('span', { class: 'connector-row__badge connector-row__badge--auth', text: authLabel(item) }),
          el('button', {
            class: 'connector-row__del',
            type: 'button',
            attrs: {
              'aria-label': t('connectors.deleteAria', { name: item.name }),
              title: t('connectors.delete'),
            },
            on: {
              click: async () => {
                const ok = await ctx.confirm({
                  title: t('connectors.deleteTitle'),
                  message: t('connectors.deleteLegacyMessage', { name: item.name }),
                  confirmLabel: t('common.delete'),
                  danger: true,
                });
                if (!ok) return;
                try {
                  await api.removeConnector(item.id);
                  toast(t('connectors.deleted'), 'success');
                  void load();
                } catch (error) {
                  toast(t('connectors.deleteFailed', { detail: describeApiError(error) }), 'error');
                }
              },
            },
          }, svgIcon('trash', 15)),
        ),
      );
    }
  }

  async function addConnector() {
    const name = sanitizeInline(nameInput.value, 60);
    const url = String(urlInput.value || '').trim();
    if (!url) {
      toast(t('connectors.mcpUrlRequired'), 'warn');
      return;
    }
    const authType = authSelect.value;
    const body = { name, url, authType };
    if (authType === 'bearer') {
      body.token = tokenInput.value;
    } else if (authType === 'oauth') {
      body.oauthClientId = clientIdInput.value;
      body.oauthClientSecret = clientSecretInput.value;
      body.tokenUrl = tokenUrlInput.value;
    }
    try {
      await api.addConnector(body);
      nameInput.value = '';
      urlInput.value = '';
      tokenInput.value = '';
      clientIdInput.value = '';
      clientSecretInput.value = '';
      tokenUrlInput.value = '';
      authSelect.value = 'none';
      syncAuthFields();
      toast(t('connectors.addedLegacy'), 'success');
      void load();
    } catch (error) {
      toast(t('connectors.addFailed', { detail: describeApiError(error) }), 'error');
    }
  }

  async function load() {
    try {
      const payload = await api.getConnectors();
      renderBuiltin(payload && payload.builtin);
      renderMine(payload && payload.connectors);
      status.textContent = t('connectors.scopeNote');
    } catch (error) {
      status.textContent = t('connectors.loadFailed', { detail: describeApiError(error) });
    }
  }

  const addBtn = el('button', {
    class: 'btn btn--primary btn--sm',
    type: 'button',
    on: { click: () => { void addConnector(); } },
  }, el('span', { text: t('connectors.join') }));

  const authForm = el('div', { class: 'auth-form' },
    el('div', { class: 'auth-form__row' }, el('label', { text: t('connectors.authType') }), authSelect),
    bearerRow,
    oauthRows,
  );

  const content = el('div', { class: 'connector-block' },
    el('label', { text: t('connectors.localService') }),
    builtinHost,
    el('label', { text: t('connectors.myHttps') }),
    myHost,
    el('div', { class: 'connector-add' }, nameInput, urlInput, addBtn),
    authForm,
    status,
  );
  sheet.show({
    title: t('connectors.title'),
    content,
    footer: [{ label: t('common.done'), variant: 'btn--primary', onClick: () => true }],
  });
  void load();
}

/** Accounts block: known users (current included) + "添加用户".
    Shared by the Settings sheet and the account manager sheet. */
function buildAccountBlock() {
  const list = el('div', { class: 'account-list', attrs: { role: 'list' } });

  async function deleteAccount(id) {
    if (id === identity.getUserId()) {
      toast(t('app.currentCannotDelete'), 'warn');
      return;
    }
    const ok = await ctx.confirm({
      title: t('app.deleteAccountTitle'),
      message: t('app.deleteAccountMessage', { account: accountLabel(id) }),
      confirmLabel: t('app.deleteAccountConfirm'),
      danger: true,
    });
    if (!ok) return;
    // v69 (DATA P2-7): delete the account's server-side data (stores, workspace,
    // DSH sessions) before clearing local state. If the gateway fails, keep the
    // local workspace so the user can retry instead of hiding the failure.
    try {
      await api.request(`/api/mirror/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (error) {
      toast(
        t('app.deleteAccountFailed', { account: accountLabel(id), detail: describeApiError(error) }),
        'error',
      );
      return;
    }
    // Guard against a pending debounced save re-writing this workspace after
    // we remove it, then clear every local trace of the account.
    flushConversationSave();
    forgetKnownUser(id);
    let removed = false;
    try {
      removed = deleteUserWorkspace(id) === true;
    } catch (error) {
      console.error('[accounts] deleteUserWorkspace failed', error);
    }
    if (!removed) {
      toast(t('app.cleanupWorkspaceFailed', { account: accountLabel(id) }), 'error');
      renderRows();
      return;
    }
    toast(t('app.accountDeleted', { account: accountLabel(id) }), 'success');
    renderRows();
  }

  function renderRows() {
    const current = identity.getUserId();
    const users = knownUsersWithCurrent();
    list.replaceChildren();
    for (const id of users) {
      const active = id === current;
      const rowButton = el(
        'button',
        {
          class: `account-row${active ? ' is-active' : ''}`,
          type: 'button',
          attrs: {
            role: 'listitem',
            'aria-current': active ? 'true' : 'false',
            'aria-label': active
              ? t('app.currentUserAria', { id })
              : t('app.switchUserAria', { id }),
            title: id,
          },
          on: {
            click: () => {
              if (active) {
                toast(t('app.alreadyCurrent', { id }), 'info');
                return;
              }
              if (switchUser(id)) sheet.close();
            },
          },
        },
        el('span', {
          class: 'account-row__avatar',
          text: (id || '?').slice(0, 1).toUpperCase(),
          attrs: { 'aria-hidden': 'true' },
        }),
        el('span', { class: 'account-row__name', text: accountLabel(id) }),
        active ? el('span', { class: 'account-row__badge', text: t('app.currentBadge') }) : null,
      );
      const delButton = active
        ? null
        : el(
            'button',
            {
              class: 'account-row__del',
              type: 'button',
              attrs: {
                'aria-label': t('app.deleteAccountAria', { id }),
                title: t('app.deleteAccount'),
              },
              on: {
                click: (event) => {
                  event.stopPropagation();
                  void deleteAccount(id);
                },
              },
            },
            svgIcon('trash', 15),
          );
      list.append(el('div', { class: 'account-row-wrap' }, rowButton, delButton));
    }
  }
  renderRows();

  const addInput = el('input', {
    type: 'text',
    maxlength: 64,
    placeholder: t('app.userIdPlaceholder'),
    attrs: { 'aria-label': t('app.newUserId'), autocomplete: 'off', spellcheck: 'false' },
  });
  function addAccount() {
    const next = sanitizeInline(addInput.value, 64);
    if (!next) {
      toast(t('app.userIdRequired'), 'warn');
      return;
    }
    if (!ACCOUNT_ID_RE.test(next)) {
      toast(t('app.userIdInvalid'), 'warn');
      return;
    }
    if (switchUser(next)) sheet.close();
  }
  addInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      addAccount();
    }
  });
  const addRow = el(
    'div',
    { class: 'account-add', hidden: true },
    addInput,
    el(
      'button',
      {
        class: 'btn btn--secondary btn--sm',
        type: 'button',
        on: { click: () => addAccount() },
      },
      el('span', { text: t('app.joinAndSwitch') }),
    ),
  );
  const addBtn = el(
    'button',
    {
      class: 'account-add-btn',
      type: 'button',
      on: {
        click: () => {
          addRow.hidden = false;
          addBtn.hidden = true;
          try {
            addInput.focus({ preventScroll: true });
          } catch {
            /* ignore */
          }
        },
      },
    },
    svgIcon('plus', 16),
    el('span', { text: t('app.addUser') }),
  );

  return el(
    'div',
    { class: 'sheet-field account-block' },
    el('label', { text: t('app.account') }),
    list,
    el('p', {
      class: 'sheet-note',
      text: t('app.accountNote'),
    }),
    addBtn,
    addRow,
  );
}

/** v3.5 「个人化记忆」block: enabled toggle, custom instructions, item list. */
function buildMemoryBlock() {
  const host = el('div', { class: 'memory-panel' });
  const status = el('p', { class: 'memory-panel__status sheet-note', text: t('app.memoryLoading') });

  const enabledInput = el('input', {
    type: 'checkbox',
    attrs: { 'aria-label': t('app.memoryEnable') },
  });
  const enabledRow = el(
    'label',
    { class: 'memory-panel__toggle' },
    enabledInput,
    el('span', { text: t('app.memoryEnable') }),
  );
  enabledInput.addEventListener('change', () => {
    void (async () => {
      try {
        await api.saveMemory({ enabled: enabledInput.checked });
        toast('记忆开关已更新。', 'success');
      } catch (error) {
        enabledInput.checked = !enabledInput.checked;
        toast(`更新失败：${describeApiError(error)}`, 'error');
      }
    })();
  });

  const instructionsInput = el('textarea', {
    rows: 4,
    maxlength: 8000,
    placeholder: t('app.customInstructionsPlaceholder'),
    attrs: { 'aria-label': t('app.customInstructions'), spellcheck: 'false' },
  });
  const saveInstructionsBtn = el(
    'button',
    { class: 'btn btn--primary btn--sm', type: 'button' },
    el('span', { text: t('app.saveInstructions') }),
  );
  saveInstructionsBtn.addEventListener('click', () => {
    void (async () => {
      try {
        await api.saveMemory({ customInstructions: instructionsInput.value });
        toast('自订指令已保存。', 'success');
      } catch (error) {
        toast(`保存失败：${describeApiError(error)}`, 'error');
      }
    })();
  });

  const list = el('div', { class: 'memory-panel__list', attrs: { role: 'list' } });
  const addInput = el('input', {
    type: 'text',
    maxlength: 2000,
    placeholder: t('app.newMemoryPlaceholder'),
    attrs: { 'aria-label': t('app.addMemory'), autocomplete: 'off' },
  });
  const addBtn = el(
    'button',
    { class: 'btn btn--secondary btn--sm', type: 'button' },
    el('span', { text: t('app.add') }),
  );

  async function addMemory() {
    const text = sanitizeText(addInput.value, 2000).trim();
    if (!text) {
      toast('请输入记忆内容。', 'warn');
      return;
    }
    try {
      await api.addMemoryItem(text);
      addInput.value = '';
      toast('已新增记忆。', 'success');
      await load();
    } catch (error) {
      toast(`新增失败：${describeApiError(error)}`, 'error');
    }
  }
  addBtn.addEventListener('click', () => { void addMemory(); });
  addInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void addMemory();
    }
  });

  function renderMemories(memories) {
    list.replaceChildren();
    if (!Array.isArray(memories) || !memories.length) {
      list.append(el('p', { class: 'connector-empty', text: t('app.noMemory') }));
      return;
    }
    for (const item of memories) {
      if (!item || typeof item.text !== 'string') continue;
      const id = typeof item.id === 'string' ? item.id : '';
      const delBtn = el(
        'button',
        {
          class: 'memory-panel__del',
          type: 'button',
          attrs: { 'aria-label': t('app.deleteMemory'), title: t('app.deleteMemory') },
          on: {
            click: () => {
              void (async () => {
                if (!id) {
                  toast('这条记忆暂时无法删除，请刷新后重试。', 'warn');
                  return;
                }
                try {
                  await api.deleteMemoryItem(id);
                  toast('已删除记忆。', 'success');
                  await load();
                } catch (error) {
                  toast(`删除失败：${describeApiError(error)}`, 'error');
                }
              })();
            },
          },
        },
        svgIcon('trash', 15),
      );
      list.append(
        el(
          'div',
          { class: 'memory-panel__item', attrs: { role: 'listitem' } },
          el('span', { class: 'memory-panel__item-text', text: item.text }),
          delBtn,
        ),
      );
    }
  }

  async function load() {
    try {
      const payload = await api.getMemory();
      const memory = payload && payload.memory ? payload.memory : {};
      enabledInput.checked = Boolean(memory.enabled);
      instructionsInput.value = typeof memory.customInstructions === 'string' ? memory.customInstructions : '';
      renderMemories(memory.memories);
      status.textContent = t('app.memoryNote');
    } catch (error) {
      status.textContent = `载入记忆失败：${describeApiError(error)}`;
    }
  }
  void load();

  host.append(
    enabledRow,
    el(
      'div',
      { class: 'sheet-field' },
      el('label', { text: t('app.customInstructions') }),
      instructionsInput,
      saveInstructionsBtn,
    ),
    el('label', { class: 'memory-panel__label', text: t('app.memoryItems') }),
    list,
    el('div', { class: 'memory-panel__add' }, addInput, addBtn),
    status,
  );
  return host;
}

/**
 * v3.7 「权限中心」block: master auto-approve switch + remembered sites.
 * The api-client methods are added by the lead; optional chaining keeps this
 * sheet safe if this build ships before those helpers exist.
 */
function buildApprovalScopesBlock() {
  const host = el('div', { class: 'v37-perms' });
  const status = el('p', { class: 'v37-perms__status sheet-note', text: t('app.permsLoading') });

  // Keep only the bare host (plus optional port) so pasting a full URL works;
  // '*' stays as the wildcard for every site.
  function normalizeSiteHost(raw) {
    let text = String(raw || '').trim().toLowerCase();
    if (!text) return '';
    if (text === '*') return '*';
    if (text.includes('://')) {
      try {
        text = new URL(text).host.toLowerCase();
      } catch {
        return '';
      }
    }
    if (text.startsWith('//')) text = text.slice(2);
    const at = text.lastIndexOf('@');
    if (at >= 0) text = text.slice(at + 1);
    const cut = text.search(/[/?#]/);
    if (cut >= 0) text = text.slice(0, cut);
    return text.trim().slice(0, 255);
  }

  const autoInput = el('input', {
    type: 'checkbox',
    attrs: { 'aria-label': t('app.autoApproveAllAria') },
  });
  const autoRow = el(
    'label',
    { class: 'v37-perms__toggle' },
    autoInput,
    el('span', { text: t('app.autoApproveAll') }),
  );
  const siteHostInput = el('input', {
    type: 'text',
    maxlength: 255,
    placeholder: t('app.sitePlaceholder'),
    attrs: { 'aria-label': t('app.siteHostAria'), autocomplete: 'off', spellcheck: 'false' },
  });
  const siteModeSelect = el(
    'select',
    { attrs: { 'aria-label': t('app.siteModeAria') } },
    el('option', { value: 'always', text: t('app.alwaysAllow') }),
    el('option', { value: 'never', text: t('app.alwaysDeny') }),
  );
  const addSiteBtn = el('button', {
    class: 'v37-perms__add-btn',
    type: 'button',
    text: t('app.add'),
  });
  const addSiteSection = el(
    'div',
    { class: 'v37-perms__add-section' },
    el('label', { class: 'memory-panel__label', text: t('app.addSite') }),
    el('div', { class: 'v37-perms__add' }, siteHostInput, siteModeSelect, addSiteBtn),
    el('p', {
      class: 'v37-perms__hint',
      text: t('app.addSiteHint'),
    }),
  );
  const list = el('div', { class: 'v37-perms__list', attrs: { role: 'list' } });
  let available = Boolean(
    api &&
      typeof api.getApprovalScopes === 'function' &&
      typeof api.setApprovalAuto === 'function' &&
      typeof api.setApprovalSite === 'function',
  );

  function renderSites(sites) {
    list.replaceChildren();
    const rows = Array.isArray(sites) ? sites : [];
    if (!rows.length) {
      list.append(el('p', { class: 'v37-perms__empty', text: t('app.noSites') }));
      return;
    }
    for (const item of rows) {
      const siteHost = String((item && item.host) || '').slice(0, 255) || '*';
      const mode = item && item.mode === 'never' ? 'never' : 'always';
      const removeBtn = el(
        'button',
        {
          class: 'v37-perms__remove',
          type: 'button',
          attrs: { 'aria-label': t('app.removeSiteAria', { host: siteHost }), title: t('app.remove') },
        },
        svgIcon('trash', 14),
      );
      removeBtn.addEventListener('click', () => {
        void (async () => {
          try {
            const payload = await api.removeApprovalSite?.(siteHost);
            toast('已移除站点授权。', 'success');
            applyScopes(payload && payload.scopes);
          } catch (error) {
            toast(`移除失败：${describeApiError(error)}`, 'error');
          }
        })();
      });
      list.append(
        el(
          'div',
          { class: 'v37-perms__row', attrs: { role: 'listitem' } },
          el('span', { class: 'v37-perms__host', text: siteHost }),
          el('span', {
            class: `v37-perms__mode v37-perms__mode--${mode}`,
            text: mode === 'always' ? t('app.alwaysAllow') : t('app.alwaysDeny'),
          }),
          removeBtn,
        ),
      );
    }
  }

  function applyScopes(scopes) {
    if (!scopes || typeof scopes !== 'object') return;
    autoInput.checked = scopes.autoApproveAll === true;
    renderSites(scopes.sites);
  }

  autoInput.addEventListener('change', () => {
    void (async () => {
      try {
        const payload = await api.setApprovalAuto?.(autoInput.checked);
        toast(autoInput.checked ? '已开启自动批准。' : '已关闭自动批准。', 'success');
        if (payload && payload.scopes) applyScopes(payload.scopes);
      } catch (error) {
        autoInput.checked = !autoInput.checked;
        toast(`更新失败：${describeApiError(error)}`, 'error');
      }
    })();
  });

  async function addSite() {
    if (!available || typeof api.setApprovalSite !== 'function') {
      toast('权限中心接口尚未就绪。', 'warn');
      return;
    }
    if (addSiteBtn.disabled) return;
    const siteHost = normalizeSiteHost(siteHostInput.value);
    if (!siteHost) {
      toast('请输入要记住的站点域名。', 'warn');
      siteHostInput.focus();
      return;
    }
    const mode = siteModeSelect.value === 'never' ? 'never' : 'always';
    addSiteBtn.disabled = true;
    try {
      const payload = await api.setApprovalSite(siteHost, mode);
      if (payload && payload.scopes) applyScopes(payload.scopes);
      siteHostInput.value = '';
      toast('已添加站点授权。', 'success');
    } catch (error) {
      toast(`添加失败：${describeApiError(error)}`, 'error');
    } finally {
      addSiteBtn.disabled = !available;
    }
  }

  addSiteBtn.addEventListener('click', () => { void addSite(); });
  siteHostInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void addSite();
    }
  });

  async function load() {
    if (!available || typeof api.getApprovalScopes !== 'function') {
      status.textContent = t('app.permsUnavailable');
      autoInput.disabled = true;
      siteHostInput.disabled = true;
      siteModeSelect.disabled = true;
      addSiteBtn.disabled = true;
      return;
    }
    try {
      const payload = await api.getApprovalScopes();
      applyScopes(payload && payload.scopes);
      status.textContent = t('app.permsNote');
    } catch (error) {
      status.textContent = `载入权限失败：${describeApiError(error)}`;
    }
  }
  void load();

  host.append(
    el('h3', { class: 'v37-perms__title', text: t('app.permissionCenter') }),
    autoRow,
    addSiteSection,
    el('label', { class: 'memory-panel__label', text: t('app.rememberedSites') }),
    list,
    status,
  );
  return host;
}

/** v74 — timeline display preference (shared with chat-stream via ui-prefs).
    The module is imported lazily so a build that predates it still boots; the
    three options render immediately and simply use the default until it loads. */
let timelinePrefsPromise = null;
function loadTimelinePrefs() {
  if (!timelinePrefsPromise) {
    timelinePrefsPromise = import('./state/ui-prefs.js').catch(() => null);
  }
  return timelinePrefsPromise;
}

const TIMELINE_MODE_OPTIONS = Object.freeze([
  {
    value: 'collapsed',
    labelKey: 'settings.timeline.collapsed',
    descKey: 'settings.timeline.collapsedDesc',
  },
  {
    value: 'current',
    labelKey: 'settings.timeline.current',
    descKey: 'settings.timeline.currentDesc',
  },
  {
    value: 'detailed',
    labelKey: 'settings.timeline.detailed',
    descKey: 'settings.timeline.detailedDesc',
  },
]);
const DEFAULT_TIMELINE_MODE = 'current';

function buildTimelineModeBlock() {
  const inputs = new Map();
  const optionsHost = el('div', {
    class: 'v74-timeline-mode__options',
    attrs: { role: 'radiogroup', 'aria-label': t('settings.timelineAria') },
  });
  const radioName = `v74-timeline-mode-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const status = el('p', {
    class: 'v74-timeline-mode__status sheet-note',
    text: t('settings.timelinePersisted'),
  });
  let disposed = false;
  let prefs = null;
  let unsubscribe = null;
  // A click that lands before the lazy import resolves must not be lost.
  let pendingMode = null;

  function paint(mode) {
    const value = TIMELINE_MODE_OPTIONS.some((item) => item.value === mode)
      ? mode
      : DEFAULT_TIMELINE_MODE;
    for (const [key, input] of inputs) {
      input.checked = key === value;
      const option = input.closest('.v74-timeline-mode__option');
      if (option && option.classList) option.classList.toggle('is-selected', key === value);
    }
  }

  function apply(mode) {
    if (prefs && typeof prefs.setTimelineMode === 'function') {
      let next = mode;
      try {
        next = prefs.setTimelineMode(mode);
      } catch {
        next = mode;
      }
      pendingMode = null;
      paint(typeof next === 'string' ? next : mode);
      return;
    }
    pendingMode = mode;
    paint(mode);
  }

  for (const option of TIMELINE_MODE_OPTIONS) {
    const input = el('input', {
      type: 'radio',
      name: radioName,
      value: option.value,
      attrs: { 'aria-label': t(option.labelKey) },
    });
    input.addEventListener('change', () => {
      if (input.checked) apply(option.value);
    });
    inputs.set(option.value, input);
    optionsHost.append(
      el(
        'label',
        { class: 'v74-timeline-mode__option' },
        input,
        el('span', { class: 'v74-timeline-mode__label', text: t(option.labelKey) }),
        el('span', { class: 'v74-timeline-mode__desc', text: t(option.descKey) }),
      ),
    );
  }
  paint(DEFAULT_TIMELINE_MODE);

  void loadTimelinePrefs().then((mod) => {
    if (disposed) return;
    if (!mod) {
      status.textContent = t('settings.timelineUnavailable');
      return;
    }
    prefs = mod;
    try {
      let current = typeof mod.getTimelineMode === 'function'
        ? mod.getTimelineMode()
        : DEFAULT_TIMELINE_MODE;
      if (pendingMode) {
        try {
          current = mod.setTimelineMode(pendingMode);
        } catch {
          current = pendingMode;
        }
        pendingMode = null;
      }
      paint(current);
      if (typeof mod.onTimelineModeChange === 'function') {
        unsubscribe = mod.onTimelineModeChange((mode) => {
          if (!disposed) paint(mode);
        });
      }
    } catch {
      status.textContent = t('settings.timelineUnavailable');
    }
  });

  return {
    el: el(
      'div',
      { class: 'v74-timeline-mode' },
      el('h3', { class: 'v74-timeline-mode__title', text: t('settings.timelineTitle') }),
      el('p', {
        class: 'v74-timeline-mode__hint sheet-note',
        text: t('settings.timelineHint'),
      }),
      optionsHost,
      status,
    ),
    dispose: () => {
      disposed = true;
      if (typeof unsubscribe === 'function') unsubscribe();
      unsubscribe = null;
    },
  };
}

/** v76 — interface language selector. Changing it persists the locale, updates
    <html lang>, and redraws the shell/pages in place (app.js remounts the
    components through onLocaleChange). */
function buildLanguageBlock() {
  const select = el('select', {
    class: 'settings-language__select',
    attrs: { 'aria-label': t('settings.language') },
    on: {
      change: (event) => {
        setLocale(event.target.value);
      },
    },
  },
    el('option', { value: 'zh', text: t('settings.languageZh') }),
    el('option', { value: 'en', text: t('settings.languageEn') }),
  );
  select.value = getLocale();
  return el(
    'div',
    { class: 'sheet-field settings-language' },
    el('label', { text: t('settings.language') }),
    select,
    el('p', { class: 'sheet-note', text: t('settings.languageHint') }),
  );
}

function openSettings() {
  const nameInput = el('input', {
    type: 'text',
    maxlength: 40,
    value: store.getState().museName || 'MioAgent',
    attrs: { 'aria-label': t('settings.nameAria') },
  });
  const timelineModeBlock = buildTimelineModeBlock();
  settingsSheetOpen = true;
  sheet.show({
    title: t('settings.title'),
    onClose: () => {
      settingsSheetOpen = false;
      timelineModeBlock.dispose();
    },
    content: [
      el(
        'div',
        { class: 'sheet-field' },
        el('label', { text: t('settings.name') }),
        nameInput,
      ),
      buildLanguageBlock(),
      timelineModeBlock.el,
      buildAccountBlock(),
      el('button', {
        class: 'account-add-btn',
        type: 'button',
        attrs: { 'aria-label': t('settings.setPassword') },
        on: { click: () => openSetPassword() },
      }, svgIcon('lock', 16), el('span', { text: t('settings.setPassword') })),
      ...(identity.getSessionToken()
        ? []
        : [
            el('button', {
              class: 'account-add-btn',
              type: 'button',
              attrs: { 'aria-label': t('settings.loginExisting') },
              on: { click: () => { void promptLogin({ force: true }); } },
            }, svgIcon('lock', 16), el('span', { text: t('settings.loginExisting') })),
          ]),
      buildMemoryBlock(),
      buildApprovalScopesBlock(),
      el('button', {
        class: 'account-add-btn',
        type: 'button',
        attrs: { 'aria-label': t('app.connectors') },
        on: { click: () => { sheet.close(); setView('connectors'); } },
      }, svgIcon('plug', 16), el('span', { text: t('settings.connectors') })),
    ],
    footer: [
      { label: t('common.cancel'), variant: 'btn--secondary', onClick: () => {} },
      {
        label: t('common.save'),
        variant: 'btn--primary',
        onClick: () => {
          const name = sanitizeInline(nameInput.value, 40) || 'MioAgent';
          localSet('muse.mirror.name.v1', name);
          store.setState({ museName: name });
          return true;
        },
      },
    ],
  });
}

function renameMioAgent() {
  openSettings();
}

/** Multi-user demo switcher: the account manager sheet. */
function openSwitchUser() {
  sheet.show({
    title: t('settings.account'),
    content: buildAccountBlock(),
    footer: [{ label: t('common.done'), variant: 'btn--primary', onClick: () => true }],
  });
}

async function cancelTask() {
  const state = store.getState();
  const taskId = state.activeTaskId;
  pendingInterject = null;
  if (!taskId) {
    clearPendingUser();
    return;
  }
  const run = (state.taskRuns || {})[taskId];
  if (run && run.terminal) {
    // Already terminal: nothing to cancel on the server. Clear only this
    // task's pending marker (P2-6).
    clearPendingUser(taskId);
    cleanupPendingSandboxCards(taskId);
    return;
  }
  const previousStatus =
    run && AGENT_RUNNING_PHASES.includes(run.status) && run.status !== 'cancelling'
      ? run.status
      : 'running';
  const now = Date.now();
  // v70 (P2-1): enter the non-terminal `cancelling` state while the gateway
  // handles the request. Do NOT write terminal cancelled yet.
  store.setState((current) => ({
    ...beginCancel(current, taskId, now),
    ...(current.activeTaskId === taskId ? { agentPhase: 'cancelling', phaseLabel: '正在取消' } : {}),
  }));
  updateTaskStatus(taskId, 'cancelling');
  addActivity('info', '用户按下停止，正在取消当前任务。', { source: 'client' });
  try {
    await api.cancelAgent(taskId);
    const at = Date.now();
    store.setState((current) => {
      const patch = cancelRun(current, taskId, at, { confirmed: true });
      return current.activeTaskId === taskId
        ? { ...patch, agentPhase: 'idle', phaseLabel: '已停止' }
        : patch;
    });
    const settled = (store.getState().taskRuns || {})[taskId];
    updateTaskStatus(taskId, taskDisplayStatusForRun(settled) || 'cancelled');
    clearPendingUser(taskId);
    // v61: the task is over; a still-undecided approval card is stale.
    cleanupPendingSandboxCards(taskId);
    addActivity('info', '已停止当前任务。', { source: 'client' });
    toast('已停止当前任务。', 'info');
    setTimeout(() => { void flushPendingPrompt(); }, 300);
  } catch (error) {
    const result = await handleCancelFailure(taskId, previousStatus);
    if (result.terminal) setTimeout(() => { void flushPendingPrompt(); }, 300);
  }
}

function toggleThinking(thoughtId) {
  store.setState((state) => ({
    ui: { ...state.ui, expandedThinking: { ...state.ui.expandedThinking, [thoughtId]: !state.ui.expandedThinking[thoughtId] } },
  }));
}

function toggleTool(stepId) {
  store.setState((state) => ({
    ui: { ...state.ui, collapsedTools: { ...state.ui.collapsedTools, [stepId]: !state.ui.collapsedTools[stepId] } },
  }));
}

function toggleRun(runId) {
  store.setState((state) => ({
    ui: {
      ...state.ui,
      expandedRuns: {
        ...(state.ui.expandedRuns || {}),
        [runId]: !(state.ui.expandedRuns || {})[runId],
      },
    },
  }));
}

function toggleTask(taskId) {
  store.setState((state) => ({
    ui: {
      ...state.ui,
      collapsedTasks: {
        ...state.ui.collapsedTasks,
        [taskId]: !state.ui.collapsedTasks[taskId],
      },
    },
  }));
}

async function refreshAll() {
  await Promise.all([refreshHealth(), loadCases(), refreshSessions()]);
}

// v44 — task-control pause/resume. The buttons live on each run group; these
// actions talk to /api/mirror/task-control/:id/{pause,resume}. They return a
// boolean so the caller can roll back its optimistic UI on failure.
async function pauseTask(taskId) {
  const id = sanitizeId(taskId);
  if (!id) {
    toast('找不到要暂停的任务。', 'warn');
    return false;
  }
  try {
    const result = await api.pauseTask(id);
    if (result && result.ok === false) throw new Error(result.message || result.error || '暂停失败');
    addActivity('info', `已暂停任务 ${shortId(id, 8)}`, { source: 'client' });
    return true;
  } catch (error) {
    toast(`暂停失败：${describeApiError(error)}`, 'error');
    return false;
  }
}

async function resumeTask(taskId) {
  const id = sanitizeId(taskId);
  if (!id) {
    toast('找不到要继续的任务。', 'warn');
    return false;
  }
  try {
    const result = await api.resumeTask(id);
    if (result && result.ok === false) throw new Error(result.message || result.error || '继续失败');
    addActivity('info', `已继续任务 ${shortId(id, 8)}`, { source: 'client' });
    return true;
  } catch (error) {
    toast(`继续失败：${describeApiError(error)}`, 'error');
    return false;
  }
}

function setInboxUnread(count) {
  const value = Math.max(0, Math.floor(Number(count) || 0));
  if (store.getState().inboxUnread === value) return;
  store.setState({ inboxUnread: value });
}

/** v74 — the turn that contains `message`: its user prompt plus the answers
    before the next user message. Used by branchMessage() to seed a child
    conversation with a copy of that turn. */
function buildBranchTurn(message) {
  const state = store.getState();
  const messages = Array.isArray(state.messages) ? state.messages : [];
  const targetId = sanitizeId(message && message.id) || '';
  const targetMessageId = sanitizeId(message && message.messageId) || '';
  let index = messages.findIndex((item) => item && item.id === targetId);
  if (index < 0 && targetMessageId) {
    index = messages.findIndex(
      (item) => item && item.role === 'agent' && sanitizeId(item.messageId) === targetMessageId,
    );
  }
  if (index < 0) return null;
  const target = messages[index];
  let userIndex = -1;
  if (target.role === 'user') {
    userIndex = index;
  } else if (target.role === 'agent') {
    const taskId = sanitizeId(target.taskId) || '';
    let ownerId = '';
    if (taskId) {
      const run = (state.taskRuns || {})[taskId];
      ownerId =
        sanitizeId(run && run.userMessageId) ||
        sanitizeId((state.taskTurns || {})[taskId]) ||
        '';
    }
    if (ownerId) {
      userIndex = messages.findIndex(
        (item) => item && item.role === 'user' && sanitizeId(item.id) === ownerId,
      );
    }
    if (userIndex < 0) {
      for (let i = index; i >= 0; i -= 1) {
        if (messages[i] && messages[i].role === 'user') {
          userIndex = i;
          break;
        }
      }
    }
  }
  if (userIndex < 0) return null;
  let end = messages.length;
  for (let i = userIndex + 1; i < messages.length; i += 1) {
    if (messages[i] && messages[i].role === 'user') {
      end = i;
      break;
    }
  }
  const picked = messages
    .slice(userIndex, end)
    .filter((item) => item && (item.role === 'user' || item.role === 'agent'))
    .map((item) => {
      // v77 (P1-2): the copied turn must not point at the source
      // conversation's task/receipt/retry records. Stripping these ids keeps
      // receipt/grader cards (and retry linkage) from mounting for tasks the
      // new conversation has no run for.
      const copy = { ...item };
      delete copy.taskId;
      delete copy.messageId;
      delete copy.retryOf;
      delete copy.retryAttempt;
      if (copy.role === 'user' && copy.pending) copy.pending = false;
      return ensureMessageGroupId(copy);
    });
  if (!picked.length || picked[0].role !== 'user') return null;
  const userText = typeof picked[0].text === 'string' ? picked[0].text : '';
  const title = sanitizeConversationTitle(
    `分支 · ${makeConversationTitle(userText, state.activeCaseId, state.cases)}`,
  );
  return { title, messages: picked };
}

function branchMessage(message) {
  try {
    const turn = buildBranchTurn(message);
    if (!turn) {
      toast('找不到这条消息所在的对话轮次。', 'warn');
      return false;
    }
    const created = createConversation(turn.title, { messages: turn.messages });
    if (created) toast('已把这一轮复制到新的子会话。', 'success');
    return created;
  } catch (error) {
    toast(`分支失败：${describeApiError(error)}`, 'error');
    return false;
  }
}

/** v74 — regenerate the answer for the turn containing `message`. With
    { withoutMemory: true } the retry sends a one-off memory:false override
    (the gateway's contextOverrides contract); otherwise it is a normal retry. */
async function regenerateMessage(message, options = {}) {
  try {
    const state = store.getState();
    let taskId = sanitizeId(message && message.taskId) || '';
    if (!taskId) {
      const messages = Array.isArray(state.messages) ? state.messages : [];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const item = messages[i];
        if (item && item.role === 'agent' && sanitizeId(item.taskId)) {
          taskId = sanitizeId(item.taskId);
          break;
        }
      }
    }
    if (!taskId) {
      toast('这条回答暂时无法重新生成。', 'warn');
      return false;
    }
    if (options && options.withoutMemory) {
      const target = resolveRetryTarget(state, taskId);
      if (!target) {
        toast('找不到这一轮的问题，无法重新生成。', 'warn');
        return false;
      }
      return await sendPrompt(target.text, null, null, {
        ...target.opts,
        contextOverrides: { ...(state.ui && state.ui.contextOverrides), memory: false },
      });
    }
    return await retryRun(taskId);
  } catch (error) {
    toast(`重新生成失败：${describeApiError(error)}`, 'error');
    return false;
  }
}

/** v74 — report an answer (message group). The feedback endpoint is the
    existing submitFeedback route; groupId + hash + excerpt travel with it. */
async function reportMessage(message, hash) {
  try {
    const state = store.getState();
    const groupId =
      (typeof (message && message.groupId) === 'string' && message.groupId) ||
      messageGroupId(message || {});
    const hashText =
      typeof hash === 'string' && hash ? hash.slice(0, 128) : groupId;
    const messageId =
      sanitizeId(message && (message.messageId || message.id)) || groupId;
    const excerpt = sanitizeText(
      typeof (message && message.text) === 'string' ? message.text : '',
      500,
    );
    const conversationId = identity.getConversationId() || state.activeConversationId || '';
    const taskId = sanitizeId(message && message.taskId) || '';
    const submit = ctx.api && ctx.api.submitFeedback;
    if (typeof submit !== 'function') {
      toast('反馈服务暂时不可用，请稍后再试。', 'warn');
      return false;
    }
    await submit.call(ctx.api, {
      messageId,
      conversationId,
      taskId,
      rating: 'down',
      excerpt,
      groupId,
      hash: hashText,
      comment: `举报消息组 ${groupId}（哈希 ${hashText}）`,
    });
    toast('已提交举报，我们会查看这条回答。', 'success');
    return true;
  } catch (error) {
    toast(`举报失败：${describeApiError(error)}`, 'error');
    return false;
  }
}

async function copyText(text) {
  try {
    const value = String(text == null ? '' : text);
    if (!value) {
      toast('没有可复制的内容。', 'warn');
      return false;
    }
    await navigator.clipboard.writeText(value);
    toast('已复制。', 'success');
    return true;
  } catch (error) {
    toast(`复制失败：${describeApiError(error)}`, 'error');
    return false;
  }
}

async function copyHash(hash) {
  return copyText(hash);
}

ctx.actions = {
  setView,
  toggleRail,
  openDrawer,
  closeDrawer,
  openSearchPalette,
  closeSearchPalette,
  // v85 — legacy action name kept for the desktop rail button; it now opens
  // the global search palette instead of the drawer.
  openDrawerSearch: () => openSearchPalette(),
  openSwitchUser,
  switchUser,
  switchConversation: (conversationId) => {
    if (switchConversation(conversationId)) updateUi({ drawerOpen: false });
  },
  // v3.7: used by inbox items — jump into the conversation that produced a
  // notification, then reveal the chat view.
  openConversation: (conversationId) => {
    if (!conversationId) {
      setView('chat');
      return;
    }
    const found = store.getState().conversations.find((item) => item && item.id === conversationId);
    if (found) switchConversation(conversationId);
    setView('chat');
  },
  deleteConversation,
  openActivity,
  showActivity,
  closeActivity,
  openMoreMenu,
  openComposerMenu,
  openContextLens,
  // v65 (FLOW-REVIEW P0-1): context-lens toggles persist here so the next
  // sendPrompt carries the same contextOverrides map.
  saveContextOverrides,
  // v65: fetch sandbox.ready credentials via the owner-scoped GET (the
  // control-channel broadcast is credential-free since v64).
  // v91 (F1): callers may `void` this action; it never rejects.
  resolveSandboxReady: (requestId) => resolveSandboxReadyCredentials(requestId).catch(() => null),
  openConnectors,
  openSettings,
  renameMioAgent,
  openBrowser,
  closeBrowser,
  cloneSession: async () => {
    try {
      await createMirrorSession();
      toast('已建立真实浏览器会话。', 'success');
    } catch (error) {
      toast(`建立失败：${describeApiError(error)}`, 'error');
    }
  },
  switchSession,
  destroyActiveSession: async () => {
    const id = store.getState().activeSessionId;
    if (!id) return;
    const ok = await ctx.confirm({
      title: '销毁当前浏览器会话？',
      message: `会话 ${shortId(id, 8)} 将被关闭。`,
      confirmLabel: '销毁',
      danger: true,
    });
    if (ok) {
      await destroySessionInternal(id);
      toast('会话已销毁。', 'success');
    }
  },
  toggleControl,
  setQuality,
  navigateBrowser,
  captureScreenshot,
  reconnectSocket: () => {
    const id = store.getState().activeSessionId;
    if (!id) {
      toast('没有可重连的会话。', 'warn');
      return;
    }
    authRecoveryCount = 0;
    reconnectAttempts = 0;
    openSocketFor(id);
  },
  sendPrompt,
  retryRun,
  // v6.4: alias accepted by the turn footer / receipt card (ctx.actions).
  retryTask: retryRun,
  compactContext,
  copyMessage: async (message) => {
    try {
      const text = typeof (message && message.text) === 'string' ? message.text : '';
      if (!text) {
        toast('没有可复制的内容。', 'warn');
        return false;
      }
      await navigator.clipboard.writeText(text);
      toast('已复制消息。', 'success');
      return true;
    } catch (error) {
      toast(`复制失败：${describeApiError(error)}`, 'error');
      return false;
    }
  },
  retryMessage: (message) => {
    try {
      // v6.4 (P0-3): an answer bubble that belongs to a task retries that
      // turn as a new attempt (same user bubble) instead of asking the same
      // question again as a brand-new user message.
      const taskId = sanitizeId(message && message.taskId) || '';
      if (taskId) {
        void retryRun(taskId);
        return true;
      }
      const messages = store.getState().messages || [];
      const index = messages.findIndex((item) => item === message || (item && message && item.id === message.id));
      if (index < 0) {
        toast('找不到可重试的消息。', 'warn');
        return false;
      }
      let userText = '';
      for (let i = index - 1; i >= 0; i -= 1) {
        if (messages[i] && messages[i].role === 'user' && typeof messages[i].text === 'string') {
          userText = messages[i].text;
          break;
        }
      }
      if (!userText.trim()) {
        toast('这则消息之前没有可重试的用户消息。', 'warn');
        return false;
      }
      void sendPrompt(userText);
      return true;
    } catch (error) {
      toast(`重试失败：${describeApiError(error)}`, 'error');
      return false;
    }
  },
  branchMessage,
  regenerateMessage,
  reportMessage,
  copyHash,
  copyText,
  editMessage: (message) => {
    try {
      const text = typeof (message && message.text) === 'string' ? message.text : '';
      if (!text) {
        toast('没有可编辑的内容。', 'warn');
        return false;
      }
      if (composer && typeof composer.setText === 'function') {
        composer.setText(text);
        if (typeof composer.focus === 'function') composer.focus();
        toast('已将消息填入输入框。', 'success');
        return true;
      }
      toast('输入框尚未就绪。', 'warn');
      return false;
    } catch (error) {
      toast(`编辑失败：${describeApiError(error)}`, 'error');
      return false;
    }
  },
  rateMessage: (message, kind) => {
    try {
      const key = 'mioagent.message-ratings.v1';
      let ratings = {};
      try {
        const raw = localStorage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') ratings = parsed;
        }
      } catch {
        ratings = {};
      }
      const messageId = (message && (message.messageId || message.id)) || '';
      const ratingId = messageId || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const rating = kind === 'down' ? 'down' : 'up';
      ratings[ratingId] = { kind: rating, at: Date.now() };
      try {
        localStorage.setItem(key, JSON.stringify(ratings));
      } catch {
        /* storage may be full or blocked; the toast still reports the action */
      }
      // v5.3 — answer-feedback loop (ROADMAP #15): persist to the gateway so
      // future prompts can reference it. Fire-and-forget: a failed request
      // must not block the rating UI or the local fallback above.
      if (messageId) {
        const state = store.getState();
        const conversationId = identity.getConversationId() || state.activeConversationId || '';
        const taskId = sanitizeId(message && message.taskId) || state.activeTaskId || '';
        const excerpt = sanitizeText(
          typeof (message && message.text) === 'string' ? message.text : '',
          500,
        );
        try {
          const pending = ctx.api?.submitFeedback?.({
            messageId,
            conversationId,
            taskId,
            rating,
            excerpt,
          });
          if (pending && typeof pending.catch === 'function') pending.catch(() => {});
        } catch {
          /* feedback is best effort; never block the UI */
        }
      }
      toast('已反馈', 'success');
      return true;
    } catch (error) {
      toast(`反馈失败：${describeApiError(error)}`, 'error');
      return false;
    }
  },
  shareMessage: async () => {
    try {
      const state = store.getState();
      const messages = (state.messages || []).slice(-50).map((m) => ({
        role: m.role === 'agent' ? 'agent' : m.role === 'user' ? 'user' : m.role || 'system',
        text: typeof m.text === 'string' ? m.text.slice(0, 8000) : '',
      }));
      const payload = await api.createShare({
        title: state.conversationTitle || '主会话',
        messages,
      });
      if (!payload || typeof payload.url !== 'string' || !payload.url) {
        throw new ApiError('分享回应缺少网址。', { code: 'INVALID_RESPONSE' });
      }
      const origin = window.location && window.location.origin ? window.location.origin : '';
      const link = `${origin}${payload.url}`;
      await navigator.clipboard.writeText(link);
      toast('分享链接已复制。', 'success');
      return link;
    } catch (error) {
      toast(`分享失败：${describeApiError(error)}`, 'error');
      return false;
    }
  },
  uploadAttachment: async (file) => {
    try {
      if (!file || typeof file.name !== 'string') {
        toast(t('app.upload.invalidAttachment'), 'warn');
        return null;
      }
      if (file.size > 8 * 1024 * 1024) {
        toast(t('app.upload.tooLarge'), 'warn');
        return null;
      }
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          const comma = result.indexOf(',');
          resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(new Error(t('app.upload.readFailed')));
        reader.readAsDataURL(file);
      });
      const payload = await api.uploadFile({
        name: file.name,
        mime: file.type || 'application/octet-stream',
        dataBase64,
      });
      const uploaded = payload && payload.file;
      if (!uploaded || typeof uploaded.path !== 'string' || !uploaded.path) {
        throw new ApiError(t('app.upload.missingPath'), { code: 'INVALID_RESPONSE' });
      }
      const name = uploaded.name || file.name;
      const pdf = uploaded.pdf && typeof uploaded.pdf === 'object' ? uploaded.pdf : null;
      if (pdf && pdf.status === 'extracted') {
        let cut = '';
        if (pdf.truncated) {
          const parts = [];
          if (pdf.truncatedPages) parts.push(t('app.upload.pdfCutPages', { pages: pdf.truncatedPages }));
          if (pdf.truncatedChars) parts.push(t('app.upload.pdfCutChars'));
          if (parts.length) cut = t('app.upload.pdfCut', { detail: parts.join(t('app.upload.pdfCutJoin')) });
        }
        toast(
          t('app.upload.pdfExtracted', {
            name,
            extracted: pdf.extractedPages || 0,
            pages: pdf.pages || 0,
            cut,
          }),
          'success',
        );
      } else if (pdf && pdf.status === 'no_extractor') {
        toast(t('app.upload.pdfNoExtractor', { name }), 'warn');
      } else if (pdf && pdf.status === 'empty') {
        toast(t('app.upload.pdfEmpty', { name }), 'warn');
      } else if (pdf && pdf.status === 'failed') {
        toast(
          t('app.upload.pdfFailed', {
            name,
            message: pdf.message || t('app.upload.pdfFailedFallback'),
          }),
          'warn',
        );
      } else {
        toast(t('app.upload.uploaded', { name }), 'success');
      }
      return {
        name: uploaded.name || file.name,
        path: uploaded.path,
        kind: uploaded.kind || 'file',
        mime: uploaded.mime || '',
        displayName: uploaded.displayName || file.name,
      };
    } catch (error) {
      toast(t('app.upload.failed', { detail: describeApiError(error) }), 'error');
      return null;
    }
  },
  loadModels: async () => {
    try {
      const payload = await api.getModels();
      const models = payload && Array.isArray(payload.models) ? payload.models : [];
      return {
        default: typeof (payload && payload.default) === 'string' ? payload.default : '',
        models: models
          .filter((item) => item && typeof item.id === 'string' && item.id)
          .map((item) => ({
            id: item.id,
            label: typeof item.label === 'string' && item.label ? item.label : item.id,
            provider: typeof item.provider === 'string' ? item.provider : '',
          })),
      };
    } catch (error) {
      toast(`载入模型失败：${describeApiError(error)}`, 'error');
      return { default: '', models: [] };
    }
  },
  fillCase,
  retryCases: loadCases,
  startBrowserOnly,
  newConversation,
  toggleTask,
  cancelTask,
  pauseTask,
  resumeTask,
  setInboxUnread,
  toggleSendMode,
  toggleThinking,
  toggleTool,
  toggleRun,
  decideApproval,
  takeoverFromApproval,
  reportFrame,
  refreshAll,
};

// v85 — install the palette's global Ctrl/Cmd+K listener as soon as actions
// exist, so the shortcut works before the palette is opened for the first time.
ensureSearchPalette();

// ---------------------------------------------------------------------------
// v44 — unread notification badge on the desktop rail and mobile drawer.
// The rail/drawer components are not owned by this change, so decorate their
// existing 收件箱 buttons in place (they are static per page load).
let lastInboxBadge = -1;
function syncInboxBadges(count) {
  const value = Math.max(0, Math.floor(Number(count) || 0));
  if (value === lastInboxBadge) return;
  lastInboxBadge = value;
  const buttons = document.querySelectorAll('button[aria-label="收件箱"], button[data-v44-inbox="1"]');
  for (const button of buttons) {
    if (!button.getAttribute('data-v44-inbox')) button.setAttribute('data-v44-inbox', '1');
    let badge = button.querySelector('.v44-inbox-badge');
    if (value > 0) {
      if (!badge) {
        badge = el('span', { class: 'v44-inbox-badge', attrs: { 'aria-hidden': 'true' } });
        button.append(badge);
      }
      badge.textContent = value > 99 ? '99+' : String(value);
      button.classList.add('v44-has-unread');
    } else {
      if (badge) badge.remove();
      button.classList.remove('v44-has-unread');
    }
  }
}

// Render loop
// ---------------------------------------------------------------------------
function render(state) {
  ctx.state = state;
  // Desktop: activity opens as the full-right-panel overlay page.
  // <1100px: the right activity panel slides in as a drawer instead, so the
  // full-screen activity page stays hidden and the chat stays underneath.
  const overlayActivity = Boolean(state.ui.activityOpen) && isDesktop();
  dom.app.classList.toggle('is-activity', overlayActivity);
  const workspace = document.getElementById('workspace');
  if (workspace) {
    workspace.classList.remove('browser-panel-hidden');
    workspace.classList.toggle('rail-collapsed', Boolean(state.ui.railCollapsed));
    workspace.classList.toggle('activity-open', Boolean(state.ui.activityOpen));
    // Desktop: rightPanelVisible=false collapses the third grid track to 0px
    // (v74-shell.css); the class also powers the push transition.
    workspace.classList.toggle(
      'activity-hidden',
      isDesktop() && state.ui.rightPanelVisible === false,
    );
  }
  // Keep the rail toggle's accessible name truthful after collapsing.
  const collapseToggle = document.querySelector('.rail-collapse');
  if (collapseToggle) {
    const collapseLabel = state.ui.railCollapsed ? t('nav.expandRail') : t('nav.collapseRail');
    if (collapseToggle.getAttribute('aria-label') !== collapseLabel) {
      collapseToggle.setAttribute('aria-label', collapseLabel);
    }
    if (collapseToggle.title !== collapseLabel) collapseToggle.title = collapseLabel;
  }

  for (const [id, node] of Object.entries(pages)) {
    node.hidden = state.view !== id || overlayActivity;
  }
  dom.activity.hidden = !overlayActivity;

  header.update(state);
  desktopRail.update(state);
  desktopActivityPage.update(state);
  welcome.update(state);
  chatStream.update(state);
  composer.update(state);
  browserCard.update(state);
  activityPage.update(state);
  skillsPage.update(state);
  scheduledPage.update(state);
  libraryPage.update(state);
  goalsPage.update(state);
  ideasPage.update(state);
  // v3.7 page refresh (each page self-throttles and no-ops when inactive).
  usagePage.update(state);
  identityPage.update(state);
  inboxPage.update(state);
  connectorsPage.update(state);
  drawer.update(state);
  syncInboxBadges(state.inboxUnread);

  mountBrowser(Boolean(state.ui.browserExpanded) && !state.ui.activityOpen);
  if (dom.browserSlot) {
    // v43: the compact card may stay mounted after the task ends (sandbox idle
    // TTL) so the user can still review it. Only hide the slot when there is
    // neither a session nor an open overlay.
    dom.browserSlot.hidden = Boolean(
      !state.activeSessionId && !state.ui.browserExpanded,
    );
  }

  if (state.booted && dom.boot && !dom.boot.hidden) {
    dom.boot.hidden = true;
  }
}

store.subscribe(render);

// v76 — language switch: redraw the whole shell and the current page in place.
// The settings sheet (where the selector lives) is reopened in the new locale.
onLocaleChange(() => {
  const reopenSettings = settingsSheetOpen;
  if (reopenSettings) sheet.close(false);
  destroyShell();
  createShell();
  render(store.getState());
  // v85 — the palette lives outside the shell; redraw its labels in place.
  searchPalette?.refresh?.();
  if (reopenSettings) openSettings();
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
// Last-resort workspace: the UI must never hang on the boot screen because of
// a broken or unavailable localStorage. A healthy localStorage always wins.
function ensureWorkspace() {
  const userId = identity.getUserId();
  try {
    const workspace = loadWorkspace(userId);
    if (workspace && Array.isArray(workspace.conversations) && workspace.conversations.length > 0) {
      return workspace;
    }
  } catch (error) {
    console.error('[boot] workspace load failed', error);
  }
  const now = Date.now();
  const main = { id: uid('main'), kind: 'main', title: '主会话', createdAt: now, updatedAt: now };
  const workspace = { activeId: main.id, conversations: [main] };
  try {
    saveWorkspace(userId, workspace);
  } catch {
    /* ignore */
  }
  return workspace;
}

/**
 * v68 (P2-10): import the legacy history array once, then delete the key.
 * Only a fully successful import removes it; a quota failure keeps it for the
 * next boot instead of silently discarding the user's old conversations.
 */
function migrateLegacyHistoryIfAny() {
  try {
    const legacy = loadHistory();
    if (!legacy.items.length) {
      clearLegacyHistory();
      return;
    }
    const result = migrateLegacyHistory(legacy.items);
    if (result.failed === 0) clearLegacyHistory();
    if (result.imported > 0) {
      addActivity('info', `已导入 ${result.imported} 条旧对话。`, { source: 'client' });
    }
  } catch (error) {
    console.error('[boot] legacy history migration failed', error);
  }
}

async function boot() {
  try {
    // v76 — localize the boot screen before the first network round-trip.
    const bootText = dom.boot && dom.boot.querySelector('.boot-screen__text');
    if (bootText) bootText.textContent = t('boot.loading');
    migrateLegacyHistoryIfAny();
    // The workspace (main + sub conversations) is the single source of truth
    // for the active conversation; the identity's conversationId is aligned to
    // it so X-Conversation-Id always matches the conversation shown in the UI.
    const workspace = ensureWorkspace();
    const chosen =
      workspace.conversations.find((item) => item.id === workspace.activeId) ||
      workspace.conversations.find((item) => item.kind === 'main') ||
      workspace.conversations[0];
    identity.setConversationId(chosen.id);
    rememberUser(identity.getUserId());
    store.setState({
      userId: identity.getUserId(),
      tenantId: identity.getTenantId(),
      conversations: workspace.conversations,
      ...conversationStateFor(chosen),
      ui: {
        ...store.getState().ui,
        contextOverrides: loadContextOverrides(chosen.id),
      },
    });
    store.setState({ booted: true });
  } catch (error) {
    // Never leave the boot splash spinning forever: hide it and report the
    // failure instead of an infinite "正在准备…" state.
    console.error('[boot] bootstrap failed', error);
    store.setState({ booted: true });
    throw error;
  }

  render(store.getState());
  await refreshAll();
  // v3.2: listen for tool-level sandbox events from the moment the app boots.
  connectControlWs();
  // v61: recover an approval card whose WS broadcast was missed before/at boot.
  void syncPendingSandboxRequests('boot');
  startPendingSandboxWatch();
  void syncConversationTasks();
  syncConversationExtras();
  // v44: show the unread badge immediately, even before the inbox page is opened.
  void inboxPage.refreshUnread();

  setInterval(() => {
    const state = store.getState();
    if (state.connection !== 'online' || !document.visibilityState || document.visibilityState === 'hidden') return;
    refreshHealth();
    refreshSessions();
    const now = Date.now();
    for (const session of state.localSessions) {
      if (!session.tokenExpiresAt) continue;
      const expiry = Date.parse(session.tokenExpiresAt);
      if (Number.isFinite(expiry) && expiry - now < 60000) renewSessionToken(session.sessionId).catch(() => {});
    }
  }, 30000);

}

boot().catch((error) => {
  toast(`启动失败：${describeApiError(error)}`, 'error');
  if (dom.boot && dom.boot.querySelector('.boot-screen__text')) {
    dom.boot.querySelector('.boot-screen__text').textContent = t('boot.failed');
  }
});

// v63 (P1-9): localStorage quota/unavailable failures used to be swallowed;
// surface them so the user knows the newest conversation may not persist.
window.addEventListener('mioagent:storage-error', (event) => {
  const detail = event && event.detail && typeof event.detail === 'object' ? event.detail : {};
  const message = detail.quota
    ? '浏览器本地存储已满，最新对话可能无法保存。请删除部分旧会话或清理站点数据。'
    : '浏览器本地存储不可用，最新对话可能无法保存。';
  toast(message, 'warn');
  addActivity('warn', `对话保存失败：${detail.message || message}`, { source: 'client' });
});

// Watchdog: if boot never completes, say so instead of spinning forever.
setTimeout(() => {
  if (store.getState().booted) return;
  if (dom.boot && dom.boot.querySelector('.boot-screen__text')) {
    dom.boot.querySelector('.boot-screen__text').textContent = t('boot.slow');
  }
}, 8000);

window.addEventListener('beforeunload', () => {
  flushConversationSave();
  if (wsSocket) {
    try {
      wsSocket.close(1000, 'page unload');
    } catch {
      /* ignore */
    }
  }
});

window.addEventListener('resize', () => render(store.getState()));

// v77 (P1-3): keep the activity state machine in sync with the CSS breakpoint.
// Desktop (>=1100) drives the right panel only through rightPanelVisible; the
// mobile overlay flag is cleared whenever the window crosses the breakpoint.
const desktopMediaQuery = window.matchMedia ? window.matchMedia('(min-width: 1100px)') : null;
if (desktopMediaQuery) {
  const onDesktopBreakpointChange = () => {
    updateUi({ activityOpen: false });
  };
  if (typeof desktopMediaQuery.addEventListener === 'function') {
    desktopMediaQuery.addEventListener('change', onDesktopBreakpointChange);
  } else if (typeof desktopMediaQuery.addListener === 'function') {
    desktopMediaQuery.addListener(onDesktopBreakpointChange);
  }
}

window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  // v99: the docs viewer (and its conflict/confirm dialogs) owns Escape while
  // open — don't let the global handler also collapse the right panel.
  if (isDocsViewerOpen()) return;
  // v103: the persona editor (and its unsaved-close confirm) owns Escape.
  if (isSoulEditorOpen()) return;
  const state = store.getState();
  if (state.ui.browserExpanded) updateUi({ browserExpanded: false });
  // v43: Esc collapses the full-page activity overlay.
  else if (state.ui.activityOpen) updateUi({ activityOpen: false, rightPanelVisible: false });
  else if (state.ui.drawerOpen) updateUi({ drawerOpen: false });
  // v77 (P1-3): keyboard users can close the desktop push column too.
  else if (isDesktop() && state.ui.rightPanelVisible !== false) {
    updateUi({ rightPanelVisible: false });
  }
});

// Expose a tiny, read-only debug surface for smoke tests. No tokens are exposed.
window.__MUSE_MIRROR__ = {
  version: 'v2.0',
  getState: () => {
    const state = store.getState();
    return {
      view: state.view,
      connection: state.connection,
      mode: state.health ? state.health.mode : null,
      browserAvailable: state.health ? state.health.browserAvailable : false,
      ws: state.ws.state,
      activeSessionId: state.activeSessionId,
      frame: state.frame,
      demo: state.demo,
      userId: state.userId,
      conversationId: state.conversationId,
      conversationTitle: state.conversationTitle,
      conversationCount: state.conversations.length,
      conversations: state.conversations.map((item) => ({
        id: item.id,
        kind: item.kind,
        title: item.title,
      })),
      // v95: read-only task/run summaries for smoke tests (no prompts/tokens).
      agentPhase: state.agentPhase,
      phaseLabel: state.phaseLabel,
      tasks: (state.tasks || []).map((task) => ({
        taskId: task.taskId,
        title: task.title,
        status: task.status,
      })),
      taskRuns: Object.fromEntries(
        Object.entries(state.taskRuns || {}).map(([id, run]) => [
          id,
          run
            ? { status: run.status, outcome: run.outcome, terminal: Boolean(run.terminal), label: run.label }
            : null,
        ]),
      ),
    };
  },
};
