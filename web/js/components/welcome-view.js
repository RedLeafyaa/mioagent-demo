/* ==========================================================================
   MioAgent v2 — chat empty state (MioAgent greeting + real case chips)
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';

export function createWelcomeView(ctx) {
  const bubble = el('div', {
    class: 'welcome__bubble',
    text: t('welcome.bubble'),
  });
  const greeting = el(
    'div',
    { class: 'welcome__greeting' },
    bubble,
  );
  const chips = el('div', { class: 'welcome__chips' });
  const chipsHint = el('div', {
    class: 'welcome__chips-hint',
    text: t('welcome.chipsHint'),
  });
  const note = el('div', { class: 'welcome__note' });
  const root = el('section', { class: 'welcome' }, greeting, chipsHint, chips, note);

  let lastShow = null;
  let lastChipsKey = '';
  let lastNoteKey = '';

  function shouldShow(state) {
    return (
      state.messages.length === 0 &&
      state.tasks.length === 0 &&
      state.approvals.length === 0
    );
  }

  function renderChips(state) {
    const focusKey = document.activeElement && document.activeElement.dataset
      ? document.activeElement.dataset.focusKey
      : '';
    clear(chips);
    if (state.casesState === 'loading') {
      chips.append(
        el('span', { class: 'welcome__chip', text: t('welcome.loading'), attrs: { 'aria-live': 'polite' } }),
      );
    } else if (state.casesState === 'error') {
      chips.append(
        el(
          'button',
          {
            class: 'welcome__chip',
            type: 'button',
            on: { click: () => ctx.actions.retryCases() },
          },
          svgIcon('refresh', 14),
          el('span', { text: t('welcome.loadError') }),
        ),
      );
    } else {
      for (const item of state.cases.slice(0, 3)) {
        const title = item.displayTitle || item.title;
        const iconName = /电|影|票|movie|film|ticket|复仇者/i.test(`${title} ${item.icon || ''}`)
          ? 'film'
          : /餐|吃|饭|food|dining|restaurant/i.test(`${title} ${item.icon || ''}`)
            ? 'utensils'
            : /酒|店|房|hotel|marriott|stay/i.test(`${title} ${item.icon || ''}`)
              ? 'building'
              : 'compass';
        const chip = el(
          'button',
          {
            class: 'welcome__chip',
            type: 'button',
            dataset: { focusKey: `welcome-chip:${item.id}` },
            attrs: { title: item.note || title },
            on: { click: () => ctx.actions.fillCase(item.id) },
          },
          svgIcon(iconName, 15),
          el('span', { text: title }),
        );
        chips.append(chip);
      }
      if (!state.cases.length) {
        chips.append(el('span', { class: 'welcome__chip', text: t('welcome.emptyChip') }));
      }
    }
    if (focusKey) {
      const target = Array.from(chips.querySelectorAll('[data-focus-key]')).find(
        (node) => node.dataset.focusKey === focusKey,
      );
      if (target) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  function noteFor(state) {
    if (state.connection === 'offline') {
      return {
        kind: 'red',
        icon: 'wifi-off',
        text: state.healthError
          ? t('welcome.offlineDetail', { detail: state.healthError })
          : t('welcome.offline'),
      };
    }
    if (state.health && (state.health.mode === 'local-fallback' || state.health.browserAvailable === false)) {
      return {
        kind: 'amber',
        icon: 'alert-triangle',
        text: t('welcome.browserUnavailable', {
          reason: state.health.reason || 'local-fallback',
        }),
      };
    }
    return {
      kind: 'plain',
      icon: 'shield',
      text: t('welcome.promise'),
    };
  }

  function update(state) {
    const show = shouldShow(state);
    if (show !== lastShow) {
      root.hidden = !show;
      lastShow = show;
    }

    const chipsKey = [
      state.casesState,
      state.casesError,
      state.cases.map((item) => `${item.id}:${item.icon}:${item.displayTitle || item.title}`).join('|'),
    ].join('|');
    if (chipsKey !== lastChipsKey) {
      renderChips(state);
      lastChipsKey = chipsKey;
    }

    const info = noteFor(state);
    const noteKey = `${info.kind}|${info.icon}|${info.text}`;
    if (noteKey !== lastNoteKey) {
      clear(note);
      if (info.kind === 'plain') {
        note.append(svgIcon(info.icon, 14), el('span', { text: info.text }));
      } else {
        note.append(
          el(
            'div',
            { class: `notice notice--${info.kind}`, attrs: { role: 'status' } },
            svgIcon(info.icon, 14),
            el('span', { text: info.text }),
          ),
        );
      }
      lastNoteKey = noteKey;
    }
  }

  return { el: root, update };
}
