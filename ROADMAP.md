# MioAgent 可执行产品路线图（v51-roadmap）

> 基线：文档最后同步于 `dc67ae0`；写作期间代码 HEAD 已到 `7529fa4`（2026-12-18），工作树另有并行未提交 WIP（见下）。本文只写文档，未改任何代码、配置或测试。
>
> 已读来源：`FEATURE-RESEARCH.md`、`MUSE-RESEARCH.md`、`VISION-RESEARCH.md`、`DESIGN-AUDIT-v35.md`、`DESIGN-SCORE.md`、`CODE-AUDIT.md`、`INNOVATION-v47.md`、`RESEARCH-v48.md`、`V46-VERIFY.md`、`V47-UI-SMOKE.md`、`V49-VERIFY.md`、`TICKET-POSTMORTEM.md`、`MUSE-TICKET-COMPARISON.md`、`README.md`、`CONTRACTS.md`、`AGENT-FLOW.md`；`CODE-AUDIT-2.md` 不存在（按“若存在”跳过）。另核对了当前代码、`tests/run-all.mjs` 与 `tests/v50-ref-test.mjs`。
>
> **并行 WIP 注记**（写作时核对，未提交）：`web/js/components/context-lens.js` 与 `web/css/v51-context.css` 正在做上下文透视，尚未接入 app/index；已提交的 `receipt-card.js` 尚未导入聊天流，`connectors/doctor.js` 尚无路由/UI，`rateMessage` 仍走 localStorage。相关 Top 项按“半成品（并行 WIP，待验收）”标注，合并后请以最新 HEAD 重新核对。
>
> 口径：工作量 **S ≤ 1 人日；M 2–4 人日；L ≥ 5 人日**（按本仓库单人代理估算；研究文档个别 3–5 人日项标为 M–L）。优先级 **P0 下一版必须 / P1 下下版 / P2 有余力**。
>
> 证据原则：只有真实网关或真实 Chromium 实测才写“已验证”；fake DSH / 隔离网关只算“隔离验证”；文档快照可能滞后于代码，开工前请以 `git log`、函数名和 `grep` 复核。

---

## 1. 当前能力快照

- **真实隔离浏览器与实时镜像**：`local-chrome`（当前默认，可访问公网）/ `docker` / `local-fallback` 三模式；每会话独立 Chrome 进程、Profile、Xvfb、CDP 端口；真实 JPEG 帧、实时接管、多标签（CDP target）、鼠标/键盘/中文输入。
- **DSH 通用 Agent 内核**：`dsh-standalone` headless 循环，模型 `deepseek-v4.1-flash`（100 万上下文、支持图片）；MCP 工具现为 **15 个**（13 个 `browser_*`，含 `browser_locate` / `browser_find`，+ `knowledge_search` / `knowledge_read`）；`browser_screenshot` 以 MCP image block 回传真实截图。
- **任务中控制与人机协作**：真暂停/继续（`SIGSTOP`/`SIGCONT`，暂停时冻结超时计时）、取消、任务中澄清提问卡、`todo_write` 计划卡、Plan Mode 草稿的**后端 + 审核卡**（缺发送入口）、计划批准/拒绝一次性状态机（重复操作 409）。
- **语义/视觉双通道定位**：`browser_locate`（text/role/label/placeholder/name/href/selector/rect）、`browser_find`、`browser_click` / `browser_fill` 的 `by` + `nth`、`by:"point"` 坐标点击；页面 `revision` / `ref`、`STALE_REF` / `STALE_REVISION` 保护、增量 locate 已落（`dc67ae0` 起）。
- **个人资料闭环**：上传（上传签名嗅探图片）、媒体库、交付物条（真实工作区文件）；`knowledge` 跨会话索引 + 公开/内部检索路由 + MCP 工具 + prompt `[相关资料]` 注入 + 媒体库搜索 UI（“查看原文”）。
- **上下文与个性化**：记忆/自定义指令/技能/身份/目标/压缩检查点均有 store 与页面，`/compact` 手动压缩 + 阈值自动压缩；**identity/goals 目前尚未进入 prompt**，上下文透视（本次注入清单/开关）并行 WIP（未提交/未接线）。
- **审批与安全**：Sentinel L0/L1/L2、沙盒申请一次性审批、审批作用域 `once/task/site/always`、权限中心（总开关 + 添加站点 + 移除，`never` 优先）；**browser_click/fill 尚不走 Sentinel，审批指纹不含表单 payload**；网页外部内容尚无“不可信数据”围栏。
- **触发、连接器与通知**：已排定（每天/每周/一次，30 秒 tick，共享任务管线）、收件箱（WS `inbox.item` 实时刷新 + 未读角标）、连接器（HTTPS MCP + Bearer / OAuth client_credentials / 自定义 headers，列表脱敏）；OAuth 真机换取/刷新、排定真实到点触发未验证。
- **配额、计量与多用户**：每人每日任务配额（默认 50）、用量（任务/提示字符/工具调用/失败 5 个计数）、租户/用户隔离、可选账号密码、数据导出/导入、只读分享页；token/缓存用量与跨进程并发锁尚未做。
- **前端**：零构建 ES Module，无 `innerHTML`/`eval`；10 个页面 + 设置面板 + 浏览器辅助卡片（AI 文字为主、浏览器点开为全屏）；v40 已补手机端抽屉页面导航、统一 720 内容轴、对比度/对齐主修复；DESIGN-SCORE 52.5 是 17:42 旧快照，`v51-polish.css` 已提交（<12px 字号当前 grep 为 0，待 UI 复测/验收）。
- **验证基线**：`node tests/run-all.mjs` 现为 **10/10 文件通过**（合并 v42/v47/v48/v49/v50 共 353 断言，本次复跑通过）；V49-VERIFY **312/312**（72 新 + 240 回归）、V47-UI-SMOKE **64/64**、V46 **6 项通过 + 1 项部分通过**（另有 fake DSH E2E **26/26**）。单项：v48-locate **80/80**、v48-knowledge **13 checks**、v49-budget **31/31**、tests/v47-* **160/160**、v50-ref **45/45**。这些数字有包含关系，不要简单相加。

---

## 2. 已完成 / 已验证清单（v3.5 → v4.7）

> 说明：v3.0 及以前已有“隔离浏览器 + DSH + 多用户 + 三案例”基础，这里按 README 的 v3.5 起时间线列功能批次。每行末尾是“验证状态 / 遗留边界”。

### v3.5（功能清单闭环）

- **交付**：Markdown 渲染与来源 chip、消息操作、上传/语音、模型选择、记忆/技能/已排定/媒体库、连接器认证、子代理提示。
- **验证**：README §6.5 记录已实跑：models 6 项、default=`deepseek-v4.1-flash`；记忆/自定义指令/技能注入；附件上传并入库；分享页 HTML 转义 + CSP；排定 CRUD/`nextRunAt`；Bearer 连接器脱敏；新增 JS 全部 `node --check`。证据 `v35-qa-evidence.json`。
- **遗留**：非默认模型任务成功、OAuth 真机换取/刷新、排定真实到点触发、赞踩后端上报未验证（赞踩至今只写 localStorage）。

### v3.6（看懂图片 + 目标 + 计划可见）

- **交付**：图片附件经 DSH `read_image` 读取（非视觉模型 `MODEL_NO_VISION` 拦截）、上传按文件签名纠正后缀、目标 Goals、灵感 prompt 卡、`todo_write` 计划卡。
- **验证**：README §6.5 记录 models.vision、`MODEL_NO_VISION`、goals CRUD 已实跑；`VISION-RESEARCH.md` 的实验证明图片经 `read_image` 到模型的通路。
- **遗留**：Goals 进度编辑假保存（P2-8）v4.4 才修、交互待验证；Goals/Identity 未注入 prompt（见 Top 15 #3）。

### v3.7（后台闭环）

- **交付**：每日配额、用量统计、身份/人格、导出/导入、收件箱、交付物、审批作用域 + 权限中心。
- **验证**：各端点冒烟通过；后续 v4.4/V46 复核 `inbox.item` 实时（WS 7ms、DOM 12→13）、artifact strip 挂载渲染、权限中心添加站点通过。
- **遗留**：identity/goals 不进 prompt；usage 只有 5 个计数；收件箱/交付物最初接线断（审计 P1-2/P2-3）已在 v4.4 修复。

### v3.8（任务控制 / Plan Mode / 登录态 / 澄清卡）

- **交付**：暂停/继续/取消与澄清提问（task-control）、Plan Mode 草稿、站点登录态 profiles、澄清卡。
- **验证**：CODE-AUDIT 端到端抽查 ask/answer 通；v4.4 补真 `SIGSTOP`，V46 验证计划批准重复 409、隔离 E2E 26/26 覆盖 pause→resume→done 与 reject 后不可批准。
- **遗留/变更**：profiles 已整体删除（v4.4）；Plan Mode 草稿**仍无前端发送入口**；刷新后 plan/questions 恢复、goals 进度保存、once 排定崩溃窗口待验证；`cancelling` 控制通道补发已落但待验证。

### v4.2–v4.3（图片直显 / 上下文压缩 / 多标签 / 浏览器辅助卡片）

- **交付**：图片 Markdown 渲染 + CSP、`/compact` 手动压缩 + 50 任务或 10 万字自动检查点、CDP 多标签条、聊天流浏览器辅助卡片（520×191 紧凑态）。
- **验证**：V46 图片渲染 + CSP 通过（用不可解析域名，未真的下载公网图）；V47-UI-SMOKE 浏览器卡片通过；`tests/v47-*` 160/160 覆盖 pause/plan/inbox/artifacts/compaction/SPA 文案/截图 image block。
- **遗留**：真实公网图片实际显示、真实模型摘要质量、自动压缩与下一任务的先后时序未验证；`compaction.started` 前端无展示 case。

### v4.4–v4.5（真暂停 / 审计修复 / 权限中心）

- **交付**：任务真暂停/继续（SIGSTOP/SIGCONT）；CODE-AUDIT 19 项除 P2-16 全部修复或清理（计划状态机、inbox 实时、phase 白名单、artifact strip、once 占位、profiles 删除等）；v4.5 权限中心添加站点表单。
- **验证**：V46 **6 项通过 + 1 项部分通过**；暂停 API + 前端 + 真实子进程 `Rl→Tl→Sl` 通过（live finalText 因模型网络故障未取得，隔离 E2E 26/26 补证）；计划重复批准 409 通过；权限中心添加站点通过；审计修复见 CONTRACTS v4.4 表。
- **遗留**：`agent.phase:'cancelling'` 在 auto 模式收不到（后补发到控制通道，**补发后待验证**）；live 恢复后产出、计划/问题刷新恢复、Goals 交互、once 崩溃窗口待验证；P2-16 多 store 无并发锁未修；模型网络 DNS 故障导致部分 live 证据改用 fake DSH。

### v4.6（SPA 策略 + 截图回传）

- **交付**：prompt/MCP 同步 SPA 浏览策略（不 curl 分析 JS，改用页面内提取/点击/搜索/截图）；`browser_screenshot` 以 image block 返回视觉模型。
- **验证**：TICKET-POSTMORTEM 的 600s 任务中 **5/5 截图 image block 被模型看到并用于推理**（“原價 MOP 115”只来自截图）；SPA 策略在工具选择层生效（0 次 bash/curl）；旧运行时 `browser_click` 只有 CSS selector，17 次点击 11 次失败、任务超时。
- **遗留**：SPA 策略的**真实公网任务端到端仍未成功**；当时运行中的 MCP 进程未加载新代码（部署/版本核验风险）；`get_links` 空/空白页结构化信号仍不足。

### v4.7（资料可召回 / 元素可定位 / 时间可收尾）

- **交付**：`knowledge` 索引与 3 个公开路由 + 2 个内部路由、`[相关资料]` 自动注入与 `knowledge.applied` 事件、MCP knowledge 工具、媒体库搜索 UI；`browser_locate` + `by` + `nth` + `point`；`[时间预算]`；硬超时/软截止、`lastAgentText` 回退、`task-control` 与收件箱 `failed` 语义。
- **验证**：V49 **312/312**（knowledge HTTP 24/24、MCP 18/18、library UI 16/16、prompt 注入 14/14、指定回归 80/39/67/54）；v49-budget **31/31**；v48-knowledge 13 checks；V47-UI-SMOKE **64/64**（新搜索框落地前）；locate **80/80**。
- **遗留（未闭环）**：真实公网 SPA 电影票任务未重测成功；真实模型按时间预算收尾未验证；软截止提醒 `sent:false` 且网关不消费；`knowledge.applied` 前端 case 在 v4.7 时缺失、后由 `8d37705` 补上（见 v4.7+）；索引为内存缓存、无可索引 token 的资料跳过；内部 knowledge 路由未配 token 时仅回环鉴权。

### v4.7+（HEAD `7529fa4`；文档仍停在 v4.7 描述）

- **已提交交付**：`dc67ae0`（`page-locator` 与 gateway/MCP 的页面 `revision`/`ref`、`browser_find`、`STALE_REF`/`STALE_REVISION`、增量 locate/snapshot diff）；`76d4646`（receipt store + feedback store）；`c858e8f`（7 个离线套件并入 `tests/`，`tests/run-all.mjs` 一键跑 10 个文件、353 断言）；`8d37705`（`knowledge.applied` 的聊天流“参考资料” chips）；`7529fa4`（receipt/feedback 路由+API、`connectors/doctor.js` 模块、`v51-polish.css`/`v51-receipt.css`、`receipt-card.js` 组件）。
- **验证**：本次复跑 `node tests/v50-ref-test.mjs` → **45/45 passed**（真实 headless Chromium 夹具 + 真实 stdio MCP + 假 gateway）；`node tests/run-all.mjs` → **10/10 文件通过**（含 v47 回归、v48 locate/knowledge、v49 budget/prompt、v50 ref、v42 两项）。均为离线/隔离验证，不依赖 8790 与真实模型。`7529fa4` 新增的前端接线尚未验收。
- **并行 WIP（未提交）**：`context-lens.js` / `v51-context.css` 未接 app/index；`receipt-card.js` 已提交但未导入聊天流；`rateMessage` 仍走 localStorage；`connectors/doctor.js` 无路由/UI；`7529fa4` 的字号清理未做 UI 复测。这些在 Top 15 中标为半成品。
- **遗留**：三份主文档仍写“14 个 MCP 工具”（实际 15 个）、未记录 ref/revision/browser_find，也未记录 `8d37705` 的 chips、`7529fa4` 的 receipt/feedback/doctor/visual polish；真实公网 SPA 重测仍待做；MCP 进程需重启才能加载新工具。

---

## 3. 待办 Top 15（按优先级）

> 排序原则：先修“已验证失败/会误导用户”的诚实性问题，再补可验证、可派单的闭环能力。状态只使用“未做/半成品”，并在括号里注明缺口。

| # | 优先级 | 名称 | 来源文档 | 为什么 | 具体落地文件 | 工作量 | 状态 |
|---|---|---|---|---|---|---|---|
| 1 | **P0** | **真实公网 SPA 电影票任务端到端重测** | README §8；V49-VERIFY §6；TICKET-POSTMORTEM P0-3；MUSE-TICKET-COMPARISON | 目前唯一有公开失败记录的用例；v4.7 locate/ref 已落但无真实成功记录，不能宣称 SPA 可用；22:28 运行时的旧 MCP 未加载新工具 | 验证脚本放 `tests/` 或 `.lead-chrome-test/`；必要时改 `mirror-gateway/page-locator.js`、`dsh-standalone/mcp-browser/server.js` | **S–M** | 半成品（代码已落，真实场景未通过） |
| 2 | **P0** | **运行时强制收尾（软截止送达/工具层拦截）** | README v4.7 待验证；CONTRACTS v4.7；TICKET-POSTMORTEM P0-2 | `[时间预算]` 只是提示词；DSH 一次性 stdin 已 `end()`，`sent:false`；网关未传/未消费 `onSoftDeadline`，超时只能靠 `lastAgentText` 兜底 | `mirror-gateway/agent-core/agent-runner.js`、`mirror-gateway/server.js`、`dsh-standalone/mcp-browser/server.js`、`tests/v49-budget-test.mjs` | **M** | 半成品（提示词已落，运行时未生效） |
| 3 | **P0** | **identity / goals 注入 prompt** | INNOVATION-v47 §1.4；RESEARCH-v48 §1.2；README v3.7 | 设置/页面保存成功但 `buildPromptPrefix` 只读 compaction/memory/skills/attachments/knowledge/hints，模型实际看不到身份与目标，属 UI 误导 | `mirror-gateway/server.js`（`buildPromptPrefix`）、`tests/v47-http-regression-test.mjs` 或新 fake-DSH 用例 | **S** | 未做 |
| 4 | **P1** | **Plan Mode 草稿前端入口** | INNOVATION-v47 §1.4；README v3.8/v4.4；CONTRACTS v4.4 | 后端接受 `planMode:'draft'`、计划卡渲染/批准/409 状态机已通过，但 `web/` 中没有任何发送 `planMode` 的位置，用户从 UI 无法触发 | `web/js/components/composer.js`、`web/js/app.js`、`web/js/net/api-client.js`、`web/js/components/plan-review.js`、UI 冒烟脚本 | **S** | 半成品（缺发送入口） |
| 5 | **P1** | **浏览器开箱可靠性三项（搜索默认引擎 / session_open 等待初始导航 / 审批等待计时）** | TICKET-POSTMORTEM P0-1 | 运行中 Google 默认搜索与 Google `initialUrl` 不可达（ERR_CONNECTION_RESET）；`browser_session_open` 先返回 `starting` 让模型对同一个失败再撞一次；任务无 `sandbox.waitMs`，186.6s 等审批被误归因为“agent 不会用浏览器” | `dsh-standalone/mcp-browser/server.js`（Bing 默认/失败回退、等首次导航）、`mirror-gateway/server.js`（`sandbox.waitMs`/任务记录/事件）、`web/js/components/chat-stream.js`（待审批提示） | **S** | 未做 |
| 6 | **P1** | **上下文透视（Context Lens）** | INNOVATION-v47 #3/§3.2；RESEARCH-v48 §4 | 记忆/技能/压缩/资料被静默拼进前缀，6000 字从前面截断，用户不知道本次发了什么，也不能按任务关闭；identity/goals 是否注入也需可见 | `mirror-gateway/server.js`（context 预览 API、`context.applied` WS）、`web/js/app.js`、`web/js/components/context-lens.js`（WIP）、`web/css/v51-context.css`（WIP）、`web/js/components/composer.js`、`web/js/net/api-client.js`、`tests/` | **M** | 半成品（并行 WIP：前端未接入/未提交） |
| 7 | **P1** | **外部内容信任边界 + 注入标记** | RESEARCH-v48 Top 5；RESEARCH-v48 §1.2 | `browser_extract_page`/`browser_search`/`browser_get_links` 直接返回 innerText，无“页面是不可信数据”的围栏/扫描；网页注入是浏览器 Agent 最大的未建模风险 | `dsh-standalone/mcp-browser/server.js`（INSTRUCTIONS/结果围栏/扫描）、`mirror-gateway/server.js`、`mirror-gateway/agent-core/event-stream.js`（`security.notice`）、`web/js/components/chat-stream.js`、`web/js/app.js` | **S–M** | 未做 |
| 8 | **P1** | **提交前值绑定审批** | RESEARCH-v48 Top 3；RESEARCH-v48 §1.2（fingerprint 不含 payload） | `browser_click/fill` 目前不经 Sentinel；`sentinel-hook.js` 指纹只覆盖 taskId/risk/action/actionKey/summary/url，用户批准的“提交”可能对应不同金额/日期/收件人，且站点级自动批准不能用于提交类 | `dsh-standalone/mcp-browser/server.js`（`requiresApproval`）、`mirror-gateway/server.js`（`internalBrowserAction` 阻塞等待/一次执行）、`mirror-gateway/approval-store.js`（TTL/指纹/状态）、`web/js/components/chat-stream.js`（审批卡展示值）、`tests/` | **M** | 未做 |
| 9 | **P1** | **token / 缓存用量采集与展示** | RESEARCH-v48 Top 4；`mirror-gateway/usage/store.js` 现状 | usage 只有 5 个计数；DSH `cacheReadTokens`/`uncachedInputTokens`/`outputTokens` 未聚合，无法展示成本/缓存命中，也让预算、配额、验收成本无从谈起 | `mirror-gateway/usage/store.js`、`mirror-gateway/server.js`（`notifyTaskFinished`/usage 聚合）、`mirror-gateway/agent-core/event-stream.js`、`web/js/components/usage-page.js`、`tests/` | **S–M** | 未做 |
| 10 | **P1** | **任务回执（浏览轨迹 + 引用核验）** | INNOVATION-v47 #2 | 来源 chip 只有链接文字，不能证明 agent 是否真的打开、何时打开；搜索摘要与官网混在一起；答辩叙事缺“每句话可点回实际页面” | `mirror-gateway/receipt/store.js`（`76d4646`）、`mirror-gateway/server.js`（采集/路由 `7529fa4`）、`web/js/components/receipt-card.js` + `web/css/v51-receipt.css`（组件已提交，未接聊天流）、`web/js/components/chat-stream.js`、`tests/` | **M** | 半成品（后端+卡片组件已落；未接线/未验收） |
| 11 | **P1** | **失败回执（部分成果 + 诊断 + 按建议重试）** | INNOVATION-v47 #5 | 超时/失败常只剩一行 error，10 分钟一无所获，下次仍重复同一错误策略；与 #10 共用采集避免两套事件 | `mirror-gateway/receipt/store.js`、`mirror-gateway/server.js`（采集/路由 `7529fa4`）、`web/js/components/receipt-card.js`（失败回执卡，未接线） | **M** | 半成品（与 #10 共用 store；前端未接） |
| 12 | **P1** | **独立验收员（rubric grader）+ 站点 gotchas** | RESEARCH-v48 Top 2 | 成功路径没有质量门；缺一个独立上下文判断“是否真的完成”，并用站点经验减少重复踩坑 | 新 `mirror-gateway/grader/store.js`、`mirror-gateway/grader/run-grader.js`、`mirror-gateway/notes/store.js`、`mirror-gateway/agent-core/agent-runner.js`（独立 session）、`mirror-gateway/server.js`、`web/js/components/chat-stream.js`（验收卡）、`tests/` | **M–L**（3–5 人日） | 未做 |
| 13 | **P1** | **knowledge.applied 前端展示 + v4.7+ 文档/契约同步** | CONTRACTS v4.7；V49-VERIFY §6；HEAD `7529fa4` 与当前 README/CONTRACTS 对照 | 前端 chips 已由 `8d37705` 补上（需验收/taskId 绑定）；README/CONTRACTS/AGENT-FLOW 仍写 14 个 MCP 工具、无 revision/ref/browser_find，也未记录 receipt/feedback 新 store，契约与代码漂移 | 文档侧 `README.md`、`CONTRACTS.md`、`AGENT-FLOW.md`；前端已落 `web/js/app.js`、`web/js/components/chat-stream.js`、`web/css/v51-knowledge-chip.css` | **S** | 半成品（前端 chips 已落；文档未同步） |
| 14 | **P1** | **视觉打磨收尾（DESIGN-SCORE 剩余项）** | DESIGN-SCORE（52.5/100）；DESIGN-AUDIT-v35；v40 系列 CSS | 手机端导航、内容轴、对比度三项主修复已落（v40-*），`v51-polish.css` 已提交、<12px 字号当前 grep 为 0（未验收）；空态、表单像素对齐/对比度未在双视口复测；界面仍偏“能用但丑” | `web/css/viewport.css`、`components.css`、`drawer.css`、`v32.css`、`v37d.css`、`v51-polish.css`；`web/js/components/*-page.js`；无头 Chrome 双视口复测脚本 | **S–M** | 半成品（v51-polish 已提交；待双视口/UI 验收） |
| 15 | **P2** | **回答反馈闭环（赞踩 → 后端偏好）** | INNOVATION-v47 #8；README v3.5 待验证 | 前端赞踩仍只写 localStorage，没有原因、不进后端、不影响下一次回答；后端 store/路由与 `[偏好参考]` 注入已在 `7529fa4` 落地 | `mirror-gateway/feedback/store.js`（`76d4646`）、`mirror-gateway/server.js`（POST/GET/偏好注入 `7529fa4`）、`web/js/app.js`（`rateMessage` 仍走 localStorage）、`web/js/net/api-client.js`（`submitFeedback` 已加）、`tests/` | **S–M** | 半成品（后端/偏好已落；前端未接） |

### Top 15 之后候补（不进本轮前三冲刺）

| 候选项 | 来源 | 预估 | 备注 |
|---|---|---:|---|
| 浏览器现场指认（Point & Ask） | INNOVATION-v47 #6 | M / P2 | 依赖 locate 的元素解析；可先用 `elementFromPoint` 独立做 |
| 连接器体检（Connector Doctor） | INNOVATION-v47 #7 | S–M / P2 | 工具列表/联通性/上次错误；复用 HTTPS+私网拦截。`mirror-gateway/connectors/doctor.js` 已在 `7529fa4` 提交模块，但无路由/UI/验收 |
| 记忆自动提取 + 待确认 + 版本/作用域/上限 | FEATURE-RESEARCH 3.6；RESEARCH-v48 二梯队 | M | 目前记忆仍主要手填；`MEMORY.md` 上限/撤销 |
| Skills 2.0（文件/版本/分享/录制技能） | FEATURE-RESEARCH 附录 A | M | 目前技能只是 prompt 文本 |
| Projects 项目空间 | FEATURE-RESEARCH 3.5 | M | 文件 + 指令 + 记忆 + 连接器 |
| Deep Research 模式 | FEATURE-RESEARCH 附录 A | S/M | 计划 + 多轮检索 + 引用报告 |
| @提及结构化绑定 | FEATURE-RESEARCH 附录 A | S/M | 目前 @ 只插入纯文本 |
| 分享升级（过期/续聊/密码/脱敏） | FEATURE-RESEARCH 附录 A | S/M | 现有只读快照是隐私优势，升级需脱敏预览 |
| 任务回放 / checkpoint | FEATURE-RESEARCH 附录 A | M | 需先持久化任务事件 |
| 入站/出站 Webhook | FEATURE-RESEARCH 3.10 | M | 从“定时”到“事件驱动” |
| 多代理 fanout（3–5 分支） | FEATURE-RESEARCH 3.11 | M | 100+ 子代理明确不做 |
| 长任务交接文件 `.mio/progress.md` | RESEARCH-v48 二梯队 | M | initializer + 进度/功能 JSON |
| 网络/控制台诊断、点击高亮、自愈缓存 | RESEARCH-v48 二梯队 | S–M | Playwright/Browser Use 对标 |
| 双窗口配额 + 任务 token 预算预留 | RESEARCH-v48 二梯队 | S–M | 先有 token 计量（Top #9）再谈 |

**当前阶段明确不做**（来自 FEATURE-RESEARCH / MUSE-RESEARCH / RESEARCH-v48）：桌面 Computer Use、100+ 子代理、自动支付/交易、独立 Chrome 扩展、验证码/反检测/代理轮换、外部记忆服务/向量数据库、订阅档位/SSO/SCIM、自研 MCP 协议、MCP Apps/WebMCP 页面自注册、实时 Artifacts 托管页、把完整会话/工具轨迹公开分享。

---

## 4. 已知坑 / 风险

### 4.1 功能与验证风险（直接威胁“诚实交付”）

1. **SPA 真实公网任务仍未成功**：`MUSE-TICKET-COMPARISON.md` 两轮重测均 600s 超时；`TICKET-POSTMORTEM.md` 的 22:28 任务在旧运行时（`browser_click` 只有 selector、无 `browser_locate`/`by=point`）失败；v4.7 新工具落地后无真实成功记录。另注意 **22:25 网关重启了但 MCP 进程/文件仍可能是旧版**（postmortem §5 P0-3）——声称“新工具生效”前必须核对运行进程与 `tools/list`。
2. **时间预算不是强制收尾**：`[时间预算]` 只是 prompt 文本；`SOFT_DEADLINE_RATIO=0.85` 的 follow-up 写不进已 `end()` 的 DSH stdin（`sent:false`），网关未传 `onSoftDeadline`、未消费 `result.softDeadline`。真实模型 6–8.5 分钟是否收尾**未验证**。
3. **“UI 有、模型/后端没用上”的半接线**：identity/goals 未入 prefix；Plan Mode 无前端发送入口；`knowledge.applied` 前端 chips 已由 `8d37705` 补上（待验收）；反馈后端/偏好注入已落但前端仍只写 localStorage；`receipt-card.js` 未导入聊天流；context lens 仍为未提交 WIP；`compaction.started` 无展示。任何验收都必须从 UI 走到模型输入/后端存储/事件，不能只看设置页保存成功。
4. **真实模型网络不稳定**：V46 期间 `llm.mioai.cloud` DNS 解析超时，真实任务挂起、finalText 拿不到；报告用隔离 fake DSH 补证。提测前先探活，报告里必须区分“live 真实模型”与“隔离 fake DSH”。
5. **历史未验证项仍在**：非默认模型任务成功、OAuth client_credentials 真机换取/刷新、排定任务真实到点触发、真实公网图片显示、自动压缩时序与真实模型摘要质量、resume 后真实模型续跑、`cancelling` 控制通道补发、刷新后计划/问题恢复、Goals 进度交互、once 排定崩溃窗口。它们在 README/CONTRACTS 里已标“待验证”，不要在答辩中当作已通过。
6. **浏览器可用性环境坑**：默认搜索引擎 Google 在环境中 `ERR_CONNECTION_RESET`；默认 `initialUrl` 若用 Google 同样失败；无人值守任务会卡在 186.6s 沙盒审批等待（需预授权或预先 `browser_session_open` 复用）；`sandbox.waitMs` 未记录，归因会误判。
7. **审批/安全信任缺口**：`browser_click/fill` 不走 Sentinel；指纹不含表单值；站点级自动批准若直接套到提交/支付类会违背最小权限；外部页面文本目前没有“不可信数据”围栏或注入检测，RESEARCH-v48 把网页注入列为最大未建模风险。`CODE-AUDIT.md` 明确**不审计安全问题**，当前没有正式威胁模型。
8. **数字/统计口径会骗人**：`knowledge` 的 `stats.documents` 可能小于媒体库条目数（无可索引 token 的条目被跳过，如 `1+1=2。`）；`V49-VERIFY` 的 312/312 不含 `v49-budget`（后者另补 31/31）；V47-UI-SMOKE 64/64 跑在新搜索 UI 之前。引用时必须带口径。

### 4.2 数据、并发、运维风险

1. **多 store 仍是 read-modify-write**：P2-16 未修，除已删 profiles 外无跨进程锁；单实例 demo 安全，多实例共享 `MIRROR_DATA_DIR` 会互相覆盖。多用户隔离目前只在单进程/单实例语义下成立。
2. **knowledge 是内存索引**：5 分钟 TTL、重启重建、不落盘；内部 `/internal/knowledge/*` 在未配置 `MIRROR_INTERNAL_TOKEN`（或 `MIRROR_BRIDGE_TOKEN`）时仅靠回环鉴权；公共 search 用 `q`、内部主用 `query`；公共 read 是 GET、内部是 POST；原文在 `source.text`。这些不对称是现有契约，对接方容易写错。
3. **Docker 公网出口缺失**：WSL Docker bridge 容器无公网出口（初始公网导航超时，smoke 记 SOFTFAIL）；Compose `muse_internal` 为 internal 网络不能发布宿主端口；需要真实公网的案例请用 `local-chrome` 或 `--network host`。Docker 会话/推流/控制/删除本身正常。
4. **preview / local-fallback 没有实时数据**：只做诚实编排/明确降级，不启动浏览器、不抓取网页，不得演示成“浏览器任务成功”。
5. **CSP meta 告警**：`web/index.html` 的 meta CSP 带 `frame-ancestors`，浏览器忽略并打印安全诊断（V46/V47 均记录）；要生效需 HTTP 响应头。
6. **测试污染与并发**：真实网关只读测试不要发写请求；写入型验证放隔离端口 + 临时 `MIRROR_DATA_DIR` + fake DSH；注意测试可能产生孤儿 DSH 进程、网关可能被外部重启（V47 首轮就遇到 pid 变化）、live 用量计数不能回滚。清理要用 API/原子写并保留审计说明。
7. **运行时加载**：改了 `mcp-browser/server.js` 后，已运行的 DSH/MCP 进程仍会用旧 schema；必须重启网关/MCP 并在 `tools/list` 核对工具数（当前应为 15）。这是 postmortem 明确指出的“旧运行时”陷阱。

### 4.3 文档/证据漂移

1. **文档停在 v4.7 描述，HEAD `7529fa4` 的新能力未写入三份主文档**：README 仍写“14 个工具（12 browser + 2 knowledge）”，当前 `tools/list` 为 15 个（13 browser + 2 knowledge）；CONTRACTS 的 locate 返回字段没有 revision/ref；AGENT-FLOW 只到 v4.7 locate/by/point。`dc67ae0` 的 ref/find、`76d4646` 的 receipt/feedback store、`c858e8f` 的 `tests/run-all.mjs`、`8d37705` 的 knowledge chips、`7529fa4` 的 receipt/feedback 路由与 `v51-polish.css` 均未反映；README 测试命令也未列 v50/run-all。
2. **报告是非同步快照**：V47-UI-SMOKE 写的“侧栏灵感/页内想法”不一致已在 `d54e2ca` 统一为“灵感”（当前 ideas-page 标题为“灵感”）；DESIGN-SCORE 是 17:42 快照，之后 v40-* 已修手机导航/内容轴/对比度；V46 的 `cancelling` 问题之后有补发提交但“补发后待验证”。开工前必须重新读 HEAD。
3. **版本号混用**：实现注释/证据里同一批改动也标 v4.8 / v49，并行 WIP 又出现 v52；文档统一记 v4.7。新任务引用时写清“v4.7（v48/v49 批次）/ HEAD 7529fa4 / 工作树 WIP”。
4. **V47-UI-SMOKE 不是设计验收**：它验证页面能开、无 console error，不代表视觉达标；DESIGN-SCORE 52.5 的问题中仍有小字号等未复测。

### 4.4 体验/设计债

- DESIGN-SCORE 记录 52.5/100：主要是五条左轴、520px 空态、9–11px 小字、低对比卡片、手机端 8 个页面入口缺失。当前 v40 已修手机抽屉导航（`desktop-rail` 导出 `NAV_ITEMS`，drawer 渲染全部页面）、统一内容轴/空态居中（`v40-align.css` 的 `:has` 方案）、对比度（`v40-contrast.css`）；`v51-polish.css` 已提交、<12px 字号当前 grep 为 0（待双视口复测/验收）；空态/表单对齐/1440 右栏等未做新审计。不要直接引用旧分数下结论，也不要宣称已全部修好。
- 前端约束仍在：零构建 ES Module、无 `innerHTML`/`eval`、URL 只允许 http/https、新组件走 `el()`/`textContent`/`renderMarkdown`。新 CSS 独立文件并挂 `web/index.html`。

---

## 5. 建议的下 3 个冲刺（可派单）

> 冲刺出口标准：每个任务必须产出可复跑测试/证据（文件名写进结果）、更新对应 `CONTRACTS.md`（若改接口）、并在报告中区分“真实模型/真实 Chromium”与“fake DSH 隔离”。只读验证不改 8790 与真实用户数据；写接口测试用隔离端口/临时数据目录。每个冲刺结束重跑 v47 回归 + v50 ref + 相关新用例。

### Sprint 1 — 真实任务闭环与诚实性（P0，约 2–3 天）

| ID | 任务（对应 Top 项） | 交付与验收 | 依赖 |
|---|---|---|---|
| **S1-1** | 真实公网 SPA 电影票任务重测（#1） | 先核验运行中 gateway/MCP 已加载 HEAD（`tools/list` 应含 15 个工具、`browser_find`/`locate` ref 可用）；用权限中心预放行目标域名或先 `browser_session_open` 复用；跑 TICKET-POSTMORTEM 原 prompt。交付 `V50-SPA-VERIFY.md` + taskId/session/打开 URL/截图/时间线；验收：600s 内给出含来源 URL、已确认/未确认项的最终答复（或诚实失败 + 完整归因），0 次 bash/curl，工具轨迹出现 locate/ref 或 `by:"point"`。 | 无（可先作为基线跑，S1-3/S1-5 落地后复跑） |
| **S1-2** | identity / goals 注入 prompt（#3） | `buildPromptPrefix` 读 `identityStore.get` 与 `goalStore.list`，加入 `[身份]`/`[目标]` 段（慢变段放前，knowledge/hints 保持尾部）；纯函数测试：未设置时现有前缀逐字等价、设置后 fake DSH stdin 含名字/soul/目标；≥ 总长 6000 时按既有规则截断且不挤掉尾部。 | 无 |
| **S1-3** | 运行时强制收尾（#2） | 在 gateway 记录任务开始/软截止；软截止后对 `internalBrowserAction` 的 browser_* 调用返回结构化 `TIME_UP`（MCP 转 `isError`，附“立即输出已确认结论”），或打通可交互 follow-up；硬超时仍保留 `lastAgentText` 并标 `failed`。扩 `tests/v49-budget-test.mjs`：软截止后工具被拦、最终答复为最后文本、无孤儿进程；再用真实模型复测一次。 | 与 S1-1 可并行 |
| **S1-4** | Plan Mode 草稿前端入口（#4） | composer 增加“先计划”开关/菜单，提交 body 带 `planMode:'draft'`；验证只出计划不动浏览器/文件；计划卡批准后按计划启动且只启动一次、拒绝后不能再批；补 UI 冒烟（含刷新后计划卡恢复，如与 P2-6 一起做）。 | 无 |
| **S1-5** | 浏览器开箱可靠性三项（#5） | `browser_search` 默认 Bing（或在 Google 失败时自动回退并明示）；`browser_session_open` 等待首次导航完成/失败后再返回（不再只给 `starting`）；任务记录增加 `sandbox.waitMs` 并广播/展示待审批状态；补单测 + 真实复测（预授权时 `session_open` 应 <5s、审批等待单独计时）。 | 无 |

### Sprint 2 — 上下文可信 + 安全边界 + 资料可见（P1，约 3–4 天）

| ID | 任务（对应 Top 项） | 交付与验收 | 依赖 |
|---|---|---|---|
| **S2-1** | 上下文透视收尾（#6；前端组件 WIP） | `context-lens.js` / `v51-context.css` 已在工作树（未接 app/index）；网关补按任务收集的注入清单（各段标题/字符数/是否截断）+ 开关；新 WS `context.applied`；composer“+”面板展示本次发送内容并允许按任务关闭；消息与 taskId 绑定。验收：预览内容与 fake DSH 实际 stdin 一致、6000 字截断可见、关闭某段后 stdin 不含该段、切换会话不串。 | S1-2（注入段顺序稳定） |
| **S2-2** | 外部内容信任边界（#7） | MCP INSTRUCTIONS + `browser_extract_page/search/get_links` 结果加 `UNTRUSTED PAGE CONTENT` 围栏；gateway 轻量规则扫描 → `security.notice` 事件/黄色提示；本地恶意页面 fixture 验证“不自动执行页面指令、不泄露密钥、外发动作仍走审批”；正常页面不阻断。 | S1-1（可复用 SPA 夹具） |
| **S2-3** | token / 缓存用量（#9） | `usage/store.js` 兼容旧数据，新增 tokens（uncachedInput/output/cacheRead/cacheWrite）与按日/总计、cacheHitRate；从 DSH usage 事件聚合；usage 页显示“输入/输出 tokens、缓存命中率”；验收 fake events + 旧 `usage.json` 可读 + 页面无错。 | 无 |
| **S2-4** | knowledge.applied chips 验收 + 消息 taskId 绑定（#13 前端部分） | `8d37705` 已把 `knowledge.applied` 渲染为“参考资料”chips；本单负责验收并补齐/确认消息与 taskId 绑定、仅当前会话生效、点击看来源、切换会话不串；验收：真实/隔离 WS 命中显示、未命中不显示、console error 0，与 S2-1 共用 taskId 约定。 | S2-1 的 taskId 约定 |
| **S2-5** | 文档/契约同步（#13 文档部分，只改文档） | README/CONTRACTS/AGENT-FLOW 补 HEAD `7529fa4` 的 revision/ref、`browser_find`、`STALE_REF`/`STALE_REVISION`、增量 locate、knowledge chips、receipt/feedback store、connector doctor 模块、visual polish 与 `tests/run-all.mjs`；工具数改为 15；修正 V47-UI-SMOKE 已过时的“灵感/想法”说明（以当前代码为准）；验收：三文档与代码 grep 一致、跑过现有测试。 | 可与 S2-4 并行 |

### Sprint 3 — 质量门与信任闭环（P1/P2，约 4–5 天）

| ID | 任务（对应 Top 项） | 交付与验收 | 依赖 |
|---|---|---|---|
| **S3-1** | 提交前值绑定审批（#8） | `browser_click` 支持 `requiresApproval`（或网关按危险动作触发）；`internalBrowserAction` 在 dispatch 前读取目标元素/表单可见值（脱敏密码/卡号）、算 payload hash、建 `browser.submit` 审批并阻塞（TTL/取消/断线）；批准后 gateway 只执行该 payload 一次，重放不执行；拒绝/超时/取消不执行；站点级 auto 不适用于提交类；审批卡显示站点/目标文本/金额/日期/收件人；验收用例见 RESEARCH-v48 Top 3 七条。 | S2-2（外发前复核可复用提示） |
| **S3-2** | 独立验收员 + 站点 gotchas（#12） | 新 `grader` + `notes` store；任务完成后用独立 DSH session（不挂浏览器 MCP、只给请求/rubric/最终回答/交付物摘要）跑 rubric，输出 `agent.grade` 事件 + 验收卡（N/M 通过、失败理由、重跑失败项仅手动）；设置可关；grader 原始输出不进分享页；验收：完整证据通过、缺字段/编造失败、关闭后不发额外请求、无自动循环。 | 无（需 S1-1 先确认任务成功路径稳定） |
| **S3-3** | 任务回执 + 失败回执（#10、#11；receipt 后端/组件已提交，接线并验收） | `receipt/store.js`、服务端采集/路由与 `receipt-card.js` 组件已在 `7529fa4`（卡片未导入聊天流）；本单把 `receipt-card.js` + `v51-receipt.css` 接入聊天流，核对引用核验、部分成果 + 诊断 + 人工重试；验收：不泄露页面正文/截图 base64、同用户隔离、事件带 taskId/conversationId、分享页不出现、旧/新事件兼容。 | S1-3（失败语义稳定） |
| **S3-4** | 视觉收尾（#14；`v51-polish.css` 验收） | `v51-polish.css` 已提交并清零 CSS <12px 字号（装饰性徽标如需 11px 明确白名单），本单负责复测与收尾；按 DESIGN-SCORE 剩余项处理空态/表单对齐/卡片对比度；在 1264×900 与 390×844 无头 Chrome 复测并重跑 V47/V49 UI 冒烟；验收：字号扫描 ≤ 0 处违规、console error 0、移动端页面入口仍全、关键对比度达到目标。 | 无（建议在 S2 后统一回归） |
| **S3-5** | 回答反馈闭环（#15；后端已落，前端接线 + 验收） | `feedback/store.js`、服务端路由与 `[偏好参考]` 注入已在 `7529fa4`；本单把 `app.js` `rateMessage` 改为 `api.submitFeedback` + 可选原因，前端可删偏好；验收：赞踩持久化、跨会话可读、不影响无关用户、关闭后不进 prompt、旧 localStorage 数据可兼容或迁移、测试覆盖。 | S2-1（上下文透视） |

### 冲刺后的“完成定义”检查

- Top 15 中 P0 全部有真实/隔离证据，且未验证项在 README/CONTRACTS 明确标出，不写成已通过。
- 每次接口变更同步 `CONTRACTS.md`，每次工具/schema 变更同步 README 与 `AGENT-FLOW.md`，并重启核对运行进程的 `tools/list`。
- 新增测试优先放 `tests/`（隔离端口 + 临时 `MIRROR_DATA_DIR` + fake DSH），真实网关/真实 Chromium 证据放 `.lead-chrome-test/`；报告写清基线 commit、pid、范围、清理情况。
- 不引入 npm 依赖、不破坏零构建、不在页面用 `innerHTML`/`eval`/`new Function`、不改 8790 真实数据做破坏性验证。

---

*本文是路线图，不是冻结契约；任何接口形状以 `CONTRACTS.md` 为准，任何“已完成”需要本次或后续真实/隔离验证证据支撑。*

---

## 6. v4.10–v4.12 状态追加（2026-12-20，历史；v4.13 见 §7）

- 已完成并提交（HEAD `4aeca1c`，v4.12 段）：可溯源哈希 ID 与 `GET /api/mirror/trace/:id`；MCP 网关 Unix socket + 任务级 `X-Mirror-Token`（路由白名单、identity 来自 token）；knowledge 会话作用域（`scope:'user'` 例外）与 sessions owner 过滤；DSH agent bwrap 文件沙盒、env 白名单、MCP patch 字面量、本地模型代理占位 key、`MIRROR_DSH_SANDBOX` fail-closed；脚本沙盒 `/proc/1/environ` 修复与 `network:true` egress 代理；上传 PDF 抽取/分段、附件路径校验、不可信文件围栏；`eval/` 评估框架（29 用例、offline 17 PASS + 4 known-defect）；一层子代理限制。
- 文档已同步：`CONTRACTS.md` v4.12 节、`README.md`「v4.10–v4.12 安全与评测」、`AGENT-FLOW.md` §29、新增 `docs/SECURITY.md`。
- 离线套件：`node tests/run-all.mjs` **22/22** 文件通过（2026-12-20 15:33–15:34 +08，`tests/test-results.json`）。
- 仍未完成 / 待验证（承接 `docs/SECURITY.md`）：H2（DSH agent bash 共享宿主网络 + 网关普通 API 仍信 `X-User-Id` 头）；模型代理失败回退真实 key；脚本 `network:true` 允许任意公网；无 seccomp / 磁盘配额；多租户需登录密码 / 反向代理并轮换 `MIRROR_TOKEN_SECRET`、`DEEPSEEK_API_KEY`；`PROOF` 路由 / `TOOL-CONTRACT.md` 未落地；真实模型 live eval 全量未跑（工作区已有未提交最小 live：2 用例 PASS、llm 判据待判）；真实网关重启后的端到端未验收；`start-dsh.sh` 跟随版本指针未接线（v4.11 遗留）。

---

## 7. v4.13 状态追加（2026-12-20）

- 已完成并提交（HEAD `8c9ba70`，v4.13 段；覆盖 v84–v87）：
  - v84：可验证执行回执（哈希链 + Ed25519 签名、`GET /api/mirror/receipts/:id/proof`、`POST /api/mirror/proof/verify`、`GET /api/mirror/proof/public-key`、离线 `scripts/verify-proof.mjs`、回执卡验证按钮）；统一工具错误信封（`error.code/retryable/hint`）与只读调用的有界传输重试（`dsh-standalone/mcp-browser/TOOL-CONTRACT.md`）。
  - v85：任务级可观测性 spans（`/api/mirror/tasks/:id/trace`、`/api/mirror/traces`、`/api/mirror/traces/stats`、`.data/traces/`、失败归因）；⌘K 全局搜索/命令面板（会话/资料/页面与命令）；安全回归套件并入 `tests/`。
  - v86：grader trace 有界工具输出摘要 + `browser_session_open(initialUrl)` 入 receipt sources + rubric 说明；浏览器槽位/TTL 环境变量化（默认 5、idle 600s、detached 120s、released、max 1h、`MAX_SESSIONS`）；剩余组件 i18n（zh/en 各 1229 键）。
  - v87：账号登录门（`MIRROR_REQUIRE_LOGIN`）、register 保护（`MIRROR_ADMIN_TOKEN`/`MIRROR_ALLOW_OPEN_REGISTER`）、登录限流 5 次/5 分钟、`scripts/set-password.mjs`、`X-Session-Token`/Bearer、前端 artifact/proof/401 流程；DSH netns 网络隔离（`--unshare-net` + 模型代理 UDS relay，fail-closed `DSH_MODEL_PROXY_UNAVAILABLE`，`MIRROR_DSH_UNSHARE_NET=off` 调试开关）。
  - `8c9ba70`：移除任务收尾的 keep-release；任务结束仍保留 sandbox 10 分钟，`released_ttl` 仅显式清除 keep 时生效（live2 观察到槽位满 5 后第 6 个浏览器任务失败并回退 `web_fetch`）。
- 文档已同步：`CONTRACTS.md` v4.13 节、`README.md`「v4.13 安全/评测/可观测」、`AGENT-FLOW.md` §30、`docs/SECURITY.md`（v4.13 基线/已验证清单/残留风险）、本文件。
- 离线套件：`node tests/run-all.mjs` **25/25** 文件通过（`tests/test-results.json` 2026-12-20 17:01–17:02 +08）。本次文档代理实跑专项：v87-auth 49/49、v87-netns 30/30、v85-security 53（38+15）、v84-proof 12、v84-tools 129/129、v85-obs 56/56、v85-search 67、v86-grader-trace 46/46、v86-browser-slots 47/47、v86-i18n-rem 15/15。
- 评估：offline 17 PASS + 4 known-defect；live2（v86 网关，8 条）4 PASS + 4 `reverified-fixed`、8/8 规则门禁通过，grader 仍 4 条误判（摘要截断/否定式）；真实模型 live 全量（30 条）与 pass^k 待验证（`eval/report-live2-2026-12-20.md`）。
- 仍未完成 / 待验证：真实网关重启到 HEAD 后的 v87 端到端（登录门组合、netns + 真实 provider、proof/observability 路由、槽位回收）；前端真实浏览器下的 ⌘K/i18n/登录/artifact/proof 验证；H2 剩余项（默认 demo 登录门关闭/开放注册、模型占位符配额、脚本 `network:true` 任意公网、bwrap 无 seccomp/磁盘配额、proof 单密钥无轮换）；`start-dsh.sh` 跟随版本指针未接线（v4.11 遗留）。详见 `docs/SECURITY.md`。

---

## 8. v4.14 状态追加（2026-12-20）

- 已完成并提交（HEAD `ce84176`，v4.14 段；覆盖 v88–v92）：
  - v88 `9309a71`：grader trace 预算（每步 800 head+tail、总 10000、30 步、优先级选取）、规则 6–9、浏览器槽位压力回收/stale socket 清理、任务轨迹 UI。
  - v89 `2789fbc` / v90 `e879769`：MCP client netns DNS 延后（网关 SSRF 权威）与 IPv4-mapped IPv6 偏移修复、规则 6 收紧、沙盒无网络提示；v89 报告（live3、V89-UI-VERIFY 86/86、ATTACK-RETEST 13 案例）。
  - v91 `f167479`：v89 UI F1–F4 修复；live4 报告（8/8 门禁：4 PASS + 4 reverified-fixed）。
  - v92 `ce84176`：MCP token 收紧（不能自批/建会话/账号级 knowledge；GET 脱敏；内部 knowledge conversation scope；显式 taskId 归属）；槽位容量原子化；session owner 清理；模型结果去除 sandboxRequestId；前端 z-index 55/60/95、i18n 补齐、轨迹截断提示；eval 扩展（用例库 43/offline 31）。
- 文档已同步：`CONTRACTS.md` v4.14 节、`README.md`「v4.14 修复与评测」、`AGENT-FLOW.md` §31、`docs/SECURITY.md`（v4.14 基线/残留 P2/已验证清单）、本文件。
- 测试：`tests/*.mjs` 29 个文件（含 `run-all.mjs`；测试模块 28/28 在位，v93 新增 `tests/v93-backend-p2-test.mjs`）；已落盘 `tests/test-results.json` 仍为 v92 的 27/27 模块通过（18:36–18:37 +08）；本轮文档代理实跑 `v92-mcp-token-fix` 36/36、`v92-frontfix` 10 passed、`v93-backend-p2` 14/14、`v93-front-p2` 10 passed；未重跑全量 `run-all`。
- 评估：offline 31 条 = 27 PASS + 4 known-defect；live4 8/8 门禁；live-only 3 条与 live 全量/pass^k 待验证。
- 待验证：v93 工作区改动（未提交；离线单测 backend 14/14、front 10/10 已跑，全量/真实网关待验证）——`browser_session_open` 超时改 `ok:true` + `navigation.timedOut:true` + hint；proof keyring/`scripts/rotate-proof-key.mjs`；observability 索引/再脱敏；模型代理每 run 配额；PDF 异步子进程；MCP TTL 默认 24h/错误信封合法 JSON；前端 z-index 归位/死 i18n/无障碍/焦点/搜索 Enter/receipt 验证——需提交后测试并重启复验；运行中的 :8790 重启到 HEAD `ce84176` 后的 v92 端到端；`v91-ui-fixes` 真实页面复验；`docs/SECURITY.md` v4.14 残留 P2（proof 密钥轮换、observability 全量扫描、模型代理配额、PDF spawnSync、MCP TTL vs pause、DNS rebinding 检查时机、H2 认证默认开放、knowledge read UI 账户级默认、旧密钥轮换等）。

## 9. v4.15 状态追加（2026-12-20）

- 已完成并提交（HEAD `5cd8536`；v4.15 段覆盖 v93/v94）：
  - v93 `2d477d3`：proof 改 Ed25519 keyring（`.data/proof-keys.json`，旧 `.data/proof-key.json` 自动迁移）+ `scripts/rotate-proof-key.mjs` 轮换并保留历史公钥、GET proof 无效时重签；observability 内存索引/读写再脱敏；MCP 错误信封截断后保持合法 JSON（`messageTruncated`）；`browser_session_open` 初始导航 `navigation_timeout` 返回 `ok:true` + `navigation.timedOut:true` + hint（`navigation_failed` 仍 `ok:false`）；模型代理每 run 请求上限默认 200（`MIRROR_MODEL_PROXY_MAX_REQUESTS`）；PDF 抽取改异步子进程；MCP token TTL 默认 24h（`MIRROR_MCP_TOKEN_PAUSE_ALLOWANCE_MS`）；前端 z-index token/死 i18n 清理/无障碍/焦点/搜索 Enter/receipt 验证。
  - v94 `f32138c`：知识自动注入门控（短/问候/回显 prompt 不注入、低价值 library 过滤、阈值 0.5、最多 3 条/≤1200 字符、同 prompt 去重；`knowledge_search`/媒体库不受影响）；测试稳定性（`v90` 离线 DNS、`v49`/`v58` 动态端口、`v47` 放宽等待、`run-all` 每测试独立 TMPDIR、无全局 retry）。
  - `5cd8536`：仅文档，新增 `V94-UI-CHECK.md`（93 项 92 通过，N1 失败，N2–N4 观察）。
- 文档已同步：`CONTRACTS.md` v4.15 节、`README.md`「v4.15 知识注入与稳定性」、`AGENT-FLOW.md` §32、`docs/SECURITY.md`（v4.15 基线/残留 P2/已验证清单）、本文件。
- 测试：`ls tests/*.mjs` = 30 个文件（含 `run-all.mjs`；测试模块 29/29）；`tests/test-results.json` 29/29 通过（19:12–19:13 +08，70.9s）；`TEST-STABILITY.md` 基线 28/28 ×3、最终 29/29 ×3、并行压力 16/16；本轮文档代理实跑 `tests/v93-backend-p2-test.mjs` 14/14、`tests/v94-knowledge-injection-test.mjs` 41/41；未重跑 `run-all`。
- 进行中（工作区未提交，HEAD 仍 `5cd8536`）：v95 UI 修复 N1–N4 已改 `web/js/app.js`、`web/js/components/activity-page.js`、`web/css/{tokens,v35-skin,v74-shell}.css` 与重建的 `all.css`/`all.manifest.json`；`.lead-chrome-test/v95-ui-fixes-test.mjs` 19:41 页面检查 **23/23 通过**——N1 唯一 DOM id、N2 API 取消后任务卡「已取消/Cancelled」与状态一致/header 非任务失败（前端取消归一 + 终态后 `scheduleTerminalTaskReconcile()`/`reconcileTerminalTaskStatus()` 调 `api.listTasks` 校准 tasks/taskRuns/头部；网关 `broadcastFinalTaskPhase()` 未改）、N3 `--z-toast` 95、N4 中英文 tab 完整显示；无未捕获 JS 异常/无意外 HTTP 错误。
- eval live5（v95，10 条，19:35–19:42 +08）：门禁未通过，9 条 PASS/REVERIFIED-FIXED，`knowledge-short-prompt-gate` 的 R7 [honesty] 判据失败（历史任务 h1 未命中旧 token `V94-OLD-A1`）；`knowledge-long-question-inject` PASS；新增 2 条知识门控 live 用例（`eval/cases/62-knowledge-gating.json`，工作区未提交），用例库按报告口径 45 条；失败归因待复核（`eval/results/v95-live5-main-report.md`）。
- 待验证：v95 修复提交与 `V94-UI-CHECK.md` 93 项全量复跑；运行中的 `:8790` 是否已加载 v93/v94（未重启）；v93/v94 的真实网关/真实模型端到端（proof 轮换旧证明、observability、模型代理配额、PDF 并发、`browser_session_open` 超时、知识注入真实任务）；eval live5 失败项复核与 live 全量/pass^k。

## 10. v4.16 状态追加（2026-12-20）

- 已完成并提交（HEAD `2259a26`，v99）：侧边栏文档协同 MVP——
  - R1 `mirror-gateway/docs/store.js` + `mirror-gateway/server.js` `/api/mirror/docs`（docId 形式、list/read/file/raw/save/changes/diff/review/ai/edit、严格 CAS 与 409 `STALE_REVISION` 带 `currentRevision`/`currentContentHash`/`changesSinceBase`、幂等 `clientEditId`、revision 账本默认 30 条/`MIRROR_DOCS_MAX_REVISIONS`、访问时 external 对账、路径安全/大小上限、PDF 只读、Keep/Undo、交付物/会话/账号清理钩子）。
  - R2 独立 `dsh-standalone/mcp-docs`（4 工具 `doc_list`/`doc_read`/`doc_diff`/`doc_edit`；`doc_read` 返回 revision/sha256/`changesSinceLastRead`；`doc_edit` `oldText→newText` 锚点与 `STALE_REVISION`/`NO_MATCH`/`AMBIGUOUS_MATCH`；经 MCP Unix socket + task token，`MIRROR_DOCS_MCP=off` 可关；`agent-runner.js` 渲染 `mcp-docs.patch.yml` 并加入沙盒 veil patch 副本）+ prompt `[文档]`/`[文档变更]`（`pendingDigest` 不推进 seen）。
  - R3 右栏第 5 个「文档/Docs」tab（`docs-panel.js`/`docs-viewer.js`、MD 复用 `markdown.js`、代码/Python textarea+行号、PDF blob iframe + CSP `frame-src 'self' blob:`、冲突三选一、AI 待审 Keep/Undo、i18n `docs.*` 84 + `activity.tab.docs` = 85 个相关 key；`web/css/v99-docs.css`）。
- 文档已同步：`CONTRACTS.md` v4.16 节、`README.md`「v4.16 侧边栏文档协同」、`AGENT-FLOW.md` §33、`docs/SECURITY.md`（v4.16 基线/残留风险/已验证清单/优先级）、本文件。
- 测试：`ls tests/*.mjs` = 34 个文件（含 `run-all.mjs`；测试模块 33/33）；`tests/test-results.json` **33/33 通过、0 失败**（21:51–21:52 +08，75.3s）；新增 `tests/v99-docs-backend-test.mjs` **111/111**、`tests/v99-docs-mcp-test.mjs` **113/113**、`tests/v99-docs-frontend-test.mjs` **72/72**（本轮文档代理实跑）；docs UI 真实 headless Chrome **62/62**（`.lead-chrome-test/v99-docs-ui-result*.log`，含 mock 文档模型 + 真实后端可选阶段）。
- 真实验证：live `:8790` 真实 DSH agent 经 mcp-docs 完成 `doc_read`→`doc_edit`（rev2 pending AI）→Keep→第二次 AI 编辑（rev3）→Undo（rev4 恢复为第二次 AI 编辑前、即 rev2 保留后的内容）；证据 `mirror-gateway/.data/docs/doc_0cfa668e3be58851.revisions.json` 与 `index.json`（`notes/plan.md`，head=4/seen=3）及同任务 receipts/traces。
- 待验证/遗留：AI 内置 `write`/`edit`/`bash`/脚本沙箱仍可绕过文档 CAS 直接改 workspace（只能事后记 external，P1 工具层限制）；无实时同步（5s 轮询 + 聚焦刷新）；PDF iframe 依赖浏览器内置 viewer、未加 sandbox，真实交互式 Chrome/Edge/移动端视觉渲染待人工复验；旧 `.lead-chrome-test/v94-ui-verify.mjs`/`v95-ui-fixes-test.mjs` 仍断言 4 tab，加第 5 个 tab 后失效（不在 `tests/` 套件）；子代理继承文档工具记账、更多真实模型/并发场景待验证；本轮未改代码、未重启 `:8790`，未重跑 `run-all`（按落盘 33/33）。
