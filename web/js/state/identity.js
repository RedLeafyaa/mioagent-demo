/* ==========================================================================
   MioAgent v3 — per-user identity for multi-tenant isolation.
   userId comes from ?user=<id> or localStorage; every API request carries it.
   ========================================================================== */

const USER_ID_KEY = 'muse.mirror.userId.v3';
const TENANT_ID_KEY = 'muse.mirror.tenantId.v3';
const CONVERSATION_ID_KEY = 'muse.mirror.conversationId.v3';
// v3.5d: optional account login token. sessionStorage only — never localStorage,
// so closing the tab ends the session and nothing persists on disk.
const SESSION_TOKEN_KEY = 'muse.mirror.sessionToken.v3';
const SAFE_ID = /^[A-Za-z0-9_.:@-]{1,128}$/;
const SAFE_TOKEN = /^[A-Za-z0-9._~+/=-]{1,256}$/;

function defaultSessionStorage() {
  try {
    return globalThis.sessionStorage || null;
  } catch {
    return null;
  }
}

function cleanToken(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || !SAFE_TOKEN.test(text)) return '';
  return text;
}

function generateId(prefix) {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    /* fall through */
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function cleanId(value, prefix) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > 128) return '';
  if (!SAFE_ID.test(text)) {
    // Allow arbitrary user-supplied ids but make them safe for headers/path.
    return `${prefix}-${encodeURIComponent(text).slice(0, 96)}`;
  }
  return text;
}

export function createIdentity({
  locationImpl = globalThis.location,
  storageImpl = globalThis.localStorage,
  sessionStorageImpl = defaultSessionStorage(),
} = {}) {
  let userId = '';
  let tenantId = '';
  let conversationId = '';
  let sessionToken = '';

  function read(key) {
    try {
      return storageImpl ? storageImpl.getItem(key) || '' : '';
    } catch {
      return '';
    }
  }

  function write(key, value) {
    try {
      if (storageImpl) storageImpl.setItem(key, String(value));
    } catch {
      /* ignore */
    }
  }

  function readSessionToken() {
    try {
      return sessionStorageImpl ? sessionStorageImpl.getItem(SESSION_TOKEN_KEY) || '' : '';
    } catch {
      return '';
    }
  }

  function writeSessionToken(value) {
    try {
      if (!sessionStorageImpl) return;
      if (value) sessionStorageImpl.setItem(SESSION_TOKEN_KEY, value);
      else sessionStorageImpl.removeItem(SESSION_TOKEN_KEY);
    } catch {
      /* ignore */
    }
  }

  const params = locationImpl && locationImpl.search
    ? new URLSearchParams(locationImpl.search)
    : new URLSearchParams('');

  userId = cleanId(params.get('user'), 'user') || read(USER_ID_KEY) || generateId('user');
  tenantId = cleanId(params.get('tenant'), 'tenant') || read(TENANT_ID_KEY) || 'default';
  conversationId = cleanId(params.get('conversation'), 'conv') || read(CONVERSATION_ID_KEY) || generateId('conv');

  write(USER_ID_KEY, userId);
  write(TENANT_ID_KEY, tenantId);
  write(CONVERSATION_ID_KEY, conversationId);
  sessionToken = cleanToken(readSessionToken());

  function setConversationId(next) {
    conversationId = cleanId(next, 'conv') || generateId('conv');
    write(CONVERSATION_ID_KEY, conversationId);
    return conversationId;
  }

  /** v3.5d: the account login token lives in sessionStorage, not localStorage. */
  function setSessionToken(next) {
    sessionToken = cleanToken(next);
    writeSessionToken(sessionToken);
    return sessionToken;
  }

  function switchUser(next) {
    const id = cleanId(next, 'user');
    if (!id || id === userId) return userId;
    userId = id;
    conversationId = generateId('conv');
    write(USER_ID_KEY, userId);
    write(CONVERSATION_ID_KEY, conversationId);
    // A login token is bound to one (tenant, user): never carry it across a switch.
    setSessionToken('');
    // Keep the URL in sync so the chosen identity is visible/shareable.
    try {
      if (locationImpl && typeof locationImpl.href === 'string') {
        const url = new URL(locationImpl.href);
        url.searchParams.set('user', userId);
        window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
      }
    } catch {
      /* ignore */
    }
    return userId;
  }

  return {
    getUserId: () => userId,
    getTenantId: () => tenantId,
    getConversationId: () => conversationId,
    getSessionToken: () => sessionToken,
    setSessionToken,
    clearSessionToken: () => setSessionToken(''),
    setConversationId,
    switchUser,
    newConversation: () => setConversationId(generateId('conv')),
    headers: () => {
      const headers = {
        'X-User-Id': userId,
        'X-Tenant-Id': tenantId,
        'X-Conversation-Id': conversationId,
      };
      if (sessionToken) headers['X-Session-Token'] = sessionToken;
      return headers;
    },
  };
}
