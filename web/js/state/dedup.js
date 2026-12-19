/* ==========================================================================
   MioAgent — short-window deduper for server WS events (pure, DOM-free).

   The same event may arrive on both the control WS and a MirrorSocket. A
   dedup key must identify the logical event without collapsing legitimate
   updates to the same entity (e.g. `sandbox.ready` first without a session,
   then again once the real browser session exists). The key therefore uses:

     type + taskId + explicit entity id (messageId/eventId/stepId/requestId)
     + a stable hash of the full payload (with `ts` normalized).

   Events without an explicit id (`agent.phase`, `error`, `activity.log`) get
   a derived entity id so duplicate delivery on two channels is still dropped.
   ========================================================================== */

import { sanitizeId, sanitizeInline, normalizeTimestamp } from '../utils/sanitize.js';

// v73: internal default (no external importer); still used by the factory and
// as the fallback for an invalid windowMs option.
const SERVER_EVENT_DEDUP_WINDOW_MS = 60000;

const ID_FIELDS = ['messageId', 'eventId', 'stepId', 'requestId'];

/** Deterministic JSON with sorted object keys (no dependency on property order). */
function stableSerialize(value) {
  if (value === null || value === undefined) return 'null';
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/** 32-bit FNV-1a hash, hex-encoded. Only needs to avoid accidental collisions in a 60s window. */
function hashFingerprint(value) {
  const text = stableSerialize(value);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

function entityIdFor(message) {
  for (const field of ID_FIELDS) {
    const id = sanitizeId(message[field], 200);
    if (id) return id;
  }
  const type = sanitizeInline(message.type, 80) || '';
  if (type === 'agent.phase') {
    return `phase:${sanitizeInline(message.phase, 40) || ''}`;
  }
  if (type === 'error') {
    return `error:${sanitizeInline(message.code, 80) || ''}`;
  }
  if (type === 'activity.log' && message.ts) {
    return `log:${normalizeTimestamp(message.ts, 0)}`;
  }
  return '';
}

/**
 * Build the dedup key for one server WS message. Returns '' for non-objects.
 * `ts` is normalized (ISO string, seconds, or millis) before hashing so the
 * same instant in different formats still dedupes, and an ISO string no longer
 * collapses to 0.
 */
export function serverEventKey(message) {
  if (!message || typeof message !== 'object') return '';
  const type = sanitizeInline(message.type, 80) || '';
  if (!type) return '';
  const taskId = sanitizeId(message.taskId, 200) || '';
  const material = { ...message };
  if (Object.prototype.hasOwnProperty.call(material, 'ts')) {
    material.ts = normalizeTimestamp(material.ts, 0);
  }
  return [type, taskId, entityIdFor(message), hashFingerprint(material)].join('|');
}

/**
 * Create a short-window deduper. `isDuplicate(message)` returns true only for
 * a byte-identical (timestamp-normalized) replay of an event seen in the last
 * `windowMs`. `reset()` must be called when the identity scope changes
 * (switch conversation / switch user) so old keys cannot suppress new events.
 */
export function createServerEventDeduper({
  windowMs = SERVER_EVENT_DEDUP_WINDOW_MS,
  now = () => Date.now(),
} = {}) {
  const seen = new Map();
  const ttl = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0
    ? Number(windowMs)
    : SERVER_EVENT_DEDUP_WINDOW_MS;
  return {
    isDuplicate(message) {
      const key = serverEventKey(message);
      if (!key) return false;
      const at = Number(now()) || Date.now();
      for (const [seenKey, seenAt] of seen) {
        if (at - seenAt > ttl) seen.delete(seenKey);
      }
      if (seen.has(key)) return true;
      seen.set(key, at);
      return false;
    },
    reset() {
      seen.clear();
    },
    get size() {
      return seen.size;
    },
  };
}
