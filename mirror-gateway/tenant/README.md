# TENANT — 多用户 / 多沙箱隔离（v3.0）

> 代理：TENANT · 独占路径：`mirror-gateway/tenant/*`、`mirror-gateway/server.js`

本模块把 v2.0 的"浏览器遥控器"网关升级为 v3.0 通用 Personal Agent 产品的**接入层**：在 gateway 侧建立 `tenantId / userId / conversationId` 三维隔离，并把 `agent-core`（DSH 大脑）接进 REST / WebSocket。

## 1. 隔离模型

### 1.1 身份维度

| 维度 | 来源 | 默认 | 规范化 |
|---|---|---|---|
| `userId` | `X-User-Id` header → Bearer token payload 的 `uid`（/ `userId` / `sub`） | `default` | `[A-Za-z0-9_.-]{1,64}`，非法 → 400 `INVALID_USER_ID` |
| `tenantId` | `X-Tenant-Id` header | `default` | 同 userId 白名单 |
| `conversationId` | body / `X-Conversation-Id` header | 新 UUID | `[A-Za-z0-9_.:-]{1,128}` |

- `MIRROR_AUTH_REQUIRED=1`（或 true/yes/on）时，必须提供合法 user id，否则 400 `USER_ID_REQUIRED`。
- 注册表隔离键：`tenantId:userId:conversationId`。
- 用户维度键：`tenantId:userId`（`GET /api/mirror/tasks` 与 `cancel` 按此强制归属）。
- 在 `GET /api/mirror/tasks?conversationId=` 中再收窄到单一会话。

### 1.2 每用户 / 每会话隔离落点

- **浏览器沙箱**：沿用 `local-chrome-manager` / `container-manager` 的独立进程或容器，独立 CDP 端口、独立 profile 目录（`/tmp/muse-profiles/<sessionId>`）。概念前缀 `muse-profiles/<tenantId>/<userId>` 见 `tenant/user-context.js#profilePrefix`。
- **DSH 记忆**：`conversationId` 稳定 → DSH 工作目录 `.agent-workspaces/<userId>/<conversationId>` 稳定；同一对话第二轮把上一轮返回的真实 `sessionId`（形如 `session-...`）回传给 `runAgentTask` 续接（首轮**不传**）。
- **注册表**：`tenant/registry.js` 内存注册表，按三维键隔离 task 状态、DSH sessionId、browserSessionId、活动日志。跨用户不可见——查询与取消都要过租户+用户校验；即便猜到 taskId 也拿不到。

## 2. API 变更

### 2.1 `POST /api/mirror/tasks`（v2.0 契约保留 + v3.0 增强）

请求体新增可选 `conversationId`；header 新增 `X-User-Id` / `X-Tenant-Id` / `X-Conversation-Id`。

**立即 202 响应（不等待 agent）**：

```json
{
  "ok": true,
  "mode": "local-chrome|docker",
  "taskId": "...",
  "sessionId": "...",
  "status": "queued",
  "taskStatus": "queued",
  "wsPath": "/ws/mirror/<sessionId>",
  "token": "...",
  "tokenExpiresAt": "...",
  "viewport": {...}, "quality": "normal",
  "userId": "alice", "tenantId": "acme",
  "conversationId": "conv-1",
  "dshSessionId": "session-... (续接轮才有)"
}
```

> `taskStatus` 是为兼容早期 smoke-test 保留的别名；`status` 仍为 `'queued'`。未引入任何票价/余票/房态字段。

后台流程：`loadAgentCore()` → `runAgentTask({prompt, userId, conversationId, sessionId(续接轮), browserSessionId, signal, onEvent})`；每条原始事件经 `normalizeEvent(raw, ctx)` 规范化后由 `wsGateway.broadcast(browserSessionId, event)` 推前端；终态由 CORE 的 `final` 事件产生，缺失时网关兜底补 `{type:'agent.phase',phase:'done'|'error',final:true}`。

### 2.2 `GET /api/mirror/tasks?conversationId=`（新增）

只返回**当前用户**（`tenantId:userId`）的任务，可按 conversationId 收窄。响应：

```json
{ "ok": true, "userId": "...", "tenantId": "...", "conversationId": "conv-1|null", "tasks": [ ... ] }
```

每个 task 摘要：`taskId / tenantId / userId / conversationId / browserSessionId / dshSessionId / status / phase / prompt / mode / createdAt / startedAt / updatedAt / finishedAt / finalText / error`。

### 2.3 `POST /api/mirror/agent/cancel`（新增）

body `{taskId}`。按 `tenantId:userId` 校验归属（不需要 conversationId）；跨用户 → 404 `NOT_FOUND`；已结束 → 409 `ALREADY_FINISHED`；成功 → `{ok:true,taskId,status:'cancelling'}` 并 `AbortController.abort()`；DSH 进程退出后 task 变为 `cancelled`（error=`ABORTED`）。

### 2.4 其他 REST / WS 契约保持不变

`/api/mirror/health`、`/api/mirror/sessions`、`/api/mirror/sessions/:id/{navigate,token,control}`、`DELETE /api/mirror/sessions/:id`、`/api/mirror/approvals/:id`、`/internal/bridge/events`、`/ws/mirror/:sessionId` 全部保留；E 的 smoke-test 断言字段未改动。

## 3. 内部工具接口（供 MCP browser server 调用）

路径前缀 `/internal/browser/:sessionId/...`。

### 3.1 鉴权

- 设置 `MIRROR_INTERNAL_TOKEN`（未设则回退 `MIRROR_BRIDGE_TOKEN`）时：必须带完全一致的 Bearer 或 `X-Internal-Token`。
- 未设置任何 token 时：仅允许 `127.0.0.1` / `::1` 回环；若带有效且 sid 匹配 URL 中 sessionId 的 session token 也接受。
- MCP 默认带创建 session 时拿到的 session token 即可；若网关设置了 internal token，由部署方把同一值注入 MCP 的 `MIRROR_TOKEN`。

### 3.2 `POST /internal/browser/:sessionId/evaluate`

body `{ "expression": "<string>" }`。

- expression 必须字符串、非空、≤ 8000 字符；
- 服务端拦截危险表达式（区分大小写）：`fetch(`、`XMLHttpRequest(`、`import(`、`Function(`、`eval(`、`WebSocket(`、`EventSource(`、`Worker(`、`ServiceWorker(`、`document/window/globalThis.location=`。小写 `function(){}` 表达式正常允许；
- 用短连接 CDP `Runtime.evaluate({expression,returnByValue:true})`；异常 → 400 `EVALUATION_FAILED`；
- 成功 → `{ok:true,value:<string|null>}`；对象/数组由服务端 `JSON.stringify` 成字符串。

### 3.3 `POST /internal/browser/:sessionId/action`

body `{type:'click'|'fill'|'scroll'|'key'|'screenshot'|'snapshot', selector?, text?, key?, deltaY?}`。

- `click` / `fill`：需要 CSS `selector`；走 CDP `Runtime.evaluate` 在页面内 `document.querySelector(...)` 后点击或赋值并派发 `input/change` 事件。
- `scroll`：需要数值 `deltaY`，走 `Input.dispatchMouseEvent(mouseWheel)`。
- `key`：支持 `Enter` / `Escape` / `Tab` / `Backspace` / 单字符 / `Ctrl+A` 等组合，走 `Input.dispatchKeyEvent`。
- `snapshot`：需要可选 selector（缺省 `body`），返回 `{ok,tag,text}`。
- `screenshot`：走 `Page.captureScreenshot({format:'jpeg',quality:70})`，返回 `{ok:true,data:<base64>,mimeType:'image/jpeg',bytes}`；超 2MB 时降质重截。

每次调用建立独立的短连接 CDP，不复用也不干扰 screencast 的 CDP 连接。

## 4. 故障与生命周期

- `runAgentTask` 抛异常 → 任务 `failed`，广播 `agent.phase error`（`code: AGENT_CORE_EXCEPTION`）；不会挂起 202 响应。
- agent-core 尚未就绪 → 任务 `failed`（`AGENT_CORE_UNAVAILABLE`），广播 error 终态；gateway 仍能正常启动。
- 浏览器会话关闭（`sessionClosed`）→ 同一 browserSessionId 的活动任务被标记 `cancelled` 并 abort 对应 controller。
- 首轮 DSH 返回的真实 sessionId 由 registry 记住；**同名 conversationId 的第二轮**才回传，保证续接稳定。

## 5. 自检记录

- `node --check mirror-gateway/server.js`
- `node --check mirror-gateway/tenant/user-context.js`
- `node --check mirror-gateway/tenant/registry.js`
- 实测：`hi` → 真实模型回复 `"Hi! What can I help you with today?"`、`dshSessionId=session-<uuid>`；同 conversation 第二轮回忆出 "Purple"；`GET /api/mirror/tasks` 跨用户隔离、越权 cancel 404；内部接口非法表达式 400、无 session 404；WS 收到 `agent.phase`/`chat.message`/`task.step` 事件流。
