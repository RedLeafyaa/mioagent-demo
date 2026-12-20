// sidepanel.js — UserBrowser side panel.
//
// The side panel is the ONLY place where a user gesture can hand control to
// the AI ('set-control' → control:'ai'). It also lets the user take control
// back, open/navigate/close tabs, configure the bridge URL/token, and preview
// local Markdown / PDF / code files.
//
// The local file preview never leaves this page: files are read with the File
// API and rendered with DOM APIs (textContent / createElement); no raw HTML is
// injected and nothing is sent to the bridge or the AI.

const $ = (id) => document.getElementById(id);
const els = {
  bridgeState: $('bridge-state'),
  controlState: $('control-state'),
  statusHint: $('status-hint'),
  giveAi: $('give-ai'),
  takeOver: $('take-over'),
  tabTitle: $('tab-title'),
  tabUrl: $('tab-url'),
  urlInput: $('url-input'),
  openUrl: $('open-url'),
  navigateCurrent: $('navigate-current'),
  closeCurrent: $('close-current'),
  tabHint: $('tab-hint'),
  fileInput: $('file-input'),
  fileMeta: $('file-meta'),
  preview: $('preview'),
  bridgeUrl: $('bridge-url'),
  bridgeToken: $('bridge-token'),
  saveBridge: $('save-bridge'),
  reconnect: $('reconnect'),
  bridgeHint: $('bridge-hint'),
};

const ui = {
  bridgeConfigLoaded: false,
  refreshing: false,
  objectUrl: null,
};

async function send(message) {
  try {
    const reply = await chrome.runtime.sendMessage(message);
    return reply && typeof reply === 'object' ? reply : { ok: false, error: '后台没有返回结果' };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

// ---------------------------------------------------------------------------
// State rendering
// ---------------------------------------------------------------------------

function renderState(reply) {
  const ok = Boolean(reply && reply.ok);
  const connected = ok && reply.connected === true;
  const control = ok && reply.control === 'ai' ? 'ai' : 'user';

  els.bridgeState.textContent = connected ? '已连接' : '未连接';
  els.bridgeState.className = `pill ${connected ? 'ok' : 'warn'}`;
  els.controlState.textContent = control === 'ai' ? 'AI 控制中' : '用户控制中';
  els.controlState.className = `pill ${control === 'ai' ? 'ai' : 'user'}`;

  els.giveAi.disabled = !connected || control === 'ai';
  els.takeOver.disabled = control === 'user';

  if (!connected) {
    els.statusHint.textContent = '等待连接本地 bridge：先运行 node archive/userbrowser/bridge.js，再点下方「重新连接」。';
  } else if (control === 'ai') {
    els.statusHint.textContent = 'AI 可以操作当前浏览器。你仍可点页面顶部「AI 控制中 · 点此接管」或点「我来接管」立即收回控制权。';
  } else {
    els.statusHint.textContent = 'AI 已被禁止操作浏览器。点「交给 AI 控制」后 userbrowser_* 工具才会生效；你可以随时接管。';
  }

  if (ok && reply.activeTab && typeof reply.activeTab === 'object') {
    els.tabTitle.textContent = reply.activeTab.title || '（无标题）';
    els.tabUrl.textContent = reply.activeTab.url || '';
    els.closeCurrent.disabled = false;
  } else {
    els.tabTitle.textContent = '—';
    els.tabUrl.textContent = '—';
    els.closeCurrent.disabled = true;
  }

  if (ok && !ui.bridgeConfigLoaded) {
    els.bridgeUrl.value = reply.bridgeUrl || '';
    els.bridgeToken.value = '';
    ui.bridgeConfigLoaded = true;
  }
  if (ok) {
    els.bridgeHint.textContent = `扩展 v${reply.extensionVersion || '?'}；bridge token ${reply.hasToken ? '已设置' : '未设置'}`;
  }
}

async function refresh() {
  if (ui.refreshing) return;
  ui.refreshing = true;
  try {
    const reply = await send({ type: 'get-state', forSidePanel: true });
    renderState(reply);
  } finally {
    ui.refreshing = false;
  }
}

// ---------------------------------------------------------------------------
// Control handoff / tab actions
// ---------------------------------------------------------------------------

els.giveAi.addEventListener('click', async () => {
  els.giveAi.disabled = true;
  const reply = await send({ type: 'set-control', control: 'ai' });
  if (!reply.ok) els.statusHint.textContent = reply.error || '切换失败';
  await refresh();
});

els.takeOver.addEventListener('click', async () => {
  const reply = await send({ type: 'user-takeover' });
  if (!reply.ok) els.statusHint.textContent = reply.error || '切换失败';
  await refresh();
});

async function openUrl(mode) {
  const raw = els.urlInput.value;
  if (!raw.trim()) {
    els.tabHint.textContent = '请输入 URL（http/https）';
    return;
  }
  const reply = await send({ type: mode === 'new' ? 'open-tab' : 'navigate-current', url: raw });
  if (!reply.ok) {
    els.tabHint.textContent = reply.error || '操作失败';
    return;
  }
  els.tabHint.textContent = mode === 'new' ? '已打开新标签页' : '已在当前页打开';
  els.urlInput.value = '';
  await refresh();
}

els.openUrl.addEventListener('click', () => { openUrl('new'); });
els.navigateCurrent.addEventListener('click', () => { openUrl('current'); });
els.urlInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') openUrl('new');
});

els.closeCurrent.addEventListener('click', async () => {
  if (!window.confirm('关闭当前标签页？')) return;
  const reply = await send({ type: 'close-current' });
  if (!reply.ok) els.tabHint.textContent = reply.error || '关闭失败';
  await refresh();
});

// ---------------------------------------------------------------------------
// Bridge settings
// ---------------------------------------------------------------------------

els.saveBridge.addEventListener('click', async () => {
  const reply = await send({
    type: 'save-bridge-config',
    bridgeUrl: els.bridgeUrl.value.trim(),
    token: els.bridgeToken.value.trim(),
  });
  if (!reply.ok) {
    els.bridgeHint.textContent = reply.error || '保存失败';
    return;
  }
  els.bridgeHint.textContent = '已保存，正在重连…';
  await refresh();
});

els.reconnect.addEventListener('click', async () => {
  const reply = await send({ type: 'reconnect' });
  els.bridgeHint.textContent = reply.ok ? '正在重连…' : (reply.error || '重连失败');
  await refresh();
});

// ---------------------------------------------------------------------------
// Local file preview: Markdown / PDF / code
// ---------------------------------------------------------------------------

const TEXT_EXTENSIONS = new Set([
  'md', 'markdown', 'txt', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'css', 'html', 'htm',
  'py', 'java', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'bash',
  'yml', 'yaml', 'xml', 'sql', 'toml', 'ini', 'log', 'csv',
]);

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function revokePreviewUrl() {
  if (ui.objectUrl) {
    try { URL.revokeObjectURL(ui.objectUrl); } catch { /* ignore */ }
    ui.objectUrl = null;
  }
}

// Small, safe Markdown renderer. Supports headings, paragraphs, lists,
// blockquotes, fenced code, inline code, bold/italic and http(s) links. All
// page/file text goes through textContent/createTextNode; raw HTML is never
// interpreted.
function renderMarkdown(text) {
  const root = document.createElement('div');
  root.className = 'md';
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  let paragraph = [];
  let currentList = null;
  let i = 0;

  const appendInline = (parent, raw) => {
    const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(raw)) !== null) {
      if (match.index > last) parent.appendChild(document.createTextNode(raw.slice(last, match.index)));
      const token = match[0];
      if (token.startsWith('`')) {
        const code = document.createElement('code');
        code.textContent = token.slice(1, -1);
        parent.appendChild(code);
      } else if (token.startsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        parent.appendChild(strong);
      } else if (token.startsWith('[')) {
        const split = token.indexOf('](');
        const link = document.createElement('a');
        link.textContent = token.slice(1, split);
        link.href = token.slice(split + 2, -1);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        parent.appendChild(link);
      } else {
        const em = document.createElement('em');
        em.textContent = token.slice(1, -1);
        parent.appendChild(em);
      }
      last = pattern.lastIndex;
    }
    if (last < raw.length) parent.appendChild(document.createTextNode(raw.slice(last)));
  };

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const p = document.createElement('p');
    appendInline(p, paragraph.join(' '));
    root.appendChild(p);
    paragraph = [];
  };
  const flushList = () => {
    if (currentList) {
      root.appendChild(currentList);
      currentList = null;
    }
  };

  while (i < lines.length) {
    const line = lines[i];

    if (/^```/.test(line)) {
      flushParagraph();
      flushList();
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1; // closing fence (or EOF)
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = codeLines.join('\n');
      pre.appendChild(code);
      root.appendChild(pre);
      continue;
    }

    if (/^\s*$/.test(line)) {
      flushParagraph();
      flushList();
      i += 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const h = document.createElement(`h${heading[1].length}`);
      appendInline(h, heading[2]);
      root.appendChild(h);
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      flushParagraph();
      flushList();
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      const blockquote = document.createElement('blockquote');
      appendInline(blockquote, quoteLines.join(' '));
      root.appendChild(blockquote);
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      flushParagraph();
      flushList();
      root.appendChild(document.createElement('hr'));
      i += 1;
      continue;
    }

    const listMatch = /^\s*([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (listMatch) {
      flushParagraph();
      const tag = /\d+\./.test(listMatch[1]) ? 'ol' : 'ul';
      if (!currentList || currentList.tagName.toLowerCase() !== tag) {
        flushList();
        currentList = document.createElement(tag);
      }
      const li = document.createElement('li');
      appendInline(li, listMatch[2]);
      currentList.appendChild(li);
      i += 1;
      continue;
    }

    paragraph.push(line.trim());
    i += 1;
  }
  flushParagraph();
  flushList();
  return root;
}

els.fileInput.addEventListener('change', async () => {
  const file = els.fileInput.files && els.fileInput.files[0];
  if (!file) return;
  const name = file.name || 'file';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  try {
    if (ext === 'pdf') {
      if (file.size > 50 * 1024 * 1024) throw new Error('PDF 超过 50MB 上限，未加载');
      revokePreviewUrl();
      const url = URL.createObjectURL(file.slice(0, file.size, 'application/pdf'));
      ui.objectUrl = url;
      const frame = document.createElement('iframe');
      frame.className = 'pdf-frame';
      frame.title = name;
      frame.src = url;
      els.preview.replaceChildren(frame);
      els.fileMeta.textContent = `${name} · PDF · ${formatBytes(file.size)}（使用浏览器内置 PDF 查看器）`;
      return;
    }
    if (!TEXT_EXTENSIONS.has(ext)) {
      throw new Error(`不支持的文件类型${ext ? ` .${ext}` : ''}（支持 Markdown、PDF 和常见代码/文本）`);
    }
    if (file.size > 512 * 1024) throw new Error('文本文件超过 512KB 上限，未加载');
    const text = await file.text();
    revokePreviewUrl();
    els.fileMeta.textContent = `${name} · ${ext || 'text'} · ${formatBytes(file.size)} · ${text.length} 字符`;
    if (ext === 'md' || ext === 'markdown') {
      const note = document.createElement('div');
      note.className = 'md-note';
      note.textContent = '简单 Markdown 渲染（标题/列表/代码/引用/链接）；不执行原始 HTML，不加载远程图片。';
      els.preview.replaceChildren(note, renderMarkdown(text));
    } else {
      const pre = document.createElement('pre');
      pre.className = 'code-view';
      pre.textContent = text;
      els.preview.replaceChildren(pre);
    }
  } catch (error) {
    els.fileMeta.textContent = error && error.message ? error.message : String(error);
    els.preview.replaceChildren();
  }
});

// Keep the panel in sync with the background service worker. Polling also
// wakes the worker if it was suspended; the panel is only open while visible.
refresh();
setInterval(refresh, 900);
