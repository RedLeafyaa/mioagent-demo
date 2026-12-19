// Per-(tenant, user) personal memory, stored on the gateway side (outside the
// sandbox). A memory record is `{enabled, customInstructions, memories[]}`;
// the gateway injects it into an agent run as a prompt prefix when enabled.
// Zero third-party dependencies; all writes are atomic (tmp file + rename).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'memory.json');

const MAX_ITEMS = 50;
const MAX_ITEM_TEXT = 2000;
const MAX_CUSTOM_INSTRUCTIONS = 8000;

function nowIso() { return new Date().toISOString(); }

function newId() { return crypto.randomBytes(6).toString('hex'); }

function readStore() {
  try {
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object') {
      return parsed;
    }
  } catch { /* missing or corrupt -> fresh */ }
  return { version: 1, users: {} };
}

function writeStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DATA_DIR, 0o700); } catch { /* best effort */ }
  const tmp = `${STORE_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
  fs.renameSync(tmp, STORE_FILE);
  try { fs.chmodSync(STORE_FILE, 0o600); } catch { /* best effort */ }
}

function ownerKey(ctx) {
  return `${ctx?.tenantId || 'default'}\u0000${ctx?.userId || 'default'}`;
}

function emptyMemory() {
  return { enabled: true, customInstructions: '', memories: [] };
}

function cloneMemory(memory) {
  return {
    enabled: memory.enabled,
    customInstructions: memory.customInstructions,
    memories: memory.memories.map((item) => ({ ...item })),
  };
}

/** Normalise any stored/patched shape into a valid memory record. */
function sanitizeMemory(raw) {
  const base = emptyMemory();
  if (!raw || typeof raw !== 'object') return base;
  const seen = new Set();
  const memories = [];
  for (const entry of Array.isArray(raw.memories) ? raw.memories : []) {
    const source = typeof entry === 'string'
      ? entry
      : (entry && typeof entry.text === 'string' ? entry.text : '');
    const text = source.trim().slice(0, MAX_ITEM_TEXT);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const id = entry && typeof entry.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(entry.id)
      ? entry.id
      : newId();
    memories.push({
      id,
      text,
      createdAt: entry && typeof entry.createdAt === 'string' && entry.createdAt
        ? entry.createdAt
        : nowIso(),
    });
    if (memories.length >= MAX_ITEMS) break;
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    customInstructions: typeof raw.customInstructions === 'string'
      ? raw.customInstructions.slice(0, MAX_CUSTOM_INSTRUCTIONS)
      : '',
    memories,
  };
}

export class MemoryStore {
  /** @param {{tenantId?:string,userId?:string,conversationId?:string}} ctx */
  get(ctx) {
    const store = readStore();
    return cloneMemory(sanitizeMemory(store.users[ownerKey(ctx)]));
  }

  /**
   * @param {object} ctx
   * @param {{enabled?:boolean,customInstructions?:string,memories?:Array}} patch
   * @returns {{enabled:boolean,customInstructions:string,memories:Array}} saved memory
   */
  set(ctx, patch = {}) {
    const store = readStore();
    const key = ownerKey(ctx);
    const next = sanitizeMemory(store.users[key]);
    if (patch && typeof patch === 'object') {
      if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
      if (typeof patch.customInstructions === 'string') {
        next.customInstructions = patch.customInstructions.slice(0, MAX_CUSTOM_INSTRUCTIONS);
      }
      if (Array.isArray(patch.memories)) {
        next.memories = sanitizeMemory({ memories: patch.memories }).memories;
      }
    }
    store.users[key] = next;
    writeStore(store);
    return cloneMemory(next);
  }

  /**
   * Add one memory item. Rejects empty/duplicate text and enforces 50 items.
   * @returns {{ok:boolean,memory:object,error?:string,message?:string}}
   */
  addItem(ctx, text) {
    const store = readStore();
    const key = ownerKey(ctx);
    const memory = sanitizeMemory(store.users[key]);
    const clean = typeof text === 'string' ? text.trim().slice(0, MAX_ITEM_TEXT) : '';
    if (!clean) {
      return { ok: false, error: 'EMPTY_TEXT', message: '記憶內容不能為空', memory: cloneMemory(memory) };
    }
    if (memory.memories.some((item) => item.text === clean)) {
      return { ok: false, error: 'DUPLICATE', message: '這條記憶已存在', memory: cloneMemory(memory) };
    }
    if (memory.memories.length >= MAX_ITEMS) {
      return { ok: false, error: 'TOO_MANY', message: `最多 ${MAX_ITEMS} 條記憶`, memory: cloneMemory(memory) };
    }
    memory.memories.push({ id: newId(), text: clean, createdAt: nowIso() });
    store.users[key] = memory;
    writeStore(store);
    return { ok: true, memory: cloneMemory(memory) };
  }

  /**
   * Remove one memory item by id.
   * @returns {{ok:boolean,memory:object,error?:string,message?:string}}
   */
  removeItem(ctx, id) {
    const store = readStore();
    const key = ownerKey(ctx);
    const memory = sanitizeMemory(store.users[key]);
    const target = typeof id === 'string' ? id : '';
    const next = memory.memories.filter((item) => item.id !== target);
    if (!target || next.length === memory.memories.length) {
      return { ok: false, error: 'NOT_FOUND', message: '找不到這條記憶', memory: cloneMemory(memory) };
    }
    memory.memories = next;
    store.users[key] = memory;
    writeStore(store);
    return { ok: true, memory: cloneMemory(memory) };
  }
}

export default MemoryStore;
