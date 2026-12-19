// Per-(tenant, user) reusable skills, stored on the gateway side (outside the
// sandbox). A skill is `{id,name,description,instructions,createdAt,updatedAt}`
// and is injected into an agent run as part of the prompt prefix.
// Zero third-party dependencies; all writes are atomic (tmp file + rename).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'skills.json');

const MAX_SKILLS = 30;
const MAX_NAME_CHARS = 60;
const MAX_DESCRIPTION_CHARS = 300;
const MAX_INSTRUCTIONS_CHARS = 8000;

function nowIso() { return new Date().toISOString(); }

function newId() { return crypto.randomBytes(6).toString('hex'); }

/** Count user-visible characters (code points), not UTF-16 code units. */
function charCount(value) {
  return [...value].length;
}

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

/** Coerce one stored/added record into a valid skill, or null if unusable. */
function sanitizeSkill(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || charCount(name) > MAX_NAME_CHARS) return null;
  const description = typeof raw.description === 'string'
    ? raw.description.trim().slice(0, MAX_DESCRIPTION_CHARS)
    : '';
  const instructions = typeof raw.instructions === 'string'
    ? raw.instructions.slice(0, MAX_INSTRUCTIONS_CHARS)
    : '';
  const createdAt = typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso();
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : createdAt;
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : newId();
  return { id, name, description, instructions, createdAt, updatedAt };
}

function listFor(store, key) {
  const list = Array.isArray(store.users[key]) ? store.users[key] : [];
  const out = [];
  for (const entry of list) {
    const skill = sanitizeSkill(entry);
    if (skill) out.push(skill);
    if (out.length >= MAX_SKILLS) break;
  }
  return out;
}

export class SkillStore {
  /** @param {{tenantId?:string,userId?:string,conversationId?:string}} ctx */
  list(ctx) {
    const store = readStore();
    return listFor(store, ownerKey(ctx)).map((skill) => ({ ...skill }));
  }

  /**
   * @param {object} ctx
   * @param {{name?:string,description?:string,instructions?:string}} input
   * @returns {{ok:true,skill:object}|{ok:false,error:string,message:string}}
   */
  add(ctx, input = {}) {
    const source = input && typeof input === 'object' ? input : {};
    const name = typeof source.name === 'string' ? source.name.trim() : '';
    if (!name) {
      return { ok: false, error: 'INVALID_NAME', message: '技能名稱不能為空' };
    }
    if (charCount(name) > MAX_NAME_CHARS) {
      return { ok: false, error: 'NAME_TOO_LONG', message: `技能名稱最多 ${MAX_NAME_CHARS} 字` };
    }
    const description = typeof source.description === 'string' ? source.description.trim() : '';
    if (charCount(description) > MAX_DESCRIPTION_CHARS) {
      return { ok: false, error: 'DESCRIPTION_TOO_LONG', message: `技能描述最多 ${MAX_DESCRIPTION_CHARS} 字` };
    }
    const instructions = typeof source.instructions === 'string' ? source.instructions : '';
    if (charCount(instructions) > MAX_INSTRUCTIONS_CHARS) {
      return { ok: false, error: 'INSTRUCTIONS_TOO_LONG', message: `技能指令最多 ${MAX_INSTRUCTIONS_CHARS} 字` };
    }

    const store = readStore();
    const key = ownerKey(ctx);
    const list = listFor(store, key);
    if (list.length >= MAX_SKILLS) {
      return { ok: false, error: 'TOO_MANY_SKILLS', message: `最多 ${MAX_SKILLS} 個技能` };
    }
    const folded = name.toLowerCase();
    if (list.some((skill) => skill.name.toLowerCase() === folded)) {
      return { ok: false, error: 'DUPLICATE_NAME', message: '已有同名技能' };
    }
    const now = nowIso();
    const skill = {
      id: newId(),
      name,
      description,
      instructions,
      createdAt: now,
      updatedAt: now,
    };
    list.push(skill);
    store.users[key] = list;
    writeStore(store);
    return { ok: true, skill: { ...skill } };
  }

  /**
   * @param {object} ctx
   * @param {string} id
   * @returns {{ok:true}|{ok:false,error:string,message?:string}}
   */
  remove(ctx, id) {
    const store = readStore();
    const key = ownerKey(ctx);
    const list = listFor(store, key);
    const target = typeof id === 'string' ? id : '';
    const next = list.filter((skill) => skill.id !== target);
    if (!target || next.length === list.length) {
      return { ok: false, error: 'NOT_FOUND', message: '找不到這個技能' };
    }
    store.users[key] = next;
    writeStore(store);
    return { ok: true };
  }
}

export default SkillStore;
