import crypto from 'node:crypto';
import type { SandboxRuntimeType } from '../../../packages/shared-protocol/src/index.ts';
import {
  assertSafeTargetUrl, CdpConnection, closeChromeTab, createChromeTab, dockerRun,
  ensureSandboxNetwork, fetchChromePageTargets, pickFreePort, waitForChromeCdp, type ChromePageTarget,
} from './cdp-client.ts';
import { captureX11DesktopFrame, clearX11InputQueue, forwardX11Input, releaseX11Buttons, X11DesktopStreamer } from './desktop-stream.ts';
import type { WsClient } from './ws-server.ts';

export type StreamQuality = 'smooth' | 'clear' | 'hd';
export type SessionOwner = 'agent' | 'human';
export type BrowserStreamMode = 'desktop' | 'cdp';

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
  private x11 = new X11DesktopStreamer();
  private viewers = new Set<WsClient>();
  private lastFrame: Buffer | null = null;

  constructor(i: {
    sessionId: string; tenantId: string; ownerKey: string; driver: SandboxRuntimeType;
    containerName: string; image: string; cdpPort: number; chromeVersion: string;
    width: number; height: number; tabs: ChromePageTarget[]; streamMode: BrowserStreamMode;
  }) {
    Object.assign(this, i);
    this.createdAt = new Date().toISOString();
    this.lastActiveAt = this.createdAt;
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
        this.pushFrame(Buffer.from(data, 'base64'));
      });
    }
    await this.applyStreamQuality();
    await this.refreshTabsAndBroadcast();
  }

  private pushFrame(buf: Buffer): void {
    this.lastFrame = buf;
    this.framesSent++;
    for (const v of this.viewers) if (!v.closed) v.sendBinary(buf);
  }

  async applyStreamQuality(): Promise<void> {
    const q = Q_MAP[this.quality];
    if (this.streamMode === 'desktop') {
      this.x11.start(this.containerName, { width: this.width, height: this.height, fps: q.fps, qscale: q.qscale }, (buf) => this.pushFrame(buf), () => this.handleUnexpectedExit());
      return;
    }
    await this.cdp.call('Page.stopScreencast').catch(() => {});
    await this.cdp.call('Page.startScreencast', {
      format: 'jpeg', quality: q.quality,
      maxWidth: Math.min(this.width, q.maxWidth), maxHeight: Math.min(this.height, q.maxHeight),
      everyNthFrame: q.everyNthFrame,
    });
  }
  async setQuality(q: StreamQuality): Promise<void> {
    if (!Q_MAP[q]) throw new Error(`INVALID_QUALITY:${q}`);
    this.quality = q; await this.applyStreamQuality(); await this.broadcastStatus();
  }

  async setOwner(owner: SessionOwner): Promise<void> {
    if (owner === 'agent' && this.streamMode === 'desktop') {
      releaseX11Buttons(this.containerName);
    }
    this.owner = owner; await this.broadcastStatus();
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

  async navigate(rawUrl: string): Promise<{ title: string; url: string; text: string }> {
    const targetUrl = assertSafeTargetUrl(rawUrl);
    await this.ensureCdpAttached();
    await this.cdp.call('Page.navigate', { url: targetUrl });
    await new Promise((r) => setTimeout(r, 1000));
    const ev = await this.cdp.call('Runtime.evaluate', {
      expression: 'JSON.stringify({title:document.title,url:location.href,text:(document.body?.innerText||"").slice(0,400)})',
      returnByValue: true,
    });
    const val = (ev.result as { value?: string } | undefined)?.value;
    const info = val ? (JSON.parse(val) as { title: string; url: string; text: string }) : { title: '', url: targetUrl, text: '' };
    this.currentUrl = info.url || targetUrl; this.title = info.title || '';
    await this.refreshTabsAndBroadcast();
    return info;
  }

  async extractPage(maxChars = 8000): Promise<{ ok: true; title: string; url: string; text: string }> {
    if (this.owner === 'human') throw new Error('HUMAN_CONTROL_ACTIVE');
    const lim = Math.max(200, Math.min(Number(maxChars) || 8000, 32000));
    await this.ensureCdpAttached();
    let info = { title: this.title, url: this.currentUrl, text: '' };
    for (let attempt = 0; attempt < 8; attempt++) {
      const ev = await this.cdp.call('Runtime.evaluate', {
        expression: `JSON.stringify({ready:document.readyState,title:document.title||'',url:location.href||'',text:(document.body?.innerText||'').slice(0,${lim})})`,
        returnByValue: true,
      });
      const val = (ev.result as { value?: string } | undefined)?.value;
      if (val) {
        const parsed = JSON.parse(val) as { ready?: string; title: string; url: string; text: string };
        info = { title: parsed.title, url: parsed.url, text: parsed.text };
        if ((parsed.text && parsed.text.trim().length > 0) || (parsed.ready === 'complete' && attempt >= 2)) break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    this.currentUrl = info.url || this.currentUrl; this.title = info.title || this.title;
    this.lastActiveAt = new Date().toISOString();
    return { ok: true, ...info };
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

  async captureScreenshot(format: 'jpeg' | 'png' = 'jpeg'): Promise<Buffer> {
    if (this.streamMode === 'desktop') {
      return captureX11DesktopFrame(this.containerName, this.width, this.height);
    }
    const res = await this.cdp.call('Page.captureScreenshot', { format, quality: 80 });
    return Buffer.from(String(res.data ?? ''), 'base64');
  }

  async forwardInput(ev: Record<string, unknown>): Promise<void> {
    if (this.owner !== 'human') return;
    this.lastActiveAt = new Date().toISOString();
    if (this.streamMode === 'desktop') {
      await forwardX11Input(this.containerName, ev);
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

  addViewer(client: WsClient): void {
    this.viewers.add(client);
    client.onClose(() => {
      this.viewers.delete(client);
      if (this.streamMode === 'desktop') releaseX11Buttons(this.containerName);
    });
    client.sendText(JSON.stringify({ type: 'status', data: this.toPublicDict() }));
    if (this.lastFrame) client.sendBinary(this.lastFrame);
    else this.captureScreenshot('jpeg').then((b) => { this.lastFrame = b; if (!client.closed) client.sendBinary(b); }).catch(() => {});
  }

  async broadcastStatus(): Promise<void> {
    const msg = JSON.stringify({ type: 'status', data: this.toPublicDict() });
    for (const v of this.viewers) if (!v.closed) v.sendText(msg);
  }

  toPublicDict(): Record<string, unknown> {
    return {
      sessionId: this.sessionId, tenantId: this.tenantId, ownerKey: this.ownerKey, driver: this.driver,
      streamMode: this.streamMode, containerName: this.containerName, image: this.image, cdpPort: this.cdpPort,
      chromeVersion: this.chromeVersion, width: this.width, height: this.height, owner: this.owner,
      quality: this.quality, activeTargetId: this.activeTargetId, currentUrl: this.currentUrl, title: this.title,
      framesSent: this.framesSent, viewerPath: `/v1/browser/sessions/${this.sessionId}/viewer`,
      wsPath: `/ws/browser/sessions/${this.sessionId}`,
    };
  }

  private handleUnexpectedExit(): void {
    if (this.ended) return;
    this.ended = true;
    const msg = JSON.stringify({ type: 'ended', reason: 'CHROME_EXITED' });
    for (const v of this.viewers) {
      if (!v.closed) { v.sendText(msg); v.close(); }
    }
    this.viewers.clear();
    clearX11InputQueue(this.containerName);
    this.cdp.close();
    this.onEnded?.();
  }

  async destroy(): Promise<void> {
    this.ended = true;
    this.x11.stop();
    clearX11InputQueue(this.containerName);
    for (const v of this.viewers) v.close();
    this.viewers.clear(); this.cdp.close();
    await dockerRun(['rm', '-f', this.containerName], 10_000).catch(() => {});
  }
}

export async function spawnRealChromeSession(opts: {
  tenantId: string; ownerKey: string; driver: SandboxRuntimeType;
  image: string; network: string; initialUrl: string; width: number; height: number;
  streamMode?: BrowserStreamMode;
}): Promise<RealChromeSession> {
  const sessionId = `brw_${crypto.randomBytes(5).toString('hex')}`;
  const containerName = `mio-v4-chrome-${sessionId}`;
  const cdpPort = await pickFreePort();
  const streamMode: BrowserStreamMode = opts.streamMode ?? 'desktop';
  await ensureSandboxNetwork(opts.network);
  const args = [
    'run', '-d', '--rm', '--name', containerName, '--network', opts.network,
    '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
    '--memory=1536m', '--cpus=1.5', '--pids-limit=256', '--shm-size=512m',
    '-p', `127.0.0.1:${cdpPort}:9222`,
    '-e', `START_URL=${opts.initialUrl}`, '-e', `SCREEN=${opts.width}x${opts.height}x24`,
  ];
  if (opts.driver === 'cloud-hypervisor') args.push('--runtime=io.containerd.kata-clh.v2');
  args.push(opts.image);
  await dockerRun(args, 20_000);
  try {
    const { chromeVersion, targets } = await waitForChromeCdp(cdpPort, 18_000);
    const sess = new RealChromeSession({
      sessionId, tenantId: opts.tenantId, ownerKey: opts.ownerKey, driver: opts.driver, streamMode,
      containerName, image: opts.image, cdpPort, chromeVersion, width: opts.width, height: opts.height, tabs: targets,
    });
    await sess.attachTarget(targets[0]);
    return sess;
  } catch (err) {
    await dockerRun(['rm', '-f', containerName], 8_000).catch(() => {});
    throw err;
  }
}