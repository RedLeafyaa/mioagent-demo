// Public share snapshots of a conversation (read-only HTML page served by the
// gateway). Stored per tenant+user; the id is unguessable (96-bit hex).
//
// v66 (DATA P1-3): each tenant+user has its own quota (no global eviction that
// could delete another tenant's links), shares expire after a bounded TTL and
// the owner can revoke one at any time. Expired/revoked records are purged on
// read/write so the JSON file cannot grow forever.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'shares.json');
const MAX_MESSAGES = 200;
const MAX_TEXT = 8000;
const MAX_SHARES_PER_OWNER = 50;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SHARE_TTL_MS = (() => {
  const raw = Number(process.env.MIRROR_SHARE_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TTL_MS;
})();

function readStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object') return parsed;
  } catch { /* missing/corrupt -> fresh */ }
  return { version: 1, items: {} };
}

function writeStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DATA_DIR, 0o700); } catch { /* best effort */ }
  const tmp = `${STORE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
  fs.renameSync(tmp, STORE_FILE);
  try { fs.chmodSync(STORE_FILE, 0o600); } catch { /* best effort */ }
}

function cleanText(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function shareOwnerKey(record) {
  return `${record?.tenantId || 'default'}\u0000${record?.userId || 'default'}`;
}

function isExpired(record, atMs) {
  const expiresAtMs = Date.parse(record?.expiresAt || '');
  return Number.isFinite(expiresAtMs) && expiresAtMs <= atMs;
}

function isLive(record, atMs) {
  return Boolean(record) && !record.revokedAt && !isExpired(record, atMs);
}

/** Drop expired/revoked records in place; returns how many were removed. */
function purgeDead(store, atMs) {
  let removed = 0;
  for (const [id, record] of Object.entries(store.items || {})) {
    if (!record || record.revokedAt || isExpired(record, atMs)) {
      delete store.items[id];
      removed += 1;
    }
  }
  return removed;
}

export class ShareStore {
  create(ctx, { title, messages } = {}) {
    const list = (Array.isArray(messages) ? messages : [])
      .filter((item) => item && typeof item === 'object')
      .slice(-MAX_MESSAGES)
      .map((item) => ({
        role: item.role === 'user' ? 'user' : 'agent',
        text: cleanText(item.text, MAX_TEXT),
      }))
      .filter((item) => item.text.trim().length > 0);
    if (!list.length) return { ok: false, error: 'EMPTY_SHARE', message: '沒有可分享的訊息' };

    const id = crypto.randomBytes(12).toString('hex');
    const now = new Date();
    const record = {
      id,
      tenantId: ctx.tenantId || 'default',
      userId: ctx.userId || 'default',
      title: cleanText(typeof title === 'string' && title.trim() ? title.trim() : 'MioAgent 對話', 120),
      messages: list,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + SHARE_TTL_MS).toISOString(),
    };
    const store = readStore();
    purgeDead(store, now.getTime());
    // Per-owner quota: only this owner's oldest shares are evicted. Another
    // tenant/user's links can never be dropped by this account's activity.
    const owner = shareOwnerKey(record);
    const ownedIds = Object.keys(store.items)
      .filter((itemId) => shareOwnerKey(store.items[itemId]) === owner)
      .sort((a, b) => Date.parse(store.items[a].createdAt) - Date.parse(store.items[b].createdAt));
    if (ownedIds.length >= MAX_SHARES_PER_OWNER) {
      ownedIds
        .slice(0, ownedIds.length - (MAX_SHARES_PER_OWNER - 1))
        .forEach((oldId) => delete store.items[oldId]);
    }
    store.items[id] = record;
    writeStore(store);
    return { ok: true, id, createdAt: record.createdAt, expiresAt: record.expiresAt };
  }

  get(id) {
    const store = readStore();
    const atMs = Date.now();
    const target = String(id || '');
    const record = store.items[target];
    if (isLive(record, atMs)) return { ...record };
    // Expired/revoked (or missing): purge the target and any other dead shares.
    const removed = purgeDead(store, atMs);
    if (removed > 0) {
      try { writeStore(store); } catch { /* best effort */ }
    }
    return null;
  }

  /** Owner-only revocation: the public link becomes a 404 immediately. */
  revoke(ctx, id) {
    const store = readStore();
    const target = String(id || '');
    const record = store.items[target];
    if (!record) return { ok: false, error: 'NOT_FOUND' };
    if (shareOwnerKey(record) !== shareOwnerKey({ tenantId: ctx?.tenantId, userId: ctx?.userId })) {
      // Do not reveal whether another user's share id exists.
      return { ok: false, error: 'NOT_FOUND' };
    }
    delete store.items[target];
    writeStore(store);
    return { ok: true, id: target };
  }
}

export { MAX_SHARES_PER_OWNER, SHARE_TTL_MS };
