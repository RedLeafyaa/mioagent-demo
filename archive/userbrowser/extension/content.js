// content.js — runs in every http(s) page (all_frames:false, document_idle).
//
// Two jobs:
//   1. While the AI has control (control === 'ai'), cover the page with a
//      full-viewport overlay 「AI 控制中 · 点此接管」 so the user cannot click
//      the page and so any user click hands control back to the user. Keyboard
//      input is blocked in the capture phase.
//   2. When the user clicks the overlay, ask the background service worker to
//      hand control back (type: 'user-takeover'). This script can NEVER grant
//      AI control; only the side panel can do that.
//
// Notes / limitations (prototype):
//   * The overlay lives in the page DOM. A hostile page could remove or hide
//     it; the side panel takeover button still works. Hardening would use a
//     closed shadow root / browser-level overlay.
//   * Browser chrome (address bar, DevTools, other extensions) is not blocked.
//   * Background temporarily disables overlay pointer events for by:'point'
//     clicks so CDP mouse events reach the page underneath.

(() => {
  const OVERLAY_ID = '__userbrowser_ai_overlay__';
  const KEY_EVENTS = ['keydown', 'keypress', 'keyup'];
  let control = 'user';
  let keysBlocked = false;

  function onKeyEvent(event) {
    if (control !== 'ai') return;
    // Never let the page see keyboard input while the AI is driving.
    event.stopImmediatePropagation();
    event.preventDefault();
  }

  function setKeyBlocking(on) {
    if (on === keysBlocked) return;
    keysBlocked = on;
    for (const type of KEY_EVENTS) {
      if (on) window.addEventListener(type, onKeyEvent, true);
      else window.removeEventListener(type, onKeyEvent, true);
    }
  }

  function ensureOverlay() {
    let el = document.getElementById(OVERLAY_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = OVERLAY_ID;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', 'AI 控制中，点此接管');
    // Inline styles so the page's CSS cannot easily hide the overlay.
    el.style.cssText = [
      'all:initial',
      'position:fixed',
      'inset:0',
      'z-index:2147483647',
      'display:none',
      'align-items:flex-start',
      'justify-content:center',
      'background:rgba(15,23,42,0.03)',
      'cursor:pointer',
      'pointer-events:auto',
      'user-select:none',
      '-webkit-user-select:none',
    ].join(';');
    const badge = document.createElement('span');
    badge.textContent = 'AI 控制中 · 点此接管';
    badge.style.cssText = 'margin-top:10px;padding:6px 14px;border-radius:999px;background:rgba(17,24,39,0.9);color:#fff;font:600 13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 2px 10px rgba(0,0,0,0.25);pointer-events:none;';
    el.appendChild(badge);
    el.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      try {
        chrome.runtime.sendMessage({ type: 'user-takeover' });
      } catch {
        // Extension context invalidated (e.g. extension reloaded); ignore.
      }
    }, true);
    (document.documentElement || document.body).appendChild(el);
    return el;
  }

  function apply(nextControl) {
    control = nextControl === 'ai' ? 'ai' : 'user';
    const el = ensureOverlay();
    el.style.display = control === 'ai' ? 'flex' : 'none';
    el.style.pointerEvents = 'auto';
    setKeyBlocking(control === 'ai');
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'userbrowser-control') {
      apply(message.control);
      sendResponse({ ok: true });
      return;
    }
    if (message.type === 'userbrowser-overlay-pass-through') {
      // Used by background before/after chrome.debugger point clicks.
      const el = document.getElementById(OVERLAY_ID);
      if (el) el.style.pointerEvents = message.on === true ? 'none' : 'auto';
      sendResponse({ ok: true });
    }
  });

  // Ask the background for the current control state on page load. This also
  // covers pages that were already open when the extension (re)started.
  try {
    chrome.runtime.sendMessage({ type: 'get-state' }).then((reply) => {
      if (reply && reply.ok) apply(reply.control);
    }).catch(() => {});
  } catch {
    // Extension context gone; nothing to show.
  }
})();
