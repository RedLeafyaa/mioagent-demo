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

    var reps = Array.from(seen.keys());
    var truncated = reps.length > MAX_SCAN;
    if (reps.length > MAX_SCAN) reps = reps.slice(0, MAX_SCAN);

    var pairs = [];
    for (var k = 0; k < reps.length; k += 1) {
      var record = buildRecord(reps[k]);
      pairs.push({ el: reps[k], rec: record });
    }
    pairs.sort(function (a, b) {
      if (a.rec.inViewport !== b.rec.inViewport) return a.rec.inViewport ? -1 : 1;
      return docCompare(a.el, b.el);
    });
    return { pairs: pairs, truncated: truncated };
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
      total: elements.length,
      truncated: Boolean(collected.truncated),
    };
  }

  function resolveOp() {
    var page = pageInfo();
    var viewport = viewportInfo();
    var by = opts.by ? String(opts.by).toLowerCase() : '';
    var hasNth = typeof opts.nth === 'number' && isFinite(opts.nth);
    var nth = hasNth ? Math.floor(opts.nth) : null;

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
    var selector = String(opts.selector == null ? '' : opts.selector);
    var page = pageInfo();
    var viewport = viewportInfo();
    var el = null;
    try {
      el = document.querySelector(selector);
    } catch (e) {
      return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
    }
    if (!el) return pageEnvelope({ ok: false, error: 'NO_MATCH', candidates: [] });
    if (isDisabled(el)) {
      return pageEnvelope({
        ok: false,
        error: 'ELEMENT_DISABLED',
        element: withIndex(buildRecord(el), 0),
      });
    }
    if (isHidden(el)) {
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
    var selector = String(opts.selector == null ? '' : opts.selector);
    var el = null;
    try {
      el = document.querySelector(selector);
    } catch (e) {
      return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
    }
    if (!el) return pageEnvelope({ ok: false, error: 'NO_MATCH', candidates: [] });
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
    var selector = String(opts.selector == null ? '' : opts.selector);
    var value = String(opts.value == null ? '' : opts.value);
    var el = null;
    try {
      el = document.querySelector(selector);
    } catch (e) {
      return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
    }
    if (!el) return pageEnvelope({ ok: false, error: 'NO_MATCH', candidates: [] });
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
    var selector = String(opts.selector == null ? '' : opts.selector);
    var value = String(opts.value == null ? '' : opts.value);
    var el = null;
    try {
      el = document.querySelector(selector);
    } catch (e) {
      return pageEnvelope({ ok: false, error: 'INVALID_LOCATOR' });
    }
    if (!el) return pageEnvelope({ ok: false, error: 'NO_MATCH', candidates: [] });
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
      return resolved;
    }
    case 'hit':
      return hitTestOp();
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

export function buildHitTestExpression(selector) {
  return runtimeExpression({ op: 'hit', selector: String(selector == null ? '' : selector) });
}

export function buildFocusExpression(selector, { select = false, scroll = false } = {}) {
  return runtimeExpression({
    op: 'focus',
    selector: String(selector == null ? '' : selector),
    select: Boolean(select),
    scroll: Boolean(scroll),
  });
}

export function buildFillExpression(selector, value) {
  return runtimeExpression({
    op: 'fill',
    selector: String(selector == null ? '' : selector),
    value: String(value == null ? '' : value),
  });
}

export function buildVerifyExpression(selector, value) {
  return runtimeExpression({
    op: 'verify',
    selector: String(selector == null ? '' : selector),
    value: String(value == null ? '' : value),
  });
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
    }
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

export async function runLocateAction(cdp, { query, limit } = {}) {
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
  let elements = Array.isArray(raw.elements)
    ? raw.elements.map((el, i) => sanitizeElement(el, i)).filter(Boolean)
    : [];
  const q = String(query == null ? '' : query).replace(/\s+/g, ' ').trim().toLowerCase();
  if (q) {
    elements = elements.filter((el) => {
      const haystack = [el.text, el.label, el.ariaLabel, el.name, el.placeholder, el.role, el.tag, el.href];
      return haystack.some((value) => String(value || '').toLowerCase().indexOf(q) >= 0);
    });
  }
  const lim = clampLimit(limit);
  const truncated = Boolean(raw.truncated) || elements.length > lim;
  elements = elements.slice(0, lim).map((el, i) => ({ ...el, index: i }));
  return { ok: true, page, viewport, elements, truncated };
}

export async function runClickAction(cdp, session, body = {}) {
  const by = typeof body.by === 'string' && body.by ? body.by.toLowerCase() : '';
  if (by === 'point') {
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
    const evaluated = await evaluatePage(
      cdp,
      buildResolveExpression({ by: 'point', point: { x, y } }),
      EVALUATE_TIMEOUT_MS,
    );
    if (!evaluated.ok) return evaluated;
    const resolved = decorateError(evaluated.value);
    if (resolved.ok !== true) return resolved;
    await dispatchClick(cdp, x, y);
    return {
      ok: true,
      clicked: true,
      by: 'point',
      point: { x, y },
      element: resolved.element || null,
      page: resolved.page || { url: '', title: '' },
    };
  }

  const options = resolveOptionsFromBody(body, 'click');
  const evaluated = await evaluatePage(cdp, buildResolveExpression(options), EVALUATE_TIMEOUT_MS);
  if (!evaluated.ok) return evaluated;
  const resolved = decorateError(evaluated.value);
  if (resolved.ok !== true) return resolved;
  const element = resolved.element;
  if (!element || !element.selector) {
    return { ok: false, error: 'NO_MATCH', message: '定位结果缺少唯一 selector，无法执行点击' };
  }
  await sleep(SCROLL_SETTLE_MS);
  const hitEval = await evaluatePage(cdp, buildHitTestExpression(element.selector), EVALUATE_TIMEOUT_MS);
  if (!hitEval.ok) return hitEval;
  const hit = decorateError(hitEval.value);
  if (hit.ok !== true) return hit;
  await dispatchClick(cdp, hit.point.x, hit.point.y);
  return {
    ok: true,
    clicked: true,
    by: resolved.by || by || 'selector',
    element: hit.element || element,
    page: resolved.page || hit.page || { url: '', title: '' },
  };
}

export async function runFillAction(cdp, session, body = {}) {
  const value = typeof body.text === 'string' ? body.text : '';
  const options = resolveOptionsFromBody(body, 'fill');
  const evaluated = await evaluatePage(cdp, buildResolveExpression(options), EVALUATE_TIMEOUT_MS);
  if (!evaluated.ok) return evaluated;
  const resolved = decorateError(evaluated.value);
  if (resolved.ok !== true) return resolved;
  let element = resolved.element;
  if (!element || !element.selector) {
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
    await sleep(SCROLL_SETTLE_MS);
    const hitEval = await evaluatePage(cdp, buildHitTestExpression(element.selector), EVALUATE_TIMEOUT_MS);
    if (!hitEval.ok) return hitEval;
    const hit = decorateError(hitEval.value);
    if (hit.ok !== true) return hit;
    point = hit.point;
    if (hit.element) element = hit.element;
  }

  if (point && shouldClickBeforeFill(element)) {
    await dispatchClick(cdp, point.x, point.y);
    await sleep(20);
  }

  const fillEval = await evaluatePage(
    cdp,
    buildFillExpression(element.selector, value),
    EVALUATE_TIMEOUT_MS,
  );
  if (!fillEval.ok) return fillEval;
  let fill = fillEval.value;
  if (!fill || typeof fill !== 'object') fill = {};
  if (fill.ok === false) {
    const decorated = decorateError({ ...fill, page: resolved.page, viewport: resolved.viewport });
    return decorated;
  }
  if (fill.matched === true) {
    return {
      ok: true,
      filled: true,
      by,
      element,
      length: Array.from(value).length,
      page: resolved.page || { url: '', title: '' },
    };
  }

  // Fallback: DOM setter did not stick (controlled input / contenteditable
  // edge case). Focus + select-all, then dispatch a real text insertion.
  const focusEval = await evaluatePage(
    cdp,
    buildFocusExpression(element.selector, { select: true }),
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
    buildVerifyExpression(element.selector, value),
    EVALUATE_TIMEOUT_MS,
  );
  if (!verifyEval.ok) return verifyEval;
  const verified = verifyEval.value || {};
  if (verified.matched === true) {
    return {
      ok: true,
      filled: true,
      by,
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
