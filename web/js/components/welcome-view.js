/* ==========================================================================
   MioAgent v2 — chat empty state (MioAgent greeting + real case chips)
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';

export function createWelcomeView(ctx) {
  const bubble = el('div', {
    class: 'welcome__bubble',
    text: '嗨，我是 MioAgent，告诉我你想完成什么。任何一句话都是任务：闲聊我会认真回你，查数据或办事我会自己打开浏览器去做，需要你确认时我会先停下来问。',
  });
  const greeting = el(
    'div',
    { class: 'welcome__greeting' },
    bubble,
  );
  const chips = el('div', { class: 'welcome__chips' });
  const chipsHint = el('div', {
    class: 'welcome__chips-hint',
    text: '点击试试，可随意修改',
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
        el('span', { class: 'welcome__chip', text: '载入示例中…', attrs: { 'aria-live': 'polite' } }),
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
          el('span', { text: '示例载入失败，点击重试' }),
        ),
      );
    } else {
      for (const item of state.cases.slice(0, 3)) {
        const title = item.displayTitle || item.title;
        const chip = el(
          'button',
          {
            class: 'welcome__chip',
            type: 'button',
            dataset: { focusKey: `welcome-chip:${item.id}` },
            attrs: { title: item.note || title },
            on: { click: () => ctx.actions.fillCase(item.id) },
          },
          el('span', { text: item.icon, attrs: { 'aria-hidden': 'true' } }),
          el('span', { text: title }),
        );
        chips.append(chip);
      }
      if (!state.cases.length) {
        chips.append(el('span', { class: 'welcome__chip', text: '直接输入你想完成的任务' }));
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
        text: `无法连接 gateway${state.healthError ? `：${state.healthError}` : '。'}`,
      };
    }
    if (state.health && (state.health.mode === 'local-fallback' || state.health.browserAvailable === false)) {
      return {
        kind: 'amber',
        icon: 'alert-triangle',
        text: `浏览器当前不可用：${state.health.reason || 'local-fallback'}。不会生成任何实时票价、余票或房态。`,
      };
    }
    return {
      kind: 'plain',
      icon: 'shield',
      text: '我不会编造票价、余票或房态；所有结果都来自真实浏览器。',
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
