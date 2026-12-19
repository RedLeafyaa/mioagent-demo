# DSH 子代理：一层限制与沙盒共享（v79）

> 状态：**已研究并实现一层限制**。DSH 0.3.0-rc.4 的 `node_modules` 保持 pristine；未改 `web/**`、`mirror-gateway/server.js`、MCP server/client、`tests/**` 测试源文件，未改 `dsh-standalone/.dsh-home/**`。**未重启 8790**；本次改动在 gateway 进程重启后生效（`agent-runner.js` 在启动时已加载，运行中的进程不会热更新模块）。
>
> 验证结果：`node --check` 通过；`node tests/run-all.mjs` **21/21**；守卫单测 **20/20**；在隔离 DSH_HOME 中真实 headless 跑通主代理派一层、子代理无法再派，且子代理仍能看到 MCP `browser_*` / `script_*` 工具。

## 0. 四行结论

1. **DSH 机制**：headless 默认就有 `subagent`（spawn）、`subagent_fork`（fork）、`workflow`（workflow-ptc）等派生入口；深度由 Host `subagent.maxDepth`（默认 1）/ 工具 `maxDepth` 控制，会话头 `delegationDepth` 与 `AgentOptions.subagentDepth` 单调累计。
2. **一层限制**：已实现两层硬限制——每次运行强制注入 `tool-subagent.*.maxDepth = 1`，并加载 Host 插件把 depth ≥ 1 的代理的工具层 `subagent` / `subagent_fork` / `workflow` / `ralph` 直接 deny（工具隐藏 + 调用时 guard 拒绝），不靠提示词；根代理仍可派一层。
3. **沙盒共享**：子代理与父对话共用同一个 Host MCP 进程、同一 `MUSE_CONVERSATION_ID` / `MUSE_TASK_ID`，因此 `browser_*` 与 `script_*` 都走父对话同一个沙盒；脚本沙盒注册表键本来就忽略 `subagentId`。当前无需要修的共享代码。
4. **未改路径**：DSH `node_modules/**`、`web/**`、`tests/**` 测试源文件、`mirror-gateway/server.js`、`dsh-standalone/mcp-browser/**`、`dsh-standalone/.dsh-home/**`、`dsh-standalone/config/**`，也未重启 8790。只新增/修改了 `mirror-gateway/agent-core/**` 与新增 `SUBAGENT-DESIGN.md`；`tests/test-results.json` 是测试 runner 自动重写的报告。

---

## 1. DSH 0.3.0-rc.4 子代理机制

源码位置（下文省略公共前缀）：
`dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/@deepseek-ai/`。

### 1.1 哪个插件、哪个工具名，headless 默认启用吗

`dsh-base/cordis.patch.yml` 的 Host 组合（约 384–436 行）挂载了：

```yaml
- id: subagent
  name: '@deepseek-ai/dsh-subagent'
- id: subagent-spawn-in-process
  name: '@deepseek-ai/dsh-subagent-spawn-in-process'
- id: subagent-fork-in-process
  name: '@deepseek-ai/dsh-subagent-fork-in-process'
- id: tool-subagent-control
  name: '@deepseek-ai/dsh-tool-subagent-control'
- id: tool-subagent
  name: '@deepseek-ai/dsh-tool-subagent'
  config:
    provider: spawn
    toolName: subagent
- id: tool-subagent-fork
  name: '@deepseek-ai/dsh-tool-subagent'
  config:
    provider: fork
    toolName: subagent_fork
- id: workflow-ptc
  name: '@deepseek-ai/dsh-workflow-ptc'
  config:
    provider: spawn
- id: tool-workflow
  name: '@deepseek-ai/dsh-tool-workflow'
```

headless profile 的 `profiles/headless/cordis.patch.yml` 是空数组 `[]`，bundle 列表只有 `dsh-base` + `dsh-headless`，所以这些 Host 行**默认启用**。实际模型看到的工具名是 `subagent`、`subagent_fork`、`workflow`（`dsh-tool-workflow` 的 `toolName` 默认 `workflow`）；`ralph` 只在额外启用 `dsh-tool-ralph` 时出现，但它也通过 workflow engine 创建子代理，所以本实现一并列入 deny。

headless 不像 Web 那样把 agent plane 搬进 preset：`dsh-web-app/cordis.patch.yml` 会禁用 Host 的 `tool-subagent` 等行，再由各 preset 挂载工具；`dsh-headless` 不这么做，只有 `agent-preset-registry` 被打开（用于 Session 恢复）。因此 **headless 的根代理和子代理默认都跑 Host 组合**，`dsh-subagent/src/child-agent.ts` 的注释也明确说明：

> A rosterless deployment keeps its model-facing rows on the host plane, where the child already sees them through the tool registry's global layer.

这就是为什么不能只在 headless 里定义一个“子代理 preset”就指望它去掉 Host 工具：preset 的工具是额外挂在子作用域的，Host 全局层仍然可见。见 §2.3。

### 1.2 深度 / max delegation 配置

DSH 没有叫 `maxDelegationDepth` 的字段，等价物是：

- **Host 设置**：`@deepseek-ai/dsh-subagent` 的 `maxDepth`，默认 `1`（`dsh-subagent/src/index.ts:193-200`）。它“supplies the delegation tools' depth when their own configuration omits it”；`0` 禁止派生，`1` 只允许直接子代理。用户可在 Plugins → Subagent 页面改它，**用户值会覆盖插件组合值**（`dsh-subagent/README.md:49`）。
- **工具级**：`@deepseek-ai/dsh-tool-subagent` 的 `maxDepth`，可为非负整数或 `'provider-managed'`；省略时每次派读取 Host 设置；**显式工具级深度优先**（`dsh-tool-subagent/src/index.ts` 的 Config 与 `resolveMaxDepth(config.maxDepth)` 调用）。
- **运行时计算**：`dsh-subagent/src/child-agent.ts` 的 `resolveChildDepth(parent, maxDepth)` 取 `parent` 的 `delegationDepthOf(parent) + 1`，超过 maxDepth 抛 `SubagentDepthError`（code `DEPTH_EXCEEDED`）。`delegationDepthOf` 取 `session.header.delegationDepth` 与 `options.subagentDepth` 的较大值（`src/depth.ts`）；会话头的持久化深度是单调下限，恢复后不能“变回顶层”。
- 子会话的 `delegationDepth` 写入 Session header；创建时同时写入 `AgentOptions.subagentDepth`（`childSessionMeta` / `resolveChildAgentOptions`）。这就是任务里问的 `delegationDepth` 字段的用途。
- 子代理工具还会向模型注入运行时提示（“Delegation depth for `subagent`: current 1, maximum 1, remaining levels 0...”）；这是**提示**，不是执行层强制，执行层由 `resolveChildDepth` 和我们的 guard 负责。

**结论**：单靠 Host 默认 `maxDepth=1` 已经能挡住 `subagent` / `subagent_fork` 工具的二层派生，但有两个缺口：

1. 用户在 Plugins → Subagent 里改大 Host `maxDepth` 会覆盖组合值；
2. `workflow-ptc` 的 `startChild` 直接调用 `ctx.subagents.startActivation()`，**没有传 `maxDepth`**（`dsh-workflow-ptc/src/host.ts:218-244`），因此 workflow 派生不受工具级 maxDepth 约束。depth=1 的子代理若还持有 `workflow` 工具，可以再派生第三层。这是本实现必须加工具层 guard 的原因。

### 1.3 preset / 工具白名单

- `dsh-tool-subagent` 支持 `agentPreset`（强制子代理 preset）和 `allowedAgentPresets`（模型可选列表）。但 `spawn` provider 支持 `agentPreset`，`fork` provider 的 capability 是 `agentPreset: false`（`dsh-subagent-fork-in-process/src/index.ts:37`），所以**不能给 fork 子代理强制预设**。
- 子代理没显式 preset 时继承父代当前的 preset revision；headless 根代理没有 preset，子代理继承 Host 组合；即使显式选了 preset，Host 全局工具仍可见（§1.1 引用）。preset 本身 README 也说明“presets are not security sandboxes”。
- 因此，**headless 下的“子代理 preset 不含 subagent 工具”不能作为唯一硬边界**。本实现改用 DSH 的正式工具扩展点 `ctx.tools.restrict()` + `ctx.tools.guard()`（`dsh-tools/README.md:89-91`）在工具层裁剪，并在服务层保留 `maxDepth=1` 作为第二层。这与 `dsh-timeline/src/delegation.ts` 对 worker 的处理方式一致（它用 `agent/created` + `agent.ctx.tools.restrict` + `tools.guard` 禁止 worker 使用 timeline 工具）。

### 1.4 子代理的 cwd / workspace / session / 权限

- **cwd/workspace**：`agent-runner.js` 用 `spawn(..., { cwd: workspace })` 启动 DSH，`workspace` 是 `(tenant,user,conversation)` 对应的目录。`childSessionMeta()` 把父 Session header 的 `cwd` 复制给子 Session（未显式指定 `cwd` 时）；`spawn` 子代理从空会话开始，但起始目录与父一致。当前 `subagent` 工具没有 cwd 参数，workflow 也把父的运行目录传给子代理，所以**当前子代理 cwd = 父对话 workspace**。
- **session**：每个子代理有自己的 Session（`parentSession` 指向父，`origin: 'subagent'`，`delegationDepth` 持久化）；spawn 子代理不带父对话历史，fork 子代理带父对话已完成轮次。`parent` Session 仍存在并接收完成通知。
- **权限**：`captureDelegatedPolicyOverrides()` 把父的 sandbox 覆盖、permission preset（仅 `auto` / `danger-full-access` 会被继承）捕获到子日志，并把 `approvalPolicy` 钉死为 `'never'`；子代理不能通过审批扩大权限。父的 `--permission-mode` / `--approval-policy` 由 agent-runner 传入顶层 DSH；子代理继承这套 delegated policy。  
- **模型**：子代理默认继承父的 provider/model/effort/maxTokens；显式 `agentOptions` 可覆盖。与本题的一层限制无直接关系。

### 1.5 MCP-browser / MCP-script 与 conversationId

- `mirror-gateway/agent-core/mcp-browser.patch.yml` 是 Host 级 `--patch`，插入一个 `@deepseek-ai/dsh-mcp-client` 行，由 DSH Host 进程 spawn 一次 MCP server。工具注册在 Host 工具层。
- 该行把 `MUSE_USER_ID` / `MUSE_TENANT_ID` / `MUSE_CONVERSATION_ID` 从 DSH 进程 `process.env` 转发给 MCP 子进程（`!!js` 表达式）；agent-runner 在 `mirror-gateway/server.js:2869-2876` 把这些值放进 DSH 子进程 env，同时传 `MUSE_TASK_ID`。
- 子代理是 **in-process spawn**，与父共享同一个 DSH 进程、同一个 `tools` 服务、同一个 MCP client 连接；不会为子代理再起一个 MCP server，也没有 per-agent env 覆盖。因此子代理调用 `browser_*` / `script_*` 时，MCP server 看到的仍是父对话的 `MUSE_CONVERSATION_ID` / `MUSE_TASK_ID`。
- MCP server 的脚本/浏览器身份不是模型自报的参数：`dsh-standalone/mcp-browser/client.js:96-104` 把 env 固定为 `X-User-Id` / `X-Tenant-Id` / `X-Conversation-Id` / `X-Task-Id` 请求头；网关脚本沙盒路由从 `X-Conversation-Id` 取对话身份（`mirror-gateway/server.js:4116` 等），不会信任模型填的 `conversationId`。这符合 SCRIPT-SANDBOX §3.5 的“不能信任模型自己填的 conversationId”。
- `mirror-gateway/script-sandbox.js` 的 `ScriptSandboxRegistry._key` 是 `tenantId + userId + conversationId`，明确不含 `subagentId`；`getOrCreate` 的 `subagentId` 仅作审计字段。当前 gateway 工作树已接上 `script_sandbox_open` / `script_run` 路由（本次未改）。
- **子代理 workspace 再确认**：即便未来某个调用方给子代理设置了不同 cwd，脚本沙盒仍按父 conversation 的 workspace 挂载（registry key 与 `workspaceFor(ctx)` 由父 conversation 决定）。这是设计而非 bug。

**验证（真实 DSH headless，隔离 DSH_HOME）**：同时加载 `mcp-browser.patch.yml` 与新的 `subagent-policy.patch.yml`，让根代理派一个子代理并只让它列工具。子代理回复（节选）：

> 当前工具清单中，完整函数名都带 `mcp__mcp-browser__` 前缀；去掉该前缀后：以 `browser_` 开头（13 个，含 `browser_search` / `browser_navigate` / `browser_extract_page` / `browser_screenshot` ...）；以 `script_` 开头（4 个，`script_run` / `script_sandbox_open` / `script_sandbox_close` / `script_sandbox_status`）；`subagent`、`subagent_fork`、`workflow` 均未看到。

同时 MCP server 启动日志为 `[mcp-browser] ready`。这说明子代理确实继承 Host MCP 工具；由于是同一个 MCP 进程、同一个 env，`browser_*` / `script_*` 走的就是父对话会话沙盒。

### 1.6 一层限制的另一个绕过面：workflow

`dsh-workflow-ptc` 的 `startChild()` 不传 `maxDepth`（见 §1.2），所以子代理若仍有 `workflow` 工具，可以在 depth=1 启动 depth=2/3 的 workflow 子代理。`dsh-tool-ralph` 也走 `workflowEngine.start()` / `subagents` 并创建子代理，同样需要防。仅给 `tool-subagent` 配 `maxDepth: 1` **不够**；必须在工具层 deny `workflow` / `ralph`。

---

## 2. 一层限制的实现

### 2.1 目标与约束

- 根代理（depth 0）必须仍能使用 `subagent`（以及 `subagent_fork` / 正常 workflow 编排，若 profile 允许）。
- depth ≥ 1 的子代理不能再创建任何子代理（包括 spawn、fork、workflow、ralph 路径）。
- 不改 DSH `node_modules`；不改 `web/**`；不改正在运行的 8790；最好不依赖模型是否遵守提示词。
- 必须对“每次运行”生效，不能因为 `extraPatchPath:''`（关闭浏览器 patch、grader 等路径）而失效。

### 2.2 两层实现

**第 1 层：每次运行强制注入工具级 `maxDepth: 1`**

新增 `mirror-gateway/agent-core/subagent-policy.patch.yml`：

```yaml
- id: tool-subagent
  config:
    provider: spawn
    toolName: subagent
    maxDepth: 1
- id: tool-subagent-fork
  config:
    provider: fork
    toolName: subagent_fork
    maxDepth: 1
- insert:
    - id: muse-subagent-depth-guard
      name: @@MIRROR_SUBAGENT_GUARD@@
```

- Patch 的 `config` 是整体替换，所以重新写全 `provider` / `toolName`。它覆盖 Host `subagent.maxDepth` 用户设置，因为显式工具深度优先（`dsh-subagent/README.md:49`）。
- `agent-runner.js` 新增 `renderSubagentPolicyPatch()`（317 行）和 `writeSubagentPolicyPatch()`（366 行）；`@@MIRROR_SUBAGENT_GUARD@@` 被替换为 `subagent-guard.js` 的**绝对路径**（JSON 字符串化）。DSH `dsh-app-boot` 的 HostResolvedRootInclude 会把绝对路径转为 `file://` URL（`dsh-app-boot/src/index.ts` 的 `HostResolvedRootInclude.import`），所以临时 patch 放在 `$DSH_HOME/tmp` 或 `os.tmpdir()` 都能加载。
- 该 patch **始终**作为最后一个 `--patch` 追加（`agent-runner.js:572-588`），不依赖 `mcp-browser.patch.yml` 是否被 `extraPatchPath` / connector patch 替代。若模板/守卫缺失，`writeSubagentPolicyPatch` 返回 `SUBAGENT_PATCH_TEMPLATE_MISSING` / `SUBAGENT_GUARD_MISSING`，本次 run **fail closed**（不静默跳过限制）。
- 生成的临时 policy patch 在 `.finally` 里清理（`cleanupPolicyPatch()`）。

**第 2 层：Host 工具层 guard（覆盖 workflow 绕过、显式跳过 maxDepth 的情况）**

新增 `mirror-gateway/agent-core/subagent-guard.js`，导出 Cordis Host 插件：

```js
export const name = 'muse-subagent-depth-guard'
export const inject = ['agents', 'tools']
```

行为：

- 对每个 `agent/created` 的代理（以及插件晚加载时 `ctx.agents.list()` 中已存在的代理）：若 `session.header.origin === 'subagent'` 或 `max(header.delegationDepth, options.subagentDepth) >= 1`，调用 `agent.ctx.tools.restrict({ deny: ['subagent','subagent_fork','workflow','ralph'] })`。工具被隐藏（schema / guidance 不再进入该子代理的模型请求），不只是提示词。
- 同时注册全局 `ctx.tools.guard(exec => ...)`：即使工具定义在限制生效前已被模型看到（stale call）、或某个工具重新注册到 agent 自己的作用域绕过 mask，调用时也会被 guard 以 `SUBAGENT_DEPTH_EXCEEDED` 拒绝。guard 对 `workflow` 的直接服务调用路径尤其重要（它绕过 `startActivation` 的 maxDepth 参数）。
- `agent/disposed` 和插件卸载时释放 mask。根代理不受影响。
- 不 deny MCP 工具（`mcp__mcp-browser__*`）或 `send_message` / `list_agents` / `wait_agent`，所以子代理仍能与父对话协作、使用同一浏览器/脚本沙盒。
- 实现模式与 `dsh-timeline/src/delegation.ts` 的 worker mask 一致（该插件也是 `agent/created` + `restrict` + `guard`）。

### 2.3 为什么不只用 preset / 为什么不用网关 HTTP 拒绝

- 本网关运行 `--profile headless`，默认是 Host agent plane（§1.1）；preset 不能移除 Host 全局工具。Web 的“preset 拥有全部工具”做法需要先改 headless 的整个 agent plane 布局，改动面大且容易影响其他工具。
- `fork` provider 不支持 `agentPreset`；`workflow` / `ralph` 也没有“给子代理指定 preset”的参数，因此 preset 无法覆盖全部派生路径。
- 网关的 HTTP/WS 层并不中介 DSH 内部 `ctx.subagents.startActivation()`；派生发生在 DSH 进程内。对 headless 而言，DSH Host 插件 + 工具层限制是比 HTTP 网关更直接、更硬的执行点。网关层"拒绝 depth>=1"需要一个可观测的 depth 参数，而当前 MCP 调用带的是父 conversation，不是 per-agent depth；这正是改用 Host 插件的原因。
- 结论：**preset 不是安全沙盒；本方案使用 DSH 正式的工具限制 API 和服务层 maxDepth，两者都不是提示词。**

### 2.4 文件与生效链路

| 文件 | 变更 | 说明 |
|---|---|---|
| `mirror-gateway/agent-core/subagent-policy.patch.yml` | 新增 | 工具级 `maxDepth=1` + 插入 guard 插件；模板 |
| `mirror-gateway/agent-core/subagent-guard.js` | 新增 | Host 插件：depth ≥ 1 时 deny 4 个派生入口；调用时 guard 兜底 |
| `mirror-gateway/agent-core/agent-runner.js` | 修改 | 渲染/写入 policy patch，始终传给 `--patch`（最后层）；失败 fail closed；`finally` 清理 |
| `mirror-gateway/agent-core/subagent-guard.test.mjs` | 新增 | 独立单测（20 checks）；不在 `tests/run-all.mjs` 的 21 个文件里 |
| `mirror-gateway/agent-core/README.md` | 修改 | 文件表补充新文件/职责 |
| `SUBAGENT-DESIGN.md` | 新增 | 本文 |

运行时的 `--patch` 顺序为：profile bundles → 默认/自定义 browser patch → connector patch → model override patch → **subagent policy patch**。policy patch 最后应用，优先于其他层对 `tool-subagent` / `tool-subagent-fork` 的配置。

**生效时间**：代码在 gateway 的 `agent-runner.js` 中；运行中的 8790 已加载旧模块，**需要重启 gateway 才会启用**。本次按要求**没有重启**。重启后新任务自动使用新 policy；运行中的旧任务不受影响。DSH 子进程本身下次由 gateway spawn 时自然加载新 patch。

---

## 3. 沙盒共享结论

**结论：子代理使用父对话的浏览器沙盒 + 脚本沙盒；当前共享链路正确，无需修改。**

证据链：

1. **同一 MCP 进程**：`mcp-browser.patch.yml` 是 Host 级 MCP client；spawn 子代理 in-process，共享 Host `tools` 服务（`dsh-subagent-spawn-in-process/README.md` 明确说 “shares this process and its agent factory, LLM, and tool services”）。子代理不会另起 MCP server。
2. **同一身份 env**：agent-runner 在 DSH 进程 env 里设置 `MUSE_CONVERSATION_ID`（server.js:2871）、`MUSE_TASK_ID`（2874）；MCP client 启动时读取并固定成 `X-Conversation-Id` / `X-Task-Id` 请求头（`dsh-standalone/mcp-browser/client.js:88-104`）。子代理与父共享进程，没有 per-agent env/header 覆写。
3. **同一注册表键**：`mirror-gateway/script-sandbox.js` 的 `ScriptSandboxRegistry._key` 用 `(tenantId,userId,conversationId)`，`subagentId` 不入 key；浏览器沙盒/审批同样按 conversation/task 归属。见 `script-sandbox.js:2566-2572`、`getOrCreate` 的注释“A subagent must pass the parent conversation context; subagentId is only carried for audit attribution”。
4. **真实运行验证**：隔离 DSH_HOME 的 headless 运行中，子代理工具列表包含 13 个 `browser_*` 和 4 个 `script_*`（带 `mcp__mcp-browser__` 前缀），证明继承成功；同时 `subagent` / `subagent_fork` / `workflow` 被隐藏，证明限制没有误伤 MCP。
5. **workspace**：子代理 cwd 继承父 Session 的 cwd（`childSessionMeta` 复制 `parentHeader.cwd`）；脚本沙盒始终按父 conversation 的 workspace 挂载，即使未来子代理 cwd 不同也不会新建第二个沙盒。

**已知但不在本次范围的差距**：MCP 进程只认父 conversation/task，没有 per-subagent identity。`client.js` 已支持可选的 `MUSE_SUBAGENT_ID` 审计字段，但 in-process 子代理没有独立 env，gateway 目前也无法在工具调用级注入它；因此浏览器/脚本审批卡暂时不能显示“具体哪个子代理”。这不影响共享语义，但若后续产品要求审批卡归属，需要在 DSH MCP 工具包装层或 per-call 元数据上补，不是本次一层限制的阻塞项。

---

## 4. 风险与限制

1. **只覆盖 DSH 模型可调用的派生工具**。子代理仍可以用 `bash` / `web_fetch` 等工具执行任意命令；理论上可以通过外部进程调用另一个 `dsh` 或访问网络。这是 DSH sandbox / 脚本沙盒 / 产品策略的边界，不是子代理深度限制能解决的。不要把本方案当作完整安全沙盒。
2. **工具名依赖默认配置**。guard 默认 deny 名为 `subagent` / `subagent_fork` / `workflow` / `ralph`。如果 profile patch 把 `workflow` 的 `toolName` 改了，或新增其他会创建子代理的工具，需要在 `subagent-guard.js` 的 `DEFAULT_DENY` 或插入行的 `config.deny` 里补名。当前 headless base 的默认名已覆盖全部已挂载派生入口。
3. **policy patch 的 `config` 是整体替换**。如果未来 profile 给 `tool-subagent` / `tool-subagent-fork` 增加 `modelSelection`、`agentPreset` 等配置，本 patch 需要同步重述，否则会被覆盖掉。当前 headless base 只配置了 `provider` 和 `toolName`。
4. **out-of-process provider 不受本地 guard 保护**。本 headless 只挂 spawn/fork（in-process）；如果以后接入 ACP/Codex 等外部 provider，它们的子代理不是本地 `agent`，`agent/created` guard 不会作用到外部运行时，需要在那类 provider 自己的配置/运行时上限制递归（不要为子代理挂载外部 provider，或使用其自身 depth 策略）。
5. **UI 用户设置与管理员禁用开关**：Plugins → Subagent 可以把 Host `maxDepth` 改大，但本方案的显式工具级 `maxDepth: 1` 优先；即便工具级失效，depth ≥ 1 的 guard 仍会拒绝调用（按名字）。反过来，如果管理员把 Host `maxDepth` 设为 `0` 想完全禁用派发，本策略的显式 `1` 会覆盖它——这是为了让主代理始终能派一层；若需要保留“管理员一键禁用全部子代理”的开关，应另加一个显式 policy 配置/环境变量来控制本策略，而不能依赖 Host 设置的 0。
6. **子代理提示里仍会出现深度提示**。实跑中，depth=1 子代理的上下文仍带 DSH 的 “Delegation depth ... Do not call ...” 文本（它由工具插件的 `systemPrompt.context` 提供，即使工具被 restrict 隐藏也可能保留）。这是提示文本，不是执行层漏洞；工具列表中已无 `subagent` / `subagent_fork` / `workflow`，且调用 guard 会拒绝。
7. **DSH 升级**：若未来 DSH 把 `workflow` 也接入 `maxDepth` 或提供原生“depth≥1 禁止全部派生”的配置，可以简化 guard；升级时需验证 `agent/created`、`agent.ctx.tools.restrict`、`tools.guard`、`session.header.delegationDepth` 等公共 API 及 base 行 id 是否变化。

---

## 5. 验证方法与结果

### 5.1 静态检查

```bash
cd /home/aoi/bishe/dockerdemo
node --check mirror-gateway/agent-core/agent-runner.js
node --check mirror-gateway/agent-core/subagent-guard.js
node --check mirror-gateway/agent-core/subagent-guard.test.mjs
node mirror-gateway/agent-core/subagent-guard.test.mjs   # 20/20 checks passed
```

### 5.2 全量回归

```bash
node tests/run-all.mjs
# 21/21 test files passed, 0 failed (本机两次运行约 43–63s)
```

本次未改 `tests/**` 测试源文件；`tests/test-results.json` 由 runner 自动重写。

### 5.3 真实 DSH headless 冒烟（隔离 DSH_HOME，不改真实 .dsh-home / 8790）

用临时 `DSH_HOME`（复制 `profiles/` 与 `cordis.patch.yml`）和临时 workspace，加载生成的 policy patch（可选再加载 `renderMcpBrowserPatch()` 生成的 browser patch），运行 `dsh --profile headless --json --approval-policy never ... "请调用 subagent ..."`，然后让子代理尝试再派 / 列出工具。结果：

- 根代理 `tool_call subagent` → `started subagent agent-1`（根仍可派一层）。
- 子代理真实回复中没有 `subagent` / `subagent_fork` / `workflow`，并说明“该工具不在我可用的工具列表中”；即使它引用了系统提示中的 depth 文本，也无法调用。
- 加载 browser patch 后，子代理工具列表包含 `mcp__mcp-browser__browser_*`（13 个）和 `script_*`（4 个），证明 MCP 工具继承与沙盒共享。
- DSH 0.3.0-rc.4 的 `node_modules` 未改一行。

复现要点（不打印 key）：

```bash
H=$(mktemp -d)
cp -a dsh-standalone/.dsh-home/profiles "$H/"
cp dsh-standalone/.dsh-home/cordis.patch.yml "$H/"
# 生成 policy + browser patch（node --input-type=module import render...）
DSH_HOME="$H" MUSE_CONVERSATION_ID=test MUSE_TASK_ID=test \
  dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/.bin/dsh \
  --patch "$PWD/.tmp/policy.yml" --patch "$PWD/.tmp/browser.yml" \
  --profile headless --json --approval-policy never \
  --add-dir "$PWD/.tmp/workspace" "..."
```

> 真实运行需要模型凭据（`dsh-standalone/config/model.env`），不要在日志/文档中打印 key。上面命令只是验证路径；本次运行后临时 DSH_HOME 与临时 workspace 已清理。

### 5.4 重启 8790 后建议的最小验收

1. 重启 gateway（本次不执行）；确认新任务的 DSH `--patch` 参数里出现 `subagent-policy-*.yml`。
2. 在聊天里让主代理派一个子代理；确认 `subagent` 能成功（根仍可派一层）。
3. 让子代理尝试再调用 `subagent` / `workflow`；应看不到工具或得到 `SUBAGENT_DEPTH_EXCEEDED`。
4. 让子代理调用 `browser_session_open` / `script_run`；应复用父对话已有沙盒（同一 conversationId 审批/沙盒），不新建第二个；父对话没有既有沙盒时应弹父对话的审批卡。
5. 若子代理的 `browser_*` 调用被拒绝，检查 MCP server 日志是否仍是同一个 `[mcp-browser] ready` 进程，以及 gateway 的 conversationId 是否一致。

---

## 6. 未改 / 已改路径清单

**修改或新增（本次）**

- `mirror-gateway/agent-core/agent-runner.js`（新增 policy patch 渲染/写入、始终 `--patch`、清理）
- `mirror-gateway/agent-core/subagent-policy.patch.yml`（新增）
- `mirror-gateway/agent-core/subagent-guard.js`（新增）
- `mirror-gateway/agent-core/subagent-guard.test.mjs`（新增）
- `mirror-gateway/agent-core/README.md`（文件表）
- `SUBAGENT-DESIGN.md`（新增）

**保持未改**

- `dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/**`（DSH 全部包保持 pristine）
- `web/**`
- `tests/**` 测试源文件（仅 runner 自动重写 `tests/test-results.json`）
- `mirror-gateway/server.js`
- `dsh-standalone/mcp-browser/**`
- `dsh-standalone/config/**`、`dsh-standalone/.dsh-home/**`
- `mirror-gateway/agent-core/mcp-browser.patch.yml`（浏览器 patch 未动，policy 从其解耦）
- 没有重启/占用 8790；本地的隔离冒烟使用临时 DSH_HOME 和随机/临时 workspace。
