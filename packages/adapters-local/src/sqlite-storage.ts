import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StorageAdapter, TenantContext } from '../../shared-protocol/src/index.ts';

export class SqliteStorageAdapter implements StorageAdapter {
  readonly driverName = 'sqlite';
  private db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mio_kv (
        tenant_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, namespace, key)
      );
      CREATE INDEX IF NOT EXISTS idx_mio_kv_ns ON mio_kv (tenant_id, namespace);
    `);
  }

  private tenant(ctx?: TenantContext): string {
    return ctx?.tenantId || 'default';
  }

  async get<T = unknown>(namespace: string, key: string, ctx?: TenantContext): Promise<T | null> {
    const stmt = this.db.prepare(
      'SELECT value_json FROM mio_kv WHERE tenant_id = ? AND namespace = ? AND key = ?'
    );
    const row = stmt.get(this.tenant(ctx), namespace, key) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : null;
  }

  async set<T = unknown>(namespace: string, key: string, value: T, ctx?: TenantContext): Promise<void> {
    const stmt = this.db.prepare(`
      INSERT INTO mio_kv (tenant_id, namespace, key, value_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, namespace, key)
      DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `);
    stmt.run(this.tenant(ctx), namespace, key, JSON.stringify(value), new Date().toISOString());
  }

  async delete(namespace: string, key: string, ctx?: TenantContext): Promise<boolean> {
    const stmt = this.db.prepare(
      'DELETE FROM mio_kv WHERE tenant_id = ? AND namespace = ? AND key = ?'
    );
    const res = stmt.run(this.tenant(ctx), namespace, key);
    return Number(res.changes) > 0;
  }

  async listKeys(namespace: string, prefix = '', ctx?: TenantContext): Promise<string[]> {
    const stmt = this.db.prepare(
      'SELECT key FROM mio_kv WHERE tenant_id = ? AND namespace = ? AND key LIKE ? ORDER BY key ASC'
    );
    const rows = stmt.all(this.tenant(ctx), namespace, `${prefix}%`) as Array<{ key: string }>;
    return rows.map((r) => r.key);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}