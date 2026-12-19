/* ==========================================================================
   MioAgent — tiny observable store (no framework, no build step)
   ========================================================================== */

export function createStore(initialState) {
  let state = { ...initialState };
  const listeners = new Set();

  return {
    getState() {
      return state;
    },

    /**
     * Merge a partial state or apply an updater. Updaters must return a partial
     * object (or the same state to skip notification).
     */
    setState(patch) {
      const next = typeof patch === 'function' ? patch(state) : patch;
      if (!next || next === state) return state;
      // v71: updaters return `{}` to mean "nothing to change" (e.g. a task
      // status that is already current). Treat that as a real no-op instead of
      // allocating a new state and re-rendering every subscribed component.
      if (Object.keys(next).length === 0) return state;
      state = { ...state, ...next };
      for (const listener of listeners) {
        try {
          listener(state);
        } catch (error) {
          console.error('[store] listener failed', error);
        }
      }
      return state;
    },

    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The active session object lives in localSessions; tokens never hit storage. */
export function getActiveSession(state) {
  if (!state || !state.activeSessionId) return null;
  return (
    state.localSessions.find((session) => session.sessionId === state.activeSessionId) || null
  );
}

/** Immutable list upsert helper. */
export function upsertByKey(list, key, item) {
  const index = list.findIndex((entry) => entry[key] === item[key]);
  if (index === -1) return [...list, item];
  const next = list.slice();
  next[index] = { ...list[index], ...item };
  return next;
}
