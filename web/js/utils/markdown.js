/* ==========================================================================
   MioAgent — safe, dependency-free markdown renderer
   Builds DOM nodes only. Every piece of untrusted text goes through
   textContent; no HTML string is ever parsed. Raw HTML in the source is
   therefore displayed as literal text.
   ========================================================================== */

import { el } from './dom.js?v=20261230v134';
import { isSafeHttpUrl } from './sanitize.js?v=20261230v134';

const FENCE_RE = /^\s{0,3}```(.*)$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const LIST_RE = /^\s{0,3}([-*+]|\d{1,9}\.)\s+(.*)$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEPARATOR_CELL_RE = /^:?-{2,}:?$/;
const SINGLE_MATH_DOLLAR_RE = /^\s{0,3}\$\$(.+?)\$\$\s*$/;
const SINGLE_MATH_BRACKET_RE = /^\s{0,3}\\\[(.+?)\\\]\s*$/;
const OPEN_MATH_DOLLAR_RE = /^\s{0,3}\$\$\s*$/;
const OPEN_MATH_BRACKET_RE = /^\s{0,3}\\\[\s*$/;
const CLOSE_MATH_BRACKET_RE = /^\s{0,3}\\\]\s*$/;
const KATEX_ASSET_VER = '20261230v134';

let katexPromise = null;

function loadKatex() {
  if (globalThis.katex && typeof globalThis.katex.render === 'function') {
    return Promise.resolve(globalThis.katex);
  }
  if (katexPromise) return katexPromise;
  katexPromise = new Promise((resolve) => {
    try {
      if (!document.querySelector('link[data-mio-katex="1"]')) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = `./vendor/katex/katex.min.css?v=${KATEX_ASSET_VER}`;
        link.setAttribute('data-mio-katex', '1');
        document.head.append(link);
      }
      const existing = document.querySelector('script[data-mio-katex="1"]');
      if (existing) {
        if (globalThis.katex && typeof globalThis.katex.render === 'function') {
          resolve(globalThis.katex);
          return;
        }
        existing.addEventListener('load', () => resolve(globalThis.katex || null), { once: true });
        existing.addEventListener('error', () => { katexPromise = null; resolve(null); }, { once: true });
        return;
      }
      const script = document.createElement('script');
      script.src = `./vendor/katex/katex.min.js?v=${KATEX_ASSET_VER}`;
      script.async = true;
      script.setAttribute('data-mio-katex', '1');
      script.addEventListener('load', () => {
        if (globalThis.katex && typeof globalThis.katex.render === 'function') {
          resolve(globalThis.katex);
        } else {
          katexPromise = null;
          resolve(null);
        }
      }, { once: true });
      script.addEventListener('error', () => {
        katexPromise = null;
        resolve(null);
      }, { once: true });
      document.head.append(script);
    } catch {
      katexPromise = null;
      resolve(null);
    }
  });
  return katexPromise;
}

function createMathNode(tex, displayMode) {
  const expr = String(tex == null ? '' : tex).trim();
  const node = el(displayMode ? 'div' : 'span', {
    class: displayMode ? 'md__math-block' : 'md__math-inline',
  });
  const opts = {
    displayMode: Boolean(displayMode),
    throwOnError: false,
    strict: 'ignore',
    trust: false,
    maxExpand: 500,
  };
  if (globalThis.katex && typeof globalThis.katex.render === 'function') {
    try {
      globalThis.katex.render(expr, node, opts);
      return node;
    } catch {
      /* fall through to fallback text */
    }
  }
  node.append(el('code', { class: 'md__math-fallback', text: expr }));
  loadKatex().then((k) => {
    if (!k || typeof k.render !== 'function') return;
    try {
      k.render(expr, node, opts);
    } catch {
      /* keep fallback text */
    }
  });
  return node;
}

function findMathBlockClose(lines, startIndex, closeRe) {
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    if (closeRe.test(lines[i])) return i;
  }
  return -1;
}

function splitRow(line) {
  let text = String(line).trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) text = text.slice(0, -1);
  return text.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line) {
  if (!line || !line.includes('|')) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell));
}

function isTableStart(lines, index) {
  return (
    index + 1 < lines.length &&
    String(lines[index]).includes('|') &&
    isTableSeparator(lines[index + 1])
  );
}

function isFenceClose(line) {
  return /^\s{0,3}```\s*$/.test(line);
}

function alignClass(separatorCell) {
  const value = String(separatorCell || '');
  if (/^:.*:$/.test(value)) return 'md__cell--center';
  if (/:$/.test(value)) return 'md__cell--right';
  return '';
}

function linkNode(label, url) {
  return el('a', {
    class: 'md__link',
    attrs: { href: url, target: '_blank', rel: 'noopener noreferrer' },
    text: label,
  });
}

/* --------------------------------------------------------------------------
   v42 — image rendering (Muse-style inline pictures)

   All nodes are built with the safe el() factory; no HTML string is parsed.
   A URL is set on <img src> only after isRenderableImageUrl() validates it,
   because el()'s generic src filter is deliberately narrower (it does not
   accept sub-paths such as ./assets/posters/poster.jpg).
   -------------------------------------------------------------------------- */

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif)$/i;
const LOCAL_IMAGE_PATH_RE = /^(?:\.{0,2}\/)?[A-Za-z0-9._~/-]+\.(?:png|jpe?g|webp|gif|avif)(?:[?#][^\s]*)?$/i;
const MIRROR_RAW_IMAGE_RE = /^\/api\/mirror\/files\/raw\?[^\s"'<>]+$/i;
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_IMAGE_URL = 4096;

function isMirrorRawImageUrl(url) {
  return MIRROR_RAW_IMAGE_RE.test(url);
}

function isSameOriginImageUrl(url) {
  return isMirrorRawImageUrl(url) || (url.startsWith('/') && !url.startsWith('//'));
}

function withoutQuery(url) {
  const index = url.search(/[?#]/);
  return index === -1 ? url : url.slice(0, index);
}

/**
 * Sources we allow an <img> to load:
 *   - http(s) URLs (the agent's explicit ![](url) intent; CSP may still block
 *     remote hosts, in which case the onerror fallback shows a link),
 *   - same-origin relative paths (e.g. ./assets/wandering-earth.jpg), which
 *     are what "download the poster into static assets" produces,
 *   - data:/blob: image URLs already present in the page.
 */
export function isRenderableImageUrl(value) {
  const url = String(value == null ? '' : value).trim();
  if (!url || url.length > MAX_IMAGE_URL) return false;
  if (DATA_IMAGE_RE.test(url) || /^blob:[^\s]+$/i.test(url)) return true;
  if (isMirrorRawImageUrl(url)) return true;
  if (isSafeHttpUrl(url)) return true;
  // A bare relative path must not smuggle in a scheme (javascript:, etc.).
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return false;
  return LOCAL_IMAGE_PATH_RE.test(url);
}

/** A bare image URL: renderable AND carrying a raster image extension. */
export function isImageFileUrl(value) {
  const url = String(value == null ? '' : value).trim();
  if (!isRenderableImageUrl(url)) return false;
  if (isMirrorRawImageUrl(url)) {
    const m = /(?:^|[?&])path=([^&]+)/i.exec(url);
    if (!m) return false;
    try {
      return IMAGE_EXT_RE.test(decodeURIComponent(m[1]));
    } catch {
      return IMAGE_EXT_RE.test(m[1]);
    }
  }
  return IMAGE_EXT_RE.test(withoutQuery(url));
}

let activeLightbox = null;
let lightboxKeyHandler = null;

export function closeLightbox() {
  if (!activeLightbox) return;
  const node = activeLightbox;
  activeLightbox = null;
  if (lightboxKeyHandler) {
    document.removeEventListener('keydown', lightboxKeyHandler);
    lightboxKeyHandler = null;
  }
  if (node.parentNode) node.parentNode.removeChild(node);
}

/** Lightweight full-screen preview. Escape / backdrop / × all close it. */
export function openLightbox(url, alt) {
  if (typeof document === 'undefined' || !isRenderableImageUrl(url)) return;
  closeLightbox();
  const safeAlt = String(alt || '图片').slice(0, 200);
  const overlay = el('div', {
    class: 'v42-lightbox',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': safeAlt },
  });
  const lbAttrs = { alt: safeAlt };
  if (!isSameOriginImageUrl(String(url).trim())) lbAttrs.referrerpolicy = 'no-referrer';
  const image = el('img', { class: 'v42-lightbox__img', attrs: lbAttrs });
  image.addEventListener('error', () => {
    image.replaceWith(
      el('div', {
        class: 'v42-lightbox__error',
        text: '图片加载失败，关闭后可点击原链接查看。',
      }),
    );
  });
  image.setAttribute('src', String(url).trim());
  const caption = el('div', { class: 'v42-lightbox__caption', text: safeAlt });
  const closeButton = el('button', {
    class: 'v42-lightbox__close',
    type: 'button',
    attrs: { 'aria-label': '关闭图片预览', title: '关闭' },
    text: '×',
  });
  closeButton.addEventListener('click', closeLightbox);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closeLightbox();
  });
  overlay.append(image, caption, closeButton);
  lightboxKeyHandler = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeLightbox();
    }
  };
  document.addEventListener('keydown', lightboxKeyHandler);
  document.body.append(overlay);
  activeLightbox = overlay;
  try {
    closeButton.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
}

/**
 * Build a validated <img> wrapped in a span. On load failure the image is
 * replaced by a clickable link, so a blocked/404 picture never becomes a
 * white box. Clicking a loaded image opens the lightbox.
 */
export function createImageNode(url, alt = '图片', imgClass = 'md__img') {
  const safeUrl = String(url == null ? '' : url).trim();
  const safeAlt = String(alt || '图片').slice(0, 200);
  const imgAttrs = { alt: safeAlt, loading: 'lazy', decoding: 'async' };
  if (!isSameOriginImageUrl(safeUrl)) imgAttrs.referrerpolicy = 'no-referrer';
  const image = el('img', {
    class: imgClass,
    attrs: imgAttrs,
  });
  image.setAttribute('src', safeUrl);
  const wrapper = el('span', { class: 'v42-image' }, image);
  let failed = false;
  image.addEventListener('error', () => {
    if (failed) return;
    failed = true;
    const fallback = el('a', {
      class: 'v42-image__fallback',
      attrs: { target: '_blank', rel: 'noopener noreferrer', title: safeAlt },
    });
    fallback.setAttribute('href', safeUrl);
    fallback.append(
      el('span', { text: `${safeAlt}（点击查看原图）` }),
    );
    wrapper.replaceChildren(fallback);
  });
  image.addEventListener('click', () => openLightbox(safeUrl, safeAlt));
  return wrapper;
}

/** Parse inline markdown into a DocumentFragment using safe DOM nodes only. */
function inline(source) {
  const text = String(source === null || source === undefined ? '' : source);
  const out = document.createDocumentFragment();
  let buffer = '';
  let index = 0;

  const flush = () => {
    if (!buffer) return;
    out.append(document.createTextNode(buffer));
    buffer = '';
  };

  while (index < text.length) {
    const ch = text[index];

    if (ch === '`') {
      const end = text.indexOf('`', index + 1);
      if (end > index + 1) {
        flush();
        out.append(el('code', { class: 'md__code-inline', text: text.slice(index + 1, end) }));
        index = end + 1;
        continue;
      }
    }

    if (ch === '\\') {
      const next = text[index + 1];
      if (next === '$') {
        buffer += '$';
        index += 2;
        continue;
      }
      if (next === '(' || next === '[') {
        const closeTok = next === '(' ? '\\)' : '\\]';
        const nl = text.indexOf('\n', index + 2);
        const end = text.indexOf(closeTok, index + 2);
        if (end > index + 2 && (nl === -1 || end < nl)) {
          const expr = text.slice(index + 2, end).trim();
          if (expr) {
            flush();
            out.append(createMathNode(expr, next === '['));
            index = end + 2;
            continue;
          }
        }
      }
    }

    if (ch === '$') {
      if (text[index + 1] === '$') {
        const nl = text.indexOf('\n', index + 2);
        const end = text.indexOf('$$', index + 2);
        if (end > index + 2 && (nl === -1 || end < nl)) {
          const expr = text.slice(index + 2, end).trim();
          if (expr) {
            flush();
            out.append(createMathNode(expr, true));
            index = end + 2;
            continue;
          }
        }
      } else if (index + 1 < text.length && !/\s/.test(text[index + 1])) {
        let end = -1;
        for (let j = index + 1; j < text.length && text[j] !== '\n' && text[j] !== '`'; j += 1) {
          if (text[j] === '\\') {
            j += 1;
            continue;
          }
          if (text[j] === '$') {
            const prevIsSpace = /\s/.test(text[j - 1]);
            const nextIsDigit = j + 1 < text.length && /[0-9]/.test(text[j + 1]);
            if (j > index + 1 && !prevIsSpace && !nextIsDigit) {
              end = j;
            }
            break;
          }
        }
        if (end !== -1) {
          const expr = text.slice(index + 1, end);
          if (expr.trim()) {
            flush();
            out.append(createMathNode(expr, false));
            index = end + 1;
            continue;
          }
        }
      }
    }

    // v42: images — ![alt](url) → validated <img> with graceful fallback.
    // Must precede the '[' link branch so the leading '!' is consumed.
    if (ch === '!' && text[index + 1] === '[') {
      const match = /^!\[([^\]\n]*)\]\(([^)\s]+)\)/.exec(text.slice(index));
      if (match && isRenderableImageUrl(match[2])) {
        flush();
        out.append(createImageNode(match[2], match[1] || '图片'));
        index += match[0].length;
        continue;
      }
    }

    if (ch === '[') {
      const match = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(text.slice(index));
      if (match) {
        const url = match[2];
        if (isSafeHttpUrl(url)) {
          flush();
          out.append(linkNode(match[1], url));
          index += match[0].length;
          continue;
        }
      }
    }

    if (ch === '*') {
      if (text[index + 1] === '*') {
        const end = text.indexOf('**', index + 2);
        if (end > index + 2) {
          flush();
          const strong = el('strong', { class: 'md__strong' });
          strong.append(inline(text.slice(index + 2, end)));
          out.append(strong);
          index = end + 2;
          continue;
        }
      } else {
        const end = text.indexOf('*', index + 1);
        if (end > index + 1) {
          flush();
          const emphasis = el('em', { class: 'md__em' });
          emphasis.append(inline(text.slice(index + 1, end)));
          out.append(emphasis);
          index = end + 1;
          continue;
        }
      }
    }

    buffer += ch;
    index += 1;
  }

  flush();
  return out;
}

function startsBlock(lines, index) {
  const line = lines[index];
  if (!String(line).trim()) return true;
  return (
    FENCE_RE.test(line) ||
    SINGLE_MATH_DOLLAR_RE.test(line) ||
    SINGLE_MATH_BRACKET_RE.test(line) ||
    (OPEN_MATH_DOLLAR_RE.test(line) && findMathBlockClose(lines, index, OPEN_MATH_DOLLAR_RE) !== -1) ||
    (OPEN_MATH_BRACKET_RE.test(line) && findMathBlockClose(lines, index, CLOSE_MATH_BRACKET_RE) !== -1) ||
    QUOTE_RE.test(line) ||
    LIST_RE.test(line) ||
    HR_RE.test(line) ||
    isStandaloneImageLine(line) ||
    isTableStart(lines, index)
  );
}

/**
 * v42: a line that is nothing but one bare image URL becomes a preview card.
 * Markdown ![](url) is handled inline; this catches agents that just paste a
 * raw .jpg/.png/.webp/.gif URL on its own line.
 */
function isStandaloneImageLine(line) {
  const candidate = String(line == null ? '' : line).trim();
  return isImageFileUrl(candidate) && !/\s/.test(candidate);
}

function fenceNode(code, lang) {
  const language = String(lang || '').replace(/[^\w+#.-]/g, '').slice(0, 24);
  const codeEl = el('code', { text: code });
  if (language) codeEl.dataset.lang = language;
  const copyBtn = el('button', {
    type: 'button',
    class: 'md__code-copy',
    text: '复制',
  });
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(String(code || ''));
      const prev = copyBtn.textContent;
      copyBtn.textContent = '已复制';
      copyBtn.classList.add('copied');
      setTimeout(() => {
        copyBtn.textContent = prev;
        copyBtn.classList.remove('copied');
      }, 1500);
    } catch {
      copyBtn.textContent = '复制失败';
      setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
    }
  });
  const header = el(
    'div',
    { class: 'md__code-head' },
    el('span', { class: 'md__code-lang', text: language || 'text' }),
    copyBtn,
  );
  return el('div', { class: 'md__code-wrap' }, header, el('pre', { class: 'md__pre' }, codeEl));
}

function tableNode(headerCells, separatorCells, rows) {
  const table = el('table', { class: 'md__table' });

  const thead = el('thead');
  const headRow = el('tr');
  headerCells.forEach((cell, column) => {
    headRow.append(
      el(
        'th',
        { class: alignClass(separatorCells[column]), attrs: { scope: 'col' } },
        inline(cell),
      ),
    );
  });
  thead.append(headRow);
  table.append(thead);

  if (rows.length) {
    const tbody = el('tbody');
    for (const row of rows) {
      const tr = el('tr');
      for (let column = 0; column < headerCells.length; column += 1) {
        tr.append(
          el(
            'td',
            { class: alignClass(separatorCells[column]) },
            inline(row[column] === undefined ? '' : row[column]),
          ),
        );
      }
      tbody.append(tr);
    }
    table.append(tbody);
  }

  return el('div', { class: 'md__table-wrap' }, table);
}

function blocks(lines) {
  const out = document.createDocumentFragment();
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];

    if (!String(line).trim()) {
      index += 1;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const rest = fence[1];
      const sameLineClose = rest.indexOf('```');
      if (sameLineClose !== -1) {
        // One-line form: ```code```
        out.append(fenceNode(rest.slice(0, sameLineClose), ''));
        index += 1;
        continue;
      }
      const lang = rest.trim();
      const code = [];
      index += 1;
      while (index < lines.length && !isFenceClose(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1; // consume closing fence
      out.append(fenceNode(code.join('\n'), lang));
      continue;
    }

    const singleMathDollar = SINGLE_MATH_DOLLAR_RE.exec(line);
    if (singleMathDollar && singleMathDollar[1].trim()) {
      out.append(createMathNode(singleMathDollar[1].trim(), true));
      index += 1;
      continue;
    }

    const singleMathBracket = SINGLE_MATH_BRACKET_RE.exec(line);
    if (singleMathBracket && singleMathBracket[1].trim()) {
      out.append(createMathNode(singleMathBracket[1].trim(), true));
      index += 1;
      continue;
    }

    if (OPEN_MATH_DOLLAR_RE.test(line)) {
      const closeIdx = findMathBlockClose(lines, index, OPEN_MATH_DOLLAR_RE);
      if (closeIdx !== -1) {
        const expr = lines.slice(index + 1, closeIdx).join('\n').trim();
        if (expr) out.append(createMathNode(expr, true));
        index = closeIdx + 1;
        continue;
      }
    }

    if (OPEN_MATH_BRACKET_RE.test(line)) {
      const closeIdx = findMathBlockClose(lines, index, CLOSE_MATH_BRACKET_RE);
      if (closeIdx !== -1) {
        const expr = lines.slice(index + 1, closeIdx).join('\n').trim();
        if (expr) out.append(createMathNode(expr, true));
        index = closeIdx + 1;
        continue;
      }
    }

    if (QUOTE_RE.test(line)) {
      const quoted = [];
      while (index < lines.length) {
        const match = QUOTE_RE.exec(lines[index]);
        if (!match) break;
        quoted.push(match[1]);
        index += 1;
      }
      out.append(el('blockquote', { class: 'md__quote' }, blocks(quoted)));
      continue;
    }

    const listMatch = LIST_RE.exec(line);
    if (listMatch) {
      const ordered = /^\d/.test(listMatch[1]);
      const startNum = ordered ? parseInt(listMatch[1], 10) : 1;
      const list = el(ordered ? 'ol' : 'ul', {
        class: 'md__list',
        attrs: ordered && Number.isFinite(startNum) && startNum > 1 ? { start: String(startNum) } : undefined,
      });
      while (index < lines.length) {
        const match = LIST_RE.exec(lines[index]);
        if (!match || /^\d/.test(match[1]) !== ordered) break;
        const item = el('li', { class: 'md__item' });
        item.append(inline(match[2]));
        list.append(item);
        index += 1;
      }
      out.append(list);
      continue;
    }

    if (isTableStart(lines, index)) {
      const headerCells = splitRow(lines[index]);
      const separatorCells = splitRow(lines[index + 1]);
      index += 2;
      const rows = [];
      while (index < lines.length) {
        const row = lines[index];
        if (!String(row).trim() || !String(row).includes('|')) break;
        rows.push(splitRow(row));
        index += 1;
      }
      out.append(tableNode(headerCells, separatorCells, rows));
      continue;
    }

    const hMatch = HEADING_RE.exec(line);
    if (hMatch) {
      const level = Math.min(6, Math.max(1, hMatch[1].length));
      const hEl = el(`h${level}`, { class: `md__h md__h${level}` });
      hEl.append(inline(hMatch[2].trim()));
      out.append(hEl);
      index += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      out.append(el('hr', { class: 'md__hr' }));
      index += 1;
      continue;
    }

    // v42: bare image URL on its own line → image preview card (not a link chip).
    if (isStandaloneImageLine(line)) {
      const url = String(line).trim();
      let name = '图片';
      try {
        name = decodeURIComponent(withoutQuery(url).split('/').pop() || '图片').slice(0, 120);
      } catch {
        /* keep fallback */
      }
      out.append(
        el(
          'figure',
          { class: 'md__image-card v42-image-card' },
          createImageNode(url, name, 'md__img md__img--card'),
          el('figcaption', { class: 'md__image-card__caption', text: name }),
        ),
      );
      index += 1;
      continue;
    }

    const paragraph = [];
    while (index < lines.length && String(lines[index]).trim() && !startsBlock(lines, index)) {
      paragraph.push(lines[index]);
      index += 1;
    }
    if (!paragraph.length) {
      // Defensive: always consume at least one line so the loop terminates.
      paragraph.push(line);
      index += 1;
    }
    const p = el('p', { class: 'md__p' });
    p.append(inline(paragraph.join('\n')));
    out.append(p);
  }

  return out;
}

/**
 * Render a markdown string into a DOM element (a `<div class="md">`).
 * Supports paragraphs, **bold**, *italic*, `inline code`, fenced code
 * blocks, ordered/unordered lists, pipe tables, block quotes, http(s)-only
 * links, inline ![alt](url) images and bare image-URL preview cards.
 * Everything else is treated as plain text.
 */
export function renderMarkdown(text) {
  const source = String(text === null || text === undefined ? '' : text).replace(/\r\n?/g, '\n');
  const root = el('div', { class: 'md' });
  root.append(blocks(source.split('\n')));
  return root;
}
