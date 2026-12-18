# v47 离线回归测试报告

- 日期：2026-12-18（Asia/Singapore）
- 工作区：`/home/aoi/bishe/dockerdemo/`
- 环境：Node v24.23.0，WSL/Linux；全程离线，不使用真实 LLM、不触碰运行中的 8790、不读写真实 `mirror-gateway/.data`
- 结论：**全部通过，160/160 断言 PASS（3 个脚本均 exit 0）**，未发现已覆盖功能上的回归缺陷。

## 测试脚本与运行方式

| 脚本 | 说明 | 结果 |
| --- | --- | --- |
| `tests/v47-store-regression-test.mjs` | 直接调用 store/模块：PlanStore、TaskControlStore、ApprovalScopeStore、InboxStore、ArtifactStore、CompactionStore。临时 `MIRROR_DATA_DIR`，ArtifactStore 使用唯一临时 `.agent-workspaces/v47store<pid>/conv-v47-store-art` 并在 finally 删除 | **67/67 PASS** |
| `tests/v47-http-regression-test.mjs` | 隔离 temp gateway（动态空闲端口，本次运行 45199），temp `MIRROR_DATA_DIR` + fake DSH 子进程，走真实 HTTP/WebSocket | **54/54 PASS** |
| `tests/v47-mcp-regression-test.mjs` | 假 gateway（ephemeral 端口）+ 真实 stdio MCP server，验证 SPA 文案与 `browser_screenshot` MCP image block | **39/39 PASS** |

运行命令：

```bash
cd /home/aoi/bishe/dockerdemo
node tests/v47-store-regression-test.mjs
node tests/v47-http-regression-test.mjs
node tests/v47-mcp-regression-test.mjs
```

完整输出日志：
- `tests/v47-store-regression.log`
- `tests/v47-http-regression.log`
- `tests/v47-mcp-regression.log`

## 需求覆盖映射

### 1) TaskControl pause/resume 的 SIGSTOP/SIGCONT
- 位置：`v47-http-regression-test.mjs` 第 1 组。
- 假 DSH 每 100ms 流式输出，约 0.8s 完成；创建任务后立即调 `POST /api/mirror/task-control/:taskId/pause`。
- 证据：
  - `PASS pause: API pause -> 200 paused`
  - `PASS pause: fake DSH child SIGSTOPped (/proc state T) :: [{"pid":"82737","state":"T (stopped)"}]`
  - `PASS pause: child still stopped after 1.2s`
  - `PASS pause: task not done while paused :: status=running`
  - `PASS resume: API resume -> 200 running`
  - `PASS resume: child left state T (SIGCONT)`
  - `PASS resume: task reaches done`、`PASS resume: finalText contains FINAL_OK`、`PASS resume: task-control record done`

### 2) Plan approve 第二次返回 409 INVALID_STATE
- Store 侧（`v47-store-regression-test.mjs`）：
  - `PASS plan: second approve -> INVALID_STATE :: {"ok":false,"error":"INVALID_STATE","message":"计划已处理，不能重复批准","status":"approved"}`
  - 另外覆盖 reject 后再 approve/reject、approve 后再 reject、编辑计划文本、重载持久化、会话隔离。
- HTTP 侧（`v47-http-regression-test.mjs` 第 2 组，真实 `planMode:'draft'` 任务 + fake DSH）：
  - `PASS plan: first approve -> 200 + execution taskId`
  - `PASS plan: second approve -> 409 INVALID_STATE :: status=409 body={"ok":false,"error":"INVALID_STATE","message":"计划已处理，不能重复批准","status":"approved"}`
  - `PASS plan: reject after approve -> 409 INVALID_STATE`
  - `PASS plan: second approve does not spawn a third task (exactly 2) :: tasks=2`
  - `PASS plan: both plan tasks settle :: ["done","done"]`

### 3) approval-scopes：setSite / setAutoApproveAll / matches
- Store 侧 16 项：URL 归一化（`https://Example.COM:8443/... -> example.com:8443`）、显式 `always` / `never`、`autoApproveAll`、通配符 `*`、`never` 优先于 `autoApproveAll` 与通配符 `always`、`removeSite` 幂等、按用户隔离、重载持久化、非法 host/mode 拒绝。
- HTTP 侧：
  - `PASS scopes: POST site -> 200 normalized host/mode`
  - `PASS scopes: GET list reflects added site`
  - `PASS scopes: POST auto on -> autoApproveAll true`
  - `PASS scopes: matches() true under autoApproveAll via sandbox/request :: status=201 autoApproved=true`
  - `PASS scopes: matches() true for explicit always site via sandbox/request`
  - `PASS scopes: matches() false for unrelated host`
  - `PASS scopes: explicit never overrides (matches false)`
  - `PASS scopes: invalid mode -> 400 INVALID_MODE`、`PASS scopes: non-boolean auto -> 400 INVALID_ON`
  - `PASS scopes: DELETE site -> removed true`

### 4) inbox.item 广播
- Store 侧 10 项：类型/标题校验、添加、newest-first、未读过滤、`markRead`、`markAllRead`、删除、未读数、用户隔离、持久化。
- 真实广播侧（`v47-http-regression-test.mjs` 第 4 组）：
  - 通过 `POST /api/mirror/sandbox/control` 取控制 token，连接真实 `/ws/mirror/control/<conversationId>` WebSocket。
  - `PASS inbox: control WS hello received :: {"type":"hello","channel":"sandbox.control",...}`
  - 任务完成后收到：
    - `PASS inbox: control WS received inbox.item broadcast :: [{"type":"inbox.item","ts":"2026-12-18T14:25:56.257Z"}]`
  - 同时验证 inbox 落盘：`PASS inbox: task_done notification stored :: [{"type":"task_done","title":"任务已完成","id":"c1e9559bd264"}]`

### 5) artifacts 列表/读取/删除
- Store 侧 13 项：嵌套文件、排除 `uploads/`、隐藏文件和 symlink、kind 映射、稳定 12-hex id、读取内容/mime、路径穿越与绝对路径 `INVALID_PATH`、缺失 `NOT_FOUND`、工作区外 symlink `FORBIDDEN`、删除与越界删除保护。
- HTTP 侧（第 5 组，使用唯一工作区，按前端实际约定携带 `X-Conversation-Id`）：
  - `PASS artifacts: list includes files :: ["report.md","shot.png","sub/data.csv"]`
  - `PASS artifacts: list excludes uploads and hidden files`
  - `PASS artifacts: download returns 200 + content + mime :: status=200 ct=text/markdown; charset=utf-8`
  - `PASS artifacts: nested download works`
  - `PASS artifacts: traversal download rejected :: status=404 body={"ok":false,"error":"INVALID_PATH","message":"无效的交付物路径"}`
  - `PASS artifacts: delete returns ok + removes file`
  - `PASS artifacts: deleted file absent from list`
  - `PASS artifacts: deleting missing file -> 404`

### 6) compaction store 读写与 prompt prefix 注入
- Store 侧 14 项：空摘要拒绝、字段归一化、newest-first、latest、prefix 含 `[上下文压缩记录]` / `<compacted-summary>`、会话与用户隔离、重载持久化、clear。
- HTTP 端到端（第 6 组）：向临时数据目录写入 checkpoint，创建真实任务，fake DSH 把 stdin 落盘；断言注入顺序在用户 prompt 之前：
  - `PASS compaction: checkpoint seeded in temp data dir`
  - `PASS compaction: task settles done :: status=done`
  - `PASS compaction: fake DSH received prompt via stdin`
  - `PASS compaction: prefix injected before user prompt :: "[上下文压缩记录]\n以下是先前对话的压缩摘要，作为已确认的背景事实。...<compacted-summary>\nV47_COMPACT_SUMMARY ...\n</compacted-summary>\n[计划]\n..."`
  - 确认 fake DSH stdin 同时包含 `V47_COMPACT_PROMPT` 且 `[上下文压缩记录]` 出现在其之前。

### 7) SPA 策略文案存在
- 静态读取 `dsh-standalone/mcp-browser/server.js` 的 `INSTRUCTIONS` 块并逐条断言 16 个关键短语，全部 PASS，包括：
  - `SPA 页面策略`、`当前页面没有匹配的可访问链接`
  - `bash/curl`、`main.js`、`browser_extract_page`、`browser_search`、`场次/购票/showtimes`
  - `/showtimes`、`/cinema`、`/tickets`、`/movie`
  - `硬规则`、`连续失败 2 次`、`最多尝试 3 次`、`第 3 次失败必须换策略`
  - `非视觉模型会自动降级为文本元数据`
- 另外通过真实 MCP `initialize` 校验 `initialize.instructions` 同样含 SPA 策略、`browser_extract_page`、`bash/curl`、硬规则（`mcp: initialize.instructions carry SPA strategy :: len=1456`）。

### 8) browser_screenshot 的 MCP image block 结构
- 假 gateway 返回可控截图字节，真实 stdio MCP server 调用 `tools/call browser_screenshot`：
  - `PASS shot: exactly one image block :: ["text","image"]`
  - `PASS shot: text block before image block`
  - `PASS shot: image block keys are exactly {type,data,mimeType}`
  - `PASS shot: image mimeType is image/jpeg`
  - `PASS shot: image.data is canonical base64 matching original bytes`
  - `PASS shot: metadata has imageIncluded=true + bytes`
  - `PASS shot: text metadata does not duplicate base64`
  - `PASS shot: gateway received type=screenshot action :: {"type":"screenshot"}`
  - `PASS shot: includeImage=false returns no image block`
  - `PASS shot: png bytes sniffed as image/png despite declared jpeg`
  - `PASS shot: oversize returns no image block and is not isError`（74k > 64k 上限时降级为文本元数据）
  - `PASS shot: non-image data returns isError`
  - `PASS shot: non-boolean includeImage -> isError`

## 隔离与清理验证

- 每个脚本使用 `fs.mkdtempSync(path.join(os.tmpdir(), 'v47-...'))` 临时数据目录，finally 删除。
- HTTP 脚本动态申请空闲端口（本次 45199），不连接/不启动 8790；网关进程关闭后验证 `exitCode=0`。
- Fake DSH 进程按唯一临时脚本路径标记查找，结束时：
  - `PASS http: no orphan fake DSH child after shutdown :: []`
- 测试完成后手工复查：
  - `.agent-workspaces` 下无 `v47http*` / `v47store*` 残留（`none`）
  - `/tmp` 下无 `v47-http-*` / `v47-store-*` 残留（仅其他任务已有文件）
  - 无 `fake-dsh` / `v47-http` 相关残留进程（`none`）
- 确认没有改动真实 `mirror-gateway/.data`；网关进程均使用 `MIRROR_DATA_DIR=<temp>`。未触碰 8790。

## 发现的问题 / 观察（未改产品代码）

1. **观察（非本次回归失败）— artifacts 下载/删除不读取 `conversationId` 查询参数**
   - 位置：`mirror-gateway/server.js`
     - `handleArtifactsList`（2714 行）会读取 `url.searchParams.get('conversationId')` 并写入 `ctx.conversationId`（2716–2717 行）。
     - `handleArtifactsDownload`（2721 行）与 `handleArtifactsRemove`（2740 行）只调用 `userContextFrom(req, {})`，没有把 query 中的 `conversationId` 写入 `ctx`，因此只支持通过 `X-Conversation-Id` 请求头指定会话。
   - 影响：前端 `api-client.js` 的 identity headers 始终带 `X-Conversation-Id`，所以当前 UI 行为正常；但如果外部调用方只按 list 的写法传 `?conversationId=...` 而不带 header，download/delete 会落到随机 conversation 并返回 404。
   - 本测试按前端真实约定携带 `X-Conversation-Id` 验证通过；记录此 API 契约不一致供 lead 决定是否后续统一（本次未修改）。

2. 除此之外，本次覆盖的 8 个功能点均未发现回归缺陷；无产品代码改动。

## 未改动的路径

- 未改 `mirror-gateway/**`、`web/**`、`dsh-standalone/**` 下任何产品代码。
- 未重启/未请求 8790，未读写真实 `mirror-gateway/.data`、未修改真实用户数据。
- 本次仅新增/写入：
  - `tests/v47-store-regression-test.mjs` + `.log`
  - `tests/v47-http-regression-test.mjs` + `.log`
  - `tests/v47-mcp-regression-test.mjs` + `.log`
  - `tests/v47-regression-report.md`（本文件）
- 另运行既有 `v44-back-http-test.mjs` 作为环境基线（26/26 PASS，使用隔离端口 8795 与临时数据目录），未改该脚本。
