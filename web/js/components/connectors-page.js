/* ==========================================================================
   MioAgent v3.9 — connectors page (standalone view)
   Ported from the old openConnectors() sheet in app.js: built-in MCP servers,
   per-account HTTPS connectors and an add form (none/bearer/oauth, custom
   headers, OAuth client credentials). Zero-build ES module: safe DOM only
   (el()/textContent), never innerHTML.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { sanitizeInline } from '../utils/sanitize.js';

export const VIEW_ID = 'connectors';

const LOAD_INTERVAL_MS = 3000;

function notify(ctx, message, kind) {
  try {
    if (ctx && typeof ctx.toast === 'function') ctx.toast(message, kind || 'info');
  } catch {
    /* a broken toast must never break the page */
  }
}

function apiOf(ctx) {
  return (ctx && ctx.api) || {};
}

async function call(ctx, name, ...args) {
  const api = apiOf(ctx);
  const fn = api[name];
  if (typeof fn !== 'function') throw new Error(`API 尚未就绪：${name}`);
  return fn.apply(api, args);
}

function errorText(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error.slice(0, 200);
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : null;
  const message = error.message || (payload && payload.message) || error.error || error.code;
  return String(message || error).slice(0, 200);
}

function authLabel(item) {
  const mode = item && item.authType ? item.authType : 'none';
  return mode === 'bearer' ? 'Bearer' : mode === 'oauth' ? 'OAuth' : '无认证';
}

/** Parse a newline-separated "Name: Value" block into a headers object. */
function parseHeaders(text) {
  const headers = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (!key || !value) continue;
    headers[key] = value;
  }
  return headers;
}

export function createConnectorsPage(ctx) {
  // --- Lists ----------------------------------------------------------------
  const builtinHost = el('div', { class: 'connector-list' });
  const myHost = el('div', { class: 'connector-list' });
  const busyBuiltins = new Set();

  // --- Form controls --------------------------------------------------------
  const nameInput = el('input', {
    type: 'text',
    maxlength: 60,
    placeholder: '名称（可选）',
    attrs: { 'aria-label': '连接器名称', autocomplete: 'off' },
  });
  const urlInput = el('input', {
    type: 'url',
    maxlength: 2000,
    placeholder: 'https://example.com/mcp',
    attrs: { 'aria-label': '连接器网址', autocomplete: 'off', spellcheck: 'false' },
  });
  const headersInput = el('textarea', {
    rows: 3,
    placeholder: '自定义 Headers（可选），每行一个，例如：\nX-Api-Key: your-key',
    attrs: { 'aria-label': '自定义 Headers', spellcheck: 'false' },
  });
  const authSelect = el('select', { attrs: { 'aria-label': '认证方式' } },
    el('option', { value: 'none', text: '无认证' }),
    el('option', { value: 'bearer', text: 'Bearer Token' }),
    el('option', { value: 'oauth', text: 'OAuth 客户端凭据' }),
  );
  const tokenInput = el('input', {
    type: 'password',
    maxlength: 4000,
    placeholder: 'Bearer Token',
    attrs: { 'aria-label': 'Bearer Token', autocomplete: 'off', spellcheck: 'false' },
  });
  const clientIdInput = el('input', {
    type: 'text',
    maxlength: 500,
    placeholder: 'OAuth Client ID',
    attrs: { 'aria-label': 'OAuth Client ID', autocomplete: 'off', spellcheck: 'false' },
  });
  const clientSecretInput = el('input', {
    type: 'password',
    maxlength: 500,
    placeholder: 'OAuth Client Secret',
    attrs: { 'aria-label': 'OAuth Client Secret', autocomplete: 'off', spellcheck: 'false' },
  });
  const tokenUrlInput = el('input', {
    type: 'url',
    maxlength: 2000,
    placeholder: 'https://example.com/oauth/token',
    attrs: { 'aria-label': 'OAuth Token URL', autocomplete: 'off', spellcheck: 'false' },
  });

  const bearerRow = el('div', { class: 'auth-form__row' },
    el('label', { text: 'Bearer Token' }), tokenInput);
  const oauthRows = el('div', { class: 'auth-form__oauth' },
    el('div', { class: 'auth-form__row' }, el('label', { text: 'Client ID' }), clientIdInput),
    el('div', { class: 'auth-form__row' }, el('label', { text: 'Client Secret' }), clientSecretInput),
    el('div', { class: 'auth-form__row' }, el('label', { text: 'Token URL' }), tokenUrlInput),
  );

  const addBtn = el('button', {
    class: 'btn btn--primary btn--sm',
    type: 'button',
    on: { click: () => { void addConnector(); } },
  }, el('span', { text: '加入连接器' }));
  const reloadBtn = el('button', {
    class: 'btn btn--secondary btn--sm',
    type: 'button',
    on: { click: () => { void load(true); } },
  }, el('span', { text: '重新载入' }));

  const statusNode = el('div', {
    class: 'v35-status connectors-page__status',
    attrs: { 'aria-live': 'polite' },
  });

  const authForm = el('div', { class: 'auth-form' },
    el('div', { class: 'auth-form__row' }, el('label', { text: '认证方式' }), authSelect),
    bearerRow,
    oauthRows,
  );

  const root = el(
    'section',
    { class: 'v35-page v39-connectors', attrs: { role: 'region', 'aria-label': '连接器' } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('plug', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: '连接器' }),
          el('p', {
            class: 'v35-page__subtitle',
            text: '管理智能体能用的工具与连接。',
          }),
        ),
      ),
      reloadBtn,
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '系统连接器' }),
        builtinHost,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '我的连接器 · 仅对本账号生效' }),
        myHost,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: '新增连接器' }),
        el('div', { class: 'connector-add' }, nameInput, urlInput, addBtn),
        el('div', { class: 'auth-form__row connectors-page__headers' },
          el('label', { text: '自定义 Headers（可选）' }), headersInput),
        authForm,
      ),
      statusNode,
    ),
  );

  // --- Auth field visibility ------------------------------------------------
  function syncAuthFields() {
    const mode = authSelect.value;
    bearerRow.hidden = mode !== 'bearer';
    oauthRows.hidden = mode !== 'oauth';
  }
  authSelect.addEventListener('change', syncAuthFields);
  syncAuthFields();

  // --- Rendering ------------------------------------------------------------
  async function toggleBuiltin(item, enabled) {
    if (busyBuiltins.has(item.id)) return;
    busyBuiltins.add(item.id);
    try {
      // ctx.api is the gateway REST client; `request` is its generic method.
      await call(ctx, 'request', '/api/mirror/connectors/builtin', {
        method: 'POST',
        body: { id: item.id, enabled },
      });
      notify(ctx, enabled ? `已启用「${item.name}」。` : `已关闭「${item.name}」。`, 'success');
      void load(true);
    } catch (error) {
      notify(ctx, `设置失败：${errorText(error)}`, 'error');
    } finally {
      busyBuiltins.delete(item.id);
    }
  }

  function renderBuiltin(items) {
    clear(builtinHost);
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      builtinHost.append(el('p', { class: 'connector-empty', text: '暂无系统连接器。' }));
      return;
    }
    for (const item of list) {
      const enabled = item.enabled !== false;
      const toggle = el('button', {
        class: `connector-toggle${enabled ? ' is-on' : ''}`,
        type: 'button',
        attrs: {
          role: 'switch',
          'aria-checked': enabled ? 'true' : 'false',
          'aria-label': `${enabled ? '关闭' : '启用'} ${item.name}`,
          title: enabled ? '点击关闭' : '点击启用',
        },
        on: { click: () => { void toggleBuiltin(item, !enabled); } },
      },
        el('span', { class: 'connector-toggle__label', text: enabled ? '已启用' : '已关闭' }),
        el('span', { class: 'connector-toggle__track' }, el('span', { class: 'connector-toggle__thumb' })),
      );
      builtinHost.append(
        el('div', { class: 'connector-row connector-row--system' },
          el('div', { class: 'connector-row__main' },
            el('span', { class: 'connector-row__name', text: item.name }),
            el('span', { class: 'connector-row__url', text: item.description || '' }),
          ),
          toggle,
        ),
      );
    }
  }

  async function removeConnector(item) {
    let ok = false;
    try {
      ok = await ctx.confirm({
        title: '删除连接器？',
        message: `「${item.name}」将从你的连接器中移除，之后的对话不再使用它。`,
        confirmLabel: '删除',
        danger: true,
      });
    } catch {
      ok = false;
    }
    if (!ok) return;
    try {
      await call(ctx, 'removeConnector', item.id);
      notify(ctx, '已删除连接器。', 'success');
      void load(true);
    } catch (error) {
      notify(ctx, `删除失败：${errorText(error)}`, 'error');
    }
  }

  function renderMine(items) {
    clear(myHost);
    if (!items || !items.length) {
      myHost.append(el('p', { class: 'connector-empty', text: '还没有添加自己的连接器。' }));
      return;
    }
    for (const item of items) {
      const enabled = item && item.enabled !== false;
      myHost.append(
        el('div', { class: 'connector-row' },
          el('div', { class: 'connector-row__main' },
            el('span', { class: 'connector-row__name', text: item.name }),
            el('span', { class: 'connector-row__url', text: item.url }),
          ),
          el('span', {
            class: `connector-row__badge connector-row__badge--state${enabled ? '' : ' is-off'}`,
            text: enabled ? '已启用' : '已停用',
          }),
          el('span', { class: 'connector-row__badge connector-row__badge--auth', text: authLabel(item) }),
          el('button', {
            class: 'connector-row__del',
            type: 'button',
            attrs: { 'aria-label': `删除连接器 ${item.name}`, title: '删除连接器' },
            on: { click: () => { void removeConnector(item); } },
          }, svgIcon('trash', 15)),
        ),
      );
    }
  }

  // --- Actions --------------------------------------------------------------
  async function addConnector() {
    const name = sanitizeInline(nameInput.value, 60);
    const url = String(urlInput.value || '').trim();
    if (!url) {
      notify(ctx, '请输入连接器网址（https://）。', 'warn');
      return;
    }
    const authType = authSelect.value;
    const body = { name, url, headers: parseHeaders(headersInput.value), authType };
    if (authType === 'bearer') {
      body.token = tokenInput.value;
    } else if (authType === 'oauth') {
      body.oauthClientId = clientIdInput.value;
      body.oauthClientSecret = clientSecretInput.value;
      body.tokenUrl = tokenUrlInput.value;
    }
    try {
      await call(ctx, 'addConnector', body);
      nameInput.value = '';
      urlInput.value = '';
      headersInput.value = '';
      tokenInput.value = '';
      clientIdInput.value = '';
      clientSecretInput.value = '';
      tokenUrlInput.value = '';
      authSelect.value = 'none';
      syncAuthFields();
      notify(ctx, '已新增连接器。', 'success');
      void load(true);
    } catch (error) {
      notify(ctx, `新增失败：${errorText(error)}`, 'error');
    }
  }

  let lastLoadedAt = 0;
  let loading = false;

  async function load(force) {
    if (loading) return;
    if (!force && Date.now() - lastLoadedAt < LOAD_INTERVAL_MS) return;
    loading = true;
    lastLoadedAt = Date.now();
    statusNode.textContent = '载入中…';
    try {
      const payload = await call(ctx, 'getConnectors');
      if (payload && payload.ok === false) {
        throw new Error(payload.message || payload.error || '载入连接器失败');
      }
      renderBuiltin(payload && payload.builtin);
      renderMine(payload && payload.connectors);
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = `载入连接器失败：${errorText(error)}`;
      notify(ctx, `载入连接器失败：${errorText(error)}`, 'error');
    } finally {
      loading = false;
    }
  }

  function update(state) {
    if (state && state.view && state.view !== VIEW_ID) return;
    void load(false);
  }

  return { el: root, update };
}
