# MioAgent 竞品功能调研：2025–2026 主流 AI Agent 有什么值得我们抄

> 调研日期：2026-12-18
> 作者：v35-feature-research（子代理）
> 范围：ChatGPT Agent / Operator、ChatGPT Work、Claude（Artifacts / Projects / Computer Use / Skills / Cowork）、Claude Code、Gemini（Deep Research / Canvas / Gems / Scheduled / Agent）、Manus、Perplexity（Comet / Deep Research / Tasks）、Cursor、Microsoft Copilot / Copilot Studio、Notion AI、Genspark、Fellou、Browser Use、Devin、Lovable、v0。
> 约束：**本文件只做调研与落地方案，没有修改任何产品代码。** 文中的“我们落地”均为提案，需 lead 排期并同步 `CONTRACTS.md`。

---

## 0. 结论先行

1. **v3.5 已经把“功能清单”补齐了，但还没有连成闭环。** 我们有记忆、技能、排定、媒体库、上传、分享、模型选择，但记忆要手填、技能只是 prompt 文本、排定只有时间轴、媒体库只存文本、分享是只读快照、产出没有文件。下一阶段的差距不在“有没有”，而在“闭环深度”。
2. **最该先抄的是“计划 → 审批 → 执行 → 产物 → 通知 → 复用”这条链路**：Top 3 = Artifacts（交付物）、Plan（计划预览）、任务中控制（暂停 / 继续 / 接管 / 澄清提问）。
3. **浏览器 agent 的生产化才是护城河**：下载捕获、表单上传、多标签页、站点登录态、证据截图。这些比“再加几个模型 / 再多几个技能”更能拉开与聊天机器人的差距。
4. **明确不抄**：桌面 Computer Use、100+ 子代理、常驻主动扫邮箱、无审批自动交易、独立 AI 浏览器 / 扩展、复杂订阅计费。理由见第 4 节。
5. **证据分级**：A = 官方原文（OpenAI / Anthropic / Cursor / Notion / Manus / Browser Use / Perplexity / Devin）；B = 2026 年新品只有公开报道或百科（Gemini Agent、Manus 2.0、ChatGPT Work、Claude Cowork 部分细节）；C = 社区对比 / 测评。第 5 节逐条标注。2026-12 的新功能仍在快速变化，**B/C 级结论不要当成产品承诺写进契约**。

---

## 1. 我们已有能力清单（一句话一条）

### 1.1 浏览器与沙盒

- 真实隔离浏览器沙盒：按需申请（`sandboxMode:'auto'`），每会话独立 Chrome 进程 / Profile / Xvfb / CDP 端口，真实 JPEG 帧推流。
- 沙盒申请审批卡：agent 调用 `browser_session_open` 时才弹 `sandbox.request`，可批准 / 拒绝 / 本任务自动批准；批准后才创建真实会话。
- 沙盒空闲保留：任务结束不销毁，`sandbox.idle {ttlSec:600}`，10 分钟后由 reaper 回收；用户可点“回收”立即销毁。
- 浏览器接管 / 交回：`POST /api/mirror/sessions/:id/control {owner}`，`control.changed` 广播；鼠标、滚轮、键盘、中文输入送到真实 Chromium。
- 10 个浏览器工具：`browser_session_open / search / navigate / extract_page / click / fill / scroll / key / screenshot / close`（`dsh-standalone/mcp-browser/server.js`）。
- 浏览器截图工具：`browser_screenshot` 返回元数据（不把 base64 塞进上下文）；前端可下载当前画面。
- 浏览器实时视口：`web/js/components/browser-viewport.js` 显示 LIVE 画面、接管、画质切换、销毁 / 回收。
- 本地 Chrome / Docker 双运行时：`local-chrome` 默认，`docker` 可用；`MIRROR_SEED_PROFILE_DIR` 可继承全局登录态。

### 1.2 Agent 交互

- 真实模型驱动循环：DSH headless + `deepseek-v4.1-flash`，模型自主决定调用哪个浏览器工具、调几次、何时回答（不是 if-else 写死）。
- 思考链可视化：`thinking` → `activity.log`（`dsh.thinking`）→ 可折叠思考卡；工具调用 → `task.step` → 可折叠步骤卡。
- 运行分组：连续思考 / 工具事件组成 `.run-group`，默认收起；思考与工具各有二级折叠（v3.4 WorkBuddy 风格）。
- 任务取消：`POST /api/mirror/agent/cancel`，AbortController 终止 DSH 子进程。
- 插话 / 排队：输入框“插话”（中断当前任务后立即发送）与“排队”（当前任务结束后发送）两种模式，`ui.sendMode` 持久化。
- 任务状态恢复：切换会话 / 刷新后 `syncConversationTasks()` 用 `GET /api/mirror/tasks?conversationId=` 补回已完成任务的 finalText 与执行中任务的 phase。
- 审批流：Sentinel L0 / L1 / L2；`approval.required` 推给前端，`POST /api/mirror/approvals/:id {decision, scope:'once'|'task'}`；L2 默认拒绝。
- 浏览器控制权状态联动：`agent.phase`（planning / browsing / awaiting_approval / human_control / done / error）。
- 消息操作：agent 气泡 hover 复制 / 重试 / 编辑 / 赞 / 踩 / 分享；user 气泡可编辑。
- Markdown 渲染 + 引用来源：纯 DOM 渲染（无 `innerHTML`），自动提取 http(s) 链接为“來源”chip（最多 6 个）。
- 语音输入：`webkitSpeechRecognition`（zh-CN），不支持时提示。
- 文件上传：`POST /api/mirror/uploads`，FileReader → base64，≤ 8MB；作为附件 chip 随任务发送，agent 用 fs 读取。
- @ 提及：输入 `@` 弹出连接器 / 技能候选，选中后插入纯文本（不做结构化解析）。
- 模型选择：`GET /api/mirror/models` 返回 6 项（默认 `deepseek-v4.1-flash`），发送时 body 带 `model`。
- 子代理提示：`buildPromptPrefix` 末尾固定加入“可使用 subagent 工具把可并行子任务交给子代理”的提示（仅 prompt，无 UI / 无并行编排）。
- 上下文自动压缩：DSH headless 默认含 `compaction-basic`、`token-meter`、`compaction-tool-result-pruner` 等。

### 1.3 记忆 / 技能 / 触发

- 个人化记忆：`GET/PUT /api/mirror/memory`、`POST /api/mirror/memory/items`、`DELETE .../:id`；开关 + 自定义指令 + 条目（≤ 50 条）；启用后经 prompt prefix 注入。
- 技能：`GET/POST/DELETE /api/mirror/skills`；名称 / 描述 / 指令；作为 prompt prefix 注入（≤ 30 个）。
- 已排定：`GET/POST/DELETE /api/mirror/scheduled`、`POST .../:id/toggle`；每天 / 每周 / 一次；gateway 每 30 秒检查到期项，走同一条任务管线。
- 连接器：`GET/POST/DELETE /api/mirror/connectors`；HTTPS MCP URL，支持 Bearer / OAuth client_credentials / 自定义 headers；按用户生成 per-user patch；内置 `mcp-browser`。
- 调度器 prompt：到期任务用 `[排定任務] ` 前缀，复用 `tenantRegistry.dshSessionFor(ctx)`。

### 1.4 产出 / 分享 / 平台

- 媒体库：`GET/POST/DELETE /api/mirror/library`；kind ∈ `document | file | capture | style`；任务最终答复自动入库（`kind:'document'`）。
- 分享页：`POST /api/mirror/share` 生成 24 位 hex id；`GET /share/:id` 无鉴权只读 HTML，文本转义 + CSP。
- 多用户 / 多租户隔离：`X-User-Id` + `X-Tenant-Id`；可选账号密码登录（v3.5d）；每用户 DSH 会话 / 工作区 / 连接器 / 记忆 / 技能 / 库独立。
- 账号与工作区：前端多账号切换、删除账号（含工作区清理）、每账号会话与状态快照。
- 任务列表：`GET /api/mirror/tasks?conversationId=`（内存 registry，按会话保留，带事件类型日志）。
- 活动页 / 桌面右侧活动面板：显示真实会话与操作记录。
- 网关静态托管 `web/`，零构建 ES Module，无 `innerHTML` / `eval`；后端零 npm 依赖。

> 一句话总结：**“能跑、能看、能停、能审”已经具备；“能计划、能产出、能续、能通知、能复用”还缺。**

---

## 2. 竞品功能矩阵

图例：**✓** 公开可用的核心能力；**◐** 部分 / 受限 / 仅特定套餐或需配置；**—** 未见公开支持；**?** 信息不足 / 未核实。
只列 2025-01 至 2026-12 的公开信息；最后一行为 MioAgent v3.5 对照。

### 2.1 交互、记忆、产出

| 产品 | 计划预览 / 可编辑计划 | 中途插话 / 暂停 / 接管 | 敏感动作审批 | 跨会话记忆（可编辑） | 项目 / 空间（文件+指令） | 产出物（文档/表/PPT/网页） | 技能 / 可复用流程 | 多智能体 / 并行 |
|---|---|---|---|---|---|---|---|---|
| ChatGPT Agent（含 Operator 能力） | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | — |
| ChatGPT Work / Codex（2026） | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ◐ |
| Claude Chat（Artifacts / Projects / Skills） | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ |
| Claude Code | ✓ | ✓ | ✓ | ✓ | ✓ | ✓（文件） | ✓ | ✓ |
| Claude Cowork（2026） | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Gemini App（Deep Research / Canvas / Gems / Scheduled） | ◐ | ✓ | ◐ | ✓ | ◐ | ✓ | ✓（Gems） | ◐ |
| Gemini Agent（2026-12，个人版） | ◐ | ✓ | ◐ | ✓ | ◐ | ✓ | ✓ | ✓ |
| Manus（含 Wide Research / 2.0） | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Perplexity（Comet / Deep Research / Tasks） | ◐ | ✓ | ◐ | ✓ | ✓（Spaces） | ✓ | ◐ | ◐ |
| Cursor | ✓ | ✓ | ✓ | ✓ | ✓ | ✓（代码） | ✓ | ✓（8 并行） |
| Microsoft Copilot / Copilot Studio | ◐ | ✓ | ✓ | ✓ | ◐ | ✓（Office） | ✓ | ✓ |
| Notion AI（3.0 / Custom Agents） | ◐ | ✓ | ◐ | ✓ | ✓ | ✓（页面/数据库） | ✓ | ✓ |
| Genspark | ◐ | ✓ | ◐ | ✓ | ◐ | ✓（Slides/Sheets/Docs） | ◐ | ✓（MoA） |
| Fellou | ◐ | ✓ | ◐ | ✓ | ◐ | ✓ | ✓（工作流） | ◐ |
| Browser Use | ◐ | ✓ | ◐ | ◐（Profiles） | — | ◐ | ◐ | ✓ |
| Devin | ✓ | ✓ | ✓ | ✓（Knowledge） | ✓ | ✓（PR / 文件） | ✓（Playbooks） | ✓ |
| Lovable | ◐ | ✓ | ◐ | ✓ | ✓ | ✓（应用） | ◐ | ◐ |
| v0 | ◐ | ✓ | ◐ | ◐ | ✓ | ✓（UI） | ◐ | ◐ |
| **MioAgent v3.5** | **—** | **◐** | **✓** | **✓（手动）** | **—** | **◐（仅文本）** | **◐（仅 prompt）** | **—（仅提示）** |

### 2.2 触发、浏览器、协作、商业化

| 产品 | 定时 / 事件触发 | Webhook / API | @提及 / 上下文引用 | 语音 | 分享 / 协作 | 多标签页 | 下载 / 上传 | 登录态复用 | 通知 / 收件箱 | 用量 / 配额 |
|---|---|---|---|---|---|---|---|---|---|---|
| ChatGPT Agent（含 Operator 能力） | ✓（定时复跑） | ◐（Work webhook） | ◐ | ✓ | ✓ | ◐ | ✓ | ✓（接管登录） | ✓（手机通知） | ✓（40/400 条/月） |
| ChatGPT Work / Codex（2026） | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ✓ |
| Claude Chat（Artifacts / Projects / Skills） | ✓（Cowork） | — | ✓ | ✓ | ✓ | — | ✓ | ◐（Cowork 导入 cookies） | ✓ | ✓ |
| Claude Code | ◐（hooks/CI） | ✓（hooks） | ✓ | — | ✓（插件/团队） | — | ✓ | — | ◐ | ✓ |
| Claude Cowork（2026） | ✓（任意频率） | — | ◐ | ✓ | ✓ | ?（内置浏览器） | ✓ | ✓（导入 cookies） | ✓（什么完成/什么等你） | ✓ |
| Gemini App | ✓（Scheduled Actions / Tasks） | — | ✓ | ✓ | ✓ | ◐ | ◐ | ◐ | ✓ | ✓ |
| Gemini Agent（2026-12） | ✓ | ◐ | ◐ | ✓ | ◐ | ✓（电脑操控） | ✓ | ◐ | ✓（主动消息） | ✓ |
| Manus（含 Wide Research / 2.0） | ✓（事件触发） | ◐ | ◐ | ◐ | ✓ | ◐ | ✓ | ✓（Browser Operator 用本地浏览器） | ✓（Cue） | ✓（credits） |
| Perplexity（Comet / Deep Research / Tasks） | ✓（Tasks） | — | ◐ | ✓ | ✓（Pages） | ◐（跨标签页上下文） | ◐ | ✓（Comet 本地浏览器） | ✓ | ✓ |
| Cursor | ◐ | ✓ | ✓ | ✓ | ✓ | ◐（Browser 工具） | ✓ | — | ✓ | ✓ |
| Microsoft Copilot / Copilot Studio | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | ✓（M365） | ✓ | ✓ |
| Notion AI（3.0 / Custom Agents） | ✓ | ✓ | ✓ | ◐ | ✓ | — | ✓ | ✓（连接器） | ✓ | ✓（credits） |
| Genspark | ◐ | — | ◐ | ✓（电话） | ✓ | ◐ | ✓ | ◐ | ✓ | ✓ |
| Fellou | ◐ | ◐（工作流） | — | ◐ | ✓（Agent Store） | ✓ | ✓ | ✓（本地浏览器） | ◐ | ✓ |
| Browser Use | ◐ | ✓（Webhooks） | — | — | ◐（live URL） | ◐ | ✓ | ✓（Persistent Profiles） | ◐ | ✓ |
| Devin | ✓（scheduled / trigger） | ✓ | ✓（@Devin） | — | ✓（Slack/Teams） | ◐ | ✓ | ✓（Secrets） | ✓ | ✓（ACU / Budgets） |
| Lovable | — | — | ✓ | — | ✓ | — | ✓ | ✓（集成） | ✓ | ✓ |
| v0 | — | — | ✓ | — | ✓ | — | ✓ | ◐ | ✓ | ✓ |
| **MioAgent v3.5** | **✓（仅时间）** | **—** | **◐（纯文本）** | **◐（仅输入）** | **◐（只读快照）** | **—** | **◐（仅用户上传）** | **◐（全局 seed）** | **—（仅 toast）** | **—** |

### 2.3 矩阵读法（对我们最有用的三个空位）

1. **“计划预览”整列几乎全 ✓，只有我们 —。** 这是我们与主流产品最显眼的交互差距，而且实现成本最低。
2. **“通知 / 收件箱”整列几乎全 ✓，只有我们 —。** 排定任务、长任务、审批都缺一个“回来告诉我”的闭环。
3. **“产出物”整列几乎全 ✓，我们只有文本。** 我们的媒体库已经预留了 `file / capture` kind 和 `url` 字段，但没人往里写文件——基础设施是现成的。

---

## 3. 值得抄的功能 Top 12

> 工作量口径：**S** ≤ 1 人日；**M** 2–4 人日；**L** ≥ 5 人日（按本仓库单人代理估算）。
> 优先级口径：**P0** 下一版必须；**P1** 下下版；**P2** 有余力再做。
> 每条都给出“我们落地”的具体文件 / 接口；新增模块请沿用现有 `mirror-gateway/.data/*.json` + 临时文件 rename 的原子写风格。

---

### 3.1 计划预览与可编辑计划（Plan Mode）

**谁在做**
- Manus Plan Mode（2026-07，B 级报道）、Cursor Plan Mode（官方 changelog 的 “Plan Mode in Background”）、Claude Code plan mode / `exit_plan_mode`（DSH 基础包已带 `dsh-plan-mode`）、Claude Cowork（官方：“shows its plan and waits for your approval before anything significant”）、Devin（官方：“Understand and plan”）、Microsoft Copilot Plan mode。
- 这已经是 2025–2026 所有 agent 产品的默认交互：**先给计划，再动手**。

**为什么好**
- 浏览器任务每一步都贵（开页、点击、等待），计划阶段纠偏的成本远低于执行阶段。
- 计划本身就是进度条：用户随时知道“现在到第几步”。
- 与我们的“诚实原则”一致：先声明要查什么，再汇报查到了什么，避免“查不到还硬编”。
- 我们已有 `todo_write` 工具（DSH 基础包 `dsh-tool-todo`），只是现在被当普通 tool step 渲染，**零新增工具成本**。

**我们落地**
1. **先接 `todo_write`（S）**
   - `mirror-gateway/server.js` 的 `buildPromptPrefix(ctx, task)`（约 909 行）加一段 `[计划]`：`在动手前先用 todo_write 写下 3–8 步可执行计划；每完成一步更新 todo_write 的 status；不要一次列超过 8 步。`
   - `mirror-gateway/agent-core/event-stream.js` 新增导出 `normalizePlanEvent(raw, ctx)`：当 `raw.type === 'tool_call' && raw.tool === 'todo_write'` 时，返回 `{type:'agent.plan', taskId, todos: raw.input.todos}`（输入形状是 `{todos:[{content,status}]}`，status ∈ `pending|in_progress|completed`）。
   - `mirror-gateway/server.js` 的 `runTaskInBackground` 的 `onEvent` 里，在 `normalizeEvent` 之后追加 `const planEvent = core.normalizePlanEvent?.(raw, {...}); if (planEvent) broadcastTaskEvent(planEvent);`。**不要改 `normalizeEvent` 的单事件返回契约**，避免影响现有测试。
   - `web/js/app.js` 的 `handleServerMessage` 加 `case 'agent.plan'`：state 存 `plans[taskId]`；`web/js/components/chat-stream.js` 在 run-group 上方渲染 `.plan-card`（勾选 / 进行中 / 待办 + “3/7” 进度），CSS 放 `web/css/v35e.css`。
2. **“先计划后执行”可选模式（M）**
   - `POST /api/mirror/tasks` body 加 `planMode:'draft'`；`startAgentTask` 把 `task.planMode` 写入；`runTaskInBackground` 的 prompt prefix 换成“只输出 3–8 步计划，不要调用浏览器工具；用编号列表”。
   - 任务结束后把计划文本作为 `task.plan` 返回；前端计划卡出现「批准并执行 / 修改计划」按钮。
   - 批准：`POST /api/mirror/tasks` body 带 `{prompt, plan: <用户编辑后的文本>, planApproved:true}`；`buildPromptPrefix` 加 `[已批准计划]` 段，执行任务直接按计划走。
   - 这多一次模型调用，作为可选开关，默认走 `todo_write` 的轻量方案。
3. **可选：启用 DSH 原生 `exit_plan_mode`（M）**
   - `dsh-base` 已包含 `dsh-plan-mode`，但 headless 是否处于 plan mode 需实测；若可用，`exit_plan_mode` 的输入就是计划 markdown，可直接作为“计划审批卡”的数据源。**先不要依赖它**，`todo_write` 方案更稳。

**工作量**：S（todo_write 解析 + UI）/ M（draft 模式 + 批准执行）
**优先级**：P0
**验收**
- 任意需要浏览器的任务，运行中能看到计划卡与“已完成/总数”进度；`todo_write` 更新时计划卡原地更新，不新增重复工具卡。
- 纯闲聊 / 纯知识问答不出现计划卡（无 `todo_write` 调用）。
- draft 模式下，未批准前不会创建浏览器会话；批准后才出现 `sandbox.request`。

---

### 3.2 任务中控制：暂停 / 继续 / 进度总结 / 澄清提问 / 接管续跑

**谁在做**
- ChatGPT Agent（官方：可随时 interrupt、take over the browser、stop；可 pause、ask for a progress summary、stop and receive partial results；手机通知完成）。
- Claude Cowork（官方：“redirect it if you need to”“stop at any step”“shows its plan and waits for approval”）。
- Claude Code（Esc 中断、执行中排队消息、AskUserQuestion）。
- Manus（pause / resume，B 级）、Gemini Agent（持续线程 + 主动消息，B 级）。

**为什么好**
- 我们现在只有“取消”（丢弃式）和“插话 / 排队”（prompt 级）；用户想“停一下、看一眼、自己操作一步、再继续”时，只能取消重来。
- 长任务（比价、查多城酒店）中途改需求是常态；没有 pause / resume，用户会不敢让它跑长任务。
- 澄清提问能让 agent 在“要哪个城市 / 哪种预算 / 哪个日期”这种关键分叉上先问一句，而不是猜错后浪费 10 分钟。

**我们落地**
1. **真正的暂停 / 继续（M，Linux / WSL）**
   - `mirror-gateway/agent-core/agent-runner.js`：`runAgentTask(opts)` 增加 `opts.control`（对象）。`spawn` 成功后写入：
     ```js
     control.pause = () => child.kill('SIGSTOP');
     control.resume = () => child.kill('SIGCONT');
     control.kill = () => killChild(child);
     control.pid = child.pid;
     ```
     暂停时清掉 `DEFAULT_TIMEOUT_MS` 定时器并记录剩余时间，恢复时重启定时器（否则暂停 5 分钟会被 10 分钟超时杀掉）。
   - `mirror-gateway/server.js`：`startAgentTask` 创建 `task.control = {}` 并传给 `core.runAgentTask({control: task.control})`；新增 `POST /api/mirror/agent/pause` 与 `/api/mirror/agent/resume`，body `{taskId}`；调 `task.control.pause()/resume()`；广播 `agent.phase {phase:'paused'|'browsing'}`。
   - `web/js/app.js`：`handleServerMessage` 接受 `phase:'paused'`；`chat-stream.js` 的任务组头部加暂停 / 继续按钮；`composer.js` 的停止按钮保持“取消”。
   - Windows 宿主不支持 SIGSTOP 时降级为“取消 + 续跑”（见下），并在 UI 提示。
2. **取消后续跑（S，兜底）**
   - `POST /api/mirror/tasks` body 加 `resumeTaskId`；`startAgentTask` 记录 `task.resumeOf`；`buildPromptPrefix` 加 `[续跑]`：`上一个任务被用户暂停，已完成步骤：<step titles>；请从中断处继续，不要重复已完成操作。`
   - 复用现有 DSH 会话（`task.dshSessionId` 已持久化）；**需实测**：`handleAgentCancel` 后 DSH 是否已把会话写盘；若没有，补 `SIGTERM` 前的优雅退出或改用 SIGSTOP 方案。
3. **进度总结（S）**
   - v1 前端即可：当前 step 标题 + 已用时间 + 已完成 / 总步数（数据都在 `state.steps`）。
   - v2 可选 `POST /api/mirror/tasks/:id/summary`：不启动浏览器，用一个无工具 DSH 调用，把 step titles + 最近一段文本压成 3 行摘要；成本低但要多一次模型调用。
4. **澄清提问（M）**
   - DSH 自带 `ask_user_question`（`dsh-tool-ask-user`）需要 UI 侧的 `userQuestions` provider；headless 未挂载，不要直接指望它。
   - 在 `dsh-standalone/mcp-browser/server.js` 新增 MCP 工具 `ask_user`（避开与 DSH 内置同名），输入 `{questions:[{id,question,header?,options?:[{label,description}],multi_select?}]}`；它 `POST /api/mirror/questions`（带 `MUSE_USER_ID / MUSE_TENANT_ID / MUSE_CONVERSATION_ID` 环境变量）并阻塞等待。
   - 新增 `mirror-gateway/questions/store.js`：pending Promise + 超时（120s）；`GET/POST /api/mirror/questions`；`POST /api/mirror/questions/:id/answer`；gateway 广播 `question.required`。
   - `web/js/components/chat-stream.js` 渲染问题卡（单选 / 多选 / 自定义输入）；答案回传后 MCP 工具返回 `{answers:[{id,selected,custom}]}`，与 DSH 内置 schema 保持一致。
   - 超时返回“用户未回答，请按最佳判断继续，并在最终答复说明假设”，不能挂死。
5. **接管续跑（S）**
   - 现有 `POST /api/mirror/sessions/:id/control {owner:'human'}` 已能接管；在任务组头部加「我接管一下」按钮：切 owner=human + 显示“完成后点继续”。
   - 继续时：若任务在暂停态，`SIGCONT`；若任务已结束，走 `resumeTaskId`，agent 重新 `browser_extract_page` 读当前页面再继续。

**工作量**：M（暂停 / 继续 + 澄清提问）；进度总结与接管续跑为 S
**优先级**：P0（暂停 / 继续 / 接管续跑）；P1（澄清提问）
**验收**
- 暂停后页面仍可接管；10 分钟内点继续，任务从原位置继续，不重复已完成的浏览器步骤。
- 暂停超过原超时时间不会被误杀；取消后 `resumeTaskId` 能接上（或明确提示不可续）。
- 澄清提问卡 30 秒内可答；不答超时后任务继续且最终答复说明假设。
- 接管后 agent 恢复时看到的是用户操作后的页面，而不是旧页面缓存。

---

### 3.3 审批升级：记住选择（站点 / 动作级）+ Watch Mode + 审批收件箱

**谁在做**
- ChatGPT Agent（官方：explicit user confirmation；critical tasks 需要 active supervision 的 “Watch Mode”；secure browser takeover；一键删除全部浏览数据并登出所有站点）。
- Claude Cowork（官方：permissions 开启后“shows its plan and waits for your approval before anything significant”；删除文件需要批准）。
- Perplexity Comet Enterprise（browser approvals、block domains）、Cursor（allowlist / sandbox）、Claude Code（权限档位）。
- 核心不是“有没有审批”，而是**审批的粒度与记忆**。

**为什么好**
- 我们现在的 `scope` 只有 `once` 和 `task`（`handleApproval` 只接受这两个）；用户每次填表 / 登录 / 提交都要点，长任务会被打断。
- 没有“这个站点以后都允许填写”与“这个动作永远要问我”的区分；也没有集中审批收件箱。
- Watch Mode 是高风险动作的最后一道闸：邮件 / 支付 / 删除类操作必须有人在看。

**我们落地**
1. **扩展 scope（M）**
   - `mirror-gateway/server.js` 的 `handleApproval`（约 652 行）：scope 枚举从 `once|task` 扩到 `once|task|site|action|always`；`site` 从 `approval.url` 解析 origin，`action` 取动作类型。
   - `mirror-gateway/approval-store.js` 的 `markDecided` 已保存 `scope`，无需大改；新增 `mirror-gateway/approvals/store.js`（`.data/approvals.json`，按 tenant+user）：`{scope, origin, action, decision, createdAt, expiresAt}`。
   - **桥接端也要改**：`dsh-standalone/bridge/sentinel-hook.js` 的 scope 校验（约 952 行）目前只接受 `once|task`；新增 `site|action|always`，并在 `_grantTask` 之外增加 `_grantScope`。这是跨模块改动，需要与 lead 确认。
   - `handleApproval` 先查 allowlist：命中直接 `approve`（记录 `decidedBy:'policy'`），不弹卡；命中 deny 规则直接拒绝。
2. **Watch Mode（S）**
   - 新增 `mirror-gateway/preferences/store.js`（或暂存到 memory 对象的 `watchMode` 字段）；默认关闭。
   - 开启后：L2 永远人工；隐藏“本任务自动批准”；审批卡在页面不可见时 60 秒自动过期；任务头部显示“监控中”徽标。
   - 前端读取 `GET /api/mirror/preferences`；`sandbox-card.js` / `chat-stream.js` 的审批卡按此渲染。
3. **审批收件箱（S，和 3.9 的通知共用）**
   - `GET /api/mirror/approvals?status=pending`：从 `approvalStore` 读 pending；持久化一份到 inbox（见 3.9）。
   - 侧栏“收件箱”页同时列出 pending 审批 + 任务完成 + 排定结果；点击跳转对应会话。
   - 设置页可查看 / 删除 allowlist 条目（“已记住的允许”）。
4. **审批文案与证据（S）**
   - 审批卡增加“将要在哪个站点做什么动作”的 origin + 当前 URL + 动作类型；把 `approval.url` 显示成可点击链接（只允许 http/https）。
   - 与 3.4 的证据链打通：审批时附上当前截图缩略图。

**工作量**：M
**优先级**：P1
**验收**
- scope=site 批准后，同站点同类动作不再弹卡；换一个站点仍弹。
- allowlist 在设置中可见、可删除；删除后重新弹卡。
- Watch Mode 下没有“本任务自动批准”，页面不可见时审批会自动过期。
- 审批收件箱能看到 pending 审批并跳转。

---

### 3.4 交付物 Artifacts：文件预览 / 下载 / 编辑 / 证据链

**谁在做**
- Claude Artifacts（官方：Docs / Slides / Design / Data / Sheets / Whiteboards / Motion；在对话旁打开、可直接编辑、可分享、可导出；Artifacts 页集中管理）。
- ChatGPT Agent（官方：deliver editable slideshows and spreadsheets；download a file → terminal 处理 → visual browser 查看）。
- Gemini Canvas、Manus files、Genspark Slides/Sheets/Docs、Perplexity reports（B 级）。
- 这是“从回答到交付”的分水岭：用户要的是能打开、能改、能发的文件，不是一段文字。

**为什么好**
- 我们现在 `runTaskInBackground` 只把 `result.finalText` 以 `kind:'document'` 存进 `libraryStore`（`mirror-gateway/server.js` 约 1085 行末尾）；没有文件、没有预览、不能编辑 / 导出。
- 我们的 `library` 已经有 `file / capture` kind 和 `url` 字段，但没有任何代码往里写文件——基础设施是现成的。
- 我们强调“真实页面、可核验”，但截图 / 下载 / URL 没有挂到最终答复上；证据链是空的。

**我们落地**
1. **交付物登记（M）**
   - 在 `dsh-standalone/mcp-browser/server.js` 增加 `present` 工具（或通过 per-user patch 启用 `@deepseek-ai/dsh-tool-present`；注意 `dsh-base` 默认没有挂载它，`dsh-sdk-app` 有）。输入形状：`{files:[{path,description?}]}`，最多 4 个。
   - `mirror-gateway/agent-core/event-stream.js` 新增 `normalizeArtifactEvent(raw, ctx)`：识别 `raw.type === 'tool_call' && raw.tool === 'present'`，把 `raw.input.files` 映射为 `{path,name,mime,size}`；`runTaskInBackground` 广播 `artifact.created {taskId, files}`。
   - 新增 `mirror-gateway/artifacts/store.js`：`{id, path, name, mime, size, createdAt, conversationId}`；`id → path` 映射持久化，**不要把用户可传的路径直接拼进 URL**。
   - `GET /api/mirror/artifacts?conversationId=`（列表）；`GET /api/mirror/artifacts/:id`（鉴权 + 租户隔离 + `Content-Disposition`）；`DELETE /api/mirror/artifacts/:id`（删除登记，是否删文件由设置决定）。
   - 路径校验：`path.resolve` 后必须位于 `stableWorkspace(userId, conversationId)` 内；`fs.realpath` 防符号链接越权；拒绝 `..`。
2. **预览（M）**
   - 新增 `web/js/components/artifact-view.js`：对话旁侧栏 / 弹层；Markdown 复用 `web/js/utils/markdown.js`；CSV / TSV 用纯 DOM 表格；图片用同源 blob URL；`docx / pptx / xlsx` 先提供下载，后续接 Univer 预览（DSH 已有 univer 技能）。
   - HTML / JS 产物一律 `sandbox="allow-scripts"` 且**不加 `allow-same-origin`**，并加 CSP；或者只提供下载，不在同源 iframe 打开。
   - MIME 白名单：`text/markdown, text/plain, text/csv, application/json, image/png, image/jpeg, image/webp, application/pdf, ...`；未知类型一律 `application/octet-stream` + 下载。
3. **证据链（M）**
   - `browser_screenshot` 的 MCP 处理：目前拿到 base64 后只返回元数据；改为同时写到工作区 `evidence/<taskId>/<n>.jpg`（在 `agent-runner` 的 env 里加 `MUSE_WORKSPACE`，MCP server 从 env 读），并 `POST /api/mirror/artifacts/evidence` 登记。
   - `runTaskInBackground` 结束时把 evidence 文件挂到 `libraryStore.add({kind:'capture', ...})`；最终答复气泡下方显示“证据”折叠条：来源 URL + 截图缩略图 + 时间。
   - 这直接强化我们的差异化：**每条结论都能点回真实页面和截图**。
4. **编辑 / 导出（L，可后置）**
   - v1 只做下载 / 复制 / 重新生成；v2 在 artifact 面板内编辑 Markdown / CSV，`PUT /api/mirror/artifacts/:id` 写回工作区并递增版本号；导出走 `Content-Disposition`。

**工作量**：L（MVP：登记 + 下载 + 证据截图 = M；预览 + 编辑 = L）
**优先级**：P0（MVP）
**验收**
- agent 产出的 `.md / .csv / .png` 能在对话旁预览并下载；`.docx / .pptx` 至少能下载。
- 路径越权返回 403；HTML 产物不在同源执行脚本。
- 每条最终答复（若任务打开过网页）带来源 URL + 至少一张证据截图；截图可在库中按 `capture` 筛选。
- 产物文件出现在媒体库，kind 正确，按用户隔离。

---

### 3.5 Projects / 项目空间（文件 + 指令 + 记忆 + 连接器）

**谁在做**
- Claude Projects（官方：每个项目有自己的知识库 / 指令 / 项目记忆；新版 beta 是“一个项目 = 一个对话，云端并行线程，Claude 告诉你什么完成、什么等你”；团队版可 view / edit 共享）。
- ChatGPT Projects、Manus Projects、Perplexity Spaces、Notion 页面 / 数据库。
- 项目是“长期上下文”的容器，比“用户级记忆”更符合真实工作。

**为什么好**
- 我们现在记忆 / 技能都挂在用户级，会话是孤立的；用户每次都要重贴资料、重复指令，记忆还会互相污染。
- 一个项目内应共享：项目指令、项目文件、项目记忆、项目连接器；会话只是项目的线程。

**我们落地**
1. **数据模型（M）**
   - 新增 `mirror-gateway/projects/store.js`（`.data/projects.json`，key `tenant\0user`）：`{id,name,description,instructions,files:[{name,path}],memories:[{id,text,createdAt}],skillIds:[],connectorIds:[],createdAt,updatedAt}`。
   - `GET/POST/PATCH/DELETE /api/mirror/projects`；`POST /api/mirror/projects/:id/files` 复用 `uploads/store.js`，保存到 `stableWorkspace(userId, 'project-' + id)/uploads`；`POST /api/mirror/projects/:id/memory`（增）/ `DELETE .../memory/:itemId`。
2. **注入（M）**
   - `POST /api/mirror/tasks` body 加 `projectId`；`startAgentTask` 写入 `task.projectId`；`buildPromptPrefix(ctx, task)` 增加 `[项目]` 段：项目指令 + 项目记忆 + 项目文件清单（绝对路径 + 名称）。
   - 项目记忆与用户记忆的关系参考 Claude：**项目内同时用项目记忆 + 用户记忆；项目间互不可见**。实现上先把项目记忆拼进 prefix，用户记忆照旧；后续再把 `memoryStore` 的 key 加 `projectId` 维度。
   - `task.conversationId` 可继续用现有会话；`conversationId` 与 `projectId` 的归属关系存 `projects` store，前端会话列表按项目分组。
3. **前端（M）**
   - 新增 `web/js/components/projects-page.js`；`desktop-rail.js` 加入口（图标用现有 `folder` / `briefcase`）；项目页显示文件、记忆、指令、关联会话。
   - 新建会话时可选择归属项目；聊天头部显示项目面包屑；项目页“在此项目新建会话”。
4. **分享（可选，见附录 A）**
   - 项目只读分享：`POST /api/mirror/projects/:id/share` 生成 share id；`GET /share/project/:id` 只读页面。

**工作量**：L（MVP：项目指令 + 文件注入 = M）
**优先级**：P1
**验收**
- 项目内新会话自动带项目指令和项目文件；项目间记忆互不可见；删除项目不删除历史会话（或明确提示）。
- 项目文件上传后，agent 能在任务中读取；文件路径在项目工作区内。

---

### 3.6 记忆：自动提取 + 待确认 + 来源 / 编辑 / 遗忘

**谁在做**
- Claude memory（官方细节最完整：按主题自动保存、可查看 / 编辑 / 删除、项目记忆、单次对话关闭、敏感主题默认不存、后台合并重复、引用过去对话带来源、导入 / 导出）。
- ChatGPT memory、Notion Agent 的 personalization page、Cursor memories。
- 关键不是“能不能记”，而是**用户能不能看见、改掉、忘掉**。

**为什么好**
- 我们现在只能手动 `POST /api/mirror/memory/items`；用户不会维护。
- 全自动记忆又必须可审查：记错了、记了敏感信息，用户要能改 / 删 / 导出。
- 我们的任务有完整 `finalText` 和 `steps`，自动提取的原料是现成的。

**我们落地**
1. **条目结构升级（S）**
   - `mirror-gateway/memory/store.js` 的 item 加 `source:{conversationId,taskId,quote}`、`updatedAt`；新增 `PATCH /api/mirror/memory/items/:id`（编辑）；`GET /api/mirror/memory` 返回 source；`DELETE` 已有。
   - 单次对话关闭记忆：`POST /api/mirror/tasks` body 加 `memory:false`；`buildPromptPrefix` 跳过记忆段；任务结束不提取。前端 composer 加一个“记忆”chip（参考 Claude 的 `+` 菜单）。
2. **自动提取（M）**
   - `mirror-gateway/memory/extract.js`（新）：输入 `{prompt, finalText, existingMemories}`，输出 0–3 条候选 `{text, quote, category}`；用一次无工具模型调用（或复用 DSH 的轻量模型）。
   - 在 `runTaskInBackground` 末尾（`libraryStore.add` 之后）调用；候选写入 `memory.suggestions` 并广播 `memory.suggestion {items}`；用户点“记住”→ `POST /api/mirror/memory/items`（带 source）；“忽略”→ 丢弃。
   - 提取失败 / 超时不影响任务结果。
3. **隐私与可迁移（S）**
   - 默认不自动提取敏感类别（健康、财务、证件、政治、宗教、性取向等）；设置里显式开启“允许敏感记忆”后才提取。
   - `GET /api/mirror/memory/export` 导出 JSON；`POST /api/mirror/memory/import` 导入（参考 Claude 的导入 / 导出）。
   - 记忆条数上限已有 50；导出 / 导入注意去重。
4. **来源与引用（S）**
   - 记忆条目显示“来自哪个会话 / 哪句话”；点击跳转会话。
   - 最终答复里若引用了记忆，可在气泡下方显示“使用了 2 条记忆”chip（可选）。
5. **后台合并重复（P2，可后置）**
   - 定时 / 任务结束触发：把相似条目合并、把过期信息移到 History；参考 Claude 的后台 review。不要自动新增事实。

**工作量**：M
**优先级**：P1
**验收**
- 任务结束后出现候选记忆；确认后下次任务 prompt 中出现；删除后不再出现；来源可跳转。
- `memory:false` 的任务不使用也不写入记忆。
- 敏感类别默认不提取；开启后才会。
- 导出 / 导入 JSON 不丢条目、不重复。

---

### 3.7 浏览器生产化：下载捕获 / 表单上传 / 多标签页 / 证据截图

**谁在做**
- ChatGPT Agent（官方：download a file from the web, manipulate it by running a command in the terminal, then view the output back in the visual browser）。
- Perplexity Comet（官方：make a price watch dashboard from my open tabs；跨标签页上下文）。
- Claude Cowork（官方：built-in browser 打开站点、填表、完成网页任务；与用户自己的浏览器 / 登录 / 标签页分离）。
- Browser Use（官方：persistent profiles、下载、上传、表单填写、登录自动化）。
- Manus Cloud Computer（B 级）。

**为什么好**
- 我们 10 个浏览器工具没有 tabs / download / upload；真实任务（比价、投简历、下载报表、登录后操作）会卡住。
- 下载文件没有落盘，上传只能靠用户手动；证据截图没有入库。
- 这是浏览器 agent 的“手”是否完整的问题；比“再多几个模型”更影响成功率。

**我们落地**
1. **下载捕获（M）**
   - `mirror-gateway/local-chrome-manager.js` 的 `createSession`（约 668 行）启动 Chrome 时加 `--download-directory` 或在 CDP 连接后 `Browser.setDownloadBehavior {behavior:'allowAndName', downloadPath:<workspace>/downloads}`；需要把 `workspace` 传进 session（`POST /api/mirror/sessions` 或 sandbox.acquire 的 ctx 已有 userId / conversationId）。
   - `dsh-standalone/mcp-browser/server.js` 新增工具 `browser_downloads`：`{action:'list'|'wait', timeoutMs?}`；gateway 内部 action `{type:'downloads'}` 返回最近文件。
   - 任务结束把下载文件 `libraryStore.add({kind:'file', name, mime, size, url})`；前端媒体库可打开 / 下载。
2. **表单上传（M）**
   - MCP 工具 `browser_upload {selector, path}`：gateway internal action → CDP `DOM.enable` + `DOM.getDocument` + `DOM.querySelector` + `DOM.setFileInputFiles`。
   - `path` 必须位于该用户 / 会话工作区内（`uploads/`、`artifacts/`），拒绝任意路径；L1 审批（上传文件可能泄露隐私）。
3. **多标签页（L，先做 list / new / switch）**
   - MCP 工具 `browser_tabs {action:'list'|'new'|'switch'|'close', url?}`；CDP `Target.getTargets`、`Target.createTarget`、`Target.activateTarget`。
   - **关键改造**：`getCdpTarget` 目前取单页；需要改成“当前活动 tab”的 target，screencast / 输入 / 提取都跟随活动 tab。可先做“新标签打开并提取，不要求推流跟随”（M），再做完整多标签（L）。
   - 浏览器卡片顶部显示 tab 条；用户切换时同步 active tab。
4. **证据截图（M）**
   - 见 3.4：`browser_screenshot` 保存 JPEG 到 `evidence/`，登记 `capture`；最终答复挂证据条。
5. **窗口 / 文件对话框（P2）**
   - 下载完成、上传成功、弹窗出现时，agent 能收到明确结果，而不是只看到“点击成功”。这是很多浏览器 agent 的隐藏坑。

**工作量**：M（下载 / 上传）；L（多标签页）
**优先级**：P1（下载 / 上传）；P2（多标签页）
**验收**
- 下载的 CSV / PDF 出现在 library 并可打开；文件落在 `downloads/`，不落到宿主目录。
- 上传 PDF 到网站表单成功；非工作区路径返回 403；上传触发 L1 审批。
- 新标签打开后 `browser_extract_page` 读到新页内容；标签页在浏览器卡片顶部显示。
- 下载 / 上传不会把 base64 塞进模型上下文。

---

### 3.8 登录态 Profiles（站点级登录复用 + 登录助手）

**谁在做**
- Claude Cowork（官方：built-in browser 与用户自己的浏览器 / 登录 / 标签页分离；可 import cookies 保持登录，支持 Chrome / Edge / Firefox）。
- ChatGPT Agent（官方：take over the browser to log in；cookies persist；一键删除全部浏览数据并登出所有站点）。
- Manus Browser Operator（用用户本地浏览器 / 登录态，B 级）、Browser Use（persistent profiles，官方）、Comet（本地浏览器）。
- 登录是浏览器 agent 最大的摩擦；没有登录态，很多任务只能“查公开信息”。

**为什么好**
- 我们现在每个会话是干净 profile（`profileDir = profileRoot/sessionId`），每次都要重新登录。
- `MIRROR_SEED_PROFILE_DIR` 是全局种子，不是按用户 / 站点；多用户会互相污染，也不安全。
- 我们已有“接管浏览器”能力，缺的是“把登录态保存下来，下次复用”。

**我们落地**
1. **Profile store（M）**
   - 新增 `mirror-gateway/profiles/store.js`（`.data/profiles.json`，key `tenant\0user`）：`{id,name,origin,profileDir,lastUsedAt}`；`profileDir` 放 `stableWorkspace(userId, 'profiles')/<id>`，权限 0700。
   - `GET/POST/DELETE /api/mirror/profiles`；`POST /api/mirror/profiles/:id/login`。
2. **会话复用（M）**
   - `POST /api/mirror/sessions` body 加 `profileId`；`LocalChromeManager.createSession` 接受 `profileDir` 参数（不再按 sessionId 新建）；`prepareProfileDir` 复用已有目录。
   - `browser_session_open` 增加 `profileId` 或按 origin 自动匹配；`sandbox.acquire` 透传。
   - 登录助手流程：`POST /api/mirror/profiles/:id/login` → 创建 session + 打开目标站 + 自动 `owner='human'`；用户接管登录后点“保存” → 销毁 session 但保留 profileDir；任务中按 origin 自动匹配 profile。
3. **安全（S）**
   - Profile 目录 0700；不读取 / 不回显 cookie；设置页可删除 profile（删目录）；README 明确“登录态是本机敏感数据”。
   - 提供“清除全部浏览数据”按钮（参考 ChatGPT Agent）：删除所有 profiles + 当前会话 cookie。
4. **与 `MIRROR_SEED_PROFILE_DIR` 的关系**
   - 保留全局 seed 作为兜底；按用户 profile 优先。不要直接把用户 profile 目录暴露给 MCP / 模型。

**工作量**：M
**优先级**：P1
**验收**
- 保存登录后新任务打开同站点无需登录；不同用户 profile 不互通；删除 profile 后回到未登录。
- 登录态文件不出现在 library / 分享页；删除账号时一并清理。

---

### 3.9 通知与收件箱（异步完成 / 审批 / 排定结果）

**谁在做**
- ChatGPT Agent（官方：手机通知任务完成）。
- Claude Cowork（官方：“Claude tells you what's done and what's waiting on you”）。
- Notion agents（完成后通知）、Gemini Agent（主动发消息，B 级）、Devin（Slack / Teams 通知）。
- 任务跑几分钟，用户一定会切走；没有通知就不会回来。

**为什么好**
- 我们的任务只在页面内 toast；用户切走就不知道完成 / 需要审批。
- 排定任务真实到点触发（README 标记“待验证”）也没有结果通知；这是当前最大的“闭环缺口”。
- 审批请求也可能在用户没看页面时过期。

**我们落地**
1. **Inbox store（S）**
   - 新增 `mirror-gateway/inbox/store.js`（`.data/inbox.json`，key `tenant\0user`）：item `{id,type:'task.done'|'task.error'|'approval'|'scheduled'|'memory',taskId,conversationId,title,body,read,createdAt}`。
   - `GET /api/mirror/inbox`、`POST /api/mirror/inbox/:id/read`、`POST /api/mirror/inbox/read-all`。
2. **写入点（S）**
   - `runTaskInBackground` 结束处：task.done / task.error。
   - `handleApproval` 注册时（或 `approvals.onApprovalRequired`）：approval。
   - scheduler tick 起任务时：scheduled（“排定任务已开始”）；结束时再写 task.done。
   - 同时 WS 广播 `inbox.item`，前端即时更新。
3. **前端（S/M）**
   - `web/js/components/muse-header.js` 加铃铛 + 未读角标；`desktop-rail.js` 加“收件箱”入口；新增 `web/js/components/inbox-page.js` 列表（未读 / 全部 / 类型筛选）。
   - `app.js` 监听 `inbox.item`；页面不可见时用 `Notification` API（需用户授权）；点击通知跳到对应会话。
   - 可选 Web Push（service worker + VAPID）放后期；v1 用浏览器 Notification 即可。
4. **设置（S）**
   - 三个开关：完成通知 / 审批通知 / 排定通知；存 `preferences/store.js`。

**工作量**：S/M
**优先级**：P1
**验收**
- 任务完成 1 秒内 inbox 出现未读；审批请求进入 inbox；点击跳转对应会话；刷新后仍在。
- 排定任务触发后也有 inbox 条目（即使当前不在页面）。
- 未授权 Notification 时只显示站内角标，不报错。

---

### 3.10 事件触发 + 入站 / 出站 Webhook（从“定时”到“事件驱动”）

**谁在做**
- ChatGPT Work 的 Scheduled tasks 支持通过 webhook 响应应用变化（2026-08-25，公开报道；来源包括 Gmail、Slack、GitHub PR）。
- Manus 2.0 自动化支持事件触发（B 级）；Notion Custom Agents 支持定时 / 触发；Browser Use webhooks；Devin 支持 scheduled workflows 与 trigger-based automations（官方）。
- 浏览器 agent 最有价值的自动化是“页面变了 / 收到邮件 / 表单提交时跑”，而不只是“每天 8 点跑”。

**为什么好**
- 我们 `scheduler/store.js` 只有 `once / daily / weekly` 时间触发；外部系统无法调用我们。
- 没有出站 webhook，任务完成也无法通知外部系统（Slack / 飞书 / 自建）。

**我们落地**
1. **入站 webhook（M）**
   - 新增 `mirror-gateway/hooks/store.js`：`{id, userId, tenantId, token, promptTemplate, enabled, createdAt}`；token 用随机 32 hex，按用户。
   - `POST /api/mirror/hooks/:token`（不走 `X-User-Id` 鉴权，走 token；请求体 JSON，≤ 64KB）：校验可选 `X-Mio-Signature`（HMAC-SHA256）；`X-Idempotency-Key` 24h 去重；用 `promptTemplate` 渲染 `{{body}}`（只替换字符串，不做模板求值）后 `startAgentTask`；返回 `202 {taskId}`。
   - 速率限制：每 token 每分钟 N 次；超限 429。
   - 安全：token 只显示一次 / 可轮换；日志不打印 token；不允许在 prompt 里注入未转义的系统指令（保持用户可审查）。
2. **出站 webhook（M）**
   - 用户设置 `webhookUrl` + `webhookSecret`；任务完成 / 失败 / 审批时 POST `{event, taskId, conversationId, status, finalText?}`；HMAC 签名；失败重试 3 次（指数退避）；记录 `deliveries`。
   - 安全：只允许 https；解析域名后拒绝私有 IP / 回环 / 云元数据地址（复用浏览器 URL 校验思路）；避免 SSRF。
3. **事件触发（M，可后置）**
   - `scheduler/store.js` 增加 `schedule:{type:'watch', url, intervalMin, prompt, selector?, lastHash?}`；server ticker 用无头 DSH 或直接 CDP 取页面 hash，变化才起任务。
   - 先做“watch 任务 = 排定任务 + prompt 里要求比较上次结果”，避免新浏览器管线。
4. **前端（S）**
   - `scheduled-page.js` 增加“触发方式：定时 / Webhook / 页面变化”；设置页管理 webhook token / URL / 最近投递。

**工作量**：M
**优先级**：P2（入站 webhook 可提到 P1，如果近期要接 Slack / GitHub）
**验收**
- `curl` 带 token 触发任务并出现在会话；重复 `Idempotency-Key` 不重复执行；出站 webhook 收到签名请求；页面变化才触发（无变化不跑）。
- 非法 token / 私有地址 / 超大 body 均被拒绝。

---

### 3.11 多智能体 / 并行研究（Wide Research 的轻量版）

**谁在做**
- Manus Wide Research（官方：系统级并行处理 + 智能体到智能体协作协议；每个子智能体是完整 Manus 实例；首批 100+ 并行）。
- Cursor Multi-Agents（官方：最多 8 个并行，git worktree / 远程机器隔离）。
- Claude Code subagents（官方）、Claude Cowork sub-agents / 并行线程（官方）、Genspark MoA、Devin parallel cloud agents（官方）。
- 我们 prompt 里只提示“可用 subagent”，用户看不到、没有 UI、没有并行调度。

**为什么好**
- 多城市 / 多竞品 / 多来源研究，串行很慢；并行能明显缩短时间。
- 但个人用户不需要 100 个；**3–5 个分支**足够，且受我们 `health.maxSessions` 并发限制约束。

**我们落地**
1. **v1：网关层 fanout（M，不依赖 DSH 子代理）**
   - `POST /api/mirror/tasks/fanout` body `{prompt, branches:[{label, prompt}], concurrency:3}`；gateway 创建 N 个 `startAgentTask`（各自 taskId，可共用 conversationId 或独立 conversationId），每个 prompt 加“你负责分支 X，只查这一个，最后返回要点 + 来源”。
   - 全部完成后起一个聚合任务（无浏览器，读 N 个 finalText）；或前端直接展示 N 个结果 + 合并。
   - UI：`web/js/components/fanout-view.js` 显示 N 个进度卡（每分支独立 phase / 当前 step / 最终文本）；合并答复标注来源分支。
   - 限制：并发受 `MIRROR_MAX_SESSIONS`；每个分支独立浏览器会话，注意成本（见 3.12）。
2. **v2：DSH 子代理事件（L）**
   - `dsh-base` 已含 `dsh-tool-subagent` / `dsh-tool-subagent-control`；在 `normalizeEvent` / 新增 `normalizeSubagentEvent` 识别 `tool_call.tool` 为 subagent 相关，产出 `agent.subagent {parentTaskId, childId, title, status}`；`chat-stream.js` 渲染可折叠树。
   - **需实测**：headless profile 是否启用了 subagent 工具；目前 prompt 提示说“可用”，但未见实际调用记录。
3. **产品约束**
   - 分支数默认 3，最大 5；必须显示成本 / 并发占用；用户可取消单分支或全部。
   - 不要做“固定角色（Manager / Designer / Developer）”的花架子；每个分支都是通用 agent。

**工作量**：M（fanout）/ L（DSH 子代理 UI）
**优先级**：P2
**验收**
- 3 分支并行任务总耗时 < 串行；每分支有独立进度 / 结果；合并答复标注来源分支；超过并发上限返回明确错误。
- 取消一个分支不影响其他分支；全部取消后会话 / 沙盒按现有 TTL 回收。

---

### 3.12 用量计量 + 配额（商业化地基）

**谁在做**
- ChatGPT Agent（官方：Pro 400 条/月，其他付费用户 40 条/月，可加 credits）。
- Manus（免费 300 credits/天；$19 / $39 / $199 三档，B 级）、Notion Custom Agents（按用量计费 / credits，B 级）。
- Devin（ACU 计费；2026-12-14 上线 Outcomes & Budgets，官方）、Claude（Pro / Max / Ultra 用量限制；Cowork 消耗更快，官方）、Perplexity Max $200。
- 我们已有 `tenant / user` 隔离和模型选择，但没有用量 / 成本可见性，无法限流、无法定价。

**我们落地**
1. **计量（S）**
   - DSH `status` 事件的 `step_end` 带 `usage`：`{inputTokens, outputTokens, totalTokens?, cacheReadTokens?, cacheWriteTokens?, reasoningTokens?}`（见 `dsh-headless/src/json-stream.ts`）。
   - `mirror-gateway/agent-core/event-stream.js` 的 `status` 分支目前把 `usage` 塞进 `meta.usage` 的截断字符串；改为同时保留结构化 `usage` 字段（或新增 `usage` 字段，保留原 meta 兼容）。
   - 新增 `mirror-gateway/usage/store.js`（`.data/usage.json`，key `tenant\0user`，按天聚合）：`{date, model, tasks, tokensIn, tokensOut, totalTokens, durationMs, toolCalls}`；`GET /api/mirror/usage?from=&to=`。
   - `runTaskInBackground` 里累计；`toolCalls` 从 `task.step` 事件计数。
2. **配额（S/M）**
   - `mirror-gateway/plans/store.js` 或配置：`{dailyTasks, monthlyTokens, maxConcurrent}`；`startAgentTask` 前检查，超限返回 402 `QUOTA_EXCEEDED` 并广播；任务结束后扣减。
   - 先做“免费版 = 每日 N 次 + 付费版更高”，不接支付；团队版留到有需求。
3. **前端（S）**
   - 设置页“用量”显示今日任务数 / Token / 预估成本；侧栏头像下显示剩余额度。
   - 任务结束时在气泡下显示“本次消耗 X tokens / Y 秒”（可选）。
4. **商业化（P2）**
   - 订阅 / 支付 / 发票不要现在做；先把计量与配额做对，等有真实用户再谈定价。
   - Devin 的 Outcomes & Budgets 思路值得记：给任务设“完成标准 + 预算”，超预算自动停（后续可与 quota 结合）。

**工作量**：S/M
**优先级**：P2
**验收**
- 一次任务后 usage 有记录；超过日配额返回 402；不同用户互不影响。
- 用量数据不包含 prompt / 回答正文（只存计数），避免隐私泄露。

---

## 4. 明确不值得抄的（避免踩坑）

1. **桌面 Computer Use / 操作本机（Claude Cowork、ChatGPT Work、Gemini 电脑操控、Manus 云电脑）**
   - 理由：我们是浏览器沙盒产品，做本机控制会带来权限、隐私、跨平台（Windows / macOS / Linux）、驱动兼容等巨大成本；已有浏览器沙盒 + 接管足够。
   - 替代：只做“本地 Chrome 接管 / 登录态导入”（3.8），不做桌面。

2. **100+ 子代理大规模并发（Manus Wide Research）**
   - 理由：成本、沙盒并发、合并质量都不可控；个人用户不需要。
   - 替代：3–5 个分支的 fanout（3.11）。

3. **常驻主动 Agent：扫邮箱 / 日历并主动发消息（Gemini Agent、ChatGPT Pulse/Dots、Manus Cue）**
   - 理由：需要长期账户授权，隐私与误报风险高；我们的用户心智是“我让它做事”，不是“它替我盯着”。
   - 替代：定时摘要 + 通知（3.9 / 3.10），由用户明确设置。

4. **无审批的自动支付 / 下单 / 发送（任何产品）**
   - 理由：违反我们的 Sentinel 原则和真实世界风险；ChatGPT Agent 也要求 explicit confirmation、Watch Mode。
   - 替代：L2 审批 + Watch Mode（3.3）；支付类永远人工。

5. **Agent 自己的邮箱 / 电话 / 钱包（Manus Cue）**
   - 理由：需要身份、合规、支付资质；离我们的产品定位太远。
   - 替代：连接器（Gmail / Calendar）即可。

6. **“聊天 / 任务”双模式标签（ChatGPT Work 曾分 Chat / Work，2026-12 又合并；Gemini Agent 单独 tab）**
   - 理由：V35 契约明确“不做对话 / 任务双模式”；双入口增加用户认知负担，OpenAI 自己也在合并。
   - 替代：一个输入框 + 自动判断；用“计划卡 / 任务组”区分轻重。

7. **无限记忆 / 自动保存敏感信息**
   - 理由：Claude 默认不保存敏感主题；记错、记了隐私信息无法纠正比不记更糟。
   - 替代：自动提取 + 待确认 + 可编辑 / 删除 / 导出（3.6）。

8. **实时语音对话（Gemini Live / ChatGPT voice）**
   - 理由：音频链路、延迟、成本、回声消除；我们已有语音输入，先把文本链路做好。
   - 替代：语音输入（已有）+ TTS 播报最终答复（S，见附录 A）。

9. **独立 AI 浏览器 / 浏览器扩展（Comet、Atlas、Fellou）**
   - 理由：我们已经有受控浏览器沙盒 + Web 工作台；再造浏览器是重资产。ChatGPT Atlas 也已停运（2026-08 报道，C 级）。
   - 替代：最多提供 Chrome 扩展做“接管本地标签页”，优先级低（附录 A）。

10. **复杂多智能体“角色扮演”（Manager / Designer / Developer）**
    - 理由：容易变成花架子；任务分解应服务于具体任务，不是固定角色。
    - 替代：通用子代理 + 明确分支目标（3.11）。

11. **视频生成 / 游戏开发 / 视频编辑（Manus 2.0 Studio、Genspark video）**
    - 理由：不是我们的核心；成本高、质量难控、与浏览器 agent 定位不符。
    - 替代：文档 / 表格 / 幻灯片 / 网页 / 图片（3.4）。

12. **过早做复杂订阅 / 支付 / 三档定价**
    - 理由：没有用量数据时定价是拍脑袋；先把计量、配额、成本可见性做对（3.12）。
    - 替代：免费版 + 每日额度；付费等真实需求。

13. **企业级 SSO / SCIM / 审计日志（现在）**
    - 理由：个人 / 小团队阶段不需要；会拖慢核心体验。
    - 替代：先做账号隔离、用量、审计事件的最小集。

14. **“技能录制”不做审查直接复用**
    - 理由：录屏 / 录制技能（Claude Cowork 2026-07）很好，但必须让用户命名、编辑、确认；不能自动执行未审查的录制流程。
    - 替代：录制成草稿 → 用户确认 → 存为技能（附录 A）。

---

## 5. 参考 URL 列表

### 5.1 官方原文（A 级）

- OpenAI, *Introducing ChatGPT agent*（2025-07-17）：<https://openai.com/index/introducing-chatgpt-agent/>
  - 关键事实：interrupt / take over / stop；pause、progress summary、partial results；手机通知；定时复跑；takeover login；Watch Mode；40 / 400 条/月。
- OpenAI, *ChatGPT agent System Card*：<https://openai.com/index/chatgpt-agent-system-card/>
- Anthropic, *Introducing Agent Skills*（2025-10-16）：<https://www.anthropic.com/news/skills>
  - 关键事实：Skills 是文件夹（instructions / scripts / resources）；按需加载；跨 Claude apps / Claude Code / API；开放标准（2025-12-18）。
- Anthropic, *Claude Cowork*（产品页，含 2026 更新）：<https://claude.com/blog/cowork-research-preview>
  - 关键事实：shows each step、redirect / stop、shows plan and waits approval、schedule、sub-agents、built-in browser 与用户浏览器 / 登录 / 标签页分离、import cookies、usage limits。
- Anthropic, *What are projects?*：<https://support.claude.com/en/articles/9517075-what-are-projects>
  - 关键事实：项目知识库 / 指令 / 项目记忆；新版一个项目 = 一个对话 + 云端并行线程 + “what's done / what's waiting”；团队共享 view / edit。
- Anthropic, *Use Claude's chat search and memory*：<https://support.claude.com/en/articles/11817273-using-claude-s-memory>
  - 关键事实：自动按主题保存；可查看 / 编辑 / 删除；项目记忆；单次对话关闭；敏感主题默认不存；后台合并；导入 / 导出。
- Anthropic, *What are artifacts and how do I use them?*：<https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them>
  - 关键事实：Docs / Slides / Design / Data / Sheets / Whiteboards / Motion；旁边打开、直接编辑、分享、导出。
- Claude Code, *Checkpointing*：<https://docs.claude.com/en/docs/claude-code/checkpointing>
  - 关键事实：`/rewind`；restore code / conversation；summarize from here；100 个 checkpoint；不替代版本控制。
- Claude Code, *Subagents*：<https://docs.claude.com/en/docs/claude-code/sub-agents>
- Cursor, *New Coding Model and Agent Interface (2.0)*：<https://cursor.com/changelog/2-0>
  - 关键事实：Multi-Agents（8 并行）、Plan Mode in Background、Browser（GA）、Sandboxed Terminals、Team Commands、Voice Mode、Cloud Agents、Hooks。
- Notion, *Introducing Notion 3.0*（2025-09-18）：<https://www.notion.com/blog/introducing-notion-3-0>
  - 关键事实：Agent 可创建文档 / 数据库 / 多步工作流；personalization page；Custom Agents 定时 / 触发 / 团队共享。
- Manus, *Introducing Wide Research*：<https://manus.im/zh-cn/blog/introducing-wide-research>
  - 关键事实：100+ 子智能体并行；每个子智能体是完整 Manus 实例；系统级并行 + agent-to-agent 协作协议。
- Browser Use, *Stealth browser infrastructure for AI agents*：<https://docs.browser-use.com/>
  - 关键事实：cloud Chrome、residential proxies、persistent profiles、live view、hosted agents、CDP。
- Browser Use 官网：<https://browser-use.com/>
- Perplexity, *Comet*：<https://www.perplexity.ai/comet>
  - 关键事实：跨标签页（make a price watch dashboard from my open tabs）；浏览器审批 / 域名控制；企业审计。
- Devin 官网：<https://devin.ai/>
  - 关键事实：@Devin（Slack / Teams）、scheduled workflows、trigger-based automations、parallel cloud agents、Outcomes & Budgets（2026-12-14）。
- Devin, *Outcomes and Budgets*：<https://devin.ai/blog/outcomes-and-budgets>
- Devin, *Devin Bots*：<https://devin.ai/bots>

### 5.2 2026 新品与二手报道（B / C 级，待核实）

- Gemini Agent（2026-12-14 个人版）：<https://baike.baidu.com/item/Gemini/69316825>、<https://www.zhihu.com/question/2116087734351807606>、<https://www.scottharvanek.com/>
- Gemini Scheduled Actions（2025-06 上线）：<https://baijiahao.baidu.com/s?id=1836336173911873645>、<https://www.ithome.com/0/859/009.htm>
- Gemini Tasks（2026-12 免费开放，B 级）：<https://baijiahao.baidu.com/s?id=1883514278960172952>
- ChatGPT Work（2026-07-10）：<https://baike.baidu.com/item/ChatGPT%20Work/68671672>、<https://www.ebrun.com/20260825/698157.shtml>
- ChatGPT Work 的 webhook 事件触发（2026-08-25，C 级）：<https://blog.csdn.net/THE_BULE_BOTTOW/article/details/164119170>
- Manus 2.0（2026-09-28）：<https://baike.baidu.com/item/Manus%202.0/69208160>、<https://36kr.com/p/4004105721090179>
- Manus Plan Mode / Branch（2026-07，C 级）：<https://zhuanlan.zhihu.com/p/2088645364563948085>
- Claude Cowork（2026-01-13）：<https://baike.baidu.com/item/Cowork/67287257>、<https://claude.com/product/cowork>
- Claude Cowork 录制技能（2026-07-21，C 级）：<https://baike.baidu.com/item/Cowork/67287257>
- Notion Custom Agents（3.3，B 级）：<https://baike.baidu.com/item/Notion%20Custom%20Agents/67439683>、<https://sspai.com/post/106982>
- Genspark Super Agent / GenOffice（B 级）：<https://baike.baidu.com/item/Genspark/64563306>、<https://www.genspark.ai/>
- Fellou（2025-04，B 级）：<https://baike.baidu.com/item/Fellou/67334471>
- Perplexity Comet（2025-07，B 级）：<https://baike.baidu.com/item/Comet%E6%B5%8F%E8%A7%88%E5%99%A8/66217383>
- ChatGPT Atlas 停运（2026-08，C 级）：<https://baijiahao.baidu.com/s?id=1873129342904934007>
- Claude Code 功能总结（C 级，含 checkpoints / hooks / subagents / background tasks）：<https://mbd.baidu.com/newspage/data/dtlandingsuper?nid=dt_4142897820687754525>
- Cursor 2.x 更新盘点（C 级）：<https://blog.csdn.net/qq_60735796/article/details/155889986>
- Browser Use 云产品对比（C 级）：<https://blog.csdn.net/monsion/article/details/159917672>

### 5.3 我们自己的事实来源

- `README.md`、`AGENT-FLOW.md`、`V35-CONTRACT.md`、`CONTRACTS.md`（v3.5 节）
- `mirror-gateway/server.js`（路由 / `handleApi` / `buildPromptPrefix` / `startAgentTask` / `runTaskInBackground` / `handleApproval`）
- `mirror-gateway/agent-core/agent-runner.js`、`event-stream.js`
- `mirror-gateway/local-chrome-manager.js`
- `dsh-standalone/mcp-browser/server.js`
- `web/js/app.js`、`web/js/components/*`
- `dsh-standalone/.dsh-runtime/node_modules/@deepseek-ai/`（`dsh-base`、`dsh-tool-todo`、`dsh-plan-mode`、`dsh-tool-present`、`dsh-tool-ask-user`、`dsh-tool-subagent`）

---

## 附录 A：其他值得排期、但未进 Top 12 的候选

| 候选 | 谁在做 | 为什么值得 | 我们落地（文件 / 接口） | 工作量 | 优先级 |
|---|---|---|---|---|---|
| **Deep Research 模式** | Gemini Deep Research、Perplexity Deep Research、Manus Wide Research、ChatGPT deep research | 研究计划 + 多轮检索 + 引用报告，是“浏览器 agent”最自然的杀手场景；我们已有浏览器 + 思考链，只缺“模式化”。 | `POST /api/mirror/tasks` body `mode:'research'`；prompt prefix 要求先 `todo_write` 计划、至少 N 次检索、每条结论附 URL、最后生成 `report.md`；配合 3.1 / 3.4。 | S/M | P1 |
| **Skills 2.0：SKILL.md + 文件 + 版本 + 分享** | Claude Agent Skills（开放标准）、Manus Skills / Project Skills、Devin Playbooks、Fellou Agent Store | 我们的技能只是 prompt 文本，不能带脚本 / 资源 / 版本，也不能分享。 | `mirror-gateway/skills/store.js` 加 `files:[{name,content}]`、`version`、`source`；`POST /api/mirror/skills/from-task` 把一次成功任务的 tool_call 序列转成 SKILL.md 草稿；`skills-page.js` 显示文件。 | M | P1 |
| **录制技能（Record a skill）** | Claude Cowork（2026-07 录屏 + 语音）、Fellou 工作流录制 | 让用户“演示一遍”就生成技能，对浏览器 agent 特别有杀伤力；必须可编辑、可审查。 | 在浏览器卡片加“录制”按钮，记录 `control.changed` / 用户鼠标键盘事件（已有 input-bridge）→ 生成 `steps` 草稿 → `POST /api/mirror/skills`；不自动执行。 | M | P2 |
| **分享 / 协作升级** | Claude Projects 团队共享、ChatGPT 分享链接、Manus share、Notion 协作、Cursor Team Commands | 我们只有只读快照；缺少权限、过期、可续聊、项目级分享。 | `share/store.js` 加 `expiresAt / allowContinue / password`；`GET /share/:id` 支持“复制为我的会话”；`POST /api/mirror/projects/:id/share`；团队角色后续做。 | S/M | P2 |
| **任务回放 / 检查点（Rewind）** | Claude Code `/rewind`、Cursor checkpoints、Manus Branch | 浏览器任务步骤多，失败后只能重跑；按步回放 / 重试能省大量时间。 | 把 `tenantRegistry` 的 task events 持久化到 `.data/tasks/<taskId>.json`；`POST /api/mirror/tasks/:id/rewind {stepIndex}` 重新起任务并注入“已完成到第 N 步”；UI 在步骤卡加“从这步重试”。 | M | P2 |
| **语音输出 / 播报** | Gemini Live、ChatGPT voice、Cursor Voice Mode | 我们已有语音输入；加 TTS 成本很低，适合“开车 / 做饭时听结果”。 | `web/js/app.js` 用 `speechSynthesis` 播报 finalText；设置里“自动播报”开关；不做到实时双向对话。 | S | P2 |
| **@提及真正绑定上下文** | Claude Projects / Notion `@database` / Cursor `@files` | 我们现在 `@` 只插入纯文本，没有绑定；用户以为 @ 了但模型没看到。 | `composer.js` 选中后存 `{type:'connector'|'skill'|'file', id, name}`；`POST /api/mirror/tasks` body 带 `mentions`；`buildPromptPrefix` 把 mention 对应内容注入。 | S/M | P1 |
| **本地 Chrome 接管（扩展）** | Manus Browser Operator、Claude in Chrome、Comet | 用用户自己的登录态，覆盖“必须登录才能做”的站点；但需要扩展、权限、跨浏览器。 | 先不做扩展；用 3.8 的 profile 导入覆盖 80% 场景。 | L | P2 |
| **连接器 / 插件市场** | Claude plugins marketplace、Cursor Team Commands、Notion integrations | 我们已有连接器；市场能扩大能力，但需要审核 / 版本 / 计费。 | 先做“连接器模板”（内置几个常用 MCP URL + 说明），不做开放市场。 | S/M | P2 |
| **任务“完成标准 + 预算”** | Devin Outcomes & Budgets（2026-12-14） | 让用户给目标而不是步骤；超预算自动停；与 3.12 配额天然结合。 | `POST /api/mirror/tasks` body `{goal, budget:{tokens?, minutes?}}`；`runTaskInBackground` 监控 usage / 时长，超限停止并汇报部分结果。 | M | P2 |

---

## 附录 B：与现有约束的兼容性检查

- **零 npm 依赖**：新增 store 用 `node:fs` / `node:crypto` / `node:path`；HTTP 出站用 Node 24 内置 `fetch`；不引入第三方库。
- **原子写**：沿用 `mirror-gateway/.data/*.json` 的“临时文件 + rename”模式；所有新 store 按 `tenant\0user` 隔离。
- **前端零构建 ES Module**：新组件用 `el()` / `textContent`；禁止 `innerHTML` / `eval` / `new Function`；URL 只允许 http/https。
- **路径安全**：artifacts / uploads / profiles 一律限制在 `stableWorkspace(userId, conversationId)` 内；`realpath` 校验；拒绝 `..`。
- **HTML 产物**：sandbox iframe（无 `allow-same-origin`）+ CSP；或只允许下载。
- **多租户**：新 store 全部带 `tenantId` / `userId`；inbox / usage / profiles / hooks 不可跨用户读取。
- **审批**：下载 / 上传 / 新站点登录 / 外发 webhook 都应走 L1 或显式确认；支付类永远 L2。
- **不改的文件**：本文件不修改 `CONTRACTS.md` / `README.md` / `AGENT-FLOW.md` / `V35-CONTRACT.md`；新功能落地后由 lead 统一更新。
- **测试**：每个新 JS 需 `node --check`；新 API 走现有 `.lead-chrome-test/v35-*.mjs` 模式补冒烟脚本；真实端到端按仓库“诚实原则”标注“待验证”。

---

## 附录 C：建议的 v3.6 切片（给 lead 排期用）

**Sprint 1（1–2 周，先补闭环）**
1. 3.1 `todo_write` 计划卡（S）
2. 3.2 暂停 / 继续 / 接管续跑（M）
3. 3.4 Artifacts MVP：`present` + 下载 + 证据截图（M）
4. 3.9 通知 / 收件箱（S/M）
5. 3.12 用量计量（S）

**Sprint 2（2–4 周，补上下文与安全）**
6. 3.6 记忆自动提取 + 待确认（M）
7. 3.5 Projects MVP：项目指令 + 文件（M）
8. 3.3 审批 scope 扩展 + Watch Mode（M）
9. 3.7 下载 / 上传（M）
10. 3.8 登录态 profiles（M）

**Sprint 3（有余力）**
11. 3.10 入站 / 出站 webhook（M）
12. 3.11 fanout 并行研究（M）
13. 3.2 澄清提问（M）
14. 3.7 多标签页（L）
15. 附录 A 的 Deep Research / Skills 2.0 / 分享升级 / 回放（按反馈选）

**明确不做（本周期）**
- 桌面 Computer Use、100+ 子代理、常驻主动扫邮箱、无审批交易、独立浏览器 / 扩展、支付 / 订阅、企业 SSO / SCIM。

---

*本文件为调研结论，不是契约。所有“待验证”项在真实跑通前不得写成“已支持”。*
