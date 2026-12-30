/**
 * web-extract.ts — Pure-Node, zero-dependency streaming HTTP body reader,
 * readable HTML text extractor, noisy JSON slimmer, raw HTML structure
 * summarizer, and anti-spin domain advisory tracker.
 *
 * Designed for high-concurrency memory safety:
 *   - Streams capped byte chunks and cancels the upstream body immediately.
 *   - Zero DOM / Cheerio / Python sidecar dependencies.
 */

export type CurlFetchMode = 'readable' | 'raw';

export interface CurlStructureSummary {
  title: string;
  lang?: string;
  meta: Array<{ name: string; content: string }>;
  stylesheetCount: number;
  scriptCount: number;
  landmarks: string[];
  headings: string[];
  linkCount: number;
}

export interface CurlExtractResult {
  mode: CurlFetchMode;
  title: string;
  contentType: string;
  text: string;
  truncated: boolean;
  hint?: string;
  structure?: CurlStructureSummary;
  headers?: Record<string, string>;
}

const READABLE_MAX_BYTES = 128 * 1024;
const RAW_MAX_BYTES = 64 * 1024;
const MAX_OUTPUT_CHARS = 16_384;
const RAW_MAX_OUTPUT_CHARS = 48 * 1024;

const NOISY_JSON_KEYS = new Set([
  'avatar_url',
  'gravatar_id',
  'node_id',
  'permissions',
  'followers_url',
  'following_url',
  'gists_url',
  'starred_url',
  'subscriptions_url',
  'organizations_url',
  'repos_url',
  'events_url',
  'received_events_url',
  'forks_url',
  'keys_url',
  'collaborators_url',
  'teams_url',
  'hooks_url',
  'issue_events_url',
  'assignees_url',
  'branches_url',
  'tags_url',
  'blobs_url',
  'git_tags_url',
  'git_refs_url',
  'trees_url',
  'statuses_url',
  'languages_url',
  'stargazers_url',
  'contributors_url',
  'subscribers_url',
  'subscription_url',
  'commits_url',
  'git_commits_url',
  'comments_url',
  'issue_comment_url',
  'contents_url',
  'compare_url',
  'merges_url',
  'archive_url',
  'downloads_url',
  'issues_url',
  'pulls_url',
  'milestones_url',
  'notifications_url',
  'labels_url',
  'releases_url',
  'deployments_url',
  'git_url',
  'ssh_url',
  'clone_url',
  'svn_url',
  'mirror_url',
  'assets_url',
  'upload_url',
  'tarball_url',
  'zipball_url',
]);

function decodeEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    });
}

function extractTitleTag(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return '';
  return decodeEntities(m[1]).replace(/\s+/g, ' ').trim().slice(0, 140);
}

function isSpaShell(rawHtml: string, cleanText: string): boolean {
  const textLen = cleanText.trim().length;
  if (textLen >= 220) return false;
  const hasRootMount = /<(?:div|main|section)[^>]+id=["'](?:root|app|__next|__nuxt|svelte)["']/i.test(rawHtml);
  const hasModuleScript = /<script[^>]+(?:type=["']module["']|src=)/i.test(rawHtml);
  const hasNoScriptHint = /enable javascript|requires javascript|javascript is required/i.test(rawHtml);
  return (hasRootMount && hasModuleScript) || hasNoScriptHint || (textLen < 80 && hasModuleScript);
}

export function extractReadableHtml(rawHtml: string): { title: string; text: string; truncated: boolean; hint?: string } {
  const title = extractTitleTag(rawHtml);
  let body = rawHtml;
  const bodyMatch = rawHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) body = bodyMatch[1];

  const stripped = body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<header\b[\s\S]*?<\/header>/gi, ' ')
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, ' ')
    .replace(/<\/?(?:p|div|section|article|main|aside|li|tr|br|h[1-6]|blockquote|pre)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeEntities(stripped)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const spa = isSpaShell(rawHtml, decoded);
  const truncated = decoded.length > MAX_OUTPUT_CHARS;
  const text = truncated ? `${decoded.slice(0, MAX_OUTPUT_CHARS)}\n...[truncated]` : decoded;
  return {
    title,
    text,
    truncated,
    ...(spa ? { hint: 'SPA_EMPTY_SHELL' } : {}),
  };
}

export function extractRawStructureSummary(rawHtml: string): CurlStructureSummary {
  const title = extractTitleTag(rawHtml);
  const langMatch = rawHtml.match(/<html[^>]+lang=["']([^"']+)["']/i);
  const meta: Array<{ name: string; content: string }> = [];
  const metaRe = /<meta\b([^>]*?)>/gi;
  let mm: RegExpExecArray | null;
  while ((mm = metaRe.exec(rawHtml)) && meta.length < 18) {
    const attrs = mm[1];
    const nameM = attrs.match(/(?:name|property|http-equiv)=["']([^"']+)["']/i);
    const contentM = attrs.match(/content=["']([^"']*)["']/i);
    if (nameM && contentM) {
      meta.push({
        name: nameM[1].trim().slice(0, 60),
        content: decodeEntities(contentM[1]).replace(/\s+/g, ' ').trim().slice(0, 180),
      });
    }
  }
  const stylesheetCount = (rawHtml.match(/<link[^>]+rel=["'][^"']*stylesheet[^"']*["']/gi) || []).length;
  const scriptCount = (rawHtml.match(/<script\b/gi) || []).length;
  const linkCount = (rawHtml.match(/<a\b[^>]+href=/gi) || []).length;

  const landmarkNames = ['header', 'nav', 'main', 'article', 'section', 'aside', 'footer'];
  const landmarks = landmarkNames.filter((tag) => new RegExp(`<${tag}\\b`, 'i').test(rawHtml));

  const headings: string[] = [];
  const hRe = /<(h[1-3])\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let hm: RegExpExecArray | null;
  while ((hm = hRe.exec(rawHtml)) && headings.length < 15) {
    const hText = decodeEntities(hm[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (hText) headings.push(`${hm[1].toUpperCase()}: ${hText.slice(0, 80)}`);
  }

  return {
    title,
    ...(langMatch ? { lang: langMatch[1].trim().slice(0, 32) } : {}),
    meta,
    stylesheetCount,
    scriptCount,
    landmarks,
    headings,
    linkCount,
  };
}

function pruneJsonNode(val: any, depth = 0): any {
  if (depth > 6) return '[nested]';
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return val.length > 600 ? `${val.slice(0, 600)}…` : val;
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    const sliced = val.slice(0, 25).map((item) => pruneJsonNode(item, depth + 1));
    if (val.length > 25) sliced.push(`[+${val.length - 25} more items]`);
    return sliced;
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (NOISY_JSON_KEYS.has(k)) continue;
    if (k !== 'html_url' && k !== 'homepage' && k !== 'url' && /_url$/i.test(k)) continue;
    out[k] = pruneJsonNode(v, depth + 1);
  }
  return out;
}

export function deriveHumanSourceTitle(rawUrl: string, extractedTitle?: string): string {
  const cleanTitle = String(extractedTitle || '').replace(/\s+/g, ' ').trim();
  if (cleanTitle) return cleanTitle.slice(0, 64);
  const s = String(rawUrl || '').trim();
  const ghRepo = s.match(/^https?:\/\/api\.github\.com\/repos\/([^/]+)\/([^/?#]+)(\/releases\/latest)?/i);
  if (ghRepo) {
    return ghRepo[3]
      ? `${ghRepo[1]}/${ghRepo[2]} · Releases`
      : `${ghRepo[1]}/${ghRepo[2]} · GitHub`;
  }
  const ghOrg = s.match(/^https?:\/\/api\.github\.com\/orgs\/([^/?#]+)/i);
  if (ghOrg) return `${ghOrg[1]} · GitHub Org`;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\./i, '');
    const seg = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean).slice(0, 2).join('/');
    return seg ? `${host}/${seg}`.slice(0, 48) : host;
  } catch {
    return s.slice(0, 48);
  }
}

export function normalizeClickableSourceUrl(rawUrl: string): string {
  const s = String(rawUrl || '').trim();
  const ghRepo = s.match(/^https?:\/\/api\.github\.com\/repos\/([^/]+)\/([^/?#]+)(\/releases\/latest)?/i);
  if (ghRepo) {
    return ghRepo[3]
      ? `https://github.com/${ghRepo[1]}/${ghRepo[2]}/releases/latest`
      : `https://github.com/${ghRepo[1]}/${ghRepo[2]}`;
  }
  const ghOrg = s.match(/^https?:\/\/api\.github\.com\/orgs\/([^/?#]+)/i);
  if (ghOrg) return `https://github.com/${ghOrg[1]}`;
  return s;
}

export function slimJsonPayload(rawJson: string, url: string): { title: string; text: string; truncated: boolean } {
  const fallbackTitle = deriveHumanSourceTitle(url);
  if (rawJson.length <= 2048) {
    return { title: fallbackTitle, text: rawJson, truncated: false };
  }
  try {
    const parsed = JSON.parse(rawJson);
    const pruned = pruneJsonNode(parsed, 0);
    const serialized = JSON.stringify(pruned, null, 2);
    const truncated = serialized.length > MAX_OUTPUT_CHARS;
    return {
      title: fallbackTitle,
      text: truncated ? `${serialized.slice(0, MAX_OUTPUT_CHARS)}\n...[truncated]` : serialized,
      truncated,
    };
  } catch {
    const truncated = rawJson.length > MAX_OUTPUT_CHARS;
    return {
      title: fallbackTitle,
      text: truncated ? `${rawJson.slice(0, MAX_OUTPUT_CHARS)}\n...[truncated]` : rawJson,
      truncated,
    };
  }
}

export async function readBodyCapped(res: Response, maxBytes: number): Promise<{ rawText: string; byteTruncated: boolean }> {
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const full = await res.text();
    const buf = Buffer.from(full, 'utf8');
    if (buf.length > maxBytes) {
      return { rawText: buf.subarray(0, maxBytes).toString('utf8'), byteTruncated: true };
    }
    return { rawText: full, byteTruncated: false };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let byteTruncated = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength >= maxBytes) {
        const remain = maxBytes - total;
        if (remain > 0) chunks.push(value.subarray(0, remain));
        total = maxBytes;
        byteTruncated = true;
        try { await reader.cancel(); } catch {}
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total);
  return { rawText: merged.toString('utf8'), byteTruncated };
}

export async function readAndExtractResponse(
  res: Response,
  url: string,
  mode: CurlFetchMode,
): Promise<CurlExtractResult> {
  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  const maxBytes = mode === 'raw' ? RAW_MAX_BYTES : READABLE_MAX_BYTES;
  const { rawText, byteTruncated } = await readBodyCapped(res, maxBytes);
  const looksHtml = contentType.includes('text/html') || contentType.includes('application/xhtml') || /^\s*(?:<!doctype\s+html|<html\b)/i.test(rawText);
  const looksJson = contentType.includes('application/json') || contentType.includes('+json') || (/^\s*[\[{]/.test(rawText) && !looksHtml);

  const headerSummary: Record<string, string> = {};
  for (const hk of ['content-type', 'server', 'cache-control', 'content-length']) {
    const hv = res.headers.get(hk);
    if (hv) headerSummary[hk] = hv.slice(0, 120);
  }

  if (mode === 'raw') {
    const structure = looksHtml ? extractRawStructureSummary(rawText) : undefined;
    const isEmptySpa = looksHtml ? isSpaShell(rawText, extractReadableHtml(rawText).text) : false;
    const truncated = byteTruncated || rawText.length > RAW_MAX_OUTPUT_CHARS;
    const text = rawText.length > RAW_MAX_OUTPUT_CHARS ? `${rawText.slice(0, RAW_MAX_OUTPUT_CHARS)}\n...[truncated]` : rawText;
    return {
      mode: 'raw',
      title: deriveHumanSourceTitle(url, structure?.title),
      contentType: headerSummary['content-type'] || '',
      text,
      truncated,
      ...(isEmptySpa ? { hint: 'SPA_EMPTY_SHELL' } : {}),
      ...(structure ? { structure } : {}),
      headers: headerSummary,
    };
  }

  if (looksHtml) {
    const ex = extractReadableHtml(rawText);
    return {
      mode: 'readable',
      title: deriveHumanSourceTitle(url, ex.title),
      contentType: headerSummary['content-type'] || '',
      text: ex.text,
      truncated: byteTruncated || ex.truncated,
      ...(ex.hint ? { hint: ex.hint } : {}),
    };
  }

  if (looksJson) {
    const ex = slimJsonPayload(rawText, url);
    return {
      mode: 'readable',
      title: ex.title,
      contentType: headerSummary['content-type'] || '',
      text: ex.text,
      truncated: byteTruncated || ex.truncated,
    };
  }

  const truncated = byteTruncated || rawText.length > MAX_OUTPUT_CHARS;
  return {
    mode: 'readable',
    title: deriveHumanSourceTitle(url),
    contentType: headerSummary['content-type'] || '',
    text: rawText.length > MAX_OUTPUT_CHARS ? `${rawText.slice(0, MAX_OUTPUT_CHARS)}\n...[truncated]` : rawText,
    truncated,
  };
}

// Lightweight TTL anti-spin tracker (NEVER blocks requests; emits advisory only).
export class FetchSpinTracker {
  private readonly stats = new Map<string, { count: number; emptyCount: number; updatedAt: number }>();
  private readonly ttlMs = 15 * 60 * 1000;

  record(taskId: string, url: string, status: number, hint?: string): string | undefined {
    const now = Date.now();
    if (this.stats.size > 500) {
      for (const [k, v] of this.stats) {
        if (now - v.updatedAt > this.ttlMs) this.stats.delete(k);
      }
    }
    let domain = '';
    try { domain = new URL(url).hostname.replace(/^www\./i, ''); } catch { return undefined; }
    if (!domain || !taskId) return undefined;
    const key = `${taskId}|${domain}`;
    const cur = this.stats.get(key) || { count: 0, emptyCount: 0, updatedAt: now };
    cur.count += 1;
    if (hint === 'SPA_EMPTY_SHELL' || status >= 400) cur.emptyCount += 1;
    cur.updatedAt = now;
    this.stats.set(key, cur);

    if (hint === 'SPA_EMPTY_SHELL' && cur.emptyCount >= 2) {
      return `Repeated SPA/empty responses on ${domain} (${cur.emptyCount}x). Avoid fetching JS bundles or guessing internal paths; switch to another documented source or call ask_parent to confirm scope.`;
    }
    if (cur.emptyCount >= 3) {
      return `Repeated errors/empty responses on ${domain} (${cur.emptyCount}x). Consider switching to another public source or calling ask_parent to narrow scope.`;
    }
    if (cur.count >= 10) {
      return `Already fetched ${cur.count} URLs from ${domain} in this task. Consider synthesizing findings you already have or calling ask_parent to confirm whether deeper crawling is needed.`;
    }
    return undefined;
  }
}
