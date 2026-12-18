# V46 验收报告（v46-verify）

- 验收时间：2026-12-18 21:57 – 22:19（Asia/Shanghai）
- 验收对象：运行中的网关 `http://127.0.0.1:8790`（**本子代理没有重启网关**）
- 用户：`alice`（tenant `default`）
- 浏览器：专用 headless Chrome（独立临时 profile + 调试端口 19398/19399），**未触碰 Muse 浏览器标签**
- 代码：未改任何产品代码；只新增 `.lead-chrome-test/v46-*` 测试脚本/证据与本报告
- **环境限制（重要）**：验收期间模型网络故障 —— `llm.mioai.cloud` DNS 解析超时（`getent hosts` 挂住，curl 超时），真实模型任务会在 DSH 子进程里长时间挂起，无法得到 `finalText`。因此：
  - 依赖模型输出的项（live 的 `finalText`、真实 `planMode:'draft'` 生成计划）无法在 8790 上完整跑完；用**隔离网关 + fake DSH** 的 `v44-back-http-test.mjs`（独立端口 8795、临时 data 目录、不碰 8790）补证全链路。
  - 前端 pause 按钮用**真实运行中的任务**验证，但 run-group 的步骤来自 localStorage 种子（模型无事件产出）；artifact strip 的交付物是真实文件，消息气泡来自种子历史。详见各项“验证方式”。
  - 22:10:48 网关被 lead 重启（pid 55604 → 67869），此前 22:01 的 live 任务被中断；之后的本报告结果均基于 pid 67869。

## 总览

| # | 验收项 | 结论 | 证据 |
|---|--------|------|------|
| 1 | 暂停/继续（API + 前端） | **通过**（live 的 finalText 因模型网络无法完成，由隔离 E2E 补证） | 见 1 |
| 2 | `inbox.item` 实时刷新 | **通过** | 见 2 |
| 3 | `agent.phase` running/cancelling | **部分通过**（前端白名单/标签正确，running 实测通过；**cancelling 在 auto 模式控制通道收不到**，后端问题） | 见 3 |
| 4 | artifact strip | **通过** | 见 4 |
| 5 | plan approve 二次 409 | **通过** | 见 5 |
| 6 | 图片渲染 + CSP | **通过** | 见 6 |
| 7 | 权限中心添加站点 | **通过** | 见 7 |

**结论：6 项通过，1 项部分通过（第 3 项，问题在后端 cancelling 广播；前端本身符合要求）。**

---

## 1. 暂停/继续

### 1a API 层
- **live 8790（pid 55604，22:01 运行 v44 后端）**：
  - `POST /api/mirror/tasks` `{prompt:"请只回复 OK", conversationId:"conv-v46"}` → `202`，`taskId=dd9be74f-344c-42ec-a33a-252bf374ff23`。
  - 立刻 `POST /api/mirror/task-control/:id/pause` → `200 {"ok":true,"item":{"status":"paused","pausedAt":"..."}}`。
  - 暂停 1.8s 后：`GET /tasks` 仍为 `running`；`GET /task-control` 为 `paused`。
  - `POST .../resume` → `200 {"ok":true,"item":{"status":"running"}}`。
  - 等 `finalText`：模型网络超时，任务一直挂在 DSH 子进程里；22:10 网关被 lead 重启/终止，任务最终在 inbox 留下 `task_failed / ABORTED`（该 inbox 项已清理）。**live 的 finalText 未取得，原因与 pause 无关。**
  - 说明：我第一次的 `v46-api-test.mjs` 里子进程过滤把 `mcp-browser.patch.yml` 误当成 MCP 子进程排除，且查询过早，导致 “no stopped child” 的误报；脚本已修正（排除 `/mcp-browser/server.js` 并把轮询延长到 12s），该旧日志不具结论性。
- **隔离 E2E 补证（刚重跑）**：`node .lead-chrome-test/v44-back-http-test.mjs` → **26/26 passed**（临时 8795 网关 + fake DSH，不触碰 8790）。覆盖：
  - pause 200 → fake DSH 子进程 `state=T (stopped)` → 暂停期间任务保持 running、不处理事件 → resume 200 → 任务 done → `task-control` done → `finalText="FINAL_OK"`。
  - cancel 时已 SIGSTOP 的子进程被唤醒并杀掉、无孤儿。
  - 日志：`.lead-chrome-test/v46-v44back-http-rerun.log`、`.lead-chrome-test/v44-back-http-test.mjs`
- **lead 手工验证**：真实任务创建后等子进程 spawn（约 1–2s）再 pause，`ps` 显示 dsh 子进程 `Rl → Tl`，resume 后 `Sl` —— 与我的前端实测一致。

### 1b 前端（真实 headless Chrome，1440×1000）
- 打开 `http://127.0.0.1:8790/?user=alice`，会话 `conv-v46-ui`（引导种子状态：一条 agent 气泡 + 针对**真实 taskId** 的 active step；任务 `5ec085bd-6814-45d2-a7e7-f7b2a11a3a6e` 用 API 真实创建，DSH 子进程真实存在，因模型网络挂起而保持运行）。
- 结果（`.lead-chrome-test/v46-frontend-result.json`）：
  - run-group 的暂停按钮已挂载：`title="暂停该任务"`、`aria-label="暂停"`、`data-focus-key="run-pause:5ec085bd-..."`（taskId 正确）。
  - 点击暂停 → 按钮变为 `title="继续执行该任务"`、`aria-label="继续"`、class 含 `is-paused`；`GET /task-control` → `paused`；真实 DSH 子进程 `pid=69641, ppid=67869(网关), state=T`；1.5s 后仍为 `T`，`GET /tasks` 仍为 `running`。
  - 再点一次 → 按钮回到 `title="暂停该任务"`、无 `is-paused`；`GET /task-control` → `running`。
  - 截图：`.lead-chrome-test/v46-frontend-paused.png`（可见运行中的 run-group、已暂停的播放图标、交付物卡片）。
- **能验证到哪一步**：按钮状态切换、暂停/恢复 API、真实子进程 SIGSTOP/SIGCONT 都已实测；**未能验证** run-group 由真实模型步骤自然产生（模型无输出）以及 resume 后模型继续产出——这两点由 fake DSH 的隔离 E2E 覆盖。
- 备注：脚本中 “取消后 children=2” 的 FAIL 是误报 —— 当时系统里有 lead 手工测试遗留的孤立进程 `67126/67129`（`timeout 90 ... dsh --profile headless ...`，ppid=1，早于本测试）；属于本任务的子进程 69641 已消失，`task-control` 为 `cancelled`。同样 “childBeforePause” 抓到的是那个孤立进程，真正被停的是 69641。

---

## 2. inbox.item 实时

- 代码（`.lead-chrome-test/v46-frontend-result.json` → `staticChecks.inboxRealtime`）：
  - `app.js` `case 'inbox.item'` 调用 `inboxPage.refresh()`；
  - `inbox-page.js` 存在 `async function refresh() { await load(true); }`；
  - `inboxPage = createInboxPage(ctx)` 已接入。
- 实测：
  - 浏览器切到“收件箱”，页面有 12 条（`inboxBefore.count=12`）。
  - 通过 `/internal/bridge/events` 发送 `approval.required`（带 `tenantId=default, userId=alice, conversationId=conv-v46-ui`）→ `202 {"accepted":0,"delivered":0,"skipped":1}`（无浏览器 session，跳过广播属预期，但 inbox 写入与 `inbox.item` 广播照常发生）。
  - 控制 WS 收到 `inbox.item` 帧：**距 POST 7ms**；DOM 在不刷新页面的情况下 12 → 13 条，215ms 内出现新条目「需要审批 / v46 inbox realtime test summary / 会话 conv-v46…」；后端 `GET /inbox` 同时出现 `id=625f6832c462, type=approval`（已删除）。
  - 说明：没有模型任务完成事件干扰这条路径；这是纯粹的 `inbox.item` → 页面刷新。
  - 备注：`v46-frontend-test.mjs` 在该断言处误用了未定义变量（`inboxBefore` 应为 `inboxView`），导致该轮脚本在此处抛错提前结束；inbox 的 WS 帧、DOM、API 证据都在抛错前已完整写入 JSON。权限中心部分由 `v46-perms-ui-test.mjs` 单独重跑通过；其余断言（artifact、pause、running、markdown）也都在抛错前完成。
- 结论：**通过**。

---

## 3. agent.phase running / cancelling

- 代码（静态检查 `staticChecks.phaseWhitelist`）：
  - `app.js` 白名单：`['idle','planning','running','browsing','awaiting_approval','human_control','cancelling','done','error']` —— `running`、`cancelling` 都在。
  - label 映射：`running: '执行中'`、`cancelling: '正在取消'`，正确。
- 实测 running（CDP 捕获控制 WS 文本帧）：
  - 新任务 `2dace6cf-7a72-45f5-b484-72fd937522a9` 创建后收到 `agent.phase {phase:'running', taskId:...}`；页面状态胶囊显示「执行中」。**通过**。
- 实测 cancelling：
  - 调 `POST /api/mirror/agent/cancel` 后，控制 WS 只收到 `agent.phase {phase:'error'}`（以及更早的 `inbox.item`），**没有 `phase:'cancelling'` 帧**。
  - 原因（读码）：`server.js handleAgentCancel` 里用 `wsGateway.broadcast(record.browserSessionId, {type:'agent.phase', phase:'cancelling', ...})`；auto 模式 `record.browserSessionId === null`，`broadcast(null)` 没有接收者。任务事件平时都走 `broadcastControl(ctx.conversationId, ...)`，取消事件漏了这条路。
  - 影响：前端白名单和 label 虽已支持，但 auto 模式下用户永远看不到「正在取消」。**这是需要 lead 修的后端问题**（建议：无 browserSessionId 时也 `broadcastControl(record.conversationId || ctx.conversationId, ...)`）。
- 结论：**部分通过**（前端符合要求；running 实测通过；cancelling 后端未送达）。

---

## 4. artifact strip

- 代码（静态检查 `staticChecks.artifactStrip`）：
  - `chat-stream.js` 导入 `createArtifactStrip`，`v38Cards()` 中 `artifactStrip = createArtifactStrip(ctxRef)`；
  - `update()` 每次渲染调用 `syncArtifactStrip(state)`，读取 `state.artifacts` 并挂到最后一个 `.msg--agent > .msg__body`；
  - `app.js` 的 `refreshConversationArtifacts()` 调用 `api.listArtifacts(conversationId)` 写入 `state.artifacts`（boot、会话切换、`agent.phase done` 时触发）。
- 实测：
  - 在 `conv-v46-ui` 对应工作区放入真实文件 `v46-artifact.txt`（24 B），`GET /api/mirror/artifacts?conversationId=conv-v46-ui` 返回该 item（kind=document）。
  - 浏览器 boot 后 DOM 出现 `.artifact-strip`（父节点 `artifact-strip-host`），文本「交付物 1 / v46-artifact.txt / 文档 · 24 B」，`.artifact-card` 数量 1；截图 `.lead-chrome-test/v46-frontend-paused.png` 可见卡片与下载/删除按钮。
  - 验证方式说明：模型无法产出文件 + 结束事件，所以用了真实的交付物文件 + 种子 agent 气泡；条带渲染、列表接口、挂载点均为真实链路。
  - 之后已删除该测试文件与工作区。
- 结论：**通过**。

---

## 5. plan approve 409

- **live 8790**（模型网络故障，无法等真实 `planMode:'draft'` 任务产出 finalText；`planStore` 每次调用都读 `.data/plans.json`，故临时注入一条 draft 计划做接口验收，测试后恢复原文件）：
  - 注入 `id=16cf0f42d9ca` draft 计划 → `GET /plans?conversationId=conv-v46-plan` 可见且 `status:'draft'`。
  - 第一次 `POST /plans/16cf0f42d9ca/approve` → `200 {"ok":true,"taskId":"baab1ab4-cf53-49a4-b893-b1013b80c24d"}`。
  - 第二次 approve → **`409 {"ok":false,"error":"INVALID_STATE","message":"计划已处理，不能重复批准","status":"approved"}`**。
  - 任务数：`conv-v46-plan` 只有 1 个任务（执行任务，已取消清理），第二次 approve 没有创建第二个。
  - 计划持久化状态：`approved`。
  - `plans.json` 已恢复为原内容（仅保留原有的 `conv-draft` approved 计划）。
- **隔离 E2E 补证**：`v44-back-http-test.mjs`（fake DSH）用真实 `planMode:'draft'` 任务自动生成计划，覆盖 approve 两次 409、reject 后再 approve 409、approve 后再 reject 409、任务数不增加 —— 26/26 通过。
- 结论：**通过**。

---

## 6. 图片渲染

- 在已加载页面的上下文中执行：
  ```js
  const mod = await import('/js/utils/markdown.js');
  const node = mod.renderMarkdown('![测试](https://v46.invalid/test.jpg)');
  ```
  结果（`v46-frontend-result.json` → `evidence.markdown`）：
  - 生成 `<p class="md__p"><span class="v42-image"><img class="md__img" alt="测试" loading="lazy" decoding="async" src="https://v46.invalid/test.jpg"></span></p>`；
  - `imgFound=true, imgSrc=https://v46.invalid/test.jpg, imgAlt=测试`；
  - `isRenderableImageUrl('https://example.com/pic.jpg') === true`；`isImageFileUrl(...) === true`；`javascript:alert(1)` 被拒绝（`false`）。
  - **没有下载图片**：节点是分离（detached）的，取完属性后立即清空 `src`；使用 `v46.invalid` 不可解析域名。
- 气泡链路：`chat-stream.js` 的 agent 气泡用 `renderMarkdown(message.text)`（已读码确认），`markdown.js` 的 inline 分支优先匹配 `![alt](url)` 并校验 URL。
- CSP：`index.html` meta 为 `img-src 'self' data: blob: https: http:` —— 允许 https 图片；与页面运行时读到的 `document.querySelector('meta[http-equiv="Content-Security-Policy"]').content` 一致。
- 结论：**通过**。

---

## 7. 权限中心添加站点

- 前端（headless Chrome，真实 Settings → 权限中心）：
  - 点击侧栏「设置」→ 面板标题「设置」，含 `h3`「权限中心」、`添加站点` 标签、输入框 `aria-label="要记住的站点域名"`（placeholder `github.com 或 *`）、模式下拉 `always/never`（选项文案「始终允许」「始终拒绝」）、「添加」按钮（可用）。
  - 填 `v46-ui.example.com`、选「始终允许」、点添加 → 列表行出现「v46-ui.example.com 始终允许」+ 移除按钮；同时 `GET /api/mirror/approval-scopes` 出现 `{host:'v46-ui.example.com', mode:'always'}`。
  - 点击行内的移除按钮 → 行消失，网关 scopes 中也不再有该站点。
  - 截图：`.lead-chrome-test/v46-settings.png`。
- 后端 API（live，独立于 UI 的 `v46-verify.example.com`）：
  - `POST /api/mirror/approval-scopes/site {host:"https://v46-verify.example.com/some/path", mode:"always"}` → `200`，host 归一化为 `v46-verify.example.com`，scopes 含该站点；
  - `GET /approval-scopes` 可见；`mode:"never"` 切换成功；`DELETE /approval-scopes/site/:host` → `200 {removed:true}`，最终 `sites:[]`。
  - 证据：`.lead-chrome-test/v46-live-api-result.json`、`.lead-chrome-test/v46-perms-ui-result.json`。
- 唯一控制台输出：`[log] The Content Security Policy directive 'frame-ancestors' is ignored when delivered via a <meta> element.`（既有 CSP meta 写法导致的浏览器告警，不影响功能；非本次验收项失败）。
- 结论：**通过**。

---

## 发现的问题 / 建议

1. **[后端，需修] auto 模式下取消任务的 `agent.phase:'cancelling'` 不会到达前端控制通道。**
   - 位置：`mirror-gateway/server.js` `handleAgentCancel()`（约 3355–3362 行）：`wsGateway.broadcast(record.browserSessionId, { phase:'cancelling', ... })`；auto 模式 `browserSessionId` 为 `null`。
   - 现象：实测只收到 `agent.phase error`，没有 `cancelling`；前端白名单/标签已就绪但永不显示「正在取消」。
   - 建议：与 `runTaskInBackground` 的 `broadcastTaskEvent` 一致，增加 `wsGateway.broadcastControl(record.conversationId || ctx.conversationId, {...})`（或浏览器 session 与 control 双发）。
2. **[环境] 模型网络故障**：`llm.mioai.cloud` DNS 解析超时 → 真实任务在 DSH 子进程挂起直至超时/被取消（`ABORTED`）。这不是 pause/plan 等 v44 修复的 bug；本报告涉及模型的 live 步骤改用隔离 fake-DSH 或注入数据补证。
3. **[环境卫生] lead 手工测试遗留的孤立 DSH 进程**：`pid=67126`（`timeout 90 ... dsh --profile headless ...`，ppid=1）及其子 `67129`，22:11 左右启动，仍存活。本子代理未杀它（不是本任务的进程），建议 lead 清理。
4. **[小] CSP meta 含 `frame-ancestors`**：浏览器忽略并打印告警（不影响渲染/安全策略的其他指令；真要生效需改为响应头）。
5. **[测试说明]** 前端验收中 run-group 的 step 与消息历史是 localStorage 种子（模型挂起无事件）；inbox 触发用的是内部 bridge `approval.required`；live 的 plan 用临时注入的 draft。这些都不改产品代码，且测试数据已清理。

## 测试数据清理

- 已通过 API 删除：`conv-v46` / `conv-v46-plan` / `conv-v46-ui` 的所有 inbox 测试项（含 `task_failed ABORTED`、`approval` 测试通知）。
- 已从 `.data/task-control.json` 移除 `default\0alice\0conv-v46`、`...conv-v46-ui`、`...conv-v46-plan` 三个键（原子写）。
- 已删除 `.agent-workspaces/alice/conv-v46{,-ui,-plan}`、`dsh-standalone/.dsh-home/sessions/--...alice-conv-v46--` 及对应 projcache session 文件。
- `.data/plans.json` 已恢复原内容（仅原有 `conv-draft` approved 计划）；权限 scopes 恢复为空。
- **残留说明**：网关内存中的任务记录（`conv-v46*` 的 task 列表）没有公开删除 API，需网关下次重启才会消失（不影响 alice 实际会话/页面）。`usage.json` 中 alice 的今日任务计数包含这些测试任务（计量行为，未回滚）。网关未由本子代理重启；22:10:48 的 pid 变化来自 lead。

## 测试脚本与证据路径（均在 `.lead-chrome-test/`）

- `v46-frontend-test.mjs` / `.log` / `v46-frontend-result.json` —— 项 1b、2、3、4、6 的真实浏览器验收（含 `staticChecks`）
- `v46-frontend-paused.png` —— 暂停状态截图（run-group + 交付物卡片）
- `v46-live-api-test.mjs` / `.log` / `v46-live-api-result.json` —— 项 5、7 的 live API 验收
- `v46-perms-ui-test.mjs` / `.log` / `v46-perms-ui-result.json` / `v46-settings.png` —— 项 7 前端验收
- `v46-api-test.mjs` / `.log` —— 22:01 的初次 live API 尝试（子进程过滤/时序有误，结论以本报告及上述脚本为准；脚本已修正）
- `v44-back-http-test.mjs` / `v46-v44back-http-rerun.log` —— 隔离网关 + fake DSH 全链路补证（26/26）

## 未改动的路径

- 未改 `web/`、`mirror-gateway/`、`dsh-standalone/` 下任何产品代码；未重启网关 8790；未操作 Muse 浏览器标签/其用户数据。
- 只新增/修改：`.lead-chrome-test/v46-*` 测试脚本、结果 JSON、日志、截图，以及本文件 `V46-VERIFY.md`。
- 数据侧仅做了测试数据清理（见上节）。
