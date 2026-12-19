/* ==========================================================================
   MioAgent v2 — bottom sheet (menus, forms)
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';

export function createSheet() {
  const title = el('h2', { class: 'sheet-title' });
  const body = el('div', { class: 'sheet-body' });
  const actionsHost = el('div', { class: 'sheet-actions' });
  const footerHost = el('div', { class: 'sheet-footer' });
  const closeBtn = el(
    'button',
    {
      class: 'sheet-close',
      type: 'button',
      attrs: { 'aria-label': t('common.close') },
    },
    svgIcon('x', 16),
  );
  const panel = el(
    'div',
    {
      class: 'sheet-panel',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('header.menu') },
    },
    el('div', { class: 'sheet-handle', attrs: { 'aria-hidden': 'true' } }),
    el('div', { class: 'sheet-head' }, title, closeBtn),
    body,
    actionsHost,
    footerHost,
  );
  const backdrop = el('div', { class: 'sheet-backdrop', attrs: { 'aria-hidden': 'true' } });
  const root = el('div', { class: 'sheet-layer', attrs: { 'aria-hidden': 'true' } }, backdrop, panel);
  root.inert = true;

  let open = false;
  let previousFocus = null;
  let onClose = null;

  function close(result) {
    if (!open) return;
    open = false;
    root.classList.remove('is-open');
    root.setAttribute('aria-hidden', 'true');
    root.inert = true;
    const callback = onClose;
    onClose = null;
    if (previousFocus && previousFocus.isConnected) {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    previousFocus = null;
    if (typeof callback === 'function') callback(result);
  }

  backdrop.addEventListener('click', () => close(false));
  closeBtn.addEventListener('click', () => close(false));

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !open) return;
    event.preventDefault();
    event.stopPropagation();
    close(false);
  });

  function makeAction(action, host, className) {
    const button = el(
      'button',
      {
        class: `${className}${action.variant ? ` ${action.variant}` : ''}${action.danger ? ` ${className}--danger` : ''}`,
        type: 'button',
        disabled: Boolean(action.disabled),
      },
      action.icon ? svgIcon(action.icon, 18) : null,
      el('span', { text: action.label }),
      action.sub ? el('span', { class: 'sheet-action__sub', text: action.sub }) : null,
    );
    button.addEventListener('click', async () => {
      if (!action.onClick) {
        close(true);
        return;
      }
      button.disabled = true;
      try {
        const result = await action.onClick();
        if (result !== false) close(true);
      } catch {
        /* handler reports its own error; keep the sheet open */
      } finally {
        if (button.isConnected) button.disabled = Boolean(action.disabled);
      }
    });
    host.append(button);
  }

  function show(options = {}) {
    if (open) close(false);
    clear(body);
    clear(actionsHost);
    clear(footerHost);
    title.textContent = options.title || '';
    closeBtn.setAttribute('aria-label', t('common.close'));
    panel.setAttribute('aria-label', options.ariaLabel || options.title || t('header.menu'));
    const content = Array.isArray(options.content) ? options.content : options.content ? [options.content] : [];
    for (const node of content) {
      if (node instanceof Node) body.append(node);
    }
    body.hidden = content.length === 0;
    actionsHost.hidden = !(options.actions && options.actions.length);
    for (const action of options.actions || []) makeAction(action, actionsHost, 'sheet-action');
    footerHost.hidden = !(options.footer && options.footer.length);
    for (const action of options.footer || []) makeAction(action, footerHost, 'btn');
    onClose = options.onClose || null;
    previousFocus = document.activeElement;
    open = true;
    root.classList.add('is-open');
    root.setAttribute('aria-hidden', 'false');
    root.inert = false;
    requestAnimationFrame(() => {
      const focusable = panel.querySelector('input, textarea, select, button');
      if (focusable) {
        try {
          focusable.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    });
  }

  return { el: root, show, close, isOpen: () => open };
}
