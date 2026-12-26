import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PullResult, SessionBlobStore } from '../../shared-protocol/src/index.ts';

function sanitizeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, '_');
}

function hashDir(dir: string): string {
  if (!fs.existsSync(dir)) return 'empty';
  const h = crypto.createHash('sha256');
  const entries = fs.readdirSync(dir).sort();
  for (const name of entries) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isFile()) {
      h.update(name).update(fs.readFileSync(p));
    }
  }
  return h.digest('hex').slice(0, 16);
}

export class LocalSessionBlobStore implements SessionBlobStore {
  readonly driverName = 'local';
  private storeRoot: string;

  constructor(storeRoot: string) {
    this.storeRoot = path.resolve(storeRoot);
    fs.mkdirSync(this.storeRoot, { recursive: true });
  }

  async pullSession(convId: string, localTargetDir: string, localEtag?: string): Promise<PullResult> {
    const remoteDir = path.join(this.storeRoot, 'sessions', sanitizeId(convId));
    fs.mkdirSync(localTargetDir, { recursive: true });
    if (!fs.existsSync(remoteDir)) {
      return { etag: 'empty', skipped: true, localDir: localTargetDir };
    }
    const remoteEtag = hashDir(remoteDir);
    if (localEtag && localEtag === remoteEtag) {
      return { etag: remoteEtag, skipped: true, localDir: localTargetDir };
    }
    for (const name of fs.readdirSync(remoteDir)) {
      const src = path.join(remoteDir, name);
      if (fs.statSync(src).isFile()) {
        fs.copyFileSync(src, path.join(localTargetDir, name));
      }
    }
    return { etag: remoteEtag, skipped: false, localDir: localTargetDir };
  }

  async pushSession(convId: string, localSourceDir: string): Promise<{ etag: string }> {
    const remoteDir = path.join(this.storeRoot, 'sessions', sanitizeId(convId));
    fs.mkdirSync(remoteDir, { recursive: true });
    if (fs.existsSync(localSourceDir)) {
      for (const name of fs.readdirSync(localSourceDir)) {
        const src = path.join(localSourceDir, name);
        if (fs.statSync(src).isFile()) {
          fs.copyFileSync(src, path.join(remoteDir, name));
        }
      }
    }
    return { etag: hashDir(remoteDir) };
  }

  async getFileSignedUrl(tenantId: string, fileKey: string, ttlSec = 300): Promise<string> {
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const sig = crypto.createHash('sha256').update(`${tenantId}:${fileKey}:${exp}`).digest('hex').slice(0, 16);
    return `/api/v4/files/${encodeURIComponent(tenantId)}/${encodeURIComponent(fileKey)}?exp=${exp}&sig=${sig}`;
  }
}