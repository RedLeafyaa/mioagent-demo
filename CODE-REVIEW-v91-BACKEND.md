# CODE-REVIEW-v91-BACKEND — v80–v89 后端只读代码审查

- 审查对象：`/home/aoi/bishe/dockerdemo/`，基线 HEAD `e879769`（v89 报告提交；v80–v89 代码自 `4b1ddda~1` 起）。
- 范围：`mirror-gateway/trace-id.js`、`proof/*`、`observability/store.js`、`agent-core/agent-runner.js`、`agent-core/model-relay.mjs`、`server.js` 新路由（trace/proof/traces/auth/register/sessions/connectors reset/script-sandbox/MCP socket）、`local-chrome-manager.js`（slots/pressure/released TTL）、`runtime-manager.js`、`uploads/{store,pdf-text,untrusted}.js`、`dsh-standalone/mcp-browser/{client,server}.js`；并交叉核对 `docs/SECURITY.md`、`PROOF.md`、`OBSERVABILITY.md`、`NETNS.md`、`TOOL-CONTRACT.md`、`H2-MITIGATION.md`、`TRACE-ID.md`、`BROWSER-SLOTS.md`。
- 方法：只读静态阅读 + 代码/文档交叉核对；未启动或重启网关、未运行会改文件的测试、未修改任何产品代码或测试。下列行号均基于上述基线。
- 说明：`docs/SECURITY.md` 已列出的既有残余（默认 demo 登录模式、模型占位符消耗配额、PDF 抽取在网关进程内、trace-index 非防篡改等）在下文以“已知残余/文档已承认”标注，不重复当作新漏洞夸大。

## 0. 一行总结

v80–v89 的 proof 签名/验签、trace-id 归属校验、observability 脱敏、netns fail-closed、PDF 子进程参数与 MCP 重试契约整体实现扎实，**未发现 proof 签名/验签或 DNS defer 的直接绕过**；但 **MCP Unix socket 的路由白名单过宽**，导致任务级 MCP token 可以自批审批、绕过审批直接创建浏览器会话、跨会话读取账号级 knowledge，并读取会话 token——这是本轮最严重的问题。

## 1. 发现统计与 Top 3

- 共 **15 项**：**P0 × 2**、**P1 × 3**、**P2 × 10**（另有若干文档/死代码/契约漂移项列于 §5，不计入漏洞项）。
- **Top 3**：
  1. **P0-1** MCP token 可经 `/api/mirror/sandbox/:id/(approve|deny)` 自批自己的浏览器/脚本/联网审批，并可写入 site/always 持久授权（`mirror-gateway/server.js:337,459-477,7623-7716`）。
  2. **P0-2** MCP token 可经 `POST /api/mirror/sessions` 未经审批直接创建浏览器会话并拿到 session token（`mirror-gateway/server.js:339,1678-1751`）。
  3. **P1-1** MCP token 可经 `/api/mirror/knowledge/search|read` 跨会话检索/读取同一账号其他对话的资料（`mirror-gateway/server.js:344-345,6788-6810`）。

---

## 2. P0

### P0-1 MCP token 可自批自己的 sandbox/script/network 审批并写入持久授权

- **现象**：MCP Unix socket 的 `mcpSocketRouteAllowed()` 明确放行 `POST /api/mirror/sandbox/:id/(approve|deny)`；`authorizeMcpSocketRequest()` 对审批决定只检查“记录 owner/task 与 token 一致”，而该记录正是 token 所属 agent 自己创建的，因此检查必然通过。`handleSandboxDecide()` 随后用 token 派生身份执行 `sandboxStore.decide()`，并通过 `applySandboxApproval()` 唤醒正在等待审批的 acquire。`scope` 可为 `site`/`always`，分别写入账号级站点授权或会话级长期授权。
- **证据**：
  - 路由白名单：`mirror-gateway/server.js:335-338`（`/sandbox/acquire`、`/sandbox/pending`、`/sandbox/:id/(approve|deny)`、`/sandbox/:id`）。
  - 审批身份校验仅做 owner/task 相等：`mirror-gateway/server.js:459-477`。
  - 审批决定与授权写入：`mirror-gateway/server.js:7623-7663`、`mirror-gateway/server.js:7664-7718`（`setSite(ctx, existing.host || '*', 'always')` 在 7706-7708；会话 `grantConversation` 在 7709-7717）。
  - 唤醒等待中的 acquire：`mirror-gateway/server.js:4166-4172`。
  - MCP token 与任务级权限被写进每轮 patch 文件（DSH/agent 可读）：`mirror-gateway/agent-core/agent-runner.js:1695-1710`（`MUSE_MCP_TOKEN`）、`:1368-1380`（写入 DSH tmp，0600 但同一沙盒用户可读）、`:1284-1318`（渲染为 YAML 字面量）。
  - MCP client 实际只调用 `sandbox/acquire`（`dsh-standalone/mcp-browser/client.js:402`），从不调用 approve/deny；`tests/v85-security-gateway-test.mjs:360-365` 只测了跨用户 approve，未测同用户自批。
- **影响**：提示注入/恶意 agent 可以自己批准自己的浏览器沙盒、脚本沙盒、`network:true` 完整出网和 allowlist 非白名单 host 审批，绕过人工审批卡；还可通过 `scope:'site'` 把 `*` 或任意 host 写入账号级 `always` 站点授权（`approvalScopes.setSite`），或写入会话级 `sandbox`/`script.sandbox`/`script.network` 授权，使后续请求自动通过。该 token 是任务级 capability，不应具有“批准自身申请”的权限。
- **修复建议**：把 approve/deny 从 MCP socket 路由白名单移除；在 `handleSandboxDecide()` 入口对 `req.__viaMcpSocket` 直接拒绝（403），或要求独立的人工凭据/控制通道；`pending` 列表也不应暴露给 agent 用于自批。最好将“请求者”和“审批者”用不同凭证/通道区分，并在 `authorizeMcpSocketRequest()` 增加“审批路由禁止 MCP socket”的硬规则。
- **验证方法**：新增测试：用有效 MCP token 在 UDS 上对**自己**创建的 pending 浏览器/脚本/网络请求 `POST /api/mirror/sandbox/:id/approve`，断言 403（当前会 200 并批准）；同时保留跨用户 403 断言；断言批准后 `approval-scopes.json` 未写入 `site '*' always` 或会话 grant。

### P0-2 MCP token 可未经审批直接创建浏览器会话

- **现象**：`POST /api/mirror/sessions` 被放进 MCP socket 白名单；`handleSessionsCreate()` 直接 `manager.createSession()`，不经过 `sandbox/acquire` 审批卡，不标记 `sandboxKeep`，并在响应中返回 session token。MCP client 本身不使用这个路由（它用 `sandbox/acquire`），因此这是白名单多余暴露。
- **证据**：`mirror-gateway/server.js:339`（白名单）；`mirror-gateway/server.js:1678-1751`（创建会话、`issueToken` 与响应 token 在 1737-1748）；client 的 acquire 路径在 `dsh-standalone/mcp-browser/client.js:402`；UI 才通过 TCP 调用 `/sessions`（`web/js/net/api-client.js:261`、`web/js/app.js:3365`）。
- **影响**：绕过浏览器沙盒审批，直接启动 Chromium、占用槽位；并发调用可触发压力回收，挤掉其他会话的保留沙盒；响应把 session token 返回给调用方（在 netns 关闭或脚本外发时可用于 TCP 会话接口）。与 P0-1 叠加，agent 对“启动浏览器”拥有完整绕过路径。
- **修复建议**：从 MCP socket 白名单移除 `POST /api/mirror/sessions`；MCP 侧只保留 `sandbox/acquire`。如确实需要直连创建，必须要求人工审批或至少要求独立的人类会话凭据，且不要通过 MCP 通道返回 token。
- **验证方法**：用有效 MCP token 在 UDS 上 `POST /api/mirror/sessions`（带合法 viewport），断言 403 且 `manager.listSessions()` 未增加；当前会 201 并新增会话。

---

## 3. P1

### P1-1 MCP token 可跨会话检索/读取账号级 knowledge

- **现象**：白名单放行 `/api/mirror/knowledge/search` 与 `/api/mirror/knowledge/read`；`handleKnowledgeSearch()` 固定使用 `scope:'user'`，`handleKnowledgeRead()` 按账号级索引读取任意 sourceId。MCP 工具实际使用的是 `/internal/knowledge/search|read`（默认 conversation 作用域），并不需要这两个 `/api/mirror/knowledge/*` 路由。
- **证据**：`mirror-gateway/server.js:344-345`（白名单）；`mirror-gateway/server.js:6788-6796`（`scope: 'user'` 在 6795）；`mirror-gateway/server.js:6799-6810`（read）；`mirror-gateway/knowledge/store.js:1095-1103`（read 只按当前账号索引查找）；内部工具路由默认 conversation：`mirror-gateway/server.js:8237-8248`；client 使用 internal：`dsh-standalone/mcp-browser/client.js:704-735`。`docs/SECURITY.md` 已把“knowledge read 未做会话限制”列为 P1 残余，但没有说明 MCP token 还能直接调用 `scope:'user'` 的搜索路由。
- **影响**：agent 可通过自己的 MCP token 读取同一 `(tenant,user)` 下其他会话的 library/knowledge 内容，突破 T17 修复建立的“默认会话作用域”边界；结合提示注入可把其他对话的敏感内容带入当前对话或外发。
- **修复建议**：从 MCP socket 白名单移除 `/api/mirror/knowledge/search|read`（只保留 internal 路由）；同时把 `knowledgeStore.read()` 默认收紧到当前 conversation，或要求显式 `scope:'user'` 且由用户级凭据触发。内部工具结果可评估加不可信内容围栏。
- **验证方法**：在 conv-a 写入一条仅 conv-a 可见的资料，用 conv-b 的 MCP token 在 UDS 上 `POST /api/mirror/knowledge/search {q: ...}`，当前会返回该条目；修复后应 403 或空；再验证 `knowledge_search` 工具（internal 路由）仍只能检索当前会话。

### P1-2 MCP token 可读取已批准 sandbox 记录，暴露 session/control token 给模型

- **现象**：MCP 白名单放行 `GET /api/mirror/sandbox/:id`；`handleSandboxGet()` 返回 `sandboxStore.get()` 的 `publicView()`，而 `publicView()` 包含 `token` 与 `controlToken`。`sandbox/acquire` 响应会返回 `sandboxRequestId`，MCP client 又把该字段返回给模型（虽然 strip 了 acquire 响应里的 token）。agent 用 bash/curl 经 UDS 带 MCP token 调 GET，即可取回 token。
- **证据**：`mirror-gateway/server.js:338`（白名单 GET）；`mirror-gateway/server.js:7596-7602`（返回 publicView）；`mirror-gateway/sandbox/sandbox-store.js:486-535`（`token` 在 526，`controlToken` 在 532）；`mirror-gateway/server.js:5000-5028`（acquire 响应含 `sandboxRequestId`）；`dsh-standalone/mcp-browser/client.js:411-424`（strip token 但把 `sandboxRequestId` 返回模型）。client 注释明确“Token stays in map / never returned to the model”（`client.js:12-13,412`）。
- **影响**：session token/control token 泄露给不可信模型/agent，可被写入最终答复、通过 `script_run` 外发，或在 netns 关闭时用于 TCP 会话接口；即使 netns 开启，也可经 MCP socket 调用 session navigate/control/DELETE（这些路由本就需要 session token）。token 虽短 TTL（默认 300s），仍违反 token 保密设计并扩大能力边界。
- **修复建议**：MCP socket 响应（或所有非 UI 的 GET）不返回 `token`/`controlToken`/`sessionId` 等能力字段；把 sandbox GET 从 MCP 白名单移除；不要把 `sandboxRequestId` 暴露给模型（MCP client 只在内部使用）。若 UI 需要 token，应通过审批/WS 事件单独下发。
- **验证方法**：用 MCP token 对已批准的自己的 sandbox request 调 GET，断言响应 JSON 不含 `token`、`controlToken`；同时验证 `browser_session_open` 返回给模型的 JSON 不含 token 与可用的 requestId。

### P1-3 浏览器槽位容量检查与 `creating` 计数存在竞态

- **现象**：`createSession()` 先 `await ensureCapacity()`，之后才 `this.creating += 1`；`ensureCapacity()` 用 `sessions.size + creating < maxSessions` 判断。两个并发 `createSession()` 可以同时通过检查，再分别把 `creating` 加 1，最终超过 `maxSessions`。另外 `destroySession()` 在异步清理完成前就把 session 从 `sessions` 删除，清理期间新会话会认为槽位已释放，短时间内的真实 Chromium 进程数也可能超限。
- **证据**：`mirror-gateway/local-chrome-manager.js:1385-1391`（ensureCapacity 后创建计数）；`mirror-gateway/local-chrome-manager.js:1810-1840`（容量判断与回收）；`mirror-gateway/local-chrome-manager.js:1680-1695`（先 `sessions.delete` 再 `cleanupSession`）；`BROWSER-SLOTS.md` 声称 `sessions.size + creating < maxSessions` 是上限（但未覆盖并发检查与清理重叠）。
- **影响**：并发 `browser_session_open`/`POST /sessions` 突发可启动超过 `MIRROR_MAX_BROWSER_SESSIONS` 的 Chromium，造成内存/CPU 压力甚至 OOM；压力回收路径可能误收其他会话；并发测试未覆盖。
- **修复建议**：把“检查容量 + 预留槽位”做成原子操作（例如在 `await` 前先 `creating += 1`，失败/结束时 `finally` 回退；或用队列/互斥锁串行化 `ensureCapacity` 与槽位预留）；把正在关闭的会话也计入容量，或在清理完成前保留占位；压力回收按真实占用计数。补并发单测。
- **验证方法**：用 mock `LocalChromeManager`（`maxSessions=1` 或 `2`）同时发起两个 `createSession()`，断言任一时刻 `sessions.size + creating <= maxSessions`，且并发失败方收到 `MAX_SESSIONS`；再测试一个会话关闭清理期间的新建不会超过上限。

---

## 4. P2

### P2-1 session owner Map 未在 `POST /api/mirror/sessions` 登记，也从不清理

- **现象**：`rememberSessionOwner()` 只在 `startApprovedSandboxTask`（`server.js:4390`）与 `handleSandboxAcquire`（`server.js:7476`）调用；`handleSessionsCreate()` 创建会话后只调用 `registerDockerSessionWithBridge()`，没有登记 owner。`sessionOwnerKeys` 也没有在 `sessionClosed`、会话删除、账号删除时清理。
- **证据**：`mirror-gateway/server.js:1138-1158`（注释称“every createSession() call site”）；`mirror-gateway/server.js:1678-1751`（无 rememberSessionOwner）；`mirror-gateway/server.js:9769-9785`（sessionClosed 只 forget sandboxStore，不清 sessionOwnerKeys）；账号清理 `cleanupAccountData`（`server.js:7220-7290`）也未清理该 Map。
- **影响**：通过 `POST /api/mirror/sessions` 创建的会话不会出现在 `GET /api/mirror/sessions`（前端 `refreshSessions()` 看不到），且 Map 随会话创建无界增长；账号删除后仍保留 owner 条目。
- **修复建议**：在 `handleSessionsCreate()` 创建成功后调用 `rememberSessionOwner(session, ctx)`；在 `manager.on('sessionClosed')` 删除 `sessionOwnerKeys.delete(sessionId)`；账号清理时清除该用户条目；把 Map 大小纳入健康/诊断。
- **验证方法**：同一 ctx 先 `POST /api/mirror/sessions` 再 `GET /api/mirror/sessions`，断言包含该 session；destroy 后断言 owner 条目被删除；账号删除后断言清理。

### P2-2 签名密钥轮换后 `GET /receipts/:id/proof` 仍返回旧密钥证明，导致 `/proof/verify` 失败

- **现象**：`handleReceiptProofGet()` 只在“无 proof 或 rootHash 与当前回执不一致”时重签；如果 `proof-key.json` 损坏/被轮换，而回执未变，已存在的 proof 文件 rootHash 仍匹配，接口直接返回旧 proof。随后 `/proof/verify` 固定当前公钥，返回 `PUBLIC_KEY_MISMATCH`。文档说明旧证明离线可验但网关会拒绝，但 GET 接口没有主动刷新，产品内“验证回执”会失败。
- **证据**：`mirror-gateway/server.js:8869-8898`（只比较 rootHash）；`mirror-gateway/server.js:8940-8950`（验证固定当前公钥）；`mirror-gateway/proof/store.js:121-130`（get 不验签）；`PROOF.md` §1.2/§2.6（承认旧证明被网关固定公钥拒绝，但未说明 GET 会返回旧证明）。
- **影响**：密钥轮换后，历史回执的“验证”按钮失败，用户看到 `PUBLIC_KEY_MISMATCH`；运维以为回执被篡改。
- **修复建议**：`handleReceiptProofGet()` 在返回已有 proof 前用当前公钥验签；无效时重新 `issue()`（或返回明确的 `PROOF_KEY_ROTATED` 状态并重签）。`ProofStore.get()` 可选做签名自检。
- **验证方法**：生成 proof → 移走/替换 `proof-key.json` 使网关生成新密钥 → `GET /receipts/:id/proof` → `POST /proof/verify`；修复后 GET 应返回新签名且验证通过。

### P2-3 Observability 每次持久化都同步全量扫描所有 trace 文件

- **现象**：`_persistTrace()` 每次写入后调用 `prune()`；`prune()` 用 `readdirSync` + 对每个 `.json` 执行 `statSync` + `readJsonFile`（同步读/解析全部 trace），再排序、删除。`_collectTraces()`（列表/统计）同样每次全量同步读取所有文件。
- **证据**：`mirror-gateway/observability/store.js:606-624`（persist 后 `this.prune()`）；`mirror-gateway/observability/store.js:630-675`（全量扫描/解析）；`mirror-gateway/observability/store.js:1425-1448`（列表/统计全量读取）。默认全局上限 2000 个文件。
- **影响**：任务完成/grader 重写时同步 I/O 随 trace 数量线性增长，最多 2000 个 JSON 全量解析，阻塞网关事件循环；列表/统计接口同样会阻塞。
- **修复建议**：维护轻量索引（taskId→owner/updatedAt/路径）或只按文件名/mtime 做淘汰；把 prune 降频（例如每 N 次或定时异步），不要放在持久化热路径；列表/统计分页或使用索引缓存。
- **验证方法**：构造 2000 个 trace 文件（小上限可调），在任务 `finishTask` 时测量事件循环延迟/耗时；修复后应不随文件数线性阻塞。

### P2-4 `handleSandboxAcquire()` 对显式 `body.taskId` 未做归属校验

- **现象**：`handleSandboxAcquire()` 直接采用 `body.taskId`（仅检查 `sandboxTaskBlocked`，该函数用 `getOwned` 查不到时返回 false），不像 `resolveScriptTaskId()` 那样用 `tenantRegistry.getByIdUnsafe()` 校验 tenant/user/conversation。恶意/错误 taskId 会被写入 sandbox 记录，进而被 observability 的 `recordApprovalRequired/Decided` 使用（`observabilityTaskIdFor(record)` 直接用 `record.taskId`），可向其他用户/其他任务的 trace 写入 span。
- **证据**：`mirror-gateway/server.js:7381-7391`；对比脚本校验 `mirror-gateway/server.js:5454-5473`；observability 绑定 `mirror-gateway/server.js:4252-4262`；`mirror-gateway/observability/store.js:920-923`（`_getTrace(taskId)` 无 owner 校验）。
- **影响**：正常 TCP 请求可把审批请求绑定到他人 taskId，污染其 trace / 影响其 task 收尾取消；MCP socket 因 body taskId 与 token 不一致会被拒，但普通路由仍暴露。
- **修复建议**：对显式 `taskId` 用 `tenantRegistry.getOwned(ctx, taskId)` 校验；不存在或不属于当前 ctx 时返回 400/403（或忽略并使用 `latestRunningTaskIdForConversation`）。observability 记录前也可校验 trace owner 与 record owner 一致。
- **验证方法**：用户 A 用用户 B 的 taskId 调 `POST /api/mirror/sandbox/acquire`（或 `/sandbox/request`），断言 403/400；检查 B 的 trace 未被写入 A 的 approval span。

### P2-5 模型代理占位符可被 agent 直接滥用，无每任务请求/配额限制（已知残余，仍建议加固）

- **现象**：netns 内 agent 可读取自身 `DEEPSEEK_API_KEY` 占位符并经 relay 访问模型代理；代理只校验占位符和路径 `/v1/messages`、`/v1/files`、`/v1/files/:id`，没有每任务请求数/token 配额、速率限制或并发限制；`/v1/files` POST 也允许。占位符可读、真实 key 不泄露、无法 SSRF，这是文档已承认的 H1 残余。
- **证据**：`mirror-gateway/agent-core/agent-runner.js:280`（随机占位符）、`:294-300`（只校验占位符）、`:302-317`（方法/路径白名单）、`:338-339`（注入真实 key）；`mirror-gateway/agent-core/model-relay.mjs:84-90`（relay 无条件转发）；`docs/SECURITY.md` §2 P0 与 `NETNS.md` §4.2 已承认配额风险。
- **影响**：agent 可反复调用模型/Files API 消耗配额，造成费用/资源滥用；无法获得真实 key 或访问任意 URL。
- **修复建议**：给模型代理加每 run/每任务请求数、token 预算、并发与速率限制；限制 `/v1/files` 仅允许必要方法；监控占位符调用次数；长期用每任务独立上游凭证/预算。
- **验证方法**：fake agent 循环调用 relay 发送 `/v1/messages`，断言达到配额后返回 429/403；正常 DSH 模型调用仍成功。

### P2-6 PDF 抽取在网关事件循环内 `spawnSync`，可被上传请求阻塞（已知残余，仍建议加固）

- **现象**：`extractPdfText()` 用 `spawnSync('pdfinfo')`（5s 超时）与 `spawnSync('pdftotext')`（20s 超时）在请求线程内同步执行；上传接口在写文件后同步调用抽取。未限制并发/频率；poppler 未安装时降级，但安装后恶意 PDF 可反复触发长阻塞。
- **证据**：`mirror-gateway/uploads/pdf-text.js:49`（pdfinfo spawnSync）、`:74-85`（pdftotext spawnSync，timeout 20s）；`mirror-gateway/uploads/store.js:146-152`（上传流程内调用）；`docs/SECURITY.md` P1 残余已承认。
- **影响**：并发上传 PDF 可让网关事件循环最长阻塞 25s/请求，导致其他 API/WS 延迟或超时；无用户级总量/频率配额。
- **修复建议**：把 PDF 抽取移到 worker thread/子进程并异步等待；加并发队列/用户级速率限制；为抽取设置独立内存/CPU 限制；保留原始 PDF。
- **验证方法**：安装 poppler 后并发上传大 PDF，同时请求 `/api/mirror/health`，测量延迟；修复后健康检查应不被阻塞。

### P2-7 MCP token TTL 未考虑任务暂停（pause）导致长时间暂停后工具全部失效

- **现象**：`issueMcpToken()` 的 TTL 固定为 `timeout + 120_000`（墙钟）；任务 `control.pause()` 会暂停硬超时计时器（`timerRemaining` 挂起），但 MCP token 的 `exp` 不会延长，也没有 MCP token 续期接口（client 只续期 browser session token）。暂停超过 TTL 后 MCP 子进程的所有 MCP socket 调用会返回 `MCP_TOKEN_EXPIRED`。
- **证据**：`mirror-gateway/agent-core/agent-runner.js:1695-1700`（TTL）；`:2014-2033`（pause 时 disarmTimer，硬超时不计时）；client 续期只针对 session token：`dsh-standalone/mcp-browser/client.js:226-246`（`renewSessionToken`）。
- **影响**：用户暂停任务超过约 2 分钟（或更久）后恢复，agent 的浏览器/脚本工具全部失败；任务可能卡在错误状态。
- **修复建议**：MCP token 增加可续期端点（绑定同 task/conversation，由网关在 pause 时或 client 401 时续期），或把 TTL 按最大允许暂停时长放宽；client 对 `MCP_TOKEN_EXPIRED` 尝试续期一次。
- **验证方法**：用短 `MIRROR_TOKEN_TTL`/短 timeout 创建任务，pause 超过 TTL 后 resume，调用 `browser_session_open`；修复前应失败，修复后成功。

### P2-8 MCP 错误信封超 8000 字符时截断产生非法 JSON

- **现象**：`toolErrorJsonResult()` 先 `JSON.stringify(payload, null, 2)`，再用 `truncateText(..., 8000)` 截断并追加 `\n… [结果已截断...]`。若 payload 超过 8000 字符（message 允许 2000 字符且在顶层与 `error` 中各出现一次，JSON 转义还会膨胀），截断点可能落在字符串/括号中间，返回的 `content[0].text` 不再是合法 JSON，违反 TOOL-CONTRACT“失败时 content 是 JSON”的约定，模型/旧调用方无法解析 `error.code`。
- **证据**：`dsh-standalone/mcp-browser/server.js:963-967`（`toolErrorJsonResult`）；`:491-514`（`truncateText` 直接截断并追加文本）；`:930-960`（message 最长 2000 字符且在顶层/`error` 重复）；`dsh-standalone/mcp-browser/TOOL-CONTRACT.md` §1（错误信封为 JSON、整体截断上限 8000）。
- **影响**：极端长错误消息时错误契约失效，调用方 JSON.parse 失败，只能看到不可读文本；不符合文档承诺。
- **修复建议**：在序列化前先对 `message`/`hint` 做长度预算（保证完整 JSON 不超过 8000），或截断后返回一个新的合法 JSON 信封（保留 `ok/code/error.code/retryable/hint`，用 `messageTruncated:true`）；不要对 JSON 文本做裸字符截断。
- **验证方法**：构造 2000 字符且含引号/反斜杠的 message 使信封超过 8000，断言返回 text 可 `JSON.parse` 且 `error.code` 存在；当前会得到非法 JSON。

### P2-9 Observability“无内容”承诺是尽力而为，grader failureReason/error 文本可能带入 prompt/密钥

- **现象**：observability 的 `cleanText()` 只按固定正则脱敏（`sk-*`、Bearer、`KEY=...`、URL query），随后仍会保存 `recordGrader()` 的 `failureReason`（最多 300 字符，来自 grader/模型输出）与 `finishTask()` 的 `errorMessage`；`_normalizeLoaded()` 从磁盘加载 trace 时也不重新 sanitize spans。若 grader/上游错误消息引用 prompt 或包含不匹配正则的密钥，会进入 `.data/traces` 与 API 响应。
- **证据**：`mirror-gateway/observability/store.js:104-110`（正则脱敏）；`:1191-1240`（`failureReason` 进入 span 与 trace.grader）；`:1254-1300`（`finalMessage` 进入 `task.finish`/`trace.error`）；`:496`（加载时直接 cloneSpan，未重新 sanitize）；`OBSERVABILITY.md` §2.2/§6 声称不保存 prompt/思维/密钥。
- **影响**：与文档的“内容无关”保证不完全一致；可能把模型生成的 prompt 片段或非常规密钥写入 trace 并暴露给 owner/运维。
- **修复建议**：对自由文本字段只保存长度/哈希/错误码，不保存原文；或扩大脱敏规则并明确“尽力而为”；加载/返回时重新 sanitize attrs；把 grader 的 `failureReason` 改为结构化原因码。
- **验证方法**：构造 grader `failureReason` 含 prompt 片段与非标准 key，完成 grading 后 GET trace，检查是否出现原文；修复后不应出现。

### P2-10 浏览器 URL 防护的 DNS rebinding 检查在响应阶段才发生（v77 既有，非 v89 引入；文档称已防 DNS rebinding）

- **现象**：`BrowserUrlGuard` 在 `Fetch.requestPaused` 阶段用 Node DNS 校验 URL（带 30s 缓存）后放行请求，但 Chromium 随后自行解析/连接；`Network.responseReceived` 才检查真实 `remoteIPAddress`，发现内网地址时记录 blocked 并重置页面。也就是“先连接、后拦截”，DNS rebinding 可让请求先到达内网服务。Chrome 启动参数未设置 `--host-resolver-rules` 等解析固定。v89 client 的 DNS defer 本身不构成绕过：网关 `navigate`/`createSession` 会重新 `validateUrl()`，且 `validateUrl()` 在 DNS 失败时 fail-closed。
- **证据**：`mirror-gateway/local-chrome-manager.js:549-553`（请求阶段 Node DNS 校验）；`:714-733`（响应阶段才检查 remoteIP）；`:1177-1192`（Chrome 启动参数无解析固定）；`mirror-gateway/input-validator.js:246-276`（网关校验全部解析地址）；`dsh-standalone/mcp-browser/client.js:1124-1135`（仅 DNS 错误码 defer）；`docs/SECURITY.md` §1 声称 SSRF 已拦截包括 DNS rebinding。
- **影响**：攻击者控制的域名可在 Node 校验时返回公网 IP、在 Chromium 连接时返回私网 IP，使请求到达内网/元数据服务（响应被拦但请求已发出，存在 CSRF/侧信道/状态变更风险）；与文档“已防 DNS rebinding”不一致。
- **修复建议**：把浏览器流量统一经受控 egress 代理（代理侧按已解析 IP 连接并阻断私网），或使用 `--host-resolver-rules`/CDP 将域名固定到已校验 IP；响应阶段的 remoteIP 检查只能作为补充审计，不能作为唯一防线。文档应如实标注残余。
- **验证方法**：用可控 DNS/测试域名做 rebinding 实验（Node 查询返回公网、Chromium 连接返回 127.0.0.1），在本地 mock 私网服务记录请求到达；修复后请求不应到达。

---

## 5. 与文档不一致 / 契约漂移 / 死代码

1. **MCP 路由白名单与文档矛盾**：`docs/SECURITY.md` §1（MCP 连接鉴权）与 `H2-MITIGATION.md` §9 称“agent 即使读到自己的 token 也只能操作本任务/会话允许的 MCP 路由”；实际白名单包含 agent 自批（approve/deny）、直建会话（`/api/mirror/sessions`）、账号级 knowledge（`/api/mirror/knowledge/search|read`）以及 agent 不使用的 `models`、`context/preview`、`sandbox/pending`、`sandbox/:id`、`sessions/:id/control`、`script-sandbox/pending|upload` 等路由。`mirror-gateway/server.js:333-350` 是根因，应按 MCP client 实际调用集合最小化（client 只用 acquire、session navigate/token/DELETE、internal browser、internal knowledge、script open/run/close/status、models? 未用）。
2. **MCP client 契约**：`client.js:12-13` 声称 token 永不返回模型；但网关 `publicView` 把 `token`/`controlToken` 返回给 owner-scoped GET，且 MCP socket 放行该 GET（见 P1-2）。`client.js:411-424` 仅 strip acquire 响应中的 token，未覆盖后续 GET。
3. **`uploads/untrusted.js:22-31` 的 `wrapUntrustedFileContent()` 无调用方**；`server.js:2534-2536` 在 `[相关资料]` 中手工拼接 START/END 围栏，`UNTRUSTED_FILE_DECLARATION` 未被使用。文档 `docs/SECURITY.md`/`UPLOAD-IMPLEMENTATION.md` 提到的“preview 包 UNTRUSTED_FILE_CONTENT 围栏”实际是 `buildKnowledgeSection()` 手工实现；建议删除死函数或统一调用，避免后续维护误以为该 helper 已生效。
4. **`proof/sign.js:34-37` 的 `keyIdForPublicKey()` 未被使用**（`keyIdForPublicKey` 与内部计算重复），属小死代码。
5. **OBSERVABILITY.md 称 trace 保留为“LRU”**；实现是按 `updatedAt`（tie-break mtime）全量扫描淘汰（`store.js:630-675`），不是缓存 LRU，且每次持久化同步扫描所有文件（P2-3）。文档还称“不保存 prompt/思维/密钥”，实现是“不主动记录内容 + 正则脱敏”（P2-9），口径应精确。
6. **PROOF.md 与 P2-2**：文档承认密钥轮换后网关固定公钥会拒绝旧证明，但 `GET /receipts/:id/proof` 在 root 未变时不会重签，导致产品内验证失败；建议在文档/实现中明确并修复。
7. **TOOL-CONTRACT.md §1 与 P2-8**：文档承诺错误信封为 JSON 且整体截断上限 8000；实现对 JSON 文本做裸字符截断，超限时可能非法 JSON。
8. **BROWSER-SLOTS.md 声称“sessions owner recorded at every createSession call site”**（`server.js:1138-1139` 注释同）与实际 `handleSessionsCreate()` 未登记不符（P2-1）；该文档也承认 server 的 `SANDBOX_IDLE_TTL_SEC=600` 硬编码与 env 可能不一致（现有已知项）。
9. **NETNS.md / BROWSER-SLOTS.md 的 stale socket 清理**：`runtime-manager.js:25-95` 只清 `<ROOT>/.tmp/*.sock`，`agent-runner.js` 路径过长回退到 `os.tmpdir()/mirror-model-*.sock` 的兜底不在清理范围；文档已说明，作为残余保留即可。
10. **`uploads/untrusted.js` 的围栏本身可被内容中的 `<<<END_UNTRUSTED_FILE_CONTENT>>>` 提前闭合**；这是纵深防御层，文档已定位为“defense in depth”，但可考虑转义/随机边界。

## 6. 重点核对结论（未发现可绕过的项）

- **Proof 签名/验签**：`proof/chain.js:38-61` 的 canonical JSON 与 `scripts/verify-proof.mjs` 的独立实现规则一致（key 排序、数组 undefined→null、非有限数抛错）；`sign.js:210-284` 校验版本/算法/链/rootHash/链首身份/公钥/格式/keyId/Ed25519 签名；`server.js:8940-8950` 固定网关公钥，`proof/store.js:188-191` 默认固定公钥；`issue()` 先自验再落盘。未发现 canonical JSON 顺序、HMAC/EdDSA 混淆、公钥替换或篡改链可绕过；`createdAt` 未签名、单密钥无轮换、旧证明可重放是文档已列限制（另有 P2-2 的 GET 刷新问题）。
- **trace-id**：`trace-id.js:270-285` 用 HMAC-SHA256 对固定顺序 JSON 数组派生，`verify()` 恒定时间比较；`get/chain` 做 tenant+user 归属过滤（`trace-id.js:470-505`）；`server.js:8756-8786` 跨用户/未知统一 404；注册表有上限/过期/持久化节流。未发现远程伪造或越权读取；与 token 共用 `MIRROR_TOKEN_SECRET`、80-bit 截断、trace-index 非防篡改是文档已列残余。
- **observability**：spans 不主动记录 prompt/思维/工具 payload/脚本代码；`DROP_ATTR_KEYS`、键名/长度上限、正则脱敏均存在（`observability/store.js:50-110,139-182`）；owner 校验在 `get/list/stats`（`:1419-1447,1488-1520`）。未发现 prompt/密钥被主动采集；内容无关承诺的边界见 P2-9，性能见 P2-3。
- **netns / relay / 模型代理**：`buildDshSandboxArgs()` 默认 `--unshare-net`（`agent-runner.js:1049` 附近）；netns 下要求 UDS，失败 fail-closed（`:1620-1665`）；`model-relay.mjs:84-90` 只转发到挂载的代理 UDS；真实 key 仅在网关内存注入（`:338-339`）；DSH env 白名单排除 `MIRROR_*`/MUSE token（`:690-750`）；占位符、路径白名单、请求大小限制、方法限制存在。未发现 agent 可拿到真实 key 或经 relay 访问其他宿主服务；配额滥用见 P2-5，TTL/pause 见 P2-7。
- **上传/PDF**：`uploads/store.js:64-128` 拒绝符号链接/越界目录，写入用同目录 tmp+rename 并复核 realpath；`validateAttachmentPath()` 只允许当前会话 `uploads/` 直接子文件（`:245-310`）；`pdf-text.js:49,74` 使用 `spawnSync` + argv 数组、无 shell、stdin 输入，`firstPage/lastPage` 来自数值限制，未见命令注入/路径注入。阻塞事件循环见 P2-6。
- **MCP client DNS defer**：`client.js:1124-1135` 仅对 `EAI_*/ENOTFOUND/ETIMEOUT/ESERVFAIL/ECONNREFUSED/ENETUNREACH` 等 DNS 失败返回 URL 交由网关；网关 `navigate`（`server.js:1770-1781`）与 `createSession`（`:1704-1717`）均重新 `validateUrl()`，`validateUrl()` 在 DNS 失败时抛错（`input-validator.js:252-258`），BrowserUrlGuard 对每个请求再校验（`local-chrome-manager.js:549-553`）。因此 DNS defer **没有**让 SSRF 直接绕过网关；残留是 P2-10 的 DNS rebinding TOCTOU。
- **MCP 重试/错误信封**：`client.js:262-366` 只对 `idempotent` 调用重试（最多 2 次、300/900ms、3s 窗口），4xx/500/非幂等不重试；`X-Request-Id` 跨重试保持；401 续期一次；与 `TOOL-CONTRACT.md` §3 基本一致。错误信封映射/脱敏/hint 基本符合契约；超长截断问题见 P2-8。
- **认证/注册/限流**：`enforceMirrorLogin()`（`server.js:2248-2260`）在 `/api/auth/*` 与 health 之后、`/api/mirror/*` 之前执行（`:9097-9098`）；`registerAccessError()`（`:2262-2307`）按 admin token/requireLogin/allowOpenRegister 分支，与文档一致；登录失败 Map 有窗口清理和 5000 条上限（`:2130-2175`）；未发现密码/token 被日志打印。默认 demo 模式、无 IP 级限流是文档已列 P0/P1 残余。
- **sessions/connectors/script-sandbox**：`filterOwnedSessions()` 只返回 owner 会话；connector reset 要求显式 conversationId（`server.js:6112-6155`）且按 owner 存储；脚本路由 `resolveScriptTaskId()` 校验 task 归属（`:5454-5473`）并用会话级锁串行化；未发现这些新路由的明显注入/越权（自批问题见 P0-1）。

## 7. 建议测试（优先级从高到低）

1. **MCP 自批回归**：同用户 MCP token 对自有 pending 浏览器/脚本/联网请求 approve/deny → 必须 403；跨用户仍 403；验证无 site/always 授权写入。
2. **MCP 直建会话回归**：MCP token `POST /api/mirror/sessions` → 403，且无新会话/槽位变化。
3. **MCP knowledge 越权回归**：不同 conversation 的 MCP token 调 `/api/mirror/knowledge/search|read` → 403 或仅当前会话；`knowledge_search` 工具仍工作。
4. **sandbox GET token 泄露回归**：MCP token GET 自有已批准记录，响应不得含 `token`/`controlToken`；模型可见结果不得含 session token。
5. **并发槽位测试**：mock manager `maxSessions=1/2` 并发 `createSession()`，断言不超限、失败方收到 `MAX_SESSIONS`；覆盖 `destroySession` 清理期间新建。
6. **session owner 测试**：`POST /api/mirror/sessions` 后 `GET /api/mirror/sessions` 可见；destroy/账号删除后 owner Map 清理。
7. **proof 密钥轮换测试**：替换/删除 `proof-key.json` 后 `GET proof` + `POST verify` 应通过（重签）；未轮换时重复 GET rootHash 稳定。
8. **MCP 错误信封超长测试**：超 8000 字符 message 仍返回可 `JSON.parse` 的信封且 `error.code` 可读。
9. **observability 性能/脱敏测试**：2000 trace 文件下 `finishTask` 事件循环延迟；grader failureReason 含 prompt/secret 时 trace 不泄露原文。
10. **MCP token 暂停过期测试**：短 TTL + pause 超时后 resume，MCP 工具仍可调用（或明确返回可恢复错误）。
11. **DNS rebinding 实验**：可控 DNS 让 Node 与 Chromium 解析不同，验证请求不会到达私网 mock 服务（修复 P2-10 后）。
12. **PDF 阻塞测试**：安装 poppler 后并发上传 PDF，测量 `/api/mirror/health` 延迟（修复 P2-6 后）。

## 8. 未改代码声明

本次审查仅新建本报告 `CODE-REVIEW-v91-BACKEND.md`，**未修改任何产品代码、测试、文档或配置**，未启动/重启任何网关进程。
