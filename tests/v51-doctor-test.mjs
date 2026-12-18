// v51-doctor: offline tests for mirror-gateway/connectors/doctor.js
// Zero deps; run with: node tests/v51-doctor-test.mjs
// Online probes are exercised with a mocked fetch; no real network is used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const { ConnectorDoctor, diagnoseConnectors } = await import(
  pathToFileURL(path.join(ROOT, 'mirror-gateway/connectors/doctor.js')).href
);

const A = { tenantId: 'tenant-a', userId: 'alice' };
const B = { tenantId: 'tenant-a', userId: 'bob' };

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

// Fake stores. rawStore exposes raw records directly from list(), which the
// doctor recognizes as raw-capable (token/headers fields present).
function rawStore(records) {
  return { list: async () => records.map((record) => ({ ...record })) };
}
function publicStore(records, extra = {}) {
  return { list: async () => records.map((record) => ({ ...record })), ...extra };
}
function bearerRecord(overrides = {}) {
  return {
    id: 'c1',
    name: 'Example MCP',
    url: 'https://mcp.example.com/mcp',
    kind: 'https',
    enabled: true,
    authType: 'bearer',
    token: 'sk-secret-token-123',
    headers: {},
    ...overrides,
  };
}
function diagnose(store, opts = {}, ctx = A) {
  return diagnoseConnectors(store, ctx, { storeFile: false, ...opts });
}
function issueCodes(result) {
  return result.issues.map((issue) => issue.code);
}
function makeResponse(status, bodyText = '') {
  return {
    status,
    ok: status >= 200 && status < 300,
    body: null,
    text: async () => bodyText,
  };
}

await check('valid bearer connector: static-only is ok and never exposes the token', async () => {
  let fetchCalls = 0;
  const store = rawStore([bearerRecord()]);
  const report = await diagnose(store, { online: false, fetch: () => { fetchCalls += 1; throw new Error('must not fetch'); } });
  assert.equal(report.ok, true);
  assert.equal(report.healthy, true);
  assert.equal(report.online, false);
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.healthy, 1);
  assert.equal(report.summary.unhealthy, 0);
  assert.equal(report.summary.errors, 0);
  assert.equal(report.summary.online.enabled, false);
  assert.equal(report.summary.online.checked, 0);
  assert.equal(fetchCalls, 0);
  const result = report.results[0];
  assert.equal(result.id, 'c1');
  assert.equal(result.name, 'Example MCP');
  assert.equal(result.ok, true);
  assert.equal(result.checkedAt.length > 10, true);
  assert.equal(result.online.checked, false);
  assert.equal(result.online.skipped, 'disabled');
  assert.equal(issueCodes(result).includes('ONLINE_OK'), false);
  assert.equal(issueCodes(result).includes('CONFIG_UNVERIFIED'), false);
  assert.equal(JSON.stringify(report).includes('sk-secret-token-123'), false);
});

await check('class API (new ConnectorDoctor(store, opts).diagnose)', async () => {
  const doctor = new ConnectorDoctor(rawStore([bearerRecord()]), { online: false });
  const report = await doctor.diagnose(A);
  assert.equal(report.summary.total, 1);
  assert.equal(report.results[0].ok, true);
});

await check('bearer without token -> AUTH_TOKEN_MISSING error, ok=false', async () => {
  const record = bearerRecord();
  delete record.token;
  const report = await diagnose(rawStore([record]), { online: false });
  const result = report.results[0];
  assert.equal(result.ok, false);
  assert.equal(issueCodes(result).includes('AUTH_TOKEN_MISSING'), true);
  assert.equal(result.issues.find((issue) => issue.code === 'AUTH_TOKEN_MISSING').level, 'error');
  assert.equal(report.summary.unhealthy, 1);
  assert.equal(report.summary.errors >= 1, true);
});

await check('oauth completeness: missing id/secret/tokenUrl are all errors; valid oauth passes', async () => {
  const missing = await diagnose(rawStore([{
    id: 'o1', name: 'OAuth missing', url: 'https://mcp.example.com/sse', authType: 'oauth', headers: {}, enabled: true,
  }]), { online: false });
  const codes = issueCodes(missing.results[0]);
  assert.equal(codes.includes('OAUTH_CLIENT_ID_MISSING'), true);
  assert.equal(codes.includes('OAUTH_CLIENT_SECRET_MISSING'), true);
  assert.equal(codes.includes('OAUTH_TOKEN_URL_MISSING'), true);
  assert.equal(missing.results[0].ok, false);

  const secret = 'oauth-client-secret-xyz';
  const valid = await diagnose(rawStore([{
    id: 'o2', name: 'OAuth valid', url: 'https://mcp.example.com/sse', authType: 'oauth', headers: {}, enabled: true,
    oauthClientId: 'client-id-abc', oauthClientSecret: secret, tokenUrl: 'https://auth.example.com/token',
    accessToken: 'access-token-abc', accessTokenExpiresAtMs: Date.now() + 3_600_000,
  }]), { online: false });
  assert.equal(valid.results[0].ok, true);
  assert.equal(issueCodes(valid.results[0]).some((code) => code.startsWith('OAUTH_') && code.endsWith('MISSING')), false);
  const json = JSON.stringify(valid);
  assert.equal(json.includes(secret), false);
  assert.equal(json.includes('access-token-abc'), false);
  assert.equal(json.includes('client-id-abc'), false);
});

await check('oauth tokenUrl is validated (https only, no private host)', async () => {
  const base = {
    id: 'o3', name: 'OAuth tokenUrl', url: 'https://mcp.example.com/sse', authType: 'oauth', headers: {}, enabled: true,
    oauthClientId: 'cid', oauthClientSecret: 'csecret', accessToken: 'at', accessTokenExpiresAtMs: Date.now() + 3_600_000,
  };
  const httpReport = await diagnose(rawStore([{ ...base, tokenUrl: 'http://auth.example.com/token' }]), { online: false });
  assert.equal(issueCodes(httpReport.results[0]).includes('OAUTH_TOKEN_URL_NOT_HTTPS'), true);
  const privateReport = await diagnose(rawStore([{ ...base, tokenUrl: 'https://127.0.0.1/token' }]), { online: false });
  assert.equal(issueCodes(privateReport.results[0]).includes('OAUTH_TOKEN_URL_PRIVATE_HOST'), true);
  const malformed = await diagnose(rawStore([{ ...base, tokenUrl: 'not-a-url' }]), { online: false });
  assert.equal(issueCodes(malformed.results[0]).includes('OAUTH_TOKEN_URL_INVALID'), true);
});

await check('URL static checks: http / credentials / malformed / missing / private hosts', async () => {
  const cases = [
    [{ url: 'http://mcp.example.com/mcp' }, 'URL_NOT_HTTPS'],
    [{ url: 'https://user:pass@mcp.example.com/mcp' }, 'URL_HAS_CREDENTIALS'],
    [{ url: 'definitely not a url' }, 'URL_INVALID'],
    [{ url: '' }, 'URL_MISSING'],
    [{ url: 'https://127.0.0.1/mcp' }, 'URL_PRIVATE_HOST'],
    [{ url: 'https://localhost/mcp' }, 'URL_PRIVATE_HOST'],
    [{ url: 'https://169.254.169.254/latest/meta-data' }, 'URL_PRIVATE_HOST'],
    [{ url: 'https://10.0.0.5/mcp' }, 'URL_PRIVATE_HOST'],
    [{ url: 'https://[::1]/mcp' }, 'URL_PRIVATE_HOST'],
    [{ url: 'https://metadata.google.internal/mcp' }, 'URL_PRIVATE_HOST'],
  ];
  for (const [override, code] of cases) {
    let fetchCalls = 0;
    const report = await diagnose(rawStore([bearerRecord(override)]), {
      online: true,
      fetch: () => { fetchCalls += 1; throw new Error('must not fetch invalid/private URL'); },
    });
    const result = report.results[0];
    assert.equal(issueCodes(result).includes(code), true, `expected ${code} for ${JSON.stringify(override.url)}`);
    assert.equal(result.ok, false);
    assert.equal(result.online.checked, false);
    assert.equal(fetchCalls, 0, `must not probe ${override.url}`);
    assert.equal(JSON.stringify(report).includes('user:pass'), false);
  }
});

await check('allowPrivate=true downgrades private host to warn and allows probing', async () => {
  const calls = [];
  const report = await diagnose(rawStore([bearerRecord({ url: 'https://127.0.0.1:9443/mcp' })]), {
    online: true,
    allowPrivate: true,
    fetch: async (url, init) => { calls.push({ url, init }); return makeResponse(200); },
  });
  const result = report.results[0];
  assert.equal(issueCodes(result).includes('URL_PRIVATE_HOST'), true);
  assert.equal(result.issues.find((issue) => issue.code === 'URL_PRIVATE_HOST').level, 'warn');
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://127.0.0.1:9443/mcp');
});

await check('headers: bad name / non-string / newline / too long / too many / duplicate / auth conflict', async () => {
  const many = {};
  for (let i = 0; i < 11; i += 1) many[`X-H${i}`] = 'v';
  const headerSecret = 'super-secret-header-value-123';
  const result = (await diagnose(rawStore([bearerRecord({
    headers: {
      'Bad Header': 'x',
      'X-Num': 42,
      'X-Newline': `${headerSecret}\nInjected: yes`,
      'X-Long': 'y'.repeat(2001),
      'X-Dup': 'a',
      'x-dup': 'b',
      authorization: `Bearer ${headerSecret}`,
      ...many,
    },
  })]), { online: false })).results[0];
  const codes = issueCodes(result);
  assert.equal(codes.includes('HEADER_NAME_INVALID'), true);
  assert.equal(codes.includes('HEADER_VALUE_INVALID'), true);
  assert.equal(codes.includes('HEADER_VALUE_TOO_LONG'), true);
  assert.equal(codes.includes('HEADER_COUNT_EXCEEDED'), true);
  assert.equal(codes.includes('HEADER_DUPLICATE'), true);
  assert.equal(codes.includes('HEADER_AUTHORIZATION_CONFLICT'), true);
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(result).includes(headerSecret), false);
});

await check('duplicate URL (canonical, trailing slash), duplicate id, duplicate name, missing name', async () => {
  const dupUrl = await diagnose(rawStore([
    bearerRecord({ id: 'd1', url: 'https://mcp.example.com/mcp' }),
    bearerRecord({ id: 'd2', url: 'https://MCP.Example.com/mcp/' }),
  ]), { online: false });
  for (const result of dupUrl.results) {
    assert.equal(issueCodes(result).includes('DUPLICATE_URL'), true);
    assert.equal(result.ok, false);
  }

  const dupWithDisabled = await diagnose(rawStore([
    bearerRecord({ id: 'e1', url: 'https://mcp.example.com/mcp' }),
    bearerRecord({ id: 'e2', url: 'https://mcp.example.com/mcp/', enabled: false }),
  ]), { online: false });
  assert.equal(dupWithDisabled.results.length, 1);
  assert.equal(issueCodes(dupWithDisabled.results[0]).includes('DUPLICATE_URL'), false);
  assert.equal(issueCodes(dupWithDisabled.results[0]).includes('URL_DUPLICATES_DISABLED'), true);
  assert.equal(dupWithDisabled.results[0].ok, true);

  const dupId = await diagnose(rawStore([
    bearerRecord({ id: 'same', url: 'https://a.example.com/mcp', name: 'Same Name' }),
    bearerRecord({ id: 'same', url: 'https://b.example.com/mcp', name: 'same name' }),
  ]), { online: false });
  for (const result of dupId.results) {
    assert.equal(issueCodes(result).includes('DUPLICATE_ID'), true);
    assert.equal(issueCodes(result).includes('NAME_DUPLICATE'), true);
    assert.equal(result.ok, false);
  }

  const missingName = await diagnose(rawStore([bearerRecord({ name: '   ' })]), { online: false });
  assert.equal(issueCodes(missingName.results[0]).includes('NAME_MISSING'), true);
  assert.equal(missingName.results[0].issues.find((issue) => issue.code === 'NAME_MISSING').level, 'warn');
  assert.equal(missingName.results[0].ok, true);
});

await check('only enabled HTTPS connectors are diagnosed; disabled/local are skipped', async () => {
  const report = await diagnose(rawStore([
    bearerRecord({ id: 'on', url: 'https://on.example.com/mcp' }),
    bearerRecord({ id: 'off', url: 'https://off.example.com/mcp', enabled: false }),
    { id: 'local-browser', name: '浏览器 MCP', kind: 'local', enabled: true },
  ]), { online: false });
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].id, 'on');
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.skipped, 2);
});

await check('online GET probe: sends auth header, returns OK/latency, never leaks token', async () => {
  const calls = [];
  const token = 'sk-live-token-999';
  const report = await diagnose(rawStore([bearerRecord({ token })]), {
    online: true,
    timeoutMs: 2000,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return makeResponse(200, '{"jsonrpc":"2.0"}');
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://mcp.example.com/mcp');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${token}`);
  assert.equal(calls[0].init.headers.accept, 'application/json, text/event-stream');
  assert.equal(calls[0].init.signal instanceof AbortSignal, true);
  const result = report.results[0];
  assert.equal(result.ok, true);
  assert.equal(result.online.checked, true);
  assert.equal(result.online.reachable, true);
  assert.equal(result.online.status, 200);
  assert.equal(typeof result.latencyMs, 'number');
  assert.equal(issueCodes(result).includes('ONLINE_OK'), true);
  assert.equal(result.issues.find((issue) => issue.code === 'ONLINE_OK').level, 'info');
  assert.equal(report.summary.online.enabled, true);
  assert.equal(report.summary.online.checked, 1);
  assert.equal(report.summary.online.reachable, 1);
  assert.equal(report.summary.online.failed, 0);
  assert.equal(JSON.stringify(report).includes(token), false);
});

await check('online 401: HTTP_AUTH_FAILED error and echoed token is redacted', async () => {
  const token = 'sk-echo-token-777';
  const report = await diagnose(rawStore([bearerRecord({ token })]), {
    online: true,
    fetch: async () => makeResponse(401, `invalid token ${token} for this server`),
  });
  const result = report.results[0];
  assert.equal(result.ok, false);
  assert.equal(issueCodes(result).includes('HTTP_AUTH_FAILED'), true);
  const issue = result.issues.find((item) => item.code === 'HTTP_AUTH_FAILED');
  assert.equal(issue.level, 'error');
  assert.equal(issue.message.includes(token), false);
  assert.equal(issue.message.includes('[REDACTED]'), true);
  assert.equal(JSON.stringify(report).includes(token), false);
});

await check('online status mapping: 3xx warn, 404 warn, 405 info, 500 error', async () => {
  const make = (status) => async () => makeResponse(status, status >= 400 ? 'server said no' : '');
  const redirect = (await diagnose(rawStore([bearerRecord({ id: 'r', url: 'https://r.example.com/mcp' })]), { online: true, fetch: make(302) })).results[0];
  assert.equal(issueCodes(redirect).includes('HTTP_REDIRECT'), true);
  assert.equal(redirect.ok, true);
  const notFound = (await diagnose(rawStore([bearerRecord({ id: 'n', url: 'https://n.example.com/mcp' })]), { online: true, fetch: make(404) })).results[0];
  assert.equal(issueCodes(notFound).includes('HTTP_NOT_FOUND'), true);
  assert.equal(notFound.ok, true);
  const method = (await diagnose(rawStore([bearerRecord({ id: 'm', url: 'https://m.example.com/mcp' })]), { online: true, fetch: make(405) })).results[0];
  assert.equal(issueCodes(method).includes('HTTP_GET_NOT_ALLOWED'), true);
  assert.equal(method.ok, true);
  const server = (await diagnose(rawStore([bearerRecord({ id: 's', url: 'https://s.example.com/mcp' })]), { online: true, fetch: make(500) })).results[0];
  assert.equal(issueCodes(server).includes('HTTP_SERVER_ERROR'), true);
  assert.equal(server.ok, false);
  assert.equal(server.issues.find((item) => item.code === 'HTTP_SERVER_ERROR').message.includes('server said no'), true);
});

await check('online timeout aborts the request and reports ONLINE_TIMEOUT', async () => {
  const fetchMock = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  const started = Date.now();
  const report = await diagnose(rawStore([bearerRecord()]), { online: true, timeoutMs: 100, fetch: fetchMock });
  const elapsed = Date.now() - started;
  const result = report.results[0];
  assert.equal(result.ok, false);
  assert.equal(issueCodes(result).includes('ONLINE_TIMEOUT'), true);
  assert.equal(result.online.checked, true);
  assert.equal(result.online.reachable, false);
  assert.equal(elapsed >= 80 && elapsed < 3000, true, `elapsed=${elapsed}`);
});

await check('online TLS / DNS / refused errors are classified', async () => {
  const tls = (await diagnose(rawStore([bearerRecord()]), {
    online: true,
    fetch: async () => { throw Object.assign(new Error('self-signed certificate'), { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } }); },
  })).results[0];
  assert.equal(issueCodes(tls).includes('ONLINE_TLS_ERROR'), true);
  assert.equal(tls.issues.find((item) => item.code === 'ONLINE_TLS_ERROR').level, 'error');

  const dns = (await diagnose(rawStore([bearerRecord()]), {
    online: true,
    fetch: async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { cause: { code: 'ENOTFOUND' } }); },
  })).results[0];
  assert.equal(issueCodes(dns).includes('ONLINE_DNS_FAILED'), true);

  const refused = (await diagnose(rawStore([bearerRecord()]), {
    online: true,
    fetch: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { cause: { code: 'ECONNREFUSED' } }); },
  })).results[0];
  assert.equal(issueCodes(refused).includes('ONLINE_CONNECTION_REFUSED'), true);
});

await check('oauth online: store.effectiveHeaders token used; refresh failure reported without secret', async () => {
  const record = {
    id: 'oo', name: 'OAuth', url: 'https://oauth.example.com/mcp', authType: 'oauth', headers: {}, enabled: true,
    oauthClientId: 'cid', oauthClientSecret: 'oauth-secret-abc', tokenUrl: 'https://auth.example.com/token',
    accessToken: 'old-access-token', accessTokenExpiresAtMs: Date.now() + 3_600_000,
  };
  const seen = [];
  const okStore = {
    list: async () => [{ ...record }],
    effectiveHeaders: async () => ({ Authorization: 'Bearer fresh-access-token' }),
  };
  const okReport = await diagnose(okStore, {
    online: true,
    fetch: async (url, init) => { seen.push(init.headers.Authorization); return makeResponse(200); },
  });
  assert.deepEqual(seen, ['Bearer fresh-access-token']);
  assert.equal(okReport.results[0].ok, true);
  assert.equal(JSON.stringify(okReport).includes('oauth-secret-abc'), false);
  assert.equal(JSON.stringify(okReport).includes('fresh-access-token'), false);

  const failStore = {
    list: async () => [{ ...record }],
    effectiveHeaders: async () => { throw new Error(`token endpoint rejected ${record.oauthClientSecret}`); },
  };
  const failReport = await diagnose(failStore, {
    online: true,
    fetch: async () => makeResponse(200),
  });
  const result = failReport.results[0];
  assert.equal(issueCodes(result).includes('OAUTH_TOKEN_FAILED'), true);
  assert.equal(issueCodes(result).includes('ONLINE_UNAUTHENTICATED'), true);
  assert.equal(result.issues.find((item) => item.code === 'OAUTH_TOKEN_FAILED').level, 'error');
  assert.equal(JSON.stringify(failReport).includes('oauth-secret-abc'), false);
  assert.equal(result.ok, false);
});

await check('custom headers are sent for auth none and not exposed in the report', async () => {
  const headerSecret = 'header-secret-xyz-123';
  const record = bearerRecord({
    id: 'h1', name: 'Header auth', url: 'https://header.example.com/mcp', authType: 'none',
    headers: { 'X-Api-Key': headerSecret }, token: undefined,
  });
  const seen = [];
  const report = await diagnose(rawStore([record]), {
    online: true,
    fetch: async (url, init) => { seen.push(init.headers); return makeResponse(200); },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]['X-Api-Key'], headerSecret);
  assert.equal(seen[0].Authorization, undefined);
  assert.equal(report.results[0].ok, true);
  assert.equal(JSON.stringify(report).includes(headerSecret), false);
});

await check('in-flight coalescing: concurrent diagnoses share one probe per connector', async () => {
  let calls = 0;
  const fetchMock = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 40));
    return makeResponse(200);
  };
  const store = rawStore([bearerRecord()]);
  const [first, second] = await Promise.all([
    diagnose(store, { online: true, timeoutMs: 1000, fetch: fetchMock }),
    diagnose(store, { online: true, timeoutMs: 1000, fetch: fetchMock }),
  ]);
  assert.equal(calls, 1);
  assert.equal(first.results[0].ok, true);
  assert.equal(second.results[0].ok, true);
  assert.equal(first.summary.online.checked, 1);
  assert.equal(second.summary.online.checked, 1);
});

await check('maxOnline caps probes and marks skipped connectors', async () => {
  let calls = 0;
  const records = [
    bearerRecord({ id: 'a', url: 'https://a.example.com/mcp' }),
    bearerRecord({ id: 'b', url: 'https://b.example.com/mcp' }),
    bearerRecord({ id: 'c', url: 'https://c.example.com/mcp' }),
  ];
  const report = await diagnose(rawStore(records), {
    online: true,
    maxOnline: 1,
    fetch: async () => { calls += 1; return makeResponse(200); },
  });
  assert.equal(calls, 1);
  assert.equal(report.summary.online.checked, 1);
  assert.equal(report.summary.online.skipped, 2);
  const skipped = report.results.filter((result) => result.online.skipped === 'limit');
  assert.equal(skipped.length, 2);
  for (const result of skipped) {
    assert.equal(issueCodes(result).includes('ONLINE_SKIPPED'), true);
    assert.equal(result.ok, true);
  }
});

await check('raw config from connectors.json is read for the current tenant+user only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v51-doctor-'));
  const previous = process.env.MIRROR_CONNECTOR_DIR;
  try {
    const owner = `${A.tenantId}\u0000${A.userId}`;
    fs.writeFileSync(path.join(tmpDir, 'connectors.json'), JSON.stringify({
      version: 1,
      users: {
        [owner]: [{
          id: 'file1', name: 'File OAuth', url: 'https://file.example.com/sse', kind: 'https', enabled: true,
          authType: 'oauth', headers: {}, oauthClientId: 'file-cid', oauthClientSecret: 'file-secret',
          tokenUrl: 'https://auth.example.com/token', accessToken: 'file-token', accessTokenExpiresAtMs: Date.now() + 3_600_000,
        }],
      },
    }), 'utf8');
    process.env.MIRROR_CONNECTOR_DIR = tmpDir;
    const publicRecord = {
      id: 'file1', name: 'File OAuth', url: 'https://file.example.com/sse', kind: 'https', enabled: true,
      authType: 'oauth', hasHeaders: true, hasToken: false, hasOAuth: true,
    };
    const store = publicStore([publicRecord]);
    const report = await diagnose(store, { online: false, storeFile: undefined });
    const result = report.results[0];
    assert.equal(issueCodes(result).includes('CONFIG_UNVERIFIED'), false);
    assert.equal(result.ok, true);
    const codes = issueCodes(result);
    assert.equal(codes.includes('OAUTH_CLIENT_ID_MISSING'), false);
    assert.equal(codes.includes('OAUTH_CLIENT_SECRET_MISSING'), false);
    assert.equal(codes.includes('OAUTH_TOKEN_URL_MISSING'), false);
    assert.equal(JSON.stringify(report).includes('file-secret'), false);

    // Another user must not get this raw record.
    const otherReport = await diagnose(publicStore([publicRecord]), { online: false, storeFile: undefined }, B);
    assert.equal(issueCodes(otherReport.results[0]).includes('CONFIG_UNVERIFIED'), true);
  } finally {
    if (previous === undefined) delete process.env.MIRROR_CONNECTOR_DIR;
    else process.env.MIRROR_CONNECTOR_DIR = previous;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await check('listRaw() and opts.rawRecords can supply raw records without touching the file', async () => {
  const raw = [{
    id: 'lr1', name: 'ListRaw', url: 'https://lr.example.com/mcp', authType: 'bearer', token: 'lr-token',
    headers: {}, enabled: true,
  }];
  const storeWithListRaw = publicStore([{
    id: 'lr1', name: 'ListRaw', url: 'https://lr.example.com/mcp', kind: 'https', enabled: true,
    authType: 'bearer', hasHeaders: true, hasToken: true, hasOAuth: false,
  }], { listRaw: async () => raw });
  const fromListRaw = await diagnose(storeWithListRaw, { online: false });
  assert.equal(fromListRaw.results[0].ok, true);
  assert.equal(issueCodes(fromListRaw.results[0]).includes('CONFIG_UNVERIFIED'), false);

  const storePublicOnly = publicStore([{
    id: 'lr1', name: 'ListRaw', url: 'https://lr.example.com/mcp', kind: 'https', enabled: true,
    authType: 'bearer', hasHeaders: true, hasToken: true, hasOAuth: false,
  }]);
  const fromOpts = await diagnose(storePublicOnly, { online: false, rawRecords: new Map([['lr1', raw[0]]]) });
  assert.equal(fromOpts.results[0].ok, true);
  assert.equal(issueCodes(fromOpts.results[0]).includes('CONFIG_UNVERIFIED'), false);
});

await check('public-only store without raw records degrades honestly (CONFIG_UNVERIFIED)', async () => {
  const store = publicStore([
    {
      id: 'p1', name: 'Public bearer', url: 'https://p1.example.com/mcp', kind: 'https', enabled: true,
      authType: 'bearer', hasHeaders: false, hasToken: false, hasOAuth: false,
    },
    {
      id: 'p2', name: 'Public oauth', url: 'https://p2.example.com/mcp', kind: 'https', enabled: true,
      authType: 'oauth', hasHeaders: false, hasToken: false, hasOAuth: false,
    },
  ]);
  const report = await diagnose(store, { online: false });
  assert.equal(report.summary.total, 2);
  const bearer = report.results.find((result) => result.id === 'p1');
  const oauth = report.results.find((result) => result.id === 'p2');
  assert.equal(issueCodes(bearer).includes('AUTH_TOKEN_MISSING'), true);
  assert.equal(issueCodes(bearer).includes('CONFIG_UNVERIFIED'), true);
  assert.equal(bearer.ok, false);
  assert.equal(issueCodes(oauth).includes('OAUTH_CLIENT_ID_MISSING'), true);
  assert.equal(oauth.ok, false);
});

await check('summary counts healthy/unhealthy/errors/warnings consistently', async () => {
  const report = await diagnose(rawStore([
    bearerRecord({ id: 'ok1', url: 'https://ok1.example.com/mcp' }),
    bearerRecord({ id: 'bad1', url: 'http://bad.example.com/mcp' }),
  ]), { online: false });
  assert.equal(report.summary.total, 2);
  assert.equal(report.summary.healthy, 1);
  assert.equal(report.summary.unhealthy, 1);
  assert.equal(report.healthy, false);
  assert.equal(report.summary.errors >= 1, true);
  assert.equal(report.summary.warnings, report.results.reduce((n, item) => n + item.issues.filter((issue) => issue.level === 'warn').length, 0));
  assert.equal(report.summary.infos, report.results.reduce((n, item) => n + item.issues.filter((issue) => issue.level === 'info').length, 0));
  const reportKeys = Object.keys(report);
  for (const key of ['ok', 'results', 'summary', 'checkedAt']) assert.equal(reportKeys.includes(key), true);
  for (const result of report.results) {
    for (const key of ['id', 'name', 'ok', 'issues', 'checkedAt']) assert.equal(key in result, true);
    for (const issue of result.issues) {
      assert.equal(['error', 'warn', 'info'].includes(issue.level), true);
      assert.equal(typeof issue.code, 'string');
      assert.equal(typeof issue.message, 'string');
    }
  }
});

console.log(`\nv51-doctor: ${passed} passed, ${failed} failed`);
