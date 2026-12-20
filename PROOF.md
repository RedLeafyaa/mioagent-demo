# 可验证执行回执（Verifiable Execution Receipt / Agent Proof-of-Work）

> v84-proof · `mirror-gateway/proof/` + `mirror-gateway/receipt/store.js` + `mirror-gateway/server.js` + `scripts/verify-proof.mjs` + `web/js/components/receipt-card.js`

每个任务回执都可以额外生成一份**可独立校验**的证明：把「用户请求 → 每步工具调用/结果 → 审批/授权决定 → 来源列表 → 最终答复 → token 成本 → grader 结论」用规范化 JSON 串成**哈希链**，再用网关的 **Ed25519** 私钥对链头 `rootHash` 签名。任何人拿到证明 JSON 就可以离线重算整条链并验签——**不需要连接网关，也不需要服务器私钥**。

它解决的是「回执文件可以被改、改动后无从发现」的问题：改一个字、换一个来源、改 rootHash、换签名、换 receiptId，验证都会失败。

---

## 1. 威胁模型

### 1.1 能防什么

| 场景 | 结果 |
| --- | --- |
| 事后修改回执/证明里的 prompt、步骤、审批、来源、最终答案、token、grader 字段 | 该条链的 `hash` 重算对不上 → `ENTRY_HASH_MISMATCH` |
| 修改 `rootHash` | 与链尾重算结果不一致 → `ROOT_HASH_MISMATCH` |
| 修改 `signature` | Ed25519 验签失败 → `SIGNATURE_INVALID` |
| 删除/插入/重排链条目 | `SEQ_MISMATCH` / `PREV_HASH_MISMATCH` / `ENTRY_HASH_MISMATCH` |
| 改证明顶层的 `receiptId` / `taskId` / `traceId` 冒充别的任务 | 与链首 `request` 条目不一致 → `RECEIPT_ID_MISMATCH` / `TASK_ID_MISMATCH` / `TRACE_ID_MISMATCH` |
| 用**攻击者自己的密钥**重算整条链并自签名 | 离线 CLI 若**未固定公钥**会被自洽证明骗过；网关 `POST /proof/verify` 固定使用网关公钥 → `PUBLIC_KEY_MISMATCH`；CLI 用 `--public-key` / `--key-id` 固定后同样失败 |
| 跨用户读取/复用别人的回执证明 | `GET /api/mirror/receipts/:id/proof` 按 `tenant+user` 做 owner 校验，非本人一律 404（与回执接口一致） |
| 回执被删除后继续保留残留证明 | 证明随回执一起清理（删除、100 条上限淘汰、会话级联删除、账号删除） |
| 网关私钥被误返回给客户端 | 所有接口/证明只含 `publicKey` 与 `keyId`；私钥只存在于本机 `.data/proof-key.json`（0600），测试断言响应中无 `privateKey` |

### 1.2 不能防什么（重要限制）

- **运行前伪造**：网关（或拿到私钥/能改网关代码的人）可以在任务根本没执行时编造一份自洽回执并签名。签名只证明「这份回执由本网关签发」，不证明现实世界真的发生过。
- **网关私钥泄露**：私钥 `.data/proof-key.json` 泄露后，攻击者可以签发任意证明。本版本没有硬件密钥、HSM 或隔离签名服务。
- **模型幻觉/事实错误**：链只固定「网关记录了什么」，不判断最终答案、来源或 grader 结论在语义上是否正确。grader 本身也是模型判定，`injectionDetected` 等字段只是记录值。
- **未固定公钥时的离线校验**：CLI 默认使用证明内嵌的 `publicKey`，只保证「证明自洽」。审计方应通过可信渠道拿到网关公钥指纹（`keyId`，即 SPKI DER 的 SHA-256 前 16 位十六进制），用 `--public-key` / `--key-id` 固定，或直接调用网关 `POST /proof/verify`（服务端固定自己的公钥）。
- **时间戳/存在性证明**：`createdAt` 只是生成时刻的本地记录，不在签名覆盖范围内，也没有可信时间戳（TSA）。「某时刻之前就已存在」不被证明。
- **旧证明的可重放**：证明绑定 `receiptId` 与回执快照。修改回执并重新签发后，旧证明仍然自洽（它对应的是旧状态）；链里没有 `supersedes` 指针，也没有公开日志来证明「哪一版是最新/唯一版」。网关通过返回当前证明 + `rootHash` 对照处理当前版本。
- **实时/完整审批账本**：审批证据来自任务收尾时内存里的 sandbox/approval 记录，不是只追加（append-only）账本；重启或记录被淘汰后无法恢复。只记录了安全元数据（requestId、kind、status、scope、decisionScope、autoApproved、host、codeSha256、network、时间等），不包含完整参数/代码正文。
- **成本只到 token 计数**：`usage.tokens` 是输入/输出/缓存 token 数，不含货币价格、模型单价和汇率，也不含每次模型调用的独立证明。
- **密钥丢失/损坏**：`proof-key.json` 损坏会被备份为 `.corrupt-<ts>` 并生成新密钥；旧证明仍可离线验证（内嵌旧公钥），但网关固定新公钥的 `/proof/verify` 会拒绝旧证明。本版本不做多密钥/轮换过渡。
- **回执字段本身的内容安全**：审批字段只做白名单拷贝（不含 session token 与脚本代码正文）；回执仍包含 prompt、答案、来源 URL 等业务内容，按现有回执的访问控制与数据保留策略管理。

### 1.3 信任假设

1. `ReceiptStore` 写入的字段与网关运行环境可信；
2. 审计方信任网关公钥（或将 `keyId` 与网关发布的公钥指纹比对）；
3. 用户信任网关不会在签名前伪造记录；本方案防范的是**签名之后**的篡改与替换。

---

## 2. 哈希链格式

### 2.1 规范化 JSON

`canonicalJson(value)`（`mirror-gateway/proof/chain.js` 与 `scripts/verify-proof.mjs` 各自独立实现，规则一致）：

- 对象 key 按 UTF-16 code unit 字典序排序；
- 无空白；字符串按 `JSON.stringify` 转义；
- 对象中 `undefined` 字段省略，数组中的 `undefined` 写成 `null`；
- `NaN` / `Infinity` / 函数 / Symbol 抛错（证明数据中不应出现）；
- 只支持 JSON 值（null/boolean/有限数字/string/array/plain object）。

### 2.2 条目与哈希公式

每条链条目：

```json
{
  "seq": 1,
  "kind": "step",
  "prevHash": "0000000000000000000000000000000000000000000000000000000000000000",
  "hash": "<64 hex>",
  "meta": { "index": 0, "tool": "browser_navigate", "status": "ok", "detail": "https://example.com" }
}
```

- 创世 `prevHash = GENESIS_HASH = "0".repeat(64)`；
- `hash = sha256_hex(prevHash + canonicalJson({ seq, kind, meta }))`；
- `rootHash = 最后一条链的 hash`（因 `prevHash` 逐条链接，覆盖整条链）；
- `seq` 从 0 连续递增；
- 上限 `MAX_CHAIN_ENTRIES = 500`（回执本身的 steps/sources 已有更小的上限）。

注意：哈希计算时**不包含**条目自身的 `hash` 字段，`prevHash` 在公式外面又参与一次链接；验证器永远重新计算，不信任条目里写的 `hash`。

### 2.3 事件序列与 `meta`

顺序固定为：

```
request → step* → approval* → sources → answer → usage? → grader
```

| kind | 数量 | meta |
| --- | --- | --- |
| `request` | 1 | `receiptId, traceId, taskId, conversationId, prompt, createdAt`（回执创建时间） |
| `step` | 每步 1 条 | `index, tool, status, detail?` |
| `approval` | 每个审批/授权记录 1 条 | `index, requestId, approvalTraceId?, kind, status, scope, decisionScope, autoApproved?, autoApproveReason?, host?, codeSha256?, network?, reason?, createdAt?, decidedAt?` |
| `sources` | 1 | `sources: [{ url, title? }, ...]`（保持回执中的顺序） |
| `answer` | 1 | `status, finalText, partial, diagnosis, error?` |
| `usage` | 0 或 1 | `usage: { toolCalls?, errors?, tokens?: { inputTokens?, outputTokens?, cacheReadTokens?, uncachedInputTokens?, totalTokens? } }`（只有回执里确实有 usage 时才出现） |
| `grader` | 1（总是存在） | `graded, verdict, success, score, criteria[], injectionDetected, gradeTraceId?, failureReason?, updatedAt?` |

`grader` 条目始终存在：回执还没有完成验收时，明确写为 `{ "graded": false, "verdict": "ungraded", "success": null, "score": null, "criteria": [], "injectionDetected": false }`，**不会被默认当作通过**。自动验收或手动验收写入后，网关把 grader 摘要写回回执并重新签发证明，链尾的 `grader` 条目从 ungraded 变为 pass/fail。

### 2.4 回执新增字段

`mirror-gateway/receipt/store.js` 的 `ReceiptStore.add()` 现在额外接受并规范化（均做长度/数量上限与白名单）：

- `approvals[]`：任务级审批/授权决定（不含 token、代码正文）；
- `usage`：`toolCalls`、`errors`、`tokens`；
- `grader`：验收摘要（也兼容直接传入 grader store 记录或 verdict 对象）；
- `tokens`：等价于 `usage.tokens` 的简写。

这些字段只有存在时才写入 `receipts.json`。旧回执没有这些字段也能生成证明（链中跳过 `usage`/`approval`，`grader` 记为 ungraded）。

### 2.5 证明对象

```json
{
  "version": 1,
  "payloadVersion": 1,
  "receiptId": "f9c8033c5880",
  "traceId": "rcp_jokdu57mwdlxyexw",
  "taskId": "example-task",
  "algorithm": "ed25519",
  "publicKey": "<SPKI DER base64>",
  "publicKeyFormat": "spki-der-base64",
  "keyId": "<sha256(spki der) 前 16 位 hex>",
  "rootHash": "<64 hex>",
  "signature": "<Ed25519(rootHash 的 UTF-8 字节) base64>",
  "signatureEncoding": "base64",
  "chain": [ /* { seq, kind, prevHash, hash, meta } */ ],
  "createdAt": "2026-12-20T07:49:58.837Z"
}
```

- `signature` 只签 `rootHash` 的 UTF-8 字节；`rootHash` 通过链首 `request` 条目绑定 receiptId/taskId/traceId/prompt 等，通过链尾 `grader` 绑定验收结论。
- `createdAt` 是证明生成时间，不参与签名（见威胁模型）。
- 验签前还会检查 `version/payloadVersion/algorithm/publicKeyFormat`、`rootHash === 链尾 hash`、链首请求字段与证明顶层一致、`keyId` 与公钥指纹一致。

### 2.6 密钥与存储

| 路径 | 内容 | 权限 |
| --- | --- | --- |
| `<MIRROR_DATA_DIR>/proof-key.json` | `{ version, algorithm, publicKey, privateKey, keyId, createdAt }`，**私钥仅本机** | 0600（目录 0700） |
| `<MIRROR_DATA_DIR>/proofs/<receiptId>.json` | `{ version:1, ownerKey:"tenant\0user", updatedAt, proof }` | 0600（目录 0700） |
| `<MIRROR_DATA_DIR>/receipts.json` | 回执（含 `usage`/`approvals`/`grader` 摘要） | 0600 |

- 网关启动时调用 `ProofStore.getPublicKeyInfo()`：没有密钥则生成，有则加载。修复了 `tightenDataDirPermissions` 对 `proof-key.json` 与 `proofs/` 的权限收敛。
- 每个 `ReceiptStore.add()` 在写入回执后立即 `proofStore.issue()` 签发证明（`ReceiptStore` 由 `server.js` 注入 `ProofStore`；单元测试使用裸 `ReceiptStore` 时保持只写 `receipts.json`，不产生密钥文件，兼容旧测试）。
- `proof` 文件按 `receiptId` 存；ownerKey 只用于校验和清理，不出现在 API 响应中。
- 回执删除、超过每 owner 100 条上限被淘汰、会话级联删除、账号删除都会同步清理证明文件。
- 回执被删除或不存在时，`GET /proof` 返回 404，不会泄露此前的证明。
- `ProofStore.issue()` 在持久化前先自验（链 + 根 + 签名），自验失败不会写文件。
- 对 v84 之前写入的旧回执，`GET /receipts/:id/proof` 会懒生成并落盘；若 `graderStore` 已有该任务的验收，会先写回回执再签发。
- 重复读取不会改变 `rootHash`；证明的条文内容只依赖回执，永远可从 `receipts.json` 重算。

---

## 3. API

所有接口都在 `/api/mirror/*` 下，遵循现有的租户/用户与密码登录校验（`X-User-Id` / `X-Tenant-Id` / 登录 token 等与回执接口一致）。

### 3.1 `GET /api/mirror/receipts/:id/proof`

成功（200）：

```json
{
  "ok": true,
  "version": 1,
  "payloadVersion": 1,
  "receiptId": "...",
  "traceId": "...",
  "taskId": "...",
  "algorithm": "ed25519",
  "publicKey": "...",
  "publicKeyFormat": "spki-der-base64",
  "keyId": "...",
  "rootHash": "...",
  "signature": "...",
  "signatureEncoding": "base64",
  "chain": [ ... ],
  "createdAt": "..."
}
```

- 非本人 / 不存在：404 `{ "ok": false, "error": "NOT_FOUND", "message": "回执不存在" }`；
- 签名密钥不可用：500 `PROOF_UNAVAILABLE`；
- 证明文件缺失或与当前回执的期望 root 不一致：立即重签并返回。

```bash
curl -s http://127.0.0.1:8790/api/mirror/receipts/<receiptId>/proof \
  -H 'X-User-Id: alice' -H 'X-Tenant-Id: default' > proof.json
```

### 3.2 `POST /api/mirror/proof/verify`

请求体：`{ "proof": { ... } }`（也接受直接传 proof 对象；最大 1 MiB）。

成功响应（HTTP 200，无论证明是否有效）：

```json
{ "ok": true,  "valid": true,  "reason": "ok", "rootHash": "...", "receiptId": "...", "keyId": "..." }
{ "ok": false, "valid": false, "reason": "ENTRY_HASH_MISMATCH" }
```

- 服务端**固定使用网关自己的公钥**验签，因此攻击者用别的密钥自洽重签的证明会得到 `PUBLIC_KEY_MISMATCH`；
- 缺少 proof / 请求体不是 proof：400 `MISSING_PROOF`；密钥不可用：500；
- 失败 reason 取值包括：`PROOF_INVALID`、`UNSUPPORTED_ALGORITHM`、`UNSUPPORTED_VERSION`、`UNSUPPORTED_PAYLOAD_VERSION`、`RECEIPT_ID_MISSING`、`ROOT_HASH_INVALID`、`SIGNATURE_MISSING`、`CHAIN_EMPTY`、`CHAIN_TOO_LONG`、`ENTRY_INVALID`、`SEQ_MISMATCH`、`KIND_INVALID`、`PREV_HASH_MISMATCH`、`META_INVALID`、`ENTRY_HASH_INVALID`、`UNHASHABLE_META`、`ENTRY_HASH_MISMATCH`、`ROOT_HASH_MISMATCH`、`MISSING_REQUEST_ENTRY`、`RECEIPT_ID_MISMATCH`、`TASK_ID_MISMATCH`、`TRACE_ID_MISMATCH`、`PUBLIC_KEY_MISSING`、`PUBLIC_KEY_MISMATCH`、`PUBLIC_KEY_INVALID`、`PUBLIC_KEY_FORMAT_UNSUPPORTED`、`KEY_ID_MISMATCH`、`SIGNATURE_INVALID`。

```bash
curl -s -X POST http://127.0.0.1:8790/api/mirror/proof/verify \
  -H 'Content-Type: application/json' -H 'X-User-Id: alice' -H 'X-Tenant-Id: default' \
  -d "{\"proof\": $(cat proof.json)}"
```

### 3.3 `GET /api/mirror/proof/public-key`

返回可分发公钥材料（**绝不返回私钥**）：

```json
{ "ok": true, "algorithm": "ed25519", "publicKey": "<base64>", "publicKeyFormat": "spki-der-base64", "keyId": "<16 hex>", "note": "..." }
```

查看/固定密钥指纹：

```bash
curl -s http://127.0.0.1:8790/api/mirror/proof/public-key -H 'X-User-Id: alice' | jq '{keyId, publicKey}'
```

---

## 4. 独立校验 CLI（离线、零依赖）

`scripts/verify-proof.mjs` 只依赖 Node 内置模块（`node:fs`、`node:crypto`），**不 import 网关代码、不连接网关、不需要私钥**，可以单独复制给审计方运行。

```bash
node scripts/verify-proof.mjs <proof.json> [--public-key <base64> | --public-key-file <file>]
                             [--key-id <16hex>] [--json] [--quiet]
```

- 输入：原始证明对象、`{ "proof": {...} }`、网关 `GET /proof` 的响应（带 `ok:true`）、或磁盘包装 `{ version, ownerKey, proof }`；`-` 从 stdin 读取。
- 校验内容：规范化 JSON、每条链的 `seq/prevHash/hash`、`rootHash`、链首身份字段一致性、公钥 SPKI DER 可解析且为 ed25519、`keyId` 指纹、Ed25519 签名。
- 退出码：`0 = PASS`，`1 = FAIL`，`2 = 用法/读文件错误`。
- 固定公钥：`--public-key <base64>`（或从文件读），并可加 `--key-id`。未固定时只能证明「证明自洽」，见威胁模型。

示例：

```bash
$ node scripts/verify-proof.mjs .lead-chrome-test/v84-proof-example.json
PASS
receiptId: f9c8033c5880
rootHash:  d396a5a52e27af1ee13b3b11b0cb873899aa8804e80cf42d0b5332d02dfa09f2
keyId:     f731c5e83ed7b24f
chain:     all entries recomputed, rootHash matches, Ed25519 signature valid
```

篡改任意一个字节（例如把 `chain[1].meta.detail` 改掉）后：

```bash
$ node scripts/verify-proof.mjs tampered.json
FAIL
reason: ENTRY_HASH_MISMATCH (chain index 1)
```

`.lead-chrome-test/v84-proof-example.json` 是测试生成的完整示例（8 条链：request → step ×2 → approval → sources → answer → usage → grader），可用上述命令直接验证。证明 JSON 的顶层字段与 §2.5 一致；链条目示例：

```json
{
  "seq": 0,
  "kind": "request",
  "prevHash": "0000000000000000000000000000000000000000000000000000000000000000",
  "hash": "7b226b977924b7fcb8a8e1750d6246678487e91a009e32f2f8b13aba688d32b6",
  "meta": {
    "receiptId": "f9c8033c5880",
    "traceId": "rcp_jokdu57mwdlxyexw",
    "taskId": "example-task",
    "conversationId": "example-conversation",
    "prompt": "查询本周末的电影票，并核对官方购票来源",
    "createdAt": "2026-12-20T07:49:58.837Z"
  }
}
```

> 每次运行测试都会用新生成的测试密钥重新写一份同结构的示例；字段结构不变，签名/rootHash 会变化。

---

## 5. 产品内接入

- **任务收尾**：`saveTaskReceipt` 把本次任务的 `usage`（toolCalls/errors/tokens）、`approvals`（sandboxStore 中该 taskId 的审批/授权记录）和 `graderStore` 中已有验收摘要并入回执；`receiptStore.add` 随即签发证明。
- **自动验收**：`autoGradeTaskIfDone` 保存 grade 后调用 `receiptStore.attachGrader(ctx, taskId, stored)`，把 grader 摘要写回回执并重签证明；新证明的 `grader` 条目为 pass/fail。验收未完成时旧证明仍是合法的 ungraded 证明。
- **手动验收**：`POST /api/mirror/grader/run` 保存后同样调用 `attachGrader`。
- **回执卡**：`web/js/components/receipt-card.js` 在收到 `onProof` 处理器时渲染「可验证回执」区块和「验证回执」按钮；点击后读取证明并调用网关验证端点，显示「验证通过：哈希链完整、Ed25519 签名有效 · root …」或「验证失败：<reason>」。`createReceiptCard` 自动注入处理器（优先 `ctx.api.getProof` / `ctx.api.verifyProof`，否则用同源 `/api/mirror/receipts/:id/proof` 与 `/api/mirror/proof/verify` 和现有身份头）。未传 `onProof` 的纯渲染调用（旧测试）DOM 不变。
- **兼容性**：未注入 `ProofStore` 的裸 `ReceiptStore`（如旧单元测试）不生成证明/密钥；旧版 `receipts.json` 可由新网关直接读取并在首次取 proof 时懒签发。

---

## 6. 验证与证据

```bash
# 专项：12 组断言（链稳定、篡改、跨用户 404、CLI、UI 按钮、隔离临时端口网关 API）
node .lead-chrome-test/v84-proof-test.mjs

# 全量离线回归（22 个测试文件）
node tests/run-all.mjs
```

v84-proof 专项覆盖：

1. canonical JSON 确定性与 SHA-256 已知向量；
2. 回执创建自动生成证明：链顺序、链首/链尾、rootHash 稳定、0600 权限、无 token/私钥泄漏；
3. 密钥跨实例加载一致、不同 dataDir 生成不同密钥；
4. 篡改链条目/删除条目/rootHash/签名/receiptId/算法等全部验证失败并给出原因；
5. 攻击者密钥自洽签名通过离线内嵌公钥验证，但被网关固定公钥验证拒绝；
6. 完成验收后回执与证明更新（ungraded → pass，rootHash 改变，旧证明保留历史可验证性）；
7. owner 隔离与删除/100 条淘汰同步删除证明；
8. CLI PASS/FAIL/JSON/stdin/固定公钥；示例文件生成；
9. 回执卡「验证回执」按钮渲染与验证通过状态；无 `onProof` 时旧 DOM 不变；
10. 新/改文件 `node --check`；
11. 隔离临时端口网关：`GET /proof`、`POST /proof/verify`（有效/篡改/缺失）、跨用户 404、旧回执懒签发、`public-key` 无 `privateKey`、405/400 语义。

结果（本次实现时）：专项 **12 passed, 0 failed**；`node tests/run-all.mjs` **22/22**（见交付汇报）。全程使用临时端口与临时 `MIRROR_DATA_DIR`，未使用、未重启 8790。

---

## 7. 未做 / 后续方向

- **公开透明日志 / 只追加账本**：目前证明只在本地；不做 CT 风格的公开 log、Merkle 审计、反篡改历史版本、撤销/最新版本证明。
- **可信时间戳**：未接入 RFC 3161 TSA 或外部锚定；`createdAt` 不防回填。
- **密钥轮换与多密钥**：只有单密钥；没有旧公钥保留列表、keyId 轮换窗口、HSM/TPM/远程签名。
- **工具调用/结果的独立哈希**：链以回执的归一化 `step` 为单位（tool + status + detail 摘要），没有原始 tool_call 输入、完整结果、截图哈希或每步独立 evidence hash；完整 span/耗时也未纳入。
- **来源内容哈希/短摘录**：只固定回执里的 URL/标题，不证明页面当时内容；可后续接入 knowledge sourceId、内容 sha256、截图 hash。
- **审批参数级证明**：审批只记安全元数据，不含实际被执行的完整参数/金额/收件人快照；也未把审批等待/耗时入链。
- **模型/提示/工具版本**：证明不含模型 id、prompt 版本、工具版本、成本货币价格。
- **证明的公开分享页**：未在 share 功能中暴露只读验证页面或可下载证明；目前通过 API/CLI。
- **客户端独立验签**：前端「验证」按钮依赖网关 `/proof/verify`（服务端固定公钥）；浏览器 WebCrypto 离线验签未实现。
- **多租户密钥/多网关**：单网关单密钥；没有 per-tenant 密钥或跨网关联邦验证。
- **性能**：每次签发重新序列化、写独立证明文件（与 100 条回执上限一致）；未做批量/异步签名队列。

---

## 8. 相关文件

| 文件 | 作用 |
| --- | --- |
| `mirror-gateway/proof/chain.js` | canonical JSON、事件序列、哈希链构建/重算 |
| `mirror-gateway/proof/sign.js` | Ed25519 密钥加载/生成、签名、`verifyProof`（可选固定公钥） |
| `mirror-gateway/proof/store.js` | 证明签发、owner 隔离读写、删除/淘汰/账号清理、公钥查询 |
| `mirror-gateway/receipt/store.js` | 回执新增 usage/approvals/grader 规范化；注入 ProofStore 时自动签发/更新/清理证明 |
| `mirror-gateway/server.js` | 密钥启动、收尾证据并入、自动/手动验收重签、3 个证明路由、权限收敛、账号清理 |
| `scripts/verify-proof.mjs` | 零依赖离线校验 CLI |
| `web/js/components/receipt-card.js` | 回执卡「验证回执」按钮与验证状态 |
| `.lead-chrome-test/v84-proof-test.mjs` | v84 专项测试（含隔离临时端口网关 API） |
| `.lead-chrome-test/v84-proof-example.json` | 测试生成的示例证明（可用 CLI 直接验证） |
