import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ConversationKind, ConversationRecord, MessageNode } from './cluster-adapters.ts';

function rowToConv(row: any): ConversationRecord {
  let activeSandbox: Record<string, unknown> | null = null;
  if (row.active_sandbox) {
    try { activeSandbox = JSON.parse(String(row.active_sandbox)); } catch { activeSandbox = null; }
  }
  return {
    conversationId: String(row.conversation_id),
    ownerKey: String(row.owner_key),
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
    mcpVer: Number(row.mcp_ver || 0),
    memVer: Number(row.mem_ver || 0),
    activeSandbox,
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

function rowToMsg(row: any): MessageNode {
  let meta: Record<string, unknown> = {};
  if (row.meta_json) {
    try { meta = JSON.parse(String(row.meta_json)); } catch { meta = {}; }
  }
  return {
    id: String(row.id),
    ownerKey: String(row.owner_key),
    parentId: row.parent_id ? String(row.parent_id) : null,
    role: String(row.role),
    content: String(row.content),
    meta,
    createdAt: Number(row.created_at || 0),
  };
}

/**
 * Native Node 24 SQLite KV + Immutable Message Tree storage (WAL mode, zero external dependencies).
 * Implements the exact same tree semantics as `POSTGRES_TREE_RLS_DDL` for seamless cloud upgrade.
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
        content TEXT NOT NULL,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_owner_parent ON messages (owner_key, parent_id);
      CREATE TABLE IF NOT EXISTS conversations (
        conversation_id TEXT NOT NULL,
        owner_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        head_message_id TEXT NULL,
        parent_conv_id TEXT NULL,
        parent_task_id TEXT NULL,
        fork_at_msg_id TEXT NULL,
        depth INTEGER NOT NULL DEFAULT 0,
        role_label TEXT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        result_summary TEXT NULL,
        mcp_ver INTEGER NOT NULL DEFAULT 0,
        mem_ver INTEGER NOT NULL DEFAULT 0,
        active_sandbox TEXT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner_key, conversation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_owner_kind ON conversations (owner_key, kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_parent_task ON conversations (owner_key, parent_task_id);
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
    opts?: { kind?: ConversationKind; title?: string; depth?: number; parentConvId?: string | null; parentTaskId?: string | null; roleLabel?: string | null },
  ): ConversationRecord {
    const existing = this.getConversation(ownerKey, conversationId);
    if (existing) return existing;
    const now = Date.now();
    this.db.prepare(`
      INSERT OR IGNORE INTO conversations (
        conversation_id, owner_key, kind, title, head_message_id,
        parent_conv_id, parent_task_id, fork_at_msg_id, depth, role_label,
        status, result_summary, mcp_ver, mem_ver, active_sandbox, created_at, updated_at
      ) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 'idle', NULL, 0, 0, NULL, ?, ?)
    `).run(
      conversationId,
      ownerKey,
      opts?.kind || 'user',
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
    input: { id?: string; role: string; content: string; meta?: Record<string, unknown> },
  ): MessageNode {
    const conv = this.ensureConversation(ownerKey, conversationId);
    const id = input.id || `msg-${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const metaJson = JSON.stringify(input.meta || {});
    this.db.prepare(`
      INSERT INTO messages (id, owner_key, parent_id, role, content, meta_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, ownerKey, conv.headMessageId, String(input.role), String(input.content), metaJson, now);
    this.db.prepare(`
      UPDATE conversations SET head_message_id = ?, updated_at = ?
      WHERE conversation_id = ? AND owner_key = ?
    `).run(id, now, conversationId, ownerKey);
    return {
      id,
      ownerKey,
      parentId: conv.headMessageId,
      role: String(input.role),
      content: String(input.content),
      meta: input.meta || {},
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
      WITH RECURSIVE chain(id, owner_key, parent_id, role, content, meta_json, created_at, lvl) AS (
        SELECT id, owner_key, parent_id, role, content, meta_json, created_at, 0
        FROM messages
        WHERE id = ? AND owner_key = ?
        UNION ALL
        SELECT m.id, m.owner_key, m.parent_id, m.role, m.content, m.meta_json, m.created_at, c.lvl + 1
        FROM messages m
        INNER JOIN chain c ON m.id = c.parent_id
        WHERE m.owner_key = ? AND c.lvl < ?
      )
      SELECT id, owner_key, parent_id, role, content, meta_json, created_at
      FROM chain
      ORDER BY lvl DESC
    `).all(headId, ownerKey, ownerKey, maxDepth) as any[];
    const ordered = rows.map(rowToMsg);
    if (opts?.stopAtSummary) {
      let lastSumIdx = -1;
      for (let i = ordered.length - 1; i >= 0; i--) {
        if (ordered[i].role === 'summary') { lastSumIdx = i; break; }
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
  ): ConversationRecord {
    const src = this.getConversation(ownerKey, sourceConvId);
    if (!src) throw new Error('SOURCE_CONVERSATION_NOT_FOUND');
    const chain = this.getAncestorChain(ownerKey, sourceConvId, { limit: 1000 });
    if (!chain.some((m) => m.id === forkAtMsgId)) {
      throw new Error('FORK_MESSAGE_NOT_FOUND');
    }
    const id = newConvId || `conv-br-${crypto.randomBytes(5).toString('hex')}`;
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO conversations (
        conversation_id, owner_key, kind, title, head_message_id,
        parent_conv_id, parent_task_id, fork_at_msg_id, depth, role_label,
        status, result_summary, mcp_ver, mem_ver, active_sandbox, created_at, updated_at
      ) VALUES (?, ?, 'branch', ?, ?, ?, NULL, ?, 0, NULL, 'idle', NULL, ?, ?, NULL, ?, ?)
    `).run(
      id,
      ownerKey,
      (title || `${src.title || 'Chat'} · Branch`).slice(0, 120),
      forkAtMsgId,
      sourceConvId,
      forkAtMsgId,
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
        conversation_id, owner_key, kind, title, head_message_id,
        parent_conv_id, parent_task_id, fork_at_msg_id, depth, role_label,
        status, result_summary, mcp_ver, mem_ver, active_sandbox, created_at, updated_at
      ) VALUES (?, ?, 'subagent', ?, ?, ?, ?, ?, ?, ?, 'running', NULL, 0, 0, NULL, ?, ?)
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
      title: string;
      status: string;
      resultSummary: string | null;
      mcpVer: number;
      memVer: number;
      activeSandbox: Record<string, unknown> | null;
    }>,
  ): void {
    const sets: string[] = ['updated_at = ?'];
    const vals: any[] = [Date.now()];
    if (patch.title !== undefined) { sets.push('title = ?'); vals.push(String(patch.title).slice(0, 120)); }
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(String(patch.status).slice(0, 32)); }
    if (patch.resultSummary !== undefined) { sets.push('result_summary = ?'); vals.push(patch.resultSummary); }
    if (patch.mcpVer !== undefined) { sets.push('mcp_ver = ?'); vals.push(Number(patch.mcpVer || 0)); }
    if (patch.memVer !== undefined) { sets.push('mem_ver = ?'); vals.push(Number(patch.memVer || 0)); }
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

  compactConversation(ownerKey: string, conversationId: string, summaryText: string): MessageNode {
    const node = this.appendMessage(ownerKey, conversationId, {
      role: 'summary',
      content: String(summaryText || '').trim(),
      meta: { compactedAt: Date.now() },
    });
    // Reset version sync markers so next turn automatically re-injects latest MCP catalog & memory.
    this.updateConversationMeta(ownerKey, conversationId, { mcpVer: 0, memVer: 0 });
    return node;
  }

  clearConversation(ownerKey: string, conversationId: string): { cleared: boolean; prunedMessages: number } {
    const existing = this.getConversation(ownerKey, conversationId);
    if (!existing) return { cleared: false, prunedMessages: 0 };
    const now = Date.now();
    this.db.prepare(
      "UPDATE conversations SET head_message_id = NULL, mcp_ver = 0, mem_ver = 0, status = 'idle', updated_at = ? WHERE conversation_id = ? AND owner_key = ?"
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
