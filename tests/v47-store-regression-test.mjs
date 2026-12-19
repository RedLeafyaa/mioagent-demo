// v47 offline store/module regression test (no network, no live gateway, fake/mock free).
// Covers:
//   - PlanStore approve/reject one-shot state machine (second approve -> INVALID_STATE)
//   - TaskControlStore state machine (pause/resume/cancel)
//   - ApprovalScopeStore setSite / setAutoApproveAll / matches / removeSite / isolation
//   - InboxStore persistence + unread/read/remove semantics
//   - ArtifactStore list/read/remove + traversal/symlink containment
//   - CompactionStore save/list/latest/prefix/clear + owner isolation
// Uses a unique temp MIRROR_DATA_DIR; the only filesystem path outside it is a
// unique .agent-workspaces/<v47storePID>/<conv> dir that is removed in finally.
// Run: node tests/v47-store-regression-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, '..');

const results = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v47-store-'));
process.env.MIRROR_DATA_DIR = tmpDir;

const user = `v47store${process.pid}`;
const artConv = 'conv-v47-store-art';
const artWorkspace = path.join(REPO, '.agent-workspaces', 'default', user, artConv);
const artUserDir = path.join(REPO, '.agent-workspaces', 'default', user);

let fatal = null;
try {
  const importRepo = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);

  // ---- 1) PlanStore one-shot state machine --------------------------------
  {
    const { PlanStore } = await importRepo('mirror-gateway/plan/store.js');
    const store = new PlanStore();
    const ctx = { tenantId: 't1', userId: 'u1', conversationId: 'c-plan' };

    const p1 = store.create(ctx, { taskId: 'task-1', planText: 'step one\nstep two' });
    check('plan: create -> draft', p1 && p1.status === 'draft' && Boolean(p1.id));
    const approve1 = store.approve(ctx, p1.id);
    check('plan: first approve succeeds', approve1 && approve1.ok !== false && approve1.status === 'approved',
      `status=${approve1?.status} error=${approve1?.error || ''}`);
    const approve2 = store.approve(ctx, p1.id);
    check('plan: second approve -> INVALID_STATE', approve2 && approve2.ok === false && approve2.error === 'INVALID_STATE',
      JSON.stringify(approve2));
    const rejectAfterApprove = store.reject(ctx, p1.id);
    check('plan: reject approved -> INVALID_STATE',
      rejectAfterApprove && rejectAfterApprove.ok === false && rejectAfterApprove.error === 'INVALID_STATE',
      JSON.stringify(rejectAfterApprove));

    const p2 = store.create(ctx, { taskId: 'task-2', planText: 'another plan' });
    const reject1 = store.reject(ctx, p2.id);
    check('plan: first reject succeeds', reject1 && reject1.status === 'rejected');
    const approveAfterReject = store.approve(ctx, p2.id);
    check('plan: approve rejected -> INVALID_STATE',
      approveAfterReject && approveAfterReject.ok === false && approveAfterReject.error === 'INVALID_STATE');
    const reject2 = store.reject(ctx, p2.id);
    check('plan: second reject -> INVALID_STATE',
      reject2 && reject2.ok === false && reject2.error === 'INVALID_STATE');

    const p3 = store.create(ctx, { taskId: 'task-3', planText: 'original plan' });
    const edited = store.approve(ctx, p3.id, { editedPlanText: 'edited plan' });
    check('plan: approve applies editedPlanText', edited && edited.planText === 'edited plan');

    check('plan: missing id -> null', store.approve(ctx, 'nope') === null && store.reject(ctx, 'nope') === null);
    check('plan: other conversation isolated',
      store.list({ ...ctx, conversationId: 'c-plan-other' }).length === 0);
    const reloaded = new PlanStore();
    check('plan: statuses persisted across reload',
      reloaded.get(ctx, p1.id)?.status === 'approved' && reloaded.get(ctx, p2.id)?.status === 'rejected');
  }

  // ---- 2) TaskControlStore state machine ----------------------------------
  {
    const { TaskControlStore } = await importRepo('mirror-gateway/task-control/store.js');
    const store = new TaskControlStore();
    const ctx = { tenantId: 't1', userId: 'u1', conversationId: 'c-tc' };
    const created = store.create(ctx, { taskId: 'tc-1', prompt: 'hello' });
    check('task-control: create -> running', created.ok && created.item.status === 'running');
    const again = store.create(ctx, { taskId: 'tc-1', prompt: 'ignored' });
    check('task-control: create is idempotent', again.ok && again.existed === true);
    const paused = store.pause(ctx, 'tc-1');
    check('task-control: pause -> paused + pausedAt',
      paused.ok && paused.item.status === 'paused' && Boolean(paused.item.pausedAt));
    const resumed = store.resume(ctx, 'tc-1');
    check('task-control: resume -> running + pausedAt null',
      resumed.ok && resumed.item.status === 'running' && resumed.item.pausedAt === null);
    const cancelled = store.cancel(ctx, 'tc-1');
    check('task-control: cancel -> cancelled', cancelled.ok && cancelled.item.status === 'cancelled');
    const missing = store.pause(ctx, 'nope');
    check('task-control: pause missing -> NOT_FOUND', missing && missing.ok === false && missing.error === 'NOT_FOUND');
    const badStatus = store.update(ctx, 'tc-1', { status: 'bogus' });
    check('task-control: invalid status rejected', badStatus && badStatus.ok === false && badStatus.error === 'INVALID_STATUS');
  }

  // ---- 3) ApprovalScopeStore ---------------------------------------------
  {
    const { ApprovalScopeStore, normalizeHost } = await importRepo('mirror-gateway/approval-scopes.js');
    const scopeFile = path.join(tmpDir, 'approval-scopes.json');
    const store = new ApprovalScopeStore({ file: scopeFile });
    const ctx = { tenantId: 't1', userId: 'u-scope' };
    const other = { tenantId: 't1', userId: 'u-scope-other' };

    check('scopes: default matches false', store.matches(ctx, { host: 'example.com' }) === false);
    check('scopes: host normalization',
      normalizeHost('https://Example.COM:8443/path?q=1') === 'example.com:8443'
      && normalizeHost('*') === '*' && normalizeHost('bad host!') === '' && normalizeHost('') === '');

    const badHost = store.setSite(ctx, '', 'always');
    const badMode = store.setSite(ctx, 'example.com', 'sometimes');
    check('scopes: invalid host/mode rejected',
      badHost.ok === false && badHost.error === 'INVALID_HOST'
      && badMode.ok === false && badMode.error === 'INVALID_MODE');

    const site = store.setSite(ctx, 'https://Example.COM:8443/some/path', 'always');
    check('scopes: setSite normalizes URL host and mode',
      site.ok && site.host === 'example.com:8443' && site.mode === 'always'
      && site.scopes.sites.some((s) => s.host === 'example.com:8443' && s.mode === 'always'),
      JSON.stringify(site.scopes));
    check('scopes: matches explicit always host', store.matches(ctx, { host: 'example.com:8443' }) === true);
    check('scopes: unrelated host does not match', store.matches(ctx, { host: 'other.test' }) === false);
    check('scopes: port-specific host does not match bare host',
      store.matches(ctx, { host: 'example.com' }) === false);

    const auto = store.setAutoApproveAll(ctx, true);
    check('scopes: setAutoApproveAll(true) persists flag',
      auto.ok && auto.autoApproveAll === true && auto.scopes.autoApproveAll === true);
    check('scopes: autoApproveAll matches unknown host', store.matches(ctx, { host: 'unknown.test' }) === true);

    store.setSite(ctx, 'blocked.test', 'never');
    check('scopes: explicit never beats autoApproveAll',
      store.matches(ctx, { host: 'blocked.test' }) === false
      && store.matches(ctx, { host: 'unknown2.test' }) === true);

    store.setSite(ctx, '*', 'never');
    check('scopes: wildcard never beats autoApproveAll',
      store.matches(ctx, { host: 'anything.test' }) === false
      && store.matches(ctx, { host: 'example.com:8443' }) === false);

    const rmStar = store.removeSite(ctx, '*');
    const rmStarAgain = store.removeSite(ctx, '*');
    check('scopes: removeSite idempotent',
      rmStar.ok && rmStar.removed === true && rmStarAgain.ok && rmStarAgain.removed === false);
    store.removeSite(ctx, 'blocked.test');
    store.setAutoApproveAll(ctx, false);
    check('scopes: turning autoApproveAll off restores explicit matching',
      store.matches(ctx, { host: 'example.com:8443' }) === true
      && store.matches(ctx, { host: 'unknown.test' }) === false);

    store.setSite(ctx, '*', 'always');
    store.setSite(ctx, 'nope.test', 'never');
    check('scopes: wildcard always + explicit never override',
      store.matches(ctx, { host: 'wide-open.test' }) === true
      && store.matches(ctx, { host: 'nope.test' }) === false);

    check('scopes: per-user isolation',
      store.list(other).sites.length === 0 && store.matches(other, { host: 'wide-open.test' }) === false);
    const reloaded = new ApprovalScopeStore({ file: scopeFile });
    check('scopes: persisted across reload',
      reloaded.matches(ctx, { host: 'example.com:8443' }) === true
      && reloaded.matches(ctx, { host: 'nope.test' }) === false
      && reloaded.get(ctx).autoApproveAll === false);
  }

  // ---- 4) InboxStore ------------------------------------------------------
  {
    const { InboxStore } = await importRepo('mirror-gateway/inbox/store.js');
    const store = new InboxStore();
    const ctx = { tenantId: 't1', userId: 'u-inbox' };
    const badType = store.add(ctx, { type: 'nope', title: 'x' });
    const badTitle = store.add(ctx, { type: 'system', title: '   ' });
    check('inbox: rejects invalid type/title',
      badType.ok === false && badType.error === 'INVALID_TYPE'
      && badTitle.ok === false && badTitle.error === 'INVALID_TITLE');

    const a = store.add(ctx, {
      type: 'task_done', title: 'task finished', body: 'all good',
      conversationId: 'c1', taskId: 'task-1',
    });
    const b = store.add(ctx, { type: 'approval', title: 'needs approval' });
    check('inbox: add stores item with id and unread state',
      a.ok && Boolean(a.item.id) && a.item.readAt === null && a.item.conversationId === 'c1'
      && b.ok && Boolean(b.item.id));
    const list = store.list(ctx);
    check('inbox: list is newest-first', list.length === 2 && list[0].id === b.item.id && list[1].id === a.item.id);
    check('inbox: unread count and unreadOnly',
      store.unreadCount(ctx) === 2 && store.list(ctx, { unreadOnly: true }).length === 2);

    const read = store.markRead(ctx, a.item.id);
    check('inbox: markRead sets readAt', read.ok && Boolean(read.item.readAt));
    check('inbox: unreadCount decremented', store.unreadCount(ctx) === 1
      && store.list(ctx, { unreadOnly: true }).length === 1);
    const all = store.markAllRead(ctx);
    check('inbox: markAllRead marks remaining and reports count',
      all.ok && all.count === 1 && store.unreadCount(ctx) === 0);
    const removed = store.remove(ctx, b.item.id);
    const removedAgain = store.remove(ctx, b.item.id);
    check('inbox: remove and NOT_FOUND on second remove',
      removed.ok && removedAgain.ok === false && removedAgain.error === 'NOT_FOUND');
    check('inbox: per-user isolation',
      store.list({ tenantId: 't1', userId: 'u-inbox-other' }).length === 0);
    const reloaded = new InboxStore();
    check('inbox: persisted across reload', reloaded.list(ctx).length === 1
      && reloaded.list(ctx)[0].id === a.item.id);
  }

  // ---- 5) ArtifactStore ---------------------------------------------------
  {
    const { ArtifactStore } = await importRepo('mirror-gateway/artifacts/store.js');
    const { stableWorkspace } = await importRepo('mirror-gateway/agent-core/agent-runner.js');
    const expectedWorkspace = path.join(REPO, '.agent-workspaces', 'default', user, artConv);
    check('artifact: stableWorkspace matches test workspace',
      stableWorkspace('default', user, artConv) === expectedWorkspace,
      stableWorkspace('default', user, artConv));

    fs.rmSync(expectedWorkspace, { recursive: true, force: true });
    fs.mkdirSync(path.join(expectedWorkspace, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(expectedWorkspace, 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(expectedWorkspace, 'report.md'), '# Report\nhello v47\n', 'utf8');
    fs.writeFileSync(path.join(expectedWorkspace, 'sub', 'data.csv'), 'a,b\n1,2\n', 'utf8');
    fs.writeFileSync(path.join(expectedWorkspace, 'shot.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(expectedWorkspace, 'uploads', 'secret.txt'), 'should be excluded', 'utf8');
    fs.writeFileSync(path.join(expectedWorkspace, '.hidden'), 'should be excluded', 'utf8');
    const outsideFile = path.join(tmpDir, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET', 'utf8');
    fs.symlinkSync(outsideFile, path.join(expectedWorkspace, 'link.txt'));

    const store = new ArtifactStore();
    const ctx = { tenantId: 'default', userId: user, conversationId: artConv };
    const items = store.list(ctx);
    const rels = items.map((item) => item.relPath);
    check('artifact: list includes nested files',
      rels.includes('report.md') && rels.includes('sub/data.csv') && rels.includes('shot.png'),
      JSON.stringify(rels));
    check('artifact: list excludes uploads/hidden/symlink',
      !rels.some((r) => r.startsWith('uploads/') || r === '.hidden' || r === 'link.txt'));
    const byRel = new Map(items.map((item) => [item.relPath, item]));
    check('artifact: kind mapping',
      byRel.get('report.md')?.kind === 'document'
      && byRel.get('sub/data.csv')?.kind === 'data'
      && byRel.get('shot.png')?.kind === 'image');
    const id1 = byRel.get('report.md')?.id;
    const id2 = store.list(ctx).find((i) => i.relPath === 'report.md')?.id;
    check('artifact: id is stable 12-hex', Boolean(id1) && id1 === id2 && /^[0-9a-f]{12}$/.test(id1));

    const readMd = store.read(ctx, 'report.md');
    check('artifact: read returns buffer/name/mime',
      readMd.ok && readMd.buffer.toString('utf8').includes('hello v47')
      && readMd.name === 'report.md' && String(readMd.mime).includes('text/markdown'));
    const readNested = store.read(ctx, 'sub/data.csv');
    check('artifact: read nested file',
      readNested.ok && readNested.buffer.toString('utf8') === 'a,b\n1,2\n'
      && String(readNested.mime).includes('text/csv'));
    const badPaths = ['../outside-secret.txt', '/etc/passwd', 'sub/../../x', ''];
    const badResults = [];
    for (const bad of badPaths) badResults.push(store.read(ctx, bad));
    check('artifact: path traversal / absolute paths rejected',
      badResults.every((r) => r.ok === false && r.error === 'INVALID_PATH'),
      JSON.stringify(badResults.map((r) => r.error)));
    const missing = store.read(ctx, 'missing.md');
    check('artifact: missing -> NOT_FOUND', missing.ok === false && missing.error === 'NOT_FOUND');
    const linkRead = store.read(ctx, 'link.txt');
    check('artifact: symlink outside workspace -> FORBIDDEN',
      linkRead.ok === false && linkRead.error === 'FORBIDDEN', JSON.stringify(linkRead));

    const removed = store.remove(ctx, 'report.md');
    check('artifact: remove deletes file',
      removed.ok && removed.relPath === 'report.md'
      && !fs.existsSync(path.join(expectedWorkspace, 'report.md')));
    const removedAgain = store.remove(ctx, 'report.md');
    check('artifact: remove missing -> NOT_FOUND',
      removedAgain.ok === false && removedAgain.error === 'NOT_FOUND');
    const badRemove = store.remove(ctx, '../outside-secret.txt');
    check('artifact: remove traversal -> INVALID_PATH',
      badRemove.ok === false && badRemove.error === 'INVALID_PATH' && fs.existsSync(outsideFile));
  }

  // ---- 6) CompactionStore -------------------------------------------------
  {
    const { CompactionStore } = await importRepo('mirror-gateway/compaction/store.js');
    const store = new CompactionStore();
    const ctx = { tenantId: 't1', userId: 'u-compact', conversationId: 'c-compact' };
    check('compaction: empty prefix is empty string', store.prefix(ctx) === '');
    const empty = store.save(ctx, { summary: '   ' });
    check('compaction: empty summary not saved', empty === null && store.latest(ctx) === null);

    const first = store.save(ctx, {
      summary: 'first checkpoint summary', method: 'auto', sourceMessages: 12, sourceChars: 345,
    });
    check('compaction: save normalizes entry',
      first && first.id && first.summary === 'first checkpoint summary' && first.method === 'auto'
      && first.sourceMessages === 12 && first.sourceChars === 345 && Boolean(first.createdAt));
    const second = store.save(ctx, { summary: 'second checkpoint summary', method: 'manual' });
    check('compaction: latest is newest',
      store.latest(ctx)?.summary === 'second checkpoint summary');
    const list = store.list(ctx);
    check('compaction: list newest-first',
      list.length === 2 && list[0].summary === 'second checkpoint summary'
      && list[1].summary === 'first checkpoint summary');

    const prefix = store.prefix(ctx);
    check('compaction: prefix contains marker + latest summary',
      prefix.includes('[上下文压缩记录]') && prefix.includes('<compacted-summary>')
      && prefix.includes('second checkpoint summary') && prefix.includes('</compacted-summary>')
      && !prefix.includes('first checkpoint summary'),
      prefix.slice(0, 160).replace(/\n/g, '\\n'));
    const otherCtx = { ...ctx, conversationId: 'c-compact-other' };
    const otherUser = { ...ctx, userId: 'u-compact-other' };
    check('compaction: conversation isolation', store.latest(otherCtx) === null && store.prefix(otherCtx) === '');
    check('compaction: user isolation', store.latest(otherUser) === null);

    const reloaded = new CompactionStore();
    check('compaction: persisted across reload',
      reloaded.latest(ctx)?.summary === 'second checkpoint summary');
    check('compaction: clear removes conversation',
      store.clear(ctx) === true && store.latest(ctx) === null && store.prefix(ctx) === ''
      && store.clear(ctx) === false);
  }
} catch (error) {
  fatal = error;
  check('v47 store harness completed without exception', false, error?.stack || String(error));
} finally {
  // Cleanup: only the unique workspace tree created above and the temp data dir.
  try {
    if (artWorkspace === path.join(REPO, '.agent-workspaces', 'default', user, artConv)) {
      fs.rmSync(artWorkspace, { recursive: true, force: true });
      try { fs.rmdirSync(artUserDir); } catch { /* not empty or absent */ }
    }
  } catch { /* best effort */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n== v47 store regression: ${results.length - failed.length}/${results.length} passed ==`);
if (fatal) console.error(`fatal: ${fatal?.stack || fatal}`);
process.exit(failed.length ? 1 : 0);
