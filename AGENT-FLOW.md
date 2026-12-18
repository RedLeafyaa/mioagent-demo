# 我们的 Agent 完整流程 + 思考链可视化调优（2026-12-17 实测）

## 1. 用户一句话到回复的完整链路（真实代码路径）

```
用户在前端输入任意一句话（"嗨" / "查香港亲子餐厅" / 任意问题）
  ↓
web/js/app.js → POST /api/mirror/tasks  (body: {prompt, quality}, header: X-User-Id)
  ↓
mirror-gateway/server.js handleTaskCreate
  → 创建/复用一个隔离浏览器会话（local-chrome 或 docker）
  → 立即 202 返回 {taskId, sessionId, wsPath, token}
  → 后台 runTaskInBackground()
  ↓
mirror-gateway/agent-core/agent-runner.js runAgentTask()
  → spawn DSH headless: dsh --patch mcp-browser.patch.yml --profile headless --json --permission-mode workspace-write --add-dir <per-user workspace> -
  → 通过 stdin 把 prompt 交给 DSH；DSH 用 deepseek-v4.1-flash 思考
  ↓
DSH 的 agent 循环（模型驱动，不是我们写死的流程）：
  thinking     （模型思考：要不要查、查什么、怎么查）
  tool_call    （模型决定调用 MCP 浏览器工具）
  ↓            工具由 dsh-standalone/mcp-browser/server.js 执行
               browser_session_open / browser_search / browser_navigate /
               browser_extract_page / browser_click / browser_scroll / ...
  ↓            工具经 mirror-gateway internal API → CDP → 真实原生 Chrome
  tool_result  （把真实页面文本/结果回灌给模型）
  thinking     （模型再决策：够不够、要不要换个搜索词/网站）
  ...          （循环，直到模型认为可以回答）
  text/final   （模型给出最终答复）
  ↓
mirror-gateway/agent-core/event-stream.js normalizeEvent()
  thinking   → WS activity.log  {meta.source:'dsh.thinking'}
  tool_call  → WS task.step     {status:'active', title:工具名, detail:参数}
  tool_result→ WS task.step     {status:'done'/'failed', detail:结果}
  text       → WS chat.message  {role:'agent', messageId, stream:'snapshot'}
  ↓
web/js 前端按事件渲染：会话标题（首句生成）/ 思考卡 / 工具步骤卡 / 浏览器画面 / 回复气泡
```

关键：**agent 的行为不是 if-else 写死的，是模型自己思考、自己决定调哪个工具、调几次、何时回答**。三案例只是 prompt 模板，可随意改。

## 2. 思考链（thinking）的真实形态 — 实测

- 模型：deepseek-v4.1-flash（`/v1/messages`，带 thinking）
- 一个规划任务实测事件：`session:1, status:4, thinking:1, text:1, final:1`
- **thinking 是 1 整块**（不是逐 token delta）：一段完整思考文字，内容是模型分析意图/规划步骤。
- **逐步出现的是 tool_call / tool_result**（每一步浏览器操作都是一条 task.step）。
- 所以前端展示：思考卡（按块、可折叠）→ 工具步骤时间线（每步可折叠看 detail）→ 最终回复气泡。

## 3. 为什么这是我们的差异化（对照 Muse）

- Muse 用 Meta 闭源模型，**不暴露思考链**，用户只能看到结果和"活动记录"。
- 我们用 DeepSeek，**有真实 thinking + tool_call 链**，可以展示给用户：想看就看，不想看就折叠。像用户餐厅预订系统那样——"调用工具"细节可缩掉。
- 调优方向：
  1. 思考卡默认**收起**，标题「💭 思考过程（DeepSeek）」，展开看整段文字；
  2. 工具调用卡默认**收起**，标题做人类化映射（browser_search→🌐 搜索网页，browser_navigate→🧭 打开网页，browser_extract_page→📄 读取页面…），展开看参数/结果 JSON；
  3. 时间线顺序：思考 → 工具步骤1…N → 回复；
  4. 不打扰主对话：思考/工具用淡灰虚线卡片，回复才是正常气泡。

## 4. 状态联动（Muse 真实状态 vs 我们）

Muse 右侧头像下状态：已连接 / 连接错误；会话中根据活动变化。
我们按 agent.phase 联动：planning=🎭 正在规划 / browsing=🌐 浏览网页中 / awaiting_approval=🛡️ 等待批准 / done=🟢 已连接 / error=🔴 连接错误。

## 5. 已实测跑通的闭环

- "嗨" → DSH 模型真实回复（非模板）。
- "用浏览器搜索香港亲子餐厅…" → agent 自主开浏览器 → 搜索/提取/再决策 → 因搜索结果不可靠**诚实拒绝编造**并给结论 + 建议。
- 多用户隔离（X-User-Id）、多沙箱（每会话独立 Chrome+Xvfb+profile+CDP）、CDP 控制原生 Chrome、真实 JPEG 推流均验证。

## 6. 已知边界（诚实）

- OpenTable/Akamai 拦国内出口 IP（WSL 120.229.52.85）；TheFork 等站点正常。属网络出口问题，非沙箱问题，详见 `.lead-chrome-test/FINDINGS-AKAMAI.md`。
- 当前 `MIRROR_FORCE_RUNTIME=local-chrome` 用原生 Linux Chrome（`/home/aoi/chrome-install/opt/google/chrome/chrome`）；可配 `MIRROR_SEED_PROFILE_DIR` 继承登录态。


## 7. v3.2：浏览器 = 按需申请沙盒（任务级门）

用户明确：浏览器不是常驻的——agent 判断要用时才**申请一个沙盒**，获批后沙盒里才起浏览器，用完回收。

1. 前端默认 `POST /api/mirror/tasks` 带 `sandboxMode:'ask'`（api-client 自动加）。后端收到后**只建任务记录 + 一个 pending sandboxRequest**，不创建浏览器、不启动 agent，返回 `202 {status:'sandbox_pending', sandboxRequestId}`。
2. 前端聊天流渲染「🧩 Muse 想打开浏览器沙盒」审批卡（原因 / 任务 id / 批准 / 本任务自动批准 / 拒绝）。UI 走 `POST /api/mirror/sandbox/:id/approve|deny`，`GET /api/mirror/sandbox/:id` 查询；按 tenant/user/conversation 隔离。
3. 批准后后端才 `manager.createSession` 起真实 Chromium → `runTaskInBackground` → 推 `sandbox.ready {sessionId, wsPath, token, runtime}`；前端此时才挂载内嵌浏览器卡片显示实时画面。
4. 任务结束/取消 → `sandbox.release` → `destroySession` 销毁进程 + 删除 profile；deny/过期 → `sandbox.denied`，任务以 USER_DENIED_SANDBOX 收尾，不启动浏览器。
5. 直接 HTTP 调用不传 sandboxMode 时保持原直接启动路径（smoke/e2e 兼容）。

已实测（8790）：ask → 会话数 0 → approve 200 → 会话数 1（真实 local-chrome）→ 任务结束 → 会话数 0、`cleanupOk:true`。前端实测：首屏无常驻浏览器卡片；批准后出现 LIVE 画面；任务结束视口卸载。

## 8. v3.2：视觉重构

参考 Manus / ChatGPT Agent / Dia / Perplexity Comet 的"安静精致"路线：暖白 #FBFAF8 画布、纯白卡片、#F2F1EE 导航、单一 Meta 蓝 #0064E0、用户气泡 #CBE4FD / Muse #EFF0F2、21px 圆角、线性 SVG 图标、150-200ms 动效、柔和阴影；顶部胶囊与底部 Tab 极轻 backdrop-filter，其余取消玻璃/渐变。三栏 240 左栏(可收 64) + 中 max760 + 右 300；<1100px 右栏抽屉，390px 5-Tab。修掉 index.html 少引号导致 CSS 被吞、网格 min-width、头像错位等布局 bug。


## 9. v3.3：沙盒由 agent 自主判断 + 10 分钟空闲保留

用户两条原则（已实测）：
1. **沙盒由 agent 自己决定**：前端 `createTask` 默认 `sandboxMode:'auto'`，不再预建浏览器、不弹卡。"嗨"→ agent 直接模型回复，**无 sandbox.request、无浏览器会话**（实测 EVENTS 仅 hello/agent.phase/activity.log/chat.message）。agent 思考后若需要网页，调用 MCP `browser_session_open` 时经 `/api/mirror/sandbox/acquire` 那一刻才广播 `sandbox.request` 弹审批卡，批准后才 `createSession`（实测 SESSIONS_BEFORE_APPROVE=0 → APPROVE → READY session local-chrome）。
2. **沙盒保留 10 分钟（最后一次 agent/用户操作后）**：任务结束**不销毁**浏览器、不播 `sandbox.release`；只 `manager.touch()` + 广播 `sandbox.idle {sessionId, ttlSec:600}`。`sandboxKeep` 会话跳过 120 秒 detached_ttl，由 reaper 按 `lastActivityAt + 600s` 回收；用户可 DELETE 立即回收。会话在 10 分钟内被下次任务复用，不重复弹卡。
3. **控制通道**：`POST /api/mirror/sandbox/control` 发 conversation 级 token，`WS /ws/mirror/control/<conversationId>` 承载 browser-less agent 事件与 sandbox.* 事件（tenant/user/conversation 隔离）。思考卡/工具卡 key 不一致 bug 已修（chat-stream 用 ctxState 读 state）。


## 10. v3.3 联调补测结论（UI4 + SANDBOX2 真机）

完整链路已在真实 8790 逐项验证：
1. "hi" → 模型回复、0 沙盒、0 session；
2. 查询任务 → agent 自主调 browser_session_open → 控制 WS 收到 sandbox.request → 前端工具级审批卡；
3. 批准 → sandbox.ready 带完整凭证 → 真实 local-chrome 会话 + agent 继续搜索；
4. 任务结束 → 浏览器卡片保留、出现「回收」按钮（idleTtlSec:600，不立即销毁）；
5. 点回收 → 卡片卸载，DELETE /api/mirror/sessions/:id 返回 200，session 真正移除（lead 复测 renew→DELETE→STILL_THERE=false 确认）。

关键修复：控制 WS 握手必须同时请求 `mirror-v1` 子协议（后端只在客户端请求时才回显，否则浏览器判定握手失败）——已修 web/js/app.js。

关于联调期间出现的「销毁后 GET /sessions 仍显示 active」：系并行重启网关导致旧 token 失效/进程更换的测试环境干扰；lead 独立复测「创建 → 续期 token → DELETE → 列表」全链路正常（DELETE 200、STILL_THERE=false）。代码层面 authorizeSession 支持 allowExpired、handleSessionToken 用 allowExpired:true、runAuthorized 自动续期后重试，逻辑完整。


## 11. v3.4 — 体验修复、后台持续运行、連接器

1. **toast 顯示修復**：v32.css 把 `.toast` 背景改成白色（`var(--surface)`）但文字仍是 `#fff`，導致通知顯示為空白白色膠囊（截圖中白塊即 toast）。已新增深色文字與各狀態邊框/顏色。
2. **帳號刪除**：帳號面板每個非目前帳號新增刪除按鈕（trash 圖示）→ 確認後從 `mioagent.users.v1` 移除、並以 `deleteUserWorkspace()` 清除該帳號在 `mioagent.workspace.v1` 的工作區與每個對話的狀態快照；目前帳號不可刪（先切換）。
3. **上下文自動壓縮**：DSH headless 預設配置已含 `compaction-basic`（auto:true，thresholdRatio 0.8、headroomTokens 65536、retainRatio 0.16、overflow retry 1）、`token-meter`、`compaction-tool-result-pruner`、`command-compact`、`compaction-image-offload`（`dsh --profile headless --dump-default-config` 驗證）。長對話在 token 壓力/溢出時自動摘要壓縮，無需額外開關。
4/5. **WorkBuddy 風格折疊**：chat-stream 把連續的思考/工具事件組成 `.run-group`（一級「執行中/已完成」折疊，默認收起），內含二級 `.trace`（「思考」／「工具調用」各自可展開）；agent 輸出氣泡獨立顯示，最後顯示「結束」標記。展開狀態存 `ui.expandedRuns`（`toggleRun`）。
6. **輸入框狀態**：執行中且輸入為空 → 圓圈 O（停止，調用 `POST /api/mirror/agent/cancel`）；使用者輸入文字 → 小箭頭（發送）；並顯示模式 chip：`插話`（默認，中斷目前任務並立即送出；cancel 後於 terminal phase 自動送出）／`排隊`（存 `promptQueue`，目前任務 done/error 後自動發送），`ui.sendMode` 持久化在 localStorage。
7. **離線/切換不殺任務**：`resetConversationRuntime` 不再 `cancelPendingSandboxRequests`／`destroyLocalSessions`（只關 UI socket/清視圖狀態）；切換對話或關閉頁面時 gateway 任務與瀏覽器沙盒繼續運行。回到對話/boot 時 `syncConversationTasks()` 以 `GET /api/mirror/tasks?conversationId=` 補回已完成任務的 finalText（以文字去重）並恢復執行中任務的 phase/activeTaskId。
8. **連接器（Connectors）**：
   - Gateway `mirror-gateway/connectors/store.js`：`mirror-gateway/.data/connectors.json` 按 tenant+user 儲存 HTTPS MCP URL（沙箱外）；`GET/POST/DELETE /api/mirror/connectors`（身份 headers 隔離），每使用者最多 12 個、僅接受 `https://`、URL 去重。
   - 內建通用 MCP：`mcp-browser`（本機 stdio，patch 已預設注入）在 UI 列為「內建 · 所有帳號」。
   - 任務啟動時 `buildPatchFor(ctx)` 生成 per-user patch YAML（`@deepseek-ai/dsh-mcp-client`, `transport: streamable-http`, `serverName: conn-<id>`, url），由 agent-runner 以 `--patch` 追加於 mcp-browser patch 之後；只對該使用者生效，所有對話共用，其他帳號不可見。
   - UI：左欄「連接器」/設定 → 連接器面板：列內建＋我的連接器、加/刪、說明存 gateway 沙箱外、只對目前帳號生效。
   - 實測：alice 加入 `https://ext-agent-api.trip.com/mcp` → 任務「用 trip.com search_hotels 查香港酒店」→ agent 調用 `mcp__conn-138a21306b43__search_hotels` 成功並返回真實酒店/價格；bob 的連接器列表為空（隔離）。


## 12. v3.5 — prompt 前置上下文、记忆/技能/附件注入、调度器、媒体库与分享

本节描述 v3.5 相对第 1 节「一句话到回复」主链路新增的分支；主链路（模型自主思考 + MCP 浏览器工具 + WS 事件）不变。

1. **任务如何带 promptPrefix**：前端 `composer` 发送时把 `model`（下拉选中的 id）与 `attachments`（已上传文件 `[{name,path}]`）放进 `POST /api/mirror/tasks` body。gateway `handleTaskCreate` 校验后经 `startAgentTask(ctx,{prompt,model,attachments})` 建任务，写入 `task.model`/`task.attachments`，再走 `runTaskInBackground`。后台调用 `core.runAgentTask` 前，先 `buildPromptPrefix(ctx, task)` 拼前缀，作为 `opts.promptPrefix` 传入；agent-runner 里 `fullPrompt = prefix.slice(0,6000) + prompt`，通过 stdin 交给 DSH，**不替换**用户原文。前缀结构：`[使用者記憶]` → `[自訂指令]` → `[技能]` → `[附件]` → `[提示]（subagent 提示）`，各段非空才输出，整体 ≤6000 字并保留 `[提示]`。
2. **记忆/技能/附件如何注入**：
   - 记忆：`memoryStore.get(ctx)`，仅 `enabled` 为真时输出 `memories[]`（`- 文本`）与 `customInstructions`；
   - 技能：`skillStore.list(ctx)`，每个输出 `- 名称：描述` 及下一行 `指令：...`；
   - 附件：`task.attachments` 每项输出 `- /abs/path 文件名`（路径来自 uploads 写入的会话工作区 `uploads/`，agent 用 fs 工具读取）。
   - 已实测（QA）：附件任务中 agent 读出附件口令，且回答带上 `[MEM][SKILL]` 标记 → 记忆/技能/附件确实进入 prompt。模型覆盖任务返回 202 但执行失败，非默认模型路径**待验证**。
3. **模型选择**：`GET /api/mirror/models` 返回 6 个 id（均 `deepseek-official`，默认 `deepseek-v4.1-flash`）；选中非默认 id 时 gateway 传 `{provider:'deepseek-official',model}`，agent-runner 写一份临时 patch 覆盖 `agent-default-model`，作为最后一个 `--patch` 追加（优先级最高），任务结束删除。该 id 需先登记进 `cordis.patch.yml`（lead 完成）。
4. **调度器如何起任务**：`schedulerStore.due(Date.now())` 由 `server.js` 的 `setInterval(30_000)` 驱动（Asia/Shanghai，固定 +08:00）。到期项用 `startAgentTask(ctx,{prompt:'[排定任務] '+prompt})` 起任务——与 HTTP 任务走**同一条** `runTaskInBackground` 管线（复用 `tenantRegistry.dshSessionFor(ctx)`），因此同样会注入记忆/技能与连接器 patch；随后 `markRun(ctx,id,nextRunAt)` 推进 `nextRunAt`，`once` 执行后置 `enabled=false`。QA 已验证 CRUD/toggle 与 `nextRunAt` 计算；真实到点触发端到端**待验证**。
5. **库如何自动存**：`runTaskInBackground` 在 `tenantRegistry.finish` 之后，若 `result.finalText` 非空，调用 `libraryStore.add(ctx,{kind:'document',title:prompt.slice(0,60),text:finalText,conversationId})`（忽略失败，不影响任务结果）；媒体库页按 `document/file/capture/style` 筛选、展开、删除。QA 已验证最终答复自动入库。
6. **分享页如何生成**：消息操作「分享」→ 前端取最近 50 条消息 `{role,text}` 调 `POST /api/mirror/share` → `shareStore.create` 生成 24 位 hex id（每条 ≤8000、≤200 条），返回 `url:'/share/<id>'` → 前端拼 `origin+url` 复制到剪贴板。`GET /share/:id` 无鉴权，gateway `renderSharePage` 用 `escapeHtml` 转义所有文本并返回带 CSP 的只读 HTML。QA 已验证 `<script>` 被转义、无可执行脚本。
7. **连接器认证如何生效**：`POST /api/mirror/connectors` 新字段 `authType/token/oauth*/headers` 透传 `ConnectorStore.add`；bearer 生成 `Authorization: Bearer <token>`，oauth 用 client_credentials 换取/刷新 token（过期前 60s）；`buildPatchFor(ctx)` 为 async，把 headers 写入 per-user patch YAML 由 agent-runner 以 `--patch` 追加。`list()` 脱敏只回 `hasToken/hasOAuth/hasHeaders`。QA 已验证 bearer 标志与脱敏；OAuth 真机换取**待验证**。
8. **前端渲染**：agent 气泡经 `renderMarkdown` 纯 DOM 渲染，`external` 链接抽取为「來源」chip；消息操作（复制/重试/编辑/赞踩/分享）在 `app.js` 实现，赞踩仅 localStorage 记录（后端 feedback **待验证**）。侧栏新增「技能/已排定/媒體庫」，`web/js` 全程禁 `innerHTML`/`eval`。


## 13. v3.6 — 图片附件如何走 read_image（让 agent 真的「看到」）

事实来源：`VISION-RESEARCH.md`（6 组实测）+ `uploads/store.js` + `server.js` + `event-stream.js`。

1. **上传**：前端 `POST /api/mirror/uploads`（base64）→ `UploadStore.save()` 按**文件签名**嗅探 PNG/JPEG/WebP/GIF，纠正后缀（`<id>-<safeName>.<ext>`）、保留 `displayName`，返回 `kind:'image'`/`mime`/`path`。声明 `image/*` 但签名不是这四种 → 400 `UNSUPPORTED_IMAGE_FORMAT`。文件写在会话工作区 `uploads/`，agent 的 fs 工具与 `read_image` 都能访问。
2. **发任务**：前端把 `{name,path}` 放进 `POST /api/mirror/tasks` 的 `attachments`。gateway `handleTaskCreate` 用 `IMAGE_ATTACHMENT_RE` 判断图片；若选中模型 `vision === false`（`hy4flash-free`/`kimi-k3.1-pro`/`glm-5.4`/`minimax-m4`），直接 400 `MODEL_NO_VISION` 拦下——纯文本模型会失败且实测会用 bash 逐像素解码浪费 17 次工具调用，必须在网关侧挡住。
3. **注入 prompt**：`buildPromptPrefix` 的 `[附件]` 段写 `- /abs/path 文件名（图片：请用 read_image 工具读取图像内容后再回答，不要只根据文件名猜测）`；前缀 ≤6000 字，拼在用户原文前。
4. **agent 自己调工具**：模型看到 `[附件]` 路径与工具列表后，按 DSH 规则**主动调用 `read_image({file_path})`**（`dsh-tool-fs` 默认挂载）。它把图片存进 DSH 附件库（`content-addressed`，不自动删），以原生 image block 随 tool_result 进入下一次模型请求；DeepSeek 适配器优先走 Files API、失败回退 inline base64。实测模型能准确说出画面文字/颜色/形状（即使文件名与内容不符也认内容不认文件名）。
5. **事件流拿不到像素**：DSH `--json` 的 `tool_result` 只投影 text envelope（`\u003cpath\u003e…\u003ctype\u003eimage…`），不含 image block；前端缩略图用用户本地 File/objectURL。`event-stream.js` 把 `read_image` 的 `tool_call` 转成 `task.step{title:'read_image'}`，UI 显示「读取图片」步骤即可。
6. **限制**：源图 ≤8MB（网关）/DSH ≤50MiB；每任务 ≤20 张；每次 `read_image` 都进历史并每轮重计费，`image-offload` 超预算转文本占位；同轮别反复读同一张。

## 14. v3.6 — 计划卡（agent.plan）如何产生

1. `buildPromptPrefix` 对多步任务自动加一段：「如果任务需要多步操作，动手前先用 `todo_write` 写下 3–8 步计划，每完成一步更新；纯聊天不要用」。
2. 模型在 DSH 循环里自己调 `todo_write`；DSH NDJSON 里表现为 `tool_call {tool:'todo_write',input:{todos:[...]}}`。
3. `server.js` 的 `onEvent(raw)` 除了常规 `normalizeEvent`（仍是单事件契约，`todo_write` 照常产出 `task.step`），额外调用 `core.normalizePlanEvent(raw,ctx)`：只认 `tool_call+todo_write`，`todos` 支持对象或字符串化，≤40 项、content ≤300 字，status 归一为 `pending|in_progress|completed`，产出 `{type:'agent.plan',taskId,todos}`。
4. 计划事件经 `broadcastTaskEvent` 同时推到会话 MirrorSocket 与 conversation 控制通道；前端 `app.js` 收到 `agent.plan` 按 `taskId` 写入 `state.plans[taskId]`，chat-stream 渲染「计划卡」，后续每次 `todo_write` 原地更新步骤状态（pending→in_progress→completed）。
5. 注意 v3.6 是「边做边出计划」，v3.8 的 Plan Mode 草稿才是「先出计划、批准后再做」（见第 17 节）。

## 15. v3.7 — 收件箱何时写入、配额闸门在哪、审批作用域如何自动批准

**(a) 收件箱写入**：在 `runTaskInBackground` 收尾阶段（`tenantRegistry.finish` 之后）调用 `notifyTaskFinished(ctx,task,result,finalRecord,usage)`。只有任务 `result.ok` 且未取消才写 `task_done`（标题「任务已完成」），否则写 `task_failed`；内容为 prompt/错误前 300 字，带 `conversationId`/`taskId`。写入 best-effort（失败只记日志、不改任务结果），随后 `wsGateway.broadcastControl(conversationId,{type:'inbox.item',ts})`，打开的收件箱页即时刷新。`GET /api/mirror/inbox` / `POST /inbox/:id/read` / `/inbox/read-all` / `DELETE /inbox/:id` 对应列表、单读、全读、删除。

**(b) 配额闸门**：在 `handleTaskCreate` **最前面**（校验 prompt 之后、校验 model/attachments/创建会话/起 agent 之前）：`usageStore.checkQuota(ctx)` 按 Asia/Shanghai 当日已用任务数判断，耗尽返回 **429 `QUOTA_EXCEEDED`**、不建任务；通过则 `usageStore.record(ctx,{tasks:1,prompts:1,promptChars:prompt.length})`。每日上限默认 50，可由 `MIRROR_DAILY_TASK_QUOTA` 改（`unlimited`/`0` 不限），`.data/usage.json` 按 tenant+user 隔离、原子写。任务结束时 `notifyTaskFinished` 再补记 `toolCalls`（`task.step active` 计数）与 `errors`（`task.step failed` 计数）。`GET /api/mirror/usage?days=` 返回 totals/daily/quota；存储异常只 warn，不阻断任务。

**(c) 审批作用域自动批准**：沙盒/工具级审批卡（sandbox-card）提供 4 档 scope：`once`/`task`/`site`/`always`，`SANDBOX_DECISION_SCOPES` 校验（deny 强制 `once`，非法 400）。`handleSandboxDecide` 批准时：`site` → `approvalScopes.setSite(ctx,host,'always')`（记住该 host）；`always` → `approvalScopes.setAutoApproveAll(ctx,true)`（总开关）；`task` → sandbox-store 记 `decisionScope`，本任务内后续同站点免弹；`once` 只本次。新沙盒请求 `handleSandboxRequest` 创建前先 `approvalScopes.matches(ctx,{host})`：若 `autoApproveAll` 为真、或 `sites[host]==='always'`、或通配 `sites['*']==='always'`，且没有显式 `never`（`never` 优先级最高），则 `autoApproved:true,autoApproveReason:'scope'`，直接走同一 `store.decide` 放行，不再弹卡。权限中心 `GET /api/mirror/approval-scopes` 列站点与开关，`POST /site {mode:'always'|'never'}`、`POST /auto {on}`、`DELETE /site/:host` 管理；持久化在 `.data/approval-scopes.json`（mode 600）。

## 16. v3.7 — 身份、导出/导入、交付物

- **身份**：`GET/PUT /api/mirror/identity` 读写 `{name,soul,tone,language,updatedAt}`（name ≤60、soul ≤4000），`POST /identity/reset` 恢复默认。设置页可编辑，数据存 gateway `.data/identity.json`，按账号隔离。
- **导出/导入**：`GET /api/mirror/export` 把该用户的 identity+memory+skills 等打成 `payload` JSON 下载；`POST /api/mirror/import` 接受 `{payload}`、裸对象或多层 `payload` 信封（最多解 3 层）写回，失败 400 `IMPORT_FAILED`。用于换机/重装恢复。
- **交付物**：`artifactStore.list(ctx)` 扫会话工作区文件（排除隐藏/敏感目录、符号链接），按扩展名分 kind，返回 `{id,name,relPath,kind,size}`（≤100）；`GET /artifacts/download?path=` 校验路径在工作区内、以安全 `Content-Disposition` + `nosniff`/`no-store` 回传字节；`DELETE /artifacts?path=` 删除。侧栏「交付物」条列出 agent 真实产出的文件。

## 17. v3.8 — profile 如何隔离凭证、Plan draft 如何先出计划后执行（接线中/待验收）

事实与状态：store、前端组件（`ask-user-card.js`/`plan-review.js`/`profiles-page.js`）与 `api-client.js` 方法已落地；server 侧写入点（task-control、plan draft、prompt `[登录态]` 段）已埋，**HTTP 路由注册与端到端实跑仍接线中/待验收**，勿当作已通过。

1. **profile 隔离凭证**：`profiles/store.js` 的 profile 元数据**只有** `{id,name,description,sites,createdAt,updatedAt,lastUsedAt}`，`create/patch` 只收 name/description/sites，密码/cookie 字段被静默丢弃；sites 是小写 host（≤20、去重）。cookie 不在 gateway JSON 里——用户在隔离浏览器里**手动登录**，cookie 落进该 profile 专属的 Chrome user-data-dir（`dirFor(ctx,id)` 做 containment 校验，`<owner>-<id>` 位于专用根目录），每个 profile 各自独立目录；删除 profile 会连目录（含 cookie）一起删。`buildPromptPrefix` 只用 `profileStore.list(ctx)` 把**名称+站点**写成 `[登录态]` 段给 agent 看，绝不外泄凭证。
2. **Plan draft 先计划后执行**：前端 `POST /api/mirror/tasks` 带 `planMode:'draft'` → `startAgentTask` 写 `task.planMode='draft'`；`buildPromptPrefix` 追加「[计划模式：草稿] 本次只输出 3–8 步中文执行计划，不调浏览器/文件/任何写入工具，也不真正执行，把计划作为最终回答输出」。该轮 DSH 只产出文本计划、不碰浏览器/文件。收尾时若 `finalText` 非空，`planStore.create(ctx,{taskId,planText})` 存为 status=`draft`（≤100 计划/planText ≤20000 字/≤50 步），并广播 `plan.draft {id,taskId,planText,steps,status:'draft',conversationId,ts}` 到控制通道。前端 `plan-review.js` 渲染「PLAN MODE · 先计划后执行」卡：可逐条编辑，`POST /api/mirror/plans/:id/approve {editedPlanText?}` 批准（支持改后批准）或 `/reject` 拒绝；批准后再以正常模式发起执行任务。区别于第 14 节：v3.6 计划卡是执行中实时快照，v3.8 draft 是执行前的门禁。
3. **任务中控制与澄清**：`task-control/store.js` 每会话 ≤200 任务、≤50 问题、每题 ≤20 选项；`trackTaskCreate`/`trackTaskFinish` 维护 `running→done/cancelled`。Agent 调 `ask_user_question` 时 `normalizeQuestionEvent` 产出 `agent.question {taskId,questions}` → `ask-user-card.js` 渲染选项卡（或自由输入），用户答经 `POST /task-control/:id/answer {questionId,answer}` 写回（幂等），agent 继续。`pause/resume/cancel` 对应 `POST /task-control/:id/{pause,resume,cancel}`。以上 WS 事件 `agent.question`/`plan.draft` 已进 `DIRECT_WS_TYPES` 白名单直发。
