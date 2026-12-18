// v53 usage store regression test (ROADMAP #9: token / cache usage).
// Offline: unique temp MIRROR_DATA_DIR, no gateway, no network.
// Covers:
//   - legacy counters unchanged (tasks/prompts/promptChars/toolCalls/errors)
//   - record(ctx,{tokens:{...}}) accumulates into day bucket + all-time totals
//   - get() returns token fields on every day bucket and totals (zero-filled)
//   - inputTokens <-> uncachedInputTokens alias fill + totalTokens fallback
//   - invalid / negative token values collapse to 0; all-zero delta is a no-op
//   - old usage.json without token fields upgrades in place without data loss
//   - owner isolation (tenant+user)
// Run: node tests/v53-usage-test.mjs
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v53-usage-'));
process.env.MIRROR_DATA_DIR = tmpDir;
const STORE_FILE = path.join(tmpDir, 'usage.json');

const TOKEN_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'uncachedInputTokens', 'totalTokens'];
const COUNTER_KEYS = ['tasks', 'prompts', 'promptChars', 'toolCalls', 'errors'];

const ctx = { tenantId: 't-v53', userId: 'u-v53' };
const otherCtx = { tenantId: 't-v53', userId: 'u-other' };

let fatal = null;
try {
  const { UsageStore } = await import(pathToFileURL(path.join(REPO, 'mirror-gateway/usage/store.js')).href);
  const store = new UsageStore();

  // ---- 1) Fresh store: legacy + token fields present and zeroed ----------
  {
    const data = store.get(ctx);
    check('fresh: 14 zero-filled days', data.days.length === 14, `days=${data.days.length}`);
    const today = data.days[data.days.length - 1];
    const allDaysHaveTokens = data.days.every((d) => TOKEN_KEYS.every((k) => d[k] === 0));
    check('fresh: day buckets expose zero token fields', allDaysHaveTokens);
    const totalsOk = COUNTER_KEYS.every((k) => data.totals[k] === 0)
      && TOKEN_KEYS.every((k) => data.totals[k] === 0);
    check('fresh: totals expose legacy + token fields', totalsOk, JSON.stringify(data.totals));
    check('fresh: today matches last day bucket', Boolean(today && today.date === data.today));
  }

  // ---- 2) Legacy record still works and leaves tokens at zero ------------
  let firstDate = '';
  {
    const rec = store.record(ctx, { tasks: 1, prompts: 2, promptChars: 30, toolCalls: 3, errors: 1 });
    firstDate = rec.date;
    const ok = rec.ok === true && rec.day.tasks === 1 && rec.day.prompts === 2
      && rec.day.promptChars === 30 && rec.day.toolCalls === 3 && rec.day.errors === 1;
    check('legacy: record accumulates old counters', ok, JSON.stringify(rec.day));
    check('legacy: tokens stay zero in response',
      TOKEN_KEYS.every((k) => rec.day[k] === 0 && rec.totals[k] === 0));
  }

  // ---- 3) Nested tokens accumulate into today + totals -------------------
  {
    const rec = store.record(ctx, {
      toolCalls: 1,
      tokens: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, uncachedInputTokens: 100, totalTokens: 160 },
    });
    const dayOk = rec.day.inputTokens === 100 && rec.day.outputTokens === 20
      && rec.day.cacheReadTokens === 40 && rec.day.uncachedInputTokens === 100
      && rec.day.totalTokens === 160;
    check('tokens: nested delta lands in today bucket', dayOk, JSON.stringify(rec.day));
    const totalsOk = rec.totals.inputTokens === 100 && rec.totals.outputTokens === 20
      && rec.totals.cacheReadTokens === 40 && rec.totals.uncachedInputTokens === 100
      && rec.totals.totalTokens === 160;
    check('tokens: nested delta lands in totals', totalsOk, JSON.stringify(rec.totals));
    check('tokens: legacy counters in same call still add (tasks=1, toolCalls=4)',
      rec.day.tasks === 1 && rec.day.toolCalls === 4 && rec.totals.tasks === 1 && rec.totals.toolCalls === 4,
      JSON.stringify({ tasks: rec.day.tasks, toolCalls: rec.day.toolCalls }));
  }

  // ---- 4) Second token record is additive --------------------------------
  {
    const rec = store.record(ctx, {
      tokens: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 60, uncachedInputTokens: 10, totalTokens: 75 },
    });
    check('tokens: second call sums day', rec.day.inputTokens === 110 && rec.day.outputTokens === 25
      && rec.day.cacheReadTokens === 100 && rec.day.totalTokens === 235, JSON.stringify(rec.day));
    check('tokens: second call sums totals', rec.totals.inputTokens === 110 && rec.totals.outputTokens === 25
      && rec.totals.cacheReadTokens === 100 && rec.totals.totalTokens === 235, JSON.stringify(rec.totals));
  }

  // ---- 5) Aliases and total fallback -------------------------------------
  {
    // output + cacheRead only: total falls back to the sum, input alias stays 0.
    let rec = store.record(ctx, { tokens: { outputTokens: 5, cacheReadTokens: 7 } });
    check('alias: missing total -> input+output+cacheRead',
      rec.totals.totalTokens === 235 + 12, JSON.stringify(rec.totals));
    // inputTokens only: uncachedInputTokens mirrors it.
    rec = store.record(ctx, { tokens: { inputTokens: 10 } });
    check('alias: inputTokens fills uncachedInputTokens', rec.totals.uncachedInputTokens === 120,
      `uncached=${rec.totals.uncachedInputTokens}`);
    check('alias: missing total -> 10', rec.totals.totalTokens === 257, `total=${rec.totals.totalTokens}`);
    // uncachedInputTokens only: inputTokens mirrors it.
    rec = store.record(ctx, { tokens: { uncachedInputTokens: 15 } });
    check('alias: uncachedInputTokens fills inputTokens', rec.totals.inputTokens === 135,
      `input=${rec.totals.inputTokens}`);
    check('alias: missing total -> 15', rec.totals.totalTokens === 272, `total=${rec.totals.totalTokens}`);
  }

  // ---- 6) Invalid values are ignored; all-zero delta is a no-op ----------
  {
    const before = fs.readFileSync(STORE_FILE, 'utf8');
    const rec = store.record(ctx, { tokens: { inputTokens: -5, outputTokens: 'oops', cacheReadTokens: null } });
    const after = fs.readFileSync(STORE_FILE, 'utf8');
    check('invalid: non-numeric / negative tokens collapse to 0',
      rec.totals.inputTokens === 135 && rec.totals.outputTokens === 30 && rec.totals.cacheReadTokens === 107,
      JSON.stringify(rec.totals));
    check('invalid: all-zero delta is a no-op (file untouched)', before === after);
    const recNumericString = store.record(ctx, { tokens: { outputTokens: '7', cacheReadTokens: 3 } });
    check('invalid: numeric strings accepted and total recomputed',
      recNumericString.totals.outputTokens === 37 && recNumericString.totals.cacheReadTokens === 110
      && recNumericString.totals.totalTokens === 135 + 37 + 110,
      JSON.stringify(recNumericString.totals));
  }

  // ---- 7) get() returns persisted token fields ---------------------------
  {
    const data = store.get(ctx, 7);
    const today = data.days.find((d) => d.date === firstDate);
    check('get: 7 days requested -> exactly 7', data.days.length === 7, `days=${data.days.length}`);
    const dayOk = today && today.inputTokens === 135 && today.outputTokens === 37
      && today.cacheReadTokens === 110 && today.uncachedInputTokens === 135 && today.totalTokens === 282;
    check('get: today bucket carries token fields', dayOk, JSON.stringify(today));
    const totalsOk = data.totals.inputTokens === 135 && data.totals.outputTokens === 37
      && data.totals.cacheReadTokens === 110 && data.totals.uncachedInputTokens === 135
      && data.totals.totalTokens === 282;
    check('get: totals carry token fields', totalsOk, JSON.stringify(data.totals));
    check('get: old counters unchanged by token writes',
      data.totals.tasks === 1 && data.totals.prompts === 2 && data.totals.promptChars === 30
      && data.totals.toolCalls === 4 && data.totals.errors === 1);
    const persisted = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    const owner = persisted.users['t-v53\u0000u-v53'];
    check('persist: tokens stored flat (no nested tokens object)',
      TOKEN_KEYS.every((k) => typeof owner.totals[k] === 'number')
      && TOKEN_KEYS.every((k) => typeof owner.days[firstDate][k] === 'number')
      && owner.totals.tokens === undefined && owner.days[firstDate].tokens === undefined);
  }

  // ---- 8) Owner isolation ------------------------------------------------
  {
    const rec = store.record(otherCtx, { tokens: { inputTokens: 9, outputTokens: 1, cacheReadTokens: 0 } });
    check('isolation: other owner accumulates only its own tokens',
      rec.totals.inputTokens === 9 && rec.totals.outputTokens === 1 && rec.totals.totalTokens === 10
      && rec.totals.tasks === 0, JSON.stringify(rec.totals));
    const mine = store.get(ctx);
    check('isolation: first owner unaffected', mine.totals.inputTokens === 135
      && mine.totals.totalTokens === 282);
  }

  // ---- 9) Legacy usage.json (pre-v53, no token fields) upgrades in place --
  {
    const legacyCtx = { tenantId: 't-legacy', userId: 'u-legacy' };
    const legacyKey = 't-legacy\u0000u-legacy';
    const legacyStore = {
      version: 1,
      users: {
        [legacyKey]: {
          days: { '2026-01-02': { tasks: 3, prompts: 4, promptChars: 50, toolCalls: 6, errors: 1 } },
          totals: { tasks: 3, prompts: 4, promptChars: 50, toolCalls: 6, errors: 1 },
        },
      },
    };
    fs.writeFileSync(STORE_FILE, JSON.stringify(legacyStore, null, 2), 'utf8');
    const data = store.get(legacyCtx);
    check('legacy file: old counters preserved',
      data.totals.tasks === 3 && data.totals.prompts === 4 && data.totals.promptChars === 50
      && data.totals.toolCalls === 6 && data.totals.errors === 1, JSON.stringify(data.totals));
    check('legacy file: token fields read as zero', TOKEN_KEYS.every((k) => data.totals[k] === 0));
    const rec = store.record(legacyCtx, { tokens: { inputTokens: 12, cacheReadTokens: 8, outputTokens: 4 } });
    check('legacy file: tokens record on top of old totals',
      rec.totals.tasks === 3 && rec.totals.inputTokens === 12
      && rec.totals.cacheReadTokens === 8 && rec.totals.totalTokens === 24,
      JSON.stringify(rec.totals));
  }
} catch (error) {
  fatal = error;
  console.error('FATAL', error && error.stack ? error.stack : error);
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
if (fatal) {
  console.error(`FAILED: fatal error; ${results.length - failed.length} checks passed before failure`);
  process.exitCode = 1;
} else if (failed.length) {
  console.error(`FAILED: ${failed.length}/${results.length} checks failed`);
  for (const f of failed) console.error(` - ${f.name}${f.detail ? ` :: ${f.detail}` : ''}`);
  process.exitCode = 1;
} else {
  console.log(`OK: ${results.length}/${results.length} checks passed`);
}
