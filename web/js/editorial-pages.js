
function humanizeStepTitle(raw, lang) {
  const en = lang === 'en';
  let s = String(raw || 'Step').trim();
  s = s.replace(/\s*[·•]\s*(?:result|call|start|done|error|ok|end)\b.*$/i, '').trim();
  const map = {
    web_search: en ? 'Web Search' : '网络搜索',
    web_search_public: en ? 'Web Search' : '网络搜索',
    curl_fetch: en ? 'Read Web Page' : '网页读取',
    doc_list: en ? 'List Documents' : '查看工作区文档',
    doc_read: en ? 'Read Document' : '阅读文档',
    doc_edit: en ? 'Edit Document' : '编辑文档',
    doc_create: en ? 'Create Document' : '新建文档',
    doc_delete: en ? 'Delete Document' : '删除文档',
    memory_list: en ? 'List Long-Term Memory' : '列出长期记忆',
    memory_read: en ? 'Read Long-Term Memory' : '读取长期记忆',
    memory_search: en ? 'Search Long-Term Memory' : '检索长期记忆',
    memory_propose: en ? 'Propose Memory Update' : '提交长期记忆审批',
    file_list: en ? 'Browse User Files' : '浏览个人文件',
    file_read: en ? 'Read User Files' : '读取个人文件',
    file_search: en ? 'Search User Files' : '搜索个人文件',
    file_write_temp: en ? 'Save to Temp Space' : '写入临时工作空间',
    file_download_image: en ? 'Save Image' : '保存图片',
    file_save_to_vault: en ? 'Save to Permanent Library' : '归档至长期资料库',
    file_mkdir: en ? 'Create Folder' : '新建文件夹',
    file_delete: en ? 'Delete File' : '删除文件',
    browser_session_open: en ? 'Open Cloud Browser' : '启动云端浏览器',
    browser_navigate: en ? 'Visit Web Page' : '浏览器访问网页',
    browser_extract: en ? 'Read Page Content' : '提取页面信息',
    browser_extract_page: en ? 'Read Page Content' : '提取页面信息',
    browser_click: en ? 'Click Element' : '点击页面元素',
    browser_type: en ? 'Type Text' : '输入文本',
    browser_screenshot: en ? 'Capture Screenshot' : '截取页面画面',
    browser_close: en ? 'Close Browser' : '关闭云端浏览器',
    bash_exec: en ? 'Run script' : '运行脚本',
    sandbox_exec: en ? 'Run script' : '运行脚本',
  };
  const mTool = /^mcp__[^_]+__[^_]+__(.+)$/.exec(s) || /^mcp__[^_]+__(.+)$/.exec(s);
  const core = (mTool ? mTool[1] : s).toLowerCase().replace(/[\s-]+/g, '_');
  if (map[core]) return map[core];
  if (core.startsWith('browser_')) return en ? 'Cloud Browser Action' : '云端浏览器操作';
  if (core.startsWith('doc_')) return en ? 'Workspace Document Action' : '工作区文档操作';
  return map[s] || s;
}
/* ==========================================================================
   MioAgent — Editorial Workspace Pages, Inspector, Settings & Command Palette
   100% wired to real /api/mirror/* & /api/auth/* endpoints. Zero innerHTML.
   ========================================================================== */

import { icon } from './editorial-icons.js?v=20261230v145';
import { renderMarkdown, openLightbox } from './utils/markdown.js?v=20261230v145';
import { describeApiError } from './net/api-client.js?v=20261230v145';
import { h } from './utils/h.js?v=20261230v145';

export { h };

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function getBrowserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

export function getUserTimezone() {
  try {
    const saved = localStorage.getItem('mio_timezone');
    if (saved && saved !== 'auto') return saved;
  } catch { /* ignore */ }
  return getBrowserTimezone();
}

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function createCustomSelect({ options = [], value = '', onChange, ariaLabel = '', compact = false, fullWidth = false, searchable = false, searchPlaceholder = '' } = {}) {
  let current = value;
  let open = false;
  let filterText = '';
  const useSearch = Boolean(searchable || options.length > 15);
  const wrap = h('div', { class: `mio-select${compact ? ' compact' : ''}${fullWidth ? ' full-width' : ''}` });
  const labelSpan = h('span', { class: 'mio-select-label' });
  const trigger = h(
    'button',
    {
      type: 'button',
      class: 'mio-select-trigger',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-label': ariaLabel || undefined,
    },
    labelSpan,
    h('span', { class: 'mio-select-chevron' }, icon('chevronDown', 13)),
  );
  const menu = h('div', { class: 'mio-select-menu hidden', role: 'listbox' });
  const searchIn = useSearch
    ? h('input', {
        type: 'search',
        class: 'mio-select-search',
        placeholder: searchPlaceholder || 'Search…',
        onClick: (ev) => ev.stopPropagation(),
        onInput: () => {
          filterText = searchIn.value.trim().toLowerCase();
          renderOptionRows();
        },
        onKeydown: (ev) => ev.stopPropagation(),
      })
    : null;
  const optionsListEl = h('div', { class: 'mio-select-options' });

  const syncLabel = () => {
    const found = options.find((o) => String(o.value) === String(current)) || options[0];
    if (found) {
      current = found.value;
      labelSpan.textContent = found.label;
    } else {
      labelSpan.textContent = String(current || '');
    }
  };

  const positionMenu = () => {
    const rect = trigger.getBoundingClientRect();
    const minW = Math.max(Math.round(rect.width), useSearch ? 260 : 196);
    menu.style.minWidth = `${minW}px`;
    menu.style.maxWidth = `${Math.min(380, window.innerWidth - 24)}px`;
    menu.style.top = '0px';
    menu.style.bottom = 'auto';
    menu.style.left = '0px';
    const menuRect = menu.getBoundingClientRect();
    const menuH = Math.min(menuRect.height || menu.scrollHeight || 260, useSearch ? 320 : 260);
    const menuW = Math.max(minW, menuRect.width || minW);
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    if (spaceBelow < menuH + 16 && spaceAbove > spaceBelow) {
      menu.style.top = 'auto';
      menu.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 6)}px`;
    } else {
      menu.style.top = `${Math.min(window.innerHeight - 60, rect.bottom + 6)}px`;
      menu.style.bottom = 'auto';
    }
    let left = rect.right - menuW;
    if (fullWidth || left < 12) left = rect.left;
    if (left + menuW > window.innerWidth - 12) left = window.innerWidth - menuW - 12;
    if (left < 12) left = 12;
    menu.style.left = `${Math.round(left)}px`;
  };

  const closeMenu = () => {
    if (!open) return;
    open = false;
    filterText = '';
    if (searchIn) searchIn.value = '';
    wrap.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    menu.classList.add('hidden');
    menu.classList.remove('is-portal');
    if (menu.parentElement === document.body) {
      wrap.append(menu);
    }
  };

  const renderOptionRows = () => {
    optionsListEl.textContent = '';
    const filtered = filterText
      ? options.filter((opt) =>
          `${opt.label || ''} ${opt.desc || ''} ${opt.value || ''} ${opt.searchText || ''}`.toLowerCase().includes(filterText),
        )
      : options;
    if (!filtered.length) {
      optionsListEl.append(h('div', { class: 'list-row-sub', style: { padding: '8px 10px', textAlign: 'center' }, text: 'No matches' }));
      return;
    }
    for (const opt of filtered) {
      const isSelected = String(opt.value) === String(current);
      optionsListEl.append(
        h(
          'button',
          {
            type: 'button',
            role: 'option',
            'aria-selected': isSelected ? 'true' : 'false',
            class: `mio-select-option${isSelected ? ' selected' : ''}`,
            onClick: (ev) => {
              ev.stopPropagation();
              const changed = String(current) !== String(opt.value);
              current = opt.value;
              syncLabel();
              renderOptionRows();
              closeMenu();
              if (changed && typeof onChange === 'function') onChange(current);
            },
          },
          h('span', { class: 'mio-select-opt-text' },
            h('span', { class: 'mio-select-opt-label', text: opt.label }),
            opt.desc ? h('span', { class: 'mio-select-opt-desc', text: opt.desc }) : null,
          ),
          isSelected ? h('span', { class: 'mio-select-check' }, icon('check', 13)) : null,
        ),
      );
    }
  };

  const renderOptions = () => {
    menu.textContent = '';
    if (searchIn) menu.append(h('div', { class: 'mio-select-search-wrap' }, searchIn));
    renderOptionRows();
    menu.append(optionsListEl);
  };

  trigger.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (open) {
      closeMenu();
    } else {
      // Close any other open dropdowns
      document.dispatchEvent(new CustomEvent('mio-close-popovers', { detail: { except: wrap } }));
      open = true;
      renderOptions();
      wrap.classList.add('open');
      trigger.setAttribute('aria-expanded', 'true');
      menu.classList.add('is-portal');
      menu.classList.remove('hidden');
      document.body.append(menu);
      positionMenu();
      if (searchIn) window.requestAnimationFrame(() => searchIn.focus());
    }
  });

  const onDocClick = (ev) => {
    if (!wrap.isConnected) {
      if (menu.parentElement === document.body) menu.remove();
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mio-close-popovers', onCloseAll);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', closeMenu);
      return;
    }
    if (open && !wrap.contains(ev.target) && !menu.contains(ev.target)) closeMenu();
  };
  const onKey = (ev) => {
    if (open && ev.key === 'Escape') closeMenu();
  };
  const onCloseAll = (ev) => {
    if (ev.detail?.except !== wrap) closeMenu();
  };
  const onScroll = (ev) => {
    if (open && ev.target !== menu && !menu.contains(ev.target)) closeMenu();
  };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onKey);
  document.addEventListener('mio-close-popovers', onCloseAll);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', closeMenu);

  syncLabel();
  wrap.append(trigger, menu);
  return {
    el: wrap,
    getValue: () => current,
    setValue: (v) => {
      current = v;
      syncLabel();
      renderOptions();
    },
  };
}

export function createCustomTimePicker({ value = '09:00', onChange, ariaLabel = '', lang = 'zh-CN' } = {}) {
  const en = lang === 'en';
  const parseTime = (raw) => {
    const [hStr, mStr] = String(raw || '09:00').split(':');
    const hh = Math.max(0, Math.min(23, parseInt(hStr, 10) || 0));
    const mm = Math.max(0, Math.min(59, parseInt(mStr, 10) || 0));
    return { hh, mm };
  };
  const pad2 = (n) => String(n).padStart(2, '0');
  let { hh, mm } = parseTime(value);
  let open = false;

  const wrap = h('div', { class: 'mio-timepicker' });
  const valSpan = h('span', { class: 'mio-timepicker-value', text: `${pad2(hh)}:${pad2(mm)}` });
  const trigger = h(
    'button',
    {
      type: 'button',
      class: 'mio-select-trigger mio-timepicker-trigger',
      'aria-label': ariaLabel || (en ? 'Select time' : '选择时间'),
    },
    icon('scheduled', 13),
    valSpan,
    h('span', { class: 'mio-select-chevron' }, icon('chevronDown', 13)),
  );
  const pop = h('div', { class: 'mio-timepicker-pop hidden' });

  const emit = () => {
    const formatted = `${pad2(hh)}:${pad2(mm)}`;
    valSpan.textContent = formatted;
    if (typeof onChange === 'function') onChange(formatted);
  };

  const closePop = () => {
    if (!open) return;
    open = false;
    wrap.classList.remove('open');
    pop.classList.add('hidden');
  };

  const renderPop = () => {
    pop.textContent = '';
    const presets = ['08:00', '09:00', '12:00', '18:00', '21:00'];
    const presetRow = h(
      'div',
      { class: 'mio-tp-presets' },
      ...presets.map((p) => {
        const active = `${pad2(hh)}:${pad2(mm)}` === p;
        return h(
          'button',
          {
            type: 'button',
            class: `mio-tp-preset${active ? ' active' : ''}`,
            text: p,
            onClick: (ev) => {
              ev.stopPropagation();
              const parsed = parseTime(p);
              hh = parsed.hh;
              mm = parsed.mm;
              emit();
              renderPop();
            },
          },
        );
      }),
    );

    const hourCol = h('div', { class: 'mio-tp-col' });
    for (let i = 0; i < 24; i += 1) {
      hourCol.append(
        h('button', {
          type: 'button',
          class: `mio-tp-cell${i === hh ? ' active' : ''}`,
          text: pad2(i),
          onClick: (ev) => {
            ev.stopPropagation();
            hh = i;
            emit();
            renderPop();
          },
        }),
      );
    }

    const minCol = h('div', { class: 'mio-tp-col' });
    for (let m = 0; m < 60; m += 5) {
      minCol.append(
        h('button', {
          type: 'button',
          class: `mio-tp-cell${m === mm ? ' active' : ''}`,
          text: pad2(m),
          onClick: (ev) => {
            ev.stopPropagation();
            mm = m;
            emit();
            renderPop();
          },
        }),
      );
    }

    const cols = h(
      'div',
      { class: 'mio-tp-cols' },
      h('div', { class: 'mio-tp-col-wrap' }, h('div', { class: 'mio-tp-col-head', text: en ? 'Hour' : '时' }), hourCol),
      h('div', { class: 'mio-tp-col-wrap' }, h('div', { class: 'mio-tp-col-head', text: en ? 'Min' : '分' }), minCol),
    );

    const footer = h(
      'div',
      { class: 'mio-tp-footer' },
      h('span', { class: 'list-row-sub', text: `${pad2(hh)}:${pad2(mm)}` }),
      h('button', { type: 'button', class: 'btn btn-primary btn-sm', text: en ? 'Done' : '确定', onClick: (ev) => { ev.stopPropagation(); closePop(); } }),
    );

    pop.append(presetRow, cols, footer);

    // Scroll active hour/min into view gently
    window.requestAnimationFrame(() => {
      const ah = hourCol.querySelector('.mio-tp-cell.active');
      const am = minCol.querySelector('.mio-tp-cell.active');
      if (ah) ah.scrollIntoView({ block: 'center' });
      if (am) am.scrollIntoView({ block: 'center' });
    });
  };

  trigger.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (open) {
      closePop();
    } else {
      document.dispatchEvent(new CustomEvent('mio-close-popovers', { detail: { except: wrap } }));
      open = true;
      renderPop();
      wrap.classList.add('open');
      pop.classList.remove('hidden');
    }
  });

  const onDocClick = (ev) => {
    if (!wrap.isConnected) {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mio-close-popovers', onCloseAll);
      return;
    }
    if (open && !wrap.contains(ev.target)) closePop();
  };
  const onKey = (ev) => {
    if (open && ev.key === 'Escape') closePop();
  };
  const onCloseAll = (ev) => {
    if (ev.detail?.except !== wrap) closePop();
  };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onKey);
  document.addEventListener('mio-close-popovers', onCloseAll);

  wrap.append(trigger, pop);
  return {
    el: wrap,
    getValue: () => `${pad2(hh)}:${pad2(mm)}`,
    setValue: (v) => {
      const parsed = parseTime(v);
      hh = parsed.hh;
      mm = parsed.mm;
      valSpan.textContent = `${pad2(hh)}:${pad2(mm)}`;
    },
  };
}

function buildUsageChart(daily, en) {
  const rows = [...daily]
    .slice(0, 14)
    .map((d) => ({
      date: String(d.date || d.day || ''),
      shortDate: String(d.date || d.day || '').slice(5),
      tokens: Math.max(0, Number(d.totalTokens ?? d.tokens ?? 0) || 0),
    }))
    .reverse();

  const total = rows.reduce((acc, r) => acc + r.tokens, 0);
  const avg = rows.length ? Math.round(total / rows.length) : 0;
  const peak = rows.reduce((m, r) => (r.tokens > m.tokens ? r : m), rows[0] || { date: '-', tokens: 0 });
  const maxVal = Math.max(100, peak.tokens * 1.15);

  const fmtShort = (n) => {
    if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
  };

  const activeDateEl = h('span', { class: 'usage-chart-readout-date', text: rows[rows.length - 1]?.date || '' });
  const activeValEl = h('span', {
    class: 'usage-chart-readout-val',
    text: fmtShort(Number(rows[rows.length - 1]?.tokens || 0)),
  });

  const svgNS = 'http://www.w3.org/2000/svg';
  const W = 680;
  const H = 228;
  const padL = 48;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const chartW = W - padL - padR;
  const chartH = H - padT - padB;

  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'usage-svg-chart');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', en ? 'Daily usage trend chart' : '每日用量趋势图');

  // Horizontal gridlines (0, 50%, 100%)
  for (const frac of [0, 0.5, 1]) {
    const y = padT + chartH * (1 - frac);
    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', String(padL));
    line.setAttribute('x2', String(W - padR));
    line.setAttribute('y1', y.toFixed(1));
    line.setAttribute('y2', y.toFixed(1));
    line.setAttribute('stroke', 'var(--border)');
    line.setAttribute('stroke-width', '1');
    if (frac > 0) line.setAttribute('stroke-dasharray', '3 4');
    svg.append(line);

    const lbl = document.createElementNS(svgNS, 'text');
    lbl.setAttribute('x', String(padL - 8));
    lbl.setAttribute('y', String(y + 4));
    lbl.setAttribute('text-anchor', 'end');
    lbl.setAttribute('class', 'usage-svg-axis');
    lbl.textContent = fmtShort(Math.round(maxVal * frac));
    svg.append(lbl);
  }

  // Average dashed line
  if (avg > 0) {
    const avgY = padT + chartH * (1 - avg / maxVal);
    const avgLine = document.createElementNS(svgNS, 'line');
    avgLine.setAttribute('x1', String(padL));
    avgLine.setAttribute('x2', String(W - padR));
    avgLine.setAttribute('y1', avgY.toFixed(1));
    avgLine.setAttribute('y2', avgY.toFixed(1));
    avgLine.setAttribute('stroke', 'var(--accent)');
    avgLine.setAttribute('stroke-opacity', '0.45');
    avgLine.setAttribute('stroke-width', '1.2');
    avgLine.setAttribute('stroke-dasharray', '5 4');
    svg.append(avgLine);
  }

  const slotW = rows.length ? chartW / rows.length : chartW;
  const barW = Math.max(12, Math.min(34, slotW * 0.56));
  const points = [];
  const barNodes = [];

  rows.forEach((row, idx) => {
    const cx = padL + slotW * idx + slotW / 2;
    const hPx = Math.max(row.tokens > 0 ? 4 : 2, (row.tokens / maxVal) * chartH);
    const y = padT + chartH - hPx;
    points.push(`${cx.toFixed(1)},${y.toFixed(1)}`);

    const rect = document.createElementNS(svgNS, 'rect');
    rect.setAttribute('x', (cx - barW / 2).toFixed(1));
    rect.setAttribute('y', y.toFixed(1));
    rect.setAttribute('width', barW.toFixed(1));
    rect.setAttribute('height', hPx.toFixed(1));
    rect.setAttribute('rx', '6');
    rect.setAttribute('class', `usage-svg-bar${idx === rows.length - 1 ? ' active' : ''}`);
    rect.setAttribute('tabindex', '0');

    const activate = () => {
      barNodes.forEach((b) => b.classList.remove('active'));
      rect.classList.add('active');
      activeDateEl.textContent = row.date;
      activeValEl.textContent = fmtShort(row.tokens);
    };
    rect.addEventListener('mouseenter', activate);
    rect.addEventListener('focus', activate);
    rect.addEventListener('click', activate);
    barNodes.push(rect);
    svg.append(rect);

    // X-axis label (show every label if <= 8, otherwise every 2nd + last)
    if (rows.length <= 8 || idx % 2 === 0 || idx === rows.length - 1) {
      const xl = document.createElementNS(svgNS, 'text');
      xl.setAttribute('x', cx.toFixed(1));
      xl.setAttribute('y', String(H - 10));
      xl.setAttribute('text-anchor', 'middle');
      xl.setAttribute('class', 'usage-svg-axis');
      xl.textContent = row.shortDate || row.date;
      svg.append(xl);
    }
  });

  if (points.length >= 2) {
    const poly = document.createElementNS(svgNS, 'polyline');
    poly.setAttribute('points', points.join(' '));
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', 'var(--accent)');
    poly.setAttribute('stroke-width', '2');
    poly.setAttribute('stroke-linecap', 'round');
    poly.setAttribute('stroke-linejoin', 'round');
    poly.setAttribute('opacity', '0.75');
    poly.setAttribute('pointer-events', 'none');
    svg.append(poly);
  }

  return h(
    'div',
    { class: 'card usage-chart-card' },
    h(
      'div',
      { class: 'usage-chart-head' },
      h(
        'div',
        {},
        h('div', { class: 'list-row-title', text: en ? 'Daily Usage Trend' : '每日用量趋势' }),
        h('div', { class: 'list-row-sub', text: en ? 'Hover or tap any bar to inspect daily activity' : '悬停或点击柱状查看当日明细' }),
      ),
      h('div', { class: 'usage-chart-readout' }, activeDateEl, activeValEl),
    ),
    h(
      'div',
      { class: 'usage-chart-stats' },
      h('span', { class: 'tag', text: `${en ? 'Peak' : '峰值'} ${fmtShort(peak.tokens)} (${peak.shortDate || '-'})` }),
      h('span', { class: 'tag', text: `${en ? 'Daily Avg' : '日均'} ${fmtShort(avg)}` }),
      h('span', { class: 'tag', text: `${en ? 'Period Total' : '区间合计'} ${fmtShort(total)}` }),
    ),
    h('div', { class: 'usage-svg-wrap' }, svg),
  );
}

function skeletonList(count = 3) {
  // P3-04: Delay skeleton visibility by 150ms so fast local loads never flash
  const wrap = h('div', {
    class: 'skeleton-stack',
    'aria-busy': 'true',
    style: { opacity: '0', transition: 'opacity 140ms ease' },
  });
  for (let i = 0; i < count; i += 1) {
    wrap.append(
      h(
        'div',
        { class: 'skeleton-card' },
        h('div', { class: 'skeleton-line short' }),
        h('div', { class: 'skeleton-line full' }),
        h('div', { class: 'skeleton-line mid' }),
      ),
    );
  }
  if (typeof window !== 'undefined') {
    window.setTimeout(() => {
      if (wrap.isConnected) wrap.style.opacity = '1';
    }, 150);
  }
  return wrap;
}

function emptyState(iconName, title, desc) {
  return h(
    'div',
    { class: 'empty-state' },
    icon(iconName, 24),
    h('div', { style: { fontWeight: '600', color: 'var(--ink)' } }, title),
    desc ? h('div', { style: { fontSize: '12.5px' } }, desc) : null,
  );
}

function pageFrame(title, desc, actions, ...content) {
  return h(
    'div',
    { class: 'page-scroll' },
    h(
      'div',
      { class: 'page-inner' },
      h(
        'div',
        { class: 'page-header' },
        h('div', {}, h('h1', { class: 'page-title', text: title }), desc ? h('p', { class: 'page-desc', text: desc }) : null),
        actions ? h('div', { class: 'field-row' }, actions) : null,
      ),
      ...content,
    ),
  );
}

/* ==========================================================================
   10 Workspace Pages (100% Real Backend APIs)
   ========================================================================== */

export function renderWorkspacePage(view, ctx) {
  const { api, state, t, toast, reloadView, openChat } = ctx;

  if (view === 'search') {
    const queryInput = h('input', {
      class: 'input',
      placeholder: t('searchPlaceholder'),
      value: state.searchQuery || '',
      style: { flex: '1' },
    });
    const resultsBox = h('div', { class: 'list-stack' });

    const runSearch = async () => {
      const q = queryInput.value.trim();
      state.searchQuery = q;
      resultsBox.textContent = '';
      if (!q) {
        resultsBox.append(emptyState('search', t('searchEmptyTitle'), t('searchEmptyDesc')));
        return;
      }
      // 1. Local thread matches
      const lower = q.toLowerCase();
      const localHits = [];
      for (const th of state.threads) {
        for (const m of th.messages || []) {
          if (String(m.text || '').toLowerCase().includes(lower)) {
            localHits.push({ thread: th, msg: m });
          }
        }
      }
      if (localHits.length) {
        resultsBox.append(h('div', { class: 'nav-section-label', text: `${t('localMatches')} (${localHits.length})` }));
        for (const hit of localHits.slice(0, 15)) {
          const cleanSnippet = String(hit.msg.text || '')
            .replace(/\|/g, ' ')
            .replace(/[-:]{3,}/g, ' ')
            .replace(/[*_`#>~]+/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 180);
          resultsBox.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', text: hit.thread.title || t('untitledChat') }),
                h('div', { class: 'list-row-sub', text: cleanSnippet }),
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: () => openChat(hit.thread.id),
                },
                t('open'),
              ),
            ),
          );
        }
      }

      // 2. Backend cross-conversation knowledge index
      const kbHeading = h('div', { class: 'nav-section-label', text: `${t('knowledgeMatches')} (...)` });
      resultsBox.append(kbHeading);
      try {
        const res = await api.searchKnowledge(q, 12);
        const items = Array.isArray(res?.hits) ? res.hits : Array.isArray(res?.results) ? res.results : Array.isArray(res?.items) ? res.items : [];
        kbHeading.textContent = `${t('knowledgeMatches')} (${items.length})`;
        if (!items.length) {
          resultsBox.append(emptyState('search', t('noKnowledgeHits'), ''));
        } else {
          for (const item of items) {
            resultsBox.append(
              h(
                'div',
                { class: 'list-row' },
                h(
                  'div',
                  { class: 'list-row-main' },
                  h('div', { class: 'list-row-title', text: item.title || item.sourceId || item.path || 'Knowledge' }),
                  h('div', { class: 'list-row-sub', text: item.snippet || item.preview || item.text || '' }),
                ),
                item.score != null ? h('span', { class: 'tag', text: Number(item.score).toFixed(2) }) : null,
              ),
            );
          }
        }
      } catch (err) {
        resultsBox.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };

    queryInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void runSearch();
    });
    if (state.searchQuery) void runSearch();
    else resultsBox.append(emptyState('search', t('searchEmptyTitle'), t('searchEmptyDesc')));

    return pageFrame(
      t('navSearch'),
      t('searchDesc'),
      null,
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          queryInput,
          h('button', { class: 'btn btn-primary', onClick: () => void runSearch() }, icon('search', 14), t('navSearch')),
        ),
      ),
      resultsBox,
    );
  }

  if (view === 'connectors') {
    const en = state.lang === 'en';
    const rootEl = h('div', { class: 'list-stack' }, skeletonList(3));
    let showPlatformTier = true;
    let showSystemTier = false;
    let tiersData = { system: [], platform: [], user: [] };

    const formatConnectorStatus = (raw, enabled) => {
      if (enabled === false) return en ? 'Off' : '已关闭';
      const s = String(raw || '').trim();
      const m = /^connected\s*\((\d+)\s*tools?\)$/i.exec(s);
      if (m) return en ? `Ready (${m[1]} tools)` : `已连接（${m[1]} 项工具）`;
      if (s === 'connected' || s === 'ok' || s === 'enabled') return en ? 'Active' : '已开启';
      if (s === 'unreachable') return en ? 'Unavailable' : '暂时不可用';
      if (s === 'auth_required') return en ? 'Auth needed' : '需要验证';
      if (s === 'disabled') return en ? 'Off' : '已关闭';
      return s || (en ? 'Active' : '已开启');
    };

    const openUserConnectorModal = (existing = null) => {
      const isEdit = Boolean(existing);
      const aliasIn = h('input', {
        class: 'input',
        value: isEdit ? (existing.name || '') : '',
        placeholder: en ? 'Name (e.g. My GitHub)' : '给连接器起个名字（如：我的 GitHub）',
      });
      const urlIn = h('input', {
        class: 'input',
        value: isEdit ? (existing.url || '') : '',
        placeholder: 'https://mcp.example.com/mcp',
      });
      const authSelect = createCustomSelect({
        value: isEdit ? (existing.authType || 'none') : 'none',
        fullWidth: true,
        ariaLabel: en ? 'Authentication' : '验证方式',
        options: [
          { value: 'none', label: en ? 'No authentication' : '无需验证' },
          { value: 'bearer', label: 'Bearer Token' },
          { value: 'apikey', label: 'API Key' },
          { value: 'custom', label: en ? 'Custom Header' : '自定义请求头' },
        ],
        onChange: () => syncAuthFields(),
      });

      const permSelect = createCustomSelect({
        value: isEdit ? (existing.permissionPolicy || 'first_confirm') : 'first_confirm',
        fullWidth: true,
        ariaLabel: en ? 'Permission Policy' : '权限策略',
        options: [
          { value: 'first_confirm', label: en ? 'Confirm First Call (Default)' : '首次调用确认（默认）', desc: en ? 'Ask once per conversation, then allow this connector' : '每轮对话首次调用确认一次，批准后本轮放行' },
          { value: 'read_write', label: en ? 'Read / Write Split' : '读写分级', desc: en ? 'Read-only auto-runs; write or unknown tools ask first' : '网关判定只读自动放行，写/未知操作需确认' },
          { value: 'auto_allow', label: en ? 'Always Allow' : '总是免确认', desc: en ? 'Trust this connector and skip prompts' : '信任此连接器，直接调用无需确认' },
          { value: 'always_ask', label: en ? 'Always Ask' : '始终确认', desc: en ? 'Ask before every tool call' : '每次调用工具均需手动确认' },
        ],
      });

      const secretIn = h('input', {
        class: 'input',
        type: 'password',
        placeholder: isEdit && existing.hasToken
          ? (en ? 'Credential saved · leave blank to keep' : '已保存密钥，留空则保持不变')
          : (en ? 'Paste token or API key' : '输入访问密钥或 Token'),
      });
      const headerNameIn = h('input', {
        class: 'input',
        value: isEdit && existing.apiKeyHeader ? existing.apiKeyHeader : 'X-API-Key',
        placeholder: en ? 'Header name (e.g. X-Custom-Auth)' : '请求头名称（如 X-Custom-Auth）',
      });
      const authFieldsWrap = h('div', { class: 'list-stack', style: { gap: '8px' } });

      const syncAuthFields = () => {
        authFieldsWrap.textContent = '';
        const mode = authSelect.getValue();
        if (mode === 'bearer') {
          authFieldsWrap.append(h('label', { class: 'list-row-sub', text: 'Bearer Token' }), secretIn);
        } else if (mode === 'apikey') {
          headerNameIn.value = headerNameIn.value || 'X-API-Key';
          authFieldsWrap.append(
            h('label', { class: 'list-row-sub', text: en ? 'Header Name' : '请求头名称' }),
            headerNameIn,
            h('label', { class: 'list-row-sub', text: 'API Key' }),
            secretIn,
          );
        } else if (mode === 'custom') {
          authFieldsWrap.append(
            h('label', { class: 'list-row-sub', text: en ? 'Header Name' : '自定义请求头名称' }),
            headerNameIn,
            h('label', { class: 'list-row-sub', text: en ? 'Header Value' : '请求头内容' }),
            secretIn,
          );
        }
      };
      syncAuthFields();

      ctx.openModal(
        isEdit ? (en ? 'Edit Connector' : '编辑连接器') : (en ? 'Add Connector' : '添加连接器'),
        h(
          'div',
          { class: 'list-stack' },
          h('div', {
            class: 'muted-note',
            style: { fontSize: '12px' },
            text: en
              ? 'Only visible to your account. Credentials are encrypted and never shown again.'
              : '仅对你自己的账号生效，访问密钥将加密保存。',
          }),
          h('label', { class: 'list-row-title', text: en ? 'Display Name' : '显示名称' }),
          aliasIn,
          h('label', { class: 'list-row-title', text: en ? 'Service URL' : '服务地址' }),
          urlIn,
          h('label', { class: 'list-row-title', text: en ? 'Authentication' : '验证方式' }),
          authSelect.el,
          authFieldsWrap,
          h('label', { class: 'list-row-title', text: en ? 'Permission Policy' : '权限策略' }),
          permSelect.el,
          h(
            'div',
            { class: 'field-row', style: { justifyContent: 'flex-end', marginTop: '8px' } },
            h('button', { class: 'btn btn-sm', onClick: () => ctx.closeModal() }, en ? 'Cancel' : '取消'),
            h(
              'button',
              {
                class: 'btn btn-primary btn-sm',
                onClick: async (ev) => {
                  const btn = ev.currentTarget;
                  const name = aliasIn.value.trim();
                  const url = urlIn.value.trim();
                  const authVal = authSelect.getValue();
                  if (!name) return toast(t('enterName'), true);
                  if (!isEdit && !url) return toast(en ? 'Please enter service URL' : '请输入服务地址', true);
                  const payload = { name, url, authType: authVal, permissionPolicy: permSelect.getValue() };
                  const secVal = secretIn.value.trim();
                  if (secVal) {
                    if (authVal === 'bearer') payload.token = secVal;
                    else if (authVal === 'apikey' || authVal === 'custom') {
                      payload.apiKey = secVal;
                      payload.apiKeyHeader = headerNameIn.value.trim() || 'X-API-Key';
                    }
                  }
                  btn.disabled = true;
                  try {
                    if (isEdit) await api.updateConnector(existing.id, payload);
                    else await api.addConnector(payload);
                    toast(t('saved'));
                    ctx.closeModal();
                    await load();
                  } catch (err) {
                    toast(describeApiError(err), true);
                  } finally {
                    btn.disabled = false;
                  }
                },
              },
              icon('check', 13),
              t('save'),
            ),
          ),
        ),
      );
    };

    const renderConnectorCard = (item, tier) => {
      const id = item.id || item.name;
      const isSystem = tier === 'system';
      const isPlatform = tier === 'platform';
      const isUser = tier === 'user';
      const enabled = isSystem ? true : (item.enabled !== false && item.status !== 'disabled');
      const statusText = isSystem
        ? (en ? 'Built-in' : '已内置')
        : formatConnectorStatus(item.status, enabled);
      const categoryTag = isPlatform
        ? (item.category === 'domain'
            ? (en ? 'Specialty' : '专题服务')
            : (en ? 'Tool' : '常用接口'))
        : '';

      return h(
        'div',
        { class: 'connector-card', 'data-connector-id': id, 'data-connector-tier': tier },
        h(
          'div',
          { class: 'connector-card-head' },
          h(
            'div',
            { class: 'list-row-main', style: { minWidth: 0 } },
            h('div', { class: 'list-row-title', text: item.name || item.title || id }),
            h('div', {
              class: 'list-row-sub',
              style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              title: item.description || item.url || '',
              text: item.description || item.url || item.endpoint || '',
            }),
          ),
          h('span', { class: `tag ${enabled ? 'ok' : ''}`, style: { flexShrink: '0' }, text: statusText }),
        ),
        isSystem
          ? null
          : h(
              'div',
              { class: 'connector-card-actions' },
              h(
                'button',
                {
                  class: `btn btn-sm ${enabled ? 'btn-primary' : ''}`,
                  onClick: async (ev) => {
                    const btn = ev.currentTarget;
                    btn.disabled = true;
                    try {
                      await api.updateConnector(id, { enabled: !enabled });
                      await load();
                      toast(!enabled ? (en ? 'Enabled' : '已开启') : (en ? 'Disabled' : '已关闭'));
                    } catch (err) {
                      toast(describeApiError(err), true);
                    } finally {
                      btn.disabled = false;
                    }
                  },
                },
                enabled ? (en ? 'Disable' : '关闭') : (en ? 'Enable' : '开启'),
              ),
              isPlatform && categoryTag ? h('span', { class: 'tag', text: categoryTag }) : null,
              isUser
                ? h(
                    'button',
                    {
                      class: 'btn btn-sm',
                      onClick: () => openUserConnectorModal(item),
                    },
                    en ? 'Edit' : '编辑',
                  )
                : null,
              isUser
                ? h(
                    'button',
                    {
                      class: 'btn btn-sm btn-danger',
                      style: { marginLeft: 'auto' },
                      title: en ? 'Delete connector' : '删除连接器',
                      onClick: async () => {
                        try {
                          await api.removeConnector(id);
                          await load();
                          toast(t('deleted'));
                        } catch (err) {
                          toast(describeApiError(err), true);
                        }
                      },
                    },
                    icon('trash', 13),
                    en ? 'Delete' : '删除',
                  )
                : null,
            ),
      );
    };

    const renderTiers = () => {
      rootEl.textContent = '';

      const userList = tiersData.user || [];
      rootEl.append(
        h(
          'div',
          { class: 'connector-tier-section' },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
            h('div', { class: 'list-row-title', text: en ? `My Connectors (${userList.length})` : `我的连接器（${userList.length}）` }),
          ),
          userList.length
            ? h('div', { class: 'connector-grid' }, ...userList.map((it) => renderConnectorCard(it, 'user')))
            : h('div', {
                class: 'card muted-note',
                style: { fontSize: '12.5px' },
                text: en
                  ? 'No custom connectors added yet. Click "Add Connector" to connect your own tools or services.'
                  : '还没有添加自定义连接器。点击右上角「添加连接器」，即可接入你的专属工具服务。',
              }),
        ),
      );

      const platList = tiersData.platform || [];
      rootEl.append(
        h(
          'div',
          { class: 'connector-tier-section' },
          h(
            'div',
            {
              class: 'connector-tier-header',
              onClick: () => {
                showPlatformTier = !showPlatformTier;
                renderTiers();
              },
            },
            h(
              'div',
              { class: 'list-row-main' },
              h('div', { class: 'list-row-title', text: en ? `Platform Services (${platList.length})` : `平台服务（${platList.length}）` }),
              h('div', {
                class: 'list-row-sub',
                text: en
                  ? 'Curated tools and extensions provided by the platform. Toggle on or off anytime.'
                  : '平台提供的常用扩展与专业服务，可按需开启或关闭。',
              }),
            ),
            h('span', { class: 'tag', text: showPlatformTier ? (en ? 'Hide' : '收起') : (en ? 'Show' : '展开') }),
          ),
          showPlatformTier
            ? h('div', { class: 'connector-grid' }, ...platList.map((it) => renderConnectorCard(it, 'platform')))
            : null,
        ),
      );

      const sysList = tiersData.system || [];
      rootEl.append(
        h(
          'div',
          { class: 'connector-tier-section' },
          h(
            'div',
            {
              class: 'connector-tier-header',
              onClick: () => {
                showSystemTier = !showSystemTier;
                renderTiers();
              },
            },
            h(
              'div',
              { class: 'list-row-main' },
              h('div', { class: 'list-row-title', text: en ? `Built-in Capabilities (${sysList.length})` : `内置基础能力（${sysList.length}）` }),
              h('div', {
                class: 'list-row-sub',
                text: en
                  ? 'Essential tools included with MioAgent and always ready to use.'
                  : '助手自带的基础能力，随时可用。',
              }),
            ),
            h('span', { class: 'tag', text: showSystemTier ? (en ? 'Hide' : '收起') : (en ? 'Show' : '展开') }),
          ),
          showSystemTier
            ? h('div', { class: 'connector-grid' }, ...sysList.map((it) => renderConnectorCard(it, 'system')))
            : null,
        ),
      );
    };

    const load = async (attempt = 0) => {
      try {
        const res = await api.getConnectors();
        if (res?.tiers) {
          tiersData = {
            system: Array.isArray(res.tiers.system) ? res.tiers.system : [],
            platform: Array.isArray(res.tiers.platform) ? res.tiers.platform : [],
            user: Array.isArray(res.tiers.user) ? res.tiers.user : [],
          };
        } else {
          const items = Array.isArray(res?.connectors) ? res.connectors : [];
          tiersData = {
            system: items.filter((x) => x.tier === 'system'),
            platform: items.filter((x) => x.tier === 'platform'),
            user: items.filter((x) => x.tier === 'user' || !x.builtin),
          };
        }
        const totalCount = tiersData.system.length + tiersData.platform.length + tiersData.user.length;
        if (totalCount === 0 && attempt < 1) {
          setTimeout(() => void load(attempt + 1), 350);
          return;
        }
        renderTiers();
      } catch (err) {
        if (attempt < 1) {
          setTimeout(() => void load(attempt + 1), 350);
          return;
        }
        rootEl.textContent = '';
        rootEl.append(
          h(
            'div',
            { class: 'card', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' } },
            h('span', { text: describeApiError(err) }),
            h('button', { type: 'button', class: 'btn btn-sm', onClick: () => void load(0) }, en ? 'Retry' : '重试'),
          ),
        );
      }
    };
    void load();

    return pageFrame(
      t('navConnectors'),
      en
        ? 'Connect external tools and services to expand what MioAgent can do for you.'
        : '管理你的常用工具与外部服务，让助手能更顺手地帮你查资料、连数据。',
      [
        h('button', { class: 'btn btn-primary btn-sm', onClick: () => openUserConnectorModal(null) }, icon('plus', 13), en ? 'Add Connector' : '添加连接器'),
        h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      ],
      rootEl,
    );
  }

  if (view === 'skills') {
    const en = state.lang === 'en';
    const grid = h('div', { class: 'connector-grid' }, skeletonList(3));
    const searchIn = h('input', {
      class: 'input',
      placeholder: en ? 'Search shared skills...' : '搜索公共技能库…',
      style: { flex: '1' },
    });
    let allSkills = [];

    const originLabel = (s) => {
      if (s.builtin || s.origin === 'builtin') return en ? 'Built-in' : '内置';
      if (s.sourceUrl || s.origin === 'remote') return en ? 'Online' : '在线技能';
      return en ? 'Shared' : '社区共享';
    };

    const openImportUrlModal = () => {
      const urlIn = h('input', {
        class: 'input',
        placeholder: 'https://github.com/.../SKILL.md',
        style: { flex: '1' },
      });
      const previewBox = h('div', { class: 'list-stack' });
      let previewData = null;

      const confirmBtn = h(
        'button',
        {
          class: 'btn btn-primary btn-sm',
          disabled: true,
          onClick: async () => {
            if (!previewData) return;
            confirmBtn.disabled = true;
            try {
              const r = await api.addSkill({
                name: previewData.name,
                description: previewData.description,
                content: previewData.content,
                sourceUrl: previewData.sourceUrl,
                etag: previewData.etag,
                lastModified: previewData.lastModified,
              });
              toast(
                r?.reusedShared
                  ? (en ? 'Enabled from public skill pool' : '已从公共技能库直接启用复用')
                  : (en ? 'Imported into public skill pool' : '已导入公共技能库并为你启用'),
              );
              ctx.closeModal();
              await load();
            } catch (err) {
              toast(describeApiError(err), true);
              confirmBtn.disabled = false;
            }
          },
        },
        icon('check', 13),
        en ? 'Import & Enable' : '导入并启用',
      );

      const doPreview = async () => {
        const u = urlIn.value.trim();
        if (!u) return toast(en ? 'Please enter a skill URL' : '请输入技能链接', true);
        previewBox.textContent = '';
        previewBox.append(h('div', { class: 'muted-note', text: en ? 'Fetching skill instructions...' : '正在读取技能说明…' }));
        confirmBtn.disabled = true;
        previewData = null;
        try {
          const res = await api.previewSkillUrl(u);
          previewData = res?.preview || null;
          previewBox.textContent = '';
          if (!previewData) {
            previewBox.append(h('div', { class: 'muted-note', text: en ? 'Unable to parse skill.' : '无法解析技能内容' }));
            return;
          }
          confirmBtn.disabled = false;
          previewBox.append(
            h(
              'div',
              { class: 'card', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
                h('div', { class: 'list-row-title', text: previewData.name }),
                previewData.alreadyExists
                  ? h('span', { class: 'tag ok', text: en ? `In Pool (v${previewData.existingVersion || '1.0.0'})` : `公共库已有（将直接复用）` })
                  : h('span', { class: 'tag', text: en ? 'New Shared Skill' : '新增公共技能' }),
              ),
              h('div', { class: 'list-row-sub', text: previewData.description || '' }),
              h('pre', {
                class: 'skill-preview-pre',
                text: String(previewData.content || '').slice(0, 1400),
              }),
            ),
          );
        } catch (err) {
          previewBox.textContent = '';
          previewBox.append(h('div', { class: 'card', text: describeApiError(err) }));
        }
      };

      urlIn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void doPreview();
      });

      ctx.openModal(
        en ? 'Import Skill from URL' : '从网络链接导入技能',
        h(
          'div',
          { class: 'list-stack' },
          h('div', {
            class: 'muted-note',
            style: { fontSize: '12.5px' },
            text: en
              ? 'Paste a GitHub or HTTPS SKILL.md link. Imported skills are stored in the shared pool to avoid duplicates and support version update checks.'
              : '支持粘贴 GitHub 或 HTTPS 的 SKILL.md 链接。导入后存入公共技能库供全员复用，同一链接自动去重，并支持后续一键检查更新。',
          }),
          h(
            'div',
            { class: 'field-row' },
            urlIn,
            h('button', { class: 'btn btn-sm', onClick: () => void doPreview() }, en ? 'Preview' : '解析预览'),
          ),
          previewBox,
          h(
            'div',
            { class: 'field-row', style: { justifyContent: 'flex-end', marginTop: '6px' } },
            h('button', { class: 'btn btn-sm', onClick: () => ctx.closeModal() }, en ? 'Cancel' : '取消'),
            confirmBtn,
          ),
        ),
        { wide: true },
      );
    };

    const openSkillEditorModal = (skill = null) => {
      const isEdit = Boolean(skill);
      const readonly = Boolean(skill?.builtin);
      const nameIn = h('input', {
        class: 'input',
        value: isEdit ? (skill.name || '') : '',
        disabled: readonly,
        placeholder: en ? 'Skill name' : '技能名称',
      });
      const descIn = h('input', {
        class: 'input',
        value: isEdit ? (skill.description || '') : '',
        disabled: readonly,
        placeholder: en ? 'Short summary of when to use this skill' : '简短说明该技能适用场景…',
      });
      const contentArea = h('textarea', {
        class: 'textarea',
        style: { minHeight: '220px', fontFamily: 'var(--font-mono)' },
        value: isEdit ? (skill.content || skill.prompt || '') : '',
        disabled: readonly,
        placeholder: en ? 'Markdown instructions the agent follows when this skill applies...' : '编写该技能的具体步骤、规范或工作流说明（Markdown）…',
      });

      ctx.openModal(
        isEdit ? (skill.name || t('navSkills')) : (en ? 'Create Shared Skill' : '新建共享技能'),
        h(
          'div',
          { class: 'list-stack' },
          skill?.sourceUrl
            ? h('div', { class: 'list-row-sub', style: { wordBreak: 'break-all' }, text: `${en ? 'Source' : '来源链接'}：${skill.sourceUrl}` })
            : null,
          h('label', { class: 'list-row-title', text: en ? 'Name' : '技能名称' }),
          nameIn,
          h('label', { class: 'list-row-title', text: en ? 'Description' : '简介' }),
          descIn,
          h('label', { class: 'list-row-title', text: en ? 'Instructions' : '技能正文' }),
          contentArea,
          h(
            'div',
            { class: 'field-row', style: { justifyContent: 'space-between', flexWrap: 'wrap', marginTop: '6px' } },
            h(
              'div',
              { class: 'field-row' },
              isEdit
                ? h(
                    'button',
                    {
                      class: 'btn btn-sm',
                      onClick: () => {
                        const promptText = en
                          ? `Use the "${skill.name}" skill to help me with: `
                          : `请使用「${skill.name}」技能帮我完成：`;
                        ctx.closeModal();
                        if (ctx.newChatWithDraft) ctx.newChatWithDraft(promptText);
                        else {
                          state.draftPrompt = promptText;
                          openChat();
                        }
                      },
                    },
                    t('useInChat'),
                  )
                : null,
              isEdit && skill.canDelete
                ? h(
                    'button',
                    {
                      class: 'btn btn-sm btn-danger',
                      onClick: async () => {
                        try {
                          await api.removeSkill(skill.id);
                          ctx.closeModal();
                          await load();
                          toast(t('deleted'));
                        } catch (err) {
                          toast(describeApiError(err), true);
                        }
                      },
                    },
                    icon('trash', 13),
                    en ? 'Delete' : '删除',
                  )
                : null,
            ),
            h(
              'div',
              { class: 'field-row' },
              h('button', { class: 'btn btn-sm', onClick: () => ctx.closeModal() }, t('close')),
              readonly
                ? null
                : h(
                    'button',
                    {
                      class: 'btn btn-primary btn-sm',
                      onClick: async () => {
                        const name = nameIn.value.trim();
                        const description = descIn.value.trim();
                        const content = contentArea.value.trim();
                        if (!name) return toast(t('enterName'), true);
                        try {
                          if (isEdit) await api.updateSkill(skill.id, { name, description, content });
                          else await api.addSkill({ name, description, content });
                          toast(t('saved'));
                          ctx.closeModal();
                          await load();
                        } catch (err) {
                          toast(describeApiError(err), true);
                        }
                      },
                    },
                    icon('check', 13),
                    t('save'),
                  ),
            ),
          ),
        ),
        { wide: true },
      );
    };

    const renderGrid = () => {
      const q = searchIn.value.trim().toLowerCase();
      const filtered = q
        ? allSkills.filter((s) => `${s.name || ''} ${s.description || ''}`.toLowerCase().includes(q))
        : allSkills;
      grid.textContent = '';
      if (!filtered.length) {
        grid.append(emptyState('skills', t('noSkills'), en ? 'Import a SKILL.md URL or create a new shared skill.' : '从链接导入在线技能，或新建一个公共技能。'));
        return;
      }
      for (const s of filtered) {
        const enabled = Boolean(s.enabled);
        grid.append(
          h(
            'div',
            { class: `connector-card skill-card${enabled ? ' is-enabled' : ''}` },
            h(
              'div',
              { class: 'connector-card-head' },
              h(
                'div',
                { class: 'list-row-main', style: { minWidth: 0 } },
                h(
                  'div',
                  { class: 'list-row-title', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('span', { text: s.name || s.id }),
                  h('span', { class: 'tag', text: `v${s.version || '1.0.0'}` }),
                  s.hasUpdate ? h('span', { class: 'tag warn', text: en ? 'Update Ready' : '有新版本' }) : null,
                ),
                h('div', { class: 'memory-card-summary', text: s.description || '' }),
              ),
              h('span', { class: `tag ${enabled ? 'ok' : ''}`, style: { flexShrink: '0' }, text: originLabel(s) }),
            ),
            h(
              'div',
              { class: 'list-row-sub', style: { fontSize: '12px' } },
              `${en ? `${s.subscribers || 0} subscribed globally` : `社区 ${s.subscribers || 0} 人订阅`}${s.updatedAt ? ` · ${formatTime(s.updatedAt)}` : ''}`,
            ),
            h(
              'div',
              { class: 'connector-card-actions' },
              h(
                'button',
                {
                  class: `btn btn-sm ${enabled ? 'btn-primary' : ''}`,
                  onClick: async (ev) => {
                    const btn = ev.currentTarget;
                    btn.disabled = true;
                    try {
                      await api.toggleSkill(s.id, !enabled);
                      await load();
                      toast(!enabled ? (en ? 'Skill enabled' : '已启用该技能') : (en ? 'Skill disabled' : '已停用该技能'));
                    } catch (err) {
                      toast(describeApiError(err), true);
                    } finally {
                      btn.disabled = false;
                    }
                  },
                },
                enabled ? (en ? 'Enabled' : '已启用') : (en ? 'Enable' : '启用'),
              ),
              s.sourceUrl
                ? h(
                    'button',
                    {
                      class: `btn btn-sm ${s.hasUpdate ? 'btn-primary' : ''}`,
                      onClick: async (ev) => {
                        const btn = ev.currentTarget;
                        btn.disabled = true;
                        try {
                          const r = await api.checkSkillUpdate(s.id, { apply: Boolean(s.hasUpdate) });
                          if (r?.updated) toast(en ? `Updated to v${r.skill?.version}` : `已更新至 v${r.skill?.version}`);
                          else if (r?.hasUpdate) toast(en ? 'New version available — click again to update' : '检测到新版本，点击「一键更新」应用');
                          else toast(en ? 'Already up to date' : '已是最新版本');
                          await load();
                        } catch (err) {
                          toast(describeApiError(err), true);
                        } finally {
                          btn.disabled = false;
                        }
                      },
                    },
                    s.hasUpdate ? (en ? 'Update Now' : '一键更新') : (en ? 'Check Update' : '检查更新'),
                  )
                : null,
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  style: { marginLeft: 'auto' },
                  onClick: () => openSkillEditorModal(s),
                },
                en ? 'Details' : '详情',
              ),
            ),
          ),
        );
      }
    };

    searchIn.addEventListener('input', renderGrid);

    const load = async () => {
      try {
        const res = await api.listSkills();
        allSkills = Array.isArray(res?.skills) ? res.skills : Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
        renderGrid();
      } catch (err) {
        grid.textContent = '';
        grid.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navSkills'),
      en
        ? 'Shared public skill pool: enable built-in skills or import SKILL.md links once for everyone, with built-in update checks.'
        : '公共共享技能库：按需启用内置技能，或从网络链接导入 SKILL.md 全员共享复用，并支持版本更新检查。',
      [
        h('button', { class: 'btn btn-primary btn-sm', onClick: openImportUrlModal }, icon('globe', 13), en ? 'Import URL' : '从链接导入'),
        h('button', { class: 'btn btn-sm', onClick: () => openSkillEditorModal(null) }, icon('plus', 13), en ? 'New Skill' : '新建技能'),
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: async (ev) => {
              const btn = ev.currentTarget;
              btn.disabled = true;
              try {
                const r = await api.checkAllSkillUpdates();
                toast(
                  en
                    ? `Checked ${r?.checked || 0} online skills · ${r?.updatesFound || 0} updates found`
                    : `已检查 ${r?.checked || 0} 个在线技能，发现 ${r?.updatesFound || 0} 个可更新`,
                );
                await load();
              } catch (err) {
                toast(describeApiError(err), true);
              } finally {
                btn.disabled = false;
              }
            },
          },
          icon('refresh', 13),
          en ? 'Check Updates' : '检查更新',
        ),
      ],
      h('div', { class: 'card' }, h('div', { class: 'field-row' }, searchIn)),
      grid,
    );
  }

  if (view === 'scheduled') {
    const en = state.lang === 'en';
    const listEl = h('div', { class: 'list-stack' }, skeletonList(3));

    const weekdayLabels = {
      '1': en ? 'Mon' : '周一',
      '2': en ? 'Tue' : '周二',
      '3': en ? 'Wed' : '周三',
      '4': en ? 'Thu' : '周四',
      '5': en ? 'Fri' : '周五',
      '6': en ? 'Sat' : '周六',
      '0': en ? 'Sun' : '周日',
    };

    const targetModeLabel = (mode) => {
      if (mode === 'main') return en ? 'Main Session' : '主会话';
      if (mode === 'new_each') return en ? 'New Session Each Run' : '每次新建独立会话';
      return en ? 'Dedicated Reused Session' : '新建会话并复用';
    };

    const formatScheduleHuman = (job) => {
      const freq = job.frequency || 'daily';
      const timeStr = job.runTime || (() => {
        const parts = String(job.cron || '0 9 * * *').split(/\s+/);
        if (parts.length === 5 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
          return `${parts[1].padStart(2, '0')}:${parts[0].padStart(2, '0')}`;
        }
        return '09:00';
      })();
      let when = '';
      if (freq === 'hourly') when = en ? 'Every hour' : '每小时整点';
      else if (freq === 'weekly') when = en ? `Every ${weekdayLabels[String(job.weekday || '1')] || 'Mon'} ${timeStr}` : `每${weekdayLabels[String(job.weekday || '1')] || '周一'} ${timeStr}`;
      else if (freq === 'once') when = `${job.runDate || ''} ${timeStr}`.trim();
      else when = en ? `Daily ${timeStr}` : `每天 ${timeStr}`;
      return `${when} · ${targetModeLabel(job.targetMode || 'new_reuse')}`;
    };

    const openScheduleModal = (existing = null) => {
      const isEdit = Boolean(existing);
      const userTz = getUserTimezone();
      const titleIn = h('input', {
        class: 'input',
        value: isEdit ? (existing.title || '') : '',
        placeholder: en ? 'e.g. Morning Tech Briefing' : '例如：每日早间资讯汇总',
      });
      const promptIn = h('textarea', {
        class: 'textarea',
        rows: 4,
        value: isEdit ? (existing.prompt || '') : '',
        placeholder: en ? 'Describe what MioAgent should do automatically...' : '输入自动化任务内容，说明到点后需要助手完成什么…',
      });

      const targetHelpEl = h('div', { class: 'list-row-sub', style: { fontSize: '12px', marginTop: '4px' } });
      const syncTargetHelp = (val) => {
        if (val === 'main') {
          targetHelpEl.textContent = en ? 'Results are posted directly into your Main Session.' : '每次执行结果直接发送到主会话。';
        } else if (val === 'new_each') {
          targetHelpEl.textContent = en ? 'Creates a brand-new standalone conversation on every run.' : '每次触发都会新建一个独立会话，互不干扰。';
        } else {
          targetHelpEl.textContent = en
            ? 'Creates one dedicated conversation and reuses it. If you delete that conversation, the next run automatically creates a fresh one.'
            : '首次执行时新建专属会话并持续复用；若你删除了该会话，下次运行会自动新建一个会话继续执行。';
        }
      };

      const targetSel = createCustomSelect({
        value: isEdit ? (existing.targetMode || 'new_reuse') : 'new_reuse',
        ariaLabel: en ? 'Target Session' : '执行位置',
        options: [
          { value: 'main', label: en ? 'Main Session' : '主会话', desc: en ? 'Reply in main chat' : '直接回主对话' },
          { value: 'new_reuse', label: en ? 'Dedicated Session (Reuse)' : '新建会话并复用', desc: en ? 'Reuse one dedicated thread' : '同一专属会话持续沉淀' },
          { value: 'new_each', label: en ? 'New Session Each Run' : '每次新建独立会话', desc: en ? 'Fresh thread every time' : '每次运行单独开新会话' },
        ],
        onChange: syncTargetHelp,
      });
      syncTargetHelp(targetSel.getValue());

      const freqSel = createCustomSelect({
        value: isEdit ? (existing.frequency || 'daily') : 'daily',
        ariaLabel: en ? 'Repeat' : '重复频率',
        options: [
          { value: 'daily', label: en ? 'Daily' : '每天' },
          { value: 'weekly', label: en ? 'Weekly' : '每周' },
          { value: 'hourly', label: en ? 'Hourly' : '每小时' },
          { value: 'once', label: en ? 'Once' : '仅一次' },
        ],
        onChange: () => syncFreqRows(),
      });

      const weekdaySel = createCustomSelect({
        value: isEdit ? String(existing.weekday || '1') : '1',
        ariaLabel: en ? 'Weekday' : '星期',
        options: Object.entries(weekdayLabels).map(([v, label]) => ({ value: v, label })),
      });

      const dateIn = h('input', {
        class: 'input mio-date-input',
        type: 'date',
        value: isEdit && existing.runDate ? existing.runDate : new Date().toISOString().slice(0, 10),
        'aria-label': en ? 'Run date' : '日期',
      });

      const timePicker = createCustomTimePicker({
        value: isEdit && existing.runTime ? existing.runTime : '09:00',
        lang: state.lang,
        ariaLabel: en ? 'Run time' : '时间',
      });

      const weekdayRow = h('div', { class: 'schedule-kv-row' }, h('span', { class: 'schedule-kv-label', text: en ? 'Day of Week' : '星期' }), weekdaySel.el);
      const dateRow = h('div', { class: 'schedule-kv-row' }, h('span', { class: 'schedule-kv-label', text: en ? 'Date' : '日期' }), dateIn);
      const timeRow = h('div', { class: 'schedule-kv-row' }, h('span', { class: 'schedule-kv-label', text: en ? 'Time' : '时间' }), timePicker.el);

      const syncFreqRows = () => {
        const f = freqSel.getValue();
        weekdayRow.style.display = f === 'weekly' ? '' : 'none';
        dateRow.style.display = f === 'once' ? '' : 'none';
        timeRow.style.display = f === 'hourly' ? 'none' : '';
      };
      syncFreqRows();

      const buildCron = () => {
        const [hhRaw, mmRaw] = String(timePicker.getValue() || '09:00').split(':');
        const hh = Math.max(0, Math.min(23, parseInt(hhRaw, 10) || 9));
        const mm = Math.max(0, Math.min(59, parseInt(mmRaw, 10) || 0));
        const f = freqSel.getValue();
        if (f === 'hourly') return '0 * * * *';
        if (f === 'weekly') return `${mm} ${hh} * * ${weekdaySel.getValue() || '1'}`;
        return `${mm} ${hh} * * *`;
      };

      ctx.openModal(
        isEdit ? (en ? 'Edit Automation' : '编辑定时任务') : (en ? 'Create Automation' : '创建自动化任务'),
        h(
          'div',
          { class: 'list-stack schedule-modal-form' },
          h(
            'div',
            { class: 'schedule-field-group' },
            h('label', { class: 'list-row-title', text: en ? 'Task Name' : '自动化任务名称' }),
            titleIn,
          ),
          h(
            'div',
            { class: 'schedule-field-group' },
            h('label', { class: 'list-row-title', text: en ? 'Task Instructions' : '自动化任务内容' }),
            promptIn,
          ),
          h(
            'div',
            { class: 'schedule-section-card' },
            h('div', { class: 'schedule-kv-row' }, h('span', { class: 'schedule-kv-label', text: en ? 'Run In' : '执行位置' }), targetSel.el),
            targetHelpEl,
          ),
          h(
            'div',
            { class: 'schedule-section-card' },
            h('div', { class: 'schedule-section-title', text: en ? 'Schedule' : '运行时间' }),
            h('div', { class: 'schedule-kv-row' }, h('span', { class: 'schedule-kv-label', text: en ? 'Repeat' : '重复' }), freqSel.el),
            weekdayRow,
            dateRow,
            timeRow,
            h('div', {
              class: 'list-row-sub',
              style: { fontSize: '12px', marginTop: '4px' },
              text: en ? `Runs in your Settings timezone (${userTz}).` : `按你在「设置」中选择的时区执行（当前：${userTz}）。`,
            }),
          ),
          h(
            'div',
            { class: 'field-row', style: { justifyContent: 'flex-end', marginTop: '6px' } },
            h('button', { class: 'btn btn-sm', onClick: () => ctx.closeModal() }, en ? 'Cancel' : '取消'),
            h(
              'button',
              {
                class: 'btn btn-primary btn-sm',
                onClick: async (ev) => {
                  const btn = ev.currentTarget;
                  const title = titleIn.value.trim();
                  const prompt = promptIn.value.trim();
                  if (!title || !prompt) return toast(t('enterRequired'), true);
                  btn.disabled = true;
                  const origLabel = btn.textContent;
                  btn.textContent = isEdit ? (en ? 'Saving…' : '保存中…') : (en ? 'Creating…' : '创建中…');
                  const payload = {
                    title,
                    prompt,
                    cron: buildCron(),
                    frequency: freqSel.getValue(),
                    weekday: weekdaySel.getValue(),
                    runDate: freqSel.getValue() === 'once' ? dateIn.value : '',
                    runTime: timePicker.getValue(),
                    targetMode: targetSel.getValue(),
                    timezone: userTz,
                  };
                  try {
                    if (isEdit) await api.updateScheduled(existing.id, payload);
                    else await api.addScheduled(payload);
                    toast(t('saved'));
                    ctx.closeModal();
                    await load();
                  } catch (err) {
                    toast(describeApiError(err), true);
                  } finally {
                    btn.disabled = false;
                    btn.textContent = origLabel;
                  }
                },
              },
              icon('check', 13),
              isEdit ? t('save') : (en ? 'Create' : '创建'),
            ),
          ),
        ),
      );
    };

    const load = async () => {
      try {
        const res = await api.listScheduled();
        const items = Array.isArray(res?.items) ? res.items : Array.isArray(res?.jobs) ? res.jobs : Array.isArray(res) ? res : [];
        listEl.textContent = '';
        if (!items.length) {
          listEl.append(emptyState('scheduled', t('noScheduled'), en ? 'Create one manually or describe what you want to MioAgent.' : '点击上方「AI 描述创建」或「手动创建」，让助手定时为你工作。'));
          return;
        }
        for (const job of items) {
          const enabled = job.enabled !== false;
          const runMeta = job.lastRunAt
            ? ` · ${en ? 'Last run' : '上次运行'} ${formatTime(job.lastRunAt)} (#${job.runCount || 1})`
            : '';
          const runBtn = h(
            'button',
            {
              class: 'btn btn-sm btn-primary',
              onClick: async () => {
                runBtn.disabled = true;
                runBtn.textContent = en ? 'Running…' : '执行中…';
                try {
                  const r = await api.runScheduled(job.id);
                  toast(r?.ok ? (en ? 'Started · result will arrive in Inbox' : '已开始执行，完成后将写入对应会话与消息提示') : (r?.error || 'Failed'), !r?.ok);
                  void load();
                } catch (err) {
                  toast(describeApiError(err), true);
                } finally {
                  runBtn.disabled = false;
                  runBtn.textContent = en ? 'Run Now' : '立即执行';
                }
              },
            },
            en ? 'Run Now' : '立即执行',
          );
          listEl.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h(
                  'div',
                  { class: 'list-row-title', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('span', { text: job.title || job.name || job.id }),
                  job.boundConversationDeleted
                    ? h('span', { class: 'tag warn', text: en ? 'Session deleted · auto-recreates on next run' : '原复用会话已删，下次运行将自动重建' })
                    : null,
                ),
                h('div', { class: 'list-row-sub', text: `${formatScheduleHuman(job)}${runMeta}` }),
                h('div', { class: 'list-row-sub', style: { marginTop: '3px', color: 'var(--ink-2)' }, text: job.prompt || '' }),
                job.lastOutput ? h('div', { class: 'list-row-sub', style: { opacity: '0.8', marginTop: '4px' }, text: String(job.lastOutput).slice(0, 140) }) : null,
              ),
              h('span', { class: `tag ${enabled ? 'ok' : ''}`, text: enabled ? t('enabled') : t('paused') }),
              runBtn,
              h('button', { class: 'btn btn-sm', onClick: () => openScheduleModal(job) }, en ? 'Edit' : '编辑'),
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: async (ev) => {
                    const btn = ev.currentTarget;
                    btn.disabled = true;
                    btn.textContent = en ? 'Updating…' : '处理中…';
                    try {
                      await api.toggleScheduled(job.id, !enabled);
                      toast(enabled ? (en ? 'Paused' : '已暂停') : (en ? 'Resumed' : '已恢复'));
                      await load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                      btn.disabled = false;
                      btn.textContent = enabled ? t('pause') : t('resume');
                    }
                  },
                },
                enabled ? t('pause') : t('resume'),
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm btn-danger',
                  onClick: async () => {
                    try {
                      await api.removeScheduled(job.id);
                      await load();
                      toast(t('deleted'));
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                icon('trash', 13),
              ),
            ),
          );
        }
      } catch (err) {
        listEl.textContent = '';
        listEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navScheduled'),
      en ? 'Automate recurring briefings, checks, and reminders in your preferred session.' : '让 MioAgent 按计划自动帮你收集信息、汇总日报或跟进事项。',
      [
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: () => {
              if (ctx.openAiScheduleChat) ctx.openAiScheduleChat();
            },
          },
          icon('chat', 13),
          en ? 'Create with AI' : 'AI 描述创建',
        ),
        h(
          'button',
          {
            class: 'btn btn-primary btn-sm',
            onClick: () => openScheduleModal(null),
          },
          icon('plus', 13),
          en ? 'Create Manually' : '手动创建',
        ),
        h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      ],
      listEl,
    );
  }

  if (view === 'library') {
    const en = state.lang === 'en';
    let activeTab = 'vault'; // 'vault' | 'temp' | 'notes'
    let tempViewMode = 'time'; // 'time' | 'session'
    try {
      const savedMode = localStorage.getItem('mio.temp.viewMode');
      if (savedMode === 'session' || savedMode === 'time') tempViewMode = savedMode;
    } catch { /* ignore */ }
    let currentPath = '';
    let searchQuery = '';
    let lastStorage = null;

    const setTempViewMode = (mode) => {
      if (mode !== 'time' && mode !== 'session') return;
      if (tempViewMode === mode && !currentPath && !searchQuery) return;
      tempViewMode = mode;
      try { localStorage.setItem('mio.temp.viewMode', mode); } catch { /* ignore */ }
      currentPath = '';
      searchQuery = '';
      void loadFiles();
    };

    const resolveSessionLabel = (slug) => {
      const s = String(slug || '').trim();
      if (!s) return en ? 'Session' : '历史会话';
      if (s === 'main' || s === 'primary') return en ? 'Main Chat' : '主会话';
      if (s === 'default') return en ? 'Default Chat' : '默认会话';
      const threads = Array.isArray(state.threads) ? state.threads : [];
      const found = threads.find((th) => {
        const tid = String(th?.id || '').trim();
        if (!tid) return false;
        if (tid.toLowerCase() === s.toLowerCase()) return true;
        const normTid = tid.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 64);
        return normTid.toLowerCase() === s.toLowerCase();
      });
      if (found) {
        const cleanTitle = String(found.title || '').trim();
        if (found.isPrimary && (!cleanTitle || cleanTitle === '未命名对话' || cleanTitle === 'Untitled Chat')) {
          return en ? 'Main Chat' : '主会话';
        }
        return cleanTitle || (found.isPrimary ? (en ? 'Main Chat' : '主会话') : (en ? 'Session' : '历史会话'));
      }
      if (/^conv-[0-9a-f-]{12,}$/i.test(s)) return en ? 'Archived Chat' : '历史会话';
      return s;
    };

    const formatTimeBucket = (ts) => {
      const tVal = Number(ts || 0);
      const now = new Date();
      const ageMs = now.getTime() - tVal;
      if (tVal && ageMs >= 0 && ageMs < 3600 * 1000) {
        return { key: 'recent', label: en ? 'Last hour' : '刚刚（1 小时内）' };
      }
      const d = new Date(tVal || now.getTime());
      const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
      const diffDays = Math.round((startOf(now) - startOf(d)) / 86400000);
      if (diffDays <= 0) return { key: 'today', label: en ? 'Earlier today' : '今天更早' };
      if (diffDays === 1) return { key: 'yesterday', label: en ? 'Yesterday' : '昨天' };
      return { key: 'older', label: en ? 'Earlier' : '更早' };
    };

    const tabsBar = h('div', { class: 'fm-tabs' });
    const quotaBox = h('div');
    const toolbarBox = h('div', { class: 'card fm-toolbar-card' });
    const uploadProgressBox = h('div', { class: 'fm-upload-progress', style: { display: 'none' } });
    const explorerBox = h('div', { class: 'fm-explorer-wrap' }, skeletonList(3));
    const notesWrap = h('div', { class: 'list-stack', style: { display: 'none' } });

    const fileInput = h('input', {
      type: 'file',
      multiple: true,
      style: { display: 'none' },
    });

    const formatTtl = (sec) => {
      const s = Math.max(0, Number(sec) || 0);
      if (s < 3600) return en ? `${Math.max(1, Math.ceil(s / 60))}m left` : `剩 ${Math.max(1, Math.ceil(s / 60))} 分钟`;
      const hrs = Math.ceil(s / 3600);
      return en ? `${hrs}h left` : `剩 ${hrs} 小时`;
    };

    const MAX_SINGLE_UPLOAD_BYTES = 25 * 1024 * 1024;
    let activeUploadAbort = null;
    const renderUploadErrors = (errors) => {
      uploadProgressBox.style.display = 'flex';
      uploadProgressBox.textContent = '';
      uploadProgressBox.append(
        h(
          'div',
          { class: 'fm-upload-error' },
          h(
            'div',
            { class: 'fm-upload-error-head' },
            h('span', { text: en ? `Upload failed (${errors.length})` : `有 ${errors.length} 个文件未能上传` }),
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-sm',
                onClick: () => { uploadProgressBox.style.display = 'none'; uploadProgressBox.textContent = ''; },
              },
              en ? 'Dismiss' : '关闭',
            ),
          ),
          h(
            'ul',
            { class: 'fm-upload-error-list' },
            ...errors.map((msg) => h('li', { text: msg })),
          ),
        ),
      );
    };

    const doUploadFiles = async (fileList) => {
      const files = Array.from(fileList || []);
      if (!files.length) return;
      const scope = activeTab === 'temp' ? 'temp' : 'vault';
      const targetFolder = (scope === 'temp' && tempViewMode === 'time') ? '' : currentPath;
      const quotaInfo = lastStorage && lastStorage[scope] ? lastStorage[scope] : null;
      const usedBytes = Number(quotaInfo?.usedBytes || 0);
      const quotaBytes = Number(quotaInfo?.quotaBytes || 0);

      const uploadQueue = [];
      const errors = [];
      let plannedBytes = 0;
      for (const f of files) {
        if (f.size > MAX_SINGLE_UPLOAD_BYTES) {
          errors.push(
            en
              ? `${f.name} (${formatBytes(f.size)}) exceeds the 25 MB per-file limit.`
              : `${f.name}（${formatBytes(f.size)}）超过单文件 25 MB 限制，请压缩或拆分后再试。`,
          );
          continue;
        }
        if (quotaBytes > 0 && usedBytes + plannedBytes + f.size > quotaBytes) {
          const rem = Math.max(0, quotaBytes - usedBytes - plannedBytes);
          errors.push(
            en
              ? `${f.name} (${formatBytes(f.size)}) exceeds remaining quota (${formatBytes(rem)} left of ${formatBytes(quotaBytes)}).`
              : `${f.name}（${formatBytes(f.size)}）超出剩余空间（当前剩余 ${formatBytes(rem)} / 配额 ${formatBytes(quotaBytes)}）。`,
          );
          continue;
        }
        plannedBytes += f.size;
        uploadQueue.push(f);
      }

      if (!uploadQueue.length) {
        if (errors.length) {
          renderUploadErrors(errors);
          toast(errors[0], true);
        }
        return;
      }

      if (activeUploadAbort) {
        try { activeUploadAbort.abort(); } catch { /* ignore */ }
      }
      const batchAbort = new AbortController();
      activeUploadAbort = batchAbort;
      let cancelled = false;

      const renderProgress = (idx, name, pct) => {
        uploadProgressBox.style.display = 'flex';
        uploadProgressBox.textContent = '';
        const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
        uploadProgressBox.append(
          h(
            'div',
            { class: 'fm-upload-progress-head' },
            h('span', { class: 'fm-upload-name', text: en ? `Uploading (${idx + 1}/${uploadQueue.length}): ${name}` : `正在上传（${idx + 1}/${uploadQueue.length}）：${name}` }),
            h(
              'div',
              { class: 'fm-upload-actions' },
              h('span', { class: 'fm-upload-pct', text: `${clamped}%` }),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-sm',
                  onClick: () => {
                    cancelled = true;
                    try { batchAbort.abort(); } catch { /* ignore */ }
                  },
                },
                en ? 'Cancel' : '取消上传',
              ),
            ),
          ),
          h(
            'div',
            { class: 'fm-upload-progress-track' },
            h('div', { class: 'fm-upload-progress-fill', style: { width: `${clamped}%` } }),
          ),
        );
      };

      let okCount = 0;
      for (let idx = 0; idx < uploadQueue.length; idx += 1) {
        if (cancelled) break;
        const f = uploadQueue[idx];
        renderProgress(idx, f.name, 5);
        try {
          await api.uploadUserFile({
            scope,
            folder: targetFolder,
            file: f,
            signal: batchAbort.signal,
            onProgress: ({ percent }) => renderProgress(idx, f.name, percent),
          });
          okCount += 1;
          renderProgress(idx, f.name, 100);
        } catch (err) {
          if (err?.code === 'ABORTED' || cancelled) {
            cancelled = true;
            break;
          }
          const msg = `${f.name}: ${describeApiError(err)}`;
          errors.push(msg);
          toast(msg, true);
        }
      }
      if (activeUploadAbort === batchAbort) activeUploadAbort = null;

      if (cancelled) {
        uploadProgressBox.style.display = 'none';
        uploadProgressBox.textContent = '';
        toast(en ? 'Upload cancelled' : '已取消上传');
        if (okCount > 0) void loadFiles();
        return;
      }

      if (errors.length) {
        renderUploadErrors(errors);
        if (okCount === 0) toast(errors[0], true);
      } else {
        setTimeout(() => { uploadProgressBox.style.display = 'none'; uploadProgressBox.textContent = ''; }, 350);
      }
      if (okCount > 0) {
        toast(en ? `Uploaded ${okCount} file(s)` : `已上传 ${okCount} 个文件`);
        void loadFiles();
      }
    };

    fileInput.addEventListener('change', () => {
      void doUploadFiles(fileInput.files);
      fileInput.value = '';
    });

    const openFilePreviewModal = async (entry) => {
      if (entry.isImage) {
        const rawUrl = `/api/mirror/files/raw?scope=${encodeURIComponent(entry.scope)}&path=${encodeURIComponent(entry.path)}`;
        const imgEl = h('img', {
          class: 'md__img',
          src: rawUrl,
          alt: entry.name,
          style: { maxHeight: '62vh', margin: '0 auto', cursor: 'zoom-in' },
          onClick: () => openLightbox(rawUrl, entry.name),
        });
        ctx.openModal(
          entry.name,
          h(
            'div',
            { class: 'list-stack' },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
              h('span', { class: 'list-row-sub', text: `${formatBytes(entry.size)} · ${formatTime(entry.updatedAt)}` }),
              h(
                'div',
                { class: 'field-row' },
                entry.scope === 'temp'
                  ? h('button', { class: 'btn btn-sm', onClick: () => { ctx.closeModal(); openPromoteModal(entry); } }, en ? 'Save to Library' : '转存到长期库')
                  : null,
                h('button', { class: 'btn btn-primary btn-sm', onClick: () => void api.downloadUserFile(entry.scope, entry.path) }, icon('download', 13), t('download')),
              ),
            ),
            h('div', { style: { display: 'flex', justifyContent: 'center', padding: '12px', borderRadius: '12px', background: 'var(--bg-elev)', border: '1px solid var(--border)' } }, imgEl),
          ),
          { wide: true },
        );
        return;
      }
      try {
        const r = await api.readUserFile({ scope: entry.scope, path: entry.path, maxChars: 60000 });
        if (r?.binary) {
          ctx.openModal(
            entry.name,
            h(
              'div',
              { class: 'list-stack' },
              h('div', { class: 'muted-note', text: en ? 'Inline preview is not available for this file format. Download it to view locally.' : '该文件格式暂不支持在线预览，请下载后查看。' }),
              h('div', { class: 'list-row-sub', text: `${formatBytes(entry.size)} · ${entry.sandboxPath || ''}` }),
              h(
                'div',
                { class: 'field-row', style: { justifyContent: 'flex-end' } },
                h('button', { class: 'btn btn-primary btn-sm', onClick: () => void api.downloadUserFile(entry.scope, entry.path) }, icon('download', 13), t('download')),
              ),
            ),
          );
          return;
        }
        const isMd = entry.ext === '.md' || entry.ext === '.markdown';
        const bodyNode = isMd
          ? h('div', { class: 'md-body', style: { maxHeight: '60vh', overflowY: 'auto', padding: '8px 4px' } }, renderMarkdown(r?.content || ''))
          : h('pre', { class: 'skill-preview-pre', style: { maxHeight: '60vh' }, text: r?.content || '' });
        ctx.openModal(
          entry.name,
          h(
            'div',
            { class: 'list-stack' },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
              h('span', { class: 'list-row-sub', text: `${formatBytes(entry.size)} · ${formatTime(entry.updatedAt)}${r?.truncated ? (en ? ' (truncated)' : '（已截断展示）') : ''}` }),
              h(
                'div',
                { class: 'field-row' },
                entry.scope === 'temp'
                  ? h('button', { class: 'btn btn-sm', onClick: () => { ctx.closeModal(); openPromoteModal(entry); } }, en ? 'Save to Library' : '转存到长期库')
                  : null,
                h('button', { class: 'btn btn-primary btn-sm', onClick: () => void api.downloadUserFile(entry.scope, entry.path) }, icon('download', 13), t('download')),
              ),
            ),
            bodyNode,
          ),
          { wide: true },
        );
      } catch (err) {
        toast(describeApiError(err), true);
      }
    };

    const openPromoteModal = (entry) => {
      const folderIn = h('input', {
        class: 'input',
        placeholder: en ? 'Optional folder in Library (leave blank for root)' : '长期资料库目标文件夹（留空存根目录，如：项目资料）',
      });
      const nameIn = h('input', {
        class: 'input',
        value: entry.name || '',
        placeholder: en ? 'Filename' : '保存文件名',
      });
      ctx.openModal(
        en ? 'Save to Permanent Library' : '转存到长期资料库',
        h(
          'div',
          { class: 'list-stack' },
          h('div', { class: 'muted-note', style: { fontSize: '12.5px' }, text: en ? 'Copy this temporary file into your permanent Library so it will never expire after 24 hours.' : '将该临时文件复制到长期资料库中永久保存，不再受 24 小时清理限制。' }),
          h('label', { class: 'list-row-title', text: en ? 'Target Folder' : '目标文件夹' }),
          folderIn,
          h('label', { class: 'list-row-title', text: en ? 'Filename' : '文件名' }),
          nameIn,
          h(
            'div',
            { class: 'field-row', style: { justifyContent: 'flex-end', marginTop: '6px' } },
            h('button', { class: 'btn btn-sm', onClick: () => ctx.closeModal() }, en ? 'Cancel' : '取消'),
            h(
              'button',
              {
                class: 'btn btn-primary btn-sm',
                onClick: async (ev) => {
                  const btn = ev.currentTarget;
                  btn.disabled = true;
                  try {
                    await api.promoteTempToVault(entry.path, {
                      vaultFolder: folderIn.value.trim(),
                      newName: nameIn.value.trim(),
                    });
                    toast(en ? 'Saved to Permanent Library' : '已转存到长期资料库');
                    ctx.closeModal();
                    void loadFiles();
                  } catch (err) {
                    toast(describeApiError(err), true);
                  } finally {
                    btn.disabled = false;
                  }
                },
              },
              icon('check', 13),
              en ? 'Confirm' : '确认转存',
            ),
          ),
        ),
      );
    };

    const openRenameModal = (entry) => {
      const parentDir = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '';
      const nameIn = h('input', { class: 'input', value: entry.name });
      ctx.openModal(
        en ? 'Rename' : '重命名',
        h(
          'div',
          { class: 'list-stack' },
          nameIn,
          h(
            'div',
            { class: 'field-row', style: { justifyContent: 'flex-end' } },
            h('button', { class: 'btn btn-sm', onClick: () => ctx.closeModal() }, en ? 'Cancel' : '取消'),
            h(
              'button',
              {
                class: 'btn btn-primary btn-sm',
                onClick: async () => {
                  const nextName = nameIn.value.trim().replace(/[\\/]/g, '_');
                  if (!nextName || nextName === entry.name) return ctx.closeModal();
                  const nextPath = parentDir ? `${parentDir}/${nextName}` : nextName;
                  try {
                    await api.renameUserFile(entry.scope, entry.path, nextPath);
                    toast(t('saved'));
                    ctx.closeModal();
                    void loadFiles();
                  } catch (err) {
                    toast(describeApiError(err), true);
                  }
                },
              },
              icon('check', 13),
              t('save'),
            ),
          ),
        ),
      );
    };

    const openMkdirModal = () => {
      const nameIn = h('input', { class: 'input', placeholder: en ? 'New folder name' : '输入新建文件夹名称' });
      ctx.openModal(
        en ? 'New Folder' : '新建文件夹',
        h(
          'div',
          { class: 'list-stack' },
          nameIn,
          h(
            'div',
            { class: 'field-row', style: { justifyContent: 'flex-end' } },
            h('button', { class: 'btn btn-sm', onClick: () => ctx.closeModal() }, en ? 'Cancel' : '取消'),
            h(
              'button',
              {
                class: 'btn btn-primary btn-sm',
                onClick: async () => {
                  const fn = nameIn.value.trim().replace(/[\\/]/g, '_');
                  if (!fn) return toast(t('enterName'), true);
                  const full = currentPath ? `${currentPath}/${fn}` : fn;
                  try {
                    await api.mkdirFile(activeTab === 'temp' ? 'temp' : 'vault', full);
                    toast(t('saved'));
                    ctx.closeModal();
                    void loadFiles();
                  } catch (err) {
                    toast(describeApiError(err), true);
                  }
                },
              },
              icon('plus', 13),
              en ? 'Create' : '创建',
            ),
          ),
        ),
      );
    };

    const renderTabs = () => {
      tabsBar.textContent = '';
      const defs = [
        { id: 'vault', label: en ? 'Permanent Library' : '长期资料库' },
        { id: 'temp', label: en ? 'Temp Space (24h)' : '临时空间（24小时）' },
        { id: 'notes', label: en ? 'Quick Notes' : '速记笔记' },
      ];
      for (const d of defs) {
        tabsBar.append(
          h(
            'button',
            {
              type: 'button',
              class: `btn btn-sm ${activeTab === d.id ? 'btn-primary' : ''}`,
              onClick: () => {
                if (activeTab === d.id) return;
                activeTab = d.id;
                currentPath = '';
                searchQuery = '';
                syncTabVisibility();
              },
            },
            d.label,
          ),
        );
      }
    };

    const renderQuotaCard = (storage) => {
      quotaBox.textContent = '';
      if (!storage || activeTab === 'notes') return;
      const isTemp = activeTab === 'temp';
      const info = isTemp ? storage.temp : storage.vault;
      if (!info) return;
      const pct = info.quotaBytes > 0 ? Math.min(100, Math.round((info.usedBytes / info.quotaBytes) * 100)) : 0;
      const titleText = isTemp
        ? (en ? 'Temporary Workspace Space' : '临时工作空间配额')
        : (en ? 'Permanent Library Space' : '长期资料库空间配额');
      const subText = isTemp
        ? (info.mode === 'guest'
            ? (en ? 'Guest 100 MB total · View by time or session · Auto-cleaned after 24h · Assistant read & write' : '游客默认 100 MB · 支持按时间或按会话查看 · 24 小时后自动清理 · 助手可读写')
            : (en ? 'Account 500 MB total · View by time or session · Auto-cleaned after 24h · Assistant read & write' : '注册账号默认 500 MB · 支持按时间或按会话查看 · 24 小时后自动清理 · 助手可读写'))
        : (info.mode === 'guest'
            ? (en ? 'Guest 20 MB total · Persistent · Read-only for assistant · Private per account' : '游客默认 20 MB · 永久保存 · 助手仅参考不修改 · 按账号隔离')
            : (en ? 'Account 100 MB total · Persistent · Read-only for assistant · Private per account' : '注册账号默认 100 MB · 永久保存 · 助手仅参考不修改 · 按账号隔离'));

      quotaBox.append(
        h(
          'div',
          { class: 'card storage-quota-card' },
          h(
            'div',
            { class: 'quota-bar-head' },
            h('span', { style: { fontWeight: '600', color: 'var(--ink)' }, text: titleText }),
            h('span', { text: `${formatBytes(info.usedBytes)} / ${formatBytes(info.quotaBytes)} (${pct}%) · ${info.fileCount || 0} ${en ? 'files' : '个文件'}` }),
          ),
          h('div', { class: 'quota-bar-track' }, h('div', { class: `quota-bar-fill ${pct >= 90 ? 'warn' : ''}`, style: { width: `${pct}%` } })),
          h('div', { class: 'list-row-sub', style: { fontSize: '12px' }, text: subText }),
        ),
      );
    };

    const renderToolbar = (breadcrumbs = []) => {
      toolbarBox.textContent = '';
      if (activeTab === 'notes') return;
      const leftSlot = h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: '0' } });

      if (activeTab === 'temp') {
        leftSlot.append(
          h(
            'div',
            { class: 'fm-view-switch', role: 'tablist', 'aria-label': en ? 'View mode' : '显示方式' },
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                'aria-selected': tempViewMode === 'time' ? 'true' : 'false',
                class: `fm-view-switch-btn${tempViewMode === 'time' ? ' active' : ''}`,
                onClick: () => setTempViewMode('time'),
              },
              icon('scheduled', 13),
              en ? 'By Time' : '按时间',
            ),
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                'aria-selected': tempViewMode === 'session' ? 'true' : 'false',
                class: `fm-view-switch-btn${tempViewMode === 'session' ? ' active' : ''}`,
                onClick: () => setTempViewMode('session'),
              },
              icon('chat', 13),
              en ? 'By Session' : '按会话',
            ),
          ),
        );
      }

      if (activeTab === 'temp' && tempViewMode === 'time' && !searchQuery) {
        leftSlot.append(
          h('span', { class: 'list-row-sub', style: { fontSize: '12px' }, text: en ? 'Sorted newest first' : '按最新生成时间排序' }),
        );
      } else {
        const crumbRow = h('div', { class: 'fm-breadcrumbs' });
        const rootLabel = activeTab === 'temp'
          ? (en ? 'All Sessions' : '全部会话')
          : (en ? 'Library Root' : '全部文件');
        const crumbs = breadcrumbs.length ? breadcrumbs : [{ name: rootLabel, path: '' }];
        crumbs.forEach((c, idx) => {
          if (idx > 0) crumbRow.append(h('span', { class: 'fm-crumb-sep', text: '/' }));
          const label = idx === 0
            ? rootLabel
            : (activeTab === 'temp' && idx === 1 ? resolveSessionLabel(c.name) : c.name);
          crumbRow.append(
            h(
              'button',
              {
                type: 'button',
                class: `fm-crumb${idx === crumbs.length - 1 ? ' active' : ''}`,
                text: label,
                onClick: () => {
                  searchQuery = '';
                  currentPath = c.path || '';
                  void loadFiles();
                },
              },
            ),
          );
        });
        leftSlot.append(crumbRow);
      }

      const searchInput = h('input', {
        class: 'input',
        value: searchQuery,
        placeholder: en ? 'Search filename or content...' : '搜索文件名或内容…',
        style: { flex: '1', minWidth: '160px', height: '32px' },
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          searchQuery = searchInput.value.trim();
          void loadFiles();
        }
      });
      searchInput.addEventListener('input', () => {
        if (!searchInput.value.trim() && searchQuery) {
          searchQuery = '';
          void loadFiles();
        }
      });

      toolbarBox.append(
        h(
          'div',
          { class: 'fm-toolbar-top' },
          leftSlot,
          h(
            'div',
            { class: 'field-row', style: { gap: '6px', flexWrap: 'wrap' } },
            activeTab === 'vault'
              ? h('button', { class: 'btn btn-sm', onClick: openMkdirModal }, icon('plus', 13), en ? 'New Folder' : '新建文件夹')
              : null,
            h('button', { class: 'btn btn-primary btn-sm', onClick: () => fileInput.click() }, icon('paperclip', 13), en ? 'Upload' : '上传文件'),
          ),
        ),
        h(
          'div',
          { class: 'field-row', style: { marginTop: '8px' } },
          searchInput,
          h('button', { class: 'btn btn-sm', onClick: () => { searchQuery = searchInput.value.trim(); void loadFiles(); } }, icon('search', 13), en ? 'Search' : '搜索'),
        ),
      );
    };

    const buildFileRow = (entry, { showSessionMeta = false } = {}) => {
      const isDir = entry.kind === 'dir';
      const isTopSessionDir = isDir && activeTab === 'temp' && !currentPath && !searchQuery;
      let iconNode;
      if (isDir) {
        iconNode = h(
          'span',
          { class: 'fm-item-icon is-dir' },
          icon('folder', 15),
        );
      } else if (entry.isImage) {
        const thumbUrl = `/api/mirror/files/raw?scope=${encodeURIComponent(entry.scope)}&path=${encodeURIComponent(entry.path)}`;
        const thumbImg = h('img', {
          class: 'fm-item-thumb',
          src: thumbUrl,
          alt: entry.name,
          loading: 'lazy',
        });
        thumbImg.addEventListener('error', () => {
          thumbImg.replaceWith(h('span', { class: 'fm-item-icon is-file' }, icon('fileText', 15)));
        });
        iconNode = thumbImg;
      } else {
        iconNode = h('span', { class: 'fm-item-icon is-file' }, icon('fileText', 15));
      }

      let mainLabel = entry.name;
      let subLabel = '';
      if (isTopSessionDir) {
        mainLabel = resolveSessionLabel(entry.name);
        subLabel = en ? 'Session folder' : '会话文件夹';
      } else if (showSessionMeta && entry.scope === 'temp') {
        const parts = String(entry.path || '').split('/').filter(Boolean);
        const sessSlug = entry.conversationId || parts[0] || '';
        const sessName = resolveSessionLabel(sessSlug);
        const nestedSub = parts.length > 2 ? ` · ${parts.slice(1, -1).join('/')}` : '';
        subLabel = `${en ? 'From chat: ' : '来自会话：'}${sessName}${nestedSub}`;
      } else if (searchQuery && entry.path !== entry.name) {
        subLabel = entry.path;
      }

      const nameBtn = h(
        'button',
        {
          type: 'button',
          class: 'fm-name-btn',
          title: entry.path,
          onClick: () => {
            if (isDir) {
              searchQuery = '';
              currentPath = entry.path;
              void loadFiles();
            } else {
              void openFilePreviewModal(entry);
            }
          },
        },
        iconNode,
        h(
          'span',
          { class: 'fm-name-text' },
          h('span', { class: 'fm-name-main', text: mainLabel }),
          subLabel ? h('span', { class: 'fm-name-sub', text: subLabel }) : null,
          entry.snippet ? h('span', { class: 'fm-name-sub', text: entry.snippet }) : null,
        ),
      );

      const sizeCell = h(
        'div',
        { class: 'fm-cell-meta' },
        isDir
          ? h('span', { text: `${entry.childCount ?? 0} ${en ? 'items' : '项'}` })
          : h('span', { text: formatBytes(entry.size) }),
        !isDir && entry.scope === 'temp' && entry.remainingSec != null
          ? h('span', { class: 'tag warn fm-ttl-tag', text: formatTtl(entry.remainingSec) })
          : null,
      );

      const actionsCell = h(
        'div',
        { class: 'fm-row-actions' },
        !isDir && entry.scope === 'temp'
          ? h('button', { class: 'btn btn-sm btn-primary', onClick: () => openPromoteModal(entry) }, en ? 'Save to Library' : '转存长期库')
          : null,
        !isDir
          ? h('button', { class: 'btn btn-sm', title: t('download'), onClick: () => void api.downloadUserFile(entry.scope, entry.path).catch((e) => toast(describeApiError(e), true)) }, icon('download', 13))
          : null,
        entry.scope === 'vault'
          ? h('button', { class: 'btn btn-sm', onClick: () => openRenameModal(entry) }, en ? 'Rename' : '重命名')
          : null,
        h(
          'button',
          {
            class: 'btn btn-sm btn-danger',
            title: en ? 'Delete' : '删除',
            onClick: async () => {
              const msg = isDir
                ? (en ? `Delete folder "${mainLabel}" and all files inside?` : `确定删除文件夹「${mainLabel}」及其内部所有文件吗？`)
                : (en ? `Delete "${entry.name}"?` : `确定删除文件「${entry.name}」吗？`);
              if (!window.confirm(msg)) return;
              try {
                await api.deleteUserFile(entry.scope, entry.path);
                toast(t('deleted'));
                void loadFiles();
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          icon('trash', 13),
        ),
      );

      return h(
        'div',
        { class: 'fm-row' },
        nameBtn,
        sizeCell,
        h('span', { class: 'fm-cell-time', text: formatTime(entry.updatedAt) }),
        actionsCell,
      );
    };

    const makeTableHead = () => h(
      'div',
      { class: 'fm-table-head' },
      h('span', { text: en ? 'Name' : '名称' }),
      h('span', { text: activeTab === 'temp' ? (en ? 'Size / TTL' : '大小 / 有效期') : (en ? 'Size' : '大小') }),
      h('span', { text: en ? 'Modified' : '修改时间' }),
      h('span', { style: { textAlign: 'right' }, text: en ? 'Actions' : '操作' }),
    );

    const renderTempByTime = (entries) => {
      explorerBox.textContent = '';
      const filesOnly = (Array.isArray(entries) ? entries : [])
        .filter((e) => e && e.kind !== 'dir')
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));

      if (!filesOnly.length) {
        explorerBox.append(
          emptyState(
            'library',
            en ? 'No temporary files yet' : '临时工作空间为空',
            en
              ? 'Files generated by MioAgent, downloaded images, or chat uploads appear here by time and auto-expire after 24 hours.'
              : '助手生成的文件、下载的图片或对话上传的临时文件会按时间显示在这里，保留 24 小时后自动清理。',
          ),
        );
        return;
      }

      const bucketOrder = ['recent', 'today', 'yesterday', 'older'];
      const bucketMap = new Map();
      for (const entry of filesOnly) {
        const b = formatTimeBucket(entry.updatedAt);
        if (!bucketMap.has(b.key)) bucketMap.set(b.key, { label: b.label, items: [] });
        bucketMap.get(b.key).items.push(entry);
      }

      const stack = h('div', { class: 'fm-time-stack' });
      for (const bk of bucketOrder) {
        const group = bucketMap.get(bk);
        if (!group || !group.items.length) continue;
        const table = h('div', { class: 'fm-table' }, makeTableHead());
        for (const entry of group.items) {
          table.append(buildFileRow(entry, { showSessionMeta: true }));
        }
        stack.append(
          h(
            'div',
            { class: 'fm-time-group' },
            h(
              'div',
              { class: 'fm-time-group-head' },
              h('span', { text: group.label }),
              h('span', { class: 'fm-time-count', text: `${group.items.length} ${en ? (group.items.length === 1 ? 'file' : 'files') : '个文件'}` }),
            ),
            table,
          ),
        );
      }
      explorerBox.append(stack);
    };

    const renderEntries = (entries) => {
      explorerBox.textContent = '';
      if (!entries.length) {
        const emptyTitle = searchQuery
          ? (en ? 'No matching files' : '未找到匹配文件')
          : activeTab === 'temp'
            ? (en ? 'No temporary files yet' : '临时工作空间为空')
            : (en ? 'This folder is empty' : '当前目录暂无文件');
        const emptyDesc = searchQuery
          ? (en ? 'Try a different keyword or clear search.' : '换个关键词试试，或清空搜索词。')
          : activeTab === 'temp'
            ? (en ? 'Intermediate files created by MioAgent or uploaded in chats appear here by session and auto-expire after 24 hours.' : '助手运行脚本、抓取资料或在对话中上传的临时文件会按会话目录显示在这里，保留 24 小时后自动清理。')
            : (en ? 'Drop files here, click "Upload", or create a folder to organize your long-term files.' : '可将文件拖拽到此处、点击「上传文件」或「新建文件夹」管理你的长期资料。');
        explorerBox.append(emptyState('library', emptyTitle, emptyDesc));
        return;
      }

      const table = h('div', { class: activeTab === 'vault' ? 'fm-table is-vault' : 'fm-table' }, makeTableHead());
      for (const entry of entries) {
        table.append(buildFileRow(entry, { showSessionMeta: Boolean(searchQuery && activeTab === 'temp') }));
      }
      explorerBox.append(table);
    };

    // Drag & drop upload support onto explorer (isolated so it never bubbles to chat window drop)
    explorerBox.addEventListener('dragenter', (ev) => {
      if (activeTab === 'notes') return;
      ev.preventDefault();
      ev.stopPropagation();
      explorerBox.classList.add('fm-drop-active');
    });
    explorerBox.addEventListener('dragover', (ev) => {
      if (activeTab === 'notes') return;
      ev.preventDefault();
      ev.stopPropagation();
      explorerBox.classList.add('fm-drop-active');
    });
    explorerBox.addEventListener('dragleave', (ev) => {
      ev.stopPropagation();
      explorerBox.classList.remove('fm-drop-active');
    });
    explorerBox.addEventListener('drop', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      explorerBox.classList.remove('fm-drop-active');
      if (activeTab !== 'notes' && ev.dataTransfer?.files?.length) {
        void doUploadFiles(ev.dataTransfer.files);
      }
    });

    const loadFiles = async () => {
      if (activeTab === 'notes') return;
      quotaBox.textContent = '';
      explorerBox.textContent = '';
      explorerBox.append(skeletonList(2));
      try {
        if (searchQuery) {
          const res = await api.searchUserFiles(searchQuery, { scope: activeTab, searchContent: true, limit: 40 });
          if (lastStorage) renderQuotaCard(lastStorage);
          renderToolbar([]);
          renderEntries(Array.isArray(res?.hits) ? res.hits : []);
          return;
        }
        if (activeTab === 'temp' && tempViewMode === 'time') {
          const res = await api.listFiles({ scope: 'temp', path: '', recursive: true });
          lastStorage = res?.storage || lastStorage;
          renderQuotaCard(lastStorage);
          renderToolbar([]);
          renderTempByTime(Array.isArray(res?.entries) ? res.entries : []);
          return;
        }
        const res = await api.listFiles({ scope: activeTab, path: currentPath });
        lastStorage = res?.storage || lastStorage;
        renderQuotaCard(lastStorage);
        renderToolbar(Array.isArray(res?.breadcrumbs) ? res.breadcrumbs : []);
        renderEntries(Array.isArray(res?.entries) ? res.entries : []);
      } catch (err) {
        explorerBox.textContent = '';
        explorerBox.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };

    // Quick Notes tab — redesigned as warm-editorial cards with modal view/edit/delete
    const noteGridEl = h('div', { class: 'connector-grid note-card-grid' });
    const openNoteModal = (existing = null) => {
      const isEdit = Boolean(existing && existing.id);
      const titleIn = h('input', {
        class: 'input',
        placeholder: t('libraryItemTitle'),
        value: existing?.title || existing?.name || '',
      });
      const contentIn = h('textarea', {
        class: 'textarea',
        rows: '8',
        placeholder: t('libraryItemContent'),
        value: existing?.content || existing?.summary || '',
      });
      ctx.openModal(
        isEdit ? (en ? 'Edit Note' : '编辑速记笔记') : (en ? 'New Note' : '新建速记笔记'),
        h(
          'div',
          { class: 'list-stack' },
          h('div', { class: 'list-row-sub', text: en ? 'Title' : '标题' }),
          titleIn,
          h('div', { class: 'list-row-sub', text: en ? 'Content' : '内容' }),
          contentIn,
          h(
            'div',
            { class: 'field-row', style: { justifyContent: isEdit ? 'space-between' : 'flex-end', marginTop: '6px' } },
            isEdit
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-danger',
                    onClick: async () => {
                      try {
                        await api.removeLibrary(existing.id);
                        ctx.closeModal();
                        toast(t('deleted'));
                        void loadNotes();
                      } catch (err) {
                        toast(describeApiError(err), true);
                      }
                    },
                  },
                  icon('trash', 13),
                  en ? 'Delete' : '删除',
                )
              : null,
            h(
              'div',
              { class: 'field-row' },
              h('button', { type: 'button', class: 'btn', onClick: () => ctx.closeModal() }, en ? 'Cancel' : '取消'),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-primary',
                  onClick: async (ev) => {
                    const btn = ev.currentTarget;
                    const title = titleIn.value.trim();
                    const content = contentIn.value.trim();
                    if (!title) return toast(t('enterName'), true);
                    btn.disabled = true;
                    const origTxt = btn.textContent;
                    btn.textContent = en ? 'Saving…' : '保存中…';
                    try {
                      if (isEdit) await api.updateLibrary(existing.id, { title, content, kind: 'note' });
                      else await api.addLibrary({ title, content, kind: 'note' });
                      ctx.closeModal();
                      toast(t('saved'));
                      void loadNotes();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    } finally {
                      btn.disabled = false;
                      btn.textContent = origTxt;
                    }
                  },
                },
                icon('check', 13),
                t('save'),
              ),
            ),
          ),
        ),
      );
    };

    const loadNotes = async () => {
      try {
        const res = await api.listLibrary();
        const items = Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
        noteGridEl.textContent = '';
        if (!items.length) {
          noteGridEl.style.display = 'block';
          noteGridEl.append(emptyState('library', t('noLibrary'), t('noLibraryDesc')));
          return;
        }
        noteGridEl.style.display = '';
        for (const it of items) {
          const title = it.title || it.name || it.id;
          const bodyText = it.content || it.url || it.summary || '';
          const ts = it.updatedAt || it.createdAt;
          noteGridEl.append(
            h(
              'div',
              { class: 'note-card', onClick: () => openNoteModal(it) },
              h(
                'div',
                { class: 'note-card-head' },
                h('div', { class: 'list-row-title note-card-title', text: title }),
                ts ? h('span', { class: 'list-row-sub note-card-time', text: formatTime(ts) }) : null,
              ),
              h('div', { class: 'note-card-excerpt', text: bodyText || (en ? '(No content)' : '（无正文）') }),
              h(
                'div',
                { class: 'note-card-foot' },
                h('span', { class: 'list-row-sub', text: en ? 'Click to view or edit' : '点击查看或编辑' }),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-sm btn-danger',
                    title: en ? 'Delete note' : '删除笔记',
                    onClick: async (ev) => {
                      ev.stopPropagation();
                      if (!window.confirm(en ? 'Delete this quick note?' : '确定要删除这条速记笔记吗？')) return;
                      try {
                        await api.removeLibrary(it.id);
                        void loadNotes();
                        toast(t('deleted'));
                      } catch (err) {
                        toast(describeApiError(err), true);
                      }
                    },
                  },
                  icon('trash', 13),
                ),
              ),
            ),
          );
        }
      } catch (err) {
        noteGridEl.style.display = 'block';
        noteGridEl.textContent = '';
        noteGridEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };

    notesWrap.append(
      h(
        'div',
        { class: 'card note-toolbar-card' },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
          h('span', { class: 'list-row-sub', text: en ? 'Save short snippets, links, and ideas as quick cards.' : '用卡片记录随手灵感、摘要与常用片段，点击卡片可编辑。' }),
          h('button', { type: 'button', class: 'btn btn-primary btn-sm', onClick: () => openNoteModal(null) }, icon('plus', 13), en ? 'New Note' : '新建笔记'),
        ),
      ),
      noteGridEl,
    );

    const syncTabVisibility = () => {
      renderTabs();
      const isNotes = activeTab === 'notes';
      quotaBox.style.display = isNotes ? 'none' : '';
      toolbarBox.style.display = isNotes ? 'none' : '';
      if (isNotes) uploadProgressBox.style.display = 'none';
      explorerBox.style.display = isNotes ? 'none' : '';
      notesWrap.style.display = isNotes ? '' : 'none';
      if (isNotes) void loadNotes();
      else void loadFiles();
    };

    syncTabVisibility();

    return pageFrame(
      t('navLibrary'),
      en ? 'Manage your permanent files (Vault) and 24-hour conversation workspace (Temp). Privately stored per account for your assistant to reference safely.' : '管理你的长期资料库与 24 小时临时工作空间，按账号独立保存，供助手在对话中安全读取与创作。',
      [
        h('button', { class: 'btn btn-sm', onClick: () => (activeTab === 'notes' ? void loadNotes() : void loadFiles()) }, icon('refresh', 13), t('refresh')),
      ],
      fileInput,
      tabsBar,
      quotaBox,
      toolbarBox,
      uploadProgressBox,
      explorerBox,
      notesWrap,
    );
  }

  if (view === 'goals') {
    const en = state.lang === 'en';
    const HIDE_KEY = 'mio.goals.hidden.v1';
    let goalsHidden = false;
    try {
      goalsHidden = localStorage.getItem(HIDE_KEY) === '1';
    } catch { /* ignore */ }
    const expandedGoals = new Set();
    const listEl = h('div', { class: 'list-stack' }, skeletonList(3));
    const hiddenBannerEl = h('div', {
      class: 'card muted-note',
      style: { display: 'none', fontSize: '13px', textAlign: 'center', padding: '18px' },
      text: en
        ? 'Goals are hidden · Click "Show Goals" in the top-right to restore.'
        : '目标列表已隐藏 · 点击右上角「显示目标」可随时恢复',
    });
    const goalIn = h('input', { class: 'input', placeholder: t('goalPlaceholder'), style: { flex: '1' } });
    const hideBtn = h('button', { class: 'btn btn-sm' });
    const syncHideUi = () => {
      hideBtn.textContent = goalsHidden
        ? (en ? 'Show Goals' : '显示目标')
        : (en ? 'Hide Goals' : '一键隐藏');
      listEl.style.display = goalsHidden ? 'none' : '';
      hiddenBannerEl.style.display = goalsHidden ? '' : 'none';
    };
    hideBtn.addEventListener('click', () => {
      goalsHidden = !goalsHidden;
      try {
        localStorage.setItem(HIDE_KEY, goalsHidden ? '1' : '0');
      } catch { /* ignore */ }
      syncHideUi();
    });
    syncHideUi();

    const load = async () => {
      try {
        const res = await api.listGoals();
        const items = Array.isArray(res?.goals) ? res.goals : Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
        listEl.textContent = '';
        if (!items.length) {
          listEl.append(emptyState('goals', t('noGoals'), t('noGoalsDesc')));
          return;
        }
        for (const g of items) {
          const subtasks = Array.isArray(g.subtasks) ? g.subtasks : [];
          const milestones = Array.isArray(g.milestones) ? g.milestones : [];
          const doneSubs = subtasks.filter((s) => s.done).length;
          const pct = subtasks.length ? Math.round((doneSubs / subtasks.length) * 100) : (g.status === 'done' || g.completed ? 100 : 0);
          const done = g.status === 'done' || g.completed === true || (subtasks.length > 0 && doneSubs === subtasks.length);
          const isExpanded = expandedGoals.has(g.id);

          const subIn = h('input', {
            class: 'input',
            placeholder: en ? 'Add subtask or milestone...' : '添加子任务或里程碑…',
            style: { flex: '1', height: '30px', fontSize: '12.5px' },
          });

          const submitSubtask = async () => {
            const title = subIn.value.trim();
            if (!title) return;
            const nextSubs = [...subtasks, { id: `sub-${Date.now()}`, title, done: false }];
            try {
              await api.updateGoal(g.id, { subtasks: nextSubs });
              await load();
            } catch (err) {
              toast(describeApiError(err), true);
            }
          };
          subIn.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' && !ev.isComposing) {
              ev.preventDefault();
              void submitSubtask();
            }
          });

          const accordionBody = isExpanded
            ? h(
                'div',
                { class: 'goal-accordion' },
                ...subtasks.map((st, idx) =>
                  h(
                    'label',
                    { class: 'goal-subtask-row' },
                    h('input', {
                      type: 'checkbox',
                      checked: Boolean(st.done),
                      onChange: async (ev) => {
                        const nextSubs = subtasks.map((x, i) => (i === idx ? { ...x, done: ev.target.checked } : x));
                        try {
                          await api.updateGoal(g.id, { subtasks: nextSubs });
                          await load();
                        } catch (err) {
                          toast(describeApiError(err), true);
                        }
                      },
                    }),
                    h('span', { style: st.done ? { textDecoration: 'line-through', opacity: '0.6' } : {}, text: humanizeStepTitle(st.title, state.lang) }),
                  ),
                ),
                ...milestones.map((ms) =>
                  h('div', { class: 'list-row-sub', text: `• ${ms.title}${ms.notes ? ` — ${ms.notes}` : ''}` }),
                ),
                h(
                  'div',
                  { class: 'field-row', style: { marginTop: '4px' } },
                  subIn,
                  h(
                    'button',
                    {
                      class: 'btn btn-sm',
                      onClick: () => void submitSubtask(),
                    },
                    en ? '+ Subtask' : '+ 子任务',
                  ),
                ),
              )
            : null;

          listEl.append(
            h(
              'div',
              { class: 'card', style: { padding: '12px 14px' } },
              h(
                'div',
                { class: 'list-row', style: { padding: 0, border: 'none', background: 'transparent' } },
                h(
                  'button',
                  {
                    class: 'btn btn-sm',
                    onClick: async () => {
                      try {
                        await api.updateGoal(g.id, { status: done ? 'active' : 'done', completed: !done });
                        await load();
                      } catch (err) {
                        toast(describeApiError(err), true);
                      }
                    },
                  },
                  icon('check', 13),
                ),
                h(
                  'div',
                  { class: 'list-row-main' },
                  h('div', { class: 'list-row-title', style: done ? { textDecoration: 'line-through', opacity: '0.6' } : {}, text: g.title || g.text || g.id }),
                  h('div', {
                    class: 'list-row-sub',
                    text: subtasks.length
                      ? `${doneSubs}/${subtasks.length} (${pct}%)${g.notes ? ` · ${g.notes}` : ''}`
                      : (g.notes || `${pct}%`),
                  }),
                  h('div', { class: 'goal-progress-bar' }, h('div', { class: 'goal-progress-fill', style: { width: `${pct}%` } })),
                ),
                h('span', { class: `tag ${done ? 'ok' : ''}`, text: done ? t('done') : `${pct}%` }),
                h(
                  'button',
                  {
                    class: 'btn btn-sm',
                    title: en ? 'Edit goal title' : '编辑目标标题',
                    onClick: () => {
                      const editIn = h('input', { class: 'input', value: g.title || g.text || '' });
                      ctx.openModal(
                        en ? 'Edit Goal' : '编辑目标',
                        h(
                          'div',
                          { class: 'list-stack' },
                          editIn,
                          h(
                            'div',
                            { class: 'field-row', style: { justifyContent: 'flex-end' } },
                            h('button', { class: 'btn btn-sm', onClick: () => ctx.closeModal() }, en ? 'Cancel' : '取消'),
                            h(
                              'button',
                              {
                                class: 'btn btn-primary btn-sm',
                                onClick: async (ev) => {
                                  const nextTitle = editIn.value.trim();
                                  if (!nextTitle) return toast(t('enterRequired'), true);
                                  const btn = ev.currentTarget;
                                  btn.disabled = true;
                                  try {
                                    await api.updateGoal(g.id, { title: nextTitle });
                                    toast(t('saved'));
                                    ctx.closeModal();
                                    await load();
                                  } catch (err) {
                                    toast(describeApiError(err), true);
                                  } finally {
                                    btn.disabled = false;
                                  }
                                },
                              },
                              t('save'),
                            ),
                          ),
                        ),
                      );
                    },
                  },
                  en ? 'Edit' : '编辑',
                ),
                h(
                  'button',
                  {
                    class: 'btn btn-sm',
                    title: en ? 'Expand subtasks & milestones' : '展开子任务与里程碑',
                    onClick: () => {
                      if (expandedGoals.has(g.id)) expandedGoals.delete(g.id);
                      else expandedGoals.add(g.id);
                      void load();
                    },
                  },
                  isExpanded ? (en ? 'Collapse' : '收起') : (en ? 'Milestones' : '子任务'),
                ),
                h(
                  'button',
                  {
                    class: 'btn btn-sm',
                    title: en ? 'Start linked chat session' : '发起关联会话',
                    onClick: () => {
                      if (ctx.startGoalSession) ctx.startGoalSession(g.title || g.id);
                    },
                  },
                  icon('chat', 13),
                ),
                h(
                  'button',
                  {
                    class: 'btn btn-sm btn-danger',
                    onClick: async () => {
                      try {
                        await api.removeGoal(g.id);
                        await load();
                        toast(t('deleted'));
                      } catch (err) {
                        toast(describeApiError(err), true);
                      }
                    },
                  },
                  icon('trash', 13),
                ),
              ),
              accordionBody,
            ),
          );
        }
      } catch (err) {
        listEl.textContent = '';
        listEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navGoals'),
      t('goalsDesc'),
      [
        hideBtn,
        h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      ],
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          goalIn,
          h(
            'button',
            {
              class: 'btn btn-primary',
              onClick: async (e) => {
                const btn = e.currentTarget;
                const title = goalIn.value.trim();
                if (!title) return toast(t('enterRequired'), true);
                btn.disabled = true;
                try {
                  await api.addGoal({ title });
                  goalIn.value = '';
                  await load();
                  toast(t('saved'));
                } catch (err) {
                  toast(describeApiError(err), true);
                } finally {
                  btn.disabled = false;
                }
              },
            },
            icon('plus', 14),
            t('add'),
          ),
        ),
      ),
      hiddenBannerEl,
      listEl,
    );
  }

  if (view === 'inbox') {
    const en = state.lang === 'en';
    let activeCat = 'pending';
    const tabsEl = h('div', { class: 'inbox-tabs' });
    const listEl = h('div', { class: 'list-stack' }, skeletonList(3));
    let cachedItems = [];
    let cachedApprovals = [];

    const renderTabs = () => {
      tabsEl.textContent = '';
      const defs = [
        { id: 'pending', label: en ? 'Pending' : '待处理' },
        { id: 'results', label: en ? 'Task Results' : '任务结果' },
        { id: 'system', label: en ? 'System & Quota' : '系统与额度' },
      ];
      for (const d of defs) {
        tabsEl.append(
          h(
            'button',
            {
              class: `btn btn-sm ${activeCat === d.id ? 'btn-primary' : ''}`,
              onClick: () => {
                activeCat = d.id;
                renderTabs();
                renderList();
              },
            },
            d.label,
          ),
        );
      }
    };

    const renderList = () => {
      listEl.textContent = '';
      if (activeCat === 'pending') {
        const pendingApprovals = cachedApprovals.filter((a) => a.status === 'pending');
        for (const ap of pendingApprovals) {
          listEl.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                {
                  class: 'list-row-main',
                  style: { cursor: 'pointer' },
                  onClick: () => {
                    if (ctx.jumpToApproval) ctx.jumpToApproval(ap.sessionId, ap.id);
                  },
                },
                h('div', { class: 'list-row-title', text: ap.title || (en ? 'Cross-session Approval' : '跨会话读取授权') }),
                h('div', { class: 'list-row-sub', text: `${ap.summary || ''}${ap.createdAt ? ` · ${formatTime(ap.createdAt)}` : ''}` }),
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: () => {
                    if (ctx.jumpToApproval) ctx.jumpToApproval(ap.sessionId, ap.id);
                  },
                },
                en ? 'Go to Chat' : '前往定位',
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm btn-primary',
                  onClick: async () => {
                    try {
                      await api.resolveApproval(ap.id, 'approved');
                      toast(en ? 'Approved' : '已批准');
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                t('approve'),
              ),
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: async () => {
                    try {
                      await api.resolveApproval(ap.id, 'rejected');
                      toast(en ? 'Rejected' : '已拒绝');
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                t('deny'),
              ),
            ),
          );
        }
        const pendingNotes = cachedItems.filter((n) => !n.read && (n.category === 'pending' || /approval|审批|待处理/i.test(String(n.title || n.kind || ''))));
        for (const n of pendingNotes) {
          listEl.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                { class: 'list-row-main' },
                h('div', { class: 'list-row-title', text: n.title || n.subject || t('notification') }),
                h('div', { class: 'list-row-sub', text: `${n.body || n.message || ''}${n.createdAt ? ` · ${formatTime(n.createdAt)}` : ''}` }),
              ),
              h('button', { class: 'btn btn-sm', onClick: async () => { await api.markInboxRead(n.id); void load(); } }, t('markRead')),
            ),
          );
        }
        if (!pendingApprovals.length && !pendingNotes.length) {
          listEl.append(emptyState('inbox', en ? 'No pending items' : '暂无待处理项', en ? 'Approvals and confirmations will appear here.' : '需要你确认的审批或跨会话授权会显示在这里。'));
        }
        return;
      }

      const filtered = cachedItems.filter((n) => {
        const isSys = n.category === 'system' || /quota|额度|system|系统|rate/i.test(String(n.kind || n.title || ''));
        return activeCat === 'system' ? isSys : !isSys;
      });
      if (!filtered.length) {
        listEl.append(emptyState('inbox', t('noInbox'), t('noInboxDesc')));
        return;
      }
        for (const n of filtered) {
          const targetSessionId = n.sessionId || n.conversationId || '';
          const isSched = /sched|定时|排程/i.test(String(n.kind || n.title || ''));
          listEl.append(
            h(
              'div',
              { class: 'list-row' },
              h(
                'div',
                {
                  class: 'list-row-main',
                  style: { cursor: 'pointer' },
                  onClick: () => {
                    if (targetSessionId && ctx.openChat) ctx.openChat(targetSessionId);
                    else if (isSched && ctx.setView) ctx.setView('scheduled');
                    else if (ctx.openChat) ctx.openChat();
                  },
                },
                h('div', { class: 'list-row-title', text: n.title || n.subject || t('notification') }),
                h('div', { class: 'list-row-sub', text: `${n.body || n.message || ''}${n.createdAt ? ` · ${formatTime(n.createdAt)}` : ''}` }),
              ),
            n.read
              ? h('span', { class: 'tag', text: t('read') })
              : h(
                  'button',
                  {
                    class: 'btn btn-sm',
                    onClick: async () => {
                      try {
                        await api.markInboxRead(n.id);
                        await load();
                      } catch (err) {
                        toast(describeApiError(err), true);
                      }
                    },
                  },
                  t('markRead'),
                ),
            h(
              'button',
              {
                class: 'btn btn-sm btn-danger',
                onClick: async () => {
                  try {
                    await api.removeInboxItem(n.id);
                    void load();
                  } catch (err) {
                    toast(describeApiError(err), true);
                  }
                },
              },
              icon('trash', 13),
            ),
          ),
        );
      }
    };

    const load = async () => {
      try {
        const [res, aprRes] = await Promise.allSettled([api.listInbox(), api.listApprovals()]);
        const val = res.status === 'fulfilled' ? res.value : {};
        cachedItems = Array.isArray(val?.items) ? val.items : Array.isArray(val?.notifications) ? val.notifications : Array.isArray(val) ? val : [];
        const aprVal = aprRes.status === 'fulfilled' ? aprRes.value : {};
        cachedApprovals = Array.isArray(aprVal?.approvals) ? aprVal.approvals : [];
        const pendingCnt = cachedApprovals.filter((a) => a.status === 'pending').length;
        state.unreadInbox = cachedItems.filter((n) => !n.read).length + pendingCnt;
        if (ctx.renderSidebar) ctx.renderSidebar();
        renderTabs();
        renderList();
      } catch (err) {
        listEl.textContent = '';
        listEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    renderTabs();
    void load();

    return pageFrame(
      t('navInbox'),
      t('inboxDesc'),
      [
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: async () => {
              try {
                await api.markAllInboxRead();
                await load();
                toast(t('allMarkedRead'));
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          icon('check', 13),
          t('markAllRead'),
        ),
        h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      ],
      tabsEl,
      listEl,
    );
  }

  if (view === 'usage') {
    const en = state.lang === 'en';
    const body = h('div', { class: 'list-stack' }, skeletonList(3));
    const load = async () => {
      try {
        const [usageRes, quotaRes] = await Promise.allSettled([
          api.getUsage(14),
          fetch('/api/mirror/quota', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({})),
        ]);
        const u = usageRes.status === 'fulfilled' ? usageRes.value || {} : {};
        const q = (quotaRes.status === 'fulfilled' && quotaRes.value?.quota) || state.quota || {};
        if (quotaRes.status === 'fulfilled' && quotaRes.value?.quota) {
          state.quota = quotaRes.value.quota;
        }
        const totals = u.totals || u.summary || u;
        const fallbackUsed = typeof q.remainingPercent === 'number' ? Math.max(0, Math.min(100, 100 - q.remainingPercent)) : 0;
        const dailyUsed = typeof q.dailyUsedPercent === 'number' ? Math.max(0, Math.min(100, q.dailyUsedPercent)) : fallbackUsed;
        const dailyRem = 100 - dailyUsed;
        const remPct = dailyRem;

        body.textContent = '';
        body.append(
          h(
            'div',
            { class: 'kpi-grid' },
            h(
              'div',
              { class: 'kpi-card' },
              h('div', { class: 'kpi-label', text: en ? 'Used Today' : '今日已用额度' }),
              h('div', { class: 'kpi-value', text: `${dailyUsed}%` }),
            ),
            h(
              'div',
              { class: 'kpi-card' },
              h('div', { class: 'kpi-label', text: en ? 'Remaining Today' : '今日剩余额度' }),
              h('div', { class: 'kpi-value', text: `${remPct}%` }),
            ),
          ),
          h(
            'div',
            { class: 'card', style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
            h(
              'div',
              { class: 'quota-bar-row' },
              h(
                'div',
                { class: 'quota-bar-head' },
                h('span', { text: en ? 'Daily Allowance' : '每日使用额度' }),
                h('span', { text: `${en ? `${dailyUsed}% used · ${dailyRem}% left` : `已用 ${dailyUsed}% · 剩余 ${dailyRem}%`}` }),
              ),
              h(
                'div',
                { class: 'quota-bar-track' },
                h('div', { class: `quota-bar-fill ${dailyUsed >= 90 ? 'warn' : ''}`, style: { width: `${dailyUsed}%` } }),
              ),
            ),
            h('div', {
              class: 'muted-note',
              style: { fontSize: '12px' },
              text: en
                ? 'Daily allowance resets automatically each day. Sign in for a higher daily allowance.'
                : '每日额度将在次日自动重置；登录账号可获得更高每日额度。',
            }),
          ),
        );

        const daily = Array.isArray(u.daily) ? u.daily : Array.isArray(u.days) ? u.days : [];
        if (daily.length) {
          body.append(buildUsageChart(daily, en));
        } else {
          body.append(emptyState('usage', en ? 'No daily usage yet' : '暂无每日用量记录', en ? 'Start a conversation to see your 14-day usage trend.' : '开始对话后，这里将展示近 14 天的用量趋势图。'));
        }
      } catch (err) {
        body.textContent = '';
        body.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navUsage'),
      t('usageDesc'),
      h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      body,
    );
  }

  if (view === 'identity') {
    const en = state.lang === 'en';
    const gridEl = h('div', { class: 'persona-card-grid' }, skeletonList(3));
    let personasList = [];
    let activeId = state.activePersonaId || 'default';

    const openPersonaModal = (persona, isNew = false) => {
      const nameIn = h('input', {
        class: 'input',
        value: isNew ? '' : (persona?.name || ''),
        placeholder: en ? 'Persona name (e.g. Strict Reviewer)' : '人格名称（如：严谨代码评审）',
      });
      const mdArea = h('textarea', {
        class: 'textarea',
        style: { minHeight: '220px', fontFamily: 'var(--font-mono)' },
        value: isNew ? '' : (persona?.markdown || persona?.soul || ''),
        placeholder: t('soulPlaceholder'),
      });
      const isDefault = !isNew && persona?.id === 'default';
      const isActive = !isNew && persona?.id === activeId;
      const activateChk = isNew ? h('input', { type: 'checkbox', checked: true }) : null;

      ctx.openModal(
        isNew ? (en ? 'New Persona' : '新增人格卡片') : (persona?.name || t('navIdentity')),
        h(
          'div',
          { class: 'list-stack' },
          h('label', { class: 'list-row-title', text: t('assistantName') }),
          nameIn,
          h('label', { class: 'list-row-title', text: t('soulLabel') }),
          mdArea,
          isNew
            ? h(
                'label',
                { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' } },
                activateChk,
                h('span', { text: en ? 'Save and activate immediately' : '保存并立即启用' }),
              )
            : null,
          h(
            'div',
            { class: 'field-row', style: { flexWrap: 'wrap', justifyContent: 'space-between', marginTop: '6px' } },
            h(
              'div',
              { class: 'field-row', style: { flexWrap: 'wrap' } },
              !isNew
                ? h(
                    'button',
                    {
                      class: `btn btn-sm ${isActive ? 'btn-primary' : ''}`,
                      disabled: isActive,
                      onClick: async () => {
                        try {
                          const r = await api.setActivePersona(persona.id);
                          activeId = r?.activePersonaId || persona.id;
                          state.activePersonaId = activeId;
                          toast(en ? 'Active persona updated' : '已设为当前启用人格');
                          ctx.closeModal();
                          void load();
                        } catch (err) {
                          toast(describeApiError(err), true);
                        }
                      },
                    },
                    isActive ? (en ? 'Active' : '当前已启用') : (en ? 'Set Active' : '设为当前启用'),
                  )
                : null,
              !isNew
                ? h(
                    'button',
                    {
                      class: 'btn btn-sm',
                      onClick: () => {
                        const md = `# ${nameIn.value.trim() || 'MioAgent'}\n\n${mdArea.value}\n`;
                        const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
                        const a = document.createElement('a');
                        a.href = URL.createObjectURL(blob);
                        a.download = `${(nameIn.value.trim() || 'soul').replace(/\s+/g, '_')}.md`;
                        a.click();
                        URL.revokeObjectURL(a.href);
                      },
                    },
                    t('exportIdentity'),
                  )
                : null,
              isDefault
                ? h(
                    'button',
                    {
                      class: 'btn btn-sm',
                      onClick: async () => {
                        try {
                          const res = await api.resetIdentity();
                          const doc = res?.identity || {};
                          await api.updatePersona('default', {
                            name: doc.displayName || 'MioAgent',
                            markdown: doc.soul || '',
                          });
                          toast(t('resetDone'));
                          ctx.closeModal();
                          void load();
                        } catch (err) {
                          toast(describeApiError(err), true);
                        }
                      },
                    },
                    icon('refresh', 13),
                    t('resetDefault'),
                  )
                : null,
              !isNew && !isDefault
                ? h(
                    'button',
                    {
                      class: 'btn btn-sm btn-danger',
                      onClick: async () => {
                        try {
                          const r = await api.deletePersona(persona.id);
                          if (Array.isArray(r?.personas)) {
                            personasList = r.personas;
                            state.personas = personasList;
                          }
                          if (r?.activePersonaId) {
                            activeId = r.activePersonaId;
                            state.activePersonaId = activeId;
                          }
                          renderGrid();
                          toast(t('deleted'));
                          ctx.closeModal();
                          void load();
                        } catch (err) {
                          toast(describeApiError(err), true);
                        }
                      },
                    },
                    icon('trash', 13),
                    en ? 'Delete' : '删除',
                  )
                : null,
            ),
            h(
              'button',
              {
                class: 'btn btn-primary btn-sm',
                onClick: async () => {
                  const nm = nameIn.value.trim();
                  if (!nm) return toast(t('enterRequired'), true);
                  try {
                    const r = isNew
                      ? await api.createPersona({ name: nm, markdown: mdArea.value, activate: Boolean(activateChk?.checked) })
                      : await api.updatePersona(persona.id, { name: nm, markdown: mdArea.value });
                    if (Array.isArray(r?.personas)) {
                      personasList = r.personas;
                      state.personas = personasList;
                    }
                    if (r?.activePersonaId) {
                      activeId = r.activePersonaId;
                      state.activePersonaId = activeId;
                    }
                    renderGrid();
                    toast(isNew && activateChk?.checked ? (en ? `Created & activated "${nm}"` : `已创建并启用「${nm}」`) : t('saved'));
                    ctx.closeModal();
                    void load();
                  } catch (err) {
                    toast(describeApiError(err), true);
                  }
                },
              },
              icon('check', 13),
              t('save'),
            ),
          ),
        ),
      );
    };

    const renderGrid = () => {
      gridEl.textContent = '';
      for (const p of personasList) {
        const isActive = p.id === activeId;
        gridEl.append(
          h(
            'div',
            {
              class: `persona-card ${isActive ? 'active' : ''}`,
              'data-persona-id': p.id,
              onClick: async () => {
                if (isActive) return;
                try {
                  const r = await api.setActivePersona(p.id);
                  activeId = r?.activePersonaId || r?.activeId || p.id;
                  state.activePersonaId = activeId;
                  toast(en ? `Switched to "${p.name || 'MioAgent'}"` : `已切换为「${p.name || 'MioAgent'}」`);
                  renderGrid();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
              h('div', { class: 'list-row-title', text: p.name || 'MioAgent' }),
              h('span', {
                class: `tag ${isActive ? 'ok' : ''}`,
                text: isActive ? (en ? 'Active' : '当前启用') : (p.isDefault ? (en ? 'Default' : '默认') : (en ? 'Custom' : '自定义')),
              }),
            ),
            h('div', { class: 'persona-card-excerpt', text: p.markdown || p.soul || (en ? '(No persona rules yet)' : '（暂无设定内容）') }),
            h(
              'div',
              { class: 'persona-card-foot' },
              h('span', { class: 'list-row-sub', text: isActive ? (en ? 'Currently selected' : '当前已启用') : (en ? 'Click to enable' : '点击切换启用') }),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-sm',
                  onClick: (ev) => {
                    ev.stopPropagation();
                    openPersonaModal(p, false);
                  },
                },
                en ? 'Edit' : '编辑',
              ),
            ),
          ),
        );
      }
      // Option card for "None (No Preset Persona)"
      const isNone = activeId === 'none';
      gridEl.append(
        h(
          'div',
          {
            class: `persona-card ${isNone ? 'active' : ''}`,
            'data-persona-id': 'none',
            onClick: async () => {
              try {
                const r = await api.setActivePersona('none');
                activeId = r?.activePersonaId || 'none';
                state.activePersonaId = activeId;
                toast(en ? 'Switched to No Preset Persona' : '已切换为无预设人格');
                renderGrid();
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
            h('div', { class: 'list-row-title', text: en ? 'None (Neutral)' : '无预设人格' }),
            isNone ? h('span', { class: 'tag ok', text: en ? 'Active' : '当前启用' }) : null,
          ),
          h('div', { class: 'persona-card-excerpt', text: en ? 'Disable custom persona prompt injection and use base assistant behavior.' : '关闭额外人格提示词注入，仅保留基础助理行为。' }),
          h(
            'div',
            { class: 'persona-card-foot' },
            h('span', { class: 'list-row-sub', text: isNone ? (en ? 'Currently selected' : '当前已启用') : (en ? 'Click to enable' : '点击切换启用') }),
            h('span', { class: 'tag', text: en ? 'Default' : '系统默认' }),
          ),
        ),
      );
    };

    const load = async () => {
      try {
        const res = await api.listPersonas();
        personasList = Array.isArray(res?.personas) ? res.personas : [];
        activeId = res?.activePersonaId || res?.activeId || state.activePersonaId || 'default';
        state.personas = personasList;
        state.activePersonaId = activeId;
        renderGrid();
      } catch (err) {
        toast(describeApiError(err), true);
      }
    };
    void load();

    return pageFrame(
      t('navIdentity'),
      en ? 'Click any persona card to select it immediately, or click Edit to modify its instructions.' : '点击任意人格卡片即可直接切换启用，点击卡片右下角「编辑」可修改设定内容。',
      [
        h(
          'button',
          {
            class: 'btn btn-primary btn-sm',
            onClick: () => openPersonaModal(null, true),
          },
          icon('plus', 13),
          en ? 'New Persona' : '新增人格',
        ),
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: () => void load(),
          },
          icon('refresh', 13),
          t('refresh'),
        ),
      ],
      gridEl,
    );
  }

  if (view === 'memory') {
    const en = state.lang === 'en';
    const gridEl = h('div', { class: 'connector-grid memory-card-grid' }, skeletonList(3));
    const searchIn = h('input', {
      class: 'input',
      placeholder: en ? 'Search memories by title, summary, or keyword...' : '搜索记忆标题、摘要或正文关键词…',
      style: { flex: '1' },
    });
    const summaryArea = h('textarea', { class: 'textarea', rows: 3, placeholder: t('memorySummaryPlaceholder') });
    let latestMemoryMd = '';
    let allItems = [];
    let activeFilterQuery = '';

    const openMemoryModal = (existing = null) => {
      const isEdit = Boolean(existing);
      let kind = isEdit
        ? (existing.kind === 'full' || (existing.body && existing.body.trim()) ? 'full' : 'brief')
        : 'brief';
      const titleIn = h('input', {
        class: 'input',
        maxlength: '20',
        value: isEdit ? String(existing.title || '').slice(0, 20) : '',
        placeholder: en ? 'Memory title' : '输入标题',
      });
      const summaryIn = h('textarea', {
        class: 'textarea',
        rows: 3,
        maxlength: '100',
        value: isEdit ? String(existing.summary || existing.text || '').slice(0, 100) : '',
        placeholder: en ? 'Short summary' : '输入摘要',
      });
      const bodyIn = h('textarea', {
        class: 'textarea',
        rows: 7,
        maxlength: '10000',
        style: { fontFamily: 'var(--font-mono)' },
        value: isEdit ? String(existing.body || '').slice(0, 10000) : '',
        placeholder: en ? 'Detailed content' : '输入正文内容',
      });
      const bodyWrap = h(
        'div',
        { class: 'list-stack', style: { gap: '6px' } },
        h('label', { class: 'list-row-title', text: en ? 'Body' : '正文详情' }),
        bodyIn,
      );

      const briefBtn = h('button', { type: 'button', class: 'btn btn-sm' }, en ? 'Brief (Title + Summary)' : '简记（标题 + 摘要）');
      const fullBtn = h('button', { type: 'button', class: 'btn btn-sm' }, en ? 'Detailed (+ Full Body)' : '详记（标题 + 摘要 + 正文）');

      const syncKind = () => {
        briefBtn.classList.toggle('btn-primary', kind === 'brief');
        fullBtn.classList.toggle('btn-primary', kind === 'full');
        bodyWrap.style.display = kind === 'full' ? '' : 'none';
      };
      briefBtn.addEventListener('click', () => { kind = 'brief'; syncKind(); });
      fullBtn.addEventListener('click', () => { kind = 'full'; syncKind(); });
      syncKind();

      ctx.openModal(
        isEdit ? (en ? 'Edit Long-Term Memory' : '查看与编辑长期记忆') : (en ? 'New Long-Term Memory' : '新建长期记忆'),
        h(
          'div',
          { class: 'list-stack' },
          h(
            'div',
            { class: 'field-row', style: { gap: '8px', flexWrap: 'wrap' } },
            briefBtn,
            fullBtn,
          ),
          h('label', { class: 'list-row-title', text: en ? 'Title' : '标题' }),
          titleIn,
          h('label', { class: 'list-row-title', text: en ? 'Summary' : '摘要' }),
          summaryIn,
          bodyWrap,
          h(
            'div',
            { class: 'field-row', style: { justifyContent: 'space-between', marginTop: '8px', flexWrap: 'wrap' } },
            isEdit
              ? h(
                  'button',
                  {
                    class: 'btn btn-sm btn-danger',
                    onClick: async () => {
                      if (!window.confirm(en ? 'Delete this memory card?' : '确定删除这条长期记忆吗？')) return;
                      try {
                        await api.deleteMemoryItem(existing.id);
                        toast(t('deleted'));
                        ctx.closeModal();
                        void load();
                      } catch (err) {
                        toast(describeApiError(err), true);
                      }
                    },
                  },
                  icon('trash', 13),
                  en ? 'Delete' : '删除',
                )
              : h('span'),
            h(
              'div',
              { class: 'field-row' },
              h('button', { class: 'btn btn-sm', onClick: () => ctx.closeModal() }, en ? 'Cancel' : '取消'),
              h(
                'button',
                {
                  class: 'btn btn-primary btn-sm',
                  onClick: async (ev) => {
                    const btn = ev.currentTarget;
                    const title = titleIn.value.trim().slice(0, 20);
                    const summary = summaryIn.value.trim().slice(0, 100);
                    const body = kind === 'full' ? bodyIn.value.trim().slice(0, 10000) : '';
                    if (!title && !summary) return toast(t('enterRequired'), true);
                    btn.disabled = true;
                    const origLabel = btn.textContent;
                    btn.textContent = en ? 'Saving…' : '保存中…';
                    const payload = {
                      title: title || summary.slice(0, 20),
                      summary: summary || title,
                      body,
                      kind: body ? 'full' : 'brief',
                    };
                    try {
                      if (isEdit) await api.updateMemoryItem(existing.id, payload);
                      else await api.addMemoryItem(payload);
                      toast(t('saved'));
                      ctx.closeModal();
                      void load();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    } finally {
                      btn.disabled = false;
                      btn.textContent = origLabel;
                    }
                  },
                },
                icon('check', 13),
                t('save'),
              ),
            ),
          ),
        ),
        { wide: true },
      );
    };

    const renderCards = (items) => {
      gridEl.textContent = '';
      if (!items.length) {
        gridEl.append(
          emptyState(
            'memory',
            activeFilterQuery ? (en ? 'No matching memories' : '未找到匹配的记忆卡片') : t('noMemory'),
            activeFilterQuery
              ? (en ? 'Try another keyword or clear search.' : '换个关键词试试，或清空搜索词查看全部记忆。')
              : (en ? 'Create a Brief or Detailed memory card so MioAgent remembers what matters.' : '点击右上角「新建记忆」创建简记或详记卡片，助手会在对话中记住并按需调用。'),
          ),
        );
        return;
      }
      for (const it of items) {
        const isFull = it.kind === 'full' || Boolean(it.body && String(it.body).trim());
        const title = it.title || String(it.summary || it.text || '').slice(0, 32) || (en ? 'Untitled Memory' : '未命名记忆');
        const summary = it.summary || it.text || it.content || '';
        gridEl.append(
          h(
            'div',
            {
              class: 'connector-card memory-card clickable-card',
              'data-memory-id': it.id,
              onClick: () => openMemoryModal(it),
            },
            h(
              'div',
              { class: 'connector-card-head' },
              h('div', { class: 'list-row-title', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, text: title }),
              h('span', { class: `tag ${isFull ? 'ok' : ''}`, style: { flexShrink: '0' }, text: isFull ? (en ? 'Detailed' : '详记') : (en ? 'Brief' : '简记') }),
            ),
            h('div', { class: 'memory-card-summary', text: summary }),
            h(
              'div',
              { class: 'memory-card-foot' },
              h('span', { class: 'list-row-sub', text: it.updatedAt || it.createdAt ? formatTime(it.updatedAt || it.createdAt) : '' }),
              isFull ? h('span', { class: 'list-row-sub', text: en ? 'Includes details' : '含详细正文' }) : null,
            ),
          ),
        );
      }
    };

    const memClearBtn = h(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        style: { display: 'none', flexShrink: '0' },
        title: en ? 'Clear search' : '清除搜索',
        onClick: () => {
          searchIn.value = '';
          activeFilterQuery = '';
          memClearBtn.style.display = 'none';
          renderCards(allItems);
          searchIn.focus();
        },
      },
      icon('x', 13),
    );
    const memSearchBtn = h(
      'button',
      {
        class: 'btn btn-sm',
        onClick: () => void runSearch(),
      },
      icon('search', 13),
      en ? 'Search' : '检索',
    );
    const runSearch = async () => {
      const q = searchIn.value.trim();
      activeFilterQuery = q;
      memClearBtn.style.display = q ? '' : 'none';
      if (!q) {
        renderCards(allItems);
        return;
      }
      memSearchBtn.disabled = true;
      memSearchBtn.textContent = en ? 'Searching…' : '检索中…';
      try {
        const res = await api.searchMemory(q, 20);
        const hits = Array.isArray(res?.hits) ? res.hits : Array.isArray(res?.items) ? res.items : [];
        renderCards(hits);
      } catch {
        const lower = q.toLowerCase();
        renderCards(allItems.filter((it) => `${it.title || ''} ${it.summary || ''} ${it.body || ''} ${it.text || ''}`.toLowerCase().includes(lower)));
      } finally {
        memSearchBtn.disabled = false;
        memSearchBtn.textContent = '';
        memSearchBtn.append(icon('search', 13), en ? 'Search' : '检索');
      }
    };

    searchIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void runSearch();
    });
    searchIn.addEventListener('input', () => {
      const has = Boolean(searchIn.value.trim());
      memClearBtn.style.display = has ? '' : 'none';
      if (!has) {
        activeFilterQuery = '';
        renderCards(allItems);
      }
    });

    const load = async () => {
      try {
        const res = await api.getMemory();
        const mem = res?.memory || res || {};
        if (typeof res?.markdown === 'string') latestMemoryMd = res.markdown;
        summaryArea.value = mem.summary || mem.profile || '';
        allItems = Array.isArray(mem.items) ? mem.items : Array.isArray(res?.items) ? res.items : [];
        if (activeFilterQuery) void runSearch();
        else renderCards(allItems);
      } catch (err) {
        gridEl.textContent = '';
        gridEl.append(h('div', { class: 'card', text: describeApiError(err) }));
      }
    };
    void load();

    return pageFrame(
      t('navMemory'),
      en ? 'Structured memory cards (Brief or Detailed). Click any card to view, edit, or delete.' : '以卡片管理长期记忆（支持「简记」与带详细正文的「详记」）。点击任意卡片可查看、修改或删除。',
      [
        h('button', { class: 'btn btn-primary btn-sm', onClick: () => openMemoryModal(null) }, icon('plus', 13), en ? 'New Memory' : '新建记忆'),
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: () => {
              const md = latestMemoryMd || `# Long-Term Memory\n\n${summaryArea.value}\n`;
              const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
              const a = document.createElement('a');
              a.href = URL.createObjectURL(blob);
              a.download = 'memory.md';
              a.click();
              URL.revokeObjectURL(a.href);
            },
          },
          t('exportMemory'),
        ),
        h('button', { class: 'btn btn-sm', onClick: () => void load() }, icon('refresh', 13), t('refresh')),
      ],
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'field-row' },
          searchIn,
          memClearBtn,
          memSearchBtn,
        ),
      ),
      gridEl,
    );
  }

  return emptyState('chat', view, '');
}

/* ==========================================================================
   Right Slide-Over Inspector (Live, Approvals, Docs, Trace)
   ========================================================================== */
export function renderInspectorContent(tab, ctx) {
  const { api, state, t, toast, openBrowserManual, approveSandboxReq, denySandboxReq, decideActionApproval } = ctx;
  const wrap = h('div', { class: 'list-stack' });

  if (tab === 'live') {
    const en = state.lang === 'en';
    const feedEl = h('div', { class: 'muse-feed' });
    wrap.append(feedEl);

    const extractHost = (rawUrl) => {
      let s = String(rawUrl || '').trim();
      if (!s) return '';
      if (s.includes('r.jina.ai/')) s = s.split('r.jina.ai/')[1].trim();
      if (!/^https?:\/\//i.test(s)) {
        if (s.includes('.') && !s.includes(' ')) s = `https://${s}`;
        else return '';
      }
      try {
        const hname = new URL(s).hostname.toLowerCase();
        return hname.startsWith('www.') ? hname.slice(4) : hname;
      } catch {
        return '';
      }
    };

    const extractDdgQuery = (rawUrl) => {
      let s = String(rawUrl || '').trim();
      if (!s) return '';
      if (s.includes('r.jina.ai/')) s = s.split('r.jina.ai/')[1].trim();
      try {
        return String(new URL(s).searchParams.get('q') || '').trim();
      } catch {
        const m = /[?&]q=([^&#]+)/i.exec(s);
        if (!m) return '';
        try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim(); } catch { return m[1].trim(); }
      }
    };

    const detectStepCategory = (core, host) => {
      if (core === 'web_search' || core === 'web_search_public') return 'search';
      if (core === 'curl_fetch') return host.includes('duckduckgo.com') ? 'search' : 'web';
      if (core.startsWith('memory_')) return 'memory';
      if (core.startsWith('file_')) return 'file';
      if (core.startsWith('doc_')) return 'doc';
      if (core.startsWith('browser_')) return 'browser';
      if (core === 'sandbox_exec' || core === 'bash_exec' || core.startsWith('sandbox_')) return 'script';
      return 'other';
    };

    const inferCategoryFromHumanTitle = (t) => {
      const s = String(t || '');
      if (/搜索|Search\b/i.test(s)) return 'search';
      if (/记忆|memory/i.test(s)) return 'memory';
      if (/文件|file|Library|资料库/i.test(s)) return 'file';
      if (/文档|doc/i.test(s)) return 'doc';
      if (/浏览器|Browse|cloud browser/i.test(s)) return 'browser';
      if (/沙盒|脚本|script|sandbox/i.test(s)) return 'script';
      if (/网页|page/i.test(s)) return 'web';
      return 'other';
    };

    const humanizeLegacyStep = (st) => {
      const statusRaw = String(st?.status || (st?.error ? 'error' : 'done')).toLowerCase();
      const status = statusRaw === 'error' || statusRaw === 'failed' ? 'error' : statusRaw === 'running' ? 'running' : 'done';
      const rawName = String(st?.title || st?.name || '').replace(/\s*[·•]\s*(?:result|call|start|done|error|ok|end)\b.*$/i, '').trim();
      const rawDet = String(st?.humanDetail || st?.detail || st?.error || '')
        .replace(/<<<\/?(?:END_)?UNTRUSTED_WEB_CONTENT[^>]*>>>/gi, '')
        .replace(/<\/?untrusted_context[^>]*>/gi, '')
        .trim();

      const preTitleStr = String(st?.humanTitle || '');
      const mentionsDdg = /duckduckgo\.com/i.test(`${preTitleStr} ${rawDet} ${String(st?.detail || '')} ${String(st?.name || '')}`);
      const hasPreHuman = Boolean(preTitleStr) && !mentionsDdg && !/McpToolError|curl fetch|·\s*result|bing-www/i.test(preTitleStr);
      if (hasPreHuman) {
        const cleanDetail = /McpToolError|MCP_TOOL_ERROR/i.test(rawDet)
          ? (en ? "This step couldn't be completed directly; trying another approach." : '该步骤暂时未能完成，助手已继续尝试其他方式。')
          : rawDet;
        const preCat = String(st?.stepCategory || '').trim() || inferCategoryFromHumanTitle(preTitleStr);
        return {
          key: String(st?.stepId || st?.callId || st?.id || `${rawName}:${st?.ts || ''}`),
          title: preTitleStr,
          detail: cleanDetail,
          status,
          category: preCat,
          isSubagent: Boolean(st?.isSubagent || st?.kind === 'subagent'),
          subagentRole: String(st?.subagentRole || ''),
          subConvId: String(st?.subConvId || ''),
          screenshots: Array.isArray(st?.screenshots) ? st.screenshots : [],
          images: Array.isArray(st?.images) ? st.images : [],
          scriptCmd: String(st?.scriptCmd || ''),
          scriptLang: String(st?.scriptLang || ''),
          scriptOutput: String(st?.scriptOutput || ''),
        };
      }

      const mTool = /^mcp__[^_]+__[^_]+__(.+)$/.exec(rawName) || /^mcp__[^_]+__(.+)$/.exec(rawName);
      const core = (mTool ? mTool[1] : rawName).toLowerCase().replace(/[\s-]+/g, '_');

      let query = '';
      const mQ = /Search Query:\s*(.+?)(?:\s*\(source:|\n|$)/i.exec(rawDet);
      if (mQ) query = mQ[1].trim();
      let rawUrl = '';
      let host = '';
      const mU = /URL:\s*(https?:\/\/\S+)/i.exec(rawDet);
      if (mU) {
        rawUrl = mU[1];
        host = extractHost(rawUrl);
      }
      if (!host && /https?:\/\//i.test(rawDet)) {
        const mU2 = /(https?:\/\/[^\s"'<>)]+)/i.exec(rawDet);
        if (mU2) {
          rawUrl = mU2[1];
          host = extractHost(rawUrl);
        }
      }
      if (!host && mentionsDdg) host = 'html.duckduckgo.com';

      const isErr = status === 'error' || /McpToolError|MCP_TOOL_ERROR|CIRCUIT_OPEN|WEB_PROVIDER_ERROR/i.test(rawDet);
      let category = String(st?.stepCategory || '').trim() || detectStepCategory(core, host);
      let title = '';
      let detail = '';

      if (core === 'web_search' || core === 'web_search_public') {
        category = 'search';
        const qs = query ? (query.length > 28 ? `${query.slice(0, 28)}…` : query) : '';
        title = qs ? (en ? `Search "${qs}"` : `搜索「${qs}」`) : (en ? 'Web search' : '网络搜索');
        if (isErr) {
          detail = en ? "This search didn't return usable results; trying another query." : '本次搜索暂时未能返回结果，助手已继续尝试其他检索方式。';
        } else {
          const bullets = [];
          for (const ln of rawDet.split(/\r?\n/)) {
            const m = /^\s*\d+\.\s+(.+)$/.exec(ln.trim());
            if (m) {
              const cleaned = m[1].replace(/\s*\.\.\.$/, '').trim().slice(0, 72);
              if (cleaned && !bullets.includes(cleaned)) bullets.push(cleaned);
              if (bullets.length >= 5) break;
            }
          }
          detail = bullets.length
            ? (en ? `Found ${bullets.length} relevant results:\n` : `找到 ${bullets.length} 条参考结果：\n`) + bullets.map((b) => `• ${b}`).join('\n')
            : (en ? 'Search completed and reviewed relevant sources.' : '已完成关键词搜索并整理相关来源。');
        }
      } else if (core === 'curl_fetch' || mentionsDdg) {
        if (host.includes('duckduckgo.com') || mentionsDdg) {
          category = 'search';
          const ddgQ = extractDdgQuery(rawUrl || rawDet) || query;
          const qs = ddgQ ? (ddgQ.length > 28 ? `${ddgQ.slice(0, 28)}…` : ddgQ) : '';
          title = qs ? (en ? `Search "${qs}"` : `搜索「${qs}」`) : (en ? 'Web search (fallback)' : '网络搜索（备选）');
          detail = isErr
            ? (en ? "The fallback search didn't return usable results; trying another query." : '备选搜索暂时未能返回结果，助手已继续尝试其他检索方式。')
            : (en ? 'Ran a fallback web search to find additional relevant sources.' : '已通过备选搜索引擎补充检索相关资料。');
        } else if (isErr) {
          category = 'web';
          title = host ? (en ? `Access limited: ${host}` : `网页访问受限：${host}`) : (en ? 'Page unavailable' : '网页读取未成功');
          detail = host
            ? (en ? `Couldn't read ${host} directly (it may require verification or block access). Trying other sources.` : `该网页（${host}）暂时无法直接读取，可能需要人机验证或站点限制访问，助手将尝试其他来源。`)
            : (en ? "Couldn't read this page directly (it may require verification or restrict access). Trying other sources." : '该网页暂时无法直接读取，可能需要人机验证或站点限制访问，助手将尝试其他来源。');
        } else {
          category = 'web';
          title = host ? (en ? `View page: ${host}` : `查看网页：${host}`) : (en ? 'Read web page' : '读取网页内容');
          const excerptLines = rawDet.split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !/^(URL:|HTTP\s+\d|Status:|Title:|Content-Type:|Source:|\[|\{)/i.test(l))
            .slice(0, 2);
          const base = host
            ? (en ? `Retrieved content from ${host}.` : `已获取来自 ${host} 的页面内容。`)
            : (en ? 'Retrieved page content.' : '已获取网页内容。');
          detail = excerptLines.length ? `${base}\n${excerptLines.join(' ').slice(0, 140)}` : base;
        }
      } else if (core === 'browser_session_open') {
        category = 'browser';
        title = en ? 'Open cloud browser' : '启动云端浏览器';
        detail = en ? 'Opened an isolated browser to view dynamic web pages.' : '已开启云端浏览器以访问需要动态加载的网页。';
      } else if (core === 'browser_navigate') {
        category = 'browser';
        title = host ? (en ? `Browse: ${host}` : `浏览器打开：${host}`) : (en ? 'Open webpage' : '浏览器跳转网页');
        detail = host ? (en ? `Opened ${host} in browser.` : `已在浏览器中打开 ${host}。`) : (en ? 'Navigated to the target page.' : '已跳转至目标页面。');
      } else if (core.startsWith('browser_extract')) {
        category = 'browser';
        title = en ? 'Read page content' : '读取网页展示内容';
        detail = en ? 'Extracted visible details from the page.' : '已提取当前网页上的可见信息。';
      } else if (core === 'browser_click') {
        category = 'browser';
        title = en ? 'Interact with page' : '在页面执行点击操作';
        detail = en ? 'Clicked page element to load details.' : '已点击页面元素以展开或切换内容。';
      } else if (core.startsWith('browser_')) {
        category = 'browser';
        title = en ? 'Browser action' : '云端浏览器操作';
        detail = en ? 'Completed a browser interaction step.' : '已完成浏览器交互步骤。';
      } else if (core === 'memory_read' || core === 'memory_list' || core === 'memory_search') {
        category = 'memory';
        title = en ? 'Recall long-term memory' : '调取长期记忆';
        detail = en ? 'Checked your saved preferences and notes.' : '已查阅与当前问题相关的长期记忆。';
      } else if (core === 'memory_propose') {
        category = 'memory';
        title = en ? 'Propose memory update' : '提交长期记忆更新确认';
        detail = en ? 'Waiting for your approval before saving.' : '已发起记忆更新确认卡片，需由你批准后生效。';
      } else if (core === 'file_download_image') {
        category = 'file';
        title = en ? 'Save image to Temp Space' : '保存图片至临时空间';
        detail = isErr
          ? (en ? "Couldn't download this image directly; trying another source." : '该图片暂时无法直接下载到临时空间，助手将尝试其他来源。')
          : (en ? 'Saved the image to your 24-hour Temp Space for reliable inline preview.' : '已将图片保存到当前会话的 24 小时临时空间，可直接预览。');
      } else if (core.startsWith('file_')) {
        category = 'file';
        title = en ? 'Access personal files' : '操作个人文件';
        detail = en ? 'Worked within your isolated file space.' : '已在你的个人文件空间中完成操作。';
      } else if (core.startsWith('doc_')) {
        category = 'doc';
        title = en ? 'Workspace document' : '操作工作区文档';
        detail = en ? 'Updated or viewed your workspace document.' : '已读取或更新工作区文档。';
      } else if (core === 'sandbox_exec' || core === 'bash_exec') {
        category = 'script';
        title = en ? 'Run script' : '运行脚本';
        detail = isErr
          ? (en ? "The script didn't finish; trying another approach." : '脚本未能顺利运行，助手将尝试其他方式。')
          : (en ? 'Script finished.' : '已完成脚本运行。');
      } else {
        if (category === 'other') category = inferCategoryFromHumanTitle(rawName);
        title = humanizeStepTitle(rawName, state.lang);
        detail = isErr
          ? (en ? "This step couldn't complete; trying another approach." : '该步骤未能完成，助手已继续尝试其他方式。')
          : (rawDet && !rawDet.startsWith('{') && !/McpToolError/i.test(rawDet) ? rawDet.slice(0, 160) : (en ? 'Completed.' : '已完成该步骤。'));
      }

      const shots = [];
      if (Array.isArray(st?.screenshots)) shots.push(...st.screenshots);
      if (typeof st?.screenshot === 'string' && st.screenshot) shots.push(st.screenshot);
      if (typeof st?.screenshotUrl === 'string' && st.screenshotUrl) shots.push(st.screenshotUrl);

      const imgs = [];
      if (Array.isArray(st?.images)) imgs.push(...st.images);

      return {
        key: String(st?.stepId || st?.callId || st?.id || `${core}:${rawName}:${st?.ts || Math.random()}`),
        title,
        detail,
        status: isErr ? 'error' : status,
        category,
        isSubagent: Boolean(st?.isSubagent || st?.kind === 'subagent'),
        subagentRole: String(st?.subagentRole || ''),
        subConvId: String(st?.subConvId || ''),
        screenshots: shots,
        images: imgs,
        scriptCmd: String(st?.scriptCmd || ''),
        scriptLang: String(st?.scriptLang || ''),
        scriptOutput: String(st?.scriptOutput || ''),
      };
    };

    const formatDayGroup = (ts) => {
      const d = new Date(ts || Date.now());
      const now = new Date();
      const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
      const diffDays = Math.round((startOf(now) - startOf(d)) / 86400000);
      if (diffDays <= 0) return en ? 'Today' : '今天';
      if (diffDays === 1) return en ? 'Yesterday' : '昨天';
      return en
        ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        : `${d.getMonth() + 1}月${d.getDate()}日`;
    };

    const formatClockHM = (ts) => {
      const d = new Date(ts || Date.now());
      if (Number.isNaN(d.getTime())) return '';
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };

    const categoryIconName = (cat) => {
      if (cat === 'search' || cat === 'web' || cat === 'research') return 'globe';
      if (cat === 'memory') return 'memory';
      if (cat === 'file' || cat === 'doc' || cat === 'write') return 'fileText';
      if (cat === 'browser') return 'monitor';
      if (cat === 'script') return 'terminal';
      if (cat === 'consult') return 'messageCircle';
      if (cat === 'collab') return 'sparkles';
      return 'check';
    };

    const stepIconNode = (item) => {
      if (item.isStart) return h('span', { class: 'muse-tl-dot is-start' });
      if (item.status === 'running') return h('span', { class: 'muse-tl-dot is-running' });
      if (item.status === 'cancelled' || item.status === 'stopped') return h('span', { class: 'muse-tl-dot is-cancelled' }, icon('stop', 9));
      if (item.status === 'error') return h('span', { class: 'muse-tl-dot is-error' }, icon('x', 11));
      if (item.isEnd) return h('span', { class: 'muse-tl-dot is-end-done' }, icon('check', 11));
      const cat = item.phase || item.category || 'other';
      const ic = categoryIconName(cat);
      if (['search', 'web', 'research', 'memory', 'file', 'doc', 'write', 'browser', 'script', 'collab', 'consult'].includes(cat)) {
        return h('span', { class: `muse-tl-dot is-cat cat-${cat === 'research' ? 'search' : (cat === 'write' ? 'doc' : cat)}` }, icon(ic, 12));
      }
      return h('span', { class: 'muse-tl-dot is-done' }, icon('check', 11));
    };

    const isLikelyRawJsonText = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return false;
      return (s.startsWith('{') && (s.includes('":') || s.endsWith('}')))
        || (s.startsWith('[') && s.includes('{"'));
    };

    const stripRawJsonForCustomer = (raw, fallbackText = '') => {
      const s = String(raw || '').trim();
      if (!s) return fallbackText;
      if (isLikelyRawJsonText(s)) {
        try {
          const obj = JSON.parse(s);
          if (obj && typeof obj === 'object') {
            if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim();
            if (typeof obj.reply === 'string' && obj.reply.trim()) return obj.reply.trim();
            if (typeof obj.url === 'string' && obj.url.trim()) {
              return en ? `Processed ${obj.url}` : `已处理公开来源：${obj.url}`;
            }
          }
        } catch { /* ignore */ }
        return fallbackText;
      }
      return s;
    };

    const renderSourcesBlock = (sources, maxInitial = 8) => {
      if (!Array.isArray(sources) || !sources.length) return null;
      const deduped = [];
      const seenKey = new Set();
      for (const s of sources) {
        if (!s) continue;
        const href = String(s.url || '').trim();
        const label = String(s.title || s.domain || href || (en ? 'Source' : '来源')).trim();
        const key = (href || label).toLowerCase();
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        deduped.push({ ...s, url: href, label });
      }
      if (!deduped.length) return null;
      const box = h('div', { class: 'muse-sources-wrap' });
      let expanded = false;
      const renderList = () => {
        box.textContent = '';
        box.append(h('div', { class: 'muse-section-label', text: en ? `Sources (${deduped.length})` : `参考来源（${deduped.length}）` }));
        const shown = expanded ? deduped : deduped.slice(0, maxInitial);
        const chips = h(
          'div',
          { class: 'muse-sources-list' },
          ...shown.map((src) => {
            const href = String(src.url || '').trim();
            const label = String(src.label || src.domain || href || (en ? 'Source' : '来源'));
            const safeHref = /^https?:\/\//i.test(href) ? href : '';
            const tip = src.domain && src.domain !== label ? `${label} (${src.domain})` : safeHref || label;
            if (safeHref) {
              return h(
                'a',
                {
                  class: `muse-source-chip${src.ok === false ? ' is-muted' : ''}`,
                  href: safeHref,
                  target: '_blank',
                  rel: 'noopener',
                  title: tip,
                },
                icon('globe', 11),
                h('span', { text: label }),
              );
            }
            return h('span', { class: 'muse-source-chip', title: tip, text: label });
          }),
        );
        box.append(chips);
        if (deduped.length > maxInitial) {
          box.append(
            h(
              'button',
              {
                type: 'button',
                class: 'muse-sources-toggle',
                onClick: () => {
                  expanded = !expanded;
                  renderList();
                },
              },
              expanded
                ? (en ? 'Show less' : '收起来源')
                : (en ? `Show all ${deduped.length} sources` : `展开全部 ${deduped.length} 个来源`),
            ),
          );
        }
      };
      renderList();
      return box;
    };

    const openMuseTaskModal = (task) => {
      const isV2 = task.schemaVersion === 2;
      const mainMilestones = [];
      const subtaskGroups = [];

      if (isV2) {
        for (const m of (Array.isArray(task.milestones) ? task.milestones : [])) {
          if (!m) continue;
          mainMilestones.push({
            id: m.id || `mm-${mainMilestones.length}`,
            title: m.label || (en ? 'Step' : '执行步骤'),
            detail: stripRawJsonForCustomer(m.detailText || '', en ? 'Step completed.' : '已完成该步骤。'),
            status: m.status || 'done',
            phase: m.phase || 'other',
            sources: Array.isArray(m.sources) ? m.sources : [],
          });
        }
        for (const st of (Array.isArray(task.subtasks) ? task.subtasks : [])) {
          if (!st) continue;
          const sid = st.subTaskId || st.subConvId || st.role || 'sub';
          const items = [
            {
              id: `sub-${sid}-start`,
              title: en ? 'Started' : '已开始',
              detail: stripRawJsonForCustomer(
                st.goal || (en ? `Assigned to ${st.role || 'collaborator'}.` : `已接收主代理委派任务。`),
                en ? 'Task started.' : '已开始执行协作分工。',
              ),
              status: 'done',
              isStart: true,
              isSubagent: true,
              subagentRole: st.role || '',
            },
          ];
          for (const [idx, m] of (Array.isArray(st.milestones) ? st.milestones : []).entries()) {
            if (!m) continue;
            items.push({
              id: `sub-${sid}-${m.id || idx}`,
              title: m.label || (en ? 'Step' : '执行步骤'),
              detail: stripRawJsonForCustomer(m.detailText || '', en ? 'Completed.' : '已完成。'),
              status: m.status || 'done',
              phase: m.phase || 'other',
              sources: Array.isArray(m.sources) ? m.sources : [],
              isSubagent: true,
              subagentRole: st.role || (en ? 'Collaborator' : '协作任务'),
            });
          }
          const stRunning = st.status === 'running' || st.status === 'waiting_approval' || st.status === 'consulting';
          const stCancelled = st.status === 'cancelled';
          const stErr = st.status === 'error';
          items.push({
            id: `sub-${sid}-end`,
            title: stRunning
              ? (en ? 'Working…' : '执行中…')
              : stCancelled
                ? (en ? 'Stopped' : '已停止')
                : stErr
                  ? (en ? 'Incomplete' : '未能完成')
                  : (en ? 'Completed' : '已完成'),
            detail: stripRawJsonForCustomer(
              st.summary || st.progressLabel || (stRunning ? (en ? 'Subtask is still running…' : '协作任务正在推进中…') : (en ? 'Completed.' : '已完成分工并回报主代理。')),
              en ? 'Completed.' : '已完成。',
            ),
            status: stRunning ? 'running' : (stCancelled ? 'cancelled' : (stErr ? 'error' : 'done')),
            isEnd: true,
            isSubagent: true,
            subagentRole: st.role || '',
          });
          subtaskGroups.push({
            role: st.role || (en ? 'Collaborator' : '协作任务'),
            status: st.status || 'done',
            progressLabel: st.progressLabel || '',
            sourceCount: Number(st.sourceCount || 0),
            summary: st.summary || '',
            items,
          });
        }
      } else {
        // Legacy trace fallback: filter noise & strip raw JSON completely
        const deduped = [];
        const seenKeys = new Set();
        for (const rawSt of (task.steps || [])) {
          if (!rawSt || rawSt.name === 'task.execute' || rawSt.kind === 'root') continue;
          const nm = String(rawSt.name || rawSt.title || '').toLowerCase();
          if (['get_goal', 'todo_write', 'job_list', 'report_task_title', 'tenant_mcp_describe'].includes(nm)) continue;
          if (nm === 'skill' && rawSt.status === 'error') continue;
          const item = humanizeLegacyStep(rawSt);
          const cleanDetail = stripRawJsonForCustomer(item.detail, en ? 'Completed this step.' : '已完成该步骤。');
          const mapped = { ...item, detail: cleanDetail };
          const k = mapped.key;
          if (k && seenKeys.has(k)) {
            const idx = deduped.findIndex((x) => x.key === k);
            if (idx >= 0) deduped[idx] = mapped;
            continue;
          }
          if (k) seenKeys.add(k);
          deduped.push(mapped);
        }
        deduped.filter((s) => !s.isSubagent).forEach((s, idx) => mainMilestones.push({ ...s, id: `m-${idx}` }));
        const legacySub = deduped.filter((s) => s.isSubagent);
        if (legacySub.length) {
          const byRole = new Map();
          for (const it of legacySub) {
            const rk = it.subConvId || it.subagentRole || 'default';
            if (!byRole.has(rk)) byRole.set(rk, { role: it.subagentRole || (en ? 'Collaborator' : '协作任务'), status: 'done', items: [] });
            byRole.get(rk).items.push({ ...it, id: `ls-${rk}-${byRole.get(rk).items.length}` });
          }
          for (const grp of byRole.values()) subtaskGroups.push(grp);
        }
      }

      const timelineItems = [
        {
          id: '__start__',
          title: en ? 'Started' : '已开始',
          detail: task.prompt
            ? (en ? `Task request: ${task.prompt}` : `已开始处理你的请求：「${task.prompt}」`)
            : (en ? 'Task started.' : '已开始执行任务。'),
          status: 'done',
          isStart: true,
        },
        ...mainMilestones,
      ];
      const isStopped = task.status === 'cancelled' || task.status === 'stopped';
      const isRunning = task.status === 'running';
      timelineItems.push({
        id: '__end__',
        title: isRunning
          ? (en ? 'Progress' : '当前进展')
          : isStopped
            ? (en ? 'Stopped' : '已停止')
            : task.status === 'error'
              ? (en ? 'Incomplete' : '未能完成')
              : (en ? 'Completed' : '已完成'),
        detail: task.summary || (isStopped
          ? (en ? 'Stopped by user.' : '已由用户停止。')
          : task.status === 'error'
            ? (en ? 'This task could not be completed. Please try again.' : '本次任务未能完成，请稍后重试。')
            : (en ? 'Task completed.' : '任务已完成。')),
        fullMarkdown: String(task.finalSummary || task.fullSummary || task.summary || ''),
        status: isRunning ? 'running' : (isStopped ? 'cancelled' : (task.status === 'error' ? 'error' : 'done')),
        isEnd: true,
        images: Array.isArray(task.images) ? task.images : [],
      });

      const allSubItems = subtaskGroups.flatMap((g) => g.items);
      const allSelectable = [...timelineItems, ...allSubItems];
      let activeId = '__end__';
      const tlCol = h('div', { class: 'muse-timeline' });
      const paneCol = h('div', { class: 'muse-detail-pane' });

      const renderDetailPane = () => {
        const cur = allSelectable.find((x) => x.id === activeId) || timelineItems[timelineItems.length - 1];
        paneCol.textContent = '';
        if (!cur) return;
        const heading = cur.isEnd
          ? (cur.status === 'running' ? (en ? 'Live Progress' : '当前进展') : (cur.status === 'done' ? (en ? 'Summary' : '摘要') : cur.title))
          : cur.title;
        paneCol.append(h('div', { class: 'muse-detail-title', text: heading }));

        if (cur.isEnd) {
          const mdText = String(cur.fullMarkdown || cur.detail || '').trim();
          if (mdText && !isLikelyRawJsonText(mdText)) {
            paneCol.append(renderMarkdown(mdText));
          }
          // Deliverables section (Docs / Memory / Files / Schedules)
          const deliverables = Array.isArray(task.deliverables) ? task.deliverables : [];
          if (deliverables.length) {
            paneCol.append(h('div', { class: 'muse-section-label', text: en ? 'Deliverables' : '交付成果' }));
            const delivWrap = h('div', { class: 'muse-deliverables-list' });
            for (const d of deliverables) {
              if (!d) continue;
              if (d.kind === 'doc') {
                delivWrap.append(
                  h(
                    'div',
                    { class: 'muse-deliverable-card' },
                    h('span', { class: 'muse-deliverable-icon' }, icon('fileText', 15)),
                    h(
                      'div',
                      { class: 'muse-deliverable-meta' },
                      h('div', { class: 'muse-deliverable-title', text: d.title || (en ? 'Workspace Document' : '工作区文档') }),
                      h('div', { class: 'muse-deliverable-sub', text: en ? 'Saved to Workspace Docs' : '已保存至右侧「文档」面板' }),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn-sm',
                        onClick: () => {
                          if (ctx.closeModal) ctx.closeModal();
                          state.inspectorOpen = true;
                          state.inspectorTab = 'docs';
                          if (ctx.renderInspector) ctx.renderInspector();
                        },
                      },
                      en ? 'Open Doc' : '查看文档',
                    ),
                  ),
                );
              } else if (d.kind === 'memory') {
                delivWrap.append(
                  h(
                    'div',
                    { class: 'muse-deliverable-card is-memory' },
                    h('span', { class: 'muse-deliverable-icon' }, icon('memory', 15)),
                    h(
                      'div',
                      { class: 'muse-deliverable-meta' },
                      h('div', { class: 'muse-deliverable-title', text: en ? 'Saved to long-term memory' : '已写入长期记忆' }),
                      d.previewText ? h('div', { class: 'muse-deliverable-sub', text: d.previewText }) : null,
                    ),
                  ),
                );
              } else if (d.downloadUrl || d.path) {
                delivWrap.append(
                  h(
                    'a',
                    {
                      class: 'muse-deliverable-card',
                      href: d.downloadUrl || `/api/mirror/files/download?scope=${encodeURIComponent(d.scope || 'temp')}&path=${encodeURIComponent(d.path || '')}`,
                      target: '_blank',
                      rel: 'noopener',
                    },
                    h('span', { class: 'muse-deliverable-icon' }, icon('fileText', 15)),
                    h(
                      'div',
                      { class: 'muse-deliverable-meta' },
                      h('div', { class: 'muse-deliverable-title', text: d.title || d.path }),
                      h('div', { class: 'muse-deliverable-sub', text: d.scope === 'vault' ? (en ? 'Saved to Library' : '已存入长期资料库') : (en ? 'Temporary file' : '临时工作文件') }),
                    ),
                  ),
                );
              }
            }
            paneCol.append(delivWrap);
          }

          if (Array.isArray(task.artifacts) && task.artifacts.length) {
            paneCol.append(
              h(
                'div',
                { class: 'msg-artifacts-row', style: { marginTop: '10px' } },
                ...task.artifacts.map((art) =>
                  h(
                    'a',
                    {
                      class: 'artifact-chip',
                      href: art.downloadUrl || `/api/mirror/files/download?scope=${encodeURIComponent(art.scope || 'temp')}&path=${encodeURIComponent(art.path || '')}`,
                      target: '_blank',
                      rel: 'noopener',
                    },
                    icon('fileText', 13),
                    h('span', { text: art.name || art.path }),
                  ),
                ),
              ),
            );
          }

          // Collaborator subtask summary cards
          if (subtaskGroups.length && isV2) {
            paneCol.append(h('div', { class: 'muse-section-label', text: en ? 'Collaboration Breakdown' : '协作分工小结' }));
            const sgWrap = h('div', { class: 'muse-subtask-cards' });
            for (const grp of subtaskGroups) {
              const stLabel = grp.status === 'done'
                ? (en ? 'Done' : '已完成')
                : grp.status === 'cancelled'
                  ? (en ? 'Stopped' : '已停止')
                  : grp.status === 'error'
                    ? (en ? 'Failed' : '未完成')
                    : (en ? 'Working' : '推进中');
              const stCls = grp.status === 'done' ? 'ok' : (grp.status === 'error' ? 'err' : 'warn');
              sgWrap.append(
                h(
                  'div',
                  { class: 'muse-subtask-card' },
                  h(
                    'div',
                    { class: 'muse-subtask-head' },
                    h('span', { class: 'muse-subtask-role', text: grp.role }),
                    h('span', { class: `tag ${stCls}`, text: stLabel }),
                  ),
                  h('div', {
                    class: 'muse-subtask-body',
                    text: grp.summary || grp.progressLabel || (en ? 'Processing…' : '正在整理结论…'),
                  }),
                ),
              );
            }
            paneCol.append(sgWrap);
          }

          // Aggregated sources section
          const srcBlock = renderSourcesBlock(task.sources || [], 8);
          if (srcBlock) paneCol.append(srcBlock);
        } else {
          const lines = String(cur.detail || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const bullets = [];
          const paras = [];
          for (const ln of lines) {
            if (/^[•\-*]\s+/.test(ln)) bullets.push(ln.replace(/^[•\-*]\s+/, ''));
            else paras.push(ln);
          }
          for (const p of paras) {
            paneCol.append(h('p', { class: 'muse-detail-body', text: p }));
          }
          if (bullets.length) {
            paneCol.append(
              h('ul', { class: 'muse-detail-bullets' }, ...bullets.map((b) => h('li', { text: b }))),
            );
          }
          const stepSrcBlock = renderSourcesBlock(cur.sources || [], 12);
          if (stepSrcBlock) paneCol.append(stepSrcBlock);
        }

        const mediaItems = [];
        const seenMedia = new Set();
        const pushMedia = (u, alt) => {
          const url = String(u || '').trim();
          if (!url || seenMedia.has(url)) return;
          seenMedia.add(url);
          mediaItems.push({ url, alt: String(alt || cur.title || '').slice(0, 120) });
        };
        if (Array.isArray(cur.images)) {
          for (const im of cur.images) {
            if (im && typeof im === 'object') pushMedia(im.url, im.alt);
            else if (typeof im === 'string') pushMedia(im, cur.title);
          }
        }
        if (mediaItems.length) {
          paneCol.append(
            h(
              'div',
              { class: 'muse-detail-gallery' },
              ...mediaItems.map((m) => {
                const isSameOrig = m.url.startsWith('/') && !m.url.startsWith('//');
                const imgAttrs = {
                  class: 'muse-detail-thumb',
                  src: m.url,
                  alt: m.alt,
                  loading: 'lazy',
                  onClick: () => openLightbox(m.url, m.alt),
                  onError: (e) => {
                    if (e && e.target) e.target.style.display = 'none';
                  },
                };
                if (!isSameOrig) imgAttrs.referrerpolicy = 'no-referrer';
                return h('img', imgAttrs);
              }),
            ),
          );
        }
      };

      const renderTimeline = () => {
        tlCol.textContent = '';
        for (const it of timelineItems) {
          tlCol.append(
            h(
              'button',
              {
                type: 'button',
                class: `muse-tl-item${it.id === activeId ? ' active' : ''}`,
                onClick: () => {
                  activeId = it.id;
                  renderTimeline();
                  renderDetailPane();
                },
              },
              stepIconNode(it),
              h('span', { class: 'muse-tl-label', text: it.title }),
            ),
          );
        }
        for (const grp of subtaskGroups) {
          if (!grp.items.length) continue;
          const headText = en ? `Collaboration · ${grp.role}` : `协作 · ${grp.role}`;
          tlCol.append(h('div', { class: 'muse-tl-subhead', text: headText }));
          for (const it of grp.items) {
            tlCol.append(
              h(
                'button',
                {
                  type: 'button',
                  class: `muse-tl-item${it.id === activeId ? ' active' : ''}`,
                  onClick: () => {
                    activeId = it.id;
                    renderTimeline();
                    renderDetailPane();
                  },
                },
                stepIconNode(it),
                h('span', { class: 'muse-tl-label', text: it.title }),
              ),
            );
          }
        }
      };

      renderTimeline();
      renderDetailPane();

      const isCancelled = task.status === 'cancelled' || task.status === 'stopped';
      const pillText = task.status === 'running'
        ? (en ? 'In progress' : '执行中')
        : isCancelled
          ? (en ? 'Stopped' : '已停止')
          : task.status === 'error'
            ? (en ? 'Incomplete' : '未能完成')
            : (en ? 'Completed' : '已完成');
      const pillCls = task.status === 'running' ? 'warn' : isCancelled ? 'warn' : task.status === 'error' ? 'err' : 'ok';

      ctx.openModal(
        task.title,
        h(
          'div',
          { class: 'muse-modal-wrap' },
          h(
            'div',
            { class: 'muse-modal-status-row' },
            h('span', { class: `tag ${pillCls}`, text: pillText }),
            task.ts ? h('span', { class: 'list-row-sub', text: formatTime(task.ts) }) : null,
          ),
          h('div', { class: 'muse-modal-grid' }, tlCol, paneCol),
        ),
        { wide: true },
      );
    };

    const stripPromptNoise = (raw) => {
      let s = String(raw || '');
      s = s.replace(/^\s*\[User Explicitly Referenced Tools\/Docs[^\]]*\]\s*(?:\n?\s*-\s+[^\n]*)*\s*/i, '');
      s = s.replace(/^\s*\[User Explicitly Referen[^\n]*\s*/i, '');
      s = s.replace(/\n*\s*\[User Attached Files \(temp space\)\][\s\S]*$/i, '');
      s = s.replace(/^\s*\[(?:后台子代理完成回报|Background Subagent Update)\]\s*/i, '');
      return s.trim();
    };

    const stripEnFiller = (raw) => {
      const s = String(raw || '').trim();
      if (en) return s;
      const out = s.replace(/^(?:(?:I'll|I will|Let me|I am going to|I'm going to)\s+[^.\n]{0,120}\.\s*)+/i, '').trim();
      return out && /[\u4e00-\u9fff]/.test(out) ? out : s;
    };

    const cleanTaskTitle = (raw) => {
      let s = stripPromptNoise(raw).replace(/\s+/g, ' ').trim();
      s = s.replace(/^(?:请帮我|麻烦帮我|帮我|麻烦|请问)\s*/, '').replace(/[。？?！!]+$/, '').trim();
      return s ? (s.length > 26 ? `${s.slice(0, 26)}…` : s) : (en ? 'Chat task' : '对话任务');
    };

    const deriveTaskCategory = (spans, promptText) => {
      const cats = new Set();
      for (const sp of (spans || [])) {
        const hs = humanizeLegacyStep(sp);
        if (hs.category && hs.category !== 'other') cats.add(hs.category);
      }
      if (cats.has('memory') || /记住|偏好|记忆|remember|prefer/i.test(String(promptText || ''))) return 'memory';
      if (cats.has('browser')) return 'browser';
      if (cats.has('file') || cats.has('doc')) return 'file';
      if (cats.has('search') || cats.has('web')) return 'search';
      return 'done';
    };

    const normalizeTraceToTask = (tr) => {
      const spans = Array.isArray(tr?.spans) ? tr.spans.filter((s) => s && s.name !== 'task.execute' && s.kind !== 'root') : [];
      const cleanTitleCandidate = stripPromptNoise(tr?.title || '');
      const cleanPromptCandidate = stripPromptNoise(tr?.prompt || '');
      const promptClean = (cleanTitleCandidate || cleanPromptCandidate).replace(/\s+/g, ' ').trim();
      const title = cleanTaskTitle(promptClean);
      const status = tr?.status === 'done'
        ? 'done'
        : tr?.status === 'running'
          ? 'running'
          : tr?.status === 'cancelled'
            ? 'cancelled'
            : 'error';
      let summary = stripEnFiller(String(tr?.summary || '').trim());
      if (status === 'done' && /^(?:已检索约|已检索多个|搜索结果被|改用|马上去抓|目前搜尋|目前搜索|正在查询)/.test(summary)) {
        summary = '';
      }
      if (!summary) {
        if (status === 'cancelled') {
          summary = en ? 'Stopped by user.' : '已由用户停止';
        } else if (status === 'error') {
          summary = en ? 'Could not complete this response.' : '本次回复未能完成';
        } else if (spans.length) {
          summary = en ? `Completed · ${spans.length} steps reviewed` : `已完成 · 共执行 ${spans.length} 个步骤`;
        } else {
          summary = en ? 'Completed' : '已完成回复';
        }
      }
      const taskImages = [];
      const seenTaskImg = new Set();
      const pushTaskImg = (u, alt) => {
        const url = String(u || '').trim();
        if (!url || seenTaskImg.has(url) || taskImages.length >= 12) return;
        seenTaskImg.add(url);
        taskImages.push({ url, alt: String(alt || title || '').slice(0, 120) });
      };
      if (Array.isArray(tr?.images)) {
        for (const im of tr.images) {
          if (im && typeof im === 'object') pushTaskImg(im.url, im.alt);
          else if (typeof im === 'string') pushTaskImg(im, '');
        }
      }
      for (const sp of spans) {
        if (Array.isArray(sp?.images)) {
          for (const im of sp.images) {
            if (im && typeof im === 'object') pushTaskImg(im.url, im.alt);
            else if (typeof im === 'string') pushTaskImg(im, '');
          }
        }
        if (Array.isArray(sp?.screenshots)) {
          for (const su of sp.screenshots) pushTaskImg(su, '');
        }
      }
      return {
        id: tr?.taskId || `tr-${tr?.ts || Math.random()}`,
        conversationId: String(tr?.conversationId || ''),
        subConvId: String(tr?.subConvId || ''),
        schemaVersion: Number(tr?.schemaVersion || 1),
        isSubagentTrace: Boolean(tr?.isSubagentTrace),
        subtasks: Array.isArray(tr?.subtasks) ? tr.subtasks : [],
        milestones: Array.isArray(tr?.milestones) ? tr.milestones : [],
        deliverables: Array.isArray(tr?.deliverables) ? tr.deliverables : [],
        sources: Array.isArray(tr?.sources) ? tr.sources : [],
        artifacts: Array.isArray(tr?.artifacts) ? tr.artifacts : [],
        title,
        prompt: String(tr?.prompt || promptClean),
        summary: String(tr?.liveSummary || summary),
        finalSummary: String(tr?.finalSummary || ''),
        fullSummary: String(tr?.finalSummary || tr?.fullSummary || tr?.summary || ''),
        status,
        category: tr?.category || deriveTaskCategory(spans, tr?.prompt || promptClean),
        ts: Number(tr?.ts || Date.now()),
        steps: spans,
        images: taskImages,
      };
    };

    const renderFeed = (tracesList) => {
      feedEl.textContent = '';
      const tasks = [];
      const feedScope = state.inspectorScope === 'all' ? 'all' : 'current';
      const curConvId = String((state.pendingNewChat && state.pendingNewChat.id) || state.activeThreadId || (ctx.identity?.getConversationId ? ctx.identity.getConversationId() : '') || '');
      const filteredTraces = feedScope === 'current'
        ? tracesList.filter((tr) => String(tr?.conversationId || '') === curConvId)
        : tracesList;
      for (const tr of filteredTraces) {
        if (!tr || tr.isSubagentTrace) continue;
        if (!tr.prompt && !tr.title) continue;
        if (tr.schemaVersion !== 2 && tr.status === 'done' && (!Array.isArray(tr.spans) || tr.spans.length === 0)) continue;
        tasks.push(normalizeTraceToTask(tr));
      }

      if (!tasks.length) {
        feedEl.append(emptyState('activity', t('noActivity'), en ? 'Recent tasks and milestones will appear here.' : '近期任务的完成进度与记录会按日期呈现在这里。'));
        return;
      }

      const groups = new Map();
      for (const tk of tasks) {
        const label = formatDayGroup(tk.ts);
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(tk);
      }

      for (const [dayLabel, items] of groups.entries()) {
        const groupEl = h('div', { class: 'muse-date-group' });
        const listWrap = h('div', { class: 'muse-date-list' });
        let collapsed = false;
        const chev = h('span', { class: 'muse-date-chev' }, icon('chevronDown', 13));
        const headBtn = h(
          'button',
          {
            type: 'button',
            class: 'muse-date-head',
            onClick: () => {
              collapsed = !collapsed;
              listWrap.style.display = collapsed ? 'none' : '';
              chev.classList.toggle('collapsed', collapsed);
            },
          },
          h('span', { text: dayLabel }),
          chev,
        );

        for (const tk of items) {
          const cat = tk.category && tk.category !== 'done' ? tk.category : '';
          const iconName = tk.status === 'error'
            ? 'x'
            : cat === 'search'
              ? 'search'
              : cat === 'memory'
                ? 'memory'
                : cat === 'file'
                  ? 'fileText'
                  : cat === 'browser'
                    ? 'monitor'
                    : 'check';
          listWrap.append(
            h(
              'button',
              {
                type: 'button',
                class: 'muse-task-row',
                onClick: () => openMuseTaskModal(tk),
              },
              h('span', { class: `muse-task-icon is-${tk.status}${tk.status === 'done' && cat ? ` cat-${cat}` : ''}` },
                tk.status === 'running'
                  ? h('span', { class: 'muse-spinner' })
                  : icon(iconName, 13),
              ),
              h(
                'div',
                { class: 'muse-task-main' },
                h(
                  'div',
                  { class: 'muse-task-title-row' },
                  h('div', { class: 'muse-task-title', text: tk.title }),
                  tk.status === 'running'
                    ? h(
                        'button',
                        {
                          type: 'button',
                          class: 'muse-stop-chip',
                          onClick: async (ev) => {
                            ev.stopPropagation();
                            try {
                              if (tk.subConvId && api.cancelSubagent) await api.cancelSubagent(tk.subConvId);
                              else if (api.cancelAgent) await api.cancelAgent(tk.id === '__live__' ? state.activeTaskId : tk.id);
                              toast(en ? 'Stop requested' : '已请求停止');
                              state._lastTracesFetchAt = 0;
                            } catch (err) {
                              toast(describeApiError(err), true);
                            }
                          },
                        },
                        en ? 'Stop' : '停止',
                      )
                    : null,
                ),
                h('div', { class: 'muse-task-summary', text: tk.summary }),
                h(
                  'div',
                  { class: 'muse-card-meta-row' },
                  h('span', { class: 'muse-task-time', text: formatClockHM(tk.ts) }),
                  Array.isArray(tk.deliverables) && tk.deliverables.some((d) => d.kind === 'doc')
                    ? h('span', {
                        class: 'muse-meta-badge is-doc',
                        text: en
                          ? `${tk.deliverables.filter((d) => d.kind === 'doc').length} doc`
                          : `${tk.deliverables.filter((d) => d.kind === 'doc').length} 份文档`,
                      })
                    : null,
                  Array.isArray(tk.subtasks) && tk.subtasks.length > 0
                    ? h('span', {
                        class: 'muse-meta-badge',
                        text: en ? `${tk.subtasks.length} collab` : `${tk.subtasks.length} 个协作任务`,
                      })
                    : null,
                ),
              ),
            ),
          );
        }
        groupEl.append(headBtn, listWrap);
        feedEl.append(groupEl);
      }
    };

    const cached = Array.isArray(state._cachedTraces) ? state._cachedTraces : null;
    if (cached) {
      renderFeed(cached);
    } else {
      feedEl.append(skeletonList(2));
    }

    if (api.listTraces && (!state._lastTracesFetchAt || Date.now() - state._lastTracesFetchAt > 4000 || !state.running)) {
      state._lastTracesFetchAt = Date.now();
      void api.listTraces({ limit: 30 }).then((res) => {
        const list = Array.isArray(res?.traces) ? res.traces : [];
        state._cachedTraces = list;
        if (feedEl.isConnected) renderFeed(list);
      }).catch(() => {
        if (feedEl.isConnected && !cached) renderFeed([]);
      });
    }
    return wrap;
  }

  if (tab === 'terminal') {
    const en = state.lang === 'en';
    const activeConvId = ctx.identity?.getConversationId ? String(ctx.identity.getConversationId() || '') : '';
    let runs = [];
    let selectedRunId = '__all__';
    let followBottom = true;
    const entryDomMap = new Map(); // runId -> { wrap, outBox, lastStreamEl, lastStreamType, metaEl, cursorEl }

    const statusDot = h('span', { class: 'live-term-dot' });
    const statusBadge = h('span', { class: 'tag', style: { display: 'none' } });
    const stopBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-sm btn-danger',
        style: { display: 'none', padding: '2px 9px', fontSize: '11.5px' },
        onClick: async () => {
          const targetRun = getRunningRun();
          if (!targetRun) return;
          try {
            const resp = await fetch('/api/mirror/script-sandbox/stop', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ runId: targetRun.id }),
            }).then((r) => r.json());
            if (resp?.stopped) toast(en ? 'Stop signal sent' : '已发送停止指令');
            else toast(en ? 'Run already finished' : '脚本已结束');
          } catch {
            toast(en ? 'Could not stop run' : '停止失败，请稍后重试', true);
          }
        },
      },
      icon('stop', 11),
      en ? 'Stop' : '停止',
    );
    const followBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-sm btn-primary',
        title: en ? 'Auto-scroll to latest output line; pauses when you scroll up' : '有新输出时自动滚动到底部；向上翻阅时自动暂停',
        style: { padding: '2px 9px', fontSize: '11.5px' },
        onClick: () => {
          followBottom = !followBottom;
          followBtn.classList.toggle('btn-primary', followBottom);
          if (followBottom) screenEl.scrollTop = screenEl.scrollHeight;
        },
      },
      en ? 'Follow' : '跟随底部',
    );
    const copyBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-sm',
        style: { padding: '2px 9px', fontSize: '11.5px' },
        onClick: async () => {
          const visible = selectedRunId === '__all__' ? runs : runs.filter((r) => r.id === selectedRunId);
          const text = visible.map((r) => {
            const body = (r.chunks && r.chunks.length) ? r.chunks.map((c) => c.text).join('') : (r.output || '');
            return `${r.cmd ? `$ ${r.cmd}\n` : ''}${body}`;
          }).join('\n\n');
          try {
            await navigator.clipboard.writeText(text);
            toast(t('copied'));
          } catch { /* ignore */ }
        },
      },
      icon('copy', 11),
      en ? 'Copy' : '复制',
    );
    const tabsEl = h('div', { class: 'live-term-tabs', style: { display: 'none' } });
    const screenEl = h('div', { class: 'live-term-screen' });

    screenEl.addEventListener('scroll', () => {
      const dist = screenEl.scrollHeight - screenEl.scrollTop - screenEl.clientHeight;
      if (dist > 36 && followBottom) {
        followBottom = false;
        followBtn.classList.remove('btn-primary');
      } else if (dist <= 16 && !followBottom) {
        followBottom = true;
        followBtn.classList.add('btn-primary');
      }
    });

    const getRunningRun = () => {
      if (selectedRunId !== '__all__') {
        const picked = runs.find((r) => r.id === selectedRunId && r.status === 'running');
        if (picked) return picked;
      }
      for (let i = runs.length - 1; i >= 0; i -= 1) {
        if (runs[i].status === 'running') return runs[i];
      }
      return null;
    };

    const formatMeta = (r) => {
      if (r.status === 'running') return en ? 'Running…' : '正在运行…';
      const dur = r.elapsedMs ? ` · ${(r.elapsedMs / 1000).toFixed(1)}s` : '';
      if (r.status === 'stopped' || r.stopped) return en ? `■ Stopped${dur}` : `■ 已停止${dur}`;
      if (r.timedOut) return en ? `✕ Timed out${dur}` : `✕ 已超时${dur}`;
      if (r.ok === false || r.status === 'error') {
        const codeTxt = (r.exitCode !== undefined && r.exitCode !== 0 && r.exitCode !== -1) ? (en ? ` (code ${r.exitCode})` : `（代码 ${r.exitCode}）`) : '';
        return en ? `✕ Exited${codeTxt}${dur}` : `✕ 已退出${codeTxt}${dur}`;
      }
      return en ? `✓ Done${dur}` : `✓ 已完成${dur}`;
    };

    const syncHeaderState = () => {
      const running = getRunningRun();
      statusDot.classList.toggle('is-running', Boolean(running));
      if (running) {
        statusBadge.style.display = '';
        statusBadge.className = 'tag ok';
        statusBadge.textContent = en ? 'Running' : '运行中';
        stopBtn.style.display = '';
      } else {
        statusBadge.style.display = 'none';
        stopBtn.style.display = 'none';
      }
    };

    const renderTabs = () => {
      if (runs.length <= 1) {
        tabsEl.style.display = 'none';
        tabsEl.textContent = '';
        return;
      }
      tabsEl.style.display = '';
      tabsEl.textContent = '';
      tabsEl.append(
        h(
          'button',
          {
            type: 'button',
            class: `live-term-tab${selectedRunId === '__all__' ? ' active' : ''}`,
            onClick: () => {
              selectedRunId = '__all__';
              renderTabs();
              renderScreen();
            },
          },
          en ? 'All' : '全部输出',
        ),
      );
      runs.forEach((r, idx) => {
        tabsEl.append(
          h(
            'button',
            {
              type: 'button',
              class: `live-term-tab${selectedRunId === r.id ? ' active' : ''}`,
              onClick: () => {
                selectedRunId = r.id;
                renderTabs();
                renderScreen();
              },
            },
            r.status === 'running' ? h('span', { class: 'live-term-dot is-running' }) : null,
            `#${idx + 1}`,
          ),
        );
      });
    };

    const stripAnsi = (s) => String(s || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

    const appendChunkToEntry = (domRef, streamName, rawText) => {
      if (!domRef || !rawText) return;
      const cls = streamName === 'stderr' ? 'term-stderr' : 'term-stdout';
      const cleaned = stripAnsi(rawText).replace(/\r\n/g, '\n');
      if (!cleaned) return;
      const ensureLine = () => {
        if (!domRef.curLineEl || domRef.curStreamType !== cls) {
          const sp = h('span', { class: cls });
          domRef.outBox.appendChild(sp);
          domRef.curLineEl = sp;
          domRef.curStreamType = cls;
        }
      };
      let i = 0;
      while (i < cleaned.length) {
        const nextN = cleaned.indexOf('\n', i);
        const nextR = cleaned.indexOf('\r', i);
        let cut = cleaned.length;
        let sep = '';
        if (nextN !== -1 && nextN < cut) { cut = nextN; sep = '\n'; }
        if (nextR !== -1 && nextR < cut) { cut = nextR; sep = '\r'; }
        const seg = cleaned.slice(i, cut);
        if (seg) {
          ensureLine();
          if (domRef.pendingCR) {
            domRef.curLineEl.textContent = seg;
            domRef.pendingCR = false;
          } else {
            domRef.curLineEl.textContent += seg;
          }
        }
        if (sep === '\n') {
          domRef.outBox.appendChild(document.createTextNode('\n'));
          domRef.curLineEl = null;
          domRef.curStreamType = '';
          domRef.pendingCR = false;
          i = cut + 1;
        } else if (sep === '\r') {
          domRef.pendingCR = true;
          i = cut + 1;
        } else {
          break;
        }
      }
    };

    const renderScreen = () => {
      screenEl.textContent = '';
      entryDomMap.clear();
      const visible = selectedRunId === '__all__' ? runs : runs.filter((r) => r.id === selectedRunId);
      if (!visible.length) {
        screenEl.append(
          h('div', {
            class: 'live-term-empty',
            text: en
              ? 'No scripts running yet. Live output will stream right here whenever the assistant runs a script.'
              : '暂无运行中的脚本，助手执行脚本时会在这里实时显示输出。',
          }),
        );
        syncHeaderState();
        return;
      }
      for (const r of visible) {
        const outBox = h('div');
        const cursorEl = r.status === 'running' ? h('span', { class: 'term-cursor' }) : null;
        const metaEl = h('div', { class: 'term-meta-line' }, formatMeta(r), cursorEl);
        const entryWrap = h(
          'div',
          { class: 'term-entry' },
          r.cmd ? h('div', { class: 'term-cmd-line', text: `$ ${r.cmd}` }) : null,
          outBox,
          metaEl,
        );
        const domRef = { wrap: entryWrap, outBox, curLineEl: null, curStreamType: '', pendingCR: false, metaEl, cursorEl };
        if (Array.isArray(r.chunks) && r.chunks.length) {
          for (const c of r.chunks) appendChunkToEntry(domRef, c.stream || 'stdout', String(c.text || ''));
        } else if (r.output) {
          appendChunkToEntry(domRef, 'stdout', String(r.output));
        }
        entryDomMap.set(r.id, domRef);
        screenEl.appendChild(entryWrap);
      }
      syncHeaderState();
      if (followBottom) screenEl.scrollTop = screenEl.scrollHeight;
    };

    const isTerminalStatus = (st) => st === 'done' || st === 'error' || st === 'stopped';
    const isBgAckJson = (txt) => /"jobId"\s*:\s*"/.test(String(txt || '')) && /"status"\s*:\s*"running"/.test(String(txt || ''));

    const mergeIntoRuns = (item) => {
      if (!item) return null;
      const cmd = String(item.cmd || item.scriptCmd || '').trim();
      let out = String(item.output || item.scriptOutput || '');
      if (isBgAckJson(out)) return null;
      if (/McpToolError|MCP_TOOL_ERROR/i.test(out)) out = '';
      const chunks = Array.isArray(item.chunks) ? item.chunks.slice() : [];
      const status = item.status || (item.ok === false ? 'error' : 'done');
      const id = String(item.id || item.runId || item.callId || item.stepId || '');
      if (!cmd && !out && !chunks.length && status !== 'running') return null;

      let existing = id ? runs.find((r) => r.id === id) : null;
      if (!existing && cmd) {
        existing = runs.find((r) => r.cmd === cmd && Math.abs((r.ts || 0) - Number(item.ts || 0)) < 120000);
      }
      if (existing) {
        if (!existing.cmd && cmd) existing.cmd = cmd;
        if (!existing.output && out) existing.output = out;
        if ((!existing.chunks || !existing.chunks.length) && chunks.length) existing.chunks = chunks;
        // Terminal status always wins over stale 'running'; never revert finished -> running
        if (isTerminalStatus(status) || !isTerminalStatus(existing.status)) {
          existing.status = status;
        }
        if (item.ok !== undefined) existing.ok = Boolean(item.ok);
        if (item.elapsedMs) existing.elapsedMs = Number(item.elapsedMs);
        if (item.exitCode !== undefined) existing.exitCode = Number(item.exitCode);
        if (item.stopped) existing.stopped = true;
        if (item.timedOut) existing.timedOut = true;
        return existing;
      }
      const rec = {
        id: id || `term-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        sessionId: String(item.sessionId || activeConvId || ''),
        language: String(item.language || item.scriptLang || 'bash'),
        cmd,
        output: out,
        chunks,
        lastChunkSeq: Number(item.lastChunkSeq || chunks.length || 0),
        status,
        ok: item.ok !== undefined ? Boolean(item.ok) : (status !== 'error' && status !== 'stopped'),
        exitCode: item.exitCode !== undefined ? Number(item.exitCode) : 0,
        elapsedMs: Number(item.elapsedMs || item.durationMs || 0),
        stopped: Boolean(item.stopped),
        timedOut: Boolean(item.timedOut),
        ts: Number(item.ts || Date.now()),
      };
      runs.push(rec);
      return rec;
    };

    const loadRuns = async () => {
      runs = [];
      let fetchOk = false;
      let serverLiveIds = new Set();
      let serverLogsById = new Map();
      try {
        const q = activeConvId ? `?sessionId=${encodeURIComponent(activeConvId)}` : '';
        let res = await fetch(`/api/mirror/sandbox/terminal${q}`, { credentials: 'same-origin' }).then((r) => r.json());
        let logs = Array.isArray(res?.logs) ? res.logs : (Array.isArray(res?.runs) ? res.runs : []);
        let live = Array.isArray(res?.live) ? res.live : [];
        if (!logs.length && !live.length && activeConvId) {
          res = await fetch('/api/mirror/sandbox/terminal', { credentials: 'same-origin' }).then((r) => r.json());
          logs = Array.isArray(res?.logs) ? res.logs : (Array.isArray(res?.runs) ? res.runs : []);
          live = Array.isArray(res?.live) ? res.live : [];
        }
        fetchOk = Boolean(res?.ok !== false);
        serverLiveIds = new Set(live.map((lv) => String(lv?.id || '')).filter(Boolean));
        logs.forEach((l) => {
          if (l?.id) serverLogsById.set(String(l.id), l);
        });
        // Prefer authoritative run-* records before legacy call_* records
        const orderedLogs = [
          ...logs.filter((l) => String(l?.id || '').startsWith('run-')),
          ...logs.filter((l) => !String(l?.id || '').startsWith('run-')),
        ];
        orderedLogs.forEach((l) => {
          if (isBgAckJson(l?.output)) return;
          if (!(state._completedTermIds instanceof Set)) state._completedTermIds = new Set();
          if (l?.id) state._completedTermIds.add(String(l.id));
          mergeIntoRuns({ ...l, status: l.ok === false ? 'error' : 'done' });
        });
        live.forEach((lv) => mergeIntoRuns({ ...lv, status: 'running' }));
      } catch { /* fallback to in-memory state */ }

      // Reconcile stale in-memory running items against authoritative backend state
      if (fetchOk && Array.isArray(state.liveTerminalRuns)) {
        const nowMs = Date.now();
        if (!(state._completedTermIds instanceof Set)) state._completedTermIds = new Set();
        for (const mr of state.liveTerminalRuns) {
          if (!mr || mr.status !== 'running') continue;
          const mid = String(mr.id || '');
          const matchLog = mid ? serverLogsById.get(mid) : null;
          if (matchLog) {
            mr.status = matchLog.ok === false ? 'error' : 'done';
            mr.ok = matchLog.ok !== false;
            if (matchLog.durationMs && !mr.elapsedMs) mr.elapsedMs = Number(matchLog.durationMs);
            state._completedTermIds.add(mid);
          } else if (mid && !serverLiveIds.has(mid) && (serverLiveIds.size === 0 || (nowMs - Number(mr.ts || 0)) > 2000)) {
            mr.status = 'done';
            state._completedTermIds.add(mid);
          }
        }
      }

      const memLive = Array.isArray(state.liveTerminalRuns)
        ? state.liveTerminalRuns.filter((r) => !activeConvId || !r.sessionId || r.sessionId === activeConvId)
        : [];
      memLive.forEach((r) => {
        if (fetchOk && serverLiveIds.size === 0 && r.status === 'running') {
          r.status = 'done';
        }
        mergeIntoRuns(r);
      });

      const focusSteps = Array.isArray(state._terminalFocusSteps) ? state._terminalFocusSteps : [];
      focusSteps.forEach((st) => {
        if (!st || isBgAckJson(st.scriptOutput)) return;
        const stCmd = String(st.scriptCmd || '').trim();
        if (fetchOk && stCmd && runs.some((r) => r.cmd === stCmd && String(r.id || '').startsWith('run-'))) return;
        let stepSt = st.status === 'error' ? 'error' : (st.status === 'running' ? 'running' : 'done');
        if (fetchOk && serverLiveIds.size === 0 && stepSt === 'running') stepSt = 'done';
        mergeIntoRuns({
          id: st.stepId || st.callId,
          cmd: stCmd,
          output: st.scriptOutput || '',
          language: st.scriptLang || 'bash',
          status: stepSt,
          ok: st.status !== 'error',
          ts: st.ts || 0,
        });
      });

      runs.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
      if (selectedRunId !== '__all__' && !runs.some((r) => r.id === selectedRunId)) {
        selectedRunId = '__all__';
      }
      if (!screenEl.isConnected) return;
      renderTabs();
      renderScreen();
    };

    state._termOnEvent = (kind, runObj, chunkItem) => {
      if (!screenEl.isConnected) {
        state._termOnEvent = null;
        return;
      }
      if (kind === 'start') {
        const prevSelected = runs.find((r) => r.id === selectedRunId);
        mergeIntoRuns(runObj);
        runs.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
        if (selectedRunId !== '__all__' && prevSelected && isTerminalStatus(prevSelected.status)) {
          selectedRunId = runObj.id;
        }
        renderTabs();
        renderScreen();
      } else if (kind === 'chunk' && chunkItem) {
        const rec = mergeIntoRuns(runObj);
        if (!rec) return;
        let domRef = entryDomMap.get(rec.id);
        if (!domRef) {
          renderTabs();
          renderScreen();
          return;
        }
        appendChunkToEntry(domRef, chunkItem.stream || 'stdout', String(chunkItem.text || ''));
        if (followBottom) screenEl.scrollTop = screenEl.scrollHeight;
      } else if (kind === 'done') {
        const rec = mergeIntoRuns(runObj);
        const doneStatus = runObj?.stopped ? 'stopped' : (runObj?.ok === false ? 'error' : 'done');
        if (rec) {
          rec.status = doneStatus;
          if (runObj?.cmd) {
            for (const other of runs) {
              if (other && other.status === 'running' && (other.id === rec.id || other.cmd === runObj.cmd)) {
                other.status = doneStatus;
              }
            }
          }
        }
        screenEl.querySelectorAll('.term-cursor').forEach((el) => el.remove());
        renderScreen();
        renderTabs();
        syncHeaderState();
      }
    };

    void loadRuns();
    wrap.append(
      h(
        'div',
        { class: 'live-term-card' },
        h(
          'div',
          { class: 'live-term-header' },
          h(
            'div',
            { class: 'live-term-title-group' },
            statusDot,
            h('span', { class: 'list-row-title', text: en ? 'Live Terminal' : '实时终端' }),
            statusBadge,
          ),
          h(
            'div',
            { class: 'live-term-controls' },
            stopBtn,
            followBtn,
            copyBtn,
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-sm',
                style: { padding: '2px 7px' },
                title: en ? 'Refresh' : '刷新',
                onClick: () => void loadRuns(),
              },
              icon('refresh', 12),
            ),
          ),
        ),
        tabsEl,
        screenEl,
      ),
    );
    return wrap;
  }

  if (tab === 'approvals') {
    const en = state.lang === 'en';
    const box = h('div', { class: 'list-stack' }, skeletonList(3));
    const renderItems = () => {
      box.textContent = '';
      if (state.pendingSandbox.length) {
        for (const req of state.pendingSandbox) {
          box.append(
            h(
              'div',
              { class: 'inline-card' },
              h('div', { class: 'inline-card-title' }, icon('shield', 15), req.reason || t('sandboxRequestTitle')),
              h('div', { class: 'inline-card-body', text: req.url || req.host || req.detail || '' }),
              h(
                'div',
                { class: 'inline-card-actions' },
                h('button', { class: 'btn btn-primary btn-sm', onClick: () => void approveSandboxReq(req.requestId) }, t('approve')),
                h('button', { class: 'btn btn-sm', onClick: () => void denySandboxReq(req.requestId) }, t('deny')),
              ),
            ),
          );
        }
      }
      if (state.pendingApprovals.length) {
        for (const ap of state.pendingApprovals) {
          box.append(
            h(
              'div',
              { class: 'inline-card' },
              h('div', { class: 'inline-card-title' }, icon('shield', 15), ap.title || t('actionApproval')),
              h('div', { class: 'inline-card-body', text: ap.detail || ap.reason || '' }),
              h(
                'div',
                { class: 'inline-card-actions' },
                h('button', { class: 'btn btn-primary btn-sm', onClick: () => void decideActionApproval(ap.id, true) }, t('approve')),
                h('button', { class: 'btn btn-sm', onClick: () => void decideActionApproval(ap.id, false) }, t('deny')),
              ),
            ),
          );
        }
      }
      const scope = state.inspectorScope === 'all' ? 'all' : 'current';
      const curConvId = String((state.pendingNewChat && state.pendingNewChat.id) || state.activeThreadId || (ctx.identity?.getConversationId ? ctx.identity.getConversationId() : '') || '');
      const pendingMemApprovals = (Array.isArray(state.approvals) ? state.approvals : []).filter((a) => {
        if (!a || a.status !== 'pending') return false;
        if (scope === 'current') {
          return String(a.conversationId || a.sessionId || '') === curConvId;
        }
        return true;
      });
      for (const ap of pendingMemApprovals) {
        const isFirstMcp = ap.kind === 'mcp_tool_call' && ap.mcpPolicy === 'first_confirm';
        const allowCategory = Boolean(!isFirstMcp && ap.category && ap.category !== 'sandbox' && ap.allowTurnGrant !== false);
        const catTagText = en ? (ap.categoryLabelEn || ap.category || '') : (ap.categoryLabel || '');
        const decide = async (decision) => {
          try {
            const res = await api.resolveApproval(ap.id, decision);
            const autoIds = new Set(Array.isArray(res?.autoApprovedIds) ? res.autoApprovedIds : []);
            state.approvals = (state.approvals || []).map((x) => {
              if (!x) return x;
              if (x.id === ap.id) return { ...x, status: decision === 'rejected' ? 'rejected' : 'approved' };
              if (autoIds.has(x.id)) return { ...x, status: 'approved' };
              return x;
            });
            if (decision === 'approve_turn') {
              toast(en ? 'Allowed this category for this session' : `本轮对话已允许「${ap.categoryLabel || '此类操作'}」`);
            } else {
              toast(decision === 'approved' ? (en ? 'Approved' : '已批准') : (en ? 'Rejected' : '已拒绝'));
            }
            renderItems();
            if (ctx.renderChatMessagesOnly) ctx.renderChatMessagesOnly();
            if (ctx.renderTopbar) ctx.renderTopbar();
            if (ctx.renderInspector) ctx.renderInspector();
          } catch (err) {
            toast(describeApiError(err), true);
          }
        };
        box.append(
          h(
            'div',
            { class: 'inline-card', 'data-approval-id': ap.id },
            h(
              'div',
              { class: 'inline-card-title', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              icon('shield', 15),
              h('span', { text: ap.title || (en ? 'Approval Required' : '需要你的确认') }),
              catTagText ? h('span', { class: 'tag', text: catTagText }) : null,
            ),
            h('div', { class: 'inline-card-body', text: ap.summary || ap.reason || ap.content || '' }),
            h(
              'div',
              { class: 'inline-card-actions', style: { flexWrap: 'wrap' } },
              h(
                'button',
                { class: 'btn btn-primary btn-sm', onClick: () => void decide('approved') },
                isFirstMcp ? (en ? 'Allow for This Chat' : '允许（本轮放行此连接器）') : (en ? 'Allow Once' : '仅本次允许'),
              ),
              allowCategory
                ? h('button', { class: 'btn btn-sm', onClick: () => void decide('approve_turn') }, en ? 'Allow Category This Chat' : '本轮对话允许此类操作')
                : null,
              h('button', { class: 'btn btn-sm', onClick: () => void decide('rejected') }, t('deny')),
            ),
          ),
        );
      }
      // RL-01: Always enforce manual approval silently (no developer notice card in user UI)
      try {
        localStorage.removeItem('mio_auto_approve');
        localStorage.removeItem('mio_sandbox_auto_approve');
      } catch { /* ignore */ }
      if (!state.pendingSandbox.length && !state.pendingApprovals.length && !pendingMemApprovals.length) {
        const scope = state.inspectorScope === 'all' ? 'all' : 'current';
        box.append(
          emptyState(
            'shield',
            scope === 'current'
              ? (en ? 'No pending approvals in this chat' : '当前会话暂无待审批事项')
              : (t('noPendingApprovals') || (en ? 'No pending approvals' : '暂无待审批事项')),
            en ? 'Confirmations for browser actions or memory updates will appear here.' : '需要你确认的浏览器启动、记忆变更或关键操作会显示在这里。',
          ),
        );
      }
    };
    const load = async () => {
      if (api.listApprovals) {
        try {
          const res = await api.listApprovals();
          state.approvals = Array.isArray(res?.approvals) ? res.approvals : [];
        } catch { /* keep existing cached state.approvals */ }
      }
      if (box.isConnected) renderItems();
    };
    renderItems();
    void load();
    wrap.append(box);
    return wrap;
  }

  if (tab === 'docs') {
    const en = state.lang === 'en';
    const box = h('div', { class: 'list-stack' }, skeletonList(3));
    let activeDoc = state.activeInspectorDoc || null;
    let editMode = false;
    state.docsScope = state.inspectorScope === 'all' ? 'all' : 'current';

    const renderDocReader = async (docMeta) => {
      ctx.syncInspectorToolbar?.();
      box.textContent = '';
      box.append(skeletonList(2));
      const docId = docMeta.id || docMeta.docId || docMeta.name || docMeta.path || '';
      const docName = docMeta.title || docMeta.name || docMeta.path || docId || 'document.md';
      let content = '';
      let baseRevision = docMeta.revision || 0;
      let promotedToVault = Boolean(docMeta.promotedToVault);
      let updatedAt = docMeta.updatedAt || null;
      let tempPath = docMeta.tempPath || '';
      let exportOpen = false;
      let moreOpen = false;
      try {
        const res = await api.readDoc(docId);
        const docObj = res?.doc || res || {};
        content = typeof docObj.content === 'string' ? docObj.content : (docObj.text || '');
        if (typeof docObj.revision === 'number') baseRevision = docObj.revision;
        if (typeof docObj.promotedToVault === 'boolean') promotedToVault = docObj.promotedToVault;
        if (docObj.updatedAt) updatedAt = docObj.updatedAt;
        if (docObj.tempPath) tempPath = String(docObj.tempPath);
      } catch (err) {
        content = describeApiError(err);
      }
      box.textContent = '';
      const editorEl = h('textarea', {
        class: 'textarea doc-inline-editor',
        rows: 18,
        value: content,
      });
      const previewEl = h('div', { class: 'doc-inline-preview md-body' }, renderMarkdown(content || (en ? '*(Empty document)*' : '*（空文档）*')));
      const bodySlot = h('div', { class: 'doc-inline-body' }, editMode ? editorEl : previewEl);
      const navRow = h('div', { class: 'doc-reader-nav-row' });
      const titleRow = h('div', { class: 'doc-reader-title-row' });

      const downloadMd = () => {
        const blob = new Blob([editorEl.value || ''], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const fname = String(docName || 'document.md').split('/').pop() || 'document.md';
        a.download = /\.(md|markdown|txt)$/i.test(fname) ? fname : `${fname}.md`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      };

      const exportPdf = () => {
        const w = window.open('', '_blank', 'width=860,height=920');
        if (!w) return;
        const docTitle = String(docName || 'MioAgent Document');
        w.document.title = docTitle;
        w.document.head.textContent = '';
        const metaCharset = w.document.createElement('meta');
        metaCharset.setAttribute('charset', 'utf-8');
        const titleEl = w.document.createElement('title');
        titleEl.textContent = docTitle;
        const styleEl = w.document.createElement('style');
        styleEl.textContent = 'body{font-family:system-ui,-apple-system,sans-serif;max-width:740px;margin:36px auto;padding:0 24px;color:#2c2a27;background:#fff;line-height:1.7}h1,h2,h3{color:#1f1d1a}table{border-collapse:collapse;width:100%;margin:14px 0}th,td{border:1px solid #ddd6ca;padding:8px 10px;text-align:left}pre{background:#f7f4ee;padding:12px;border-radius:8px;overflow:auto}';
        w.document.head.append(metaCharset, titleEl, styleEl);
        w.document.body.textContent = '';
        const h1El = w.document.createElement('h1');
        h1El.textContent = docTitle;
        const cloned = w.document.importNode(previewEl, true);
        w.document.body.append(h1El, cloned);
        w.focus();
        setTimeout(() => w.print(), 250);
      };

      const renderHeader = () => {
        navRow.textContent = '';
        navRow.append(
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-sm doc-back-btn',
              onClick: () => {
                activeDoc = null;
                state.activeInspectorDoc = null;
                editMode = false;
                ctx.syncInspectorToolbar?.();
                void loadList();
              },
            },
            en ? '← Back' : '← 返回',
          ),
        );

        const actions = h('div', { class: 'doc-reader-actions' });
        if (editMode) {
          actions.append(
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-sm',
                onClick: () => {
                  editorEl.value = content;
                  editMode = false;
                  bodySlot.textContent = '';
                  previewEl.textContent = '';
                  previewEl.append(renderMarkdown(content || ''));
                  bodySlot.append(previewEl);
                  renderHeader();
                },
              },
              en ? 'Cancel' : '取消',
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-primary btn-sm',
                onClick: async () => {
                  try {
                    const saved = await api.saveDoc(docId, { baseRevision, content: editorEl.value });
                    if (typeof saved?.doc?.revision === 'number') baseRevision = saved.doc.revision;
                    if (saved?.doc?.updatedAt) updatedAt = saved.doc.updatedAt;
                    if (saved?.doc?.tempPath) tempPath = String(saved.doc.tempPath);
                    content = editorEl.value;
                    editMode = false;
                    bodySlot.textContent = '';
                    previewEl.textContent = '';
                    previewEl.append(renderMarkdown(content || ''));
                    bodySlot.append(previewEl);
                    renderHeader();
                    toast(t('saved'));
                  } catch (err) {
                    toast(describeApiError(err), true);
                  }
                },
              },
              en ? 'Save' : '保存',
            ),
          );
        } else {
          actions.append(
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-sm',
                onClick: () => {
                  exportOpen = false;
                  moreOpen = false;
                  editMode = true;
                  bodySlot.textContent = '';
                  bodySlot.append(editorEl);
                  renderHeader();
                },
              },
              en ? 'Edit' : '编辑',
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-sm',
                title: en ? 'Copy Markdown' : '复制 Markdown',
                onClick: async () => {
                  try {
                    await navigator.clipboard.writeText(editorEl.value || '');
                    toast(t('copied'));
                  } catch { /* ignore */ }
                },
              },
              icon('copy', 13),
            ),
            h(
              'div',
              { class: 'doc-menu-wrap' },
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-sm',
                  onClick: (ev) => {
                    ev.stopPropagation();
                    moreOpen = false;
                    exportOpen = !exportOpen;
                    renderHeader();
                  },
                },
                en ? 'Export ▾' : '导出 ▾',
              ),
              exportOpen
                ? h(
                    'div',
                    { class: 'doc-menu-pop' },
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'doc-menu-item',
                        onClick: () => {
                          exportOpen = false;
                          renderHeader();
                          downloadMd();
                        },
                      },
                      en ? 'Markdown (.md)' : '下载 Markdown',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'doc-menu-item',
                        onClick: () => {
                          exportOpen = false;
                          renderHeader();
                          exportPdf();
                        },
                      },
                      en ? 'Print / PDF' : '打印 / 导出 PDF',
                    ),
                  )
                : null,
            ),
            h(
              'div',
              { class: 'doc-menu-wrap' },
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-sm',
                  title: en ? 'More actions' : '更多操作',
                  onClick: (ev) => {
                    ev.stopPropagation();
                    exportOpen = false;
                    moreOpen = !moreOpen;
                    renderHeader();
                  },
                },
                '⋯',
              ),
              moreOpen
                ? h(
                    'div',
                    { class: 'doc-menu-pop' },
                    !promotedToVault
                      ? h(
                          'button',
                          {
                            type: 'button',
                            class: 'doc-menu-item',
                            onClick: async () => {
                              moreOpen = false;
                              renderHeader();
                              try {
                                const pr = await api.promoteDoc(docId);
                                if (pr?.ok) {
                                  promotedToVault = true;
                                  renderHeader();
                                  toast(en ? 'Saved to Library' : '已保存到长期资料库');
                                } else {
                                  toast(en ? 'Save failed' : '转存失败', true);
                                }
                              } catch (err) {
                                toast(describeApiError(err), true);
                              }
                            },
                          },
                          en ? 'Save to Library' : '保存到长期资料库',
                        )
                      : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'doc-menu-item is-danger',
                        onClick: async () => {
                          moreOpen = false;
                          renderHeader();
                          if (!window.confirm(en ? `Delete "${docName}"?` : `确定删除文档「${docName}」吗？`)) return;
                          try {
                            await api.deleteDoc(docId);
                            toast(en ? 'Deleted' : '已删除');
                            activeDoc = null;
                            state.activeInspectorDoc = null;
                            editMode = false;
                            void loadList();
                          } catch (err) {
                            toast(describeApiError(err), true);
                          }
                        },
                      },
                      en ? 'Delete document' : '删除文档',
                    ),
                  )
                : null,
            ),
          );
        }
        navRow.append(actions);

        titleRow.textContent = '';
        titleRow.append(
          h('div', { class: 'doc-reader-title', title: docName, text: docName }),
          h(
            'div',
            { class: 'doc-reader-meta' },
            updatedAt ? h('span', { class: 'list-row-sub', text: formatTime(updatedAt) }) : null,
            h('span', {
              class: `tag ${promotedToVault ? 'ok' : ''}`,
              text: promotedToVault
                ? (en ? 'In Library' : '已存长期资料库')
                : (tempPath ? (en ? 'Temp space' : '会话临时空间') : (en ? 'Workspace doc' : '工作区文档')),
            }),
          ),
        );
      };

      renderHeader();
      box.append(
        h('div', { class: 'doc-reader-header' }, navRow, titleRow),
        bodySlot,
      );
    };

    const loadList = async () => {
      if (activeDoc) {
        await renderDocReader(activeDoc);
        return;
      }
      ctx.syncInspectorToolbar?.();
      const scope = state.inspectorScope === 'all' ? 'all' : 'current';
      state.docsScope = scope;
      box.textContent = '';
      box.append(skeletonList(3));
      try {
        const res = await api.listDocs(state.activeThreadId, scope);
        const docs = Array.isArray(res?.docs) ? res.docs : Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
        box.textContent = '';
        const newDocBtn = h(
          'button',
          {
            class: 'btn btn-primary btn-sm',
            onClick: () => {
              const name = window.prompt(en ? 'New document filename (e.g. notes.md):' : '新建文档名称（如 notes.md）：', 'notes.md');
              if (!name || !name.trim()) return;
              void api.createDoc({ title: name.trim(), filename: name.trim(), conversationId: state.activeThreadId, content: `# ${name.trim()}\n\n` }).then((created) => {
                const d = created?.doc || created || {};
                activeDoc = { id: d.id || d.docId || name.trim(), name: d.title || name.trim(), title: d.title || name.trim(), tempPath: d.tempPath || '' };
                state.activeInspectorDoc = activeDoc;
                editMode = true;
                void renderDocReader(activeDoc);
              }).catch((err) => toast(describeApiError(err), true));
            },
          },
          icon('plus', 13),
          en ? 'New Doc' : '新建文档',
        );
        box.append(
          h('div', { class: 'doc-scope-row' }, newDocBtn),
        );
        if (!docs.length) {
          box.append(
            emptyState(
              'doc',
              scope === 'current'
                ? (en ? 'No docs in this chat yet' : '当前会话暂无文档')
                : t('noDocs'),
              scope === 'current'
                ? (en ? 'Docs generated in this conversation will appear here and sync to temp space.' : '本会话生成的文档会显示在此处并同步至临时空间，也可切换「全部」查看历史文档。')
                : t('noDocsDesc'),
            ),
          );
          return;
        }
        for (const d of docs) {
          const name = d.name || d.path || d.title || 'untitled.md';
          box.append(
            h(
              'div',
              {
                class: 'card doc-list-card clickable-card',
                onClick: () => {
                  activeDoc = { ...d, name };
                  state.activeInspectorDoc = activeDoc;
                  editMode = false;
                  void renderDocReader(activeDoc);
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 } },
                icon('doc', 16),
                h(
                  'div',
                  { class: 'list-row-main', style: { minWidth: 0 } },
                  h('div', { class: 'list-row-title', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, text: name }),
                  h(
                    'div',
                    { class: 'list-row-sub' },
                    d.updatedAt ? formatTime(d.updatedAt) : '',
                    d.promotedToVault ? (en ? ' · In Library' : ' · 已入长期库') : '',
                  ),
                ),
                h('span', { class: 'tag', text: en ? 'Open' : '阅读' }),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'icon-btn doc-row-del-btn',
                    title: en ? 'Delete' : '删除',
                    onClick: async (ev) => {
                      ev.stopPropagation();
                      const did = d.id || d.docId || name;
                      if (!window.confirm(en ? `Delete "${name}"?` : `确定删除文档「${name}」吗？`)) return;
                      try {
                        await api.deleteDoc(did);
                        toast(en ? 'Deleted' : '已删除');
                        void loadList();
                      } catch (err) {
                        toast(describeApiError(err), true);
                      }
                    },
                  },
                  icon('x', 13),
                ),
              ),
            ),
          );
        }
      } catch (err) {
        box.textContent = '';
        box.append(emptyState('doc', t('noDocs'), describeApiError(err)));
      }
    };
    void loadList();
    wrap.append(box);
    return wrap;
  }
  return wrap;
}

function openDocModal(doc, docId, ctx) {
  const { api, state, t, toast, openModal, closeModal } = ctx;
  const en = state.lang === 'en';
  const title = doc?.title || doc?.name || docId || 'Document';
  const ext = String(title).toLowerCase().split('.').pop() || '';
  const rawText = String(doc?.content || '');
  let baseRevision = doc?.revision ?? 0;

  const isMd = ext === 'md' || ext === 'markdown' || !title.includes('.');
  const isCsv = ext === 'csv';
  const isImage = ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext);
  const isPdf = ext === 'pdf';
  const isCode = ['json', 'yaml', 'yml', 'py', 'js', 'ts', 'tsx', 'jsx', 'html', 'css', 'sh', 'sql', 'xml'].includes(ext);

  const downloadDoc = () => {
    const blob = new Blob([contentArea.value], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = title;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  };

  const contentArea = h('textarea', { class: 'textarea', style: { minHeight: '280px', fontFamily: 'var(--font-mono)' } });
  contentArea.value = rawText;

  const previewHost = h('div', { style: { maxHeight: '52vh', overflowY: 'auto', padding: '12px', border: '1px solid var(--border)', borderRadius: '8px', background: 'var(--bg-card)' } });
  let mode = isMd || isCsv || isImage || isPdf ? 'preview' : 'raw';

  const isSafeAssetUrl = (u) => {
    const s = String(u || '').trim();
    if (!s || s.length > 4096) return false;
    if (s.startsWith('/') && !s.startsWith('//')) return true;
    try {
      const parsed = new URL(s);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'blob:';
    } catch {
      return false;
    }
  };
  const safeDocUrl = isSafeAssetUrl(doc?.url) ? String(doc.url).trim() : '';

  const renderPreview = () => {
    previewHost.textContent = '';
    if (isImage && safeDocUrl) {
      previewHost.append(h('img', { src: safeDocUrl, alt: title, referrerpolicy: 'no-referrer', style: { maxWidth: '100%', borderRadius: '6px' } }));
    } else if (isPdf && safeDocUrl) {
      const pdfWrap = h('div', { class: 'list-stack' });
      if (safeDocUrl.startsWith('/')) {
        pdfWrap.append(
          h('iframe', {
            src: safeDocUrl,
            title,
            style: { width: '100%', height: '48vh', border: '1px solid var(--border)', borderRadius: '6px', background: '#fff' },
          }),
        );
      } else {
        pdfWrap.append(h('div', { class: 'muted-note', text: en ? 'External PDF preview available in new tab.' : '外部 PDF 文档请在新标签页查看。' }));
      }
      pdfWrap.append(
        h('a', { class: 'btn btn-primary btn-sm', href: safeDocUrl, target: '_blank', rel: 'noopener noreferrer', style: { width: 'fit-content' } }, en ? 'Open PDF' : '打开 PDF'),
      );
      previewHost.append(pdfWrap);
    } else if (isCsv) {
      const rows = contentArea.value.trim().split(/\r?\n/).slice(0, 100).map((line) => line.split(','));
      if (rows.length) {
        const tbl = h('table', { class: 'csv-preview-table' });
        const thead = h('thead', {}, h('tr', {}, ...rows[0].map((c) => h('th', { text: c.trim() }))));
        const tbody = h('tbody', {}, ...rows.slice(1).map((r) => h('tr', {}, ...r.map((c) => h('td', { text: c.trim() })))));
        tbl.append(thead, tbody);
        previewHost.append(tbl);
      }
    } else if (isCode) {
      const codeLines = contentArea.value.split(/\r?\n/);
      const numbered = codeLines.map((ln, idx) => `${String(idx + 1).padStart(3, ' ')} | ${ln}`).join('\n');
      previewHost.append(
        h('div', { class: 'field-row', style: { marginBottom: '6px' } }, h('span', { class: 'tag', text: ext.toUpperCase() }), h('span', { class: 'list-row-sub', text: `${codeLines.length} lines` })),
        h('pre', { style: { margin: 0, fontFamily: 'var(--font-mono)', fontSize: '12.5px', whiteSpace: 'pre-wrap', lineHeight: '1.55' }, text: numbered }),
      );
    } else {
      previewHost.append(renderMarkdown(contentArea.value));
    }
  };

  const previewTabBtn = h('button', {
    class: 'btn btn-sm',
    text: en ? 'Preview' : '预览',
    onClick: () => {
      mode = 'preview';
      syncMode();
    },
  });
  const rawTabBtn = h('button', {
    class: 'btn btn-sm',
    text: en ? 'Source' : '源码',
    onClick: () => {
      mode = 'raw';
      syncMode();
    },
  });
  const toggleBtn = h('span', { class: 'field-row', style: { gap: '4px' } }, previewTabBtn, rawTabBtn);

  const syncMode = () => {
    if (mode === 'preview') {
      renderPreview();
      previewHost.style.display = '';
      contentArea.style.display = 'none';
      previewTabBtn.classList.add('btn-primary');
      rawTabBtn.classList.remove('btn-primary');
    } else {
      previewHost.style.display = 'none';
      contentArea.style.display = '';
      rawTabBtn.classList.add('btn-primary');
      previewTabBtn.classList.remove('btn-primary');
    }
  };
  syncMode();

  openModal(
    title,
    h(
      'div',
      { class: 'list-stack' },
      h('div', { class: 'field-row' }, toggleBtn, h('button', { class: 'btn btn-sm', onClick: downloadDoc }, icon('download', 13), t('download'))),
      previewHost,
      contentArea,
      h(
        'div',
        { class: 'field-row' },
        h(
          'button',
          {
            class: 'btn btn-primary',
            onClick: async () => {
              try {
                const res = await api.saveDoc(docId, { baseRevision, content: contentArea.value });
                baseRevision = res?.revision ?? baseRevision + 1;
                toast(t('saved'));
                closeModal();
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          icon('check', 14),
          t('save'),
        ),
        h('button', { class: 'btn', onClick: closeModal }, t('close')),
      ),
    ),
  );
}

function openTraceModal(trace, taskId, ctx) {
  const { state, t, openModal } = ctx;
  const spans = Array.isArray(trace?.spans) ? trace.spans : [];
  const en = state.lang === 'en';
  const tw = state.lang === 'zh-TW';
  const fmtDur = (ms) => {
    if (ms == null) return '';
    const sec = Number(ms) / 1000;
    return en ? `${sec.toFixed(1)}s` : `${sec.toFixed(1)} 秒`;
  };
  const fmtStatus = (st) => {
    const s = String(st || '').toLowerCase();
    if (s === 'done' || s === 'completed' || s === 'ok') return t('done');
    if (s === 'error' || s === 'failed') return en ? 'Failed' : tw ? '執行失敗' : '执行失败';
    if (s === 'running' || s === 'active') return t('running');
    return st || (en ? 'Unknown' : '未知');
  };
  const fmtSpanTitle = (sp) => {
    const raw = String(sp.name || sp.kind || sp.type || '');
    if (raw === 'task.execute') return en ? 'Task Execution' : tw ? '任務執行' : '任务执行';
    if (raw === 'subagent') return en ? 'Delegate Sub-task' : tw ? '委派子任務' : '委派子任务';
    if (raw === 'wait_agent') return en ? 'Wait for Sub-task' : tw ? '等待子任務結果' : '等待子任务结果';
    if (raw.startsWith('mcp__sys__docs__')) return en ? 'Workspace Document' : tw ? '工作區文件操作' : '工作区文档操作';
    if (raw.startsWith('mcp__sys__browser__')) return en ? 'Cloud Browser' : tw ? '雲端瀏覽器操作' : '云端浏览器操作';
    if (raw.startsWith('mcp__sys__curl__')) return en ? 'Web Fetch' : tw ? '網頁內容讀取' : '网页内容读取';
    if (raw.startsWith('mcp__usr__')) return en ? 'External Connector' : tw ? '呼叫外部連接器' : '调用外部连接器';
    if (raw.startsWith('list_mcp_')) return en ? 'List Tools' : tw ? '查詢工具資源' : '查询工具资源';
    return raw || (en ? 'Step' : tw ? '執行步驟' : '执行步骤');
  };
  const summaryText = en
    ? `Status: ${fmtStatus(trace?.status)} · ${spans.length} steps`
    : tw
      ? `狀態：${fmtStatus(trace?.status)} · 共 ${spans.length} 步`
      : `状态：${fmtStatus(trace?.status)} · 共 ${spans.length} 步`;

  openModal(
    t('traceTitle'),
    h(
      'div',
      { class: 'list-stack' },
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'list-row-sub', text: summaryText }),
      ),
      ...spans.slice(0, 30).map((sp) => {
        const hasTech = Boolean(sp.detail || sp.error || sp.name);
        return h(
          'div',
          { class: 'list-row' },
          h(
            'div',
            { class: 'list-row-main' },
            h('div', { class: 'list-row-title', text: fmtSpanTitle(sp) }),
            hasTech
              ? h(
                  'details',
                  { style: { marginTop: '4px', fontSize: '12px', color: 'var(--ink-soft)' } },
                  h('summary', { style: { cursor: 'pointer', userSelect: 'none' }, text: t('techDetails') }),
                  h(
                    'div',
                    { style: { marginTop: '4px', wordBreak: 'break-all', fontFamily: 'var(--font-mono)', fontSize: '11.5px' } },
                    `${sp.kind ? `[${sp.kind}] ` : ''}${sp.name || ''}${sp.detail ? `\n${String(sp.detail)}` : ''}${sp.error ? `\n${String(sp.error)}` : ''}`,
                  ),
                )
              : null,
          ),
          sp.durationMs != null ? h('span', { class: 'tag', text: fmtDur(sp.durationMs) }) : null,
        );
      }),
    ),
  );
}

/* ==========================================================================
   Claude-Style Circular Quota Ring (DeepSeek Equivalent Token Gauge)
   ========================================================================== */
export function buildQuotaRing(quota, size = 76) {
  const pct = quota && typeof quota.remainingPercent === 'number' ? Math.max(0, Math.min(100, quota.remainingPercent)) : 100;
  const r = (size - 10) / 2;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - pct / 100);
  const svgNS = 'http://www.w3.org/2000/svg';

  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('class', 'quota-ring-svg');

  const bg = document.createElementNS(svgNS, 'circle');
  bg.setAttribute('cx', String(size / 2));
  bg.setAttribute('cy', String(size / 2));
  bg.setAttribute('r', String(r));
  bg.setAttribute('fill', 'none');
  bg.setAttribute('stroke', 'var(--border)');
  bg.setAttribute('stroke-width', '6');

  const fg = document.createElementNS(svgNS, 'circle');
  fg.setAttribute('cx', String(size / 2));
  fg.setAttribute('cy', String(size / 2));
  fg.setAttribute('r', String(r));
  fg.setAttribute('fill', 'none');
  fg.setAttribute('stroke', 'var(--accent)');
  fg.setAttribute('stroke-width', '6');
  fg.setAttribute('stroke-linecap', 'round');
  fg.setAttribute('stroke-dasharray', String(circ.toFixed(2)));
  fg.setAttribute('stroke-dashoffset', String(offset.toFixed(2)));
  fg.setAttribute('transform', `rotate(-90 ${size / 2} ${size / 2})`);

  svg.append(bg, fg);
  return h(
    'div',
    { class: 'quota-ring-wrap', style: { width: `${size}px`, height: `${size}px` } },
    svg,
    h('span', { class: 'quota-ring-label', text: `${pct}%` }),
  );
}

/* ==========================================================================
   First-Visit Auth Gate Modal (Login / Register / Prominent 免帳號使用)
   ========================================================================== */
export function openAuthGateModal(ctx) {
  const { identity, state, t, toast, setLang, openModal, closeModal, onIdentityChanged, refreshAuthState } = ctx;
  let activeTab = 'login';

  const renderBody = () => {
    const userIn = h('input', { class: 'input', placeholder: t('authUserPlaceholder'), autocomplete: 'username' });
    const passIn = h('input', {
      class: 'input',
      type: 'password',
      placeholder: activeTab === 'register' ? t('authPassRegisterPlaceholder') : t('authPassLoginPlaceholder'),
      autocomplete: activeTab === 'register' ? 'new-password' : 'current-password',
    });

    const doAuth = async () => {
      const uid = userIn.value.trim();
      const pw = passIn.value;
      if (!uid || !pw) return toast(t('authRequiredErr'), true);
      try {
        const endpoint = activeTab === 'register' ? '/api/auth/register' : '/api/auth/login';
        const r = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': identity.getTenantId() },
          body: JSON.stringify({ userId: uid, password: pw }),
        });
        const data = await r.json();
        if (!r.ok || !data.ok) return toast(data.message || t('authFailedErr'), true);
        if (uid !== identity.getUserId()) identity.switchUser(uid);
        identity.setSessionToken(data.token);
        state.auth = { authenticated: true, mode: 'account', userId: uid };
        if (data.quota) state.quota = data.quota;
        onIdentityChanged();
        if (refreshAuthState) void refreshAuthState();
        toast(activeTab === 'register' ? t('registerSuccess') : t('loginSuccess'));
        closeModal(true);
      } catch (err) {
        toast(String(err?.message || err), true);
      }
    };

    const doGuest = async () => {
      try {
        const r = await fetch('/api/auth/guest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': identity.getTenantId() },
        });
        const data = await r.json();
        if (!r.ok || !data.ok) return toast(data.message || t('authGuestFail'), true);
        if (data.userId && data.userId !== identity.getUserId()) identity.switchUser(data.userId);
        identity.setSessionToken(data.token);
        state.auth = { authenticated: true, mode: 'guest', userId: data.userId, ipHash: data.ipHash };
        if (data.quota) state.quota = data.quota;
        onIdentityChanged();
        if (refreshAuthState) void refreshAuthState();
        toast(t('authGuestToast'));
        closeModal(true);
      } catch (err) {
        toast(String(err?.message || err), true);
      }
    };

    const langRow = h(
      'div',
      { class: 'field-row', style: { justifyContent: 'flex-end', gap: '6px' } },
      ...['zh-TW', 'zh-CN', 'en'].map((code) =>
        h(
          'button',
          {
            class: `btn btn-sm ${state.lang === code ? 'btn-primary' : ''}`,
            'data-auth-lang': code,
            onClick: () => {
              if (setLang) setLang(code, false);
              renderBody();
            },
          },
          code === 'zh-TW' ? '繁體' : code === 'zh-CN' ? '简体' : 'EN',
        ),
      ),
    );

    openModal(
      t('authWelcome'),
      h(
        'div',
        { class: 'list-stack auth-gate-box' },
        langRow,
        h('div', {
          class: 'muted-note',
          text: t('authSubtitle'),
        }),
        h(
          'div',
          { class: 'auth-tabs' },
          h(
            'button',
            {
              class: `btn btn-sm ${activeTab === 'login' ? 'btn-primary' : ''}`,
              onClick: () => {
                activeTab = 'login';
                renderBody();
              },
            },
            t('authTabLogin'),
          ),
          h(
            'button',
            {
              class: `btn btn-sm ${activeTab === 'register' ? 'btn-primary' : ''}`,
              onClick: () => {
                activeTab = 'register';
                renderBody();
              },
            },
            t('authTabRegister'),
          ),
        ),
        userIn,
        passIn,
        h(
          'button',
          { class: 'btn btn-primary', style: { width: '100%', justifyContent: 'center' }, onClick: doAuth },
          icon('lock', 14),
          activeTab === 'register' ? t('authBtnRegister') : t('authBtnLogin'),
        ),
        h('div', { class: 'auth-divider' }, h('span', { text: t('authDivider') })),
        h(
          'button',
          { class: 'btn auth-guest-btn', onClick: doGuest },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '2px' } },
            h('span', { class: 'auth-guest-title', text: t('authGuestTitle') }),
            h('span', {
              class: 'auth-guest-sub',
              text: t('authGuestSub'),
            }),
          ),
        ),
      ),
      { blocking: !(state.auth && state.auth.authenticated) },
    );
  };

  renderBody();
}

/* ==========================================================================
   Settings & Account Modal (Claude / DeepSeek Inspired + Quota Ring)
   ========================================================================== */
export function openSettingsModal(ctx) {
  const { api, identity, state, t, toast, openModal, closeModal, clearLocalChats, resetOnLogout, onIdentityChanged, setTheme, setLang } = ctx;
  const en = state.lang === 'en';
  const auth = state.auth || { authenticated: false, mode: 'none', userId: identity.getUserId() };
  let activeTab = 'general';

  const readPref = (k, defVal) => {
    try {
      const v = localStorage.getItem(k);
      return v === null ? defVal : v;
    } catch {
      return defVal;
    }
  };
  const writePref = (k, v) => {
    try { localStorage.setItem(k, String(v)); } catch { /* ignore */ }
  };

  const doLogout = async () => {
    try {
      const tok = identity.getSessionToken();
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: tok ? { 'X-Session-Token': tok } : {},
      });
    } catch { /* ignore */ }
    identity.setSessionToken('');
    if (resetOnLogout) {
      resetOnLogout();
    } else {
      state.auth = { authenticated: false, mode: 'none', userId: null };
      onIdentityChanged();
    }
    toast(t('logoutToast'));
    closeModal(true);
    window.location.assign('/login');
  };

  // D-07: Removed all 5 duplicate tabs (Personas, Memory, Connectors, Tasks/Prompts, Usage)
  // Kept 3 high-utility system preference tabs in a spacious wide modal
  const tabs = [
    { id: 'general', icon: 'settings', label: en ? 'General & Appearance' : '一般与外观' },
    { id: 'account', icon: 'user', label: en ? 'Account & Data' : '账号与数据' },
    { id: 'shortcuts', icon: 'inbox', label: en ? 'Notifications & Shortcuts' : '通知与快捷键' },
  ];

  const navEl = h('div', { class: 'settings-nav' });
  const panelEl = h('div', { class: 'settings-panel' });

  const renderPanel = () => {
    navEl.textContent = '';
    for (const tb of tabs) {
      navEl.append(
        h(
          'button',
          {
            class: `settings-nav-btn ${activeTab === tb.id ? 'active' : ''}`,
            onClick: () => {
              activeTab = tb.id;
              renderPanel();
            },
          },
          icon(tb.icon, 15),
          tb.label,
        ),
      );
    }

    panelEl.textContent = '';

    if (activeTab === 'general') {
      const langSel = createCustomSelect({
        value: state.lang,
        compact: true,
        ariaLabel: en ? 'Interface Language' : '界面语言',
        options: [
          { value: 'zh-CN', label: '简体中文' },
          { value: 'zh-TW', label: '繁體中文' },
          { value: 'en', label: 'English' },
        ],
        onChange: (val) => {
          if (setLang) setLang(val);
          closeModal(true);
          openSettingsModal(ctx);
        },
      });

      const themeSel = createCustomSelect({
        value: state.theme === 'dark' ? 'dark' : 'light',
        compact: true,
        ariaLabel: en ? 'Theme' : '外观主题',
        options: [
          { value: 'light', label: en ? 'Warm Paper (Light)' : '信纸浅色' },
          { value: 'dark', label: en ? 'Night Ink (Dark)' : '深色护眼' },
        ],
        onChange: (val) => {
          if (setTheme) setTheme(val);
        },
      });

      const curFont = readPref('mio_font_scale', 'normal');
      const fontSel = createCustomSelect({
        value: curFont,
        compact: true,
        ariaLabel: en ? 'Letter Font Size' : '信纸字号',
        options: [
          { value: 'compact', label: en ? 'Compact (14px)' : '紧凑 (14px)' },
          { value: 'normal', label: en ? 'Standard (15.5px)' : '标准信纸 (15.5px)' },
          { value: 'large', label: en ? 'Comfortable (17px)' : '大号阅读 (17px)' },
        ],
        onChange: (val) => {
          writePref('mio_font_scale', val);
          document.documentElement.dataset.fontScale = val;
          toast(t('saved'));
        },
      });

      const browserTz = getBrowserTimezone();
      const curTz = readPref('mio_timezone', 'auto');
      const offsetCache = (tz) => {
        try {
          const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).formatToParts(new Date());
          const raw = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT';
          const m = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/i.exec(raw);
          if (!m) return { label: 'UTC+0', mins: 0 };
          const sign = m[1] === '-' ? -1 : 1;
          const hh = Number(m[2] || 0);
          const mm = Number(m[3] || 0);
          const mins = sign * (hh * 60 + mm);
          const label = `UTC${m[1]}${hh}${mm ? `:${String(mm).padStart(2, '0')}` : ''}`;
          return { label, mins };
        } catch {
          return { label: 'UTC', mins: 0 };
        }
      };
      // One classic representative per UTC offset; DST regions kept distinct
      const CANONICAL_TIMEZONES = [
        { tz: 'Pacific/Honolulu', zh: '夏威夷（无夏令时）', en: 'Hawaii (No DST)', kw: 'honolulu hawaii 美国' },
        { tz: 'America/Anchorage', zh: '阿拉斯加（夏令时）', en: 'Alaska (DST)', kw: 'anchorage alaska 美国' },
        { tz: 'America/Los_Angeles', zh: '美西：洛杉矶 / 温哥华（夏令时）', en: 'US/Canada Pacific (DST)', kw: 'los angeles seattle san francisco vancouver 加拿大 美国 西海岸' },
        { tz: 'America/Phoenix', zh: '亚利桑那（无夏令时）', en: 'Arizona (No DST)', kw: 'phoenix 美国' },
        { tz: 'America/Denver', zh: '山地：丹佛（夏令时）', en: 'Mountain Time: Denver (DST)', kw: 'denver calgary 美国 加拿大' },
        { tz: 'America/Chicago', zh: '美中：芝加哥（夏令时）', en: 'US Central: Chicago (DST)', kw: 'chicago dallas houston 美国 中部' },
        { tz: 'America/Mexico_City', zh: '墨西哥城（无夏令时）', en: 'Mexico City (No DST)', kw: 'mexico 墨西哥' },
        { tz: 'America/New_York', zh: '美东：纽约 / 多伦多（夏令时）', en: 'US/Canada Eastern: New York (DST)', kw: 'new york toronto montreal boston miami 纽约 多伦多 美国 加拿大 东海岸' },
        { tz: 'America/Bogota', zh: '波哥大 / 利马（无夏令时）', en: 'Bogota / Lima (No DST)', kw: 'bogota lima 哥伦比亚 秘鲁' },
        { tz: 'America/Halifax', zh: '大西洋：哈利法克斯（夏令时）', en: 'Atlantic: Halifax (DST)', kw: 'halifax 加拿大' },
        { tz: 'America/Santiago', zh: '圣地亚哥（南半球夏令时）', en: 'Santiago (DST)', kw: 'santiago chile 智利' },
        { tz: 'America/Sao_Paulo', zh: '圣保罗 / 布宜诺斯艾利斯（无夏令时）', en: 'Sao Paulo / Buenos Aires (No DST)', kw: 'brazil argentina 巴西 阿根廷' },
        { tz: 'Atlantic/Azores', zh: '亚速尔群岛（夏令时）', en: 'Azores (DST)', kw: 'azores 葡萄牙' },
        { tz: 'Europe/London', zh: '西欧：伦敦 / 都柏林 / 里斯本（夏令时）', en: 'Western Europe: London / Dublin (DST)', kw: 'uk london dublin lisbon portugal ireland 英国 爱尔兰 葡萄牙 欧洲' },
        { tz: 'Africa/Lagos', zh: '西非：拉各斯（无夏令时）', en: 'West Africa: Lagos (No DST)', kw: 'nigeria lagos 非洲' },
        { tz: 'Europe/Paris', zh: '中欧：巴黎 / 柏林 / 马德里 / 罗马（夏令时）', en: 'Central Europe: Paris / Berlin / Rome (DST)', kw: 'france germany spain italy switzerland netherlands belgium austria poland czech sweden norway denmark hungary 法国 德国 西班牙 意大利 瑞士 荷兰 比利时 奥地利 波兰 捷克 瑞典 挪威 丹麦 匈牙利 苏黎世 维也纳 布拉格 华沙 阿姆斯特丹 欧洲' },
        { tz: 'Africa/Johannesburg', zh: '南非：约翰内斯堡 / 开罗（无夏令时）', en: 'South Africa / Cairo (No DST)', kw: 'south africa cairo egypt 非洲 埃及' },
        { tz: 'Europe/Athens', zh: '东欧：雅典 / 赫尔辛基 / 基辅（夏令时）', en: 'Eastern Europe: Athens / Helsinki (DST)', kw: 'greece finland ukraine romania bulgaria 希腊 芬兰 乌克兰 罗马尼亚 保加利亚 欧洲' },
        { tz: 'Europe/Moscow', zh: '莫斯科 / 伊斯坦布尔 / 利雅得（无夏令时）', en: 'Moscow / Istanbul / Riyadh (No DST)', kw: 'russia turkey saudi 俄罗斯 土耳其 沙特' },
        { tz: 'Asia/Tehran', zh: '德黑兰（伊朗）', en: 'Tehran (Iran)', kw: 'iran 伊朗' },
        { tz: 'Asia/Dubai', zh: '迪拜 / 阿布扎比', en: 'Dubai / Abu Dhabi', kw: 'uae 阿联酋' },
        { tz: 'Asia/Kabul', zh: '喀布尔（阿富汗）', en: 'Kabul', kw: 'afghanistan 阿富汗' },
        { tz: 'Asia/Karachi', zh: '卡拉奇 / 塔什干', en: 'Karachi / Tashkent', kw: 'pakistan uzbekistan 巴基斯坦' },
        { tz: 'Asia/Kolkata', zh: '印度：新德里 / 孟买', en: 'India: New Delhi / Mumbai', kw: 'india delhi mumbai 印度' },
        { tz: 'Asia/Kathmandu', zh: '加德满都（尼泊尔）', en: 'Kathmandu (Nepal)', kw: 'nepal 尼泊尔' },
        { tz: 'Asia/Dhaka', zh: '达卡 / 阿拉木图', en: 'Dhaka / Almaty', kw: 'bangladesh kazakhstan 孟加拉 哈萨克斯坦' },
        { tz: 'Asia/Yangon', zh: '仰光（缅甸）', en: 'Yangon (Myanmar)', kw: 'myanmar 缅甸' },
        { tz: 'Asia/Bangkok', zh: '曼谷 / 雅加达 / 胡志明市', en: 'Bangkok / Jakarta / Ho Chi Minh', kw: 'thailand indonesia vietnam 泰国 印尼 越南' },
        { tz: 'Asia/Shanghai', zh: '北京 / 上海 / 香港 / 台北 / 新加坡', en: 'Beijing / Hong Kong / Taipei / Singapore', kw: 'china shanghai beijing hong kong taipei singapore kuala lumpur manila 中国 马来西亚 菲律宾 港澳台 亚洲' },
        { tz: 'Asia/Tokyo', zh: '东京 / 首尔', en: 'Tokyo / Seoul', kw: 'japan korea 日本 韩国 亚洲' },
        { tz: 'Australia/Adelaide', zh: '阿德莱德（夏令时）', en: 'Adelaide (DST)', kw: 'australia 澳大利亚' },
        { tz: 'Australia/Brisbane', zh: '布里斯班（无夏令时）', en: 'Brisbane (No DST)', kw: 'australia 澳大利亚' },
        { tz: 'Australia/Sydney', zh: '悉尼 / 墨尔本（南半球夏令时）', en: 'Sydney / Melbourne (DST)', kw: 'australia sydney melbourne 澳大利亚 大洋洲' },
        { tz: 'Pacific/Auckland', zh: '奥克兰（南半球夏令时）', en: 'Auckland (DST)', kw: 'new zealand 新西兰 大洋洲' },
      ];
      const zoneItems = CANONICAL_TIMEZONES
        .map((item) => {
          const off = offsetCache(item.tz);
          const name = en ? item.en : item.zh;
          return {
            value: item.tz,
            label: `${name} (${off.label})`,
            desc: item.tz,
            searchText: `${item.tz} ${item.zh} ${item.en} ${item.kw} ${off.label}`,
            mins: off.mins,
          };
        })
        .sort((a, b) => (a.mins - b.mins) || a.label.localeCompare(b.label));
      const tzOptions = [
        { value: 'auto', label: en ? `Auto (${browserTz})` : `跟随浏览器（${browserTz}）`, desc: en ? 'Follow system timezone' : '自动使用当前设备时区', searchText: `auto 跟随 自动 ${browserTz}` },
        { value: 'UTC', label: 'UTC (UTC+0)', desc: en ? 'Coordinated Universal Time' : '世界协调时间', searchText: 'utc gmt 世界协调时间' },
        ...zoneItems.map(({ mins: _m, ...rest }) => rest),
      ];
      if (curTz && curTz !== 'auto' && !tzOptions.some((o) => o.value === curTz)) {
        tzOptions.splice(1, 0, { value: curTz, label: curTz });
      }
      const tzSel = createCustomSelect({
        value: curTz,
        compact: true,
        searchable: true,
        searchPlaceholder: en ? 'Search city, country, or UTC…' : '搜索时区 / 城市 / 欧洲 / UTC…',
        ariaLabel: en ? 'Timezone' : '时区',
        options: tzOptions,
        onChange: (val) => {
          writePref('mio_timezone', val);
          const resolved = val === 'auto' ? browserTz : val;
          if (api.savePreferences) {
            void api.savePreferences({ timezone: resolved }).catch(() => {});
          }
          toast(t('saved'));
        },
      });

      const followUpOn = readPref('mio_followup_chips', '1') !== '0';
      const followUpBtn = h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': followUpOn ? 'true' : 'false',
          'aria-label': en ? 'Follow-up Suggestion Chips' : '回复底部推荐追问',
          class: `editorial-switch${followUpOn ? ' is-on' : ''}`,
          onClick: () => {
            const next = readPref('mio_followup_chips', '1') === '0' ? '1' : '0';
            writePref('mio_followup_chips', next);
            state.showFollowUpChips = next !== '0';
            renderPanel();
            toast(t('saved'));
          },
        },
        h('span', { class: 'editorial-switch-thumb' }),
      );

      const models = state.models?.length ? state.models : [{ id: 'default', label: 'DeepSeek-V4.1-Flash' }];
      const defModelSel = createCustomSelect({
        value: state.selectedModel || (typeof models[0] === 'string' ? models[0] : (models[0].id || models[0].name)),
        compact: true,
        ariaLabel: en ? 'Default Model' : '新对话默认模型',
        options: models.map((m) => ({
          value: typeof m === 'string' ? m : (m.id || m.name),
          label: typeof m === 'string' ? m : (m.label || m.name || m.id),
        })),
        onChange: (val) => {
          state.selectedModel = val;
          writePref('mio_default_model', val);
          toast(t('saved'));
        },
      });

      panelEl.append(
        h(
          'div',
          { class: 'settings-grid' },
          h(
            'div',
            { class: 'card settings-card' },
            h('div', { class: 'list-row-title', text: en ? 'Display & Region' : '显示与地区' }),
            h('div', { class: 'settings-row' }, h('span', { text: en ? 'Interface Language' : '界面语言' }), langSel.el),
            h('div', { class: 'settings-row' }, h('span', { text: en ? 'Theme' : '外观主题' }), themeSel.el),
            h('div', { class: 'settings-row' }, h('span', { text: en ? 'Letter Font Size' : '信纸字号' }), fontSel.el),
            h('div', { class: 'settings-row' }, h('span', { text: en ? 'Timezone' : '时区' }), tzSel.el),
          ),
          h(
            'div',
            { class: 'card settings-card' },
            h('div', { class: 'list-row-title', text: en ? 'Conversation Defaults' : '对话默认偏好' }),
            h('div', { class: 'settings-row' }, h('span', { text: en ? 'Default Model' : '新对话默认模型' }), defModelSel.el),
            h('div', { class: 'settings-row' }, h('span', { text: en ? 'Follow-up Suggestion Chips' : '回复底部推荐追问' }), followUpBtn),
          ),
        ),
        (() => {
          let currentMode = state.browserIsolationMode === 'isolated' ? 'isolated' : 'shared';
          const modeHost = h('div', { class: 'browser-mode-options' });
          const renderModeCards = () => {
            modeHost.textContent = '';
            const opts = [
              {
                id: 'shared',
                title: en ? 'Stay Signed In Across Chats' : '跨对话保持登录',
                desc: en
                  ? 'Stay signed in across your own chats without logging in again. Private to your session, with a separate window per chat.'
                  : '仅在你的不同对话间保持网页登录态，登录一次即可连续使用，无需重复登录；每个对话各有独立画面。',
              },
              {
                id: 'isolated',
                title: en ? 'Independent per Chat' : '按对话独立资料',
                desc: en
                  ? 'Each chat runs with its own clean profile and sign-in state—ideal for switching accounts or private tasks.'
                  : '每个对话使用独立的浏览资料与登录状态，互不串号、关闭即清理，适合多账号切换或隐私任务。',
              },
            ];
            for (const o of opts) {
              const btn = h(
                'button',
                {
                  type: 'button',
                  class: `browser-mode-card${currentMode === o.id ? ' active' : ''}`,
                  onClick: async () => {
                    if (currentMode === o.id) return;
                    currentMode = o.id;
                    state.browserIsolationMode = o.id;
                    renderModeCards();
                    try {
                      await api.savePreferences({ browserIsolationMode: o.id });
                      toast(en ? 'Browser preference saved' : '已保存浏览器设置');
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                h('div', { class: 'browser-mode-title', text: o.title }),
                h('div', { class: 'browser-mode-desc', text: o.desc }),
              );
              modeHost.append(btn);
            }
          };
          renderModeCards();
          return h(
            'div',
            { class: 'card settings-card', style: { marginTop: '14px' } },
            h('div', { class: 'list-row-title', text: en ? 'Cloud Browser' : '云端浏览器' }),
            modeHost,
          );
        })(),
      );
      return;
    }

    if (activeTab === 'account') {
      panelEl.append(
        h(
          'div',
          { class: 'settings-grid' },
          h(
            'div',
            { class: 'card settings-card' },
            h('div', { class: 'list-row-title', text: auth.mode === 'account' ? `${t('accountLoggedIn')}：${auth.userId || identity.getUserId()}` : (en ? 'Guest Session' : '当前为游客试用模式') }),
            h('div', {
              class: 'list-row-sub',
              text: auth.mode === 'account'
                ? (en ? 'Your conversations, documents, memory and connectors are synced under this account.' : '你的会话、文档、长期记忆与连接器均已隔离保存于当前账号。')
                : (en ? 'Sign in or register to sync sessions and settings across devices.' : '当前数据保存在本地与游客会话中，登录或注册后可跨设备同步。'),
            }),
            h(
              'div',
              { class: 'field-row', style: { marginTop: '6px' } },
              auth.mode === 'account'
                ? h('button', { class: 'btn btn-danger btn-sm', onClick: doLogout }, t('logoutBtn'))
                : h(
                    'button',
                    {
                      class: 'btn btn-primary btn-sm',
                      onClick: () => {
                        closeModal(true);
                        window.location.assign('/login?upgrade=1');
                      },
                    },
                    icon('lock', 13),
                    t('loginOrRegister'),
                  ),
            ),
          ),
          h(
            'div',
            { class: 'card settings-card' },
            h('div', { class: 'list-row-title', text: t('dataManagement') }),
            h('div', {
              class: 'list-row-sub',
              text: en ? 'Export your session archive or clear cached local threads.' : '导出你的个人会话存档，或清理本机浏览器缓存。',
            }),
            h(
              'div',
              { class: 'field-row', style: { marginTop: '6px', flexWrap: 'wrap' } },
              h(
                'button',
                {
                  class: 'btn btn-sm',
                  onClick: async () => {
                    try {
                      const data = await api.exportMirror();
                      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = `mioagent-export-${identity.getUserId()}.json`;
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 5000);
                      toast(t('exported'));
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                icon('download', 13),
                t('exportData'),
              ),
              h(
                'button',
                {
                  class: 'btn btn-danger btn-sm',
                  onClick: () => {
                    if (!window.confirm(en ? 'Clear all local chat history? This cannot be undone.' : '确定要清空所有本地历史对话吗？此操作不可撤销。')) return;
                    if (clearLocalChats) clearLocalChats();
                    toast(t('clearedChats'));
                  },
                },
                t('clearChats'),
              ),
            ),
          ),
        ),
      );
      return;
    }

    if (activeTab === 'shortcuts') {
      const notifyOn = readPref('mio_notify_desktop', '1') !== '0';
      const sendMode = readPref('mio_send_key', 'enter');
      const notifyBtn = h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': notifyOn ? 'true' : 'false',
          'aria-label': en ? 'Task / Approval Desktop Alert' : '任务完成与等待审批提醒',
          class: `editorial-switch${notifyOn ? ' is-on' : ''}`,
          onClick: async () => {
            const next = readPref('mio_notify_desktop', '1') === '0' ? '1' : '0';
            if (next === '1' && typeof Notification !== 'undefined' && Notification.permission === 'default') {
              try { await Notification.requestPermission(); } catch { /* ignore */ }
            }
            writePref('mio_notify_desktop', next);
            renderPanel();
            toast(t('saved'));
          },
        },
        h('span', { class: 'editorial-switch-thumb' }),
      );
      const sendSel = createCustomSelect({
        value: sendMode === 'ctrl_enter' ? 'ctrl_enter' : 'enter',
        compact: true,
        ariaLabel: en ? 'Send Message Key' : '消息发送快捷键',
        options: [
          { value: 'enter', label: 'Enter' },
          { value: 'ctrl_enter', label: 'Ctrl / Cmd + Enter' },
        ],
        onChange: (val) => {
          writePref('mio_send_key', val);
          state.sendKeyMode = val;
          toast(t('saved'));
        },
      });
      const shortcuts = [
        { k: 'Ctrl / ⌘ + K', d: en ? 'Open Command Palette' : '打开快捷命令面板' },
        { k: '/', d: en ? 'Slash Commands (/plan, /compact, /clear)' : '斜杠指令（/plan、/compact、/clear）' },
        { k: '@', d: en ? 'Mention Documents & Connectors' : '引用文档、记忆或连接器' },
        { k: 'Esc', d: en ? 'Close Modal or Popover' : '关闭弹窗或浮层' },
      ];
      panelEl.append(
        h(
          'div',
          { class: 'settings-grid' },
          h(
            'div',
            { class: 'card settings-card' },
            h('div', { class: 'list-row-title', text: en ? 'Notifications & Input' : '通知与发送习惯' }),
            h('div', { class: 'settings-row' }, h('span', { text: en ? 'Task / Approval Desktop Alert' : '任务完成与等待审批提醒' }), notifyBtn),
            h('div', { class: 'settings-row' }, h('span', { text: en ? 'Send Message Key' : '消息发送快捷键' }), sendSel.el),
          ),
          h(
            'div',
            { class: 'card settings-card' },
            h('div', { class: 'list-row-title', text: en ? 'Keyboard Shortcuts' : '常用快捷键速查' }),
            ...shortcuts.map((sc) =>
              h(
                'div',
                { class: 'settings-row' },
                h('span', { class: 'list-row-sub', text: sc.d }),
                h('kbd', { class: 'kbd-badge', text: sc.k }),
              ),
            ),
          ),
        ),
      );
    }
  };

  renderPanel();
  openModal(
    t('settings'),
    h('div', { class: 'settings-layout settings-layout-wide' }, navEl, panelEl),
    { wide: true, modalClass: 'modal-card-settings' },
  );
}

export function openCommandPalette(ctx) {
  const { navItems, t, openModal, closeModal, setView, newChat, toggleTheme, toggleInspector, openSettings } = ctx;
  const searchIn = h('input', { class: 'input', placeholder: t('palettePlaceholder') });
  const listEl = h('div', { class: 'list-stack', style: { maxHeight: '320px', overflowY: 'auto' } });

  const commands = [
    { label: t('newChat'), icon: 'plus', run: () => newChat() },
    { label: t('toggleThemeCmd'), icon: ctx.state.theme === 'dark' ? 'sun' : 'moon', run: () => toggleTheme() },
    { label: t('toggleInspector'), icon: 'panelRight', run: () => toggleInspector() },
    { label: t('settingsTitle'), icon: 'settings', run: () => openSettings() },
    ...navItems.map((n) => ({ label: n.label, icon: n.icon, run: () => setView(n.id) })),
  ];

  const renderList = () => {
    const q = searchIn.value.trim().toLowerCase();
    listEl.textContent = '';
    for (const cmd of commands) {
      if (q && !cmd.label.toLowerCase().includes(q)) continue;
      listEl.append(
        h(
          'button',
          {
            class: 'palette-item',
            onClick: () => {
              closeModal();
              cmd.run();
            },
          },
          h('span', { class: 'field-row' }, icon(cmd.icon, 15), cmd.label),
          icon('chevronRight', 14),
        ),
      );
    }
  };
  searchIn.addEventListener('input', renderList);
  renderList();

  openModal(t('commandPalette'), h('div', { class: 'list-stack' }, searchIn, listEl));
  setTimeout(() => searchIn.focus(), 20);
}
