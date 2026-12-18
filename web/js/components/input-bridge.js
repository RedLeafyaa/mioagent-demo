/* ==========================================================================
   MioAgent — normalized pointer / wheel / keyboard / IME bridge
   Coordinates are always sent as 0–1 values relative to the rendered frame.
   Chinese (and any IME) text is sent as one `text` message after compositionend;
   it is never decomposed into key events.
   ========================================================================== */

import { getActiveSession } from '../state/store.js';
import { sanitizeText } from '../utils/sanitize.js';

export function modifiersFromEvent(event) {
  let mask = 0;
  if (event.altKey) mask |= 1;
  if (event.ctrlKey) mask |= 2;
  if (event.metaKey) mask |= 4;
  if (event.shiftKey) mask |= 8;
  return mask;
}

export function buttonNameFromEvent(event) {
  if (event.button === 1) return 'middle';
  if (event.button === 2) return 'right';
  return 'left';
}

/** Split by UTF-16 length without cutting surrogate pairs. */
export function chunkTextByCodePoints(text, maxLength = 512) {
  const value = typeof text === 'string' ? text : String(text || '');
  const characters = Array.from(value);
  const chunks = [];
  let current = '';
  for (const character of characters) {
    if (current.length + character.length > maxLength && current) {
      chunks.push(current);
      current = '';
    }
    current += character;
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Normalize a viewport pointer event to 0–1 within the letterboxed frame. */
export function normalizePointer(canvas, clientX, clientY) {
  if (!canvas || !canvas.width || !canvas.height) return null;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
  const contentWidth = canvas.width * scale;
  const contentHeight = canvas.height * scale;
  const offsetX = rect.left + (rect.width - contentWidth) / 2;
  const offsetY = rect.top + (rect.height - contentHeight) / 2;
  const x = Math.min(1, Math.max(0, (clientX - offsetX) / contentWidth));
  const y = Math.min(1, Math.max(0, (clientY - offsetY) / contentHeight));
  return { x, y };
}

const INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, [data-vp-interactive]';

export function createInputBridge({ store, getSocket, toast, stage, canvas, capture }) {
  let currentState = store.getState();
  let enabled = false;
  let composing = false;
  let activePointer = null;
  let moveFrame = 0;
  let pendingMove = null;
  let wheelTimer = null;
  let wheelAccum = { deltaX: 0, deltaY: 0 };
  let wheelPoint = null;
  let lastHintAt = 0;
  const pressedKeys = new Set();
  const controller = new AbortController();
  const signal = controller.signal;

  function socket() {
    const ws = getSocket();
    return ws && typeof ws.isOpen === 'function' && ws.isOpen() ? ws : null;
  }

  function showHint() {
    const now = Date.now();
    if (now - lastHintAt < 3000) return;
    const state = currentState;
    const session = getActiveSession(state);
    if (!session) return;
    let message = '';
    if (state.ws.state !== 'open') {
      message = '实时画面尚未连接，无法发送输入。';
    } else if (state.owner !== 'human') {
      message = 'Agent 控制中：请先点击“接管浏览器”再操作画面。';
    }
    if (!message) return;
    lastHintAt = now;
    if (typeof toast === 'function') toast(message, 'info');
  }

  function normalizedPoint(event) {
    return normalizePointer(canvas, event.clientX, event.clientY);
  }

  function flushMove() {
    moveFrame = 0;
    if (!pendingMove || !enabled) {
      pendingMove = null;
      return;
    }
    const ws = socket();
    if (ws) ws.mouse('move', pendingMove.x, pendingMove.y);
    pendingMove = null;
  }

  function queueMove(point) {
    pendingMove = point;
    if (!moveFrame) moveFrame = requestAnimationFrame(flushMove);
  }

  function flushWheel() {
    wheelTimer = null;
    const ws = socket();
    if (ws && enabled && wheelPoint) {
      ws.mouse('wheel', wheelPoint.x, wheelPoint.y, {
        deltaX: wheelAccum.deltaX,
        deltaY: wheelAccum.deltaY,
      });
    }
    wheelAccum = { deltaX: 0, deltaY: 0 };
    wheelPoint = null;
  }

  function queueWheel(point, deltaX, deltaY) {
    wheelPoint = point;
    wheelAccum.deltaX += deltaX;
    wheelAccum.deltaY += deltaY;
    if (!wheelTimer) wheelTimer = setTimeout(flushWheel, 20);
  }

  function sendTextChunks(text) {
    const ws = socket();
    if (!ws) return;
    const chunks = chunkTextByCodePoints(text, 512).slice(0, 8);
    for (const chunk of chunks) ws.text(chunk);
  }

  function focusCapture() {
    if (!enabled) return;
    try {
      capture.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }

  function blurCapture() {
    if (document.activeElement === capture) {
      try {
        capture.blur();
      } catch {
        /* ignore */
      }
    }
  }

  function resetInputState() {
    composing = false;
    capture.value = '';
    if (pressedKeys.size) {
      const ws = socket();
      if (ws) {
        for (const key of pressedKeys) {
          ws.key('up', key, '', '', 0);
        }
      }
      pressedKeys.clear();
    }
  }

  function sync(state) {
    currentState = state;
    const session = getActiveSession(state);
    const nextEnabled = Boolean(session && state.ws.state === 'open' && state.owner === 'human');
    if (nextEnabled !== enabled) {
      enabled = nextEnabled;
      stage.classList.toggle('is-interactive', enabled);
      capture.disabled = !enabled;
      if (!enabled) resetInputState();
    }
    if (!enabled && document.activeElement === capture) blurCapture();
  }

  // ---- pointer -----------------------------------------------------------
  stage.addEventListener(
    'pointerdown',
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest(INTERACTIVE_SELECTOR)) return;
      if (!enabled) {
        showHint();
        return;
      }
      if (activePointer) return;
      event.preventDefault();
      focusCapture();
      const point = normalizedPoint(event);
      if (!point) return;
      activePointer = { pointerId: event.pointerId, button: buttonNameFromEvent(event) };
      try {
        stage.setPointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
      const ws = socket();
      if (ws) ws.mouse('down', point.x, point.y, { button: activePointer.button });
    },
    { signal },
  );

  stage.addEventListener(
    'pointermove',
    (event) => {
      if (!enabled) return;
      if (activePointer && event.pointerId !== activePointer.pointerId) return;
      const point = normalizedPoint(event);
      if (point) queueMove(point);
    },
    { signal },
  );

  function endPointer(event) {
    if (!activePointer) return;
    if (event && event.pointerId !== activePointer.pointerId) return;
    const { button, pointerId } = activePointer;
    activePointer = null;
    try {
      if (event && stage.hasPointerCapture(pointerId)) stage.releasePointerCapture(pointerId);
    } catch {
      /* ignore */
    }
    if (!enabled) return;
    const point = event ? normalizedPoint(event) : null;
    const ws = socket();
    if (ws && point) ws.mouse('up', point.x, point.y, { button });
  }

  stage.addEventListener('pointerup', endPointer, { signal });
  stage.addEventListener('pointercancel', endPointer, { signal });
  stage.addEventListener('lostpointercapture', (event) => endPointer(event), { signal });

  stage.addEventListener(
    'wheel',
    (event) => {
      if (!enabled) return;
      event.preventDefault();
      const point = normalizedPoint(event);
      if (!point) return;
      let factor = 1;
      if (event.deltaMode === 1) factor = 16;
      else if (event.deltaMode === 2) factor = Math.max(1, canvas.getBoundingClientRect().height);
      const deltaX = Number.isFinite(event.deltaX) ? event.deltaX * factor : 0;
      const deltaY = Number.isFinite(event.deltaY) ? event.deltaY * factor : 0;
      queueWheel(point, deltaX, deltaY);
    },
    { passive: false, signal },
  );

  stage.addEventListener(
    'contextmenu',
    (event) => {
      if (enabled) event.preventDefault();
    },
    { signal },
  );

  // ---- keyboard ----------------------------------------------------------
  capture.addEventListener(
    'compositionstart',
    () => {
      composing = true;
    },
    { signal },
  );

  capture.addEventListener(
    'compositionend',
    (event) => {
      composing = false;
      const text = event.data || capture.value || '';
      capture.value = '';
      if (!enabled) return;
      const clean = sanitizeText(text, 8192);
      if (clean) sendTextChunks(clean);
    },
    { signal },
  );

  capture.addEventListener(
    'input',
    () => {
      if (!composing && capture.value) capture.value = '';
    },
    { signal },
  );

  capture.addEventListener(
    'keydown',
    (event) => {
      if (!enabled) return;
      if (composing || event.isComposing || event.keyCode === 229) return;
      const key = event.key;
      if (!key || key === 'Unidentified' || key === 'Process' || key === 'Dead') return;

      // Let the local paste event handle Ctrl/Cmd+V; do not send a remote paste.
      if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'v') return;

      const altGraph = typeof event.getModifierState === 'function' && event.getModifierState('AltGraph');
      let text = '';
      if (key.length === 1) {
        if ((!event.ctrlKey && !event.metaKey) || altGraph) text = key;
      } else if (key === 'Enter') {
        text = '\r';
      }

      const ws = socket();
      if (!ws) return;
      ws.key('down', key, event.code, text, modifiersFromEvent(event));
      pressedKeys.add(key);
      event.preventDefault();
    },
    { signal },
  );

  capture.addEventListener(
    'keyup',
    (event) => {
      if (!enabled) return;
      if (!pressedKeys.has(event.key)) return;
      pressedKeys.delete(event.key);
      const ws = socket();
      if (ws) ws.key('up', event.key, event.code, '', modifiersFromEvent(event));
      event.preventDefault();
    },
    { signal },
  );

  capture.addEventListener(
    'paste',
    (event) => {
      if (!enabled) return;
      event.preventDefault();
      const text =
        event.clipboardData && typeof event.clipboardData.getData === 'function'
          ? event.clipboardData.getData('text/plain')
          : '';
      capture.value = '';
      if (text) {
        const clean = sanitizeText(text, 8192);
        if (clean) sendTextChunks(clean);
      }
    },
    { signal },
  );

  capture.addEventListener(
    'blur',
    () => {
      composing = false;
      capture.value = '';
      if (pressedKeys.size) {
        const ws = socket();
        if (ws) {
          for (const key of pressedKeys) ws.key('up', key, '', '', 0);
        }
        pressedKeys.clear();
      }
    },
    { signal },
  );

  const unsubscribe = store.subscribe((state) => sync(state));
  sync(store.getState());

  function destroy() {
    unsubscribe();
    controller.abort();
    if (moveFrame) cancelAnimationFrame(moveFrame);
    if (wheelTimer) clearTimeout(wheelTimer);
    resetInputState();
  }

  return { sync, destroy, focusCapture, blurCapture };
}
