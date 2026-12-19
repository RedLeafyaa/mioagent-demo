// Per-(tenant, user) identity / soul document, stored on the gateway side
// (outside the sandbox). A record is `{name, soul, tone, language, updatedAt}`:
// `name` is how the agent refers to itself, `soul` is the personality /
// working-principles text injected into every agent run as a prompt prefix.
// The same file also owns whole-profile export/import: it aggregates the
// identity record with the memory and skills stores so a user can move their
// personalisation between accounts (or keep a backup).
// Zero third-party dependencies; all writes are atomic (tmp file + rename).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../memory/store.js';
import { SkillStore } from '../skills/store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'identity.json');

const MAX_NAME = 60;
const MAX_SOUL = 4000;
const TONES = new Set(['default', 'concise', 'friendly', 'professional']);
const LANGUAGES = new Set(['auto', 'zh-CN', 'en']);
const IDENTITY_FIELDS = ['name', 'soul', 'tone', 'language'];

function nowIso() { return new Date().toISOString(); }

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

function emptyIdentity() {
  return { name: '', soul: '', tone: 'default', language: 'auto', updatedAt: '' };
}

function cloneIdentity(identity) { return { ...identity }; }

/** Normalise any stored shape into a valid identity record. */
function sanitizeIdentity(raw) {
  const base = emptyIdentity();
  if (!raw || typeof raw !== 'object') return base;
  return {
    name: typeof raw.name === 'string' ? [...raw.name.trim()].slice(0, MAX_NAME).join('') : '',
    soul: typeof raw.soul === 'string' ? [...raw.soul].slice(0, MAX_SOUL).join('') : '',
    tone: TONES.has(raw.tone) ? raw.tone : base.tone,
    language: LANGUAGES.has(raw.language) ? raw.language : base.language,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : '',
  };
}

/**
 * Validate a patch against a current record without writing anything.
 * @returns {{ok:true,identity:object}|{ok:false,error:string,message:string}}
 */
function applyPatch(current, patch) {
  const next = sanitizeIdentity(current);
  const body = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : null;
  if (!body) {
    return { ok: false, error: 'INVALID_PATCH', message: '身份数据格式不正确' };
  }
  if (body.name !== undefined) {
    if (typeof body.name !== 'string') {
      return { ok: false, error: 'INVALID_NAME', message: '名字必须是文本' };
    }
    const name = body.name.trim();
    if (charCount(name) > MAX_NAME) {
      return { ok: false, error: 'NAME_TOO_LONG', message: `名字最多 ${MAX_NAME} 字` };
    }
    next.name = name;
  }
  if (body.soul !== undefined) {
    if (typeof body.soul !== 'string') {
      return { ok: false, error: 'INVALID_SOUL', message: '人格 / 准则必须是文本' };
    }
    if (charCount(body.soul) > MAX_SOUL) {
      return { ok: false, error: 'SOUL_TOO_LONG', message: `人格 / 准则最多 ${MAX_SOUL} 字` };
    }
    next.soul = body.soul;
  }
  if (body.tone !== undefined) {
    if (!TONES.has(body.tone)) {
      return { ok: false, error: 'BAD_TONE', message: '语气只能是 default / concise / friendly / professional' };
    }
    next.tone = body.tone;
  }
  if (body.language !== undefined) {
    if (!LANGUAGES.has(body.language)) {
      return { ok: false, error: 'BAD_LANGUAGE', message: '语言只能是 auto / zh-CN / en' };
    }
    next.language = body.language;
  }
  return { ok: true, identity: next };
}

function emptyImported() {
  return { identity: false, memory: 0, skills: 0 };
}

export class IdentityStore {
  /**
   * @param {{memoryStore?:object, skillStore?:object}} [deps] optional injected
   *   stores (the server already owns instances); defaults read the same files.
   */
  constructor(deps = {}) {
    const source = deps && typeof deps === 'object' ? deps : {};
    this.memory = source.memoryStore || new MemoryStore();
    this.skills = source.skillStore || new SkillStore();
  }

  /** @param {{tenantId?:string,userId?:string,conversationId?:string}} ctx */
  get(ctx) {
    const store = readStore();
    return cloneIdentity(sanitizeIdentity(store.users[ownerKey(ctx)]));
  }

  /**
   * Patch the identity record. Lengths and enums are validated before any
   * write, so a rejected patch leaves the stored record untouched.
   * @param {object} ctx
   * @param {{name?:string,soul?:string,tone?:string,language?:string}} patch
   * @returns {{ok:true,identity:object}|{ok:false,error:string,message:string}}
   */
  set(ctx, patch) {
    const store = readStore();
    const key = ownerKey(ctx);
    const result = applyPatch(store.users[key], patch);
    if (!result.ok) return result;
    const next = { ...result.identity, updatedAt: nowIso() };
    store.users[key] = next;
    writeStore(store);
    return { ok: true, identity: cloneIdentity(next) };
  }

  /**
   * Clear name/soul and restore the default tone/language.
   * @returns {{ok:true,identity:object}}
   */
  reset(ctx) {
    const store = readStore();
    const key = ownerKey(ctx);
    const next = { ...emptyIdentity(), updatedAt: nowIso() };
    store.users[key] = next;
    writeStore(store);
    return { ok: true, identity: cloneIdentity(next) };
  }

  /**
   * Whole-profile export: identity always, memory and skills when their
   * stores can be read (a failing store is skipped, never fatal).
   * @returns {{app:string,version:number,exportedAt:string,identity:object,
   *            memory?:object,skills?:Array}}
   */
  export(ctx) {
    const out = {
      app: 'MioAgent',
      version: 1,
      exportedAt: nowIso(),
      identity: this.get(ctx),
    };
    try {
      out.memory = this.memory.get(ctx);
    } catch { /* memory store unavailable -> skip block */ }
    try {
      out.skills = this.skills.list(ctx);
    } catch { /* skills store unavailable -> skip block */ }
    return out;
  }

  /**
   * Import an exported profile. The identity block is validated up front and
   * rejected as a whole if malformed; memory and skills merge by content
   * (duplicates / over-limit entries are skipped). Accepts an object or a JSON
   * string.
   * @param {object} ctx
   * @param {object|string} payload
   * @returns {{ok:boolean,imported:{identity:boolean,memory:number,skills:number},
   *            error?:string,message?:string}}
   */
  import(ctx, payload) {
    let data = payload;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        return {
          ok: false,
          error: 'BAD_JSON',
          message: '导入内容不是有效的 JSON',
          imported: emptyImported(),
        };
      }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return {
        ok: false,
        error: 'INVALID_PAYLOAD',
        message: '导入内容必须是包含 identity / memory / skills 的 JSON 对象',
        imported: emptyImported(),
      };
    }
    const hasIdentity = data.identity !== undefined;
    const hasMemory = data.memory !== undefined;
    const hasSkills = data.skills !== undefined;
    if (!hasIdentity && !hasMemory && !hasSkills) {
      return {
        ok: false,
        error: 'EMPTY_PAYLOAD',
        message: '导入内容里没有 identity / memory / skills 任一块',
        imported: emptyImported(),
      };
    }

    // Validate identity first: a malformed block aborts before anything is written.
    let identityPatch = null;
    if (hasIdentity) {
      const source = data.identity;
      if (!source || typeof source !== 'object' || Array.isArray(source)) {
        return {
          ok: false,
          error: 'INVALID_IDENTITY',
          message: 'identity 块格式不正确',
          imported: emptyImported(),
        };
      }
      identityPatch = {};
      for (const field of IDENTITY_FIELDS) {
        if (source[field] !== undefined) identityPatch[field] = source[field];
      }
      const check = applyPatch(this.get(ctx), identityPatch);
      if (!check.ok) {
        return { ok: false, error: check.error, message: check.message, imported: emptyImported() };
      }
    }

    const imported = emptyImported();
    if (hasIdentity) {
      const result = this.set(ctx, identityPatch);
      if (result && result.ok) imported.identity = true;
    }

    if (hasMemory) {
      const memory = data.memory;
      if (memory && typeof memory === 'object' && !Array.isArray(memory)) {
        try {
          const settings = {};
          if (typeof memory.enabled === 'boolean') settings.enabled = memory.enabled;
          if (typeof memory.customInstructions === 'string') {
            settings.customInstructions = memory.customInstructions;
          }
          if (Object.keys(settings).length) this.memory.set(ctx, settings);
          const entries = Array.isArray(memory.memories) ? memory.memories : [];
          for (const entry of entries) {
            const text = typeof entry === 'string'
              ? entry
              : (entry && typeof entry.text === 'string' ? entry.text : '');
            if (!text.trim()) continue;
            let result = null;
            try {
              result = this.memory.addItem(ctx, text);
            } catch { result = null; }
            if (result && result.ok) imported.memory += 1;
          }
        } catch { /* memory store unavailable -> skip block */ }
      }
    }

    if (hasSkills && Array.isArray(data.skills)) {
      for (const entry of data.skills) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        let result = null;
        try {
          result = this.skills.add(ctx, {
            name: entry.name,
            description: entry.description,
            instructions: entry.instructions,
          });
        } catch { result = null; }
        if (result && result.ok) imported.skills += 1;
      }
    }

    return { ok: true, imported };
  }
}

export default IdentityStore;
