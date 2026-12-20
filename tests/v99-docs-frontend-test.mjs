// v99-docs-frontend-test.mjs — offline regression for the R3 sidebar Docs UI.
//
// Covers, without a live gateway or browser:
//   - i18n: docs.* / activity.tab.docs exist in zh+en with identical key sets,
//     every literal t('...') in app.js + components resolves in Chinese;
//   - api-client: listDocs / readDoc / saveDoc / docDiff / reviewDoc /
//     rawDocUrl hit the COEDIT-DESIGN §5.1 docId routes with identity headers,
//     parse 409 STALE_REVISION payloads, and fetch raw bytes as an auth Blob;
//   - pure docs helpers: kind classification (md/code/python/text/pdf),
//     normalizeDoc (pendingReviewRevision / pendingAiRevision aliases,
//     readOnly/editable), line numbers, byte sizes, actor labels,
//     STALE_REVISION payload -> conflict model;
//   - static wiring: CSP frame-src 'self' blob:, v99-docs.css link + 5th-tab
//     layout, body-level viewer dialog semantics, no innerHTML / iframe
//     sandbox, app.js attach + Escape + conversation-switch teardown.
//
// Run: node tests/v99-docs-frontend-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

let checks = 0;
let failed = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${String(detail).slice(0, 400)}` : ''}`);
}

try {
  const i18n = await import(new URL('../web/js/i18n.js', import.meta.url).href);
  const apiMod = await import(new URL('../web/js/net/api-client.js', import.meta.url).href);
  const viewer = await import(new URL('../web/js/components/docs-viewer.js', import.meta.url).href);
  const panel = await import(new URL('../web/js/components/docs-panel.js', import.meta.url).href);
  const { createApiClient, ApiError } = apiMod;

  // ---- 1) i18n -------------------------------------------------------------
  {
    const zh = i18n.dictionaries.zh;
    const en = i18n.dictionaries.en;
    check('i18n: zh/en key sets are identical', JSON.stringify(Object.keys(zh).sort()) === JSON.stringify(Object.keys(en).sort()));
    check('i18n: activity.tab.docs exists in zh/en', zh['activity.tab.docs'] === '文档' && en['activity.tab.docs'] === 'Docs');
    const required = [
      'docs.title', 'docs.empty', 'docs.loading', 'docs.error', 'docs.retry',
      'docs.readonly', 'docs.untracked', 'docs.by.user', 'docs.by.ai', 'docs.by.external',
      'docs.rev', 'docs.edit', 'docs.preview', 'docs.save', 'docs.saving', 'docs.saved',
      'docs.unsaved', 'docs.editorAria', 'docs.pdfFallback', 'docs.pdfTitle',
      'docs.remoteUpdated', 'docs.remoteUpdated.viewChanges',
      'docs.conflict.title', 'docs.conflict.message', 'docs.conflict.loadLatest',
      'docs.conflict.overwrite', 'docs.conflict.keepMine', 'docs.conflict.confirmOverwrite',
      'docs.conflict.confirmDiscard', 'docs.conflict.diffTitle',
      'docs.review.aiPending', 'docs.review.keep', 'docs.review.keepDone', 'docs.review.undo',
      'docs.undoAi', 'docs.undoAi.confirm', 'docs.undoAi.conflict', 'docs.undoAi.done',
      'docs.diff.title', 'docs.diff.truncated', 'docs.diff.show', 'docs.diff.hide',
      'docs.saveFailed', 'docs.tooLarge', 'docs.notFound', 'docs.aiBadge',
      'docs.unsavedLeaveTitle', 'docs.unsavedLeaveMessage', 'docs.unsavedLeaveConfirm',
      'docs.kind.md', 'docs.kind.code', 'docs.kind.python', 'docs.kind.text', 'docs.kind.pdf',
    ];
    const missing = required.filter((key) => !(key in zh) || !(key in en));
    check('i18n: required docs keys exist in both locales', missing.length === 0, missing.join(','));
    const empty = Object.keys(zh).filter((key) => !String(zh[key]).length || !String(en[key]).length);
    check('i18n: no empty zh/en values', empty.length === 0, empty.join(','));

    const files = [
      'web/js/app.js',
      ...fs.readdirSync(path.join(REPO, 'web/js/components')).filter((name) => name.endsWith('.js')).map((name) => `web/js/components/${name}`),
    ];
    const used = new Set();
    for (const rel of files) {
      const source = read(rel);
      for (const match of source.matchAll(/\bt\(\s*'([^']+)'/g)) used.add(match[1]);
      for (const match of source.matchAll(/\bt\(\s*"([^"]+)"/g)) used.add(match[1]);
    }
    const missingLiteral = [...used].filter((key) => !(key in zh));
    check('i18n: every literal t(key) exists in Chinese', missingLiteral.length === 0, missingLiteral.join(','));
    const docsKeys = Object.keys(zh).filter((key) => key.startsWith('docs.') || key === 'activity.tab.docs');
    check('i18n: docs key family is broad', docsKeys.length >= 60, `count=${docsKeys.length}`);
    // Keys used through dynamic lookups / helper keys must all exist.
    const dynamic = ['docs.kind.md', 'docs.kind.code', 'docs.kind.python', 'docs.kind.text', 'docs.kind.pdf', 'docs.kind.other'];
    check('i18n: kind labels cover md/code/python/text/pdf/other', dynamic.every((key) => key in zh && key in en));
  }

  // ---- 2) docs pure helpers ------------------------------------------------
  {
    const kindCases = [
      [{ kind: 'md', relPath: 'notes/plan.md' }, 'md'],
      [{ kind: 'code', relPath: 'src/app.js' }, 'code'],
      [{ kind: 'code', relPath: 'scripts/tool.py' }, 'python'],
      [{ relPath: 'script.PY' }, 'python'],
      [{ kind: 'text', relPath: 'data/config.yaml' }, 'text'],
      [{ kind: 'pdf', relPath: 'uploads/paper.pdf' }, 'pdf'],
      [{ kind: 'text', relPath: 'notes/readme.md' }, 'md'],
      [{ kind: '', relPath: 'blob.weird' }, 'other'],
    ];
    const kindBad = kindCases.filter(([doc, expected]) => viewer.docKindOf(doc) !== expected);
    check('helpers: docKindOf classifies md/code/python/text/pdf', kindBad.length === 0, JSON.stringify(kindBad));

    const md = viewer.normalizeDoc({
      docId: 'doc_1', relPath: 'notes/plan.md', kind: 'md', editable: true, readOnly: false,
      tracked: true, headRevision: 4, contentHash: 'sha256:x', size: 1200, updatedAt: '2026-12-20T10:00:00Z',
      updatedBy: 'ai', pendingAiRevision: 4, pendingReview: true, content: '# hi',
    });
    check(
      'helpers: normalizeDoc keeps detail fields and pending aliases',
      md.docId === 'doc_1' && md.name === 'plan.md' && md.kind === 'md' && md.headRevision === 4
        && md.editable === true && md.pendingReviewRevision === 4 && md.pendingReview === true
        && md.content === '# hi' && md.updatedBy === 'ai' && md.size === 1200,
      JSON.stringify(md),
    );
    const pdf = viewer.normalizeDoc({ docId: 'doc_pdf', relPath: 'uploads/a.pdf', kind: 'pdf', editable: false, readOnly: true, tracked: false, headRevision: null });
    check('helpers: PDF is read-only and untracked', pdf.kind === 'pdf' && pdf.editable === false && pdf.readOnly === true && pdf.tracked === false && pdf.headRevision === null);
    const untracked = viewer.normalizeDoc({ docId: 'doc_new', relPath: 'new.txt', kind: 'text', editable: true, tracked: false, headRevision: null });
    check('helpers: untracked text stays editable with headRevision null', untracked.editable === true && untracked.tracked === false && untracked.headRevision === null);
    const fallbackHandle = viewer.normalizeDoc({ relPath: 'a/b.md', name: 'b.md', kind: 'md' });
    check('helpers: docHandle falls back to relPath when docId is absent', fallbackHandle.docId === 'a/b.md');
    const pendingAlias = viewer.normalizeDoc({ docId: 'x', pendingReviewRevision: null, pendingAiRevision: 6, pendingReview: true });
    check('helpers: pendingAiRevision alias is normalized', pendingAlias.pendingReviewRevision === 6 && pendingAlias.pendingReview === true);
    const listOnly = viewer.normalizeDoc({ docId: 'y', kind: 'md', headRevision: 1, editable: true, readOnly: false, pendingReview: false });
    check('helpers: list item without content normalizes to empty content', listOnly.content === '' && listOnly.hasContent === false);

    check('helpers: lineNumbersFor counts lines', viewer.lineNumbersFor('a\nb\nc') === '1\n2\n3' && viewer.lineNumbersFor('') === '1' && viewer.lineNumbersFor('x\ny') === '1\n2');
    check('helpers: formatBytes formats B/KB/MB', viewer.formatBytes(512) === '512 B' && viewer.formatBytes(2048) === '2.0 KB' && viewer.formatBytes(2 * 1024 * 1024) === '2.0 MB');
    check(
      'helpers: actor labels map user/ai/external/initial',
      viewer.docsActorLabel('user') === '你' && viewer.docsActorLabel('ai') === 'AI'
        && viewer.docsActorLabel('external') === '外部' && viewer.docsActorLabel('initial') === '初始'
        && viewer.docsActorLabel('') === '',
    );
  }

  // ---- 3) STALE_REVISION conflict model -------------------------------------
  {
    const stalePayload = {
      ok: false, error: 'STALE_REVISION', message: 'changed',
      currentRevision: 7, currentContentHash: 'sha256:new', currentContent: 'latest',
      changesSinceBase: [
        { revision: 6, actor: 'user', summary: 's', hunks: [{ oldStart: 1, oldEnd: 2, newStart: 1, newEnd: 2, oldText: 'a', newText: 'b' }] },
        { revision: 7, actor: 'ai', summary: 't', hunks: [] },
      ],
    };
    const conflict = viewer.conflictFromError({ status: 409, code: 'STALE_REVISION', payload: stalePayload });
    check(
      'conflict: 409 payload maps currentRevision/changes/content',
      conflict.currentRevision === 7 && conflict.currentContentHash === 'sha256:new'
        && conflict.currentContent === 'latest' && conflict.changes.length === 2
        && conflict.changes[0].revision === 6 && conflict.message === 'changed',
      JSON.stringify(conflict),
    );
    const conflictNoPayload = viewer.conflictFromError({ status: 409, code: 'STALE_REVISION' });
    check('conflict: missing payload degrades safely', conflictNoPayload.currentRevision === null && conflictNoPayload.changes.length === 0);
    const alt = viewer.conflictFromError({ payload: { revision: 9, changes: [{ revision: 8 }] } });
    check('conflict: revision/changes fallbacks are accepted', alt.currentRevision === 9 && alt.changes.length === 1);
  }

  // ---- 4) api-client docs methods -------------------------------------------
  {
    const identity = {
      headers: () => ({
        'X-User-Id': 'u1', 'X-Tenant-Id': 't1', 'X-Conversation-Id': 'c1', 'X-Session-Token': 'tok',
      }),
    };
    const calls = [];
    const queue = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      const next = queue.shift();
      if (!next) throw new Error('unexpected fetch ' + url);
      return next;
    };
    const jsonResponse = (status, payload) => {
      const text = payload === undefined ? '' : JSON.stringify(payload);
      return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
        text: async () => text,
        blob: async () => new Blob([text], { type: 'application/json' }),
      };
    };
    const api = createApiClient({ fetchImpl, identity });

    check('api: docs methods exist', ['listDocs', 'readDoc', 'saveDoc', 'docDiff', 'reviewDoc', 'rawDocUrl'].every((name) => typeof api[name] === 'function'));
    check('api: existing methods remain', typeof api.listArtifacts === 'function' && typeof api.downloadArtifact === 'function' && typeof api.request === 'function');

    // listDocs
    queue.push(jsonResponse(200, { ok: true, docs: [{ docId: 'd1' }] }));
    const list = await api.listDocs('conv 1');
    check(
      'api: listDocs GET /api/mirror/docs?conversationId= with identity headers',
      list.ok === true && list.docs.length === 1
        && calls[0].url === '/api/mirror/docs?conversationId=conv%201'
        && calls[0].init.method === 'GET'
        && calls[0].init.headers['X-User-Id'] === 'u1'
        && calls[0].init.headers['X-Tenant-Id'] === 't1'
        && calls[0].init.headers['X-Conversation-Id'] === 'c1'
        && calls[0].init.headers['X-Session-Token'] === 'tok'
        && calls[0].init.headers.Accept === 'application/json'
        && calls[0].init.cache === 'no-store',
      JSON.stringify(calls[0]),
    );

    // readDoc
    queue.push(jsonResponse(200, { ok: true, doc: { docId: 'd/1', content: 'x' } }));
    const detail = await api.readDoc('d/1');
    check(
      'api: readDoc GET /api/mirror/docs/:docId (encoded, token header)',
      detail.doc.content === 'x' && calls[1].url === '/api/mirror/docs/d%2F1' && calls[1].init.method === 'GET'
        && calls[1].init.headers['X-Session-Token'] === 'tok',
      JSON.stringify(calls[1]),
    );

    // saveDoc
    queue.push(jsonResponse(200, { ok: true, revision: 4, headRevision: 4, contentHash: 'sha256:n', hunks: [], actor: 'user' }));
    const saved = await api.saveDoc('d1', { baseRevision: 3, content: 'new', clientEditId: 'e1', summary: 's' });
    const saveBody = JSON.parse(calls[2].init.body);
    check(
      'api: saveDoc PUT /api/mirror/docs/:docId {baseRevision, content}',
      saved.revision === 4 && calls[2].url === '/api/mirror/docs/d1' && calls[2].init.method === 'PUT'
        && saveBody.baseRevision === 3 && saveBody.content === 'new' && saveBody.clientEditId === 'e1' && saveBody.summary === 's'
        && calls[2].init.headers['Content-Type'] === 'application/json',
      JSON.stringify(saveBody),
    );
    // saveDoc omits optional fields when absent
    queue.push(jsonResponse(200, { ok: true, revision: 5 }));
    await api.saveDoc('d1', { baseRevision: 4, content: '' });
    check('api: saveDoc sends only baseRevision/content when optional fields are absent', calls[3].init.body === JSON.stringify({ baseRevision: 4, content: '' }), calls[3].init.body);

    // docDiff
    queue.push(jsonResponse(200, { ok: true, headRevision: 7, changes: [] }));
    const changes = await api.docDiff('d1', 5);
    check('api: docDiff GET /api/mirror/docs/:docId/changes?since=N', changes.headRevision === 7 && calls[4].url === '/api/mirror/docs/d1/changes?since=5' && calls[4].init.method === 'GET', calls[4].url);
    queue.push(jsonResponse(200, { ok: true, headRevision: 7, changes: [] }));
    await api.docDiff('d1', undefined);
    check('api: docDiff without since omits the query', calls[5].url === '/api/mirror/docs/d1/changes', calls[5].url);

    // reviewDoc keep / undo / invalid
    queue.push(jsonResponse(200, { ok: true, acceptedRevision: 7, headRevision: 7 }));
    const kept = await api.reviewDoc('d1', 7, 'keep');
    check(
      'api: reviewDoc keep POST /accept {revision}',
      kept.acceptedRevision === 7 && calls[6].url === '/api/mirror/docs/d1/accept' && calls[6].init.method === 'POST'
        && JSON.parse(calls[6].init.body).revision === 7,
      JSON.stringify(calls[6]),
    );
    queue.push(jsonResponse(200, { ok: true, revision: 8, content: 'old', revertedRevisionId: 7 }));
    const undone = await api.reviewDoc('d1', 7, 'undo');
    check(
      'api: reviewDoc undo POST /revert {revision}',
      undone.revision === 8 && calls[7].url === '/api/mirror/docs/d1/revert' && calls[7].init.method === 'POST'
        && JSON.parse(calls[7].init.body).revision === 7,
      calls[7].url,
    );
    const before = calls.length;
    let invalidAction = null;
    try {
      await api.reviewDoc('d1', 7, 'bogus');
    } catch (error) {
      invalidAction = error;
    }
    check(
      'api: reviewDoc rejects an unknown action without fetching',
      invalidAction instanceof ApiError && invalidAction.code === 'INVALID_ACTION' && calls.length === before,
      invalidAction ? `${invalidAction.code}` : 'no error',
    );

    // saveDoc 409 STALE_REVISION -> ApiError with payload preserved
    queue.push(jsonResponse(409, {
      ok: false, error: 'STALE_REVISION', message: 'changed', retryable: false,
      currentRevision: 7, currentContentHash: 'sha256:n',
      changesSinceBase: [{ revision: 6, actor: 'user', hunks: [] }],
    }));
    let stale = null;
    try {
      await api.saveDoc('d1', { baseRevision: 3, content: 'mine' });
    } catch (error) {
      stale = error;
    }
    check(
      'api: 409 STALE_REVISION throws ApiError with status/code/payload',
      stale instanceof ApiError && stale.status === 409 && stale.code === 'STALE_REVISION'
        && stale.payload.currentRevision === 7 && stale.payload.changesSinceBase.length === 1,
      stale ? JSON.stringify({ status: stale.status, code: stale.code }) : 'no error',
    );
    const staleConflict = viewer.conflictFromError(stale);
    check('api/conflict: ApiError payload feeds the conflict dialog model', staleConflict.currentRevision === 7 && staleConflict.changes.length === 1);

    // rawDocUrl: authenticated Blob fetch -> blob: URL
    const hadCreate = typeof URL.createObjectURL === 'function';
    const hadRevoke = typeof URL.revokeObjectURL === 'function';
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:v99-test-pdf';
    URL.revokeObjectURL = () => {};
    try {
      const pdfBytes = '%PDF-1.4\n%%EOF\n';
      queue.push({
        ok: true,
        status: 200,
        headers: {
          get: (name) => {
            const key = String(name).toLowerCase();
            if (key === 'content-type') return 'application/pdf';
            if (key === 'content-disposition') return "inline; filename*=UTF-8''paper.pdf";
            return null;
          },
        },
        text: async () => pdfBytes,
        blob: async () => new Blob([pdfBytes], { type: 'application/pdf' }),
      });
      const raw = await api.rawDocUrl('d1');
      const rawCall = calls[calls.length - 1];
      check(
        'api: rawDocUrl GET /api/mirror/docs/:docId/raw with identity headers and Blob URL',
        raw.url === 'blob:v99-test-pdf' && raw.contentType === 'application/pdf' && raw.filename === 'paper.pdf'
          && raw.size === pdfBytes.length && rawCall.url === '/api/mirror/docs/d1/raw' && rawCall.init.method === 'GET'
          && rawCall.init.headers['X-Session-Token'] === 'tok' && rawCall.init.headers['X-User-Id'] === 'u1'
          && rawCall.init.headers.Accept.includes('application/pdf'),
        JSON.stringify({ url: raw.url, contentType: raw.contentType, filename: raw.filename, size: raw.size, call: rawCall.url }),
      );
    } finally {
      if (hadCreate) URL.createObjectURL = originalCreate; else delete URL.createObjectURL;
      if (hadRevoke) URL.revokeObjectURL = originalRevoke; else delete URL.revokeObjectURL;
    }

    // rawDocUrl error path
    queue.push(jsonResponse(404, { ok: false, error: 'DOC_NOT_FOUND', message: 'missing' }));
    let rawError = null;
    try {
      await api.rawDocUrl('missing');
    } catch (error) {
      rawError = error;
    }
    check('api: rawDocUrl propagates DOC_NOT_FOUND as ApiError', rawError instanceof ApiError && rawError.status === 404 && rawError.code === 'DOC_NOT_FOUND', rawError ? rawError.code : 'no error');
    // Only docId routes (COEDIT-DESIGN §5.1), no legacy path-based endpoints.
    check(
      'api: docs calls use docId routes, not /docs/save or /docs/review',
      calls.every((call) => !/\/api\/mirror\/docs\/(save|review|raw\?|content\?)/.test(call.url)),
      calls.map((call) => call.url).join(','),
    );
  }

  // ---- 5) static wiring / safety -------------------------------------------
  {
    const viewerSrc = read('web/js/components/docs-viewer.js');
    const panelSrc = read('web/js/components/docs-panel.js');
    const appSrc = read('web/js/app.js');
    const indexHtml = read('web/index.html');
    const css = read('web/css/v99-docs.css');

    check('viewer: reuses the existing markdown renderer', /import \{ renderMarkdown \} from '\.\.\/utils\/markdown\.js'/.test(viewerSrc) && viewerSrc.includes('renderMarkdown('));
    check('viewer: code editor is a textarea with a line-number gutter', viewerSrc.includes("'textarea'") && viewerSrc.includes('docs-editor__gutter') && viewerSrc.includes('lineNumbersFor(') && viewerSrc.includes('onEditorScroll'));
    check('viewer: Ctrl/Cmd+S save shortcut is wired', viewerSrc.includes("toLowerCase() === 's'") && viewerSrc.includes('void save()'));
    check('viewer: PDF uses iframe with blob URL and visible fallback', viewerSrc.includes("'iframe'") && viewerSrc.includes('frame.src = state.pdf.url') && viewerSrc.includes("'docs.pdfFallback'") && /openPdfInNewTab/.test(viewerSrc));
    check('viewer: iframe is never sandboxed (browser PDF viewer would be blocked)', !/sandbox\s*=/.test(viewerSrc) && !/setAttribute\(\s*'sandbox'/.test(viewerSrc));
    check('viewer: raw blob URLs are revoked on close/switch', viewerSrc.includes('revokeObjectURL') && viewerSrc.includes('revokePdfUrl()'));
    check('viewer: dialog semantics + focus trap + Esc', viewerSrc.includes("role: 'dialog'") && viewerSrc.includes("'aria-modal': 'true'") && viewerSrc.includes("'aria-labelledby'") && viewerSrc.includes('function trapFocus') && viewerSrc.includes("key === 'Escape'"));
    check('viewer: 409 conflict dialog offers load latest / overwrite / keep draft', viewerSrc.includes("mk('loadLatest', 'docs.conflict.loadLatest'") && viewerSrc.includes("mk('overwrite', 'docs.conflict.overwrite'") && viewerSrc.includes("mk('keep', 'docs.conflict.keepMine'") && viewerSrc.includes('currentRevision'));
    check('viewer: overwrite re-saves with conflict.currentRevision', viewerSrc.includes('const baseRevision = state.conflict.currentRevision'));
    check('viewer: dirty drafts are never replaced by remote updates', /state\.dirty[\s\S]{0,400}state\.remote = \{/.test(viewerSrc) && viewerSrc.includes('if (!state.dirty)') && viewerSrc.includes('renderChanges('));
    check('viewer: AI pending review bar Keep/Undo', viewerSrc.includes("'review-keep'") && viewerSrc.includes("'review-undo'") && viewerSrc.includes("reviewDoc(docId, revision, 'keep')") && viewerSrc.includes("reviewDoc(docId, revision, 'undo')"));
    check('viewer: change polling uses docDiff since the local head', viewerSrc.includes('DOC_VIEWER_POLL_MS = 5000') && viewerSrc.includes('ctx.api.docDiff(docId, since)'));
    check('viewer/panel: no innerHTML / srcdoc', !/innerHTML/.test(viewerSrc) && !/innerHTML/.test(panelSrc) && !/srcdoc/.test(viewerSrc) && !/srcdoc/.test(panelSrc));
    check('viewer/panel: both import i18n and use t()', /from '\.\.\/i18n\.js'/.test(viewerSrc) && /from '\.\.\/i18n\.js'/.test(panelSrc) && /\bt\(/.test(viewerSrc) && /\bt\(/.test(panelSrc));

    check('panel: attachDocsTab decorates the activity page with a 5th tab', panelSrc.includes('export function attachDocsTab') && panelSrc.includes("`${idPrefix}-tab-docs`") && panelSrc.includes('aria-selected') && panelSrc.includes("role: 'tab'"));
    check('panel: docs update path bypasses the activity-page content rebuild', panelSrc.includes('if (docsActive)') && panelSrc.includes('return;') && panelSrc.includes('rawUpdate(state)'));
    check('panel: only markdown on active+visible polls the docs list', panelSrc.includes('active && visible') && panelSrc.includes('DOCS_POLL_MS = 5000') && panelSrc.includes('stopPolling()'));
    check('panel: list items expose docId and AI badge', panelSrc.includes('dataset: { docId: doc.docId') && panelSrc.includes('docs.aiBadge'));
    check('panel: five-tab roving keyboard nav (capture phase) + wrap', panelSrc.includes("segBar.addEventListener('keydown', onSegKeydownCapture, true)") && panelSrc.includes("key === 'ArrowRight'"));
    check('panel: safe fallback when the activity page DOM is unexpected', panelSrc.includes('if (!segBar || !content) return page;'));
    {
      const fakePage = { el: { querySelector: () => null }, update() {}, setSegment() {} };
      let same = false;
      try { same = panel.attachDocsTab(fakePage, {}) === fakePage; } catch { same = false; }
      check('panel: attachDocsTab returns the original page when DOM nodes are missing', same);
    }

    check('app: both activity-page instances are decorated with distinct idPrefix', /attachDocsTab\(\s*createActivityPage\(ctx, \{ idPrefix: 'overlay-activity' \}\)/.test(appSrc) && /attachDocsTab\(\s*createActivityPage\(ctx, \{ idPrefix: 'activity' \}\)/.test(appSrc));
    check('app: visibility callback keeps only the on-screen instance active', appSrc.includes("visible: (state) => !isDesktop() && Boolean(state.ui.activityOpen)") && appSrc.includes("visible: (state) => isDesktop() && state.ui.rightPanelVisible !== false"));
    check('app: viewer closed on locale remount, conversation switch, new conversation and user switch', (appSrc.match(/destroyDocsViewer\(\)/g) || []).length >= 4);
    check('app: global Escape handler defers to an open docs viewer', appSrc.includes('if (isDocsViewerOpen()) return;'));
    check('app: shell teardown destroys the docs wrappers', /activityPage && typeof activityPage\.destroy === 'function'/.test(appSrc) && /desktopActivityPage && typeof desktopActivityPage\.destroy === 'function'/.test(appSrc));

    const csp = /http-equiv="Content-Security-Policy"[\s\S]*?content="([^"]+)"/.exec(indexHtml);
    const cspText = csp ? csp[1] : '';
    check('html: CSP adds frame-src self+blob without losing existing directives', cspText.includes("frame-src 'self' blob:") && cspText.includes("default-src 'self'") && cspText.includes("script-src 'self'") && cspText.includes("object-src 'none'") && cspText.includes("frame-ancestors 'none'") && cspText.includes("connect-src 'self' ws: wss:") && cspText.includes("worker-src 'self' blob:"));
    const csps = indexHtml.match(/http-equiv="Content-Security-Policy"/g) || [];
    check('html: exactly one CSP meta remains', csps.length === 1, `count=${csps.length}`);
    check('html: v99-docs.css linked after v88-trace.css', /v88-trace\.css[\s\S]*?v99-docs\.css/.test(indexHtml) && indexHtml.includes('href="./css/v99-docs.css"'));

    check('css: 5th Docs tab spans the full row in the desktop 2x2 grid', /\.desktop-activity-panel \.activity-seg__btn--docs\s*\{[^}]*grid-column:\s*1 \/ -1/.test(css));
    check('css: overlay instance wraps 4 + Docs row', /#activity-slot \.activity-seg\s*\{[^}]*flex-wrap:\s*wrap/.test(css) && /#activity-slot \.activity-seg__btn--docs\s*\{[^}]*flex:\s*1 1 100%/.test(css));
    check('css: viewer layer sits above sheet(60) and below toast(95)', /\.docs-viewer-layer\s*\{[^}]*z-index:\s*70/.test(css) && /\.docs-viewer-layer\s*\{[^}]*position:\s*fixed/.test(css));
    check('css: avatar/name/status hidden in docs mode', css.includes('.activity-page.is-docs .activity-avatar-wrap') && css.includes('.activity-page.is-docs .activity-name') && css.includes('.activity-page.is-docs .activity-status'));
    check('css: [hidden] overrides for flexed docs nodes', /\.docs-viewer__foot\[hidden\]/.test(css) && /\.docs-conflict\[hidden\]/.test(css));
    check('css: code/editor monospace + gutter + pdf + conflict styles exist', css.includes('.docs-editor__gutter') && css.includes('.docs-code__gutter') && css.includes('.docs-pdf') && css.includes('.docs-conflict__panel') && css.includes('.docs-diff__line--del') && css.includes('.docs-diff__line--add'));
    check('css: no horizontal-overflow tab rules (nowrap labels kept)', /\.activity-seg__btn--docs/.test(css) && !/activity-seg__btn--docs[^{]*\{[^}]*text-overflow:\s*ellipsis/.test(css));
  }
} catch (error) {
  check('harness completed without exception', false, error?.stack || String(error));
}

console.log(`\n== v99 docs frontend: ${checks - failed}/${checks} passed ==`);
process.exit(failed === 0 ? 0 : 1);
