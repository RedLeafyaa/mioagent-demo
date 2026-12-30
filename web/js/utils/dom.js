/* ==========================================================================
   MioAgent — safe DOM factory & small UI helpers
   No HTML strings are ever parsed. Text always goes through textContent.
   ========================================================================== */

import { isSafeHttpUrl } from './sanitize.js?v=20261230v134';

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  muse: [
    'M4.5 17.5V8.2c0-.8.9-1.2 1.5-.7L12 13l6-5.5c.6-.5 1.5-.1 1.5.7v9.3',
  ],
  menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
  plus: ['M12 5v14', 'M5 12h14'],
  x: ['M6 6l12 12', 'M18 6L6 18'],
  'chevron-down': ['M6 9l6 6 6-6'],
  'chevron-right': ['M9 6l6 6-6 6'],
  'arrow-up': ['M12 19V5', 'M6 11l6-6 6 6'],
  'arrow-up-right': ['M7 17L17 7', 'M8 7h9v9'],
  'panel-right': [
    'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z',
    'M15 4v16',
  ],
  activity: ['M3 12h4l2.5-7 5 14 2.5-7h4'],
  globe: [
    'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
    'M3 12h18',
    'M12 3c2.6 2.7 4 5.7 4 9s-1.4 6.3-4 9c-2.6-2.7-4-5.7-4-9s1.4-6.3 4-9z',
  ],
  shield: ['M12 3l7 3v5c0 4.5-2.8 8.2-7 10-4.2-1.8-7-5.5-7-10V6z', 'M9 12l2 2 4-4'],
  hand: [
    'M8 12V6.5a1.5 1.5 0 0 1 3 0V11',
    'M11 11V5.5a1.5 1.5 0 0 1 3 0V11',
    'M14 11V7a1.5 1.5 0 0 1 3 0v6.5c0 3.6-2.2 6.5-5.5 6.5-2.2 0-3.7-1-5-2.8L4 13.5a1.5 1.5 0 0 1 2.5-1.6L8 14',
  ],
  layers: ['M12 3l9 5-9 5-9-5z', 'M3 12l9 5 9-5', 'M3 16l9 5 9-5'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13', 'M10 11v6', 'M14 11v6'],
  refresh: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 4v7h-7'],
  check: ['M5 12.5l4.2 4.2L19 7'],
  'check-circle': [
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
    'M8.5 12.3l2.4 2.4 4.6-4.8',
  ],
  'alert-triangle': ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 11v5', 'M12 8h.01'],
  circle: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z'],
  minus: ['M6 12h12'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7v5l3 2'],
  sparkles: [
    'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z',
    'M19 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z',
  ],
  send: ['M21 3L10 14', 'M21 3l-7 18-4-7-7-4z'],
  lock: ['M6 10h12v10H6z', 'M8 10V7a4 4 0 0 1 8 0v3'],
  monitor: ['M3 5h18v11H3z', 'M8 21h8', 'M12 16v5'],
  history: ['M3 12a9 9 0 1 0 3-6.7', 'M3 4v5h5', 'M12 7v5l3 2'],
  sliders: ['M4 7h10', 'M18 7h2', 'M4 17h2', 'M10 17h10', 'M14 5v4', 'M6 15v4'],
  'wifi-off': [
    'M3 3l18 18',
    'M8.5 8.6A11 11 0 0 1 21 9',
    'M5 12.5a9 9 0 0 1 3-2',
    'M8.5 16a5 5 0 0 1 7 0',
    'M12 20h.01',
  ],
  play: ['M8 5l11 7-11 7z'],
  list: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
  terminal: ['M4 5h16v14H4z', 'M7 9l3 3-3 3', 'M12 15h5'],
  eye: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
  user: ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M4 21c.8-4 3.6-6 8-6s7.2 2 8 6'],
  image: ['M4 5h16v14H4z', 'M4 16l4.5-4.5 3.5 3.5 3-3L20 17', 'M9 9h.01'],
  cpu: ['M8 8h8v8H8z', 'M4 9h4', 'M4 15h4', 'M16 9h4', 'M16 15h4', 'M9 4v4', 'M15 4v4', 'M9 16v4', 'M15 16v4'],
  zap: ['M13 2L4 14h7l-1 8 9-12h-7z'],
  paperclip: [
    'M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48',
  ],
  'external-link': ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5H5V6h5'],
  'more-horizontal': ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  equals: ['M7 9h10', 'M7 15h10'],
  message: ['M21 11.5a8.5 8.5 0 0 1-12.6 7.4L3 20l1.2-5A8.5 8.5 0 1 1 21 11.5z'],
  newspaper: ['M4 5h16v14H4z', 'M8 9h8', 'M8 13h8', 'M8 17h5'],
  plug: ['M9 2v6', 'M15 2v6', 'M6 8h12v4a6 6 0 0 1-12 0z', 'M12 18v4'],
  space: ['M4 6h16v12H4z', 'M4 10h16', 'M8 14h4'],
  mic: [
    'M12 4a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V7a3 3 0 0 0-3-3z',
    'M5 11a7 7 0 0 0 14 0',
    'M12 18v3',
    'M9 21h6',
  ],
  fingerprint: [
    'M12 4a8 8 0 0 1 8 8',
    'M4 12a8 8 0 0 1 8-8',
    'M7 12a5 5 0 0 1 10 0v2',
    'M9.5 13a2.5 2.5 0 0 1 5 0v3',
    'M12 17v3',
    'M8 17a6 6 0 0 0 8 0',
  ],
  inbox: ['M4 5h16v14H4z', 'M4 14h4l1.5 2h5L16 14h4'],
  target: [
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
    'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z',
    'M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z',
  ],
  lightbulb: [
    'M9 18h6',
    'M10 21h4',
    'M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z',
  ],
  folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  camera: ['M4 7h3l1.5-2h7L17 7h3v12H4z', 'M12 16a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z'],
  video: ['M4 6h11v12H4z', 'M15 10l5-3v10l-5-3z'],
  share: ['M12 16V4', 'M8 8l4-4 4 4', 'M5 14v5h14v-5'],
  search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.3-4.3'],
  settings: [
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2 3.4-.2-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V22h-4v-.2a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.2.1-2-3.4.1-.1A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.5-1H3v-4h.2a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1 2-3.4.2.1a1.7 1.7 0 0 0 1.8.3 1.7 1.7 0 0 0 1-1.5V2h4v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.2-.1 2 3.4-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.5 1H22v4h-.2a1.7 1.7 0 0 0-1.5 1z',
  ],
  pencil: ['M4 20h4l10-10-4-4L4 16z', 'M14 6l4 4'],
  download: ['M12 3v12', 'M7 10l5 5 5-5', 'M4 21h16'],
  heartbeat: ['M3 12h4l2.5-7 5 14 2.5-7h4'],
  briefcase: ['M4 8h16v11H4z', 'M9 8V5h6v3', 'M4 13h16'],
  users: ['M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M2 20c.7-3.5 3-5.5 7-5.5s6.3 2 7 5.5', 'M16 4.5a3.5 3.5 0 0 1 0 7', 'M17 14.5c2.6.4 4.3 2.2 5 5.5'],
  circleDollar: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M14.5 9.2c-.5-.8-1.4-1.2-2.5-1.2-1.5 0-2.5.8-2.5 2 0 1 .7 1.6 2.5 2 1.8.4 2.5 1 2.5 2 0 1.2-1 2-2.5 2-1.1 0-2-.4-2.5-1.2', 'M12 6v12'],
  'arrow-left': ['M19 12H5', 'M11 6l-6 6 6 6'],
  'chevron-up': ['M6 15l6-6 6 6'],
  expand: ['M9 3H3v6', 'M21 9V3h-6', 'M3 15v6h6', 'M15 21h6v-6'],
  minimize: ['M4 9h5V4', 'M20 15h-5v5', 'M15 9h5V4', 'M9 15H4v5'],
  'panel-left': [
    'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z',
    'M9 4v16',
  ],
  'maximize-2': ['M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7'],
  sun: [
    'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
    'M12 2v2.5',
    'M12 19.5V22',
    'M4.93 4.93l1.77 1.77',
    'M17.3 17.3l1.77 1.77',
    'M2 12h2.5',
    'M19.5 12H22',
    'M4.93 19.07l1.77-1.77',
    'M17.3 6.7l1.77-1.77',
  ],
  moon: ['M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a7 7 0 1 0 11 11z'],
  compass: [
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
    'M16.24 7.76l-2.12 6.36-6.36 2.12 2.12-6.36z',
  ],
  film: [
    'M3 5h18v14H3z',
    'M7 5v14',
    'M17 5v14',
    'M3 9h4',
    'M3 15h4',
    'M17 9h4',
    'M17 15h4',
  ],
  utensils: [
    'M4 3v7a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2V3',
    'M6.5 3v18',
    'M17 3v18',
    'M17 3c2.2 0 3 2.5 3 5s-.8 4-3 4',
  ],
  building: [
    'M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16',
    'M3 21h18',
    'M9 7h1',
    'M14 7h1',
    'M9 11h1',
    'M14 11h1',
    'M10 21v-4h4v4',
  ],
};

const BLOCKED_ATTRS = new Set([
  'innerhtml',
  'outerhtml',
  'srcdoc',
  'style',
  'href',
  'xlink:href',
  'src',
  'action',
  'formaction',
  'background',
  'poster',
  'data',
  'codebase',
  'cite',
  'longdesc',
  'usemap',
  'profile',
  'manifest',
  'ping',
  'http-equiv',
  'contenteditable',
]);

function setSafeAttribute(node, name, value) {
  if (value === undefined || value === null || value === false) return;
  const key = String(name);
  const lower = key.toLowerCase();
  if (!/^[a-zA-Z][a-zA-Z0-9:-]*$/.test(key)) return;
  if (lower.startsWith('on') || (BLOCKED_ATTRS.has(lower) && lower !== 'href' && lower !== 'src')) return;
  if (lower === 'href' || lower === 'src') {
    const raw = String(value);
    const isLocalAsset = /^\.\/assets\/[A-Za-z0-9._-]+$/.test(raw);
    const isCapturedImage =
      lower === 'src' && /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(raw);
    if (!isSafeHttpUrl(raw) && !isLocalAsset && !isCapturedImage) return;
    node.setAttribute(key, raw);
    return;
  }
  node.setAttribute(key, value === true ? '' : String(value));
}

function appendChildren(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) {
      appendChildren(node, child);
    } else if (child instanceof Node) {
      node.appendChild(child);
    } else {
      node.appendChild(document.createTextNode(String(child)));
    }
  }
}

/**
 * Create an element safely.
 * Supported props: class, text, dataset, style, on, attrs, children, plus
 * ordinary element properties (disabled, value, type, …).
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  const options = props && typeof props === 'object' ? props : {};

  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || value === null) continue;
    switch (key) {
      case 'class':
      case 'className':
        node.className = String(value);
        break;
      case 'text':
        node.textContent = String(value);
        break;
      case 'dataset': {
        if (value && typeof value === 'object') {
          for (const [dataKey, dataValue] of Object.entries(value)) {
            if (dataValue === undefined || dataValue === null) continue;
            if (/^[A-Za-z0-9_-]+$/.test(dataKey)) node.dataset[dataKey] = String(dataValue);
          }
        }
        break;
      }
      case 'style': {
        if (value && typeof value === 'object') {
          for (const [styleKey, styleValue] of Object.entries(value)) {
            if (!/^[a-zA-Z-]+$/.test(styleKey) || styleValue === undefined || styleValue === null) {
              continue;
            }
            node.style.setProperty(styleKey, String(styleValue));
          }
        }
        break;
      }
      case 'on': {
        if (value && typeof value === 'object') {
          for (const [eventName, handler] of Object.entries(value)) {
            if (typeof handler === 'function' && /^[a-z]+$/.test(eventName)) {
              node.addEventListener(eventName, handler);
            }
          }
        }
        break;
      }
      case 'attrs': {
        if (value && typeof value === 'object') {
          for (const [attrName, attrValue] of Object.entries(value)) {
            setSafeAttribute(node, attrName, attrValue);
          }
        }
        break;
      }
      case 'children': {
        appendChildren(node, Array.isArray(value) ? value : [value]);
        break;
      }
      default: {
        if (key.startsWith('on')) break;
        if (key === 'for') {
          node.htmlFor = String(value);
          break;
        }
        if (key === 'tabIndex') {
          node.tabIndex = Number(value) || 0;
          break;
        }
        if (key.includes('-')) {
          setSafeAttribute(node, key, value);
          break;
        }
        if (key in node && !BLOCKED_ATTRS.has(key.toLowerCase())) {
          try {
            node[key] = value;
          } catch {
            setSafeAttribute(node, key, value);
          }
        } else {
          setSafeAttribute(node, key, value);
        }
      }
    }
  }

  appendChildren(node, children);
  return node;
}

export function frag(...children) {
  const fragment = document.createDocumentFragment();
  appendChildren(fragment, children);
  return fragment;
}

export function clear(node) {
  if (node) node.replaceChildren();
}

export function mount(parent, ...children) {
  if (!parent) return;
  parent.replaceChildren();
  appendChildren(parent, children);
}

export function setChildren(node, ...children) {
  if (!node) return;
  node.replaceChildren();
  appendChildren(node, children);
}

/** Build a fixed, code-defined SVG icon. No data is ever interpolated. */
export function svgIcon(name, size = 18, extraClass = '') {
  const paths = ICON_PATHS[name] || ICON_PATHS.circle;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (extraClass) svg.setAttribute('class', extraClass);
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

export function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function debounce(fn, wait = 200) {
  let timer = null;
  let lastArgs = [];
  function debounced(...args) {
    lastArgs = args;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...lastArgs);
    }, wait);
  }
  debounced.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  debounced.flush = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    fn(...lastArgs);
  };
  return debounced;
}

export function uid(prefix = 'id') {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    /* fall through */
  }
  const random = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function shortId(value, length = 8) {
  const text = String(value || '');
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

/** Friendly label for a user id. Auto-generated ids ("user-<uuid>") become
    "用户 <first 8 hex>", other long ids are truncated. Never use this for
    titles/aria: keep the full id there. */
export function shortAccountName(value) {
  const text = String(value || '').trim();
  if (!text) return '用户';
  const auto = /^user-([0-9a-f]{8})/i.exec(text);
  if (auto) return `用户 ${auto[1]}`;
  return text.length > 12 ? `${text.slice(0, 8)}…` : text;
}

export function formatClock(ts) {
  const date = new Date(Number(ts));
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatShortTime(ts) {
  const date = new Date(Number(ts));
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatRelative(ts, now = Date.now()) {
  const time = Number(ts);
  if (!Number.isFinite(time)) return '';
  const diff = Math.max(0, now - time);
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 7 * 24 * 60 * 60 * 1000) return `${Math.floor(diff / 86400000)} 天前`;
  const date = new Date(time);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

export function captureFocusKey(root) {
  const active = document.activeElement;
  if (active && root && root.contains(active) && active.dataset && active.dataset.focusKey) {
    return active.dataset.focusKey;
  }
  return '';
}

export function restoreFocusKey(root, key) {
  if (!key || !root) return;
  const nodes = root.querySelectorAll('[data-focus-key]');
  for (const node of nodes) {
    if (node.dataset.focusKey === key && !node.disabled) {
      try {
        node.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
      return;
    }
  }
}
