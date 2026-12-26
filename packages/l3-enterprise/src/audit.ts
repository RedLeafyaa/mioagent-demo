import crypto from 'node:crypto';
import type { AuditEntry, AuditLogger, StorageAdapter } from '../../shared-protocol/src/index.ts';

export class StructuredAuditLogger implements AuditLogger {
  private storage: StorageAdapter;
  private enabled: boolean;

  constructor(storage: StorageAdapter, enabled = true) {
    this.storage = storage;
    this.enabled = enabled;
  }

  async record(entry: Omit<AuditEntry, 'id' | 'timestamp'>): Promise<void> {
    if (!this.enabled) return;
    const full: AuditEntry = {
      id: `aud_${crypto.randomBytes(6).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    await this.storage.set('audit', `${full.timestamp}_${full.id}`, full, {
      tenantId: entry.tenantId,
      userId: entry.userId,
      ownerKey: `${entry.tenantId}:${entry.userId}`,
      workspaceId: 'default',
      roles: ['system'],
    });
  }
}