# dockerdemo 第三轮前端审计（v62-frontend）

> 基线：`git HEAD b82cd83`（审计开始时工作树干净；审计期间并行代理写入了其他报告/测试产物，不属于本报告）。已读 `CHAT-UX-REDESIGN.md`、`CODE-AUDIT-2.md`、`ROADMAP.md`，并核对 `web/js/app.js`、`web/js/state/timeline.js`、`web/js/state/conversations.js`、`web/js/components/chat-stream.js`、`web/js/components/sandbox-card.js`、`web/js/components/composer.js`、`web/js/net/api-client.js`、`web/index.html`。
> 约束：只读审计，**未改任何产品代码**；未重启网关；未操作 Muse 浏览器标签；只新增本报告。报告内行号以 `b82cd83` 为准，函数名同时给出。
> 复现方式：仅使用仓库内纯模块（`timeline.js`、`conversations.js`、`event-stream.js`）和 Node 单行脚本，不访问网关、不写产品数据；另用与 `app.js:1993-2015` 相同的去重逻辑做了离线模拟。

---

## 一行总结

共发现 **1 个 P0 / 9 个 P1 / 11 个 P2**：最关键的是 **auto 模式下 `chat.message` 的 `messageId` 不含 `taskId`，后一任务会覆盖前一任务已有的回答气泡**；其他高优先问题集中在 **registerRun 复活终态**、**刷新后 `thinking` 丢失 `taskId`**、**旧 `finalText` 回灌**、**composer 运行态集合不全**、**去重键误杀合法更新**、**sandbox 待审批恢复只挂不撤且会挂回已结束任务**、**`turn-footer` 误报「本轮未生成回答」**、**本地非终态 run 永不收敛**、**localStorage 配额静默失败**。

---

## P0 —— 数据丢失/核心功能错误

### P0-1 auto 模式下 `chat.message` 的 `messageId` 不含 `taskId`：后一任务覆盖前一任务回答

- **现象**：`normalizeEvent` 仅在 `sessionId` 为真时把 `taskId` 拼进 `messageId`；否则 `messageId` 只是 `m${index}`。auto 模式（当前默认）`startAgentTask` 以 `browserSessionId: null` 启动，整个任务期间 `ctx.sessionId` 都不存在，因此每个任务的 agent 文本都是 `m0`、`m1`……。`applyAgentMessage` 在整个 `state.messages` 中按 `messageId` 查找已有消息并直接替换文本；于是第二个任务的首条回答会命中第一个任务的 `m0` 气泡：旧任务气泡被改写为新文本但保留旧 `taskId`/旧 `seq`，新任务没有自己的回答消息。
- **证据**：
  - `mirror-gateway/agent-core/event-stream.js:113-118`（`messageId: sessionId ? \`${sessionId}:${taskId || 'task'}:m${index}\` : \`m${index}\``）
  - `mirror-gateway/server.js:1684-1727`（`startAgentTask` 创建记录与执行时均 `browserSessionId: null`）；`mirror-gateway/server.js:3030-3052`（auto 模式以此启动并立即返回 202）
  - `web/js/app.js:466-517`（`applyAgentMessage` 按 `messageId` 查找于 `:488`，替换时保留旧 `taskId`/`seq`）
  - `web/js/app.js:1993-2015`（去重内容只看 `text` 前 80 字且 `Number(ts)` 对 ISO 字符串得 `0`，可把另一任务同开头回答直接当重复丢弃，见 P1-5）
- **离线复现**：用 `normalizeEvent` 分别以 `{taskId:'task-A', sessionId:null, messageIndex:0}`、`{taskId:'task-B', sessionId:null, messageIndex:0}` 归一化两条文本，输出均为 `m0`；带 `sessionId:'sess-1'` 时才分别是 `sess-1:task-A:m0` 与 `sess-1:task-B:m0`。
- **影响**：同一会话第二次及以后任务的回答会覆盖历史回答（数据丢失）；`hasAgentAfterLastUser` 也因新回答落在旧 `seq` 上而可能变成假（见 P1-7）。这是本轮发现的最严重功能缺陷。
- **修复建议**：
  1. 服务端 `messageId` 无论有无 `sessionId` 都带 `taskId`（例如 `m${index}:${taskId}` 或 `${sessionId || 'ctl'}:${taskId}:m${index}`）；
  2. 前端 `applyAgentMessage` 的匹配键加 `taskId`（至少 `taskId + messageId`），防止旧快照中同 `messageId` 的跨任务碰撞；
  3. 去重键同样纳入 `taskId`；如保留 `messageId` 作为兼容键，则至少在有 `taskId` 时必须区分。
- **验证方法**：在 auto 模式连续发送两个不同 prompt，等待完成后断言 `state.messages` 中存在两条不同 `taskId` 的 agent 消息、第二条位于第二条 user 消息之后且两条文本都保留；用 Node 断言 `normalizeEvent(..., {taskId:'A', sessionId:null})` 与 `{taskId:'B', sessionId:null}` 的 `messageId` 不相等。

---

## P1 —— 常见路径功能失效或用户被误导

### P1-1 `registerRun` 会复活已终态的 run，`sendPrompt` 的 POST 窗口存在丢终态竞态

- **现象**：`registerRun` 无条件把 `status` 设为 `queued`、`terminal` 设为 `false`、`outcome` 清空，即使 `prev` 已经是 `done/error/cancelled`。`sendPrompt` 在 `await api.createTask(body)` 返回后才调用 `registerRun`；而服务端先 `startAgentTask`（后台启动并广播 `agent.phase running`），再返回 202。若 WS 事件在 POST 响应之前到达并已形成终态（快速失败/极短任务/网络顺序），run 会被 `registerRun` 重置回 queued，之后没有更多事件，任务永久停在“运行中”；同时这些早期事件的 `ownsGlobal` 为假，全局 phase 也不会正确同步。
- **证据**：
  - `web/js/state/timeline.js:182-228`，特别是 `:209-223`（无 `prev.terminal` 守卫，`status:'queued'`/`terminal:false`）
  - `web/js/app.js:2781,2864,2890-2899`（POST 后 `registerRun`）
  - `mirror-gateway/server.js:1694-1710`（`startAgentTask` 内异步启动并最终 `runAgentTask`）、`mirror-gateway/server.js:1953-1963`（任务开始即广播 `agent.phase running`）、`mirror-gateway/server.js:3030-3052`（先启动后返回 202）
  - 离线复现：对已有 `{status:'done', terminal:true, outcome:'done'}` 的 run 调 `registerRun`，结果变成 `status:'queued', terminal:false, outcome:null, finishedAt:null`。
- **影响**：终态 sticky 不成立；任务卡在运行中、footer 不显示、回答可能不再出现；全局 phase 与 run 状态不一致。
- **修复建议**：`registerRun` 在 `prev.terminal` 时不得降级（只允许补 `userMessageId`/`startedAt` 等仍为空的身份字段，保留 terminal/status/outcome/finishedAt）；若需要支持“重新提交同 taskId”，必须显式 `force`。同时把 `sendPrompt` 的「已提交但尚未拿到 taskId」纳入一个明确的 pending 状态，或按 taskId 缓冲 POST 窗口内到达的事件，拿到 taskId 后再合并。
- **验证方法**：Node 断言 `registerRun` 作用于 terminal run 后字段不变；fake-WS 用例让 `agent.phase done` 先于 `createTask` 的 Promise resolve，断言最终 run 为 terminal 且 UI 不显示运行中。

### P1-2 快照 normalizer 丢弃 `thinking.taskId` 与 step 的时间/中断字段

- **现象**：`normalizeConversationState` 的 `normalizeThinking` 只保留 `thoughtId/kind/text/stream/ts/seq`，**没有 `taskId`**；`normalizeStep` 保留 `finished`，但丢掉 `startedAt`/`finishedAt`/`interrupted`。此外 `normalizeTaskRuns` 对缺失的 `startedAt`/`lastEventAt` 回退到 `Date.now()`，会让旧快照刷新后出现错误的计时起点。保存时又会把消息/步骤/思考裁到 `-200/-300/-120`（详见 P1-9）。
- **证据**：`web/js/state/conversations.js:213-228`（`normalizeStep` 字段白名单）、`:233-243`（`normalizeThinking` 无 `taskId`）、`:292-315`（`normalizeTaskRuns` 时间回退）。
  - 离线复现：保存 `{taskId:'t', ...}` 的 thinking 后重新 `normalizeConversationState`，结果 `thinking[0]` 无 `taskId`；step 的 `startedAt/finishedAt/interrupted` 全被丢弃。
- **影响**：刷新/切会话后，`thinking` 不能按 `taskTurns` 归属，只能回退到「该 seq 前最近的 user 消息」；迟到或跨轮思考会挂到错误的轮次/组，重试/插话场景尤其明显。step 失去结束时间和中断标记，后续若依赖它判断组状态/耗时会出现偏差（当前渲染部分地方用 `ts` 兜底，但字段本身已丢失）。
- **修复建议**：`normalizeThinking` 加 `taskId: sanitizeId(raw.taskId) || ''`；`normalizeStep` 保留 `startedAt/finishedAt/interrupted`（必要时做数值归一化）；`normalizeTaskRuns` 缺失时间保持 `0/null` 而不是 `Date.now()`，或保留原值并在展示侧处理未知。
- **验证方法**：Node：保存含 `taskId` 的 thinking、含时间/中断字段的 step，重新 normalize 后断言字段仍在；UI：发任务→刷新→断言思考组仍归属原 task、原轮次。

### P1-3 `syncConversationTasks` 的 `finalText` 回灌会在刷新后恢复旧答案，可能重复且乱序

- **现象**：每次 `syncConversationTasks` 都遍历服务端返回的 `tasks`；对每个 `status==='done'` 且有 `finalText` 的任务，若 `knownTexts.has(finalText)` 为假，就**在消息数组末尾**新建一条 agent 消息（`ts: Date.now()`、`seq: nextSeq()`）。本地快照的消息会被裁到最近 200 条，因此长会话刷新后，较早的已完成任务答案会被重新追加到末尾；而 `applyAgentMessage` 把 agent 文本截到 12000 字，`syncConversationTasks` 的 `finalText` 没有截断，超过 12000 字的回答会在每次同步时因文本不完全相等而**再次**追加重复气泡。回灌也不带 user 消息配对，不按轮次插入。
- **证据**：`web/js/app.js:1210-1244`（`knownTexts`、`finalText`、`messages.push`、`ts: Date.now()`、`seq: nextSeq()`）；`web/js/app.js:393`（内存消息 `slice(-300)`）；`web/js/state/conversations.js:339-342`（快照 `slice(-200)`）；`web/js/app.js:466-478`（agent 文本 `sanitizeText(..., 12000)`）；`mirror-gateway/server.js:4105-4140`（任务列表返回 `finalText`）。
- **影响**：长会话刷新/切会话后，历史回答被重新追加到最新轮次之后，造成时间线错乱；超长回答每次刷新多一条重复气泡；`hasAgentAfterLastUser`/footer 可能误判；`messages` 被 `slice(-300)` 再次挤掉真正的最新消息。
- **修复建议**：以 `taskId` + `taskRuns` 对账，而不是按文本去重：仅当该任务在本地没有任何关联的 agent 消息、且其 `userMessageId` 对应的 user 消息存在时才回填；回填用 `task.finishedAt` 的 ts 和稳定 seq（或直接插入对应轮次），并对 `finalText` 做与 `applyAgentMessage` 相同的长度上限。若无法确定轮次，宁可不回填或明确标为“历史回答”。
- **验证方法**：构造 300 条本地消息 + 2 个更早已完成且带 `finalText` 的 server 任务，刷新后断言语义上没有旧答案被追加到末尾；构造 >12000 字 `finalText`，连续同步两次只保留一条；单任务断线重连后回答不重复。

### P1-4 composer 的运行态集合与 app 不一致：`running`/`cancelling` 时没有停止按钮和发送模式

- **现象**：`app.js` 的 `isAgentRunningState` 是 `planning/running/browsing/awaiting_approval/cancelling`；`composer.js` 自己的 `isAgentRunning()` 只认 `planning/browsing/awaiting_approval`。当 `agentPhase` 为 `running`（服务端任务启动必发的 `agent.phase running`）或 `cancelling`（取消请求后的 `agent.phase cancelling`）时，composer 认为不忙：空输入时发送按钮禁用，不会渲染停止按钮（`onSendClick` 的取消分支要求 `isAgentRunning()` 为真）；有输入时显示普通“发送”，而 `sendPrompt` 实际会按插话/排队处理；插话/排队模式切换按钮也隐藏。
- **证据**：`web/js/components/composer.js:485-487`、`:498-520`、`:535-540`、`:610-615`；`web/js/app.js:2652-2654`；`mirror-gateway/server.js:1953-1962`（启动广播 `agent.phase: 'running'`）；`mirror-gateway/server.js:4170-4187`（取消广播 `cancelling`）。
- **影响**：在 `running`/`cancelling` 阶段用户无法用停止按钮取消任务；有文本时的按钮语义与实际发送行为不一致，用户可能误以为在普通发送，实际触发插话/排队。
- **修复建议**：抽出一份唯一的 `AGENT_RUNNING_PHASES`（或由 `isAgentRunningState` 导出）供 composer/chat-stream/chat 使用；composer 至少加入 `running`、`cancelling`，并明确 `human_control` 的产品语义（当前 app 也将其排除）。发送模式按钮显示与 `sendPrompt` 的分支使用同一判定。
- **验证方法**：对每个 phase 值渲染 composer，断言：`running/cancelling/planning/browsing/awaiting_approval` 下空输入显示停止按钮且点击会调 `cancelTask`；有输入显示“发送插话/排队”并可见模式切换；`idle/done/error` 才显示普通发送。

### P1-5 去重键会误杀合法更新，且 `agent.phase`/`error` 实际不去重

- **现象**：`isDuplicateServerEvent` 的 key 由 `messageId || eventId || stepId || requestId` 和 `text/message/detail` 前 80 字 + `status/phase/stream` + `seq` + `Number(ts)` 组成，窗口 60 秒。
  1. 网关所有 `ts` 都是 ISO 字符串（`event-stream.js:65-67`），`Number(ts)` 恒为 `NaN→0`；`text` 只取前 80 字。
  2. `sandbox.ready` 在旧 `ask` 模式下会先发一次无 session 的 ready（`server.js:2556-2565` 由 store 的 `onChange` 触发），再在真实 session 创建后重发一次带 `sessionId/token` 的 ready（`server.js:2680-2681`）；两次 `requestId/type/status` 相同，`sessionId/token` 不在去重内容里，第二次会被丢弃。这就是“同 requestId 的合法更新被误判重复”。
  3. auto 模式下 `chat.message` 的 `messageId` 跨任务都是 `m0`（P0-1），若两任务文本前 80 字相同，第二条在 60 秒内会被直接丢弃；不同则走覆盖路径。
  4. key 不含 `taskId/userId/conversationId`，`seenServerEvents` 也不在切会话/切用户时清空，跨任务/跨会话/跨用户可能互相压制。
  5. `agent.phase`、`error` 等没有 `messageId/eventId/stepId/requestId` 的事件 `id` 为空，直接 `return false`，**完全不去重**；控制 WS 与 MirrorSocket 双投递时可能重复处理（`agent.phase done` 的清理/flush 会执行两次；`error` 可能重复 toast/系统消息）。
- **证据**：`web/js/app.js:1993-2015`；`mirror-gateway/agent-core/event-stream.js:65-67,113-118`；`mirror-gateway/server.js:2556-2565,2680-2681`；`mirror-gateway/server.js:1941-1950`（同一事件同时发 session 与 control，注释明确依赖 UI 去重）。
- **离线复现**：按该函数逻辑模拟：同一 `requestId` 的 `sandbox.ready` 第一次（无 session）不重复，第二次（带 `sessionId/token`）被判重复；两个 `taskId` 不同但 `messageId` 同为 `m0`、文本前 80 字相同的 `chat.message`，第二个被判重复；不带 id 的两个 `agent.phase` 均返回不重复。
- **影响**：浏览器会话可能因 ready 被丢而不注册；回答可能被静默丢弃；双通道事件导致重复清理/flush 和重复错误提示；跨用户/会话的状态互相污染去重表。
- **修复建议**：优先使用服务端提供的全局唯一、不可变事件 id（若无则新增 `eventId`）；key 至少加入 `type + eventId（或 requestId + taskId + seq）`，内容用完整 payload 的稳定哈希/序列化而非截断文本；`ts` 用 `normalizeTimestamp` 后再参与；`sandbox.ready` 这类“同一实体后续补字段”的事件不要按旧字段判重，或把 `sessionId/token/wsPath` 纳入 key；`agent.phase`/`error` 需有明确幂等键（如 `type+taskId+phase+final+ts`）；在 `switchConversation`/`switchUser` 清空该 Map。
- **验证方法**：Node 去重用例覆盖：同名 ready 补 session 不被丢；跨 task 的 `m0` 不被合并；`agent.phase done` 在双通道只触发一次清理；`error` 重复只显示一次；切会话后新会话同 key 事件不被旧表压制。

### P1-6 sandbox pending 恢复只“挂”不“撤”，且会挂回已结束任务的审批卡

- **现象**：
  1. `syncPendingSandboxRequests` 拉 `/api/mirror/sandbox/pending` 后只调用 `mountPendingSandboxRequests`；后者对列表中的 pending 请求补挂，但对**已经挂载、但本次列表里已不存在**（已批准/拒绝/过期）的卡没有任何 settle/移除动作。若 `sandbox.ready`/`sandbox.denied` 的 WS 恰好丢失，卡会永久停在“等待你的决定…”直到用户手动点击（点击后可能 409/404）或任务结束清理。
  2. `listPending` 只按 `status==='pending'` 过滤，不检查关联 task 是否已终态。任务结束/取消时前端 `cleanupPendingSandboxCards()` 只删本地卡，服务端的 pending 请求仍在（`handleAgentCancel` 不 expire/deny 它）；随后 boot 的 `syncPendingSandboxRequests('boot')` 或 control WS 重连的 `control-open` 再次拉取，就会把反对已取消/已结束任务的审批卡重新挂回来。
  3. `pendingSandboxPollInFlight` 为全局单飞。切会话/切用户时，若旧会话的 poll 还在途，新会话马上发起的 `control-open`/`task-start` 调用会直接返回 `{mounted:0}`，只能等下一次 5s tick，补挂延迟。
- **证据**：`web/js/app.js:1814-1816`（control-open 补拉）、`:1882-1894`（in-flight 直接返回、epoch 校验）、`:1918-1937`（watch 与 cleanup）、`:4756-4759`（boot 补拉）；`web/js/components/sandbox-card.js:255-286`（只挂载，不撤销）、`:288-298`（只删除未 settled 的本地卡）；`mirror-gateway/server.js:4008-4021`（`listPending`）；`mirror-gateway/server.js:4142-4189`（取消不处理 sandbox）；`mirror-gateway/sandbox/sandbox-store.js:173-183`（仅按 pending 过滤）。
- **影响**：过期/无关审批卡反复出现，用户可能批准已无用请求；漏收终态事件时卡无法自愈；切会话后的首张卡最多延迟一个轮询周期。
- **修复建议**：补拉做成“对账”而非“补挂”：以当前 list 为全集，对本地 `activeCards` 中不在全集且仍未 settled 的卡执行 settle/remove（或按 requestId 查询单条状态）；挂载前用 `state.taskRuns[request.taskId]` 过滤 terminal 的卡，或让服务端 `listPending` 排除已终态 task / 返回 `taskStatus`；取消任务时服务端 expire/deny 对应 pending 请求（或前端对 terminal 任务直接忽略该卡）；单飞状态按 `conversationId` 分桶，或 `switchConversation` 时允许新会话抢占（旧请求用 epoch 丢弃结果）。
- **验证方法**：fake API 返回“任务已取消但 request 仍 pending”：boot/reconnect 后不得挂卡；已挂载卡在下次列表消失时应自动 settle/移除；模拟 ready/denied WS 丢失，轮询恢复卡片状态；切会话时有在途请求，新会话卡片仍不迟到者错挂。

### P1-7 `turn-footer` 可能误显示「本轮未生成回答」（答案存在时）

- **现象**：`buildItems` 的「本轮未生成回答」只用 `hasAgentAfterLastUser`：在**全部 `messages`** 中找任意 `role==='agent'` 且 `seq > 最后一条 user 的 seq` 的消息。它不按 `taskId`/轮次归属。受 P0-1 影响，第二个任务的回答被写入第一任务的旧气泡，旧 `seq` 小于最后 user 的 `seq`，于是即使回答已经生成（只是被覆盖到旧气泡），footer 仍会追加「本轮未生成回答」。此外 `hasAgentAfterLastUser` 只看 `seq`，如果最终答案来自 `task.finalText` 回灌/迟到 event 且 seq 异常，也会误判；`busy` 又用全局 `agentPhase` 和所有 `!terminal` run，可能压掉原本应显示的 footer。
- **证据**：`web/js/components/chat-stream.js:1743-1756`（`lastUser`/`hasAgentAfterLastUser`）、`:1758-1805`（footer）、`:1786`（拼接 `本轮未生成回答`）、`:1739-1742`（`busy` 的全局/全 run 判定）；`web/js/app.js:488-517`（P0-1 的旧气泡覆盖，旧 `seq` 不更新）。
- **影响**：用户在明明已看到回答（甚至已经流式完成）时看到“本轮未生成回答”，与 P0-1 的覆盖叠加造成强烈误导。
- **修复建议**：按最新任务的 `taskId` 找完成证据：取当前轮次 `latest.run` 对应的 agent 消息（`message.taskId === latest.taskId` 且非空文本），或直接检查 `task.finalText`/run outcome；`seq` 只作为无 taskId 的 legacy 兜底；footer 判定不要依赖会被其他轮次污染的全局 `runsLive`。
- **验证方法**：构造 `[user(seq:10), agent(seq:5, taskId:old, text:'旧回答')]` + 新任务已 done 的状态，断言 footer 不出现“未生成回答”；再构造真正无回答的 done run，断言出现；双任务交错时只按当前 taskId 判定。

### P1-8 本地非终态 run 没有对账：刷新/离线/服务端重启后永久“运行中”

- **现象**：`syncConversationTasks` 只把服务端返回的 task 转成 run patch；`applyServerTasks` 只遍历返回的 tasks。若本地快照保留了 `terminal:false` 的 run，而服务端任务列表为空（网关重启后 registry 是内存态、任务被 `MAX_TASKS_PER_CONVERSATION` 裁掉、或本次 listTasks 失败/离线），该 run 永远不终态。`buildItems` 的 `runsLive` 仍为真，footer 不显示；run group 会按非终态显示“运行中”，计时器持续走。
- **证据**：`web/js/app.js:1210-1277`（只处理服务端任务）；`web/js/state/timeline.js:576-683`（`applyServerTasks` 仅遍历传入列表）；`web/js/components/chat-stream.js:1703-1742`（`runsLive`/`busy`）；`:848-864`（按 run 状态派生 group）；`mirror-gateway/tenant/registry.js:100-110`（每会话任务裁剪，100 条上限）；`web/js/app.js:1148-1150`（切会话重置 `activeTaskId`/`agentPhase` 但保留快照 taskRuns）。离线复现：`applyServerTasks(stateWithRunningRun, [], now)` 返回 `{}`，run 保持 running/terminal=false。
- **影响**：刷新后或网关重启后，之前运行中的任务永远转圈；用户发送下一个任务时 `registerRun` 才会把旧 run 标成 cancelled（见 P2-6 的副作用）；期间 footer/stream-end/停止状态都不可靠。
- **修复建议**：成功拉取到该会话的任务列表后，对本地仍非终态、但不在列表中的 run 标记为终端（如 `interrupted`/`failed` + 原因“任务状态不可用”），或至少不再让它们驱动 `running`/`busy`；`runsLive` 只统计当前最新轮次的 run。离线和 list 失败时不要伪造终态，但 UI 应显示“状态未知”而不是运行中。
- **验证方法**：seed 本地 run `terminal:false`，fake `listTasks` 返回 `[]`，断言 run 被收敛且 UI 无运行中/计时；模拟 listTasks 抛错，断言仍可手动重新同步且不会永远卡住。

### P1-9 `localStorage` 单键大快照 + 配额静默失败 + 内存/快照裁剪不一致

- **现象**：
  1. 所有用户、所有会话的状态都存在同一个 key `mioagent.workspace.v1`；每次保存整个 root 重新 `JSON.stringify`。单会话最多约 200 条×12000 字消息 + 300 条步骤（每条约 12k 字符）+ 120 条×12000 字思考，再加上 `taskRuns`/`approvals`，24 个会话很容易超过常见 5MB localStorage 配额。
  2. `writeRoot` 捕获 `setItem` 异常后 `return false`，**不抛错、不提示**；`saveConversationState`/`saveWorkspace` 的返回值在 `persistActiveConversation`、`switchConversation` 等处被忽略。配额满时刷新后丢失最新数据，用户无感知。
  3. 内存与快照上限不一致：app `appendMessage` 保存 300 条，`persistHistoryNow` 存 200 条消息/30 任务/300 步骤，而 `normalizeConversationState` 只保留 200 条消息/30 任务/300 步骤/120 条思考；`applyThinkingItem` 内存保留 200 条思考。刷新后丢掉最近的 100 条消息（如果内存有 300 条则会丢 100 条头部）、80 条思考；`taskRuns`/`taskTurns` 却仍保留对应映射，形成“有 run 无消息/无事件”。
  4. 旧版 `muse.mirror.history.v1` 仍在每次保存时写入（`persistHistoryNow` 的 `saveHistory(items)`），但 UI 只把它当作 `state.history`，除了继续写入外没有任何读取/展示路径（`app.js:327` 初始化、`1057` 只用于拼 items）；这等于把相似内容双写一遍，进一步消耗配额。
- **证据**：`web/js/state/conversations.js:55-71`（`writeRoot` 吞异常）；`:398-403`（`saveConversationState` 返回 `writeRoot` 结果）；`:339-355`（裁剪上限）；`web/js/app.js:393`（内存 300）；`:1036-1060`（`persistHistoryNow` 写 legacy history 200/30/300）；`:1075-1090`（`persistActiveConversation` 忽略保存结果）；`:327`（`history` 只被写入路径引用）；`web/js/state/history.js:133-170`（load/save 仍完整执行）。
- **影响**：长时间使用/多个会话/长回答后，可能静默无法持久化，刷新即丢消息；内存与刷新后的数据不一致，`taskRuns` 可能指向不存在的 user 消息，分组/归属错乱；双写 legacy history 浪费时间与配额。
- **修复建议**：为写入失败提供可见提示并降级（至少 toast/活动记录）；按会话分别存储或改用 IndexedDB/分段存储，并做总大小预算/压缩；统一内存、`persistHistoryNow`、`normalizeConversationState` 的上限（建议以 `taskRuns`/`taskTurns` 保留需要的最小集，或同步裁剪 taskTurns）；删除不再读取的 legacy `muse.mirror.history.v1` 写入或明确标记迁移完成。
- **验证方法**：在测试中填充近配额数据，断言保存失败被返回并在 UI 提示；构造 300 条消息 + 200 条 thinking + taskRuns 后保存→重载，断言保留集合与 taskTurns 一致；检查 storage key 体积与 legacy key 是否仍无读取；实测长对话刷新后最近消息完整。

---

## P2 —— 一致性、体验与半成品

### P2-1 用户取消后的本地终态不可回滚：`cancelAgent` 失败时服务端可能仍在运行

- **现象**：`cancelTask`/`interjectPrompt` 先本地 `cancelRun`（terminal cancelled、中断 steps），再 `await api.cancelAgent(taskId)`，失败被吞掉；`applyServerTasks` 对本地 terminal 的 run 永远“本地终态优先”，即使后续服务器 task 状态是 running，也不会回滚。本地显示“已取消”，服务端任务可能继续执行并消耗资源/写入结果，其事件被 sticky 忽略。
- **证据**：`web/js/app.js:4211-4234`、`:2686-2709`；`web/js/state/timeline.js:485-509`、`:631-636`（`prev.terminal` 分支只补 `userMessageId`）；`mirror-gateway/server.js:4142-4189`。
- **影响**：用户以为已停止，实际任务仍在运行；无法在 UI 看到真实终态或重试；服务端副作用继续。
- **修复建议**：取消请求失败且服务端 task 仍为 active 时，回滚本地 terminal（恢复 running 或进入 `cancelling` 后重试）并提示；或取消本地终态只在服务端确认后写入，期间显示“正在取消”。`applyServerTasks` 对本地 cancel 但 server active 的情况给出对账策略，而不是永久 sticky。
- **验证方法**：让 `/agent/cancel` 返回 500 / 超时，且 listTasks 返回 running，断言 UI 不谎报已取消；重试/刷新后状态与 server 一致。

### P2-2 `state.tasks[].status` 从不更新，活动页永远显示旧状态

- **现象**：`ensureTask` 新建任务时写 `status:'running'`；`sendPrompt` 用 `payload.status||'queued'` 添加，之后 `agent.phase`/`task.step`/`finish` 都不更新 `state.tasks` 的 status；活动页直接展示 `task.status`，因此已完成任务仍显示 `queued`/“等待真实浏览器执行。”或 `running`。快照 normalizer 也沿用该旧字段。
- **证据**：`web/js/app.js:1943-1962`、`:2900-2915`；`web/js/components/activity-page.js:33-41`；`web/js/state/timeline.js:315-377`（只改 taskRuns，不改 tasks）。
- **影响**：活动页/任务状态与真实 run 终态不一致；用户可见的“任务列表”不可信；刷新后仍如此。
- **修复建议**：在 `agent.phase`/error/`applyServerTasks` 终态时同步更新 `state.tasks` 的 `status/finishedAt`（或让 activity-page 从 `taskRuns` 派生状态）。
- **验证方法**：启动任务→done，打开活动页断言显示“已完成/done”而非 queued；刷新后保持。

### P2-3 仍有多处 UI 用全局 `agentPhase` 推导运行/终态

- **现象**：`deriveChatItems` 的 legacy 兜底用 `RUNNING_PHASES.includes(state.agentPhase)` 和 `activeTaskId`（`:869-899`）；无 run 的尾随 thinking 用全局 phase 判断 `terminalLike`（`:710`）；`buildItems` 的 `busy` 含 `phaseRunning`（`:1739-1742`）；`syncReceiptCards`/`syncGraderCards` 仍用 `RUNNING_PHASES + activeTaskId` 隐藏卡片（`:1983-1984,2021-2022`）。`RUNNING_PHASES`（`:1615`）不含 `human_control`，与 app 的 `isAgentRunningState`（也不含）、timeline 的 `RUNNING_ACTIVE_STATUSES` 三套集合不一致。残留全局 phase 一旦被迟到事件/旧任务卡住，会影响非活动任务、footer 和回执/验收卡显示。
- **证据**：`web/js/components/chat-stream.js:710,869-899,1615,1739-1742,1983-1984,2021-2022`；`web/js/app.js:2652-2654`；`web/js/state/timeline.js:36-39`。
- **影响**：违反“只有活动任务尾组可 running”的不变量；卡片隐藏条件与任务真实终态脱节；human_control 下 legacy 组显示错误。
- **修复建议**：组状态/计时/footer 全部只读 run；legacy fallback 仅限无 taskId 且明确标记的历史数据，不再用于新数据；receipt/grader 隐藏改用 `taskRuns[taskId].terminal`；把 phase 集合收敛为一个导出常量（或明确 `human_control` 的输入/展示语义）。
- **验证方法**：把 `state.agentPhase` 设为 `running` 而所有 run 已 terminal，断言没有组 running、footer 正常、回执/验收卡可见；新 legacy 组不因过期 phase 变 running。

### P2-4 只有最后一轮有 `turn-footer`，较早的失败/取消轮次没有收尾行

- **现象**：footer 只在 `lastUser && !busy` 时按最后一条 user 消息构造（`chat-stream.js:1743-1805`）。较早轮次的失败/取消，如果该任务后面还有最终回答（导致其末尾组 `isTrailingOfTask` 为 false，组头只能显示“已完成”），不会出现错误行或“执行失败/已取消”的轮次收尾；设计要求的每轮 footer 未实现。
- **证据**：`web/js/components/chat-stream.js:1743-1758`；`:815-845`（trailing 仅最后一组）；`:864`（组状态依赖 trailing）；`web/js/state/timeline.js:886-1051`（`buildTurns` 本应承载轮次级状态但无人调用）。
- **影响**：多轮对话中旧的失败可能完全不可见；只有最后一轮可解释状态；历史错误难以定位。
- **修复建议**：按 `buildTurns` 或等价的轮次分组为每轮生成 footer/错误行；失败由轮次 run 表达，不依赖组是否 trailing。
- **验证方法**：两轮对话，第一轮 phase error 且有阶段回复，第二轮成功；断言第一轮仍有“执行失败”行，第二轮“已完成”，两者都有耗时。

### P2-5 组耗时使用整任务耗时，拆组后每个组都显示总时长

- **现象**：`groupTimingInfo` 无论哪个 group，都用 `run.startedAt` 作开始、`run.finishedAt` 作结束；任务因中间 agent 回复/审批被拆成多个 run-group 时，每个组的 duration 都是整个任务的时长；较早已关闭的组在任务仍运行时用 `lastTs` 兜底，任务终态后则统一用 run.finishedAt。当前组头把 `durationText` 显示为“共 N 秒”。
- **证据**：`web/js/components/chat-stream.js:1093-1113`（timing 逻辑）、`:1188-1196`（duration 计算）、`:1231-1236`（展示）。
- **影响**：多组任务的各段耗时被夸大/重复；无法从组头判断每一段实际耗时；与摘要组合后产生误导。
- **修复建议**：为每个 group 记录首/末事件时间与关闭时间（或继承组内 run 的阶段时间），耗时使用组内 `min(startedAt)` / `max(finishedAt|ts)`；整任务耗时只在轮次 footer 展示。
- **验证方法**：一个任务产生两个由 agent 回复切开的 run-group，断言两个组的“共 N 秒”不同且分别接近各自事件区间；轮次 footer 才是整任务耗时。

### P2-6 多任务/多标签并发归属不正确（单 `activeTaskId`、单 `runningTask`、本地互斥不等于服务端互斥）

- **现象**：服务端 `handleTaskCreate` 没有“同一会话只允许一个运行任务”的检查；`applyServerTasks` 会为多个 active server task 都创建非终态 run；`deriveChatItems` 对每个 task 的 trailing 组都可判 running，可能出现同一会话多个“运行中”。前端只有单个 `activeTaskId`/全局 phase，`syncConversationTasks` 的 `runningTask` 循环变量只保留最后一个 active 任务；`registerRun` 在新一轮提交时会把所有其他非终态 run 直接在本地设为 cancelled，却不调用服务端 cancel（见 `timeline.js:190-203`）。另一标签页启动的任务在本标签没有 user 消息：`turnForEntry` 回退到最近 user 消息（`chat-stream.js:620-635`），其事件会挂到本标签的旧轮次；`clearPendingUser` 又会一次清掉所有 pending user 消息（`app.js:398-406`）。`pickUserMessageId`（`timeline.js:511-546`）用 ±1s 的创建时间窗口，快速连续提交也可能选到更晚的 user 消息。
- **证据**：`mirror-gateway/server.js:2845-3052`（无并发互斥）；`web/js/state/timeline.js:182-228,576-683`；`web/js/app.js:398-406,1213-1227`；`web/js/components/chat-stream.js:601-636,815-865`。
- **影响**：服务端真实运行但前端标记 cancelled/`ownership` 错轮；多标签与恢复场景下两个任务都显示运行中或挂错用户消息；澄清/计划卡/知识 chips 按 taskId 挂载也可能错位。
- **修复建议**：明确产品选择：要么服务端对同会话并发任务返回 409/排队（推荐），要么前端完整支持多 run（每个 task 独立 active、taskTurns 通过服务端任务列表/用户消息 id 对齐、按任务清 pending、禁止本地无条件取消其他 run）；`syncConversationTasks` 应处理全部 active task 而不是只取最后一个；修复 `pickUserMessageId` 的 ±1s 窗口（用服务端 userMessageId 或严格 `< createdMs` 且按时间最近）。
- **验证方法**：伪造两个 active task 的 listTasks，断言 UI 行为（只允许最新为 running 或两个都能正确显示）且切换/完成互不影响；从第二个标签页发送任务，断言本标签不会把它的回答挂到旧轮次；广播一个不带本地 user 的消息，断言不误归属。

### P2-7 迟到/孤立 thinking 与迟到新 step 仍可能在最终答案后产生新组；迟到消息按到达顺序排序

- **现象**：`deriveChatItems` 的“终态后孤立 thought 合并”只在 `!current` 时生效（`chat-stream.js:708-737`），如果此时已有另一个运行组（`current` 非空），或该任务之前没有任何组（`lastGroupItemForTask` 为空），迟到 thinking 会走 task/turn 变化 → 关闭当前组 → 新建一个组落在末尾。迟到的新 stepId（例如结果先到或 stepId 不一致）同理；迟到 chat.message 取到达时的 `nextSeq()`，会被排到最终答案之后。step 的 tool_result 因按 stepId upsert，基本结果能更新原 step；但“孤立 result（callId 缺失/不一致）”仍会产生新步骤行（`event-stream.js` 缺 callId 时 fallback `call-${ts}` 对调用和结果各生成不同 id，这是后端现有风险）。
- **证据**：`web/js/components/chat-stream.js:679-737`（late guard）、`:638-661`（raw 按 seq 排序）；`web/js/app.js:466-517`（新消息/更新按到达顺序）；`mirror-gateway/agent-core/event-stream.js:139-164`（无 callId 时调用/结果 id 分离）。
- **影响**：任务结束后屏幕底部又冒出“已完成（思考 1）/已完成（工具结果）”小分组，正是原 UX 问题的一种残留形态；乱序时归属不正确。
- **修复建议**：分组以 `taskId` + `turnKey` 为稳定归属；对终态任务的新事件始终合并到该任务已有组（无论当前是否有其他组），无组时丢弃/隐藏并记录；agent message 用 `taskId` 找所属轮次并以服务端排序字段（若有）插入；推动网关为事件提供稳定 callId/seq，缺 callId 时用同一事件关联键。
- **验证方法**：回放“task A 最终答案 → task B 开始 → task A 迟到 thinking/新 stepId/迟到 chat.message”，断言 A 的事件回到 A 的组/轮次，末尾没有新“已完成”组；无 callId 的 tool_call/tool_result 不产生两行。

### P2-8 sandbox 释放范围是全局的；`sandbox.release` 会清掉其他任务/会话的待审批卡

- **现象**：`resetConversationRuntime`（切会话/切用户）与 `destroySessionInternal` 都 emit 全局 `sandbox.release`；`autoMountSandboxUi` 的监听器遍历 `activeCards` 全部 destroy 并 clear。若同用户另一会话/另一任务有 pending 审批卡，切会话或销毁一个浏览器会话会把它一并移除；`cleanupPendingSandboxCards()` 也是全局的（任一任务结束/取消会删掉所有未 settle 的卡）。此外 `pendingSandboxPollInFlight` 的全局单飞（P1-6）会让新会话在旧 poll 未返回时错过即时补拉。
- **证据**：`web/js/app.js:1157-1199`（resetConversationRuntime release）、`:2620-2628`（destroySession release）、`:1929-1937`（全局 cleanup）；`web/js/components/sandbox-card.js:288-298`（release pending）、`:317-322`（release 清空所有）；`web/js/app.js:1882-1894`。
- **影响**：其他仍在等待审批的任务卡消失（虽可通过下一次 poll 恢复，但有窗口期/延迟；若任务不在运行轮询则可能一直缺失）；销毁一个无关 session 误伤其他任务。
- **修复建议**：每张卡记录 `conversationId/taskId/sessionId/requestId`；release/cleanup 按 conversation/task 过滤；`destroySession` 只释放关联该 session 的卡；全局单飞按会话分桶或可取消；`sandbox.release` 语义改成“释放本会话”或携带 scope。
- **验证方法**：两个会话各有 pending，切走再切回不丢另一会话卡；销毁 session A 不影响 session B 的卡；任务 A 结束只清除 A 的 pending 卡。

### P2-9 上下文透视的 `saveContextOverrides` 未接线，且服务端预览/任务也不会应用 overrides

- **现象**：`context-lens.js` 在开关变更时调用 `ctx.actions.saveContextOverrides?.(overrides, meta)`；`ctx.actions` 中**没有这个键**（可选调用静默跳过，只有 `persistLocalOverrides` 写 localStorage）。同时 `POST /api/mirror/context/preview` 的 `handleContextPreview` 不读取 `body.overrides`，`buildPromptPrefix` 也没有 overrides 参数；`createTask` 不接受 overrides。于是 UI 上“可按段关闭本次发送”的开关只影响本地 localStorage 与本地显示，既不改变预览，也不改变下一次实际注入。
- **证据**：`web/js/components/context-lens.js:20,1829-1845`（调用 saveContextOverrides）；`web/js/app.js:4321-4615`（ctx.actions 无该键）；`mirror-gateway/server.js:3168-3235`（preview 不读 overrides）、`:1517`（buildPromptPrefix 签名）、`:5263-5266`（路由）；`web/js/net/api-client.js:288-293`（preview 原样发 body）。
- **影响**：用户以为已关闭某段注入，实际仍会发送；预览与真实 prompt 不一致，与“本次上下文”产品承诺冲突。
- **修复建议**：在 `ctx.actions` 暴露 `saveContextOverrides`（持久化到按会话/任务的作用域，并在 `openContextLens` 传入），`previewContext` 和 `createTask` 都带上 overrides；服务端 `buildPromptPrefix` 按 overrides 过滤对应段；若暂不实现，UI 应明确标注“仅预览，不影响发送”。
- **验证方法**：关闭某段后打开预览，断言预览该段被关闭/省略；用 fake DSH 读取实际 stdin，断言该段不出现；检查 `ctx.actions.saveContextOverrides` 为函数且持久化后重开仍生效。

### P2-10 死代码/死 API 未清理，时间线逻辑反而没有测试覆盖

- **现象**：
  - `timeline.js` 的 `buildTurns`（`:886-1051`）与 `RUN_TERMINAL_STATUSES`（`:36`）在 `web/js` 内无调用/导入；`buildTurns` 是 CHAT-UX 文档的 P1 骨架，目前完全闲置，且未进入测试。
  - `api-client` 的 `askTaskQuestion`、`cancelTaskV2`、`knowledgeStats`、`listFeedback`、`feedbackSummary`、`removeReceipt`、`runGrader`、`listGrades` 在 `web/js` 与 `tests/` 中均只有定义、无调用（`grep` 结果），其中部分对应后端路由已存在（`/api/mirror/knowledge/stats`、任务控制 `/ask` 等）。
  - `state.history` / `muse.mirror.history.v1` 只在 `persistHistoryNow` 中继续写入，没有任何读取渲染路径，属于遗留双写（与 P1-9 的配额问题叠加）。
  - `tests/` 中没有任何对 `taskRuns`/`taskTurns` 的引用；`grep -rn "taskRuns\|taskTurns" tests` 为空，v60 状态机与 v57 时间线逻辑没有自动化回归。
- **证据**：`web/js/state/timeline.js:36,886-1051`；`web/js/net/api-client.js:572-690`；`web/js/app.js:327,1036-1060`；`tests/` 目录无 `taskRuns`/`taskTurns` 引用。
- **影响**：维护者难以判断哪些是预留、哪些是漏接线；死 API 与文档/产品承诺脱节；新增时间线逻辑随时可能回归而无测试保护。
- **修复建议**：按产品意图接线（如 `buildTurns` 接入 per-turn footer、回执/验收用 `getGrade` 等）或删除；为 timeline 抽取的纯函数补 Node 测试；移除 legacy history 写入或补迁移说明。
- **验证方法**：CI 中 `grep` 无死导出（或显式标注预留）；新增 `tests/v62-chat-timeline-test.mjs` 覆盖 `registerRun/applyPhaseEvent/cancelRun/applyServerTasks`；`tests/run-all.mjs` 纳入。

### P2-11 `capRuns` 可能丢掉仍在活动的 run；`taskTurns` 不随 run 裁剪

- **现象**：`capRuns` 按 `startedAt` 排序后无条件删除最老的 key，不区分 terminal；若并发/陈旧导致存在超过 80 个 run 且最老的是非终态 run，它会从 `taskRuns` 消失，但 `taskTurns` 仍保留映射（且 `taskTurns` 只有快照 normalize 时限制 200，runtime 不 cap），之后该任务的迟到事件会被 `applyStepEvent`/`touchRun` 忽略或回退为无归属。`applyErrorEvent` 等写者也没有统一调用 `capRuns`。
- **证据**：`web/js/state/timeline.js:62,77-87,182-228`（capRuns 使用）、`:380-416`（applyErrorEvent 未 cap）；`:96-101`（turns）；`web/js/state/conversations.js:316-326`（taskTurns 200）；`:292-315`（taskRuns 200）。
- **影响**：超长对话或并发积压后，活动 run 被静默丢弃，UI 与 `taskTurns` 映射不一致。
- **修复建议**：`capRuns` 保留所有非终态 run，只淘汰最老的 terminal run；同步裁剪 `taskTurns` 中已无 run 的键；所有写入路径统一经过 cap；快照上限与运行时 `MAX_RUNS` 一致。
- **验证方法**：构造 81 个 run（最老为 running），断言新 run 进入后 running 仍在、被淘汰的是最老 terminal；断言 `taskTurns` 无孤儿；快照重载一致。

---

## 已核验 / 未发现问题的部分

- **计时器**：`syncRunClocks` 只有一个 `clockTimer`，`startClock` 有重入保护，`update()` 在没有 `[data-run-elapsed]` 时 `stopClock()`，`destroy()` 清理；未发现重复定时器或每次更新新建 interval 的泄漏（`chat-stream.js:1644-1652,2101-2103,2150-2153`）。注意计时基于 `state.taskRuns` 的 `startedAt`，因此 P1-2/P1-8 的数据问题会影响显示。
- **组 key/默认展开**：`run:${taskId}:${firstSeq}` 使用过滤后首成员，running 默认展开、终态默认收起、用户 override 生效（`chat-stream.js:783-789,1175-1178`）；空 thinking 在 raw 阶段被过滤，正常单任务场景下空组不会生成（`:646-649`）。
- **sandbox 补挂幂等**：`mountPendingRequest`/`hasMountedSandboxRequest` 以 `requestId` 去重，重复 WS/轮询不会重复创建 DOM 卡（`sandbox-card.js:224-286`）；`startPendingSandboxWatch` 有单例保护（`app.js:1918-1927`）。问题在“只增不减”与生命周期范围（P1-6/P2-8），不是重复挂载。
- **sticky 终态**：`patchRun` 对 `applyPhaseEvent/applyErrorEvent/cancelRun/upsertStep` 的迟到事件处理基本正确（`timeline.js:143-153,315-416,485-509`）；`normalizeTaskRuns` 确实保留 `terminal/outcome/status`（`conversations.js:292-315`，Node 复现确认）。唯一破口是 `registerRun`（P1-1）。
- **snapshot 字段**：`normalizeMessage` 已保留 `taskId/messageId/stream`（`conversations.js:163-188`），这一点与 CHAT-UX 修订说明一致；`taskRuns/taskTurns` 也已纳入快照并在切换时清空（`app.js:1124-1125`）。丢字段集中在 thinking/step（P1-2）。

---

## 验收用例建议

> 建议新增 `tests/v62-chat-timeline-test.mjs`（纯函数 Node 断言）与 fake-WS 回放（`.lead-chrome-test/` 或隔离网关+临时数据目录），以下用例覆盖本轮 P0/P1 根因；不要只在静态页面上检查。

1. **auto 模式连续两个任务**：无浏览器/无 session 启动任务 A、B，各收到 `text` 事件。断言：`messageId` 不同；两条 agent 气泡都在；A 的回答文本与 `taskId` 不被 B 改写；B 的回答位于 B 的 user 消息之后；footer 不显示“本轮未生成回答”。
2. **跨任务同开头回答**：任务 A/B 的首条回答前 80 字相同，间隔 <60s；断言第二条不被去重丢弃（修复 P0/P1-5）。
3. **POST/WS 竞态**：fake 环境让 `agent.phase done`（或 `error`）先于 `createTask` Promise resolve；断言最终 run terminal、不回到 queued；全局 phase/停止按钮与终态一致。
4. **刷新持久化归属**：构造带 `taskId` 的 thinking、带 `startedAt/finishedAt/interrupted` 的 step、`taskRuns` terminal 与 `taskTurns`；save→load；断言字段保留、思考仍归属原 task，刷新后没有新空组、没有错误的“运行中”。
5. **长会话刷新回灌**：本地 300 条消息 + 2 个较早完成且带 `finalText` 的 server 任务，刷新/切回；断言旧答案不被追加到末尾；`finalText` >12000 字时同步两次不重复；最新消息未被挤出。
6. **composer 运行态**：对 `agentPhase` 的每个值 `planning/running/browsing/awaiting_approval/cancelling/idle/done/error` 渲染 composer；断言 running/cancelling 空输入显示停止按钮且触发取消、有文本显示插话/排队及模式切换；idle/done/error 才显示普通发送。
7. **去重**：
   - 同一 `requestId` 两次 `sandbox.ready`，第二次带 `sessionId/token`：断言第二次不被丢，浏览器会话注册成功。
   - 两个任务 `chat.message` 同为 `m0` 且前 80 字相同：断言都保留。
   - 同一 `agent.phase done` 经 control+session 双通道：只执行一次清理/flush；`error` 不重复 toast/系统消息。
   - 切换会话/用户后同 id 事件不被旧去重表压制。
8. **turn-footer 误报**：构造当前轮次有回答但回答落在旧 seq 的旧 task 气泡（P0-1 复现）、有回答的正常轮次、真正无回答的 done 轮次；断言仅在真正无回答时出现“本轮未生成回答”。
9. **刷新/离线非终态收敛**：seed 本地 running run，`listTasks` 返回 `[]`；断言 run 收敛为终态、无运行中/计时、footer 可显示。再模拟 listTasks 失败，断言不伪造终态但不会永久运行（或明确“状态未知”）。
10. **sandbox pending 全生命周期**：任务 A pending → 取消 A → cleanup；boot/control-open 拉取仍返回 A（server 未 expire）时断言不重新挂卡；已挂卡在列表消失后自动 settle/移除；任务 B 的 pending 卡不被 A 的结束清理；切会话时在途 poll 不把结果挂到新会话。
11. **sandbox 释放范围**：会话 A/B 各有 pending，切走 A 再回来；断言 B 的卡保留；销毁 session A 不删除 B 的卡；`sandbox.release` 只作用于本会话/本 session。
12. **多任务/多标签归属**：同一会话两个 active task（或第二标签页启动 task）：断言不出现错误的 running/已取消；第二标签的 task 事件不会挂到第一标签的旧 user 消息；`clearPendingUser` 只清本 task 的 pending。
13. **context lens overrides**：关闭“记忆”段后，断言 `saveContextOverrides` 被调用并持久化；`/context/preview` 返回的该段被隐藏/省略；fake DSH 实际 stdin 不含该段；重新打开 sheet 开关状态保持。
14. **legacy/旧快照兼容**：加载没有 `taskRuns/taskTurns`、thinking 无 `taskId`、taskRuns 无 startedAt 的旧快照；断言不崩、不出现凭空“运行中”、不出现空组；旧数据可升级（可选迁移补 taskId）。
15. **localStorage 配额**：填充接近配额的数据后保存，断言失败被检测/提示；刷新后数据保留策略（统一裁剪或 IndexedDB）有效；`muse.mirror.history.v1` 不再无意义双写（或已迁移）。
16. **每轮 footer 与组耗时**：两轮对话第一轮 error + 阶段回复、第二轮成功；断言第一轮有错误 footer，第二轮有完成 footer；一个任务内由 agent 回复切开的两组各自显示独立耗时，轮次总耗时只出现在 footer。
17. **项目回归**：`node tests/run-all.mjs` 全绿；新增的时间线测试纳入 `run-all`；`node --check` 覆盖改动文件；两个视口 1264×900/1440×900 无溢出（沿用 V53 脚本）。

---

## 附：本报告用到的只读复现结果

```text
# 1) registerRun 复活终态（timeline.js）
registerRun(terminal run) ->
{"taskId":"t1","userMessageId":"m1","status":"queued","outcome":null,"label":"","startedAt":1700000000000,"finishedAt":null,"lastEventAt":1700000006000,"terminal":false,...}

# 2) applyServerTasks 空列表不收敛
applyServerTasks({taskRuns:{t2:running}}, [], now) -> {}

# 3) 快照 normalizer 丢字段（conversations.js）
step keys -> taskId,stepId,title,tool,status,inputDetail,resultDetail,detail,finished,ts,seq
thinking -> {"thoughtId":"th","kind":"thinking","text":"hi","stream":"snapshot","ts":...,"seq":3}  # 无 taskId
taskRuns kept -> terminal:true, status:"error", outcome:"failed"  # terminal 字段保留

# 4) auto 模式 messageId 碰撞（event-stream.js）
task-A/sessionId=null -> m0
task-B/sessionId=null -> m0
task-A/sessionId=sess-1 -> sess-1:task-A:m0
task-B/sessionId=sess-1 -> sess-1:task-B:m0

# 5) 去重逻辑模拟（同 app.js:1993-2015）
sandbox.ready #1 (no session) dup? false
sandbox.ready #2 (with session) dup? true        # 合法更新被丢
chat.message A m0 dup? false
chat.message B m0 (same first 80 chars) dup? true # 合法回答被丢
agent.phase without id dup? false / false         # 实际不去重
```

---

*审计人：v62-frontend（前端只读审计子代理）。本次未修改任何产品代码，未重启网关，未触碰 Muse 浏览器标签；仅写入本报告。*
