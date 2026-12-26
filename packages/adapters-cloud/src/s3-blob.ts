import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PullResult, SessionBlobStore } from '../../shared-protocol/src/index.ts';

export interface S3ObjectClientLike {
  headObject(bucket: string, key: string): Promise<{ etag: string } | null>;
  getObject(bucket: string, key: string): Promise<{ body: Buffer; etag: string } | null>;
  putObject(bucket: string, key: string, body: Buffer): Promise<{ etag: string }>;
  signGetUrl(bucket: string, key: string, ttlSec: number): Promise<string>;
}

/**
 * Storage-Compute Separation (Pull -> Run -> Push) over MinIO / OSS / S3.
 * Syncs `session.v4.jsonl.zstd` to unified `/tmp/mio-sessions/<conv_id>` with ETag hot-cache skip.
 */
export class S3SessionBlobStore implements SessionBlobStore {
  readonly driverName = 's3';
  private client: S3ObjectClientLike;
  private bucket: string;

  constructor(client: S3ObjectClientLike, bucket = 'mioagent-sessions') {
    this.client = client;
    this.bucket = bucket;
  }

  private sessionKey(convId: string): string {
    return `sessions/${convId.replace(/[^A-Za-z0-9_.-]/g, '_')}/session.v4.jsonl.zstd`;
  }

  async pullSession(convId: string, localTargetDir: string, localEtag?: string): Promise<PullResult> {
    fs.mkdirSync(localTargetDir, { recursive: true });
    const key = this.sessionKey(convId);
    const head = await this.client.headObject(this.bucket, key);
    if (!head) {
      return { etag: 'empty', skipped: true, localDir: localTargetDir };
    }
    if (localEtag && localEtag === head.etag) {
      return { etag: head.etag, skipped: true, localDir: localTargetDir };
    }
    const obj = await this.client.getObject(this.bucket, key);
    if (!obj) {
      return { etag: 'empty', skipped: true, localDir: localTargetDir };
    }
    fs.writeFileSync(path.join(localTargetDir, 'session.v4.jsonl.zstd'), obj.body);
    return { etag: obj.etag, skipped: false, localDir: localTargetDir };
  }

  async pushSession(convId: string, localSourceDir: string): Promise<{ etag: string }> {
    const filePath = path.join(localSourceDir, 'session.v4.jsonl.zstd');
    const body = fs.existsSync(filePath) ? fs.readFileSync(filePath) : Buffer.alloc(0);
    const res = await this.client.putObject(this.bucket, this.sessionKey(convId), body);
    return { etag: res.etag || crypto.createHash('sha256').update(body).digest('hex').slice(0, 16) };
  }

  async getFileSignedUrl(tenantId: string, fileKey: string, ttlSec = 300): Promise<string> {
    const safeTenant = tenantId.replace(/[^A-Za-z0-9_.-]/g, '_');
    const safeFile = fileKey.replace(/^\/+/, '');
    return this.client.signGetUrl(this.bucket, `tenants/${safeTenant}/${safeFile}`, ttlSec);
  }
}