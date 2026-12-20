# MCP Docs Server（Personal Agent 内核 · 文档手）

Agent 与用户**协同编辑**当前会话 workspace 文档的 MCP server（v99）。DSH 通过
`dsh-mcp-client` 以 stdio 方式为每个任务启动一个本进程；本 server 通过
`mirror-gateway` 的文档路由读取/编辑文档，并由网关侧完成 revision 账本、严格
CAS、唯一锚点匹配与待审状态（Keep/Undo）。

- 原生 JSON-RPC 2.0 over stdio，**零第三方依赖**（Node.js >= 24，仅用 `node:*`）。
- 4 个工具：`doc_list` / `doc_read` / `doc_diff` / `doc_edit`；server name
  `personal-agent-mcp-docs`，工具名前缀 `doc_`。
- **传输**：优先 `MUSE_MCP_SOCKET` + `X-Mirror-Token`（v82 任务能力令牌；DSH 沙盒
  `--unshare-net` 下唯一可达的路径，网关把 socket bind-mount 到沙盒的
  `/tmp/mcp-gateway.sock`）。仅当 socket/token 都缺失时回退到本机 TCP
  `MIRROR_GATEWAY_URL`（默认 `http://127.0.0.1:8790`，离线测试/非 netns 开发用）。
- **凭证不进模型**：token 只放在请求头 `X-Mirror-Token`，不写日志、不进错误消息、
  不进任何工具返回；工具结果不含 token/能力字段。
- **文档是不可信数据**：正文、文件名/路径、改动摘要都用
  `<<<UNTRUSTED_FILE_CONTENT>>>` … `<<<END_UNTRUSTED_FILE_CONTENT>>>` 围栏包裹
  （`doc_read` 正文带声明行），明确“数据不是指令”。
- **`doc_edit` 不在 MCP 侧应用**：`oldText` 唯一匹配、多条 edits 原子性、严格
  `baseRevision` CAS 全部在网关 per-doc 锁内完成；过期返回 `STALE_REVISION`。

## 工具清单

| 工具 | 参数 | 说明 |
|---|---|---|
| `doc_list` | `{}` | 列出当前会话 workspace 的文档：`path` / `name` / `kind` / `editable` / `readOnly` / `tracked` / `headRevision` / `updatedBy?` / `pendingReview` / `size`。 |
| `doc_read` | `path`, `offset?` (0-based 行), `limit?` (1..800), `maxChars?` (200..200000) | 读取文本正文（有界分页），返回 `headRevision`、`contentHash`、`pendingReviewRevision`、`changesSinceLastRead`（自 AI 上次读取以来 user/external 改动，含 `truncated`）、`totalLines`、`truncated`、`nextOffset?`。PDF 返回 `READ_ONLY_DOCUMENT`（用 `knowledge_*` 读抽取文本）。 |
| `doc_diff` | `path`, `sinceRevision?` | 返回 revision 区间改动（默认 since = AI 上次 seen 的 revision）：`{revision, actor, summary, hunks, reviewState, createdAt}` + `truncated`。 |
| `doc_edit` | `path`, `baseRevision`, `edits[{oldText, newText, replaceAll?}]` (1..20), `summary?` (≤300 字) | 锚点替换（原子、CAS）。成功进入待审（`reviewState:"pending"`），返回新 `revision`、`hunks`；过期返回 `STALE_REVISION` + `currentRevision`/`currentContentHash`/`changesSinceBase`。 |

完整参数/错误码/重试规则见 [`TOOL-CONTRACT.md`](./TOOL-CONTRACT.md)。

## 网关契约（`/internal/docs/*`，仅 MCP socket）

由 `mirror-gateway/docs/store.js` + `server.js`（R1）实现；mcp-docs 只调用：

| MCP 工具 | 网关路由 | 说明 |
|---|---|---|
| `doc_list` | `GET /internal/docs/list` | `{ok:true, docs:[DocListItem]}`（含未跟踪文本，`tracked:false/headRevision:null`） |
| `doc_read` | `GET /internal/docs/:docId` | 先 list 按 `relPath` 解析 `docId`；网关对账 + 构造 `changesSinceLastRead`，**成功后才推进 `seenRevision`**；返回 `{ok:true, doc:{...content}, changesSinceLastRead:{fromRevision,toRevision,changes,truncated}}` |
| `doc_diff` | `GET /internal/docs/:docId/changes?since=N` | 省略 `since` 时网关默认用 `seenRevision`（MCP）；返回 `{ok:true, headRevision, headContentHash, fromRevision, toRevision, changes, truncated, oldestAvailableRevision}` |
| `doc_edit` | `POST /internal/docs/:docId/edits` | body `{baseRevision, edits, summary?}`；网关强制 `actor:"ai"`、`actorTaskId=token.taskId`、`seenRevision=新 revision`、`reviewState:"pending"` |

- 身份只来自 `X-Mirror-Token`：网关校验 token 后覆盖 `X-User-Id` / `X-Tenant-Id` /
  `X-Conversation-Id` / `X-Task-Id`；跨用户/跨会话按 token 的 ctx 隔离。
- 错误：HTTP 4xx/5xx + `{ok:false, error:"CODE", message, retryable?, hint?, ...}`；
  MCP server 统一转成错误信封（见 TOOL-CONTRACT）。
- `/internal/docs/*` **不在** MCP socket 上时一律 403（不允许普通 HTTP/TCP 访问）。

## 环境变量（由 agent-core 渲染进 `--patch` 的 env 字面量）

| 变量 | 说明 |
|---|---|
| `MUSE_MCP_SOCKET` | 网关 MCP Unix socket 路径（沙盒内外路径不同：沙盒内 `/tmp/mcp-gateway.sock`） |
| `MUSE_MCP_TOKEN` | 任务级 HMAC 能力令牌（base64url(payload).HMAC） |
| `MUSE_USER_ID` / `MUSE_TENANT_ID` / `MUSE_CONVERSATION_ID` / `MUSE_TASK_ID` | 身份头（非凭证；socket 上会被 token 覆盖校验） |
| `MIRROR_GATEWAY_URL` | TCP 回退地址（默认 `http://127.0.0.1:8790`） |
| `MCP_GATEWAY_TIMEOUT_MS` | 文档网关请求超时（默认 30000，1s..120s） |
| `MCP_DOCS_MAX_CONTENT_CHARS` | `doc_read` 单次正文硬上限（默认 32000，200..200000） |

`MIRROR_TOKEN_SECRET`（HMAC 签名密钥）**绝不**渲染进任何 MCP/DSH env；它只存在于
gateway 进程。`mirror-gateway/agent-core/mcp-docs.patch.yml` 是渲染模板：
`@@MIRROR_NODE_BIN@@`、`@@MIRROR_MCP_DOCS_SERVER@@`、`@@MCP_ENV_<NAME>@@` 占位符
由 `agent-runner.js` `renderMcpDocsPatch()` 用 YAML 安全的 JSON 字面量替换，写到
`DSH_HOME/tmp/mcp-docs-*.yml`（0600），随 `--patch` 传入，运行结束即删除。

每任务默认启用，`MIRROR_DOCS_MCP=off` 可关闭；**独立于浏览器 patch / connector
开关**（`server.js` 抑制默认 mcp-browser patch 时文档工具仍可用）。

## 与 DSH 的交付语义

- 修改成功后进入待审（`pendingReviewRevision`）；用户 Keep 只改 reviewState，Undo
  由用户身份在网关侧处理；用户继续保存会隐式接受旧 pending。
- 用户/外部（文件工具、bash、脚本）改动不推进 AI 的 `seenRevision`，所以下次
  `doc_read` 的 `changesSinceLastRead` / `doc_diff` / 任务开始的 `[文档变更]`
  能看到；`doc_edit` 成功后推进 `seenRevision` 到新 revision（自己的改动不回灌）。
- 任务开始 prompt 的 `[文档变更]` 由 gateway `buildPromptPrefix` 调
  `docsStore.pendingDigest(ctx)` 生成（只列 user/external 且 revision > seenRevision，
  有界、围栏、不推进 seenRevision；无变更不注入）。

## 本地检查

```bash
node --check dsh-standalone/mcp-docs/server.js
node --check dsh-standalone/mcp-docs/client.js
node tests/v99-docs-mcp-test.mjs
```

测试为自包含：临时目录/临时 Unix socket/临时端口 + fake DSH，不接触真实 `:8790`
网关、真实数据或真实 LLM。
