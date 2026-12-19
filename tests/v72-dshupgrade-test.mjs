// v72-dshupgrade verification: versioned DSH runtime + atomic pointer updater.
// Run: node tests/v72-dshupgrade-test.mjs
// Everything runs in temp roots with fake DSH binaries. It never touches the
// real .dsh-runtime.json / .dsh-runtimes / .dsh-home and never restarts :8790.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, '..');
const UPDATE = path.join(REPO, 'dsh-standalone/scripts/update-dsh.mjs');
const RUNTIME_MODULE = pathToFileURL(path.join(REPO, 'mirror-gateway/dsh-runtime.js')).href;

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond), detail });
  if (!cond) console.error(`FAIL ${name}${detail ? ` :: ${detail}` : ''}`);
  else console.log(`PASS ${name}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 20000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  return last;
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function cleanEnv(extra = {}) {
  const drop = new Set(['DSH_HOME', 'DSH_TELEMETRY_MODE', 'PORT', 'HOST', 'WEB_ROOT', 'NODE_OPTIONS']);
  const out = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^MIRROR_/.test(key)) continue;
    if (drop.has(key)) continue;
    out[key] = value;
  }
  return { ...out, ...extra };
}

function runNode(code, env, { timeout = 40000 } = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: REPO,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
}

const OFFLINE_NPM = {
  npm_config_registry: 'http://127.0.0.1:9/',
  npm_config_fetch_retries: '0',
  npm_config_fetch_timeout: '1000',
  npm_config_fetch_retry_mintimeout: '100',
  npm_config_fetch_retry_maxtimeout: '1000',
};

function runUpdate(root, args, extraEnv = {}, timeout = 120000) {
  return spawnSync(process.execPath, [UPDATE, ...args], {
    cwd: REPO,
    env: cleanEnv({ MIRROR_ROOT: root, ...extraEnv }),
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function fakeDshScript({ version, omit = [], versionOutput = version }) {
  const top = ['--profile', '--patch', '--version'].filter((f) => !omit.includes(f));
  const headless = ['--json', '--session-id', '--permission-mode', '--approval-policy', '--add-dir']
    .filter((f) => !omit.includes(f));
  const web = ['--port', '--host', '--no-open'].filter((f) => !omit.includes(f));
  return `#!/bin/sh
if [ "$1" = "--version" ]; then echo "${versionOutput}"; exit 0; fi
case " $* " in
  *" web --help "*) echo "Usage: dsh --profile web"; echo "  ${web.join(' ')}"; exit 0;;
  *" --profile headless --help "*) echo "Usage: dsh --profile headless"; echo "  ${headless.join(' ')}"; exit 0;;
  *" --help "*) echo "Usage: dsh"; echo "  ${top.join(' ')}"; exit 0;;
esac
exit 0
`;
}

function writeFakeRuntime(root, version, { legacy = false, omit = [], versionOutput = version } = {}) {
  const prefix = legacy
    ? path.join(root, 'dsh-standalone', '.dsh-runtime')
    : path.join(root, 'dsh-standalone', '.dsh-runtimes', version);
  const binDir = path.join(prefix, 'node_modules', '.bin');
  const pkgDir = path.join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(pkgDir, { recursive: true });
  const bin = path.join(binDir, 'dsh');
  fs.writeFileSync(bin, fakeDshScript({ version, omit, versionOutput }), { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(path.join(pkgDir, 'package.json'), `${JSON.stringify({ name: '@deepseek-ai/dsh', version }, null, 2)}\n`);
  fs.writeFileSync(
    path.join(prefix, 'package.json'),
    `${JSON.stringify({ private: true, dependencies: { '@deepseek-ai/dsh': version } }, null, 2)}\n`,
  );
  return bin;
}

function pointerFile(root) {
  return path.join(root, 'dsh-standalone', '.dsh-runtime.json');
}

function writePointer(root, data) {
  const file = pointerFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  return file;
}

function readPointer(root) {
  try {
    return JSON.parse(fs.readFileSync(pointerFile(root), 'utf8'));
  } catch {
    return null;
  }
}

function pointerText(root) {
  try {
    return fs.readFileSync(pointerFile(root), 'utf8');
  } catch {
    return null;
  }
}

function tempDirNames(root) {
  try {
    return fs.readdirSync(path.join(root, 'dsh-standalone', '.dsh-runtimes')).filter((n) => n.startsWith('.tmp-'));
  } catch {
    return [];
  }
}

function fakeNpmScript() {
  return `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (args[0] === 'view') {
  console.log(JSON.stringify({ version: '0.0.0', 'dist-tags': { latest: '0.0.0' } }));
  process.exit(0);
}
let prefix = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--prefix') prefix = args[i + 1];
}
if (!prefix) { console.error('fake npm: missing --prefix'); process.exit(2); }
const spec = args[args.length - 1];
const version = spec.slice(spec.lastIndexOf('@') + 1);
if (process.env.FAKE_NPM_FAIL === '1') {
  console.error('fake npm: simulated install failure');
  process.exit(1);
}
const template = process.env.FAKE_DSH_TEMPLATE;
const binDir = path.join(prefix, 'node_modules', '.bin');
const pkgDir = path.join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
fs.mkdirSync(binDir, { recursive: true });
fs.mkdirSync(pkgDir, { recursive: true });
fs.copyFileSync(template, path.join(binDir, 'dsh'));
fs.chmodSync(path.join(binDir, 'dsh'), 0o755);
fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }, null, 2) + '\\n');
process.exit(0);
`;
}

function writeFakeNpm(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'npm');
  fs.writeFileSync(file, fakeNpmScript(), { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch { resolve(); }
  });
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v72-dshupgrade-'));

try {
  // -------------------------------------------------------------------------
  // 1) resolveDshBin: env > pointer > legacy, missing pointer falls back
  // -------------------------------------------------------------------------
  {
    const root = path.join(tmpDir, 'resolve-root');
    const legacyBin = writeFakeRuntime(root, '0.3.0-rc.3', { legacy: true });
    const v4Bin = writeFakeRuntime(root, '0.3.0-rc.4');
    writePointer(root, {
      current: '0.3.0-rc.4',
      previous: '0.3.0-rc.3',
      updatedAt: new Date().toISOString(),
      bin: 'dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/.bin/dsh',
    });
    const envBin = path.join(root, 'env-dsh');
    fs.writeFileSync(envBin, fakeDshScript({ version: '9.9.9' }), { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(envBin, 0o755);

    const resolveCode = `
      const { resolveDshBin } = await import(${JSON.stringify(RUNTIME_MODULE)});
      const warnings = [];
      const r = resolveDshBin({ warn: (m) => warnings.push(m) });
      console.log(JSON.stringify({ bin: r.bin, version: r.version, source: r.source, exists: r.exists, warnings }));
    `;

    const ptr = runNode(resolveCode, cleanEnv({ MIRROR_ROOT: root }));
    let info = null;
    try { info = JSON.parse((ptr.stdout || '').trim().split(/\r?\n/).pop()); } catch { /* handled below */ }
    check('resolve: pointer beats legacy', ptr.status === 0 && info?.source === 'pointer' && info?.version === '0.3.0-rc.4' && info?.bin === v4Bin,
      `${ptr.stderr || ''} ${ptr.stdout || ''}`.slice(0, 500));

    const env = runNode(resolveCode, cleanEnv({ MIRROR_ROOT: root, MIRROR_DSH_BIN: envBin }));
    info = null;
    try { info = JSON.parse((env.stdout || '').trim().split(/\r?\n/).pop()); } catch { /* handled below */ }
    check('resolve: MIRROR_DSH_BIN beats pointer', env.status === 0 && info?.source === 'env' && info?.bin === envBin,
      `${env.stderr || ''} ${env.stdout || ''}`.slice(0, 500));

    // Pointer current points at a version prefix that does not exist.
    writePointer(root, {
      current: '0.3.0-rc.9',
      previous: null,
      updatedAt: new Date().toISOString(),
      bin: 'dsh-standalone/.dsh-runtimes/0.3.0-rc.9/node_modules/.bin/dsh',
    });
    const fallback = runNode(resolveCode, cleanEnv({ MIRROR_ROOT: root }));
    info = null;
    try { info = JSON.parse((fallback.stdout || '').trim().split(/\r?\n/).pop()); } catch { /* handled below */ }
    check('resolve: missing pointer binary falls back to legacy',
      fallback.status === 0 && info?.source === 'legacy' && info?.version === '0.3.0-rc.3' && info?.bin === legacyBin,
      `${fallback.stderr || ''} ${fallback.stdout || ''}`.slice(0, 500));
    check('resolve: fallback emits a warning', Array.isArray(info?.warnings) && info.warnings.length > 0 && /no usable binary/.test(info.warnings[0]),
      JSON.stringify(info?.warnings || []));

    // No pointer at all -> legacy.
    try { fs.rmSync(pointerFile(root), { force: true }); } catch { /* ignore */ }
    const legacyOnly = runNode(resolveCode, cleanEnv({ MIRROR_ROOT: root }));
    info = null;
    try { info = JSON.parse((legacyOnly.stdout || '').trim().split(/\r?\n/).pop()); } catch { /* handled below */ }
    check('resolve: no pointer uses legacy', legacyOnly.status === 0 && info?.source === 'legacy' && info?.version === '0.3.0-rc.3',
      `${legacyOnly.stderr || ''} ${legacyOnly.stdout || ''}`.slice(0, 500));
  }

  // -------------------------------------------------------------------------
  // 2) CLI --list / --check (offline and best-effort online)
  // -------------------------------------------------------------------------
  {
    const root = path.join(tmpDir, 'cli-root');
    writeFakeRuntime(root, '0.3.0-rc.3', { legacy: true });
    writeFakeRuntime(root, '0.3.0-rc.4');
    writePointer(root, {
      current: '0.3.0-rc.4',
      previous: '0.3.0-rc.3',
      updatedAt: new Date().toISOString(),
      bin: 'dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/.bin/dsh',
    });
    const before = pointerText(root);

    const list = runUpdate(root, ['--list'], OFFLINE_NPM, 60000);
    check('cli --list: exits 0 offline', list.status === 0, `${list.stderr || ''} ${list.stdout || ''}`.slice(0, 500));
    check('cli --list: shows current and installed versions',
      /当前版本: 0\.3\.0-rc\.4/.test(list.stdout || '') &&
        /0\.3\.0-rc\.4/.test(list.stdout || '') &&
        /0\.3\.0-rc\.3/.test(list.stdout || '') &&
        /legacy/.test(list.stdout || ''),
      (list.stdout || '').slice(0, 800));
    check('cli --list: pointer untouched', pointerText(root) === before);

    const checkOffline = runUpdate(root, ['--check'], OFFLINE_NPM, 60000);
    check('cli --check: offline exits non-zero with clear registry error',
      checkOffline.status !== 0 && /npm registry/.test(checkOffline.stderr || '') && /未修改任何文件/.test(checkOffline.stderr || ''),
      `${checkOffline.stderr || ''} ${checkOffline.stdout || ''}`.slice(0, 800));
    check('cli --check: offline pointer untouched', pointerText(root) === before);
    check('cli --check: still reports current version and compatibility',
      /当前版本: 0\.3\.0-rc\.4/.test(checkOffline.stdout || '') && /当前运行时兼容性预检: 通过/.test(checkOffline.stdout || ''),
      (checkOffline.stdout || '').slice(0, 800));

    const checkOnline = runUpdate(
      root,
      ['--check'],
      { npm_config_fetch_retries: '0', npm_config_fetch_timeout: '5000' },
      30000,
    );
    const onlineOk = checkOnline.status === 0 && /npm registry 最新版本: \d/.test(checkOnline.stdout || '');
    const onlineErr = checkOnline.status !== 0 && /npm registry/.test(checkOnline.stderr || '');
    const onlineTimeout = checkOnline.error?.code === 'ETIMEDOUT';
    check('cli --check: online succeeds or reports a clear registry error',
      onlineOk || onlineErr || onlineTimeout,
      `${checkOnline.stderr || ''} ${checkOnline.stdout || ''}`.slice(0, 800));
    check('cli --check: online pointer untouched', pointerText(root) === before);
    check('cli --check: does not create the workspace npm cache',
      !fs.existsSync(path.join(root, 'dsh-standalone', '.npm-cache')));
  }

  // -------------------------------------------------------------------------
  // 3) Failed install never changes the pointer and cleans temp dirs
  // -------------------------------------------------------------------------
  {
    const root = path.join(tmpDir, 'fail-install-root');
    writeFakeRuntime(root, '0.3.0-rc.3');
    writePointer(root, {
      current: '0.3.0-rc.3',
      previous: null,
      updatedAt: new Date().toISOString(),
      bin: 'dsh-standalone/.dsh-runtimes/0.3.0-rc.3/node_modules/.bin/dsh',
    });
    const before = pointerText(root);
    const r = runUpdate(root, ['--to', '9.9.9'], OFFLINE_NPM, 90000);
    check('install failure: exits non-zero with npm error',
      r.status !== 0 && /npm 安装失败|npm registry|错误/.test(`${r.stderr || ''}${r.stdout || ''}`),
      `${r.stderr || ''} ${r.stdout || ''}`.slice(0, 800));
    check('install failure: pointer byte-for-byte unchanged', pointerText(root) === before);
    check('install failure: no target version dir left behind',
      !fs.existsSync(path.join(root, 'dsh-standalone', '.dsh-runtimes', '9.9.9')));
    check('install failure: no .tmp-* dir left behind', tempDirNames(root).length === 0, JSON.stringify(tempDirNames(root)));
  }

  // -------------------------------------------------------------------------
  // 4) --to validates an existing version directory (version + flags)
  // -------------------------------------------------------------------------
  {
    const root = path.join(tmpDir, 'to-existing-root');
    writeFakeRuntime(root, '0.3.0-rc.3', { legacy: true });
    writeFakeRuntime(root, '0.3.0-rc.4');
    const r = runUpdate(root, ['--to', '0.3.0-rc.4'], OFFLINE_NPM, 60000);
    const ptr = readPointer(root);
    check('--to existing: succeeds without network', r.status === 0 && /版本目录已存在/.test(r.stdout || ''),
      `${r.stderr || ''} ${r.stdout || ''}`.slice(0, 800));
    check('--to existing: pointer current/previous/bin updated',
      ptr?.current === '0.3.0-rc.4' && ptr?.previous === '0.3.0-rc.3' &&
        ptr?.bin === 'dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/.bin/dsh',
      JSON.stringify(ptr));
    check('--to existing: compatibility preflight reported', /兼容性预检通过（0\.3\.0-rc\.4）/.test(r.stdout || ''), (r.stdout || '').slice(0, 800));
  }
  {
    const root = path.join(tmpDir, 'to-wrong-version-root');
    writeFakeRuntime(root, '0.3.0-rc.3', { legacy: true });
    writeFakeRuntime(root, '0.3.0-rc.5', { versionOutput: '0.3.0-rc.9' });
    const r = runUpdate(root, ['--to', '0.3.0-rc.5'], OFFLINE_NPM, 60000);
    check('--to existing: wrong --version is rejected',
      r.status !== 0 && /版本校验失败/.test(`${r.stderr || ''}${r.stdout || ''}`),
      `${r.stderr || ''} ${r.stdout || ''}`.slice(0, 800));
    check('--to existing: wrong --version leaves pointer absent', readPointer(root) === null);
  }
  {
    const root = path.join(tmpDir, 'to-missing-flag-root');
    writeFakeRuntime(root, '0.3.0-rc.3', { legacy: true });
    writeFakeRuntime(root, '0.3.0-rc.6', { omit: ['--json'] });
    const r = runUpdate(root, ['--to', '0.3.0-rc.6'], OFFLINE_NPM, 60000);
    const out = `${r.stderr || ''}${r.stdout || ''}`;
    check('--to existing: missing --json is rejected by compatibility preflight',
      r.status !== 0 && /兼容性预检未通过/.test(out) && /缺少 --json/.test(out),
      out.slice(0, 900));
    check('--to existing: missing flag leaves pointer absent', readPointer(root) === null);
  }

  // -------------------------------------------------------------------------
  // 5) Full install path with a fake npm: temp -> verify -> preflight -> switch
  // -------------------------------------------------------------------------
  {
    const fakeNpmDir = path.join(tmpDir, 'fake-npm-bin');
    writeFakeNpm(fakeNpmDir);
    const template = (version, omit = []) => {
      const file = path.join(tmpDir, `dsh-template-${version}.sh`);
      fs.writeFileSync(file, fakeDshScript({ version, omit }), { encoding: 'utf8', mode: 0o755 });
      fs.chmodSync(file, 0o755);
      return file;
    };

    const root = path.join(tmpDir, 'install-root');
    writeFakeRuntime(root, '0.3.0-rc.3', { legacy: true });
    const r = runUpdate(root, ['--to', '0.3.0-rc.7'], {
      PATH: `${fakeNpmDir}${path.delimiter}${process.env.PATH}`,
      FAKE_DSH_TEMPLATE: template('0.3.0-rc.7'),
    }, 90000);
    const ptr = readPointer(root);
    check('install path: fake npm install succeeds', r.status === 0 && /兼容性预检通过（0\.3\.0-rc\.7）/.test(r.stdout || ''),
      `${r.stderr || ''} ${r.stdout || ''}`.slice(0, 900));
    check('install path: version dir + pointer switched',
      fs.existsSync(path.join(root, 'dsh-standalone', '.dsh-runtimes', '0.3.0-rc.7', 'node_modules', '.bin', 'dsh')) &&
        ptr?.current === '0.3.0-rc.7' && ptr?.previous === '0.3.0-rc.3',
      JSON.stringify(ptr));
    check('install path: no .tmp-* dir left behind', tempDirNames(root).length === 0, JSON.stringify(tempDirNames(root)));
  }
  {
    const fakeNpmDir = path.join(tmpDir, 'fake-npm-bin');
    const templateFile = path.join(tmpDir, 'dsh-template-bad.sh');
    fs.writeFileSync(templateFile, fakeDshScript({ version: '0.3.0-rc.8', omit: ['--json'] }), { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(templateFile, 0o755);
    const root = path.join(tmpDir, 'install-bad-root');
    writeFakeRuntime(root, '0.3.0-rc.3', { legacy: true });
    const before = pointerText(root);
    const r = runUpdate(root, ['--to', '0.3.0-rc.8'], {
      PATH: `${fakeNpmDir}${path.delimiter}${process.env.PATH}`,
      FAKE_DSH_TEMPLATE: templateFile,
    }, 90000);
    const out = `${r.stderr || ''}${r.stdout || ''}`;
    check('install path: incompatible new version is rejected',
      r.status !== 0 && /兼容性预检未通过/.test(out) && /缺少 --json/.test(out),
      out.slice(0, 900));
    check('install path: incompatible new version leaves pointer unchanged', pointerText(root) === before);
    check('install path: incompatible new version dir is removed',
      !fs.existsSync(path.join(root, 'dsh-standalone', '.dsh-runtimes', '0.3.0-rc.8')));
    check('install path: incompatible install leaves no .tmp-* dir', tempDirNames(root).length === 0, JSON.stringify(tempDirNames(root)));
  }
  {
    const fakeNpmDir = path.join(tmpDir, 'fake-npm-bin');
    const root = path.join(tmpDir, 'install-fail-root');
    writeFakeRuntime(root, '0.3.0-rc.3');
    writePointer(root, {
      current: '0.3.0-rc.3',
      previous: null,
      updatedAt: new Date().toISOString(),
      bin: 'dsh-standalone/.dsh-runtimes/0.3.0-rc.3/node_modules/.bin/dsh',
    });
    const before = pointerText(root);
    const r = runUpdate(root, ['--to', '0.3.0-rc.9'], {
      PATH: `${fakeNpmDir}${path.delimiter}${process.env.PATH}`,
      FAKE_DSH_TEMPLATE: path.join(tmpDir, 'dsh-template-0.3.0-rc.7.sh'),
      FAKE_NPM_FAIL: '1',
    }, 90000);
    check('install failure (fake npm): exits non-zero', r.status !== 0 && /npm 安装失败/.test(`${r.stderr || ''}${r.stdout || ''}`),
      `${r.stderr || ''} ${r.stdout || ''}`.slice(0, 800));
    check('install failure (fake npm): pointer unchanged', pointerText(root) === before);
    check('install failure (fake npm): no version dir / tmp dir',
      !fs.existsSync(path.join(root, 'dsh-standalone', '.dsh-runtimes', '0.3.0-rc.9')) && tempDirNames(root).length === 0);
  }

  // -------------------------------------------------------------------------
  // 6) --rollback swaps current/previous; missing previous binary is refused
  // -------------------------------------------------------------------------
  {
    const root = path.join(tmpDir, 'rollback-root');
    writeFakeRuntime(root, '0.3.0-rc.3', { legacy: true });
    writeFakeRuntime(root, '0.3.0-rc.4');
    writePointer(root, {
      current: '0.3.0-rc.4',
      previous: '0.3.0-rc.3',
      updatedAt: new Date().toISOString(),
      bin: 'dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/.bin/dsh',
    });
    const r1 = runUpdate(root, ['--rollback'], OFFLINE_NPM, 60000);
    const p1 = readPointer(root);
    check('rollback: switches to legacy previous', r1.status === 0 && /已回滚到 0\.3\.0-rc\.3/.test(r1.stdout || ''),
      `${r1.stderr || ''} ${r1.stdout || ''}`.slice(0, 800));
    check('rollback: current=rc.3, previous=rc.4, bin=legacy',
      p1?.current === '0.3.0-rc.3' && p1?.previous === '0.3.0-rc.4' &&
        p1?.bin === 'dsh-standalone/.dsh-runtime/node_modules/.bin/dsh',
      JSON.stringify(p1));
    check('rollback: compatibility preflight reported', /兼容性预检通过（0\.3\.0-rc\.3）/.test(r1.stdout || ''), (r1.stdout || '').slice(0, 800));

    const r2 = runUpdate(root, ['--rollback'], OFFLINE_NPM, 60000);
    const p2 = readPointer(root);
    check('rollback: second rollback swaps back', r2.status === 0 && p2?.current === '0.3.0-rc.4' && p2?.previous === '0.3.0-rc.3',
      JSON.stringify(p2));
  }
  {
    const root = path.join(tmpDir, 'rollback-missing-root');
    writeFakeRuntime(root, '0.3.0-rc.3', { legacy: true });
    writePointer(root, {
      current: '0.3.0-rc.4',
      previous: '0.3.0-rc.2',
      updatedAt: new Date().toISOString(),
      bin: 'dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/.bin/dsh',
    });
    const before = pointerText(root);
    const r = runUpdate(root, ['--rollback'], OFFLINE_NPM, 60000);
    check('rollback: missing previous binary is refused', r.status !== 0 && /二进制不存在/.test(`${r.stderr || ''}${r.stdout || ''}`),
      `${r.stderr || ''} ${r.stdout || ''}`.slice(0, 800));
    check('rollback: missing previous binary leaves pointer unchanged', pointerText(root) === before);
  }

  // -------------------------------------------------------------------------
  // 7) /api/mirror/health exposes dshVersion and picks up a pointer switch
  //    without a restart (no live :8790, no real DSH home)
  // -------------------------------------------------------------------------
  {
    const healthRoot = path.join(tmpDir, 'health-root');
    fs.mkdirSync(path.join(healthRoot, 'dsh-standalone', 'config'), { recursive: true });
    fs.mkdirSync(path.join(healthRoot, 'dsh-standalone', 'mcp-browser'), { recursive: true });
    fs.mkdirSync(path.join(healthRoot, 'dsh-standalone', '.dsh-home'), { recursive: true });
    fs.writeFileSync(path.join(healthRoot, 'dsh-standalone', 'config', 'model.env'), 'DEEPSEEK_API_KEY=test-key-not-real\n');
    fs.writeFileSync(path.join(healthRoot, 'dsh-standalone', 'mcp-browser', 'server.js'), '// fake\n');
    writeFakeRuntime(healthRoot, '0.3.0-rc.3', { legacy: true });
    const v4Bin = writeFakeRuntime(healthRoot, '0.3.0-rc.4');
    writeFakeRuntime(healthRoot, '0.3.0-rc.5');
    writePointer(healthRoot, {
      current: '0.3.0-rc.4',
      previous: '0.3.0-rc.3',
      updatedAt: new Date().toISOString(),
      bin: 'dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/.bin/dsh',
    });
    const emptyBin = path.join(tmpDir, 'health-empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    const logFile = path.join(tmpDir, 'health-gateway.log');
    const logFd = fs.openSync(logFile, 'w');
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(REPO, 'mirror-gateway/kernel.js')], {
      cwd: REPO,
      env: cleanEnv({
        MIRROR_ROOT: healthRoot,
        MIRROR_DATA_DIR: path.join(tmpDir, 'health-data'),
        MIRROR_WORKSPACES_ROOT: path.join(tmpDir, 'health-workspaces'),
        MIRROR_DSH_HOME: path.join(healthRoot, 'dsh-standalone', '.dsh-home'),
        MIRROR_MODEL_ENV: path.join(healthRoot, 'dsh-standalone', 'config', 'model.env'),
        MIRROR_MCP_BROWSER_SERVER: path.join(healthRoot, 'dsh-standalone', 'mcp-browser', 'server.js'),
        MIRROR_NODE_BIN: process.execPath,
        MIRROR_PORT: String(port),
        MIRROR_HOST: '127.0.0.1',
        MIRROR_SERVE_WEB: '0',
        MIRROR_AUTO_GRADE: '0',
        MIRROR_PLAYWRIGHT_ROOT: path.join(tmpDir, 'health-playwright'),
        PATH: emptyBin,
      }),
      stdio: ['ignore', logFd, logFd],
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      const up = await waitFor(async () => {
        try {
          const res = await fetch(`${base}/api/mirror/health`);
          return res.status === 200;
        } catch {
          return false;
        }
      }, 25000, 150);
      check('health: kernel boots with fake pointer runtime', Boolean(up), `port=${port}`);
      if (up) {
        const health = await (await fetch(`${base}/api/mirror/health`)).json();
        check('health: dshVersion is the pointer version (rc.4)',
          health.dshVersion === '0.3.0-rc.4' && health.dshRuntime?.source === 'pointer' && health.dshRuntime?.bin === v4Bin,
          JSON.stringify({ dshVersion: health.dshVersion, dshRuntime: health.dshRuntime }));
        // Switch the pointer while the gateway is running; the next health
        // poll must report rc.5 without restarting the process.
        writePointer(healthRoot, {
          current: '0.3.0-rc.5',
          previous: '0.3.0-rc.4',
          updatedAt: new Date().toISOString(),
          bin: 'dsh-standalone/.dsh-runtimes/0.3.0-rc.5/node_modules/.bin/dsh',
        });
        const health2 = await (await fetch(`${base}/api/mirror/health`)).json();
        check('health: pointer switch is visible without restart (rc.5)',
          health2.dshVersion === '0.3.0-rc.5' && health2.dshRuntime?.source === 'pointer',
          JSON.stringify({ dshVersion: health2.dshVersion, dshRuntime: health2.dshRuntime }));
      }
    } finally {
      await stopChild(child);
      try { fs.closeSync(logFd); } catch { /* ignore */ }
    }
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    check('health: startup log contains [dsh] runtime', /\[dsh\] runtime/.test(log), log.slice(-800));
    check('health: startup log names the resolved version', /0\.3\.0-rc\.4/.test(log), log.slice(-800));
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== v72-dshupgrade: ${results.length - failed.length}/${results.length} checks passed ===`);
  if (failed.length) {
    for (const f of failed) console.error(`FAILED: ${f.name}${f.detail ? ` :: ${f.detail}` : ''}`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error('v72-dshupgrade test crashed:', error?.stack || error);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
