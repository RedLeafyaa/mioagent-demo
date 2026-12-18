// v51-feedback: tests for mirror-gateway/feedback/store.js
// Zero deps; run with: node tests/v51-feedback-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'v51-feedback-'));
process.env.MIRROR_DATA_DIR = TMP;

const { FeedbackStore } = await import(pathToFileURL(path.join(ROOT, 'mirror-gateway/feedback/store.js')).href);
const store = new FeedbackStore();
const STORE_FILE = path.join(TMP, 'feedback.json');

const A = { tenantId: 'tenant-a', userId: 'alice' };
const B = { tenantId: 'tenant-a', userId: 'bob' };
const C = { tenantId: 'tenant-b', userId: 'alice' };

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

check('add up/down, overwrite same messageId keeps single entry', () => {
  const r1 = store.add(A, { messageId: 'm1', conversationId: 'c1', taskId: 't1', rating: 'down', excerpt: '来源不可信，没有引用', comment: '请给链接' });
  assert.equal(r1.ok, true);
  assert.equal(r1.created, true);
  assert.match(r1.feedback.id, /^[A-Za-z0-9_-]{1,64}$/);
  const firstId = r1.feedback.id;
  const r2 = store.add(A, { messageId: 'm2', rating: 'up', excerpt: '不错' });
  assert.equal(r2.ok, true);
  const r3 = store.add(A, { messageId: 'm1', conversationId: 'c1', taskId: 't1', rating: 'up', excerpt: '改主意了', comment: '' });
  assert.equal(r3.ok, true);
  assert.equal(r3.created, false);
  assert.equal(r3.feedback.id, firstId, 'id stable across overwrite');
  const list = store.list(A, { limit: 100 });
  assert.equal(list.length, 2, 'overwrite does not grow list');
  const m1 = list.find((x) => x.messageId === 'm1');
  assert.equal(m1.rating, 'up');
  assert.equal(m1.excerpt, '改主意了');
  assert.equal(m1.comment, '');
});

check('add overwrite down->down updates rating record but not count', () => {
  const before = store.list(A, { limit: 100 }).length;
  const r = store.add(A, { messageId: 'm2', rating: 'down', excerpt: '有事实错误', comment: '错' });
  assert.equal(r.ok, true);
  assert.equal(r.created, false);
  assert.equal(store.list(A, { limit: 100 }).length, before);
  assert.equal(store.stats(A).down, 1, 'm1 is up, only m2 is down');
  assert.equal(store.list(A, { limit: 100 }).find((x) => x.messageId === 'm2').excerpt, '有事实错误');
  const restored = store.add(A, { messageId: 'm2', rating: 'up', excerpt: '不错' });
  assert.equal(restored.ok, true);
  assert.equal(store.stats(A).down, 0);
  assert.equal(store.add(A, { messageId: 'm1', rating: 'down', excerpt: '来源不可信，没有引用' }).created, false);
  assert.equal(store.stats(A).down, 1);
});

check('validation rejects missing messageId / invalid rating', () => {
  assert.equal(store.add(A, { messageId: '', rating: 'up' }).ok, false);
  assert.equal(store.add(A, { messageId: 'x', rating: 'meh' }).ok, false);
  assert.equal(store.add(A, { messageId: 'x' }).ok, false);
  // failed adds must not write anything
  assert.equal(store.list(A, { limit: 100 }).some((x) => x.messageId === 'x'), false);
});

check('list newest-first and honors limit', () => {
  store.add(A, { messageId: 'm3', rating: 'up', excerpt: 'a' });
  store.add(A, { messageId: 'm4', rating: 'up', excerpt: 'b' });
  const all = store.list(A, { limit: 100 });
  assert.equal(all[0].messageId, 'm4');
  const two = store.list(A, { limit: 2 });
  assert.equal(two.length, 2);
  assert.deepEqual(two.map((x) => x.messageId), ['m4', 'm3']);
  assert.equal(store.list(A, { limit: 1 }).length, 1);
  // defaults and bad limits do not throw
  assert.ok(store.list(A).length >= 2);
  assert.ok(store.list(A, { limit: -1 }).length >= 2);
  assert.ok(store.list(A, { limit: 100000 }).length <= 500);
  // returns copies, not internal refs
  two[0].rating = 'HACKED';
  assert.notEqual(store.list(A, { limit: 1 })[0].rating, 'HACKED');
});

check('stats counts up/down and returns at most 10 recent down excerpts', () => {
  const S = { tenantId: 'tenant-a', userId: 'stats' };
  for (let i = 0; i < 3; i += 1) {
    store.add(S, { messageId: `up${i}`, rating: 'up', excerpt: 'good' });
  }
  for (let i = 0; i < 12; i += 1) {
    store.add(S, { messageId: `down${i}`, rating: 'down', excerpt: `excerpt-${i}-事实错误`, comment: `comment-${i}` });
  }
  const s = store.stats(S);
  assert.equal(s.up, 3);
  assert.equal(s.down, 12);
  assert.equal(s.total, 15);
  assert.equal(s.recentDown.length, 10);
  assert.equal(s.recentDown[0].messageId, 'down11', 'newest first');
  assert.equal(s.recentDown[9].messageId, 'down2');
  assert.match(s.recentDown[0].excerpt, /excerpt-11/);
  assert.ok(s.recentDown[0].comment.includes('comment-11'));
  for (const d of s.recentDown) assert.ok(d.excerpt.length <= 120);
  const empty = store.stats(B);
  assert.deepEqual(empty, { up: 0, down: 0, total: 0, recentDown: [] });
});

check('tenant+user isolation via `${tenant}\\0${user}` keys', () => {
  const SA = { tenantId: 'tenant-iso', userId: 'alice' };
  const SB = { tenantId: 'tenant-iso', userId: 'bob' };
  const SC = { tenantId: 'tenant-other', userId: 'alice' };
  store.add(SA, { messageId: 'iso1', rating: 'down', excerpt: '来源不可信' });
  assert.equal(store.list(SA, { limit: 100 }).length, 1);
  assert.equal(store.list(SB, { limit: 100 }).length, 0);
  assert.equal(store.list(SC, { limit: 100 }).length, 0);
  assert.equal(store.stats(SB).down, 0);
  assert.equal(store.preferenceHints(SB), '', 'no cross-user hints');
  store.add(SB, { messageId: 'iso1', rating: 'up', excerpt: 'fine' });
  assert.equal(store.list(SA, { limit: 100 })[0].rating, 'down', 'same messageId in another user is independent');
  store.add(SC, { messageId: 'iso1', rating: 'up', excerpt: 'fine' });
  assert.equal(store.list(SA, { limit: 100 })[0].rating, 'down');
  // remove in one user must not touch another
  assert.equal(store.remove(SB, store.list(SB, { limit: 100 })[0].id).ok, true);
  assert.equal(store.list(SA, { limit: 100 }).length, 1);
  const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  assert.ok(Object.prototype.hasOwnProperty.call(raw.users, 'tenant-iso\u0000alice'));
  assert.ok(Object.prototype.hasOwnProperty.call(raw.users, 'tenant-iso\u0000bob'));
  assert.ok(Object.prototype.hasOwnProperty.call(raw.users, 'tenant-other\u0000alice'));
});

check('remove by id and NOT_FOUND', () => {
  const target = store.list(A, { limit: 100 }).find((x) => x.messageId === 'm3');
  assert.ok(target);
  const r = store.remove(A, target.id);
  assert.equal(r.ok, true);
  assert.equal(store.list(A, { limit: 100 }).some((x) => x.id === target.id), false);
  const nope = store.remove(A, 'does-not-exist');
  assert.equal(nope.ok, false);
  assert.equal(nope.error, 'NOT_FOUND');
  assert.equal(store.remove(A, '').ok, false);
});

check('per-user cap 500 drops oldest', () => {
  const CAP = { tenantId: 'tenant-cap', userId: 'carol' };
  for (let i = 0; i < 505; i += 1) {
    const r = store.add(CAP, { messageId: `cap-${i}`, rating: 'up', excerpt: `e${i}` });
    assert.equal(r.ok, true);
  }
  const list = store.list(CAP, { limit: 1000 });
  assert.equal(list.length, 500);
  assert.equal(list[0].messageId, 'cap-504');
  assert.equal(list[499].messageId, 'cap-5', 'oldest 5 evicted');
  const ids = new Set(list.map((x) => x.messageId));
  for (let i = 0; i < 5; i += 1) assert.equal(ids.has(`cap-${i}`), false);
  assert.equal(store.stats(CAP).up, 500);
});

check('preferenceHints: empty without downs, non-empty with downs', () => {
  const H = { tenantId: 'tenant-h', userId: 'dave' };
  assert.equal(store.preferenceHints(H), '', 'no data -> empty string');
  store.add(H, { messageId: 'h-up', rating: 'up', excerpt: '来源不可信' });
  assert.equal(store.preferenceHints(H), '', 'up-only -> empty string');
  store.add(H, { messageId: 'h-d1', rating: 'down', excerpt: '来源不可信，没有引用链接' });
  const text = store.preferenceHints(H);
  assert.ok(text.length > 0);
  assert.ok(text.includes('来源'), 'maps source keyword to rule');
  assert.ok(text.includes('偏好'), 'includes preference framing');
  assert.ok(text.includes('点踩'), 'mentions down-vote');
});

check('preferenceHints ranks repeated rules and stays bounded', () => {
  const H = { tenantId: 'tenant-h2', userId: 'erin' };
  store.add(H, { messageId: 'd1', rating: 'down', excerpt: '太长，太啰嗦了' });
  store.add(H, { messageId: 'd2', rating: 'down', excerpt: '答案太长了' });
  store.add(H, { messageId: 'd3', rating: 'down', excerpt: '没有按要求回答，忽略了限定条件' });
  store.add(H, { messageId: 'd4', rating: 'down', excerpt: '事实错误，纯属编造' });
  store.add(H, { messageId: 'd5', rating: 'down', excerpt: '太慢，等太久' });
  store.add(H, { messageId: 'd6', rating: 'down', excerpt: '来源不可信' });
  store.add(H, { messageId: 'd7', rating: 'down', excerpt: '这种回答完全没用' });
  const text = store.preferenceHints(H);
  assert.ok(text.length > 0 && text.length <= 600, 'bounded length');
  assert.ok(text.includes('先给结论'), 'too_long rule present');
  assert.ok(text.includes('先逐条核对'), 'not_following rule present');
  const lines = text.split('\n').filter((l) => l.startsWith('- '));
  assert.ok(lines.length <= 6);
  assert.ok(lines.length >= 2);
  assert.ok(text.includes('2 次'), 'repeated rule reports count');
});

check('preferenceHints handles unmatched excerpt, sanitizes newlines, caps length', () => {
  const H = { tenantId: 'tenant-h3', userId: 'frank' };
  store.add(H, { messageId: 'u1', rating: 'down', excerpt: 'line1\nline2\tline3' });
  const text = store.preferenceHints(H);
  assert.ok(text.length > 0, 'generic fallback when no keyword matches');
  assert.equal(text.includes('line1\nline2'), false, 'newlines removed from injected text');
  assert.ok(text.includes('line1 line2'));
  // a long comment cannot blow the 600-char budget
  store.add(H, { messageId: 'u2', rating: 'down', excerpt: 'x'.repeat(400), comment: 'y'.repeat(500) });
  assert.ok(store.preferenceHints(H).length <= 600);
});

check('persistence: atomic write, no tmp leftovers, fields sanitized/capped', () => {
  const P = { tenantId: 'tenant-p', userId: 'grace' };
  store.add(P, {
    messageId: `  ${'m'.repeat(300)}  `,
    conversationId: 'c'.repeat(400),
    taskId: 't'.repeat(400),
    rating: 'down',
    excerpt: '  a\nb\tc  ' + 'x'.repeat(1000),
    comment: 'y'.repeat(1000),
  });
  const e = store.list(P, { limit: 100 })[0];
  assert.ok(e.messageId.length <= 200);
  assert.ok(e.conversationId.length <= 200);
  assert.ok(e.taskId.length <= 200);
  assert.ok(e.excerpt.length <= 500);
  assert.ok(!e.excerpt.includes('\n') && !e.excerpt.includes('\t'));
  assert.ok(e.comment.length <= 500);
  const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  assert.equal(raw.version, 1);
  assert.ok(raw.users['tenant-p\u0000grace'].length === 1);
  const leftovers = fs.readdirSync(TMP).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'no temp files left behind');
  // corrupt file fallback does not crash
  fs.writeFileSync(STORE_FILE, '{not json', 'utf8');
  assert.deepEqual(store.list(P, { limit: 100 }), []);
  assert.equal(store.preferenceHints(P), '');
  // and the store recovers by rewriting a valid file
  assert.equal(store.add(P, { messageId: 'after-corrupt', rating: 'up', excerpt: 'ok' }).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')).version, 1);
});

check('file mode is restrictive (0600) on POSIX', () => {
  if (process.platform === 'win32') return;
  assert.equal(fs.statSync(STORE_FILE).mode & 0o777, 0o600);
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
if (process.exitCode) process.exit(process.exitCode);
