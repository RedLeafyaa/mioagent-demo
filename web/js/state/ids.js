/* ==========================================================================
   MioAgent — shared local id helper for state modules.
   v73: conversations.js, history.js and identity.js each carried a copy of
   this function. Keep one implementation so id shape and fallback entropy
   cannot drift between the workspace, legacy-history and identity layers.
   ========================================================================== */

/** Collision-resistant local id (crypto.randomUUID when available). */
export function localId(prefix) {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    /* fall through */
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
