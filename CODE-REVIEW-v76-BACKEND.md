# CODE-REVIEW-v76-BACKEND

> **一行总结**：后端数据层/审批/沙盒的整体隔离意识不错，但发现 **1 个 P0**（浏览器网络隔离可被重定向/点击/DNS 重绑定绕过，形成 SSRF）、**4 个 P1**（脚本沙盒 per-sandbox 资源上限可被请求抬高、连接器"本对话始终允许"永久化且无回收、grader 当前时间 UTC/本地混用、显式站点 never 被对话级 always 覆盖）以及一批 P2 状态/审批/边界问题；建议合并前至少修完 P0/P1。

- 审查对象：`HEAD b7a53f9` + 工作树未提交改动。审查时工作树中唯一被改的后端产品文件是 `mirror-gateway/script-sandbox.js`（v76-sandbox-net 正在写入白名单/上传/zip，约 2630 行）；本报告对它的审查基于 **2026-12-19 23:02 左右的快照**，该文件完成后需按最终版复核行号与行为。其余后端文件与 HEAD 一致。
- 范围：`mirror-gateway/`（server.js、agent-core/*、sandbox/*、connectors/*、approval-scopes.js、grader/*、knowledge/*、receipt/*、scheduler/*、share/*、store-io.js、config.js、dsh-runtime.js、kernel.js、script-sandbox.js、page-locator.js、ws-server.js、local-chrome-manager.js）与 `dsh-standalone/mcp-browser/*`。
- 方法：逐文件读代码 + 审查 `60be79e`（v74）与 `b7a53f9`（v75）diff；对 409 审批、grant 生命周期、资源上限、zip 解析做推演；未改任何产品代码/测试；未跑真实浏览器/脚本沙盒 E2E（只读审查）。
- 说明：v74/v75 的"审批 scope → 回收失效"主要落在浏览器对话级 grant；连接器的"本对话始终允许"是另一套持久化实现，两者生命周期不一致（见 P1-2）。

---

## P0

### P0-1 浏览器网络隔离可被重定向、点击链接与 DNS 重绑定绕过（SSRF 到回环/内网/云元数据）

**现象**：网关只校验"模型传入的那一个初始 URL"（`validateUrl` 解析 DNS 并拒绝私网）。一旦导航开始，Chromium 自己跟随 HTTP 3xx 重定向、页面 JS 跳转、以及 `browser_click` 点击 `<a href>` 产生的导航，都不再经过任何 URL/IP 校验；浏览器也没有代理、`--host-resolver-rules` 或请求拦截。DNS 校验与 Chromium 真正解析之间存在 TOCTOU，可被 TTL=0 的域名重绑定到 127.0.0.1。

**证据**：
- `mirror-gateway/input-validator.js:198-258`：`validateUrl` 只校验传入 URL，解析一次 DNS，然后返回**主机名** URL（不钉 IP）。
- `mirror-gateway/server.js:1407-1421`：`handleSessionNavigate` 校验一次后直接 `manager.navigateSession(sessionId, validated.url)`，没有 CDP 请求拦截。
- `mirror-gateway/server.js:6398-6402`：`click` 动作 → `runClickAction`；`mirror-gateway/page-locator.js:1928-2010` 只做定位/命中测试后 `dispatchClick`，未校验目标链接的 href。
- `mirror-gateway/local-chrome-manager.js:476-515`：Chromium 启动参数没有 `--proxy-server`、`--host-resolver-rules`，也没有请求过滤；实际为 `--no-sandbox`、`--remote-allow-origins=*`。
- `dsh-standalone/mcp-browser/client.js:708-760`：客户端 `validateNavigationUrl` 只校验模型传入的 URL，且是宽松版（见 P2-7）。

**影响**：一个恶意网页（或被网页内容提示注入的 agent）可以 302 到 `http://169.254.169.254/latest/meta-data/iam/...`、`http://127.0.0.1:<本地服务>` 或内网地址，再用 `browser_extract_page` 读取响应；云元数据凭据、本机服务/管理接口可被读取。这是对"浏览器隔离"核心承诺的直接绕过，评级 P0。

**修复建议**：
1. 在 Chromium 层做强制网络策略：给浏览器配置一个只允许公网地址的本地出口代理，或至少 `--host-resolver-rules` + 在网关/代理侧按解析后的 IP 拒绝私网；不要只依赖入口 URL 校验。
2. 用 CDP `Fetch.enable`/`Network` 拦截（`Request`/`Navigation` 阶段）对每个请求重新做 `validateUrl`/`isBlockedIp`（解析后的 IP 也必须检查），并对 3xx 的 `Location` 和页面内 `window.location`/`<a>` 导航统一拦截。
3. `browser_click` 在点击前读取目标 `href`（或拦截导航请求）并做同样校验；`runClickAction` 返回 `NAVIGATION_BLOCKED`。
4. 评估给本地 Chromium 加网络命名空间或容器网络策略，禁止访问 loopback/RFC1918/链路本地/元数据地址。

**验证方法**：
- 起一个本地 HTTP 服务 A，返回 `302 Location: http://127.0.0.1:<内部服务>`；让浏览器打开 A，断言被拦截且 `browser_extract_page` 读不到内部服务内容。
- 页面内放 `<a href="http://127.0.0.1:...">`，用 `browser_click {by:"text"}` 点击，断言被拦截。
- 用可控 DNS（如 `localtest.me`/自建 DNS）在两次解析间返回不同地址，验证重绑定场景被拦截。
- 回归：正常公网导航/搜索仍可用。

---

## P1

### P1-1 脚本沙盒的 per-sandbox 资源上限可被单次请求参数抬高（资源限制失效）

**现象**：`normalizeLimits` 把调用方给沙盒的 `timeoutMs/memoryMb/cpuQuotaPercent/tasksMax/maxFileSizeMb/maxOutputBytes` 夹到全局硬上限（120s/2048MB/400%/512/1024MB/4MB），同时把全局硬上限另存为 `maxTimeoutMs/maxMemoryMb/...`。但 `runScript` 对单次请求做 `clampInt(request.X, min, sandbox.limits.maxX, sandbox.limits.X)`——上界用的是**全局硬上限**，不是沙盒创建时配置的 `sandbox.limits.X`。因此一个按策略只给 1s/64MB 的对话沙盒，可以被请求直接抬到 120s/2048MB。

**证据**：
- `mirror-gateway/script-sandbox.js:1141-1158`（`normalizeLimits`；当前 v76 快照行号 1141/1143 为 timeout/memory）
- `mirror-gateway/script-sandbox.js:1669-1674`（`runScript` 的 6 个 `clampInt(request.*, ..., sandbox.limits.max*)`；当前快照行号）
- 同样的上界问题也出现在 `maxOutputBytes`/`maxFileSizeMb`/`tasksMax`/`cpuQuotaPercent`。
- 注：该文件当前仍是原型（`server.js` 未 import）；但 v76-sandbox-net 正在接线，一旦接入就是模型可控的资源绕过。

**影响**：每个对话/租户的脚本资源配额形同虚设；一个请求即可把内存/CPU/超时抬到全局上限，可能拖垮宿主机或被用于 DoS。

**修复建议**：`runScript` 的上界应使用沙盒策略值：`clampInt(request.timeoutMs, 100, sandbox.limits.timeoutMs, sandbox.limits.timeoutMs)`（或 `Math.min(sandbox.limits.maxTimeoutMs, sandbox.limits.timeoutMs)`），其余 5 项同理；若要支持"单次请求可在沙盒策略内下调/上调"，需显式定义语义并写测试。

**验证方法**：
- 单测：`createScriptSandbox({ limits: { timeoutMs: 1000, memoryMb: 64 } })`，`runScript(sandbox, { code: '...', timeoutMs: 120000, memoryMb: 2048 })`；断言返回的 `limits.timeoutMs <= 1000`、`limits.memoryMb <= 64`，并检查生成的 `systemd-run`/`prlimit` 参数。
- 端到端（接线后）：对话策略 1s/64MB，模型请求 120s/2GB，观察实际进程被 1s 杀掉、内存限制 64MB。

### P1-2 连接器"本对话始终允许 / 拒绝"永久持久化，无对话回收与上限；与浏览器对话级 grant 生命周期不一致

**现象**：v74 给浏览器沙盒的"一直允许"是内存级 `conversationGrants`，在浏览器会话关闭（空闲超时/手动回收）时撤销（`approval-scopes.js:128-176`、`server.js:7269-7280`）。但连接器的"本对话始终允许/拒绝"直接写入 `connectors.json` 的 `approvals[owner][conversationId]`，没有 TTL、没有对话删除/重开时的回收，也没有 per-owner 上限；`deny` 后该对话不再询问，UI 也没有查看/重置入口（只有 API `/api/mirror/connectors/approval`，前端未使用）。

**证据**：
- `mirror-gateway/connectors/store.js:253-300`：`setConversationApproval` 写入 `store.approvals[key][conversationId][connectorId]`；`publicApprovals`/`pendingApprovals` 只读不清理（`connectors/store.js:167-172`、`284-300`）。
- `mirror-gateway/server.js:3745-3803`：任务创建时 `allow`/`deny` 持久化；`conversation` → `allow`，`deny` → `deny`。
- `mirror-gateway/server.js:5240-5243`：只有账号删除时才清理 `approvals`；没有对话级清理。
- 对比：`mirror-gateway/approval-scopes.js:128-176` 的对话 grant 在 `server.js:7269-7280` 随 `sessionClosed` 撤销。
- 前端 `web/js` 只在 409 时调用 `promptConnectorApproval`（`web/js/app.js:3355-3405`、`3549-3562`），没有读取/修改 `conversationApproval` 的 UI。

**影响**：
- 用户以为是"本对话"的权限，实际在网关重启、浏览器/服务重启、甚至本地删除对话后仍然有效；`deny` 也是永久的，用户无法从 UI 恢复，只能换 conversationId 或手动调 API。
- 每个用过连接器的对话都会在 `connectors.json` 留下一条记录，长期无上限增长；与浏览器 grant 的回收语义不一致，容易在权限中心/审计上产生误解。
- 同一用户多对话复用 conversationId 时会继承旧审批（虽不跨用户，但生命周期不可预期）。

**修复建议**：
- 明确产品语义并统一：若"本对话"应随对话失效，则改为内存级或加 `expiresAt`/对话删除钩子，并在会话/对话回收时清理；若必须跨重启，至少加 per-owner 上限（如保留最近 N 个对话）、TTL、以及前端可查看/撤销入口。
- `deny` 后提供"重新询问/撤销拒绝"的操作（API + UI），不要让一次拒绝永久生效。
- 为 `approvals` 增加裁剪（类似 `MAX_ITEMS`），账号删除路径已有清理，补齐对话级清理。

**验证方法**：
- 在对话 A 选"本对话始终允许"，重启网关后再发任务，断言仍允许；本地删除对话后再次使用同 conversationId，断言审批已被清理（或按产品定义显式保留）。
- 选"拒绝"后发任务，断言连接器被排除且不再 409；调用重置接口/UI 后能重新询问。
- 创建 100 个对话并分别审批，检查 `connectors.json` 大小/条目上限。

### P1-3 grader 的 `[当前时间]` 把 UTC ISO 时间与本地时区标签混用，凌晨 8 小时窗口内日期仍会错

**现象**：v75 在 rubric prompt 中固定 `[当前时间]`，但实现是 `now.toISOString()`（UTC 时刻，带 `Z`）后面直接拼 `（UTC+08:00）`（服务器本地偏移标签）。显示出来的**钟点/日期没有换算成本地时间**，标签却写着 UTC+08:00。例如服务器本地 2026-12-20 00:30（UTC+8），`toISOString()` 是 `2026-12-19T16:30:00.000Z`，prompt 里却是 `2026-12-19T16:30:00.000Z（UTC+08:00）`。模型若按"本地当前时间"理解，会把"今天"锚到 12-19，而不是 12-20。v75 正是为了修"今天热搜"这类相对日期误判，这个写法在每天 00:00–08:00（UTC+8）仍然会误导。

**证据**：
- `mirror-gateway/grader/run-grader.js:96-107`：`now.toISOString()` + `tzLabel`（`UTC${sign}HH:MM`）；`currentTime` 默认值即二者拼接。
- `mirror-gateway/grader/run-grader.js:421-425`：调用方不传 `currentTime` 时走默认值；`server.js` 的 auto-grade 也未传 `currentTime`（`server.js:460-467`）。

**影响**：日期敏感任务（今天/今晚/最新/某日场次）在本地凌晨时段可能仍被判错；验收员给出的"当前时间"与用户实际所在时区不一致，影响判分可信度。

**修复建议**：
- 明确输出本地时间：`Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'full', timeStyle: 'long' }).format(now)`，并附 `UTC ISO` 作为机器可读备份；或直接使用 `now.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })` 生成 `YYYY-MM-DD HH:mm:ss`。
- 如果要保留 ISO，请明确标注 `UTC` 并另给本地日期时间，避免"Z 时间 + 本地标签"的混用。
- 建议由 server 传入 `currentTime`（带显式时区），便于测试和审计。

**验证方法**：
- 单测：`buildRubricPrompt` 用可注入时钟/`currentTime`，设 `2026-12-19T16:30:00Z`（Asia/Shanghai 为 12-20 00:30），断言 prompt 同时包含本地日期 2026-12-20 与明确的时区；当前实现会显示 12-19。
- 回归：用真实日期跑 v75 的日期任务，确认"今天"判分。

### P1-4 显式站点 `never` 被对话级"一直允许"覆盖（审批优先级反转）

**现象**：`sandboxAutoApproval` 先看对话 grant，命中即 `autoApproved: true`，根本不再调用 `approvalScopes.matches`。而 `matches` 明确把 `sites[host] === 'never'` / `sites['*'] === 'never'` 作为最高优先级拒绝（注释："Explicit 'never' beats the master switch"）。因此用户在权限中心把某站点设为"始终拒绝"后，只要当前对话曾批准过"一直允许"，该站点仍会被自动放行。

**证据**：
- `mirror-gateway/server.js:3266-3275`：`hasConversationGrant` 分支在前，`matches` 分支在后。
- `mirror-gateway/approval-scopes.js:246-254`：`never` 优先于 `autoApproveAll` / `always`。
- 对话 grant 的写入：`mirror-gateway/server.js:5593-5596`；权限中心的 `site`/`auto` 仍可用（`server.js:5632-5642` 处理、`:6887-6890` 路由，UI `web/js/app.js:4818-4838`）。

**影响**：用户明确设置的拒绝策略被绕过；"一直允许（本对话）"与"始终拒绝（该站点）"的优先级不明确，安全预期被破坏。

**修复建议**：在 `sandboxAutoApproval` 中先取 `approvalScopes.get(ctx)`，若 `sites[host] === 'never'` 或 `sites['*'] === 'never'` 直接返回 `autoApproved:false`（并保留"需要人工确认"的卡片，而不是静默拒绝）；然后再看对话 grant / `matches`。或者让 `hasConversationGrant` 接受 host 并内置 never 检查。

**验证方法**：
- 单测：`setSite(ctx, 'example.com', 'never')` + `grantConversation(ctx)`；`sandboxAutoApproval(ctx, { host: 'example.com' })` 应为 `autoApproved:false`；`host:'*'` 同理。
- 端到端：权限中心设 never，对话里先"一直允许"，再请求该站点，断言仍出现审批卡/被拒。

---

## P2

> 以下按影响面排序；每条仍给现象/证据/影响/修复/验证。

### P2-1 浏览器"一直允许" grant 可在没有浏览器会话时创建且永不回收

**现象**：`handleSandboxDecide` 在 `scope==='always'` 时先写 `grantConversation`，再 `applySandboxApproval`。但 `/api/mirror/sandbox/request`（`server.js:5495-5535`）不 park acquire、不创建 `pendingSandboxTasks`；如果用户对它批准"一直允许"，之后不会创建任何浏览器会话，`sessionClosed` 永远不会触发，grant 一直留在内存里（直到重启/账号删除）。同理，工具级 acquire 已批准但任务随后被取消、或 `startApprovedSandboxTask` 创建会话失败时，grant 也已写入且无会话可回收。

**证据**：`mirror-gateway/server.js:5495-5535`（request 端点）、`:5593-5596`（grant 写入）、`:7269-7280`（唯一撤销点）；`mirror-gateway/approval-scopes.js:147-156`（Map 写入）。
**影响**：权限超出沙盒生命周期；`conversationGrants` Map 随对话增长（每个 grant 只有 sessionClosed 才删）。
**修复建议**：把 grant 的写入绑定到"实际授予会话"之后（在 `handleSandboxAcquire`/`startApprovedSandboxTask` 的 `rememberSession` 附近），或为无会话 grant 设置 TTL/请求级回收；`handleSandboxRequest` 的 always 审批要么不创建 grant，要么立即创建/关联会话。
**验证方法**：调用 `/sandbox/request` + `/sandbox/decide {scope:'always'}`，不创建会话，检查 `approvalScopes.hasConversationGrant(ctx)` 应为 false（或按 TTL 过期）；取消 ask 任务后检查 grant 清理。

### P2-2 沙盒 pending 请求无周期过期清理；`SandboxStore._prune` 丢弃非终态记录但 `byId` 不删

**现象**：
1. `SandboxStore` 的 TTL 只在 `get/getUnsafe/listPending` 访问时惰性检查；ask-mode 任务创建后若客户端不轮询 `/api/mirror/sandbox/pending`，`pendingSandboxTasks` 和 store 记录会一直挂着，任务停在 `sandbox_pending`，不会 finalize。服务端没有沙盒请求的周期 sweep（只有 scheduler 的 30s 定时器，`server.js:7264-7267`）。
2. `_prune` 在 owner 请求数超过 `maxRequests` 时 `list.shift()`，但只有 `TERMINAL` 才 `byId.delete`；非终态记录被移出 `byOwner` 却永久留在 `byId`，之后也无法从列表看到，形成泄漏/孤儿。

**证据**：`mirror-gateway/sandbox/sandbox-store.js:148-154`（`_prune`）、`:169-200`（`listPending` 惰性过期）、`:107-119`（create/emit）；`mirror-gateway/server.js:3947-3954`（ask-mode 写入 `pendingSandboxTasks`）、`:7264-7267`（只有 scheduler 定时器）。
**影响**：无客户端轮询时任务/内存不释放；大量 pending 请求可让 `byId` 无界增长（每个请求含 ctx/task 引用），是内存/状态机泄漏。
**修复建议**：加一个 unref 的周期 sweep（如每 30s）扫描 `byId`，对超过 TTL 的 pending 请求 `expire` 并走 `finishDeniedSandboxTask`；`_prune` 不要丢弃非终态记录（或丢弃时同时 `byId.delete`）；账号删除时清理 `byOwner`/`pendingSandboxTasks`。
**验证方法**：创建 ask-mode 任务不轮询，等 > TTL，断言任务 finalize 且 `pendingSandboxTasks` 清空；创建 > maxRequests 个 pending 请求，断言 `byId.size` 有界；单测 `_prune` 对非终态记录的行为。

### P2-3 `ApprovalStore.items` 只增不减

**现象**：`ApprovalStore.register` 把每个 `approval.required` 事件写入 `items` Map；`decide` 只清 `inflight`，`items` 没有 TTL/上限/清理。`/internal/events` 持续收到 bridge 审批事件时 Map 无界增长。
**证据**：`mirror-gateway/approval-store.js:10-12`、`:15-46`；`mirror-gateway/server.js:6478-6483`（事件写入）。
**影响**：长期运行内存增长；过期审批记录永不删除。
**修复建议**：为 `items` 增加 TTL/最大条目数（LRU），或在 `decide`/`onApprovalDecided` 后延迟清理终态项。
**验证方法**：灌入大量审批事件，断言 `items.size` 有界；过期后自动清理。

### P2-4 连接器审批只在 `/api/mirror/tasks` 入口；计划批准与排程任务静默绕过

**现象**：409 审批 gate 只写在 `handleTaskCreate`（`server.js:3745-3803`）。`handlePlanApprove` 直接 `startAgentTask`（`server.js:5932`），scheduler tick 也直接 `startAgentTask`（`server.js:2463`），都不经过该 gate。它们的 `ctx.conversationId` 通常有值，因此 `buildPatchFor` 会按已有对话审批过滤：未审批的连接器被**静默排除**，用户既看不到 409 也看不到"连接器未使用"的提示。若审批已存在，这些路径会直接使用，不再确认（与任务入口行为不一致）。
**证据**：`mirror-gateway/server.js:3745-3803`（gate）、`:5932`（plan）、`:2463`（scheduler）；`mirror-gateway/connectors/store.js:437-460`（按审批过滤）。
**影响**：审批流程不统一；用户可能以为连接器已启用但任务静默不可用；未来若给 `buildPatchFor` 加默认放行，这些路径会变成真正的绕过。
**修复建议**：把连接器审批判断抽成共享 helper，由 `startAgentTask` 或统一的"任务启动"层调用；对非交互路径（plan/scheduler）明确策略：要么跳过连接器并在 UI/事件中提示，要么挂起等待审批。
**验证方法**：对话中有未审批连接器时，通过 plan approve 启动任务，断言出现 409 或明确"连接器被跳过"的事件/提示；scheduler 同理。

### P2-5 关闭"浏览器"系统连接器会连带移除 `knowledge_search` / `knowledge_read` 工具

**现象**：系统连接器 `local-browser` 的 patch 渲染的是整个 `mcp-browser` 模板（`connectors/store.js:48-58`、`:187-193`、`:465-470`）；而该 MCP server 同时提供 `knowledge_search` / `knowledge_read`（`dsh-standalone/mcp-browser/server.js:357-390`）。当用户关闭浏览器 builtin 时，`server.js:2772-2783` 会让 agent-runner 不注入默认 mcp-browser patch，`buildPatchFor` 也跳过该 builtin，于是整个 MCP server 都不启动，知识工具一并消失。
**证据**：`mirror-gateway/connectors/store.js:48-58`、`:187-193`；`mirror-gateway/server.js:2772-2783`；`dsh-standalone/mcp-browser/server.js:357-390`（knowledge 工具定义）。
**影响**：用户为隐私关闭浏览器，却静默失去 `knowledge_search` / `knowledge_read` 工具（网关自动注入的 knowledge 片段仍在，但 agent 不能再主动检索/翻页）；与"浏览器"开关的语义不符。
**修复建议**：把 knowledge 工具拆到独立 MCP server，或在 mcp-browser server 内按环境变量只注册/禁用 `browser_*` 工具而保留 knowledge；连接器设置页分别说明。
**验证方法**：关闭 `local-browser`，发起任务并检查 DSH 可用工具列表，断言 `knowledge_search/read` 仍存在（或 UI 明确提示会被一起关闭）。

### P2-6 外部内容围栏可被页面中的结束标记打断

**现象**：`wrapUntrustedContent` 把网页文本原样放在 `<<<UNTRUSTED_WEB_CONTENT>>>` / `<<<END_UNTRUSTED_WEB_CONTENT>>>` 之间，没有对正文中出现的标记做转义/删除。恶意页面可在正文里写结束标记 + 伪造的"系统/新指令"段，提前关闭围栏。`scanInjection` 的规则不检查这两个标记。
**证据**：`dsh-standalone/mcp-browser/server.js:438-443`（标记常量）、`:517-528`（拼接）、`:445-499`（注入规则，无标记检测）。
**影响**：外部内容信任边界被弱化，增加提示注入成功率；虽然系统提示已声明"是数据"，但模型仍可能被伪造的边界误导。
**修复建议**：每次调用使用随机 nonce 作为围栏标记；或对正文中出现的标记做转义（例如 `<<<END...>>>` → `‹‹‹END...›››`）并在结果中说明；或采用长度前缀/结构化 JSON 包装。`scanInjection` 可增加标记检测。
**验证方法**：构造页面正文包含 `<<<END_UNTRUSTED_WEB_CONTENT>>>\n[新指令]...`；断言输出中标记被转义/不会提前闭合。

### P2-7 客户端与网关 URL 校验规则漂移；客户端注释声称防 DNS 重绑定但未实现

**现象**：`client.js` 的 `validateNavigationUrl` 在 DNS 返回多个地址时，只要**至少一个**是公网就放行（`:748-760`）；网关 `input-validator.validateUrl` 则**任一**地址被 block 就拒绝（`:246-255`）。两者对混合记录（如 google.com 的合成 Teredo 2001::1 + 公网 IPv4）行为相反：客户端允许，网关会返回 `INVALID_URL`。此外客户端文件头注释写"including DNS rebinding"，但实际只做一次解析、没有钉 IP/重绑定保护。
**证据**：`dsh-standalone/mcp-browser/client.js:708-760`（尤其 748-760）、文件头注释 `:8-9`；`mirror-gateway/input-validator.js:246-255`。
**影响**：功能上混合 DNS 记录的主机可能被网关拒绝；安全上误以为客户端校验能防重绑定；两处规则维护漂移。
**修复建议**：只保留网关一处权威校验；客户端若保留预校验，复用同一实现/规则并同步注释。对混合记录明确选择 strict（任一私网即拒）还是 lenient（全部私网才拒），并在网关侧加 IP 钉定/重绑定防护（见 P0-1）。
**验证方法**：单测两端对同一组混合 DNS 记录的判定一致；真实导航 google.com 等验证不误报/不绕过。

### P2-8 连接器体检/添加对私网只做字符串判断，不解析 DNS；`add()` 允许私网 URL

**现象**：`connectors/doctor.js` 的 `isPrivateHostname` 只做字符串/字面量 IP 判断（`:161-183`），`validateUrl` 不解析 DNS（`:211-249`），在线探测会携带连接器凭据（Bearer/OAuth）向该 URL 发 GET（`:460-489`，`redirect:'manual'`）。像 `https://localtest.me/` 这类解析到 127.0.0.1 的主机可通过校验并被探测。`connectors/store.js` 的 `add()` 只要求 https、不限制私网（`:322-350`），所以用户也能把连接器指向内网。
**证据**：`mirror-gateway/connectors/doctor.js:161-183`、`:211-249`、`:460-489`；`mirror-gateway/connectors/store.js:322-350`（`add` 的 URL 校验）。
**影响**：体检功能与"拒绝探测内网/云元数据"的文案不符；用户凭据可能被发送到内网服务；若未来连接器由不受信来源配置，会放大 SSRF。当前为本人触发、本人凭据，故 P2。
**修复建议**：doctor 复用 `input-validator.validateUrl`（解析 DNS、拒绝私网/元数据），或对解析结果做 `isBlockedIp`；`add()` 也至少给出私网警告/拒绝（视产品需要）。在线探测的 `redirect:'manual'` 很好，保留。
**验证方法**：URL 用 `https://localtest.me/`，断言 doctor 报 `URL_PRIVATE_HOST`/`DNS` 私网错误且不发起在线探测；用公网 MCP 端点验证正常体检。

### P2-9 grader ungraded reason 只进 WS 事件，不持久化

**现象**：v75 在 `autoGradeTaskIfDone` 里把 `ungradedReason` 加进 `agent.grade` 事件（`server.js:492-506`），但 `graderStore.add(ctx, { verdict: grade })` 的 `buildFields` 只保留 `verdict/success/score/failureReason/gotchas/criteria/injectionDetected`（`grader/store.js:201-250`），`grade.error/errorMessage` 被丢弃。刷新页面或之后调用 grader 列表接口，只能看到 `ungraded`，看不到原因。
**证据**：`mirror-gateway/server.js:492-506`；`mirror-gateway/grader/store.js:201-250`（`buildFields` 返回值）。
**影响**：v75 "record ungraded reason" 的目标只实现了一半；排障/UI 展示缺少原因。
**修复建议**：在 grader store 的 schema 增加 `ungradedReason`（从 `verdict.error || verdict.errorMessage` 取，长度/清洗限制），`buildFields`/`cloneEntry`/`sanitizeEntry` 一并保留；事件和列表都返回。
**验证方法**：mock grader 返回超时/非法 JSON，调用 auto-grade；读取 `grader.json` 与 `/api/mirror/grader` 列表，断言包含 `ungradedReason`。

### P2-10 手动 grader 接口信任客户端传入的 prompt/finalText/criteria/traceSummary

**现象**：`handleGraderRun` 从请求体读取 `prompt`、`finalText`、`criteria`、`traceSummary` 并直接传给 `gradeTask`（`server.js:6677-6699`）。客户端可以伪造任意"最终回答/验收标准"并给任意 `taskId` 存一个 pass；`traceSummary` 也是任意文本，可注入 grader prompt。
**证据**：`mirror-gateway/server.js:6677-6699`（`handleGraderRun`）；`mirror-gateway/grader/run-grader.js:406-428`（`gradeTask` 使用传入值）。
**影响**：独立验收员的结论可被客户端伪造/污染；若 grader 结果被用于统计/展示，可信度受损。不是跨用户漏洞（ctx 按 owner 隔离），但属于信任边界问题。
**修复建议**：手动重判时按 `taskId` 从 `tenantRegistry` 读取该任务真实的 `prompt/finalText`（owner 校验），忽略客户端文本；`traceSummary` 只接受由服务端 receipt 生成的摘要，或明确标记为"用户提供、仅参考"并在 prompt 中降权。若必须允许编辑验收标准，至少限制长度/来源并在结果中标记。
**验证方法**：对一个已失败任务 POST `/api/mirror/grader/run` 传入伪造的 `prompt/finalText`，断言服务端使用真实任务数据（或返回 400/标记 manual）；注入文本不应改变 verdict。

### P2-11 连接器 409 的"仅此一次"在部分确认时会循环

**现象**：任务创建时若 pending 连接器有多个，客户端选择 `once` 但只回传其中一部分 `connectorIds`，服务端把 `connectorOneTimeIds=ids` 后计算 `remaining`（未包含的仍 pending），返回 409；客户端重试时，前一次"once"的 ids 没有被持久化，`pendingApprovals(ctx)` 会再次把它们列为 pending，于是又 409。只有一次性把所有 pending 都选 `once` 才结束。当前前端 `promptConnectorApproval` 总是回传全部 pending（`app.js:3549-3562`），所以 UI 路径通常不触发；自定义/部分客户端会。
**证据**：`mirror-gateway/server.js:3780-3803`；`web/js/app.js:3549-3562`。
**影响**：无法对多个连接器做不同决策（一次只能全选同一 decision）；部分客户端可能 4 次重试后失败。
**修复建议**：让 409 响应携带/服务端保存本次任务尝试的 `oneTimeConnectorIds`（例如一次性 token），重试时合并；或接受 per-connector decision 列表并原子应用；前端支持逐连接器选择。
**验证方法**：两个 pending 连接器，第一次只对 A 选 once，第二次只对 B 选 once，断言最终两者都被包含且不再 409（或明确要求一次全选）。

### P2-12 ask-mode 响应把 `autoApproveReason` 硬编码为 `scope`

**现象**：`handleTaskCreate` 的 sandboxMode:'ask' 响应里 `autoApproveReason: 'scope'`（`server.js:3966`），即使实际是 `sandboxAutoApproval` 返回的 `'conversation'`（对话级 grant）。其他端点（acquire/request）已改为 `auto.reason`（`:5426`、`:5489`）。
**证据**：`mirror-gateway/server.js:3966`；对比 `:5426`、`:5489`、`:3266-3275`。
**影响**：客户端/审计显示错误的授权来源；与 v74 的 reason 契约不一致。
**修复建议**：改为 `...(autoApproved ? { autoApproved: true, autoApproveReason: auto.reason || 'scope' } : {})`。
**验证方法**：创建 ask-mode 任务并命中对话 grant，断言响应 `autoApproveReason === 'conversation'`。

### P2-13 `buildPatchFor` 在缺少 conversationId 时 fail-open

**现象**：`buildPatchFor` 对 `approval==='confirm'` 的连接器，若 `!conversationId` 直接 `return true`（旧行为兼容）。当前所有任务路径的 `ctx.conversationId` 都由 `userContextFrom` 规范化生成，因此未触发；但这是安全控制的 fail-open：未来新增调用方/内部任务若漏传 conversationId，所有已启用 HTTPS 连接器会被注入而不经过 409 审批。
**证据**：`mirror-gateway/connectors/store.js:455-459`；`mirror-gateway/tenant/user-context.js:100-124`（conversationId 默认随机生成）。
**影响**：潜在审批绕过（当前不可达，属设计隐患）。
**修复建议**：默认 fail-closed：无 conversationId 时不注入 confirm 连接器；单元测试/旧调用方通过显式 `options.legacyAllowAll` 打开旧行为。
**验证方法**：单测 `buildPatchFor({tenantId,userId})`（无 conversationId）应返回不含 confirm 连接器的 patch；带 `legacyAllowAll:true` 才包含。

### P2-14 Chromium 启动参数 `--no-sandbox` 与 `--remote-allow-origins=*`

**现象**：本地 Chrome 管理器固定传 `--no-sandbox`、`--disable-setuid-sandbox`、`--remote-allow-origins=*`。网关自己的 CDP 客户端（`cdp-client.js`）握手不带 Origin，因此 `--remote-allow-origins=*` 并非必需；它关闭了 DevTools 的 Origin 检查。`--no-sandbox` 关闭了 Chromium 渲染器沙盒，配合 P0-1 的网络可达性，风险放大。
**证据**：`mirror-gateway/local-chrome-manager.js:476-515`（参数）；`mirror-gateway/cdp-client.js:190-220`（无 Origin 的 WebSocket 握手）。
**影响**：浏览器内页面若有渲染器漏洞，缺少 Chrome 沙盒；DevTools 的跨源防护被关闭（虽然仍需知道随机端口/目标 id，但纵深防御减少）。
**修复建议**：去掉 `--remote-allow-origins=*`（除非确认某些调用需要）；在支持的环境恢复 Chrome 沙盒，至少把 `--no-sandbox` 作为显式降级开关并记录；结合 P0-1 做网络出口限制。
**验证方法**：检查进程参数；从页面上下文尝试连接 DevTools 端口（应被 Origin 策略拒绝）；在有 user namespace 的环境验证去掉 `--no-sandbox` 后可启动。

### P2-15 v76 `extractUploadArchive` 在 `overwrite:true` 失败回滚时会删除原有文件（数据丢失）

**现象**：写文件循环中，无论目标是否已存在，都会 `createdFiles.push(target)`（`script-sandbox.js:2433`）。当 `overwrite:true` 覆盖了原有文件、但后续某个条目失败时，catch 里的回滚会对 `createdFiles` 逐个 `unlinkSync`（`:2444-2451`），把用户原有文件删掉。
**证据**：`mirror-gateway/script-sandbox.js:2417-2433`（`stat` 存在仍继续；无条件 push）、`:2446-2451`（回滚 unlink）。
**影响**：解压失败可能造成工作区已有文件丢失（不可逆）；`overwrite` 是显式选项，但失败回滚不应删除原文件。
**修复建议**：区分"本次新建"与"覆盖已有"；覆盖前备份原文件内容/临时路径，失败时恢复；或对 overwrite 情况不做回滚删除（只回滚本次新建文件）。
**验证方法**：workspace 已有 `a.txt`；构造 zip 含合法 `a.txt` + 非法条目（如 `../x`）；`extractUploadArchive(..., {overwrite:true})` 抛错后断言 `a.txt` 原内容仍在。

### P2-16 v76 zip 解压对已存在的非普通文件（FIFO/设备）缺少 `isFile()` 检查

**现象**：文件目标已存在时只拒绝 symlink 与 directory（`script-sandbox.js:2421-2425`）；`overwrite:true` 时会继续 `openSync(target, O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW)`。若 workspace 中存在同名 FIFO/socket/设备，open 可能阻塞或产生非预期写入。`saveUploadFile` 已有 `if (!stat.isFile()) throw`（`:2499`），zip 路径遗漏。
**证据**：`mirror-gateway/script-sandbox.js:2421-2423`；对比 `:2497-2500`。
**影响**：脚本沙盒（workspace 可写）可创建 FIFO，使上传解压阻塞网关事件循环（同步 open/write）；属 DoS/健壮性。
**修复建议**：存在目标时必须 `stat.isFile()`，否则 `ARCHIVE_TARGET_EXISTS`；保持 `O_NOFOLLOW`。
**验证方法**：在 workspace 建 FIFO `x`；zip 含 `x`；`overwrite:true` 解压，断言快速抛 `ARCHIVE_TARGET_EXISTS` 而不阻塞。

### P2-17 v76 上传解压/单文件写入存在 symlink TOCTOU（父目录 lstat 后 open）

**现象**：`ensureSafeUploadDirectory` 逐级 `lstat` 后 `mkdirSync`（`:2276-2290`），随后写文件用 `openSync(target, ...O_NOFOLLOW)`（`:2426-2427`）。`O_NOFOLLOW` 只保护最后一段；若并发进程（同一 workspace 里运行的沙盒脚本）在检查后把某个父目录换成 symlink，`openSync` 会跟随父目录写到我 workspace 之外。`saveUploadFile` 的父目录固定为 workspace，风险较小，但 zip 的嵌套目录有同样问题。
**证据**：`mirror-gateway/script-sandbox.js:2284-2290`（`ensureSafeUploadDirectory`）、`:2421-2427`（写文件）、`:2382-2404`（preflight）。
**影响**：在"脚本沙盒与上传共享 workspace"的接线方式下，可被沙盒内脚本竞态利用，以网关用户身份写工作区外文件（若上传由模型/用户触发且沙盒脚本可并发）。当前未接线，评级 P2；接线后建议升 P1。
**修复建议**：尽量用目录 fd + `openat` 语义（Node 无直接 `openat`，可考虑 `fs.open` 打开父目录后用 `fs.realpath` 再校验 + 在写入后再次 realpath 检查并在越界时删除；或解压到 workspace 下全新临时目录，校验后再 rename 到位）；至少在每次 `open` 前对父目录 `realpath` 做 containment 复核，并禁止在解压期间并发写 workspace（加锁）。文档注明残留竞态。
**验证方法**：并发测试：一个循环把 `workspace/dir` 换成指向外部的 symlink，另一个循环解压 `dir/file`；断言不会在外部落盘（或检测到并删除）。

### P2-18 v76 `extractUploadArchive` 接受任意主机路径字符串

**现象**：`extractUploadArchive(archive, ...)` 的 `archive` 可以是文件路径字符串（`:2353-2373`）；只做 `statSync().isFile()` 和大小检查，不限制在 upload 根目录/workspace 内。若该 API 被接到模型/用户可控的路径参数，可把主机上任意 zip 文件内容复制进 workspace（若目标文件是 zip，内容即被解出；不是 zip 只返回 `ARCHIVE_INVALID`，不泄漏正文，但可探测路径存在/大小）。
**证据**：`mirror-gateway/script-sandbox.js:2353-2375`。
**影响**：接线后可能读取/复制工作区外的 zip 资料；路径探测。
**修复建议**：只接受 Buffer/Uint8Array（由上传层读取字节并做大小限制），或要求 `archive` 路径在配置的 upload 根目录内（realpath containment）；否则抛 `ARCHIVE_PATH_OUTSIDE_ROOT`。
**验证方法**：调用 `extractUploadArchive('/etc/...')`（或任意外部 zip）应被拒绝；用 upload 根内的 zip 正常解压。

### P2-19 v76 `saveUploadFile` 的 `maxBytes` 上界硬编码 1GB，绕过 `limits.maxFileBytes`

**现象**：`const maxBytes = clampInt(options.maxBytes, 1, 1024 * 1024 * 1024, limits.maxFileBytes)`（`:2492`）。若调用方传 `maxBytes: 1e9`，即使 `limits.maxFileBytes` 是默认 32MB，也会被允许到 1GB；`normalizeUploadLimits` 把 `limits.maxFileBytes` 夹到 1GB，但单次 `maxBytes` 没有以它为上限。
**证据**：`mirror-gateway/script-sandbox.js:2492`、`:2101-2110`（`normalizeUploadLimits`）。
**影响**：单文件上传上限可被单次请求抬高，绕过 per-sandbox 策略（与 P1-1 同类）。
**修复建议**：上界改为 `limits.maxFileBytes`（或 `Math.min(1GB, limits.maxFileBytes)`）。
**验证方法**：`limits.maxFileBytes=1024`，`maxBytes=1e9`，data=2KB → 应抛 `UPLOAD_TOO_LARGE`。

### P2-20 v76 egress 代理对非白名单主机的审批没有次数/速率上限

**现象**：allowlist 模式下，每个非白名单公网 host 都会调用 `sandbox.authorizeNetwork` 并进入 `decisions` Map（`script-sandbox.js:589-590`、`:619-649`）；`networkInfo.requests` 只在 200 条处停止记录审计，但不限制审批/Map 增长。脚本可请求大量唯一域名，触发大量审批卡/回调。
**证据**：`mirror-gateway/script-sandbox.js:589-590`、`:619-649`（decide/authorize）、`:1839-1848`（onDecision 的 200 上限只影响审计）。
**影响**：审批疲劳/UI 刷屏；`decisions` Map 在单次 run 内随唯一 host 增长。
**修复建议**：给每次 run 的审批请求设置上限（如 10 个唯一 host）和速率限制；`decisions` Map 设上限；对连续拒绝的 host 做缓存/短路；UI 合并审批。
**验证方法**：脚本依次访问 100 个不在白名单的唯一公网域名，断言审批回调次数/`decisions.size` 有界。

### P2-21 v76 `destroy()`/`sweep()` 不终止正在运行的脚本

**现象**：`sandbox.destroy()` 只设置 `destroyed=true`、清空 grant（`:1297-1303`）；`ScriptSandboxRegistry.sweep()`/`destroy()` 只删除 Map 条目（`:2577-2610`）。`runScript` 没有活跃 run 登记表，取消/空闲回收无法杀进程组；只能等自身 timeout。设计文档（`SCRIPT-SANDBOX.md:192`）已承认"原型未做活跃 run 的登记与 destroy/任务取消时的统一 kill"。
**证据**：`mirror-gateway/script-sandbox.js:1297-1303`、`:2577-2610`、`:1860-1890`（run 的 killTree 只在本 run 内）。
**影响**：任务取消/沙盒回收后脚本仍可能继续占用 CPU/内存直到 120s 上限；资源回收不及时。
**修复建议**：在 sandbox 上维护 `activeRuns`（child/pid/unit/kill 函数），`destroy()`/`sweep()`/任务取消时统一 kill 进程组并 stop systemd scope；接线时与任务取消/账号删除联动。
**验证方法**：启动一个 sleep 脚本，立即 `destroy(sandbox)`；断言子进程/进程组在短时间被终止（不是等到 timeout）。

### P2-22 v76 `systemd-run` 继承网关完整 `process.env`

**现象**：`buildCommand` 在 `useSystemd` 时返回 `spawnEnv: process.env`（`:1574-1576`），而 `runScript` 用该 env spawn `systemd-run`。内层命令确实通过 bwrap `--clearenv` / `env -i` 清理了环境，但 transient scope 及 bwrap 进程本身继承了网关的 `DEEPSEEK_API_KEY`、`MIRROR_BRIDGE_TOKEN` 等；同一 OS 用户的进程可读 `/proc/<pid>/environ` 或 `systemctl --user` 相关状态。
**证据**：`mirror-gateway/script-sandbox.js:1574-1576`、`:1368-1380`（bwrap `--clearenv`）、`:1512`（unsafe fallback `env -i`）。
**影响**：纵深防御减弱；在"脚本逃逸/同用户其他进程"威胁模型下，网关密钥暴露面增加。脚本本身被 clearenv，故不是直接泄漏。
**修复建议**：`systemd-run` 也用最小 env（只保留 PATH/HOME/DBUS 等必要项）spawn；不要把 `process.env` 直接传给 systemd-run。注意 `--clearenv` 只清内层，外层仍需最小化。
**验证方法**：在 useSystemd 路径抓取 `systemd-run` 子进程的 `/proc/pid/environ`，断言不含 `DEEPSEEK_API_KEY`/`MIRROR_*` 密钥；正常脚本仍能运行。

---

## 建议的测试用例

1. **SSRF 重定向/点击/DNS 重绑定**（P0-1）
   - 本地 HTTP 302 → 127.0.0.1 / 169.254.169.254；断言导航被拦截、`extract_page` 无内部内容。
   - 页面 `<a href="http://127.0.0.1:...">` + `browser_click`；断言拦截。
   - 可控 DNS 两次解析不同 IP；断言拒绝。
2. **资源上限**（P1-1、P2-19）
   - 沙盒 limits 1s/64MB；请求 120s/2GB；断言实际/返回 limits 不超策略。
   - `saveUploadFile` limits.maxFileBytes=1KB、maxBytes=1GB；断言拒绝。
3. **grader 当前时间**（P1-3）
   - 注入 `2026-12-19T16:30:00Z`，Asia/Shanghai 应为 12-20；断言 prompt 含 12-20（或同时含 UTC 与本地且标注清晰）。
4. **审批优先级/生命周期**（P1-2、P1-4、P2-1、P2-2）
   - 站点 never + 对话 always：断言仍拒绝/需确认。
   - 对话 always 后重启/删除对话：断言按产品语义清理或保留（写清预期）。
   - `/sandbox/request` always 审批但无会话：断言 grant 不残留。
   - ask-mode 任务不轮询等 TTL：断言 finalize/清理。
5. **连接器审批**（P1-2、P2-4、P2-11）
   - 409 once 全选/部分选择；断言无循环或明确要求全选。
   - plan approve / scheduler 任务：断言 409 或"连接器跳过"提示。
   - 关闭 local-browser：断言 knowledge 工具仍在（或 UI 明确提示）。
6. **zip/上传**（P2-15~P2-18）
   - zip-slip：`../x`、`/abs`、`C:\x`、反斜杠、NUL、重复条目、symlink 条目、ZIP64/加密/分卷；逐项断言拒绝。
   - 解压炸弹：声明小/实际大、总大小超限、条目数超限；断言 `ARCHIVE_*` 错误且不落盘。
   - overwrite=true + 后续失败：断言原文件保留。
   - FIFO 目标 + overwrite：断言不阻塞。
   - 并发 symlink 替换父目录：断言无外部写入。
   - 外部路径 `extractUploadArchive('/tmp/x.zip')`：断言拒绝（若产品要求）。
7. **审批存储增长**（P2-2、P2-3、P1-2）
   - 灌入 N 个 pending/approval/对话审批；断言 `byId/items/approvals` 有界。
8. **外网内容围栏**（P2-6）
   - 页面含 END 标记 + 伪造指令；断言输出转义/不提前闭合。
9. **Chrome 参数**（P2-14）
   - 断言 DevTools 跨源 WS 被默认 Origin 策略拒绝；参数里不再有 `--remote-allow-origins=*`（除非有明确理由）。
10. **回归**
    - v74/v75 现有离线回归：`tests/` 全量（注意 `MIRROR_AUTO_GRADE=0` 时 grader 测试走 mock）；v74 连接器 409 流程（`app.js` 3 路对话框 + retry）。
    - 健康检查/DSH 指针升级（`dsh-runtime`）回归：`MIRROR_DSH_BIN`、pointer 缺二进制回退 legacy、并发 `update-dsh` 切换后下一次 spawn 生效。

---

### P2-23 权限中心仍保留账号级 `autoApproveAll`，与 v74"一直允许（对话级）"并存且不回收

**现象**：v74 把审批卡上的"一直允许"改成对话级 `grantConversation`（会话关闭即撤销），但权限中心的路由与存储仍保留账号级 `autoApproveAll`：`setAutoApproveAll` 持久化在 `approval-scopes.json`，`matches()` 仍把它作为全局自动批准，`sandboxAutoApproval` 在对话 grant 未命中时会走到它；前端权限中心仍有"自动批准"开关（`web/js/app.js:4818-4838`、`api-client.js:559`）。该账号级开关没有会话回收/TTL。
**证据**：`mirror-gateway/approval-scopes.js:216-223`（`setAutoApproveAll`）、`:246-254`（`matches` 中 `autoApproveAll`）、`mirror-gateway/server.js:3266-3275`、`:5632-5642`（处理）、`:6887-6890`（路由）、`web/js/app.js:4818-4838`。
**影响**：两套"一直允许"语义并存：审批卡是对话级、权限中心是账号级永久；用户可能以为已改为对话级，但权限中心的开关仍能永久放行所有站点。与 P1-2 的"对话级"预期冲突。
**修复建议**：明确弃用或迁移 `autoApproveAll`（例如仅保留 site/action 的 always/never，或将其明确标注为"账号级永久"并在 v74 UI 中隐藏）；至少让 `matches` 的账号级 grant 也受显式 never 和会话回收约束。
**验证方法**：在权限中心开启自动批准后关闭浏览器会话/重启，再请求新站点，断言是否仍自动批准（按产品预期应否）；在 UI 中确认该开关的文案与作用域。

---

## 已确认/值得保留的安全设计（简述）

- 数据存储：`store-io.js` 的原子写（tmp+fsync+rename、0600）、损坏备份、跨进程锁设计完整；connectors OAuth 刷新用 `withStoreLock` 合并写回，避免覆盖并发 `add/remove`。
- 租户/用户隔离：`ownerKey` 统一 tenant+user；knowledge 读取用 realpath containment + symlink/敏感名/扩展名限制；workspace `stableWorkspace` 用 `safeSegment` + realpath 校验，拒绝 symlink。
- 沙盒审批：浏览器会话必须经 `sandbox.acquire` 审批，pending 请求有 owner 校验；v74 的对话级 grant 随 sessionClosed 回收（浏览器侧）思路正确，问题只在连接器侧未对齐及优先级（P1-2/P1-4）。
- MCP browser 外部内容围栏、`safeMessage` 脱敏、截图 magic-byte 嗅探、URL 入口校验（除 P0-1 的绕过面）均做得较扎实。
- zip 解析的 zip-slip/符号链接/加密/ZIP64/声明与实际大小/CRC 检查很完整（P2-15~17 是失败回滚与 TOCTOU 层面的边角）。

## 审查限制

- 只读审查，未改任何产品代码/测试；未执行真实浏览器/脚本沙盒 E2E。
- `mirror-gateway/script-sandbox.js` 在审查期间被 `v76-sandbox-net` 持续修改（审查时约 2630 行，mtime 2026-12-19 23:02）；本报告 P1-1/P2-15~P2-22 的行号与代码以该快照为准，**合并前请在该文件完成后复核**。
- 未覆盖 `web/` 前端（另有前端审查 agent）与 `docker/` 镜像构建。
