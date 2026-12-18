/* ==========================================================================
   MioAgent — untrusted-text & URL helpers
   Every string that originates from the network is treated as untrusted.
   These helpers never build HTML; they only normalize / validate plain text.
   ========================================================================== */

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Normalize arbitrary untrusted text for safe textContent rendering. */
export function sanitizeText(value, maxLength = 4000) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  text = text.replace(CONTROL_CHARS, '');
  if (Number.isFinite(maxLength) && maxLength > 0 && text.length > maxLength) {
    text = `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  }
  return text;
}

/** Single-line variant (titles, labels, activity messages). */
export function sanitizeInline(value, maxLength = 240) {
  return sanitizeText(value, maxLength).replace(/\s+/g, ' ').trim();
}

/** Identifier from the server: restricted alphabet, bounded length. */
export function sanitizeId(value, maxLength = 128) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id || id.length > maxLength) return '';
  if (!/^[A-Za-z0-9_.:-]+$/.test(id)) return '';
  return id;
}

/** Access tokens live only in page memory. Reject control/whitespace chars. */
export function sanitizeToken(value) {
  if (typeof value !== 'string') return '';
  const token = value.trim();
  if (!token || token.length > 4096) return '';
  if (/[\s\u0000-\u001F\u007F]/.test(token)) return '';
  return token;
}

/** RFC 7230 token characters — required for `bearer.<token>` subprotocols. */
export function isSubprotocolToken(token) {
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    token.length <= 2048 &&
    /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(token)
  );
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'metadata',
]);

function blockedIpv4(host) {
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

/** Defense-in-depth check. The gateway remains the authoritative SSRF guard. */
export function isBlockedHost(hostname) {
  let host = String(hostname || '').toLowerCase().trim();
  host = host.replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith('.localhost') || host.endsWith('.local')) return true;

  if (host.includes(':')) {
    // IPv6 literal
    if (host === '::1' || host === '::') return true;
    if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      return true;
    }
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length);
      if (mapped.includes('.')) return blockedIpv4(mapped);
    }
    return false;
  }

  if (blockedIpv4(host)) return true;
  if (/^\d+$/.test(host)) return true; // unusual integer host form
  return false;
}

export function isSafeHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validate a URL typed by the user before calling REST/WS navigate.
 * @returns {{ok: true, url: string} | {ok: false, reason: string}}
 */
export function validateNavigateUrl(raw) {
  const value = sanitizeInline(raw, 2048);
  if (!value) {
    return { ok: false, reason: '请输入要打开的网址。' };
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: '网址格式无效，请输入完整的 http:// 或 https:// 地址。' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: '只允许 http:// 或 https:// 地址。' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: '出于安全考虑，网址中不能携带用户名或密码。' };
  }
  if (isBlockedHost(url.hostname)) {
    return { ok: false, reason: '出于安全考虑，前端不会导航到本机、私网或云元数据地址。' };
  }
  return { ok: true, url: url.href };
}

/** Safe, bounded JSON for display in the activity drawer. */
export function safeJson(value, maxLength = 2400) {
  if (value === null || value === undefined) return '';
  let text;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = '';
  }
  if (typeof text !== 'string' || !text || text === '{}') return '';
  return sanitizeText(text, maxLength);
}

/** Accept Unix seconds, Unix milliseconds, or ISO strings. */
export function normalizeTimestamp(value, fallback = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1000;
    return fallback;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    if (/^\d{10,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      return trimmed.length >= 12 ? n : n * 1000;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function normalizeQuality(value, fallback = 'normal') {
  return value === 'low' || value === 'normal' || value === 'high' || value === 'custom'
    ? value
    : fallback;
}

export function firstGrapheme(value, fallback = '✨') {
  const text = sanitizeInline(value, 32);
  if (!text) return fallback;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      const first = segmenter.segment(text)[Symbol.iterator]().next();
      if (!first.done && first.value && first.value.segment) {
        return first.value.segment.slice(0, 8);
      }
    }
  } catch {
    /* fall through */
  }
  return Array.from(text)[0] || fallback;
}

export function sanitizeLevel(value) {
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error'
    ? value
    : 'info';
}

export function sanitizeRole(value) {
  return value === 'agent' || value === 'user' || value === 'system' ? value : 'system';
}

export function sanitizeStepStatus(value) {
  return value === 'pending' ||
    value === 'active' ||
    value === 'done' ||
    value === 'failed' ||
    value === 'skipped'
    ? value
    : 'pending';
}

export function sanitizeOwner(value) {
  return value === 'human' ? 'human' : 'agent';
}
