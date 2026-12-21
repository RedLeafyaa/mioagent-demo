# V109-STREAM — 聊天真正流式输出（逐段/逐 token）

日期：2026-12-21
范围：`mirror-gateway/agent-core/{agent-runner,event-stream,assistant-stream-bridge}.js`、`web/js/app.js`、`.lead-chrome-test/v109-stream-test.mjs`、本文件。

## 1. 根因（已用源码 + 真实 DSH 0.3.0-rc.4 复核）

网关一直用 `--json` 启动 DSH（`agent-runner.js` 的 `args = [...patchArgs, '--profile', 'headless', '--json']`）。

- `dsh-headless/src/json-stream.ts` 的 `projectJsonRun()` 只在 `assistant/message` 提交时输出整段
  `thinking` / `text` 快照；逐 token 的 `text-delta` / `reasoning-delta` 不写 stdout。
- `dsh-headless/src/index.ts` 里确实有 `streamReasoning()`，格式为：
  - 块开始写一行 `dsh: reasoning:\n`
  - 之后原样写 reasoning chunk 文本（无前缀）
  - 块结束（下一个非 reasoning frame / finish / dispose）时补一个换行
  - 其它 stderr 是 `dsh: <message>\n` 诊断，或 `dsh: <CODE>: <message>\n` 错误。
- **但 `streamReasoning()` 只在没有 `--json` 时安装**：
  `const stopReasoning = projection === undefined ? streamReasoning(...) : undefined`
  （`dsh-headless/src/index.ts:382`）。
  因此网关的实际模式（`--json`）下 stderr **完全没有** reasoning delta。
  实测（mock Messages 模型返回 thinking + text）：

  - `--json`：stderr 为空；stdout 只有已提交的 `thinking`/`text` 快照。
  - 非 `--json`：stderr 为 `"dsh: reasoning:\nFirst reasoning part. Second reasoning part.\n"`，
    stdout 只有最后一段文本。

所以“只解析 stderr”在 `--json` 下不会让聊天流起来；要同时保留结构化事件（tool_call / status /
receipt / trace）并做到真正逐 token，必须在 DSH 进程内订阅 `agent/assistant-stream`，把实时 chunk
送到网关。本次在不改 DSH 本体的前提下，用现有 `--patch` 插件机制补上这一层。

## 2. 实现

### 2.1 `mirror-gateway/agent-core/assistant-stream-bridge.js`（新增，DSH Host 插件）

- 通过 `--patch` 的 `insert` 行以 `muse-assistant-stream` 挂载，与 `subagent-trace.js` 同样的
  “纯观察插件”模式（不碰工具、提示词、策略、Session 事件）。
- 监听 `agent/assistant-stream` 的 `frame.type === 'chunk'`：
  - `block-start`（`blockType`）给每个 agent 维护 reasoning / text 块序号；
  - `reasoning-delta` → stdout 写 `{"type":"thinking","text":"...","delta":true,"block":N}`
  - `text-delta` → stdout 写 `{"type":"text","text":"...","delta":true,"block":N}`
  - 只投影 root agent；`origin` 为 `subagent` / `side` / `rewind`、有 `parentSession` 或
    `delegationDepth > 0` 的 agent 全部跳过。
- 只写模型流文本，不写 prompt / 工具参数 / env / 日志 / 错误；单行超过 4000 字符会按码点切片。
- 插件文件在仓库 `mirror-gateway/agent-core/` 下，sandbox 的 projectRoot 只读挂载自带它；
  无 sandbox 时直接可读。

### 2.2 `agent-runner.js`

1. **挂载桥接插件**：每次运行生成一个临时 patch（`writeAssistantStreamPatch()`，0600，写到
   `DSH_HOME/tmp`，`finally` / 早退清理；`MIRROR_STREAM_BRIDGE=off` 可关）。它在
   `--patch` 顺序中位于 policy patch 之前，保证 v103 断言“policy patch 是最后一个”不变。
   sandbox 的 `originalPatches` 也加入它，确保 patch 文件被 bind 进沙箱。
2. **stderr 解析**（`createReasoningStderrParser()`，导出供测试）：
   - 只认整行精确的 `dsh: reasoning:` 作为块开始；
   - 块内按行/分块流出文本，但任何以 `dsh: ` 开头的行都视为诊断并**结束块、不转发**；
     块外所有普通 stderr 一律忽略（错误日志不会变成 UI 文本）；
   - 每个块分配稳定 id `stderr-rN`；
   - 支持任意 chunk 切分（含标记跨 chunk）。
   - 该路径在网关 `--json` 模式下实际不会触发（stderr 无 marker），作为旧/未来 runtime 与
     plain-mode 兼容保留。
3. **增量管线**：
   - stdout 桥接 delta（`delta:true`）与 stderr 解析 delta 都走同一个 40ms / 2KB 合并器；
   - delta 事件**不写入** `result.events`、**不累加** `finalText`，只调用 `onEvent()` 立即广播；
     避免长回答把 `MAX_EVENTS=5000` 填满而挤掉 `final`/`error`，也避免最终文本重复；
   - 任何非 delta 事件进入 `ingest()` 前先 flush 合并器，保证“delta 永远在 snapshot 之前”；
   - 进程 close 前先 `parser.end()` + flush 再处理 stdout 尾部，顺序一致；
   - reasoning：维护 `thoughtId -> 累计 delta 文本`（最多 64 块）。提交的 `thinking` 快照到达时
     按“相等/前缀”匹配到产生它的块（DSH 快照有 8KB 上限，故用前缀容错），并把同一个
     `thoughtId` 写到快照事件上，前端因此是“原位替换”而非新增气泡；
   - 若 stdout 桥接已在流 reasoning，则忽略 stderr 通道，避免未来 DSH 同时开启时重复。
4. 未改 `server.js`：新事件类型不是 `chat.message`，所以 server 的
   `if (event.type === 'chat.message') messageIndex += 1` 不会因 delta 自增；
   snapshot 仍按原规则拿到同一个 messageId。

### 2.3 `event-stream.js`

- `text` + `delta:true` → `{ type:'chat.delta', role:'agent', delta, messageId, stream:'delta', deltaSeq }`；
- `text`（无 delta）→ 原 `chat.message` 快照（`stream:'snapshot'`），messageId 仍为
  `${sessionId||'ctl'}:${taskId||'task'}:m${index}`；
- `thinking` + `delta:true` → `{ type:'thinking.delta', delta, thoughtId, messageId, stream:'delta' }`；
- `thinking`（无 delta）→ 原 `activity.log`（`meta.source='dsh.thinking'`），新增
  `stream:'snapshot'` 与 `meta.messageId = thoughtId`，供前端按同一 id 原位覆盖；
- 每次 delta 带单调 `deltaSeq`（前端 deduper 对整包做 hash，避免同一毫秒的相同 token 被误去重）；
- `normalizeEvents()` 仍只在 `chat.message` 上递增 messageIndex，delta 不占号。

### 2.4 前端

- `web/js/app.js`：新增 `case 'chat.delta'`，用 `message.messageId` 调
  `applyAgentMessage({ delta, stream:'delta' })`。现有 `applyAgentMessage` 已经是
  “同 id 追加、snapshot 覆盖”（`isDelta` 分支追加，`stream==='snapshot'` 时用快照文本覆盖），
  `chat.message` 路径不变。
- `thinking.delta` 走 app.js 已有分支 → `applyThinking` → `normalizeThinkingItem/applyThinkingItem`
  （纯函数）按 `thoughtId` 追加；`activity.log` 的 `dsh.thinking` 快照用同一
  `meta.messageId` 覆盖。
- `chat-stream.js` 未改：它已经按 rAF 从 store 重建，消息/思考文本从 state 读取，delta 追加后
  自然逐帧增长；没有新增加载/光标样式（CSS 不在范围内）。

## 3. 去重与顺序语义（最终以 snapshot 为准）

| 内容 | delta 事件 | 快照事件 | 合并键 |
| --- | --- | --- | --- |
| 回答文本 | `chat.delta` | `chat.message` | 同一 `messageId`（`...:m${messageIndex}`） |
| 思考文本 | `thinking.delta` | `activity.log` (dsh.thinking) | 同一 `thoughtId`（`bridge-rN` / `stderr-rN`） |

- 网关保证同一轮的 delta 先于快照发出；前端 delta 追加、快照覆盖，因此最终显示只保留一份
  权威全文。
- 前端 `serverEventDeduper` 依旧生效（双通道重复投递会去重）；delta 的 `deltaSeq` 防止相同
  文本的相邻片段被误判为重复。

## 4. 限制 / 已知边界

1. **text-delta 的原始来源**：DSH 0.3.0-rc.4 的 `--json` stdout 与 stderr 都没有 text-delta
   （stderr 的 `streamReasoning()` 在 `--json` 下不安装）。文本流式来自新增的
   `assistant-stream-bridge.js` 插件，而不是 DSH 自身输出，也不是改 DSH 本体。插件缺失或
   `MIRROR_STREAM_BRIDGE=off` 时，`--json` 模式会退回“整段快照”；stderr 解析只在非 `--json`
   运行（测试/旧 runtime）才有数据。若未来 DSH 把 text-delta 输出到 stdout/stderr 并带上
   `delta:true`，`event-stream.js` 可直接识别。
2. **stderr 文本判定是启发式**：块内“行首且以 `dsh: ` 开头”视为诊断并关闭块；若模型
   reasoning 本身在某行以 `dsh: ` 开头，该行会被丢弃（不会被当作日志泄漏，反之普通日志也
   不会被当推理）。网关只在 `--json` 下运行，该解析器在生产路径不激活。
3. **重试/丢弃的 attempt**：DSH 可能放弃一次 attempt 后提交另一次。文本 delta 会被最终快照
   覆盖，没问题；被放弃 attempt 的 reasoning delta 可能留下一个没有快照覆盖的思考气泡
   （本次未做按 attemptId 回滚；如需要可在 bridge 输出 attempt 标记并加 reset 事件）。
4. **一个 assistant/message 多个 reasoning 块**：桥接按块 id 区分；快照按文本前缀匹配回块。
   若快照文本被 8KB 截断仍可匹配（delta 累计文本以快照为前缀）。多个 text 块时 delta 都落到
   当前 messageIndex，随后第一个快照替换 mN、第二个快照生成 mN+1（极端情况下中间态会短暂
   合并）；正常单 text 块模型不受影响。
5. **既有长度上限**：event-stream 单字段 8000 字符，前端追加 12000 字符；超长回答在 snapshot
   替换时可能比流式过程短（这是既有快照上限，不是本次引入）。如需解除需另改 LIMITS。
6. 没有改 `server.js` 的结构/白名单；`chat.delta` / `thinking.delta` 直接经
   `broadcastTaskEvent` 下发，`ws-server` 对事件类型无过滤。

## 5. 验证

### 5.1 真实 DSH 模式对照（mock Messages 模型，返回 thinking + text）

- `--json`：stderr `""`；stdout 含已提交的 `thinking` / `text`，无任何 delta。
- 非 `--json`：stderr `"dsh: reasoning:\nFirst reasoning part. Second reasoning part.\n"`；
  stdout 只有 `FINAL-ANSWER`。

### 5.2 真实 DSH 经 `runAgentTask`（`--json` + 桥接插件）

实际事件序列（节选）：

```text
session
status(turn_start)
status(step_start)
thinking  delta:true  text:"Let me think. Step two of reasoning."  thoughtId:"bridge-r1"
text      delta:true  text:"FINAL-ANSWER"
thinking  delta:false text:"Let me think. Step two of reasoning."  thoughtId:"bridge-r1"
text      delta:false text:"FINAL-ANSWER"
status(step_end)
status(turn_end, completed)
final     text:"FINAL-ANSWER"
```

`result.ok === true`，`finalText === "FINAL-ANSWER"`（未被 delta 重复累加），delta 不在
`result.events` 中。

### 5.3 自动化测试

- `.lead-chrome-test/v109-stream-test.mjs`（新增）：
  - fake DSH：stderr reasoning 分块 + `dsh: ERROR: LEAK_CANARY...` 诊断 + stdout 快照；
    断言 delta 在 snapshot 之前、thoughtId 相同、诊断/密钥 canary 不出现在任何 UI 事件；
  - fake DSH：stdout 桥接 text/thinking delta + 快照；断言批量合并、顺序、snapshot 文本、
    `finalText` 不重复、delta 不进入 `result.events`；
  - 完整 gateway 归一化链（模拟 server.js 的 messageIndex）：`chat.delta` 与 `chat.message`
    同 messageId，`thinking.delta` 与 `activity.log` 同 meta.messageId，messageIndex 只被
    snapshot 递增一次；
  - 真实 DSH（`--json`，经 `runAgentTask`）：至少 1 段 text delta + 1 段 reasoning delta；
  - 真实 DSH（非 `--json`）：stderr 含 `dsh: reasoning:`，导出的解析器至少抽出一段
    reasoning delta，且不把最终文本当推理；
  - 插件单测（fake ctx 捕获 stdout）与 timeline delta→snapshot 合并单测。
  - 结果：**52/52 checks passed**（`node .lead-chrome-test/v109-stream-test.mjs`）；
    快速模式 `V109_SKIP_REAL=1` 为 42/42。
- `node --check`：`agent-runner.js`、`event-stream.js`、`assistant-stream-bridge.js`、
  `web/js/app.js`、`web/js/components/chat-stream.js` 全部通过。
- `node tests/run-all.mjs`：**38/38 test files passed, 0 failed**（改动前后均跑过）。
- 未重启 8790；未改 live gateway。注意：`server.js` 的 `agentCoreCache` 在首次加载后缓存
  `agent-runner`/`event-stream`，所以正在运行的 8790 进程需要由 lead 在合适时重启（并刷新
  页面以加载新的 `web/js/app.js`）后才会使用新代码；本次按约束没有重启它。

## 6. 未改的路径

- DSH 本体（`dsh-standalone/.dsh-runtimes/**`）未改。
- `mirror-gateway/server.js` 未改（一行都没有动）。
- 其它组件/页面/样式（`web/js/components/chat-stream.js`、CSS、其它 `web/js/**`）未改。
- `tests/**` 现有断言未改（仅 `tests/test-results.json` 等测试运行产生的报告文件会被
  `run-all` 重写，提交前已还原）。
- 新增一个文件：`mirror-gateway/agent-core/assistant-stream-bridge.js`（DSH 观察插件，
  仅保持原有 `--patch` 机制，不修改 DSH 代码）。
