/* ==========================================================================
   MioAgent — promise-based confirm dialog (native <dialog>)
   ========================================================================== */

import { el, clear, uid } from '../utils/dom.js';
import { sanitizeText, sanitizeInline } from '../utils/sanitize.js';
import { t } from '../i18n.js';

export function createConfirmDialog() {
  const titleId = uid('confirm-title');
  const textId = uid('confirm-text');
  const title = el('h2', { class: 'confirm__title', id: titleId });
  const text = el('p', { class: 'confirm__text', id: textId });
  const cancelBtn = el(
    'button',
    { class: 'btn btn--secondary', type: 'button' },
    el('span', { text: t('confirm.cancel') }),
  );
  const confirmBtn = el(
    'button',
    { class: 'btn btn--primary', type: 'button' },
    el('span', { text: t('confirm.confirm') }),
  );
  const dialog = el(
    'dialog',
    {
      class: 'confirm',
      attrs: { 'aria-labelledby': titleId, 'aria-describedby': textId },
    },
    el('div', { class: 'confirm__body' }, title, text),
    el('div', { class: 'confirm__actions' }, cancelBtn, confirmBtn),
  );

  let pendingResolve = null;

  function finish(value) {
    if (!pendingResolve) return;
    const resolve = pendingResolve;
    pendingResolve = null;
    if (dialog.open) {
      try {
        dialog.close();
      } catch {
        /* ignore */
      }
    }
    resolve(value);
  }

  cancelBtn.addEventListener('click', () => finish(false));
  confirmBtn.addEventListener('click', () => finish(true));
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    finish(false);
  });
  dialog.addEventListener('close', () => {
    if (pendingResolve) finish(false);
  });

  /**
   * @param {{title?: string, message?: string, confirmLabel?: string,
   *   cancelLabel?: string, danger?: boolean}} options
   */
  function confirm(options = {}) {
    if (pendingResolve) finish(false);
    title.textContent = sanitizeInline(options.title || t('confirm.title'), 160);
    text.textContent = sanitizeText(options.message || '', 2000);
    confirmBtn.textContent = sanitizeInline(options.confirmLabel || t('confirm.confirm'), 40);
    cancelBtn.textContent = sanitizeInline(options.cancelLabel || t('confirm.cancel'), 40);
    confirmBtn.className = options.danger ? 'btn btn--danger' : 'btn btn--primary';
    cancelBtn.className = 'btn btn--secondary';

    return new Promise((resolve) => {
      pendingResolve = resolve;
      try {
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
      } catch {
        finish(false);
        return;
      }
      requestAnimationFrame(() => {
        try {
          (options.danger ? cancelBtn : confirmBtn).focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      });
    });
  }

  return { el: dialog, confirm };
}
