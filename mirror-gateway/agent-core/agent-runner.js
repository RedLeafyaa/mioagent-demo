/**
 * agent-core/agent-runner.js
 *
 * Spawn DSH headless as the "brain" for the mirror gateway and stream its
 * `--json` NDJSON events back through onEvent(). Zero third-party dependencies.
 *
 * Isolation model:
 *   - env: forced DSH_HOME / npm_config_cache / DSH_TELEMETRY_MODE + key/baseURL
 *          loaded from dsh-standalone/config/model.env (never printed)
 *   - cwd: one workspace directory per (tenantId, userId, conversationId); created on disk
 *   - session: DSH `--session-id` is only passed when the given id is known to
 *              exist (persisted under $DSH_HOME/sessions). Otherwise a fresh
 *              `session-<uuid>` is created and returned to the caller, who must
 *              pass it back on the next turn to resume memory.
 *   - timeout / AbortSignal: kills the child and resolves ok:false.
 */

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as mirrorConfig } from '../config.js';
import { resolveDshBin } from '../dsh-runtime.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// v68-portable: every path comes from config.js (MIRROR_ROOT + MIRROR_* env),
// never from a hard-coded repo/home absolute path. The defaults derive from
// this module's location, so the kernel can be copied/mounted anywhere.
// v44-back: MIRROR_DSH_BIN lets tests point at a fake DSH binary without
// touching the real runtime.
// v72-dshupgrade: the DSH binary is resolved at spawn time (MIRROR_DSH_BIN ->
// runtime pointer -> legacy .dsh-runtime), so an upgrade applied while the
// gateway is running is picked up by the next task without a restart.
const DSH_HOME = mirrorConfig.dshHome;
const NPM_CACHE = mirrorConfig.NPM_CACHE;
const MODEL_ENV = mirrorConfig.modelEnv;
const WORKSPACES_ROOT = mirrorConfig.workspacesRoot;

/** Absolute `.agent-workspaces` root shared by uploads/artifacts/knowledge. */
export function getWorkspacesRoot() {
  return WORKSPACES_ROOT;
}
const SESSIONS_ROOT = path.join(DSH_HOME, 'sessions');
const PROJ_CACHE_SESSIONS = path.join(DSH_HOME, 'storages/session_projcache/sessions');
// The checked-in YAML is a TEMPLATE: node + MCP server paths are rendered per
// run from config (see renderMcpBrowserPatch / writeDefaultMcpPatch below).
const DEFAULT_PATCH_TEMPLATE = path.join(__dirname, 'mcp-browser.patch.yml');
const NODE_BIN_TOKEN = '@@MIRROR_NODE_BIN@@';
const MCP_SERVER_TOKEN = '@@MIRROR_MCP_BROWSER_SERVER@@';
// v79: the one-layer subagent policy is always applied, independently of the
// MCP browser patch (see renderSubagentPolicyPatch / writeSubagentPolicyPatch).
const SUBAGENT_POLICY_TEMPLATE = path.join(__dirname, 'subagent-policy.patch.yml');
const SUBAGENT_GUARD_TOKEN = '@@MIRROR_SUBAGENT_GUARD@@';
const SUBAGENT_GUARD_FILE = path.join(__dirname, 'subagent-guard.js');
// v4.2-compact: mark DSH runs that only produce a context checkpoint.
const COMPACT_RUN_ENV = 'MUSE_COMPACT_RUN';
// v3.5: temporary per-run model patch files live inside the isolated DSH home
// (never in the web tree); fall back to the OS temp dir if that is unwritable.
const DSH_TMP_DIR = path.join(DSH_HOME, 'tmp');
// v58-delivery: per-run delivery-only state file. Its path is passed to the
// DSH child (and from there, via scrubbed parent env, to the MCP browser
// child) as MUSE_DELIVERY_STATE_FILE. The MCP server refuses browser_* calls
// once the file reports finalizing / its soft deadline has passed.
const DELIVERY_STATE_DIR = path.join(DSH_TMP_DIR, 'delivery');

/** Atomically publish the run's delivery state so the MCP child can read it. */
function writeDeliveryState(file, state) {
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), ...state }),
      { encoding: 'utf8', mode: 0o600 },
    );
    renameSync(tmp, file);
  } catch {
    // Best effort: the prompt budget and hard timeout still apply.
  }
}

// Real browser tasks (multi-step search/navigate/read/click) routinely take
// more than 3 minutes. A too-short hard timeout kills the DSH child mid-flush
// and surfaces as "flush on a closed handle". 10 minutes is the new default.
// v49-budget: allow tests / operators to shorten the hard timeout without
// editing the module; production keeps 600_000ms.
const DEFAULT_TIMEOUT_MS = mirrorConfig.taskTimeoutMs;
// v49-budget: at ~85% of the hard timeout try to nudge the agent to wrap up.
const SOFT_DEADLINE_RATIO = mirrorConfig.softDeadlineRatio;
const SOFT_DEADLINE_FOLLOWUP_TEXT = '时间快到了，请立即用一句话给出已确认结论';
const MAX_PROMPT_CHARS = 20_000;
// v3.5: prefix (memory / instructions / skills / attachments / hint) is capped
// by the gateway at 6000 chars; the prompt itself keeps its 20000-char limit.
const MAX_PROMPT_PREFIX_CHARS = 6_000;
const MAX_STDERR_CHARS = 8_000;
const MAX_EVENTS = 5_000;
// Model ids / provider ids are plain identifiers; refuse anything else so the
// generated YAML can never be broken out of.
const SAFE_MODEL_TOKEN = /^[A-Za-z0-9._-]{1,120}$/;

// v4.2 — recoverable error events must not fail a task that DSH completed.
const RECOVERABLE_EVENT_ERROR_CODES = new Set([
  'RATE_LIMITED', 'NOT_READY', 'TASK_NOT_READY', 'TOKEN_EXPIRED', 'TIMEOUT', 'NETWORK',
]);
function isRecoverableEventError(event) {
  if (!event || typeof event !== 'object') return false;
  const code = String(event.code || '').toUpperCase();
  if (RECOVERABLE_EVENT_ERROR_CODES.has(code)) return true;
  if (event.recoverable === true) return true;
  // Fallback for error events without a code: a recoverable marker in message.
  const message = String(event.message || '');
  return /rate.?limit|token.?expired|browser.?not.?ready|temporarily|retry/i.test(message);
}

/** Parse `KEY=value` lines (with optional quotes / inline comments). Never logs values. */
function parseEnvFile(file) {
  const out = Object.create(null);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    if (key && value) out[key] = value;
  }
  return out;
}

/**
 * Build the isolated environment for a DSH headless child.
 * Exported so the gateway/tests can inspect it without spawning. The API key is
 * injected but never printed by this module.
 *
 * @param {object} [overrides] extra env vars (opts.env)
 * @returns {object} child env
 */
export function buildDshEnv(overrides = {}) {
  const model = parseEnvFile(MODEL_ENV);
  const env = { ...process.env, ...overrides };
  // Hard isolation: these cannot be overridden by callers.
  env.DSH_HOME = DSH_HOME;
  env.DSH_TELEMETRY_MODE = 'DISABLED';
  // A compaction-only run carries a provider hint; the gateway sanitizes output.
  if (typeof overrides[COMPACT_RUN_ENV] !== 'undefined') env[COMPACT_RUN_ENV] = '1';
  env.npm_config_cache = NPM_CACHE;
  // Force the model route from model.env; never fall back to host ~/.dsh creds.
  if (model.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = model.DEEPSEEK_API_KEY;
  if (model.DEEPSEEK_BASE_URL) env.DEEPSEEK_BASE_URL = model.DEEPSEEK_BASE_URL;
  return env;
}

/** Restrict a path segment to [A-Za-z0-9._-], bounded length (prevents traversal). */
export function safeSegment(value, fallback = 'default') {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return fallback;
  // Reject traversal segments and path separators outright instead of silently
  // rewriting them; a workspace path segment is always one plain directory name.
  if (s === '.' || s === '..' || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw new Error('INVALID_WORKSPACE_SEGMENT');
  }
  const cleaned = s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('INVALID_WORKSPACE_SEGMENT');
  }
  return cleaned;
}

/**
 * Check whether a DSH session id exists on disk.
 * DSH stores sessions in `$DSH_HOME/sessions/<cwd-slug>/<sessionId>` and records
 * them in `$DSH_HOME/storages/session_projcache/sessions/<id>.json`.
 */
function dshSessionExists(sessionId) {
  if (typeof sessionId !== 'string' || !/^session-[A-Za-z0-9_-]+$/.test(sessionId)) return false;
  try {
    if (existsSync(path.join(PROJ_CACHE_SESSIONS, `${sessionId}.json`))) return true;
    if (!existsSync(SESSIONS_ROOT)) return false;
    for (const entry of readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(path.join(SESSIONS_ROOT, entry.name, sessionId))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isPathInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Stable per-(tenant, user, conversation) workspace directory. Exported for
 * other gateway modules (e.g. uploads/artifacts/knowledge) that must agree on
 * the same sandbox dir. The resolved path is asserted to stay inside the fixed
 * `.agent-workspaces` root; `.`/`..`, empty or separator-bearing segments are
 * rejected by safeSegment().
 *
 * @param {string} tenantId
 * @param {string} userId
 * @param {string} conversationId
 * @returns {string} absolute directory path
 */
export function stableWorkspace(tenantId, userId, conversationId) {
  const root = path.resolve(WORKSPACES_ROOT);
  const tenant = safeSegment(tenantId, 'default');
  const user = safeSegment(userId, 'default');
  const conversation = safeSegment(conversationId, 'default');
  const resolved = path.resolve(root, tenant, user, conversation);
  const parts = path.relative(root, resolved).split(path.sep).filter(Boolean);
  if (!isPathInside(root, resolved) || parts.length !== 3) {
    throw new Error('WORKSPACE_OUT_OF_ROOT');
  }
  return resolved;
}

/**
 * Create the tenant/user/conversation workspace without ever following a
 * symlink below the fixed workspace root. Returns the validated directory.
 */
export function ensureWorkspaceDir(tenantId, userId, conversationId) {
  const workspace = stableWorkspace(tenantId, userId, conversationId);
  const root = path.resolve(WORKSPACES_ROOT);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    throw new Error('WORKSPACE_ROOT_INVALID');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('WORKSPACE_ROOT_INVALID');
  }
  let current = root;
  for (const part of path.relative(root, workspace).split(path.sep).filter(Boolean)) {
    if (part === '.' || part === '..') throw new Error('INVALID_WORKSPACE_SEGMENT');
    const next = path.join(current, part);
    let stat = null;
    try {
      stat = lstatSync(next);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (stat) {
      if (stat.isSymbolicLink()) throw new Error('WORKSPACE_SYMLINK');
      if (!stat.isDirectory()) throw new Error('WORKSPACE_NOT_DIRECTORY');
    } else {
      mkdirSync(next, { mode: 0o700 });
    }
    current = next;
  }
  const realRoot = realpathSync(root);
  const realWorkspace = realpathSync(workspace);
  if (!isPathInside(realRoot, realWorkspace)) throw new Error('WORKSPACE_OUT_OF_ROOT');
  return workspace;
}

/**
 * Render the checked-in MCP browser patch template with the runtime node and
 * MCP server paths. The template contains @@MIRROR_NODE_BIN@@ and
 * @@MIRROR_MCP_BROWSER_SERVER@@ placeholders; values are inserted as quoted
 * YAML scalars via JSON.stringify so spaces/backslashes stay valid.
 *
 * @param {{nodeBin?:string, mcpBrowserServer?:string, templatePath?:string}} [options]
 * @returns {{ok:true,text:string}|{ok:false,error:string}}
 */
export function renderMcpBrowserPatch(options = {}) {
  const nodeBin = options.nodeBin || mirrorConfig.nodeBin;
  const mcpBrowserServer = options.mcpBrowserServer || mirrorConfig.mcpBrowserServer;
  const templatePath = options.templatePath || DEFAULT_PATCH_TEMPLATE;
  let template;
  try {
    template = readFileSync(templatePath, 'utf8');
  } catch {
    return { ok: false, error: `PATCH_TEMPLATE_MISSING: ${path.basename(templatePath)}` };
  }
  if (!template.includes(NODE_BIN_TOKEN) || !template.includes(MCP_SERVER_TOKEN)) {
    return { ok: false, error: 'PATCH_TEMPLATE_INVALID' };
  }
  if (typeof nodeBin !== 'string' || !nodeBin.trim() || typeof mcpBrowserServer !== 'string' || !mcpBrowserServer.trim()) {
    return { ok: false, error: 'PATCH_RENDER_INVALID' };
  }
  const text = template
    .replaceAll(NODE_BIN_TOKEN, JSON.stringify(nodeBin))
    .replaceAll(MCP_SERVER_TOKEN, JSON.stringify(mcpBrowserServer));
  return { ok: true, text };
}

/**
 * Render the checked-in one-layer subagent policy template. The guard plugin
 * is loaded by absolute path (DSH's include importer converts it to a file
 * URL), so the rendered file can live in DSH_HOME/tmp or os.tmpdir().
 *
 * @param {{guardPath?:string, templatePath?:string}} [options]
 * @returns {{ok:true,text:string}|{ok:false,error:string}}
 */
export function renderSubagentPolicyPatch(options = {}) {
  const guardPath = options.guardPath || SUBAGENT_GUARD_FILE;
  const templatePath = options.templatePath || SUBAGENT_POLICY_TEMPLATE;
  let template;
  try {
    template = readFileSync(templatePath, 'utf8');
  } catch {
    return { ok: false, error: 'SUBAGENT_PATCH_TEMPLATE_MISSING' };
  }
  if (!template.includes(SUBAGENT_GUARD_TOKEN)) {
    return { ok: false, error: 'SUBAGENT_PATCH_TEMPLATE_INVALID' };
  }
  if (typeof guardPath !== 'string' || !guardPath.trim() || !existsSync(guardPath)) {
    return { ok: false, error: 'SUBAGENT_GUARD_MISSING' };
  }
  const text = template.replaceAll(SUBAGENT_GUARD_TOKEN, JSON.stringify(guardPath));
  return { ok: true, text };
}

/**
 * Write a throwaway rendered MCP browser patch for one run. Returns
 * `{ok:true, path}` or `{ok:false, error}`. Callers must delete the file once
 * the DSH child has exited.
 */
function writeDefaultMcpPatch() {
  const rendered = renderMcpBrowserPatch();
  if (!rendered.ok) return rendered;
  const filename = `mcp-browser-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.yml`;
  let targetDir = DSH_TMP_DIR;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = os.tmpdir();
  }
  const file = path.join(targetDir, filename);
  try {
    writeFileSync(file, rendered.text, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `PATCH_GENERATE_FAILED: ${e.message}` };
  }
  return { ok: true, path: file };
}

/**
 * Write the throwaway one-layer subagent policy patch for one run. Always
 * applied (unlike the browser patch, which callers may disable). Returns
 * `{ok:true, path}` or `{ok:false, error}`. Callers must delete the file once
 * the DSH child has exited.
 */
function writeSubagentPolicyPatch() {
  const rendered = renderSubagentPolicyPatch();
  if (!rendered.ok) return rendered;
  const filename = `subagent-policy-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.yml`;
  let targetDir = DSH_TMP_DIR;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = os.tmpdir();
  }
  const file = path.join(targetDir, filename);
  try {
    writeFileSync(file, rendered.text, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `SUBAGENT_PATCH_GENERATE_FAILED: ${e.message}` };
  }
  return { ok: true, path: file };
}

/**
 * Write a throwaway overlay patch that overrides `agent-default-model`.
 * Returns `{ok:true, path}` or `{ok:false, error}`. Callers must delete the
 * file once the DSH child has exited.
 *
 * @param {{provider?:string, model?:string}} model
 */
function writeModelPatch(model) {
  if (!model || typeof model !== 'object') return { ok: false, error: 'INVALID_MODEL' };
  const provider = typeof model.provider === 'string' ? model.provider.trim() : '';
  const modelId = typeof model.model === 'string' ? model.model.trim() : '';
  if (!SAFE_MODEL_TOKEN.test(provider) || !SAFE_MODEL_TOKEN.test(modelId)) {
    return { ok: false, error: 'INVALID_MODEL' };
  }
  const yaml = [
    '- id: agent-default-model',
    '  config:',
    `    provider: ${provider}`,
    `    model: ${modelId}`,
    '',
  ].join('\n');
  const filename = `model-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.yml`;
  let targetDir = DSH_TMP_DIR;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  } catch {
    targetDir = os.tmpdir();
  }
  const file = path.join(targetDir, filename);
  try {
    writeFileSync(file, yaml, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `MODEL_PATCH_FAILED: ${e.message}` };
  }
  return { ok: true, path: file };
}

/**
 * Run one DSH headless task and stream its events.
 *
 * @param {object} opts
 * @param {string} opts.prompt                 task text (sent on stdin)
 * @param {string} [opts.tenantId='default']   tenant namespace for workspace + DSH session
 * @param {string} [opts.userId='default']
 * @param {string} [opts.conversationId]       conversation namespace; defaults to a fresh id
 * @param {string} [opts.sessionId]            DSH session id to RESUME (pass the id from a prior call)
 * @param {string} [opts.browserSessionId]     gateway browser session (metadata only)
 * @param {string} [opts.permissionMode='workspace-write']
 * @param {'ask'|'never'} [opts.approvalPolicy='ask']
 * @param {string} [opts.promptPrefix]        prepended to prompt on stdin (memory/instructions/...)
 * @param {{provider:string,model:string}} [opts.model]  override agent-default-model for this run
 * @param {string} [opts.extraPatchPath]       path to a --patch overlay (MCP browser config)
 * @param {AbortSignal} [opts.signal]          cancellation
 * @param {number} [opts.timeout=600000]       hard timeout in ms
 * @param {number} [opts.softDeadlineMs]       soft deadline in ms (default 85% of timeout);
 *                                             when reached the runner tries to send a
 *                                             follow-up on stdin and records softDeadline
 * @param {function(object):void} [opts.onSoftDeadline] called when the soft deadline fires
 * @param {object} [opts.control]              caller-owned handle; populated with
 *                                             pause()/resume()/terminate()/pid/child
 *                                             so the gateway can SIGSTOP the DSH child
 * @param {boolean} [opts.startPaused]         spawn the child already stopped
 * @param {function(object):void} [opts.onEvent] called once per raw NDJSON event
 * @param {object} [opts.env]                  extra child env vars
 * @returns {Promise<{ok:boolean,sessionId:string,finalText:string,reason:object|null,events:object[],error?:string,stderr?:string,durationMs:number}>}
 */
export async function runAgentTask(opts = {}) {
  const startedAt = Date.now();
  const {
    prompt,
    promptPrefix,
    model,
    tenantId = 'default',
    userId = 'default',
    conversationId = `conv-${Date.now().toString(36)}`,
    permissionMode = 'workspace-write',
    approvalPolicy = 'ask',
    extraPatchPath,
    connectorPatchPath,
    onEvent,
    signal,
    env: extraEnv,
  } = opts;

  const emptyResult = (error) => ({
    ok: false,
    sessionId: typeof opts.sessionId === 'string' ? opts.sessionId : '',
    finalText: '',
    reason: null,
    events: [],
    error,
    durationMs: Date.now() - startedAt,
  });

  if (typeof prompt !== 'string' || !prompt.trim()) return emptyResult('EMPTY_PROMPT');
  if (prompt.length > MAX_PROMPT_CHARS) return emptyResult('PROMPT_TOO_LONG');

  // v3.5: optional prefix (memory / instructions / skills / attachments / hint)
  // is prepended to the stdin prompt; it never replaces the user's prompt.
  const rawPrefix = typeof promptPrefix === 'string' ? promptPrefix : '';
  const prefix = rawPrefix.slice(0, MAX_PROMPT_PREFIX_CHARS);
  const fullPrompt = prefix + prompt;

  const timeout = Number.isFinite(opts.timeout) && opts.timeout > 0 ? opts.timeout : DEFAULT_TIMEOUT_MS;
  const requestedSoftDeadline = Number(opts.softDeadlineMs);
  const softDeadlineMs = Number.isFinite(requestedSoftDeadline) && requestedSoftDeadline > 0 && requestedSoftDeadline < timeout
    ? Math.floor(requestedSoftDeadline)
    : Math.floor(timeout * SOFT_DEADLINE_RATIO);
  let workspace;
  try {
    workspace = ensureWorkspaceDir(tenantId, userId, conversationId);
  } catch (e) {
    return emptyResult(`INVALID_WORKSPACE: ${e.message}`);
  }
  const mkdirError = null;

  // v3.5: optional model override -> throwaway patch layered last so it wins
  // over the agent-default-model entry in cordis.patch.yml.
  let modelPatchPath = null;
  if (model) {
    const built = writeModelPatch(model);
    if (!built.ok) return emptyResult(built.error);
    modelPatchPath = built.path;
  }
  const cleanupModelPatch = () => {
    if (!modelPatchPath) return;
    try { rmSync(modelPatchPath, { force: true }); } catch { /* best effort */ }
    modelPatchPath = null;
  };

  const requestedSessionId = typeof opts.sessionId === 'string' && opts.sessionId
    ? opts.sessionId
    : null;
  const namespaceId = `muse-${safeSegment(tenantId, 'default')}-${safeSegment(userId, 'default')}-${safeSegment(conversationId, 'default')}`;
  // Only pass --session-id for a real persisted DSH session; a fresh conversation
  // starts without the flag and returns its real id for the caller to reuse.
  const resumeId = dshSessionExists(requestedSessionId)
    ? requestedSessionId
    : (dshSessionExists(namespaceId) ? namespaceId : null);

  // Default: inject the MCP browser patch so DSH can drive the real browser.
  // Callers may override by passing extraPatchPath explicitly ('' disables).
  // v68-portable: the checked-in YAML is a template; render node + MCP server
  // paths from config into a throwaway file for this run.
  let resolvedPatchPath = extraPatchPath;
  let defaultPatchPath = null;
  const cleanupDefaultPatch = () => {
    if (!defaultPatchPath) return;
    try { rmSync(defaultPatchPath, { force: true }); } catch { /* best effort */ }
    defaultPatchPath = null;
  };
  if (resolvedPatchPath === undefined) {
    const built = writeDefaultMcpPatch();
    if (!built.ok) {
      cleanupModelPatch();
      return { ...emptyResult(built.error), sessionId: resumeId || namespaceId };
    }
    defaultPatchPath = built.path;
    resolvedPatchPath = defaultPatchPath;
  }

  // --patch is a launcher-level flag: commander must see it before --profile,
  // otherwise the headless app parser rejects it as "unknown option".
  const patchArgs = [];
  if (typeof resolvedPatchPath === 'string' && resolvedPatchPath) {
    if (!existsSync(resolvedPatchPath)) {
      cleanupModelPatch();
      cleanupDefaultPatch();
      return { ...emptyResult(`PATCH_NOT_FOUND: ${path.basename(resolvedPatchPath)}`), sessionId: resumeId || namespaceId };
    }
    patchArgs.push('--patch', resolvedPatchPath);
  }
  // v3.4: per-user HTTPS MCP connectors are layered as an extra patch. The
  // file is generated by the gateway (outside the sandbox) from that user's
  // stored connectors only.
  if (typeof connectorPatchPath === 'string' && connectorPatchPath) {
    if (existsSync(connectorPatchPath)) {
      patchArgs.push('--patch', connectorPatchPath);
    } else {
      cleanupModelPatch();
      cleanupDefaultPatch();
      return { ...emptyResult(`CONNECTOR_PATCH_NOT_FOUND: ${path.basename(connectorPatchPath)}`), sessionId: resumeId || namespaceId };
    }
  }
  // v79: the one-layer subagent policy is always layered last. It must not
  // depend on the MCP browser patch (which callers can disable) or on a
  // connector overlay. Failure to render it fails the run closed.
  let policyPatchPath = null;
  const cleanupPolicyPatch = () => {
    if (!policyPatchPath) return;
    try { rmSync(policyPatchPath, { force: true }); } catch { /* best effort */ }
    policyPatchPath = null;
  };
  {
    const built = writeSubagentPolicyPatch();
    if (!built.ok) {
      cleanupModelPatch();
      cleanupDefaultPatch();
      return { ...emptyResult(built.error), sessionId: resumeId || namespaceId };
    }
    policyPatchPath = built.path;
  }
  if (modelPatchPath) patchArgs.push('--patch', modelPatchPath);
  patchArgs.push('--patch', policyPatchPath);
  const args = [...patchArgs, '--profile', 'headless', '--json'];
  if (permissionMode) args.push('--permission-mode', String(permissionMode));
  if (approvalPolicy === 'ask' || approvalPolicy === 'never') args.push('--approval-policy', approvalPolicy);
  if (resumeId) args.push('--session-id', resumeId);
  // Grant only this conversation's workspace; never the whole project.
  args.push('--add-dir', workspace);
  args.push('-'); // read task from stdin

  const env = buildDshEnv(extraEnv || {});
  // v58-delivery: publish the budget to the DSH + MCP browser children.
  // The env names deliberately avoid DSH's credential scrub pattern
  // (/KEY|PASSWORD|SECRET|TOKEN/i) so they survive into the MCP child.
  const deliveryStateFile = path.join(
    DELIVERY_STATE_DIR,
    `delivery-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}.json`,
  );
  const deliveryState = {
    finalizing: false,
    paused: false,
    softDeadlineAt: startedAt + softDeadlineMs,
    hardDeadlineAt: startedAt + timeout,
    startedAt,
  };
  writeDeliveryState(deliveryStateFile, deliveryState);
  env.MUSE_DELIVERY_STATE_FILE = deliveryStateFile;
  env.MUSE_SOFT_DEADLINE_AT = String(deliveryState.softDeadlineAt);
  env.MUSE_HARD_DEADLINE_AT = String(deliveryState.hardDeadlineAt);
  const cleanupDeliveryState = () => {
    try { rmSync(deliveryStateFile, { force: true }); } catch { /* best effort */ }
  };
  const events = [];
  let stderr = '';
  let finalText = '';
  // v49-budget: last non-empty assistant text; returned as finalText when the
  // hard timeout kills DSH before it can emit a `final` event.
  let lastAgentText = '';
  let sessionId = resumeId || namespaceId;
  let reason = null;
  let timedOut = false;
  let aborted = false;
  let settled = false;
  let softDeadlineState = { fired: false, sent: false, atMs: null };

  const onAbort = () => { aborted = true; };
  if (signal) {
    if (signal.aborted) aborted = true;
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  return await new Promise((resolve) => {
    let child;
    try {
      // v72-dshupgrade: resolve on every spawn; a pointer switched by
      // update-dsh.mjs applies to the next task without a gateway restart.
      const runtime = resolveDshBin();
      child = spawn(runtime.bin, args, {
        cwd: workspace,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ ...emptyResult(`SPAWN_FAILED: ${e.message}`), sessionId });
      return;
    }

    try {
      child.stdin.write(fullPrompt.slice(0, MAX_PROMPT_CHARS + MAX_PROMPT_PREFIX_CHARS), 'utf8');
      child.stdin.end();
    } catch {
      // Child may have exited early; exit handling reports it.
    }

    // v44-back P1-1: real pause/resume. The control handle parks the DSH child
    // with SIGSTOP and resumes it with SIGCONT; the hard timeout is suspended
    // while parked so a long pause never turns into a TIMEOUT kill.
    const control = opts.control && typeof opts.control === 'object' ? opts.control : null;
    let paused = false;
    let timer = null;
    let timerRemaining = timeout;
    let timerStartedAt = Date.now();
    let softTimer = null;
    let softTimerRemaining = softDeadlineMs;
    let softTimerStartedAt = Date.now();
    // v49-budget: the prompt is written and stdin is closed immediately because
    // DSH headless is one-shot (it reads stdin to EOF, runs a single turn, then
    // exits). There is no interactive follow-up channel; this helper only writes
    // if some future runner keeps stdin open, and reports false otherwise.
    const sendFollowup = (text) => {
      const message = typeof text === 'string' && text.trim() ? text.trim() : SOFT_DEADLINE_FOLLOWUP_TEXT;
      try {
        if (!child.stdin || !child.stdin.writable || child.stdin.writableEnded || child.stdin.destroyed) return false;
        child.stdin.write(`${message}\n`, 'utf8');
        return true;
      } catch {
        return false;
      }
    };
    const signalChild = (sig) => {
      if (!child || !child.pid) return false;
      try { process.kill(child.pid, sig); return true; } catch { return false; }
    };
    const onSoftDeadline = () => {
      softTimer = null;
      if (settled) return;
      softDeadlineState = { fired: true, sent: false, atMs: Date.now() - startedAt };
      softDeadlineState.sent = sendFollowup(SOFT_DEADLINE_FOLLOWUP_TEXT);
      // v58-delivery: this is the runtime switch to delivery-only. The MCP
      // browser child sees `finalizing:true` on its next tool call and refuses
      // every browser_* call with a TIME_UP tool error, so the model is forced
      // to answer with the evidence it already has (no followup channel exists).
      deliveryState.finalizing = true;
      deliveryState.finalizingAt = Date.now();
      writeDeliveryState(deliveryStateFile, deliveryState);
      if (typeof opts.onSoftDeadline === 'function') {
        try {
          opts.onSoftDeadline({
            ...softDeadlineState,
            message: SOFT_DEADLINE_FOLLOWUP_TEXT,
            deliveryOnly: true,
            lastAgentText,
          });
        } catch { /* ignore */ }
      }
    };
    const armTimer = () => {
      if (settled) return;
      const now = Date.now();
      if (!timer && timerRemaining > 0) {
        timerStartedAt = now;
        timer = setTimeout(() => { timer = null; timedOut = true; killChild(child); }, timerRemaining);
        if (typeof timer.unref === 'function') timer.unref();
      }
      if (!softTimer && !softDeadlineState.fired && softTimerRemaining > 0) {
        softTimerStartedAt = now;
        softTimer = setTimeout(onSoftDeadline, softTimerRemaining);
        if (typeof softTimer.unref === 'function') softTimer.unref();
      }
    };
    const disarmTimer = () => {
      const now = Date.now();
      if (timer) {
        clearTimeout(timer);
        timer = null;
        timerRemaining = Math.max(0, timerRemaining - (now - timerStartedAt));
      }
      if (softTimer) {
        clearTimeout(softTimer);
        softTimer = null;
        softTimerRemaining = Math.max(0, softTimerRemaining - (now - softTimerStartedAt));
      }
    };
    const pauseRun = () => {
      if (settled || paused) return false;
      if (!signalChild('SIGSTOP')) return false;
      paused = true;
      disarmTimer();
      // Paused timers are suspended; clear the wall-clock deadlines so the
      // MCP child does not start refusing tools while the run is parked.
      deliveryState.paused = true;
      deliveryState.softDeadlineAt = null;
      deliveryState.hardDeadlineAt = null;
      writeDeliveryState(deliveryStateFile, deliveryState);
      if (control) control.paused = true;
      return true;
    };
    const resumeRun = () => {
      if (settled || !paused) return false;
      if (!signalChild('SIGCONT')) return false;
      paused = false;
      armTimer();
      const now = Date.now();
      deliveryState.paused = false;
      deliveryState.softDeadlineAt = deliveryState.finalizing ? null : now + softTimerRemaining;
      deliveryState.hardDeadlineAt = now + timerRemaining;
      writeDeliveryState(deliveryStateFile, deliveryState);
      if (control) control.paused = false;
      return true;
    };
    if (control) {
      control.child = child;
      control.pid = child.pid || null;
      control.isPaused = () => paused;
      control.alive = () => !settled;
      control.signal = signalChild;
      control.sendFollowup = sendFollowup;
      control.pause = pauseRun;
      control.resume = resumeRun;
      control.terminate = () => { paused = false; killChild(child); };
    }
    armTimer();
    if (aborted) killChild(child);
    // A pause requested before the child existed sticks: park it right away.
    if ((control && control.paused === true) || opts.startPaused === true) {
      if (control) control.paused = true;
      pauseRun();
    }

    const ingest = (event) => {
      if (!event || typeof event !== 'object') return;
      if ((event.type === 'session' || event.type === 'final') && event.sessionId) {
        sessionId = event.sessionId;
      }
      const enriched = { ...event, sessionId: event.sessionId || sessionId };
      if (events.length < MAX_EVENTS) events.push(enriched);
      if (enriched.type === 'text' && typeof enriched.text === 'string') {
        finalText += enriched.text;
        if (enriched.text.trim()) lastAgentText = enriched.text;
      }
      if (enriched.type === 'final') {
        reason = enriched.reason ?? null;
        if (typeof enriched.text === 'string' && enriched.text) finalText = enriched.text;
      }
      if (typeof onEvent === 'function') {
        try { onEvent(enriched); } catch { /* broken consumer must not kill the run */ }
      }
    };

    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        try { ingest(JSON.parse(line)); } catch { /* ignore malformed NDJSON line */ }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr = (stderr + chunk).slice(0, MAX_STDERR_CHARS);
    });
    child.on('error', (e) => {
      stderr = (stderr + `\nspawn error: ${e.message}`).slice(0, MAX_STDERR_CHARS);
    });

    const abortTimer = setInterval(() => { if (aborted && !settled) killChild(child); }, 200);
    if (typeof abortTimer.unref === 'function') abortTimer.unref();

    child.on('close', (code) => {
      disarmTimer();
      clearInterval(abortTimer);
      if (control) {
        control.paused = false;
        control.child = null;
        control.pid = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;

      if (buffer.trim()) {
        try { ingest(JSON.parse(buffer)); } catch { /* ignore malformed tail */ }
      }

      const errorEvent = events.find((e) => e.type === 'error');
      const finalEvent = events.find((e) => e.type === 'final');
      const completed = reason && typeof reason === 'object' && reason.kind === 'completed';
      // v4.2: a transient error event (recoverable browser/tool error) must not
      // fail a run that DSH otherwise completed. The error is still surfaced
      // through onEvent(); only a non-completed final reason is authoritative.
      const fatalErrorEvent = errorEvent && !isRecoverableEventError(errorEvent) ? errorEvent : null;
      const ok = code === 0 && Boolean(finalEvent) && Boolean(completed) && !timedOut && !aborted;
      let error;
      if (timedOut) error = `TIMEOUT after ${timeout}ms`;
      else if (aborted) error = 'ABORTED';
      else if (fatalErrorEvent) error = String(fatalErrorEvent.message || 'DSH_ERROR');
      else if (!ok) error = code === 0 ? 'NO_COMPLETED_FINAL' : `DSH_EXIT_${code}`;

      // v49-budget: when the hard timeout (or a cancel) kills DSH mid-turn it
      // never emits a `final` event. Preserve the last assistant text as the
      // partial answer instead of an empty string or the concatenation of
      // every earlier progress message (v48 postmortem: only step-1's opening
      // line survived). A genuine `final` event's text always wins.
      const finalEventText = finalEvent && typeof finalEvent.text === 'string' ? finalEvent.text : '';
      if (!finalEventText && (timedOut || aborted) && lastAgentText) {
        finalText = lastAgentText;
      }

      // v58-delivery: a run that crossed the soft deadline is reported as a
      // budget hit. If DSH still emitted a completed final answer in the
      // remaining window, ok stays true but partial=true and budgetHit='time'
      // (it was delivered in delivery-only mode). If the hard timeout killed
      // it, ok is already false and finalText is the last assistant text.
      const budgetHit = softDeadlineState.fired || timedOut ? 'time' : null;
      const hasPartialText = typeof finalText === 'string' && finalText.trim().length > 0;
      const partial = Boolean(budgetHit) && hasPartialText;
      const deliveryOnly = {
        entered: Boolean(softDeadlineState.fired),
        finalizing: Boolean(softDeadlineState.fired || timedOut),
        atMs: softDeadlineState.fired ? softDeadlineState.atMs : null,
        budgetHit,
      };
      resolve({
        ok,
        success: ok,
        sessionId,
        finalText,
        reason: reason ?? null,
        events,
        ...(error ? { error } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        softDeadline: softDeadlineState,
        budgetHit,
        partial,
        deliveryOnly,
        ...(stderr && !ok ? { stderr } : {}),
        durationMs: Date.now() - startedAt,
        ...(mkdirError ? { workspaceError: mkdirError.message } : {}),
      });
    });
  }).finally(() => {
    cleanupModelPatch();
    cleanupDefaultPatch();
    cleanupPolicyPatch();
    cleanupDeliveryState();
  });
}

function killChild(child) {
  const alreadyKilled = Boolean(child.killed);
  // A SIGSTOPped child would leave SIGTERM pending forever; wake it first.
  try { child.kill('SIGCONT'); } catch { /* already gone */ }
  try {
    if (!alreadyKilled) child.kill('SIGTERM');
  } catch { /* already gone */ }
  const t = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }, 1000);
  if (typeof t.unref === 'function') t.unref();
}

export default runAgentTask;
