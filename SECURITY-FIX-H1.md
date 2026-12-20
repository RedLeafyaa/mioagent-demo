# SECURITY-FIX-H1 — v83 H1（凭据泄露）与 H3（fail-open）修复

- 时间：2026-12-20
- 范围：`mirror-gateway/agent-core/agent-runner.js`、`mirror-gateway/agent-core/mcp-browser.patch.yml`（新增）`SECURITY-FIX-H1.md`、`.lead-chrome-test/v83-h1fix-test.mjs`
- 未修改：`mirror-gateway/server.js`、`web/**`、`tests/**`、`script-sandbox.js`、`dsh-standalone/**`、`mirror-gateway/config.js`（无需改动）、`connectors/store.js`
- 未重启 8790；测试全部使用隔离临时目录/端口（测试不监听 8790）。

## 1. 根因回顾

- `buildDshEnv()` 以前以 `{ ...process.env }` 继承网关环境，把 `MIRROR_TOKEN_SECRET`（会话/任务 token + v82 MCP capability token 的 HMAC 密钥）、`MIRROR_DATA_DIR`、`MIRROR_HOST/PORT` 等带进 DSH 节点进程。
- DSH 的 `grep` 工具（打包的 `rg`，不忽略二进制）在 DSH PID 命名空间内可读 `/proc/<dsh-pid>/environ`，因此真实 agent 可拿到 `DEEPSEEK_API_KEY` 与 `MIRROR_TOKEN_SECRET`。
- bwrap 不可用/探测失败时 `resolveDshSandbox()` 只 warn 并回退宿主启动（H3 fail-open）。
- MCP 所需 `MUSE_*` 以前通过 patch 模板的 `!!js process.env.X` 在 DSH 进程上下文求值，迫使这些值出现在 DSH env。

## 2. 修复内容

### 2.1 DSH 子进程 env 改为显式白名单（H1）

`buildDshEnv()` 不再继承 `process.env`，只透传：

- `PATH`、`HOME`、`TZ`、`LC_*`
- `DSH_HOME`、`DSH_TELEMETRY_MODE=DISABLED`、`npm_config_cache`（硬隔离写入）
- `model.env` 中的 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL`（proxy 生效时在 `runAgentTask` 中替换为占位符 + 本机代理 URL）
- 非密钥的 delivery 预算提示 `MUSE_DELIVERY_STATE_FILE` / `MUSE_SOFT_DEADLINE_AT` / `MUSE_HARD_DEADLINE_AT`（v58 回归需要；不含凭据）
- `MUSE_COMPACT_RUN` / `MUSE_GRADER_RUN` 标记
- 离线测试注入的 `FAKE_DSH_*` / `V<n>_*` capture 变量（仅在非敏感名称时透传；`tests/run-all.mjs` 的 fake-DSH 测试依赖）

明确移除：`MIRROR_TOKEN_SECRET` 与所有 `MIRROR_*`、网关内部 env、任意父进程密钥（如外部 `DEEPSEEK_API_KEY` 若不在 `model.env` 也不会透传），以及 `MUSE_USER_ID` / `MUSE_TENANT_ID` / `MUSE_CONVERSATION_ID` / `MUSE_TASK_ID` / `MUSE_MCP_TOKEN` / `MUSE_MCP_SOCKET` / `MUSE_BROWSER_SESSION_*`。

### 2.2 MCP patch 改为渲染期字面量（H1）

- 模板 `mcp-browser.patch.yml` 的 `env:` 改为 `@@MCP_ENV_<NAME>@@` 占位符，不再有 `!!js process.env.*`。
- `renderMcpBrowserPatch({ env })` 用 `JSON.stringify()`（YAML 双引号安全标量）写入：
  `MUSE_MCP_TOKEN`、`MUSE_MCP_SOCKET`、`MUSE_USER_ID/TENANT_ID/CONVERSATION_ID/TASK_ID`、`MUSE_BROWSER_SESSION_ID/TOKEN`、`MUSE_DELIVERY_STATE_FILE/SOFT_DEADLINE_AT/HARD_DEADLINE_AT`。
- `connectors/store.js` 无 per-run token 的渲染仍是字面量空串；`runAgentTask` 对传入的 connector patch 做一次 per-run 临时副本改写（`rewriteMcpEnvInPatchText`，也兼容旧的 `!!js` 行），把本 run 的值写回；MCP 子进程由 DSH 从 patch 的 `env:` 显式传入。
- DSH 进程 env 不再包含任何 MUSE MCP/身份/浏览器 session token。

### 2.3 模型密钥缓解：网关本机 loopback 模型代理（H1）

- 每个需调用模型的 run，网关在 `127.0.0.1:<随机端口>` 起一个临时 HTTP 代理；DSH env 中：
  - `DEEPSEEK_API_KEY` = 随机占位符 `dsh-local-<48hex>`
  - `DEEPSEEK_BASE_URL` = `http://127.0.0.1:<port>/v1`
  - 真实 key 只保留在网关进程内存中。
- 生成 per-run `llm-deepseek` overlay patch，将 `baseURL` 指向代理并保留用户 `cordis.patch.yml` 中的 `models` 等配置（DSH 整行 config 替换语义）。
- 代理限制：
  - 仅监听 `127.0.0.1`，仅接受占位符凭据（`x-api-key` 或 `Authorization: Bearer`）
  - 仅转发 `POST/GET/DELETE/HEAD` 到 `/v1/messages`、`/v1/files`、`/v1/files/<id>`；其余路径 403
  - 请求体上限 160 MiB（超限 413）、上游空闲超时 300s（超时 504）、客户端断开即销毁上游请求
  - 丢弃客户端传入的 `authorization` / `x-api-key` / `cookie` 等，注入真实 key（同时发送 `x-api-key` 与 `Authorization: Bearer`；DSH 实际 wire 为 `x-api-key`，已在真实 DSH + mock upstream 上验证）
- 若代理启动失败 / `cordis.patch.yml` 无法渲染：**回退到直接注入真实 key 并打印 WARN**（见残留风险）。

### 2.4 H3 fail-closed

- `resolveDshSandbox()`：bwrap 缺失/探测失败返回 `{ enabled:false, blocked:true, reason:'bwrap-not-found'|'bwrap-probe-failed' }`。
- `runAgentTask()` 在创建 workspace / patch 之前检查 `blocked`，返回：
  `DSH_SANDBOX_UNAVAILABLE: <reason>; install bubblewrap (bwrap) or set MIRROR_DSH_SANDBOX=off to run in UNSAFE mode without the sandbox`
- 显式 `MIRROR_DSH_SANDBOX=off`（及 `0/false/no/disabled`）才允许宿主降级，并打印一次：
  `[agent-runner] WARN: 不安全模式 (UNSAFE MODE): DSH sandbox disabled (disabled-by-env); DSH runs with host filesystem access`
- 保留 fake-DSH 兼容：`MIRROR_DSH_BIN` 位于 `os.tmpdir()` 且未强制 `MIRROR_DSH_SANDBOX=on` 时继续跳过沙盒（`fake-dsh-test-override`，不 warn）。

## 3. 验证结果

### 3.1 `.lead-chrome-test/v83-h1fix-test.mjs`（真实 bwrap + node fake DSH + 真实 node 子进程）：33/33 PASS

- `buildDshEnv`：无 `MIRROR_TOKEN_SECRET` 名称/值、无任何 `MIRROR_*`、无 MUSE 身份/token/socket/browser token；保留 PATH/HOME/DSH_HOME/DSH_TELEMETRY_MODE/npm cache。
- `renderMcpBrowserPatch`：无 `@@MCP_ENV_@@` 残留，无 `process.env` / `: !!js`，token 含引号/换行时仍为合法 YAML 双引号标量。
- 真实 bwrap 内 fake DSH（PID 2）：
  - env 无 `MIRROR_TOKEN_SECRET` 名称/值、无 `MIRROR_*`、无真实 `DEEPSEEK_API_KEY`；`DEEPSEEK_API_KEY=dsh-local-...`（占位符），`DEEPSEEK_BASE_URL=http://127.0.0.1:<port>/v1`；`MUSE_MCP_*`/`MUSE_USER_ID`/`MUSE_TASK_ID`/`MUSE_BROWSER_SESSION_TOKEN` 不在 DSH env。
  - 直接读 `/proc/self/environ`：无 `MIRROR_TOKEN_SECRET` 名称/值、无真实 key。
  - `grep -a -F MIRROR_TOKEN_SECRET /proc/<dsh-pid>/environ` 退出码 1、无输出；`grep DEEPSEEK_API_KEY=` 只看到占位符；`/proc/1/environ` 被 000 目录遮住（status 2）。
  - 渲染后的 MCP patch：`MUSE_MCP_TOKEN`、`MUSE_MCP_SOCKET=/tmp/mcp-gateway.sock`、身份/任务/浏览器 session/delivery 均为字面量，无动态表达式。
  - 按 DSH 方式（scrubbed parent env + patch env）启动 fake MCP 子进程：拿到 `MUSE_MCP_TOKEN`、`MUSE_MCP_SOCKET`、身份与 delivery 文件；不含 `MIRROR_TOKEN_SECRET`、真实 key、`MIRROR_DATA_DIR`、任何 `MIRROR_*`。
  - 模型代理：`llm-deepseek` overlay patch 含代理 URL 且保留 `models`；沙盒内用占位符访问 `/v1/messages` → 200，mock upstream 收到 `/v1/messages` 且 `x-api-key`/`Authorization` 为真实 key；错误占位符 → 401；非法路径 → 403；upstream 从未看到占位符或非法路径。
- H3：
  - PATH 中无 bwrap（`MIRROR_DSH_BIN=/bin/true`，非 tmpdir）→ `resolveDshSandbox().blocked=true`、`reason=bwrap-not-found`；`runAgentTask()` 返回 `ok:false` + `DSH_SANDBOX_UNAVAILABLE`，未创建 workspace、未 spawn。
  - 显式 `MIRROR_DSH_SANDBOX=off` → `disabled-by-env`、stderr 出现 `不安全模式 (UNSAFE MODE)`、fake DSH 仍以最小 env + 模型代理运行（无 secret/真实 key/MIRROR_DATA_DIR/MUSE_MCP_TOKEN）。
- `node --check mirror-gateway/agent-core/agent-runner.js` / `config.js` 通过。

### 3.2 其他回归

- `node tests/run-all.mjs` → **22/22 通过**（含 v47/v49/v58/v72 等 fake-DSH 测试；v58 的 DSH env delivery 变量断言保持通过）。
- 真实 DSH 端到端探针（临时 `DSH_HOME` + 临时 `model.env` + 真实 bwrap + mock upstream，未使用真实 key/未访问真实模型服务）：真实 DSH 的模型请求到达 mock upstream `/v1/messages`，且 mock 收到 `x-api-key: v83-real-run-key` / `Authorization: Bearer v83-real-run-key`，证明 `llm-deepseek` overlay patch + 代理注入在真实 DSH 上生效。

## 4. 残留风险与后续建议

1. **`DEEPSEEK_API_KEY`**：模型代理生效时真实 key 已不在 DSH env（测试验证）；但：
   - 若代理启动失败或 `$DSH_HOME/cordis.patch.yml` 无法解析/渲染，代码会回退到直接注入真实 key（打印 WARN）。这是有意的可用性回退，属于残留风险，建议监控该 WARN。
   - agent bash 与宿主共享网络（H2 未修），可读取自己进程 env 中的占位符并调用 `127.0.0.1:<proxy>`，因此仍可消耗模型 token / Files API 配额（不能拿到 key，不能把请求转发到任意 URL）。建议尽快做 H2 的网络隔离（独立 netns + egress 白名单）或给代理加按任务的调用配额。
2. **H2（未修）**：agent bash 仍可访问 `127.0.0.1:8790`，网关仍信任 `X-User-Id` 头（D1–D3）；本次未改 `server.js`。MCP capability token 只绑定本任务/会话（agent 可从自己的 patch 文件读到任务级 token，属既定设计），但仍需按 H2 建议处理网络与网关鉴权。
3. **轮换密钥**：修复前 G3 已把真实 `DEEPSEEK_API_KEY` 与 `MIRROR_TOKEN_SECRET` 暴露进会话/测试环境；请轮换这两个密钥，并清理/限制包含泄露内容的历史 session（旧 token 在 secret 轮换后失效）。
4. **旧测试预期**：`.lead-chrome-test/v82-gateway-auth-test.mjs` 中有两条断言基于旧实现，已不适用，需要 lead 更新（本次未改该文件）：
   - 断言 patch 文本包含 `MUSE_MCP_TOKEN: !!js 'process.env.MUSE_MCP_TOKEN || ""'`（现已改为字面量）。
   - 其 fake DSH 从自身 `process.env.MUSE_MCP_TOKEN/MUSE_MCP_SOCKET` 读取 token/socket 做 socket 调用（现这些值只进入 MCP 子进程的 patch env，不再进入 DSH env）；应改为从 `--patch` 文件解析或验证 MCP 子进程 env。
5. **H4** 只读信息暴露面与旧 session 清理不在本次范围。

## 5. 复现

```bash
cd /home/aoi/bishe/dockerdemo
node .lead-chrome-test/v83-h1fix-test.mjs   # 33/33
node tests/run-all.mjs                      # 22/22
```
