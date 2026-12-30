import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { SandboxRuntimeType } from '../../../packages/shared-protocol/src/index.ts';
import { assertSafeTargetUrl } from './cdp-client.ts';
import { spawnRealChromeSession, type RealChromeSession, type SessionOwner, type StreamQuality } from './session-manager.ts';
import { renderViewerExpiredHtml, renderViewerHtml } from './viewer.ts';
import { upgradeToWebSocket } from './ws-server.ts';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

export function createBrowserSandboxServer(
  defaultDriver: SandboxRuntimeType = 'docker',
  opts?: { idleTtlMs?: number; maxSessions?: number; maxPerGuest?: number; maxPerAccount?: number },
): http.Server {
  const image = (process.env.MIO_BROWSER_DOCKER_IMAGE ?? 'dockerdemo/chrome-desktop:latest').trim();
  const network = (process.env.MIO_DOCKER_SANDBOX_NETWORK ?? 'mio-sandbox-net').trim();
  const rawIdle = opts?.idleTtlMs ?? process.env.MIO_BROWSER_IDLE_TTL_MS;
  const idleTtlMs = rawIdle === undefined || rawIdle === '' ? 600_000 : Math.max(0, Number(rawIdle) || 0);
  const rawMax = opts?.maxSessions ?? process.env.MIO_BROWSER_MAX_SESSIONS;
  const maxSessions = rawMax === undefined || rawMax === '' ? 0 : Math.max(0, Math.floor(Number(rawMax) || 0));
  const rawMaxGuest = opts?.maxPerGuest ?? process.env.MIO_BROWSER_MAX_PER_GUEST;
  const maxPerGuest = rawMaxGuest === undefined || rawMaxGuest === '' ? 1 : Math.max(0, Math.floor(Number(rawMaxGuest) || 1));
  const rawMaxAccount = opts?.maxPerAccount ?? process.env.MIO_BROWSER_MAX_PER_ACCOUNT;
  const maxPerAccount = rawMaxAccount === undefined || rawMaxAccount === '' ? 3 : Math.max(0, Math.floor(Number(rawMaxAccount) || 3));
  const defaultSharedMaxSlots = Math.max(1, Math.min(5, Number(process.env.MIO_BROWSER_SHARED_MAX_CONVS || 3) || 3));
  const sessions = new Map<string, RealChromeSession>();

  const detectIsGuest = (req: IncomingMessage, ownerKey: string): boolean => {
    const hdr = String(req.headers['x-mio-is-guest'] ?? '').trim().toLowerCase();
    if (hdr === '1' || hdr === 'true') return true;
    if (hdr === '0' || hdr === 'false') return false;
    return ownerKey.includes(':guest-') || ownerKey.includes(':guest_') || ownerKey.endsWith(':anon');
  };

  const reapIdleSessions = async (): Promise<number> => {
    if (idleTtlMs <= 0) return 0;
    const now = Date.now();
    const stale: RealChromeSession[] = [];
    for (const s of sessions.values()) {
      const lastMs = Date.parse(s.lastActiveAt) || 0;
      if (now - lastMs > idleTtlMs) stale.push(s);
    }
    for (const s of stale) {
      sessions.delete(s.sessionId);
      await s.destroy().catch(() => {});
    }
    return stale.length;
  };

  let reapTimer: NodeJS.Timeout | null = null;
  if (idleTtlMs > 0) {
    const intervalMs = Math.min(30_000, Math.max(100, Math.floor(idleTtlMs / 3)));
    reapTimer = setInterval(() => { void reapIdleSessions(); }, intervalMs);
    if (typeof reapTimer.unref === 'function') reapTimer.unref();
  }

  const requireOwned = (req: IncomingMessage, res: ServerResponse, id: string): RealChromeSession | null => {
    const s = sessions.get(id);
    if (!s) { sendJson(res, 404, { error: 'BROWSER_SESSION_NOT_FOUND', sessionId: id }); return null; }
    const tid = String(req.headers['x-mio-tenant-id'] ?? 'default');
    const own = String(req.headers['x-mio-owner-key'] ?? 'default');
    if (s.tenantId !== tid || s.ownerKey !== own) { sendJson(res, 403, { error: 'BROWSER_SESSION_FORBIDDEN' }); return null; }
    s.lastActiveAt = new Date().toISOString();
    return s;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname === '/healthz') {
        return sendJson(res, 200, {
          ok: true, service: 'sandbox-browser', mode: 'real-chrome-x11-desktop-screencast',
          image, defaultDriver, activeSessions: sessions.size,
          idleTtlMs, maxSessions, maxSessionsLabel: maxSessions > 0 ? maxSessions : 'unlimited',
          maxPerGuest, maxPerGuestLabel: maxPerGuest > 0 ? maxPerGuest : 'unlimited',
          maxPerAccount, maxPerAccountLabel: maxPerAccount > 0 ? maxPerAccount : 'unlimited',
          sharedMaxConvs: defaultSharedMaxSlots,
          supported: ['docker', 'cloud-hypervisor'],
          features: ['cdp-screencast-ws', 'playwright-axtree-refs', 'multi-tab', 'quality-presets', 'human-takeover-input', 'idle-reaper'],
        });
      }
      if (req.method === 'POST' && url.pathname === '/v1/browser/sessions') {
        await reapIdleSessions();
        if (maxSessions > 0 && sessions.size >= maxSessions) {
          return sendJson(res, 429, {
            ok: false,
            error: 'BROWSER_CAPACITY_FULL',
            maxSessions,
            activeSessions: sessions.size,
          });
        }
        const tid = String(req.headers['x-mio-tenant-id'] ?? 'default');
        const ownerKey = String(req.headers['x-mio-owner-key'] ?? 'default');
        const isGuest = detectIsGuest(req, ownerKey);
        const ownerCap = isGuest ? maxPerGuest : maxPerAccount;
        if (ownerCap > 0) {
          let activeForOwner = 0;
          for (const s of sessions.values()) {
            if (s.tenantId === tid && s.ownerKey === ownerKey) activeForOwner += 1;
          }
          if (activeForOwner >= ownerCap) {
            return sendJson(res, 429, {
              ok: false,
              error: isGuest ? 'GUEST_BROWSER_LIMIT_REACHED' : 'ACCOUNT_BROWSER_LIMIT_REACHED',
              isGuest,
              limit: ownerCap,
              activeForOwner,
            });
          }
        }
        const body = await readJson(req);
        const mode = String(body.mode ?? 'shared') === 'isolated' ? 'isolated' : 'shared';
        const maxSlots = Math.max(1, Math.min(defaultSharedMaxSlots, Number(body.maxSlots ?? defaultSharedMaxSlots) || defaultSharedMaxSlots));
        const sess = await spawnRealChromeSession({
          tenantId: String(req.headers['x-mio-tenant-id'] ?? 'default'),
          ownerKey: String(req.headers['x-mio-owner-key'] ?? 'default'),
          driver: String(body.driver ?? defaultDriver) as SandboxRuntimeType,
          image, network, mode, maxSlots,
          initialUrl: body.url ? assertSafeTargetUrl(String(body.url)) : 'https://example.com',
          width: Math.max(640, Math.min(1920, Number(body.width ?? 1280))),
          height: Math.max(480, Math.min(1200, Number(body.height ?? 800))),
        });
        sess.onEnded = () => { sessions.delete(sess.sessionId); };
        sessions.set(sess.sessionId, sess);
        return sendJson(res, 201, sess.toPublicDict());
      }
      const mSlotAcq = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/slots\/acquire$/);
      if (req.method === 'POST' && mSlotAcq) {
        const s = requireOwned(req, res, mSlotAcq[1]); if (!s) return;
        const body = await readJson(req);
        const r = await s.acquireSlot(
          String(body.conversationId ?? body.convId ?? 'default'),
          body.url ? String(body.url) : undefined,
          {
            forceReuse: Boolean(body.forceReuse),
            forceReuseSlotIndex: body.forceReuseSlotIndex !== undefined ? Number(body.forceReuseSlotIndex) : undefined,
            mode: body.mode === 'isolated' ? 'isolated' : (body.mode === 'shared' ? 'shared' : undefined),
          },
        );
        if (!r.ok) {
          return sendJson(res, 409, r);
        }
        return sendJson(res, 200, { ...r, session: s.toPublicDict(r.slotIndex) });
      }
      const mSlotRel = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/slots\/release$/);
      if (req.method === 'POST' && mSlotRel) {
        const s = requireOwned(req, res, mSlotRel[1]); if (!s) return;
        const body = await readJson(req);
        const r = await s.releaseSlot(
          String(body.conversationId ?? body.convId ?? ''),
          { slotIndex: body.slotIndex !== undefined ? Number(body.slotIndex) : undefined },
        );
        return sendJson(res, 200, r);
      }
      const mTabs = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/tabs$/);
      if (mTabs) {
        const s = requireOwned(req, res, mTabs[1]); if (!s) return;
        if (req.method === 'GET') return sendJson(res, 200, { ok: true, tabs: await s.refreshTabsAndBroadcast(), activeTargetId: s.activeTargetId });
        if (req.method === 'POST') {
          const b = await readJson(req);
          const tab = await s.createTab(b.url ? String(b.url) : undefined);
          return sendJson(res, 201, { ok: true, tab, session: s.toPublicDict() });
        }
      }
      const mTab = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/tabs\/([^/]+)$/);
      if (mTab) {
        const s = requireOwned(req, res, mTab[1]); if (!s) return;
        if (req.method === 'POST') { await s.switchTab(mTab[2]); return sendJson(res, 200, { ok: true, session: s.toPublicDict() }); }
        if (req.method === 'DELETE') { await s.closeTab(mTab[2]); return sendJson(res, 200, { ok: true, session: s.toPublicDict() }); }
      }
      const mQual = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/quality$/);
      if (req.method === 'POST' && mQual) {
        const s = requireOwned(req, res, mQual[1]); if (!s) return;
        const b = await readJson(req);
        const slot = Number(b.slot ?? url.searchParams.get('slot') ?? 0) || 0;
        await s.setQuality(String(b.quality ?? 'clear') as StreamQuality, slot);
        return sendJson(res, 200, { ok: true, quality: s.getSlotQuality(slot), slot });
      }
      const mOwn = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/takeover$/);
      if (req.method === 'POST' && mOwn) {
        const s = requireOwned(req, res, mOwn[1]); if (!s) return;
        const b = await readJson(req);
        const slot = Number(b.slot ?? url.searchParams.get('slot') ?? 0) || 0;
        await s.setOwner((b.owner === 'human' ? 'human' : 'agent') as SessionOwner, slot);
        return sendJson(res, 200, { ok: true, owner: s.getSlotOwner(slot), slot });
      }
      const mReopen = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/reopen$/);
      if (req.method === 'POST' && mReopen) {
        const s = requireOwned(req, res, mReopen[1]); if (!s) return;
        const b = await readJson(req);
        const slot = Number(b.slot ?? url.searchParams.get('slot') ?? 0) || 0;
        const r = await s.reopenSlot(slot);
        return sendJson(res, 200, r);
      }
      const mInp = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/input$/);
      if (req.method === 'POST' && mInp) {
        const s = requireOwned(req, res, mInp[1]); if (!s) return;
        const b = await readJson(req);
        const slot = Number(b.slot ?? url.searchParams.get('slot') ?? 0) || 0;
        await s.forwardInput(b, slot);
        return sendJson(res, 200, { ok: true });
      }
      const mNav = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/navigate$/);
      if (req.method === 'POST' && mNav) {
        const s = requireOwned(req, res, mNav[1]); if (!s) return;
        const body = await readJson(req);
        const slot = Number(body.slot ?? url.searchParams.get('slot') ?? 0) || 0;
        const agentKey = body.agentKey ? String(body.agentKey) : undefined;
        if (s.getSlotOwner(slot) === 'human' && !body.fromHuman) {
          return sendJson(res, 423, { ok: false, error: 'HUMAN_CONTROL_ACTIVE', message: '用户正在接管浏览器，Agent 操作已暂停锁定。' });
        }
        return sendJson(res, 200, { ok: true, ...(await s.navigate(String(body.url ?? ''), { slotIndex: slot, agentKey })) });
      }
      const mExt = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/(?:extract|snapshot)$/);
      if (req.method === 'POST' && mExt) {
        const s = requireOwned(req, res, mExt[1]); if (!s) return;
        const body = await readJson(req);
        const slot = Number(body.slot ?? url.searchParams.get('slot') ?? 0) || 0;
        const agentKey = body.agentKey ? String(body.agentKey) : undefined;
        if (s.getSlotOwner(slot) === 'human') {
          return sendJson(res, 423, { ok: false, error: 'HUMAN_CONTROL_ACTIVE', message: '用户正在接管浏览器，Agent 操作已暂停锁定。' });
        }
        return sendJson(res, 200, await s.extractPage(Number(body.maxChars ?? 4000), { slotIndex: slot, agentKey }));
      }
      const mClick = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/click$/);
      if (req.method === 'POST' && mClick) {
        const s = requireOwned(req, res, mClick[1]); if (!s) return;
        const body = await readJson(req);
        const slot = Number(body.slot ?? url.searchParams.get('slot') ?? 0) || 0;
        const agentKey = body.agentKey ? String(body.agentKey) : undefined;
        if (s.getSlotOwner(slot) === 'human') {
          return sendJson(res, 423, { ok: false, error: 'HUMAN_CONTROL_ACTIVE', message: '用户正在接管浏览器，Agent 操作已暂停锁定。' });
        }
        return sendJson(res, 200, await s.clickElement({
          ref: body.ref ? String(body.ref) : undefined,
          text: body.text ? String(body.text) : undefined,
          selector: body.selector ? String(body.selector) : undefined,
          x: typeof body.x === 'number' ? body.x : undefined,
          y: typeof body.y === 'number' ? body.y : undefined,
          slotIndex: slot,
          agentKey,
        }));
      }
      const mType = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/type$/);
      if (req.method === 'POST' && mType) {
        const s = requireOwned(req, res, mType[1]); if (!s) return;
        const body = await readJson(req);
        const slot = Number(body.slot ?? url.searchParams.get('slot') ?? 0) || 0;
        const agentKey = body.agentKey ? String(body.agentKey) : undefined;
        if (s.getSlotOwner(slot) === 'human') {
          return sendJson(res, 423, { ok: false, error: 'HUMAN_CONTROL_ACTIVE', message: '用户正在接管浏览器，Agent 操作已暂停锁定。' });
        }
        return sendJson(res, 200, await s.typeElement({
          ref: body.ref ? String(body.ref) : undefined,
          selector: body.selector ? String(body.selector) : undefined,
          placeholder: body.placeholder ? String(body.placeholder) : undefined,
          text: String(body.value ?? body.text ?? ''),
          submit: Boolean(body.submit),
          slotIndex: slot,
          agentKey,
        }));
      }
      const mScroll = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/scroll$/);
      if (req.method === 'POST' && mScroll) {
        const s = requireOwned(req, res, mScroll[1]); if (!s) return;
        const body = await readJson(req);
        const slot = Number(body.slot ?? url.searchParams.get('slot') ?? 0) || 0;
        const agentKey = body.agentKey ? String(body.agentKey) : undefined;
        if (s.getSlotOwner(slot) === 'human') {
          return sendJson(res, 423, { ok: false, error: 'HUMAN_CONTROL_ACTIVE', message: '用户正在接管浏览器，Agent 操作已暂停锁定。' });
        }
        return sendJson(res, 200, await s.scrollPage({
          deltaY: typeof body.deltaY === 'number' ? body.deltaY : undefined,
          direction: body.direction === 'up' ? 'up' : 'down',
          slotIndex: slot,
          agentKey,
        }));
      }
      const mFlow = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/run-flow$/);
      if (req.method === 'POST' && mFlow) {
        const s = requireOwned(req, res, mFlow[1]); if (!s) return;
        const body = await readJson(req);
        return sendJson(res, 200, await s.runFlow(Array.isArray(body.steps) ? body.steps as Array<Record<string, unknown>> : [], Array.isArray(body.rounds) ? body.rounds as Array<Record<string, unknown>> : null, Number(body.maxRounds ?? 20)));
      }
      const mShot = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/screenshot$/);
      if (req.method === 'GET' && mShot) {
        const s = requireOwned(req, res, mShot[1]); if (!s) return;
        const fmt = url.searchParams.get('format') === 'png' ? 'png' : 'jpeg';
        const slot = Number(url.searchParams.get('slot') ?? 0) || 0;
        const buf = await s.captureScreenshot(fmt, slot);
        if (url.searchParams.get('encoding') === 'json') return sendJson(res, 200, { ok: true, format: fmt, bytes: buf.length, slot });
        res.writeHead(200, { 'content-type': fmt === 'png' ? 'image/png' : 'image/jpeg', 'cache-control': 'no-store' });
        return res.end(buf);
      }
      const mView = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)\/viewer$/);
      if (req.method === 'GET' && mView) {
        const sess = sessions.get(mView[1]);
        if (!sess) {
          // Keep HTTP 404 so BrowserV4Proxy.acquireSession() detects stale sessions, while rendering clean HTML for iframe viewers.
          res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(renderViewerExpiredHtml(mView[1], url.searchParams.get('lang') || 'zh-CN', url.searchParams.get('theme') || 'day'));
        }
        const reqOwner = String(req.headers['x-mio-owner-key'] || '').trim();
        if (reqOwner && sess.ownerKey && reqOwner !== sess.ownerKey) {
          return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(renderViewerHtml(mView[1]));
      }
      const mDel = url.pathname.match(/^\/v1\/browser\/sessions\/([^/]+)$/);
      if (req.method === 'DELETE' && mDel) {
        const s = requireOwned(req, res, mDel[1]); if (!s) return;
        sessions.delete(s.sessionId);
        await s.destroy();
        return sendJson(res, 200, { ok: true, sessionId: s.sessionId, containerRemoved: s.containerName });
      }
      return sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = msg.includes('HUMAN_CONTROL_ACTIVE') ? 423 : (msg.includes('SSRF_BLOCKED') ? 403 : 500);
      return sendJson(res, code, { ok: false, error: msg });
    }
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const m = url.pathname.match(/^\/ws\/browser\/sessions\/([^/]+)$/);
    const sess = m ? sessions.get(m[1]) : undefined;
    if (!sess) { socket.destroy(); return; }
    const slot = Math.max(0, Number(url.searchParams.get('slot') ?? 0) || 0);
    const ws = upgradeToWebSocket(req, socket);
    if (!ws) return;
    sess.addViewer(ws, slot);
    ws.onText((raw) => {
      try {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        const msgSlot = msg.slot !== undefined ? (Number(msg.slot) || 0) : slot;
        if (msg.type === 'tab.new') sess.createTab(msg.url ? String(msg.url) : undefined).catch(() => {});
        else if (msg.type === 'tab.switch') sess.switchTab(String(msg.targetId ?? '')).catch(() => {});
        else if (msg.type === 'tab.close') sess.closeTab(String(msg.targetId ?? '')).catch(() => {});
        else if (msg.type === 'quality') sess.setQuality(String(msg.quality ?? 'clear') as StreamQuality, msgSlot).catch(() => {});
        else if (msg.type === 'owner') sess.setOwner((msg.owner === 'human' ? 'human' : 'agent') as SessionOwner, msgSlot, ws).catch(() => {});
        else if (msg.type === 'slot.reopen') sess.reopenSlot(msgSlot).catch(() => {});
        else if (msg.type === 'input') sess.forwardInput({ ...msg, type: msg.eventType }, msgSlot, ws).catch(() => {});
      } catch {}
    });
  });
  server.on('close', () => {
    if (reapTimer) { clearInterval(reapTimer); reapTimer = null; }
  });
  (server as any).destroyAllSessions = async () => {
    if (reapTimer) { clearInterval(reapTimer); reapTimer = null; }
    const all = Array.from(sessions.values());
    sessions.clear();
    await Promise.allSettled(all.map((s) => s.destroy()));
  };
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.SANDBOX_BROWSER_PORT ?? '8902');
  const drv = (process.env.BROWSER_SANDBOX_DRIVER ?? 'docker') as SandboxRuntimeType;
  const server = createBrowserSandboxServer(drv);
  server.listen(port, '127.0.0.1', () => {
    console.log(`[Browser Sandbox Pool] Real Chrome CDP+Screencast WS on http://127.0.0.1:${port} (driver=${drv})`);
  });
  let shuttingDown = false;
  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const destroyAll = (server as any).destroyAllSessions as (() => Promise<void>) | undefined;
    Promise.resolve(destroyAll?.()).finally(() => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    });
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}