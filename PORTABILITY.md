# 内核可拆离与可移植性（PORTABILITY.md）

> v68-portable。目标：**agent 内核不依赖仓库的绝对路径、不依赖产品壳 `web/`、可在别的 cwd / 目录 / 容器里独立启动**。
> 接口契约仍以 `CONTRACTS.md` 为准；内核嵌入 API 见 `KERNEL.md`；启动与运行说明见 `README.md`。

## 1. 内核边界

| 归属 | 内容 |
|---|---|
| **内核（可独立运行）** | `mirror-gateway/agent-core/`（DSH 大脑、事件流、MCP patch 模板） + `sandbox/` + 各数据 stores（`memory/`、`skills/`、`library/`、`knowledge/`、`uploads/`、`scheduler/`、`share/`、`goals/`、`usage/`、`identity/`、`inbox/`、`artifacts/`、`task-control/`、`plan/`、`compaction/`、`receipt/`、`feedback/`、`notes/`、`grader/`、`connectors/`、`accounts/`、`tenant/`） + 任务引擎（`server.js` 的 `runTaskInBackground` / `startAgentTask`） + `knowledge` / `grader` / `receipts` + `ws-server.js` + REST API（`/api/mirror/*`、`/api/cases`、`/api/auth/*`、`/internal/*`） + 浏览器运行时（`local-chrome-manager.js` / `container-manager.js` / `runtime-manager.js`） |
| **产品壳（可选）** | `web/`（静态 HTML/CSS/ES Modules）+ demo 账号 / demo UI 脚本。通过 `MIRROR_WEB_ROOT` 挂载，或设 `MIRROR_SERVE_WEB=0` 完全关闭。 |
| **外部依赖（可配置路径）** | DSH 运行时（`MIRROR_DSH_BIN` / `MIRROR_DSH_HOME`）、模型密钥文件（`MIRROR_MODEL_ENV`）、MCP browser server（`MIRROR_MCP_BROWSER_SERVER`）、Node（`MIRROR_NODE_BIN`）、Chromium（`CHROME_PATH` / `MIRROR_PLAYWRIGHT_ROOT`）。 |

`server.js` 是 HTTP/WS 服务实现；`kernel.js` 是「只启动内核」的可嵌入入口（`startKernel(options)`）。两者共用同一套 `config.js`。`server.js` 导入即自动启动（保持旧用法兼容）；`kernel.js` 先应用 options 到环境，再动态导入 `server.js`。

## 2. 配置（`mirror-gateway/config.js`）

所有默认值从**模块位置**推导（`mirror-gateway/` 的上一级即仓库根），不依赖 cwd，也不再有用户主目录或 `/opt/node-...` 的硬编码。`MIRROR_*` 优先，旧变量名在未设置新名时仍被接受。

| 环境变量 | 旧名兼容 | 默认值 | 说明 |
|---|---|---|---|
| `MIRROR_ROOT` | — | 由 `config.js` 位置推导的仓库根 | DSH / MCP / web / workspaces 默认路径的根 |
| `MIRROR_DATA_DIR` | — | `<mirror-gateway>/.data` | gateway stores 数据目录（与现有 store 默认一致）；换根时请显式设置 |
| `MIRROR_CONNECTOR_DIR` | — | 未设置（与数据目录相同） | 连接器 patch 目录（可选） |
| `MIRROR_WORKSPACES_ROOT` | `MIRROR_WORKSPACES_DIR`（别名） | `<MIRROR_ROOT>/.agent-workspaces` | 每 `tenant/user/conversation` 的 agent 工作区根；uploads / artifacts / knowledge 共用 |
| `MIRROR_DSH_HOME` | `DSH_HOME` | `<MIRROR_ROOT>/dsh-standalone/.dsh-home` | DSH 家目录（sessions、临时 patch、交付状态）。**安全护栏**：`DSH_HOME` 仅在位于 `MIRROR_ROOT` 内时生效；外部路径会被忽略并回退默认（防止继承宿主 `~/.dsh` 泄漏），外部 DSH home 请用 `MIRROR_DSH_HOME` |
| `MIRROR_DSH_BIN` | — | `<MIRROR_ROOT>/dsh-standalone/.dsh-runtime/node_modules/.bin/dsh` | DSH 可执行文件；显式设置时优先级最高（高于指针）；测试可指向 fake DSH |
| `MIRROR_DSH_RUNTIME_DIR` | — | `<MIRROR_ROOT>/dsh-standalone/.dsh-runtimes` | 版本化 DSH 运行时目录：`<version>/node_modules/.bin/dsh`；`update-dsh.mjs` 的安装目标 |
| `MIRROR_DSH_RUNTIME_POINTER` | — | `<MIRROR_ROOT>/dsh-standalone/.dsh-runtime.json` | 运行时指针文件（`current` / `previous` / `updatedAt` / `bin`）；网关在每次 spawn 时读取 |
| `MIRROR_MODEL_ENV` | — | `<MIRROR_ROOT>/dsh-standalone/config/model.env` | 模型密钥 / baseURL（不打印、不入库） |
| `MIRROR_MCP_BROWSER_SERVER` | — | `<MIRROR_ROOT>/dsh-standalone/mcp-browser/server.js` | 生成 MCP patch 时的 server.js 路径 |
| `MIRROR_NODE_BIN` | — | `process.execPath` | 生成 MCP patch 时的 node 路径；也可写 `node` 走 PATH |
| `CHROME_PATH` | — | 未设置（自动探测） | 首选 Chrome 可执行文件 |
| `MIRROR_PLAYWRIGHT_ROOT` | — | `~/.cache/ms-playwright` | Playwright Chromium 缓存根（`chromium-*/chrome-linux64/chrome`） |
| `MIRROR_PORT` | `PORT` | `8790` | 监听端口 |
| `MIRROR_HOST` | `HOST` | `127.0.0.1` | 监听地址 |
| `MIRROR_WEB_ROOT` | `WEB_ROOT` | `<MIRROR_ROOT>/web` | 静态前端目录（可选） |
| `MIRROR_SERVE_WEB` | — | `1` | `0/false/off/no` = 关闭静态托管，只提供 API；目录不存在时静态请求诚实 404，API 仍启动 |
| `MIRROR_TASK_TIMEOUT_MS` | — | `600000` | 任务硬超时（runner 与 gateway 共用） |
| `MIRROR_SOFT_DEADLINE_RATIO` | — | `0.85` | 软截止比例（0.5–1） |
| `MIRROR_AUTO_GRADE` | — | `1` | 自动评分开关（`0/false/off/no` 关闭） |
| `MIRROR_BRIDGE_TOKEN` | — | 空 | 内部桥接 token |
| `MIRROR_INTERNAL_TOKEN` | — | 空（回退 `MIRROR_BRIDGE_TOKEN`） | `/internal/*` token |
| `MIRROR_GATEWAY_IN_DOCKER` | — | 未设置 | 容器内标记（Dockerfile 设为 `1`） |

> 说明：多个 store 文件仍各自读取 `MIRROR_DATA_DIR`（v68 未改 store，按分工要求）。因此**只改 `MIRROR_ROOT` 不会自动搬迁已存在的数据**；换目录部署时请同时设置 `MIRROR_DATA_DIR` 与 `MIRROR_WORKSPACES_ROOT`（或沿用旧位置）。

**DSH 运行时解析（v72-dshupgrade）**：`agent-runner.js` 在**每次 spawn** 时调用 `mirror-gateway/dsh-runtime.js` 的 `resolveDshBin()`，顺序为 `MIRROR_DSH_BIN` → 指针 `current` → legacy `.dsh-runtime`。因此 `node dsh-standalone/scripts/update-dsh.mjs --to <version>` 切换指针后，下一个任务立即使用新版本，无需重启网关。指针指向的二进制不存在时回退 legacy 并 warn；`MIRROR_DSH_HOME` / `DSH_HOME` 不随升级迁移。`GET /api/mirror/health` 新增 `dshVersion` / `dshRuntime {bin,source}`（版本按解析结果缓存，不会每次 health 都 spawn）。升级、兼容性预检、回滚与接口面清单见 `dsh-standalone/README.md` §3.1；本轮契约见 `CONTRACTS.md` v4.11。

## 3. MCP browser patch 不再硬编码路径

`mirror-gateway/agent-core/mcp-browser.patch.yml` 现在是**模板**：

```yaml
command: @@MIRROR_NODE_BIN@@
args:
  - @@MIRROR_MCP_BROWSER_SERVER@@
```

`agent-runner.js` 每次运行默认读取模板，用 `config.js` 的 `MIRROR_NODE_BIN` / `MIRROR_MCP_BROWSER_SERVER` 替换占位符（`JSON.stringify` 成 YAML 双引号标量），写到 `$DSH_HOME/tmp/mcp-browser-*.yml`，作为 `--patch` 传给 DSH；任务结束（含失败/超时/取消）在 `finally` 中删除。显式传 `extraPatchPath` 时仍走旧流程；`extraPatchPath: ''` 仍禁用默认 patch。可用 `renderMcpBrowserPatch()` 检查渲染结果。

## 4. 独立运行步骤

### 4.1 只跑内核（API-only）

```bash
# 不依赖 web/，也不要求 cwd 在仓库内
MIRROR_SERVE_WEB=0 MIRROR_PORT=8790 MIRROR_HOST=127.0.0.1 \
  node /path/to/dockerdemo/mirror-gateway/kernel.js

# 等价的 server.js 入口
MIRROR_SERVE_WEB=0 MIRROR_PORT=8790 node /path/to/dockerdemo/mirror-gateway/server.js
```

- `GET /api/mirror/health` 返回 `webUiEnabled:false`；`GET /` 返回 `404 {error:'WEB_UI_DISABLED'}`；`/api/cases`、`/api/mirror/*`、`/ws/*` 正常。
- 不设 `MIRROR_SERVE_WEB` 但 `MIRROR_WEB_ROOT` 不存在时，同样能启动：启动日志会警告，静态请求返回 404，API 不受影响。

### 4.2 带产品壳运行

```bash
node /path/to/dockerdemo/mirror-gateway/kernel.js
# 或
MIRROR_WEB_ROOT=/path/to/web node /path/to/dockerdemo/mirror-gateway/server.js
```

### 4.3 换数据目录 / 端口 / 浏览器 / DSH

```bash
MIRROR_ROOT=/srv/dockerdemo \
MIRROR_DATA_DIR=/var/lib/mioagent/data \
MIRROR_WORKSPACES_ROOT=/var/lib/mioagent/workspaces \
MIRROR_PORT=9000 MIRROR_HOST=0.0.0.0 \
CHROME_PATH=/usr/bin/chromium \
MIRROR_DSH_BIN=/srv/dsh/node_modules/.bin/dsh \
MIRROR_DSH_HOME=/srv/dsh/home \
MIRROR_MODEL_ENV=/srv/dsh/model.env \
MIRROR_MCP_BROWSER_SERVER=/srv/dsh/mcp-browser/server.js \
MIRROR_NODE_BIN=/usr/bin/node \
node /srv/dockerdemo/mirror-gateway/kernel.js
```

只换浏览器缓存根：`MIRROR_PLAYWRIGHT_ROOT=/opt/playwright`。只换 node：`MIRROR_NODE_BIN=/usr/local/bin/node`。

### 4.4 从别的 cwd 启动

`config.js` 用 `import.meta.url` 推导仓库根，因此：

```bash
cd /tmp
node /path/to/dockerdemo/mirror-gateway/kernel.js
```

无需 `cd` 到仓库。若把 `mirror-gateway/` 拷到别处，设置 `MIRROR_ROOT` 指向新的仓库根即可（DSH 运行时/模型文件也随之换根，或单独覆盖各 `MIRROR_*` 路径）。

### 4.5 Docker / Compose

- 镜像内不再假设宿主用户主目录：`MIRROR_ROOT=/app`、`MIRROR_DATA_DIR=/data`、`MIRROR_WORKSPACES_ROOT=/data/workspaces`、`MIRROR_WEB_ROOT=/app/web`、`MIRROR_NODE_BIN=node`（node 在 PATH）。
- `docker-compose.yml` 用 `MIRROR_HOST` / `MIRROR_PORT` / `MIRROR_WEB_ROOT` 等新变量；`./web:/app/web:ro` 仍可选（不挂载时设 `MIRROR_SERVE_WEB=0`，或保留 1 让静态请求 404）。
- 网关数据与工作区挂到 `gateway-data:/data`。
- 镜像构建上下文是 `./mirror-gateway`，**不包含 `dsh-standalone/`**。需要在容器内跑 agent 时，请把宿主 `dsh-standalone` 挂到 `/app/dsh-standalone`（或显式设置 `MIRROR_DSH_BIN` / `MIRROR_DSH_HOME` / `MIRROR_MODEL_ENV` / `MIRROR_MCP_BROWSER_SERVER`）。

## 5. 可移植性检查清单

- [ ] 逐个 `node --check`：`mirror-gateway/config.js`、`kernel.js`、`server.js`、`local-chrome-manager.js`、`agent-core/agent-runner.js`、`dsh-runtime.js`、`dsh-standalone/scripts/update-dsh.mjs` 全部通过。
- [ ] `grep -R "/home/aoi\\|/opt/node-v24" mirror-gateway --include=*.js --include=*.yml` 无匹配（`mirror-gateway/README.md` 的示例文字除外；产品代码已无硬编码）。
- [ ] `MIRROR_ROOT` / `MIRROR_DATA_DIR` / `MIRROR_WORKSPACES_ROOT` 指向临时目录，从 `/tmp` 启动 `kernel.js`，`/api/mirror/health` 200、`/` 在 `MIRROR_SERVE_WEB=0` 时为 404 `WEB_UI_DISABLED`。
- [ ] fake DSH 下运行一次任务，生成的 `--patch` 内容含 `MIRROR_NODE_BIN` 与 `MIRROR_MCP_BROWSER_SERVER` 的实际值、无 `@@MIRROR_*@@` 占位符，且运行后临时 patch 被删除。
- [ ] `MIRROR_PLAYWRIGHT_ROOT` 指向临时目录时，local-chrome 探测只在该目录寻找 Chromium；`CHROME_PATH` 覆盖优先。
- [ ] `node tests/run-all.mjs` 仍为 20/20（现有测试不受影响；测试里的旧 chrome 路径由 config 兼容，不改测试文件）。
- [ ] `node .lead-chrome-test/v68-portable-test.mjs` 通过（v68 可移植性隔离验证）。
- [ ] `node .lead-chrome-test/v72-dshupgrade-test.mjs` 通过（v72 版本化运行时、指针原子切换、兼容性预检、回滚与 health `dshVersion`）。

## 6. 本次验证记录（v68-portable）

- 逐个 `node --check` `mirror-gateway/config.js`、`kernel.js`、`server.js`、`local-chrome-manager.js`、`agent-core/agent-runner.js`：全部通过。
- `node .lead-chrome-test/v68-portable-test.mjs`：**66/66**（临时根/数据/工作区、从别的 cwd 启动、config 覆盖、`DSH_HOME` 护栏、fake DSH 的 patch 渲染与清理、Chrome playwright 根覆盖、API-only 与自定义 web root 的内核启动）。
- `node tests/run-all.mjs`：**18/18 文件通过、0 失败**（既有测试未改动；本次测试运行会按设计刷新 `tests/test-results.json`）。
- 未重启 `:8790`；验证只使用临时端口、临时数据目录与 fake DSH。

## 7. 已知边界

- 各 store 仍是单实例、无跨进程锁（P2-16）；不要多实例共享同一 `MIRROR_DATA_DIR`。
- 数据目录默认值仍与 store 内部默认一致；仅设置 `MIRROR_ROOT` 不会自动迁移旧 `.data` / `.agent-workspaces`。
- `DSH_HOME` 旧名有隔离护栏（仅接受 `MIRROR_ROOT` 内的路径）；需要指向外部 DSH home 时请使用 `MIRROR_DSH_HOME`。
- 镜像不内置 DSH 运行时与产品壳；它们是外部依赖，需挂载或单独提供。
- `MIRROR_SERVE_WEB=0` 只关闭静态文件托管，不关闭 `/share/:id`（由服务端渲染的公开分享页）与 API。
- `kernel.js` 依赖 `server.js` 的导入即启动行为；同一进程只启动一次内核（第二次 `startKernel()` 返回已启动的 handle）。
- v72 未改 `dsh-standalone/scripts/preflight-guard.sh`：它仍把期望工作区固定为 `/home/aoi/bishe/dockerdemo`。`install-dsh.sh` 自身的 `DSH_HOME` / `npm_config_cache` 已改为从脚本位置推导，但跨机安装仍需同步调整 guard 的期望路径。
- v72 新增的运行时产物 `.dsh-runtimes/` 与 `.dsh-runtime.json` 尚未加入 `.gitignore`（本轮未改 `.gitignore`）；它们属于运行态，提交前应忽略或清理。
