# agent-core（DSH headless 大脑）

把 **DSH headless** 接成 gateway 可调用、可流式回传的 agent 大脑。Node ESM，零第三方依赖。

设计定位：大脑 = DSH 本身（agent + 沙箱 + 工具循环），浏览器/MCP 是手；本模块只负责 spawn、事件规范化、隔离与取消。

## 文件

| 文件 | 职责 |
|---|---|
| `agent-runner.js` | spawn DSH headless（`--profile headless --json`），stdin 传任务，收集 NDJSON 事件，`onEvent` 逐条回传，cwd/env/session 隔离，超时与 `AbortSignal` 取消 |
| `event-stream.js` | 把 DSH 事件规范化成 gateway WS 协议事件（CONTRACTS §5.3），字段截断/清洗 |
| `mcp-browser.patch.yml` | MCP browser 的 `--patch` **模板**；`@@MIRROR_NODE_BIN@@` / `@@MIRROR_MCP_BROWSER_SERVER@@` 在运行时由 `agent-runner.js` 用 `config.js` 的值渲染到临时文件（运行结束删除） |
| `subagent-policy.patch.yml` | v79 一层子代理策略模板：`tool-subagent` / `tool-subagent-fork` 显式 `maxDepth: 1`，并插入深度守卫插件；`@@MIRROR_SUBAGENT_GUARD@@` 渲染为守卫文件的绝对路径。每次运行**始终**传给 `--patch`，不依赖 MCP browser patch 是否启用 |
| `subagent-guard.js` | v79 DSH Host 插件：depth ≥ 1 的代理用 `agent.ctx.tools.restrict({deny})` 移除 `subagent` / `subagent_fork` / `workflow` / `ralph`，并用 `tools.guard` 在调用时兜底拒绝（含 workflow 绕过 tool maxDepth 的路径）；根代理不受影响 |
| `subagent-guard.test.mjs` | 守卫与策略模板的独立验证（`node mirror-gateway/agent-core/subagent-guard.test.mjs`），不纳入 `tests/run-all.mjs` 的 21 个文件 |
| `index.js` | 统一导出 |

## 接口

### `runAgentTask(opts) -> Promise<Object>`

```js
import { runAgentTask } from './agent-core/index.js';

const result = await runAgentTask({
  prompt: '找香港可预订的亲子餐厅',
  userId: 'u1',                 // 用户维度隔离
  conversationId: 'c1',         // 会话维度隔离（工作目录 + session 命名空间）
  sessionId: realDshSessionId,  // 可选；续接多轮记忆，传上一轮返回的 sessionId
  browserSessionId: 'ws-session-id', // 可选；仅作事件元信息，广播路由由 gateway 决定
  permissionMode: 'workspace-write', // 默认
  approvalPolicy: 'never',      // 默认 'ask'；无人值守任务用 'never'
  extraPatchPath: '/abs/path/mcp-overlay.yml', // 可选；--patch overlay（MCP browser 配置）
  timeout: 180000,              // 默认 180s
  signal: abortController.signal, // 可选；取消
  onEvent: (rawEvent) => {},    // 每条 NDJSON 事件回调一次（已补 sessionId）
});
// => { ok, sessionId, finalText, reason, events, error?, stderr?, durationMs }
```

- **失败不 reject**：用 `ok:false` + `error` 表达（`EMPTY_PROMPT` / `TIMEOUT after Nms` / `ABORTED` / `DSH_EXIT_N` / `NO_COMPLETED_FINAL` / `DSH_ERROR` / `PATCH_NOT_FOUND` / `SPAWN_FAILED`）。
- `ok:true` 的判定：进程退出码 0 **且** 收到 `final` 事件 **且** `final.reason.kind === 'completed'` **且** 未超时/未取消。
- `finalText` 优先取 `final.text`；无 final 时回退为所有 `text` 事件拼接。
- `events` 是原始 DSH 事件数组（每条都补了 `sessionId`），便于审计/回放。

### `normalizeEvent(event, ctx?) -> Object|null`

单条 DSH 事件 → 单条 gateway WS 事件（或 `null` 表示不推送）。

```js
const wsEvent = normalizeEvent(raw, {
  taskId, sessionId, conversationId, userId, messageIndex,
});
```

`messageIndex` 用于 `chat.message.messageId` 递增（默认 0）。

### `buildDshEnv(overrides?) -> Object`

返回隔离后的子进程 env（强制 `DSH_HOME` / `DSH_TELEMETRY_MODE=DISABLED` / `npm_config_cache`；从 `config/model.env` 注入 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL`）。**密钥不会被打印或返回给调用方日志**。

## 事件映射（DSH `--json` → WS）

实测事件类型（最小任务）：`session`, `status`×4, `thinking`, `text`, `final`；工具任务额外有 `tool_call`, `tool_result`。

| DSH 事件 | WS 事件 | 说明 |
|---|---|---|
| `text {text}` | `chat.message {role:'agent', text, ts, messageId, stream:'snapshot', ...}` | **完整消息快照，不是 token delta**。同 `messageId` 到达时前端应**替换**气泡文本，不追加 |
| `thinking {text}` | `activity.log {level:'debug', message, ts, meta:{source:'dsh.thinking'}}` | 模型思考，调试用 |
| `tool_call {callId,tool,input}` | `task.step {status:'active', title:tool, detail:JSON(input), stepId:callId}` | 工具开始 |
| `tool_result {callId,status,result,error}` | `task.step {status:'done'\|'failed', detail, stepId:callId}` | 工具结束 |
| `status {phase,turn,step,usage}` | `agent.phase {phase:'planning'\|'done', label, meta:{turn,step,usage}}` | turn/step 边界 |
| `final {sessionId,reason,text}` | `agent.phase {phase:'done'\|'error', final:true, text, label}` | 终态；TENANT 若跟踪到终态不再重复广播 |
| `error {message,code?}` | `error {code, message, recoverable:false}` | runner 级错误 |
| `session` | `null` | 无 WS 载荷（身份由 `runAgentTask` 返回） |
| 未知类型 | `activity.log` (debug) | 截断后透出 |

所有字符串按上限截断（text 8000、detail 2000、title/label 200、error.message 2000），并剥离控制字符、规范化换行。

`approval.required` **不由 agent-core 产生**——DSH headless 无实时审批通道；由 gateway/Sentinel 层按 CONTRACTS §5.3 发出。

## 与 MCP browser 配合

MCP browser server（由另一子代理实现）以 stdio MCP 提供 `mcp__mcp-browser__browser_search` 等工具。DSH 通过 `--patch` overlay 加载 `dsh-mcp-client` 配置：

```js
// 默认即可：不传 extraPatchPath 时 agent-runner 会读取 mcp-browser.patch.yml
// 模板，用 config.js 的 MIRROR_NODE_BIN / MIRROR_MCP_BROWSER_SERVER 渲染出
// 本次运行的临时 patch 并传给 --patch（结束后删除）。
await runAgentTask({
  prompt, userId, conversationId,
  permissionMode: 'workspace-write',
  approvalPolicy: 'never', // 无人值守；需要 HITL 时用 'ask' 但 headless 无审批响应通道
});
// 需要自定义 overlay 时显式传路径；'' 表示禁用默认 MCP patch。
// await runAgentTask({ ..., extraPatchPath: '/abs/path/overlay.yml' });
```

agent-core 只负责把 overlay 路径作为 `--patch` 参数透传；默认模板由 agent-core 维护，内容中的 node / MCP server 路径来自 `config.js`。DSH 工具调用会通过 NDJSON 的 `tool_call`/`tool_result` 事件流式回传。

### 可移植路径（v68-portable）

所有路径由 `mirror-gateway/config.js` 决定，默认从模块位置推导仓库根（`MIRROR_ROOT`），不再有用户主目录或 `/opt/node-...` 的硬编码：

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `MIRROR_ROOT` | `<仓库根>`（由 `config.js` 位置推导） | 默认路径的根 |
| `MIRROR_DSH_HOME` / `DSH_HOME` | `<root>/dsh-standalone/.dsh-home` | DSH 家目录、sessions、临时 patch |
| `MIRROR_DSH_BIN` | `<root>/dsh-standalone/.dsh-runtime/node_modules/.bin/dsh` | DSH 可执行文件（测试可指向 fake DSH） |
| `MIRROR_MODEL_ENV` | `<root>/dsh-standalone/config/model.env` | 模型密钥 / baseURL 文件 |
| `MIRROR_MCP_BROWSER_SERVER` | `<root>/dsh-standalone/mcp-browser/server.js` | 生成的 MCP patch 里的 server 路径 |
| `MIRROR_NODE_BIN` | `process.execPath` | 生成的 MCP patch 里的 node 路径 |
| `MIRROR_WORKSPACES_ROOT` | `<root>/.agent-workspaces` | 每租户/用户/会话的工作区根 |
| `MIRROR_TASK_TIMEOUT_MS` | `600000` | 默认硬超时 |

`renderMcpBrowserPatch()` 可用于检查模板渲染结果；完整 env 表与独立运行步骤见仓库根 `PORTABILITY.md`，嵌入 API 见 `KERNEL.md`。

## 多用户 / 多沙箱隔离

1. **身份隔离**：`tenantId + userId + conversationId` 决定工作目录 `<MIRROR_WORKSPACES_ROOT>/<tenant>/<user>/<conversation>/`（默认根为 `<root>/.agent-workspaces`），路径段经过白名单清洗（只允许 `[A-Za-z0-9._-]`），防目录穿越。每次 spawn 的 cwd 就是该目录，`--add-dir` 只授权这一个目录（不授权整个项目根目录）。
2. **会话隔离**：DSH `--session-id` 只在 id 真实存在于 `$DSH_HOME/sessions` 或 projcache 时才传入；首轮不带该参数，DSH 生成 `session-<uuid>`，调用方保存返回的 `sessionId` 并在后续轮次传回即可续接记忆。不同用户/对话使用不同 cwd，DSH 的 session 采用 cwd 绑定，天然不能跨用户串话。
3. **环境隔离**：`DSH_HOME` 默认指向工作区内独立 home（`MIRROR_DSH_HOME` 可显式覆盖；`DSH_HOME` 旧名仅接受 `MIRROR_ROOT` 内的路径，避免继承宿主 `~/.dsh`），`DSH_TELEMETRY_MODE=DISABLED`，`npm_config_cache` 指向工作区缓存；密钥仅从 `MIRROR_MODEL_ENV`（默认 `dsh-standalone/config/model.env`）读取并注入子进程 env，不进日志、不回传。
4. **资源隔离**：单任务默认 600s 硬超时（`MIRROR_TASK_TIMEOUT_MS` 可覆盖）；`AbortSignal` 取消会 SIGTERM→1s 后 SIGKILL 子进程；事件数组上限 5000 条，stderr 上限 8KB。

## 自检记录

- `node --check agent-core/*.js` 全部通过。
- 实测 `printf 'hi' | dsh --profile headless --json -`：退出码 0，事件类型 `session×1, status×4, thinking×1, text×1, final×1`，耗时约 6.3s（首次模型调用）；`final.reason.kind === 'completed'`，`final.text` 非空。
- 实测工具任务：额外产出 `tool_call`/`tool_result`（`tool: 'bash'`，`result: 'AGENTCORE_TOOL_OK'`），退出码 0。
- 实测未知 `--session-id muse-u1-c1`：DSH exit 1 + `error` 事件（印证首轮不能传自定义 id）。
- 通过模块 `runAgentTask()` 端到端实测：首轮 `ok:true`、`session-3a6b3358-…`、`reason.kind='completed'`、`finalText='AGENTCORE_E2E_OK'`、8 条事件（`session×1,status×4,thinking×1,text×1,final×1`），耗时 4823ms；第二轮传回该 sessionId 成功续接并回忆出 token，耗时 3942ms；所有事件都带 `sessionId`；标准化后 WS 类型为 `agent.phase×5, activity.log×1, chat.message×1`。
- 取消/校验实测：`AbortController.abort()` 800ms 后任务以 `ok:false,error:'ABORTED'` 结束（1760ms）；空 prompt → `EMPTY_PROMPT`；缺失 overlay → `PATCH_NOT_FOUND`。
- `--patch` overlay 实测：overlay 路径必须放在 `--profile` **之前**（launcher 级 flag；放后面会被 headless app 当成 `unknown option '--patch'`）。修正后带空 overlay 的任务 `ok:true`、`finalText='PATCHCHECK_OK'`。
