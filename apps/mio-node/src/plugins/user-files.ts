import fs from 'node:fs';
import path from 'node:path';
import type { RequestCtx } from '../auth.ts';

const SAFE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.bmp']);

function safeSlug(raw: string): string {
  return String(raw || 'anon').toLowerCase().replace(/[^a-z0-9._-]+/g, '_').slice(0, 64) || 'anon';
}

export class UserFilesPlugin {
  private readonly baseDir: string;

  constructor(dataDir: string) {
    this.baseDir = path.join(path.resolve(dataDir), 'user-files');
  }

  private normalizeScope(raw: string): 'vault' | 'temp' {
    return String(raw || '').toLowerCase() === 'temp' ? 'temp' : 'vault';
  }

  private quotaFor(ctx: RequestCtx, scope: 'vault' | 'temp'): number {
    if (scope === 'temp') return ctx.isGuest ? 100 * 1024 * 1024 : 500 * 1024 * 1024;
    return ctx.isGuest ? 20 * 1024 * 1024 : 100 * 1024 * 1024;
  }

  private rootDir(ownerKey: string, scope: 'vault' | 'temp'): string {
    const dir = path.join(this.baseDir, safeSlug(ownerKey), scope);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private resolveSafePath(ownerKey: string, scope: 'vault' | 'temp', relPath: string): { root: string; full: string; rel: string } | null {
    const root = this.rootDir(ownerKey, scope);
    const cleaned = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const full = path.resolve(root, cleaned);
    if (full !== root && !full.startsWith(root + path.sep)) return null;
    const rel = path.relative(root, full).replace(/\\/g, '/');
    return { root, full, rel };
  }

  private calcDirStats(dir: string): { usedBytes: number; fileCount: number } {
    let usedBytes = 0;
    let fileCount = 0;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          const sub = this.calcDirStats(p);
          usedBytes += sub.usedBytes;
          fileCount += sub.fileCount;
        } else if (ent.isFile()) {
          fileCount += 1;
          try { usedBytes += fs.statSync(p).size; } catch {}
        }
      }
    } catch {}
    return { usedBytes, fileCount };
  }

  private calcDirBytes(dir: string): number {
    return this.calcDirStats(dir).usedBytes;
  }

  private getStorageSummary(ctx: RequestCtx) {
    const mode = ctx.isGuest ? 'guest' : 'account';
    const vStats = this.calcDirStats(this.rootDir(ctx.ownerKey, 'vault'));
    const tStats = this.calcDirStats(this.rootDir(ctx.ownerKey, 'temp'));
    return {
      vault: { ...vStats, quotaBytes: this.quotaFor(ctx, 'vault'), mode },
      temp: { ...tStats, quotaBytes: this.quotaFor(ctx, 'temp'), mode },
    };
  }

  private buildBreadcrumbs(relPath: string): Array<{ name: string; path: string }> {
    const crumbs: Array<{ name: string; path: string }> = [{ name: '', path: '' }];
    if (!relPath) return crumbs;
    let acc = '';
    for (const seg of relPath.split('/').filter(Boolean)) {
      acc = acc ? `${acc}/${seg}` : seg;
      crumbs.push({ name: seg, path: acc });
    }
    return crumbs;
  }

  private collectEntries(root: string, dir: string, scope: 'vault' | 'temp', recursive: boolean, out: any[]): void {
    let list: fs.Dirent[] = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const now = Date.now();
    for (const ent of list) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      let st: fs.Stats | null = null;
      try { st = fs.statSync(full); } catch {}
      const isDir = ent.isDirectory();
      const ext = isDir ? '' : path.extname(ent.name).toLowerCase();
      const mtimeMs = st?.mtimeMs || now;
      let childCount = 0;
      if (isDir) {
        try { childCount = fs.readdirSync(full).length; } catch {}
      }
      const remainingSec = !isDir && scope === 'temp'
        ? Math.max(0, Math.round((24 * 3600 * 1000 - (now - mtimeMs)) / 1000))
        : null;
      out.push({
        name: ent.name,
        path: rel,
        scope,
        isDir,
        kind: isDir ? 'dir' : 'file',
        type: isDir ? 'dir' : 'file',
        ext,
        isImage: !isDir && IMAGE_EXTS.has(ext),
        childCount,
        size: isDir ? 0 : (st?.size || 0),
        mtime: mtimeMs,
        updatedAt: mtimeMs,
        modifiedAt: new Date(mtimeMs).toISOString(),
        remainingSec,
        mime: isDir ? '' : (SAFE_MIME[ext] || 'application/octet-stream'),
      });
      if (isDir && recursive) {
        this.collectEntries(root, full, scope, true, out);
      }
    }
  }

  list(ctx: RequestCtx, scopeRaw: string, relPath = '', recursive = false) {
    const scope = this.normalizeScope(scopeRaw);
    const resolved = this.resolveSafePath(ctx.ownerKey, scope, relPath);
    if (!resolved) return { status: 400, body: { ok: false, error: 'INVALID_PATH' } };
    const entries: any[] = [];
    if (fs.existsSync(resolved.full) && fs.statSync(resolved.full).isDirectory()) {
      this.collectEntries(resolved.root, resolved.full, scope, recursive, entries);
    }
    const storage = this.getStorageSummary(ctx);
    const activeInfo = storage[scope];
    return {
      status: 200,
      body: {
        ok: true,
        scope,
        path: resolved.rel,
        breadcrumbs: this.buildBreadcrumbs(resolved.rel),
        entries,
        files: entries,
        storage,
        usedBytes: activeInfo.usedBytes,
        quotaBytes: activeInfo.quotaBytes,
      },
    };
  }

  mkdir(ctx: RequestCtx, scopeRaw: string, relPath: string) {
    const scope = this.normalizeScope(scopeRaw);
    const resolved = this.resolveSafePath(ctx.ownerKey, scope, relPath);
    if (!resolved || !resolved.rel) return { status: 400, body: { ok: false, error: 'INVALID_PATH' } };
    fs.mkdirSync(resolved.full, { recursive: true });
    return { status: 200, body: { ok: true, scope, path: resolved.rel } };
  }

  upload(ctx: RequestCtx, body: Record<string, any>) {
    const scope = this.normalizeScope(String(body.scope || 'vault'));
    const filename = path.basename(String(body.filename || body.name || `file-${Date.now()}`));
    const folder = String(body.folder || body.path || body.dir || '').replace(/^\/+/, '');
    const rel = folder ? `${folder}/${filename}` : filename;
    const resolved = this.resolveSafePath(ctx.ownerKey, scope, rel);
    if (!resolved) return { status: 400, body: { ok: false, error: 'INVALID_PATH' } };
    let buf: Buffer;
    if (typeof body.contentBase64 === 'string') buf = Buffer.from(body.contentBase64, 'base64');
    else if (typeof body.dataUrl === 'string' && body.dataUrl.includes(',')) buf = Buffer.from(body.dataUrl.split(',')[1], 'base64');
    else buf = Buffer.from(String(body.content ?? ''), 'utf8');
    const used = this.calcDirBytes(resolved.root);
    const quota = this.quotaFor(ctx, scope);
    if (used + buf.length > quota) {
      const fmt = (b: number) => (b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : `${(b / 1024).toFixed(1)} KB`);
      return {
        status: 413,
        body: {
          ok: false,
          error: 'QUOTA_EXCEEDED',
          message: `存储空间不足：当前已用 ${fmt(used)} / 配额 ${fmt(quota)}，无法上传该文件（${fmt(buf.length)}）。`,
          usedBytes: used,
          quotaBytes: quota,
        },
      };
    }
    fs.mkdirSync(path.dirname(resolved.full), { recursive: true });
    fs.writeFileSync(resolved.full, buf);
    return {
      status: 201,
      body: { ok: true, scope, entry: { name: filename, path: resolved.rel, size: buf.length, scope }, path: resolved.rel, name: filename, size: buf.length },
    };
  }

  readText(ctx: RequestCtx, scopeRaw: string, relPath: string, opts?: { offset?: number; limit?: number }) {
    const scope = this.normalizeScope(scopeRaw);
    const resolved = this.resolveSafePath(ctx.ownerKey, scope, relPath);
    if (!resolved || !fs.existsSync(resolved.full) || !fs.statSync(resolved.full).isFile()) {
      return { status: 404, body: { ok: false, error: 'FILE_NOT_FOUND' } };
    }
    const raw = fs.readFileSync(resolved.full, 'utf8');
    if (opts && (opts.offset !== undefined || opts.limit !== undefined)) {
      const totalChars = raw.length;
      const offset = Math.max(0, Math.min(totalChars, Math.floor(Number(opts.offset || 0) || 0)));
      const limit = Math.max(1, Math.min(64 * 1024, Math.floor(Number(opts.limit || 24576) || 24576)));
      const content = raw.slice(offset, offset + limit);
      return {
        status: 200,
        body: {
          ok: true,
          scope,
          path: resolved.rel,
          content,
          totalChars,
          offset,
          returnedChars: content.length,
          hasMore: offset + content.length < totalChars,
        },
      };
    }
    const content = raw.slice(0, 64 * 1024);
    return { status: 200, body: { ok: true, scope, path: resolved.rel, content, totalChars: raw.length, hasMore: raw.length > content.length } };
  }

  search(ctx: RequestCtx, scopeRaw: string, query: string) {
    const scope = this.normalizeScope(scopeRaw);
    const root = this.rootDir(ctx.ownerKey, scope);
    const entries: any[] = [];
    this.collectEntries(root, root, scope, true, entries);
    const q = String(query || '').trim().toLowerCase();
    const hits = entries.filter((e) => !q || String(e.name).toLowerCase().includes(q) || String(e.path).toLowerCase().includes(q));
    return { status: 200, body: { ok: true, scope, hits, entries: hits, files: hits } };
  }

  rename(ctx: RequestCtx, scopeRaw: string, oldRel: string, newRel: string) {
    const scope = this.normalizeScope(scopeRaw);
    const src = this.resolveSafePath(ctx.ownerKey, scope, oldRel);
    const dst = this.resolveSafePath(ctx.ownerKey, scope, newRel);
    if (!src || !dst || !src.rel || !dst.rel || !fs.existsSync(src.full)) {
      return { status: 400, body: { ok: false, error: 'INVALID_RENAME' } };
    }
    fs.mkdirSync(path.dirname(dst.full), { recursive: true });
    fs.renameSync(src.full, dst.full);
    return { status: 200, body: { ok: true, scope, path: dst.rel } };
  }

  promote(ctx: RequestCtx, relPath: string, newName?: string, vaultFolder = '') {
    const src = this.resolveSafePath(ctx.ownerKey, 'temp', relPath);
    if (!src || !fs.existsSync(src.full) || !fs.statSync(src.full).isFile()) {
      return { status: 404, body: { ok: false, error: 'FILE_NOT_FOUND' } };
    }
    const targetName = path.basename(String(newName || src.rel));
    const folder = String(vaultFolder || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const dstRel = folder ? `${folder}/${targetName}` : targetName;
    const dst = this.resolveSafePath(ctx.ownerKey, 'vault', dstRel);
    if (!dst) return { status: 400, body: { ok: false, error: 'INVALID_PATH' } };
    fs.mkdirSync(path.dirname(dst.full), { recursive: true });
    fs.copyFileSync(src.full, dst.full);
    return { status: 200, body: { ok: true, scope: 'vault', path: dst.rel } };
  }

  remove(ctx: RequestCtx, scopeRaw: string, relPath: string) {
    const scope = this.normalizeScope(scopeRaw);
    const resolved = this.resolveSafePath(ctx.ownerKey, scope, relPath);
    if (!resolved || !resolved.rel || !fs.existsSync(resolved.full)) {
      return { status: 404, body: { ok: false, error: 'FILE_NOT_FOUND' } };
    }
    fs.rmSync(resolved.full, { recursive: true, force: true });
    return { status: 200, body: { ok: true, deleted: true, scope, path: resolved.rel } };
  }

  statFile(ownerKey: string, scopeRaw: 'vault' | 'temp', relPath: string): { exists: boolean; expired?: boolean; size?: number; mtimeMs?: number } {
    const scope = this.normalizeScope(scopeRaw);
    const cleaned = String(relPath || '').trim();
    if (!cleaned) return { exists: false };
    const resolved = this.resolveSafePath(ownerKey, scope, cleaned);
    if (!resolved || !resolved.rel) return { exists: false };
    try {
      if (!fs.existsSync(resolved.full)) return { exists: false };
      const st = fs.statSync(resolved.full);
      if (!st.isFile()) return { exists: false };
      const expired = scope === 'temp' && (Date.now() - st.mtimeMs >= 24 * 3600 * 1000);
      if (expired) return { exists: false, expired: true, size: st.size, mtimeMs: st.mtimeMs };
      return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      return { exists: false };
    }
  }

  readBinary(ctx: RequestCtx, scopeRaw: string, relPath: string): { ok: true; data: Buffer; mime: string; name: string } | { ok: false; status: number; error: string } {
    const scope = this.normalizeScope(scopeRaw);
    const resolved = this.resolveSafePath(ctx.ownerKey, scope, relPath);
    if (!resolved || !fs.existsSync(resolved.full) || !fs.statSync(resolved.full).isFile()) {
      return { ok: false, status: 404, error: 'FILE_NOT_FOUND' };
    }
    const ext = path.extname(resolved.full).toLowerCase();
    return {
      ok: true,
      data: fs.readFileSync(resolved.full),
      mime: SAFE_MIME[ext] || 'application/octet-stream',
      name: path.basename(resolved.full),
    };
  }
}
