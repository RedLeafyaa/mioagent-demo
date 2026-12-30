import type { ControlWsHub } from './ws-hub.ts';
import type { RequestCtx } from './auth.ts';

export type BrowserIsolationMode = 'shared' | 'isolated';

export interface V4SlotMeta {
  convId: string;
  slotIndex: number;
  url: string;
  mode: BrowserIsolationMode;
}

export interface V4SessionMeta {
  sessionId: string;
  ownerKey: string;
  tenantId: string;
  conversationId: string;
  url: string;
  mode: BrowserIsolationMode;
  maxSlots: number;
  slots: Map<string, V4SlotMeta>;
}

/** Pure v4 Browser Sandbox Proxy (zero v3 Python fallback). */
export class BrowserV4Proxy {
  readonly baseUrl: string;
  private readonly wsHub: ControlWsHub;
  private readonly sessions = new Map<string, V4SessionMeta>();
  private readonly pendingAcquire = new Map<string, Promise<{ status: number; body: any }>>();
  private resolveConversationTitle?: (ownerKey: string, convId: string) => string;

  constructor(
    baseUrl: string,
    wsHub: ControlWsHub,
    opts?: { resolveConversationTitle?: (ownerKey: string, convId: string) => string },
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.wsHub = wsHub;
    this.resolveConversationTitle = opts?.resolveConversationTitle;
  }

  private getConvTitle(ownerKey: string, convId: string): string {
    if (!convId || convId === 'default' || convId === 'conv-default') return '默认对话';
    if (this.resolveConversationTitle) {
      const t = String(this.resolveConversationTitle(ownerKey, convId) || '').trim();
      if (t && !/^conv-[0-9a-f-]{8,}$/i.test(t)) return t;
    }
    return '未命名对话';
  }

  getSlotForConversation(ownerKey: string, sid: string, convId: string): number {
    const meta = this.sessions.get(sid);
    if (!meta || meta.ownerKey !== ownerKey) return 0;
    return meta.slots.get(convId)?.slotIndex ?? 0;
  }

  listOwnerSessions(ownerKey: string) {
    return [...this.sessions.values()]
      .filter((m) => m.ownerKey === ownerKey)
      .map((m) => ({
        sessionId: m.sessionId,
        mode: m.mode,
        maxSlots: m.maxSlots,
        conversationId: m.conversationId,
        conversationTitle: this.getConvTitle(ownerKey, m.conversationId),
        url: m.url,
        slots: [...m.slots.values()].map((sl) => ({
          convId: sl.convId,
          conversationId: sl.convId,
          conversationTitle: this.getConvTitle(ownerKey, sl.convId),
          slotIndex: sl.slotIndex,
          url: sl.url,
          mode: sl.mode,
        })),
      }));
  }

  private hdrs(ctx: RequestCtx): Record<string, string> {
    return {
      'content-type': 'application/json',
      'x-mio-tenant-id': ctx.tenantId,
      'x-mio-owner-key': ctx.ownerKey,
      'x-mio-is-guest': ctx.isGuest ? '1' : '0',
    };
  }

  isOwnedBy(sid: string, ownerKey: string): boolean {
    const meta = this.sessions.get(sid);
    return Boolean(meta && meta.ownerKey === ownerKey);
  }

  hasSession(sid: string): boolean {
    return this.sessions.has(sid);
  }

  private async isSessionAlive(sid: string, ownerKey: string): Promise<boolean> {
    try {
      const chk = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/viewer`, {
        headers: { 'x-mio-owner-key': ownerKey },
        signal: AbortSignal.timeout(3000),
      });
      if (chk.status === 200) return true;
      this.sessions.delete(sid);
      return false;
    } catch {
      this.sessions.delete(sid);
      return false;
    }
  }

  /**
   * Returns a live unrecycled session ID for lifecycle-based RL-01 approval.
   * In `isolated` mode, ONLY matches a container owned by `convId` (never steals another chat's container).
   */
  async getLiveSessionId(ownerKey: string, convId = '', mode: BrowserIsolationMode = 'shared'): Promise<string | null> {
    const owned = [...this.sessions.values()].filter((m) => m.ownerKey === ownerKey);
    const existing = mode === 'isolated'
      ? owned.find((m) => m.slots.has(convId))
      : (owned.find((m) => m.slots.has(convId)) || owned[0]);
    if (!existing) return null;
    const alive = await this.isSessionAlive(existing.sessionId, ownerKey);
    return alive ? existing.sessionId : null;
  }

  async hasLiveSession(ownerKey: string, convId = '', mode: BrowserIsolationMode = 'shared'): Promise<boolean> {
    return Boolean(await this.getLiveSessionId(ownerKey, convId, mode));
  }

  async createSession(ctx: RequestCtx, body: Record<string, any>) {
    const convId = String(body.conversationId || ctx.conversationId || 'default');
    const url = String(body.url || body.initialUrl || 'https://example.com');
    const mode: BrowserIsolationMode = body.mode === 'isolated' ? 'isolated' : 'shared';
    const maxSlots = Math.max(1, Math.min(5, Number(body.maxSlots || 3) || 3));
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions`, {
        method: 'POST',
        headers: this.hdrs(ctx),
        body: JSON.stringify({ url, mode, maxSlots }),
      });
      const data: any = await r.json().catch(() => ({}));
      if ((r.status === 200 || r.status === 201) && data?.sessionId) {
        const sid = String(data.sessionId);
        const curUrl = String(data.currentUrl || url);
        data.viewerPath = `/api/v4/browser/sessions/${sid}/viewer`;
        data.streamMode = 'v4-desktop';
        data.mode = mode;
        data.maxSlots = maxSlots;
        data.slot = 0;
        const slots = new Map<string, V4SlotMeta>();
        this.sessions.set(sid, {
          sessionId: sid,
          ownerKey: ctx.ownerKey,
          tenantId: ctx.tenantId,
          conversationId: convId,
          url: curUrl,
          mode,
          maxSlots,
          slots,
        });
      }
      return { status: r.status, body: data };
    } catch (err: any) {
      return { status: 503, body: { ok: false, error: 'V4_BROWSER_UNAVAILABLE', detail: String(err?.message || err) } };
    }
  }

  private async requestSlotOnContainer(
    ctx: RequestCtx,
    meta: V4SessionMeta,
    convId: string,
    initialUrl?: string,
    forceReuse = false,
    slotMode?: BrowserIsolationMode,
    forceReuseSlotIndex?: number,
  ): Promise<{
    ok: boolean;
    status?: number;
    limitError?: any;
    slotIndex: number;
    sharedOverflow: boolean;
    url: string;
    owner: string;
    width: number;
    height: number;
    mode: BrowserIsolationMode;
  }> {
    const reqMode: BrowserIsolationMode = slotMode === 'isolated' ? 'isolated' : (slotMode === 'shared' ? 'shared' : meta.mode);
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(meta.sessionId)}/slots/acquire`, {
        method: 'POST',
        headers: this.hdrs(ctx),
        body: JSON.stringify({
          conversationId: convId,
          ...(initialUrl ? { url: initialUrl } : {}),
          ...(forceReuse ? { forceReuse: true } : {}),
          ...(forceReuseSlotIndex !== undefined ? { forceReuseSlotIndex } : {}),
          ...(slotMode ? { mode: slotMode } : {}),
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const d: any = await r.json().catch(() => ({}));
      if (r.status === 409 && d?.error === 'SHARED_SLOT_LIMIT_REACHED') {
        return {
          ok: false,
          status: 409,
          limitError: d,
          slotIndex: 0,
          sharedOverflow: false,
          url: meta.url,
          owner: 'agent',
          width: 1280,
          height: 800,
          mode: reqMode,
        };
      }
      if (r.status === 200 && d?.ok) {
        const slotIndex = Number(d.slotIndex ?? 0) || 0;
        const slotUrl = String(d.url || initialUrl || meta.url);
        const actualSlotMode: BrowserIsolationMode = d.mode === 'isolated' ? 'isolated' : (d.mode === 'shared' ? 'shared' : reqMode);
        meta.slots.set(convId, { convId, slotIndex, url: slotUrl, mode: actualSlotMode });
        if (initialUrl) meta.url = slotUrl;
        return {
          ok: true,
          slotIndex,
          sharedOverflow: Boolean(d.sharedOverflow),
          url: slotUrl,
          owner: String(d.session?.owner || 'agent'),
          width: Number(d.session?.width || 1280),
          height: Number(d.session?.height || 800),
          mode: actualSlotMode,
        };
      }
      return { ok: false, slotIndex: 0, sharedOverflow: false, url: meta.url, owner: 'agent', width: 1280, height: 800, mode: reqMode };
    } catch {
      return { ok: false, slotIndex: 0, sharedOverflow: false, url: meta.url, owner: 'agent', width: 1280, height: 800, mode: reqMode };
    }
  }

  async releaseSlot(ctx: RequestCtx, sid: string, convId: string, opts?: { slotIndex?: number }) {
    const meta = this.sessions.get(sid);
    if (!meta || meta.ownerKey !== ctx.ownerKey) {
      return { status: 404, body: { ok: false, error: 'SESSION_NOT_FOUND' } };
    }
    const targetSlot = opts?.slotIndex !== undefined && Number.isFinite(Number(opts.slotIndex))
      ? Number(opts.slotIndex)
      : undefined;
    if (targetSlot !== undefined) {
      for (const [cid, sl] of [...meta.slots.entries()]) {
        if (sl.slotIndex === targetSlot) meta.slots.delete(cid);
      }
    } else {
      meta.slots.delete(convId);
    }
    try {
      await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/slots/release`, {
        method: 'POST',
        headers: this.hdrs(ctx),
        body: JSON.stringify({
          conversationId: convId,
          ...(targetSlot !== undefined ? { slotIndex: targetSlot } : {}),
        }),
        signal: AbortSignal.timeout(8_000),
      });
    } catch { /* ignore */ }
    if (meta.slots.size === 0) {
      return this.deleteSession(ctx, sid);
    }
    return { status: 200, body: { ok: true, sessionId: sid, releasedConvId: convId, remainingSlots: meta.slots.size } };
  }

  async acquireSession(ctx: RequestCtx, body: Record<string, any>) {
    // Single-flight per owner so concurrent retries never orphan an active browser iframe session
    const prev = this.pendingAcquire.get(ctx.ownerKey);
    if (prev) {
      await prev.catch(() => {});
    }
    const p = this.acquireSessionInner(ctx, body);
    this.pendingAcquire.set(ctx.ownerKey, p);
    try {
      return await p;
    } finally {
      if (this.pendingAcquire.get(ctx.ownerKey) === p) {
        this.pendingAcquire.delete(ctx.ownerKey);
      }
    }
  }

  private async acquireSessionInner(ctx: RequestCtx, body: Record<string, any>) {
    const convId = String(body.conversationId || ctx.conversationId || 'default');
    const initialUrl = body.initialUrl || body.url ? String(body.initialUrl || body.url) : '';
    const mode: BrowserIsolationMode = body.mode === 'isolated' ? 'isolated' : 'shared';
    const limit = ctx.isGuest ? 1 : 3;

    // 1. User chose to close & release an existing slot window or occupied browser before starting a new one
    if (body.releaseSessionId && (body.releaseSlotIndex !== undefined || body.releaseSlotConvId)) {
      const relId = String(body.releaseSessionId);
      const relConvId = String(body.releaseSlotConvId || '');
      const relSlotIdx = body.releaseSlotIndex !== undefined && Number.isFinite(Number(body.releaseSlotIndex))
        ? Number(body.releaseSlotIndex)
        : undefined;
      if (this.isOwnedBy(relId, ctx.ownerKey)) {
        await this.releaseSlot(ctx, relId, relConvId, { slotIndex: relSlotIdx }).catch(() => {});
      }
    } else if (body.releaseSessionId) {
      const relId = String(body.releaseSessionId);
      if (this.isOwnedBy(relId, ctx.ownerKey)) {
        await this.deleteSession(ctx, relId).catch(() => {});
      }
    }

    // 2. User chose to temporarily reuse an existing occupied browser (opens inside it)
    if (body.forceReuseSessionId) {
      const reuseId = String(body.forceReuseSessionId);
      const reuseMeta = this.sessions.get(reuseId);
      const reuseSlotIdx = body.forceReuseSlotIndex !== undefined && Number.isFinite(Number(body.forceReuseSlotIndex))
        ? Number(body.forceReuseSlotIndex)
        : undefined;
      if (reuseMeta && reuseMeta.ownerKey === ctx.ownerKey && (await this.isSessionAlive(reuseId, ctx.ownerKey))) {
        const slotRes = await this.requestSlotOnContainer(ctx, reuseMeta, convId, initialUrl || undefined, true, mode, reuseSlotIdx);
        const payload = {
          ok: true, sessionId: reuseId, token: '', wsPath: `/ws/browser/sessions/${reuseId}`,
          viewerPath: `/api/v4/browser/sessions/${reuseId}/viewer`, vncWsPath: '',
          streamMode: 'v4-desktop', mode: slotRes.mode, maxSlots: reuseMeta.maxSlots,
          slot: slotRes.slotIndex, sharedOverflow: slotRes.sharedOverflow,
          url: slotRes.url, owner: slotRes.owner, activeTargetId: '', tabs: [],
          width: slotRes.width, height: slotRes.height, conversationId: convId,
        };
        if (!body?.silent) this.wsHub.broadcastOwner(ctx.ownerKey, { ...payload, type: 'sandbox.ready', ts: Date.now() });
        return { status: 200, body: payload };
      }
    }

    // Prune stale sessions for this owner
    const ownedCandidates = [...this.sessions.values()].filter((m) => m.ownerKey === ctx.ownerKey).reverse();
    const liveOwned: V4SessionMeta[] = [];
    for (const m of ownedCandidates) {
      if (await this.isSessionAlive(m.sessionId, ctx.ownerKey)) liveOwned.push(m);
    }

    const existing = liveOwned.find((m) => m.slots.has(convId))
      || liveOwned.find((m) => m.maxSlots > 1)
      || liveOwned[0];

    let sid = '';
    let curUrl = initialUrl || 'https://example.com';
    let owner = 'agent';
    let width = 1280;
    let height = 800;
    let slot = 0;
    let sharedOverflow = false;
    let actualMode: BrowserIsolationMode = mode;
    let maxSlots = 3;

    if (existing) {
      sid = existing.sessionId;
      maxSlots = existing.maxSlots;
      const slotRes = await this.requestSlotOnContainer(ctx, existing, convId, initialUrl || undefined, false, mode);
      if (!slotRes.ok && slotRes.status === 409) {
        const bySlot = new Map<number, V4SlotMeta[]>();
        for (const sl of existing.slots.values()) {
          const arr = bySlot.get(sl.slotIndex) || [];
          arr.push(sl);
          bySlot.set(sl.slotIndex, arr);
        }
        const occupiedSessions = [...bySlot.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([slotIndex, group]) => {
            const titles = group.map((g) => this.getConvTitle(ctx.ownerKey, g.convId));
            const primaryTitle = titles.find((t) => t !== '未命名对话' && t !== '默认对话') || titles[0] || '未命名对话';
            const displayTitle = group.length > 1
              ? `窗口 #${slotIndex + 1} · ${primaryTitle}（${group.length} 个对话共用）`
              : `窗口 #${slotIndex + 1} · ${primaryTitle}`;
            return {
              sessionId: existing.sessionId,
              conversationId: group[0].convId,
              conversationTitle: displayTitle,
              url: group[0].url,
              mode: group[0].mode,
              slotIndex,
              sharedCount: group.length,
              releaseKind: 'slot',
              releaseSlotIndex: slotIndex,
            };
          });
        const slotLimit = Number(slotRes.limitError?.limit || existing.maxSlots) || existing.maxSlots;
        return {
          status: 409,
          body: {
            ok: false,
            error: 'BROWSER_CONTAINER_LIMIT_REACHED',
            limit: slotLimit,
            activeCount: occupiedSessions.length,
            isGuest: ctx.isGuest,
            mode: existing.mode,
            targetConversationId: convId,
            targetUrl: initialUrl || curUrl,
            occupiedSessions,
            message: `当前已有 ${occupiedSessions.length}/${slotLimit} 个窗口正在使用：${occupiedSessions.map((o) => `「${o.conversationTitle}」`).join('、')}。请先关闭其中某个窗口或临时共用现有窗口。`,
          },
        };
      }
      if (!slotRes.ok) {
        return { status: 503, body: { ok: false, error: 'BROWSER_SLOT_ACQUIRE_FAILED' } };
      }
      actualMode = slotRes.mode;
      slot = slotRes.slotIndex;
      sharedOverflow = slotRes.sharedOverflow;
      curUrl = slotRes.url;
      owner = slotRes.owner;
      width = slotRes.width;
      height = slotRes.height;
      if (initialUrl) {
        const nr = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/navigate`, {
          method: 'POST',
          headers: this.hdrs(ctx),
          body: JSON.stringify({ url: initialUrl, slot, agentKey: convId }),
        }).catch(() => null);
        if (nr) {
          const nd: any = await nr.json().catch(() => ({}));
          if (nr.status === 423) return { status: 423, body: nd };
          curUrl = String(nd.url || initialUrl);
          existing.url = curUrl;
          const sl = existing.slots.get(convId);
          if (sl) sl.url = curUrl;
        }
      }
    } else {
      // Enforce container quota (Guest max 1 / Account max 3)
      if (liveOwned.length >= limit) {
        const occupiedSessions = liveOwned.map((s) => ({
          sessionId: s.sessionId,
          conversationId: s.conversationId,
          conversationTitle: this.getConvTitle(ctx.ownerKey, s.conversationId),
          url: s.url,
          mode: s.mode,
          releaseKind: 'container',
        }));
        return {
          status: 409,
          body: {
            ok: false,
            error: 'BROWSER_CONTAINER_LIMIT_REACHED',
            limit,
            activeCount: liveOwned.length,
            isGuest: ctx.isGuest,
            mode,
            targetConversationId: convId,
            targetUrl: initialUrl || curUrl,
            occupiedSessions,
            message: `当前已有 ${liveOwned.length}/${limit} 个对话正在使用浏览器：${occupiedSessions.map((o) => `「${o.conversationTitle}」(${o.url})`).join('、')}。请先关闭其中一个，或临时共用现有窗口，或改用轻量网页抓取。`,
          },
        };
      }

      const requestedUrl = curUrl;
      const created = await this.createSession(ctx, { url: requestedUrl, conversationId: convId, mode, maxSlots });
      if (created.status >= 400 || !created.body?.sessionId) return created;
      sid = String(created.body.sessionId);
      const rawCreatedUrl = String(created.body.currentUrl || '');
      curUrl = rawCreatedUrl && rawCreatedUrl !== 'about:blank' ? rawCreatedUrl : requestedUrl;
      owner = String(created.body.owner || 'agent');
      width = Number(created.body.width || 1280);
      height = Number(created.body.height || 800);
      actualMode = mode;
      const meta = this.sessions.get(sid);
      if (meta) {
        const slotRes = await this.requestSlotOnContainer(ctx, meta, convId, curUrl, false, mode);
        if (!slotRes.ok) {
          await this.deleteSession(ctx, sid).catch(() => {});
          return { status: 503, body: { ok: false, error: 'BROWSER_SLOT_ACQUIRE_FAILED' } };
        }
        slot = slotRes.slotIndex;
        sharedOverflow = slotRes.sharedOverflow;
        actualMode = slotRes.mode;
        curUrl = slotRes.url;
        owner = slotRes.owner;
        width = slotRes.width;
        height = slotRes.height;
      }
    }

    const payload = {
      ok: true, sessionId: sid, token: '', wsPath: `/ws/browser/sessions/${sid}`,
      viewerPath: `/api/v4/browser/sessions/${sid}/viewer`, vncWsPath: '',
      streamMode: 'v4-desktop', mode: actualMode, maxSlots, slot, sharedOverflow,
      url: curUrl, owner, activeTargetId: '', tabs: [], width, height, conversationId: convId,
    };
    const ev = { ...payload, type: 'sandbox.ready', conversationId: convId, ts: Date.now() };
    if (!body?.silent) {
      this.wsHub.broadcastOwner(ctx.ownerKey, ev);
    }
    return { status: 200, body: payload };
  }

  async getScreenshot(ctx: RequestCtx, sid: string, format: 'jpeg' | 'png' = 'jpeg', slot = 0) {
    const meta = this.sessions.get(sid);
    if (meta && meta.ownerKey !== ctx.ownerKey) {
      return {
        status: 404,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ ok: false, error: 'SESSION_NOT_FOUND' })),
      };
    }
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/screenshot?format=${format}&slot=${Math.max(0, Number(slot) || 0)}`, {
        headers: this.hdrs(ctx),
      });
      const contentType = r.headers.get('content-type') || (format === 'png' ? 'image/png' : 'image/jpeg');
      const body = Buffer.from(await r.arrayBuffer());
      return { status: r.status, contentType, body };
    } catch (err: any) {
      return {
        status: 503,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ ok: false, error: 'V4_BROWSER_UNAVAILABLE', detail: String(err?.message || err) })),
      };
    }
  }

  async forwardControl(ctx: RequestCtx, sid: string, action: 'input' | 'takeover' | 'quality' | 'reopen', body: Record<string, any>) {
    const meta = this.sessions.get(sid);
    if (meta && meta.ownerKey !== ctx.ownerKey) {
      return { status: 404, body: { ok: false, error: 'SESSION_NOT_FOUND' } };
    }
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/${action}`, {
        method: 'POST', headers: this.hdrs(ctx), body: JSON.stringify(body || {}),
      });
      const data: any = await r.json().catch(() => ({ ok: r.status < 400 }));
      return { status: r.status, body: data };
    } catch (err: any) {
      return { status: 503, body: { ok: false, error: 'V4_BROWSER_UNAVAILABLE', detail: String(err?.message || err) } };
    }
  }

  async getViewerHtml(ctx: RequestCtx, sid: string, queryStr = '') {
    const meta = this.sessions.get(sid);
    if (meta && meta.ownerKey !== ctx.ownerKey) {
      return { status: 403, html: 'Forbidden' };
    }
    const qs = queryStr ? (queryStr.startsWith('?') ? queryStr : `?${queryStr}`) : '';
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/viewer${qs}`, {
        headers: this.hdrs(ctx),
      });
      return { status: r.status, html: await r.text() };
    } catch (err: any) {
      return { status: 503, html: `V4 Browser Unavailable: ${String(err?.message || err)}` };
    }
  }

  async forwardAction(ctx: RequestCtx, sid: string, action: 'navigate' | 'snapshot' | 'extract' | 'click' | 'type' | 'scroll' | 'run-flow', body: Record<string, any>) {
    const meta = this.sessions.get(sid);
    if (meta && meta.ownerKey !== ctx.ownerKey) return { status: 404, body: { ok: false, error: 'SESSION_NOT_FOUND' } };
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/${action}`, {
        method: 'POST', headers: this.hdrs(ctx), body: JSON.stringify(body || {}),
      });
      const data: any = await r.json().catch(() => ({}));
      if (r.status === 200 && data?.url) {
        if (meta) meta.url = String(data.url);
        const ev = { type: 'sandbox.url', sessionId: sid, url: String(data.url), conversationId: meta?.conversationId || ctx.conversationId, ts: Date.now() };
        this.wsHub.broadcastOwner(ctx.ownerKey, ev);
      }
      return { status: r.status, body: data };
    } catch (err: any) {
      return { status: 503, body: { ok: false, error: 'V4_BROWSER_UNAVAILABLE', detail: String(err?.message || err) } };
    }
  }

  async deleteSession(ctx: RequestCtx, sid: string) {
    const meta = this.sessions.get(sid);
    if (meta && meta.ownerKey !== ctx.ownerKey) {
      return { status: 404, body: { ok: false, error: 'SESSION_NOT_FOUND' } };
    }
    this.sessions.delete(sid);
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}`, {
        method: 'DELETE', headers: this.hdrs(ctx),
      });
      const data: any = await r.json().catch(() => ({ ok: r.status < 400 }));
      return { status: r.status, body: data };
    } catch (err: any) {
      return { status: 503, body: { ok: false, error: 'V4_BROWSER_UNAVAILABLE', detail: String(err?.message || err) } };
    }
  }
}
