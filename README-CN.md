<div align="center">

<img src="web/assets/mio-avatar.svg" width="76" height="76" alt="MioAgent" />

# MioAgent

**开源 AI Agent 一体化工作台：自带实时云端浏览器、离线代码沙盒、并行子代理与多模型推理。**

[![Live Demo](https://img.shields.io/badge/在线体验-agentdemo.mioai.cloud-c25d3a?style=flat-square)](https://agentdemo.mioai.cloud/)
[![Node.js](https://img.shields.io/badge/Node.js-22.18%2B%20%7C%20v24-3c873a?style=flat-square)](#快速开始)
[![Zero Python](https://img.shields.io/badge/运行时-纯%20Node.js-1f7a5c?style=flat-square)](#架构设计)
[![DSH Powered](https://img.shields.io/badge/内核-DeepSeek%20Harness-2d5a7b?style=flat-square)](#架构设计)

[在线体验](https://agentdemo.mioai.cloud/) · [核心功能](#-核心功能) · [快速开始](#-快速开始) · [架构设计](#-架构设计) · [路线图](#-路线图)

[English](README.md) | **简体中文**

</div>

---

<p align="center">
  <img src="docs/assets/preview-workbench-light.png" alt="MioAgent 暖纸日间工作台" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/preview-workbench-dark.png" alt="柔和夜间模式" width="100%" />
      <br /><sub><b>柔和夜间模式</b> · 离线 KaTeX 公式与 Markdown 排版</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/preview-choice-card.png" alt="持久化交互选择卡片" width="100%" />
      <br /><sub><b>持久化交互选择卡片</b> · 落盘数据库，刷新重启不丢失</sub>
    </td>
  </tr>
</table>

---

## 这是什么？

MioAgent 是一个可自部署的多租户 AI Agent 工作台，基于**纯 Node.js（零 Python 依赖）**构建。它把多模型深度推理与真实工具能力——实时云端 Chrome 浏览器、离线 Docker 代码沙盒、加密私有 MCP 连接器以及并行后台子代理——融合在一个安静、克制的暖纸风界面里。

无需配置 Python 虚拟环境，无需起一堆微服务：一条命令即可拉起完整工作台与常驻预热的 **DeepSeek Harness（DSH）** worker 池。

## ✨ 核心功能

- **🧠 多模型与常驻思考**
  支持在 `DeepSeek-V4.1-Flash`、`Kimi-K3.2-Flash`、`MiniMax-M4` 或任意 OpenAI 兼容网关间自由切换——会话中途切模型也能自动衔接上下文，同时保持高 KV-Cache 命中率。
- **🌐 实时云端浏览器沙盒**
  拉起真实 Chrome 桌面流并支持一键人工接管。单个容器内即可隔离最多 3 个独立窗口（*跨对话保持登录* / *按对话独立资料*），内置支付页面拦截与关窗一键恢复。
- **🧪 离线代码沙盒**
  在断网（`--network=none`）的受限 Docker 容器中流式运行 Python 3、Node.js 和 Bash 脚本，实时输出到侧边栏终端，且强制人工审批。
- **🤝 并行子代理协作**
  将复杂调研或多步任务拆解给多路并发子代理；子代理遇到模糊或阻塞时可实时向主代理请示，完成后自动唤醒主代理汇总交付。
- **🗳️ 持久化选择卡片与分支**
  内置交互式选择卡片直接存入 SQLite、零线程挂起——立刻点选、刷新页面或次日回到对话都能继续。同时支持零拷贝对话分支（Fork）与 `/compact` 上下文压缩。
- **📚 完整个人工作区**
  工作区文档、资料库（24h 临时空间 + 长期资料库）、速记笔记、长期记忆、自定义人格、目标管理、定时任务与 AES-256-GCM 加密远程 MCP 连接器，内置简中 / 繁中 / 英文界面及离线 KaTeX 渲染。

## 🚀 快速开始

### 环境要求

- **Node.js `>= 22.18.0`**（推荐 v24，原生支持运行 `.ts`）
- **DSH 运行时**：位于 `dsh-standalone/` 下（详见 [`dsh-standalone/README.md`](dsh-standalone/README.md)）
- **Docker**（可选——仅在启用云端浏览器与离线脚本沙盒时需要）

### 1. 克隆与安装

```bash
git clone https://github.com/cheesesnowleopard-create/mioagent-demo.git
cd mioagent-demo
npm install
```

### 2. 配置模型网关

```bash
cp dsh-standalone/config/model.env.example dsh-standalone/config/model.env
```

编辑 `dsh-standalone/config/model.env`，填入任意 OpenAI 兼容模型接口：

```env
DEEPSEEK_API_KEY=<your-api-key>
DEEPSEEK_BASE_URL=<your-openai-compatible-base-url>
MIRROR_DEFAULT_MODEL=deepseek-v4.1-flash
```

### 3. 启动服务

```bash
# （可选）启动云端 Chrome 沙盒服务（端口 8902）
npm run start:sandbox-browser

# 启动 MioAgent v4（端口 8790，预热 2 个 DSH worker）
MIO_DSH_POOL_SIZE=2 npm run start:node
```

浏览器打开 **`http://127.0.0.1:8790`** 即可使用；两个服务的健康检查端点均为 `/healthz`。

## 🏗️ 架构设计

MioAgent 保持清晰、易于升级的分层：单一 Node.js 控制面负责鉴权、配额、SQLite 状态、MCP 凭证与沙盒调度，常驻 DSH 热池通过零 stdio 进程内工具执行任务；上游 `dsh-standalone/` 运行时始终零修改。

![MioAgent v4 Architecture](docs/v4-architecture.svg)

<details>
<summary><b>技术细节：KV-Cache 提示词分层与无状态交互链路</b></summary>
<br />

![KV-Cache Prompt Layering and Stateless Flows](docs/v4-prompt-and-flows.svg)

- **共享静态前缀**：按 DSH 原生顺序拼装 `harness:identity`（`-1000`）→ `deployment:persona-prefix`（`0`，自动插值 `{{model}}`）→ 精简版 `mio:runtime-prefix`（`150`），后接 13 个进程内工具 Schema，同模型多租户前缀逐字节一致。
- **增量追加上下文**：人格、技能、记忆与 MCP 目录在会话首次冻结；后续轮次只追加简短变更提示与原生 `model-selection` 模型切换通知。
- **零等待选择卡片**：选择卡片保存在 SQLite（`pending → answered | skipped | dismissed`，重复提交返回 `409`）。用户提交后直接作为下一轮输入调度给任意空闲 worker。
- **分支严格隔离**：Fork 出来的分支对话永远不会复用父会话的子代理。

</details>

<details>
<summary><b>目录结构、环境变量与常用运维命令</b></summary>
<br />

#### 目录结构

| 路径 | 职责 |
| :--- | :--- |
| [`boot.mjs`](boot.mjs) | 纯 Node.js 统一启动入口（默认端口 `8790`） |
| [`apps/mio-node/src/`](apps/mio-node/src/) | 控制面、DSH 热池封装、SQLite 存储、MCP 网关、子代理调度与业务插件 |
| [`packages/l1_dsh_engine/bridges/`](packages/l1_dsh_engine/bridges/) | DSH 热池桥接层、进程内工具插件与共享系统提示词 |
| [`services/sandbox-browser/`](services/sandbox-browser/) | 多 Profile 云端 Chrome 桌面与 CDP 服务（默认端口 `8902`） |
| [`web/`](web/) | Editorial 前端工作台（暖纸 / 夜间主题、离线 KaTeX） |
| [`dsh-standalone/`](dsh-standalone/) | 可独立升级的 DSH 运行时配置模板与更新脚本 |
| [`tests/v4/`](tests/v4/) | 架构、并发压测与端到端测试套件 |

#### 常用环境变量

| 变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `DEEPSEEK_API_KEY` | 上游模型 API Key | — |
| `DEEPSEEK_BASE_URL` | 上游 OpenAI 兼容网关地址 | `https://api.deepseek.com/v1` |
| `MIRROR_DEFAULT_MODEL` | 默认模型 ID（`deepseek-v4.1-flash`、`kimi-k3.2-flash`、`minimax-m4`） | `deepseek-v4.1-flash` |
| `MIRROR_HOST` / `MIRROR_PORT` | 服务监听地址与端口 | `127.0.0.1` / `8790` |
| `MIRROR_DATA_DIR` | SQLite 与工作区数据目录 | `./.mio-node-data` |
| `MIO_DSH_POOL_SIZE` | DSH 热池常驻 worker 数量 | `1`（线上建议 `>= 2`） |
| `SANDBOX_BROWSER_URL` | 云端 Chrome 沙盒服务地址 | `http://127.0.0.1:8902` |
| `MIO_COMPACT_THRESHOLD_RATIO` | DSH 自动压缩触发比例 | `0.14` |
| `MIO_COMPACT_RETAIN_TOKENS` | DSH 自动压缩保留最近 Token 数 | `16384` |

#### 构建可选沙盒镜像

```bash
docker build -t dockerdemo/chrome-desktop:latest -f examples/python-sandbox-images/chrome-desktop.Dockerfile .
docker build -t dockerdemo/mio-script-sandbox:latest -f Dockerfile.script-sandbox .
```

#### 升级 DSH 与运行测试

```bash
# 平滑升级 DSH 运行时（无需重新打补丁）
node dsh-standalone/scripts/update-dsh.mjs

# 架构契约、安全不变量、1000 租户压测与真实 DSH 热池冒烟测试
npm run test:v4:arch

# v4 端到端测试套件
npm run test:v4
```

</details>

## 🔒 安全设计

- **带外租户隔离**：内部工具调用全部使用网关签发的 HMAC 能力令牌鉴权，不信任用户输入中的伪造身份声明或假目录标签。
- **沙盒人工审批**：启动云端浏览器与执行离线脚本强制人工确认（`RL-01`）；L2 系统连接器永久只读（`RL-03`）。
- **网络与凭证防护**：`curl_fetch` 与远程 MCP 启用 SSRF 检查与 DNS pinning，租户 MCP 凭证采用 AES-256-GCM 加密存储。
- **密钥零入库**：`.env`、`model.env`、`.mcp_master.key`、`.mio-node-data/`、`*.sqlite*` 等敏感文件均已通过 [`.gitignore`](.gitignore) 排除。

## 🗺️ 路线图

- [x] 纯 Node.js v4 运行时、DSH 热池与零 stdio 进程内工具
- [x] 单容器多 Profile 云端 Chrome 沙盒、人工接管与关窗恢复
- [x] 原生 `{{model}}` 提示词分层、会话内 `model-selection` 注入与离线 KaTeX
- [x] 并行子代理与实时双向请示（`ask_parent` / `reply_subagent`）
- [x] 数据库持久化零等待选择卡片与按日配额（游客 10M / 登录账号 30M）
- [ ] 多 Agent 群聊协作工作台、共享看板与即时内部通信
- [ ] PostgreSQL / Redis 生产级适配器与多节点水平扩容
- [ ] 插件与工具包扩展生态

## 🤝 参与贡献与致谢

欢迎提交 Issue、PR 或产品建议。更多设计文档请查看 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 与 [`docs/LAYER-CONTRACTS.md`](docs/LAYER-CONTRACTS.md)。

感谢 **DeepSeek Harness (DSH)**、**Playwright** 与 **KaTeX** 等开源项目。
