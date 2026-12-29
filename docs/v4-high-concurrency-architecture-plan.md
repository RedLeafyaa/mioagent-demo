# MioAgent v4 高并发多租户混合云架构设计计划

## 一、背景与现状瓶颈

基于 `dockerdemo`（分支 `feat/v4-architecture`）盘点，纯 Node v4 原型（`apps/mio-node/src/dsh-runner.ts`）存在以下瓶颈：

1. **并发内存爆炸**：每条并行对话冷启动 `1 个 dsh + 4 个 stdio-mcp.ts = 5 个 Node 进程`（约 350–550 MB/并发），4核8G 极限仅 10–15 并发。
2. **流式与监听瓶颈**：纯 Node 版未接入暖池且未实时推送正文 `text-delta`；共享的 `dsh-daemon-bridge.js` 原先每会话挂载 3 个全局 `ctx.on` 监听器（O(N) 广播）且空闲会话默认留存 10 分钟。
3. **无状态漂移断层**：本地 SQLite、内存 `wsHub`、启动随机密钥及本地 `.skills/` 文件无法支撑「云平台无状态容器弹性扩缩 + 自有服务器数据库与沙盒」的混合云拓扑。

## 二、总体目标与三大信任域

在不计入重型沙盒容器的前提下，单台 **4核8G** 节点目标承载 **600–1000 个不同租户并行对话**（纯对话单并发增量约 **2–4 MB**），并支持多容器任意漂移、不断流、不丢记忆、不跨租户越权、保住 KV Cache。

| 信任域 | 承载能力 | 隔离机制 | 内存成本 |
| :--- | :--- | :--- | :--- |
| **Zone A：无状态对话编排** | LLM 流式、记忆/文档/偏好、分支、委托调度 | 固定 `DshWarmPool(N)`（默认 2，4C8G 建议 4）+ 禁 FS/Shell/内置 subagent + 带外 HMAC 令牌 + `agentCtx` 绑定 | ~2–4 MB / 并发 |
| **Zone B：外部网络与私有 MCP** | `curl_fetch`、租户私有远程 MCP | 独立 `McpGateway`（凭证 AES-256-GCM 加密落盘、仅出站前解密、SSRF + DNS Pinning、实时停用拦截） | 固定池化，0 每对话子进程 |
| **Zone C：代码与浏览器执行** | 脚本终端、真 Chrome 云端浏览器 | Docker / Kata MicroVM 硬隔离，部署于自有服务器独立伸缩 | 按需唤醒 + 排队 + 空闲回收 |

## 三、核心模块设计

### 1. L1 常驻 DSH 暖池与进程内工具插件
- **`packages/l1_dsh_engine/bridges/dsh-daemon-bridge.js`**：
  - 保留全部既有 NDJSON `op`（`ping`/`run`/`cancel`/`dispose_session`/`shutdown`）与事件结构，100% 兼容 Python v3。
  - 将每会话 3 个全局 `ctx.on` 改为 **3 个单全局监听器 + `Map<agent, entry>` / `Map<session, entry>` O(1) 路由分发**。
  - 支持 `capabilityToken`、`depth`、`scope`、`disposeAfterTurn`（回合结束即焚）及 `stats` 查询（RSS/在途任务/缓存会话/累计处理数）。
- **`packages/l1_dsh_engine/bridges/dsh-mio-tools-plugin.js`**：
  - 进程内直接注册固定工具集：`platform_settings`、`workspace_tool`、`browser_open_and_extract`、`curl_fetch`、`tenant_mcp_describe`、`tenant_mcp_call`、`delegate_task`。
  - 租户身份仅从 `globalThis.__mioAgentAuth.get(exec.agent.id)` 读取，缺失直接报错 `AUTH_CONTEXT_MISSING`，绝不回退 `anon`，彻底消除 4 个 `stdio-mcp.ts` 子进程。
- **`apps/mio-node/src/dsh-pool.ts`**：
  - 共享 mode-0600 Cordis daemon `--patch` YAML（禁用宿主机危险工具及内置 `tool-subagent`）。
  - 支持按 `hash(convKey) % poolSize` 粘性路由与故障切换；按 `maxTasksPerWorker` / `maxRssBytes` 优雅排空轮转重启。

### 2. 带外 HMAC 能力令牌与独立 MCP Gateway
- **`apps/mio-node/src/capability-token.ts`**：短命（300s）HMAC-SHA256 能力令牌（`tenantId`/`userId`/`ownerKey`/`conversationId`/`taskId`/`depth`/`scope`）+ AES-256-GCM 私有凭证加解密（`enc:v1:<iv>:<tag>:<ct>`）。
- **`apps/mio-node/src/mcp-gateway.ts`**：
  - `assertSafePublicUrlWithDns`：严格协议校验 + 全解析 IP（IPv4/IPv6）公网校验，拦截回环、内网、链路本地元数据地址与 DNS 重绑定。
  - 权限与状态**实时校验**（不写死在 300s 令牌里）：不存在与跨租户统一返回 `CONNECTOR_NOT_FOUND` 防枚举；停用返回 `CONNECTOR_DISABLED` 并立刻 `AbortController` 熔断在途请求与广播 `connector.revoked`；删除同步销毁凭证与 Schema 缓存。
  - 异步 `tools/list` 缓存 + 失败自动刷新自愈。
  - **KV Cache 友好两级渐进注入**：固定 System Prompt + 固定元工具；首轮 ≤8 个工具给紧凑签名，>8 个给索引目录并按需 `tenant_mcp_describe`；`@连接器` 直通预注入；后续未变更轮次 0 重复注入；中途增删停或改记忆只追加 1 行增量通知，不改历史；摘要压缩后自动重注最新目录与记忆。
  - 防 Tool Poisoning：`<tenant_mcp_catalog untrusted="true">` 围栏 + 截断描述 + 转义用户原文伪造标签。
  - 守住红线：`RL-01`（沙盒永不自动批准）与 `RL-03`（L2 系统内置连接器只读不可删停）。

### 3. 统一数据模型：Postgres RLS 不可变消息树（漂移 + 分支 + 隐藏子代理）
- 提供完整 `POSTGRES_TREE_RLS_DDL`（`messages` 与 `conversations` 开启 `ENABLE / FORCE ROW LEVEL SECURITY`）。
- 单机 `SqliteKvStore` 同步启用 WAL、`busy_timeout=5000` 并实现同构 `MessageTreeStore` 接口：
  - **云端容器漂移**：`WITH RECURSIVE` 从 `head_message_id` 拉取祖先链并在新容器无感冷重建，前缀字节一致保住 KV Cache。
  - **0 拷贝会话分支**：`kind='branch'` 仅新建头指针指向 `fork_at_msg_id`；安全删除只清理孤儿节点，绝不误删被兄弟分支引用的共同祖先。
  - **L2 平级委托子代理**：`kind='subagent'` 在 DSH 上是平级普通会话，在 L2 上记录 `parent_conv_id`/`parent_task_id`/`depth`/`role_label`/`status`/`result_summary`；前端列表固定过滤 `kind IN ('user', 'branch')` 隐藏展示，主对话「动态」按需查轨迹。
  - **4 条硬护栏**：`depth >= 1` 禁用 `delegate_task`（防套娃）、单任务扇出上限 `4`、权限只缩不扩且并发配额归属父租户、主任务取消/超时一键级联取消全部运行中子会话。

### 4. 跨容器协作底座
- `ClusterEventBus`：支持单机共享总线与 `RedisEventBusAdapter` 桥接，承载 `owner:<ownerKey>` WS/SSE 扇出、`cancel:<taskId>` 跨容器取消、`connector.revoked` 实时撤销、会话防重入锁与定时任务领跑锁（防多副本重复执行）。
- `TenantConcurrencyLimiter`：单租户并发配额限制（游客默认 3，注册用户默认 10，子代理计入父租户）。
- 统一 `MIO_INTERNAL_SECRET` 与持久化登录态，容器切换不掉登录。

## 四、四阶段实施与验收清单
- [x] **Phase 1**：`O(1)` 桥接改造 + 进程内工具插件 + `capability-token.ts` + `DshWarmPool` + 正文实时流式。
- [x] **Phase 2**：`McpGateway`（DNS Pinning / 实时熔断 / AES-GCM 凭证隔离 / 渐进目录 / 增量 KV Cache 保护）+ 连接器与记忆版本号。
- [x] **Phase 3**：`cluster-adapters.ts` + `storage.ts` 不可变消息树 + `ws-hub.ts` 跨容器扇出与 `acceptUpgrade` 修复 + 双容器漂移/分支/分布式锁。
- [x] **Phase 4**：`delegation.ts` L2 平级委托子代理 + `dsh-runner.ts` / `server.ts` 全链路接入 + 前端分支同步持久化 + 1,000 租户并发压测与真实 DSH 暖池冒烟验证。
