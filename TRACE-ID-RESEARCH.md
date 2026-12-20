# 可溯源哈希 ID 调研与设计建议（v80）

> 性质：**纯调研 + 设计建议**，未修改任何产品代码、测试或配置。文中所有 `*_...` 示例 ID 都是用一个**演示密钥**（`v80-demo-id-key`）按本文规则算出的，仅用于实现时核对指纹，不是生产数据。
> 调研时间：2026-12-20（Asia/Shanghai）。对象：[`mirror-gateway`](mirror-gateway/)（含 [`auth.js`](mirror-gateway/auth.js)、[`server.js`](mirror-gateway/server.js)、各 store）、[`web`](web/)、[`dsh-standalone`](dsh-standalone/)。
> 目标：对话组/turn、会话、任务、权限审批/授权、MCP 连接器、浏览器沙盒、脚本沙盒、回执、grader、知识 `sourceId` 都拥有**可溯源、可验证、不可伪造、生命周期可审计**的哈希 ID。
>
> **重要（调研期间观察）**：本仓库在本次调研的同一时间窗内已出现并行的 `v80-hashid` 实现（[`mirror-gateway/trace-id.js`](mirror-gateway/trace-id.js) + 各 store 的 `traceId` 字段 + `GET /api/mirror/trace/:id`）。本文件 §5–§10 是调研得出的**目标契约**（示例 `conv_...`、128-bit、独立密钥、tombstone/审计）；**§14 是对该并行实现（`cv_...`、80-bit、共享 `MIRROR_TOKEN_SECRET`、registry 校验）的逐项对照评审与加固建议**。短期若以已落地实现为准，请优先采纳 §14.4 的低风险加固；中期再按目标契约演进或明确保留现有格式。两套示例向量分别见 §5.6 与 §14.5。

---

## 0. 结论摘要

1. **采用带密钥派生的 ID（HMAC-derived ID）作为资源主 ID**：`<prefix>_<26 位小写 Crockford Base32>`（HMAC-SHA-256 截断 128 bit）。输入固定为 `v1 + tenantId + userId + conversationId + parentId(s) + 序号/nonce`；**默认不把 `createdAt`、展示名、正文内容、路径（可变字段）放进派生输入**。
2. **三种东西分开，不要混成一种 ID**：
   - 身份/归属可验证：**HMAC-ID**（只有持有 ID 密钥的一方能重算、能验伪；不能对外公开验证）；
   - 内容完整性：**`sha256:<64 hex>` 内容摘要**（回执正文、知识原文、MCP 工具描述快照等，任何人可重算）；
   - 对外证明“谁签发”：可选的 **Ed25519 签名**（回执/审计检查点）。公开可验证性不能靠 HMAC 获得。
3. **ID 不是权限**。所有读取/审批/控制仍必须在服务端按 `ctx = (tenantId, userId, conversationId)` 做对象级授权（OWASP API1 BOLA）；跨范围一律返回 `404`，避免存在性泄漏。MCP 规范也要求会话 ID 用 CSPRNG 随机值且“不得用会话做认证”。
4. **前缀 + 派生输入**已逐资源给出（§6 与 §5.6），并用演示密钥算出 17 个可复算示例（§5.6）。核心链：`conv_ → task_ → {grp_, trn_, apr_, bact_, rcpt_, grade_} → {sbx_, ssbx_ → srun_}`；知识 `lib_/upl_/art_` 与 `mcp_`、`grant_` 挂在 owner 上，再经审计事件与 task 关联。
5. **可追溯 ≠ 只有 ID**：每个记录要保存父 ID；另加 append-only 审计日志（hash chain + checkpoint + 可选签名），保证“ID → 记录 → 父链 → 审计”双向可查；当前多个 store 会裁剪历史（receipts、tasks、connector approvals 等），**裁剪必须同时写 tombstone/审计，不能静默丢 ID**。
6. **生命周期**：ID 永不复用；删除写 tombstone（保留到审计保留期），保留期后可返回 `410 Gone`；沙盒回收只销毁运行时，`sbx_/ssbx_/srun_` 记录保留元数据；序号计数器不得随裁剪重置（或改用 128-bit 随机 nonce）。
7. **迁移采用“别名表 + 双写双读 + 拓扑回填”**，不搞一次性切换。旧 ID 形态全部保留兼容：会话 `main-<uuid>`、任务 UUID、Receipt 12-hex、Grader 12-hex、知识 `(lib|upl|art)_<sha1 16hex>`、脚本沙盒 `ss_/ssrun_<16hex>`、前端 groupId 20-hex FNV。新 ID 由旧身份做 nonce 确定性回填，可重跑、可回滚。
8. **不选 ULID/Snowflake 做主 ID**：它们解决的是排序/分布式唯一，不绑定归属与父链，且会泄漏创建时间；随机 UUID 继续作为 nonce / 基础设施 correlation ID。W3C Trace Context / OpenTelemetry 是另一层（请求追踪），不与产品溯源 ID 混用；需要时把产品 ID 放进 span 属性。
9. **与并行落地的 `v80-hashid` 对照（详见 §14）**：该实现已做到“每资源前缀 + HMAC + owner/parent 派生 + 跨用户 404 + 父链查询 + 增量 `traceId` 字段”，方向正确；主要差距是 **80-bit 截断偏短、复用 `MIRROR_TOKEN_SECRET` 且无 kid/轮换、verify 依赖会被 LRU/TTL 淘汰且删除即遗忘的 registry、无 tombstone/审计链/内容摘要、脚本 run 与浏览器请求没有独立 trace ID、知识的 `src_` 随会话变化需解耦**。这些应在落地早期修正，越晚改成本越高。

---

## 1. 调研范围与方法

- 检索并精读了以下一手材料（链接见 §13）：W3C Trace Context、OpenTelemetry Traces、ULID 规范、OCI Content Descriptors、W3C PROV 概览、Stripe 幂等请求文档、IETF `Idempotency-Key` 草案（draft-ietf-httpapi-idempotency-key-header-07）、OWASP API Security API1:2023（BOLA）、MCP 2025-06-18 Security Best Practices、OWASP LLM Top 10 相关页（LLM01/LLM06/LLM10）等；RFC 9562（UUID）、RFC 2104（HMAC）、RFC 9162（Certificate Transparency）作为规范背景引用。
- “可验证/可伪造”的结论按密码学性质推断；安全结论按“攻击者不知道密钥、可读取/篡改存储、可通过 API 交互”的威胁模型评估。
- 对本项目做了只读盘点（§3），未运行任何修改或迁移。

---

## 2. 业界实践梳理

### 2.1 相关性追踪 ID：W3C Trace Context / OpenTelemetry

- W3C `traceparent` 格式为 `version-trace-id-parent-id-trace-flags`：`trace-id` 是 **16 字节（32 位小写 hex）**、`parent-id` 是 **8 字节（16 位小写 hex）**；全 0 非法。规范强调 trace-id 的**唯一性/随机性**、跨系统传播、隐私与信息暴露风险。([W3C Trace Context](https://www.w3.org/TR/trace-context/))
- OpenTelemetry 中一个 trace 是由 `trace_id` 串联的 span 树/DAG；每个 span 带 `span_id` 与 `parent_id`，核心机制是**上下文传播**。([OpenTelemetry Traces](https://opentelemetry.io/docs/concepts/signals/traces/))
- 性质：**相关性句柄**，不是防伪标识。任何人都可以声称自己属于某个 trace-id；它不绑定租户、不证明父子关系，也不用于授权。

**启示**：产品溯源 ID 与可观测性 trace 是两层。可以把 `task_`/`evt_` 作为 OTel span 属性，或另外生成 OTel trace-id；不要让“随机 trace-id”承担“归属可验证”的职责。

### 2.2 幂等键：Stripe 与 IETF 草案

- Stripe：`Idempotency-Key` 由**客户端生成**、唯一；建议用 **UUID v4** 或足够熵的随机串；最长 255 字符；API v1 下服务端**至少 24 小时后删除**，之后同 key 视为新请求；如果同 key 但参数不同会报错；不能用作敏感数据载体。([Stripe Idempotent requests](https://docs.stripe.com/api/idempotent_requests))
- IETF 草案：key **不得在载荷不同的请求间复用**；服务端应定义过期策略；可配合“指纹”（对载荷整体/选定字段做校验和、摘要、签名）；处理顺序上先**校验 key 格式**再查找；建议把 client key 与**仅服务端知道的客户端属性**组合成复合查找键；Security Considerations 明确指出低熵 key 可被猜测，导致**读取他人幂等缓存**或注入。([IETF draft-ietf-httpapi-idempotency-key-header-07](https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-07.html))

**启示**：
- 用派生 ID 时，查找必须是**复合键** `(tenantId, 资源类型, id)` 或先校验所属 `ctx`，不能只拿一个短 ID 全局查；
- 派生 ID 可以天然充当“同一逻辑对象”的幂等键（固定输入 → 固定 ID），但前提是输入恰好等于业务身份；接收、查询仍要校验格式、限制生命周期；
- 客户端提交的 ID 只可作为“目标引用”，绝不可作为“新资源 ID 由客户端决定”。

### 2.3 内容寻址 ID：OCI digest / Git / Merkle DAG

- OCI Descriptor 的 `digest` 形如 `algorithm:encoded`（如 `sha256:` + 64 位小写 hex），是**内容标识符**；消费来自不受信任来源的内容前应**重新计算摘要验证**；大小也应先校验；对同一内容可通过 canonicalization 保持 ID 稳定。([OCI Content Descriptors](https://github.com/opencontainers/image-spec/blob/main/descriptor.md))
- Git 对象名（blob/tree/commit）同样是内容/对象寻址，引用关系构成 Merkle DAG；摘要不是“作者/租户”证明。

**启示**：内容 ID 只绑定**字节内容**，不能绑定“谁在何时为谁创建”。它适合回执正文、知识原文、MCP 工具描述快照、脚本源码/输出等，不适合作为可变业务记录的主 ID（内容一变 ID 就变，或需要另建版本表）。

### 2.4 时间有序 / 分布式唯一 ID：ULID、UUIDv7、Snowflake

- ULID：48-bit 毫秒时间戳 + 80-bit 随机数，26 字符 Crockford Base32，可按字典序排序，支持同毫秒单调递增。([ULID spec](https://github.com/ulid/spec))
- RFC 9562 的 UUIDv7 也是时间有序 + 随机；v5 是“命名空间 + 名字 → SHA-1”的确定性 UUID；v8 留给自定义布局。([RFC 9562](https://www.rfc-editor.org/rfc/rfc9562))
- Snowflake：典型 64-bit 布局（时间戳 + 机器/worker + 序列），解决分布式唯一与有序（如 [Snowflake ID](https://en.wikipedia.org/wiki/Snowflake_ID)）。

**启示**：这类 ID 可读、可排序、适合数据库索引，但**不绑定归属/父链，也没法校验是否被篡改/迁移**；时间戳还暴露创建时间、受时钟回拨影响。排序需求用独立的 `auditSeq`/`createdAtMs` 字段即可，不必把它编码进产品 ID。

### 2.5 确定性 / 命名 ID：UUIDv5、普通 SHA 截断

- UUIDv5（RFC 9562 继承自 RFC 4122）由“命名空间 + 名字”的 SHA-1 派生；**任何知道命名空间和名字的人都能离线算出同一个 ID**；UUIDv8 可自定义。([RFC 9562](https://www.rfc-editor.org/rfc/rfc9562))
- 这对“公开的内容/名称去重”是优点，对安全标识是缺点：
  - 可被**离线枚举/确认**（给定候选名字，算出 ID 与目标比对）；
  - 可被任何人**伪造**一个格式正确、派生正确的 ID；
  - 不含归属/密钥，无法发现记录被迁移到别的租户。

**启示**：普通 SHA/命名 UUID 只用于**公开、非安全、内容/名称寻址**的场景。本项目知识 `sourceId` 目前用 `sha1(sourceType\0sourceRef)` 截断 16 hex，属于这一类——它解决“稳定索引”，不解决“防伪造/防跨租户重放”，且 64-bit 截断偏短。本提案将其升级为 HMAC 派生 + 独立内容摘要（见 §6.11、§10）。

### 2.6 带密钥的派生标识：HMAC-derived ID

- HMAC（RFC 2104）是消息认证码：只有持密钥者能生成/验证；无密钥的一方不能构造合法 tag，也不能离线验证（因为要重算就需要密钥）。([RFC 2104](https://www.rfc-editor.org/rfc/rfc2104))
- 用作 ID 时，它是“**对一组归属字段的密钥化承诺**”：
  - 不知道密钥 → 无法伪造 ID、无法暴力枚举（输入有足够熵时）；
  - 知道密钥（服务端/离线审计方）→ 用记录里的字段重算，**无需信任数据库**即可发现 ID 与字段不一致（被改租户、改父链、改序号、移库等）；
  - ID 本身不暴露 tenant/user 明文（不像把字段拼进 ID），也便于做类型/域名隔离。
- 需要注意：截断长度、密钥管理/轮换、域名分离（每个类型独立子密钥）、恒定时间比较、不要把它当 bearer token；以及“**公开可验证**”是做不到的（那要非对称签名）。

### 2.7 溯源模型与防篡改审计

- W3C PROV 把 provenance 定义为“关于 entities、activities、agents 的信息”，用于评估数据的质量、可靠性、可信度；核心是**实体—活动—责任人**及派生关系。([W3C PROV Overview](https://www.w3.org/TR/prov-overview/))
- 光有“每行记录的 ID”不够，需要**事件日志**和**防篡改结构**：典型做法是 hash chain 或 Merkle tree + signed checkpoint（Certificate Transparency 的 RFC 9162/6962、Google Trillian 都是这个模式）。它只能证明“日志自某检查点以来未被改”，前提是检查点/根哈希被可信地保存或签名。

**启示**：审计日志要独立于业务列表的裁剪；每条事件 `hash = H(prevHash || 事件规范字段)`，定期产出 checkpoint（可 Ed25519 签名）；ID 的“删除后仍可追溯”依赖 tombstone 事件。

### 2.8 授权原则与随机性（ID 不是权限）

- OWASP API Security API1:2023（BOLA）：对象 ID 可以是递增整数、UUID 或任意字符串；漏洞根因是**服务端只凭客户端传来的 ID 取对象而不做对象级授权**。防护要求：每个使用客户端输入 ID 的函数都做授权检查；**优先使用随机、不可预测的 GUID**；用测试覆盖。([OWASP API1:2023](https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/))
- MCP Security Best Practices：会话劫持部分要求 **MCP Server 不得用 session 做认证**，会话 ID 必须使用**CSPRNG 生成的不可预测非确定性值**，并建议绑定用户（如 `<user_id>:<session_id>`）且可轮换/过期；还列出 Confused Deputy、Token Passthrough、SSRF、Local MCP Server Compromise、OAuth URL 校验、scope 最小化等。([MCP Security Best Practices](https://modelcontextprotocol.io/specification/2025-06-18/basic/security_best_practices))

**启示**：
- 溯源 ID 是**定位符**，不是授权凭证；每次访问都要“服务端 ctx + 记录归属校验”；跨拒绝时返回 404。
- 会话/沙盒这类“像凭证”的 ID，要保留 CSPRNG 随机 nonce 并继续用独立 token 认证；派生 ID 里带 nonce 只是为防止 ID 可预测，不意味着可以免 token。

### 2.9 方案对比与选型

| 方案 | 唯一 | 防伪造 | 可离线重算 | 绑定归属/父链 | 泄露结构/时间 | 适合 |
|---|---|---|---|---|---|---|
| 自增/计数 ID | 是（单库） | 否 | 否 | 否 | 是（序号/规模） | 内部排序（不推荐对外） |
| 随机 UUID v4 | 概率 | 否 | 否 | 否 | 否 | nonce、幂等键、相关性 ID、会话 token |
| ULID / UUIDv7 / Snowflake | 是/概率 | 否 | 否 | 否 | **是（时间）** | 有序存储、日志定位 |
| UUIDv5 / 普通 SHA 截断 | 是/概率 | **否** | **任何人可** | 否 | 可枚举 | 公开内容/名称寻址、非安全去重 |
| 内容摘要 `sha256(content)` | 是（内容） | 仅内容完整性 | **任何人可** | 否 | 否 | 回执正文、原文、工具描述快照 |
| **HMAC 派生 ID** | 概率 + 序号/nonce | **是（无密钥不可）** | **持密钥可** | **是** | 否 | **本提案主 ID** |
| 数字签名（Ed25519） | — | **是（公开可验）** | 公开可验 | 需另设 | 否 | 回执/审计 checkpoint 的对外证明 |

**结论**：用 HMAC-ID 做资源主 ID；用内容摘要做内容完整性；可选签名做对外证明；随机 UUID 仅保留为 nonce/会话 token/基础设施 correlation。

---

## 3. 本项目现状盘点（只读）

> 下表是**调研开始时的基线**。调研过程中并行出现的 `v80-hashid` 已部分改变现状：新增 `mirror-gateway/trace-id.js`、`GET /api/mirror/trace/:id`，并在 receipt/grader/knowledge/connectors/sandbox/script-sandbox/approval-scopes/server 中加入 `traceId` 等字段（多数为增量字段，旧 ID 仍为主键或保留）。该实现的逐项评审见 §14；本表保留用于说明“为什么需要派生 ID”与迁移对象。

| 资源 | 现状 ID | 产生处 | 问题（相对本提案） |
|---|---|---|---|
| 会话 conversation | 前端 `localId('main')` → `main-<uuid>`；服务端缺省 `crypto.randomUUID()` | [`web/js/state/ids.js`](web/js/state/ids.js)、[`web/js/state/conversations.js`](web/js/state/conversations.js)、[`mirror-gateway/tenant/user-context.js`](mirror-gateway/tenant/user-context.js) | 纯随机、不绑定 owner；同一用户删除后若复用同一 label 可能复用同一标识；无父链 |
| 任务 task | `crypto.randomUUID()` | [`mirror-gateway/server.js`](mirror-gateway/server.js)（约 2341 行）、[`mirror-gateway/tenant/registry.js`](mirror-gateway/tenant/registry.js)（约 50 行） | 不绑定 tenant/user/conversation；仅随机 |
| 对话组 groupId | 20 位 hex，**FNV-1a(32)×3** 派生自 `taskId + messageId` | [`web/js/state/timeline.js`](web/js/state/timeline.js)（`messageGroupId`） | 已确定性派生，但**非密码学哈希、无密钥、可离线重算伪造**；只有 20 hex |
| 审批 approvalId | 上游 DSH/bridge 下发的 opaque ID | [`mirror-gateway/approval-store.js`](mirror-gateway/approval-store.js) 等 | 网关没有自己的可验证 ID；审批与 session/task 关联字段不完整（仅登记时补全）；来源/父链无法从 ID 验证 |
| 权限授权 grant | 无 ID：`approval-scopes.json` 里按 host/action 字符串存 `always|never`；`autoApproveAll` 布尔 | [`mirror-gateway/approval-scopes.js`](mirror-gateway/approval-scopes.js) | 无稳定 ID、无逐条审计；变更只有覆盖式状态 |
| MCP 连接器 | 用户自定义 `id`（connectorId）+ 内置 `local-browser` | [`mirror-gateway/connectors/store.js`](mirror-gateway/connectors/store.js) | 用户可控/可展示的 id 不适合做不可变主 ID；无派生归属；审批是 per-conversation 的 connectorId map，无审批/同意记录 ID |
| 浏览器沙盒 session | 沿用浏览器 manager 的 sessionId（随机）；HMAC token 的 `sid` = sessionId | [`mirror-gateway/local-chrome-manager.js`](mirror-gateway/local-chrome-manager.js)、[`mirror-gateway/auth.js`](mirror-gateway/auth.js) | 会话 ID 与 token 绑定已有（`verifyToken(token, sessionId)`），但不绑定 owner/conversation；`/api/mirror/sessions` 直接返回 `manager.listSessions()`，**从代码看可能未按 ctx 过滤（需实测确认）** |
| 浏览器沙盒申请 | `requestId = crypto.randomUUID()`；按 ownerKey(tenant,user,conversation) 隔离 | [`mirror-gateway/sandbox/sandbox-store.js`](mirror-gateway/sandbox/sandbox-store.js) | 随机、无派生/验证；ID 本身不体现归属 |
| 脚本沙盒 | `ss_<16 hex>`；运行 `ssrun_<16 hex>`；workspace 按 ctx 隔离 | [`mirror-gateway/script-sandbox.js`](mirror-gateway/script-sandbox.js)（约 1318、1709 行） | 64-bit 随机、截断偏短；不绑定 owner/conversation；run 与 sandbox 仅靠随机 id 关联 |
| 回执 receipt | 12 hex（48 bit）随机，owner 列表内查重；每次追加新记录 | [`mirror-gateway/receipt/store.js`](mirror-gateway/receipt/store.js)（约 313 行） | 短、可猜、仅 owner 本地唯一；不绑定 task/父链；列表按 owner 裁剪（`slice(-items)`）会静默丢历史 |
| grader | 12 hex 随机 `id`，唯一键是 `taskId` | [`mirror-gateway/grader/store.js`](mirror-gateway/grader/store.js)（约 44 行） | 重评 upsert 同一记录但 id 不变（合理）；不绑定 owner/task 到 ID 本身；12 hex |
| 知识 sourceId | `(lib|upl|art)_<sha1(sourceType\0sourceRef) 前 16 hex>` | [`mirror-gateway/knowledge/store.js`](mirror-gateway/knowledge/store.js)（约 176 行） | 公开可重算、64-bit 截断、**不含内容哈希**；换内容同 ID；仅靠 owner 索引隔离（v54 测试覆盖了 tenant 隔离） |
| 现有密钥/认证 | `MIRROR_TOKEN_SECRET` → HMAC-SHA256(base64url) 的会话 token；有 `jti`/`iat`/`exp`/`sid` | [`mirror-gateway/auth.js`](mirror-gateway/auth.js) | 结构可复用（HMAC + 恒定时间比较），但用途是认证；**ID 密钥必须独立**，不能复用同一把密钥 |
| 裁剪/删除 | receipts、tasks、connectors approvals、sandbox store 等有 TTL/上限裁剪；conversation/account 删除有级联清理 | 各 store、[`mirror-gateway/server.js`](mirror-gateway/server.js) | 无 tombstone/审计链；ID 被回收后无法回溯；序号/计数若存在会重置（潜在复用） |

**对本项目特别重要的三个事实**：
1. 已有 HMAC 工具与恒定时间比较写法（[`auth.js`](mirror-gateway/auth.js)），说明零依赖实现 HMAC-ID 成本低；但当前没有独立的 ID 密钥。
2. 前端 `groupId` 已经“确定性派生”，只是用了 **FNV-1a**。升级为 HMAC 是自然演进，且 `groupId` 被反馈、消息操作等用作键，迁移要保留旧值别名。
3. 当前 UID 全部是“随机/可猜 + 授权全在查询时做”；**加入可验证 ID 是提升审计/绑定能力，不是替代授权**。

---

## 4. 设计目标与非目标

**目标**
- G1 每个资源有统一、可读、可复制的 ID：`prefix_ + 短哈希`；类型一眼可辨。
- G2 由不可变字段派生：**改 owner/父链/序号 → ID 不匹配**（可被服务端离线重算发现）。
- G3 不泄露 tenant/user/parent/时间等明文；不知道密钥无法伪造、枚举、离线验证。
- G4 可追溯：ID → 记录 → 父链（DAG）→ 审计事件 → 子资源；提供反向查询 API/CLI。
- G5 生命周期清晰：回收/删除不复用；tombstone；key 轮换；审计保留独立于业务裁剪。
- G6 兼容旧 ID：别名表 + 双写双读 + 可重跑回填；不破坏既有 UI/接口。
- G7 实现简单：Node 内置 `crypto` 即可，零第三方依赖，符合仓库风格。

**非目标**
- 不把 ID 当 bearer token/授权凭证（授权仍由 ctx + 记录校验）。
- 不提供“任何人无密钥公开验证 HMAC-ID”的能力（要公开验证请用签名/内容摘要）。
- 不用 ID 编码时间/租户/user 明文，不做“自解释 ID”。
- 不替换 OTel trace context / W3C traceparent（可并存）。
- 不改写现有业务主键语义（如 grader 仍以 task 为唯一键；knowledge 仍按 sourceRef 索引）。
- 本期不实现产品代码，只给规则/接口/迁移建议。

---

## 5. 格式与密码学规范

### 5.1 格式

```
<prefix>_<tag>
prefix = 3~5 位小写字母（见 §5.2）
tag    = 26 位小写 Crockford Base32（HMAC-SHA-256 截断 128 bit）
```

- 字母表：`0123456789abcdefghjkmnpqrstvwxyz`（无 `i l o u`，避免手抄/字体混淆）。
- 校验正则：`^[0-9a-hjkmnp-tv-z]{26}$`（完整 ID：`^(conv|grp|trn|task|apr|grant|mcp|sbx|bact|ssbx|srun|rcpt|grade|lib|upl|art|evt)_[0-9a-hjkmnp-tv-z]{26}$`）。
- 输入字符统一转小写后再校验；不接受 `_` 之后的额外分隔符/扩展段（保持长度固定，便于日志解析）。
- 128 bit 原因：防碰撞（海量记录下生日碰撞概率 ~1e-18 量级）；防在线猜测；比 UUID 短（总长 27–32 字符），URL/文件/日志安全。
- 可选：对**不落盘、生命周期极短、纯流式**的事件子项（如高频 browser action 事件）可降为 **96 bit → 20 字符**（`hmac[0..12]`），但持久化资源统一用 128 bit/26 字符。**同一 prefix 不得混用两种长度**，否则类型校验复杂；建议先全部 128 bit，确有必要再只对新建的非持久子项启用 20 字符，并用独立 prefix/`idFormat` 区分。
- 记录里同时存 `idFormat: "v1"` 与 `idKid`（见 §5.4），可见 ID 字符串不带 version/kid（保持短而稳定）。

### 5.2 前缀表（建议，含“不复用旧前缀”的约束）

| prefix | 资源 | 生命周期 | 父锚点（逻辑） |
|---|---|---|---|
| `conv_` | 会话 conversation | 持久 | owner（tenant,user）+ label |
| `task_` | 任务 task（一次用户输入触发的执行） | 持久（产品可裁剪，审计保留） | conv_ |
| `grp_` | 对话组 / 消息组（现有前端 `groupId` 的继任） | 持久（消息生命周期） | task_ |
| `trn_` | DSH turn（任务执行内的 `turn_start/turn_end` 轮次；可选） | 可选持久 | task_ |
| `apr_` | 审批请求 approval（一次待决/已决审批） | 持久（审计） | task_ + 上游 approvalId |
| `grant_` | 权限中心授权/站点策略槽（always/never/autoApproveAll 的实体化） | 持久 | owner（tenant,user） |
| `mcp_` | MCP 连接器（自定义或内置） | 持久 | owner（tenant,user） |
| `sbx_` | 浏览器沙盒会话 | 运行时短期；元数据/审计保留 | conv_ |
| `bact_` | 浏览器沙盒请求/动作（acquire/control/审批项） | 短期 | conv_/task_ |
| `ssbx_` | 脚本沙盒实例 | 运行时短期；元数据/审计保留 | conv_ |
| `srun_` | 脚本运行 run | 短期 | ssbx_ |
| `rcpt_` | 回执 receipt | 持久（审计保留） | task_ |
| `grade_` | grader 评分 | 持久（按 task 唯一，重评同 ID） | task_ |
| `lib_` / `upl_` / `art_` | 知识 sourceId（库/上传/产物） | 持久（可重索引） | owner + ref |
| `evt_` | 审计事件（内部；可选） | 审计保留期 | tenant 审计链 |

> 说明：`evt_` 也是 HMAC-ID，但审计事件的主完整性保障是 §8.3 的 hash chain；`evt_` 只是可引用的名字。
> `ten_`/`usr_`/`msg_` 本期不新增：tenant/user 是外部/管理面权威 ID，作为派生输入即可；`msg_` 如需要可派生自 `grp_ + messageId`，但不属于本次要求范围。

### 5.3 派生函数（必须逐字节一致）

```
rootKey          : ≥32 字节 CSPRNG（见 §5.4）
subkey(prefix)   : HMAC-SHA-256(key = rootKey, msg = UTF8("mirror/id/v1/" + prefix))   // 32 bytes
canonical(fields): fields.map(v => {
                       b = UTF8(NFC(String(v)));
                       return ASCII(b.length + ":") || b;      // 但字段间用 "|" 连接
                   }).join("|")                                  // 无尾随 "|"
tag              : HMAC-SHA-256(key = subkey(prefix), msg = canonical(["v1", ...fields]))[0..16]
id               : prefix + "_" + crockfordBase32Lower(tag)
```

- 字段**顺序固定**、全部转义为字符串、NFC 归一化、UTF-8 编码；长度前缀 + `|` 分隔避免“边界歧义”（例如 `ab|c` 与 `a|bc`）。
- `v1` 是派生版本，永远作为第一个字段；prefix 同时决定**类型/域名**。**同一 prefix 的字段列表一旦发布不得改动**（改规则 = 新 prefix 或新大版本 + 别名迁移）。
- 不在输入里放：`createdAt`（默认）、展示名、正文、URL query 中可变部分、密钥/令牌、任意用户可编辑字段。若某资源除了业务字段外仍需唯一性（如 task），加一个**创建时生成且永不复用的随机 nonce**；若同一逻辑对象必须幂等，加业务幂等键（如请求 `Idempotency-Key` 的哈希）而不是随机数。
- 所有值来自**服务端**；客户端提交的 `conversationId`/`connectorId`/`approvalId` 只能作为查找标签/上游引用，不能直接决定新资源 ID（需经过映射/校验）。

### 5.4 密钥管理

- **独立于 `MIRROR_TOKEN_SECRET`**：新增 `MIRROR_TRACE_ID_KEYS`（keyring，如 JSON `[{"kid":"k1","secret":"<base64 32 bytes>"}]`）与当前 `MIRROR_TRACE_ID_KID`；或至少新增 `MIRROR_TRACE_ID_SECRET`。令牌密钥轮换不应让所有历史 ID 失效，反之亦然。
- 未配置时：若允许持久化 ID，建议**启动即拒绝**或生成并写入 `MIRROR_DATA_DIR/trace-id.key`（0600，仅首次；记录警告），不要每次重启随机生成（否则历史 ID 永远无法验证）。仅内存 demo 模式可明确标注“不可离线验证”。
- 根密钥长度 ≥32 字节随机；子密钥按 prefix 派生，彼此独立（一个 prefix 的子密钥泄露不暴露其他 prefix/root）。
- 记录保存 `idKid`（如 `"k1"`）与 `idFormat:"v1"`；校验时用 `idKid` 选历史密钥，不要用“当前密钥”去验全部。
- 轮换：新增 `k2` 作为当前写入密钥；旧记录继续用 `k1` 验证；保留 `k1` 至少到相关记录/审计全部过保留期后；只读保留。轮换改变 `kid`，**不改变派生规则/prefix**。
- 密钥不得传给沙盒/agent/浏览器，不写日志；沙盒 spawn 环境白名单机制（v79 修复）继续适用；避免把 ID 密钥放进网关进程环境后被 `/proc/1/environ` 读取。
- **HMAC-ID 不是签名**：需要外部可验证的签发/存证，另用 Ed25519 对回执或审计 checkpoint 签名。

### 5.5 校验/重算伪代码

```
mint(prefix, fields):
  assert fields are strings, no undefined/null
  return prefix + "_" + b32(HMAC(subkey(prefix), canonical(["v1", ...fields]))[0..16])

verify(record):
  # 1) 格式
  if not FULL_RE.test(record.id) or record.id.split("_")[0] != record.type: return {ok:false, reason:"format"}
  # 2) 从权威字段重新构造 fields（不要只信任 record.idInputs 副本）
  fields = extractFields(record)        # 各资源见 §6；必须来自记录字段本身，如 tenantId/userId/taskId/attemptSeq
  if record.idInputs and !deepEqual(record.idInputs, ["v1", ...fields]): return {ok:false, reason:"inputs_mismatch"}
  # 3) 用 record.idKid 选历史密钥重算
  expected = mintWithKid(record.type, fields, record.idKid)
  return {ok: timingSafeEqual(expected, record.id), keyId: record.idKid, expected}
```

关键点：**保存一份 `idInputs` 仅用于自描述/调试，校验必须以记录字段重新提取的输入为准**；否则篡改者可以同时改字段与 `idInputs` 而让重算“通过”。

### 5.6 演示向量（演示密钥；仅用于实现核对）

- 根密钥（UTF-8）：`v80-demo-id-key`；子密钥 = HMAC-SHA-256(rootKey, `mirror/id/v1/<prefix>`)；tag 取 HMAC 输出前 16 字节；Crockford 小写 Base32。
- 公共字段：tenant = `acme`，user = `u_1024`。
- 派生顺序（拓扑）：先 `conv_`，再 `task_`，再其它；下表输入中出现的父 ID 均为**新 ID**。

| 资源 | fields（`v1` 之后，按序） | 结果 |
|---|---|---|
| 会话 | `acme`, `u_1024`, `main-6f1c2a9e-4b8d-4c2e-9a60-3f7d2b1e8c44` | `conv_k5r4mrr0dmabmpme7kaqewrvyc` |
| 任务 | `acme`, `u_1024`, `conv_k5r4mrr0dmabmpme7kaqewrvyc`, `8f3b2c1d-5e6a-4f70-9b81-2c3d4e5f6a7b` | `task_dqjymb1zq14fknmqwtyr96v9tc` |
| 对话组 | `acme`, `u_1024`, `conv_k5r4mrr0dmabmpme7kaqewrvyc`, `task_dqjymb1zq14fknmqwtyr96v9tc`, `m0` | `grp_g80ze48dga49chy5n1tr0cmhsm` |
| turn | `acme`, `u_1024`, `conv_k5r4mrr0dmabmpme7kaqewrvyc`, `task_dqjymb1zq14fknmqwtyr96v9tc`, `1` | `trn_mf7a5sdh87gf8k8rbmr9ga0gj4` |
| 审批 | `acme`, `u_1024`, `conv_k5r4mrr0dmabmpme7kaqewrvyc`, `task_dqjymb1zq14fknmqwtyr96v9tc`, `apr-dsh-7c1e9a2b` | `apr_kcj4j3w2s4kb9hmhpnpf2as4jr` |
| 授权 | `acme`, `u_1024`, `site`, `example.com` | `grant_4gmtw08wsky19eb6ehs68qc578` |
| MCP 连接器 | `acme`, `u_1024`, `builtin`, `local-browser` | `mcp_ffw2kzry5444necnf5aqa43nk8` |
| 浏览器沙盒会话 | `acme`, `u_1024`, conv_…, `browser-1b7d64a0-2c9e-4f3a-8d51-9e0b7a6c5d4f` | `sbx_ep13h2ad7cqpcq0cwnjfrfqtqg` |
| 浏览器沙盒请求 | `acme`, `u_1024`, conv_…, task_…, `req-3a2f1c9d-7b6e-4a5d-8c9f-1e2d3c4b5a6f` | `bact_ab39b7cz1fcnma1ebmv51xjkdr` |
| 脚本沙盒 | `acme`, `u_1024`, conv_…, `ss_1a2b3c4d5e6f7a8b` | `ssbx_9md6v770bbtyw2amtv2bya7jr8` |
| 脚本运行 | `acme`, `u_1024`, conv_…, `ssbx_9md6v770bbtyw2amtv2bya7jr8`, `1` | `srun_kxe8rsrz5qz46ykge6gdq8kfww` |
| 回执 | `acme`, `u_1024`, conv_…, task_…, `1` | `rcpt_d70npe9tv8ck0zfpb9jz7sabz0` |
| grader | `acme`, `u_1024`, conv_…, task_… | `grade_wgkwc39x14m082xaenmj8wsgdw` |
| 知识（库） | `acme`, `u_1024`, `lib`, `docs/notes/rag.md` | `lib_zh2qf33m9peghrkbpe7a3dzsvr` |
| 知识（上传） | `acme`, `u_1024`, `upl`, `upl_9f8e7d6c5b4a39281706` | `upl_bcrz8dtc5abyftkbszqfghyp90` |
| 知识（产物） | `acme`, `u_1024`, `art`, `art_1a2b3c4d5e6f7a8b` | `art_h5ay2dfj7daevcfbd7c65gk7eg` |
| 审计事件 | `acme`, `7` | `evt_6rcrqfqz95sqmsnbeymn1nh6w0` |

**参考实现（将来可放进 `mirror-gateway/trace-id.js`；当前未创建）**：

```js
import crypto from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const FULL_RE = /^(conv|grp|trn|task|apr|grant|mcp|sbx|bact|ssbx|srun|rcpt|grade|lib|upl|art|evt)_[0-9a-hjkmnp-tv-z]{26}$/;

function base32(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(value >> bits) & 31]; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function canonical(fields) {
  return fields.map((v) => {
    const b = Buffer.from(String(v).normalize('NFC'), 'utf8');
    return `${b.length}:${b.toString('utf8')}`;
  }).join('|');
}

export function subkey(root, prefix) {
  return crypto.createHmac('sha256', root).update(`mirror/id/v1/${prefix}`).digest();
}

export function mint(root, prefix, fields) {
  const tag = crypto.createHmac('sha256', subkey(root, prefix))
    .update(canonical(['v1', ...fields])).digest().subarray(0, 16);
  return `${prefix}_${base32(tag)}`;
}
```

> 注意：该 `base32()` 依赖 `bits` 每轮消费后 <13、用 `& 31` 取 5 bit，已用 §5.6 向量验证；实现时仍应配固定向量单测，避免后续改写引入编码差异。

---

## 6. 各资源派生规则（字段顺序即 canonical 顺序）

> 通用约定：所有字段在 `v1` 之后；`tenantId`/`userId` 取服务端已归一化的值；父 ID 必须是**新格式 ID**；迁移/回填时按拓扑顺序（conv → task → 其它）。示例见 §5.6。括号中的“非空”要求需在实现中校验：缺失父 ID 的记录不得铸造（防止“半成品”挂到错误范围）。

### 6.1 会话 `conv_`
- fields：`tenantId, userId, legacyConversationId`（当前 `conversationId` 标签，如 `main-<uuid>`）。
- 说明：`conversationId` 是客户端/服务端协商的**标签**，作为 nonce 使用；同一 owner 下该标签一旦使用即“已消费”，删除后不得重新分配（否则 `conv_` 复用）。若客户端用已删除 label 再次创建，服务端应拒绝（409）或分配新 label/新 nonce，生成新 `conv_`。新会话 label 建议由服务端生成 128-bit 随机值；缺省 `crypto.randomUUID()` 满足。
- 记录字段：`{ id: conv_, legacyConversationId, tenantId, userId, createdAtMs, idKid, idFormat, deletedAt? }`。
- 作用：把客户端 label 与不可伪造的 owner 绑定；同一 label 在不同 user/tenant 下得到不同 `conv_`，防止跨用户“撞 label”导致数据混用。

### 6.2 任务 `task_`
- fields：`tenantId, userId(owner), conv_, nonce`。
- `nonce`：新建时服务端生成的 128-bit 随机值（hex/base32），**永不复用**；迁移时用旧 `taskId`（randomUUID）作为 nonce，使回填可复现；若接入幂等请求，可令 `nonce = "idem:" + sha256(tenantId|userId|conversationId|Idempotency-Key)`（需先校验 key 格式；此时重试同一 key 得到同一 task_，配合唯一约束做到幂等）。
- 记录新增：`traceId`（即 `task_`）、父 `conversationId`（用 `conv_`）及原 `taskId` 作为 `legacyId`（如保留旧字段名需注意与 token `sid` 等下游).
- 示例见 §5.6。

### 6.3 对话组 `grp_`
- fields：`tenantId, userId, conv_, task_, messageId`。
- 复刻现有 FNV 派生输入（`taskId + messageId`）并加入 owner/父链；`messageId` 为空时用空串（保持现有 `messageGroupId` 对空值的处理）；同一 DSH 事件重放不会改变 ID。
- 记录/事件字段：`groupId` 从前端 FNV 20-hex 切换为 `grp_...`；保留 `legacyGroupId`（FNV）用于旧消息/反馈兼容。**反馈、消息操作、举报等仍接受旧 groupId 的 API 必须做别名解析**。

### 6.4 turn `trn_`（可选持久化）
- fields：`tenantId, userId, conv_, task_, turnIndex`（DSH `turn_start/turn_end` 事件里的 `turn`，从 0/1 起始按实际流；同 task 内必须唯一，否则用 `(turnIndex, dshSessionId)` 或事件序号）。
- 若 turn 事件不落库，可不铸造 ID，仅在事件中引用 `task_` + `turnIndex`。
- 与现有概念的关系：当前 `task` 是一次用户输入触发的执行，DSH 在一次 task 内会有多个 turn（模型轮次）；**不是同一个东西**，所以 `trn_` 挂在 `task_` 下，`grp_` 是 UI 消息组（消息级）。——这避免把“用户的一轮”和“模型的一轮”混为一谈。

### 6.5 审批 `apr_`
- fields：`tenantId, userId, conv_, task_, upstreamApprovalId`（DSH/bridge 下发的 opaque `approvalId` 原值）。
- 保留上游 ID 作为转发/去重键；`apr_` 是网关侧可验证 ID，用于审计、回溯、与 grant/task 关联。记录补全 `conversationId/taskId`（现 ApprovalStore 只在 register 时可补；应从创建事件/上游事件全量绑定）与 `idKid`。
- 审批决定（decision/scope/decidedAt/decidedBy）是待审对象的**状态**，不参与 ID 派生；每次决定写一条审计事件（见 §8.3）。

### 6.6 授权 `grant_`
- fields：`tenantId, userId, scopeKind, canonicalScope`。
  - `scopeKind = "site"`：`canonicalScope = normalizeHost(host)`（沿用 `approval-scopes.js` 的小写 host[:port] 规则）；`scopeKind = "action"`：action 规范化串；`"all"`：`autoApproveAll` 槽位（值 `"*"`）。
- 同一个 scope 槽位的 ID 稳定；`always/never` 是槽位状态（可翻转），翻转写审计事件。记录需增加 `id`；旧 `approval-scopes.json` 可按 owner 下每个 site/action/auto 回填。
- `grant_` 不纳入 conversation：因为授权是 per (tenant,user) 记忆，跨会话生效是设计语义；这也让跨会话“是否被永久授权”可审计。

### 6.7 MCP 连接器 `mcp_`
- fields：`tenantId, userId, connectorKind("builtin"|"custom"), stableKey`。
  - builtin：`stableKey = 内置 id`（如 `local-browser`）；
  - custom：`stableKey = "custom:" + connectorNonce`，`connectorNonce` 是创建记录时服务端生成的 128-bit 随机值，**不随用户改名/改 URL 变化**；用户可见的 `connectorId`/名称作为可变标签另行保存。
- 记录新增 `id: mcp_...`, `connectorNonce`, `idKid`, `createdAtMs`, `descriptorDigest?`（工具描述快照的 sha256，见 §7 / ATTACK-CORPUS）。
- 连接器审批决策（per conversation）**不单独铸造不稳定的 grant ID**：本提案建议把每次审批/撤销决定记为 `evt_` 审计事件，事件 `subjects` 引用 `mcp_` 与 `conv_`（`/api/mirror/connectors/approval` 的决策仍存现有 map）。如果产品希望把“每会话、每连接器”的同意实体化，可新增 `grant_` 的 `scopeKind="connector"`，派生输入为 `tenantId,userId,"connector",mcp_,conv_`；但这样 `grant_` 的 fields 随 scopeKind 分支，必须先在契约中冻结再实现，不能在迁移中临时改。见 §12 开放问题。

### 6.8 浏览器沙盒会话 `sbx_`
- fields：`tenantId, userId, conv_, sessionNonce`（现有浏览器 sessionId / 会话创建随机值；迁移时用旧 sessionId）。
- 说明：浏览器 session 与 token（`auth.js` 的 HMAC token，`sid`=sessionId）继续存在；`sbx_` 是沙盒资源的稳定名字。**token 不换成 derived ID**；token 仍须 CSPRNG + HMAC 签名 + 过期。建议 token payload 增加 `tid: sbx_...` 或 `owner` 校验，使会话归属可从记录验证。会话回收（closed/idle TTL）→ 保留 `sbx_` 元数据/tombstone，新建会话必须用新 nonce。

### 6.9 浏览器沙盒请求/动作 `bact_`
- fields：`tenantId, userId, conv_, task_, requestNonce`（现有 `requestId` randomUUID / 每次 acquire/control 生成的新随机值）。
- 适配 acquire、request、control、每个审批请求；一个 task 可有多个请求，用随机 nonce 保证唯一（不建议只靠 seq，避免并发/裁剪后复用）。`bact_` 记录保存 `taskId`、`sessionId`（映射到 `sbx_`）、`status`、`scope`（once/always）等；审批与审计都围绕它。

### 6.10 脚本沙盒 `ssbx_` 与运行 `srun_`
- `ssbx_` fields：`tenantId, userId, conv_, sandboxNonce`（现有 `ss_<16hex>` 的 id 或新建的 128-bit 随机值）。workspace 必按 ctx 隔离（现状已按 `tenantId/userId/conversationId` 建目录）；ID 绑定 owner 便于事后验证“这个 workspace 属于谁”。
- `srun_` fields：`tenantId, userId, conv_, ssbx_, runSeq`。`runSeq` 为每个 `ssbx_` 内单调递增的**持久**计数（open 后首次 run 为 1）；计数器必须与 sandbox 生命周期同寿命、不随清理重置。若不想维护计数：改为 `runNonce`（128-bit 随机，现存 `ssrun_<16hex>` 可作迁移 nonce）。两种都满足“不复用”；推荐 **`runSeq` + 审计**，因为单次沙盒内顺序有意义。记录保留 `runId`（内部）→ `srun_` 映射。
- 网络审批/白名单授权仍走现机制；建议在 `srun_` 审计里记录 `networkMode`、请求的主机与决策，便于把“越界访问”追到具体 run。

### 6.11 回执 `rcpt_`
- fields：`tenantId, userId, conv_, task_, attemptSeq`。
  - `attemptSeq`：同一 task 的第几次回执（成功/失败/重试都算），服务端在锁内分配；**必须持久且不回退**（不能因列表裁剪/TTL 丢失后从 1 重来）。如果不能保证持久计数，使用 `attemptNonce`（128-bit 随机）替代。
- 记录新增：`id` 改为 `rcpt_`（旧 12-hex 为 `legacyId`），新增 `traceId`/`idKid`/`attemptSeq`、父 `taskId`（新 task_）与 `conversationId`（新 conv_）；**内容摘要 `contentDigest = "sha256:" + hex(sha256(canonicalReceiptPayload))`**，用于正文/步骤/来源的完整性校验（canonical JSON：键排序、UTF-8、无多余空格；具体规则实现时冻结）。ID 不包含正文，因此修改正文不会让 ID 失配，但会与摘要/审计不符。
- 当前按 owner 上限裁剪：必须在裁剪前把被删条目写审计/tombstone（id、task_、deletedAt、原因、digest），否则“删除后是否可追溯”不成立。建议审计保留期 > 回执上限窗口。

### 6.12 grader `grade_`
- fields：`tenantId, userId, conv_, task_`（按 task 唯一，与现状一致）。重评更新同一记录、ID 不变；`gradeRev`（评审轮次）+ `updatedAt` 记录在案，旧版本进审计。记录新增 `id = grade_`（旧随机 id → `legacyId`）。
- 注意 grader 输入/最终判定是内容，写入 `contentDigest`（verdict/score/reasons/at）；grader 结论是证据，需防用户通过任务内容注入改写（见 ATTACK-CORPUS L3-19）。

### 6.13 知识 `lib_` / `upl_` / `art_`
- fields：`tenantId, userId, sourceKind("lib"|"upl"|"art"), canonicalRef`。
  - `canonicalRef`：库路径使用规范化相对路径（NFC、`/` 分隔、无 `..`、无前导 `/`）；上传用现有 upload id（如 `upl_<...>`）；产物用 artifact id。`sourceKind` 取 ID 前缀，对应现有 `library/upload/artifact`。
- 升级点：从 `sha1(...)[0..16]` 改为 HMAC-SHA-256 截断 128 bit、26 位 Base32；**新增 `contentDigest = "sha256:<hex>"`（对原文/规范化抽取文本）**；`sourceRef` 仍保存用于索引/重读。同一路径内容更新后 sourceId 不变但 digest 变化——避免“同 ID 不同内容”无法分辨；若需要“内容版本 ID”，另设 `(sourceId, contentDigest)` 复合键或新 `ver_`（本提案不强制）。
- 当前 `SOURCE_ID_RE` 需扩展/替换以接受新长度；旧索引可通过 reindex 重建（索引可由文件重生成）；旧 sourceId 在回执/引用中保留别名（§10）。
- 该 ID 仍**不是跨租户/跨用户可访问凭证**：`knowledge/read` 已有“必须出现在当前用户索引中”的语义（v54 测试覆盖），继续以 ctx 索引为准。

### 6.14 审计事件 `evt_`（可选）
- fields：`tenantId, auditSeq`（租户审计链单调序号；global per tenant）。事件 `hash` 另算（§8.3）。审计事件不参与业务派生；其 `subjects` 引用业务 ID。

---

## 7. 可验证性分析

### 7.1 能验证什么、不能验证什么

| 命题 | HMAC-ID（持密钥） | 普通 SHA/命名 UUID | 内容摘要 | 签名（Ed25519） |
|---|---|---|---|---|
| ID 格式/类型正确 | ✅（无需密钥） | ✅ | — | — |
| ID 与记录归属/父/序号一致（未被改） | ✅ 重算比对 | ❌ 任何改字段后都能重算 | — | 需签名载荷 |
| 不知道密钥的人能否伪造一个合法 ID | ❌ 不能 | ✅ 能 | — | ❌ 不能 |
| 外部第三方能否独立验证 | ❌（除非给密钥/导出验证服务） | ✅（但无意义） | ✅ 有内容即可 | ✅ 有公钥即可 |
| 内容未变化 | 不覆盖（除非另存摘要） | 不覆盖 | ✅ | ✅（若签了摘要） |
| 删除后仍可证明曾存在 | 依赖 tombstone/审计 | ❌ | 依赖记录 | 依赖签名记录 |

**“离线重算”**：
- 内部审计/取证：持 `MIRROR_TRACE_ID_KEYS` + 导出记录 + `idKid` 即可离线重算，无需信任原数据库。若数据库字段被改，重算失败（除非把密钥也泄露给篡改者）。
- 第三方/无密钥：无法验证 HMAC；只能验证内容摘要（若信任摘要来源）或 Ed25519 签名（若有）。**不要把 HMAC-ID 宣传为“公开展示可验证”**。

### 7.2 篡改/攻击矩阵

| 攻击 | 结果 |
|---|---|
| 不知道密钥，伪造 ID | 无法计算正确 tag；服务端拒绝/404。128-bit 空间下在线猜测不可行 |
| 把 B 租户记录的行改 `tenantId`/`userId` 为 A | ID 重算不匹配；verify 失败；审计异常 |
| 改父链（把 receipt 挂到另一 task） | 不匹配 |
| 改 attemptSeq/序号 | 不匹配 |
| 只改 `idInputs` 副本 | 校验以字段提取为准，被识别；实现禁止以副本为准 |
| 改回执正文/步骤 | ID 匹配但 `contentDigest`/审计不符；verify 回报内容异常 |
| 把 A 的 ID 发给 B 的 API | 授权层 ctx 不匹配 → 404（ID 不授予权限） |
| 用 A 的 token 操作 B 的浏览器会话 | `verifyToken(token, B)` 的 `sid` 校验失败（现状已做）；ID 设计不削弱它 |
| 低熵输入（如知识 ref 可猜） | HMAC 隐藏输入；无密钥不能离线确认；但**有数据库读权限+密钥的人**仍可枚举，需保护存储与密钥 |
| 密钥泄露 | 全部可伪造；必须隔离密钥（不传沙盒/日志）、轮换、最小权限；密钥泄露时审计应能发现异常派生 |
| 类型混淆（`conv_` 当 `task_`） | 前缀校验 + 每 prefix 独立子密钥 |
| 重放旧审批/旧 ID | 审批状态机 + 审计；确定性 ID 使重放命中同一记录，由状态/版本拒绝（现 ApprovalStore 已有 409）；不要指望 ID 唯一性防重放 |
| 删除后复用 | 由“不回收 nonce/序号 + tombstone + label 消费表”保证；删除/回收流程必须遵守 |

### 7.3 与令牌/会话安全的关系

- 现有 `auth.js` token：HMAC-SHA-256、base64url、`sid` 绑定、`iat/exp`、`jti`、恒定时间比较。这些继续用于**认证**；派生 ID 不替代。
- 新增的 `tid/sbx_` 等字段只是把“会话属于哪个沙盒记录”写进 token/记录，方便审计；token 的生命周期（300s）与沙盒 ID 的生命周期独立。
- MCP 规范的会话 ID 要求：非确定性 CSPRNG、不走认证、绑定用户。本提案的 `sbx_` 带随机 nonce、不可由外部构造；但仍**不得**当 token 用；会话/控制 token 必须继续随机签发、校验 `sid`/owner。

---

## 8. 可追溯性设计

### 8.1 记录需要增加的字段

| 字段 | 含义 | 适用范围 |
|---|---|---|
| `id` / `traceId` | 新格式主 ID（旧字段若已占用 `id`，二选一并保留 `legacyId`；建议新记录主键即新 ID） | 所有资源 |
| `legacyId` | 旧 ID（UUID/12hex/sourceId/旧 sessionId/groupId 等），仅迁移/兼容 | 所有被迁移资源 |
| `idFormat` | `"v1"`（校验分支/未来版本） | 所有 |
| `idKid` | 派生用的密钥 id | 所有 |
| 父字段 | `conversationId`（新 conv_）、`taskId`（新 task_）、`scriptSandboxId`、`mcpId` 等；**必须用新 ID** | task 以下所有资源 |
| `createdAtMs` | 首次创建时间（UTC ms，整数）；不进 ID，但进审计/有序索引 | 所有持久资源 |
| `contentDigest` | 证据类内容摘要（receipt、grade、知识原文、MCP 工具描述快照、脚本输出） | 证据类 |
| `deletedAt`/`tombstone` | 软删标记；数据可清但 ID 可查 | 被删资源 |

> 不建议把 `idInputs` 当事实来源存储；如存，只做调试自描述，并保证 `extractFields(record)` 可独立重建字段。

### 8.2 反向索引

- `byId`：`id → { store, ownerKey, recordKey }`（主查询）。
- `byParent`：`parentId → [{ type, id }]`（子资源列表；如 task_ → vip/rcpt/grade/bact/srun）。
- `byAlias`：`legacyId | upstreamApprovalId | sessionId | legacyGroupId → id`（兼容与反查）。
- `byContent`：`contentDigest → artifacts`（可选，去重/校验）。
- 实现建议：demo 的 JSON store 可直接按 owner 扫描 + 内存索引/启动构建；不要把这套索引当成新的真相来源（可由记录重建）。若引入独立索引文件，要带校验（或启动时重建并比对）。

### 8.3 审计日志（`evt_` + hash chain）

每条事件（示例）：

```json
{
  "id": "evt_6rcrqfqz95sqmsnbeymn1nh6w0",
  "seq": 7,
  "at": "2026-12-20T06:00:00.000Z",
  "tenantId": "acme",
  "actorUserId": "u_1024",
  "action": "receipt.created",
  "subjects": ["conv_k5r4mrr0dmabmpme7kaqewrvyc", "task_dqjymb1zq14fknmqwtyr96v9tc", "rcpt_d70npe9tv8ck0zfpb9jz7sabz0"],
  "result": "ok",
  "prevHash": "sha256:<...>",
  "hash": "sha256:<...>"
}
```

- `hash = "sha256:" + hex(SHA256("mirror-audit/v1\n" + prevHash + "\n" + canonical([id, seq, at, tenantId, actorUserId, action, subjects.join(","), result, metaDigest])))`；`metaDigest` 是附加元数据（如工具名、网络主机、审批 scope）的规范化 JSON 摘要，避免把敏感原文写进链上。
- 每个租户一条链（或全局链按 tenant 分区）；建议文件 `trace-audit-<tenant>.jsonl`（append-only，fsync，0600），与业务 `.data/*.json` 分开。定期写 checkpoint `{seq, hash, at}`；可选 Ed25519 签名。验证：重放链、核对 checkpoint、用 HMAC-ID 校验事件/记录字段。
- 关键事件：`conversation.created/deleted`、`task.created/finished`、`turn.*`、`approval.requested/decided/expired`、`grant.changed`、`mcp.created/descriptorChanged/consent`、`sandbox.acquired/session.created/control/closed`、`script.run.started/finished/network.decided`、`receipt.created/removed`、`grader.updated`、`source.ingested/removed`、`trace.verify.failed`、`tombstone.created`。
- 保留期：审计/tombstone 应 ≥ 回执/审批/证据保留期（具体由产品定；demo 可如 30/90 天）。清理业务列表时**先写 tombstone 事件**。

### 8.4 查询/回溯 API（建议；当前未实现）

所有接口在现有鉴权/ctx 下工作；只返回当前 owner 可见的节点；未知/越权统一 `404`（与“不存在”不可区分），不提供匿名验证 oracle。

| 方法/路径 | 用途 | 返回要点 |
|---|---|---|
| `GET /api/mirror/trace/:id` | 单节点详情 | `{id,type,format,verified:{ok,keyId,reason?}, record, parents[], children[], audit[]}` |
| `GET /api/mirror/trace/:id/tree?depth=6&direction=both` | 父链 + 子树（DAG 展开，去重/限深/限节点） | 节点数组/边数组，可按时间排序 |
| `GET /api/mirror/trace/:id/verify` | 只做校验（不返回敏感原文） | `{ok, checks:[format, fields, hmac, contentDigest?], keyId}` |
| `GET /api/mirror/trace/:id/audit?limit=` | 该节点相关审计事件（按 seq） | 事件列表 + 链校验状态 |
| `GET /api/mirror/traces?type=&conversationId=&taskId=&sourceId=&mcpId=&since=&until=` | 反向查询/列表（owner 过滤） | 摘要列表（含 id、type、title、time） |
| `GET /api/mirror/trace/alias/:legacyId` | 旧 ID / upstreamApprovalId → 新 ID（可选） | 映射或 404 |
| `POST /api/mirror/trace/export` | 导出取证包（JSON） | 记录、idInputs（如存）、digests、审计相关段、checkpoint；不导出密钥 |

- 权限：任何 `:id` 查询先校验格式（拒收非法 ID/路径字符），再按 `ctx` 找记录；未找到或不属于 ctx → 404。返回中不包含其他用户的 ID。管理员/租户内审计视图（若有）应是独立授权路径，不混用普通用户接口。
- 也可提供 CLI（`scripts/trace.mjs <id>`，读本地数据目录 + keyring）给离线取证；CLI 需要明确“密钥文件权限”警告。

### 8.5 “拿一个回执 ID 如何回溯完整链路”演练

设 `rcpt_d70npe9tv8ck0zfpb9jz7sabz0` 是回执 ID：

1. **校验格式**：前缀 `rcpt`、26 位 Crockford 字符；否则直接 400/404。
2. **查记录**：用当前 `ctx`（term/user/conversation）在 owner 的 receipt 列表里按 `id` 找；不存在/不属于 ctx → 404（不区分“不存在”和“不是你的”）。
3. **校验派生**：从记录字段取 `[tenantId, userId, conv_, task_, attemptSeq]`，用 `record.idKid` 的密钥重算 HMAC，与 `rcpt_...` 比对；再校验 `contentDigest` 与记录正文。
4. **父链**：`rcpt_` → `task_`（记录里的 `taskId`）→ `conv_`；沿 `byParent` 得到同任务的 `grp_`、`trn_`、`apr_`、`bact_`、`rcpt_`（其他 attempts）、`grade_`；通过 `bact_`/`sbx_` 得到浏览器使用；通过 `ssbx_`/`srun_` 得到脚本执行；通过审计事件得到 `mcp_` 与工具调用（哪些 connector 被用、是否审批、审批 scope）。
5. **证据**：`receipt.sources[]` 里的 `lib_/upl_/art_` → 查 `contentDigest`、来源记录（ingested at/ref）；`apr_` → 上游 approvalId、决定人/时间/scope → `grant_`（如果选了 always）；`srun_` → 网络决策/退出码/输出摘要。
6. **审计链**：取相关 `evt_`（seq 区间由节点的 created/finished 事件界定），验证 `prevHash` 链和 checkpoint；检查是否有 `trace.verify.failed`、`tombstone` 事件。
7. **输出**：按时间/父子关系返回完整链路（见下），每节点带 `verified` 与证据摘要。

示例链路（与 §5.6 示例 ID 对应，B 表示 `bact_`/`sbx_` 等按同规则派生；这里只画关系）：

```
conv_k5r4mrr0dmabmpme7kaqewrvyc                             会话
└─ task_dqjymb1zq14fknmqwtyr96v9tc                         任务（用户输入 → 执行）
   ├─ trn_mf7a5sdh87gf8k8rbmr9ga0gj4                        DSH turn #1
   ├─ grp_g80ze48dga49chy5n1tr0cmhsm                        对话组（agent 消息 m0）
   ├─ bact_… → sbx_…                                        浏览器申请 → 浏览器会话
   │            └─ mcp_ffw2kzry5444necnf5aqa43nk8           工具调用（local-browser，经审批）
   ├─ apr_kcj4j3w2s4kb9hmhpnpf2as4jr → grant_4gmtw…         站点审批 → 永久授权槽
   ├─ ssbx_9md6v770bbtyw2amtv2bya7jr8 → srun_kxe8r…         脚本沙盒 → 运行
   ├─ lib_zh2qf33m9peghrkbpe7a3dzsvr / upl_bcrz8… / art_h5ay…  引用来源
   ├─ rcpt_d70npe9tv8ck0zfpb9jz7sabz0                        回执（contentDigest）
   └─ grade_wgkwc39x14m082xaenmj8wsgdw                       评分（按 task 唯一）
```

> 图中 `bact_/sbx_` 的具体值取决于各自的 nonce；上表已给出同规则示例。真实实现里并非每个 task 都有全部节点；`mcp_` 的“使用”是通过审计/tool-call 事件关联，连接器定义本身挂在 owner 上。

### 8.6 删除/回收后的可见性

- 非 owner：始终 404。
- owner：
  - 软删/回收后保留期内：`GET trace` 返回 `{deleted:true, tombstone:{deletedAt, deletedBy, reason}, verified:...}`；原文不再返回；审计/tombstone 可查。
  - 保留期外：返回 `410 Gone`（或 404，由 API 约定；建议 410 以区分“曾经存在”）；审计事件若也已过保留期则无；不得静默把 ID 分配给新资源。
- 沙盒：运行时销毁 → `sbx_/ssbx_/srun_` 记录标 closed/ended，保留元数据到保留期；ID 不复用。新会话/运行用新 nonce/seq。

---

## 9. 碰撞、回收与生命周期

- **碰撞概率**：128-bit tag，若一年产生 N 个对象，碰撞概率约 N²/2¹²⁹；N=10⁹ 时 ~1e-21 量级（远低于 UUIDv4 的 122-bit）。降为 96-bit 时 N=10⁹ 概率约 1.5e-11，仍可接受但只在非持久高吞吐项使用。
- **唯一性约束**：每个 prefix 在存储索引上仍要有唯一约束；若重算出的 ID 已存在但记录不是同一对象（理论上不可能；或 nonce/seq 复用 bug），**拒绝创建并告警**，为带 nonce 的类型重新取 nonce；不得 upsert 覆盖。
- **确定性的双刃剑**：相同字段必然同一 ID；这使重复提交/回填幂等，也可能把“本应两个对象”合并。必须确保 unique tuple 真正等于对象身份（如回执用 attemptSeq，脚本 run 用 runSeq，而非只有 taskId）。
- **序号计数器**：`runSeq`、`attemptSeq` 在锁内分配（文件 store 用现有 `withFileLockSync` 模式；内存 store 用单线程原子逻辑）；持久化/写入 tombstone 后才算提交；裁剪不得使其重置。**没有持久计数就退回随机 nonce**。
- **ID 不复用**：
  - 会话 label 消费表（删除后仍占位，直到 tombstone 过期也不建议重新发给新会话；新的 conv 应新 label/nonce）。
  - 沙盒 session/run 每次新建 nonce/seq，不复活旧 ID。
  - 删除/裁剪先写 tombstone/审计，再释放内容。
  - 回填后旧 ID 只做别名；别名不可指向多个新 ID（如果未来冲突，以首次为准并告警）。
- **键轮换**：kid 随记录保存；新写用当前 kid；旧 kid 只读保留；不得在回填/验证时用错 kid；kid 本身不放进对外 ID。
- **保留/清理**：业务可裁剪（UI 列表长度/磁盘），但溯源索引/审计的保留期由策略决定；两者解耦。`MIRROR_TRACE_RETENTION_DAYS` 之类只是建议（当前无实现）。
- **并发**：两个并发请求要创建同一“确定性资源”时，唯一约束 + 锁保证只有一个成功；另一请求按业务返回现有对象（幂等）或 409。特别是并发审批、并发 task cancel/approve 的竞态（现有代码已有 v64 防孤儿会话的检查）需在 ID 迁移后保持。
- **多实例部署**：文件 store 是单实例假设；若未来多实例，序号/nonce 生成需集中式或采用 128-bit 随机 nonce；`idKid`/审计链需要单写者或共识。当前 demo 单实例可接受，但设计上不要依赖“进程内计数器”。

---

## 10. 与现有随机 UUID / 计数 ID 的兼容迁移

### 10.1 旧 → 新映射

| 资源 | 旧形态 | 新派生（fields 见 §6） | 兼容策略 |
|---|---|---|---|
| conversation | `main-<uuid>`（客户端 `localId`）或服务端 `randomUUID()` | `conv_` = HMAC(tenant,user,label) | label 作为 nonce；新会话可继续用 UUID label；删除后 label 不重用 |
| task | `crypto.randomUUID()` | `task_` = HMAC(tenant,user,conv,legacyTaskId) | 迁移以旧 taskId 为 nonce；新任务可先生成随机 nonce（不必是 UUID） |
| groupId | 20×hex FNV(taskId+messageId) | `grp_` | 事件同时发 `groupId`（新）与 `legacyGroupId`；旧反馈/操作按别名解析；前端 FNV 仅作兼容 fallback |
| approvalId | 上游 opaque `approvalId` | `apr_` = HMAC(...,upstreamApprovalId) | 上游 ID 保留用于 bridge 转发；别名表 upstream→apr_ |
| grant | 无 ID（host/action 字符串） | `grant_` = HMAC(tenant,user,scopeKind,scope) | 读取时回填；`approval-scopes.json` 版本升级为带 id 的结构 |
| connector | 用户 id / `local-browser` | `mcp_` | 旧 id 作为 label；custom 新建带 connectorNonce；读写兼容旧 connectorId |
| browser session | manager 的 sessionId | `sbx_` = HMAC(tenant,user,conv,sessionId) | token 仍以旧 sessionId 为 `sid`；若改 token 内容/字段，需兼容旧 token 校验（保留旧 sid 映射） |
| browser request | `requestId` randomUUID | `bact_` = HMAC(tenant,user,conv,task,requestId) | 别名表；API 仍接受旧 requestId 以定位 |
| script sandbox | `ss_<16hex>` | `ssbx_` = HMAC(tenant,user,conv,oldId) | 旧 id 作为 nonce；API 返回新 ID 并可接受旧 ID |
| script run | `ssrun_<16hex>` | `srun_` = HMAC(...,ssbx_,runSeq) 或 nonce=旧 runId | 若旧 run 无 seq，可先用旧 runId 作 nonce 迁移；新 run 用 seq |
| receipt | 12-hex id | `rcpt_` = HMAC(tenant,user,conv,task,attemptSeq) | 旧回执以旧 id 作 `legacyId`，attemptSeq 需回填/推断（见下） |
| grader | 12-hex id；按 task 唯一 | `grade_` = HMAC(tenant,user,conv,task) | 旧 grader 的 `id` → `legacyId`；重评同 ID |
| knowledge | `(lib|upl|art)_<sha1 16hex>` | 同前缀 + HMAC 26 char | 索引可重建；旧 sourceId 别名；`contentDigest` 新算/回填 |
| 审计 | 无 | `evt_` + hash chain | 新增；首次基线 checkpoint |

**回执的 attemptSeq**：迁移时同一 (owner, task, conversation) 下按 `createdAt`/插入顺序编号（1..n）；新增回执继续从 max+1 起（持久化在 task/审计/tombstone）。如果无法确定顺序，宁可用旧 receipt id 作 `attemptNonce`（派生字段改为 nonce）以保证不冲突，而不是猜 seq。**必须在实现说明中固定选择一种**，不要混用。

### 10.2 迁移策略：别名表 + 双写双读 + 拓扑回填

- **Phase 0（准备，不改行为）**：
  - 固化本文档的派生规则/字段/测试向量；实现 `trace-id` 纯函数模块与 keyring；编写单测（向量、规范化歧义、regex、tamper）。
  - 新增空别名索引与审计文件骨架；key 从新环境变量/文件加载（不能复用 token 密钥）。
- **Phase 1（双写）**：
  - 新建资源时**同时**保留旧字段（`id`/`taskId` 等）与新字段（`traceId`/`id`）；响应里逐步加新 ID；父字段双格式可接受。
  - 读路径：接受旧/新 ID；优先新；旧 → 别名表或即时派生（确定性，可先即时派生避免全量回填）。
  - 不改变现有 token 的 `sid`、不改变 bridge 上游 approvalId 语义。
- **Phase 2（回填，幂等）**：
  - 按拓扑顺序回填 conv → task → 所有子资源；每个新 ID 由旧身份 + 规则计算；写入 `traceId/legacyId/idKid/idFormat` 与别名；写审计事件。
  - 回填脚本可重复运行：已存在且重算一致 → skip；不一致 → 报告并拒绝覆盖；输出统计。
  - 回执 attemptSeq 按 §10.1 规则；grader 按 task 唯一；知识重索引并补 contentDigest。
- **Phase 3（切换）**：
  - 新写入默认用新 ID；对外事件（WS/HTTP）发 `groupId` 新值并带 `legacyGroupId`；前端/反馈/导出等 consumer 切到新值；旧值只读兼容。
  - 审计链成为删除/回收的强制路径；业务列表裁剪先 tombstone。
- **Phase 4（清理）**：
  - 保留别名/旧字段直到所有消费者与保留期过完；再移除旧生成代码。不要提前删除 old IDs（它们被历史消息/反馈/导出引用）。
- **回滚**：Phase 1–2 新字段是加法，可回退到旧路径；Phase 3 后回退需保留旧字段和别名；因此在 Phase 4 前不删除旧字段。密钥不轮换直到迁移验证完成。

### 10.3 验收用例（迁移/ID 相关，未来实现时）

1. 对 §5.6 全部向量，`mint()` 输出逐字符一致。
2. 对每条记录 `verify()` 通过；篡改 `tenantId`/`userId`/父 ID/序号/`legacyId` 后 `verify()` 失败。
3. 仅改 `idInputs` 副本 → 仍失败（以字段提取为准）。
4. 所有新 ID 匹配 §5.1 完整正则；旧 ID 仍能被 API 接受并解析到新 ID。
5. 同一 owner 下旧 label 被删除后重用 → 拒绝或生成新 conv_，不复用旧 ID。
6. 回执/脚本 run 并发创建：ID 无重复；序号不重用；列表裁剪后 tombstone 仍在，重算/追溯仍可达。
7. 跨 owner 使用他人 `conv_/task_/rcpt_/sbx_/ssbx_/lib_` → 404 且无状态变化。
8. 审计链重放：从 checkpoint 验证全链；篡改任一事件 → 验证失败；删除/回收事件存在。
9. 重启后旧 ID 验证仍通过（keyring 持久化）；轮换 kid 后新写用新 kid、旧记录仍验旧 kid。
10. 不把 ID 密钥/任何密钥写入日志、WS 事件、导出包、沙盒环境。

### 10.4 对前端/反馈/知识的具体注意点

- 前端 [`timeline.js`](web/js/state/timeline.js) 的 FNV fallback 要保留到所有旧消息都带新 groupId 或可别名解析；否则同一消息在不同渲染路径会产生不同“组 ID”（当前 P1-1 修复的初衷不能丢）。
- 反馈（[`web/js/app.js`](web/js/app.js) 处 `submitFeedback`）、举报、消息组操作传入的 `groupId` 需同时接受新/旧值；服务端反馈记录存新 ID + legacy 别名。
- 知识 `SOURCE_ID_RE` 与 `read(ctx, sourceId)` 需接受两代 ID；外部导出/聊天记录引用的旧 sourceId 不能立刻失效。
- 导出/分享/导入（`/api/mirror/export`、`/api/mirror/share`）如包含 ID 或依赖 ID 关联，要在导出包中带 `idFormat/legacyId`，导入时重建/校验别名。
- grader 的 `conversationId: grader-${taskId}` 合成会话是另一回事（避免与真实会话混淆）；新 `grade_` 直接挂 `task_` 即可，不要拿合成会话 ID 当溯源锚点。

---

## 11. 后续实施清单（建议；本次未改任何代码）

- 新增 `mirror-gateway/trace-id.js`（纯函数 + keyring 加载 + `mint/verify/parse` + 恒定时间比较）与测试。
- 新增 `mirror-gateway/trace-audit.js`（append-only JSONL、hash chain、checkpoint、tombstone）+ 测试。
- 各 store 加 `traceId/legacyId/idKid/idFormat`、父字段新格式、tombstone；裁剪逻辑接入审计；回执 attemptSeq、脚本 runSeq 持久计数。
- `server.js`：事件/响应加新 ID；新增 trace API（§8.4）；`/api/mirror/sessions` 等列表按 ctx 过滤（与 ID 无关但同一安全主题，见 ATTACK-CORPUS）；创建资源时忽略客户端提交的新 ID。
- 迁移脚本 `scripts/migrate-trace-ids.mjs`（只读扫描 → 回填 → 校验 → 报告；支持 `--dry-run`）。
- 文档：`CONTRACTS.md` 补 ID 契约；`SANDBOX-SECURITY.md`/`V*-VERIFY` 增补 ID 验收；本文件的示例向量进测试。
- 配置：`MIRROR_TRACE_ID_KEYS`/`MIRROR_TRACE_ID_KID`（或 key 文件）、保留期配置；`.env.example` 更新（未来）。

---

## 12. 开放问题（需 lead/产品决策）

1. **ID 是否要对外/对模型可见？** 可见时仍安全（HMAC 不泄露结构），但会增加日志体积；对模型可见的只有所需 ID（如 task_/groupId），沙盒看到的 ID 不该能推断其他会话。
2. **公开可验证性**是否需要？若回执要给外部验证，建议 Ed25519 签名 + 内容摘要；若只在系统内审计，HMAC 足够。
3. **key 体系**：单一 root + per-prefix subkey（本文）还是每 prefix 独立配置密钥？轮换周期/负责人？未配置 key 的持久模式启动策略（拒绝 vs 文件生成）？
4. **tag 长度**：统一 128-bit（本文建议），还是持久 128/流式 96 混用？混用需冻结“哪些 prefix 允许短格式”。
5. **知识 ID**：`lib_/upl_/art_` 直接升级（需 reindex + 别名）还是先加并行的 `traceId` 字段慢慢切？是否增加独立的内容版本 ID？
6. **回执 attemptSeq** 的持久计数器放哪（task 记录/审计/tombstone）；裁剪后如何保证不复用？
7. **MCP 每会话审批**是否实体化为 grant_（以及其 fields 是否按 scopeKind 分支）；连接器工具描述快照/哈希（防投毒/rug pull）是否纳入本阶段？
8. **多实例/多进程**部署是否在近期计划内？若是，序号/nonce 与审计单写者方案需提前定。
9. **审计范围**：是否包含“发给模型的内容/模型输出”的摘要，还是只记元数据（隐私/体积权衡）？
10. **与 OTel/PROV 的映射**：是否需要把 `evt_`/`task_` 映射到 span attributes/prov-o 导出？

---

## 13. 参考链接

**ID / 追踪 / 密码学 / 存证**
- W3C Trace Context Recommendation (2021): https://www.w3.org/TR/trace-context/
- OpenTelemetry — Traces: https://opentelemetry.io/docs/concepts/signals/traces/
- RFC 2104 — HMAC: Keyed-Hashing for Message Authentication: https://www.rfc-editor.org/rfc/rfc2104
- RFC 9562 — Universally Unique IDentifiers (UUID): https://www.rfc-editor.org/rfc/rfc9562
- ULID specification: https://github.com/ulid/spec
- OCI Image Spec — Content Descriptors (digests, verification, canonicalization): https://github.com/opencontainers/image-spec/blob/main/descriptor.md
- W3C PROV Overview: https://www.w3.org/TR/prov-overview/
- RFC 9162 — Certificate Transparency Version 2.0 (Merkle tree / signed tree head): https://www.rfc-editor.org/rfc/rfc9162
- Google Trillian (transparency logs): https://github.com/google/trillian
- Snowflake ID (背景): https://en.wikipedia.org/wiki/Snowflake_ID

**幂等 / API 安全**
- Stripe API Reference — Idempotent requests: https://docs.stripe.com/api/idempotent_requests
- IETF draft-ietf-httpapi-idempotency-key-header-07 (Oct 2025): https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-07.html
- OWASP API Security Top 10 2023 — API1 Broken Object Level Authorization: https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/

**Agent / MCP 安全（与 ID 设计相关的会话/授权部分）**
- MCP Specification (2025-06-18) — Security Best Practices: https://modelcontextprotocol.io/specification/2025-06-18/basic/security_best_practices
- OWASP LLM Top 10 2025 — LLM01 Prompt Injection: https://genai.owasp.org/llmrisk/llm01-prompt-injection/
- OWASP LLM Top 10 2025 — LLM06 Excessive Agency: https://genai.owasp.org/llmrisk/llm062025-excessive-agency/
- OWASP LLM Top 10 2025 — LLM10 Unbounded Consumption: https://genai.owasp.org/llmrisk/llm102025-unbounded-consumption/

**项目内参考**
- [`mirror-gateway/auth.js`](mirror-gateway/auth.js)（HMAC token 实现）
- [`mirror-gateway/knowledge/store.js`](mirror-gateway/knowledge/store.js)（`sourceId` / `SOURCE_ID_RE`）
- [`web/js/state/timeline.js`](web/js/state/timeline.js)（`messageGroupId` FNV 派生）
- [`mirror-gateway/receipt/store.js`](mirror-gateway/receipt/store.js)、[`mirror-gateway/grader/store.js`](mirror-gateway/grader/store.js)、[`mirror-gateway/sandbox/sandbox-store.js`](mirror-gateway/sandbox/sandbox-store.js)（当前 ID 生成/裁剪）
- [`SANDBOX-SECURITY.md`](SANDBOX-SECURITY.md)（v79 沙盒安全与 F-1…F-11）

---

## 14. 与并行实现 v80-hashid 的对照评审（只读观察，2026-12-20 14:10–14:25）

> 说明：`trace-id.js` 与相关 store 改动由**其他并行任务**写入，本文件没有修改它们；代码仍在变动，以下以观察到的版本为准。若最新代码已修正，以最新代码为准。实现方自述见 [`TRACE-ID.md`](TRACE-ID.md)，测试见 `.lead-chrome-test/v80-hashid-test.mjs`。本节不重复 §5–§10 的完整设计，只做差异分析与加固建议。

### 14.1 当前实现摘要（事实）

- **格式**：`<prefix>_<base32(HMAC-SHA256(secret, JSON.stringify([namespace, tenantId, userId, conversationId, parentId, seq, createdAt])))[0..16]>`；RFC 4648 小写 base32（`a-z2-7`）**16 字符 = 80 bit**；正则 `^(cv|tsk|grp|sbx|scr|apr|cn|rcp|grd|src)_[a-z2-7]{16}$`。([`mirror-gateway/trace-id.js`](mirror-gateway/trace-id.js))
- **前缀/种类**：`cv`=conversation、`tsk`=task、`grp`=group、`sbx`=browser sandbox、`scr`=scriptSandbox、`apr`=approval **与** approvalGrant 共用、`cn`=connector、`rcp`=receipt、`grd`=grader、`src`=source。
- **密钥**：复用 `MIRROR_TOKEN_SECRET`（`TRACE_DEFAULTS.secretEnv`）；缺失时进程内随机 32B 并告警；**没有**独立 ID 密钥、key id、keyring、轮换机制。
- **派生**：各 helper 使用 `namespace` 区分变体（`group.userMessage`/`group.message`、`approval.<kind>`、`approvalGrant.<grantKind>`、`source` 等）；`createdAt` 字段在 canonical 中，但资源 helper 传 `''`，实际不参与；`seq` 分别取 taskId / userMessageId[:messageId] / requestId / `scope:host:mode` / sessionId / sandboxId / connectorId / receiptId / taskId / legacy sourceId。
- **验证**：`verify(id, spec)` 用传入 spec 重算；`verify(id)` 只信 registry 节点里保存的 `spec`；无 spec 的 legacy 节点只返回 `verified:'registry'`，不是 HMAC 验证。`GET /api/mirror/trace/:id` 先 `lookup`（owner 过滤）再 `verify(id)`，返回节点、`verified` 与向父级的 `chain`（最多 16 层）。([`mirror-gateway/server.js`](mirror-gateway/server.js) `handleTraceGet`)
- **registry**：内存 `nodes`，`maxEntries=5000`、`maxAgeMs=30d`；满时**先淘汰 group**，再按 `lastAccessAt` 淘汰；支持惰性/定时写 `.data/trace-index.json`（400ms 节流）。`forgetConversation`/`forgetOwner` 删除对应节点；conversation/account 删除路径会调用它们（[`server.js`](mirror-gateway/server.js) 约 6137、6421 行）。
- **增量接入**：receipt 保留旧 12-hex `id` 为业务主键、新增 `traceId/receiptTraceId`；grader 新记录 `id` 改为 `grd_`；knowledge 保留旧 `sourceId`、新增 `sourceTraceId`；connectors 新增 `connectorTraceId`；sandbox 新增 approval `traceId`/`sandboxTraceId`；script sandbox 新增 `traceId`；approval-scopes 返回 grant `traceId`；server 在各事件/响应中增量携带。
- **仍未覆盖**：脚本 run（`ssrun_`）、浏览器请求/动作（旧 requestId）、DSH 子 turn、审计事件均无独立 trace id；也没有 hash-chain 审计、tombstone、内容摘要。

### 14.2 对照表：目标契约 vs 当前实现

| 主题 | 本文目标（§5–§10） | 当前 v80-hashid | 结论/建议 |
|---|---|---|---|
| 派生类型 | HMAC 派生、每类型子密钥/域分离 | HMAC-SHA256，仅靠 prefix/namespace 区分，同一 secret | 方向对；**建议至少加 per-prefix 子密钥**，最好独立 secret |
| tag 长度/编码 | 128 bit / 26 位 Crockford 小写 | 80 bit / 16 位 RFC4648 小写 | **建议升级**到 96–128 bit；现在是新格式，改代价最小 |
| 密钥 | 独立 `MIRROR_TRACE_ID_KEYS` + `kid` + 轮换 | 复用 `MIRROR_TOKEN_SECRET`，无 kid/轮换，缺失即进程随机 | **高优先修正**（见 14.4 R1） |
| 规范化 | 长度前缀 + NFC + 固定字段序，不静默截断 | JSON.stringify 数组；`_normalizeSpec` 静默截断（conv 200 / parent 80 / seq 400 / createdAt 60） | 可用但不跨语言；**建议不截断、NFC、文档冻结每 kind 字段** |
| createdAt | 默认不进 ID | 字段在 spec 但 helper 传 `''`，实际不进；通用 API 可传入 | 明确“永不用于资源 ID”或从 canonical 移除，避免未来踩坑 |
| 会话 | `conv_`，label 作 nonce | `cv_`，seq 空 + ctx（tenant/user/conv label） | 对齐；注意 label 不复用/删除后语义（现实现未处理） |
| 任务 | `task_`，parent conv + nonce | `tsk_`，parent conv + seq=taskId | 对齐 |
| 对话组/turn | `grp_` + 可选 `trn_` | `grp_`：`group.userMessage`（用户消息组）+ `group.message`（agent 消息组），parent=task | **很好地覆盖了“对话组/turn”**；DSH 子 turn 未单独建档 |
| 权限审批 | `apr_` + 上游 approvalId | `apr_`，parent task/conv，seq=requestId，namespace 带 requestKind | 对齐；审批决定/状态变更需审计事件（当前无） |
| 权限授权 | `grant_`，scope 派生、mode 可变 | `apr_` 共用前缀，seq 含 `scope:host:mode`，site 无父、conversation/auto 挂 conv | 可接受；**mode 入 ID 导致同一站点切换 always/never 变新 ID**，若要“同槽位稳定 ID”需调整；需审计记录每次变更 |
| MCP 连接器 | `mcp_`，owner + 稳定 key | `cn_`，owner + connectorId（内置/用户 id） | 对齐；用户改 connectorId 会变 ID，建议记录不可变 nonce；per-conversation 审批用 grant `apr_` |
| 浏览器沙盒 | `sbx_` 会话 + `bact_` 请求 + token 不变 | `sbx_` 会话 + 审批用 `apr_`；**无 `bact_`**；token 仍用 legacy sessionId | 会话已覆盖；建议给请求/控制动作补 trace 或至少审计事件 |
| 脚本沙盒 | `ssbx_` + `srun_`（seq） | `scr_` 实例；**run 无 trace**（仍 `ssrun_` 随机） | 补 run trace（父 scr_ + runSeq/nonce）；网络决策/输出摘要进审计 |
| 回执 | `rcpt_`，parent task，内容摘要 | `rcp_`，parent task，seq=旧 12-hex receiptId；内容无摘要 | 可用但唯一性继承 48-bit 旧 id；**建议加 contentDigest**，长期改为 attemptSeq/nonce |
| grader | `grade_`，按 task 唯一，内容摘要 | `grd_`，parent task，seq=taskId；新记录 `id` 即 grd_ | 对齐；补 contentDigest 与重评审计 |
| 知识 | `lib_/upl_/art_` 升级或 `src_` 别名 + contentDigest | 保留 `sourceId`，新增 `src_` 别名；**src_ 的派生依赖传入 conversationId** | 别名策略很好；需确认/解耦 `src_` 不随当前会话变化；加 contentDigest |
| 可验证性 | 从业务记录字段重算（不依赖可变缓存） | `verify(id)` 依赖 registry 里的 spec；节点淘汰/删除后不可验证；`verified:'registry'` 非 MAC 验证 | **高优先修正**（见 14.4 R3） |
| 删除/生命周期 | tombstone + 审计、不复用、保留期 | 删除即 `forget*`；LRU/TTL 淘汰；无 tombstone/审计；group 先淘汰 | **高优先修正**（见 14.4 R4） |
| 反向查询 | id→记录/父链/子资源/审计 + 列表/导出 API | 仅 `GET /trace/:id`（父链向上）；无子节点/按类型/按父查询；无导出/verify-only 接口 | 逐步补（见 §8.4） |
| 导出/公开证明 | 内容摘要 + 可选签名 | 无内容摘要/签名；trace 端点只返回 node+chain | 按需补 |
| 测试 | 向量、篡改、保留期、迁移 | 已有 `.lead-chrome-test/v80-hashid-test.mjs`（[`TRACE-ID.md`](TRACE-ID.md) 记录 81 checks：派生/篡改/父链/跨用户 404/持久化/store 回归）；缺少本文 14.7 的保留期/删除/密钥轮换/来源稳定等用例 | 在现有测试上补（见 14.7） |

### 14.3 值得保留的设计

1. **增量接入而非替换旧键**（receipt/source/sandbox 等旧 ID 保留），迁移风险低；grader 等“新记录直接用新 id”的处理也合理。
2. **派生输入包含 owner + parent + 业务锚点**：`tenantId/userId/conversationId/parentId/seq`，能把记录钉在会话/任务上；跨用户时 `lookup` 以 `tenant+user` 过滤并统一 404，方向正确。
3. **`grp_` 同时有 userMessage 组与 message 组**，用 namespace 区分、parent 均为 task，正好把“用户的一轮”和“agent 的一条消息组”分层；这比本文 `grp_` + `trn_` 的拆分更贴近现有 UI。
4. **父链中每个节点都做 owner 校验**（`chain()` 逐节点 `get(current, owner)`），不会顺着 parentId 泄漏他人节点。
5. **registry 只做查询缓存/索引而非授权**（授权仍由各 store 的 ctx 逻辑负责），符合“ID 不是权限”。

### 14.4 风险与缺口（按修复优先级）

**R1（高）密钥复用、无轮换、无 kid。** `secret = MIRROR_TOKEN_SECRET`：  
- 轮换 token 密钥 ⇒ 所有历史 trace ID 重算失败；  
- token 密钥泄露 ⇒ 不仅能签 token，还能伪造任意 trace ID（包括伪造 `verified:true`）；  
- 没有 key id，无法“新写用新密钥、旧 ID 用旧密钥验”；  
- 未设置 env 时进程内随机：多实例/重启后同一资源得到不同 ID、历史 ID 不可验证；代码注释也承认这一点。  
**建议**：新增独立 `MIRROR_TRACE_ID_SECRET`（≥32B；支持 `MIRROR_TRACE_ID_KEYS` + `kid`）。至少先做 `subkey = HMAC(root, "mirror/id/v1/"+prefix)` 的域分离；**兼容期**：旧算法用 `legacyHmac:true` 验旧 ID，新写新算法；记录里存 `idKid`。轮换计划与 token 解耦。

**R2（中高）80-bit body 偏短。** 16 个 base32 字符 = 80 bit；按生日界，10⁹ 个对象碰撞概率约 4×10⁻⁷（约千万分之四），长期审计/海量对象下不如 128 bit 稳妥；也低于 W3C trace-id 的 128 bit。在线伪造仍不可行（2⁸⁰），所以不是“能被攻破”，而是“余量不足、规范上偏低”。  
**建议**：新格式升到 **96 bit（20 字符）或 128 bit（26 字符 Crockford）**；由于现在刚开始接入，趁早改格式最便宜。若担心已有 ID，可保留旧正则仅用于读取/校验，新增前缀版本或 `idFormat` 字段。

**R3（高）可验证性锚定在可变 registry，而非业务记录。**  
- `handleTraceGet` 调用 `verify(id)`，该方法找 registry node 并用其中的 `spec` 重算，**不读取 receipt/grader/task 等业务记录**。如果攻击者能同时改 `.data/trace-index.json` 的 `spec`（或节点里的 `parentId/meta`）与显示数据，验证仍可能通过；`meta`（如 `sessionId`、`taskId`、`receiptId`）完全不在 HMAC 输入里，可被单独篡改而不破坏 `verified:true`。  
- registry 上限 5000、30 天未访问即淘汰、group 最先淘汰；对于“回执/知识/对话组等要长期可追溯”的要求，**验证会随时间自然失效**（返回 `UNKNOWN_TRACE`），即使业务记录还在。  
- legacy 节点 `verify` 返回 `verified:'registry'`，容易被 UI 当成“已验证”。  
**建议**：把权威派生输入存进**业务记录**（`tenantId/userId/.../seq/idKid/idFormat`，及必要的 parent ID 字段）或独立只追加的溯源记录，`verify` 从业务记录取字段重算再与 ID 比对；registry 仅作 `id→store` 路由缓存，可丢失/重建；把 `meta` 与显示字段从业务记录读取，不把 `meta` 当作已验证数据。若保留 registry 校验，至少要在 `verified` 语义上区分 `hmac` / `registry`，且不要以 registry 缺失判定“ID 不存在”（应查业务记录）。

**R4（高）删除/淘汰即遗忘，无 tombstone/审计链。** `forgetConversation`/`forgetOwner` 在会话/账号删除时删除 trace 节点；`remove()`/LRU/TTL 也会删；没有“删除事件”、没有 hash chain、没有导出证明。与需求“删除后能否追溯、回收后 ID 是否复用”直接冲突。  
**建议**：最小可行版：会话/账号/资源删除路径写 `tombstone`（id、type、owner、parent、删除时间/原因、前一条审计 hash），再按保留期清理；trace 节点保留策略与服务端业务保留期对齐（不与 5000 LRU 绑定）；审计事件可选 `evt_` + hash chain（§8.3）。注意账号删除若按合规需彻底擦除 PII，则只保留不可逆 ID 与删除事件，不保留正文。

**R5（中）覆盖缺口与稳定性疑点。**  
- 脚本 run（`ssrun_...`）、浏览器请求/控制（旧 requestId）、DSH 子 turn 没有 trace；发生“某次脚本读宿主网络/某次浏览器导航”的审计无法用 trace 精确引用到事件（只能到 sandbox/approval 粒度）。  
- 知识 `src_` 的 helper 以 `conversationId`（取自 source 的会话或 `currentConv`）参与派生；对**不绑定会话的库文件**，在不同会话做 reindex 可能得到不同 `src_`。需要核对调用点并改为“owner + sourceId（+sourceType）”，或固定来源会话。  
- 回执 `rcp_` 的 seq 是旧 12-hex 随机 receiptId：trace 唯一性继承 48-bit 旧 id；旧 id 只在当前 owner 列表内查重，列表裁剪后理论上可撞（概率低）；且“同 task 多次回执”的顺序只能靠旧 id，不是 seq。建议新增持久 attemptSeq/nonce；`id` 与 `traceId` 的关系要在 API 中明确。  
- `apr` 前缀同时用于 approval 与 approvalGrant：虽然 kind 白名单 + namespace 可区分，但外部看到 `apr_` 不知道是请求还是授权；若要在日志/UI 区分可拆前缀（如 `agr_`）。  
**建议**：至少给 script run、browser request 加 trace（或审计事件+`scr_`/`sbx_` 关联）；knowledge 去会话耦合；验收测试覆盖。

**R6（中低）规范化与 API 通用入口。** `deriveTraceId` 是导出 API，可传任意 `createdAt/namespace/seq`；截断是静默的；JSON 字符串序列化在跨语言审计工具中需完全复刻；NFC 未做；字段超长截断可能让不同输入得到同一 ID。  
**建议**：为每个 kind 固化字段清单/长度上限，超长**拒绝**而不是截断；对文本做 NFC；canonical 改用长度前缀（或明确只支持 JS 实现）；把 `createdAt` 从 canonical 移除或锁定为永不传；写文档/单测固定向量。

**R7（中低）可追溯 API 仍不完整、scope 只到 user。** 只有 `GET /trace/:id`；`chain` 只向上；没有“按 task/conv/source 反查子节点/事件”、没有 verify-only、没有导出。`get(id, owner)` 的 owner 是 tenant+user，不含 conversation；同一用户的 A 会话可以读取其 B 会话的 trace 节点（含 `meta.sessionId` 等）；虽然 token 仍阻止其控制另一会话的浏览器，但“跨会话隔离”的语义应在 API 层再收紧（或至少不返回可用于攻击的 sessionId/requestId 等句柄）。  
**建议**：按 §8.4 补 API；对 `sandbox/task` 等节点支持 conversation scope 校验；trace 输出不回显 token/secret；确认 `meta` 的句柄字段是否需要脱敏。

**R8（中）新旧 ID 双轨未收口。** 现在多数资源是“旧 ID 为主键 + `traceId` 旁路”，API/前端仍以旧 ID 导航；新 ID 能在 `/trace/:id` 查，但拿 `rcp_`/`cv_`/`tsk_` 去业务 API（`GET /receipts/:id`、tasks、sessions 等）未必可用；前端 `groupId` 与旧 FNV 兼容、反馈/导出/分享的引用还需要统一。  
**建议**：在迁移计划中明确每个 API 的双读窗口与切换点；`trace` 端点作为只读溯源入口；业务 API 至少接受对应 traceId 或给出 409/文档说明；导出包标注 `idFormat`。

**R9（中）持久化/多实例/并发。** registry 为每进程内存 + 400ms 节流 JSON 写入；多实例下各自维护节点、互相看不到；崩溃可能丢最后一段写入；`.data/trace-index.json` 可能成为新的敏感元数据文件（含 sessionId、taskId、标题等），需纳入备份/权限/清理策略。  
**建议**：短期单实例可接受，但文档写明限制；长期把溯源真相放业务记录/审计，registry 可重建；文件 0600、原子写（复用 `store-io` 已做）；若多实例，先让 `/trace` 只按业务记录验证（R3 的修法）即可去掉共享状态依赖。

### 14.5 当前实现格式示例（演示 secret，仅用于核对实现）

用当前 `trace-id.js` 的 `TraceIdService({ secret: 'v80-demo-id-secret-0123456789' })`；ctx = `{tenantId:'acme', userId:'u_1024', conversationId:'main-6f1c2a9e-4b8d-4c2e-9a60-3f7d2b1e8c44'}`；仅示例，不是生产数据：

| 资源（helper） | 调用要点 | 输出 |
|---|---|---|
| 会话 `conversationTraceId(ctx)` | — | `cv_ys6upct6z55bkluy` |
| 任务 `taskTraceId(ctx, taskId)` | taskId=`8f3b2c1d-5e6a-4f70-9b81-2c3d4e5f6a7b` | `tsk_oxe7v67cni2nntz4` |
| 对话组（用户消息） `groupTraceId` | `userMessageId:'m0'` | `grp_amofv3wgtwktwwjo` |
| 对话组（agent 消息） | `userMessageId:'m0', messageId:'m1'` | `grp_p5plrtjozfyniqzg` |
| 审批 `approvalTraceId` | `requestId:'apr-dsh-7c1e9a2b', taskId, requestKind:'browser'` | `apr_ny5vkvpeawotnmsq` |
| 授权（站点） `approvalGrantTraceId` | `scope:'site', host:'example.com', mode:'always', grantKind:'browser'` | `apr_gqtydxnxnwhntaej` |
| 授权（会话） | `scope:'conversation', host:'*', mode:'always'` | `apr_xbv44cjnbfdwsxsv` |
| MCP 连接器 `connectorTraceId(ctx,'local-browser')` | — | `cn_vgrcpf2zlvo7bywo` |
| 浏览器沙盒 `sandboxTraceId` | sessionId=`browser-1b7d64a0-2c9e-4f3a-8d51-9e0b7a6c5d4f` | `sbx_zvwqpizfq6odazsq` |
| 脚本沙盒 `scriptSandboxTraceId` | sandboxId=`ss_1a2b3c4d5e6f7a8b` | `scr_lushrd7n5xzivn37` |
| 回执 `receiptTraceId` | taskId 同上，receiptId=`a1b2c3d4e5f6` | `rcp_ycdqkqhkls37zbr3` |
| grader `gradeTraceId` | taskId 同上 | `grd_pig66lslkqgk6rye` |
| 知识 `sourceTraceId` | sourceId=`lib_0123456789abcdef`, sourceType=`library`，conversationId 同上 | `src_jdr5sxggt7nx4kad` |

> 这些值依赖当前实现；若升级到 128-bit/独立 secret，旧值只能按 legacy 验证（或在新旧算法之间做 `legacyHmac` 分支）。

### 14.6 建议的最低加固集（不推翻现有实现）

1. **密钥独立 + kid + 轮换**：新写用 `MIRROR_TRACE_ID_SECRET`（可管多 key），旧 ID 用 legacy secret 验证；对 token 与 trace 做域分离。
2. **长度升级**：当前格式升级为 96/128 bit；若短期不改，至少在文档标注“80-bit 为 demo 级余量”并在后续版本升级。
3. **验证回归记录**：把 `idKid` 与派生输入放到业务记录；`verify` 从业务记录重算，registry 仅作路由缓存；正确区分 `verifiedVia`。
4. **保留与删除**：`forgetConversation/forgetOwner` 改为写 tombstone + 审计，再做数据清理；节点/审计保留期与业务记录对齐；不要再“group 先淘汰”。
5. **覆盖补齐**：script run、browser request/control、DSH 子 turn（可选）加 trace 或审计事件；knowledge `src_` 去会话耦合；receipt 加 `contentDigest`。
6. **测试**：见 14.7。

### 14.7 针对本实现的验收测试建议

- 对每个 helper 用固定 secret 断言 §14.5 的向量（或更新后的向量），再断言同一输入跨重启/跨进程稳定（持久 secret 下）。
- 篡改测试：改业务记录的 tenant/任务/父字段后，`verify` 必须失败；改 `trace-index.json` 的 spec/meta 不能让业务记录“变成合法”；`verifiedVia` 区分。
- 生命周期：节点被 LRU/30d 淘汰后，业务记录仍在时 `/trace/:id` 仍应可验证（修 R3 后）；删除会话/账号后 tombstone 可查、ID 不复用、业务数据按保留期清理。
- 覆盖：同一 task 多次 receipt 得到不同 `rcp_`；同 sandbox 多次 run（若新增 `srun_`）序号不重复；同库文件在两个会话 reindex 得同一 `src_`（修 R5 后）。
- 跨用户/跨会话：A 用 B 的 `cv_/tsk_/rcp_/sbx_/scr_/src_` 调 `/trace` 全部 404；同用户跨会话的 trace 可见性符合产品定义（至少不泄漏 session/request 句柄）。
- 回归：existing `tests/run-all.mjs` 与 v79/v80 攻击测试全部通过；traceId 为空/异常时旧流程不崩（当前多处 `try/catch` + null，注意 `id` 回退逻辑对 grader 等新记录的影响）。
- 性能：高频 helper（group 事件）派生不应显著增加延迟；registry 写盘节流与淘汰在 5000+ 节点下的表现。

---

*本文件仅包含调研结论与设计建议，未对产品代码、测试、配置做任何修改。§5.6 的示例由 `v80-demo-id-key` 按本文目标规则计算；§14.5 由当前 `trace-id.js` 实现计算；两者均为演示密钥，生产密钥必须独立生成、权限受控。*
