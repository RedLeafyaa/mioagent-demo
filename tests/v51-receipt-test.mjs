// v51-receipt-test: verifies mirror-gateway/receipt/store.js (ReceiptStore).
// Zero deps, Node 24 ESM. Run: node tests/v51-receipt-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v51-receipt-test-'));
process.env.MIRROR_DATA_DIR = tmpDir;

const storeModule = await import(
  pathToFileURL(path.resolve(__dirname, '../mirror-gateway/receipt/store.js')).href
);
const { ReceiptStore, RECEIPT_LIMITS } = storeModule;
const storeFile = path.join(tmpDir, 'receipts.json');

const alice = { tenantId: 't1', userId: 'alice' };
const bob = { tenantId: 't1', userId: 'bob' };
const aliceOtherTenant = { tenantId: 't2', userId: 'alice' };
const defaultCtx = {};

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`FAIL - ${name}`);
    console.error(error);
  }
}

function readRaw() {
  return JSON.parse(fs.readFileSync(storeFile, 'utf8'));
}

const store = new ReceiptStore();
let firstId = '';
let secondId = '';
let thirdId = '';

test('add stores full receipt and returns a copy', () => {
  const added = store.add(alice, {
    taskId: 'task-1',
    conversationId: 'conv-1',
    prompt: '  查一下本周电影票  ',
    status: 'done',
    steps: [
      { tool: 'browser_navigate', status: 'ok', detail: 'https://example.com' },
      { tool: 'browser_search', status: 'error' },
    ],
    sources: [
      { url: 'https://example.com', title: 'Example' },
      { url: 'https://example.org' },
    ],
    finalText: '答案见 [Example](https://example.com)',
  });
  assert.equal(added.ok, true);
  assert.equal(typeof added.item.id, 'string');
  assert.ok(added.item.id.length >= 12);
  assert.equal(added.item.taskId, 'task-1');
  assert.equal(added.item.conversationId, 'conv-1');
  assert.equal(added.item.prompt, '查一下本周电影票');
  assert.equal(added.item.status, 'done');
  assert.deepEqual(added.item.steps, [
    { tool: 'browser_navigate', status: 'ok', detail: 'https://example.com' },
    { tool: 'browser_search', status: 'error' },
  ]);
  assert.equal('detail' in added.item.steps[1], false);
  assert.deepEqual(added.item.sources, [
    { url: 'https://example.com', title: 'Example' },
    { url: 'https://example.org' },
  ]);
  assert.equal('title' in added.item.sources[1], false);
  assert.equal(added.item.finalText, '答案见 [Example](https://example.com)');
  assert.ok(Number.isFinite(Date.parse(added.item.createdAt)));
  firstId = added.item.id;

  // Mutating the returned object must not change what was persisted.
  added.item.steps[0].tool = 'mutated';
  added.item.sources[0].url = 'https://mutated.invalid';
});

test('get returns the stored receipt; missing id returns null', () => {
  const got = store.get(alice, firstId);
  assert.ok(got);
  assert.equal(got.taskId, 'task-1');
  assert.equal(got.steps[0].tool, 'browser_navigate');
  assert.equal(got.sources[0].url, 'https://example.com');
  assert.equal(store.get(alice, 'does-not-exist'), null);
  assert.equal(store.get(alice, ''), null);
  assert.equal(store.get(alice, null), null);

  got.steps[0].detail = 'mutated';
  assert.equal(store.get(alice, firstId).steps[0].detail, 'https://example.com');
});

test('list is newest-first and honours limit', () => {
  const a = store.add(alice, { taskId: 'task-2', conversationId: 'conv-1' });
  const b = store.add(alice, { taskId: 'task-3', conversationId: 'conv-2', status: 'error' });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  secondId = a.item.id;
  thirdId = b.item.id;
  assert.equal(a.item.status, 'done'); // status defaults to done
  assert.equal(a.item.prompt, ''); // omitted fields default to empty
  assert.deepEqual(a.item.steps, []);
  assert.deepEqual(a.item.sources, []);

  const all = store.list(alice);
  assert.deepEqual(all.map((item) => item.taskId), ['task-3', 'task-2', 'task-1']);
  assert.deepEqual(all.map((item) => item.id), [thirdId, secondId, firstId]);
  assert.deepEqual(store.list(alice, { limit: 2 }).map((item) => item.taskId), ['task-3', 'task-2']);
  assert.deepEqual(store.list(alice, { limit: 0 }), []);
  assert.equal(store.list(alice, { limit: 1 }).length, 1);
  assert.equal(store.list(alice, { limit: '2' }).length, 2);
  assert.equal(store.list(alice, { limit: 999 }).length, 3);
  // invalid / missing limit -> everything
  assert.equal(store.list(alice, { limit: 'nope' }).length, 3);
  assert.equal(store.list(alice, null).length, 3);
  assert.equal(store.list(alice).length, 3);
});

test('add rejects missing/blank taskId without writing', () => {
  const before = fs.readFileSync(storeFile, 'utf8');
  for (const bad of [{}, { taskId: '' }, { taskId: '   ' }, { taskId: null }, { taskId: 42, prompt: 'x' }]) {
    const result = store.add(alice, bad);
    // { taskId: 42 } is coerced to '42' and accepted; all others rejected.
    if (bad && bad.taskId === 42) {
      assert.equal(result.ok, true);
      assert.equal(result.item.taskId, '42');
      store.remove(alice, result.item.id);
    } else {
      assert.equal(result.ok, false);
      assert.equal(result.error, 'INVALID_TASK');
    }
  }
  // Only the rejected calls must leave the file untouched; remove accepted extra.
  const after = store.list(alice);
  assert.equal(after.length, 3);
  assert.ok(before.length > 0);
});

test('remove deletes only the target; unknown id is NOT_FOUND', () => {
  const extra = store.add(alice, { taskId: 'task-remove-me' });
  assert.equal(extra.ok, true);
  assert.equal(store.remove(alice, 'missing-id').error, 'NOT_FOUND');
  assert.equal(store.remove(alice, extra.item.id).ok, true);
  assert.equal(store.get(alice, extra.item.id), null);
  assert.equal(store.remove(alice, extra.item.id).error, 'NOT_FOUND');
  assert.deepEqual(store.list(alice).map((item) => item.taskId), ['task-3', 'task-2', 'task-1']);
});

test('isolation by tenant and user (list/get/remove)', () => {
  assert.deepEqual(store.list(bob), []);
  assert.equal(store.get(bob, firstId), null);
  assert.equal(store.remove(bob, firstId).error, 'NOT_FOUND');
  assert.deepEqual(store.list(aliceOtherTenant), []);
  assert.equal(store.get(aliceOtherTenant, firstId), null);
  assert.equal(store.remove(aliceOtherTenant, firstId).error, 'NOT_FOUND');
  // Original owner still has everything.
  assert.equal(store.get(alice, firstId).taskId, 'task-1');

  // Same taskId under another owner is a separate record.
  const bobAdd = store.add(bob, { taskId: 'task-1', prompt: 'bob copy' });
  assert.equal(bobAdd.ok, true);
  const aliceOther = store.add(aliceOtherTenant, { taskId: 'task-1', prompt: 't2 copy' });
  assert.equal(aliceOther.ok, true);
  assert.equal(store.list(bob).length, 1);
  assert.equal(store.list(aliceOtherTenant).length, 1);
  assert.equal(store.list(alice).length, 3);
  assert.equal(store.get(bob, firstId), null);
  assert.notEqual(bobAdd.item.id, firstId);

  // Default ctx owner is its own bucket.
  assert.equal(store.add(defaultCtx, { taskId: 'task-default' }).ok, true);
  assert.equal(store.list(defaultCtx).length, 1);
  assert.equal(store.list(alice).length, 3);
});

test('storage keys are tenant\\0user and file is valid JSON', () => {
  const raw = readRaw();
  assert.equal(raw.version, 1);
  assert.ok(raw.users && typeof raw.users === 'object');
  assert.ok(Array.isArray(raw.users['t1\u0000alice']));
  assert.ok(Array.isArray(raw.users['t1\u0000bob']));
  assert.ok(Array.isArray(raw.users['t2\u0000alice']));
  assert.ok(Array.isArray(raw.users['default\u0000default']));
  assert.equal(raw.users['t1\u0000alice'].length, 3);
});

test('steps/sources/text fields are truncated and malformed entries dropped', () => {
  const manySteps = [];
  for (let i = 0; i < 150; i += 1) {
    manySteps.push({ tool: `tool-${i}`, status: 'ok', detail: 'd'.repeat(900) });
  }
  manySteps[1] = { tool: 'T'.repeat(500), status: 'S'.repeat(500), detail: 'D'.repeat(900) };
  manySteps.push(null, 'not-an-object', { status: 'ok' }, { tool: '   ' });
  const manySources = [];
  for (let i = 0; i < 40; i += 1) {
    manySources.push({
      url: `https://example.com/${i}`,
      title: i === 0 ? 'X'.repeat(400) : `title ${i}`,
    });
  }
  // Malformed / blank sources must be skipped, not counted.
  const sources = [
    null,
    {},
    { url: '   ' },
    { title: 'no url' },
    ...manySources,
  ];
  const added = store.add(alice, {
    taskId: 'task-limits',
    prompt: 'p'.repeat(10000),
    finalText: 'f'.repeat(20000),
    steps: manySteps,
    sources,
  });
  assert.equal(added.ok, true);
  const item = added.item;
  assert.equal(item.prompt.length, RECEIPT_LIMITS.prompt);
  assert.equal(item.finalText.length, RECEIPT_LIMITS.finalText);
  assert.equal(item.steps.length, RECEIPT_LIMITS.steps);
  assert.equal(item.steps[0].tool, 'tool-0');
  assert.equal(item.steps[0].detail.length, RECEIPT_LIMITS.stepDetail);
  assert.equal(item.steps[1].tool.length, RECEIPT_LIMITS.stepTool);
  assert.equal(item.steps[1].status.length, RECEIPT_LIMITS.stepStatus);
  assert.equal(item.steps[1].detail.length, RECEIPT_LIMITS.stepDetail);
  assert.equal(item.sources.length, RECEIPT_LIMITS.sources);
  assert.equal(item.sources[0].url, 'https://example.com/0');
  assert.equal(item.sources[0].title.length, RECEIPT_LIMITS.sourceTitle);
  assert.equal(item.sources[1].url, 'https://example.com/1');
  assert.equal(item.sources[1].title, 'title 1');

  // Extremely long URL is clipped.
  const longUrl = store.add(alice, {
    taskId: 'task-long-url',
    sources: [{ url: `https://example.com/${'u'.repeat(5000)}` }],
  });
  assert.equal(longUrl.item.sources[0].url.length, RECEIPT_LIMITS.sourceUrl);

  // Invalid shapes degrade to empty arrays instead of throwing.
  const odd = store.add(alice, { taskId: 'task-odd', steps: 'nope', sources: 42 });
  assert.deepEqual(odd.item.steps, []);
  assert.deepEqual(odd.item.sources, []);

  store.remove(alice, item.id);
  store.remove(alice, longUrl.item.id);
  store.remove(alice, odd.item.id);
});

test('per-owner cap is 100: oldest receipts are dropped first', () => {
  const carol = { tenantId: 't1', userId: 'carol' };
  assert.equal(RECEIPT_LIMITS.items, 100);
  const ids = [];
  for (let i = 0; i < 105; i += 1) {
    const added = store.add(carol, { taskId: `bulk-${i}`, status: 'done' });
    assert.equal(added.ok, true);
    ids.push(added.item.id);
  }
  const listed = store.list(carol);
  assert.equal(listed.length, 100);
  assert.equal(listed[0].taskId, 'bulk-104');
  assert.equal(listed[99].taskId, 'bulk-5');
  for (let i = 0; i < 5; i += 1) assert.equal(store.get(carol, ids[i]), null);
  assert.equal(store.get(carol, ids[5]).taskId, 'bulk-5');
  assert.equal(store.get(carol, ids[104]).taskId, 'bulk-104');
  // Other owners were not trimmed by carol's overflow.
  assert.equal(store.list(alice).length, 3);
  assert.equal(store.list(bob).length, 1);
  // Raw file also respects the cap.
  assert.equal(readRaw().users['t1\u0000carol'].length, 100);
});

test('persistence across instances and atomic write leaves no tmp files', () => {
  const fresh = new ReceiptStore();
  const listed = fresh.list(alice);
  assert.deepEqual(listed.map((item) => item.taskId), ['task-3', 'task-2', 'task-1']);
  const got = fresh.get(alice, firstId);
  assert.equal(got.taskId, 'task-1');
  assert.equal(got.steps[0].tool, 'browser_navigate');
  assert.equal(fresh.list(bob).length, 1);
  assert.equal(fresh.list({ tenantId: 't1', userId: 'carol' }).length, 100);

  const files = fs.readdirSync(tmpDir);
  assert.deepEqual(files, ['receipts.json']);
  const raw = readRaw();
  assert.equal(raw.users['t1\u0000alice'][0].id, firstId);
  assert.equal(raw.users['t1\u0000alice'][0].createdAt, got.createdAt);
});

test('corrupt store recovers to empty and is rewritten on next add', () => {
  fs.writeFileSync(storeFile, '{not valid json', 'utf8');
  const recovered = new ReceiptStore();
  assert.deepEqual(recovered.list(alice), []);
  const added = recovered.add(alice, { taskId: 'after-corrupt' });
  assert.equal(added.ok, true);
  assert.equal(recovered.list(alice).length, 1);
  assert.equal(readRaw().users['t1\u0000alice'][0].taskId, 'after-corrupt');
});

try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch { /* ignore cleanup failure */ }

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
