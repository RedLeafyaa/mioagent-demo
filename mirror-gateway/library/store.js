/**
 * mirror-gateway/library/store.js
 *
 * Per-user "media library" (v3.5 / contract A3): documents saved from agent
 * runs, uploaded files, captures and styles. Gateway-side, isolated by
 * tenant+user, stored in `mirror-gateway/.data/library.json`.
 * Writes are atomic (temp file + rename). Zero third-party dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonFile, withFileLockSync } from '../store-io.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'library.json');

const KINDS = new Set(['document', 'file', 'capture', 'style']);
const MAX_ITEMS = 200;
const MAX_TEXT = 20000;
const MAX_TITLE = 200;
const MAX_NAME = 200;
const MAX_MIME = 200;
const MAX_URL = 2000;
const MAX_CONVERSATION_ID = 200;

function nowIso() { return new Date().toISOString(); }

function ownerKey(ctx) {
  const tenantId = ctx && typeof ctx.tenantId === 'string' && ctx.tenantId ? ctx.tenantId : 'default';
  const userId = ctx && typeof ctx.userId === 'string' && ctx.userId ? ctx.userId : 'default';
  return `${tenantId}\u0000${userId}`;
}

function readStore() {
  return readJsonFile(STORE_FILE, {
    label: 'library',
    fallback: () => ({ version: 1, users: {} }),
    validate: (value) => Boolean(value && typeof value === 'object' && value.users && typeof value.users === 'object' && !Array.isArray(value.users)),
  });
}

function writeStore(store) {
  writeJsonFile(STORE_FILE, store, { label: 'library' });
}

/** Cut to `max` code points without splitting a surrogate pair. */
function truncate(value, max) {
  if (typeof value !== 'string') return '';
  if (value.length <= max) return value;
  let out = '';
  let count = 0;
  for (const ch of value) {
    if (count >= max) break;
    out += ch;
    count += 1;
  }
  return out;
}

function safeString(value, max) {
  return truncate(typeof value === 'string' ? value.trim() : '', max);
}

function publicItem(item) {
  return {
    id: typeof item.id === 'string' ? item.id : '',
    kind: typeof item.kind === 'string' ? item.kind : 'document',
    title: typeof item.title === 'string' ? item.title : '',
    text: typeof item.text === 'string' ? item.text : '',
    name: typeof item.name === 'string' ? item.name : '',
    mime: typeof item.mime === 'string' ? item.mime : '',
    size: Number.isFinite(item.size) && item.size >= 0 ? item.size : 0,
    url: typeof item.url === 'string' ? item.url : '',
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
    conversationId: typeof item.conversationId === 'string' ? item.conversationId : '',
  };
}

export class LibraryStore {
  /**
   * @param {{tenantId?:string,userId?:string}} ctx
   * @param {{kind?:string}} [options]
   * @returns {Array<{id,kind,title,text,name,mime,size,url,createdAt,conversationId}>}
   */
  list(ctx, options = {}) {
    const { kind = '' } = options && typeof options === 'object' ? options : {};
    const wanted = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
    const store = readStore();
    const items = store.users[ownerKey(ctx)] || [];
    const filtered = wanted ? items.filter((item) => item && item.kind === wanted) : items;
    // v68 (DATA P2-9): add() caps at MAX_ITEMS; list() must honour the same
    // contract even when old/externally-written data exceeds it.
    const bounded = filtered.length > MAX_ITEMS ? filtered.slice(filtered.length - MAX_ITEMS) : filtered;
    return bounded.map(publicItem);
  }

  /**
   * @param {{tenantId?:string,userId?:string,conversationId?:string}} ctx
   * @param {{kind:string,title?:string,text?:string,name?:string,mime?:string,size?:number,url?:string,conversationId?:string}} item
   * @returns {{ok:true,item:object}|{ok:false,error:string,message:string}}
   */
  add(ctx, item = {}) {
    const source = item && typeof item === 'object' ? item : {};
    const kind = safeString(source.kind, 20).toLowerCase();
    if (!KINDS.has(kind)) {
      return { ok: false, error: 'INVALID_KIND', message: 'kind 必須是 document / file / capture / style' };
    }
    const name = safeString(source.name, MAX_NAME);
    let title = safeString(source.title, MAX_TITLE);
    if (!title) title = name || (kind === 'document' ? '未命名文件' : '未命名項目');
    const text = truncate(typeof source.text === 'string' ? source.text : '', MAX_TEXT);
    const mime = safeString(source.mime, MAX_MIME);
    const rawSize = Number(source.size);
    const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(Math.trunc(rawSize), Number.MAX_SAFE_INTEGER) : 0;
    const url = safeString(source.url, MAX_URL);
    const conversationId = safeString(
      typeof source.conversationId === 'string' && source.conversationId
        ? source.conversationId
        : (ctx && typeof ctx.conversationId === 'string' ? ctx.conversationId : ''),
      MAX_CONVERSATION_ID,
    );

    const record = {
      id: crypto.randomBytes(6).toString('hex'),
      kind,
      title,
      text,
      name,
      mime,
      size,
      url,
      createdAt: nowIso(),
      conversationId,
    };

    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = store.users[key] || [];
      list.push(record);
      // 每人最多 200 条：超出丢最旧。
      const trimmed = list.length > MAX_ITEMS ? list.slice(list.length - MAX_ITEMS) : list;
      store.users[key] = trimmed;
      writeStore(store);
      return { ok: true, item: publicItem(record) };
    }, { label: 'library' });
  }

  /**
   * @returns {{ok:true,id:string}|{ok:false,error:string,message:string}}
   */
  remove(ctx, id) {
    const target = typeof id === 'string' ? id : '';
    return withFileLockSync(STORE_FILE, () => {
      const store = readStore();
      const key = ownerKey(ctx);
      const list = store.users[key] || [];
      const next = list.filter((item) => item && item.id !== target);
      if (!target || next.length === list.length) {
        return { ok: false, error: 'NOT_FOUND', message: '媒體庫項目不存在' };
      }
      store.users[key] = next;
      writeStore(store);
      return { ok: true, id: target };
    }, { label: 'library' });
  }
}

export default LibraryStore;
