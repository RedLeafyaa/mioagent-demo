/* ==========================================================================
   MioAgent v3.8 — Plan Mode draft review card
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.
   Shows a plan that a draft task produced and asks the user to approve
   (optionally after editing), reject, or edit before deciding.
   ========================================================================== */

import { el, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';

function notify(ctx, message, kind) {
  try {
    if (ctx && typeof ctx.toast === 'function') ctx.toast(message, kind || 'info');
  } catch {
    /* a broken toast must never break the card */
  }
}

function stepText(item) {
  if (item && typeof item === 'object') {
    return String(item.content !== undefined ? item.content : item.text !== undefined ? item.text : '').trim();
  }
  return String(item === undefined || item === null ? '' : item).trim();
}

/**
 * Render one "计划待批准" card. Every string is set via textContent / value.
 * The textarea is always editable; "修改计划" simply focuses and selects it so
 * the user can edit before pressing "批准并执行".
 *
 * @param {object} plan  { id, taskId, planText, steps, status, … }
 * @param {{onApprove?:Function, onReject?:Function, onEdit?:Function, disabled?:boolean}} handlers
 * @returns {HTMLElement}
 */
export function renderPlanReview(plan, { onApprove, onReject, onEdit, disabled = false } = {}) {
  const source = plan && typeof plan === 'object' ? plan : {};
  const id = String(source.id || '');
  const steps = Array.isArray(source.steps) ? source.steps : [];
  const status = String(source.status || 'draft');
  const resolved = status === 'approved' || status === 'rejected';
  const decidable = status === 'draft';

  const textarea = el('textarea', {
    class: 'plan-review__editor',
    rows: 6,
    spellcheck: false,
    attrs: { 'aria-label': t('plan.editorAria') },
    value: typeof source.planText === 'string' ? source.planText : '',
  });

  const list = el('ol', { class: 'plan-review__steps' });
  if (steps.length === 0) {
    list.append(el('li', { class: 'plan-review__step plan-review__step--empty', text: t('plan.noSteps') }));
  } else {
    steps.forEach((item, index) => {
      list.append(
        el(
          'li',
          { class: 'plan-review__step' },
          el('span', { class: 'plan-review__step-index', text: `${index + 1}.` }),
          el('span', { class: 'plan-review__step-text', text: stepText(item) }),
        ),
      );
    });
  }

  const children = [
    el(
      'div',
      { class: 'plan-review__head' },
      el('span', { class: 'plan-review__icon' }, svgIcon('list', 16)),
      el(
        'div',
        { class: 'plan-review__heading' },
        el('div', { class: 'plan-review__kicker', text: t('plan.kicker') }),
        el('div', { class: 'plan-review__title', text: t('plan.title') }),
      ),
      el('span', {
        class: `plan-review__badge plan-review__badge--${resolved ? status : 'draft'}`,
        text: status === 'approved'
          ? t('plan.status.approved')
          : status === 'rejected'
            ? t('plan.status.rejected')
            : t('plan.status.pending'),
      }),
    ),
    el(
      'div',
      { class: 'plan-review__body' },
      el('label', { class: 'plan-review__label', text: t('plan.contentLabel') }),
      textarea,
      el('div', { class: 'plan-review__steps-label', text: t('plan.stepsLabel', { count: steps.length }) }),
      list,
    ),
  ];

  if (resolved) {
    children.push(
      el(
        'div',
        { class: `plan-review__resolved plan-review__resolved--${status}` },
        svgIcon(status === 'approved' ? 'check-circle' : 'x', 15),
        el('span', {
          text: status === 'approved'
            ? t('plan.approvedNote')
            : t('plan.rejectedNote'),
        }),
      ),
    );
  } else if (!decidable) {
    // v44: any non-draft state other than the two known resolutions must not
    // offer approve/reject again (the gateway also rejects such transitions).
    children.push(
      el(
        'div',
        { class: 'plan-review__resolved plan-review__resolved--stale' },
        svgIcon('info', 15),
        el('span', { text: t('plan.stale', { status }) }),
      ),
    );
  } else {
    children.push(
      el(
        'div',
        { class: 'plan-review__actions', attrs: { role: 'group', 'aria-label': t('plan.actionsAria') } },
        el(
          'button',
          {
            class: 'btn btn--primary btn--sm',
            type: 'button',
            disabled: disabled || !decidable,
            dataset: { focusKey: `plan:${id}:approve` },
            attrs: { title: t('plan.approveTitle') },
            on: {
              click: () => {
                if (typeof onApprove === 'function') onApprove(textarea.value);
              },
            },
          },
          svgIcon('play', 13),
          el('span', { text: disabled ? t('plan.submitting') : t('plan.approve') }),
        ),
        el(
          'button',
          {
            class: 'btn btn--secondary btn--sm',
            type: 'button',
            disabled: disabled || !decidable,
            dataset: { focusKey: `plan:${id}:edit` },
            attrs: { title: t('plan.editTitle') },
            on: {
              click: () => {
                textarea.focus();
                textarea.select();
                if (typeof onEdit === 'function') onEdit(textarea.value);
              },
            },
          },
          svgIcon('pencil', 13),
          el('span', { text: t('plan.edit') }),
        ),
        el(
          'button',
          {
            class: 'btn btn--danger btn--sm',
            type: 'button',
            disabled: disabled || !decidable,
            dataset: { focusKey: `plan:${id}:reject` },
            attrs: { title: t('plan.rejectTitle') },
            on: { click: () => { if (typeof onReject === 'function') onReject(); } },
          },
          svgIcon('x', 13),
          el('span', { text: t('plan.reject') }),
        ),
      ),
    );
  }

  return el(
    'section',
    {
      class: `plan-review${resolved ? ` is-${status}` : ''}`,
      dataset: { planId: id },
      attrs: { 'aria-label': t('plan.title') },
    },
    children,
  );
}

/**
 * Create a stateful review card for the chat stream.
 * `update(state)` accepts a plan object (or { plan }) / null and re-renders
 * only when its signature changes. Approve calls ctx.api.approvePlan?.(id,
 * editedPlanText); reject calls ctx.api.rejectPlan?.(id).
 *
 * @param {{api?:object, toast?:Function}} ctx
 * @returns {{el:HTMLElement, update:Function}}
 */
export function createPlanReview(ctx) {
  const host = el('div', { class: 'plan-review-host' });
  let currentPlan = null;
  let lastSignature = '';
  let submitting = false;

  /** The plan payload may arrive bare or wrapped in { plan }. */
  function currentPlanObject() {
    return currentPlan && currentPlan.plan && typeof currentPlan.plan === 'object'
      ? currentPlan.plan
      : currentPlan;
  }

  function currentStatus() {
    const plan = currentPlanObject();
    return String((plan && plan.status) || 'draft');
  }

  function signature(plan) {
    if (!plan || typeof plan !== 'object') return '';
    const source = plan.plan && typeof plan.plan === 'object' ? plan.plan : plan;
    return [
      String(source.id || ''),
      String(source.status || 'draft'),
      String(source.planText || ''),
      JSON.stringify(Array.isArray(source.steps) ? source.steps : []),
      submitting ? 'submitting' : 'idle',
    ].join('\u0000');
  }

  function render() {
    host.replaceChildren();
    if (!currentPlan) return;
    const plan = currentPlanObject();
    const id = String(plan.id || '');
    host.append(
      renderPlanReview(plan, {
        disabled: submitting,
        onApprove: (editedPlanText) => approve(id, editedPlanText),
        onReject: () => reject(id),
        onEdit: () => notify(ctx, t('plan.editHint'), 'info'),
      }),
    );
  }

  function setSubmitting(value) {
    submitting = Boolean(value);
    lastSignature = '';
    render();
  }

  async function approve(id, editedPlanText) {
    const api = ctx && ctx.api;
    if (!api || typeof api.approvePlan !== 'function') {
      notify(ctx, t('plan.approveNotReady'), 'error');
      return;
    }
    if (submitting) return;
    // v44: never fire a second decision for an already-resolved plan. The
    // gateway also rejects invalid state transitions (409 INVALID_STATE).
    if (currentStatus() !== 'draft') {
      notify(ctx, t('plan.alreadyHandledApprove'), 'warn');
      return;
    }
    setSubmitting(true);
    try {
      const result = await api.approvePlan(id, editedPlanText);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('plan.approveFailedShort'));
      const previous = currentPlanObject();
      const returned = result && result.plan && typeof result.plan === 'object' ? result.plan : {};
      currentPlan = {
        ...(previous && typeof previous === 'object' ? previous : {}),
        ...returned,
        id,
        ...(typeof editedPlanText === 'string' && editedPlanText.trim()
          ? { planText: editedPlanText.trim() }
          : {}),
        status: 'approved',
      };
      notify(ctx, t('plan.approvedToast'), 'success');
    } catch (error) {
      const message = t('plan.approveFailed', {
        detail: (error && error.message) || t('common.unknownError'),
      });
      notify(ctx, message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  async function reject(id) {
    const api = ctx && ctx.api;
    if (!api || typeof api.rejectPlan !== 'function') {
      notify(ctx, t('plan.rejectNotReady'), 'error');
      return;
    }
    if (submitting) return;
    if (currentStatus() !== 'draft') {
      notify(ctx, t('plan.alreadyHandledReject'), 'warn');
      return;
    }
    setSubmitting(true);
    try {
      const result = await api.rejectPlan(id);
      if (result && result.ok === false) throw new Error(result.message || result.error || t('plan.rejectFailedShort'));
      const previous = currentPlanObject();
      const returned = result && result.plan && typeof result.plan === 'object' ? result.plan : {};
      currentPlan = {
        ...(previous && typeof previous === 'object' ? previous : {}),
        ...returned,
        id,
        status: 'rejected',
      };
      notify(ctx, t('plan.rejectedNote'), 'info');
    } catch (error) {
      const message = t('plan.rejectFailed', {
        detail: (error && error.message) || t('common.unknownError'),
      });
      notify(ctx, message, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  function update(state) {
    const plan = state && typeof state === 'object'
      ? (state.plan && typeof state.plan === 'object' ? state.plan : state)
      : null;
    currentPlan = plan;
    const sig = signature(plan);
    if (sig === lastSignature) return;
    lastSignature = sig;
    render();
  }

  return { el: host, update };
}
