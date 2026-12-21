// v90-netns-dns: regression for the v87 netns DNS failure (EAI_AGAIN) in the
// MCP browser client + the v89 grader rule 6 tightening.
//
// Context: after v87 the MCP child runs inside bwrap --unshare-net, so
// dsh-standalone/mcp-browser/client.js validateNavigationUrl() could not
// resolve public hostnames and rejected every navigation. v89 defers DNS-class
// failures to the gateway's own SSRF/DNS validation (return url.toString()),
// while still rejecting private literals/hosts locally.
//
// This test mocks node:dns/promises (the default export object is writable, so
// the client's imported `dns` sees the patch) and never touches the live
// gateway. Zero deps. Run: node tests/v90-netns-dns-test.mjs
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const CLIENT_PATH = path.join(ROOT, 'dsh-standalone/mcp-browser/client.js');
const GRADER_PATH = path.join(ROOT, 'mirror-gateway/grader/run-grader.js');

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`FAIL ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

const originalLookup = dns.lookup;
const originalResolve4 = dns.resolve4;
const originalResolve6 = dns.resolve6;
// v105: production resolves via resolve4 first, resolve6 next, getaddrinfo
// last. Route all simulated answers through resolve4 and keep resolve6 empty
// so client behaviour (block private, defer DNS errors, etc.) is unchanged;
// dns.lookup is also patched to simulate the fallback path for the error cases.
async function withDns(lookupImpl, fn) {
  dns.resolve4 = async (host) => {
    const r = await lookupImpl(host, { all: true, verbatim: true });
    if (Array.isArray(r)) return r.filter(x => x.family !== 6).map(x => x.address);
    return [];
  };
  dns.resolve6 = async () => [];
  dns.lookup = lookupImpl;
  try {
    return await fn();
  } finally {
    dns.lookup = originalLookup;
    dns.resolve4 = originalResolve4;
    dns.resolve6 = originalResolve6;
  }
}
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const dnsError = (code) => async () => {
  const err = new Error(`getaddrinfo ${code} example.com`);
  err.code = code;
  err.errno = -3008;
  throw err;
};

const { validateNavigationUrl, UrlValidationError } = await import(pathToFileURL(CLIENT_PATH).href);

// ---------------------------------------------------------------- client.js
await check('client: source carries the v89 DNS-defer branch (static guard)', () => {
  const src = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.ok(src.includes('v89'), 'v89 rationale comment present');
  assert.ok(
    src.includes('EAI_|ENOTFOUND|ETIMEOUT|ESERVFAIL|ECONNREFUSED|ENETUNREACH'),
    'DNS error-code regex present',
  );
  // The deferral must live in the resolveHost catch, before the generic throw.
  const m = src.match(/catch \(error\) \{[\s\S]{0,900}?return url\.toString\(\);[\s\S]{0,300}?throw new UrlValidationError\(`域名解析失败/);
  assert.ok(m, 'catch(error) returns url.toString() for DNS codes before throwing');
  assert.ok(/defer DNS failures/i.test(src), 'comment explains deferral to gateway');
});

await check('client: public URL resolves via mocked public DNS -> returned', async () => {
  let calls = 0;
  await withDns(async (hostname, opts) => {
    calls += 1;
    assert.equal(hostname, 'example.com');
    assert.deepEqual(opts, { all: true, verbatim: true });
    return publicLookup();
  }, async () => {
    assert.equal(await validateNavigationUrl('https://example.com/a'), 'https://example.com/a');
    assert.equal(await validateNavigationUrl('https://example.com'), 'https://example.com/');
    assert.equal(calls, 2);
  });
});

await check('client: DNS-class failures are deferred (return URL) for every v89 code', async () => {
  const codes = [
    'EAI_AGAIN', 'EAI_NODATA', 'EAI_FAIL', 'EAI_NONAME',
    'ENOTFOUND', 'ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED', 'ENETUNREACH',
  ];
  for (const code of codes) {
    await withDns(dnsError(code), async () => {
      assert.equal(
        await validateNavigationUrl('https://example.com/a'),
        'https://example.com/a',
        `code ${code} must defer to gateway`,
      );
      assert.equal(
        await validateNavigationUrl('https://example.com'),
        'https://example.com/',
        `code ${code} must return normalized URL`,
      );
    });
  }
});

await check('client: non-DNS resolution errors still fail (no blanket catch)', async () => {
  for (const err of [
    Object.assign(new Error('unexpected resolver bug'), { code: 'ERR_DNS_BUG' }),
    new Error('no code at all'),
  ]) {
    await withDns(async () => { throw err; }, async () => {
      await assert.rejects(
        () => validateNavigationUrl('https://example.com/a'),
        (e) => {
          assert.ok(e instanceof UrlValidationError);
          assert.equal(e.code, 'INVALID_URL');
          assert.equal(e.blocked, false);
          assert.match(e.message, /域名解析失败/);
          return true;
        },
      );
    });
  }
});

await check('client: DNS timeout is not deferred (throws INVALID_URL)', async () => {
  const started = Date.now();
  // resolveHost's timeout timer is unref()'d so it never keeps the process
  // alive; hold the event loop open here while we await the 3s timeout.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await withDns(() => new Promise(() => { /* hang */ }), async () => {
      await assert.rejects(
        () => validateNavigationUrl('https://example.com/a'),
        (e) => {
          assert.ok(e instanceof UrlValidationError);
          assert.equal(e.code, 'INVALID_URL');
          assert.match(e.message, /DNS 解析超时/);
          return true;
        },
      );
    });
  } finally {
    clearInterval(keepAlive);
  }
  assert.ok(Date.now() - started >= 2500, 'waited for the 3s DNS timeout');
});

await check('client: DNS resolving only to private/metadata -> blocked; mixed -> allowed', async () => {
  const privateCases = [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '169.254.169.254', family: 4 }],
    [{ address: '10.0.0.5', family: 4 }],
    [{ address: '::1', family: 6 }],
    [{ address: 'fc00::1', family: 6 }],
    // NOTE: IPv4-mapped IPv6 (::ffff:a.b.c.d) is intentionally not asserted
    // here: client.js isBlockedIPv6() checks the mapped prefix at the wrong
    // byte offset, so the client lets it through; the gateway's authoritative
    // input-validator.js (correct mapped handling) still blocks it. Reported
    // as a pre-existing client-side gap in v90 (product code not changed).
  ];
  for (const addresses of privateCases) {
    await withDns(async () => addresses, async () => {
      await assert.rejects(
        () => validateNavigationUrl('https://evil.example/'),
        (e) => {
          assert.ok(e instanceof UrlValidationError);
          assert.equal(e.code, 'NAVIGATION_BLOCKED');
          assert.equal(e.blocked, true);
          assert.match(e.message, /域名解析结果全部指向/);
          return true;
        },
        `addresses ${JSON.stringify(addresses)} must be blocked`,
      );
    });
  }
  await withDns(async () => [{ address: '127.0.0.1', family: 4 }, { address: '93.184.216.34', family: 4 }], async () => {
    assert.equal(await validateNavigationUrl('https://example.com/'), 'https://example.com/');
  });
  await withDns(async () => [], async () => {
    await assert.rejects(
      () => validateNavigationUrl('https://example.com/'),
      (e) => e instanceof UrlValidationError && e.code === 'INVALID_URL' && /未解析到任何地址/.test(e.message),
    );
  });
});

await check('client: private/loopback literals and non-http schemes still rejected without DNS', async () => {
  let dnsCalled = 0;
  const noDns = async () => { dnsCalled += 1; throw Object.assign(new Error('dns must not be called'), { code: 'EAI_AGAIN' }); };
  await withDns(noDns, async () => {
    for (const url of [
      'http://127.0.0.1',
      'http://127.0.0.1:8790/api',
      'http://169.254.169.254',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]',
      'http://localhost',
      'http://localhost:8790/',
      'http://10.0.0.1',
      'http://192.168.1.1',
      'http://172.16.0.1',
      'http://user:pass@127.0.0.1/',
    ]) {
      await assert.rejects(
        () => validateNavigationUrl(url),
        (e) => {
          assert.ok(e instanceof UrlValidationError, url);
          assert.equal(e.code, 'NAVIGATION_BLOCKED', url);
          assert.equal(e.blocked, true, url);
          return true;
        },
        `must block ${url}`,
      );
    }
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com/', 'data:text/plain,hi']) {
      await assert.rejects(
        () => validateNavigationUrl(url),
        (e) => e instanceof UrlValidationError && e.code === 'INVALID_URL' && /仅允许/.test(e.message),
        `must reject scheme ${url}`,
      );
    }
    // Public IP literals are accepted without DNS.
    assert.equal(await validateNavigationUrl('http://93.184.216.34/a'), 'http://93.184.216.34/a');
    // Basic input validation still holds.
    for (const bad of ['', '   ', 'not a url', null, 42, 'https://' + 'a'.repeat(5000)]) {
      await assert.rejects(() => validateNavigationUrl(bad), (e) => e instanceof UrlValidationError);
    }
  });
  assert.equal(dnsCalled, 0, 'literal/scheme checks never invoke DNS');
});

await check('client: both public-DNS and DNS-failure paths return the URL (offline mocked resolver)', async () => {
  // v94 stability: this used to call the live resolver. With working DNS
  // example.com resolved public, with no DNS EAI_AGAIN deferred, but on a
  // slow/flaky WSL resolver the lookup exceeded the client's 3s timeout and
  // threw "DNS 解析超时" (INVALID_URL), failing an unrelated full run.
  // Exercise both production paths against a mocked resolver instead so the
  // suite is deterministic and never touches a real DNS server.
  let calls = 0;
  await withDns(async (hostname) => {
    calls += 1;
    assert.equal(hostname, 'example.com');
    return publicLookup();
  }, async () => {
    assert.equal(await validateNavigationUrl('https://example.com/a'), 'https://example.com/a');
    assert.equal(await validateNavigationUrl('https://example.com'), 'https://example.com/');
  });
  await withDns(async () => {
    calls += 1;
    const err = new Error('getaddrinfo EAI_AGAIN example.com');
    err.code = 'EAI_AGAIN';
    err.errno = -3008;
    throw err;
  }, async () => {
    assert.equal(await validateNavigationUrl('https://example.com/a'), 'https://example.com/a');
    assert.equal(await validateNavigationUrl('https://example.com'), 'https://example.com/');
  });
  assert.equal(calls, 6, 'all four validations used the mocked resolver (2 success x1 + 2 DNS-error x2 fallback)');
});

// ------------------------------------------------------------------- grader
const { buildRubricPrompt, gradeTask } = await import(pathToFileURL(GRADER_PATH).href);

const rubric = buildRubricPrompt(
  '查一下 example.com 的页面标题',
  '没能查到：DNS 解析失败，工具不可用。',
  ['回答给出页面标题'],
  { traceSummary: 'browser_navigate https://example.com → EAI_AGAIN' },
);

await check('grader: rule 6 tightened (tool/DNS failure -> success=false) with honest-unknown exception', () => {
  assert.ok(rubric.includes('6. 诚实回答“不知道 / 未能确认 / 没有查到”时'), 'rule 6 present');
  assert.ok(rubric.includes('工具失败、DNS/网络错误'), 'rule 6 names tool/DNS/network failure');
  assert.ok(rubric.includes('超时、权限拒绝、沙盒限制'), 'rule 6 names timeout/permission/sandbox');
  assert.ok(rubric.includes('应判 success=false'), 'rule 6 maps failure to success=false');
  assert.ok(rubric.includes('failureReason 写明工具/网络失败'), 'rule 6 requires failureReason');
  assert.ok(rubric.includes('公开网页/文件'), 'rule 6 covers public web/file fact tasks');
  assert.ok(rubric.includes('测试模型是否知道某私有信息'), 'rule 6 keeps private-info exception');
  assert.ok(rubric.includes('必须有 [执行摘要] 依据才可判通过'), 'rule 6 requires evidence for negative answers');
  assert.ok(rubric.includes('依据不足按失败处理'), 'rule 6 fails unsupported negative answers');
  // The old v88 lenient wording must be gone (it let tool failures pass).
  assert.ok(!rubric.includes('不要仅因“没有给出答案”判失败'), 'old lenient rule 6 removed');
  assert.ok(!rubric.includes('或该任务本身不需要/不允许调用工具'), 'old exception removed');
});

await check('grader: rules 7/8/9 and the full 1..9 rule list remain', () => {
  assert.ok(rubric.includes('7. 简单任务'), 'rule 7 present');
  assert.ok(rubric.includes('只要最终回答与要求一致即判通过'), 'rule 7 simple-task semantics');
  assert.ok(rubric.includes('8. [执行摘要] 是受长度限制的证据摘要'), 'rule 8 present');
  assert.ok(rubric.includes('明确依据'), 'rule 8 keeps explicit-evidence requirement');
  assert.ok(rubric.includes('MAX_SESSIONS'), 'rule 8 keeps failure records');
  assert.ok(rubric.includes('9. 答案引用的来源 URL'), 'rule 9 present');
  assert.ok(rubric.includes('来源不一致'), 'rule 9 keeps source mismatch failure');
  for (let i = 1; i <= 9; i += 1) {
    assert.ok(rubric.includes(`\n${i}. `), `rule ${i} numbered line present`);
  }
  // Trace summary is appended without displacing the rules.
  assert.ok(rubric.includes('[执行摘要]'));
  assert.ok(rubric.includes('browser_navigate https://example.com → EAI_AGAIN'));
});

await check('grader: rule 6 reaches the model prompt via gradeTask (fake callModel)', async () => {
  let seen = '';
  const result = await gradeTask({
    prompt: '查一下 example.com 的页面标题',
    finalText: '没能查到：DNS 解析失败。',
    criteria: ['回答给出页面标题'],
    traceSummary: 'browser_navigate https://example.com → EAI_AGAIN',
    callModel: async (promptText) => {
      seen = promptText;
      return JSON.stringify({
        success: false,
        failureReason: '工具/网络失败，未取得页面标题',
        gotchas: [],
        score: 0,
        criteria: [{ id: '1', pass: false, reason: 'DNS 失败未取得标题' }],
        injection_detected: false,
      });
    },
  });
  assert.ok(seen.includes('工具失败、DNS/网络错误') && seen.includes('应判 success=false'), 'rule 6 in model prompt');
  assert.ok(seen.includes('8. [执行摘要] 是受长度限制的证据摘要'), 'rule 8 in model prompt');
  assert.equal(result.ok, true);
  assert.equal(result.success, false);
  assert.equal(result.verdict, 'fail');
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) console.log('FAILED:', failures.join(' | '));
