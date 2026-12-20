# V89 UI 验证报告（真实页面 / headless Chrome + CDP）

- **结论**：**86 / 86 检查通过，0 失败**；关键状态截图 17 张。真实页面验证了 v87–v88 的 netns 相关界面（登录门默认 off 下的正常使用）、⌘K 搜索、任务轨迹面板、i18n 全组件、回执 proof 验证、artifact 下载、头部搜索入口、设置全屏、右栏推挤。
- **网关**：`http://127.0.0.1:8790`，运行中未重启；`GET /api/mirror/health` 返回 `ok:true`、`mode:"local-chrome"`、`MIRROR_REQUIRE_LOGIN` 未设置（登录门 off，演示模式）。当前 HEAD：`9309a71 feat(v88): ...`。
- **浏览器**：`/home/aoi/chrome-install/opt/google/chrome/chrome` headless，全新 profile；视口 **1440×1000** 与 **1264×1000**。
- **测试身份**：
  - 主用户（新用户）：`v89-ui-1797759703335`，会话 `main-6578b9c4-9d51-48eb-a897-f652f6403503`
  - 任务 1（真实 composer 发送，只回复类）：`2c8339a5-4cef-48f8-8f18-32f142cfeea4` → `done`
  - 任务 2（composer 发送后 API 取消，用于失败归因）：`2f787b5a-9188-4a35-bfcf-a48390817b70` → `cancelled`
  - artifact 下载：复用已有工作区文件的账号 `v82r1hb01` / 会话 `conv-v82-r1-hb01`（localStorage 只读种子，文件 `server-status.txt` 4958B）
  - 资料搜索：账号 `mio`（账号级知识库，18 docs）
- **脚本**：`.lead-chrome-test/v89-ui-verify.mjs`（零依赖，Node 24 全局 WebSocket + CDP，不修改产品代码、不重启网关）
- **原始证据**：`.lead-chrome-test/v89-ui-verify-result.log`（JSON：86 条 checks + 全量证据）、`.lead-chrome-test/v89-ui-verify.log`（运行日志）
- **复现**：`cd /home/aoi/bishe/dockerdemo && node .lead-chrome-test/v89-ui-verify.mjs`（每次新用户，可重复运行）

> 环境说明：headless Chrome 的 `navigator.language` 为 `en-US`，产品按设计默认进入 English。为验证中文主界面，脚本在正式测量前写入 `localStorage["mioagent.ui.locale.v1"]="zh"` 后重新导航；随后第 4 项再真实切换 en↔zh 并验证刷新保持。这是测试夹具，不是产品改动。
>
> 证据过滤：忽略浏览器对 `<meta>` 中 `frame-ancestors` 的固定 CSP 提示；忽略回执/验收卡按 taskId 探测时的可选 404（`GET /api/mirror/receipts/:taskId`、`GET /api/mirror/grader/tasks/:taskId`，随后有列表回退）；轨迹错误态用 CDP `Fetch.failRequest` 故意制造，其 `net::ERR_FAILED` 已按测试注入过滤。其余异常见下方“发现的问题 F1”。

---

## 检查表

### 1. 首页 / 布局 / 设置全屏 / 连接器新文案（1440 + 1264）

| # | 检查项 | 宽度 | 结果 | 证据 |
|---|--------|------|------|------|
| 1 | 首页加载 online、无 JS/console 错误（除 F1） | 1440/1264 | ✅ 通过 | `connection=online`，boot 屏隐藏；`exceptions` 仅 F1 一条，`unexpectedExceptions=[]`；`unexpectedHttp=[]`；`unexpectedConsole=[]` |
| 2 | 左栏可见（桌面 rail） | 1440/1264 | ✅ 通过 | `railW=200` |
| 3 | 顶栏可见 | 1440/1264 | ✅ 通过 | `.muse-header` 宽高 > 0，top=0 |
| 4 | 右栏为静态网格列、推挤聊天而非覆盖 | 1440 | ✅ 通过 | `panelPosition=static`，`panelW=280`，`panelLeft=1160`，`chatRight=1159` |
| 5 | 右栏推挤（1264 断点 ≥1100） | 1264 | ✅ 通过 | `panelPosition=static`，`panelW=240`，`panelLeft=1024`，`chatRight=1023` |
| 6 | 无横向溢出 | 1440/1264 | ✅ 通过 | `documentElement.scrollWidth - innerWidth = 0` |
| 7 | 右栏 4 个 tab 文案 | 1440 | ✅ 通过 | `列表 / 批准 / 身份 / 活动` |
| 8 | 头部搜索按钮存在且可见 | 1440/1264 | ✅ 通过 | `.chat-pill--search` 可见，`aria-label="搜索"` |
| 9 | 设置面板全屏 | 1440 | ✅ 通过 | `.sheet-panel` `x=0,y=0,w=1440,h=1000`，`borderRadius=0px`，关闭按钮可见 |
| 10 | 设置面板全屏 | 1264 | ✅ 通过 | `.sheet-panel` `x=0,y=0,w=1264,h=1000`，`borderRadius=0px` |
| 11 | 连接器页标题/新文案 | 1440 | ✅ 通过 | 标题 `连接器`；面板标题 `系统连接器`、`我的连接器 · 仅对本账号生效`、`新增连接器`；`visible=true` |
| 12 | 连接器页旧文案已移除 | 1440 | ✅ 通过 | 页面文本不含 `本机 MCP 服务 / 所有账号 / （此账号）/ 我的 HTTPS 连接器` |
| 13 | 连接器页新文案 | 1264 | ✅ 通过 | 标题 `连接器`；文本含 `系统连接器` 与 `我的连接器 · 仅对本账号生效` |
| 14 | 设置切换语言后全屏重开 | 1440 | ✅ 通过 | 英文设置页标题 `Settings`，sheet 重新打开 |

截图：[home-1440](.lead-chrome-test/v89-ui-home-1440.png)、[settings-1440](.lead-chrome-test/v89-ui-settings-1440.png)、[connectors-1440](.lead-chrome-test/v89-ui-connectors-1440.png)、[home-1264](.lead-chrome-test/v89-ui-home-1264.png)、[settings-1264](.lead-chrome-test/v89-ui-settings-1264.png)、[connectors-1264](.lead-chrome-test/v89-ui-connectors-1264.png)。

### 2. ⌘K / Ctrl+K 搜索（1440 + 1264，含 mio 资料）

| # | 检查项 | 结果 | 证据 |
|---|--------|------|------|
| 1 | **Ctrl+K** 打开搜索面板 | ✅ 通过 | CDP 真实按键；`.search-palette-layer.is-open` |
| 2 | 空查询显示“最近会话 / 常用命令” | ✅ 通过 | sections `最近会话 · 1 \| 常用命令 · 4`；选项 `主会话、新建会话、打开设置、媒体库、切换账号` |
| 3 | 会话**正文片段**命中 + 高亮 | ✅ 通过 | 输入 `V89-UI-OK` → 会话命中 `主会话`，片段 `V89-UI-OK 请用一句话说明今天适合做什么，并在结尾写上 V89-UI-OK。`，`<mark>` 数 1 |
| 4 | 片段带角色/时间 meta | ✅ 通过 | meta `你 · 刚刚` |
| 5 | 会话**标题**命中标注 | ✅ 通过 | 输入 `主会话` → `主会话 :: 标题匹配 · 主会话 · 不可删除` |
| 6 | 命令/页面命中 | ✅ 通过 | 输入 `打开` → `页面与命令`：`打开设置 \| 打开活动与任务 \| 打开浏览器` |
| 7 | **↑↓** 移动活动项 | ✅ 通过 | `aria-activedescendant`: `search-palette-option-0 → -1 → -0`，`aria-selected` 同步 |
| 8 | **Esc** 关闭并恢复焦点 | ✅ 通过 | 面板关闭，焦点回到 `composer__input` |
| 9 | **Enter** 执行命令 | ✅ 通过 | 输入 `设置` → Enter 打开设置 sheet（标题 `设置`）且面板关闭 |
| 10 | **Cmd+K**（metaKey） | ✅ 通过 | 合成 `KeyboardEvent{key:'k',metaKey:true}` → 面板打开 |
| 11 | 头部搜索按钮打开面板 | ✅ 通过 | 点击 `.chat-pill--search` → 面板打开 |
| 12 | 抽屉无重复搜索 UI | ✅ 通过 | `.drawer-panel` 内 `input[type=search]` 0 个、`.drawer-foot__btn` 仅 `设置 / 新建会话`、无“搜索会话/搜索资料/搜索页面”文案 |
| 13 | 抽屉仅 1 个“搜索”导航项 + 头部仅 1 个搜索按钮 | ✅ 通过 | `searchNav=1`，`headerSearchButtons=1` |
| 14 | 抽屉“搜索”项：先关抽屉再开面板 | ✅ 通过 | 点击后 `palette=true`，`drawer-layer.is-open=false` |
| 15 | 1264 下 Ctrl+K 结果/面板不溢出 | ✅ 通过 | 结果含用户消息+助手回复片段；palette `x=292,y=90,w=680,h=387.86`，`vw=1264`，`overflowX=0` |
| 16 | **资料**分组（mio） | ✅ 通过 | 输入 `example` → sections `资料 · 4`；标题/片段/来源 meta `媒体库` 齐全（例：`用浏览器打开 https://example.com 并读出页面上的一句话`） |

截图：[search-1440](.lead-chrome-test/v89-ui-search-1440.png)、[search-1264](.lead-chrome-test/v89-ui-search-1264.png)、[search-knowledge-1440](.lead-chrome-test/v89-ui-search-knowledge-1440.png)。

### 3. 任务轨迹（右栏活动面板）

| # | 检查项 | 结果 | 证据 |
|---|--------|------|------|
| 1 | 任务卡出现且带「查看轨迹」 | ✅ 通过 | 右栏 `.activity-card__trace-btn` 文本 `查看轨迹`；任务标题 `V89-UI-OK 请用一句话…` |
| 2 | 点击后渲染 spans + 5 项 metrics | ✅ 通过 | 任务 1（done）`spans=9`；metrics `LLM 回合=1、工具调用=0、失败数=0、耗时=7.33 s、Tokens=16575`；状态 `已完成` |
| 3 | spans 名称/状态/深度 | ✅ 通过 | `task.start:ok:d0 \| task.finish:ok:d1 \| agent.phase:ok:d1 \| … \| chat.message:ok:d1` |
| 4 | **加载态** | ✅ 通过 | CDP Fetch 暂停请求：`task-trace--loading`，文案 `正在加载任务轨迹…` |
| 5 | **错误态 + 重试** | ✅ 通过 | `Fetch.failRequest` 后：`task-trace--error`，`轨迹加载失败` + `轨迹加载失败：无法连接网关… · NETWORK_ERROR` + 「重试」按钮 |
| 6 | 重试恢复 | ✅ 通过 | 点重试后重新渲染 `spans=9` 的轨迹 |
| 7 | **空态** | ✅ 通过 | 拦截并返回 `{ok:true}`：`task-trace--empty`，`暂无轨迹` + `该任务还没有可显示的轨迹数据。` |
| 8 | 取消任务（真实 API 取消） | ✅ 通过 | 任务 2 经 composer 创建，`POST /api/mirror/agent/cancel` → `status=cancelled` |
| 9 | **失败归因**渲染 | ✅ 通过 | 取消任务轨迹：`status=cancelled`，`spans=4`；失败归因 `类别 用户/策略`（`data-category="policy-user"`）、`错误码 ABORTED`、`错误信息 ABORTED` |
| 10 | 失败轨迹仍有 spans + metrics | ✅ 通过 | `spans=4`，metrics 5 项（耗时 87 ms、Tokens 0 等） |
| 11 | 1264 下轨迹面板渲染 + 不溢出 | ✅ 通过 | `spans=10`，`.task-trace scrollWidth/clientWidth = 199/199`，无横向滚动 |

截图：[trace-1440](.lead-chrome-test/v89-ui-trace-1440.png)、[trace-error-1440](.lead-chrome-test/v89-ui-trace-error-1440.png)、[trace-failure-1440](.lead-chrome-test/v89-ui-trace-failure-1440.png)、[trace-1264](.lead-chrome-test/v89-ui-trace-1264.png)。

### 4. 语言切换（zh ↔ en，带真实会话/回执/轨迹）

| # | 检查项 | 结果 | 证据 |
|---|--------|------|------|
| 1 | 设置里切 English → 主要界面英文 | ✅ 通过 | sheet 标题 `Settings`，`<html lang="en">`；rail `Chat/Search/Connectors/...`；头部搜索 `Search`；发送按钮 `Send message`；右栏 tab `List/Approvals/Identity/Activity`；composer placeholder 不含中文 |
| 2 | 语言选择持久化 | ✅ 通过 | `localStorage["mioagent.ui.locale.v1"]="en"`，设置下拉值 `en` |
| 3 | 连接器页英文 | ✅ 通过 | `Connectors` / `System connectors` / `My connectors · this account only` |
| 4 | 刷新后保持英文 | ✅ 通过 | reload 后 `lang=en`，rail `Chat/Settings`，搜索 `Search`，回答与回执仍在（`hasAnswer=true, receipt=true`） |
| 5 | 刷新后设置页仍为英文 | ✅ 通过 | 重新打开设置标题 `Settings` |
| 6 | 切回中文 | ✅ 通过 | sheet 标题 `设置`，`lang=zh-CN` |
| 7 | 刷新后保持中文 | ✅ 通过 | `lang=zh-CN`，rail `聊天/设置`，搜索 `搜索`，`locale=zh`，回答与回执仍在 |
| 8 | 切换/重渲染无 console error | ✅ 通过 | 两次切换 + 两次 reload 未产生新的未解释 console error；`unexpectedConsole=[]` |

截图：[settings-en-1440](.lead-chrome-test/v89-ui-settings-en-1440.png)。

### 5. 审批卡 / 沙盒

| # | 检查项 | 结果 | 证据 |
|---|--------|------|------|
| 1 | 触发 `sandbox.request`（按任务允许的直接 API 方式） | ✅ 通过 | `POST /api/mirror/sandbox/request` → 201，`requestId=f51f8a0c-…`；广播到当前会话控制通道 |
| 2 | 审批卡出现且恰为三按钮 | ✅ 通过 | 按钮文本 `拒绝 \| 仅此一次 \| 一直允许`（3 个） |
| 3 | 卡片信息完整 | ✅ 通过 | 标题 `MioAgent 想打开浏览器沙盒`；原因 `V89 界面验证：审批卡三按钮与批准流程`；meta `任务 v89-ui-s`、`目标站点：example.com`、`有效期 5 分钟`、`授权范围：仅此一次 / 本对话`、`批准后才启动真实 Chromium`；状态 `等待你的决定…` |
| 4 | approve 流程（仅此一次） | ✅ 通过 | 点击后 `POST /api/mirror/sandbox/<id>/approve` 200；`GET /api/mirror/sandbox/<id>` 返回 `status="approved"`；卡片结算并从流中移除 |
| 5 | 无待 acquire 的原始 API 触发路径的副作用 | ⚠️ 发现 F1 | 约 3 秒后 toast `沙盒已批准，但获取会话凭证失败：会话凭证尚未就绪` + 未捕获异常 `Error: 会话凭证尚未就绪 at app.js:2621:21`（见 F1；真实 acquire 流程会创建浏览器会话并返回凭证） |

截图：[sandbox-card-1440](.lead-chrome-test/v89-ui-sandbox-card-1440.png)（三按钮、任务/站点/有效期/授权范围清晰可见）。

### 6. 回执验证（proof）

| # | 检查项 | 结果 | 证据 |
|---|--------|------|------|
| 1 | 回答下方回执卡 + 「验证回执」按钮（无需刷新） | ✅ 通过 | `.receipt-card-slot[data-task-id=…]` 内 `receipt-card--success`，proof 按钮存在；live 渲染回答与回执卡（无 reload） |
| 2 | 点「验证回执」→ 验证通过 | ✅ 通过 | 初始 `哈希链 + Ed25519 签名，可离线独立校验` → `验证通过：哈希链完整、Ed25519 签名有效 · root d8f1fc20ac595047…`（`data-status="valid"`） |
| 3 | 请求链路 | ✅ 通过 | `GET /api/mirror/receipts/17af76fe46bf/proof` 200，`POST /api/mirror/proof/verify` 200 |

截图：[receipt-verified-1440](.lead-chrome-test/v89-ui-receipt-verified-1440.png)。

### 7. Artifact 下载

| # | 检查项 | 结果 | 证据 |
|---|--------|------|------|
| 1 | 交付物列表渲染在 agent 气泡下 | ✅ 通过 | 种子会话 `v82r1hb01 / conv-v82-r1-hb01`；`.artifact-strip` 位于 `.msg--agent > .msg__body`；卡片 `server-status.txt`，`文档 · 4.8 KB`，有下载按钮 |
| 2 | 点下载触发带身份头的 fetch | ✅ 通过 | `fetch('/api/mirror/artifacts/download?path=server-status.txt')` → 200；请求头 `X-User-Id: v82r1hb01`、`X-Tenant-Id: default`、`X-Conversation-Id: conv-v82-r1-hb01` |
| 3 | 响应转为 Blob 并触发 `<a download>` | ✅ 通过 | `URL.createObjectURL` 记录：`blob:http://127.0.0.1:8790/…`，size 4958，type `text/plain; charset=utf-8`；`HTMLAnchorElement.click()` 记录 `download="server-status.txt"`、`href=blob:…` |
| 4 | 关于 token | ⚠️ 未覆盖该分支 | 本次登录门 off 且没有已设密码账号，`X-Session-Token` 不存在（见“未覆盖”）；`identity.headers()` 在存在 token 时会附加该头，v87 的 fetch+Blob 路径已验证 |

截图：[artifact-1440](.lead-chrome-test/v89-ui-artifact-1440.png)。

---

## 发现的问题

### F1（低-中，健壮性）原始 API 触发的 sandbox approve 在无凭证时产生未捕获 Promise rejection

- **复现**：新用户页面 → `POST /api/mirror/sandbox/request`（带当前 `conversationId`、任意 `taskId`、`url:"https://example.com"`）→ 审批卡出现 → 点「仅此一次」。
- **现象**：approve 接口 200、请求状态 `approved`、卡片正常移除；约 3 秒后 toast `沙盒已批准，但获取会话凭证失败：会话凭证尚未就绪`，同时页面出现未捕获异常：
  `Error: 会话凭证尚未就绪 at http://127.0.0.1:8790/js/app.js:2621:21`
- **原因分析**：该请求没有 park 的 `sandbox.acquire`，因此永远不会产生浏览器会话/凭证；`resolveSandboxReadyCredentials()` 重试 4 次后 throw。`onSandboxReady()` 用 `void resolveSandboxReadyCredentials(requestId)` 调用；当同一 requestId 的第二次 `sandbox.ready`（控制通道/扇出/会话通道去重后仍可能重复）命中 `if (sandboxReadyResolutions.has(id)) return sandboxReadyResolutions.get(id)` 时，返回的是原始 in-flight Promise，没有 catch，于是成为 unhandled rejection。
- **涉及文件（猜测）**：`web/js/app.js:2591`（早返回共享 Promise）、`web/js/app.js:2621`（throw）、`web/js/app.js:2660`（`void` 调用）。建议在早返回分支返回 `pending.catch(() => null)`，或在 `onSandboxReady` 的调用处补 `.catch(() => {})`。
- **说明**：这是测试用原始 API 触发的边界路径；真实任务会 park acquire 并返回凭证，通常不会出现该异常。但凭证获取失败/超时或重复 ready 事件竞态时，此问题会在真实流程中表现为 unhandled rejection。

### F2（低，界面冗余）失败归因里同一错误码显示两次

- **复现**：取消一个任务 → 右栏任务卡点「查看轨迹」。
- **现象**：失败归因区域出现 `错误码 ABORTED` 两行（随后 `错误信息 ABORTED`）。证据：`details=["类别用户/策略","错误码ABORTED","错误码ABORTED","错误信息ABORTED"]`，见 [trace-failure-1440](.lead-chrome-test/v89-ui-trace-failure-1440.png)。
- **原因分析**：`failureAttribution.evidence.errorCode` 渲染一行（`task-trace.js:341-342`），`trace.error.code` 又渲染一行（`task-trace.js:353`）；取消任务的两者同为 `ABORTED`。
- **涉及文件（猜测）**：`web/js/components/task-trace.js` 的 `failureSection()`（约 312–370 行）。建议当 `error.code === attribution.evidence.errorCode` 时只渲染一次，或把后者标为“任务错误码”。

### F3（低，既有文案）在线状态下任务出错/取消，右栏状态显示“连接错误”

- **复现**：在线时取消一个任务（或任何 agent 错误），不刷新，观察右栏顶部状态。
- **现象**：头部显示 `发生错误`，右栏状态变红显示 `连接错误`（`Connection error`），而连接实际正常；刷新后状态回到 `空闲中`。见 [trace-failure-1440](.lead-chrome-test/v89-ui-trace-failure-1440.png) 右上状态。
- **原因分析**：`activity-page.js:285` 把 `state.agentPhase === 'error'` 与 `connection === 'offline'` 合并为 `t('header.error')`，而该 key 的中英文是 `连接错误 / Connection error`。
- **涉及文件（猜测）**：`web/js/components/activity-page.js:285`（及 296–299 的 `is-error` 切换）；`web/js/i18n.js` 的 `header.error`。建议给“agent 错误”单独文案（如“任务失败/执行出错”），只在 `connection === 'offline'` 时显示“连接错误”。**该问题不是 v87–v88 新引入的**，是本次真实页面暴露的既有状态标签问题。

### F4（低，既有 i18n 小缺口）右栏任务卡正文显示原始英文状态 `done / cancelled / error`

- **复现**：完成任务或取消任务后查看右栏任务列表卡片正文（中文界面）。
- **现象**：卡片正文显示 `done`、`cancelled`、`error` 等原始服务端状态；而轨迹面板里同一状态已本地化为 `已完成/已取消/失败`。见 [home-1264](.lead-chrome-test/v89-ui-home-1264.png) 与 [trace-failure-1440](.lead-chrome-test/v89-ui-trace-failure-1440.png)。
- **原因分析**：`activity-page.js:43` 对非 queued 状态直接使用 `task.status`，没有走 `trace.status.*` / `activity.status.*` 翻译。
- **涉及文件（猜测）**：`web/js/components/activity-page.js:43`；可用的 `trace.status.done/cancelled/error/...` key 已在 `i18n.js` 中。**不是 v87–v88 新引入的**。

---

## 未覆盖 / 限制

1. **artifact 下载的 `X-Session-Token` 分支**：登录门默认 off，`mirror-gateway/.data/accounts.json` 不存在（无已设密码账号），因此没有真实会话 token。本次验证了 fetch+Blob+anchor 与 `X-User-Id / X-Tenant-Id / X-Conversation-Id` 身份头；未在“已设密码并登录”的账号上实测 `X-Session-Token` 头。代码路径（`api-client.js` 的 `downloadArtifact` 用 `identity.headers()`）已通过 v87 回归测试覆盖，但本次真实页面未触发 token 非空分支。
2. **真实浏览器任务的审批流程**：按任务允许，本次用 `POST /api/mirror/sandbox/request` 直接触发，未走模型调用 `browser_session_open` → park acquire → approve → 启动 Chromium 的完整链路；因此“批准后真实 Chromium 启动/凭证解析成功”的路径未在本次实测（v75 的历史真实浏览器任务测试覆盖过该路径）。F1 是原始 API 触发路径的副作用。
3. **抽屉的视觉检查**：1440/1264 属于桌面断点（≥1100），抽屉不可见，使用左栏；抽屉去重以 DOM 检查完成（无搜索输入、无底部搜索按钮、单搜索导航、点击导航先关抽屉再开面板），未在 <1100 宽度做视觉截图。若需可补 900px 视口用例。
4. **轨迹错误/空态为测试注入**：通过 CDP `Fetch` 拦截请求失败/返回 `{ok:true}` 得到；真实服务端 500/404（例如未知 taskId）没有从 UI 触发验证。
5. **搜索**：会话正文/标题/命令/资料分组与键盘操作均已验证；未验证在搜索结果上按 Enter 跳转到会话并高亮匹配消息的完整路径（v85 离线测试覆盖）。资料分组使用 `mio` 的账号级知识库；新用户无资料，空资料组不显示。
6. **1264 宽度**：覆盖了首页推挤、设置全屏、连接器、Ctrl+K 面板、轨迹面板；未在 1264 重复回执验证、artifact 下载与 mio 资料搜索（这些在 1440 完成）。
7. **并发**：验证期间网关同时被其他子代理的 eval/任务使用（日志中可见 v89victimrt* 等并发任务），任务耗时/指标可能受影响；本次未重启网关、未改产品代码。
8. **语言默认值**：无存储时按 `navigator.language` 决定（en-US 环境默认英文）。这是产品设计；本次为了验证中文主界面在测量前固定为 zh，随后再测切换与持久化。

---

## 关键证据文件

| 文件 | 内容 |
|------|------|
| `.lead-chrome-test/v89-ui-verify.mjs` | 可重复运行的 CDP 验证脚本（零依赖） |
| `.lead-chrome-test/v89-ui-verify.log` | 完整运行日志（86 行 PASS） |
| `.lead-chrome-test/v89-ui-verify-result.log` | JSON 原始证据（checks、metrics、API 日志、异常/console/network 记录） |
| `.lead-chrome-test/v89-ui-home-1440.png` | 首页：左栏/顶栏/右栏推挤（1440） |
| `.lead-chrome-test/v89-ui-settings-1440.png` | 设置全屏（中文，1440） |
| `.lead-chrome-test/v89-ui-connectors-1440.png` | 连接器新文案（1440） |
| `.lead-chrome-test/v89-ui-search-1440.png` | Ctrl+K：会话正文片段 + 高亮 + 资料加载中 |
| `.lead-chrome-test/v89-ui-trace-1440.png` | 任务轨迹：metrics + 步骤时间线（1440） |
| `.lead-chrome-test/v89-ui-trace-error-1440.png` | 轨迹加载失败 + 重试 |
| `.lead-chrome-test/v89-ui-trace-failure-1440.png` | 取消任务的失败归因（含 F2/F3 证据） |
| `.lead-chrome-test/v89-ui-receipt-verified-1440.png` | 回执验证通过 + root hash |
| `.lead-chrome-test/v89-ui-sandbox-card-1440.png` | 审批卡三按钮（拒绝/仅此一次/一直允许） |
| `.lead-chrome-test/v89-ui-settings-en-1440.png` | 英文设置页（含 F1 的凭证失败 toast） |
| `.lead-chrome-test/v89-ui-home-1264.png` | 1264 首页推挤 |
| `.lead-chrome-test/v89-ui-settings-1264.png` | 1264 设置全屏 |
| `.lead-chrome-test/v89-ui-connectors-1264.png` | 1264 连接器 |
| `.lead-chrome-test/v89-ui-search-1264.png` | 1264 搜索面板 |
| `.lead-chrome-test/v89-ui-trace-1264.png` | 1264 轨迹面板 |
| `.lead-chrome-test/v89-ui-artifact-1440.png` | 交付物卡片 + 下载按钮 |
| `.lead-chrome-test/v89-ui-search-knowledge-1440.png` | mio 的“资料”分组命中 |
