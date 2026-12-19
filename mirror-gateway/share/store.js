// Public share snapshots of a conversation (read-only HTML page served by the
// gateway). Stored per tenant+user; the id is unguessable (96-bit hex).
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
    const record = {
      id,
      tenantId: ctx.tenantId || 'default',
      userId: ctx.userId || 'default',
      title: cleanText(typeof title === 'string' && title.trim() ? title.trim() : 'MioAgent 對話', 120),
      messages: list,
      createdAt: new Date().toISOString(),
    };
    const store = readStore();
    store.items[id] = record;
    // Bound the store: keep the newest 500 shares.
    const ids = Object.keys(store.items);
    if (ids.length > 500) {
      ids
        .sort((a, b) => Date.parse(store.items[a].createdAt) - Date.parse(store.items[b].createdAt))
        .slice(0, ids.length - 500)
        .forEach((oldId) => delete store.items[oldId]);
    }
    writeStore(store);
    return { ok: true, id, createdAt: record.createdAt };
  }

  get(id) {
    const store = readStore();
    const record = store.items[String(id || '')];
    return record ? { ...record } : null;
  }
}
