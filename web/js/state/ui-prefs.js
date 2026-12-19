/* ==========================================================================
   MioAgent v7.4 — UI display preferences (DOM-free, safe under Node).

   The timeline mode is shared by chat-stream.js (renderer) and the settings
   page (wired by the shell). It is intentionally tiny and dependency-free:

     getTimelineMode()            -> 'collapsed' | 'current' | 'detailed'
     setTimelineMode(mode)        -> persists + notifies subscribers
     onTimelineModeChange(cb)     -> returns an unsubscribe function

   Storage is best-effort: localStorage may be unavailable (Node tests, private
   browsing, quota errors). In that case the value lives in memory for the
   lifetime of the page, so the setting still works.
   ========================================================================== */

export const TIMELINE_MODE_KEY = 'mioagent.ui.timelineMode.v1';
export const TIMELINE_MODES = Object.freeze(['collapsed', 'current', 'detailed']);
export const DEFAULT_TIMELINE_MODE = 'current';

// Used only when no storage implementation is available.
let memoryMode = null;
const listeners = new Set();

function storage() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
      return localStorage;
    }
  } catch {
    /* storage access can throw in restricted contexts */
  }
  try {
    if (
      typeof window !== 'undefined' &&
      window.localStorage &&
      typeof window.localStorage.getItem === 'function'
    ) {
      return window.localStorage;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function normalizeMode(mode) {
  const value = String(mode == null ? '' : mode).trim();
  return TIMELINE_MODES.includes(value) ? value : DEFAULT_TIMELINE_MODE;
}

/** Current timeline display mode. Never throws. */
export function getTimelineMode() {
  // memoryMode is only set when storage is unavailable or a write failed, so
  // it is the authoritative value for this page in those cases. A successful
  // write clears it again and storage becomes the source of truth.
  if (memoryMode != null) return memoryMode;
  const store = storage();
  if (store) {
    try {
      const raw = store.getItem(TIMELINE_MODE_KEY);
      if (raw != null) return normalizeMode(raw);
    } catch {
      /* fall through to the default */
    }
  }
  return DEFAULT_TIMELINE_MODE;
}

/** Persist the mode and notify subscribers when it actually changes. */
export function setTimelineMode(mode) {
  const next = normalizeMode(mode);
  const previous = getTimelineMode();
  const store = storage();
  if (store) {
    try {
      store.setItem(TIMELINE_MODE_KEY, next);
      memoryMode = null;
    } catch {
      memoryMode = next;
    }
  } else {
    memoryMode = next;
  }
  if (next !== previous) {
    for (const listener of [...listeners]) {
      try {
        listener(next, previous);
      } catch {
        /* a broken listener must never break the preference write */
      }
    }
  }
  return next;
}

/** Subscribe to mode changes. Returns an unsubscribe function. */
export function onTimelineModeChange(callback) {
  if (typeof callback !== 'function') return () => {};
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}
