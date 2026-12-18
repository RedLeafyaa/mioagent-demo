# MioAgent 界面设计审计与 v3.5 改造方案

> 作者：design3b（设计研究 + 审计子代理）
> 审计对象：`/home/aoi/bishe/dockerdemo/web/`
> 审计时间：2026-12-18 14:49（Asia/Shanghai）
> 本文只写文档，**没有修改 `web/` 下任何文件**。
> 结论先行：界面"丑"不是某一个颜色的问题，而是**四代皮肤叠加、设计 token 被大面积绕过、文案与图标体系分裂**共同造成的。先收口到一套 token / 一套组件 / 一套文案 / 一套图标，再谈具体配色，否则任何换肤都会被 6,000 行旧 CSS 稀释。

---

## 0. 摘要

### 0.1 一句话结论

现在的界面不是"没有设计"，而是"**有 4 套设计互相打架**"：v2 玻璃拟态（`components.css`）、v3.1/v3.2 补丁（`v31.css` / `v32.css`）、v3.4 运行态（`v32.css` 尾部）、v3.5 新页面（`js/components/{skills,scheduled,library}-page.js` 使用 `v35-*` 类，但 CSS 尚不存在）。结果是：

- 同一屏里能出现 **30 种圆角**、**30 种阴影**、**8 种字重**、**29 个间距值**；
- **86 处写死的 `font-size` 中有 65 处小于 12px**，最小 8.5px；
- 主文字 `--muted-2` 在白底上的对比度只有 **2.61:1**（WCAG AA 要求 4.5:1）；
- 485 个 CSS 类里 **172 个在 JS/HTML 中完全没有字面引用**（扣除动态拼接的状态类后仍有 **139 个**是死代码）；
- **74 个选择器**在两个以上 CSS 文件里重复定义；
- 界面里 **26 行 JS 使用 emoji 当图标/状态**，同时仓库里又有一套 100+ 图标的 SVG 系统；
- 文案 **繁体特征词 386 处 vs 简体特征词 93 处**，同一文件内并存，`index.html` 声明 `zh-Hant`，时间格式却用 `zh-CN`。

### 0.2 审计快照（并发编辑注意事项）

审计期间另一个子代理正在改 `web/`：`library-page.js`、`skills-page.js`、`scheduled-page.js` 分别在 14:46–14:49 出现，使用 33 个 `v35-*` 类；14:51–14:53 又新增了 `web/css/v35.css`（328 行，markdown/来源/消息操作等聊天渲染样式）与 `web/css/v35b.css`（338 行，composer 附件/记忆面板/连接器表单），二者**都是功能样式，不是 token 层**。截至 14:53，这 33 个 `v35-*` 页面类在 CSS 中仍然没有任何定义。本文 §2 的统计口径是审计快照时的 **9 个旧 CSS 文件（5,992 行）**，不含这 666 行新增文件。JS/CSS 行号可能随并发编辑漂移；**旧 CSS 文件的规则行号在本次快照内稳定**。§7 建议的皮肤文件名为 `v35-skin.css`，避免覆盖上面两个正在被使用的文件。

| 文件 | 行数 | 字节 | MD5（前 8 位） |
|---|---:|---:|---|
| `web/index.html` | 67 | 2965 | `e441d0c4` |
| `web/css/tokens.css` | 117 | 3135 | `7b62cd5f` |
| `web/css/layout.css` | 425 | 7892 | `bdf10730` |
| `web/css/components.css` | 2442 | 47676 | `29b2c7cf` |
| `web/css/viewport.css` | 737 | 13857 | `19bed162` |
| `web/css/drawer.css` | 618 | 11421 | `f87786b8` |
| `web/css/desktop.css` | 41 | 1147 | `3f4185c2` |
| `web/css/v31.css` | 6 | 435 | `0165b16f` |
| `web/css/v32.css` | 1455 | 33192 | `ec0f367e` |
| `web/css/sandbox.css` | 151 | 4417 | `3aa502c0` |

CSS 合计 **5,992 行 / 9 个文件**；`index.html` 顺序加载 9 个样式表（`tokens → layout → components → viewport → drawer → desktop → v31 → v32 → sandbox`）。

---

## 1. 研究结论：做得好的产品到底在坚持什么

### 1.1 设计系统（可落地的事实）

| 来源 | 关键做法 | 对我们的启示 | URL |
|---|---|---|---|
| **shadcn/ui** | 全部用 **语义 token 对**（`background/foreground`、`muted/muted-foreground`、`border`、`ring`、`destructive`）；圆角只有一个基准 `--radius: 0.625rem`，其余 `radius-sm…4xl` 由它推导；换主题只改 `:root`/`.dark` 的 token，不改组件类 | 我们已经有 token 文件，但组件里 80 个硬编码 hex、86 个字面字号绕过了它；应该反过来：**组件只允许引用 token** | [ui.shadcn.com/docs/theming](https://ui.shadcn.com/docs/theming)（已抓取） |
| **Radix UI / Radix Themes** | 行为（焦点、弹层、键盘）与视觉分离；用 `data-state` 选择器表达状态；强调可访问性与可组合原语 | 折叠、弹层、开关的状态应统一走 `aria-expanded` / `data-state`，而不是每处发明类名 | [radix-ui.com](https://www.radix-ui.com/) · [Primitives](https://www.radix-ui.com/primitives/docs/overview/introduction) |
| **Vercel Geist** | 高对比中性色阶、1px 边框、极克制阴影（"shadow-as-border"）、Geist 字体的负字距只用于大号拉丁展示字；浅色/深色成对 | 我们最该学的是"**用边框和留白分层，而不是用阴影和玻璃**"；同时不要照抄它的纯黑白品牌色 | [vercel.com/geist/introduction](https://vercel.com/geist/introduction)（已抓取） · [Colors](https://vercel.com/geist/colors) · [Font](https://vercel.com/font) |
| **Vercel Web Interface Guidelines** | 移动端点击目标最小 **44px**（桌面最小 24px）；移动端输入框字号 **≥16px**（防 iOS 自动缩放）；`tabular-nums`；所有状态（空/稀疏/密集/错误）都要设计；`prefers-reduced-motion`；禁止 `transition: all`；图标按钮必须有名字 | 我们：按钮 30/36/38px、输入框 11–14px、无 `tabular-nums`、有 139 个死类（空状态组件也在死代码里）——几乎每条都踩 | [vercel.com/design/guidelines](https://vercel.com/design/guidelines)（已抓取） |
| **Tailwind UI / Tailwind Plus** | 4px 基准的间距刻度、明确的组件密度（compact/comfortable）、每个组件都给全状态 | 我们的 29 个间距值不是刻度，而是"每次顺手写的"；应回到 4/8/12/16/20/24/32/40/48/64 | [tailwindcss.com/plus/ui-kit](https://tailwindcss.com/plus/ui-kit) |
| **Linear** | 高密度但安静：小字号、细边框、单强调色、键盘优先、动效 100–200ms | 信息密度可以高，但**层级要靠字重/颜色/间距三件事**，不是靠圆角和阴影 | [linear.app/method](https://linear.app/method) · [Brand](https://linear.app/brand) |
| **Apple HIG** | 44pt 触控、清晰层级、克制动效、Dynamic Type、尊重减少动态效果 | 与 Vercel 的 44px 规则一致，可作为我们移动端硬指标 | [developer.apple.com/design/human-interface-guidelines](https://developer.apple.com/design/human-interface-guidelines) |
| **Material 3** | 颜色按角色（primary/on-primary/surface/surface-container/outline）组织；48dp 触控；状态层（state layer）而不是给每个按钮加阴影 | 我们的"语义角色"不完整：只有 `--blue/--muted`，没有 `on-*`、没有容器层级；建议按角色命名 | [m3.material.io](https://m3.material.io/) |
| **awesome-design-systems** | 设计系统索引（组件、模式、token、工具） | 作为选型时的索引用，不直接提供规范 | [github.com/alexpate/awesome-design-systems](https://github.com/alexpate/awesome-design-systems) |
| **awesome-design-md** | 把产品设计规范写成 AI 可读的 `DESIGN.md`（社区项目，非官方） | 我们这份审计应该收敛成一个可被后续代理直接执行的 token 表 + 组件规则 | [github.com/VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md) |

### 1.2 AI 产品界面（同类产品的共同范式）

| 来源 | 关键做法 | URL |
|---|---|---|
| **assistant-ui** | 把聊天拆成 `Thread` / `Message` / `Composer` / `ActionBar` / `BranchPicker` 等可替换原语；消息内容按 parts 渲染（文本、工具调用、推理） | [github.com/assistant-ui/assistant-ui](https://github.com/assistant-ui/assistant-ui)（已抓取） |
| **Vercel AI Chatbot** | 极简对话壳：左侧历史、居中消息列、底部 composer、工具调用以可折叠 part 呈现、空状态给建议 | [github.com/vercel/ai-chatbot](https://github.com/vercel/ai-chatbot) |
| **LibreChat** | 多模型/多端点但界面单一：左侧会话列表 + 顶部模型选择 + 消息操作条（复制/重生成/分支） | [github.com/danny-avila/LibreChat](https://github.com/danny-avila/LibreChat) |
| **Open WebUI** | 模型选择器、知识库引用、消息操作条；浅色下大量使用中性灰 + 单强调色 | [github.com/open-webui/open-webui](https://github.com/open-webui/open-webui) |
| **LobeChat** | 低饱和、圆角但不夸张；把"助手/模型/插件"做成可切换的上下文芯片；空状态是产品引导 | [github.com/lobehub/lobe-chat](https://github.com/lobehub/lobe-chat) |
| **Dify** | 工作流/Agent 节点可视化；执行步骤、变量、结果以结构化卡片呈现，而不是纯文本 | [github.com/langgenius/dify](https://github.com/langgenius/dify) |
| **ChatGPT / Claude** | 助手回复**不套气泡**，直接是正文；用户消息是浅色气泡；composer 自动增高；推理/工具折叠；可中断（stop）；审批/确认卡；引用与来源；空状态给建议 | [chatgpt.com](https://chatgpt.com/) · [claude.ai](https://claude.ai/)（产品界面，非文档） |

### 1.3 AI UX 模式库

| 来源 | 关键模式 | URL |
|---|---|---|
| **The Shape of AI** | 我们的界面正好对应其中 7 个模式：**Wayfinders / Suggestions**（空状态）、**Stream of Thought**（思考与工具折叠）、**Controls**（停止/插话）、**Verification**（审批）、**Disclosure**（AI 生成标记）、**Footprints**（可追溯步骤）、**Caveat**（不编造票价/余票的声明） | [shapeof.ai](https://www.shapeof.ai/)（已抓取） |
| 具体模式 | [Wayfinders](https://www.shapeof.ai/pattern-types/wayfinders) · [Suggestions](https://www.shapeof.ai/patterns/suggestions) · [Stream of Thought](https://www.shapeof.ai/patterns/stream-of-thought) · [Verification](https://www.shapeof.ai/patterns/verification) · [Controls](https://www.shapeof.ai/patterns/controls) |  |
| **AI Design Patterns** | 课程/模式集，强调"不要让用户重复自己、不要让 AI 显得慢而含糊" | [ai-design-patterns.com](https://ai-design-patterns.com/) |
| **awesome-ai-ux** | GitHub 上没有公认的 `awesome-ai-ux` 主仓（API 搜索只有 `awesome-ai-tools-for-ui` 等工具清单），因此本文用 Shape of AI 作为模式库替代 | [github.com/maxbogo/awesome-ai-tools-for-ui](https://github.com/maxbogo/awesome-ai-tools-for-ui) |

### 1.4 从研究里提炼的 6 条硬规则（本文后续都按它审）

1. **一个强调色**（蓝 `#0064e0`），错误/警告/成功只做语义色，不参与装饰。
2. **两层表面**（画布 + 卡片）+ 一条 1px 边框；阴影最多 3 档，且不发光、不染色。
3. **圆角 5 档 + 胶囊**：6/8/12/16/20/999，禁止再出现 21、22、26、30、32 这种"逐组件拍脑袋"的值。
4. **正文 15px、最小 12px、中文行高 ≥1.7、行宽 ≤40 个汉字**；输入框在移动端 16px。
5. **图标只用 SVG**，状态只用"圆点 + 文字"，emoji 不进 UI。
6. **动效 120/160/220ms**，只动 `transform`/`opacity`，尊重 `prefers-reduced-motion`。

---

## 2. 审计方法与量化结果

方法：静态读取 `web/index.html`、`web/css/*.css`、`web/js/components/*.js`（及 `app.js` 中与 UI 相关部分），用脚本统计 CSS 选择器/值，计算 WCAG 对比度。没有做截图对比（另一个子代理正在并发改 `web/`，截图会失真）。

| 指标 | 实测 | 含义 |
|---|---:|---|
| CSS 文件 / 行数 | 9 / 5,992 | 单页应用 6,000 行样式，四代皮肤叠加 |
| CSS 类总数 | 485 | — |
| JS/HTML 无字面引用的类 | 172（35.5%） | 扣除 `is-*`、`trace--*` 等动态拼接后仍有 **139 个**死类 |
| 跨文件重复定义的选择器 | 74 | 例如 `.muse-header__inner` 在 3 个文件、`.chat-scroll` 在 `layout.css` 出现 4 次 |
| 写死 `font-size: Npx` | 86 | 其中 **65 个 <12px**，最小 **8.5px** |
| 不同 `border-radius` 值 | 30 | 含 `22px 22px 22px 8px`、`21px 21px 6px 21px` 等四角混搭 |
| 不同 `box-shadow` 值 | 30 | 阴影色系有 4 套：`rgba(15,23,42)`(21 次)、`rgba(22,27,34)`(8)、`rgba(16,24,40)`(4)、`rgba(0,0,0)`(1) |
| 不同 `padding/margin/gap` 的 px 值 | 29 | 1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,18,20,22,24,28,30,31,32,40,42,46,66 |
| 不同 `font-weight` | 8 | 500/550/560/600/640/650/700/750 |
| token 外的硬编码 hex | 80 | components 27、v32 19、sandbox 18、viewport 8、drawer 7、v31 1 |
| `backdrop-filter` 声明 | 43 | components 16、v32 17、viewport 6、drawer 4（其中部分被覆盖为 none，属于无效 GPU 开销） |
| emoji 出现在 JS | 26 行 | 状态文案、活动条目、沙箱卡标题、欢迎 chips、消息反应 |
| 繁体特征词 / 简体特征词 | 386 / 93 | 正则粗扫（非语言检测），同一文件内并存 |
| 未定义却被引用的 CSS 变量 | 4 | `--accent`、`--border`、`--text`（`sandbox.css`），`--range-fill`（运行时注入，正常） |
| 未使用的 token | 5 | `--blue-bright`、`--canvas-warm`、`--r-4xl`、`--r-xs`、`--shadow-avatar` |

### 2.1 对比度实测（WCAG 2.1）

| 组合 | 对比度 | 结论 |
|---|---:|---|
| `--muted-2 #9aa1ab` on `--surface #ffffff` | **2.61:1** | 失败（AA 需 4.5） |
| `--muted-2` on `--canvas #fbfaf8` | **2.50:1** | 失败 |
| `--muted #6b7280` on `#ffffff` | 4.83:1 | 勉强通过 |
| `--blue #0064e0` on `#ffffff` | 5.39:1 | 通过 |
| `--green #0f9d58` on `#ffffff` | **3.51:1** | 失败（正文/小字） |
| `--blue-bright #2d9dff` on `#ffffff` | **2.85:1** | 失败（且该 token 未使用） |
| `--amber #a05a00` on `--amber-soft #fff4e5` | 4.88:1 | 通过 |
| `--red #c9352a` on `--red-soft #fdecea` | 4.56:1 | 勉强通过 |

> 失败集中在**小字号**上：`--muted-2` 被用在 9–12px 的 kicker、meta、note、placeholder 上，正好是"看起来脏、灰蒙蒙"的主要来源。

---

## 3. 问题清单（P0 / P1 / P2）

### P0 — 不先解决就会继续"丑"的根因

#### P0-1 繁体/简体/术语三套文案并存，且有错字

- **现象**：同一屏可能出现"空闲中"和"正在回覆"；"连接错误"和"連線錯誤"；"浏览器"和"瀏覽器"；"批准"和"審批"。
- **证据**：
  - `web/index.html:2` `lang="zh-Hant"`；`web/js/utils/dom.js:385,396` 却用 `toLocaleTimeString('zh-CN')`。
  - `web/js/components/muse-header.js:10-18`：`空闲中`（简）与`正在回覆`、`瀏覽網頁中`（繁）同处一个对象；`:33,37` 用`连接错误`，`:39` 用`浏览器不可用`；`:25` 有错字 `准備瀏覽器中…`（应为"准备"）。
  - `web/js/components/sandbox-card.js:34-64` 整卡简体（"想打开浏览器沙盒""批准后才启动真实 Chromium"），而 `chat-stream.js` 的审批卡是繁体（"SENTINEL · 審批請求"）。
  - `web/js/components/welcome-view.js:9` 简体（"告诉我你想完成什么"），`web/js/components/chat-stream.js:33` 简体（"仍在发送中"）、`:31` 简体 aria-label（"挥手回应"）。
  - 正则粗扫：繁体特征词 386 处、简体特征词 93 处。
- **原因**：文案直接散落在 20+ 个组件里，没有字符串表；也没有"术语表"约束。
- **改法**：产品语言统一为**简体中文**（与用户一致），一次性收敛到 `web/js/i18n/zh-CN.js`（或最小方案：集中常量文件）；`index.html` 改 `lang="zh-CN"`；时间统一 `zh-CN`；建立术语表：**审批 / 任务 / 会话 / 浏览器 / 设置 / 发送 / 搜索 / 连接**。错字 `准備 → 准备`、`回覆 → 回复`。
- **涉及**：`web/index.html`、`web/js/components/*.js`、`web/js/utils/dom.js`、`web/js/app.js`、`web/js/net/*.js`。

#### P0-2 emoji 当图标、当状态，和 SVG 图标系统打架

- **现象**：状态既用 CSS 圆点 `.status-dot`，又在文案前加 `⚪/🟢/🔴`；活动页用 `⚡💬🛡️🔐🖥️`；沙箱卡标题带 `🧩`；消息反应 `👋`；欢迎 chips 来自后端的 `🎬🍜🏨`。
- **证据**：`web/js/app.js:1461-1466`（phase 文案带 emoji）、`:576`（`firstGrapheme(raw.icon,'✨')`）；`web/js/components/muse-header.js:84`（`'⚪ 空闲中'`）；`web/js/components/activity-page.js:37,48,59,79,88,103,226-233`；`web/js/components/sandbox-card.js:34`；`web/js/components/browser-viewport.js:617`；`web/js/components/chat-stream.js:31`；`web/js/net/mock-backend.js:13,20,27`。而 `web/js/utils/dom.js:11-124` 已有完整 SVG 图标集。
- **原因**：临时占位没有清理；后端把 emoji 当 icon 字段返回，前端直接渲染。
- **改法**：所有 UI 图标统一 `svgIcon(name, 16|18|20)`；状态只保留 `.status-dot` + 文字；案例 icon 改为映射表（`caseIcon → 图标名`），未知值用首字母色块兜底；删除文案里的 emoji 前缀。
- **涉及**：`app.js`、`muse-header.js`、`activity-page.js`、`sandbox-card.js`、`browser-viewport.js`、`chat-stream.js`、`mock-backend.js`、`welcome-view.js`。

#### P0-3 设计 token 形同虚设：80 个硬编码色、86 个字面字号、未加载的 Inter

- **现象**：`tokens.css` 写得像模像样，但组件层大量写死值；`--font-ui` 第一顺位是 `"Inter"`，仓库里没有任何 `@font-face` 或字体文件，CSP 又限制 `font-src 'self' data:`，所以 **Inter 从未加载**，Windows 实际落到 Segoe UI + 微软雅黑，macOS 落到 SF + 苹方，Linux 落到 DejaVu——同一份 CSS 在不同机器上字宽/字重都不同。
- **证据**：`web/css/tokens.css:49-53`（Inter）；全仓无 `@font-face`（`grep` 结果为空）；`web/css/sandbox.css:6-13` 引用不存在的 `--accent/--text/--border` 并回退到硬编码；`web/css/v32.css:1-6` 注释称"Loaded LAST so it wins"，但 `index.html:21` 之后还有 `sandbox.css`；字面字号 86 处（65 处 <12px）。
- **原因**：历次改版都是"在旧 CSS 后面追加覆盖"，从未清理；token 没有 lint 约束。
- **改法**：
  1. 新建独立的皮肤覆盖文件 `web/css/v35-skin.css`（见 §7；注意 `v35.css`/`v35b.css` 已被另一代理用于功能样式，不要覆盖）定义完整语义 token 与兼容别名；
  2. 组件层禁止新写 hex/px 字号（CI 可用正则门禁：`font-size:\s*\d+px`、`#[0-9a-f]{6}`）；
  3. 字体二选一：**自托管 Inter/Geist woff2**（CSP 允许 `'self'`）并加 `font-display: swap`，或删除 `"Inter"` 声明，只保留系统字体栈；
  4. 删除 `v31.css`、`desktop.css` 并逐步删除 `components.css` 中已被 `v32.css` 完整覆盖的段落。
- **涉及**：`web/css/*.css`、`web/index.html`。

#### P0-4 两套审批卡 + 两套浏览器卡，同一件事两种长相

- **现象**：用户会看到两种"要你确认"的卡：Sentinel 审批卡（繁体、`--r-2xl` 22px 圆角、`--shadow-md`、9px kicker、琥珀/红风险色）和沙箱申请卡（简体、18px 圆角、自定义阴影、`🧩` 标题、3 个按钮）；浏览器也有两套：`browser-card`（`--r-2xl`、`--surface-3` 冷灰、9 个控件）和 `sandbox-card`。
- **证据**：`web/css/components.css:952-1175`（`.approval`）、`web/css/v32.css:740-759`；`web/css/sandbox.css:6-151`；`web/js/components/sandbox-card.js`（整文件）；`web/js/components/browser-viewport.js:50-264`。
- **原因**：两个功能由不同阶段、不同人写，没有共享的"确认卡"原语。
- **改法**：合并为 **一个 `ApprovalCard`**（Sentinel 审批与沙箱申请只是 `kind` 不同），统一标题、摘要、动作代码块、元信息、风险说明、按钮区；沙箱卡改为调用同一组件（保留后端字段）。浏览器卡只保留一个 `BrowserCard`，内联态只放"标题 + 画面 + 一个主操作"，其余进展开态/`⋯` 菜单。
- **涉及**：`chat-stream.js`、`sandbox-card.js`、`browser-viewport.js`、`components.css`、`v32.css`、`sandbox.css`。

#### P0-5 玻璃拟态 + 多层阴影 + 超大圆角叠加，是"AI 味"的主要来源

- **现象**：头部胶囊、底部导航、composer、抽屉、弹层都带 `backdrop-filter: blur()` + 半透明白 + `inset 0 1px 0 rgba(255,255,255,.9)` 高光 + 双层投影；圆角从 18 到 32px 不等。视觉上"每个元素都在发光/漂浮"，反而没有主次。
- **证据**：
  - `web/css/components.css:1181-1201`：`.composer` 同时有 `border-radius:999px`、`backdrop-filter: blur(12px) saturate(1.4)`、`box-shadow: 0 18px 44px -24px … , inset 0 1px 0 rgba(255,255,255,.9)`；
  - `web/css/components.css:356-464`：`.round-btn` / `.muse-status__capsule` 同款配方；`:470-483` 底部导航；
  - `web/css/v32.css:765-773` 把 composer 改成 `--r-xl`（21px），但 `backdrop-filter` 仍从旧规则继承（背景已不透明，等于白烧 GPU）；
  - 全仓 `backdrop-filter` 43 处、`box-shadow` 30 种不同值、4 套阴影色系；
  - `--r-2xl:22px / --r-3xl:26px / --r-4xl:32px`（`tokens.css:73-75`），`drawer.css:36` 甚至还有 `border-radius: 0 30px 30px 0`。
- **原因**：早期为了"高级感"堆玻璃，后续只做覆盖不做删除。
- **改法**：按 §1.4 的规则重做：**去掉所有玻璃**（仅保留 1–2 个全屏遮罩的 `background: rgba(0,0,0,.4)`，不用 blur）；阴影只留 3 档且不带蓝色光晕；圆角收口到 6/8/12/16/20/999；删除 `--r-2xl/3xl/4xl` 的旧值。§7 的覆盖块可直接做到。
- **涉及**：`tokens.css`、`components.css`、`v32.css`、`drawer.css`、`viewport.css`、`sandbox.css`。

#### P0-6 可读性硬伤：65 处小于 12px、2.5:1 灰字、14px/760px 的中文长行

- **现象**：正文 14px、行高 1.55–1.6；最大阅读宽度 760px（桌面内边距 32px 后约 696px），按 14px 汉字计算约 **49 字/行**，远超中文舒适区（32–40 字）；大量标签 8.5–11px；`--muted-2` 用在占位符和说明文字上，对比度 2.5:1。
- **证据**：`web/css/tokens.css:57-65`（`--text-2xs:11px`…`--text-base:14px`）；`layout.css:29-30`（14px/1.55）、`:166`（`max-width:760px`）；`viewport.css:88,127,325`（8.5/8.5/9px）；`components.css:996,1022`（9px kicker/risk）；`components.css:1181-1201` 与 `v32.css:582-601` 的 1.6 行高。
- **原因**：以英文/桌面为默认值，没有针对中文做字号与行长校准。
- **改法**：正文 **15px / 行高 1.7**；最小字号 **12px**；内容列 **720px**（≈ 40 字/行），窄屏随容器；`--muted-2` 提到 `#757068`（4.67:1），占位符/说明都用它；所有 8.5–11px 的规则在 §7 的 "minimum 12px sweep" 里统一覆盖。
- **涉及**：`tokens.css`、`layout.css`、`components.css`、`v32.css`、`viewport.css`。

### P1 — 影响观感与可用性，但不至于让界面"崩"

#### P1-1 触控目标普遍小于 44px，移动端审批按钮只有 30px

- **现象**：`.btn` 36px、`.btn--sm` 30px（审批卡三个按钮都用它）、`.round-btn` 38px、composer 按钮 36px、浏览器工具条按钮 32px、`.drawer-chevron` 30px、`.rail-item` 40px。全仓有 108 处 20–43px 的宽高声明。
- **证据**：`components.css:14`（36px）、`:102-106`（30px）；`v32.css:153-157`（38px）、`:778-792`（36px）；`viewport.css:336-340`（32px）；`drawer.css:82`（30px）；`chat-stream.js:326,338,350`（审批按钮用 `btn--sm`）。
- **原因**：桌面密度直接沿用到移动端，没有 `pointer: coarse` 分支。
- **改法**：`@media (pointer: coarse)` 下所有可点元素 `min-height:44px`（视觉可 36，但热区 44）；composer 按钮 40px；审批/拒绝按钮在移动端 44px 且纵向堆叠。
- **涉及**：`components.css`、`v32.css`、`viewport.css`、`drawer.css`。

#### P1-2 移动端输入框 11–14px，iOS 聚焦会自动放大

- **现象**：composer 14px、浏览器地址栏 11px、画质下拉 10.5px、sheet 表单 13px、连接器输入 13px。
- **证据**：`components.css:1238`（`--text-base`=14）、`viewport.css:168`（11px）、`:352`（10.5px）、`components.css:2198`（`--text-sm`=13）。
- **原因**：同上，缺少移动端规则。
- **改法**：`@media (pointer: coarse) { input, textarea, select, .composer__input { font-size:16px } }`（§7 已包含）。
- **涉及**：`components.css`、`viewport.css`、`v32.css`。

#### P1-3 断点只有 1100px / 420px，三栏在 1100px 把对话挤到 560px，且侧栏不会自动收窄

- **现象**：`layout.css:224` 在 `min-width:1100px` 直接上 `240px + 1fr + 300px`；1100px 时中栏只有 560px，再减去 `32px×2` 内边距只剩 **496px**，而 `.chat-inner` 的 `max-width` 还是 760px。`layout.css:281-282` 注释说"rail can collapse to 64px automatically handled by JS"，但 `app.js` 里只有用户点击才切换（`app.js:2170`），没有自动逻辑。
- **证据**：`layout.css:224-239,265-274`；`app.js:531`（`isDesktop` 用 1100）；`:2170`（唯一 toggle）；`:2852-2860`（render 只读 state）。
- **原因**：断点按"什么时候塞得下"拍，而不是按"三栏什么时候才舒服"。
- **改法**：新增 768/1024/1280 断点：`<768` 单栏；`768–1023` 图标栏 56px；`1024–1279` 侧栏 240px + 活动面板改抽屉；`≥1280` 才三栏（240+1fr+320）。同步修改 JS 的 `matchMedia('(min-width:1100px)')` 为 1280（4 处）。详见 §6。
- **涉及**：`layout.css`、`app.js:531,1342,1955`。

#### P1-4 信息架构重复：三个导航入口、两套"活动"、欢迎卡与头部都在抢注意力

- **现象**：桌面左侧栏有"聊天/搜索/连接器 + 会话列表 + 设置"；移动端抽屉又有一套自己的导航（`drawer-nav` 等，且大部分是死代码）；头部 64px 里有头像、状态胶囊、更多按钮；活动面板是 300px 常驻栏；活动页又有自己的"活動與任務"头部和 4 个分段。同一个"搜索"在侧栏和抽屉各有一个入口。
- **证据**：`desktop-rail.js:10-14`（TOP 三项 + NEW + BOTTOM）、`drawer.js`（另一套导航）、`activity-page.js:8-13`（4 段）、`layout.css:189-196`（bottom-nav 已无 DOM）、`index.html:28-61`。
- **原因**：移动端/桌面端分别实现，功能叠加后没有收敛。
- **改法**：确定唯一导航模型：**桌面 = 左侧栏（会话/搜索/连接器/设置）+ 头部只放会话标题与状态 + 右侧活动栏**；**移动 = 头部菜单打开同一个侧栏抽屉**。删除 `bottom-nav*`、`drawer-nav*`、`view-scroll*` 等死代码；活动页只保留一个入口（侧栏"活动"或头部按钮，二选一）。
- **涉及**：`desktop-rail.js`、`drawer.js`、`activity-page.js`、`layout.css`、`drawer.css`、`components.css`。

#### P1-5 内联浏览器卡塞了 9 个控件，画面只有 168px 高

- **现象**：一张卡里同时有：标题、LIVE、模式 chip、地址栏、画质分段（Low/Mid/High）、滑杆、克隆、销毁、接管、截图、会话下拉；内联态画面高度固定 168px，标签字号 8.5–10.5px。
- **证据**：`browser-viewport.js:24-264`；`viewport.css:405-410`（内联 stage 168px）；`viewport.css:200-375`（画质/动作/说明）。
- **原因**：把"调试控制台"直接放进了对话流。
- **改法**：内联态只保留 `标题 + 画面 + [打开浏览器]`，最多加一个 `⋯` 打开展开层；画质、克隆、销毁、接管、截图全部移入展开层（`browser-overlay`，该组件已有但样式是死的，需启用）；内联画面建议 16:10、最小高度 180px；标签 12px。详见 §5.7。
- **涉及**：`browser-viewport.js`、`viewport.css`。

#### P1-6 间距/圆角/字重没有刻度，导致"对不齐、看着脏"

- **现象**：29 个间距值、30 个圆角、8 个字重（500/550/560/600/640/650/700/750）；Inter 未加载时，550/640/650/750 在非可变字体上会被浏览器取整/合成，粗细不一致。
- **证据**：见 §2 统计；`components.css` 的 5/7/9/11/13/15px 内边距，`v32.css:99-101`（padding 4px 12px 4px 5px）等。
- **原因**：没有 spacing scale，也没有限制字重集合。
- **改法**：间距只用 `--space-1…16`（4/8/12/16/20/24/32/40/48/64）；圆角只用 5 档 + pill；字重只用 **400/500/600/700**（要更细就引入可变字体，而不是写 550/650）。
- **涉及**：全部 CSS。

#### P1-7 主按钮蓝色光晕 + 4 个蓝色，视觉重心被拉平

- **现象**：每个主按钮都带 `--shadow-blue`（蓝色投影），composer 发送、浏览器"前往"、审批"批准"都在发光；蓝色有 `#0064e0`、`#0053bd`、`#2d9dff` 三个实际值 + 一个未使用 token；悬停统一 `translateY(-1px)`，像玩具。
- **证据**：`tokens.css:23-25`；`components.css:39-48`（`.btn--primary` 带 `--shadow-blue`）、`:1256-1274`（`.composer__send`）；`viewport.css:180-191`。
- **原因**：用阴影制造"可点感"，而不是用颜色对比和状态。
- **改法**：主按钮 `box-shadow:none`，悬停只变 `background: var(--blue-strong)`；`--blue-bright` 删除；悬停不再位移（或只给 1px 内阴影）；发送按钮用 32px 实心圆 + 图标。
- **涉及**：`tokens.css`、`components.css`、`viewport.css`。

#### P1-8 组件状态不全：空状态/骨架/流式/错误都靠临时样式

- **现象**：`.empty-state`、`.skeleton`、`.task-block`、`.think-card`/`.tool-card`（共约 200 行）在 JS 中无引用；真正的空状态是"欢迎卡"；流式输出没有光标/呼吸点；错误态有的用 9px 文字；`--muted-2` 承载错误/占位。
- **证据**：见 §2 死类清单；`components.css:298-350`（empty-state/skeleton 死代码）；`chat-stream.js` 没有 streaming 光标元素。
- **原因**：状态样式先写、组件后改，没人回收。
- **改法**：先定义"所有状态"的视觉（空/加载/流式/错误/禁用/完成），再让组件实现；删除死样式；流式消息在末尾加 2×12px 呼吸点（仅 `agentPhase` 活跃时）；错误用 `--red` + 12px 说明，不用 9px。
- **涉及**：`components.css`、`v32.css`、`chat-stream.js`。

#### P1-9 新 v3.5 页面已经用了 33 个 `v35-*` 类，但还没有 CSS

- **现象**：`skills-page.js`、`scheduled-page.js`、`library-page.js` 在审计期间新增，类名如 `v35-item`、`v35-filter__btn`、`v35-switch` 在 `web/css/` 中查不到定义。若不先定 token，这三页会再长出一套皮肤。
- **证据**：`grep -o 'v35-[a-z0-9_-]*' web/js | sort -u | wc -l` = 33；`grep -rho 'v35-[a-z0-9_-]*' web/css` = 0（14:53 时 `v35.css`/`v35b.css` 已存在，但只含 markdown/composer 等功能样式，不含这些页面类）。
- **原因**：并行开发，前端样式尚未落地。
- **改法**：这三页直接使用 §4 的 token + §7 的组件类（复用 `card`、`btn`、`sheet-field`、`rail-item` 的尺寸），不要再造 `v35-*` 视觉；只保留语义类名，样式引用 token。
- **涉及**：`web/js/components/{skills,scheduled,library}-page.js`、新增 `web/css/v35-skin.css`（并在其中补 `v35-page/v35-item/v35-filter/v35-switch` 的布局与尺寸）。

### P2 — 打磨项

#### P2-1 没有深色模式

- **现象**：`index.html:6` 与 `tokens.css:8` 都固定 `color-scheme: light`，没有 `.dark` 或 `prefers-color-scheme` 映射。
- **建议**：v3.5 先把 token 角色化，v3.6 再提供 `@media (prefers-color-scheme: dark)` 的 token 覆盖（附录 A 给了初值），组件不写死颜色即可自动生效。
- **涉及**：`tokens.css`、`index.html`。

#### P2-2 字体细节：非标准字重、缺 `tabular-nums`、中文上用了 uppercase + 字距、负字距

- **现象**：`text-transform: uppercase` + `letter-spacing: .08–.11em` 用在"按需资源""SENTINEL · 審批請求"这类中英混排上，中文没有大小写，只会得到不均匀的字距；时间/计数没有 `tabular-nums`；`.activity-name`、`.drawer-name` 等拉丁品牌名用了 -0.02～-0.04em（可接受，但不要扩散到中文标题）。
- **证据**：`components.css:1000,1323,1375`；`drawer.css:163`；`sandbox.css:39`；全仓无 `font-variant-numeric`。
- **建议**：中文不做 uppercase/tracking；时间、任务 id、画质数值加 `font-variant-numeric: tabular-nums`；拉丁展示字负字距仅限 ≥24px 且 `:lang(en)`。
- **涉及**：`components.css`、`v32.css`、`viewport.css`。

#### P2-3 图标尺寸与线宽不统一

- **现象**：`svgIcon(name, size)` 的 size 有 12/13/14/15/16/17/18/19/20/22，同一行里 13 和 19 混用；部分图标描边粗细随尺寸缩放。
- **证据**：`chat-stream.js:85,107,219`、`desktop-rail.js:33`、`activity-page.js:253` 等。
- **建议**：固定 3 档：**16（行内）/ 18（按钮）/ 20（导航）**；`svgIcon` 内部统一 `stroke-width:1.75` 和 `stroke-linecap/linejoin:round`。
- **涉及**：`utils/dom.js`、各组件。

#### P2-4 焦点/滚动条/选中态一致性

- **现象**：`:focus-visible` 全局 2px 蓝框（`layout.css:74-77`），但 `.composer__input`、`.browser-address__input` 用 `outline:none` 且容器只有 0.06–0.08 透明度的 ring（`components.css:1247-1250`、`viewport.css:176-178`）；滚动条 `scrollbar-width:thin` 但部分容器隐藏滚动条（`.sheet-panel::-webkit-scrollbar{display:none}`）。
- **建议**：所有输入用统一的 `--ring`（0 0 0 3px rgba(0,100,224,.16)）+ 边框变色；不要隐藏可滚动区域的滚动条，至少在桌面显示。
- **涉及**：`layout.css`、`components.css`、`viewport.css`。

#### P2-5 z-index 魔法数

- **现象**：token 定义到 `--z-toast:95`，但 `.boot-screen` 写死 `z-index:120`（`layout.css:291`）。
- **建议**：补 `--z-boot:100`，所有层级走 token。
- **涉及**：`layout.css`、`tokens.css`。

#### P2-6 动效未 token 化、reduced-motion 覆盖不全

- **现象**：`sandbox.css:77,144` 用 `160ms ease`；`--dur-slow` 220ms 与 sheet 的 320ms 不统一；`.sandbox-card` 入场动画没有 reduced-motion 处理；全仓有 43 处 `backdrop-filter`（动画/滚动时开销大）。
- **建议**：用 `--motion-*` / `--ease-*`；reduced-motion 用一条全局规则兜底（§7 已包含）；去掉玻璃。
- **涉及**：`sandbox.css`、`components.css`、`v32.css`。

#### P2-7 语义与可访问性小项

- **现象**：`index.html` 没有 `<h1>`；`.muse-status` 是 `<button>` 但状态文案会变；部分 `aria-label` 是简体/繁体混用；`role="log"` 有隐式 polite，但流式更新缺少"仅对新增内容播报"的粒度；图标按钮有的有 `title` 但无 `aria-label`（或反之）。
- **证据**：`index.html:31-58`（只有 main/section/div）；`chat-stream.js:437`（role=log）。
- **建议**：页面加唯一 `<h1>`（可视觉隐藏）；状态按钮 `aria-live="polite"` 且不重复播报；所有 icon-only 按钮统一 `aria-label` + `title`；表单 label 用 `<label for>`。
- **涉及**：`index.html`、`muse-header.js`、`chat-stream.js`。

#### P2-8 注释与实现不符（会误导后续代理）

- **现象**：`v32.css:1-6` 说"Loaded LAST so it wins"，实际 `sandbox.css` 在其后；`layout.css:281-282` 说 rail 自动收窄，实际没有；`components.css:1-2` 仍是 v2 "bright, glassy"；`viewport.css` 的 `.browser-overlay*` 样式已无 JS 引用。
- **建议**：随 CSS 清理同步删除/更正注释；把 `index.html` 的加载顺序收敛为 `tokens → layout → components → v35`（删除 v31/v32/sandbox/drawer/viewport 的重复部分后再合并）。
- **涉及**：全部 CSS。

---

## 4. v3.5 设计 token 建议

原则：**保留现有变量名做兼容别名，避免一次性重写 6,000 行**；新组件只用新名字。色板从"暖画布 + 冷灰卡片"改为**统一暖中性**（解决 `#fbfaf8` 与 `#eff0f2/#e7e9ee` 的冷暖冲突），强调色只留品牌蓝。

### 4.1 颜色

| Token | 值 | 用途 | 对比度（白底 / 画布底） |
|---|---|---|---|
| `--color-bg` | `#faf9f7` | 应用画布 | — |
| `--color-surface` | `#ffffff` | 卡片、输入框、弹层 | — |
| `--color-surface-2` | `#f4f2ef` | 侧栏、次级填充、hover | — |
| `--color-surface-3` | `#ebe9e4` | 三级填充（少用） | — |
| `--color-border` | `#e7e4de` | 卡片/输入框边框 | — |
| `--color-border-subtle` | `#efede9` | 分隔线、卡片内边 | — |
| `--color-border-strong` | `#d6d2ca` | hover/聚焦边框 | — |
| `--color-text-1` | `#1a1a18` | 标题、正文 | 17.4 / 16.6 |
| `--color-text-2` | `#3d3a35` | 次级正文 | 11.3 / 10.8 |
| `--color-text-3` | `#6b675f` | 说明、placeholder、图标 | 5.6 / 5.35 |
| `--color-text-4` | `#757068` | 极弱信息（仍 ≥4.5） | 4.9 / 4.67 |
| `--color-accent` | `#0064e0` | 唯一强调色 | 5.39 / 5.12 |
| `--color-accent-hover` | `#0053bd` | hover/active | 7.07 / 6.72 |
| `--color-accent-soft` | `#eaf3ff` | 选中/信息底色 | — |
| `--color-accent-line` | `#cfe3fb` | 强调边框 | — |
| `--color-success` | `#0f7a4d` | 成功（替换 `#0f9d58`，后者仅 3.51） | 5.37 / 5.10 |
| `--color-success-soft` | `#e7f5ee` | 成功底色 | — |
| `--color-warning` | `#a05a00` | 警告 | 5.31 / 5.04 |
| `--color-warning-soft` | `#fff4e5` | 警告底色 | — |
| `--color-danger` | `#c0392b` | 错误/危险（统一替换 `#b42318/#b91c1c/#c0392b/#7f1d1d`） | 5.44 / 5.17 |
| `--color-danger-soft` | `#fdecea` | 危险底色 | — |
| `--color-user-bubble` | `#e9f1fb` | 用户气泡（比 `#cbe4fd` 低饱和） | 文字 15.3 |

> 决策说明：不再使用 `--surface-3` 做浏览器卡背景（冷灰 `#eff0f2`）；不再用 `--blue-bright`；`--green` 换深一档；所有"灰色小字"改用 `--color-text-3/4`，不再用 2.5:1 的 `#9aa1ab`。

### 4.2 字号 / 行高 / 字重

| Token | 字号 | 行高 | 用途 |
|---|---:|---:|---|
| `--text-2xs` | 12px | 1.5 | 标签、meta、kicker |
| `--text-xs` | 12px | 1.5 | 同上（保留兼容） |
| `--text-sm` | 13px | 1.55 | 次级正文、按钮 |
| `--text-base` | **15px** | **1.7** | 消息正文、输入框 |
| `--text-md` | 16px | 1.6 | 空状态引导、卡片标题 |
| `--text-lg` | 18px | 1.5 | 区块标题 |
| `--text-xl` | 22px | 1.35 | 页面标题 |
| `--text-2xl` | 28px | 1.25 | 大标题（少用） |
| `--text-3xl` | 32px | 1.2 | 展示（基本不用） |

- 字重只用 **400 / 500 / 600 / 700**；中文正文 400，标题 600，按钮 500–600。
- 中文行高 ≥1.7；英文/代码 1.6–1.65。
- 行宽：内容列 720px（15px 中文约 40 字/行）；窄屏自然收缩。
- 字体栈：`"Inter var","Inter",system-ui,-apple-system,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei UI","Microsoft YaHei","Noto Sans CJK SC",sans-serif`；要么自托管 Inter，要么删掉 Inter 声明（见 P0-3）。
- 数字：时间、id、画质、计数用 `font-variant-numeric: tabular-nums`。

### 4.3 圆角

| Token | 值 | 用途 |
|---|---:|---|
| `--radius-xs` | 6px | tag、角标 |
| `--radius-sm` | 8px | 输入框、小按钮、菜单项 |
| `--radius-md` | 12px | 卡片、消息气泡（大圆角一侧） |
| `--radius-lg` | 16px | 审批卡、composer、弹层 |
| `--radius-xl` | 20px | 抽屉/全屏 sheet |
| `--radius-full` | 999px | 仅胶囊按钮/头像/状态点 |

> 禁止再出现 21/22/26/30/32px；气泡只用 `16px 16px 4px 16px`（用户）或直角（助手）。

### 4.4 阴影 / 焦点

| Token | 值 | 用途 |
|---|---|---|
| `--shadow-1` | `0 1px 2px rgba(26,26,24,.06)` | 卡片、输入框 |
| `--shadow-2` | `0 8px 24px -12px rgba(26,26,24,.14)` | 浮层、toast |
| `--shadow-3` | `0 24px 64px -24px rgba(26,26,24,.22)` | sheet、全屏遮罩上的面板 |
| `--ring` | `0 0 0 3px rgba(0,100,224,.16)` | 焦点环（配 `outline: 2px solid var(--color-accent)` 用于键盘） |

- 删除 `--shadow-blue`（改为 `var(--shadow-1)` 或 none）；删除所有 `inset 0 1px 0 rgba(255,255,255,…)` 高光；阴影色系统一为暖黑 `rgba(26,26,24,…)`。

### 4.5 间距刻度

`--space-1:4 / -2:8 / -3:12 / -4:16 / -5:20 / -6:24 / -8:32 / -10:40 / -12:48 / -16:64`

- 组件内边距只用 4/8/12/16/20；区块间距 24/32；页面边距移动 16、桌面 24–32。
- 不再使用 1/2/3/5/6/7/9/11/13/15/18/22 等值。

### 4.6 动效

| Token | 值 | 用途 |
|---|---|---|
| `--motion-fast` | 120ms | hover、按钮、图标 |
| `--motion-base` | 160ms | 展开、淡入、tab |
| `--motion-slow` | 220ms | 抽屉 |
| `--motion-sheet` | 320ms | 底部 sheet |
| `--ease-standard` | `cubic-bezier(.2,0,0,1)` | 默认 |
| `--ease-out` | `cubic-bezier(0,0,.2,1)` | 进入 |
| `--ease-in` | `cubic-bezier(.4,0,1,1)` | 退出 |

- 只动 `transform`/`opacity`；不 `transition: all`；`prefers-reduced-motion` 全局兜底。

### 4.7 布局与层级

| Token | 值 | 说明 |
|---|---:|---|
| `--header-h` | 56px | 当前 64px 偏高 |
| `--rail-w` | 240px | 保持 |
| `--rail-collapsed-w` | 56px | 当前 64px |
| `--activity-w` | 320px | 当前 300px |
| `--content-max` | 720px | 当前 760px |
| `--z-header` | 20 |  |
| `--z-drawer` | 50 |  |
| `--z-sheet` | 60 |  |
| `--z-browser` | 80 |  |
| `--z-toast` | 90 |  |
| `--z-boot` | 100 | 当前写死 120 |

### 4.8 暗色模式（可选，附录 A）

先把 token 角色化，再在 `@media (prefers-color-scheme: dark)` 里覆盖同一组 token；组件不写死颜色即可自动切换。初值见附录 A。**v3.5 不建议同时上暗色**，先把浅色收口。

---

## 5. 关键组件 anatomy

每个组件给出：**现状问题 → 目标结构 → 尺寸/状态**。类名保持现有，便于用 §7 的 CSS 覆盖。

### 5.1 消息气泡（`.msg` / `.msg__bubble`）

**现状**：用户浅蓝气泡（`#cbe4fd`，22px 圆角，v32 改 21px/6px），助手冷灰气泡（`#eff0f2`，80% 宽）。长回复被框在灰色圆角块里，阅读节奏差；两套圆角互相覆盖。

**目标**

```
.msg--user                    右对齐，max-width 78%，padding 10/14，radius 16 16 4 16，bg #e9f1fb
.msg--agent                   左对齐，无气泡：max-width 100%，padding 0，bg transparent
  正文 15px / line-height 1.75，text-wrap: pretty
  （可选）首行加 24px 头像 + 名称/时间行
.msg--system                  居中，12px，bg surface-2，pill
流式                          末尾 2×12px 呼吸点（仅运行中）
错误                          正文下方 12px --color-danger，不整块变红
```

**规则**：助手回复永远不套气泡；用户气泡只做"谁说的"区分，不做装饰；消息最大宽度跟内容列一致（720px）。

### 5.2 思考 / 工具折叠（`.run-group` / `.trace`）

**现状**：v3.4 已改成"细线折叠"，方向正确，但活跃组有 `box-shadow: 0 0 0 3px` 蓝色光圈（`v32.css:1249-1251`）；`trace__section-label` 10.5px + 0.04em 字距；`trace__text` 11px；`think-card/tool-card` 是另一套完全没用的样式（约 200 行）。

**目标**

```
.run-group（可选分组）        border 1px subtle，radius 12，bg surface，无阴影
  .run-group__head            height 36，padding 8/12，13px/600，右侧 meta 12px tabular
  .run-group__body            padding 2/8/8/16，上边 1px 分隔
    .trace                   无边框、无圆角（或 radius 8）
      .trace__head           height 32，padding 6/8，13px
        icon 16 + label 13/600 + name 12/mono muted + status 12 + chevron 14
      .trace__body           左缩进 20，左边框 1px；代码 12px/1.65 mono
        参数/结果 label      12px，取消 uppercase/字距
状态：active → spinner 12px；done → 对勾 muted；failed → 状态文字 --danger
```

**规则**：折叠态单行不超过 36px；展开态正文 12px mono；不要整卡蓝框，只在标题行左侧放一个 6px 状态点即可。删除 `think-card/tool-card/task-block/steps` 死样式。

### 5.3 Composer（`.composer`）

**现状**：外层 999px 胶囊（v32 改 21px），内边距 7px，36px 圆按钮，输入框最大 120px；多行时四角仍是 21px，视觉像"被压扁的药丸"；移动端 14px 会触发 iOS 缩放；带玻璃与蓝色光晕。

**目标**

```
.composer                  radius 16，padding 8，border 1px，bg surface，shadow-1
  .composer__plus          32×32（移动 40），圆，bg surface-2，无阴影
  .composer__input         15px/1.5，min 24 / max 160，自动增高；移动端 16px
  .composer__mode          28px 高，pill，12px（插话/排队）
  .composer__send          32×32（移动 40），实心蓝，无阴影；运行中→停止圆环
  .composer__note          12px，居中，text-3
focus-within                border 变 accent-line + ring；不再发光
```

**规则**：多行时容器圆角保持 16px，按钮底对齐（`align-items:flex-end`）；Enter 发送、Shift+Enter 换行（现有逻辑保持）；移动端输入 16px。

### 5.4 侧栏（`.desktop-rail`）

**现状**：240px，品牌行 + 3 个导航 + 会话列表 + 设置；导航项 40px，圆角 14px；激活态白底 + 阴影；会话列表项和活动页样式各自为政。

**目标**

```
.desktop-rail              bg surface-2，右边 1px subtle
  brand                    56px 行：24 头像 + 14/600 名称 + 折叠按钮
  section label            12px text-3（中文不做 uppercase）
  .rail-item               height 36（移动 44），radius 8，13/500，icon 18
     active                 bg surface，文字/图标 accent，无阴影；或左侧 2px accent 指示条
  conversation row         32–36px，radius 8，hover surface，当前项 surface
  account                  底部 48px 行
```

**规则**：导航项高度 36（桌面）/44（触控）；图标 18；激活态只用一个视觉信号（底色或指示条，二选一）。

### 5.5 空状态 / 欢迎（`.welcome`）

**现状**：一张 20px 内边距、带边框和阴影的卡，里面是 15px 文案；下方 3 个 52px chip（emoji 来自后端）；再下方 12px note。信息层级偏弱，且和头部头像重复。

**目标**

```
容器                        居中/左对齐皆可，最大 560px；可保留一张无阴影的 subtle 卡
.welcome__bubble            16px / 1.7，最多 2 行；不显示头像（头部已有）
.welcome__chips-hint        12px text-3
.welcome__chips             ≥768 三列，<768 单列；gap 12
  .welcome__chip            min-height 56，padding 12/14，radius 12，icon 16 + 13/600 标题
                            （可加第二行 12px 说明）
.welcome__note              12px text-3 + shield 图标 14
```

**规则**：这是 Shape of AI 的 Wayfinders/Suggestions；chips 必须来自真实案例，图标用 SVG；note 保留"不编造票价/余票"的 Caveat（这是信任建设，不是废话）。

### 5.6 审批卡（`.approval` + `.sandbox-card` 合并）

**现状**：两套（见 P0-4）；9px kicker/risk；22px 与 18px 圆角；简体/繁体；三个按钮用 30px 的 `btn--sm`；沙箱卡标题带 emoji。

**目标**

```
.approval                   border 1px，radius 16，bg surface，shadow-1
  head                     padding 16/18，gap 12
    icon 32                radius 8，蓝/琥珀/红 soft 底
    kicker                 12px，text-3，无 uppercase、无字距
    title                  16px/600，一句话说清"要做什么"
    risk chip              12px，pill（低/中/高）
  body                     padding 12/18，gap 10
    summary                14px/1.65
    action code            12.5px mono，bg surface-2，radius 8，可复制
    meta row               12px，tabular，任务 id/会话/域名
    note                   12px，amber 或 text-3
  actions                  桌面横排；移动纵向，按钮 44px
    [批准一次] primary · [本任务允许] secondary · [拒绝] danger/ghost
  resolved                 12px 状态行（已批准/已拒绝/已失效），不整卡变色
```

**规则**：审批是"Verification"模式，必须包含：做什么、对谁做、风险、可撤销性；不要 emoji，不要 9px；沙箱申请只是 `kind:"sandbox"`。

### 5.7 浏览器视口（`.browser-card`）

**现状**：9 个控件、168px 画面、8.5px 标签、冷灰背景、22px 圆角；展开态样式（`.browser-overlay*`）已成死代码。

**目标**

```
内联态（对话流内）
.browser-card              radius 16，padding 12，bg surface，shadow-1
  header 48px              icon 20 + 标题 13/600 + LIVE 11px（绿点 6px）+ 副标题 12px
                          右侧：[⋯] [展开] [关闭]（32px，移动 44）
  stage                    16:10，min-height 180，radius 12，bg surface-2
                           HUD：左下"MioAgent 控制中" 11px；右下"接管" 44px（仅必要时）
  footer                   [打开浏览器] 或 单行地址栏（radius 8）
展开态（全屏 overlay）
  header + stage + 工具条（画质三段 28px、滑杆、截图、克隆、销毁、会话选择）
  所有控件 12px 以上、按钮 36（移动 44）
```

**规则**：内联只保留"看 + 一个主操作"；画质/克隆/销毁/截图是调试能力，放进展开态；LIVE 用 `●` + 文字（不要只靠颜色）；画布空态给出"打开浏览器"按钮。

### 5.8 头部（`.muse-header`，补充）

**目标**：高 56px，背景与画布一致（不再白条），底部 1px subtle；左：会话标题/菜单；中：状态胶囊（32px 高，12px 文案，`.status-dot`）；右：操作（36px 圆按钮，图标 18）。状态文案不带 emoji；移动端只保留菜单 + 状态 + 更多。

### 5.9 活动页 / 侧栏活动面板（补充）

**目标**：标题 20px/600；分段控件 32px 高、12px 文案；列表卡 12px 圆角、无阴影、只用 1px 分隔；条目 12px meta + 13px 标题；空状态 12px 说明 + 一个下一步按钮。删除重复的"活動與任務"大标题与 emoji 图标。

---

## 6. 布局栅格与响应式断点

### 6.1 断点表

| 视口 | 布局 | 侧栏 | 活动面板 | 内容列 | 页边距 | 头部 | 触控 |
|---|---|---|---|---|---|---|---|
| `<480` | 单栏 | 隐藏（抽屉） | 覆盖层 | 100% | 12–16 | 56 | 44px |
| `480–767` | 单栏 | 隐藏（抽屉） | 覆盖层 | 100% | 16 | 56 | 44px |
| `768–1023` | 单栏 + 图标栏 | 56px | 覆盖层 | 720 | 24 | 56 | 44px |
| `1024–1279` | 双栏 | 240px | 覆盖层（抽屉） | 720 | 24–32 | 56 | 40/44 |
| `1280–1535` | 三栏 | 240px | 320px | 720 | 32 | 56 | 36/44 |
| `≥1536` | 三栏 | 240px | 320px | 760 | 32 | 56 | 36/44 |

### 6.2 网格

```css
.workspace { grid-template-columns: minmax(0, 1fr); }

@media (min-width: 768px) {
  .workspace { grid-template-columns: var(--rail-collapsed-w) minmax(0, 1fr); }
}
@media (min-width: 1024px) {
  .workspace { grid-template-columns: var(--rail-w) minmax(0, 1fr); }
}
@media (min-width: 1280px) {
  .workspace { grid-template-columns: var(--rail-w) minmax(0, 1fr) var(--activity-w); }
  .workspace.activity-hidden { grid-template-columns: var(--rail-w) minmax(0, 1fr); }
}
```

- 内容列始终 `max-width: var(--content-max)`，左右 auto；composer 与消息列同宽。
- 活动面板在 `<1280` 改为右侧覆盖抽屉（现有 `.desktop-activity-panel` 的 `position:fixed` 逻辑可复用）。
- **JS 同步点**：`app.js:531` 的 `isDesktop()`、`app.js:1342`、`app.js:1955` 的 `matchMedia('(min-width: 1100px)')` 都要改成 1280；否则 CSS 与 JS 对"桌面"的定义会分叉。

### 6.3 栅格与对齐

- 8px 基线：所有垂直节奏用 4 的倍数；卡片内 padding 16；列表行高 36/44。
- 消息列左边缘对齐（助手无气泡时与欢迎卡、审批卡、浏览器卡同左边界）。
- 不要在内容列里再嵌套 760px 容器（现在 `chat-inner`、`chat-browser-host`、`composer-inner` 各自设了 760，容易错位）。

---

## 7. 可直接粘贴的 CSS 覆盖示例（**未写入 `web/`**）

用法：新建 `web/css/v35-skin.css`，把下面整段放进去；在 `web/index.html` 里 **所有现有样式（含 `sandbox.css`，以及另一代理的 `v35.css`/`v35b.css`）之后**加一行：

```html
<link rel="stylesheet" href="./css/v35-skin.css" />
```

> 这一层只解决 token、基础组件和聊天壳的视觉；文案/emoji/无障碍/结构合并仍需要 JS 改动（见 §3）。它刻意使用现有类名，所以不需要改 JS 就能先看到效果。

```css
/* =====================================================================
   MioAgent v3.5 — skin override (load AFTER sandbox.css)
   Only tokens + primitives + chat shell. No JS changes required here.
   JS-only items (language, emoji, a11y labels) are listed in the audit §3.
   ===================================================================== */

:root {
  color-scheme: light;

  /* 1. color — one warm neutral ramp, one accent */
  --color-bg: #faf9f7;
  --color-surface: #ffffff;
  --color-surface-2: #f4f2ef;
  --color-surface-3: #ebe9e4;
  --color-border: #e7e4de;
  --color-border-subtle: #efede9;
  --color-border-strong: #d6d2ca;
  --color-text-1: #1a1a18;
  --color-text-2: #3d3a35;
  --color-text-3: #6b675f;
  --color-text-4: #757068;
  --color-accent: #0064e0;
  --color-accent-hover: #0053bd;
  --color-accent-soft: #eaf3ff;
  --color-accent-line: #cfe3fb;
  --color-success: #0f7a4d;
  --color-success-soft: #e7f5ee;
  --color-warning: #a05a00;
  --color-warning-soft: #fff4e5;
  --color-danger: #c0392b;
  --color-danger-soft: #fdecea;
  --color-user-bubble: #e9f1fb;

  /* compat aliases: untouched legacy rules inherit the new ramp */
  --canvas: var(--color-bg);
  --canvas-warm: var(--color-bg);
  --nav-bg: var(--color-surface-2);
  --surface: var(--color-surface);
  --surface-2: var(--color-surface-2);
  --surface-3: var(--color-surface-3);
  --ink: var(--color-text-1);
  --ink-2: var(--color-text-2);
  --muted: var(--color-text-3);
  --muted-2: var(--color-text-4);
  --line: var(--color-border);
  --line-soft: var(--color-border-subtle);
  --blue: var(--color-accent);
  --blue-strong: var(--color-accent-hover);
  --blue-soft: var(--color-accent-soft);
  --blue-line: var(--color-accent-line);
  --blue-bright: var(--color-accent);
  --user-bubble: var(--color-user-bubble);
  --muse-bubble: var(--color-surface-2);
  --green: var(--color-success);
  --green-soft: var(--color-success-soft);
  --amber: var(--color-warning);
  --amber-soft: var(--color-warning-soft);
  --red: var(--color-danger);
  --red-soft: var(--color-danger-soft);
  --glass-bg: var(--color-surface);
  --glass-bg-strong: var(--color-surface);
  --glass-border: var(--color-border-subtle);
  --glass-blur: 0px;
  /* sandbox.css asks for these names; define them so it stops using fallbacks */
  --accent: var(--color-accent);
  --text: var(--color-text-1);
  --border: var(--color-border);

  /* 2. type */
  --font-ui: "Inter var", "Inter", system-ui, -apple-system, "Segoe UI",
    "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei",
    "Noto Sans CJK SC", sans-serif;
  --font-display: var(--font-ui);
  --font-mono: "Geist Mono", ui-monospace, "Cascadia Code", "SF Mono", Menlo,
    Consolas, monospace;
  --text-2xs: 12px;
  --text-xs: 12px;
  --text-sm: 13px;
  --text-base: 15px;
  --text-md: 16px;
  --text-lg: 18px;
  --text-xl: 22px;
  --text-2xl: 28px;
  --text-3xl: 32px;

  /* 3. shape */
  --radius-xs: 6px;
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 16px;
  --radius-xl: 20px;
  --radius-full: 999px;
  --r-xs: var(--radius-xs);
  --r-sm: var(--radius-sm);
  --r-md: var(--radius-md);
  --r-lg: var(--radius-lg);
  --r-xl: var(--radius-xl);
  --r-2xl: var(--radius-lg);
  --r-3xl: var(--radius-xl);
  --r-4xl: var(--radius-xl);
  --r-pill: var(--radius-full);

  /* 4. elevation — 3 steps + one ring, no colored glow */
  --shadow-1: 0 1px 2px rgba(26, 26, 24, 0.06);
  --shadow-2: 0 8px 24px -12px rgba(26, 26, 24, 0.14);
  --shadow-3: 0 24px 64px -24px rgba(26, 26, 24, 0.22);
  --ring: 0 0 0 3px rgba(0, 100, 224, 0.16);
  --shadow-xs: var(--shadow-1);
  --shadow-sm: var(--shadow-1);
  --shadow-md: var(--shadow-2);
  --shadow-lg: var(--shadow-3);
  --shadow-blue: var(--shadow-1);
  --shadow-avatar: var(--shadow-1);

  /* 5. spacing */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-8: 32px;
  --space-10: 40px;
  --space-12: 48px;
  --space-16: 64px;

  /* 6. motion */
  --motion-fast: 120ms;
  --motion-base: 160ms;
  --motion-slow: 220ms;
  --motion-sheet: 320ms;
  --ease-standard: cubic-bezier(0.2, 0, 0, 1);
  --ease-out: cubic-bezier(0, 0, 0.2, 1);
  --ease-in: cubic-bezier(0.4, 0, 1, 1);
  --ease: var(--ease-standard);
  --dur-fast: var(--motion-fast);
  --dur: var(--motion-base);
  --dur-slow: var(--motion-slow);

  /* 7. layout */
  --rail-w: 240px;
  --rail-collapsed-w: 56px;
  --activity-w: 320px;
  --header-h: 56px;
  --content-max: 720px;
}

/* ---------- base ---------- */
html,
body {
  background: var(--color-bg);
}
body {
  font-size: var(--text-base);
  line-height: 1.65;
  letter-spacing: 0;
}
::selection {
  background: rgba(0, 100, 224, 0.18);
}
:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

/* ---------- shell / layout ---------- */
.chat-inner,
.composer-inner,
.chat-browser-host {
  max-width: var(--content-max);
}
.chat-scroll {
  padding: 24px 24px 20px;
}
.composer-slot {
  padding: 8px 24px calc(16px + var(--safe-bottom));
}
.app-header-slot {
  background: var(--color-bg);
}

/* ---------- header ---------- */
.muse-header {
  background: var(--color-bg);
  border-bottom: 1px solid var(--color-border-subtle);
}
.muse-header__inner {
  min-height: var(--header-h);
  padding: 0 20px;
  gap: 12px;
}
.muse-status,
.desktop-status {
  height: 32px;
  padding: 2px 10px 2px 4px;
  border: 1px solid var(--color-border-subtle);
  background: var(--color-surface);
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.muse-status__phase {
  font-size: 12px;
}
.muse-status__avatar {
  width: 24px;
  height: 24px;
}
.round-btn {
  width: 36px;
  height: 36px;
  border-color: var(--color-border-subtle);
  background: var(--color-surface);
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.round-btn:hover {
  transform: none;
  background: var(--color-surface-2);
}

/* ---------- sidebar ---------- */
.desktop-rail {
  background: var(--color-surface-2);
  border-right: 1px solid var(--color-border-subtle);
}
.rail-item {
  height: 36px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 500;
}
.rail-item:hover {
  background: var(--color-surface);
}
.rail-item[aria-current='page'] {
  background: var(--color-surface);
  box-shadow: none;
  font-weight: 600;
}

/* ---------- welcome / empty state ---------- */
.welcome {
  gap: 16px;
  padding: 8px 0 4px;
}
.welcome__greeting {
  padding: 16px 18px;
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  box-shadow: none;
}
.welcome__bubble {
  font-size: 16px;
  line-height: 1.7;
}
.welcome__chip {
  min-height: 56px;
  border-radius: var(--radius-md);
  font-size: 13px;
  box-shadow: none;
}
.welcome__chip:hover {
  transform: none;
  background: var(--color-accent-soft);
}
.welcome__note {
  font-size: 12px;
  color: var(--color-text-3);
}

/* ---------- messages ---------- */
.msg {
  gap: 12px;
}
.msg--user .msg__bubble {
  max-width: 78%;
  padding: 10px 14px;
  border-radius: 16px 16px 4px 16px;
  background: var(--color-user-bubble);
  font-size: var(--text-base);
  line-height: 1.6;
  box-shadow: none;
}
.msg--agent {
  align-items: flex-start;
}
.msg--agent .msg__bubble {
  max-width: 100%;
  padding: 0;
  border-radius: 0;
  background: transparent;
  font-size: var(--text-base);
  line-height: 1.75;
  box-shadow: none;
  text-wrap: pretty;
}
.msg__system {
  font-size: 12px;
  line-height: 1.5;
}

/* ---------- thinking / tool traces ---------- */
.run-group {
  margin: 8px 0;
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-md);
  box-shadow: none;
}
.run-group.is-active {
  border-color: var(--color-border);
  box-shadow: none;
}
.run-group__head {
  padding: 8px 12px;
  font-size: 13px;
}
.run-group__meta {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.run-group__body {
  padding: 2px 8px 8px 16px;
}
.trace__head {
  min-height: 32px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  font-size: 13px;
}
.trace__name {
  color: var(--color-text-2);
}
.trace__meta,
.trace__status {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.trace__body {
  margin: 0 2px 4px 20px;
  padding: 4px 10px 10px;
  border-left: 1px solid var(--color-border);
}
.trace__section-label {
  font-size: 12px;
  letter-spacing: 0;
  text-transform: none;
}
.trace__text {
  font-size: 12px;
  line-height: 1.65;
}
.trace--failed .trace__status {
  color: var(--color-danger);
}

/* ---------- composer ---------- */
.composer {
  padding: 8px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  box-shadow: var(--shadow-1);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.composer:focus-within {
  border-color: var(--color-accent-line);
  box-shadow: var(--ring);
}
.composer__input {
  font-size: var(--text-base);
  line-height: 1.5;
}
.composer__plus,
.composer__send {
  width: 32px;
  height: 32px;
}
.composer__send {
  box-shadow: none;
}
.composer__plus {
  background: var(--color-surface-2);
  border-color: var(--color-border-subtle);
}
.composer__note {
  font-size: 12px;
  color: var(--color-text-3);
}

/* ---------- approvals (sentinel + sandbox) ---------- */
.approval {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  box-shadow: var(--shadow-1);
}
.approval__head {
  padding: 16px 18px 0;
  gap: 12px;
}
.approval__icon {
  width: 32px;
  height: 32px;
  border-radius: var(--radius-sm);
}
.approval__kicker {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0;
  text-transform: none;
  color: var(--color-text-3);
}
.approval__title {
  margin-top: 2px;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0;
  line-height: 1.4;
}
.approval__risk {
  font-family: inherit;
  font-size: 12px;
  padding: 2px 8px;
}
.approval__body {
  padding: 12px 18px 0;
  gap: 10px;
}
.approval__summary {
  font-size: 14px;
  line-height: 1.65;
}
.approval__action {
  border-radius: var(--radius-sm);
  font-size: 12.5px;
}
.approval__meta,
.approval__meta-item {
  font-size: 12px;
}
.approval__note {
  font-size: 12px;
  line-height: 1.55;
}
.approval__foot {
  padding: 12px 18px 14px;
  font-size: 12px;
}

.sandbox-card {
  max-width: var(--content-max);
  margin: 12px auto;
  padding: 16px 18px 14px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-1);
  font-size: 14px;
  line-height: 1.65;
}
.sandbox-card__kicker {
  font-size: 12px;
  letter-spacing: 0;
  text-transform: none;
}
.sandbox-card__title {
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0;
}
.sandbox-card__reason {
  margin-bottom: 8px;
}
.sandbox-card__meta {
  font-size: 12px;
}
.sandbox-card__btn {
  min-height: 36px;
  border-radius: var(--radius-full);
  font-size: 13px;
  font-weight: 500;
}
.sandbox-card__status {
  font-size: 12px;
}
.sandbox-card__btn--danger {
  color: var(--color-danger);
  border-color: #f0c9c4;
  background: var(--color-danger-soft);
}

/* ---------- browser card ---------- */
.browser-card {
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  box-shadow: var(--shadow-1);
}
.browser-card__icon {
  width: 32px;
  height: 32px;
  border-color: var(--color-border-subtle);
}
.browser-card__title {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0;
}
.browser-card__sub {
  font-size: 12px;
  color: var(--color-text-3);
}
.browser-card__live {
  font-size: 11px;
  letter-spacing: 0.02em;
}
.browser-card__mode {
  font-size: 11px;
}
.browser-card__close {
  width: 32px;
  height: 32px;
  border-color: var(--color-border-subtle);
  box-shadow: none;
}
.browser-quality {
  padding: 8px 10px;
  border-radius: var(--radius-md);
  box-shadow: none;
}
.browser-quality__label,
.browser-quality__btn,
.browser-quality__value {
  font-size: 12px;
}
.browser-quality__hint,
.browser-card__note,
.browser-card__error {
  font-size: 12px;
}
.browser-actions .btn,
.browser-actions__select {
  height: 32px;
  font-size: 12px;
}
.browser-address {
  border-radius: var(--radius-sm);
}
.browser-address__input {
  font-size: 12px;
}
.browser-stage {
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-md);
  background: var(--color-surface-2);
}
.browser-stage canvas {
  background: var(--color-surface-2);
}

/* ---------- overlays ---------- */
.drawer-panel {
  border-right: 1px solid var(--color-border-subtle);
  background: var(--color-surface);
}
.drawer-backdrop,
.sheet-backdrop {
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.sheet-panel {
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-3);
}
.sheet-field label {
  font-size: 12px;
}
.sheet-field input,
.sheet-field textarea,
.sheet-field select {
  border-radius: var(--radius-sm);
}
.sheet-action__sub {
  font-size: 12px;
}
.toast {
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-2);
}
.browser-overlay-host {
  background: rgba(26, 26, 24, 0.4);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

/* ---------- minimum 12px text sweep ---------- */
.status-pill,
.tag,
.welcome__note,
.composer__note,
.msg__sending,
.approval__kicker,
.approval__risk,
.approval__meta,
.approval__meta-item,
.approval__foot,
.browser-card__live,
.browser-card__mode,
.browser-quality__label,
.browser-quality__btn,
.browser-quality__value,
.browser-quality__hint,
.browser-card__note,
.browser-card__error,
.browser-actions .btn,
.browser-actions__select,
.trace__meta,
.trace__status,
.trace__section-label,
.activity-card__meta,
.activity-card__time,
.activity-seg__btn span,
.sheet-field label,
.sheet-action__sub,
.connector-row__badge,
.connector-row__url {
  font-size: 12px;
  line-height: 1.5;
}

/* ---------- activity ---------- */
.activity-card {
  border-radius: var(--radius-md);
  box-shadow: none;
  border-color: var(--color-border-subtle);
}
.activity-card__time {
  font-variant-numeric: tabular-nums;
}
.activity-top__title {
  font-size: 20px;
}
.is-amber .status-dot {
  background: var(--color-warning);
}

/* ---------- buttons / motion ---------- */
.btn,
.btn--sm {
  border-radius: var(--radius-sm);
}
.btn--primary,
.btn--primary:hover:not(:disabled) {
  box-shadow: none;
}
.btn--primary:hover:not(:disabled),
.btn--secondary:hover:not(:disabled),
.composer__send:hover:not(:disabled),
.composer__plus:hover:not(:disabled) {
  transform: none;
}

@media (max-width: 767px) {
  .chat-scroll {
    padding: 16px 16px 12px;
  }
  .composer-slot {
    padding: 8px 12px calc(12px + var(--safe-bottom));
  }
  .muse-header__inner {
    padding: 0 12px;
  }
}

@media (pointer: coarse) {
  input,
  textarea,
  select,
  .composer__input,
  .browser-address__input,
  .browser-actions__select,
  .sheet-field input,
  .sheet-field textarea,
  .sheet-field select,
  .connector-add input {
    font-size: 16px;
  }
  .btn,
  .btn--sm,
  .browser-actions .btn,
  .icon-btn,
  .rail-item,
  .round-btn,
  .composer__plus,
  .composer__send,
  .browser-card__close,
  .browser-address__go,
  .drawer-chevron {
    min-height: 44px;
  }
  .round-btn,
  .browser-card__close,
  .browser-address__go {
    width: 44px;
    height: 44px;
  }
  .composer__plus,
  .composer__send {
    width: 40px;
    height: 40px;
  }
}

@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

**注意**：这段覆盖不改 JS 里的 emoji、繁简文案、`aria-label`；它只保证"视觉先不丑"。下一步按 §8 的顺序做 JS 收敛。

---

## 8. 落地顺序与验收

### 8.1 建议的 4 个提交（每个都能独立回滚）

1. **CSS 收口**：新增 `web/css/v35-skin.css`（§7），`index.html` 在 `v35.css`/`v35b.css` 之后引用；不改 JS。验收：界面无布局崩坏、字号/对比度达标。
2. **文案与图标**：统一 zh-CN；删除 emoji；`firstGrapheme` 改为图标映射；错误色/成功色统一 token。
3. **组件合并**：`sandbox-card` 并入 `ApprovalCard`；浏览器内联态瘦身；删除 139 个死类与 `v31/v32/sandbox` 中已合并的段落。
4. **响应式与可访问性**：断点改 768/1024/1280；JS `matchMedia` 同步；44px 触控；`<h1>`、aria、reduced-motion。

### 8.2 量化验收（改完用脚本复查）

| 项 | 目标 |
|---|---|
| `font-size: Npx` 且 N<12 | **0** |
| `--muted-2` 对比度 | ≥ 4.5:1 |
| 未在 JS/HTML 引用的 CSS 类（扣除动态状态） | ≤ 30（清理后） |
| 跨文件重复选择器 | ≤ 10 |
| 不同 `border-radius` 值 | ≤ 8（含 pill/50%） |
| 不同 `box-shadow` 值 | ≤ 6（3 档 + ring + 2 个例外） |
| 不同 `font-weight` | ≤ 4 |
| 不同间距 px 值 | ≤ 10 |
| 移动端可点元素 < 44px | 0 |
| 移动端 input/textarea/select 字号 < 16px | 0 |
| UI 中 emoji（JS 字符串） | 0（日志/后端字段除外） |
| `lang` 与文案/时间 locale | 一致（zh-CN） |
| 桌面三栏出现的最小宽度 | ≥ 1280 |
| `backdrop-filter` 声明 | 0（或仅保留 1 个全屏遮罩） |
| `prefers-reduced-motion` 覆盖 | 全局 |

### 8.3 不要做

- 不要再加渐变/玻璃/彩色投影来"提气质"；先看对比度和留白。
- 不要再新增圆角/阴影/字号字面值；需要新值先加 token。
- 不要把 emoji 当图标；不要用 uppercase + 字距处理中文。
- 不要在旧 CSS 文件末尾继续追加 `!important` 补丁；覆盖层只有 `v35-skin.css` 一层。
- 不要把"聊天"和"任务"做成两套皮肤（`V35-CONTRACT.md` 明确不做双模式）。

---

## 9. 参考 URL 列表

### 设计系统

- shadcn/ui — Theming（已抓取）：https://ui.shadcn.com/docs/theming
- shadcn/ui — https://ui.shadcn.com/
- Radix UI — https://www.radix-ui.com/
- Radix Primitives — https://www.radix-ui.com/primitives/docs/overview/introduction
- Vercel Geist — https://vercel.com/geist/introduction（已抓取）
- Vercel Geist Colors — https://vercel.com/geist/colors
- Vercel Geist Font — https://vercel.com/font
- Vercel Web Interface Guidelines — https://vercel.com/design/guidelines（已抓取）
- Tailwind UI / Tailwind Plus — https://tailwindcss.com/plus/ui-kit
- Linear Method — https://linear.app/method
- Linear Brand — https://linear.app/brand
- Apple Human Interface Guidelines — https://developer.apple.com/design/human-interface-guidelines
- Material 3 — https://m3.material.io/
- awesome-design-systems — https://github.com/alexpate/awesome-design-systems
- awesome-design-md（社区）— https://github.com/VoltAgent/awesome-design-md

### AI 产品界面

- assistant-ui — https://github.com/assistant-ui/assistant-ui（已抓取）
- Vercel AI Chatbot — https://github.com/vercel/ai-chatbot
- LibreChat — https://github.com/danny-avila/LibreChat
- Open WebUI — https://github.com/open-webui/open-webui
- LobeChat — https://github.com/lobehub/lobe-chat
- Dify — https://github.com/langgenius/dify
- ChatGPT — https://chatgpt.com/
- Claude — https://claude.ai/

### AI UX 模式

- The Shape of AI — https://www.shapeof.ai/（已抓取）
- Wayfinders — https://www.shapeof.ai/pattern-types/wayfinders
- Suggestions — https://www.shapeof.ai/patterns/suggestions
- Stream of Thought — https://www.shapeof.ai/patterns/stream-of-thought
- Verification — https://www.shapeof.ai/patterns/verification
- Controls — https://www.shapeof.ai/patterns/controls
- AI Design Patterns — https://ai-design-patterns.com/
- awesome-ai-ux（无公认主仓；GitHub API 搜索仅得工具清单）— https://github.com/maxbogo/awesome-ai-tools-for-ui

---

## 附录 A：暗色 token 初值（v3.6，可选）

> 不建议 v3.5 同时上线；先把浅色 token 角色化，之后在 `@media (prefers-color-scheme: dark)` 覆盖同名 token。

| Token | 暗色值 |
|---|---|
| `--color-bg` | `#121211` |
| `--color-surface` | `#1a1a19` |
| `--color-surface-2` | `#222221` |
| `--color-surface-3` | `#2a2a28` |
| `--color-border` | `#2e2e2c` |
| `--color-border-subtle` | `#262624` |
| `--color-text-1` | `#f5f4f1` |
| `--color-text-2` | `#c9c6bf` |
| `--color-text-3` | `#9b978f` |
| `--color-text-4` | `#8a857c` |
| `--color-accent` | `#4c9bff` |
| `--color-accent-hover` | `#6fb0ff` |
| `--color-accent-soft` | `#16263b` |
| `--color-accent-line` | `#28476e` |
| `--color-success` | `#3fbf7f` |
| `--color-warning` | `#e0a33a` |
| `--color-danger` | `#ff6b5e` |
| `--color-user-bubble` | `#1d2c3f` |

> 暗色下 `--color-text-3/4` 对 `#121211` 的对比度需重新实测（当前值按经验给出，落地前用脚本复算）。

---

## 附录 B：审计证据速查（文件:行）

| 问题 | 证据 |
|---|---|
| 繁简混用 | `index.html:2`；`muse-header.js:10-18,25,33,37,39`；`sandbox-card.js:34-64`；`welcome-view.js:9`；`chat-stream.js:31,33`；`dom.js:385,396` |
| emoji 当图标/状态 | `app.js:576,1461-1466,1651`；`muse-header.js:84`；`activity-page.js:37-103,226-233`；`sandbox-card.js:34`；`browser-viewport.js:617`；`chat-stream.js:31`；`mock-backend.js:13,20,27` |
| token 被绕过 | `tokens.css:49-53`；`sandbox.css:6-13`；`index.html:13-21`；`v32.css:1-6` |
| 两套审批/浏览器 | `components.css:952-1175`；`v32.css:740-759`；`sandbox.css:6-151`；`sandbox-card.js`；`browser-viewport.js:50-264` |
| 玻璃/阴影/大圆角 | `components.css:356-464,470-483,1181-1201`；`v32.css:765-773`；`tokens.css:73-75`；`drawer.css:36` |
| 小字号/低对比 | `tokens.css:57-65`；`layout.css:29-30,166`；`components.css:996,1022,1238`；`viewport.css:88,127,168,325,352`；对比度见 §2.1 |
| 触控目标 | `components.css:14,102-106`；`v32.css:153-157,304-320,778-792`；`viewport.css:336-340`；`drawer.css:82` |
| 断点 | `layout.css:224-239,265-274,281-282`；`app.js:531,1342,1955,2170,2852-2860` |
| 死代码 | 139 个类（§2）；`components.css:298-350,2384-2442`；`v32.css:624-734`；`layout.css:189-196` |
| 新 v35 页面 | `js/components/{skills,scheduled,library}-page.js`；`web/css` 中无 `v35-*` |
| 可访问性 | `index.html:31-58`（无 h1）；`chat-stream.js:437`（role=log）；`layout.css:74-77` |
| 注释/顺序不符 | `v32.css:1-6`；`layout.css:281-282`；`components.css:1-2`；`index.html:21` |

---

*文档结束。再次说明：本次只新增了 `DESIGN-AUDIT-v35.md`，没有改动 `web/` 下任何文件。*
