# 可溯源哈希 ID（v80-hashid）

> 产品实现文档。目标：让对话组（turn / message group）、会话（conversation）、
> 审批 / 授权、MCP 连接器、浏览器 / 脚本沙盒、任务、回执、grader、知识来源
> 都带一个**确定性的、带密钥的、可校验的、可顺父链回溯的** ID，同时不破坏
> 现有 API 字段与旧测试。
>
> 实现文件：`mirror-gateway/trace-id.js` + 各 store / server / script-sandbox 接线。
> 调研与后续演进建议另见 `TRACE-ID-RESEARCH.md`（该文件为独立调研，不是本实现的契约）。

---

## 1. ID 格式与派生规则

```
<prefix>_<base32(HMAC-SHA256(secret, canonical(spec)))[0..16]>
```

- `prefix`：资源类型（见 §2），小写。
- 主体：HMAC-SHA-256 输出的**前 10 字节**（80 bit），编码为 **16 位小写 RFC 4648 base32**（字母表 `a-z2-7`）。
- 示例：`cv_f2o5i24sqd7n557k`、`tsk_cfrao4agidfq7mvb`、`rcp_bow6kxwdx7sl3efz`。
- 正则：`^(cv|tsk|grp|sbx|scr|apr|cn|rcp|grd|src)_[a-z2-7]{16}$`

`canonical(spec)` 是固定顺序的 JSON 数组（防分隔符歧义）：

```js
JSON.stringify([
  namespace,       // 逻辑命名空间，如 'task' / 'group.message' / 'approval.script.network'
  tenantId,        // 缺省 'default'
  userId,          // 缺省 'default'
  conversationId,  // 缺省 ''
  parentId,        // 父 trace id，根资源为 ''
  seq,             // 资源自身的稳定标识（taskId / requestId / sessionId / sourceId ...）
  createdAt,       // 仅当调用方把 createdAt 作为输入时使用；内置 helper 传 '' 以保持跨重启稳定
])
```

实现中的 `namespace` / `seq` 选择（内置 helper）：

| 资源 | kind | prefix | namespace | parent | seq |
|---|---|---|---|---|---|
| 会话 | `conversation` | `cv_` | `conversation` | — | `''` |
| 任务 / turn | `task` | `tsk_` | `task` | conversation | taskId |
| 用户消息组（turn） | `group` | `grp_` | `group.userMessage` | task | userMessageId |
| 单条 agent 消息组 | `group` | `grp_` | `group.message` | task | `userMessageId:messageId` |
| 审批请求（浏览器 / 脚本 / 脚本联网） | `approval` | `apr_` | `approval.<requestKind>` | task；无 task 时 conversation | requestId |
| 授权记录（站点 / 会话“一直允许”/ 自动批准 / 连接器授权） | `approvalGrant` | `apr_` | `approvalGrant.<grantKind>` | 会话级为 conversation；站点级为 — | `scope:host:mode` |
| 浏览器沙盒会话 | `sandbox` | `sbx_` | `sandbox` | conversation | sessionId |
| 脚本沙盒 | `scriptSandbox` | `scr_` | `scriptSandbox` | conversation | sandboxId（`ss_...`） |
| MCP 连接器（含系统连接器） | `connector` | `cn_` | `connector` | — | connector id（现有 12-hex 或系统 id） |
| 回执 | `receipt` | `rcp_` | `receipt` | task；无 task 时 conversation | receipt id |
| grader | `grader` | `grd_` | `grader` | task | taskId |
| 知识来源 | `source` | `src_` | `source` | 来源所属 conversation | 现有 `sourceId`（`lib_/upl_/art_<sha1-16>`） |

说明：

- **重复调用稳定**：同一个 `(tenant, user, conversation, parent, seq, namespace)` 永远得到同一个 ID；例如重新调用 `taskTraceId(ctx, taskId)` 结果不变。
- **不把可变字段放进派生输入**：prompt、正文、URL、展示名、token、路径都不参与派生（`meta` 只进注册表，不进 HMAC）。
- **`createdAt`** 在通用 `derive()` 中可作为输入；内置 helper 为保持跨重启可重算统一使用 `''`，节点真实创建时间记录在注册表 `createdAt`。
- **时间 / 删除不改变 ID**：同一逻辑资源重算仍得同一个 ID；删除后重建同一个 owner + 同一 label 会得到同一 ID（当前 demo 的 conversation label 由客户端生成；未实现 tombstone）。

### 密钥

- 密钥来源：`MIRROR_TOKEN_SECRET`（与现有会话 token 共用环境变量；**未新增独立密钥**，这是当前实现的取舍，见 §8 遗留）。
- 缺失时：进程内 `crypto.randomBytes(32)` 生成随机密钥并 **warn 一次**；进程内 ID 正常生成 / 查询 / 校验，但重启后旧 ID 不能再被重算校验（注册表里仍保留历史节点与 spec 时，`verify(id, spec)` 可重算比较但会与新密钥不匹配；如实记录为设计限制）。
- 长度 < 16 时也会 warn，但仍使用。
- 密钥不进任何日志、响应或 `trace-index.json`。

### 校验

`verifyTraceId(id, spec?)`（或 `service.verify(id, spec?)`）：

- 传 `spec`：按 spec 重新派生并与 `id` 恒定时间比较；kind 可从 id 前缀推断（`apr` 会尝试 approval / approvalGrant），不匹配返回 `{ok:false, code:'TRACE_ID_MISMATCH'}`。
- 不传 `spec`：查注册表；节点有派生 spec 则重算比对；显式 ID / legacy 节点只按注册表接受；未知 / 被篡改（不在注册表）返回 `{ok:false, code:'UNKNOWN_TRACE'}`。
- 校验只证明“持有密钥者按规则签发了这个 ID”，**不是公开展示可验证的签名**；没有 `spec` 时依赖注册表，注册表条目被 LRU/TTL 淘汰后只能用 `spec` 重算或查业务记录。

---

## 2. 前缀表

| prefix | kind | 覆盖资源 | 附加字段（新增，保留旧字段） |
|---|---|---|---|
| `cv_` | `conversation` | 会话 | `conversationTraceId` |
| `tsk_` | `task` | 智能体任务 / turn | `taskTraceId`、`traceId`（任务对象/事件/响应） |
| `grp_` | `group` | 用户消息组 / agent 消息组 | `groupTraceId`（响应、WS 事件） |
| `sbx_` | `sandbox` | 浏览器沙盒会话 | `sandboxTraceId` |
| `scr_` | `scriptSandbox` | 脚本沙盒 | `scriptSandboxTraceId`、`sandboxTraceId`、`traceId` |
| `apr_` | `approval` | 审批请求（浏览器 / 脚本 / 脚本联网） | `traceId`、`approvalTraceId`（请求），授权 grant 的 `traceId` |
| `apr_` | `approvalGrant` | 站点 / 自动批准 / 会话“一直允许”/ 连接器授权记录 | `traceId` |
| `cn_` | `connector` | 用户 HTTPS MCP 连接器、系统连接器 | `connectorTraceId` |
| `rcp_` | `receipt` | 任务回执 | `receiptTraceId`、`traceId` |
| `grd_` | `grader` | 独立验收结果（新记录 `id` 即派生 ID） | `gradeTraceId`、`traceId` |
| `src_` | `source` | 知识检索 / 读取来源 | `sourceTraceId`（旧 `sourceId` 形态不变） |

`apr` 前缀由两种 kind 共用；通过 `kind` 或注册表节点区分。

---

## 3. 注册表与持久化（`trace-index.json`）

`trace-id.js` 里的 `TraceIdService` 维护 `nodes: Map<id, node>`：

```js
node = {
  id, kind, tenantId, userId, conversationId, parentId, createdAt,
  meta,              // 非敏感小字段（taskId/requestId/status/title 等，字符串截断）
  spec,              // 可重算的派生输入（显式 ID / legacy 节点无 spec）
  legacy,            // 非派生显式 ID 标记
  lastAccessAt,
}
```

- **持久化**：服务器启动后调用 `enableTracePersistence(dataDir/trace-index.json)`；`server.js` 在 `MIRROR_TRACE_INDEX !== '0'` 时启用。写盘走 `store-io.js` 的原子写（tmp + fsync + rename，0600），文件 `version:1, stats, nodes[]`。
- **默认不持久化**：独立 store 单测进程里默认只用内存注册表（`MIRROR_TRACE_INDEX_PERSIST=1` 可显式开启），避免在隔离测试的临时数据目录里多出文件、破坏既有“目录文件列表”断言。
- **上限与淘汰**：默认 `maxEntries = 5000`，超限时优先淘汰 `kind:'group'`（消息组节点最多），再按 `lastAccessAt` 最旧淘汰；默认 `maxAgeMs = 30 天`，在启动加载、`prune()`（每 500 次注册触发一次）时清理过期节点。`stats()` 暴露 `nodes / maxEntries / evictions / prunes / registered / persistent / file`。
- **写盘节流**：默认 `minWriteIntervalMs = 400`；文件不存在或距上次写盘已超过间隔时立即写，否则合并 400ms 内的后续修改为一次写盘；进程正常退出（`SIGINT`/`SIGTERM` 的 `shutdown()`）会 `flushTraceIndex()`。测试可传 `minWriteIntervalMs: 0`。
- **清理联动**：
  - `DELETE /api/mirror/conversations/:id` → `forgetTraceConversation(ctx)`，从 trace 索引删除该会话节点，响应 `removed.traces` 计数。
  - 删除账号 → `forgetTraceOwner(ctx)`，清理该 tenant+user 全部节点。
  - 启动加载后自动 `prune()`（过期 + 上限）。
- **损坏处理**：复用 `store-io.js`，损坏文件会备份为 `.corrupt-<ts>` 并回退空注册表。
- **写入权限**：`trace-index.json` 已加入 `server.js` 的 `DATA_FILE_NAMES`，启动时收紧为 0600。

---

## 4. 查询 API 与回溯流程

### 接口

```
GET /api/mirror/trace/:id
身份：X-User-Id / X-Tenant-Id（与其它 /api/mirror/* 相同）
```

200 响应（必需字段 + 附加字段）：

```json
{
  "ok": true,
  "id": "rcp_bow6kxwdx7sl3efz",
  "traceId": "rcp_bow6kxwdx7sl3efz",
  "kind": "receipt",
  "prefix": "rcp",
  "tenantId": "tenant-a",
  "userId": "alice",
  "conversationId": "conv-demo",
  "parentId": "tsk_cfrao4agidfq7mvb",
  "createdAt": "2026-12-20T...",
  "meta": { "receiptId": "receipt-demo", "taskId": "task-demo", "conversationId": "conv-demo", "status": "done" },
  "verified": true,
  "verifiedVia": "hmac",
  "chain": [
    { "id": "rcp_...", "kind": "receipt", "parentId": "tsk_..." },
    { "id": "tsk_...", "kind": "task", "parentId": "cv_..." },
    { "id": "cv_...", "kind": "conversation", "parentId": "" }
  ]
}
```

- **归属校验**：节点的 `tenantId` + `userId` 必须与请求身份一致；跨用户 / 跨租户、未知或格式非法的 id 一律返回 **404** `{ok:false,error:'TRACE_NOT_FOUND'}`（不泄露存在性）。
- `chain` 从目标节点开始沿 `parentId` 向上回溯（最多 16 层，环保护）；链上任何不属于当前用户的节点都不会返回。
- 其它错误：非 GET → 405。

### 反查示例

```bash
# 1) 从回执/回执接口拿到 receiptTraceId（或 traceId）
curl -H 'X-Tenant-Id: tenant-a' -H 'X-User-Id: alice' \
  'http://127.0.0.1:8790/api/mirror/receipts'

# 2) 直接查 trace，一次拿到 parentId + chain
curl -H 'X-Tenant-Id: tenant-a' -H 'X-User-Id: alice' \
  'http://127.0.0.1:8790/api/mirror/trace/rcp_bow6kxwdx7sl3efz'

# 3) 顺着 parentId 逐级回溯：receipt -> task -> conversation
curl -H 'X-Tenant-Id: tenant-a' -H 'X-User-Id: alice' \
  'http://127.0.0.1:8790/api/mirror/trace/tsk_cfrao4agidfq7mvb'
```

典型链路：

```
conversation(cv_)
  └─ task(tsk_)
       ├─ group: 用户消息组(grp_)            ← task 创建时生成 userMessageId
       ├─ group: agent 消息组(grp_)          ← 每条 chat.message 事件（含 messageId）
       ├─ approval request(apr_)             ← 浏览器/脚本/联网审批
       │    └─ browser sandbox(sbx_)         ← 批准并建/复用会话后关联（node 本身父为 conversation）
       ├─ script sandbox(scr_)               ← 脚本沙盒（父为 conversation）
       ├─ receipt(rcp_)                      ← 回执
       └─ grader(grd_)                       ← 验收结果
knowledge source(src_) ── 所属 conversation(cv_)
connector(cn_) ── 无父（账号级）
approvalGrant(apr_) ── 站点级无父；会话级 / 自动批准 / 连接器授权父为 conversation
```

说明：`sandboxTraceId` 的父节点是 conversation（会话本身不属于单个 task）；审批请求节点记录的 `meta.taskId` 可用于把两者关联。脚本运行的 audit 行带 `sandboxTraceId` + `runId`（`ssrun_...`），没有单独的 run trace kind。

### 代码层校验示例

```js
import { TraceIdService } from './mirror-gateway/trace-id.js';
const svc = new TraceIdService({ secret: process.env.MIRROR_TOKEN_SECRET });
const id = svc.taskTraceId(ctx, taskId);
svc.verifyTraceId(id);                 // { ok: true, kind: 'task', verified: 'hmac' }
svc.verifyTraceId(tamperedId);         // { ok: false, code: 'UNKNOWN_TRACE' }
svc.verifyTraceId(id, spec);           // 按 spec 重算（不依赖注册表）
```

---

## 5. 覆盖接线（按资源）

| 资源 | ID 字段 | 生成 / 暴露位置 |
|---|---|---|
| 会话 | `conversationTraceId` | `server.js` 的 task 创建响应 / `GET /api/mirror/tasks`（含 query conversationId 时顶层）/ 沙盒控制 token 响应 / 脚本状态 / 上传 audit；节点在 task / 沙盒 / 批准等首次出现时注册 |
| 任务 / turn | `taskTraceId`、`traceId`、`userMessageId` | `tenantRegistry.create` 后由 `ensureTaskTrace()` 挂到 task 对象；task 创建 202 响应、task 列表、所有 agent 事件（`broadcastTaskEvent` / 最终 phase） |
| 用户消息组 | `groupTraceId`（`group.userMessage`） | task 创建响应 / task 列表；`ensureTaskTrace` |
| agent 消息组 | `groupTraceId`（`group.message`） | `chat.message` 规范化后的 WS 事件（`runTaskInBackground.onEvent`），包含 `messageId` |
| 审批请求（浏览器 / 脚本 / 脚本联网） | `traceId`、`approvalTraceId` | `sandbox/sandbox-store.js` `create()`；`publicView()` → `/api/mirror/sandbox/*`、`/api/mirror/script-sandbox/pending`、WS 审批卡片 |
| 授权记录 | 响应/grant 的 `traceId`；`GET /approval-scopes` 每个 site 的 `traceId` | `approval-scopes.js`（setSite / setAutoApproveAll / grantConversation / list）、连接器授权（`/api/mirror/connectors/approval`） |
| 浏览器沙盒会话 | `sandboxTraceId` | `sandbox/sandbox-store.js` `rememberSession` / `decide` / `attachSession`；`server.js` 的 acquire / ask 批准响应与 `sandbox.ready` 事件、`findSessionForOwner` |
| 脚本沙盒 | `scriptSandboxTraceId`、`sandboxTraceId`、`traceId` | `script-sandbox.js` `createScriptSandbox` / `describe()` / `runScript()` 失败与成功结果；`script-audit.jsonl` 的每个 `script.run` 行；`/api/mirror/script-sandbox/open|status|run` |
| MCP 连接器 | `connectorTraceId` | `connectors/store.js` `publicConnector` / `publicBuiltin` / `add` / `list` / `pendingApprovals`；系统连接器也按账号派生 |
| 回执 | `receiptTraceId`、`traceId` | `receipt/store.js` `add()`；`list`/`get` 为 v80 之前写入的旧回执补算（不写盘）；`/api/mirror/receipts` |
| grader | `gradeTraceId`、`traceId`；新记录 `id` 即派生 ID | `grader/store.js` `add()`；`list`/`get` 为旧记录补算；`agent.grade` 事件；`/api/mirror/grader/run` |
| 知识来源 | `sourceTraceId`（旧 `sourceId` 形态完全保留） | `knowledge/store.js` `_build` → `sources`；`retrieve/search` 命中项与 `read()` 的 `source` |

附带携带 trace 的位置：

- **脚本审计** `mirror-gateway/.data/script-audit.jsonl`：`script.run` 行带 `sandboxId` / `runId` / `sandboxTraceId` / `scriptSandboxTraceId`；`upload.zip` / `upload.file` 行带 `conversationTraceId`（若有脚本沙盒还带 `scriptSandboxTraceId`）。
- **活动 / WS 事件**：所有 agent 事件由 `broadcastTaskEvent` 加上 `taskTraceId`（以及 `conversationTraceId`）；`chat.message` 另加 `groupTraceId`；最终 `agent.phase` 带 task/group 的 trace 字段；`agent.grade` 带 `gradeTraceId`。
- **回执 / grader 记录本身**包含上述 trace 字段并随 API 返回。
- **清理**：会话删除 / 账号删除同时清理 trace 索引节点（见 §3）。

兼容性要点：

- `taskId`、`conversationId`、`requestId`、`sessionId`、连接器 `id`（12-hex）、回执 `id`、脚本沙盒 `id`（`ss_...`）/ `runId`（`ssrun_...`）、知识 `sourceId`（`lib_|upl_|art_<sha1-16>`）**都保持原样**；trace 字段是新增字段。
- grader 新记录的 `id` 改为派生 `grd_...`，仍满足旧校验 `^[A-Za-z0-9_-]{1,64}$`；按 `taskId` 的 API 查询不变，已有旧记录保留旧 `id` 并补算 `gradeTraceId`。
- 前端 `web/js` 未改动：`groupId` 仍由前端 FNV 计算；后端额外在响应 / WS 事件里提供 `groupTraceId`，后续 UI 展示可直接使用。

---

## 6. 环境变量与运维

| 变量 | 默认 | 说明 |
|---|---|---|
| `MIRROR_TOKEN_SECRET` | 未设置 → 进程内随机 + warn | trace ID 与现有 token 共用密钥；要跨重启可校验，生产必须设置 ≥32 字节随机值 |
| `MIRROR_TRACE_INDEX` | `1`（server 启用持久化） | 设为 `0` 则 server 只用内存注册表，不写 `trace-index.json` |
| `MIRROR_TRACE_INDEX_PERSIST` | 未设置（仅测试/工具显式 `=1`） | 独立进程（非 server）启用默认单例持久化；server 不依赖它 |
| `MIRROR_DATA_DIR` | `mirror-gateway/.data` | `trace-index.json` 所在目录 |

启动日志：未设置 `MIRROR_TOKEN_SECRET` 时输出一条 `[trace-id] ...` 警告（不打印密钥）。`trace-index.json` 在 server 停止时 `flush`。

---

## 7. 测试与验证

- 新测试：`node .lead-chrome-test/v80-hashid-test.mjs`（81 checks）：
  - 派生确定性、不同输入不同 ID、各前缀、tampered ID 被 `verify` 拒绝、父链、跨用户查询 404、无密钥仍可用；
  - 上限 LRU、过期清理、持久化 reload、错误密钥拒绝、注册表校验；
  - 各 store 新字段 + 旧字段不破坏（receipt / grader / connector / approval-scopes / sandbox / script-sandbox / knowledge sourceId）；
  - 隔离临时网关上的 `GET /api/mirror/trace/:id`（unknown 404、跨用户 404、链、落盘、无 secret 启动）。
- 全量回归：`node tests/run-all.mjs` → **21/21 测试文件通过**（未改动任何既有测试文件）。
- 语法检查：`node --check` 覆盖 `trace-id.js`、`server.js`、`sandbox/sandbox-store.js`、`script-sandbox.js`、`connectors/store.js`、`approval-scopes.js`、`receipt/store.js`、`grader/store.js`、`knowledge/store.js`。
- 测试不连接、不重启 8790 的活网关；HTTP 测试使用临时数据目录 + 随机空闲端口（并显式拒绝 8790）。

---

## 8. 未接入项 / 已知限制

1. **没有独立 ID 密钥与 `kid` / 轮换**：按本任务要求复用 `MIRROR_TOKEN_SECRET`。若需要长期存证 / 对外验证，应按 `TRACE-ID-RESEARCH.md` §5.4 用独立根密钥 + 子密钥 + `kid`，并考虑签名。
2. **HMAC-ID 不是公开可验证签名**；80 bit 截断是当前约定（16 字符），低于调研建议的 128 bit。碰撞概率在 demo 规模可忽略，但跨系统全局唯一不保证；如要 128 bit / 26 字符需升级格式版本并迁移。
3. **无 tombstone / 删除即遗忘**：删除会话/账号会移除 trace 节点；注册表超上限或超过 30 天也会淘汰，之后 `GET /api/mirror/trace/:id` 返回 404，只能凭业务记录 + spec 重算（`verify(id, spec)`）。
4. **不是防篡改审计链**：`trace-index.json` 是普通原子写 JSON 快照，没有 hash chain / append-only 日志 / 签名；有数据目录写权限者可删改它（业务 `.data/*.json` 同理）。
5. **未生成独立的「turn」kind**：turn / 消息组复用 `grp_`；脚本每次运行没有独立 run trace ID（保留 `runId = ssrun_...`，通过 `sandboxTraceId` 关联）。
6. **既有 id 本身不是派生 ID**：浏览器 `sessionId`、连接器 `id`、回执 `id`、脚本沙盒 `id`/`runId`、`sourceId` 仍由各模块生成；新增的 trace 字段是可校验别名，未把主键改造成派生 ID（避免破坏旧 API / 旧数据）。
7. **知识内容无新增 `contentDigest`**：`sourceId` 仍为 sha1(type+ref) 前 16 hex，`src_` 只绑定 owner + 来源 conversation + sourceId；内容更新后的版本区分未接入。
8. **未覆盖的资源**：plan、task-control、inbox、notes、share、artifacts、memory、skills、feedback、scheduled 等 store 尚未单独派生 trace kind；它们只可能出现在任务事件 / 回执的关联字段中。**前端 UI 未展示 / 未复制 trace ID**；`web/js/**` 未修改。
9. **审批授权记录的持久化文件**（`approval-scopes.json`、`connectors.json` 的 approvals）不保存 traceId 字段；授权 trace ID 由当前记录按规则重算，列表接口现算并返回。
10. **旧数据**：`receipts.json` / `grader.json` 的旧记录在读取时补算 trace 字段（不写盘）；旧任务 / 会话节点在首次读取 / 创建 task 列表或新任务时注册，`createdAt` 为首次注册时间。

---

## 9. 关键文件

- `mirror-gateway/trace-id.js` — 派生、校验、注册表、持久化、便捷 helper。
- `mirror-gateway/server.js` — 持久化开启、`/api/mirror/trace/:id`、任务 / 事件 / 回执 / grader / 审批 / 沙盒接线、清理与 shutdown flush。
- `mirror-gateway/sandbox/sandbox-store.js` — 审批请求 `traceId`、浏览器会话 `sandboxTraceId`、授权 grant。
- `mirror-gateway/script-sandbox.js` — 脚本沙盒 `scriptSandboxTraceId`、audit / 结果携带。
- `mirror-gateway/connectors/store.js` — `connectorTraceId`、连接器授权 trace。
- `mirror-gateway/approval-scopes.js` — 授权记录 trace。
- `mirror-gateway/receipt/store.js`、`grader/store.js`、`knowledge/store.js` — `receiptTraceId` / `gradeTraceId` / `sourceTraceId`（保留旧字段）。
- `.lead-chrome-test/v80-hashid-test.mjs` — 新测试。
- `TRACE-ID-RESEARCH.md` — 调研与目标契约（独立文件）。
