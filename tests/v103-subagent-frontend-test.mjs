// v103-subagent-frontend-test.mjs — offline regression for the Muse-style
// task detail dialog + subagent flow visualization.
//
// Zero deps, no gateway, no browser. Covers:
//   - i18n: taskDetail.* / subagent.* keys exist in zh+en with identical key
//     sets and every literal t(key) used by the touched components resolves;
//   - static wiring: no innerHTML in new/edited UI code, app.js subscribes to
//     control-WS `subagent` events via publishSubagentEvent, activity page
//     exposes the detail entry on cards and inline trace, index.html links
//     v103-subagent.css after the bundle, CSS layer/z-index/stacking rules;
//   - grouping adapter: span.subagent, attrs.subagentId fallbacks, parent
//     inheritance, main-flow subagent tool_call spans stay in the main list,
//     group index ordering, trace-level directory enrichment, no-subagent
//     traces unchanged;
//   - detail dialog lifecycle: task/prompt title, status badge, duration/tokens,
//     left step tree + subagent groups, right summary (finalText / failure
//     attribution) and selected-step details (tool/status/duration/times/attrs),
//     group collapse, aria dialog semantics, Escape close + focus return,
//     Tab focus trap, loading / error+retry / empty / unavailable states;
//   - realtime: publishSubagentEvent -> debounced trace refetch only for the
//     matching task, selection preserved, no refetch after close; inline trace
//     panel also refreshes on matching events;
//   - inline trace panel keeps v88 behavior and adds the optional detail entry;
//   - en locale rendering; node --check for every touched JS file.
//
// Run: node tests/v103-subagent-frontend-test.mjs

/* ------------------------------------------------------------------ */
/* DOM shim (same shape as v64/v67/v70/v74/v88 offline tests)          */
/* ------------------------------------------------------------------ */
function classListOf(node) {
  return String((node && node.className) || '').split(/\s+/).filter(Boolean);
}

function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let quoted = '';
  let current = '';
  for (const ch of String(text || '')) {
    if (quoted) {
      current += ch;
      if (ch === quoted) quoted = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoted = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (ch === separator && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function parseSelectorGroup(selector) {
  const tokens = [];
  let buffer = '';
  let nextCombinator = ' ';
  const flush = () => {
    const value = buffer.trim();
    buffer = '';
    if (!value) return;
    tokens.push({ compound: value, combinator: tokens.length ? nextCombinator : null });
    nextCombinator = ' ';
  };
  for (const ch of String(selector || '')) {
    if (ch === '>') {
      flush();
      nextCombinator = '>';
    } else if (/\s/.test(ch)) {
      flush();
    } else {
      buffer += ch;
    }
  }
  flush();
  return tokens;
}

function matchesCompound(node, compound) {
  if (!node || node.tagName === '#TEXT' || node.tagName === '#FRAGMENT') return false;
  let rest = String(compound || '').trim();
  if (!rest) return false;
  const negatives = [];
  rest = rest.replace(/:not\(([^()]*)\)/g, (_all, inner) => {
    negatives.push(inner.trim());
    return '';
  });
  const tagMatch = /^([a-zA-Z][\w-]*)/.exec(rest);
  if (tagMatch) {
    if (node.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  rest = rest.replace(/^\*/, '');
  const check = (name, value, op) => {
    const actual = node.getAttribute(name);
    if (actual === null) return false;
    if (!op) return true;
    if (op === '=') return String(actual) === value;
    if (op === '^=') return String(actual).startsWith(value);
    if (op === '$=') return String(actual).endsWith(value);
    if (op === '*=') return String(actual).includes(value);
    if (op === '~=') return String(actual).split(/\s+/).includes(value);
    return false;
  };
  let matched;
  while ((matched = /\.([\w-]+)|#([\w-]+)|\[([^\]]+)\]/.exec(rest))) {
    if (matched[1]) {
      if (!classListOf(node).includes(matched[1])) return false;
    } else if (matched[2]) {
      if (String(node.id || '') !== matched[2]) return false;
    } else {
      const expr = matched[3].trim();
      const eq = /^([^\s=~^$*|]+)\s*([~^$*|]?=)?\s*(.*)$/.exec(expr);
      const name = eq ? eq[1] : expr;
      const op = eq ? eq[2] || '' : '';
      const value = eq ? eq[3].replace(/^["']|["']$/g, '') : '';
      if (!check(name, value, op)) return false;
    }
    rest = rest.slice(matched.index + matched[0].length);
  }
  if (rest.trim()) return false;
  for (const negative of negatives) {
    if (matchesCompound(node, negative)) return false;
  }
  return true;
}

function matchSteps(node, steps, index) {
  if (!matchesCompound(node, steps[index].compound)) return false;
  if (index === 0) return true;
  const combinator = steps[index].combinator;
  if (combinator === '>') {
    return Boolean(node.parentNode) && matchSteps(node.parentNode, steps, index - 1);
  }
  let parent = node.parentNode;
  while (parent) {
    if (matchSteps(parent, steps, index - 1)) return true;
    parent = parent.parentNode;
  }
  return false;
}

function matchesSelector(node, selector) {
  const groups = splitTopLevel(selector, ',').map(parseSelectorGroup);
  return groups.some((steps) => steps.length > 0 && matchSteps(node, steps, steps.length - 1));
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.parentNode = null;
    this.open = false;
    this.hidden = false;
    this.disabled = false;
    this.inert = false;
    this.id = '';
    this.type = '';
    this.value = '';
    this.placeholder = '';
    this.title = '';
    this.tabIndex = 0;
    this.htmlFor = '';
    this._text = '';
    this._className = '';
    this.style = {
      setProperty(name, value) {
        this[name] = value;
      },
    };
    this.classList = {
      add: (...names) => {
        const set = new Set(classListOf(this));
        for (const name of names) if (name) set.add(name);
        this._className = [...set].join(' ');
        this.attributes.class = this._className;
      },
      remove: (...names) => {
        const set = new Set(classListOf(this));
        for (const name of names) set.delete(name);
        this._className = [...set].join(' ');
        this.attributes.class = this._className;
      },
      toggle: (name, force) => {
        const has = classListOf(this).includes(name);
        const next = typeof force === 'boolean' ? force : !has;
        this.classList[next ? 'add' : 'remove'](name);
        return next;
      },
      contains: (name) => classListOf(this).includes(name),
    };
  }
  get className() {
    return this._className;
  }
  set className(value) {
    this._className = String(value == null ? '' : value);
    this.attributes.class = this._className;
  }
  get textContent() {
    if (this.children.length) return this.children.map((child) => child.textContent).join('');
    return this._text;
  }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = String(value == null ? '' : value);
  }
  appendChild(child) {
    if (!child) return child;
    if (typeof child !== 'object') child = new FakeText(String(child));
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...kids) {
    for (const kid of kids) {
      if (kid === null || kid === undefined || kid === false || kid === true) continue;
      if (Array.isArray(kid)) this.append(...kid);
      else if (typeof kid === 'object') this.appendChild(kid);
      else this.appendChild(new FakeText(String(kid)));
    }
  }
  replaceChildren(...kids) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = '';
    this.append(...kids);
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) {
      this.children.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  replaceWith(node) {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    parent.children[index] = node;
    if (node) node.parentNode = parent;
    this.parentNode = null;
  }
  setAttribute(name, value) {
    const key = String(name);
    const text = value === true ? '' : String(value == null ? '' : value);
    this.attributes[key] = text;
    if (key === 'class') this._className = text;
    if (key === 'id') this.id = text;
    if (key === 'type') this.type = text;
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_all, ch) => ch.toUpperCase());
      this.dataset[camel] = text;
    }
  }
  getAttribute(name) {
    const key = String(name);
    if (Object.prototype.hasOwnProperty.call(this.attributes, key)) return this.attributes[key];
    if (key === 'class') return this._className || null;
    if (key === 'id') return this.id || null;
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_all, ch) => ch.toUpperCase());
      if (Object.prototype.hasOwnProperty.call(this.dataset, camel)) return String(this.dataset[camel]);
    }
    return null;
  }
  removeAttribute(name) {
    const key = String(name);
    delete this.attributes[key];
    if (key === 'class') this._className = '';
    if (key === 'id') this.id = '';
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_all, ch) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }
  addEventListener(type, handler) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(handler);
  }
  removeEventListener(type, handler) {
    const list = this.listeners[type];
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    const raw = typeof event === 'string' ? { type: event } : event || {};
    const ev = {
      type: raw.type,
      bubbles: raw.bubbles !== false,
      cancelable: raw.cancelable !== false,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      _stopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
      stopImmediatePropagation() {
        this._stopped = true;
      },
    };
    let node = this;
    while (node) {
      const list = node.listeners && node.listeners[ev.type];
      if (list) {
        for (const handler of [...list]) {
          ev.currentTarget = node;
          handler.call(node, ev);
        }
      }
      if (ev._stopped || !ev.bubbles) break;
      node = node.parentNode;
    }
    return !ev.defaultPrevented;
  }
  click() {
    this.dispatchEvent({ type: 'click', bubbles: true });
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  select() {}
  scrollIntoView(options) {
    this.scrolledIntoView = options || true;
  }
  contains(node) {
    if (node === this) return true;
    for (const child of this.children) {
      if (child === node || (child.contains && child.contains(node))) return true;
    }
    return false;
  }
  matches(selector) {
    return matchesSelector(this, selector);
  }
  closest(selector) {
    let node = this;
    while (node) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

class FakeText extends FakeNode {
  constructor(text) {
    super('#text');
    this._text = String(text == null ? '' : text);
  }
  get textContent() {
    return this._text;
  }
  set textContent(value) {
    this._text = String(value == null ? '' : value);
  }
}

const windowListeners = { capture: {}, bubble: {} };
function addWindowListener(type, handler, options) {
  const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
  const bucket = capture ? windowListeners.capture : windowListeners.bubble;
  if (!bucket[type]) bucket[type] = [];
  if (!bucket[type].includes(handler)) bucket[type].push(handler);
}
function removeWindowListener(type, handler, options) {
  const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
  const bucket = capture ? windowListeners.capture : windowListeners.bubble;
  const list = bucket[type];
  if (!list) return;
  const index = list.indexOf(handler);
  if (index >= 0) list.splice(index, 1);
}
function dispatchWindowKey(init = {}) {
  const event = {
    type: 'keydown',
    key: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    defaultPrevented: false,
    _stopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this._stopped = true;
    },
    ...init,
  };
  for (const handler of [...(windowListeners.capture.keydown || [])]) handler(event);
  if (!event._stopped) {
    for (const handler of [...(windowListeners.bubble.keydown || [])]) handler(event);
  }
  return event;
}

function dispatchDocumentKey(init = {}) {
  const event = {
    type: 'keydown',
    key: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    defaultPrevented: false,
    _stopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this._stopped = true;
    },
    ...init,
  };
  for (const handler of [...(documentShim._listeners.keydown || [])]) handler(event);
  if (!event._stopped) {
    for (const handler of [...(windowListeners.bubble.keydown || [])]) handler(event);
  }
  return event;
}

const storageMap = new Map();
const localStorageShim = {
  getItem(key) {
    const k = String(key);
    return storageMap.has(k) ? storageMap.get(k) : null;
  },
  setItem(key, value) {
    storageMap.set(String(key), String(value));
  },
  removeItem(key) {
    storageMap.delete(String(key));
  },
  clear() {
    storageMap.clear();
  },
  key(index) {
    return [...storageMap.keys()][index] ?? null;
  },
  get length() {
    return storageMap.size;
  },
};

const documentShim = {
  createElement(tag) {
    return new FakeNode(tag);
  },
  createElementNS(_ns, tag) {
    return new FakeNode(tag);
  },
  createTextNode(text) {
    return new FakeText(text);
  },
  createDocumentFragment() {
    return new FakeNode('#fragment');
  },
  getElementById(id) {
    return documentShim.body.querySelector(`#${id}`);
  },
  querySelector(selector) {
    return documentShim.body.querySelector(selector);
  },
  querySelectorAll(selector) {
    return documentShim.body.querySelectorAll(selector);
  },
  _listeners: {},
  addEventListener(type, handler) {
    if (!this._listeners[type]) this._listeners[type] = [];
    if (!this._listeners[type].includes(handler)) this._listeners[type].push(handler);
  },
  removeEventListener(type, handler) {
    const list = this._listeners[type];
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  },
  body: new FakeNode('body'),
  documentElement: { lang: '' },
  activeElement: null,
  visibilityState: 'visible',
};

globalThis.Node = FakeNode;
globalThis.document = documentShim;
globalThis.localStorage = localStorageShim;
globalThis.window = {
  localStorage: localStorageShim,
  addEventListener: addWindowListener,
  removeEventListener: removeWindowListener,
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  location: { search: '', origin: 'http://localhost' },
  open() {},
};
globalThis.requestAnimationFrame = (callback) => {
  callback();
  return 0;
};

// Pin the UI to Chinese; the locale switch is exercised explicitly at the end.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`not ok - ${name}`);
    console.log(`  ${error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n  ') : error}`);
  }
}
async function waitFor(fn, timeoutMs = 2000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
    } catch {
      last = undefined;
    }
    if (last) return last;
    await sleep(stepMs);
  }
  return last;
}
function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}
function textOf(node) {
  return node ? String(node.textContent || '') : '';
}

const detailSrc = read('web/js/components/task-detail.js');
const traceSrc = read('web/js/components/task-trace.js');
const activitySrc = read('web/js/components/activity-page.js');
const appSrc = read('web/js/app.js');
const i18nSrc = read('web/js/i18n.js');
const cssSrc = read('web/css/v103-subagent.css');
const indexSrc = read('web/index.html');

const { setLocale, getLocale, t, dictionaries } = await load('web/js/i18n.js');
const traceMod = await load('web/js/components/task-trace.js');
const detailMod = await load('web/js/components/task-detail.js');
const { el } = await load('web/js/utils/dom.js');

const iso = (offsetMs) => new Date(Date.parse('2026-12-21T08:00:00.000Z') + offsetMs).toISOString();

const SUB_A = { id: 'sa-1', name: '电影检索', description: '检索本周末上映的电影', index: 1 };
const SUB_B = { id: 'sa-2', name: '影评汇总', description: '汇总各平台影评', index: 2 };

const traceFixture = {
  ok: true,
  taskId: 'task-1',
  taskTraceId: 'tsk_v103',
  conversationId: 'conv-1',
  status: 'done',
  startedAt: iso(0),
  endedAt: iso(10000),
  durationMs: 10000,
  finalText: '最终结果：周末推荐《电影A》和《电影B》，均在 20:00 后有场次。',
  spans: [
    { spanId: 'main-1', parentSpanId: null, name: 'task.start', kind: 'task', startedAt: iso(0), endedAt: iso(0), durationMs: 0, status: 'ok', attrs: { model: 'deepseek' } },
    { spanId: 'main-2', parentSpanId: 'main-1', name: 'tool_call', kind: 'tool', startedAt: iso(1000), endedAt: iso(1120), durationMs: 120, status: 'ok', attrs: { tool: 'subagent', subagentId: 'sa-1', subagentName: '电影检索', description: '检索本周末上映的电影', promptPreview: '请检索本周末上映的电影' } },
    { spanId: 'main-3', parentSpanId: 'main-1', name: 'tool_result', kind: 'tool', startedAt: iso(1200), endedAt: iso(3000), durationMs: 1800, status: 'ok', attrs: { tool: 'subagent', subagentId: 'sa-1', subagentName: '电影检索' } },
    { spanId: 'sub1-a', parentSpanId: 'main-2', name: 'subagent.start', kind: 'agent', startedAt: iso(1300), endedAt: iso(1300), durationMs: 0, status: 'ok', attrs: {}, subagent: SUB_A },
    { spanId: 'sub1-b', parentSpanId: 'sub1-a', name: 'subagent.tool_call', kind: 'tool', startedAt: iso(1500), endedAt: null, durationMs: null, status: 'running', attrs: { tool: 'browser_search', argumentsPreview: '查询=周末电影' }, subagent: SUB_A },
    { spanId: 'sub1-c', parentSpanId: 'sub1-b', name: 'subagent.tool_result', kind: 'tool', startedAt: iso(2000), endedAt: iso(2500), durationMs: 500, status: 'error', attrs: { tool: 'browser_search', errorCode: 'NET_TIMEOUT', resultPreview: '搜索超时，改用其他来源' }, subagent: SUB_A },
    { spanId: 'sub1-d', parentSpanId: 'sub1-a', name: 'subagent.finish', kind: 'agent', startedAt: iso(3000), endedAt: iso(3000), durationMs: 0, status: 'ok', attrs: {}, subagent: SUB_A },
    // Second subagent: metadata only via attrs on the root span; children
    // inherit through parentSpanId (defensive adapter path).
    { spanId: 'sub2-a', parentSpanId: 'main-3', name: 'subagent.start', kind: 'agent', startedAt: iso(3100), endedAt: iso(3100), durationMs: 0, status: 'ok', attrs: { subagentId: 'sa-2', subagentName: '影评汇总', description: '汇总各平台影评', subagentIndex: 2 } },
    { spanId: 'sub2-b', parentSpanId: 'sub2-a', name: 'subagent.tool_call', kind: 'tool', startedAt: iso(3200), endedAt: iso(4200), durationMs: 1000, status: 'ok', attrs: { tool: 'web_fetch', resultPreview: '汇总 12 条影评' } },
    { spanId: 'sub2-c', parentSpanId: 'sub2-b', name: 'subagent.finish', kind: 'agent', startedAt: iso(4300), endedAt: iso(4300), durationMs: 0, status: 'ok', attrs: {} },
  ],
  metrics: {
    llmTurns: 4,
    toolCalls: 5,
    toolErrors: 1,
    totalDurationMs: 10000,
    totalTokens: 2345,
    tokens: { inputTokens: 2000, outputTokens: 345, totalTokens: 2345 },
  },
  failureAttribution: null,
  error: null,
};

const taskFixture = {
  taskId: 'task-1',
  title: '调研周末电影票',
  prompt: '调研周末电影票\n并给出推荐',
  status: 'done',
  createdAt: Date.parse('2026-12-21T08:00:00.000Z'),
};

/* ------------------------------------------------------------------ */
/* 1. i18n                                                             */
/* ------------------------------------------------------------------ */
await test('i18n: zh/en key sets are identical and taskDetail/subagent keys exist', () => {
  const zh = dictionaries.zh;
  const en = dictionaries.en;
  assert(JSON.stringify(Object.keys(zh).sort()) === JSON.stringify(Object.keys(en).sort()), 'zh/en key sets differ');
  const required = [
    'taskDetail.open', 'taskDetail.openAria', 'taskDetail.close', 'taskDetail.untitled',
    'taskDetail.attr.finalTextPreview', 'taskDetail.attr.stopReason', 'subagent.step.message',
    'taskDetail.loading', 'taskDetail.error', 'taskDetail.errorDetail',
    'taskDetail.unavailableTitle', 'taskDetail.unavailable',
    'taskDetail.emptyTitle', 'taskDetail.empty',
    'taskDetail.status.done', 'taskDetail.status.failed', 'taskDetail.status.cancelled',
    'taskDetail.status.running', 'taskDetail.status.pending',
    'taskDetail.steps', 'taskDetail.mainSteps', 'taskDetail.subagents',
    'taskDetail.summary', 'taskDetail.summary.selected', 'taskDetail.summary.empty',
    'taskDetail.summary.execution', 'taskDetail.finalText', 'taskDetail.failure.title',
    'taskDetail.detail.tool', 'taskDetail.detail.status', 'taskDetail.detail.duration',
    'taskDetail.detail.startedAt', 'taskDetail.detail.endedAt', 'taskDetail.detail.attrs',
    'taskDetail.attr.resultPreview', 'taskDetail.attr.promptPreview', 'taskDetail.attr.status',
    'subagent.group', 'subagent.step.start', 'subagent.step.toolCall',
    'subagent.step.toolResult', 'subagent.step.finish', 'subagent.stepsCount',
  ];
  const missing = required.filter((key) => typeof zh[key] !== 'string' || typeof en[key] !== 'string');
  assert(missing.length === 0, `missing keys: ${missing.join(', ')}`);
  const empty = Object.keys(zh).filter((key) => !String(zh[key]).length || !String(en[key]).length);
  assert(empty.length === 0, `empty values: ${empty.join(',')}`);
  for (const src of [detailSrc, traceSrc, activitySrc]) {
    for (const match of src.matchAll(/\bt\(\s*'((?:taskDetail|subagent|trace)\.[^']+)'/g)) {
      const key = match[1];
      assert(typeof zh[key] === 'string', `zh missing literal key ${key}`);
      assert(typeof en[key] === 'string', `en missing literal key ${key}`);
    }
  }
  assert(String(zh['taskDetail.open']).length > 0 && en['taskDetail.open'] !== zh['taskDetail.open'], 'en taskDetail.open should be translated');
  assert(zh['subagent.group'] === '子智能体 {index}' && en['subagent.group'] === 'Subagent {index}', 'subagent.group template mismatch');
});

/* ------------------------------------------------------------------ */
/* 2. static wiring                                                    */
/* ------------------------------------------------------------------ */
await test('no innerHTML / HTML strings in new or edited UI code', () => {
  for (const [name, src] of [['task-detail.js', detailSrc], ['task-trace.js', traceSrc], ['activity-page.js', activitySrc]]) {
    assert(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), `${name} must not use HTML strings`);
  }
  assert(/\bel\(/.test(detailSrc) && /textContent/.test(detailSrc), 'task-detail.js should build nodes with el()/textContent');
});

await test('app.js forwards control-WS subagent events to the detail/trace bus', () => {
  assert(/import\s*\{[^}]*publishSubagentEvent[^}]*\}\s*from\s*'\.\/components\/task-detail\.js'/.test(appSrc), 'missing publishSubagentEvent import');
  assert(/case\s+'subagent'\s*:\s*\{[\s\S]{0,500}publishSubagentEvent\(message\);/.test(appSrc), 'missing case subagent -> publishSubagentEvent');
  assert(/function handleServerMessage\(message\)/.test(appSrc), 'WS handler missing');
});

await test('activity page wires card/trace detail entries and live refresh', () => {
  assert(/createTaskDetailDialog/.test(activitySrc) && /activity-card__detail-btn/.test(activitySrc), 'card detail entry missing');
  assert(/onOpenDetail/.test(activitySrc), 'inline trace detail entry wiring missing');
  assert(/subscribeSubagentEvents/.test(activitySrc) && /scheduleTraceRefresh/.test(activitySrc), 'inline trace realtime refresh missing');
  assert(/createTaskDetailDialog\(ctx\.api/.test(activitySrc), 'dialog should use ctx.api');
});

await test('CSS: layer z-index between sheet and toast, 12px base, dark mode, stacked narrow layout', () => {
  assert(/\.td-layer\s*\{[^}]*z-index:\s*85;/.test(cssSrc), 'td-layer should use z-index 85 (sheet 60 < 85 < toast 95)');
  assert(/position:\s*fixed/.test(cssSrc), 'layer must be fixed');
  assert(/font-size:\s*12px/.test(cssSrc), 'dialog should use a 12px base');
  assert(/prefers-color-scheme:\s*dark/.test(cssSrc), 'dark mode missing');
  assert(/@media\s*\(max-width:\s*1099px\)/.test(cssSrc), 'narrow-screen breakpoint (<1100) missing');
  assert(/\.td-body\s*\{[^}]*display:\s*flex;[\s\S]{0,200}flex-direction:\s*column;/.test(cssSrc), 'narrow screens should stack the columns');
  assert(/overflow-wrap:\s*anywhere/.test(cssSrc) && /min-width:\s*0/.test(cssSrc), 'overflow guards missing');
  assert(cssSrc.includes('var(--') && cssSrc.includes('var(--surface'), 'CSS should use design tokens');
  assert(indexSrc.includes('./css/v103-subagent.css'), 'index.html should link v103-subagent.css');
  assert(indexSrc.indexOf('./css/v103-subagent.css') > indexSrc.indexOf('./css/all.css'), 'v103 CSS must load after all.css');
  assert(indexSrc.indexOf('./css/v103-subagent.css') > indexSrc.indexOf('./css/v99-docs.css'), 'v103 CSS should load after v99 docs CSS');
  assert(!/innerHTML/.test(cssSrc), 'CSS must not contain innerHTML');
});

/* ------------------------------------------------------------------ */
/* 3. grouping adapter                                                 */
/* ------------------------------------------------------------------ */
await test('grouping: main flow vs subagent groups (contract + fallback + inheritance)', () => {
  setLocale('zh');
  const { groupTraceBySubagent, subagentMetaOf, stepLabelOf } = { ...traceMod, ...detailMod };
  const grouped = groupTraceBySubagent(traceFixture);
  assert(grouped.main.length === 3, `expected 3 main spans, got ${grouped.main.length}`);
  assert(grouped.main.map((e) => e.span.spanId).join(',') === 'main-1,main-2,main-3', 'main spans must keep chronological order');
  assert(grouped.groups.length === 2, `expected 2 groups, got ${grouped.groups.length}`);
  const g1 = grouped.groups[0];
  const g2 = grouped.groups[1];
  assert(g1.index === 1 && g2.index === 2, `group indexes: ${g1.index},${g2.index}`);
  assert(g1.id === 'sa-1' && g2.id === 'sa-2', `group ids: ${g1.id},${g2.id}`);
  assert(g1.name === '电影检索' && g1.description === '检索本周末上映的电影', 'group 1 meta missing');
  assert(g2.name === '影评汇总' && g2.description === '汇总各平台影评', 'group 2 meta (attrs fallback) missing');
  assert(g1.spans.length === 4, `group 1 should have 4 steps, got ${g1.spans.length}`);
  assert(g2.spans.length === 3, `group 2 should inherit 3 steps, got ${g2.spans.length}`);
  assert(g2.spans.map((e) => e.span.spanId).join(',') === 'sub2-a,sub2-b,sub2-c', 'inherited group spans order');
  // Main-flow subagent tool call must NOT become a subagent span.
  const main2 = subagentMetaOf(traceFixture.spans[1]);
  assert(main2 === null, 'main subagent tool_call span must not be classified as subagent');
  const main3 = subagentMetaOf(traceFixture.spans[2]);
  assert(main3 === null, 'main subagent tool_result span must not be classified as subagent');
  // Tool names in labels.
  assert(stepLabelOf(traceFixture.spans[4]) === 'browser_search', `running subagent tool_call label: ${stepLabelOf(traceFixture.spans[4])}`);
  assert(stepLabelOf(traceFixture.spans[5]) === 'browser_search', `subagent tool_result label: ${stepLabelOf(traceFixture.spans[5])}`);
  assert(stepLabelOf(traceFixture.spans[3]) === '开始', `subagent.start label: ${stepLabelOf(traceFixture.spans[3])}`);
  assert(stepLabelOf(traceFixture.spans[6]) === '完成', `subagent.finish label: ${stepLabelOf(traceFixture.spans[6])}`);
  assert(stepLabelOf({ name: 'subagent.message', kind: 'llm_turn', attrs: {}, subagent: SUB_A }) === '消息', 'subagent.message should map to 消息');
  const messageSpan = { name: 'subagent.message', kind: 'llm_turn', attrs: { ...SUB_A }, subagent: SUB_A };
  assert(traceMod.subagentMetaOf(messageSpan) !== null, 'subagent.message span should be classified as subagent');
});

await test('grouping: missing indexes fill in order; directory enriches; traces without subagents unchanged', () => {
  const { groupTraceBySubagent } = traceMod;
  const noIndex = {
    spans: [
      { spanId: 'a', name: 'subagent.start', status: 'ok', startedAt: iso(0), subagent: { id: 'x', name: '甲' } },
      { spanId: 'b', name: 'subagent.start', status: 'ok', startedAt: iso(1), subagent: { id: 'y', name: '乙' } },
      { spanId: 'c', name: 'task.start', status: 'ok', startedAt: iso(0) },
    ],
    subagents: [{ id: 'y', name: '乙（来自目录）', description: '目录描述', index: 2 }],
  };
  const grouped = groupTraceBySubagent(noIndex);
  assert(grouped.groups.length === 2, 'expected 2 groups');
  assert(grouped.groups[0].id === 'x' && grouped.groups[0].index === 1, 'first group should get index 1');
  assert(grouped.groups[1].id === 'y' && grouped.groups[1].index === 2, 'second group should get index 2');
  assert(grouped.groups[1].name === '乙（来自目录）' || grouped.groups[1].name === '乙', 'directory name should enrich group 2');
  assert(grouped.main.length === 1 && grouped.main[0].span.spanId === 'c', 'main should only contain the task span');
  const plain = groupTraceBySubagent({ spans: [{ spanId: 'p1', name: 'task.start', status: 'ok', startedAt: iso(0) }] });
  assert(plain.groups.length === 0 && plain.main.length === 1, 'plain traces should have no groups');
  assert(groupTraceBySubagent(null).groups.length === 0, 'null trace should not throw');
});

/* ------------------------------------------------------------------ */
/* 4. inline trace panel keeps v88 behavior + detail entry             */
/* ------------------------------------------------------------------ */
await test('inline trace: detail entry appears only with onOpenDetail and calls it with taskId', () => {
  let opened = '';
  const withEntry = traceMod.renderTaskTrace(traceFixture, { taskId: 'task-1', onOpenDetail: (id) => { opened = id; } });
  const detailBtn = withEntry.querySelector('.task-trace__detail');
  assert(detailBtn, 'detail button missing when onOpenDetail provided');
  assert(textOf(detailBtn).includes('详情'), `detail button label: ${textOf(detailBtn)}`);
  detailBtn.click();
  assert(opened === 'task-1', `onOpenDetail should receive taskId, got ${opened}`);
  const withoutEntry = traceMod.renderTaskTrace(traceFixture, { taskId: 'task-1' });
  assert(!withoutEntry.querySelector('.task-trace__detail'), 'detail button must not render without callback');
  // v88 shape preserved: spans timeline still renders all spans.
  assert(withEntry.querySelectorAll('.task-trace__span').length === traceFixture.spans.length, 'inline timeline should keep rendering spans');
});

await test('inline trace refresh() silently swaps in a newer trace without loading state', async () => {
  let current = { ...traceFixture, spans: traceFixture.spans.slice(0, 5) };
  const api = { async getTaskTrace() { return { ok: true, ...current }; } };
  const panel = traceMod.createTaskTracePanel(api, { taskId: 'task-1' });
  await panel.load();
  assert(panel.el.querySelectorAll('.task-trace__span').length === 5, 'initial spans count');
  current = { ...traceFixture };
  await panel.refresh();
  assert(panel.el.querySelectorAll('.task-trace__span').length === traceFixture.spans.length, 'refresh should render new spans');
  assert(!panel.el.querySelector('.task-trace__state--loading'), 'refresh must not flash loading state');
  panel.destroy();
});

/* ------------------------------------------------------------------ */
/* 5. detail dialog                                                    */
/* ------------------------------------------------------------------ */
let body = document.body;

function resetBody() {
  body.replaceChildren();
  document.activeElement = null;
}

function makeDialog(api, options = {}) {
  return createDetail(api, {
    taskId: 'task-1',
    task: taskFixture,
    title: taskFixture.title,
    ...options,
  });
}

const { createTaskDetailDialog, publishSubagentEvent, subscribeSubagentEvents, subagentEventMatches, taskTitleOf, taskFinalTextOf, taskTone, taskStatusText, attrRowsForSpan } = detailMod;
const createDetail = createTaskDetailDialog;

await test('dialog open: role/aria, title/status chips, main tree, subagent groups, summary', async () => {
  setLocale('zh');
  resetBody();
  const api = { async getTaskTrace() { return { ok: true, ...traceFixture }; } };
  const dialog = makeDialog(api);
  assert(!dialog.el.parentNode, 'dialog should not be mounted before open');
  await dialog.open();
  assert(dialog.el.parentNode === body, 'dialog should mount on document.body');
  assert(dialog.isOpen(), 'dialog should be open');
  const panel = dialog.el.querySelector('.td-dialog');
  assert(panel.getAttribute('role') === 'dialog', 'role=dialog missing');
  assert(panel.getAttribute('aria-modal') === 'true', 'aria-modal=true missing');
  const labelledBy = panel.getAttribute('aria-labelledby');
  const titleNode = dialog.el.querySelector('.td-title');
  assert(labelledBy && titleNode && titleNode.id === labelledBy, 'aria-labelledby must reference the title id');
  assert(textOf(titleNode) === '调研周末电影票', `title from prompt first line: ${textOf(titleNode)}`);
  assert(textOf(dialog.el.querySelector('.td-status')).includes('已完成'), 'header status badge should say 已完成');
  assert(dialog.el.querySelector('.td-chip[data-chip="duration"]') && textOf(dialog.el.querySelector('.td-chip[data-chip="duration"]')).includes('10 s'), 'duration chip missing');
  assert(dialog.el.querySelector('.td-chip[data-chip="tokens"]') && textOf(dialog.el.querySelector('.td-chip[data-chip="tokens"]')).includes('2345'), 'tokens chip missing');

  // Main steps: 3 (task.start, tool_call subagent, tool_result subagent).
  const mainSteps = dialog.el.querySelectorAll('.td-steps--main .td-step');
  assert(mainSteps.length === 3, `expected 3 main steps, got ${mainSteps.length}`);
  assert(textOf(mainSteps[1]).includes('子智能体 · 电影检索'), `main subagent tool_call label: ${textOf(mainSteps[1])}`);

  // Groups.
  const groups = dialog.el.querySelectorAll('.td-group');
  assert(groups.length === 2, `expected 2 subagent groups, got ${groups.length}`);
  const g1 = groups[0];
  const g2 = groups[1];
  assert(textOf(g1.querySelector('.td-group__title')) === '子智能体 01', `group 1 title: ${textOf(g1.querySelector('.td-group__title'))}`);
  assert(textOf(g2.querySelector('.td-group__title')) === '子智能体 02', `group 2 title: ${textOf(g2.querySelector('.td-group__title'))}`);
  assert(textOf(g1.querySelector('.td-group__name')).includes('电影检索'), 'group 1 name missing');
  assert(textOf(g1.querySelector('.td-group__desc')).includes('检索本周末上映的电影'), 'group 1 description missing');
  assert(g1.querySelectorAll('.td-steps--sub .td-step').length === 4, 'group 1 steps count');
  assert(g2.querySelectorAll('.td-steps--sub .td-step').length === 3, 'group 2 inherited steps count');
  assert(textOf(g1.querySelector('.td-step__status')).length > 0, 'group step status label missing');
  assert(textOf(g1).includes('500 ms'), 'group step duration missing');
  assert(textOf(g1).includes('browser_search'), 'group step tool name missing');
  assert(g1.querySelector('.td-group__head').dataset.status === 'running', 'group 1 status should be running (has a running step)');

  // Right summary with finalText.
  const summary = dialog.el.querySelector('.td-summary');
  assert(summary && textOf(summary).includes('摘要'), 'summary panel missing');
  assert(textOf(summary).includes('最终结果：周末推荐'), 'finalText summary missing');
  assert(dialog.el.querySelector('.td-summary .td-block--exec'), 'execution summary block missing');

  dialog.close();
  assert(!dialog.el.parentNode, 'closed dialog should unmount');
  assert(!dialog.isOpen(), 'dialog should report closed');
});

await test('dialog: selecting a subagent step renders details (tool/status/duration/times/attrs) and preserves selection on refresh', async () => {
  resetBody();
  let calls = 0;
  let current = { ...traceFixture };
  const api = { async getTaskTrace() { calls += 1; return { ok: true, ...current }; } };
  const dialog = makeDialog(api);
  await dialog.open();
  const target = dialog.el.querySelector('[data-step-key="sub1-c"]');
  assert(target, 'sub1-c step button missing');
  target.click();
  assert(dialog.getSelectedKey() === 'sub1-c', 'selection should update');
  assert(dialog.el.querySelector('[data-step-key="sub1-c"]').getAttribute('aria-pressed') === 'true', 'selected step aria-pressed missing');
  const right = dialog.el.querySelector('.td-detail');
  assert(right, 'selected detail panel missing');
  const rightText = textOf(right);
  assert(rightText.includes('步骤详情'), 'selected detail title missing');
  assert(rightText.includes('browser_search'), 'tool name missing in detail');
  assert(rightText.includes('失败'), 'status label missing in detail');
  assert(rightText.includes('500 ms'), 'duration missing in detail');
  assert(rightText.includes('搜索超时，改用其他来源'), 'resultPreview attr missing');
  assert(rightText.includes('NET_TIMEOUT'), 'errorCode attr missing');
  assert(rightText.includes('开始时间') && rightText.includes('结束时间'), 'start/end time rows missing');
  assert(textOf(dialog.el.querySelector('.td-subagent-chip')).includes('子智能体 01'), 'subagent group chip missing in selected detail');
  assert(dialog.el.querySelector('.td-summary') === null, 'summary should be replaced by selected step detail');

  // Refresh with the same spans keeps the selection.
  current = { ...traceFixture, spans: traceFixture.spans.slice() };
  await dialog.refresh();
  assert(dialog.getSelectedKey() === 'sub1-c', 'selection should survive silent refresh');
  assert(textOf(dialog.el.querySelector('.td-detail')).includes('browser_search'), 'selected detail should survive refresh');
  assert(calls === 2, `expected 2 trace calls, got ${calls}`);
  dialog.close();
});

await test('dialog: main-flow subagent tool_call detail shows promptPreview/description attrs', async () => {
  resetBody();
  const api = { async getTaskTrace() { return { ok: true, ...traceFixture }; } };
  const dialog = makeDialog(api);
  await dialog.open();
  dialog.el.querySelector('[data-step-key="main-2"]').click();
  const text = textOf(dialog.el.querySelector('.td-detail'));
  assert(text.includes('请检索本周末上映的电影'), 'promptPreview should render');
  assert(text.includes('检索本周末上映的电影'), 'description should render');
});

await test('dialog: group collapse/expand toggles aria-expanded and step DOM', async () => {
  resetBody();
  const api = { async getTaskTrace() { return { ok: true, ...traceFixture }; } };
  const dialog = makeDialog(api);
  await dialog.open();
  const head = () => dialog.el.querySelector('.td-group[data-subagent-index="1"] .td-group__head');
  assert(head().getAttribute('aria-expanded') === 'true', 'group should start expanded');
  assert(dialog.el.querySelectorAll('.td-group[data-subagent-index="1"] .td-step').length === 4, 'group 1 steps before collapse');
  head().click();
  assert(head().getAttribute('aria-expanded') === 'false', 'group should collapse');
  assert(dialog.el.querySelectorAll('.td-group[data-subagent-index="1"] .td-step').length === 0, 'collapsed group should not render steps');
  assert(dialog.el.querySelector('.td-group[data-subagent-index="1"] .td-group__head'), 'group header must stay visible');
  head().click();
  assert(head().getAttribute('aria-expanded') === 'true', 'group should expand again');
  assert(dialog.el.querySelectorAll('.td-group[data-subagent-index="1"] .td-step').length === 4, 'group 1 steps after expand');
  dialog.close();
});

await test('dialog: Escape closes, focus returns to opener, Tab is trapped inside', async () => {
  setLocale('zh');
  resetBody();
  const opener = el('button', { type: 'button', text: 'open' });
  body.append(opener);
  opener.focus();
  const api = { async getTaskTrace() { return { ok: true, ...traceFixture }; } };
  const dialog = makeDialog(api);
  await dialog.open();
  const panel = dialog.el.querySelector('.td-dialog');
  const focusables = panel.querySelectorAll('button');
  assert(focusables.length > 2, 'expected focusable controls');
  assert(document.activeElement && panel.contains(document.activeElement), 'initial focus should be inside the dialog');
  // Tab from the last focusable wraps to the first.
  const last = focusables[focusables.length - 1];
  last.focus();
  let ev = dispatchDocumentKey({ key: 'Tab' });
  assert(ev.defaultPrevented, 'Tab should be handled by the trap');
  assert(document.activeElement === focusables[0], 'Tab from last should wrap to first focusable');
  // Shift+Tab from the first wraps to the last.
  ev = dispatchDocumentKey({ key: 'Tab', shiftKey: true });
  assert(document.activeElement === focusables[focusables.length - 1], 'Shift+Tab from first should wrap to last');
  // Escape closes and restores focus to the opener.
  ev = dispatchDocumentKey({ key: 'Escape' });
  assert(ev.defaultPrevented && ev._stopped, 'Escape should be consumed by the dialog');
  assert(!dialog.isOpen(), 'Escape should close the dialog');
  assert(!dialog.el.parentNode, 'Escape should unmount the dialog');
  assert(document.activeElement === opener, 'focus should return to the opener');
});

await test('dialog: loading, error + retry, empty and unavailable states', async () => {
  resetBody();
  let resolve;
  let calls = 0;
  const api = {
    getTaskTrace() {
      calls += 1;
      if (calls === 1) return new Promise((r) => { resolve = r; });
      if (calls === 2) return Promise.reject(Object.assign(new Error('TRACE_NOT_FOUND'), { code: 'TRACE_NOT_FOUND' }));
      return Promise.resolve({ ok: true, ...traceFixture });
    },
  };
  const dialog = makeDialog(api);
  const opening = dialog.open();
  assert(dialog.el.querySelector('.td-state--loading'), 'loading state missing');
  assert(textOf(dialog.el.querySelector('.td-state--loading')).includes('正在加载任务详情'), 'loading text missing');
  resolve({ ok: true, ...traceFixture });
  await opening;
  assert(dialog.el.querySelector('.td-detail, .td-summary'), 'ready content missing after load');

  // Error + retry: new dialog so open() loads again (call 2 = error, call 3 = ok).
  resetBody();
  const errorDialog = makeDialog(api);
  await errorDialog.open();
  assert(errorDialog.el.querySelector('.td-state--error'), 'error state missing');
  assert(textOf(errorDialog.el.querySelector('.td-state--error')).includes('TRACE_NOT_FOUND'), 'error detail missing');
  const retry = errorDialog.el.querySelector('.td-retry');
  assert(retry, 'retry button missing');
  retry.click();
  await sleep(0);
  assert(errorDialog.el.querySelector('.td-summary'), 'retry should recover to ready view');
  errorDialog.close();

  // Empty trace (no spans) -> empty state.
  resetBody();
  const emptyApi = { async getTaskTrace() { return { ok: true, taskId: 'task-1', status: 'done', spans: [] }; } };
  const emptyDialog = makeDialog(emptyApi);
  await emptyDialog.open();
  assert(emptyDialog.el.querySelector('.td-state--empty'), 'empty state missing');
  assert(textOf(emptyDialog.el.querySelector('.td-state--empty')).includes('暂无步骤'), 'empty title missing');
  assert(textOf(emptyDialog.el.querySelector('.td-state--empty')).includes('该任务还没有可显示的步骤'), 'empty hint missing');
  emptyDialog.close();

  // Missing API -> unavailable state.
  resetBody();
  const noApiDialog = makeDialog({});
  await noApiDialog.open();
  assert(noApiDialog.el.querySelector('.td-state--unavailable'), 'unavailable state missing');
  assert(textOf(noApiDialog.el.querySelector('.td-state--unavailable')).includes('当前网关不支持任务轨迹接口'), 'unavailable hint missing');
  noApiDialog.close();
});

await test('dialog: failure attribution and error fallback when finalText is absent', async () => {
  resetBody();
  const failedTrace = {
    ...traceFixture,
    status: 'error',
    finalText: '',
    failureAttribution: {
      category: 'tool',
      stepIndex: 2,
      spanId: 'sub1-c',
      evidence: { tool: 'browser_search', errorCode: 'NET_TIMEOUT', taskErrorCode: 'NO_COMPLETED_FINAL', callId: 'call-9' },
    },
    error: { code: 'NO_COMPLETED_FINAL', message: 'task failed after tool timeout' },
  };
  const api = { async getTaskTrace() { return { ok: true, ...failedTrace }; } };
  const dialog = makeDialog(api, { task: { ...taskFixture, status: 'error' } });
  await dialog.open();
  assert(textOf(dialog.el.querySelector('.td-status')).includes('失败'), 'failed badge missing');
  const summary = dialog.el.querySelector('.td-summary');
  const text = textOf(summary);
  assert(summary.querySelector('.td-block--failure'), 'failure attribution block missing');
  assert(text.includes('失败归因'), 'failure title missing');
  assert(text.includes('NET_TIMEOUT') && text.includes('NO_COMPLETED_FINAL'), 'failure evidence missing');
  assert(text.includes('task failed after tool timeout'), 'error message missing');
  assert(text.includes('执行摘要'), 'execution summary fallback missing');
  assert(dialog.el.querySelector('.td-summary .td-block--final') === null, 'no final block without finalText');
  dialog.close();
});

await test('helpers: title/finalText/tone/attrs adapt defensively', () => {
  assert(taskTitleOf({ prompt: '第一行\n第二行' }, null) === '第一行', 'title should use prompt first line');
  assert(taskTitleOf({ title: '任务标题' }, { finalText: '结果第一行\n结果第二行' }) === '任务标题', 'title should prefer task title over finalText');
  assert(taskTitleOf(null, null) === '未命名任务', 'untitled fallback');
  assert(taskTitleOf(null, { prompt: 'trace prompt line' }) === 'trace prompt line', 'trace prompt fallback');
  assert(taskFinalTextOf({ result: { finalText: 'from result' } }, null) === 'from result', 'finalText from task.result');
  assert(taskFinalTextOf({}, { finalText: 'from trace' }) === 'from trace', 'finalText from trace');
  assert(taskTone({ status: 'cancelled' }, null) === 'cancelled', 'cancelled tone');
  assert(taskTone({ status: 'error', errorCode: 'ABORTED' }, null) === 'cancelled', 'ABORTED error should be cancelled');
  assert(taskTone({}, { status: 'running' }) === 'running', 'running tone');
  assert(taskTone({}, { status: 'weird' }) === '', 'unknown tone');
  assert(taskStatusText({ status: 'done' }, null) === '已完成', 'status text');
  assert(detailSrc.includes('function taskTone'), 'taskTone should exist');
  const rows = attrRowsForSpan({ attrs: { tool: 'x', resultPreview: 'ok', text: 'secret', prompt: 'hidden', __proto__: 'x', customFlag: true } });
  const keys = rows.map((r) => r.key);
  assert(keys.includes('tool') && keys.includes('resultPreview') && keys.includes('customFlag'), `rows missing: ${keys.join(',')}`);
  assert(!keys.includes('text') && !keys.includes('prompt'), 'content-bearing attrs must stay hidden');
});

/* ------------------------------------------------------------------ */
/* 6. realtime                                                         */
/* ------------------------------------------------------------------ */
await test('realtime: matching subagent event triggers debounced trace refresh; mismatches and closed dialogs do not', async () => {
  resetBody();
  let calls = 0;
  let current = { ...traceFixture };
  const api = { async getTaskTrace() { calls += 1; return { ok: true, ...current }; } };
  const dialog = makeDialog(api);
  await dialog.open();
  assert(calls === 1, 'initial load call');
  assert(subagentEventMatches({ type: 'subagent', taskId: 'task-1' }, { taskId: 'task-1' }), 'task match helper');
  assert(!subagentEventMatches({ type: 'subagent', taskId: 'other' }, { taskId: 'task-1' }), 'task mismatch helper');
  assert(subagentEventMatches({ type: 'subagent', payload: { taskId: 'task-1' } }, { taskId: 'task-1' }), 'nested payload match helper');
  assert(subagentEventMatches({ type: 'subagent', conversationId: 'conv-1' }, { taskId: '', conversationId: 'conv-1' }), 'conversation fallback match helper');
  // Mismatched task: no fetch.
  publishSubagentEvent({ type: 'subagent', taskId: 'task-other', subagentId: 'sa-1', phase: 'thinking' });
  await sleep(360);
  assert(calls === 1, `mismatched event must not refetch, calls=${calls}`);
  // Matching event with a new span in the next trace response.
  current = {
    ...traceFixture,
    spans: [
      ...traceFixture.spans,
      { spanId: 'sub1-e', parentSpanId: 'sub1-a', name: 'subagent.tool_call', kind: 'tool', startedAt: iso(3500), endedAt: null, status: 'running', attrs: { tool: 'browser_tabs' }, subagent: SUB_A },
    ],
  };
  const before = dialog.el.querySelectorAll('.td-group[data-subagent-index="1"] .td-step').length;
  publishSubagentEvent({ type: 'subagent', taskId: 'task-1', subagentId: 'sa-1', subagentName: '电影检索', description: '检索本周末上映的电影', index: 1, phase: 'tool_call', tool: 'browser_tabs', status: 'running' });
  await waitFor(() => calls === 2, 2000, 20);
  assert(calls === 2, `matching event should refetch once, calls=${calls}`);
  await waitFor(() => dialog.el.querySelectorAll('.td-group[data-subagent-index="1"] .td-step').length === before + 1, 1000, 20);
  assert(dialog.el.querySelectorAll('.td-group[data-subagent-index="1"] .td-step').length === before + 1, 'new subagent step should appear after refresh');
  assert(textOf(dialog.el.querySelector('.td-group[data-subagent-index="1"]')).includes('browser_tabs'), 'new step tool name missing');
  // After close, further events must not refetch or throw.
  dialog.close();
  publishSubagentEvent({ type: 'subagent', taskId: 'task-1', phase: 'finish' });
  await sleep(360);
  assert(calls === 2, `closed dialog must not refetch, calls=${calls}`);
});

await test('realtime: subscribe/publish bus is defensive and unsubscribe works', () => {
  const seen = [];
  const off = subscribeSubagentEvents((event) => seen.push(event));
  assert(publishSubagentEvent({ type: 'subagent', taskId: 'task-1', phase: 'start' }) === true, 'publish should report delivery');
  assert(publishSubagentEvent({ type: 'other', taskId: 'task-1' }) === false, 'non-subagent type must be ignored');
  assert(publishSubagentEvent(null) === false, 'null event ignored');
  off();
  publishSubagentEvent({ type: 'subagent', taskId: 'task-1', phase: 'finish' });
  assert(seen.length === 1, `listener should receive only the valid event, saw ${seen.length}`);
});

/* ------------------------------------------------------------------ */
/* 7. activity page integration                                        */
/* ------------------------------------------------------------------ */
function makeState(overrides = {}) {
  return {
    museName: 'MioAgent',
    connection: 'online',
    agentPhase: 'idle',
    owner: 'agent',
    activeSessionId: 'sess-1',
    tasks: [{ taskId: 'task-1', title: '调研周末电影票', status: 'done', createdAt: Date.now() }],
    messages: [],
    approvals: [],
    activity: [],
    health: null,
    ...overrides,
  };
}
function makeCtx(api, state) {
  return {
    store: { getState: () => state },
    api,
    actions: { closeActivity() {}, renameMioAgent() {}, setView() {} },
  };
}

await test('activity page: detail button opens the dialog from the task card and focus returns', async () => {
  setLocale('zh');
  resetBody();
  const { createActivityPage } = await load('web/js/components/activity-page.js');
  let traceCalls = 0;
  const api = { async getTaskTrace(taskId) { traceCalls += 1; assert(taskId === 'task-1', 'task id'); return { ok: true, ...traceFixture, finalText: '' }; } };
  const state = makeState({ messages: [{ id: 'm1', role: 'agent', text: '来自对话气泡的最终结果', taskId: 'task-1' }] });
  const page = createActivityPage(makeCtx(api, state));
  body.append(page.el);
  page.update(state);
  const detailBtn = page.el.querySelector('.activity-card__detail-btn');
  assert(detailBtn, 'card detail button missing');
  assert(textOf(detailBtn).includes('详情'), `detail label: ${textOf(detailBtn)}`);
  assert(detailBtn.getAttribute('aria-label').includes('调研周末电影票'), 'detail aria-label should include title');
  // Trace button stays intact for v88 behavior.
  assert(page.el.querySelector('.activity-card__trace-btn'), 'v88 trace button missing');
  detailBtn.focus();
  detailBtn.click();
  await sleep(0);
  const layer = body.querySelector('.td-layer');
  assert(layer, 'detail dialog should mount on body');
  assert(traceCalls === 1, 'detail open should load trace once');
  assert(textOf(layer.querySelector('.td-title')) === '调研周末电影票', 'dialog title from card/task');
  assert(layer.querySelectorAll('.td-group').length === 2, 'dialog should show 2 subagent groups');
  assert(textOf(layer.querySelector('.td-summary')).includes('来自对话气泡的最终结果'), 'summary should fall back to the agent answer bubble finalText');
  // Escape closes and restores focus to the card detail button (still connected).
  dispatchDocumentKey({ key: 'Escape' });
  assert(!body.querySelector('.td-layer'), 'Escape should close dialog from activity page');
  assert(document.activeElement === detailBtn, 'focus should return to the card detail button');
});

await test('activity page: inline trace detail button opens dialog; matching subagent events refresh inline trace', async () => {
  setLocale('zh');
  resetBody();
  const { createActivityPage } = await load('web/js/components/activity-page.js');
  let calls = 0;
  let current = { ...traceFixture };
  const api = { async getTaskTrace() { calls += 1; return { ok: true, ...current }; } };
  const state = makeState();
  const page = createActivityPage(makeCtx(api, state));
  body.append(page.el);
  page.update(state);
  page.el.querySelector('.activity-card__trace-btn').click();
  await sleep(0);
  assert(calls === 1, 'inline trace initial load');
  assert(page.el.querySelector('.task-trace__spans'), 'inline trace missing');
  // Inline trace -> detail dialog.
  const traceDetail = page.el.querySelector('.task-trace__detail');
  assert(traceDetail, 'trace panel detail button missing');
  traceDetail.click();
  await sleep(0);
  assert(body.querySelector('.td-layer .td-dialog'), 'dialog should open from trace panel');
  dispatchDocumentKey({ key: 'Escape' });
  assert(!body.querySelector('.td-layer'), 'dialog closed');
  assert(page.el.querySelector('.task-trace'), 'inline trace should remain open after dialog closes');
  // Realtime: matching subagent event updates inline trace (and card remains).
  current = {
    ...traceFixture,
    spans: [
      ...traceFixture.spans,
      { spanId: 'sub2-d', parentSpanId: 'sub2-a', name: 'subagent.tool_call', kind: 'tool', startedAt: iso(4500), endedAt: iso(4600), durationMs: 100, status: 'ok', attrs: { tool: 'web_search' }, subagent: SUB_B },
    ],
  };
  publishSubagentEvent({ type: 'subagent', taskId: 'task-1', subagentId: 'sa-2', phase: 'tool_result', tool: 'web_search' });
  await waitFor(() => calls === 2, 2000, 20);
  assert(calls === 2, `inline trace should refresh on matching subagent event, calls=${calls}`);
  await waitFor(() => textOf(page.el.querySelector('.task-trace')).includes('web_search'), 1000, 20);
  assert(textOf(page.el.querySelector('.task-trace')).includes('web_search'), 'refreshed inline trace should show the new step');
  // Segment switch tears down the panel and its subscription.
  page.setSegment('activity');
  assert(!page.el.querySelector('.task-trace'), 'segment switch should remove inline trace');
  const callsAfterClose = calls;
  publishSubagentEvent({ type: 'subagent', taskId: 'task-1', phase: 'finish' });
  await sleep(360);
  assert(calls === callsAfterClose, 'no refresh after inline trace teardown');
});

/* ------------------------------------------------------------------ */
/* 8. english locale                                                   */
/* ------------------------------------------------------------------ */
await test('english locale renders dialog labels in en', async () => {
  setLocale('en');
  assert(getLocale() === 'en', 'locale should switch');
  resetBody();
  const api = { async getTaskTrace() { return { ok: true, ...traceFixture }; } };
  const dialog = makeDialog(api);
  await dialog.open();
  const text = textOf(dialog.el);
  assert(text.includes('Completed'), 'en status badge missing');
  assert(text.includes('Summary'), 'en summary title missing');
  assert(text.includes('Subagent 01') && text.includes('Subagent 02'), 'en subagent group titles missing');
  const step = dialog.el.querySelector('[data-step-key="sub1-c"]');
  step.click();
  const detailText = textOf(dialog.el.querySelector('.td-detail'));
  assert(detailText.includes('Step details'), 'en selected detail title missing');
  assert(detailText.includes('Tool') && detailText.includes('Status') && detailText.includes('Output preview'), 'en detail rows missing');
  dialog.close();
  setLocale('zh');
});

/* ------------------------------------------------------------------ */
/* 9. node --check                                                     */
/* ------------------------------------------------------------------ */
await test('node --check passes for every touched JS file', () => {
  const files = [
    'web/js/components/task-trace.js',
    'web/js/components/task-detail.js',
    'web/js/components/activity-page.js',
    'web/js/app.js',
    'web/js/i18n.js',
  ];
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', path.join(ROOT, file)], { encoding: 'utf8' });
    assert(result.status === 0, `node --check failed for ${file}: ${result.stderr || result.stdout}`);
  }
});

if (failures.length) {
  console.error(`\nv103-subagent-frontend-test: ${passed} passed, ${failures.length} failed`);
  for (const failure of failures) console.error(`FAILED: ${failure.name}`);
  process.exit(1);
}
console.log(`\nv103-subagent-frontend-test: ${passed} passed, 0 failed`);
