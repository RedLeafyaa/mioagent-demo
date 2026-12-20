// v84-proof: verifiable execution receipts — deterministic hash chain core.
//
// Pure module (only node:crypto): no filesystem, no signing key, no globals.
// The receipt is serialised into a canonical event sequence:
//
//   request -> step* -> approval* -> sources -> answer -> usage? -> grader
//
// Each entry is stored as { seq, kind, prevHash, hash, meta } where
//   hash = sha256(prevHash + canonicalJson({ seq, kind, meta }))
//   prevHash of seq 0 is GENESIS_HASH (64 zeros)
//   rootHash = hash of the last entry (covers the whole chain by linkage).
//
// The standalone CLI (scripts/verify-proof.mjs) mirrors this logic with zero
// imports; both must stay byte-for-byte compatible on canonical JSON.
import crypto from 'node:crypto';

export const PROOF_VERSION = 1;
export const PAYLOAD_VERSION = 1;
export const GENESIS_HASH = '0'.repeat(64);
export const MAX_CHAIN_ENTRIES = 500;
export const CHAIN_KINDS = Object.freeze([
  'request', 'step', 'approval', 'sources', 'answer', 'usage', 'grader',
]);

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Deterministic JSON: object keys sorted, no whitespace, undefined object
 * fields omitted, undefined array slots written as null. Throws on values
 * JSON cannot represent deterministically (functions, symbols, NaN, ...).
 */
export function canonicalJson(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
      const item = value[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`canonicalJson: unsupported type ${type}`);
}

/** v84: entry hash = sha256(prevHash + canonicalJson({ seq, kind, meta })). */
export function computeEntryHash(prevHash, seq, kind, meta) {
  return sha256Hex(`${prevHash}${canonicalJson({ seq, kind, meta })}`);
}

function sanitizeGraderMeta(raw) {
  const grader = isPlainObject(raw) ? raw : null;
  const verdict = grader && ['pass', 'fail', 'ungraded'].includes(grader.verdict)
    ? grader.verdict
    : 'ungraded';
  let success = null;
  if (grader && grader.success === true) success = true;
  else if (grader && grader.success === false) success = false;
  const score = grader && typeof grader.score === 'number' && Number.isFinite(grader.score)
    ? grader.score
    : null;
  const criteria = [];
  if (grader && Array.isArray(grader.criteria)) {
    for (const item of grader.criteria.slice(0, 20)) {
      if (!isPlainObject(item)) continue;
      const criterion = {
        id: typeof item.id === 'string' ? item.id : String(item.id ?? ''),
        pass: item.pass === true,
      };
      if (typeof item.reason === 'string' && item.reason) criterion.reason = item.reason;
      if (typeof item.evidence === 'string' && item.evidence) criterion.evidence = item.evidence;
      criteria.push(criterion);
    }
  }
  const out = {
    graded: verdict !== 'ungraded' && success !== null,
    verdict,
    success,
    score,
    criteria,
    injectionDetected: Boolean(grader && grader.injectionDetected === true),
  };
  if (grader && typeof grader.gradeTraceId === 'string' && grader.gradeTraceId) {
    out.gradeTraceId = grader.gradeTraceId;
  }
  if (grader && typeof grader.failureReason === 'string' && grader.failureReason) {
    out.failureReason = grader.failureReason;
  }
  if (grader && typeof grader.updatedAt === 'string' && grader.updatedAt) {
    out.updatedAt = grader.updatedAt;
  }
  return out;
}

function usageMeta(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  if (typeof raw.toolCalls === 'number' && Number.isFinite(raw.toolCalls)) {
    out.toolCalls = Math.max(0, Math.trunc(raw.toolCalls));
  }
  if (typeof raw.errors === 'number' && Number.isFinite(raw.errors)) {
    out.errors = Math.max(0, Math.trunc(raw.errors));
  }
  if (isPlainObject(raw.tokens)) {
    const tokens = {};
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'uncachedInputTokens', 'totalTokens']) {
      const n = Number(raw.tokens[key]);
      if (Number.isFinite(n) && n >= 0) tokens[key] = Math.trunc(n);
    }
    if (Object.keys(tokens).length) out.tokens = tokens;
  }
  return Object.keys(out).length ? out : null;
}

function approvalMeta(entry, index) {
  const out = { index };
  const fields = [
    ['requestId', 80], ['approvalTraceId', 80], ['kind', 32], ['status', 32],
    ['scope', 32], ['decisionScope', 32], ['autoApproveReason', 120],
    ['host', 200], ['codeSha256', 64], ['network', 32], ['reason', 300],
    ['createdAt', 40], ['decidedAt', 40],
  ];
  for (const [key, max] of fields) {
    const value = entry[key];
    if (typeof value === 'string' && value) out[key] = value.slice(0, max);
  }
  if (entry.autoApproved === true) out.autoApproved = true;
  return out;
}

/**
 * Turn a stored receipt into the ordered, minimal event list. Only fields
 * that are actually persisted in the receipt are included, so the proof can
 * always be recomputed from receipts.json alone (plus the stored grader
 * summary that the gateway writes back into the receipt when grading ends).
 * The grader entry is always present; a receipt without a finished grade is
 * explicitly attested as `{ graded:false, verdict:'ungraded' }`.
 */
export function buildChainEvents(receipt) {
  const r = isPlainObject(receipt) ? receipt : {};
  const events = [];
  events.push({
    kind: 'request',
    meta: {
      receiptId: typeof r.id === 'string' ? r.id : '',
      traceId: typeof (r.traceId || r.receiptTraceId) === 'string' ? (r.traceId || r.receiptTraceId) : '',
      taskId: typeof r.taskId === 'string' ? r.taskId : '',
      conversationId: typeof r.conversationId === 'string' ? r.conversationId : '',
      prompt: typeof r.prompt === 'string' ? r.prompt : '',
      createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
    },
  });
  const steps = Array.isArray(r.steps) ? r.steps : [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!isPlainObject(step)) continue;
    const meta = {
      index: i,
      tool: typeof step.tool === 'string' ? step.tool : '',
      status: typeof step.status === 'string' ? step.status : '',
    };
    if (typeof step.detail === 'string' && step.detail) meta.detail = step.detail;
    events.push({ kind: 'step', meta });
  }
  const approvals = Array.isArray(r.approvals) ? r.approvals : [];
  for (let i = 0; i < approvals.length; i += 1) {
    const approval = approvals[i];
    if (!isPlainObject(approval)) continue;
    events.push({ kind: 'approval', meta: approvalMeta(approval, i) });
  }
  const sources = [];
  if (Array.isArray(r.sources)) {
    for (const source of r.sources) {
      if (!isPlainObject(source)) continue;
      const item = { url: typeof source.url === 'string' ? source.url : '' };
      if (typeof source.title === 'string' && source.title) item.title = source.title;
      sources.push(item);
    }
  }
  events.push({ kind: 'sources', meta: { sources } });
  const answer = {
    status: typeof r.status === 'string' ? r.status : '',
    finalText: typeof r.finalText === 'string' ? r.finalText : '',
    partial: r.partial === true,
    diagnosis: r.diagnosis === undefined ? null : (r.diagnosis === null ? null : r.diagnosis),
  };
  if (typeof r.error === 'string' && r.error) answer.error = r.error;
  events.push({ kind: 'answer', meta: answer });
  const usage = usageMeta(r.usage);
  if (usage) events.push({ kind: 'usage', meta: { usage } });
  events.push({ kind: 'grader', meta: sanitizeGraderMeta(r.grader) });
  return events;
}

/**
 * Build the full hash chain for one receipt.
 * @returns {{chain:Array<object>, rootHash:string, events:number}}
 */
export function buildReceiptChain(receipt) {
  const events = buildChainEvents(receipt);
  const chain = [];
  let prevHash = GENESIS_HASH;
  for (let seq = 0; seq < events.length; seq += 1) {
    const { kind, meta } = events[seq];
    const hash = computeEntryHash(prevHash, seq, kind, meta);
    chain.push({ seq, kind, prevHash, hash, meta });
    prevHash = hash;
  }
  return { chain, rootHash: prevHash, events: events.length };
}

/**
 * Recompute and validate a chain. Returns { valid, rootHash?, reason?, index? }.
 * The verifier never trusts entry.hashes: every hash is recomputed.
 */
export function verifyChain(chain) {
  if (!Array.isArray(chain) || chain.length === 0) {
    return { valid: false, reason: 'CHAIN_EMPTY' };
  }
  if (chain.length > MAX_CHAIN_ENTRIES) {
    return { valid: false, reason: 'CHAIN_TOO_LONG' };
  }
  let prevHash = GENESIS_HASH;
  for (let seq = 0; seq < chain.length; seq += 1) {
    const entry = chain[seq];
    if (!isPlainObject(entry)) return { valid: false, reason: 'ENTRY_INVALID', index: seq };
    if (entry.seq !== seq) return { valid: false, reason: 'SEQ_MISMATCH', index: seq };
    if (typeof entry.kind !== 'string' || !CHAIN_KINDS.includes(entry.kind)) {
      return { valid: false, reason: 'KIND_INVALID', index: seq };
    }
    if (entry.prevHash !== prevHash) return { valid: false, reason: 'PREV_HASH_MISMATCH', index: seq };
    if (!isPlainObject(entry.meta)) return { valid: false, reason: 'META_INVALID', index: seq };
    if (typeof entry.hash !== 'string' || !/^[0-9a-f]{64}$/.test(entry.hash)) {
      return { valid: false, reason: 'ENTRY_HASH_INVALID', index: seq };
    }
    let expected;
    try {
      expected = computeEntryHash(prevHash, seq, entry.kind, entry.meta);
    } catch {
      return { valid: false, reason: 'UNHASHABLE_META', index: seq };
    }
    if (entry.hash !== expected) return { valid: false, reason: 'ENTRY_HASH_MISMATCH', index: seq };
    prevHash = expected;
  }
  return { valid: true, rootHash: prevHash, reason: 'ok' };
}
