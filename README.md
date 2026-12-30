# MioAgent v4

基于 **纯 Node.js（零 Python 运行时依赖）+ DeepSeek Harness（DSH）热池** 构建的多租户 AI Agent 运行时与一体化工作台。支持实时流式输出、原生 `{{model}}` 模型身份注入与会话内切换、多 Profile 云端 Chrome 沙盒、离线隔离脚本沙盒、私有 MCP 网关、并行平级子代理协作、不可变消息树与数据库持久化交互选择卡片。

## 核心特性

- **纯 Node.js v4 主服务**：基于 Node.js `>= 22.18.0`（推荐 v24 原生 TypeScript 支持），通过 [boot.mjs](boot.mjs) 一键启动统一服务（默认端口 `8790`），无需 Python 虚拟环境。
- **DSH 热池与进程内零 stdio 工具**：
  - [apps/mio-node/src/dsh-pool.ts](apps/mio-node/src/dsh-pool.ts) 管理常驻 DSH（`0.3.0-rc.4`）worker 池，通过 [packages/l1_dsh_engine/bridges/dsh-daemon-bridge.js](packages/l1_dsh_engine/bridges/dsh-daemon-bridge.js) 实现 O(1) 事件分发与会话 LRU/TTL 回收。
  - [packages/l1_dsh_engine/bridges/dsh-mio-tools-plugin.js](packages/l1_dsh_engine/bridges/dsh-mio-tools-plugin.js) 以进程内插件方式挂载 13 个 MioAgent 工具（零 stdio 子进程开销）。
  - 遵循 DSH 标准 `system-prompt` 分段机制：`harness:identity`（`-1000`）→ `deployment:persona-prefix`（`0`，原生 `{{model}}` 变量插值）→ `mio:runtime-prefix`（`150`，[mio-shared-prompt.js](packages/l1_dsh_engine/bridges/mio-shared-prompt.js) 精简共享前缀，不破坏同模型跨租户 KV Cache）。
  - 挂载 DSH 原生 `installModelSelection`（含版本兼容兜底），同会话切换模型时自动注入并展示 `上下文注入 · model-selection · 旧模型 → 新模型`。
  - **零侵入可升级**：`dsh-standalone/` 运行时源码保持零修改，可通过 `dsh-standalone/scripts/update-dsh.mjs` 平滑升级 DSH。
- **多模型与常驻思考**：内置已核实模型清单（[apps/mio-node/src/models.ts](apps/mio-node/src/models.ts)）：`deepseek-v4.1-flash`（默认）、`kimi-k3.2-flash`、`minimax-m4`，均支持视觉输入与常驻思考（兼容任意 OpenAI 接口网关）。
- **多 Profile 云端 Chrome 沙盒**：[services/sandbox-browser/](services/sandbox-browser/) 在单个 Docker 容器（`dockerdemo/chrome-desktop:latest`）内通过 `--profile-directory` 隔离最多 3 个对话窗口，支持「跨对话保持登录」与「按对话独立资料」双模式、`playwright-core` `connectOverCDP` 跨 iframe 可访问性树（`[ref=eN]`）、实时 X11 桌面流、人工接管、关窗一键重开及支付拦截。
- **离线隔离脚本沙盒（`run_script`）**：在 `--network=none` 的受限 Docker 容器中流式执行 Python 3 / Node.js / Bash 脚本，实时输出到侧边栏终端，且强制人工审批（`RL-01`）。
- **多租户 MCP 网关与安全网页抓取**：AES-256-GCM 加密存储租户远程 HTTP/HTTPS MCP 凭证（`tenant_mcp_describe` / `tenant_mcp_call`）；`curl_fetch` 支持 `readable` / `raw` 双模式并内置 SSRF + DNS pinning 防护。
- **并行子代理与双向请示**：`delegate_task` 支持同轮并发扇出（`async=true`）、`subConvId` 会话复用与分支隔离（分支不复用父会话子代理）；子代理通过 `ask_parent` 中途请示，主代理通过 `reply_subagent` 实时回复。
- **不可变消息树与持久化交互能力**：
  - SQLite 不可变消息树支持零拷贝对话分支（Fork）、DSH 原生上下文压缩（`/compact` 与自动压缩）。
  - 数据库持久化交互选择卡片（`ask_user_question`，[apps/mio-node/src/plugins/questions.ts](apps/mio-node/src/plugins/questions.ts)）：零等待落盘，跨刷新/跨天/跨任意共享 worker 可还原并继续对话。
  - 工作区文档、资料库（24h 临时空间 + 长期资料库）、速记笔记、长期记忆、自定义人格、目标管理、定时任务与每日 Token 配额（游客 10M/天，登录账号 30M/天）。
- **Editorial Web 工作台（`web/`）**：暖纸日间 / 柔和夜间双主题、简中 / 繁中 / 英文自动识别、离线 KaTeX 数学公式渲染（`web/vendor/katex`）、零闪烁原地流式渲染与即时划词复制。

## 架构与目录结构

![MioAgent 4-Layer Architecture](docs/architecture.svg)

| 路径 | 职责 |
| :--- | :--- |
| `boot.mjs` | 纯 Node.js v4 统一启动入口（默认监听 `8790`，托管 Web UI + API + WS/SSE + DSH 热池） |
| `apps/mio-node/src/` | 核心服务：`server.ts`、`dsh-pool.ts`、`dsh-runner.ts`、`storage.ts`、`mcp-gateway.ts`、`delegation.ts`、`browser-proxy.ts`、`script-runner.ts`、`web-extract.ts`、`models.ts` 及 `plugins/`（`workspace`、`user-files`、`connectors`、`persona-memory`、`approvals`、`questions`） |
| `packages/l1_dsh_engine/bridges/` | DSH 热池桥接层：`dsh-daemon-bridge.js`、`dsh-mio-tools-plugin.js`、`mio-shared-prompt.js` |
| `services/sandbox-browser/` | 独立云端 Chrome 桌面与 CDP 驱动服务（默认监听 `8902`，`playwright-core` + `x11grab`） |
| `services/sandbox-script/` | 独立隔离脚本沙盒服务 |
| `services/mcp-gateway/` | 独立 MCP 网关服务包 |
| `web/` | Editorial 前端工作台（`index.html`、`css/editorial.css`、`js/editorial-app.js`、`js/editorial-pages.js`、`js/net/api-client.js`、`vendor/katex`） |
| `dsh-standalone/` | 可独立升级的 DSH 运行时配置模板与更新脚本（运行时源码不纳入改造） |
| `examples/` | 沙盒镜像 Dockerfile（`examples/python-sandbox-images/chrome-desktop.Dockerfile` 等）与示例 MCP 服务 |
| `deploy/` | 容器编排与 Nginx 反向代理参考配置 |
| `docs/` | 架构文档、分层契约与重构方案（`ARCHITECTURE.md`、`LAYER-CONTRACTS.md` 等） |
| `tests/v4/` | v4 架构与端到端测试套件 |

### 请求与记忆链路

![MioAgent Request & Memory Flow](docs/request-flow.svg)

详见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 与 [`docs/LAYER-CONTRACTS.md`](docs/LAYER-CONTRACTS.md)。

## 快速开始

### 1. 环境要求
- **Node.js `>= 22.18.0`**（推荐 v24，可直接原生运行 `.ts` 文件）
- **DSH 运行时**：位于 `dsh-standalone/` 下（详见 `dsh-standalone/README.md`）
- **Docker（可选）**：用于云端 Chrome 浏览器沙盒（`dockerdemo/chrome-desktop:latest`）与离线脚本沙盒（`Dockerfile.script-sandbox`）

### 2. 安装依赖
```bash
npm install
```

### 3. 配置模型网关
复制示例配置并填入你的 OpenAI 兼容 API Key 与 Base URL：
```bash
cp dsh-standalone/config/model.env.example dsh-standalone/config/model.env
# 编辑 dsh-standalone/config/model.env：
#   DEEPSEEK_API_KEY=<your-api-key>
#   DEEPSEEK_BASE_URL=<your-openai-compatible-base-url>
#   MIRROR_DEFAULT_MODEL=deepseek-v4.1-flash
```

### 4. 构建沙盒镜像（可选）
```bash
# 云端 Chrome 桌面镜像（若已存在基础镜像 dockerdemo/chrome-node:latest）
docker build -t dockerdemo/chrome-desktop:latest -f examples/python-sandbox-images/chrome-desktop.Dockerfile .

# 脚本沙盒补充镜像（可选）
docker build -t dockerdemo/mio-script-sandbox:latest -f Dockerfile.script-sandbox .
```

### 5. 启动服务
```bash
# 1.（可选）启动云端 Chrome 沙盒服务（端口 8902）
npm run start:sandbox-browser

# 2. 启动 MioAgent v4 主服务（端口 8790，预热 2 个 DSH worker）
MIO_DSH_POOL_SIZE=2 npm run start:node
# 等价于：
# MIO_DSH_POOL_SIZE=2 node boot.mjs --host=0.0.0.0 --port=8790 --data-dir=./.mio-node-data
```

启动后访问 `http://127.0.0.1:8790`，健康检查端点：
- 主服务：`http://127.0.0.1:8790/healthz`
- 云端浏览器服务：`http://127.0.0.1:8902/healthz`

## 常用环境变量

| 变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `DEEPSEEK_API_KEY` | 上游模型网关 API Key（可写在 `dsh-standalone/config/model.env`） | 无 |
| `DEEPSEEK_BASE_URL` | 上游 OpenAI 兼容网关地址 | `https://api.deepseek.com/v1` |
| `MIRROR_DEFAULT_MODEL` | 默认模型 ID | `deepseek-v4.1-flash` |
| `MIRROR_HOST` / `MIRROR_PORT` | 主服务监听地址与端口 | `127.0.0.1` / `8790` |
| `MIRROR_DATA_DIR` | SQLite 与工作区数据目录 | `./.mio-node-data` |
| `MIO_DSH_POOL_SIZE` | DSH 热池常驻 worker 数量 | `1`（线上建议 `>= 2`） |
| `SANDBOX_BROWSER_URL` | 云端 Chrome 沙盒服务地址 | `http://127.0.0.1:8902` |
| `MIO_COMPACT_THRESHOLD_RATIO` | DSH 自动压缩触发比例 | `0.14` |
| `MIO_COMPACT_RETAIN_TOKENS` | DSH 自动压缩保留最近 Token 数 | `16384` |

## 升级 DSH 运行时

本项目不修改 `dsh-standalone/` 内核源码，升级 DSH 时使用独立脚本切换运行时指针即可：

```bash
node dsh-standalone/scripts/update-dsh.mjs
```

## 测试

```bash
# v4 架构与安全契约测试
npm run test:v4:arch

# v4 端到端测试
npm run test:v4
```

## 安全说明

- **带外能力令牌**：工具调用使用 gateway 签发的 HMAC 能力令牌传递租户与会话身份，不信任用户输入中的身份声明或伪造 `<tenant_mcp_catalog>` 标签。
- **审批不变量**：`RL-01` 约束沙盒、云端浏览器与脚本执行作用域永远不允许自动放行；`RL-03` 约束 L2 系统连接器永久只读。
- **网络安全**：`curl_fetch` 与租户远程 MCP 均启用 SSRF 防护与 DNS pinning；租户 MCP 凭证采用 AES-256-GCM 加密存储。
- **无密钥入库**：`.env`、`model.env`、`.mcp_master.key`、`.mio-node-data/`、`*.sqlite*`、`node_modules/`、`old/` 等均已在 `.gitignore` 中排除。
