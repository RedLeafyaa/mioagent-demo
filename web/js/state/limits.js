/* ==========================================================================
   MioAgent — single source of truth for client-side retention limits.
   v68 (audit P1-9 / P2): in-memory state, the per-conversation snapshot
   normalizer and the timeline caps must agree, otherwise a refresh silently
   drops messages/thinking that were still on screen. Import LIMITS everywhere
   instead of hard-coding -200/-300/-120/-80.
   ========================================================================== */

const RUNS = 80;

export const LIMITS = Object.freeze({
  // Conversation snapshot + in-memory store (must stay equal).
  messages: 200,
  tasks: 30,
  steps: 300,
  thinking: 120,
  approvals: 60,
  activity: 160,
  // Timeline data layer. The snapshot maps use the SAME cap as runtime so a
  // refresh cannot drop a run that the live UI still shows.
  runs: RUNS,
  taskRuns: RUNS,
  taskTurns: RUNS,
  // Text field caps used by sanitizeText in the normalizers.
  messageText: 12000,
  thinkingText: 12000,
  stepDetail: 4000,
  errorText: 800,
  // Workspace.
  conversations: 24,
  // Legacy history migration (read-only after v68).
  legacyHistoryItems: 20,
});

// v73: the default export was removed — every importer uses the named LIMITS.
