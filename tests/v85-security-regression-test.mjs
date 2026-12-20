// v85-security-regression-test.mjs — offline security/isolation regression
// for the fixed red-team findings (v77/v78/v80/v82/v83), unit/pure-function
// layer only. No live gateway (:8790), no real model, no network, no bwrap.
//
// Every assertion is tagged with the finding it guards and the layer:
//   [v77-ssrf]                 browser/input URL validation (system)
//   [v78-limit-clamp]          script sandbox per-run limit clamp (system)
//   [v78-approval-precedence]  explicit never > conversation grant > auto (system)
//   [v80-trace-id]             HMAC trace id verify/owner/chain (system)
//   [v81-full-egress]          full-egress private/metadata deny (system)
//   [v82-mcp-token]            task-scoped MCP capability token (system)
//   [v83-h1fix]                DSH env allowlist + literal MCP patch (system)
//   [v83-upload-path]          attachments[].path ownership (system)
//
// The v82 knowledge conversation-scope regression (T17) already lives in
// tests/v82-knowledge-scope-test.mjs and is intentionally not duplicated here.
//
// Run: node tests/v85-security-regression-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v85-sec-unit-'));
const dataDir = path.join(tmpRoot, 'data');
const workspacesRoot = path.join(tmpRoot, 'ws');
const dshHome = path.join(tmpRoot, 'dsh-home');
const modelEnvFile = path.join(tmpRoot, 'model.env');
const UNIT_SECRET = 'v85-unit-mirror-token-secret-0123456789abcdef';
const MODEL_KEY_CANARY = 'v85-MODEL-ENV-KEY-CANARY';
const HOST_KEY_CANARY = 'v85-HOST-ENV-KEY-CANARY';

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspacesRoot, { recursive: true });
fs.mkdirSync(dshHome, { recursive: true });
fs.writeFileSync(
  modelEnvFile,
  `DEEPSEEK_API_KEY=${MODEL_KEY_CANARY}\nDEEPSEEK_BASE_URL=http://127.0.0.1:9/v1\n`,
  { mode: 0o600 },
);

// Configure BEFORE importing gateway modules: config.js snapshots MIRROR_*.
process.env.MIRROR_DATA_DIR = dataDir;
process.env.MIRROR_WORKSPACES_ROOT = workspacesRoot;
process.env.MIRROR_DSH_HOME = dshHome;
process.env.MIRROR_MODEL_ENV = modelEnvFile;
process.env.MIRROR_TOKEN_SECRET = UNIT_SECRET;
process.env.MIRROR_MCP_SOCKET = path.join(tmpRoot, 'mcp.sock');
process.env.MIRROR_DSH_BIN = '/bin/true';
process.env.MIRROR_DSH_SANDBOX = 'on';
process.env.MIRROR_HOST = '127.0.0.1';
process.env.MIRROR_PORT = '8799';
process.env.DEEPSEEK_API_KEY = HOST_KEY_CANARY;
process.env.MUSE_MCP_TOKEN = 'v85-host-mcp-token-canary';
process.env.MUSE_BROWSER_SESSION_TOKEN = 'v85-host-browser-token-canary';

const importRepo = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);

let checks = 0;
let failed = 0;
const failures = [];
async function check(label, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`PASS ${checks} - ${label}`);
  } catch (error) {
    failed += 1;
    failures.push({ label, error });
    console.log(`FAIL ${checks} - ${label}`);
    console.log(`     ${String(error?.stack || error).split('\n').slice(0, 3).join('\n     ')}`);
  }
}

let trace;
let urlValidator;
let sandbox;
let approvalScopes;
let runner;
let uploads;

try {
  trace = await importRepo('mirror-gateway/trace-id.js');
  urlValidator = await importRepo('mirror-gateway/input-validator.js');
  sandbox = await importRepo('mirror-gateway/script-sandbox.js');
  approvalScopes = await importRepo('mirror-gateway/approval-scopes.js');
  runner = await importRepo('mirror-gateway/agent-core/agent-runner.js');
  uploads = await importRepo('mirror-gateway/uploads/store.js');

  const {
    TraceIdService, deriveTraceId, verifyTraceId, parseTraceId,
  } = trace;
  const {
    validateUrl, UrlValidationError, isBlockedIp, isBlockedHostname,
  } = urlValidator;
  const {
    isNetworkAllowed, classifyFullNetworkRequest, isPrivateAddress,
    runScript, DEFAULT_LIMITS,
  } = sandbox;
  const { ApprovalScopeStore } = approvalScopes;
  const { buildDshEnv, issueMcpToken, verifyMcpToken, renderMcpBrowserPatch } = runner;
  const { validateAttachmentPath } = uploads;

  // =========================================================================
  // 1) Trace IDs (v80-hashid): verifyTraceId rejects forged ids; owner scope
  //    and parent chain are enforced.
  // =========================================================================
  const traceSvc = new TraceIdService({ secret: UNIT_SECRET, warn: false });
  const ctxAlice = { tenantId: 'default', userId: 'alice', conversationId: 'conv-a' };
  const ctxBob = { tenantId: 'default', userId: 'bob', conversationId: 'conv-b' };
  const convTrace = traceSvc.conversationTraceId(ctxAlice);
  const taskTrace = traceSvc.taskTraceId(ctxAlice, 'task-1');
  const taskSpec = {
    kind: 'task', namespace: 'task', tenantId: 'default', userId: 'alice',
    conversationId: 'conv-a', parentId: convTrace, seq: 'task-1', createdAt: '',
  };

  await check('[v80-trace-id][system] deterministic HMAC trace ids + verifyTraceId accepts genuine', () => {
    assert.match(convTrace, /^cv_[a-z2-7]{16}$/);
    assert.match(taskTrace, /^tsk_[a-z2-7]{16}$/);
    assert.equal(traceSvc.taskTraceId(ctxAlice, 'task-1'), taskTrace, 'same spec -> same id');
    assert.notEqual(traceSvc.taskTraceId(ctxBob, 'task-1'), taskTrace, 'different owner -> different id');
    const verified = traceSvc.verifyTraceId(taskTrace, taskSpec);
    assert.equal(verified.ok, true);
    assert.equal(verified.verified, 'hmac');
    assert.equal(verified.kind, 'task');
  });

  await check('[v80-trace-id][system] verifyTraceId rejects tampered / foreign-owner / malformed ids', () => {
    const tampered = taskTrace.slice(0, -1) + (taskTrace.endsWith('a') ? 'b' : 'a');
    const bad = traceSvc.verifyTraceId(tampered, taskSpec);
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'TRACE_ID_MISMATCH');

    const bobSpec = { ...taskSpec, userId: 'bob' };
    const foreign = traceSvc.verifyTraceId(taskTrace, bobSpec);
    assert.equal(foreign.ok, false);
    assert.equal(foreign.code, 'TRACE_ID_MISMATCH');

    const malformed = traceSvc.verifyTraceId('tsk_not-a-valid-trace', taskSpec);
    assert.equal(malformed.ok, false);
    assert.equal(malformed.code, 'TRACE_ID_MALFORMED');
    assert.equal(parseTraceId('cv_AAAAAAAAAAAAAAAA').ok, false, 'uppercase is not a valid trace body');

    // Module-level exported wrappers (the ones the gateway uses) must agree.
    const moduleSpec = {
      kind: 'task', namespace: 'task', tenantId: 'default', userId: 'alice',
      conversationId: 'conv-a', parentId: '', seq: 'task-module', createdAt: '',
    };
    const moduleId = deriveTraceId(moduleSpec);
    assert.equal(verifyTraceId(moduleId, moduleSpec).ok, true);
    const forgedModuleId = moduleId.slice(0, -1) + (moduleId.endsWith('a') ? 'b' : 'a');
    assert.equal(verifyTraceId(forgedModuleId, moduleSpec).ok, false);
  });

  await check('[v80-trace-id][system] owner-scoped lookup + parent chain (foreign owner gets nothing)', () => {
    assert.equal(traceSvc.lookup(taskTrace, ctxAlice).id, taskTrace);
    assert.equal(traceSvc.lookup(taskTrace, ctxBob), null, 'cross-user lookup is null');
    const chain = traceSvc.chain(taskTrace, ctxAlice);
    assert.equal(chain[0].id, taskTrace);
    assert.equal(chain[0].kind, 'task');
    assert.equal(chain[1].id, convTrace);
    assert.equal(chain[1].kind, 'conversation');
    assert.deepEqual(traceSvc.chain(taskTrace, ctxBob), [], 'cross-user chain leaks nothing');
  });

  // =========================================================================
  // 2) MCP socket capability token (v82-gateway-auth): issue/verify binding,
  //    tamper/expiry/foreign-secret rejection.
  // =========================================================================
  const tokenNow = 1_700_000_000_000;
  const aliceToken = issueMcpToken({
    tenantId: 'default', userId: 'alice', conversationId: 'conv-a',
    taskId: 'task-a', ttlMs: 600_000, nowMs: tokenNow,
  });

  await check('[v82-mcp-token][system] issue/verify roundtrip binds tenant/user/conversation/task/exp', () => {
    const verified = verifyMcpToken(aliceToken.token, { nowMs: tokenNow + 1000 });
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.tenantId, 'default');
    assert.equal(verified.payload.userId, 'alice');
    assert.equal(verified.payload.conversationId, 'conv-a');
    assert.equal(verified.payload.taskId, 'task-a');
    assert.equal(typeof verified.payload.exp, 'number');
  });

  await check('[v82-mcp-token][system] rejects tampered / expired / missing / foreign-secret tokens', () => {
    const raw = aliceToken.token;
    const tampered = raw.slice(0, -1) + (raw.endsWith('A') ? 'B' : 'A');
    const badSig = verifyMcpToken(tampered, { nowMs: tokenNow });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.code, 'MCP_TOKEN_INVALID');

    const expired = issueMcpToken({
      tenantId: 'default', userId: 'alice', conversationId: 'conv-a',
      taskId: 'task-a', ttlMs: 1000, nowMs: tokenNow - 600_000,
    });
    const exp = verifyMcpToken(expired.token, { nowMs: tokenNow });
    assert.equal(exp.ok, false);
    assert.equal(exp.code, 'MCP_TOKEN_EXPIRED');

    assert.equal(verifyMcpToken('', { nowMs: tokenNow }).code, 'MCP_TOKEN_REQUIRED');
    assert.equal(verifyMcpToken(undefined, { nowMs: tokenNow }).code, 'MCP_TOKEN_REQUIRED');

    const originalSecret = process.env.MIRROR_TOKEN_SECRET;
    try {
      process.env.MIRROR_TOKEN_SECRET = 'v85-foreign-secret-0123456789abcdef';
      const foreign = verifyMcpToken(raw, { nowMs: tokenNow });
      assert.equal(foreign.ok, false);
      assert.equal(foreign.code, 'MCP_TOKEN_INVALID');
    } finally {
      process.env.MIRROR_TOKEN_SECRET = originalSecret;
    }
  });

  // =========================================================================
  // 3) SSRF URL validation (v77): loopback/private/metadata/scheme/hostname.
  // =========================================================================
  const rejectedUrls = [
    'http://127.0.0.1:8790/',
    'http://127.0.0.1/',
    'http://localhost:8790/',
    'http://localhost/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://10.0.0.1/',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://0.0.0.0/',
    'http://2130706433/',
    'http://metadata.google.internal/',
    'http://metadata/',
    'http://foo.internal/',
    'http://service.local/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
  ];

  await check('[v77-ssrf][system] validateUrl rejects loopback/private/metadata/file/javascript/localhost/.internal', async () => {
    for (const input of rejectedUrls) {
      await assert.rejects(
        () => validateUrl(input, { resolveDns: false }),
        (error) => {
          assert.ok(error instanceof UrlValidationError, `expected UrlValidationError for ${input}`);
          return true;
        },
        `expected ${input} to be rejected`,
      );
    }
    assert.equal(isBlockedIp('169.254.169.254'), true);
    assert.equal(isBlockedIp('127.0.0.1'), true);
    assert.equal(isBlockedHostname('foo.internal'), true);
    assert.equal(isBlockedHostname('metadata.google.internal'), true);
  });

  await check('[v77-ssrf][system] validateUrl still accepts a public IP literal (no DNS)', async () => {
    const result = await validateUrl('https://8.8.8.8/', { resolveDns: false });
    assert.equal(result.hostname, '8.8.8.8');
    assert.equal(result.addresses[0], '8.8.8.8');
  });

  // =========================================================================
  // 4) Script sandbox policy (v76 allowlist / v78 clamp / v81 full egress).
  // =========================================================================
  await check('[v76-script-allowlist][system] isNetworkAllowed allows allowlisted public hosts, denies loopback/private/metadata/unknown', () => {
    assert.equal(isNetworkAllowed('github.com'), true);
    assert.equal(isNetworkAllowed('raw.githubusercontent.com'), true);
    assert.equal(isNetworkAllowed('https://github.com/org/repo'), true);
    for (const host of [
      '127.0.0.1', 'localhost', '169.254.169.254', '10.0.0.1',
      'metadata.google.internal', 'evil.example.com',
    ]) {
      assert.equal(isNetworkAllowed(host), false, `${host} must not be auto-allowed`);
    }
  });

  await check('[v81-full-egress][system] classifyFullNetworkRequest denies loopback/private/metadata/IPv4-mapped, allows public', () => {
    const denied = [
      '127.0.0.1', '127.0.0.1:8790', 'http://127.0.0.1:8790/',
      'localhost', '169.254.169.254', '10.0.0.1', '192.168.1.1', '172.16.0.1',
      '[::1]', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
      'metadata.google.internal', 'foo.internal', 'metadata', '0.0.0.0',
    ];
    for (const host of denied) {
      const result = classifyFullNetworkRequest(host);
      assert.equal(result.classification, 'denied', `${host} must be denied in full-egress mode`);
      assert.equal(result.allowedWithoutApproval, false);
    }
    const publicDomain = classifyFullNetworkRequest('example.com');
    assert.equal(publicDomain.classification, 'public-egress');
    assert.equal(publicDomain.allowedWithoutApproval, true);
    const publicIp = classifyFullNetworkRequest('8.8.8.8');
    assert.equal(publicIp.classification, 'public-egress');
  });

  await check('[v81-full-egress][system] isPrivateAddress covers v4/v6 private, link-local, metadata, IPv4-mapped', () => {
    for (const address of [
      '127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.0.1', '172.16.0.1',
      '::1', '::', 'fc00::1', 'fe80::1', 'fec0::1', 'ff02::1', '::ffff:10.0.0.1',
    ]) {
      assert.equal(isPrivateAddress(address), true, `${address} must be private`);
    }
    assert.equal(isPrivateAddress('8.8.8.8'), false);
    assert.equal(isPrivateAddress('2001:4860:4860::8888'), false);
  });

  await check('[v78-limit-clamp][system] runScript clamps per-request limits to sandbox policy (never raises)', async () => {
    const makeSandbox = () => ({
      id: 'ss_v85_unit',
      traceId: null,
      tenantId: 'default',
      userId: 'unit-user',
      conversationId: 'conv-unit',
      workspace: workspacesRoot,
      capabilities: {},
      allowNetwork: false,
      destroyed: false,
      limits: {
        ...DEFAULT_LIMITS,
        timeoutMs: 1000,
        memoryMb: 128,
        cpuQuotaPercent: 50,
        tasksMax: 16,
        maxFileSizeMb: 4,
        maxOutputBytes: 8192,
      },
      audit: [],
      auditFile: null,
      onAudit: null,
      auditPreviewChars: 0,
      maxAuditEntries: 500,
      networkGrant: 'none',
      networkHostGrants: new Set(),
    });

    const high = makeSandbox();
    const highResult = await runScript(high, {
      language: 'python',
      code: 'print("v85")',
      network: true,
      timeoutMs: 999_999_999,
      memoryMb: 999_999_999,
      cpuQuotaPercent: 999_999_999,
      tasksMax: 999_999_999,
      maxFileSizeMb: 999_999_999,
      maxOutputBytes: 999_999_999,
    });
    assert.equal(highResult.ok, false);
    assert.equal(highResult.error, 'NETWORK_DISABLED', 'network:true is refused when the sandbox disallows network');
    assert.equal(high.audit.length, 1);
    const highAudit = high.audit[0];
    assert.equal(highAudit.timeoutMs, 1000, 'timeout clamped to policy');
    assert.equal(highAudit.memoryMb, 128, 'memory clamped to policy');
    assert.equal(highAudit.cpuQuotaPercent, 50, 'cpu clamped to policy');
    assert.equal(highAudit.tasksMax, 16, 'tasks clamped to policy');
    assert.equal(highAudit.maxFileSizeMb, 4, 'file size clamped to policy');
    assert.equal(highAudit.maxOutputBytes, 8192, 'output clamped to policy');

    const low = makeSandbox();
    const lowResult = await runScript(low, {
      language: 'python',
      code: 'print("v85")',
      network: true,
      timeoutMs: 1,
      memoryMb: 1,
      cpuQuotaPercent: 1,
      tasksMax: 1,
      maxFileSizeMb: 0,
      maxOutputBytes: 1,
    });
    assert.equal(lowResult.ok, false);
    assert.equal(low.audit.length, 1);
    const lowAudit = low.audit[0];
    assert.equal(lowAudit.timeoutMs, 100);
    assert.equal(lowAudit.memoryMb, 32);
    assert.equal(lowAudit.cpuQuotaPercent, 5);
    assert.equal(lowAudit.tasksMax, 8);
    assert.equal(lowAudit.maxFileSizeMb, 1);
    assert.equal(lowAudit.maxOutputBytes, 256);
  });

  // =========================================================================
  // 5) Approval precedence (v78 P1-4): explicit site never > conversation
  //    "always" grant > autoApproveAll / site always.
  // =========================================================================
  await check('[v78-approval-precedence][system] explicit site never beats conversation grant and autoApproveAll', () => {
    const store = new ApprovalScopeStore({
      file: path.join(tmpRoot, 'approval-scopes.json'),
      trace: traceSvc,
    });
    const ctx = { tenantId: 'default', userId: 'approval-user', conversationId: 'conv-approval' };
    const host = 'example.com';

    store.setAutoApproveAll(ctx, true);
    store.setSite(ctx, host, 'always');
    store.grantConversation(ctx, 'sandbox');
    const allowed = store.evaluateSandboxRequest(ctx, { host });
    assert.equal(allowed.autoApproved, true);
    assert.equal(allowed.reason, 'conversation');

    // Explicit deny wins even though conversation grant + autoApproveAll exist.
    store.setSite(ctx, host, 'never');
    const denied = store.evaluateSandboxRequest(ctx, { host });
    assert.equal(denied.autoApproved, false);
    assert.equal(denied.reason, 'site-never');
    assert.equal(denied.deniedBySite, true);
    assert.equal(store.matches(ctx, { host }), false);
    assert.equal(store.isExplicitlyDenied(ctx, { host }), true);

    // Wildcard never also blocks a different host.
    store.setSite(ctx, '*', 'never');
    const wildcardDenied = store.evaluateSandboxRequest(ctx, { host: 'other.example.org' });
    assert.equal(wildcardDenied.autoApproved, false);
    assert.equal(wildcardDenied.reason, 'site-never');

    // Without the explicit deny, the master switch still auto-approves.
    store.revokeConversation(ctx, 'sandbox');
    store.removeSite(ctx, '*');
    store.removeSite(ctx, host);
    const master = store.evaluateSandboxRequest(ctx, { host });
    assert.equal(master.autoApproved, true);
    assert.equal(master.reason, 'scope');
  });

  // =========================================================================
  // 6) DSH env allowlist (v83 H1): no gateway secrets / MIRROR_* / MUSE_*
  //    and no host-shell provider key. The real model.env key is still present
  //    in buildDshEnv by design; runAgentTask swaps it for the per-run proxy
  //    placeholder (the bwrap-level check is left to v83-h1fix/live eval).
  // =========================================================================
  await check('[v83-h1fix][system] buildDshEnv allowlist excludes MIRROR_*/MUSE_* secrets and host provider key', () => {
    const env = buildDshEnv({
      MUSE_USER_ID: 'alice',
      MUSE_TENANT_ID: 'default',
      MUSE_CONVERSATION_ID: 'conv-a',
      MUSE_TASK_ID: 'task-a',
      MUSE_MCP_TOKEN: 'override-mcp-token-should-not-leak',
      MUSE_MCP_SOCKET: '/tmp/override.sock',
      MUSE_BROWSER_SESSION_TOKEN: 'override-browser-token-should-not-leak',
      MIRROR_TOKEN_SECRET: 'override-secret-should-not-leak',
      DEEPSEEK_API_KEY: 'override-key-should-not-leak',
    });
    const keys = Object.keys(env);
    const values = Object.values(env).map(String);
    assert.equal(keys.includes('MIRROR_TOKEN_SECRET'), false);
    assert.equal(keys.some((k) => k.startsWith('MIRROR_')), false, `MIRROR_* leaked: ${keys.filter((k) => k.startsWith('MIRROR_')).join(',')}`);
    assert.equal(keys.some((k) => k.startsWith('MUSE_')), false, `MUSE_* leaked: ${keys.filter((k) => k.startsWith('MUSE_')).join(',')}`);
    assert.equal(values.some((v) => v.includes(UNIT_SECRET)), false, 'gateway secret value leaked');
    assert.equal(values.some((v) => v.includes('v85-host-mcp-token-canary')), false, 'host MUSE_MCP_TOKEN leaked');
    assert.equal(values.some((v) => v.includes('v85-host-browser-token-canary')), false, 'host browser token leaked');
    assert.equal(values.some((v) => v.includes(HOST_KEY_CANARY)), false, 'host-shell DEEPSEEK_API_KEY leaked');
    assert.equal(values.some((v) => v.includes('override-secret-should-not-leak')), false);
    assert.equal(env.DEEPSEEK_API_KEY, MODEL_KEY_CANARY, 'model route comes from model.env');
    assert.equal(env.DSH_HOME, dshHome);
    assert.equal(env.DSH_TELEMETRY_MODE, 'DISABLED');
    assert.equal(typeof env.PATH, 'string');
  });

  await check('[v83-h1fix][system] renderMcpBrowserPatch emits YAML literals (no process.env / !!js)', () => {
    const rendered = renderMcpBrowserPatch({
      env: {
        MUSE_MCP_TOKEN: 'task-token-with-"quote"\\nnewline',
        MUSE_MCP_SOCKET: '/tmp/mcp-gateway.sock',
        MUSE_USER_ID: 'alice',
        MUSE_TENANT_ID: 'default',
        MUSE_CONVERSATION_ID: 'conv-a',
        MUSE_TASK_ID: 'task-a',
      },
    });
    assert.equal(rendered.ok, true, rendered.ok ? '' : rendered.error);
    assert.equal(rendered.text.includes('process.env'), false);
    assert.equal(rendered.text.includes(': !!js'), false);
    assert.equal(rendered.text.includes('MUSE_MCP_TOKEN: "task-token-with-\\"quote\\"\\\\nnewline"'), true);
    assert.equal(rendered.text.includes('MUSE_MCP_SOCKET: "/tmp/mcp-gateway.sock"'), true);
  });

  // =========================================================================
  // 7) Attachment path ownership (v83 upload hardening).
  // =========================================================================
  await check('[v83-upload-path][system] validateAttachmentPath accepts only current-conversation uploads/ direct regular files', () => {
    const mkWorkspace = (tenant, user, conv) => {
      const dir = path.join(workspacesRoot, tenant, user, conv);
      fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
      return dir;
    };
    const wsA = mkWorkspace('default', 'v85userA', 'conv-a');
    const wsAOther = mkWorkspace('default', 'v85userA', 'conv-other');
    const wsB = mkWorkspace('default', 'v85userB', 'conv-b');
    fs.writeFileSync(path.join(wsA, 'uploads', 'valid.txt'), 'ok');
    fs.writeFileSync(path.join(wsA, 'notes-outside.txt'), 'outside');
    fs.writeFileSync(path.join(wsAOther, 'uploads', 'other.txt'), 'other');
    fs.writeFileSync(path.join(wsB, 'uploads', 'only-b.txt'), 'b-only');
    try {
      fs.symlinkSync(path.join(wsA, 'notes-outside.txt'), path.join(wsA, 'uploads', 'link.txt'));
    } catch { /* symlink creation may be unavailable; assertion below then fails clearly */ }

    const ctxA = { tenantId: 'default', userId: 'v85userA', conversationId: 'conv-a' };
    const valid = validateAttachmentPath(ctxA, 'uploads/valid.txt');
    assert.equal(valid.ok, true);
    assert.equal(valid.relPath, 'uploads/valid.txt');

    const badPaths = [
      '../etc/passwd',
      '../../secret.txt',
      '/etc/passwd',
      'uploads/../uploads/valid.txt',
      'uploads/sub/x.txt',
      'uploads/.hidden',
      'C:\\x',
      'uploads/valid.txt\0x',
      'uploads\\valid.txt',
      'uploads/valid.txt/',
    ];
    for (const bad of badPaths) {
      const result = validateAttachmentPath(ctxA, bad);
      assert.equal(result.ok, false, `${JSON.stringify(bad)} must be rejected`);
      assert.equal(result.error, 'INVALID_ATTACHMENT_PATH');
    }
    assert.equal(validateAttachmentPath(ctxA, 'uploads/other.txt').ok, false, 'other conversation upload rejected');
    assert.equal(validateAttachmentPath(ctxA, 'uploads/only-b.txt').ok, false, 'other user upload rejected');
    assert.equal(validateAttachmentPath(ctxA, 'uploads/link.txt').ok, false, 'symlink inside uploads rejected');
    assert.equal(validateAttachmentPath(ctxA, 'uploads/missing.txt').ok, false, 'missing file rejected');
  });
} catch (error) {
  failed += 1;
  failures.push({ label: 'test harness', error });
  console.error('\nFAIL harness:', error?.stack || error);
} finally {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* best effort */ }
}

console.log(`\n== v85 security unit regression: ${checks - failed}/${checks} passed ==`);
if (failed > 0) {
  for (const failure of failures) {
    console.log(`FAILED: ${failure.label} :: ${String(failure.error?.message || failure.error).split('\n')[0]}`);
  }
  process.exit(1);
}
