# NETNS — H2-C DSH 网络隔离（v87-netns）

- 时间：2026-12-20（Asia/Singapore）
- 范围：`mirror-gateway/agent-core/agent-runner.js`、新增 `mirror-gateway/agent-core/model-relay.mjs`、`NETNS.md`、`.lead-chrome-test/v87-netns-*.mjs`、少量过时断言更新（`.lead-chrome-test/v81-dsh-sandbox-test.mjs`、`v82-gateway-auth-test.mjs`）；`dsh-standalone/mcp-browser/README.md` 仅补说明。
- 约束：**未改** `mirror-gateway/config.js`、`server.js`、`web/**`、`dsh-standalone/mcp-browser/server.js|client.js`、`tests/**`；**未重启 8790**。所有验证使用临时端口、临时 `MIRROR_DATA_DIR`/DSH_HOME/workspace/MCP socket 和 mock upstream。

## 1. 实现

### 1.1 默认开启网络命名空间

`runAgentTask()` 在沙盒启用时默认 `--unshare-net`：

- `resolveDshSandbox()` 的 bwrap 探针改用 `--unshare-all`（含 netns），不再 `--share-net`。
- `buildDshSandboxArgs()` 默认输出 `--unshare-net`；仅当显式传入 `unshareNet: false` 时输出旧的 `--share-net`。
- netns 内只有 `lo`（bwrap 0.11.1 自带 UP，即使 `--cap-drop ALL`），没有宿主回环/网关/其他 TCP 服务的路由，**也无法解析/访问外网（无 DNS）**。
- MCP 网关继续通过 `/tmp/mcp-gateway.sock`（UDS bind-mount）访问，不依赖网络命名空间；`client.js` 使用 `MUSE_MCP_SOCKET` 时不需要 TCP。

### 1.2 模型代理：Unix socket 为主，保留 TCP 回退

`startModelProxy()`（`agent-runner.js`）现在支持：

- **UDS 监听**：每次 run 生成唯一短路径 `<ROOT>/.tmp/model-proxy-<pid>-<ts>-<rand>.sock`（路径超过 100 字节时改用 `/tmp/mirror-model-*.sock`），监听后 `chmod 0600`；`close()` 关闭 listener 并删除 socket 文件。
- **TCP 监听**：非 netns 模式仍保留 `127.0.0.1:<随机端口>`（DSH 需要 `http://` baseURL）；`MIRROR_MODEL_PROXY_TCP=1` 在非 netns 下强制只开 TCP。
- 非 netns 模式下 UDS 失败会自动回退 TCP；**netns 模式下必须拿到 UDS**，否则任务失败，不会回退到宿主 TCP/真实 key。
- 原有 placeholder 校验、方法/路径白名单、请求大小限制、真实 key 注入逻辑不变；真实 key 只在网关进程内注入上游 `x-api-key` + `Authorization: Bearer`。

### 1.3 沙盒内 relay

新增 `mirror-gateway/agent-core/model-relay.mjs`：

- `buildDshSandboxArgs()` 将宿主模型代理 UDS bind 到 `/tmp/model-proxy.sock`，将 relay 脚本只读 bind 到 `/tmp/model-relay.mjs`。
- netns 模式下 bwrap 内命令变为：

  ```text
  node /tmp/model-relay.mjs --port 18080 --uds /tmp/model-proxy.sock -- <runtime.bin> <dsh args...>
  ```

- relay 监听 `127.0.0.1:<relayPort>`（默认 18080；每个沙盒独立 netns，端口不冲突），逐连接双向转发到 UDS。
- relay 启动前会探测 UDS 可连接；然后 spawn DSH（继承 stdin/stdout/stderr），转发 SIGTERM/SIGINT/SIGHUP，随 DSH 退出而退出。relay 作为沙盒 PID 1，不会在 DSH 结束后残留。
- relay 启动失败（端口非法/监听失败/UDS 不可用/DSH 启动失败）时向 stderr 输出 `DSH_MODEL_PROXY_UNAVAILABLE: ...` 并以 **86** 退出；host 在 `child.on('close')` 中识别退出码或 marker，返回 `DSH_MODEL_PROXY_UNAVAILABLE`。
- DSH 只看到 `DEEPSEEK_BASE_URL=http://127.0.0.1:<relayPort>/v1` 与随机 placeholder `DEEPSEEK_API_KEY=dsh-local-...`；relay 配置通过 argv 传递，不进入 DSH env，DSH env 仍无 `MIRROR_*`/真实 key。

### 1.4 启动顺序与清理

1. `resolveDshSandbox()` 决定是否 bwrap（缺失/失败 fail-closed，原有 H3 行为）。
2. 创建 workspace、sandbox veil。
3. 读取 `model.env`，`startModelProxy()`（netns 下要求 UDS），渲染 `llm-deepseek` proxy patch（baseURL 指向沙盒 relay）。
4. 渲染 MCP patch / policy patch，组装 bwrap 参数（bind MCP socket、模型代理 UDS、relay 脚本）。
5. `spawn(bwrap ... node /tmp/model-relay.mjs ... -- DSH)`；整个进程组由 `--die-with-parent`/`killChild` 管理。
6. `finally` 中 `cleanupModelProxy()` 关闭 listener、删除 `model-proxy-*.sock` 和临时 patch；veil/临时文件清理。

### 1.5 fail-closed

以下情况在 netns 模式下均直接返回 `DSH_MODEL_PROXY_UNAVAILABLE`，**不 spawn DSH、不注入真实 key、不回退宿主网络**：

- `model.env` 缺少 `DEEPSEEK_API_KEY`/`DEEPSEEK_BASE_URL`；
- 上游 URL 非法或模型代理启动失败；
- UDS 监听失败（即使 TCP 回退成功也拒绝，因为 netns 下不可达）；
- 沙盒 relay 监听失败、UDS 探测失败或启动 DSH 失败。

## 2. 开关

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `MIRROR_DSH_UNSHARE_NET` | **on** | `off`/`0`/`false`/`no`/`disabled` 时恢复旧 `--share-net` + TCP 模型代理、不启动 relay。仅调试/回滚；会重新暴露 H2 网络风险。 |
| `MIRROR_MODEL_PROXY_TCP` | 空 | `1` 时非 netns 模式强制只监听 TCP；netns 模式仍必须 UDS，同时额外开 TCP（仅诊断）。 |
| `MIRROR_MODEL_RELAY_PORT` | `18080` | 沙盒内 relay 监听端口；非法值由 relay fail-closed。 |
| `MIRROR_DSH_SANDBOX` | 默认 on | 既有开关；`off` 仍是显式 UNSAFE 宿主运行（无 bwrap/netns），生产不应设置。 |

## 3. 真实验证（均未触碰 :8790 进程）

```bash
cd /home/aoi/bishe/dockerdemo
node .lead-chrome-test/v87-netns-test.mjs
node .lead-chrome-test/v81-dsh-sandbox-test.mjs
node .lead-chrome-test/v83-h1fix-test.mjs
node .lead-chrome-test/v82-gateway-auth-test.mjs
node tests/run-all.mjs
```

- `v87-netns-test.mjs`：**30/30**。
  - 真实 bwrap + `--unshare-net` 内：宿主临时 TCP listener 连接 `ERR:ECONNREFUSED`（host listener 0 次命中）；`127.0.0.1:8790` 同时用 Node connect 与 `curl` 探测均为 refused（`curl: (7) Failed to connect ...`）。
  - 沙盒内 fake DSH 通过 relay 调模型：mock upstream 收到真实 key（`x-api-key` + `Authorization: Bearer`），DSH 只见 placeholder；`/tmp/model-proxy.sock` 可见且 mode `0600`。
  - 真实 bundled DSH（非 fake）在 netns 内完成任务「只回复 NETNS-OK」：`ok=true`、`finalText=NETNS-OK`、mock upstream 命中 2 次且均带真实 key。
  - MCP：沙盒内通过 `/tmp/mcp-gateway.sock` 调用临时 UDS 网关返回 200（netns 不影响 UDS）。
  - opt-out：`MIRROR_DSH_UNSHARE_NET=off` 恢复共享网络 + TCP 模型代理（无 relay），宿主 TCP 可达且上游仍收到真实 key。
  - fail-closed 3 例（非法上游、缺失 model.env、relay 端口非法/监听失败）均返回 `DSH_MODEL_PROXY_UNAVAILABLE` 且 fake DSH marker 未生成；每次运行后无新增 `model-proxy-*.sock` 残留。
- `v81-dsh-sandbox-test.mjs`：**33/33**（原「沙盒可达宿主 HTTP」断言已按 v87 改为「不可达」，保留其余全部断言意图）。
- `v83-h1fix-test.mjs`：**33/33**（未改断言；`DEEPSEEK_BASE_URL` 现为 `http://127.0.0.1:18080/v1`，代理模型调用仍经 relay/UDS 成功）。
- `v82-gateway-auth-test.mjs`：**55/55**（更新两处过时断言：MCP patch 已是 v83 字面量渲染而非 `!!js process.env`；bwrap argv 由 `--share-net` 改为 `--unshare-net`；fake DSH 改为从渲染后的 MCP patch 读取 socket/token）。
- `tests/run-all.mjs`：**25/25**（本次运行包含并行新增的 `tests/v87-auth-test.mjs`；原 24 个测试 + v87-auth 全部通过，见 `.lead-chrome-test/v87-run-all.log`）。

## 4. 遗留与风险

1. **agent bash/工具完全断网**：无宿主 TCP、无外网、无 DNS。合法联网任务需走已审批的 `script_run` egress proxy（v81）或另行设计；浏览器/知识/脚本工具走 MCP UDS，不受影响。
2. **模型 token 配额风险**：agent 仍能读到自己的 placeholder，并可经沙盒内 relay 调用模型代理（路径白名单仅允许 `/v1/messages`、`/v1/files` 等）。它拿不到真实 key，但仍可消耗模型配额；这是既有 H1 残留，netns 不能消除。relay 仅转发到模型代理 UDS，不能访问其他宿主服务。
3. **MCP token 权限边界**：任务级 HMAC token 仍在渲染后的 MCP patch 中；agent 读到后只能操作本任务/会话允许的 MCP 路由（v82）。netns 不替代网关鉴权/route allowlist。
4. **bwrap 版本依赖**：0.11.1 实测 netns 下 `lo` 自动 UP；旧版 bwrap 需回归。缺少/不可用 bwrap 时默认 fail-closed（原有 H3）。
5. **显式关闭开关**：`MIRROR_DSH_UNSHARE_NET=off`、`MIRROR_DSH_SANDBOX=off` 会削弱/关闭隔离，仅用于调试/回滚；生产多租户不应设置。
6. **stale socket**：正常/失败路径均清理；若宿主进程被 SIGKILL，可能在 `<ROOT>/.tmp` 留下唯一命名的 stale socket 文件，不影响后续 run（每次随机新路径），可手工清理。
7. **真实 provider 回归**：本次真实 DSH 任务使用 mock upstream（SSE）验证 relay/UDS/真实 key 注入链路；未额外调用真实外部模型。上线前建议在临时端口网关 + 临时数据目录再跑一次真实 provider 小任务。

## 5. 未改路径

- 未改 `mirror-gateway/config.js`、`mirror-gateway/server.js`、`web/**`、`dsh-standalone/mcp-browser/server.js`、`dsh-standalone/mcp-browser/client.js`、`tests/**`。
- 未重启/占用 8790；未读写真实 `.data`。
