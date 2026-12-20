// Per-conversation file uploads. Files are written INSIDE the conversation's
// tenant-scoped agent workspace (uploads/ subdir) so the agent can read them
// with its fs tools; the gateway is the only writer.
//
// The agent can create symlinks inside its workspace, so every write verifies
// that both the workspace and the `uploads` directory still resolve inside the
// workspace real root and rejects symlinked directories. Files are written
// with mode 0600 via a same-directory tmp+rename.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureWorkspaceDir, stableWorkspace } from '../agent-core/agent-runner.js';
import { isPdfBuffer, extractPdfText, buildPdfParts } from './pdf-text.js';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PDF_META_BYTES = 64 * 1024;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_FILE_RE = /^[A-Za-z0-9._-]+$/;

/** Sniff the real image type from magic bytes (never trust the extension). */
function sniffImage(buffer) {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (buffer.length >= 6 && buffer.subarray(0, 3).toString('ascii') === 'GIF') {
    return { ext: '.gif', mime: 'image/gif' };
  }
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

function isInside(parent, child) {
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child === parent || child.startsWith(prefix);
}

function tenantOf(ctx) {
  return ctx && typeof ctx.tenantId === 'string' && ctx.tenantId ? ctx.tenantId : 'default';
}

function userOf(ctx) {
  return ctx && typeof ctx.userId === 'string' && ctx.userId ? ctx.userId : 'default';
}

function conversationOf(ctx) {
  return ctx && typeof ctx.conversationId === 'string' && ctx.conversationId
    ? ctx.conversationId
    : 'default';
}

/** Resolve and create the tenant workspace (rejects symlinked components). */
function workspaceOf(ctx) {
  return ensureWorkspaceDir(tenantOf(ctx), userOf(ctx), conversationOf(ctx));
}

/**
 * Validate `<workspace>/uploads` without following a symlink. Returns the
 * directory descriptor or null when the path is missing/replaced abnormally.
 */
function prepareUploadsDir(workspace) {
  const realWorkspace = fs.realpathSync(workspace);
  const dir = path.join(workspace, 'uploads');
  let stat = null;
  try {
    stat = fs.lstatSync(dir);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  } else {
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  const realDir = fs.realpathSync(dir);
  if (!isInside(realWorkspace, realDir)) return null;
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  return { dir, realWorkspace, realDir };
}

/**
 * Create `segments` below `workspace`, refusing symlinked/non-directory
 * components and anything resolving outside the real workspace root.
 */
function ensureSafeDir(workspace, realWorkspace, segments) {
  let current = workspace;
  for (const segment of segments) {
    if (typeof segment !== 'string' || !SAFE_SEGMENT_RE.test(segment)
      || segment === '.' || segment === '..' || segment.startsWith('.')) {
      throw new Error('UNSAFE_DIR_SEGMENT');
    }
    const next = path.join(current, segment);
    let stat = null;
    try {
      stat = fs.lstatSync(next);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('UNSAFE_DIRECTORY');
    } else {
      fs.mkdirSync(next, { mode: 0o700 });
    }
    const real = fs.realpathSync(next);
    if (!isInside(realWorkspace, real)) throw new Error('DIRECTORY_OUTSIDE_WORKSPACE');
    current = next;
  }
  return current;
}

/** Same-directory tmp + rename write with mode 0600 and realpath checks. */
function writeSecureFile(dir, name, content, realWorkspace) {
  if (typeof name !== 'string' || !SAFE_FILE_RE.test(name) || name === '.' || name === '..') {
    throw new Error('UNSAFE_FILE_NAME');
  }
  const tmp = path.join(dir, `.${name.slice(0, 40)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  let created = false;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    created = true;
    const realDir = fs.realpathSync(dir);
    const realTmp = fs.realpathSync(tmp);
    if (!isInside(realWorkspace, realDir) || !isInside(realDir, realTmp)) {
      throw new Error('FILE_OUTSIDE_WORKSPACE');
    }
    fs.renameSync(tmp, path.join(dir, name));
    created = false;
  } finally {
    if (created) {
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    }
  }
}

/**
 * Extract text from a PDF upload and persist the parts (and a hidden metadata
 * file) under `<workspace>/uploads/parts/<id>/`. Never throws: an extraction
 * or write failure leaves the original PDF intact and is recorded in metadata.
 */
async function persistPdfExtraction(workspace, id, safeName, relPath, buffer) {
  let extracted;
  try {
    extracted = await extractPdfText(buffer);
  } catch (error) {
    extracted = { ok: false, reason: 'EXTRACT_FAILED', message: 'PDF 文本抽取失败，已保留原始 PDF。' };
  }
  const meta = {
    version: 1,
    id,
    name: safeName,
    originalPath: relPath,
    createdAt: new Date().toISOString(),
    status: 'failed',
    reason: '',
    message: '',
    pages: 0,
    extractedPages: 0,
    chars: 0,
    truncated: false,
    truncatedPages: 0,
    truncatedChars: false,
    parts: [],
  };

  if (extracted && extracted.ok) {
    meta.pages = Math.max(0, Math.trunc(Number(extracted.pages) || 0));
    meta.extractedPages = Math.max(0, Math.trunc(Number(extracted.extractedPages) || 0));
    meta.chars = Math.max(0, Math.trunc(Number(extracted.chars) || 0));
    meta.truncated = Boolean(extracted.truncated);
    meta.truncatedPages = Math.max(0, Math.trunc(Number(extracted.truncatedPages) || 0));
    meta.truncatedChars = Boolean(extracted.truncatedChars);
    let parts = [];
    try {
      parts = buildPdfParts(extracted.text, { sourceName: safeName });
    } catch {
      parts = [];
    }
    if (!parts.length) {
      meta.status = 'empty';
      meta.reason = 'EMPTY_TEXT';
      meta.message = extracted.message || '未提取到文本（可能是扫描件/图片 PDF）；当前不支持 OCR。';
    } else {
      try {
        const realWorkspace = fs.realpathSync(workspace);
        const dir = ensureSafeDir(workspace, realWorkspace, ['uploads', 'parts', id]);
        for (const part of parts) {
          writeSecureFile(dir, part.file, part.text, realWorkspace);
        }
        meta.status = 'extracted';
        meta.parts = parts.map((part, index) => ({
          file: part.file,
          index: index + 1,
          pageStart: part.pageStart,
          pageEnd: part.pageEnd,
          chars: part.chars,
        }));
      } catch {
        meta.status = 'failed';
        meta.reason = 'STORE_FAILED';
        meta.message = 'PDF 文本已抽取但写入工作区失败，已保留原始 PDF。';
        meta.parts = [];
      }
    }
  } else {
    const reason = typeof extracted?.reason === 'string' ? extracted.reason : 'EXTRACT_FAILED';
    meta.reason = reason;
    meta.message = typeof extracted?.message === 'string' ? extracted.message.slice(0, 400) : 'PDF 文本抽取失败，已保留原始 PDF。';
    meta.pages = Math.max(0, Math.trunc(Number(extracted?.pages) || 0));
    meta.status = reason === 'EMPTY_TEXT' ? 'empty' : (reason === 'NO_EXTRACTOR' ? 'no_extractor' : 'failed');
  }

  // The metadata file starts with a dot so the knowledge index skips it.
  try {
    const realWorkspace = fs.realpathSync(workspace);
    const dir = ensureSafeDir(workspace, realWorkspace, ['uploads', 'parts', id]);
    writeSecureFile(dir, '.meta.json', JSON.stringify(meta), realWorkspace);
  } catch {
    /* metadata is advisory; the upload itself already succeeded */
  }
  return meta;
}

/** Public, path-free summary of a PDF extraction record. */
function publicPdfSummary(meta) {
  if (!meta) return undefined;
  return {
    status: meta.status,
    pages: meta.pages,
    extractedPages: meta.extractedPages,
    chars: meta.chars,
    truncated: meta.truncated,
    truncatedPages: meta.truncatedPages,
    truncatedChars: meta.truncatedChars,
    reason: meta.reason || null,
    message: meta.message || null,
    partCount: meta.parts.length,
    parts: meta.parts.map((part) => ({
      path: `uploads/parts/${meta.id}/${part.file}`,
      pageStart: part.pageStart,
      pageEnd: part.pageEnd,
      chars: part.chars,
    })),
  };
}

/**
 * Validate an `attachments[].path` from a task body. Only a regular, non-hidden
 * file directly inside the CURRENT (tenant, user, conversation) workspace's
 * `uploads/` directory is accepted. Rejects absolute paths, `..`, backslashes,
 * symlinks, nested paths (including extracted `uploads/parts/...` files),
 * missing files and files from other conversations/users.
 *
 * @returns {{ok:true,relPath:string,absolutePath:string}|{ok:false,error:string,message:string}}
 */
export function validateAttachmentPath(ctx, rawPath) {
  const invalid = () => ({
    ok: false,
    error: 'INVALID_ATTACHMENT_PATH',
    message: '附件路径必须是当前会话 uploads/ 目录中的上传文件（不允许绝对路径、..、子目录、符号链接或其他会话的文件）。',
  });
  if (typeof rawPath !== 'string') return invalid();
  const raw = rawPath.trim();
  if (!raw || raw.length > 1000) return invalid();
  if (raw.includes('\0') || raw.includes('\\')) return invalid();
  if (raw.startsWith('/') || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) return invalid();
  const parts = raw.split('/');
  if (parts.length !== 2 || parts[0] !== 'uploads') return invalid();
  const name = parts[1];
  if (!name || name === '.' || name === '..' || name.startsWith('.')
    || !SAFE_FILE_RE.test(name) || /[\u0000-\u001f]/.test(name)) {
    return invalid();
  }

  let workspace;
  let realWorkspace;
  try {
    workspace = stableWorkspace(tenantOf(ctx), userOf(ctx), conversationOf(ctx));
    realWorkspace = fs.realpathSync(workspace);
  } catch {
    return invalid();
  }
  const uploadsDir = path.join(workspace, 'uploads');
  let dirStat;
  try {
    dirStat = fs.lstatSync(uploadsDir);
  } catch {
    return invalid();
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return invalid();
  let realUploads;
  try {
    realUploads = fs.realpathSync(uploadsDir);
  } catch {
    return invalid();
  }
  if (!isInside(realWorkspace, realUploads) || realUploads === realWorkspace) return invalid();

  const target = path.join(realUploads, name);
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return invalid();
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return invalid();
  let realTarget;
  try {
    realTarget = fs.realpathSync(target);
  } catch {
    return invalid();
  }
  if (!isInside(realUploads, realTarget)) return invalid();
  return { ok: true, relPath: `uploads/${name}`, absolutePath: realTarget };
}

/**
 * Read the PDF extraction metadata that belongs to an attachment path
 * (`uploads/<id>-<name>.pdf`). Returns null for non-PDFs / missing metadata.
 * Every value is treated as untrusted and re-validated/clipped; paths in the
 * result are workspace-relative and only reference real part files.
 */
export function readUploadExtraction(ctx, rawPath) {
  try {
    if (typeof rawPath !== 'string' || rawPath.length > 1000) return null;
    const base = rawPath.split('/').pop() || '';
    const idMatch = /^([0-9a-f]{12})-/.exec(base);
    if (!idMatch) return null;
    const id = idMatch[1];
    const workspace = stableWorkspace(tenantOf(ctx), userOf(ctx), conversationOf(ctx));
    const realWorkspace = fs.realpathSync(workspace);
    const uploadsDir = path.join(workspace, 'uploads');
    const dirStat = fs.lstatSync(uploadsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    const realUploads = fs.realpathSync(uploadsDir);
    if (!isInside(realWorkspace, realUploads)) return null;

    const partsDir = path.join(realUploads, 'parts', id);
    const partsStat = fs.lstatSync(partsDir);
    if (partsStat.isSymbolicLink() || !partsStat.isDirectory()) return null;
    const realPartsDir = fs.realpathSync(partsDir);
    if (!isInside(realUploads, realPartsDir)) return null;

    const metaPath = path.join(realPartsDir, '.meta.json');
    const metaStat = fs.lstatSync(metaPath);
    if (metaStat.isSymbolicLink() || !metaStat.isFile() || metaStat.size > MAX_PDF_META_BYTES) return null;
    const realMeta = fs.realpathSync(metaPath);
    if (!isInside(realPartsDir, realMeta)) return null;
    const meta = JSON.parse(fs.readFileSync(realMeta, 'utf8'));
    if (!meta || typeof meta !== 'object') return null;

    const status = ['extracted', 'empty', 'no_extractor', 'failed'].includes(meta.status)
      ? meta.status
      : 'failed';
    const num = (value, max) => (Number.isFinite(Number(value))
      ? Math.min(max, Math.max(0, Math.trunc(Number(value)))) : 0);
    const text = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
    const parts = [];
    if (Array.isArray(meta.parts)) {
      for (const part of meta.parts.slice(0, 20)) {
        if (!part || typeof part.file !== 'string' || !/^part-\d{3}\.txt$/.test(part.file)) continue;
        const partPath = path.join(realPartsDir, part.file);
        let partStat;
        try {
          partStat = fs.lstatSync(partPath);
        } catch {
          continue;
        }
        if (partStat.isSymbolicLink() || !partStat.isFile()) continue;
        let realPart;
        try {
          realPart = fs.realpathSync(partPath);
        } catch {
          continue;
        }
        if (!isInside(realPartsDir, realPart)) continue;
        parts.push({
          path: `uploads/parts/${id}/${part.file}`,
          file: part.file,
          pageStart: num(part.pageStart, 100000),
          pageEnd: num(part.pageEnd, 100000),
          chars: num(part.chars, 1000000),
        });
      }
    }
    return {
      id,
      status,
      pages: num(meta.pages, 100000),
      extractedPages: num(meta.extractedPages, 100000),
      chars: num(meta.chars, 10000000),
      truncated: Boolean(meta.truncated),
      truncatedPages: num(meta.truncatedPages, 100000),
      truncatedChars: Boolean(meta.truncatedChars),
      reason: text(meta.reason, 80),
      message: text(meta.message, 400),
      parts,
    };
  } catch {
    return null;
  }
}

export class UploadStore {
  /**
   * @param {{name?:string,mime?:string,dataBase64?:string}} input
   * @returns {{ok:true,file:{id:string,name:string,mime:string,size:number,path:string,relPath:string}}|{ok:false,error:string,message:string}}
   *   `path` and `relPath` are both workspace-relative (`uploads/...`), never
   *   a host absolute path (v68 P2-5).
   */
  async save(ctx, { name, mime, dataBase64 } = {}) {
    if (typeof dataBase64 !== 'string' || !dataBase64.trim()) {
      return { ok: false, error: 'INVALID_DATA', message: '缺少檔案內容（dataBase64）' };
    }
    let payload = dataBase64.trim();
    const comma = payload.indexOf('base64,');
    if (payload.startsWith('data:') && comma >= 0) payload = payload.slice(comma + 7);

    let buffer;
    try {
      buffer = Buffer.from(payload, 'base64');
    } catch {
      return { ok: false, error: 'INVALID_DATA', message: 'base64 解碼失敗' };
    }
    if (!buffer.length) {
      return { ok: false, error: 'EMPTY_FILE', message: '檔案內容為空' };
    }
    if (buffer.length > MAX_BYTES) {
      return { ok: false, error: 'FILE_TOO_LARGE', message: '檔案超過 8MB 上限' };
    }

    const rawName = typeof name === 'string' ? name : 'file';
    const base = rawName.split(/[\\/]/).pop() || 'file';
    const declaredMime = typeof mime === 'string' ? mime.slice(0, 120) : '';
    const sniffed = sniffImage(buffer);
    if (!sniffed && declaredMime.startsWith('image/')) {
      return { ok: false, error: 'UNSUPPORTED_IMAGE_FORMAT', message: '仅支持 PNG / JPEG / WebP / GIF 图片' };
    }
    const pdf = !sniffed && isPdfBuffer(buffer);
    if (!sniffed && !pdf && (declaredMime === 'application/pdf' || /\.pdf$/i.test(base))) {
      return { ok: false, error: 'INVALID_PDF', message: 'PDF 文件头无效（缺少 %PDF-）；请确认文件不是改名或伪造的 PDF' };
    }
    let safeName = base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'file';
    if (sniffed) {
      const stem = safeName.replace(/\.[A-Za-z0-9]{1,6}$/, '');
      safeName = `${stem || 'image'}${sniffed.ext}`;
    } else if (pdf && !/\.pdf$/i.test(safeName)) {
      const stem = safeName.replace(/\.[A-Za-z0-9]{1,6}$/, '');
      safeName = `${stem || 'document'}.pdf`;
    }
    const id = crypto.randomBytes(6).toString('hex');

    let workspace;
    let prepared;
    try {
      workspace = workspaceOf(ctx);
      prepared = prepareUploadsDir(workspace);
    } catch {
      prepared = null;
    }
    if (!prepared) {
      return { ok: false, error: 'WORKSPACE_FAILED', message: '無法定位或建立安全的上傳目錄' };
    }
    const dir = prepared.dir;
    const filePath = path.join(dir, `${id}-${safeName}`);
    // Random hidden tmp name in the same directory; then re-validate before rename.
    const tmpPath = path.join(dir, `.upload-${id}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    let tmpCreated = false;
    try {
      fs.writeFileSync(tmpPath, buffer, { mode: 0o600, flag: 'wx' });
      tmpCreated = true;
      // The agent may replace `uploads` with a symlink between check and write.
      const realWorkspaceNow = fs.realpathSync(workspace);
      const realDirNow = fs.realpathSync(dir);
      if (!isInside(realWorkspaceNow, realDirNow)) throw new Error('UPLOAD_DIR_OUTSIDE');
      const realTmp = fs.realpathSync(tmpPath);
      if (!isInside(realDirNow, realTmp)) throw new Error('UPLOAD_TMP_OUTSIDE');
      fs.renameSync(tmpPath, filePath);
      tmpCreated = false;
    } catch {
      if (tmpCreated) {
        try { fs.unlinkSync(tmpPath); } catch { /* best effort */ }
      }
      return { ok: false, error: 'WRITE_FAILED', message: '寫入檔案失敗' };
    }

    // v68 (DATA P2-5): never return the host absolute path to API clients.
    // `relPath` is workspace-relative (`uploads/<id>-<name>`); `path` is kept
    // for the existing web attachment flow but is now the same relative path,
    // so no `/home/...` or drive-letter path can leak. Callers that need an
    // absolute path must resolve it server-side from the ctx workspace.
    const relPath = path.relative(workspace, filePath).split(path.sep).join('/');
    // PDF: best-effort extraction into uploads/parts/<id>/part-NNN.txt. The
    // original PDF stays untouched; extraction failures never fail the upload.
    let pdfSummary;
    if (pdf) {
      try {
        const meta = await persistPdfExtraction(workspace, id, safeName, relPath, buffer);
        pdfSummary = publicPdfSummary(meta);
      } catch {
        pdfSummary = {
          status: 'failed',
          pages: 0,
          extractedPages: 0,
          chars: 0,
          truncated: false,
          truncatedPages: 0,
          truncatedChars: false,
          reason: 'EXTRACT_FAILED',
          message: 'PDF 文本抽取失败，已保留原始 PDF。',
          partCount: 0,
          parts: [],
        };
      }
    }
    return {
      ok: true,
      file: {
        id,
        name: safeName,
        displayName: base.slice(0, 200),
        mime: sniffed ? sniffed.mime : (pdf ? 'application/pdf' : declaredMime),
        kind: sniffed ? 'image' : (pdf ? 'pdf' : 'file'),
        size: buffer.length,
        path: relPath,
        relPath,
        ...(pdfSummary ? { pdf: pdfSummary } : {}),
      },
    };
  }
}
