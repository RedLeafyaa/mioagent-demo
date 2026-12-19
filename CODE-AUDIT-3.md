# dockerdemo 第三轮后端审计（v62-backend，只读）

> 审计对象：最新快照 `HEAD b82cd83`（`feat: sandbox pending-request recovery ...`；本次采集时 HEAD 之后没有新提交）。重点覆盖 v58–v61 与 v55–v57 落地后的后端代码：`mirror-gateway/server.js`、`agent-core/agent-runner.js`、`sandbox/sandbox-store.js`、`task-control/grader/receipt/feedback/notes/knowledge/usage/compaction/plan/scheduler` 的 store，以及 `ws-server.js` 的会话控制通道。
>
> 审计口径：只读；只找状态机、并发/时序、隔离/泄漏、资源与契约漂移。已读 `CODE-AUDIT-2.md`、`ROADMAP.md`、`CONTRACTS.md`、`AGENT-FLOW.md`，并核对了 v58-delivery / v61-approval 的测试与当前 `tests/test-results.json`（18 文件通过）。
>
> 约束：本次**未修改任何产品代码、配置或测试，未重启网关**；除本报告外没有写文件。行号以 `b82cd83` 快照为准（并行提交可能造成 ± 偏移，文中均同时给出函数/符号名）。

---

## 一行总结

共发现 **16 个问题：P0 2 个 / P1 4 个 / P2 10 个**；最严重的是 **工作区路径仍按 userId 共享（跨租户文件互通，knowledge 只改了读端且默认根目录还错了一层）** 与 **conversation 控制通道广播不校验 tenant/user（可为任意 conversationId 领 token 并收到他人 agent 事件与 sandbox.ready 会话 token）**；其次集中在 **sandbox 审批请求不随任务取消/结束而撤销（v61 轮询会复活幽灵审批卡、取消后仍能批准启动）**、**ask-mode 失败路径不终结任务态**、**task-control 终态可被 update 覆盖**。

---

## P0 —— 多租户隔离/授权被打破

### P0-1 工作区仍按 `(userId, conversationId)` 共享：uploads / artifacts / DSH cwd 跨租户互通；knowledge 只隔离了扫描端

- **现象**
  1. v53 的“租户隔离工作区”修复只改了 `KnowledgeStore` 的扫描/读取路径（`.agent-workspaces/<tenant>/<user>/...`）；真正创建并读写工作区的 `stableWorkspace(userId, conversationId)` 仍返回 `.agent-workspaces/<user>/<conversation>`，**没有 tenant**。
  2. `agent-runner` 的 DSH cwd、`uploads/store.js` 的上传目标、`artifacts/store.js` 的交付物列表/删除都复用 `stableWorkspace`，因此 `tenant-a/alice/conv-1` 与 `tenant-b/alice/conv-1` 使用**同一个目录**：可互相看到/删除 uploads 与 artifacts，DSH 进程的 cwd 也可读到对方文件。
  3. 由此 `CODE-AUDIT-2` 的 P1-2 并未真正修复；同时读取端（knowledge）与写入端路径不一致，非默认租户的 workspace 文件根本不在扫描范围内（默认根目录另有 P1-1）。
- **证据**
  - `mirror-gateway/agent-core/agent-runner.js:190-192`（`stableWorkspace` 仅 `userId`+`conversationId`）；`:300`（runner 的 `workspace` 与 cwd）。
  - `mirror-gateway/uploads/store.js:78`（`stableWorkspace(ctx.userId, ctx.conversationId)`）；`mirror-gateway/artifacts/store.js:65-72`（`workspaceOf(ctx)` 忽略 tenant，list/remove 都走它）。
  - `mirror-gateway/knowledge/store.js:390-416`（v53 后扫描端按 `<tenant>/<user>`；`_rootsFor` 仅对 `legacyTenant` 追加旧的“无 tenant”布局 `<workspacesRoot>/<user>`——该布局本来才对应 runner 的实际写入路径，但默认根算错使其落到 `.agent-workspaces/default/<user>`，见 P1-1）。
  - `mirror-gateway/server.js:283`（`new KnowledgeStore({ libraryStore })`，没有覆盖 `workspacesRoot`）。
  - 实测（只读 node，未写产品文件）：
    - `node --input-type=module -e "import {KnowledgeStore} from './mirror-gateway/knowledge/store.js'; ..."` → `workspacesRoot=/home/aoi/bishe/dockerdemo/.agent-workspaces/default`，默认租户 `roots=[.../.agent-workspaces/default/default/alice, .../.agent-workspaces/default/alice]`；
    - 同时 `stableWorkspace('alice','conv-1')` → `/home/aoi/bishe/dockerdemo/.agent-workspaces/alice/conv-1`，两边不匹配。
- **影响**：多租户部署下，同一 userId 在不同租户会共享真实文件（上传件、交付物、agent 工作区内容），属于跨租户数据泄漏；同时 `<tenant>/<user>` 写入端从未实现，读端隔离只是“看不见”而不是“不共享”。`uploads`/`artifacts` 的列表/删除 API 会把对方租户的文件返回/删除。
- **修复建议**：把 tenant 纳入唯一的工作区键：给 `stableWorkspace` 增加 tenant（如 `stableWorkspace(tenantId, userId, conversationId)`，或 `stableWorkspace(ctx)`），同步修改 `agent-runner`、`uploads`、`artifacts`、`knowledge` 的默认根与 legacy 迁移；`knowledge._rootsFor` 中“legacy 可见”只应允许迁移逻辑，不应长期让默认租户跨布局读取；补一条 `tenant-a/alice` vs `tenant-b/alice` 的 upload/artifact/agent cwd 隔离回归。
- **验证方法**：单元测试：用临时 `WORKSPACES_ROOT`，分别以 `{tenantId:'ta',userId:'u',conversationId:'c'}` / `{tenantId:'tb',...}` 调 `stableWorkspace`、`UploadStore.add`、`ArtifactStore.list`，断言路径不同且 B 看不到 A 的文件；再加 knowledge `retrieve/search` 用真实写入路径而非手写 `<tenant>/<user>` fixture 的用例。

### P0-2 会话控制通道按 `conversationId` 扇出，不校验 tenant/user：可为任意会话领 token 并收到他人的 agent 事件与 sandbox token

- **现象**
  1. `handleSandboxControl` 对任意 `body.conversationId` 都签发 control token（token 的 `sid` 就是该字符串），只在 `controlTokens` 里记录调用者的 `tenantId/userId`，**不校验该会话属于该身份**（也没有会话归属表）。
  2. `resolveControlIdentity` 只校验 token 签名、`sid` 等于路径中的 conversationId、未过期；随后 `ws-server` 的 `broadcastControl(conversationId, event)` 只按 `state.conversationId` 匹配，**完全不比较 `state.identity.tenantId/userId`**。
  3. 结果：用户 A 以 `conversationId:"victim-conv"` 调 `/api/mirror/sandbox/control` 就能拿到控制 token，连接 `/ws/mirror/control/victim-conv` 后收到 B 的所有 `agent.phase/chat.message/task.step/knowledge.applied/agent.grade`，以及 `sandbox.request/sandbox.ready`——而 `sandbox.ready` 的 `publicView` 包含 `sessionId` 和浏览器 `token`（`sandboxBroadcastEvent` 通过 control 通道广播），可能直接接管他人浏览器会话。
  4. 对话 ID 是调用方可选字符串（缺省才生成随机 UUID），`default` 等常见值可直接碰撞；代码中 `controlTokens` 注释声称“so no cross-user event delivery is possible”与实现不符。
- **证据**
  - `mirror-gateway/server.js:3940-3958`（`handleSandboxControl` 按请求的 conversationId 签发）；`:510-531`（`controlTokens` 注释与内容）；`:2510-2532`（`resolveControlIdentity` 只核对 token/conversation）。
  - `mirror-gateway/ws-server.js:742-748`（`controlState.identity` 已保存）；`:914-923`（`broadcastControl` 的过滤条件只有 `conversationId`，没有 identity）。
  - `mirror-gateway/server.js:2417-2453`（`sandboxBroadcastEvent` 主路径 `broadcastControl`）；`mirror-gateway/sandbox/sandbox-store.js:319-345`（`publicView` 返回 `token`、`sessionId`）。
  - `mirror-gateway/ws-server.js:685-715`（control WS 鉴权仅校验 token 与 conversationId）。
- **影响**：任意已认证（demo 下甚至任意 X-User-Id）调用者只要知道/猜到对方的 conversationId，就能监听他人任务全过程、拿到 sandbox 会话 token；属于跨租户/跨用户的数据泄漏与浏览器控制权泄漏。v58 的 delivery、v61 的 pending 均依赖这条通道，风险随新事件增加。
- **修复建议**：把 `(tenantId,userId,conversationId)` 一起作为 control 通道/广播的归属键：`broadcastControl` 按 identity 过滤（或只在 `controlConnections` 中匹配 `identity`），并为会话建立服务端归属（或至少要求控制 token 的签发者拥有该会话/该任务）；`sandbox.ready` 的 token 不应广播到 control 通道，应只在 acquire/GET 请求的响应中返回；补一条双用户同 conversationId 的 WS 隔离用例。
- **验证方法**：用隔离端口启动网关（不碰 8790），A/B 两名用户使用同一 conversationId，B 触发任务或 sandbox.acquire，A 以该 conversationId 领取 control token 后连接 WS，断言 A 收不到 B 的 `chat.message`/`sandbox.ready`；再验证 A 无会话归属时不能领 token（或收不到事件）。当前代码下应能复现泄漏。

---

## P1 —— 功能失效 / 终态与状态机缺陷

### P1-1 `KnowledgeStore` 默认 `workspacesRoot` 多了一层 `default`：所有租户（含默认租户）的 workspace 文件都不进入知识索引

- **现象**：`DEFAULT_WORKSPACES_ROOT = path.dirname(stableWorkspace('default','default'))`，而 `stableWorkspace('default','default')` 已经是 `.agent-workspaces/default/default`；dirname 得到 `.agent-workspaces/default`，注释却写的是 `.agent-workspaces`。随后 `_userRoot` 再拼 `<tenant>/<user>`，得到 `.agent-workspaces/default/default/alice`，而实际文件在 `.agent-workspaces/alice/...`。`server.js` 又未覆盖 `workspacesRoot`，所以生产路径下 `_scanWorkspace` 永远扫不到真实工作区；默认租户的 legacy 根也落在 `.agent-workspaces/default/alice`，同样不匹配。
- **证据**
  - `mirror-gateway/knowledge/store.js:39-43`（注释与实际 `path.dirname` 差一层）；`:390-416`（`_userRoot`/`_legacyUserRoot`/`_rootsFor`）。
  - `mirror-gateway/server.js:283`（未传 `workspacesRoot`）。
  - 实测输出（只读）：`workspacesRoot=/home/aoi/bishe/dockerdemo/.agent-workspaces/default`；默认租户 roots 为 `.agent-workspaces/default/default/alice` 与 `.agent-workspaces/default/alice`，实际工作区为 `.agent-workspaces/alice/conv-1`。
  - 现有 `tests/v48-knowledge-test.mjs` 是显式传 `workspacesRoot` 并把夹具写在 `<root>/<tenant>/<user>`，因此没有覆盖生产默认根（测试绿不代表生产通）。
- **影响**：`knowledge.retrieve/search/read` 对上传件、交付物、任务生成的工作区文件基本失效，只剩 library 文本；`knowledge.applied`、prompt 的 `[相关资料]` 也少了这些来源。这是 v53“租户隔离知识索引”顺带引入的功能回归。
- **修复建议**：修正为 `path.dirname(path.dirname(stableWorkspace('default','default')))`（或直接导出/使用 `WORKSPACES_ROOT`），并在 `server.js` 显式传入；待 P0-1 完成 tenant 化后，把 `legacyTenant` 的回退限制为真正迁移期。补一条不传 `workspacesRoot`、写入真实 `stableWorkspace` 路径后再 search 的用例。
- **验证方法**：`node --input-type=module -e` 检查 `new KnowledgeStore({})._rootsFor({tenantId:'default',userId:'alice',conversationId:'c'})` 是否包含 `stableWorkspace` 实际父目录；再在临时数据目录写 `uploads/x.txt`，用默认构造的 store `search` 该内容，现应返回空。

### P1-2 审批请求不随任务取消/结束而撤销：v61 轮询会复活幽灵审批卡，取消后仍可批准并启动已取消任务，`pendingAcquires` 悬挂

- **现象**
  1. 工具级 `sandbox.acquire` 创建请求时，MCP `openSession()` 的 body 只有 viewport/quality，**从不带 `taskId`**；`handleSandboxAcquire` 于是写出 `taskId: null` 的请求。server 中 `sandboxStore.findByTask(task.taskId)` 在任务结束时永远找不到它，`setTaskResult` 也不会被调用。
  2. 任务被取消（`/api/mirror/agent/cancel` 或 task-control cancel）或超时结束时，没有任何逻辑删除 `pendingSandboxTasks` / 取消该任务的 `pendingAcquires` / `sandboxStore.expire` 对应请求。待审批的 acquire 仍停在 `pendingAcquires` 里直到 5 分钟 TTL；用户之后批准这张卡，`applySandboxApproval` 会放行已经无人等待的 acquire，`handleSandboxAcquire` 继续创建真实浏览器并标记 sandboxKeep，留下孤儿会话。
  3. legacy `sandboxMode:'ask'` 更直接：任务停在 `sandbox_pending` 时用户取消，`pendingSandboxTasks` 描述符仍在；之后批准会走 `applySandboxApproval → startApprovedSandboxTask`，它不检查任务是否已取消，`tenantRegistry.markRunning` 会把已 cancelled 的记录重新改成 running 并真的启动 agent（`controller` 已 abort，但子进程仍被 spawn，浏览器也被创建）。
  4. v61 的 `GET /sandbox/pending` + 5s 轮询/重连/boot/新任务开始时的 `syncPendingSandboxRequests` 会把**任务已结束的旧 pending 请求**重新挂成审批卡（服务端仍是 pending）。
  5. 页面轮询只在 `isAgentRunningState` 时跑，但 `agent.grade`/计划等场景的重连/boot 也会触发 `syncPendingSandboxRequests`；服务端侧没有“请求所属任务已终态”的过滤/撤销。
- **证据**
  - `dsh-standalone/mcp-browser/client.js:234-248`（`openSession` body 无 taskId）；`mirror-gateway/server.js:3814-3844`（acquire 用 `body.taskId`，实际为 null）。
  - `mirror-gateway/server.js:2364-2379`（任务结束只 `findByTask`，无“按任务撤销”）；`:3857-3869`（pendingAcquires 5 分钟定时器）；`:2484-2495`（`applySandboxApproval` 只负责 approve/deny）；`:2994-3001`（`pendingSandboxTasks` 只有 approve/deny/关机时删）；`:4142-4190`（cancel 不清理 sandbox）；`:4235-4241`（task-control cancel 只杀/abort）。
  - `mirror-gateway/server.js:2598-2604`（`startApprovedSandboxTask` 不看 `task.status`/`cancelRequested`）；`mirror-gateway/tenant/registry.js:222-230`（`markRunning` 无条件覆盖）。
  - `web/js/app.js:1881-1926,4740-4759`（boot/轮询/重连调用补拉）；`web/js/components/sandbox-card.js:255-281`（补拷挂载只过滤 pending 状态，不看任务现状）。
  - `mirror-gateway/sandbox/sandbox-store.js:146-152` 见 P2-8（pending 还会被挤出索引）。
- **影响**：取消/超时后用户仍可能看到并批准早已失效的审批；批准会启动已取消任务或创建无主浏览器会话（占 Chrome/端口/内存直到 reaper），`pendingAcquires` 悬挂 5 分钟；v61 的恢复机制放大了这个问题。
- **修复建议**：建立 `request → taskId` 绑定（MCP 从环境传 `MUSE_TASK_ID`，或由 acquire 的 task 绑定）；任务进入终态或 cancel 时按 task 撤销/过期 pending request、清 `pendingSandboxTasks`、resolve/清 `pendingAcquires`（给 denied/expired）：`startApprovedSandboxTask` 与 acquire 创建 session 前必须复核 task 仍为 running 且未 `cancelRequested`；`listPending` 只返回所属任务仍活跃的请求；给 `pendingSandboxTasks` 挂与 `SANDBOX_ACQUIRE_TTL_MS` 相同的服务端定时器（见 P2-2）。
- **验证方法**：隔离网关 + fake DSH：①`POST /tasks {sandboxMode:'ask'}` → `POST /tasks/cancel` 或 `/agent/cancel` → `POST /sandbox/:id/approve`，断言任务不回到 running、无新浏览器 session；②auto 模式用 fake MCP/直接 POST `/sandbox/acquire` 让请求挂起，任务超时后快速 `GET /sandbox/pending` 断言不再出现；③批准后断言 manager 无新增孤儿 session。

### P1-3 任务终态收尾路径不完整：ask-mode 拒绝/会话失败/核心不可用分支缺 task-control、inbox、终态事件；descriptor 泄漏；`runTaskInBackground` reject 只 log

- **现象**
  1. `finishDeniedSandboxTask` 做了 `tenantRegistry.finish` 与 `notifyTaskFinished`，但**没有 `trackTaskFinish`**：task-control 记录（创建时为 running）永久停在 `running`，`GET /task-control` 仍显示可暂停/可取消的“活动任务”。
  2. `startApprovedSandboxTask` 的会话创建失败分支、`AGENT_CORE_UNAVAILABLE` 分支与 `startAgentTask` 的 core 不可用分支，都只 `tenantRegistry.finish` / 广播，不调用 `trackTaskFinish`（error 分支连 `notifyTaskFinished` 也没有）；ask-mode 的会话失败分支还把终态 `agent.phase` 发到 `wsGateway.broadcast(control.controlSessionId || '', ...)`，而 legacy ask 请求的 `controlSessionId` 为 null，等于**发到空频道**，UI 收不到错误。
  3. `startApprovedSandboxTask` 建 session 失败的 catch 里已 `descriptor.started=true` 但**没有 `pendingSandboxTasks.delete(requestId)`**（删除只在成功路径 `:2657`），描述符/上下文永久留在 Map。
  4. `startAgentTask` 的 core 不可用分支有 `trackTaskFinish`，但没有 inbox/usage 记账（错误任务不计 `errors`、不发 `task_failed`）。
  5. `runTaskInBackground` 外层 `.catch`（`startAgentTask` 与 `startApprovedSandboxTask` 两处）只 `logger.error`；若它异常 reject，任务记录会停在 queued/running，无终态 `agent.phase`、无 task-control 收尾、`taskControlHandles`/`agentControllers`/`pendingSandboxTasks` 不释放。
- **证据**
  - `mirror-gateway/server.js:2576-2592`（`finishDeniedSandboxTask` 无 `trackTaskFinish`）；`:2622-2645`（session 失败：无 track/notify，`:2634` 广播目的地错误）；`:2683-2702`（core 不可用：无 track/notify）；`:2657`（只在成功路径删 descriptor）；`:1707-1725`（core 不可用无 notify）；`:1728-1730,2705-2707`（reject 只 log）。
  - `mirror-gateway/task-control/store.js:112-137`（create 默认 running）；`mirror-gateway/server.js:430-457`（`trackTaskFinish` 唯一写入终态的路径）。
  - `mirror-gateway/server.js:2958-3001`（ask 请求的 `controlSessionId` 为 null；`sessionId: null` 传入 create）。
- **影响**：这些任务在 task-control 里永远不终态，前端恢复卡片/暂停按钮可能把死任务当活动任务；ask-mode 失败用户在 UI 看不到终态错误；inbox/usage 漏记；descriptor 泄漏；异常 reject 时任务状态机会静默卡住。
- **修复建议**：把“任务收尾”抽成单一 helper（owner 校验后 `tenantRegistry.finish` + `trackTaskFinish` + `notifyTaskFinished` + 终态事件 + 清理 descriptor/handles/controller），所有失败/拒绝/cancel 分支都走它；`agent.phase` 一律经 `broadcastTaskEvent`/conversation control 通道（不要用 `controlSessionId` 当唯一目的地）；`pendingSandboxTasks` 只在收尾成功后删；`.catch` 走同一收尾（带 `AGENT_CORE_EXCEPTION`）。
- **验证方法**：隔离网关：①ask 任务 `/sandbox/deny` 后轮询 `GET /task-control?conversationId=…` 断言 `item.status === 'failed'` 且 inbox 有 task_failed；②用会失败的 fake/无效 session 触发 session 创建失败，断言 task-control 终态且 UI/收集的WS 上收到 error；③对 `runTaskInBackground` 注入一个抛错的 core 断言任务最终 failed（可用单测 stubbing）。

### P1-4 task-control 的 terminal sticky 不一致：`update()` 可覆盖终态；`INVALID_STATE` 被当作 404

- **现象**
  1. v54 的终态守卫只加在 `_setStatus`（`pause/resume/cancel`）；`update(ctx,taskId,{status:'done'|'failed'})` 不做终态检查，直接覆盖。`trackTaskFinish` 对“非 cancelled”结果调用 `update`。
  2. 竞态：用户通过 `POST /task-control/:id/cancel` 取消 → store 先置 `cancelled`，然后 abort 子进程；若 runner 已在此前完成 `final`/close 且 `tenantRegistry` 记录没有被置 `cancelRequested`（该 cancel 路由不调用 `tenantRegistry.cancel`），`finish` 可能得到 `done`，随后 `trackTaskFinish` 的 `update` 把 `cancelled` 覆盖成 `done`。任务控制状态与真实结果不一致。
  3. 终态任务再 pause/resume/cancel 时 `_setStatus` 返回 `{ok:false,error:'INVALID_STATE'}`，`handleTaskControlAction` 用 `if (!result || !result.ok) return taskControlNotFound(res)` 统一返回 **404 NOT_FOUND**，与契约（终态应为冲突/不可变更，非“不存在”）不符，前端会显示“任务不存在”。
- **证据**
  - `mirror-gateway/task-control/store.js:155-175`（`update` 无终态守卫，只有状态白名单）；`:177-204`（`_setStatus` 有 `TERMINAL_STATUSES` 守卫）；`:18-20`（终态集合）。
  - `mirror-gateway/server.js:438-454`（`trackTaskFinish` → `update`）；`:4220-4243`（动作路由把 `!ok` 一律 404）；`:4205-4207`（404 文案“受控任务不存在”）。
  - `mirror-gateway/server.js:4235-4241`（task-control cancel 不调用 `tenantRegistry.cancel`）。
- **影响**：cancel 与 finish 竞态时任务控制面板显示 done，用户以为取消成功；终态任务操作错误码误导客户端，前端无法区分“已结束”与“不存在”。这是 v54 终态守卫之后的剩余状态机漏洞。
- **修复建议**：`update` 同样拒绝覆盖终态（或只允许对非终态写 done/failed，且终态迁移必须带 expectedStatus/compare-and-set）；task-control cancel 时同步 `tenantRegistry.cancel`（或 `record.cancelRequested=true`）；`handleTaskControlAction` 对 `INVALID_STATE` 返回 409（带当前 `item.status`），仅 `NOT_FOUND` 返回 404；`trackTaskFinish` 遇终态记录应 no-op 并记录日志。
- **验证方法**：store 单测：create → update(done) → `pause` 返回 INVALID_STATE，但 `update(cancel)` 目前成功 = 复现；模拟 runner 完成后立即调 `/task-control/:id/cancel` 的竞态，断言最终状态与终止原因一致。HTTP 单测断言终态 pause 返回 409 而不是 404。

---

## P2 —— 一致性 / 资源 / 契约漂移

### P2-1 `agentControllers` 只增不删：每个任务永久保留一个 AbortController

- **现象**：`startAgentTask`/ask-mode 路径把 `taskId → AbortController` 放进 `agentControllers`；`runTaskInBackground` 结束只删 `taskControlHandles`，**不删 controller**。全文件 `agentControllers.delete` 只在 `manager.sessionClosed` 分支出现（且因 P2-9 几乎不命中）；shutdown 只 abort、不删除。任务按时结束时 Map 一直增长，`AbortController`（及其 signal 监听闭包）不会释放。
- **证据**：`mirror-gateway/server.js:1704,2979`（set）；`:2405-2410`/`:458-463`（只删 control handle）；`:5618-5625`（sessionClosed 删除）；`:5668-5670`（shutdown 只 abort）；grep 无其它 `agentControllers.delete`。
- **影响**：长运行网关内存随历史任务数线性增长；shutdown 时对已完成任务执行多余的 abort。
- **修复建议**：在统一收尾 helper 中 `agentControllers.delete(taskId)`（done/failed/cancelled/denied 全路径）；或改成 WeakMap/按会话清理。
- **验证方法**：隔离网关连续跑 N 个 fake DSH 任务后，用单测/导出检查 `agentControllers.size`；或代码审查 grep 断言删除点覆盖所有终态分支。

### P2-2 legacy `ask` 模式的 pending sandbox 请求只有 lazy TTL，没有服务端定时器

- **现象**：`handleTaskCreate` 的 `sandboxMode:'ask'` 只 `sandboxStore.create` + `pendingSandboxTasks.set`，没有 5 分钟定时器；`SandboxStore` 的 TTL 只在 `get/getUnsafe/listPending/_expireIfNeeded` 被调用时生效，到期才会触发 `onChange → finishDeniedSandboxTask`。官方前端已默认 `sandboxMode:'auto'`，但直接 API/旧脚本或用户关闭标签页后无人轮询时，任务会永远 `sandbox_pending/queued`，descriptor 永久保留；实测主前端靠 5s 轮询/boot 补拉才“碰巧”触发过期。
- **证据**：`mirror-gateway/server.js:2958-3001`（无 timer）；`mirror-gateway/sandbox/sandbox-store.js:76-84,169-184`（lazy expire）；`:3857-3869`（只有工具级 acquire 自己带 5 分钟 timer）；`:3059`（`SANDBOX_ACQUIRE_TTL_MS`）。
- **影响**：legacy ask 任务可能永久不终态（state machine）；描述符/请求内存泄漏；无 inbox 失败通知。auto 主路径不受此条影响。
- **修复建议**：在 `sandboxStore` 内为每个 pending 记录挂 unref'd 定时器（或服务器启动一个 sweeper），到期主动 `expire`；`pendingSandboxTasks` 同样 5 分钟超时后 deny/finish；统一收尾（见 P1-3）。
- **验证方法**：隔离网关发 `{sandboxMode:'ask'}` 后不调用任何 GET/approve，等 TTL（测试可缩 `SANDBOX_REQUEST_TTL_MS`）断言任务自动 failed 并收到 sandbox.expired（当前需等外部调用 store 才会发生）。

### P2-3 cancelled/aborted 任务被 notes 记成失败站点经验

- **现象**：任务结束写 notes 时，server 用 `status: result?.ok ? 'done' : 'error'`，把取消/abort（`result.ok===false`）也标成 `error`；而 `NotesStore.recordFromTask` 明确把 `cancelled/aborted` 列为 IGNORE_STATUS，设计上应忽略。结果取消的任务若 finalText/sources 含 URL，会写入“上次任务未成功：该站点可能不可用…”的失败 note，污染后续 prompt 的 `[站点经验]`。
- **证据**：`mirror-gateway/server.js:2269-2276`（status 映射）；`mirror-gateway/notes/store.js:43-44,388-406`（IGNORE_STATUS）。
- **影响**：用户主动取消/任务被 abort 时会错误怀疑站点不可用，后续任务看到错误提示；notes 还可能快速占满每站点 20 条上限，把真实成功经验拒绝掉（`HOST_LIMIT`）。
- **修复建议**：server 按 `finalRecord.status`/`result.error==='ABORTED'` 映射为 `'cancelled'`，或直接在 `recordFromTask` 调用处传 `ok:false` 的语义区分；cancelled 不写 note。补 fake-DSH abort 用例。
- **验证方法**：单测 `recordFromTask(ctx,{status:'cancelled'})` 当前已忽略；再补网关级：取消带 URL finalText 的任务后 `notesStore.list` 无新增 failure note（当前会新增）。

### P2-4 配额/用量只覆盖 HTTP `/tasks` 创建；scheduler 与 plan 批准可绕过，且计量点早于校验

- **现象**
  1. `usageStore.checkQuota` 与 `record(tasks:1,prompts:1,promptChars)` 只在 `handleTaskCreate` 里；`startAgentTask`（`:1684-1732`）完全不计量。`runSchedulerTick`（`:1805`）与 `handlePlanApprove`（`:4308-4314`）都直接调用 `startAgentTask` → 这两条入口**不检查每日配额、不计 tasks/prompts**，用户可用“排定/批准计划”无限绕开每日 50 次限制，`GET /usage` 的 tasks 统计也偏低。
  2. `handleTaskCreate` 在 model/attachments 校验与 `manager.getRuntimeInfo()` 浏览器可用性检查之前就 `record(tasks:1)`（`:2867` vs `:2874-2914,2941-2950`）；按当前文档这是“最前面计量”的设计，但会导致 400/503 请求消耗配额，与“成功任务配额”直觉不一致。
- **证据**：`mirror-gateway/server.js:2855-2871`（唯一 quota+metering）；`:1684-1732`（startAgentTask 无 usage）；`:1805`（scheduler）；`:4308-4314`（plan approve）；`mirror-gateway/usage/store.js:282-295`（checkQuota）。
- **影响**：配额形同虚设、用量报表失真；无效请求消耗配额。属于资源上限/计量一致性缺陷。
- **修复建议**：所有任务入口统一经一个 `startMeteredTask(ctx,...)`（checkQuota → 记录 → startAgentTask），或把计量下沉到 `startAgentTask` 并对 scheduler/plan 明确是否豁免（契约写明）；把失败校验/不可用请求的计量回滚或后置。
- **验证方法**：`MIRROR_DAILY_TASK_QUOTA=1` 下先创建一次普通任务，再用 plan approve / 排定到点触发，断言应 429/不启动（当前仍启动且 usage.tasks 不增）；或直接读 usage.json 对比。

### P2-5 自动验收（auto-grade）的边界：plan 草稿也被验收、无并发/取消/计量上限、grader 运行共享固定 `userId='grader'` 命名空间

- **现象**
  1. `autoGradeTaskIfDone` 只检查 `result.ok===true && finalRecord.status==='done' && prompt.trim()`，未排除 `task.planMode==='draft'`。plan 草稿任务完成也会额外启动一次 DSH 验收并保存/广播 `agent.grade`（可能对“只输出计划”的任务给出失败判定）。
  2. 每个成功任务 fire-and-forget 启动一个独立的 DSH grader 进程（默认开启，`MIRROR_AUTO_GRADE` 仅 env 关闭）；没有全局/用户并发上限、没有 AbortController 跟踪、shutdown 不取消；`defaultCallModel` 未把 `signal` 传给 `runAgentTask`（runner 自身同 timeout 兜底，但整机构级取消不可用）。突发多任务会同时拉多个 grader，最长 90s。
  3. grader 不计 usage/quota（其 token 成本不可见），且 `/api/mirror/grader/run` 可被同一用户反复调用触发 90s DSH（无节流）。
  4. `defaultCallModel` 固定 `userId='grader'`、`conversationId='grader-<taskId>'`：grader 工作区固定落到 `.agent-workspaces/grader/grader-<taskId>`，不同租户/用户使用相同 `taskId`（`/grader/run` 接受任意 taskId）会共享同一工作区目录；且每个被验收任务留下永久 workspace 目录（无清理）。注：DSH 新会话 id 默认是 `session-<uuid>`（`dsh-headless/lib/index.js:312`），因此这里主要是工作区/固定命名空间共享，而非跨租户复用同一 DSH 会话。
- **证据**：`mirror-gateway/server.js:324-393`（autoGrade 条件/启动/保存/广播）、`:2354`（调用点）；`:1533-1537` 与 `:2280-2295`（plan draft 流程）；`:5049-5083`（on-demand route）；`mirror-gateway/grader/run-grader.js:337-358`（固定 userId、conversationId、无 signal 传递）、`:403-465`（withTimeout 与调用）；`mirror-gateway/agent-core/agent-runner.js:190-192,300`（workspace 按 userId/conversation）。
- **影响**：额外 DSH 运行消耗成本、并发时可占满资源；plan 草稿被误验收；grader 工作区按 taskId 跨租户共享（相同 taskId 时）；磁盘目录随任务永久增长。ROADMAP 写的“设置可关”目前只有 env，没有 UI。
- **修复建议**：auto-grade 排除 plan draft（或显式 rubric 不同）；加并发信号量/队列与 AbortController，shutdown 时取消；grader 用量记账；`defaultCallModel` 把 `signal` 传给 `runAgentTask`；grader 工作区加入 tenant/独立临时目录并清理；补充 `MIRROR_AUTO_GRADE` / grader 路由到文档与设置。
- **验证方法**：fake DSH 计数：两个 plan draft 任务后断言无额外 grader 调用；`MIRROR_AUTO_GRADE=0` 不调用；并发 N 个任务观察 grader 并发上限（当前无）；用两个不同 tenant 相同 taskId 调 `/grader/run` 后检查 `.agent-workspaces/grader/...` 目录是否相同且是否残留。

### P2-6 task-control API 契约漂移：`?status=` 被忽略；空 body/无 `X-Conversation-Id` 时按契约调用会 404

- **现象**
  1. `CONTRACTS.md` 记录 `GET /api/mirror/task-control?conversationId=&status=`，实现 `handleTaskControlGet` 只读 `conversationId`/`taskId`，完全忽略 `status`。
  2. task-control 的 ownerKey 含 `conversationId`；`handleTaskControlAction`/`handlePlanApprove` 用 `taskContextFrom` 从 body/header 取 conversationId，缺失时 `userContextFrom` 会 `crypto.randomUUID()` 生成新 ID。于是按契约发送 `POST /task-control/:id/pause` body `{}`（且不带 `X-Conversation-Id`）会因 ownerKey 不匹配稳定返回 404“受控任务不存在”；文档未说明必须带会话头。
  3. 终态动作的 404 问题见 P1-4；文档只写“不存在 404”，没有 409 `INVALID_STATE`。
- **证据**：`CONTRACTS.md:452-457`（GET 支持 status；POST `{}`）；`mirror-gateway/server.js:4209-4218`（未处理 status）；`:4196-4203`（taskContextFrom）；`mirror-gateway/tenant/user-context.js:58-65`（缺失时随机 UUID）；`mirror-gateway/task-control/store.js:64-67`（ownerKey 含 conversation）。
- **影响**：按文档写客户端会间歇（无 header 时必然）404；按状态筛选任务不生效；API 与契约不一致。
- **修复建议**：实现 `status` 过滤（并用 STATUSES 校验）；要么让单任务动作按 `taskId` 在所有会话中 owner-scoped 查找（`getOwned` 语义），要么在文档/错误信息中明确必须带 `conversationId`；统一 409 语义并同步 CONTRACTS。
- **验证方法**：HTTP 测试：无 header 的 `POST /task-control/:id/pause` 现应 404，期望 200/409；`GET /task-control?conversationId=x&status=done` 当前返回所有状态。

### P2-7 时间预算提示仍是硬编码 8/8.5/10 分钟，与可配置 `MIRROR_TASK_TIMEOUT_MS` 脱节（CODE-AUDIT-2 P2-9 残留）

- **现象**：v58 已让软截止真正生效（runner 写 delivery state、MCP 对 `browser_*` 返回 TIME_UP），但 `timeBudgetHint` 仍固定写“总时限约 8 分钟（硬超时约 10 分钟）、约 8.5 分钟进入只交付、40 步硬上限”等；实际超时来自 `MIRROR_TASK_TIMEOUT_MS`（默认 600s），软截止为 `taskBudgetSoftDeadlineMs`（默认 0.85×，也可由 `MIRROR_SOFT_DEADLINE_RATIO` 覆盖）。测试用 1800ms 超时时 prompt 仍告诉模型 10 分钟。`AGENT-FLOW.md:333-336` 仍写“gateway 未传 onSoftDeadline、不消费 result.softDeadline，只有提示词约束”，与当前代码相反。
- **证据**：`mirror-gateway/server.js:1620-1626`（硬编码文案）；`:1880-1888`（env 可配 timeout/ratio）；`:2135-2155`（真实值传给 runner）；`mirror-gateway/agent-core/agent-runner.js:75,295-299`（默认/覆盖）；`AGENT-FLOW.md:333-336`；`tests/v58-delivery-test.mjs:421`（只断言含固定 `TIME_UP` 文案，不断言分钟数随配置变化）。
- **影响**：调短/调长超时或使用环境变量时，模型对剩余预算判断错误，容易过早/过晚收尾；文档与实现相矛盾，误导维护。
- **修复建议**：`buildPromptPrefix` 接收实际 `timeoutMs/softDeadlineMs` 动态生成预算文案（分钟/秒按配置渲染），或删除具体分钟数改为“以网关运行时 TIME_UP 为准”；同步 AGENT-FLOW/CONTRACTS 并加一条“超时=1800ms 时 prompt 不含错误分钟数”的测试。
- **验证方法**：隔离网关设 `MIRROR_TASK_TIMEOUT_MS=1800`，抓 fake DSH 的 stdin，检查 `[时间预算]` 是否仍写 10 分钟（当前会）；更新后断言动态值。

### P2-8 `SandboxStore._prune` 把 pending 请求从 `byOwner` 索引挤出，但保留在 `byId`：列表恢复丢待审批项 + 内存只增

- **现象**：每个 owner 最多保留 `maxRequests=200` 条；`_prune` 在超限时 shift 最老 id：若最老记录仍是 pending，不删 `byId`（只删列表项），且不停止循环。于是第 201 个请求到来时，最老 pending 不在 `byOwner` 里、`listPending` 看不到，但 `byId` 仍持有它；之后它被 decide/expire 后也再无机会从 `byId` 删除（`byOwner` 已不指向它），永久泄漏。若大量请求停在 pending（用户长期不批准），`byId` 可无限增长，v61 的 pending 补拉也会漏掉被挤出的请求。
- **证据**：`mirror-gateway/sandbox/sandbox-store.js:29-33,146-152`；`:169-184`（`listPending` 只遍历 `byOwner`）；`:198-203`（`getUnsafe` 仍可按 id 取）。
- **影响**：missed-card 恢复在请求多时不完整；内存增长且无法回收。
- **修复建议**：`_prune` 优先淘汰**终态**记录；若最老为 pending，不要把它从 `byOwner` 移走（或同时从 `byId` 删除并让 acquire 收到 EXPIRED）；给 pending 记录也挂 TTL（P2-2）；用 Map 迭代顺序或单独待处理队列保证有界。
- **验证方法**：store 单测创建 `maxRequests+1` 个 pending（不同 taskId），断言 `listPending` 仍能返回最老 pending 或对应 acquire 被显式过期；检查 `byId.size` 不随无效请求无限增长。

### P2-9 任务记录从不写入 `browserSessionId`：`onBrowserSessionClosed` 与租户级 WS fan-out 是死路径；删除浏览器不会中止任务

- **现象**：无论 auto 还是 legacy ask 路径，`tenantRegistry.create` 都传 `browserSessionId: null`；之后没有任何代码把真实 sessionId 写回 task 记录（`tenantRegistry.update` 的白名单也不含 `browserSessionId`）。因此：
  - `manager.on('sessionClosed')` 里 `if (record.browserSessionId === sessionId)` 永不成立，关闭/删除浏览器不会对仍在运行的任务调用 `terminateTaskControl`/`abort`（v3.8 注释的“未归属任务标 finished”不生效）。
  - `getLocalStateForSession(sessionId)` 遍历 `tenantRegistry.byKey` 的 `record.browserSessionId` 也永不命中，`sandboxBroadcastEvent` 里“按 tenant/user/conversation 分发给同 owner 的 MirrorSocket”是死代码（auto 模式本就无 session，但 legacy 也无绑定）。
- **证据**：`mirror-gateway/server.js:1691,2969`（create 时 null）；`mirror-gateway/tenant/registry.js:183-201`（update 白名单不含 browserSessionId）；`mirror-gateway/server.js:5612-5625`（sessionClosed）；`:2534-2552`（getLocalStateForSession）；`:2439-2453`（fan-out）；`mirror-gateway/tenant/registry.js:298-320`（onBrowserSessionClosed）。
- **影响**：用户删除/关闭浏览器会话后，DSH 任务继续空跑直到硬超时（浪费资源，用户看到“还在跑”）；租户级 WS 补发路径无效；进一步加剧“任务不终态”。
- **修复建议**：任务创建/打开 sandbox 时把真实 `sessionId` 写入 task 记录（允许更新该字段），或在 sandbox 请求/acquire 成功后按 taskId 绑定；sessionClosed 时按绑定中止任务并广播终态；`getLocalStateForSession` 改用该绑定或 `sandboxStore.sessionOwners` 的 owner 映射。
- **验证方法**：隔离网关 auto 任务运行中删除其浏览器（`DELETE /api/mirror/sessions/:id` 或让 session 关闭），断言 agent 子进程被终止且任务进入 failed/cancelled（当前不会）；单测 `getLocalStateForSession` 对真实任务返回身份。

### P2-10 文档/契约与测试口径漂移（v55–v61 未同步）

- **现象**
  1. `CONTRACTS.md` 顶部仍标 v4.8，全文没有 grader（`/api/mirror/grader/tasks|run`、`agent.grade`、`MIRROR_AUTO_GRADE`）、v58 delivery-only（`deliveryOnly/budgetHit/partial/TIME_UP`）、v61 `/api/mirror/sandbox/pending`、v60 taskRuns/taskTurns、`MIRROR_AUTO_GRADE` 的说明。
  2. `AGENT-FLOW.md:333-336` 仍写“软截止提醒不生效、网关未传 `onSoftDeadline`、不消费 `result.softDeadline`，只有提示词约束”，与 v58 已实现相矛盾；`AGENT-FLOW.md:481` 仍笼统列 receipt/feedback 路由无自动化用例——receipt 路由已被 `v58-delivery-test` 的 HTTP 断言覆盖，feedback 仍只有 store 级用例。
  3. `README.md:142` 与 `CONTRACTS.md:260` 写 **16/16、473 断言**，`tests/README.md:24,47` 写 **17/17、487 断言**；当前 `tests/test-results.json` 为 **18 文件通过**（已含 `v58-delivery-test.mjs`）。
- **证据**：`CONTRACTS.md:3`（版本 v4.8）；`grep -n "grader\|TIME_UP\|deliveryOnly\|sandbox/pending" CONTRACTS.md` 无契约条目；`AGENT-FLOW.md:333-336,481`；`README.md:142`；`CONTRACTS.md:260`；`tests/README.md:24,47`；`tests/test-results.json`（`passed: 18`，含 v57/v58）。
- **影响**：验收/对接方按文档实现会遗漏新事件与状态字段（budgetHit/partial/deliveryOnly/agent.grade/pending），并错误判断软截止未实现；测试数字无法作为当前基线。
- **修复建议**：在 CONTRACTS 补 v55–v61 章节（路由、WS 事件、字段、env、错误码 `TIME_UP`），更新 AGENT-FLOW 的 v49-budget 段落为 delivery-only 现状，统一 README/tests/README 的测试口径（或用脚本从 test-results 生成）；在 ROADMAP 标记软截止已落但真实模型仍待验证。
- **验证方法**：`grep` 三份主文档应能搜到 `agent.grade`、`deliveryOnly`、`sandbox/pending`、`MIRROR_AUTO_GRADE`；跑 `node tests/run-all.mjs` 后核对 `tests/test-results.json` 文件数与文档一致。

---

## 交叉引用表

### 1. 与 CODE-AUDIT-2 的核销关系（只列与本次范围相关项）

| CODE-AUDIT-2 | 当前状态 | 当前证据/说明 |
|---|---|---|
| P1-1 软截止提醒送不到 | ✅ 机制已落（v58：state file + MCP TIME_UP） | `agent-runner.js:371-388,459-481`；`mcp-browser/server.js:989-1032`；`tests/v58-delivery-test.mjs` 全绿。注意：prompt 分钟数仍硬编码（本轮 P2-7），文档仍写未实现（P2-10）。 |
| P1-2 知识/工作区不含 tenant | ❌ 未真正修复，且更糟 | 本轮 P0-1（工作区写入端仍共享 + knowledge 扫描端不匹配）与 P1-1（默认根错一层）；`CODE-AUDIT-2` 的复现应仍可复现。 |
| P2-1 task-control 终态守卫 | ⚠️ 部分修复 | `_setStatus` 已守卫（`task-control/store.js:184-196`），但 `update` 仍可覆盖终态、404 语义（本轮 P1-4）；`?status=` 未实现（P2-6）。 |
| P2-3 删除交付物后知识不失效 | ✅ 已修 | `server.js:3494-3501,3677` 调 `knowledgeStore.invalidate(ctx)`；但工作区根仍错（P1-1）所以“失效后索引为空”问题仍在。 |
| P2-4 知识构建无总时限 | ✅ 已加总预算 | `knowledge/store.js:57-59`（`buildTimeoutMs=3000`）、`_buildWithTimeout`；本轮不重复计数。 |
| P2-5 since/revision 基准 | 未在本轮范围复核 | 本轮未审 page-locator；保留上轮结论。 |
| P2-8 internal token 下 MCP 知识 401 | ❌ 仍成立（本轮只核对，未改） | `mcp-browser.patch.yml` 仍未转发 `MIRROR_TOKEN`；`buildDshEnv`（`agent-runner.js:139-152`）虽把 `process.env` 传给 DSH（因此 DSH 进程里有 `MIRROR_INTERNAL_TOKEN`），但 DSH MCP client 的 `buildChildEnv` 只合并 `scrubbedParentEnv()`（`dsh-mcp-client/lib/index.js:222-227`），而 `scrubbedParentEnv` 会丢弃 `/KEY\|PASSWORD\|SECRET\|TOKEN/i` 的名字（`dsh-subprocess/lib/index.js:102,120-125`）；patch 的 `env` 只显式转发 `MUSE_*`，没有把 internal token 改写成 MCP 读取的 `MIRROR_TOKEN`，故启用 internal token 时 knowledge_search/knowledge_read 仍无凭据。delivery 侧的 `MUSE_DELIVERY_STATE_FILE/SOFT/HARD_DEADLINE_AT` 不含敏感词，才可经 parent env 传给 MCP。 |
| P2-9 时间预算文案硬编码 | ❌ 残留 | 本轮 P2-7。 |
| P2-13 `lastAgentText` 只在 timeout/abort 回退 | ❌ 残留（未改） | `agent-runner.js:629-637` 仍只在 `(timedOut || aborted)` 时用 lastAgentText；非零退出无 final 时仍返回所有 text 拼接。 |
| P2-16 多实例 RMW 无并发锁 | ⚠️ 未变（已知限制） | 本轮不再重复计数；scheduler 多实例 claim 也仍在此限制内。 |
| P2-12 死方法/死路由 | 未在本轮逐项复核 | 如 `/api/mirror/sandbox/request` 仍存在；本轮未重复计数。 |

> 备注：`sandboxMode:'ask'` 已是 legacy，主前端在 `api-client.js:302` 仍默认 `sandboxMode:'auto'`；P1-2/P1-3/P2-2 中涉及 ask 模式的部分按“直接 API 调用者”影响评估。

### 2. 范围文件 → 发现

| 文件/符号 | 发现 |
|---|---|
| `server.js` `runTaskInBackground`（1930-2411） | P1-2（任务结束不撤销 pending）、P1-3（终态不完整/异常只 log）、P2-1、P2-4（未计量）、P2-9（不写 sessionId） |
| `server.js` `notifyTaskFinished`/`trackTaskFinish`（397-464） | P1-3（缺调用点）、P1-4（update 覆盖终态）、P2-3（notes status） |
| `server.js` `autoGradeTaskIfDone`/grader 路由（324-393,5049-5083） | P2-5 |
| `server.js` `handleSandboxAcquire`/`handleSandboxDecide`/`pending`/`handleSandboxControl`（3814-4060） | P0-2、P1-2、P2-2、P2-8、P2-9 |
| `server.js` `handleTaskControl*`/`handlePlan*`（4209-4331） | P1-4、P2-6、P2-4 |
| `server.js` `handleTaskCreate`/`startAgentTask`（1684-1732,2845-3053） | P2-4、P1-2、P2-2 |
| `server.js` `buildPromptPrefix`（1517-1680） | P2-7 |
| `agent-core/agent-runner.js` | P0-1（`stableWorkspace`/cwd）、P2-7（超时/软截止）、P2-13 残留 |
| `sandbox/sandbox-store.js` | P1-2（taskId null/TTL lazy）、P2-2、P2-8、P0-2（publicView token） |
| `task-control/store.js` | P1-4、P2-6 |
| `knowledge/store.js` | P0-1（读端/写端不一致）、P1-1（默认根） |
| `uploads/store.js`、`artifacts/store.js` | P0-1 |
| `notes/store.js` | P2-3、P2-1 的 site hint 依赖 |
| `usage/store.js` | P2-4 |
| `grader/run-grader.js` | P2-5（grader 工作区/固定命名空间） |
| `plan/store.js`、`scheduler/store.js` | 本轮未发现 store 层新状态机问题；入口配额绕过见 P2-4；scheduler 单进程 claim 在 `schedulerTickRunning` 保护下无新竞态，多实例仍需 P2-16 锁 |
| `ws-server.js`（控制通道） | P0-2 |

### 3. 契约/文档断言 ↔ 实现

| 来源断言 | 实现现状 | 结论 |
|---|---|---|
| `CONTRACTS.md:54-56` POST task-control `{}` → 200 | 无 `conversationId`（body/header）时 ownerKey 不匹配 → 404 | 契约需补 header 要求或按 taskId owner-scoped 查找（P2-6） |
| `CONTRACTS.md:452` GET task-control `?status=` | `handleTaskControlGet` 未读 status | 未实现（P2-6） |
| `AGENT-FLOW.md:333-336` 软截止“不生效、网关不消费” | v58 已落地并测试 | 文档过期（P2-10） |
| `CODE-AUDIT-2.md:35-45` 租户隔离只差工作区 | 工作区写入端仍未隔离，知识读端路径还错 | 未闭环（P0-1/P1-1） |
| `v61` 提交说明 “pending-request recovery” | 拉取接口已 owner-scoped，但控制通道另泄漏、请求不随任务清理 | 能力部分可用，有 P0-2/P1-2 |
| `MIRROR_AUTO_GRADE` 测试隔离 | 代码默认开启、仅 env 关闭；无 UI 开关/文档 | 功能存在但缺契约（P2-5/P2-10） |

---

## 优先修复建议（按收益）

1. **先修 P0-2**：控制通道广播加 identity 过滤 + 会话归属校验，并停止经 control 广播 `sandbox.ready` 的 session token。
2. **再修 P0-1/P1-1**：统一工作区键为 `(tenant,user,conversation)`，修 `KnowledgeStore` 默认根；这是 v53 的未完成修复，必须补齐迁移与真实路径回归。
3. **P1-2/P1-3/P1-4**：把 sandbox 审批生命周期绑定任务、统一任务收尾 helper、给 `update` 加 CAS/终态守卫并把 `INVALID_STATE` 映射 409。
4. **P2 高收益**：P2-4（配额入口统一）、P2-3（cancelled 不写失败 note）、P2-9（sessionId 绑定）、P2-1（controller 清理）、P2-5（grader 并发/排除 plan draft）。
5. **文档**：同步 v55–v61 契约与测试数字，避免后续验收继续按旧口径判断。

---

*审计人：v62-backend（第三轮后端只读审计）。本次**未修改任何产品代码**、未改配置/测试、未重启网关；只写入本报告 `CODE-AUDIT-3.md`。采集过程中仅运行了 git/log、读文件与若干只读 Node 检查（`knowledge/store.js` 路径解析、`tests/test-results.json` 读取），未产生产品数据写入。*
