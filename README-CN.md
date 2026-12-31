<div align="center">

<img src="web/assets/mio-avatar.svg" width="76" height="76" alt="MioAgent Demo" />

# MioAgent Demo

**将偏本地化的 DeepSeek Harness 改造为可分布式部署、可嵌入业务的多租户云端智能体平台与样板房，核心亮点是真实桌面级云端 Chrome 浏览器沙盒。**

[![Live Demo](https://img.shields.io/badge/在线样板-agentdemo.mioai.cloud-c25d3a?style=flat-square)](https://agentdemo.mioai.cloud/)
[![DeepSeek Harness](https://img.shields.io/badge/内核-DeepSeek%20Harness-1f7a5c?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Cloud Chrome Sandbox](https://img.shields.io/badge/沙盒-真实%20Chrome%20桌面-2d5a7b?style=flat-square)](#1-真实-chrome-云端浏览器沙盒核心特性)
[![Service-Separated](https://img.shields.io/badge/架构-服务分离分布式-6e6459?style=flat-square)](#架构与部署)

[在线样板](https://agentdemo.mioai.cloud/) · [定位与灵感](#-项目定位与设计灵感) · [核心特性](#-核心特性) · [缓存架构管理](#-缓存架构管理) · [内存与并发优化](#-内存与并发性能优化) · [架构与部署](#-架构与部署) · [开源项目与链接](#-使用的开源项目与链接)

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

- **成品定位（本样板是什么）**：这是一套将偏本地的 **DeepSeek Harness** 改造为可上服务器、可分布式部署的多租户云端智能体工作台——集成了真实桌面级云端 Chrome 浏览器沙盒、离线脚本沙盒、双层 Model Context Protocol 连接器、并行子代理与数据库持久化交互选择卡片，作为完整的运行样板与契约参考。
- **毕设集成规划（L1 + L2 接入自动化预订）**：后续将把本项目的 **L1（DeepSeek Harness 热池与进程内工具桥接层）** 与 **L2（多租户控制面、会话状态管理、Model Context Protocol 映射与沙盒调度层）** 接入我的毕设项目，作为**自动化预订（Booking）流程的智能体框架**。
- **后续演进设想（多真人 + 多智能体群聊开发）**：在不锁死当前单人对话模式的前提下，规划进一步演进为**多真人（群主 + 邀请成员）+ 多个平级智能体**的群聊协作工作台，采用聊天气泡形态，并内置两个协同子系统：一是**看板帖子系统**（智能体发帖、评论、`@其他智能体` 查看、结帖关闭隐藏），二是**即时内部通信**（类子代理实时通讯）。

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
- **精准跨 iframe 交互**：使用 `playwright-core` 经 Chrome DevTools Protocol（`connectOverCDP`）连接到容器内的桌面 Chrome，获取跨 iframe 可访问性树（`[ref=eN]`），稳定操作弹窗、表单与复杂页面元素。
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
- **公开陌生租户的隔离边界**：默认 Docker 沙盒共享宿主机内核，更适合受信任或半受信任环境；面向公开、不可信租户时，建议改用 **Firecracker** 或 **Cloud Hypervisor** MicroVM 提供内核级隔离（企业级契约 / 扩展点见 [`packages/adapters-cloud/src/microvm-drivers.ts`](packages/adapters-cloud/src/microvm-drivers.ts)、[`deploy/docker-compose.enterprise.yml`](deploy/docker-compose.enterprise.yml)）。

### 5. 多模型、并行子代理与持久化工作区

- **多模型无缝切换**：内置已核实模型清单（`DeepSeek-V4.1-Flash`、`Kimi-K3.2-Flash`、`MiniMax-M4`）及任意 OpenAI 兼容网关，支持原生 `{{model}}` 身份插值与会话中途 `model-selection` 切换注入。
- **并行子代理与双向请示**：支持同轮并发 `delegate_task`（`depth ≤ 1`）、`subConvId` 会话复用、分支严格隔离（分支不复用父会话子代理）以及 `ask_parent` / `reply_subagent` 实时双向通信。
- **持久化交互与工作区**：`ask_user_question` 选择卡片零等待落盘 SQLite（刷新、重启、次日回到对话均可继续作答），并提供零拷贝分支（Fork）、`/compact` 压缩、文档、资料库、速记、记忆、人格、目标、定时任务与每日配额（游客 `10M/天`，账号 `30M/天`）。

---

## ⚡ 缓存架构管理

在多轮对话与多租户并发场景下，如果每轮都重写系统提示词或工具列表，前缀缓存就会反复失效。MioAgent Demo 通过四层机制保障高 KV-Cache 命中率与可控的常驻内存占用：

![KV-Cache Prompt Layering and Stateless Flows](docs/v4-prompt-and-flows.svg)

1. **L0 共享静态前缀（跨租户复用）**：严格遵循 DeepSeek Harness 原生 `system-prompt` 槽位顺序（`harness:identity` `-1000` → `deployment:persona-prefix` `0` 原生 `{{model}}` 插值 → 精简去重的 `mio:runtime-prefix` `150`），后接 13 个顺序固定的进程内工具 Schema。同一模型下的所有租户共享逐字节一致的前缀（连续对话热轮缓存命中率可达 95%–98%）。
2. **L1 冻结会话快照（历史不可变）**：首轮将当前人格、已启用技能、长期记忆与初始 Model Context Protocol 目录冻结为 `[Session Profile]` 并持久化到 SQLite，后续轮次不再修改或重注入历史消息。
3. **L2 尾部增量追加（Append-Only Deltas）**：对话中途如果记忆、技能、连接器、人格或当前模型发生变化，只在当前轮尾部追加一行简短增量通知（含 DeepSeek Harness 原生 `model-selection` 切换提示 `旧模型 → 新模型`），最大限度保护前序前缀缓存。
4. **热池内存控制与跨节点恢复**：worker 热池通过 LRU/TTL 机制回收空闲会话，控制高并发下的常驻内存；结合 SQLite 不可变消息树与 DeepSeek Harness 原生 `/compact` 压缩检查点，可随时在任意共享 worker 上无缝冷恢复。

---

## 🚀 内存与并发性能优化

把本地单人优先的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与真实桌面 Chrome 搬上多租户服务器，最大的现实瓶颈是**进程数与内存随并发线性膨胀**。MioAgent Demo 在不修改 DeepSeek Harness 上游源码的前提下，从**引擎热池化**与**云端浏览器单容器双模式复用**两个维度做了系统性优化：

### 1. DeepSeek Harness 共享热池与零子进程工具架构

- **传统直搬的瓶颈**：原生 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 面向本地单人工作区设计，每个实例维护独立进程，且配置的 `stdio` 类型 Model Context Protocol 工具会各自拉起子进程。若在云端按人起独立实例（单内核线性扩容，约 `190.6 MB / 会话`），或按早期多租户封装方式每轮临时拉起 `1 个 DeepSeek Harness + 4 个 stdio 子进程 = 5 个进程`（约 `350–550 MB / 并发`），4C8G 服务器仅能支撑十余至四十余个并发。
- **MioAgent Demo 的优化方案**：服务端仅常驻固定 **2–4 个精简版共享热进程**（禁用 23 个宿主机本地插件，单进程基线约 `190.6 MB`，配合 **512 MB RSS / 3,000 任务优雅轮转**），将 13 个平台核心工具直接实现为进程内原生插件（通过带外 HMAC 能力令牌鉴权回调控制面，**零 `stdio` 子进程**）；用户自定义的远程 Model Context Protocol 连接器统一收口至服务端 `McpGateway` 连接池，不占用工作进程子进程配额。

![Engine Memory Scaling Curve — Concurrency N from 0 to 1000](docs/v4-bench-engine.svg)

| 对比指标 | 早期 1+4 多进程方案 | 单内核 / 会话（无 `stdio`） | MioAgent Demo 共享热池 |
| :--- | :--- | :--- | :--- |
| **内存增长函数** | `M(N) ≈ 0.45 · N GB`（`350–550 MB/轮`） | `M(N) ≈ 0.1906 · N GB`（线性外推） | `M(N) = 0.3812 + 0.0000788 · N GB`（2 进程） |
| **单并发新增进程** | **5 个**（1 内核 + 4 `stdio` MCP） | **1 个**（独立内核进程） | **0 个**（13 个进程内工具） |
| **8 GB 服务器上限 / 实测** | 约 `N ≈ 18` 并发触顶 | 约 `N ≈ 42` 并发触顶 | **1,000 / 1,000 并发压测通过**，总增量仅 **78.8 MB** |

### 2. 云端浏览器单容器双模式：更省资源，让同用户更多对话并发用上浏览器

- **实测对比（同一用户开启 `0 → 20` 个真实网站窗口）**：我们在同一批真实外网网站（`example.com`、Hacker News、Wikipedia、httpbin、IANA）下对比 Docker cgroup 真实不可回收工作内存（`anon`）：
  - **独立实例 / 一窗口一容器**：每多开 1 个独立 `--user-data-dir` 实例净增约 **154 MB** 与 **12 个 Chrome 进程**；开到 `20` 个窗口飙升至 **`3,065.0 MB`（242 个进程）**，若每个窗口再各起一套 Docker 容器（叠加约 `21.7 MB` Xvfb + Fluxbox 底座）总计约 **`3.40 GB`**。
  - **单容器多窗口复用（1 个容器）**：容器底座约 `150.1 MB`（含 Xvfb + Fluxbox 仅 `21.7 MB`），此后每多开 1 个真实网站窗口仅增约 **`34.5 MB`**（多 1 个渲染进程）；单容器压测开满 **`20` 个真实网站窗口也仅 `805.2 MB`（31 个进程）**——相比独立实例 **节省 73.7% 内存（省 2.26 GB，3.8×）**。

> 上述均为默认 **Docker 沙盒**的实测数据。若部署在公开、不可信租户环境，建议启用 **Firecracker / Cloud Hypervisor** MicroVM 隔离（配置入口见企业级扩展点）；MicroVM 会引入独立轻量内核与最小根文件系统内存开销，具体数值随镜像与运行时配置而异。
- **产品安全上限 `W ≤ 3` + 双浏览模式**：为了保证 Docker 隔离安全性与单机公平性，**MioAgent Demo 线上主动将单用户容器并发限制为最多 `3` 个窗口**（游客 `1` 个 / 登录账号 `3` 个，而非单容器只能开 3 个），并在这 1 个容器内通过 `--profile-directory` 提供两种可选模式（配合驱动层零日志滞留与 10 分钟闲置自动回收）：
  - **保留登录态模式（`Default` 资料目录）**：多对话各自独立窗口与标签页，共享登录态，`W = 3` 实测约 **`242 MB`**，日常查资料免重复登录。
  - **按对话独立资料模式（`Iso_<n>` 独立资料目录）**：每个对话独立 Cookie、本地存储与登录态，互不串号、关闭即清理，`W = 3` 实测约 **`323 MB`**，适合多账号切换或隐私任务。

![Single-User Cloud Chrome Memory Curve — Windows W from 0 to 20](docs/v4-bench-browser.svg)

| 同一用户窗口数 `W` | 独立 `--user-data-dir` 实例（实测 `anon`） | 单容器多窗口复用（实测 `anon`） | 内存倍数 / 节省 |
| :--- | :--- | :--- | :--- |
| **`W = 1`** | `147.0 MB`（11 进程） | `150.1 MB`（11 进程） | `1.0×` |
| **`W = 3`（产品安全上限）** | `514.5 MB`（39 进程） | 共享 **`~242 MB`** / 独立资料 **`323 MB`** | **`2.1×`**（独立资料仍省 `37%`） |
| **`W = 10`** | `1,607.6 MB`（127 进程） | **`508.1 MB`**（22 进程） | **`3.2×`** |
| **`W = 20`（单容器压测）** | **`3,065.0 MB`**（242 进程；20 容器约 `3.40 GB`） | **`805.2 MB`**（31 进程，仅 1 容器） | **`3.8×`（省 2.26 GB / −73.7%）** |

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
docker build -t dockerdemo/chrome-desktop:latest -f Dockerfile.chrome-desktop .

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

访问 **`http://127.0.0.1:8790`**。主服务监听后立即在后台启动 DSH，不发送模型请求。`/livez` 检查 HTTP 进程是否存活；`/readyz`、`/healthz` 和 `/api/mirror/health` 在至少一个工作进程就绪后返回 200，全部未就绪或服务排空时返回 503。就绪不代表上游密钥或额度有效。启动失败、进程退出或轮换时会自动补热，连续失败时退避重试。浏览器服务仍使用 `/healthz`。

工作进程数按可用内存、并发量和实测延迟调整，通常从 2 个开始。多个进程预热完成后，主服务检测到 DSH 版本变更会逐个轮换；替换进程未就绪时，不继续轮换其余进程。仅在资源受限时才考虑设置为 1，此时没有备用进程，切换期间可能短暂未就绪。

### 分布式与定制化部署方式

| 部署模式 | 入口 / 配置 | 适用场景 |
| :--- | :--- | :--- |
| **单机样板 Demo** | [`boot.mjs`](boot.mjs) + `npm run start:sandbox-browser` | 本地体验、个人云服务器、在线演示样板 |
| **单机 Docker 化** | [`deploy/docker-compose.core.yml`](deploy/docker-compose.core.yml) | 小团队部署（SQLite + Docker 沙盒） |
| **多节点分布式集群** | [`deploy/docker-compose.enterprise.yml`](deploy/docker-compose.enterprise.yml) | 高并发生产环境：Nginx 网关、多控制面节点（`brain-a` / `brain-b`）、PostgreSQL、Redis、MinIO 及独立 MCP / 沙盒服务 |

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
| `MIO_DSH_POOL_SIZE` | 单机主服务预热的 DeepSeek Harness 工作进程数，范围 `1–8`，与 CPU 核数不是一一对应关系 | `2` |
| `SANDBOX_BROWSER_URL` | 云端 Chrome 沙盒服务地址 | `http://127.0.0.1:8902` |
| `MIO_COMPACT_THRESHOLD_RATIO` | 自动上下文压缩触发比例 | `0.14` |
| `MIO_COMPACT_RETAIN_TOKENS` | 自动压缩保留最近 Token 数 | `16384` |

```bash
# 升级上游 DeepSeek Harness 运行时（无需重新打补丁）
node dsh-standalone/scripts/update-dsh.mjs

# 架构契约、安全不变量、1000 租户并发压测与真实热池冒烟测试
npm run test:v4:arch

# 端到端测试套件
npm run test:v4
```

</details>

## 📂 仓库目录与框架说明

本仓库上传至 GitHub 的核心目录与模块职责如下：

```text
mioagent-demo/
├── apps/mio-node/             # v4 Node.js 控制面（鉴权、配额、消息树、选择卡片，入口 boot.mjs）
├── packages/
│   ├── l1_dsh_engine/bridges/ # L1 DeepSeek Harness 桥接与 13 个进程内工具插件
│   ├── l1-dsh-pool/           # L1 共享热池调度与优雅轮转封装
│   ├── l2-kernel/             # L2 控制面核心编排与契约
│   ├── l3-enterprise/         # L3 企业级治理与多节点扩展能力
│   ├── adapters-local/        # 单机本地适配器（SQLite 等）
│   ├── adapters-cloud/        # 云端分布式适配器（PostgreSQL / Redis / MinIO）
│   └── shared-protocol/       # 跨服务共享协议与类型定义
├── services/
│   ├── sandbox-browser/       # 云端真实 Chrome 桌面容器管理与 X11 推流服务（:8902）
│   ├── sandbox-script/        # 离线脚本沙盒执行服务（--network=none）
│   └── mcp-gateway/           # 统一远程 Model Context Protocol 网关与 AES-256-GCM 凭证注入
├── web/                       # 免构建前端工作台（对话、公式排版、实时浏览器面板、交互卡片）
├── dsh-standalone/            # 未改动的 DeepSeek Harness 运行时接入层、配置模板与 update-dsh.mjs
├── deploy/                    # docker-compose.core.yml / docker-compose.enterprise.yml 编排配置
├── tests/v4/                  # 架构契约、1,000 租户并发压测与端到端测试
├── docs/                      # 4 张 v4 架构/曲线 SVG 与 3 张界面实拍截图
├── boot.mjs                   # 单机启动入口
└── Dockerfile.{node-only,chrome-desktop,script-sandbox}
```

> 运行时密钥、本地数据与上游二进制（`model.env`、`.mcp_master.key`、`.mio-node-data/`、`*.sqlite*`、`dsh-standalone/.dsh-runtimes/`）均已在 [`.gitignore`](.gitignore) 中排除，不会上传至 GitHub。

## 🔗 使用的开源项目与链接

| 开源项目 | 用途说明 |
| :--- | :--- |
| **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** | 核心智能体运行时（位于 `dsh-standalone/`，上游源码零修改） |
| **[Playwright](https://github.com/microsoft/playwright)** | 使用 `playwright-core` 通过 Chrome DevTools Protocol（`connectOverCDP`）附着桌面 Chrome，获取跨 iframe 可访问性树并执行页面交互 |
| **[Model Context Protocol (MCP)](https://modelcontextprotocol.io/)**（[GitHub](https://github.com/modelcontextprotocol)） | 标准化外部工具与连接器接入协议 |
| **[Node.js](https://nodejs.org/)** | 服务端运行时与内置 `node:sqlite` 存储 |
