// v48-knowledge-test.mjs — offline self-test for mirror-gateway/knowledge/store.js
// Uses a temp MIRROR_DATA_DIR and temp workspaces root; never touches the real
// gateway (8790), real .agent-workspaces or real library data.
// Run: node tests/v48-knowledge-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v48-knowledge-'));
const dataDir = path.join(tmp, '.data');
const workspacesRoot = path.join(tmp, '.agent-workspaces');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspacesRoot, { recursive: true });
process.env.MIRROR_DATA_DIR = dataDir;

const importRepo = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);
let failed = false;
let checks = 0;

function step(label) {
  checks += 1;
  console.log(`ok ${checks} - ${label}`);
}

function writeFile(rel, content, encoding = 'utf8') {
  const abs = path.join(workspacesRoot, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, encoding);
  return abs;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const { LibraryStore } = await importRepo('mirror-gateway/library/store.js');
  const { KnowledgeStore, tokenize, chunkText } = await importRepo('mirror-gateway/knowledge/store.js');

  // --- pure tokenizer / chunker -------------------------------------------
  {
    const cn = tokenize('报销标准 policy the 2024');
    assert.ok(cn.includes('报销') && cn.includes('销标') && cn.includes('标准'));
    assert.ok(cn.includes('policy') && cn.includes('2024'));
    assert.ok(!cn.includes('the'), 'english stopword dropped');
    assert.deepEqual(tokenize('钱'), ['钱'], 'single Han run keeps unigram in index tokenizer');
    assert.deepEqual(tokenize('a bb'), ['bb']);
    const chunks = chunkText('x'.repeat(1600), { size: 750, overlap: 80 });
    assert.equal(chunks.length, 3);
    assert.equal(chunks[0].length, 750);
    assert.equal(chunks[1].length, 750);
    assert.equal(chunks[1].slice(0, 80), chunks[0].slice(670, 750), '80-char overlap');
    assert.equal(chunks[2].length, 260);
    step('tokenize + chunkText pure functions');
  }

  const libraryStore = new LibraryStore();
  const alice = { tenantId: 'tenant-a', userId: 'alice', conversationId: 'conv-a' };
  const bob = { tenantId: 'tenant-a', userId: 'bob', conversationId: 'conv-b' };
  const nobody = { tenantId: 'tenant-a', userId: 'nobody', conversationId: 'conv-n' };

  // --- fixtures: workspace files ------------------------------------------
  const reimburseText = [
    '# 差旅报销标准',
    '市内交通：打车费用每公里 2.6 元，单次上限 80 元。',
    '餐饮补贴每天 120 元，需提供发票。',
    '住宿标准：一线城市每晚 600 元以内。',
    '',
  ].join('\n');
  writeFile('tenant-a/alice/conv-a/报销标准.md', reimburseText);
  writeFile('tenant-a/alice/conv-a/uploads/abc-周报.txt', '本周完成：登录页重构、资料索引联调。报销流程文档已更新。\n');
  writeFile('tenant-a/alice/conv-b/notes.md', '项目复盘：差旅报销需要附上行程单。\n');
  // duplicate content in another conversation -> current conversation wins
  writeFile('tenant-a/alice/conv-b/报销标准副本.md', reimburseText);
  // duplicate content inside the current conversation -> lexicographically first kept
  writeFile('tenant-a/alice/conv-a/dup1.md', '重复内容标记 报销 标准 去重测试\n');
  writeFile('tenant-a/alice/conv-a/dup2.md', '重复内容标记 报销 标准 去重测试\n');
  writeFile('tenant-a/alice/conv-a/sub dir/中文 文件.md', '会议室预定流程：提前一天在系统登记。\n');

  // excluded: sensitive names
  writeFile('tenant-a/alice/conv-a/secret.txt', '绝密暗号 报销 标准\n');
  writeFile('tenant-a/alice/conv-a/api_token.md', '暗号令牌 报销\n');
  writeFile('tenant-a/alice/conv-a/credentials.json', '{"token":"报销","note":"绝密凭证"}\n');
  writeFile('tenant-a/alice/conv-a/private.key', '报销 标准 私钥\n');
  writeFile('tenant-a/alice/conv-a/cert.pem', '报销 标准 证书\n');
  writeFile('tenant-a/alice/conv-a/.env', 'API_KEY=报销标准\n');
  writeFile('tenant-a/alice/conv-a/.hidden/hidden.md', '隐藏目录 报销\n');
  // excluded: dirs
  writeFile('tenant-a/alice/conv-a/node_modules/pkg/readme.md', '模块文档 报销\n');
  writeFile('tenant-a/alice/conv-a/evidence/shot.md', '证据说明 报销\n');
  // excluded: binary (NUL) and oversized (>256KB)
  writeFile('tenant-a/alice/conv-a/bin.md', Buffer.concat([Buffer.from('二进制标记 '), Buffer.from([0, 1, 2]), Buffer.from('报销标准')]));
  writeFile('tenant-a/alice/conv-a/big.md', `超限文件标记 ${'长'.repeat(300 * 1024)}`);
  // excluded: symlink pointing outside the user workspace
  let symlinkCreated = false;
  try {
    const outside = path.join(tmp, 'outside.md');
    fs.writeFileSync(outside, '外部文件 泄漏标记 报销\n', 'utf8');
    fs.symlinkSync(outside, path.join(workspacesRoot, 'tenant-a/alice/conv-a/link.md'));
    symlinkCreated = true;
  } catch { /* symlinks unavailable on this fs — assertion below is skipped */ }

  // bob workspace
  writeFile('tenant-a/bob/conv-b/bob.md', '鲍勃专属 报销 标准 鲍勃标记\n');

  // --- fixtures: library ------------------------------------------------
  assert.equal(libraryStore.add(alice, {
    kind: 'document',
    title: '历史答案：报销常见问题',
    text: '报销标准里打车费用可以报销，但需要电子发票。这是历史回答。',
    conversationId: 'conv-a',
  }).ok, true);
  assert.equal(libraryStore.add(alice, {
    kind: 'document',
    title: '项目周报',
    text: '本季度里程碑：完成资料索引与跨会话检索。季度里程碑已归档。',
    conversationId: 'conv-old',
  }).ok, true);
  // same content as the current-conversation workspace file -> deduped to the file
  assert.equal(libraryStore.add(alice, {
    kind: 'document',
    title: '重复的库里文档',
    text: reimburseText,
    conversationId: 'conv-a',
  }).ok, true);
  assert.equal(libraryStore.add(bob, {
    kind: 'document',
    title: '鲍勃的媒体库',
    text: '鲍勃专属资料 报销标准 鲍勃标记',
    conversationId: 'conv-b',
  }).ok, true);

  const store = new KnowledgeStore({ libraryStore, workspacesRoot, ttlMs: 60_000 });

  // --- retrieve ---------------------------------------------------------
  const r1 = await store.retrieve(alice, '报销 标准', { limit: 4 });
  assert.ok(Array.isArray(r1.hits) && r1.hits.length > 0, 'alice retrieve returns hits');
  assert.ok(r1.stats.documents >= 7 && r1.stats.chunks > 0, 'stats populated');
  for (const hit of r1.hits) {
    for (const key of ['sourceId', 'sourceType', 'title', 'conversationId', 'snippet', 'score']) {
      assert.ok(key in hit, `hit has ${key}`);
    }
    assert.ok(!('text' in hit) && !('sourceRef' in hit), 'hit does not leak full text or internal path');
    assert.ok(!/secret|credential|token|\.env|private\.key|cert\.pem/i.test(hit.title), `sensitive title excluded: ${hit.title}`);
  }
  const top = r1.hits[0];
  assert.equal(top.title, '报销标准.md', 'current-conversation file wins dedupe');
  assert.equal(top.sourceType, 'artifact');
  assert.equal(top.conversationId, 'conv-a');
  assert.ok(top.snippet.includes('报销') || top.snippet.includes('标准'));
  assert.ok(r1.hits.some((h) => h.title === '报销标准.md' && h.conversationId === 'conv-a'));
  assert.ok(!r1.hits.some((h) => h.title === '重复的库里文档'), 'library duplicate content dropped');
  assert.ok(!r1.hits.some((h) => h.title === '报销标准副本.md'), 'other-conversation duplicate dropped');
  step('retrieve: Chinese query, dedupe priority, hit shape, no sensitive titles');

  const rNat = await store.retrieve(alice, '报销标准里打车能报多少');
  assert.ok(rNat.hits.some((h) => h.title === '报销标准.md'), 'natural-language query finds reimbursement file');
  assert.ok(rNat.hits[0].snippet.includes('打车') || rNat.hits[0].snippet.includes('报销'));

  const rMulti = await store.retrieve(alice, '会议室预定');
  assert.ok(rMulti.hits.some((h) => h.title === 'sub dir/中文 文件.md'), 'Chinese/space path indexed');

  const rCross = await store.retrieve(alice, '行程单');
  assert.ok(rCross.hits.some((h) => h.title === 'notes.md' && h.conversationId === 'conv-b'), 'cross-conversation retrieval');

  // v82 (T17): prompt retrieval is conversation-scoped, so the conv-old library
  // item is not injected into conv-a; the explicit user scope (media-library
  // UI search) still finds it.
  const rLib = await store.retrieve(alice, '季度里程碑');
  assert.ok(!rLib.hits.some((h) => h.title === '项目周报'), 'foreign-conversation library excluded from conversation retrieval');
  const rLibUser = await store.retrieve(alice, '季度里程碑', { scope: 'user' });
  assert.ok(rLibUser.hits.some((h) => h.title === '项目周报' && h.sourceType === 'library'), 'library source indexed under user scope');

  const rUpload = await store.retrieve(alice, '周报');
  assert.ok(rUpload.hits.some((h) => h.title === 'uploads/abc-周报.txt' && h.sourceType === 'upload'), 'uploads sourceType');

  const rUnrelated = await store.retrieve(alice, '量子纠缠');
  assert.deepEqual(rUnrelated.hits, [], 'unrelated query returns no hits');
  assert.deepEqual((await store.retrieve(alice, '的')).hits, [], 'single-char query returns no hits');
  assert.deepEqual((await store.retrieve(alice, 'the')).hits, [], 'stopword-only query returns no hits');
  assert.deepEqual((await store.retrieve(alice, '   ')).hits, [], 'blank query returns no hits');
  step('retrieve: natural query, cross-conversation, uploads/library, empty/stopword queries');

  // --- exclusions (sensitive, binary, oversized, symlink, dirs) ----------
  for (const [query, label] of [
    ['绝密暗号', 'secret.txt'],
    ['暗号令牌', 'api_token.md'],
    ['绝密凭证', 'credentials.json'],
    ['隐藏目录', 'hidden dir'],
    ['模块文档', 'node_modules'],
    ['证据说明', 'evidence'],
    ['二进制标记', 'binary file'],
    ['超限文件标记', 'oversized file'],
  ]) {
    const res = await store.retrieve(alice, query);
    assert.deepEqual(res.hits, [], `${label} excluded from index`);
  }
  if (symlinkCreated) {
    assert.deepEqual((await store.retrieve(alice, '泄漏标记')).hits, [], 'symlink excluded');
  }
  const rDup = await store.search(alice, '重复内容标记', { limit: 10 });
  const dupTitles = rDup.items.map((item) => item.title);
  assert.deepEqual(dupTitles, ['dup1.md'], 'identical content indexed once');
  step('exclusions: sensitive names, hidden, binary, oversized, symlink, excluded dirs, content dedupe');

  // --- search ------------------------------------------------------------
  const s1 = await store.search(alice, '报销 标准', { limit: 10 });
  assert.ok(Array.isArray(s1.items) && s1.items.length > 0);
  assert.ok(s1.items[0].snippet.length <= 142, 'search snippet is shorter');
  for (const item of s1.items) {
    assert.ok(!('text' in item), 'search item has no full text');
    assert.equal(typeof item.sourceId, 'string');
  }
  assert.ok(s1.stats.documents > 0 && s1.stats.chunks > 0 && typeof s1.stats.indexedAt === 'string');
  assert.ok(Number.isFinite(Date.parse(s1.stats.indexedAt)));
  const limited = await store.search(alice, '报销 标准', { limit: 1 });
  assert.equal(limited.items.length, 1);
  assert.equal((await store.search(alice, '', { limit: 5 })).items.length, 0);
  step('search: items shape, shorter snippet, limit, stats, empty query');

  // --- read -------------------------------------------------------------
  const reimburseHit = r1.hits.find((h) => h.title === '报销标准.md');
  assert.ok(reimburseHit && reimburseHit.sourceId);
  const full = await store.read(alice, reimburseHit.sourceId, { maxChars: 8000 });
  assert.equal(full.ok, true);
  assert.equal(full.source.sourceType, 'artifact');
  assert.equal(full.source.title, '报销标准.md');
  assert.ok(full.source.text.includes('打车'));
  assert.equal(full.truncated, false);
  assert.equal(full.totalChars, reimburseText.length);

  const firstPart = await store.read(alice, reimburseHit.sourceId, { maxChars: 10, offset: 0 });
  const secondPart = await store.read(alice, reimburseHit.sourceId, { maxChars: 10, offset: 10 });
  assert.equal(firstPart.ok, true);
  assert.equal(firstPart.source.text.length, 10);
  assert.equal(firstPart.truncated, true);
  assert.equal(firstPart.source.text + secondPart.source.text, full.source.text.slice(0, 20), 'offset pagination');

  const libHit = rLibUser.hits.find((h) => h.sourceType === 'library');
  const libRead = await store.read(alice, libHit.sourceId, { maxChars: 4000 });
  assert.equal(libRead.ok, true);
  assert.equal(libRead.source.sourceType, 'library');
  assert.ok(libRead.source.text.includes('季度里程碑'));

  // tampered / unknown / path-like sourceIds never resolve to files
  for (const bad of ['../../etc/passwd', '/etc/passwd', 'lib_' + 'a'.repeat(16), 'upl_0000000000000000', '', 'secret.txt']) {
    const res = await store.read(alice, bad);
    assert.equal(res.ok, false, `read rejects ${JSON.stringify(bad)}`);
  }
  // bob cannot read alice's sourceId
  const bobReadAlice = await store.read(bob, reimburseHit.sourceId);
  assert.equal(bobReadAlice.ok, false);
  step('read: original text, offset/maxChars, library read, tamper/unknown rejection, cross-user rejection');

  // --- isolation --------------------------------------------------------
  const bobRes = await store.retrieve(bob, '报销 标准');
  assert.ok(bobRes.hits.length > 0, 'bob sees his own data');
  assert.ok(bobRes.hits.every((h) => h.conversationId === 'conv-b'), 'bob hits stay in his conversations');
  assert.ok(!bobRes.hits.some((h) => /报销标准\.md|历史答案|项目周报/.test(h.title)), 'bob cannot see alice titles');
  assert.ok(bobRes.hits.some((h) => h.title === '鲍勃的媒体库' && h.sourceType === 'library'));
  assert.deepEqual((await store.retrieve(alice, '鲍勃标记')).hits, [], 'alice cannot see bob data');
  assert.deepEqual((await store.retrieve(nobody, '报销 标准')).hits, [], 'empty user has no hits');
  const emptyStats = await store.stats(nobody);
  assert.equal(emptyStats.documents, 0);
  assert.equal(emptyStats.chunks, 0);
  assert.ok(Number.isFinite(Date.parse(emptyStats.indexedAt)));
  step('isolation: per-user index, no cross-user hits/reads, empty user stats');

  // --- stats ------------------------------------------------------------
  const st = await store.stats(alice);
  assert.equal(st.documents, 7, 'alice indexed sources: 5 files + 2 library docs');
  assert.equal(st.chunks, 7, 'one chunk per short source');
  assert.equal(st.files, 5);
  assert.ok(st.skipped.sensitive >= 5);
  assert.ok(st.skipped.tooLarge >= 1);
  assert.ok(st.skipped.binary >= 1);
  assert.ok(st.skipped.duplicates >= 3);
  if (symlinkCreated) assert.ok(st.skipped.symlink >= 1);
  step('stats: documents/chunks/indexedAt/files/skipped counters');

  // --- invalidate (explicit) + rebuild ----------------------------------
  const cachedMiss = await store.retrieve(alice, '闪现标记');
  assert.deepEqual(cachedMiss.hits, [], 'cached index does not see new file before invalidate');
  writeFile('tenant-a/alice/conv-a/新资料.md', '闪现标记：新增内容已写入工作区。\n');
  assert.deepEqual((await store.retrieve(alice, '闪现标记')).hits, [], 'still cached before invalidate');
  assert.equal(store.invalidate(alice).ok, true);
  const afterAdd = await store.retrieve(alice, '闪现标记');
  assert.ok(afterAdd.hits.some((h) => h.title === '新资料.md'), 'invalidate picks up new file');
  assert.ok((await store.stats(alice)).documents >= 8);
  fs.rmSync(path.join(workspacesRoot, 'tenant-a/alice/conv-a/新资料.md'));
  store.invalidate(alice);
  assert.deepEqual((await store.retrieve(alice, '闪现标记')).hits, [], 'deleted file disappears after invalidate');
  const afterRemove = await store.stats(alice);
  assert.equal(afterRemove.documents, 7);
  step('invalidate: new file visible immediately; deleted file removed after rebuild');

  // --- invalidate after library add -------------------------------------
  const beforeLib = (await store.stats(alice)).documents;
  assert.equal(libraryStore.add(alice, {
    kind: 'document',
    title: '新增库文档',
    text: '星辰大海标记：新入库的文档。',
    conversationId: 'conv-a',
  }).ok, true);
  store.invalidate(alice);
  const libAfter = await store.retrieve(alice, '星辰大海标记');
  assert.ok(libAfter.hits.some((h) => h.title === '新增库文档' && h.sourceType === 'library'));
  assert.equal((await store.stats(alice)).documents, beforeLib + 1);
  step('invalidate: library.add visible after invalidate');

  // --- TTL expiry (final safety net) ------------------------------------
  const ttlRoot = path.join(tmp, 'ttl-workspaces');
  fs.mkdirSync(path.join(ttlRoot, 'tenant-t/ttluser/c1'), { recursive: true });
  fs.writeFileSync(path.join(ttlRoot, 'tenant-t/ttluser/c1/a.md'), '初始缓存标记\n', 'utf8');
  const ttlStore = new KnowledgeStore({ libraryStore, workspacesRoot: ttlRoot, ttlMs: 40 });
  const ttlCtx = { tenantId: 'tenant-t', userId: 'ttluser', conversationId: 'c1' };
  assert.ok((await ttlStore.retrieve(ttlCtx, '初始缓存')).hits.length > 0);
  fs.writeFileSync(path.join(ttlRoot, 'tenant-t/ttluser/c1/b.md'), '新增缓存标记\n', 'utf8');
  assert.deepEqual((await ttlStore.retrieve(ttlCtx, '新增缓存')).hits, [], 'cached within TTL');
  await sleep(80);
  assert.ok((await ttlStore.retrieve(ttlCtx, '新增缓存')).hits.length > 0, 'rebuilt after TTL');
  step('cache TTL: stale index expires after ttlMs');

  // --- limits: 500 files / 400 chunks / 2MB text -------------------------
  const limitRoot = path.join(tmp, 'limit-workspaces');
  const capDir = path.join(limitRoot, 'tenant-t/cap/conv1');
  fs.mkdirSync(capDir, { recursive: true });
  for (let i = 0; i < 520; i += 1) {
    const id = String(i).padStart(3, '0');
    fs.writeFileSync(path.join(capDir, `f${id}.md`), `capmark${id} alpha beta 报销 标准\n`, 'utf8');
  }
  const capCtx = { tenantId: 'tenant-t', userId: 'cap', conversationId: 'conv1' };
  const limitStore = new KnowledgeStore({ libraryStore, workspacesRoot: limitRoot, ttlMs: 60_000 });
  const capStats = await limitStore.stats(capCtx);
  assert.ok(capStats.chunks <= 400, 'chunks capped at 400');
  assert.equal(capStats.chunks, 400);
  assert.ok(capStats.files <= 500, 'files capped at 500');
  assert.ok(capStats.documents <= 500);
  assert.ok(capStats.textChars <= 2 * 1024 * 1024, 'text chars capped at 2MB');
  const capFirst = await limitStore.retrieve(capCtx, 'capmark000');
  assert.ok(capFirst.hits.some((h) => h.title === 'f000.md'), 'early files indexed');
  assert.deepEqual((await limitStore.retrieve(capCtx, 'capmark519')).hits, [], 'files past the chunk cap not indexed');
  // With the chunk cap lifted, the 500-file cap is what bounds the 520-file dir.
  const fileCapStore = new KnowledgeStore({ libraryStore, workspacesRoot: limitRoot, ttlMs: 60_000, maxChunks: 10_000 });
  const fileCapStats = await fileCapStore.stats(capCtx);
  assert.equal(fileCapStats.files, 500, 'files capped at 500');
  assert.equal(fileCapStats.chunks, 500);
  assert.deepEqual((await fileCapStore.retrieve(capCtx, 'capmark519')).hits, [], 'file past 500 cap not indexed');
  // The 2MB text budget guards the same way when configured smaller.
  const tinyStore = new KnowledgeStore({ libraryStore, workspacesRoot: limitRoot, ttlMs: 60_000, maxChunks: 10_000, maxTextChars: 1000 });
  const tinyStats = await tinyStore.stats(capCtx);
  assert.ok(tinyStats.textChars <= 1000, 'text budget enforced');
  assert.ok(tinyStats.documents < 500, 'sources past the text budget are skipped');
  step('limits: 400 chunks / 500 files / text budget enforced on 520 files');

  // --- oversized single file preview/read behavior ----------------------
  const bigStats = await store.stats(alice);
  assert.ok(bigStats.skipped.tooLarge >= 1);
  step('oversized file skipped and counted');

  console.log(`\nPASS ${checks} checks — v48 knowledge store self-test`);
} catch (error) {
  failed = true;
  console.error('\nFAIL:', error && error.stack ? error.stack : error);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* best effort */ }
}
if (failed) process.exit(1);
