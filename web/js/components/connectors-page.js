/* ==========================================================================
   MioAgent v3.9 — connectors page (standalone view)
   Ported from the old openConnectors() sheet in app.js: built-in MCP servers,
   per-account HTTPS connectors and an add form (none/bearer/oauth, custom
   headers, OAuth client credentials). Zero-build ES module: safe DOM only
   (el()/textContent), never innerHTML.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { sanitizeInline } from '../utils/sanitize.js';
import { t } from '../i18n.js';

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
  if (typeof fn !== 'function') throw new Error(t('common.apiNotReady', { name }));
  return fn.apply(api, args);
}

function errorText(error) {
  if (!error) return t('common.unknownError');
  if (typeof error === 'string') return error.slice(0, 200);
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : null;
  const message = error.message || (payload && payload.message) || error.error || error.code;
  return String(message || error).slice(0, 200);
}

function authLabel(item) {
  const mode = item && item.authType ? item.authType : 'none';
  return mode === 'bearer' ? 'Bearer' : mode === 'oauth' ? 'OAuth' : t('connectors.noAuth');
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
    placeholder: t('connectors.namePlaceholder'),
    attrs: { 'aria-label': t('connectors.name'), autocomplete: 'off' },
  });
  const urlInput = el('input', {
    type: 'url',
    maxlength: 2000,
    placeholder: 'https://example.com/mcp',
    attrs: { 'aria-label': t('connectors.url'), autocomplete: 'off', spellcheck: 'false' },
  });
  const headersInput = el('textarea', {
    rows: 3,
    placeholder: t('connectors.headersPlaceholder'),
    attrs: { 'aria-label': t('connectors.headersLabel'), spellcheck: 'false' },
  });
  const authSelect = el('select', { attrs: { 'aria-label': t('connectors.authType') } },
    el('option', { value: 'none', text: t('connectors.noAuth') }),
    el('option', { value: 'bearer', text: 'Bearer Token' }),
    el('option', { value: 'oauth', text: t('connectors.oauthClient') }),
  );
  const tokenInput = el('input', {
    type: 'password',
    maxlength: 4000,
    placeholder: 'Bearer Token',
    attrs: { 'aria-label': t('connectors.bearerToken'), autocomplete: 'off', spellcheck: 'false' },
  });
  const clientIdInput = el('input', {
    type: 'text',
    maxlength: 500,
    placeholder: 'OAuth Client ID',
    attrs: { 'aria-label': t('connectors.clientId'), autocomplete: 'off', spellcheck: 'false' },
  });
  const clientSecretInput = el('input', {
    type: 'password',
    maxlength: 500,
    placeholder: 'OAuth Client Secret',
    attrs: { 'aria-label': t('connectors.clientSecret'), autocomplete: 'off', spellcheck: 'false' },
  });
  const tokenUrlInput = el('input', {
    type: 'url',
    maxlength: 2000,
    placeholder: 'https://example.com/oauth/token',
    attrs: { 'aria-label': t('connectors.tokenUrl'), autocomplete: 'off', spellcheck: 'false' },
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
  }, el('span', { text: t('connectors.join') }));
  const reloadBtn = el('button', {
    class: 'btn btn--secondary btn--sm',
    type: 'button',
    on: { click: () => { void load(true); } },
  }, el('span', { text: t('connectors.reload') }));

  const statusNode = el('div', {
    class: 'v35-status connectors-page__status',
    attrs: { 'aria-live': 'polite' },
  });

  const authForm = el('div', { class: 'auth-form' },
    el('div', { class: 'auth-form__row' }, el('label', { text: t('connectors.authType') }), authSelect),
    bearerRow,
    oauthRows,
  );

  const root = el(
    'section',
    { class: 'v35-page v39-connectors', attrs: { role: 'region', 'aria-label': t('connectors.title') } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('plug', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: t('connectors.title') }),
          el('p', {
            class: 'v35-page__subtitle',
            text: t('connectors.subtitle'),
          }),
        ),
      ),
      reloadBtn,
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('connectors.system') }),
        builtinHost,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('connectors.mine') }),
        myHost,
      ),
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('connectors.add') }),
        el('div', { class: 'connector-add' }, nameInput, urlInput, addBtn),
        el('div', { class: 'auth-form__row connectors-page__headers' },
          el('label', { text: t('connectors.headers') }), headersInput),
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
      notify(
        ctx,
        enabled
          ? t('connectors.enabledToast', { name: item.name })
          : t('connectors.disabledToast', { name: item.name }),
        'success',
      );
      void load(true);
    } catch (error) {
      notify(ctx, t('connectors.setFailed', { detail: errorText(error) }), 'error');
    } finally {
      busyBuiltins.delete(item.id);
    }
  }

  function renderBuiltin(items) {
    clear(builtinHost);
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      builtinHost.append(el('p', { class: 'connector-empty', text: t('connectors.emptySystem') }));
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
          'aria-label': `${enabled ? t('connectors.disable') : t('connectors.enable')} ${item.name}`,
          title: enabled ? t('connectors.clickDisable') : t('connectors.clickEnable'),
        },
        on: { click: () => { void toggleBuiltin(item, !enabled); } },
      },
        el('span', {
          class: 'connector-toggle__label',
          text: enabled ? t('connectors.enabled') : t('connectors.disabled'),
        }),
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
        title: t('connectors.deleteTitle'),
        message: t('connectors.deleteMessage', { name: item.name }),
        confirmLabel: t('common.delete'),
        danger: true,
      });
    } catch {
      ok = false;
    }
    if (!ok) return;
    try {
      await call(ctx, 'removeConnector', item.id);
      notify(ctx, t('connectors.deleted'), 'success');
      void load(true);
    } catch (error) {
      notify(ctx, t('connectors.deleteFailed', { detail: errorText(error) }), 'error');
    }
  }

  function renderMine(items) {
    clear(myHost);
    if (!items || !items.length) {
      myHost.append(el('p', { class: 'connector-empty', text: t('connectors.emptyMine') }));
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
            text: enabled ? t('connectors.enabled') : t('connectors.stopped'),
          }),
          el('span', { class: 'connector-row__badge connector-row__badge--auth', text: authLabel(item) }),
          el('button', {
            class: 'connector-row__del',
            type: 'button',
            attrs: {
              'aria-label': t('connectors.deleteAria', { name: item.name }),
              title: t('connectors.delete'),
            },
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
      notify(ctx, t('connectors.urlRequired'), 'warn');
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
      notify(ctx, t('connectors.added'), 'success');
      void load(true);
    } catch (error) {
      notify(ctx, t('connectors.addFailed', { detail: errorText(error) }), 'error');
    }
  }

  let lastLoadedAt = 0;
  let loading = false;

  async function load(force) {
    if (loading) return;
    if (!force && Date.now() - lastLoadedAt < LOAD_INTERVAL_MS) return;
    loading = true;
    lastLoadedAt = Date.now();
    statusNode.textContent = t('common.loading');
    try {
      const payload = await call(ctx, 'getConnectors');
      if (payload && payload.ok === false) {
        throw new Error(payload.message || payload.error || t('connectors.loadFailedShort'));
      }
      renderBuiltin(payload && payload.builtin);
      renderMine(payload && payload.connectors);
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = t('connectors.loadFailed', { detail: errorText(error) });
      notify(ctx, t('connectors.loadFailed', { detail: errorText(error) }), 'error');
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
