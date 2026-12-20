# V94 UI 检查报告（真实页面 / headless Chrome + CDP）

- **结论**：**93 项检查，92 通过，1 失败**；唯一失败项是右栏活动页与全屏活动页复用同一组 DOM id（详见 N1）。另发现 3 个低优先/既有观察（N2–N4）。v92/v93 要求的主要界面行为——搜索面板与 sheet 的层级/互斥、401 引导、>200 span 截断提示、任务状态 i18n、失败归因去重、沙盒脚本卡与关键新 i18n key、1264 宽度回归——均通过。
- **时间**：2026-12-20 19:27（Asia/Singapore）；网关 `http://127.0.0.1:8790` 运行中，**未重启、未改产品代码**。
- **网关状态**：`GET /api/mirror/health` → 200，`mode:"local-chrome"`，`browserAvailable:true`；真实任务可完成、可取消。
- **浏览器**：headless Chrome（`/home/aoi/chrome-install/opt/google/chrome/chrome`），全新 profile；视口 **1440×1000** 与 **1264×1000**。
- **测试账号**：全新用户 `v94-ui-1797766006642`，会话 `main-600d878a-9715-410e-b8fb-11392df56a02`。
- **真实任务**：done `a7d00166-6929-4355-9963-a2327ffa86cc`；经 API 取消 `da5d4371-ae96-415b-89bb-0846c35858aa`（gateway status=cancelled）；经 UI 停止按钮取消 `905f28d6-9b92-439c-b15f-1e5672a04c46`（gateway status=cancelled）。
- **脚本**：[v94-ui-verify.mjs](.lead-chrome-test/v94-ui-verify.mjs)（零依赖，Node 24 全局 WebSocket + CDP；可重复运行，每次新用户）。
- **原始证据**：[v94-ui-result.log](.lead-chrome-test/v94-ui-result.log)（JSON：93 条 checks + 全量异常/网络/API 记录）、[v94-ui-verify.log](.lead-chrome-test/v94-ui-verify.log)（运行日志）。
- **复现**：`cd /home/aoi/bishe/dockerdemo && node .lead-chrome-test/v94-ui-verify.mjs`。

> 测试夹具说明：headless Chrome 默认 `navigator.language=en-US`，脚本在测量前写入 `localStorage["mioagent.ui.locale.v1"]="zh"` 固定中文界面，随后真实切换 en↔zh。401 由 CDP `Fetch` 模拟（登录门当前未开启）；任务轨迹加载/错误/空态及 >200 span、凭据查询失败 toast 由 CDP `Fetch` 注入或 `POST /api/mirror/script-sandbox/open` 真实审批流程触发；注入的失败在证据中标记 `injected:true`，不计入正常页面错误。真实任务通过页面 composer 发送，取消分别经 API 与页面停止按钮完成。

---

## 检查表

### 1. 首页 / 搜索面板 / 设置 / 层级（1440）— 24 项通过

| 检查项 | 结果 | 证据 |
|---|---|---|
| 网关可达（健康检查 200） | ✅ 通过 | `GET /api/mirror/health` → 200；`mode=local-chrome`，`browserAvailable=true` |
| 新用户首页加载 online，会话 id 可用 | ✅ 通过 | `boot` 在线；会话 `main-600d878a-…` |
| 1440 左栏、顶栏、右栏静态推挤、无横向溢出 | ✅ 通过 | `railW=200`，`panelPosition=static`，`panelW=280`，`chatRight=1159 ≤ panelLeft=1160`，`overflowX=0` |
| 右栏 tab 为 `列表 / 批准 / 身份 / 活动`，头部搜索按钮可见 | ✅ 通过 | `tabs=列表|批准|身份|活动`，搜索 `aria-label=搜索` |
| 首页无 JS exception / console error / 意外 HTTP / 网络失败 | ✅ 通过 | 四类均为 `[]`（见 `evidence.bootErrors`） |
| **Ctrl+K** 打开搜索；空查询显示最近会话/常用命令；**Esc** 关闭并恢复焦点；头部搜索按钮打开 | ✅ 通过 | `.search-palette-layer.is-open`；分组 `最近会话 · 1 / 常用命令 · 4`；Esc 后焦点不在搜索输入 |
| 层级 z-index 计算值：palette < sheet < toast | ✅ 通过（附注） | 计算值 `palette=55`，`sheet-slot=60`，`toast-region=90`；token `--z-palette=55`、`--z-sheet=60`、`--z-toast=90`（`tokens.css` 的 95 被 `v35-skin.css` 覆盖，见 N3） |
| 从搜索面板执行「打开设置」：设置 sheet 打开时搜索面板自动关闭 | ✅ 通过 | `hit=true, title=设置, paletteClosed=true` |
| 设置面板全屏（1440） | ✅ 通过 | `.sheet-panel x=0,y=0,w=1440,h=1000`；`borderRadius=0px`；关闭按钮可见 |
| 设置 sheet 打开时 Ctrl+K 不再打开搜索面板；关闭 sheet 后 Ctrl+K 恢复 | ✅ 通过 | `paletteOpen=false, sheetOpen=true`；关闭后再次打开成功 |
| 真实设置 sheet 打开后平移过渡完成再测量 | ✅ 通过 | 最终 rect 为 `x=0`（见 [v94-ui-settings-1440.png](.lead-chrome-test/v94-ui-settings-1440.png)） |

截图：[首页 1440](.lead-chrome-test/v94-ui-home-1440.png)、[搜索 1440](.lead-chrome-test/v94-ui-search-1440.png)、[设置 1440](.lead-chrome-test/v94-ui-settings-1440.png)。

### 2. 401 登录 / 设密码引导（模拟真实 API 401）— 8 项通过

| 检查项 | 结果 | 证据 |
|---|---|---|
| 搜索面板中触发 401 `LOGIN_REQUIRED`：登录 sheet 打开且搜索面板关闭 | ✅ 通过 | `title=登录账号`，`paletteOpen=false`；截图 [v94-ui-login-401-1440.png](.lead-chrome-test/v94-ui-login-401-1440.png) |
| 登录 sheet 层级在 palette 之上（55 < 60） | ✅ 通过 | `paletteLayerZ=55, sheetSlotZ=60, sheetOpen=true` |
| 登录 sheet 中文引导、账号提示、密码输入框（1 个） | ✅ 通过 | 文本含 `此账号已设置密码，请输入密码后继续。`、`账号：`；`passwordInputs=1` |
| 模拟 401 引导无未捕获 JS 异常 | ✅ 通过 | 注入窗口内新增异常 0 |
| `auth.loginInvalidResponse` 中文错误文案 | ✅ 通过 | `登录失败：登录回应不完整，请重试。（INVALID_RESPONSE）` |
| 触发 401 `SET_PASSWORD_REQUIRED`：设密码 sheet 打开且搜索面板关闭 | ✅ 通过 | `title=设置账号密码`，`paletteOpen=false`，`passwordInputs=2`；截图 [v94-ui-setpassword-401-1440.png](.lead-chrome-test/v94-ui-setpassword-401-1440.png) |
| 设密码引导无未捕获 JS 异常 | ✅ 通过 | 0 新增异常 |
| `auth.setPasswordInvalidResponse` 中文错误文案 | ✅ 通过 | `设置失败：设置回应不完整，请重试。（INVALID_RESPONSE）` |

### 3. 任务、任务卡、活动页 ARIA、任务轨迹（1440，zh）— 23 项通过 / 1 项失败

| 检查项 | 结果 | 证据 |
|---|---|---|
| 真实 composer 创建任务 1 并达到 `done` | ✅ 通过 | task1 `a7d00166-…`，API status=done |
| 真实 composer 创建任务 2，API 取消并达到 `cancelled` | ✅ 通过 | task2 `da5d4371-…`，API status=cancelled，`cancelRequested=true` |
| 在线失败时右栏状态显示 **任务失败**（不是连接错误） | ✅ 通过 | 文本 `任务失败`，`.activity-status is-error`；截图 [v94-ui-task-failed-1440.png](.lead-chrome-test/v94-ui-task-failed-1440.png) |
| 任务卡状态映射 zh：done → 已完成 | ✅ 通过 | 右栏卡正文 `已完成` |
| 活动页 ARIA：`tablist` / `tab` / `tabpanel`、单一 `aria-selected=true`、`aria-controls`、`aria-labelledby` | ✅ 通过 | 4 个 tab 均 `role=tab`、`aria-controls=activity-content`；初始仅 `列表` 选中；tabpanel `role=tabpanel` |
| 键盘：聚焦 tab 后 ArrowRight 移动选中并更新 `aria-labelledby` | ✅ 通过 | 选中变为 `批准`，`aria-labelledby=activity-tab-sentinel` |
| **tab / tabpanel id 在右栏与全屏活动页之间唯一** | ❌ **失败** | `#activity-content` 与 `#activity-tab-tasks` 各出现 2 次；两实例各自有 1 个 tabpanel；8 个 tab 的 `aria-controls` 全指向同一个 `activity-content`（见 N1） |
| 点击「查看轨迹」打开轨迹面板 | ✅ 通过 | 按钮 `查看轨迹`，面板出现 |
| 真实完成任务轨迹渲染 spans + 5 项 metrics（zh） | ✅ 通过 | 13 spans；`LLM 回合=1、工具调用=1、失败数=0、耗时=9.27 s、Tokens=33092`；状态 `已完成`；截图 [v94-ui-trace-1440.png](.lead-chrome-test/v94-ui-trace-1440.png) |
| span 名称/状态/深度完整 | ✅ 通过 | `task.start:ok:d0`、`task.finish:ok:d1`、`agent.phase:ok:d1` … |
| 加载态：请求保持未返回时显示「正在加载任务轨迹…」 | ✅ 通过 | `task-trace--loading`，`stateTitle=正在加载任务轨迹…` |
| >200 span：显示前 200 / 共 230 个 span + 截断提示 + 「显示全部」 | ✅ 通过 | `sectionCount=显示前 200 / 共 230 个 span`；`truncatedText=已截断：仅显示前 200 个 span，共 230 个。`；`expandButton=显示全部`；截图 [v94-ui-trace-truncated-1440.png](.lead-chrome-test/v94-ui-trace-truncated-1440.png) |
| 点击「显示全部」展开为 230 spans，截断提示移除 | ✅ 通过 | `spanCount=230`；计数 `230 步` |
| 合成轨迹渲染无未捕获 JS 异常 | ✅ 通过 | 0 新增异常 |
| 失败归因去重：`evidence.errorCode` 与 `error.code` 同为 ABORTED 时仅一行「错误码」 | ✅ 通过 | details：类别 / 步骤 / 错误码 ABORTED / 错误信息 ABORTED；错误码仅 1 行 |
| 错误态：失败请求显示「轨迹加载失败」+ 重试按钮，无未捕获异常 | ✅ 通过 | `stateTitle=轨迹加载失败`，`retry=true`，异常 0 |
| 点击重试后重新加载真实轨迹 | ✅ 通过 | 重试后 13 spans、5 metrics |
| 空态：`{ok:true}` 显示「暂无轨迹」+ 说明 | ✅ 通过 | `stateTitle=暂无轨迹`，`stateHint=该任务还没有可显示的轨迹数据。` |
| 真实 cancelled 轨迹：失败归因类别「用户/策略」+ spans + 5 metrics | ✅ 通过 | task2 trace：`status=cancelled`，4 spans，5 metrics；`dataCategory=policy-user`；截图 [v94-ui-trace-cancelled-1440.png](.lead-chrome-test/v94-ui-trace-cancelled-1440.png) |
| 真实 cancelled 轨迹无重复「错误码」行 | ✅ 通过 | details 仅 1 个 `错误码 ABORTED` + `错误信息 ABORTED` |

补充观察（N2）：任务 2 通过 **API 取消**后，gateway/trace 均为 `cancelled`，但右栏任务卡正文是 `执行失败`（英文界面为 `Failed`），而不是 `已取消 / Cancelled`；通过页面停止按钮取消的任务卡则正确显示 `已取消 / Cancelled`。详见 N2。

### 4. 沙盒脚本审批卡 / app.sandbox / i18n — 10 项通过

| 检查项 | 结果 | 证据 |
|---|---|---|
| 真实脚本审批请求（`POST /api/mirror/script-sandbox/open`）在 zh 渲染脚本卡 | ✅ 通过 | `kind=script`，`title=MioAgent 想运行脚本`；截图 [v94-ui-script-card-zh-1440.png](.lead-chrome-test/v94-ui-script-card-zh-1440.png) |
| sandbox.script zh：标题、三按钮、aria、语言/限制、无预览、授权范围 | ✅ 通过 | 按钮 `拒绝 / 仅此一次 / 一直允许`；`aria-label=脚本沙盒申请`；`语言=未指定`；`限制=网络：默认断网`；`未提供代码预览（卡内不会执行任何代码）。`；范围含 `只在本次运行创建临时沙盒` |
| 拒绝脚本卡后卡片结算（`is-denied`）且 API 返回 200 | ✅ 通过 | `deny status=200`，卡类包含 `is-denied` |
| 真实浏览器沙盒卡渲染（3 个按钮） | ✅ 通过 | `kind=browser`，`title=MioAgent 想打开浏览器沙盒` |
| app.sandbox zh：注入凭据 GET 500 后显示 `approvedCredentialFailed` toast | ✅ 通过 | `沙盒已批准，但获取会话凭证失败：V94_LOOKUP_FAIL simulated credential lookup failure`；截图 [v94-ui-app-sandbox-toast-zh-1440.png](.lead-chrome-test/v94-ui-app-sandbox-toast-zh-1440.png) |
| 原始 API 批准 + 凭据查询失败无未捕获 JS 异常（v91 F1 回归） | ✅ 通过 | 注入窗口内异常 0 |
| sandbox.script en：标题、三按钮、aria、语言/限制、无预览、范围，无 CJK | ✅ 通过 | `MioAgent wants to run a script`；`Deny / Just this once / Always allow`；`aria=Script sandbox request`；`Language=Unspecified`；`No code preview provided…`；`cjk=false`；截图 [v94-ui-script-card-en-1440.png](.lead-chrome-test/v94-ui-script-card-en-1440.png) |
| 脚本卡 en 拒绝结算 | ✅ 通过 | `deny status=200`，`is-denied` |
| app.sandbox en toast 无 CJK，且无未捕获异常 | ✅ 通过 | `Sandbox approved, but getting session credentials failed: V94_LOOKUP_FAIL simulated credential lookup failure`；异常 0；截图 [v94-ui-app-sandbox-toast-en-1440.png](.lead-chrome-test/v94-ui-app-sandbox-toast-en-1440.png) |

### 5. 英文界面 / trace.spans / 切换与清理 — 12 项通过

| 检查项 | 结果 | 证据 |
|---|---|---|
| 设置里切换 English：`html lang=en`，`Settings`，rail `Chat/Settings`，搜索 `Search` | ✅ 通过 | `locale=en`，select=`en`；截图 [v94-ui-settings-en-1440.png](.lead-chrome-test/v94-ui-settings-en-1440.png) |
| 任务卡 en：done → Completed | ✅ 通过 | 右栏卡正文 `Completed` |
| 在线失败 en：显示 `Task failed` | ✅ 通过 | `statusEn=Task failed` |
| `auth.loginInvalidResponse` en | ✅ 通过 | `Sign-in failed: Incomplete sign-in response. Please try again.（INVALID_RESPONSE）` |
| `auth.setPasswordInvalidResponse` en | ✅ 通过 | `Setup failed: Incomplete password setup response. Please try again.（INVALID_RESPONSE）` |
| `trace.spans` en：`Showing first 200 of 230 spans` / `Truncated: showing the first 200 of 230 spans.` / `Show all` / `Span timeline`，面板无 CJK | ✅ 通过 | 合成 230 span 响应；`title=Task trace`，正文含 `Span timeline`，`cjk=false`；截图 [v94-ui-trace-truncated-en-1440.png](.lead-chrome-test/v94-ui-trace-truncated-en-1440.png) |
| `trace.spans` en 展开：230 steps | ✅ 通过 | `spanCount=230`，`230 steps` |
| UI 停止按钮取消（en）→ 卡片 `Cancelled` | ✅ 通过 | task id `905f28d6-…`，gateway status=cancelled；截图 [v94-ui-task-cancelled-en-1440.png](.lead-chrome-test/v94-ui-task-cancelled-en-1440.png) |
| 切回中文后同一停止按钮任务卡显示 `已取消` | ✅ 通过 | 右栏卡正文 `已取消` |
| 连接器页 en：`Connectors` / `System connectors` / `My connectors …` | ✅ 通过 | 面板标题匹配 |

### 6. 1264 宽度回归 — 10 项通过

| 检查项 | 结果 | 证据 |
|---|---|---|
| 1264 左栏/顶栏可见 | ✅ 通过 | `railW=200`，header 可见 |
| 1264 右栏静态推挤，chatRight ≤ panelLeft | ✅ 通过 | `panelPosition=static`，`panelW=240`，`chatRight=1023 ≤ panelLeft=1024`；截图 [v94-ui-home-1264.png](.lead-chrome-test/v94-ui-home-1264.png) |
| 1264 无横向溢出 | ✅ 通过 | `overflowX=0` |
| 1264 设置 sheet 全屏（x=0,y=0,w=1264,h=1000，圆角 0） | ✅ 通过 | `panel` 与 viewport 完全一致 |
| 1264 设置打开时 Ctrl+K 被阻止 | ✅ 通过 | `paletteOpen=false` |
| 1264 Ctrl+K 打开搜索面板并保持在视口内 | ✅ 通过 | palette `x=292,y=90,w=680,h=484.16`，`vw=1264`，`overflowX=0`；截图 [v94-ui-search-1264.png](.lead-chrome-test/v94-ui-search-1264.png) |
| 1264 任务轨迹渲染且无横向溢出 | ✅ 通过 | 14 spans，5 metrics；`scrollWidth=199=clientWidth`；截图 [v94-ui-trace-1264.png](.lead-chrome-test/v94-ui-trace-1264.png) |
| 1264 连接器页可见且新文案正确 | ✅ 通过 | 标题 `连接器`；面板 `系统连接器` / `我的连接器 · 仅对本账号生效` / `新增连接器`；截图 [v94-ui-connectors-1264.png](.lead-chrome-test/v94-ui-connectors-1264.png) |
| 1264 媒体库搜索命中测试夹具并显示命中数 | ✅ 通过 | 查询 `V94LIB` → 1 条结果；状态 `找到 1 条相关资料 · 已索引 2 篇 / 2 段`；截图 [v94-ui-library-search-1264.png](.lead-chrome-test/v94-ui-library-search-1264.png) |
| 1264 媒体库搜索无横向溢出 | ✅ 通过 | `overflowX=0` |

### 7. 页面健康最终扫描 — 5 项通过

| 检查项 | 结果 | 证据 |
|---|---|---|
| 注入失败之外的未捕获 JS 异常 | ✅ 通过 | `[]` |
| 未预期 console error | ✅ 通过 | `[]`（已过滤 v89 已知的可选 receipt/grader 404 噪声，原始 JSON 保留记录） |
| 未预期 HTTP 错误 | ✅ 通过 | `[]` |
| 未预期网络失败 | ✅ 通过 | `[]` |
| Fetch 拦截处理器自身错误 | ✅ 通过 | `[]` |

---

## 新问题

### N1（中，本轮唯一失败检查，v93 a11y 引入）活动页 tab/tabpanel 的 DOM id 在两个实例间重复

- **复现**：任意桌面宽度打开页面（右栏活动面板与全屏活动页同时挂载），在 DevTools 执行 `document.querySelectorAll('#activity-content').length`、`document.querySelectorAll('#activity-tab-tasks').length`。
- **现象**：两值均为 **2**；两实例的 tabpanel 都 `id="activity-content"`，初始四个 tab 的 `id` 也相同；8 个 tab 的 `aria-controls` 都指向同一个 `activity-content`，两个 tabpanel 的 `aria-labelledby` 都指向 `activity-tab-tasks`。由于全屏活动页在 DOM 中位于右栏实例之前，右栏 tab 的 `aria-controls` / `aria-labelledby` 实际解析到隐藏的全屏实例。
- **原因**：`web/js/app.js:1297-1298` 同时创建两个 `createActivityPage(ctx)`；`web/js/components/activity-page.js:187`（`id: activity-tab-${segment.id}`）、`:189`（`aria-controls: 'activity-content'`）、`:225-229`（`id: 'activity-content'`、`aria-labelledby: 'activity-tab-tasks'`）、`:330`（更新 `aria-labelledby`）都是固定值。
- **建议**：为 `createActivityPage` 增加实例前缀（如 `desktop-` / `overlay-`），生成唯一 id 并让 `aria-controls` / `aria-labelledby` 使用对应实例的 id；或给两个实例传不同 `idPrefix`。
- **证据**：[v94-ui-verify.log](.lead-chrome-test/v94-ui-verify.log) 的 FAIL 行；原始 JSON `evidence.activityDuplicateIds`。

### N2（中低，既有路径）跨页面/API 取消任务后，任务卡显示「执行失败 / Failed」而非「已取消 / Cancelled」

- **复现**：通过 `POST /api/mirror/agent/cancel`（或另一标签页）取消一个任务，观察右栏任务卡；或等待本页的 API 取消路径。
- **现象**：gateway 任务状态与 trace 均为 `cancelled`，页面右栏的任务卡正文却是 `执行失败`（英文 `Failed`），头部状态为 `任务失败` / `Task failed`；通过页面停止按钮取消时，任务卡正确为 `已取消` / `Cancelled`（且头部回到空闲）。
- **原因分析**：`mirror-gateway/server.js:1060`（`broadcastFinalTaskPhase`）把 `finalRecord.status === 'cancelled'` 映射成最终 `phase:'error'`；前端 `web/js/app.js:2918` 按 `phase==='error'` 调用 `updateTaskStatus(targetTaskId, 'error')`，而只有页面自身的停止按钮路径（`web/js/app.js:5590-5603`）写入 `cancelled`。跨页面/API 取消没有后续 `syncTaskStatusesFromServer` 修正。
- **影响**：用户从另一标签页、CLI 或 API 取消任务后，本页任务卡会误报失败，直到刷新/重新进入会话触发服务端状态同步；失败归因仍正确（trace 显示 cancelled）。该问题不是 v92/v93 新引入的，但属于与 v91 F4 状态展示修复同类的残留路径。
- **建议**：最终事件携带 cancelled 语义，或 `updateTaskStatus` 对 `ABORTED`/取消类终态映射 `cancelled`；至少终态后补一次 `syncTaskStatusesFromServer`。
- **证据**：原始 JSON `evidence.task2`（status=cancelled）、`evidence.apiCancelCardZh`（`body=执行失败`）、`evidence.apiCancelCardEn`（`body=Failed`）、`evidence.uiCancelEn`（停止按钮路径 `body=Cancelled`）、`evidence.uiCancelCardZhAfterSwitch`（`body=已取消`）；见 [v94-ui-task-failed-1440.png](.lead-chrome-test/v94-ui-task-failed-1440.png)（右栏 V94-CANCEL 卡为「执行失败」）、[v94-ui-task-cancelled-en-1440.png](.lead-chrome-test/v94-ui-task-cancelled-en-1440.png)。

### N3（低，token 与计算值不一致）实际 `--z-toast` 为 90，而 `tokens.css` 声明 95

- **现象**：`tokens.css:111` 声明 `--z-toast: 95`，但后加载的 `web/css/v35-skin.css:164` 覆盖为 `90`；浏览器计算值为 `palette=55`、`sheet=60`、`toast=90`。层级 `55 < 60 < 90` 成立，sheet 仍能盖在 palette 上、toast 仍在二者之上；但与“toast 95”的预期值不一致。
- **说明**：`tokens.css` 的注释已承认 `v35-skin.css` 会覆盖 toast/boot 层，但数值本身未统一。若 v93 的目标是 95，需移除/调整这个覆盖，或同步文档与测试预期；若 90 是有意值，建议更新注释/任务说明。
- **证据**：原始 JSON `evidence.zPalette`（`tokenToast="90"`、`toastRegionZ="90"`）；检查表第 1 节。

### N4（低，既有英文视觉问题）1440 宽度下右栏 4 个英文 tab 文案被省略号截断

- **现象**：右栏宽 280px，4 个等分 tab 在英文下显示为 `List / Ap… / Ide… / Acti…`；`Approvals`、`Identity`、`Activity` 无法完整显示（DOM 文本与 aria-label 仍完整，ARIA 检查通过）。
- **证据**：[v94-ui-task-cancelled-en-1440.png](.lead-chrome-test/v94-ui-task-cancelled-en-1440.png) 右栏 tab 区域；相关样式为 `.desktop-activity-panel .activity-seg__btn` 的 4 等分 + `span` 的 `overflow:hidden/text-overflow:ellipsis`（`web/css/v74-shell.css`、`web/css/all.css`）。这不是 v92/v93 新引入的，也不影响键盘/读屏标签，但影响英文视觉可读性。

> 已知噪声（非新问题）：任务绑定探测可能对 `GET /api/mirror/receipts/:taskId`、`GET /api/mirror/grader/tasks/:taskId` 返回 404 并回退列表；浏览器会记录资源 404 console error（v89 已记录）。本次按已知噪声从“未预期 console”中过滤，原始 JSON 仍保留。

---

## 未覆盖 / 限制

1. **真实密码登录**：网关登录门当前未开启，没有真实已设密码账号；401 用 CDP `Fetch` 模拟，`/api/auth/login`、`/api/auth/register` 的“缺 token”错误响应用 200 `{}` 注入验证 `auth.*` i18n；未实际设置密码、未测试成功登录后重试原请求的完整路径。
2. **脚本沙盒真实执行**：验证了真实脚本审批卡的展示、i18n、拒绝结算；未点击批准后创建/运行脚本沙盒（避免启动容器与执行代码）。`script.network` 卡未单独触发（本轮覆盖 `script` 卡及共享 `sandbox.script.*` key）。
3. **app.sandbox toast**：为展示 `approvedCredentialFailed`，在点击批准后对 `GET /api/mirror/sandbox/:id` 注入 500；正常的“无 parked acquire 的原始批准”在 v91 后按设计静默降级，不会显示该 toast。未在真实浏览器会话/凭证 ready 路径上复测成功 toast 或其他 `app.sandbox.*` 分支。
4. **媒体库搜索数据**：使用为新用户通过 API 创建的两条文库夹具（`V94LIB ...`）验证搜索与命中数；未使用真实历史用户的大数据集，未覆盖分页/删除语义。
5. **>200 span、加载/错误/空态**：加载/错误/空态及 230 span 截断通过 CDP 响应拦截构造（真实产品渲染路径）；真实任务的真实轨迹 span 数 <200（本轮的 done 任务 13 spans），真实 >200 span 的网关上限路径未直接产生。
6. **宽度/设备**：只覆盖 1440 与 1264 桌面宽度；未覆盖 <1100 的右栏抽屉/遮罩视觉、移动端与触控；未在 1264 重复 401 引导、英文 auth 错误、脚本卡等全部功能（这些在 1440 完成）。
7. **辅助技术**：验证了 ARIA 属性/键盘 ArrowRight/焦点恢复，未用真实屏幕阅读器或无障碍树检查；N1 的重复 id 会影响 aria 引用解析。
8. **并发影响**：验证期间网关同时服务其他代理/任务（日志可见并发活动），任务耗时/模型回复可能受影响；本轮未重启网关、未修改产品代码。

---

## 关键截图与证据文件

| 文件 | 内容 |
|---|---|
| [v94-ui-verify.mjs](.lead-chrome-test/v94-ui-verify.mjs) | 可重复运行的 headless Chrome/CDP 验证脚本 |
| [v94-ui-result.log](.lead-chrome-test/v94-ui-result.log) | JSON 原始证据：93 条 checks、网络/API 日志、异常与注入标记 |
| [v94-ui-verify.log](.lead-chrome-test/v94-ui-verify.log) | 运行日志（PASS/FAIL 明细） |
| [v94-ui-home-1440.png](.lead-chrome-test/v94-ui-home-1440.png) | 1440 首页/布局 |
| [v94-ui-search-1440.png](.lead-chrome-test/v94-ui-search-1440.png) | 1440 Ctrl+K 搜索面板 |
| [v94-ui-settings-1440.png](.lead-chrome-test/v94-ui-settings-1440.png) | 1440 设置全屏 |
| [v94-ui-login-401-1440.png](.lead-chrome-test/v94-ui-login-401-1440.png) | 401 登录 sheet 覆盖在搜索面板之上 |
| [v94-ui-setpassword-401-1440.png](.lead-chrome-test/v94-ui-setpassword-401-1440.png) | 401 设置账号密码 sheet |
| [v94-ui-task-failed-1440.png](.lead-chrome-test/v94-ui-task-failed-1440.png) | 在线失败「任务失败」+ 右栏任务卡（含 N2 证据） |
| [v94-ui-trace-1440.png](.lead-chrome-test/v94-ui-trace-1440.png) | 真实 done 任务轨迹 spans + metrics |
| [v94-ui-trace-truncated-1440.png](.lead-chrome-test/v94-ui-trace-truncated-1440.png) | 230 span 截断提示 + 显示全部（zh） |
| [v94-ui-trace-cancelled-1440.png](.lead-chrome-test/v94-ui-trace-cancelled-1440.png) | cancelled 轨迹失败归因（去重后） |
| [v94-ui-script-card-zh-1440.png](.lead-chrome-test/v94-ui-script-card-zh-1440.png) | 脚本审批卡 zh |
| [v94-ui-app-sandbox-toast-zh-1440.png](.lead-chrome-test/v94-ui-app-sandbox-toast-zh-1440.png) | app.sandbox 凭据失败 toast zh |
| [v94-ui-settings-en-1440.png](.lead-chrome-test/v94-ui-settings-en-1440.png) | 英文设置页 |
| [v94-ui-task-cancelled-en-1440.png](.lead-chrome-test/v94-ui-task-cancelled-en-1440.png) | 英文界面 + UI 停止按钮取消的 Cancelled 卡（N4 证据） |
| [v94-ui-trace-truncated-en-1440.png](.lead-chrome-test/v94-ui-trace-truncated-en-1440.png) | trace.spans en 截断文案 |
| [v94-ui-script-card-en-1440.png](.lead-chrome-test/v94-ui-script-card-en-1440.png) | 脚本审批卡 en |
| [v94-ui-app-sandbox-toast-en-1440.png](.lead-chrome-test/v94-ui-app-sandbox-toast-en-1440.png) | app.sandbox 凭据失败 toast en |
| [v94-ui-home-1264.png](.lead-chrome-test/v94-ui-home-1264.png) | 1264 首页/推挤 |
| [v94-ui-search-1264.png](.lead-chrome-test/v94-ui-search-1264.png) | 1264 搜索面板 |
| [v94-ui-trace-1264.png](.lead-chrome-test/v94-ui-trace-1264.png) | 1264 任务轨迹 |
| [v94-ui-connectors-1264.png](.lead-chrome-test/v94-ui-connectors-1264.png) | 1264 连接器页 |
| [v94-ui-library-search-1264.png](.lead-chrome-test/v94-ui-library-search-1264.png) | 1264 媒体库搜索 |
