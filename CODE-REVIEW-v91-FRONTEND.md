# 前端代码审查 — v91（v80–v91 前端改动，含 v91-ui-fixes）

**一行总结**：v80–v90 新增的搜索面板、任务轨迹、回执 proof、登录/设密码/artifact 下载主路径整体实现扎实（无 `innerHTML`/`eval`，token 仅在 sessionStorage，搜索与轨迹都有 seq 防竞态，401 每次请求最多重试一次、无死循环，V89 的 F1–F4 已在 `f167479` 修复）；剩余问题集中在**搜索面板与登录 sheet 的 z-index 层级（P1）**、**新代码 i18n 未收口**、**轨迹静默截断/不刷新**，以及若干键盘/ARIA、proof 回退与可维护性缺口。

> 审查快照：2026-12-20 18:15 +08:00，HEAD `f167479`（含 v91-ui-fixes）。只读审查，未修改产品代码/测试；行号均为该快照。v91-ui-fixes 已提交，V89 的 F1–F4 均已进入 HEAD。

## 范围与方法

- 代码范围：`web/js/components/{search-palette,task-trace,activity-page,drawer,muse-header,receipt-card,sandbox-card,context-lens,plan-review,ask-user-card,artifact-strip,grader-card,browser-viewport}.js`、`web/js/app.js`、`web/js/net/api-client.js`、`web/js/i18n.js`、`web/css/v74-*.css`、`v85-search.css`、`v88-trace.css`、`web/index.html`。
- 方法：
  - `git diff 0e7c8b0..HEAD -- web/` 对照 v79→HEAD（v80–v91）改动；`git show f167479` 核对 v91 修复。
  - 全量静态扫描 `web/js/**/*.js`：`innerHTML/outerHTML/insertAdjacentHTML/eval/new Function`、`console.*`、`token/sessionToken`、未处理 Promise（`void`/`.then`）。
  - 自动化 i18n 扫描：解析 `ZH`/`EN` 表，扫描所有 `t('…')` 与 key-like 字符串、动态模板、占位符；`node --check` 检查全部范围内 JS 文件（全部通过）。
  - 对照 `V89-UI-VERIFY.md` 的 F1–F4 与 `.lead-chrome-test/v91-ui-fixes-test.mjs` 的断言；**未运行**真实浏览器/E2E 测试（只读审查）。

## P0

未发现 P0（未发现可被回执/搜索结果内容直接触发的 XSS、token 泄漏、登录重试死循环或数据破坏）。

## P1

### P1-1 搜索面板 z-index 200 盖住登录/设密码 sheet 与 toast：登录门开启时 401 引导被遮住

- **现象**：搜索面板挂载在 `<body>`，`.search-palette-layer { position: fixed; inset: 0; z-index: 200 }`；登录/设密码 sheet 在 `#app` 内由 `.sheet-slot { z-index: var(--z-sheet) }` 渲染，`--z-sheet: 60`；toast 为 `--z-toast: 95`。当搜索面板打开且知识搜索触发 `api.searchKnowledge` 返回 401 `LOGIN_REQUIRED`/`SET_PASSWORD_REQUIRED` 时，`app.js` 的 api 代理会弹出登录/设密码 sheet，但 sheet 位于面板和全屏遮罩之下，用户看不到输入框；知识区停在“搜索资料中…”等待 prompt Promise，直到用户先按 Esc/点遮罩关闭面板才看到 sheet。toast 同样被遮罩压暗。
- **证据**：
  - `web/css/v85-search.css:6-14`（`z-index: 200`）、`web/css/tokens.css:103-109`（`--z-drawer: 50`、`--z-sheet: 60`、`--z-toast: 95`）、`web/css/layout.css:207-218`（`.sheet-slot` 使用 `--z-sheet`）
  - `web/js/components/search-palette.js:445-466`（面板打开期间调用 `api.searchKnowledge`）、`:969-1012`（`open()` 挂载/显示）
  - `web/js/app.js:470-497`（401 代理调用 `promptLogin`/`promptSetPassword`）、`:1023`/`:1123`（`sheet.show` 弹登录/设密码）
- **影响**：开启 `MIRROR_REQUIRE_LOGIN` 的部署中，从搜索面板触发的登录/设密码流程不可见、不可操作；搜索资料请求悬挂，用户可能误以为卡死。toast 反馈也被遮挡。
- **修复建议**：把面板层级纳入 token 体系（如新增 `--z-palette`，放在 `--z-drawer` 与 `--z-sheet` 之间，确保 sheet/toast 永远在面板之上；或 `openSearchPalette` 在 401 前先关闭面板）。不要用硬编码 200 压过所有浮层。若产品要求搜索面板盖住设置 sheet，则至少让登录/设密码 sheet 在打开时提升到面板之上。
- **验证方法**：mock 401 或在 `MIRROR_REQUIRE_LOGIN=1` 下打开搜索面板、输入会命中知识库的查询；断言 `.sheet-layer.is-open` 在面板之上可输入密码、搜索请求在登录后继续；在面板打开时触发 toast，断言可见。

## P2

### P2-1 新代码 i18n 未收口：PDF 上传、认证/沙盒提示与脚本审批卡仍有硬编码中文

- **现象**：key 体系本身一致（见下方扫描），但以下 v80–v91 新路径和范围内组件仍直接输出中文，英文界面会显示中文：
  - v83 PDF 上传结果 toast：`web/js/app.js:6141-6149`（抽取成功/未安装 pdftotext/空文本/抽取失败/普通上传）。
  - v87 登录/设密码“回应不完整”错误：`web/js/app.js:1057`、`:1170`（会经 `describeApiError` 显示在 sheet 中）。
  - v91 沙盒凭证失败提示：`web/js/app.js:2673`、`:2701-2702`。
  - v79 脚本沙盒/联网审批卡（v86 i18n 清扫遗漏，范围内）：`web/js/components/sandbox-card.js:60-61, 92-94, 101-105, 166-171, 177-178, 187, 194-195, 204-237, 330-378, 444-456`（标题、默认原因、网络范围、代码预览、限制、作用域说明、状态文案等均为中文；按钮与少量提示已走 `t()`）。
- **证据**：上述行号；`web/js/i18n.js` 已有 `sandbox.*`/`settings.*` 但未覆盖这些字符串。
- **影响**：英文模式下脚本审批卡几乎整卡中文；PDF 上传反馈与认证错误提示语言不一致，v86“剩余组件 i18n”并未完全覆盖。
- **修复建议**：新增 `sandbox.script.*`、`app.upload.pdf.*`、`auth.invalidResponse` 等 key，zh/en 同步；脚本详情/限制用 `t(key, { n, mode })` 组装。保留搜索关键词与 `context-lens` 的中文解析映射（它们不是 UI 文案）。
- **验证方法**：切到 English，分别触发 PDF 上传各状态、脚本沙盒/联网审批、登录响应缺 token；断言 toast/DOM 不含 CJK。增加静态检查：组件源码除注释、正则、搜索关键词映射外不得含中文。

### P2-2 任务轨迹静默截断在 200 个 span，且 metrics 回退值基于截断后的列表

- **现象**：`MAX_SPANS = 200`，`traceSpans()` 在取满 200 后直接停止；界面计数用 `spans.length`，没有任何“已截断/显示前 200 条”提示。服务端 `maxSpansPerTrace` 为 2000。若服务端未给 `metrics.toolErrors`/`totalDurationMs`，前端回退计算（失败数、耗时）也只覆盖前 200 条。
- **证据**：`web/js/components/task-trace.js:13`（`MAX_SPANS = 200`）、`:160-168`（截断循环）、`:267-271`（基于截断 spans 的回退 metrics）、`:445-455`（计数显示）；`mirror-gateway/observability/store.js:41`（后端上限 2000）。
- **影响**：长任务（工具调用多、grader 多步）的轨迹会少显示大量 span，可能看不到失败步骤；计数“200 条”误导用户；回退指标不完整。
- **修复建议**：至少显示“显示前 200 / 共 N 条”（服务端返回 total 或前端用原始 `trace.spans.length`）；或把前端上限调到与服务端一致/分页加载；metrics 始终优先服务端值，回退时注明来源。
- **验证方法**：构造 250/2500 条 span 的 fixture，断言出现截断提示且计数为总数；构造缺失 `metrics.toolErrors` 的 250 条含错 span，断言失败数不被静默少算。

### P2-3 任务轨迹只在打开时拉取一次：运行中的任务不会刷新

- **现象**：`createTaskTracePanel` 的 `load()` 只调用一次 `api.getTaskTrace(taskId)`，之后没有轮询、没有订阅任务/agent 状态变化、没有手动刷新按钮。用户对运行中的任务点“查看轨迹”后，面板停留在当时快照（可能仍是 running）；任务完成/失败后不会更新，必须关闭再打开。
- **证据**：`web/js/components/task-trace.js:663-694`（单次 `load`）；`web/js/components/activity-page.js:230-246`（打开时 `void tracePanel.load()`，无后续刷新）；`activity-page.js:397-399` 仅重挂载同一个 host。
- **影响**：轨迹面板对运行中任务不可作为实时观测；失败/完成后的最终 spans、metrics、failure attribution 看不到，除非用户手动重开。
- **修复建议**：当 trace 状态仍为 running（或关联 task 仍在 live）时按退避间隔轮询/在任务终态事件后触发一次 refresh；增加显式刷新按钮；`destroy()`/切换任务时停止定时器与在途请求（可配 AbortController）。终态后停止轮询。
- **验证方法**：对运行中任务打开轨迹，完成任务后断言面板自动出现最终 spans/metrics/failure；关闭/切换后断言无继续轮询。

### P2-4 proof 验证结果判定放宽；回退身份头与主路径不一致且绕过 401 引导

- **现象**：
  1. `runReceiptProof()` 的判定为 `result.valid === true || (result.valid === undefined && result.ok === true)`。当前网关 verify 一定返回 `valid`（`mirror-gateway/server.js:8956-8963`），所以今天不会被利用；但任何只返回 `{ok:true}` 的宿主/旧服务/代理都会让 UI 显示“验证通过”，即使没有真正的 `valid` 结论。
  2. 当宿主没有提供 `api.getProof`/`api.verifyProof` 时，`receipt-card` 走 `proofFetchJson` 回退：直接读 `localStorage` 的 user/tenant 与 `sessionStorage` 的 token 拼头，且 token 放在 `Authorization: Bearer` 而不是主路径的 `X-Session-Token`，不带 `X-Conversation-Id`，也不经过 app 的 401 登录引导。app.js 正常会给 `ctx.api`（`api-client.js:779-785` 经代理），所以该回退在生产路径基本是死代码，但仍是第二套身份实现。
- **证据**：`web/js/components/receipt-card.js:1423-1465`（`proofIdentityHeaders`/`proofFetchJson`）、`:1568-1595`（尤其 `:1591` 判定）；`web/js/net/api-client.js:775-785`（getProof/verifyProof 走 request）；`web/js/state/identity.js:145-153`（唯一正确头来源）；`mirror-gateway/server.js:8956-8963`（服务端返回 valid）。
- **影响**：当前主路径不能通过回执内容伪造“验证通过”（判定只来自 verify 响应，rootHash 仅显示）；但回退路径可能误报通过或在登录门下设密码/登录场景下直接报错而不弹登录。两套头逻辑已出现差异，后续容易漂移。
- **修复建议**：客户端严格要求 `result.valid === true`；删除或改造 `proofIdentityHeaders`，复用 `identity.headers()`/`api.request`（或由宿主注入 request 函数），回退路径也接 401 引导；`rootHash` 缺失时不要用 `proof.rootHash` 冒充 verify 返回的根（可标为“未提供”）。
- **验证方法**：单测 verify 返回 `{ok:true}`/`{valid:false}`/`{}` 均不得显示通过；在无 api 回退下 mock 401，断言触发登录而不是只显示失败；断言请求头与 `identity.headers()` 完全一致。

### P2-5 artifact 下载：5 分钟超时只覆盖响应头，blob 读取无上限；非 DOM 路径 objectURL 不回收

- **现象**：`downloadArtifact` 用 AbortController + 5 分钟定时器包住 `fetchImpl`，但 `finally { clearTimeout(timeout) }` 在 `fetch` 返回后立即执行，之后的 `await response.blob()` 不在超时/中止范围内。浏览器路径 `URL.createObjectURL` 后 60s revoke，但 `hasDocument` 为 false 且 `URL.createObjectURL` 可用时直接返回 objectUrl，没有 revoke；另外 `anchor.click()` 抛异常时 revoke 定时器也不会建立。
- **证据**：`web/js/net/api-client.js:600-667`（`:608-636` 超时与 blob 读取，`:641-666` objectURL/revoke）。
- **影响**：响应头到达后 body 卡住会让下载 Promise 长期悬挂、按钮无反馈；Node/非 DOM 调用方会泄漏 blob URL；异常路径同样泄漏。
- **修复建议**：把超时/abort 保持到 `response.blob()` 完成（或使用 `response.body` 流并受 signal 控制）；在 `finally` 中统一 revoke 非浏览器路径的 objectURL；`anchor.click()` 异常路径也保证 revoke；返回的下载结果可带 `{url, filename, size, revoke}` 让调用方管理。
- **验证方法**：mock fetch 返回已 resolve 的 Response 但 body 永不完成，断言在超时后 reject/abort；非 DOM 测试断言 `URL.revokeObjectURL` 被调用；模拟 `click()` 抛错断言仍 revoke。

### P2-6 活动页键盘/ARIA：初始 tab 全部 `aria-selected=false`；展开/收起轨迹丢失焦点

- **现象**：
  1. 四个 segment 按钮创建时都写死 `aria-selected: 'false'`，`activeSegment` 初始为 `'tasks'`，但只有 `setSegment()` 被点击时才同步 `aria-selected`；首次打开活动页时没有任何 tab 被标记选中。tab 也没有 `aria-controls`/`tabpanel` 与左右方向键切换。
  2. 点击“查看轨迹”调用 `toggleTrace()`，它创建面板后同步调用 `update()`；`update()` 会 `clear(content)` 并重建所有卡片，原来的按钮被移除，焦点落到 body。关闭轨迹同样重建；面板的关闭按钮也没有焦点恢复逻辑。
- **证据**：`web/js/components/activity-page.js:186`（初始 `aria-selected='false'`）、`:209`（`activeSegment='tasks'`）、`:249-261`（仅 `setSegment` 同步）、`:230-246`（toggleTrace）、`:349`（`clear(content)`）；`web/js/components/task-trace.js:202-214`（关闭按钮，无焦点管理）。
- **影响**：读屏器首次进入无法知道当前 tab；键盘用户打开/关闭轨迹后失去位置，需要重新 Tab 多次。
- **修复建议**：创建时按 `activeSegment` 设置 `aria-selected`，在 `update`/初始化时统一同步；为 tab 增加 `aria-controls`、`role=tabpanel` 与左右/Home/End 键，或退化为带 `aria-pressed` 的普通按钮组；轨迹开关使用 `data-focus-key`（`utils/dom.js` 已有 `captureFocusKey`/`restoreFocusKey`）或打开后聚焦关闭按钮、关闭后回到触发按钮。
- **验证方法**：初始 DOM 恰好一个 `[role=tab][aria-selected=true]`；键盘左右键切换；点击轨迹后 `document.activeElement` 在面板内，Esc/关闭后回到“查看轨迹”按钮。

### P2-7 搜索面板：结果定位依赖文本前缀（缺少 `data-message-id`）、本地索引有 1.2s 空窗、关闭按钮上按 Enter 会执行结果

- **现象**：
  1. `locateMessageNode` 优先查 `[data-message-id="…"]`，但 `chat-stream.messageNode()` 创建的 `.msg` 节点从未设置 `data-message-id`（也没有 dataset.messageId），所以该分支永远查不到，只能回退到 `.msg__bubble` 文本前缀匹配（80/24 字符）。Markdown 渲染后的 DOM 文本与原始 `message.text` 不一致（如 `**bold**`、代码块、附件）时匹配失败；重复文本会命中第一条，可能高亮错误气泡。V89 报告“未验证在搜索结果上按 Enter 跳转并高亮匹配消息”的完整路径。
  2. 搜索索引只读 `loadConversationState()`（localStorage 快照），且每次 `open()` 重置缓存；当前会话历史保存由 `scheduleHistorySave()` 延迟 1200ms。刚发送的消息在保存前搜不到。
  3. 键盘：全局 capture `keydown` 在 `key === 'Enter'` 且 `flat.length` 时直接 `preventDefault()` 并执行当前结果，即使焦点在 Tab 循环到的关闭按钮上；Enter 不会关闭面板，而是执行搜索结果。
- **证据**：`web/js/components/search-palette.js:96-127`（locate）、`:262-299`（索引只读快照）、`:995`（open 重置缓存）、`:934-959`（Enter/Tab）；`web/js/components/chat-stream.js:500-565`（messageNode 无 data-message-id）；`web/js/app.js:1513-1516`（1200ms 防抖保存）。
- **影响**：搜索结果打开会话后不一定能定位/高亮目标消息；刚发送的消息搜不到；键盘用户在关闭按钮上按 Enter 会意外跳转。
- **修复建议**：给 `.msg` 节点加 `dataset.messageId`（或复用 `data-focus-key` 体系），`locateMessageNode` 直接用 id；对当前会话优先合并 `state.messages` 或索引前 `flushConversationSave()`；索引可增量/按会话缓存；Enter 仅在 `event.target === input` 时执行结果，让按钮默认行为生效（或显式判断 closeBtn/retry 按钮）。
- **验证方法**：发送含 Markdown 的消息→搜索片段→打开结果，断言高亮的是对应 `[data-message-id]` 气泡；发送后立即搜索，断言能搜到；Tab 到关闭按钮按 Enter 断言关闭而非跳转。

### P2-8 死代码/死 i18n key：18 个 key、活动条目 `meta`、轨迹 `title` 参数

- **现象**：
  1. 18 个 zh/en key 在 `web/js` 中没有任何引用（含动态模板之外的）：`common.confirm`、`common.edit`、`nav.mainConversation`、`composer.plan`、`timeline.running`、`timeline.tool.other`、`timeline.retry`、`timeline.staleText`、`activity.queuedHint`、`library.loading`、`ideas.cat.budget`、`drawer.search`、`drawer.searchTitle`、`drawer.noMatches`、`app.accountManage`、`app.mainConversation`、`app.unnamedConversation`、`app.noApprovalScopes`。其中 `activity.queuedHint` 是 v91 F4 改用 `activity.taskStatus.queued` 后新变成死 key；`drawer.search*` 是 v85 删除抽屉搜索后遗留。
  2. `entriesFor()` 为每个活动条目构造 `meta`（含 `formatRelative`/`formatClock`），但 `cardNode()` 只读 `icon/title/body/ts/taskId`，从不渲染 `meta`。
  3. `activity-page` 给 `createTaskTracePanel` 传 `title`，`task-trace` 的 `opts.title` 从未读取。
- **证据**：`web/js/i18n.js:19, 24, 48, 125, 207, 229, 238, 254, 438, 589, 723, 800, 808, 812, 876-878, 881`（EN 对应 `1426, 1431, 1455, 1533, 1615, 1637, 1646, 1662, 1849, 2001, 2137, 2218, 2226, 2230, 2295-2297, 2300`）；`web/js/components/activity-page.js:69, 80, 91, 101, 112, 125` 与 `:263-297`；`web/js/components/task-trace.js:607-610`、`web/js/components/activity-page.js:239-242`。
- **影响**：翻译表与代码漂移、评审噪音；活动页每次更新多做无用的相对时间/时钟格式化。
- **修复建议**：删除未用 key（或重新接入）；移除 `meta` 或实际渲染它；删除 `opts.title` 或使用它做面板标题。把 i18n 未用 key 扫描加入 CI。
- **验证方法**：运行本次同样的 key-like 字符串扫描，确认未用 key 为 0（排除动态 `activity.${group}`）；`grep -n "entry.meta\|opts.title"` 无结果。

### P2-9 `app.js` 持续膨胀（6521 行/238KB），认证 sheet 与身份头逻辑重复

- **现象**：`web/js/app.js` 已 6521 行；`promptLogin()` 与 `promptSetPassword()` 两套近 100 行的 sheet 构造/校验/错误处理几乎重复；`api` 401 代理、sandbox 凭证恢复、search palette 挂载、PDF 上传提示都堆在入口文件。身份头拼装在 `api-client.downloadArtifact` 与 `receipt-card.proofIdentityHeaders` 各有一份（见 P2-4）。
- **证据**：`wc -l web/js/app.js` = 6521；`web/js/app.js:1023-1104`（promptLogin）、`:1123-1233`（promptSetPassword）、`:470-497`（代理）；`web/js/net/api-client.js:602-607` 与 `web/js/components/receipt-card.js:1431-1444`。
- **影响**：每次改动认证/下载/搜索都要在大文件里定位；重复实现已经出现头字段差异；回归面扩大。
- **修复建议**：抽出 `auth-sheet.js`（登录/设密码共用表单与 single-flight 包装）、`identity.headers` 作为唯一头构造器；sandbox 凭证恢复可放独立模块；保持 `app.js` 只做编排。
- **验证方法**：抽出后 `node --check` + 现有 `v87-auth-test`/`v91-ui-fixes-test` 通过；grep 身份头构造只剩一处。

## 与 `V89-UI-VERIFY.md` 的 4 个发现对照

| 发现 | 状态（HEAD f167479） | 证据 |
|---|---|---|
| **F1** 原始 API 触发的 sandbox approve 产生未捕获 Promise rejection | **已修复** | `web/js/app.js:2634-2716`：共享 `handled` Promise 永不 reject；`:2738` 调用处 `.catch(() => null)`；`:5908` `resolveSandboxReady` 也包 catch；`:498-533` 本地审批标记，只有本页审批的真实查询失败才 toast。回归测试 `.lead-chrome-test/v91-ui-fixes-test.mjs` Part B。 |
| **F2** 失败归因同一错误码显示两次 | **已修复** | `web/js/components/task-trace.js:318, 343, 355-361`：`evidence.errorCode` 与 `error.code` 忽略大小写相等时只渲染一次。 |
| **F3** 在线任务出错/取消时右栏显示“连接错误” | **已修复** | `web/js/components/activity-page.js:307-335`：`connectionOffline` 与 `taskFailed` 分离；在线任务失败用 `activity.status.error`（“任务失败”），仅 offline 用 `header.error`；`is-error`/`is-ok` 同步。 |
| **F4** 右栏任务卡显示原始 `done/cancelled/error` | **已修复** | `web/js/components/activity-page.js:19-39, 68`：`taskStatusLabel()` 映射 `activity.taskStatus.*`；`web/js/i18n.js:451-458`（zh）/`1861-1868`（en）。注意 `activity.queuedHint` 因此变成死 key（见 P2-8）。 |

> 说明：F1 的修复按设计把“外部/其他标签页审批的凭证查询失败”静默降级，只有本页发起的审批才提示；这与 v91 测试的预期一致。

## i18n 一致性扫描结果

- **快照**：HEAD `f167479`。v79（`0e7c8b0`）每语言 821 个 key；v80–v91 新增 496 个唯一 key；当前 **ZH 1317 / EN 1317**（任务描述的 1227 为旧基线）。
- **表间一致性**：
  - 仅 ZH 有：**0**；仅 EN 有：**0**；单表内重复 key：**0**。
  - 占位符 `{x}` 不一致：**0**。
  - zh 与 en 文案完全相同：21 个，均为技术词/格式串（如 `Bearer Token`、`English`、`{title} · {count}`、`{n} ms`、`Tokens`），非漏翻。
  - v80–v91 新增的 496 个 key：在 `web/js` 中均能作为字符串字面量找到，**新增未用 0**。
- **`t()` 使用**：
  - 字面量 `t('…')` 调用覆盖 1104 个 key；**缺失 ZH 0 / 缺失 EN 0**（EN 无回退缺口）。
  - 动态 `t()` 仅 1 处：`web/js/components/activity-page.js` 的 `` t(`activity.${group}`) ``；对应 `activity.today/yesterday/earlier` 在 zh/en 均存在。
  - 其余通过 `labelKey`/`tipKey`/`STATUS_KEYS`/`ATTR_KEYS` 等映射使用的 key 已按“所有 key-like 字符串”计入使用。
- **未使用 key（18 个，均已排除动态使用的 3 个 group key）**：`common.confirm`、`common.edit`、`nav.mainConversation`、`composer.plan`、`timeline.running`、`timeline.tool.other`、`timeline.retry`、`timeline.staleText`、`activity.queuedHint`、`library.loading`、`ideas.cat.budget`、`drawer.search`、`drawer.searchTitle`、`drawer.noMatches`、`app.accountManage`、`app.mainConversation`、`app.unnamedConversation`、`app.noApprovalScopes`。
- **结论**：**key 级一致性通过（缺失 0、zh/en 表完全对齐、占位符一致）**；i18n 的真实缺口是 P2-1 的硬编码中文（未被 key 体系覆盖），而不是 key 缺失。

## 正向验证（未发现问题的主路径）

- **XSS**：全量 `web/js/**/*.js` 未发现 `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`new Function` 的实际调用（仅注释）；新增组件均通过 `el()`/`textContent`/`text` 构建，`search-palette` 的 `<mark>` 与 `task-trace` 的 span/attrs 都是节点构造。`utils/dom.js` 的 `setSafeAttribute` 拦截 `on*`/危险 URL。CSP `script-src 'self'` 仍有效。
- **token**：仅 `web/js/state/identity.js` 写入 `sessionStorage`（`muse.mirror.sessionToken.v3`），`identity.headers()` 附加 `X-Session-Token`；未发现 token 写入 localStorage、URL、console 日志或 DOM。artifact 下载用 fetch 头而非裸 URL；proof 回退用 `Authorization: Bearer`（网关接受，但与主路径不一致，见 P2-4）。
- **401**：`api` 代理对每个失败调用最多重试一次；`promptLogin`/`promptSetPassword` 单飞，内部使用 `rawApi.loginAccount/registerAccount` 避免递归；取消后按账号抑制，设置页可 force 重新打开。**未发现 401 重试循环**（`web/js/app.js:470-497, 1023-1233`）。
- **搜索防抖/竞态**：知识搜索 220ms 防抖，`knowledgeSeq` + `input.value` 校验丢弃旧响应；关闭/重开重置 seq；`render` 期间旧结果不会覆盖新查询（`web/js/components/search-palette.js:445-466, 868-887`）。
- **轨迹加载/切换竞态**：`createTaskTracePanel` 用递增 `seq` + `destroy()` 丢弃过期响应；`activity-page` 切换/关闭会销毁旧面板（`task-trace.js:663-705`、`activity-page.js:230-261`）。
- **sandbox approve**：`sandbox-card.decide()` 的 try/catch 覆盖 approve/deny 与 409/404 后的 `getSandboxRequest` 复查，未发现 unhandled rejection（`web/js/components/sandbox-card.js:463-523`）。
- **CSS**：`v74-shell/timeline/connectors`、`v85-search`、`v88-trace` 之间未发现同名选择器冲突（仅 `0%`/`100%` 关键帧同名）；`index.html` 按 all.css → v74-* → v79 → v85 → v88 顺序加载；除 P1-1 的层级外未发现优先级覆盖问题。
- **语法**：范围内 16 个 JS 文件 `node --check` 全部通过。

## Top 3

1. **P1-1**：搜索面板 `z-index: 200` 压住登录/设密码 sheet（60）与 toast（95），登录门开启时 401 引导不可见、知识搜索悬挂。
2. **P2-1**：v80–v91 新路径仍有硬编码中文（PDF 上传 toast、认证/沙盒错误、脚本审批卡），英文模式不一致。
3. **P2-2**：任务轨迹静默截断 200 span，计数与回退 metrics 误导；长任务可能看不到失败步骤。

## 未覆盖 / 限制

- 本次为只读静态审查，未运行真实浏览器/E2E；`.lead-chrome-test/v91-ui-fixes-test.mjs` 的 F1–F4 结果来自代码与测试断言核对，未由我执行。
- 未审查后端实现；P2-2 的后端上限、P2-4 的 verify 响应格式仅作为前端契约核对依据引用。
- `sandbox-card` 脚本审批 i18n（P2-1）是 v79 遗留、v86 i18n 清扫遗漏；`app.js` 大量既有中文 toast 未逐一列出，P2-1 聚焦 v80–v91 新增/范围内路径。
- 行号可能随 v91 后续提交变化；定位可同时用函数名/选择器。
