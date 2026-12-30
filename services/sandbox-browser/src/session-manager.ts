import crypto from 'node:crypto';
import type { SandboxRuntimeType } from '../../../packages/shared-protocol/src/index.ts';
import {
  assertSafeTargetUrl, CdpConnection, closeChromeTab, createChromeTab, dockerRun,
  ensureSandboxNetwork, fetchChromePageTargets, pickFreePort, waitForChromeCdp, type ChromePageTarget,
} from './cdp-client.ts';
import { captureX11DesktopFrame, clearX11InputQueue, forwardX11Input, releaseX11Buttons, X11DesktopStreamer } from './desktop-stream.ts';
import { PlaywrightCdpDriver, type PwSnapshotResult } from './pw-driver.ts';
import type { WsClient } from './ws-server.ts';

export type StreamQuality = 'smooth' | 'clear' | 'hd';
export type SessionOwner = 'agent' | 'human';
export type BrowserStreamMode = 'desktop' | 'cdp';
export type BrowserIsolationMode = 'shared' | 'isolated';

interface SlotStreamState {
  slotIndex: number;
  x11: X11DesktopStreamer;
  viewers: Set<WsClient>;
  lastFrame: Buffer | null;
  owner: SessionOwner;
  quality: StreamQuality;
  windowClosed: boolean;
}

interface ConvSlotRecord {
  slotIndex: number;
  convId: string;
  url: string;
  profileMode: BrowserIsolationMode;
  lastUsedAt: number;
}

const Q_MAP: Record<StreamQuality, { quality: number; everyNthFrame: number; fps: number; qscale: number; maxWidth: number; maxHeight: number }> = {
  smooth: { quality: 55, everyNthFrame: 2, fps: 8, qscale: 9, maxWidth: 960, maxHeight: 600 },
  clear: { quality: 75, everyNthFrame: 1, fps: 12, qscale: 6, maxWidth: 1280, maxHeight: 800 },
  hd: { quality: 90, everyNthFrame: 1, fps: 15, qscale: 3, maxWidth: 1600, maxHeight: 1000 },
};

export class RealChromeSession {
  readonly sessionId!: string; readonly tenantId!: string; readonly ownerKey!: string;
  readonly driver!: SandboxRuntimeType; readonly containerName!: string; readonly image!: string;
  readonly cdpPort!: number; readonly chromeVersion!: string; readonly width!: number; readonly height!: number;
  readonly streamMode!: BrowserStreamMode;
  readonly mode!: BrowserIsolationMode;
  readonly maxSlots!: number;
  readonly createdAt: string;
  lastActiveAt: string;
  owner: SessionOwner = 'agent';
  quality: StreamQuality = 'clear';
  activeTargetId = ''; currentUrl = ''; title = '';
  tabs: ChromePageTarget[] = [];
  framesSent = 0;
  onEnded?: () => void;
  private ended = false;

  private cdp = new CdpConnection();
  private pw = new PlaywrightCdpDriver(() => this.cdpPort, () => this.containerName);
  private slotStreams = new Map<number, SlotStreamState>();
  private convSlots = new Map<string, ConvSlotRecord>();
  private humanHolder: { slotIndex: number; client: WsClient | null } | null = null;

  constructor(i: {
    sessionId: string; tenantId: string; ownerKey: string; driver: SandboxRuntimeType;
    containerName: string; image: string; cdpPort: number; chromeVersion: string;
    width: number; height: number; tabs: ChromePageTarget[]; streamMode: BrowserStreamMode;
    mode?: BrowserIsolationMode; maxSlots?: number;
  }) {
    Object.assign(this, i);
    this.mode = i.mode === 'isolated' ? 'isolated' : 'shared';
    this.maxSlots = Math.max(1, Math.min(5, Number(i.maxSlots || 3) || 3));
    this.createdAt = new Date().toISOString();
    this.lastActiveAt = this.createdAt;
    this.pw.setOnSlotWindowClosed((slotIndex) => this.handleSlotWindowClosed(slotIndex));
  }

  private handleSlotWindowClosed(slotIndex: number): void {
    if (this.ended) return;
    const hasOwner = [...this.convSlots.values()].some((r) => r.slotIndex === slotIndex);
    if (!hasOwner && this.convSlots.size > 0) return;
    const st = this.getSlotStream(slotIndex);
    st.windowClosed = true;
    st.lastFrame = null;
    if (this.humanHolder?.slotIndex === slotIndex) {
      this.humanHolder = null;
      st.owner = 'agent';
      if (this.streamMode === 'desktop') releaseX11Buttons(this.containerName);
    }
    void this.broadcastStatus(slotIndex);
  }

  async reopenSlot(slotIndexRaw: number): Promise<{ ok: true; slotIndex: number; url: string }> {
    const idx = this.clampSlot(slotIndexRaw);
    const rec = [...this.convSlots.values()].find((r) => r.slotIndex === idx);
    const convId = rec?.convId || 'default';
    const url = rec?.url || 'https://example.com';
    const profileMode: BrowserIsolationMode = rec?.profileMode || this.mode;
    await this.pw.ensureSlotWindow(idx, url, this.width, this.height, convId, { profileMode });
    const st = this.getSlotStream(idx);
    st.windowClosed = false;
    st.lastFrame = null;
    this.lastActiveAt = new Date().toISOString();
    await this.broadcastStatus(idx);
    this.captureScreenshot('jpeg', idx)
      .then((b) => {
        st.lastFrame = b;
        for (const v of st.viewers) if (!v.closed) v.sendBinary(b);
      })
      .catch(() => {});
    return { ok: true, slotIndex: idx, url };
  }

  private clampSlot(slotIndex?: number): number {
    const n = Math.floor(Number(slotIndex ?? 0) || 0);
    return Math.max(0, Math.min(this.maxSlots - 1, n));
  }

  private getSlotStream(slotIndex = 0): SlotStreamState {
    const idx = this.clampSlot(slotIndex);
    let st = this.slotStreams.get(idx);
    if (!st) {
      st = {
        slotIndex: idx,
        x11: new X11DesktopStreamer(),
        viewers: new Set(),
        lastFrame: null,
        owner: this.owner,
        quality: this.quality,
        windowClosed: false,
      };
      this.slotStreams.set(idx, st);
    }
    return st;
  }

  getSlotOwner(slotIndex = 0): SessionOwner {
    return this.getSlotStream(slotIndex).owner;
  }

  getSlotQuality(slotIndex = 0): StreamQuality {
    return this.getSlotStream(slotIndex).quality;
  }

  async acquireSlot(
    convIdRaw: string,
    initialUrl?: string,
    opts?: { forceReuse?: boolean; mode?: BrowserIsolationMode; forceReuseSlotIndex?: number },
  ): Promise<
    | { ok: true; slotIndex: number; offsetX: number; maxSlots: number; sharedOverflow: boolean; url: string; mode: BrowserIsolationMode }
    | { ok: false; error: 'SHARED_SLOT_LIMIT_REACHED'; limit: number; activeCount: number; occupiedSlots: Array<{ convId: string; slotIndex: number; url: string; mode: BrowserIsolationMode }> }
  > {
    const convId = String(convIdRaw || 'default').trim() || 'default';
    const requestedMode: BrowserIsolationMode = opts?.mode === 'isolated' ? 'isolated' : (opts?.mode === 'shared' ? 'shared' : this.mode);
    let rec = this.convSlots.get(convId);
    let sharedOverflow = false;
    if (!rec) {
      const used = new Set([...this.convSlots.values()].map((r) => r.slotIndex));
      let chosen = -1;
      for (let i = 0; i < this.maxSlots; i++) {
        if (!used.has(i)) { chosen = i; break; }
      }
      if (chosen === -1) {
        if (!opts?.forceReuse) {
          return {
            ok: false,
            error: 'SHARED_SLOT_LIMIT_REACHED',
            limit: this.maxSlots,
            activeCount: this.convSlots.size,
            occupiedSlots: [...this.convSlots.values()].map((r) => ({
              convId: r.convId,
              slotIndex: r.slotIndex,
              url: r.url,
              mode: r.profileMode,
            })),
          };
        }
        sharedOverflow = true;
        if (opts.forceReuseSlotIndex !== undefined && Number.isFinite(Number(opts.forceReuseSlotIndex))) {
          chosen = this.clampSlot(Number(opts.forceReuseSlotIndex));
        } else {
          const lru = [...this.convSlots.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
          chosen = lru ? lru.slotIndex : 0;
        }
      }
      rec = {
        slotIndex: chosen,
        convId,
        url: initialUrl ? assertSafeTargetUrl(initialUrl) : (this.currentUrl || 'https://example.com'),
        profileMode: requestedMode,
        lastUsedAt: Date.now(),
      };
      this.convSlots.set(convId, rec);
    } else {
      rec.lastUsedAt = Date.now();
      if (initialUrl) rec.url = assertSafeTargetUrl(initialUrl);
    }

    const res = await this.pw.ensureSlotWindow(
      rec.slotIndex,
      rec.url,
      this.width,
      this.height,
      convId,
      { profileMode: rec.profileMode },
    );
    if (res.url) rec.url = res.url;
    this.lastActiveAt = new Date().toISOString();
    return {
      ok: true,
      slotIndex: rec.slotIndex,
      offsetX: rec.slotIndex * this.width,
      maxSlots: this.maxSlots,
      sharedOverflow,
      url: rec.url,
      mode: rec.profileMode,
    };
  }

  async releaseSlot(convIdRaw: string, opts?: { slotIndex?: number }): Promise<{ ok: true; slotIndex?: number; remainingSlots: number }> {
    const convId = String(convIdRaw || '').trim();
    let targetSlot: number | undefined;
    if (opts?.slotIndex !== undefined && Number.isFinite(Number(opts.slotIndex))) {
      targetSlot = this.clampSlot(Number(opts.slotIndex));
      for (const [cid, r] of [...this.convSlots.entries()]) {
        if (r.slotIndex === targetSlot) this.convSlots.delete(cid);
      }
    } else {
      const rec = this.convSlots.get(convId);
      if (!rec) return { ok: true, remainingSlots: this.convSlots.size };
      this.convSlots.delete(convId);
      targetSlot = rec.slotIndex;
    }
    const sharedStillOpen = [...this.convSlots.values()].some((r) => r.slotIndex === targetSlot);
    if (!sharedStillOpen) {
      const st = this.slotStreams.get(targetSlot);
      if (st) {
        st.x11.stop();
        st.lastFrame = null;
        if (this.humanHolder?.slotIndex === targetSlot) {
          this.humanHolder = null;
          st.owner = 'agent';
          releaseX11Buttons(this.containerName);
        }
        const msg = JSON.stringify({ type: 'ended', reason: 'SLOT_CLOSED' });
        for (const v of st.viewers) {
          if (!v.closed) { v.sendText(msg); v.close(); }
        }
        st.viewers.clear();
        this.slotStreams.delete(targetSlot);
      }
      if (this.convSlots.size > 0) {
        const closeRes = await this.pw.closeSlot(targetSlot, opts?.slotIndex !== undefined ? undefined : convId).catch(() => ({ closedProfileDir: undefined }));
        if (closeRes?.closedProfileDir && /^Iso_\d+$/.test(closeRes.closedProfileDir)) {
          const dirToDelete = closeRes.closedProfileDir;
          setTimeout(() => {
            void dockerRun(['exec', this.containerName, 'rm', '-rf', `/data/profile/${dirToDelete}`], 5_000).catch(() => {});
          }, 600);
        }
      }
    }
    this.lastActiveAt = new Date().toISOString();
    return { ok: true, slotIndex: targetSlot, remainingSlots: this.convSlots.size };
  }

  async attachTarget(target: ChromePageTarget): Promise<void> {
    this.activeTargetId = target.id; this.currentUrl = target.url; this.title = target.title;
    await this.cdp.connect(target.webSocketDebuggerUrl);
    await this.cdp.call('Page.enable');
    if (this.streamMode === 'cdp') {
      this.cdp.on('Page.screencastFrame', (p) => {
        const data = String(p.data ?? '');
        const sid = Number(p.sessionId ?? 0);
        if (sid) this.cdp.call('Page.screencastFrameAck', { sessionId: sid }).catch(() => {});
        if (!data) return;
        this.pushFrame(Buffer.from(data, 'base64'), 0);
      });
    }
    await this.refreshTabsAndBroadcast();
  }

  private pushFrame(buf: Buffer, slotIndex = 0): void {
    const st = this.getSlotStream(slotIndex);
    st.lastFrame = buf;
    this.framesSent++;
    for (const v of st.viewers) if (!v.closed) v.sendBinary(buf);
  }

  async applyStreamQuality(slotIndex = 0): Promise<void> {
    const st = this.getSlotStream(slotIndex);
    const q = Q_MAP[st.quality];
    if (this.streamMode === 'desktop') {
      if (st.viewers.size === 0) {
        st.x11.stop();
        return;
      }
      st.x11.start(
        this.containerName,
        { width: this.width, height: this.height, fps: q.fps, qscale: q.qscale, offsetX: st.slotIndex * this.width },
        (buf) => this.pushFrame(buf, st.slotIndex),
        () => {
          if (st.viewers.size > 0 && !this.ended) this.handleUnexpectedExit();
        },
      );
      return;
    }
    await this.cdp.call('Page.stopScreencast').catch(() => {});
    await this.cdp.call('Page.startScreencast', {
      format: 'jpeg', quality: q.quality,
      maxWidth: Math.min(this.width, q.maxWidth), maxHeight: Math.min(this.height, q.maxHeight),
      everyNthFrame: q.everyNthFrame,
    });
  }
  async setQuality(q: StreamQuality, slotIndex = 0): Promise<void> {
    if (!Q_MAP[q]) throw new Error(`INVALID_QUALITY:${q}`);
    const st = this.getSlotStream(slotIndex);
    st.quality = q;
    this.quality = q;
    await this.applyStreamQuality(st.slotIndex);
    await this.broadcastStatus(st.slotIndex);
  }

  async setOwner(owner: SessionOwner, slotIndex = 0, client: WsClient | null = null): Promise<void> {
    const idx = this.clampSlot(slotIndex);
    const st = this.getSlotStream(idx);
    if (owner === 'human') {
      const prev = this.humanHolder;
      const isDifferentHolder = Boolean(
        prev && (prev.slotIndex !== idx || (client && prev.client && prev.client !== client)),
      );
      if (isDifferentHolder && prev) {
        if (this.streamMode === 'desktop') releaseX11Buttons(this.containerName);
        const prevSt = this.getSlotStream(prev.slotIndex);
        if (prev.slotIndex !== idx) prevSt.owner = 'agent';
        const preemptPayload = JSON.stringify({
          type: 'status',
          data: { ...this.toPublicDict(prev.slotIndex), owner: 'agent', takeoverPreempted: true },
        });
        if (prev.client && !prev.client.closed) {
          prev.client.sendText(preemptPayload);
        } else if (prev.slotIndex !== idx) {
          for (const v of prevSt.viewers) {
            if (!v.closed && v !== client) v.sendText(preemptPayload);
          }
        }
      }
      this.humanHolder = { slotIndex: idx, client };
      st.owner = 'human';
      this.owner = 'human';
      for (const v of st.viewers) {
        if (v.closed) continue;
        const effectiveOwner: SessionOwner = (!client || v === client) ? 'human' : 'agent';
        v.sendText(JSON.stringify({
          type: 'status',
          data: { ...this.toPublicDict(idx), owner: effectiveOwner },
        }));
      }
      return;
    }

    // Hand back to agent only if caller matches current holder (or no specific client/holder)
    const isHolder = Boolean(
      this.humanHolder
      && this.humanHolder.slotIndex === idx
      && (!client || !this.humanHolder.client || this.humanHolder.client === client),
    );
    if (this.humanHolder && !isHolder) {
      if (client && !client.closed) {
        client.sendText(JSON.stringify({ type: 'status', data: { ...this.toPublicDict(idx), owner: 'agent' } }));
      }
      return;
    }
    this.humanHolder = null;
    if (this.streamMode === 'desktop') {
      releaseX11Buttons(this.containerName);
    }
    st.owner = 'agent';
    this.owner = 'agent';
    await this.broadcastStatus(idx);
  }

  async refreshTabsAndBroadcast(): Promise<ChromePageTarget[]> {
    this.tabs = await fetchChromePageTargets(this.cdpPort);
    const active = this.tabs.find((t) => t.id === this.activeTargetId) ?? this.tabs[0];
    if (active) { this.activeTargetId = active.id; this.currentUrl = active.url; this.title = active.title; }
    await this.broadcastStatus();
    return this.tabs;
  }

  async createTab(url?: string): Promise<ChromePageTarget> {
    const tab = await createChromeTab(this.cdpPort, url ? assertSafeTargetUrl(url) : 'about:blank');
    await this.attachTarget(tab);
    return tab;
  }

  async switchTab(targetId: string): Promise<void> {
    const target = (await fetchChromePageTargets(this.cdpPort)).find((t) => t.id === targetId);
    if (!target) throw new Error(`TAB_NOT_FOUND:${targetId}`);
    await this.attachTarget(target);
  }

  async closeTab(targetId: string): Promise<void> {
    await closeChromeTab(this.cdpPort, targetId);
    const rem = await fetchChromePageTargets(this.cdpPort);
    if (rem.length === 0) { await this.createTab('about:blank'); return; }
    if (this.activeTargetId === targetId) await this.attachTarget(rem[0]);
    else await this.refreshTabsAndBroadcast();
  }

  private async ensureCdpAttached(): Promise<void> {
    if (this.cdp.isOpen()) return;
    const targets = await fetchChromePageTargets(this.cdpPort);
    if (targets.length === 0) { await this.createTab('about:blank'); return; }
    await this.attachTarget(targets[0]);
  }

  async navigate(rawUrl: string, target?: { slotIndex?: number; agentKey?: string }): Promise<PwSnapshotResult> {
    const slotIndex = this.clampSlot(target?.slotIndex);
    if (this.getSlotOwner(slotIndex) === 'human') throw new Error('HUMAN_CONTROL_ACTIVE');
    const targetUrl = assertSafeTargetUrl(rawUrl);
    const snap = await this.pw.navigate(targetUrl, { slotIndex, agentKey: target?.agentKey });
    this.currentUrl = snap.url || targetUrl;
    this.title = snap.title || '';
    if (target?.agentKey && this.convSlots.has(target.agentKey)) {
      const rec = this.convSlots.get(target.agentKey)!;
      rec.url = this.currentUrl;
      rec.lastUsedAt = Date.now();
    }
    this.lastActiveAt = new Date().toISOString();
    await this.refreshTabsAndBroadcast().catch(() => {});
    return snap;
  }

  async extractPage(maxChars = 4000, target?: { slotIndex?: number; agentKey?: string }): Promise<PwSnapshotResult> {
    const slotIndex = this.clampSlot(target?.slotIndex);
    if (this.getSlotOwner(slotIndex) === 'human') throw new Error('HUMAN_CONTROL_ACTIVE');
    const snap = await this.pw.snapshot({ maxChars, slotIndex, agentKey: target?.agentKey });
    this.currentUrl = snap.url || this.currentUrl;
    this.title = snap.title || this.title;
    this.lastActiveAt = new Date().toISOString();
    return snap;
  }

  async clickElement(opts: { ref?: string; text?: string; selector?: string; x?: number; y?: number; slotIndex?: number; agentKey?: string }): Promise<Record<string, unknown>> {
    const slotIndex = this.clampSlot(opts.slotIndex);
    if (this.getSlotOwner(slotIndex) === 'human') throw new Error('HUMAN_CONTROL_ACTIVE');
    const res = await this.pw.click({ ...opts, slotIndex });
    if (typeof res.url === 'string' && res.url) this.currentUrl = res.url;
    if (typeof res.title === 'string') this.title = res.title;
    this.lastActiveAt = new Date().toISOString();
    await this.refreshTabsAndBroadcast().catch(() => {});
    return res;
  }

  async typeElement(opts: { ref?: string; selector?: string; placeholder?: string; text: string; submit?: boolean; slotIndex?: number; agentKey?: string }): Promise<Record<string, unknown>> {
    const slotIndex = this.clampSlot(opts.slotIndex);
    if (this.getSlotOwner(slotIndex) === 'human') throw new Error('HUMAN_CONTROL_ACTIVE');
    const res = await this.pw.type({ ...opts, slotIndex });
    if (typeof res.url === 'string' && res.url) this.currentUrl = res.url;
    if (typeof res.title === 'string') this.title = res.title;
    this.lastActiveAt = new Date().toISOString();
    await this.refreshTabsAndBroadcast().catch(() => {});
    return res;
  }

  async scrollPage(opts: { deltaY?: number; direction?: 'up' | 'down'; slotIndex?: number; agentKey?: string }): Promise<Record<string, unknown>> {
    const slotIndex = this.clampSlot(opts.slotIndex);
    if (this.getSlotOwner(slotIndex) === 'human') throw new Error('HUMAN_CONTROL_ACTIVE');
    const res = await this.pw.scroll({ ...opts, slotIndex });
    this.lastActiveAt = new Date().toISOString();
    return res;
  }

  async runFlow(steps: Array<Record<string, unknown>>, rounds?: Array<Record<string, unknown>> | null, maxRounds = 20): Promise<Record<string, unknown>> {
    if (this.owner === 'human') throw new Error('HUMAN_CONTROL_ACTIVE');
    await this.ensureCdpAttached();
    const interp = (v: unknown, vars: Record<string, unknown>) => String(v ?? '').replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, k) => String(vars[k] ?? ''));
    const roundList = Array.isArray(rounds) && rounds.length > 0 ? rounds.slice(0, Math.max(1, Math.min(maxRounds, 50))) : [{}];
    const allResults: Array<Record<string, unknown>> = [];
    for (let rIdx = 0; rIdx < roundList.length; rIdx++) {
      const vars = (roundList[rIdx] && typeof roundList[rIdx] === 'object') ? roundList[rIdx] : {};
      const stepResults: Array<Record<string, unknown>> = [];
      for (const st of steps) {
        if (this.owner === 'human') throw new Error('HUMAN_CONTROL_ACTIVE');
        const action = String(st.action ?? '').toLowerCase();
        if (action === 'navigate') {
          const info = await this.navigate(interp(st.url, vars));
          stepResults.push({ action, ok: true, url: info.url, title: info.title });
        } else if (action === 'wait') {
          const ms = Math.max(50, Math.min(Number(st.ms ?? 500), 10000));
          await new Promise((r) => setTimeout(r, ms));
          stepResults.push({ action, ok: true, ms });
        } else if (action === 'fill') {
          const sel = interp(st.selector, vars), val = interp(st.value ?? st.text, vars);
          const ev = await this.cdp.call('Runtime.evaluate', {
            expression: `(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return JSON.stringify({ok:false,error:'ELEMENT_NOT_FOUND'});el.focus();if('value'in el)el.value=${JSON.stringify(val)};else el.textContent=${JSON.stringify(val)};el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return JSON.stringify({ok:true});})()`,
            returnByValue: true,
          });
          stepResults.push({ action, selector: sel, ...JSON.parse(String((ev.result as { value?: string } | undefined)?.value || '{"ok":false}')) });
        } else if (action === 'click') {
          const sel = interp(st.selector, vars), txt = interp(st.text, vars);
          const ev = await this.cdp.call('Runtime.evaluate', {
            expression: `(()=>{let el=${JSON.stringify(sel)}?document.querySelector(${JSON.stringify(sel)}):null;if(!el&&${JSON.stringify(txt)}){const w=${JSON.stringify(txt)}.trim().toLowerCase();el=[...document.querySelectorAll('a,button,[role=button],input[type=submit]')].find(x=>(x.textContent||x.value||'').trim().toLowerCase().includes(w))||null;}if(!el)return JSON.stringify({ok:false,error:'ELEMENT_NOT_FOUND'});el.scrollIntoView({block:'center'});el.click();return JSON.stringify({ok:true});})()`,
            returnByValue: true,
          });
          await new Promise((r) => setTimeout(r, 350));
          stepResults.push({ action, selector: sel || txt, ...JSON.parse(String((ev.result as { value?: string } | undefined)?.value || '{"ok":false}')) });
        } else if (action === 'press') {
          const key = interp(st.key || 'Enter', vars);
          await this.cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key === 'Enter' ? '\r' : undefined });
          await this.cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key });
          await new Promise((r) => setTimeout(r, 300));
          stepResults.push({ action, key, ok: true });
        } else if (action === 'extract') {
          const info = await this.extractPage(Number(st.maxChars ?? 8000));
          stepResults.push({ action, ok: true, title: info.title, url: info.url, text: info.text, ...(st.saveAs ? { saveAs: String(st.saveAs) } : {}) });
        } else {
          stepResults.push({ action, ok: false, error: 'UNSUPPORTED_ACTION' });
        }
      }
      allResults.push({ round: rIdx + 1, steps: stepResults });
    }
    this.lastActiveAt = new Date().toISOString();
    await this.refreshTabsAndBroadcast().catch(() => {});
    return { ok: true, roundsCompleted: allResults.length, results: allResults, url: this.currentUrl, title: this.title };
  }

  async captureScreenshot(format: 'jpeg' | 'png' = 'jpeg', slotIndex = 0): Promise<Buffer> {
    const idx = this.clampSlot(slotIndex);
    if (this.streamMode === 'desktop') {
      await this.pw.repositionSlot(idx, this.width, this.height).catch(() => {});
      return captureX11DesktopFrame(this.containerName, this.width, this.height, idx * this.width);
    }
    const res = await this.cdp.call('Page.captureScreenshot', { format, quality: 80 });
    return Buffer.from(String(res.data ?? ''), 'base64');
  }

  async forwardInput(ev: Record<string, unknown>, slotIndex = 0, client?: WsClient): Promise<void> {
    const idx = this.clampSlot(slotIndex);
    const st = this.getSlotStream(idx);
    if (st.owner !== 'human') return;
    if (!this.humanHolder || this.humanHolder.slotIndex !== idx) return;
    if (client && this.humanHolder.client && this.humanHolder.client !== client) return;
    this.lastActiveAt = new Date().toISOString();
    if (this.streamMode === 'desktop') {
      await forwardX11Input(this.containerName, ev, {
        width: this.width,
        height: this.height,
        offsetX: st.slotIndex * this.width,
      });
      return;
    }
    const kind = String(ev.kind ?? '');
    if (kind === 'mouse') {
      await this.cdp.call('Input.dispatchMouseEvent', {
        type: String(ev.type ?? 'mousePressed'), x: Number(ev.x ?? 0), y: Number(ev.y ?? 0),
        button: String(ev.button ?? 'left'), clickCount: Number(ev.clickCount ?? 1),
      });
    } else if (kind === 'wheel') {
      await this.cdp.call('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: Number(ev.x ?? 0), y: Number(ev.y ?? 0),
        deltaX: Number(ev.deltaX ?? 0), deltaY: Number(ev.deltaY ?? 0),
      });
    } else if (kind === 'key') {
      const text = typeof ev.text === 'string' ? ev.text : '';
      if (text && ev.type === 'insertText') await this.cdp.call('Input.insertText', { text });
      else await this.cdp.call('Input.dispatchKeyEvent', { type: String(ev.type ?? 'keyDown'), key: String(ev.key ?? ''), text });
    }
  }

  addViewer(client: WsClient, slotIndex = 0): void {
    const st = this.getSlotStream(slotIndex);
    st.viewers.add(client);
    client.onClose(() => {
      st.viewers.delete(client);
      if (this.humanHolder?.client === client) {
        this.humanHolder = null;
        st.owner = 'agent';
        this.owner = 'agent';
        if (this.streamMode === 'desktop') releaseX11Buttons(this.containerName);
        void this.broadcastStatus(st.slotIndex);
      } else if (this.streamMode === 'desktop') {
        releaseX11Buttons(this.containerName);
      }
      if (this.streamMode === 'desktop' && st.viewers.size === 0) st.x11.stop();
    });
    const effectiveOwner: SessionOwner = (this.humanHolder && this.humanHolder.slotIndex === st.slotIndex && this.humanHolder.client === client)
      ? 'human'
      : 'agent';
    client.sendText(JSON.stringify({ type: 'status', data: { ...this.toPublicDict(st.slotIndex), owner: effectiveOwner } }));
    if (this.streamMode === 'desktop') {
      void this.pw.repositionSlot(st.slotIndex, this.width, this.height).catch(() => {});
    }
    if (st.lastFrame) client.sendBinary(st.lastFrame);
    else this.captureScreenshot('jpeg', st.slotIndex).then((b) => { st.lastFrame = b; if (!client.closed) client.sendBinary(b); }).catch(() => {});
    void this.applyStreamQuality(st.slotIndex);
  }

  async broadcastStatus(slotIndex?: number): Promise<void> {
    const sendToSlot = (st: SlotStreamState) => {
      const base = this.toPublicDict(st.slotIndex);
      for (const v of st.viewers) {
        if (v.closed) continue;
        const effectiveOwner: SessionOwner = (
          this.humanHolder
          && this.humanHolder.slotIndex === st.slotIndex
          && (!this.humanHolder.client || this.humanHolder.client === v)
        ) ? 'human' : 'agent';
        v.sendText(JSON.stringify({ type: 'status', data: { ...base, owner: effectiveOwner } }));
      }
    };
    if (slotIndex !== undefined) {
      sendToSlot(this.getSlotStream(slotIndex));
      return;
    }
    for (const st of this.slotStreams.values()) {
      sendToSlot(st);
    }
  }

  toPublicDict(slotIndex = 0): Record<string, unknown> {
    const st = this.getSlotStream(slotIndex);
    return {
      sessionId: this.sessionId, tenantId: this.tenantId, ownerKey: this.ownerKey, driver: this.driver,
      streamMode: this.streamMode, mode: this.mode, maxSlots: this.maxSlots, slot: st.slotIndex,
      slots: [...this.convSlots.values()].map((r) => ({ convId: r.convId, slotIndex: r.slotIndex, url: r.url, mode: r.profileMode })),
      containerName: this.containerName, image: this.image, cdpPort: this.cdpPort,
      chromeVersion: this.chromeVersion, width: this.width, height: this.height, owner: st.owner,
      quality: st.quality, windowClosed: st.windowClosed, activeTargetId: this.activeTargetId, currentUrl: this.currentUrl, title: this.title,
      framesSent: this.framesSent, viewerPath: `/v1/browser/sessions/${this.sessionId}/viewer`,
      wsPath: `/ws/browser/sessions/${this.sessionId}`,
    };
  }

  private handleUnexpectedExit(): void {
    if (this.ended) return;
    this.ended = true;
    const msg = JSON.stringify({ type: 'ended', reason: 'CHROME_EXITED' });
    for (const st of this.slotStreams.values()) {
      st.x11.stop();
      for (const v of st.viewers) {
        if (!v.closed) { v.sendText(msg); v.close(); }
      }
      st.viewers.clear();
    }
    this.slotStreams.clear();
    clearX11InputQueue(this.containerName);
    void this.pw.disconnect().catch(() => {});
    this.cdp.close();
    this.onEnded?.();
  }

  async destroy(): Promise<void> {
    this.ended = true;
    for (const st of this.slotStreams.values()) {
      st.x11.stop();
      for (const v of st.viewers) v.close();
      st.viewers.clear();
    }
    this.slotStreams.clear();
    clearX11InputQueue(this.containerName);
    await this.pw.disconnect().catch(() => {});
    this.cdp.close();
    await dockerRun(['rm', '-f', this.containerName], 10_000).catch(() => {});
  }
}

export async function spawnRealChromeSession(opts: {
  tenantId: string; ownerKey: string; driver: SandboxRuntimeType;
  image: string; network: string; initialUrl: string; width: number; height: number;
  streamMode?: BrowserStreamMode; mode?: BrowserIsolationMode; maxSlots?: number;
}): Promise<RealChromeSession> {
  const sessionId = `brw_${crypto.randomBytes(5).toString('hex')}`;
  const containerName = `mio-v4-chrome-${sessionId}`;
  const cdpPort = await pickFreePort();
  const streamMode: BrowserStreamMode = opts.streamMode ?? 'desktop';
  const mode: BrowserIsolationMode = opts.mode === 'isolated' ? 'isolated' : 'shared';
  const maxSlots = Math.max(1, Math.min(5, Number(opts.maxSlots || 3) || 3));
  const screenWidth = opts.width * maxSlots;
  const startUrl = mode === 'isolated' ? 'about:blank' : opts.initialUrl;
  await ensureSandboxNetwork(opts.network);
  const args = [
    'run', '-d', '--rm', '--name', containerName, '--network', opts.network,
    '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
    '--memory=1536m', '--cpus=1.5', '--pids-limit=1024', '--shm-size=512m',
    '-p', `127.0.0.1:${cdpPort}:9222`,
    '-e', `START_URL=${startUrl}`, '-e', `SCREEN=${screenWidth}x${opts.height}x24`,
  ];
  if (opts.driver === 'cloud-hypervisor') args.push('--runtime=io.containerd.kata-clh.v2');
  args.push(opts.image);
  await dockerRun(args, 20_000);
  try {
    const { chromeVersion, targets } = await waitForChromeCdp(cdpPort, 18_000);
    const sess = new RealChromeSession({
      sessionId, tenantId: opts.tenantId, ownerKey: opts.ownerKey, driver: opts.driver, streamMode,
      mode, maxSlots,
      containerName, image: opts.image, cdpPort, chromeVersion, width: opts.width, height: opts.height, tabs: targets,
    });
    await sess.attachTarget(targets[0]);
    return sess;
  } catch (err) {
    await dockerRun(['rm', '-f', containerName], 8_000).catch(() => {});
    throw err;
  }
}