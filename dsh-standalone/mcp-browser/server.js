#!/usr/bin/env node
// server.js — MCP browser server: the "hands" of the Personal Agent kernel.
//
// Speaks MCP JSON-RPC 2.0 over stdio (newline-delimited). Zero third-party
// dependencies. One process is spawned per DSH user/session by dsh-mcp-client;
// browser tokens live only in client.js's in-memory map, so multi-user
// isolation is structural: no token or browser state ever crosses processes.
//
// Protocol methods: initialize, notifications/initialized, ping, tools/list,
// tools/call. Every tool failure is returned as a standard MCP tool result with
// isError:true — the server never crashes on a bad call.

import readline from 'node:readline';
import {
  openSession,
  navigate,
  closeSession,
  evaluate,
  action,
  resolveSessionId,
  GatewayError,
  UrlValidationError,
} from './client.js';

const SERVER_INFO = Object.freeze({ name: 'personal-agent-mcp-browser', version: '1.0.0' });
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2026-07-28',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);
const DEFAULT_PROTOCOL_VERSION = '2026-07-28';

// Identity supplied by DSH when it spawns one MCP process per user/session.
// Captured for diagnostics only; never echoed to the model as a credential.
const DSH_USER_ID = process.env.DSH_USER_ID || '';
const DSH_SESSION_ID = process.env.DSH_SESSION_ID || '';

function clampEnvInt(raw, fallback, min, max) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback;
}

const DEFAULT_MAX_CHARS = clampEnvInt(process.env.MCP_MAX_RESULT_CHARS, 8000, 200, 100000);
const SEARCH_WAIT_MS = clampEnvInt(process.env.MCP_SEARCH_WAIT_MS, 2000, 0, 10_000);
// Screenshots are returned as MCP image blocks so vision-capable models really
// see the page. Cap the decoded bytes so a heavy capture can never bloat the
// stdio JSON-RPC frame or the durable attachment store; over the cap the tool
// degrades to metadata text. (The gateway already retries a smaller JPEG when
// its own 2 MB cap is crossed.)
const DEFAULT_SCREENSHOT_MAX_BYTES = clampEnvInt(process.env.MCP_SCREENSHOT_MAX_BYTES, 1_000_000, 64_000, 4_000_000);
// Canonical RFC 4648 base64: dsh-mcp-client rejects whitespace/URL-safe forms.
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const INSTRUCTIONS = [
  '你正在通过 MCP 控制一个真实的隔离浏览器（非模拟）。',
  '重要：只有当你确实需要访问网页（搜索/查资料/打开网站）时，才调用 browser_session_open；普通问候/闲聊/纯知识问答不要调用浏览器工具。',
  'browser_session_open 会申请浏览器沙盒：若被拒绝或超时，工具会返回错误——请如实告知用户，改用非浏览器能力回答，绝不编造网页/价格/结果。',
  '整个任务只调用一次 browser_session_open；打开后所有后续工具(navigate/search/extract/click/fill/scroll/key/screenshot)都省略 sessionId，会自动复用该会话。绝对不要重复打开会话。',
  '不要在任务结束时调用 browser_close：沙盒会在最后一次操作后 10 分钟由系统自动回收；过早关闭会破坏复用和实时画面。只有用户明确要求立即关闭时才调用。',
  '所有文本均来自真实页面；如果搜索页没有可提取内容，请如实说明没有结果，不要编造。',
  '仅允许访问公网 http(s) 地址，内网/本机/云元数据地址会被拦截。',
  '工具结果可能被截断；如需更多内容可用 selector 或 maxChars 调整。',
  '需要从页面进入详情页时先用 browser_get_links 或 browser_search 返回的真实链接导航，不要凭记忆猜 URL 反复 navigate；若某个 URL 解析失败或 404，立即换来源并改用真实链接，不要继续猜——同一站点连续失败 2 次就换站点或用其他来源回答，避免在任务时限内空转。',
  '时间有限：优先用最少的工具调用拿到关键信息；如果连续 2 次点击选择器返回 "selector not found"，不要再猜选择器，立即改用 browser_get_links 取真实链接或 browser_extract_page 读取整页正文。',
  'SPA 页面策略：如果 browser_get_links 返回「当前页面没有匹配的可访问链接」，或目标站点是 SPA（如英皇戏院 emperorcinemas.com、银河澳门 galaxymacau.com / cinematicketing.galaxymacau.com 等 icirena 框架），这是服务端只返回壳、内容由 JS 渲染的正常现象。绝对不要用 bash/curl 下载或分析 main.js、也不要猜 JS 路由；改为在浏览器里操作：打开官网首页后用 browser_extract_page 读当前正文找导航文字，用 browser_click 点击导航元素（可按文本线索构造 CSS 选择器），必要时用 browser_screenshot 确认页面已渲染（该工具会把真实截图作为图片返回，视觉模型可直接看到；非视觉模型会自动降级为文本元数据）；或用 browser_search 搜索「站点名 + 场次/购票/showtimes」拿真实 URL 再 browser_navigate；也可直接尝试常见路径 /showtimes、/cinema、/tickets、/movie。',
  '硬规则：同一 URL 或同一策略连续失败 2 次（导航失败、404、点击无效、selector not found 等）就立即换策略/换来源；任何单一策略最多尝试 3 次，第 3 次失败必须换策略（换搜索引擎、换站点或换点击/截图方式），不要反复重试同一 URL，避免在任务时限内空转。',
].join('\n');

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const SESSION_ID_PROP = {
  type: 'string',
  description: '浏览器会话 ID。省略时使用本进程最近打开的会话。',
};

const TOOLS = Object.freeze([
  {
    name: 'browser_session_open',
    description:
      '申请一个隔离浏览器沙盒（真实 Chromium，通过 mirror-gateway）。如果当前会话 10 分钟内已有可用沙盒会直接复用；否则会弹出审批卡，等待用户批准后才真正启动浏览器。返回 sessionId 与 wsPath。安全 token 只保存在 MCP 进程内存中。只有在你确实需要访问网页时才调用本工具——普通对话不要调用。',
    inputSchema: {
      type: 'object',
      properties: {
        initialUrl: {
          type: 'string',
          description: '可选的初始导航地址，仅允许公网 http(s) URL。',
        },
        viewport: {
          type: 'object',
          description: '视口尺寸：width 640-1920，height 480-1200；默认 1280x800。',
          properties: {
            width: { type: 'integer' },
            height: { type: 'integer' },
          },
          additionalProperties: false,
        },
        quality: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description: '画质预设，默认 normal。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_navigate',
    description:
      '让浏览器导航到指定公网 URL。仅允许 http(s)；内网地址、回环地址、云元数据地址与解析到私网的域名均被拦截。若目标是 SPA（如 icirena 框架的影院票务站），不要用 bash/curl 分析 JS 或猜路由：先访问官网首页，再用 browser_extract_page / browser_click / browser_search 找到真实场次页（browser_screenshot 返回真实截图，视觉模型可看到并用于确认渲染）；同一 URL 或策略连续失败 2 次立即换策略。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '目标公网 URL（http 或 https）。' },
        sessionId: SESSION_ID_PROP,
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_search',
    description:
      '用 Google 或 Bing 搜索关键词：真实导航到搜索结果页，等待约 2 秒后提取页面正文文本并返回。只返回真实抓取到的文本；若页面没有可提取内容则明确说明 no results，绝不伪造搜索结果。在 SPA 站点上尤其有效：搜索「站点名 + 场次/购票/showtimes/tickets」可直接拿到真实 URL，无需猜路由或分析 JS；拿到结果后优先用 browser_navigate 打开其中的真实链接。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词。' },
        engine: {
          type: 'string',
          enum: ['google', 'bing'],
          description: '搜索引擎，默认 google。',
        },
        sessionId: SESSION_ID_PROP,
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_extract_page',
    description:
      '从当前页面提取可见文本：不传 selector 时取 document.body.innerText；传 selector 时取该元素的 innerText/textContent。通过网关的 CDP evaluate 接口真实执行，表达式由服务端用 JSON.stringify 安全构造，不接受模型注入的 JS 源码。SPA 页面内容由 JS 渲染后可用本工具读取当前正文；当 browser_get_links 返回空时，先用本工具读页面文本，不要用 bash/curl 分析 JS。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: {
          type: 'string',
          description: '可选 CSS 选择器；省略则提取整页正文。',
        },
        sessionId: SESSION_ID_PROP,
        maxChars: {
          type: 'integer',
          minimum: 200,
          maximum: 100000,
          description: '返回文本最大字符数，默认 8000。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_get_links',
    description: '列出当前页面上的链接（锚文本 + 绝对 URL，可选 CSS 过滤）。当 extract_page 只给文本、不知道 href 时，用本工具取得真实链接再 navigate，不要凭记忆猜 URL。注意：SPA 页面（如 icirena 框架站点）服务端只返回壳，返回空是正常结果；此时不要用 bash/curl 下载或分析 JS、猜路由，改用 browser_extract_page 读正文、browser_click 点击导航（browser_screenshot 返回真实截图，视觉模型可看到），或用 browser_search 搜索「站点名 + 场次/购票/showtimes」拿真实 URL。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '可选 CSS 选择器，只取匹配链接；默认取页面全部 <a>。' },
        limit: { type: 'integer', description: '最多返回条数，默认 40，上限 200。' },
        sessionId: SESSION_ID_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_click',
    description: '点击页面上匹配 CSS 选择器的第一个元素（通过 CDP 真实鼠标事件）。SPA 站点可先用 browser_extract_page 读正文定位导航元素，再用本工具点击；同一站点连续 2 次点击无效（含 selector not found）就换策略，不要反复猜选择器。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '要点击元素的 CSS 选择器。' },
        sessionId: SESSION_ID_PROP,
      },
      required: ['selector'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_fill',
    description:
      '向匹配 CSS 选择器的输入框填入文本（通过 CDP 输入事件）。出于隐私考虑，只返回填入长度，不回显文本内容。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '目标输入框的 CSS 选择器。' },
        text: { type: 'string', description: '要填入的文本。' },
        sessionId: SESSION_ID_PROP,
      },
      required: ['selector', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_scroll',
    description: '在页面上垂直滚动指定像素（deltaY 为正向下滚动，为负向上滚动）。',
    inputSchema: {
      type: 'object',
      properties: {
        deltaY: { type: 'number', description: '垂直滚动像素数。' },
        sessionId: SESSION_ID_PROP,
      },
      required: ['deltaY'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_key',
    description: '向当前焦点元素发送一个按键，例如 Enter、Tab、Escape 或 Ctrl+A。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '按键名称或组合键。' },
        sessionId: SESSION_ID_PROP,
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_screenshot',
    description:
      '对当前页面截图，并把真实截图图片（image block，JPEG）返回给模型：视觉模型可以直接看到页面内容，用来确认 SPA 是否已渲染、找按钮/文字、核对点击结果或判断下一步操作。结果同时附带格式/字节数文本元数据，base64 不会出现在文本里。当前模型不支持图片输入时，DSH 会自动降级为文本说明，不影响其他工具。图片超过上限（默认约 1 MB）时只返回元数据文本（可换更小视口重开会话后再试）；不需要图片时传 includeImage=false。实时画面仍可通过 session 的 wsPath 的 screencast 查看；若想确定按钮/链接的精确选择器，配合 browser_extract_page 读文本、browser_get_links 取链接，再用 browser_click 点击。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: SESSION_ID_PROP,
        includeImage: {
          type: 'boolean',
          description: '是否把截图作为图片返回，默认 true。仅为确认截图成功、不需要看图片时设为 false。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_close',
    description:
      '通常不要调用：沙盒浏览器会在最后一次操作后 10 分钟由系统自动回收，任何浏览器工具都会刷新这个计时器。只有当用户明确要求立即关闭浏览器时才调用本工具；调用会真实终止对应 Chromium 进程并清理临时 profile，之后该 sessionId 不可再用。',
    inputSchema: {
      type: 'object',
      properties: { sessionId: SESSION_ID_PROP },
      additionalProperties: false,
    },
  },
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeMaxChars(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_CHARS;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_MAX_CHARS;
  return Math.min(100000, Math.max(200, Math.floor(n)));
}

// Truncate by Unicode code points without materializing the whole string.
function truncateText(value, maxChars = DEFAULT_MAX_CHARS) {
  let text;
  if (value === undefined || value === null) {
    text = '';
  } else if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  const limit = normalizeMaxChars(maxChars);
  const out = [];
  let count = 0;
  let truncated = false;
  for (const ch of text) {
    if (count >= limit) {
      truncated = true;
      break;
    }
    out.push(ch);
    count += 1;
  }
  if (!truncated) return text;
  return `${out.join('')}\n… [结果已截断：仅显示前 ${limit} 个字符，原始长度约 ${text.length}]`;
}

function safeMessage(error) {
  let message = error?.message || String(error);
  message = message.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  return message.slice(0, 2000);
}

// Identify a supported raster image from its magic bytes. The gateway normally
// returns JPEG, but accepting PNG/WebP/GIF matches the durable image vocabulary
// and lets a mismatched mimeType field be corrected instead of trusted blindly.
function sniffImageMediaType(data) {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6) {
    const head = data.subarray(0, 6).toString('latin1');
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF'
    && data.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return '';
}

function textResult(text, maxChars = DEFAULT_MAX_CHARS) {
  return { content: [{ type: 'text', text: truncateText(text, maxChars) }] };
}

function errorResult(message) {
  return {
    content: [{ type: 'text', text: truncateText(message, 2000) }],
    isError: true,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Build the CDP evaluate expression safely: user data only ever appears as a
// JSON-stringified literal, never as raw JS source.
function buildExtractExpression(selector) {
  if (selector === undefined || selector === null || selector === '') {
    return `(()=>{const b=document.body;return b?(b.innerText||b.textContent||''):'';})()`;
  }
  const literal = JSON.stringify(selector);
  return `(()=>{try{const e=document.querySelector(${literal});return e?(e.innerText||e.textContent||''):'';}catch(_){return '';}})()`;
}

async function extractPageText({ selector, sessionId: explicitId, maxChars } = {}) {
  const sessionId = resolveSessionId(explicitId);
  if (selector !== undefined && selector !== null && typeof selector !== 'string') {
    throw new GatewayError('selector 必须是字符串', { code: 'INVALID_SELECTOR' });
  }
  if (typeof selector === 'string' && Array.from(selector).length > 1000) {
    throw new GatewayError('selector 过长（上限 1000 字符）', { code: 'INVALID_SELECTOR' });
  }
  const expression = buildExtractExpression(selector);
  const data = await evaluate(sessionId, expression);
  let value = data?.value;
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') {
    try {
      value = JSON.stringify(value);
    } catch {
      value = String(value);
    }
  }
  return truncateText(value, normalizeMaxChars(maxChars));
}

// Extract real anchor links from the current page. Returns a bounded array;
// used by browser_search so the model can navigate to REAL result URLs instead
// of guessing (guessing was the actual timeout driver in the Macau ticket run).
async function collectPageLinks(sessionId, { limit = 12, selector = '' } = {}) {
  const sel = typeof selector === 'string' && selector.trim() ? selector.trim() : 'a[href]';
  const expression =
    `(function(){var out=[];var els=document.querySelectorAll(${JSON.stringify(sel)});` +
    `for(var i=0;i<els.length&&out.length<${limit};i++){var e=els[i];var t=(e.innerText||e.textContent||'').replace(/\\s+/g,' ').trim();` +
    `var h=e.href||'';if(h&&/^https?:/i.test(h))out.push({text:t.slice(0,120),url:h.slice(0,1000)});}` +
    `return {ok:true,links:out};})()`;
  const data = await evaluate(sessionId, expression);
  const links = Array.isArray(data?.value?.links) ? data.value.links : [];
  return links.filter((link) => link && typeof link.url === 'string' && link.url);
}

// ---------------------------------------------------------------------------
// Tool dispatch — all failures become isError:true tool results
// ---------------------------------------------------------------------------

async function callTool(params) {
  const name = params?.name;
  const args = isPlainObject(params?.arguments) ? params.arguments : {};

  try {
    switch (name) {
      case 'browser_session_open': {
        if (args.initialUrl !== undefined && typeof args.initialUrl !== 'string') {
          return errorResult('initialUrl 必须是字符串');
        }
        if (args.viewport !== undefined && !isPlainObject(args.viewport)) {
          return errorResult('viewport 必须是 { width, height } 对象');
        }
        if (args.quality !== undefined && !['low', 'normal', 'high'].includes(args.quality)) {
          return errorResult('quality 只能是 low、normal 或 high');
        }
        // Idempotent: reuse an existing live session instead of opening a new
        // one. The LLM sometimes calls this tool once per step; a fresh session
        // each time burns the concurrency limit and loses page context.
        let result;
        try {
          const existing = resolveSessionId(undefined);
          result = {
            ok: true,
            sessionId: existing,
            wsPath: `/ws/mirror/${existing}`,
            status: 'reused',
            runtime: 'existing',
            viewport: args.viewport || null,
            quality: args.quality || 'normal',
            note: '复用已存在的浏览器会话；不要再次打开新会话。',
          };
        } catch {
          result = await openSession({
            initialUrl: args.initialUrl,
            viewport: args.viewport,
            quality: args.quality,
          });
        }
        return textResult(JSON.stringify(result, null, 2));
      }

      case 'browser_navigate': {
        if (typeof args.url !== 'string' || !args.url.trim()) {
          return errorResult('url 必须是非空字符串');
        }
        const sessionId = resolveSessionId(args.sessionId);
        const result = await navigate(sessionId, args.url);
        return textResult(`导航成功。\n会话：${sessionId}\nURL：${result.url}`);
      }

      case 'browser_search': {
        if (typeof args.query !== 'string' || !args.query.trim()) {
          return errorResult('query 必须是非空字符串');
        }
        const engine = args.engine === undefined ? 'google' : args.engine;
        if (engine !== 'google' && engine !== 'bing') {
          return errorResult('engine 只能是 google 或 bing');
        }
        const query = args.query.trim();
        const sessionId = resolveSessionId(args.sessionId);
        const encoded = encodeURIComponent(query);
        const searchUrl = engine === 'google'
          ? `https://www.google.com/search?q=${encoded}`
          : `https://www.bing.com/search?q=${encoded}`;
        await navigate(sessionId, searchUrl);
        await sleep(SEARCH_WAIT_MS);
        // Prefer the results region; fall back to full body text. Bing uses
        // #b_results, Google uses #search. The extractor returns empty when a
        // selector does not match, so we try both before falling back.
        let text = await extractPageText({ sessionId, selector: '#b_results', maxChars: DEFAULT_MAX_CHARS });
        if (!text || !text.trim()) {
          text = await extractPageText({ sessionId, selector: '#search', maxChars: DEFAULT_MAX_CHARS });
        }
        if (!text || !text.trim()) {
          text = await extractPageText({ sessionId, maxChars: DEFAULT_MAX_CHARS });
        }
        if (!text.trim()) {
          return textResult(
            `no results：在 ${engine} 搜索结果页没有提取到任何文本。查询：${query}\n搜索页：${searchUrl}`,
          );
        }
        // Append the REAL result URLs so the agent navigates via get_links /
        // these URLs instead of guessing domains (the Macau task burned 17
        // navigations + 10 blind clicks guessing URLs and timed out).
        let links = [];
        try {
          links = await collectPageLinks(sessionId, { limit: 12 });
        } catch {
          // Link extraction is best-effort; text results still stand.
        }
        let result = `以下为 ${engine} 搜索结果页的真实页面文本（查询：${query}，URL：${searchUrl}）：\n\n${text}`;
        if (links.length) {
          const lines = links.map((link, i) => `${i + 1}. ${link.text || '(无文本)'} -> ${link.url}`);
          result += `\n\n[本页真实链接：请优先用 browser_navigate 打开以下 URL，或用 browser_get_links 取更多，不要凭记忆猜网址]\n${lines.join('\n')}`;
        }
        return textResult(result);
      }

      case 'browser_extract_page': {
        const sessionId = resolveSessionId(args.sessionId);
        const text = await extractPageText({
          selector: args.selector,
          sessionId,
          maxChars: args.maxChars,
        });
        if (!text.trim()) {
          return textResult('页面没有可提取的文本（选择器未匹配到元素，或页面正文为空）。');
        }
        return textResult(text, normalizeMaxChars(args.maxChars));
      }

      case 'browser_get_links': {
        const sessionId = resolveSessionId(args.sessionId);
        const limit = Number.isFinite(Number(args.limit))
          ? Math.min(200, Math.max(1, Math.floor(Number(args.limit))))
          : 40;
        if (args.selector !== undefined && typeof args.selector !== 'string') {
          return errorResult('selector 必须是字符串');
        }
        const selector = typeof args.selector === 'string' && args.selector.trim()
          ? args.selector.trim()
          : 'a[href]';
        let links;
        try {
          links = await collectPageLinks(sessionId, { limit, selector });
        } catch (error) {
          return errorResult(safeMessage(error));
        }
        if (!links.length) {
          const selectorHint = selector === 'a[href]' ? '' : `（选择器：${selector}）`;
          return textResult(
            `当前页面没有匹配的可访问链接${selectorHint}。\n` +
            '这通常是 SPA（服务端只返回 HTML 壳、内容由 JS 渲染）或元素尚未渲染完成，属于正常结果。\n' +
            '不要用 bash/curl 下载或分析 main.js，也不要猜 JS 路由；请改用浏览器内方式：\n' +
            '1) browser_extract_page 读取当前页面文本；\n' +
            '2) browser_click 点击页面上的导航元素（可用页面文本线索构造 CSS 选择器）；\n' +
            '3) browser_search 搜索「站点名 + 场次/购票/showtimes」拿真实 URL，再 browser_navigate；\n' +
            '4) 直接尝试常见路径：/showtimes、/cinema、/tickets、/movie；\n' +
            '5) 必要时 browser_screenshot 确认页面已渲染（视觉模型可直接看到返回的截图图片；非视觉模型会自动降级为文本元数据）。\n' +
            '同一 URL/策略连续失败 2 次立即换来源/换策略；任何单一策略最多尝试 3 次，第 3 次失败必须换策略。',
          );
        }
        const lines = links.map((l, i) => `${i + 1}. ${l.text || '(无文本)'} -> ${l.url}`);
        return textResult(`当前页面的链接（共 ${links.length} 条）：
${lines.join('\n')}`);
      }

      case 'browser_click': {
        if (typeof args.selector !== 'string' || !args.selector.trim()) {
          return errorResult('selector 必须是非空字符串');
        }
        const sessionId = resolveSessionId(args.sessionId);
        await action(sessionId, { type: 'click', selector: args.selector });
        return textResult(`已点击元素：${args.selector}`);
      }

      case 'browser_fill': {
        if (typeof args.selector !== 'string' || !args.selector.trim()) {
          return errorResult('selector 必须是非空字符串');
        }
        if (typeof args.text !== 'string') {
          return errorResult('text 必须是字符串');
        }
        const sessionId = resolveSessionId(args.sessionId);
        await action(sessionId, { type: 'fill', selector: args.selector, text: args.text });
        // Never echo the filled text — it may be a password or other secret.
        return textResult(`已向 ${args.selector} 填入文本（长度 ${Array.from(args.text).length} 字符）。`);
      }

      case 'browser_scroll': {
        if (typeof args.deltaY !== 'number' || !Number.isFinite(args.deltaY)) {
          return errorResult('deltaY 必须是有限数字');
        }
        const sessionId = resolveSessionId(args.sessionId);
        await action(sessionId, { type: 'scroll', deltaY: args.deltaY });
        return textResult(`已滚动页面：deltaY=${args.deltaY}`);
      }

      case 'browser_key': {
        if (typeof args.key !== 'string' || !args.key.trim()) {
          return errorResult('key 必须是非空字符串');
        }
        const sessionId = resolveSessionId(args.sessionId);
        await action(sessionId, { type: 'key', key: args.key });
        return textResult(`已发送按键：${args.key}`);
      }

      case 'browser_screenshot': {
        if (args.includeImage !== undefined && typeof args.includeImage !== 'boolean') {
          return errorResult('includeImage 必须是布尔值');
        }
        const sessionId = resolveSessionId(args.sessionId);
        const data = await action(sessionId, { type: 'screenshot' });
        const rawBase64 = data?.data ?? data?.base64 ?? data?.screenshot;
        if (typeof rawBase64 !== 'string' || !rawBase64) {
          return errorResult('网关未返回截图数据（data 字段为空），无法确认截图成功。');
        }
        // Normalize to canonical base64 (no whitespace/URL-safe aliases): the
        // DSH MCP client rejects any other encoding for image blocks.
        const compact = rawBase64.replace(/\s+/g, '');
        if (!compact || !CANONICAL_BASE64.test(compact)) {
          return errorResult('网关返回的截图 base64 非法，无法生成图片结果。');
        }
        const bytes = Buffer.from(compact, 'base64');
        if (bytes.length === 0) {
          return errorResult('网关返回的截图数据为空，无法生成图片结果。');
        }
        // Trust the bytes, not the gateway's mimeType field: DSH's attachment
        // layer sniffs signatures too, and a declared type that disagrees with
        // the bytes would surface as a confusing image-admission refusal.
        const mimeType = sniffImageMediaType(bytes);
        if (!mimeType) {
          return errorResult('网关返回的截图不是受支持的图片格式（仅支持 PNG/JPEG/WebP/GIF）。');
        }
        const canonicalBase64 = bytes.toString('base64');
        const metadata = {
          ok: true,
          mimeType,
          bytes: bytes.length,
          approxBase64Chars: canonicalBase64.length,
          maxBytes: DEFAULT_SCREENSHOT_MAX_BYTES,
        };
        if (args.includeImage === false) {
          return textResult(JSON.stringify({
            ...metadata,
            imageIncluded: false,
            note: '调用方指定 includeImage=false，仅返回截图元数据；截图已由真实浏览器捕获。',
          }, null, 2));
        }
        if (bytes.length > DEFAULT_SCREENSHOT_MAX_BYTES) {
          return textResult(JSON.stringify({
            ...metadata,
            imageIncluded: false,
            note: `截图超过 ${DEFAULT_SCREENSHOT_MAX_BYTES} 字节上限，未附带图片以免撑爆上下文。可换用更小的视口（如 1024x768）重新打开会话后再截图，或改用 browser_extract_page 读取文本；实时画面可通过 wsPath 的 screencast 查看。`,
          }, null, 2));
        }
        // Return the image as a standard MCP image block. DSH's MCP client
        // persists it as a durable attachment only when the active model
        // declares image input; otherwise it projects the block to explanatory
        // text automatically, so non-vision models degrade gracefully.
        return {
          content: [
            {
              type: 'text',
              text: truncateText(JSON.stringify({
                ...metadata,
                imageIncluded: true,
                note: '截图已由真实浏览器捕获，并作为 image block 附在本结果中：视觉模型可直接查看页面内容。非视觉模型或无法读取图片时 DSH 会自动降级为文本说明，可忽略图片；实时画面仍可通过 wsPath 的 screencast 查看。',
              }, null, 2)),
            },
            { type: 'image', data: canonicalBase64, mimeType },
          ],
        };
      }

      case 'browser_close': {
        const sessionId = resolveSessionId(args.sessionId);
        await closeSession(sessionId);
        return textResult(`浏览器会话已关闭：${sessionId}`);
      }

      default:
        return errorResult(`未知工具：${String(name)}`);
    }
  } catch (error) {
    // Protocol-safe: every failure is an MCP tool error, never a crash.
    return errorResult(safeMessage(error));
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC layer
// ---------------------------------------------------------------------------

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

async function dispatch(message) {
  if (!isPlainObject(message) || typeof message.method !== 'string') {
    return jsonRpcError(message?.id ?? null, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;
  const isNotification = id === undefined;

  try {
    switch (method) {
      case 'initialize': {
        // DSH 0.3.0-rc.3's MCP SDK negotiates modern versions (2026-07-28)
        // via a separate `server/discover` path. Our server implements the
        // classic `initialize` path, so it must answer with a LEGACY version
        // or the SDK's legacy handshake rejects it with
        // "Server's protocol version is not supported".
        const protocolVersion = '2025-06-18';
        return jsonRpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        });
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null; // notifications have no response

      case 'ping':
        return isNotification ? null : jsonRpcResult(id, {});

      case 'tools/list':
        return jsonRpcResult(id, { tools: TOOLS });

      case 'tools/call': {
        const result = await callTool(params);
        return jsonRpcResult(id, result);
      }

      // Optional read-only capabilities: keep DSH happy if it probes them.
      case 'resources/list':
        return jsonRpcResult(id, { resources: [] });
      case 'prompts/list':
        return jsonRpcResult(id, { prompts: [] });

      default:
        return isNotification
          ? null
          : jsonRpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    return isNotification ? null : jsonRpcError(id, -32603, safeMessage(error));
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pending = new Set();

// Serialize dispatch. Tool calls mutate shared in-process state (the session
// token map / lastSessionId). If DSH pipelines requests, a `browser_search`
// arriving right after `browser_session_open` must observe the session that
// the open call just registered; concurrent dispatch caused a race where the
// search saw no session at all.
let dispatchChain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    send(jsonRpcError(null, -32700, 'Parse error'));
    return;
  }
  const task = dispatchChain
    .then(() => dispatch(message))
    .then((response) => {
      if (response) send(response);
    })
    .catch((error) => {
      send(jsonRpcError(null, -32603, safeMessage(error)));
    });
  dispatchChain = task.catch(() => {});
  pending.add(task);
  task.finally(() => pending.delete(task));
});

// Drain in-flight tool calls before stdin EOF closes the process.
rl.on('close', () => {
  Promise.allSettled([...pending]).then(() => {
    // Give stdout a tick to flush buffered responses.
    setImmediate(() => {});
  });
});

process.on('uncaughtException', (error) => {
  // Never crash the MCP process; report on stderr without exposing tokens.
  process.stderr.write(`[mcp-browser] uncaughtException: ${safeMessage(error)}\n`);
});
process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[mcp-browser] unhandledRejection: ${safeMessage(reason)}\n`);
});

process.stderr.write(
  `[mcp-browser] ready (user=${DSH_USER_ID || '-'} dshSession=${DSH_SESSION_ID || '-'})\n`,
);
