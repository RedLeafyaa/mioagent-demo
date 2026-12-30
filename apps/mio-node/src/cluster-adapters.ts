import crypto from 'node:crypto';
import type { EventBusAdapter } from '../../../packages/shared-protocol/src/index.ts';

/**
 * PostgreSQL Multi-Tenant Immutable Message Tree & Conversation/Branch/Subagent DDL with RLS.
 * Deploy this on the self-hosted PostgreSQL instance for multi-container stateless cloud deployments.
 */
export const POSTGRES_TREE_RLS_DDL = `
CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  owner_key       TEXT NOT NULL,
  parent_id       TEXT NULL,
  role            TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'chat',
  visibility      TEXT NOT NULL DEFAULT 'public',
  sender_type     TEXT NOT NULL DEFAULT 'human',
  sender_id       TEXT NULL,
  sender_name     TEXT NULL,
  sender_avatar   TEXT NULL,
  sender_color    TEXT NULL,
  mentions_json   TEXT NULL,
  content         TEXT NOT NULL,
  meta            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_messages_owner_parent ON messages (owner_key, parent_id);
CREATE INDEX IF NOT EXISTS idx_messages_owner_kind ON messages (owner_key, kind, created_at DESC);
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS messages_owner_isolation ON messages;
CREATE POLICY messages_owner_isolation ON messages
  USING (owner_key = current_setting('app.owner_key', true))
  WITH CHECK (owner_key = current_setting('app.owner_key', true));

CREATE TABLE IF NOT EXISTS conversations (
  conversation_id       TEXT NOT NULL,
  owner_key             TEXT NOT NULL,
  room_type             TEXT NOT NULL DEFAULT 'direct' CHECK (room_type IN ('direct', 'group', 'subagent')),
  kind                  TEXT NOT NULL CHECK (kind IN ('user', 'branch', 'subagent')),
  title                 TEXT NOT NULL DEFAULT '',
  head_message_id       TEXT NULL,
  parent_conv_id        TEXT NULL,
  parent_task_id        TEXT NULL,
  fork_at_msg_id        TEXT NULL,
  depth                 INT NOT NULL DEFAULT 0,
  role_label            TEXT NULL,
  status                TEXT NOT NULL DEFAULT 'idle',
  result_summary        TEXT NULL,
  active_compaction_id  TEXT NULL,
  mcp_ver               INT NOT NULL DEFAULT 0,
  mem_ver               INT NOT NULL DEFAULT 0,
  skill_ver             INT NOT NULL DEFAULT 0,
  persona_ver           INT NOT NULL DEFAULT 0,
  generation            INT NOT NULL DEFAULT 1,
  initial_context_snapshot TEXT NULL,
  active_sandbox        JSONB NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_key, conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_conversations_owner_kind ON conversations (owner_key, kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_parent_task ON conversations (owner_key, parent_task_id);
CREATE INDEX IF NOT EXISTS idx_conversations_owner_room_type ON conversations (owner_key, room_type, updated_at DESC);
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS conversations_owner_isolation ON conversations;
CREATE POLICY conversations_owner_isolation ON conversations
  USING (owner_key = current_setting('app.owner_key', true))
  WITH CHECK (owner_key = current_setting('app.owner_key', true));
`.trim();

export type ConversationKind = 'user' | 'branch' | 'subagent';
export type RoomType = 'direct' | 'group' | 'subagent';
export type MessageKind = 'chat' | 'compaction_checkpoint' | 'system_event' | 'internal_wakeup';
export type MessageVisibility = 'public' | 'llm_only';
export type SenderType = 'human' | 'agent' | 'system';

export interface MessageNode {
  id: string;
  ownerKey: string;
  parentId: string | null;
  role: string;
  kind: MessageKind;
  visibility: MessageVisibility;
  senderType: SenderType;
  senderId: string | null;
  senderName: string | null;
  senderAvatar: string | null;
  senderColor: string | null;
  mentions: string[];
  content: string;
  meta: Record<string, unknown>;
  createdAt: number;
}

export interface ConversationRecord {
  conversationId: string;
  ownerKey: string;
  roomType: RoomType;
  kind: ConversationKind;
  title: string;
  headMessageId: string | null;
  parentConvId: string | null;
  parentTaskId: string | null;
  forkAtMsgId: string | null;
  depth: number;
  roleLabel: string | null;
  status: string;
  resultSummary: string | null;
  activeCompactionId: string | null;
  mcpVer: number;
  memVer: number;
  skillVer?: number;
  personaVer?: number;
  generation?: number;
  initialContextSnapshot?: string | null;
  activeSandbox: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
}

export interface ClusterEnvelope {
  channel: string;
  type: string;
  originNodeId: string;
  payload: Record<string, unknown>;
  ts: number;
}

/**
 * Cross-container event bus & distributed lease locks.
 * Works identically across multiple in-process server instances (simulating Container A/B)
 * AND can bridge to Redis via an optional `EventBusAdapter`.
 */
export class ClusterEventBus {
  private readonly listeners = new Map<string, Set<(env: ClusterEnvelope) => void>>();
  private readonly locks = new Map<string, { token: string; expiresAt: number }>();
  private readonly redisBridge: EventBusAdapter | null;

  constructor(redisBridge?: EventBusAdapter | null) {
    this.redisBridge = redisBridge || null;
  }

  publish(channel: string, type: string, payload: Record<string, unknown>, originNodeId = 'local'): void {
    const env: ClusterEnvelope = {
      channel,
      type,
      originNodeId,
      payload,
      ts: Date.now(),
    };
    const exact = this.listeners.get(channel);
    if (exact) {
      for (const fn of [...exact]) {
        try { fn(env); } catch {}
      }
    }
    const wildcard = this.listeners.get('*');
    if (wildcard) {
      for (const fn of [...wildcard]) {
        try { fn(env); } catch {}
      }
    }
    if (this.redisBridge) {
      void this.redisBridge.publish(channel, type, { ...payload, _originNodeId: originNodeId }).catch(() => {});
    }
  }

  subscribe(channel: string, handler: (env: ClusterEnvelope) => void): () => void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(handler);
    let unsubRedis: (() => void) | null = null;
    if (this.redisBridge && channel !== '*') {
      unsubRedis = this.redisBridge.subscribe(channel, (ev) => {
        const origin = String(ev.payload?._originNodeId || 'redis');
        handler({ channel, type: ev.type, originNodeId: origin, payload: ev.payload, ts: Date.now() });
      });
    }
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.listeners.delete(channel);
      if (unsubRedis) unsubRedis();
    };
  }

  async acquireLock(key: string, ttlMs = 60_000): Promise<string | null> {
    if (this.redisBridge) {
      return this.redisBridge.acquireSessionLock(key, ttlMs);
    }
    const now = Date.now();
    const cur = this.locks.get(key);
    if (cur && cur.expiresAt > now) return null;
    const token = crypto.randomBytes(12).toString('hex');
    this.locks.set(key, { token, expiresAt: now + Math.max(100, ttlMs) });
    return token;
  }

  async renewLock(key: string, token: string, ttlMs = 15_000): Promise<boolean> {
    if (this.redisBridge) {
      const renewed = await this.redisBridge.releaseSessionLock(key, token).catch(() => false);
      if (!renewed) return false;
      const re = await this.redisBridge.acquireSessionLock(key, ttlMs).catch(() => null);
      return re !== null;
    }
    const now = Date.now();
    const cur = this.locks.get(key);
    if (!cur || cur.token !== token) return false;
    cur.expiresAt = now + Math.max(100, ttlMs);
    return true;
  }

  async releaseLock(key: string, token: string): Promise<boolean> {
    if (this.redisBridge) {
      return this.redisBridge.releaseSessionLock(key, token);
    }
    const cur = this.locks.get(key);
    if (!cur || cur.token !== token) return false;
    this.locks.delete(key);
    return true;
  }

  /**
   * Leader lease lock for scheduled tasks so N stateless containers never execute
   * the same schedule window twice.
   */
  async claimScheduledRun(scheduleId: string, windowKey: string, ttlMs = 120_000): Promise<boolean> {
    const token = await this.acquireLock(`sched:${scheduleId}:${windowKey}`, ttlMs);
    return token !== null;
  }
}

/**
 * Per-tenant concurrency limiter so one tenant cannot exhaust the 4C8G warm pool.
 * Subagents charge against their parent tenant's ownerKey.
 */
export class TenantConcurrencyLimiter {
  readonly maxGuest: number;
  readonly maxAccount: number;
  private readonly inflight = new Map<string, number>();

  constructor(opts?: { maxGuest?: number; maxAccount?: number }) {
    this.maxGuest = Math.max(1, Number(opts?.maxGuest ?? process.env.MIO_MAX_CONC_GUEST ?? 6) || 6);
    this.maxAccount = Math.max(1, Number(opts?.maxAccount ?? process.env.MIO_MAX_CONC_ACCOUNT ?? 16) || 16);
  }

  tryAcquire(ownerKey: string, isGuest: boolean): boolean {
    const limit = isGuest ? this.maxGuest : this.maxAccount;
    const cur = this.inflight.get(ownerKey) || 0;
    if (cur >= limit) return false;
    this.inflight.set(ownerKey, cur + 1);
    return true;
  }

  release(ownerKey: string): void {
    const cur = this.inflight.get(ownerKey) || 0;
    if (cur <= 1) this.inflight.delete(ownerKey);
    else this.inflight.set(ownerKey, cur - 1);
  }

  getActiveCount(ownerKey: string): number {
    return this.inflight.get(ownerKey) || 0;
  }

  getTotalActive(): number {
    let total = 0;
    for (const v of this.inflight.values()) total += v;
    return total;
  }
}
