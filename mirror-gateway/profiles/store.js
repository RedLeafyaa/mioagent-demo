/**
 * mirror-gateway/profiles/store.js — v3.8 site login profiles (credential isolation).
 *
 * A "profile" is a named, per-(tenant,user) bucket of associated site hosts
 * plus a private Chrome user-data-dir. The user logs in *manually* inside the
 * sandbox browser; cookies land in that directory. The gateway metadata file
 * holds ONLY metadata (id/name/description/sites/timestamps) — never a password,
 * cookie, token or any other credential, and no credential value is ever
 * returned from these methods.
 *
 * Storage: mirror-gateway/.data/profiles.json, keyed by `${tenant}\0${user}`.
 * Writes are atomic (same-directory temp file + rename). Zero dependencies.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'profiles.json');
const PROFILE_ROOT = path.join(DATA_DIR, 'profiles');

const MAX_NAME = 60;
const MAX_DESCRIPTION = 500;
const MAX_SITES = 20;
const ID_RE = /^[a-f0-9]{24}$/;
const DEFAULT_ID = 'default';

/** Thrown by profileDir() / path helpers where a plain string is expected. */
export class ProfileStoreError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'ProfileStoreError';
    this.code = code;
    this.status = status;
  }
}

function nowIso() { return new Date().toISOString(); }
function charCount(value) { return [...String(value || '')].length; }
function fail(error, message, status = 400) { return { ok: false, error, message, status }; }

function ownerKey(ctx) {
  const tenant = typeof ctx?.tenantId === 'string' && ctx.tenantId.trim() ? ctx.tenantId.trim() : DEFAULT_ID;
  const user = typeof ctx?.userId === 'string' && ctx.userId.trim() ? ctx.userId.trim() : DEFAULT_ID;
  return `${tenant}\u0000${user}`;
}

function safeSegment(value, fallback) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const cleaned = value.trim().replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  return cleaned || fallback;
}

/** Collision-free, path-safe directory slug for one owner. */
function ownerSlug(ctx) {
  const tenant = safeSegment(ctx?.tenantId, DEFAULT_ID);
  const user = safeSegment(ctx?.userId, DEFAULT_ID);
  const hash = crypto.createHash('sha256').update(ownerKey(ctx)).digest('hex').slice(0, 8);
  return `${tenant}-${user}-${hash}`;
}

/**
 * Validate / normalise one site host. Accepts localhost and ordinary DNS
 * names; rejects schemes, paths, ports, credentials, wildcards and malformed
 * labels. No network access and no credential data is involved.
 */
function normalizeHost(value) {
  if (typeof value !== 'string') return null;
  const host = value.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || host.length > 253) return null;
  if (/[/?#@:\s\\]/.test(host)) return null;
  if (host === 'localhost') return host;
  const labels = host.split('.');
  if (labels.length < 2 || !/^[a-z]{2,63}$/.test(labels[labels.length - 1])) return null;
  for (const label of labels) {
    if (!label || label.length > 63) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  }
  return host;
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * Normalise a sites array. Returns `{ok:true,sites}` or `{ok:false,error,message}`.
 * At most MAX_SITES hosts; duplicates (case-insensitive) are collapsed.
 */
function normalizeSites(value) {
  if (value === undefined) return { ok: true, sites: [] };
  if (!Array.isArray(value)) return fail('INVALID_SITES', '站点必须是数组');
  if (value.length > MAX_SITES) return fail('TOO_MANY_SITES', `最多关联 ${MAX_SITES} 个站点`);
  const sites = [];
  for (const entry of value) {
    const host = normalizeHost(entry);
    if (!host) return fail('INVALID_SITE', `站点域名不合法：${String(entry).slice(0, 80)}`);
    sites.push(host);
  }
  return { ok: true, sites: dedupe(sites) };
}

function normalizeName(value, { required = true } = {}) {
  if (value === undefined || value === null || value === '') {
    return required ? fail('INVALID_NAME', '请输入配置名称') : { ok: true, value: '' };
  }
  if (typeof value !== 'string') return fail('INVALID_NAME', '名称必须是文本');
  const name = value.trim();
  if (!name) return required ? fail('INVALID_NAME', '请输入配置名称') : { ok: true, value: '' };
  if (charCount(name) > MAX_NAME) return fail('NAME_TOO_LONG', `名称最多 ${MAX_NAME} 字`);
  return { ok: true, value: name };
}

function normalizeDescription(value) {
  if (value === undefined || value === null) return { ok: true, value: '' };
  if (typeof value !== 'string') return fail('INVALID_DESCRIPTION', '描述必须是文本');
  const description = value.trim();
  if (charCount(description) > MAX_DESCRIPTION) {
    return fail('DESCRIPTION_TOO_LONG', `描述最多 ${MAX_DESCRIPTION} 字`);
  }
  return { ok: true, value: description };
}

/** Whitelist projection: a stored record can never grow a credential field. */
function sanitizeProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  const sites = Array.isArray(raw.sites) ? raw.sites.map(normalizeHost).filter(Boolean).slice(0, MAX_SITES) : [];
  return {
    id: raw.id,
    name: typeof raw.name === 'string' ? [...raw.name.trim()].slice(0, MAX_NAME).join('') : '',
    description: typeof raw.description === 'string'
      ? [...raw.description.trim()].slice(0, MAX_DESCRIPTION).join('') : '',
    sites: dedupe(sites),
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : nowIso(),
    lastUsedAt: typeof raw.lastUsedAt === 'string' && raw.lastUsedAt ? raw.lastUsedAt : '',
  };
}

function cloneProfile(profile) { return { ...profile, sites: [...profile.sites] }; }

function readStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object'
        && !Array.isArray(parsed.users)) return parsed;
  } catch { /* missing or corrupt -> fresh */ }
  return { version: 1, users: {} };
}

function writeStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const tmp = path.join(DATA_DIR, `.profiles.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, STORE_FILE);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* rename already consumed it */ }
  }
}

function ensureUser(store, key) {
  let rec = store.users[key];
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) rec = {};
  if (!rec.profiles || typeof rec.profiles !== 'object' || Array.isArray(rec.profiles)) rec.profiles = {};
  for (const id of Object.keys(rec.profiles)) {
    const clean = sanitizeProfile(rec.profiles[id]);
    if (clean && clean.id === id) rec.profiles[id] = clean;
    else delete rec.profiles[id];
  }
  store.users[key] = rec;
  return rec;
}

// Serialize read-modify-write cycles so concurrent requests cannot lose a
// profile. The queue lives at module scope, matching the single gateway process.
let writeQueue = Promise.resolve();

function withProfiles(ctx, fn) {
  const run = writeQueue.then(async () => {
    const store = readStore();
    const user = ensureUser(store, ownerKey(ctx));
    const before = JSON.stringify(user.profiles);
    const result = await fn(user.profiles);
    if (JSON.stringify(user.profiles) !== before) writeStore(store);
    return result;
  });
  writeQueue = run.then(() => undefined, () => undefined);
  return run;
}

/** Resolve a profile's private Chrome user-data-dir with a containment check. */
function dirFor(ctx, id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new ProfileStoreError('INVALID_PROFILE_ID', '配置 ID 不合法');
  }
  const root = path.resolve(PROFILE_ROOT);
  const dir = path.resolve(root, `${ownerSlug(ctx)}-${id}`);
  if (path.dirname(dir) !== root) {
    throw new ProfileStoreError('UNSAFE_PROFILE_PATH', '配置目录路径不合法');
  }
  return dir;
}

export class ProfileStore {
  /**
   * List this owner's profiles (metadata only, never credential material).
   * @returns {Promise<Array<{id,name,description,sites:string[],createdAt,updatedAt,lastUsedAt}>>}
   */
  async list(ctx) {
    return withProfiles(ctx, async (profiles) => {
      return Object.values(profiles)
        .map(cloneProfile)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    });
  }

  /** Get one profile, or null when it does not belong to this owner. */
  async get(ctx, id) {
    return withProfiles(ctx, async (profiles) => {
      const found = typeof id === 'string' ? profiles[id] : null;
      return found ? cloneProfile(found) : null;
    });
  }

  /**
   * Create a profile. Only name/description/sites are accepted; passwords and
   * cookies have no field here and are silently discarded if supplied.
   * @returns {Promise<{ok:true,profile}|{ok:false,error,message}>}
   */
  async create(ctx, input = {}) {
    const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const name = normalizeName(body.name);
    if (!name.ok) return name;
    const description = normalizeDescription(body.description);
    if (!description.ok) return description;
    const sites = normalizeSites(body.sites);
    if (!sites.ok) return sites;

    return withProfiles(ctx, async (profiles) => {
      const id = crypto.randomBytes(12).toString('hex');
      const at = nowIso();
      const profile = {
        id,
        name: name.value,
        description: description.value,
        sites: sites.sites,
        createdAt: at,
        updatedAt: at,
        lastUsedAt: '',
      };
      profiles[id] = profile;
      return { ok: true, profile: cloneProfile(profile) };
    });
  }

  /**
   * Patch name / description / sites. Unknown fields (including any attempt
   * to write a password or cookie) are ignored.
   * @returns {Promise<{ok:true,profile}|{ok:false,error,message}>}
   */
  async update(ctx, id, patch = {}) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return fail('INVALID_PROFILE_ID', '配置 ID 不合法');
    const body = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : null;
    if (!body) return fail('INVALID_PATCH', '更新数据格式不正确');

    const changes = {};
    if (body.name !== undefined) {
      const name = normalizeName(body.name);
      if (!name.ok) return name;
      changes.name = name.value;
    }
    if (body.description !== undefined) {
      const description = normalizeDescription(body.description);
      if (!description.ok) return description;
      changes.description = description.value;
    }
    if (body.sites !== undefined) {
      const sites = normalizeSites(body.sites);
      if (!sites.ok) return sites;
      changes.sites = sites.sites;
    }
    if (!Object.keys(changes).length) return fail('INVALID_PATCH', '没有可更新的字段');

    return withProfiles(ctx, async (profiles) => {
      const current = profiles[id];
      if (!current) return fail('PROFILE_NOT_FOUND', '登录配置不存在', 404);
      const next = { ...current, ...changes, updatedAt: nowIso() };
      profiles[id] = sanitizeProfile(next);
      return { ok: true, profile: cloneProfile(profiles[id]) };
    });
  }

  /** Delete metadata and its Chrome profile directory (cookies included). */
  async remove(ctx, id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return fail('INVALID_PROFILE_ID', '配置 ID 不合法');
    const result = await withProfiles(ctx, async (profiles) => {
      if (!profiles[id]) return { ok: false, error: 'PROFILE_NOT_FOUND', message: '登录配置不存在', status: 404, dir: null };
      delete profiles[id];
      return { ok: true, dir: dirFor(ctx, id) };
    });
    if (result.ok && result.dir) {
      try {
        await fsp.rm(result.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch { /* cleanup is best effort; metadata is already gone */ }
    }
    return result.ok ? { ok: true, id } : { ok: false, error: result.error, message: result.message, status: result.status };
  }

  /** Mark a profile as just used by a sandbox task. */
  async touch(ctx, id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return fail('INVALID_PROFILE_ID', '配置 ID 不合法');
    return withProfiles(ctx, async (profiles) => {
      const current = profiles[id];
      if (!current) return fail('PROFILE_NOT_FOUND', '登录配置不存在', 404);
      const next = { ...current, lastUsedAt: nowIso() };
      profiles[id] = next;
      return { ok: true, profile: cloneProfile(next) };
    });
  }

  /**
   * Absolute Chrome user-data-dir for a profile; creates it (mode 0700) on
   * first use. Only metadata is checked; nothing inside the directory is read,
   * logged or returned to a model. The user logs in manually in the sandbox.
   * @returns {Promise<string>} absolute path
   */
  async profileDir(ctx, id) {
    const dir = dirFor(ctx, id);
    const profile = await this.get(ctx, id);
    if (!profile) throw new ProfileStoreError('PROFILE_NOT_FOUND', '登录配置不存在', 404);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
}

export default ProfileStore;
