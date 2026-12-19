# V65 修复后 E2E 验收报告（真实 :8790 页面 + 真实 DSH + 真实 Chromium）

> **结论：最终一轮 66/66 项检查通过。** E2E-1~5 与跨租户均在真实页面、真实模型（DeepSeek-V4.1-Flash）、真实浏览器上验证；未改产品代码、未重启 8790。
>
> 复现入口：[v65-verify-e2e.mjs](.lead-chrome-test/v65-verify-e2e.mjs) · 机器结果：[v65-verify-result.json](.lead-chrome-test/v65-verify-result.json) · 最终日志：[v65-verify-run3.log](.lead-chrome-test/v65-verify-run3.log)

---

## 0. 版本、环境、测试方法

| 项 | 值 |
|---|---|
| 页面 / 网关 | `http://127.0.0.1:8790`（运行中进程，启动于 **2026-12-19 13:51:34 +08**） |
| 被测代码 | **52acfec**（v65：上下文 overrides 生效 / sandbox.ready 凭证走 GET / retryOf 快照）。`server.js` 在 14:01:16 被后续提交 cfc159c 修改，但 8790 **未重启**，所以本次 E2E 覆盖的是启动时加载的 52acfec；`web/js/*` 在 52acfec→HEAD 未变化（见 §8 局限） |
| 运行时 | `local-chrome`，`browserAvailable:true`，maxSessions 3，真实 DSH（`dsh-standalone/.dsh-runtime`），模型 `deepseek-v4.1-flash` |
| 测试用户 | 每轮新用户：主用户 `verify-20261219061834-392`（最终轮）；隔离对照用户 `verify-victim-20261219061834-392`。旧用户/旧数据不参与 |
| 浏览器 | 无头 Chrome（1440×900，独立 `--user-data-dir`，每轮新 profile），纯 CDP 驱动；未触碰 Muse 的浏览器标签 |
| 会话 | 主会话 `main-8977eb08-1af0-46b1-900a-36920ffd6df9`；E2E-3 起切换到新会话 `conv-93f56f2f-d1bb-4d25-b512-988da41cff6f`（避免复用已有 live sandbox） |
| 清理 | 测试创建的浏览器会话已 `DELETE`；等待后 `health.activeSessions=0`；`verify-victim-*` 的隔离产物留在 `.agent-workspaces/`（gitignored） |

**环境说明（非产品问题）**：验证开始时 WSL `systemd-resolved` 无上游 DNS，真实 DSH 任务全部 `DSH_EXIT_1`/`DeepSeek Messages transport failed`，页面 Chrome 也无法解析 `example.com`。约 14:00 lead 修复 `/etc/resolv.conf` 后复测正常；最终 3 轮均在修复后运行。此环境故障不计入失败项。

---

## 1. 通过 / 失败表（最终轮 66/66）

| 场景 | 结果 | 关键证据 |
|---|---|---|
| **E2E-1 闲聊「嗨」** | ✅ PASS | `POST /api/mirror/tasks` 202 → task `c20029ee-9e84-421b-a058-7648b88abdd3`；轮次 footer `is-done`「已完成 · 用时 9 秒」；`finalText`=「嗨！有什么需要帮忙的吗？」；页面 agent 气泡一致；全程 `sandbox-card` 出现 0 次；页面/控制台 0 错误 |
| **E2E-2 浏览器任务** | ✅ PASS | task `d7cb1438-c4e2-409b-8df4-912adea773f3`；审批卡 `requestId=7945cf88-9abe-421e-8acd-667a1d60095a`（含「目标站点」「有效期 5 分钟」）；点「批准」→ 页面 `GET /api/mirror/sandbox/<id>` 200，返回 `sessionId=bae1eeae817834d593e8f711` + `token` + `wsPath`；控制通道 `sandbox.ready` 帧顶层无 `token/sessionId/wsPath` 且不包含 token 值；`#browser-slot .browser-card` 可见；35 秒后 `is-done`，答案含 "This domain is for use in documentation examples…" |
| **E2E-3 取消 / 幽灵卡 / 409** | ✅ PASS | task `fce6ff11-2a2b-4112-9423-a3ec5d366347`；卡 `fa2702e9-06b5-45b6-adf6-4ecea2eb10f9`；取消前 pending 含该 requestId；点 composer「停止任务」→ footer `is-cancelled`「已取消 · 用时 10 秒」；pending 变 `[]`；`GET /api/mirror/sandbox/<id>` = `status:"expired"`；再 `POST .../approve` = **409 `SANDBOX_ALREADY_DECIDED`**；监控到卡 appear→disappear，取消后 8 秒窗口内无再次 appear（无幽灵卡）；footer 仍带「重试」 |
| **E2E-4 上下文开关** | ✅ PASS | 打开「本次上下文」→「使用者记忆」由「已注入（含种子 marker）」点点关闭→ 面板发起 `POST /api/mirror/context/preview` body `{"conversationId":"conv-93f5…","overrides":{"memory":false}}`；响应该段 `{text:"",injected:false,reason:"disabled",count:0}`；UI 徽标「已关闭」；随后发送的 `POST /api/mirror/tasks` body 含 `contextOverrides.memory=false`（其余 9 段为 true）；用同 overrides 手动调 preview 仍 `reason:"disabled"` 且 payload 中无 `V65_VERIFY_MEMORY_LINE`；重新开启后 preview overrides 恢复 `{}` |
| **E2E-5 失败重试** | ✅ PASS | 点 E2E-3 已取消轮次的「重试」→ 新 `POST /api/mirror/tasks` 同 prompt 且 `retryOf=fce6ff11-2a2b-4112-9423-a3ec5d366347`；新 task `55c32aa0-1a4a-40cd-8a21-a6632aedaa89`；2.5 秒内**只有 1 次** POST；用户气泡该 prompt 1→1（复用不重复）；重试任务再次弹审批卡 `8d41344c-3973-4e07-9064-ea480ecdf2c3`，取消后 footer「已取消 · 用时 6 秒 · **第 2 次尝试**」；仍带重试按钮 |
| **跨租户：artifacts** | ✅ PASS | 受害者（victim）`GET /api/mirror/artifacts` 能看到 `v65-victim-note.md`，`download` 200 且含 marker（正对照）；攻击者（主用户）带 `X-Conversation-Id:<victim>` 列表 `[]`、`?conversationId=<victim>` 列表 `[]`、download `404 NOT_FOUND` 不泄漏内容、`?conversationId` 覆盖仍 404、`../../` 路径遍历 404 |
| **跨租户：control 通道** | ✅ PASS | 用攻击者身份 + 受害者 conversation 申请的 token/WS 与受害者自己的 WS 同时连 `/ws/mirror/control/<victimConv>`；受害者 WS 收到 `sandbox.request`；攻击者 WS 非 hello 事件数 = **0**；随后拒绝并清理该申请 |
| **JS / 网络健康** | ✅ PASS | 全程 `Runtime.exceptionThrown=0`、console error=0、Log error=0、loadingFailed=0；仅剩 receipt/grader 可选查询的 404（见 §4，UI 自带 fallback，非失败） |

---

## 2. 三轮运行记录（透明说明测试自身的迭代）

| 轮次 | tag | 结果 | 说明 |
|---|---|---|---|
| Run 1 | `20261219060656-933` | 53/63 | **测试脚本问题**：E2E-1/2 在 footer 出现的同一瞬间读 `/api/mirror/tasks` 读到 running（任务实际完成）；E2E-5 放在 E2E-4 之后导致上一条已取消轮次的 footer 已被新消息替换（footer 只渲染最后一轮）；把 receipt/grader 的可选 404 误判为错误。该轮 **E2E-3 取消/409/幽灵卡全部通过**。 |
| Run 2 | `20261219061305-347` | 56/57 | E2E-3 第一次浏览器任务在到达浏览器工具前以 `DSH_EXIT_1` 结束（2 分 8 秒，receipt steps 为空、无审批卡），属模型/DSH 偶发（见 §5-3）；E2E-5 对该轮次点「重试」后成功弹出审批卡并取消。其余场景通过。 |
| **Run 3（最终）** | `20261219061834-392` | **66/66** | E2E-3 第 1 次尝试即弹卡；全部通过。脚本已加入：审批卡出现前若 DSH 失败则重发场景（最多 3 次，只重发、不改产品）、API 终态轮询、footer 读取修正、可选 404 白名单。 |

> 三轮的原始输出均已保留：[run1](.lead-chrome-test/v65-verify-run1.log) / [run2](.lead-chrome-test/v65-verify-run2.log) / [run3](.lead-chrome-test/v65-verify-run3.log)。

---

## 3. 最终轮场景细节与请求/响应证据

### E2E-1 闲聊
- `POST /api/mirror/tasks`（页面发出，CDP 捕获）→ 202；`sandboxMode:"auto"`，prompt「嗨」。
- 轮次 footer：`{kind:"done", text:"已完成 · 用时 9 秒"}`。
- 任务 API（WS 终态之后轮询到）：`status:"done"`，`finalText:"嗨！有什么需要帮忙的吗？"`，`apiLagMs≈1772ms`（见 §5-2）。
- 页面 `.msg--agent .msg__bubble`：同上。
- 监控：`sandboxSeen=[]`；无任何 `sandbox-card`。
- 截图：[v65-verify-e2e1-chat.png](.lead-chrome-test/v65-verify-e2e1-chat.png)。

### E2E-2 浏览器任务
- prompt「用浏览器打开 https://example.com 并读出页面上的一句话」→ task `d7cb1438-…`。
- 审批卡（`.sandbox-card[data-request-id="7945cf88-…"]`）：
  - meta：`["任务 d7cb1438","目标站点：未绑定站点（*）","有效期 5 分钟 · 有效至 14:23","批准后才启动真实 Chromium"]`；
  - 有「批准 / 本任务/本次/站点/始终 作用域 / 拒绝」按钮（v64 UI）。
- 页面点「批准」后（CDP 网络证据）：
  ```
  GET /api/mirror/sandbox/7945cf88-9abe-421e-8acd-667a1d60095a   200
  → { sessionId:"bae1eeae817834d593e8f711", token:<present>, wsPath:"/ws/mirror/bae1eeae817834d593e8f711", status:"approved", ... }
  ```
- 控制通道（旁观 WS + 页面 WS 双证据）：`sandbox.ready` 帧 key 列表为
  `type,status,requestId,taskId,reason,host,autoApproved,autoApproveReason,scope,decisionScope,createdAt,updatedAt,decidedAt,expiresAt,ttlMs,cancelReason,runtime,viewport,quality,taskResult`
  —— **没有 `token`/`sessionId`/`wsPath`/`tokenExpiresAt`，且序列化文本不含实际 token 值**。凭证只从上面的 owner-scoped GET 进入前端。
- 浏览器卡：`#browser-slot .browser-card` 可见（sub 从「正在浏览：准备中…」到 example.com）。
- 任务终态：`done`，footer「已完成 · 用时 35 秒」；`finalText`：
  > 页面上的一句话（英文原文）："This domain is for use in documentation examples without needing permission." 来源：https://example.com/
- 截图：[e2e2-card](.lead-chrome-test/v65-verify-e2e2-card.png)（此图卡片在首屏下方；卡片外观见补充图）、[e2e2-done](.lead-chrome-test/v65-verify-e2e2-done.png)。
- 补充（不走模型、直接对页面做真实 acquire/approve 的 UI 验证）：[v65-verify-card.png](.lead-chrome-test/v65-verify-card.png) 显示真实审批卡（目标站点 example.com、有效期、作用域、「批准/拒绝」）；[v65-verify-card-browser.png](.lead-chrome-test/v65-verify-card-browser.png) 显示批准后浏览器卡与真实页面缩略图。脚本：[v65-verify-card-shot.mjs](.lead-chrome-test/v65-verify-card-shot.mjs)。

### E2E-3 取消与幽灵卡
- 为避免 `acquire` 复用同一 owner+conversation 的 live sandbox，先通过 UI「新增 → 新建会话」切到 `conv-93f56f2f-…`（切换本身检查通过）。
- prompt「用浏览器打开 https://www.iana.org 并读出页面上的一句话」→ task `fce6ff11-…`；第 1 次尝试即弹卡 `fa2702e9-…`。
- 取消前 `GET /api/mirror/sandbox/pending?conversationId=conv-93f5…` → `items` 含该 requestId。
- 点 composer 停止按钮（aria-label「停止任务」）后：
  - footer `is-cancelled`「已取消 · 用时 10 秒」；
  - `.sandbox-card` 数量 → 0；MutationObserver 记录 `appear → disappear`；
  - `GET /api/mirror/sandbox/pending` → `items:[]`；
  - `GET /api/mirror/sandbox/fa2702e9-…` → 200，`status:"expired"`；
  - `POST /api/mirror/sandbox/fa2702e9-…/approve` → **409** `{"ok":false,"error":"SANDBOX_ALREADY_DECIDED",…}`；
  - 再等 8 秒（> 5 秒轮询间隔）：无卡重新出现、无 pending、无 `sandbox.request` 重播（控制 WS 只在取消时发出 `sandbox.denied`）；
  - footer 出现「重试」按钮（供 E2E-5）。
- 截图：[v65-verify-e2e3-cancelled.png](.lead-chrome-test/v65-verify-e2e3-cancelled.png)（含取消后的错误提示，见 §5-1）。

### E2E-4 上下文开关
- 种子：`PUT /api/mirror/memory` 写入 `memories:[{text:"V65_VERIFY_MEMORY_LINE 用户偏好深色主题，回答简洁"}]` 与 instruction marker。
- 通过真实 UI：composer「+」→「本次上下文」→ 面板打开；「使用者记忆」行操作前 `badge=已注入`、`aria-label=关闭「使用者记忆」的注入`、行内含 marker。
- 关闭后：
  - 面板发出的 `POST /api/mirror/context/preview`：
    ```json
    {"conversationId":"conv-93f56f2f-d1bb-4d25-b512-988da41cff6f","overrides":{"memory":false}}
    ```
  - 响应 sections.memory：`{"key":"memory","text":"","injected":false,"reason":"disabled","count":0}`。
  - UI 行：`badge=已关闭`、`aria-label=开启「使用者记忆」的注入`。
- 关闭面板后发送「嗨」：`POST /api/mirror/tasks` body 的 `contextOverrides`：
  ```json
  {"compaction":true,"identity":true,"memory":false,"instructions":true,"skills":true,"knowledge":true,"goals":true,"notes":true,"preferences":true,"attachments":true}
  ```
- 用该 overrides 手动 `POST /api/mirror/context/preview` → 200，memory `{text:"",reason:"disabled",injected:false}`；整个 payload 不含 `V65_VERIFY_MEMORY_LINE`。
- 重新开启 memory：面板 preview 请求的 `overrides` 恢复 `{}`。
- 补充截图（无模型）：[lens-on](.lead-chrome-test/v65-verify-e2e4-lens-on.png)（已注入）、[lens-off](.lead-chrome-test/v65-verify-e2e4-lens-off.png)（已关闭，摘要「将注入 2 段 · 已关闭 1 段」）。脚本：[v65-verify-lens-shot.mjs](.lead-chrome-test/v65-verify-lens-shot.mjs)。

### E2E-5 重试
- E2E-3 取消后立即（同一会话、同一最后轮次）点 `.turn-footer[data-task-id="fce6ff11…"] .turn-footer__retry`：
  - 新 `POST /api/mirror/tasks`：prompt 与上一轮相同，`retryOf:"fce6ff11-2a2b-4112-9423-a3ec5d366347"`；
  - 新 task `55c32aa0-…` ≠ 旧 task；
  - 2.5 秒内该 prompt 的 retry POST 计数 = **1**；
  - 页面 `.msg--user .msg__bubble` 中该 prompt 计数 before=1、after=1（复用原气泡，无重复提问）。
- 重试任务真实运行到浏览器审批门，弹出新卡 `8d41344c-…`；再次点停止取消 → footer「已取消 · 用时 6 秒 · **第 2 次尝试**」，仍带「重试」。
- 截图：[v65-verify-e2e5-retry.png](.lead-chrome-test/v65-verify-e2e5-retry.png)（可见第 1 次尝试中断、第 2 次尝试已取消、第 2 次尝试标记）。

### 跨租户
- 受害者文件：`.agent-workspaces/default/verify-victim-20261219061834-392/conv-victim-20261219061834-392/v65-victim-note.md`（内容 `V65_VERIFY_VICTIM_ARTIFACT_MARKER`）。
- 结果：
  - victim list 200 含 `v65-victim-note.md`；victim download 200 含 marker（正对照）；
  - attacker `X-Conversation-Id:<victim>` list 200 `items:[]`；attacker `?conversationId=<victim>` list `[]`；
  - attacker download（带 victim conversation header）→ 404 `{"ok":false,"error":"NOT_FOUND","message":"交付物不存在"}`，无内容泄漏；
  - attacker download `?path=…&conversationId=<victim>` → 404；`path=../../../../…` → 404。
- control：
  - victim token → `/ws/mirror/control/conv-victim-…`，hello userId=verify-victim-…；
  - attacker token（同一路径、userId=主用户）hello 正常；
  - victim 收到 `sandbox.request`；attacker 非 hello 消息 = 0；随后 victim `deny` 清理。

---

## 4. 控制台 / 网络错误

- 页面异常、console error、Log error、loadingFailed 全程均为 **0**（最终轮）。
- CDP 记录的 404 全部是前端可选的查询，脚本按白名单排除并在结果 JSON 保留原始列表：
  - `GET /api/mirror/receipts/<taskId>`：v52 设计上先按 receipt id 查、404 后回退 `listReceipts` 找 taskId；聊天任务也最终有 receipt（0 steps）。
  - `GET /api/mirror/grader/tasks/<taskId>`：自动验收在任务终态后异步生成，短暂 404，随后 200。
- 这些 404 不是错误判据，UI 有 fallback（见 [v65-verify-result.json](.lead-chrome-test/v65-verify-result.json) `evidence.errors`）；但出现了「终态事件早于落盘」的时序现象，见 §5-2。

---

## 5. 发现的新问题 / 观察（不属于本轮 v63–v65 回归）

1. **【P3 UX】取消后仍冒出红色「任务失败：DSH_ERROR … flush on a closed handle」+ toast**
   - 触发：E2E-3 与 E2E-5 点停止取消正在等审批的浏览器任务。
   - 现象：轮次 footer 正确显示「已取消」，但下一行出现红色
     `任务失败：DSH_ERROR · session "session-8a1bf13c-e4da-432a-8aad-6e144b8344f3": flush on a closed handle`，右下角还弹「实时错误：…」toast。DSH 被终止时写入管道的错误事件被网关继续广播，前端未在「任务已取消」后忽略迟到的 error 事件。
   - 证据：[v65-verify-e2e3-cancelled.png](.lead-chrome-test/v65-verify-e2e3-cancelled.png)、[v65-verify-e2e5-retry.png](.lead-chrome-test/v65-verify-e2e5-retry.png)。
   - 建议：agent-runner/网关在取消/终止后丢弃该 task 的迟到 error 事件，或前端在 terminal=cancelled 后不再追加任务失败系统消息。

2. **【P4 时序】终态 WS 事件先于任务记录/回执落盘，REST 快照短时滞后**
   - 证据：Run 3 页面 footer 已经 `done`，`GET /api/mirror/tasks` 仍短暂 `running`：E2E-1 轮询到终态耗时 **1772ms**，E2E-2 **510ms**；同窗口内 receipt/grader 查询 404。截图 [e2e2-done](.lead-chrome-test/v65-verify-e2e2-done.png) 里回执区仍显示「暂无任务回执」，随后列表已有该回执（6 steps）。
   - 说明：UI 以 WS 为准所以用户通常无感；但外部观察者/重试逻辑若立即读 REST 会拿到旧状态。若 14:01 的 v66「unified finalizeTask」提交已调整该顺序，需在重启后再验（本次未加载，见 §8）。

3. **【P3 可靠性】真实浏览器任务偶发 `DSH_EXIT_1`（到达浏览器工具前失败），且 footer 与任务状态不一致**
   - Run 2（tag `20261219061305-347`）E2E-3 首次任务 `db293881-81ce-460b-9eae-0dfcae9413db`：2 分 8 秒后失败，receipt steps 为空、无任何工具调用、无审批卡；当时 footer 显示「已完成 · 用时 2 分 8 秒 · 本轮未生成回答」（`is-done`，带重试），而 `GET /api/mirror/tasks` 为 `status:"failed", error:"DSH_EXIT_1"`。点重试后同一 prompt 成功到达审批卡并被取消；Run 3 第 1 次即成功。
   - **已排除「E2E-2 沙盒复用」这个解释**：Run 2 的 E2E-3 在点击「新建会话」后的新会话 `conv-03e7701a-712f-442d-b889-7916f974b983` 中运行，E2E-2 的 live sandbox 属于会话 `main-7ebe6133-d9db-4a1f-9be0-ff6a1e1c3da8`；`sandboxLiveSessionFor` 的 owner key 为 `tenant+user+conversation`，两者不可能命中。且该任务 `receipt.steps=[]`、没有任何浏览器工具调用（网关日志在 06:14–06:16 也没有 `local-chrome session created`），即它**在到达 `sandbox.acquire` 之前**就 `DSH_EXIT_1` 了，不是「复用了沙盒所以没弹卡」。
   - **「本轮未生成回答」是真的没有答案**：Run 2 该任务 `finalText=""`、`status:"failed"`、`error:"DSH_EXIT_1"`，receipt `steps:[]`、`finalText:""`；不是答案只在 `task.finalText` 里被 UI 漏读。问题是 UI 把这次 DSH 进程失败显示成了「已完成 · 本轮未生成回答」（`is-done`），应显示「执行失败」；重试按钮仍出现（`noAnswer` 可重试）。
   - 频率：最终 3 轮 + 探针中约 6 次真实浏览器任务里 1 次；非 v63–v65 引入，但说明「DSH 进程退出非 0」与「无回答的 completed」在前端 footer 上未区分。
   - 证据：[v65-verify-run2.log](.lead-chrome-test/v65-verify-run2.log) 第 28–29、65 行；task `db293881-…` 的 API 终态为 `failed / DSH_EXIT_1`；网关日志 06:13:27（E2E-2 的 session `8a7085c1…` 创建）之后到 06:17 再无 session created。

4. **【P4 观察】可选的 receipt/grader 404 产生 CDP 日志噪声**
   - 属于既有 API 设计（按 receipt id 查 + list fallback、自动 grade 异步），不影响功能；若希望「零 console/network error」的验收基线，可考虑 200 空结果或只在有 receipt 时探测。

5. **【P4 观察】重试任务仍走完整审批门**
   - 重试一个浏览器任务会在新任务里再次弹审批卡（符合「每个新任务单独授权」的安全语义）；本次 E2E-5 已按此验证并取消。无需修改，仅记录预期行为。

---

## 6. 复现步骤

前置：8790 已按目标提交启动（当前是 52acfec 的运行中版本）；`getent hosts llm.mioai.cloud example.com` 可解析；`web/js` 可访问；不要重启 8790。

```bash
cd /home/aoi/bishe/dockerdemo

# 主验收（真实模型 + 真实浏览器；约 3–4 分钟；每轮新用户）
node .lead-chrome-test/v65-verify-e2e.mjs

# 补充截图（不走模型，约 15–30 秒；只对真实页面做 acquire/approve 与 context lens）
node .lead-chrome-test/v65-verify-card-shot.mjs
node .lead-chrome-test/v65-verify-lens-shot.mjs
```

- 主脚本会自动：新用户 `verify-<ts>` + 新 Chrome profile → 页面 `:8790/?user=…&tenant=default` → 读取页面真实 `conversationId`；创建任务后通过 CDP 捕获 `/api/mirror/{tasks,context/preview,sandbox/…}` 请求响应 + 页面/控制台/WS 帧 + MutationObserver 监控审批卡/浏览器卡/footer；截图与结果 JSON 写到 `.lead-chrome-test/`。
- E2E-3 为拿到全新审批卡会点「新增 → 新建会话」切到新会话；E2E-4 种子写入新用户自己的 memory；跨租户使用独立 victim 用户 + 手工写入的隔离职物。
- 若 E2E-3 在弹卡前遇到 DSH 进程失败（`DSH_EXIT_1`），脚本会自动重发该场景（最多 3 次）并在 `evidence.tasks.e2e3Flakes` 记录；这只作为模型/DSH 偶发，不掩盖「卡片回归」。
- 搜索结果：[结果 JSON](.lead-chrome-test/v65-verify-result.json)；日志：[run3](.lead-chrome-test/v65-verify-run3.log)。

---

## 7. 产物清单

| 文件 | 说明 |
|---|---|
| [.lead-chrome-test/v65-verify-e2e.mjs](.lead-chrome-test/v65-verify-e2e.mjs) | 主 E2E 脚本（CDP + 真实模型/浏览器） |
| [.lead-chrome-test/v65-verify-card-shot.mjs](.lead-chrome-test/v65-verify-card-shot.mjs) | 补充：真实审批卡/浏览器卡截图（acquire UI 流程） |
| [.lead-chrome-test/v65-verify-lens-shot.mjs](.lead-chrome-test/v65-verify-lens-shot.mjs) | 补充：本次上下文中/关闭截图 |
| [.lead-chrome-test/v65-verify-result.json](.lead-chrome-test/v65-verify-result.json) | 最终轮 66 项检查 + 原始证据/错误/WS 帧摘要 |
| [.lead-chrome-test/v65-verify-run1.log](.lead-chrome-test/v65-verify-run1.log) | 第 1 轮 53/63（脚本时序问题） |
| [.lead-chrome-test/v65-verify-run2.log](.lead-chrome-test/v65-verify-run2.log) | 第 2 轮 56/57（DSH_EXIT_1 偶发） |
| [.lead-chrome-test/v65-verify-run3.log](.lead-chrome-test/v65-verify-run3.log) | 最终轮 66/66 |
| [.lead-chrome-test/v65-verify-boot.png](.lead-chrome-test/v65-verify-boot.png) | 新用户空页面 boot |
| [.lead-chrome-test/v65-verify-e2e1-chat.png](.lead-chrome-test/v65-verify-e2e1-chat.png) | E2E-1 正常回复 |
| [.lead-chrome-test/v65-verify-e2e2-card.png](.lead-chrome-test/v65-verify-e2e2-card.png) | E2E-2 审批卡时刻（卡片在首屏下方） |
| [.lead-chrome-test/v65-verify-e2e2-done.png](.lead-chrome-test/v65-verify-e2e2-done.png) | E2E-2 答案 + 浏览器卡 |
| [.lead-chrome-test/v65-verify-e2e3-cancelled.png](.lead-chrome-test/v65-verify-e2e3-cancelled.png) | E2E-3 取消后（重试按钮 + 迟到错误） |
| [.lead-chrome-test/v65-verify-e2e5-retry.png](.lead-chrome-test/v65-verify-e2e5-retry.png) | E2E-5 第 2 次尝试 |
| [.lead-chrome-test/v65-verify-e2e4-lens-on.png](.lead-chrome-test/v65-verify-e2e4-lens-on.png) | E2E-4 记忆已注入 |
| [.lead-chrome-test/v65-verify-e2e4-lens-off.png](.lead-chrome-test/v65-verify-e2e4-lens-off.png) | E2E-4 记忆已关闭 |
| [.lead-chrome-test/v65-verify-card.png](.lead-chrome-test/v65-verify-card.png) | 补充：真实审批卡（目标站点 example.com / 有效期） |
| [.lead-chrome-test/v65-verify-card-browser.png](.lead-chrome-test/v65-verify-card-browser.png) | 补充：批准后浏览器卡可见 |

---

## 8. 局限与未覆盖

- **被测版本**：E2E 针对 13:51:34 启动的进程（加载 52acfec/v65）。`server.js` 在 14:01:16 被 cfc159c 修改（未重启），因此 cfc159c 对 `server.js` 的改动（unified finalizeTask、task-control 409、share/connectors、conversation cascade 等）**未在本次真实页面 E2E 中加载验证**；`web/js` 在 52acfec→HEAD 无变化。若要对 HEAD 做验收，需要按流程重启 8790 后再跑同一脚本（本任务按要求未重启）。
- 真实模型存在随机性：Run 2 的一次 `DSH_EXIT_1`（§5-3）；最终轮通过，但不能保证每次运行零 flake。
- 浏览器任务只覆盖 example.com 首次加载与一次 iana.org 审批（未批准）；未覆盖复杂站点、登录态、多标签页等。
- 跨租户仅覆盖 `artifacts`（list/download/traversal/query override）与 control WS 事件隔离；未重复验证 v64 的 acquire/approve 跨租户全矩阵（由 [v64-approval-test.mjs](.lead-chrome-test/v64-approval-test.mjs) 的隔离网关用例覆盖）。
- 测试开始时 WSL DNS 故障属环境问题，已修复；当时失败的 `DSH_EXIT_1/TRANSPORT` 不计入产品回归。
