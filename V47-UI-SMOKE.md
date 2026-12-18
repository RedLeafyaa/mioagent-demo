# V47 UI 冒烟验收（只读）

- **时间**：2026-12-18 22:27:52 – 22:28:09（Asia/Shanghai，最终运行）
- **目标**：`http://127.0.0.1:8790/?user=alice`（运行中的网关，pid `82605`，全程未重启）
- **方式**：无头 Chrome（`/home/aoi/chrome-install/opt/google/chrome/chrome`）+ CDP，全新临时 profile，1440×1000 视口；`Runtime.consoleAPICalled` / `Runtime.exceptionThrown` / `Log.entryAdded` / `Network.responseReceived` / `Network.loadingFailed` / `Network.requestWillBeSent` 全量采集。
- **结论**：**64/64 项检查通过；10/10 个页面通过；设置面板与浏览器卡片通过；没有需要 lead 修复的阻塞性 UI 问题。**

## 汇总

| 项目 | 结果 | 说明 |
|---|---|---|
| 首页/聊天页 | 通过 | boot 正常结束、`connection=online`、14 个侧栏入口全部可见、欢迎语与输入框渲染 |
| 侧栏 9 个页面 | 9/9 通过 | 技能、已排定、媒体库、目标、灵感、收件箱、用量、身份、连接器，逐页检查通过 |
| 设置面板 | 通过 | 个人化记忆、权限中心（含添加站点表单）、账号密码区块均存在且可用 |
| 浏览器卡片 | 通过 | 默认紧凑卡片（520×191、最大 520×200、无阴影、缩略图 94px），位于 AI 文本下方且更窄 |
| console error / pageerror | 0 / 0 | 无 JS 异常、无 console error、无 error 级日志（已知 CSP meta 告警除外，见下） |
| 404 / 4xx / 5xx / 加载失败 | 0 / 0 / 0 / 0 | 所有页面与设置无任何失败资源 |
| 只读 | 通过 | 网关 pid 不变、无活动浏览器会话、无任务/删除/权限写入请求 |

## 逐页结果表

以页面根节点（`section.v35-page[role="region"]`）可见、`h2.v35-page__title` 可见且文案匹配、正文非空、仅当前页可见、无 JS 异常/console error、无 4xx/5xx/加载失败为通过条件。

| # | 页面（状态 view） | 侧栏入口 | 可见标题 | 结果 | 证据 |
|---|---|---|---|---|---|
| 1 | 首页 / 聊天（chat） | 聊天 | 聊天视图 + 欢迎语 | **通过** | boot 界面隐藏、`connection=online`、`userId=alice`；`.rail-item` 共 **14** 个且全部可见（聊天/搜索/连接器/技能/已排定/媒体库/目标/灵感/收件箱/用量/身份/新建会话/账号 alice/设置）；欢迎语与 composer 可见；0 异常；`v47-ui-home.png` |
| 2 | 技能（skills） | 技能 | 技能 | **通过** | 标题 356×26 @ (372,81)；正文 100 字（含“新增技能/我的技能/还没有技能”）；0 异常；`v47-ui-page-skills.png` |
| 3 | 已排定（scheduled） | 已排定 | 已排定 | **通过** | 标题 317×26 @ (372,81)；正文 109 字（含“新增排定任务/还没有排定任务”）；0 异常；`v47-ui-page-scheduled.png` |
| 4 | 媒体库（library） | 媒体库 | 媒体库 | **通过** | 标题 278×26 @ (372,81)；正文 721 字（加载出 alice 真实交付物列表）；0 异常；`v47-ui-page-library.png` |
| 5 | 目标（goals） | 目标 | 目标 | **通过** | 标题 351×26 @ (372,81)；正文 114 字（含“新增目标/追踪中的目标/还没有目标”）；0 异常；`v47-ui-page-goals.png` |
| 6 | 灵感（ideas） | 灵感 | 想法 | **通过** | 标题 520×26 @ (372,81)；正文 490 字（含“试试这些”建议卡片）；0 异常；`v47-ui-page-ideas.png`。注：侧栏文案为“灵感”，页内标题为“想法” |
| 7 | 收件箱（inbox） | 收件箱 | 收件箱 | **通过** | 标题 312×26 @ (372,81)；正文 585 字（加载出真实通知列表，侧栏未读徽标 10）；0 异常；`v47-ui-page-inbox.png` |
| 8 | 用量（usage） | 用量 | 用量 | **通过** | 标题 156×26 @ (372,81)；正文 417 字（今日 13/50、近 14 天图表、总计）；0 异常；`v47-ui-page-usage.png` |
| 9 | 身份（identity） | 身份 | 身份 | **通过** | 标题 499×26 @ (372,81)；正文 328 字（名字/人格/语气/语言/导入导出）；0 异常；`v47-ui-page-identity.png` |
| 10 | 连接器（connectors） | 连接器 | 连接器 | **通过** | 标题 255×26 @ (372,81)；正文 308 字（内置浏览器 MCP + 已启用 Trip.com HTTPS 连接器 + 新增连接器表单）；0 异常；`v47-ui-page-connectors.png` |

每页均单独检查：`visibleRoots` 只有当前页面；`chatHidden=true`；boot 界面隐藏；无 `正在载入…` 卡住；无 `…失败` 提示。所有页面切换后等待 1.2s 再快照。

## 设置面板

点击侧栏「设置」→ `.sheet-layer.is-open`，标题 `设置`（面板 943×749 @ 208,156）。

| 检查项 | 结果 | 证据 |
|---|---|---|
| 个人化记忆 | 通过 | `.memory-panel` 存在；`启用个人化记忆` 复选框存在且勾选；`自订指令` textarea 存在；`记忆条目`、`新增记忆` 输入框存在；状态文案“记忆存放在 gateway，只对当前账号生效；每次任务会自动带入。” |
| 权限中心 | 通过 | `.v37-perms` 存在；标题 `权限中心` 可见；自动批准开关存在；`添加站点` 区块完整：域名输入框（placeholder `github.com 或 *`）、模式下拉（`always`=始终允许、`never`=始终拒绝）、`添加` 按钮存在且可用；提示与状态文案正常加载 |
| 账号密码 | 通过 | 账号列表 `A alice 当前`；`设置账号密码` 按钮存在、可见且可用 |
| 其他 | 通过 | MioAgent 名称输入、记忆面板、权限面板均可见；未点击保存/添加/移除，直接用 `×` 关闭后 `is-open=false` |

截图：`v47-ui-settings.png`（打开时）、`v47-ui-settings-perms.png`（滚动到权限中心表单）。

## 浏览器卡片

- 运行前/后 `GET /api/mirror/sessions` 均为 `{"sessions":[]}`，网关没有活动浏览器会话；在默认首页上 `#browser-slot` 隐藏（`activeSessionId=null`），不会出现常驻卡片。
- 为在不创建真实会话/任务的前提下检查卡片样式，脚本在页面内 `import('/js/net/api-client.js')` 后仅发送本地合成的 `sandbox.ready` 事件，让真实的 `browser-viewport.js` 卡片挂载到 `#browser-slot`，测量后发送 `sandbox.release` 清除（仅影响临时 Chrome profile，不写网关数据）。
- 实测（`v47-ui-browser-card.png`）：

| 检查项 | 结果 | 实测值 |
|---|---|---|
| 默认紧凑形态 | 通过 | `.browser-card` 非 `.is-expanded`；外部尺寸 **520×191.1px**；`max-width:520px`、`max-height:200px`、`border-radius:12px`、`box-shadow:none`、`padding:9px 12px 10px`、`gap:7px` |
| 缩略图与打开按钮 | 通过 | `.browser-card__thumb` 494×94px（“等待浏览器启动”占位）；`.browser-open-btn` 104×30px，文案“打开浏览器”可见 |
| 浏览器为辅助 | 通过 | `.browser-stage`、`.browser-card__controls`、`.browser-card__close`、`.browser-card__note`、`.browser-card__live`、`.browser-card__mode` 在紧凑形态均为 `display:none` |
| AI 文本为主 | 通过 | `#chat-inner` 子节点顺序 `welcome-slot → stream-slot → browser-slot`（卡片在 AI 流之后）；聊天列宽 720px，卡片宽 520px（更窄）；欢迎语/建议卡片仍是主视觉 |
| 异常 | 通过 | 该步骤 0 JS 异常、0 console error、0 失败资源 |

## 错误清单

最终运行采集结果：

- **`Runtime.exceptionThrown`（pageerror）**：0
- **`Runtime.consoleAPICalled` error/assert**：0
- **`Log.entryAdded` error 级**：0（排除下方已知 CSP meta 告警后）
- **`Network.responseReceived` 状态码 ≥400**：0
- **`Network.loadingFailed`**：0
- **console 全部消息**：0；warning 0；已知浏览器诊断 1 条

唯一一条浏览器安全诊断（`Log.entryAdded`，level=`error`，source=`security`，发生在 home 加载）：

> `The Content Security Policy directive 'frame-ancestors' is ignored when delivered via a <meta> element.`

- 来源：`web/index.html` 的 CSP `<meta>` 中带有 `frame-ancestors 'none'`；Chrome 会忽略 `<meta>` 中的该指令并打印此诊断（V46 已记录过同类现象）。
- 性质：**不是 JS 异常，也不影响页面功能**；测试中将其单独归类为 `knownWarnings`，不计入 “no JS exception / console error” 失败。
- 影响：若希望 `frame-ancestors` 真正生效需改用 HTTP 响应头；若不需要防嵌入，可删除该指令以消除这条安全日志。

### 首轮运行的环境瞬断（非前端缺陷）

第一次执行（22:25:45 左右）时，网关进程在测试中途被外部重启：`pid 76668 → 82605`（新进程启动时间 22:25:47），导致 3 个请求瞬间 `ERR_CONNECTION_REFUSED`：

- `GET /api/mirror/skills`（技能页）
- `GET /api/mirror/scheduled`（已排定页）
- `POST /api/mirror/sandbox/control`（应用自带的控制通道注册）

页面标题、布局与其余功能仍正常；之后网关稳定（pid 82605）重跑，64/64 全通过，上述请求全部成功。**本子代理没有重启网关**；如该重启并非 lead 预期，请自行核对来源。首轮数据未计入最终结论。

无头 Chrome 自身 stderr 另有 UPower D-Bus 不可用、以及断网环境下的 SSL 握手失败输出；这些未进入页面 console，也未产生页面资源加载失败（loadingFailed=0），属于浏览器环境噪声。

## 需要 lead 修的问题

1. **[低 / 非阻塞] CSP meta 中的 `frame-ancestors`**：建议改为 HTTP 响应头（或在确认不需要时从 `<meta>` 去掉），以消除浏览器安全日志；不影响当前渲染与功能。
2. **[低 / 文案一致性，可选] 侧栏“灵感” vs 页内标题“想法”**：两处命名不一致；如需要统一可改其一。不视为功能缺陷。
3. **[环境，待确认] 首轮测试期间网关被外部重启**（pid 76668→82605）：非本子代理操作，稳定后复跑无异常；请确认是否为 lead 的预期操作。

**功能性 UI 问题：无。**

## 只读与边界核对

- 网关 pid：`82605` → `82605`（最终运行前后不变）；未重启。
- 活动浏览器会话：`GET /api/mirror/sessions` 运行前/后均为 `{"sessions":[]}`；未创建真实浏览器会话。
- 未发送任何任务、未取消任务、未删除任何东西、未保存设置、未点击“添加/移除站点”、未改权限 scopes。
- 应用只读 GET 请求之外，唯一的非 GET 是自身启动时例行的 `POST /api/mirror/sandbox/control`（`{}`，控制通道注册，非业务数据写入）；未出现 `/api/mirror/tasks`、DELETE 或 approval-scopes 写入请求。
- 未触碰 Muse 标签页/其用户数据；未改任何产品代码；未改 8790 的真实数据。
- 临时 Chrome profile 已删除；未留下测试进程。

## 证据文件（均在 `.lead-chrome-test/`）

- `v47-ui-smoke.mjs` — 测试脚本（可复跑：`node .lead-chrome-test/v47-ui-smoke.mjs`）
- `v47-ui-result.json` — 全量结构化结果（64 项检查、逐页 DOM 快照、错误列表、网关 pid/会话）
- `v47-ui-smoke.log` — 运行日志
- 截图：`v47-ui-home.png`、`v47-ui-page-{skills,scheduled,library,goals,ideas,inbox,usage,identity,connectors}.png`、`v47-ui-settings.png`、`v47-ui-settings-perms.png`、`v47-ui-browser-card.png`
- 报告：本文件 `V47-UI-SMOKE.md`

## 未改动的路径

- 未改 `web/`、`mirror-gateway/`、`dsh-standalone/` 下任何产品代码。
- 未重启/停止/修改 8790 网关进程。
- 未修改 8790 数据（任务、会话、收件箱、设置、权限 scopes 等）。
- 未触碰 Muse 标签页及浏览器用户数据。
- 仅写入：`V47-UI-SMOKE.md`、`.lead-chrome-test/v47-ui-*`。
