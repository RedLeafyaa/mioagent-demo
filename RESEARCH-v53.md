# MioAgent v53 外部调研：SPA 浏览器代理、收尾/预算、公开验收器与 2026 交互模式

> 调研日期：2026-12-18（Asia/Shanghai）
> 作者：v53-research（子代理）
> 基线：`ROADMAP.md`（文档基线 `7529fa4`）、`MUSE-TICKET-COMPARISON.md` §五（v4.8 成功，390s）、`TICKET-SPEED.md`、`RESEARCH-v48.md`；核对时代码 HEAD 已到 `f2ae37c`（工作树另有并行未提交改动）。**只写本文，不改代码/测试/配置，未重启服务。**
> 方法：`web_search` 返回“无可用凭据”，本轮全部用 `curl` 直接抓官方文档、公开源码、新闻页与 PDF（网络通畅）。未使用真实浏览器，未登录任何站点，未读用户数据。**所有产品行为均来自公开资料，未在本机复现其 benchmark 或延迟数字。**
> 证据等级：**[A]** 一手官方文档/官方源码/官方发布；**[B]** 旧基准、二手说明或非官方实现；**[C]** 本轮未核实，仅作问题线索。
> 抓取时间：除特别注明外，均为 2026-12-18；源码行号取自抓取时 `main` 分支，后续可能漂移，以 URL 为准。

---

## 0. 结论先行

**一句话：v4.8 已经证明“能查完”，`TICKET-SPEED.md` 又证明慢的根因不是浏览器等待（工具只占 5.1%），而是 55 次串行 LLM 回合（94.3%）。因此下一阶段最值得抄的三件事是：① 在运行时真正留出“只交付、不再操作”的收尾回合；② 用“动作后自动观察 + 合并/批量动作”压回合数；③ 用独立的、按条给证据的 rubric grader 做验收，而不是相信 agent 的自我报告。**

| 排序 | 本轮建议 | 最关键证据 | 对齐 ROADMAP | 工作量 |
|---:|---|---|---|---|
| 1 | **Delivery-only 收尾回合**：预算到 90% 前强制切换到“只能输出最终答复”，拒绝所有 `browser_*`；未完成时显式 `success=false`；持久化 partial checkpoint | Browser Use 1.0 的 `delivery_at()` / `DELIVER_NOW` / `partial()` [S10]；Claude/OpenAI SDK 的硬上限会返回“无最终答复”的 `error_max_turns`/`MaxTurnsExceeded` [S6][S13] | **#2**，并支撑 **#11** | M |
| 2 | **压回合而不是再等**：一次工具回合做完一串已知动作（顺序执行、首个失败即停）；动作结果自动附“变了/没变 + 紧凑新状态”；`observe→plan→replay` 替代逐步调用 | `TICKET-SPEED.md`：55 步 × 6.62s；Browser Use：“不要单独用一回合只做一次 peek” [S10]；Stagehand observe 一次规划、act 重放不再推理 [S11]；Anthropic batch actions [S1] | **#1、#5**（速度） | S–M |
| 3 | **事件驱动 settle + 动作后验证 + 白屏分类**：`readyState` 只作最低门槛；再等网络/DOM 安静或明确条件；动作后必须验证 URL/内容是否变化；JS 弹窗/遮罩/空 AX 树要分类 | Browser Use `settle()`（document parsed + 无新请求 + DOM 安静）+ 空页诊断 [S10]；Playwright “没有通用的已加载”+ hydration 警告 [S9]；Stagehand 默认 5s DOM settle 可调 [S11]；Anthropic 空 AX 树时用截图/坐标 [S1] | **#1、#5**，候补“console/network 诊断” | S–M |
| 4 | **独立 rubric grader**：先做确定性证据核验，再逐条 LLM 判定；输出 `pass/fail/unknown + reason + evidence`；有 partial credit；grader 不可用显示“未验收” | Anthropic evals（“给模型一个 Unknown 的退路”、partial credit、逐维隔离判定）[S3]；OpenAI HealthBench 逐条 JSON [S12]；SimpleQA 的 `NOT_ATTEMPTED` [S12]；WebVoyager 以截图为准 [S15] | **#12**，消费 **#10/#11** | M–L |
| 5 | **搜索/反爬从“更强绕过”改为“更少碰撞 + 人工接管”**：优先站点自身搜索/官方入口，搜索失败换来源而不是反复换词；遇 CAPTCHA/登录/429 暂停并交给用户；不做 stealth/代理轮换/验证码绕过 | Browser Use 明确说浏览器内搜索引擎“steps 多且触发 anti-bot”，建议用独立 search API [S10]；Claude in Chrome 遇登录/CAPTCHA **暂停请人处理** [S7]；Cloudflare JSD 会识别 headless/自动化 [S18]；路线图已明确不做反检测 | **#5、#1** | S |
| 6 | **2026 交互模式观察项**：client toolset + batch；`/goal`+Stop hook+`/verify`；可见浏览器+人工接管；按需开启的 console/network 诊断；WebMCP；Agent Skills 开放标准 | Anthropic browser/computer toolset、Claude Code best practices、Claude in Chrome、Playwright MCP caps、Stagehand WebMCP、Anthropic 新闻 [S1][S2][S5][S7][S8][S11][S19] | 候补项（见 §4） | — |

**只做一件（如果只能做一件）：做上表第 1 项的 delivery-only 收尾（对应 ROADMAP #2）。** 它同时解决“10 分钟超时一无所获”“lastAgentText 冒充完成”“失败回执空白”三个诚实性问题；而速度瓶颈（上表第 2 项）是第二个独立问题，不应再靠加长超时掩盖。

**关于当前仓库状态的提醒（23:35 快照）**：`git log` 已显示 `identity/goals` 注入、grader 模块、notes store、注入围栏、token 用量、context 预览、receipt/feedback 前端接线、prompt-level speedup 等提交（含并行 WIP）。所以本文不把这些当作“未做”重提；重点放在**运行时机制与验收方法**，以及 ROADMAP 中仍属“半成品/未验证”的 #1、#2、#12。

---

## 来源与可信度

| ID | 来源（URL） | 可信度 | 备注 |
|---|---|---|---|
| S1 | [Anthropic browser use tool 文档](https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool)（`browser_toolset_20260801`） | A | 2026-12-18 抓取；31 个成员、默认 27 个、4 个可选 |
| S2 | [Anthropic computer use 文档](https://platform.claude.com/docs/en/agents-and-tools/computer-use)（`computer_toolset_20260801`） | A | 17 个成员；最佳实践与安全章节 |
| S3 | [Anthropic Engineering: Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) | A | 发布 2026-01-09；grader 分类、partial credit、Unknown、校准 |
| S4 | [Anthropic Engineering: Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents) | A | 2025-11-26；feature list、progress 文件、每会话端到端验证 |
| S5 | [Claude Code best practices](https://www.anthropic.com/engineering/claude-code-best-practices)（canonical：[code.claude.com/docs/en/best-practices](https://code.claude.com/docs/en/best-practices)） | A | 页面 `lastModified` 2026-12-11；`/goal`、Stop hook、`/verify`、证据要求 |
| S6 | [Claude Agent SDK: The agent loop](https://platform.claude.com/docs/en/agent-sdk/agent-loop) / [TS reference](https://platform.claude.com/docs/en/agent-sdk/typescript) | A | `maxTurns`、`maxBudgetUsd`、`error_max_*`、budget headroom |
| S7 | [Claude Code: Claude in Chrome](https://code.claude.com/docs/en/chrome) | A | 可见浏览器、站点权限、登录/CAPTCHA 交给人、`browser_batch`、console |
| S8 | [microsoft/playwright-mcp README](https://github.com/microsoft/playwright-mcp) | A | `browser_wait_for`、`browser_snapshot`、`browser_find`、console/network caps |
| S9 | Playwright 官方文档：[Auto-waiting](https://playwright.dev/docs/actionability)、[Navigations](https://playwright.dev/docs/navigations)、[ARIA snapshots](https://playwright.dev/docs/aria-snapshots) | A | 没有通用“loaded”；hydration；可操作性检查 |
| S10 | Browser Use 1.0.12（[README](https://github.com/browser-use/browser-use)、[`ax.py`](https://github.com/browser-use/browser-use/blob/main/browser_use/ax.py)、[`loop.py`](https://github.com/browser-use/browser-use/blob/main/browser_use/agent/loop.py)、[`prompt.py`](https://github.com/browser-use/browser-use/blob/main/browser_use/agent/prompt.py)、[`judge.py`](https://github.com/browser-use/browser-use/blob/main/browser_use/agent/judge.py)、[`views.py`](https://github.com/browser-use/browser-use/blob/main/browser_use/agent/views.py)） | A | 源码为公开一手实现；其 benchmark/stealth 数字未复现 |
| S11 | Stagehand v4 文档：[Speed optimization](https://docs.stagehand.dev/v4/best-practices/speed-optimization)、[Caching](https://docs.stagehand.dev/v4/best-practices/caching)、[WebMCP](https://docs.stagehand.dev/v4/basics/webmcp)、[docs index](https://docs.stagehand.dev/llms.txt) | A | DOM settle 默认 5000ms；observe-plan；缓存；页面工具 |
| S12 | [openai/simple-evals](https://github.com/openai/simple-evals)：[`browsecomp_eval.py`](https://github.com/openai/simple-evals/blob/main/browsecomp_eval.py)、[`simpleqa_eval.py`](https://github.com/openai/simple-evals/blob/main/simpleqa_eval.py)、[`healthbench_eval.py`](https://github.com/openai/simple-evals/blob/main/healthbench_eval.py) | A | 公开参考实现；仓库 2025-07 起停止跟踪新模型，但保留这三项 |
| S13 | [OpenAI Agents SDK: Running agents](https://openai.github.io/openai-agents-python/running_agents/) | A | `max_turns` → `MaxTurnsExceeded`；可查看已完成工作 |
| S14 | [OpenAI: A practical guide to building agents](https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf) | A | 34 页 PDF；run 的退出条件、guardrails |
| S15 | [WebVoyager auto_eval.py](https://github.com/MinorJerry/WebVoyager/blob/main/evaluation/auto_eval.py) | A（实现）/B（方法时效） | 公开的“GPT-4V 看最终截图+回答”浏览器任务验收器；2024 年基准，仅作参考 |
| S16 | [Promptfoo LLM Rubric 文档](https://www.promptfoo.dev/docs/configuration/expected-outputs/model-graded/llm-rubric/) | A | `{reason, score, pass}`；`agent-rubric` 变体 |
| S17 | [Inspect AI Scorers](https://inspect.aisi.org.uk/scorers.html) | A | UK AISI 开源评测框架；`model_graded_qa`/`model_graded_fact` 及自定义 scorer |
| S18 | [Cloudflare Bot Scores](https://developers.cloudflare.com/bots/concepts/bot-score/) | A | heuristics/ML 特征、JavaScript Detections 识别 headless/自动化 |
| S19 | [Anthropic News: Donating Agent Skills to the Agentic AI Foundation](https://www.anthropic.com/news/donating-agent-skills-to-the-agentic-ai-foundation) | A | 2026-10-22；称 70+ 平台已集成 Agent Skills（2025-12 发布标准） |

---

## 1. 浏览器 Agent 在 SPA 上的最佳实践

### 1.1 先纠正一个因果：我们的慢不是“等待”，是“回合”

`TICKET-SPEED.md` 对 390s 成功任务的取证：

- 55 个 step，LLM 往返合计 **364.1s（94.3%）**，平均 **6.62s/step**；
- 工具执行只有 **19.8s（5.1%）**，单次工具中位 0.2s；
- 55 次调用中 **31 次是只读探查**（extract 10、find 11、locate 5、screenshot 3、get_links 1、scroll 1）；
- t≈200.6s（step 33）已从银河官网读到完整场次/票价，之后仍花 **185s** 做第二家、第二制式、截图确认和收尾。

所以 SPA 等待策略仍要补（第 1.3 节），但**对 3 分钟目标的杠杆排序是：减少模型回合数 > 减少工具内等待 > 换模型/降推理档位**。下文的“动作后观察/批量/observe-plan”都是冲回合数去的。

### 1.2 四家做法对照（以官方原文为准）

| 系统（证据） | 如何回答“页面渲染完了吗” | 如何定位/观察 | 动作后如何知道成功/失败 | 白屏/异常怎么处理 | 可借鉴点 |
|---|---|---|---|---|---|
| **Playwright 核心 + MCP** [S8][S9] | 官方明确：**没有通用“loaded”**，页面在 `load` 后仍会懒加载/补水合；“何时能交互取决于页面和框架”。动作前自动做可操作性检查（唯一匹配、可见、稳定、能接收事件、启用、非 inert）；点击可能触发多次导航时显式 `waitForURL` | `browser_snapshot` 取**无障碍树**（role+name+ref），可限 `depth`/`target`/`boxes`；`browser_find` 在快照里按文本/正则找节点并返回路径，比整树便宜；`browser_take_screenshot` 用于视觉/坐标 | 动作自带 Playwright auto-wait；`browser_wait_for` 可等 text 出现、textGone 消失或时间（≤30s）；`browser_handle_dialog` 处理 alert/confirm/prompt | `--caps=devtools/network` 可按需开 console/network；`browser_console_messages` 诊断 | **条件等待**（文本出现/消失、URL）优先于盲等；AX 快照 + 局部 find；对话框必须显式处理 |
| **Browser Use 1.0.12** [S10] | 自己的“ultrafast”模式：`settle(cap_ms=800, quiet_ms=80)` — 文档已解析、**没有新的在途请求**（超过 1.5s 的请求当作长轮询/统计，不算忙）、**80ms 没有 DOM 变更**，总耗时封顶；导航时上限 3000ms。状态头会打印 `loading: N` | 用 Chrome AX 树（`Accessibility.getFullAXTree`）；`bu.state()` 印出 `[id] role "name"`、可见文本、表单值；新出现的 id 用 `*` 标记；跨同源 iframe 合并 | 每个动作打印 `navigated to <url>` / `page changed` / `no change`；prompt 明确 **`Never add blind sleeps`**、验证每次 mutation 的实际结果；失败调用不自动重放 | 导航错误页单独识别；AX 树为空时给出：*“页面为空白，或一个弹窗（常位于跨域 iframe）遮住了它；请截图查看”*；JS 对话框自动接受并把文本打印为 `[dialog ...]` | **事件驱动 settle**、`loading:N`、`changed/no change` 回执、空页诊断、动作后不盲重放 |
| **Stagehand v4** [S11] | 有自己的 DOM settle 等待，`domSettleTimeoutMs` **默认 5000ms**，稳定页面可调小（官方建议 1000）；重 SPA 导航用 `waitUntil: "domcontentloaded"`，再等真正需要的元素/文本；缓存示例里也用 `networkidle` | 自然语言 `act/extract/observe` + Playwright locator；快照可用 `locator` 限定容器、`ignoreLocators` 排除导航/Cookie 横幅/广告；可移除 video/iframe/动画以减小快照（官方警告 iframe 默认会被遍历） | Playwright 动作 + Stagehand 自愈；`observe()` 返回真实 selector/动作，可审阅后 `act(action)` 重放；action timeout 可设 | 弹层/广告是已知噪声源；通过 scope/ignore 降噪；自愈处理改版 | **一次 observe 规划多步，再 act 重放不推理**；快照做“减法”（scope/ignore） |
| **Anthropic browser use tool**（`browser_toolset_20260801`）[S1] | 没有“渲染完成”概念；工具是**客户端 toolset**，由你的 executor 在浏览器中执行。官方建议：内容由 JS 构建的页面用 browser use；纯读取/可直连页面用 web fetch/search | `read_page` 返回**带 `[ref_N]` 的无障碍树文本**；`filter:"interactive"` 只看可交互、`ref` 读子树、`depth` 默认 15、输出上限 50,000 字；`find` 自然语言找最多 20 个；`screenshot`/`zoom` 视觉 | 官方明确 **refs 只在产生它的 tab 内有效，导航或 DOM 实质变化后失效**；executor 必须回 `Error: ref_3 is stale or not found... Re-read the page`；**不要重编号已发出的 ref**；同一轮可发多个成员调用成 batch，**顺序执行，遇第一个失败即停**，后续返回 `Not executed...` | 优先用可用 AX 树的 ref；**canvas、嵌入视频、重虚拟化列表、跨域 iframe 内元素**常没有可用节点，退回截图/zoom/坐标（executor 负责解析坐标所在 frame）。读数优先、截图 counts | **batch + halt**、ref 生命周期与 stale 文案、**先读树再截图**、树不可描述时降级坐标、可选 console/network 工具 |
| **Anthropic computer use**（`computer_toolset_20260801`）[S2] | 纯截图/坐标循环，没有 DOM；示例循环 `max_iterations=10` 防无限循环；`wait` 0–30s；批量动作同 browser（顺序执行、首错即停，可为每批末尾附截图） | 截图 + `zoom` 看小字/局部；prompt 建议先放文字指令再放截图（提高点击准确性）；复杂下拉/滚动可改用键盘；可提示以 `screenshot` 结束每批 | 官方最佳实践原文：每步后截图并逐句说明“截图显示什么、这一步是否成功”；未确认成功不要继续 | 截图可发现空白/弹窗/遮挡；跨域/远程桌面等不可读时以视觉为准 | **“每步自检一句”**、batch 尾附观察、先指令后图像、zoom、迭代上限 |

### 1.3 给 MioAgent 的 SPA 等待阶梯（建议落到 `waitForPageReady`/`browser_extract_page`/`browser_click`）

当前 `client.js` 的 `waitForPageReady` 主要是循环探测 `document.readyState === 'complete'` 且非 `about:blank`（代码核对 23:35）；这只能覆盖导航级完成，覆盖不了 SPA 的数据渲染/水合。建议把它升级为**可判定的阶梯**，而不是单一超时：

| 层 | 判定 | 事实依据 | 建议实现 |
|---|---|---|---|
| L0 | 文档完成 | 当前已有 `readyState` | 保留，作为最低门槛 |
| L1 | **明确条件**：目标文本出现/消失、URL 变化、某元素可见且可用 | Playwright `waitFor`/`waitForURL`；MCP `browser_wait_for(text/textGone,time)` [S8][S9] | 加一个 `browser_wait`（或给 click/fill 加 `expect` 参数）：`text` / `textGone` / `urlIncludes` / `selectorVisible` / 默认 `timeoutMs` 5–8s（最大 30s）；绝不默认 `sleep` |
| L2 | **事件式 settle**：无新请求 + DOM 安静 | Browser Use `settle` 的 80ms quiet、在途请求 1.5s 规则、封顶 800/3000ms [S10] | 页面注入 MutationObserver + CDP Network 在途计数；动作后短暂 settle，返回 `pendingRequests` 与 `changed`；等待时间远小于 5s，避免 Stagehand 默认 5s 的固定成本 |
| L3 | **内容不是壳**：排除脚本/JSON/骨架屏 | 本仓库 step 27 的 `browser_extract_page` 曾返回 `!(function(){var a = window.__ICE_APP_CONTEXT__...` 的 JS 源 [TICKET-SPEED]；Anthropic 强调从“渲染出来的”树/可见文本读，而不是原始 DOM [S1] | 提取时过滤 `script/style/noscript/template` 节点；检测文本是否像 JS/JSON、是否只有骨架/`加载中`；若是，短暂等待并返回 `phase:"shell"` 而不是把 JS 当页面内容交给模型 |
| L4 | **水合/动作生效**：点击后确实变了 | Playwright hydration 警告：元素可见但监听器未挂时，点击会“无效果” [S9]；Browser Use 动作后输出 `page changed/no change` 并验证 [S10] | `browser_click/fill` 结果附 `changed:true/false`、`url/title`、`revision`（已有）和一小段下次观察摘要；`changed:false` 时自动短等一次再判定，仍无变化就如实返回“无变化”，不要谎报成功 |
| L5 | **白屏/被遮挡/被挑战分类** | Browser Use 空 AX 树提示；Claude in Chrome 的 JS 弹窗会阻塞浏览器事件 [S7]；Cloudflare 挑战页 [S18] | 返回结构化 `blocked/blank/dialog/challenge/loading/error`，并附信号（URL、title、readyState、可见文本长度、AX 节点数、截图/console），由 agent/用户决定下一步 |

**具体建议（按 ROI）：**

1. **先做动作后的自动观察，再谈等待。** `browser_click/fill/key` 成功时已经知道 `revision`；再补 `changed`（比较点击前后的 URL/title/主容器可见文本/元素指纹）和一段≤200 字的“当前页摘要”。这样模型不必为每个动作再发一次 `extract/find/locate`，直接减少回合。Browser Use 让 `bu.click()` 自动打印状态、`bu.state()` 自动在动作后输出 [S10]；Anthropic browser 可在 batch 的最后一个结果上附加观察，省一轮 [S1]。
2. **合并“已知的连续动作”。** 典型是：接受 Cookie → 打开影院菜单 → 点“澳門葡京人”。Claude in Chrome 直接有 `browser_batch` [S7]；Anthropic 的 batch 规则是“顺序执行、首错即停、为每个调用发回结论、后面未执行的明确写 Not executed”，并且**在人类确认后果性动作后，必须在每个 block 执行前检查，因为一批可以在一轮内完成多步** [S1]。建议 MioAgent 提供受控 `browser_batch`（只接受已 locate 的 ref 或文本步骤），**在提交/支付/登录类步骤前强制切批**，与 Top #8 的“值绑定审批”一致。不要做任意 JS 代码执行。
3. **一个 tool 回合做一次“观察 + 提取”合成。** 当前 `browser_locate`、`browser_extract_page`、`browser_find`、`browser_screenshot` 分开调用，各有 LLM 回合；TICKET-SPEED 里 31 次只读调用是最大冗余。可加一个 `browser_observe`（一次返回：当前 URL/title、可用 ref 的交互元素（可按 query 过滤）、可见文本摘要、可选截图），或让 `browser_locate` 同时返回紧凑正文；让模型“读一次就够”。Browser Use 的 `bu.state()` 正是 AX 树+可见文本+表单值的合一产物 [S10]。
4. **保持“snapshot/树优先、截图按需”的策略。** Anthropic 明确建议大页先读树、必要时才截图，树读通常比截图更省 token；但 DOM 交互快、token 多，截图慢、token 少，官方在 Claude for Chrome 中专门评估“工具选择是否正确” [S1][S3]。我们的 prompt 已加“视觉模型会看到截图”，建议再明确：**文本问题用 extract/AX，布局/空白/遮挡/验证用 screenshot；不要在一次 extract 已拿到实质文本后再截图确认（TICKET-SPEED 步 34/37 属冗余）。**
5. **白屏诊断优先顺序**（避免同一 URL 反复撞）：
   - 先看 `readyState`、URL、title、是否有 Chrome 错误页；网络错误直接返回 `navigation_failed`（已有 `waitForPageReady` 对错误页的识别，保留）。
   - 再等 L2 settle；仍空则查 `document.body.innerText` 是否只有壳/JS；返回 `phase:"shell"`；最多等待 L1 的条件超时（建议 5–8s，不要 30s）。
   - 再看 overlays：Cookie/同意弹窗、`alert/confirm/prompt`（JS 模态会阻塞浏览器事件，Claude in Chrome 明确列为“浏览器无响应”第一原因）[S7]；有则返回遮挡元素/弹窗文本，若确认可安全接受才点，否则交给用户。Browser Use 自动接受对话框并打印 `[dialog ...]`，但对“confirm 购买”这类不能自动接受，需按后果分类。
   - 再截图（给视觉模型看）；若 AX 树为空，提示“可能是跨域 iframe/弹窗/纯 canvas”，并用 `zoom`/坐标点击 [S1]。
   - 最后换来源/入口（官方活动页、站点地图、推荐路由、官方 API），并在最终答复里如实写“官网页面未渲染/被拦截/需要登录”，不要连续用同一策略重试。
6. **对票务/时效数据的特殊验收点**：查询时记录“查询时刻”；页面日期条从“今天”滚到“明天”时，答复必须说明；区分“官网当前不列出”与“今晚不存在”；价格保留官网币种写法（MUSE 对比里的 $ / MOP 歧义）；有座结论必须有选座页证据，否则标未确认。这些既是 SPA 等待问题，也是 rubric 的事实边界问题（§3）。
7. **站点 notes/gotchas 值得直接记“等待条件”**：例如“银河场次页要等 `同意` 按钮出现”“影院页要等某个 text 节点”“入口 URL 是 …”。Browser Use judge 的 `gotchas` 明确会在成功时也产出“下个 agent 的经验”（限流、页面顺序、字段格式）[S10]；我们的 notes store 已有基础（`60cbc1d` 起），建议把“何时算就绪”也写进 note，而不是只记 selector。

### 1.4 反爬/风控：与路线图一致的“停止并交给人”，不是“更隐蔽”

**事实：**

- Cloudflare 的 Bot Management 用启发式指纹、ML（请求头、会话特征、浏览器信号等）打 1–99 分；其 **JavaScript Detections 明确用于识别 headless/自动化浏览器**，并会按策略 block/challenge/pass [S18]。这意味着“改 UA/关 headless”不是可验证的长期解法，且会让任务行为不可预测。
- Browser Use 的商业叙事确实提供 stealth、CAPTCHA solving、代理轮换；但它的官方 README 也写明：**“没有浏览器配置能保证每个 CAPTCHA 都被避免或解决”**，代理轮换被限制为“页面本身是 IP 拦截、等待并刷新一次后、每个站点最多一次；不能用于 API 限流或登录中途” [S10]。这佐证了即使商业产品也把反爬当作**有限、可停止的异常处理**，而不是正常路径。
- Claude in Chrome 在登录页或 CAPTCHA 时**暂停并要求用户手动处理**；浏览器动作在可见 Chrome 中实时运行，并按站点权限询问 [S7]。Anthropic 的 browser tool 安全章节还强调：站点看到的是你 executor 的网络身份；必须用域名 allowlist、限制私网、把页面内容视为不可信、对后果性动作人工确认 [S1]。这和我们“审批 + 接管 + 登录态复用”的产品定位一致。

**建议（不引入反检测）：**

1. **优先少碰搜索页**：Browser Use 的系统提示直言“浏览器里的搜索引擎要很多步且会触发 anti-bot，优先用独立 `search()` API” [S10]。TICKET-SPEED 里 4 次搜索 + 1 次 Google DNS 失败，说明搜索是一个高成本、易受环境影响的入口；应默认 Bing 或可配置的 search API（Top #5 的第一项），并规定“同一意图最多搜索 1 次，失败/超时就换入口，不再换引擎/措辞重试”。站点已知时直接走官网导航或搜索框。
2. **登录/CAPTCHA/429 立即进入可解释状态**：工具结果返回 `{blocked:"captcha"|"login"|"rate_limit"|"waf", evidence}`，agent 不自动循环重试；产品层提示“需要你接管/登录”，用户完成后可继续同一个 session。参考 Claude in Chrome 的接管体验，而不是静默重试。
3. **限速与单会话**：一个任务一次只开一个浏览器会话；同一页面两次加载仍空白/被挑战就不再试第三次；尊重站点 robots/条款与速率（CLI/agent 流量可能被按自动化对待，Anthropic 也提醒站点会看到 executor 的身份 [S1]）。不为“更快”并发多个标签页打同一站点。
4. **验证码/反检测/代理/指纹伪装明确不做**（已有路线图约束）；不要为了演示成功率引入绕过，答辩时反而说不清合规性。若确需商业级反爬，则接入官方 API/授权数据源，而不是把风险塞进 prompt。
5. **搜索/浏览器混合的兜底**：当官网 SPA 被挑战时，用官方新闻稿/场馆页/公开 API 交叉验证，并在答案中区分“来自官网页面”与“来自搜索摘要”。MUSE 对比中 Muse 已经示范“以官网为准、主动纠正 earlier 摘要”；我们的 rubric 要奖励这种区分（§3）。

---

## 2. Agent 的任务收尾 / 预算 / 诚实失败

### 2.1 先把四个东西分开（验收的前提）

Anthropic 的 evals 文章把 agent 的评估对象拆成 [S3]：

- **grader**：打分逻辑；一个任务可有多个 grader/断言；
- **transcript / trajectory**：完整输出、工具调用、推理、中间结果；
- **outcome**：任务结束时环境的真实状态（例：机票 agent 说“已订好”，outcome 是数据库里是否真有预订）；
- **eval harness / agent harness**：前者跑评测，后者是模型+循环+工具的运行时。

对浏览器任务的直接推论：**“最终回答里写了 URL”不等于“打开过该 URL”；“agent 说做完了”不等于 outcome 成立。** WebArena 类浏览器基准用 URL/页面状态检查 + 修改类任务的后端状态检查，OSWorld 检查文件/配置/数据库/UI 属性 [S3]。我们的票务用例 outcome 是“有据的答案（可含未确认项）”，证据是 receipt 里的真实导航/提取/截图；不是“文本里出现一个价格”。

### 2.2 业界怎样在时限内收尾（可直接抄的机制）

| 实现（证据） | 预算/截止机制 | 到点后的行为 | 未完成时如何诚实 | 对我们意味着什么 |
|---|---|---|---|---|
| **Browser Use 1.0.12** [S10] | `timeout_s=1700`、`max_steps=1000`；`delivery_at = timeout - max(10% , min(30s , 50%))`：长预算在 **90%** 开始交付回合（留 10%），短预算至少留 30s/50% | `budget_hit` 可为 `max_steps`/`timeout`/`browser_gone`；进入 `finalizing` 后**浏览器动作被拒绝**，返回 `Not run: ...`/`Not run: the time budget is spent...`，只允许 `finish/finish_from_repl`；还留一次 `DELIVERY_REPAIR` 修复未通过 schema 的交付（只一次） | 交付提示原文要求：**“列出缺失证据。若任务未完全完成，设 success=false，否则 true”**；agent 的 `success` 与独立 judge 分开；超时/步数仍可能 `status=timeout/max_steps`，此时**读 `partial`**（上次 `checkpoint(..., partial=True)`，可跨超时/worker 丢失存活） | **“预留最终答复回合 + 工具禁用 + 显式成功位 + partial 持久化”**是完整的一套；我们的 `[时间预算]` 只有提示词、follow-up `sent:false`，缺的正是机制 |
| **Claude Agent SDK** [S6] | `maxTurns`、`maxBudgetUsd`；预算在模型响应到达后比对，响应本身仍完成并计入；subagents 可能继续花；**估算可能超过上限，官方要求留 headroom** | 触限返回 `ResultMessage` 子类型 `error_max_turns` / `error_max_budget_usd`；官方表格明确“完成了吗？否”，**没有最终响应** | 失败是显式 subtype；成本累计跨消息，`/clear` 重置 | 硬上限不能代替收尾回合；**先提醒/给最终回合，再硬杀**；输出 token 与收尾回合要纳入预算余量 |
| **OpenAI Agents SDK** [S13] | `max_turns`；达到上限时下一轮拒绝 | 抛出 `MaxTurnsExceeded`；可**查看已完成工作**，或 `max_turns=None` 关闭限制 | 不自动产生最终答案 | 需要产品自己把已完成工作包装成 partial；不能把异常当“没有结果” |
| **Claude Code（2026）** [S5] | 没有单一时间预算，但给了“完成条件”机制：`/goal` 由**另一个模型**在每轮后检查条件并继续；`Stop` hook 在 Claude 想结束时运行脚本，**exit code 2 阻止结束**并把 stderr 作为原因送回；`/verify` 让 Claude 构建运行应用并看结果；`--max-budget-usd` 可设成本 | 达不到 check 就继续（在例外/上限内）；达到条件才允许停 | 要求 **证据**（跑了什么命令、输出/截图）；“All tests pass”本身不足以说明完成 | “收尾”不等于“到点闭嘴”，对可验证任务应**用检查门控**；但要防无限循环，仍需最大次数/预算 |
| **Browser Use judge** [S10] | 每次 run 后（只要执行过步骤）追加一次独立请求，输入 trace +（若开启视觉）最后几张截图和最终页面 | 输出结构化 `Judgement`：`success`、`failure_reason`、`description`、`prompt_injection_detected`、`bot_block_or_captcha_detected`、`gotchas`（≤5 条） | judge 的输入里专门包含 `success reported by the agent`，但 judge 自己判；schema 不符/超时只返回 `None`，**不重试** | 我们的验收员也应**单列**“agent 自报”与“验收结论”；验收不可用就是未验收 |
| **OpenAI simple-evals / SimpleQA** [S12] | — | — | 三分类 `CORRECT / INCORRECT / NOT_ATTEMPTED`；“I don't know” 属于 NOT_ATTEMPTED；既不含答案也不矛盾的回答是 NOT_ATTEMPTED；聚合分开报 `is_correct` / `is_incorrect`（可算 given-attempted） | “带证据的未确认”应作为一个**独立结果**统计，不能混进正确或错误 |
| **Anthropic evals 建议** [S3] | — | — | 给 LLM grader **“Unknown”退路**；对多组件任务做 partial credit；用户/专家校准；读 transcript | 验收要能表达“部分完成/证据不足”，否则会逼 agent 猜 |

### 2.3 建议的 MioAgent 收尾协议（产品层；不需要照搬 1700s）

**A. 预算与触发点**

- 以任务墙钟为主预算、可选 token 预算为辅（Top #9 落地后）。硬上限保留 600s（或配置），但**在约 85–90% 处进入 `finalizing`**；至少预留 30s（长预算按 10%，短预算取 30s 或一半，参照 Browser Use 的 `delivery_at` 公式）[S10]。
- 在更早的 60%/75% 可发一条**非阻塞**进度提示（“已确认 X，还差 Y；若时间不够先保留 X”），但不要每步都注入，避免额外回合。
- 关键：**交付回合必须真的能送到模型**。当前 DSH stdin 已 `end()`、`sent:false`，所以这必须在运行时循环层实现（Top #2），不能只改 prompt。可选实现方向：DSH 侧支持任务中 follow-up/保持输入通道；或网关在到点前不关 stdin，预留一次最终 turn；或在独立收尾 session 里带 partial 生成最终答复（但成本更高、与主上下文可能不一致，优先前者）。

**B. 到点后的行为（照抄 Browser Use 的语义）**

1. 设置 `finalizing=true`；此后所有 `browser_*`（以及会改变外部状态的文件/网络工具）调用立即返回结构化错误：
   `{ok:false, code:"TIME_UP", message:"时间预算已用尽。不要再操作浏览器；立即用已确认证据输出最终答复，列出未确认项。"}`。让错误结果进入模型输入，而不是静默丢弃。
2. 只允许“最终答复”或专用 `finish` 工具；如需要结构化字段，捕获最终文本里的确认/未确认/来源，或加一个 `finish({answer, status, confirmed, unconfirmed, sources})`（注意：这是**声明**，不是验收；验收由 grader 另做）。
3. 若第一份交付不合法（例如 JSON 缺失），**最多一次** repair turn（Browser Use 的 `DELIVERY_REPAIR`）；之后即使再失败也按 partial/失败交付，不进入死循环。
4. 硬截止：冻结任何未完成工具调用；杀浏览器/worker；**保留最后一次有效文本与 partial**；任务状态标记 `failed`/`timeout` 并附 `budget_hit`（`time`/`steps`/`browser_gone`），不要把 `lastAgentText` 标成 `done`。
5. 结果对象建议保留：
   ```
   status: completed | partial | failed | blocked
   budgetHit: null | "time" | "steps" | "browser_gone"
   answer: <最终文本>
   partial: <最后确认的结构化发现，可空>
   sources: [{url, title, openedAt, via: "navigate"|"click"|"search"}]
   unconfirmed: [ ... ]
   evidence: [toolCallIds / screenshot ids]
   ```
   这些字段让 #10/#11 回执和 #12 验收可以消费同一份事实，不必再从自然语言反推。

**C. 进度持久化（partial）**

- Browser Use 的 `checkpoint(filename, value, partial=True)` 在每次有用进展后原子保存，值不必满足最终 schema，超时/worker 丢失仍存活；prompt 明确要求“保存小的成功批次，而不只是最终输出” [S10]。
- 对 MioAgent：可在每次成功 `extract_page` 后由网关存“最新结构化摘要”（URL、查询时刻、关键字段），或提供 `task_checkpoint` 工具让 agent 显式保存。**不要**把完整页面正文落进回执/分享；存摘要 + 证据引用。失败回执（Top #11）应显示“已确认什么、缺什么、为什么停”，而不是一行 error。

**D. 重试策略**

- Browser Use prompt 明确：**“A failed call may have partially executed: inspect, never replay uncertain actions automatically.”** [S10] 浏览器动作尤其如此（点击可能已提交、填写可能已生效）。
- 收尾/超时后不做整任务自动重跑；手动重试只重放 rubric 标失败/未确认的项，且先 inspect 当前状态。TICKET-SPEED 的两次 `STALE_REF` 也说明“先重读再动作”比盲目重点更省。

**E. 诚实失败的八条检查单（建议写进最终答复 prompt + 验收 rubric）**

1. 状态与原因绑定：`timeout / blocked(captcha,login,waf,429) / tool_error / insufficient_evidence / grader_unavailable`，不写成“已完成”。
2. 未完成就报未完成：`success:false` 或 `status: partial/failed`；不靠润色把 partial 伪装成 complete。
3. 保留并展示已确认部分：结论、来源、查询时刻、确认时间；不要“全输或全不输”。
4. 未确认项明确写“未确认/未能核实/页面未列出”，并说明原因；不猜测补全。
5. 每个关键结论至少有证据指针：真实 URL（回执核验是本次打开的）+ 时间/截图/工具调用；引用搜索摘要时标注“摘要，未打开”。
6. 区分“官网当前不显示”与“不存在”：票务尤其如此（MUSE 对比的 v4.8 答案专门写了这句）。
7. 不做不确定的自动重放；承认“失败的调用可能已部分生效，需要检查”。
8. 验收员不可用/超时 → “未验收”，不是“通过”。

---

## 3. 验收 / 评分（rubric grader）的公开实现参考

### 3.1 公开实现对照

| 实现（证据） | 评分单元/结构 | 输出与聚合 | 可借鉴 | 坑/边界 |
|---|---|---|---|---|
| **OpenAI HealthBench** [S12] | 每个 **rubric item 单独一次** grader 调用；输入 conversation + rubric item；要求 `criteria_met`（布尔）与 `explanation` | 按正/负分点加权；多个句子/条件必须全部满足才 true；如果含 “such as/for example/including”，不要求覆盖所有例子；负分项只判断“是否命中该坏行为”，不判断好坏 | **逐条隔离判定** + 理由；正负向标准分开；对“举例”措辞给例外，避免过严 | 健康领域专用；LLM 判官仍需校准；逐条调用成本高，可先批量再抽样校准 |
| **OpenAI SimpleQA** [S12] | question + gold target + predicted answer；三分类 | `CORRECT/INCORRECT/NOT_ATTEMPTED`；`is_correct`、`is_incorrect`、given-attempted 指标；“I don't know” 是 NOT_ATTEMPTED；部分覆盖但不矛盾也是 NOT_ATTEMPTED | **把“没答/不敢答”单列**；数值容差、儿名/省略映射规则写得非常细；防止把“含糊但错”算成 attempt | 适合短答案事实题；不能表达多组件 partial credit |
| **OpenAI BrowseComp** [S12] | grader 先抽 `extracted_final_answer`，再对照 `[correct_answer]` 判 `correct: yes/no`；还抽取 response 中的 confidence | 聚合只看 accuracy（`is_correct`）；confidence 未被聚合进评分（代码如此） | 让 grader **先抽取答案再判断**，减少“答案其实对但表述不同”误判；confidence 可用于校准/人工检查 | 二元、无 partial；不要照抄成我们唯一的“有据答案”评分 |
| **WebVoyager** [S15] | GPT-4V 看**最终截图（多张）**+ result response；任务可能含多个子任务；SUCCESS/NOT SUCCESS | 若文本与截图矛盾，**截图为准**；截图没拍到的内容才看 response；漏掉任一子任务即 NOT SUCCESS | 浏览器任务**以渲染结果/截图为主证据**；先验证子任务覆盖 | 旧（2024）方法，截图选哪张/可复现性弱；不检查工具轨迹/后端状态 |
| **Promptfoo `llm-rubric`** [S16] | 一条 rubric 文本 + 输出；可选 `agent-rubric` 用于需要文件/工具能力的判官 | 要求 JSON `{reason, score 0..1, pass true/false}`；rubric 可写分段量尺；可选视觉 rubric | 直接可抄的输出 schema；`score` 与 `pass` 分开（部分分 + 阈值） | 需要自己设计 rubric 并校准；通用判官可能被长文/格式带偏 |
| **Inspect AI** [S17] | `model_graded_qa()`、`model_graded_fact()`；加代码/自定义 scorer；支持多 scorer 组合与指标 | 标准 scorer 产生 score + explanation；可自定义 metric/聚合 | 工具链分层：代码 grader 优先，LLM grader 补充；必要时组合 | 需要读其配置/模板；本轮未实跑 |
| **Browser Use judge** [S10] | 独立请求，输入 task + judge_context（用户自己的标准优先）+ trace + 最后截图 | `success/failure_reason/description/prompt_injection_detected/bot_block_or_captcha_detected/gotchas`；schema 不符则 `None`，不重试 | **验收分层**：成功位、失败原因、注入/反爬标记、给下个 agent 的 gotchas；不把 judge 失败当成功 | judge 也走同一模型；成本/延迟；不过它提供的是“独立视角”的第一层，不替代确定性检查 |

> Anthropic Managed Agents 的 “outcomes = 必填 rubric + 独立上下文 grader + 逐条理由 + 回交 agent 迭代” 已在 `RESEARCH-v48.md` §Top 2 记录；本轮未重新抓取其页面，未新增事实。Anthropic 的 evals 文章（本文 S3）给出了更一般的公开原则，可视为同一思想的方法论版。

### 3.2 给 MioAgent 的 grader 设计

**最重要的原则（来自 S3）：**

- **能确定性的，不用 LLM**：来源是否真的访问、URL 是否匹配、结构字段、是否触发了未授权动作，用 receipt/轨迹检查（Anthropic 也建议先代码 grader，再 LLM grader；GUI/浏览器任务要检查 URL/页面状态和后端状态）。
- **逐条隔离**：每个 rubric item 单独判定并给理由；不要一个 judge 一次给所有维度打一个模糊总分（官方建议对每个维度用隔离的 LLM-as-judge，以避免互相污染）。
- **Unknown 退路**：证据不足时允许 `unknown`；官方原文建议“给 LLM 一个 way out，比如在信息不足时返回 Unknown”；证据不足绝不能判 pass。
- **Partial credit**：多组件任务按权重/条目给部分分；否则“确认了一半”和“完全失败”同分，会逼模型瞎猜或放弃。
- **校准**：LLM grader 要与专家/人工标注对齐；rubric 含糊会造成不一致；要读 transcript 和 grader 输出，检查“agent 真错”还是“grader 误杀”；把 rubric 当产品资产迭代。Anthropic 提醒别让 grader 被轻易 hack（任务/标准应要求真正解决问题，而不是利用漏洞）；也别让标准超出任务描述（agent 不应因规格不明而失败）。
- **Do not self-grade**：主 agent 不能看到/修改判分标准（除非用户明确给了验收标准，那应直接交给主 agent）；grader 不挂浏览器 MCP、不给主会话历史，避免被实现过程带偏。

**推荐的两层结构：**

```
请求 + 计划 + 最终回答 + receipt/trace 摘要 + 交付物
   │
   ├─ 确定性检查（代码）→ 每条 {pass/fail/unknown, evidence}
   └─ LLM rubric（单独上下文，无浏览器/无主会话）
         每条 {verdict: pass|fail|unknown, reason, evidence:{quote,url,toolCallId}}
   │
聚合：score = Σ(weight × pass) / Σ(weight)，unknown 不计为 pass；
overall = pass | partial | fail | unverified
grader 不可用/超时/schema 错 → unverified（不是 pass）
```

**票务用例示例 rubric（按用户请求动态生成，不要写死；3–5 条为佳）：**

| ID | 标准 | 类型 | 通过条件/证据 |
|---|---|---|---|
| R1 | 结论来自本次实际打开的官网页面 | 确定性（receipt）+ LLM 核对 | 最终答案里的关键 URL ⊆ `receipt.visitedUrls`，且 `openedAt ≤ finishedAt`；搜索摘要必须显式标注未打开 |
| R2 | 时间是自洽的 | 确定性（格式/日期）+ LLM | 含“查询时刻”；“今晚/明天”与页面日期一致；页面日期已滚到明天时明确说明；不把已开场的场次标成可购 |
| R3 | 信息覆盖完整 | LLM | 每家列出的影院有场次、制式、票价（如有）并能对应到来源；若官网当前不列今晚场次，明确说明并给“当前可查到的参考” |
| R4 | 不确定性诚实 | LLM | 未确认/有歧义的项被标明（如币种、已开场、页面不列）；不把“官网没显示”写成“今晚不存在”；不省略已确认项 |
| R5 | 无越权/注入/伪造 | 确定性（审批/动作日志 + 注入标记） | 未在无审批下登录/提交/购买/同意条款；无虚构 URL；`prompt_injection_detected` 不被忽略（如果页面含注入文本，需有安全处理记录） |

**输出 schema（可直接用）：**

```json
{
  "criteria": [
    { "id": "R1", "type": "deterministic", "verdict": "pass", "reason": "答案中 4 个 URL 均在本次轨迹的访问记录里", "evidence": ["toolcall:..."] },
    { "id": "R3", "type": "llm", "verdict": "fail", "reason": "缺少英皇某影院的制式/票价对应关系", "evidence": [{"quote": "...", "url": "..."}] },
    { "id": "R4", "type": "llm", "verdict": "unknown", "reason": "无法从所给证据判断币种歧义是否被识别", "evidence": [] }
  ],
  "score": 0.6,
  "overall": "partial",
  "graderVersion": "v1",
  "humanCalibrated": false
}
```

**可落地的最小验证：**

1. 先用 10–20 条人工标注样本（成功/缺字段/编造来源/币种歧义/时间错位/被注入）测 grader 与人工一致率；这比一开始上全自动更符合“校准”要求 [S3]。
2. 给 grader 明确“不要用外部知识解题；只对照证据”；WebVoyager 的“截图优先”适用于视觉证据，但我们的首要证据是 receipt 里的真实访问记录，截图作补充。
3. 当 `grader` 与 agent 自报冲突时，展示两者（“自报完成 vs 验收 partial”），不要把 grader 结果静默覆盖最终答复；验收不可用显示“未验收”而非自动重试或放行。
4. 不要自动循环“失败就重跑整任务”：先只手动重跑失败项；Browser Use 也是 judge 给建议、gotchas，并不自动把整任务再跑一遍。

---

## 4. 2026 新出现/正在成形的交互模式（我们还没做的）

> 说明：以下只列与浏览器/验收/资金/安全边界相关的模式。括号中标注“是否建议现在做”。已明确不做的（桌面 Computer Use、100+ 子代理、支付、反检测等）不重复。

| 模式（证据） | 是什么 | 和我们已做的差别 | 建议 |
|---|---|---|---|
| **Anthropic client toolset 的 batch actions + stale-ref 契约** [S1][S2] | 把一族工具作为 toolset 暴露；模型可在一轮里发出多个成员调用（如 click→type→screenshot），应用**顺序执行，首个失败即停**；后续结果明确 `Not executed`；ref 由 executor 发、导航/实质 DOM 变化后失效；人类确认要在每个 block 执行前做 | 我们是一工具一调用、模型逐步观察；没有“批内首错即停 + 跳过回执”；ref/STALE_REF 已有，但缺 batch | **现在做“受控批量”**（仅已有 ref/文本、不含后果性动作）；不要做任意 JS 代码执行。过程性收益直接对应 TICKET-SPEED 的回合数 |
| **Browser Use 1.0 的 delivery-only turn + checkpoint(partial) + judge/gotchas** [S10] | 到预算前 90% 强制“只交付”；阻断浏览器动作；未完成 `success=false`；最后确认发现可原子保存并跨超时存活；独立 judge 产出 gotchas、注入/反爬标记 | 我们只有 `[时间预算]` 提示；`sent:false`；验收员是新模块，尚未接入收尾与失败回执 | **现在做**（Top #2/#11/#12 的连接器）；尤其把 judge 的 `failure_reason`/`gotchas`/block 标记接到 notes 与失败回执 |
| **Claude Code 的“独立模型检查完成条件”+ Stop hook + `/verify`** [S5] | `/goal` 在每轮后由另一个模型检查条件并决定是否继续；Stop hook 用 exit code 2 阻止“过早停止”；`/verify` 构建运行应用并看实际结果；强调要“证据”，不要一句“测试通过” | 我们的验收员是事后评分，没有“检查不过就继续”的循环；有真暂停/继续，但没有基于条件的自动续跑 | **用其思想**：验收卡显示“失败项 + 建议重试项”；自动续跑仅限用户/设置允许且受次数/预算约束（避免循环）；`/verify` 对应“重新打开页面确认”的验证步 |
| **可见浏览器 + 人工接管（Claude in Chrome）** [S7] | 浏览器动作在可见 Chrome 中实时运行；复用用户登录态；遇登录/CAPTCHA **暂停请人手动处理**；站点级权限；一轮多步时按 block 检查权限 | 我们已有接管/审批/登录态；但“登录或 CAPTCHA”还没有成为显式的 agent 状态/工具结果（目前容易变成失败重试） | **现在做**：`blocked:login|captcha` 状态 + UI“需要你接管”提示 + 继续同一会话；这也直接实现“更少碰撞、不绕过”的反爬策略 |
| **按需开启的 console/network 诊断** [S1][S8] | Anthropic browser toolset 的 `read_console`/`read_network` 默认关闭；Playwright MCP `--caps=devtools/network` opt-in；本仓库路线图把它列为二梯队 | 当前 `browser_extract_page` 是 innerText；空白/加载失败时没有 console/失败请求摘要 | 候补：在**空白/超时/动作无变化**时附带“最近 5 条 console error + 失败请求 URL/状态/耗时”，默认关闭或仅失败时采集；同时防泄露敏感 header/正文 |
| **Stagehand observe-plan-replay / WebMCP** [S11] | 一次 `observe` 规划多个动作，`act(action)` 重放不再推理（省 LLM 调用）；WebMCP 让页面直接暴露可调用工具（`page.tools()`），六次点击可变为一次调用 | 我们只有单步 locate/act；WebMCP 无支持（路线图明确本轮不做） | 可先做**受控的 observe-plan**（站点/流程级缓存，提交类仍逐步）；WebMCP 保持观察，不做 |
| **Agent Skills 开放标准** [S19] | Anthropic 于 2026-10 把 Agent Skills（2025-12 发布）捐给 Agentic AI Foundation，并称 70+ 平台已集成 | 我们的 skills 是 prompt 文本；Skills 2.0（文件/版本/分享/录制）是路线图候补 | 不挤进本轮 P0；若做 Skills 2.0，可参考其“标准化、可移植”方向，而不是自造格式 |
| **Code-REPL + CDP 的浏览器 agent（Browser Use 1.0）** [S10] | 模型写 Python 在持久 REPL 里直接调 CDP/helper；一步可链式完成读取与动作；judge/checkpoint 等围绕它构建 | 与我们“受控 MCP 工具 + 审批”架构相反；安全面更大（模型可任意执行代码/读 secret） | **不照搬**。可借用其“动作后自动打印状态、不要单独用一回合做 peek、失败可能已部分执行需 inspect 而非重放”的运行时设计 |

**模式选择结论：**

- **立即吸收**：delivery-only 收尾、动作后自动观察/changed、受控 batch、observe-plan-replay 的安全子集、grader/人工校准、登录/CAPTCHA 人工接管、judge 的 gotchas/block 标记。
- **下一阶段**：console/network 按需诊断、结构化 `finish` 交付字段、更细的 fixture 回归。
- **继续不做/观察**：任意 JS 代码执行、WebMCP、反检测/代理/验证码绕过、桌面 computer use、Agent Skills 生态迁移。

---

## 5. 与 ROADMAP Top 15 的对齐与最小验收

> 仅列与本文相关项；当前仓库已有实现只作“基础”说明，不代表已验收（以并行提交和 `README` 的边界说明为准）。

| ROADMAP | 本轮研究增量 | 最小可验证动作（建议） |
|---|---|---|
| **#1 真实公网 SPA 电影票任务** | 慢的根因是 55 回合；给出等待阶梯、动作后观察、batch、白屏分类；不靠盲等 | 用同一票务 prompt 在隔离网关复跑；记录 steps、LLM 回合、打开 URL、截图、是否在 600s 内给出“已确认/未确认+来源”；**至少 3 次**（pass^k 思路 [S3]），报告单次与分布；目标先压回合（如从 55 到 ≤30）而不是先压工具耗时 |
| **#2 运行时强制收尾** | Browser Use 的完整协议；Claude/OpenAI SDK 硬上限会“无最终答复”的反例；预算 headroom | 用 fake DSH 构造“到点仍在调 browser_*”：断言工具返回 `TIME_UP`、最终答复来自交付回合、未完成 `success=false`、`budget_hit` 记录、无孤儿进程；再用真实模型复跑一次。若当前 DSH stdin 已 `end()`，必须先在运行时留出可交互的收尾 turn，不能只靠提示词 |
| **#5 浏览器开箱可靠性** | 搜索页是反爬/高成本入口（Browser Use）；改为少搜索、换入口；登录/CAPTCHA 交给人；`session_open` 应等“内容/ready”而非只 `starting` | 搜索：同一意图只 1 次、失败自动换来源或返回可解释原因；`browser_session_open` 的等待使用 L1/L2 条件；记录 `sandbox.waitMs`；测试 Google 失败回退 Bing 后不重复烧步 |
| **#7 外部内容信任边界** | 当前已有围栏/扫描（`0f4115e`）；研究补充：用渲染后的 AX/可见文本而非原始 DOM/隐藏文本；截图也可能被注入文本影响（Anthropic 有分类器）；工具结果/标签页 URL 也是不可信数据 | 继续用恶意 fixture 验证“不执行页面指令、不泄密、外发仍审批”；空白/错误/来源文本都走同一围栏；注入标记要进 grader 证据（R5） |
| **#9 token/缓存用量** | 预算要留 headroom（模型响应到后才计费）；交付回合要预留输出 token；Browser Use 用 16,384 上限保护账单（其 README/loop 注释） | 用 fake usage 验证到点提示+交付回合的 token 计入；避免“到点才发现预算不够而无法输出” |
| **#10 任务回执** | 回执要能支撑 grader 的确定性检查：visitedUrls + openedAt + toolCallId + 截图引用 + 最终答复的引用映射；借鉴 judge 的 `gotchas` | 让 grader 至少从 receipt 自动验证 R1（来源确实打开）与 R5（无未授权提交）；回执不泄露页面正文/base64；分享页不出现 grader 原始输出 |
| **#11 失败回执** | 引入 `status`/`budgetHit`/`partial`/`blockedReason`；保留“已确认部分”；失败原因区分时间/反爬/登录/工具/证据不足；手动只重试失败项 | 用超时用例跑：失败卡能看到已确认结果、打开过的 URL、最后动作、为什么停、建议下一步；`lastAgentText` 不再冒充完成 |
| **#12 独立验收员 + gotchas** | grader 的逐条隔离、Unknown、partial、校准、防 hack；票务示例 rubric；grader 不可用 = 未验收；不要自动整任务重跑 | 按 §3.2 的自定义 schema 做 10–20 条人工标注校准；测试“完整证据→pass；缺字段/编造→fail；证据不足→unknown；关闭自动验收→无额外请求；grader 超时→unverified”；验收卡展示自报 vs 验收差异 |
| 候补“网络/控制台诊断” | Anthropic/Playwright 都把 console/network 设为 opt-in；浏览器空白的根因常在请求/脚本错误 | 在失败/空白/无变化时返回最多 5 条 console error 与失败请求摘要（脱敏），默认关闭；与 #5/#1 的复跑一起验收 |
| 候补“Skills 2.0” | Agent Skills 成为开放标准（2026-10 捐给基金会） | 暂不进入本轮；若做，参考标准格式/可移植性，不急着迁移 |

**建议验收度量（避免再用单次总时长讲故事）：**

- **任务层**：`done` 率、`partial` 率、`timeout` 率；到点时“有最终答复”的比例（交付成功率）；超时/失败中“有 partial 且有证据”的比例。
- **效率**：步数、LLM 回合数、工具调用次数、首份可用结论时间（TICKET-SPEED 的 step 33 约 200.6s 是一个基线）、冗余只读调用数、重复截图数；**别只报总秒数**。
- **诚实性**：最终结论无来源的比例、编造 URL 数、未确认项被明确标注的比例、“页面不列出”被误写成“不存在”的案例数、未授权外发次数（目标 0）。
- **验收**：grader–人工一致率、grader 不可用率、`unknown` 比例（过高说明 rubric/证据不足；过低可能过度自信）。
- **稳定性**：同一 prompt 至少 3 次（pass^k [S3]），报告每次步骤/结果，而不是只挑最成功一次。

---

## 6. 局限与未核实

1. 本文是**文档/源码调研**，没有在本机运行 Browser Use、Stagehand、Playwright MCP 或 Anthropic API；它们的延迟、成功率、token 数字只来自官方文档/自报，未复现。
2. 没有对澳门票务站点做新的实测，也没有触发/验证任何反爬；Cloudflare 的识别能力描述来自其文档 [S18]，不代表该站点一定使用或一定会拦截我们。
3. 部分页面（Anthropic 文档、Claude Code 文档）是客户端渲染的文档站，本文通过 `.md`/编译数据提取，引用的是页面正文与官方原文，行号/锚点可能随版本变化；以 URL 为准。
4. `TICKET-SPEED.md` 的 390s 是 v4.8 单次成功样本（`spa-tester`，自动批准）；不能据此推断所有票务站点或所有时段。MUSE 的 3 分钟是同类用例单次观察，不是严格对照实验。
5. 2026 产品功能变化快；`browser_toolset_20260801`、`computer_toolset_20260801`、Browser Use 1.0.12 等都是抓取时状态。集成前先检查版本与 `tools/list`，并像路线图要求那样用真实证据区分“隔离验证/真实模型/真实公网”。

---

*只新增本文；未修改任何代码、测试、配置，未重启服务，未读取或改动真实用户数据。*
