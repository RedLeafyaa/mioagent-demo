import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ConversationKind,
  ConversationRecord,
  MessageKind,
  MessageNode,
  MessageVisibility,
  RoomType,
  SenderType,
} from './cluster-adapters.ts';

function inferRoomType(row: any): RoomType {
  const rt = String(row.room_type || '');
  if (rt === 'direct' || rt === 'group' || rt === 'subagent') return rt;
  return String(row.kind) === 'subagent' ? 'subagent' : 'direct';
}

function rowToConv(row: any): ConversationRecord {
  let activeSandbox: Record<string, unknown> | null = null;
  if (row.active_sandbox) {
    try { activeSandbox = JSON.parse(String(row.active_sandbox)); } catch { activeSandbox = null; }
  }
  return {
    conversationId: String(row.conversation_id),
    ownerKey: String(row.owner_key),
    roomType: inferRoomType(row),
    kind: String(row.kind) as ConversationKind,
    title: String(row.title || ''),
    headMessageId: row.head_message_id ? String(row.head_message_id) : null,
    parentConvId: row.parent_conv_id ? String(row.parent_conv_id) : null,
    parentTaskId: row.parent_task_id ? String(row.parent_task_id) : null,
    forkAtMsgId: row.fork_at_msg_id ? String(row.fork_at_msg_id) : null,
    depth: Number(row.depth || 0),
    roleLabel: row.role_label ? String(row.role_label) : null,
    status: String(row.status || 'idle'),
    resultSummary: row.result_summary ? String(row.result_summary) : null,
    activeCompactionId: row.active_compaction_id ? String(row.active_compaction_id) : null,
    mcpVer: Number(row.mcp_ver || 0),
    memVer: Number(row.mem_ver || 0),
    skillVer: Number(row.skill_ver || 0),
    personaVer: Number(row.persona_ver || 0),
    generation: Math.max(1, Number(row.generation || 1)),
    initialContextSnapshot: row.initial_context_snapshot ? String(row.initial_context_snapshot) : null,
    activeSandbox,
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

function inferMessageKind(role: string, rawKind?: unknown): MessageKind {
  const k = String(rawKind || '');
  if (k === 'chat' || k === 'compaction_checkpoint' || k === 'system_event' || k === 'internal_wakeup') return k;
  if (role === 'summary') return 'compaction_checkpoint';
  if (role === 'system') return 'system_event';
  return 'chat';
}

function inferMessageVisibility(kind: MessageKind, rawVis?: unknown): MessageVisibility {
  const v = String(rawVis || '');
  if (v === 'public' || v === 'llm_only') return v;
  return kind === 'internal_wakeup' ? 'llm_only' : 'public';
}

function inferSenderType(role: string, kind: MessageKind, rawSenderType?: unknown): SenderType {
  const st = String(rawSenderType || '');
  if (st === 'human' || st === 'agent' || st === 'system') return st;
  if (kind === 'compaction_checkpoint' || kind === 'system_event' || kind === 'internal_wakeup') return 'system';
  if (role === 'assistant') return 'agent';
  if (role === 'summary' || role === 'system') return 'system';
  return 'human';
}

function rowToMsg(row: any): MessageNode {
  let meta: Record<string, unknown> = {};
  if (row.meta_json) {
    try { meta = JSON.parse(String(row.meta_json)); } catch { meta = {}; }
  }
  let mentions: string[] = [];
  if (row.mentions_json) {
    try {
      const parsed = JSON.parse(String(row.mentions_json));
      if (Array.isArray(parsed)) mentions = parsed.map((x) => String(x || '').trim()).filter(Boolean);
    } catch { mentions = []; }
  }
  const role = String(row.role);
  const kind = inferMessageKind(role, row.kind);
  const visibility = inferMessageVisibility(kind, row.visibility);
  const senderType = inferSenderType(role, kind, row.sender_type);
  return {
    id: String(row.id),
    ownerKey: String(row.owner_key),
    parentId: row.parent_id ? String(row.parent_id) : null,
    role,
    kind,
    visibility,
    senderType,
    senderId: row.sender_id ? String(row.sender_id) : null,
    senderName: row.sender_name ? String(row.sender_name) : null,
    senderAvatar: row.sender_avatar ? String(row.sender_avatar) : null,
    senderColor: row.sender_color ? String(row.sender_color) : null,
    mentions,
    content: String(row.content),
    meta,
    createdAt: Number(row.created_at || 0),
  };
}

/**
 * Native Node 24 SQLite KV + Immutable Message Tree storage (WAL mode, zero external dependencies).
 * Implements orthogonal message semantics (`kind`, `visibility`, `sender_*`, `mentions`) aligned with
 * `POSTGRES_TREE_RLS_DDL` without pre-baking unused group-chat tables into the direct-chat release.
 */
export class SqliteKvStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS kv_store (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, key)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        owner_key TEXT NOT NULL,
        parent_id TEXT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat',
        visibility TEXT NOT NULL DEFAULT 'public',
        sender_type TEXT NOT NULL DEFAULT 'human',
        sender_id TEXT NULL,
        sender_name TEXT NULL,
        sender_avatar TEXT NULL,
        sender_color TEXT NULL,
        mentions_json TEXT NULL,
        content TEXT NOT NULL,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_owner_parent ON messages (owner_key, parent_id);
      CREATE TABLE IF NOT EXISTS conversations (
        conversation_id TEXT NOT NULL,
        owner_key TEXT NOT NULL,
        room_type TEXT NOT NULL DEFAULT 'direct',
        kind TEXT NOT NULL DEFAULT 'user',
        title TEXT NOT NULL DEFAULT '',
        head_message_id TEXT NULL,
        parent_conv_id TEXT NULL,
        parent_task_id TEXT NULL,
        fork_at_msg_id TEXT NULL,
        depth INTEGER NOT NULL DEFAULT 0,
        role_label TEXT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        result_summary TEXT NULL,
        active_compaction_id TEXT NULL,
        mcp_ver INTEGER NOT NULL DEFAULT 0,
        mem_ver INTEGER NOT NULL DEFAULT 0,
        skill_ver INTEGER NOT NULL DEFAULT 0,
        persona_ver INTEGER NOT NULL DEFAULT 0,
        generation INTEGER NOT NULL DEFAULT 1,
        initial_context_snapshot TEXT NULL,
        active_sandbox TEXT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner_key, conversation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_owner_kind ON conversations (owner_key, kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_parent_task ON conversations (owner_key, parent_task_id);
    `);
    for (const ddl of [
      "ALTER TABLE conversations ADD COLUMN room_type TEXT NOT NULL DEFAULT 'direct'",
      'ALTER TABLE conversations ADD COLUMN active_compaction_id TEXT NULL',
      'ALTER TABLE conversations ADD COLUMN skill_ver INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE conversations ADD COLUMN persona_ver INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE conversations ADD COLUMN generation INTEGER NOT NULL DEFAULT 1',
      'ALTER TABLE conversations ADD COLUMN initial_context_snapshot TEXT NULL',
      "ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat'",
      "ALTER TABLE messages ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'",
      "ALTER TABLE messages ADD COLUMN sender_type TEXT NOT NULL DEFAULT 'human'",
      'ALTER TABLE messages ADD COLUMN sender_id TEXT NULL',
      'ALTER TABLE messages ADD COLUMN sender_name TEXT NULL',
      'ALTER TABLE messages ADD COLUMN sender_avatar TEXT NULL',
      'ALTER TABLE messages ADD COLUMN sender_color TEXT NULL',
      'ALTER TABLE messages ADD COLUMN mentions_json TEXT NULL',
    ]) {
      try { this.db.exec(ddl); } catch { /* column already exists */ }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_owner_kind ON messages (owner_key, kind, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_owner_room_type ON conversations (owner_key, room_type, updated_at DESC);
    `);
  }

  get<T = unknown>(namespace: string, key: string, defaultValue?: T): T {
    const stmt = this.db.prepare('SELECT value_json FROM kv_store WHERE namespace = ? AND key = ?');
    const row = stmt.get(namespace, key) as { value_json: string } | undefined;
    if (!row) return defaultValue as T;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return defaultValue as T;
    }
  }

  set(namespace: string, key: string, value: unknown): void {
    const stmt = this.db.prepare(`
      INSERT INTO kv_store (namespace, key, value_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(namespace, key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `);
    stmt.run(namespace, key, JSON.stringify(value), Date.now());
  }

  delete(namespace: string, key: string): boolean {
    const stmt = this.db.prepare('DELETE FROM kv_store WHERE namespace = ? AND key = ?');
    const res = stmt.run(namespace, key);
    return Number(res.changes || 0) > 0;
  }

  listKeys(namespace: string): string[] {
    const stmt = this.db.prepare('SELECT key FROM kv_store WHERE namespace = ? ORDER BY updated_at DESC');
    return (stmt.all(namespace) as Array<{ key: string }>).map((r) => r.key);
  }

  // ---- Immutable Message Tree / Branching / Hidden Subagent Store ----

  getConversation(ownerKey: string, conversationId: string): ConversationRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM conversations WHERE conversation_id = ? AND owner_key = ?'
    ).get(conversationId, ownerKey) as any;
    return row ? rowToConv(row) : null;
  }

  ensureConversation(
    ownerKey: string,
    conversationId: string,
    opts?: {
      roomType?: RoomType;
      kind?: ConversationKind;
      title?: string;
      depth?: number;
      parentConvId?: string | null;
      parentTaskId?: string | null;
      roleLabel?: string | null;
    },
  ): ConversationRecord {
    const existing = this.getConversation(ownerKey, conversationId);
    if (existing) return existing;
    const now = Date.now();
    const kind: ConversationKind = opts?.kind || 'user';
    const roomType: RoomType = kind === 'subagent' ? 'subagent' : (opts?.roomType || 'direct');
    this.db.prepare(`
      INSERT OR IGNORE INTO conversations (
        conversation_id, owner_key, room_type, kind, title, head_message_id,
        parent_conv_id, parent_task_id, fork_at_msg_id, depth, role_label,
        status, result_summary, active_compaction_id, mcp_ver, mem_ver, active_sandbox, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 'idle', NULL, NULL, 0, 0, NULL, ?, ?)
    `).run(
      conversationId,
      ownerKey,
      roomType,
      kind,
      String(opts?.title || '').slice(0, 120),
      opts?.parentConvId ?? null,
      opts?.parentTaskId ?? null,
      Number(opts?.depth || 0),
      opts?.roleLabel ?? null,
      now,
      now,
    );
    const created = this.getConversation(ownerKey, conversationId);
    if (!created) throw new Error('CONVERSATION_ID_CONFLICT');
    return created;
  }

  listVisibleConversations(ownerKey: string, limit = 100): ConversationRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM conversations
      WHERE owner_key = ? AND kind IN ('user', 'branch')
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(ownerKey, Math.max(1, Math.min(limit, 500))) as any[];
    return rows.map(rowToConv);
  }

  appendMessage(
    ownerKey: string,
    conversationId: string,
    input: {
      id?: string;
      role: string;
      kind?: MessageKind;
      visibility?: MessageVisibility;
      senderType?: SenderType;
      senderId?: string | null;
      senderName?: string | null;
      senderAvatar?: string | null;
      senderColor?: string | null;
      mentions?: string[];
      content: string;
      meta?: Record<string, unknown>;
    },
  ): MessageNode {
    const conv = this.ensureConversation(ownerKey, conversationId);
    const id = input.id || `msg-${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const role = String(input.role);
    const kind = inferMessageKind(role, input.kind);
    const visibility = inferMessageVisibility(kind, input.visibility);
    const senderType = inferSenderType(role, kind, input.senderType);
    const senderId = input.senderId ?? null;
    const senderName = input.senderName ?? null;
    const senderAvatar = input.senderAvatar ?? null;
    const senderColor = input.senderColor ?? null;
    const mentions = Array.isArray(input.mentions)
      ? input.mentions.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const meta = input.meta || {};
    this.db.prepare(`
      INSERT INTO messages (
        id, owner_key, parent_id, role, kind, visibility,
        sender_type, sender_id, sender_name, sender_avatar, sender_color,
        mentions_json, content, meta_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      ownerKey,
      conv.headMessageId,
      role,
      kind,
      visibility,
      senderType,
      senderId,
      senderName,
      senderAvatar,
      senderColor,
      mentions.length ? JSON.stringify(mentions) : null,
      String(input.content),
      JSON.stringify(meta),
      now,
    );
    this.db.prepare(`
      UPDATE conversations SET head_message_id = ?, updated_at = ?
      WHERE conversation_id = ? AND owner_key = ?
    `).run(id, now, conversationId, ownerKey);
    return {
      id,
      ownerKey,
      parentId: conv.headMessageId,
      role,
      kind,
      visibility,
      senderType,
      senderId,
      senderName,
      senderAvatar,
      senderColor,
      mentions,
      content: String(input.content),
      meta,
      createdAt: now,
    };
  }

  getAncestorChain(
    ownerKey: string,
    conversationIdOrHeadId: string,
    opts?: { byHeadId?: boolean; limit?: number; stopAtSummary?: boolean },
  ): MessageNode[] {
    let headId: string | null = null;
    if (opts?.byHeadId) {
      headId = conversationIdOrHeadId;
    } else {
      const conv = this.getConversation(ownerKey, conversationIdOrHeadId);
      if (!conv || !conv.headMessageId) return [];
      headId = conv.headMessageId;
    }
    const maxDepth = Math.max(1, Math.min(Number(opts?.limit || 200), 1000));
    const rows = this.db.prepare(`
      WITH RECURSIVE chain(
        id, owner_key, parent_id, role, kind, visibility,
        sender_type, sender_id, sender_name, sender_avatar, sender_color,
        mentions_json, content, meta_json, created_at, lvl
      ) AS (
        SELECT
          id, owner_key, parent_id, role, kind, visibility,
          sender_type, sender_id, sender_name, sender_avatar, sender_color,
          mentions_json, content, meta_json, created_at, 0
        FROM messages
        WHERE id = ? AND owner_key = ?
        UNION ALL
        SELECT
          m.id, m.owner_key, m.parent_id, m.role, m.kind, m.visibility,
          m.sender_type, m.sender_id, m.sender_name, m.sender_avatar, m.sender_color,
          m.mentions_json, m.content, m.meta_json, m.created_at, c.lvl + 1
        FROM messages m
        INNER JOIN chain c ON m.id = c.parent_id
        WHERE m.owner_key = ? AND c.lvl < ?
      )
      SELECT
        id, owner_key, parent_id, role, kind, visibility,
        sender_type, sender_id, sender_name, sender_avatar, sender_color,
        mentions_json, content, meta_json, created_at
      FROM chain
      ORDER BY lvl DESC
    `).all(headId, ownerKey, ownerKey, maxDepth) as any[];
    const ordered = rows.map(rowToMsg);
    if (opts?.stopAtSummary) {
      let lastSumIdx = -1;
      for (let i = ordered.length - 1; i >= 0; i--) {
        if (ordered[i].kind === 'compaction_checkpoint' || ordered[i].role === 'summary') {
          lastSumIdx = i;
          break;
        }
      }
      if (lastSumIdx >= 0) return ordered.slice(lastSumIdx);
    }
    return ordered;
  }

  forkConversation(
    ownerKey: string,
    sourceConvId: string,
    forkAtMsgId: string,
    newConvId?: string,
    title?: string,
    opts?: { taskId?: string; visibleIndex?: number },
  ): ConversationRecord {
    const src = this.getConversation(ownerKey, sourceConvId);
    if (!src) throw new Error('SOURCE_CONVERSATION_NOT_FOUND');
    const chain = this.getAncestorChain(ownerKey, sourceConvId, { limit: 1000 });
    let resolvedMsgId = chain.find((m) => m.id === forkAtMsgId)?.id || '';
    if (!resolvedMsgId) {
      const candidateTaskId = String(
        opts?.taskId
        || (forkAtMsgId.startsWith('agent-') ? forkAtMsgId.slice('agent-'.length) : ''),
      ).trim();
      if (candidateTaskId) {
        const byTask = chain.filter((m) => String((m.meta as any)?.taskId || '') === candidateTaskId);
        resolvedMsgId = byTask.find((m) => m.role === 'assistant')?.id || byTask[byTask.length - 1]?.id || '';
      }
    }
    if (!resolvedMsgId && typeof opts?.visibleIndex === 'number' && Number.isFinite(opts.visibleIndex)) {
      const visible = chain.filter((m) => !(m.visibility === 'llm_only' || m.kind === 'internal_wakeup'));
      if (opts.visibleIndex >= 0 && opts.visibleIndex < visible.length) {
        resolvedMsgId = visible[opts.visibleIndex].id;
      } else if (visible.length > 0 && opts.visibleIndex === visible.length - 1) {
        resolvedMsgId = visible[visible.length - 1].id;
      }
    }
    if (!resolvedMsgId) {
      throw new Error('FORK_MESSAGE_NOT_FOUND');
    }
    const id = newConvId || `conv-br-${crypto.randomBytes(5).toString('hex')}`;
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO conversations (
        conversation_id, owner_key, room_type, kind, title, head_message_id,
        parent_conv_id, parent_task_id, fork_at_msg_id, depth, role_label,
        status, result_summary, active_compaction_id, mcp_ver, mem_ver, active_sandbox, created_at, updated_at
      ) VALUES (?, ?, ?, 'branch', ?, ?, ?, NULL, ?, 0, NULL, 'idle', NULL, NULL, ?, ?, NULL, ?, ?)
    `).run(
      id,
      ownerKey,
      src.roomType || 'direct',
      (title || `${src.title || 'Chat'} · Branch`).slice(0, 120),
      resolvedMsgId,
      sourceConvId,
      resolvedMsgId,
      src.mcpVer,
      src.memVer,
      now,
      now,
    );
    return this.getConversation(ownerKey, id)!;
  }

  createSubagentConversation(
    ownerKey: string,
    opts: {
      conversationId?: string;
      parentConvId: string;
      parentTaskId: string;
      depth: number;
      roleLabel: string;
      mode: 'spawn' | 'fork';
      headMessageId?: string | null;
    },
  ): ConversationRecord {
    const id = opts.conversationId || `sub-${crypto.randomBytes(5).toString('hex')}`;
    const now = Date.now();
    const headId = opts.mode === 'fork' ? (opts.headMessageId || null) : null;
    this.db.prepare(`
      INSERT INTO conversations (
        conversation_id, owner_key, room_type, kind, title, head_message_id,
        parent_conv_id, parent_task_id, fork_at_msg_id, depth, role_label,
        status, result_summary, active_compaction_id, mcp_ver, mem_ver, active_sandbox, created_at, updated_at
      ) VALUES (?, ?, 'subagent', 'subagent', ?, ?, ?, ?, ?, ?, ?, 'running', NULL, NULL, 0, 0, NULL, ?, ?)
    `).run(
      id,
      ownerKey,
      opts.roleLabel.slice(0, 80),
      headId,
      opts.parentConvId,
      opts.parentTaskId,
      headId,
      Math.max(1, Number(opts.depth || 1)),
      opts.roleLabel.slice(0, 80),
      now,
      now,
    );
    return this.getConversation(ownerKey, id)!;
  }

  updateConversationMeta(
    ownerKey: string,
    conversationId: string,
    patch: Partial<{
      roomType: RoomType;
      title: string;
      status: string;
      resultSummary: string | null;
      activeCompactionId: string | null;
      mcpVer: number;
      memVer: number;
      skillVer: number;
      personaVer: number;
      generation: number;
      initialContextSnapshot: string | null;
      activeSandbox: Record<string, unknown> | null;
    }>,
  ): void {
    const sets: string[] = ['updated_at = ?'];
    const vals: any[] = [Date.now()];
    if (patch.roomType !== undefined) { sets.push('room_type = ?'); vals.push(patch.roomType); }
    if (patch.title !== undefined) { sets.push('title = ?'); vals.push(String(patch.title).slice(0, 120)); }
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(String(patch.status).slice(0, 32)); }
    if (patch.resultSummary !== undefined) { sets.push('result_summary = ?'); vals.push(patch.resultSummary); }
    if (patch.activeCompactionId !== undefined) { sets.push('active_compaction_id = ?'); vals.push(patch.activeCompactionId); }
    if (patch.mcpVer !== undefined) { sets.push('mcp_ver = ?'); vals.push(Number(patch.mcpVer || 0)); }
    if (patch.memVer !== undefined) { sets.push('mem_ver = ?'); vals.push(Number(patch.memVer || 0)); }
    if (patch.skillVer !== undefined) { sets.push('skill_ver = ?'); vals.push(Number(patch.skillVer || 0)); }
    if (patch.personaVer !== undefined) { sets.push('persona_ver = ?'); vals.push(Number(patch.personaVer || 0)); }
    if (patch.generation !== undefined) { sets.push('generation = ?'); vals.push(Math.max(1, Number(patch.generation || 1))); }
    if (patch.initialContextSnapshot !== undefined) { sets.push('initial_context_snapshot = ?'); vals.push(patch.initialContextSnapshot); }
    if (patch.activeSandbox !== undefined) {
      sets.push('active_sandbox = ?');
      vals.push(patch.activeSandbox ? JSON.stringify(patch.activeSandbox) : null);
    }
    vals.push(conversationId, ownerKey);
    this.db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE conversation_id = ? AND owner_key = ?`).run(...vals);
  }

  listChildSubagents(ownerKey: string, parentTaskId: string): ConversationRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM conversations
      WHERE owner_key = ? AND kind = 'subagent' AND parent_task_id = ?
      ORDER BY created_at ASC
    `).all(ownerKey, parentTaskId) as any[];
    return rows.map(rowToConv);
  }

  compactConversation(
    ownerKey: string,
    conversationId: string,
    summaryText: string,
    opts?: { keepRecentCount?: number; compactedCount?: number },
  ): MessageNode {
    const conv = this.ensureConversation(ownerKey, conversationId);
    const cleanSummary = String(summaryText || '').trim();
    const keepRecent = Math.max(0, Number(opts?.keepRecentCount || 0));
    const compactedCount = Number(opts?.compactedCount || 0) || undefined;
    let node: MessageNode;

    if (keepRecent > 0) {
      const chain = this.getAncestorChain(ownerKey, conversationId, { limit: 200, stopAtSummary: true });
      if (chain.length > keepRecent) {
        const splitIdx = chain.length - keepRecent;
        const firstRetained = chain[splitIdx];
        const splitParentId = firstRetained.parentId;
        const id = `msg-${crypto.randomBytes(6).toString('hex')}`;
        const now = Date.now();
        const meta: Record<string, unknown> = {
          compactedAt: now,
          keptRecentCount: keepRecent,
          ...(compactedCount ? { compactedCount } : {}),
          auto: true,
        };
        this.db.prepare(`
          INSERT INTO messages (
            id, owner_key, parent_id, role, kind, visibility,
            sender_type, sender_id, sender_name, sender_avatar, sender_color,
            mentions_json, content, meta_json, created_at
          ) VALUES (?, ?, ?, 'summary', 'compaction_checkpoint', 'public', 'system', 'system:compact', 'System', NULL, NULL, NULL, ?, ?, ?)
        `).run(id, ownerKey, splitParentId, cleanSummary, JSON.stringify(meta), now);
        this.db.prepare(
          'UPDATE messages SET parent_id = ? WHERE id = ? AND owner_key = ?'
        ).run(id, firstRetained.id, ownerKey);
        node = {
          id,
          ownerKey,
          parentId: splitParentId,
          role: 'summary',
          kind: 'compaction_checkpoint',
          visibility: 'public',
          senderType: 'system',
          senderId: 'system:compact',
          senderName: 'System',
          senderAvatar: null,
          senderColor: null,
          mentions: [],
          content: cleanSummary,
          meta,
          createdAt: now,
        };
      } else {
        node = this.appendMessage(ownerKey, conversationId, {
          role: 'summary',
          kind: 'compaction_checkpoint',
          visibility: 'public',
          senderType: 'system',
          senderId: 'system:compact',
          senderName: 'System',
          content: cleanSummary,
          meta: { compactedAt: Date.now(), ...(compactedCount ? { compactedCount } : {}) },
        });
      }
    } else {
      node = this.appendMessage(ownerKey, conversationId, {
        role: 'summary',
        kind: 'compaction_checkpoint',
        visibility: 'public',
        senderType: 'system',
        senderId: 'system:compact',
        senderName: 'System',
        content: cleanSummary,
        meta: { compactedAt: Date.now(), ...(compactedCount ? { compactedCount } : {}) },
      });
    }
    // Bump generation & reset version sync markers so next turn re-injects latest L1 cleanly.
    this.updateConversationMeta(ownerKey, conversationId, {
      activeCompactionId: node.id,
      mcpVer: 0,
      memVer: 0,
      skillVer: 0,
      personaVer: 0,
      generation: (conv.generation || 1) + 1,
      initialContextSnapshot: null,
    });
    return node;
  }

  clearConversation(ownerKey: string, conversationId: string): { cleared: boolean; prunedMessages: number } {
    const existing = this.getConversation(ownerKey, conversationId);
    if (!existing) return { cleared: false, prunedMessages: 0 };
    const now = Date.now();
    this.db.prepare(
      "UPDATE conversations SET head_message_id = NULL, active_compaction_id = NULL, mcp_ver = 0, mem_ver = 0, skill_ver = 0, persona_ver = 0, generation = COALESCE(generation, 1) + 1, initial_context_snapshot = NULL, status = 'idle', updated_at = ? WHERE conversation_id = ? AND owner_key = ?"
    ).run(now, conversationId, ownerKey);
    const prunedMessages = this.pruneUnreachableMessages(ownerKey);
    return { cleared: true, prunedMessages };
  }

  private pruneUnreachableMessages(ownerKey: string): number {
    const heads = this.db.prepare(
      'SELECT head_message_id FROM conversations WHERE owner_key = ? AND head_message_id IS NOT NULL'
    ).all(ownerKey) as Array<{ head_message_id: string }>;
    const reachable = new Set<string>();
    const allOwnerMsgs = this.db.prepare(
      'SELECT id, parent_id FROM messages WHERE owner_key = ?'
    ).all(ownerKey) as Array<{ id: string; parent_id: string | null }>;
    const parentById = new Map<string, string | null>();
    for (const m of allOwnerMsgs) parentById.set(m.id, m.parent_id);

    for (const h of heads) {
      let cur: string | null = h.head_message_id;
      while (cur && !reachable.has(cur)) {
        reachable.add(cur);
        cur = parentById.get(cur) || null;
      }
    }

    let prunedMessages = 0;
    const delMsg = this.db.prepare('DELETE FROM messages WHERE owner_key = ? AND id = ?');
    for (const m of allOwnerMsgs) {
      if (!reachable.has(m.id)) {
        delMsg.run(ownerKey, m.id);
        prunedMessages += 1;
      }
    }
    return prunedMessages;
  }

  /**
   * Safely deletes a conversation pointer and cascades deletion of its hidden `subagent` children,
   * while preserving ALL message nodes still reachable from sibling branches.
   */
  deleteConversationSafe(ownerKey: string, conversationId: string): { deleted: boolean; deletedSubagents: number; prunedMessages: number } {
    const existing = this.getConversation(ownerKey, conversationId);
    if (!existing) return { deleted: false, deletedSubagents: 0, prunedMessages: 0 };

    const subDel = this.db.prepare(
      "DELETE FROM conversations WHERE owner_key = ? AND kind = 'subagent' AND parent_conv_id = ?"
    ).run(ownerKey, conversationId);
    this.db.prepare('DELETE FROM conversations WHERE owner_key = ? AND conversation_id = ?').run(ownerKey, conversationId);

    const prunedMessages = this.pruneUnreachableMessages(ownerKey);

    return { deleted: true, deletedSubagents: Number(subDel.changes || 0), prunedMessages };
  }

  close(): void {
    try { this.db.close(); } catch {}
  }
}
