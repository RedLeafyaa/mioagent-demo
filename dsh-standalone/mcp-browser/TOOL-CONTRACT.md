# 工具契约（v84-tools）：结构化错误 + 有界重试

适用范围：`dsh-standalone/mcp-browser/server.js` 暴露的全部 19 个 MCP 工具
（13 个 `browser_*`、2 个 `knowledge_*`、4 个 `script_*`），以及其传输层
`client.js` 对 mirror-gateway 的 HTTP 调用。

目标：失败可机读、可分类、可行动；瞬时只读错误做有界重试；副作用调用永不自动重试；旧调用方兼容。

## 1. 错误信封

所有**失败的**工具调用返回 MCP `isError:true`，`content` 只有一个 `text` 块，内容是 JSON：

```json
{
  "ok": false,
  "code": "INVALID_LANGUAGE",
  "message": "language 只能是 python、node 或 bash",
  "retryable": false,
  "hint": "language 只能是 python、node 或 bash。",
  "error": {
    "code": "INVALID_ARGUMENT",
    "detailCode": "INVALID_LANGUAGE",
    "message": "language 只能是 python、node 或 bash",
    "retryable": false,
    "hint": "language 只能是 python、node 或 bash。"
  }
}
```

约定：

- **机器消费读 `error.code` / `error.retryable` / `error.hint`**。
- `error.code` 是规范分类（见下表，闭合集合）；`error.detailCode` 仅在网关/旧版细分码与规范分类不同时出现（如 `INVALID_LANGUAGE`、`NO_SESSION`、`NOT_FOUND`）。
- 顶层 `ok:false`、`code`、`message`、`retryable`、`hint` 是**兼容别名**：旧调用方（含 `tests/v50-ref-test.mjs`、`tests/v58-delivery-test.mjs`、`tests/v79` 风格的解析）继续可用。顶层 `code` 保留旧细分码（如 `INVALID_LANGUAGE`、`INVALID_LIMIT`、`SANDBOX_DENIED`、`STALE_REF`、`TIME_UP`）；当网关只给出 `HTTP_502` 这类原生状态码时，顶层 `code` 回落为规范分类。
- `message` 会经过脱敏（`Bearer ...` 替换为 `Bearer [redacted]`）并截断到 2000 字符；错误信封整体截断上限 8000 字符。
- `hint` 是给模型的可执行建议，永远不会为空。客户端不得依赖 `message` 文本做分类（它是给人看的）。

### 1.1 特例（不是 `isError` 的失败形态）

1. **`browser_session_open` 初始导航失败**：会话已经创建，是部分失败，仍是正常工具结果
   （`isError` 不设为 true），但 `ok:false`、`status` 为 `navigation_failed` /
   `navigation_timeout`，并携带与上表一致的 `error:{code,message,retryable,hint}`、
   顶层 `code`/`retryable`/`hint` 以及 `navigation:{ok:false,code,message,...}`。
   常用 `error.code`：`NAVIGATION_BLOCKED`、`NAVIGATION_FAILED`、`NAVIGATION_TIMEOUT`、
   `SESSION_REQUIRED`。
2. **`script_run` 已执行结果**：脚本真实执行后返回 HTTP 200 + `ok:false` 且带
   `failureKind` / `exitCode` / `timedOut` 等（`NONZERO_EXIT`、`TIMEOUT`、`MEMORY_LIMIT`、
   `OUTPUT_LIMIT`、`SPAWN_FAILED` 等）是正常的代码执行输出，不是工具错误，不套信封；
   模型按 `exitCode` / `failureKind` / `network.requests` 判断。未执行的拒绝（审批被拒、
   参数非法、沙盒不存在等）才返回 `isError:true` + 错误信封。
3. **成功结果**：保持原有文本/JSON/图片块格式不变（例如 `browser_screenshot` 的
   `[text metadata, image block]`、`script_run` 的扁平 JSON），没有新增 `outputSchema`。

## 2. 规范错误码表

`retryable` 的语义：`true` = 该类失败属于**瞬时**类别，幂等只读请求可能在传输层被自动有限重试
（或在状态刷新后成功）；`false` = 不要原样重试，按 `hint` 换策略/换参数/如实告知用户。
`retryable` 不代表可以无条件重复有副作用的调用。

| 规范 code | retryable | 触发/映射 | 模型应做什么（hint 摘要） |
|---|---|---|---|
| `INVALID_ARGUMENT` | false | 本地参数校验失败；网关 `INVALID_*`（`INVALID_LANGUAGE`、`INVALID_LIMIT`、`INVALID_CODE`、`INVALID_QUERY`、`INVALID_SOURCE`、`INVALID_URL`、`INVALID_LOCATOR`、`INVALID_SELECTOR` 等）、`EMPTY_CODE`、`CODE_TOO_LARGE`、`EVALUATION_FAILED`、HTTP 400/413/422 | 按 description/inputSchema 修正参数后再试一次；不要原样重试 |
| `NAVIGATION_BLOCKED` | false | 本机/私网/链路本地/云元数据/非 http(s) URL 被拦截 | 不要改写地址或换协议重试；改用公网可达链接或如实告知用户 |
| `NAVIGATION_FAILED` | false | 页面加载失败、Chrome 网络错误页、`NAVIGATE_FAILED`、`NAVIGATION_ERROR` | 不要对同一 URL 反复重试；换真实链接/来源或如实告知 |
| `NAVIGATION_TIMEOUT` | false | 页面在等待预算内未完成加载 | 不要连续重试同一 URL；稍后 extract/locate 看状态或换更轻量页面 |
| `TIME_UP` | false | 只交付模式：deadline/`finalizing` 后拒绝 `browser_*` 与 `script_*` | **立即停止调用任何工具**，用已确认证据输出最终答复并列出未确认项 |
| `SANDBOX_DENIED` | false | 用户拒绝浏览器/脚本沙盒申请、`USER_DENIED_SANDBOX`、`SANDBOX_REQUEST_NOT_APPROVED` | 不要换个说法重试，也不要改调其他工具/换网络模式绕过；如实告诉用户 |
| `SANDBOX_REQUEST_EXPIRED` | false | 沙盒审批约 5 分钟未决定（HTTP 408） | 不要自动重试弹卡；如实告诉用户审批超时，用户要求时可稍后再试一次 |
| `SANDBOX_TASK_FINISHED` | false | 任务结束/取消导致审批撤销（HTTP 409） | 不要继续重试；如实告知用户 |
| `NETWORK_DENIED` | false | 用户拒绝 `network:true` 完整出网审批（HTTP 403） | 不要重试、不要换域名/网络模式绕过；如实告诉用户，可改用不联网方案 |
| `NETWORK_REQUEST_EXPIRED` | false | 联网审批超时（HTTP 408） | 不要自动重试弹卡；如实告知审批超时 |
| `NETWORK_REQUEST_CANCELLED` | false | 联网审批因任务取消撤销（HTTP 409） | 不要重试；如实告知用户 |
| `STALE_REF` | false | 页面/ref/revision 已变化，点击/填写未执行 | 重新 `browser_locate`（或 `browser_find`）拿新 ref+revision 后再操作；不要用旧 ref/selector 重试 |
| `SELECTOR_NOT_FOUND` | false | `NO_MATCH`、`TARGET_NOT_FOUND`、`SELECTOR_NOT_FOUND` | 不要重复猜同一个选择器；先 locate/find 或改用 `by:"text"`；连续 2 次失败换策略 |
| `AMBIGUOUS_MATCH` | false | `AMBIGUOUS`（多元素匹配） | 查看候选，用 `nth` 或唯一 selector / 更精确的 `by` 条件 |
| `ACTION_FAILED` | false | `ELEMENT_DISABLED`、`OBSCURED`、`POINT_OUT_OF_BOUNDS`、`FILL_FAILED` | 重新 locate/screenshot 确认页面状态后再决定是否试一次；不要连续盲试 |
| `BROWSER_UNAVAILABLE` | true | `GATEWAY_UNREACHABLE`、`CDP_UNAVAILABLE`、`BROWSER_UNAVAILABLE`、`SESSION_CREATE_FAILED`、`MAX_SESSIONS`、HTTP 502/503、其它传输网络错误（重试耗尽后仍可能归此码） | 瞬时类；幂等只读请求已在传输层自动有限重试，有副作用的申请/导航/运行不会自动重试；仍失败如实告知用户，不要反复调用 |
| `SESSION_REQUIRED` | false | `NO_SESSION`、`SESSION_NOT_FOUND`、`TOKEN_EXPIRED`、`UNAUTHORIZED`、HTTP 401（续期失败后） | 先调用 `browser_session_open` 申请/复用会话；会话已关闭需重新打开 |
| `TIMEOUT` | true | 传输层请求超时（fetch/socket timeout）、`REQUEST_TIMEOUT`、`GATEWAY_TIMEOUT`、HTTP 408/504（非审批专属码时） | 瞬时类；幂等只读请求已自动有限重试；有副作用的操作不要原样重复提交，先确认状态或如实告知 |
| `INTERNAL` | false | 网关/工具内部错误：`GATEWAY_ERROR`、`INTERNAL_ERROR`、`BAD_RESPONSE`、HTTP 403/404/5xx（非上述特定码）、`SCRIPT_SANDBOX_CREATE_FAILED`、`SCRIPT_TASK_NOT_OWNED`、`INVALID_TASK_ID`、`CONVERSATION_REQUIRED`、`INVALID_SCOPE` 等部署/身份问题、未知代码 | 如实告知用户；不要用相同参数反复重试（部分码有专项 hint，如部署/环境问题） |
| `SCRIPT_SANDBOX_CLOSED` | false | `NO_SANDBOX`、`SANDBOX_NOT_FOUND`、`SANDBOX_DESTROYED`、`SCRIPT_SANDBOX_CLOSED` | 重新调用 `script_sandbox_open`（或直接 `script_run` 按需申请审批），不要重试同一次运行 |
| `SEARCH_FAILED` | false | `browser_search` 两个引擎都没有可用结果 | 不要反复换关键词/引擎搜同一目标；改用 `browser_navigate` 打开真实可达 URL 或如实告知无结果 |

补充：`knowledge_read` 的未知/越权 `sourceId`（网关 HTTP 404 `NOT_FOUND`）归为
`INVALID_ARGUMENT`，专项 hint 要求先用 `knowledge_search` 确认 sourceId，不要用编造的
sourceId 重试。`script_sandbox_close` 在无活动沙盒时把 `NO_SANDBOX` / `SANDBOX_NOT_FOUND`
容忍为 `ok:true, closed:false`（不是错误）。

## 3. 传输层有界重试（`client.js`）

`HTTP_RETRY_POLICY = { maxRetries: 2, backoffMs: [300, 900], totalRetryWindowMs: 3000 }`

- **只重试纯读/幂等调用**：
  - `POST /internal/browser/:id/evaluate`（服务端构造的只读探针/抽取表达式）
  - `POST /internal/browser/:id/action` 且 `type ∈ {locate, find, screenshot}`
  - `POST /internal/knowledge/search`、`POST /internal/knowledge/read`
  - `GET /api/mirror/script-sandbox/status`
- **可重试的瞬时失败**：网络/连接错误、请求超时（`TimeoutError`/`AbortError`）、HTTP `408/502/503/504`。
- **不重试**：所有 4xx 业务错误（`400 INVALID_*`、`401` 续期失败、`403 SANDBOX_DENIED/NETWORK_DENIED`、`409` 任务结束、`STALE_REF`（HTTP 200 + `ok:false`）、`NO_MATCH` 等 `ok:false` 业务结果）、HTTP 500、以及任何非幂等调用。
- **次数与退避**：最多重试 2 次（初始 + 2 = 3 次尝试），退避 300ms、900ms；重试阶段（退避 + 重试尝试）墙钟受 `totalRetryWindowMs=3000ms` 约束，重试尝试的超时被剩余窗口截断（初始尝试仍用调用方自己的 timeout）。重试总附加时间 < 3s。
- **幂等键**：每次逻辑请求（`request()` 调用）生成一个 `X-Request-Id`，在 token 续期重放和所有瞬时重试中**保持不变**。这正是为什么只对只读请求重试：即使网关将来据此去重，也无需为副作用请求承担风险。
- **永不自动重试的副作用调用**（按现状网关未对这些路由实现幂等键/去重）：
  - `POST /api/mirror/sandbox/acquire`（浏览器沙盒申请/审批）
  - `POST /api/mirror/sessions/:id/navigate`（导航）
  - `DELETE /api/mirror/sessions/:id`（关闭会话）
  - `POST /api/mirror/script-sandbox/open`、`/run`、`/close`（申请/执行代码/销毁）
  - `POST /api/mirror/sessions/:id/token`（token 续期，只在 401 过期时显式调用一次，不属于瞬时重试）
- **401 续期**：保留既有行为——仅当 `isTokenExpired(response,data)` 为真时续期一次并重放；续期本身不重试，续期后同一次逻辑请求仍带同一个 `X-Request-Id`。
- 重试结果对上层透明；重试耗尽后抛出的 `GatewayError.code` 为 `GATEWAY_UNREACHABLE` / `TIMEOUT` / 网关细分码，`server.js` 再按第 2 节归一为错误信封。

## 4. 工具描述约定

每个工具 description 都写清三件事（v84 已补齐）：

1. **何时用**（明确适用场景）；
2. **何时不要用**（反例：纯聊天、重复打开会话、猜测 URL/选择器、绕过审批等）；
3. **失败后怎么办**（统一错误信封 + 该工具最常见的 `error.code` 与对应动作，如
   `STALE_REF→重新 browser_locate`、`TIME_UP→立即停止并交付`、
   `SANDBOX_DENIED/NETWORK_DENIED→不要重试、如实告知`）。

工具名与 `inputSchema`（字段、required、enum、additionalProperties）保持不变；`TOOLS` 仅新增
描述文本，未删减既有字段。`initialize.instructions` 也补充了错误契约摘要。

## 5. 兼容性与验证

- 旧行为兼容：工具名/参数/schema 未变；成功结果格式未变；`TIME_UP`、`STALE_REF`、
  `SANDBOX_DENIED`、`NETWORK_DENIED`、`INVALID_LANGUAGE`、`INVALID_LIMIT` 等顶层
  `code` 仍可被旧测试直接读取；`script_run` 已执行结果仍不是 `isError`；
  `browser_session_open` 初始导航失败仍是 `ok:false` 的正常结果并带 `status`/`navigation`。
- 测试：`.lead-chrome-test/v84-tools-test.mjs`（假网关 + 单元）覆盖错误码映射、`retryable`
  判定、重试次数/退避/同一 `X-Request-Id`、只读才重试、副作用调用不重试（acquire/open/run/
  close/navigate/click/fill）、4xx/`ok:false` 不重试、token 续期兼容、旧工具字段兼容。
- 无 8790 依赖：测试在本地随机端口起假网关，不重启/不触碰 8790。
