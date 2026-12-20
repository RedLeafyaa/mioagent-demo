/**
 * mirror-gateway/uploads/pdf-text.js
 *
 * v83: PDF text extraction + segmentation for uploaded PDFs.
 *
 * Deliberately zero third-party dependencies. The extractor is poppler's
 * `pdftotext` (and optional `pdfinfo`) when installed on the host. When it is
 * missing we return a clear, structured failure instead of shipping a
 * half-working PDF parser: the caller keeps the original PDF and marks it
 * "cannot extract text, convert to .txt / let the agent use tools".
 *
 * Limits (also documented in UPLOAD-IMPLEMENTATION.md):
 *   - at most 200 pages are extracted; later pages are reported as unprocessed
 *   - at most 200,000 characters of extracted text are kept
 *   - extracted text is split into parts of at most 50,000 characters, on
 *     page boundaries where possible
 *
 * The PDF is attacker-controlled input: the subprocess runs with a short
 * timeout, a minimal environment and an output cap, and its output is never
 * executed, only treated as untrusted text.
 */
import { spawn } from 'node:child_process';

export const PDF_LIMITS = Object.freeze({
  maxPages: 200,
  maxChars: 200000,
  partChars: 50000,
  extractTimeoutMs: 20000,
  infoTimeoutMs: 5000,
  maxOutputBytes: 16 * 1024 * 1024,
});

export function isPdfBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length >= 5
    && buffer.subarray(0, 5).toString('latin1') === '%PDF-';
}

function normalizeText(text) {
  return String(text || '').replace(/\r\n?/g, '\n');
}

/**
 * v93 (P2-6): async child-process runner — keeps the gateway event loop free
 * while poppler parses an attacker-controlled PDF. Enforces a wall-clock
 * timeout, an stdout byte cap (code ENOBUFS) and a stderr cap, and mirrors the
 * result shape of spawnSync ({ error, status, signal, stdout, stderr }) so the
 * caller's failure classification stays the same.
 */
function runProcess(command, args, { input = null, timeoutMs, maxOutputBytes, env } = {}) {
  return new Promise((resolve) => {
    let child = null;
    let settled = false;
    let error = null;
    let timer = null;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const MAX_STDERR_BYTES = 1024 * 1024;
    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        error,
        status: typeof status === 'number' ? status : null,
        signal: signal || null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    };
    try {
      child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env,
      });
    } catch (spawnError) {
      error = spawnError;
      finish(null, null);
      return;
    }
    const terminate = () => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    };
    timer = setTimeout(() => {
      if (!error) {
        error = Object.assign(new Error(`${command} timed out`), { code: 'ETIMEDOUT' });
      }
      terminate();
    }, Math.max(1, Number(timeoutMs) || PDF_LIMITS.extractTimeoutMs));
    if (typeof timer.unref === 'function') timer.unref();
    child.on('error', (childError) => {
      if (!error) error = childError;
      finish(null, null);
    });
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (Number.isFinite(maxOutputBytes) && maxOutputBytes > 0 && stdoutBytes > maxOutputBytes) {
        if (!error) {
          error = Object.assign(new Error(`${command} output exceeded ${maxOutputBytes} bytes`), { code: 'ENOBUFS' });
        }
        terminate();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (settled) return;
      if (stderrBytes + chunk.length > MAX_STDERR_BYTES) {
        const room = Math.max(0, MAX_STDERR_BYTES - stderrBytes);
        if (room > 0) {
          stderrChunks.push(chunk.subarray(0, room));
          stderrBytes += room;
        }
        return;
      }
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    });
    child.on('close', (status, signal) => finish(status, signal));
    if (child.stdin) {
      // The child may exit before reading all input (e.g. ENOENT/timeout).
      child.stdin.on('error', () => { /* ignore EPIPE */ });
      if (input !== null && input !== undefined) child.stdin.end(input);
      else child.stdin.end();
    }
  });
}

/**
 * Ask poppler's pdfinfo for the page count. Returns a positive integer or null.
 * pdfinfo is optional: when absent/unreadable the caller falls back to counting
 * form-feed page breaks in pdftotext's output.
 */
async function probePageCount(buffer, limits) {
  const result = await runProcess('pdfinfo', ['-'], {
    input: buffer,
    timeoutMs: limits.infoTimeoutMs,
    maxOutputBytes: 1024 * 1024,
    env: {
      PATH: process.env.PATH || '',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
    },
  });
  if (result.error || result.status !== 0) return null;
  const match = /^\s*Pages:\s*(\d+)\s*$/mi.exec(String(result.stdout || ''));
  if (!match) return null;
  const pages = Number(match[1]);
  return Number.isFinite(pages) && pages > 0 ? pages : null;
}

function runPdftotext(buffer, limits, { firstPage, lastPage } = {}) {
  const args = ['-layout', '-enc', 'UTF-8'];
  if (Number.isInteger(firstPage) && Number.isInteger(lastPage) && lastPage >= firstPage) {
    args.push('-f', String(firstPage), '-l', String(lastPage));
  }
  args.push('-', '-');
  return runProcess('pdftotext', args, {
    input: buffer,
    timeoutMs: limits.extractTimeoutMs,
    maxOutputBytes: limits.maxOutputBytes,
    env: {
      PATH: process.env.PATH || '',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
    },
  });
}

function errorMessage(result, limits) {
  const error = result?.error;
  if (error) {
    if (error.code === 'ENOENT') {
      return { reason: 'NO_EXTRACTOR', message: '服务器未安装 PDF 文本抽取工具（pdftotext / poppler-utils）；请把 PDF 转成 .txt 后上传，或让用户提供文本内容。' };
    }
    if (error.code === 'ETIMEDOUT') {
      return { reason: 'EXTRACT_TIMEOUT', message: `PDF 文本抽取超时（超过 ${Math.round(limits.extractTimeoutMs / 1000)} 秒），已保留原始 PDF；请拆分后重试或转成 .txt。` };
    }
    if (error.code === 'ENOBUFS') {
      return { reason: 'TOO_LARGE', message: 'PDF 抽取结果过大，已保留原始 PDF；请拆分后重试或转成 .txt。' };
    }
    return { reason: 'EXTRACT_FAILED', message: 'PDF 文本抽取失败，已保留原始 PDF。' };
  }
  const stderr = String(result?.stderr || '');
  if (/password|encrypt/i.test(stderr)) {
    return { reason: 'ENCRYPTED', message: 'PDF 已加密，无法抽取文本；请解密后上传。' };
  }
  return { reason: 'EXTRACT_FAILED', message: 'PDF 无法解析或已损坏，已保留原始 PDF。' };
}

/**
 * Extract text from a PDF buffer.
 *
 * @param {Buffer} buffer
 * @param {{maxPages?:number,maxChars?:number,extractTimeoutMs?:number,infoTimeoutMs?:number}} [options]
 * @returns {{ok:true,text:string,pages:number,extractedPages:number,chars:number,truncated:boolean,truncatedPages:number,truncatedChars:boolean}|{ok:false,reason:string,message:string,pages?:number}}
 *   `text` uses form-feed (`\f`) between pages so callers can segment on page
 *   boundaries.
 */
export async function extractPdfText(buffer, options = {}) {
  const limits = { ...PDF_LIMITS, ...(options && typeof options === 'object' ? options : {}) };
  if (!isPdfBuffer(buffer)) {
    return { ok: false, reason: 'NOT_PDF', message: '不是有效的 PDF（缺少 %PDF- 文件头）。' };
  }

  // A cheap first probe tells us whether the extractor exists at all and lets
  // us avoid running it over more than maxPages pages when pdfinfo knows the
  // page count. Both probes are async (v93 P2-6): no event-loop blocking.
  const totalPagesProbe = await probePageCount(buffer, limits);
  const tooManyPages = totalPagesProbe !== null && totalPagesProbe > limits.maxPages;

  const result = await runPdftotext(buffer, limits, tooManyPages
    ? { firstPage: 1, lastPage: limits.maxPages }
    : undefined);
  if (result.error || result.status !== 0) {
    const failure = errorMessage(result, limits);
    return {
      ok: false,
      ...failure,
      ...(totalPagesProbe !== null ? { pages: totalPagesProbe } : {}),
    };
  }

  const raw = normalizeText(result.stdout);
  const pageTexts = raw.split('\f');
  // pdftotext terminates every page with a form feed, leaving a trailing ''.
  if (pageTexts.length > 1 && pageTexts[pageTexts.length - 1] === '') pageTexts.pop();
  const parsedPages = Math.max(1, pageTexts.length);
  const totalPages = totalPagesProbe !== null ? totalPagesProbe : parsedPages;

  let keptPages = pageTexts.slice(0, limits.maxPages);
  let truncatedPages = Math.max(0, totalPages - keptPages.length);
  if (!tooManyPages && totalPagesProbe === null && parsedPages > limits.maxPages) {
    truncatedPages = parsedPages - limits.maxPages;
  }

  const joined = keptPages.join('\f');
  if (!joined.trim()) {
    return {
      ok: false,
      reason: 'EMPTY_TEXT',
      pages: totalPages,
      message: '未提取到文本（可能是扫描件/图片 PDF）；当前不支持 OCR，请转成文本后上传。',
    };
  }

  let text = joined;
  let truncatedChars = false;
  if (text.length > limits.maxChars) {
    const note = `\n[内容已截断：超过 ${limits.maxChars} 字符上限，未处理部分请拆分 PDF 后重新上传]`;
    const keep = Math.max(0, limits.maxChars - note.length);
    let cut = keep;
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    text = text.slice(0, cut) + note;
    truncatedChars = true;
    // Pages after the character cut are not represented in `text`.
    const pagesInText = text.split('\f').length;
    keptPages = keptPages.slice(0, pagesInText);
    truncatedPages = Math.max(truncatedPages, totalPages - keptPages.length);
  }

  return {
    ok: true,
    text,
    pages: totalPages,
    extractedPages: Math.min(totalPages, keptPages.length || 1),
    chars: text.length,
    truncated: truncatedPages > 0 || truncatedChars,
    truncatedPages,
    truncatedChars,
  };
}

/** Split one page's text into pieces <= `max` characters, preferring boundaries. */
function splitPageText(text, max) {
  const pieces = [];
  let rest = text;
  const limit = Math.max(64, Math.trunc(max));
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit);
    if (cut < Math.floor(limit * 0.5)) cut = rest.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit * 0.5)) cut = limit;
    if (cut <= 0) cut = limit;
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    if (cut <= 0) cut = limit;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.trim()) pieces.push(rest);
  return pieces;
}

/**
 * Split extracted PDF text into part texts of at most `maxPartChars` chars.
 * Page markers are `[[page N]]`; every part starts with `[[source: name]]`.
 *
 * @param {string} text extracted text, form-feed separated pages
 * @param {{maxPartChars?:number, sourceName?:string}} [options]
 * @returns {Array<{file:string,text:string,pageStart:number,pageEnd:number,chars:number}>}
 */
export function buildPdfParts(text, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxPartChars = Math.max(512, Math.trunc(Number(opts.maxPartChars) || PDF_LIMITS.partChars));
  const rawName = typeof opts.sourceName === 'string' ? opts.sourceName : 'document.pdf';
  const sourceName = rawName.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) || 'document.pdf';
  const header = `[[source: ${sourceName}]]\n`;
  const reserve = 40; // room for "[[page NNNNN]] (续)\n"
  const pageLimit = Math.max(64, maxPartChars - header.length - reserve);

  const normalized = normalizeText(text);
  if (!normalized.trim()) return [];
  const pages = normalized.split('\f');

  // Build (page, block) units first, then pack them into parts.
  const blocks = [];
  for (let i = 0; i < pages.length; i += 1) {
    const pageText = pages[i].trim();
    if (!pageText) continue;
    const pieces = pageText.length <= pageLimit ? [pageText] : splitPageText(pageText, pageLimit);
    for (let j = 0; j < pieces.length; j += 1) {
      const tag = `[[page ${i + 1}]]${j > 0 ? ' (续)' : ''}\n`;
      blocks.push({ page: i + 1, text: `${tag}${pieces[j]}\n` });
    }
  }
  if (!blocks.length) return [];

  const parts = [];
  let current = null;
  const flush = () => {
    if (current && current.body.trim()) {
      parts.push({
        file: `part-${String(parts.length + 1).padStart(3, '0')}.txt`,
        text: `${header}${current.body}`,
        pageStart: current.pageStart,
        pageEnd: current.pageEnd,
        chars: header.length + current.body.length,
      });
    }
    current = null;
  };

  for (const block of blocks) {
    if (!current) current = { body: '', pageStart: block.page, pageEnd: block.page };
    if (current.body && header.length + current.body.length + block.text.length > maxPartChars) {
      flush();
      current = { body: '', pageStart: block.page, pageEnd: block.page };
    }
    current.body += block.text;
    current.pageEnd = block.page;
  }
  flush();
  return parts;
}

export default { extractPdfText, buildPdfParts, isPdfBuffer, PDF_LIMITS };
