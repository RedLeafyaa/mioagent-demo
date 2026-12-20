# 任务级可观测性（v85-obs：spans + 失败归因）

> 产品实现文档。目标：在 v80 trace ID 血缘之上补上**每一步的 span、耗时、
> 错误码、token 与失败归因**，让「这个任务为什么失败 / 时间花在哪」可以用
> 结构化数据回答，而不是靠日志与猜测。
>
> 实现：`mirror-gateway/observability/store.js`（新）+ `mirror-gateway/server.js`
> 的观测钩子与路由 + `.lead-chrome-test/v85-obs-test.mjs`。
> 相关：`TRACE-ID.md`（ID 血缘）、`PROOF.md`（防篡改回执）、`AGENT-ENGINEERING-RESEARCH.md`
> Top 改进 ③。

---

## 1. 定位与边界

- **trace ID 血缘**（v80）：回答「这个任务/回执/审批属于谁、父链是什么」。
- **spans**（本实现）：回答「任务内每一步做了什么、花了多久、哪一步失败、错误码是什么」。
- **receipt / proof**（v52/v84）：回答「这次任务的交付证据是什么、能否独立验证」。
  `proof` 是签名哈希链（防篡改），spans 是调试/性能记录，**不进入签名链**。

三者通过 v80 的 `taskTraceId` / `conversationTraceId` 关联；spans 的每个 span 都带
`traceId = taskTraceId`。

---

## 2. 数据模型

### 2.1 持久化文件

```
<MIRROR_DATA_DIR>/traces/<taskId>.json     # 默认 .data/traces/<taskId>.json
```

- 每个任务一个文件；原子写（tmp + fsync + rename，0600，目录 0700），复用
  `store-io.js`。
- 任务完成 / 失败 / 取消（`finalizeTask` 的每条终态路径）时落盘；grader 完成后
  追加 `grader.run` 并重写该文件。
- 运行中的任务在内存中可查（`GET` 返回 `status:'running'`），落盘后进程重启仍可查。
- 不安全/超长 `taskId` 会映射为 `t_<sha256 前 32 hex>.json`，不会发生路径穿越。

Trace 文档：

```json
{
  "version": 1,
  "taskId": "3f2c...",
  "tenantId": "tenant-a",
  "userId": "alice",
  "conversationId": "conv-demo",
  "taskTraceId": "tsk_cfrao4agidfq7mvb",
  "conversationTraceId": "cv_f2o5i24sqd7n557k",
  "groupTraceId": "grp_...",
  "userMessageId": "um_...",
  "status": "done",                  // running | done | error | cancelled
  "startedAt": "2026-12-20T08:00:00.000Z",
  "endedAt": "2026-12-20T08:00:12.345Z",
  "durationMs": 12345,
  "spans": [ /* 见 2.2 */ ],
  "metrics": { /* 见 2.3 */ },
  "failureAttribution": null,        // 见 2.4；失败时是对象
  "error": null,                     // { code, message }，message 已脱敏/截断
  "grader": null,                    // 最近一次 grader 摘要
  "tokens": { "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0,
              "uncachedInputTokens": 0, "totalTokens": 0 },
  "usage": { "toolCalls": 0, "toolErrors": 0 },
  "budgetHit": null,                 // 'time' 或 null
  "partial": false,
  "createdAt": "...",
  "updatedAt": "..."
}
```

### 2.2 Span

每个 span 都包含以下字段（运行中的未结束 span 的 `endedAt`/`durationMs` 为
`null`，`status` 为 `running`）：

```json
{
  "spanId": "sp_0007",               // 每个 trace 内自增：sp_0001, sp_0002, ...
  "traceId": "tsk_cfrao4agidfq7mvb", // = taskTraceId
  "parentSpanId": "sp_0001",         // 根 span（task.start）为 null
  "name": "tool_result",
  "kind": "tool",                    // task | agent | llm_turn | tool | approval | sandbox | script | grader
  "startedAt": "2026-12-20T08:00:01.000Z",
  "endedAt": "2026-12-20T08:00:02.500Z",
  "durationMs": 1500,
  "status": "error",                 // ok | error | cancelled（运行中：running）
  "attrs": {
    "tool": "browser_navigate",
    "callId": "call-1",
    "errorCode": "NAV_TIMEOUT"
  }
}
```

**只记录结构化元数据，不记录内容**：不保存 prompt、模型思维/正文、工具输入输出
值、脚本代码/stdout/stderr、页面正文、密钥。工具输入只记录顶层字段名
（`inputKeys`），聊天消息只记录 `textLength` / `messageId`，脚本只记录
`language` / `runId` / `exitCode` / `errorCode` 等。错误文本会截断到 300 字符并
脱敏（`sk-*`、`Bearer ...`、`password=...`、URL query）。`attrs` 还设了键名黑名单
与大小上限，防止调用方误传正文。

### 2.3 采集的 span 一览

| span name | kind | 触发点 | 关键 attrs |
|---|---|---|---|
| `task.start` | task | 任务创建（`startAgentTask` / ask-mode 创建） | `taskId`, `taskTraceId`, `conversationTraceId`, `groupTraceId`, `userMessageId`, `promptLength`, `model` |
| `agent.phase` | agent | 运行中初始 `running`、每次规范化 `agent.phase`（`planning`/`done`/`error`…）、终态兜底 | `phase`, `label`, `final`, `errorCode?` |
| `chat.message` | llm_turn | 每次规范化 `chat.message`（LLM 回合） | `role`, `messageId`, `groupTraceId`, `messageIndex`, `textLength`, `stream` |
| `tool_call` | tool | 原始 `tool_call` 事件 | `tool`, `callId`, `inputKeys` |
| `tool_result` | tool | 原始 `tool_result` 事件（与 `tool_call` 配对） | `tool`, `callId`, `errorCode?`；耗时 = call→result |
| `approval.required` | approval | 沙盒/脚本审批请求创建 | `requestId`, `kind`, `host`, `autoApproved`, `autoApproveReason`, `approvalTraceId` |
| `approval.decided` | approval | 审批被批准/拒绝/过期/取消 | `decision`, `scope`, `autoApproved`, `kind`, `host`, `approvalTraceId`, `errorCode?`；耗时 = 审批等待 |
| `sandbox.acquire` | sandbox | 浏览器沙盒请求创建（或复用已有会话时瞬时记录） | `requestId`, `host`, `autoApproved`, `reused`, `sessionId?`, `sandboxTraceId?` |
| `sandbox.ready` | sandbox | 真实浏览器会话创建/复用完成 | `requestId`, `sessionId`, `sandboxTraceId`, `reused`, `host`, `autoApproved?` |
| `script.sandbox.open` | script | `/api/mirror/script-sandbox/open` | `sandboxId`, `scriptSandboxTraceId`, `reused`, `temporary`, `decisionScope`, `autoApproved`, `requestId`, `errorCode?` |
| `script.run` | script | `/api/mirror/script-sandbox/run` | `runId`, `sandboxId`, `scriptSandboxTraceId`, `language`, `network`, `exitCode`, `signal`, `timedOut`, `failureKind`, `errorCode?` |
| `grader.run` | grader | 自动/手动 grader 完成（任务结束后追加） | `success`, `verdict`, `score`, `failureReason`, `gradeTraceId`, `ungraded`, `criteriaCount`, `gotchasCount`, `injectionDetected`, `auto`, `errorCode?` |
| `error` | agent | 规范化 `error` 事件 | `errorCode`, `messageLength` |
| `task.finish` | task | 任一终态（done/failed/cancelled/denied/timeout） | `status`, `ok`, `errorCode?`, `errorMessage?`, `budgetHit`, `partial`, `llmTurns`, `toolCalls`, `toolErrors`, `totalTokens`；耗时 = 任务总耗时 |

说明：

- 工具调用未等到 `tool_result` 就结束任务时，收尾会补一条 `tool_result`
  （`status:error/cancelled`，`errorCode:'TOOL_RESULT_MISSING'`），不会丢账。
- 未决的 `approval.decided` / `sandbox.acquire` 在任务收尾时关闭并标
  `errorCode:'TASK_ENDED'`。
- 审批等待时间只计入 `approval.decided` 的 `durationMs`，**不会算进模型耗时**；
  浏览器 acquire 的等待+会话创建时间计入 `sandbox.acquire`。
- `task.finish` 的 `startedAt` 取任务创建时间，`endedAt` 取终态时间；任务总耗时
  同时写在 trace 的 `durationMs`。

### 2.4 指标（`metrics`）

由 span 聚合计算（`computeMetrics`），读取时也会实时重算：

```json
{
  "llmTurns": 2,
  "toolCalls": 3,
  "toolErrors": 1,
  "approvalsRequested": 1,
  "approvalsDecided": 1,
  "approvalWaitMs": 1500,
  "sandboxAcquireMs": 2000,
  "sandboxReady": 1,
  "scriptRuns": 1,
  "scriptErrors": 0,
  "graderRuns": 1,
  "graderErrors": 0,
  "totalDurationMs": 12345,
  "timeToFirstUsableMs": 420,
  "tokens": { "inputTokens": 100, "outputTokens": 20, "cacheReadTokens": 5,
              "uncachedInputTokens": 100, "totalTokens": 125 },
  "totalTokens": 125
}
```

- `llmTurns` = `chat.message` span 数。
- `toolCalls` / `toolErrors` = `tool_call` 数 / `tool_result` 失败数；若 span 缺失则
  回退到 `usage.toolCalls/toolErrors`。
- **首份可用结论时间**（`timeToFirstUsableMs`）定义为：任务创建到**第一条
  `chat.message`（agent 首次提交的文本快照）**的毫秒数；没有文本时为 `null`。
  它不是「最终答案完成时间」（最终完成看 `totalDurationMs` / `task.finish`）。
- `tokens` 来自任务运行中的 `status.step_end.usage` 累加（与 receipt 的
  `usage.tokens` 同源）。

### 2.5 失败归因（`failureAttribution`）

任务成功（`status:'done'`）时为 `null`；失败/取消时由 `classifyFailure` 确定性
计算：

```json
{
  "category": "tool",
  "spanId": "sp_0007",
  "stepIndex": 1,
  "evidence": {
    "tool": "browser_navigate",
    "callId": "call-1",
    "errorCode": "NAV_TIMEOUT",
    "durationMs": 1500,
    "taskErrorCode": "NO_COMPLETED_FINAL"
  }
}
```

类别（与调研的归因词表对齐）：

| category | 判定（按优先级） |
|---|---|
| `budget` | `budgetHit === 'time'` 或错误码/文本含 `TIME_UP` / `TIMEOUT` / `BUDGET` |
| `policy-user` | 任务被取消，或错误码含 `CANCEL`/`ABORT`；用户拒绝/审批过期/策略拒绝（`USER_DENIED`、`SANDBOX_DENIED`、`APPROVAL_DENIED`、`APPROVAL_EXPIRED`、`NETWORK_DENIED` 等） |
| `environment` | 沙盒/脚本/DSH/文件系统等环境类错误码（`SANDBOX_UNAVAILABLE`、`SANDBOX_SESSION_FAILED`、`AGENT_CORE_*`、`DSH_*`、`ENOENT`、`SPAWN*` 等） |
| `grader` | 错误码含 `GRADER` / `GRADE_` |
| `model` | 错误码含 `MODEL` / `LLM` / `PROVIDER` / `RATE_LIMIT` / `CONTEXT_` |
| `tool` | 存在失败的 `tool_result` span（取最后一个失败工具，`stepIndex` 为该工具在 `tool_call` 序列中的序号）或失败的 `script.run` span |
| `unknown` | 以上都不匹配 |

注意：工具级失败 span 即使存在，若任务错误码明确是审批拒绝/超时预算，归因优先
`policy-user` / `budget`，避免把用户拒绝误归到工具。`grader.run` 的失败记录在
trace 的 `grader` 字段与 `grader.run` span 中；任务本身若已成功，任务归因仍为
`null`（评分失败单独可见）。

---

## 3. 持久化、上限与清理

- **写入时机**：`finalizeTask`（done / failed / cancelled / denied / 超时 / 取消）
  调用 `finishTask` 落盘；`recordGrader` 在任务结束后追加 span 并重写。
- **默认上限**：
  - 每个 owner（tenant+user）最多 **200** 个任务 trace；
  - 全局最多 **2000** 个 trace 文件；
  - 超出时按 `updatedAt`（并列时文件 mtime）淘汰最旧的，同时清理内存缓存。
  - 环境变量：`MIRROR_OBS_MAX_TASKS_PER_USER`、`MIRROR_OBS_MAX_TRACE_FILES`。
- **清理联动**：删除会话时 `removeConversation(ctx)`，删除账号时
  `removeOwner(ctx)`；对应计数写入删除响应的 `removed.taskTraces` /
  `cleanupResult.removed.taskTraces`。
- **启动**：无需重建索引；`GET`/列表/统计直接按 owner 读取文件；旧 trace 在进程
  重启后仍可查。`traces/` 目录启动时收紧为 0700，文件 0600。
- **损坏文件**：复用 `store-io.js` 的损坏备份（`.corrupt-<ts>`）并跳过，不影响
  其它 trace。

---

## 4. HTTP API

身份与其它 `/api/mirror/*` 相同：`X-Tenant-Id` + `X-User-Id`（有密码账号还需
会话 token）。**owner 校验**：只按 `tenantId + userId` 匹配；跨用户、跨租户、
未知 taskId 一律 `404 {ok:false,error:'TRACE_NOT_FOUND'}`，不泄露存在性。

### 4.1 单个任务 trace

```bash
curl -H 'X-Tenant-Id: tenant-a' -H 'X-User-Id: alice' \
  'http://127.0.0.1:8790/api/mirror/tasks/<taskId>/trace'
# 别名：GET /api/mirror/traces/<taskId>
```

200 响应（字段与 trace 文档平铺，便于直接读 `spans`/`metrics`）：

```json
{
  "ok": true,
  "taskId": "3f2c...",
  "taskTraceId": "tsk_cfrao4agidfq7mvb",
  "conversationTraceId": "cv_f2o5i24sqd7n557k",
  "conversationId": "conv-demo",
  "status": "error",
  "startedAt": "...",
  "endedAt": "...",
  "durationMs": 9000,
  "spans": [ { "spanId": "sp_0001", "name": "task.start", "kind": "task", "...": "..." } ],
  "metrics": { "llmTurns": 1, "toolCalls": 2, "toolErrors": 1, "...": "..." },
  "failureAttribution": { "category": "tool", "stepIndex": 1, "evidence": { "tool": "browser_navigate", "errorCode": "NAV_TIMEOUT" } },
  "error": { "code": "NO_COMPLETED_FINAL", "message": "NO_COMPLETED_FINAL" },
  "grader": null,
  "tokens": { "inputTokens": 100, "outputTokens": 20, "totalTokens": 125 },
  "budgetHit": null,
  "partial": false,
  "createdAt": "...",
  "updatedAt": "..."
}
```

错误：非 GET → `405`；未知/跨用户 → `404 TRACE_NOT_FOUND`。

### 4.2 列表摘要

```bash
curl -H 'X-Tenant-Id: tenant-a' -H 'X-User-Id: alice' \
  'http://127.0.0.1:8790/api/mirror/traces?limit=20&conversationId=conv-demo'
```

```json
{
  "ok": true,
  "items": [
    {
      "taskId": "...",
      "taskTraceId": "tsk_...",
      "conversationTraceId": "cv_...",
      "conversationId": "conv-demo",
      "status": "error",
      "startedAt": "...",
      "endedAt": "...",
      "durationMs": 9000,
      "metrics": { "llmTurns": 1, "toolCalls": 2, "toolErrors": 1, "...": "..." },
      "failureAttribution": { "category": "tool", "stepIndex": 1, "evidence": { "tool": "browser_navigate", "errorCode": "NAV_TIMEOUT" } },
      "error": { "code": "NO_COMPLETED_FINAL", "message": "..." },
      "grader": null,
      "spanCount": 12,
      "createdAt": "...",
      "updatedAt": "..."
    }
  ]
}
```

- `limit` 默认 20，范围 0–100；按任务 `startedAt` 倒序；只返回摘要，不含完整
  `spans`。
- 支持 `conversationId` 过滤。

### 4.3 失败归因聚合

```bash
curl -H 'X-Tenant-Id: tenant-a' -H 'X-User-Id: alice' \
  'http://127.0.0.1:8790/api/mirror/traces/stats'
```

```json
{
  "ok": true,
  "tasks": 42,
  "completed": 35,
  "failed": 6,
  "cancelled": 1,
  "running": 0,
  "failureCategories": { "tool": 3, "policy-user": 2, "budget": 1 },
  "errorCodes": [
    { "code": "NAV_TIMEOUT", "count": 3 },
    { "code": "APPROVAL_DENIED", "count": 2 }
  ],
  "tools": [
    { "tool": "browser_navigate", "calls": 40, "failures": 3 },
    { "tool": "browser_snapshot", "calls": 12, "failures": 0 }
  ],
  "spanCounts": { "task.start": 42, "tool_result": 52, "approval.decided": 5 },
  "totalDurationMs": 1234567,
  "finishedTasks": 42,
  "avgDurationMs": 29394,
  "totalTokens": 123456,
  "totalLlmTurns": 88,
  "totalToolCalls": 52,
  "totalToolErrors": 3,
  "approvalWaitMs": 186600,
  "sandboxAcquireMs": 45000,
  "graderRuns": 30,
  "graderErrors": 1
}
```

- `errorCodes` 聚合任务级错误码（`trace.error.code`）与叶子失败 span
  （`tool_result` / `script.run` / `approval.decided` / `grader.run` / `error`）的
  `errorCode`；任务级 `task.finish`/`agent.phase` 不重复计数。
- 只统计当前 owner 的 trace；跨用户不会看到任何数据。

---

## 5. 如何用 trace 做失败归因（示例）

### 例 1：任务失败，定位到第 2 步工具超时

```bash
curl -H 'X-Tenant-Id: tenant-a' -H 'X-User-Id: alice' \
  'http://127.0.0.1:8790/api/mirror/traces/<taskId>'
```

1. 看 `status` 与 `error.code`（例如 `NO_COMPLETED_FINAL`，只是 DSH 没拿到
   completed final，不等于根因）。
2. 看 `failureAttribution`：`{category:'tool', stepIndex:2, spanId:'sp_...',
   evidence:{tool:'browser_navigate', errorCode:'NAV_TIMEOUT'}}`。
3. 用 `spanId` / `callId` 找到对应 `tool_result` span：`startedAt`/`endedAt` 给出
   实际耗时，`attrs.errorCode` 是工具层错误码。
4. 若工具是浏览器，再看前面的 `approval.decided` 与 `sandbox.acquire` span：
   区分「模型慢」「等审批」「沙箱启动/工具执行」三段耗时。

### 例 2：300 秒花在审批，而不是模型

```json
{
  "spans": [
    { "name": "approval.required", "startedAt": "08:00:05.000Z", "endedAt": "08:00:05.000Z" },
    { "name": "approval.decided", "startedAt": "08:00:05.000Z", "endedAt": "08:05:05.000Z", "durationMs": 300000, "attrs": { "decision": "approved" } },
    { "name": "sandbox.acquire", "startedAt": "08:00:05.000Z", "endedAt": "08:05:06.000Z", "durationMs": 301000 }
  ]
}
```

`metrics.approvalWaitMs = 300000`，`sandboxAcquireMs = 301000`；模型/工具 span 的
耗时不受审批等待污染。若任务最终因超时失败，归因优先看 `budget`，但
`evidence` + 审批 span 能说明超时前的时间花在哪。

### 例 3：区分工具失败与用户拒绝

- 用户拒绝浏览器：`failureAttribution.category = 'policy-user'`，
  `approval.decided.attrs.decision = 'denied'`，`tool_result` 可能是
  `SANDBOX_DENIED`（`taskErrorCode` 可对照）。此时不应重试工具，应提示用户授权。
- 工具自身失败：`category = 'tool'`，`tool_result.attrs.errorCode` 为
  `NAV_TIMEOUT` / `NONZERO_EXIT` 等；可按 `tools[].failures` 统计哪个工具最常失败。

### 例 4：用聚合接口发现系统性问题

`GET /api/mirror/traces/stats` 的 `failureCategories`、`tools[].failures`、
`errorCodes` 可直接回答「最近失败最多的是工具还是审批」「哪个工具错误码最多」；
按 `conversationId` 过滤列表可下钻到具体会话，再按 `taskId` 取完整 spans。

---

## 6. 与 receipt / proof 的区别

| | receipt（回执） | proof（证明） | spans（本实现） |
|---|---|---|---|
| 目的 | 交付证据：步骤/来源/最终答复/诊断 | 防篡改验证：签名哈希链 | 调试/性能：每步耗时、状态、错误码、归因 |
| 内容 | 可含 prompt/finalText/步骤/审批/grader 摘要 | 回执 payload 的哈希链 + Ed25519 签名 | 只有结构化元数据；**不含正文/工具输入输出/思维** |
| 可变性 | 可被后续 grader 更新（重新签名） | 改动即验签失败 | 普通 JSON，可被有数据目录权限者修改；**不是防篡改证据** |
| 关联 | `receiptTraceId` → task → conversation | `receiptId` + 签名 | `taskTraceId` + 每 span `traceId` |
| 保留 | 每用户 100 条（receipt store） | 随 receipt 删除 | 每用户 200 任务 / 全局 2000 文件 LRU |
| 用途 | 验收、分享、审计 | 独立校验「这份回执未被改」 | 定位失败、看耗时构成、统计工具/审批瓶颈 |

不要把 spans 当作审计/存证：需要可验证证据时用 `proof`；需要知道「为什么慢/为什么失败」时用 spans。

---

## 7. 实现接线（`mirror-gateway/server.js`）

- `ObservabilityStore` 单例：`new ObservabilityStore({ dataDir: mirrorConfig.dataDir })`。
- 任务创建：`startAgentTask` 与 ask-mode 任务创建、`runTaskInBackground` 幂等
  `beginTaskObservability()`（写 `task.start`）。
- 事件流：`runTaskInBackground.onEvent` 顶部 `recordRawEvent(raw)`（工具
  call/result）、规范化后 `recordAgentEvent(event)`（`chat.message` /
  `agent.phase` / `error`）；初始 `running` phase 单独记录。
- 审批/沙盒：`sandboxStore.onChange` 的**第一个**监听器
  （`recordApprovalRequired` / `recordApprovalDecided`），确保拒绝/过期触发同步
  `finalizeTask` 前已写入错误 span；`handleSandboxAcquire` 与
  `startApprovedSandboxTask` 在真实会话就绪时 `recordSandboxReady`。
- 脚本：`handleScriptSandboxOpen` / `handleScriptSandboxRun` 记录
  `script.sandbox.open` / `script.run`（错误路径也记录）。
- Grader：`autoGradeTaskIfDone` 与 `handleGraderRun` 在完成后
  `recordGraderObservation`（追加 `grader.run` 到已结束任务并重写文件）。
- 终态：`finalizeTask` 在 `releaseTaskResources` 之后调用 `finishTask`
  （关闭未决 span、汇总 metrics、计算 failureAttribution、落盘）。
- 路由：`GET /api/mirror/tasks/:id/trace`、
  `GET /api/mirror/traces`、`GET /api/mirror/traces/stats`、
  `GET /api/mirror/traces/:taskId`（别名）。
- 清理：`cleanupConversationData` → `removeConversation`；`cleanupAccountData`
  → `removeOwner`；`traces/` 目录纳入启动权限收紧。

未改动 `agent-core/**`、`uploads/**`、`proof/**`、`web/**`、`tests/**`、
`dsh-standalone/**`。运行 `node tests/run-all.mjs` 会重写
`tests/test-results.json`（测试报告文件，本次已恢复为原样，不纳入改动）。

---

## 8. 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `MIRROR_DATA_DIR` | `mirror-gateway/.data` | `traces/` 所在目录 |
| `MIRROR_OBS_MAX_TASKS_PER_USER` | `200` | 每 owner 最多保留任务 trace 数 |
| `MIRROR_OBS_MAX_TRACE_FILES` | `2000` | 全局最多 trace 文件数 |

---

## 9. 测试与验证

```bash
node --check mirror-gateway/observability/store.js
node --check mirror-gateway/server.js
node .lead-chrome-test/v85-obs-test.mjs     # 56 checks（单元 + 隔离临时端口网关 + 重启）
node tests/run-all.mjs                       # 全量离线回归；当前仓库 24/24（含并行加入的 v85-security 两个测试文件）
```

`.lead-chrome-test/v85-obs-test.mjs` 覆盖：

- 事件→span：`task.start`、`agent.phase`、`chat.message`、`tool_call`/
  `tool_result`（耗时/状态/错误码）、`approval.required`/`approval.decided`
  （审批等待）、`sandbox.acquire`/`sandbox.ready`、`script.sandbox.open`/
  `script.run`、`grader.run`、`task.finish`；
- 失败任务有错误工具 span、`task.finish` 错误 span 与 `failureAttribution`;
- 指标（LLM 回合、工具调用/失败、token、总耗时、首条可用结论时间）；
- 脱敏：trace JSON 不含 prompt、工具输入输出、模型文本、密钥；
- owner 校验：跨用户/未知 404、列表/统计隔离；
- 持久化：落盘、重启后仍可查、文件 0600；
- 上限：每 owner 2 个 / 全局 3 个（测试用小上限）按 LRU 清理；
- 隔离网关：临时空闲端口 + 临时数据目录 + fake DSH，**不连接、不重启 8790**。

---

## 10. 未做 / 已知限制

1. **未做 OpenTelemetry 导出**：没有 OTLP exporter、GenAI 语义约定映射
   （`gen_ai.operation.name` / `gen_ai.usage.*`）与采样；后续可在 `store.js`
   的 span 出口加适配层。
2. **未做前端 UI**：没有时间线/trace 面板、trace ID 复制按钮；数据已通过 API
   暴露，UI 侧待接。
3. **未记录逐回合 token**：token 是任务级汇总（来自 `status.step_end.usage`），
   `chat.message` span 不含每回合 usage；逐 step 归因只能看 span 耗时。
4. **不保存可回放的正文**：没有 prompt/工具输出/页面正文的事件日志；排障需要
   内容时仍依赖 receipt/日志，这是有意的脱敏取舍。
5. **归因是确定性规则，不是语义诊断**：`failureAttribution` 按错误码与失败 span
   归类，无法判断「模型选错工具」这类语义原因；类别边界见 §2.5。
6. **非防篡改**：trace 文件是普通原子写 JSON，无签名/哈希链；可被有数据目录
   写权限者修改。需要防篡改证明时用 `proof`。
7. **运行中崩溃的任务不落盘**：只在终态落盘；进程在任务运行中崩溃时该任务的
   内存 spans 丢失（已落盘的终态任务不受影响）。
8. **grader 失败不改变已完成任务的归因**：`grader.run` 失败单独记录在
   `grader`/`graderErrors`，任务成功时 `failureAttribution` 仍为 `null`。
9. **没有跨任务因果图/成本货币化**：只有按任务与 owner 聚合；多任务/子代理的
   父子因果与单价成本未实现。
