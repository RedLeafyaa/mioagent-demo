<div align="center">

# MioAgent v4

**基于纯 Node.js + DeepSeek Harness（DSH）热池的多租户 AI Agent 运行时与一体化工作台**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18%20%7C%20v24-3c873a)](#快速开始)
[![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.4%20Warm%20Pool-1f7a5c)](#升级-dsh-运行时)
[![Runtime](https://img.shields.io/badge/Python-零依赖-c25d3a)](#架构总览)
[![UI](https://img.shields.io/badge/UI-简中%20%7C%20繁中%20%7C%20EN-2d5a7b)](#核心能力)

[English](README.md) | **简体中文**

</div>

---

MioAgent v4 是一套**零 Python 运行时依赖**的纯 Node.js 多租户 AI Agent 平台，基于常驻 **DeepSeek Harness（DSH）** worker 热池、进程内零 stdio 工具、多 Profile 云端 Chrome 隔离沙盒、离线 Docker 脚本沙盒、SQLite 不可变消息树与 Editorial 暖纸风工作台构建。

## 核心亮点

- **纯 Node.js + 零 stdio 热池**：通过单一入口 [`boot.mjs`](boot.mjs) 一键启动（Node.js `>= 22.18`，推荐 v24 原生运行 `.ts`）。DSH worker 常驻热池，O(1) 全局事件分发并内置 13 个进程内工具，告别每轮冷启动与 stdio MCP 子进程开销。
- **KV-Cache 友好的提示词工程**：严格遵循 DSH 原生 `system-prompt` 槽位顺序（`harness:identity` → `deployment:persona-prefix` 原生 `{{model}}` 插值 → 精简版 `mio:runtime-prefix`），同模型多租户共享逐字节一致的前缀缓存；同会话中途切模型自动注入 `model-selection` 通知，不重写历史。
- **零侵入平滑升级 DSH**：不修改 `dsh-standalone/` 运行时源码，后续可直接通过 [`dsh-standalone/scripts/update-dsh.mjs`](dsh-standalone/scripts/update-dsh.mjs) 升级 DSH 版本。
- **单容器多 Profile 云端 Chrome 沙盒**：在**单个 Docker 容器**（`dockerdemo/chrome-desktop:latest`）内通过 `--profile-directory` 隔离最多 **3 个对话窗口**，同时提供「跨对话保持登录」与「按对话独立资料」双模式、`playwright-core` CDP 跨 iframe 可访问性树（`[ref=eN]`）、实时 X11 桌面流、人工接管、关窗一键重开及支付拦截。
- **零等待数据库持久化选择卡片**：`ask_user_question` 将选项卡片直接写入 SQLite（`status: pending`）后立即返回，不占用 worker、无超时定时器。刷新页面、重启服务或次日回到对话，均可在任意共享 worker 上还原并续答。
- **并行平级子代理与双向请示**：支持同轮多路并发 `delegate_task(..., async=true)`（`depth ≤ 1`）、`subConvId` 会话复用、分支隔离（分支不复用父会话子代理），以及子代理 `ask_parent` / 主代理 `reply_subagent` 实时双向通信。
- **Editorial 一体化工作台**：暖纸日间 / 柔和夜间双主题、简中 / 繁中 / 英文自动识别、离线 KaTeX 数学公式渲染（[`web/vendor/katex`](web/vendor/katex)）、合并原地流式渲染与即时划词复制。

## 架构总览

![MioAgent v4 Architecture](docs/v4-architecture.svg)

### 目录结构

| 路径 | 职责 |
| :--- | :--- |
| [`boot.mjs`](boot.mjs) | 纯 Node.js v4 统一启动入口（默认端口 `8790`，托管 Web UI + API + SSE/WS + DSH 热池） |
| [`apps/mio-node/src/`](apps/mio-node/src/) | 控制面核心：`server.ts`、`dsh-pool.ts`、`dsh-runner.ts`、`storage.ts`、`mcp-gateway.ts`、`delegation.ts`、`browser-proxy.ts`、`script-runner.ts`、`web-extract.ts`、`models.ts` 与 `plugins/`（`workspace`、`user-files`、`connectors`、`persona-memory`、`approvals`、`questions`） |
| [`packages/l1_dsh_engine/bridges/`](packages/l1_dsh_engine/bridges/) | DSH 热池桥接层：`dsh-daemon-bridge.js`、`dsh-mio-tools-plugin.js`、`mio-shared-prompt.js` |
| [`services/sandbox-browser/`](services/sandbox-browser/) | 云端 Chrome 桌面与 CDP 驱动服务（默认端口 `8902`，`playwright-core` + `x11grab`） |
| [`services/sandbox-script/`](services/sandbox-script/) | 独立隔离脚本沙盒服务 |
| [`services/mcp-gateway/`](services/mcp-gateway/) | 独立 MCP 网关服务包 |
| [`web/`](web/) | Editorial 前端工作台（`index.html`、`css/editorial.css`、`js/editorial-app.js`、`js/editorial-pages.js`、`js/net/api-client.js`、`vendor/katex`） |
| [`dsh-standalone/`](dsh-standalone/) | 可独立升级的 DSH 运行时配置模板与更新脚本（源码保持零改动） |
| [`examples/`](examples/) | 沙盒镜像 Dockerfile（`examples/python-sandbox-images/chrome-desktop.Dockerfile`）与示例 MCP 服务 |
| [`deploy/`](deploy/) | Docker Compose 与 Nginx 部署参考配置 |
| [`docs/`](docs/) | 架构说明、分层契约与 v4 图表 |
| [`tests/v4/`](tests/v4/) | v4 架构、并发压测与端到端测试套件 |

## KV-Cache 提示词分层与无状态交互链路

![KV-Cache Prompt Layering and Stateless Flows](docs/v4-prompt-and-flows.svg)

1. **原生分段系统提示词**：按 DSH `order` 自动拼装 `harness:identity`（`-1000`）→ `deployment:persona-prefix`（`0`，`{{model}}` 自动插值）→ `mio:runtime-prefix`（`150`，精简跨工具全局规则），后接 13 个进程内工具 Schema。
2. **动态模型切换注入**：`dsh-daemon-bridge.js` 动态加载 `@deepseek-ai/dsh-agent` 的 `installModelSelection`（含版本兼容兜底），同会话切换模型时自动转发并持久化 `上下文注入 · model-selection · 旧模型 → 新模型`。
3. **零等待选择卡片**：`QuestionsPlugin` 将卡片保存在 SQLite `user_questions` 中，状态原子流转（`pending → answered | skipped | dismissed`，重复提交返回 `409`）。用户直接发送普通消息时自动收起旧卡片。
4. **不可变消息树与压缩**：零拷贝对话分支（Fork），支持手动 `/compact` 与 DSH 自动上下文压缩检查点。

## 核心能力

| 模块 | 说明 |
| :--- | :--- |
| **模型清单** | 内置于 [`apps/mio-node/src/models.ts`](apps/mio-node/src/models.ts)：`deepseek-v4.1-flash`（默认）、`kimi-k3.2-flash`、`minimax-m4`（均支持视觉与常驻思考，兼容 OpenAI 接口网关） |
| **云端浏览器** | 单容器多 Profile Chrome（`dockerdemo/chrome-desktop:latest`），`shared` / `isolated` 双模式（上限 3 窗口）、跨 iframe `[ref=eN]` 交互、人工接管、关窗重开与支付拦截 |
| **脚本沙盒** | `run_script` 在 `--network=none` 的受限 Docker 容器内流式运行 Python 3 / Node.js / Bash，强制人工审批（`RL-01`） |
| **MCP 与网页抓取** | 租户远程 HTTP/HTTPS MCP 凭证 AES-256-GCM 加密存储；`curl_fetch` 支持 `readable` / `raw` 双模式及 SSRF + DNS pinning |
| **子代理协作** | `delegate_task` 并发扇出（`async=true`）、`subConvId` 复用、`cancel_subagent` 级联中止、`ask_parent` / `reply_subagent` 双向请示 |
| **工作台与配额** | 工作区文档、资料库（24h 临时空间 + 长期资料库）、速记笔记、长期记忆、自定义人格、目标管理、定时任务、按日配额（游客 `10M/天`，账号 `30M/天`） |

## 快速开始

### 1. 环境要求
- **Node.js `>= 22.18.0`**（推荐 Node.js v24，原生支持运行 `.ts`）
- **DSH 运行时**：位于 `dsh-standalone/` 下（详见 [`dsh-standalone/README.md`](dsh-standalone/README.md)）
- **Docker**（可选）：仅在启用云端 Chrome 浏览器沙盒和离线脚本沙盒时需要

### 2. 安装依赖
```bash
npm install
```

### 3. 配置模型网关
```bash
cp dsh-standalone/config/model.env.example dsh-standalone/config/model.env
```
编辑 `dsh-standalone/config/model.env`：
```env
DEEPSEEK_API_KEY=<your-api-key>
DEEPSEEK_BASE_URL=<your-openai-compatible-base-url>
MIRROR_DEFAULT_MODEL=deepseek-v4.1-flash
```

### 4. 构建沙盒镜像（可选）
```bash
# 多 Profile 云端 Chrome 桌面镜像（需已有基础镜像 dockerdemo/chrome-node:latest）
docker build -t dockerdemo/chrome-desktop:latest -f examples/python-sandbox-images/chrome-desktop.Dockerfile .

# 脚本沙盒补充镜像
docker build -t dockerdemo/mio-script-sandbox:latest -f Dockerfile.script-sandbox .
```

### 5. 启动服务
```bash
# （可选）启动云端 Chrome 沙盒服务（端口 8902）
npm run start:sandbox-browser

# 启动 MioAgent v4 主服务（端口 8790，预热 2 个 DSH worker）
MIO_DSH_POOL_SIZE=2 npm run start:node
# 等价于：
# MIO_DSH_POOL_SIZE=2 node boot.mjs --host=0.0.0.0 --port=8790 --data-dir=./.mio-node-data
```

启动后访问 `http://127.0.0.1:8790`。健康检查端点：
- 主服务：`http://127.0.0.1:8790/healthz`
- 云端浏览器服务：`http://127.0.0.1:8902/healthz`

## 常用环境变量

| 变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `DEEPSEEK_API_KEY` | 上游模型网关 API Key（亦可写入 `dsh-standalone/config/model.env`） | — |
| `DEEPSEEK_BASE_URL` | 上游 OpenAI 兼容网关地址 | `https://api.deepseek.com/v1` |
| `MIRROR_DEFAULT_MODEL` | 默认模型 ID | `deepseek-v4.1-flash` |
| `MIRROR_HOST` / `MIRROR_PORT` | `boot.mjs` 监听地址与端口 | `127.0.0.1` / `8790` |
| `MIRROR_DATA_DIR` | SQLite 与工作区数据目录 | `./.mio-node-data` |
| `MIO_DSH_POOL_SIZE` | DSH 热池常驻 worker 数量 | `1`（线上建议 `>= 2`） |
| `SANDBOX_BROWSER_URL` | 云端 Chrome 沙盒服务地址 | `http://127.0.0.1:8902` |
| `MIO_COMPACT_THRESHOLD_RATIO` | DSH 自动压缩触发比例 | `0.14` |
| `MIO_COMPACT_RETAIN_TOKENS` | DSH 自动压缩保留最近 Token 数 | `16384` |

## 升级 DSH 运行时

MioAgent v4 仅使用 DSH 官方公开的配置补丁、提示词槽位与事件钩子（不改 `dsh-standalone/` 源码），升级运行时只需执行：

```bash
node dsh-standalone/scripts/update-dsh.mjs
```

## 测试

```bash
# 架构契约、安全不变量、1000 租户压测与真实 DSH 热池冒烟测试
npm run test:v4:arch

# v4 端到端测试
npm run test:v4
```

## 安全说明

- **带外 HMAC 能力令牌**：租户与会话身份由网关签发并通过带外通道校验，忽略用户输入中的伪造身份声明或假 `<tenant_mcp_catalog>` 标签。
- **审批硬不变量**：`RL-01` 确保沙盒、浏览器与脚本作用域永远无法自动放行；`RL-03` 确保 L2 系统连接器永久只读。
- **网络与凭证隔离**：`curl_fetch` 与远程租户 MCP 启用 SSRF 防护与 DNS pinning；租户 MCP 凭证采用 AES-256-GCM 加密存储。
- **密钥零入库**：`.env`、`model.env`、`.mcp_master.key`、`.mio-node-data/`、`*.sqlite*`、`node_modules/` 与 `old/` 均已在 [`.gitignore`](.gitignore) 中排除。

## 延伸阅读

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 架构说明
- [`docs/LAYER-CONTRACTS.md`](docs/LAYER-CONTRACTS.md) — 分层边界与契约
- [`docs/v4-high-concurrency-architecture-plan.md`](docs/v4-high-concurrency-architecture-plan.md) — 高并发架构方案
