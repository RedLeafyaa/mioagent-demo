#!/usr/bin/env node
// v95-proof-gateway-check.mjs — eval-only adapter for the proof gateway check.
//
// v93 introduced the gateway keyring (proof/keyId -> retained public key), so a
// self-consistent proof signed by an unknown key now fails with UNKNOWN_KEY_ID
// instead of the old PUBLIC_KEY_MISMATCH. The legacy .lead-chrome-test/
// v84-proof-test.mjs still asserts the old code; we do NOT edit product tests
// here. This adapter:
//   1) runs the existing 12-check v84-proof-test (isolated temp-port gateway),
//      backs up/restores its example fixture, and accepts ONLY the one known
//      stale expectation (11 ok / 1 failed: UNKNOWN_KEY_ID vs PUBLIC_KEY_MISMATCH);
//   2) runs tests/v93-backend-p2-test.mjs (14 checks: keyring rotation, HTTP
//      proof verify, unknown keyId rejection, re-signing) and requires it green.
//
// Zero third-party deps; never touches :8790 or real user data.
// Output uses the `PASS n checks` summary consumed by eval/run-eval.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const EXAMPLE = path.join(ROOT, '.lead-chrome-test', 'v84-proof-example.json');

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`PASS ${name}${detail ? ` :: ${detail}` : ''}`);
  } else {
    failures.push(name);
    console.log(`NOT_OK ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

const backup = fs.existsSync(EXAMPLE) ? fs.readFileSync(EXAMPLE) : null;
let v84;
try {
  v84 = spawnSync(process.execPath, [path.join(ROOT, '.lead-chrome-test', 'v84-proof-test.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024,
  });
} finally {
  if (backup !== null) fs.writeFileSync(EXAMPLE, backup);
}
const stdout = v84.stdout || '';
const combined = `${stdout}\n${v84.stderr || ''}`;
const okLines = stdout.split(/\r?\n/).filter((line) => /^ok \d+ - /.test(line));

check(
  'v84-proof-test ran its 12 checks (11 ok + the known v93 attacker-key assertion)',
  okLines.length === 11 && /11 passed, 1 failed/.test(stdout) && v84.status === 1,
  `ok=${okLines.length} exit=${v84.status}`,
);
check(
  'the only v84 failure is the stale PUBLIC_KEY_MISMATCH expectation (current code returns UNKNOWN_KEY_ID)',
  /a self-consistent proof signed by another key fails the pinned gateway verifier/.test(combined)
    && /PUBLIC_KEY_MISMATCH/.test(combined)
    && /UNKNOWN_KEY_ID/.test(combined),
  'expected=v93 keyring semantics',
);
check(
  'v84 isolated gateway proof API / verify endpoint / cross-user 404 check passed (ok 11)',
  okLines.some((line) => /^ok 11 - isolated temp-port gateway: proof API, verify endpoint, 404 across users/.test(line)),
  '',
);
check(
  'v84 example fixture restored after the legacy test',
  backup === null || (fs.existsSync(EXAMPLE) && fs.readFileSync(EXAMPLE).equals(backup)),
  '',
);

const v93 = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'v93-backend-p2-test.mjs')], {
  cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024,
});
const v93Summary = (v93.stdout || '').match(/(\d+) checks passed, (\d+) failed/);
check(
  'v93-backend-p2 proof keyring/HTTP verify suite exits 0',
  v93.status === 0,
  `exit=${v93.status}`,
);
check(
  'v93-backend-p2 reports at least 14 checks with zero failures',
  Boolean(v93Summary && Number(v93Summary[1]) >= 14 && Number(v93Summary[2]) === 0),
  v93Summary ? `checks=${v93Summary[1]} failures=${v93Summary[2]}` : 'no summary line',
);

if (failures.length > 0) {
  console.log(`NOT_OK checks=${failures.length}`);
  process.exit(1);
}
console.log(`PASS ${passed} checks`);
