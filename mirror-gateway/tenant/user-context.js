// TENANT: per-request user / tenant / conversation identity.
//
// Identity precedence:
//   1. X-User-Id header (development / testing)
//   2. `uid` (or `userId` / `sub`) inside an Authorization: Bearer token
//      payload (future JWT); the current gateway session token has no uid,
//      so it simply does not contribute an identity.
//   3. the `default` user
//
// MIRROR_AUTH_REQUIRED=1 makes an explicit, valid user id mandatory.
// All ids are normalized against a strict whitelist; a bad id is a 400.
import crypto from 'node:crypto';

const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CONVERSATION_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export class UserContextError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'UserContextError';
    this.status = status;
    this.code = code;
    this.body = { ok: false, error: code, message };
  }
}

function headerValue(req, name) {
  const value = req?.headers?.[name];
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0].trim() : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function normalizeUserId(value, { required = false, source = 'header' } = {}) {
  if (value === null || value === undefined || value === '') {
    if (required) {
      throw new UserContextError(400, 'USER_ID_REQUIRED', '缺少用户身份：请提供 X-User-Id 或带 uid 的 Bearer token');
    }
    return { id: 'default', source: 'default' };
  }
  const id = typeof value === 'string' ? value.trim() : String(value).trim();
  if (!ID_RE.test(id) || id === '.' || id === '..') {
    throw new UserContextError(400, 'INVALID_USER_ID', 'userId 非法：只允许 1-64 位字母、数字、下划线、点或连字符，且不能是 . 或 ..');
  }
  return { id, source };
}

export function normalizeTenantId(value) {
  if (value === null || value === undefined || value === '') return 'default';
  const id = typeof value === 'string' ? value.trim() : String(value).trim();
  if (!ID_RE.test(id) || id === '.' || id === '..') {
    throw new UserContextError(400, 'INVALID_TENANT_ID', 'tenantId 非法：只允许 1-64 位字母、数字、下划线、点或连字符，且不能是 . 或 ..');
  }
  return id;
}

export function normalizeConversationId(value) {
  if (value === null || value === undefined || value === '') return crypto.randomUUID();
  const id = typeof value === 'string' ? value.trim() : String(value).trim();
  if (!CONVERSATION_RE.test(id) || id === '.' || id === '..') {
    throw new UserContextError(400, 'INVALID_CONVERSATION_ID', 'conversationId 非法：只允许 1-128 位字母、数字、下划线、点、冒号或连字符，且不能是 . 或 ..');
  }
  return id;
}

// Best effort: decode a JWT-ish bearer payload. Never throws. The gateway's
// own session tokens decode successfully but carry no uid field, which is
// intentional — they authenticate a browser session, not a user.
function bearerIdentity(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1];
  const segments = token.split('.');
  if (segments.length < 2 || !segments[0]) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(segments[0], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  // `uid` is the contract field; userId/sub are tolerated for future JWTs.
  for (const key of ['uid', 'userId', 'sub']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return { value: value.trim(), key };
    }
    if (typeof value === 'number' && Number.isSafeInteger(value)) {
      return { value: String(value), key };
    }
  }
  return null;
}

function authRequired() {
  const raw = String(process.env.MIRROR_AUTH_REQUIRED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/**
 * Extract a fully isolated identity from an HTTP request.
 * @param {object} req Node IncomingMessage
 * @param {object} body already-parsed JSON body (may be empty)
 * @returns {{userId:string, tenantId:string, conversationId:string, tenantKey:string,
 *            registryKey:string, source:string, authRequired:boolean}}
 */
export function extractUserContext(req, body = {}) {
  const fromHeader = headerValue(req, 'x-user-id');
  const fromToken = fromHeader ? null : bearerIdentity(req);
  const user = normalizeUserId(fromHeader || fromToken?.value || null, {
    required: authRequired(),
    source: fromHeader ? 'header' : fromToken ? 'token' : 'default',
  });
  const tenantId = normalizeTenantId(headerValue(req, 'x-tenant-id'));
  const conversationId = normalizeConversationId(
    body?.conversationId ?? headerValue(req, 'x-conversation-id'),
  );
  return {
    userId: user.id,
    source: user.source,
    tenantId,
    conversationId,
    tenantKey: `${tenantId}:${user.id}`,
    registryKey: `${tenantId}:${user.id}:${conversationId}`,
    authRequired: authRequired(),
  };
}

/** Stable DSH session identity for a conversation. */
export function agentSessionId(ctx) {
  return `muse-${ctx.tenantId}-${ctx.userId}-${ctx.conversationId}`;
}

/**
 * Conceptual per-user profile prefix. Actual isolation is implemented by
 * local-chrome-manager's per-session profile directory plus the DSH workspace
 * sub-directory keyed by agentSessionId(); this helper documents the model and
 * gives other modules a single place to derive the prefix if needed.
 */
export function profilePrefix(ctx) {
  return `muse-profiles/${ctx.tenantId}/${ctx.userId}`;
}
