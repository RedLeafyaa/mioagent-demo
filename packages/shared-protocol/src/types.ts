export type MioProfile = 'slim' | 'core' | 'enterprise';
export type StorageDriverType = 'sqlite' | 'postgres';
export type EventBusDriverType = 'memory' | 'redis';
export type SessionBlobDriverType = 'local' | 's3';
export type SandboxRuntimeType = 'none' | 'docker' | 'firecracker' | 'cloud-hypervisor';
export type AuthDriverType = 'local' | 'oidc';
export type McpScope = 'system' | 'business' | 'user';
export type McpTransport = 'http' | 'sse';

export interface MioFeatureFlags {
  scriptSandbox: boolean;
  browserSandbox: boolean;
  memoryApproval: boolean;
  multiWorkspace: boolean;
  adminConsole: boolean;
  auditLog: boolean;
}

export interface TenantContext {
  tenantId: string;
  userId: string;
  ownerKey: string;
  workspaceId: string;
  roles: string[];
  department?: string;
}

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  createdAt: string;
  meta?: Record<string, unknown>;
}

export interface ConversationRecord {
  convId: string;
  tenantId: string;
  ownerKey: string;
  workspaceId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ConversationMessage[];
}

export interface McpServerSpec {
  id: string;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  url: string;
  allowedRoles?: string[];
  readOnly?: boolean;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  tenantId: string;
  userId: string;
  action: string;
  resource: string;
  status: 'ok' | 'denied' | 'error';
  detail?: Record<string, unknown>;
}

export interface MioConfig {
  profile: MioProfile;
  host: string;
  port: number;
  dataDir: string;
  sessionTempRoot: string;
  storageDriver: StorageDriverType;
  eventBusDriver: EventBusDriverType;
  sessionBlobDriver: SessionBlobDriverType;
  sandboxDriver: SandboxRuntimeType;
  browserSandboxDriver: SandboxRuntimeType;
  sandboxGatewayUrl?: string;
  browserGatewayUrl?: string;
  mcpGatewayUrl?: string;
  authDriver: AuthDriverType;
  dshPoolSize: number;
  features: MioFeatureFlags;
  bizMcpUrls: string[];
  databaseUrl?: string;
  redisUrl?: string;
  s3Endpoint?: string;
  s3Bucket?: string;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export function defaultFeaturesForProfile(profile: MioProfile): MioFeatureFlags {
  if (profile === 'slim') {
    return { scriptSandbox: false, browserSandbox: false, memoryApproval: false, multiWorkspace: false, adminConsole: false, auditLog: false };
  }
  if (profile === 'enterprise') {
    return { scriptSandbox: true, browserSandbox: true, memoryApproval: true, multiWorkspace: true, adminConsole: true, auditLog: true };
  }
  return { scriptSandbox: true, browserSandbox: true, memoryApproval: true, multiWorkspace: false, adminConsole: false, auditLog: false };
}

export function loadMioConfig(overrides: Partial<MioConfig> = {}): MioConfig {
  const raw = (overrides.profile ?? process.env.MIO_PROFILE ?? 'core').toLowerCase();
  const profile: MioProfile = raw === 'slim' || raw === 'enterprise' ? raw : 'core';
  const base = defaultFeaturesForProfile(profile);
  const features: MioFeatureFlags = {
    scriptSandbox: overrides.features?.scriptSandbox ?? envBool('FEATURE_SCRIPT_SANDBOX', base.scriptSandbox),
    browserSandbox: overrides.features?.browserSandbox ?? envBool('FEATURE_BROWSER_SANDBOX', base.browserSandbox),
    memoryApproval: overrides.features?.memoryApproval ?? envBool('FEATURE_MEMORY_APPROVAL', base.memoryApproval),
    multiWorkspace: overrides.features?.multiWorkspace ?? envBool('FEATURE_MULTI_WORKSPACE', base.multiWorkspace),
    adminConsole: overrides.features?.adminConsole ?? envBool('FEATURE_ADMIN_CONSOLE', base.adminConsole),
    auditLog: overrides.features?.auditLog ?? envBool('FEATURE_AUDIT_LOG', base.auditLog),
  };
  const dStor: StorageDriverType = profile === 'enterprise' ? 'postgres' : 'sqlite';
  const dBus: EventBusDriverType = profile === 'enterprise' ? 'redis' : 'memory';
  const dBlob: SessionBlobDriverType = profile === 'enterprise' ? 's3' : 'local';
  const dSbx: SandboxRuntimeType = profile === 'slim' ? 'none' : profile === 'enterprise' ? 'firecracker' : 'docker';
  const dBrw: SandboxRuntimeType = profile === 'slim' ? 'none' : profile === 'enterprise' ? 'cloud-hypervisor' : 'docker';
  const dAuth: AuthDriverType = profile === 'enterprise' ? 'oidc' : 'local';
  const bizMcpUrls = (process.env.BIZ_MCP_SERVERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    profile,
    host: overrides.host ?? process.env.MIO_HOST ?? '127.0.0.1',
    port: overrides.port ?? Number(process.env.MIO_PORT ?? '8792'),
    dataDir: overrides.dataDir ?? process.env.MIO_DATA_DIR ?? '.data-v4',
    sessionTempRoot: overrides.sessionTempRoot ?? process.env.MIO_SESSION_TEMP_ROOT ?? '/tmp/mio-sessions',
    storageDriver: (overrides.storageDriver ?? process.env.STORAGE_DRIVER ?? dStor) as StorageDriverType,
    eventBusDriver: (overrides.eventBusDriver ?? process.env.EVENT_BUS_DRIVER ?? dBus) as EventBusDriverType,
    sessionBlobDriver: (overrides.sessionBlobDriver ?? process.env.SESSION_BLOB_DRIVER ?? dBlob) as SessionBlobDriverType,
    sandboxDriver: (overrides.sandboxDriver ?? process.env.SANDBOX_DRIVER ?? dSbx) as SandboxRuntimeType,
    browserSandboxDriver: (overrides.browserSandboxDriver ?? process.env.BROWSER_SANDBOX_DRIVER ?? dBrw) as SandboxRuntimeType,
    sandboxGatewayUrl: overrides.sandboxGatewayUrl ?? process.env.SANDBOX_GATEWAY_URL,
    browserGatewayUrl: overrides.browserGatewayUrl ?? process.env.BROWSER_GATEWAY_URL,
    mcpGatewayUrl: overrides.mcpGatewayUrl ?? process.env.MCP_GATEWAY_URL,
    authDriver: (overrides.authDriver ?? process.env.AUTH_DRIVER ?? dAuth) as AuthDriverType,
    dshPoolSize: overrides.dshPoolSize ?? Number(process.env.DSH_POOL_SIZE ?? (profile === 'enterprise' ? '4' : '1')),
    features,
    bizMcpUrls: overrides.bizMcpUrls ?? bizMcpUrls,
    databaseUrl: overrides.databaseUrl ?? process.env.DATABASE_URL,
    redisUrl: overrides.redisUrl ?? process.env.REDIS_URL,
    s3Endpoint: overrides.s3Endpoint ?? process.env.S3_ENDPOINT,
    s3Bucket: overrides.s3Bucket ?? process.env.S3_BUCKET ?? 'mioagent-sessions',
  };
}