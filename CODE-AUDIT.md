# dockerdemo 功能接线审计（v43-audit）

> 审计对象：v3.2–v4.2 多轮多代理并行开发的 demo 产物
> 审计口径：**只看功能层面的漏实现 / 断线 / 逻辑漏洞 / 半成品 / 前后端契约不一致 / 并发遗留重复冲突**。按用户要求，**不审计也不报告任何安全问题**（XSS、注入、鉴权绕过等）。
> 方法：脚本化交叉比对（api-client 方法 ↔ server 路由、ctx.actions ↔ 调用点、WS 事件 ↔ 前端 case、CSS link ↔ 文件）+ 逐功能端到端链路走查 + 重复/死代码 grep。
> 约束：本次审计**未修改任何代码**，未重启网关。

---

## 一行总结

共发现 **19 个功能问题**：**P0 0 个 / P1 3 个 / P2 16 个**（其中"重复/死代码/一致性"类 8 个）。核心 CRUD 功能（memory / skills / scheduled / library / goals / connectors / identity / usage / inbox / artifacts / tabs / 沙盒 / 审批）的 `api-client → 路由 → store → 原子落盘` 主链路基本完整；问题集中在**个别功能只做了一半（暂停按钮、计划审批状态机、inbox 事件、死组件）**与**多轮迭代遗留的重复/静默失效代码**。

---

## 分级发现

### P1 —— 部分场景功能坏掉 / 用户被 UI 误导

#### P1-1 「暂停 / 继续任务」是假按钮：UI 切换了状态，后端任务照跑
- **现象**：任务执行中 run-group 头部的暂停按钮，点击后图标变为"继续"且显示已暂停，但 agent 实际没有任何暂停；用户误以为任务停住了，任务仍继续产生动作、消耗配额。
- **证据**：
  - `web/js/components/chat-stream.js:419-447`：`pauseButton` 的 click 只改本地 `pausedTasks`（`:434-439`），再调用 `ctxActions?.resumeTask?.(taskId)` / `ctxActions?.pauseTask?.(taskId)`；`pausedTasks` 定义在 `:701`，全仓无任何后端读取。
  - 全仓 grep：`pauseTask` / `resumeTask` 在 `web/js/app.js:3686` 的 `ctx.actions`（共 50 个键）中**不存在**；可选链 `?.` 让缺失静默失败。
  - 后端能力其实是有的：`web/js/net/api-client.js:575,582` 定义了 `pauseTask` / `resumeTask`（→ `/api/mirror/task-control/:id/pause|resume`），`mirror-gateway/server.js:3308-3324` 有 `handleTaskControlAction`，`mirror-gateway/task-control/store.js:132-137` 有 `pause`/`resume`。
  - 但从没被任何组件或 app.js 调用——这是典型的"后端做完、前端接线漏了"的半成品。
  - 注：`mirror-gateway/server.js` 中除了 store 状态，也没有任何地方读取 `paused` 去真正中断/挂起 agent 循环（`agentControllers` 只用于 cancel，`server.js:3318`）；即使前端接上 API，暂停也不会影响正在跑的 agent。
- **影响**：功能完全不可用 + 误导性 UI；暂停期间产生的操作和费用无法避免。
- **修复建议**：
  1. `web/js/app.js` 的 `ctx.actions` 增加 `pauseTask: (id) => api.pauseTask(id)`、`resumeTask: (id) => api.resumeTask(id)`；
  2. `mirror-gateway/server.js` 的任务事件循环中消费 `taskControlStore.get(ctx, taskId).status === 'paused'`，在暂停时挂起事件转发（或在 agent-core 层实现真正的挂起/恢复）；只写 store 不改执行流是无效的。

#### P1-2 WebSocket `inbox.item` 事件前端没有 case：新通知不会实时到达收件箱
- **现象**：后端在审批、排定任务等场景推送 `inbox.item` WS 事件通知"有新消息"，但前端 `handleServerMessage` 的 switch 里没有 `case 'inbox.item'`，事件落到 `default` 被丢弃。用户打开收件箱页只能靠 `update()` 的轮询（`LOAD_INTERVAL_MS`）被动刷新，也没有任何未读角标提示。
- **证据**：
  - 后端广播点：`mirror-gateway/server.js:299`、`:1457`、`:3828`（`wsGateway.broadcastControl(..., { type: 'inbox.item', ... })`），且 `server.js:3905` 把 `inbox.item` 列入了 `DIRECT_WS_TYPES`，说明设计上是要直达前端的。
  - 前端：`web/js/app.js:1755-2140` 的 `handleServerMessage` 无 `case 'inbox.item'`（全仓 `web/js/` 中 `inbox.item` 字样只在无关注释中出现一次）。
  - `web/js/components/inbox-page.js:286-290` 的 `update()` 只在页面可见时按间隔 `load(false)`；`app.js` 的 state 中也没有 inbox 未计数字段（只有 `activityUnread`）。
- **影响**：通知实时性失效；"审批产生通知 → 用户立刻看到"的核心场景断了，用户必须碰巧打开收件箱页才能发现。
- **修复建议**：在 `web/js/app.js` 的 `handleServerMessage` 增加 `case 'inbox.item'`：触发一次收件箱数据刷新（让 `inboxPage` 提供 `refresh()` 并由 app 调用，或通过 store 增加一个 `inboxVersion` 计数触发 `inboxPage.update` 强制 load），并增加未读角标 state 与桌面栏/抽屉的红点渲染。

#### P1-3 `agent.phase` 的 `running` / `cancelling` 两个后端 phase 被前端白名单过滤成 `idle`
- **现象**：后端在任务开始/取消时分别广播 `phase:'running'`、`:'cancelling'`，但前端只接受 `['idle','planning','browsing','awaiting_approval','human_control','done','error']`，这两个值被兜底成 `idle`。任务运行中桌面顶部状态胶囊显示"就绪"，取消时也看不到"取消中"。
- **证据**：
  - 后端：`mirror-gateway/server.js:1502` `phase: 'running'`（任务启动）、`:3269` `phase: 'cancelling'`（取消）。
  - 前端：`web/js/app.js:1825` 的 `allowed` 数组不含这两个值；`:1826` 越界即 `phase = 'idle'`；`:1837` 写入 store。
- **影响**：状态机展示与后端不一致；用户无法从 UI 判断任务是在跑还是已停止，取消操作缺少即时反馈。
- **修复建议**：在 `app.js:1825` 的 `allowed` 增加 `'running'`、`'cancelling'`，并在 `:1827-1835` 的 `labels` 映射补上对应中文标签（如"执行中"/"正在取消"）。

---

### P2 —— 体验 / 一致性 / 半成品 / 重复遗留

#### P2-1 计划审批（approve/reject）不校验状态，可重复批准、重复启动任务
- **现象**：同一 plan 反复点"批准"会每次都启动一个新 agent 任务；已 reject 的计划仍可被 approve 执行，违反"拒绝后永不执行"的设计意图。
- **证据**：`mirror-gateway/plan/store.js:107-134` 的 `approve()`/`reject()` 只按 id 找记录，不检查 `status`（`:123` 的注释却声称 rejected 永远不可执行）；`mirror-gateway/server.js:3373-3385` 的 `handlePlanApprove` 每次成功都调用 `startAgentTask(ctx, ...)`。
- **影响**：重复消耗模型配额、产生重复任务/交付物。
- **修复**：`approve()`/`reject()` 遇到 `status !== 'draft'` 返回 `null`（或带 `error:'INVALID_STATE'`），`handlePlanApprove/Reject` 返回 409；前端 `plan-review.js` 对已决计划禁用按钮。

#### P2-2 `profiles-page.js` 整块死组件：未挂载且依赖的 4 个 API 方法不存在
- **现象**：v3.8 登录配置页写好但用户永远看不到；即使挂载也会因 API 缺失报错。
- **证据**：`createProfilesPage` 全仓 grep 只命中 `web/js/components/profiles-page.js:97,384` 自身；`web/js/app.js:16-35` 的 import、`:843-865` 的实例化、`:867-878` 的 `pages` 表均无 profiles。它调用的 `listProfiles/createProfile/removeProfile/touchProfile`（`profiles-page.js:293,314,338,344`）在 `api-client.js` 的 78 个方法中**全部不存在**；还依赖 `ctx.actions.openProfileInSandbox`（`:231-235`），app.js 也没有。`v38-profiles.css` 存在但**未被 index.html 引用**（见交叉表）。
- **影响**：整个 v3.8 profile 功能白做；`v39-remove-profiles` 代理显然移除了接线但留下了文件与样式。
- **修复**：确认功能已废弃则删除 `profiles-page.js` 与 `web/css/v38-profiles.css`；若要恢复则需补 api-client 方法 + server 路由（`server.js:3977-3996` 有 `/api/mirror/profiles` 路由和 `profileStore`） + app.js 挂载 + ctx action。

#### P2-3 `artifact-strip.js` 交付物条死组件：未挂载、state 无数据源
- **现象**：agent 产出文件的下载/删除卡片写好但从不渲染，用户看不到交付物。
- **证据**：`createArtifactStrip/renderArtifacts` 全仓只命中 `web/js/components/artifact-strip.js` 自身；`chat-stream.js:15-16` 只 import 了 `ask-user-card`/`plan-review`；`app.js` 的 `initialState`（`:230-305`）与 `conversationStateFor`（`:1081-1115`）都没有 `artifacts` 字段，而 `createArtifactStrip.update` 读的正是 `state.artifacts`（`artifact-strip.js:222-224`），永远为空。它用的 `downloadArtifact`/`removeArtifact` 在 `api-client.js:527,531` 存在——纯前端接线遗漏。后端 `listArtifacts` 路由齐备（`server.js:4113-4121`）。
- **影响**：v3.7 交付物展示能力完全不可用。
- **修复**：在 `app.js` 或 `chat-stream.js` 挂载该组件，新增 `state.artifacts`，在会话加载/任务结束时调用 `api.listArtifacts(conversationId)` 填充，并把 onOpen/onDelete 接到已有的 `downloadArtifact`/`removeArtifact`。

#### P2-4 重复 `case 'status':` —— 第二个分支永远不可达
- **现象**：`handleServerMessage` 的 switch 里有两个 `case 'status'`（`:1806`、`:2128`）；JS 只执行第一个，第二个的限流通知逻辑是死代码。
- **证据**：`web/js/app.js:1806` 的 `case 'status'` 处理 session status 并于 `:1822` `break`；`:2128` 的第二个 `case 'status'`（处理 `input_throttled`/`RATE_LIMITED`）永远进不去。
- **影响**：v4.2 的"后端限流提示"永远不显示；`mirror-gateway/ws-server.js` 也已不再发 `RATE_LIMITED`（改用 FIFO 消峰），所以目前影响有限，但代码本身是并发改动遗留。
- **修复**：删除第二个 `case`，把 `input_throttled` 处理合并到第一个 case 内（`status === 'input_throttled'` 分支）；或彻底删除（后端已不发）。

#### P2-5 重复 `/api/mirror/sandbox/acquire` 路由注册
- **现象**：同一个 pathname 在 `handleApi` 中注册了两次。
- **证据**：`mirror-gateway/server.js:3999-4002` 与 `:4160-4163` 均为 `if (pathname === '/api/mirror/sandbox/acquire') ... handleSandboxAcquire(...)`。
- **影响**：第一个先命中，第二个永远不可达；行为目前一致所以无功能差异，但属并发改动遗留，未来改一处忘一处会产生"改了没生效"的假象。
- **修复**：删除 `:4160-4163` 的重复块，保留一处。

#### P2-6 `planReviews` / `questions` 不进会话快照，刷新页面后草稿与澄清卡消失
- **现象**：Plan 草稿卡（`plan.draft`）和任务中澄清问答（`agent.question`）存于内存 state，但会话快照不保存它们；刷新后前端没有恢复机制，尽管后端 `planStore`/`taskControlStore` 已持久化且 `/api/mirror/plans`、`/api/mirror/task-control` 路由存在。
- **证据**：`web/js/app.js:1944`（写 planReviews）、`:1896`（写 questions）；`persistActiveConversation` `:1049-1067` 与 `conversationStateFor` `:1081-1115` 的字段列表均无 `planReviews`/`questions`；`api-client.js` 的 `listPlans`/`getTaskControl` 在前端**无任何调用点**（全仓 grep 只在 api-client 内）。
- **影响**：刷新页面后用户看不到待批准的计划和待回答的问题，只能靠后端资源"看不见地"存在；计划审批链在刷新后实际上断掉（没有重新加载入口）。
- **修复**：把 `planReviews`/`questions` 纳入会话快照；或会话加载时调用 `api.listPlans(conversationId)` / `api.getTaskControl({conversationId})` 重建这两个 state 分支。

#### P2-7 权限中心「记住本站」只实现了移除，没有添加入口
- **现象**：设置里的权限中心可开关"自动批准"、可删除已记住的站点，但没有任何 UI/API 调用去**添加**一个站点授权。
- **证据**：`web/js/app.js:3464-3556` 的权限中心只调用 `getApprovalScopes`、`setApprovalAuto`、`removeApprovalSite`；`api-client.js:543` 的 `setApprovalSite(host, mode)`（→ `/api/mirror/approval-scopes/site` POST，后端 `server.js:4012`）在前端**无调用点**。
- **影响**：`sites` 列表永远是空的（除非别的路径写入），"记住本站"能力实际不可用。
- **修复**：在权限中心加一个 host+mode 输入表单，调用 `api.setApprovalSite(host, mode)` 后 `applyScopes` 刷新。

#### P2-8 goals 编辑器改"进度%"保存后看不到效果（假保存）
- **现象**：用 current/target 建的目标，在编辑器里改进度百分比保存后卡片不变。
- **证据**：`web/js/components/goals-page.js:61-69` `percentOf()` 在 current/target 均有效时优先按 `current/target` 计算，只有缺失才用 `progress`；`openEditor` 初值取 `percentOf(item)`（`:364-371`），但 save 的 patch 只写 `progress`（`:409-416`），从不改 current/target；保存后 `load(true)` 重新按 current/target 渲染。
- **影响**：进度编辑是无效操作。
- **修复**：编辑时按百分比同步更新 current（`current = target * percent / 100`），或让 `percentOf` 统一以 `progress` 为准。

#### P2-9 inbox「只看未读」按钮初始视觉状态与实际筛选相反
- **现象**：初次打开按钮带 `is-active` / `aria-pressed="true"`（看起来筛选已开），但 `unreadOnly=false` 实际显示全部。
- **证据**：`web/js/components/inbox-page.js:72` `let unreadOnly = false`；`:80-82` 初始 class `v37-chip is-active`、aria-pressed `'true'`；`:85-87` 点击后才按 `unreadOnly` 同步。
- **影响**：首屏状态误导，轻微一致性问题。
- **修复**：初始 class 去掉 `is-active`、aria-pressed 改 `'false'`。

#### P2-10 activity 页分组标题硬编码「1 项排定任务」，与实际条数无关
- **现象**：任务分段下"今天"分组永远显示"1 项排定任务 · 今天"，无论实际有几条。
- **证据**：`web/js/components/activity-page.js:284-287` 把 `group === '今天' && activeSegment === 'tasks'` 的标题写死成该字符串。
- **影响**：文案错误。
- **修复**：改为真实计数（如 `${groups.get('今天').length} 项 · 今天`）或统一用 `group`。

#### P2-11 activity 页 `segment === 'browser'` 分支不可达（死代码）
- **现象**：`entriesFor` 里的 browser 分支永远执行不到。
- **证据**：`web/js/components/activity-page.js:67-76` 有 `segment === 'browser'` 判断；但 `SEGMENTS` 只有 tasks/sentinel/permissions/activity（`:7-12`），`setSegment` 按白名单校验（`:195-203`）。
- **影响**：无功能影响，纯遗留死代码。
- **修复**：删除该分支，或把 browser 段加进 SEGMENTS。

#### P2-12 计划 `approve()` / `reject()` 缺一次性状态保护（后端状态机）
- **现象**：与 P2-1 同源，从 store 层看 `plan/store.js:107-134` 不校验 status，任何状态都能再次 approve/reject。
- **影响**：见 P2-1（列出两条是为了分别定位 store 层与 server 层的修复点）。
- **修复**：store 层拦截 `status !== 'draft'`。

#### P2-13 一次性（once）排定任务非"恰好一次"
- **现象**：tick 先 `startAgentTask` 再 `markRun`（markRun 中才把 once 任务的 enabled 置 false），两者之间有窗口。
- **证据**：`mirror-gateway/server.js:1437-1463`；`mirror-gateway/scheduler/store.js:186-206`（`due()` 只看 enabled && nextRunAt<=now）、`:221`（markRun 才禁用）。
- **影响**：进程在窗口内崩溃/重启，once 任务可能重复触发。单进程的 `schedulerTickRunning` 守卫（`server.js:1429`）已挡住并发 tick，所以仅崩溃恢复场景受影响，轻微。
- **修复**：改成原子 claim（先 markRun/占位再执行）。

#### P2-14 `web/index.html` 引用 CSS 之外遗留一个孤立样式文件 `v38-profiles.css`
- **现象**：`web/css/v38-profiles.css`（存在）未被任何 `<link>` 引用，与 `profiles-page.js` 死代码配对。
- **证据**：交叉表 CSS 一节；`index.html:13-50` 共 35 个 link，目录 36 个 css，唯一未链接的是 v38-profiles.css。
- **影响**：无功能影响，但说明 profile 功能被移除时没收尾。
- **修复**：随 P2-2 一起删除。

#### P2-15 一批 API 方法 / store 方法有定义、有路由，但全前端无调用点（半成品）
- **证据**（全仓 grep 调用点为空）：`api-client.js` 的 `askTaskQuestion`（`:589`）、`cancelTaskV2`（`:583`）、`getTaskControl`（`:567`）、`listPlans`（`:617`）、`setApprovalSite`（`:548`，见 P2-7）、`getAuthMe`（`:192`）、`logoutAccount`（`:187`）、`cancelPendingSandboxRequests`（`:311`）、`requestSandbox`（`:329`）；store 层 `plan/store.js:137 get()`/`:160 remove()`、`usage/store.js:241 reset()`、`compaction/store.js:100 list()`/`:123 clear()`、`accounts/store.js:172 remove()`、`task-control/store.js:254 pendingQuestions()`。
- **影响**：功能承诺与实现脱节；例如计划一旦创建无法单条删除（列表上限 100 条后静默丢最旧），压缩历史只增不减无法清理。
- **修复**：按产品意图补 UI/路由接线，或从代码里删掉死方法；至少在文档中标注为"预留未接线"。

#### P2-16 多 store 的 read-modify-write 无并发锁（已知限制）
- **现象**：除 `profiles/store.js:189-202` 有 writeQueue 外，其余 store 都是同步 `readStore → 改 → writeStore`，单进程内安全，但多实例共享 `MIRROR_DATA_DIR` 会互相覆盖。
- **影响**：当前单实例 demo 无感知；作为并发开发遗留的一致性隐患记录。
- **修复**：若将来多实例部署，统一加写队列/文件锁；demo 阶段可在文档标注。

---

## 附：交叉比对表

### 1. `api-client.js` 方法 ↔ server 路由（78 个方法，全部有对应路由）

| api 方法 | 路径 | server 处理 | 状态 |
|---|---|---|---|
| `registerAccount/loginAccount/logoutAccount/getAuthMe` | `/api/auth/*` | `handleAuthApi` (server.js:1074-1140) | ✅ |
| `getHealth/getCases` | `/api/mirror/health`, `/api/cases` | `:3918`, `:3933` | ✅ |
| `getSessions/createSession` | `/api/mirror/sessions` | `:3937` | ✅ |
| `renewToken/navigate/setControl` | `/sessions/:id/{token,navigate,control}` | `:4203-4210` | ✅ |
| `listTabs/activateTab/createTab/closeTab` | `/sessions/:id/tabs[/activate][/:target]` | `:4187-4201` → `handleSessionTabs*` | ✅ |
| `destroySession` | `DELETE /sessions/:id` | `:4213` | ✅ |
| `decideApproval` | `/approvals/:id` | `:4221` | ✅ |
| `compactConversation` | `/compaction` | `:3942` | ✅ |
| `createTask/listTasks` | `/tasks` | `:3946` | ✅ |
| `createSandboxControl / sandbox/{get,approve,deny}` | `/sandbox/control`, `/sandbox/:id[/approve|deny]` | `:4003`, `:4164-4172` | ✅ |
| `requestSandbox` | `/sandbox/request` | `:4164` | ✅（前端无调用，P2-15） |
| `cancelAgent` | `/agent/cancel` | `:4179` | ✅ |
| `getConnectors/addConnector/removeConnector` | `/connectors[/:id]` | `:4025-4034` | ✅ |
| `getMemory/saveMemory/addMemoryItem/deleteMemoryItem` | `/memory[/items[/:id]]` | `:4036-4048` | ✅ |
| `listSkills/addSkill/removeSkill` | `/skills[/:id]` | `:4050-4058` | ✅ |
| `listScheduled/addScheduled/removeScheduled/toggleScheduled` | `/scheduled[/:id][/toggle]` | `:4123-4136` | ✅ |
| `listLibrary/addLibrary/removeLibrary` | `/library[/:id]` | `:4138-4146` | ✅（add 由 agent 自动调用，非 UI） |
| `uploadFile` | `/uploads` | `:4148` | ✅ |
| `getModels` | `/models` | `:4156` | ✅ |
| `createShare` | `/share` | `:4152` | ✅ |
| `listGoals/addGoal/updateGoal/removeGoal` | `/goals[/:id]` | `:4060-4070` | ✅ |
| `getUsage` | `/usage` | `:4073` | ✅ |
| `getIdentity/saveIdentity/resetIdentity/exportMirror/importMirror` | `/identity[/reset]`, `/export`, `/import` | `:4077-4092` | ✅ |
| `listInbox/markInboxRead/markAllInboxRead/removeInboxItem` | `/inbox[/read-all][/:id[/read]]` | `:4094-4111` | ✅ |
| `listArtifacts/downloadArtifact/removeArtifact` | `/artifacts`, `/artifacts/download` | `:4113-4121` | ✅（但前端 UI 未挂载，P2-3） |
| `getApprovalScopes/setApprovalAuto/removeApprovalSite` | `/approval-scopes[/auto][/site/:host]` | `:4008-4021` | ✅ |
| `setApprovalSite` | `/approval-scopes/site` | `:4012` | ✅（前端无调用，P2-7） |
| `getTaskControl/pauseTask/resumeTask/cancelTaskV2/askTaskQuestion/answerQuestion` | `/task-control[/:id/{pause,resume,cancel,ask,answer}]` | `:3952-3963` | ✅（pause/resume 前端漏接，P1-1） |
| `listPlans/approvePlan/rejectPlan` | `/plans[/:id/{approve,reject}]` | `:3965-3975` | ✅（状态机问题 P2-1） |

**无前端调用的已定义方法**：`getAuthMe`, `logoutAccount`, `cancelPendingSandboxRequests`, `requestSandbox`, `setApprovalSite`, `getTaskControl`, `listPlans`, `askTaskQuestion`, `cancelTaskV2`（详见 P2-15）。

### 2. WS 事件：前端 `handleServerMessage` case ↔ 后端广播

| 事件类型 | 后端广播点 | 前端 case (`app.js`) | 状态 |
|---|---|---|---|
| `hello` | ws-server.js:766 | `:1784` | ✅ |
| `status` | ws-server.js:874 | `:1806`（+ 重复的 `:2128`） | ⚠️ P2-4 |
| `pong` | ws-server.js:402,753 | `:2135` | ✅ |
| `agent.phase` | server.js:1184,1374,1502,1701,1987,2043,3269 | `:1824` | ⚠️ `running`/`cancelling` 被过滤，P1-3 |
| `agent.plan` | agent-core/event-stream.js:269 → server broadcastTaskEvent | `:1849` | ✅ |
| `agent.question` | server.js:3342 | `:1873` | ✅ |
| `plan.draft` | server.js:1658 | `:1916` | ✅ |
| `chat.message` | server.js:1180 | `:1945` | ✅ |
| `thinking/reasoning/*` | activity.log 转换 (server.js:1180 附近) | `:1980-1990` | ✅ |
| `task.step` | server.js:1573 等 | `:1992` | ✅ |
| `approval.required` | server.js:3821 | `:2038` | ✅ |
| `activity.log` | server.js:1573 | `:2074` | ✅ |
| `control.changed` | server.js:919 | `:2100` | ✅ |
| `error` | ws-server.js:272 | `:2109` | ✅ |
| `sandbox.request/ready/idle/denied` | server.js:1913-1925, 2043 | `:1768` → `emitSandboxEvent` 总线 | ✅ |
| `compaction.started` | server.js:2284 | **无 case** | ⚠️ 见下 |
| `inbox.item` | server.js:299,1457,3828 | **无 case** | ❌ P1-2 |
| `approval.decided` | server.js:3833（仅内部 onApprovalDecided）| **无 case**（前端也无需求） | ℹ️ 内部事件，无需前端 |

> `compaction.started` 后端有广播、前端无 case：目前它只是提示性事件（自动压缩在后台进行，前端无进度展示需求），影响轻微；若要展示"正在压缩"提示需补 case（列为 P2-15 同类"广播未处理"）。
> 后端 `toWsEvent`（server.js:3908-3914）会把非 `DIRECT_WS_TYPES` 的事件包装成 `{type:'status', status:<原type>, detail}`，前端 `case 'status'` 只处理 session status，不会展开 `status:'compaction.started'`——这类事件实际上也是静默丢弃的。

### 3. `ctx.actions`：调用点 ↔ `app.js` 定义（50 个键）

| 调用来源 | 调用的方法 | app.js 是否定义 | 状态 |
|---|---|---|---|
| `chat-stream.js:436,439` | `pauseTask`, `resumeTask` | ❌ 缺失 | ❌ P1-1 |
| `profiles-page.js:231-235` | `openProfileInSandbox` | ❌ 缺失 | ❌ P2-2（死组件） |
| 其余 40+ 个调用点（sendPrompt, setView, openDrawer, uploadAttachment, loadModels, decideApproval, takeOverFromApproval, toggleControl, reportFrame, refreshAll, copyMessage/editMessage/retryMessage/rateMessage/shareMessage 等） | — | ✅ 均已定义 | ✅ |

### 4. `web/index.html` CSS link ↔ `web/css/` 文件

| 检查项 | 结果 |
|---|---|
| `<link rel="stylesheet">` 数量 | 35（index.html:13-50） |
| `web/css/*.css` 文件数 | 36 |
| link 指向不存在的文件 | **0** |
| 存在但未 link 的文件 | **1：`web/css/v38-profiles.css`**（P2-14，与死组件 profiles-page 配对） |
| 重复 link | 0 |
| 跨文件重复选择器 | 大量版本叠加（如 `.muse-header` 出现在 components.css/v32.css/v35-skin.css，`.desktop-rail` 出现在 layout.css/v35-layout.css/v35-skin.css/v42-soft.css），均为按加载顺序覆盖的既定皮肤策略，未发现意外覆盖导致的属性冲突；不单列问题。 |

### 5. 组件挂载检查（26 个组件）

| 组件 | 挂载情况 |
|---|---|
| composer / chat-stream / browser-viewport / drawer / muse-header / desktop-rail / activity-page / welcome-view / sheet / confirm-dialog / input-bridge / sandbox-card / ask-user-card / plan-review | ✅ 已挂载且事件成对 |
| skills / scheduled / library / goals / ideas / usage / identity / inbox / connectors 页面 | ✅ 已挂载（`app.js:843-865`），各自 `update()` 在 render 循环中调用（`app.js:3983-3991`）且自带 self-throttle 加载 |
| **profiles-page** | ❌ 未挂载（P2-2） |
| **artifact-strip** | ❌ 未挂载（P2-3） |

---

## 端到端链路抽查结论（逐功能）

| 功能 | UI 入口 | API | 路由 | store / 持久化 | 事件/刷新 | 结论 |
|---|---|---|---|---|---|---|
| memory | settings 面板 | getMemory/saveMemory/add/delete | ✅ | MemoryStore 原子写 | 本地刷新 | ✅ 通 |
| skills | rail→skills | list/add/remove | ✅ | SkillStore | CRUD 后 load(true) | ✅ 通 |
| scheduled | rail→scheduled | list/add/remove/toggle | ✅ | SchedulerStore + 30s ticker 真正执行 | CRUD 后 load(true) | ✅ 通（once 有 P2-13 窗口） |
| library | rail→library | list/remove（add 由 agent 自动） | ✅ | LibraryStore | CRUD 后 load(true) | ✅ 通 |
| uploads/images | composer 附件 | uploadFile | ✅ | UploadStore | 附件随 prompt 传 backend | ✅ 通 |
| share | chat-stream 菜单 | createShare | ✅ | ShareStore + `/share/:id` 页面 | 复制链接 | ✅ 通 |
| connectors | rail→connectors | get/add/remove | ✅ | ConnectorStore | CRUD 后 load(true) | ✅ 通 |
| goals | rail→goals | list/add/update/remove | ✅ | GoalStore | 刷新 | ⚠️ 进度编辑假保存 P2-8 |
| ideas | rail→ideas | 无需 API（sendPrompt） | — | — | ✅ | ✅ 通 |
| inbox | rail→inbox | list/read/read-all/remove | ✅ | InboxStore | ❌ WS 事件丢 P1-2；初始筛选状态反 P2-9 | ⚠️ |
| usage | rail→usage | getUsage | ✅ | UsageStore | 手动/周期刷新 | ✅ 通 |
| identity | rail→identity | get/save/reset/export/import | ✅ | IdentityStore | 刷新 | ✅ 通 |
| artifacts | ❌ 组件未挂载 | list/download/remove（无调用） | ✅ | ArtifactStore | ❌ | ❌ 断 P2-3 |
| approval-scopes | settings 权限中心 | get/auto/remove | ✅ | ApprovalScopeStore | 刷新 | ⚠️ 无添加站点入口 P2-7 |
| task-control pause/resume | run-group 暂停按钮 | ❌ ctx.actions 缺失 | ✅ | TaskControlStore | ❌ | ❌ 断 P1-1 |
| task-control ask/answer | ask-card | answerQuestion | ✅ | TaskControlStore | WS agent.question | ✅ 通 |
| plan draft/review | plan-review 卡 | approve/reject | ✅ | PlanStore | WS plan.draft | ⚠️ 状态机 P2-1 + 刷新丢失 P2-6 |
| compaction | `/compact` 命令 | compactConversation | ✅ | CompactionStore | 系统消息 | ✅ 通（compaction.started 无展示，轻微） |
| tabs | browser-viewport | list/activate/new/close | ✅ | CDP 直连 | 手动刷新 | ✅ 通 |
| images | markdown.js | 无需 API（内联 URL） | — | — | lightbox | ✅ 通 |
| profiles | ❌ 死组件 | ❌ 方法不存在 | ✅（store 在） | ProfileStore | ❌ | ❌ 断 P2-2 |

---

## 修复优先级建议

1. **先修 P1-1 / P1-2 / P1-3**：这三个是用户能直接感知的"功能坏了"——暂停假按钮、通知不实时、状态显示错。
2. **再清理 P2-2 / P2-3 / P2-14 死代码**：profiles 与 artifacts 两块整功能要么补接线要么删，避免 lead 误以为已交付。
3. **补 P2-1 / P2-6 计划审批状态机与刷新恢复**：涉及任务重复执行与数据可见性。
4. **P2-4 / P2-5 重复代码**删除即可，成本极低。
5. 其余 P2 按体验问题排期；P2-16 作为已知限制记录即可。

---

*审计人：v43-audit（代码审计子代理）。本次审计未修改任何代码，未重启网关。*
