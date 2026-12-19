# CODE-QUALITY — v73 死代码清理记录

范围：`web/js/net/api-client.js`、`web/js/state/*`、`CODE-QUALITY.md`、`.lead-chrome-test/v73-deadcode-test.mjs`。
未改动：`web/js/app.js`、`web/js/components/**`、`mirror-gateway/**`、`tests/**`（仅运行测试时会由 runner 重写 `tests/test-results.json` 等结果文件）。

## 1. api-client 的 8 个零调用方法

删除前全仓扫描（排除 `node_modules` / `docker-cli`）确认：这 8 个名字在 `web/js`、`tests/`、`.lead-chrome-test/` 中除了 `api-client.js` 的定义外 **0 个调用点**；组件里的动态调用（如 `call(ctx, 'addSkill')`）也没有引用它们。删除只移除前端包装方法，**后端路由全部保留**，因此直接调 HTTP 的测试/脚本不受影响。

| 方法 | 后端路由（`mirror-gateway/server.js`） | 调用点 | 决定 | 理由 |
|---|---|---|---|---|
| `askTaskQuestion` | `POST /api/mirror/task-control/:id/ask`（`pause|resume|cancel|ask|answer` 路由，约 :6630） | 0 | 删除 | 任务是服务端发起提问，UI 只负责回答（`components/ask-user-card.js` 调 `answerQuestion`）；`api-client.js` 顶部注释也把 task-level ask 标为退役流程。路由保留给脚本/测试。 |
| `cancelTaskV2` | `POST /api/mirror/task-control/:id/cancel`（同上路由） | 0 | 删除 | 与 `cancelAgent`（`POST /api/mirror/agent/cancel`）语义重复；`app.js` 的取消/打断流程统一走 `cancelAgent`。 |
| `knowledgeStats` | `GET /api/mirror/knowledge/stats`（约 :6822） | 0 | 删除 | 媒体库页目前只接 `searchKnowledge` / `readKnowledge`，没有索引统计 UI；审计 P2-12 已指出这是半成品。路由保留，未来媒体库展示索引统计时可通过 `api.request('/api/mirror/knowledge/stats')` 或重新加回包装。 |
| `listFeedback` | `GET /api/mirror/feedback`（约 :6595） | 0 | 删除 | 反馈在 UI 中只写不读：`app.js` 的 `rateMessage` 只调 `submitFeedback`。反馈列表没有页面入口。 |
| `feedbackSummary` | `GET /api/mirror/feedback/summary`（约 :6591） | 0 | 删除 | 摘要是服务端 `preferenceHints` 生成 `[偏好参考]` prompt 段时自己消费的，前端从未渲染。 |
| `removeReceipt` | `DELETE /api/mirror/receipts/:id`（约 :6580-6589） | 0 | 删除 | 回执卡（`components/receipt-card.js`）是只读的：只调 `getReceipt` / `listReceipts`，没有删除按钮。 |
| `runGrader` | `POST /api/mirror/grader/run`（约 :6610） | 0 | 删除 | 验收在任务结束后由服务端自动触发（`agent.grade` WS 事件）；UI 只读结果。按需重跑路由保留给脚本/测试。 |
| `listGrades` | `GET /api/mirror/grader/tasks`（约 :6601） | 0 | 删除 | `components/grader-card.js` 通过 `getGrade(taskId)` 取单条；没有验收列表页。 |

保留且仍在使用的相邻方法（已用测试断言）：`getGrade`（grader-card）、`submitFeedback`（app.js 评分）、`listReceipts` / `getReceipt`（receipt-card）、`answerQuestion`（ask-user-card）、`cancelAgent`（app.js 取消/打断）。

## 2. `web/js/state/*` 死导出与重复 helper

### 已改

- `conversations.js`：`STATE_KEY_PREFIX` 改为模块内部 `const`（仅 `stateStorageKey()` 使用，无外部导入）。`WORKSPACE_KEY`、`stateStorageKey` 等仍导出（测试使用）。
- `dedup.js`：`SERVER_EVENT_DEDUP_WINDOW_MS` 改为内部 `const`（工厂默认值与非法 `windowMs` 回退仍使用）。
- `history.js`：`HISTORY_KEY` 改为内部 `const`（迁移模块私有；测试用字面量 key）。
- `limits.js`：移除未使用的 `export default LIMITS`；所有调用方都使用命名导出 `LIMITS`。
- 新建 `state/ids.js`：把 `conversations.js`、`history.js` 的 `localId()` 和 `identity.js` 的 `generateId()` 三份重复实现合并为一个 `localId()`；三处改为 `import { localId } from './ids.js'`。`crypto.randomUUID` 不可用时的回退格式统一为 `prefix-<base36>-<8 chars>`。
- `timeline.js`：`fixTime()` 不再自己复制一套 `Date.parse` / 数字解析逻辑，改为 `normalizeTimestamp(value, 0)`（复用 `utils/sanitize.js`）。注意这使“秒级时间戳”也按秒转毫秒；现有测试使用毫秒，行为兼容。
- 用脚本逐一比对 state 导出与全仓引用（`web/js`、`tests`、`.lead-chrome-test`）：清理后已无“定义了但无人引用”的导出；`timeline.js` 的 `RUN_TERMINAL_STATUSES` 仅测试引用，属于测试契约，保留。

### `history.js` 残留死代码（v68/v71 之后）

- `loadHistory()` 返回值里的 `storage: 'ok'|'unavailable'` 字段没有任何调用方（`app.js` 只读 `items` 与 `maxSeq`），已删除；返回形状为 `{ items, maxSeq }`。
- 迁移专用规范化里，下列字段会被 `normalizeConversationState()` 丢弃，从未进入迁移后的会话快照，已删除：
  - task 的 `mode` / `preview` / `demo` / `caseId`
  - step 的 `preview`
  - legacy item 的 `caseId`
- 仍保留的字段都是迁移消费的：message 的 `id/role/text/ts/seq/kind`，task 的 `taskId/title/createdAt/seq`，step 的 `taskId/stepId/title/status/detail/ts`，以及 item 的 `id/title/createdAt/updatedAt/messages/tasks/steps`。
- `saveHistory()`、`loadPrefs()`、`savePrefs()` 已在 v71 删除，本次未发现其它残留写路径。

## 3. 未改 / 建议（含未改理由）

1. **`formatDuration` 仍有三份组件内副本**：`components/receipt-card.js:241`、`components/context-lens.js:211`、`components/chat-stream.js:720`（`formatDurationMs`），而 `state/timeline.js:1212` 已有统一实现。建议后续让组件 import `timeline.formatDuration`；本次未改，因为 `web/js/components/**` 不在可写范围。
2. **硬编码上限与 `LIMITS` 并存**：`conversations.js` / `history.js` 仍有 `sanitizeText(..., 12000/4000/2000/500)` 等字面量，而 `limits.js` 已定义 `messageText/thinkingText/stepDetail/errorText`。建议逐步改为 `LIMITS.*`；本次未改，因为部分值与 `LIMITS` 并不相等（如 errorText 500 vs 800），统一前需要产品确认，避免静默改变截断行为。
3. **`fixTime` 仍保留一个单行包装**：为保持 `timeline.js` 调用点可读性，没有内联成多处 `normalizeTimestamp(..., 0)`；它已不再包含重复解析逻辑。若后续统一时间 helper，可把包装删除。
4. **文档滞后**：`CONTRACTS.md`、`README.md`、`CODE-AUDIT*.md` 仍描述 `api-client` 有 `removeReceipt/listFeedback/feedbackSummary/runGrader/listGrades` 等方法。本次未改文档（不在可写范围）；建议把“前端包装已删除、后端路由保留”同步到契约文档。
5. **动态调用模式让死代码扫描变难**：`skills-page.js` 等通过 `call('methodName')` 字符串调用 API，静态 `\.method\(` 扫描会漏报/误报。建议加一个测试从 `apiMethods` 提取方法名，同时扫描 `.method(` 与 `'method'` 两种形式；本次的 `v73-deadcode-test.mjs` 对 8 个被删名字做了这种检查。
6. **未删除的“看起来没用”的导出**：`WORKSPACE_KEY`、`serverEventKey`、`RUN_TERMINAL_STATUSES` 等只有测试引用，属于测试/契约面，保留并在此说明，避免后续误删。
7. **`runGrader`/`listGrades`/`knowledgeStats` 的再接线**：如果后续要给验收卡加“重新验收”按钮、或给媒体库加索引统计，后端路由还在，重新加前端包装即可；当前没有 UI 入口，先删除避免死代码继续累积。
8. **测试 runner 的副产物**：`node tests/run-all.mjs` 会重写 `tests/test-results.json` 和个别测试的结果 JSON；这是 runner 行为，不属于源码修改。

## 4. 验证

- `node --check` 覆盖 `web/js/net/api-client.js` 与全部 `web/js/state/*.js`：通过。
- `node .lead-chrome-test/v73-deadcode-test.mjs`：73/73 通过。
- `node tests/run-all.mjs`：21/21 通过（36345ms）；未重启 8790。
- 删除后再次 grep：`web/js` 内无 8 个方法的调用点（动态字符串调用也检查），`mirror-gateway/server.js` 中对应路由仍在；`tests/` 与 `.lead-chrome-test/` 在删除前无引用（新增的 v73 测试只做“断言不存在”，不是调用点）。

## 5. 结论

- 删除 8 个零调用 API 包装，保留所有后端路由与仍在使用的相邻包装。
- state 层清掉 4 个无外部引用的导出，合并 3 份 `localId` 重复实现，清理 `history.js` 迁移残留字段。
- 组件侧 `formatDuration` 等重复代码受写权限限制未动，已在上面列为后续建议。
