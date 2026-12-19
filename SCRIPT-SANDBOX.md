# 脚本沙盒（Script Sandbox）：可行性、设计与 v74/v76 原型

> 状态：**可行性 + 设计 + 原型**。原型模块未接入 `server.js`，前端/产品测试未改。
> v74 新增：`SCRIPT-SANDBOX.md`、`mirror-gateway/script-sandbox.js`、`.lead-chrome-test/v74-sandbox-test.mjs`。
> v76 新增/更新：`mirror-gateway/script-sandbox.js`（外网白名单 + 上传解压）、`SCRIPT-SANDBOX.md`、`SANDBOX-PERF.md`、`.lead-chrome-test/v76-sandbox-net-test.mjs`。
> 未改 `mirror-gateway/server.js`、`web/**`、`tests/**`、`dsh-standalone/**`；未重启 8790。

## 0. 结论（TL;DR）

1. **本机（WSL2、普通用户 aoi）可以不做 root 就做出真正的脚本沙盒**：`bwrap 0.11.1` 提供文件系统 + 网络命名空间隔离；`systemd-run --user --scope` 提供 cgroup v2 的 `MemoryMax` / `CPUQuota` / `TasksMax`；`prlimit` 提供 `RLIMIT_CPU` / `RLIMIT_FSIZE` / `RLIMIT_NOFILE`；`unshare -rn` 可作为无 bwrap 时的网络隔离降级。原型 17/17 项测试通过。
2. **裸 `unshare -n` 非 root 不可用**（Operation not permitted），必须走 user namespace（`unshare -rn`）或 bwrap。**cgroup 文件系统对 aoi 不可写**，所以内存/进程数限制走 `systemd-run --user --scope`，不是直接写 `/sys/fs/cgroup`。
3. **Docker 守护进程本身可用**（29.1.3，本地镜像有 `node:24-bookworm-slim`、`ubuntu:24.04` 等），`docker run --network none --memory ...` 也能限制并断网；但网关健康接口当前显示 `dockerAvailable:false`，原因是 `MIRROR_FORCE_RUNTIME=local-chrome` 强制本地 Chromium，不是 Docker 不可用。当前从本机拉 `alpine` 会因 registry 网络超时失败，只能先用本地镜像。
4. **建议落地顺序**：先接 bwrap + systemd-run 的本地后端（无需 root，适合当前 WSL）；Docker 后端作为容器化部署/需要更强隔离时的第二阶段。**联网分三档（v76）**：默认 `false` 断网；`'allowlist'` 白名单域名免审批、其他公网域名按 host 走 `authorizeNetwork`、IP/私网/本地一律拒绝；`true` 仍是完整出网、必须单独审批。完整出网（`true`）仍可访问宿主机 `127.0.0.1`、Windows 侧和云元数据，是高敏权限；白名单模式已用“宿主 egress proxy + 沙盒内 relay + netns”强制，不能绕过代理直连（原型验证）。
5. **子代理共用主对话沙盒**：注册表键固定为 `(tenantId, userId, conversationId)`，忽略 `subagentId`；子代理不新建沙盒、不继承独立联网授权，审批卡需带子代理归属。子代理“只能一层”必须由 agent preset / 网关权限实现，不能靠提示词。
6. **外网白名单（v76）**：`NETWORK_ALLOWLIST` 覆盖 GitHub/PyPI/npm/jsDelivr/unpkg/Hugging Face/Debian/Ubuntu/Go/Rust/Maven/RubyGems 等开发依赖域名（带 `*.githubusercontent.com`、`*.huggingface.co`、`*.hf.co` 子域通配），保守地不含 `github.io`、`hf.space`、第三方镜像、Docker registry、LLM API 等。白名单判定 `classifyNetworkRequest()` 返回 `allowlisted` / `approval-required` / `denied`；`isNetworkAllowed()` 是布尔快捷方式。实测 allowlist 模式访问 `raw.githubusercontent.com` 三次均 HTTP 200 且未触发审批。
7. **上传文件（v76）**：`saveUploadFile()` 保存 `.py` 等单文件；`extractUploadArchive()` 解压 zip。**不做内容审查**（产品明确要求），只做 zip-slip/绝对路径/反斜杠/盘符/符号链接/特殊文件/重复条目/加密/ZIP64 拒绝，以及压缩包大小、条目数、单条目大小、解压后总大小、实际 inflate 上限；默认不覆盖已有文件，失败回滚本次新建文件。默认上限：archive 64MB、entries 2000、单条目 64MB、解压后 256MB。
8. **性能（v76）**：bwrap/unshare/systemd-run 启动中位数约 8.5/3.4/10.9ms，Docker `ubuntu:24.04` 约 505ms；`runScript` Python/Node/Bash 约 87/102/76ms（直接 Python 约 21ms）；allowlist 代理额外约 66ms；64MB OOM 约 128–177ms 被杀（exit 137）；500ms 超时约 506ms 触发；4KB 输出上限约 79–116ms 触发；并发 2 个沙盒各约 71–72MB cgroup 内存、各约 76–89ms CPU、墙钟约 1.36s（1.2s sleep）。详见 `SANDBOX-PERF.md`。

## 1. 可行性探测

环境：Ubuntu 26.04.1 LTS（WSL2），内核 `6.18.58.1-microsoft-standard-WSL2`，systemd 259，bubblewrap 0.11.1，util-linux 2.41.3，Python 3.14.4，Node v24.23.0，Bash 5.3.9；用户 `aoi`（uid 1000，属于 docker 组）。`nsjail` 未安装。

### 1.1 结果表

| 探测 | 命令（摘要） | 本机结果 | 结论 |
|---|---|---|---|
| 裸网络命名空间 | `unshare -n true` | `Operation not permitted`（exit 1） | 非 root 不能直接 `unshare -n` |
| user+net 命名空间 | `unshare -rn true` | exit 0；ns 内 `ping 1.1.1.1` 为 Network unreachable，`curl` exit 7，`ip link` 只有 lo（DOWN） | 可作 bwrap 之外的网络隔离降级 |
| 映射 root | `unshare -n --map-root-user true` | exit 0；`id` 为 uid 0（userns 内） | 等价 userns+netns；原型优先用 bwrap |
| bwrap | `bwrap --version`；`--unshare-all` / `--share-net` / `--disable-userns` / `--clearenv` / `--ro-bind` / `--tmpfs` / `--bind` | 0.11.1 全部可用；`--disable-userns` 必须同时 `--unshare-user`；`--share-net` 只能配合 `--unshare-all` | 原型主隔离层 |
| `ulimit -v` | `ulimit -v 65536; python3 -c 'bytearray(200M)'`；`ulimit -v 262144; node -e ...` | Python 抛 `MemoryError`；Node 直接 V8 Fatal OOM（exit 133） | **Node 不能用 RLIMIT_AS**；Python/Bash 可用 |
| `ulimit -t` | `ulimit -t 1; python3` 忙循环 | 被 SIGKILL（exit 137） | CPU 时间硬上限可用 |
| `ulimit -u` | `ulimit -u 20;` 大量 fork | `fork: Resource temporarily unavailable`（exit 141） | 它是**按真实 UID**统计，会波及网关自身，**不要用** |
| `ulimit -f` | `ulimit -f 1024; dd ...` | SIGXFSZ（exit 153），文件截断到 1MB | 文件大小上限可用 |
| `prlimit` | `prlimit --as=... --cpu=... --fsize=... --nofile=... --core=...` | 全部可用（util-linux 2.41.3） | 原型用它设 CPU/FSIZE/NOFILE/CORE（以及无 cgroup 时的 AS） |
| `systemd-run --user --scope` | `-p MemoryMax=64M -p MemorySwapMax=0 -p CPUQuota=100% -p TasksMax=32` | 可用；scope 的 `memory.max=67108864` | 普通用户获得 cgroup v2 限制的关键 |
| systemd-run 额外属性 | `-p LimitNOFILE=256` / `-p LimitCORE=0` | `Unknown assignment`，失败 | 这两个用 `prlimit`，不要放 `-p` |
| system scope | `systemd-run --scope -p MemoryMax=64M true` | 需要交互认证，失败 | 非 root 不用 system scope |
| cgroup v2 | 读 `/sys/fs/cgroup/cgroup.controllers`；尝试创建 cgroup | 已挂载 v2；aoi 不可写（Permission denied） | 不能直接写 cgroup；只能经 systemd user scope |
| Docker 守护进程 | `docker info` / `docker images` | 29.1.3 可达；本地镜像：`node:24-bookworm-slim`、`ubuntu:24.04`、`dockerdemo/mirror-gateway` 等 | Docker 后端可行（需本地镜像/拉取网络） |
| Docker 限制 | `docker run --network none --memory 64m --memory-swap 64m --pids-limit 32 --cpus 0.5 --cap-drop ALL --security-opt no-new-privileges --read-only ... node -e fetch(...)` | 容器内 Node 正常启动，`fetch` 失败（EAI_AGAIN）；`--network` 默认 bridge 时可访问 example.com（200） | `--network none` + 资源限制已验证；bridge 无白名单 |
| Docker 拉镜像 | `docker run --rm alpine:latest ...` | `dial tcp ...:443: i/o timeout` | 当前 registry 不可达；需本地镜像/镜像缓存 |
| 网关进程 | `ps`、`/proc/<pid>/environ` | `node server.js` 以 aoi 运行，cgroup `0::/non-systemd`；有 `XDG_RUNTIME_DIR=/run/user/1000`、`DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus` | `systemd-run --user` 在网关进程内也可用 |
| 网关健康 | `GET /api/mirror/health` | `dockerAvailable:false`，`mode:"local-chrome"`；`MIRROR_FORCE_RUNTIME=local-chrome` | Docker 本身可用；网关被强制走本地 Chromium |

### 1.2 能力矩阵

- **现在不需要 root 就能用**：bwrap 文件系统/网络隔离；`systemd-run --user --scope` 内存/CPU/进程数；prlimit；Python/Node/Bash。
- **需要 Docker（不是 root，但要有 daemon/socket）**：容器后端、需要网络白名单时的 egress 代理、部署环境禁用 unprivileged userns 或没有 user systemd 时。注意：能访问 Docker socket 近似 root 等价权限，网关已有 docker 组，脚本沙盒本身绝不能挂载 Docker socket。
- **需要 root（当前不采用）**：直接写 cgroup、裸 `unshare -n`、systemd system scope、veth + nftables 级网络白名单。
- **不可用**：`nsjail`（未安装）。

## 2. 沙盒模型

### 2.1 一句话

每个对话（`tenantId, userId, conversationId`）有 **一个浏览器沙盒 + 一个脚本沙盒**；两者独立审批、独立生命周期、独立资源。脚本沙盒是“会话级策略 + workspace + 审批授权”的记录，不是常驻进程；每次 `script_run` 都启动一个受限制的临时进程（bwrap + systemd scope），运行完即回收。这样比常驻 REPL 更容易做内存/进程/超时硬限制，也避免长驻 shell 的逃逸面。

### 2.2 与浏览器沙盒的对比

| 维度 | 浏览器沙盒（现有） | 脚本沙盒（本设计） |
|---|---|---|
| 键 | `(tenant, user, conversation)`（`SandboxStore`） | `(tenant, user, conversation)`（`ScriptSandboxRegistry`） |
| 实体 | 真实 Chromium session（Docker 或本地 Chrome） | 每次 run 的 bwrap/systemd 进程；无持久进程 |
| 创建 | 任务级审批后创建；空闲 600s 回收 | 首次 `script_sandbox_open` / `script_run` 时懒创建；空闲 600s 回收 |
| 资源限制 | 由浏览器 runtime 决定 | cgroup v2 + rlimit + 超时 + 输出上限 |
| 审批 | 浏览器 sandbox 审批 | **沙盒申请** + **联网申请** 两道独立审批 |
| 网络 | 浏览器出网策略 | 默认 netns 断网；放行需第二次审批 |
| 子代理 | 共享主对话浏览器 | 共享主对话脚本沙盒/workspace，不新建 |

空闲 TTL 与现有 `SANDBOX_IDLE_TTL_SEC = 600` 对齐；`touch()` 在每次 run 时刷新。任务结束/取消时：撤销 pending 审批（沿用 v64 `cancelPendingByTask` 语义）、终止活跃 run、保留已批准沙盒到对话 TTL（若审批是“仅此一次”，run 后即销毁）。

### 2.3 Workspace

脚本沙盒只挂载 **该对话的 workspace**，复用现有：

- `mirror-gateway/agent-core/agent-runner.js` 的 `stableWorkspace(tenantId, userId, conversationId)` / `ensureWorkspaceDir(...)`；路径形如 `.agent-workspaces/<tenant>/<user>/<conversation>/`。
- 主 agent 与子代理、脚本沙盒都看到同一个目录；脚本对文件的修改是真实修改（不是副本）。销毁沙盒不删除 workspace 里的用户文件。
- 原型 `createScriptSandbox({ workspace, workspaceRoot })` 会校验：目录存在、不是符号链接、realpath 严格位于 `workspaceRoot` 内、拒绝 `/`、系统目录、整个 `/home/<user>`。生产接线必须传 `workspaceRoot` 和 `stableWorkspace` 的结果，不能接受模型传入的任意路径。

## 3. 执行接口与审批流

### 3.1 建议的 MCP 工具

| 工具 | 入参 | 行为 / 返回 |
|---|---|---|
| `script_sandbox_open` | `reason?` | 申请/复用当前对话的脚本沙盒。已有 live 沙盒直接返回；没有则发 `kind:'script'` 审批卡并阻塞等待。返回 `sandboxId`、workspace、语言/运行时、限制、`networkGrant:'none'`。子代理调用也只返回父对话的沙盒。 |
| `script_run` | `language: 'python'|'node'|'bash'`、`code`、`timeoutMs?`、`memoryMb?`、`network?`（默认 `false`；`'allowlist'` 白名单免审批；`true` 完整出网需审批）、（内部）`subagentId?` | 在沙盒中运行；代码通过 stdin 传给解释器，不落临时文件。`network:true` 且无本对话授权时，发第二张 `kind:'script.network'` 审批卡并等待；拒绝/超时则不运行。`network:'allowlist'` 不预先审批，白名单内免审批，非白名单公网域名由代理按 host 调用 `authorizeNetwork`（见 §3.2/§5.3）。返回 stdout/stderr（已截断）、exitCode、signal、timedOut、failureKind、network、isolation、durationMs、runId。 |
| `script_sandbox_close` | 无 | 可选；立即销毁当前对话脚本沙盒（不删 workspace 文件）。TTL 回收是兜底。 |
| `script_sandbox_status` | 无 | 可选；返回是否已创建、限制、networkGrant、最近审计摘要。 |

HTTP 侧建议（由 MCP server 调网关，不直接暴露给浏览器）：

- `POST /api/mirror/script-sandbox/open`（请求/复用；没有 pending 时阻塞或返回 pending）
- `POST /api/mirror/script-sandbox/run`
- `POST /api/mirror/script-sandbox/close`
- `GET /api/mirror/script-sandbox/pending?conversationId=...`
- 审批决定复用现有 `POST /api/mirror/sandbox/:requestId/(approve|deny)`，记录加 `kind` 区分；或新增同构的 `script-sandbox/:id/(approve|deny)`。**建议复用决定路由和 WS 事件**，减少第二套 UI 状态机。
- MCP server 的 `toolCallTimeoutMs` 需 ≥ 审批等待（浏览器当前 330000ms）；脚本 run 的超时另算（建议 tool timeout = 审批等待 + run 上限 + 余量）。

工具描述要明确：这是“运行脚本”的工具，不是浏览器工具；普通对话不要为了打招呼调用；`network:true` 会触发额外人工审批；被拒绝时不要换个说法重试。

### 3.2 审批流（沙盒申请 → 联网申请）

```text
Agent / 子代理
   │ script_sandbox_open
   ▼
Gateway: 查 ScriptSandboxRegistry(tenant,user,conversation)
   ├─ 已有 live sandbox ──► 直接返回（touch）
   └─ 没有 ──► 建 pending 记录 kind=script
                 │ WS sandbox.request（审批卡）
                 ▼
              用户：拒绝 / 仅此一次 / 一直允许
                 ├─ 拒绝 ──► 工具返回 SANDBOX_DENIED，不创建
                 ├─ 仅此一次 ──► 创建临时 sandbox；本次 run 后销毁
                 └─ 一直允许 ──► 创建对话 sandbox；保留到 600s 空闲 TTL
   │
   │ script_run(network=false) ──► 直接运行
   │
   │ script_run(network=true)
   ▼
Gateway: 查 sandbox.networkGrant / 对话级 grant / 用户级 action
   ├─ 已授权 ──► 运行（bwrap --share-net）
   └─ 未授权 ──► 建 pending 记录 kind=script.network
                 │ WS sandbox.request（第二张卡）
                 ▼
              用户：拒绝 / 仅此一次 / 一直允许
                 ├─ 拒绝 ──► 工具返回 NETWORK_DENIED，不运行
                 ├─ 仅此一次 ──► 本次运行放行，不记忆
                 └─ 一直允许 ──► 本对话 sandbox.networkGrant='always'（或用户级权限中心 action）
```

**v76 白名单模式（`network:'allowlist'`）**：不预先弹联网审批。沙盒启动时只挂载宿主 egress proxy 的 Unix socket，并在独立 netns 内启动一个 TCP→Unix relay；代理按 `NETWORK_ALLOWLIST` 判定：

- allowlisted → 直接放行，不调用 `authorizeNetwork`；
- 其他公网域名 → 代理调用 `authorizeNetwork({... host, port, scheme, networkMode:'allowlist', scope:'host'})`；`deny` → 403，`once` → 仅本次 run 放行，`always` → 记入本沙盒 `networkHostGrants`（仅该 host，**不会**设置 `networkGrant='always'`，因此不会顺带打开 `network:true` 的完整出网）；
- IP 字面量、localhost、`.local`/`.internal`、私网/保留地址 → 直接拒绝（`denied`），不提供审批入口；
- 端口限制：明文 HTTP 只允许 80，CONNECT 只允许 443（测试可覆盖）。

`network:true` 仍走上面原有的“完整出网”审批流程；`network:'allowlist'` 与 `true` 的授权互不混用。

- 两道审批互相独立：批准了沙盒 ≠ 批准联网；网络授权不能反过来创建沙盒。
- 审批等待有 TTL（沿用 5 分钟级别），超时按拒绝处理；任务结束/取消时 pending 立即撤销（v64 语义），不能复活审批卡。
- 审批记录必须绑定 task/conversation 与归属（`tenantId,userId`），不能让别的用户看到或决定。
- 子代理触发的审批卡要显示 `subagentId`/子代理名称与父对话；决定结果仍写回父对话的沙盒/授权。

### 3.3 决策语义（复用“拒绝 / 仅此一次 / 一直允许”）

| 决策 | 沙盒申请（kind=script） | 联网申请（kind=script.network） |
|---|---|---|
| 拒绝 | 不创建；不运行；返回 `SANDBOX_DENIED` | 本次不运行；返回 `NETWORK_DENIED`；不产生授权 |
| 仅此一次 | 为本次 run 创建临时沙盒，run 结束销毁 | 仅本次 run 放行；不写入 sandbox/用户授权 |
| 一直允许 | 创建并保留本对话沙盒，后续 run 复用，直到空闲 TTL/关闭 | 写入本对话 `networkGrant='always'`；后续本对话 run 不再弹联网卡 |

关于“一直允许”的持久化范围（**需要产品确认**）：

- 浏览器现有 `always` 是用户级 `autoApproveAll`、`site` 是用户级站点授权。脚本执行/联网的风险更高，**建议默认落对话级**（脚本沙盒本来就是会话级资源），不要直接复用浏览器的 `autoApproveAll`，避免“以前给浏览器站点点过一直允许”意外打开脚本执行/联网。
- 用户级永久授权单独在权限中心显式开启：`approval-scopes` 的 `actions` 里增加 `script.sandbox`、`script.network`（值为 `always`/`never`）。这仍沿用现有 approval-scopes 存储与权限中心，只是不混用浏览器的 `autoApproveAll`/`sites`。
- 如果产品坚持与浏览器完全一致（“一直允许”=用户级），接线时把对应 action 写入 `approval-scopes` 即可；原型只维护内存级 `networkGrant`，不持久化。

现有 `SandboxStore.decide` 支持 `once/task/site/always`；脚本卡应只发 `once`/`always`（`site` 对脚本无意义，`task` 可映射为对话级或拒绝）。`deny` 强制不写授权。

### 3.4 审批存储 / 路由 / WS 接线建议

现有实现：`mirror-gateway/sandbox/sandbox-store.js` 的 `SandboxStore`（内存、按 ownerKey、TTL 5 分钟、`cancelPendingByTask`、`onChange` 广播）；`server.js` 在 `/api/mirror/sandbox/*` 路由、`sandbox.request`/`sandbox.ready`/`sandbox.denied` WS 事件、任务结束时清理 pending。脚本沙盒应复用这些语义，二选一：

- **方案 A（推荐）**：给 `SandboxStore` 记录加 `kind: 'browser' | 'script' | 'script.network'` 和 `network` 元数据（默认 `browser`，不改变现有行为），复用同一套路由/WS/审批卡，卡片按 `kind` 分支渲染。改动集中，前端只需在 `sandbox-card.js` 增加脚本卡样式和代码预览。
- **方案 B**：新增 `ScriptSandboxStore`（同构 API）和 `/api/mirror/script-sandbox/*` 路由，复用同一套 WS 事件名和卡片组件。隔离更干净，但多一套路由/事件需要维护。

无论哪种，都需要：
- `taskId`/`conversationId` 归属绑定与 `cancelPendingByTask` 等价清理；
- `sandbox.pending` 拉取兜底（v61）覆盖脚本卡；
- 审批记录里带 `language/codeSha256/codePreview/timeoutMs/memoryMb/network` 等供卡片显示；
- 与浏览器审批相同的 `409` 重复决定、任务结束拒绝创建等竞态保护。

### 3.5 子代理

- **不配独立沙盒**：`ScriptSandboxRegistry` 的 key 不含 `subagentId`；子代理使用父对话的 sandbox、workspace、TTL、networkGrant。子代理调用 `script_sandbox_open` 时返回父沙盒（或直接不允许它 open，只允许 `script_run`），绝不新建第二个。
- **审批归属**：MCP server 从任务上下文取得父 `conversationId`/`taskId`，并把 `subagentId`/depth 作为审计/展示字段；网关不能信任模型自己填的 `conversationId`。
- **联网授权**：子代理不能获得独立联网授权；父对话没有网络授权时，子代理的 `network:true` 同样触发父对话的联网审批卡。
- **只能一层**：主 agent 可以派子代理；子代理不能再派。必须在 **agent preset / 工具白名单 / 网关 agent-runner** 层执行：子代理的 preset 不包含子代理工具；网关拒绝 `depth >= 1` 的再次派生请求；MCP script server 透传 `subagentDepth`。**不能只靠提示词**。当前仓库的 `agent-core` 没有 subagent 相关代码（`grep subagent` 无结果），DSH 0.3.0-rc.4 如何派生/限制子代理需要在接线前确认；如果 DSH 内置 subagent 工具不受网关控制，就需要用 DSH 的 preset/tool allowlist 或改为网关提供的 `subagent_spawn` 工具。
- **子代理 workspace**：脚本沙盒始终挂载父对话 workspace；如果子代理自身 cwd 不同，脚本工具仍以父 workspace 为准（或要求 agent-runner 给子代理同样的 `--add-dir`/cwd）。

## 4. 资源限制方案

| 维度 | 机制 | 默认 / 上限 | 本机验证 | 降级 / 备注 |
|---|---|---|---|---|
| 内存 | systemd user scope `MemoryMax` + `MemorySwapMax=0` | 256MB / 上限 2048MB | 64MB 下 Python 分配 200MB 被 OOM 杀；原型 `failureKind='memory'`（137/143/SIGTERM 启发式） | 无 systemd 时：Python/Bash 用 `prlimit --as`；Node 用 `--max-old-space-size`（近似，不保证总内存）；Docker 用 `--memory/--memory-swap` |
| CPU | systemd `CPUQuota` + `prlimit --cpu` 硬上限 | 100%（1 核）/ 上限 400% | `ulimit -t`、`prlimit --cpu` 忙循环被杀 | 无 systemd 时 `RLIMIT_CPU` 仍有效（按 CPU 秒，不是墙钟） |
| 进程数 | systemd `TasksMax` | 64 / 上限 512 | systemd 属性已接受；未单独做 fork bomb 压测 | 无 systemd 时无可靠每沙盒进程上限；**不用 `ulimit -u`**（按 UID 波及网关）；Docker `--pids-limit` |
| 文件大小 | `prlimit --fsize` | 16MB/文件 / 上限 1024MB | `ulimit -f` 验证 SIGXFSZ + 截断 | 无 prlimit 时用 Bash `ulimit -f`；注意 ulimit -f 单位随 shell 不同，原型用 prlimit 精确字节 |
| 文件描述符/核心 | `prlimit --nofile=256 --core=0` | 256 FDs，无 core | 已验证 | systemd `-p LimitNOFILE` 在本机不识别，不要用 |
| 墙钟超时 | Node 定时器 + 杀进程组 + `systemctl --user stop` + `--die-with-parent` | 10s 默认 / 120s 上限 | 200ms 超时脚本被 SIGKILL，延迟文件未产生 | 进程组 kill 是主手段；`--collect` 清 scope |
| 输出 | 每流字节上限，超限即杀 | 64KB/流（可降到 256B 测试） | 10KB 输出被截到 512B 并杀进程 | 结果里带 `stdoutBytes`/`truncated`；审计记录真实字节数 |
| 代码大小 | 运行前校验 | 256KB / 上限 1MB | — | 代码走 stdin，不拼命令行 |
| 工作区总磁盘 | 暂无配额 | — | — | 建议：周期扫描 workspace 大小、超限终止；或 Docker volume quota；TTL 清理；不能只靠单文件 FSIZE |
| cgroup | `systemd-run --user --scope` | — | 可用；直接写 `/sys/fs/cgroup` 被拒 | 容器内没有 user systemd 时改用 Docker 后端 |

上传/解压限制（v76，见 §6.2）：一次 zip 解压默认 archive 64MB、2000 条目、单条目 64MB、解压后 256MB；解压后的文件落在 workspace，脚本运行时仍受单文件 `prlimit --fsize` 限制。**这些是一次上传的上限，不是 workspace 总量配额**；workspace 总量仍无配额。

要点：

- **为什么不用 `ulimit -u`**：`RLIMIT_NPROC` 按真实 UID 计数；在共享 aoi 用户下限制到 64 会让网关自己的 fork/线程一起失败。每沙盒进程数用 cgroup `TasksMax`（或 Docker `--pids-limit`）。
- **为什么 Node 不用 `RLIMIT_AS`**：V8 启动就要保留大块虚拟地址空间，256MB 的 `ulimit -v` 直接 Fatal OOM。Node 的内存限制必须靠 cgroup（或 Docker `--memory`）；无 cgroup 时只能用 `--max-old-space-size` 近似。
- **失败关闭**：没有 bwrap（且未显式 `allowUnsafeNoIsolation`）→ 拒绝运行 `NO_FILESYSTEM_ISOLATION`；默认禁网但没有可用 netns → 拒绝 `NO_NETWORK_ISOLATION`。原型测试覆盖了这两条。
- **原型未做**：活跃 run 的登记与 `destroy()`/任务取消时的统一 kill（目前只靠 run 自己的超时/输出上限和 bwrap `--die-with-parent`）；工作区总大小监控；CPU 配额的公平性测试。接线时应补上 `activeRuns` 表并在 task cancel/TTL sweep 时杀进程组。

## 5. 网络隔离

### 5.1 默认：断网

- bwrap 后端：`--unshare-all`（包含 netns），沙盒内只有独立 loopback；访问外部/宿主机 loopback 都不通。原型验证：默认 `curl` 到宿主机 `127.0.0.1:<local test port>` exit 7（Could not connect）；外部 `curl` 也失败（之前手动探测 `1.1.1.1` 为 Network unreachable）。
- 无 bwrap 时：`unshare -rn`（userns + netns）；若连它也不可用，默认禁网请求直接失败，不降级到宿主机网络。
- 注意：裸 `unshare -n` 非 root 失败；必须用 `-rn` 或 bwrap。

### 5.2 完整出网（`network:true`）：需要第二次审批

- 批准后 bwrap 用 `--unshare-all --share-net`：文件系统仍隔离，网络使用宿主 netns。原型验证：`curl` 宿主机本地测试端口返回 200；`https://example.com` 之前手动探测返回 200。
- **重要风险**：`--share-net` 是完整出网，不只是公网：脚本可访问宿主机 `127.0.0.1`（包括网关 8790、可能的本机服务）、WSL 的 Windows 侧地址、云元数据 `169.254.169.254` 等。`network:true` 仍必须单独审批，第一版把“完整联网审批”当成高敏权限，卡片文案和权限中心要明确告知；需要“只访问白名单”时用 `network:'allowlist'`（§5.3），不要用 `true`。
- Docker `--network none` 的验证命令与结果见 §1.1；当前本机 registry 拉镜像失败，使用本地镜像即可。
- 子代理不获得独立联网授权；父对话的 `networkGrant` 决定。`network:true` 的“一直允许”仍写 `sandbox.networkGrant='always'`，只影响完整出网，不会被白名单 host 授权设置。

### 5.3 白名单模式（`network:'allowlist'`，v76 原型已实现）

**语义**

- 默认 `runScript({network})` 是 `false`（断网），保持 v74 的默认和最小权限。调用方要联网时显式传 `'allowlist'`（白名单免审批）或 `true`（完整出网，需审批）。
- `allowNetwork:false` 是管理员硬开关：任何非 `false` 的网络模式都返回 `NETWORK_DISABLED`。
- allowlist 模式不需要预先审批。白名单内域名直接放行；非白名单的公网域名由代理按 host 调用 `authorizeNetwork`；IP 字面量、localhost、`.local`/`.internal`、私网/保留地址直接拒绝，不给审批入口。
- 允许端口：明文 HTTP 80、HTTPS CONNECT 443（测试可覆盖）。不支持任意端口、SOCKS、SSH、git:// 等；需要时显式审批完整出网或后续扩展。
- 审计 `network` 字段：`{requested, mode:'allowlist', granted:true, scope:'allowlist', requests:[{host,port,scheme,classification,allowed,decidedBy,decision?}]}`；`requests` 最多保留 200 条/run。

**强制架构（无 root）**

1. 宿主进程为每次 allowlist run 创建 `createEgressProxy()`：Unix socket + HTTP/CONNECT 代理，按 `NETWORK_ALLOWLIST` 判定；解析域名在宿主侧完成，解析结果若是私网/保留地址（含 IPv4-mapped/6to4/NAT64 嵌入私网）直接拒绝（防 DNS rebinding）。
2. bwrap 仍用 `--unshare-all`（独立 netns，只有 loopback），把代理 socket 所在目录只读绑定到 `/run/egress`；沙盒内启动一个 Node relay，把 `127.0.0.1:18888` 的 TCP 转发到 `/run/egress/p.sock`；通过 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY`（大小写）把常用工具指向 relay，`NO_PROXY=127.0.0.1,localhost`。
3. 因为沙盒没有宿主路由，脚本**不能**绕过 relay 直连外网或宿主 loopback；即使脚本忽略 `HTTP_PROXY` 直接连 IP，也会失败。脚本可以访问 `/run/egress/p.sock`，但代理仍按同一白名单/审批判定；脚本杀掉 relay 只会断网。bwrap 的 cgroup namespace 隔离会让沙盒内 `/proc/self/cgroup` 显示 `/`（不影响安全，性能测量需在宿主侧读 scope）。
4. relay 就绪探测（`/dev/tcp` 轮询）最多约 2s；正常 ~20–50ms。若 relay 启动失败，run 仍会启动但网络请求失败；审计里不会出现放行记录。

**白名单（`NETWORK_ALLOWLIST`，按类别；`reason`/`risk` 也在模块里）**

| 类别 | 域名（支持 `*.` 子域通配） | 理由 | 风险/注意 |
|---|---|---|---|
| GitHub | `github.com`、`api.github.com`、`codeload.github.com`、`raw.githubusercontent.com`、`objects.githubusercontent.com`、`gist.githubusercontent.com`、`*.githubusercontent.com` | clone/release/raw/archive/API | 用户可控仓库与 release 资产；下载内容一律视为不可信 |
| PyPI | `pypi.org`、`files.pythonhosted.org` | 索引 + wheel/sdist 下载 | 用户发布包；安装/构建代码在沙盒内执行 |
| npm/JS | `registry.npmjs.org`、`registry.yarnpkg.com`、`cdn.jsdelivr.net`、`unpkg.com` | 注册表 + 常见 CDN | 用户发布包；CDN 可提供任意 npm/GitHub 公开文件（只读公网，不能访问内网） |
| Hugging Face | `huggingface.co`、`*.huggingface.co`、`hf.co`、`*.hf.co` | Hub API、LFS/CDN、Xet 存储 | 用户上传模型/数据集；大文件消耗磁盘/时间 |
| Debian/Ubuntu | `deb.debian.org`、`security.debian.org`、`archive.ubuntu.com`、`security.ubuntu.com`、`ports.ubuntu.com` | apt 官方镜像/安全更新 | 公开包镜像；apt 安装脚本仍在沙盒内 |
| Go | `proxy.golang.org`、`sum.golang.org` | 模块代理 + 校验和库 | 用户发布模块 |
| Rust | `crates.io`、`static.crates.io`、`index.crates.io`、`static.rust-lang.org`、`sh.rustup.rs` | crates 注册表/文件/索引、rustup 工具链/安装脚本 | 用户发布 crate；`sh.rustup.rs` 是安装脚本，执行前应审查 |
| Maven | `repo.maven.apache.org`、`repo1.maven.org` | Maven Central | 用户发布 artifact |
| Ruby | `rubygems.org` | RubyGems | 用户发布 gem |

**刻意不加入（需审批或后续显式扩展）**：`github.io`、`hf.space`、`pages.dev`、`vercel.app`、`netlify.app` 等用户托管；第三方镜像（清华/阿里云/npmmirror 等）；`conda.anaconda.org`/`repo.anaconda.com`（第三方频道面大）；Docker registry（沙盒本身不挂 Docker socket）；LLM/API 端点（可能携带凭据/数据外发）；`objects.githubusercontent.com` 之外的任意云存储。需要时在 `NETWORK_ALLOWLIST` 加条目并重新评估风险，或走 `network:true` 审批。

**已知限制 / 仍需加固**

- 白名单是静态代码列表，没有按用户/租户配置、没有有效期/撤销 UI；接线时应把它做成可审计配置，并保留“需要审批”的兜底。
- 代理只在 allowlist 模式启用；`network:true` 仍是 `--share-net` 完整出网（含宿主 loopback）。不要在 UI 上把两者混为一谈。
- 代理是应用层 HTTP/CONNECT 代理，只限制 host/port；不能防止通过允许域名下载恶意内容，也不检查 TLS 内容。HTTPS 只能看到 CONNECT 的 host:port。
- DNS 解析在宿主侧做，默认拒绝任何私网/保留地址；白名单域名的 DNS 被攻陷/劫持时，仍可能把公网域名解析到公网恶意地址（这是“允许该域名”的固有风险）。
- 代理/relay 的代码路径没有 root；bwrap 的 netns 隔离是强制基础。若部署环境没有 bwrap/unprivileged userns，`network:'allowlist'` 直接失败（`ALLOWLIST_REQUIRES_BWRAP`），不会降级到宿主网络。
- 子代理与父对话共享白名单授权；`networkHostGrants` 只在沙盒内存中，不持久化；`destroy()` 清空。生产接线应把 host 授权写审批记录/权限中心，并带 subagent 归属。

**生产第二阶段的替代/加固方案**（Docker/root 后端未实现；应用层代理 v76 已实现，仍建议保留更强的网络层方案）：

1. **Docker 后端**：`--network none` + 一个只允许白名单域名的 HTTP/HTTPS 代理 sidecar/服务；沙盒只能到代理（或通过 Unix socket 挂载代理）；容器默认路由不可达。Docker `--network none` 已验证断网；bridge 已验证可出网但无白名单。
2. **root 后端**：veth 对 + nftables/iptables 只放行代理/白名单，阻断 loopback/私网/元数据；需要 root 或 CAP_NET_ADMIN。
3. **无 root 的应用层代理**：v76 原型已经做到“netns 内只留 Unix socket 代理 + 沙盒内 relay”；它比单纯 `HTTP_PROXY` 环境变量更强（脚本无法直接路由到外网），但仍是应用层代理，不能做 TLS 内容检查/域名级 DPI；需要更强隔离时走 Docker/root。

## 6. 文件系统边界

### 6.1 bwrap 挂载方案（原型实现）

```text
--unshare-all [--unshare-user --disable-userns] [--share-net 若联网已批准]
--die-with-parent --new-session --cap-drop ALL --clearenv
--ro-bind / /                 # 先只读整个根
--tmpfs /home                 # 其他用户/主目录全部隐藏
--tmpfs /root /mnt /media /var /run /boot /srv /sys /tmp
--tmpfs /etc                  # /etc 重建
--ro-bind /etc/{passwd,group,nsswitch.conf,hosts,resolv.conf,...}
--ro-bind /etc/ssl /etc/ca-certificates /etc/alternatives /etc/ld.so.* ...
--ro-bind <node/python 运行时前缀>  # 仅当运行时位于 /home、/root 等隐藏根下
--proc /proc                  # 新 PID 命名空间
--dev /dev                    # 最小 /dev（无宿主块设备）
--bind <workspace> <workspace>  # 唯一可写目录
--chdir <workspace>
--setenv PATH/HOME/TMPDIR/LANG/PYTHONUNBUFFERED/...  # 静态白名单 env
-- <python3|node|bash> -
```

- 脚本只能看到：只读 `/usr`、`/opt`（Node 运行时）、精选 `/etc`、只读运行时前缀、新的 `/proc`、最小 `/dev`、tmpfs `/tmp`、tmpfs `/sys`、以及自己的 workspace。`/home` 下除 workspace 路径链外不可见；`/var`（含 `/var/run/docker.sock`）、`/run`（systemd/DBus socket）、`/mnt`（Windows 盘）、`/media`、`/boot`、`/srv` 全部隐藏。
- `/etc` 是 tmpfs + 白名单只读绑定：`/etc/shadow`、`/etc/sudoers`、`/etc/apt/auth.conf` 等不存在；脚本对 `/etc` 的写入只落在沙盒临时 tmpfs，不影响宿主机。已验证 `/etc/shadow` 不存在、`/etc/passwd` 可读。
- `--clearenv` + 静态 env：网关的 API key、token、数据库 URL 等不进入脚本；已验证父进程 `V74_SANDBOX_SECRET` 在脚本中为 `MISSING`。
- 用户命名空间 + `--cap-drop ALL`：脚本在 userns 内是 uid 1000（映射宿主 aoi），没有 host capabilities；不能修改宿主内核/系统配置。已验证：
  - `echo 0 > /proc/sys/kernel/randomize_va_space` → Permission denied（宿主 sysctl 不可写）；
  - 写 `/usr/local/bin/...` → Read-only file system；
  - `/sys` 是空 tmpfs；`/run/systemd`、`/var/run/docker.sock` 不存在；
  - 写 `/etc/hostname` 只写入沙盒 tmpfs（exit 0），不落到宿主。
- 原型未额外加 seccomp（bwrap 自身有 userns/cap-drop/ro 系统目录；Docker 后端再加默认 seccomp + `no-new-privileges`）。bwrap 的 `--new-session` 防 TIOCSTI，`--die-with-parent` 防父进程退出后残留。
- workspace 校验：`realpath` 后必须严格位于 `workspaceRoot`；拒绝符号链接、`/`、系统目录、整个 `/home/<user>`；审计文件必须在 workspace 外（防止脚本改审计）。原型测试覆盖。
- 已知边界/限制：
  - `/usr`、`/opt` 只读暴露（系统二进制，无用户数据；Node 在 `/opt/node24`）；
  - `/proc/sys` 虽在沙盒内可读，但写入被权限拒绝；某些 namespaced sysctl 可能只影响沙盒 netns/uts，不影响宿主；
  - workspace 内的符号链接指向 `/home`/`/etc` 时，目标按沙盒视图解析（`/home` 被隐藏；`/etc/shadow` 不存在）；不会通过 workspace 符号链接读到宿主敏感文件；
  - 工作区总磁盘没有配额（见 §4）；workspace 是主 agent 与子代理共享的真实目录，脚本可以修改/删除用户文件，这是产品语义而非逃逸；
  - 原型未做 seccomp 白名单、未限制网络/文件系统之外的系统调用。

### 6.2 上传与解压（v76）

- `saveUploadFile({ workspace, filename, data, overwrite?, maxBytes? })`：保存单个上传文件（`.py`、`.json`、`.csv` 等任意类型；**不做内容审查**）。只允许 workspace 内单层 basename；拒绝 `/`、`\\`、NUL、`.`/`..`；大小默认 32MB；默认不覆盖；目标是符号链接时拒绝；写入用 `O_NOFOLLOW`，文件 0600。
- `extractUploadArchive(archive, { workspace, directory?, overwrite?, limits? })`：解压 zip；`archive` 可为 Buffer/Uint8Array/zip 文件路径；`directory` 是 workspace 内相对子目录（不能 `..`/绝对）。**不做内容审查**。
- 默认限制（`DEFAULT_UPLOAD_LIMITS`，可逐次下调/上调但受内部 clamp）：archive 64MB、entries 2000、单条目 64MB、解压后总大小 256MB、路径长度 1024、单文件 32MB。
- 安全规则：
  - 拒绝绝对路径、盘符、反斜杠、NUL、`..` 段；拒绝重复条目；拒绝目录条目带非零声明大小。
  - 拒绝符号链接条目、FIFO/设备/其他特殊文件；目标路径上已有符号链接（目录或文件）一律拒绝；目标已存在默认拒绝（`overwrite:true` 才覆盖）。
  - 只支持 stored(0)/deflate(8)；拒绝加密、ZIP64、分卷、未知压缩方法。
  - 解压前先校验全部条目（名称、路径、声明大小、目标冲突）；解压时用 `zlib.inflateRawSync({maxOutputLength})` 限制**实际**输出，声明大小与实际不符/超过上限即拒绝（防 zip bomb）；CRC 校验；失败时回滚本次新建的文件和目录。
  - 任何错误抛 `code`：`ARCHIVE_ZIP_SLIP`、`ARCHIVE_SYMLINK`、`ARCHIVE_TOO_MANY_ENTRIES`、`ARCHIVE_ENTRY_TOO_LARGE`、`ARCHIVE_TOTAL_TOO_LARGE`、`ARCHIVE_TOO_LARGE`、`ARCHIVE_TARGET_EXISTS`、`ARCHIVE_CRC_MISMATCH`、`ARCHIVE_INVALID_PATH`、`ARCHIVE_UNSUPPORTED`、`ARCHIVE_DUPLICATE_ENTRY`、`ARCHIVE_INVALID` 等。
- 与沙盒的关系：上传落在 workspace（主 agent/子代理/脚本共享的真实目录）；脚本运行时仍受单文件 `prlimit --fsize`、cgroup 内存/CPU/进程、超时、输出上限约束；**workspace 总量仍无配额**，256MB 只是一次 zip 解压的上限，不是整个 workspace 的配额。建议接线时加 workspace 周期扫描/总配额。
- 已知边界：zip 解压的 TOCTOU 只能做到 `lstat` 预检 + `O_NOFOLLOW` 打开；没有 openat/目录 fd 级防并发替换；多用户同时写同一 workspace 的并发冲突未处理（按会话 workspace 通常单写者）。ZIP64/加密不支持是保守取舍。

## 7. 审计日志

原型每次 `script_run` 写一条 `script.run` 审计（内存数组 + 可选 JSONL 文件 + `onAudit` 回调），JSONL 文件放在 workspace 之外（`auditFile` 若在 workspace 内会抛 `AUDIT_FILE_IN_WORKSPACE`），建议 0600、按大小/日期轮转。字段：

```json
{
  "at": "2026-12-19T13:57:04.766Z",
  "event": "script.run",
  "sandboxId": "ss_...",
  "tenantId": "v74",
  "userId": "sandbox-test",
  "conversationId": "conv-1",
  "subagentId": null,
  "runId": "ssrun_...",
  "language": "python",
  "workspace": "/.../ws",
  "network": { "requested": true, "mode": "full", "granted": false, "scope": "deny", "requests": [] },
  "codeSha256": "...",
  "codeBytes": 123,
  "codePreview": "print(6*7)",
  "timeoutMs": 10000,
  "memoryMb": 256,
  "cpuQuotaPercent": 100,
  "tasksMax": 64,
  "maxFileSizeMb": 16,
  "maxOutputBytes": 65536,
  "ok": false,
  "error": "NETWORK_DENIED",
  "failureKind": null,
  "durationMs": 3,
  "stdoutBytes": 0,
  "stderrBytes": 0,
  "stdoutTruncated": false,
  "stderrTruncated": false,
  "isolation": { "filesystem": "bwrap", "network": "namespace-isolated", "systemdScope": true, "memory": "cgroup-v2", "processes": "cgroup-v2-tasksmax" }
}
```

- “谁/何时/什么”：tenant/user/conversation/task/子代理、时间、语言、代码哈希、预览、网络请求与授权、限制参数、退出码/信号、耗时、输出字节与截断、隔离后端。
- 被拒绝的联网申请、被隔离策略拦下的运行也记审计（`ok:false` + `error`），便于排查“为什么没跑”。
- 审批本身（谁在何时批准/拒绝、scope）应由网关的审批记录/审计另记；原型不实现审批存储，只记录 run 时看到的 `network.scope`。
- v76 白名单模式：`network.mode='allowlist'`、`granted=true`、`scope='allowlist'`，`network.requests` 记录每个代理判定（host/port/scheme/classification/allowed/decidedBy/decision），最多 200 条/run；白名单放行、审批通过、审批拒绝、端口/私网拒绝都会出现。完整出网 `network:true` 的 `mode='full'`，不经过代理，`requests` 为空。
- 上传/解压本身目前没有 `script.run` 审计事件；接线时应单独写 `upload.*` 审计（文件名/大小/哈希/结果/错误码），不要记录文件内容（产品明确不做内容审查，但审计仍需可追溯）。
- 输出上限：审计只记元数据 + 代码预览（默认 200 字符，可配 0–1000），不记完整 stdout/stderr（可能含敏感数据）；返回给 agent 的输出也按 64KB/流截断。完整代码不落审计，只有 SHA-256 + 预览；如需“跑了什么”的更强取证，可配置更长预览或单独保存代码，但要评估隐私。
- 活跃 run 的开始/结束、task cancel 强杀、审批超时等事件建议同样写 JSONL（原型未做，接线时补）。

## 8. 原型模块

文件：`mirror-gateway/script-sandbox.js`（零第三方依赖；**未被 server.js import**）。

导出：

- `detectCapabilities({ refresh?, docker?, timeoutMs? })`：探测 bwrap/unshare/systemd-run/prlimit/cgroup/runtimes/nsjail/Docker（`docker:true` 才跑 `docker info`），缓存；返回可用性与版本/错误。
- `createScriptSandbox(options)`：同步创建会话沙盒元数据（不启动进程）。`workspace` 必填；`workspaceRoot` 校验；`limits`、`authorizeNetwork`、`allowNetwork`、`allowUnsafeNoIsolation`、`auditFile`、`onAudit`、`capabilities`（测试覆盖）、`idleTtlMs` 等。返回对象带 `runScript(request)`、`touch()`、`isExpired()`、`destroy()`、`describe()`、`audit`，以及内存级 `networkHostGrants`（allowlist 模式按 host 的 always 授权，与完整出网的 `networkGrant` 分开）。
- `runScript(sandbox, request)`：也可用 `sandbox.runScript(request)`。`request = { code, language, timeoutMs?, memoryMb?, cpuQuotaPercent?, tasksMax?, maxFileSizeMb?, maxOutputBytes?, network?, subagentId? }`；`network` 为 `false`（默认，断网）/`'allowlist'`（白名单免审批，其他公网 host 走 `authorizeNetwork`）/`true`（完整出网，需审批）；`command` 可作为 `code` 别名。返回 `{ ok, error, message, exitCode, signal, timedOut, outputLimitExceeded, failureKind, memoryLimitLikely, stdout, stderr, stdoutBytes, stderrBytes, stdoutTruncated, stderrTruncated, durationMs, network, isolation, unit, limits, runId }`；`network` 含 `mode`、`scope`、`requests`。
- `ScriptSandboxRegistry`：`get(ctx)` / `getOrCreate(ctx, overrides)` / `sweep(now)` / `destroy(ctx)` / `destroyAll()` / `list()` / `size`；key = tenant+user+conversation，`subagentId` 不入 key；懒创建；TTL 默认 600s。
- 常量：`DEFAULT_LIMITS`、`DEFAULT_IDLE_TTL_MS`、`DEFAULT_NETWORK_MODE`、`DEFAULT_UPLOAD_LIMITS`、`SCRIPT_LANGUAGES`、`NETWORK_ALLOWLIST`。
- 白名单：`classifyNetworkRequest(host, { allowlist? })` → `{ host, classification:'allowlisted'|'approval-required'|'denied', requiresApproval, allowedWithoutApproval, matchedRule, reason, risk }`；`isNetworkAllowed(host)` → boolean；`isPrivateAddress(address)` → boolean（IPv4/IPv6 私网/保留/IPv4-mapped/6to4/NAT64）。
- `createEgressProxy(options)`：宿主 egress 代理（HTTP/CONNECT，Unix socket 或 loopback TCP）；`allowlist`、`classifyHost`/`resolveHost`（测试覆盖）、`authorize`、`onDecision`、`allowedPorts`、`timeoutMs`、`listen`；返回 `{ server, socketPath, port, url, allowedPorts, stats, decisions, close() }`。
- 上传：`extractUploadArchive(archive, { workspace, workspaceRoot?, directory?, overwrite?, limits? })` → `{ archiveBytes, entries, files, directories, totalBytes, directory }`；`saveUploadFile({ workspace, workspaceRoot?, filename, data, overwrite?, maxBytes?, limits? })` → `{ path, relativePath, bytes }`。**两者都不做内容审查**，只做路径/符号链接/大小/数量/zip 结构校验。

执行方式：

- 解释器从 stdin 读代码（`python3 -` / `node -` / `bash -s`），不往 workspace 写临时脚本；结果通过管道捕获。
- bwrap + systemd-run + prlimit；无 bwrap 时默认 fail closed；`allowUnsafeNoIsolation` 是显式的危险降级（不应在产品开启）。
- allowlist 模式：每次 run 创建宿主 `createEgressProxy()`（Unix socket）+ 沙盒内 Node relay；bwrap 仍是 `--unshare-all`（独立 netns），只把 socket 目录只读绑定到 `/run/egress`；`HTTP_PROXY/HTTPS_PROXY/ALL_PROXY` 指向 relay。代理解析域名并拒绝私网地址，按白名单/`authorizeNetwork` 判定；run 结束关闭代理并删除 socket/relay 目录。
- 输出超限立即杀进程组；超时立即杀并 `systemctl --user stop` scope；内存 OOM 通过 cgroup 杀，结果按 137/143/SIGTERM 启发式标 `failureKind='memory'`。
- 上传：`saveUploadFile` 写单文件；`extractUploadArchive` 解析 zip 中央目录/本地头、校验路径与大小、用 `inflateRawSync({maxOutputLength})` 限制实际解压输出、CRC 校验；默认不覆盖、失败回滚。
- 已知原型限制：无审批存储/路由；无活跃 run 的 `destroy` 强杀；无总磁盘配额；白名单是静态列表、无 UI/租户配置；无 Docker 后端；无 seccomp；systemd-run 不可用时 Node 内存只能近似；ZIP64/加密 zip 不支持；上传无内容审查、无恶意软件扫描；`network:true` 仍是完整出网（含宿主 loopback/元数据），必须单独审批。

验证：

- `.lead-chrome-test/v74-sandbox-test.mjs`：**17/17 通过**（v74 回归）。覆盖能力探测、Python/Node/Bash、文件系统边界、64MB OOM、超时、默认断网、`network:true` 审批/once/always、输出截断、fail closed、workspace/审计校验、registry/子代理/TTL/destroy。
- `.lead-chrome-test/v76-sandbox-net-test.mjs`：**35/35 通过**（v76 新增）。覆盖：
  - 白名单判定：常见开发域名 allowlisted、通配子域/大小写/URL 归一化、相似域名 approval-required、IP/localhost/内网/旧式 IPv4 形式 denied、白名单元数据带理由/风险且不含用户托管通配；
  - 代理拦截：默认白名单对非白名单 host 返回 403、allowlisted HTTP/CONNECT 到本地目标、非白名单 host 调用 `authorize` 且按 run 缓存、拒绝审批/端口限制 403、DNS 解析到私网地址 502；
  - zip 安全：正常解压（含 deflate/目录/无内容审查）、zip-slip/绝对路径/盘符/反斜杠、符号链接/特殊文件、条目数/条目大小/总大小/archive 大小上限、谎报大小的 zip bomb、CRC/大小不符、重复条目、覆盖保护与失败回滚、已有符号链接目录/文件、相对子目录；单文件上传（无内容审查、文件名/大小/符号链接保护）；
  - 沙盒 allowlist：默认断网仍隔离、allowlist 不预先审批、GitHub raw 免审批（实测 HTTP 200，3 次）、非白名单 host 调用 `authorizeNetwork` 并拒绝、直连 IP 无法绕过代理、per-host `once`/`always`（`always` 只记 host，不设置 `networkGrant`）、`allowNetwork:false`/`network:true` 审批语义、审计 JSONL 记录 `network.mode/requests`；
  - 性能：bwrap/unshare/systemd/docker 启动、Python/Node/Bash run、allowlist 开销、64MB OOM、超时、输出截断、并发 2 沙盒内存/CPU/墙钟（宽松阈值，数字见 `SANDBOX-PERF.md`）。

运行：`node .lead-chrome-test/v74-sandbox-test.mjs`、`node .lead-chrome-test/v76-sandbox-net-test.mjs`；产品回归：`node tests/run-all.mjs`（21/21）。

## 9. 下一步接线点

### 9.1 `mirror-gateway/server.js` / 审批与路由

1. 引入 `script-sandbox.js`，建一个进程级 `ScriptSandboxRegistry`（`workspaceFor: (ctx) => ensureWorkspaceDir(ctx.tenantId, ctx.userId, ctx.conversationId)`，`auditFile` 指向 `.data/script-audit.jsonl` 之类、workspace 外；`authorizeNetwork` 回调走审批）。
2. 审批记录加 `kind`（或新增同构 store）；`create` 时带 `taskId`、`language/codeSha256/codePreview/timeoutMs/memoryMb/network`；复用 `sandbox.request`/`sandbox.ready`/`sandbox.denied` WS 广播与 `handleSandboxDecide` 的并发保护（409、任务结束拒绝、pending 清理）。
3. 新增脚本路由：open/run/close/pending；run 路由负责：校验任务与归属 → 取/建 registry 沙盒 → 若 `network` 且无授权，建 pending 并等待决定 → 调 `sandbox.runScript` → 返回结果。**绝不让模型传 `workspace`/`sandboxId`/`conversationId` 直接决定身份**；从任务上下文取。
   - 网络参数映射：工具/路由层默认可以保持 `false`，需要联网时显式 `'allowlist'` 或 `true`。`'allowlist'` 不需要预先审批；`true` 仍按 v74 的“完整出网”审批。若要在工具层默认 `'allowlist'`，需产品明确并接受每个默认 run 的 ~66ms 代理开销（见 `SANDBOX-PERF.md`）。
   - 非白名单 host 的审批：`authorizeNetwork` 会收到 `{ host, port, scheme, networkMode:'allowlist', scope:'host' }`；审批卡应显示 host/port/scheme 和“仅此 host”语义。`always` 只写 `networkHostGrants`（建议持久化到审批记录/权限中心，action 如 `script.network` + host 元数据），**不要**写 `networkGrant='always'`；后者只属于 `network:true` 的完整出网。`deny` 时不要重试或换 host 绕过。
   - 可在调 `runScript` 前用 `classifyNetworkRequest(host)` 做预检/展示；但脚本可能运行时才访问新 host，最终以代理判定为准。
4. 任务结束/取消（`releaseTaskResources`/`cancelPendingForTask`）：撤销脚本 pending；杀活跃 run；记录审计；按审批 scope 决定保留/销毁沙盒。
5. 现有 reaper（`SANDBOX_IDLE_TTL_SEC` 600）加脚本 registry 的 `sweep()`；`DELETE` 类接口可关闭脚本沙盒（不删 workspace 文件）。
6. 审批 scope 持久化：`approval-scopes.js` 的 `actions` 增加 `script.sandbox`、`script.network`；**不要复用浏览器 `autoApproveAll`/`sites`**（除非产品明确要求一致）。`approval-scopes` 的 `setSite`/`matches` 保持浏览器语义。白名单 host 的“一直允许”建议单独记录（带 host 列表/过期时间），不要与 `script.network` 的完整出网 `always` 混用。
7. 审计：run 结果/拒绝/审批决定写 JSONL（0600，轮转）；记录 subagentId/taskId；不要记录完整 env/密钥。白名单模式记录 `network.requests`；上传/解压单独写 `upload.*` 审计（文件名/大小/哈希/结果/错误码），不记录文件内容。
8. 健康接口：可加 `scriptSandbox: { bwrap, systemdRun, prlimit, docker }` 只读状态；注意现有 `dockerAvailable:false` 是 `MIRROR_FORCE_RUNTIME=local-chrome` 导致，不要误判成“脚本沙盒不能用 Docker”。可加 `allowlistHostCount`/`allowlistVersion` 便于运维确认。
9. 上传路由：`POST /api/mirror/script-sandbox/upload`（或复用现有 uploads 入口）→ 校验任务/会话归属 → 读取上传体（限制在 `DEFAULT_UPLOAD_LIMITS.maxArchiveBytes` 内）→ 若是 zip 调 `extractUploadArchive()`，否则 `saveUploadFile()` → 返回文件列表/错误码。**不要做内容审查**（产品要求），但必须保留路径/大小/数量/符号链接保护；错误码直接映射成 4xx（如 `ARCHIVE_ZIP_SLIP`/`ARCHIVE_TOO_LARGE`/`ARCHIVE_TARGET_EXISTS`），不要吞掉。上传文件落在该会话 workspace；建议加 workspace 总量配额/周期扫描（当前没有）。
10. 并发/资源：当前原型没有全局并发信号量；接线时加 `maxConcurrentRuns`（本机建议 2–4）和排队/拒绝；补 `activeRuns` 表，task cancel/destroy/sweep 时杀进程组 + `systemctl --user stop`。性能/内存/CPU 建议见 `SANDBOX-PERF.md`。

### 9.2 MCP / agent-runner

1. 新建 `dsh-standalone/mcp-script/server.js`（或把工具加到现有 `mcp-browser/server.js`；建议独立 server，避免浏览器与脚本工具混淆）。工具：`script_sandbox_open`、`script_run`、`script_sandbox_close`（可选 `script_sandbox_status`、`script_upload_file`/`script_extract_zip` 或复用 HTTP 上传）。工具描述要明确：`network:'allowlist'` 访问白名单（如 GitHub/PyPI/npm）不需要审批，其他公网 host 会触发审批；`network:true` 是完整出网、需单独审批；默认不联网。上传工具说明“不审查内容，但会拒绝 zip-slip/符号链接/超限”。
6. 上传：MCP 侧如果提供上传工具，应把文件交给网关的 upload 路由/`saveUploadFile`/`extractUploadArchive`，不要把用户路径/压缩包直接传给解释器；默认不覆盖已有文件；返回错误码给 agent（不要静默失败）。
2. MCP 配置：参考 `mirror-gateway/agent-core/mcp-browser.patch.yml`，透传 `MUSE_USER_ID`/`MUSE_TENANT_ID`/`MUSE_CONVERSATION_ID`（以及 task/subagent 上下文）；`toolCallTimeoutMs` 需覆盖审批等待 + run 超时；`startupTimeoutMs`、`failOnStartupError` 同浏览器。`agent-runner.js` 的 patch 渲染/清理逻辑复用；如果新 server 需要新模板，复制 `renderMcpBrowserPatch` 的模式。
3. 身份/任务绑定：MCP server 调网关时带网关签发的 token/身份（现有 sandbox.acquire 的 v64 做法），网关把请求绑定到 task；不信任模型传的 conversationId。
4. 子代理：MCP server 透传 `subagentId`/depth；网关拒绝 depth>=2；agent preset 给子代理的工具列表不包含 subagent 派生工具。需要先确认 DSH 0.3.0-rc.4 的 subagent 工具/preset 机制；若 DSH 内部派生不可控，改为网关 `subagent_spawn` MCP 工具或 DSH preset 白名单。
5. 运行时：`node` 路径若在 `/home`/`/root` 下（nvm/pyenv），原型已会把其运行时前缀只读 bind 进沙盒；接线时保留这一逻辑并测试实际网关的 node 路径（当前 `/opt/node24`）。

### 9.3 前端

- `web/js/components/sandbox-card.js`：按 `kind` 渲染脚本卡（沙盒/联网）；显示代码预览（只显示前 N 字符 + SHA-256）、语言、超时/内存、子代理归属；按钮 拒绝 / 仅此一次 / 一直允许（网络卡可加“以后所有对话”显式选项，默认关）。
- `web/js/components/chat-stream.js`、`app.js`：处理新的 WS 事件字段/审批 scope；不要破坏浏览器卡。
- 权限中心：展示/撤销 `script.sandbox`、`script.network` 的 `always`；与浏览器站点授权分开显示。白名单 host 的 `always` 建议单独列出（host/时间/来源），并明确“只对该 host，不等于完整出网”。
- 上传 UI：说明“不做内容审查、只做结构/大小限制”；显示解压文件列表/错误码；默认不覆盖已有文件；超限/zip-slip 的错误提示要可操作（换小包/改名/清空目标）。
- 可选：脚本执行结果卡（stdout/stderr 截断提示、exitCode、timedOut、network 标记）。

### 9.4 测试 / 部署

- 把 `.lead-chrome-test/v74-sandbox-test.mjs` 与 `.lead-chrome-test/v76-sandbox-net-test.mjs` 的核心用例迁到 `tests/`（本轮不改 tests）；增加：审批路由/WS、任务结束撤销、子代理共享、并发 run、取消强杀、审计轮转、白名单 host 审批/缓存、上传路由错误码。v76 测试目前 35/35 通过；性能阈值是宽松的（见 `SANDBOX-PERF.md`），迁入 `tests/` 时可把性能断言改为可选/单独 perf 任务，避免 CI 抖动。
- 部署矩阵：当前 WSL 直跑（node 进程）→ bwrap + systemd-run；容器化部署（无 user systemd/无 userns）→ Docker 后端或 root 后端；Docker 后端需本地镜像（当前 registry 拉取失败）、workspace bind mount、`--network none`、`--read-only`、`--cap-drop ALL`、`--security-opt no-new-privileges`、`--pids-limit`、`--memory/--memory-swap`、`--cpus`、`--user 1000:1000`；**不要挂 Docker socket**。
- 如果网关自身在 Docker 里且需要 Docker 后端，需要评估 Docker socket 的 root 等价风险（可考虑单独受限的 Docker API 代理/rootless Docker），这比脚本沙盒本身更敏感。

## 10. 风险与缓解

| 风险 | 影响 | 缓解 / 决策 |
|---|---|---|
| 部署环境禁用 unprivileged userns（Docker 默认 seccomp/AppArmor、部分 k8s） | bwrap/unshare 不可用 | fail closed；改用 Docker 后端或 root 后端；`detectCapabilities` 明确报告 |
| 无 user systemd（容器内、非登录会话） | 无 cgroup 内存/进程限制 | Node 不能安全跑（无 RLIMIT_AS）；改用 Docker 后端；或只允许 Python/Bash + RLIMIT_AS 并明确降级 |
| `network:true` 是完整出网（含 127.0.0.1、Windows 侧、云元数据） | SSRF、访问网关/本机服务 | 仍按高敏权限单独审批、不默认记住；需要白名单时用 `network:'allowlist'`（v76 已实现代理强制）；卡片/文档明确告知 `true` 的范围；生产可加 Docker/root/nftables 网络层阻断；不要把 `true` 当成“只连公网” |
| 白名单域名本身可能提供恶意内容（GitHub 仓库/npm 包/HF 模型） | 供应链/恶意代码 | 白名单只限制“连哪里”，不审查内容；脚本仍在 bwrap + cgroup + 非 root 下运行；上传/下载内容视为不可信；审计记录 host/请求；高风险任务用完整出网审批/人工审查 |
| 白名单静态、无租户配置/撤销 UI | 运维/合规 | 原型代码常量；接线时做成可审计配置（按租户/全局），保留审批兜底；`networkHostGrants` 仅内存，`destroy()` 清空 |
| 代理绕过/配置错误 | 脚本直连外网 | allowlist 模式用独立 netns + Unix socket + relay，不依赖 `HTTP_PROXY` 才能拦截；直连 IP 无路由；`ALLOWLIST_REQUIRES_BWRAP` fail closed；`network:true` 不受代理保护，需单独审批 |
| 上传内容不做审查（用户明确要求） | 恶意脚本/文件进入 workspace | 结构安全（zip-slip/符号链接/大小/数量）由 `extractUploadArchive`/`saveUploadFile` 强制；脚本运行仍受沙盒资源限制；审计记录上传元数据；UI 提示“不审查内容”；高风险场景可加人工/杀毒（产品取舍） |
| zip 炸弹/解压后超大 | 磁盘/内存耗尽 | archive 64MB、entries 2000、单条目 64MB、总 256MB；声明大小校验 + `inflateRawSync({maxOutputLength})` 实际输出上限；超限拒绝并回滚；workspace 总配额仍需另加 |
| zip-slip/符号链接/覆盖用户文件 | 写到 workspace 外或破坏文件 | 拒绝 `..`/绝对路径/盘符/反斜杠/NUL/重复条目；拒绝符号链接/特殊文件；目标路径已有符号链接拒绝；默认不覆盖；`O_NOFOLLOW`；失败回滚本次新建文件（`overwrite:true` 时被覆盖的旧文件无法回滚，需产品确认） |
| “一直允许”范围过大 | 后续所有对话自动执行/联网 | 默认对话级；用户级仅在权限中心显式开启 `script.network`/`script.sandbox`；不复用浏览器 `autoApproveAll`；白名单 host 的 `always` 只写 `networkHostGrants`（仅该 host，不设置 `networkGrant`），与完整出网授权分开 |
| 脚本修改共享 workspace | 破坏主 agent/用户文件 | 这是产品语义；可加只读挂载选项、workspace 快照/备份、审计；子代理共享同一目录 |
| 磁盘无总量配额 | 写满磁盘 | 单文件 FSIZE + workspace 周期大小扫描/超限终止 + TTL 清理；Docker volume quota；监控告警 |
| 进程数限制降级 | fork bomb 拖垮宿主 | systemd TasksMax 是主手段；无 systemd 时禁止运行不可信脚本或走 Docker；不用 RLIMIT_NPROC |
| 活跃 run 未登记/取消不强杀 | 任务取消后脚本继续跑 | 接线时建 activeRuns，task cancel/destroy/sweep 时杀进程组 + `systemctl --user stop` |
| 审计含代码预览/输出 | 敏感数据进入日志 | 审计只元数据 + 短预览 + 哈希；输出截断；日志 0600/轮转；不要记 env/密钥 |
| Docker socket/daemon 权限 | 网关已有 docker 组，脚本沙盒不能碰 | 沙盒隐藏 `/var/run`、`/run`；Docker 后端容器不挂 socket；若网关需要 Docker API，单独评估代理/rootless |
| 镜像供应链 / registry 不可达 | 拉不到镜像、供应链风险 | 使用本地固定镜像 + digest；当前 `alpine` 拉取超时；Docker 后端需预置镜像 |
| DSH subagent 机制未确认 | 子代理可能再派生或拿独立沙盒 | 接线前确认 DSH preset/tool；网关拒绝 depth>=2；MCP 透传 depth；不靠提示词 |
| 代码/命令注入 | 脚本本身是任意代码 | 不把代码拼进 shell；argv 直接传解释器 + stdin；解释器路径白名单；语言枚举 |
| bwrap 选项/内核差异 | 沙盒启动失败 | 探测 bwrap、disable-userns；失败 fail closed；Docker 后端兜底 |
| systemd-run 属性/单元清理失败 | 限制未生效/残留单元 | 探测 systemd-run；`--collect`；超时 `systemctl stop`；结果记录 isolation；失败不静默降级 |

## 11. 验证记录（v76 本轮）

- `node --check mirror-gateway/script-sandbox.js` → 通过。
- `node --check .lead-chrome-test/v76-sandbox-net-test.mjs` → 通过。
- `node .lead-chrome-test/v74-sandbox-test.mjs` → **17 passed, 0 failed**（v74 回归）。
- `node .lead-chrome-test/v76-sandbox-net-test.mjs` → **35 passed, 0 failed**（含真实 GitHub raw HTTP 200 × 3）。
- `node tests/run-all.mjs` → **21/21 test files passed, 0 failed**（38,540ms；运行后已还原 `tests/` 下生成的两个报告文件，未改 `tests/**`）。
- 性能：见 `SANDBOX-PERF.md`（bwrap/unshare/systemd 8.5/3.4/10.9ms，Docker 505ms，Python/Node/Bash run 87/102/76ms，allowlist +66ms，64MB OOM 128–177ms，500ms 超时 506ms，并发 2 沙盒 ~71–72MB/个、墙钟 1.36s）。
- 未改 `server.js`/`web/**`/`tests/**`/`dsh-standalone/**`；未重启 8790（现有进程仍在，`/api/mirror/health` 返回 200）。
- 主要探测命令/结果见 §1 和 `SANDBOX-PERF.md`；所有命令以 aoi 用户执行，没有使用 sudo/root。
