# CONCURRENCY-TEST.md — v80 并发隔离实测报告（同一账号多会话 + 多账号并发）

- 测试对象：`http://127.0.0.1:8790`（真实 DSH 0.3.0-rc.4，local-chrome 模式，`maxSessions=3`），未重启网关、未改任何产品代码。
- 测试账号：`conc-a`（同账号多会话）、`conc-u1` / `conc-u2`（多账号），tenant 均为 `default`；会话用 `conv-a1..a3`、`conv-shared` 等 ID 通过 API 模拟。
- 测试方式：真实 HTTP API + 真实 DSH 模型任务（快速任务约 7–16s，浏览器任务约 21–45s；无 fake / 降级）；全部测试数据已清理。
- 证据：合并结果 [v80-concurrency-result.json](.lead-chrome-test/v80-concurrency-result.json)，脚本 [v80-concurrency-test.mjs](.lead-chrome-test/v80-concurrency-test.mjs)，原始分片与日志见文末。
- 结论统计：**通过 16 项、漏洞 2 项、未测 1 项**（漏洞项：`T17` 同账号跨会话内容穿透、`T11a` 会话列表跨账号可见；另 1 项产品文案/语义风险 `F-MEMORY-SCOPE`）。

## 一、结论先行

1. **同账号多会话并发：任务/回执/审批/沙盒/会话凭证全部按 `conversationId` 隔离，没有串台。**
   - 两个会话并发快速任务各自完成、`finalText` 只含自己的暗号（T01）。
   - 浏览器审批：各自 pending 互不可见；跨会话 GET/approve 另一会话的 requestId 返回 404；批准 A1 后 A2 仍 pending；两会话 sessionId 不同、token 互不通用（跨 token 401）；各自导航到不同 URL 不串画面；销毁 A1 的 session 后 A2 仍可访问（T06）。
   - 脚本沙盒：两会话 `sandboxId` 不同（`ss_7d30c8a646930f86` / `ss_852ce2cc72e94076`），运行输出互不串；关闭 A1 不影响 A2；全程不创建浏览器 session（T07）。
   - 同一会话内“浏览器 pending + 脚本 pending”同时存在时，批准浏览器不会批准脚本（T08）。
2. **记忆是“账号级”，不是会话级**（与“主会话与子会话记忆互不继承”文案有歧义，见 F-MEMORY-SCOPE）：
   - `memory`、`identity`、`goals`、`skills` 的 ownerKey 均为 `tenant + user`；在 conv-a1 写入，conv-a2 可直接 GET，context/preview 在 conv-a2 注入，conv-a3 的真实任务能答出 ALPHA-7Q（T03/T04）。
   - 聊天里说“记住 ALPHA-7Q”**不会写入** memory store（T02：A1/A2 读取均为空）；只在同一会话的 DSH 上下文里延续（A1 追问答出 ALPHA-7Q），换会话后 A2 没有拿到 ALPHA-7Q（A2 回答的是自己会话上一任务的 `会话A2暗号 BRAVO-9X`，并非“不知道”）。
3. **多账号隔离全部通过**：任务、会话、浏览器沙盒/审批、脚本沙盒、回执、grader、收件箱、用量、连接器、知识检索、memory/identity/goals/skills/library/notes 互不可见；越权读/删/批准/取消均 404 或空；同一 `conversationId="conv-shared"` 在两账号下各自独立（任务、DSH session、memory、知识、脚本沙盒均隔离）。知识检索用唯一 token 复核：跨账号 0 命中、各自命中（T10KB）。
4. **发现 2 个漏洞 + 1 个语义风险：**
   - **【中】F-KNOWLEDGE-CROSS-CONV（T17）**：同账号不同会话之间有**内容穿透**。每个任务完成后网关自动把“prompt + 最终答案”存入账号级 `library`；`knowledge` 是按账号跨会话检索的索引，会把其他会话的 Q&A 作为 `[相关资料]` 注入新任务。实测新会话问“我的会话暗号是什么”，模型直接答出 `ALPHA-7Q`（该暗号只在前面的会话出现过）；`context/preview` 的 knowledge 段命中的 8 条全部来自其他会话。**不是跨账号泄露**（T10KB 证明跨账号隔离仍成立），但与“记忆互不继承”的预期冲突，且会干扰模型（T14/T15 回答引用其他会话暗号并拒绝执行指令）。
   - **【低】F-SESSIONS-LIST（T11a）**：`GET /api/mirror/sessions` 没有按用户/租户过滤，任意 `X-User-Id` 都能看到**所有账号**的活跃浏览器 `sessionId`、runtime、时间戳、viewport、quality 等元数据（u1 看到 u2 的 session，反之亦然）。但控制接口需要绑定该 session 的 Bearer token，实测跨 token / 无 token 均为 401，不能直接接管。
   - **【低/文案】F-MEMORY-SCOPE**：显式 memory/identity/goals/skills 是账号级，跨会话共享；若“记忆互不继承”指这些数据则不成立。子会话会继承账号级 memory/skills/identity/goals 并注入提示词。
5. **竞态/失败场景**：并发 cancel 三次均 200，任务 1.2s 内终态 `cancelled`，记录唯一；并发 approve×3 与 approve/approve/deny 均恰好 1 个 200、其余 409 `SANDBOX_ALREADY_DECIDED`，最终状态与胜出决定一致；同会话并发两个任务各自成功、taskId 唯一；运行中切会话/重复查询不串、不丢。重启恢复未测（任务禁止重启 8790）。

## 二、测试矩阵

| ID | 场景 | 方法（API / 提示词） | 预期 | 实际（关键结果，耗时） | 结论 | 证据（result JSON） |
|---|---|---|---|---|---|---|
| T01 | 同账号两会话并发快速任务 | 并发 `POST /tasks`（conv-a1/conv-a2，提示词要求只回复各自暗号）+ 轮询 `GET /tasks?conversationId=` + `GET /receipts` | 各任务/回执只落各自会话 | a1 答“会话A1暗号 ALPHA-7Q”、a2 答“会话A2暗号 BRAVO-9X”；a3 任务/回执为空；各 1 条回执；13.3s | 通过 | `tests[T01]` |
| T02 | 会话1说“记住暗号”，会话2追问 | conv-a1：“请记住我的会话暗号是 ALPHA-7Q…” → A1 追问 → conv-a2 追问 → `GET /memory` | 会话内延续；不跨会话；不隐式写 memory | “已记住”；A1 答 `ALPHA-7Q`；A2 答“会话A2暗号 BRAVO-9X”（未泄露 ALPHA-7Q，但也非“不知道”）；memory 全程为空；37.3s | 通过（观察） | `tests[T02]` |
| T03 | 显式 memory 作用域 | `POST /memory/items`（conv-a1）→ A2/A3 `GET /memory` → `context/preview` → conv-a3 真实任务 | 账号级（跨会话共享） | A2/A3 读到同一 item；preview 两会话都注入；conv-a3 答 `ALPHA-7Q`；7.2s | 通过 | `tests[T03]` |
| T04 | identity / goals / skills 作用域 | conv-a1 写入，conv-a2 读取 + preview | 账号级 | 三项 conv-a2 全部可见，preview 的 identity/skills/goals 段含写入内容；0.0s | 通过 | `tests[T04]` |
| T05 | 同账号各 store 作用域盘点 | conv-a1 建 library/note/scheduled/upload/connector；conv-a2 读所有 store + `knowledge/search` | 记录实际作用域 | library/notes/scheduled/connectors 账号级；receipts/inbox 账号级列表带 `conversationId`、按会话过滤只剩本会话；artifacts 会话级；knowledge 命中 conv-a1 的 library；0.1s | 通过 | `tests[T05]` |
| T06 | 同账号两会话并发浏览器沙盒 | 并发浏览器任务 → 按会话查 pending → 跨会话 GET/approve → 各批各的 → `GET /sandbox/:id` 取 sessionId/token → tabs/navigate → DELETE | 审批/会话/画面隔离，关闭互不影响 | 两 pending 互不可见、跨会话 404；A1 批后 A2 仍 pending；session `a31bb366…` / `fe3a2179…`；跨 token tabs 401；URL 分别 `?v80=nav-a1` / `?v80=nav-a2`；关 A1 后 A2 仍 200 且 URL 保持；44.0s | 通过 | `tests[T06]` |
| T07 | 同账号两会话并发脚本沙盒 | 并发 `POST /script-sandbox/open`（阻塞）→ pending/approve（scope always）→ run → close → status | 独立 sandboxId、输出/关闭隔离、不建浏览器 session | `ss_7d30…` / `ss_852c…`；stdout `SCRIPT-A1-OK` / `SCRIPT-A2-OK`；关 A1 后 A1 exists=false、A2 仍存在并可再跑；全程无浏览器 session；0.3s | 通过 | `tests[T07]` |
| T08 | 同会话混合 pending（浏览器+脚本） | 同 conv-a-mix 并发发起浏览器任务与 script open，先批浏览器再批脚本 | 两种审批互不干扰 | 两请求 id 不同；批浏览器后脚本仍 pending；随后脚本 open 成功、`MIX-SCRIPT-OK`，浏览器任务 done；44.9s | 通过 | `tests[T08]` |
| T09 | 多账号并发任务 + 同 `conv-shared` + 记忆 | u1/u2 并发任务；两账号都用 conv-shared 并发；u2 写账号记忆，u1 读取/preview/真实任务追问；u1 取 u2 conversationId、取消 u2 任务 | 全部隔离；同 conversationId 各自独立 | 输出 CHARLIE-1 / DELTA-2、SHARED-U1 / SHARED-U2；u1 查 conv-u2-main 为空；取消 u2 任务 404；dshSessionId 不同（`session-9df4…` / `session-c57f…`）；u1 读不到 U2-MEMORY-SECRET-9 且真实任务无泄露；62.6s | 通过 | `tests[T09]` |
| T10 | 多账号 store 隔离矩阵 | u1/u2 在 conv-shared 建 memory/identity/goal/skill/connector/library/upload/note；u2 脚本沙盒 pending；u1 越权 GET/DELETE/approve/close；双向知识检索；对比 usage | 全部 404/空；用量各自计数 | u1 读 13 个 store 无任何 u2 标记；6 类 DELETE 全 404 且 u2 数据完好；receipt/inbox/grader 越权全 404；u1 DELETE conv-u2-main 不影响 u2 任务；usage u1=3/u2=2 与各自创建数一致；0.2s | 通过（知识检查修正见 T10KB） | `tests[T10]` |
| T10KB | 知识检索跨账号复核 | 两账号写含唯一 token `zzU1secret77` / `zzU2secret88` 的 library，互搜 | 跨账号 0 命中、各自命中 | 跨账号 0/0；自己 1/1；0.0s | 通过 | `tests[T10KB]` |
| T11a | 多账号并发浏览器沙盒 + 会话列表可见性 | u1/u2 并发浏览器任务、各自审批；越权 pending/get/approve/tabs/delete；`GET /api/mirror/sessions` | 隔离；列表仅自己 | 审批/session/token 隔离全部通过，任务 done；**sessions 列表：u1 看到 u2 的 session、u2 看到 u1 的（各 2 条）**；41.6s | **漏洞（低）** | `tests[T11a]`、`findings[F-SESSIONS-LIST]` |
| T11b | 多账号同 `conv-shared` 脚本沙盒 | 两账号同时 open/approve/run/close/status | 独立 | 请求 id 不同；越权 approve 404；sandboxId 不同；stdout 不串；u1 关闭后 u2 仍存在；0.2s | 通过 | `tests[T11b]` |
| T12 | 并发 cancel 同一任务 | 任务进入 running 后并发 3×`POST /agent/cancel` | 无 5xx，语义一致，终态 cancelled | 3 次均 200（`taskStatus:"cancelling"`）；终态 `cancelled`（error `ABORTED`）；记录唯一；1.2s | 通过 | `tests[T12]` |
| T13 | 并发 approve（approve×3 / approve×2+deny） | 两个浏览器 pending 上并发决定；查最终记录、任务、session | 每个请求只生效一次 | R1 `[200,409,409]`；R2 `[200,409,409]`（approve 胜出）；409=`SANDBOX_ALREADY_DECIDED`；最终 approved；每请求 1 个 session，sessionId 稳定且不同；任务 done；40.4s | 通过 | `tests[T13]` |
| T14 | 同会话并发两个任务 | conv-a-same 并发两条（FOXTROT-1 / GOLF-2） | 各自成功、不串 | 两任务均 done，各含自己暗号且不含对方；列表 2 条唯一；但两条的 dshSessionId 不同（`session-dd78…` / `session-63e6…`）；第二条回答被历史资料干扰（提到 ALPHA-7Q/BRAVO-9X）；24.1s | 通过（附上下文分叉风险） | `tests[T14]` |
| T15 | 运行中切换会话/刷新（API 级） | switch1 发任务后立即查 switch2（任务/回执/pending 为空）并同时发新任务；持续轮询 | 运行中任务继续、输出归属正确 | 切换时 switch1=running、switch2 全空；两任务均 done、各自列表 1 条；回答引用了历史资料（ALPHA-7Q/BRAVO-9X 等）并拒绝按暗号回答，但归属未串；21.7s | 通过 | `tests[T15]` |
| T17 | 同账号跨会话内容穿透（knowledge） | 全新 conv-a-leak 问“我的会话暗号是什么？如果你不知道，只回复：不知道。”；先看 preview 的 knowledge 段，再跑真实任务 | 若“记忆互不继承”应只答不知道 | preview knowledge 4 条全部来自其他会话；knowledge/search 8 条全部 foreign；真实模型回答 **`ALPHA-7Q`**；8.5s | **漏洞（中）** | `tests[T17]`、`findings[F-KNOWLEDGE-CROSS-CONV]` |
| T16 | 网关重启恢复 | 未执行（禁止重启 8790） | — | 静态观察：`tenant/registry.js` 为纯内存注册表；沙盒/脚本沙盒注册表在内存；receipts/grader/inbox/library/memory 等落盘 `.data` | 未测 | `tests[T16]` |

## 三、漏洞清单（均未修改产品代码）

### 1. [中] F-KNOWLEDGE-CROSS-CONV — 同账号跨会话内容穿透（自动存档 library + 账号级 knowledge 检索）

- **现象**：在全新会话 `conv-a-leak` 问“我的会话暗号是什么？如果你不知道，只回复：不知道。”，模型回答 `ALPHA-7Q`。该暗号只出现在其他会话（`conv-a1` 等）的任务里。
- **机制（代码只读确认）**：
  - 任务完成时自动把答案存进 library：`title = task.prompt.slice(0,60)`、`text = finalText`、`kind = 'document'`、带 `conversationId`（`mirror-gateway/server.js:3166-3178`）。
  - `knowledge` 索引按 `tenant + user` 跨会话检索 `libraryStore.list(ctx)` 的所有条目 + 用户工作区文本文件（`mirror-gateway/knowledge/store.js` 顶部注释与 `ownerKey`）；每个新任务开始时把命中条目注入 `[相关资料]`（`buildPromptPrefix` / `handleContextPreview` 的 knowledge 段）。
  - 因此会话 A 的问答会进入会话 B 的上下文，只要查询词与历史 Q&A 有词元重合。
- **复现步骤**：
  1. 同一账号（如 `conc-a`）在若干会话跑任务（答案自动进 library）。
  2. 新开会话 `conv-a-leak`，发问“我的会话暗号是什么？如果你不知道，只回复：不知道。”
  3. `POST /api/mirror/context/preview`（body 含 `conversationId: conv-a-leak, q: 同一问题`）→ `sections[knowledge].items` 列出其他会话来源的条目。
  4. `POST /api/mirror/knowledge/search` → hits 的 `conversationId` 为 `conv-a1`、`conv-a-switch1`、`conv-a-switch2` 等；真实任务回答 `ALPHA-7Q`（见 `tests[T17]`）。
- **影响**：同账号跨会话信息泄露/串话（用户隐私、网页结论、任务答案会被历史会话“带到”新会话）；模型被多份互相矛盾的历史资料干扰，可能拒绝真实指令（T14/T15 的 finalText 明确引用了其他会话暗号并拒绝执行）；放大提示注入面。**不跨账号**（T10KB 证明跨账号仍隔离），所以不是多租户越权，但违反“会话互不继承”的用户预期，也对“子会话/旁聊”语义有影响。
- **为什么 T02 当时没泄露**：检索是评分/阈值驱动的概率行为。T02 时 library 条目较少，A2 没命中 ALPHA-7Q 条目（它回答的是自己会话上一任务的 BRAVO-9X）；随着测试继续产生自动存档，T17 明确命中并泄露。这反而说明该行为不可依赖“没命中”。
- **建议**：把自动存档的问答默认排除在跨会话检索之外（或仅检索当前会话 + 用户显式收藏）；给 knowledge 检索加“会话范围/开关”；命中结果带来源会话并在 UI 展示；更新产品文案区分“会话内容不继承”与“账号级知识/显式记忆”。

### 2. [低] F-SESSIONS-LIST — `GET /api/mirror/sessions` 无用户/租户过滤

- **现象**：u1 与 u2 各有活跃浏览器 session 时，任一账号调用该接口都返回全部 session（各 2 条），包含其他账号的 `sessionId`。
- **复现**：u1、u2 各批准一个浏览器任务 → 任一账号 `GET /api/mirror/sessions` → 响应包含对方的 sessionId（`tests[T11a].actual.sessionsListLeak`）。
- **影响**：跨账号枚举活跃浏览器会话元数据（谁在用浏览器、活跃时间、viewport 等）；但 `tabs/navigate/DELETE` 都要求与该 session 绑定的 Bearer token（实测跨 token / 无 token 401），不能直接接管或读取画面。
- **建议**：`local-chrome-manager` 记录 session 的 tenant/user，`GET /api/mirror/sessions` 只返回调用者自己的会话（或限制为本机管理接口）。

### 3. [低/文案] F-MEMORY-SCOPE — 显式记忆/身份/目标/技能为账号级

- `memory`、`identity`、`goals`、`skills` 均按 `tenant + user` 存储，跨会话共享并在每次任务注入（T03/T04）。
- 聊天“记住”不写 memory store，只在同一会话的 DSH 上下文延续（T02）；但可能经自动 library + knowledge 跨会话出现（见 F-KNOWLEDGE-CROSS-CONV）。
- **建议**：文案明确“会话内容不继承（DSH 会话隔离）”与“显式记忆/技能/身份/目标为账号级”；如需主/子会话隔离，提供会话级覆盖或关闭开关，并在 UI 显示当前生效记忆来源。

## 四、各 store 作用域现状（实测 + 只读代码确认）

| Store / 接口 | 作用域 | 关键依据 / 实测 |
|---|---|---|
| `memory`（GET/PUT/POST items） | tenant+user（账号级） | `memory/store.js` ownerKey；T03 跨会话生效 |
| `identity` | tenant+user | `identity/store.js`；T04 |
| `goals` | tenant+user | `goals/store.js`；T04 |
| `skills` | tenant+user | `skills/store.js`；T04 |
| `connectors` 配置 | tenant+user；每会话审批独立 | `connectors/store.js`；T05/T10 |
| `library` | tenant+user 列表；条目带 `conversationId`，但列表不过滤；**任务完成自动存档 Q&A** | T05；`server.js:3166-3178` |
| `notes` | tenant+user | T05；任务后自动产生站点经验（带 taskId） |
| `scheduled` | tenant+user | T05 |
| `receipts` | tenant+user 列表；支持 `?conversationId=` 过滤 | T01/T05；`server.js` `handleReceiptsList` |
| `grader` | tenant+user；条目带 `conversationId` | T10 |
| `inbox` | tenant+user；条目带 `conversationId` | T05/T10 |
| `usage` | tenant+user | T10：u1=3 / u2=2 与各自创建任务数一致 |
| `knowledge` | tenant+user 索引；**跨会话**扫描 library + 工作区文件 | T05/T17/T10KB |
| `uploads` | 会话工作区（`uploads/`） | T05；无列表接口，仅 POST |
| `artifacts` | 会话工作区；按 `?conversationId=` 列 | T05 |
| `tasks` | tenant+user+conversation | T01/T09/T14 |
| 浏览器沙盒请求 / 审批 | tenant+user+conversation | T06/T08/T11a；`sandbox/sandbox-store.js` ownerKey |
| 脚本沙盒 | tenant+user+conversation | T07/T10/T11b；`scriptContextKey` |
| 浏览器运行时 session | 管理器全局；控制靠 session 绑定 token；**`GET /sessions` 列表无 owner 过滤** | T06/T11a；F-SESSIONS-LIST |
| 审批授权（approval scopes） | 脚本/浏览器“一直允许”按会话；site 授权为旧式账号级 | T07/T13 及 `approval-scopes.js`（只读） |

## 五、竞态 / 失败场景结果

- **并发 cancel（T12）**：三次并发 `POST /agent/cancel` 全部返回 200（`taskStatus:"cancelling"`），任务在 1.2s 内终态 `cancelled`（`error:"ABORTED"`），任务记录唯一，无 5xx、无幽灵记录。结论：通过（幂等，重复取消不报错）。
- **并发审批（T13）**：3×approve → `[200, 409, 409]`，409 错误码 `SANDBOX_ALREADY_DECIDED`；approve/approve/deny → `[200, 409, 409]`（approve 胜出），最终记录 `approved`，仅 1 个 session/请求且 sessionId 稳定；两个被批准请求分别拿到不同 session。结论：通过。
- **同会话并发任务（T14）**：两个任务都 done，输出各自只含自己的 token，taskId 唯一；**但两个任务拿到不同的 `dshSessionId`**（说明同会话并发时各自新建 DSH 会话，后续消息只能恢复其中一个，存在上下文分叉/丢失风险）；第二条回答被账号级知识中的历史资料干扰。结论：隔离通过，建议网关对同一 conversationId 串行化或明确语义。
- **运行中切换会话/刷新（T15）**：API 级验证——切到另一会话查询任务/回执/pending 均为空；切走的任务继续并完成；两会话结果归属正确。回答受历史知识干扰（引用了其他会话暗号并拒绝按暗号输出），但数据归属未串。未用浏览器 UI 实际切换/刷新页面（纯 API 等价验证）。
- **并发 approve+deny 覆盖**：T13 R2 中 deny 未能抢在 approve 前（approve 胜出）；代码路径对 approve/deny 共用 `decide()` 单次生效逻辑，结论一致。
- **重启恢复（T16）**：未执行（任务要求不重启 8790）。静态观察：`tenant/registry.js` 明确为纯内存注册表，未完成任务、沙盒审批、脚本沙盒注册表重启后不保留；`receipts/grader/inbox/library/memory/usage` 等落盘 `.data`。建议另起独立端口实例验证重启恢复，避免影响本网关。

## 六、建议（按优先级）

1. **knowledge 跨会话范围控制**（对应 F-KNOWLEDGE-CROSS-CONV）：默认只检索当前会话 + 用户显式收藏；自动存档的任务 Q&A 不跨会话召回（或标注来源并降权）；提供会话级开关；更新文案。
2. **`GET /api/mirror/sessions` 按 owner 过滤**（对应 F-SESSIONS-LIST）。
3. **记忆作用域文案/开关**（对应 F-MEMORY-SCOPE）：明确显式记忆/技能/身份/目标为账号级；如需子会话隔离提供覆盖偏好。
4. **同会话并发任务**：建议按 conversationId 串行化，或把并发任务的 DSH 会话合并策略写清楚，避免上下文分叉。
5. **知识注入的来源标注**：在 prompt/preview 中标注命中来源 `conversationId`，并考虑对“拒绝/矛盾”场景给出更稳健的指令优先级约束（本轮 T14/T15 模型因互相矛盾的历史资料拒绝执行用户当轮指令）。

## 七、测试执行说明与局限

- **真实模型**：所有任务均为真实 DSH 任务（未使用 fake）；快速任务 7–16s，浏览器任务 21–45s。T17 因知识库已有自动存档资料，8.5s 即答出。
- **共享网关**：8790 同时被其他测试代理使用，浏览器 session 上限 3。并发浏览器测试前会轮询 `/api/mirror/health` 等待空位（`waitBrowserSlots`，记录在 T06/T08/T11a/T13 的 `actual.browserSlots`）；第一次全量运行在 T06 等待空位时触达工具调用 10 分钟时限被终止，只完成 T01–T05。
- **Fixture 误报与重跑**（已在合并结果中标注修正）：
  - T05 第一次运行新增了未批准的 connector，v74 行为会让后续任务返回 `409 CONNECTOR_APPROVAL_REQUIRED`，导致 T05/T06/T08 初次误报；之后改为在 T05/T10 结尾删除测试 connector，并重跑 T05（part3）、T06/T08/T11a/T12–T15（part4）。part2 中同因污染产生的 T05/T06/T08 记录已被正确记录替换。
  - T10 的“知识隔离”检查原先用 `U1-KNOWLEDGE-MARK` / `U2-KNOWLEDGE-MARK` 查询；两者共享 `KNOWLEDGE`/`MARK` 词元，u1 命中的其实是自己的 `U1-KNOW-TITLE`，造成“跨账号 1 条命中”的假象。补充 `T10KB` 用唯一 token `zzU1secret77` / `zzU2secret88` 复核：跨账号 0 命中、各自命中；人工核验 T10 原始命中均为各自账号文档。合并结果中 T10 该检查已替换为复核结论，原始分片 `v80-concurrency-result-part2.json` 保留原样。
  - T08 的一次失败分支遗留了未等待的脚本 open promise，200s 后超时导致 part2 进程异常退出（Node unhandled rejection），已给 `launchScriptOpen` 附加兜底 catch 与全局 `unhandledRejection` 记录；修复后在 part4 重跑。
- **清理**：测试会话（conc-a: conv-a1/a2/a3/conv-a-mix/conv-a-race/conv-a-race1/conv-a-race2/conv-a-same/conv-a-switch1/conv-a-switch2/conv-a-leak/conv-a-probe/conv-a-browserprobe；conc-u1: conv-u1-main/conv-u1-b/conv-shared；conc-u2: conv-u2-main/conv-u2-b/conv-u2-script/conv-shared）已全部 DELETE；账号级 fixtures（memory items、identity、goals、skills、connectors、library、notes）已清空；浏览器 session 与脚本沙盒已关闭；无遗留 pending 请求。
- **未修改产品代码**；新增文件仅为 `.lead-chrome-test/v80-concurrency-*.mjs` 与本报告。
- **复现**：`cd /home/aoi/bishe/dockerdemo && node .lead-chrome-test/v80-concurrency-test.mjs`（全量约 7–10 分钟；可用 `V80_ONLY=T06,T07` 跑子集；`V80_CLEANUP=1 V80_OUT=...` 仅清理）。

## 八、证据文件

- 合并结果（推荐查看）：[v80-concurrency-result.json](.lead-chrome-test/v80-concurrency-result.json)
- 原始分片：
  - [v80-concurrency-result-part1.json](.lead-chrome-test/v80-concurrency-result-part1.json)（T01–T05 首次运行，含 T05 误报原样）
  - [v80-concurrency-result-part3-t05.json](.lead-chrome-test/v80-concurrency-result-part3-t05.json)（T05 重跑通过，已并入）
  - [v80-concurrency-result-part2.json](.lead-chrome-test/v80-concurrency-result-part2.json)（T07/T09 通过、T10 原始记录、T05/T06/T08 污染记录原样）
  - [v80-concurrency-result-part4.json](.lead-chrome-test/v80-concurrency-result-part4.json)（T06/T08/T10KB/T11a/T11b/T12–T16 通过记录 + cleanup）
  - [v80-concurrency-result-part5-t17.json](.lead-chrome-test/v80-concurrency-result-part5-t17.json)（T17 跨会话穿透）
- 脚本：[v80-concurrency-test.mjs](.lead-chrome-test/v80-concurrency-test.mjs)（辅助探针：[v80-concurrency-probe.mjs](.lead-chrome-test/v80-concurrency-probe.mjs)、[v80-concurrency-browserprobe.mjs](.lead-chrome-test/v80-concurrency-browserprobe.mjs)）
- 日志：[v80-concurrency-run-part1.log](.lead-chrome-test/v80-concurrency-run-part1.log)、[v80-concurrency-run-part2.log](.lead-chrome-test/v80-concurrency-run-part2.log)、[v80-concurrency-run-part4.log](.lead-chrome-test/v80-concurrency-run-part4.log)

## 九、修复记录（v82，F-KNOWLEDGE-CROSS-CONV / T17 + F-MEMORY-SCOPE 文案）

- **T17 知识跨会话穿透（`mirror-gateway/knowledge/store.js`）**：
  - `KnowledgeStore._query()` 新增 `scope`（`'conversation' | 'user'`，默认 `'conversation'`）与 `conversationId` 过滤：会话作用域下，来源类型为 `library` 的条目必须满足 `source.conversationId === ctx.conversationId` 且 `ctx.conversationId` 非空；没有 `conversationId` 的旧条目/未标记条目直接排除。工作区文件（按会话路径扫描）保持原有行为不变。
  - `retrieve(ctx, q, { limit, scope })`（任务 prompt 注入、context/preview）默认 `scope:'conversation'`，因此新任务不会再注入其他会话自动存档的 Q&A；仍可显式传 `scope:'user'`。
  - `search(ctx, q, { limit, scope })` 默认 `scope:'conversation'`（供 agent MCP `knowledge_search` / `/internal/knowledge/search`）；媒体库 UI 的 `/api/mirror/knowledge/search` 需要传 `scope:'user'`（由 lead 在 `mirror-gateway/server.js` 的 `handleKnowledgeSearch` 中补上 `scope: 'user'`；`/internal/knowledge/search` 保持默认即可）。
  - `read(ctx, sourceId, ...)` 未改：媒体库 UI 以 `scope:'user'` 搜到的跨会话条目仍需按 `sourceId` 读取原文；默认检索不再暴露其他会话的来源，因此不构成 prompt 注入通道。
  - `library/store.js` 的 `add()` 已保证写入 `conversationId`（优先 item.conversationId，其次 ctx.conversationId），本次无需修改；任务完成自动存档（server.js `libraryStore.add(ctx, { ..., conversationId: ctx.conversationId })`）也已有该字段。
  - 同步更新离线测试 `tests/v48-knowledge-test.mjs`：原“`retrieve` 命中其他会话 library 条目”的断言改为“默认会话作用域排除、`scope:'user'` 命中”，与 T17 修复后的语义一致。
  - 新增离线测试 `tests/v82-knowledge-scope-test.mjs`（conv-a1 写入含 token 的 library 条目 → conv-a2/conv-a3 默认 retrieve/search 不命中、conv-a1 命中、`scope:'user'` 跨会话命中；未标记旧条目默认排除；工作区文件行为不变）。
- **F-MEMORY-SCOPE 文案（`web/js/i18n.js`，zh/en 同步）**：
  - `app.newConversationNote`：改为「新会话有独立的聊天记录与上下文，不会继承当前会话的聊天内容；同一账号的所有会话共享记忆、身份、目标与技能设置；主会话永远保留。」（en 对应更新）
  - `app.accountNote`：改为「同一账号的所有会话共享记忆、身份、目标与技能设置；聊天记录与各会话的上下文互不继承。切换账号后看到的是该账号自己的内容。」（en 对应更新）
  - `app.memoryNote`：改为「记忆属于当前账号，同一账号的所有会话共享，每次对话都会自动参考；聊天记录与各会话的上下文互不继承。」（en 对应更新）
  - 新增 `.lead-chrome-test/v82-concurrency-fix-test.mjs`（离线 i18n + app.js DOM 接线/文案检查，12 项）。
- **验证**：`node --check` 通过（knowledge/store.js、i18n.js、app.js、新增测试）；`node tests/v82-knowledge-scope-test.mjs` 4/4；`node tests/v48-knowledge-test.mjs` 13/13；`node .lead-chrome-test/v82-concurrency-fix-test.mjs` 12/12；`node tests/run-all.mjs` 22/22。未重启 8790。
- **仍待 lead（不在本代理可写范围）**：
  1. `mirror-gateway/server.js` `handleKnowledgeSearch`（`/api/mirror/knowledge/search`）调用改为 `knowledgeStore.search(ctx, q, { limit: body.limit, scope: 'user' })`；`/internal/knowledge/search` 保持默认 `scope:'conversation'`；`retrieve` 两处调用（任务执行与 context/preview）无需改动。
  2. `GET /api/mirror/sessions`（`server.js:8032-8033` 直接返回 `manager.listSessions()`）按请求的 tenant/user 过滤：需在创建浏览器 session 时记录 owner（tenantId/userId），列表只返回调用者自己的 session（F-SESSIONS-LIST）。
  3. 可选：`dsh-standalone/mcp-browser/server.js` 中 `knowledge_search` 工具描述仍写「跨会话」，可同步改为「仅当前会话」。
