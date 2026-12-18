// Short-lived HMAC-SHA256 session tokens and Origin (CSWSH) validation.
// Token format: base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload)).
// Payload: { sid, iat, exp, jti, v }. Default TTL is 300 seconds.
import crypto from 'node:crypto';
import { logger } from './logger.js';

const DEFAULT_TOKEN_TTL_SEC = 300;
const SECRET_ENV = 'MIRROR_TOKEN_SECRET';

function loadSecret() {
  const fromEnv = process.env[SECRET_ENV];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    if (fromEnv.length < 16) {
      logger.warn('[auth] MIRROR_TOKEN_SECRET 长度不足 16，建议使用至少 32 字节随机密钥');
    }
    logger.info('[auth] token 密钥来自环境变量 MIRROR_TOKEN_SECRET');
    return Buffer.from(fromEnv, 'utf8');
  }
  const generated = crypto.randomBytes(32);
  logger.warn('[auth] MIRROR_TOKEN_SECRET 未设置，已生成进程内随机密钥；重启后旧 token 全部失效（密钥不打印）');
  return generated;
}

const SECRET = loadSecret();

function sign(body) {
  return crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

export function tokenTtlSec() {
  const raw = Number(process.env.MIRROR_TOKEN_TTL_SEC || DEFAULT_TOKEN_TTL_SEC);
  if (!Number.isFinite(raw) || raw < 30 || raw > 3600) return DEFAULT_TOKEN_TTL_SEC;
  return Math.floor(raw);
}

export function issueToken(sessionId, ttlSec = tokenTtlSec()) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('issueToken requires a sessionId');
  }
  const iat = nowSeconds();
  const exp = iat + ttlSec;
  const payload = {
    sid: sessionId,
    iat,
    exp,
    jti: crypto.randomBytes(12).toString('base64url'),
    v: 1,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const token = `${body}.${sign(body)}`;
  return {
    token,
    payload,
    tokenExpiresAt: new Date(exp * 1000).toISOString(),
    expiresAtMs: exp * 1000,
  };
}

// Returns { ok:true, payload, expired } or { ok:false, code, message }.
// Never throws on malformed input.
// `allowExpired` is used ONLY by the token-renewal endpoint: an HMAC-valid
// but expired token must still be exchangeable for a fresh one, otherwise a
// 10-minute idle sandbox (tokens live 300s) can never be reclaimed/attached
// because renewal itself would 401.
export function verifyToken(token, expectedSessionId, { allowExpired = false } = {}) {
  try {
    if (typeof token !== 'string' || token.length === 0 || token.length > 4096) {
      return { ok: false, code: 'UNAUTHORIZED', message: 'token 缺失或格式错误' };
    }
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { ok: false, code: 'UNAUTHORIZED', message: 'token 格式错误' };
    }
    const [body, signature] = parts;
    const expected = sign(body);
    const providedBuffer = Buffer.from(signature, 'base64url');
    const expectedBuffer = Buffer.from(expected, 'base64url');
    if (
      providedBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(providedBuffer, expectedBuffer)
    ) {
      return { ok: false, code: 'UNAUTHORIZED', message: 'token 签名无效' };
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, code: 'UNAUTHORIZED', message: 'token 载荷无法解析' };
    }
    if (
      !payload ||
      typeof payload !== 'object' ||
      typeof payload.sid !== 'string' ||
      !Number.isInteger(payload.iat) ||
      !Number.isInteger(payload.exp)
    ) {
      return { ok: false, code: 'UNAUTHORIZED', message: 'token 载荷字段不完整' };
    }
    if (expectedSessionId !== undefined && payload.sid !== expectedSessionId) {
      return { ok: false, code: 'UNAUTHORIZED', message: 'token 与会话不匹配' };
    }
    const expired = nowSeconds() >= payload.exp;
    if (expired && !allowExpired) {
      return { ok: false, code: 'TOKEN_EXPIRED', message: 'token 已过期，请使用续期接口获取新 token' };
    }
    return { ok: true, payload, expired };
  } catch {
    return { ok: false, code: 'UNAUTHORIZED', message: 'token 校验失败' };
  }
}

export function parseBearerToken(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

// ----- Origin / CSWSH -----

const DEFAULT_ALLOWED_ORIGINS = ['http://127.0.0.1:8790', 'http://localhost:8790'];

function normalizeOrigin(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.origin.toLowerCase();
  } catch {
    return '';
  }
}

export function allowedOrigins() {
  const configured = String(process.env.MIRROR_ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => normalizeOrigin(item))
    .filter(Boolean);
  const defaults = DEFAULT_ALLOWED_ORIGINS.map((item) => normalizeOrigin(item));
  return [...new Set([...defaults, ...configured])];
}

// No Origin header (non-browser clients) is allowed. Any present Origin must be
// in the allow-list, which prevents cross-site WebSocket hijacking.
export function isOriginAllowed(origin) {
  if (origin === undefined || origin === null || origin === '') return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  return allowedOrigins().includes(normalized);
}
