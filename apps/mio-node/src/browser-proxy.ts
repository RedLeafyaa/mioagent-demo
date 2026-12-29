import type { ControlWsHub } from './ws-hub.ts';
import type { RequestCtx } from './auth.ts';

export interface V4SessionMeta {
  sessionId: string;
  ownerKey: string;
  tenantId: string;
  conversationId: string;
  url: string;
}

/** Pure v4 Browser Sandbox Proxy (zero v3 Python fallback). */
export class BrowserV4Proxy {
  readonly baseUrl: string;
  private readonly wsHub: ControlWsHub;
  private readonly sessions = new Map<string, V4SessionMeta>();
  private readonly pendingAcquire = new Map<string, Promise<{ status: number; body: any }>>();

  constructor(baseUrl: string, wsHub: ControlWsHub) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.wsHub = wsHub;
  }

  private hdrs(ctx: RequestCtx): Record<string, string> {
    return {
      'content-type': 'application/json',
      'x-mio-tenant-id': ctx.tenantId,
      'x-mio-owner-key': ctx.ownerKey,
      'x-mio-is-guest': ctx.isGuest ? '1' : '0',
    };
  }

  /**
   * Returns true if the owner already has a live, unrecycled browser session on the sandbox pool.
   * Used for lifecycle-based RL-01 approval: live session = reuse without re-approval;
   * recycled / missing session = require manual user approval before launching a new one.
   */
  async hasLiveSession(ownerKey: string, convId = ''): Promise<boolean> {
    const existing = (convId
      ? [...this.sessions.values()].find((m) => m.ownerKey === ownerKey && m.conversationId === convId)
      : undefined)
      || [...this.sessions.values()].find((m) => m.ownerKey === ownerKey);
    if (!existing) return false;
    try {
      const chk = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(existing.sessionId)}/viewer`, {
        signal: AbortSignal.timeout(3000),
      });
      if (chk.status === 200) return true;
      this.sessions.delete(existing.sessionId);
      return false;
    } catch {
      this.sessions.delete(existing.sessionId);
      return false;
    }
  }

  async createSession(ctx: RequestCtx, body: Record<string, any>) {
    const convId = String(body.conversationId || ctx.conversationId || 'default');
    const url = String(body.url || body.initialUrl || 'https://example.com');
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions`, {
        method: 'POST', headers: this.hdrs(ctx), body: JSON.stringify({ url }),
      });
      const data: any = await r.json().catch(() => ({}));
      if ((r.status === 200 || r.status === 201) && data?.sessionId) {
        const sid = String(data.sessionId);
        const curUrl = String(data.currentUrl || url);
        data.viewerPath = `/api/v4/browser/sessions/${sid}/viewer`;
        data.streamMode = 'v4-desktop';
        this.sessions.set(sid, { sessionId: sid, ownerKey: ctx.ownerKey, tenantId: ctx.tenantId, conversationId: convId, url: curUrl });
      }
      return { status: r.status, body: data };
    } catch (err: any) {
      return { status: 503, body: { ok: false, error: 'V4_BROWSER_UNAVAILABLE', detail: String(err?.message || err) } };
    }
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
    const sessionList = [...this.sessions.values()].reverse();
    let existing = sessionList.find((m) => m.ownerKey === ctx.ownerKey && m.conversationId === convId)
      || sessionList.find((m) => m.ownerKey === ctx.ownerKey);

    let sid = '';
    let curUrl = initialUrl || 'https://example.com';
    let owner = 'agent';
    let width = 1280;
    let height = 800;

    if (existing) {
      try {
        const chk = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(existing.sessionId)}/viewer`);
        if (chk.status === 200) {
          sid = existing.sessionId;
          curUrl = existing.url;
          if (initialUrl) {
            const nr = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/navigate`, {
              method: 'POST', headers: this.hdrs(ctx), body: JSON.stringify({ url: initialUrl }),
            });
            const nd: any = await nr.json().catch(() => ({}));
            if (nr.status === 423) return { status: 423, body: nd };
            curUrl = String(nd.url || initialUrl);
            existing.url = curUrl;
          }
          existing.conversationId = convId;
        } else {
          this.sessions.delete(existing.sessionId);
          existing = undefined;
        }
      } catch {
        this.sessions.delete(existing.sessionId);
        existing = undefined;
      }
    }

    if (!sid) {
      const created = await this.createSession(ctx, { url: curUrl, conversationId: convId });
      if (created.status >= 400 || !created.body?.sessionId) return created;
      sid = String(created.body.sessionId);
      curUrl = String(created.body.currentUrl || curUrl);
      owner = String(created.body.owner || 'agent');
      width = Number(created.body.width || 1280);
      height = Number(created.body.height || 800);
    }

    const payload = {
      ok: true, sessionId: sid, token: '', wsPath: `/ws/browser/sessions/${sid}`,
      viewerPath: `/api/v4/browser/sessions/${sid}/viewer`, vncWsPath: '',
      streamMode: 'v4-desktop', url: curUrl, owner, activeTargetId: '', tabs: [], width, height,
    };
    const ev = { ...payload, type: 'sandbox.ready', conversationId: convId, ts: Date.now() };
    if (!body?.silent) {
      this.wsHub.broadcastOwner(ctx.ownerKey, ev);
    }
    return { status: 200, body: payload };
  }

  async getScreenshot(ctx: RequestCtx, sid: string, format: 'jpeg' | 'png' = 'jpeg') {
    const meta = this.sessions.get(sid);
    if (meta && meta.ownerKey !== ctx.ownerKey) {
      return {
        status: 404,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ ok: false, error: 'SESSION_NOT_FOUND' })),
      };
    }
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/screenshot?format=${format}`, {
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

  async forwardControl(ctx: RequestCtx, sid: string, action: 'input' | 'takeover' | 'quality', body: Record<string, any>) {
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

  async getViewerHtml(sid: string, queryStr = '') {
    const qs = queryStr ? (queryStr.startsWith('?') ? queryStr : `?${queryStr}`) : '';
    try {
      const r = await fetch(`${this.baseUrl}/v1/browser/sessions/${encodeURIComponent(sid)}/viewer${qs}`);
      return { status: r.status, html: await r.text() };
    } catch (err: any) {
      return { status: 503, html: `V4 Browser Unavailable: ${String(err?.message || err)}` };
    }
  }

  async forwardAction(ctx: RequestCtx, sid: string, action: 'navigate' | 'extract' | 'run-flow', body: Record<string, any>) {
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
