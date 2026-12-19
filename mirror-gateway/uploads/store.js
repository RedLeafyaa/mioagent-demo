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
import { ensureWorkspaceDir } from '../agent-core/agent-runner.js';

const MAX_BYTES = 8 * 1024 * 1024;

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

export class UploadStore {
  /**
   * @param {{name?:string,mime?:string,dataBase64?:string}} input
   * @returns {{ok:true,file:{id:string,name:string,mime:string,size:number,path:string,relPath:string}}|{ok:false,error:string,message:string}}
   *   `path` and `relPath` are both workspace-relative (`uploads/...`), never
   *   a host absolute path (v68 P2-5).
   */
  save(ctx, { name, mime, dataBase64 } = {}) {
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
    let safeName = base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'file';
    if (sniffed) {
      const stem = safeName.replace(/\.[A-Za-z0-9]{1,6}$/, '');
      safeName = `${stem || 'image'}${sniffed.ext}`;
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
    return {
      ok: true,
      file: {
        id,
        name: safeName,
        displayName: base.slice(0, 200),
        mime: sniffed ? sniffed.mime : declaredMime,
        kind: sniffed ? 'image' : 'file',
        size: buffer.length,
        path: relPath,
        relPath,
      },
    };
  }
}
