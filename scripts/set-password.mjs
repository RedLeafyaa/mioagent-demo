#!/usr/bin/env node
// v87-auth (H2-A): admin-side account password seeding for mirror-gateway.
//
// Writes the same scrypt record the gateway's AccountStore uses, straight into
// <MIRROR_DATA_DIR>/accounts.json (default mirror-gateway/.data). It uses the
// real AccountStore class (file lock + atomic write + scrypt hash), so it is
// safe to run while the gateway is running: the gateway re-reads accounts.json
// on every auth check and the next login uses the new password. No gateway
// restart and no login token are needed here.
//
// Usage:
//   node scripts/set-password.mjs --user <id> [--tenant default] \
//        [--password <pw> | --generate] [--data-dir <dir>]
//
// Exit codes: 0 ok, 1 usage / validation / store error.
// The password is printed only when it was generated (--generate); a
// --password value is never echoed. Login tokens are issued by the gateway at
// POST /api/auth/login and live only in gateway memory, so this CLI prints the
// curl hint instead of a token.
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const DEFAULT_DATA_DIR = path.join(REPO, 'mirror-gateway', '.data');
const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function usage() {
  return [
    'Usage: node scripts/set-password.mjs --user <id> [--tenant default]',
    '                                    [--password <pw> | --generate]',
    '                                    [--data-dir <dir>]',
    '',
    'Sets (or overwrites) the login password for one (tenant, user) account in',
    'MIRROR_DATA_DIR/accounts.json (default: mirror-gateway/.data).',
    '  --user <id>       account user id (required)',
    '  --tenant <id>     tenant id (default: default)',
    '  --password <pw>   password to set (min 6 chars)',
    '  --generate        generate a random password and print it once',
    '  --data-dir <dir>  override MIRROR_DATA_DIR',
    '',
    'The gateway does not need to be restarted; login tokens are issued by',
    'POST /api/auth/login and kept in gateway memory only.',
  ].join('\n');
}

function fail(message) {
  console.error(`set-password: ${message}`);
  process.exitCode = 1;
}

function parseArgs(argv) {
  const args = { user: '', tenant: 'default', password: '', generate: false, dataDir: '', help: false };
  const valueOf = (flag, index) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 需要一个值`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--user' || arg === '-u') {
      args.user = valueOf(arg, i);
      i += 1;
    } else if (arg === '--tenant' || arg === '-t') {
      args.tenant = valueOf(arg, i);
      i += 1;
    } else if (arg === '--password' || arg === '-p') {
      args.password = valueOf(arg, i);
      i += 1;
    } else if (arg === '--generate' || arg === '-g') {
      args.generate = true;
    } else if (arg === '--data-dir') {
      args.dataDir = valueOf(arg, i);
      i += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return args;
}

function validId(value, label) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!ID_RE.test(id) || id === '.' || id === '..') {
    throw new Error(`${label} 非法：只允许 1-64 位字母、数字、下划线、点或连字符，且不能是 . 或 ..`);
  }
  return id;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error.message);
    console.error(usage());
    return;
  }
  if (args.help) {
    console.log(usage());
    return;
  }
  let userId;
  let tenantId;
  try {
    userId = validId(args.user, 'user');
    tenantId = validId(args.tenant, 'tenant');
  } catch (error) {
    fail(error.message);
    console.error(usage());
    return;
  }
  if (!args.password && !args.generate) {
    fail('需要 --password <pw> 或 --generate 之一');
    console.error(usage());
    return;
  }
  if (args.password && args.generate) {
    fail('--password 与 --generate 只能二选一');
    return;
  }
  const generated = args.generate;
  const password = generated ? crypto.randomBytes(18).toString('base64url') : args.password;

  const dataDir = path.resolve(args.dataDir || process.env.MIRROR_DATA_DIR || DEFAULT_DATA_DIR);
  // accounts/store.js snapshots MIRROR_DATA_DIR at module import time, so set it
  // BEFORE the dynamic import below.
  process.env.MIRROR_DATA_DIR = dataDir;

  let AccountStore;
  let AccountError;
  try {
    const storeUrl = pathToFileURL(path.join(REPO, 'mirror-gateway', 'accounts', 'store.js')).href;
    ({ AccountStore, AccountError } = await import(storeUrl));
  } catch (error) {
    fail(`无法加载 accounts/store.js：${error?.message || error}`);
    return;
  }

  const store = new AccountStore();
  const ctx = { tenantId, userId };
  try {
    await store.set(ctx, password);
  } catch (error) {
    if (AccountError && error instanceof AccountError) {
      fail(`${error.code}: ${error.message}`);
    } else {
      fail(error?.message || String(error));
    }
    return;
  }
  // Sanity check the freshly written hash before reporting success.
  let verified = false;
  try {
    verified = await store.verify(ctx, password);
  } catch {
    verified = false;
  }
  if (!verified) {
    fail('密码已写入但校验失败；请检查 accounts.json 与 MIRROR_DATA_DIR');
    return;
  }

  const accountsFile = path.join(dataDir, 'accounts.json');
  console.log(`Password set: tenant=${tenantId} user=${userId}`);
  console.log(`Accounts file: ${accountsFile}`);
  if (generated) {
    console.log(`Generated password: ${password}`);
    console.log('请立即保存该密码；它不会再次显示。');
  }
  console.log(
    `Token hint: POST /api/auth/login with X-Tenant-Id: ${tenantId} and ` +
      `{"userId":${JSON.stringify(userId)},"password":"<password>"} -> {token}. ` +
      'Tokens are kept in gateway memory only and expire after 12h or a gateway restart.',
  );
}

main().catch((error) => {
  fail(error?.message || String(error));
});
