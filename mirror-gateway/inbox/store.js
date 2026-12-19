// Notification inbox, per tenant+user. Notifications are produced by the
// gateway (task finished/failed, approval required, scheduled task fired,
// system messages) and consumed by the web inbox page. Layout mirrors
// scheduler/store.js: one JSON file, atomic rename, owner key tenant\0user.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'inbox.json');
const MAX_ITEMS = 200;
const MAX_TITLE = 120;
const MAX_BODY = 500;
const MAX_FIELD = 1000;
const TYPES = new Set(['task_done', 'task_failed', 'approval', 'scheduled', 'system']);

function nowIso() { return new Date().toISOString(); }

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'inbox',
    fallback: () => ({ version: 1, users: {} }),
    validate: (value) => Boolean(value && typeof value === 'object' && value.users && typeof value.users === 'object' && !Array.isArray(value.users)),
  });
}

function writeStore(store) {
  writeJsonFile(STORE_FILE, store, { label: 'inbox' });
}

function ownerKey(ctx) {
  return `${ctx && ctx.tenantId ? ctx.tenantId : 'default'}\u0000${ctx && ctx.userId ? ctx.userId : 'default'}`;
}

function asField(value) {
  if (value === undefined || value === null) return '';
  return String(value).slice(0, MAX_FIELD);
}

function clip(value, max) {
  return String(value === undefined || value === null ? '' : value).slice(0, max);
}

function unread(item) {
  return Boolean(item) && !item.readAt;
}

export class InboxStore {
  /** Add one notification. Returns { ok, item } on success. */
  add(ctx, { type, title, body, conversationId, taskId, link } = {}) {
    if (!TYPES.has(type)) {
      return { ok: false, error: 'INVALID_TYPE', message: '未知的通知类型' };
    }
    const text = clip(title, MAX_TITLE).trim();
    if (!text) {
      return { ok: false, error: 'INVALID_TITLE', message: '需要通知标题' };
    }
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = Array.isArray(store.users[key]) ? store.users[key] : [];
      const item = {
        id: crypto.randomBytes(6).toString('hex'),
        type,
        title: text,
        body: clip(body, MAX_BODY),
        conversationId: asField(conversationId),
        taskId: asField(taskId),
        link: asField(link),
        createdAt: nowIso(),
        readAt: null,
      };
      // Keep insertion order (oldest first); list() reverses for display.
      store.users[key] = [...list, item].slice(-MAX_ITEMS);
      writeStore(store);
      return { ok: true, item: { ...item } };
    }, { label: 'inbox' });
  }

  /** Newest first. `unreadOnly` filters to items with no readAt. */
  list(ctx, { unreadOnly = false } = {}) {
    const store = readStore();
    const list = store.users[ownerKey(ctx)];
    const items = Array.isArray(list) ? list : [];
    const result = [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (!item || (unreadOnly && !unread(item))) continue;
      result.push({ ...item });
    }
    return result;
  }

  markRead(ctx, id) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = Array.isArray(store.users[key]) ? store.users[key] : [];
      const index = list.findIndex((item) => item && item.id === id);
      if (index === -1) return { ok: false, error: 'NOT_FOUND' };
      if (list[index].readAt) return { ok: true, item: { ...list[index] } };
      const item = { ...list[index], readAt: nowIso() };
      store.users[key] = list.map((entry, i) => (i === index ? item : entry));
      writeStore(store);
      return { ok: true, item: { ...item } };
    }, { label: 'inbox' });
  }

  markAllRead(ctx) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = Array.isArray(store.users[key]) ? store.users[key] : [];
      const at = nowIso();
      let count = 0;
      const next = list.map((item) => {
        if (!item || item.readAt) return item;
        count += 1;
        return { ...item, readAt: at };
      });
      if (count) {
        store.users[key] = next;
        writeStore(store);
      }
      return { ok: true, count };
    }, { label: 'inbox' });
  }

  remove(ctx, id) {
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = Array.isArray(store.users[key]) ? store.users[key] : [];
      const next = list.filter((item) => !item || item.id !== id);
      if (next.length === list.length) return { ok: false, error: 'NOT_FOUND' };
      store.users[key] = next;
      writeStore(store);
      return { ok: true };
    }, { label: 'inbox' });
  }

  /** Count of unread notifications for this owner (plain number). */
  unreadCount(ctx) {
    const store = readStore();
    const list = store.users[ownerKey(ctx)];
    return (Array.isArray(list) ? list : []).reduce((n, item) => n + (unread(item) ? 1 : 0), 0);
  }
}

export { ownerKey as inboxOwnerKey };
