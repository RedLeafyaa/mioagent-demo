/* ==========================================================================
   MioAgent v3.5 — ideas page (concrete, clickable task suggestions)
   Zero-build ES module. Safe DOM only: el()/textContent, never innerHTML.
   Each card is a ready-to-send prompt: clicking it calls ctx.actions.sendPrompt.
   ========================================================================== */

import { el, clear, svgIcon } from '../utils/dom.js';
import { t } from '../i18n.js';

const VIEW_ID = 'ideas';

// Static catalogue. Each prompt is specific enough to be sent as-is —
// "action + deliverable", not a vague "I can help you with X".
const TOPICS = [
  {
    titleKey: 'ideas.cat.research',
    icon: 'search',
    items: [
      {
        emoji: '🔍',
        titleKey: 'ideas.idea.researchDeep',
        description: '给我一个你最近好奇的问题，我会查资料、交叉核对来源，写成一份带结论和参考链接的简报。',
        prompt: '帮我研究「大语言模型在个人助理里的长期记忆怎么做」。用浏览器查最近一年的权威资料，交叉核对来源，输出一份中文简报：先给一句话结论，再列 5 个要点，每个要点附来源链接，最后指出目前仍有争议的地方。',
      },
      {
        emoji: '⚖️',
        titleKey: 'ideas.idea.compare',
        description: '告诉我两个候选，我会做一张对比表并给出场景化建议，直接能用来做决定。',
        prompt: '帮我比较 Notion 和 Obsidian 作为个人知识库。用浏览器查两者的官方定价与最新功能，做一张对比表（价格、同步、离线、插件生态、协作、上手难度），最后按「学生记笔记」和「团队协作」两种场景各给一句推荐。',
      },
    ],
  },
  {
    titleKey: 'ideas.cat.organize',
    icon: 'folder',
    items: [
      {
        emoji: '🗂️',
        titleKey: 'ideas.idea.tidyFolder',
        description: '我会读取你指定的文件，按主题分类并生成一份带摘要的清单。',
        prompt: '列出我工作区里 uploads 目录下的所有文件，按文件类型分组，给每个文件写一句内容摘要，然后建议一个更清晰的文件夹结构。只做整理和报告，不要删除或移动任何文件。',
      },
      {
        emoji: '📄',
        titleKey: 'ideas.idea.readLong',
        description: '给我一篇长文或一个链接，我会提炼成一页中文笔记，保留关键数字和原句。',
        prompt: '请阅读我上传的那篇最长文档，输出一页中文笔记：用 3 句话概括全文，列出 5 个关键要点（带原文中的关键数字），最后提出 2 个值得进一步追问的问题。不要编造文中没有的信息。',
      },
    ],
  },
  {
    titleKey: 'ideas.cat.travel',
    icon: 'globe',
    items: [
      {
        emoji: '🧳',
        titleKey: 'ideas.idea.itinerary',
        description: '给出城市、日期和预算，我会查真实信息，排成按天可照着走的计划。',
        prompt: '帮我规划 3 天 2 晚的东京旅行，预算 6000 元人民币（不含机票）。用浏览器查景点开放时间、酒店每晚价格和交通方式，按天排程（上午/下午/晚上），每天标注预计花费和交通耗时，最后给出总预算表。不确定的价格请注明是查询时的实时报价。',
      },
      {
        emoji: '🏨',
        titleKey: 'ideas.idea.watchPrice',
        description: '我会查指定商品或路线的当前价格，并建议一个合理的入手时机。',
        prompt: '帮我查深圳飞纽约在明年 1 月的往返机票价格。用浏览器查至少 3 家航司或平台，列出最便宜的三个选项（航司、中转、时间、价格、查询日期），并说明哪个更适合「便宜优先」、哪个更适合「时间优先」。',
      },
    ],
  },
  {
    titleKey: 'ideas.cat.price',
    icon: 'circleDollar',
    items: [
      {
        emoji: '💰',
        titleKey: 'ideas.idea.budgetPlan',
        description: '我会把你的收支拆开算清楚，给出可执行的月度预算表。',
        prompt: '我每月到手收入 12000 元，固定支出（房租 3500、贷款 2000、通勤 500）。请帮我做一份月度预算表：先算剩余可支配金额，再按 50/30/20 原则分配，给出具体数字，并建议 3 个可以马上执行的省钱动作。',
      },
      {
        emoji: '📈',
        titleKey: 'ideas.idea.weeklyDraft',
        description: '把零散信息整理成结构清晰的周报，省掉你拼格式的时间。',
        prompt: '把我这周和你说过的所有任务整理成一份周报草稿，按「本周完成 / 进行中 / 下周计划」三段写，每条一行，保留具体的数字和结果；没有记录的内容不要补写。',
      },
    ],
  },
  {
    titleKey: 'ideas.cat.weekly',
    icon: 'newspaper',
    items: [
      {
        emoji: '📰',
        titleKey: 'ideas.idea.industryBrief',
        description: '选一个你关心的领域，我会汇总近期动态并标注最值得读的几条。',
        prompt: '帮我做一份「AI 编程工具」的每周简报。用浏览器查最近 7 天的官方发布和可靠媒体报道，挑出 5 条最重要的更新，每条写一句摘要并附来源链接和日期，最后用两句话说明这周最值得关注的变化。',
      },
      {
        emoji: '📊',
        titleKey: 'ideas.idea.dataStory',
        description: '给我一份表格，我会算好并告诉你数字背后的故事。',
        prompt: '读取我上传的表格文件，先说明每列的含义，再计算关键指标（总量、均值、最高/最低、环比变化），用文字描述趋势，最后给出 2 条基于数据的建议。不要修改原文件。',
      },
    ],
  },
];

function notify(ctx, message, kind) {
  try {
    if (ctx && typeof ctx.toast === 'function') ctx.toast(message, kind || 'info');
  } catch {
    /* a broken toast must never break the page */
  }
}

function send(ctx, text) {
  const actions = (ctx && ctx.actions) || {};
  if (typeof actions.sendPrompt !== 'function') {
    notify(ctx, t('ideas.notReady'), 'warn');
    return;
  }
  try {
    actions.sendPrompt(text);
  } catch (error) {
    notify(
      ctx,
      t('ideas.failed', { detail: error && error.message ? error.message : String(error) }),
      'error',
    );
  }
}

function uniqueTopics(state) {
  const raw = state && state.topics;
  const values = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const text = typeof value === 'string'
      ? value
      : (value && (value.title || value.text || value.label) ? String(value.title || value.text || value.label) : '');
    const clean = text.trim().slice(0, 60);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 3) break;
  }
  return out;
}

function fromMessages(state) {
  const messages = state && Array.isArray(state.messages) ? state.messages : [];
  const seen = new Set();
  const out = [];
  for (let i = messages.length - 1; i >= 0 && out.length < 3; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== 'user') continue;
    const text = typeof message.text === 'string' ? message.text : '';
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function createIdeasPage(ctx) {
  const listHost = el('div', { class: 'v35-list' });
  const historyHost = el('section', { class: 'v35-panel ideas-history', attrs: { hidden: 'hidden' } });

  const root = el(
    'section',
    { class: 'v35-page v35-page--ideas', attrs: { role: 'region', 'aria-label': t('ideas.title') } },
    el('header', { class: 'v35-page__head' },
      el('div', { class: 'v35-page__heading' },
        el('div', { class: 'v35-page__icon' }, svgIcon('lightbulb', 20)),
        el('div', {},
          el('h2', { class: 'v35-page__title', text: t('ideas.title') }),
          el('p', {
            class: 'v35-page__subtitle',
            text: t('ideas.subtitle'),
          }),
        ),
      ),
    ),
    el('div', { class: 'v35-page__scroll' },
      el('section', { class: 'v35-panel' },
        el('div', { class: 'v35-panel__title', text: t('ideas.try') }),
        listHost,
      ),
      historyHost,
    ),
  );

  function ideaCard(idea) {
    const card = el(
      'button',
      {
        class: 'v35-item card v35-item--clickable ideas-card',
        type: 'button',
        attrs: {
          'aria-label': t('ideas.startTaskAria', {
            title: idea.titleKey ? t(idea.titleKey) : idea.title,
          }),
        },
        on: { click: () => send(ctx, idea.prompt) },
      },
      el('div', { class: 'ideas-card__emoji', attrs: { 'aria-hidden': 'true' } }, svgIcon(idea.icon || 'sparkles', 18)),
      el('div', { class: 'v35-item__main' },
        el('div', {
          class: 'v35-item__title',
          text: idea.titleKey ? t(idea.titleKey) : idea.title,
        }),
        el('div', { class: 'v35-item__meta', text: idea.description }),
      ),
      el('div', { class: 'ideas-card__go' }, svgIcon('arrow-up-right', 16)),
    );
    return card;
  }

  function topicSection(topic) {
    return el(
      'section',
      { class: 'ideas-topic' },
      el('h3', { class: 'ideas-topic__title' },
        svgIcon(topic.icon, 15),
        el('span', { text: topic.titleKey ? t(topic.titleKey) : topic.title }),
      ),
      el('div', { class: 'ideas-topic__items' }, ...topic.items.map(ideaCard)),
    );
  }

  function renderHistory(state) {
    const topics = uniqueTopics(state).length ? uniqueTopics(state) : fromMessages(state);
    clear(historyHost);
    if (!topics.length) {
      historyHost.setAttribute('hidden', '');
      return;
    }
    historyHost.removeAttribute('hidden');
    historyHost.append(el('div', { class: 'v35-panel__title', text: t('ideas.continue') }));
    for (const topic of topics) {
      historyHost.append(ideaCard({
        emoji: '↻',
        title: topic,
        description: t('ideas.continueDesc'),
        prompt: `接着我们之前聊过的「${topic}」继续。先简要回顾我们已确认的内容，再列出 3 个最值得继续推进的方向，并直接开始其中最有价值的一个。`,
      }));
    }
  }

  let lastTopicsKey = '';
  let lastRendered = false;

  function update(state) {
    if (state && state.view && state.view !== VIEW_ID) return;
    renderHistory(state || {});
    if (!lastRendered) {
      clear(listHost);
      for (const topic of TOPICS) listHost.append(topicSection(topic));
      lastRendered = true;
    }
    const topics = uniqueTopics(state || {}).join('|') + '::' + fromMessages(state || {}).join('|');
    if (topics !== lastTopicsKey) {
      lastTopicsKey = topics;
      renderHistory(state || {});
    }
  }

  return { el: root, update };
}
