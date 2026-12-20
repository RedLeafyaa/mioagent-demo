// v76 script sandbox prototype (v74 + egress allowlist + upload extraction).
//
// Standalone, dependency-free prototype for running short Python/Node/Bash
// snippets in a per-conversation sandbox. server.js does NOT import this file
// yet; it is intentionally kept out of the product path until the gateway
// routes, MCP tools and approval UI are wired.
//
// v79 security hardening (see SANDBOX-SECURITY.md):
//   - the outer systemd-run/bwrap process no longer inherits process.env
//     (bwrap --clearenv only clears the script's env; /proc/1/environ used to
//     expose MIRROR_TOKEN_SECRET / provider keys to every sandbox),
//   - fixed sandbox hostname, IPv4-translated + fec0::/10 treated as private.
//
// v76 additions:
//   - network:'allowlist' (allowlisted hosts need no approval; other public
//     hosts ask authorizeNetwork; IP/private/localhost are denied) enforced by
//     a host egress proxy reached through a Unix socket + in-sandbox relay
//     inside the sandbox's own netns. network:false is still the default.
//   - v81 (F-2): network:true (full egress) also goes through the same netns
//     + Unix-socket egress proxy instead of --share-net. All public domains
//     and public IP literals are allowed after the one-time approval, but
//     loopback/private/link-local/cloud-metadata targets and private DNS
//     answers are rejected with the same policy as the allowlist proxy.
//   - saveUploadFile() / extractUploadArchive(): single-file upload and
//     zip extraction with zip-slip/symlink/size/count/zip-bomb protections.
//     Content is deliberately NOT reviewed (product requirement).
//
// Isolation is layered:
//   1. bubblewrap (bwrap): user/pid/ipc/uts/cgroup/net namespaces, a minimal
//      read-only root, a tmpfs over /home (only the conversation workspace is
//      bind-mounted back read-write), curated read-only /etc, no host /tmp,
//      no /var/run (Docker socket), no /mnt, and --clearenv so gateway secrets
//      never reach the script. Network is a fresh netns unless the caller
//      explicitly requested (and was granted) network access.
//   2. systemd-run --user --scope: cgroup v2 MemoryMax/MemorySwapMax=0,
//      CPUQuota and TasksMax for the whole sandbox tree. This is what bounds
//      memory for Node (RLIMIT_AS breaks V8) and process count. RLIMIT_NPROC
//      is deliberately NOT used: it is per real UID and would throttle the
//      gateway itself.
//   3. prlimit: RLIMIT_CPU, RLIMIT_FSIZE, RLIMIT_NOFILE, RLIMIT_CORE as a hard
//      backstop; RLIMIT_AS for Python/Bash when no cgroup is available.
//   4. A wall-clock timeout that SIGKILLs the process group (and asks systemd
//      to stop the scope), plus an output cap that kills a flooding script.
//
// Fail closed: without bwrap (or an explicit allowUnsafeNoIsolation opt-in)
// no script runs. Without a network namespace a network-denied run is
// refused. On hosts where unprivileged user namespaces are disabled, use the
// Docker backend described in SCRIPT-SANDBOX.md instead.
//
// Network approval is a separate gate from sandbox creation. runScript()
// never grants full egress on its own: it consults the sandbox's in-memory
// "always" grant or the authorizeNetwork() callback supplied by the gateway
// (which is where the 拒绝/仅此一次/一直允许 approval flow lives). In
// allowlist mode the callback is consulted per non-allowlisted host by the
// egress proxy; allowlisted hosts bypass it by design.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
// v80-hashid: script sandboxes/runs/audit entries carry a derived, verifiable
// scriptSandboxTraceId (prefix scr_). Existing id / runId formats are kept.
import { getDefaultTrace } from './trace-id.js';

export const SCRIPT_SANDBOX_VERSION = 'v76';

/** Global hard caps. Per-sandbox/per-run limits may only lower these. */
export const DEFAULT_LIMITS = Object.freeze({
  timeoutMs: 10_000,
  maxTimeoutMs: 120_000,
  memoryMb: 256,
  maxMemoryMb: 2_048,
  cpuQuotaPercent: 100,
  maxCpuQuotaPercent: 400,
  tasksMax: 64,
  maxTasksMax: 512,
  maxFileSizeMb: 16,
  maxFileSizeMaxMb: 1_024,
  maxOutputBytes: 64 * 1024,
  maxOutputBytesLimit: 4 * 1024 * 1024,
  maxCodeBytes: 256 * 1024,
  maxCodeBytesLimit: 1024 * 1024,
});

/** Same idle TTL as the browser sandbox (SANDBOX_IDLE_TTL_SEC = 600). */
export const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;

/**
 * Default network mode for runScript(): false (no egress). This preserves the
 * v74 default and keeps the least privilege. Callers that need network pass
 * network:'allowlist' (allowlisted hosts, no approval) or network:true (full
 * egress, separate approval). The product/MCP layer may choose to default its
 * own tool argument to 'allowlist' once the approval UX is wired.
 */
export const DEFAULT_NETWORK_MODE = 'none';

/**
 * Egress allowlist: hosts the sandbox may reach WITHOUT a separate user
 * approval. Every entry is a public, developer-facing registry / CDN / mirror
 * host. The sandbox still reaches it through the per-run egress proxy, which
 * resolves the hostname itself and rejects private, loopback and link-local
 * addresses. The list is deliberately conservative: add a host only when a
 * common toolchain truly needs it. Never add wildcards for user-controlled
 * hosting (github.io, hf.space, ...), generic CDNs not listed here, or API
 * endpoints that accept credentials; those should require approval.
 *
 * `risk` is shown in audits/docs so operators understand what each host can
 * do. Even an allowlisted host can serve attacker-controlled bytes (a GitHub
 * repo, an npm package, a HF model); the allowlist limits WHERE the sandbox
 * can connect, not WHAT it downloads.
 */
const allowEntry = (pattern, category, reason, risk) => Object.freeze({ pattern, category, reason, risk });

export const NETWORK_ALLOWLIST = Object.freeze([
  // GitHub: source, releases, raw files, API.
  allowEntry('github.com', 'github', 'git clone/push, release pages, repository archives', 'User-controlled repositories; treat downloaded code as untrusted.'),
  allowEntry('api.github.com', 'github', 'GitHub REST API', 'Can read/write GitHub data if a token were present; sandbox env is cleared of tokens.'),
  allowEntry('codeload.github.com', 'github', 'repository archive (tarball/zipball) downloads', 'User-controlled archives; only public repository content.'),
  allowEntry('raw.githubusercontent.com', 'github', 'raw file downloads (README, scripts, configs)', 'User-controlled raw content; no authentication.'),
  allowEntry('objects.githubusercontent.com', 'github', 'release assets and Git LFS objects', 'User-controlled release assets.'),
  allowEntry('gist.githubusercontent.com', 'github', 'raw gist content', 'User-controlled snippets.'),
  allowEntry('*.githubusercontent.com', 'github', 'other GitHub content hosts (release assets, avatars, private user images)', 'Wildcard covers GitHub-controlled content subdomains; only public content is reachable without a token.'),
  // Python packaging.
  allowEntry('pypi.org', 'pypi', 'Python package index (simple API, JSON API)', 'Packages are user-published; installs run package build code inside the sandbox.'),
  allowEntry('files.pythonhosted.org', 'pypi', 'PyPI package file downloads (wheels/sdists)', 'User-published package files.'),
  // npm / JS.
  allowEntry('registry.npmjs.org', 'npm', 'npm public registry and package tarballs', 'User-published packages; install scripts execute inside the sandbox.'),
  allowEntry('registry.yarnpkg.com', 'npm', 'Yarn-compatible npm registry mirror', 'Same package content as the npm registry.'),
  allowEntry('cdn.jsdelivr.net', 'cdn', 'CDN for npm/GitHub files (browser and dev assets)', 'Public CDN; can serve arbitrary npm/GitHub content, but cannot reach private hosts.'),
  allowEntry('unpkg.com', 'cdn', 'npm package CDN', 'Public CDN serving npm package files.'),
  // Hugging Face.
  allowEntry('huggingface.co', 'huggingface', 'Hub API, model/dataset metadata, downloads', 'User-uploaded models/datasets; large downloads can consume disk/time.'),
  allowEntry('*.huggingface.co', 'huggingface', 'CDN/LFS/Xet content hosts (e.g. cdn-lfs.huggingface.co)', 'Wildcard covers Hugging Face content subdomains.'),
  allowEntry('hf.co', 'huggingface', 'short links to Hub resources', 'Redirects to huggingface.co.'),
  allowEntry('*.hf.co', 'huggingface', 'Xet storage hosts (e.g. cas-server.xethub.hf.co)', 'Wildcard covers Hugging Face Xet subdomains.'),
  // Debian / Ubuntu apt.
  allowEntry('deb.debian.org', 'debian', 'Debian package mirror (deb.debian.org)', 'Public package mirror; apt package scripts run as root only if the sandbox user is root (it is not).'),
  allowEntry('security.debian.org', 'debian', 'Debian security updates', 'Public package mirror.'),
  allowEntry('archive.ubuntu.com', 'ubuntu', 'Ubuntu package archive', 'Public package mirror.'),
  allowEntry('security.ubuntu.com', 'ubuntu', 'Ubuntu security updates', 'Public package mirror.'),
  allowEntry('ports.ubuntu.com', 'ubuntu', 'Ubuntu packages for non-x86 architectures', 'Public package mirror.'),
  // Go modules.
  allowEntry('proxy.golang.org', 'go', 'Go module proxy (GOPROXY default)', 'User-published modules; go build executes module code only when the script runs it.'),
  allowEntry('sum.golang.org', 'go', 'Go checksum database', 'Public checksum service.'),
  // Rust / crates.
  allowEntry('crates.io', 'rust', 'crates.io API and registry metadata', 'User-published crates.'),
  allowEntry('static.crates.io', 'rust', 'crate file downloads', 'User-published crate files.'),
  allowEntry('index.crates.io', 'rust', 'sparse crates index', 'Public index data.'),
  allowEntry('static.rust-lang.org', 'rust', 'Rust toolchain/component downloads (rustup)', 'Official Rust toolchain binaries.'),
  allowEntry('sh.rustup.rs', 'rust', 'rustup installer script', 'Installer script is fetched over HTTPS; review before executing.'),
  // Maven Central.
  allowEntry('repo.maven.apache.org', 'maven', 'Maven Central repository', 'User-published artifacts.'),
  allowEntry('repo1.maven.org', 'maven', 'Maven Central repository mirror', 'User-published artifacts.'),
  // RubyGems.
  allowEntry('rubygems.org', 'ruby', 'RubyGems package registry', 'User-published gems.'),
]);

/**
 * Upload extraction limits (defaults). `maxArchiveBytes` bounds the compressed
 * upload, `maxEntries` the number of zip entries, `maxEntryBytes` one expanded
 * file, `maxTotalBytes` the sum of all expanded files, and `maxPathLength` a
 * single entry path. `maxFileBytes` is for single-file saveUploadFile().
 */
export const DEFAULT_UPLOAD_LIMITS = Object.freeze({
  maxArchiveBytes: 64 * 1024 * 1024,
  maxEntries: 2_000,
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxPathLength: 1_024,
  maxFileBytes: 32 * 1024 * 1024,
});

/** The allowlist-only egress proxy runs INSIDE the sandbox's network namespace. */
const EGRESS_MOUNT_POINT = '/run/egress';
const EGRESS_RELAY_PORT = 18_888;
const EGRESS_RELAY_SOURCE = `import net from 'node:net';
const [socketPath, portText, host] = process.argv.slice(2);
const server = net.createServer((client) => {
  const upstream = net.connect(socketPath);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.pipe(upstream);
  upstream.pipe(client);
});
server.on('error', () => process.exit(1));
server.listen(Number(portText), host || '127.0.0.1');
`;

const LANGUAGE_ALIASES = Object.freeze({
  python: 'python',
  py: 'python',
  python3: 'python',
  node: 'node',
  nodejs: 'node',
  js: 'node',
  javascript: 'node',
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
});

const LANGUAGE_DEFS = Object.freeze({
  python: { label: 'Python 3', args: ['-'] },
  node: { label: 'Node.js', args: ['-'] },
  bash: { label: 'Bash', args: ['-s'] },
});

export const SCRIPT_LANGUAGES = Object.freeze(Object.keys(LANGUAGE_DEFS));

// /etc is rebuilt as a tmpfs plus only these read-only entries. Everything
// else (/etc/shadow, /etc/sudoers, /etc/apt/auth.conf, ...) is simply absent.
const CURATED_ETC = Object.freeze([
  '/etc/passwd',
  '/etc/group',
  '/etc/nsswitch.conf',
  '/etc/hosts',
  '/etc/resolv.conf',
  '/etc/host.conf',
  '/etc/protocols',
  '/etc/services',
  '/etc/networks',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/alternatives',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/localtime',
  '/etc/locale.alias',
  '/etc/mime.types',
  '/etc/fonts',
  '/etc/terminfo',
]);

// The only environment a script sees. Values are static: no gateway secrets,
// no tokens, no host paths other than the workspace cwd.
const SCRIPT_ENV = Object.freeze([
  ['PATH', '/usr/local/bin:/usr/bin:/bin'],
  ['HOME', '/tmp'],
  ['TMPDIR', '/tmp'],
  ['LANG', 'C.UTF-8'],
  ['LC_ALL', 'C.UTF-8'],
  ['PYTHONUNBUFFERED', '1'],
  ['PYTHONDONTWRITEBYTECODE', '1'],
  ['NODE_NO_WARNINGS', '1'],
]);

// v79: environment handed to `systemd-run --user`. systemd-run needs the user
// manager connection, but the process it execs (prlimit -> bwrap) stays
// visible as PID 1 of the sandbox's PID namespace. bwrap's --clearenv clears
// the environment of the *script* it launches, NOT bwrap's own environment:
// a script could read /proc/1/environ and recover every secret the gateway
// had in process.env (MIRROR_TOKEN_SECRET, provider API keys, ...). So the
// outer process must never receive the gateway environment in the first
// place; pass only the bus/runtime variables systemd-run actually uses.
const SYSTEMD_SPAWN_ENV_KEYS = Object.freeze([
  'PATH',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'SYSTEMD_LOG_LEVEL',
]);

function systemdSpawnEnv(env = process.env) {
  // Never forward the gateway's PATH either: it can reveal host usernames,
  // WSL drive mounts and per-user tool directories through /proc/1/environ.
  // Every binary we spawn is resolved to an absolute path already.
  const result = { PATH: '/usr/local/bin:/usr/bin:/bin' };
  for (const key of SYSTEMD_SPAWN_ENV_KEYS) {
    if (key === 'PATH') continue;
    const value = env?.[key];
    if (typeof value === 'string' && value) result[key] = value;
  }
  return result;
}

const HIDDEN_ROOTS = Object.freeze([
  '/home',
  '/root',
  '/mnt',
  '/media',
  '/var',
  '/run',
  '/boot',
  '/srv',
  '/sys',
  '/tmp',
  '/etc',
]);

function codeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeLanguage(value) {
  if (typeof value !== 'string') return null;
  return LANGUAGE_ALIASES[value.trim().toLowerCase()] || null;
}

function normalizeNetworkDecision(value) {
  if (value === true) return 'once';
  if (value === false) return 'deny';
  let decision = value;
  let scope = null;
  if (value && typeof value === 'object') {
    decision = value.decision ?? value.grant ?? value.scope;
    scope = value.scope ?? null;
  }
  const text = String(decision || '').trim().toLowerCase();
  if (text === 'always') return 'always';
  if (text === 'approve' || text === 'approved' || text === 'allow' || text === 'allowed' || text === 'once') {
    return scope === 'always' ? 'always' : 'once';
  }
  if (text === 'task' || text === 'conversation' || text === 'session') return 'always';
  return 'deny';
}

// ---------------------------------------------------------------------------
// Network allowlist + egress proxy (v76)
// ---------------------------------------------------------------------------

/**
 * Normalize a hostname (or URL) to a lowercase ASCII DNS name. Returns null
 * for IP literals, localhost, private/internal suffixes, numeric-only TLDs
 * (legacy IPv4 forms such as 0177.0.0.1) and malformed names. The proxy only
 * ever classifies normalized names; it never accepts an IP literal from the
 * allowlist.
 */
function normalizeHost(value) {
  if (typeof value !== 'string') return null;
  let raw = value.trim();
  if (!raw) return null;
  if (raw.includes('://')) {
    try {
      raw = new URL(raw).hostname;
    } catch {
      return null;
    }
  } else {
    if (/[\/@?#\\\s]/.test(raw)) return null;
    if (raw.startsWith('[')) {
      try {
        raw = new URL(`http://${raw}`).hostname;
      } catch {
        return null;
      }
    } else {
      const colon = raw.lastIndexOf(':');
      if (colon !== -1) {
        const portPart = raw.slice(colon + 1);
        if (!/^\d{1,5}$/.test(portPart)) return null;
        raw = raw.slice(0, colon);
      }
    }
  }
  raw = raw.toLowerCase().replace(/\.+$/, '');
  if (raw.startsWith('[') || raw.endsWith(']')) raw = raw.slice(1, -1);
  if (!raw || raw.length > 253) return null;
  if (raw.includes(':')) return null;
  if (net.isIP(raw)) return null;
  if (raw === 'localhost' || raw.endsWith('.localhost') || raw.endsWith('.local') || raw.endsWith('.internal') || raw.endsWith('.home.arpa')) {
    return null;
  }
  const labels = raw.split('.');
  if (labels.length < 2) return null;
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  // A numeric final label is an IPv4-like name (127.1, 0177.0.0.1, ...), not
  // a DNS name we would ever allowlist.
  if (/^\d+$/.test(labels[labels.length - 1])) return null;
  return raw;
}

function allowlistPatternMatches(host, pattern) {
  if (typeof pattern !== 'string' || !pattern) return false;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1);
    return host.length > suffix.length && host.endsWith(suffix);
  }
  return host === pattern;
}

/**
 * Classify a host for egress:
 *   allowlisted       -> allowed without approval (allowlist mode)
 *   approval-required -> public domain not on the allowlist; ask the user
 *   denied            -> IP literal / localhost / private name / malformed
 *
 * @param {string} host hostname or URL
 * @param {{allowlist?: Array}} [options]
 */
export function classifyNetworkRequest(host, options = {}) {
  const allowlist = Array.isArray(options.allowlist) ? options.allowlist : NETWORK_ALLOWLIST;
  const normalized = normalizeHost(host);
  if (!normalized) {
    return {
      host: typeof host === 'string' ? host : String(host ?? ''),
      classification: 'denied',
      requiresApproval: false,
      allowedWithoutApproval: false,
      matchedRule: null,
      reason: '无效主机、IP 字面量、localhost 或内网域名',
      risk: null,
    };
  }
  const match = allowlist.find((entry) => allowlistPatternMatches(normalized, typeof entry === 'string' ? entry : entry?.pattern));
  if (match) {
    const entry = typeof match === 'string' ? { pattern: match } : match;
    return {
      host: normalized,
      classification: 'allowlisted',
      requiresApproval: false,
      allowedWithoutApproval: true,
      matchedRule: entry.pattern,
      reason: entry.reason || '白名单域名，无需联网审批',
      risk: entry.risk || null,
    };
  }
  return {
    host: normalized,
    classification: 'approval-required',
    requiresApproval: true,
    allowedWithoutApproval: false,
    matchedRule: null,
    reason: '不在白名单内，需要用户审批（无审批时拒绝）',
    risk: null,
  };
}

/** True when the host is on the allowlist (no approval needed). */
export function isNetworkAllowed(host, options = {}) {
  return classifyNetworkRequest(host, options).classification === 'allowlisted';
}

/**
 * Classify a host for full-egress mode (`network:true`).
 *
 * v81 (F-2): full egress no longer uses --share-net. It runs in the same
 * fresh network namespace + Unix-socket egress proxy + in-sandbox relay as
 * allowlist mode, so a script cannot route to the host or the internet
 * except through the proxy. Unlike allowlist mode, ANY public domain or
 * public IP literal is allowed (no per-host approval), but loopback/private/
 * link-local/metadata/reserved targets, `.local`/`.internal`/`.home.arpa`,
 * localhost, malformed names and private-address DNS answers are denied by
 * the same policy used by the allowlist proxy. The return value matches
 * classifyNetworkRequest(); `public-egress` is allowed by the proxy without
 * consulting authorizeNetwork, and the per-run `network:true` approval is
 * still required before any run starts.
 */
export function classifyFullNetworkRequest(host) {
  const original = typeof host === 'string' ? host : String(host ?? '');
  const denied = (reason) => ({
    host: original,
    classification: 'denied',
    requiresApproval: false,
    allowedWithoutApproval: false,
    matchedRule: null,
    reason,
    risk: null,
  });
  let candidate = typeof host === 'string' ? host.trim() : '';
  if (!candidate) return denied('无效主机');
  if (candidate.includes('://')) {
    try {
      candidate = new URL(candidate).hostname;
    } catch {
      return denied('无效 URL 主机');
    }
  } else {
    if (/[\/@?#\\\s]/.test(candidate)) return denied('无效主机');
    if (candidate.startsWith('[')) {
      try {
        candidate = new URL(`http://${candidate}`).hostname;
      } catch {
        return denied('无效 IPv6 字面量');
      }
    } else if (!net.isIP(candidate) && candidate.includes(':')) {
      const colon = candidate.lastIndexOf(':');
      const portPart = candidate.slice(colon + 1);
      if (!/^\d{1,5}$/.test(portPart)) return denied('无效主机/端口');
      candidate = candidate.slice(0, colon);
    }
  }
  if (candidate.startsWith('[') && candidate.endsWith(']')) candidate = candidate.slice(1, -1);
  if (net.isIP(candidate)) {
    if (isIpv4MappedLiteral(candidate)) return denied('禁止 IPv4-mapped 形式的地址');
    if (isPrivateAddress(candidate)) return denied('禁止访问回环、私网、链路本地或云元数据 IP');
    return {
      host: candidate.toLowerCase(),
      classification: 'public-egress',
      requiresApproval: false,
      allowedWithoutApproval: true,
      matchedRule: null,
      reason: '完整出网允许公网 IP',
      risk: null,
    };
  }
  const normalized = normalizeHost(candidate);
  if (!normalized) return denied('无效主机、localhost 或内网域名');
  return {
    host: normalized,
    classification: 'public-egress',
    requiresApproval: false,
    allowedWithoutApproval: true,
    matchedRule: null,
    reason: '完整出网允许公网域名',
    risk: null,
  };
}

// True for IPv4-mapped (::ffff:a.b.c.d) and IPv4-translated (::ffff:0:a.b.c.d)
// IPv6 literals. Full-egress mode rejects these forms outright even when the
// embedded IPv4 is public: it avoids any ambiguity with private-address
// filtering and matches the security requirement to refuse IPv4-mapped forms.
function isIpv4MappedLiteral(address) {
  if (typeof address !== 'string' || !net.isIPv6(address)) return false;
  const bytes = ipv6ToBytes(address);
  if (!bytes) return false;
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return true;
  if (bytes.slice(0, 8).every((byte) => byte === 0) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) return true;
  return false;
}

function ipv4PartsPrivate(parts) {
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function ipv6ToBytes(address) {
  let ip = address.toLowerCase().split('%')[0];
  const v4Match = ip.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Match) {
    const parts = v4Match[1].split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    ip = ip.slice(0, -v4Match[1].length) + `${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const bytes = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

/**
 * True for loopback, private, link-local, CGNAT, multicast, reserved and
 * IPv4-mapped/6to4/NAT64 forms embedding a private IPv4 address. Used both by
 * tests and by the proxy after DNS resolution (defense against DNS rebinding).
 */
export function isPrivateAddress(address) {
  if (typeof address !== 'string') return true;
  const raw = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(raw)) return ipv4PartsPrivate(raw.split('.').map(Number));
  if (net.isIPv6(raw)) {
    const bytes = ipv6ToBytes(raw);
    if (!bytes) return true;
    if (bytes.every((byte) => byte === 0)) return true;
    if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true;
    if ((bytes[0] & 0xfe) === 0xfc) return true;
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;
    // fec0::/10 (deprecated site-local) is reserved too.
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true;
    if (bytes[0] === 0xff) return true;
    const embedded = (offset) => ipv4PartsPrivate([bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]]);
    if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return embedded(12);
    // IPv4-translated ::ffff:0:a.b.c.d must be classified like its embedded IPv4.
    if (bytes.slice(0, 8).every((byte) => byte === 0) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) return embedded(12);
    if (bytes.slice(0, 12).every((byte) => byte === 0)) return embedded(12);
    if (bytes[0] === 0x20 && bytes[1] === 0x02) return embedded(2);
    if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes.slice(4, 12).every((byte) => byte === 0)) return embedded(12);
    return false;
  }
  return true;
}

async function resolvePublicAddresses(host) {
  let records;
  try {
    records = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw codeError('EGRESS_DNS_FAILED', `无法解析 ${host}: ${error?.code || error?.message || error}`);
  }
  if (!Array.isArray(records) || !records.length) throw codeError('EGRESS_DNS_FAILED', `无法解析 ${host}`);
  for (const record of records) {
    if (!record || typeof record.address !== 'string' || isPrivateAddress(record.address)) {
      throw codeError('EGRESS_PRIVATE_ADDRESS', `拒绝连接内网/保留地址: ${host}`);
    }
  }
  // Prefer IPv4 so hosts with an unreachable IPv6 record still work.
  return [...records].sort((a, b) => (a.family === 4 ? 0 : 1) - (b.family === 4 ? 0 : 1));
}

// Full-egress resolver: same public-address guard as the allowlist proxy, plus
// rejection of IPv4-mapped/translated DNS answers (v81, F-2).
async function resolveFullPublicAddresses(host, ctx) {
  const records = await resolvePublicAddresses(host, ctx);
  for (const record of records) {
    if (isIpv4MappedLiteral(record.address)) {
      throw codeError('EGRESS_PRIVATE_ADDRESS', `拒绝 IPv4-mapped 地址: ${host}`);
    }
  }
  return records;
}

function parseHostPort(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  let host;
  let port;
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end === -1) return null;
    host = text.slice(1, end);
    const rest = text.slice(end + 1);
    if (!rest.startsWith(':')) return null;
    port = Number(rest.slice(1));
  } else {
    const colon = text.lastIndexOf(':');
    if (colon === -1) return null;
    host = text.slice(0, colon);
    port = Number(text.slice(colon + 1));
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function sendSocketError(socket, statusCode, statusText, message) {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  } catch {
    // socket already gone
  }
  try {
    socket.end();
  } catch {
    // socket already gone
  }
}

function connectAny(addresses, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let index = 0;
    let lastError = null;
    const attempt = () => {
      const record = addresses[index++];
      if (!record) {
        reject(lastError || codeError('EGRESS_CONNECT_FAILED', '无法连接目标'));
        return;
      }
      const socket = net.connect({ host: record.address, port, family: record.family });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        lastError = codeError('EGRESS_TIMEOUT', '连接超时');
        socket.destroy();
        attempt();
      }, timeoutMs);
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(socket);
      });
      socket.on('error', (error) => {
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        lastError = error;
        socket.destroy();
        attempt();
      });
    };
    attempt();
  });
}

/**
 * Create the sandbox egress proxy. It listens on a Unix socket (or a loopback
 * TCP port for tests) and accepts HTTP proxy requests and CONNECT tunnels.
 * Each request is classified with the allowlist; non-allowlisted public hosts
 * call `authorize` (if supplied) and otherwise get 403. Hostnames are resolved
 * here, on the host, and private/loopback/link-local addresses are rejected.
 *
 * @param {object} [options]
 * @param {Array} [options.allowlist]
 * @param {(host:string, ctx:object)=>any} [options.classifyHost] test override
 * @param {(host:string, ctx:object)=>Promise<Array<{address:string,family:number}>>} [options.resolveHost] test override (trusted)
 * @param {(req:object)=>any} [options.authorize] approval callback
 * @param {(event:object)=>void} [options.onDecision]
 * @param {{http:number,https:number}} [options.allowedPorts]
 * @param {{path?:string,host?:string,port?:number}} [options.listen]
 * @param {number} [options.timeoutMs]
 */
export async function createEgressProxy(options = {}) {
  if (!options || typeof options !== 'object') throw codeError('INVALID_OPTIONS', 'options 必须是对象');
  const allowlist = Array.isArray(options.allowlist) ? options.allowlist : NETWORK_ALLOWLIST;
  const classifyHost = typeof options.classifyHost === 'function'
    ? options.classifyHost
    : (host) => classifyNetworkRequest(host, { allowlist });
  const resolveHost = typeof options.resolveHost === 'function' ? options.resolveHost : resolvePublicAddresses;
  const authorize = typeof options.authorize === 'function' ? options.authorize : null;
  const onDecision = typeof options.onDecision === 'function' ? options.onDecision : null;
  const allowedPorts = {
    http: Number.isInteger(options.allowedPorts?.http) ? options.allowedPorts.http : 80,
    https: Number.isInteger(options.allowedPorts?.https) ? options.allowedPorts.https : 443,
  };
  const timeoutMs = clampInt(options.timeoutMs, 100, 120_000, 15_000);
  const decisions = new Map();
  const stats = { requests: 0, allowed: 0, denied: 0, approvalRequested: 0 };
  const sockets = new Set();
  const emit = (event) => {
    try {
      if (onDecision) onDecision(event);
    } catch {
      // audit listeners must never break egress
    }
  };
  const classifyValue = (result) => {
    if (typeof result === 'string') return result;
    if (result && typeof result === 'object') return result.classification || 'denied';
    return 'denied';
  };

  const decide = async (host, port, scheme) => {
    stats.requests += 1;
    const normalizedHost = normalizeHost(host) || String(host || '');
    let classification;
    try {
      classification = classifyValue(await classifyHost(host, { port, scheme }));
    } catch {
      classification = 'denied';
    }
    const base = { host: normalizedHost, port, scheme, classification };
    if (classification === 'allowlisted' || classification === 'public-egress') {
      stats.allowed += 1;
      const result = {
        ...base,
        classification,
        allowed: true,
        decidedBy: classification === 'public-egress' ? 'full-egress' : 'allowlist',
      };
      emit(result);
      return result;
    }
    if (classification !== 'approval-required') {
      stats.denied += 1;
      const result = { ...base, classification: 'denied', allowed: false, decidedBy: 'policy' };
      emit(result);
      return result;
    }
    const key = `${scheme}://${normalizedHost}:${port}`;
    const cached = decisions.get(key);
    if (cached) {
      if (cached.allowed) stats.allowed += 1;
      else stats.denied += 1;
      emit({ ...cached, cached: true });
      return cached;
    }
    if (!authorize) {
      stats.denied += 1;
      const result = { ...base, allowed: false, decidedBy: 'no-approval-hook', decision: 'deny' };
      decisions.set(key, result);
      emit(result);
      return result;
    }
    stats.approvalRequested += 1;
    let decision = 'deny';
    try {
      decision = normalizeNetworkDecision(await authorize({ host: normalizedHost, port, scheme, classification }));
    } catch {
      decision = 'deny';
    }
    const allowed = decision === 'once' || decision === 'always';
    const result = { ...base, allowed, decidedBy: 'approval', decision };
    decisions.set(key, result);
    if (allowed) stats.allowed += 1;
    else stats.denied += 1;
    emit(result);
    return result;
  };

  const resolveTarget = async (host, port, scheme) => {
    const records = await resolveHost(host, { port, scheme });
    const list = (Array.isArray(records) ? records : [records])
      .filter((record) => record && typeof record.address === 'string' && Number.isInteger(record.family));
    if (!list.length) throw codeError('EGRESS_DNS_FAILED', `无法解析 ${host}`);
    return list;
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        let url;
        try {
          url = new URL(req.url);
        } catch {
          url = null;
        }
        if (!url || url.protocol !== 'http:') {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('sandbox egress proxy: absolute http:// URL required\n');
          return;
        }
        const host = url.hostname;
        const port = url.port ? Number(url.port) : 80;
        if (port !== allowedPorts.http) {
          stats.requests += 1;
          stats.denied += 1;
          emit({ host, port, scheme: 'http', classification: 'denied', allowed: false, decidedBy: 'port' });
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`sandbox egress proxy: port ${port} is not allowed for http\n`);
          return;
        }
        const decision = await decide(host, port, 'http');
        if (!decision.allowed) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`sandbox egress proxy: ${host} is not allowlisted and was not approved\n`);
          return;
        }
        let addresses;
        try {
          addresses = await resolveTarget(host, port, 'http');
        } catch (error) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`sandbox egress proxy: resolve failed: ${error?.message || error}\n`);
          return;
        }
        const target = addresses[0];
        const upstream = http.request({
          host: target.address,
          family: target.family,
          port,
          method: req.method,
          path: `${url.pathname}${url.search}`,
          headers: { ...req.headers, host: url.host },
          timeout: timeoutMs,
        }, (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        });
        upstream.on('timeout', () => upstream.destroy(codeError('EGRESS_TIMEOUT', 'upstream timeout')));
        upstream.on('error', (error) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            res.end(`sandbox egress proxy: upstream failed: ${error?.message || error}\n`);
          } else {
            res.destroy();
          }
        });
        req.on('error', () => upstream.destroy());
        req.pipe(upstream);
      } catch {
        try {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('sandbox egress proxy: internal error\n');
        } catch {
          // response already closed
        }
      }
    })();
  });

  server.on('connect', (req, clientSocket, head) => {
    void (async () => {
      clientSocket.on('error', () => {});
      try {
        const target = parseHostPort(req.url);
        if (!target) {
          sendSocketError(clientSocket, 400, 'Bad Request', 'sandbox egress proxy: bad CONNECT target\n');
          return;
        }
        if (target.port !== allowedPorts.https) {
          stats.requests += 1;
          stats.denied += 1;
          emit({ host: target.host, port: target.port, scheme: 'https', classification: 'denied', allowed: false, decidedBy: 'port' });
          sendSocketError(clientSocket, 403, 'Forbidden', `sandbox egress proxy: port ${target.port} is not allowed for https\n`);
          return;
        }
        const decision = await decide(target.host, target.port, 'https');
        if (!decision.allowed) {
          sendSocketError(clientSocket, 403, 'Forbidden', `sandbox egress proxy: ${target.host} is not allowlisted and was not approved\n`);
          return;
        }
        let addresses;
        try {
          addresses = await resolveTarget(target.host, target.port, 'https');
        } catch (error) {
          sendSocketError(clientSocket, 502, 'Bad Gateway', `sandbox egress proxy: resolve failed: ${error?.message || error}\n`);
          return;
        }
        let upstream;
        try {
          upstream = await connectAny(addresses, target.port, timeoutMs);
        } catch (error) {
          sendSocketError(clientSocket, 502, 'Bad Gateway', `sandbox egress proxy: upstream failed: ${error?.message || error}\n`);
          return;
        }
        upstream.on('error', () => {
          try {
            clientSocket.destroy();
          } catch {
            // already closed
          }
        });
        clientSocket.on('close', () => {
          try {
            upstream.destroy();
          } catch {
            // already closed
          }
        });
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      } catch {
        sendSocketError(clientSocket, 502, 'Bad Gateway', 'sandbox egress proxy: internal error\n');
      }
    })();
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const listen = options.listen && typeof options.listen === 'object' ? options.listen : { host: '127.0.0.1', port: 0 };
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    const ready = () => {
      server.removeListener('error', onError);
      resolve();
    };
    try {
      if (typeof listen.path === 'string' && listen.path) {
        try {
          fs.unlinkSync(listen.path);
        } catch {
          // no stale socket
        }
        server.listen(listen.path, ready);
      } else {
        server.listen(Number.isInteger(listen.port) ? listen.port : 0, listen.host || '127.0.0.1', ready);
      }
    } catch (error) {
      reject(error);
    }
  });
  server.on('error', () => {});
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : null;
  const socketPath = typeof listen.path === 'string' && listen.path ? listen.path : null;
  const url = socketPath ? `unix:${socketPath}` : `http://${listen.host || '127.0.0.1'}:${port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        // already closed
      }
    }
    sockets.clear();
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections();
        } catch {
          // best effort
        }
      }
      setTimeout(resolve, 250).unref?.();
    });
    if (socketPath) {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // already removed
      }
    }
  };
  return { server, socketPath, port, url, allowedPorts, stats, decisions, close };
}

function prepareEgressDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v76e-'));
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, 'relay.mjs'), EGRESS_RELAY_SOURCE, { mode: 0o600 });
  return {
    dir,
    mountPoint: EGRESS_MOUNT_POINT,
    relayName: 'relay.mjs',
    socketName: 'p.sock',
    hostSocketPath: path.join(dir, 'p.sock'),
    port: EGRESS_RELAY_PORT,
  };
}

async function cleanupEgress(egress, proxy) {
  if (proxy) {
    try {
      await proxy.close();
    } catch {
      // best effort
    }
  }
  if (egress?.dir) {
    try {
      fs.rmSync(egress.dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

function egressEnv(egress, networkMode = 'allowlist') {
  const proxyUrl = `http://127.0.0.1:${egress.port}`;
  // Allowlist mode keeps its original NO_PROXY (loopback direct connections
  // simply fail inside the fresh netns). Full-egress mode deliberately leaves
  // NO_PROXY empty so a default HTTP client (e.g. Python urllib) sends
  // 127.0.0.1/localhost to the proxy, which rejects it and records the
  // denial instead of bypassing the proxy. The netns still has no host route,
  // so clearing HTTP_PROXY or connecting directly cannot bypass either way.
  const noProxy = networkMode === 'full' ? '' : '127.0.0.1,localhost';
  return [
    ['HTTP_PROXY', proxyUrl],
    ['HTTPS_PROXY', proxyUrl],
    ['ALL_PROXY', proxyUrl],
    ['http_proxy', proxyUrl],
    ['https_proxy', proxyUrl],
    ['all_proxy', proxyUrl],
    ['NO_PROXY', noProxy],
    ['no_proxy', noProxy],
  ];
}

// ---------------------------------------------------------------------------
// Executable discovery + capability probes
// ---------------------------------------------------------------------------

function findExecutable(name, extraDirs = []) {
  if (typeof name !== 'string' || !name) return null;
  if (name.includes(path.sep) || name.includes('/')) {
    try {
      const stat = fs.statSync(name);
      if (stat.isFile() && (stat.mode & 0o111)) return name;
    } catch {
      return null;
    }
    return null;
  }
  const dirs = [
    ...extraDirs,
    ...String(process.env.PATH || '').split(path.delimiter),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && (stat.mode & 0o111)) return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

function resolveBinaries() {
  let node = null;
  try {
    node = fs.realpathSync(process.execPath);
  } catch {
    node = process.execPath || null;
  }
  if (node && !fs.existsSync(node)) node = findExecutable('node');
  return {
    python: findExecutable('python3'),
    node,
    bash: findExecutable('bash') || (fs.existsSync('/bin/bash') ? '/bin/bash' : null),
    bwrap: findExecutable('bwrap'),
    unshare: findExecutable('unshare'),
    systemdRun: findExecutable('systemd-run'),
    systemctl: findExecutable('systemctl'),
    prlimit: findExecutable('prlimit'),
    env: findExecutable('env') || '/usr/bin/env',
    docker: findExecutable('docker'),
    nsjail: findExecutable('nsjail'),
    true: findExecutable('true') || '/bin/true',
  };
}

function runProbe(binary, args, timeoutMs = 2500, env = process.env) {
  if (!binary) {
    return { ok: false, status: null, signal: null, stdout: '', stderr: '', error: 'ENOENT' };
  }
  const result = spawnSync(binary, args, {
    timeout: timeoutMs,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    windowsHide: true,
  });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    signal: result.signal || null,
    stdout,
    stderr,
    error: result.error ? (result.error.code || result.error.message || String(result.error)) : null,
  };
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/).find(Boolean) || null;
}

function probeVersion(binary, args) {
  if (!binary) return null;
  const result = runProbe(binary, args, 2500);
  return result.ok ? firstLine(result.stdout) : null;
}

let cachedCapabilities = null;

/**
 * Probe what this host can actually enforce. Cached process-wide; pass
 * {refresh:true} for a fresh probe. `docker` is opt-in because `docker info`
 * can block for seconds on a broken daemon and the script backend does not
 * depend on Docker.
 */
export function detectCapabilities({ refresh = false, docker = false, timeoutMs = 3000 } = {}) {
  if (cachedCapabilities && !refresh) return cachedCapabilities;
  const bins = resolveBinaries();

  const bwrapProbe = bins.bwrap
    ? runProbe(bins.bwrap, ['--unshare-all', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', bins.true], timeoutMs)
    : { ok: false };
  const disableUsernsProbe = bwrapProbe.ok
    ? runProbe(bins.bwrap, ['--unshare-all', '--unshare-user', '--disable-userns', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', bins.true], timeoutMs)
    : { ok: false };
  const unshareRaw = bins.unshare ? runProbe(bins.unshare, ['-n', bins.true], timeoutMs) : { ok: false };
  const unshareUserNet = bins.unshare ? runProbe(bins.unshare, ['-rn', bins.true], timeoutMs) : { ok: false };
  const systemdProbe = bins.systemdRun
    ? runProbe(
      bins.systemdRun,
      [
        '--user', '--scope', '--quiet', '--collect',
        `--unit=script-sandbox-probe-${crypto.randomBytes(4).toString('hex')}.scope`,
        '-p', 'MemoryMax=33554432', '-p', 'MemorySwapMax=0',
        bins.true,
      ],
      4000,
    )
    : { ok: false };
  const rlimitProbe = bins.prlimit
    ? runProbe(bins.prlimit, ['--cpu=1', '--fsize=1048576', '--as=67108864', '--nofile=64', '--', bins.true], timeoutMs)
    : { ok: false };
  const dockerProbe = docker && bins.docker
    ? runProbe(bins.docker, ['info', '--format', '{{.ServerVersion}}'], 2000)
    : null;

  let cgroupWritable = false;
  try {
    fs.accessSync('/sys/fs/cgroup', fs.constants.W_OK);
    cgroupWritable = true;
  } catch {
    cgroupWritable = false;
  }

  const capabilities = {
    platform: process.platform,
    arch: process.arch,
    kernel: os.release(),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    binaries: bins,
    bwrap: {
      available: bwrapProbe.ok,
      version: probeVersion(bins.bwrap, ['--version']),
      disableUserns: disableUsernsProbe.ok,
      error: bwrapProbe.ok ? null : firstLine(bwrapProbe.stderr) || bwrapProbe.error || null,
    },
    unshareNet: {
      // `unshare -rn` (new user namespace + new network namespace) is what a
      // non-root user can do here; bare `unshare -n` needs CAP_SYS_ADMIN.
      available: unshareUserNet.ok,
      rawAvailable: unshareRaw.ok,
      error: unshareUserNet.ok ? null : firstLine(unshareUserNet.stderr) || unshareUserNet.error || null,
    },
    systemdRun: {
      available: systemdProbe.ok,
      version: probeVersion(bins.systemdRun, ['--version']),
      error: systemdProbe.ok ? null : firstLine(systemdProbe.stderr) || systemdProbe.error || null,
    },
    cgroup: {
      v2: fs.existsSync('/sys/fs/cgroup/cgroup.controllers'),
      writableByUser: cgroupWritable,
    },
    rlimits: {
      prlimit: rlimitProbe.ok,
      error: rlimitProbe.ok ? null : firstLine(rlimitProbe.stderr) || rlimitProbe.error || null,
    },
    runtimes: {
      python: {
        available: Boolean(bins.python),
        binary: bins.python,
        version: probeVersion(bins.python, ['--version']),
      },
      node: {
        available: Boolean(bins.node),
        binary: bins.node,
        version: probeVersion(bins.node, ['--version']),
      },
      bash: {
        available: Boolean(bins.bash),
        binary: bins.bash,
        version: probeVersion(bins.bash, ['--version']),
      },
    },
    nsjail: { available: Boolean(bins.nsjail) },
    docker: dockerProbe
      ? {
        probed: true,
        available: dockerProbe.ok,
        serverVersion: firstLine(dockerProbe.stdout),
        error: dockerProbe.ok ? null : firstLine(dockerProbe.stderr) || dockerProbe.error || null,
      }
      : { probed: false, available: null },
    checkedAt: new Date().toISOString(),
  };
  cachedCapabilities = capabilities;
  return capabilities;
}

function resolveCapabilities(override) {
  const base = detectCapabilities();
  if (!override || typeof override !== 'object') return base;
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const baseValue = base[key];
    if (
      value && typeof value === 'object' && !Array.isArray(value)
      && baseValue && typeof baseValue === 'object' && !Array.isArray(baseValue)
    ) {
      merged[key] = { ...baseValue, ...value };
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function normalizeLimits(raw) {
  const limits = raw && typeof raw === 'object' ? raw : {};
  const defaults = DEFAULT_LIMITS;
  return {
    timeoutMs: clampInt(limits.timeoutMs, 100, defaults.maxTimeoutMs, defaults.timeoutMs),
    maxTimeoutMs: defaults.maxTimeoutMs,
    memoryMb: clampInt(limits.memoryMb, 32, defaults.maxMemoryMb, defaults.memoryMb),
    maxMemoryMb: defaults.maxMemoryMb,
    cpuQuotaPercent: clampInt(limits.cpuQuotaPercent, 5, defaults.maxCpuQuotaPercent, defaults.cpuQuotaPercent),
    maxCpuQuotaPercent: defaults.maxCpuQuotaPercent,
    tasksMax: clampInt(limits.tasksMax, 8, defaults.maxTasksMax, defaults.tasksMax),
    maxTasksMax: defaults.maxTasksMax,
    maxFileSizeMb: clampInt(limits.maxFileSizeMb, 1, defaults.maxFileSizeMaxMb, defaults.maxFileSizeMb),
    maxFileSizeMaxMb: defaults.maxFileSizeMaxMb,
    maxOutputBytes: clampInt(limits.maxOutputBytes, 256, defaults.maxOutputBytesLimit, defaults.maxOutputBytes),
    maxOutputBytesLimit: defaults.maxOutputBytesLimit,
    maxCodeBytes: clampInt(limits.maxCodeBytes, 1024, defaults.maxCodeBytesLimit, defaults.maxCodeBytes),
    maxCodeBytesLimit: defaults.maxCodeBytesLimit,
  };
}

// ---------------------------------------------------------------------------
// Workspace + audit file validation
// ---------------------------------------------------------------------------

function assertWorkspace(workspace, workspaceRoot) {
  if (typeof workspace !== 'string' || !workspace || workspace.includes('\0')) {
    throw codeError('INVALID_WORKSPACE', 'workspace 必须是非空绝对路径');
  }
  const absolute = path.resolve(workspace);
  let lstat = null;
  try {
    lstat = fs.lstatSync(absolute);
  } catch {
    throw codeError('WORKSPACE_NOT_FOUND', `workspace 不存在: ${absolute}`);
  }
  if (lstat.isSymbolicLink()) throw codeError('WORKSPACE_SYMLINK', 'workspace 不能是符号链接');
  let real;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    throw codeError('WORKSPACE_NOT_FOUND', `workspace 无法解析: ${absolute}`);
  }
  if (!fs.statSync(real).isDirectory()) throw codeError('WORKSPACE_NOT_DIRECTORY', 'workspace 必须是目录');
  if (workspaceRoot) {
    let rootReal;
    try {
      rootReal = fs.realpathSync(path.resolve(workspaceRoot));
    } catch {
      throw codeError('WORKSPACE_ROOT_NOT_FOUND', `workspaceRoot 不存在: ${workspaceRoot}`);
    }
    const relative = path.relative(rootReal, real);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw codeError('WORKSPACE_OUT_OF_ROOT', 'workspace 必须严格位于 workspaceRoot 之内');
    }
  }
  const parts = real.split(path.sep).filter(Boolean);
  if (real === '/' || parts.length < 2) throw codeError('WORKSPACE_TOO_BROAD', '拒绝把根目录或顶层目录作为 workspace');
  if (!workspaceRoot && /^\/home\/[^/]+$/.test(real)) {
    throw codeError('WORKSPACE_TOO_BROAD', '拒绝把整个用户 home 作为 workspace；请传 workspaceRoot 或更深的目录');
  }
  if (!workspaceRoot && HIDDEN_ROOTS.includes(real)) {
    throw codeError('WORKSPACE_TOO_BROAD', '拒绝把系统目录作为 workspace');
  }
  return real;
}

function prepareAuditFile(auditFile, workspace) {
  const absolute = path.resolve(String(auditFile));
  try {
    fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw codeError('AUDIT_FILE_UNAVAILABLE', `无法创建审计目录: ${error.message}`);
  }
  let lstat = null;
  try {
    lstat = fs.lstatSync(absolute);
  } catch {
    // not created yet
  }
  if (lstat && lstat.isSymbolicLink()) throw codeError('AUDIT_FILE_SYMLINK', '审计文件不能是符号链接');
  const realDir = fs.realpathSync(path.dirname(absolute));
  const realFile = path.join(realDir, path.basename(absolute));
  const relative = path.relative(workspace, realFile);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw codeError('AUDIT_FILE_IN_WORKSPACE', '审计文件必须放在 workspace 之外，防止脚本篡改');
  }
  return realFile;
}

// ---------------------------------------------------------------------------
// Sandbox object
// ---------------------------------------------------------------------------

/**
 * Create a per-conversation script sandbox (metadata only; no process is
 * started). Callers should create one lazily per (tenant, user, conversation)
 * and reuse it; see ScriptSandboxRegistry.
 *
 * @param {object} options
 * @param {string} options.workspace Absolute conversation workspace directory.
 * @param {string} [options.workspaceRoot] If set, workspace must be inside it.
 * @param {string} [options.tenantId]
 * @param {string} [options.userId]
 * @param {string} [options.conversationId]
 * @param {string} [options.subagentId] Attribution only; never part of the key.
 * @param {object} [options.limits] Partial DEFAULT_LIMITS override.
 * @param {boolean} [options.allowNetwork=true] Admin switch; false hard-denies
 *   every network mode except false (no egress).
 * @param {(req:object)=>Promise<'deny'|'once'|'always'|object>} [options.authorizeNetwork]
 *   Called for full egress (`network:true`) and, in allowlist mode, for a
 *   non-allowlisted public host encountered by the egress proxy.
 * @param {boolean} [options.allowUnsafeNoIsolation=false] Explicit opt-in for
 *   hosts without bwrap; fail closed by default.
 * @param {string} [options.auditFile] JSONL audit path outside the workspace.
 * @param {(entry:object)=>void} [options.onAudit]
 * @param {object} [options.capabilities] Test override for detectCapabilities().
 */
export function createScriptSandbox(options = {}) {
  if (!options || typeof options !== 'object') throw codeError('INVALID_OPTIONS', 'options 必须是对象');
  const capabilities = resolveCapabilities(options.capabilities);
  const limits = normalizeLimits(options.limits);
  const workspace = assertWorkspace(options.workspace, options.workspaceRoot);
  const auditFile = options.auditFile ? prepareAuditFile(options.auditFile, workspace) : null;
  const now = Date.now();

  const sandbox = {
    id: `ss_${crypto.randomBytes(8).toString('hex')}`,
    tenantId: String(options.tenantId || 'default').slice(0, 200),
    userId: String(options.userId || 'default').slice(0, 200),
    conversationId: String(options.conversationId || '').slice(0, 200),
    subagentId: typeof options.subagentId === 'string' && options.subagentId ? options.subagentId.slice(0, 120) : null,
    workspace,
    limits,
    allowNetwork: options.allowNetwork !== false,
    authorizeNetwork: typeof options.authorizeNetwork === 'function' ? options.authorizeNetwork : null,
    allowUnsafeNoIsolation: options.allowUnsafeNoIsolation === true,
    capabilities,
    auditFile,
    onAudit: typeof options.onAudit === 'function' ? options.onAudit : null,
    auditPreviewChars: clampInt(options.auditPreviewChars, 0, 1000, 200),
    maxAuditEntries: clampInt(options.maxAuditEntries, 10, 5000, 500),
    idleTtlMs: clampInt(options.idleTtlMs, 1000, 24 * 60 * 60 * 1000, DEFAULT_IDLE_TTL_MS),
    createdAtMs: now,
    lastUsedAtMs: now,
    networkGrant: 'none',
    // Hosts approved with "always" while in allowlist mode. Deliberately
    // separate from networkGrant: approving one host must never silently
    // grant full egress for network:true.
    networkHostGrants: new Set(),
    destroyed: false,
    runCount: 0,
    audit: [],
  };

  // v80-hashid: trace id for this script sandbox (parent = conversation).
  try {
    const traceService = options.trace || getDefaultTrace();
    sandbox.traceId = traceService.scriptSandboxTraceId(
      { tenantId: sandbox.tenantId, userId: sandbox.userId, conversationId: sandbox.conversationId },
      sandbox.id,
      { meta: { sandboxId: sandbox.id, ...(sandbox.subagentId ? { subagentId: sandbox.subagentId } : {}) } },
    );
  } catch {
    sandbox.traceId = null;
  }

  sandbox.touch = () => {
    sandbox.lastUsedAtMs = Date.now();
    return sandbox.lastUsedAtMs;
  };
  sandbox.isExpired = (at = Date.now()) => sandbox.destroyed || (at - sandbox.lastUsedAtMs) > sandbox.idleTtlMs;
  sandbox.destroy = () => {
    sandbox.destroyed = true;
    sandbox.networkGrant = 'none';
    sandbox.networkHostGrants.clear();
    sandbox.destroyedAtMs = Date.now();
    return sandbox.id;
  };
  sandbox.describe = () => ({
    id: sandbox.id,
    // v80-hashid: traceable script sandbox id (generic + kind-specific).
    traceId: sandbox.traceId || null,
    sandboxTraceId: sandbox.traceId || null,
    scriptSandboxTraceId: sandbox.traceId || null,
    tenantId: sandbox.tenantId,
    userId: sandbox.userId,
    conversationId: sandbox.conversationId,
    subagentId: sandbox.subagentId,
    workspace: sandbox.workspace,
    limits: { ...sandbox.limits },
    allowNetwork: sandbox.allowNetwork,
    networkGrant: sandbox.networkGrant,
    networkHostGrants: [...sandbox.networkHostGrants],
    runCount: sandbox.runCount,
    createdAt: new Date(sandbox.createdAtMs).toISOString(),
    lastUsedAt: new Date(sandbox.lastUsedAtMs).toISOString(),
    idleTtlMs: sandbox.idleTtlMs,
    destroyed: sandbox.destroyed,
    capabilities: {
      bwrap: sandbox.capabilities.bwrap?.available === true,
      unshareNet: sandbox.capabilities.unshareNet?.available === true,
      systemdRun: sandbox.capabilities.systemdRun?.available === true,
      prlimit: sandbox.capabilities.rlimits?.prlimit === true,
    },
  });
  sandbox.runScript = (request = {}) => runScript(sandbox, request);
  return sandbox;
}

// ---------------------------------------------------------------------------
// Command construction
// ---------------------------------------------------------------------------

function hiddenRuntimeRoots(capabilities) {
  const roots = [];
  for (const key of ['node', 'python', 'bash']) {
    const binary = capabilities.runtimes?.[key]?.binary || capabilities.binaries?.[key];
    if (!binary) continue;
    let real = binary;
    try {
      real = fs.realpathSync(binary);
    } catch {
      // keep the unresolved path
    }
    if (!HIDDEN_ROOTS.some((dir) => real === dir || real.startsWith(`${dir}/`))) continue;
    const root = path.dirname(path.dirname(real));
    if (!root || root === '/' || root === real) continue;
    // Never re-expose a whole user home; only a runtime prefix below it.
    if (root === '/home' || root === '/root' || /^\/home\/[^/]+$/.test(root)) continue;
    if (!roots.includes(root)) roots.push(root);
  }
  return roots;
}

function normalizeNetworkMode(value) {
  if (value === undefined || value === null || value === false) return 'none';
  if (value === true) return 'full';
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'allowlist' || text === 'allowlisted' || text === 'allowlist-only' || text === 'allowlist_only') return 'allowlist';
    if (text === 'full' || text === 'all' || text === 'egress' || text === 'true') return 'full';
    if (text === 'none' || text === 'false' || text === 'off' || text === 'no' || text === '') return 'none';
  }
  return null;
}

function buildBwrapArgs({ capabilities, workspace, networkMode, egress, inner }) {
  const args = ['--unshare-all'];
  if (capabilities.bwrap?.disableUserns) args.push('--unshare-user', '--disable-userns');
  // v81 (F-2): never --share-net. Both allowlist and full egress stay in the
  // sandbox network namespace and reach the internet only via the egress
  // proxy (Unix socket mounted read-only + in-sandbox relay).
  // Do not leak the host hostname through UTS or /proc/sys/kernel/hostname.
  args.push('--hostname', 'script-sandbox');
  args.push(
    '--die-with-parent',
    '--new-session',
    '--cap-drop', 'ALL',
    '--clearenv',
    '--ro-bind', '/', '/',
  );
  for (const dir of HIDDEN_ROOTS) args.push('--tmpfs', dir);
  // If the gateway's own node/python lives below a hidden root (nvm, pyenv),
  // bind only its runtime prefix back read-only so the script can start.
  for (const root of hiddenRuntimeRoots(capabilities)) {
    try {
      if (fs.existsSync(root)) args.push('--ro-bind', root, root);
    } catch {
      // runtime unavailable inside the sandbox; the run will fail clearly
    }
  }
  for (const entry of CURATED_ETC) {
    try {
      if (fs.existsSync(entry)) args.push('--ro-bind', entry, entry);
    } catch {
      // a missing /etc entry only removes a convenience, never isolation
    }
  }
  // Proxied egress (allowlist and full): the sandbox stays in its own network
  // namespace (only loopback). A Unix socket to the host egress proxy is
  // mounted read-only; the in-sandbox relay forwards 127.0.0.1:EGRESS_RELAY_PORT
  // to that socket.
  if (egress) args.push('--ro-bind', egress.dir, egress.mountPoint);
  args.push('--proc', '/proc', '--dev', '/dev');
  args.push('--bind', workspace, workspace, '--chdir', workspace);
  for (const [key, value] of SCRIPT_ENV) args.push('--setenv', key, value);
  if (egress) {
    for (const [key, value] of egressEnv(egress, networkMode)) args.push('--setenv', key, value);
  }
  args.push('--', ...inner);
  return args;
}

function wrapWithRlimits(commandArgs, { usePrlimit, binaries, applyAs, memoryBytes, fsizeBytes, cpuSeconds }) {
  if (usePrlimit) {
    const args = [
      binaries.prlimit,
      `--fsize=${fsizeBytes}`,
      `--cpu=${cpuSeconds}`,
      '--nofile=256',
      '--core=0',
    ];
    if (applyAs) args.push(`--as=${memoryBytes}`);
    args.push('--', ...commandArgs);
    return args;
  }
  if (binaries.bash) {
    // Fallback when util-linux prlimit is missing. Bash's ulimit -f is in
    // 1024-byte blocks and ulimit -v in KiB.
    const fsizeBlocks = Math.max(1, Math.floor(fsizeBytes / 1024));
    const asKiB = Math.max(1024, Math.floor(memoryBytes / 1024));
    let script = `ulimit -f ${fsizeBlocks}; ulimit -t ${cpuSeconds}; ulimit -n 256; ulimit -c 0;`;
    if (applyAs) script += ` ulimit -v ${asKiB};`;
    script += ' exec "$@"';
    return [binaries.bash, '-c', script, 'sh', ...commandArgs];
  }
  return commandArgs;
}

function buildCommand({ sandbox, languageKey, networkMode, egress, timeoutMs, memoryMb, cpuQuotaPercent, tasksMax, maxFileSizeMb, unit }) {
  const capabilities = sandbox.capabilities;
  const binaries = capabilities.binaries || {};
  const bwrapAvailable = capabilities.bwrap?.available === true && Boolean(binaries.bwrap);
  const unshareNetAvailable = capabilities.unshareNet?.available === true && Boolean(binaries.unshare);
  const useSystemd = capabilities.systemdRun?.available === true && Boolean(binaries.systemdRun);
  const usePrlimit = capabilities.rlimits?.prlimit === true && Boolean(binaries.prlimit);
  const unsafeAllowed = sandbox.allowUnsafeNoIsolation === true;

  if (!bwrapAvailable && !unsafeAllowed) {
    throw codeError('NO_FILESYSTEM_ISOLATION', 'bwrap 不可用，拒绝在无文件系统隔离的宿主机上执行脚本（可显式 allowUnsafeNoIsolation 降级）');
  }
  if (networkMode === 'allowlist' && !bwrapAvailable) {
    throw codeError('ALLOWLIST_REQUIRES_BWRAP', '网络白名单模式依赖 bwrap 的文件系统/网络隔离，拒绝降级到可绕过代理的宿主机网络');
  }
  if (networkMode === 'full' && !bwrapAvailable) {
    // v81 (F-2): full egress now goes through the egress proxy inside a fresh
    // network namespace. Without bwrap the proxy is only advisory (HTTP_PROXY
    // env), so fail closed instead of exposing host networking.
    throw codeError('EGRESS_REQUIRES_BWRAP', '完整出网模式依赖 bwrap 的文件系统/网络隔离，拒绝降级到可绕过代理的宿主机网络');
  }
  if (networkMode === 'none' && !bwrapAvailable && !unshareNetAvailable) {
    throw codeError('NO_NETWORK_ISOLATION', '无法创建网络命名空间，拒绝执行默认禁网的脚本');
  }
  const proxiedEgress = networkMode === 'allowlist' || networkMode === 'full';
  if (proxiedEgress && !egress) {
    throw codeError('EGRESS_NOT_CONFIGURED', '代理出网模式缺少 egress 代理配置');
  }
  const runtime = capabilities.runtimes?.[languageKey];
  const runtimeBinary = runtime?.binary || binaries[languageKey];
  if (!runtimeBinary || !fs.existsSync(runtimeBinary)) {
    throw codeError('LANGUAGE_UNAVAILABLE', `运行时不可用: ${languageKey}`);
  }

  const memoryBytes = memoryMb * 1024 * 1024;
  const fsizeBytes = maxFileSizeMb * 1024 * 1024;
  const cpuSeconds = Math.max(1, Math.ceil(timeoutMs / 1000) + 1);
  const cgroupMemory = useSystemd;
  const applyAs = !cgroupMemory && languageKey !== 'node';

  let inner = [runtimeBinary, ...LANGUAGE_DEFS[languageKey].args];
  if (languageKey === 'node' && !cgroupMemory) {
    // No cgroup: V8's RLIMIT_AS is unusable, so bound the old-space heap.
    inner.splice(1, 0, `--max-old-space-size=${Math.max(16, memoryMb - 64)}`);
  }
  if (proxiedEgress) {
    // Start a tiny TCP->Unix relay inside the sandbox netns, then exec the
    // real runtime with the same stdin. The relay is a background child of
    // the PID namespace and disappears with it. Used by both allowlist and
    // full egress (v81).
    const relayScript = `${egress.mountPoint}/${egress.relayName}`;
    const relaySocket = `${egress.mountPoint}/${egress.socketName}`;
    const nodeBinary = binaries.node || capabilities.runtimes?.node?.binary;
    if (!nodeBinary || !fs.existsSync(nodeBinary) || !binaries.bash) {
      throw codeError(
        networkMode === 'full' ? 'EGRESS_RELAY_UNAVAILABLE' : 'ALLOWLIST_RELAY_UNAVAILABLE',
        '代理出网模式需要 node 与 bash 来启动沙盒内 relay',
      );
    }
    inner = [
      binaries.bash,
      '-c',
      'node_bin="$1"; shift; "$node_bin" "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & i=0; while [ "$i" -lt 200 ]; do if (echo > /dev/tcp/127.0.0.1/"$3") 2>/dev/null; then break; fi; i=$((i+1)); sleep 0.01; done; shift 4; exec "$@"',
      'sh',
      nodeBinary,
      relayScript,
      relaySocket,
      String(egress.port),
      '127.0.0.1',
      ...inner,
    ];
  }

  let commandArgs;
  if (bwrapAvailable) {
    const bwrapArgs = buildBwrapArgs({ capabilities, workspace: sandbox.workspace, networkMode, egress, inner });
    commandArgs = [binaries.bwrap, ...bwrapArgs];
  } else {
    // Unsafe fallback: no filesystem isolation. Network is still put in a
    // fresh netns when possible and the request did not ask for egress.
    const envArgs = [
      binaries.env || '/usr/bin/env',
      '-i',
      ...SCRIPT_ENV.map(([key, value]) => `${key}=${value}`),
      ...inner,
    ];
    commandArgs = envArgs;
    if (networkMode === 'none' && unshareNetAvailable) commandArgs = [binaries.unshare, '-rn', ...envArgs];
  }

  commandArgs = wrapWithRlimits(commandArgs, {
    usePrlimit,
    binaries,
    applyAs,
    memoryBytes,
    fsizeBytes,
    cpuSeconds,
  });

  let command;
  let args;
  if (useSystemd) {
    const systemdArgs = [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      `--unit=${unit}`,
      '-p', `MemoryMax=${memoryBytes}`,
      '-p', 'MemorySwapMax=0',
      '-p', `CPUQuota=${cpuQuotaPercent}%`,
      '-p', `TasksMax=${tasksMax}`,
      '--',
      ...commandArgs,
    ];
    command = binaries.systemdRun;
    args = systemdArgs;
  } else {
    command = commandArgs[0];
    args = commandArgs.slice(1);
  }

  const networkIsolated = networkMode === 'none' && (bwrapAvailable || unshareNetAvailable);
  const isolation = {
    filesystem: bwrapAvailable ? 'bwrap' : 'host',
    network: networkMode === 'full'
      ? 'egress-allowed'
      : (networkMode === 'allowlist'
        ? 'egress-allowlist'
        : (networkIsolated ? 'namespace-isolated' : 'host')),
    egressProxy: proxiedEgress,
    systemdScope: useSystemd,
    memory: useSystemd ? 'cgroup-v2' : (languageKey === 'node' ? 'v8-heap' : 'rlimit-as'),
    cpu: useSystemd ? 'cgroup-v2+rlimit' : 'rlimit',
    processes: useSystemd ? 'cgroup-v2-tasksmax' : 'none',
    fileSize: usePrlimit ? 'rlimit' : (binaries.bash ? 'rlimit' : 'none'),
    unsafe: !bwrapAvailable,
  };

  return {
    command,
    args,
    useSystemd,
    cgroupMemory,
    bwrapAvailable,
    networkMode,
    networkIsolated,
    unsafe: !bwrapAvailable,
    isolation,
    spawnEnv: useSystemd
      ? systemdSpawnEnv()
      : { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8' },
  };
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

async function recordAudit(sandbox, entry) {
  sandbox.audit.push(entry);
  while (sandbox.audit.length > sandbox.maxAuditEntries) sandbox.audit.shift();
  if (sandbox.onAudit) {
    try {
      sandbox.onAudit(entry);
    } catch {
      // an audit listener must never break a run
    }
  }
  if (sandbox.auditFile) {
    try {
      await fsp.appendFile(sandbox.auditFile, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      return error?.code || error?.message || 'AUDIT_WRITE_FAILED';
    }
  }
  return null;
}

function failureResult(sandbox, error, message, extra = {}) {
  return {
    ok: false,
    error,
    message,
    sandboxId: sandbox?.id || null,
    sandboxTraceId: sandbox?.traceId || null,
    scriptSandboxTraceId: sandbox?.traceId || null,
    exitCode: null,
    signal: null,
    timedOut: false,
    outputLimitExceeded: false,
    failureKind: null,
    stdout: '',
    stderr: '',
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

/**
 * Run a snippet inside a sandbox created by createScriptSandbox().
 *
 * @param {object} sandbox
 * @param {object} request
 * @param {string} request.code Source code (or request.command as an alias).
 * @param {'python'|'node'|'bash'} [request.language='python']
 * @param {number} [request.timeoutMs]
 * @param {number} [request.memoryMb]
 * @param {false|'allowlist'|true} [request.network=false] false = no egress
 *   (default); 'allowlist' = only allowlisted hosts, no approval, other public
 *   hosts go through authorizeNetwork; true = full egress, requires approval
 *   unless the sandbox has an in-memory "always" grant.
 * @param {string} [request.subagentId] Audit attribution only.
 * @returns {Promise<object>} { ok, exitCode, signal, stdout, stderr, timedOut,
 *   outputLimitExceeded, failureKind, network, isolation, durationMs, ... }
 */
export async function runScript(sandbox, request = {}) {
  if (!sandbox || typeof sandbox !== 'object' || !sandbox.limits || !sandbox.workspace || !sandbox.capabilities) {
    return failureResult(sandbox, 'INVALID_SANDBOX', 'runScript(sandbox, request) 需要 createScriptSandbox() 返回的沙盒');
  }
  if (sandbox.destroyed) return failureResult(sandbox, 'SANDBOX_DESTROYED', '脚本沙盒已销毁');
  if (!request || typeof request !== 'object') request = {};

  const runId = `ssrun_${crypto.randomBytes(8).toString('hex')}`;
  const unit = `script-sandbox-${crypto.randomBytes(8).toString('hex')}.scope`;
  const startedAtMs = Date.now();
  const languageKey = normalizeLanguage(request.language || 'python');
  if (!languageKey) {
    return failureResult(sandbox, 'UNSUPPORTED_LANGUAGE', `不支持的语言: ${request.language}`, { runId });
  }
  const code = typeof request.code === 'string'
    ? request.code
    : (typeof request.command === 'string' ? request.command : '');
  if (!code) return failureResult(sandbox, 'EMPTY_CODE', 'code 不能为空', { runId });
  const codeBytes = Buffer.byteLength(code, 'utf8');
  if (codeBytes > sandbox.limits.maxCodeBytes) {
    return failureResult(sandbox, 'CODE_TOO_LARGE', `代码超过 ${sandbox.limits.maxCodeBytes} 字节`, { runId });
  }

  // v78 (P1-1): a per-run request may lower a resource limit, never raise it
  // above the sandbox's creation-time policy. The policy value was itself
  // clamped to the global hard cap by normalizeLimits(); take the smaller of
  // the two so a hand-built sandbox object cannot exceed the global cap either.
  const timeoutMs = clampInt(
    request.timeoutMs,
    100,
    Math.min(sandbox.limits.timeoutMs, sandbox.limits.maxTimeoutMs),
    sandbox.limits.timeoutMs,
  );
  const memoryMb = clampInt(
    request.memoryMb,
    32,
    Math.min(sandbox.limits.memoryMb, sandbox.limits.maxMemoryMb),
    sandbox.limits.memoryMb,
  );
  const cpuQuotaPercent = clampInt(
    request.cpuQuotaPercent,
    5,
    Math.min(sandbox.limits.cpuQuotaPercent, sandbox.limits.maxCpuQuotaPercent),
    sandbox.limits.cpuQuotaPercent,
  );
  const tasksMax = clampInt(
    request.tasksMax,
    8,
    Math.min(sandbox.limits.tasksMax, sandbox.limits.maxTasksMax),
    sandbox.limits.tasksMax,
  );
  const maxFileSizeMb = clampInt(
    request.maxFileSizeMb,
    1,
    Math.min(sandbox.limits.maxFileSizeMb, sandbox.limits.maxFileSizeMaxMb),
    sandbox.limits.maxFileSizeMb,
  );
  const maxOutputBytes = clampInt(
    request.maxOutputBytes,
    256,
    Math.min(sandbox.limits.maxOutputBytes, sandbox.limits.maxOutputBytesLimit),
    sandbox.limits.maxOutputBytes,
  );
  const networkMode = normalizeNetworkMode(request.network);
  if (!networkMode) {
    return failureResult(sandbox, 'INVALID_NETWORK_MODE', `不支持的网络模式: ${String(request.network)}`, { runId });
  }
  const subagentId = request.subagentId
    ? String(request.subagentId).slice(0, 120)
    : (sandbox.subagentId || null);
  const codeSha256 = sha256(code);
  const codePreview = sandbox.auditPreviewChars > 0 ? code.slice(0, sandbox.auditPreviewChars) : '';
  const networkInfo = {
    requested: networkMode !== 'none',
    mode: networkMode,
    granted: false,
    scope: 'none',
    requests: [],
  };

  const auditBase = {
    at: new Date(startedAtMs).toISOString(),
    event: 'script.run',
    sandboxId: sandbox.id,
    // v80-hashid: trace ids in every audit entry (sandbox + failed-run path).
    sandboxTraceId: sandbox.traceId || null,
    scriptSandboxTraceId: sandbox.traceId || null,
    tenantId: sandbox.tenantId,
    userId: sandbox.userId,
    conversationId: sandbox.conversationId,
    subagentId,
    runId,
    language: languageKey,
    workspace: sandbox.workspace,
    network: networkInfo,
    codeSha256,
    codeBytes,
    ...(codePreview ? { codePreview } : {}),
    timeoutMs,
    memoryMb,
    cpuQuotaPercent,
    tasksMax,
    maxFileSizeMb,
    maxOutputBytes,
  };

  const auditAndFail = async (errorCode, message, extra = {}) => {
    const entry = {
      ...auditBase,
      ok: false,
      error: errorCode,
      message,
      durationMs: Date.now() - startedAtMs,
      stdoutBytes: 0,
      stderrBytes: 0,
      ...extra,
    };
    const auditError = await recordAudit(sandbox, entry);
    return failureResult(sandbox, errorCode, message, {
      runId,
      network: networkInfo,
      ...(auditError ? { auditError } : {}),
      ...extra,
    });
  };

  // Sandbox approval already happened when the sandbox object was created.
  // Network is a second, independent gate:
  //   none      -> no egress, no approval
  //   allowlist -> allowlisted hosts need no approval; the proxy asks
  //                authorizeNetwork per non-allowlisted public host
  //   full      -> public-internet egress through the same egress proxy
  //                (loopback/private/metadata denied), one upfront approval
  if (networkMode !== 'none' && !sandbox.allowNetwork) {
    networkInfo.scope = 'deny';
    return auditAndFail('NETWORK_DISABLED', '该沙盒被策略禁止联网');
  }
  if (networkMode === 'full') {
    if (sandbox.networkGrant === 'always') {
      networkInfo.scope = 'always';
    } else if (sandbox.authorizeNetwork) {
      let decision = 'deny';
      try {
        decision = normalizeNetworkDecision(await sandbox.authorizeNetwork({
          runId,
          sandboxId: sandbox.id,
          tenantId: sandbox.tenantId,
          userId: sandbox.userId,
          conversationId: sandbox.conversationId,
          subagentId,
          language: languageKey,
          codeSha256,
          codePreview,
          codeBytes,
          timeoutMs,
          memoryMb,
          workspace: sandbox.workspace,
          networkMode: 'full',
          scope: 'all',
        }));
      } catch {
        networkInfo.scope = 'deny';
        return auditAndFail('NETWORK_APPROVAL_FAILED', '联网审批失败，按拒绝处理');
      }
      networkInfo.scope = decision;
      if (decision === 'always') sandbox.networkGrant = 'always';
      if (decision === 'deny') {
        return auditAndFail('NETWORK_DENIED', '用户拒绝了本次脚本联网申请');
      }
    } else {
      networkInfo.scope = 'deny';
      return auditAndFail('NETWORK_APPROVAL_REQUIRED', '联网需要单独审批：未提供 authorizeNetwork 回调');
    }
    networkInfo.granted = true;
  } else if (networkMode === 'allowlist') {
    networkInfo.granted = true;
    networkInfo.scope = 'allowlist';
  }

  let egress = null;
  let proxy = null;
  let built;
  const runState = { settled: false };
  try {
    const proxiedEgress = networkMode === 'allowlist' || networkMode === 'full';
    if (proxiedEgress) egress = prepareEgressDir();
    built = buildCommand({
      sandbox,
      languageKey,
      networkMode,
      egress,
      timeoutMs,
      memoryMb,
      cpuQuotaPercent,
      tasksMax,
      maxFileSizeMb,
      unit,
    });
    if (networkMode === 'allowlist' || networkMode === 'full') {
      proxy = await createEgressProxy({
        listen: { path: egress.hostSocketPath },
        // v81 (F-2): full egress runs through the same egress proxy, allowing
        // any public target while rejecting loopback/private/link-local/
        // metadata (including private DNS answers). No authorize hook is
        // passed in full mode, so a host can never obtain per-host approval
        // or inherit allowlist host grants.
        ...(networkMode === 'full'
          ? {
              classifyHost: (host) => classifyFullNetworkRequest(host),
              resolveHost: resolveFullPublicAddresses,
            }
          : {}),
        ...(networkMode === 'allowlist'
          ? {
              authorize: async (ask) => {
                if (runState.settled) return 'deny';
                if (sandbox.networkHostGrants?.has(ask.host)) return 'always';
                if (!sandbox.authorizeNetwork) return 'deny';
                let decision = 'deny';
                try {
                  decision = normalizeNetworkDecision(await sandbox.authorizeNetwork({
                    runId,
                    sandboxId: sandbox.id,
                    tenantId: sandbox.tenantId,
                    userId: sandbox.userId,
                    conversationId: sandbox.conversationId,
                    subagentId,
                    language: languageKey,
                    codeSha256,
                    codePreview,
                    codeBytes,
                    timeoutMs,
                    memoryMb,
                    workspace: sandbox.workspace,
                    networkMode: 'allowlist',
                    scope: 'host',
                    host: ask.host,
                    port: ask.port,
                    scheme: ask.scheme,
                  }));
                } catch {
                  decision = 'deny';
                }
                // A late approval after the run has already settled must not
                // mutate the sandbox's host grants.
                if (runState.settled) return 'deny';
                if (decision === 'always') sandbox.networkHostGrants?.add(ask.host);
                return decision;
              },
            }
          : {}),
        onDecision: (event) => {
          if (runState.settled) return;
          if (networkInfo.requests.length >= 200) return;
          networkInfo.requests.push({
            host: event.host,
            port: event.port,
            scheme: event.scheme,
            classification: event.classification,
            allowed: event.allowed,
            decidedBy: event.decidedBy,
            ...(event.decision ? { decision: event.decision } : {}),
          });
        },
      });
    }
  } catch (error) {
    await cleanupEgress(egress, proxy);
    const errorCode = error?.code || 'BUILD_FAILED';
    return auditAndFail(errorCode, error?.message || String(error), { isolation: null });
  }

  sandbox.touch();
  sandbox.runCount += 1;

  return await new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let outputLimitExceeded = false;
    let killRequested = false;
    let timer = null;
    let forceTimer = null;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let child = null;

    const stopUnit = () => {
      if (!built.useSystemd || !sandbox.capabilities.binaries?.systemctl) return;
      try {
        const stopper = spawn(
          sandbox.capabilities.binaries.systemctl,
          ['--user', 'stop', unit],
          { detached: true, stdio: 'ignore', env: process.env, windowsHide: true },
        );
        stopper.on('error', () => {});
        stopper.unref();
      } catch {
        // best effort; the process-group kill below is authoritative
      }
    };

    const killTree = () => {
      if (killRequested) return;
      killRequested = true;
      stopUnit();
      if (!child) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // fall through to the direct kill
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    };

    const finalize = async ({ exitCode = null, signal = null, spawnError = null, forced = false } = {}) => {
      if (settled) return;
      settled = true;
      runState.settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      const durationMs = Date.now() - startedAtMs;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      let failureKind = null;
      if (spawnError) failureKind = 'spawn';
      else if (timedOut) failureKind = 'timeout';
      else if (outputLimitExceeded) failureKind = 'output_limit';
      else if (exitCode !== 0 || signal) {
        // With a cgroup MemoryMax, OOM kills the process; systemd-run can
        // surface that as 137/143. Timeout/output kills are handled above, so
        // treat these codes as a likely memory kill. (Heuristic, not a
        // security decision.)
        const likelyMemory = built.cgroupMemory
          && (exitCode === 137 || exitCode === 143 || signal === 'SIGKILL' || signal === 'SIGTERM');
        failureKind = likelyMemory ? 'memory' : 'exit';
      }
      let errorCode = null;
      let message = null;
      if (spawnError) {
        errorCode = 'SPAWN_FAILED';
        message = `启动沙盒进程失败: ${spawnError}`;
      } else if (failureKind === 'timeout') {
        errorCode = 'TIMEOUT';
        message = `脚本超过 ${timeoutMs}ms，已终止`;
      } else if (failureKind === 'output_limit') {
        errorCode = 'OUTPUT_LIMIT';
        message = `输出超过 ${maxOutputBytes} 字节上限，已终止`;
      } else if (failureKind === 'memory') {
        errorCode = 'MEMORY_LIMIT';
        message = `疑似超过 ${memoryMb}MB 内存上限，已被终止`;
      } else if (failureKind === 'exit') {
        errorCode = 'NONZERO_EXIT';
        message = `脚本退出码 ${exitCode}${signal ? `，信号 ${signal}` : ''}`;
      }
      const ok = failureKind === null && exitCode === 0 && !signal && !timedOut && !outputLimitExceeded;
      const auditEntry = {
        ...auditBase,
        ok,
        error: errorCode,
        exitCode,
        signal,
        timedOut,
        outputLimitExceeded,
        failureKind,
        durationMs,
        stdoutBytes,
        stderrBytes,
        stdoutTruncated,
        stderrTruncated,
        isolation: built.isolation,
        unit,
        ...(forced ? { forced: true } : {}),
      };
      // Close the per-run proxy and remove its socket/relay directory before
      // the caller observes the result.
      await cleanupEgress(egress, proxy);
      const auditError = await recordAudit(sandbox, auditEntry);
      sandbox.lastUsedAtMs = Date.now();
      resolve({
        ok,
        error: errorCode,
        message,
        runId,
        sandboxId: sandbox.id,
        sandboxTraceId: sandbox.traceId || null,
        scriptSandboxTraceId: sandbox.traceId || null,
        language: languageKey,
        exitCode,
        signal,
        timedOut,
        outputLimitExceeded,
        failureKind,
        memoryLimitLikely: failureKind === 'memory',
        stdout,
        stderr,
        stdoutBytes,
        stderrBytes,
        stdoutTruncated,
        stderrTruncated,
        durationMs,
        network: networkInfo,
        isolation: built.isolation,
        unit,
        limits: {
          timeoutMs,
          memoryMb,
          cpuQuotaPercent,
          tasksMax,
          maxFileSizeMb,
          maxOutputBytes,
        },
        ...(auditError ? { auditError } : {}),
      });
    };

    try {
      child = spawn(built.command, built.args, {
        cwd: sandbox.workspace,
        env: built.spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      void finalize({ spawnError: error?.code || error?.message || String(error) });
      return;
    }

    child.on('error', (error) => {
      void finalize({ spawnError: error?.code || error?.message || String(error) });
    });
    child.on('close', (exitCode, signal) => {
      void finalize({ exitCode, signal });
    });

    const capture = (stream, chunks, isStdout) => {
      stream.on('data', (chunk) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        const observed = isStdout ? stdoutBytes : stderrBytes;
        const remaining = Math.max(0, maxOutputBytes - observed);
        if (remaining > 0) {
          chunks.push(buffer.length <= remaining ? buffer : buffer.subarray(0, remaining));
        }
        if (isStdout) {
          stdoutBytes += buffer.length;
          if (stdoutBytes > maxOutputBytes) stdoutTruncated = true;
        } else {
          stderrBytes += buffer.length;
          if (stderrBytes > maxOutputBytes) stderrTruncated = true;
        }
        if ((stdoutBytes > maxOutputBytes || stderrBytes > maxOutputBytes) && !outputLimitExceeded) {
          outputLimitExceeded = true;
          killTree();
        }
      });
    };
    capture(child.stdout, stdoutChunks, true);
    capture(child.stderr, stderrChunks, false);

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree();
      // If close never arrives (a stuck descendant), resolve after a grace
      // period; the process group has already been SIGKILLed.
      forceTimer = setTimeout(() => {
        void finalize({ exitCode: null, signal: 'SIGKILL', forced: true });
      }, 2000);
    }, timeoutMs);

    child.stdin.on('error', () => {});
    child.stdin.end(code);
  });
}

// ---------------------------------------------------------------------------
// Uploads: single files + zip extraction (v76)
// ---------------------------------------------------------------------------
//
// Users may upload .py and other scripts plus zip archives into the
// conversation workspace. Content is NOT inspected or blocked (the product
// explicitly asked for that); the safety boundary is structural:
// zip-slip / symlink / size / count / expanded-size limits, and the sandbox
// resource limits still apply when the script runs.
//
// Extraction is intentionally conservative:
//   - only stored (0) and deflate (8) entries; no encryption, no ZIP64;
//   - absolute paths, drive letters, backslashes, `..` segments and NUL are
//     rejected;
//   - symlink entries and special files are rejected; existing symlinks in
//     the destination path are rejected;
//   - archive bytes, entry count, per-entry declared/actual size and total
//     expanded size are bounded; actual inflate output is bounded too, so a
//     lying central directory cannot zip-bomb the host;
//   - default is not to overwrite existing files; on any error, files created
//     by this call are removed.

function normalizeUploadLimits(raw) {
  const limits = raw && typeof raw === 'object' ? raw : {};
  return {
    maxArchiveBytes: clampInt(limits.maxArchiveBytes, 1, 1024 * 1024 * 1024, DEFAULT_UPLOAD_LIMITS.maxArchiveBytes),
    maxEntries: clampInt(limits.maxEntries, 1, 100_000, DEFAULT_UPLOAD_LIMITS.maxEntries),
    maxEntryBytes: clampInt(limits.maxEntryBytes, 1, 1024 * 1024 * 1024, DEFAULT_UPLOAD_LIMITS.maxEntryBytes),
    maxTotalBytes: clampInt(limits.maxTotalBytes, 1, 4 * 1024 * 1024 * 1024, DEFAULT_UPLOAD_LIMITS.maxTotalBytes),
    maxPathLength: clampInt(limits.maxPathLength, 64, 4096, DEFAULT_UPLOAD_LIMITS.maxPathLength),
    maxFileBytes: clampInt(limits.maxFileBytes, 1, 1024 * 1024 * 1024, DEFAULT_UPLOAD_LIMITS.maxFileBytes),
  };
}

let uploadCrcTable = null;
function uploadCrc32(buffer) {
  if (!uploadCrcTable) {
    uploadCrcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      uploadCrcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = uploadCrcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const zipNameDecoder = new TextDecoder('utf-8', { fatal: true });
function decodeZipName(bytes) {
  try {
    return zipNameDecoder.decode(bytes);
  } catch {
    return Buffer.from(bytes).toString('latin1');
  }
}

function validateZipEntryName(name, limits) {
  if (typeof name !== 'string' || !name) throw codeError('ARCHIVE_INVALID_PATH', 'zip 条目名为空');
  if (name.includes('\0')) throw codeError('ARCHIVE_INVALID_PATH', 'zip 条目名含 NUL');
  if (name.includes('\\')) throw codeError('ARCHIVE_INVALID_PATH', 'zip 条目名含反斜杠，拒绝');
  if (name.startsWith('/')) throw codeError('ARCHIVE_ZIP_SLIP', `zip 条目使用绝对路径: ${name}`);
  if (/^[A-Za-z]:/.test(name)) throw codeError('ARCHIVE_ZIP_SLIP', `zip 条目含盘符: ${name}`);
  const isDir = name.endsWith('/');
  const raw = isDir ? name.slice(0, -1) : name;
  if (!raw) throw codeError('ARCHIVE_INVALID_PATH', 'zip 条目名为空目录');
  const segments = [];
  for (const part of raw.split('/')) {
    if (part === '') throw codeError('ARCHIVE_INVALID_PATH', `zip 条目路径含空段: ${name}`);
    if (part === '.') continue;
    if (part === '..') throw codeError('ARCHIVE_ZIP_SLIP', `zip 条目含 ..: ${name}`);
    segments.push(part);
  }
  if (!segments.length) {
    if (isDir) return null; // "./" root-directory entry is harmless
    throw codeError('ARCHIVE_INVALID_PATH', `zip 条目路径为空: ${name}`);
  }
  const relativePath = segments.join('/');
  if (relativePath.length > limits.maxPathLength) throw codeError('ARCHIVE_INVALID_PATH', `zip 条目路径过长: ${name}`);
  return { relativePath, isDir, segments };
}

function parseZipArchive(input, limits) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 22) throw codeError('ARCHIVE_INVALID', '不是有效的 zip 文件（缺少 EOCD）');
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd < 0) throw codeError('ARCHIVE_INVALID', '不是有效的 zip 文件（缺少 EOCD）');
  const diskNumber = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const entriesOnDisk = buf.readUInt16LE(eocd + 8);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw codeError('ARCHIVE_UNSUPPORTED', '不支持分卷 zip');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw codeError('ARCHIVE_UNSUPPORTED', '不支持 ZIP64');
  }
  if (totalEntries > limits.maxEntries) {
    throw codeError('ARCHIVE_TOO_MANY_ENTRIES', `zip 条目数超过 ${limits.maxEntries} 上限`);
  }
  const cdEnd = cdOffset + cdSize;
  if (cdOffset > eocd || cdEnd > eocd) throw codeError('ARCHIVE_INVALID', 'zip 中央目录越界');
  const entries = [];
  const seen = new Set();
  let declaredTotal = 0;
  let offset = cdOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > cdEnd) throw codeError('ARCHIVE_INVALID', 'zip 中央目录截断');
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw codeError('ARCHIVE_INVALID', 'zip 中央目录条目签名错误');
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const crc = buf.readUInt32LE(offset + 16);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const diskStart = buf.readUInt16LE(offset + 34);
    const externalAttr = buf.readUInt32LE(offset + 38);
    const localOffset = buf.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    if (nameStart + nameLen + extraLen + commentLen > cdEnd) throw codeError('ARCHIVE_INVALID', 'zip 中央目录条目越界');
    const nameBytes = buf.subarray(nameStart, nameStart + nameLen);
    offset = nameStart + nameLen + extraLen + commentLen;
    if (diskStart !== 0) throw codeError('ARCHIVE_UNSUPPORTED', '不支持分卷 zip');
    if (flags & 0x1) throw codeError('ARCHIVE_UNSUPPORTED', '不支持加密 zip');
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw codeError('ARCHIVE_UNSUPPORTED', '不支持 ZIP64');
    }
    if (method !== 0 && method !== 8) throw codeError('ARCHIVE_UNSUPPORTED', `不支持的 zip 压缩方法: ${method}`);
    const name = decodeZipName(nameBytes);
    const validated = validateZipEntryName(name, limits);
    if (!validated) continue;
    if (seen.has(validated.relativePath)) throw codeError('ARCHIVE_DUPLICATE_ENTRY', `zip 条目重复: ${validated.relativePath}`);
    seen.add(validated.relativePath);
    const mode = (externalAttr >>> 16) & 0xffff;
    const fileType = mode & 0o170000;
    if (fileType === 0o120000) throw codeError('ARCHIVE_SYMLINK', `zip 含符号链接条目: ${validated.relativePath}`);
    if (fileType && fileType !== 0o100000 && fileType !== 0o040000) {
      throw codeError('ARCHIVE_UNSUPPORTED', `zip 含特殊文件条目: ${validated.relativePath}`);
    }
    if (validated.isDir && fileType === 0o100000) throw codeError('ARCHIVE_INVALID', `zip 目录条目带普通文件类型: ${validated.relativePath}`);
    if (!validated.isDir && fileType === 0o040000) throw codeError('ARCHIVE_INVALID', `zip 文件条目带目录类型: ${validated.relativePath}`);
    if (uncompSize > limits.maxEntryBytes) {
      throw codeError('ARCHIVE_ENTRY_TOO_LARGE', `zip 条目超过 ${limits.maxEntryBytes} 字节上限: ${validated.relativePath}`);
    }
    declaredTotal += uncompSize;
    if (declaredTotal > limits.maxTotalBytes) {
      throw codeError('ARCHIVE_TOTAL_TOO_LARGE', `zip 解压后总大小超过 ${limits.maxTotalBytes} 字节上限`);
    }
    if (validated.isDir && uncompSize !== 0) {
      throw codeError('ARCHIVE_INVALID', `zip 目录条目声明了非零大小: ${validated.relativePath}`);
    }
    if (localOffset + 30 > cdOffset) throw codeError('ARCHIVE_INVALID', 'zip 本地文件头越界');
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw codeError('ARCHIVE_INVALID', 'zip 本地文件头签名错误');
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const localMethod = buf.readUInt16LE(localOffset + 8);
    if (localMethod !== method) throw codeError('ARCHIVE_INVALID', 'zip 本地/中央压缩方法不一致');
    if (localNameLen !== nameLen || !buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).equals(nameBytes)) {
      throw codeError('ARCHIVE_INVALID', 'zip 本地/中央文件名不一致');
    }
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataStart < 0 || dataEnd > cdOffset) throw codeError('ARCHIVE_INVALID', 'zip 条目数据越界');
    entries.push({
      relativePath: validated.relativePath,
      isDir: validated.isDir,
      segments: validated.segments,
      method,
      crc,
      compSize,
      uncompSize,
      dataStart,
      dataEnd,
    });
  }
  if (offset !== cdEnd) throw codeError('ARCHIVE_INVALID', 'zip 中央目录长度不匹配');
  return entries;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function ensureSafeUploadDirectory(root, relative, createdDirs) {
  if (!relative) return;
  let current = root;
  for (const part of relative.split('/')) {
    if (!part || part === '.' || part === '..') throw codeError('ARCHIVE_INVALID_PATH', `非法目标目录: ${relative}`);
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (!stat) {
      fs.mkdirSync(current, { mode: 0o700 });
      createdDirs.push(current);
      continue;
    }
    if (stat.isSymbolicLink()) throw codeError('ARCHIVE_SYMLINK', `目标目录是符号链接: ${relative}`);
    if (!stat.isDirectory()) throw codeError('ARCHIVE_TARGET_EXISTS', `目标路径不是目录: ${relative}`);
  }
}

function normalizeUploadDirectory(value, limits) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw codeError('ARCHIVE_INVALID_PATH', 'directory 必须是字符串');
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw codeError('ARCHIVE_ZIP_SLIP', `非法目标目录: ${value}`);
  }
  const segments = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') throw codeError('ARCHIVE_ZIP_SLIP', `目标目录含 ..: ${value}`);
    segments.push(part);
  }
  const normalized = segments.join('/');
  if (normalized.length > limits.maxPathLength) throw codeError('ARCHIVE_INVALID_PATH', '目标目录过长');
  return normalized;
}

function extractZipEntryData(buffer, entry, limits, remainingTotal) {
  const compressed = buffer.subarray(entry.dataStart, entry.dataEnd);
  if (compressed.length !== entry.compSize) throw codeError('ARCHIVE_INVALID', `zip 条目数据长度不匹配: ${entry.relativePath}`);
  let data;
  if (entry.method === 0) {
    if (compressed.length !== entry.uncompSize) {
      throw codeError('ARCHIVE_SIZE_MISMATCH', `zip 条目大小不匹配: ${entry.relativePath}`);
    }
    data = compressed;
  } else {
    const maxOutputLength = Math.max(1, Math.min(entry.uncompSize + 1, limits.maxEntryBytes + 1, remainingTotal + 1));
    try {
      data = zlib.inflateRawSync(compressed, { maxOutputLength });
    } catch (error) {
      if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
        throw codeError('ARCHIVE_ENTRY_TOO_LARGE', `zip 条目解压后超过声明大小或上限: ${entry.relativePath}`);
      }
      throw codeError('ARCHIVE_INVALID', `zip 条目解压失败: ${entry.relativePath}`);
    }
    if (data.length !== entry.uncompSize) {
      throw codeError('ARCHIVE_SIZE_MISMATCH', `zip 条目大小不匹配: ${entry.relativePath}`);
    }
  }
  if (data.length > limits.maxEntryBytes) {
    throw codeError('ARCHIVE_ENTRY_TOO_LARGE', `zip 条目超过 ${limits.maxEntryBytes} 字节上限: ${entry.relativePath}`);
  }
  if (uploadCrc32(data) !== entry.crc) throw codeError('ARCHIVE_CRC_MISMATCH', `zip 条目 CRC 校验失败: ${entry.relativePath}`);
  return data;
}

/**
 * Extract a zip archive into the conversation workspace. No content review is
 * performed; the protections are path/symlink/size/count limits.
 *
 * @param {Buffer|Uint8Array|string} archive Zip bytes or a path to a zip file.
 * @param {object} options
 * @param {string} options.workspace Workspace directory (validated).
 * @param {string} [options.workspaceRoot]
 * @param {string} [options.directory] Optional relative subdirectory inside workspace.
 * @param {object} [options.limits] Partial DEFAULT_UPLOAD_LIMITS override.
 * @param {boolean} [options.overwrite=false] Allow replacing existing regular files.
 * @returns {Promise<{archiveBytes:number,entries:number,files:Array,directories:Array,totalBytes:number,directory:string}>}
 */
export async function extractUploadArchive(archive, options = {}) {
  if (!options || typeof options !== 'object') throw codeError('INVALID_OPTIONS', 'options 必须是对象');
  const workspace = assertWorkspace(options.workspace, options.workspaceRoot);
  const limits = normalizeUploadLimits(options.limits);
  let buffer;
  if (typeof archive === 'string') {
    let stat;
    try {
      stat = fs.statSync(archive);
    } catch {
      throw codeError('ARCHIVE_NOT_FOUND', `zip 文件不存在: ${archive}`);
    }
    if (!stat.isFile()) throw codeError('ARCHIVE_INVALID', 'zip 路径不是普通文件');
    if (stat.size > limits.maxArchiveBytes) throw codeError('ARCHIVE_TOO_LARGE', `zip 超过 ${limits.maxArchiveBytes} 字节上限`);
    buffer = fs.readFileSync(archive);
  } else if (Buffer.isBuffer(archive)) {
    buffer = archive;
  } else if (archive instanceof Uint8Array) {
    buffer = Buffer.from(archive);
  } else {
    throw codeError('ARCHIVE_INVALID', 'archive 必须是 Buffer、Uint8Array 或文件路径');
  }
  if (buffer.length > limits.maxArchiveBytes) throw codeError('ARCHIVE_TOO_LARGE', `zip 超过 ${limits.maxArchiveBytes} 字节上限`);
  const entries = parseZipArchive(buffer, limits);
  const directory = normalizeUploadDirectory(options.directory, limits);
  const destRoot = directory ? path.join(workspace, directory) : workspace;
  const createdDirs = [];
  const createdFiles = [];
  try {
    ensureSafeUploadDirectory(workspace, directory, createdDirs);
    // Preflight every target before writing so a bad entry does not leave a
    // partial extraction behind.
    for (const entry of entries) {
      const target = path.join(destRoot, ...entry.segments);
      const relativeToWorkspace = path.relative(workspace, target);
      if (!relativeToWorkspace || relativeToWorkspace === '..' || relativeToWorkspace.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToWorkspace)) {
        throw codeError('ARCHIVE_ZIP_SLIP', `zip 条目越出 workspace: ${entry.relativePath}`);
      }
      if (entry.isDir) {
        ensureSafeUploadDirectory(destRoot, entry.relativePath, createdDirs);
        continue;
      }
      const parentRelative = path.posix.dirname(entry.relativePath);
      if (parentRelative && parentRelative !== '.') ensureSafeUploadDirectory(destRoot, parentRelative, createdDirs);
      const stat = lstatOrNull(target);
      if (stat) {
        if (stat.isSymbolicLink()) throw codeError('ARCHIVE_SYMLINK', `目标文件是符号链接: ${entry.relativePath}`);
        if (stat.isDirectory()) throw codeError('ARCHIVE_TARGET_EXISTS', `目标路径是目录: ${entry.relativePath}`);
        if (!options.overwrite) throw codeError('ARCHIVE_TARGET_EXISTS', `目标文件已存在: ${entry.relativePath}`);
      }
    }
    const files = [];
    const directories = [];
    let totalBytes = 0;
    for (const entry of entries) {
      if (entry.isDir) {
        directories.push(entry.relativePath);
        continue;
      }
      if (totalBytes + entry.uncompSize > limits.maxTotalBytes) {
        throw codeError('ARCHIVE_TOTAL_TOO_LARGE', `解压后总大小超过 ${limits.maxTotalBytes} 字节上限`);
      }
      const data = extractZipEntryData(buffer, entry, limits, limits.maxTotalBytes - totalBytes);
      const target = path.join(destRoot, ...entry.segments);
      const parent = path.dirname(target);
      const parentRelative = path.relative(workspace, parent);
      if (parentRelative && parentRelative !== '.') ensureSafeUploadDirectory(workspace, parentRelative, createdDirs);
      const stat = lstatOrNull(target);
      if (stat) {
        if (stat.isSymbolicLink()) throw codeError('ARCHIVE_SYMLINK', `目标文件是符号链接: ${entry.relativePath}`);
        if (stat.isDirectory()) throw codeError('ARCHIVE_TARGET_EXISTS', `目标路径是目录: ${entry.relativePath}`);
        if (!options.overwrite) throw codeError('ARCHIVE_TARGET_EXISTS', `目标文件已存在: ${entry.relativePath}`);
      }
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0);
      const fd = fs.openSync(target, flags, 0o600);
      try {
        fs.writeFileSync(fd, data);
      } finally {
        fs.closeSync(fd);
      }
      createdFiles.push(target);
      totalBytes += data.length;
      files.push({ path: entry.relativePath, bytes: data.length });
    }
    return {
      archiveBytes: buffer.length,
      entries: entries.length,
      files,
      directories,
      totalBytes,
      directory,
    };
  } catch (error) {
    for (const file of createdFiles.reverse()) {
      try {
        fs.unlinkSync(file);
      } catch {
        // best effort rollback
      }
    }
    for (const dir of createdDirs.reverse()) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // directory not empty or already gone
      }
    }
    throw error;
  }
}

/**
 * Save a single uploaded file (e.g. script.py) into the workspace. The content
 * is not inspected; only the filename, size and symlink boundary are checked.
 *
 * @param {object} options
 * @param {string} options.workspace
 * @param {string} [options.workspaceRoot]
 * @param {string} options.filename Single basename (no path separators).
 * @param {Buffer|Uint8Array|string} options.data
 * @param {boolean} [options.overwrite=false]
 * @param {number} [options.maxBytes]
 * @param {object} [options.limits]
 */
export function saveUploadFile(options = {}) {
  if (!options || typeof options !== 'object') throw codeError('INVALID_OPTIONS', 'options 必须是对象');
  const workspace = assertWorkspace(options.workspace, options.workspaceRoot);
  const filename = options.filename;
  if (typeof filename !== 'string' || !filename) throw codeError('INVALID_FILENAME', 'filename 不能为空');
  if (filename.includes('/') || filename.includes('\\') || filename.includes('\0') || filename === '.' || filename === '..') {
    throw codeError('INVALID_FILENAME', 'filename 只能是 workspace 内的单个文件名');
  }
  if (Buffer.byteLength(filename, 'utf8') > 255) throw codeError('INVALID_FILENAME', 'filename 过长');
  let data;
  if (Buffer.isBuffer(options.data)) data = options.data;
  else if (options.data instanceof Uint8Array) data = Buffer.from(options.data);
  else if (typeof options.data === 'string') data = Buffer.from(options.data, 'utf8');
  else throw codeError('INVALID_UPLOAD', 'data 必须是 Buffer、Uint8Array 或字符串');
  const limits = normalizeUploadLimits(options.limits);
  const maxBytes = clampInt(options.maxBytes, 1, 1024 * 1024 * 1024, limits.maxFileBytes);
  if (data.length > maxBytes) throw codeError('UPLOAD_TOO_LARGE', `上传文件超过 ${maxBytes} 字节上限`);
  const target = path.join(workspace, filename);
  if (path.dirname(target) !== workspace) throw codeError('INVALID_FILENAME', 'filename 越出 workspace');
  const stat = lstatOrNull(target);
  if (stat) {
    if (stat.isSymbolicLink()) throw codeError('UPLOAD_SYMLINK', '目标文件是符号链接');
    if (!stat.isFile()) throw codeError('UPLOAD_TARGET_EXISTS', '目标路径不是普通文件');
    if (!options.overwrite) throw codeError('UPLOAD_TARGET_EXISTS', '目标文件已存在');
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(target, flags, 0o600);
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
  return { path: target, relativePath: filename, bytes: data.length };
}

// ---------------------------------------------------------------------------
// Per-conversation registry (lazy creation + idle TTL)
// ---------------------------------------------------------------------------

/**
 * One script sandbox per (tenant, user, conversation), created lazily and
 * swept after the idle TTL. The key deliberately excludes subagentId: a
 * subagent shares the parent conversation's sandbox and workspace.
 */
export class ScriptSandboxRegistry {
  constructor(options = {}) {
    this.idleTtlMs = clampInt(options.idleTtlMs, 1000, 24 * 60 * 60 * 1000, DEFAULT_IDLE_TTL_MS);
    this.workspaceFor = typeof options.workspaceFor === 'function' ? options.workspaceFor : null;
    this.defaults = { ...options };
    delete this.defaults.workspaceFor;
    this.defaults.idleTtlMs = this.idleTtlMs;
    this.byKey = new Map();
  }

  _key(ctx) {
    return `${ctx?.tenantId || 'default'}\u0000${ctx?.userId || 'default'}\u0000${ctx?.conversationId || ''}`;
  }

  get(ctx) {
    const key = this._key(ctx);
    const sandbox = this.byKey.get(key);
    if (!sandbox) return null;
    if (sandbox.isExpired()) {
      sandbox.destroy();
      this.byKey.delete(key);
      return null;
    }
    return sandbox;
  }

  /**
   * Return the conversation's existing sandbox or create one. The workspace
   * comes from options.workspaceFor(ctx) unless overrides.workspace is set.
   * A subagent must pass the parent conversation context; subagentId is only
   * carried for audit attribution and is not part of the key.
   */
  getOrCreate(ctx, overrides = {}) {
    const existing = this.get(ctx);
    if (existing) {
      existing.touch();
      return existing;
    }
    const workspace = overrides.workspace || (this.workspaceFor ? this.workspaceFor(ctx) : ctx?.workspace);
    if (!workspace) throw codeError('WORKSPACE_REQUIRED', 'workspaceFor(ctx) 未返回 workspace');
    const sandbox = createScriptSandbox({
      ...this.defaults,
      ...overrides,
      tenantId: ctx?.tenantId || 'default',
      userId: ctx?.userId || 'default',
      conversationId: ctx?.conversationId || '',
      workspace,
    });
    this.byKey.set(this._key(ctx), sandbox);
    return sandbox;
  }

  sweep(at = Date.now()) {
    const removed = [];
    for (const [key, sandbox] of [...this.byKey]) {
      if (!sandbox.isExpired(at)) continue;
      sandbox.destroy();
      this.byKey.delete(key);
      removed.push(sandbox.id);
    }
    return removed;
  }

  destroy(ctx) {
    const key = this._key(ctx);
    const sandbox = this.byKey.get(key);
    if (!sandbox) return false;
    sandbox.destroy();
    this.byKey.delete(key);
    return true;
  }

  destroyAll() {
    const removed = [];
    for (const [key, sandbox] of [...this.byKey]) {
      sandbox.destroy();
      this.byKey.delete(key);
      removed.push(sandbox.id);
    }
    return removed;
  }

  list() {
    return [...this.byKey.values()].map((sandbox) => sandbox.describe());
  }

  get size() {
    return this.byKey.size;
  }
}

export default {
  SCRIPT_SANDBOX_VERSION,
  DEFAULT_LIMITS,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_NETWORK_MODE,
  DEFAULT_UPLOAD_LIMITS,
  NETWORK_ALLOWLIST,
  SCRIPT_LANGUAGES,
  detectCapabilities,
  createScriptSandbox,
  runScript,
  ScriptSandboxRegistry,
  isNetworkAllowed,
  classifyNetworkRequest,
  classifyFullNetworkRequest,
  isPrivateAddress,
  createEgressProxy,
  extractUploadArchive,
  saveUploadFile,
};
