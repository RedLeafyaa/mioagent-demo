import type { AuditEntry, SandboxRuntimeType, TenantContext } from './types.ts';

export interface StorageAdapter {
  readonly driverName: string;
  get<T = unknown>(namespace: string, key: string, ctx?: TenantContext): Promise<T | null>;
  set<T = unknown>(namespace: string, key: string, value: T, ctx?: TenantContext): Promise<void>;
  delete(namespace: string, key: string, ctx?: TenantContext): Promise<boolean>;
  listKeys(namespace: string, prefix?: string, ctx?: TenantContext): Promise<string[]>;
  close?(): Promise<void>;
}

export interface BusEvent {
  id: string;
  channel: string;
  type: string;
  payload: Record<string, unknown>;
  timestamp: string;
}

export interface EventBusAdapter {
  readonly driverName: string;
  publish(channel: string, type: string, payload: Record<string, unknown>): Promise<BusEvent>;
  getHistory(channel: string, afterEventId?: string): Promise<BusEvent[]>;
  subscribe(channel: string, onEvent: (ev: BusEvent) => void): () => void;
  acquireSessionLock(convId: string, ttlMs: number): Promise<string | null>;
  releaseSessionLock(convId: string, token: string): Promise<boolean>;
  close?(): Promise<void>;
}

export interface PullResult {
  etag: string;
  skipped: boolean;
  localDir: string;
}

export interface SessionBlobStore {
  readonly driverName: string;
  pullSession(convId: string, localTargetDir: string, localEtag?: string): Promise<PullResult>;
  pushSession(convId: string, localSourceDir: string): Promise<{ etag: string }>;
  getFileSignedUrl(tenantId: string, fileKey: string, ttlSec?: number): Promise<string>;
}

export interface SandboxCreateOptions {
  image: string;
  memoryMb: number;
  vcpu: number;
  workDir?: string;
  networkEnabled?: boolean;
  tenantId: string;
  ownerKey: string;
}

export interface SandboxExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

export interface SandboxRuntimeDriver {
  readonly type: SandboxRuntimeType;
  create(sessionId: string, opts: SandboxCreateOptions): Promise<string>;
  exec(sandboxId: string, cmd: string[], timeoutMs: number): Promise<SandboxExecResult>;
  destroy(sandboxId: string): Promise<void>;
}

export interface SandboxProvider {
  readonly mode: 'local' | 'remote' | 'disabled';
  readonly driverType: SandboxRuntimeType;
  runScript(
    ctx: TenantContext,
    convId: string,
    cmd: string[],
    opts?: { image?: string; memoryMb?: number; timeoutMs?: number }
  ): Promise<SandboxExecResult>;
}

export interface AuthAdapter {
  readonly driverName: string;
  authenticate(headers: Record<string, string | string[] | undefined>): Promise<TenantContext | null>;
}

export interface AuditLogger {
  record(entry: Omit<AuditEntry, 'id' | 'timestamp'>): Promise<void>;
}