/**
 * pw-driver.ts — Security-hardened Playwright `connectOverCDP` driver
 * attached to an existing isolated Docker Chrome container.
 *
 * Design & security guarantees:
 *   - Zero bundled browser binaries (`playwright-core` only).
 *   - Zero network/console log arrays retained in memory (no long-run heap leak).
 *   - Defense-in-depth `page.route` SSRF/redirect/iframe guard blocking loopback,
 *     RFC1918, cloud metadata, dangerous schemes, and internal service ports.
 *   - Zero arbitrary `evaluate` / `setInputFiles` / `addInitScript` exposed to agents.
 *   - Cross-frame Accessibility Tree (`ariaSnapshot`) with deterministic `[ref=eN]` IDs
 *     (natively penetrates Didomi / OneTrust / cross-origin Cookie & booking iframes).
 *   - Payment / checkout click guard (`PAYMENT_REQUIRES_HUMAN_TAKEOVER`).
 */

import { chromium, type Browser, type BrowserContext, type Frame, type Page } from 'playwright-core';
import { assertSafeTargetUrl, dockerRun, isBlockedBrowserUrl } from './cdp-client.ts';
export { isBlockedBrowserUrl };

export interface AxRefTarget {
  ref: string;
  frameIndex: number;
  frameUrl: string;
  role: string;
  name: string;
  nth: number;
}

export interface PwSnapshotResult {
  ok: true;
  title: string;
  url: string;
  refCount: number;
  snapshot: string;
  text: string;
  cookieBanner: { detected: boolean; refs: Array<{ ref: string; text: string }> };
  tabs?: Array<{ index: number; title: string; url: string; active: boolean }>;
  untrustedWebContent: true;
}

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'tab',
  'menuitem',
  'option',
  'switch',
  'listbox',
]);

const MAX_FRAMES = 9; // main frame + up to 8 visible child iframes
const MAX_REFS = 120;
const MAX_SNAPSHOT_CHARS = 10_000;

const PAYMENT_RE = /\b(?:pay\s*now|confirm\s*payment|submit\s*payment|complete\s*purchase|place\s*order|checkout\s*now|authorize\s*payment)\b|立即支付|确认付款|立即付款|去支付|确认支付|提交订单并支付/i;
const COOKIE_TEXT_RE = /\b(?:cookie|cookies|privacy|consent|gdpr|values\s+your\s+privacy|didomi|onetrust|personal\s+data)\b|隐私|cookie|个人信息/i;
const COOKIE_BTN_RE = /\b(?:accept(?:\s+all)?|agree(?:\s+&\s+close)?|allow\s+all|continue\s+without\s+accepting|reject\s+all|decline|disagree|got\s+it|ok)\b|全部接受|同意并关闭|同意|接受|拒绝全部|仅必要/i;

export function isPaymentActionName(name: string): boolean {
  return PAYMENT_RE.test(String(name || '').trim());
}

function unescapeYamlName(raw: string): string {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    return inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\'/g, "'");
  }
  return s;
}

export function parseAndAnnotateAriaSnapshot(
  rawYaml: string,
  frameIndex: number,
  frameUrl: string,
  startRef = 1,
  maxRefs = MAX_REFS,
): { lines: string[]; refs: AxRefTarget[]; nextRef: number } {
  const lines: string[] = [];
  const refs: AxRefTarget[] = [];
  const dupCounts = new Map<string, number>();
  let nextRef = startRef;

  for (const rawLine of String(rawYaml || '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    // Skip raw Playwright internal attribute lines like `- /url: ...` unless concise
    if (/^\s*-\s*\/url:\s*/i.test(rawLine)) {
      const urlVal = rawLine.replace(/^\s*-\s*\/url:\s*/i, '').trim();
      if (urlVal && urlVal.length <= 160 && /^https?:\/\//i.test(urlVal)) {
        lines.push(`${rawLine.match(/^\s*/)?.[0] || ''}  -> ${urlVal}`);
      }
      continue;
    }
    const m = rawLine.match(/^(\s*-\s+)([a-zA-Z]+)(?:\s+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^:\[\n]+?))?(\s*\[[^\]]*\])?(\s*:\s*(.*))?$/);
    if (!m) {
      lines.push(rawLine.slice(0, 220));
      continue;
    }
    const [, indent, roleRaw, nameRaw = '', attrs = '', colonPart = ''] = m;
    const role = roleRaw.toLowerCase();
    const name = unescapeYamlName(nameRaw).replace(/\s+/g, ' ').trim();
    if (INTERACTIVE_ROLES.has(role) && nextRef <= maxRefs) {
      const key = `${role}|${name}`;
      const nth = dupCounts.get(key) || 0;
      dupCounts.set(key, nth + 1);
      const ref = `e${nextRef++}`;
      refs.push({ ref, frameIndex, frameUrl, role, name, nth });
      const label = name ? ` "${name.slice(0, 100)}"` : '';
      const suffix = colonPart && colonPart.length <= 120 ? colonPart : '';
      lines.push(`${indent}${role}${label}${attrs} [ref=${ref}]${suffix}`);
    } else {
      lines.push(rawLine.slice(0, 220));
    }
  }
  return { lines, refs, nextRef };
}

export interface SlotPageState {
  page: Page;
  slotIndex: number;
  refMap: Map<string, AxRefTarget>;
  lastFrames: Frame[];
  windowId?: number;
}

export interface PwActionTargetOpts {
  slotIndex?: number;
  agentKey?: string;
}

export class PlaywrightCdpDriver {
  private readonly getCdpPort: () => number;
  private readonly getContainerName?: () => string;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private browserCdp: any = null;
  private slotPages = new Map<string, SlotPageState>();
  private slotWindowIds = new Map<number, number>();
  private slotMainPage = new Map<number, Page>();
  private slotBrowserContextIds = new Map<number, string>();
  private slotProfileDirs = new Map<number, string>();
  private closingSlots = new Set<number>();
  private closeWatchedPages = new WeakSet<Page>();
  private onSlotWindowClosed?: (slotIndex: number) => void;
  private defaultBrowserContextId = '';
  private isolatedProfileSeq = 0;
  private readonly routedPages = new WeakSet<Page>();
  private readonly crashedPages = new WeakSet<Page>();

  constructor(getCdpPort: () => number, getContainerName?: () => string) {
    this.getCdpPort = getCdpPort;
    this.getContainerName = getContainerName;
  }

  setOnSlotWindowClosed(cb: (slotIndex: number) => void): void {
    this.onSlotWindowClosed = cb;
  }

  async hasOpenPagesForSlot(slotIndexRaw: number): Promise<boolean> {
    const slotIndex = Math.max(0, Math.floor(Number(slotIndexRaw) || 0));
    const mainPg = this.slotMainPage.get(slotIndex);
    if (mainPg && !mainPg.isClosed() && !this.crashedPages.has(mainPg)) {
      return true;
    }
    for (const st of this.slotPages.values()) {
      if (st.slotIndex === slotIndex && st.page && !st.page.isClosed() && !this.crashedPages.has(st.page)) {
        return true;
      }
    }
    const isoCtxId = this.slotBrowserContextIds.get(slotIndex);
    const pDir = this.slotProfileDirs.get(slotIndex);
    if (isoCtxId && pDir && pDir !== 'Default' && this.context) {
      for (const p of this.context.pages()) {
        if (p.isClosed() || this.crashedPages.has(p)) continue;
        const info = await this.getPageTargetInfo(p);
        if (info?.browserContextId === isoCtxId) return true;
      }
    }
    return false;
  }

  private watchPageCloseForSlot(page: Page, slotIndex: number): void {
    if (this.closeWatchedPages.has(page)) return;
    this.closeWatchedPages.add(page);
    page.once('close', () => {
      setTimeout(() => {
        void (async () => {
          if (this.closingSlots.has(slotIndex)) return;
          const stillOpen = await this.hasOpenPagesForSlot(slotIndex).catch(() => false);
          if (!stillOpen && !this.closingSlots.has(slotIndex)) {
            this.slotMainPage.delete(slotIndex);
            this.slotWindowIds.delete(slotIndex);
            this.onSlotWindowClosed?.(slotIndex);
          }
        })();
      }, 250);
    });
  }

  private stateKey(opts?: PwActionTargetOpts): { key: string; slotIndex: number } {
    const slotIndex = Math.max(0, Math.floor(Number(opts?.slotIndex ?? 0) || 0));
    const agentKey = String(opts?.agentKey || '').trim();
    return { key: agentKey || `slot:${slotIndex}`, slotIndex };
  }

  private async ensureConnected(): Promise<BrowserContext> {
    if (!this.browser || !this.browser.isConnected()) {
      const cdpUrl = `http://127.0.0.1:${this.getCdpPort()}`;
      this.browser = await chromium.connectOverCDP(cdpUrl, { timeout: 10_000 });
      this.context = this.browser.contexts()[0] || null;
      this.browserCdp = null;
      this.slotPages.clear();
      this.slotWindowIds.clear();
      this.slotMainPage.clear();
      this.slotBrowserContextIds.clear();
      this.slotProfileDirs.clear();
      this.defaultBrowserContextId = '';
    }
    if (!this.context) {
      this.context = this.browser.contexts()[0] || (await this.browser.newContext());
    }
    if (!this.defaultBrowserContextId) {
      const firstOpen = this.context.pages().find((p) => !p.isClosed() && !this.crashedPages.has(p));
      if (firstOpen) {
        const info = await this.getPageTargetInfo(firstOpen);
        if (info?.browserContextId) {
          this.defaultBrowserContextId = info.browserContextId;
        }
      }
    }
    return this.context;
  }

  private async getBrowserCdp(): Promise<any> {
    await this.ensureConnected();
    if (!this.browserCdp && this.browser) {
      this.browserCdp = await this.browser.newBrowserCDPSession();
    }
    return this.browserCdp;
  }

  private async getPageTargetInfo(page: Page): Promise<{ targetId: string; browserContextId: string } | null> {
    try {
      const s = await this.context!.newCDPSession(page);
      try {
        const info = await s.send('Target.getTargetInfo');
        const ti = (info as any)?.targetInfo;
        const targetId = String(ti?.targetId || '');
        const browserContextId = String(ti?.browserContextId || '');
        if (!targetId) return null;
        return { targetId, browserContextId };
      } finally {
        await s.detach().catch(() => {});
      }
    } catch {
      return null;
    }
  }

  private async getPageTargetId(page: Page): Promise<string | null> {
    const info = await this.getPageTargetInfo(page);
    return info?.targetId || null;
  }

  private async launchProfileWindowInContainer(profileDir: string, newWindow: boolean): Promise<Page> {
    if (!/^(Default|Iso_\d+)$/.test(profileDir)) {
      throw new Error(`INVALID_PROFILE_DIR:${profileDir}`);
    }
    const containerName = String(this.getContainerName?.() || '').trim();
    if (!containerName) {
      throw new Error('CONTAINER_NAME_REQUIRED');
    }
    const ctx = await this.ensureConnected();
    const beforeSet = new Set(ctx.pages());
    const cmd = 'CHROME=$(command -v google-chrome-stable || command -v google-chrome || command -v chromium || command -v chromium-browser); DISPLAY=:99 "$CHROME" --user-data-dir=/data/profile --profile-directory="$1" --no-first-run --no-default-browser-check --no-sandbox --test-type '
      + (newWindow ? '--new-window ' : '')
      + 'about:blank >/dev/null 2>&1';
    await dockerRun(['exec', '-d', containerName, 'sh', '-c', cmd, '_', profileDir], 8_000);
    for (let i = 0; i < 60; i++) {
      const added = ctx.pages().filter((p) => !beforeSet.has(p) && !p.isClosed() && !this.crashedPages.has(p));
      if (added.length > 0) {
        return added[added.length - 1];
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`PROFILE_WINDOW_OPEN_TIMEOUT:${profileDir}`);
  }

  private async openExtraPageForSlot(slotIndex: number): Promise<Page> {
    const ctx = await this.ensureConnected();
    const profileDir = this.slotProfileDirs.get(slotIndex) || '';
    if (profileDir.startsWith('Iso_')) {
      const isoCtxId = this.slotBrowserContextIds.get(slotIndex);
      if (isoCtxId) {
        try {
          const beforeSet = new Set(ctx.pages());
          const cdp = await this.getBrowserCdp();
          if (cdp) {
            await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: isoCtxId });
            for (let i = 0; i < 30; i++) {
              const added = ctx.pages().filter((p) => !beforeSet.has(p) && !p.isClosed() && !this.crashedPages.has(p));
              if (added.length > 0) return added[0];
              await new Promise((r) => setTimeout(r, 100));
            }
          }
        } catch {
          // Fall back to launching a new tab inside the same profile window
        }
      }
      return this.launchProfileWindowInContainer(profileDir, false);
    }
    return ctx.newPage();
  }

  private async positionWindow(targetId: string, slotIndex: number, width: number, height: number): Promise<number | undefined> {
    try {
      const cdp = await this.getBrowserCdp();
      if (!cdp) return undefined;
      const winRes = await cdp.send('Browser.getWindowForTarget', { targetId });
      const windowId = Number(winRes?.windowId);
      if (!Number.isFinite(windowId)) return undefined;
      const expectedLeft = Math.max(0, slotIndex * width);
      for (let attempt = 0; attempt < 6; attempt++) {
        await cdp.send('Browser.setWindowBounds', {
          windowId,
          bounds: {
            left: expectedLeft,
            top: 0,
            width,
            height,
            windowState: 'normal',
          },
        });
        await new Promise((r) => setTimeout(r, 150));
        try {
          const wb = await cdp.send('Browser.getWindowBounds', { windowId });
          if (Math.abs(Number(wb?.bounds?.left ?? -1) - expectedLeft) <= 4) {
            return windowId;
          }
        } catch {
          return windowId;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      return windowId;
    } catch {
      return undefined;
    }
  }

  async repositionSlot(slotIndexRaw: number, width: number, height: number): Promise<void> {
    const slotIndex = Math.max(0, Math.floor(Number(slotIndexRaw) || 0));
    const mainPg = this.slotMainPage.get(slotIndex);
    if (!mainPg || mainPg.isClosed() || this.crashedPages.has(mainPg)) return;
    const tid = await this.getPageTargetId(mainPg);
    if (!tid) return;
    try {
      const cdp = await this.getBrowserCdp();
      if (!cdp) return;
      const expectedLeft = Math.max(0, slotIndex * width);
      const winRes = await cdp.send('Browser.getWindowForTarget', { targetId: tid });
      const windowId = Number(winRes?.windowId);
      if (!Number.isFinite(windowId)) return;
      const wb = await cdp.send('Browser.getWindowBounds', { windowId });
      if (Math.abs(Number(wb?.bounds?.left ?? -1) - expectedLeft) <= 4) {
        return;
      }
    } catch {
      return;
    }
    const wid = await this.positionWindow(tid, slotIndex, width, height);
    if (wid !== undefined) this.slotWindowIds.set(slotIndex, wid);
  }

  async ensureSlotWindow(
    slotIndexRaw: number,
    url: string,
    width: number,
    height: number,
    agentKey?: string,
    opts?: { profileMode?: 'shared' | 'isolated' },
  ): Promise<{ windowId?: number; slotIndex: number; url: string; profileDir?: string }> {
    const slotIndex = Math.max(0, Math.floor(Number(slotIndexRaw) || 0));
    const safeUrl = url ? assertSafeTargetUrl(url) : 'about:blank';
    const ctx = await this.ensureConnected();
    const key = String(agentKey || '').trim() || `slot:${slotIndex}`;
    const profileMode: 'shared' | 'isolated' = opts?.profileMode === 'isolated' ? 'isolated' : 'shared';

    let existingMain = this.slotMainPage.get(slotIndex);
    if (existingMain && (existingMain.isClosed() || this.crashedPages.has(existingMain))) {
      existingMain = undefined;
      this.slotMainPage.delete(slotIndex);
      this.slotWindowIds.delete(slotIndex);
      this.slotBrowserContextIds.delete(slotIndex);
      this.slotProfileDirs.delete(slotIndex);
    }

    if (!existingMain) {
      const openPages = ctx.pages().filter((p) => !p.isClosed() && !this.crashedPages.has(p));
      const settleAndPosition = async (page: Page, tid: string) => {
        await this.installSecurityRoutes(page);
        if (safeUrl && safeUrl !== 'about:blank' && page.url() !== safeUrl) {
          await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
        }
        // Wait briefly for Fluxbox to finish mapping the new X11 window before positioning it
        await new Promise((r) => setTimeout(r, 350));
        let wid = tid ? await this.positionWindow(tid, slotIndex, width, height) : undefined;
        await new Promise((r) => setTimeout(r, 200));
        if (tid) {
          const wid2 = await this.positionWindow(tid, slotIndex, width, height);
          if (wid2 !== undefined) wid = wid2;
        }
        if (wid !== undefined) this.slotWindowIds.set(slotIndex, wid);
        this.slotMainPage.set(slotIndex, page);
      };

      if (profileMode === 'isolated') {
        const bootstrapDefault = this.slotMainPage.size === 0 && openPages.length === 1 ? openPages[0] : undefined;
        const profileDir = `Iso_${++this.isolatedProfileSeq}`;
        const newPage = await this.launchProfileWindowInContainer(profileDir, true);
        if (bootstrapDefault && bootstrapDefault !== newPage && !bootstrapDefault.isClosed()) {
          await bootstrapDefault.close().catch(() => {});
        }
        const info = await this.getPageTargetInfo(newPage);
        this.slotProfileDirs.set(slotIndex, profileDir);
        if (info?.browserContextId) {
          this.slotBrowserContextIds.set(slotIndex, info.browserContextId);
        }
        existingMain = newPage;
        await settleAndPosition(newPage, info?.targetId || '');
      } else {
        const isoCtxIds = new Set<string>();
        for (const [sIdx, pDir] of this.slotProfileDirs.entries()) {
          if (pDir !== 'Default') {
            const cid = this.slotBrowserContextIds.get(sIdx);
            if (cid) isoCtxIds.add(cid);
          }
        }
        const defaultPages: Page[] = [];
        for (const p of openPages) {
          const info = await this.getPageTargetInfo(p);
          const cid = info?.browserContextId || '';
          const isIso = Boolean(cid && isoCtxIds.has(cid));
          if (!isIso && (!this.defaultBrowserContextId || !cid || cid === this.defaultBrowserContextId)) {
            defaultPages.push(p);
          }
        }
        const claimed = new Set(this.slotMainPage.values());
        const unclaimedDefault = defaultPages.filter((p) => !claimed.has(p));

        if (slotIndex === 0 && unclaimedDefault.length > 0) {
          existingMain = unclaimedDefault[0];
          const info = await this.getPageTargetInfo(existingMain);
          this.slotProfileDirs.set(slotIndex, 'Default');
          if (info?.browserContextId) {
            this.slotBrowserContextIds.set(slotIndex, info.browserContextId);
            if (!this.defaultBrowserContextId) this.defaultBrowserContextId = info.browserContextId;
          }
          const wid = info?.targetId ? await this.positionWindow(info.targetId, 0, width, height) : undefined;
          if (wid !== undefined) this.slotWindowIds.set(0, wid);
          this.slotMainPage.set(0, existingMain);
          await this.installSecurityRoutes(existingMain);
          if (safeUrl && safeUrl !== 'about:blank' && existingMain.url() !== safeUrl) {
            await existingMain.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
          }
        } else if (defaultPages.length > 0) {
          const beforeSet = new Set(ctx.pages());
          const cdp = await this.getBrowserCdp();
          let createdTid = '';
          let newPage: Page | undefined;
          if (cdp) {
            const expectedLeft = Math.max(0, slotIndex * width);
            let created = false;
            if (this.defaultBrowserContextId) {
              try {
                const res = await cdp.send('Target.createTarget', {
                  url: 'about:blank',
                  newWindow: true,
                  left: expectedLeft,
                  top: 0,
                  width,
                  height,
                  browserContextId: this.defaultBrowserContextId,
                });
                createdTid = String(res?.targetId || '');
                created = true;
              } catch {
                try {
                  const res = await cdp.send('Target.createTarget', {
                    url: 'about:blank',
                    newWindow: true,
                    browserContextId: this.defaultBrowserContextId,
                  });
                  createdTid = String(res?.targetId || '');
                  created = true;
                } catch {
                  // Retry without browserContextId
                }
              }
            }
            if (!created) {
              try {
                const res = await cdp.send('Target.createTarget', {
                  url: 'about:blank',
                  newWindow: true,
                  left: expectedLeft,
                  top: 0,
                  width,
                  height,
                });
                createdTid = String(res?.targetId || '');
              } catch {
                try {
                  const res = await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
                  createdTid = String(res?.targetId || '');
                } catch {
                  // Fall back to launching Default window in container
                }
              }
            }
          }
          for (let i = 0; i < 30; i++) {
            const added = ctx.pages().filter((p) => !beforeSet.has(p) && !p.isClosed());
            if (added.length) {
              newPage = added[0];
              break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!newPage) {
            newPage = await this.launchProfileWindowInContainer('Default', true);
          }
          const info = await this.getPageTargetInfo(newPage);
          this.slotProfileDirs.set(slotIndex, 'Default');
          if (info?.browserContextId) {
            this.slotBrowserContextIds.set(slotIndex, info.browserContextId);
            if (!this.defaultBrowserContextId) this.defaultBrowserContextId = info.browserContextId;
          }
          existingMain = newPage;
          await settleAndPosition(newPage, createdTid || info?.targetId || '');
        } else {
          const newPage = await this.launchProfileWindowInContainer('Default', true);
          const info = await this.getPageTargetInfo(newPage);
          this.slotProfileDirs.set(slotIndex, 'Default');
          if (info?.browserContextId) {
            this.slotBrowserContextIds.set(slotIndex, info.browserContextId);
            if (!this.defaultBrowserContextId) this.defaultBrowserContextId = info.browserContextId;
          }
          existingMain = newPage;
          await settleAndPosition(newPage, info?.targetId || '');
        }
      }
    } else {
      const tid = await this.getPageTargetId(existingMain);
      if (tid) {
        const nw = await this.positionWindow(tid, slotIndex, width, height);
        if (nw !== undefined) this.slotWindowIds.set(slotIndex, nw);
      }
    }

    const cur = this.slotPages.get(key);
    if (!cur || cur.page.isClosed() || this.crashedPages.has(cur.page) || cur.slotIndex !== slotIndex) {
      const mainAlreadyTaken = [...this.slotPages.entries()].some(
        ([k, st]) => k !== key && st.slotIndex === slotIndex && st.page === existingMain && !st.page.isClosed(),
      );
      let targetPage = existingMain;
      if (mainAlreadyTaken) {
        targetPage = await this.openExtraPageForSlot(slotIndex);
        await this.installSecurityRoutes(targetPage);
        if (safeUrl && safeUrl !== 'about:blank') {
          await targetPage.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
        }
      }
      this.slotPages.set(key, {
        page: targetPage,
        slotIndex,
        refMap: new Map(),
        lastFrames: [],
        windowId: this.slotWindowIds.get(slotIndex),
      });
    }

    const st = this.slotPages.get(key)!;
    this.watchPageCloseForSlot(st.page, slotIndex);
    if (existingMain) this.watchPageCloseForSlot(existingMain, slotIndex);
    return {
      windowId: st.windowId,
      slotIndex,
      url: st.page.url(),
      profileDir: this.slotProfileDirs.get(slotIndex),
    };
  }

  private isCrashError(err: unknown): boolean {
    const msg = String((err as any)?.message || err || '');
    return /Page crashed|Target crashed|Target closed|Session closed/i.test(msg);
  }

  private async resolveForegroundPage(pages: Page[]): Promise<Page> {
    if (pages.length === 1) return pages[0];
    const visChecks = await Promise.all(
      pages.map((p) =>
        Promise.race([
          p.evaluate(() => document.visibilityState).catch(() => ''),
          new Promise<string>((resolve) => setTimeout(() => resolve(''), 500)),
        ]),
      ),
    );
    const visible = pages.filter((_, idx) => visChecks[idx] === 'visible');
    if (visible.length === 1) return visible[0];
    const candidates = visible.length ? visible : pages;
    try {
      const resp = await fetch(`http://127.0.0.1:${this.getCdpPort()}/json/list`, {
        signal: AbortSignal.timeout(800),
      });
      if (resp.ok) {
        const list = (await resp.json()) as Array<{ type?: string; url?: string }>;
        const pageTargets = (Array.isArray(list) ? list : []).filter(
          (t) => t?.type === 'page' && !String(t?.url || '').startsWith('devtools://'),
        );
        for (const t of pageTargets) {
          const hit = candidates.find((p) => p.url() === String(t.url || ''));
          if (hit) return hit;
        }
      }
    } catch { /* fall back to latest candidate */ }
    return candidates[candidates.length - 1];
  }

  private async ensurePageState(opts?: PwActionTargetOpts): Promise<SlotPageState> {
    const ctx = await this.ensureConnected();
    const { key, slotIndex } = this.stateKey(opts);
    const existing = this.slotPages.get(key);
    if (existing && !existing.page.isClosed() && !this.crashedPages.has(existing.page)) {
      await this.installSecurityRoutes(existing.page);
      return existing;
    }

    const mainPg = this.slotMainPage.get(slotIndex);
    let page: Page;
    if (mainPg && !mainPg.isClosed() && !this.crashedPages.has(mainPg)) {
      const takenByOther = [...this.slotPages.entries()].some(
        ([k, st]) => k !== key && st.page === mainPg && !st.page.isClosed(),
      );
      page = takenByOther ? await this.openExtraPageForSlot(slotIndex) : mainPg;
    } else if (slotIndex === 0) {
      const pages = ctx.pages().filter((p) => !p.isClosed() && !this.crashedPages.has(p));
      const unclaimed = pages.filter((p) => ![...this.slotPages.values()].some((st) => st.page === p));
      if (unclaimed.length > 0) {
        page = await this.resolveForegroundPage(unclaimed);
      } else if (pages.length > 0 && !opts?.agentKey) {
        page = await this.resolveForegroundPage(pages);
      } else {
        page = await this.openExtraPageForSlot(slotIndex);
      }
      if (!this.slotMainPage.has(0)) this.slotMainPage.set(0, page);
    } else {
      page = await this.openExtraPageForSlot(slotIndex);
      if (!this.slotMainPage.has(slotIndex)) this.slotMainPage.set(slotIndex, page);
    }

    await this.installSecurityRoutes(page);
    this.watchPageCloseForSlot(page, slotIndex);
    const st: SlotPageState = {
      page,
      slotIndex,
      refMap: new Map(),
      lastFrames: [],
      windowId: this.slotWindowIds.get(slotIndex),
    };
    this.slotPages.set(key, st);
    return st;
  }

  private async recoverFreshPage(st: SlotPageState): Promise<Page> {
    const deadPage = st.page;
    if (deadPage) {
      this.crashedPages.add(deadPage);
      await deadPage.close().catch(() => {});
    }
    const ctx = await this.ensureConnected();
    const fresh = await this.openExtraPageForSlot(st.slotIndex);
    st.page = fresh;
    st.refMap.clear();
    st.lastFrames = [];
    if (this.slotMainPage.get(st.slotIndex) === deadPage) {
      this.slotMainPage.set(st.slotIndex, fresh);
    }
    await this.installSecurityRoutes(fresh);
    return fresh;
  }

  private async installSecurityRoutes(page: Page): Promise<void> {
    if (this.routedPages.has(page)) return;
    this.routedPages.add(page);
    page.on('crash', () => {
      this.crashedPages.add(page);
    });
    try {
      await page.route('**/*', (route) => {
        const req = route.request();
        const chk = isBlockedBrowserUrl(req.url(), req.resourceType());
        if (chk.blocked) {
          return route.abort('blockedbyclient').catch(() => {});
        }
        return route.continue().catch(() => {});
      });
    } catch {
      this.routedPages.delete(page);
    }
  }

  async snapshot(opts?: { maxChars?: number } & PwActionTargetOpts): Promise<PwSnapshotResult> {
    const st = await this.ensurePageState(opts);
    const page = st.page;
    try {
      const maxChars = Math.max(400, Math.min(Number(opts?.maxChars || 4000), 16_000));
      const title = await page.title().catch(() => '');
      const url = page.url();
      const frames = page.frames().filter((f) => !f.isDetached()).slice(0, MAX_FRAMES);
      st.lastFrames = frames;

      const nextRefMap = new Map<string, AxRefTarget>();
      const allLines: string[] = [];
      const frameUrls: string[] = [];
      let nextRef = 1;

      for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        const fUrl = f.url() || '';
        if (i > 0 && (!fUrl || fUrl === 'about:blank')) continue;
        frameUrls.push(fUrl);
        let rawYaml = '';
        try {
          rawYaml = await f.locator('body').ariaSnapshot({ timeout: i === 0 ? 4500 : 2000 });
        } catch {
          continue;
        }
        if (!rawYaml || !rawYaml.trim()) continue;
        if (i > 0) allLines.push(`\n# [iframe #${i}: ${fUrl.slice(0, 100)}]`);
        const parsed = parseAndAnnotateAriaSnapshot(rawYaml, i, fUrl, nextRef, MAX_REFS);
        nextRef = parsed.nextRef;
        for (const r of parsed.refs) nextRefMap.set(r.ref, r);
        allLines.push(...parsed.lines);
        if (nextRef > MAX_REFS) break;
      }

      st.refMap = nextRefMap;
      const joinedSnapshot = allLines.join('\n').slice(0, MAX_SNAPSHOT_CHARS);
      let bodyText = '';
      try {
        bodyText = (await page.locator('body').innerText({ timeout: 3000 })).replace(/\n{3,}/g, '\n\n').trim().slice(0, maxChars);
      } catch {
        bodyText = '';
      }

      const cookieRefs: Array<{ ref: string; text: string }> = [];
      for (const target of nextRefMap.values()) {
        if ((target.role === 'button' || target.role === 'link') && COOKIE_BTN_RE.test(target.name)) {
          cookieRefs.push({ ref: target.ref, text: target.name.slice(0, 60) });
        }
      }
      const cookieDetected = cookieRefs.length > 0 && (COOKIE_TEXT_RE.test(bodyText) || COOKIE_TEXT_RE.test(joinedSnapshot));

      const openPages = (this.context?.pages() || []).filter((p) => !p.isClosed() && !this.crashedPages.has(p)).slice(0, 12);
      const tabs = await Promise.all(
        openPages.map(async (p, idx) => ({
          index: idx + 1,
          title: (p === page ? title : await p.title().catch(() => '')).slice(0, 120),
          url: p.url(),
          active: p === page,
        })),
      );

      return {
        ok: true,
        title,
        url,
        refCount: nextRefMap.size,
        snapshot: joinedSnapshot,
        text: bodyText,
        cookieBanner: { detected: cookieDetected, refs: cookieRefs.slice(0, 8) },
        tabs,
        untrustedWebContent: true,
      };
    } catch (err) {
      if (this.isCrashError(err)) {
        this.crashedPages.add(page);
      }
      throw err;
    }
  }

  async navigate(rawUrl: string, opts?: PwActionTargetOpts): Promise<PwSnapshotResult> {
    const safeUrl = assertSafeTargetUrl(rawUrl);
    const st = await this.ensurePageState(opts);
    let page = st.page;
    try {
      await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    } catch (err) {
      if (!this.isCrashError(err)) throw err;
      page = await this.recoverFreshPage(st);
      await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    }
    await page.waitForTimeout(1000);
    return this.snapshot(opts);
  }

  private getFrameForTarget(st: SlotPageState, target: AxRefTarget): Frame {
    const fromLast = st.lastFrames[target.frameIndex];
    if (fromLast && !fromLast.isDetached()) return fromLast;
    const page = st.page;
    if (!page || page.isClosed()) throw new Error('PAGE_CLOSED');
    const byUrl = target.frameUrl ? page.frames().find((f) => !f.isDetached() && f.url() === target.frameUrl) : undefined;
    return byUrl || page.mainFrame();
  }

  async click(opts: { ref?: string; text?: string; selector?: string; x?: number; y?: number } & PwActionTargetOpts): Promise<Record<string, unknown>> {
    const st = await this.ensurePageState(opts);
    const page = st.page;
    const ctx = this.context!;
    let clickedText = '';

    const waitPopupMaybe = async (action: () => Promise<void>) => {
      const popupPromise = ctx.waitForEvent('page', { timeout: 1500 }).catch(() => null);
      await action();
      const popup = await popupPromise;
      if (popup && !popup.isClosed()) {
        await this.installSecurityRoutes(popup);
        const popUrl = popup.url();
        const chk = isBlockedBrowserUrl(popUrl, 'document');
        if (!chk.blocked) {
          st.page = popup;
          await popup.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
        } else {
          await popup.close().catch(() => {});
        }
      }
    };

    if (typeof opts.x === 'number' && typeof opts.y === 'number' && Number.isFinite(opts.x) && Number.isFinite(opts.y)) {
      await waitPopupMaybe(() => page.mouse.click(opts.x!, opts.y!));
      clickedText = `(${opts.x}, ${opts.y})`;
    } else if (opts.ref) {
      const cleanRef = String(opts.ref).replace(/^@/, '').trim();
      const target = st.refMap.get(cleanRef);
      if (!target) {
        return {
          ok: false,
          error: 'STALE_OR_UNKNOWN_REF',
          message: `未找到元素引用 ${cleanRef}，请先调用 snapshot 获取最新页面交互树。`,
        };
      }
      if (isPaymentActionName(target.name)) {
        return {
          ok: false,
          error: 'PAYMENT_REQUIRES_HUMAN_TAKEOVER',
          message: '检测到支付/付款提交按钮，请由用户在浏览器中接管操作完成。',
        };
      }
      const frame = this.getFrameForTarget(st, target);
      const roleArg = target.role as Parameters<Frame['getByRole']>[0];
      const locatorExact = target.name
        ? frame.getByRole(roleArg, { name: target.name, exact: true }).nth(target.nth)
        : frame.getByRole(roleArg).nth(target.nth);
      try {
        await waitPopupMaybe(() => locatorExact.click({ timeout: 8000 }));
      } catch {
        const locatorLoose = target.name
          ? frame.getByRole(roleArg, { name: target.name, exact: false }).first()
          : frame.getByRole(roleArg).first();
        await waitPopupMaybe(() => locatorLoose.click({ timeout: 6000 }));
      }
      clickedText = target.name || `${target.role}[${cleanRef}]`;
    } else if (opts.selector) {
      const sel = String(opts.selector).trim();
      const loc = page.locator(sel).first();
      const txt = await loc.innerText({ timeout: 2000 }).catch(() => '');
      if (isPaymentActionName(txt)) {
        return {
          ok: false,
          error: 'PAYMENT_REQUIRES_HUMAN_TAKEOVER',
          message: '检测到支付/付款提交按钮，请由用户在浏览器中接管操作完成。',
        };
      }
      await waitPopupMaybe(() => loc.click({ timeout: 8000 }));
      clickedText = txt.slice(0, 60) || sel;
    } else if (opts.text) {
      const txt = String(opts.text).trim();
      if (isPaymentActionName(txt)) {
        return {
          ok: false,
          error: 'PAYMENT_REQUIRES_HUMAN_TAKEOVER',
          message: '检测到支付/付款提交按钮，请由用户在浏览器中接管操作完成。',
        };
      }
      let clicked = false;
      for (const frame of page.frames().filter((f) => !f.isDetached()).slice(0, MAX_FRAMES)) {
        const btn = frame.getByRole('button', { name: txt }).first();
        if ((await btn.count().catch(() => 0)) > 0 && (await btn.isVisible().catch(() => false))) {
          await waitPopupMaybe(() => btn.click({ timeout: 6000 }));
          clicked = true;
          break;
        }
        const lnk = frame.getByRole('link', { name: txt }).first();
        if ((await lnk.count().catch(() => 0)) > 0 && (await lnk.isVisible().catch(() => false))) {
          await waitPopupMaybe(() => lnk.click({ timeout: 6000 }));
          clicked = true;
          break;
        }
        const anyTxt = frame.getByText(txt).first();
        if ((await anyTxt.count().catch(() => 0)) > 0 && (await anyTxt.isVisible().catch(() => false))) {
          await waitPopupMaybe(() => anyTxt.click({ timeout: 6000 }));
          clicked = true;
          break;
        }
      }
      if (!clicked) return { ok: false, error: 'ELEMENT_NOT_FOUND', message: `未找到可见元素：${txt}` };
      clickedText = txt;
    } else {
      return { ok: false, error: 'MISSING_CLICK_TARGET' };
    }

    try {
      await (st.page || page).waitForTimeout(800);
      const snap = await this.snapshot(opts);
      return { ...snap, clickedText };
    } catch (err) {
      if (this.isCrashError(err)) {
        this.crashedPages.add(page);
      }
      throw err;
    }
  }

  async type(opts: { ref?: string; selector?: string; placeholder?: string; text: string; submit?: boolean } & PwActionTargetOpts): Promise<Record<string, unknown>> {
    const st = await this.ensurePageState(opts);
    const page = st.page;
    const val = String(opts.text ?? '');
    let targetLoc: ReturnType<Page['locator']> | null = null;

    if (opts.ref) {
      const cleanRef = String(opts.ref).replace(/^@/, '').trim();
      const target = st.refMap.get(cleanRef);
      if (!target) {
        return {
          ok: false,
          error: 'STALE_OR_UNKNOWN_REF',
          message: `未找到输入框引用 ${cleanRef}，请先调用 snapshot 获取最新页面交互树。`,
        };
      }
      const frame = this.getFrameForTarget(st, target);
      const roleArg = target.role as Parameters<Frame['getByRole']>[0];
      targetLoc = target.name
        ? frame.getByRole(roleArg, { name: target.name, exact: true }).nth(target.nth)
        : frame.getByRole(roleArg).nth(target.nth);
    } else if (opts.selector) {
      targetLoc = page.locator(String(opts.selector)).first();
    } else if (opts.placeholder) {
      targetLoc = page.getByPlaceholder(String(opts.placeholder)).first();
    } else {
      targetLoc = page.locator('input[type="search"], input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea').first();
    }

    await targetLoc.fill(val, { timeout: 10_000 });
    if (opts.submit) {
      await targetLoc.press('Enter');
      await page.waitForTimeout(900);
    } else {
      await page.waitForTimeout(300);
    }
    return this.snapshot(opts);
  }

  async scroll(opts: { deltaY?: number; direction?: 'up' | 'down' } & PwActionTargetOpts): Promise<Record<string, unknown>> {
    const st = await this.ensurePageState(opts);
    const page = st.page;
    const dy = typeof opts.deltaY === 'number' && Number.isFinite(opts.deltaY)
      ? opts.deltaY
      : (opts.direction === 'up' ? -600 : 600);
    await page.mouse.wheel(0, Math.round(dy));
    await page.waitForTimeout(450);
    return this.snapshot(opts);
  }

  async closeSlot(slotIndexRaw: number, agentKey?: string): Promise<{ closedProfileDir?: string }> {
    const slotIndex = Math.max(0, Math.floor(Number(slotIndexRaw) || 0));
    const key = String(agentKey || '').trim();
    const pagesToClose = new Set<Page>();
    for (const [k, st] of [...this.slotPages.entries()]) {
      if (st.slotIndex === slotIndex && (!key || k === key || k === `slot:${slotIndex}`)) {
        if (st.page && !st.page.isClosed()) pagesToClose.add(st.page);
        this.slotPages.delete(k);
      }
    }
    let closedProfileDir: string | undefined;
    const stillUsed = [...this.slotPages.values()].some((st) => st.slotIndex === slotIndex);
    if (!stillUsed) {
      const profileDir = this.slotProfileDirs.get(slotIndex);
      const isoCtxId = profileDir && profileDir !== 'Default' ? this.slotBrowserContextIds.get(slotIndex) : undefined;
      if (isoCtxId && this.context) {
        for (const p of this.context.pages()) {
          if (p.isClosed()) continue;
          const info = await this.getPageTargetInfo(p);
          if (info?.browserContextId === isoCtxId) {
            pagesToClose.add(p);
          }
        }
      }
      const mainPg = this.slotMainPage.get(slotIndex);
      if (mainPg && !mainPg.isClosed()) pagesToClose.add(mainPg);
      this.slotMainPage.delete(slotIndex);
      this.slotWindowIds.delete(slotIndex);
      this.slotBrowserContextIds.delete(slotIndex);
      this.slotProfileDirs.delete(slotIndex);
      if (profileDir && profileDir !== 'Default') {
        closedProfileDir = profileDir;
      }
    }
    this.closingSlots.add(slotIndex);
    try {
      for (const pg of pagesToClose) {
        await pg.close().catch(() => {});
      }
    } finally {
      this.closingSlots.delete(slotIndex);
    }
    return { closedProfileDir };
  }

  async disconnect(): Promise<void> {
    const b = this.browser;
    this.browser = null;
    this.context = null;
    this.browserCdp = null;
    this.slotPages.clear();
    this.slotWindowIds.clear();
    this.slotMainPage.clear();
    this.slotBrowserContextIds.clear();
    this.slotProfileDirs.clear();
    this.defaultBrowserContextId = '';
    if (b) {
      await b.close().catch(() => {});
    }
  }
}
