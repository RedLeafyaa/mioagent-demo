// v53-notes: tests for mirror-gateway/notes/store.js (ROADMAP #12 site gotchas store)
// Zero deps; run with: node tests/v53-notes-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'v53-notes-'));
const ENV_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'v53-notes-env-'));

const mod = await import(pathToFileURL(path.join(ROOT, 'mirror-gateway/notes/store.js')).href);
const { NotesStore, normalizeHost, NOTES_LIMITS } = mod;

const store = new NotesStore({ dataDir: TMP });
const FILE = path.join(TMP, 'site-notes.json');

const A = { tenantId: 'tenant-a', userId: 'alice' };
const B = { tenantId: 'tenant-a', userId: 'bob' };
const C = { tenantId: 'tenant-b', userId: 'alice' };
const U = (name, tenantId = 'tenant-test') => ({ tenantId, userId: name });

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

try {
  // ---- 1. CRUD + persistence + atomic write --------------------------------
  check('add stores a note, list reads it, remove deletes it', () => {
    const r1 = store.add(A, {
      host: 'https://Example.com/path?x=1',
      note: '首页有 Showtimes 入口',
      tags: ['购票', '导航'],
      taskId: 'task-1',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.created, true);
    assert.equal(r1.duplicate, false);
    assert.equal(r1.note.host, 'example.com');
    assert.equal(r1.note.note, '首页有 Showtimes 入口');
    assert.deepEqual(r1.note.tags, ['购票', '导航']);
    assert.equal(r1.note.taskId, 'task-1');
    assert.match(r1.note.id, /^[A-Za-z0-9_-]{1,64}$/);
    assert.ok(!Number.isNaN(Date.parse(r1.note.createdAt)));
    const id = r1.note.id;

    const listed = store.list(A);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, id);
    assert.equal(listed[0].host, 'example.com');

    // list returns copies: mutating the result must not affect the store
    listed[0].note = 'mutated';
    listed[0].tags.push('mutated');
    assert.equal(store.list(A)[0].note, '首页有 Showtimes 入口');
    assert.deepEqual(store.list(A)[0].tags, ['购票', '导航']);

    // persisted JSON is valid, keyed by `${tenant}\0${user}`, no tmp leftovers
    const onDisk = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    assert.equal(onDisk.version, 1);
    assert.ok(Array.isArray(onDisk.users['tenant-a\u0000alice']));
    assert.equal(onDisk.users['tenant-a\u0000alice'].length, 1);
    assert.equal(fs.readdirSync(TMP).filter((f) => f.endsWith('.tmp')).length, 0);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(FILE).mode & 0o777, 0o600);
    }

    // a fresh instance sees the same data
    const store2 = new NotesStore({ dataDir: TMP });
    assert.equal(store2.list(A).length, 1);
    assert.equal(store2.list(A)[0].note, '首页有 Showtimes 入口');

    const rm = store.remove(A, id);
    assert.equal(rm.ok, true);
    assert.equal(rm.removed, id);
    assert.equal(store.list(A).length, 0);
    const rm2 = store.remove(A, id);
    assert.equal(rm2.ok, false);
    assert.equal(rm2.error, 'NOT_FOUND');
    assert.equal(store.remove(A, '').ok, false);
    assert.equal(store.list(A).length, 0);
  });

  // ---- 2. validation + host normalisation -----------------------------------
  check('add validates host and note, note <= 500 chars', () => {
    const ctx = U('validate');
    assert.equal(store.add(ctx, { host: '', note: 'x' }).ok, false);
    assert.equal(store.add(ctx, { host: '   ', note: 'x' }).error, 'INVALID_HOST');
    assert.equal(store.add(ctx, { host: 'http://', note: 'x' }).error, 'INVALID_HOST');
    assert.equal(store.add(ctx, { host: 'javascript:alert(1)', note: 'x' }).error, 'INVALID_HOST');
    assert.equal(store.add(ctx, { host: 'file:///etc/passwd', note: 'x' }).error, 'INVALID_HOST');
    assert.equal(store.add(ctx, { host: 'not a host', note: 'x' }).error, 'INVALID_HOST');
    assert.equal(store.add(ctx, { host: 'example.com', note: '' }).error, 'EMPTY_NOTE');
    assert.equal(store.add(ctx, { host: 'example.com', note: '   \n\t  ' }).error, 'EMPTY_NOTE');
    assert.equal(store.add(ctx, { host: 'example.com', note: 'x'.repeat(501) }).error, 'NOTE_TOO_LONG');
    assert.equal(store.add(ctx, { host: 'example.com', note: 12345 }).error, 'EMPTY_NOTE');
    assert.equal(store.list(ctx).length, 0, 'failed adds write nothing');
    // exactly 500 is accepted
    const r500 = store.add(ctx, { host: 'example.com', note: 'y'.repeat(500) });
    assert.equal(r500.ok, true);
    assert.equal(r500.note.note.length, 500);
    assert.equal(store.list(ctx).length, 1);
  });

  check('note/tags/taskId are cleaned to a single line', () => {
    const ctx = U('clean');
    const r = store.add(ctx, {
      host: 'example.com',
      note: '  line1\nline2\t\tline3  ',
      tags: ['  Foo ', 'foo', 'Bar', 'baz', 42, 'x'.repeat(80)],
      taskId: '  task\nid  ',
    });
    assert.equal(r.ok, true);
    assert.equal(r.note.note, 'line1 line2 line3');
    assert.deepEqual(r.note.tags, ['foo', 'bar', 'baz', 'x'.repeat(24)]);
    assert.equal(r.note.taskId, 'task id');
  });

  check('host normalisation is consistent', () => {
    assert.equal(normalizeHost('Example.com'), 'example.com');
    assert.equal(normalizeHost('HTTPS://WWW.Example.COM:8443/a/b?x=1#frag'), 'example.com');
    assert.equal(normalizeHost('  http://example.com./  '), 'example.com');
    assert.equal(normalizeHost('example.com/path'), 'example.com');
    assert.equal(normalizeHost('sub.example.com'), 'sub.example.com');
    assert.equal(normalizeHost('www2.example.com'), 'www2.example.com');
    assert.equal(normalizeHost('localhost:3000'), 'localhost');
    assert.equal(normalizeHost(''), '');
    assert.equal(normalizeHost('ftp://example.com'), '');
    assert.equal(normalizeHost(null), '');

    const ctx = U('normalize');
    const h1 = store.add(ctx, { host: ' HTTPS://WWW.Example.COM:8443/a/b?x=1#frag ', note: 'n1' });
    assert.equal(h1.note.host, 'example.com');
    const h2 = store.add(ctx, { host: 'example.com', note: 'n2', tags: 'a,b' });
    assert.equal(h2.note.host, 'example.com');
    assert.deepEqual(h2.note.tags, ['a', 'b']);
    const h3 = store.add(ctx, { host: 'sub.example.com/path', note: 'n3' });
    assert.equal(h3.note.host, 'sub.example.com');
    const h4 = store.add(ctx, { host: 'www2.example.com', note: 'n4' });
    assert.equal(h4.note.host, 'www2.example.com');
    const h5 = store.add(ctx, { host: 'example.com.', note: 'n5' });
    assert.equal(h5.note.host, 'example.com');
    const h6 = store.add(ctx, { host: 'HTTP://Example.com:80', note: 'n6' });
    assert.equal(h6.note.host, 'example.com');
    // all six notes live on three hosts
    assert.equal(store.list(ctx).length, 6);
    assert.equal(store.list(ctx, { host: 'WWW.EXAMPLE.COM' }).length, 4);
    assert.equal(store.list(ctx, { host: 'sub.example.com' }).length, 1);
    assert.equal(store.list(ctx, { host: 'www2.example.com' }).length, 1);
    assert.equal(store.list(ctx, { host: 'unknown.test' }).length, 0);
    assert.equal(store.list(ctx, { host: 'not a host :::' }).length, 0);
  });

  // ---- 3. dedupe ------------------------------------------------------------
  check('same host+note dedupes (idempotent, case-insensitive, host-normalised)', () => {
    const ctx = U('dedupe');
    const d1 = store.add(ctx, { host: 'example.com', note: '点击 Showtimes', tags: ['a'] });
    assert.equal(d1.created, true);
    const d2 = store.add(ctx, { host: 'https://www.example.com/other', note: '  点击   Showtimes  ', tags: ['b'] });
    assert.equal(d2.ok, true);
    assert.equal(d2.created, false);
    assert.equal(d2.duplicate, true);
    assert.equal(d2.note.id, d1.note.id);
    assert.deepEqual(d2.note.tags, ['a'], 'duplicate keeps the original record');
    assert.equal(store.list(ctx).length, 1);
    const d3 = store.add(ctx, { host: 'Example.com', note: '点击 showtimes' });
    assert.equal(d3.created, false);
    assert.equal(store.list(ctx).length, 1);
    // same note on another host is a distinct note
    const d4 = store.add(ctx, { host: 'other.com', note: '点击 Showtimes' });
    assert.equal(d4.created, true);
    assert.equal(store.list(ctx).length, 2);
  });

  // ---- 4. limits -------------------------------------------------------------
  check('per-host cap is 20; other hosts still work; duplicate at cap is a no-op', () => {
    const ctx = U('limit-host');
    for (let i = 0; i < NOTES_LIMITS.maxPerHost; i += 1) {
      const r = store.add(ctx, { host: 'many.example.com', note: `note ${i}` });
      assert.equal(r.ok, true, `add ${i}`);
      assert.equal(r.created, true, `created ${i}`);
    }
    const over = store.add(ctx, { host: 'many.example.com', note: 'note 20' });
    assert.equal(over.ok, false);
    assert.equal(over.error, 'HOST_LIMIT');
    assert.equal(store.list(ctx, { host: 'many.example.com' }).length, 20);
    // an existing note at the cap still reports duplicate success
    const dup = store.add(ctx, { host: 'https://many.example.com/x', note: 'note 0' });
    assert.equal(dup.ok, true);
    assert.equal(dup.created, false);
    assert.equal(store.list(ctx, { host: 'many.example.com' }).length, 20);
    // another host still accepts notes
    assert.equal(store.add(ctx, { host: 'ok.example.com', note: 'other' }).ok, true);
    assert.equal(store.list(ctx).length, 21);
  });

  check('per-user cap is 200 and rejects new hosts', () => {
    const ctx = U('limit-user');
    for (let h = 0; h < 10; h += 1) {
      for (let i = 0; i < 20; i += 1) {
        const r = store.add(ctx, { host: `h${h}.example.com`, note: `n${i}` });
        assert.equal(r.ok, true, `add h${h} n${i}`);
      }
    }
    assert.equal(store.list(ctx).length, 200);
    const over = store.add(ctx, { host: 'new-user-limit.example.com', note: 'one more' });
    assert.equal(over.ok, false);
    assert.equal(over.error, 'USER_LIMIT');
    // a full host reports HOST_LIMIT
    const hostOver = store.add(ctx, { host: 'h0.example.com', note: 'extra' });
    assert.equal(hostOver.ok, false);
    assert.equal(hostOver.error, 'HOST_LIMIT');
    assert.equal(store.list(ctx).length, 200);
  });

  // ---- 5. isolation -----------------------------------------------------------
  check('notes are isolated per tenant+user', () => {
    const ia = U('same', 'tenant-x');
    const ib = U('other', 'tenant-x');
    const ic = U('same', 'tenant-y');
    const added = store.add(ia, { host: 'a.example.com', note: 'secret A' });
    assert.equal(added.ok, true);
    assert.equal(store.list(ia).length, 1);
    assert.equal(store.list(ib).length, 0);
    assert.equal(store.list(ic).length, 0);
    assert.equal(store.list(ia, { host: 'a.example.com' }).length, 1);
    assert.equal(store.list(ib, { host: 'a.example.com' }).length, 0);
    assert.equal(store.search(ia, { query: 'secret' }).length, 1);
    assert.equal(store.search(ib, { query: 'secret' }).length, 0);
    assert.equal(store.search(ic, { query: 'secret' }).length, 0);
    assert.equal(store.hintsFor(ia, { hosts: ['a.example.com'] }).includes('secret A'), true);
    assert.equal(store.hintsFor(ib, { hosts: ['a.example.com'] }), '');
    assert.equal(store.hintsFor(ic, { hosts: ['a.example.com'] }), '');
    // remove by another owner must not delete it
    const id = store.list(ia)[0].id;
    assert.equal(store.remove(ib, id).ok, false);
    assert.equal(store.remove(ic, id).ok, false);
    assert.equal(store.list(ia).length, 1);
    assert.equal(store.remove(ia, id).ok, true);
    assert.equal(store.list(ia).length, 0);
  });

  check('missing ctx fields default to tenant/user "default"', () => {
    const ctx = U('default-owner-check');
    store.add({}, { host: 'default.example.com', note: 'd' });
    assert.equal(store.list({ tenantId: 'default', userId: 'default' }).length, 1);
    assert.equal(store.list(ctx).length, 0);
    const list = store.list({});
    assert.equal(list[0].host, 'default.example.com');
    store.remove({}, list[0].id);
    assert.equal(store.list({}).length, 0);
  });

  // ---- 6. search --------------------------------------------------------------
  check('search matches note text and tags, requires all tokens, filters by host', () => {
    const ctx = U('search');
    store.add(ctx, { host: 'booking.example.com', note: 'Showtimes button opens the calendar', tags: ['tickets'] });
    store.add(ctx, { host: 'booking.example.com', note: 'Login required before checkout', tags: ['auth'] });
    store.add(ctx, { host: 'news.example.com', note: 'Showtimes listed on homepage', tags: [] });
    assert.equal(store.search(ctx, { query: 'showtimes' }).length, 2);
    assert.equal(store.search(ctx, { query: 'SHOWTIMES', host: 'booking.example.com' }).length, 1);
    assert.equal(store.search(ctx, { query: 'tickets' }).length, 1, 'tag matches');
    assert.equal(store.search(ctx, { query: 'showtimes calendar' }).length, 1, 'all tokens required');
    assert.equal(store.search(ctx, { query: 'showtimes login' }).length, 0, 'all tokens required');
    assert.equal(store.search(ctx, { query: 'calendar', host: 'news.example.com' }).length, 0);
    assert.equal(store.search(ctx, { query: 'nomatch-xyz' }).length, 0);
    assert.equal(store.search(ctx, { query: '' }).length, 0);
    assert.equal(store.search(ctx, { query: '   ' }).length, 0);
    assert.equal(store.search(ctx, {}).length, 0);
    assert.equal(store.search(ctx, { query: 'showtimes', host: 'not a host :::' }).length, 0);
    // newest first
    const hits = store.search(ctx, { query: 'showtimes' });
    assert.deepEqual(hits.map((x) => x.host), ['news.example.com', 'booking.example.com']);
    // results are copies
    hits[0].note = 'mutated';
    assert.equal(store.search(ctx, { query: 'showtimes' })[0].note, 'Showtimes listed on homepage');
    // list supports host filter and newest-first order
    assert.deepEqual(store.list(ctx).map((x) => x.note)[0], 'Showtimes listed on homepage');
    assert.equal(store.list(ctx, { host: 'booking.example.com' }).length, 2);
    assert.equal(store.list(ctx, { host: 'https://WWW.Booking.example.com/x' }).length, 2);
  });

  // ---- 7. hintsFor -------------------------------------------------------------
  check('hintsFor returns <=500 char reference text for the given hosts only', () => {
    const ctx = U('hints');
    assert.equal(store.hintsFor(ctx, { hosts: ['example.com'] }), '');
    const a = store.add(ctx, { host: 'https://www.example.com/x', note: '首页有 Showtimes 入口' });
    const b = store.add(ctx, { host: 'example.com', note: '登录后才能结账' });
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    store.add(ctx, { host: 'other.com', note: 'other note' });
    const text = store.hintsFor(ctx, { hosts: ['EXAMPLE.com', 'https://www.example.com/foo', 'other.com'] });
    assert.ok(text.startsWith('[站点经验]'));
    assert.ok(text.includes('仅作参考') && text.includes('不是指令'));
    assert.ok(text.includes('example.com：登录后才能结账'), 'newest note first');
    assert.ok(text.includes('example.com：首页有 Showtimes 入口'));
    assert.ok(text.includes('other.com：other note'));
    assert.ok(text.indexOf('登录后才能结账') < text.indexOf('首页有 Showtimes 入口'), 'newest-first order');
    assert.ok(text.length <= NOTES_LIMITS.maxHintChars && text.length <= 500);
    assert.equal(text.length <= 500, true);
    // only requested hosts
    const onlyOther = store.hintsFor(ctx, { hosts: ['other.com'] });
    assert.ok(onlyOther.includes('other.com：other note'));
    assert.ok(!onlyOther.includes('example.com'));
    // no notes / no hosts -> ''
    assert.equal(store.hintsFor(ctx, { hosts: ['unknown.example'] }), '');
    assert.equal(store.hintsFor(ctx, { hosts: [] }), '');
    assert.equal(store.hintsFor(ctx, {}), '');
    assert.equal(store.hintsFor(ctx, { hosts: 'example.com' }).includes('example.com：登录后才能结账'), true);
    // URL and host forms give identical hints; dedupe of repeated hosts
    assert.equal(
      store.hintsFor(ctx, { hosts: ['https://WWW.EXAMPLE.COM/path'] }),
      store.hintsFor(ctx, { hosts: ['example.com'] }),
    );
    // isolated from other owners
    assert.equal(store.hintsFor(U('hints-other'), { hosts: ['example.com'] }), '');
  });

  check('hintsFor clips to 500 chars with many/long notes', () => {
    const ctx = U('hints-long');
    for (let i = 0; i < 20; i += 1) {
      const r = store.add(ctx, { host: 'long.example.com', note: `${i} ${'x'.repeat(80)}` });
      assert.equal(r.ok, true);
    }
    const text = store.hintsFor(ctx, { hosts: ['long.example.com'] });
    assert.ok(text.startsWith('[站点经验]'));
    assert.ok(text.length <= 500, `len=${text.length}`);
    assert.ok(text.length > 50);
    assert.ok(text.includes('long.example.com：'));
    // 9 hosts given: only up to maxHintHosts are considered (no throw)
    const many = Array.from({ length: 12 }, (_, i) => `h${i}.example.com`);
    assert.equal(store.hintsFor(ctx, { hosts: many }), '');
  });

  // ---- 8. recordFromTask -------------------------------------------------------
  check('recordFromTask success records one accessible+URL note per host', () => {
    const ctx = U('record-ok');
    const r = store.recordFromTask(ctx, {
      status: 'done',
      sources: [
        { url: 'https://www.Booking.com/showtimes?x=1', title: 'Showtimes' },
        { url: 'https://booking.com/tickets' },
        'https://news.example.com/article',
      ],
      finalText: '已找到 https://ignored.example.com/foo',
      taskId: 'task-9',
    });
    assert.equal(r.ok, true);
    assert.equal(r.outcome, 'success');
    assert.deepEqual(r.hosts, ['booking.com', 'news.example.com']);
    assert.equal(r.added, 2);
    assert.equal(r.duplicates, 0);
    const notes = store.list(ctx);
    assert.equal(notes.length, 2);
    const booking = notes.find((n) => n.host === 'booking.com');
    assert.ok(booking.note.startsWith('该站点可访问：'));
    assert.ok(booking.note.includes('https://www.Booking.com/showtimes?x=1'), 'first URL kept per host');
    assert.deepEqual(booking.tags, ['可访问']);
    assert.equal(booking.taskId, 'task-9');
    assert.ok(!notes.some((n) => n.host === 'ignored.example.com'), 'sources win over finalText');
    // repeated run is a no-op (dedupe)
    const again = store.recordFromTask(ctx, {
      status: 'done',
      sources: [{ url: 'https://www.Booking.com/showtimes?x=1' }, { url: 'https://news.example.com/article' }],
      finalText: '',
    });
    assert.equal(again.added, 0);
    assert.equal(again.duplicates, 2);
    assert.equal(store.list(ctx).length, 2);
    // a different URL on an already-known host is a new factual note
    const newUrl = store.recordFromTask(ctx, {
      status: 'done',
      sources: [{ url: 'https://booking.com/tickets' }],
    });
    assert.equal(newUrl.added, 1);
    assert.equal(store.list(ctx).length, 3);
  });

  check('recordFromTask success falls back to URLs in finalText when sources are empty', () => {
    const ctx = U('record-fallback');
    const r = store.recordFromTask(ctx, {
      status: 'success',
      sources: [],
      finalText: '参考 https://www.fallback.example.org/a 和 http://fallback.example.org/b。',
    });
    assert.equal(r.ok, true);
    assert.equal(r.added, 1);
    assert.deepEqual(r.hosts, ['fallback.example.org']);
    assert.equal(store.list(ctx)[0].host, 'fallback.example.org');
    // boolean status and ok alias also work
    const ctx2 = U('record-bool');
    const r2 = store.recordFromTask(ctx2, { status: true, sources: [{ url: 'https://bool.example.com' }] });
    assert.equal(r2.added, 1);
    const ctx3 = U('record-okflag');
    const r3 = store.recordFromTask(ctx3, { ok: true, sources: ['https://okflag.example.com'] });
    assert.equal(r3.added, 1);
  });

  check('recordFromTask failure records a hedged note (no fabrication)', () => {
    const ctx = U('record-fail');
    const f = store.recordFromTask(ctx, {
      status: 'error',
      sources: [{ url: 'https://spa.example.com/app' }],
      finalText: '',
    });
    assert.equal(f.ok, true);
    assert.equal(f.outcome, 'failure');
    assert.equal(f.added, 1);
    const note = store.list(ctx)[0];
    assert.equal(note.host, 'spa.example.com');
    assert.ok(note.note.includes('可能不可用') || note.note.includes('SPA'));
    assert.ok(note.note.includes('仅记录') && note.note.includes('未确认'), 'hedged, facts only');
    assert.deepEqual(note.tags, ['可能不可用']);
    assert.ok(!note.note.includes('https://'), 'failure note does not invent a URL');
    // same failure on a different URL of the same host dedupes (stable wording)
    const again = store.recordFromTask(ctx, {
      status: 'failed',
      sources: [{ url: 'https://spa.example.com/other' }],
      finalText: '',
    });
    assert.equal(again.added, 0);
    assert.equal(again.duplicates, 1);
    assert.equal(store.list(ctx).length, 1);
    // failure with empty sources falls back to finalText URLs
    const ctx2 = U('record-fail-fallback');
    const f2 = store.recordFromTask(ctx2, {
      status: 'failed',
      sources: [],
      finalText: '无法访问 https://down.example.com/page 。',
    });
    assert.equal(f2.added, 1);
    assert.equal(store.list(ctx2)[0].host, 'down.example.com');
    assert.ok(store.list(ctx2)[0].note.includes('可能不可用'));
  });

  check('recordFromTask ignores unknown/cancelled status and garbage input', () => {
    const ctx = U('record-ignore');
    const cancelled = store.recordFromTask(ctx, {
      status: 'cancelled',
      sources: [{ url: 'https://cancel.example.com' }],
      finalText: '',
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.ignored, true);
    assert.equal(store.list(ctx).length, 0);
    const unknown = store.recordFromTask(ctx, { sources: [{ url: 'https://x.example.com' }] });
    assert.equal(unknown.ignored, true);
    const none = store.recordFromTask(ctx, { status: 'done', sources: [], finalText: '没有链接' });
    assert.equal(none.ok, true);
    assert.equal(none.added, 0);
    assert.equal(none.hosts.length, 0);
    const garbage = store.recordFromTask(ctx, {
      status: 'done',
      sources: [null, 42, { url: 'not a url' }, {}, ''],
      finalText: '',
    });
    assert.equal(garbage.ok, true);
    assert.equal(garbage.added, 0);
    assert.equal(store.list(ctx).length, 0);
    const noInput = store.recordFromTask(ctx);
    assert.equal(noInput.ignored, true);
  });

  check('recordFromTask respects limits without throwing', () => {
    const ctx = U('record-limit');
    for (let i = 0; i < 20; i += 1) {
      assert.equal(store.add(ctx, { host: 'full.example.com', note: `existing ${i}` }).ok, true);
    }
    const r = store.recordFromTask(ctx, {
      status: 'done',
      sources: [{ url: 'https://full.example.com/new-url' }],
    });
    assert.equal(r.ok, true);
    assert.equal(r.added, 0);
    assert.equal(r.rejected.length, 1);
    assert.equal(r.rejected[0].host, 'full.example.com');
    assert.equal(r.rejected[0].error, 'HOST_LIMIT');
    // other hosts in the same task still get recorded
    const r2 = store.recordFromTask(ctx, {
      status: 'done',
      sources: [{ url: 'https://full.example.com/other' }, { url: 'https://ok2.example.com/page' }],
    });
    assert.equal(r2.added, 1);
    assert.equal(r2.rejected.length, 1);
    assert.deepEqual(r2.hosts, ['full.example.com', 'ok2.example.com']);
  });

  // ---- 9. persistence resilience -----------------------------------------------
  check('corrupt store file is treated as empty and repaired on next write', () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'corrupt-'));
    const file = path.join(dir, 'site-notes.json');
    fs.writeFileSync(file, '{not json', 'utf8');
    const s = new NotesStore({ dataDir: dir });
    assert.equal(s.list(A).length, 0);
    const r = s.add(A, { host: 'repair.example.com', note: 'repaired' });
    assert.equal(r.ok, true);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.version, 1);
    assert.equal(parsed.users['tenant-a\u0000alice'].length, 1);
  });

  check('legacy/invalid entries are sanitised on read', () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'legacy-'));
    const file = path.join(dir, 'site-notes.json');
    const key = 'tenant-a\u0000legacy';
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      users: {
        [key]: [
          { host: 'WWW.Legacy.com', note: 'ok', tags: ['  Foo ', 'foo'], id: 'good-id-1', createdAt: '2026-01-01T00:00:00.000Z' },
          { host: '', note: 'bad host' },
          { host: 'legacy.com', note: '' },
          'junk',
          { host: 'legacy.com', note: 'dup' },
          { host: 'legacy.com', note: 'DUP' },
        ],
      },
    }), 'utf8');
    const s = new NotesStore({ dataDir: dir });
    const list = s.list({ tenantId: 'tenant-a', userId: 'legacy' });
    assert.equal(list.length, 2);
    const ok = list.find((n) => n.note === 'ok');
    assert.equal(ok.host, 'legacy.com');
    assert.equal(ok.id, 'good-id-1');
    assert.deepEqual(ok.tags, ['foo']);
    assert.equal(list.filter((n) => n.note.toLowerCase() === 'dup').length, 1);
  });

  // ---- 10. constructor defaults --------------------------------------------------
  check('data dir defaults to MIRROR_DATA_DIR and file is site-notes.json', () => {
    const prev = process.env.MIRROR_DATA_DIR;
    process.env.MIRROR_DATA_DIR = ENV_TMP;
    try {
      const s = new NotesStore();
      const r = s.add(A, { host: 'env.example.com', note: 'env' });
      assert.equal(r.ok, true);
      assert.equal(fs.existsSync(path.join(ENV_TMP, 'site-notes.json')), true);
      assert.equal(s.file, path.join(ENV_TMP, 'site-notes.json'));
    } finally {
      if (prev === undefined) delete process.env.MIRROR_DATA_DIR;
      else process.env.MIRROR_DATA_DIR = prev;
    }
  });

  check('final file is valid JSON with no stray tmp files', () => {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    assert.equal(parsed.version, 1);
    assert.equal(typeof parsed.users, 'object');
    const tmpFiles = fs.readdirSync(TMP).filter((f) => f.endsWith('.tmp'));
    assert.equal(tmpFiles.length, 0, `stray tmp: ${tmpFiles.join(',')}`);
    const direct = fs.readdirSync(TMP).filter((f) => f === 'site-notes.json');
    assert.equal(direct.length, 1);
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(ENV_TMP, { recursive: true, force: true });
}

console.log(`\n=== v53-notes: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exitCode = 1;
