// mirror-gateway/page-locator.js
//
// Semantic / visual dual-channel page locating (v48).
//
// The page side lives in `pageRuntime`, a self-contained function that is
// serialized with Function#toString and evaluated through CDP
// Runtime.evaluate. It never runs page-provided JS callbacks (no eval, no
// inline handlers): it only reads layout/text and, for fill, sets values with
// the native setter + input/change events.
//
// Read-only operations (locate / resolve / hit / verify) collect interactive
// elements, normalize their text/role/label/placeholder/rect, and return
// either one unique match or a candidate list. Actions are executed with real
// CDP mouse events in `runClickAction`; `runFillAction` clicks/focuses the
// target, sets the value natively, and falls back to Input.insertText.
//
// No npm dependencies; works in Node >= 24 and Chromium.

import { validateNavigationUrl } from './input-validator.js';

const MAX_LOCATE_LIMIT = 80;
const DEFAULT_LOCATE_LIMIT = 30;
const SCROLL_SETTLE_MS = 80;
const EVALUATE_TIMEOUT_MS = 15000;
const LOCATE_SCAN_LIMIT = 500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Page-side runtime (serialized into Runtime.evaluate expressions)
// ---------------------------------------------------------------------------

function pageRuntime(opts) {
  opts = opts || {};
  var MAX_SCAN = 500;
  var INTERACTIVE_SELECTOR = [
    'a',
    'button',
    'input',
    'textarea',
    'select',
    'summary',
    'label',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="combobox"]',
    '[onclick]',
    '[tabindex]',
    '[contenteditable="true"]',
    '[contenteditable=""]',
  ].join(',');
  var FOLD_SELECTOR = [
    'a[href]',
    'button',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[onclick]',
    '[contenteditable="true"]',
    '[contenteditable=""]',
  ].join(',');

  // v50: stable element references (`e12`) and a page snapshot signature live
  // in the page's own JS context. Refs map to real DOM nodes (WeakMap) so a
  // re-rendered/replaced element can never be mistaken for the old one.
  var REF_STORE_KEY = '__mirrorLocatorRefs_v1';

  function refStore() {
    var store = null;
    try { store = globalThis[REF_STORE_KEY]; } catch (e) { store = null; }
    if (!store || typeof store !== 'object' || !store.byRef || !store.byEl) {
      store = {
        next: 1,
        instanceId: Math.random().toString(36).slice(2) + Date.now().toString(36),
        byRef: new Map(),
        byEl: new WeakMap(),
      };
      try { globalThis[REF_STORE_KEY] = store; } catch (e) { /* ignore */ }
    }
    return store;
  }

  function refOf(el) {
    if (!el || el.nodeType !== 1) return '';
    var store = refStore();
    var existing = store.byEl.get(el);
    if (existing) return existing;
    var ref = 'e' + (store.next++);
    store.byEl.set(el, ref);
    store.byRef.set(ref, el);
    if (store.byRef.size > 4000) {
      var dead = [];
      store.byRef.forEach(function (node, key) {
        if (!node || node.isConnected === false) dead.push(key);
      });
      for (var i = 0; i < dead.length; i += 1) store.byRef.delete(dead[i]);
    }
    return ref;
  }

  function refEl(ref) {
    if (!ref) return null;
    var store = refStore();
    var el = store.byRef.get(String(ref));
    if (!el || el.isConnected === false) return null;
    return el;
  }

  function signatureOf(collected) {
    var store = refStore();
    // Scroll-invariant: sort by document order and keep inViewport out of the
    // fingerprint, so scrolling an element into view (for a click) does not
    // look like a page change. The truncation marker + overflow digest cover
    // candidates beyond MAX_SCAN, which are not part of the returned pairs but
    // must still invalidate old refs when the page changes (P2-7).
    var ordered = collected.pairs.slice().sort(function (a, b) {
      try { return docCompare(a.el, b.el); } catch (e) { return 0; }
    });
    var parts = [store.instanceId, String(location.href || ''), String(document.title || '')];
    for (var i = 0; i < ordered.length; i += 1) {
      var r = ordered[i].rec;
      parts.push([
        r.ref, r.tag, r.role, r.type, r.text, r.label, r.ariaLabel,
        r.name, r.placeholder, r.href, r.selector,
        r.disabled ? '1' : '0',
      ].join('\u0001'));
    }
    parts.push('truncated=' + (collected.truncated ? '1' : '0') + ':' + collected.scanned);
    if (collected.overflow) parts.push('overflow=' + collected.overflow);
    var str = parts.join('\u0002');
    var hash = 2166136261;
    for (var j = 0; j < str.length; j += 1) {
      hash ^= str.charCodeAt(j);
      hash = Math.imul(hash, 16777619);
    }
    return 's' + (hash >>> 0).toString(16) + '-' + collected.pairs.length;
  }

  function pageSignature() {
    return signatureOf(collectAll());
  }

  function norm(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function fold(value) {
    return norm(value).toLowerCase();
  }

  function pageInfo() {
    return {
      url: String(location.href || '').slice(0, 2000),
      title: String(document.title || '').slice(0, 300),
    };
  }

  function viewportInfo() {
    return {
      width: Number(window.innerWidth) || 0,
      height: Number(window.innerHeight) || 0,
    };
  }

  function rectOf(el) {
    var r = el.getBoundingClientRect();
    return {
      x: Math.round(Number(r.left) * 100) / 100,
      y: Math.round(Number(r.top) * 100) / 100,
      width: Math.round(Number(r.width) * 100) / 100,
      height: Math.round(Number(r.height) * 100) / 100,
    };
  }

  function inViewportRect(r) {
    var vw = Number(window.innerWidth) || 0;
    var vh = Number(window.innerHeight) || 0;
    return r.width > 0 && r.height > 0
      && r.x + r.width > 0 && r.y + r.height > 0
      && r.x < vw && r.y < vh;
  }

  function isHidden(el) {
    if (!el || el.nodeType !== 1) return true;
    try {
      if (el.closest && el.closest('[aria-hidden="true"]')) return true;
    } catch (e) {
      // ignore
    }
    var cs = null;
    try {
      cs = window.getComputedStyle(el);
    } catch (e) {
      return false;
    }
    if (!cs) return false;
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
    if (cs.pointerEvents === 'none') return true;
    if (cs.opacity !== '' && Number(cs.opacity) === 0) return true;
    return false;
  }

  function isDisabled(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    try {
      if (el.matches && el.matches(':disabled')) return true;
    } catch (e) {
      // ignore
    }
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    if (el.hasAttribute && el.hasAttribute('disabled')) return true;
    if (el.hasAttribute && el.hasAttribute('readonly')
      && (tag === 'input' || tag === 'textarea')) return true;
    return false;
  }

  function typeOf(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag !== 'input') return '';
    return String((el.getAttribute && el.getAttribute('type')) || 'text').toLowerCase();
  }

  function roleOf(el) {
    var explicit = el.getAttribute && el.getAttribute('role');
    if (explicit && String(explicit).trim()) return String(explicit).trim().toLowerCase();
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    var type = typeOf(el);
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'input') {
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
      if (type === 'hidden') return 'hidden';
      if (type === 'range') return 'slider';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'label') return 'label';
    if (el.isContentEditable) return 'textbox';
    if (el.hasAttribute && el.hasAttribute('onclick')) return 'button';
    return 'generic';
  }

  function textOf(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    var type = typeOf(el);
    var value = '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset') && el.value) {
        value = el.value;
      }
      if (!value) {
        value = el.getAttribute('aria-label') || el.getAttribute('title')
          || el.getAttribute('placeholder') || '';
      }
    } else {
      value = el.innerText || el.textContent || '';
      if (!norm(value)) {
        value = el.getAttribute('aria-label') || el.getAttribute('title')
          || el.getAttribute('placeholder') || '';
      }
    }
    return norm(value).slice(0, 120);
  }

  function labelTextOf(el) {
    var parts = [];
    function add(value) {
      var n = norm(value);
      if (n && parts.indexOf(n) < 0) parts.push(n);
    }
    try {
      if (el.labels && el.labels.length) {
        for (var i = 0; i < el.labels.length; i++) {
          add(el.labels[i].innerText || el.labels[i].textContent || '');
        }
      }
    } catch (e) {
      // ignore
    }
    add(el.getAttribute && el.getAttribute('aria-label'));
    var labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      var ids = String(labelledBy).split(/\s+/);
      for (var j = 0; j < ids.length; j++) {
        try {
          var node = document.getElementById(ids[j]);
          if (node) add(node.innerText || node.textContent || '');
        } catch (e) {
          // ignore
        }
      }
    }
    try {
      var wrapping = el.parentElement && el.parentElement.closest ? el.parentElement.closest('label') : null;
      if (wrapping) add(wrapping.innerText || wrapping.textContent || '');
    } catch (e) {
      // ignore
    }
    if (!parts.length) add(el.getAttribute && el.getAttribute('title'));
    return norm(parts.join(' ')).slice(0, 200);
  }

  function cssEscape(value) {
    try {
      if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(value));
    } catch (e) {
      // ignore
    }
    return String(value).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  }

  function uniqueSelector(el) {
    if (el.id) {
      var byId = '#' + cssEscape(el.id);
      try {
        var idMatches = document.querySelectorAll(byId);
        if (idMatches.length === 1 && idMatches[0] === el) return byId;
      } catch (e) {
        // ignore
      }
    }
    var attrs = ['data-testid', 'data-test', 'data-cy', 'name', 'aria-label'];
    for (var a = 0; a < attrs.length; a++) {
      var attr = attrs[a];
      var value = el.getAttribute && el.getAttribute(attr);
      if (!value) continue;
      var escaped = String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      var byAttr = '[' + attr + '="' + escaped + '"]';
      try {
        var attrMatches = document.querySelectorAll(byAttr);
        if (attrMatches.length === 1 && attrMatches[0] === el) return byAttr;
      } catch (e) {
        // ignore
      }
    }
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 12) {
      var tag = cur.tagName.toLowerCase();
      var index = 1;
      var sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) index += 1;
        sib = sib.previousElementSibling;
      }
      parts.unshift(tag + ':nth-of-type(' + index + ')');
      var path = parts.join(' > ');
      try {
        var matches = document.querySelectorAll(path);
        if (matches.length === 1 && matches[0] === el) return path;
      } catch (e) {
        // ignore
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return parts.length ? ('html > ' + parts.join(' > ')) : '';
  }

  function clickableRep(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return el;
    if (el.isContentEditable) return el;
    var cur = el;
    var depth = 0;
    while (cur && cur.parentElement && depth < 5) {
      var parent = cur.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) break;
      var parentTag = parent.tagName ? parent.tagName.toLowerCase() : '';
      if (parentTag === 'label') break;
      var matches = false;
      try {
        matches = parent.matches(FOLD_SELECTOR);
      } catch (e) {
        matches = false;
      }
      if (!matches) break;
      cur = parent;
      depth += 1;
    }
    return cur;
  }

  function docCompare(a, b) {
    if (a === b) return 0;
    try {
      var pos = a.compareDocumentPosition(b);
      if (pos & 4) return -1; // b follows a
      if (pos & 2) return 1; // b precedes a
    } catch (e) {
      // ignore
    }
    return 0;
  }

  function buildRecord(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    var rect = rectOf(el);
    var href = '';
    if (tag === 'a' && el.href) href = String(el.href).slice(0, 1000);
    return {
      ref: refOf(el),
      tag: tag,
      role: roleOf(el),
      type: typeOf(el),
      text: textOf(el),
      label: labelTextOf(el),
      ariaLabel: el.getAttribute ? norm(el.getAttribute('aria-label') || '').slice(0, 200) : '',
      name: el.getAttribute ? norm(el.getAttribute('name') || '').slice(0, 200) : '',
      placeholder: el.getAttribute ? norm(el.getAttribute('placeholder') || '').slice(0, 200) : '',
      href: href,
      selector: uniqueSelector(el),
      rect: rect,
      disabled: isDisabled(el),
      inViewport: inViewportRect(rect),
    };
  }

  function withIndex(record, index) {
    if (!record) return record;
    record.index = index;
    return record;
  }

  function collectAll() {
    var seen = new Map();
    function consider(el) {
      if (!el || el.nodeType !== 1) return;
      var tag = el.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body' || tag === 'script' || tag === 'style'
        || tag === 'noscript' || tag === 'template') return;
      if (tag === 'label' && el.querySelector && el.querySelector('input,select,textarea')) return;
      var rep = clickableRep(el);
      if (seen.has(rep)) return;
      if (isHidden(rep)) return;
      var r = rep.getBoundingClientRect();
      if (!r || r.width < 2 || r.height < 2) return;
      seen.set(rep, true);
    }

    var nodes = document.querySelectorAll(INTERACTIVE_SELECTOR);
    for (var i = 0; i < nodes.length; i += 1) consider(nodes[i]);

    if (seen.size < MAX_SCAN * 2) {
      var all = document.querySelectorAll('body *');
      var limit = Math.min(all.length, 4000);
      for (var j = 0; j < limit; j += 1) {
        var el = all[j];
        var tag = el.tagName ? el.tagName.toLowerCase() : '';
        if (tag === 'html' || tag === 'body') continue;
        var rep = clickableRep(el);
        if (seen.has(rep)) continue;
        var cs = null;
        try {
          cs = window.getComputedStyle(el);
        } catch (e) {
          continue;
        }
        if (!cs || cs.cursor !== 'pointer') continue;
        if (!textOf(el)) continue;
        consider(el);
      }
    }

    var allReps = Array.from(seen.keys());
    var scanned = allReps.length;
    var truncated = scanned > MAX_SCAN;
    var reps = truncated ? allReps.slice(0, MAX_SCAN) : allReps;
    var enabledScanned = 0;
    if (truncated) {
      for (var di = 0; di < allReps.length; di += 1) {
        if (!isDisabled(allReps[di])) enabledScanned += 1;
      }
    }

    var pairs = [];
    for (var k = 0; k < reps.length; k += 1) {
      var record = buildRecord(reps[k]);
      pairs.push({ el: reps[k], rec: record });
    }
    pairs.sort(function (a, b) {
      if (a.rec.inViewport !== b.rec.inViewport) return a.rec.inViewport ? -1 : 1;
      return docCompare(a.el, b.el);
    });

    // Cheap digest of the overflow candidates so the page signature notices
    // changes after the MAX_SCAN cutoff. Only computed on truncated pages.
    var overflow = '';
    if (truncated) {
      var oh = 2166136261;
      for (var oi = MAX_SCAN; oi < allReps.length; oi += 1) {
        var oe = allReps[oi];
        var otag = oe.tagName ? oe.tagName.toLowerCase() : '';
        var otext = '';
        try { otext = norm(oe.textContent || '').slice(0, 120); } catch (e2) { otext = ''; }
        var otoken = [
          otag, oe.id || '',
          (oe.getAttribute && oe.getAttribute('role')) || '',
          (oe.getAttribute && oe.getAttribute('aria-label')) || '',
          (oe.getAttribute && oe.getAttribute('name')) || '',
          (oe.getAttribute && oe.getAttribute('placeholder')) || '',
          (oe.getAttribute && oe.getAttribute('href')) || '',
          otext,
          (oe.disabled || (oe.getAttribute && oe.getAttribute('aria-disabled') === 'true')) ? '1' : '0',
        ].join('\u0001');
        for (var oj = 0; oj < otoken.length; oj += 1) {
          oh ^= otoken.charCodeAt(oj);
          oh = Math.imul(oh, 16777619);
        }
        oh ^= 2;
        oh = Math.imul(oh, 16777619);
      }
      overflow = 'o' + (oh >>> 0).toString(16) + '-' + (allReps.length - MAX_SCAN);
    }
    return {
      pairs: pairs,
      truncated: truncated,
      scanned: scanned,
      enabledScanned: enabledScanned,
      overflow: overflow,
    };
  }

  function roleMatches(want, el) {
    var w = fold(want);
    var r = roleOf(el);
    if (!w) return false;
    if (w === r) return true;
    if (w === 'textbox' || w === 'text' || w === 'input') {
      return r === 'textbox' || r === 'searchbox';
    }
    if (w === 'combobox' || w === 'select') return r === 'combobox';
    if (w === 'button' || w === 'link' || w === 'checkbox' || w === 'radio'
      || w === 'tab' || w === 'menuitem' || w === 'searchbox') return r === w;
    return false;
  }

  function isFillableEl(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    var type = typeOf(el);
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
      if (type === 'checkbox' || type === 'radio' || type === 'file' || type === 'button'
        || type === 'submit' || type === 'reset' || type === 'image' || type === 'hidden') return false;
      return true;
    }
    if (el.isContentEditable) return true;
    var role = roleOf(el);
    return role === 'textbox' || role === 'searchbox' || role === 'combobox';
  }

  function fillableFrom(el) {
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      if (isFillableEl(cur)) return cur;
      cur = cur.parentElement;
      depth += 1;
    }
    return null;
  }

  function nonFillableError(el) {
    return {
      ok: false,
      error: 'FILL_FAILED',
      message: '目标元素不可填写（<' + (el.tagName || '').toLowerCase() + '> role=' + roleOf(el) + '）',
    };
  }

  function pageEnvelope(extra) {
    var out = extra || {};
    out.page = pageInfo();
    out.viewport = viewportInfo();
    return out;
  }

  function selectResult(el, byLabel) {
    if (isDisabled(el)) {
      return pageEnvelope({
        ok: false,
        error: 'ELEMENT_DISABLED',
        element: withIndex(buildRecord(el), 0),
      });
    }
    if (opts.scroll) {
      try {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      } catch (e) {
        try {
          el.scrollIntoView();
        } catch (e2) {
          // ignore
        }
      }
    }
    return pageEnvelope({
      ok: true,
      found: true,
      by: byLabel || 'selector',
      element: withIndex(buildRecord(el), 0),
    });
  }

  function locateOp() {
    var collected = collectAll();
    var signature = signatureOf(collected);
    var elements = [];
    for (var i = 0; i < collected.pairs.length; i += 1) {
      var pair = collected.pairs[i];
      if (pair.rec.disabled) continue;
      withIndex(pair.rec, elements.length);
      elements.push(pair.rec);
    }
    return {
      ok: true,
      page: pageInfo(),
      viewport: viewportInfo(),
      elements: elements,
      total: collected.truncated ? collected.enabledScanned : elements.length,
      truncated: Boolean(collected.truncated),
      signature: signature,
    };
  }

  function resolveOp() {
    var page = pageInfo();
    var viewport = viewportInfo();
    var by = opts.by ? String(opts.by).toLowerCase() : '';
    var hasNth = typeof opts.nth === 'number' && isFinite(opts.nth);
    var nth = hasNth ? Math.floor(opts.nth) : null;

    if (by === 'ref') {
      var refKey = opts.ref == null ? '' : String(opts.ref);
      if (!refKey) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: '' });
      var refNode = refEl(refKey);
      if (!refNode) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: refKey });
      if (isHidden(refNode)) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: refKey });
      var refRect = refNode.getBoundingClientRect();
      if (!refRect || refRect.width < 2 || refRect.height < 2) {
        return pageEnvelope({ ok: false, error: 'STALE_REF', ref: refKey });
      }
      return selectResult(refNode, 'ref');
    }

    if (by === 'point') {
      var p = opts.point || {};
      var x = Number(p.x);
      var y = Number(p.y);
      if (!isFinite(x) || !isFinite(y) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) {
        return pageEnvelope({
          ok: false,
          error: 'POINT_OUT_OF_BOUNDS',
          point: { x: isFinite(x) ? x : 0, y: isFinite(y) ? y : 0 },
        });
      }
      var hit = document.elementFromPoint(x, y);
      if (opts.forFill) {
        var fillable = hit ? fillableFrom(hit) : null;
        if (!fillable) {
          return pageEnvelope({ ok: false, error: 'NO_MATCH', point: { x: x, y: y } });
        }
        hit = fillable;
      }
      var elapsed = null;
      try {
        elapsed = hit ? buildRecord(hit) : null;
      } catch (e) {
        elapsed = null;
      }
      return pageEnvelope({
        ok: true,
        found: true,
        by: 'point',
        point: { x: x, y: y },
        element: elapsed ? withIndex(elapsed, 0) : null,
      });
    }

    if (!by) {
      var selector = String(opts.selector == null ? '' : opts.selector);
      if (!selector.trim()) return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
      var selected = null;
      try {
        selected = document.querySelector(selector);
      } catch (e) {
        return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR', message: '无效的 CSS 选择器' });
      }
      if (!selected) return pageEnvelope({ ok: false, error: 'NO_MATCH', candidates: [] });
      if (isHidden(selected)) {
        return pageEnvelope({ ok: false, error: 'NO_MATCH', message: 'selector 匹配到的元素不可见', candidates: [] });
      }
      var selRect = selected.getBoundingClientRect();
      if (selRect.width < 2 || selRect.height < 2) {
        return pageEnvelope({ ok: false, error: 'NO_MATCH', message: 'selector 匹配到的元素尺寸为 0', candidates: [] });
      }
      return selectResult(selected, 'selector');
    }

    var collected = collectAll();
    var pairs = collected.pairs;
    var matches = [];
    var targetText = '';

    function filterField(field, value) {
      var q = fold(value);
      if (!q) return [];
      var exact = [];
      var contains = [];
      for (var i = 0; i < pairs.length; i += 1) {
        var rec = pairs[i].rec;
        // Visible text for a form control is its label as much as its
        // placeholder/aria-label, so by=text matches both text and label.
        var values = field === 'text'
          ? [fold(rec.text || ''), fold(rec.label || '')]
          : [fold(rec[field] || '')];
        var isExact = values.some(function (v) { return v === q; });
        if (isExact) {
          exact.push(pairs[i]);
          continue;
        }
        var isContains = values.some(function (v) { return v && v.indexOf(q) >= 0; });
        if (isContains) contains.push(pairs[i]);
      }
      return exact.length ? exact : contains;
    }

    function pairText(pair) {
      return fold([pair.rec.text, pair.rec.label, pair.rec.name, pair.rec.placeholder].join(' '));
    }

    function similar() {
      var q = fold(targetText);
      var scored = pairs.map(function (pair) {
        var hay = pairText(pair);
        var score = 0;
        if (q && hay.indexOf(q) >= 0) score += 5;
        if (q && pair.rec.text && q.indexOf(fold(pair.rec.text)) >= 0) score += 3;
        if (q && hay && hay.charAt(0) === q.charAt(0)) score += 1;
        if (pair.rec.inViewport) score += 0.5;
        return { pair: pair, score: score };
      });
      scored.sort(function (a, b) { return b.score - a.score; });
      return scored.slice(0, 8).map(function (item, i) {
        return withIndex(item.pair.rec, i);
      });
    }

    if (by === 'text' || by === 'label' || by === 'placeholder' || by === 'name') {
      var field = by === 'text' ? 'text' : by;
      var rawTarget;
      if (by === 'text') {
        rawTarget = opts.text != null && String(opts.text).length
          ? opts.text
          : (opts.locatorText != null ? opts.locatorText : '');
      } else {
        rawTarget = opts[by];
      }
      targetText = String(rawTarget == null ? '' : rawTarget);
      if (norm(targetText)) matches = filterField(field, targetText);
    } else if (by === 'role') {
      var want = opts.role == null ? '' : String(opts.role);
      if (!norm(want)) return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
      var roleHits = pairs.filter(function (pair) { return roleMatches(want, pair.el); });
      var roleText = opts.text != null && String(opts.text).trim()
        ? String(opts.text)
        : (opts.locatorText != null && String(opts.locatorText).trim() ? String(opts.locatorText) : '');
      if (norm(roleText)) {
        targetText = String(roleText);
        var q = fold(roleText);
        var exact = roleHits.filter(function (pair) { return fold(pair.rec.text) === q; });
        if (exact.length) {
          matches = exact;
        } else {
          matches = roleHits.filter(function (pair) { return fold(pair.rec.text).indexOf(q) >= 0; });
        }
      } else {
        targetText = want;
        matches = roleHits;
      }
    } else {
      return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
    }

    if (opts.forFill) {
      matches = matches.filter(function (pair) { return isFillableEl(pair.el); });
    }

    if (!matches.length) {
      return pageEnvelope({
        ok: false,
        error: 'NO_MATCH',
        candidates: similar(),
        matchCount: 0,
      });
    }

    if (nth === null) {
      if (matches.length > 1) {
        return pageEnvelope({
          ok: false,
          error: 'AMBIGUOUS',
          matchCount: matches.length,
          candidates: matches.slice(0, 20).map(function (pair, i) {
            return withIndex(pair.rec, i);
          }),
        });
      }
      return selectResult(matches[0].el, by);
    }

    if (nth < 0 || nth >= matches.length) {
      return pageEnvelope({
        ok: false,
        error: 'NTH_OUT_OF_RANGE',
        matchCount: matches.length,
        candidates: matches.slice(0, 20).map(function (pair, i) {
          return withIndex(pair.rec, i);
        }),
      });
    }
    return selectResult(matches[nth].el, by);
  }

  function hitTestOp() {
    var peRef = opts.ref != null ? String(opts.ref) : '';
    var selector = String(opts.selector == null ? '' : opts.selector);
    var page = pageInfo();
    var viewport = viewportInfo();
    var el = null;
    if (peRef) {
      el = refEl(peRef);
      if (!el) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: peRef });
    } else {
      try {
        el = document.querySelector(selector);
      } catch (e) {
        return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
      }
      if (!el) return pageEnvelope({ ok: false, error: 'NO_MATCH', candidates: [] });
    }
    if (isDisabled(el)) {
      if (peRef) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: peRef });
      return pageEnvelope({
        ok: false,
        error: 'ELEMENT_DISABLED',
        element: withIndex(buildRecord(el), 0),
      });
    }
    if (isHidden(el)) {
      if (peRef) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: peRef });
      return pageEnvelope({
        ok: false,
        error: 'OBSCURED',
        element: withIndex(buildRecord(el), 0),
        obscurer: null,
        message: '元素当前不可见',
      });
    }
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) {
      if (peRef) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: peRef });
      return pageEnvelope({
        ok: false,
        error: 'OBSCURED',
        element: withIndex(buildRecord(el), 0),
        obscurer: null,
        message: '元素尺寸为 0',
      });
    }
    var points = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + r.width * 0.25, r.top + r.height * 0.25],
      [r.left + r.width * 0.75, r.top + r.height * 0.25],
      [r.left + r.width * 0.25, r.top + r.height * 0.75],
      [r.left + r.width * 0.75, r.top + r.height * 0.75],
      [r.left + r.width / 2, r.top + r.height * 0.1],
      [r.left + r.width / 2, r.top + r.height * 0.9],
    ];
    var firstHit = null;
    for (var i = 0; i < points.length; i += 1) {
      var x = points[i][0];
      var y = points[i][1];
      if (!(x >= 0 && y >= 0 && x < viewport.width && y < viewport.height)) continue;
      if (x !== x || y !== y) continue;
      var top = document.elementFromPoint(x, y);
      if (!top) continue;
      if (firstHit === null) firstHit = top;
      if (top === el || el.contains(top)) {
        return pageEnvelope({
          ok: true,
          hit: true,
          point: {
            x: Math.round(x * 100) / 100,
            y: Math.round(y * 100) / 100,
          },
          rect: rectOf(el),
          element: withIndex(buildRecord(el), 0),
        });
      }
    }
    var obscurer = firstHit;
    if (!obscurer) {
      try {
        obscurer = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      } catch (e) {
        obscurer = null;
      }
    }
    return pageEnvelope({
      ok: false,
      error: 'OBSCURED',
      obscurer: obscurer ? withIndex(buildRecord(obscurer), 0) : null,
      element: withIndex(buildRecord(el), 0),
      point: {
        x: Math.round((r.left + r.width / 2) * 100) / 100,
        y: Math.round((r.top + r.height / 2) * 100) / 100,
      },
    });
  }

  function focusOp() {
    var foRef = opts.ref != null ? String(opts.ref) : '';
    var selector = String(opts.selector == null ? '' : opts.selector);
    var el = null;
    if (foRef) {
      el = refEl(foRef);
      if (!el) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: foRef });
    } else {
      try {
        el = document.querySelector(selector);
      } catch (e) {
        return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
      }
      if (!el) return pageEnvelope({ ok: false, error: 'NO_MATCH', candidates: [] });
    }
    if (opts.scroll) {
      try {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      } catch (e) {
        // ignore
      }
    }
    try {
      el.focus({ preventScroll: true });
    } catch (e) {
      try {
        el.focus();
      } catch (e2) {
        // ignore
      }
    }
    if (opts.select) {
      try {
        if (el.isContentEditable) {
          var range = document.createRange();
          range.selectNodeContents(el);
          var selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        } else if (typeof el.select === 'function') {
          el.select();
        }
      } catch (e) {
        // ignore
      }
    }
    var active = document.activeElement;
    var focused = active === el || (el.contains && active && el.contains(active));
    return pageEnvelope({
      ok: true,
      focused: Boolean(focused),
      tag: el.tagName.toLowerCase(),
    });
  }

  function fillOp() {
    var fiRef = opts.ref != null ? String(opts.ref) : '';
    var selector = String(opts.selector == null ? '' : opts.selector);
    var value = String(opts.value == null ? '' : opts.value);
    var el = null;
    if (fiRef) {
      el = refEl(fiRef);
      if (!el) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: fiRef });
      if (isHidden(el)) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: fiRef });
    } else {
      try {
        el = document.querySelector(selector);
      } catch (e) {
        return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
      }
      if (!el) return pageEnvelope({ ok: false, error: 'NO_MATCH', candidates: [] });
    }
    if (isDisabled(el)) {
      return pageEnvelope({
        ok: false,
        error: 'ELEMENT_DISABLED',
        element: withIndex(buildRecord(el), 0),
      });
    }
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    var type = typeOf(el);

    if (tag === 'select') {
      try {
        el.focus();
      } catch (e) {
        // ignore
      }
      var selectProto = window.HTMLSelectElement && window.HTMLSelectElement.prototype;
      var selectDesc = selectProto ? Object.getOwnPropertyDescriptor(selectProto, 'value') : null;
      try {
        if (selectDesc && selectDesc.set) selectDesc.set.call(el, value);
        else el.value = value;
      } catch (e) {
        // ignore
      }
      try {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {
        // ignore
      }
      return pageEnvelope({
        ok: true,
        tag: tag,
        matched: String(el.value == null ? '' : el.value).indexOf(value) >= 0,
        length: value.length,
      });
    }

    if (tag === 'input' || tag === 'textarea') {
      if (tag === 'input' && (type === 'checkbox' || type === 'radio' || type === 'file'
        || type === 'button' || type === 'submit' || type === 'reset' || type === 'image'
        || type === 'hidden')) {
        return pageEnvelope({
          ok: false,
          error: 'FILL_FAILED',
          message: '该输入类型不支持 fill（type=' + type + '）',
        });
      }
      try {
        el.focus();
      } catch (e) {
        // ignore
      }
      var proto = tag === 'textarea'
        ? (window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype)
        : (window.HTMLInputElement && window.HTMLInputElement.prototype);
      var desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      try {
        if (desc && desc.set) desc.set.call(el, value);
        else el.value = value;
      } catch (e) {
        try {
          el.value = value;
        } catch (e2) {
          // ignore
        }
      }
      try {
        el.dispatchEvent(new InputEvent('input', {
          bubbles: true, cancelable: false, inputType: 'insertText', data: value,
        }));
      } catch (e) {
        try {
          el.dispatchEvent(new Event('input', { bubbles: true }));
        } catch (e2) {
          // ignore
        }
      }
      try {
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {
        // ignore
      }
      return pageEnvelope({
        ok: true,
        tag: tag,
        matched: String(el.value == null ? '' : el.value).indexOf(value) >= 0,
        length: value.length,
      });
    }

    if (el.isContentEditable || (el.getAttribute && el.getAttribute('contenteditable') === 'true')) {
      try {
        el.focus();
      } catch (e) {
        // ignore
      }
      try {
        el.textContent = value;
      } catch (e) {
        // ignore
      }
      try {
        el.dispatchEvent(new InputEvent('input', {
          bubbles: true, cancelable: false, inputType: 'insertText', data: value,
        }));
      } catch (e) {
        try {
          el.dispatchEvent(new Event('input', { bubbles: true }));
        } catch (e2) {
          // ignore
        }
      }
      try {
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {
        // ignore
      }
      var actual = String(el.textContent || '');
      return pageEnvelope({
        ok: true,
        tag: tag,
        matched: actual.indexOf(value) >= 0,
        length: value.length,
      });
    }

    return nonFillableError(el);
  }

  function verifyOp() {
    var veRef = opts.ref != null ? String(opts.ref) : '';
    var selector = String(opts.selector == null ? '' : opts.selector);
    var value = String(opts.value == null ? '' : opts.value);
    var el = null;
    if (veRef) {
      el = refEl(veRef);
      if (!el) return pageEnvelope({ ok: false, error: 'STALE_REF', ref: veRef });
    } else {
      try {
        el = document.querySelector(selector);
      } catch (e) {
        return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
      }
      if (!el) return pageEnvelope({ ok: false, error: 'NO_MATCH', candidates: [] });
    }
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    var actual;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      actual = String(el.value == null ? '' : el.value);
    } else {
      actual = String(el.textContent || '');
    }
    return pageEnvelope({
      ok: true,
      matched: actual.indexOf(value) >= 0,
      tag: tag,
    });
  }

  switch (opts.op) {
    case 'locate':
      return locateOp();
    case 'resolve': {
      var resolved = resolveOp();
      if (resolved && resolved.ok === false && resolved.found === undefined) resolved.found = false;
      if (resolved && resolved.error === 'AMBIGUOUS') resolved.ambiguous = true;
      // Signature computation is a full-page scan, so only do it when the
      // caller explicitly needs it for a STALE_REF check (P2-14).
      if (resolved && typeof resolved === 'object' && opts.signatureCheck === true
        && !resolved.signature) {
        try {
          resolved.signature = pageSignature();
        } catch (e) {
          // ignore
        }
      }
      return resolved;
    }
    case 'hit': {
      var hitRes = hitTestOp();
      if (hitRes && typeof hitRes === 'object' && (opts.ref != null || opts.signatureCheck)) {
        try {
          if (!hitRes.signature) hitRes.signature = pageSignature();
        } catch (e) {
          // ignore
        }
      }
      return hitRes;
    }
    case 'focus':
      return focusOp();
    case 'fill':
      return fillOp();
    case 'verify':
      return verifyOp();
    default:
      return pageEnvelope({ ok: false, error: 'EVALUATION_FAILED', message: 'unknown op' });
  }
}

const PAGE_RUNTIME_SOURCE = pageRuntime.toString();

function runtimeExpression(options) {
  return `(${PAGE_RUNTIME_SOURCE})(${JSON.stringify(options || {})})`;
}

// Self-contained IIFE that lists visible interactive elements in the active tab.
export const LOCATE_EXPRESSION = `(function(){return (${PAGE_RUNTIME_SOURCE})({op:'locate'});})()`;

export function buildResolveExpression(options = {}) {
  return runtimeExpression({ op: 'resolve', ...options });
}

export function buildHitTestExpression(selector, refOrOptions) {
  const options = { op: 'hit', selector: String(selector == null ? '' : selector) };
  if (typeof refOrOptions === 'string' && refOrOptions) {
    options.ref = refOrOptions;
    options.signatureCheck = true;
  } else if (refOrOptions && typeof refOrOptions === 'object') {
    if (typeof refOrOptions.ref === 'string' && refOrOptions.ref) options.ref = refOrOptions.ref;
    if (refOrOptions.signatureCheck) options.signatureCheck = true;
  }
  return runtimeExpression(options);
}

export function buildFocusExpression(selector, { select = false, scroll = false, ref = '' } = {}) {
  const options = {
    op: 'focus',
    selector: String(selector == null ? '' : selector),
    select: Boolean(select),
    scroll: Boolean(scroll),
  };
  if (typeof ref === 'string' && ref) options.ref = ref;
  return runtimeExpression(options);
}

export function buildFillExpression(selector, value, ref = '') {
  const options = {
    op: 'fill',
    selector: String(selector == null ? '' : selector),
    value: String(value == null ? '' : value),
  };
  if (typeof ref === 'string' && ref) options.ref = ref;
  return runtimeExpression(options);
}

export function buildVerifyExpression(selector, value, ref = '') {
  const options = {
    op: 'verify',
    selector: String(selector == null ? '' : selector),
    value: String(value == null ? '' : value),
  };
  if (typeof ref === 'string' && ref) options.ref = ref;
  return runtimeExpression(options);
}

// ---------------------------------------------------------------------------
// Node-side helpers
// ---------------------------------------------------------------------------

function clampLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_LOCATE_LIMIT;
  return Math.min(MAX_LOCATE_LIMIT, Math.max(1, Math.floor(n)));
}

function safeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function safeText(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function sanitizeElement(raw, fallbackIndex = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const rect = raw.rect && typeof raw.rect === 'object' ? raw.rect : {};
  const index = Number.isInteger(raw.index) ? raw.index : fallbackIndex;
  return {
    ref: safeText(raw.ref, 32),
    index,
    tag: safeText(raw.tag, 20),
    role: safeText(raw.role, 40),
    type: safeText(raw.type, 20),
    text: safeText(raw.text, 120),
    label: safeText(raw.label, 200),
    ariaLabel: safeText(raw.ariaLabel, 200),
    name: safeText(raw.name, 200),
    placeholder: safeText(raw.placeholder, 200),
    href: safeText(raw.href, 1000),
    selector: safeText(raw.selector, 2000),
    rect: {
      x: safeNumber(rect.x),
      y: safeNumber(rect.y),
      width: safeNumber(rect.width),
      height: safeNumber(rect.height),
    },
    disabled: Boolean(raw.disabled),
    inViewport: Boolean(raw.inViewport),
  };
}

function sanitizePage(raw) {
  const page = raw && typeof raw === 'object' ? raw : {};
  return {
    url: safeText(page.url, 2000),
    title: safeText(page.title, 300),
  };
}

function sanitizeViewport(raw) {
  const vp = raw && typeof raw === 'object' ? raw : {};
  return {
    width: Math.max(0, Math.round(Number(vp.width) || 0)),
    height: Math.max(0, Math.round(Number(vp.height) || 0)),
  };
}

function candidateLine(candidate, i) {
  const parts = [
    `#${Number.isInteger(candidate.index) ? candidate.index : i}`,
    `<${candidate.tag || '?'}>`,
  ];
  if (candidate.role) parts.push(`role=${candidate.role}`);
  parts.push(`text=${JSON.stringify(candidate.text || '')}`);
  if (candidate.label && candidate.label !== candidate.text) {
    parts.push(`label=${JSON.stringify(candidate.label)}`);
  }
  if (candidate.placeholder) parts.push(`placeholder=${JSON.stringify(candidate.placeholder)}`);
  if (candidate.name) parts.push(`name=${JSON.stringify(candidate.name)}`);
  if (candidate.selector) parts.push(`selector=${candidate.selector}`);
  const rect = candidate.rect || {};
  parts.push(`rect=${Math.round(rect.x || 0)},${Math.round(rect.y || 0)} ${Math.round(rect.width || 0)}x${Math.round(rect.height || 0)}`);
  if (candidate.disabled) parts.push('disabled');
  if (candidate.inViewport === false) parts.push('inViewport=false');
  return parts.join(' | ');
}

function candidateLines(candidates, max = 10) {
  if (!Array.isArray(candidates) || !candidates.length) return '';
  return candidates.slice(0, max).map((c, i) => candidateLine(c, i)).join('\n');
}

export function summarizeCandidate(candidate, index = 0) {
  return candidateLine(candidate && typeof candidate === 'object' ? candidate : {}, index);
}

function decorateError(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'EVALUATION_FAILED', message: '页面返回了无法解析的结果' };
  }
  if (raw.ok !== false) return raw;
  const error = String(raw.error || 'ACTION_FAILED');
  const out = { ok: false, error };
  if (raw.message) out.message = String(raw.message).slice(0, 1000);
  if (raw.ref !== undefined) out.ref = safeText(String(raw.ref), 40);
  if (raw.revision !== undefined && Number.isFinite(Number(raw.revision))) {
    out.revision = Number(raw.revision);
    out.currentRevision = Number(raw.revision);
  }
  if (raw.currentRevision !== undefined && Number.isFinite(Number(raw.currentRevision))) {
    out.currentRevision = Number(raw.currentRevision);
  }
  if (typeof raw.signature === 'string') out.signature = raw.signature.slice(0, 200);
  if (raw.matchCount !== undefined && Number.isFinite(Number(raw.matchCount))) {
    out.matchCount = Number(raw.matchCount);
  }
  if (raw.point && typeof raw.point === 'object') {
    out.point = { x: safeNumber(raw.point.x), y: safeNumber(raw.point.y) };
  }
  if (raw.rect && typeof raw.rect === 'object') {
    out.rect = {
      x: safeNumber(raw.rect.x),
      y: safeNumber(raw.rect.y),
      width: safeNumber(raw.rect.width),
      height: safeNumber(raw.rect.height),
    };
  }
  if (raw.element) {
    const element = sanitizeElement(raw.element, 0);
    if (element) out.element = element;
  }
  if (raw.obscurer) {
    const obscurer = sanitizeElement(raw.obscurer, 0);
    if (obscurer) out.obscurer = obscurer;
  }
  if (Array.isArray(raw.candidates)) {
    out.candidates = raw.candidates
      .map((c, i) => sanitizeElement(c, i))
      .filter(Boolean);
  }
  if (raw.page || raw.viewport) {
    out.page = sanitizePage(raw.page);
    out.viewport = sanitizeViewport(raw.viewport);
  }
  if (!out.message) {
    const lines = candidateLines(out.candidates);
    if (error === 'AMBIGUOUS') {
      const count = Number.isFinite(out.matchCount) ? out.matchCount : out.candidates.length;
      out.message = `匹配到 ${count} 个元素，未执行任何操作。请用 nth 指定第几个（0 开始）或改用唯一 selector。`
        + (lines ? `\n候选：\n${lines}` : '');
    } else if (error === 'NO_MATCH') {
      out.message = '未找到匹配的元素。'
        + (lines ? `\n相似候选：\n${lines}` : '可先用 browser_locate 查看当前页面的可交互元素。');
    } else if (error === 'NTH_OUT_OF_RANGE') {
      const count = Number.isFinite(out.matchCount) ? out.matchCount : out.candidates.length;
      out.message = `nth 超出范围：只匹配到 ${count} 个元素（nth 从 0 开始）。`
        + (lines ? `\n候选：\n${lines}` : '');
    } else if (error === 'ELEMENT_DISABLED') {
      out.message = '目标元素处于禁用/只读状态，无法执行操作。';
    } else if (error === 'OBSCURED') {
      const obscurerText = out.obscurer
        ? candidateLine(out.obscurer, 0)
        : '未知遮挡物（元素可能不在视口内）';
      out.message = `目标元素被遮挡，未执行操作。遮挡元素：${obscurerText}`;
    } else if (error === 'POINT_OUT_OF_BOUNDS') {
      out.message = '点击坐标超出当前视口范围，未执行操作。';
    } else if (error === 'INVALID_LOCATOR') {
      out.message = '无效的定位参数或 CSS 选择器。';
    } else if (error === 'STALE_REF') {
      out.message = 'STALE_REF：元素引用已失效（页面已变化或已重新定位），本次未执行任何动作；请重新 browser_locate 获取最新候选与 ref。';
    }
  }
  if (error === 'STALE_REF' && !out.message) {
    out.message = 'STALE_REF：元素引用已失效（页面已变化或已重新定位），本次未执行任何动作；请重新 browser_locate 获取最新候选与 ref。';
  }
  if (error === 'STALE_REF' && out.message && !out.message.includes('请重新 browser_locate')) {
    out.message += ' 请重新 browser_locate 获取最新候选与 ref。';
  }
  return out;
}

async function evaluatePage(cdp, expression, timeoutMs = EVALUATE_TIMEOUT_MS) {
  let response;
  try {
    response = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: false,
    }, { timeoutMs });
  } catch (error) {
    return {
      ok: false,
      error: 'EVALUATION_FAILED',
      message: `浏览器执行失败：${String(error?.message || error).slice(0, 500)}`,
    };
  }
  if (response && response.exceptionDetails) {
    const details = response.exceptionDetails;
    const detail = (details.exception && (details.exception.description || details.exception.value))
      || details.text || 'evaluation exception';
    return {
      ok: false,
      error: 'EVALUATION_FAILED',
      message: String(detail).slice(0, 1000),
    };
  }
  return { ok: true, value: response?.result?.value };
}

function resolveOptionsFromBody(body, kind) {
  const by = typeof body.by === 'string' && body.by ? body.by.toLowerCase() : '';
  const options = {
    op: 'resolve',
    scroll: true,
    forFill: kind === 'fill',
  };
  const ref = typeof body.ref === 'string' && body.ref.trim() ? body.ref.trim() : '';
  if (ref) {
    // A ref always wins over selector/by: never fall back to another locator
    // when the referenced element is gone (that could click the wrong node).
    options.by = 'ref';
    options.ref = ref;
    return options;
  }
  if (by) {
    options.by = by;
    if (by === 'text') {
      options.text = kind === 'fill'
        ? String(body.locatorText == null ? '' : body.locatorText)
        : String(body.text == null ? '' : body.text);
    } else if (by === 'role') {
      options.role = String(body.role == null ? '' : body.role);
      const filter = kind === 'fill'
        ? String(body.locatorText == null ? '' : body.locatorText)
        : String(body.text == null ? '' : body.text);
      if (filter) options.text = filter;
      options.locatorText = filter;
    } else if (by === 'label') {
      options.label = String(body.label == null ? '' : body.label);
    } else if (by === 'placeholder') {
      options.placeholder = String(body.placeholder == null ? '' : body.placeholder);
    } else if (by === 'name') {
      options.name = String(body.name == null ? '' : body.name);
    } else if (by === 'point') {
      options.point = body.point;
    }
    if (body.nth !== undefined && body.nth !== null) options.nth = Number(body.nth);
  } else {
    options.selector = String(body.selector == null ? '' : body.selector);
  }
  return options;
}

function isFillableElement(element) {
  if (!element || typeof element !== 'object') return false;
  const tag = String(element.tag || '').toLowerCase();
  const role = String(element.role || '').toLowerCase();
  const type = String(element.type || '').toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') {
    if (type === 'checkbox' || type === 'radio' || type === 'file' || type === 'button'
      || type === 'submit' || type === 'reset' || type === 'image' || type === 'hidden') return false;
    return true;
  }
  return role === 'textbox' || role === 'searchbox' || role === 'combobox';
}

function shouldClickBeforeFill(element) {
  const tag = String(element.tag || '').toLowerCase();
  const type = String(element.type || '').toLowerCase();
  if (tag === 'select') return false;
  if (tag === 'input' && (type === 'checkbox' || type === 'radio' || type === 'file'
    || type === 'button' || type === 'submit' || type === 'reset' || type === 'image'
    || type === 'hidden')) return false;
  return true;
}

async function dispatchClick(cdp, x, y) {
  const px = Math.round(x * 100) / 100;
  const py = Math.round(y * 100) / 100;
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: px,
    y: py,
    button: 'none',
    buttons: 0,
  }, { timeoutMs: 10000 });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: px,
    y: py,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  }, { timeoutMs: 10000 });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: px,
    y: py,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  }, { timeoutMs: 10000 });
}

// ---------------------------------------------------------------------------
// Public actions (used by mirror-gateway/server.js internalBrowserAction)
// ---------------------------------------------------------------------------

// v50: session-scoped snapshots + refs. State is keyed by the gateway session
// object (via WeakMap), so concurrent browser sessions never share snapshots.
const locatorStates = new WeakMap();

function getLocatorState(session, cdp) {
  const key = session && typeof session === 'object' ? session : (cdp && typeof cdp === 'object' ? cdp : null);
  if (!key) return { revision: 0, snapshot: null };
  let state = locatorStates.get(key);
  if (!state) {
    state = { revision: 0, snapshot: null };
    locatorStates.set(key, state);
  }
  return state;
}

function normalizeText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase();
}

function roleMatchesText(want, role) {
  const w = normalizeText(want);
  const r = normalizeText(role);
  if (!w) return false;
  if (w === r) return true;
  if (w === 'textbox' || w === 'text' || w === 'input') return r === 'textbox' || r === 'searchbox';
  if (w === 'combobox' || w === 'select') return r === 'combobox';
  return false;
}

function elementFingerprint(el) {
  // Must use the same field set as signatureOf (which deliberately excludes
  // inViewport): scrolling must not report elements as changed (P2-7).
  return [
    el.tag, el.role, el.type, el.text, el.label, el.ariaLabel,
    el.name, el.placeholder, el.href, el.selector,
    el.disabled ? '1' : '0',
  ].join('\u0001');
}

function publicElement(el) {
  if (!el || typeof el !== 'object') return null;
  const { fingerprint, ...rest } = el;
  return rest;
}

function diffElements(elements, prevSnapshot) {
  const prevByRef = new Map();
  if (prevSnapshot && Array.isArray(prevSnapshot.elements)) {
    for (const prev of prevSnapshot.elements) {
      if (prev && prev.ref) prevByRef.set(prev.ref, prev);
    }
  }
  let added = 0;
  let changed = 0;
  let unchanged = 0;
  const diffed = elements.map((el) => {
    const prev = el.ref ? prevByRef.get(el.ref) : null;
    const fp = elementFingerprint(el);
    if (!prev) {
      added += 1;
      return { ...el, changed: true, added: true, fingerprint: fp };
    }
    if (prev.fingerprint === fp) {
      unchanged += 1;
      return { ...el, changed: false, fingerprint: fp };
    }
    changed += 1;
    return { ...el, changed: true, fingerprint: fp };
  });
  const currentRefs = new Set(elements.map((el) => el.ref).filter(Boolean));
  const removedRefs = [];
  if (prevSnapshot && Array.isArray(prevSnapshot.elements)) {
    for (const prev of prevSnapshot.elements) {
      if (prev && prev.ref && !currentRefs.has(prev.ref)) removedRefs.push(prev.ref);
    }
  }
  return {
    elements: diffed,
    stats: {
      added,
      changed,
      unchanged,
      removed: removedRefs.length,
      removedRefs: removedRefs.slice(0, 20),
      removedRefsTruncated: removedRefs.length > 20,
    },
  };
}

function revisionFromBody(body) {
  if (!body || body.revision === undefined || body.revision === null) return null;
  const n = Number(body.revision);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function staleRefResult({
  ref = '',
  revision = null,
  currentRevision = null,
  reason = '',
  action = 'click',
  revisionMismatch = false,
} = {}) {
  const what = action === 'fill' ? '填写' : '点击';
  let detail = reason;
  if (!detail) {
    detail = revisionMismatch
      ? `页面修订号已变化（传入 revision=${revision}，当前 revision=${currentRevision}）`
      : (ref
        ? `元素引用 ref=${ref} 已失效（元素不存在或页面已变化）`
        : '页面快照已失效（页面已变化或尚未 browser_locate）');
  }
  return {
    ok: false,
    error: 'STALE_REF',
    stale: true,
    ...(ref ? { ref } : {}),
    ...(revision !== null ? { revision } : {}),
    currentRevision,
    message: `STALE_REF：${detail}，本次未执行任何${what}；请重新 browser_locate 获取最新候选与 ref。`,
  };
}

function snapshotRevisionError(state, expectedRevision, ref, action) {
  if (expectedRevision !== null) {
    if (!state.snapshot || expectedRevision !== state.revision) {
      return staleRefResult({
        ref,
        revision: expectedRevision,
        currentRevision: state.revision,
        revisionMismatch: true,
        action,
      });
    }
  }
  if (ref && !state.snapshot) {
    return staleRefResult({ ref, currentRevision: state.revision, action });
  }
  return null;
}

function signatureChanged(state, resolved) {
  return Boolean(state.snapshot && resolved && typeof resolved.signature === 'string'
    && resolved.signature !== state.snapshot.signature);
}

// Shared STALE_REF guard for click/fill after a resolve or hit-test result.
function guardStale(state, resolved, { ref = '', revision = null, action = 'click' } = {}) {
  if (!state.snapshot) return null;
  if (resolved && resolved.error === 'STALE_REF') {
    return staleRefResult({ ref, revision, currentRevision: state.revision, action });
  }
  if (signatureChanged(state, resolved)) {
    return staleRefResult({ ref, revision, currentRevision: state.revision, action });
  }
  return null;
}

// Shared hit-test step: scroll settle, optional signature check, then return
// the decorated hit result (or a STALE_REF result).
async function runHitTest(cdp, state, element, { ref = '', expectedRevision = null, action = 'click' } = {}) {
  await sleep(SCROLL_SETTLE_MS);
  const needsGuard = Boolean((ref || expectedRevision !== null) && state.snapshot);
  const hitExpr = needsGuard
    ? buildHitTestExpression(element.selector, ref
      ? { ref, signatureCheck: true }
      : { signatureCheck: true })
    : buildHitTestExpression(element.selector);
  const hitEval = await evaluatePage(cdp, hitExpr, EVALUATE_TIMEOUT_MS);
  if (!hitEval.ok) return hitEval;
  const hit = decorateError(hitEval.value);
  if (needsGuard) {
    const stale = guardStale(state, hit, { ref, revision: expectedRevision, action });
    if (stale) return stale;
  }
  if (hit.ok !== true) return hit;
  return hit;
}

async function evaluateLocateSnapshot(cdp) {
  const evaluated = await evaluatePage(cdp, LOCATE_EXPRESSION, EVALUATE_TIMEOUT_MS);
  if (!evaluated.ok) return evaluated;
  const raw = evaluated.value;
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'EVALUATION_FAILED', message: '页面返回了无法解析的定位结果' };
  }
  if (raw.ok === false) {
    return {
      ok: false,
      error: String(raw.error || 'EVALUATION_FAILED'),
      message: String(raw.message || '定位失败').slice(0, 500),
    };
  }
  const page = sanitizePage(raw.page);
  const viewport = sanitizeViewport(raw.viewport);
  const signature = typeof raw.signature === 'string' ? raw.signature.slice(0, 200) : '';
  const allElements = Array.isArray(raw.elements)
    ? raw.elements.map((el, i) => sanitizeElement(el, i)).filter(Boolean)
    : [];
  const total = Number.isInteger(raw.total) && raw.total >= allElements.length
    ? raw.total
    : allElements.length;
  return {
    ok: true,
    page,
    viewport,
    signature,
    allElements,
    total,
    truncated: Boolean(raw.truncated),
  };
}

export async function runLocateAction(cdp, options = {}) {
  const { query, limit, session, incremental, since } = options;
  const captured = await evaluateLocateSnapshot(cdp);
  if (!captured.ok) return captured;
  const { page, viewport, signature, allElements, total: pageTotal, truncated: pageTruncated } = captured;
  const state = getLocatorState(session, cdp);
  const prev = state.snapshot;
  const previousRevision = Number.isInteger(state.revision) ? state.revision : 0;

  const hasSince = since !== undefined && since !== null;
  let sinceRevision = null;
  if (hasSince) {
    sinceRevision = Number(since);
    if (!Number.isInteger(sinceRevision) || sinceRevision < 0) {
      return {
        ok: false,
        error: 'INVALID_SINCE',
        currentRevision: previousRevision,
        message: 'since 必须是非负整数（上次 browser_locate 返回的 revision）；请重新 browser_locate。',
      };
    }
  }
  const sinceMismatch = Boolean(hasSince) && sinceRevision !== previousRevision;
  // A stale since must never be advertised as an incremental baseline. Return
  // a full result instead and say so explicitly (P2-6).
  const wantIncremental = !sinceMismatch && (incremental === true || hasSince);

  const diff = diffElements(allElements, prev);
  state.revision = previousRevision + 1;
  state.snapshot = {
    revision: state.revision,
    signature,
    url: page.url,
    title: page.title,
    elements: diff.elements,
    truncated: pageTruncated,
    at: Date.now(),
  };
  let elements = diff.elements;
  const q = normalizeText(query);
  if (q) {
    elements = elements.filter((el) => {
      const haystack = [el.text, el.label, el.ariaLabel, el.name, el.placeholder, el.role, el.tag, el.href];
      return haystack.some((value) => String(value || '').toLowerCase().indexOf(q) >= 0);
    });
  }
  const lim = clampLimit(limit);
  const filtered = wantIncremental ? elements.filter((el) => el.changed === true) : elements;
  const matchedTotal = filtered.length;
  const truncated = pageTruncated || matchedTotal > lim;
  const outElements = filtered.slice(0, lim).map((el, i) => ({ ...publicElement(el), index: i }));
  return {
    ok: true,
    page,
    viewport,
    elements: outElements,
    // total = all interactive elements on the page; matchedTotal = query /
    // incremental result set before the display limit (P2-11).
    total: pageTotal,
    matchedTotal,
    displayed: outElements.length,
    truncated,
    revision: state.revision,
    changed: diff.stats.added + diff.stats.changed,
    added: diff.stats.added,
    unchanged: diff.stats.unchanged,
    removed: diff.stats.removed,
    ...(prev ? { baseRevision: previousRevision } : {}),
    ...(wantIncremental ? {
      incremental: true,
      // The diff is always computed against the previous snapshot revision,
      // never against an untrusted since value.
      baseRevision: previousRevision,
      removedRefs: diff.stats.removedRefs,
      ...(diff.stats.removedRefsTruncated ? { removedRefsTruncated: true } : {}),
    } : {}),
    ...(sinceMismatch ? {
      sinceMismatch: true,
      incremental: false,
      requestedSince: sinceRevision,
      currentRevision: previousRevision,
      baseRevision: previousRevision,
      message: `since=${sinceRevision} 与当前 revision=${previousRevision} 不一致，已返回全量结果；请以本次返回的 revision 重新定位。`,
    } : {}),
  };
}

export async function runFindAction(cdp, options = {}) {
  const { text, role, label, limit, session } = options;
  const captured = await evaluateLocateSnapshot(cdp);
  if (!captured.ok) return captured;
  const { page, viewport, signature, allElements, total: pageTotal, truncated: pageTruncated } = captured;
  const state = getLocatorState(session, cdp);
  if (!state.snapshot || state.snapshot.signature !== signature) {
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1;
    state.snapshot = {
      revision: state.revision,
      signature,
      url: page.url,
      title: page.title,
      elements: allElements.map((el) => ({ ...el, fingerprint: elementFingerprint(el) })),
      truncated: pageTruncated,
      at: Date.now(),
    };
  }
  const revision = state.revision;
  const qText = normalizeText(text);
  const qLabel = normalizeText(label);
  let matches = allElements.slice();
  if (qText) {
    const scored = [];
    for (let i = 0; i < matches.length; i += 1) {
      const el = matches[i];
      const hay = [el.text, el.label, el.ariaLabel, el.name, el.placeholder]
        .map((value) => normalizeText(value));
      if (!hay.some((value) => value && value.includes(qText))) continue;
      const exact = normalizeText(el.text) === qText || normalizeText(el.label) === qText;
      scored.push({ el, score: exact ? 0 : 1, order: i });
    }
    scored.sort((a, b) => (a.score - b.score) || (a.order - b.order));
    matches = scored.map((item) => item.el);
  }
  if (role) {
    const want = normalizeText(role);
    matches = matches.filter((el) => roleMatchesText(want, el.role));
  }
  if (qLabel) {
    matches = matches.filter((el) => {
      const hay = [el.label, el.ariaLabel].map((value) => normalizeText(value));
      return hay.some((value) => value && value.includes(qLabel));
    });
  }
  const lim = clampLimit(limit === undefined ? 20 : limit);
  const total = matches.length;
  const truncated = pageTruncated || total > lim;
  const elements = matches.slice(0, lim).map((el, i) => ({ ...el, index: i }));
  return {
    ok: true,
    page,
    viewport,
    elements,
    total,
    matchedTotal: total,
    displayed: elements.length,
    truncated,
    revision,
  };
}

// v77 (P0-1): a click/fill can trigger a navigation that Chromium follows on
// its own. The browser-wide URL guard blocks forbidden targets; this helper
// waits briefly for such a block and re-checks the committed URL so the tool
// caller gets an honest NAVIGATION_BLOCKED result instead of a silent success.
async function checkPostActionNavigation(cdp, session, sinceMs, settleMs = 300) {
  const guard = session && session.urlGuard ? session.urlGuard : null;
  let blocked = null;
  if (guard && typeof guard.waitForBlockedSince === 'function') {
    blocked = await guard.waitForBlockedSince(sinceMs, settleMs);
  } else {
    await sleep(settleMs);
  }
  if (!blocked && Array.isArray(session?.blockedNavigations)) {
    blocked = session.blockedNavigations.find((item) => Number(item.at) >= sinceMs) || null;
  }
  if (blocked) {
    return {
      ok: false,
      error: 'NAVIGATION_BLOCKED',
      message: `操作触发的导航被拦截：${blocked.reason || '目标地址不在允许范围'}`,
      blockedUrl: blocked.url || '',
      reason: blocked.reason || '',
    };
  }
  const evaluated = await evaluatePage(
    cdp,
    '(function(){return { ok: true, url: String(location.href || "") };})()',
    EVALUATE_TIMEOUT_MS,
  );
  const href = evaluated?.ok === true && evaluated.value && typeof evaluated.value.url === 'string'
    ? evaluated.value.url
    : '';
  if (!href) return { ok: true };
  if (/^https?:/i.test(href)) {
    try {
      const validator = guard && typeof guard.validateUrl === 'function'
        ? guard.validateUrl
        : validateNavigationUrl;
      await validator(href);
    } catch (error) {
      try { await cdp.send('Page.stopLoading', {}, { timeoutMs: 2000 }); } catch { /* ignore */ }
      try { await cdp.send('Page.navigate', { url: 'about:blank' }, { timeoutMs: 5000 }); } catch { /* ignore */ }
      return {
        ok: false,
        error: 'NAVIGATION_BLOCKED',
        message: '导航后的最终地址被判定为禁止访问，已回到 about:blank',
        blockedUrl: href,
        reason: error?.message || '最终 URL 不允许',
      };
    }
    return { ok: true };
  }
  if (/^(about:|blob:|data:)/i.test(href)) return { ok: true };
  // file:, chrome:, chrome-extension:, view-source:, ... are never allowed.
  try { await cdp.send('Page.stopLoading', {}, { timeoutMs: 2000 }); } catch { /* ignore */ }
  try { await cdp.send('Page.navigate', { url: 'about:blank' }, { timeoutMs: 5000 }); } catch { /* ignore */ }
  return {
    ok: false,
    error: 'NAVIGATION_BLOCKED',
    message: '导航后的最终地址使用了禁止的协议，已回到 about:blank',
    blockedUrl: href,
    reason: '禁止的协议',
  };
}

export async function runClickAction(cdp, session, body = {}) {
  const by = typeof body.by === 'string' && body.by ? body.by.toLowerCase() : '';
  const ref = typeof body.ref === 'string' && body.ref.trim() ? body.ref.trim() : '';
  const expectedRevision = revisionFromBody(body);
  const state = getLocatorState(session, cdp);
  const precheck = snapshotRevisionError(state, expectedRevision, ref, 'click');
  if (precheck) return precheck;

  if (by === 'point' && !ref) {
    const x = Number(body.point?.x);
    const y = Number(body.point?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { ok: false, error: 'INVALID_LOCATOR', message: 'by=point 需要有限的 point.x / point.y' };
    }
    const vp = session?.viewport;
    const vw = Number(vp?.width);
    const vh = Number(vp?.height);
    if (Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0
      && (x < 0 || y < 0 || x >= vw || y >= vh)) {
      return {
        ok: false,
        error: 'POINT_OUT_OF_BOUNDS',
        message: `点击坐标 (${x}, ${y}) 超出视口 ${vw}x${vh}`,
        point: { x, y },
        viewport: { width: vw, height: vh },
      };
    }
    const pointGuard = expectedRevision !== null && Boolean(state.snapshot);
    const evaluated = await evaluatePage(
      cdp,
      buildResolveExpression({ by: 'point', point: { x, y }, signatureCheck: pointGuard }),
      EVALUATE_TIMEOUT_MS,
    );
    if (!evaluated.ok) return evaluated;
    const resolved = decorateError(evaluated.value);
    if (pointGuard) {
      if (resolved.error === 'STALE_REF') {
        return staleRefResult({
          revision: expectedRevision, currentRevision: state.revision, action: 'click',
        });
      }
      if (signatureChanged(state, resolved)) {
        return staleRefResult({
          revision: expectedRevision, currentRevision: state.revision, revisionMismatch: true, action: 'click',
        });
      }
    }
    if (resolved.ok !== true) return resolved;
    const clickStartedAt = Date.now();
    await dispatchClick(cdp, x, y);
    const navCheck = await checkPostActionNavigation(cdp, session, clickStartedAt);
    if (!navCheck.ok) return navCheck;
    return {
      ok: true,
      clicked: true,
      by: 'point',
      point: { x, y },
      revision: state.revision,
      element: resolved.element || null,
      page: resolved.page || { url: '', title: '' },
    };
  }

  const options = resolveOptionsFromBody(body, 'click');
  const evaluated = await evaluatePage(cdp, buildResolveExpression(options), EVALUATE_TIMEOUT_MS);
  if (!evaluated.ok) return evaluated;
  const resolved = decorateError(evaluated.value);
  const needsGuard = Boolean((ref || expectedRevision !== null) && state.snapshot);
  if (needsGuard) {
    const stale = guardStale(state, resolved, { ref, revision: expectedRevision, action: 'click' });
    if (stale) return stale;
  }
  if (resolved.ok !== true) return resolved;
  const element = resolved.element;
  if (!element || (!ref && !element.selector)) {
    return { ok: false, error: 'NO_MATCH', message: '定位结果缺少唯一 selector，无法执行点击' };
  }
  const hit = await runHitTest(cdp, state, element, { ref, expectedRevision, action: 'click' });
  if (hit.ok !== true) return hit;
  const clickStartedAt = Date.now();
  await dispatchClick(cdp, hit.point.x, hit.point.y);
  const navCheck = await checkPostActionNavigation(cdp, session, clickStartedAt);
  if (!navCheck.ok) return navCheck;
  return {
    ok: true,
    clicked: true,
    by: resolved.by || by || 'selector',
    ...(ref ? { ref } : {}),
    revision: state.revision,
    element: hit.element || element,
    page: resolved.page || hit.page || { url: '', title: '' },
  };
}

export async function runFillAction(cdp, session, body = {}) {
  const value = typeof body.text === 'string' ? body.text : '';
  const ref = typeof body.ref === 'string' && body.ref.trim() ? body.ref.trim() : '';
  const expectedRevision = revisionFromBody(body);
  const state = getLocatorState(session, cdp);
  const precheck = snapshotRevisionError(state, expectedRevision, ref, 'fill');
  if (precheck) return precheck;

  const options = resolveOptionsFromBody(body, 'fill');
  const needsGuard = Boolean((ref || expectedRevision !== null) && state.snapshot);
  // Non-point fills are guarded again by the hit-test; point fills have no
  // hit-test step, so ask resolve for the signature when needed.
  if (needsGuard && options.by === 'point') options.signatureCheck = true;
  const evaluated = await evaluatePage(cdp, buildResolveExpression(options), EVALUATE_TIMEOUT_MS);
  if (!evaluated.ok) return evaluated;
  const resolved = decorateError(evaluated.value);
  if (needsGuard) {
    const stale = guardStale(state, resolved, { ref, revision: expectedRevision, action: 'fill' });
    if (stale) return stale;
  }
  if (resolved.ok !== true) return resolved;
  let element = resolved.element;
  if (!element || (!ref && !element.selector)) {
    return { ok: false, error: 'NO_MATCH', message: '定位结果缺少唯一 selector，无法填写' };
  }
  const by = resolved.by || (typeof body.by === 'string' && body.by ? body.by.toLowerCase() : 'selector');
  if (!isFillableElement(element)) {
    return {
      ok: false,
      error: 'FILL_FAILED',
      message: `目标元素不可填写（<${element.tag || '?'}> role=${element.role || ''}），请用 browser_locate 查看输入框。`,
      element,
    };
  }

  let point = null;
  if (by !== 'point') {
    const hit = await runHitTest(cdp, state, element, { ref, expectedRevision, action: 'fill' });
    if (hit.ok !== true) return hit;
    point = hit.point;
    if (hit.element) element = hit.element;
  }

  const fillStartedAt = Date.now();
  if (point && shouldClickBeforeFill(element)) {
    await dispatchClick(cdp, point.x, point.y);
    await sleep(20);
    const navCheck = await checkPostActionNavigation(cdp, session, fillStartedAt, 200);
    if (!navCheck.ok) return navCheck;
  }

  const fillEval = await evaluatePage(
    cdp,
    buildFillExpression(element.selector, value, ref),
    EVALUATE_TIMEOUT_MS,
  );
  if (!fillEval.ok) return fillEval;
  let fill = fillEval.value;
  if (!fill || typeof fill !== 'object') fill = {};
  if (fill.ok === false) {
    if (fill.error === 'STALE_REF') {
      return staleRefResult({
        ref, revision: expectedRevision, currentRevision: state.revision, action: 'fill',
      });
    }
    const decorated = decorateError({ ...fill, page: resolved.page, viewport: resolved.viewport });
    return decorated;
  }
  if (fill.matched === true) {
    const navCheck = await checkPostActionNavigation(cdp, session, fillStartedAt, 150);
    if (!navCheck.ok) return navCheck;
    return {
      ok: true,
      filled: true,
      by,
      ...(ref ? { ref } : {}),
      revision: state.revision,
      element,
      length: Array.from(value).length,
      page: resolved.page || { url: '', title: '' },
    };
  }

  // Fallback: DOM setter did not stick (controlled input / contenteditable
  // edge case). Focus + select-all, then dispatch a real text insertion.
  const focusEval = await evaluatePage(
    cdp,
    buildFocusExpression(element.selector, { select: true, ref }),
    EVALUATE_TIMEOUT_MS,
  );
  if (!focusEval.ok) return focusEval;
  try {
    await cdp.send('Input.insertText', { text: value }, { timeoutMs: 10000 });
  } catch (error) {
    return {
      ok: false,
      error: 'FILL_FAILED',
      message: `写入失败：${String(error?.message || error).slice(0, 300)}`,
      element,
    };
  }
  await sleep(40);
  const verifyEval = await evaluatePage(
    cdp,
    buildVerifyExpression(element.selector, value, ref),
    EVALUATE_TIMEOUT_MS,
  );
  if (!verifyEval.ok) return verifyEval;
  const verified = verifyEval.value || {};
  if (verified.matched === true) {
    const navCheck = await checkPostActionNavigation(cdp, session, fillStartedAt, 150);
    if (!navCheck.ok) return navCheck;
    return {
      ok: true,
      filled: true,
      by,
      ...(ref ? { ref } : {}),
      revision: state.revision,
      element,
      length: Array.from(value).length,
      page: resolved.page || { url: '', title: '' },
    };
  }
  return {
    ok: false,
    error: 'FILL_FAILED',
    message: '输入事件已发送，但页面中的值未更新（可能是只读或受控组件）。',
    element,
  };
}

export {
  LOCATE_SCAN_LIMIT,
  MAX_LOCATE_LIMIT,
  DEFAULT_LOCATE_LIMIT,
};
