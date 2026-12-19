/* ==========================================================================
   MioAgent v3.7 — usage page (today's quota + 14-day bar chart + totals)
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.
   Data comes from GET /api/mirror/usage (UsageStore.get), so the page never
   computes quota itself — it only renders what the gateway reports.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t, getLocale } from '../i18n.js';

const VIEW_ID = 'usage';
const LOAD_INTERVAL_MS = 3000;
const CHART_DAYS = 14;

const COUNTER_KEYS = ['tasks', 'prompts', 'promptChars', 'toolCalls', 'errors'];
const COUNTER_LABELS = {
  tasks: 'usage.counter.tasks',
  prompts: 'usage.counter.prompts',
  promptChars: 'usage.counter.promptChars',
  toolCalls: 'usage.counter.toolCalls',
  errors: 'usage.counter.errors',
};
/** v53 token counters (flat in day/totals, or nested under day.tokens). */
const TOKEN_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'uncachedInputTokens', 'totalTokens'];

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

/** Non-negative integer counter; anything else becomes 0. */
function toCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function formatCount(value) {
  return toCount(value).toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN');
}

/** Read one token counter from either `source.tokens[key]` or `source[key]`. */
function readToken(source, key) {
  if (!source || typeof source !== 'object') return 0;
  const nested = source.tokens && typeof source.tokens === 'object' && !Array.isArray(source.tokens)
    ? source.tokens
    : null;
  if (nested && nested[key] !== undefined && nested[key] !== null) return toCount(nested[key]);
  return toCount(source[key]);
}

/** Reported full-call total, or input + output + cache-read when absent. */
function tokenTotal(source) {
  const reported = readToken(source, 'totalTokens');
  if (reported > 0) return reported;
  return readToken(source, 'inputTokens')
    + readToken(source, 'outputTokens')
    + readToken(source, 'cacheReadTokens');
}

/** DSH reports uncached input as `inputTokens`; prefer the alias when present. */
function tokenUncachedInput(source) {
  const uncached = readToken(source, 'uncachedInputTokens');
  return uncached > 0 ? uncached : readToken(source, 'inputTokens');
}

function hasTokenData(source) {
  return TOKEN_KEYS.some((key) => readToken(source, key) > 0);
}

/** Cache hit rate (%) over prompt input: cacheRead / (cacheRead + uncached input). */
function cacheHitRate(source) {
  const cacheRead = readToken(source, 'cacheReadTokens');
  const uncached = tokenUncachedInput(source);
  const denominator = cacheRead + uncached;
  if (denominator <= 0) return null;
  return (cacheRead / denominator) * 100;
}

function normalizeQuota(raw) {
  const q = raw && typeof raw === 'object' ? raw : {};
  const unlimited = q.unlimited === true;
  const dailyTasks = toCount(q.dailyTasks);
  const usedToday = toCount(q.usedToday);
  let remaining = null;
  if (!unlimited) {
    remaining = q.remaining === null || q.remaining === undefined
      ? Math.max(0, dailyTasks - usedToday)
      : toCount(q.remaining);
  }
  return {
    plan: typeof q.plan === 'string' && q.plan ? q.plan : 'free',
    dailyTasks,
    usedToday,
    remaining,
    unlimited,
  };
}

/** Accept the bare store payload or a {ok, data:{...}} envelope. */
function normalizePayload(payload) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  const source = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : raw;

  const days = [];
  for (const item of Array.isArray(source.days) ? source.days : []) {
    const d = item && typeof item === 'object' ? item : {};
    const day = { date: typeof d.date === 'string' ? d.date.slice(0, 10) : '' };
    for (const key of COUNTER_KEYS) day[key] = toCount(d[key]);
    for (const key of TOKEN_KEYS) day[key] = readToken(d, key);
    days.push(day);
  }

  const totalsRaw = source.totals && typeof source.totals === 'object' ? source.totals : {};
  const totals = {};
  for (const key of COUNTER_KEYS) totals[key] = toCount(totalsRaw[key]);
  for (const key of TOKEN_KEYS) totals[key] = readToken(totalsRaw, key);

  const today = typeof source.today === 'string' && source.today
    ? source.today.slice(0, 10)
    : (days.length ? days[days.length - 1].date : '');

  return { days, totals, quota: normalizeQuota(source.quota), today };
}

export function createUsagePage(ctx) {
  // --- Today's quota card ------------------------------------------------
  const todayTasksValue = el('span', { class: 'usage-stat__value', text: '—' });
  const todayTasksUnit = el('span', { class: 'usage-stat__unit' });
  const todayRemainingValue = el('span', { class: 'usage-stat__value', text: '—' });
  const todayRemainingUnit = el('span', { class: 'usage-stat__unit' });

  const todayFill = el('div', { class: 'usage-today__fill' });
  const todayTrack = el('div', { class: 'usage-today__track' }, todayFill);
  const todayNote = el('div', { class: 'usage-today__note', text: t('usage.loading') });

  const refreshBtn = el(
    'button',
    {
      class: 'icon-btn',
      type: 'button',
      attrs: { 'aria-label': t('usage.refresh'), title: t('usage.refresh') },
      on: { click: () => { void load(true); } },
    },
    svgIcon('refresh', 15),
  );

  const todayPanel = el(
    'section',
    { class: 'v35-panel usage-today' },
    el('div', { class: 'usage-panel__head' },
      el('div', { class: 'v35-panel__title', text: t('usage.today') }),
      refreshBtn,
    ),
    el('div', { class: 'usage-today__stats' },
      el('div', { class: 'usage-stat' },
        el('div', { class: 'usage-stat__label', text: t('usage.tasksQuota') }),
        el('div', { class: 'usage-stat__line' }, todayTasksValue, todayTasksUnit),
      ),
      el('div', { class: 'usage-stat' },
        el('div', { class: 'usage-stat__label', text: t('usage.remaining') }),
        el('div', { class: 'usage-stat__line' }, todayRemainingValue, todayRemainingUnit),
      ),
    ),
    todayTrack,
    todayNote,
  );

  // --- 14-day bar chart (pure CSS bars, no canvas) -----------------------
  const chartHost = el('div', {
    class: 'usage-chart',
    attrs: { role: 'img', 'aria-label': t('usage.chartAria', { days: CHART_DAYS }) },
  });
  const chartSummary = el('div', { class: 'usage-chart__summary', text: t('usage.loading') });

  const chartPanel = el(
    'section',
    { class: 'v35-panel' },
    el('div', { class: 'v35-panel__title', text: t('usage.lastDays', { days: CHART_DAYS }) }),
    chartHost,
    chartSummary,
  );

  // --- Token usage + cache hit rate (v53, hidden until data arrives) ------
  const tokenTodayValue = el('span', { class: 'usage-token__value', text: '—' });
  const tokenTodayUnit = el('span', { class: 'usage-token__unit', text: 'tokens' });
  const tokenInputValue = el('span', { class: 'usage-token__value', text: '—' });
  const tokenCacheReadValue = el('span', { class: 'usage-token__value', text: '—' });
  const tokenOutputValue = el('span', { class: 'usage-token__value', text: '—' });
  const tokenTotalValue = el('span', { class: 'usage-token__value', text: '—' });
  const tokenRateValue = el('span', { class: 'usage-token__value', text: '—' });
  const tokenRateUnit = el('span', { class: 'usage-token__unit', text: '' });

  function tokenCard(label, valueNode, unitNode) {
    return el(
      'div',
      { class: 'usage-token' },
      el('span', { class: 'usage-token__label', text: label }),
      el('span', { class: 'usage-token__line' }, valueNode, ...(unitNode ? [unitNode] : [])),
    );
  }

  const tokenPanel = el(
    'section',
    { class: 'v35-panel usage-tokens' },
    el('div', { class: 'usage-panel__head' },
      el('div', { class: 'v35-panel__title', text: t('usage.tokens') }),
      el('span', { class: 'usage-tokens__tag', text: t('usage.cacheHit') }),
    ),
    el('div', { class: 'usage-tokens__today' },
      el('span', { class: 'usage-tokens__today-label', text: t('usage.todayToken') }),
      el('span', { class: 'usage-tokens__today-line' }, tokenTodayValue, tokenTodayUnit),
    ),
    el('div', { class: 'usage-tokens__grid' },
      tokenCard(t('usage.inputUncached'), tokenInputValue),
      tokenCard(t('usage.cacheRead'), tokenCacheReadValue),
      tokenCard(t('usage.output'), tokenOutputValue),
      tokenCard(t('usage.totalToken'), tokenTotalValue),
      tokenCard(t('usage.cacheRate'), tokenRateValue, tokenRateUnit),
    ),
    el('div', {
      class: 'usage-tokens__note',
      text: t('usage.tokenNote'),
    }),
  );
  // No token data yet: the whole block stays out of the layout.
  tokenPanel.hidden = true;

  // --- All-time totals ----------------------------------------------------
  const totalValueNodes = new Map();
  const totalsGrid = el('div', { class: 'usage-totals' });
  for (const key of COUNTER_KEYS) {
    const value = el('span', { class: 'usage-total__value', text: '—' });
    totalValueNodes.set(key, value);
    totalsGrid.append(
      el('div', { class: 'usage-total' },
        el('span', { class: 'usage-total__label', text: t(COUNTER_LABELS[key]) }),
        value,
      ),
    );
  }
  const totalsPanel = el(
    'section',
    { class: 'v35-panel' },
    el('div', { class: 'v35-panel__title', text: t('usage.total') }),
    totalsGrid,
    el('div', {
      class: 'usage-totals__note',
      text: t('usage.totalNote'),
    }),
  );

  // --- Explanation --------------------------------------------------------
  const noteItems = {
    reset: el('li', { text: t('usage.noteReset') }),
    limit: el('li', { text: t('usage.noteLimit') }),
    exceeded: el('li', { text: t('usage.noteExceeded') }),
    privacy: el('li', { text: t('usage.notePrivacy') }),
  };
  const notesPanel = el(
    'section',
    { class: 'v35-panel usage-note' },
    el('div', { class: 'v35-panel__title', text: t('usage.notes') }),
    el('ul', { class: 'usage-note__list' }, noteItems.reset, noteItems.limit, noteItems.exceeded, noteItems.privacy),
  );

  // --- Status line --------------------------------------------------------
  const statusNode = el('div', { class: 'v35-status', attrs: { 'aria-live': 'polite' } });

  const root = el(
    'section',
    { class: 'v35-page v35-page--usage', attrs: { role: 'region', 'aria-label': t('usage.title') } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('activity', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: t('usage.title') }),
          el('p', {
            class: 'v35-page__subtitle',
            text: t('usage.subtitle'),
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      statusNode,
      todayPanel,
      chartPanel,
      tokenPanel,
      totalsPanel,
      notesPanel,
    ),
  );

  function renderToday(data) {
    const q = data.quota;
    const used = q.usedToday;

    if (q.unlimited) {
      todayTasksValue.textContent = formatCount(used);
      todayTasksUnit.textContent = t('usage.unlimitedSuffix');
      todayRemainingValue.textContent = t('usage.unlimited');
      todayRemainingUnit.textContent = '';
      todayTrack.hidden = true;
      todayNote.textContent = t('usage.unlimitedQuota');
      todayNote.classList.remove('is-exhausted');
      return;
    }

    todayTasksValue.textContent = formatCount(used);
    todayTasksUnit.textContent = ` / ${formatCount(q.dailyTasks)}`;
    todayRemainingValue.textContent = formatCount(q.remaining);
    todayRemainingUnit.textContent = t('usage.timesUnit');
    todayTrack.hidden = false;

    const pct = q.dailyTasks > 0 ? Math.min(100, Math.round((used / q.dailyTasks) * 100)) : 0;
    todayFill.style.setProperty('width', `${pct}%`);
    const exhausted = q.remaining <= 0;
    todayFill.classList.toggle('is-exhausted', exhausted);

    if (exhausted) {
      todayNote.textContent = t('usage.quotaUsed');
      todayNote.classList.add('is-exhausted');
    } else {
      todayNote.textContent = t('usage.quotaRemaining', { count: formatCount(q.remaining) });
      todayNote.classList.remove('is-exhausted');
    }
  }

  function renderChart(data) {
    clear(chartHost);
    const days = data.days;
    if (!days.length) {
      chartHost.append(el('div', { class: 'usage-chart__empty', text: t('usage.chartEmpty') }));
      chartSummary.textContent = '';
      return;
    }

    let max = 0;
    for (const day of days) {
      if (day.tasks > max) max = day.tasks;
    }

    for (const day of days) {
      const tasks = day.tasks;
      // Give any non-zero day a visible stub so a single task is not a 1px bar.
      const pct = max > 0 ? Math.max(tasks > 0 ? 6 : 0, Math.round((tasks / max) * 100)) : 0;
      const isToday = Boolean(data.today) && day.date === data.today;
      const tip = t('usage.chartTip', {
        date: day.date || t('usage.unknownDate'),
        tasks: formatCount(tasks),
        tools: formatCount(day.toolCalls),
      });
      chartHost.append(
        el('div', {
          class: `usage-bar${isToday ? ' is-today' : ''}`,
          attrs: { title: tip },
        },
          el('div', { class: 'usage-bar__value', text: tasks > 0 ? formatCount(tasks) : '' }),
          el('div', { class: 'usage-bar__track' },
            el('div', { class: 'usage-bar__fill', style: { height: `${pct}%` } }),
          ),
          el('div', { class: 'usage-bar__label', text: day.date ? day.date.slice(5) : '' }),
        ),
      );
    }

    let sumTasks = 0;
    let sumTools = 0;
    for (const day of days) {
      sumTasks += day.tasks;
      sumTools += day.toolCalls;
    }
    chartSummary.textContent = t('usage.chartSummary', {
      days: days.length,
      tasks: formatCount(sumTasks),
      tools: formatCount(sumTools),
    });
  }

  function renderTokens(data) {
    const totals = data.totals;
    const todayDay = data.days.find((day) => day.date === data.today)
      || (data.days.length ? data.days[data.days.length - 1] : null);
    const hasData = hasTokenData(totals) || data.days.some((day) => hasTokenData(day));
    tokenPanel.hidden = !hasData;
    if (!hasData) return;

    tokenTodayValue.textContent = formatCount(todayDay ? tokenTotal(todayDay) : 0);
    tokenInputValue.textContent = formatCount(tokenUncachedInput(totals));
    tokenCacheReadValue.textContent = formatCount(readToken(totals, 'cacheReadTokens'));
    tokenOutputValue.textContent = formatCount(readToken(totals, 'outputTokens'));
    tokenTotalValue.textContent = formatCount(tokenTotal(totals));

    const rate = cacheHitRate(totals);
    if (rate === null) {
      tokenRateValue.textContent = '—';
      tokenRateUnit.textContent = t('usage.noInput');
    } else {
      tokenRateValue.textContent = `${rate.toFixed(1)}%`;
      tokenRateUnit.textContent = '';
    }
  }

  function renderTotals(totals) {
    for (const key of COUNTER_KEYS) {
      const node = totalValueNodes.get(key);
      if (node) node.textContent = formatCount(totals[key]);
    }
  }

  function render(data) {
    renderToday(data);
    renderChart(data);
    renderTokens(data);
    renderTotals(data.totals);
    noteItems.limit.textContent = data.quota.unlimited
      ? t('usage.quotaNoteUnlimited')
      : t('usage.quotaNoteFree', { count: formatCount(data.quota.dailyTasks) });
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
      const payload = await call(ctx, 'getUsage', CHART_DAYS);
      if (payload && payload.ok === false) {
        throw new Error(payload.message || payload.error || t('usage.loadFailed'));
      }
      render(normalizePayload(payload));
      statusNode.textContent = '';
    } catch (error) {
      statusNode.textContent = '';
      notify(ctx, t('usage.loadFailedDetail', { detail: errorText(error) }), 'error');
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
