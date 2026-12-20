// v82-knowledge-scope-test.mjs — offline self-test for knowledge conversation
// scoping (F-KNOWLEDGE-CROSS-CONV / T17).
//
// Verifies:
//   - knowledge.retrieve() / knowledge.search() default to the current
//     conversation: library items from another conversation or unmarked legacy
//     items are never returned;
//   - the same conversation still hits its own library item;
//   - explicit scope:'user' (media-library UI search) spans conversations;
//   - library.add() always persists conversationId (item or ctx fallback).
//
// Uses a temp MIRROR_DATA_DIR + temp workspaces root; never touches the live
// gateway (8790) or real user data.
// Run: node tests/v82-knowledge-scope-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v82-knowledge-scope-'));
const dataDir = path.join(tmp, '.data');
const workspacesRoot = path.join(tmp, '.agent-workspaces');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspacesRoot, { recursive: true });
process.env.MIRROR_DATA_DIR = dataDir;

const importRepo = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);
let checks = 0;
let failed = false;

function step(label) {
  checks += 1;
  console.log(`ok ${checks} - ${label}`);
}

try {
  const { LibraryStore } = await importRepo('mirror-gateway/library/store.js');
  const { KnowledgeStore } = await importRepo('mirror-gateway/knowledge/store.js');

  const libraryStore = new LibraryStore();
  const base = { tenantId: 'default', userId: 'scope-user' };
  const ctxA1 = { ...base, conversationId: 'conv-a1' };
  const ctxA2 = { ...base, conversationId: 'conv-a2' };
  const ctxA3 = { ...base, conversationId: 'conv-a3' };
  const TOKEN_A1 = 'ALPHA7QTOKEN';
  const TOKEN_A3 = 'GAMMA3STOKEN';
  const TOKEN_LEGACY = 'LEGACYUNMARKED';

  // --- fixtures -----------------------------------------------------------
  // Real auto-archive shape: task Q&A saved with conversationId from ctx.
  const addedA1 = libraryStore.add(ctxA1, {
    kind: 'document',
    title: '会话A1的暗号问答',
    text: `用户问：我的会话暗号是什么？回答：${TOKEN_A1}`,
  });
  assert.equal(addedA1.ok, true);
  assert.equal(addedA1.item.conversationId, 'conv-a1', 'library.add persists ctx.conversationId');

  // Explicit item conversationId wins over ctx (server auto-archive passes it).
  const addedA3 = libraryStore.add(ctxA2, {
    kind: 'document',
    title: '会话A3的暗号问答',
    text: `另一段历史问答：${TOKEN_A3}`,
    conversationId: 'conv-a3',
  });
  assert.equal(addedA3.ok, true);
  assert.equal(addedA3.item.conversationId, 'conv-a3', 'library.add persists item conversationId');

  // Legacy / unmarked library item: no conversationId at all.
  const addedLegacy = libraryStore.add(base, {
    kind: 'document',
    title: '未标记旧资料',
    text: `旧数据没有会话标记 ${TOKEN_LEGACY}`,
  });
  assert.equal(addedLegacy.ok, true);
  assert.equal(addedLegacy.item.conversationId, '', 'legacy fixture has empty conversationId');

  // A workspace file inside conv-a1 (per-conversation path, existing behavior).
  fs.mkdirSync(path.join(workspacesRoot, 'default', 'scope-user', 'conv-a1'), { recursive: true });
  fs.writeFileSync(
    path.join(workspacesRoot, 'default', 'scope-user', 'conv-a1', 'notes.md'),
    '工作区文件标记 WORKSPACE88\n',
    'utf8',
  );

  const store = new KnowledgeStore({ libraryStore, workspacesRoot, ttlMs: 60_000 });

  // --- default scope: retrieve (prompt injection) -------------------------
  const a2Retrieve = await store.retrieve(ctxA2, TOKEN_A1);
  assert.equal(a2Retrieve.hits.some((h) => h.title === '会话A1的暗号问答'), false,
    'conv-a2 retrieve must not hit conv-a1 library item');
  assert.deepEqual(a2Retrieve.hits, [], 'conv-a2 retrieve returns no hits for foreign token');

  const a3Retrieve = await store.retrieve(ctxA3, TOKEN_A1);
  assert.equal(a3Retrieve.hits.some((h) => h.conversationId === 'conv-a1'), false,
    'conv-a3 retrieve must not hit conv-a1 library item');

  const legacyRetrieveA1 = await store.retrieve(ctxA1, TOKEN_LEGACY);
  assert.deepEqual(legacyRetrieveA1.hits, [], 'unmarked legacy library item excluded from retrieve');
  const legacyRetrieveA2 = await store.retrieve(ctxA2, TOKEN_LEGACY);
  assert.deepEqual(legacyRetrieveA2.hits, [], 'unmarked legacy item excluded for other conversation');

  const noConvCtx = { ...base };
  const noConvRetrieve = await store.retrieve(noConvCtx, TOKEN_A1);
  assert.deepEqual(noConvRetrieve.hits, [], 'empty ctx.conversationId excludes all library items');

  // Same-conversation retrieve still hits.
  const a1Retrieve = await store.retrieve(ctxA1, TOKEN_A1);
  assert.equal(a1Retrieve.hits.length > 0, true, 'conv-a1 retrieve hits its own library item');
  assert.equal(a1Retrieve.hits[0].title, '会话A1的暗号问答');
  assert.equal(a1Retrieve.hits[0].sourceType, 'library');
  assert.equal(a1Retrieve.hits[0].conversationId, 'conv-a1');
  step('retrieve defaults to conversation scope (foreign + unmarked library excluded, own hits)');

  // --- default scope: search (MCP tool / internal route) ------------------
  const a2Search = await store.search(ctxA2, TOKEN_A1);
  assert.deepEqual(a2Search.items, [], 'conv-a2 default search must not hit conv-a1 library item');
  const a2SearchExplicit = await store.search(ctxA2, TOKEN_A1, { scope: 'conversation' });
  assert.deepEqual(a2SearchExplicit.items, [], 'explicit conversation scope also excludes foreign item');
  const unknownScope = await store.search(ctxA2, TOKEN_A1, { scope: 'bogus' });
  assert.deepEqual(unknownScope.items, [], 'unknown scope falls back to conversation');

  const a1Search = await store.search(ctxA1, TOKEN_A1);
  assert.equal(a1Search.items.length > 0, true, 'conv-a1 default search hits its own library item');
  assert.equal(a1Search.items[0].title, '会话A1的暗号问答');
  assert.equal(a1Search.items[0].conversationId, 'conv-a1');

  const legacySearchA1 = await store.search(ctxA1, TOKEN_LEGACY);
  assert.deepEqual(legacySearchA1.items, [], 'unmarked legacy item excluded from default search');
  step('search defaults to conversation scope (foreign + unmarked excluded, own hits)');

  // --- explicit user scope: media-library UI search -----------------------
  const a2UserSearch = await store.search(ctxA2, TOKEN_A1, { scope: 'user' });
  assert.equal(a2UserSearch.items.some((i) => i.title === '会话A1的暗号问答' && i.conversationId === 'conv-a1'), true,
    'scope:user search spans conversations (media library behavior)');
  const a2UserLegacy = await store.search(ctxA2, TOKEN_LEGACY, { scope: 'user' });
  assert.equal(a2UserLegacy.items.some((i) => i.title === '未标记旧资料'), true,
    'scope:user search includes unmarked legacy items');
  const a2UserRetrieve = await store.retrieve(ctxA2, TOKEN_A1, { scope: 'user' });
  assert.equal(a2UserRetrieve.hits.some((h) => h.title === '会话A1的暗号问答'), true,
    'retrieve scope:user spans conversations');
  const a1UserSearch = await store.search(ctxA1, TOKEN_A1, { scope: 'user' });
  assert.equal(a1UserSearch.items.some((i) => i.conversationId === 'conv-a1'), true);
  assert.equal(a1UserSearch.items.some((i) => i.conversationId === 'conv-a3'), false,
    'unrelated conversation token does not match');
  step('scope:user search/retrieve spans the account (UI behavior preserved)');

  // --- workspace files stay indexed for the conversation ------------------
  const wsA1 = await store.retrieve(ctxA1, 'WORKSPACE88');
  assert.equal(wsA1.hits.some((h) => h.title === 'notes.md'), true, 'conversation workspace file still retrievable');
  step('workspace file retrieval unchanged');

  console.log(`\nPASS ${checks} checks — v82 knowledge scope self-test`);
} catch (error) {
  failed = true;
  console.error('\nFAIL:', error && error.stack ? error.stack : error);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* best effort */ }
}
if (failed) process.exit(1);
