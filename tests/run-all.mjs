// run-all.mjs — unified offline regression entry point.
//
// Runs every tests/*.mjs (except this runner and any report/report-*.mjs file)
// sequentially against the repo, prints each exit code, then prints a summary.
// All tests are self-contained: no live gateway on :8790 and no network are
// required. The two locator tests (v48/v50) do spawn a local headless Chromium
// on static data: URLs when a Chromium binary is available.
//
// v94 stability: each test gets its own fresh TMPDIR/TMP/TEMP directory so
// temp-file names or stale artifacts from one test/run can never collide with
// another. The directory is removed right after the test exits (pass or fail).
// Tests still use unique mkdtemp-style names inside it, and child processes
// that survive a test are the tests' own responsibility to kill (asserted by
// the tests). There is deliberately no automatic retry here: a failing test
// must fail the run rather than be masked by a rerun. Known environmental
// flakiness (live DNS, fixed ports, receipt timing) is fixed at the source in
// the individual tests.
//
// Run: node tests/run-all.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const SELF = path.basename(fileURLToPath(import.meta.url));
const TIMEOUT_MS = Number(process.env.TEST_TIMEOUT_MS || 300000);

const files = fs
  .readdirSync(__dirname)
  .filter((f) => f.endsWith('.mjs'))
  .filter((f) => f !== SELF)
  .filter((f) => !/^report[-.]/i.test(f) && !/\.report\.mjs$/i.test(f))
  .sort();

if (files.length === 0) {
  console.error('No test files found in', __dirname);
  process.exit(1);
}

const RUN_TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-run-all-'));
let tmpRootRemoved = false;
function removeTmpRoot() {
  if (tmpRootRemoved) return;
  tmpRootRemoved = true;
  try {
    fs.rmSync(RUN_TMP_ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (err) {
    console.error(`cleanup warning: could not remove ${RUN_TMP_ROOT}: ${err.message}`);
  }
}
// Best-effort cleanup if the runner itself exits early (e.g. SIGINT).
process.once('exit', removeTmpRoot);

console.log(`\n=== dockerdemo test suite: ${files.length} files ===\n`);
console.log(`per-test temp root: ${RUN_TMP_ROOT}\n`);
const results = [];
for (const file of files) {
  const started = Date.now();
  const testTmp = path.join(RUN_TMP_ROOT, file.replace(/\.mjs$/, ''));
  let tmpReady = true;
  try {
    fs.mkdirSync(testTmp, { recursive: true });
  } catch (err) {
    tmpReady = false;
    console.error(`cleanup warning: could not create temp dir for ${file}: ${err.message}`);
  }
  console.log(`\n----- RUN ${file} -----`);
  const r = spawnSync(process.execPath, [path.join(__dirname, file)], {
    cwd: REPO,
    stdio: 'inherit',
    timeout: TIMEOUT_MS,
    env: tmpReady
      ? { ...process.env, TMPDIR: testTmp, TMP: testTmp, TEMP: testTmp }
      : process.env,
  });
  const durationMs = Date.now() - started;
  const code = r.status;
  const signal = r.signal;
  const ok = code === 0 && !signal;
  if (r.error) console.error(`runner error for ${file}: ${r.error.message}`);
  if (signal) console.error(`${file} terminated by signal ${signal} (timeout=${TIMEOUT_MS}ms)`);
  console.log(`----- ${ok ? 'PASS' : 'FAIL'} ${file} (exit code: ${code}${signal ? `, signal: ${signal}` : ''}, ${durationMs}ms) -----`);
  if (tmpReady) {
    try {
      fs.rmSync(testTmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (err) {
      console.error(`cleanup warning: could not remove temp dir for ${file}: ${err.message}`);
    }
  }
  results.push({ file, exitCode: code, signal: signal || null, durationMs, ok });
}

removeTmpRoot();
const passed = results.filter((r) => r.ok);
const failed = results.filter((r) => !r.ok);
const totalMs = results.reduce((n, r) => n + r.durationMs, 0);

console.log('\n=== SUMMARY ===');
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  exit=${String(r.exitCode).padEnd(4)} ${String(r.durationMs).padStart(6)}ms  ${r.file}`);
}
console.log(`\n${passed.length}/${results.length} test files passed, ${failed.length} failed, ${totalMs}ms total`);

const reportPath = path.join(__dirname, 'test-results.json');
try {
  fs.writeFileSync(
    reportPath,
    JSON.stringify(
      {
        startedAt: new Date(Date.now() - totalMs).toISOString(),
        finishedAt: new Date().toISOString(),
        totalMs,
        passed: passed.length,
        failed: failed.length,
        results,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(`report written: ${path.relative(REPO, reportPath)}`);
} catch (err) {
  console.error('failed to write report:', err.message);
}

process.exit(failed.length ? 1 : 0);
