// v103-soul-test.mjs — offline regression for the persona (SOUL.md) card +
// markdown editor and the Muse-style identity panel.
//
// Zero dependencies, no live gateway. A tiny DOM shim exercises the real
// components (not copies) for:
//   - i18n: soul.* / identity.card.* keys in zh + en, literal t(key) coverage;
//   - pure helpers: identity normalization, excerpt, saved-at formatting,
//     markdown toolbar insertion (bold / italic / h1-h3 / lists);
//   - persona card: title/file, safe markdown preview, empty state, saved-at,
//     click / edit button opens the editor;
//   - editor: dialog semantics, toolbar buttons with aria-label/title,
//     selection wrapping, preview toggle via renderMarkdown, PUT save through
//     api.saveIdentity({soul}), Ctrl/Cmd+S, saved-at status, save failure keeps
//     the draft, reset, unsaved-close confirm (Esc / close / backdrop), focus
//     trap + focus restore;
//   - identity panel: summary (name / tone / language / updatedAt), persona
//     card, load retry, runtime rows, and NO memory card;
//   - identity page keeps name/tone/language form + routes the persona field
//     through the card;
//   - static wiring: no innerHTML in new code, CSS link, i18n t() usage,
//     node --check on the changed modules.
//
// Run: node tests/v103-soul-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

/* ==========================================================================
   Minimal DOM shim (enough for dom.js / markdown.js / the v103 components)
   ========================================================================== */

function camelToKebab(name) {
  return String(name).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function splitSelectorList(selector) {
  const parts = [];
  let depth = 0;
  let bracket = 0;
  let current = '';
  for (const ch of String(selector)) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    if (ch === ',' && depth === 0 && bracket === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function matchesSimple(node, rawSelector) {
  if (!node || node.tagName === '#TEXT' || node.tagName === '#DOCUMENT-FRAGMENT') return false;
  let s = String(rawSelector).trim();
  if (!s) return false;
  while (s.length) {
    let m;
    if ((m = /^([a-zA-Z][\w-]*)/.exec(s))) {
      if (String(node.tagName || '').toLowerCase() !== m[1].toLowerCase()) return false;
      s = s.slice(m[0].length);
      continue;
    }
    if ((m = /^#([\w-]+)/.exec(s))) {
      if (String(node.id || '') !== m[1]) return false;
      s = s.slice(m[0].length);
      continue;
    }
    if ((m = /^\.([\w-]+)/.exec(s))) {
      if (!node.classList.contains(m[1])) return false;
      s = s.slice(m[0].length);
      continue;
    }
    if (s.startsWith('[')) {
      const end = s.indexOf(']');
      if (end < 0) return false;
      const inner = s.slice(1, end).trim();
      const am = /^([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/.exec(inner);
      if (!am) return false;
      const value = node.getAttribute(am[1]);
      if (am[2] === undefined && am[3] === undefined && am[4] === undefined) {
        if (value === null) return false;
      } else {
        const expected = am[2] ?? am[3] ?? am[4];
        if (value !== expected) return false;
      }
      s = s.slice(end + 1);
      continue;
    }
    if (s.startsWith(':not(')) {
      let depth = 0;
      let i = 5;
      for (; i < s.length; i += 1) {
        const ch = s[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          if (depth === 0) break;
          depth -= 1;
        }
      }
      if (i >= s.length) return false;
      const inner = s.slice(5, i);
      if (matchesSimple(node, inner)) return false;
      s = s.slice(i + 1);
      continue;
    }
    return false;
  }
  return true;
}

function matchesSelector(node, selector) {
  return splitSelectorList(selector).some((part) => matchesSimple(node, part));
}

let fakeDocumentRef = null;

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles !== false;
    this.cancelable = true;
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
    this._stopped = false;
    Object.assign(this, init);
    this.type = type;
    this.bubbles = init.bubbles !== false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this._stopped = true; }
  stopImmediatePropagation() { this._stopped = true; }
}

class FakeNodeBase {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.nodeName = this.tagName;
    this.children = [];
    this.parentNode = null;
    this._attrs = {};
    this._listeners = {};
    this._className = '';
    this.id = '';
    this.type = '';
    this.title = '';
    this.value = '';
    this.disabled = false;
    this.hidden = false;
    this.href = '';
    this.src = '';
    this.alt = '';
    this.placeholder = '';
    this.rows = 0;
    this.maxLength = 0;
    this.tabIndex = 0;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.scrollTop = 0;
    this.checked = false;
    this.selected = false;
    this.open = false;
    this.lang = '';
    const owner = this;
    this.style = {
      setProperty(name, value) { this[name] = value; },
      removeProperty(name) { delete this[name]; },
      getPropertyValue(name) { return this[name] || ''; },
    };
    this.dataset = new Proxy({}, {
      set(target, prop, value) {
        target[prop] = String(value);
        owner._attrs[`data-${camelToKebab(prop)}`] = String(value);
        return true;
      },
      get(target, prop) { return target[prop]; },
      deleteProperty(target, prop) {
        delete target[prop];
        delete owner._attrs[`data-${camelToKebab(prop)}`];
        return true;
      },
    });
    const classList = {
      add: (...names) => {
        const set = new Set(owner.className.split(/\s+/).filter(Boolean));
        for (const name of names) set.add(name);
        owner.className = [...set].join(' ');
      },
      remove: (...names) => {
        const set = new Set(owner.className.split(/\s+/).filter(Boolean));
        for (const name of names) set.delete(name);
        owner.className = [...set].join(' ');
      },
      toggle: (name, force) => {
        const has = classList.contains(name);
        const next = force === undefined ? !has : Boolean(force);
        if (next) classList.add(name);
        else classList.remove(name);
        return next;
      },
      contains: (name) => owner.className.split(/\s+/).filter(Boolean).includes(name),
    };
    this.classList = classList;
  }

  get className() { return this._className; }
  set className(value) {
    this._className = String(value == null ? '' : value);
    this._attrs.class = this._className;
  }

  get textContent() {
    return this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    const text = String(value == null ? '' : value);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    if (text) {
      const node = new FakeText(text);
      node.parentNode = this;
      this.children.push(node);
    }
  }

  get isConnected() {
    let node = this;
    while (node) {
      if (node === fakeDocumentRef) return true;
      node = node.parentNode;
    }
    return false;
  }

  setAttribute(name, value) {
    const key = String(name);
    const val = value === undefined || value === null ? '' : String(value);
    this._attrs[key] = val;
    if (key === 'class') this._className = val;
    if (key === 'id') this.id = val;
    if (key === 'hidden') this.hidden = true;
    if (key === 'value') this.value = val;
  }
  getAttribute(name) {
    const key = String(name);
    if (key === 'disabled' && this.disabled) return '';
    if (key === 'hidden' && this.hidden) return '';
    return Object.prototype.hasOwnProperty.call(this._attrs, key) ? this._attrs[key] : null;
  }
  removeAttribute(name) {
    const key = String(name);
    delete this._attrs[key];
    if (key === 'class') this._className = '';
    if (key === 'hidden') this.hidden = false;
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...kids) {
    for (const kid of kids) {
      if (kid === null || kid === undefined || kid === false || kid === true) continue;
      if (Array.isArray(kid)) {
        this.append(...kid);
      } else if (kid instanceof FakeNodeBase) {
        this.appendChild(kid);
      } else {
        this.appendChild(new FakeText(String(kid)));
      }
    }
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) {
      this.children.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }
  replaceChildren(...kids) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...kids);
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }
  closest(selector) {
    let node = this;
    while (node && typeof node.matches === 'function') {
      if (node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  matches(selector) { return matchesSelector(this, selector); }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.tagName === '#TEXT' || child.tagName === '#DOCUMENT-FRAGMENT') {
          if (child.tagName === '#DOCUMENT-FRAGMENT') walk(child);
          continue;
        }
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  addEventListener(type, handler, options) {
    if (typeof handler !== 'function') return;
    const capture = options === true || Boolean(options && options.capture);
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push({ handler, capture });
  }
  removeEventListener(type, handler, options) {
    const capture = options === true || Boolean(options && options.capture);
    const list = this._listeners[type];
    if (!list) return;
    this._listeners[type] = list.filter((item) => !(item.handler === handler && item.capture === capture));
  }
  dispatchEvent(event) {
    if (!event || !event.type) return true;
    const path = [];
    let node = this;
    while (node) {
      path.push(node);
      if (node === fakeDocumentRef) break;
      node = node.parentNode;
    }
    if (path[path.length - 1] !== fakeDocumentRef) path.push(fakeDocumentRef);
    event.target = this;
    if (event.bubbles === false) path.length = Math.min(path.length, 1);
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const current = path[i];
      const list = current._listeners && current._listeners[event.type];
      if (!list) continue;
      event.currentTarget = current;
      for (const item of [...list]) {
        if (event._stopped) break;
        if (item.capture) item.handler.call(current, event);
      }
      if (event._stopped) break;
    }
    if (!event._stopped) {
      for (let i = 0; i < path.length; i += 1) {
        const current = path[i];
        const list = current._listeners && current._listeners[event.type];
        if (!list) continue;
        event.currentTarget = current;
        for (const item of [...list]) {
          if (event._stopped) break;
          if (!item.capture) item.handler.call(current, event);
        }
        if (event._stopped) break;
      }
    }
    return !event.defaultPrevented;
  }
  click() { this.dispatchEvent(new FakeEvent('click')); }
  focus() {
    if (this.disabled) return;
    if (this.closest && this.closest('[hidden]')) return;
    if (fakeDocumentRef) fakeDocumentRef.activeElement = this;
  }
  blur() {
    if (fakeDocumentRef && fakeDocumentRef.activeElement === this) {
      fakeDocumentRef.activeElement = fakeDocumentRef.body;
    }
  }
  select() {
    this.selectionStart = 0;
    this.selectionEnd = String(this.value || '').length;
  }
  setSelectionRange(start, end) {
    const length = String(this.value || '').length;
    const clamp = (n) => Math.max(0, Math.min(length, Number(n) || 0));
    this.selectionStart = clamp(start);
    this.selectionEnd = clamp(end);
  }
  scrollTo() {}
}

class FakeText extends FakeNodeBase {
  constructor(text) {
    super('#text');
    this._value = String(text == null ? '' : text);
  }
  get textContent() { return this._value; }
  set textContent(value) { this._value = String(value == null ? '' : value); }
}

class FakeDocument {
  constructor() {
    this._listeners = {};
    this.documentElement = new FakeNodeBase('html');
    this.documentElement.lang = 'zh-CN';
    this.body = new FakeNodeBase('body');
    this.body.parentNode = this;
    this.activeElement = this.body;
  }
  addEventListener(type, handler, options) {
    if (typeof handler !== 'function') return;
    const capture = options === true || Boolean(options && options.capture);
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push({ handler, capture });
  }
  removeEventListener(type, handler, options) {
    const capture = options === true || Boolean(options && options.capture);
    const list = this._listeners[type];
    if (!list) return;
    this._listeners[type] = list.filter((item) => !(item.handler === handler && item.capture === capture));
  }
  dispatchEvent(event) {
    if (!event) return true;
    event.target = this;
    const list = this._listeners[event.type] || [];
    for (const item of [...list]) {
      if (event._stopped) break;
      if (item.capture) item.handler.call(this, event);
    }
    if (!event._stopped) {
      for (const item of [...list]) {
        if (event._stopped) break;
        if (!item.capture) item.handler.call(this, event);
      }
    }
    return !event.defaultPrevented;
  }
  createElement(tag) { return new FakeNodeBase(tag); }
  createElementNS(_ns, tag) { return new FakeNodeBase(tag); }
  createTextNode(text) { return new FakeText(text); }
  createDocumentFragment() { return new FakeNodeBase('#document-fragment'); }
  querySelector(selector) {
    if (this.body.matches(selector)) return this.body;
    return this.body.querySelector(selector);
  }
  querySelectorAll(selector) {
    const out = [];
    if (this.body.matches(selector)) out.push(this.body);
    out.push(...this.body.querySelectorAll(selector));
    return out;
  }
  getElementById(id) {
    const found = this.querySelector(`#${String(id).replace(/[^\w-]/g, '')}`);
    return found || null;
  }
}

const fakeDocument = new FakeDocument();
fakeDocumentRef = fakeDocument;
globalThis.Node = FakeNodeBase;
globalThis.document = fakeDocument;

/* ==========================================================================
   Imports (after the DOM shim is installed)
   ========================================================================== */

const i18n = await import(pathToFileURL(path.join(REPO, 'web/js/i18n.js')).href);
const soul = await import(pathToFileURL(path.join(REPO, 'web/js/components/soul-editor.js')).href);
const identityPageMod = await import(pathToFileURL(path.join(REPO, 'web/js/components/identity-page.js')).href);
const { t } = i18n;

let checks = 0;
let failed = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (!ok) failed += 1;
  const suffix = ok || !detail ? '' : ` :: ${String(detail).slice(0, 500)}`;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${suffix}`);
}
async function group(name, fn) {
  try {
    await fn();
  } catch (error) {
    check(`${name}: no exception`, false, error && error.stack ? error.stack : String(error));
  }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle() {
  await tick();
  await tick();
  await tick();
}

function pressKey(key, init = {}) {
  const event = new FakeEvent('keydown', { key, ...init });
  fakeDocument.dispatchEvent(event);
  return event;
}

function makeCtx(overrides = {}) {
  const calls = [];
  const toasts = [];
  let identity = overrides.identity || {
    name: 'Mio',
    soul: '',
    tone: 'concise',
    language: 'zh-CN',
    updatedAt: '',
  };
  const failSave = { value: Boolean(overrides.failSave) };
  const failGet = { value: Boolean(overrides.failGet) };
  const ctx = {
    api: {
      async getIdentity() {
        calls.push({ name: 'getIdentity' });
        if (failGet.value) throw new Error('load boom');
        return { ok: true, identity: { ...identity } };
      },
      async saveIdentity(body) {
        calls.push({ name: 'saveIdentity', body });
        if (failSave.value) throw new Error('save boom');
        identity = { ...identity, ...body, updatedAt: '2026-12-21T11:02:00' };
        return { ok: true, identity: { ...identity } };
      },
    },
    toast: (message, kind) => { toasts.push({ message, kind }); },
    confirm: overrides.confirm,
  };
  return {
    ctx,
    calls,
    toasts,
    failSave,
    failGet,
    getIdentity: () => ({ ...identity }),
    setIdentity: (value) => { identity = value; },
  };
}

/* ==========================================================================
   1. i18n
   ========================================================================== */
await group('i18n', async () => {
  const zh = i18n.dictionaries.zh;
  const en = i18n.dictionaries.en;
  check('i18n: zh/en key sets identical', JSON.stringify(Object.keys(zh).sort()) === JSON.stringify(Object.keys(en).sort()));
  const required = [
    'soul.title', 'soul.cardTitle', 'soul.fileName', 'soul.edit', 'soul.editAria',
    'soul.empty', 'soul.loading', 'soul.loadFailed', 'soul.retry', 'soul.notSavedYet',
    'soul.savedAt', 'soul.savedToast', 'soul.saving', 'soul.save', 'soul.cancel',
    'soul.reset', 'soul.closeAria', 'soul.editorAria', 'soul.toolbarAria',
    'soul.textareaAria', 'soul.placeholder', 'soul.preview', 'soul.editTab',
    'soul.viewAria', 'soul.previewEmpty', 'soul.unsaved', 'soul.saveFailed',
    'soul.tooLong', 'soul.charCount', 'soul.discardTitle', 'soul.discardMessage',
    'soul.discardConfirm', 'soul.keepEditing', 'soul.format.bold', 'soul.format.italic',
    'soul.format.h1', 'soul.format.h2', 'soul.format.h3', 'soul.format.ul',
    'soul.format.ol', 'soul.placeholderBold', 'soul.placeholderItalic',
    'identity.card.title', 'identity.card.summaryAria', 'identity.card.defaultName',
    'identity.card.runtimeTitle',
  ];
  const missing = required.filter((key) => !(key in zh) || !(key in en) || !String(zh[key]) || !String(en[key]));
  check('i18n: required soul.* / identity.card.* keys exist in both locales', missing.length === 0, missing.join(','));
  check('i18n: zh copy uses 人设 and SOUL.md', zh['soul.title'] === '人设' && zh['soul.cardTitle'] === '人设' && zh['soul.fileName'] === 'SOUL.md');
  check('i18n: en copy is English', /persona/i.test(en['soul.title']) && en['soul.fileName'] === 'SOUL.md');
  const files = ['web/js/components/soul-editor.js', 'web/js/components/identity-page.js', 'web/js/components/activity-page.js'];
  const used = new Set();
  for (const rel of files) {
    const source = read(rel);
    for (const match of source.matchAll(/\bt\(\s*'([^']+)'/g)) used.add(match[1]);
    for (const match of source.matchAll(/\bt\(\s*"([^"]+)"/g)) used.add(match[1]);
  }
  const missingLiteral = [...used].filter((key) => !(key in zh));
  check('i18n: every literal t(key) in the v103 components exists in Chinese', missingLiteral.length === 0, missingLiteral.join(','));
  // dynamic keys used by toneLabel()/languageLabel()
  for (const key of ['identity.tone.default', 'identity.tone.concise', 'identity.tone.friendly', 'identity.tone.professional', 'identity.lang.auto', 'identity.lang.zh', 'identity.lang.en']) {
    check(`i18n: dynamic key ${key} exists in zh/en`, key in zh && key in en);
  }
});

/* ==========================================================================
   2. Pure helpers
   ========================================================================== */
await group('helpers', async () => {
  check('identityOf: {identity} envelope', soul.identityOf({ ok: true, identity: { soul: 'a' } }).soul === 'a');
  check('identityOf: {data:{identity}} envelope', soul.identityOf({ data: { identity: { name: 'N' } } }).name === 'N');
  check('identityOf: bare record', soul.identityOf({ name: 'A', soul: 'B', tone: 'friendly', language: 'en', updatedAt: 'x' }).tone === 'friendly');
  check('identityOf: invalid payload -> {}', JSON.stringify(soul.identityOf(null)) === '{}' && JSON.stringify(soul.identityOf('x')) === '{}');

  const lines = ['# 人设', '- 先给结论', '- 直接', '- 不编造', '- 第四行', '- 第五行', '- 第六行', '- 第七行'].join('\n');
  const excerpt = soul.soulExcerpt(lines);
  check('soulExcerpt: keeps the first 6 lines and appends an ellipsis', excerpt.includes('第五行') && !excerpt.includes('第六行') && excerpt.endsWith('…'));
  const long = 'x'.repeat(1000);
  const capped = soul.soulExcerpt(long, 6, 100);
  check('soulExcerpt: caps long content', capped.length === 101 && capped.endsWith('…'));
  check('soulExcerpt: empty soul -> empty string', soul.soulExcerpt('   ') === '');

  check('formatSavedAt: local timestamp', soul.formatSavedAt('2026-12-21T11:02:00') === '2026-12-21 11:02');
  check('formatSavedAt: invalid / empty -> empty string', soul.formatSavedAt('') === '' && soul.formatSavedAt('not-a-date') === '' && soul.formatSavedAt(null) === '');
  check('labels: tone/lang map through existing identity keys', soul.toneLabel('concise') === '简洁' && soul.toneLabel('bogus') === '默认' && soul.languageLabel('en') === 'English' && soul.languageLabel('bogus') === '自动（跟随界面）');

  // bold
  const bold = soul.applySoulFormat('hello world', 0, 5, 'bold');
  check('format bold: wraps the selection and selects the inner text', bold.text === '**hello** world' && bold.selectionStart === 2 && bold.selectionEnd === 7, JSON.stringify(bold));
  const boldEmpty = soul.applySoulFormat('', 0, 0, 'bold');
  check('format bold: empty selection inserts placeholder markup', boldEmpty.text === '**加粗文本**' && boldEmpty.selectionStart === 2 && boldEmpty.selectionEnd === 6, JSON.stringify(boldEmpty));
  const boldOff = soul.applySoulFormat('**hello** world', 2, 7, 'bold');
  check('format bold: toggles existing markers off', boldOff.text === 'hello world' && boldOff.selectionStart === 0 && boldOff.selectionEnd === 5, JSON.stringify(boldOff));
  // italic
  const italic = soul.applySoulFormat('abc', 0, 3, 'italic');
  check('format italic: wraps with single asterisks', italic.text === '*abc*' && italic.selectionStart === 1 && italic.selectionEnd === 4, JSON.stringify(italic));
  // headings
  check('format h1: prefixes the current line', soul.applySoulFormat('hello', 0, 0, 'h1').text === '# hello');
  check('format h2: replaces an existing heading marker', soul.applySoulFormat('# title', 0, 0, 'h2').text === '## title');
  check('format h3: selected multi-line block', soul.applySoulFormat('a\nb', 0, 3, 'h3').text === '### a\n### b');
  // lists
  check('format ul: prefixes every selected line', soul.applySoulFormat('a\nb\nc', 0, 5, 'ul').text === '- a\n- b\n- c');
  check('format ol: numbers selected lines', soul.applySoulFormat('a\nb', 0, 3, 'ol').text === '1. a\n2. b');
  check('format ul: converts an ordered marker', soul.applySoulFormat('1. a', 0, 0, 'ul').text === '- a');
  check('format unknown action: leaves the text unchanged', soul.applySoulFormat('x', 0, 1, 'nope').text === 'x');

  const rendered = soul.renderSoulMarkdown('## 标题\n\n**粗体** 与 - 列表\n\n- 一\n- 二\n\n```\n# 代码里的井号\n```');
  check('renderSoulMarkdown: heading becomes a real heading element', Boolean(rendered.querySelector('h2')) && rendered.querySelector('h2').textContent === '标题');
  check('renderSoulMarkdown: other blocks still go through renderMarkdown', Boolean(rendered.querySelector('strong')) && rendered.querySelector('strong').textContent === '粗体' && rendered.querySelectorAll('li').length === 2);
  check('renderSoulMarkdown: fenced code keeps # lines untouched', rendered.textContent.includes('# 代码里的井号') && !rendered.textContent.includes('## 标题'));
});

/* ==========================================================================
   3. Persona card + editor (real DOM shim)
   ========================================================================== */
await group('card', async () => {
  const env = makeCtx();
  fakeDocument.body.replaceChildren();
  const card = soul.createSoulCard(env.ctx);
  fakeDocument.body.append(card.el);
  check('card: title 人设 + SOUL.md + empty hint', card.el.querySelector('.soul-card__title').textContent === '人设'
    && card.el.querySelector('.soul-card__file').textContent === 'SOUL.md'
    && card.el.querySelector('.soul-card__empty').textContent.includes('还没有人设'));
  check('card: empty state shows 尚未保存', card.el.querySelector('.soul-card__time').textContent === '尚未保存');
  card.setIdentity({ name: 'Mio', soul: '**先给结论**\n\n- 直接\n- 不编造', tone: 'friendly', language: 'zh-CN', updatedAt: '2026-12-21T11:02:00' });
  const preview = card.el.querySelector('.soul-card__preview');
  check('card: markdown preview uses renderMarkdown (strong + list)', Boolean(preview.querySelector('strong')) && preview.querySelector('strong').textContent === '先给结论' && preview.querySelectorAll('li').length === 2);
  check('card: preview contains no raw markers as text', !preview.textContent.includes('**') && !preview.textContent.includes('- '));
  check('card: updatedAt renders as 已保存 · time', card.el.querySelector('.soul-card__time').textContent === '已保存 · 2026-12-21 11:02');
  card.setIdentity({ soul: '' });
  check('card: clearing the soul returns to the empty state', card.el.classList.contains('is-empty') && Boolean(card.el.querySelector('.soul-card__empty')));

  // clicking the edit button opens the editor (title/file/dialog) and closes it
  card.setIdentity({ name: 'Mio', soul: 'old soul', updatedAt: '2026-12-21T10:00:00' });
  const editBtn = card.el.querySelector('.soul-card__edit');
  check('card: edit button has aria-label/title', editBtn.getAttribute('aria-label') === '编辑人设（SOUL.md）' && editBtn.getAttribute('title') === '编辑人设（SOUL.md）');
  editBtn.click();
  const layer = fakeDocument.body.querySelector('.soul-layer');
  check('card: clicking edit opens the body-level persona dialog', Boolean(layer) && layer.classList.contains('is-open')
    && layer.querySelector('[role="dialog"]').getAttribute('aria-modal') === 'true'
    && layer.querySelector('.soul-editor__title').textContent === '人设'
    && layer.querySelector('.soul-editor__file').textContent === 'SOUL.md'
    && layer.querySelector('.soul-editor__textarea').value === 'old soul');
  card.getEditor().close(true);
  check('card: editor close removes the overlay from the body', !fakeDocument.body.querySelector('.soul-layer'));
});

await group('editor', async () => {
  const env = makeCtx({ identity: { name: 'Mio', soul: 'old soul', tone: 'concise', language: 'zh-CN', updatedAt: '2026-12-21T10:00:00' } });
  fakeDocument.body.replaceChildren();
  const trigger = new FakeNodeBase('button');
  fakeDocument.body.append(trigger);
  trigger.focus();
  const saved = [];
  const editor = soul.createSoulEditor(env.ctx, { onSaved: (record) => saved.push(record) });
  editor.open({ ...env.getIdentity(), soul: 'old soul' });
  const layer = editor.elements.panel.parentNode;
  const { textarea, toolbar, previewHost, statusNode, saveBtn, resetBtn, closeBtn, panel, backdrop } = editor.elements;

  check('editor: dialog role, aria-modal, aria-labelledby, aria-busy', panel.getAttribute('role') === 'dialog' && panel.getAttribute('aria-modal') === 'true'
    && Boolean(panel.getAttribute('aria-labelledby')) && panel.getAttribute('aria-busy') === 'false');
  check('editor: title 人设 / SOUL.md', panel.querySelector('.soul-editor__title').textContent === '人设' && panel.querySelector('.soul-editor__file').textContent === 'SOUL.md');
  check('editor: opens focused on the textarea', fakeDocument.activeElement === textarea);
  check('editor: status shows 已保存 · updatedAt', statusNode.textContent === '已保存 · 2026-12-21 10:00' && statusNode.classList.contains('is-ok'));
  check('editor: char count is rendered', panel.querySelector('.soul-editor__count').textContent === '8 / 4000');

  // toolbar buttons: 7 actions with aria-label + title
  const toolButtons = toolbar.querySelectorAll('.soul-tool');
  check('editor: toolbar has 7 format buttons', toolbar.getAttribute('role') === 'toolbar' && toolButtons.length === 7, `count=${toolButtons.length}`);
  check('editor: every toolbar button has aria-label + title', toolButtons.every((btn) => btn.getAttribute('aria-label') && btn.getAttribute('title') === btn.getAttribute('aria-label')));
  check('editor: toolbar labels are localized', toolButtons.map((btn) => btn.getAttribute('aria-label')).join('|') === '加粗|斜体|一级标题|二级标题|三级标题|无序列表|有序列表');

  // select "hello" in "hello world" and click B
  textarea.value = 'hello world';
  textarea.dispatchEvent(new FakeEvent('input'));
  textarea.setSelectionRange(0, 5);
  toolbar.querySelector('[data-action="bold"]').click();
  check('editor: B wraps the selected text', textarea.value === '**hello** world' && textarea.selectionStart === 2 && textarea.selectionEnd === 7, textarea.value);
  textarea.setSelectionRange(0, textarea.value.length);
  toolbar.querySelector('[data-action="h2"]').click();
  check('editor: H2 prefixes the line', textarea.value === '## **hello** world', textarea.value);
  textarea.setSelectionRange(0, textarea.value.length);
  toolbar.querySelector('[data-action="ul"]').click();
  check('editor: bullet-list button inserts - ', textarea.value.startsWith('- '), textarea.value);
  textarea.setSelectionRange(0, textarea.value.length);
  toolbar.querySelector('[data-action="ol"]').click();
  check('editor: numbered-list button inserts 1. ', textarea.value.startsWith('1. '), textarea.value);
  check('editor: edits mark the draft dirty', statusNode.textContent === '有未保存的修改' && editor.isDirty() === true && !resetBtn.disabled);

  // reset restores the original soul without saving
  resetBtn.click();
  check('editor: reset restores the saved soul and clears dirty', textarea.value === 'old soul' && editor.isDirty() === false && env.calls.every((call) => call.name !== 'saveIdentity'));

  // preview toggle uses renderMarkdown and never touches innerHTML
  textarea.value = '**加粗** 与 *斜体*\n\n- 第一条\n- 第二条';
  textarea.dispatchEvent(new FakeEvent('input'));
  panel.querySelector('.soul-view__btn[data-view="preview"]').click();
  const editorPane = panel.querySelector('.soul-editor__pane');
  const previewPane = panel.querySelector('.soul-editor__previewpane');
  check('editor: preview hides the textarea pane and shows the preview pane', editorPane.hidden === true && previewPane.hidden === false);
  check('editor: preview renders markdown via renderMarkdown', Boolean(previewHost.querySelector('strong')) && previewHost.querySelector('strong').textContent === '加粗'
    && Boolean(previewHost.querySelector('em')) && previewHost.querySelectorAll('li').length === 2);
  check('editor: preview toggle reflects aria-pressed', panel.querySelector('.soul-view__btn[data-view="preview"]').getAttribute('aria-pressed') === 'true'
    && panel.querySelector('.soul-view__btn[data-view="edit"]').getAttribute('aria-pressed') === 'false');
  panel.querySelector('.soul-view__btn[data-view="edit"]').click();
  check('editor: edit toggle brings the textarea back', editorPane.hidden === false && previewPane.hidden === true);

  // Ctrl/Cmd+S saves through api.saveIdentity({ soul })
  textarea.value = 'new soul';
  textarea.dispatchEvent(new FakeEvent('input'));
  const evt = pressKey('s', { ctrlKey: true });
  check('editor: Ctrl+S prevents the browser default', evt.defaultPrevented === true);
  await settle();
  check('editor: save calls api.saveIdentity({ soul }) exactly once', env.calls.filter((call) => call.name === 'saveIdentity').length === 1
    && env.calls.find((call) => call.name === 'saveIdentity').body.soul === 'new soul');
  check('editor: successful save shows 已保存 · new updatedAt', statusNode.textContent === '已保存 · 2026-12-21 11:02' && statusNode.classList.contains('is-ok'));
  check('editor: successful save clears dirty and notifies onSaved', editor.isDirty() === false && saved.length === 1 && saved[0].soul === 'new soul' && saved[0].updatedAt === '2026-12-21T11:02:00');
  check('editor: save button is re-enabled after saving', saveBtn.disabled === false);

  // meta key also saves (macOS Cmd+S)
  textarea.value = 'cmd soul';
  textarea.dispatchEvent(new FakeEvent('input'));
  pressKey('s', { metaKey: true });
  await settle();
  check('editor: Cmd+S saves as well', env.calls.filter((call) => call.name === 'saveIdentity').length === 2
    && env.calls.filter((call) => call.name === 'saveIdentity')[1].body.soul === 'cmd soul');

  // focus trap wraps from the last focusable to the first
  const focusables = panel.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
  const last = focusables[focusables.length - 1];
  const first = focusables[0];
  last.focus();
  pressKey('Tab');
  check('editor: Tab on the last control wraps to the first (focus trap)', fakeDocument.activeElement === first, `first=${first && first.className} last=${last && last.className}`);

  // unsaved close: confirm false keeps the editor and the draft
  textarea.value = 'dirty draft';
  textarea.dispatchEvent(new FakeEvent('input'));
  const confirms = [];
  env.ctx.confirm = async (options) => {
    confirms.push(options);
    return false;
  };
  const esc = pressKey('Escape');
  check('editor: Escape is owned by the dialog (propagation stopped)', esc.defaultPrevented === true && esc._stopped === true);
  await settle();
  check('editor: unsaved close asks for confirmation', confirms.length === 1 && confirms[0].title === '放弃未保存的修改？' && confirms[0].confirmLabel === '放弃修改' && confirms[0].cancelLabel === '继续编辑');
  check('editor: declining the confirm keeps the editor open with the draft', editor.isOpen() === true && textarea.value === 'dirty draft' && editor.isDirty() === true);

  // confirm true on close button discards and closes
  env.ctx.confirm = async (options) => {
    confirms.push(options);
    return true;
  };
  closeBtn.click();
  await settle();
  check('editor: accepting the confirm closes the overlay and discards the draft', editor.isOpen() === false && !fakeDocument.body.querySelector('.soul-layer'));
  check('editor: focus returns to the element that opened the dialog', fakeDocument.activeElement === trigger);
  check('editor: closing detaches the document key listener', !(fakeDocument._listeners.keydown || []).length);

  // backdrop click also asks when dirty
  editor.open({ soul: 'base' });
  textarea.value = 'changed';
  textarea.dispatchEvent(new FakeEvent('input'));
  env.ctx.confirm = async (options) => {
    confirms.push(options);
    return false;
  };
  const before = confirms.length;
  backdrop.click();
  await settle();
  check('editor: backdrop click triggers the unsaved confirmation', confirms.length === before + 1 && editor.isOpen() === true);
  editor.close(true);

  // save failure keeps the draft and shows the error
  const failEnv = makeCtx({ identity: { name: 'Mio', soul: 'base', updatedAt: '' }, failSave: true });
  const failEditor = soul.createSoulEditor(failEnv.ctx);
  failEditor.open({ soul: 'base' });
  const failTextarea = failEditor.elements.textarea;
  failTextarea.value = 'keep this draft';
  failTextarea.dispatchEvent(new FakeEvent('input'));
  failEditor.elements.saveBtn.click();
  await settle();
  check('editor: failed save keeps the overlay, draft, and dirty state', failEditor.isOpen() === true && failTextarea.value === 'keep this draft' && failEditor.isDirty() === true);
  check('editor: failed save shows an error status', failEditor.elements.statusNode.textContent.includes('保存失败') && failEditor.elements.statusNode.classList.contains('is-error'));
  failEditor.close(true);

  // opening without ctx.confirm uses the built-in alertdialog fallback
  const noConfirmEnv = makeCtx();
  const noConfirmEditor = soul.createSoulEditor({ api: noConfirmEnv.ctx.api });
  noConfirmEditor.open({ soul: 'base' });
  const ncTextarea = noConfirmEditor.elements.textarea;
  ncTextarea.value = 'draft';
  ncTextarea.dispatchEvent(new FakeEvent('input'));
  ncTextarea.blur();
  noConfirmEditor.elements.closeBtn.click();
  await settle();
  const alert = fakeDocument.body.querySelector('[role="alertdialog"]');
  check('editor: fallback confirm dialog appears without ctx.confirm', Boolean(alert) && noConfirmEditor.isOpen() === true && alert.textContent.includes('放弃未保存的修改？'));
  alert.querySelector('.soul-confirm__discard').click();
  await settle();
  check('editor: fallback confirm discard closes the editor', noConfirmEditor.isOpen() === false && !fakeDocument.body.querySelector('.soul-layer'));
});

/* ==========================================================================
   4. Identity panel (right-panel 身份 tab)
   ========================================================================== */
await group('identity-panel', async () => {
  const env = makeCtx({
    identity: { name: 'Mio', soul: '**先给结论**\n\n- 直接', tone: 'friendly', language: 'en', updatedAt: '2026-12-21T11:02:00' },
  });
  fakeDocument.body.replaceChildren();
  const panel = identityPageMod.createIdentityPanel(env.ctx);
  fakeDocument.body.append(panel.el);
  check('panel: initial persona card is in the empty state', panel.el.querySelector('.soul-card__empty').textContent.includes('还没有人设'));
  check('panel: no memory card is rendered', !/记忆|MEMORY|Memory/.test(panel.el.textContent) && !panel.el.querySelector('[class*="memory"]'));

  panel.update({ owner: 'agent', health: { mode: 'local-chrome', browserAvailable: true, dockerAvailable: true, dshReady: true } }, true);
  await settle();
  check('panel: summary shows name, tone/lang, saved time', panel.el.querySelector('.identity-panel__name').textContent === 'Mio'
    && panel.el.querySelector('.identity-panel__meta').textContent === '友好 · English'
    && panel.el.querySelector('.identity-panel__time').textContent === '已保存 · 2026-12-21 11:02');
  check('panel: getIdentity is called once on activation', env.calls.filter((call) => call.name === 'getIdentity').length === 1);
  const preview = panel.el.querySelector('.soul-card__preview');
  check('panel: persona card preview renders markdown', Boolean(preview.querySelector('strong')) && preview.querySelector('strong').textContent === '先给结论');
  check('panel: runtime rows reuse browser-control / runtime labels', panel.el.textContent.includes('浏览器控制权') && panel.el.textContent.includes('执行环境')
    && panel.el.textContent.includes('local-chrome'));
  panel.update({ owner: 'human', health: null }, true);
  check('panel: runtime rows reflect human control / unknown health', panel.el.textContent.includes('你正在接管真实浏览器。') && panel.el.textContent.includes('尚未读取 gateway 健康状态。'));
  check('panel: re-render while active does not refetch', env.calls.filter((call) => call.name === 'getIdentity').length === 1);
  panel.update({}, false);
  panel.update({}, true);
  await settle();
  check('panel: re-entering the 身份 tab refetches identity', env.calls.filter((call) => call.name === 'getIdentity').length === 2);

  // card edit -> editor save updates the panel summary + card
  panel.el.querySelector('.soul-card__edit').click();
  const layer = fakeDocument.body.querySelector('.soul-layer');
  check('panel: card edit opens the persona editor', Boolean(layer) && layer.classList.contains('is-open'));
  const textarea = layer.querySelector('.soul-editor__textarea');
  textarea.value = '**更新后**\n\n- 新准则';
  textarea.dispatchEvent(new FakeEvent('input'));
  layer.querySelector('.soul-editor__save').click();
  await settle();
  check('panel: saving from the editor refreshes the persona card', panel.el.querySelector('.soul-card__preview').querySelector('strong').textContent === '更新后'
    && panel.el.querySelector('.soul-card__time').textContent === '已保存 · 2026-12-21 11:02');
  layer.querySelector('.soul-editor__close').click();
  await settle();
  check('panel: clean editor closes without a confirm', !fakeDocument.body.querySelector('.soul-layer'));

  // load failure -> error + retry
  const failEnv = makeCtx({ failGet: true });
  const failPanel = identityPageMod.createIdentityPanel(failEnv.ctx);
  fakeDocument.body.append(failPanel.el);
  failPanel.update({}, true);
  await settle();
  check('panel: load failure shows an error with retry', failPanel.el.querySelector('.identity-panel__error').hidden === false
    && failPanel.el.querySelector('.identity-panel__error-text').textContent.includes('载入人设失败')
    && Boolean(failPanel.el.querySelector('.identity-panel__retry')));
  failEnv.failGet.value = false;
  failEnv.setIdentity({ name: 'Retry', soul: '', updatedAt: '' });
  failPanel.el.querySelector('.identity-panel__retry').click();
  await settle();
  check('panel: retry loads identity and clears the error', failPanel.el.querySelector('.identity-panel__error').hidden === true
    && failPanel.el.querySelector('.identity-panel__name').textContent === 'Retry');
});

/* ==========================================================================
   5. Identity page keeps the form and routes soul through the card
   ========================================================================== */
await group('identity-page', async () => {
  const env = makeCtx({
    identity: { name: 'Mio', soul: '**卡片人设**', tone: 'concise', language: 'en', updatedAt: '2026-12-21T11:02:00' },
  });
  fakeDocument.body.replaceChildren();
  const page = identityPageMod.createIdentityPage(env.ctx);
  fakeDocument.body.append(page.el);
  page.update({ view: 'identity' });
  await settle();
  const nameInput = page.el.querySelector('input');
  const selects = page.el.querySelectorAll('select');
  check('page: keeps name / tone / language form fields', Boolean(nameInput) && nameInput.value === 'Mio' && selects.length === 2
    && selects[0].value === 'concise' && selects[1].value === 'en');
  check('page: persona field is the Muse card (old soul textarea removed)', Boolean(page.el.querySelector('.soul-card')) && !page.el.querySelector('.v37e-soul')
    && page.el.querySelector('.soul-card__preview').querySelector('strong').textContent === '卡片人设');
  check('page: still imports/exports profile JSON', page.el.querySelectorAll('textarea').length === 1 && page.el.textContent.includes('导入 / 导出'));
  const form = page.el.querySelector('form');
  form.dispatchEvent(new FakeEvent('submit'));
  await settle();
  const save = env.calls.find((call) => call.name === 'saveIdentity');
  check('page: form save carries the soul saved through the card', Boolean(save) && save.body.name === 'Mio' && save.body.soul === '**卡片人设**'
    && save.body.tone === 'concise' && save.body.language === 'en', JSON.stringify(save && save.body));
  // opening the editor from the page card and saving updates the card + soulValue
  page.el.querySelector('.soul-card__edit').click();
  const layer = fakeDocument.body.querySelector('.soul-layer');
  const textarea = layer.querySelector('.soul-editor__textarea');
  textarea.value = '**页面新人设**';
  textarea.dispatchEvent(new FakeEvent('input'));
  layer.querySelector('.soul-editor__save').click();
  await settle();
  check('page: editor save updates the page card preview', page.el.querySelector('.soul-card__preview').querySelector('strong').textContent === '页面新人设');
  layer.querySelector('.soul-editor__close').click();
  await settle();
  form.dispatchEvent(new FakeEvent('submit'));
  await settle();
  const saves = env.calls.filter((call) => call.name === 'saveIdentity');
  check('page: later form save uses the editor-updated soul', saves[saves.length - 1].body.soul === '**页面新人设**');
});

/* ==========================================================================
   6. Static wiring / safety
   ========================================================================== */
await group('static', async () => {
  const editorSrc = read('web/js/components/soul-editor.js');
  const identitySrc = read('web/js/components/identity-page.js');
  const activitySrc = read('web/js/components/activity-page.js');
  const appSrc = read('web/js/app.js');
  const indexHtml = read('web/index.html');
  const css = read('web/css/v103-soul.css');

  check('soul-editor: no innerHTML / srcdoc / eval', !/innerHTML/.test(editorSrc) && !/srcdoc/.test(editorSrc) && !/\beval\(/.test(editorSrc));
  check('soul-editor: reuses renderMarkdown for preview and card', /import \{ renderMarkdown \} from '\.\.\/utils\/markdown\.js'/.test(editorSrc)
    && (editorSrc.match(/renderMarkdown\(/g) || []).length >= 1 && (editorSrc.match(/renderSoulMarkdown\(/g) || []).length >= 3);
  check('soul-editor: toolbar covers B/I/H1/H2/H3/ul/ol', ['bold', 'italic', 'h1', 'h2', 'h3', 'ul', 'ol'].every((action) => editorSrc.includes(`action: '${action}'`)));
  check('soul-editor: toolbar buttons expose aria-label + title', editorSrc.includes("'aria-label': label") && editorSrc.includes('title: label'));
  check('soul-editor: saves via api.saveIdentity({ soul })', editorSrc.includes('api.saveIdentity') && editorSrc.includes('{ soul: draft }'));
  check('soul-editor: Ctrl/Cmd+S shortcut + Escape close + focus trap', editorSrc.includes("toLowerCase() === 's'") && editorSrc.includes('(event.ctrlKey || event.metaKey)')
    && editorSrc.includes("key === 'Escape'") && editorSrc.includes('function trapFocus') && editorSrc.includes('function focusableIn'));
  check('soul-editor: dialog semantics + body-level append + focus restore', editorSrc.includes("role: 'dialog'") && editorSrc.includes("'aria-modal': 'true'")
    && editorSrc.includes('document.body.append(layer)') && editorSrc.includes('previous.focus({ preventScroll: true })'));
  check('soul-editor: unsaved close uses ctx.confirm with discard copy', editorSrc.includes("typeof ctx.confirm === 'function'") && editorSrc.includes("t('soul.discardTitle')")
    && editorSrc.includes("t('soul.discardConfirm')") && editorSrc.includes("role: 'alertdialog'"));
  check('soul-editor: no memory card / memory editor code', !/memory|Memory|MEMORY|记忆/.test(editorSrc));

  check('identity-page: exports createIdentityPanel + uses the shared card', /export function createIdentityPanel/.test(identitySrc) && identitySrc.includes('createSoulCard(ctx')
    && identitySrc.includes("from './soul-editor.js'"));
  const panelSrc = identitySrc.slice(identitySrc.indexOf('export function createIdentityPanel'));
  check('identity-page: panel has summary + persona card + runtime, no memory card', panelSrc.includes('identity.card.summaryAria') && panelSrc.includes('soulCard.el')
    && panelSrc.includes('identity.card.runtimeTitle') && !/记忆|memory|Memory|MEMORY/.test(panelSrc));
  check('identity-page: old soul textarea removed; form keeps name/tone/language', !identitySrc.includes('v37e-soul') && !identitySrc.includes('soulInput'));

  check('activity-page: 身份 tab renders the identity panel', activitySrc.includes("from './identity-page.js'") && activitySrc.includes('createIdentityPanel(ctx')
    && activitySrc.includes('identityPanel.update(state, permissionsActive)') && activitySrc.includes("activeSegment === 'permissions'"));
  check('app: imports + closes the soul editor and defers Escape', appSrc.includes("from './components/soul-editor.js'") && appSrc.includes('closeSoulEditor()')
    && appSrc.includes('isSoulEditorOpen()'));
  check('index.html: v103-soul.css linked after v99-docs.css', /v99-docs\.css[\s\S]*?v103-soul\.css/.test(indexHtml) && indexHtml.includes('href="./css/v103-soul.css"'));
  check('css: editor layer sits between docs viewer(70) and browser(80)', /\.soul-layer\s*\{[^}]*position:\s*fixed[^}]*z-index:\s*75/.test(css));
  check('css: card, panel, toolbar, preview, confirm styles exist', ['.soul-card', '.identity-panel__summary', '.soul-editor__toolbar', '.soul-editor__preview', '.soul-confirm', '.soul-editor__textarea'].every((sel) => css.includes(sel)));
  check('css: hidden panes are explicitly hidden', css.includes('.soul-editor__pane[hidden]') && css.includes('.soul-editor__previewpane[hidden]'));

  // node --check on every changed JS module
  const files = ['web/js/components/soul-editor.js', 'web/js/components/identity-page.js', 'web/js/components/activity-page.js', 'web/js/i18n.js', 'web/js/app.js'];
  for (const rel of files) {
    const result = spawnSync(process.execPath, ['--check', path.join(REPO, rel)], { encoding: 'utf8' });
    check(`node --check ${rel}`, result.status === 0, result.stderr || '');
  }
});

console.log(`\n== v103 soul: ${checks - failed}/${checks} passed ==`);
process.exit(failed === 0 ? 0 : 1);
