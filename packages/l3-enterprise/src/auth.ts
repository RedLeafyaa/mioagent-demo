import type { AuthAdapter, TenantContext } from '../../shared-protocol/src/index.ts';

function firstHeader(headers: Record<string, string | string[] | undefined>, key: string): string {
  const v = headers[key] ?? headers[key.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? '';
  return v ?? '';
}

/** Local Auth Adapter for Slim (Restaurant) and Core (Open-Source Standard) */
export class LocalAuthAdapter implements AuthAdapter {
  readonly driverName = 'local';
  async authenticate(headers: Record<string, string | string[] | undefined>): Promise<TenantContext | null> {
    const userId = firstHeader(headers, 'x-mio-user') || 'default-user';
    const tenantId = firstHeader(headers, 'x-mio-tenant') || 'default';
    const workspaceId = firstHeader(headers, 'x-mio-workspace') || 'default';
    const rolesHeader = firstHeader(headers, 'x-mio-roles');
    const roles = rolesHeader ? rolesHeader.split(',').map((s) => s.trim()).filter(Boolean) : ['member'];
    return {
      tenantId,
      userId,
      ownerKey: `${tenantId}:${userId}`,
      workspaceId,
      roles,
    };
  }
}

/** OIDC / Enterprise SSO Auth Adapter (validates Bearer JWT claims & tenant/department) */
export class OidcAuthAdapter implements AuthAdapter {
  readonly driverName = 'oidc';
  private expectedIssuer?: string;

  constructor(expectedIssuer?: string) {
    this.expectedIssuer = expectedIssuer;
  }

  async authenticate(headers: Record<string, string | string[] | undefined>): Promise<TenantContext | null> {
    const auth = firstHeader(headers, 'authorization');
    if (!auth.startsWith('Bearer ')) return null;
    const token = auth.slice(7).trim();
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
        sub?: string;
        iss?: string;
        tenant_id?: string;
        roles?: string[];
        department?: string;
        exp?: number;
      };
      if (!payload.sub) return null;
      if (this.expectedIssuer && payload.iss !== this.expectedIssuer) return null;
      if (payload.exp && payload.exp * 1000 < Date.now()) return null;
      const tenantId = payload.tenant_id || 'enterprise';
      return {
        tenantId,
        userId: payload.sub,
        ownerKey: `${tenantId}:${payload.sub}`,
        workspaceId: firstHeader(headers, 'x-mio-workspace') || 'default',
        roles: Array.isArray(payload.roles) && payload.roles.length > 0 ? payload.roles : ['employee'],
        department: payload.department,
      };
    } catch {
      return null;
    }
  }
}

export interface RbacRule {
  role: string;
  resourcePrefix: string;
  actions: string[];
}

export class RbacEngine {
  private rules: RbacRule[];

  constructor(rules: RbacRule[] = []) {
    this.rules = rules;
  }

  can(ctx: TenantContext, action: string, resource: string): boolean {
    if (ctx.roles.includes('admin') || ctx.roles.includes('superadmin')) return true;
    for (const rule of this.rules) {
      if (!ctx.roles.includes(rule.role)) continue;
      const resourceMatch = rule.resourcePrefix === '*' || resource.startsWith(rule.resourcePrefix);
      const actionMatch = rule.actions.includes('*') || rule.actions.includes(action);
      if (resourceMatch && actionMatch) return true;
    }
    return false;
  }
}