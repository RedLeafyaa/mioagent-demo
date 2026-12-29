import crypto from 'node:crypto';
import type http from 'node:http';
import type { SqliteKvStore } from './storage.ts';

export const SESSION_COOKIE = 'mio_session';
export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

export interface RequestCtx {
  tenantId: string;
  userId: string;
  ownerKey: string;
  conversationId: string;
  sessionToken: string;
  lang: 'en' | 'zh-CN';
  authenticated: boolean;
  isGuest: boolean;
}

export function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

export function normalizeLang(raw: string): 'en' | 'zh-CN' {
  const s = (raw || '').toLowerCase();
  if (s.startsWith('zh')) return 'zh-CN';
  return 'en';
}

export function hashPassword(password: string, salt?: string): string {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(password, s, 32).toString('hex');
  return `${s}:${h}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [s, h] = (stored || '').split(':');
  if (!s || !h) return false;
  const cand = crypto.scryptSync(password, s, 32);
  const orig = Buffer.from(h, 'hex');
  return cand.length === orig.length && crypto.timingSafeEqual(cand, orig);
}

export async function readJsonBody(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += b.length;
    if (total > maxBytes) throw new Error('PAYLOAD_TOO_LARGE');
    chunks.push(b);
  }
  if (!chunks.length) return {};
  const txt = Buffer.concat(chunks).toString('utf8').trim();
  if (!txt) return {};
  const parsed = JSON.parse(txt);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

export function sendJson(res: http.ServerResponse, status: number, data: unknown, extraHeaders?: Record<string, string | string[]>): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-cache, must-revalidate',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

export function isLoopbackPeer(req: http.IncomingMessage): boolean {
  const ip = req.socket.remoteAddress || '';
  return (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') && !req.headers['cf-connecting-ip'];
}

export function resolveCtx(req: http.IncomingMessage, storage: SqliteKvStore, internalSecret: string): RequestCtx {
  const cookies = parseCookies(req);
  const hdrTok = String(req.headers['x-session-token'] || '').trim();
  const cookieTok = String(cookies[SESSION_COOKIE] || '').trim();
  let tok = '';
  let tenantId = String(req.headers['x-tenant-id'] || 'default').trim() || 'default';
  let userId = String(req.headers['x-user-id'] || 'anon').trim() || 'anon';
  const convId = String(req.headers['x-conversation-id'] || 'conv-default').trim() || 'conv-default';
  let authenticated = false;
  let isGuest = true;

  // Try X-Session-Token first, then fall back to mio_session cookie if header token is stale
  for (const cand of [hdrTok, cookieTok]) {
    if (!cand || cand === tok) continue;
    const sess = storage.get<any>('auth_sessions', cand, null);
    const expired = sess?.createdAt && (Date.now() - Number(sess.createdAt)) > SESSION_TTL_MS;
    if (sess && sess.userId && !expired) {
      tok = cand;
      tenantId = String(sess.tenantId || 'default');
      userId = String(sess.userId);
      authenticated = true;
      isGuest = Boolean(sess.isGuest);
      break;
    } else if (expired) {
      storage.delete('auth_sessions', cand);
    }
  }
  if (!authenticated) {
    tok = ''; userId = 'anon'; tenantId = 'default';
  }

  if (!authenticated) {
    const sec = String(req.headers['x-internal-secret'] || '').trim();
    const internalOk = isLoopbackPeer(req) && sec && internalSecret &&
      sec.length === internalSecret.length &&
      crypto.timingSafeEqual(Buffer.from(sec), Buffer.from(internalSecret));
    if (!internalOk) { userId = 'anon'; tenantId = 'default'; }
    else { authenticated = true; isGuest = userId.startsWith('guest-'); }
  }

  const rawLang = String(req.headers['x-accept-language'] || req.headers['accept-language'] || 'en');
  return { tenantId, userId, ownerKey: `${tenantId}:${userId}`, conversationId: convId, sessionToken: tok, lang: normalizeLang(rawLang), authenticated, isGuest };
}

export function makeSessionCookie(token: string, req: http.IncomingMessage, clear = false): string {
  const secure = String(req.headers['x-forwarded-proto'] || '') === 'https' ? '; Secure' : '';
  if (clear) return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`;
}
