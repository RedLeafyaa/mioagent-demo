# dockerdemo 第二轮功能审计（v51-audit）

> 审计对象：最新代码快照 `HEAD 8597162`（并行代理仍在持续提交：本报告在 v4.8 知识索引／knowledge.applied chips／receipt-feedback 之后采集，审计结束时工作区另有未提交的 `mirror-gateway/server.js`（context-preview/grader 等 +254 行）、`dsh-standalone/mcp-browser/server.js`（+3 行）、`usage/store.js`、`usage-page.js`、`receipt-card.js` 修改及未跟踪的 `mirror-gateway/grader/`、`web/css/v51-context.css`、`web/css/v53-usage.css`、`web/js/components/context-lens.js`）。本报告行号以审计结束时的文件为准；并行提交可能再次造成 ±若干行偏移，但文中均同时给出函数/符号名可定位。
> 审计口径：只做**功能审计**（漏接线 / 前后端契约 / 重复与死代码 / 半成品 / 边界 bug），**不做安全审计、不报告安全类问题**；文中「知识索引串户」按**多租户功能隔离缺陷**记录，不展开安全评估。
> 约束：本次审计**未修改任何产品代码**，未重启网关，未修改除本报告外的任何文件。
> 方法：逐条核销 `CODE-AUDIT.md`（第一轮 19 项）；走查 v4.4–v5.1 新增链路（page-locator / server / knowledge store / agent-runner / mcp-browser / library-page / app.js / api-client / index.html+CSS）；用最小脚本复现知识索引租户隔离；grep/脚本做 API↔路由↔store↔MCP↔WS↔CSS 交叉比对。

---

## 一行总结

共发现 **17 个功能问题**：**P0 0 个 / P1 2 个 / P2 15 个**；第一轮 19 项中 18 项已修复（P1-1/1-2/1-3 与 P2-1~P2-14 均核销，**P2-15 部分残留**，P2-16 为未变的已知限制）。第二轮问题集中在：**知识索引的租户/失效/持久化边界**、**时间预算的「软截止提醒」实际无法送达**、**task-control 暂停状态机对终态任务不设防**，其余为 revision/增量定位细节、死方法与未完成接线。

---

## 分级发现

### P1 —— 部分场景功能失效 / 用户与 agent 被误导

#### P1-1 「软截止提醒」永远送不到 agent：时间预算的强制收尾实际只有硬超时
- **现象**：网关提示词向 agent 承诺「约 8.5 分钟时网关会尝试提醒你收尾；收到收尾提示后必须立即停止调用工具」，但 runner 在写入 prompt 后**立刻关闭 stdin**（DSH headless 是一次性读取到 EOF），软截止触发时 `sendFollowup()` 必然因为 `writableEnded === true` 返回 `false`。`softDeadline.fired=true` 只存在于结果对象里，agent 永远收不到收尾提示；服务端也没有传 `softDeadlineMs` / `onSoftDeadline`，且从不读取 `result.softDeadline`。所以「8.5 分钟软收尾」是空转，实际行为仍是等到 600s 硬超时被 kill（要么正常完成）。
- **证据**：
  - `mirror-gateway/agent-core/agent-runner.js:382-386`（写 prompt 后 `child.stdin.end()`）；
  - `mirror-gateway/agent-core/agent-runner.js:403-411`（stdin 已结束则 `sendFollowup` 返回 false）；
  - `mirror-gateway/agent-core/agent-runner.js:417-425`（软截止只置 `fired`/`sent=false` 并尝试 follow-up）；
  - `mirror-gateway/agent-core/agent-runner.js:55-57,54`（`SOFT_DEADLINE_RATIO=0.85`、硬超时默认 600s）；
  - `mirror-gateway/server.js:1952-1980`（`core.runAgentTask(...)` 未传 `timeout` / `softDeadlineMs` / `onSoftDeadline`）；`mirror-gateway/server.js:1522-1527`（提示词承诺 8.5 分钟提醒 + 6 分钟停止规则）；
  - `tests/v49-budget-test.mjs:135-136` 明确断言 `softDeadline.sent === false`，说明团队已知无法写入，但提示文本仍在承诺「会提醒」。
- **影响**：v49「time budget + forced wrap-up」的核心机制不成立。agent 可能在 8.5 分钟后继续调用工具直到 10 分钟硬杀；token 与时间预算仍可能被耗尽，只能依赖 prompt 里的软性步数估计。对排查问题的人也有误导（日志/结果里 `fired:true` 看似生效）。
- **修复建议**（二选一，必须前后端一致）：
  1. 若坚持 DSH 一次性 stdin：删掉提示词中的「网关会提醒你收尾 / 收到提示后…」承诺，改成纯前置约束（如步数/工具调用上限 + 固定 6 分钟规则），并在服务端把 `softDeadline` 用于**实际动作**（例如到 85% 时向用户 UI 广播「即将超时」、或直接以更短超时结束并保留部分答案）；
  2. 若要有提醒：把 DSH 调用改成可交互的双回合/流式 stdin，或改为两段式（软截止后以 `lastAgentText` + 收尾指令再跑一轮短任务），把 `onSoftDeadline` 真正接到 server 并写入日志/UI。
  当前状态下最低成本是方案 1，先消除虚假承诺。

#### P1-2 知识索引/工作区路径不含 tenantId：同一 userId 在不同租户下读到对方工作区文件（多租户功能隔离缺陷）
- **现象**：`KnowledgeStore` 的缓存键 `ownerKey(ctx)` 是 `tenantId + userId`，但实际扫描/读取的目录 `_userRoot(ctx)` / `_scanWorkspace(ctx)` 只按 `safeSegment(userId)` 拼到 `.agent-workspaces/<user>`，**完全忽略 tenantId**；agent 的 `stableWorkspace(userId, conversationId)` 同样不含 tenantId，uploads/artifacts 也落在这个目录。结果：`tenant-a/alice` 和 `tenant-b/alice` 共用同一工作区目录，各自的 `search/read/retrieve` 都会索引并读到对方的文件（library 条目仍按 tenant+user 隔离，只有工作区文件串了）。
- **证据**：
  - `mirror-gateway/knowledge/store.js:91-95`（ownerKey 含 tenantId）；
  - `mirror-gateway/knowledge/store.js:353-357`（`_userRoot` 只取 userId）；
  - `mirror-gateway/knowledge/store.js:396-413,407-429`（扫描只按 userId 定位 `userRoot`，无 tenant）；
  - `mirror-gateway/knowledge/store.js:830-841`（`read` 也只校验 `_userRoot(ctx)` 下的包含关系）；
  - `mirror-gateway/agent-core/agent-runner.js:169-171`（`stableWorkspace` 不含 tenantId；`uploads/store.js:82`、`artifacts/store.js:71` 均复用）。
  - 复现（未改产品代码，临时脚本）：在临时 `workspacesRoot/alice/conv-a/notes.md` 写入内容后，以 `{tenantId:'tenant-a', userId:'alice'}` 和 `{tenantId:'tenant-b', userId:'alice'}` 分别搜索，**两个租户都返回 `notes.md`**。
- **影响**：多租户部署下，任务 prompt 的 `[相关资料]`、`knowledge_search` / `knowledge_read`、工作区文件本身会在租户之间串数据；而 library 索引与缓存键又按租户隔离，表现为「同一个用户在不同租户看到不同 library，却看到同一批工作区文件」的不一致行为。属于功能性隔离契约破坏。
- **修复建议**：统一两个键——把 tenantId 纳入工作区路径（如 `.agent-workspaces/<tenant>/<user>/<conv>`，同步改 `stableWorkspace`、uploads、artifacts），或至少让 knowledge 索引键和 `_userRoot` 使用同一个 `tenant+user` 键并把已有工作区迁移；若短期不改目录结构，`ownerKey` 也不应包含未参与路径的 tenant（但最终应做真正的租户隔离）。并补一条「同 userId 不同 tenant」的离线回归用例。

---

### P2 —— 体验 / 一致性 / 半成品 / 重复遗留

#### P2-1 task-control 暂停/继续对终态任务没有守卫，且刷新后暂停状态丢失
- **现象**：
  1. `TaskControlStore.pause/resume/cancel` 直接走 `_setStatus`，不检查当前状态，任何 `done/failed/cancelled` 任务都能被改成 `paused` 或 `running`；`resume` 后永远停在 `running`（没有进程会再产生 finish 事件）。
  2. 服务端 `handleTaskControlAction` 把 `applyTaskControl(taskId, …)` 的返回值丢弃，只要 store 里存在记录就返回 `200 {ok:true}`；对已完成任务没有可暂停的进程，但接口仍成功、前端乐观 UI 也成功。
  3. 前端 run-group 头部对**每个**带 `taskId` 的分组都渲染暂停按钮（包括已完成的），点击后 `pausedTasks` 只是内存 Set；刷新/切会话后不读取后端 task-control 状态，暂停中的任务显示成未暂停。
- **证据**：
  - `mirror-gateway/task-control/store.js:137-147,175-186`（pause/resume/cancel 无状态校验，`_setStatus` 直接覆盖）；
  - `mirror-gateway/server.js:3924-3946`（`applyTaskControl` 返回值未检查，仍返回 `{ok:true}`）；
  - `web/js/components/chat-stream.js:540-580`（`pauseButton` 只要 `taskId` 就渲染；`pausedTasks` 本地 Set）；
  - `web/js/app.js:1107,1236-1301`（恢复卡片只恢复 plans/questions，不复原 task-control 的 paused 状态）；
  - `web/js/app.js:3952-3984`（pause/resume 只 toast，不更新/写回 task-control 状态）。
- **影响**：用户可以在已完成任务上点「暂停/继续」，任务状态被改写成 `paused/running`，与真实执行记录不一致；刷新后暂停中的任务失去暂停提示，再次点击会产生错误的「继续」请求。任务控制面板/API 的数据不可信。
- **修复建议**：store 的 `pause/resume/cancel` 对非 `running/paused` 状态返回 `INVALID_STATE`；`handleTaskControlAction` 在 `applyTaskControl` 返回 false 且任务无 live handle 时返回 409（或说明任务已结束）；前端仅对 active run 显示暂停按钮，并在恢复会话时用 `getTaskControl` 同步 `pausedTasks`/状态。

#### P2-2 `knowledge.applied` 的「参考资料」chips 不持久化，刷新或切换会话后消失
- **现象**：`knowledge.applied` 事件只把 hits 写入内存 `state.knowledgeApplied[taskId]`，会话快照 `persistActiveConversation` 不保存它，`conversationStateFor` 每次切换会话都重置为 `{}`；`messages` 里虽带 `taskId`，但没有恢复 hits 的接口/逻辑。于是刷新页面、切换会话再切回，agent 气泡上的《参考资料》chips 全部消失（消息正文还在）。
- **证据**：
  - `web/js/app.js:251-254`（initialState 定义 `knowledgeApplied`，仅内存）；
  - `web/js/app.js:1062-1076`（`persistActiveConversation` 保存 messages/tasks/steps/thinking/approvals/activity，无 `knowledgeApplied`）；
  - `web/js/app.js:1081-1115`（`conversationStateFor` 重置 `knowledgeApplied: {}`，见 `:1107`）；
  - `web/js/app.js:2079-2114`（仅 live WS 写入 `knowledgeApplied`）；
  - `web/js/components/chat-stream.js` 的 `knowledgeNode`（按 `message.taskId` 查 `state.knowledgeApplied`）。
- **影响**：新功能只在当前会话存活期内可见；历史对话无法说明「这条回答引用了哪些历史资料」，也无法据此点开摘要复核。与「跨会话个人资料」的产品定位冲突。
- **修复建议**：把 `knowledgeApplied` 纳入会话快照（或把 hits 冗余存到对应 agent message 上，随 message 持久化）；切会话/刷新后从快照恢复。若要支持旧会话，可提供按 taskId 查询的接口或仅在运行时展示并在文档标注。

#### P2-3 删除交付物后知识索引不失效：搜索仍返回已删文件，`read` 才 404
- **现象**：知识索引在 library 新增/删除、上传、任务结束时都会 `invalidate`，但 `/api/mirror/artifacts` 的 DELETE（以及其它直接删除工作区文件的路径）没有调用 `knowledgeStore.invalidate(ctx)`。artifacts 就是工作区文件（`artifactStore` 复用 `stableWorkspace`），所以删除后 5 分钟 TTL 内（或直到下一个任务结束）索引仍会命中该文件，`knowledge_search` 返回已删 sourceId，用户点「查看原文」/`knowledge_read` 才得到 NOT_FOUND。
- **证据**：
  - `mirror-gateway/server.js:3233-3241`（`handleArtifactsRemove` 无 invalidate）；
  - `mirror-gateway/server.js:2068,3416,3426,3441`（现有 invalidate 点：任务结束、library create/delete、upload create）；
  - `mirror-gateway/knowledge/store.js:887-890`（注释列出的失效点包含「account deletion」等，但 artifacts 删除未覆盖）；
  - `mirror-gateway/artifacts/store.js:14,71`（artifacts 位于 stableWorkspace 内，知识扫描会收）。
- **影响**：删除交付物后搜索出现「幽灵结果」，点开才报错；跨会话检索结果与实际资料状态不一致。
- **修复建议**：`handleArtifactsRemove` 成功后调用 `knowledgeStore.invalidate(ctx)`；后续任何直接写/删工作区文件的入口（artifact 清理、upload 删除、workspace 清理等）统一失效；可在 `ArtifactStore`/`UploadStore` 注入失效回调，避免漏点。

#### P2-4 知识索引构建没有总时限，且在任务启动前被串行 await：最坏可吃掉整个时间预算
- **现象**：`knowledgeStore.retrieve()` 在 `runTaskInBackground` 里被 `await` 完后才构建 prompt、启动 agent。索引构建最多扫描 500 个文件、5000 条目，逐文件读且每个文件 2s 超时（`fileTimeoutMs`），顺序执行且**没有整体 deadline/abort**。慢盘、网络盘或大量慢文件时，agent 还没启动就可能耗掉数十秒甚至更久（理论上 500×2s=1000s）。代码注释写「Best effort: index build failure or slowness must never break the task」，但只有 try/catch，没有超时/降级。
- **证据**：
  - `mirror-gateway/knowledge/store.js:41-54`（maxFiles=500、fileTimeoutMs=2000 等默认值）；
  - `mirror-gateway/knowledge/store.js:520-569`（`_readFileText` 单文件超时）；`:598-704`（`_build` 串行循环、无总超时）；
  - `mirror-gateway/server.js:1919-1928`（`await knowledgeStore.retrieve(...)` 在 `runAgentTask` 之前，catch 仅兜底异常）；
  - `mirror-gateway/server.js:1952`（agent 之后才开始，硬超时从这里算）。
- **影响**：知识检索会把任务启动拖延不可控的一段时间；用户会看到「已发送但半天没开始」，且真正留给 agent 的时间被缩短。与任务总时限/时间预算的目标冲突。
- **修复建议**：给 `retrieve` 包整体超时（如 1.5–3s，超时返回空 hits 并记录）；或把索引构建改为后台刷新 + 任务只读现有缓存（首次不阻塞）；`_build` 内用 `Promise.race`/AbortSignal 停止剩余文件读取。

#### P2-5 知识索引缓存键不含 conversationId，但构建顺序按当前会话优先；invalidate 期间的在飞构建仍会把旧结果交给等待方
- **现象**：
  1. 缓存键只有 tenant+user，但 `_build` 用 `ctx.conversationId` 决定「当前会话文件/库优先」以保证截断（400 chunks / 2MB / 500 文件）时当前会话资料先入索引。在会话 A 构建的索引在 TTL 内被会话 B 复用，B 的检索会沿用 A 的优先级顺序（B 的当前会话可能被截掉）。
  2. `_ensureIndex` 的 generation 校验只阻止旧构建写入缓存，但**仍然把旧构建结果返回给当时的调用方**；若构建进行中发生 upload/library 变更并 `invalidate`，等待中的调用方拿到的是变更前的索引（例如刚上传的文件检索不到），下一次才会重建。
- **证据**：
  - `mirror-gateway/knowledge/store.js:363-386`（缓存/单飞/generation 逻辑，`.then` 仍 `return entry`）；
  - `mirror-gateway/knowledge/store.js:603-623`（按 `ctx.conversationId` 排序 `currentLib/filesSorted`）；
  - `mirror-gateway/knowledge/store.js:891-905`（invalidate 清 cache/building、递增 generation）；
  - 调用方 `mirror-gateway/server.js:1919-1928`（每次任务 retrieve 都传当前 ctx）。
- **影响**：命中截断上限的用户可能看不到当前会话的新文件/新答案；并发上传后立即搜索/运行任务时可能拿到旧索引（表现为「刚传完搜不到」，重试才出现）。
- **修复建议**：把 conversationId 纳入缓存键（每会话索引有重复构建成本），或把「当前会话优先」改为查询期加权而非构建期截断；构建完成时若 generation 已变，重新入队一次构建并把调用方 await 到新结果（或明确返回 `stale:true` 并触发重建）。

#### P2-6 `since` 与当前 revision 不匹配时被静默忽略，且增量结果的 `baseRevision` 会报告错误的基准
- **现象**：`runLocateAction` 只在 `since === previousRevision` 时认作增量；不匹配时**不报错、不提示**，直接返回全量。更糟的是当请求同时带 `incremental:true` 和过期 `since` 时，`wantIncremental=true`，diff 实际相对 `previousRevision` 计算，但返回的 `baseRevision` 却直接填 `since` 的值。MCP/提示词据此告诉模型「增量结果相对 revision X」，模型会误以为 X 之后的变化已经覆盖。
- **证据**：
  - `mirror-gateway/page-locator.js:1693-1694`（仅匹配时增量）；
  - `mirror-gateway/page-locator.js:1720-1724`（`baseRevision` 无条件取 `since`，而非实际 diff 基准 `previousRevision`）；
  - `mirror-gateway/server.js:4281-4302`（只校验 `since` 是非负整数，不校验是否等于当前 revision）；
  - `dsh-standalone/mcp-browser/server.js:192-197,912-924`（工具只在传 since 时带过去）；`:547-566`（按 `baseRevision` 输出「相对 revision X」）。
- **影响**：revision 语义被破坏，模型可能在错误基准上做「只处理新增项」的判断（例如漏掉它在旧基准之后新增的元素）；这是 ref/revision 协议的核心不变量之一。至少应在不匹配时返回 `sinceMismatch`/`INVALID_SINCE` 或强制全量并明确告知。
- **修复建议**：`since` 不匹配时返回 `{ok:false,error:'STALE_REVISION'|'INVALID_SINCE', currentRevision, message:'请重新 locate'}`（或返回全量 + `sinceMismatch:true`、`baseRevision:previousRevision`）；`incremental:true` 时基准永远用 `previousRevision`，不要回显请求里的 `since`。

#### P2-7 增量 diff 的 fingerprint 含 `inViewport`、页面签名却不含：滚动会被误报为「元素变化」；超过 500 个元素时变化检测盲区
- **现象**：
  1. `elementFingerprint` 把 `inViewport` 计入指纹，但 `signatureOf` 明确把 `inViewport` 排除（为保证滚动不改变页面签名）。于是用户/agent 滚动页面后，仅因可见性变化的元素在 `diffElements` 里被标成 `changed:true`，增量 locate 会返回一堆其实没变的元素，浪费 token 且误导模型。
  2. `collectAll` 只取前 `MAX_SCAN=500` 个候选；`signatureOf` 基于截断后的 pairs 计算。页面上第 501 个之后的元素变化不会改变签名，也不会影响快照；ref/STALE_REF 检测在这些长页面上存在盲区（点击前 signature 校验可能放行已变化的页面）。
- **证据**：
  - `mirror-gateway/page-locator.js:1545-1551`（fingerprint 含 `el.inViewport`）；
  - `mirror-gateway/page-locator.js:114-138`（signature 排序并**排除 inViewport**，注释明确）；
  - `mirror-gateway/page-locator.js:431-473`（`MAX_SCAN=500` 截断 `reps.slice(0, MAX_SCAN)`）；
  - `mirror-gateway/page-locator.js:1636-1651,1654-1657`（STALE 校验依赖 snapshot.signature）。
- **影响**：增量输出噪声大、token 浪费；对长交互页面（列表/表格/繁杂 SPA），页面变化后旧 ref 可能不被判定为 STALE，存在「按旧快照操作」的风险（虽然 ref 本身指向的 DOM 节点仍连接时更安全）。
- **修复建议**：fingerprint 与 signature 使用同一套字段（二选一：都把 inViewport 排除，或都在显式滚动时更新基准）；snapshot 中记录 `truncated`，签名包含「截断」标记并在截断页面上对 ref 点击强制重新 locate 或使用更强的节点身份校验；需要时为超过上限的页面提供分页 locate。

#### P2-8 MCP 知识工具在配置了 `MIRROR_INTERNAL_TOKEN` 的部署下必然 401
- **现象**：网关支持 `MIRROR_INTERNAL_TOKEN`（或 `MIRROR_BRIDGE_TOKEN`）并要求内部接口带该 token；MCP client 读取的是 `MIRROR_TOKEN`。但实际被 DSH 加载的 patch（`mirror-gateway/agent-core/mcp-browser.patch.yml`）的 `env` 只转发 `MUSE_*`，**没有把 `MIRROR_INTERNAL_TOKEN` 转发为 `MIRROR_TOKEN`**（README 只说「由部署注入」，示例里是注释）。而 `knowledgeSearch/knowledgeRead` 调用 `request(..., {internal:true, identity:true})` 时没有 `sessionId`，`authHeaders` 因此没有 session token 可回退（`tokenFor('')` 为空），一旦网关启用 internal token，这两个工具**没有任何可用凭据**，必返回 401。browser action/evaluate 尚可靠 session token 回退（若网关接受，实际上 internal token 模式下同样要求 internal token，也会受影响）。
- **证据**：
  - `mirror-gateway/server.js:4051-4075`（`authorizeInternal` 在配置 internal token 时强制校验）；
  - `mirror-gateway/server.js:94`（`INTERNAL_TOKEN = process.env.MIRROR_INTERNAL_TOKEN || BRIDGE_TOKEN`）；
  - `mirror-gateway/agent-core/mcp-browser.patch.yml:12-22`（env 仅转发 MUSE_*，无 MIRROR_TOKEN）；
  - `dsh-standalone/mcp-browser/client.js:21-23`（读取 `MIRROR_TOKEN`）、`:110-118`（无 session 时无 token）、`:332-358`（knowledge 请求不带 sessionId）；
  - `dsh-standalone/mcp-browser/README.md:66`（手工示例 `MIRROR_TOKEN: !!js process.env.MIRROR_INTERNAL_TOKEN`，但未进生产 patch）。
- **影响**：任何启用内部 token 的部署下，`knowledge_search`/`knowledge_read` 完全不可用（模型会收到 401 错误），而本地默认（无 token + loopback）看起来正常，容易漏测。
- **修复建议**：在 `mcp-browser.patch.yml` 的 env 里增加 `MIRROR_TOKEN: !!js 'process.env.MIRROR_INTERNAL_TOKEN || process.env.MIRROR_BRIDGE_TOKEN || ""'`；并在 knowledge 工具的离线测试中加一个带 `MIRROR_INTERNAL_TOKEN` 的网关用例。若 MCP 进程无法继承该变量，就通过 gateway 下发的其他通道传递。

#### P2-9 时间预算提示硬编码 8/8.5/10 分钟与 6 分钟停止，和可配置的真实超时/关闭比脱节
- **现象**：提示词写死「总时限约 8 分钟（网关硬超时约 10 分钟）」「约 8.5 分钟提醒」「6 分钟内…」，而实际硬超时来自 `MIRROR_TASK_TIMEOUT_MS`（默认 600_000），软截止是 `timeout * 0.85`（默认 510s=8.5min）。测试用 1600ms 超时时，prompt 仍告诉 agent「约 10 分钟」，模型会对剩余预算产生完全错误的判断；运维调短/调长超时后该提示也必然失准。
- **证据**：
  - `mirror-gateway/server.js:1522-1527`（硬编码文案）；
  - `mirror-gateway/agent-core/agent-runner.js:54,274-278`（超时可配置、软截止按 timeout 比例）；
  - `mirror-gateway/server.js:1952-1980`（未把实际 timeout/softDeadline 或预算传给前缀构建）；
  - `tests/v49-budget-test.mjs:215-227`（用 1600ms 超时，却断言 prompt 含「8 分钟」文案）。
- **影响**：agent 的收尾时机与硬杀时间脱节；尤其短超时/压测/回归场景下几乎必然超时。文案与实现不一致也会误导后续维护者。
- **修复建议**：把 `buildPromptPrefix`/`timeBudgetHint` 改成按 runner 实际 timeout、softDeadlineMs 动态生成（如「硬超时 X 分钟；约 0.85X 分钟收尾」）；环境变量覆盖时同步变化。

#### P2-10 媒体库「查看原文」只取 4000 字且没有翻页，后端/MCP 已支持 offset/8000 但 UI 半接线
- **现象**：library-page 搜索结果点击「查看原文」只调用一次 `readKnowledge(sourceId, {maxChars:4000, offset:0})`，截断时只显示「已截断，仅显示前 4000 字」而没有任何「加载更多/下一页」入口；而 `KnowledgeStore.read` 与 `/api/mirror/knowledge/read` 本就支持 `offset` 与 1–8000 的 `maxChars`，MCP `knowledge_read` 也支持翻页。UI 侧只接了一半。
- **证据**：
  - `web/js/components/library-page.js:346-372`（固定 4000/offset 0、截断提示无操作）；
  - `web/js/components/library-page.js:419-425`（readKnowledge 默认 4000）；
  - `mirror-gateway/knowledge/store.js:803-885`（`offset`/`maxChars` 分页实现，最高 8000）；
  - `mirror-gateway/server.js:3456-3472`（GET 路由接受 maxChars/offset）；`dsh-standalone/mcp-browser/server.js:353-365`（MCP 支持 offset）。
- **影响**：长文档/长答案在 UI 中只能看开头 4000 字，用户无法在资料页读完；「已截断」成为死胡同，产品和后端能力不匹配。
- **修复建议**：在 `readKnowledge` 结果截断时提供「继续阅读」按钮，累计 offset 再请求（每次 4000/8000），或首屏直接取 8000 并在底部提示用 MCP/翻页；组件状态里保存 offset 与总字数。

#### P2-11 `browser_locate` 输出把「显示条数」写成「共 N 个」，截断时误导模型；removed 计数与截断细节不一致
- **现象**：`formatLocateResult` 在非增量分支输出「可交互元素（共 `${elements.length}` 个…）」，`elements` 是经过 `limit` 截断后的显示列表，而 store 返回的 `total` 才是页面全部可交互元素数；页面有 100 个候选、limit=30 时，模型看到「共 30 个，结果已截断」，会误判页面规模。增量分支同样用 `elements.length` 当「新增/变化」总数（虽然过滤后就是这个列表，但与 `data.changed` 含义不完全一致）。另外 `removedRefs` 被 `slice(0,20)`，而 `removed` 是全量，工具文字只报 removed 数；细节设计可以但需与总数口径一致。
- **证据**：
  - `dsh-standalone/mcp-browser/server.js:548-566`（用 `elements.length` 拼「共 N 个」）；
  - `mirror-gateway/page-locator.js:1705-1718`（返回 `total: allElements.length`，`elements` 已按 lim 截断）；
  - `mirror-gateway/page-locator.js:1583-1598`（`removedRefs` 仅前 20）。
- **影响**：模型对页面复杂度和是否看全产生错误认知；可能反复 locate 或盲目操作被截断之外的元素。
- **修复建议**：工具输出使用 `data.total`（过滤后的 total 更好，例如服务端增加 `matchedTotal`/`filteredTotal`），并明确「显示 X / 共 Y」；MCP 层也可直接消费 `total` 字段。

#### P2-12 死方法/死路由仍未清理（第一轮 P2-15 残留，新增 `knowledgeStats` 也未接线）
- **现象**：第一轮列出的无调用点 API 中一部分被删除或接线修复，但仍有：
  - 前端 `api-client`：`askTaskQuestion`（`:584`）、`cancelTaskV2`（`:577`）、新增的 `knowledgeStats`（`:427`）全仓无调用；
  - 网关路由：`/api/auth/logout`（`server.js:1208`）、`/api/auth/me`（`:1217`）、`/api/mirror/sandbox/request`（`:5014`）前端/现有客户端无调用（sandbox MCP 走 `/sandbox/acquire`）；
  - store 方法：`planStore.get/remove`（`plan/store.js:157,180`）、`usageStore.reset`（`usage/store.js:241`）、`compactionStore.clear`（`compaction/store.js:123`）、`taskControlStore.pendingQuestions`（`task-control/store.js:259`）无调用。
- **证据**：如上路径行号；全仓 grep 结果（排除自身定义）为 0 调用点；第一轮 `CODE-AUDIT.md:137-140` 的 P2-15。
- **影响**：功能承诺与实现脱节，维护者难以判断哪些是预留、哪些是漏接线；`knowledgeStats` 明明后端有计算接口却前端不展示索引状态，属于 v4.8 新功能的半成品。  
- **修复建议**：按产品意图补 UI（如媒体库显示 `knowledgeStats` 的索引统计、计划单条删除）或删除对应方法/路由；至少在 `README.md`/`ROADMAP.md` 里标「预留未接线」。

#### P2-13 失败回退的「最后一段文本」只在 TIMEOUT/ABORTED 生效，崩溃/非零退出仍返回中间文本拼接
- **现象**：runner 的 `lastAgentText` 回退只在 `finalEventText` 为空且 `(timedOut || aborted)` 时执行。若 DSH 正常退出码非 0 或中途崩溃（无 `final` 事件、非 timeout/abort），`finalText` 仍是此前所有 `text` 事件的拼接（`finalText += enriched.text`），而不是最后一段回答；这份拼接文本还会被 gateway 存进 library / task-control summary / inbox。v4.9 的「失败时保留最后可用文本」只覆盖了超时场景。
- **证据**：
  - `mirror-gateway/agent-core/agent-runner.js:495-501`（每个 text 事件都累加进 finalText、lastAgentText 记录最后一个）；
  - `mirror-gateway/agent-core/agent-runner.js:555-570`（仅 timedOut/aborted 才用 lastAgentText）；
  - `mirror-gateway/server.js:1952-1980` 与结果落库/通知路径（`notifyTaskFinished`、library 保存、`trackTaskFinish`）。
- **影响**：崩溃/异常退出任务会把多段过程文本拼成一个「最终答案」展示和保存，且与超时行为的语义不一致；用户可能看到重复、片段化的错误答案。
- **修复建议**：所有 `!finalEventText && lastAgentText` 的失败分支统一采用 lastAgentText（或同时保留 `finalText` 与 `lastAgentText` 两个字段并在 gateway 按「成功用 final、失败用 last」选择）；在 `error` 为 `DSH_EXIT_*`/fatal 时也走同一回退，并补一条 fake-DSH 非零退出测试。

#### P2-14 page-locator 的 locate/find、click/fill 各自复制了一整套解析/快照/STALE_REF 校验逻辑，且 resolve 无条件整页重算签名
- **现象**：
  1. `runLocateAction` 与 `runFindAction` 复制了近 40 行「evaluate → 校验 raw → sanitize page/viewport/elements → 计算 signature → 读取/更新 state.snapshot」；`runClickAction` 与 `runFillAction` 又复制了两段类似的 resolve 后 STALE 检查 + hit-test 检查代码。后续任何 revision/signature 语义修订（例如 P2-6/P2-7）很容易只改其中一处。
  2. 页面运行时 `resolve` 分支在每次 resolve 后都会调用 `pageSignature()` 做一次**整页 collectAll 扫描**（`page-locator.js:1124-1130`），而 click/fill 后续 hit-test 又通过 `signatureCheck` 再算一次签名；每次点击/填写实际多做 1–2 次全页扫描（500 节点上限 + 全 DOM 遍历），对复杂 SPA 是明显延迟，且在慢页面更容易触发 15s evaluate 超时。
  3. `buildResolveExpression` 的 `signatureCheck` 选项在运行时没有意义（resolve 分支无条件附加 signature），属于半死参数。
- **证据**：
  - `mirror-gateway/page-locator.js:1659-1793`（runLocateAction / runFindAction 重复）；`:1795-1907` 与 `:1909-2055`（click/fill 重复 STALE 检查）；
  - `mirror-gateway/page-locator.js:1117-1131`（resolve 无条件 `pageSignature()`）；
  - `mirror-gateway/page-locator.js:1164-1178`（buildResolveExpression 不传 signatureCheck；默认 options 里无该字段）。
- **影响**：维护风险 + 性能开销（尤其 15s evaluate 超时和 500 节点 SPA）。不是当前可见功能错误，但会在修改 revision 语义时放大成 P1。
- **修复建议**：抽出 `evaluateAndSnapshot(cdp, options)` 与 `guardStale(state, result, {ref, revision, action})` 公共函数；resolve 仅在需要时计算 signature（例如传入 `signatureCheck` 或 revision/ref 存在时），hit-test 复用 resolve 得到的 signature，或改为在 Node 侧比较一次；删除无用的 resolve `signatureCheck` 分支。

#### P2-15 新的任务回执/反馈功能只做了后端 + API，前端组件与 CSS 尚未挂载（进行中的 v52 工作）
- **现象**（截至审计结束时的工作区快照，HEAD `8597162` + 未提交改动）：服务端已新增 receipt/feedback store、`/api/mirror/receipts*`、`/api/mirror/feedback*` 路由（`server.js:4785-4805` 附近），`api-client` 已有 `listReceipts/getReceipt/removeReceipt/submitFeedback/listFeedback/feedbackSummary`（`api-client.js:619-656`），但 `web/js/app.js` 全文件无 `receipt`/`feedback` 引用，`web/js/components/receipt-card.js`（`export function renderReceipt` :868、`createReceiptCard` :1067，1323 行）未被任何文件 import，`web/css/v51-receipt.css`（716 行，已 tracked）在 `web/index.html` 没有 `<link>`。另外未跟踪的 `web/css/v51-context.css`、`web/js/components/context-lens.js` 也尚未接线。  
- **证据**：`web/js/net/api-client.js:619-656`；`mirror-gateway/server.js:4785-4805`；`web/js/components/receipt-card.js:868,1067,1323`；`web/index.html:13-57`（无 v51-receipt/v51-context link）；grep 全仓 `receipt-card` / `createReceiptCard` 只命中组件自身；`web/js/app.js` 无 receipt/feedback。  
- **影响**：用户完全看不到/用不到回执卡与回答反馈；反馈数据无法从前端产生，`preferenceHints` 也拿不到用户输入（虽然 prompt 已预留 `[偏好参考]`）。若该功能尚在并行开发可暂不计，但它属于「后端做完、前端未接线」的典型半成品，建议在合并前纳入验收。  
- **修复建议**：在 app.js 引入并挂载 `createReceiptCard`（任务结束/回执列表入口），`web/index.html` 引入 `v51-receipt.css`；`context-lens` 同样处理或明确移出本次交付。若 v52 仍在开发，请在 `ROADMAP`/验收单中标注「UI 未接入，不计完成」。

---

## 交叉比对表

### 1. 第一轮 `CODE-AUDIT.md` 问题核销

| 第一轮编号 | 状态 | 当前证据/说明 |
|---|---|---|
| P1-1 暂停/继续假按钮 | ✅ 已修（有 P2-1 残留） | `agent-runner.js:388-398,453-486` 真实 SIGSTOP/SIGCONT；`app.js:3952-3984` 与 `ctx.actions` 已接 `pauseTask/resumeTask`；`chat-stream.js:559-575` 回滚失败 |
| P1-2 inbox.item 无 case | ✅ 已修 | `app.js:2280-2286` 新增 case 并调 `inboxPage.refresh()`；`inbox-page.js:310-329` 提供 refresh；`app.js:3986-3990` 未读角标 state |
| P1-3 running/cancelling 被过滤 | ✅ 已修 | `app.js:1949-1971` allowed 列表含 `running`/`cancelling` 且 labels 有中文 |
| P2-1 / P2-12 计划审批状态机 | ✅ 已修 | `plan/store.js:117-151` 校验 `draft` 并返回 `INVALID_STATE`；`server.js:3996-4034` 返回 409、不重复启动任务 |
| P2-2 / P2-14 profiles 死组件与孤立 CSS | ✅ 已修 | `web/js/components/profiles-page.js`、`web/css/v38-profiles.css` 均已删除；`app.js` 无 profiles 引用 |
| P2-3 artifact-strip 未挂载 | ✅ 已修 | `chat-stream.js:17,848,1011-1028` 已挂载并同步 `state.artifacts`；`app.js:1303-1315` 拉取交付物；`app.js:1976` 任务结束刷新 |
| P2-4 重复 `case 'status'` | ✅ 已修 | `app.js` 仅余 `:1924` 一个 case（原第二个已合并/删除） |
| P2-5 重复 sandbox/acquire 路由 | ✅ 已修 | `server.js:4832` 仅一处 |
| P2-6 planReviews/questions 不恢复 | ✅ 已修（knowledge chips 仍缺失，见 P2-2） | `app.js:1236-1301` `restoreConversationCards` + `app.js:1317-1320` 会话切换触发；`api.listPlans/getTaskControl` 被调用 |
| P2-7 权限中心无添加站点入口 | ✅ 已修 | `app.js:3688-3770` 表单调用 `api.setApprovalSite` |
| P2-8 goals 百分比假保存 | ✅ 已修 | `goals-page.js:409-427` 保存时按百分比同步 `current` |
| P2-9 inbox 仅未读视觉相反 | ✅ 已修 | `inbox-page.js:88-100` 初始无 `is-active`、`aria-pressed="false"` |
| P2-10 activity 标题硬编码 | ✅ 已修 | `activity-page.js:268-279` 使用真实 `count` |
| P2-11 activity browser 死分支 | ✅ 已修 | 当前 `activity-page.js` 仅健康检查处含 browser 字样，entries 分支已删 |
| P2-13 once 排定非恰好一次 | ✅ 已修 | `server.js:1657-1689` 先 `markRun` claim 再 `startAgentTask`；`scheduler/store.js:209-225` markRun 同时禁用 once |
| P2-15 死方法/死路由 | ⚠️ 部分修复 | 已删除一批；仍余见 P2-12 |
| P2-16 多 store RMW 无并发锁 | ⚠️ 未变（已知限制） | 单实例 demo 无影响，多实例共享 `MIRROR_DATA_DIR` 仍会互相覆盖；本轮不重复计数 |

> 结论：第一轮 19 项中 18 项达到预期（其中 P2-15 部分），P2-16 为已知限制；无回归。

### 2. 新功能链路：MCP ↔ client ↔ gateway ↔ store/page-locator

| 功能 | MCP 工具/Schema | MCP handler | client | gateway 路由/校验 | 核心实现 | 状态 |
|---|---|---|---|---|---|---|
| `browser_locate` | `mcp-browser/server.js:188-202` | `:901-930` | `client.js:297-326` → `/internal/browser/:id/action` | `server.js:4271-4302`（validateAction locate）+ `internalBrowserAction` | `page-locator.js:1659-1726` + `locatorStates WeakMap :1518-1529` | ✅ 基本通；P2-6/7/11 边界问题 |
| `browser_find` | `:204-218` | `:932-960` | 同上 | `server.js:4303-4328`（validateAction find） | `page-locator.js:1728-1793` | ✅ 基本通；P2-14 重复代码 |
| `browser_click` ref/revision | `:220-249` | `:962-986` + `buildClickPayload :623-683` | 同上 | `validateAction` click：`server.js:4329-4374`、`ref` 格式校验 `:4332-4341` | `page-locator.js:1795-1907` + 页面 ref store `:68-112` | ✅ 通；P2-15 中 P2-14 重复检查、P2-7 截断盲区 |
| `browser_fill` ref/revision | `:252-285` | `:988-1012` + `buildFillPayload :685-747` | 同上 | `validateAction` fill：`server.js:4329-4374` | `page-locator.js:1909-2055` | ✅ 通；同上 |
| `browser_locate since/incremental` | `:192-197` | `:912-924` | 同上 | `server.js:4281-4302` | `page-locator.js:1693-1724` | ⚠️ P2-6 基准回显错误 |
| `knowledge_search` | `:339-351` | `:1102-1132` | `client.js:332-344` → `/internal/knowledge/search` | `server.js:4165-4177` + `authorizeInternal` `:4051` | `knowledge/store.js:791-796` | ✅ 默认部署通；⚠️ P2-8 internal token 下 401 |
| `knowledge_read` | `:353-365` | `:1134-1164` | `client.js:346-359` → `/internal/knowledge/read` | `server.js:4179-4197` + `authorizeInternal` | `knowledge/store.js:803-885` | ✅ 同上；UI 翻页缺失 P2-10 |
| Web 知识搜索 | — | — | 组件 `library-page.js:132-185,405-458` → `api-client.js:413-425` | `/api/mirror/knowledge/search` `server.js:4994` 附近（`handleKnowledgeSearch :3445-3455`）、read `:3456-3472` | `knowledge/store.js:780-885` | ✅ 通；P2-10 半接线 |
| `knowledge.applied`（参考资料） | — | — | `app.js:2079-2114` + `chat-stream.js` knowledgeNode | 广播 `server.js:1920-1940`（经 `broadcastTaskEvent`）；`DIRECT_WS_TYPES` `:4649-4660` | `knowledge/store.js:780-785` 产出 hits | ✅ 实时通；❌ 不持久化 P2-2 |
| `knowledgeStats` | — | — | `api-client.js:427-429`（无调用） | `server.js:3473-3479` / 路由 `:5002` 附近 | `knowledge/store.js:907-916` | ⚠️ 死方法 P2-12 |
| task-control `failed` | — | — | `app.js` 无 task-control 状态展示（仅恢复 questions） | `task-control/store.js:16-18` STATUSES 含 failed；`server.js:344-363` finish 写入 failed | 前端 run 状态走 WS agent.phase/tasks，不读 task-control | ℹ️ 后端契约已修，前端未消费（不单独计为缺陷） |
| 时间预算/软截止 | — | — | — | prompt `server.js:1522-1527`；`runAgentTask` `:1952-1980` | `agent-runner.js:274-278,403-425,555-580` | ❌ P1-1；文案 P2-9 |

### 3. WS 事件 ↔ 前端 case（新增/重点）

| 事件 | 后端广播点 | 前端 case | 状态 |
|---|---|---|---|
| `knowledge.applied` | `server.js:1925-1940`（`broadcastTaskEvent`） | `app.js:2079-2114` | ✅ 实时；❌ 不持久化（P2-2） |
| `inbox.item` | `server.js:320,1699,4582`（旧编号可能随行号移动） | `app.js:2280-2286` | ✅ |
| `agent.phase`（running/cancelling） | `server.js:1790,3876` 附近 | `app.js:1949-1971` | ✅ |
| `status`（compaction 等包装） | `toWsEvent` `server.js:4664-4667` | `app.js:1924-1947`（仅处理 input_throttled/session status） | ℹ️ 非合同事件仍静默，与第一轮一致 |

### 4. `web/index.html` CSS link ↔ `web/css/`（当前快照）

| 检查项 | 结果 |
|---|---|
| `web/css/` 实际文件数 | 43（42 个已跟踪 + 1 个未跟踪 `v51-context.css`） |
| `git ls-files web/css`（已跟踪） | 42 |
| `index.html` `<link rel="stylesheet">` | 41（含 `v47-knowledge.css:54`、`v51-knowledge-chip.css:56`） |
| 已跟踪但未 link | **1：`web/css/v51-receipt.css`（P2-15）** |
| 未跟踪且未 link（进行中） | `web/css/v51-context.css`（随 `context-lens.js` 未跟踪） |
| link 指向不存在文件 | 0 |
| `v38-profiles.css`（第一轮 P2-14） | 已删除，无残留 |

> 注：构成本次快照时 `v51-receipt.css` 已在 HEAD 7529fa4 中被跟踪，但 `index.html` 无引用；`v51-context.css` 为工作区未跟踪文件。若并行代理正在接入，请以最终合并结果为准。

### 5. 关键 API/store 交叉比对（新增/残留）

| API/路由 | server 路由/处理 | store/实现 | 前端调用 | 状态 |
|---|---|---|---|---|
| `searchKnowledge/readKnowledge` | `handleKnowledgeSearch/Read`（`server.js:3445-3472`） | `knowledgeStore.search/read` | `library-page.js:438,361` | ✅ |
| `/internal/knowledge/search|read` | `handleInternalKnowledgeSearch/Read`（`server.js:4165-4197`） | `knowledgeStore.search/read` | `mcp-browser/client.js:332-359` | ✅（P2-8 token 部署） |
| `listPlans/getTaskControl` | `server.js:3990-3994` 等 | `planStore.list/taskControlStore.list` | `app.js:1240-1246`（恢复卡片） | ✅ |
| `pauseTask/resumeTask` | `server.js:3924-3946` | `taskControlStore.pause/resume` | `app.js:3952-3984`、`chat-stream.js:559` | ✅（P2-1 终态/状态持久化） |
| `askTaskQuestion/cancelTaskV2` | `/task-control/:id/ask|cancel` | `taskControlStore.ask` | 无 | ☠️ 死 API（P2-12） |
| `knowledgeStats` | `/api/mirror/knowledge/stats`（`server.js:5002`） | `knowledgeStore.stats` | 无 | ☠️ 死 API（P2-12） |
| `listReceipts/getReceipt/removeReceipt/submitFeedback/listFeedback/feedbackSummary` | `server.js:4785-4805` 等 receipt/feedback 路由 | `receipt/store.js`、`feedback/store.js` | 无（`receipt-card.js` 未 import、CSS 未 link） | ⚠️ P2-15 半成品（v52 进行中） |
| `/api/auth/me|logout`、`/api/mirror/sandbox/request` | `server.js:1208,1217,5014` | — | 无 | ☠️ 死路由（P2-12） |

---

## 优先修复建议（按收益）

1. **先修 P1-1**：要么去掉提示词里的「会提醒」承诺，要么真正实现可送达的软截止；这是用户可直接感知的时间预算失效。
2. **再修 P1-2**：把 tenantId 纳入工作区路径/知识索引键，消除跨租户串数据（同时修 uploads/artifacts/agent workspace）。
3. **P2 高收益**：P2-1（终态暂停状态机）、P2-2（chips 持久化）、P2-3（artifact 删除失效）、P2-8（internal token 下 MCP 知识工具 401）、P2-9（预算文案动态化）。
4. **质量清理**：P2-6/P2-7（revision/增量语义）、P2-10（阅读翻页）、P2-12（死代码）、P2-14（定位逻辑去重与签名性能）、P2-15（回执 UI 接线或标未完成）。
5. P2-4/P2-5/P2-13 可按迭代排期；P2-16（多实例 RMW）仅在文档标注。

---

*审计人：v51-audit（第二轮功能审计子代理）。本次审计未修改任何产品代码，未重启网关；仅写入本报告 `CODE-AUDIT-2.md`。*
