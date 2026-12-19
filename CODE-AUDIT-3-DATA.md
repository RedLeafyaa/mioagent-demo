# CODE-AUDIT-3-DATA — dockerdemo 数据层只读审计

- 审计日期：2026-12-19
- 工作区：`/home/aoi/bishe/dockerdemo/`
- 审计范围：`mirror-gateway/*/store.js`（memory、skills、library、uploads、scheduler、share、goals、usage、identity、inbox、artifacts、task-control、plan、compaction、receipt、feedback、notes、knowledge、grader、connectors、accounts、approval-scopes、sandbox）、`mirror-gateway/agent-core/agent-runner.js` 的工作区路径、`knowledge/uploads/artifacts` 的隔离与路径安全。
- 约束执行：只读审计；未改任何产品代码；未重启网关；未写入真实 `.data` 或 `.agent-workspaces`。仅以只读方式查看了 `.data` 的键名与文件权限，并用纯函数做路径验证。
- 主要证据为静态代码行号；额外在报告末尾给出可复现的只读验证命令。

## 一行总结

**JSON store 大体按 `tenant\0user(+conv)` 隔离且使用 tmp+rename，但工作区链路（agent-runner/uploads/artifacts）完全缺少 tenant 且允许 `.`/`..` 穿越，knowledge 的 legacy 扫描又把它变成跨租户读；另有会话删除不清理、share 全局淘汰、connector 异步丢写/密钥权限、损坏即清空与多进程丢写等持久化风险。**

## 分级统计

| 级别 | 数量 | 主题 |
|---|---:|---|
| P0 | 2 | 工作区路径穿越；工作区无 tenant 维度 |
| P1 | 6 | knowledge legacy 泄漏；会话删除不清理；share 全局淘汰/永久公开；connector 异步 RMW；静态文件权限/密钥；uploads symlink 写越界 |
| P2 | 9 | 损坏静默清空；多进程丢写；`MIRROR_DATA_DIR` 覆盖缺口；过期 once 排程；绝对路径泄露；knowledge 缓存无界；accounts 无级联删除；grader 无 tenant/工作区累积；契约与上限不一致 |

---

## P0

### P0-1 工作区路径穿越：`..` / `.` 可逃出用户目录，甚至读到项目根

- **现象**：请求身份规范化允许 `userId`/`conversationId` 为 `.` 或 `..`；`stableWorkspace()` 用 `path.join(WORKSPACE_ROOT, userId, conversationId)` 直接拼路径；`safeSegment()` 只过滤非法字符，不拒绝 `.`/`..`。artifacts 列表接口还把 URL 查询参数 `conversationId` 原样写入 ctx，绕过 `normalizeConversationId()`。
- **证据**：
  - `mirror-gateway/tenant/user-context.js:14`（`ID_RE` 允许点号，`..` 合法）、`:39-46`（normalizeUserId）、`:58-64`（normalizeConversationId 允许 `.`/`..`）。
  - `mirror-gateway/agent-core/agent-runner.js:155-159`（safeSegment 只做字符替换和截断）、`:190-192`（stableWorkspace 无边界校验）、`:300`（DSH cwd 直接使用该目录）。
  - `mirror-gateway/artifacts/store.js:65-72`（workspaceOf 只取 user/conversation）、`:82-117`（collectFiles 从该目录递归）、`:200-216`（只校验 relPath 不校验 workspace 本身是否在根内）。
  - `mirror-gateway/uploads/store.js:76-88`（workspace 同样只由 user/conversation 推导，然后写入 `uploads/`）。
  - `mirror-gateway/server.js:3468-3472`（GET `/api/mirror/artifacts` 用原始查询参数覆盖 ctx.conversationId）；`:3475-3478`（download 读取）；`:3691-3694`（upload 使用请求 ctx）。
  - 只读验证：`stableWorkspace('alice','..')` 返回 `/home/aoi/bishe/dockerdemo/.agent-workspaces`；`stableWorkspace('..','.')` 返回 `/home/aoi/bishe/dockerdemo`；`extractUserContext` 接受 `X-Conversation-Id: ..`。
- **影响（攻击面）**：
  - `X-Conversation-Id: ..` 或 `GET /api/mirror/artifacts?conversationId=..` → artifacts 列表遍历整个 `.agent-workspaces`，看到所有用户/租户的会话文件；配合 download 可跨用户、跨租户读取。
  - `X-User-Id: ..` + `X-Conversation-Id: .` → artifacts workspace 变成项目根 `/home/aoi/bishe/dockerdemo`；artifacts download 可路径读取项目内任意非绝对路径文件，包括 `mirror-gateway/.data/*.json`（账号哈希、grader 提示/答案、receipts）、`dsh-standalone/config/model.env` 等敏感配置（artifacts.read 不排除隐藏/敏感文件）。
  - uploads 写入路径同样可被 `..` 带到 workspace 根/项目根下的 `uploads/`；DSH `runAgentTask` 的 cwd 也会落到 `.agent-workspaces` 或项目根，agent 的 workspace-write 权限随之扩大。
- **修复建议**：
  - 在 `normalizeUserId`/`normalizeConversationId` 和共享的 `safeSegment` 中明确拒绝 `.`/`..`（及空段），而不仅是替换非法字符。
  - `stableWorkspace` 增加租户参数并做 `path.resolve` 后的根内断言；创建目录前用 `realpath` 验证。
  - artifacts 列表禁止用未规范化 query 覆盖 ctx.conversationId；所有路径入口统一经同一规范化器。
  - artifacts 列表/读取的敏感文件过滤（至少默认拒绝 `.data`、`.env`、`model.env` 等项目级路径）作为纵深防御。
- **验证方法**：
  - 单元测试：`stableWorkspace('..','.')`、`stableWorkspace('alice','..')` 必须落到预期根内或被拒绝；`normalizeConversationId('..')` 应报 400。
  - 集成测试（隔离测试目录/临时 workspace）：A 用户写入 artifact/upload，B 用户用 `conversationId=..` 列表和 download，必须返回 0/404。
  - 用 `X-User-Id: ..`、`X-Conversation-Id: .` 请求 `/api/mirror/artifacts/download?path=mirror-gateway/.data/accounts.json`，预期 4xx/404。

### P0-2 工作区没有 tenant 维度；knowledge 却按 tenant 建目录，形成跨租户共享

- **现象**：`stableWorkspace(userId, conversationId)` 的目录是 `.agent-workspaces/<user>/<conversation>`。server 调用 agent-core 时传了 `tenantId`，但 agent-runner 的解构和函数体完全没使用 tenantId；uploads、artifacts 也直接只传 userId/conversation。knowledge 则明确按 `.agent-workspaces/<tenant>/<user>/<conversation>` 扫描，并允许 default tenant 额外扫描 legacy 的 `.agent-workspaces/<user>`。
- **证据**：
  - `mirror-gateway/agent-core/agent-runner.js:190-192`（签名无 tenant）、`:261-274`（runAgentTask 解构无 tenantId）、`:300`（workspace 只由 user/conv 决定）、`:330`（DSH session namespace 为 `muse-<user>-<conv>`，也无 tenant）。
  - `mirror-gateway/server.js:2139-2144`（server 向 runner 传了 `tenantId: ctx.tenantId`，但被 runner 静默丢弃）；`:2178-2182`（只把 `MUSE_TENANT_ID` 传进子进程 env，不改变 cwd/session 路径）。
  - `mirror-gateway/uploads/store.js:78`、`mirror-gateway/artifacts/store.js:65-72`（均只取 user/conv）。
  - `mirror-gateway/knowledge/store.js:39-43`（workspace root 默认由 stableWorkspace('default','default') 推导）、`:390-416`（tenant-scoped root 与 legacy root）。
  - 现实触发路径（客户端）：`web/js/state/identity.js:100-106`（tenant 与 conversation 独立持久化）、`web/js/state/conversations.js:138-145`（本地 workspace 只按 userId 存），切换到另一个 tenant 时同一 userId 会复用同一个 conversationId；多租户 demo 下这直接落到同一 `.agent-workspaces/<user>/<conv>`。
- **影响**：
  - 两个 tenant 的同一 userId + 同一 conversationId 共享 artifacts、uploads、完整 DSH 工作目录和会话记忆命名空间；租户隔离只剩 JSON store 层，文件/agent 层失效。
  - knowledge 的 tenant 目录不是 agent-runner 实际写入的位置：非 default tenant 的 knowledge 扫描通常为空（只索引 library），而 default tenant 的 legacy 扫描会读到所有 tenant 写入的 `.agent-workspaces/<user>` 文件。
  - 与 P0-1 叠加时影响放大为跨用户/任意路径文件读取。
- **修复建议**：
  - `stableWorkspace(tenantId, userId, conversationId)` 全链路修改；uploads、artifacts、agent-runner、knowledge、grader 同步调用；DSH namespace 加入 tenant。
  - 对旧 `.agent-workspaces/<user>` 做一次性迁移/标记，不要长期作为 default tenant 的实时 fallback。
  - server 的 `runAgentTask` 增加 tenant 参数（而非仅 env），并在 runner 内作为 workspace 的第一段。
- **验证方法**：
  - 同一 userId/conversationId 在两个 tenant 下：A 上传文件，B 的 artifacts 列表、uploads 路径、knowledge 检索都不应看到；DSH 假进程记录的 cwd 应分别为 `.agent-workspaces/<tenantA>/<user>/<conv>` 与 `<tenantB>/...`。
  - knowledge 单测覆盖 tenant-a 与 tenant-b 的同一 userId 同名 conversation，跨租户检索必须无命中。

---

## P1

### P1-1 knowledge 的 legacy 扫描在多租户下扩展成跨租户读取，且非 default tenant 的文件检索实际失效

- **现象**：knowledge 注释承诺 legacy 文件“NEVER visible to any other tenant”，但 `_rootsFor()` 对 default tenant 额外加入 `.agent-workspaces/<user>`；而所有 tenant 的写入方（agent-runner/uploads/artifacts）都把文件写在这个 user-only 目录。结果默认租户能索引到其他租户文件；其他租户自己的文件又不在其 `<tenant>/<user>` 下，检索不到文件。
- **证据**：`mirror-gateway/knowledge/store.js:9-13`（隔离承诺）、`:39-43`（默认 root）、`:379-380`（legacyTenant 默认 `default`）、`:409-416`（default tenant 加 legacy root）、`:495-513`（root 仅在 workspacesRoot 内就继续，legacy root 本身就在根内）、`:650`/`:986-1006`（文件读取的 root 校验同样包含 legacy root）。写入方见 `agent-core/agent-runner.js:190-192`、`uploads/store.js:78`、`artifacts/store.js:71`。
- **影响**：默认 tenant 用户可通过 knowledge 检索/读取其他租户同一 userId 的会话文件（含 uploads 文本）；非 default tenant 的 workspace 文件知识检索缺失，形成“隔离看起来有、实际一半失效”的状态。另外 `knowledgeStore.stats()` 会返回包含 legacy 混合数据的统计。
- **修复建议**：在 P0-2 的租户化 workspace 完成后，移除或限定 legacy 扫描（例如只允许一次性迁移目录/启动时迁移）；测试必须覆盖跨 tenant 同名用户、同 conversation 及 default tenant 的 legacy 场景。
- **验证方法**：在 `tenant-a` 与 `tenant-b` 写同名 user 的文件后，以 default tenant 身份检索 `tenant-b` 文件内容应为空；以非 default tenant 检索自己的 workspace 文件应命中。可直接在 `tests/v48-knowledge-test.mjs` 增加 tenant-b 用例。

### P1-2 会话删除没有服务端清理；per-conversation store 与文件无限累积

- **现象**：Web 端“删除会话”只操作 localStorage，服务端没有删除会话的 API；`task-control`、`plan`、`compaction` 以会话为 key，但没有会话级删除入口；`compactionStore.clear()` 实现存在却从未被 server 调用；uploads/artifacts 文件、receipts、grader、feedback、notes 也不随会话删除清理。
- **证据**：
  - `web/js/app.js:1457-1490`（删除只改 workspace/state localStorage）。
  - `mirror-gateway/server.js:5105-5118`（sessions 路由是浏览器 session，不是会话记录）、`:843-856`（session delete 销毁浏览器 session）；路由表 `:5340-5404` 无 conversation delete。
  - `mirror-gateway/compaction/store.js:122-130`（clear 存在但无调用者）；`task-control/store.js:262-281` 只有 list/get/pending，没有 remove/clear；`plan/store.js:84-189` 只有单条 remove；`receipt/store.js:376-386` 只有单条 remove。
  - 上限：`task-control/store.js:21`（每会话 200）、`plan/store.js:15`（每会话 100）、`compaction/store.js:22`（每会话 100）均按会话计，而会话数量本身不受限；`receipt/store.js:15-17`（每 user 100，不按会话清理）；`uploads/store.js:9` 只有单文件 8MB 上限、无数量/时间上限。
- **影响**：用户删除会话后，服务端仍保留 prompt、问题/回答、计划、压缩摘要、receipts、grader 的 prompt/finalText、feedback 的 excerpt/comment、uploads/artifacts 文件；数据保留与用户预期不符。长期运行/大量会话时 `.data/task-control.json`、`plans.json`、`compaction.json` 会随会话数无界增长；uploads/artifacts 目录同样无界。
- **修复建议**：
  - 提供 `DELETE /api/mirror/conversations/:id`（或在任务/会话生命周期钩子）进行级联清理：task-control/plan/compaction 按 `tenant\0user\0conv` 删除；receipts/grader/feedback 按 conversationId 删除；workspace/uploads/artifacts 按安全路径删除（先 realpath 校验）；同时通知 knowledge.invalidate。
  - 至少增加全局/每租户 GC 周期与条目上限；`compactionStore.clear()` 接入清理流程。
- **验证方法**：在临时 `MIRROR_DATA_DIR` 创建带 task-control/plan/compaction/receipt/upload 的会话，删除后检查对应 JSON key、workspace 目录和 knowledge 缓存均消失。

### P1-3 share 存储是全局 500 条淘汰，公开页永久且可跨租户破坏

- **现象**：share 记录写了 tenantId/userId，但 `get(id)` 全局按 id 读（公开页按设计无租户校验，可接受）；`create()` 的 500 条限制是全局的，任何租户 500 次创建都会删除其他租户的分享。share 没有过期、撤销或失效；单条最多 200 条消息 × 8000 字符，而 server 单请求上限 2MB，可造成很大的 `shares.json`。
- **证据**：`mirror-gateway/share/store.js:12-13`（200/8000）、`:35-68`（create；`:58-65` 全局 500 淘汰）、`:70-74`（get 仅按 id）、`mirror-gateway/server.js:106`（SHARE_BODY_LIMIT 2MB）、`:3761-3793`（公开页渲染）、`:3796-3812`（无 auth 的 public page）。
- **影响**：跨租户删除可用性（其他租户公开链接被淘汰）、公开数据永久留存且无法撤回；大内容可让 shares.json 反复读写/解析变慢，形成轻量存储 DoS。公开页本身只渲染节点 title/messages，均 `escapeHtml`，没有渲染 tenant/user 或 grader 原始输出（见专项结论），因此这不是直接的公开页跨租户读取漏洞。
- **修复建议**：按 `tenant\0user` 或租户维度分别限制；加 TTL/撤销 API（或接受“公开不可撤回”的明确契约）；限制单 share 消息数与 total bytes；`get` 如需公开，考虑不可猜测 token + 过期。共享文件默认 0600。
- **验证方法**：租户 A 创建 500 个 share 后，租户 B 之前创建的 share 仍应可访问（按当前设计会 404）；若实现 per-owner cap，B 的 share 应保留。

### P1-4 connectors `buildPatchFor()` 在 await 期间持有旧 store，会覆盖并发写（单进程丢更新）

- **现象**：`buildPatchFor` 先 `readStore()`，在循环里 `await effectiveHeaders()`；OAuth 刷新可能跨网络等待。等待期间另一个 `add()`/`remove()` 可能已写盘；随后 `buildPatchFor` 用旧内存对象 `writeStore(store)`，覆盖掉新增/删除。该方法是 async，因此单进程内也能与其它请求交错。
- **证据**：`mirror-gateway/connectors/store.js:253-289`（254 读、265 `await effectiveHeaders`、289 写）；`:224-245` 的 `effectiveHeaders` 会 `await fetchClientCredentialsToken` 并修改记录；`:141-211` 的 `add` 和 `:213-222` 的 `remove` 是其它写入口。
- **影响**：OAuth token 刷新/并发使用连接器时，用户的连接器增删可能被静默回退；最坏情况是 OAuth 刷新写入旧列表，导致连接器配置/密钥丢失，只能重新配置。
- **修复建议**：不要在 await 前读取后持有整份 store；在写回前重新读取（`add`/`set` 的模式），或为 store 增加串行 mutex/队列；把 OAuth 刷新结果以“只更新指定 connector”方式重新读取后写入。
- **验证方法**：在测试中注入延迟的 `effectiveHeaders`/数据库 fetch，同时调用 `buildPatchFor(ctx)` 和 `add(ctx, ...)`；断言新连接器仍在 store 中。并发两个 `buildPatchFor` 也应不丢 token 更新。

### P1-5 静态文件默认权限过宽：connector 密钥与用户内容可能是 0644

- **现象**：部分写入口没有指定 `mode`，跟随进程 umask（当前环境 022）生成 0644；其中 connectors 存有 bearer token、OAuth client secret 与自定义 header，connector patch YAML 还会包含解析后的 `Authorization` header。实际 `.data` 中 `inbox.json`、`library.json`、`receipts.json`、`task-control.json`、`usage.json` 已观察到 0644（含 prompt/答案/文本）。另外 connectors 的 patch 文件是直接写入、非原子、同样没有 mode。
- **证据**：
  - `mirror-gateway/connectors/store.js:45-50`（writeStore 无 mode）、`:161-185`（token/secret 落库）、`:293-295`（patch 文件直接 writeFileSync，无 mode）。
  - 无 mode 的同类写入口：`inbox/store.js:32-37`、`library/store.js:47-52`、`receipt/store.js:71-76`、`scheduler/store.js:28-33`、`share/store.js:23-28`、`plan/store.js:33-42`、`task-control/store.js:54-62`、`usage/store.js:135-140`。
  - 对照：`accounts/store.js:63-68`、`memory/store.js:34-39`、`skills/store.js:40-45` 等使用 `mode: 0o600`。
  - 只读观察：`.data/{inbox,library,receipts,task-control,usage}.json` 权限为 `-rw-r--r--`。
- **影响**：同机其他用户、备份/镜像、误挂载的卷可读取密码哈希、API 配置、用户会话文本/上传内容；connector patch 中的 Bearer/OAuth token 可直接被复用。
- **修复建议**：统一 `fs.writeFileSync(..., { mode: 0o600 })`，并在启动/首次写入时对现有文件 `chmod 0600`；`.data` 目录 0700；connector patch 也改为 0600 + tmp+rename。对 connector 密钥考虑额外加密或单独的 0700 子目录。
- **验证方法**：`stat -c '%a %n' mirror-gateway/.data/* mirror-gateway/.data/connector-patches/*`；在测试环境创建 connector 后确认两个文件均 0600；运行 `umask 022` 下仍应是 600。

### P1-6 uploads 的 `uploads/` 目录不校验符号链接/realpath，网关写入可被重定向到 workspace 外

- **现象**：`UploadStore.save` 用 `fs.mkdirSync(dir, { recursive: true })` 后直接 `fs.writeFileSync(filePath, ...)`；没有 `lstat`/`realpath` 检查 `dir` 是否符号链接。agent 在 workspace 内删除/替换 `uploads` 为指向外部的 symlink 后，网关进程（不在 DSH 沙箱内）会跟随链接，把用户上传文件写到 workspace 外。artifacts 和 knowledge 已有 realpath 防护，而 uploads 没有。上传文件写入也不是 tmp+rename。
- **证据**：`mirror-gateway/uploads/store.js:76-93`（mkdir + writeFileSync，无 realpath/lstat）；对照 `mirror-gateway/artifacts/store.js:211-240`（realpath + startsWith 校验）、`mirror-gateway/knowledge/store.js:643-653`（lstat + realpath + isInside）。
- **影响**：agent 可通过在 workspace 内创建 symlink 绕过 DSH workspace 权限，借网关写入任意可写目录（覆盖/投放文件）；非原子写也可能留下半文件。
- **修复建议**：对 `workspace` 与 `uploads` 目录做 realpath 校验，拒绝符号链接目录；写文件使用 tmp+rename，并校验最终目标仍在 workspace real root 内；在 workspace 被 agent 修改后重新检查。
- **验证方法**：在临时 workspace 把 `uploads` 替换为指向测试外目录的 symlink，调用 `UploadStore.save`，应返回失败/拒绝写入；目标外目录不得出现文件。现有 artifacts/knowledge 测试已覆盖同类 symlink 防护，可复用其断言。

---

## P2

### P2-1 JSON 损坏时静默清空，没有备份/恢复/迁移机制

- **现象**：所有 JSON store 的 readStore 在 JSON.parse 失败时都直接返回空结构；下次写入把原损坏文件覆盖。tmp+rename 防止半写，但无法恢复被外部误改、截断或磁盘损坏的旧文件。崩溃残留的 `.tmp` 无启动清理。
- **证据**：代表性读入口 `memory/store.js:23-32`、`share/store.js:15-21`、`accounts/store.js:45-61`、`connectors/store.js:34-43`、`knowledge` 无持久化（不适用）；写入均为 tmp+rename（如 `memory/store.js:34-39`、`receipt/store.js:71-76`），但无 rename 前 fsync/备份。
- **影响**：一个格式错误或突然掉电会造成整份账号/记忆/交易数据静默丢失；用户无告警。
- **修复建议**：读取失败时把损坏文件重命名为 `.corrupt-<timestamp>` 并告警；保留上一个已知良好副本；启动时清理旧 `.tmp`；对关键文件做 fsync（或使用 SQLite）。在 store 层统一封装。
- **验证方法**：在临时目录写入半截 JSON，调用任一 store 的 get/list，应能观察到告警并保留损坏文件；修复后再次读写不丢其他数据。

### P2-2 多进程/多实例共享 `MIRROR_DATA_DIR` 必然丢更新（单进程也需锁）

- **现象**：所有 JSON store 都是“读整个文件 → 修改 → tmp+rename”，无跨进程文件锁或 CAS。README 已把这点列为未修的 P2-16。connectors 的 async RMW（P1-4）是单进程例外。
- **证据**：`mirror-gateway/plan/store.js:33-42` 注释明确承认；`mirror-gateway/task-control/store.js:54-62` 同样承认；`README.md:456` 说明多实例会互相覆盖。全部 store 的 readStore/writeStore 均无锁（如 `memory/store.js:23-39`、`share/store.js:15-28`）。
- **影响**：横向扩容、脚本与网关共享数据目录、容器多副本时会随机丢失新增/更新；目前只在单进程部署下安全。
- **修复建议**：若需要多实例，改为 SQLite/级联数据库，或加文件锁/单写者进程；至少在数据目录放 `.lock` 并让多实例启动即拒绝。单进程下也建议串行化 connectors 等异步 RMW。
- **验证方法**：两个 Node 进程并发循环执行 `memoryStore.addItem`/`inbox.add`，统计最终条数应等于成功数（当前会少于成功数）。

### P2-3 `MIRROR_DATA_DIR` 并非所有 store/文件都支持，workspace 与 connector 有单独根

- **现象**：JSON store 基本读 `MIRROR_DATA_DIR`；`ConnectorStore` 改用 `MIRROR_CONNECTOR_DIR`（未设置才落 `.data`）；uploads/artifacts/agent-runner 使用硬编码 `PROJECT_ROOT/.agent-workspaces`；knowledge 默认 root 也来自该硬编码；DSH_HOME/DSH_BIN 同样硬编码。因此只设置 `MIRROR_DATA_DIR` 时，会话文件、上传、交付物、grader 工作区和 connector 数据不在该目录下。
- **证据**：`mirror-gateway/connectors/store.js:15-17`（MIRROR_CONNECTOR_DIR）；`mirror-gateway/agent-core/agent-runner.js:28-36`（PROJECT_ROOT/WORKSPACES_ROOT/DSH_HOME 硬编码）；`mirror-gateway/knowledge/store.js:43`；`uploads/store.js:76-82`、`artifacts/store.js:65-72`；`notes/store.js:174-181` 支持 `dataDir`/MIRROR_DATA_DIR，可作为参考。
- **影响**：测试虽设置临时 `MIRROR_DATA_DIR`，仍可能读写真实 `.agent-workspaces`；容器化/备份/清理只迁移 `.data` 会漏掉用户文件与 connector 密钥；移动仓库路径会破坏现有数据。
- **修复建议**：统一 `MIRROR_DATA_DIR` 与 `MIRROR_WORKSPACES_DIR`（或让 connector 未设置时回退 `MIRROR_DATA_DIR`），启动时打印最终根目录；测试用临时目录覆盖全部根（至少 workspace）。
- **验证方法**：设置 `MIRROR_DATA_DIR=/tmp/x MIRROR_CONNECTOR_DIR=/tmp/y` 后跑一份最小集成测试，检查所有写入只出现在这两个目录；再单独只设 MIRROR_DATA_DIR 检查 connector 是否仍写到 `.data`。

### P2-4 过期的 once 排程不删除，长期占用 50 条配额

- **现象**：`markRun()` 对 once 类型只设置 `enabled=false`，不删除记录；`add()` 的 `MAX_ITEMS=50` 按所有记录计数，过期/已执行的 once 仍占配额。没有 TTL/GC。
- **证据**：`mirror-gateway/scheduler/store.js:16`（MAX_ITEMS 50）、`:128-140`（add 满 50 拒绝）、`:208-224`（once 只禁用，不删除）。
- **影响**：用户用完 50 个一次性排程后无法新建，必须手动逐条删除；`scheduled.json` 也保留历史 prompt。
- **修复建议**：执行完成的 once 记录可立即删除或按创建时间 TTL 清理；配额只统计 enabled 项或单独设历史上限。
- **验证方法**：创建 50 个已触发的 once 排程，再创建第 51 个；当前应返回 TOO_MANY_SCHEDULED（期望自动回收后成功）。

### P2-5 artifacts/uploads API 泄露主机绝对路径

- **现象**：artifacts 列表返回 `path: absolute`；上传成功响应返回 `path`（绝对）与 `relPath`。客户端只需相对路径即可下载，绝对路径没有业务必要。
- **证据**：`mirror-gateway/artifacts/store.js:132-140`（含 `path: absolute`）；`mirror-gateway/uploads/store.js:95-107`（返回 `path`、`relPath`）；`mirror-gateway/server.js:3472`/`:3703` 原样下发。
- **影响**：暴露宿主机目录结构（`/home/aoi/bishe/dockerdemo/.agent-workspaces/...`），为 P0-1 的路径猜测提供便利；日志/前端状态也会保存绝对路径。
- **修复建议**：API 只返回 `relPath`/id，不返回 `path`；服务端内部保留绝对路径即可。
- **验证方法**：检查 `GET /api/mirror/artifacts` 与 upload 响应，不应出现 `/home/` 或盘符路径。

### P2-6 knowledge 缓存按会话无上界，TTL 只有访问时才检查

- **现象**：`KnowledgeStore.cache` 是 `Map`，每个 `tenant\0user\0conversation` 一份索引；TTL 只在 `_ensureIndex` 被访问时判断，不会主动清扫；`invalidate(ctx)` 只清当前 owner 前缀；`invalidate()` 全清才清全部。大量历史会话访问后，缓存会长期保留每份索引的文本 chunk。
- **证据**：`mirror-gateway/knowledge/store.js:382-387`（cache/building/generations）、`:424-452`（TTL 仅访问检查）、`:1051-1075`（invalidate 范围）。
- **影响**：长时间运行的网关内存随历史会话数增长；虽然有 maxFiles/maxChunks 等单次构建上限，但 Map 条目数没有上限。
- **修复建议**：加 LRU/最大条目数与总字符预算；定期清扫过期 entries；TTL 到期主动删除；`invalidate` 后清理对应缓存。
- **验证方法**：构造多个 conversation 索引并访问，之后不再访问，检查 `cache.size`（需暴露/测试）应受 LRU 上限约束；触发 invalidate 后相关 key 数量归零。

### P2-7 accounts 只有删除密码，没有账号删除/级联清理

- **现象**：`AccountStore.remove(ctx)` 只删除 accounts.json 里的记录（复位为免密 demo），没有删除 memory/skills/library/uploads/usage/grader 等用户数据；server 也没有 `DELETE /api/auth/account` 路由。`remove()` 本身在 server 中无调用。
- **证据**：`mirror-gateway/accounts/store.js:171-179`；`mirror-gateway/server.js:1247-1320`（auth 只有 register/login/logout/me 处理；`accountStore.remove` 无调用）；各 per-user store 均有用户键但无按用户删除全量接口（如 `memory/store.js` 无 reset；`usage/store.js:301-308` 有 reset 但不级联）。
- **影响**：用户注销/删除账号时无法清除其数据；若未来接入删除入口而不补级联，会留下密码以外的大批隐私数据和文件。
- **修复建议**：如产品需要账号删除，增加服务端路由，按 `tenant\0user` 清理所有 JSON store 的键与对应 workspace/uploads/artifacts/DSH session；保留审计日志（脱敏）。同时补 `AccountStore.remove` 的调用/测试。
- **验证方法**：删账号后遍历 `.data` 各文件 users/accounts 键、workspace 目录，确认该 owner 无残留。

### P2-8 grader 的运行身份与工作区没有 tenant，且每次验收留下永久 workspace

- **现象**：grader 的默认模型调用固定使用 `userId = 'grader'`，`conversationId = 'grader-<taskId>'`，不传 tenant；workspace 落到 `.agent-workspaces/grader/grader-<taskId>`。虽然 `gradeTask` 的自动/按需流程各自有 tenant 的 grader 记录，但工作区和 DSH 会话目录不按 tenant 区分；每个验收任务一个目录，未清理。按需 `/api/mirror/grader/run` 还允许客户端提供任意 taskId（taskId 不做正则/长度/归属校验）并在响应中返回包含 `rawOutput` 的 grade。
- **证据**：`mirror-gateway/grader/run-grader.js:337-352`（默认 userId 'grader'，conversationId grader-taskId）；`:403-464`（`rawOutput` 返回）；`mirror-gateway/server.js:5049-5082`（taskId 从 body 取，直接跑 gradeTask 并返回 `grade`）；`mirror-gateway/agent-core/agent-runner.js:190-192`（workspace 无 tenant）；`grader/store.js:27`（仅 200 条记录，无 workspace GC）。
- **影响**：不同 tenant 的 grader 工作区/DSH 会话目录绕开租户隔离（若 taskId 碰撞可共享目录）；`.agent-workspaces/grader/` 随任务数无界增长；按需接口把原始 grader 文本回传给调用方，需确保它没有进入公开分享（见专项结论）。
- **修复建议**：grader workspace 使用 tenant 化的目录；taskId 校验格式/长度/归属（或由网关生成内部 id）；为 grader 目录加 TTL/GC；评估是否还需要把 `rawOutput` 返回给客户端。 
- **验证方法**：两个 tenant 以同一 taskId 调 gradeTask，检查 workspace 路径不同；统计 `.agent-workspaces/grader` 目录数量随任务增长并验证清理策略。

### P2-9 契约/上限的小不一致

- **现象与证据**：
  - `libraryStore.list(ctx)` 不截断 `MAX_ITEMS`（`mirror-gateway/library/store.js:93-100`），而 `add()` 会截断到 200（`:141-148`）；外部写入/旧数据可使 list 超过上限。 
  - `handleFeedbackSubmit` 直接从 body/header 取 `conversationId` 而不走 `normalizeConversationId`（`server.js:5006-5021`），与其它路由的规范化路径不一致；目前只作为 field 存储，不参与路径，但后续若用其清理/索引会不一致。
  - `share/store.js:2` 注释“Stored per tenant+user”与实际全局 500 cap（`:58-65`）不符（详见 P1-3）。
  - `receipt` 的键是 `tenant\0user`（`receipt/store.js:78-82`），但 `list` 支持按 `conversationId` 过滤（`server.js:4971-4984`）；删除会话不会清理属于该会话的 receipt（P1-2）。
  - `graderStore.list` 默认 50、`feedbackStore.list` 默认 50，但 `receiptStore.list` 默认返回全部（`receipt/store.js:346-363`）；客户端/文档如依赖“默认 50”会产生契约差异。
  - `scheduler/store.js:35-37`、`connectors/store.js:52-54` 等 ownerKey 直接访问 `ctx.tenantId`（无可选链），模块级直接调用缺 ctx 时会抛错；server 路由目前都传了 ctx，属低级健壮性。
- **影响**：上限与默认值不一致会导致 UI/测试预期差异；反馈、receipt 清理路径可能漏项；旧数据可能超过说明上限。
- **修复建议**：统一 list/默认 limit 契约并在 API 文档标注；所有 conversationId 入口统一走 normalize；对 scheduler/connectors ownerKey 做 `ctx?.` 兼容；补契约测试。
- **验证方法**：向 library 当前 user 注入 >200 条历史记录，检查 list 是否应截断；反馈接口发含 `../` 的 conversationId，确认是否按预期被拒或规范化；比对各 list 接口默认条数。

---

## 专项结论（对应任务问题）

### 1) share 公开页是否泄露不该泄露的内容

- `shareStore.create()` 只保留 `role`（user/agent）与裁剪后的 `text`，不接收 tool/step/内部 id；记录中虽写入 `tenantId`/`userId`，但公开页 `renderSharePage()` 只输出 title、createdAt、messages，且全部 `escapeHtml`（`share/store.js:36-55`、`server.js:3761-3793`）。因此公开页本身**不会**自动泄露 tenant/user id、grader 原始输出、工具轨迹或宿主路径。
- 但 share 是**客户端提交什么就公开什么**：`handleShareCreate` 直接使用 body.messages（`server.js:3742-3745`），不校验消息是否来自调用者当前会话，也没有撤销/过期/内容分级（见 P1-3）。这是产品约束/生命周期问题，不是服务端自动拼装泄露。

### 2) grader 原始输出是否可能进 share

- 不可能通过当前自动链路进入：
  - grader 的 `rawOutput` 虽然存在于 `gradeTask()` 返回值（`grader/run-grader.js:451-464`），但 `GraderStore` 的字段白名单不包含 `rawOutput`（`grader/store.js:209-253`），落库/WS `agent.grade` 事件只发存储后的 sanitized 字段（`server.js:357-379`）。
  - Web 只把 `agent.grade` 存到独立的 `state.grades`（`web/js/app.js:2192-2197`），share 只取 `state.messages`（`web/js/app.js:4510-4519`）。
- 例外：按需 `POST /api/mirror/grader/run` 的响应会返回完整 `grade` 对象，其中含 `rawOutput`（`server.js:5082`）；它只给发起调用的客户端。若客户端把该文本手动放进 share 请求，那是用户自身发布行为，不属于服务端自动泄密。建议仍评估是否应移除该返回字段或做脱敏。

### 3) knowledge sourceId 能否伪造/路径注入

- sourceId 必须匹配 `^(lib|upl|art)_[0-9a-f]{16}$`，且必须已存在于**当前 ctx 的索引 sources** 中；文件读取还会 realpath 包含性校验、lstat 拒绝 symlink（`knowledge/store.js:88`、`:959-968`、`:986-1006`）。客户端不能直接传路径或伪造 sourceId 读任意文件。
- 但索引本身在 default tenant/legacy 场景会被 P1-1 污染，因此“命中范围”可能超出当前租户；这是 P0-2/P1-1 的问题，不是 sourceId 格式绕过。

### 4) 原子写覆盖

- 19 个 JSON store 的写入均使用 tmp + rename（例如 `accounts/store.js:63-68`、`memory/store.js:34-39`、`share/store.js:23-28`、`notes/store.js:195-205`）。
- 例外/不足：`uploads/store.js:89-91` 的附件文件直接 writeFileSync；`connectors/store.js:293-295` 的 patch 文件直接 writeFileSync；两者不是 tmp+rename，崩溃时可能留半文件。部分 store 的 tmp 名仅含 pid，没有随机后缀（如 `share/store.js:25`、`scheduler/store.js:30`、`inbox/store.js:34`），单进程内同步写安全，多进程/容器共享时更脆弱。

### 5) 上限/GC 一览

| 数据 | 代码上限 | GC/删除 |
|---|---|---|
| memory | 50 条 | 用户手动删；无过期 |
| skills | 30 条 | 手动删 |
| library | 200 条 | 手动删 |
| uploads | 单文件 8MB；数量无上限 | 无清理 |
| artifacts | 单次列表 100 条；文件数量无上限 | 无清理 |
| scheduler | 50 条 | 过期 once 不清理（P2-4） |
| share | 全局 500；200 条消息 × 8000 字符 | 无 TTL/撤销；全局淘汰（P1-3） |
| goals | 20 条 | 手动删 |
| usage | 每 user 400 天桶 | 自动 prune 天数 |
| identity | 1 条/owner | reset/手动 |
| inbox | 200 条/owner | 手动删/已读；无按会话清理 |
| task-control | 200 条/会话 | 无会话清理；会话数无界（P1-2） |
| plan | 100 条/会话 | 无会话清理；会话数无界（P1-2） |
| compaction | 100 条/会话 | clear 未接线；会话数无界（P1-2） |
| receipt | 100 条/owner | 单条删；无按会话清理 |
| feedback | 500 条/owner | 单条删 |
| notes | 200 条/user、20 条/host | 手动删 |
| knowledge | 单次构建 500 文件/400 chunks/2MB 文本；TTL 5min | 缓存条目数无界（P2-6） |
| grader | 200 条/owner | 无 workspace GC（P2-8） |
| connectors | 12 条/owner | 手动删；patch 文件无 GC |
| accounts | 1 条/owner | 仅删密码；无账号删除（P2-7） |
| approval-scopes | 200 sites/100 actions | 手动删 |
| sandbox | 200 请求/owner；TTL 5 分钟 | 内存态，重启丢；终态保留到淘汰 |

---

## 隔离矩阵（store × key × tenant 隔离 × 文件）

说明：`tenant\0user` 表示 JSON 对象的 owner key 使用 NUL 分隔；`conv` 为 conversationId。tenant 列“记录是/读取否”表示记录带 tenant 字段但公开读取不校验。

| Store / 模块 | Key / 范围 | tenant 隔离 | user 隔离 | conversation 隔离 | 文件 | 结论 |
|---|---|---|---|---|---|---|
| accounts | `tenant\0user` | 是 | 是 | — | `.data/accounts.json` | 通过 |
| approval-scopes | `tenant\0user` | 是 | 是 | — | `.data/approval-scopes.json` | 通过 |
| artifacts | `(userId, conversationId)` | **否** | 是 | 是（但可被 `..`/`.` 逃逸） | `.agent-workspaces/<user>/<conv>` | **FAIL（P0-1/P0-2）** |
| compaction | `tenant\0user\0conv` | 是 | 是 | 是 | `.data/compaction.json` | 通过；clear 未接线（P1-2） |
| connectors | `tenant\0user` | 是 | 是 | — | `.data/connectors.json` + `connector-patches/*.yml` | 通过；async RMW/权限/无 GC（P1-4/P1-5） |
| feedback | `tenant\0user` | 是 | 是 | 字段 `conversationId` | `.data/feedback.json` | 通过 |
| goals | `tenant\0user` | 是 | 是 | — | `.data/goals.json` | 通过 |
| grader | `tenant\0user`（taskId） | 是 | 是 | 字段 `conversationId` | `.data/grader.json` | 通过；运行 workspace 无 tenant（P2-8） |
| identity | `tenant\0user` | 是 | 是 | — | `.data/identity.json` | 通过 |
| inbox | `tenant\0user` | 是 | 是 | 字段 `conversationId` | `.data/inbox.json` | 通过 |
| knowledge | 索引 cache `tenant\0user\0conv`；library `tenant\0user` | 逻辑是，**实际被 legacy/写入方破坏** | 是 | 是（cache）/跨会话检索为设计行为 | `.data/library.json` + `.agent-workspaces` | **FAIL（P1-1/P0-2）** |
| library | `tenant\0user` | 是 | 是 | 字段 `conversationId` | `.data/library.json` | 通过（list 无上限 P2-9） |
| memory | `tenant\0user` | 是 | 是 | — | `.data/memory.json` | 通过 |
| notes | `tenant\0user` | 是 | 是 | — | `.data/site-notes.json` | 通过 |
| plan | `tenant\0user\0conv` | 是 | 是 | 是 | `.data/plans.json` | 通过；无会话清理（P1-2） |
| receipt | `tenant\0user` | 是 | 是 | 字段 `conversationId`；不按会话清 | `.data/receipts.json` | 通过；无会话清理（P1-2） |
| sandbox | `tenant\0user\0conv`（记录 ownerKey） | 是 | 是 | 是 | 内存，仅进程内 | 通过；重启丢失，非持久化 |
| scheduler | `tenant\0user` | 是 | 是 | 字段 `conversationId` | `.data/scheduled.json` | 通过；过期 once 不删（P2-4） |
| share | 记录含 `tenantId/userId`；`get(id)` 无 tenant 校验 | 记录是/读取否（公开） | 记录是/读取否（公开） | — | `.data/shares.json` | 公开设计可接受；全局淘汰（P1-3） |
| skills | `tenant\0user` | 是 | 是 | — | `.data/skills.json` | 通过 |
| task-control | `tenant\0user\0conv` | 是 | 是 | 是 | `.data/task-control.json` | 通过；无会话清理（P1-2） |
| uploads | `(userId, conversationId)` | **否** | 是 | 是（可被 `..`/`.` 逃逸） | `.agent-workspaces/<user>/<conv>/uploads` | **FAIL（P0-1/P0-2）** |
| usage | `tenant\0user` | 是 | 是 | — | `.data/usage.json` | 通过 |
| agent workspace / DSH cwd（runner） | `(userId, conversationId)`；namespace `muse-<user>-<conv>` | **否** | 是 | 是 | `.agent-workspaces/<user>/<conv>` | **FAIL（P0-2）** |
| tenantRegistry（相关） | `tenant:user:conv` | 是 | 是 | 是 | 内存 | 通过（非持久化） |

---

## 只读验证命令与结果

1. 验证规范化与工作区逃逸（实际执行，未写文件）：

```bash
cd /home/aoi/bishe/dockerdemo/mirror-gateway
node --input-type=module -e "import {stableWorkspace} from './agent-core/agent-runner.js'; import {normalizeConversationId,normalizeUserId} from './tenant/user-context.js'; console.log('conv..=',normalizeConversationId('..')); console.log('user..=',normalizeUserId('..').id); console.log('ws(..)',stableWorkspace('..','x')); console.log('ws(conv..)',stableWorkspace('alice','..')); console.log(stableWorkspace('..','.'));"
```

观察到：`normalizeConversationId('..') === '..'`；`normalizeUserId('..').id === '..'`；`stableWorkspace('alice','..')` 为 `.agent-workspaces`；`stableWorkspace('..','.')` 为项目根 `/home/aoi/bishe/dockerdemo`。

2. 验证请求 ctx 接受穿越值：

```bash
node --input-type=module -e "import {extractUserContext} from './tenant/user-context.js'; console.log(extractUserContext({headers:{'x-user-id':'alice','x-tenant-id':'evil','x-conversation-id':'..'}},{}));"
```

观察到 `conversationId: '..'`、`registryKey: 'evil:alice:..'`。

3. 建议的回归（在临时 workspace/临时 `MIRROR_DATA_DIR` 中执行；不要对真实数据执行）：
   - 正常 `conversationId` 下 A/B 用户 artifacts 隔离；
   - A 上传后 B 用 `conversationId=..` / 无权限 token 的列表与下载均失败；
   - 同一 user+conversation 在两个 tenant 下 workspace 路径不同；
   - 删除会话后断言 task-control/plan/compaction/receipt/upload 均被清理或显式保留策略；
   - `stat` 检查 `.data` 下新文件为 0600；
   - 注入损坏 JSON 检查告警/备份；
   - 两个进程并发 add 检查无丢写。

## 备注

- 未修改任何产品代码；未重启/停止网关；未写入真实 `.data`、`.agent-workspaces` 或日志。
- 本报告中的 P0/P1/P2 为建议分级；修复顺序建议先 P0-1/P0-2，再 P1-1/P1-2/P1-4/P1-5。
