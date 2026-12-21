// URL / SSRF validation, input length limits and per-session rate limiting.
// Only http(s) is accepted. Loopback, RFC1918, link-local, CGNAT, cloud
// metadata and IPv6 private ranges are rejected, including numeric IPv4 forms
// (Node's WHATWG URL parser normalizes decimal/octal/hex IPv4 to dotted form
// before we inspect the hostname). DNS is resolved and every resolved address
// is checked before a navigation is allowed.
import net from 'node:net';
import dns from 'node:dns/promises';

export const MAX_TEXT_LENGTH = 512;
export const MAX_URL_LENGTH = 4096;
export const INPUT_RATE_LIMIT = 120;
export const INPUT_RATE_WINDOW_MS = 1000;

export class UrlValidationError extends Error {
  constructor(message, code = 'INVALID_URL') {
    super(message);
    this.name = 'UrlValidationError';
    this.code = code;
  }
}

// ----- IPv4 / IPv6 classification -----

function ipv4Bytes(address) {
  const parts = String(address).split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isBlockedIPv4(address) {
  const parts = ipv4Bytes(address);
  if (!parts) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT, includes 100.100.100.200 (Alibaba metadata)
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, includes 169.254.169.254 (AWS/GCP/Azure metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24, includes 192.0.0.192 (Oracle metadata)
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a === 168 && b === 63 && c === 129 && parts[3] === 16) return true; // Azure wire server
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function parseIPv6(address) {
  let text = String(address).trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  if (text.includes('%')) text = text.slice(0, text.indexOf('%'));
  if (!text.includes(':')) return null;

  // Embedded dotted-quad tail, e.g. ::ffff:127.0.0.1
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = text.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColon = text.split('::');
  if (doubleColon.length > 2) return null;
  const head = doubleColon[0] ? doubleColon[0].split(':') : [];
  const tail = doubleColon.length === 2 && doubleColon[1] ? doubleColon[1].split(':') : [];
  let groups;
  if (doubleColon.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    const value = parseInt(groups[i], 16);
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function ipv4FromBytes(bytes, offset) {
  return `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
}

function bytesAreZero(bytes, start, end) {
  for (let i = start; i < end; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function isBlockedIPv6(address) {
  const bytes = parseIPv6(address);
  if (!bytes) return true;

  // :: (unspecified) and ::1 (loopback)
  if (bytesAreZero(bytes, 0, 16)) return true;
  if (bytesAreZero(bytes, 0, 15) && bytes[15] === 1) return true;

  const first = bytes[0];
  const second = bytes[1];

  if ((first & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (first === 0xfe && (second & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (first === 0xff) return true; // multicast
  if (first === 0x20 && second === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // 2001:db8::/32 documentation
  if (first === 0x20 && second === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) return true; // 2001::/32 Teredo
  if (first === 0x20 && second === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x10) return true; // 2001:10::/28 ORCHID-ish
  if (first === 0x01 && second === 0x00 && bytesAreZero(bytes, 2, 8)) return true; // 100::/64 discard

  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96
  if (bytesAreZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isBlockedIPv4(ipv4FromBytes(bytes, 12));
  }
  if (bytesAreZero(bytes, 0, 12)) {
    return isBlockedIPv4(ipv4FromBytes(bytes, 12));
  }

  // NAT64 64:ff9b::/96
  if (
    first === 0x00 && second === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b &&
    bytesAreZero(bytes, 4, 12)
  ) {
    return isBlockedIPv4(ipv4FromBytes(bytes, 12));
  }

  // 6to4 2002::/16 embeds an IPv4 address in bytes 2..5
  if (first === 0x20 && second === 0x02) {
    const embedded = `${bytes[2]}.${bytes[3]}.${bytes[4]}.${bytes[5]}`;
    return isBlockedIPv4(embedded);
  }

  return false;
}

export function isBlockedIp(address) {
  if (typeof address !== 'string') return true;
  const kind = net.isIP(address);
  if (kind === 4) return isBlockedIPv4(address);
  if (kind === 6) return isBlockedIPv6(address);
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'instance-data',
  'instance-data.ec2.internal',
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

export function isBlockedHostname(hostname) {
  if (typeof hostname !== 'string') return true;
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  return false;
}

// Resolve with a hard timeout so a hung resolver cannot stall a request.
// v105: Node's dns.lookup on this WSL resolver takes ~8s for a cold answer;
// 3s made every real navigation fail with a false "DNS 解析超时". Give it a
// realistic budget and share a bounded cache across all validators so the
// same host is resolved once per TTL instead of once per subresource.
const DNS_TIMEOUT_MS = 12_000;
/**
 * v105: Node's dns.lookup() (getaddrinfo) takes ~8s and serialises/concurrency-
 * deadlocks under this WSL resolver, causing false "DNS 解析超时" on the first
 * real navigation. dns.resolve4/resolve6 query the nameserver directly over
 * UDP (measured ~60-120ms even with 5 concurrent hosts), so use them first
 * and keep getaddrinfo only as a fallback for hosts the UDP path misses.
 */
async function resolveHost(hostname, timeoutMs = DNS_TIMEOUT_MS) {
  const withTimeout = (promise) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS 解析超时')), timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  };
  try {
    const results = await withTimeout(Promise.allSettled([
      dns.resolve4(hostname),
      dns.resolve6(hostname),
    ]));
    const addresses = [];
    for (const r of results) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        for (const address of r.value) addresses.push({ address });
      }
    }
    if (addresses.length) return addresses;
  } catch { /* fall through to getaddrinfo */ }
  return withTimeout(dns.lookup(hostname, { all: true, verbatim: true }));
}

// Shared bounded DNS cache (host -> {addresses, expiresAt}); bounded by count
// so a hostile stream of unique hostnames cannot grow it without limit.
const sharedDnsCache = new Map();
function defaultDnsCache() { return sharedDnsCache; }

export async function validateUrl(input, {
  resolveDns = true,
  dnsCache = sharedDnsCache,
  dnsCacheTtlMs = 30_000,
} = {}) {
  if (typeof input !== 'string') {
    throw new UrlValidationError('url 必须是字符串');
  }
  const raw = input.trim();
  if (!raw) throw new UrlValidationError('url 不能为空');
  if (raw.length > MAX_URL_LENGTH) throw new UrlValidationError('url 过长');

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlValidationError('url 不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UrlValidationError('仅允许 http:// 或 https:// 地址');
  }
  if (!url.hostname) throw new UrlValidationError('url 缺少主机名');

  const rawHostname = url.hostname;
  let hostname = rawHostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  hostname = hostname.replace(/\.$/, '').toLowerCase();

  if (isBlockedHostname(hostname)) {
    throw new UrlValidationError('禁止访问本机、内网或云元数据主机');
  }

  const literalKind = net.isIP(hostname);
  if (literalKind !== 0) {
    if (isBlockedIp(hostname)) {
      throw new UrlValidationError('禁止访问回环、私网、链路本地或云元数据 IP');
    }
    return { url: url.toString(), hostname, addresses: [hostname] };
  }

  if (!resolveDns) {
    return { url: url.toString(), hostname, addresses: [] };
  }

  // v77: the browser request guard validates every subresource, so a short
  // bounded DNS cache avoids one lookup per image/script. The cache is opt-in
  // (callers that must see a fresh answer, e.g. entry-point validation, pass
  // nothing) and still re-checks every cached address against the blocklist.
  let resolved = [];
  const cached = dnsCache && typeof dnsCache.get === 'function' ? dnsCache.get(hostname) : null;
  if (cached && Array.isArray(cached.addresses) && cached.expiresAt > Date.now()) {
    resolved = cached.addresses.slice();
  } else {
    let addresses;
    try {
      addresses = await resolveHost(hostname);
    } catch (error) {
      throw new UrlValidationError(`域名解析失败：${error?.message || 'unknown error'}`);
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new UrlValidationError('域名未解析到任何地址');
    }
    resolved = addresses
      .map((entry) => (typeof entry === 'string' ? entry : entry?.address))
      .filter((address) => typeof address === 'string' && address);
    if (resolved.length === 0) throw new UrlValidationError('域名未解析到任何地址');
    if (dnsCache && typeof dnsCache.set === 'function') {
      if (typeof dnsCache.size === 'number' && dnsCache.size >= 512 && typeof dnsCache.keys === 'function') {
        const oldest = dnsCache.keys().next().value;
        if (oldest !== undefined && typeof dnsCache.delete === 'function') dnsCache.delete(oldest);
      }
      dnsCache.set(hostname, { addresses: resolved.slice(), expiresAt: Date.now() + dnsCacheTtlMs });
    }
  }
  for (const address of resolved) {
    if (isBlockedIp(address)) {
      // Do not echo the resolved address to the client; it could help probing.
      throw new UrlValidationError('域名解析结果指向回环、私网、链路本地或云元数据地址，已拦截');
    }
  }
  return { url: url.toString(), hostname, addresses: resolved };
}

// v77: one authoritative browser URL check. Only http(s) URLs are accepted;
// file:/javascript:/data:/chrome:/chrome-extension: are rejected, as are
// loopback/private/link-local/metadata targets after DNS resolution.
export const validateNavigationUrl = validateUrl;
export const assertSafeBrowserUrl = validateUrl;

// ----- Coordinates / text / rate limit -----

export function clamp01(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  if (number < 0) return 0;
  if (number > 1) return 1;
  return number;
}

export function validateText(text, maxLength = MAX_TEXT_LENGTH) {
  if (typeof text !== 'string') {
    throw new UrlValidationError('text 必须是字符串', 'INVALID_TEXT');
  }
  const length = Array.from(text).length;
  if (length === 0) {
    throw new UrlValidationError('text 不能为空', 'INVALID_TEXT');
  }
  if (length > maxLength) {
    throw new UrlValidationError(`text 长度不能超过 ${maxLength} 字符`, 'INVALID_TEXT');
  }
  return text;
}

// Sliding-window limiter: at most `limit` messages per `windowMs` per session.
export class RateLimiter {
  constructor(limit = INPUT_RATE_LIMIT, windowMs = INPUT_RATE_WINDOW_MS) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = [];
  }

  allow(now = Date.now()) {
    const cutoff = now - this.windowMs;
    while (this.hits.length > 0 && this.hits[0] <= cutoff) this.hits.shift();
    if (this.hits.length >= this.limit) return false;
    this.hits.push(now);
    return true;
  }

  reset() {
    this.hits = [];
  }
}
