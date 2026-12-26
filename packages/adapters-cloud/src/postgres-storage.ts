import type { StorageAdapter, TenantContext } from '../../shared-protocol/src/index.ts';

export interface PgPoolLike {
  connect(): Promise<{
    query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number }>;
    release(): void;
  }>;
  end?(): Promise<void>;
}

/** DDL for Enterprise Multi-Tenant PostgreSQL with Row-Level Security (RLS) */
export const POSTGRES_RLS_DDL = `
CREATE TABLE IF NOT EXISTS mio_kv (
  tenant_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, namespace, key)
);
CREATE INDEX IF NOT EXISTS idx_mio_kv_ns ON mio_kv (tenant_id, namespace);
ALTER TABLE mio_kv ENABLE ROW LEVEL SECURITY;
ALTER TABLE mio_kv FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mio_kv_tenant_isolation ON mio_kv;
CREATE POLICY mio_kv_tenant_isolation ON mio_kv
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`.trim();

export class PostgresStorageAdapter implements StorageAdapter {
  readonly driverName = 'postgres';
  private pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  private async withTenant<R>(
    ctx: TenantContext | undefined,
    fn: (q: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number }>) => Promise<R>
  ): Promise<R> {
    const client = await this.pool.connect();
    const tenantId = ctx?.tenantId || 'default';
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await fn((sql, params) => client.query(sql, params));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async get<T = unknown>(namespace: string, key: string, ctx?: TenantContext): Promise<T | null> {
    return this.withTenant(ctx, async (q) => {
      const res = await q('SELECT value_json FROM mio_kv WHERE namespace = $1 AND key = $2', [namespace, key]);
      return res.rows[0] ? (res.rows[0].value_json as T) : null;
    });
  }

  async set<T = unknown>(namespace: string, key: string, value: T, ctx?: TenantContext): Promise<void> {
    const tenantId = ctx?.tenantId || 'default';
    await this.withTenant(ctx, async (q) => {
      await q(
        `INSERT INTO mio_kv (tenant_id, namespace, key, value_json, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW())
         ON CONFLICT (tenant_id, namespace, key)
         DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
        [tenantId, namespace, key, JSON.stringify(value)]
      );
    });
  }

  async delete(namespace: string, key: string, ctx?: TenantContext): Promise<boolean> {
    return this.withTenant(ctx, async (q) => {
      const res = await q('DELETE FROM mio_kv WHERE namespace = $1 AND key = $2', [namespace, key]);
      return (res.rowCount ?? 0) > 0;
    });
  }

  async listKeys(namespace: string, prefix = '', ctx?: TenantContext): Promise<string[]> {
    return this.withTenant(ctx, async (q) => {
      const res = await q(
        'SELECT key FROM mio_kv WHERE namespace = $1 AND key LIKE $2 ORDER BY key ASC',
        [namespace, `${prefix}%`]
      );
      return res.rows.map((r) => String(r.key));
    });
  }

  async close(): Promise<void> {
    await this.pool.end?.();
  }
}