// background.js — MV3 service worker for the UserBrowser extension.
//
// Responsibilities:
//   * Keep one WebSocket connection to the local bridge (default
//     ws://127.0.0.1:8798/ws) and reconnect with backoff.
//   * Execute bridge commands (tabs/open/navigate/read/click/type/scroll/
//     screenshot) on the user's own tabs.
//   * Own the control flag ('ai' | 'user'). A fresh browser session starts in
//     'user' (safe default). ONLY the side panel (a real user gesture) may set
//     'ai'; the overlay 「AI 控制中 · 点此接管」 or the side panel may set
//     'user'. No bridge command can change the control flag, so the AI cannot
//     take control by itself.
//
// Implementation choices (see DESIGN.md):
//   * DOM reads/clicks/typing/scrolling use chrome.scripting.executeScript
//     with self-contained page functions (no injected JS strings).
//   * Screenshots, by:'point' clicks and the accessibility tree use
//     chrome.debugger (CDP); screenshots fall back to captureVisibleTab.
//   * Logged-in state (cookies, localStorage) is never read or exported here.
//     No chrome.cookies permission is requested.

const EXTENSION_VERSION = '0.1.0';
const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:8798/ws';
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 10000;
const HEARTBEAT_MS = 20000;
const NAV_WAIT_MS = 8000;

// ---------------------------------------------------------------------------
// State (in-memory; survives only while the service worker is alive)
// ---------------------------------------------------------------------------

const state = {
  control: 'user',
  bridgeUrl: DEFAULT_BRIDGE_URL,
  token: '',
  ws: null,
  wsState: 'disconnected', // 'disconnected' | 'connecting' | 'open'
  reconnectDelay: RECONNECT_MIN_MS,
  reconnectTimer: null,
  heartbeatTimer: null,
  loaded: false,
};
let pushTimer = null;
const attachedDebuggers = new Set();

async function loadState() {
  try {
    const local = await chrome.storage.local.get(['bridgeUrl', 'token']);
    state.bridgeUrl = normalizeBridgeUrl(local.bridgeUrl) || DEFAULT_BRIDGE_URL;
    state.token = typeof local.token === 'string' ? local.token : '';
  } catch {
    state.bridgeUrl = DEFAULT_BRIDGE_URL;
    state.token = '';
  }
  try {
    const session = await chrome.storage.session.get(['control']);
    // 'ai' is only trusted from session storage (cleared when the browser
    // closes); anything else falls back to the safe default 'user'.
    state.control = session.control === 'ai' ? 'ai' : 'user';
  } catch {
    state.control = 'user';
  }
  state.loaded = true;
}

const readyPromise = loadState();
async function ensure() {
  if (!state.loaded) await readyPromise;
}

// ---------------------------------------------------------------------------
// Small helpers / errors
// ---------------------------------------------------------------------------

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  throw new ToolError(code, message);
}

function normalizeError(error) {
  if (error instanceof ToolError) return { code: error.code, message: String(error.message).slice(0, 1000) };
  const message = error && error.message ? String(error.message) : String(error);
  return { code: 'EXTENSION_ERROR', message: message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 1000) };
}

function isWebUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

function sanitizeUrlArg(raw) {
  if (typeof raw !== 'string' || !raw.trim()) fail('INVALID_ARGUMENT', 'url 必须是非空字符串');
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    fail('INVALID_ARGUMENT', 'url 不是合法的绝对 URL（需要 http:// 或 https://）');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail('NAVIGATION_BLOCKED', `仅允许 http/https 地址，已拒绝 ${parsed.protocol} 协议`);
  }
  return parsed.href;
}

// User-initiated actions from the side panel may access private pages too
// (it is the user's own browser); this is a convenience normalizer only.
function normalizeUserUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let s = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.href;
  } catch {
    return '';
  }
}

function normalizeBridgeUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let s = raw.trim();
  if (/^http:\/\//i.test(s)) s = `ws://${s.slice(7)}`;
  else if (/^https:\/\//i.test(s)) s = `wss://${s.slice(8)}`;
  if (!/^wss?:\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    if (u.pathname === '/' || u.pathname === '') u.pathname = '/ws';
    return u.toString();
  } catch {
    return '';
  }
}

function flattenWhitespace(value) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

async function resolveTab(args) {
  if (args && Number.isInteger(args.tabId)) {
    try {
      return await chrome.tabs.get(args.tabId);
    } catch {
      fail('TAB_NOT_FOUND', `找不到标签页 ${args.tabId}（可能已关闭）`);
    }
  }
  const tab = await getActiveTab();
  if (!tab || tab.id === undefined) fail('NO_TAB', '当前没有活动标签页');
  return tab;
}

function assertWebTab(tab) {
  if (!tab || tab.id === undefined) fail('NO_TAB', '没有可用的标签页');
  const url = tab.url || tab.pendingUrl || '';
  if (!isWebUrl(url)) {
    fail('PAGE_NOT_ACCESSIBLE', '当前标签页不是 http/https 网页（浏览器内部页面、扩展页、PDF 阅读器等不允许内容脚本操作）');
  }
  return tab.id;
}

async function collectActiveInfo() {
  try {
    const tab = await getActiveTab();
    let tabsCount = 0;
    try {
      tabsCount = (await chrome.tabs.query({})).length;
    } catch {
      tabsCount = 0;
    }
    return {
      activeTab: tab && tab.id !== undefined
        ? { id: tab.id, url: String(tab.url || ''), title: String(tab.title || '') }
        : null,
      tabsCount,
    };
  } catch {
    return { activeTab: null, tabsCount: 0 };
  }
}

// ---------------------------------------------------------------------------
// Bridge connection (WebSocket + reconnect + heartbeat)
// ---------------------------------------------------------------------------

function sendBridgeMessage(obj) {
  const ws = state.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function buildBridgeWsUrl() {
  const u = new URL(state.bridgeUrl);
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new Error('bridge 地址必须是 ws:// 或 wss://');
  if (state.token) u.searchParams.set('token', state.token);
  return u.toString();
}

function scheduleReconnect() {
  if (state.reconnectTimer) return;
  const delay = state.reconnectDelay;
  state.reconnectDelay = Math.min(RECONNECT_MAX_MS, state.reconnectDelay * 2);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    ensure().then(() => connect()).catch(() => {});
  }, delay);
}

function startHeartbeat() {
  stopHeartbeat();
  state.heartbeatTimer = setInterval(() => {
    // Extension-level heartbeat (bridge replies heartbeat-ack) plus the
    // bridge's own ping keeps the WebSocket active, which in Chrome 116+
    // extends the MV3 service worker lifetime.
    sendBridgeMessage({ type: 'heartbeat' });
  }, HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (state.heartbeatTimer) {
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }
}

function connect() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  let url;
  try {
    url = buildBridgeWsUrl();
  } catch {
    state.wsState = 'disconnected';
    scheduleReconnect();
    return;
  }
  state.wsState = 'connecting';
  let ws;
  try {
    ws = new WebSocket(url);
  } catch {
    state.wsState = 'disconnected';
    scheduleReconnect();
    return;
  }
  state.ws = ws;

  ws.onopen = () => {
    if (state.ws !== ws) return;
    state.wsState = 'open';
    state.reconnectDelay = RECONNECT_MIN_MS;
    startHeartbeat();
    sendHello().catch(() => {});
  };
  ws.onmessage = (event) => {
    if (state.ws !== ws) return;
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    handleBridgeMessage(ws, message).catch((error) => {
      console.warn('[userbrowser] bridge message failed', error && error.message ? error.message : error);
    });
  };
  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.ws = null;
    state.wsState = 'disconnected';
    stopHeartbeat();
    scheduleReconnect();
  };
  ws.onerror = () => {
    // onclose follows; nothing else to do here.
    try { ws.close(); } catch { /* ignore */ }
  };
}

async function reconnectNow() {
  await ensure();
  const old = state.ws;
  state.ws = null;
  if (old) {
    old.onclose = null;
    try { old.close(); } catch { /* ignore */ }
  }
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  state.reconnectDelay = RECONNECT_MIN_MS;
  state.wsState = 'disconnected';
  stopHeartbeat();
  connect();
}

async function sendHello() {
  const info = await collectActiveInfo();
  sendBridgeMessage({
    type: 'hello',
    name: 'userbrowser-extension',
    version: EXTENSION_VERSION,
    control: state.control,
    activeTab: info.activeTab,
    tabsCount: info.tabsCount,
  });
}

function schedulePushState() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    pushState().catch(() => {});
  }, 120);
}

async function pushState() {
  await ensure();
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const info = await collectActiveInfo();
  sendBridgeMessage({
    type: 'state',
    control: state.control,
    activeTab: info.activeTab,
    tabsCount: info.tabsCount,
  });
}

async function handleBridgeMessage(ws, message) {
  if (!isPlainObject(message) || typeof message.type !== 'string') return;
  switch (message.type) {
    case 'ping':
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong' }));
      return;
    case 'hello-ack':
    case 'heartbeat-ack':
      return;
    case 'command': {
      if (typeof message.id !== 'string' || typeof message.tool !== 'string') return;
      // Defence in depth: the bridge already blocks commands while
      // control !== 'ai', but never trust the transport — check again here.
      if (state.control !== 'ai') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'result',
            id: message.id,
            ok: false,
            error: { code: 'USER_CONTROLLING', message: '用户正在操作浏览器（control=user），AI 操作被拒绝' },
          }));
        }
        return;
      }
      let outcome;
      try {
        const data = await executeCommand(message.tool, isPlainObject(message.args) ? message.args : {});
        outcome = { ok: true, data: data || {} };
      } catch (error) {
        outcome = { ok: false, error: normalizeError(error) };
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'result', id: message.id, ...outcome }));
      }
      return;
    }
    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// Control handoff
// ---------------------------------------------------------------------------

function sendBridgeControl() {
  sendBridgeMessage({ type: 'control', control: state.control });
}

async function setControl(next, source) {
  await ensure();
  if (next !== 'ai' && next !== 'user') return false;
  const changed = state.control !== next;
  if (changed) {
    state.control = next;
    try {
      await chrome.storage.session.set({ control: next });
    } catch {
      // Session storage unavailable: the in-memory flag still applies.
    }
  }
  if (next === 'user') {
    // Handing control back: detach every debugger and remove the overlay.
    await detachAllDebuggers();
  }
  await broadcastOverlay();
  sendBridgeControl();
  schedulePushState();
  if (changed) console.log(`[userbrowser] control -> ${next} (by ${source || 'unknown'})`);
  return true;
}

async function broadcastOverlay() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }
  const targets = tabs
    .filter((t) => Number.isInteger(t.id) && isWebUrl(t.url || ''))
    .slice(0, 100);
  await Promise.allSettled(targets.map((t) => chrome.tabs.sendMessage(t.id, {
    type: 'userbrowser-control',
    control: state.control,
  })));
}

async function setOverlayPassThrough(tabId, on) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'userbrowser-overlay-pass-through', on: !!on });
  } catch {
    // No content script on this tab (non-http page); nothing to pass through.
  }
}

// ---------------------------------------------------------------------------
// chrome.debugger helpers (screenshots, point clicks, accessibility tree)
// ---------------------------------------------------------------------------

async function ensureDebugger(tabId) {
  if (attachedDebuggers.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attachedDebuggers.add(tabId);
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error);
    if (/already attached/i.test(message)) {
      attachedDebuggers.add(tabId);
      return;
    }
    fail('DEBUGGER_UNAVAILABLE', `无法附加调试器到标签页 ${tabId}：${message}（可能有 DevTools 或其他调试扩展占用）`);
  }
}

async function detachDebugger(tabId) {
  if (!attachedDebuggers.has(tabId)) return;
  attachedDebuggers.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Tab already gone or debugger already detached.
  }
}

async function detachAllDebuggers() {
  const ids = [...attachedDebuggers];
  attachedDebuggers.clear();
  await Promise.allSettled(ids.map((tabId) => chrome.debugger.detach({ tabId })));
}

chrome.debugger.onDetach.addListener((source) => {
  if (source && Number.isInteger(source.tabId)) attachedDebuggers.delete(source.tabId);
});

// ---------------------------------------------------------------------------
// Page functions injected with chrome.scripting.executeScript.
// IMPORTANT: these are serialized and run in the page, so they must not
// reference anything outside their own body.
// ---------------------------------------------------------------------------

function pageRead(mode, selector, maxChars) {
  const out = { url: location.href, title: document.title || '', found: true, content: '', totalChars: 0, truncated: false };
  let raw = '';
  if (selector) {
    let el;
    try {
      el = document.querySelector(selector);
    } catch {
      return { ...out, found: false, error: 'INVALID_SELECTOR' };
    }
    if (!el) return { ...out, found: false, error: 'NOT_FOUND' };
    raw = mode === 'dom' ? el.outerHTML : (el.innerText || el.textContent || '');
  } else {
    raw = mode === 'dom'
      ? (document.documentElement ? document.documentElement.outerHTML : '')
      : (document.body ? document.body.innerText : '');
  }
  raw = raw || '';
  out.totalChars = raw.length;
  if (raw.length > maxChars) {
    out.content = raw.slice(0, maxChars);
    out.truncated = true;
  } else {
    out.content = raw;
  }
  return out;
}

function pageClick(by, needle, nth) {
  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const style = window.getComputedStyle(el);
    return !style || (style.visibility !== 'hidden' && style.display !== 'none');
  };
  const describe = (el) => ({
    tag: el.tagName ? el.tagName.toLowerCase() : '',
    text: clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '').slice(0, 80),
  });

  if (by === 'selector') {
    let el;
    try {
      el = document.querySelector(needle);
    } catch {
      return { ok: false, reason: 'INVALID_SELECTOR' };
    }
    if (!el) return { ok: false, reason: 'NOT_FOUND', message: `没有匹配到选择器：${needle}` };
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch { /* ignore */ }
    el.click();
    return { ok: true, matched: 1, ...describe(el) };
  }

  const want = clean(needle);
  if (!want) return { ok: false, reason: 'NOT_FOUND', message: 'text 不能为空' };
  const nodes = Array.from(document.querySelectorAll(
    'a, button, [role="button"], [role="link"], [role="menuitem"], input[type="submit"], input[type="button"], input[type="reset"], summary, label, [onclick], [tabindex]',
  ));
  const scored = [];
  for (const el of nodes) {
    if (el.disabled) continue;
    if (!visible(el)) continue;
    const text = clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '');
    if (!text) continue;
    let score = 0;
    if (text === want) score = 3;
    else if (text.toLowerCase() === want.toLowerCase()) score = 2;
    else if (text.includes(want)) score = 1;
    else continue;
    scored.push({ el, score });
  }
  if (scored.length === 0) {
    return { ok: false, reason: 'NOT_FOUND', message: `没有找到文字为「${want.slice(0, 80)}」的可点击元素` };
  }
  scored.sort((a, b) => b.score - a.score);
  const pick = scored[Math.min(nth, scored.length - 1)];
  try { pick.el.scrollIntoView({ block: 'center', inline: 'center' }); } catch { /* ignore */ }
  pick.el.click();
  return { ok: true, matched: scored.length, ...describe(pick.el) };
}

function pageType(text, selector, clear) {
  let el;
  if (selector) {
    try {
      el = document.querySelector(selector);
    } catch {
      return { ok: false, reason: 'INVALID_SELECTOR' };
    }
    if (!el) return { ok: false, reason: 'NOT_FOUND' };
  } else {
    el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) {
      return { ok: false, reason: 'NOT_FOUND', message: '当前焦点不在可输入元素上；请先点击输入框或传 selector' };
    }
  }
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  const isInput = tag === 'input';
  const isTextarea = tag === 'textarea';
  const editable = el.isContentEditable === true;
  if (!isInput && !isTextarea && !editable) return { ok: false, reason: 'NOT_EDITABLE', tag };
  try { el.focus(); } catch { /* ignore */ }
  try {
    if (isInput || isTextarea) {
      const proto = isInput ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      const setter = descriptor && descriptor.set;
      const next = clear ? text : `${el.value || ''}${text}`;
      if (setter) setter.call(el, next);
      else el.value = next;
    } else if (clear) {
      el.textContent = text;
    } else {
      el.textContent = `${el.textContent || ''}${text}`;
    }
  } catch {
    return { ok: false, reason: 'NOT_EDITABLE', tag };
  }
  try {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } catch { /* ignore */ }
  return { ok: true, tag };
}

function pageScroll(dx, dy, selector) {
  const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  if (selector) {
    let el;
    try {
      el = document.querySelector(selector);
    } catch {
      return { ok: false, reason: 'INVALID_SELECTOR' };
    }
    if (!el) return { ok: false, reason: 'NOT_FOUND' };
    try {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    } catch {
      el.scrollIntoView();
    }
    return { ok: true, x: Math.round(window.scrollX), y: Math.round(window.scrollY), maxY, atBottom: window.scrollY >= maxY - 2 };
  }
  try {
    window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
  } catch {
    window.scrollBy(dx, dy);
  }
  return {
    ok: true,
    x: Math.round(window.scrollX),
    y: Math.round(window.scrollY),
    maxY,
    atBottom: window.scrollY >= maxY - 2,
  };
}

// ---------------------------------------------------------------------------
// Command execution
// ---------------------------------------------------------------------------

function navigateAndWait(tabId, url) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = async (timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      try {
        const tab = await chrome.tabs.get(tabId);
        resolve({ ...tab, timedOut });
      } catch {
        resolve({ id: tabId, url, title: '', status: 'unknown', timedOut });
      }
    };
    const onUpdated = (id, changeInfo) => {
      if (id === tabId && changeInfo && changeInfo.status === 'complete') finish(false);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    timer = setTimeout(() => finish(true), NAV_WAIT_MS);
    chrome.tabs.update(tabId, { url }).catch((error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(error);
    });
  });
}

async function executeCommand(tool, args) {
  await ensure();
  // Re-check control right before doing anything (the user may have taken
  // over while the command was in flight).
  if (state.control !== 'ai') fail('USER_CONTROLLING', '当前由用户控制（control=user），AI 操作被拒绝');

  switch (tool) {
    case 'tabs': {
      const tabs = await chrome.tabs.query({});
      const active = await getActiveTab();
      return {
        tabs: tabs.slice(0, 100).map((t) => ({
          id: t.id,
          title: String(t.title || '').slice(0, 300),
          url: String(t.url || '').slice(0, 2048),
          active: t.active === true,
          windowId: t.windowId,
          pinned: t.pinned === true,
        })),
        activeTabId: active && active.id !== undefined ? active.id : null,
        total: tabs.length,
      };
    }

    case 'open': {
      const url = sanitizeUrlArg(args.url);
      const active = args.active !== false;
      const tab = await chrome.tabs.create({ url, active });
      return {
        tab: {
          id: tab.id,
          url: tab.url || url,
          title: tab.title || '',
          status: tab.status || 'loading',
        },
      };
    }

    case 'navigate': {
      const url = sanitizeUrlArg(args.url);
      const tab = await resolveTab(args);
      if (tab.id === undefined) fail('NO_TAB', '没有可用的标签页');
      let loaded;
      try {
        loaded = await navigateAndWait(tab.id, url);
      } catch (error) {
        fail('NAVIGATION_FAILED', `导航失败：${error && error.message ? error.message : error}`);
      }
      return {
        tab: {
          id: tab.id,
          url: String(loaded.url || url),
          title: String(loaded.title || ''),
          status: String(loaded.status || 'unknown'),
        },
        timedOut: loaded.timedOut === true,
      };
    }

    case 'read': {
      const tab = await resolveTab(args);
      const tabId = assertWebTab(tab);
      const mode = args.mode === 'dom' || args.mode === 'ax' ? args.mode : 'text';
      const maxChars = clampInt(args.maxChars, 8000, 200, 50000);
      const selector = typeof args.selector === 'string' ? args.selector : '';

      if (mode === 'text' || mode === 'dom') {
        let results;
        try {
          results = await chrome.scripting.executeScript({
            target: { tabId },
            func: pageRead,
            args: [mode, selector, maxChars],
          });
        } catch (error) {
          fail('PAGE_NOT_ACCESSIBLE', `无法读取该标签页：${error && error.message ? error.message : error}`);
        }
        const r = results && results[0] && results[0].result;
        if (!r) fail('ACTION_FAILED', '读取脚本没有返回结果');
        if (r.found === false) {
          if (r.error === 'INVALID_SELECTOR') fail('INVALID_ARGUMENT', `选择器语法非法：${selector}`);
          fail('ELEMENT_NOT_FOUND', `没有匹配到元素：${selector}（先用 userbrowser_read mode="text" 查看页面再换选择器）`);
        }
        return {
          mode,
          url: r.url || tab.url || '',
          title: r.title || '',
          content: r.content || '',
          totalChars: r.totalChars || 0,
          truncated: r.truncated === true,
        };
      }

      // mode === 'ax' — needs the debugger Accessibility domain.
      let tree;
      try {
        await ensureDebugger(tabId);
        await chrome.debugger.sendCommand({ tabId }, 'Accessibility.enable', {});
        tree = await chrome.debugger.sendCommand({ tabId }, 'Accessibility.getFullAXTree', {});
      } catch (error) {
        if (error instanceof ToolError) throw error;
        fail('AX_UNAVAILABLE', `无法读取无障碍树：${error && error.message ? error.message : error}`);
      }
      const nodes = Array.isArray(tree && tree.nodes) ? tree.nodes : [];
      const lines = [];
      let used = 0;
      let total = 0;
      let truncated = false;
      for (const node of nodes) {
        if (!node || node.ignored) continue;
        const role = node.role && node.role.value !== undefined ? String(node.role.value) : '';
        const name = node.name && node.name.value !== undefined ? String(node.name.value) : '';
        const value = node.value && node.value.value !== undefined ? String(node.value.value) : '';
        if (!role && !name && !value) continue;
        const line = flattenWhitespace(`[${role || 'node'}] ${name}${value ? ` = ${value}` : ''}`);
        if (!line) continue;
        total += line.length + 1;
        if (!truncated && used + line.length + 1 <= maxChars) {
          lines.push(line);
          used += line.length + 1;
        } else {
          truncated = true;
        }
      }
      const content = lines.join('\n');
      return {
        mode: 'ax',
        url: tab.url || '',
        title: tab.title || '',
        content,
        totalChars: Math.max(total, content.length),
        truncated: truncated || total > content.length,
      };
    }

    case 'click': {
      const tab = await resolveTab(args);
      const tabId = assertWebTab(tab);
      const by = args.by;

      if (by === 'point') {
        const x = Number(args.x);
        const y = Number(args.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
          fail('INVALID_ARGUMENT', 'by="point" 需要非负的 x/y');
        }
        await ensureDebugger(tabId);
        // Let CDP mouse events reach the page underneath the AI overlay.
        await setOverlayPassThrough(tabId, true);
        try {
          await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
          await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
            type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1,
          });
          await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0,
          });
        } catch (error) {
          if (error instanceof ToolError) throw error;
          fail('ACTION_FAILED', `按坐标点击失败：${error && error.message ? error.message : error}`);
        } finally {
          await setOverlayPassThrough(tabId, false);
        }
        return { clicked: true, target: { by: 'point', x, y } };
      }

      if (by === 'text' || by === 'selector') {
        const needle = by === 'text' ? String(args.text || '') : String(args.selector || '');
        if (!needle) fail('INVALID_ARGUMENT', by === 'text' ? 'by="text" 需要非空 text' : 'by="selector" 需要非空 selector');
        const nth = Number.isInteger(args.nth) ? args.nth : 0;
        let results;
        try {
          results = await chrome.scripting.executeScript({
            target: { tabId },
            func: pageClick,
            args: [by, needle, nth],
          });
        } catch (error) {
          fail('PAGE_NOT_ACCESSIBLE', `无法在该标签页点击：${error && error.message ? error.message : error}`);
        }
        const r = results && results[0] && results[0].result;
        if (!r) fail('ACTION_FAILED', '点击脚本没有返回结果');
        if (!r.ok) {
          if (r.reason === 'INVALID_SELECTOR') fail('INVALID_ARGUMENT', `选择器语法非法：${needle}`);
          if (r.reason === 'NOT_FOUND') fail('ELEMENT_NOT_FOUND', r.message || '没有找到匹配的元素');
          fail('ACTION_FAILED', r.message || '点击失败');
        }
        return {
          clicked: true,
          target: {
            by,
            matched: Number.isInteger(r.matched) ? r.matched : 1,
            tag: r.tag || '',
            text: r.text || '',
            selector: by === 'selector' ? needle : undefined,
          },
        };
      }
      fail('INVALID_ARGUMENT', 'by 只能是 text、selector 或 point');
    }

    case 'type': {
      const tab = await resolveTab(args);
      const tabId = assertWebTab(tab);
      if (typeof args.text !== 'string' || !args.text.length) fail('INVALID_ARGUMENT', 'text 必须是非空字符串');
      if (args.text.length > 5000) fail('INVALID_ARGUMENT', 'text 过长（最多 5000 字符）');
      const selector = typeof args.selector === 'string' ? args.selector : '';
      const clear = args.clear !== false;
      let results;
      try {
        results = await chrome.scripting.executeScript({
          target: { tabId },
          func: pageType,
          args: [args.text, selector, clear],
        });
      } catch (error) {
        fail('PAGE_NOT_ACCESSIBLE', `无法在该标签页输入：${error && error.message ? error.message : error}`);
      }
      const r = results && results[0] && results[0].result;
      if (!r || !r.ok) {
        if (r && r.reason === 'INVALID_SELECTOR') fail('INVALID_ARGUMENT', `选择器语法非法：${selector}`);
        if (r && r.reason === 'NOT_FOUND') {
          fail('ELEMENT_NOT_FOUND', selector ? `没有匹配到输入框：${selector}` : '当前焦点不在可输入元素上；请先点击输入框或传 selector');
        }
        if (r && r.reason === 'NOT_EDITABLE') fail('ACTION_FAILED', '目标元素不是可输入元素（input/textarea/contenteditable）');
        fail('ACTION_FAILED', (r && r.message) || '输入失败');
      }
      // Never echo the typed text back in the result.
      return { typed: true, chars: args.text.length, target: { tag: r.tag || '' } };
    }

    case 'scroll': {
      const tab = await resolveTab(args);
      const tabId = assertWebTab(tab);
      const deltaX = Number.isInteger(args.deltaX) ? args.deltaX : 0;
      const selector = typeof args.selector === 'string' ? args.selector : '';
      const deltaY = Number.isInteger(args.deltaY) ? args.deltaY : (selector ? 0 : 600);
      let results;
      try {
        results = await chrome.scripting.executeScript({
          target: { tabId },
          func: pageScroll,
          args: [deltaX, deltaY, selector],
        });
      } catch (error) {
        fail('PAGE_NOT_ACCESSIBLE', `无法在该标签页滚动：${error && error.message ? error.message : error}`);
      }
      const r = results && results[0] && results[0].result;
      if (!r || !r.ok) {
        if (r && r.reason === 'INVALID_SELECTOR') fail('INVALID_ARGUMENT', `选择器语法非法：${selector}`);
        if (r && r.reason === 'NOT_FOUND') fail('ELEMENT_NOT_FOUND', `没有匹配到元素：${selector}`);
        fail('ACTION_FAILED', (r && r.message) || '滚动失败');
      }
      return { scrolled: true, x: r.x, y: r.y, maxY: r.maxY, atBottom: r.atBottom === true };
    }

    case 'screenshot': {
      const tab = await resolveTab(args);
      const tabId = tab.id;
      if (tabId === undefined) fail('NO_TAB', '没有可用的标签页');
      const format = args.format === 'png' ? 'png' : 'jpeg';
      const quality = format === 'jpeg' ? clampInt(args.quality, 70, 1, 100) : undefined;
      let shot;
      try {
        await ensureDebugger(tabId);
        const params = { format, fromSurface: true, captureBeyondViewport: false };
        if (format === 'jpeg') params.quality = quality;
        shot = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', params);
      } catch (error) {
        // Fallback: captureVisibleTab works for the active tab in a window.
        try {
          if (tab.active && tab.windowId !== undefined) {
            const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, format === 'png' ? { format: 'png' } : { format: 'jpeg', quality });
            const comma = dataUrl.indexOf(',');
            if (comma > 0) {
              return {
                format,
                mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
                base64: dataUrl.slice(comma + 1),
                tabId,
              };
            }
          }
        } catch {
          // fall through to the error below
        }
        if (error instanceof ToolError && error.code !== 'DEBUGGER_UNAVAILABLE') throw error;
        fail('SCREENSHOT_FAILED', `截图失败（chrome.debugger 可能被 DevTools 或其他扩展占用）：${error && error.message ? error.message : error}`);
      }
      if (!shot || typeof shot.data !== 'string' || !shot.data) fail('SCREENSHOT_FAILED', 'chrome.debugger 没有返回截图数据');
      return {
        format,
        mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
        base64: shot.data,
        tabId,
      };
    }

    default:
      fail('INVALID_ARGUMENT', `未知工具：${tool}`);
  }
}

// ---------------------------------------------------------------------------
// Messages from the side panel (user gestures) and content scripts
// ---------------------------------------------------------------------------

function isExtensionPage(sender) {
  return Boolean(sender)
    && !sender.tab
    && typeof sender.url === 'string'
    && sender.url.startsWith('chrome-extension://');
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    await ensure();
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
      return { ok: false, error: 'invalid message' };
    }
    if (sender && sender.id !== undefined && sender.id !== chrome.runtime.id) {
      return { ok: false, error: 'unknown sender' };
    }
    switch (message.type) {
      case 'get-state': {
        const info = message.forSidePanel ? await collectActiveInfo() : null;
        return {
          ok: true,
          control: state.control,
          connected: state.wsState === 'open' && Boolean(state.ws) && state.ws.readyState === WebSocket.OPEN,
          bridgeUrl: state.bridgeUrl,
          hasToken: Boolean(state.token),
          extensionVersion: EXTENSION_VERSION,
          ...(info || {}),
        };
      }
      case 'set-control': {
        // Only extension pages (side panel) may hand control to the AI.
        if (!isExtensionPage(sender)) return { ok: false, error: '只有侧边栏可以切换控制权' };
        if (message.control !== 'ai' && message.control !== 'user') return { ok: false, error: 'control 只能是 ai 或 user' };
        await setControl(message.control, 'sidepanel');
        return { ok: true, control: state.control };
      }
      case 'user-takeover': {
        // Side panel button or the overlay click in a tab.
        await setControl('user', sender.tab ? 'overlay' : 'sidepanel');
        return { ok: true, control: state.control };
      }
      case 'save-bridge-config': {
        if (!isExtensionPage(sender)) return { ok: false, error: '只有侧边栏可以修改 bridge 配置' };
        const url = normalizeBridgeUrl(message.bridgeUrl);
        if (!url) return { ok: false, error: 'bridge 地址必须是 ws://127.0.0.1:端口/ws 形式' };
        state.bridgeUrl = url;
        state.token = typeof message.token === 'string' ? message.token.trim() : '';
        await chrome.storage.local.set({ bridgeUrl: state.bridgeUrl, token: state.token });
        reconnectNow().catch(() => {});
        return { ok: true, bridgeUrl: state.bridgeUrl };
      }
      case 'reconnect': {
        if (!isExtensionPage(sender)) return { ok: false, error: '只有侧边栏可以重连' };
        reconnectNow().catch(() => {});
        return { ok: true };
      }
      case 'open-tab': {
        if (!isExtensionPage(sender)) return { ok: false, error: '只有侧边栏可以打开标签页' };
        const url = normalizeUserUrl(message.url);
        if (!url) return { ok: false, error: '地址必须是 http/https 链接' };
        const tab = await chrome.tabs.create({ url, active: true });
        return { ok: true, tabId: tab.id };
      }
      case 'navigate-current': {
        if (!isExtensionPage(sender)) return { ok: false, error: '只有侧边栏可以操作标签页' };
        const url = normalizeUserUrl(message.url);
        if (!url) return { ok: false, error: '地址必须是 http/https 链接' };
        const tab = await getActiveTab();
        if (!tab || tab.id === undefined) return { ok: false, error: '没有活动标签页' };
        await chrome.tabs.update(tab.id, { url });
        return { ok: true, tabId: tab.id };
      }
      case 'close-current': {
        if (!isExtensionPage(sender)) return { ok: false, error: '只有侧边栏可以关闭标签页' };
        const tab = await getActiveTab();
        if (!tab || tab.id === undefined) return { ok: false, error: '没有活动标签页' };
        await chrome.tabs.remove(tab.id);
        return { ok: true };
      }
      default:
        return { ok: false, error: 'unknown message type' };
    }
  })().then((result) => sendResponse(result)).catch((error) => sendResponse({ ok: false, error: normalizeError(error).message }));
  return true; // keep the channel open for the async response
});

// ---------------------------------------------------------------------------
// Tab / lifecycle events -> keep bridge status fresh
// ---------------------------------------------------------------------------

chrome.tabs.onActivated.addListener(() => {
  schedulePushState();
});

chrome.tabs.onCreated.addListener(() => {
  schedulePushState();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedDebuggers.delete(tabId);
  schedulePushState();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tab) return;
  if (changeInfo && changeInfo.status === 'complete' && state.control === 'ai' && isWebUrl(tab.url || '')) {
    // The content script asks for state on load, but sending again here
    // covers pages whose content script loaded before the worker was ready.
    ensure().then(() => {
      if (state.control === 'ai') {
        chrome.tabs.sendMessage(tabId, { type: 'userbrowser-control', control: 'ai' }).catch(() => {});
      }
    }).catch(() => {});
  }
  if (tab.active && changeInfo && (changeInfo.url || changeInfo.title || changeInfo.status === 'complete')) {
    schedulePushState();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  ensure().then(() => {
    connect();
    broadcastOverlay().catch(() => {});
  }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensure().then(() => {
    connect();
    broadcastOverlay().catch(() => {});
  }).catch(() => {});
});

chrome.action.onClicked.addListener((tab) => {
  if (tab && tab.windowId !== undefined) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
});

// Keep the side panel opener working even before onInstalled fires again.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Boot whenever the service worker (re)starts.
ensure().then(() => {
  connect();
  broadcastOverlay().catch(() => {});
}).catch(() => {});
