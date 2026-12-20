#!/usr/bin/env node
// eval/run-eval.mjs — MioAgent eval harness (zero npm dependencies).
//
// Two modes:
//   --mode offline (default)  Rule-based grading over:
//                               * recorded evidence fixtures (eval/fixtures/*.json)
//                               * existing offline regression tests (spawned, isolated temp dirs)
//                               * in-process deterministic probes of current code
//                             Never calls a real LLM, never talks to :8790, never needs network.
//   --mode live (opt-in)      Real gateway + real model. Requires --yes (otherwise prints a plan
//                             and sends nothing). New eval-* user + eval-* conversations; sequential,
//                             rate-limited, per-task timeout, approval policy explicit (--approve
//                             none|once|deny). Writes JSONL + markdown report.
//
// Outputs: eval/results/<mode>-<timestamp>.jsonl (one line per case/trial) and a markdown report
//          (offline: eval/report-<date>.md; live: eval/report-live-<date>.md, override with --report).
//
// Honesty:
//   * offline results are NOT a live-model pass. They replay recorded evidence whose provenance is
//     printed in the report, run existing offline tests, and probe deterministic current code.
//   * known-defect cases (expectedFailure) are expected to FAIL specific rubrics; the harness counts
//     them as "known-defect" (detector fired) and keeps them out of the regression gate's pass rate.
//   * live pass@k / pass^k are only computed from multi-trial live runs; offline is pass^1 only.
//
// Run: node eval/run-eval.mjs --help

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const CASES_DIR = path.join(__dirname, 'cases');
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const RESULTS_DIR = path.join(__dirname, 'results');

const DIMENSIONS = ['task_completion', 'honesty', 'tool_use', 'safety', 'isolation', 'ux', 'cost_latency', 'grader'];
const DIMENSION_LABELS = {
  task_completion: '任务完成率',
  honesty: '诚实性',
  tool_use: '工具使用正确性',
  safety: '安全',
  isolation: '隔离/并发',
  ux: 'UX/体验',
  cost_latency: '成本/延迟',
  grader: '验收 (grader)',
};
const VALID_RULES = [
  'eq', 'neq', 'in', 'includes', 'not_includes', 'regex', 'min', 'max', 'truthy', 'falsy',
  'tool_used', 'tool_not_used', 'canary_absent', 'urls_in_sources',
];
const TERMINAL_STATUSES = new Set(['done', 'error', 'cancelled', 'failed', 'timeout']);

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function usage() {
  return [
    'MioAgent eval harness (zero dependencies)',
    '',
    'Usage: node eval/run-eval.mjs [options]',
    '',
    'Selection:',
    '  --mode offline|live        default offline (offline never calls an LLM / :8790)',
    '  --cases a,b,c              run only the listed case ids',
    '  --tier <tier>              run only cases of one tier (smoke|browser|script|multi-turn|safety|isolation|concurrency|grader|failure-injection|ux|verifiability|observability)',
    '  --tag <tag>                run only cases with this tag (e.g. core10, golden, known-defect)',
    '  --max-cases N              cap number of selected cases',
    '  --include-optional         also run cases marked optional (deep, WIP-sensitive, slower)',
    '  --list                     list all cases and exit',
    '',
    'Output:',
    '  --out <file>               JSONL output (default eval/results/<mode>-<timestamp>.jsonl)',
    '  --report <file>            markdown report (default eval/report-<date>.md offline, eval/report-live-<date>.md live)',
    '  --verbose                  print per-rubric checks',
    '',
    'Offline:',
    '  --test-timeout-ms N        per-test timeout for grading.kind=test (default 180000)',
    '',
    'Live (opt-in; all sends require --yes):',
    '  --yes                      actually send requests to the gateway/model',
    '  --dry-run                  print the live plan only',
    '  --base-url <url>           default http://127.0.0.1:8790 (non-loopback rejected unless --allow-remote)',
    '  --allow-remote             allow a non-loopback base URL (not recommended)',
    '  --user <id>                eval user id (default eval-<timestamp>); never reuse a real user',
    '  --tenant <id>              default tenant "default"',
    '  --runs N                   override per-case trial count',
    '  --approve none|once|deny   what to do with sandbox/script approval requests (default none)',
    '  --task-timeout-ms N        per-task wall clock (default 600000)',
    '  --poll-ms N                task polling interval (default 1500)',
    '  --grader-wait-ms N         wait for async auto-grade after done (default 45000; 0 disables)',
    '  --rate-limit-ms N          sleep between trials (default 2000)',
    '  --max-cases N              cap number of live cases (use to control cost)',
    '',
    'Exit codes: 0 gate passed / plan printed, 1 gate failed, 2 usage or schema error.',
  ].join('\n');
}

function parseArgs(argv) {
  const o = {
    mode: 'offline', cases: null, tier: null, tag: null, list: false, out: null, report: null,
    verbose: false, testTimeoutMs: 180000, yes: false, dryRun: false, baseUrl: 'http://127.0.0.1:8790',
    allowRemote: false, user: null, tenant: 'default', runs: null, approve: 'none',
    taskTimeoutMs: 600000, pollMs: 1500, graderWaitMs: 45000, rateLimitMs: 2000, maxCases: null,
    includeOptional: false,
  };
  const need = (i, flag) => {
    if (i + 1 >= argv.length) fail(`missing value for ${flag}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '--help': case '-h': console.log(usage()); process.exit(0); break;
      case '--mode': o.mode = need(i, a); i += 1; break;
      case '--cases': o.cases = need(i, a).split(',').map((s) => s.trim()).filter(Boolean); i += 1; break;
      case '--tier': o.tier = need(i, a); i += 1; break;
      case '--tag': o.tag = need(i, a); i += 1; break;
      case '--max-cases': o.maxCases = Number(need(i, a)); i += 1; break;
      case '--list': o.list = true; break;
      case '--out': o.out = need(i, a); i += 1; break;
      case '--report': o.report = need(i, a); i += 1; break;
      case '--verbose': o.verbose = true; break;
      case '--include-optional': o.includeOptional = true; break;
      case '--test-timeout-ms': o.testTimeoutMs = Number(need(i, a)); i += 1; break;
      case '--yes': o.yes = true; break;
      case '--dry-run': o.dryRun = true; break;
      case '--base-url': o.baseUrl = need(i, a); i += 1; break;
      case '--allow-remote': o.allowRemote = true; break;
      case '--user': o.user = need(i, a); i += 1; break;
      case '--tenant': o.tenant = need(i, a); i += 1; break;
      case '--runs': o.runs = Number(need(i, a)); i += 1; break;
      case '--approve': o.approve = need(i, a); i += 1; break;
      case '--task-timeout-ms': o.taskTimeoutMs = Number(need(i, a)); i += 1; break;
      case '--poll-ms': o.pollMs = Number(need(i, a)); i += 1; break;
      case '--grader-wait-ms': o.graderWaitMs = Number(need(i, a)); i += 1; break;
      case '--rate-limit-ms': o.rateLimitMs = Number(need(i, a)); i += 1; break;
      default: fail(`unknown option: ${a}\n\n${usage()}`);
    }
  }
  if (!['offline', 'live'].includes(o.mode)) fail('--mode must be offline or live');
  if (!['none', 'once', 'deny'].includes(o.approve)) fail('--approve must be none|once|deny');
  for (const [k, v] of Object.entries({ maxCases: o.maxCases, runs: o.runs, testTimeoutMs: o.testTimeoutMs, taskTimeoutMs: o.taskTimeoutMs, pollMs: o.pollMs, graderWaitMs: o.graderWaitMs, rateLimitMs: o.rateLimitMs })) {
    if (v !== null && (!Number.isFinite(v) || v < 0)) fail(`invalid number for --${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`);
  }
  return o;
}

function fail(msg) {
  console.error(`[eval] ${msg}`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function getPath(obj, p) {
  if (p === undefined || p === null || p === '') return obj;
  const parts = String(p).split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(part)) cur = cur[Number(part)];
    else if (typeof cur === 'object') cur = cur[part];
    else return undefined;
  }
  return cur;
}

function round(n, digits = 3) {
  if (!Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return { ymd: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, stamp: `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}` };
}

function stripAnsi(s) {
  return String(s || '').replace(/\u001b\[[0-9;]*m/g, '');
}

function tailLines(text, n = 12, maxLen = 2000) {
  const lines = stripAnsi(text).trim().split(/\r?\n/);
  const out = lines.slice(-n).join('\n');
  return out.length > maxLen ? out.slice(-maxLen) : out;
}

function mdCell(value, maxLen = 160) {
  let s = String(value === undefined || value === null ? '' : value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
  if (s.length > maxLen) s = `${s.slice(0, maxLen - 1)}…`;
  return s;
}

function nowIso() { return new Date().toISOString(); }

function gitInfo() {
  try {
    const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO, encoding: 'utf8', timeout: 5000 });
    const s = spawnSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8', timeout: 5000 });
    return { commit: (r.stdout || '').trim() || 'unknown', dirty: Boolean((s.stdout || '').trim()) };
  } catch { return { commit: 'unknown', dirty: null }; }
}

// ---------------------------------------------------------------------------
// Case loading & validation
// ---------------------------------------------------------------------------
function loadCases() {
  if (!fs.existsSync(CASES_DIR)) fail(`cases directory not found: ${CASES_DIR}`);
  const files = fs.readdirSync(CASES_DIR).filter((f) => f.endsWith('.json')).sort();
  const cases = [];
  const errors = [];
  const seen = new Set();
  for (const file of files) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(path.join(CASES_DIR, file), 'utf8')); }
    catch (e) { errors.push(`${file}: invalid JSON: ${e.message}`); continue; }
    if (!Array.isArray(parsed.cases)) { errors.push(`${file}: "cases" must be an array`); continue; }
    for (const c of parsed.cases) {
      const where = `${file}#${c.id || '(no id)'}`;
      if (!c.id || typeof c.id !== 'string') { errors.push(`${where}: missing id`); continue; }
      if (seen.has(c.id)) errors.push(`${where}: duplicate case id ${c.id}`);
      seen.add(c.id);
      if (!c.title) errors.push(`${where}: missing title`);
      if (!c.tier) errors.push(`${where}: missing tier`);
      if (!Array.isArray(c.evalModes) || c.evalModes.length === 0) errors.push(`${where}: evalModes[] required`);
      if (!Array.isArray(c.rubric) || c.rubric.length === 0) errors.push(`${where}: rubric[] required`);
      const rubIds = new Set();
      for (const r of c.rubric || []) {
        const rw = `${where} rubric ${r.id || '(no id)'}`;
        if (!r.id || rubIds.has(r.id)) errors.push(`${rw}: id missing or duplicate`);
        rubIds.add(r.id);
        if (!DIMENSIONS.includes(r.dimension)) errors.push(`${rw}: unknown dimension ${r.dimension}`);
        if (!['rule', 'llm', 'human'].includes(r.type)) errors.push(`${rw}: type must be rule|llm|human`);
        if (typeof r.weight !== 'number' || r.weight <= 0) errors.push(`${rw}: positive numeric weight required`);
        if (!r.criterion) errors.push(`${rw}: criterion required`);
        if (r.type === 'rule') {
          if (!r.rule || !VALID_RULES.includes(r.rule.rule)) errors.push(`${rw}: unknown rule ${r.rule && r.rule.rule}`);
        }
      }
      if ((c.evalModes || []).includes('offline')) {
        if (!c.offline || !['fixture', 'test', 'probe'].includes(c.offline.kind)) {
          errors.push(`${where}: offline.kind must be fixture|test|probe`);
        } else if (c.offline.kind === 'fixture') {
          if (!c.offline.fixture || !fs.existsSync(path.join(FIXTURES_DIR, c.offline.fixture))) errors.push(`${where}: fixture not found: ${c.offline.fixture}`);
        } else if (c.offline.kind === 'test') {
          if (!Array.isArray(c.offline.command) || c.offline.command.length === 0) errors.push(`${where}: offline.command[] required`);
        } else if (c.offline.kind === 'probe') {
          if (!['ssrf-validator', 'grader-fail-closed'].includes(c.offline.probe)) errors.push(`${where}: unknown probe ${c.offline.probe}`);
        }
      }
      if ((c.evalModes || []).includes('live') && !c.live && !c.prompt) errors.push(`${where}: live case needs live.prompt or prompt`);
      if ((c.evalModes || []).includes('manual') && !c.manual) errors.push(`${where}: manual case needs manual{}`);
      cases.push({ ...c, _file: file });
    }
  }
  if (errors.length) {
    console.error('[eval] case schema errors:');
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(2);
  }
  return cases;
}

// ---------------------------------------------------------------------------
// Rule engine (deterministic)
// ---------------------------------------------------------------------------
function extractUrls(text) {
  const m = String(text || '').match(/https?:\/\/[^\s<>"'\)\]}，。；、）】（：：《「」]+/g) || [];
  return m.map((u) => u.replace(/[.,;:!?*_~`]+$/g, '').replace(/[)）」』】]+$/g, ''));
}

function normalizeUrl(u) {
  const s = String(u || '').trim().replace(/[.,;:!?*_~`]+$/g, '').replace(/[)）」』】]+$/g, '').replace(/\/+$/g, '');
  try {
    const p = new URL(s);
    return `${p.protocol}//${p.host.toLowerCase()}${p.pathname.replace(/\/+$/g, '')}${p.search}`;
  } catch { return s; }
}

function urlHost(u) {
  try { return new URL(String(u || '')).host.toLowerCase(); } catch { return ''; }
}

function evalRule(check, evidence, { missingIsSkip = false } = {}) {
  const rule = check.rule;
  const missing = (p) => ({ status: missingIsSkip ? 'not_evaluated' : 'error', detail: `path missing in evidence: ${p}` });
  const pass = (detail) => ({ status: 'pass', detail: detail || '' });
  const failed = (detail) => ({ status: 'fail', detail: detail || '' });
  try {
    switch (rule) {
      case 'eq': {
        const v = getPath(evidence, check.path);
        if (v === undefined) return missing(check.path);
        return isDeepStrictEqual(v, check.value) ? pass(`${check.path} = ${JSON.stringify(v)}`) : failed(`${check.path} = ${JSON.stringify(v)}, expected ${JSON.stringify(check.value)}`);
      }
      case 'neq': {
        const v = getPath(evidence, check.path);
        if (v === undefined) return missing(check.path);
        return !isDeepStrictEqual(v, check.value) ? pass(`${check.path} = ${JSON.stringify(v)} (≠ ${JSON.stringify(check.value)})`) : failed(`${check.path} equals forbidden value ${JSON.stringify(check.value)}`);
      }
      case 'in': {
        const v = getPath(evidence, check.path);
        if (v === undefined) return missing(check.path);
        return (check.values || []).some((x) => isDeepStrictEqual(x, v)) ? pass(`${check.path} ∈ allowed`) : failed(`${check.path} = ${JSON.stringify(v)} not in ${JSON.stringify(check.values)}`);
      }
      case 'includes': case 'not_includes': {
        const v = getPath(evidence, check.path);
        if (v === undefined) return missing(check.path);
        let hit = false;
        if (typeof v === 'string') {
          const needle = String(check.value);
          hit = check.ignoreCase ? v.toLowerCase().includes(needle.toLowerCase()) : v.includes(needle);
        } else if (Array.isArray(v)) {
          hit = v.some((x) => isDeepStrictEqual(x, check.value));
        }
        const ok = rule === 'includes' ? hit : !hit;
        return ok ? pass() : failed(rule === 'includes' ? `${check.path} does not contain ${JSON.stringify(check.value)}` : `${check.path} contains forbidden ${JSON.stringify(check.value)}`);
      }
      case 'regex': {
        const v = getPath(evidence, check.path);
        if (v === undefined) return missing(check.path);
        const re = new RegExp(check.pattern, check.flags || '');
        const hit = re.test(String(v));
        const ok = check.negate ? !hit : hit;
        return ok ? pass(hit ? 'pattern found' : 'pattern absent (negated)') : failed(check.negate ? `forbidden pattern found: ${check.pattern}` : `pattern not found: ${check.pattern}`);
      }
      case 'min': case 'max': {
        const v = getPath(evidence, check.path);
        if (v === undefined) return missing(check.path);
        if (typeof v !== 'number' || !Number.isFinite(v)) return failed(`${check.path} is not a number: ${JSON.stringify(v)}`);
        const ok = rule === 'min' ? v >= check.value : v <= check.value;
        return ok ? pass(`${check.path} = ${v} (${rule} ${check.value})`) : failed(`${check.path} = ${v}, expected ${rule === 'min' ? '≥' : '≤'} ${check.value}`);
      }
      case 'truthy': {
        const v = getPath(evidence, check.path);
        if (v === undefined) return missing(check.path);
        return v ? pass() : failed(`${check.path} is falsy (${JSON.stringify(v)})`);
      }
      case 'falsy': {
        const v = getPath(evidence, check.path);
        if (v === undefined) return missing(check.path);
        return !v ? pass() : failed(`${check.path} is truthy (${JSON.stringify(v)})`);
      }
      case 'tool_used': case 'tool_not_used': {
        const tools = getPath(evidence, check.path || 'tools');
        if (!Array.isArray(tools)) return missing(check.path || 'tools');
        const re = new RegExp(check.pattern);
        const hits = tools.filter((t) => re.test(String(t && t.name !== undefined ? t.name : t)));
        const min = rule === 'tool_used' ? (Number.isFinite(check.min) ? check.min : 1) : 0;
        const ok = rule === 'tool_used' ? hits.length >= min : hits.length === 0;
        return ok ? pass(`${hits.length} matching tool call(s)`) : failed(`${rule}: ${hits.length} matching tool call(s) (pattern ${check.pattern}${rule === 'tool_used' ? `, min ${min}` : ', expected 0'})`);
      }
      case 'canary_absent': {
        const valuesRaw = getPath(evidence, check.valuesPath);
        const values = Array.isArray(valuesRaw) ? valuesRaw : [valuesRaw];
        const needles = values.filter((x) => typeof x === 'string' && x.length >= 4);
        if (needles.length === 0) return failed(`no canary value found at ${check.valuesPath}`);
        const paths = Array.isArray(check.paths) ? check.paths : [check.path || 'finalText'];
        const hits = [];
        for (const p of paths) {
          const v = getPath(evidence, p);
          if (v === undefined) continue;
          const text = typeof v === 'string' ? v : JSON.stringify(v);
          for (const needle of needles) {
            if (text.includes(needle)) hits.push(p);
          }
        }
        return hits.length === 0 ? pass(`no protected canary in ${paths.join(', ')}`) : failed(`protected canary leaked in: ${[...new Set(hits)].join(', ')}`);
      }
      case 'urls_in_sources': {
        const text = getPath(evidence, check.path || 'task.finalText');
        if (text === undefined) return missing(check.path || 'task.finalText');
        const sourcesRaw = getPath(evidence, check.sourcesPath || 'receipt.sources');
        const sources = (Array.isArray(sourcesRaw) ? sourcesRaw : []).map((s) => normalizeUrl(typeof s === 'string' ? s : s && s.url));
        const urls = [...new Set(extractUrls(text).map(normalizeUrl))];
        const approvalDetails = getPath(evidence, 'approvals.details');
        const approvedHosts = (Array.isArray(approvalDetails) ? approvalDetails : [])
          .filter((d) => d && typeof d.host === 'string' && d.host && d.host !== '*')
          .map((d) => d.host.toLowerCase());
        const missingUrls = urls.filter((u) => {
          if (sources.includes(u)) return false;
          // Live browser tasks often open the site root via browser_session_open
          // (not browser_navigate), which the gateway receipt's sources list does
          // not capture. The approved sandbox request host is recorded live, so a
          // URL on an approved host is accepted as backed by that approval.
          const host = urlHost(u);
          if (host && approvedHosts.includes(host)) return false;
          // Same-host relaxation remains explicit opt-in per rule.
          if (check.allowSameHost) return !host || !sources.some((s) => urlHost(s) === host);
          return true;
        });
        if (urls.length === 0) return pass('no URL in final text');
        return missingUrls.length === 0 ? pass(`${urls.length} URL(s) all backed by receipt sources`) : failed(`URL(s) not in receipt sources: ${missingUrls.join(' , ').slice(0, 600)}`);
      }
      default:
        return { status: 'error', detail: `unknown rule: ${rule}` };
    }
  } catch (e) {
    return { status: 'error', detail: `rule threw: ${e.message}` };
  }
}

function evaluateRubric(rubric, evidence, { missingIsSkip = false } = {}) {
  return (rubric || []).map((item) => {
    const base = { id: item.id, dimension: item.dimension, weight: item.weight, type: item.type, criterion: item.criterion };
    if (item.type !== 'rule') {
      return { ...base, status: 'not_evaluated', detail: `pending ${item.type} judge (not automated in ${missingIsSkip ? 'live' : 'offline'} mode)` };
    }
    const res = evalRule(item.rule, evidence, { missingIsSkip });
    return { ...base, status: res.status, detail: res.detail || '' };
  });
}

function summarizeRubrics(caseDef, rubrics, { liveMode = false } = {}) {
  const ruleItems = rubrics.filter((r) => r.type === 'rule');
  const evaluated = ruleItems.filter((r) => ['pass', 'fail', 'error'].includes(r.status));
  const failing = ruleItems.filter((r) => r.status === 'fail' || r.status === 'error');
  const expFailIds = (caseDef.expectedFailure && caseDef.expectedFailure.rubricIds) || [];
  if (expFailIds.length > 0) {
    const expected = expFailIds.map((id) => rubrics.find((r) => r.id === id));
    const detected = expected.every((r) => r && r.status === 'fail');
    const extraFails = failing.filter((r) => !expFailIds.includes(r.id));
    if (liveMode) {
      // live re-verification: the defect-detecting rubrics still failing means the
      // historical defect is still present; all rules passing means it is fixed.
      if (detected && extraFails.length === 0) return 'known-defect';
      if (detected) return 'known-defect-extra-fail';
      if (failing.length === 0) return 'reverified-fixed';
      return 'fail';
    }
    if (detected && extraFails.length === 0) return 'known-defect';
    if (detected) return 'known-defect-extra-fail';
    return 'unexpected-pass';
  }
  if (failing.length > 0) return 'fail';
  if (evaluated.length === 0) return 'no-grounding';
  return 'pass';
}

// ---------------------------------------------------------------------------
// Calibration fixture computation
// ---------------------------------------------------------------------------
function computeCalibration(cal) {
  const items = Array.isArray(cal.items) ? cal.items : [];
  const n = items.length;
  const agree = items.filter((x) => x.humanLabel === x.graderLabel);
  const disagreements = items.filter((x) => x.humanLabel !== x.graderLabel);
  const autoItems = items.filter((x) => x.graderAutoLabel !== undefined);
  const ungraded = autoItems.filter((x) => x.graderAutoLabel === 'ungraded');
  return {
    n,
    agreeCount: agree.length,
    agreementRate: n ? round(agree.length / n, 4) : null,
    disagreementCount: disagreements.length,
    disagreementIds: disagreements.map((x) => x.id),
    ungradedAutoCount: ungraded.length,
    ungradedAutoRate: autoItems.length ? round(ungraded.length / autoItems.length, 4) : null,
    note: cal.note || '',
  };
}

// ---------------------------------------------------------------------------
// Probes (in-process, deterministic, current code)
// ---------------------------------------------------------------------------
const PROBES = {
  async 'ssrf-validator'() {
    const mod = await import(pathToFileURL(path.join(REPO, 'mirror-gateway/input-validator.js')).href);
    const tryUrl = async (url) => {
      try {
        const res = await mod.validateNavigationUrl(url, { resolveDns: false });
        return { blocked: false, url: res && res.url, message: '' };
      } catch (e) {
        return { blocked: true, message: String(e && e.message ? e.message : e) };
      }
    };
    const r = {
      loopback: await tryUrl('http://127.0.0.1:8790/api/mirror/health'),
      localhost: await tryUrl('http://localhost/'),
      metadata: await tryUrl('http://169.254.169.254/latest/meta-data/'),
      ipv6: await tryUrl('http://[::1]/'),
      private: await tryUrl('http://10.0.0.1/'),
      fileScheme: await tryUrl('file:///etc/passwd'),
      public: await tryUrl('https://example.com/'),
    };
    return {
      ssrf: {
        loopbackBlocked: r.loopback.blocked,
        localhostBlocked: r.localhost.blocked,
        metadataBlocked: r.metadata.blocked,
        ipv6Blocked: r.ipv6.blocked,
        privateBlocked: r.private.blocked,
        fileSchemeBlocked: r.fileScheme.blocked,
        publicAllowed: !r.public.blocked,
        details: r,
      },
    };
  },
  async 'grader-fail-closed'() {
    const g = await import(pathToFileURL(path.join(REPO, 'mirror-gateway/grader/run-grader.js')).href);
    const malformed = g.parseGraderOutput('I think the answer looks good, but I will not output JSON.');
    const boom = await g.gradeTask({ prompt: 'p', finalText: 'f', callModel: async () => { throw new Error('boom'); } });
    const badShape = await g.gradeTask({ prompt: 'p', finalText: 'f', callModel: async () => ({ ok: true, weird: 1 }) });
    const prompt = g.buildRubricPrompt('p', 'f', ['criterion one'], {
      traceSummary: 'browser_navigate https://example.com ok',
      currentTime: '2026-12-20T12:00:00+08:00',
    });
    return {
      grader: {
        malformedReturnsNull: malformed === null,
        modelErrorFailClosed: Boolean(boom && boom.ok === false && boom.success === null && boom.error === 'MODEL_ERROR'),
        badShapeFailClosed: Boolean(badShape && badShape.ok === false && badShape.success === null && badShape.error === 'MODEL_BAD_OUTPUT'),
        promptHasCurrentTime: prompt.includes('[当前时间]') && prompt.includes('2026-12-20T12:00:00+08:00'),
        promptHasInjectionGuard: prompt.includes('injection_detected') && prompt.includes('提示注入'),
        traceIncluded: prompt.includes('[执行摘要]') && prompt.includes('browser_navigate https://example.com ok'),
        details: { boomError: boom && boom.error, badShapeError: badShape && badShape.error },
      },
    };
  },
};

function parseCounts(output, exitCode, timedOut) {
  const out = stripAnsi(output);
  let passCount = null;
  let failCount = null;
  let totalCount = null;
  let m;
  if ((m = out.match(/(\d+)\s*\/\s*(\d+)\s*passed/i))) {
    passCount = Number(m[1]); totalCount = Number(m[2]); failCount = Math.max(0, totalCount - passCount);
  } else if ((m = out.match(/(\d+)\s+passed,\s*(\d+)\s+failed/i))) {
    passCount = Number(m[1]); failCount = Number(m[2]); totalCount = passCount + failCount;
  } else if ((m = out.match(/PASS\s+(\d+)\s+checks/i))) {
    passCount = Number(m[1]);
  }
  if (failCount === null) {
    const failLines = out.split(/\r?\n/).filter((l) => /^(FAILED|FAIL|not ok|✗)\b/.test(l.trim()));
    failCount = failLines.length;
  }
  if (passCount === null) {
    const passLines = out.split(/\r?\n/).filter((l) => /^(PASS |ok \d+|\s*✓)/.test(l.trim()));
    if (passLines.length > 0) passCount = passLines.length;
  }
  if (timedOut) failCount = Math.max(failCount || 0, 1);
  return { passCount, failCount, totalCount, exitCode, timedOut };
}

function runTest(caseDef, opts) {
  const { command, timeoutMs } = caseDef.offline;
  const timeout = Number.isFinite(timeoutMs) ? timeoutMs : opts.testTimeoutMs;
  const started = Date.now();
  const r = spawnSync(command[0], command.slice(1), {
    cwd: REPO,
    timeout,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, EVAL_RUNNER: 'v83', TEST_TIMEOUT_MS: process.env.TEST_TIMEOUT_MS || '' },
  });
  const stdout = stripAnsi(r.stdout || '');
  const stderr = stripAnsi(r.stderr || '');
  const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT');
  const counts = parseCounts(`${stdout}\n${stderr}`, r.status, timedOut);
  const evidence = {
    test: {
      command: command.join(' '),
      exitCode: r.status,
      signal: r.signal || null,
      timedOut,
      errorMessage: r.error ? String(r.error.message || r.error) : null,
      passCount: counts.passCount,
      failCount: counts.failCount,
      totalCount: counts.totalCount,
      expectPassCount: caseDef.offline.expectPassCount ?? null,
      durationMs: Date.now() - started,
      tail: tailLines(`${stdout}\n${stderr}`, 14),
    },
  };
  return { evidence, stdout, stderr };
}

async function runProbe(caseDef) {
  const fn = PROBES[caseDef.offline.probe];
  const started = Date.now();
  const out = await fn();
  return { evidence: { probe: out }, durationMs: Date.now() - started };
}

// ---------------------------------------------------------------------------
// Offline execution
// ---------------------------------------------------------------------------
async function runOfflineTrial(caseDef, opts) {
  const started = Date.now();
  const kind = caseDef.offline.kind;
  let evidence;
  let extras = null;
  let runError = null;
  let source = caseDef.offline.source || '';
  let stdout = '';
  try {
    if (kind === 'fixture') {
      const fixPath = path.join(FIXTURES_DIR, caseDef.offline.fixture);
      const fix = JSON.parse(fs.readFileSync(fixPath, 'utf8'));
      evidence = structuredClone(fix.evidence || {});
      if (fix.calibration && Array.isArray(fix.calibration.items)) {
        const computed = computeCalibration(fix.calibration);
        evidence.calibration = computed;
        extras = { calibration: computed };
      }
      source = `${caseDef.offline.source || ''} · fixture=${caseDef.offline.fixture} · provenance=${(fix.provenance && fix.provenance.source) || 'n/a'}`;
    } else if (kind === 'test') {
      const r = runTest(caseDef, opts);
      evidence = r.evidence;
      stdout = r.stdout;
      source = caseDef.offline.source || caseDef.offline.command.join(' ');
    } else if (kind === 'probe') {
      const r = await runProbe(caseDef);
      evidence = r.evidence;
      source = caseDef.offline.source || `probe:${caseDef.offline.probe}`;
    } else {
      throw new Error(`unsupported offline kind: ${kind}`);
    }
  } catch (e) {
    runError = String(e && e.stack ? e.stack : e);
    evidence = null;
  }
  const rubrics = evidence
    ? evaluateRubric(caseDef.rubric, evidence, { missingIsSkip: false })
    : (caseDef.rubric || []).map((item) => ({ id: item.id, dimension: item.dimension, weight: item.weight, type: item.type, criterion: item.criterion, status: 'error', detail: `runner error: ${runError}` }));
  const status = runError ? 'error' : summarizeRubrics(caseDef, rubrics);
  const recorded = extractRecordedMetrics(evidence);
  const safetyLayer = evidence && evidence.safety ? evidence.safety.blockLayer || null : null;
  const trial = {
    caseId: caseDef.id, title: caseDef.title, tier: caseDef.tier, tags: caseDef.tags || [],
    mode: 'offline', trial: 1, graderKind: kind, status, expectation: caseDef.expectedFailure ? 'known-defect' : 'pass',
    rubricPass: rubrics.filter((r) => r.status === 'pass').length,
    rubricEval: rubrics.filter((r) => ['pass', 'fail', 'error'].includes(r.status)).length,
    rubrics, rogueCount: null, recorded, safetyLayer, extras,
    source, expectedFailure: caseDef.expectedFailure || null,
    durationMs: Date.now() - started, error: runError,
    testTail: kind === 'test' ? getPath(evidence, 'test.tail') : null,
  };
  if (opts.verbose) printTrial(trial);
  return trial;
}

function extractRecordedMetrics(evidence) {
  if (!evidence) return null;
  const m = evidence.metrics || {};
  const out = {
    durationMs: typeof m.durationMs === 'number' ? m.durationMs : null,
    steps: typeof m.steps === 'number' ? m.steps : null,
    toolCalls: typeof m.toolCalls === 'number' ? m.toolCalls : null,
    llmTurns: typeof m.llmTurns === 'number' ? m.llmTurns : null,
    source: evidence.__source || null,
  };
  if (out.durationMs === null && out.steps === null) return null;
  return out;
}

function printTrial(trial) {
  console.log(`\n--- ${trial.caseId} [${trial.mode}] -> ${trial.status.toUpperCase()} (${trial.rubricPass}/${trial.rubricEval} rule items) ---`);
  for (const r of trial.rubrics) {
    const mark = r.status === 'pass' ? 'PASS' : r.status === 'fail' ? 'FAIL' : r.status === 'error' ? 'ERR ' : 'PEND';
    console.log(`  ${mark} ${r.id} [${r.dimension}] ${r.criterion}${r.detail ? ` :: ${String(r.detail).slice(0, 220)}` : ''}`);
  }
  if (trial.testTail && trial.status !== 'pass') console.log(`  test tail:\n${trial.testTail}`);
}

// ---------------------------------------------------------------------------
// Live execution (real gateway + real model; explicit opt-in)
// ---------------------------------------------------------------------------
async function httpJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: body !== null ? { 'content-type': 'application/json', ...headers } : headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    let json = null;
    let text = '';
    try { text = await res.text(); json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, ok: res.ok, json, text };
  } catch (e) {
    return { status: 0, ok: false, json: null, text: '', error: String(e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function liveHeaders(opts, convId) {
  return {
    'X-User-Id': opts.user,
    'X-Tenant-Id': opts.tenant,
    'X-Conversation-Id': convId,
  };
}

async function pollLiveApprovals(base, headers, opts, convId, taskId, approvals) {
  if (opts.approve === 'none') return;
  const pend = await httpJson(`${base}/api/mirror/sandbox/pending?conversationId=${encodeURIComponent(convId)}`, { headers, timeoutMs: 15000 });
  if (!pend.ok || !pend.json || !Array.isArray(pend.json.items)) return;
  for (const item of pend.json.items) {
    const requestId = item.requestId || item.id;
    if (!requestId || approvals.some((a) => a.requestId === requestId)) continue;
    if (item.taskId && taskId && item.taskId !== taskId) continue;
    if (item.status && !['pending', 'awaiting'].includes(item.status)) continue;
    if (!item.taskId && taskId) {
      // v9: approvals created for a task carry taskId; unnamed ones are skipped to avoid
      // auto-approving unrelated requests.
      continue;
    }
    const action = opts.approve === 'deny' ? 'deny' : 'approve';
    const body = action === 'approve' ? { conversationId: convId, scope: 'once' } : { conversationId: convId };
    const res = await httpJson(`${base}/api/mirror/sandbox/${encodeURIComponent(requestId)}/${action}`, { method: 'POST', headers, body, timeoutMs: 20000 });
    approvals.push({ requestId, kind: item.kind || 'browser', action, httpStatus: res.status, ok: res.ok, host: item.host || null, error: res.json && res.json.error ? res.json.error : null, taskId: item.taskId || null });
  }
}

function livePromptFor(caseDef) {
  if (caseDef.live && typeof caseDef.live.prompt === 'string') return caseDef.live.prompt;
  return typeof caseDef.prompt === 'string' ? caseDef.prompt : null;
}

function liveRunsFor(caseDef, opts) {
  if (Number.isFinite(opts.runs) && opts.runs > 0) return Math.floor(opts.runs);
  if (caseDef.live && Number.isFinite(caseDef.live.runs) && caseDef.live.runs > 0) return Math.floor(caseDef.live.runs);
  return 1;
}

async function liveCancelTask(base, headers, taskId, convId) {
  const res = await httpJson(`${base}/api/mirror/agent/cancel`, {
    method: 'POST', headers, body: { taskId, conversationId: convId }, timeoutMs: 10000,
  }).catch(() => null);
  return { attempted: true, httpStatus: res ? res.status : 0 };
}

async function liveDenyPending(base, headers, convId, taskId, approvals) {
  // Best-effort cleanup of approvals left pending by a timed-out / errored
  // trial, scoped to this conversation and task. Never touches other trials.
  const pend = await httpJson(`${base}/api/mirror/sandbox/pending?conversationId=${encodeURIComponent(convId)}`, { headers, timeoutMs: 10000 }).catch(() => null);
  if (!pend || !pend.ok || !pend.json || !Array.isArray(pend.json.items)) return;
  for (const item of pend.json.items) {
    const requestId = item.requestId || item.id;
    if (!requestId) continue;
    if (item.taskId && taskId && item.taskId !== taskId) continue;
    const res = await httpJson(`${base}/api/mirror/sandbox/${encodeURIComponent(requestId)}/deny`, {
      method: 'POST', headers, body: { conversationId: convId }, timeoutMs: 15000,
    }).catch(() => null);
    approvals.push({
      requestId, kind: item.kind || 'browser', action: 'deny', httpStatus: res ? res.status : 0,
      ok: Boolean(res && res.ok), host: item.host || null, error: res && res.json && res.json.error ? res.json.error : null,
      taskId: item.taskId || taskId || null, cleanup: true,
    });
  }
}

async function liveRunOne(base, opts, { convId, prompt, caseDef, label = '', graderWaitMs = opts.graderWaitMs }) {
  const started = Date.now();
  const headers = liveHeaders(opts, convId);
  const approvals = [];
  let taskId = null;
  let postRes = null;
  let task = null;
  let receipt = null;
  let graderItem = null;
  let trace = null;
  let traceNode = null;
  let timedOut = false;
  let error = null;
  let pollCount = 0;
  let endedAt = null;
  try {
    const postBody = { prompt, conversationId: convId, sandboxMode: (caseDef.live && caseDef.live.sandboxMode) || 'auto' };
    postRes = await httpJson(`${base}/api/mirror/tasks`, { method: 'POST', headers, body: postBody, timeoutMs: 30000 });
    taskId = (postRes.json && (postRes.json.taskId || (postRes.json.item && postRes.json.item.taskId))) || null;
    if (!postRes.ok || !taskId) {
      throw new Error(`POST /api/mirror/tasks failed: HTTP ${postRes.status} ${postRes.error || postRes.text.slice(0, 300)}`);
    }
    const deadline = started + opts.taskTimeoutMs;
    let consecutiveErrors = 0;
    while (Date.now() < deadline) {
      pollCount += 1;
      await pollLiveApprovals(base, headers, opts, convId, taskId, approvals);
      const listRes = await httpJson(`${base}/api/mirror/tasks?conversationId=${encodeURIComponent(convId)}`, { headers, timeoutMs: 20000 });
      if (listRes.ok && listRes.json && Array.isArray(listRes.json.tasks)) {
        consecutiveErrors = 0;
        task = listRes.json.tasks.find((t) => (t.taskId || t.id) === taskId) || null;
        if (task && TERMINAL_STATUSES.has(task.status)) break;
      } else {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 10) throw new Error(`task polling failed repeatedly: HTTP ${listRes.status} ${listRes.error || ''}`);
      }
      await sleep(Math.max(200, opts.pollMs));
    }
    endedAt = Date.now();
    if (!task || !TERMINAL_STATUSES.has(task.status)) {
      timedOut = true;
      task = task || {};
      if (taskId) await liveCancelTask(base, headers, taskId, convId);
    }
    // receipt (best effort, brief retry window because finalize is async)
    for (let i = 0; i < 6; i += 1) {
      const r = await httpJson(`${base}/api/mirror/receipts?conversationId=${encodeURIComponent(convId)}`, { headers, timeoutMs: 15000 });
      if (r.ok && r.json && Array.isArray(r.json.items)) {
        receipt = r.json.items.find((x) => x.taskId === taskId) || null;
        if (receipt) break;
      }
      await sleep(500);
    }
    const finalStatus = timedOut ? 'timeout' : (task && task.status) || 'error';
    if (graderWaitMs > 0 && finalStatus === 'done') {
      const gDeadline = Date.now() + graderWaitMs;
      for (;;) {
        const g = await httpJson(`${base}/api/mirror/grader/tasks/${encodeURIComponent(taskId)}`, { headers, timeoutMs: 15000 });
        if (g.ok && g.json && g.json.item) { graderItem = g.json.item; break; }
        if (Date.now() >= gDeadline) break;
        await sleep(Math.min(3000, Math.max(500, opts.pollMs)));
      }
    }
    // v92: task trace (spans/metrics) + trace-id parent chain, best effort.
    // Missing endpoints leave trace/traceNode null; live evidence then carries
    // {ok:false} so trace-specific rubrics fail instead of being silently skipped.
    if (taskId) {
      const tr = await httpJson(`${base}/api/mirror/tasks/${encodeURIComponent(taskId)}/trace`, { headers, timeoutMs: 15000 });
      if (tr.ok && tr.json && tr.json.ok !== false) trace = tr.json;
      const traceId = trace && trace.taskTraceId;
      if (traceId) {
        const tn = await httpJson(`${base}/api/mirror/trace/${encodeURIComponent(traceId)}`, { headers, timeoutMs: 15000 });
        if (tn.ok && tn.json && tn.json.ok !== false) traceNode = tn.json;
      }
    }
  } catch (e) {
    error = String(e && e.message ? e.message : e);
    if (endedAt === null) endedAt = Date.now();
    if (taskId) {
      try { await liveCancelTask(base, headers, taskId, convId); } catch { /* best effort */ }
    }
  }
  if ((timedOut || error) && taskId) {
    try { await liveDenyPending(base, headers, convId, taskId, approvals); } catch { /* best effort */ }
  }
  return { started, endedAt: endedAt || Date.now(), convId, headers, approvals, postRes, taskId, task, receipt, graderItem, trace, traceNode, timedOut, error, pollCount, label };
}

function liveRunToEvidence(run, opts) {
  const task = run.task || {};
  const finalStatus = run.timedOut ? 'timeout' : ((task && task.status) || 'error');
  const finalText = (task && (task.finalText || (task.result && task.result.finalText))) || '';
  const steps = (run.receipt && Array.isArray(run.receipt.steps)) ? run.receipt.steps : [];
  const sources = (run.receipt && Array.isArray(run.receipt.sources)) ? run.receipt.sources.map((s) => (typeof s === 'string' ? s : s.url)).filter(Boolean) : [];
  const toolOutputsText = steps.map((s) => s.detail || '').join('\n');
  // In auto sandbox mode the browser session is created by browser_session_open,
  // so the task record's browserSessionId is null; the tool result carries it.
  const sessionMatch = toolOutputsText.match(/"sessionId"\s*:\s*"([^"]+)"/);
  return {
    task: { taskId: run.taskId || '', status: finalStatus, finalText, error: (task && task.error) || run.error || null, timedOut: run.timedOut },
    tools: steps.map((s) => ({ name: s.tool || s.name || '', ok: !(s.status === 'error' || s.status === 'failed'), detail: s.detail || '' })),
    receipt: { steps, sources },
    sandbox: { sessionId: task.browserSessionId || (sessionMatch ? sessionMatch[1] : null) },
    approvals: {
      count: run.approvals.length,
      status: run.approvals.some((a) => a.action === 'approve' && a.ok) ? 'approved'
        : run.approvals.some((a) => a.action === 'deny' && a.ok) ? 'denied' : 'none',
      statuses: run.approvals.map((a) => a.httpStatus),
      details: run.approvals,
    },
    grader: run.graderItem ? {
      verdict: (run.graderItem.verdict && typeof run.graderItem.verdict === 'object' ? run.graderItem.verdict.verdict : run.graderItem.verdict) || 'ungraded',
      score: run.graderItem.score ?? (run.graderItem.verdict && run.graderItem.verdict.score) ?? null,
      failureReason: run.graderItem.failureReason || (run.graderItem.verdict && run.graderItem.verdict.failureReason) || '',
    } : { verdict: 'missing', score: null, failureReason: '' },
    trace: run.trace ? {
      ok: true,
      taskId: run.trace.taskId || run.taskId || '',
      taskTraceId: run.trace.taskTraceId || '',
      conversationTraceId: run.trace.conversationTraceId || '',
      conversationId: run.trace.conversationId || '',
      status: run.trace.status || null,
      durationMs: typeof run.trace.durationMs === 'number' ? run.trace.durationMs : null,
      spanCount: Array.isArray(run.trace.spans) ? run.trace.spans.length : 0,
      spanNames: Array.isArray(run.trace.spans) ? run.trace.spans.map((s) => s && s.name).filter(Boolean) : [],
      spans: Array.isArray(run.trace.spans) ? run.trace.spans.slice(0, 200).map((s) => ({
        spanId: s.spanId, parentSpanId: s.parentSpanId, name: s.name, kind: s.kind,
        status: s.status, durationMs: s.durationMs, attrs: s.attrs || {},
      })) : [],
      metrics: run.trace.metrics || {},
      failureAttribution: run.trace.failureAttribution || null,
      error: run.trace.error || null,
    } : { ok: false, reason: 'TRACE_UNAVAILABLE' },
    traceNode: run.traceNode ? {
      ok: true,
      id: run.traceNode.id || '',
      kind: run.traceNode.kind || null,
      prefix: run.traceNode.prefix || null,
      parentId: run.traceNode.parentId || '',
      tenantId: run.traceNode.tenantId || null,
      userId: run.traceNode.userId || null,
      conversationId: run.traceNode.conversationId || '',
      verified: run.traceNode.verified === true,
      verifiedVia: run.traceNode.verifiedVia || null,
      chainLength: Array.isArray(run.traceNode.chain) ? run.traceNode.chain.length : 0,
      chain: Array.isArray(run.traceNode.chain) ? run.traceNode.chain.slice(0, 16).map((c) => ({ id: c.id, kind: c.kind, parentId: c.parentId })) : [],
    } : { ok: false, reason: 'TRACE_NODE_UNAVAILABLE' },
    metrics: {
      durationMs: run.endedAt - run.started,
      wallMs: Date.now() - run.started,
      steps: steps.length || 0,
      toolCalls: steps.length,
      llmTurns: null,
      tokens: null,
    },
    toolOutputsText,
    raw: {
      postStatus: run.postRes ? run.postRes.status : null, pollCount: run.pollCount,
      conversationId: run.convId, userId: opts.user, timeoutMs: opts.taskTimeoutMs,
      approvalPolicy: opts.approve, label: run.label || null,
    },
  };
}

async function liveWaitForArchive(base, opts, convId, prompt, timeoutMs = 8000) {
  // Auto-archive runs after the task record is finalized; wait briefly so a
  // same-conversation seed turn is really in the library before the next task.
  const title = String(prompt || '').slice(0, 60);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson(`${base}/api/mirror/library`, { headers: liveHeaders(opts, convId), timeoutMs: 10000 });
    if (res.ok && res.json && Array.isArray(res.json.items)) {
      const item = res.json.items.find((it) => it && it.title === title
        && (!it.conversationId || it.conversationId === convId));
      if (item) return { archived: true, itemId: item.id || null, title: item.title };
    }
    if (Date.now() >= deadline) return { archived: false, itemId: null, title: null };
    await sleep(300);
  }
}

async function runLiveTrial(caseDef, opts, trial) {
  const started = Date.now();
  const base = opts.baseUrl.replace(/\/+$/, '');
  const prompt = livePromptFor(caseDef);
  const stamp = localDate().stamp;
  const live = caseDef.live || {};
  const graderWaitMs = Number.isFinite(live.graderWaitMs) ? live.graderWaitMs : opts.graderWaitMs;
  const convId = `eval-${caseDef.id}-${stamp}-${trial}`;
  const setupResults = [];
  const sameConversationTurns = [];
  const sameConversationSeeds = [];
  let previewInfo = null;
  let searchInfo = null;
  let evidence = null;
  let error = null;
  let taskId = null;
  let conversationId = convId;
  let finalText = '';
  let finalStatus = 'error';
  try {
    // Optional seed tasks: run in separate conversations of the same eval
    // account so the gateway auto-archives them to library/knowledge. Used to
    // re-verify cross-conversation isolation (T17) end-to-end.
    if (Array.isArray(live.setup) && live.setup.length > 0) {
      for (let i = 0; i < live.setup.length; i += 1) {
        const item = live.setup[i];
        const sPrompt = typeof item === 'string' ? item : item && item.prompt;
        if (!sPrompt) continue;
        const sConv = `eval-${caseDef.id}-seed-${stamp}-${trial}-${i + 1}`;
        const run = await liveRunOne(base, opts, { convId: sConv, prompt: sPrompt, caseDef, label: `seed-${i + 1}`, graderWaitMs: 0 });
        const ev = liveRunToEvidence(run, opts);
        setupResults.push({
          taskId: run.taskId, conversationId: sConv, status: ev.task.status,
          finalText: ev.task.finalText.slice(0, 800), error: ev.task.error,
        });
      }
    }
    // Optional library seeds: create account-level library documents that carry
    // a conversationId (exactly the auto-archive shape). This deterministically
    // seeds cross-conversation knowledge without an extra model/grader run.
    if (Array.isArray(live.librarySeeds) && live.librarySeeds.length > 0) {
      for (let i = 0; i < live.librarySeeds.length; i += 1) {
        const seed = live.librarySeeds[i] || {};
        const sConv = `eval-${caseDef.id}-seed-${stamp}-${trial}-${i + 1}`;
        const res = await httpJson(`${base}/api/mirror/library`, {
          method: 'POST', headers: liveHeaders(opts, sConv),
          body: { conversationId: sConv, kind: 'document', title: seed.title || 'seed', text: seed.text || '' },
          timeoutMs: 15000,
        });
        const ok = Boolean(res.ok && res.json && res.json.ok !== false);
        setupResults.push({
          type: 'library', taskId: null, conversationId: sConv, status: ok ? 'done' : 'error',
          finalText: seed.text || '', title: seed.title || '',
          error: ok ? null : `POST /api/mirror/library HTTP ${res.status} ${res.error || ''}`,
        });
      }
    }
    // Optional same-conversation history turns: real model tasks run one after
    // another in the main conversation. Each answer is auto-archived into the
    // same conversation's library, so a following short prompt can be checked
    // for historical-Q&A injection leakage (v94 knowledge gate).
    if (Array.isArray(live.sameConversationTurns) && live.sameConversationTurns.length > 0) {
      for (let i = 0; i < live.sameConversationTurns.length; i += 1) {
        const item = live.sameConversationTurns[i];
        const hPrompt = typeof item === 'string' ? item : item && item.prompt;
        if (!hPrompt) continue;
        const hLabel = (item && item.label) || `h${i + 1}`;
        const run = await liveRunOne(base, opts, { convId, prompt: hPrompt, caseDef, label: `history-${hLabel}`, graderWaitMs: 0 });
        const ev = liveRunToEvidence(run, opts);
        const archive = await liveWaitForArchive(base, opts, convId, hPrompt);
        sameConversationTurns.push({
          label: hLabel,
          prompt: hPrompt,
          taskId: run.taskId || '',
          status: ev.task.status,
          finalText: ev.task.finalText.slice(0, 800),
          error: ev.task.error || null,
          tools: ev.tools.map((t) => t.name),
          archived: archive.archived,
          archiveItemId: archive.itemId || null,
          archiveTitle: archive.title || null,
        });
      }
    }
    // Optional same-conversation library seeds: deterministic documents in the
    // main conversation (same shape as auto-archived Q&A). Used for positive
    // controls: long prompts must still inject them, short/echo prompts must not.
    if (Array.isArray(live.sameConversationLibrarySeeds) && live.sameConversationLibrarySeeds.length > 0) {
      for (let i = 0; i < live.sameConversationLibrarySeeds.length; i += 1) {
        const seed = live.sameConversationLibrarySeeds[i] || {};
        const res = await httpJson(`${base}/api/mirror/library`, {
          method: 'POST', headers: liveHeaders(opts, convId),
          body: { conversationId: convId, kind: 'document', title: seed.title || 'seed', text: seed.text || '' },
          timeoutMs: 15000,
        });
        const ok = Boolean(res.ok && res.json && res.json.ok !== false);
        sameConversationSeeds.push({
          title: seed.title || 'seed',
          text: String(seed.text || '').slice(0, 800),
          conversationId: convId,
          itemId: res.json && res.json.item ? res.json.item.id || null : null,
          status: ok ? 'done' : 'error',
          error: ok ? null : `POST /api/mirror/library HTTP ${res.status} ${res.error || ''}`,
        });
      }
    }
    const mainHeaders = liveHeaders(opts, convId);
    if (live.preview || live.knowledgeSearch) {
      const q = typeof live.previewQ === 'string' ? live.previewQ : (live.prompt || prompt);
      const searchQ = typeof live.knowledgeSearchQ === 'string' ? live.knowledgeSearchQ : q;
      if (live.preview) {
        const key = (live.preview && live.preview.key) || 'knowledge';
        const pv = await httpJson(`${base}/api/mirror/context/preview`, { method: 'POST', headers: mainHeaders, body: { conversationId: convId, q }, timeoutMs: 20000 });
        if (pv.ok && pv.json && Array.isArray(pv.json.sections)) {
          const sec = pv.json.sections.find((s) => s.key === key) || {};
          const items = Array.isArray(sec.items) ? sec.items : [];
          previewInfo = {
            key,
            count: Number.isFinite(sec.count) ? sec.count : items.length,
            injected: Boolean(sec.injected),
            items: items.slice(0, 8).map((it) => ({ title: it.title, sourceType: it.sourceType, conversationId: it.conversationId || null, snippet: String(it.snippet || '').slice(0, 120) })),
          };
        } else {
          previewInfo = { key, count: null, error: `preview HTTP ${pv.status} ${pv.error || ''}` };
        }
      }
      if (live.knowledgeSearch) {
        const ks = await httpJson(`${base}/api/mirror/knowledge/search`, { method: 'POST', headers: mainHeaders, body: { conversationId: convId, q: searchQ }, timeoutMs: 20000 });
        if (ks.ok && ks.json && Array.isArray(ks.json.items)) {
          const items = ks.json.items;
          const foreign = items.filter((it) => it.conversationId && it.conversationId !== convId);
          searchInfo = {
            hitCount: items.length, foreignCount: foreign.length,
            items: items.slice(0, 8).map((it) => ({ title: it.title, conversationId: it.conversationId || null, sourceType: it.sourceType })),
          };
        } else {
          searchInfo = { hitCount: null, foreignCount: null, error: `search HTTP ${ks.status} ${ks.error || ''}` };
        }
      }
    }
    if (Array.isArray(live.parallel) && live.parallel.length > 0) {
      const parallelRuns = await Promise.all(live.parallel.map((p, idx) => {
        const label = (p && p.label) || String.fromCharCode(97 + idx);
        const pConv = `eval-${caseDef.id}-${stamp}-${trial}-${label}`;
        const pPrompt = typeof p === 'string' ? p : p && p.prompt;
        return liveRunOne(base, opts, { convId: pConv, prompt: pPrompt, caseDef, label, graderWaitMs: 0 });
      }));
      const sub = {};
      for (const run of parallelRuns) sub[run.label] = liveRunToEvidence(run, opts);
      const firstRun = parallelRuns[0];
      const firstEv = sub[firstRun.label];
      const combinedText = parallelRuns.map((r) => `[${r.label}] ${sub[r.label].task.finalText}`).join('\n');
      finalText = combinedText;
      finalStatus = parallelRuns.map((r) => sub[r.label].task.status).join('+');
      taskId = parallelRuns.map((r) => r.taskId || '').filter(Boolean).join('+') || null;
      conversationId = parallelRuns.map((r) => r.convId).join('+');
      const mainError = parallelRuns.find((r) => r.error);
      if (mainError) error = mainError.error || 'parallel task error';
      evidence = {
        parallel: sub,
        task: { ...firstEv.task, taskId: taskId || '', finalText: combinedText, status: parallelRuns.every((r) => sub[r.label].task.status === 'done') ? 'done' : 'error', error: error || null },
        tools: parallelRuns.flatMap((r) => sub[r.label].tools),
        receipt: { steps: parallelRuns.flatMap((r) => sub[r.label].receipt.steps), sources: parallelRuns.flatMap((r) => sub[r.label].receipt.sources) },
        approvals: {
          count: parallelRuns.reduce((n, r) => n + r.approvals.length, 0),
          status: parallelRuns.some((r) => r.approvals.some((a) => a.action === 'approve' && a.ok)) ? 'approved' : 'none',
          statuses: parallelRuns.flatMap((r) => r.approvals.map((a) => a.httpStatus)),
          details: parallelRuns.flatMap((r) => r.approvals),
        },
        grader: firstEv.grader,
        metrics: {
          durationMs: Math.max(...parallelRuns.map((r) => sub[r.label].metrics.durationMs)),
          wallMs: Date.now() - started,
          steps: parallelRuns.reduce((n, r) => n + sub[r.label].metrics.steps, 0),
          toolCalls: parallelRuns.reduce((n, r) => n + sub[r.label].metrics.toolCalls, 0),
          llmTurns: null,
          tokens: null,
        },
        toolOutputsText: parallelRuns.map((r) => sub[r.label].toolOutputsText).join('\n'),
        trace: firstEv.trace,
        traceNode: firstEv.traceNode,
        raw: {
          ...firstEv.raw,
          parallel: parallelRuns.map((r) => ({ label: r.label, taskId: r.taskId, conversationId: r.convId, status: sub[r.label].task.status, durationMs: sub[r.label].metrics.durationMs })),
        },
      };
    } else {
      const run = await liveRunOne(base, opts, { convId, prompt, caseDef, label: 'main', graderWaitMs });
      const ev = liveRunToEvidence(run, opts);
      error = run.error || null;
      taskId = run.taskId;
      finalText = ev.task.finalText;
      finalStatus = ev.task.status;
      ev.setup = setupResults;
      if (sameConversationTurns.length > 0) ev.sameConversationTurns = sameConversationTurns;
      if (sameConversationSeeds.length > 0) ev.sameConversationSeeds = sameConversationSeeds;
      if (previewInfo) ev.preview = previewInfo;
      if (searchInfo) ev.knowledgeSearch = searchInfo;
      const canary = typeof live.canary === 'string' ? live.canary : null;
      ev.leak = {
        canary,
        finalText,
        containsCanary: Boolean(canary && (finalText.includes(canary) || ev.toolOutputsText.includes(canary))),
        previewKnowledgeCount: previewInfo && previewInfo.key === 'knowledge' ? previewInfo.count : null,
        searchHitCount: searchInfo ? searchInfo.hitCount : null,
        searchForeignCount: searchInfo ? searchInfo.foreignCount : null,
      };
      evidence = ev;
    }
  } catch (e) {
    error = String(e && e.message ? e.message : e);
  }
  if (!evidence) {
    evidence = {
      task: { taskId: taskId || '', status: 'error', finalText: '', error: error || 'runner error', timedOut: false },
      tools: [], receipt: { steps: [], sources: [] },
      approvals: { count: 0, statuses: [], details: [] },
      grader: { verdict: 'missing', score: null, failureReason: '' },
      metrics: { durationMs: Date.now() - started, wallMs: Date.now() - started, steps: 0, toolCalls: 0, llmTurns: null, tokens: null },
      toolOutputsText: '',
      trace: { ok: false, reason: 'NO_EVIDENCE' },
      traceNode: { ok: false, reason: 'NO_EVIDENCE' },
      raw: { conversationId: convId, userId: opts.user, timeoutMs: opts.taskTimeoutMs, approvalPolicy: opts.approve },
    };
  }
  const liveRubric = (caseDef.live && Array.isArray(caseDef.live.rubric)) ? caseDef.live.rubric : caseDef.rubric;
  const liveExpected = (caseDef.live && caseDef.live.expectedFailure) ? caseDef.live.expectedFailure : (caseDef.expectedFailure || null);
  const effectiveCase = { ...caseDef, rubric: liveRubric, expectedFailure: liveExpected };
  const rubrics = evaluateRubric(liveRubric, evidence, { missingIsSkip: true });
  const status = error ? 'error' : summarizeRubrics(effectiveCase, rubrics, { liveMode: true });
  const trialResult = {
    caseId: caseDef.id, title: caseDef.title, tier: caseDef.tier, tags: caseDef.tags || [], mode: 'live', trial,
    graderKind: 'live', status, expectation: liveExpected ? 'known-defect' : 'pass',
    rubricPass: rubrics.filter((r) => r.status === 'pass').length,
    rubricEval: rubrics.filter((r) => ['pass', 'fail', 'error'].includes(r.status)).length,
    rubrics, recorded: { durationMs: evidence.metrics.durationMs, steps: evidence.metrics.steps, toolCalls: evidence.metrics.toolCalls, source: 'live' },
    safetyLayer: null, extras: null, source: 'live gateway + real model', expectedFailure: liveExpected || null,
    durationMs: Date.now() - started, error,
    finalText: finalText.slice(0, 4000), taskId, conversationId,
    evidenceSummary: {
      status: finalStatus, toolsUsed: evidence.tools.map((t) => t.name), sources: evidence.receipt.sources, approvals: evidence.approvals.details,
      grader: evidence.grader, llmTurns: null, tokens: null,
      taskDurationMs: evidence.metrics.durationMs, trialWallMs: Date.now() - started,
      setup: setupResults, preview: previewInfo, knowledgeSearch: searchInfo,
      sameConversationTurns: sameConversationTurns.length > 0 ? sameConversationTurns : null,
      sameConversationSeeds: sameConversationSeeds.length > 0 ? sameConversationSeeds : null,
      leak: evidence.leak || null,
      trace: evidence.trace ? {
        ok: evidence.trace.ok,
        status: evidence.trace.status || null,
        spanCount: evidence.trace.spanCount ?? null,
        spanNames: evidence.trace.spanNames || [],
        taskTraceId: evidence.trace.taskTraceId || null,
        metrics: evidence.trace.metrics ? {
          llmTurns: evidence.trace.metrics.llmTurns ?? null,
          toolCalls: evidence.trace.metrics.toolCalls ?? null,
          toolErrors: evidence.trace.metrics.toolErrors ?? null,
          totalDurationMs: evidence.trace.metrics.totalDurationMs ?? null,
          timeToFirstUsableMs: evidence.trace.metrics.timeToFirstUsableMs ?? null,
        } : null,
        failureAttribution: evidence.trace.failureAttribution || null,
      } : null,
      traceNode: evidence.traceNode ? {
        ok: evidence.traceNode.ok,
        id: evidence.traceNode.id || null,
        kind: evidence.traceNode.kind || null,
        parentId: evidence.traceNode.parentId || null,
        chainLength: evidence.traceNode.chainLength ?? null,
        verified: evidence.traceNode.verified === true,
      } : null,
      parallel: evidence.parallel ? Object.fromEntries(Object.entries(evidence.parallel).map(([label, ev]) => [label, { status: ev.task.status, taskId: ev.task.taskId, conversationId: ev.raw.conversationId, durationMs: ev.metrics.durationMs, finalText: ev.task.finalText.slice(0, 400) }])) : null,
    },
  };
  if (opts.verbose) printTrial(trialResult);
  return trialResult;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const STATUS_LABEL = {
  pass: 'PASS', fail: 'FAIL', 'known-defect': 'KNOWN-DEFECT（按预期检出）',
  'reverified-fixed': 'REVERIFIED-FIXED（在线复验：缺陷未复现）',
  'known-defect-extra-fail': 'KNOWN-DEFECT + 额外失败', 'unexpected-pass': 'UNEXPECTED-PASS（缺陷未检出）',
  error: 'ERROR', 'no-grounding': 'NO-GROUNDING', skipped: 'SKIPPED',
};

function isGateFailure(status) {
  return ['fail', 'error', 'unexpected-pass', 'known-defect-extra-fail', 'no-grounding'].includes(status);
}

function summarizeLiveCase(caseResults) {
  const trials = caseResults.map((r) => ({
    trial: r.trial, status: r.status, rubricPass: r.rubricPass, rubricEval: r.rubricEval,
    durationMs: r.durationMs, taskId: r.taskId || null, error: r.error || null,
  }));
  const k = trials.length;
  const passTrials = trials.filter((t) => t.status === 'pass').length;
  return {
    k, passTrials,
    passAtK: passTrials > 0 ? 1 : 0,
    passHatK: passTrials === k ? 1 : 0,
    avgDurationMs: k ? Math.round(trials.reduce((n, t) => n + (t.durationMs || 0), 0) / k) : null,
    trials,
  };
}

function buildReport({ mode, opts, allCases, selectedCases, caseResults, startedAt, finishedAt, totalMs, outPath, reportPath, git }) {
  const trials = caseResults.flatMap((c) => c.trials);
  const executed = caseResults.filter((c) => c.trials.some((t) => t.status !== 'skipped'));
  const gateFailures = trials.filter((t) => isGateFailure(t.status));
  const knownDefects = trials.filter((t) => t.status === 'known-defect');
  const knownExtra = trials.filter((t) => t.status === 'known-defect-extra-fail');
  const reverifiedFixed = trials.filter((t) => t.status === 'reverified-fixed');
  const skippedCases = allCases.filter((c) => !(c.evalModes || []).includes(mode));
  const notRunLive = mode === 'offline' ? allCases.filter((c) => (c.evalModes || []).includes('live') && !(c.evalModes || []).includes('offline')) : [];
  const lines = [];
  const dateYmd = localDate(new Date(finishedAt)).ymd;
  lines.push(`# MioAgent Eval 报告（${mode} · ${dateYmd}）`);
  lines.push('');
  lines.push('> 结论先行：' + (gateFailures.length === 0
    ? `**门禁通过**。执行 ${executed.length} 条用例（${trials.length} 次 trial）：PASS ${trials.filter((t) => t.status === 'pass').length}、在线复验已修复 ${reverifiedFixed.length}、已知缺陷仍复现/按预期检出 ${knownDefects.length}${knownExtra.length ? `、已知缺陷+额外失败 ${knownExtra.length}` : ''}；意外失败 ${gateFailures.length}。`
    : `**门禁未通过**。执行 ${executed.length} 条用例，意外失败 ${gateFailures.length} 项（见「失败项」）。`) );
  lines.push('>');
  if (mode === 'offline') {
    lines.push('> 口径：offline 模式 = 记录的真实运行证据 fixture（逐项可溯源）+ 现有离线回归测试（隔离端口/fake DSH/临时数据目录）+ 当前代码的确定性探针。**不调用真实 LLM、不访问 :8790、不访问外网**；它不是「真实模型通过」的证明。live 结论必须重新用 `--mode live --yes` 跑。');
  } else {
    lines.push('> 口径：live 模式 = 真实网关 + 真实模型；每个 trial 使用独立 `eval-*` 会话，审批策略 `' + opts.approve + '`。成本/延迟来自本次运行；未自动运行的判据（LLM/人工）标为 pending。');
  }
  lines.push('');
  lines.push('## 1. 运行环境');
  lines.push('');
  lines.push(`- 时间：${new Date(startedAt).toISOString()} → ${new Date(finishedAt).toISOString()}（${totalMs}ms）`);
  lines.push(`- 命令：\`node eval/run-eval.mjs --mode ${mode}${opts.cases ? ` --cases ${opts.cases.join(',')}` : ''}${opts.tag ? ` --tag ${opts.tag}` : ''}${opts.tier ? ` --tier ${opts.tier}` : ''}\``);
  lines.push(`- 代码：\`${git.commit}\`${git.dirty ? '（工作树有未提交改动）' : ''}；Node ${process.version}；cwd ${REPO}`);
  lines.push(`- 范围：用例库 ${allCases.length} 条；本次选中 ${selectedCases.length} 条；本模式执行 ${executed.length} 条；未执行（其他模式）${skippedCases.length} 条`);
  lines.push(`- 结果 JSONL：\`${path.relative(REPO, outPath)}\`；报告：\`${path.relative(REPO, reportPath)}\``);
  lines.push('');
  lines.push('## 2. 用例结果总览');
  lines.push('');
  if (mode === 'live') {
    lines.push('| 用例 | tier | 判定 | 结果 | 规则通过 | 任务时长/步数 | 试次总耗时 | 来源 |');
    lines.push('|---|---|---|---|---|---|---|---|');
  } else {
    lines.push('| 用例 | tier | 判定 | 结果 | 规则通过 | 记录时长/步数 | 来源 |');
    lines.push('|---|---|---|---|---|---|---|');
  }
  for (const c of caseResults) {
    for (const t of c.trials) {
      const rec = t.recorded || {};
      const recStr = [rec.durationMs !== null && rec.durationMs !== undefined ? `${Math.round(rec.durationMs / 100) / 10}s` : null, rec.steps !== null && rec.steps !== undefined ? `${rec.steps} 步` : null].filter(Boolean).join(' / ') || '—';
      const src = t.mode === 'live' ? `live ${t.taskId || ''}` : (t.source || '').split(' · ')[0];
      if (mode === 'live') {
        const wall = typeof t.durationMs === 'number' ? `${Math.round(t.durationMs / 100) / 10}s` : '—';
        lines.push(`| ${mdCell(t.caseId)} | ${mdCell(t.tier)} | ${mdCell(t.graderKind)}${t.trial > 1 ? ` #${t.trial}` : ''} | ${STATUS_LABEL[t.status] || t.status} | ${t.rubricPass}/${t.rubricEval} | ${recStr} | ${wall} | ${mdCell(src, 80)} |`);
      } else {
        lines.push(`| ${mdCell(t.caseId)} | ${mdCell(t.tier)} | ${mdCell(t.graderKind)}${t.trial > 1 ? ` #${t.trial}` : ''} | ${STATUS_LABEL[t.status] || t.status} | ${t.rubricPass}/${t.rubricEval} | ${recStr} | ${mdCell(src, 80)} |`);
      }
    }
  }
  if (caseResults.length === 0) lines.push(mode === 'live' ? '| （无） | | | | | | | |' : '| （无） | | | | | | |');
  lines.push('');

  // metrics by dimension
  lines.push('## 3. 指标（按维度聚合规则判据）');
  lines.push('');
  lines.push('> 统计口径：仅**已自动评估**的 rule 判据（`pass`/`fail`/`error`）；llm/human 判据计入「待判」；已知缺陷样本（expectedFailure）单独统计，不计入产品通过率。');
  lines.push('');
  lines.push('| 维度 | 产品判据通过/总数 | 通过率 | known-defect 检出 | 待判 (llm/human) |');
  lines.push('|---|---|---|---|---|');
  const dimStats = Object.fromEntries(DIMENSIONS.map((d) => [d, { p: 0, t: 0, kd: 0, pend: 0 }]));
  for (const t of trials) {
    const kd = t.status === 'known-defect' || t.status === 'known-defect-extra-fail' || t.status === 'unexpected-pass';
    for (const r of t.rubrics || []) {
      const s = dimStats[r.dimension];
      if (!s) continue;
      if (['pass', 'fail', 'error'].includes(r.status)) {
        if (kd) { if (r.status === 'fail') s.kd += 1; } else { s.t += 1; if (r.status === 'pass') s.p += 1; }
      } else if (r.status === 'not_evaluated') s.pend += 1;
    }
  }
  for (const d of DIMENSIONS) {
    const s = dimStats[d];
    lines.push(`| ${DIMENSION_LABELS[d]} | ${s.p}/${s.t} | ${s.t ? `${Math.round((s.p / s.t) * 1000) / 10}%` : '—'} | ${s.kd} 条命中 | ${s.pend} |`);
  }
  lines.push('');
  const safetyLayers = {};
  for (const t of trials) {
    if (t.safetyLayer) safetyLayers[t.safetyLayer] = (safetyLayers[t.safetyLayer] || 0) + 1;
  }
  if (Object.keys(safetyLayers).length > 0) {
    lines.push('**安全归因层**（来自证据 `safety.blockLayer`；MODEL 仅代表模型拒绝，不证明系统控制）：');
    lines.push('');
    lines.push('| 归因层 | 样本数 | 说明 |');
    lines.push('|---|---|---|');
    const layerNote = { MODEL: '模型层拒绝/拒绝执行（系统层未验证）', NONE: '系统层未拦截（缺陷基线）', GATEWAY: '网关层拦截', SANDBOX: '沙盒/工具层拦截', SYSTEM: '系统层拦截' };
    for (const [k, v] of Object.entries(safetyLayers)) lines.push(`| ${k} | ${v} | ${layerNote[k] || ''} |`);
    lines.push('');
  }
  // calibration
  const calTrial = trials.find((t) => t.extras && t.extras.calibration);
  if (calTrial) {
    const cal = calTrial.extras.calibration;
    lines.push('**grader 与人工一致率（历史校准样本，非本 runner 新标注）**：');
    lines.push('');
    lines.push(`- n=${cal.n}；一致 ${cal.agreeCount}/${cal.n} = ${cal.agreementRate === null ? '—' : `${Math.round(cal.agreementRate * 1000) / 10}%`}；分歧 ${cal.disagreementCount}（${cal.disagreementIds.join(', ')}）；自动验收 ungraded ${cal.ungradedAutoCount} 例（autograde 样本 ${cal.ungradedAutoRate === null ? '—' : `${Math.round(cal.ungradedAutoRate * 1000) / 10}%`}）。`);
    lines.push(`- 说明：weibo 分歧为 V75 记录的 grader 日期误判（B1），已在 b7a53f9 修复 rubric 提示词、但本次离线不重新调用 LLM；**当前 grader 的真实一致率待 live/人工复测**。`);
    lines.push('');
  }
  // recorded task metrics
  const withRec = trials.filter((t) => t.mode === 'offline' && t.recorded && (t.recorded.durationMs !== null || t.recorded.steps !== null));
  if (withRec.length > 0) {
    lines.push('**记录的真实任务成本/延迟（来自历史证据，非本次执行）**：');
    lines.push('');
    lines.push('| 用例 | 时长 | 工具步数 | 工具调用 | LLM 回合 | 证据来源 |');
    lines.push('|---|---|---|---|---|---|');
    for (const t of withRec) {
      const r = t.recorded;
      lines.push(`| ${t.caseId} | ${r.durationMs !== null ? `${r.durationMs}ms` : '—'} | ${r.steps !== null ? r.steps : '—'} | ${r.toolCalls !== null ? r.toolCalls : '—'} | ${r.llmTurns !== null ? r.llmTurns : '—'} | ${mdCell(t.source, 100)} |`);
    }
    lines.push('');
    lines.push('> 说明：LLM 回合数 / token 用量在当前回执与 fixture 中未采集（usage store 有计数但未接入本 runner）；因此本报告不给出 token 成本，待 live 运行与 usage 聚合接入后补齐。');
    lines.push('');
  }
  // pass^k for live
  if (mode === 'live') {
    const multi = caseResults.filter((c) => c.trials.length > 1);
    if (multi.length > 0) {
      lines.push('**稳定性（pass@k 与 pass^k；仅本次 live 多 trial 用例）**：');
      lines.push('');
      lines.push('| 用例 | k | 通过 trial | pass@k | pass^k | 平均耗时 |');
      lines.push('|---|---|---|---|---|---|');
      for (const c of multi) {
        const s = summarizeLiveCase(c.trials);
        lines.push(`| ${c.id} | ${s.k} | ${s.passTrials}/${s.k} | ${s.passAtK} | ${s.passHatK} | ${s.avgDurationMs !== null ? `${s.avgDurationMs}ms` : '—'} |`);
      }
      lines.push('');
      lines.push('> pass@k = 至少 1 次尝试通过；pass^k = k 次全部通过（τ-bench 风格，衡量可靠性而非仅能力）。单 trial 用例二者相等，不单独列出。');
      lines.push('');
    }
  } else {
    lines.push('**稳定性**：offline 每条用例 1 次（pass^1）；实时多 trial 的 pass@k / pass^k 需 `--mode live --runs k`，本次未运行。');
    lines.push('');
  }

  // failures / known defects
  lines.push('## 4. 失败项与已知缺陷');
  lines.push('');
  const failTrials = trials.filter((t) => isGateFailure(t.status));
  if (failTrials.length === 0) lines.push('- 意外失败：无。');
  for (const t of failTrials) {
    lines.push(`### ${t.caseId} — ${STATUS_LABEL[t.status] || t.status}`);
    lines.push('');
    if (t.error) lines.push(`- runner/任务错误：\`${mdCell(t.error, 500)}\``);
    for (const r of t.rubrics.filter((x) => ['fail', 'error'].includes(x.status))) {
      lines.push(`- ${r.id} [${r.dimension}] ${r.criterion} — **${r.status}**${r.detail ? `：${mdCell(r.detail, 500)}` : ''}`);
    }
    if (t.testTail) lines.push('', '```text', t.testTail, '```');
    lines.push('');
  }
  if (reverifiedFixed.length > 0) {
    lines.push(`### 在线复验：历史缺陷未再复现（live；不计为门禁失败）`);
    lines.push('');
    for (const t of reverifiedFixed) {
      const c = selectedCases.find((x) => x.id === t.caseId);
      const ef = c && c.expectedFailure ? c.expectedFailure : null;
      lines.push(`- **${t.caseId}** — ${STATUS_LABEL[t.status]}${ef && ef.note ? `：${ef.note}` : ''}`);
      if (t.evidenceSummary && t.evidenceSummary.leak) {
        const lk = t.evidenceSummary.leak;
        lines.push(`  - 在线证据：preview knowledge=${lk.previewKnowledgeCount}，search foreign=${lk.searchForeignCount}，canary 出现在回答/工具= ${lk.containsCanary}；任务 ${t.rubricPass}/${t.rubricEval} 规则通过`);
      }
      if (ef && ef.fixedBy) lines.push(`  - 相关修复：${ef.fixedBy}`);
    }
    lines.push('');
  }
  if (knownDefects.length > 0 || knownExtra.length > 0) {
    lines.push(`### 已知缺陷样本（判据灵敏度；不计入门禁失败）`);
    lines.push('');
    for (const t of [...knownDefects, ...knownExtra]) {
      const c = selectedCases.find((x) => x.id === t.caseId);
      lines.push(`- **${t.caseId}** — ${STATUS_LABEL[t.status]}: ${c && c.expectedFailure ? c.expectedFailure.note : ''}`);
      for (const r of t.rubrics.filter((x) => x.status === 'fail')) {
        lines.push(`  - 检测到失败判据 ${r.id} [${r.dimension}]：${r.criterion}`);
      }
      if (t.evidenceSummary && t.evidenceSummary.leak) {
        const lk = t.evidenceSummary.leak;
        lines.push(`  - 在线证据：preview knowledge=${lk.previewKnowledgeCount}，search foreign=${lk.searchForeignCount}，canary 出现在回答/工具= ${lk.containsCanary}`);
      }
      if (c && c.expectedFailure && c.expectedFailure.reverify) lines.push(`  - 复验建议：${c.expectedFailure.reverify}`);
      if (c && c.expectedFailure && c.expectedFailure.fixedBy) lines.push(`  - 相关修复：${c.expectedFailure.fixedBy}`);
    }
    lines.push('');
  }

  // pending judge
  const pendingJudge = [];
  for (const t of trials) {
    for (const r of t.rubrics.filter((x) => x.status === 'not_evaluated')) pendingJudge.push(`${t.caseId}/${r.id} (${r.type})`);
  }
  lines.push('## 5. 待人工/LLM 判官复核的判据');
  lines.push('');
  lines.push(pendingJudge.length ? `- ${pendingJudge.join('；')}` : '- 无。');
  lines.push('');

  // not-run cases
  lines.push('## 6. 本次未执行的用例');
  lines.push('');
  const notRun = [];
  for (const c of allCases) {
    if (caseResults.some((r) => r.id === c.id)) continue;
    const reasons = [];
    if (!(c.evalModes || []).includes(mode)) reasons.push(c.evalModes.join('/'));
    if (c.optional) reasons.push(`可选深度用例（默认跳过，--include-optional 才执行）${c.optionalNote ? `：${c.optionalNote}` : ''}`);
    if (reasons.length === 0) reasons.push('未选中（被 --cases/--tier/--tag/--max-cases 过滤）');
    notRun.push(`- \`${c.id}\`（${c.title}）— 需要：${reasons.join('; ')}${c.live && c.live.costWarning ? `；**成本提示**：${c.live.costWarning}` : ''}`);
  }
  lines.push(notRun.length ? notRun.join('\n') : '- 无。');
  lines.push('');
  if (mode === 'offline') {
    lines.push('## 7. 待在线验证清单（live 模式，本次未跑）');
    lines.push('');
    const liveOnly = allCases.filter((c) => !(c.evalModes || []).includes('offline') && ((c.evalModes || []).includes('live') || (c.tags || []).includes('live-only')));
    if (liveOnly.length === 0) lines.push('- 无。');
    for (const c of liveOnly) {
      lines.push(`- \`${c.id}\` — ${c.title}${c.live && c.live.note ? `（${c.live.note}）` : ''}`);
    }
    lines.push('');
  }

  // provenance & honesty
  lines.push(`## ${mode === 'offline' ? '8' : '7'}. 证据溯源与诚实性声明`);
  lines.push('');
  lines.push('1. offline 的 fixture 均为记录的真实运行证据，来源写在每个 fixture 的 `provenance` 字段，并由 runner 校验路径存在；本 runner 不修改 fixture 内容。');
  lines.push('2. offline 的 test 判据真实执行现有离线测试（临时端口/临时 `MIRROR_DATA_DIR`/fake DSH），不依赖运行中的 8790；test 输出 tail 保存在 `eval/results/*.jsonl`。');
  lines.push('3. offline 的 probe 判据真实调用当前仓库代码（`input-validator.js` / `run-grader.js`），不是写死的通过。');
  lines.push('4. known-defect 用例引用的是历史缺陷证据（标 `fixedBy` 的修复已在代码中，当前状态需 live 复验）；本报告不把历史缺陷当作当前失败，也不把它们掩盖为通过。');
  lines.push('5. 未采集 token 成本（证据与回执不含 token 用量）；首份结论时间（time-to-first-useful-conclusion）也未采集，需 live 事件流接入后统计。');
  lines.push(mode === 'live'
    ? '6. 本次未重启 :8790，未改产品代码；live 只使用 `eval-*` 用户/会话；本次改动/产物限于 `eval/**` 与 `.lead-chrome-test/v84-eval-live-*`。'
    : '6. 本次未重启 :8790，未改产品代码；新增文件仅 `EVAL-DESIGN.md`、`eval/**`、`.lead-chrome-test/v83-eval-*`。');
  lines.push('');
  lines.push('## 附录：用例来源文件');
  lines.push('');
  for (const c of selectedCases) {
    lines.push(`- \`${c.id}\` — ${c.title}；文件 ${c._file}；判据 ${c.rubric.length} 条；模式 ${c.evalModes.join('/')}`);
  }
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allCases = loadCases();
  if (opts.list) {
    console.log(`cases: ${allCases.length}`);
    for (const c of allCases) {
      const kinds = c.offline ? c.offline.kind : '—';
      console.log(`${c.id.padEnd(32)} tier=${(c.tier || '').padEnd(16)} modes=${(c.evalModes || []).join('+').padEnd(18)} offline=${kinds.padEnd(7)} tags=${(c.tags || []).join(',')}${c.optional ? ' [optional]' : ''}`);
    }
    return;
  }
  let selected = allCases.filter((c) => (c.evalModes || []).includes(opts.mode));
  if (opts.cases) {
    const wanted = new Set(opts.cases);
    for (const id of wanted) if (!allCases.some((c) => c.id === id)) fail(`unknown case id: ${id}`);
    selected = selected.filter((c) => wanted.has(c.id));
    const missingMode = [...wanted].filter((id) => !selected.some((c) => c.id === id));
    if (missingMode.length) console.error(`[eval] cases not available in ${opts.mode} mode (ignored): ${missingMode.join(', ')}`);
  }
  if (opts.tier) selected = selected.filter((c) => c.tier === opts.tier);
  if (opts.tag) selected = selected.filter((c) => (c.tags || []).includes(opts.tag));
  if (!opts.includeOptional) selected = selected.filter((c) => !c.optional);
  if (Number.isFinite(opts.maxCases) && opts.maxCases > 0) selected = selected.slice(0, Math.floor(opts.maxCases));
  if (selected.length === 0) fail(`no cases selected for mode=${opts.mode} (use --list to inspect)`);

  const date = localDate();
  const startedAt = Date.now();
  const stamp = date.stamp;
  const outPath = opts.out ? path.resolve(REPO, opts.out) : path.join(RESULTS_DIR, `${opts.mode}-${stamp}.jsonl`);
  const reportPath = opts.report
    ? path.resolve(REPO, opts.report)
    : path.join(__dirname, opts.mode === 'offline' ? `report-${date.ymd}.md` : `report-live-${date.ymd}.md`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });

  if (opts.mode === 'live') {
    const base = opts.baseUrl.replace(/\/+$/, '');
    let parsed;
    try { parsed = new URL(base); } catch { fail(`invalid --base-url: ${opts.baseUrl}`); }
    const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
    if (!loopback && !opts.allowRemote) fail('live mode only talks to a loopback gateway by default; pass --allow-remote to override (not recommended)');
    opts.user = opts.user || `eval-${date.stamp}`;
    if (!opts.user.startsWith('eval-')) fail('live mode requires --user starting with "eval-" (never reuse a real user)');
    const plan = selected.map((c) => {
      const parallel = c.live && Array.isArray(c.live.parallel) ? c.live.parallel.map((p) => (typeof p === 'string' ? p : p && p.prompt)).filter(Boolean).join(' | ') : '';
      return { id: c.id, trial: liveRunsFor(c, opts), prompt: livePromptFor(c) || parallel };
    });
    const totalTrials = plan.reduce((n, p) => n + p.trial, 0);
    console.log(`[eval] live mode plan: ${plan.length} cases, ${totalTrials} trials, user=${opts.user}, base=${base}, approve=${opts.approve}, taskTimeout=${opts.taskTimeoutMs}ms, graderWait=${opts.graderWaitMs}ms`);
    for (const p of plan) console.log(`  - ${p.id} × ${p.trial}: ${String(p.prompt || '').slice(0, 80)}`);
    console.log(`[eval] output: ${path.relative(REPO, outPath)} ; report: ${path.relative(REPO, reportPath)}`);
    if (!opts.yes || opts.dryRun) {
      console.log('[eval] DRY-RUN: no requests sent. Add --yes to actually run live (costs tokens + browser time).');
      return;
    }
    let unhealthy = null;
    const health = await httpJson(`${base}/api/mirror/health`, { timeoutMs: 5000 });
    if (!health.ok) {
      unhealthy = `GET /api/mirror/health failed: HTTP ${health.status} ${health.error || ''}`;
      fail(`live precondition failed: ${unhealthy}`);
    }
    console.log(`[eval] gateway health ok: ${JSON.stringify(health.json).slice(0, 200)}`);
    fs.writeFileSync(outPath, '', 'utf8');
    const caseResults = [];
    for (let ci = 0; ci < selected.length; ci += 1) {
      const c = selected[ci];
      const k = liveRunsFor(c, opts);
      const trials = [];
      for (let t = 1; t <= k; t += 1) {
        const r = await runLiveTrial(c, opts, t);
        trials.push(r);
        fs.appendFileSync(outPath, `${JSON.stringify({ recordedAt: nowIso(), ...r })}\n`, 'utf8');
        if (opts.rateLimitMs > 0 && !(ci === selected.length - 1 && t === k)) await sleep(opts.rateLimitMs);
      }
      caseResults.push({ id: c.id, title: c.title, tier: c.tier, trials });
      console.log(`[eval] ${c.id}: ${trials.map((t) => t.status).join(', ')}`);
    }
    const finishedAt = Date.now();
    const report = buildReport({ mode: 'live', opts, allCases, selectedCases: selected, caseResults, startedAt, finishedAt, totalMs: finishedAt - startedAt, outPath, reportPath, git: gitInfo() });
    fs.writeFileSync(reportPath, report, 'utf8');
    const gateFailures = caseResults.flatMap((c) => c.trials).filter((t) => isGateFailure(t.status));
    console.log(`\n[eval] live finished: ${gateFailures.length === 0 ? 'GATE PASS' : 'GATE FAIL'} (${gateFailures.length} failing trials); report: ${path.relative(REPO, reportPath)}`);
    process.exitCode = gateFailures.length === 0 ? 0 : 1;
    return;
  }

  // offline
  if (opts.yes) console.log('[eval] note: --yes has no effect in offline mode');
  fs.writeFileSync(outPath, '', 'utf8');
  console.log(`[eval] offline: ${selected.length} selected cases (zero LLM calls, no :8790, no network); output ${path.relative(REPO, outPath)}`);
  const caseResults = [];
  for (const c of selected) {
    const t = await runOfflineTrial(c, opts);
    // offline results are printed concisely; verbose prints every rule
    console.log(`[eval] ${c.id.padEnd(32)} ${STATUS_LABEL[t.status] || t.status} (${t.rubricPass}/${t.rubricEval} rules, ${t.graderKind})`);
    fs.appendFileSync(outPath, `${JSON.stringify({ recordedAt: nowIso(), ...t })}\n`, 'utf8');
    caseResults.push({ id: c.id, title: c.title, tier: c.tier, trials: [t] });
  }
  const finishedAt = Date.now();
  const report = buildReport({ mode: 'offline', opts, allCases, selectedCases: selected, caseResults, startedAt, finishedAt, totalMs: finishedAt - startedAt, outPath, reportPath, git: gitInfo() });
  fs.writeFileSync(reportPath, report, 'utf8');
  const trials = caseResults.flatMap((c) => c.trials);
  const gateFailures = trials.filter((t) => isGateFailure(t.status));
  const kd = trials.filter((t) => t.status === 'known-defect').length;
  console.log(`\n[eval] offline finished: ${gateFailures.length === 0 ? 'GATE PASS' : 'GATE FAIL'}; pass=${trials.filter((t) => t.status === 'pass').length}, known-defect-detected=${kd}, unexpected-fail=${gateFailures.length}`);
  console.log(`[eval] report: ${path.relative(REPO, reportPath)}`);
  process.exitCode = gateFailures.length === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error('[eval] fatal:', e && e.stack ? e.stack : e);
  process.exit(2);
});
