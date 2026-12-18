# CHAT-UX-REDESIGN — 对话与任务执行时间线的状态/结构重构规格

> 调研与写作：2026-12-18 23:40–23:50（Asia/Singapore），子代理 v56-research。
> 代码快照：`git` HEAD `d2a3edd`（含 `a896d94` 对 run-group active 归属的部分修复）。**本文只读分析，没有改任何 `web/js/**`、`web/css/**`、`mirror-gateway/**`、`tests/**` 代码或数据；只新增本文件。**
> 行号以该快照为准；并行代理仍在改 `chat-stream.js` / `app.js`，实施时请以函数名和字段名重新定位（文中同时给出函数名）。
> 证据等级：**[A]** 本机真实安装的产品文件/本仓库源码与文档；**[B]** 官方帮助页/官方发布（已抓取）；**[C]** 未核实。
>
> 相关但不同范围的既有文档：`RESEARCH-v53.md`（运行时诚实收尾、预算、grader）；`MUSE-SIDEBY-SIDE-TEST.md`（只比答案质量，不含本 UI 问题）；`V53-UI-VERIFY.md`（147/147 通过，但 §1 明说「未发送任务」，即没有覆盖真实任务流）。本文只处理「对话 + 任务执行」在聊天流里的时间线与状态展示。

---

## 0. 结论先行

**这不是一句「运行中/已完成」文案的问题，而是三个建模错误叠加：**

1. **组状态没有归属**：`.run-group` 的 `active` 不是从「这一组所属的 task 自己的生命周期」推导的，而是由 **全局 `state.agentPhase` + 任一 `step.status === 'active'`** 拼出来（`web/js/components/chat-stream.js:521,535,892-958`）。取消/插话/断线时工具结果永远不到，旧 step 就永久停在 `active`；此后全局 `agentPhase` 又可能被新任务或旧任务的事件翻转。
2. **轮次没有归属**：所有消息/思考/工具塞进一个按 `seq` 排序的平面流，**任何 message（包括一条流式中的 agent 消息）都会切断 run-group**（`chat-stream.js:910-921`）；`.run-group` 不归属到某条 user 消息。`thinking` 条目连 `taskId` 都没有（`web/js/app.js:407-421` 的 `normalizeThinking` 直接丢弃了它）。重试/插话/多次提交后，旧组和新组只能碰运气按消息边界对齐。
3. **终态没有落到任务上**：`agent.phase` 处理器（`app.js:1958-1991`）完全不看 `message.taskId`，只改两个全局字段 `agentPhase/phaseLabel`；`state.tasks[*].status` 除了提交时写一次 `running` 之外从不更新（`app.js:1807-1819`）。没有「这一任务已成功/失败/取消/超时」的持久记录，UI 只能把非 `active` 一律说成「已完成」。

**用户截图里「上面 运行中（工具 22），下面 已完成（思考 27·工具 42），再下面 已完成（思考 1）」的精确机制（修复前代码）：**

- 「工具 22」那一组里有一个**永远停在 `active` 的旧 step**（常见来源：插话/停止时取消了在途工具，`interjectPrompt` 取消了旧任务但旧 step 不会收到结果，`app.js:2518-2540`；或工具结果事件与调用事件 `stepId` 对不上）→ `current.active = true`（`chat-stream.js:919`）→ 标题「运行中」（`:535`）。
- 它下方的组（属于更新的一次 task 尝试）没有 `active` step；当时全局兜底逻辑是「从后往前找第一个 run-group，遇到 agent 消息就停」（修复前 `chat-stream.js:925-933`）。只要最后一项是**正在流式输出的 agent 消息**，循环在 agent 消息处 `break`，一个组都不会被标 active → 下面所有组都显示「已完成」。
- 于是旧组的 stale active 永远显示「运行中」在上，新组「已完成」在下；任务真正结束后旧的 `active` 仍在（没有终态清理），看起来就是卡死。
- 「已完成（思考 1）」则是**流式消息/阶段回复把连续思考切成了独立小组**；组默认收起，组头只显示 `思考 1` 计数、body 隐藏（`:523,535-538`），所以下面「什么都没有」。

**已落地的部分修复（`a896d94`，23:40）**：用 `group.taskIds` ∪ `activeTaskId` 判断 active，旧任务的组不再被全局 phase 标运行。**但根因还在**，见 §3.3 的 R1–R6（stale active、同任务内多个「运行中」、thinking 无归属、终态缺失、取消/超时不显示、空组/无摘要）。本文的规格是在该提交之上继续做对。

**最小必要改动（P0，详见 §5）**：给每个 task 建 `taskRuns[taskId]` 状态机 → 每条事件带 `taskId`（含 thinking）→ 按 task/user 消息归属分组 → 只有「活动任务的**尾部未闭合组**」可以是 running；completed 组带耗时+活动摘要并收起；终止态单独成行（失败/取消/超时）并可重试。

---

## 1. 参考对象：一流产品怎么做「对话 + 任务执行」

### 1.1 WorkBuddy（本机真实客户端，证据最直接）

本机装有 WorkBuddy AI **5.12.5**（`C:\Program Files\WorkBuddyAI\versions\5.12.5\resources\app.asar`；官网 <https://www.workbuddy.ai/>，博客确认 CodeBuddy 已更名 WorkBuddy Code：<https://www.workbuddy.ai/blog>）。从 asar 的 `renderer/assets/zh-cn-CmUz1G6N.js` 语言包与 `common-*.js` 渲染逻辑中解出以下已发布 UI 文案（**A**）：

| 维度 | WorkBuddy 语言包原文（key） | 对设计的含义 |
|---|---|---|
| 过程折叠头 | `fold.completed`**已完成**；`fold.completedWithDuration`**已完成 {duration}**；`fold.cancelled`**已取消**；`fold.interrupted`**已中断**；`fold.process`**过程消息**；`streamingDuration.label`**已处理 {duration}** | 折叠头不是只有状态，还带**耗时**；状态是四态以上（完成/取消/中断），不是二元 completed/running |
| 推理 | `reasoning.title`**深度思考**；`reasoning.streamingTitle`**深度思考中**；`chat.loadingText`**思考中** | 运行中文案是「…中」，结束后才是「已…」；单块可折叠 |
| 任务步骤 | `tool.taskSteps.running`**正在执行任务步骤**；`.completed`**任务步骤已完成**；`.failed`**这一步未能完成**；`.cancelled`**已停止处理**；`tool.task.title`**任务**；`tool.task.toolCallsCount`**{count} 个工具调用**；`tool.task.toolsSection`**工具执行情况** | 步骤级四态；工具调用数只是任务卡内明细，不当主状态 |
| 当前动作（不是组标题） | `progress.phase.model_requesting`**等待模型响应**；`progress.phase.tool_executing`**调用工具中**；`.Bash`**正在执行命令**；`.WebSearch`→`waiting_for_permission.WebSearch`**等待搜索网页授权**；`progress.phase.waiting_for_user`**等待回复**；`progress.phase.retrying`**重试中**；`progress.phase.model_streaming.Bash`**正在准备执行命令** | 运行中时只显示**当前一个动作**（phase + 工具名拼出来）；代码 `resolveConversationLoadingText(e,t)` 正是按 `phase → 工具名 → 本地化` 取一句 loading 文案（`common-*.js`） |
| 任务级状态 | `taskStatus.planning.description`**Agent 正在分析任务并制定执行计划**；`taskStatus.working.label`**执行中**；`.description`**Agent 正在执行计划中的步骤**；`taskStatus.pending.label`**等待输入**；`taskStatus.completed.label`**已完成**；`taskStatus.terminated`**异常中断**；`taskStatus.failed`**执行失败** | 一个权威任务状态，带「正在分析/执行计划步骤」描述；UI 从它派生而非逐组猜 |
| 时间线展示偏好 | `settings.conversation.toolDisplay.compactDescription`**只展示正在执行的工具，其余调用收起，可手动展开**；`.detailedDescription`**展示某一阶段的全部工具调用记录，可直接查看** | 默认精简模式：**正在执行的工具**必须可见，其余收起；这是「运行中像活的一样」的关键 |
| 失败/超时 | `automation.error.reason.runTimeout`**任务运行超时已停止，请缩小任务范围后再试。**；`.sessionStuck`**任务长时间未结束，系统已自动停止本次运行。**；`.partialDelivered`**任务执行中断，已完成的内容已保存，可先查看。**；`.retryHint.retry`**如需重试，请告诉我“重试”。** | 超时/卡住/部分交付是独立终态文案，并保留已完成内容、给下一步 |
| 完成统计 | `shareTaskPreview.stats`**{conversations} 轮对话 · {toolCalls} 次工具调用 · {files} 个文件** | 工具次数是**汇总指标**，不是每组的「思考 1」式空信息 |

要点：WorkBuddy 的「WorkBuddy 风格折叠」在本项目里只抄到了**壳**（`.run-group` + 一级/二级折叠，见 `AGENT-FLOW.md:121`、`FEATURE-RESEARCH.md:37`）。它真正成立的是：状态来自任务状态机、运行中显示当前动作、组头显示耗时与完成/取消/中断、精简模式只露正在执行的工具、终止态有独立文案和重试入口。我们目前的实现缺了后面四样。

> 说明：以上是 WorkBuddy 已发布客户端的界面字符串，不是实机截图；本轮未启动/登录 WorkBuddy 桌面端。字符串来源为 asar 内置中文语言包（**A**）。

### 1.2 DeepSeek / DSH 客户端（本机源码文档，用户给了 ~70 分的参照）

本机 `dsh-standalone/.dsh-runtime/node_modules/@deepseek-ai/` 里有完整的 Chat 客户端业务规则文档（**A**，均为中文版）：

- `dsh-client-ui-chat/src/client/conversation-nodes/README.zh.md:31-63` — **一轮对话的显示模型**：用户输入 → 整轮控件 → 过程范围（G1、G2…）→ 阶段回复（回复会**截断二级组，但不属于任何组、也不随过程收起**）→ 最终答案 → 已完成轮次页脚。过程组由「连续的过程行」构成；工具类别变化、工具失败都**不拆组**；只有 Assistant 回复/steering/分隔节点才切组（`:42,46,207-237`）。
- `:87-108` — **整轮折叠状态机**：尚未结束 → 过程保持展开且不能收起；**已停止或失败 → 过程保持展开**；其他已结束轮次 → 过程默认收起；用 **固定时长、取消或失败状态** 的抬头替代实时状态。运行中的 Turn 末尾有 Session 级运行指示（鲸鱼+已用时间），`60min` 用小时，断开重连后按真实开始时间继续（`:106`）。
- `:156-198` — **组标题规则**：已结束组展示按次数排序的前 3 类活动摘要（**不带次数**），如「已读取文件并搜索代码」；运行中的组展示**实时活动类别**，如「正在读取文件」「正在搜索网页」，或「已读取文件并搜索代码，正在思考下一步」；标准模式追加实时详情（工具参数）；零类别→「已完成分析」；**运行中标题至少保留 150ms**。组头显示类别图标和形状随状态变化（悬停变下箭头/展开上箭头）。
- `:114-136` — **四种展示模式**（简洁/标准/详细/完全展开），默认 Desktop=standard / Web=detailed；"运行中轮次直接显示/历史轮次手动开合"，并且「整轮控件/组级折叠加限高（`min(400px, 50vh)`）」。
- `:65,117-125` — **中途输入不折叠**：过程开始后又出现 steering/用户输入，该轮不提供整轮收起，只保留各组自己的开合，顺序为 `G1 → steering → G2 → steering → G3`；本地回显用 keyed 列表，持久消息到达时替换回显不重复挂载。
- `README.zh.md:66` — 模型重试链是流程中的一行 `DisclosureRow`：重试状态 + 次数 + 延迟；**从等待到重试结束都保持「正在重试」，不在两次尝试间闪文案**；结局决定图标（普通/被划掉/警告）。
- `:132` — 已结束组标题与「实时详情偏好」解耦，只有运行中的标题跟偏好变；组头/成员分别订阅，避免每次流式增量重建整组。

DSH 的做法最值得抄的是：**两层折叠 + 归属规则 + 当前活动摘要**。它从不问「全局现在是 running 吗」，而是问「这一轮结束了吗、这个组闭合了吗、这个组里正在跑什么工具」。

### 1.3 其他参照

| 产品 | 做法（证据） | 可抄点 |
|---|---|---|
| Claude | 开启 thinking 时：**"a 'Thinking' indicator with a timer"** + 回复上方一个**可展开**的 "Thinking" 区域；thinking 不完整时明确说明不可用（<https://support.anthropic.com/en/articles/10574485-using-extended-thinking>，**B**） | 一个运行指示+计时器；可展开的独立思考块；失败/不完整有说明 |
| ChatGPT | Deep research：先**生成并展示研究计划**，用户可改后开始；运行中**实时看进度、可随时打断**；完成后报告带 **activity history** 展示研究过程；引用来可核查（<https://help.openai.com/en/articles/10500283-deep-research>，**B**）。ChatGPT 的 agentic tools / Work 支持在对话中使用多步工具、权限确认（<https://help.openai.com/en/articles/11752874-chatgpt-agent>，**B**） | 先计划后执行；运行中可中断；过程留痕（activity history）与最终产物并存 |
| Muse（Meta） | **渐进式披露**：默认只显示头像和一句「researching courses」之类短描述；点开才看完整任务列表，再点进具体任务看步骤/命令/输出；不把思维链铺主界面（`MUSE-RESEARCH.md:89-91`，**B/官方+第三方**）。默认审批对敏感动作停下，可看详情（`MUSE-RESEARCH.md:101-103`） | 一句话当前动作；把细节放到下一层；审批卡保持可见、不折叠 |
| Gemini | 本轮未取到可引用的官方 UI 页面（搜索仅返回无关结果；`support.google.com/gemini` 猜测 URL 均 404），因此**不作为规格依据**，不引用未核实行为（**C**） | — |
| 本仓库自己的 `run-group` | 一级「运行中/已完成」+ 二级 trace；默认收起（`chat-stream.js:521-601,892-1000`） | 骨架可复用；状态/归属/文案/默认展开需重做 |

### 1.4 最值得学的 3 点（最终答复同此）

1. **单一当前动作，而不是每组各猜状态**：WorkBuddy 用 `resolveConversationLoadingText(phase, toolName)` 从「任务阶段+当前工具」得到一句「正在执行命令」；DSH 用「实时活动类别」。运行中的组头/状态行必须来自任务状态机，只有活动任务的尾部组是 running。
2. **两层折叠：轮次（turn）控制过程范围的收合，组控制细节；运行中展开、结束后收起，并带状态+耗时+活动摘要**。阶段回复与最终答案永远可见（DSH `:31-63,87-108`；WorkBuddy `fold.completedWithDuration`）。「思考 27·工具 42」这种裸计数不是有意义的摘要。
3. **"正在重试/已停止/失败/超时/已取消"是明确的状态并带下一步动作，不是 all-or-nothing 的「已完成」**：DSH 重试行保持「正在重试」；WorkBuddy 有 `runTimeout/sessionStuck/partialDelivered/retryHint` 与「异常中断/已中断」折叠头。终止后的旧组不得再显示运行中，部分完成内容保留且可重试。

---

## 2. 我们现状：数据流与问题定位

### 2.1 现状数据流

```
DSH 事件
  └─ mirror-gateway/agent-core/event-stream.js
       tool_call/tool_result → task.step {taskId, stepId, status:'active'|'done'|'failed'}
       thinking → activity.log (见下方注意)
       status(step_*/turn_*) → agent.phase {phase, taskId}
       final → agent.phase {phase:'done'|'error', final:true, taskId}
  └─ app.js 归约
       agent.phase → 只写全局 agentPhase/phaseLabel（忽略 message.taskId）  app.js:1958-1991
       task.step   → ensureTask + steps（按 taskId+stepId 更新；active 无结果则永存） app.js:2227-2271
       task.step   → 若首次出现才写 ts=Date.now()，也不写 finishedAt
       thinking    → normalizeThinking 丢掉 taskId（app.js:407-421），applyThinking 存 thinking[]（按 thoughtId 合并）
       chat.message→ applyAgentMessage（agent 消息带 taskId；流式按 messageId 覆盖/追加）app.js:460-513
       用户提交    → user message {pending:true} + tasks.push({status:'running'}) + activeTaskId + agentPhase='planning'
  └─ chat-stream.js
       buildItems: 所有 message/think/step/approval 按 seq 混排；
                   相邻 think/step 合成 run-group；任何 message/approval 切断当前组（:892-921）
       状态: 旧 runGroupNode 标题 = group.active ? '运行中' : '已完成'（:535）；默认收起（:523）
       附属: syncV38Cards / syncArtifactStrip / syncReceiptCards / syncGraderCards
       渲染: update() 每次 slice 变化都 clear(root) 全量重建（:1218-1250 附近）
```

**注意（需实施前确认的链路）**：当前仓库 `mirror-gateway/agent-core/event-stream.js:122-135` 把 DSH 的 `thinking` 映射成 `activity.log`，全仓 `grep` 也没找到发出 `reasoning/agent.thinking/thinking.delta` 的生产者；但 `web/js/app.js:2213-2224` 明确处理这几种消息，用户截图里也确有「思考 27/思考 1」。说明**线上运行版本/并行改动里有另一条把推理事件送到前端的路径**。无论来源，`normalizeThinking` 丢 `taskId`、事件不带轮次归属是当前代码事实；实施时请一并确认推理事件的 `taskId` 是否透传（若没有，需要补）。

### 2.2 关键状态字段

| 字段 | 位置 | 问题 |
|---|---|---|
| `state.agentPhase` / `phaseLabel` | `app.js:270-271,1958-1991` | 全局单值；忽略 `message.taskId`；旧任务迟到终态会覆盖新任务；`phaseLabel` 可能是上游原始 phase 字符串（event-stream 把 DSH status.phase 原样作 label，:166-174），不是可展示动作 |
| `state.activeTaskId` | 提交时 `app.js:2723` | 只有一个；`syncConversationTasks` 恢复 `:1228-1232`；不记录每条 user 消息与 task 的映射 |
| `state.tasks[]` | `ensureTask app.js:1807-1819`、提交 `:2713-2727` | `status` 创建后不再更新；无 `startedAt/finishedAt/outcome` |
| `state.steps[]` | `app.js:2227-2271` | `status: active` 在取消/断线/无结果时永存；`ts` 是创建时间、无结束时间；`slice(-600)` 跨任务累积，从不按终态清理；持久化到会话快照（`history/saveConversationState`） |
| `state.thinking[]` | `normalizeThinking/app.js:407-421`、`applyThinking:424-442` | 无 `taskId`；空 snapshot 也接受（`:426`）；delta 不更新 ts；`slice(-200)` 跨任务累积 |
| `state.messages[]` agent | `applyAgentMessage app.js:460-513` | 有可选 `taskId`；没有 turn/user-message 关联；`pending` 只用于 user 消息；消息文本流式覆盖 |
| `state.ui.expandedRuns` | `app.js:302`、`toggleRun app.js:4051` | 空对象 = 所有组默认收起；运行组也不自动展开 |
| `state.ui.collapsedTasks` 等 | `app.js:300-302` | 与 run-group 折叠是两套 |
| `state.plans/questions/planReviews/grades/artifacts` | `initialState app.js:252-262` 等 | 都按 taskId/全局堆叠；不在本轮核心但受归属影响（见 §4.11） |
| `RUNNING_PHASES` | `chat-stream.js:864` | `human_control` 不在其中；用户接管时组立刻变「已完成」。`awaiting_approval` 在内，但也没区分「等待你确认」 |
| 默认展开键 | `run-group key = run:${firstSeq}`（`:518-520`） | 用组的首个 seq 做 key；若首成员（如空思考）被过滤/合并，用户的开合状态会错位，应采用稳定 `run:${taskId}:${firstSeq}` 或组 id |

### 2.3 根因逐条

**R1 — 组状态有两个互相污染的来源，且都不是「这一组的任务状态」**（`chat-stream.js:892-958,521-545`）
- `current.active = true` 只要组内有任一 step 的 `status === 'active'`（`:919`）。step 是**过程记录**，不是任务状态；取消/插话（`app.js:2518-2540` 只取消旧任务，旧在途工具不会有 result）/超时/断线/`stepId` 不一致时，该值永不回落。持久化后刷新页面依然「运行中」。
- 全局兜底（修复前）：从后往前找第一个 run-group，遇 `message.role === 'agent'` 就 break（提交前 `:925-933`）。于是 (a) 最后一项是流式 agent 消息时，新任务的组一个都不 active，全部显示「已完成」；(b) 最后一项是 user 消息时，会跨过它给更早的旧组标 active。这正好制造「旧的运行中 + 新的已完成」。
- `a896d94` 后：组按 `taskIds.has(activeTaskId)` 标 active（`:929-958`）。**仍有漏洞**：
  1. 同一活动任务的所有组（即使已被中间 agent 回复/审批切开的已完成组）全部被标「运行中」→ 一个任务出现多个「运行中」；
  2. `taskIds` 为空（legacy/快照，尤其是 thinking-only 组）时仍保留 `current.active` 的 stale 值；
  3. 若 `activeTaskId` 为空而 `agentPhase` 仍 running，带 taskId 的组保留 stale active；
  4. `taskIds` 是集合，若一组里混了多个 task（见 R2），任何匹配即整组 running；`groupTaskId` 仍只取**第一个** taskId（`:867-875`），归属不确定。

**R2 — 没有 turn/user-message 归属，也没有「任务尝试」概念**（`chat-stream.js:892-921,867-875`；`app.js:407-442`）
- 组只按「消息出现」切分；任何 agent 消息（包括中间进度消息、开场白、流式中的第一条）都会切断组；审批卡也会。工具/思考不会传递归属到 user 消息。
- `thinking` 没有 taskId（`normalizeThinking` 字段白名单里没有），所以一个组可以以 task B 的思考开头、以 task A 的工具结尾；ask/plan 卡的宿主 `groupsByTask` 只认每组第一个 taskId（`syncV38Cards`，`:1024` 起），多 task/多次提交时会挂错组。
- 多次提交、重试、插话都是「追加新 task + 追加新事件」；旧组、旧思考、旧 step 全部留在流里（`slice(-600)/(-200)` 只截断尾部，不按轮次清理）。`state.tasks` 保留 40 条但 UI 不消费它的状态。结果：重试后画面里出现旧「运行中」/旧「已完成」和新组并存，且没有「第 N 次尝试」标识来区分。
- 排序完全按 `seq`（`:906`）。`seq` 是客户端到达顺序，不是服务端因果顺序；迟到事件会排到最终答案之后（例如用户看到的末尾「已完成（思考 1）」），也无法在迟到时回到其轮次。

**R3 — 空/无意义组：默认收起 + 裸计数 + 空思考被接受**（`chat-stream.js:521-545,523`；`app.js:424-426`）
- 组默认收起（`ui.expandedRuns` 默认 `{}`，`app.js:302`）；组头只显示「运行中/已完成 + 思考 N · 工具 M」。`runGroupNode` 不渲染任何**摘要/预览**；因此：
  - 只有一个思考的组 → 画面出现一行「已完成 思考 1」，下无内容；
  - 空文本 snapshot 也会被 `applyThinking` 接受（`:426` 只要求 `stream === 'snapshot'`）→ `应用` 出空组；
  - 任务终态后迟到的孤立思考（或终态后新 seq）会被消息边界切成新组，排在最终答案下方 → 用户看到的「下面又是 已完成（思考 1）」。
- 任务已经 done、但没有 agent 回复（或回复为空/被过滤），只剩过程组 → 「已完成」下面没有任何答案，也没有「本轮未生成回答」的说明。
- 全局 `.stream-end`「结束」只在 `hasAgent && !running` 时追加（`:994-1000`），它是**整个会话**的结束标记，不是轮次的收尾；有多个轮次时位置/语义都不对。

**R4 — 终态没有落到任务/步骤上；全局 phase 会被迟到事件覆盖**（`app.js:1958-1991,2227-2271,2518-2540,4021-4035`）
- `agent.phase` 处理器不读 `message.taskId`，收到任何终态都写全局 `agentPhase`/`phaseLabel`，并 `clearPendingUser()`；旧任务的迟到 `done/error` 会在新任务运行中把全局 phase 改成 `done/error`，新任务的组随之掉出 `RUNNING_PHASES`。
- `cancelTask()` 本地直接 `agentPhase='idle'` 并调 `cancelAgent`；旧 step 保留 `active`，也没有记录 task outcome='cancelled'。服务端结束时把取消也映射成 `phase:'error'`（`mirror-gateway/server.js:2213-2220`），前端无法区分「用户取消」和「执行失败」。
- `task.step` 只在 result 到来时更新同一 `(taskId, stepId)`；没有终态补偿（phase 终止时把该 task 仍 active 的 step 收尾/标中断）；`state.tasks` 从不更新终态。
- 错误事件（`app.js` 约 2350-2366 的 `error` 分支）同样只写全局 `agentPhase='error'`；没有按 taskId 记录，也没有「重试」入口。
- `syncReceiptCards`（`chat-stream.js:1140-1165`）和 `syncGraderCards`（`:1177` 起）也只看全局 `agentPhase + activeTaskId` 判断是否隐藏卡片；同一个归属错误（迟到事件会让卡片闪/错任务）。

**R5 — 没有耗时/实时更新；全量重建**（`chat-stream.js:1218-1250,1285`）
- 组里只有 `seq` 计数；没有 startedAt/finishedAt/duration；`update()` 只在 store slice 变化时重建全部 DOM（`clear(root)`），没有 1s 时钟；运行中的 spinner 是唯一动效，所以看起来「卡死」。`expiryTimer`（`:1285`）只处理审批过期，每 20s 一次。
- 因为 `update()` 是整段重建，不能用 setInterval 每秒 `update()` 刷新耗时（会重建 DOM、丢焦点/展开滚动位置）；应在 `syncRunClocks()` 里只改 `[data-run-elapsed]` 文本。
- 另外 `update()` 的 `slices` 只含 `state.agentPhase/activeTaskId`，不含未来 `taskRuns`；**若新增 taskRuns 不加进 slices，UI 不会刷新**（实施注意）。

**R6 — 验证缺口**
- `V53-UI-VERIFY.md` 147/147 通过但 §1 明写「**未发送任务**」；测试套件（`tests/`）没有 `run-group`/`运行中` 相关断言（grep 结果为 0）；本次截图的问题因此完全落在验证盲区。验收必须包含**真实任务事件序列**（或可复现的 fake-DSH/本地 WebSocket 回放）。

---

## 3. Redesign 规格（可直接实施）

### 3.1 核心原则（不变量）

1. **一个 task 只有一个权威状态机**，存在 `state.taskRuns[taskId]`；任何组头/指示器都从它 + 组是否闭合推导。全局 `agentPhase` 仅用于输入框/顶栏的总览，**不再参与任何组的标题**（除非 legacy fallback，且只在 `activeTaskId` 缺失时）。
2. **每个事件都有归属**：所有 step/thinking/agent message 带 `taskId`；task 创建时记录 `userMessageId`（形成轮次）。没有归属的事件不产生 running。
3. **只有活动任务的、尾部未闭合的组可以是 running**。闭合组/终态任务/旧任务永远是终态（done/failed/cancelled/interrupted）。
4. **状态是任务终态的一部分**：失败/取消/超时必须可见、可区分、可重试；不能退化成「已完成」。
5. **过程可折叠，答案和需要用户做决定的卡片永不被折叠**：agent 的阶段回复/最终回答、审批卡/提问卡/计划审查卡保持可见；组默认收起是折叠**过程正文**，不是让一个任务「看起来没内容」。
6. **实时性**：运行中组必须显示当前动作（工具/思考/等待），并显示已用时间；长时间无活动给出提示。

### 3.2 数据模型（`app.js` state 增量）

```js
// 每个任务尝试（taskId 是服务端返回的 task id；重试/插话是新 task）
taskRuns: {
  [taskId]: {
    taskId,
    userMessageId,        // 归属哪条 user 消息 = 轮次 key
    status: 'queued' | 'planning' | 'running' | 'browsing'
          | 'awaiting_approval' | 'cancelling' | 'done' | 'error',
    outcome: null | 'done' | 'failed' | 'cancelled' | 'timeout',
    label: '',            // 当前动作文案（优先从工具/思考推导；phase 标签兜底）
    startedAt: 0,         // 提交时刻 Date.now()
    finishedAt: null,
    lastEventAt: 0,       // 任何 step/thinking/message/phase 更新
    terminal: false,      // 一旦 true，旧事件不得复活状态
    errorCode: '',
    errorText: '',
    currentStepId: '',    // 最近仍在执行的 stepId（仅展示用）
  },
}
taskTurns: { [taskId]: userMessageId },
```

- **写入点**：
  - 提交成功（`sendPrompt`，`app.js:2713-2727`）：`taskTurns[taskId]=userMsgId`；`taskRuns[taskId]={ status:'queued', startedAt: now, lastEventAt: now, ... }`。
  - `agent.phase`（`:1958`）：按 `message.taskId` 找/建 run；更新 `status/label/lastEventAt`；终态设 `terminal/outcome/finishedAt/errorCode/errorText`；**只有 `!taskId || taskId === activeTaskId` 时**才更新全局 `agentPhase/phaseLabel`（legacy 兼容）。取消由本地 `cancelTask` 先标 `outcome:'cancelled'`；服务端 `phase:'error'` 到达时若 `run.terminal` 已 true 则不覆盖成 failed。
  - `task.step`（`:2227`）：新 step 记 `startedAt` 到 step 上（可加 `ts` + `finishedAt` 字段，或只更新 run.lastEventAt）；result 更新时写 `finishedAt`；任何 step 事件更新 run.lastEventAt。若 `run.terminal` 已 true，仍可接受迟到 result 更新 step 内容，但**不得改 run.outcome/状态**；step 的 active 在渲染层按「中断」处理，也可在终态时把 active step 标 `interrupted:true`。
  - `normalizeThinking`（`:407-421`）：返回对象加 `taskId: sanitizeId(raw.taskId, 200) || ''`；`applyThinking` 新建时用 `item.taskId || current.activeTaskId || ''` 兜底；空文本（snapshot 文本 trim 为空）直接 return（修 R3）；delta 更新 `lastEventAt`。
  - `applyAgentMessage`（`:460`）：已有 `taskId`（无 id 路径也有）；接收时补 `run.lastEventAt`；或由调用方（agent.phase/task.step）统一打点。
  - `error` 分支：若 `message.taskId` 或 activeTaskId，写 run `terminal=true, outcome:'failed', errorCode/message`；不再只改全局。
  - `cancelTask`（`:4021-4035`）：当前 taskId 的 run 设 `terminal=true, outcome:'cancelled', finishedAt=now`；`clearPendingUser`；去重后续服务端 error 终态。
  - `interjectPrompt`（`:2518-2540`）：取消旧任务时同 cancel；旧 run 标 `cancelled`；新 task 是新轮次。
  - `syncConversationTasks`（`:1205-1240`）：用服务端返回的 `task.status` 播种 `taskRuns`（queued/running/cancelling → 活动；done→outcome done；failed/cancelled→对应）；补齐 `taskTurns`（返回的 task 有 createdAt；current localStorage/session 关系；无法确定则用「首条相关事件前的最后一条 user 消息」兜底）。
  - `state.tasks[]`（可选）：终态时同步更新 `status` 与 `finishedAt`，供任务列表/回执使用，减少两套状态漂移。

### 3.3 轮次（Turn）归属与排序

- **轮次 key = userMessageId**（去重后的用户提交消息 id）。`taskTurns[taskId]` 把 task 事件归到轮次；`applyAgentMessage` 若 `taskId` 已能映射则同轮，否则按 fallback。
- **重试**：在同一个轮次内再生成 → 新建 taskId，`userMessageId` 不变（`taskRuns` 保存多个尝试）→ UI 显示「第 2 次尝试」；手动编辑再发送/插话/排队发送 → 新 user 消息、新轮次。（当前 `interjectPrompt` 会先取消旧 task 再提交，旧轮次的 user 消息保留，因此新轮次从新 user 气泡开始。）
- **fallback（无 taskId 的 legacy 事件）**：事件归属到「该 seq 之前最近一条 user 消息」的轮次；若没有则保留为无轮次独立项。**无 taskId 的事件永不标 running**（除了 `activeTaskId` 为空、且它是活动任务 trailing 组这一唯一 legacy 场景，见下）。
- **排序**：按轮次（user 消息 seq）排序；轮内按 `seq`（或 `startedAt`）排序；**不要按最后事件时间重排**，旧任务的迟到事件必须留在原轮次/原位置。
- **同轮多 task 的展示顺序**：按 `taskRuns[taskId].startedAt`/首个 seq；旧尝试在前。只有最新尝试可以是 running；旧尝试（被取消）用 `已中断` 组头/尾部行；不要删除旧尝试（用户需要看之前做到哪）。
- 组内混入多 taskId：**按 task 再切组**（一个组不能跨 task）。`groupTaskId` 不再取第一个元素，而由组的 `entries` 集合决定；若发现多个 taskId，构建时以 task 边界切开。**thinking 必须有 taskId**，否则旧思考会并到新组。

### 3.4 分组边界（对齐 DSH，替换当前「见 message 就切」）

| 输入 | 行为 |
|---|---|
| 非空 Assistant 推理（thinking/thought） | 加入当前组；没有则新建组 |
| 非空 Assistant 回复（agent message） | **先结束当前组**，回复作为独立可见消息（阶段回复/最终回答）；之后的过程开新组 |
| 工具调用/结果，不管成功/失败/类别 | 加入当前组；**不拆组**；失败只更新该成员状态为 failed |
| 审批/提问/计划审查卡 | 独立可见卡（不随过程折叠）；**结束当前组**（相当于分隔节点），直到批准后新的过程再开组；轮次不结束 |
| user 消息（含插话） | 新轮次；结束旧轮次 |
| 空/空白推理、空消息 | 不进入分组（过滤；不产生空组） |
| 终态后迟到的孤立思考、仅含思考且位于本轮最后回复之后 | 不生成新的独立组头：并入该轮最后一个过程组（若该组没有则丢弃/归入隐藏元数据）；绝不显示「已完成 思考 1」 |
| 隐藏/系统行（如内部 permission 行） | 不进入分组输入，不截断（若未来实现） |

分组对象：

```js
group = {
  key: `run:${taskId}:${firstSeq}`,  // 稳定 key，替换 run:${firstSeq}
  taskId, entries, closed,           // closed 由边界/轮次/任务终态决定
  isTrailingOfTask,                  // 活动任务最后一个仍可生长的组
  state: 'running' | 'done' | 'failed' | 'cancelled', // 派生，不持久化
  startedAt, finishedAt, summary, liveLabel,
}
```

### 3.5 状态推导（唯一来源 `taskRuns`）

```js
function groupState(group, taskRun) {
  if (!taskRun) return 'done';           // 未知归属：保守显示已完成（不显示运行中）
  if (!taskRun.terminal && group.isTrailingOfTask && !group.closed) return 'running';
  if (taskRun.outcome === 'cancelled' && group.isTrailingOfTask) return 'cancelled';
  if (taskRun.outcome === 'failed' && group.isTrailingOfTask && group.containsActiveStep) return 'failed';
  // 若整个任务失败但组是早先闭合的：保持 done（那部分确实完成了），失败由轮次错误行表达
  return 'done';
}
```

- `isTrailingOfTask` 在 buildItems 里算：对每个 task，取「该 task 最后一个组」且其后再没有该 task 的 agent 回复/审批/终态。**只有它**可 running。不是 `taskIds.has(activeTaskId)` 的全量标 active（修复 R1 漏洞 1）。
- `group.closed` 由边界表决定（后面出现非空 agent 回复/审批/其他轮次即 true）；任务终态使所有组 closed。
- **step.status 永不直接决定组标题**；没有 `taskRun` 的组也不 active（修复 R1 漏洞 2/3）。
- 若 `taskRun` 缺失但有组（legacy 快照）：只在「这个组是该会话最后一个组、且 `state.agentPhase` 为 RUNNING 且 `activeTaskId` 为空」时显示 running——这是旧数据兼容兜底，且仍要求无 agent 消息在其后；不满足就是 done。
- `awaiting_approval`：`taskRun.status` 是等待确认；组可按上述仍为 running 的当前组（如果它在等）不显示「已完成」；同时轮次状态行显示「等待你的确认」。若组在该阶段已闭合（审批卡切分），前面的组是 done，卡可见，轮次状态行是等待确认。
- `human_control`：不应把过程组变 done；`RUNNING_PHASES` 用于输入框，但**group running 由 `taskRun.terminal` + trailing 决定**（接管期间 `terminal=false, trailing=true` 仍可保持 running/提示「你正在接管」）。

### 3.6 组头/状态文案规格

| 情形 | 标题（`.run-group__title`） | meta（`.run-group__meta`） | 图标/动效 | 默认展开 | 操作 |
|---|---|---|---|---|---|
| 任务已提交但尚无任何事件 | （不渲染 run-group；渲染轮次控制行）`已提交 · 正在理解你的请求…` | — | spinner | — | 停止 |
| 运行中，有 active 工具 | `正在搜索网页`（`正在${toolLabel(step.tool)}`） | `00:12` | spinner | 展开 | 暂停 |
| 运行中，当前在思考（有 streaming thinking） | `正在思考` | `00:12` | spinner | 展开 | 暂停 |
| 运行中，无 active 工具/无新思考（模型等待/下一步） | `正在执行` | `00:12` | spinner | 展开 | 暂停 |
| 等待审批/提问 | 过程组保持最近状态；轮次控制行 `等待你的确认` / `等待你的回答` | — | 静态图标 | 审批卡/提问卡可见 | — |
| 已完成，有工具活动 | `已完成` | `搜索网页 ×2、读取页面 ×3 · 共 14 秒` | 对勾/静态 | **收起** | 暂停按钮消失 |
| 已完成，只有思考 | `已完成分析` | `思考 · 共 4 秒`（不写「思考 1」） | 静态 | 收起 | — |
| 已完成，没有回复 | `已完成` + 轮次尾部 `本轮未生成回答`（若有回执/产物给出入口） | `共 N 秒` | 静态 | 收起 | — |
| 尾部组失败 | `执行失败` | `共 N 秒` | 错误色 | 展开 | 重试 |
| 尾部组被取消/中断 | `已取消`（用户停止）/ `已中断`（工具未完成）；内部未完成 step 显示「已中断」 | `共 N 秒` | 中性/警示 | 展开或收起 | 重试 |
| 超时 | `已超时` / 采用服务端 `error.message` | `共 N 秒` | 警示 | 展开 | 重试 |
| 长时间无进展（仍 running） | 保持 `正在…`，meta 追加 `已 30 秒无新进展` | 计时 | spinner | 展开 | 停止 |

- **活动摘要（completed）**：把工具名归类后按次数排序取前 2–3 类，如 `搜索网页 ×2、读取页面 ×3`；没有工具类别则 `思考`。类别映射建议写一个纯函数（可从 `toolLabel` 抽）：搜索/打开网页/读取页面/点击/填写表单/滚动/截图/其他工具/思考。计数是辅助；不要用「思考 27 · 工具 42」作为唯一主摘要（可放 tooltip 或展开后的明细标题）。
- **耗时**：`finishedAt - startedAt`（running 用 `now - startedAt`）；`< 60s` 显示 `N 秒`，`≥60s` 显示 `M 分 Ss`（DSH 规则，`README.zh.md:106-108`）。`startedAt` 来自提交时刻，不早于 user 消息。
- **当前动作**：从「组内最新的 active step」推导；没有 active step 时若有 streaming thinking 则「正在思考」，否则在 running 时显示「正在执行」；若 `taskRun.status === 'awaiting_approval'` 或存在 pending approval，轮次行优先显示「等待你的确认」。**不要用全局 `phaseLabel` 直接当组标题**（当前上游 label 可能是 `step_start` 等原文）。
- **无障碍**：状态文本 `role="status" aria-live="polite"`，只播报状态变化（`正在搜索网页` → `已完成，共 14 秒`），**不播报每秒计时**；spinner `aria-hidden`；组头 `aria-expanded`/`aria-controls` 保持并让 `aria-label` 包含状态+摘要+耗时；`prefers-reduced-motion` 时停 spinner 动画。

### 3.7 折叠/展开与展示模式

- 运行中组：默认**展开**（见 3.6）；已有 `expandedRuns` 只记录用户手动覆盖（triage：`expanded = key in expandedRuns ? expandedRuns[key] : group.state === 'running'`）。用户手动收起运行组时，**组头仍必须显示当前动作+spinner**，不能只剩「运行中」。展开 body 设最大高度（建议 `min(320px, 50vh)`）并内部滚动/贴底跟随，避免 42 个步骤把页面撑爆。
- 已完成组：默认收起；展开后显示 trace 行（思考/工具，各自二级折叠保持现状）+ 计数明细。点击组头切换（复用 `toggleRun`，key 改稳定 key）。
- 折叠时刻：任务从 running→done 时默认收起（若用户手动展开过则保留其选择；“完成时收起”与 DSH/WorkBuddy 一致）；不需要等用户操作。
- 可选 P2 展示设置（对应 WorkBuddy 的 compact/detailed）：`compact`= 运行中只显示当前执行的工具行（其余通过组头展开手动看）、`detailed`= 运行中直接展开全部过程行；默认建议 `compact` 行为（但我们当前没有设置 UI，先做「运行组展开但只自动滚动到当前步骤/限制高度」即可）。不要为了这个把人机审批卡/最终答案藏掉。
- 组头与组正文之间的 v38 卡片（ask/plan-review）保持「折叠外」：这是对的（`chat-stream.js:551-555`），继续保留。

### 3.8 多 task / 重试 / 插话 / 排队

- **同一 user 消息的重试**：在轮次内新增尝试。旧尝试折叠为 `第 1 次尝试 · 已中断（N 秒）`，最新尝试显示正常过程；只有最新尝试可能 running；轮次尾部状态跟着最新尝试。点击「重试」不删除旧尝试、不修改旧答案。
- **重新发送/编辑后再发**：新 user 消息 = 新轮次（旧轮次保留自身状态，例如 `已取消`）。不存在「旧组跟到新轮次」。
- **插话**（`interjectPrompt`，当前默认模式）：取消旧 task → 旧轮次标 `已取消 · 用时 N 秒`、在途工具标中断；新 user 消息/新 task = 新轮次。旧任务的任何迟到事件只更新旧轮次内容，不改变新轮次 running 判定、不覆盖全局 phase（UI 只有在 message.taskId === activeTaskId 时更新顶栏）。
- **排队**：排队中的输入不进入 Chat（当前 `promptQueue` 不进 messages，正确）；发送时生成新 user 消息/轮次，按发送顺序排在后面。排队等待状态可在输入区显示，不要伪装成 run-group。
- **卡片归属**：`questions/plans/planReviews/grades/receipts` 都用 taskId 找组；一个 task 有多个组时，**ask/plan 卡挂在包含该 task 的组（优先首个）或轮次级容器**，不要每 occurence 重复；`syncV38Cards` 的 `groupsByTask` 只取第一个组，需按「task 的最新/包含该卡相关的组」明确选择。`syncArtifactStrip` 当前把所有 artifacts 挂到最后一条 agent 气泡（`:1069` 起），多轮时会挂错——按 artifact.taskId/轮次对应到该轮最终回答。
- **receipt/grader 隐藏条件**：把 `syncReceiptCards` / `syncGraderCards` 里的 `RUNNING_PHASES.includes(state.agentPhase) ? activeTaskId : ''` 改为 `taskRuns[taskId].terminal` 判断；卡片属于哪个 task 就跟随哪个 task 的终态，迟到事件不能让它闪。

### 3.9 错误 / 重试 / 取消 / 超时

| 触发 | 状态落点 | 展示 | 动作 |
|---|---|---|---|
| `agent.phase error`（带 taskId） | `run.terminal=true; outcome='failed'; errorCode/errorText; finishedAt` | 轮次尾部 `.turn-error`：友好文案（按 code 映射：额度/限流/网络/模型/沙箱/超时/未知）+ 可展开的 code/message；保留此前已完成的过程组（done）与阶段回复；不写「已完成」 | 「重试」按钮（新 task，同 userMessageId）；「复制错误」 |
| 用户点停止 / `cancelTask` / 插话取消 | 本地立即 `outcome='cancelled'`，`terminal=true`，`finishedAt` | 尾部 `.turn-cancelled`：`已取消 · 用时 N 秒`；尾组/在途 step 标「已中断」；迟到服务端 `error` 若 run 已 terminal 则不覆盖成 failed | 无 spinner；「重试」可选 |
| 服务端取消终态（`phase:'error'` + 本地未标） | 区分不了就按失败展示；若后续拿到 cancel 原因再更新；不要把取消说成成功 | 同上 | 重试 |
| 超时（服务端超时/`sessionStuck` 类错误） | `outcome='timeout'`，errorText 用服务端文案；客户端 stall 只是提示，不伪造终态 | 尾组 `已超时`；轮次错误行；已完成内容保留（可查看/重试） | 「重试」 |
| 模型重试（若后续暴露 retry 事件） | 在组内渲染一行 `重试中 · 第 k 次 · 等待/失败原因`，用稳定文字直到本次请求结束（DSH `:66`） | 不要把每一次失败都拆成新组；不要把组头闪成「已完成」 | — |
| 终态后的迟到事件 | 内容可合并（迟到 result/tool 补全），`run.terminal` 不允许被改回 running/覆盖 outcome | 不复活 spinner；不改全局 phase（若 taskId 非活动） | — |

- 状态码映射建议放一个小 `describeRunError(code, message)`；优先展示服务端 `message`（已有 `sanitizeText`），没有则按 code。
- 终态时 `clearPendingUser()` 只应对当前活动轮次（当前函数清除所有 pending user；多任务并发时不应清别人；至少只清关联轮次）。

### 3.10 空状态 / 等待 / 长时间无进展

- **提交后尚无事件**：在 user 气泡下渲染一个轮次控制行（可点击展开）。`已提交 · 正在理解你的请求…`（spinner，`aria-live`），2s 内不闪烁；`taskRuns.status='queued'` 或 `planning`。
- **> 15s 仍无首事件**：文案 `还在等待开始 · 已等 15 秒`。
- **活动但无新事件**：以 `lastEventAt`（任意 step/thinking/message/phase 更新）为准；运行中 > **30s**：组头/状态行追加 `· 已 30 秒无新进展`，并显示「继续等待 / 停止」；> **90s**：追加更明确的 `长时间没有新进展，可能卡住了` + 停止按钮。**不要自动改成「已完成」**；服务端真正超时会发终态。
- **计时**：运行中的组计时每秒更新，但用 `syncRunClocks()` 直接更新 `[data-run-elapsed]`/`[data-run-stall]` 文本与 class，不触发 `update()` 全量重建（保持展开/焦点/滚动位置）。`update()` 的 slices 加入 `JSON.stringify(state.taskRuns)`、`JSON.stringify(state.taskTurns)`，保证状态/内容变化会重绘；但计时不靠它。
- **完成但无回复**：`本轮未生成回答` 小行（附回执/artifact 入口），不要让「已完成」下空白。
- **空思考/空组**：过滤为空白文本的 thinking/message；不产生零成员组；单思考组标题用 `已完成分析`；终态后孤立尾思考不新建组（见 3.4）。
- **空闲且无轮次**：保留现有欢迎卡（不要强制滚动，当前行为保留）。
- **取消/结束后的流末尾**：`stream-end` 仅在无任何 running task 且至少一个已完成轮次时显示；多轮时不显示全局「结束」，用每轮 footer 替代（见 3.11）。

### 3.11 收尾与「结束」

- 每个已结束轮次在最终回答之后放一行安静的 `.turn-footer`：`已完成 · 用时 32 秒` / `已取消 · 用时 8 秒` / `执行失败 · 用时 12 秒`；操作（复制/重试）按需。只有最新轮次且非错误时操作常显（DSH 做法），其他 hover/focus 显示；触屏常显。
- 删除或降级全局 `.stream-end`「结束」（`:994-1000`）：若保留，仅作「会话末尾」提示，且必须在「无 running 任务 + 最后一项不是用户消息」时显示；不要让它成为唯一的轮次收尾。
- 最终答案气泡下的 artifacts / receipt / grader 仍按轮次放置（见 3.8）。
- 顶部 `agentPhase` 总览可保留给输入框停止/发送按钮，不再驱动任何 run-group 标题；多任务时它以 `activeTaskId` 对应 run 的 status 为准，且在 `terminal` 后不为旧事件所动。

### 3.12 与现有卡片的边界

- 计划卡（`.plan-card`）当前插在组前（`chat-stream.js:965-980` 附近），按 task 唯一渲染；保留。plan-review/ask 卡保持在折叠外（关键决定/回答必须可见）。
- 审批卡（approval）本身的语义不变（批准/拒绝/接管）；它作为分隔节点结束当前过程组后，轮次状态行显示等待确认，批准后继续的过程属于同一轮次的新组。
- 回执/验收/产物：归到 task 的最终回答或轮次 footer，不改变「独立验收不修改答案」的既有设计。

---

## 4. 可直接实施的改动清单

> 下列为只读设计建议，**本次未改任何代码**。并行代理在改同一文件时，请用函数名定位；先做 P0（能解决用户反馈），P1 是结构与体验补全。

### P0（解决截图问题，最小闭环）

| # | 文件/函数（当前行） | 改动 | 验收 |
|---|---|---|---|
| 1 | `web/js/app.js` 初始 state（`:243-271`） | 新增 `taskRuns: {}`、`taskTurns: {}` | 不破坏现有 slices；保存在内存即可，历史回放通过事件重建 |
| 2 | `app.js` `sendPrompt` 提交成功（`:2713-2727`） | 写入 `taskTurns[taskId]=userMsgId`；`taskRuns[taskId]={taskId,userMessageId,status:'queued',outcome:null,startedAt:now,lastEventAt:now,terminal:false,label:''}` | 新任务提交即有一个 task run；user 消息能关联 |
| 3 | `app.js` `agent.phase`（`:1958-1991`） | 按 `message.taskId` 更新 run 的 `status/label/lastEventAt/terminal/outcome/finishedAt/errorCode/errorText`；终态映射 done/error（取消由本地标）；只在匹配 activeTaskId 时写全局 phase；`terminal` sticky | 旧任务迟到终态不再改全局；run 有终态 |
| 4 | `app.js` `task.step`（`:2227-2271`） | 新 step 加 `startedAt`（或沿用 `ts`）、run 的 `lastEventAt=now`；终态后迟到 result 只补内容；终态时对活动 step 标 `interrupted:true`（或渲染层推导） | 取消/失败后无 stale active 外观 |
| 5 | `app.js` `normalizeThinking` / `applyThinking`（`:407-442`） | 保留 `taskId`；新思考用 `raw.taskId || current.activeTaskId`；空文本（含仅空白 snapshot）丢弃；delta 也更新 run.lastEventAt | 思考可归属；无空组 |
| 6 | `app.js` `cancelTask`（`:4021-4035`）、`interjectPrompt`（`:2518-2540`） | 当前 task 的 run 标 `terminal=true, outcome='cancelled', finishedAt=now`；在途 step 标记中断；迟到终态不覆盖 | 停止/插话立即显示已取消，无 spinner 残留 |
| 7 | `app.js` `error` 分支（`:2350-2366` 附近）、`syncConversationTasks`（`:1205-1240`） | 错误按 taskId 写 run；恢复时用任务 status 播种 run/outcome | 错误可归属；刷新后不误显示运行中 |
| 8 | `chat-stream.js` `buildItems`（`:892-960`） | 用 `taskTurns` 把事件归到轮次；按 task 切组；计算每组 `isTrailingOfTask`；**删除** `group.active = taskIds.has(activeTaskId)` 的全量判定与 `step.status==='active'` 直接定 active；只允许活动 run 的尾部未闭合组为 running；legacy fallback 仅限无任务归属的最后一个组且无后续 agent 消息 | 旧组不再因 stale active 变「运行中」；同任务仅尾部组运行中 |
| 9 | `chat-stream.js` `runGroupNode`（`:521-601`） | 标题状态取 `group.state`（运行中/已完成/失败/取消）；加入当前动作（active step/思考）、耗时、活动摘要；spinner 只在 running；class `is-running/is-done/is-failed/is-cancelled`；`expanded` 默认 `running`；暂停按钮只 running + 非终态 | 运行中有转圈+动作+计时；完成后标题带摘要+耗时；失败/取消不再显示完成 |
| 10 | `chat-stream.js` `update()` slices（`:1218-1238`） | 增加 `JSON.stringify(state.taskRuns)`、`JSON.stringify(state.taskTurns)`（至少 run 状态/终态字段）；防止没重绘 | 状态变化 UI 立即更新 |
| 11 | `chat-stream.js` 计时（`:1285` 的 interval + 新 `syncRunClocks`） | 1s 更新运行中组 `[data-run-elapsed]` 文本与无进展提示；**不要**每秒调用 `update()`；终态后停 | 运行中计时在走，无全量重建抖动 |
| 12 | `chat-stream.js` 组 key（`:518-520`）与 `toggleRun` | key 改 `run:${taskId}:${firstSeq}`（或稳定 run id）；过滤空成员造成的 key 漂移；`expanded` 默认值逻辑 | 展开状态稳定 |
| 13 | `web/css/`（新增 `v57-chat-timeline.css` 并在 `web/index.html` 引入，或扩展 v32/v35 的 `.run-group`） | running/completed/failed/cancelled 配色；标题行 spinner/当前动作；活动摘要/耗时样式；最大高度与渐隐；焦点/ARIA | 两个视口下无溢出、字号 ≥12px（沿用 v53 检查） |
| 14 | 测试（新增） | 纯函数抽取 `deriveRunGroupState`/`summarizeGroup` 后可 Node 断言；接一个 fake-DSH 事件序列（或本地 WS 回放）做 DOM 测试：见 §5 | 8 个场景全过 |

> 可选的 reducer 小工具（避免在 `agent.phase`/`error`/`cancel` 重复）：
> ```js
> function patchRun(current, taskId, patch) {
>   const prev = (current.taskRuns || {})[taskId] || { taskId, terminal: false, outcome: null, startedAt: Date.now(), lastEventAt: Date.now() };
>   if (prev.terminal && !patch.force) {
>     // 终态 sticky；只允许迟到内容补充，不覆盖 outcome
>     return { ...prev, ...patch, terminal: true, outcome: prev.outcome, finishedAt: prev.finishedAt };
>   }
>   return { ...prev, ...patch, lastEventAt: Date.now() };
> }
> ```

### P1（结构补全，体验对齐参考产品）

| # | 文件/函数 | 改动 |
|---|---|---|
| 1 | `chat-stream.js` `buildItems` | 以轮次为顶层单元（或给每个 item 加 `turnKey` 并在 `.stream` 外包 `.turn[data-turn-id]`）：user 消息 → 过程组/阶段回复/审批 → 最终回答 → footer；每轮尾部状态行（`已提交/等待确认/失败/取消/超时`） |
| 2 | `chat-stream.js` `messageNode`/新 `turnFooterNode` | 每轮 footer（状态+时间+复制/重试）；替代/降级全局 `.stream-end` |
| 3 | 新纯函数模块（建议 `web/js/state/timeline.js`） | `buildTurns(state)`、`groupState(group, run)`、`summarizeActivity(entries)`、`formatDuration(ms)`、`describeRunError(code,msg)`；让测试不依赖 DOM |
| 4 | `chat-stream.js` `runGroupNode` | 运行组 body 限高、只滚内部、展开时贴底；组头 tooltip 显示完整计数；活动摘要分类（工具名→类别） |
| 5 | `chat-stream.js` `syncV38Cards`/`syncArtifactStrip` | 一个 task 多组时卡归属明确；artifacts 按 task/轮次挂到对应回答 |
| 6 | `chat-stream.js` `syncReceiptCards`/`syncGraderCards`（`:1140-1205`） | 隐藏条件改用 run.terminal/taskId，不用全局 phase |
| 7 | `app.js` `state.tasks` | 终态更新 task.status/finishedAt；`ensureTask` 与 `taskRuns` 同步；可选让任务列表/回执使用同一份真实状态 |
| 8 | `app.js` `applyAgentMessage`/`applyThinking` | 若后端 web socket 消息仍有推理/思考事件无 taskId，前端兜底仅用于新建；并推动 gateway 补 `taskId` |
| 9 | `mirror-gateway/agent-core/event-stream.js`（非必须但推荐） | 确认 `thinking` 事件透传并带 `taskId`；若把 thinking 改成 `agent.thinking`/`reasoning` 事件，前端才能看到真实思考；`agent.phase` 已带 taskId，无需改协议 |
| 10 | 展示模式（可选） | `ui.runDisplayMode: 'compact' | 'detailed'`，设置入口（对应 WorkBuddy 的 `settings.conversation.toolDisplay`）；compact=运行中只展开当前工具行 |

### P2（后续）

- 整轮一键折叠（DSH 的「整轮控件」）：当轮次没有中途输入时，折叠整轮全部过程组，只保留阶段回复/最终答案；有插话时退回各组折叠。
- 模型重试链作为组内一行（需要 gateway 暴露 retry 事件）。
- 反馈/分享里的「{conversations} 轮对话 · {toolCalls} 次工具调用」统计。
- 会话级历史回放一致性（`history` 恢复后把无 taskId 的旧 thinking/steps 归入最近轮次）。

---

## 5. 验收用例（必须覆盖真实事件流，不接受只测静态页面）

1. **单任务正常完成**：提交 → 事件：step active A、thinking、step done A、step active B、agent 阶段回复、step done B、agent 最终回复、phase done。预期：运行中只有「正在执行 B」的组头 + spinner + 计时；阶段回复可见；最终回复可见；结束后所有组收起、组头「已完成 · 摘要 · N 秒」；不出现「运行中」；全局结束/轮次 footer 正确。
2. **单任务内多次阶段回复**：A 完成后的组是「已完成」；只有最后一个未闭合组是「运行中」；不允许同任务出现多个「运行中」。
3. **取消/插话在途工具**：step active 后再无 result，用户停止 → 组头 `已取消`；在途 step 显示「已中断」；无 spinner；此后到达的旧 phase done/error 不改变它。
4. **失败/超时**：phase error（或 error 事件）→ 尾部 `执行失败`/`已超时` + 友好原因 + 重试；之前完成的过程/回复保留；不能显示「已完成」。
5. **两个任务、旧任务迟到终态**：task A 运行中提交/插话开始 task B（或后台恢复）→ A 的迟到 error/done 不覆盖 B 的运行中状态；A 留在自己的轮次显示已取消/失败。
6. **重试**：同一用户消息重试 → 旧尝试显示「第 1 次尝试 · 已中断」，新尝试运行；旧尝试不恢复 running；排序稳定。
7. **空思考/孤立尾思考**：只有空文本思考的事件不生成组；终态后迟到仅一个思考不出现「已完成 思考 1」；只有思考的组显示「已完成分析」。
8. **完成但无回答**：phase done 且无 agent 消息 → 过程收起 + 「本轮未生成回答」，不是空白。
9. **长时间无进展**：停止发送事件 30s/90s → 组头显示等待提示且计时仍在走；不发假终态；点停止生效。
10. **持久化/刷新**：旧快照（thinking 无 taskId、taskRuns 缺失、stale active step）重新加载后不出现错误「运行中」；旧数据不崩。
11. **无障碍/视觉回归**：`aria-live` 仅在状态文本；`prefers-reduced-motion` 停动画；1264×900 与 1440×900 无溢出、字号 ≥12px（延续 V53 审计脚本）。

建议新增/扩展的测试文件（命名可按仓库惯例）：`tests/chat-timeline-test.mjs`（纯函数 + 事件序列回放，断言组状态/标题/排序/耗时）；并在 `.lead-chrome-test/` 用 fake-DSH/本地 WS 实跑一次 DOM（V53 的盲区就是「未发送任务」）。

---

## 6. 证据与来源

### 6.1 本仓库（**A**，快照 `d2a3edd`）
- `web/js/components/chat-stream.js`：`runGroupNode` 521-601（标题 535、默认展开 523）；`groupTaskId` 867-875；`buildItems` 892-1000（分组 910-921；v57 状态判定 922-958；`stream-end` 994-1000）；`syncV38Cards` 1024；`syncArtifactStrip` 1069；`syncReceiptCards` 1140；`syncGraderCards` 1177；`update` slices 1218-1238；计时器 1285。
- `web/js/app.js`：初始 state 243-271（`steps/thinking/tasks`、`agentPhase`）；`appendMessage` 372-375；`clearPendingUser` 378-390；`normalizeThinking` 407-421；`applyThinking` 424-442；`applyAgentMessage` 460-513；`ensureTask` 1807-1819；`agent.phase` 1958-1991；`task.step` 2227-2271；`interjectPrompt` 2518-2540；`sendPrompt` 提交/user 消息/task 2620-2727；`cancelTask` 4021-4035；`syncConversationTasks` 1205-1240；`expandedRuns` 等 UI 默认值 300-302。
- `mirror-gateway/agent-core/event-stream.js`：`phaseFromStatus` 69-81；`thinking → activity.log` 122-135；`tool_call/tool_result → task.step` 139-164；`status → agent.phase` 166-181；`final → done/error` 182-198。`mirror-gateway/server.js:2208-2226`（终态兜底；取消被映射为 `phase:'error'`）。
- `AGENT-FLOW.md:121`、`FEATURE-RESEARCH.md:37`：当前 run-group 的最初设计来源（WorkBuddy 风格折叠）。
- `V53-UI-VERIFY.md` §1 只读性行：**未发送任务**；§7 限制。证明 147/147 不覆盖任务时间线。

### 6.2 WorkBuddy（**A**）
- 本机 `C:\Program Files\WorkBuddyAI\versions\5.12.5\resources\app.asar` → `renderer/assets/zh-cn-CmUz1G6N.js`（中文语言包）；`renderer/assets/common-C-C4nRmn.js`（`resolveConversationLoadingText` 等渲染逻辑）。
- 产品页：<https://www.workbuddy.ai/>；博客（CodeBuddy 更名）：<https://www.workbuddy.ai/blog>。
- 引用字符串：`fold.completedWithDuration`=「已完成 {duration}」、`fold.cancelled`/`fold.interrupted`/`fold.process`；`reasoning.title`=「深度思考」、`reasoning.streamingTitle`=「深度思考中」；`settings.conversation.toolDisplay.compactDescription`=「只展示正在执行的工具，其余调用收起，可手动展开」、`detailedDescription`=「展示某一阶段的全部工具调用记录，可直接查看」；`progress.phase.*`、`taskStatus.*`、`tool.taskSteps.*`、`automation.error.reason.runTimeout/sessionStuck/partialDelivered`、`retryHint.retry`。
- 局限：以上为已发布客户端字符串与渲染函数，不是实机截图；未启动/登录 WorkBuddy 验证视觉排版。

### 6.3 DeepSeek / DSH 客户端文档（**A**）
- `dsh-standalone/.dsh-runtime/node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/README.zh.md`：31-63（显示模型/完整例子）、65（中途输入不折叠）、87-108（整轮折叠/失败与停止保持展开/运行指示与计时）、114-136（展示模式）、156-198（组标题/活动摘要/折叠时机）、202-237（过程分组/示例）、241-339（活动摘要、类别规则、实时详情）。
- 同包 `README.zh.md:13`（本包职责：工作步骤展示模式控制思考预览与过程显隐、不隐藏 Assistant 回复）；`66`（模型重试行）；`106`（运行指示与计时）。
- 同包 `README.zh.md:142`（运行中分组标题/底部运行状态共享 TextShimmer 等视觉细节）。

### 6.4 其他产品（**B**；Gemini 为 **C**）
- Claude：<https://support.anthropic.com/en/articles/10574485-using-extended-thinking>（"Thinking indicator with a timer"；可展开的 Thinking 区域在回复上方；thinking 不完整说明）。
- ChatGPT Deep research：<https://help.openai.com/en/articles/10500283-deep-research>（计划可审/可改；运行中可看进度、可打断；报告带 activity history 和来源）。Agentic tools / Work：<https://help.openai.com/en/articles/11752874-chatgpt-agent>。
- Muse（Meta）：`MUSE-RESEARCH.md:89-91`（渐进式披露：头像短句 → 任务列表 → 步骤/命令/输出；不铺思维链）；`MUSE-RESEARCH.md:101-103,282`（审批范围与 "See task details"）；官方 URL 列表见该文档 §8（`muse.ai`、`meta.com/help/...`）。`MUSE-SIDEBY-SIDE-TEST.md` 只比答案质量，**不含 UI 时间线证据**。
- Gemini：本轮未取到可引用的官方 UI 页面（搜索接口返回无关结果；猜测的帮助中心 URL 404），不作规格依据（**C**）。

### 6.5 未核实/风险
- WorkBuddy 版本间 UI 可能变化；本次仅从 5.12.5 本地客户端取字符串与逻辑。
- 并行代理正在改 `chat-stream.js` / `app.js`，行号会漂移；实施以函数名+字段为准，并在合并后重跑 §5 用例。
- 推理事件来源链路（`thinking` → 前端 `applyThinking`）当前仓库没有生产者，需确认线上/并行版本；若无，必须补 gateway 的 `taskId` 透传，否则「思考」仍无法按任务归属。
