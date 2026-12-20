# MCP Browser Server（Personal Agent 内核 · 手）

连接 **DSH（大脑）** 与 **真实隔离浏览器（手）** 的 MCP server。DSH 通过
`dsh-mcp-client` 以 stdio 方式为每个用户/会话启动一个本进程；本 server 通过
`mirror-gateway` 的 HTTP API 驱动真实 Chromium 浏览器会话。

v79 起同一进程还暴露 **脚本沙盒** 工具（`script_sandbox_open` / `script_run` /
`script_sandbox_close` / `script_sandbox_status`）：在受限沙盒里运行 Python/Node/Bash
代码。它们不是浏览器工具，与浏览器沙盒相互独立（单独审批、单独生命周期、默认断网）。

- 原生 JSON-RPC 2.0 over stdio，**零第三方依赖**（Node.js >= 24，仅用 `node:*` 内置模块）。
- **多用户天然隔离**：session token 只保存在本进程内存的 `Map<sessionId, token>`，
  绝不写日志、绝不返回给模型；进程由 DSH 每用户/会话独立拉起，token 与浏览器状态不跨进程共享。
- **诚实原则**：所有文本都来自真实浏览器；搜不到就说 `no results`，不伪造任何搜索结果。
- 浏览器/知识工具返回给模型的文本默认截断到 **8000 字符**，避免撑爆上下文。
  脚本 `script_run` 结果上限为 24000 字符（`MCP_SCRIPT_RESULT_MAX_CHARS`），
  单流 stdout/stderr 额外裁剪到 8000 字符（`MCP_SCRIPT_STREAM_MAX_CHARS`），
  确保 `runId`/`exitCode`/`failureKind` 等元数据不被挤掉。

## 工具清单

DSH 会把这些工具注册为 `mcp__<serverName>__<tool>`，例如
`mcp__browser__browser_search`。

| 工具 | 参数 | 说明 |
|---|---|---|
| `browser_session_open` | `initialUrl?`, `viewport?` (`{width,height}`), `quality?` (`low\|normal\|high`) | 打开真实隔离浏览器会话。返回 `sessionId` / `wsPath`，**不返回 token**。 |
| `browser_navigate` | `url`, `sessionId?` | 导航到公网 URL。仅 http(s)，拦截本机/私网/云元数据/解析到私网的域名。 |
| `browser_search` | `query`, `engine?` (`google\|bing`), `sessionId?` | 真实导航到 Google/Bing 搜索页，等待约 2 秒后提取正文；无内容则 `no results`。 |
| `browser_extract_page` | `selector?`, `sessionId?`, `maxChars?` | 通过网关 CDP evaluate 提取 `document.body.innerText` 或指定元素的文本。表达式由服务端用 `JSON.stringify` 安全构造，模型无法注入 JS。 |
| `browser_click` | `selector`, `sessionId?` | 点击匹配 CSS 选择器的元素（真实 CDP 动作）。 |
| `browser_fill` | `selector`, `text`, `sessionId?` | 填入输入框；只回传填入长度，不回显文本（可能是密码）。 |
| `browser_scroll` | `deltaY`, `sessionId?` | 垂直滚动像素（正数向下）。 |
| `browser_key` | `key`, `sessionId?` | 发送按键（如 `Enter`、`Ctrl+A`）。 |
| `browser_screenshot` | `sessionId?` | 截图；只返回格式与大小元数据，base64 不返回给模型。实时画面走 `wsPath` 的 screencast。 |
| `browser_close` | `sessionId?` | 关闭会话，真实终止 Chromium 并清理临时 profile。 |
| `knowledge_search` | `query`, `limit?` | 检索当前用户的历史资料。 |
| `knowledge_read` | `sourceId`, `offset?`, `maxChars?` | 读取用户资料原文。 |
| `script_sandbox_open` | `reason?` | 申请/复用当前对话的脚本沙盒。没有沙盒时会弹人工审批卡并阻塞等待（最长约 5 分钟）；拒绝返回 `SANDBOX_DENIED`。返回 `sandboxId` / `workspace` / `languages` / `limits` / `networkGrant` / `reused?`。 |
| `script_run` | `language` (`python\|node\|bash`), `code`, `timeoutMs?`, `memoryMb?`, `network?` (`false` 默认 \\| `'allowlist'` \\| `true`) | 在沙盒中运行代码（代码走 stdin，不落临时文件）。返回 `stdout`/`stderr`（已截断）、`exitCode`、`signal`、`timedOut`、`failureKind`、`network`、`durationMs`、`runId` 等。`network:true` 需额外联网审批；`'allowlist'` 白名单域名免审批、其他公网 host 逐 host 审批。 |
| `script_sandbox_close` | 无 | 立即销毁当前对话脚本沙盒（不删 workspace 文件）。TTL 到期会自动回收，通常无需主动关闭。 |
| `script_sandbox_status` | 无 | 只读查询当前对话脚本沙盒（是否存在、workspace、限制、networkGrant/白名单 host 授权、runCount、最近使用时间）；不触发审批。 |

所有浏览器工具都可省略 `sessionId`：自动复用本进程最近打开的会话（单进程单用户/会话）。
所有失败的工具调用均以 MCP 标准 `isError:true` 返回，不会导致 server 崩溃；content 是
统一错误信封 JSON（`ok:false` + `error:{code,message,retryable,hint}`，同时保留顶层
`code`/`message`/`hint`/`retryable` 兼容字段）。完整契约、错误码表与重试规则见
[`TOOL-CONTRACT.md`](./TOOL-CONTRACT.md)。
脚本工具被拒（`SANDBOX_DENIED` / `NETWORK_DENIED` / `INVALID_LIMIT` 等）会返回
`isError:true` 的结构化错误信封（`error.code` + `error.retryable` + `error.hint`），提示
agent 如实告知用户、不要换个说法重试或绕过；而脚本真实执行后的
`NONZERO_EXIT` / `TIMEOUT` / `MEMORY_LIMIT` 等（带 `failureKind`/`exitCode`）是正常
工具结果，不是 `isError`。`browser_session_open` 创建会话成功但初始导航失败是
`ok:false` 的部分失败（仍不是 `isError`），同样带 `error` 信封与 `navigation` 详情。

### 工具错误契约与有界重试（v84）

- **错误信封**：`isError:true`，text 为 JSON
  `{ok:false, code, message, retryable, hint, error:{code, detailCode?, message, retryable, hint}}`。
  机器消费请读 `error.code`（规范分类，闭合集合：`INVALID_ARGUMENT`、`NAVIGATION_BLOCKED`、
  `NAVIGATION_FAILED`、`NAVIGATION_TIMEOUT`、`TIME_UP`、`SANDBOX_DENIED`、
  `SANDBOX_REQUEST_EXPIRED`、`SANDBOX_TASK_FINISHED`、`NETWORK_DENIED`、
  `NETWORK_REQUEST_EXPIRED`、`NETWORK_REQUEST_CANCELLED`、`STALE_REF`、`SELECTOR_NOT_FOUND`、
  `AMBIGUOUS_MATCH`、`ACTION_FAILED`、`BROWSER_UNAVAILABLE`、`SESSION_REQUIRED`、`TIMEOUT`、
  `INTERNAL`、`SCRIPT_SANDBOX_CLOSED`、`SEARCH_FAILED`），以及 `error.retryable` / `error.hint`。
  顶层 `code` 保留网关/旧版细分码（如 `INVALID_LANGUAGE`、`STALE_REF`、`SANDBOX_DENIED`）。
- **有界重试**：仅对**只读/幂等**网关调用（evaluate、locate/find/screenshot、knowledge
  search/read、script-sandbox status）在传输层自动重试：网络错误、超时、HTTP 408/502/503/504，
  最多 2 次（总 3 次尝试），退避 300ms / 900ms，重试阶段墙钟 < 3s；每次尝试携带同一个
  `X-Request-Id`。4xx 业务错误（400 INVALID_*、403 SANDBOX_DENIED/NETWORK_DENIED、409、
  `STALE_REF` 等）不重试。`sandbox/acquire`、navigate、`script-sandbox/open|run|close`、
  session DELETE 等有副作用的调用**不会自动重试**（网关未对这些路由实现幂等键，重试可能
  重复创建沙盒/执行脚本）；401 的 token 续期是一次显式认证恢复，不是传输重试。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MIRROR_GATEWAY_URL` | `http://127.0.0.1:8790` | mirror-gateway 地址。 |
| `MIRROR_TOKEN` | 空 | 可选。内部 `/internal/browser/*` 接口的 Bearer token 覆盖值。留空时使用创建会话时拿到的 session token（gateway 团队已确认接受合法 session token）。 |
| `MCP_MAX_RESULT_CHARS` | `8000` | 浏览器/知识工具结果默认截断长度（范围 200–100000）。 |
| `MCP_SCRIPT_RESULT_MAX_CHARS` | `24000` | `script_run` 完整结果 JSON 的截断长度（范围 2000–100000）。 |
| `MCP_SCRIPT_STREAM_MAX_CHARS` | `8000` | `script_run` 单流 stdout/stderr 再裁剪长度（范围 200–50000；网关已先按 64KB/流截断）。 |
| `MCP_GATEWAY_TIMEOUT_MS` | `30000` | 单次网关 HTTP 请求超时（毫秒）。 |
| `MCP_SCRIPT_SANDBOX_OPEN_TIMEOUT_MS` | `320000` | 脚本沙盒 open 的 HTTP 等待上限（覆盖约 5 分钟人工审批；范围 30000–600000）。 |
| `MCP_SCRIPT_SANDBOX_RUN_TIMEOUT_MS` | `460000` | 脚本 run 的 HTTP 等待上限（审批等待 + run 上限 + 余量；范围 60000–900000）。 |
| `MCP_SEARCH_WAIT_MS` | `2000` | 搜索页导航后等待渲染的毫秒数。 |
| `DSH_USER_ID` / `DSH_SESSION_ID` | 空 | DSH 拉起进程时注入的身份标识，仅用于诊断日志，**不返回给模型**。 |
| `MUSE_USER_ID` / `MUSE_TENANT_ID` / `MUSE_CONVERSATION_ID` / `MUSE_TASK_ID` | 空 | 网关身份头 `X-User-Id` / `X-Tenant-Id` / `X-Conversation-Id` / `X-Task-Id` 的来源；由 agent-runner 注入，模型不可伪造。缺省时请求头不带该字段。 |
| `MUSE_SUBAGENT_ID` | 空 | 可选；子代理归属审计字段，放入脚本 open/run 的 body（不进入沙盒 key，子代理共享父对话沙盒）。 |

## 被 DSH MCP client 配置

在 DSH 的 MCP 配置里增加一条（`- id: mcp-browser`），`transport: stdio`，
`command` 指向 `node`，`args` 指向本目录的 `server.js`。`dsh-mcp-client` 会对
stdio 先做一次探测进程再做正式连接，注意命令要能在干净环境里启动。

```yaml
- id: mcp-browser
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: browser
    transport: stdio
    command: node
    args:
      - /home/aoi/bishe/dockerdemo/dsh-standalone/mcp-browser/server.js
    # DSH 会为每个用户/会话单独拉起一个进程并注入身份：
    env:
      DSH_USER_ID: !!js process.env.DSH_USER_ID
      DSH_SESSION_ID: !!js process.env.DSH_SESSION_ID
      MIRROR_GATEWAY_URL: http://127.0.0.1:8790
      # 可选：若 gateway 内部接口使用独立 token，由部署注入同一个值：
      # MIRROR_TOKEN: !!js process.env.MIRROR_INTERNAL_TOKEN
```

注册后模型看到的工具名为 `mcp__browser__browser_*`。

## 手动自检（不依赖 gateway）

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node server.js
```

应返回合法的 `initialize` 结果与 `tools/list`（19 个工具：13 个 `browser_*`、2 个
`knowledge_*`、4 个 `script_*`）。对话式调用工具用
`tools/call`，例如 `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"browser_extract_page","arguments":{"maxChars":500}}}`。
未打开会话时工具返回 `isError:true` 与清晰提示，而不是崩溃。

## 网关内部接口约定（由 gateway 团队实现，本 server 按约定调用）

- `POST /internal/browser/:sessionId/evaluate` body `{expression}` → `{ok:true, value}`。
  `expression` 由本 server 用 `JSON.stringify` 安全构造，不含用户原始 JS。
- `POST /internal/browser/:sessionId/action` body `{type, selector?, text?, key?, deltaY?}`，
  `type ∈ {click,fill,scroll,key,screenshot}`；screenshot 返回 `{ok:true, data:<base64>, mimeType}`。
  若网关尚未实现这些接口，工具会返回清晰错误，不会伪造成功。

### 脚本沙盒路由（v79，mirror-gateway 实现）

所有脚本路由都带身份头 `X-User-Id` / `X-Tenant-Id` / `X-Conversation-Id` /
`X-Task-Id`（来自 `MUSE_*` 环境变量；模型入参里没有 conversationId/workspace/
sandboxId）。若配置了 `MIRROR_TOKEN`，同时带 `Authorization: Bearer <token>`。

- `POST /api/mirror/script-sandbox/open` body `{reason?, taskId?}` →
  `{ok:true, sandboxId, workspace, languages, limits, networkGrant, networkHostGrants,
  reused, temporary, decisionScope, sandboxRequestId?, ...}`。无沙盒时网关发
  `sandbox.request` 审批卡并**阻塞**到用户决定（最长 300s）。拒绝 → HTTP 403
  `SANDBOX_DENIED`；审批超时 → HTTP 408 `SANDBOX_REQUEST_EXPIRED`；任务结束/取消 →
  HTTP 409 `SANDBOX_TASK_FINISHED`。`temporary:true`（审批 `once`）会在本次 run 后销毁。
- `POST /api/mirror/script-sandbox/run` body
  `{language, code, timeoutMs?, memoryMb?, network, taskId?, subagentId?}`（`network`
  为 `false` / `'allowlist'` / `true`，默认 `false`）→ 运行结果
  `{ok, error?, message?, stdout, stderr, stdoutBytes, stderrBytes, stdoutTruncated,
  stderrTruncated, exitCode, signal, timedOut, outputLimitExceeded, failureKind, network,
  isolation, durationMs, runId, limits, ...}`。无 live 沙盒时 run 自己先走 open 审批。
  参数非法为 HTTP 400/413 `INVALID_LANGUAGE` / `INVALID_CODE` / `INVALID_NETWORK_MODE`
  / `INVALID_LIMIT`。`network:true` 联网审批被拒 → HTTP 403 `NETWORK_DENIED`、超时 →
  408 `NETWORK_REQUEST_EXPIRED`、任务取消 → 409 `NETWORK_REQUEST_CANCELLED`（脚本不运行）。
  `network:'allowlist'` 不预先审批；非白名单 host 被拒只影响该 host（run 仍 200，
  `network.requests[]` 里 `allowed:false`），不是整次失败。**已执行结果**（含
  `NONZERO_EXIT` / `TIMEOUT` / `MEMORY_LIMIT` / `OUTPUT_LIMIT` / 隔离不可用 /
  `CODE_TOO_LARGE` 等）以 HTTP 200 + `ok:false` + 明确 error 码返回。
- `POST /api/mirror/script-sandbox/close` body `{}` →
  `{ok:true, closed, sandboxId?, conversationId}`；无活动沙盒
  （`SANDBOX_NOT_FOUND`/`NO_SANDBOX`）被容忍为 `closed:false`（不报错）。
- `GET /api/mirror/script-sandbox/status?conversationId=...` →
  `{ok:true, conversationId, exists, sandbox: describe()|null, grants:{sandbox, network, hosts}}`；
  `script_sandbox_status` 用它，只读、不触发审批。
- `GET /api/mirror/script-sandbox/pending?conversationId=...` 由网关提供；本 MCP server
  不调用它（审批期间 `open`/`run` 的 HTTP 响应会一直等待到决定）。
- 审批通过/拒绝走 `sandbox.request` 事件与 `/api/mirror/sandbox/:id/(approve|deny)`，
  与本 server 无关；本 server 只等 HTTP 响应。

**错误映射（MCP 侧）**：网关 4xx/`ok:false` 且不是"已执行结果"的错误（`SANDBOX_DENIED`
/ `SANDBOX_REQUEST_EXPIRED` / `NETWORK_DENIED` / `INVALID_LIMIT` / ...）→ 工具
`isError:true` + 统一错误信封
`{ok:false, code, message, retryable, hint, error:{code, detailCode?, message, retryable, hint}}`；
`hint` 明确要求如实告知用户、不要换个说法/换域名重试。`SANDBOX_DENIED` / `NETWORK_DENIED` /
审批超时 / 任务结束等均为 `retryable:false`，且脚本 `open`/`run`/`close` 在传输层不会被自动重试
（有副作用，避免重复建沙盒或重复执行代码）。已执行的 `ok:false` 结果（带 `failureKind`/
`exitCode`）→ 正常工具结果（非 `isError`），由模型根据 `exitCode`/`failureKind`/`network.requests` 判断。

**部署注意**：`script_run` 的 HTTP 等待可达 460s（审批等待 + 运行 + 余量）。DSH 的
`mcp-browser.patch.yml` 中 `toolCallTimeoutMs` 必须 ≥ 该值（含余量），否则 DSH 会在
审批/运行结束前中止工具调用；当前模板为 330000，需由 gateway/agent-runner 侧调大。

### 网络隔离（v87-netns）

DSH 沙盒默认运行在独立网络命名空间（bwrap `--unshare-net`，仅 `lo`），无法访问宿主
回环/TCP 服务或外网。MCP 子进程与网关之间只走 bind-mount 的 Unix socket
（`MUSE_MCP_SOCKET=/tmp/mcp-gateway.sock`，`client.js` 用 `http.request({ socketPath })`），
不依赖网络命名空间，因此浏览器/知识/脚本工具在 netns 内仍可用；模型流量由沙盒内
`model-relay.mjs` 转发到模型代理 UDS，与 MCP 通道相互独立。详见仓库根目录 `NETNS.md`。
