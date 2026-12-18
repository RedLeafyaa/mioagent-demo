# v42 — 图片显示能力调研与实现报告

> 子代理：v42-images　｜　工作区：`/home/aoi/bishe/dockerdemo/`
> 背景：用户要「找流浪地球的海报发给我」，强调不是让 lead 直接下载图片，而是 **MioAgent 产品本身要能把图片显示在页面上**（像主项目餐厅案例那样：爬到链接 → 用户端显示真实图片）。

---

## 1. Muse 是怎么把图片显示出来的？（调研结论）

「Muse」这个名字有歧义，检索到三个候选，逐个核对：

| 候选 | 证据 | 与「页面直接显示图片」的关系 |
|---|---|---|
| **Meta Muse Image**（Meta Superintelligence Labs，集成在 Meta AI / WhatsApp / Instagram） | 官方公告 [Introducing Muse Image](https://about.fb.com/news/2026/07/introducing-muse-image-meta-ai/) 明确写「generate images … share anywhere — including directly to your chat, story, or feed」；页面正文把每张生成图用标准 Markdown `![alt](https://about.fb.com/wp-content/uploads/...jpg)` 贴出，浏览器渲染成内嵌 `<img>`。 | **最贴近用户描述**：生成/找到的图片作为内联图片直接出现在对话流里，不是只给链接。 |
| muse.ai（视频平台） | 搜索结果主要为视频/AI 生成站点，无「聊天回复里图片呈现方式」的可核实资料。 | 无法证实，不作为依据。 |
| 各类 Chat UI 组件 | [Semi Design Chat](https://semi.design/zh-CN/plus/chat) 文档说明其对话基于 MarkdownRender，「可实现图片、表格、链接…」；[CommonMark 图片语法](https://commonmark.org/help/tutorial/08-images.html) 即 `![alt](url)`。`markdown-it` 等解析器把 image token 渲染成 `<img>`。 | 印证行业通用做法：Markdown `![](url)` → `<img>` 内联渲染。 |

**结论**：用户看到的「Muse 直接把图片显示在网页上」，本质是 **把图片 URL 以 Markdown 图片语法（或等价的 image artifact 卡片）输出，前端渲染成真正的 `<img>` 元素**，而不是仅在文本里给一个可点击链接，也不是必须先把图片二进制下载到前端目录。是否「下载到静态资源目录」只是图片来源问题；**显示能力的核心是前端把图片 URL 渲染成 `<img>`**。

--> 所以我们缺的不是下载器，而是「消息里的图片 URL → 页面上真实 `<img>`」这条渲染链路。现状恰好没有。

---

## 2. 我们现状：确认图片不会被显示

| 文件 | 现状 | 结论 |
|---|---|---|
| `web/js/utils/markdown.js` | `inline()` 只识别 `` `code` ``、`[label](url)` 链接、`**粗体**`、`*斜体*`；没有 `![alt](url)` 分支，没有 `<img>` 创建逻辑。 | **`![](url)` 会被当成普通文本原样显示**；单独的图片 URL 也只是段落文字。 |
| `web/js/components/chat-stream.js` | `extractSources()` 用 `URL_PATTERN` 抓消息里所有 http(s) URL，渲染成「来源」小标签 `<a>`；主体走 `renderMarkdown(message.text)`。 | 图片 URL 只会变成「来源」文字链，**没有图片预览**。 |
| `mirror-gateway/agent-core/event-stream.js` | `normalizeEvent` 的 `text` 分支只做截断/清洗后原样放进 `chat.message.text`（流式快照）。 | 图片 URL 原样穿过，前端能否显示完全取决于 markdown 渲染层。无结构化图片事件。 |
| `mirror-gateway/artifacts/store.js` | 按扩展名把文件分类为 `image` 等，提供 `list/read/remove`；下载接口 `Content-Disposition: attachment`。 | 交付物面板能列出图片文件，但**聊天消息里没有把 artifact 图片内联显示**的机制。 |
| `web/index.html` | CSP 原为 `img-src 'self' data: blob:`。 | 即使加了 `<img src="https://...">` 也会被 CSP 拦掉——这是隐藏的第三处阻断点，必须一并处理。 |

三处叠加：markdown 不解析 → chat 不预览 → CSP 拦截远程图。**所以现状 100% 不会显示图片。**

---

## 3. 本次实现（改动清单）

### 3.1 `web/js/utils/markdown.js`（核心）
- 新增并导出图片工具：
  - `isRenderableImageUrl(url)`：只接受 **http/https**、同源相对路径（`./assets/...`）、`data:image/*;base64`、`blob:`；拒绝 `javascript:` 等伪协议与超长 URL（≤4096）。
  - `isImageFileUrl(url)`：在上面基础上要求路径以 `.png/.jpg/.jpeg/.webp/.gif/.avif` 结尾（可带 `?query`）。
  - `createImageNode(url, alt, cls)`：用安全 `el()` 工厂创建 `<img>`（`loading=lazy`、`decoding=async`、圆角 CSS），**监听 `error`**：加载失败/被 CSP 拦时把 `<img>` 换成可点击的降级链接（不再出现白块）；点击图片打开 lightbox。
  - `openLightbox/closeLightbox`：点击放大预览，× / 背景 / `Esc` 关闭。
- 内联解析：`inline()` 在 `[` 链接分支**之前**处理 `![alt](url)`，命中即输出真实 `<img>`。
- 块级解析：单独成行的裸图片 URL（以图片扩展名结尾）渲染成 `figure.md__image-card` 预览卡片（含文件名 caption）。
- 代码块安全：`fenceNode`/行内 code 用 `textContent` 写入，代码块里的图片 URL **不会**被当成图片解析。
- 全程 **无 innerHTML**，只走既有 `el()` DOM 工厂。

### 3.2 `web/js/components/chat-stream.js`
- 引入 `isImageFileUrl`；`extractSources()` 跳过图片直链，避免同一张图既出预览卡片又出「来源」文字链（去重）。

### 3.3 `web/css/v42-images.css`（新建）
- `.md__img` / `.md__img--card`：`max-width:100%`、`height:auto`、圆角、卡片态。
- `.v42-image__fallback`：加载失败的降级链接样式（虚线边框、可点击）。
- `.md__image-card` / caption：裸 URL 卡片样式。
- `.v42-lightbox*`：全屏放大预览（含错误态）。

### 3.4 `web/index.html`
- 新增 `<link rel="stylesheet" href="./css/v42-images.css" />`。
- **CSP `img-src` 由 `'self' data: blob:` 扩为 `'self' data: blob: https: http:`**——否则远程图片 `<img>` 会被浏览器直接拦截，用户仍看不到照片。这是「真正显示图片」的必要条件；恶意/坏图由 onerror 降级为链接兜底。

### 3.5 `mirror-gateway/server.js`（prompt 引导）
- `buildPromptPrefix()` 的 `[提示]` 段追加 `[图片]` 引导：当用户要找图/海报/照片并要求直接显示时，agent 必须用 `![描述](图片直链URL)` 输出（直链以图片扩展名结尾；若已下载到静态目录则用 `./assets/...` 相对路径）；可单张或多张，也可把 URL 单独成行。
- 这样 agent 会主动产出渲染器能识别的图片语法，不必依赖它「碰巧」贴 markdown。

---

## 4. 图片从哪来（来源链路）
1. agent 用现有 `web_search` / `web_fetch` / 浏览器工具拿到**真实图片直链**（如电影海报 CDN 的 `.jpg` URL）。
2. prompt 引导让它以 `![](直链)` 或单独一行直链输出。
3. `event-stream.js` 原样把文本送到前端 → `renderMarkdown()` 渲染成 `<img>` → CSP 放行 → 页面显示真实图片。
4. 若图片 URL 失效/被目标站防盗链拦截 → onerror 降级为可点击链接，用户仍可手动打开。
5. 若后续选择「下载到静态资源目录」方案：把图片存到 `web/assets/` 并在回答里用 `![描述](./assets/xxx.jpg)`，同源路径在 CSP 下天然可显示。

> 注意：DSH 的 `web_search`/`web_fetch` 返回的是网页文本，不保证直接给出图片直链；因此第 2 步的 prompt 引导 + agent 用浏览器工具从页面 `<img src>` 抽取直链是关键。本次只实现「显示链路 + 输出引导」，未改工具层。

---

## 5. 验证
- `node --check web/js/utils/markdown.js` → OK
- `node --check web/js/components/chat-stream.js` → OK
- `node --check mirror-gateway/server.js` → OK
- 全程无 `innerHTML`；未重启 8790；未改其他文档。

## 6. 待 lead 决策 / 注意
- **CSP 放宽**：为了让远程 http(s) 图片真正显示，`img-src` 加入了 `https: http:`。这是显示图片的必要条件；如果安全策略不允许，可改为「网关图片代理」方案（同源 `/api/mirror/image-proxy?url=...`，带 SSRF 校验），届时前端把图片 URL 改写为代理路径即可——但那需要扩展本子代理的独占写路径（新增网关路由），请 lead 评估。
- 网关 8790 未重启；prompt 引导与前端改动生效需要网关重启或 HMR（前端静态文件 `Cache-Control: no-cache`，刷新页面即可拿到新 JS/CSS；prompt 改动需重启网关进程才生效）。
