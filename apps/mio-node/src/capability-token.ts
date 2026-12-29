import crypto from 'node:crypto';

export type CapabilityScope = 'full' | 'readonly';

export interface CapabilityClaims {
  tenantId: string;
  userId: string;
  ownerKey: string;
  conversationId: string;
  taskId: string;
  depth: number;
  scope: CapabilityScope;
  lang?: 'en' | 'zh-CN';
  parentConvId?: string;
  iat: number;
  exp: number;
}

const DEFAULT_TTL_SEC = 300;

function base64UrlEncode(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

function hmacDigest(payloadB64: string, secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(payloadB64).digest();
}

export function signCapabilityToken(
  input: Omit<CapabilityClaims, 'iat' | 'exp'>,
  secret: string,
  ttlSec = DEFAULT_TTL_SEC,
): string {
  if (!secret) throw new Error('CAPABILITY_SECRET_REQUIRED');
  const now = Date.now();
  const safeTtl = Math.max(10, Math.min(Number(ttlSec) || DEFAULT_TTL_SEC, 3600));
  const claims: CapabilityClaims = {
    tenantId: String(input.tenantId || 'default'),
    userId: String(input.userId || 'anon'),
    ownerKey: String(input.ownerKey || `${input.tenantId || 'default'}:${input.userId || 'anon'}`),
    conversationId: String(input.conversationId || 'conv-default'),
    taskId: String(input.taskId || ''),
    depth: Math.max(0, Math.floor(Number(input.depth || 0))),
    scope: input.scope === 'readonly' ? 'readonly' : 'full',
    ...(input.lang ? { lang: input.lang === 'zh-CN' ? 'zh-CN' : 'en' } : {}),
    ...(input.parentConvId ? { parentConvId: String(input.parentConvId) } : {}),
    iat: now,
    exp: now + safeTtl * 1000,
  };
  const payloadB64 = base64UrlEncode(JSON.stringify(claims));
  const sigB64 = base64UrlEncode(hmacDigest(payloadB64, secret));
  return `${payloadB64}.${sigB64}`;
}

export function verifyCapabilityToken(
  token: string,
  secret: string,
): { ok: true; claims: CapabilityClaims } | { ok: false; error: string } {
  if (!token || typeof token !== 'string') return { ok: false, error: 'CAPABILITY_TOKEN_MISSING' };
  if (!secret) return { ok: false, error: 'CAPABILITY_SECRET_REQUIRED' };
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return { ok: false, error: 'CAPABILITY_TOKEN_MALFORMED' };
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return { ok: false, error: 'CAPABILITY_TOKEN_MALFORMED' };
  }
  const expectedSig = hmacDigest(payloadB64, secret);
  if (providedSig.length !== expectedSig.length || !crypto.timingSafeEqual(providedSig, expectedSig)) {
    return { ok: false, error: 'CAPABILITY_TOKEN_INVALID_SIG' };
  }
  let claims: CapabilityClaims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as CapabilityClaims;
  } catch {
    return { ok: false, error: 'CAPABILITY_TOKEN_INVALID_PAYLOAD' };
  }
  if (!claims || typeof claims.ownerKey !== 'string' || !claims.ownerKey) {
    return { ok: false, error: 'CAPABILITY_TOKEN_INVALID_CLAIMS' };
  }
  if (typeof claims.exp !== 'number' || Date.now() > claims.exp) {
    return { ok: false, error: 'CAPABILITY_TOKEN_EXPIRED' };
  }
  return { ok: true, claims };
}

function deriveAesKey(secret: string): Buffer {
  const material = (process.env.MIO_MASTER_KEY || secret || '').trim();
  if (!material) throw new Error('MASTER_KEY_REQUIRED');
  return crypto.createHash('sha256').update(material).digest();
}

export function encryptSecret(plaintext: string, secret: string): string {
  if (!plaintext) return '';
  if (plaintext.startsWith('enc:v1:')) return plaintext;
  const key = deriveAesKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
}

export function decryptSecret(ciphertext: string, secret: string): string {
  if (!ciphertext) return '';
  if (!ciphertext.startsWith('enc:v1:')) return ciphertext; // legacy plaintext migration compatibility
  const parts = ciphertext.split(':');
  if (parts.length !== 5) throw new Error('INVALID_ENCRYPTED_SECRET');
  const key = deriveAesKey(secret);
  const iv = Buffer.from(parts[2], 'base64url');
  const tag = Buffer.from(parts[3], 'base64url');
  const ct = Buffer.from(parts[4], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}
