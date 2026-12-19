# mirror-gateway（子代理 B）

零运行时 npm 依赖的 chrome-screen-mirror 网关：静态托管 `../web/`、REST API、
`/ws/mirror/:sessionId` WebSocket 推流，以及 **v2.0 三态真实浏览器运行时**
（`docker` / `local-chrome` / `local-fallback`）。Node.js >= 24，原生 ESM，
无需 `npm install` 即可启动。

> **路径与配置（v68-portable）**：路径/端口/开关的唯一来源是 `config.js`（默认值从模块位置推导，不依赖 cwd）。`MIRROR_ROOT` / `MIRROR_DATA_DIR` / `MIRROR_WORKSPACES_ROOT` / `MIRROR_PORT` / `MIRROR_HOST` / `MIRROR_SERVE_WEB` 等覆盖默认值；旧变量名（`PORT` / `HOST` / `WEB_ROOT` / `DSH_HOME`）在对应 `MIRROR_*` 未设置时兼容。完整 env 表与独立运行步骤见 `../PORTABILITY.md`，内核嵌入 API（`startKernel` / `kernel.js`）见 `../KERNEL.md`。`MIRROR_SERVE_WEB=0` 可只启动 API 内核（不托管 `web/`）。

> Docker 状态（lead 已实测更新）：系统级 Docker Engine 29.1.3 已安装可用，`docker compose version` 为 2.40.3，hello-world（docker.1ms.run 镜像源）真实通过。网关按真实 `docker info` 决定模式：非 root 网关进程能看到 Docker 时优先 `mode:"docker"`；`docker info` 因 socket 权限失败但本地 Chromium 可用时进入 `mode:"local-chrome"`。当前 WSL 用户直接执行 `docker info` 会遇到 `/var/run/docker.sock` permission denied（lead 用 sudo 验证通过），因此普通用户网关在此环境实际会走 local-chrome；请按部署身份决定 socket 权限/用户组。Docker 镜像构建与容器路径由 lead/E 继续验证。

## 启动

```bash
cd mirror-gateway
node server.js            # 默认 127.0.0.1:8790
# 或指定端口/静态根
MIRROR_PORT=8790 MIRROR_HOST=127.0.0.1 WEB_ROOT=/abs/path/to/web node server.js
```

无构建步骤、无依赖。`GET /api/mirror/health` 可快速确认当前模式。

## 文件

| 文件 | 作用 |
|---|---|
| `server.js` | HTTP 入口：静态文件、全部 REST、`/internal/bridge/events`、WS 装配、生命周期 |
| `runtime-manager.js` | v2.0 统一会话层：三态运行时选择与 manager 路由 |
| `local-chrome-manager.js` | v2.0 本地真实 Chromium：探测/独立 Profile/Xvfb/CDP/进程组清理/TTL |
| `docker-probe.js` | 启动及每 10 秒执行 `docker info`，缓存 10 秒，`getDockerStatus()` |
| `container-manager.js` | Docker 会话：克隆 `chrome-node`、孤儿清理、TTL 回收、CDP 端口分配 |
| `auth.js` | HMAC-SHA256 短期 token（默认 300 秒）、续期、常量时间比较、Origin 白名单 |
| `input-validator.js` | URL/SSRF、坐标 Clamp、文本 512、每会话 120 条/秒限流 |
| `ws-codec.js` | 原生 RFC 6455 帧编解码（文本/二进制/分片/ping/pong/close/掩码） |
| `ws-server.js` | WS 握手、Origin/Token 鉴权、C→S 消息分发、S→C 广播 |
| `cdp-client.js` | 自实现 WebSocket 客户端连接 CDP，请求/响应/事件 |
| `screencast-session.js` | `Page.startScreencast`、16 字节头、背压、质量档位、输入转发 |
| `quality.js` | 质量档位与 viewport/quality 校验 |
| `cases.js` | 三个内置案例（与 CONTRACTS.md §3 一致） |
| `bridge-client.js` | 可选 bridge HTTP 客户端（health/register/control/approval/tasks） |
| `approval-store.js` | 审批本地登记、404/409/L2 403、并发防连击 |
| `logger.js` | 结构化日志（不打印 token/密钥） |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `MIRROR_HOST` / `HOST` | `127.0.0.1` | 监听地址；compose 设 `HOST=0.0.0.0`（宿主侧仍由 compose 限制为 127.0.0.1:8790） |
| `MIRROR_PORT` / `PORT` | `8790` | 监听端口 |
| `MIRROR_ROOT` | 由 `config.js` 位置推导的仓库根 | DSH / MCP / web / workspaces 默认路径的根 |
| `MIRROR_DATA_DIR` | `<mirror-gateway>/.data` | gateway stores 数据目录（与现有 store 默认一致） |
| `MIRROR_CONNECTOR_DIR` | 未设置（跟随 `MIRROR_DATA_DIR`） | 连接器 patch 目录（可选；`connectors/doctor.js` 也按此顺序读取） |
| `MIRROR_WORKSPACES_ROOT` | `<MIRROR_ROOT>/.agent-workspaces` | 每 `tenant/user/conversation` 的 agent 工作区根 |
| `MIRROR_DSH_HOME` | `<MIRROR_ROOT>/dsh-standalone/.dsh-home` | DSH 家目录（旧名 `DSH_HOME` 仅在位于 `MIRROR_ROOT` 内时生效） |
| `MIRROR_SERVE_WEB` | `1` | `0/false/off/no` = 只提供 API，不托管 `web/` |
| `MIRROR_WEB_ROOT` / `WEB_ROOT` | `<MIRROR_ROOT>/web` | 静态根；镜像内为 `/app/web` |
| `MIRROR_TOKEN_SECRET` | 进程内随机 32 字节 | token HMAC 密钥；缺失时随机生成并记录“已生成”，不打印密钥；重启后旧 token 失效 |
| `MIRROR_TOKEN_TTL_SEC` | `300` | token 有效期（30–3600 秒） |
| `MIRROR_ALLOWED_ORIGINS` | 仅 `http://127.0.0.1:8790`、`http://localhost:8790` | 逗号分隔的额外 WS Origin |
| `MIRROR_MAX_SESSIONS` / `MAX_SESSIONS` | `3` | 并发会话上限 |
| `DETACHED_TTL_SEC` | `120` | 无 WS 连接存活时间 |
| `IDLE_TTL_SEC` | `600` | 有 WS 连接但无输入时间（人工接管期间暂停） |
| `MAX_SESSION_TTL_SEC` | `3600` | 会话最大寿命（不可暂停） |
| `MIRROR_CHROME_IMAGE` / `CHROME_IMAGE` | `dockerdemo/chrome-node:latest` | Docker 模式克隆镜像 |
| `MIRROR_DOCKER_NETWORK` / `DOCKER_NETWORK` | `muse_internal` | 克隆主网络（内部网络，网关可访问） |
| `MIRROR_DOCKER_EGRESS_NETWORK` | `chrome_egress` | 额外接入的出口网络；设为空可关闭 |
| `MIRROR_GATEWAY_IN_DOCKER` | 未设置 | `1` 时 CDP 走容器内网 IP:9222；否则走宿主回环 `127.0.0.1:<port>` |
| `MIRROR_CDP_CONNECT_MODE` | 自动 | 显式 `host` / `network`；容器内默认 `network`（`/.dockerenv` 或上面的变量） |
| `MIRROR_CDP_PORT_MIN/MAX` | `19222`/`19299` | 动态 CDP 回环端口范围（Docker/local-chrome 共用） |
| `MIRROR_CDP_READY_TIMEOUT_MS` | `30000` | 等待 CDP `/json/version` 就绪 |
| `CHROME_PATH` | 自动探测 | local-chrome 首选路径；之后依次为 `<MIRROR_PLAYWRIGHT_ROOT>/chromium-*/chrome-linux64/chrome`（取最新）、PATH `chromium`/`chromium-browser`/`google-chrome`/`google-chrome-stable`。`MIRROR_PLAYWRIGHT_ROOT` 默认 `~/.cache/ms-playwright`（见 `../PORTABILITY.md` §2） |
| `MIRROR_PROFILE_ROOT` | `/tmp/muse-profiles` | 本地会话 Profile 根目录；每会话 `/tmp/muse-profiles/<sessionId>` |
| `MIRROR_XVFB_DISPLAY_MIN/MAX` | `100`/`199` | Xvfb 显示号范围；显示号/锁被占用会自动跳过 |
| `MIRROR_XVFB_READY_TIMEOUT_MS` | `5000` | 等待 X socket / lock 出现 |
| `MIRROR_LOCAL_HEADLESS` | `0` | `1` 强制 `--headless=new`；默认优先 Xvfb 有头，失败自动回退 headless |
| `MIRROR_REAPER_INTERVAL_MS` | `5000` | 会话 TTL 回收扫描间隔 |
| `MIRROR_CONTAINER_PREFIX` | `mirror-chrome` | 克隆容器名前缀（最终名为 `<prefix>-<sessionId>`） |
| `MIRROR_CONTAINER_HARDENING` | 开 | `0` 关闭 `--cap-drop ALL --security-opt no-new-privileges --shm-size 1g --pids-limit 256 --memory 2g` |
| `SEED_PROFILE_HOST_DIR` / `MIRROR_SEED_PROFILE_DIR` | 未设置 | 非空目录时给克隆加 `-v <abs>:/seed/profile:ro` |
| `BRIDGE_URL` | `http://127.0.0.1:18791` | 可选 bridge 地址；`off` 禁用 |
| `MIRROR_BRIDGE_TOKEN` | 未设置 | 若设置：网关调用 bridge 带 `Authorization: Bearer`；`/internal/bridge/events` 也要求同一 token |
| `MIRROR_DEBUG` / `DEBUG` | 未设置 | `1` 输出 debug 日志 |

seed profile 解析顺序：`SEED_PROFILE_HOST_DIR`、`MIRROR_SEED_PROFILE_DIR`、项目根
`docker/chrome-node/seed-profile`、`/app/docker/chrome-node/seed-profile`；目录存在且
非空才挂载。compose 场景下若以上都不存在，首次创建会话时会 `docker inspect` 正在运行
的 `com.docker.compose.service=chrome-node` 容器，复用其 `/seed/profile` 挂载源。

## REST 契约实现

所有 JSON 响应 `Content-Type: application/json; charset=utf-8`；未知 API 404 JSON；
已知路径方法不支持 405 JSON + `Allow`。未知静态资源 404 JSON。

- `GET /api/mirror/health`：v2.0 三态形状 `{ok,dockerAvailable,mode,browserAvailable,chromePath,reason,activeSessions,maxSessions,dshReady,timestamp}`。Docker 与本地 Chromium 都真实探测；`dshReady` 仅在 Docker 可用且 bridge `/healthz` 返回 `ok:true,dockerAvailable:true` 时为 true，否则 false。
- `GET /api/cases`：三个案例。
- `GET /api/mirror/sessions`：`{sessions:[{sessionId,status,runtime,createdAt,expiresAt,viewport,quality}]}`。
- `POST /api/mirror/sessions`：先校验 viewport（640–1920 × 480–1200）和 quality（custom 必须 10–100 整数），再校验 `initialUrl` 的 SSRF。三态行为：
  - `docker`：克隆 `chrome-node` 容器，201 响应含 `runtime:"docker"`、`browserAvailable:true`、短期 token、wsPath；
  - `local-chrome`：真实启动独立 Chromium + Xvfb/headless + 独立 Profile + CDP 端口，201 响应含 `runtime:"local-chrome"`、`browserAvailable:true`、短期 token、wsPath；
  - `local-fallback`：只有两者都不可用时返回 503 `{ok:false,error:"BROWSER_UNAVAILABLE",mode:"local-fallback",reason,message}`，不创建任何虚假 session。
- `POST /api/mirror/sessions/:id/navigate`、`/token`、`DELETE /api/mirror/sessions/:id`、
  `/control`：均要求 `Authorization: Bearer <token>`，token 绑定 sessionId。
  - 401 `UNAUTHORIZED`；过期 401 `TOKEN_EXPIRED`；会话不存在 404。
  - `DELETE` 不存在返回 **404**（实现固定，写于此）；成功 `{ok:true,sessionId,status:"closed"}`。local-chrome 会话会真实杀掉 Chromium/Xvfb 进程组、删除 `/tmp/muse-profiles/<sessionId>` 并释放 CDP 端口；docker 会话会 `docker rm -f` 克隆容器。
  - `/control`：v2.0 必须本地生效（设置 owner、更新 controlChangedAt、暂停/恢复 idle TTL、广播 `control.changed`），**不依赖 bridge**；bridge 已配置且会话为 docker 时 best-effort 转发，bridge 不可达不返回 503。仍要求 Bearer token。
  - `/token` 续期 5 分钟；旧 token 在有效期内继续可用。
- `POST /api/mirror/approvals/:id`：见下节。
- `POST /api/mirror/tasks`：prompt 非空且 ≤2000 字符，caseId 必须是三个案例之一。v2.0 不再返回 preview 任务。
  - `local-chrome` / `docker`：真实创建或复用浏览器会话，返回 `202 {ok:true,mode,taskId,sessionId,status:"queued",wsPath,token,tokenExpiresAt,viewport,quality}`；传了已存在的 sessionId 时复用它（不重复克隆），否则新建真实会话。前端拿到 `sessionId/token/wsPath` 后立即连接 WS 显示真实画面。
  - `local-fallback`：`503 {ok:false,error:"BROWSER_UNAVAILABLE",mode:"local-fallback",reason,message}`。
  - 响应中不包含任何虚构票价、余票、房态或第三方网站结果。

### 审批语义

- 网关从 bridge 的 `approval.required` 事件登记本地审批；`approval.decided` 更新本地状态。
- 未知审批：bridge 不可达且本地无记录 → **404** `APPROVAL_NOT_FOUND`；本地已登记但
  bridge 不可达 → 503 `BRIDGE_UNAVAILABLE`（不记录决定）。
- L1 已决/重放 → 409 `APPROVAL_ALREADY_DECIDED`；并发双击串行化，第二次 409。
- L2：`approval.required` 的 `status:"denied"` / `approvable:false` 记为策略拒绝；
  任何 decision → 403 `L2_POLICY_DENY`（不转发、不放行）。
- bridge 返回 403/409/410 时按真实状态映射；`scope` 默认 `once`，deny 忽略 scope 并归一化为 `once`。
- 成功响应严格为 `{ok:true,approvalId,decision,scope}`。

### bridge 集成（可选；v2.0 控制面不依赖 bridge）

v2.0 中 `local-chrome` 会话完全本地运行；`/control` 本地生效，bridge 未启动或不可达不影响接管/交回。bridge 仅用于事件广播/审批/Docker 任务编排增强。

`bridge-client.js` 按 C 已确认的接口调用：

- `GET /healthz`（dshReady）
- `POST /api/sessions/register`：Docker 会话创建成功后 best-effort 登记为 external；local-chrome 会话不登记；失败不阻塞 201。
- `POST /control`：Docker 会话 best-effort 转发（带 `registerIfMissing:true`）；local-chrome 会话不转发。无论 bridge 状态如何，gateway 本地 control 已生效。
- `POST /approvals/:approvalId` body `{decision, scope, reason}`
- `POST /tasks` body `{prompt, caseId?, sessionId?, quality?, customQuality?, external?}`

事件入口：`POST /internal/bridge/events`。接受 C 的推送信封
`{type, data, ts, source, seq}`，也接受 `{sessionId, events:[...]}` / `{event:{...}}`。
若设置 `MIRROR_BRIDGE_TOKEN` 则要求 `Authorization: Bearer <token>`（或
`X-Mirror-Bridge-Token`）。`approval.required` 登记审批；事件按 `data.sessionId` /
`data.taskId` / 信封 sessionId 路由到网关 WS 会话（任务创建时也会建立 bridge taskId →
网关 sessionId 的映射）。`agent.phase`、`chat.message`、`task.step`、`activity.log`、
`control.changed`、`approval.required`、`approval.decided` 原样转发；其余 bridge
生命周期事件（task.*、health.degraded 等）映射为契约的 `status` 消息。

C 的 SSE（`GET /api/events`）不消费；默认使用 C 的 push。若 bridge 未配置
`GATEWAY_URL`，可改用其 SSE 或配置 `GATEWAY_URL=http://127.0.0.1:8790`（宿主 bridge
可访问 compose 映射的宿主回环 8790）。

## WebSocket 协议

`/ws/mirror/:sessionId`。

- 握手：校验 `Sec-WebSocket-Version: 13`、`Sec-WebSocket-Key`、Origin。
  Origin 仅允许回环默认来源与 `MIRROR_ALLOWED_ORIGINS`；不匹配在升级阶段 **403**。
  会话不存在/已关闭 → 升级阶段 **404**。
- 子协议：读取 `Sec-WebSocket-Protocol: mirror-v1, bearer.<token>`，协商返回
  `mirror-v1`；也支持 `Authorization: Bearer`（非浏览器客户端）。没有 token 时连接后
  5 秒内发送 `{type:"auth", token}`；超时/失败发送 `error` 后以 **4401** 关闭。
- token 校验：HMAC、绑定 sessionId、5 分钟有效；无效/过期/错会话分别 `UNAUTHORIZED`/
  `TOKEN_EXPIRED` + 4401。同一会话只允许一个活跃浏览器视图，第二个连接 `SESSION_BUSY` + 4409。
- 文本 JSON 消息：`ping`、`set_quality`、`mouse`、`key`、`text`、`navigate`、`auth`。
  未知消息、非法 JSON、二进制消息均返回 `error`，不崩溃；非法 `set_quality` 不断连接。
- 输入限流：`mouse`/`key`/`text`/`navigate` 每会话 120 条/秒，超出丢弃并（节流地）
  发送 `error {code:"RATE_LIMITED"}`。坐标 Clamp 到 `[0,1]` 再乘当前 CDP 视口；
  文本 ≤512 字符；导航与 REST 共用同一 SSRF 校验；中文通过 `Input.insertText`。
- 键盘 modifiers 位掩码 Alt=1/Ctrl=2/Meta=4/Shift=8。
- 鼠标事件映射 `Input.dispatchMouseEvent`：move/down/up/click/wheel（`mouseWheel` 使用
  `deltaX/deltaY`）；click = pressed + released。

### 二进制帧（S→C）

16 字节大端头 + 原始 JPEG：

| 偏移 | 长度 | 字段 |
|---|---|---|
| 0 | 1 | 版本 `0x01` |
| 1 | 1 | codec `0x01 = JPEG` |
| 2 | 2 | uint16 width |
| 4 | 2 | uint16 height |
| 6 | 4 | uint32 frameSeq（从 1 递增） |
| 10 | 6 | uint48 Unix 毫秒时间戳 |

- 每个 `Page.screencastFrame` 都 ACK；`ws.bufferedAmount >= 512KB` 时丢弃该帧、不递增
  frameSeq、延迟 100ms 再 ACK。帧序号只在真正发送时递增。
- 质量：`low` q45 / 960×600 / everyNthFrame=3；`normal` q70 / 创建时 viewport（默认
  1280×800）/ n=1；`high` q88 / 1440×900 / n=1；`custom` q10–100，尺寸沿用当前档位
  （normal 时即创建时 viewport）。切换会 `Emulation.setDeviceMetricsOverride` +
  `Page.stopScreencast/startScreencast`，失败回滚到上一档。
- `hello` 在开始推流前发送；`status` 在质量切换后发送 `detail`。

### S→C JSON

`hello`、`status`、`agent.phase`、`chat.message`、`task.step`、`approval.required`、
`activity.log`、`control.changed`、`error`、`pong`（以及 bridge 的 `approval.decided`）。
`hello.mode` 为 `docker`。`pong` 回显请求的 `ts` 到 `echo`。

## 运行时：`local-chrome`（Docker 不可用时的真实回退）

自动探测顺序：`CHROME_PATH` → `<MIRROR_PLAYWRIGHT_ROOT>/chromium-*/chrome-linux64/chrome`（取最新）→ PATH `chromium` / `chromium-browser` / `google-chrome` / `google-chrome-stable`。每个会话：

- 独立 Chromium 子进程（`--user-data-dir=/tmp/muse-profiles/<sessionId>`）、独立回环 CDP 端口 19222–19299、`--remote-allow-origins=*`、`--no-sandbox`、`--disable-dev-shm-usage` 等实测参数；
- 默认优先 Xvfb 有头模式：独立显示号 `:100–:199`，等待 X socket/lock 后设置 `DISPLAY`；Xvfb 不可用或启动失败自动回退 `--headless=new`；
- 复用 `cdp-client.js` / `screencast-session.js`，真实 `Page.startScreencast` 推 JPEG；鼠标/滚轮/`key`/中文 `text`(`Input.insertText`)/`navigate`/`set_quality` 均为真实 CDP 调用；
- `DELETE` 或 TTL 到期：对 Chromium/Xvfb 进程组 SIGTERM→SIGKILL、删除 `/tmp/muse-profiles/<sessionId>`、释放显示号与 CDP 端口；启动失败也清理进程/Profile；
- 真实 WS 输入消息形状：`{type:"mouse",event:"wheel",x,y,deltaY}`（滚轮必须嵌套在 `mouse` 中；单独 `{type:"wheel"}` 会返回 `UNKNOWN_MESSAGE`）、`{type:"mouse",event:"click"...}`、`{type:"key",event:"press"...}`、`{type:"text",text:"中文"}`、`{type:"navigate",url}`、`{type:"set_quality",quality}`。

Docker 可用时优先 Docker 模式；Docker 不可用而本地 Chromium 可用时自动 local-chrome；两者都不可用才 local-fallback。当前 Docker Engine 已由 lead 实测可用（29.1.3 / compose 2.40.3 / hello-world 通过），但普通 WSL 用户 `docker info` 对 `/var/run/docker.sock` 为 permission denied，因此普通用户网关会优先真实 `local-chrome`；若 gateway 以可访问 docker.sock 的身份运行，则 `docker info` 成功时优先 `mode:"docker"`。

## Docker 会话管理（保留路径）

- 仅当 `docker info` 成功才选择 Docker 模式；普通用户 `docker info` 因 socket 权限失败且本地 Chromium 可用时返回真实 `local-chrome` 模式（不是降级演示）。Docker daemon 现已由 lead 实测可用；lead/E 决定 gateway 运行身份/socket 权限后，Docker 成功探测即优先 Docker 路径。
- `docker run -d --name mirror-chrome-<id> --label managed_by=mirror-gateway
  --label mirror.session_id=<id> --network <network> -p 127.0.0.1:<port>:9222 ... <image>`；
  端口范围 19222–19299，绝不 `-p 9222:9222` 暴露公网。容器另接入出口网络
  （`chrome_egress`）用于访问公网页面；SSRF 在网关层拦截。
- 启动时（以及首次可用时）按标签清理孤儿容器；只要本进程已有会话或正在创建，就不清理，
  避免 daemon 重启误杀活跃容器。
- CDP 连接：宿主直跑用 `127.0.0.1:<宿主端口>`；compose 网关容器（`MIRROR_GATEWAY_IN_DOCKER=1`）
  用克隆容器在 `muse_internal` 上的 IP:9222（经 A 的 socat 转发）。
- TTL：创建后 120 秒无 WS 连接回收；有 WS 但 600 秒无输入回收（owner=human 时暂停）；
  3600 秒硬上限。回收/删除会 `docker rm -f` 并关闭 WS。
- 初始 URL：创建时用短连接 CDP 执行 `Page.navigate`；失败则清理容器并返回
  `SESSION_CREATE_FAILED`。
- `DELETE` 时容器删除失败返回 500 `CONTAINER_REMOVE_FAILED`（session 已从内存移除，
  容器可能泄漏并记录错误），不谎报成功。

## Docker 镜像与 compose 集成

`Dockerfile` 基于 `node:24-bookworm-slim`，安装 `docker.io` 提供 CLI，零 npm 依赖。
构建上下文按 A 的 compose 为 `./mirror-gateway`，因此镜像内只包含网关代码；镜像布局为
`/app/mirror-gateway/*`、`/app/web`（`WEB_ROOT`）。compose 已通过
`./web:/app/web:ro` 只读挂载 `web/` 并设置 `WEB_ROOT=/app/web`；宿主直跑已用真实
`web/index.html` 验证 `/`、`/index.html` 与静态资源均 200；Docker daemon 已可用，容器内该挂载的实际 compose 行为由 lead/E 继续验证。
容器以 root 运行以便访问挂载的 `/var/run/docker.sock`；compose 已做 127.0.0.1 端口限制。

compose 环境变量已对齐：`HOST/PORT`、`MIRROR_CHROME_IMAGE`、`MIRROR_DOCKER_NETWORK`、
`MIRROR_DOCKER_EGRESS_NETWORK`、`MIRROR_GATEWAY_IN_DOCKER`、`MIRROR_TOKEN_TTL_SEC`、
`MIRROR_ALLOWED_ORIGINS`、`IDLE_TTL_SEC`、`MAX_SESSIONS`、`DETACHED_TTL_SEC`、
`MAX_SESSION_TTL_SEC`、`BRIDGE_URL`。compose 未向 gateway 传
`SEED_PROFILE_HOST_DIR`；网关会尝试从运行中的 chrome-node 服务挂载源发现 seed，否则
clone 使用干净 profile。若希望可靠使用 seed，建议给 gateway 增加
`SEED_PROFILE_HOST_DIR`（宿主绝对路径）。

## 安全与降级

- Token 使用 `crypto.timingSafeEqual`；密钥不落日志。Origin 校验防 CSWSH。
- SSRF：仅 http/https；拦截 localhost、`.local/.internal`、IPv4 私网/RFC1918/链路本地/
  CGNAT/元数据 IP、IPv6 回环/ULA/链路本地/多播、IPv4-mapped、NAT64、6to4 私有嵌入；
  URL 解析器会规范化十进制/十六进制/八进制 IPv4，随后按 IP 拦截；DNS 解析所有结果并
  逐一校验（仍存在浏览器二次解析的 DNS rebinding 残余风险，已按契约做到解析结果拦截）。
- 静态文件防目录穿越（resolve + realpath 双重检查，禁止 symlink 逃逸）；正确 MIME。
- 无浏览器可用：health 明确 `local-fallback`、不创建 session、任务 503 `BROWSER_UNAVAILABLE`；只有真实 local-chrome/Docker 会话才显示运行态，绝不生成虚构票价/房态/余票。
- 进程级 `unhandledRejection` / `uncaughtException` 记录日志；每个 WS 消息/帧处理有
  try/catch，不让错误崩进程。

## 自检（本机实际执行）

- `for f in *.js; do node --check "$f"; done`：全部通过（含 v2.0 新增 `runtime-manager.js`、`local-chrome-manager.js`）。
- v2.0 local-chrome 真机验收（Docker 安装前，真实 Chromium 159 + Xvfb，非 mock）：
  - health：`dockerAvailable:false, mode:"local-chrome", browserAvailable:true, chromePath:<MIRROR_PLAYWRIGHT_ROOT>/chromium-1255/chrome-linux64/chrome, reason:null, dshReady:false`。
  - `POST /api/mirror/sessions` → 201，返回 `runtime:"local-chrome"`；实际启动耗时约 0.6–1.2 秒，独立 `chromePid`、`xvfbPid`、display `:100`、CDP 19222、Profile `/tmp/muse-profiles/<sessionId>`。
  - WS：`Sec-WebSocket-Protocol` 协商 `mirror-v1`，hello.mode=`local-chrome`；收到多帧真实 JPEG（16B 头 version=1/codec=1；1280×800；frameSeq 从 1 递增；SOI=`ffd8`；实测单帧约 5–40KB）。
  - 真实 `Page.startScreencast` 动态画质：low→960×600/q45/everyNthFrame=3，high→1440×900/q88，custom q60→沿用 1440×900，normal→1280×800/q70；每档均收到匹配分辨率的真实 JPEG 帧。
  - REST navigate `https://example.com` → 200；CDP `Runtime.evaluate` 读到 `document.title="Example Domain"`、`location.href="https://example.com/"`。
  - 真实输入：`mouse` click（`clickCount=1`）、`mouse/wheel` (`deltaY=600` → `window.scrollY=600`)、`key` press、`text` 中文（`Input.insertText` 得到 `a中文输入测试`）；无 `error` 消息、无进程崩溃。
  - `/control` human→agent 均 200，bridge 未运行时本地 control 仍成功并广播 `control.changed`。
  - `POST /api/mirror/tasks` 复用已有 session 与新建真实 local-chrome 会话均 202，含 `sessionId/token/wsPath/status:"queued"`。
  - `DELETE`：`chromeGone:true, xvfbGone:true, profileGone:true, displayCleaned:true, cleanupOk:true`；进程消失、Profile 删除、CDP 端口释放、display lock 清理。
  - 测试后 8790 无监听、无残留 node server.js / chrome / Xvfb :10x 测试进程；临时 `.tmp` 脚本已删除。
- v1.x 单元/协议自检（曾实际执行）：token 签发/过期/篡改/错会话/Origin；SSRF 与 IPv4 十进制/十六进制/八进制绕过、IPv6、元数据、DNS；WS 帧编解码/分片/掩码/16 字节头；审批 404/409/L2 403/并发重放；BridgeClient 路径；静态 MIME 与目录穿越 404。
- Docker 模式：lead 已实测系统 Docker Engine 可用；镜像构建、`docker compose up`、克隆容器/CDP 路径由 lead/E 继续验证。本网关保留 Docker 路径但本轮不自行构建镜像。

## 已知限制 / 待联调

1. Docker daemon 已由 lead 实测可用；普通 WSL 用户需加入 docker 组或以可访问 `/var/run/docker.sock` 的身份运行 gateway 才能走 Docker 模式。镜像构建、`docker compose up`（含 `./web:/app/web:ro` 挂载与 `WEB_ROOT=/app/web`）、克隆容器/CDP 路径由 lead/E 继续验证；网关按 `docker info` 真实结果选择模式。
2. local-chrome 真机路径已按 v2.0 实测通过；Docker 模式容器路径本轮未由我构建/启动，待 lead/E 验证，未伪造任何结果。
3. bridge 的 SSE 未被消费（使用 push）；如 bridge 无法 push，可配置其 `GATEWAY_URL`。v2.0 中 `/control` 已不依赖 bridge。
4. `/api/mirror/tasks` v2.0 直接创建/复用真实会话并返回 token/wsPath；不再生成 preview 任务。bridge 任务租约仅用于事件/审批增强。
5. 单会话单浏览器视图（第二个 WS 连接 4409）；多标签同时观看需后续扩展。
