# H2-MITIGATION — agent 共享网络 + 网关头身份（v86-h2）

- 时间：2026-12-20（Asia/Singapore）
- 范围：H2（`HOST-BOUNDARY-TEST.md`：agent bash 与宿主共享网络、可达 `127.0.0.1:8790`；普通 TCP `/api/mirror/*` 只信 `X-User-Id` 头，无密码账号不校验登录；D1–D3 可跨用户读写/审批）。
- 约束：**只写设计文档 + 临时实验，不改产品代码；未重启 :8790**。所有实验使用临时端口、临时 `MIRROR_DATA_DIR`、临时 workspace/DSH_HOME/MCP socket 和 fake manager。
- 实验脚本（均在 `.lead-chrome-test/`）：
  - `v86-h2-auth-test.mjs`：隔离网关密码登录 / `enforceMirrorLogin` / register 越权
  - `v86-h2-frontend-token-test.mjs`：前端 token 存储与自动附带（Node mock）
  - `v86-h2-source-ip-test.mjs`：Windows → WSL 与 WSL 本机 → WSL 的来源地址对比
  - `v86-h2-uds-relay-test.mjs`：bwrap `--unshare-net` + UDS relay 可行性

---

## 0. 结论先行

### 当前最现实的做法

**A + 保护 `/api/auth/register` + `MIRROR_REQUIRE_LOGIN=1` + 前端小修**：

1. 每个租户/账号都设置密码；多租户环境启动时设置 `MIRROR_REQUIRE_LOGIN=1`，让**没有密码记录的账号也返回 401**（否则无密码账号仍开放，见 §1.1）。
2. **必须同时保护 `/api/auth/register`**：当前它是完全未认证的，任何能连到网关的进程（包括 agent bash）都可以给任意账号设置/覆盖密码并拿到有效 token。**只给账号设密码而不修 register，不能关闭 H2**——这是本次最重要的新发现（§1.1 用例 10/11）。
3. 前端已会自动附带登录 token（`X-Session-Token`，不是 `Authorization: Bearer`）；刷新同一标签页仍有效。需要修两个已知断点：artifact 下载是裸 URL、proof 回退用 `Authorization: Bearer`（§1.2）。
4. **推荐组合**：A（立即、低改动）先关闭跨用户 API 路径；**C（`--unshare-net` + 模型代理 UDS relay）**作为网络层根治，阻止 agent 访问**所有**宿主回环服务（不止 8790），建议紧随其后实施。B（来源 IP 白名单）在当前 `127.0.0.1` 绑定下不可行，不建议。

### 四条关键实验结论

- **密码登录有效（对已设密码账号）**：A 设密码后，仅 `X-User-Id: A` → **401 `LOGIN_REQUIRED`**；带 `X-Session-Token` → **200**。B 无密码仍 **200**；且 `Authorization: Bearer` 不被登录门接受（§1.1）。
- **但 register 可绕过**：未认证 `POST /api/auth/register` 覆盖 A 密码 → 200 + 新 token；旧 token 失效、新 token 可读 A 数据；也能给 B 设密码（§1.1）。**必须把 register 改为管理员/已认证流程**。
- **来源地址不可区分（当前绑定）**：Windows PowerShell → `127.0.0.1:<port>` 与 WSL 本机 → `127.0.0.1:<port>` 的 `remoteAddress` 都是 `127.0.0.1`，**B 否决**。只有把网关改绑 WSL eth0 并由浏览器访问 eth0 IP 时，Windows 来源（如 `172.19.240.1`）才与 WSL 本机（`172.19.242.34`）不同，但依赖 WSL IP/网络模式，脆弱，不推荐作为主方案（§1.3）。
- **沙盒 UDS relay 可行**：bwrap 0.11.1 的 `--unshare-net` 自带 `lo` UP（即使 `--cap-drop ALL`）；沙盒内 Node relay 监听 `127.0.0.1:<port>` 转发到 bind-mount 的宿主 UDS，HTTP 请求成功返回 200，而访问宿主 TCP 为 `ECONNREFUSED`；MCP 已经是 UDS（`/tmp/mcp-gateway.sock`），不受影响（§1.4）。需要给模型代理加 UDS 监听/沙盒内 relay 启动器。

### 给 lead 的四行汇报

1. **最现实方案**：所有账号设密码 + `MIRROR_REQUIRE_LOGIN=1` + **保护 `/api/auth/register`** + 前端修 artifact/proof token；C（netns + UDS relay）作为后续网络根治。
2. **实验结论**：密码登录对已设密码账号有效（401/200）；无密码账号仍开放且 register 可未认证覆盖密码（接管）；Windows→WSL localhost 与 WSL 本机来源均为 `127.0.0.1`（不可区分）；bwrap `--unshare-net` + UDS relay 可行（HTTP 200、宿主 TCP ECONNREFUSED）。
3. **待实施**：server/config 登录门与 register 保护、管理员预置密码/CLI；前端 artifact 下载与 proof header；agent-runner 模型代理 UDS + relay + `--unshare-net`；回归测试与密钥轮换。
4. **文件路径**：`H2-MITIGATION.md`；实验脚本 `.lead-chrome-test/v86-h2-auth-test.mjs`、`v86-h2-frontend-token-test.mjs`、`v86-h2-source-ip-test.mjs`、`v86-h2-uds-relay-test.mjs`。

---

## 1. 验证结果

### 1.1 密码登录 / `enforceMirrorLogin`（`v86-h2-auth-test.mjs`，21/21）

**实验方法**：`node .lead-chrome-test/v86-h2-auth-test.mjs`。启动临时网关（动态端口 40919，`MIRROR_DATA_DIR=/tmp/v86-h2-auth-*/data`，`MIRROR_SERVE_WEB=0`，fake manager，fake DSH），账号 A/B 均为 `tenant=default`。用 `fetch` 直接调用 API。

| 用例 | 请求 | 实际 | 结论 |
|---|---|---|---|
| 初始 B（无密码） | `GET /api/mirror/tasks`，`X-User-Id: B` | 200 | 无密码默认开放 |
| 初始 A（无密码） | `GET /api/mirror/tasks`，`X-User-Id: A` | 200 | 同上 |
| 给 A 设密码 | `POST /api/auth/register` `{userId:"A",password:"secretA1"}` | 200 + token | register 不需要登录 |
| A 仅头 | `GET /api/mirror/tasks`，`X-User-Id: A` | **401 `LOGIN_REQUIRED`** | 密码门生效 |
| A 带登录 token | 同上 + `X-Session-Token: <token>` | **200** | 会话 token 生效 |
| A 用 Bearer | 同上 + `Authorization: Bearer <token>` | **401 `LOGIN_REQUIRED`** | 登录门只读 `X-Session-Token`（或 auth 接口 body.token） |
| B 仍无密码 | `GET /api/mirror/tasks`，`X-User-Id: B` | 200 | **必须给每个账号设密码** |
| A 错误密码登录 | `POST /api/auth/login` | 401 `INVALID_CREDENTIALS` | 正常拒绝 |
| A 正确密码登录 | `POST /api/auth/login` | 200 + token | 新 token 可用 |
| `/api/auth/me` | 带 token | 200 `userId=A` | 正常 |
| 匿名 health | `GET /api/mirror/health` | 200 | 仍匿名 |
| A 无 token 写 uploads/library | `POST /api/mirror/uploads`、`/library` | 均 401 `LOGIN_REQUIRED` | 写路由也被门覆盖 |
| **register 覆盖 A** | 未认证 `POST /api/auth/register` `{userId:"A",password:"attacker-pw"}` | **200 + 新 token** | **账号接管** |
| 旧 token 失效 | 用 A 原 token 调 tasks | 401 | register 会 revoke 旧会话 |
| 新 token 可读 A | 用攻击者 token 调 tasks | 200 | 接管完成 |
| 攻击者密码可登录 | `POST /api/auth/login` 用 `attacker-pw` | 200 | 可长期接管 |
| 未认证给 B 设密码 | `POST /api/auth/register` `{userId:"B",...}` | 200 | 可任意锁定/接管 B |
| B 随后无 token | `GET /api/mirror/tasks` `X-User-Id: B` | 401 `LOGIN_REQUIRED` | 被设密码后关闭 |

**代码依据（当前工作区）**：

- `mirror-gateway/server.js:2148` `enforceMirrorLogin(req)`：
  - 用 `extractUserContext(req, {})` 从 `X-User-Id`/`X-Tenant-Id` 取 `ctx`；
  - `if (!accountStore.has(ctx)) return;` —— **没有密码记录直接放行**；
  - 有记录但 `authSessionFor(req, ctx)` 为空 → 401 `LOGIN_REQUIRED`。
- `server.js:2093` `sessionTokenFromRequest()` 只读 `X-Session-Token` 头或（仅 auth 接口传入 body 时）`body.token`；`enforceMirrorLogin` 不传 body，所以 `/api/mirror/*` 必须用 `X-Session-Token` 头。
- `server.js:2109-2136`：登录 token 是 `crypto.randomBytes(32).toString('hex')`，存在进程内存 `authSessions` Map，TTL 12 小时（`server.js:1139`）；`authSessionFor` 校验 `tenantId` + `userId` 匹配。
- `server.js:8880-8892`：`/api/auth/*` 在登录门之前处理（不被门保护）；`/api/mirror/*`（health 除外）走门；MCP socket 请求（`req.__viaMcpSocket`）跳过登录门（由任务级 HMAC token 自己校验）。
- `server.js:2166-2188`：`/api/auth/register` 无任何认证/旧密码校验，直接 `accountStore.set(ctx, body.password)`，然后 `revokeAuthSessionsFor(ctx)` 并返回新 token。`authContextFrom` 从 body 取 `userId`、从 `X-Tenant-Id` 取租户，**X-User-Id 头都不需要**。
- `server.js:2190-2219`：`/api/auth/login` 仅用 `accountStore.verify`；无密码记录时 verify 返回 false（`accounts/store.js:161-181`），所以无密码账号无法登录，只能靠 register 设密码。
- `mirror-gateway/accounts/store.js`：密码记录按 `tenant\0user` 存于 `MIRROR_DATA_DIR/accounts.json`，scrypt 哈希；`has()` 只认有效记录。`MIRROR_AUTH_REQUIRED=1`（`tenant/user-context.js:98-100`）只要求显式 user id，**不是登录门**，不能替代 `MIRROR_REQUIRE_LOGIN`。
- `MIRROR_REQUIRE_LOGIN` 当前代码中**不存在**（已 grep 确认）；需要新增。

**结论**：密码登录本身对“已设密码 + 没有 register 绕过”的账号有效；但当前默认 opt-in、无密码账号开放、register 未认证可覆盖密码，三者叠加使“只设密码”不足以关闭 H2。

---

### 1.2 前端 token 流程（`v86-h2-frontend-token-test.mjs`，11/11）

**读代码确认**：

- token 来源：`POST /api/auth/login` 或 `/api/auth/register` 返回 `{token}`；`web/js/app.js:999-1002`（登录）、`app.js:1090-1093`（设置密码）调用 `identity.setSessionToken(token)`。
- 存储位置：`web/js/state/identity.js:13` `SESSION_TOKEN_KEY = 'muse.mirror.sessionToken.v3'`，`writeSessionToken` 写 **sessionStorage**（不是 localStorage）；页面加载时 `identity.js:91-98` 从 sessionStorage 恢复。
- 自动附带：`web/js/state/identity.js:145-152` `identity.headers()` 返回 `X-User-Id` / `X-Tenant-Id` / `X-Conversation-Id`，有 token 时加 **`X-Session-Token`**；`web/js/net/api-client.js:105-113` 把 `identity.headers()` 合并到每个请求头。因此**不是 `Authorization: Bearer`，而是 `X-Session-Token`**；服务端登录门正好读这个头，所以普通 API 调用（tasks/library/upload 等）会自动带 token。
- 登录 401 处理：`api-client.js:161-167` 把 401 `LOGIN_REQUIRED` 作为 `ApiError` 抛出并保留 payload；`app.js:468-486` 的 `api` Proxy 捕获它，清掉本地 token，弹登录 sheet，成功后重试原请求。
- 刷新/标签页：同一标签页刷新会重新 `createIdentity()`，从 sessionStorage 读回 token；只要网关进程没重启且 token 未过 12 小时 TTL，仍有效。**新开标签页/关闭标签页后 sessionStorage 为空，需要重新登录**（不是 bug，是当前设计）。
- 切换账号：`identity.js:113-133` 会清空 token，避免跨账号携带。
- `api-client.js:198-207` 的 `registerAccount/loginAccount` 本身不存 token，存 token 由 `app.js` 做。

**验证脚本结果（Node mock，非浏览器）**：

| 断言 | 结果 |
|---|---|
| 首次请求没有 `X-Session-Token` | true |
| `setSessionToken` 后请求带 `X-Session-Token` | true |
| 该请求没有 `Authorization` | true |
| identity 头 `X-User-Id=alice` / `X-Tenant-Id=default` | true |
| token 在 sessionStorage | true |
| token 不在 localStorage | true |
| 显式 token（浏览器会话 token）走 `Authorization: Bearer` | true |
| 显式 token 请求同时仍带 `X-Session-Token` | true |
| `downloadArtifact()` 返回裸 URL | true |
| 同标签页刷新从 sessionStorage 恢复 token | true |
| `switchUser` 清 token | true |

**发现的前端断点（需要设计修复，本次未改代码）**：

1. **Artifact 下载**：`web/js/net/api-client.js:535-537` `downloadArtifact(relPath)` 返回 `/api/mirror/artifacts/download?path=...` 裸 URL；`web/js/components/artifact-strip.js:168` 用 `window.open(url)` 打开。浏览器导航无法带 `X-Session-Token`，因此**有密码的账号下载交付物会被登录门 401**。修复：让 `downloadArtifact` 用 `identity.headers()` 发起 fetch，返回 blob URL（`artifact-strip.js:180` 注释已支持 Promise<string>），或改用短期签名下载 token/cookie。
2. **Proof 回退**：`web/js/components/receipt-card.js:1394-1406` 的 `proofIdentityHeaders()` 用 `Authorization: Bearer <sessionStorage token>`，但网关登录门只读 `X-Session-Token`；当 `api.getProof/verifyProof` 不存在（当前 `api-client.js` 确实没有这两个方法，而 server 已有 `/api/mirror/proof/*` 路由）时，proof 请求对受保护账号会 401。修复：改为/同时发送 `X-Session-Token`（或网关同时接受两种头，但需区分账户会话 token 与浏览器会话 token）。
3. **无密码 + `MIRROR_REQUIRE_LOGIN=1` 的前端体验**：`app.js` 只处理 `LOGIN_REQUIRED` 并弹登录；对无密码账号，`/api/auth/login` 必然 `INVALID_CREDENTIALS`，用户会被卡住。建议 401 payload 带 `setupRequired: true`（或新增错误码），前端打开“设置账号密码”流程；多租户若禁止自助注册，则提示联系管理员预置密码。
4. **无退出登录 UI**：当前设置里只有“设置账号密码 / 登录已设密码的账号”，没有 logout 按钮（`FLOW-REVIEW.md:310` 也记录；该文档称 token 存 localStorage 已过时，实际是 sessionStorage）。可选补 logout。
5. **文档不一致**：`api-client.js` 顶部注释“Tokens are passed explicitly and never persisted”已不准确（账户 token 存 sessionStorage）；`FLOW-REVIEW.md` 写 localStorage 也过时。建议随实现修正。

**结论**：前端**已经会自动带 token**（`X-Session-Token`），不是 Bearer；刷新同一标签页仍有效。需要修的是 artifact 下载、proof 回退、无密码 setup 流程和（可选）logout；不需要重做 token 主流程。

---

### 1.3 来源地址区分可行性（`v86-h2-source-ip-test.mjs`）

**实验方法**：Node 起两个 HTTP 服务并记录 `req.socket.remoteAddress`：

- 服务 1：绑定 `127.0.0.1:<p1>`（模拟当前网关 `MIRROR_HOST=127.0.0.1`）。
- 服务 2：绑定 `0.0.0.0:<p2>`（用于测试 WSL eth0 IP 直连）。
- 请求方：
  - WSL 本机 Node `fetch` 到 `127.0.0.1:p1` 和 `http://<wslIp>:p2`；
  - Windows 侧 `powershell.exe -NoProfile -Command "Invoke-WebRequest -UseBasicParsing ..."` 到 `127.0.0.1:p1`（走 WSL localhost 转发，与 Windows 浏览器访问 `127.0.0.1:8790` 同路径）和 `http://<wslIp>:p2`（直连 WSL eth0 IP）。
- 环境：WSL2，eth0 IP `172.19.242.34`；服务端异步等待 PowerShell，避免阻塞事件循环。

**结果**：

| 请求方 → 目标 | `remoteAddress` | `localAddress` | 说明 |
|---|---|---|---|
| WSL 本机 → `127.0.0.1:p1` | `127.0.0.1` | `127.0.0.1` | 基线 |
| Windows PowerShell → `127.0.0.1:p1` | **`127.0.0.1`** | `127.0.0.1` | **与 WSL 本机相同，不可区分** |
| WSL 本机 → `172.19.242.34:p2` | `172.19.242.34` | `172.19.242.34` | 走 eth0 |
| Windows PowerShell → `172.19.242.34:p2` | **`172.19.240.1`** | `172.19.242.34` | Windows 宿主 vEthernet 地址，**可区分** |

**结论**：

- 当前网关绑定 `127.0.0.1`、浏览器用 `http://127.0.0.1:8790` 时，**Windows 浏览器和 WSL 本机进程来源地址同为 `127.0.0.1`**，无法靠来源 IP 区分。**B（IP 白名单）在当前形态下否决。**
- 理论上可把网关改为绑定 WSL eth0 IP（或 `0.0.0.0`），让浏览器访问 `http://<wslIp>:8790`，并只允许 Windows 宿主地址（本机为 `172.19.240.1`）——这样 agent（WSL 内）来源为 `172.19.242.34`，会被拒绝。但：
  - WSL IP 每次重启可能变化，Windows 侧 URL/书签要跟着变；
  - 依赖 WSL2 网络模式（NAT/localhost 转发/mirrored 行为不同）；
  - 改变浏览器访问地址，可能影响 CORS/Origin/WS 配置；
  - 仍无法防 Windows 侧其他进程（不是 agent 隔离）。
  因此**不推荐作为主方案**；最多作为部署在 Windows 侧、明确使用 eth0 IP 时的额外过滤，且要配合白名单配置和启动检测。

---

### 1.4 沙盒网络隔离 + UDS relay 可行性（`v86-h2-uds-relay-test.mjs`）

**背景**：DSH 外层 bwrap 当前是 `--share-net`（`mirror-gateway/agent-core/agent-runner.js:895-935`，`--share-net` 在 908-909 行），因为 DSH 模型传输必须访问宿主 `127.0.0.1:<model-proxy-port>` TCP（v82 实测 `--unshare-net` 后模型 API 失败）。MCP 子进程已经走 Unix socket（`/tmp/mcp-gateway.sock`，`agent-runner.js:925-935`），模型代理是当前唯一必须的宿主 TCP 依赖。

**实验方法**：

1. 宿主起一个 Unix socket “模型代理”（`/tmp/v86-h2-uds-*/model-proxy.sock`），收到请求返回 HTTP 200 `{"ok":true,"via":"host-uds"}`。
2. 宿主另起一个 TCP listener（`127.0.0.1:<hostTcpPort>`）作为“宿主回环服务”对照。
3. 用 bwrap 启动沙盒，参数尽量贴近真实 DSH 沙盒：`--unshare-user --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup --unshare-net --hostname dsh-sandbox --die-with-parent --new-session --cap-drop ALL --tmpfs /`，只读绑定 `/usr` `/bin` `/sbin` `/lib` `/lib64` `/etc` `/opt` `/usr/local`，`--proc /proc --dev /dev --tmpfs /tmp`；把宿主 UDS bind 到 `/tmp/model-proxy.sock`，把 relay 脚本 bind 到 `/tmp/relay.mjs`。
4. 沙盒内运行 Node relay：`net.createServer` 监听 `127.0.0.1:0`，每个连接 `net.connect('/tmp/model-proxy.sock')` 双向 pipe；relay 启动后用 `http.get` 访问 `127.0.0.1:<relayPort>/v1/messages`，并尝试 `net.connect(hostTcpPort, '127.0.0.1')`。

**结果**：

- bwrap 版本 `0.11.1`；`--unshare-net` 下 `lo` 已经是 `LOOPBACK,UP,LOWER_UP`（即使 `--cap-drop ALL`；`ip link set lo up` 返回 `Operation not permitted`，但**不需要**再 up）。
- 沙盒内 `RELAY_LISTEN 34057`，经 relay 的 HTTP 请求返回 `RELAY_HTTP 200 {"ok":true,"via":"host-uds"}`。
- 沙盒内访问宿主 TCP：`HOST_TCP_ERR ECONNREFUSED`，没有 `HOST_TCP_REACHABLE`。
- bwrap exit 0；`stderr` 空。
- 本机未安装 `socat`；Node 在 `/usr/local/bin/node`，真实沙盒会通过 `runtimeDirForBin()` 把 `/usr/local` 只读绑定进去（`agent-runner.js:765-781`），所以沙盒内可用 Node 做 relay，不需要额外安装 socat。

**结论**：**C 可行**。推荐实现方式：

1. **模型代理改 UDS 监听**（或加 UDS listener）：`startModelProxy()`（`agent-runner.js:217-366`）目前 `server.listen(0, '127.0.0.1', ...)`（348 行），返回 `baseURL=http://127.0.0.1:<port>/v1`（357 行）。改为每个 run 监听一个短路径 UDS（路径 <108 字节，建议 `/tmp/mirror-model-<pid>-<rand>.sock` 或 DSH tmp 下短名），`close()` 时清理 socket 文件；placeholder 校验、路径白名单、上游 key 注入逻辑不变。也可保留 TCP listener 给非沙盒/unsafe 模式，沙盒模式只暴露 UDS。
2. **沙盒内 relay**：新增一个小脚本（例如 `mirror-gateway/agent-core/sandbox-uds-relay.mjs`，随项目根 ro-bind 或单独 bind 到 `/tmp/dsh-uds-relay.mjs`），监听固定回环端口（如 `127.0.0.1:18080`，每个沙盒有独立 netns，端口不会冲突）并转发到 `/tmp/model-proxy.sock`；然后 `exec` DSH（或由 Node 启动器 spawn DSH 并转发信号）。因为 DSH baseURL 必须是 `http://` URL，**不能直接给 UDS URL**；relay 就是必需的 TCP→UDS 桥。
3. **`buildDshSandboxArgs()`**：把 `--share-net` 改为 `--unshare-net`；增加 `--bind <modelProxyUds> /tmp/model-proxy.sock`（与 MCP socket 的 bind 同模式）；确保 relay 脚本和 node 可读。保留 MCP socket bind；MCP 子进程已用 `MUSE_MCP_SOCKET=/tmp/mcp-gateway.sock`（`agent-runner.js:1519` 等），netns 不影响 UDS。
4. **spawn 命令**：沙盒启用时，bwrap `--` 后改为启动 relay 启动器（Node）再由它 exec `runtime.bin` + `args`；`env.DEEPSEEK_BASE_URL` 和 model proxy patch 的 baseURL 都指向 `http://127.0.0.1:18080/v1`；`DEEPSEEK_API_KEY` 仍只给 placeholder。若模型代理启动失败，在沙盒/netns 模式下应**fail-closed**（任务失败），不要回退到真实 key（当前 1448-1475 的 fallback 注入真实 key，且 `--unshare-net` 下也连不上上游，必须改）。
5. **副作用**：DSH 及 agent bash 失去全部网络（包括合法 bash 外网请求）。需要联网的任务走已审批的 `script_run` 网络代理（v81 egress proxy）或另行设计；浏览器 MCP 仍走 UDS，不受影响。上线前用真实 DSH + fake upstream 做一次端到端验证。

**注意**：C 解决的是“agent 能访问宿主网络（含 8790 及其他回环服务）”；它**不替代**网关鉴权（A/D），两者是纵深防御。即使 C 上线，浏览器/其他本机进程仍需要密码/ token 保护，且 agent 仍可通过自己的 placeholder 消耗模型代理配额（`SECURITY.md` 已列为残留风险）。

---

## 2. 选项评估

| 选项 | 可行性 | 复杂度 | 副作用 | 推荐度 | 结论 |
|---|---|---|---|---|---|
| **A. 账号密码 + 前端自动带 token + 多租户默认强制登录** | 高（已验证登录门；前端自动带 `X-Session-Token`） | 低–中（需加 `MIRROR_REQUIRE_LOGIN`、保护 register、管理员预置密码/CLI） | 无密码账号需先设密码；多租户需账号预置；登录 token 存 sessionStorage；网关重启需重新登录；新标签页需重登 | **★★★★★（立即）** | 推荐作为第一步，但**必须**配合 register 保护；否则 agent 可注册/覆盖任意账号密码 |
| **B. 来源 IP 白名单** | 当前绑定 `127.0.0.1` 下**不可行**（Windows/WSL 均 `127.0.0.1`）；改绑 eth0 IP 时理论可行但依赖 WSL 网络 | 中–高（改绑定/URL/Windows 配置/防火墙） | WSL IP 变化、localhost 转发失效、Origin/WS 变化、运维脆弱 | **★（不推荐）** | 否决当前形态；仅可作 eth0 直连部署的额外过滤 |
| **C. DSH 沙盒 `--unshare-net` + 模型代理 UDS relay** | **可行**（bwrap 0.11.1 实测；lo 自动 UP；relay HTTP 200；宿主 TCP ECONNREFUSED；MCP 已 UDS） | 中（改模型代理 UDS、relay 启动器、bwrap 参数、fail-closed、测试） | agent bash 失去全部网络；需真实 DSH 回归；DSH 任何非模型网络依赖需排查 | **★★★★（后续/纵深）** | 推荐作为网络层根治；与 A/D 组合最佳 |
| **D. 网关 TCP 也强制 token（所有账号）** | 可行，但本质 = A + `MIRROR_REQUIRE_LOGIN=1`；浏览器 token 已自动带；无密码账号无法拿 token（除非 register，需保护） | 低–中（同 A，另需处理 artifact/proof 等非 api-client 请求） | 同 A；若保留无密码账号，必须提供密码设置/预置；register 保护是前提 | **★★★★（与 A 合并）** | 推荐；不要单独做“只加 token 头但不强制所有账号/不保护 register” |
| **E. 其他**（保护 register、admin 预置、反向代理、cgroup/iptables、seccomp、独立 UID 等） | 见下 | 视方案 | 见下 | 见下 | 保护 register 是 A/D 的必要组成；其余为备选 |

### A 细节：是否可加 `MIRROR_REQUIRE_LOGIN=1`

可以，但当前代码没有这个配置，需要新增并配合前端/注册流程：

- `config.js` 增加 `requireLogin`（`boolFromEnv(env.MIRROR_REQUIRE_LOGIN, false)`）；多租户部署设为 `1`，启动日志明确打印；也可考虑新增 `allowSelfRegister` 默认 `0`、`adminToken`（`MIRROR_ADMIN_TOKEN`）。
- `enforceMirrorLogin` 改为：
  - 有密码记录且 `authSessionFor` 有效 → 放行；
  - 有密码记录但无有效 session → 401 `LOGIN_REQUIRED`；
  - 无密码记录且 `requireLogin=false` → 旧行为放行；
  - 无密码记录且 `requireLogin=true` → 401（建议 `LOGIN_REQUIRED` + `setupRequired:true`，或新错误码 `PASSWORD_SETUP_REQUIRED`）。
- 不能只改 `enforceMirrorLogin`：`/api/auth/register` 必须受保护，否则攻击者仍能注册/覆盖任意账号（§1.1）。
- 管理员预置密码：新增 CLI 或管理员接口，用 `AccountStore.set(ctx, password)` 写入；例如在启动前对每个账号设置密码。`accounts/store.js` 已经支持 `set`，无需改哈希逻辑。
- 多租户默认强制：文档/部署脚本必须设置 `MIRROR_REQUIRE_LOGIN=1`；如希望“默认即强制”，可把默认值改为 true，但要同时给单机开发留 `MIRROR_REQUIRE_LOGIN=0` 显式开关，并更新测试/README。**推荐默认 true + 显式 opt-out**，避免无密码账号误开放；至少在多租户启动检查中拒绝 `requireLogin=0`。
- 保留 `MIRROR_AUTH_REQUIRED=1` 作为“必须显式 user id”，但明确它不是登录门。

### B 细节

见 §1.3。当前形态不可行。若一定要做，只能改成：网关只监听 WSL eth0 IP（不监听 `127.0.0.1`），Windows 浏览器用 `http://<wslIp>:8790`，服务端只接受 Windows 宿主源地址（如 `172.19.240.1`）。这会破坏现有 `http://127.0.0.1:8790` 工作流，且 WSL IP 动态，**不推荐**。

### C 细节

见 §1.4。可行性已由实验证明；主要工作量在 `agent-runner.js` 和模型代理，以及真实 DSH 回归。它是唯一能同时挡住 agent 访问**所有宿主回环端口**（8790 之外还有 45165 等）的方案。若时间有限，先 A，再 C。

### D 细节

- 让 `/api/mirror/*`（health 除外）全部要求有效会话 token，即 `requireLogin=1` 对所有账号生效；无密码账号不能访问，必须先设置密码。
- 浏览器端 token 已经由 `identity.headers()` 自动附带（`X-Session-Token`），登录后存 sessionStorage，刷新同标签有效。
- 与 A 的差别主要是“默认是否强制”和是否允许无密码 fallback；实现上应合并，不建议两套逻辑。
- 仍需修 artifact 下载（裸 URL 无 header）和 proof 回退（Bearer）等非 api-client 请求；否则受保护账号功能不完整。
- 仍需保护 register/提供管理员预置，否则“强制 token”可被 register 绕过。

### E 其他选项

| 方案 | 评估 |
|---|---|
| **E1. 保护 register / 管理员预置密码**（A/D 的必要组成） | **必须做**。建议 `/api/auth/register` 默认只允许带 `X-Admin-Token`（`MIRROR_ADMIN_TOKEN`，常量时间比较）或已登录同账号会话；普通用户改密码需当前密码/有效会话。首次密码由管理员 CLI/启动脚本预置。单机 demo 可显式 `MIRROR_ALLOW_SELF_REGISTER=1`，但要知道 agent 可覆盖密码。 |
| **E2. 反向代理/Windows 侧网关** | 在 Windows 侧加认证代理或把网关移到 Windows，WSL agent 无法访问 Windows `127.0.0.1`。能隔离网络，但架构改动大、部署复杂；不作为短期方案。若未来公网暴露，前面加 TLS + 反向代理认证是必要的。 |
| **E3. cgroup/iptables 限制 DSH 出网** | 把 DSH 放进独立 cgroup，用 iptables `-m cgroup` 拒绝到 `127.0.0.1:8790`；或让 DSH 以独立 UID 运行并用 `owner` match。需要 root/委托 cgroup，且只挡指定端口，不如 netns 彻底；复杂度高、运维脆弱，作为 C 的替代不推荐。 |
| **E4. seccomp 拦 connect** | seccomp 不能方便地按 sockaddr 端口过滤；若模型改 UDS relay，可考虑拦 AF_INET，但 DSH 仍需要 relay TCP，无法简单区分。不如 netns。 |
| **E5. 每请求能力 token（类似 MCP）** | 若 token 由已认证登录签发，效果等同 A/D；若签发端点未认证，agent 可直接领取，不能解决。可作为 D 的实现方式之一，不是独立替代。 |
| **E6. 关闭/限制 agent bash 网络工具** | 模型/工具策略不是系统边界（H5）；且会损失合法功能。不推荐作为安全措施。 |
| **E7. 轮换密钥 / 清理旧 session** | H1 的后续（`MIRROR_TOKEN_SECRET`、`DEEPSEEK_API_KEY`），与 H2 组合风险相关；不是 H2 的修复，但上线前应做。 |

---

## 3. 推荐方案（组合）

### 最小可交付（立即，低改动）

1. **所有租户账号预置密码**：管理员用 CLI/脚本调用 `AccountStore.set`；多租户禁用自助注册（或加管理员 token）。
2. **服务端**：加 `MIRROR_REQUIRE_LOGIN=1`（多租户默认强制；无密码账号 401）；保护 `/api/auth/register`（不再允许未认证覆盖/创建任意账号）；登录失败限流（可选但建议）。
3. **前端**：保留现有 `X-Session-Token` 自动附带；修 `downloadArtifact` 为带 header 的 fetch + blob URL；修 `receipt-card` proof 回退用 `X-Session-Token`；无密码账号 setup 提示；可选 logout。
4. **验证**：用隔离临时网关回归（本报告脚本可扩展）；确认受保护账号无 token 401、带 token 200、register 越权被拒、artifact 下载 200。

### 推荐完整组合（多租户演示前）

- **A/D（认证层）**：上面的最小可交付。
- **C（网络层）**：`--unshare-net` + 模型代理 UDS + 沙盒内 Node relay；让 agent bash 无法访问任何宿主回环服务。
- **E1（账号生命周期）**：管理员预置/改密、可选限流与审计、必要时反代 TLS。
- **运维**：`MIRROR_REQUIRE_LOGIN=1`、`MIRROR_DSH_SANDBOX=on`（禁止 off）、`MIRROR_ALLOW_SELF_REGISTER=0`、轮换 H1 涉及的 secret/key；监控 401/登录失败/register 调用。

---

## 4. 给 lead 的实施清单

### 4.1 服务端（`mirror-gateway`）

- [ ] `config.js`：增加并导出
  - `requireLogin: boolFromEnv(env.MIRROR_REQUIRE_LOGIN, false)`（多租户部署设 1；可讨论是否默认 true）
  - `allowSelfRegister: boolFromEnv(env.MIRROR_ALLOW_SELF_REGISTER, false)`（默认 false 更安全）
  - `adminToken: firstString(env, ['MIRROR_ADMIN_TOKEN'])`（若用管理员接口；注意不要进入 DSH env）
  - 启动日志/health 显示 `requireLogin`、`allowSelfRegister`（不打印 token）。
- [ ] `server.js:2148 enforceMirrorLogin`：按 §2 A 的分支修改；无密码 + requireLogin 返回 401（建议 `LOGIN_REQUIRED` + `setupRequired:true`，或新错误码并同步前端）；`/api/mirror/health` 仍匿名；`/api/auth/*` 不被门拦截。
- [ ] `server.js:2166-2188 /api/auth/register`：
  - 多租户默认：要求 `X-Admin-Token` 匹配 `MIRROR_ADMIN_TOKEN`（常量时间比较）；或要求同账号有效 session + 当前密码才能改密；**不允许未认证覆盖已有密码**。
  - 首次密码由管理员 CLI/启动脚本预置；若保留自助注册，必须显式 `MIRROR_ALLOW_SELF_REGISTER=1` 且文档标明风险；对已存在账号的自助注册需旧密码/有效 session。
  - 改密后继续 `revokeAuthSessionsFor(ctx)`。
  - 建议对 `/api/auth/login` 加按账号/IP 的失败限流与日志（避免 agent 暴力尝试）。
- [ ] `server.js:2093 sessionTokenFromRequest`：可保持只读 `X-Session-Token`；若希望兼容 `Authorization: Bearer`，需确保只接受 `authSessions` 中的账户会话 token，不要把浏览器会话 HMAC token 当账户登录；更简单是修前端统一用 `X-Session-Token`。
- [ ] 账号预置：新增 `mirror-gateway/accounts/set-password.mjs`（或 `admin` CLI）调用 `new AccountStore().set(ctx, password)`；文档给出 `MIRROR_DATA_DIR` 用法；注意脚本不要启动网关、不要打印密码。
- [ ] 若 `MIRROR_REQUIRE_LOGIN=1` 且存在无密码账号，启动时打印明确提示/健康检查告警；考虑多租户模式下拒绝启动或只读拒绝（按产品决策）。
- [ ] 不要依赖 `MIRROR_AUTH_REQUIRED=1` 作为登录门（仅 user id 必填）；保持其语义或文档澄清。

### 4.2 前端（`web/js`）

- [ ] `state/identity.js`：无需改主流程；token 继续存 sessionStorage，`headers()` 继续发 `X-Session-Token`。若产品要求跨标签持久，再讨论 localStorage/HttpOnly cookie 的取舍（当前不建议为安全降级）。
- [ ] `net/api-client.js`：
  - `downloadArtifact(relPath)` 改为异步 fetch（带 `identity.headers()`，含 `X-Session-Token`），返回 blob URL；`artifact-strip.js` 已支持 Promise。
  - 处理 `setupRequired` / `PASSWORD_SETUP_REQUIRED`：401 时保留 payload 并让 app 走设置密码/管理员提示；更新 `isLoginRequiredError` 相关逻辑。
  - 顶部注释修正（token 存 sessionStorage）。
- [ ] `app.js`：
  - `api` Proxy 的 401 分支区分“登录”与“首次设密码/无密码”；无密码时不要只弹登录 sheet。
  - 若禁用自助注册，`openSetPassword` 应隐藏或改为管理员预置提示；保留单机 demo 开关。
  - 可选增加 logout（调用 `/api/auth/logout` 并清 token）。
- [ ] `components/receipt-card.js:1394-1406`：proof 回退头改用 `X-Session-Token`（或同时发送并让服务端支持；推荐统一）。
- [ ] `components/artifact-strip.js`：确认 `downloadArtifact` Promise 分支可用；如返回 blob URL，注意及时 revoke。
- [ ] 检查所有直接 `window.open`/`<a href>`/`fetch` 访问 `/api/mirror/*` 的位置（本次只发现 artifact download 与 receipt proof 两处）；后续新增消费者统一走 api-client。
- [ ] 可选：`ws-client`/WS 通道目前使用浏览器会话 token，不是账户登录 token；若要求“账户登录才能用 WS”，需要另行绑定（当前 H2 主要路径是 HTTP API，WS 已有自己的 session/control token）。

### 4.3 网络隔离 C（`mirror-gateway/agent-core/agent-runner.js`）

- [ ] `startModelProxy()`：支持 UDS 监听（每 run 短路径，<108 字节；`close()` 清理 socket）；保留 placeholder 校验、路径白名单、上游 key 注入；可选保留 TCP 给 unsafe/非沙盒模式。
- [ ] 新增沙盒内 relay 脚本（Node；如 `sandbox-uds-relay.mjs`）：监听 `127.0.0.1:<固定端口>` → 连接 `/tmp/model-proxy.sock`；启动后 exec DSH/转发信号与退出码。
- [ ] `buildDshSandboxArgs()`：
  - `--share-net` → `--unshare-net`（同步更新注释与测试）；
  - 增加 `--bind <modelProxyUds> /tmp/model-proxy.sock`；
  - 增加 relay 脚本 bind（或依赖项目根 ro-bind）；
  - 保留 MCP socket bind；确认 `/usr/local`（node）在沙盒内可读。
- [ ] spawn（`agent-runner.js:1703-1726`）：沙盒模式用 relay 启动器替换直接 `runtime.bin` 命令；`env.DEEPSEEK_BASE_URL` 和 model proxy patch baseURL 指向 `http://127.0.0.1:<relayPort>/v1`；`DEEPSEEK_API_KEY` 仍为 placeholder。
- [ ] 模型代理失败时：沙盒模式 **fail-closed**（不要走 1448-1475 的真实 key fallback；`--unshare-net` 下也连不上上游）。
- [ ] 测试：更新/新增 fake DSH 测试，断言 bwrap 参数含 `--unshare-net`、无 `--share-net`；验证沙盒内经 relay 访问 mock upstream 200、访问宿主 TCP ECONNREFUSED、MCP UDS 仍可用；真实 DSH 探针一次。
- [ ] 评估并记录副作用：agent bash 全部网络不可用；合法联网任务改走 `script_run` egress proxy；检查 DSH/MCP/浏览器工具无其他宿主 TCP 依赖。

### 4.4 测试与验证

- [ ] 隔离临时网关回归：受保护账号无 token 401、带 `X-Session-Token` 200、Bearer 401（若保持当前头）；无密码账号在 `MIRROR_REQUIRE_LOGIN=1` 下 401；register 无 admin/未登录 401/403；有 admin token 或预置后登录 200。
- [ ] 前端：用现有 `v86-h2-frontend-token-test.mjs` 扩展；浏览器/Playwright 实测登录后刷新、artifact 下载、proof 请求（若路由启用）。
- [ ] 网络：`v86-h2-uds-relay-test.mjs` 保留为可行性基线；加入实际网关的 fake DSH 测试。
- [ ] 启动检查：`MIRROR_REQUIRE_LOGIN=1`、`MIRROR_DSH_SANDBOX=on`、`MIRROR_ALLOW_SELF_REGISTER=0`；轮换 `MIRROR_TOKEN_SECRET`/`DEEPSEEK_API_KEY` 后旧 token 失效。

### 4.5 运维/文档

- [ ] 更新 `docs/SECURITY.md`、`HOST-BOUNDARY-TEST.md` 的 H2 状态与残余风险（本文件为设计稿，未改产品代码）。
- [ ] 多租户部署清单：每个账号先预置密码；`MIRROR_REQUIRE_LOGIN=1`；`MIRROR_ALLOW_SELF_REGISTER=0`；反代 TLS；轮换密钥；禁止 `MIRROR_DSH_SANDBOX=off`。
- [ ] 记录 `MIRROR_REQUIRE_LOGIN` 与管理员 token 的环境变量说明；不要把 `MIRROR_ADMIN_TOKEN` 传入 DSH 沙盒/日志。

---

## 5. 残留风险

1. **只做 A 不做 C**：agent bash 仍共享宿主网络，可访问网关的匿名端点（`/api/mirror/health`、`/api/cases`、静态页、`/api/auth/login`）以及**其他**宿主回环端口（如 45165）。虽然受保护账号的 `/api/mirror/*` 需要 token，但仍有登录暴力尝试/DoS、模型代理 placeholder 配额消耗、主机指纹等风险。C 才能从网络层阻断。
2. **register 未保护则 A/D 失效**：任何能连网关的进程可设置/覆盖任意账号密码并拿 token；这是当前代码的实测行为。必须与 A/D 同时修。
3. **无密码账号 + `requireLogin=0`**：仍开放；多租户必须 `MIRROR_REQUIRE_LOGIN=1` 并预置密码；否则 agent 直接 `X-User-Id: B` 越权。
4. **弱密码/暴力尝试**：当前 `/api/auth/login` 无失败限流；密码强度仅最小 6 位；agent 可反复尝试。建议限流、审计、强密码策略。
5. **token 存储**：账户 token 在 JS 可读的 sessionStorage；XSS 可窃取；无 HttpOnly cookie/反代鉴权时不适合公网多租户。网关重启/新标签页需重新登录；TTL 12h；无“全部登出/会话列表”。
6. **前端功能断点**：受保护账号 artifact 下载（裸 URL 无 header）和 proof 回退（Bearer）当前会 401；修好前，开启密码会让这两项功能不可用/报错。
7. **WS/匿名端点**：`/api/mirror/health` 匿名；`/api/cases` 不在 `/api/mirror/` 下不受登录门；WS 有自己的 session/control token 体系，不经过 `enforceMirrorLogin`。若这些端点含敏感信息或需账户级保护，需另行评估。
8. **C 的副作用/边界**：agent bash 完全断网可能影响合法任务；模型代理 placeholder 仍可被 agent 使用（配额风险，`SECURITY.md` 已记录）；bwrap 版本依赖（0.11.1 实测 lo UP，旧版本需回归）；`--unshare-net` 下必须 fail-closed，不能回退真实 key。
9. **MCP 通道**：MCP 子进程仍持有任务级 token 在渲染后的 patch 中，且 route allowlist/身份绑定；agent 若读到自己的 token 也只能操作本任务/会话允许路由（v82 设计），不等于跨用户，但仍需保持 route allowlist 与短 TTL。
10. **H1 关联**：`MIRROR_TOKEN_SECRET` 与 `DEEPSEEK_API_KEY` 轮换/旧 session 清理仍待完成；H1 修复后 DSH env 不再有真实 key，但历史泄露 secret 若未轮换，旧 token 风险仍在。
11. **账号删除/注册语义**：`/api/mirror/accounts/:id` 删除受登录门保护（若 requireLogin），但注册/改密逻辑改后要保证不会留下无密码/无主账号；建议管理员操作审计。
12. **IP 白名单变体**：若采用 eth0 绑定，WSL IP 变化、网络模式差异、Origin/WS 配置、Windows 侧其他进程可达，均属额外风险；不建议作为主防线。

---

## 6. 复现命令与证据

```bash
cd /home/aoi/bishe/dockerdemo
node .lead-chrome-test/v86-h2-auth-test.mjs
node .lead-chrome-test/v86-h2-frontend-token-test.mjs
node .lead-chrome-test/v86-h2-source-ip-test.mjs
node .lead-chrome-test/v86-h2-uds-relay-test.mjs
```

- `v86-h2-auth-test.mjs`：21/21 通过；输出包含每条状态码与 token 行为（不打印密码/token 以外敏感值）。临时网关端口由 OS 分配（本次 40919），未触碰 :8790。
- `v86-h2-frontend-token-test.mjs`：11/11 断言通过（Node mock 存储/identity/api-client）。
- `v86-h2-source-ip-test.mjs`：本次结果 `wslIp=172.19.242.34`；Windows→127.0.0.1 来源 `127.0.0.1`；Windows→eth0 来源 `172.19.240.1`；WSL→eth0 来源 `172.19.242.34`。
- `v86-h2-uds-relay-test.mjs`：`RELAY_LISTEN 34057`、`RELAY_HTTP 200 {"ok":true,"via":"host-uds"}`、`HOST_TCP_ERR ECONNREFUSED`、bwrap exit 0；环境 bwrap 0.11.1。
- 相关既有证据：`HOST-BOUNDARY-TEST.md`（U1/G2）、`docs/SECURITY.md`（H2 残留）、`.lead-chrome-test/v82-hostboundary-api-direct.mjs`（D1–D3 复现）。

---

## 7. 备注

- 本次**未改任何产品代码**；只新增 `H2-MITIGATION.md` 与 `.lead-chrome-test/v86-h2-*.mjs` 四个临时实验脚本。
- 实验使用临时 `MIRROR_DATA_DIR`、临时 workspace/DSH_HOME/MCP socket 和 fake manager；未读写真实 `.data`，未重启/占用 :8790。
- 工作区当前已有其他代理的未提交修改（如 `server.js`、`config.js` 等），本报告行号按当前工作区代码；合并/实施前请以最新 HEAD 复核行号。

---

## 8. v87-auth 实施记录（H2-A，2026-12-20）

实施范围（仅认证层 A/D；网络层 C 由 v87-netns 负责，本代理未改 `agent-runner.js`）：

- `mirror-gateway/config.js`：新增 `requireLogin`（`MIRROR_REQUIRE_LOGIN`，默认 false）、`allowOpenRegister`（`MIRROR_ALLOW_OPEN_REGISTER`，默认 true）、`adminToken`（`MIRROR_ADMIN_TOKEN`，不打印）。
- `mirror-gateway/server.js`：
  - `enforceMirrorLogin`：有密码账号必须有效登录 token；无密码账号默认开放；`MIRROR_REQUIRE_LOGIN=1` 时无密码也 401 `LOGIN_REQUIRED` + `hint:'SET_PASSWORD_REQUIRED'` + `setupRequired:true`；`/api/mirror/health` 匿名；`/api/auth/*` 不受门限制。
  - `sessionTokenFromRequest`：`X-Session-Token` → `Authorization: Bearer <account session token>` → `body.token`；不读取/不混用 MCP `X-Mirror-Token`。
  - `/api/auth/register` 保护：`MIRROR_ADMIN_TOKEN` 设置时要求 `X-Admin-Token` 或 `Authorization: Bearer <admin token>`（SHA-256 + timingSafeEqual）；未设 admin token 时按 `MIRROR_REQUIRE_LOGIN` / `MIRROR_ALLOW_OPEN_REGISTER` 分支（见 `docs/SECURITY.md` §6.1）。默认 demo 兼容：REQUIRE_LOGIN off + ALLOW_OPEN_REGISTER on 时保持开放（含覆盖已有密码）。设置 admin token 后即使有账号登录会话也必须带 admin token（严格按任务要求；如需“登录用户自助改密”可在后续放开）。
  - `/api/auth/login` 限流：同 `(tenant,user)` 5 次失败/5 分钟 → 429 `TOO_MANY_ATTEMPTS` + `Retry-After`（第 5 次失败即 429）；成功登录清零；内存 Map 上限 5000、按窗口清理；不涉及 register/CLI。
  - `/api/auth/me`、`/api/auth/logout` 随 `sessionTokenFromRequest` 支持 Bearer。
- `scripts/set-password.mjs`（新增，零依赖）：`--user <id> [--tenant default] [--password <pw>|--generate] [--data-dir <dir>]`；在动态 import store 前设置 `MIRROR_DATA_DIR`，通过 `AccountStore.set/verify` 写 `accounts.json`（scrypt + 文件锁 + 原子写）；`--generate` 打印生成密码，`--password` 不回显；输出 accounts.json 路径与 `POST /api/auth/login` token 提示（登录 token 只在网关内存，CLI 不签发）。
- 前端：`web/js/net/api-client.js` artifact 下载改为带 identity headers（含 `X-Session-Token`）的 fetch + Blob + Content-Disposition 文件名触发下载（浏览器返回 `{url:'',filename,size}`，非浏览器返回 blob URL）；新增 `getProof`/`verifyProof` 走 `request()`（自动带 token）；401 `LOGIN_REQUIRED` 保留 `payload`（含 hint/setupRequired）；顶部注释修正。`web/js/app.js`：proxy 对 `SET_PASSWORD_REQUIRED` 打开设置密码 sheet 并在成功后重试原请求（`promptSetPassword` 返回 Promise，取消后按账号抑制并 toast 提示），普通 `LOGIN_REQUIRED` 仍走登录 sheet；`openSetPassword` 改为包装。`web/js/i18n.js` 新增 `settings.passwordSetupHint` / `settings.passwordSetupNeeded`（中英）。
- 文档：`docs/SECURITY.md` 新增 §6「安全模式」与 §1 表格 H2-A 行；本文件新增 §8。

未改（按约束）：`mirror-gateway/agent-core/agent-runner.js`、`web/js/components/**`（`receipt-card.js`、`artifact-strip.js` 均未改）、`dsh-standalone/**`、`eval/**`；现有 tests 断言未改；未重启 :8790。

验证（2026-12-20）：

- `node .lead-chrome-test/v87-auth-test.mjs`：**49/49** 通过（隔离临时网关，动态端口；默认模式、REQUIRE_LOGIN 无 admin、REQUIRE_LOGIN + admin token、ALLOW_OPEN_REGISTER=0；CLI 预置/生成；限流 5 次/清零/账号隔离；Bearer；artifact/proof mock fetch）。
- `node tests/run-all.mjs`：**25/25** 通过（新增自包含的 `tests/v87-auth-test.mjs`；`.lead-chrome-test/v87-auth-test.mjs` 是忽略目录中的入口包装，两者均 49/49；原 24 个测试文件全部通过；详见 `tests/test-results.json`）。
- `node --check`：`server.js`、`config.js`、`scripts/set-password.mjs`、`api-client.js`、`app.js`、`i18n.js` 均通过。

给 lead 的遗留/接线：

1. proof 回退：`receipt-card.js` 未改；其原始 fetch 发 `Authorization: Bearer`，因服务端已接受 Bearer 可用；同时 api-client 已新增 `getProof`/`verifyProof`，receipt-card 会优先走 api-client（自动 X-Session-Token）。无需再改 receipt-card.js。
2. artifact：`artifact-strip.js` 未改，它已支持 Promise/对象返回（`url && typeof url === 'object' ? url.url : url`）；api-client 在浏览器触发下载并返回 `{url:''}`，window.open 成为 no-op；若后续要改 artifact-strip 可自行 revoke/展示文件名。
3. 网络层 C（`--unshare-net` + 模型代理 UDS relay）由 v87-netns 负责；`MIRROR_REQUIRE_LOGIN` 默认 off、`MIRROR_ALLOW_OPEN_REGISTER` 默认 on 是为兼容 demo，多租户部署务必按 `docs/SECURITY.md` §6.2 设置。
4. 安全模式启动日志/health 暂未打印 requireLogin 状态（任务未要求；health 字段未改）；`MIRROR_ADMIN_TOKEN` 已确认不进入 `buildDshEnv`（H1 白名单）。
5. 前端未构建/未重启 8790；静态 JS 由网关直接服务，浏览器需刷新加载新 `api-client.js`/`app.js`/`i18n.js`。
