import crypto from 'node:crypto';
import type http from 'node:http';
import path from 'node:path';
import type {
  AuditLogger, AuthAdapter, ConversationRecord, EventBusAdapter,
  MioConfig, SandboxProvider, SessionBlobStore, StorageAdapter, TenantContext,
} from '../../shared-protocol/src/index.ts';
import {
  DockerRuntimeDriver, LocalSandboxProvider, LocalSessionBlobStore,
  MemoryEventBusAdapter, NoopRuntimeDriver, SqliteStorageAdapter,
} from '../../adapters-local/src/index.ts';
import { KataMicroVmDriver, RemoteSandboxProvider } from '../../adapters-cloud/src/index.ts';
import { DshWorkerPool } from '../../l1-dsh-pool/src/index.ts';
import { LocalAuthAdapter, OidcAuthAdapter, RbacEngine, StructuredAuditLogger } from '../../l3-enterprise/src/index.ts';
import { buildKernelHttpServer } from './http-server.ts';

export interface KernelDeps {
  config: MioConfig;
  storage?: StorageAdapter;
  eventBus?: EventBusAdapter;
  blobStore?: SessionBlobStore;
  sandboxProvider?: SandboxProvider;
  auth?: AuthAdapter;
  rbac?: RbacEngine;
  audit?: AuditLogger;
  dshPool?: DshWorkerPool;
}

export class MioKernel {
  readonly config: MioConfig;
  readonly storage: StorageAdapter;
  readonly eventBus: EventBusAdapter;
  readonly blobStore: SessionBlobStore;
  readonly sandboxProvider: SandboxProvider;
  readonly auth: AuthAdapter;
  readonly rbac: RbacEngine;
  readonly audit: AuditLogger;
  readonly dshPool: DshWorkerPool;
  private localEtags = new Map<string, string>();
  private server: http.Server | null = null;

  constructor(deps: KernelDeps) {
    this.config = deps.config;
    this.storage = deps.storage ?? new SqliteStorageAdapter(path.join(this.config.dataDir, 'mio.sqlite'));
    this.eventBus = deps.eventBus ?? new MemoryEventBusAdapter();
    this.blobStore = deps.blobStore ?? new LocalSessionBlobStore(path.join(this.config.dataDir, 'blobs'));
    this.sandboxProvider = deps.sandboxProvider ?? this.buildDefaultSandboxProvider();
    this.auth = deps.auth ?? (this.config.authDriver === 'oidc' ? new OidcAuthAdapter() : new LocalAuthAdapter());
    this.rbac = deps.rbac ?? new RbacEngine([
      { role: 'member', resourcePrefix: 'conv:', actions: ['read', 'write'] },
      { role: 'member', resourcePrefix: 'biz__', actions: ['invoke'] },
      { role: 'member', resourcePrefix: 'sandbox:', actions: ['exec'] },
      { role: 'employee', resourcePrefix: 'conv:', actions: ['read', 'write'] },
      { role: 'employee', resourcePrefix: 'biz__oa', actions: ['invoke'] },
      { role: 'employee', resourcePrefix: 'sandbox:', actions: ['exec'] },
    ]);
    this.audit = deps.audit ?? new StructuredAuditLogger(this.storage, this.config.features.auditLog);
    this.dshPool = deps.dshPool ?? new DshWorkerPool(this.config.dshPoolSize);
  }

  private buildDefaultSandboxProvider(): SandboxProvider {
    if (!this.config.features.scriptSandbox || this.config.sandboxDriver === 'none') {
      return new LocalSandboxProvider(new NoopRuntimeDriver());
    }
    if (this.config.sandboxGatewayUrl) {
      return new RemoteSandboxProvider(this.config.sandboxGatewayUrl, this.config.sandboxDriver);
    }
    if (this.config.sandboxDriver === 'firecracker' || this.config.sandboxDriver === 'cloud-hypervisor') {
      return new LocalSandboxProvider(new KataMicroVmDriver(this.config.sandboxDriver));
    }
    return new LocalSandboxProvider(new DockerRuntimeDriver());
  }

  async runConversationTurn(
    ctx: TenantContext,
    convId: string,
    userText: string,
    toolCall?: { serverUrl: string; tool: string; args?: Record<string, unknown> }
  ): Promise<{ conversation: ConversationRecord; reply: string; blobSkipped: boolean }> {
    const lockToken = await this.eventBus.acquireSessionLock(convId, 30_000);
    if (!lockToken) throw new Error('SESSION_LOCKED');
    const localDir = path.join(this.config.sessionTempRoot, convId.replace(/[^A-Za-z0-9_.-]/g, '_'));
    try {
      const pull = await this.blobStore.pullSession(convId, localDir, this.localEtags.get(convId));
      const storageKey = `${ctx.ownerKey}:${convId}`;
      const existing = await this.storage.get<ConversationRecord>('conversations', storageKey, ctx);
      const now = new Date().toISOString();
      const conv: ConversationRecord = existing ?? {
        convId, tenantId: ctx.tenantId, ownerKey: ctx.ownerKey,
        workspaceId: this.config.features.multiWorkspace ? ctx.workspaceId : 'default',
        title: userText.slice(0, 48) || 'New Conversation',
        createdAt: now, updatedAt: now, messages: [],
      };
      conv.messages.push({ id: `m_${crypto.randomBytes(4).toString('hex')}`, role: 'user', content: userText, createdAt: now });
      await this.eventBus.publish(`conv:${convId}`, 'turn.started', { convId, ownerKey: ctx.ownerKey });

      let reply = `[MioAgent v4 (${this.config.profile})] Received: ${userText}`;
      if (toolCall) {
        const resp = await fetch(`${toolCall.serverUrl.replace(/\/+$/, '')}/mcp/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-mio-tenant-id': ctx.tenantId,
            'x-mio-user-id': ctx.userId,
            'x-mio-roles': ctx.roles.join(','),
          },
          body: JSON.stringify({ tool: toolCall.tool, arguments: toolCall.args ?? {} }),
        });
        reply = JSON.stringify(await resp.json());
      }

      conv.messages.push({ id: `m_${crypto.randomBytes(4).toString('hex')}`, role: 'assistant', content: reply, createdAt: new Date().toISOString() });
      conv.updatedAt = new Date().toISOString();
      await this.storage.set('conversations', storageKey, conv, ctx);
      const pushed = await this.blobStore.pushSession(convId, localDir);
      this.localEtags.set(convId, pushed.etag);
      await this.eventBus.publish(`conv:${convId}`, 'turn.completed', { convId, reply });
      await this.audit.record({
        tenantId: ctx.tenantId, userId: ctx.userId,
        action: 'conversation.turn', resource: `conv:${convId}`, status: 'ok',
        detail: { profile: this.config.profile },
      });
      return { conversation: conv, reply, blobSkipped: pull.skipped };
    } finally {
      await this.eventBus.releaseSessionLock(convId, lockToken);
    }
  }

  async listen(port = this.config.port, host = this.config.host): Promise<{ port: number; host: string }> {
    this.server = buildKernelHttpServer(this);
    await new Promise<void>((resolve) => this.server!.listen(port, host, resolve));
    const addr = this.server.address();
    return { port: typeof addr === 'object' && addr ? addr.port : port, host };
  }

  async close(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    await this.dshPool.stopAll();
    await this.eventBus.close?.();
    await this.storage.close?.();
  }
}