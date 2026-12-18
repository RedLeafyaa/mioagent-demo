// Per-conversation file uploads. Files are written INSIDE the conversation's
// agent workspace (uploads/ subdir) so the agent can read them with its fs
// tools; the gateway is the only writer.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stableWorkspace } from '../agent-core/agent-runner.js';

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

export class UploadStore {
  /**
   * @param {{name?:string,mime?:string,dataBase64?:string}} input
   * @returns {{ok:true,file:{id:string,name:string,mime:string,size:number,path:string,relPath:string}}|{ok:false,error:string,message:string}}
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
    if (sniffed) {
      // Only PNG/JPEG/GIF/WebP can be handed to read_image; anything else that
      // claims to be an image is rejected instead of wasting an agent turn.
      const looksLikeImage = declaredMime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|heic|heif|tiff?|svg)$/i.test(base);
      if (!looksLikeImage && declaredMime && !declaredMime.startsWith('image/')) {
        // A non-image declared as something else but with image magic: treat as image anyway.
      }
    } else if (declaredMime.startsWith('image/')) {
      return { ok: false, error: 'UNSUPPORTED_IMAGE_FORMAT', message: '仅支持 PNG / JPEG / WebP / GIF 图片' };
    }
    let safeName = base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'file';
    if (sniffed) {
      const stem = safeName.replace(/\.[A-Za-z0-9]{1,6}$/, '');
      safeName = `${stem || 'image'}${sniffed.ext}`;
    }
    const id = crypto.randomBytes(6).toString('hex');

    let workspace;
    try {
      workspace = stableWorkspace(ctx.userId || 'default', ctx.conversationId || 'default');
    } catch {
      return { ok: false, error: 'WORKSPACE_FAILED', message: '無法定位工作區' };
    }
    const dir = path.join(workspace, 'uploads');
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      return { ok: false, error: 'WORKSPACE_FAILED', message: '無法建立上傳目錄' };
    }
    const filePath = path.join(dir, `${id}-${safeName}`);
    try {
      fs.writeFileSync(filePath, buffer, { mode: 0o600 });
    } catch {
      return { ok: false, error: 'WRITE_FAILED', message: '寫入檔案失敗' };
    }

    return {
      ok: true,
      file: {
        id,
        name: safeName,
        displayName: base.slice(0, 200),
        mime: sniffed ? sniffed.mime : declaredMime,
        kind: sniffed ? 'image' : 'file',
        size: buffer.length,
        path: filePath,
        relPath: path.relative(workspace, filePath),
      },
    };
  }
}
