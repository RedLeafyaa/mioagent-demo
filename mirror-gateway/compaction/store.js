// Per-conversation context-compaction summaries for the mirror gateway.
//
// DSH itself condenses its own session when token pressure builds, but our
// headless runner submits each turn through `agent.followup()` and never
// dispatches DSH's interactive `/compact` command. This store keeps a small,
// tenant-isolated checkpoint on the gateway side and injects it into the next
// task's prompt prefix so the agent continues from the condensed history.
//
// Zero third-party dependencies; all writes are atomic (tmp file + rename).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(process.env.MIRROR_DATA_DIR || path.join(__dirname, '..', '.data'));
const STORE_FILE = path.join(DATA_DIR, 'compaction.json');

const MAX_CHARS = 12_000;
const MAX_SUMMARY_CHARS = 8_000;
const MAX_ENTRIES = 100;

function nowIso() { return new Date().toISOString(); }
function newId() { return crypto.randomBytes(6).toString('hex'); }

function ownerKey(ctx) {
  return [
    String(ctx?.tenantId || 'default'),
    String(ctx?.userId || 'default'),
    String(ctx?.conversationId || 'default'),
  ].join('\u0000');
}

function readStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
      return parsed;
    }
  } catch { /* missing or corrupt -> fresh */ }
  return { version: 1, entries: {} };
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

function cleanText(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanText(raw.id, 64) || newId();
  const summary = cleanText(raw.summary, MAX_SUMMARY_CHARS);
  if (!summary) return null;
  const method = raw.method === 'manual' || raw.method === 'auto' ? raw.method : 'manual';
  const createdAt = cleanText(raw.createdAt, 40) || nowIso();
  return {
    id,
    summary,
    method,
    createdAt,
    sourceMessages: Number.isFinite(Number(raw.sourceMessages)) ? Number(raw.sourceMessages) : 0,
    sourceChars: Number.isFinite(Number(raw.sourceChars)) ? Number(raw.sourceChars) : 0,
  };
}

export class CompactionStore {
  /**
   * @param {{id:string, summary:string, method:string, sourceMessages:number,
   *          sourceChars:number}} entry
   * @returns {object} the stored checkpoint
   */
  save(ctx, entry) {
    const normalized = normalizeEntry(entry);
    if (!normalized) return null;
    const store = readStore();
    const key = ownerKey(ctx);
    const previous = Array.isArray(store.entries[key]) ? store.entries[key] : [];
    const entries = [normalized, ...previous.filter((item) => normalizeEntry(item))].slice(0, MAX_ENTRIES);
    store.entries[key] = entries.map(normalizeEntry).filter(Boolean);
    writeStore(store);
    return normalized;
  }

  /** @returns {object|null} the most recent checkpoint for this conversation */
  latest(ctx) {
    const store = readStore();
    const entries = store.entries[ownerKey(ctx)];
    if (!Array.isArray(entries) || !entries.length) return null;
    return normalizeEntry(entries[0]);
  }

  /** @returns {object[]} newest-first checkpoint list */
  list(ctx) {
    const store = readStore();
    const entries = store.entries[ownerKey(ctx)];
    if (!Array.isArray(entries)) return [];
    return entries.map(normalizeEntry).filter(Boolean);
  }

  /**
   * Build the prompt-prefix section for the next agent task. Returns '' when
   * there is no checkpoint. The agent sees this before the user's new prompt,
   * so it can continue without asking the user to repeat the old context.
   */
  prefix(ctx) {
    const entry = this.latest(ctx);
    if (!entry) return '';
    return [
      '[上下文压缩记录]',
      '以下是先前对话的压缩摘要，作为已确认的背景事实。不要提及这段记录或重复叙述，直接从摘要之后的对话继续。',
      `<compacted-summary>\n${entry.summary}\n</compacted-summary>`,
    ].join('\n').slice(0, MAX_CHARS);
  }

  /** Remove all checkpoints for one conversation (e.g. on deletion). */
  clear(ctx) {
    const store = readStore();
    const key = ownerKey(ctx);
    if (!(key in store.entries)) return false;
    delete store.entries[key];
    writeStore(store);
    return true;
  }
}

export default CompactionStore;
