import crypto from 'node:crypto';
import type { SqliteKvStore } from '../storage.ts';
import type { ControlWsHub } from '../ws-hub.ts';
import type { RequestCtx } from '../auth.ts';

export class PersonaMemoryPlugin {
  private readonly storage: SqliteKvStore;
  private readonly wsHub: ControlWsHub;
  constructor(storage: SqliteKvStore, wsHub: ControlWsHub) {
    this.storage = storage;
    this.wsHub = wsHub;
  }

  getMemoryVersion(ownerKey: string): number {
    const meta = this.storage.get<{ version?: number } | null>('memory_ver', ownerKey, null);
    return Number(meta?.version || 1);
  }

  private bumpMemoryVersion(ownerKey: string, note: string): number {
    const meta = this.storage.get<{ version?: number; notes?: Array<{ ver: number; text: string }> } | null>(
      'memory_ver',
      ownerKey,
      { version: 1, notes: [] },
    );
    const nextVer = Number(meta?.version || 1) + 1;
    const notes = [...(Array.isArray(meta?.notes) ? meta!.notes! : []), { ver: nextVer, text: note }].slice(-20);
    this.storage.set('memory_ver', ownerKey, { version: nextVer, notes, updatedAt: Date.now() });
    return nextVer;
  }

  getMemoryDeltaNote(ownerKey: string, sinceVer: number): { version: number; note: string } {
    const meta = this.storage.get<{ version?: number; notes?: Array<{ ver: number; text: string }> } | null>(
      'memory_ver',
      ownerKey,
      { version: 1, notes: [] },
    );
    const curVer = Number(meta?.version || 1);
    if (curVer <= sinceVer) return { version: curVer, note: '' };
    const notes = (meta?.notes || []).filter((n) => n.ver > sinceVer).map((n) => n.text).slice(-4);
    return { version: curVer, note: notes.join('；') || '长期记忆已更新' };
  }

  getMemory(ctx: RequestCtx) {
    const mem = this.storage.get<any>('memory', ctx.ownerKey, { summary: '', items: [] });
    return { ok: true, memory: mem && typeof mem === 'object' ? mem : { summary: '', items: [] }, memoryVersion: this.getMemoryVersion(ctx.ownerKey) };
  }

  saveMemory(ctx: RequestCtx, body: Record<string, any>) {
    const cur = this.getMemory(ctx).memory;
    const next = {
      summary: typeof body.summary === 'string' ? body.summary.slice(0, 16000) : cur.summary || '',
      items: Array.isArray(body.items) ? body.items.slice(0, 100) : cur.items || [],
      updatedAt: Date.now(),
    };
    this.storage.set('memory', ctx.ownerKey, next);
    const ver = this.bumpMemoryVersion(ctx.ownerKey, '长期记忆已更新');
    this.wsHub.broadcastOwner(ctx.ownerKey, { type: 'memory.updated', memory: next, memoryVersion: ver });
    return { ok: true, memory: next, memoryVersion: ver };
  }

  addMemoryItem(ctx: RequestCtx, body: Record<string, any>) {
    let title = String(body.title || '').trim().slice(0, 20);
    let summary = String(body.summary || body.text || '').trim().slice(0, 100);
    const detailBody = String(body.body || '').trim().slice(0, 10000);
    const rawContent = String(body.content || '').trim().slice(0, 10000);
    const kind = (body.kind === 'full' || body.kind === 'detail' || detailBody) ? 'full' : 'brief';
    const content = rawContent || [title, summary, detailBody].filter(Boolean).join('\n');
    if (!content && !title && !summary && !detailBody) {
      return { status: 400, body: { ok: false, error: 'EMPTY_CONTENT', message: '请填写标题或摘要内容' } };
    }
    if (!title) title = (summary || content).slice(0, 20);
    if (!summary) summary = (content || title).slice(0, 100);
    const mem = this.getMemory(ctx).memory;
    const items = Array.isArray(mem.items) ? [...mem.items] : [];
    const now = Date.now();
    const item = {
      id: `mem-${crypto.randomBytes(4).toString('hex')}`,
      title,
      summary,
      body: detailBody,
      kind,
      content,
      category: String(body.category || 'preference').slice(0, 32),
      createdAt: now,
      updatedAt: now,
    };
    items.unshift(item);
    const next = { ...mem, items: items.slice(0, 100), updatedAt: now };
    this.storage.set('memory', ctx.ownerKey, next);
    const ver = this.bumpMemoryVersion(ctx.ownerKey, `新增记忆：${title.slice(0, 20)}`);
    this.wsHub.broadcastOwner(ctx.ownerKey, { type: 'memory.updated', memory: next, memoryVersion: ver });
    return { status: 201, body: { ok: true, item, memory: next, memoryVersion: ver } };
  }

  updateMemoryItem(ctx: RequestCtx, itemId: string, body: Record<string, any>) {
    const mem = this.getMemory(ctx).memory;
    const items = Array.isArray(mem.items) ? [...mem.items] : [];
    const hit = items.find((x: any) => String(x.id) === itemId);
    if (!hit) return { status: 404, body: { ok: false, error: 'NOT_FOUND', message: '记忆条目不存在' } };
    const now = Date.now();
    if (body.title !== undefined) hit.title = String(body.title || '').trim().slice(0, 20);
    if (body.summary !== undefined || body.text !== undefined) hit.summary = String(body.summary ?? body.text ?? '').trim().slice(0, 100);
    if (body.body !== undefined) hit.body = String(body.body || '').trim().slice(0, 10000);
    if (body.kind !== undefined) hit.kind = (body.kind === 'full' || body.kind === 'detail') ? 'full' : 'brief';
    if (hit.body && hit.kind !== 'full') hit.kind = 'full';
    if (body.category !== undefined) hit.category = String(body.category || 'preference').slice(0, 32);
    const rawContent = body.content !== undefined ? String(body.content || '').trim().slice(0, 10000) : '';
    hit.content = rawContent || [hit.title, hit.summary, hit.body].filter(Boolean).join('\n');
    if (!hit.content && !hit.title && !hit.summary && !hit.body) {
      return { status: 400, body: { ok: false, error: 'EMPTY_CONTENT', message: '请填写标题或摘要内容' } };
    }
    if (!hit.title) hit.title = (hit.summary || hit.content).slice(0, 20);
    if (!hit.summary) hit.summary = (hit.content || hit.title).slice(0, 100);
    hit.updatedAt = now;
    const next = { ...mem, items, updatedAt: now };
    this.storage.set('memory', ctx.ownerKey, next);
    const ver = this.bumpMemoryVersion(ctx.ownerKey, `更新记忆：${String(hit.title || hit.content || '').slice(0, 24)}`);
    this.wsHub.broadcastOwner(ctx.ownerKey, { type: 'memory.updated', memory: next, memoryVersion: ver });
    return { status: 200, body: { ok: true, item: hit, memory: next, memoryVersion: ver } };
  }

  deleteMemoryItem(ctx: RequestCtx, itemId: string) {
    const mem = this.getMemory(ctx).memory;
    const removed = (Array.isArray(mem.items) ? mem.items : []).find((x: any) => String(x.id) === itemId);
    const items = (Array.isArray(mem.items) ? mem.items : []).filter((x: any) => String(x.id) !== itemId);
    const next = { ...mem, items, updatedAt: Date.now() };
    this.storage.set('memory', ctx.ownerKey, next);
    const ver = this.bumpMemoryVersion(ctx.ownerKey, removed ? `已删除记忆：${String(removed.title || removed.content || '').slice(0, 32)}` : '已删除一条记忆');
    this.wsHub.broadcastOwner(ctx.ownerKey, { type: 'memory.updated', memory: next, memoryVersion: ver });
    return { ok: true, deleted: true, memory: next, memoryVersion: ver };
  }

  searchMemory(ctx: RequestCtx, query: string, limit = 8) {
    const q = (query || '').trim().toLowerCase();
    const max = Math.max(1, Math.min(50, Number(limit) || 8));
    const mem = this.getMemory(ctx).memory;
    const matched = (Array.isArray(mem.items) ? mem.items : []).filter((x: any) => {
      if (!q) return true;
      const hay = [x.title, x.summary, x.body, x.content, x.category].map((v) => String(v || '')).join('\n').toLowerCase();
      return hay.includes(q);
    }).slice(0, max);
    return { ok: true, items: matched, hits: matched, summary: mem.summary || '' };
  }

  getPersonaVersion(ownerKey: string): number {
    const meta = this.storage.get<{ version?: number } | null>('persona_ver', ownerKey, null);
    return Number(meta?.version || 1);
  }

  bumpPersonaVersion(ownerKey: string, note: string): number {
    const meta = this.storage.get<{ version?: number; notes?: Array<{ ver: number; text: string }> } | null>(
      'persona_ver',
      ownerKey,
      { version: 1, notes: [] },
    );
    const nextVer = Number(meta?.version || 1) + 1;
    const notes = [...(Array.isArray(meta?.notes) ? meta!.notes! : []), { ver: nextVer, text: note }].slice(-20);
    this.storage.set('persona_ver', ownerKey, { version: nextVer, notes, updatedAt: Date.now() });
    return nextVer;
  }

  getPersonaDeltaNote(ownerKey: string, sinceVer: number): { version: number; note: string } {
    const meta = this.storage.get<{ version?: number; notes?: Array<{ ver: number; text: string }> } | null>(
      'persona_ver',
      ownerKey,
      { version: 1, notes: [] },
    );
    const curVer = Number(meta?.version || 1);
    if (curVer <= sinceVer) return { version: curVer, note: '' };
    const notes = (meta?.notes || []).filter((n) => n.ver > sinceVer).map((n) => n.text).slice(-3);
    return { version: curVer, note: notes.join('；') || '当前人格设定已更新' };
  }

  getIdentity(ctx: RequestCtx) {
    const ident = this.storage.get<any>('identity', ctx.ownerKey, { displayName: 'MioAgent', soul: '' });
    return { ok: true, identity: ident };
  }

  saveIdentity(ctx: RequestCtx, body: Record<string, any>) {
    const ident = { displayName: String(body.displayName || 'MioAgent').slice(0, 64), soul: String(body.soul || '').slice(0, 16000), updatedAt: Date.now() };
    this.storage.set('identity', ctx.ownerKey, ident);
    this.bumpPersonaVersion(ctx.ownerKey, `当前助手设定已更新为「${ident.displayName}」${ident.soul ? ` — ${ident.soul.slice(0, 240)}` : ''}`);
    return { ok: true, identity: ident };
  }

  resetIdentity(ctx: RequestCtx) {
    const now = Date.now();
    const ident = { displayName: 'MioAgent', soul: '', updatedAt: now };
    this.storage.set('identity', ctx.ownerKey, ident);
    const personas = this.storage.get<any[]>('personas', ctx.ownerKey, []);
    if (Array.isArray(personas) && personas.length) {
      const def = personas.find((p: any) => p.id === 'default' || p.isDefault);
      if (def) {
        def.name = 'MioAgent';
        def.markdown = '';
        def.updatedAt = now;
        this.storage.set('personas', ctx.ownerKey, personas);
      }
    }
    this.bumpPersonaVersion(ctx.ownerKey, '已恢复默认人格「MioAgent」');
    return { ok: true, identity: ident };
  }

  listPersonas(ctx: RequestCtx) {
    const raw = this.storage.get<any[]>('personas', ctx.ownerKey, []);
    const list = Array.isArray(raw) ? raw.filter((p) => p && typeof p === 'object') : [];
    const hasDefault = list.some((p: any) => p.id === 'default' || p.isDefault);
    if (!hasDefault) {
      const ident = this.getIdentity(ctx).identity;
      list.unshift({
        id: 'default',
        name: ident.displayName || 'MioAgent',
        markdown: ident.soul || '',
        isDefault: true,
        updatedAt: Date.now(),
      });
      this.storage.set('personas', ctx.ownerKey, list);
    }
    const activeId = this.storage.get<string>('active_persona', ctx.ownerKey, 'default');
    return { ok: true, personas: list, activeId, activePersonaId: activeId };
  }

  setActivePersona(ctx: RequestCtx, personaId: string) {
    const targetId = personaId || 'default';
    this.storage.set('active_persona', ctx.ownerKey, targetId);
    const list = this.listPersonas(ctx).personas;
    const hit = list.find((x: any) => x.id === targetId);
    const desc = hit
      ? `已切换人格为「${hit.name || targetId}」${hit.markdown ? ` — ${String(hit.markdown).slice(0, 240)}` : ''}`
      : `已切换人格（${targetId}）`;
    const personaVersion = this.bumpPersonaVersion(ctx.ownerKey, desc);
    return { ok: true, activeId: targetId, personaVersion };
  }
}
