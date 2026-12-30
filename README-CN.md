<div align="center">

<img src="web/assets/mio-avatar.svg" width="76" height="76" alt="MioAgent Demo" />

# MioAgent Demo

**将偏本地化的 DeepSeek Harness 改造为可分布式部署、可嵌入业务的多租户云端智能体平台与样板房，核心亮点是真实桌面级云端 Chrome 浏览器沙盒。**

[![Live Demo](https://img.shields.io/badge/在线样板-agentdemo.mioai.cloud-c25d3a?style=flat-square)](https://agentdemo.mioai.cloud/)
[![DeepSeek Harness](https://img.shields.io/badge/内核-DeepSeek%20Harness-1f7a5c?style=flat-square)](#项目定位与设计灵感)
[![Cloud Chrome Sandbox](https://img.shields.io/badge/沙盒-真实%20Chrome%20桌面-2d5a7b?style=flat-square)](#1-真实-chrome-云端浏览器沙盒核心特性)
[![Service-Separated](https://img.shields.io/badge/架构-服务分离分布式-6e6459?style=flat-square)](#架构与部署)

[在线样板](https://agentdemo.mioai.cloud/) · [定位与灵感](#-项目定位与设计灵感) · [核心特性](#-核心特性) · [架构与部署](#-架构与部署) · [路线图](#-路线图)

[English](README.md) | **简体中文**

</div>

---

<p align="center">
  <img src="docs/assets/preview-cloud-browser.png" alt="MioAgent Demo 实时云端 Chrome 浏览器沙盒" width="100%" />
  <br /><sub><b>实时云端浏览器沙盒</b> · 隔离容器内运行真实桌面 Chrome，右侧实时画面可一键人工接管</sub>
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/preview-workbench-light.png" alt="多模型推理工作台" width="100%" />
      <br /><sub><b>多模型推理工作台</b> · 流式输出、公式排版与上下文追问</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/preview-choice-card.png" alt="持久化交互选择卡片" width="100%" />
      <br /><sub><b>持久化交互选择卡片</b> · 存入数据库，刷新重启不丢失</sub>
    </td>
  </tr>
</table>

---

## 🎯 项目定位与设计灵感

**DeepSeek Harness** 是非常出色的本地优先智能体框架，但原生形态主要面向单机使用。**MioAgent Demo** 的核心工作，是在**不改动上游 DeepSeek Harness 源码**的前提下，把它改造成可上服务器、可分布式扩展的多租户云端智能体平台。

可以把本仓库理解为一座**「样板房」**：

- **直接当成品用**：部署到服务器后就是一套完整的云端智能体工作台。
- **嵌入你自己的 App**：把智能体与工具能力集成到现有业务里（例如 [`examples/restaurant-booking/`](examples/restaurant-booking/) 展示了餐厅预订业务的 Model Context Protocol 接入示例）。
- **做企业定制开发**：在其基础上扩展为企业内网云开发平台、运维协同台或垂直业务助手。

### 设计灵感来源

| 灵感来源 | 我们借鉴并改造了什么 |
| :--- | :--- |
| **DeepSeek Harness** | 核心智能体循环、系统提示词分段装配、原生模型切换与上下文压缩，保持上游零修改以支持平滑升级。 |
| **Pi（Server-as-a-Workspace）** | 将服务器作为共享工作区，让多个用户同时拥有各自隔离的会话与运行上下文，而不是局限于单机单进程。 |
| **Muse** | 云端沙盒管家体验：智能体在真实可视化浏览器/桌面沙盒中干活，用户能实时看到画面并随时接管操作。 |
| **Gemini** | 结构化的 Model Context Protocol 连接器映射体系，以及配套的个人工作台能力（记忆、文档、目标、定时任务、选择卡片）。 |

---

## 核心特性

### 1. 真实 Chrome 云端浏览器沙盒（核心特性）

区别于单纯的轻量无头脚本，MioAgent Demo 在隔离容器（`dockerdemo/chrome-desktop:latest`）内运行**真实的桌面版 Google Chrome / Chromium**，由独立的浏览器服务（默认端口 `8902`）统一托管。

- **实时桌面画面流**：通过 X11 桌面推流把真实浏览器窗口直接呈现在对话右侧，支持缩放、放大与实时交互。
- **单容器多 Profile 隔离**：单个容器即可隔离最多 3 个 Chrome `--profile-directory` 窗口，提供 **「跨对话保持登录」** 与 **「按对话独立资料」** 双模式。
- **精准跨 iframe 交互**：基于 Playwright `connectOverCDP` 获取跨 iframe 可访问性树（`[ref=eN]`），可稳定操作弹窗、表单与复杂页面元素。
- **人工接管与关窗恢复**：遇到登录、确认或支付流程时支持一键人工接管（支付页面自动暂停并提示接管），误关窗口也可一键重新拉起。

### 2. 服务分离与分布式架构

核心模块按职责彻底解耦，既能单机跑样板，也能平滑扩展为多节点分布式集群：

- **控制面（`apps/mio-node/`）**：负责多租户鉴权、每日配额、不可变消息树存储、Model Context Protocol 凭证托管、审批网关与子代理编排。
- **共享 DeepSeek Harness Worker 热池（`packages/l1_dsh_engine/bridges/`）**：常驻预热 worker 池处理多租户并发请求，O(1) 全局事件分发并挂载 13 个进程内工具，不按请求反复起子进程，也不改动 `dsh-standalone/` 上游源码。
- **云端浏览器沙盒服务（`services/sandbox-browser/`）**：独立管理 Chrome 容器生命周期与桌面推流。
- **脚本沙盒服务（`services/sandbox-script/` / `run_script`）**：独立容器执行 Python 3、Node.js 与 Bash 代码。
- **Model Context Protocol 网关（`services/mcp-gateway/`）**：统一负责外部工具调用鉴权与凭证注入。

### 3. 双层 Model Context Protocol 映射与三层网络执行边界

- **Model Context Protocol（MCP）映射**（借鉴 Gemini 连接器体系）：
  - 区分 **系统级连接器**（永久只读）与 **租户级远程 HTTP/HTTPS 连接器**（用户自定义接入）。
  - 租户凭证使用 **AES-256-GCM** 加密存储，由网关带外注入，模型永远看不到明文密钥。
  - 工具目录按会话增量注入，避免破坏前缀 KV-Cache。
- **三层工具与网络边界**（明确解释为什么离线脚本沙盒不会导致无法联网）：

| 工具 | 执行位置 | 网络策略 | 审批策略 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **`curl_fetch`** | **离线脚本沙盒外部**（控制面服务端直接请求） | 允许访问公网 HTTP/HTTPS，逐跳执行 SSRF 与 DNS pinning 校验 | 免审批 | 快速抓取公开网页与接口（`readable` / `raw` 双模式），无 Docker 也可用 |
| **`browser_open_and_extract`** | 独立的 **云端真实 Chrome 沙盒** 服务（`:8902`） | 在线交互浏览，实时推流 | 首次启动容器需人工审批（`RL-01`） | 动态渲染网页、登录态操作、表单交互与人工接管 |
| **`run_script`** | 隔离的 **Docker 脚本沙盒** 容器 | 强制断网（`--network=none`） | 每次执行强制人工审批（`RL-01`） | 安全执行任意 Python 3 / Node.js / Bash 代码并实时回显终端 |

### 4. 安全规范与多租户治理

- **带外 HMAC 能力令牌**：所有内部工具调用均通过网关签发的能力令牌校验租户与会话身份，忽略用户输入中的伪造身份声明或假 `<tenant_mcp_catalog>` 标签，网页与外部工具返回均视为不可信数据。
- **审批硬不变量**：`RL-01` 确保浏览器沙盒启动与脚本执行永远不能自动放行；`RL-03` 确保系统级连接器永久只读。
- **出站安全校验**：`curl_fetch` 每一跳重定向及所有远程 Model Context Protocol 请求均强制经过 SSRF 与 DNS pinning 检查，屏蔽内网、回环与云元数据地址。
- **密钥零入库**：`.env`、`model.env`、`.mcp_master.key`、`.mio-node-data/`、`*.sqlite*` 等敏感数据均已在 [`.gitignore`](.gitignore) 中排除。

### 5. 多模型、并行子代理与持久化工作区

- **多模型无缝切换**：内置已核实模型清单（`DeepSeek-V4.1-Flash`、`Kimi-K3.2-Flash`、`MiniMax-M4`）及任意 OpenAI 兼容网关，支持原生 `{{model}}` 身份插值与会话中途 `model-selection` 切换注入。
- **并行子代理与双向请示**：支持同轮并发 `delegate_task`（`depth ≤ 1`）、`subConvId` 会话复用、分支严格隔离（分支不复用父会话子代理）以及 `ask_parent` / `reply_subagent` 实时双向通信。
- **持久化交互与工作区**：`ask_user_question` 选择卡片零等待落盘 SQLite（刷新、重启、次日回到对话均可继续作答），并提供零拷贝分支（Fork）、`/compact` 压缩、文档、资料库、速记、记忆、人格、目标、定时任务与每日配额（游客 `10M/天`，账号 `30M/天`）。

---

## 🏗️ 架构与部署

![MioAgent Demo — Distributed DeepSeek Harness Cloud Architecture](docs/v4-architecture.svg)

### 快速启动（单机样板 Demo）

#### 环境要求

- **Node.js `>= 22.18.0`**（推荐 v24）
- **DeepSeek Harness 运行时**：位于 `dsh-standalone/` 下（详见 [`dsh-standalone/README.md`](dsh-standalone/README.md)）
- **Docker**（可选——仅在启用云端真实 Chrome 沙盒和离线脚本沙盒时需要）

#### 1. 克隆与安装

```bash
git clone https://github.com/cheesesnowleopard-create/mioagent-demo.git
cd mioagent-demo
npm install
```

#### 2. 配置模型网关

```bash
cp dsh-standalone/config/model.env.example dsh-standalone/config/model.env
```

编辑 `dsh-standalone/config/model.env`：

```env
DEEPSEEK_API_KEY=<your-api-key>
DEEPSEEK_BASE_URL=<your-openai-compatible-base-url>
MIRROR_DEFAULT_MODEL=deepseek-v4.1-flash
```

#### 3. 构建可选沙盒镜像

```bash
# 云端真实 Chrome 桌面镜像（需已有基础镜像 dockerdemo/chrome-node:latest）
docker build -t dockerdemo/chrome-desktop:latest -f examples/python-sandbox-images/chrome-desktop.Dockerfile .

# 离线脚本沙盒镜像
docker build -t dockerdemo/mio-script-sandbox:latest -f Dockerfile.script-sandbox .
```

#### 4. 启动服务

```bash
# （可选）启动云端真实 Chrome 沙盒服务（端口 8902）
npm run start:sandbox-browser

# 启动 MioAgent Demo 主服务（端口 8790，预热 2 个 DeepSeek Harness worker）
MIO_DSH_POOL_SIZE=2 npm run start:node
```

访问 **`http://127.0.0.1:8790`**，两个服务的健康检查端点均为 `/healthz`。

### 分布式与定制化部署方式

| 部署模式 | 入口 / 配置 | 适用场景 |
| :--- | :--- | :--- |
| **单机样板 Demo** | [`boot.mjs`](boot.mjs) + `npm run start:sandbox-browser` | 本地体验、个人云服务器、在线演示样板 |
| **单机 Docker 化** | [`deploy/docker-compose.core.yml`](deploy/docker-compose.core.yml) | 小团队部署（SQLite + Docker 沙盒） |
| **多节点分布式集群** | [`deploy/docker-compose.enterprise.yml`](deploy/docker-compose.enterprise.yml) | 高并发生产环境：Nginx 网关、多控制面节点（`brain-a` / `brain-b`）、PostgreSQL、Redis、MinIO 及独立 MCP / 沙盒服务 |
| **嵌入自有业务 App** | [`examples/restaurant-booking/`](examples/restaurant-booking/) | 通过 Model Context Protocol 接入垂直业务（如餐厅预订） |

<details>
<summary><b>技术细节：KV-Cache 提示词分层与无状态交互链路</b></summary>
<br />

![KV-Cache Prompt Layering and Stateless Flows](docs/v4-prompt-and-flows.svg)

- **共享静态前缀**：DeepSeek Harness 按原生顺序拼装 `harness:identity`（`-1000`）→ `deployment:persona-prefix`（`0`，自动插值 `{{model}}`）→ 精简版 `mio:runtime-prefix`（`150`），后接 13 个进程内工具 Schema，同模型多租户前缀逐字节一致。
- **增量追加变更**：人格、技能、记忆与连接器目录在会话首次冻结；后续轮次仅追加简短变更提示与原生 `model-selection` 切换通知。
- **零等待选择卡片**：保存在 SQLite（`pending → answered | skipped | dismissed`，重复提交返回 `409`），用户提交后自动交由任意空闲 worker 继续执行。

</details>

<details>
<summary><b>环境变量、升级与测试</b></summary>
<br />

| 变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `DEEPSEEK_API_KEY` | 上游模型 API Key | — |
| `DEEPSEEK_BASE_URL` | 上游 OpenAI 兼容网关地址 | `https://api.deepseek.com/v1` |
| `MIRROR_DEFAULT_MODEL` | 默认模型 ID | `deepseek-v4.1-flash` |
| `MIRROR_HOST` / `MIRROR_PORT` | 服务监听地址与端口 | `127.0.0.1` / `8790` |
| `MIRROR_DATA_DIR` | SQLite 与工作区数据目录 | `./.mio-node-data` |
| `MIO_DSH_POOL_SIZE` | 常驻预热 DeepSeek Harness worker 数 | `1`（线上建议 `>= 2`） |
| `SANDBOX_BROWSER_URL` | 云端 Chrome 沙盒服务地址 | `http://127.0.0.1:8902` |
| `MIO_COMPACT_THRESHOLD_RATIO` | 自动上下文压缩触发比例 | `0.14` |
| `MIO_COMPACT_RETAIN_TOKENS` | 自动压缩保留最近 Token 数 | `16384` |

```bash
# 平滑升级上游 DeepSeek Harness 运行时（无需重新打补丁）
node dsh-standalone/scripts/update-dsh.mjs

# 架构契约、安全不变量、1000 租户并发压测与真实热池冒烟测试
npm run test:v4:arch

# 端到端测试套件
npm run test:v4
```

</details>

## 🗺️ 路线图

- [x] 分布式 DeepSeek Harness 热池与服务分离架构
- [x] 单容器多 Profile 云端真实 Chrome 沙盒、人工接管与关窗恢复
- [x] 三层网络执行边界（沙盒外受控 `curl_fetch`、在线 Chrome 沙盒、离线脚本沙盒）
- [x] 双层 Model Context Protocol 映射与 AES-256-GCM 加密凭证托管
- [x] 并行子代理双向请示与数据库持久化选择卡片
- [ ] 多智能体群聊协作工作台、共享看板与即时内部通信
- [ ] 企业内网云开发平台模板（Git、CI/CD、工单与数据库只读连接器）
- [ ] 更多垂直业务接入样板（在餐厅预订示例基础上继续扩展）

## 🤝 参与贡献与延伸阅读

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 架构说明
- [`docs/LAYER-CONTRACTS.md`](docs/LAYER-CONTRACTS.md) — 分层与服务契约
- [`docs/v4-high-concurrency-architecture-plan.md`](docs/v4-high-concurrency-architecture-plan.md) — 高并发架构方案

基于 **DeepSeek Harness**、**Playwright**、**Model Context Protocol** 与 **KaTeX** 构建。
