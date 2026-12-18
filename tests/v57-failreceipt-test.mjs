// v57-failreceipt-test: failure receipts (ROADMAP #11 / INNOVATION-v47 §2.5).
// Covers: ReceiptStore diagnosis derivation (timeout / no_sources / tool_errors
// / stale_ref / blocked / explicit), backward compatibility, and receipt-card
// failure rendering (partial results + hints + retry text) vs success cards.
// Zero deps, Node 24 ESM. Run: node tests/v57-failreceipt-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v57-failreceipt-test-'));
process.env.MIRROR_DATA_DIR = tmpDir;

/* ---------- minimal DOM shim (for receipt-card.js renderReceipt) ---------- */

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.open = false;
    this._text = '';
    this._className = '';
    this.style = {
      setProperty(name, value) {
        this[name] = value;
      },
    };
  }
  get className() {
    return this._className;
  }
  set className(value) {
    this._className = String(value);
    this.attributes.class = this._className;
  }
  set textContent(value) {
    this.children = [];
    this._text = String(value ?? '');
  }
  get textContent() {
    if (this.children.length) return this.children.map((child) => child.textContent).join('');
    return this._text;
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  append(...kids) {
    for (const kid of kids) {
      if (kid === null || kid === undefined || kid === false || kid === true) continue;
      if (Array.isArray(kid)) this.append(...kid);
      else this.appendChild(kid);
    }
  }
  replaceChildren(...kids) {
    this.children = [];
    this._text = '';
    this.append(...kids);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'class') this._className = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  addEventListener(type, handler) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(handler);
  }
  querySelectorAll(selector) {
    const out = [];
    const matches = (node) => {
      if (node.tagName === '#TEXT') return false;
      if (selector.startsWith('.')) {
        return String(node.className || '')
          .split(/\s+/)
          .includes(selector.slice(1));
      }
      return node.tagName.toLowerCase() === selector.toLowerCase();
    };
    const walk = (node) => {
      for (const child of node.children) {
        if (matches(child)) out.push(child);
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
    this._text = String(text);
  }
  set textContent(value) {
    this._text = String(value ?? '');
  }
  get textContent() {
    return this._text;
  }
}

globalThis.Node = FakeNode;
globalThis.document = {
  createElement(tag) {
    return new FakeNode(tag);
  },
  createElementNS(_ns, tag) {
    return new FakeNode(tag);
  },
  createTextNode(text) {
    return new FakeText(text);
  },
};

/* ---------- imports ---------- */

const storeModule = await import(
  pathToFileURL(path.join(ROOT, 'mirror-gateway/receipt/store.js')).href
);
const { ReceiptStore, deriveFailureDiagnosis } = storeModule;
const cardModule = await import(
  pathToFileURL(path.join(ROOT, 'web/js/components/receipt-card.js')).href
);
const { renderReceipt } = cardModule;

const storeFile = path.join(tmpDir, 'receipts.json');
const alice = { tenantId: 't1', userId: 'alice' };
const legacy = { tenantId: 't1', userId: 'legacy' };

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`FAIL - ${name}`);
    console.error(error);
  }
}

const store = new ReceiptStore();

function addFailure(overrides) {
  const result = store.add(alice, { status: 'error', ...overrides });
  assert.equal(result.ok, true, `add failed: ${JSON.stringify(result)}`);
  return result.item;
}

/* ---------- store: diagnosis derivation ---------- */

test('store derives timeout from timedOut flag or timeout error text', () => {
  const byFlag = addFailure({
    taskId: 'f-timeout-flag',
    timedOut: true,
    steps: [{ tool: 'browser_click', status: 'ok' }],
    sources: [],
  });
  assert.equal(byFlag.diagnosis.kind, 'timeout');
  assert.ok(Array.isArray(byFlag.diagnosis.hints));
  assert.ok(byFlag.diagnosis.hints.some((hint) => hint.includes('超时')));
  assert.equal(byFlag.diagnosis.partial, true); // one successful step
  assert.equal(byFlag.partial, true);

  const byError = addFailure({
    taskId: 'f-timeout-error',
    error: 'AGENT_CORE_EXCEPTION: TIMEOUT after 600000ms',
    steps: [{ tool: 'browser_navigate', status: 'error', detail: 'navigation timeout' }],
  });
  assert.equal(byError.diagnosis.kind, 'timeout');
  assert.equal(byError.diagnosis.partial, false);
  assert.equal(byError.partial, false);
  assert.equal(byError.error, 'AGENT_CORE_EXCEPTION: TIMEOUT after 600000ms');
  // persisted (not just the returned copy)
  const reread = store.get(alice, byError.id);
  assert.deepEqual(reread.diagnosis, byError.diagnosis);
  assert.equal(reread.error, byError.error);
});

test('store derives no_sources when the task failed without sources or failed steps', () => {
  const item = addFailure({ taskId: 'f-nosources' });
  assert.equal(item.diagnosis.kind, 'no_sources');
  assert.ok(item.diagnosis.hints.length >= 1);
  assert.equal(item.diagnosis.partial, false);
  assert.equal(item.partial, false);
  assert.ok(item.diagnosis.hints.some((hint) => hint.includes('来源')));
});

test('store derives tool_errors from failed steps (and marks partial results)', () => {
  const item = addFailure({
    taskId: 'f-tool-errors',
    steps: [
      { tool: 'browser_navigate', status: 'ok' },
      { tool: 'web_fetch', status: 'error', detail: 'MCP error: upstream refused' },
    ],
    sources: [],
  });
  assert.equal(item.diagnosis.kind, 'tool_errors');
  assert.equal(item.diagnosis.partial, true);
  assert.equal(item.partial, true);
  assert.ok(item.diagnosis.hints.some((hint) => hint.includes('1 个工具步骤失败')));
});

test('store derives stale_ref from stale/expired/not-found evidence', () => {
  const stale = addFailure({
    taskId: 'f-stale-step',
    steps: [{ tool: 'browser_click', status: 'error', detail: 'stale element reference' }],
  });
  assert.equal(stale.diagnosis.kind, 'stale_ref');
  assert.ok(stale.diagnosis.hints.some((hint) => hint.includes('失效')));

  const expired = addFailure({
    taskId: 'f-stale-error',
    error: 'HTTP 404 not found for https://example.com/old',
    steps: [{ tool: 'browser_navigate', status: 'error' }],
  });
  assert.equal(expired.diagnosis.kind, 'stale_ref');
});

test('store derives blocked from permission/approval evidence', () => {
  const item = addFailure({
    taskId: 'f-blocked',
    error: 'permission denied: approval required',
    steps: [{ tool: 'browser_click', status: 'error' }],
  });
  assert.equal(item.diagnosis.kind, 'blocked');
  assert.ok(item.diagnosis.hints.some((hint) => hint.includes('审批') || hint.includes('权限')));
});

test('store keeps kind null when failure evidence fits no category (partial results kept)', () => {
  const diagnosis = deriveFailureDiagnosis({
    steps: [{ tool: 'browser_navigate', status: 'ok' }],
    sources: [{ url: 'https://example.com' }],
  });
  assert.equal(diagnosis.kind, null);
  assert.equal(diagnosis.partial, true);
  assert.ok(diagnosis.hints.length >= 1);

  const item = addFailure({
    taskId: 'f-uncategorized',
    error: 'model connection reset',
    steps: [{ tool: 'browser_navigate', status: 'ok' }],
    sources: [{ url: 'https://example.com' }],
  });
  assert.equal(item.diagnosis.kind, null);
  assert.equal(item.diagnosis.partial, true);
  assert.equal(item.partial, true);
});

test('store honours an explicitly supplied diagnosis and normalizes it', () => {
  const explicit = addFailure({
    taskId: 'f-explicit',
    diagnosis: { kind: 'blocked', hints: ['自定义建议'], partial: true },
    steps: [{ tool: 'browser_click', status: 'error' }],
  });
  assert.deepEqual(explicit.diagnosis, {
    kind: 'blocked',
    hints: ['自定义建议'],
    partial: true,
  });
  assert.equal(explicit.partial, false); // computed from steps/sources

  const normalized = addFailure({
    taskId: 'f-explicit-normalized',
    diagnosis: { kind: 'mystery', tips: ['tip-a', 'tip-a', 'tip-b'], partial: false },
    steps: [{ tool: 'browser_click', status: 'error', detail: 'stale element reference' }],
  });
  assert.equal(normalized.diagnosis.kind, null); // unknown kind rejected
  assert.deepEqual(normalized.diagnosis.hints, ['tip-a', 'tip-b']); // tips alias + dedupe
  assert.equal(normalized.diagnosis.partial, false);

  const fallbackHints = addFailure({
    taskId: 'f-explicit-hints-fallback',
    diagnosis: { kind: 'timeout', hints: [] },
  });
  assert.equal(fallbackHints.diagnosis.kind, 'timeout');
  assert.ok(fallbackHints.diagnosis.hints.some((hint) => hint.includes('超时')));
});

test('success receipts are unchanged: no diagnosis, partial still recorded', () => {
  const ok = store.add(alice, {
    taskId: 's-success',
    status: 'done',
    steps: [{ tool: 'browser_navigate', status: 'ok' }],
    sources: [{ url: 'https://example.com', title: 'Example' }],
    finalText: '答案见 https://example.com',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.item.diagnosis, null);
  assert.equal(ok.item.partial, true);
  assert.equal('error' in ok.item, false);
  assert.ok(!('diagnosis' in ok.item.steps[0]));
});

test('store still reads legacy receipts written before diagnosis/partial existed', () => {
  const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  raw.users['t1\u0000legacy'] = [
    {
      id: 'legacy-1',
      taskId: 'legacy-task',
      conversationId: 'conv-legacy',
      prompt: '旧任务',
      status: 'error',
      steps: [{ tool: 'browser_navigate', status: 'ok' }],
      sources: [{ url: 'https://example.com/legacy', title: '旧来源' }],
      finalText: '',
      createdAt: new Date().toISOString(),
    },
  ];
  fs.writeFileSync(storeFile, JSON.stringify(raw), 'utf8');
  const legacyItem = store.get(legacy, 'legacy-1');
  assert.ok(legacyItem);
  assert.equal(legacyItem.taskId, 'legacy-task');
  assert.equal('diagnosis' in legacyItem, false);
  assert.equal('partial' in legacyItem, false);
  assert.equal(legacyItem.sources[0].url, 'https://example.com/legacy');
});

/* ---------- receipt card rendering ---------- */

test('failed receipt card renders partial results, diagnosis hints and retry advice', () => {
  const receipt = addFailure({
    taskId: 'card-failed',
    status: 'failed',
    prompt: '查一下电影票',
    steps: [
      { tool: 'browser_navigate', status: 'ok' },
      { tool: 'web_fetch', status: 'error', detail: 'MCP error: upstream refused' },
    ],
    sources: [{ url: 'https://example.com/a', title: '来源 A' }],
    finalText: '',
    error: 'MCP error: upstream refused',
    diagnosis: {
      kind: 'tool_errors',
      hints: ['自定义建议甲', '自定义建议乙'],
      partial: true,
    },
  });
  const root = renderReceipt(receipt);
  assert.ok(root.className.includes('receipt-card--failed'));
  const text = root.textContent;
  assert.ok(text.includes('部分成果'));
  assert.ok(text.includes('失败诊断'));
  assert.ok(text.includes('工具调用失败'));
  assert.ok(text.includes('自定义建议甲'));
  assert.ok(text.includes('自定义建议乙'));
  assert.ok(text.includes('重试建议：'));
  assert.ok(text.includes('错误信息：MCP error: upstream refused'));

  const partial = root.querySelector('.receipt-card__section--partial');
  assert.ok(partial);
  const partialText = partial.textContent;
  assert.ok(partialText.includes('成功的步骤（1）'));
  assert.ok(partialText.includes('打开网页')); // browser_navigate success
  assert.ok(partialText.includes('已拿到的来源（1）'));
  assert.ok(partialText.includes('来源 A')); // source shown even with empty finalText
  assert.ok(!partialText.includes('读取网页')); // failed step is not a partial result

  const diagnosis = root.querySelector('.receipt-card__section--diagnosis');
  assert.ok(diagnosis);
  assert.ok(diagnosis.textContent.includes('自定义建议甲'));
});

test('failed receipt without partial results shows an explicit empty partial state', () => {
  const receipt = addFailure({
    taskId: 'card-failed-empty',
    status: 'error',
    steps: [{ tool: 'browser_click', status: 'error', detail: 'stale element reference' }],
    diagnosis: { kind: 'stale_ref', hints: ['重新打开页面'], partial: false },
  });
  const root = renderReceipt(receipt);
  const partial = root.querySelector('.receipt-card__section--partial');
  assert.ok(partial);
  assert.equal(
    partial.textContent.includes('暂无已拿到的部分成果'),
    true,
    'partial empty state text missing',
  );
  assert.ok(root.textContent.includes('引用已失效'));
  assert.ok(root.textContent.includes('重新打开页面'));
  assert.equal(root.querySelector('.receipt-card__state-title'), null);
});

test('legacy failed receipt (no diagnosis field) still renders with fallback hints', () => {
  const legacyReceipt = {
    taskId: 'card-legacy-failed',
    prompt: '旧失败任务',
    status: 'error',
    steps: [{ tool: 'browser_navigate', status: 'ok' }],
    sources: [{ url: 'https://example.com/legacy', title: '旧来源' }],
    finalText: '',
  };
  const root = renderReceipt(legacyReceipt);
  assert.ok(root.className.includes('receipt-card--failed'));
  const text = root.textContent;
  assert.ok(text.includes('部分成果'));
  assert.ok(text.includes('失败诊断'));
  assert.ok(text.includes('任务失败，但现有步骤中没有归纳出明确的失败类别。'));
  assert.ok(text.includes('重试建议：'));
  assert.ok(text.includes('旧来源'));

  // A bare failed receipt (only status) must still render a failure card.
  const bare = renderReceipt({ taskId: 'bare', status: 'error' });
  assert.ok(bare.className.includes('receipt-card--failed'));
  assert.ok(bare.textContent.includes('失败诊断'));
  assert.ok(bare.textContent.includes('暂无已拿到的部分成果'));
});

test('success receipt card is unaffected (no failure sections even if diagnosis present)', () => {
  const receipt = {
    taskId: 'card-success',
    prompt: '正常任务',
    status: 'done',
    steps: [
      { tool: 'browser_navigate', status: 'ok' },
      { tool: 'browser_search', status: 'error' },
    ],
    sources: [{ url: 'https://example.com/a', title: '来源 A' }],
    finalText: '最终答案 https://example.com/a',
    diagnosis: { kind: 'tool_errors', hints: ['不应出现在成功回执里'], partial: true },
  };
  const root = renderReceipt(receipt);
  assert.ok(root.className.includes('receipt-card--success'));
  const text = root.textContent;
  assert.ok(text.includes('步骤'));
  assert.ok(text.includes('引用来源'));
  assert.ok(text.includes('最终答复摘要'));
  assert.equal(root.querySelector('.receipt-card__section--partial'), null);
  assert.equal(root.querySelector('.receipt-card__section--diagnosis'), null);
  assert.ok(!text.includes('部分成果'));
  assert.ok(!text.includes('失败诊断'));
  assert.ok(!text.includes('重试建议'));
  assert.ok(!text.includes('不应出现在成功回执里'));
});

test('diagnosis hints and source titles are rendered as text, never as HTML', () => {
  const receipt = {
    taskId: 'card-xss',
    status: 'error',
    prompt: 'xss 测试',
    steps: [{ tool: 'browser_navigate', status: 'ok' }],
    sources: [{ url: 'https://example.com/x', title: '<script>alert(1)</script>' }],
    diagnosis: {
      kind: 'tool_errors',
      hints: ['<img src=x onerror=alert(1)>'],
      partial: true,
    },
  };
  const root = renderReceipt(receipt);
  const tags = [];
  const walk = (node) => {
    tags.push(node.tagName);
    for (const child of node.children) walk(child);
  };
  walk(root);
  assert.equal(tags.includes('IMG'), false);
  assert.equal(tags.includes('SCRIPT'), false);
  assert.ok(root.textContent.includes('<img src=x onerror=alert(1)>'));
});

/* ---------- done ---------- */

try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch {
  /* ignore cleanup failure */
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
