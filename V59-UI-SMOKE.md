# V59 UI 冒烟验收（只读）

- **时间**：2026-12-18 23:49:08 – 23:49:29（Asia/Shanghai；最终运行）
- **目标**：`http://127.0.0.1:8790/?user=alice`（运行中的网关，pid `154719`，全程未重启）
- **方式**：WSL 无头 Chrome 159.0.8154.107（`/home/aoi/chrome-install/opt/google/chrome/chrome`）+ CDP，全新临时 profile，1440×1000 视口；`Runtime.consoleAPICalled` / `Runtime.exceptionThrown` / `Log.entryAdded` / `Network.responseReceived` / `Network.loadingFailed` / `Network.requestWillBeSent` 全量采集。
- **结论**：**28/28 项检查通过；9/9 个页面通过；0 JS 错误、0 console error、0 4xx/5xx、0 资源加载失败。未发现需要 lead 修复的阻塞性 UI 问题。**
- **只读**：未改产品代码；网关 pid 前后一致；无活动浏览器会话；除沙盒控制通道与只读 `context/preview` 外无任何非 GET 请求。

## 汇总

| 项目 | 结果 | 说明 |
|---|---|---|
| 首页启动 | 通过 | `boot-screen` 隐藏、`connection=online`、`userId=alice`、欢迎语与 composer 可见 |
| 新增 CSS link | 通过 | 8 个目标 CSS（v51/v53/v55/v57 系列）全部 HTTP 200，DOM 中已加载且 `cssRules > 0` |
| 关键交互入口 | 通过 | `先计划` 按钮、`/plan` 斜杠菜单、`+` 菜单「本次上下文」、设置「个人化记忆」「权限中心」、媒体库搜索框 |
| 侧栏 | 通过 | 14 项全部可见（含账号 alice），无缺失 |
| 9 个页面 | 9/9 通过 | 技能、已排定、媒体库、目标、灵感、收件箱、用量、身份、连接器 |
| 聊天流 run-group | 通过 | 2 个历史 run-group 标题均为「已完成」，无「运行中」、无 spinner、无 `is-active`（见下方说明） |
| console error / pageerror | 0 / 0 | 全部 page 的 console 消息为 0；仅 2 条已知 CSP meta 告警（首页 + 种子重载各 1 条） |
| 404 / 4xx / 5xx / 加载失败 | 0 / 0 | 全流程无任何失败资源 |
| 只读约束 | 通过 | 网关 pid 154719 不变；`/api/mirror/sessions` 前后均为 `{"sessions":[]}` |

## 1. 新增 CSS link 检查

`index.html` 中 48 个 stylesheet link 全部加载；目标 link 的 HTTP 状态与 DOM 加载结果：

| CSS | HTTP | 字节 | DOM linked | 已加载 | cssRules |
|---|---|---|---|---|---|
| `css/v51-context.css` | 200 | 12321 | 是 | 是 | 88 |
| `css/v51-receipt.css` | 200 | 15765 | 是 | 是 | 84 |
| `css/v51-knowledge-chip.css` | 200 | 2811 | 是 | 是 | 15 |
| `css/v53-front.css` | 200 | 1697 | 是 | 是 | 9 |
| `css/v53-usage.css` | 200 | 2685 | 是 | 是 | 15 |
| `css/v53-polish.css` | 200 | 835 | 是 | 是 | 2 |
| `css/v55-grader.css` | 200 | 9456 | 是 | 是 | 50 |
| `css/v57-failreceipt.css` | 200 | 3348 | 是 | 是 | 21 |

- 所有 CSS 响应 `content-type: text/css; charset=utf-8`，内容非空。
- 首页截图 `v59-ui-home.png`、上下文面板截图 `v59-ui-context-lens.png` 显示新样式正常生效（预算条、分段开关、圆角卡片等）。

## 2. 关键交互入口

| 检查项 | 结果 | 证据 |
|---|---|---|
| composer「先计划」按钮 | 通过 | `.composer__plan-btn` 可见（32×32 @ 459,852），`aria-label="先计划：只生成计划草稿，批准后再执行"`；点击后 `aria-pressed=true`、`is-active`、toast 出现「已开启「先计划」…」，再点一次恢复关闭 |
| `/plan` 斜杠命令 | 通过 | 输入框键入 `/plan` 后 `.composer__slash` 可见，列出「/plan 先给出计划草稿，批准后再执行」（未发送消息，输入已清空） |
| `+` 菜单「本次上下文」 | 通过 | 点击 `.composer__plus` 打开标题「新增」sheet，动作含「新建会话 / 先计划（Plan Mode） / 本次上下文 / 打开真实浏览器 / 截取当前画面」；点击「本次上下文」后打开标题「本次上下文」的 `.ctx-lens`（可见，含预算条 548/6000 字、身份/人设已注入、记忆/指令/技能/资料/附件/目标/时间预算/浏览器策略各段，无「失败」文案） |
| 设置「个人化记忆」 | 通过 | 设置 sheet 中 `.memory-panel` 存在：启用开关、自订指令 textarea、记忆条目、新增输入框；异步加载完成，状态为「记忆存放在 gateway，只对当前账号生效；每次任务会自动带入。」（alice 当前为空，显示「尚未记录任何记忆。」） |
| 设置「权限中心」 | 通过 | `.v37-perms` 存在：「始终自动批准所有沙盒申请」开关、「添加站点」域名输入 + 模式下拉（始终允许/始终拒绝）+ 添加按钮；加载完成，状态为「授权仅对当前账号生效，存放在 gateway 中…」，站点列表为「尚无记住的站点。」 |
| 侧栏 14 项 | 通过 | 聊天、搜索、连接器、技能、已排定、媒体库、目标、灵感、收件箱、用量、身份、新建会话、当前账号 alice、设置；全部可见 |
| 媒体库搜索框 | 通过 | `input[placeholder="搜索我的资料/历史答案"]`（`aria-label="搜索我的资料与历史答案"`）存在于媒体库页面且可见 |

## 3. 各页面渲染

以页面根节点 `section.v35-page[role="region"]` 可见、标题匹配、正文非空、仅当前页可见、chat 隐藏、无加载中占位、无加载失败文案、无新增错误/失败资源为通过条件。

| # | 页面（导航文案） | 可见标题 | 正文长度（字） | 结果 | 备注 |
|---|---|---|---|---|---|
| 1 | 技能 | 技能 | 97 | **通过** | 空列表占位正常 |
| 2 | 已排定 | 已排定 | 106 | **通过** | 空列表占位正常 |
| 3 | 媒体库 | 媒体库 | 887 | **通过** | 加载出 alice 真实交付物 + 搜索框可见 |
| 4 | 目标 | 目标 | 111 | **通过** | 空列表占位正常 |
| 5 | 灵感 | 灵感 | 488 | **通过** | 标题现为「灵感」（与侧栏一致；v47 时为「想法」），建议卡片正常 |
| 6 | 收件箱 | 收件箱 | 664 | **通过** | 通知列表正常（含「任务失败」类通知，是通知内容而非加载错误） |
| 7 | 用量 | 用量 | 433 | **通过** | 今日用量 + 图表 + 总计正常 |
| 8 | 身份 | 身份 | 324 | **通过** | 名字/人格/语气/语言/导入导出正常 |
| 9 | 连接器 | 连接器 | 306 | **通过** | 内置浏览器 MCP + 已启用连接器 + 新增表单正常 |

每页均有截图 `v59-ui-page-*.png`；逐页在切换后等待 1.2s 再快照，所有页面 0 console error / 0 pageerror / 0 4xx / 0 失败资源。

## 4. 聊天流 run-group

**事实说明（重要）**：聊天历史只存在浏览器 `localStorage`（`mioagent.workspace.v1` 会话快照与 `muse.mirror.history.v1`），后端不保存聊天消息。全新临时 profile 的首页流为空（`#stream-slot` 0 字），这是预期行为，不是加载失败。

为在不发送任务、不写网关的前提下验证 v57 的 run-group 状态逻辑，脚本仅在该**一次性临时 profile** 的 `localStorage` 中注入一条合成历史（2 个任务、4 个 `status=done` 步骤、2 条用户消息、2 条 agent 消息），然后重新加载页面：

| 检查项 | 结果 | 实测 |
|---|---|---|
| 种子历史重载 | 通过 | `connection=online`、`userId=alice`、`conversationId=main-v59-smoke-0001` |
| run-group 数量 | 通过 | 2 个（`工具 2` + `工具 2`） |
| run-group 标题 | 通过 | `["已完成","已完成"]`，`running=0`，`otherTitles=[]` |
| 运行中标记 | 通过 | 无 `.run-group__title=运行中`、无 `is-active`、无 `.spinner` |
| 状态 | 通过 | `agentPhase=null`、`activeTaskId=null`（idle） |

证据截图：`v59-ui-chat.png`（聊天流两条「已完成」run-group；右侧活动面板同时渲染历史任务卡片）。`ev.runGroups.seeded=true` 已记录在结果 JSON。未发送任务、未创建会话、未写网关。

## 5. 错误采集

- `Runtime.exceptionThrown`（pageerror）：**0**
- `Runtime.consoleAPICalled`：**0 条**（error / warning / log 均为 0）
- `Log.entryAdded` error：**0**（排除 2 条已知 CSP meta 告警）
- `Network.responseReceived` 状态码 ≥400：**0**
- `Network.loadingFailed`：**0**

唯一浏览器安全诊断（`Log.entryAdded`，level=error，source=security，首页与种子重载各出现 1 次，共 2 条）：

> `The Content Security Policy directive 'frame-ancestors' is ignored when delivered via a <meta> element.`

属于静态 `index.html` 的 `<meta>` CSP 已知告警，不是 JS 错误，与 V47 结论一致。

## 6. 只读证据

| 检查项 | 结果 | 证据 |
|---|---|---|
| 网关 pid | 通过 | before = after = `154719` |
| 活动浏览器会话 | 通过 | `/api/mirror/sessions` 前后均为 `{"sessions":[]}` |
| 非 GET 请求 | 通过 | 仅 3 个：`POST /api/mirror/sandbox/control`（`{}`，前端控制握手，2 次）、`POST /api/mirror/context/preview`（`{conversationId, overrides:{}}`，只读上下文预览，1 次）；无任务、删除、保存、权限写入 |
| 产品代码 | 通过 | `web/` 无改动；仅新增本报告与 `.lead-chrome-test/v59-ui-*` 证据文件 |

## 备注 / 无阻塞问题

1. **灵感页标题**为「灵感」（旧版为「想法」），与侧栏一致，属正常改名，不是缺陷。
2. **收件箱**中的「任务失败」是真实历史通知标题，并非页面载入失败；页面无加载错误。
3. **alice 设置默认空数据**：记忆条目为空（「尚未记录任何记忆。」）、站点授权为空（「尚无记住的站点。」），为账号当前数据状态，接口加载正常（无「载入…失败」）。
4. 未触发任何需要用户确认的写入操作；未点击发送、未点击新增/保存/删除/标记已读。

## 产物

- 报告：`V59-UI-SMOKE.md`
- 临时脚本：`.lead-chrome-test/v59-ui-smoke.mjs`
- 结果 JSON：`.lead-chrome-test/v59-ui-result.json`（`passed=28, failed=0, seeded run group`）
- 运行日志：`.lead-chrome-test/v59-ui-smoke.log`
- 截图：`.lead-chrome-test/v59-ui-{home,context-lens,settings,chat}.png`、`.lead-chrome-test/v59-ui-page-{skills,scheduled,library,goals,ideas,inbox,usage,identity,connectors}.png`
