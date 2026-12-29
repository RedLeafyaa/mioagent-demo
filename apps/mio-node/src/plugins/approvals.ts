import crypto from 'node:crypto';
import type { SqliteKvStore } from '../storage.ts';
import type { ControlWsHub } from '../ws-hub.ts';
import type { RequestCtx } from '../auth.ts';
import type { WorkspacePlugin } from './workspace.ts';
import type { ConnectorsPlugin } from './connectors.ts';
import type { PersonaMemoryPlugin } from './persona-memory.ts';

const FORBIDDEN_AUTO_SCOPES = ['sandbox', 'browser', 'script'];

export interface ApprovalCategoryInfo {
  category: string;
  label: string;
  labelEn: string;
}

export function classifyApprovalCategory(
  kind: string,
  action = '',
  opts?: { connectorId?: string; connectorName?: string },
): ApprovalCategoryInfo {
  const k = String(kind || '').toLowerCase();
  const a = String(action || '').toLowerCase();
  if (k === 'mcp_tool_call' && opts?.connectorId) {
    const cn = String(opts.connectorName || '').trim();
    return {
      category: `mcp:${opts.connectorId}`,
      label: cn ? `连接器：${cn}` : '私有连接器',
      labelEn: cn ? `Connector: ${cn}` : 'Private Connector',
    };
  }
  if (a.startsWith('connectors.')) {
    return { category: 'connectors', label: '连接器管理', labelEn: 'Connector Management' };
  }
  if (a.startsWith('skills.')) {
    return { category: 'skills', label: '技能管理', labelEn: 'Skill Management' };
  }
  if (k === 'memory_write') {
    return { category: 'memory', label: '长期记忆变更', labelEn: 'Memory Updates' };
  }
  if (k.includes('sandbox') || k.includes('browser') || k.includes('script') || a.includes('sandbox') || a.includes('browser') || a.includes('script')) {
    return { category: 'sandbox', label: '沙盒与浏览器操作', labelEn: 'Sandbox & Browser' };
  }
  return { category: 'settings', label: '平台设置', labelEn: 'Platform Settings' };
}

type WaiterRes = { decision: 'approved' | 'rejected' | 'expired'; grantTurn: boolean };

export class ApprovalsPlugin {
  private readonly storage: SqliteKvStore;
  private readonly wsHub: ControlWsHub;
  private readonly workspace: WorkspacePlugin;
  private readonly connectors: ConnectorsPlugin;
  private readonly personaMemory: PersonaMemoryPlugin;
  private readonly waiters = new Map<string, Array<(res: WaiterRes) => void>>();

  constructor(
    storage: SqliteKvStore,
    wsHub: ControlWsHub,
    workspace: WorkspacePlugin,
    connectors: ConnectorsPlugin,
    personaMemory: PersonaMemoryPlugin,
  ) {
    this.storage = storage;
    this.wsHub = wsHub;
    this.workspace = workspace;
    this.connectors = connectors;
    this.personaMemory = personaMemory;
  }

  private expireAndLoad(ownerKey: string): any[] {
    const now = Date.now();
    const items = this.storage.get<any[]>('approval_requests', ownerKey, []);
    let changed = false;
    for (const it of items) {
      if (it.status === 'pending' && it.expiresAt && now > Number(it.expiresAt)) {
        it.status = 'expired';
        changed = true;
      }
    }
    if (changed) this.storage.set('approval_requests', ownerKey, items);
    return items;
  }

  private grantKey(ownerKey: string, conversationId: string): string {
    return `${ownerKey}:${conversationId || 'default'}`;
  }

  hasConversationGrant(ownerKey: string, conversationId: string, category: string): boolean {
    const cat = String(category || '').toLowerCase();
    if (!cat || FORBIDDEN_AUTO_SCOPES.some((k) => cat.includes(k))) return false;
    const savedAuto = this.storage.get<Record<string, boolean>>('approval_auto_scopes', ownerKey, {});
    if (savedAuto?.platform_settings && ['connectors', 'skills', 'settings'].includes(cat)) {
      return true;
    }
    const grants = this.storage.get<Record<string, number>>('approval_conv_grants', this.grantKey(ownerKey, conversationId), {});
    const exp = Number(grants?.[cat] || 0);
    return exp > Date.now();
  }

  grantConversationCategory(ownerKey: string, conversationId: string, category: string, ttlMs = 30 * 60 * 1000): boolean {
    const cat = String(category || '').toLowerCase();
    if (!cat || FORBIDDEN_AUTO_SCOPES.some((k) => cat.includes(k))) return false;
    const gk = this.grantKey(ownerKey, conversationId);
    const grants = { ...(this.storage.get<Record<string, number>>('approval_conv_grants', gk, {}) || {}) };
    const now = Date.now();
    for (const [k, v] of Object.entries(grants)) {
      if (Number(v) <= now) delete grants[k];
    }
    grants[cat] = now + Math.max(60_000, ttlMs);
    this.storage.set('approval_conv_grants', gk, grants);
    return true;
  }

  list(ctx: RequestCtx) {
    return { ok: true, approvals: this.expireAndLoad(ctx.ownerKey) };
  }

  private notifyWaiters(approvalId: string, res: WaiterRes): void {
    const list = this.waiters.get(approvalId);
    if (!list || !list.length) return;
    this.waiters.delete(approvalId);
    for (const fn of list) {
      try { fn(res); } catch {}
    }
  }

  waitForDecision(ownerKey: string, approvalId: string, timeoutMs = 90_000): Promise<WaiterRes> {
    const items = this.expireAndLoad(ownerKey);
    const existing = items.find((it) => String(it.id) === approvalId);
    if (!existing) return Promise.resolve({ decision: 'expired', grantTurn: false });
    if (existing.status === 'approved') return Promise.resolve({ decision: 'approved', grantTurn: Boolean(existing.grantedTurn) });
    if (existing.status === 'rejected') return Promise.resolve({ decision: 'rejected', grantTurn: false });
    if (existing.status === 'expired') return Promise.resolve({ decision: 'expired', grantTurn: false });

    return new Promise<WaiterRes>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const curList = this.expireAndLoad(ownerKey);
        const target = curList.find((it) => String(it.id) === approvalId);
        if (target && target.status === 'pending') {
          target.status = 'expired';
          target.resolvedAt = Date.now();
          this.storage.set('approval_requests', ownerKey, curList);
          this.wsHub.broadcastOwner(ownerKey, {
            type: 'approval_resolved',
            sessionId: String(target.sessionId || ''),
            conversationId: String(target.sessionId || ''),
            approval: target,
          });
        }
        this.notifyWaiters(approvalId, { decision: 'expired', grantTurn: false });
        resolve({ decision: 'expired', grantTurn: false });
      }, Math.max(200, timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();

      const arr = this.waiters.get(approvalId) || [];
      arr.push((res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      });
      this.waiters.set(approvalId, arr);
    });
  }

  create(ctx: RequestCtx, body: Record<string, any>) {
    const now = Date.now();
    const ttlSec = Math.max(60, Math.min(Number(body.ttlSec || 600) || 600, 3600));
    const kind = String(body.kind || 'platform_setting').slice(0, 64);
    const platformAction = body.platformAction && typeof body.platformAction === 'object'
      ? { action: String(body.platformAction.action || '').slice(0, 64), payload: body.platformAction.payload && typeof body.platformAction.payload === 'object' ? body.platformAction.payload : {} }
      : null;
    const catInfo = classifyApprovalCategory(kind, platformAction?.action || '', {
      connectorId: body.connectorId ? String(body.connectorId) : undefined,
      connectorName: body.connectorName ? String(body.connectorName) : undefined,
    });
    const sessionId = String(body.sessionId || ctx.conversationId || '').slice(0, 128);
    const item = {
      id: `apr-${crypto.randomBytes(5).toString('hex')}`,
      kind,
      category: catInfo.category,
      categoryLabel: catInfo.label,
      categoryLabelEn: catInfo.labelEn,
      sessionId,
      conversationId: sessionId,
      connectorId: body.connectorId ? String(body.connectorId) : '',
      mcpPolicy: body.mcpPolicy ? String(body.mcpPolicy) : '',
      allowTurnGrant: body.allowTurnGrant !== false,
      title: String(body.title || '需要用户确认').slice(0, 160),
      summary: String(body.summary || '').slice(0, 500),
      reason: String(body.reason || body.summary || '').slice(0, 300),
      platformAction,
      memoryProposal: body.memoryProposal && typeof body.memoryProposal === 'object' ? body.memoryProposal : null,
      personaDiff: body.personaDiff && typeof body.personaDiff === 'object' ? body.personaDiff : null,
      status: 'pending',
      createdAt: now,
      expiresAt: now + ttlSec * 1000,
    };
    const items = this.expireAndLoad(ctx.ownerKey);
    items.unshift(item);
    this.storage.set('approval_requests', ctx.ownerKey, items.slice(0, 100));
    this.wsHub.broadcastOwner(ctx.ownerKey, {
      type: 'approval_created',
      sessionId: item.sessionId,
      conversationId: item.conversationId,
      approval: item,
    });
    return { ok: true, approval: item };
  }

  listScopes(ctx: RequestCtx) {
    const saved = this.storage.get<Record<string, boolean>>('approval_auto_scopes', ctx.ownerKey, {});
    const scopes = [
      { id: 'browser_sandbox', label: '云端浏览器沙盒操作', autoApprove: false, locked: true, reason: 'RL-01: 沙盒永久禁止自动放行' },
      { id: 'script_sandbox', label: '脚本 / 终端沙盒执行', autoApprove: false, locked: true, reason: 'RL-01: 沙盒永久禁止自动放行' },
      { id: 'workspace_docs', label: '工作区文档读写', autoApprove: Boolean(saved?.workspace_docs), locked: false },
      { id: 'platform_settings', label: '平台设置与扩展接入', autoApprove: Boolean(saved?.platform_settings), locked: false },
    ];
    return { ok: true, scopes };
  }

  setAutoScope(ctx: RequestCtx, scope: string, autoApprove: boolean) {
    const s = String(scope || '').trim();
    if (!s) return { status: 400, body: { ok: false, error: 'SCOPE_REQUIRED' } };
    if (FORBIDDEN_AUTO_SCOPES.some((k) => s.toLowerCase().includes(k))) {
      return { status: 403, body: { ok: false, error: 'SANDBOX_AUTO_APPROVE_FORBIDDEN', message: '安全红线 RL-01：沙盒类操作永久禁止自动放行' } };
    }
    const saved = { ...(this.storage.get<Record<string, boolean>>('approval_auto_scopes', ctx.ownerKey, {}) || {}) };
    saved[s] = Boolean(autoApprove);
    this.storage.set('approval_auto_scopes', ctx.ownerKey, saved);
    return { status: 200, body: { ok: true, scope: s, autoApprove: Boolean(autoApprove) } };
  }

  private async applyApprovedItem(ctx: RequestCtx, target: any): Promise<{ appliedMemory: boolean; appliedPlatform: boolean; platformResult: any }> {
    let appliedMemory = false;
    let appliedPlatform = false;
    let platformResult: any = null;

    if (target.kind === 'memory_write' && target.memoryProposal) {
      const mp = target.memoryProposal;
      if (mp.action === 'delete' && mp.itemId) {
        this.personaMemory.deleteMemoryItem(ctx, String(mp.itemId));
        appliedMemory = true;
      } else if (mp.content) {
        this.personaMemory.addMemoryItem(ctx, { content: mp.content, category: mp.category });
        appliedMemory = true;
      }
    }

    if (target.kind === 'platform_setting' && target.platformAction) {
      const act = String(target.platformAction.action || '').toLowerCase();
      const pay = target.platformAction.payload || {};
      const connId = String(pay.connectorId || pay.id || '').trim();
      const skillId = String(pay.skillId || pay.id || '').trim();
      if (act === 'skills.install') {
        const r = await this.workspace.addSkill(ctx, pay);
        platformResult = r.body; appliedPlatform = r.status < 400 && Boolean(r.body?.ok);
      } else if (act === 'skills.delete' && skillId) {
        const r = this.workspace.deleteSkill(ctx, skillId);
        platformResult = r.body; appliedPlatform = r.status < 400 && Boolean(r.body?.ok);
      } else if (act === 'connectors.add') {
        const r = this.connectors.add(ctx, pay);
        platformResult = r.body; appliedPlatform = r.status < 400 && Boolean(r.body?.ok);
      } else if (act === 'connectors.update' && connId) {
        const r = this.connectors.update(ctx, connId, pay);
        platformResult = r.body; appliedPlatform = r.status < 400 && Boolean(r.body?.ok);
      } else if (act === 'connectors.delete' && connId) {
        const r = this.connectors.remove(ctx, connId);
        platformResult = r.body; appliedPlatform = r.status < 400 && Boolean(r.body?.ok);
      } else if (act === 'approvals.set_auto') {
        const r = this.setAutoScope(ctx, String(pay.scope || ''), Boolean(pay.autoApprove));
        platformResult = r.body; appliedPlatform = r.status < 400 && Boolean(r.body?.ok);
      }
      target.executionResult = platformResult;
      if (appliedPlatform) {
        this.wsHub.broadcastOwner(ctx.ownerKey, { type: 'platform_settings.updated', action: act, result: platformResult });
      }
    }

    return { appliedMemory, appliedPlatform, platformResult };
  }

  async resolve(ctx: RequestCtx, approvalId: string, decision: string) {
    const d = String(decision || '').trim().toLowerCase();
    if (!['approved', 'rejected', 'approve', 'reject', 'approve_turn', 'approve_category'].includes(d)) {
      return { status: 400, body: { ok: false, error: 'Invalid decision' } };
    }
    const grantTurn = d === 'approve_turn' || d === 'approve_category';
    const norm = d.startsWith('approve') ? 'approved' : 'rejected';
    const items = this.expireAndLoad(ctx.ownerKey);
    const target = items.find((it) => String(it.id) === approvalId);
    if (!target) return { status: 404, body: { ok: false, error: 'Approval not found' } };
    if (target.status === 'pending') {
      target.status = norm;
      target.resolvedAt = Date.now();
    }

    let appliedMemory = false;
    let appliedPlatform = false;
    let platformResult: any = null;
    let categoryGranted = false;
    const autoApprovedIds: string[] = [];

    if (norm === 'approved') {
      const applied = await this.applyApprovedItem(ctx, target);
      appliedMemory = applied.appliedMemory;
      appliedPlatform = applied.appliedPlatform;
      platformResult = applied.platformResult;

      const cat = String(target.category || classifyApprovalCategory(target.kind, target.platformAction?.action || '', { connectorId: target.connectorId }).category);
      const isAlwaysAskMcp = target.kind === 'mcp_tool_call' && target.mcpPolicy === 'always_ask';
      const isFirstConfirmMcp = target.kind === 'mcp_tool_call' && target.mcpPolicy === 'first_confirm';
      const shouldGrant = !isAlwaysAskMcp && (grantTurn || isFirstConfirmMcp);
      if (shouldGrant && !FORBIDDEN_AUTO_SCOPES.some((k) => cat.includes(k))) {
        const sid = String(target.sessionId || ctx.conversationId || '');
        categoryGranted = this.grantConversationCategory(ctx.ownerKey, sid, cat);
        target.grantedTurn = categoryGranted;
        // Batch-approve any remaining pending approvals of the same category in this conversation.
        for (const other of items) {
          if (other.id === target.id || other.status !== 'pending') continue;
          const oCat = String(other.category || classifyApprovalCategory(other.kind, other.platformAction?.action || '', { connectorId: other.connectorId }).category);
          if (oCat === cat && String(other.sessionId || '') === sid && other.mcpPolicy !== 'always_ask') {
            other.status = 'approved';
            other.grantedTurn = true;
            other.resolvedAt = Date.now();
            await this.applyApprovedItem(ctx, other);
            autoApprovedIds.push(String(other.id));
            this.wsHub.broadcastOwner(ctx.ownerKey, {
              type: 'approval_resolved',
              sessionId: String(other.sessionId || ''),
              conversationId: String(other.sessionId || ''),
              approval: other,
            });
            this.notifyWaiters(String(other.id), { decision: 'approved', grantTurn: true });
          }
        }
      }
    }

    this.storage.set('approval_requests', ctx.ownerKey, items);
    this.wsHub.broadcastOwner(ctx.ownerKey, {
      type: 'approval_resolved',
      sessionId: String(target.sessionId || ''),
      conversationId: String(target.sessionId || ''),
      approval: target,
    });
    this.notifyWaiters(String(target.id), { decision: norm === 'approved' ? 'approved' : 'rejected', grantTurn: categoryGranted });
    return {
      status: 200,
      body: { ok: true, approval: target, appliedMemory, appliedPlatform, platformResult, categoryGranted, autoApprovedIds },
    };
  }
}
