# 前端代码审查 — v76（v74 时间线/外壳/连接器 + v76-i18n 接入中）

**一行总结**：v74 的界面主体已经落地，但消息组哈希/回执、分支复制、活动面板关闭与断点状态存在跨刷新/跨会话的一致性缺陷；v76-i18n 目前是半接入状态，已使 v74 回归测试因默认英文而失败，且 CSS 断点与 `isDesktop()`/测试不一致，建议修完 P1 再合并。

> 审查快照：2026-12-19T23:15+08:00（Asia/Shanghai），HEAD `b7a53f9`；工作区同时存在 v76-i18n、v76-activity、v76-sandbox-net 的未提交改动。只读审查，未修改产品代码/测试。行号为快照时刻；i18n 仍在修改时，定位请同时按函数名/选择器。

## 范围

- `web/js/**`：`app.js`、`components/*`、`state/*`、`net/api-client.js`、`utils/*`、新增 `i18n.js`
- `web/css/**`：`all.css`/`all.manifest.json`、`v74-*.css`、`v35-layout.css` 等
- `web/index.html`
- 辅助验证：`.lead-chrome-test/v74-timeline-test.mjs`、`.lead-chrome-test/v74-shell-test.mjs`

## P0

未发现 P0（未发现崩溃、数据丢失或安全漏洞）。

## P1

### P1-1 消息组哈希 / 用量 / 结束时间：数据契约断裂，`groupId` 不是持久化字段

- **现象**：
  - `messageGroupId` 由 `taskId + messageId/id + text` 推导，`ensureMessageGroupId` 只在内存里补；`normalizeMessage` 不保存 `groupId`、`tokens`、`usage`、`finishedAt`，重载后 `conversationStateFor` 会重新推导。
  - 网关 `chat.message` 处理器只把 `messageId/text/delta/stream/ts/suggestions/taskId` 交给 `applyAgentMessage`，不接收 `groupId`/`tokens`/`finishedAt`；`mirror-gateway/agent-core/event-stream.js` 的 `chat.message` 也不产生这些字段。因此“优先使用服务端 `groupId`”的路径是死代码，`用量`/`结束时间`两个操作在真实会话中不会出现。
  - 当前 DSH 全量快照路径下，同一 `taskId+messageId+text` 重算结果相同，因此“重载即变”不是必然；但只要首帧后文本更新（流式 delta、重复快照、后续编辑），首帧写入的 `groupId` 不会更新，重载后按最终文本重算就会变。`chat.message` 的 `delta` 分支支持这种场景。
  - 两套 fallback 算法不一致：`chat-stream.js` 本地 fallback 是 16 hex（`id+taskId+text`），`app.js` 是 20 hex（`taskId+messageId+text`）。`groupId` 缺失时，显示出来的哈希与 `reportMessage` 计算的 `groupId` 可能不同。
- **证据**：
  - `web/js/app.js:569-583`（`messageGroupId`/`ensureMessageGroupId`）、`web/js/app.js:641-703`（`applyAgentMessage`）、`web/js/app.js:2864`（`chat.message` 调用）、`web/js/app.js:1338`（保存快照）
  - `web/js/state/conversations.js:280-319`（`normalizeMessage` 丢弃 `groupId/tokens/usage/finishedAt`）
  - `web/js/components/chat-stream.js:262-315`（`tokenNumber`/`messageTokenCount`/`finishedClock`）、`:439-451`（用量/结束时间渲染）、`:245-260`（16-hex fallback）
  - `mirror-gateway/agent-core/event-stream.js:199-220`（真实 `chat.message` 字段）
- **影响**：消息组哈希/举报引用的 `groupId` 不具备持久化契约；流式或重复快照下哈希会变；v74 的“用量/结束时间”是测试注入才会出现的假功能；测试只验证了手工字段，无法证明真实链路。
- **修复建议**：在 `normalizeMessage` 中持久化 `groupId`、`tokens`/`usage`、`finishedAt`；在 `chat.message` 处理与 `applyAgentMessage` 中接收网关字段；`groupId` 一旦生成就固定（不要每次从可变文本推导），fallback 改为从不可变标识（`taskId+messageId`）推导；统一 `chat-stream` 与 `app` 的哈希算法；若服务端要提供 `groupId`，在协议层补上并在 UI 中优先使用。
- **验证方法**：单测：构造带 `groupId/tokens/finishedAt` 的 `chat.message`，经 `applyAgentMessage` 后断言字段保留；保存/重载后断言 `groupId` 不变；对同一消息先发 delta 再重载，断言哈希不变；断言 `reportMessage` 的 `groupId` 等于界面显示的哈希。

### P1-2 分支会话复制 `taskId`：回执卡错乱、跨会话缓存污染与请求风暴

- **现象**：`buildBranchTurn` 把整轮消息原样复制（含 `taskId`、`messageId`），`createConversation` 的 seed 只保存 `messages`，新会话的 `taskRuns/taskTurns` 为空。`messageNode` 对任何带 `taskId` 的 agent 消息都会创建 `.receipt-card-slot` 与 `.grader-card-slot`；`syncReceiptCards` 用 `receiptCards` Map 按 `taskId` 复用卡片，而 `receipt-card.update` 在 `attemptedKey === task:<taskId>` 时直接 return，切换会话/`conversationId` 不会重新加载。
  - 分支会话里，`getReceipt(oldTaskId)` 会 404（回执 id 是随机值，不是 taskId），随后 `listReceipts(新会话 id)` 为空，于是每条复制来的回答下面都显示“暂无任务回执 / 该任务暂无回执记录”，并触发最多 6 次重试。
  - 反向切换时，同一个 `receiptCards` 卡片被复用，分支里加载的 empty 状态会带回原会话，或原会话的回执会出现在分支里。
- **证据**：
  - `web/js/app.js:5398-5448`（`buildBranchTurn`，`:5446` 的 `picked` 未剥离 `taskId`）、`web/js/app.js:1796-1803`（seed 只存 `messages`）、`web/js/app.js:5462`（`branchMessage`）
  - `web/js/components/chat-stream.js:499-560`（`messageNode` 创建回执/验收 slot）、`:2491-2494`（`receiptCards`/`graderCards` Map 按 taskId）、`:3130-3162`（`syncReceiptCards`）
  - `web/js/components/receipt-card.js:1613-1624`（`task:<taskId>` 的 `attemptedKey` 早退）
  - 回执 id 生成见 `mirror-gateway/receipt/store.js:310` 附近（随机 12 hex，不是 taskId）
- **影响**：v74 的“分支新对话”功能可见地坏掉：复制来的回答全部带空回执卡，并产生多余请求；同一 taskId 在两个会话间切换时回执卡状态可能串会话。`buildTurns`/`taskRuns` 的契约也被破坏（复制的 `taskId` 在新会话没有对应 run，形成 orphan turn）。
- **修复建议**：分支 seed 时剥离 `taskId`/`messageId` 以及回执/验收关联（或显式复制 `taskRuns/taskTurns`/回执引用并重映射）；`receiptCards`/`graderCards` 的 key 改为 `conversationId + taskId`，并在 `conversationId` 变化时重置 `attemptedKey`；对当前会话没有 run 的 taskId 不调度回执重试；`buildBranchTurn` 不要复制 UI 缓存依赖的标识。
- **验证方法**：给原会话任务写入回执后分支，断言分支不出现空回执卡、不请求旧 `taskId` 回执；在分支与原会话之间来回切换，断言回执内容各自正确；统计网络请求次数。

### P1-3 活动面板的打开/关闭状态机：跨断点后关不掉，桌面右栏也不能用 Esc 关闭

- **现象**：
  - 非桌面 `openActivity()` 设置 `activityOpen:true`；窗口拉宽到桌面后，`render()` 的 `overlayActivity = activityOpen && isDesktop()` 变成 true，整页活动页出现，同时右栏也在。
  - 此时点整页活动页或右栏的关闭按钮，`closeActivity()` 走桌面分支，只设置 `rightPanelVisible:false`，不清 `activityOpen`，整页活动页关不掉；只能按 Esc。
  - `openActivity()` 的桌面分支本身也不清旧的 `activityOpen`；`Escape` 只处理 `activityOpen`，不关闭桌面右栏（`rightPanelVisible`）。
  - `.lead-chrome-test` 的 v76-activity 实机验证也记录了同一现象（34 项中唯一失败项）。
- **证据**：
  - `web/js/app.js:3979-4007`（`openActivity`/`closeActivity`）、`web/js/app.js:5917-5935`（`render` 的 `overlayActivity`/`activity-hidden`）、`web/js/app.js:6150-6156`（Esc 处理）
  - `.lead-chrome-test/v76-activity-check.mjs`（活动面板实机检查；报告见 `ACTIVITY-PANEL.md` §1.2）
- **影响**：用户从窄屏切到宽屏后会被困在整页活动页；按钮关闭无效；键盘用户无法用 Esc 关闭桌面右栏；活动面板出现“整页 + 右栏”双实例。
- **修复建议**：`closeActivity()` 同时清 `activityOpen` 和 `rightPanelVisible`；`openActivity()` 桌面分支清 `activityOpen`；在 `resize`/`matchMedia` 变化时把 `activityOpen` 归一到当前形态；Esc 在桌面分支关闭 `rightPanelVisible`；如果采纳 v76-activity 的一级页面方案，统一用 `view` 而不是 `activityOpen`。
- **验证方法**：Chrome 在 1264 打开活动抽屉 → 拉宽到 1440 → 点关闭，断言整页活动消失且右栏收起；在 1440 打开右栏后按 Esc，断言收起；再跑 `v76-activity-check.mjs`。

### P1-4 连接器存在新旧两套 UI：设置/更多菜单仍打开旧 sheet，系统开关与文案不一致

- **现象**：v74 新增了 `connectors-page.js` 独立页面（系统连接器开关、审批语义），桌面 rail 与移动抽屉的页面入口进入新页面；但 `openMoreMenu()` 的“连接器”和设置页的“连接器（MCP）”仍调用 `openConnectors()`，打开 `app.js` 里的旧 sheet。旧 sheet 的系统连接器是只读的，并仍显示 `内建 · 所有账号`，没有 per-account 开关，也没有 v74 的审批说明。抽屉里“连接器”更多行也仍走旧 sheet。
- **证据**：
  - `web/js/app.js:4149`（更多菜单）、`web/js/app.js:5175-5193`（设置页按钮）、`web/js/app.js:4254`（旧 `openConnectors`）、`web/js/app.js:4330`（`内建 · 所有账号`）
  - `web/js/components/drawer.js:112`（抽屉更多行仍 `openConnectors`）
  - 新页面：`web/js/components/connectors-page.js`；入口：`web/js/components/desktop-rail.js` 的 `NAV_ITEMS`
- **影响**：用户从设置/更多菜单进入时看不到 v74 的系统连接器开关；旧文案“所有账号”与新 per-account 语义矛盾；同一功能两套代码，后续修一处漏一处。
- **修复建议**：让 `openMoreMenu`/设置/抽屉统一调用 `setView('connectors')` 或直接复用 `createConnectorsPage` 组件；删除 `openConnectors()` 旧 sheet；如果旧 sheet 必须保留，至少在其中接入系统开关并修正文案。
- **验证方法**：分别从 rail、移动抽屉、更多菜单、设置页进入连接器，断言都显示系统连接器开关；全局搜索 `内建 · 所有账号`、`openConnectors` 无残留（或只剩重定向）。

### P1-5 v76-i18n 默认语言不可控：v74 回归测试在默认环境失败

- **现象**：
  - `getLocale()` 未显式设置时用 `navigator.language`；Node 24 的 `navigator.language` 是 `en-US`，headless Chrome 也是英文，于是离线测试和浏览器测试进入英文模式。
  - 快照时 `node .lead-chrome-test/v74-timeline-test.mjs` 为 `7 passed, 6 failed`（失败项包括 “运行中 · …”、`用量 12.3k tok`、`查电影票` 等中文断言）；把 `navigator.language` 固定为 `zh-CN` 后 13/13 通过。`v74-shell-test.mjs` 也因 tab 标签变成 `List|Approvals|Identity|Activity` 以及 `aria-label="活动与任务"` 选择器失效而失败/抛错。
  - 测试没有固定 locale；i18n 组件大量把可访问名从中文改为英文，测试仍按中文文本/aria-label 查找。
- **证据**：
  - `web/js/i18n.js:1790-1810`（`detectDefaultLocale`）、`:1835-1843`（`getLocale`）、`:1844-1866`（`setLocale`）
  - `web/js/components/desktop-rail.js:10`、`web/js/components/activity-page.js`、`web/js/components/muse-header.js` 等改为 `t()`
  - `.lead-chrome-test/v74-timeline-test.mjs` 的 `assert.equal(title, '正在搜索网页')`、`'用量 12.3k tok'`、`startsWith('运行中 · ')`
  - `.lead-chrome-test/v74-shell-test.mjs:86` 的 1280 CSS 断言、`:368` 的 `aria-label="活动与任务"` 选择器
  - 实际运行：默认 `7 passed, 6 failed`；强制 `zh-CN` 后 `13 passed, 0 failed`
- **影响**：v74 的回归测试在默认 CI/Node/Chrome 环境下失败，掩盖真实回归；测试依赖宿主语言，不稳定。
- **修复建议**：测试启动时显式 `setLocale('zh')`（或通过 `localStorage`/环境变量固定）；测试选择器改用 `data-*`/role，不依赖中文文本；补一条 `setLocale('en')` 的渲染测试；若产品要求默认中文而非跟随浏览器，需明确调整 `detectDefaultLocale`。注意 v76-i18n 仍在修改，修复后请重新跑上述两条测试。
- **验证方法**：分别用默认环境、`setLocale('zh')`、`setLocale('en')` 跑 `v74-timeline-test.mjs` 与 `v74-shell-test.mjs`；断言无中文选择器依赖。

### P1-6 断点半改：`isDesktop()`/v74-shell 改到 1100，但 v35 的 1024–1279 抽屉块仍覆盖，测试仍按 1280

- **现象**：
  - 工作区把 `v35-layout.css` 的第一个三栏断点从 1280 改成 1100，`v74-shell.css` 多处也改成 1100；`app.js` 的 `isDesktop()` 现在是 `(min-width: 1100px)`。
  - 但 `v35-layout.css` 仍保留 `@media (min-width: 1024px) and (max-width: 1279px)` 两栏 + 固定抽屉块，且它在该文件后部，会覆盖 1100 块。因此 1100–1279 实际仍是抽屉，而 JS 认为是桌面：`openActivity()` 只设置 `rightPanelVisible`，面板在 CSS 里是 off-canvas 固定抽屉，点“活动”看不到面板。
  - `v74-shell-test.mjs:86` 仍要求 `@media (min-width: 1280px)`，静态检查失败；`isDesktop()` 的 1100 与 `v74-shell.css`/v35 的实际形态不一致。
- **证据**：
  - `web/css/v35-layout.css:71`（1100 三栏）与 `:141`（1024–1279 两栏/抽屉，后者覆盖）
  - `web/css/v74-shell.css:126,138,201,247`（1100 断点）
  - `web/js/app.js:1196-1199`（`isDesktop` 1100）
  - `.lead-chrome-test/v74-shell-test.mjs:86`（1280 断言）；实际运行静态检查 `FAIL css: desktop tabs show icon + label`
  - `ACTIVITY-PANEL.md` §1.1 已记录该半改状态
- **影响**：1100–1279 活动面板点击无效/形态错乱；桌面判定与 CSS 不一致；测试红；后续维护者会被注释与代码矛盾误导。
- **修复建议**：二选一并一次性改全：① 回到 1280：恢复 v35/v74-shell/app.js/测试到 1280；② 真正改为 1100：把 v35 的 `1024–1279` 抽屉块改成 `1024–1099`（或删除），同步 `v74-shell.css`、`isDesktop()`、所有 `matchMedia`、`v74-shell-test`，并补 1099/1100/1279/1280 的视口检查。
- **验证方法**：Chrome 在 1024/1099/1100/1279/1280 检查右栏是 push 还是 drawer；点“活动”断言可见；运行 `v74-shell-test.mjs` 静态与浏览器检查。

## P2

### P2-1 隐藏的右栏/抽屉仍可 Tab 聚焦，缺少 `inert`/焦点管理

- **现象**：桌面 `activity-hidden` 只用 `opacity:0; pointer-events:none` 隐藏面板；窄屏抽屉用 `translateX(102%)` 移出屏幕；两者都没有 `inert`/`aria-hidden`。`render()` 只切换 class，不管理焦点。键盘用户可以 Tab 到看不见的右栏按钮；打开抽屉/右栏时也没有把焦点移入或做焦点陷阱。
- **证据**：`web/css/v74-shell.css:139-150,222-250`；`web/js/app.js:5917-5935`（只加 `activity-hidden`）；`web/index.html` 的 `#desktop-activity` 无动态 `inert`。
- **影响**：WCAG 2.4.3/4.1.2 风险；键盘/读屏用户进入不可见控件，焦点丢失。
- **修复建议**：面板隐藏/抽屉关闭时设置 `inert` 与 `aria-hidden="true"`；打开时移除并移动焦点到面板标题/关闭按钮；关闭时把焦点还给触发按钮；过渡结束后再 `visibility:hidden`。
- **验证方法**：Playwright 键盘 Tab 遍历，断言隐藏面板控件不可聚焦；打开后焦点在面板内；关闭后焦点回到触发按钮。

### P2-2 移动端触控目标回退：时间线头部 26px、连接器开关不足 44px

- **现象**：`all.css` 的移动端规则给 `.run-group__head` 设了 `min-height:44px`，但后加载的 `v74-timeline.css` 用同优先级、无条件规则把它覆盖回 `26px`。新增的 `.connector-toggle`（约 26px 高）也不在移动端 44px 列表中。
- **证据**：`web/css/all.css:9699-9712`（44px 列表）、`web/css/v74-timeline.css:34-36`（26px）；`web/css/v74-connectors.css:15-30`（toggle）。
- **影响**：手机端点时间线条/系统连接器开关容易误触；与项目既有 44px 移动规范不一致。
- **修复建议**：把 26px 限定到桌面（如 `@media (min-width: 721px)`），在 v74-timeline 的移动 media 中恢复 44px；把 `.connector-toggle` 加入 44px 列表或设置 `min-height:44px`。
- **验证方法**：移动视口 computed style 检查 `min-height`；实际点击/触摸目标尺寸。

### P2-3 “重新生成”与“重试”重复；无 `taskId` 时回退到最新任务；`withoutMemory` 是死分支

- **现象**：对带 `taskId` 的 agent 消息，`retryMessage` 与 `regenerateMessage` 都调用 `retryRun(taskId)`，两个按钮行为相同。`regenerateMessage` 在消息没有 `taskId` 时回退到“最后一条有 taskId 的 agent 消息”，可能重试错误的轮次；`retryMessage` 用的是“最近的前一条 user 消息”。`regenerateMessage(message, {withoutMemory:true})` 的选项没有任何 UI 传入，`sendPrompt` 为此新增的 `contextOverrides` 合并逻辑目前不可达。
- **证据**：`web/js/app.js:5475-5511`（`regenerateMessage`）、`web/js/app.js:5678`（`retryMessage`）、`web/js/app.js:3614`（`sendPrompt` 的 `contextOverrides` 合并）；`web/js/components/chat-stream.js:379-425`（两个按钮）。
- **影响**：用户看到两个近义按钮却做同一件事；旧消息/无 taskId 时可能重试错轮次；死代码增加维护成本。
- **修复建议**：明确产品语义：要么删除“重新生成”，要么做成“重新生成（不带记忆）”等带选项的菜单并接线 `withoutMemory`；无 `taskId` 时复用 `retryMessage` 的“最近前一条 user”逻辑；删除不可达分支。
- **验证方法**：对带/不带 taskId 的 agent 消息点击两个按钮，断言发出的 `prompt`/`retryOf` 正确；断言 `withoutMemory` 的入口存在并生效（或已删除）。

### P2-4 举报复用 `rating:'down'`，服务端丢弃 `groupId/hash`

- **现象**：`reportMessage` 提交 `rating:'down'`、`groupId`、`hash`、`comment`；但 `handleFeedbackSubmit` 只保存 `messageId/conversationId/taskId/rating/excerpt/comment`，`groupId/hash` 被丢弃。举报与“踩”在反馈统计/偏好提示里无法区分。
- **证据**：`web/js/app.js:5513-5550`（`reportMessage`）；`mirror-gateway/server.js:6634-6656`（反馈入库字段）；`chat-stream.js:468-482`（举报按钮）。
- **影响**：举报会污染“踩”的偏好数据；结构化消息组信息丢失；后续分析无法定位消息组。
- **修复建议**：反馈协议增加 `kind:'report'` 或独立举报接口/store 字段，持久化 `groupId/hash`；举报不要复用 `rating:'down'`，或在统计中区分；UI 文案与后端语义对齐。
- **验证方法**：提交一次举报，读取反馈 store，断言记录有 report 类型/groupId/hash；断言偏好提示不把它当普通踩；再提交一次踩，断言两者可区分。

### P2-5 连接器审批弹窗的可访问性与错误路径

- **现象**：`promptConnectorApproval` 用 `<dialog class="confirm">`，但不像 `createConfirmDialog` 那样设置 `aria-labelledby`/`aria-describedby`；没有显式焦点目标（`showModal` 默认聚焦第一个按钮“拒绝”）；按钮与标题全部硬编码中文，未接入 i18n；4 次重试耗尽后统一抛“任务回应无法解析”，误导用户；“拒绝”只是拒绝连接器，任务仍会继续创建，但文案像取消任务。
- **证据**：`web/js/app.js:3446-3495`（弹窗）、`web/js/app.js:3634-3652`（409 重试循环与错误）；对照 `web/js/components/confirm-dialog.js:10-40` 的 aria 写法。
- **影响**：读屏用户听不到标题/说明；键盘焦点落在拒绝上但未说明；英文界面仍中文；多次 409 时错误文案不准确；用户可能误解拒绝语义。
- **修复建议**：复用 `createConfirmDialog` 或补 `aria-labelledby`/`aria-describedby` 与焦点管理；接入 `t()`；循环耗尽时抛专门的 `CONNECTOR_APPROVAL_RETRY_EXHAUSTED`；文案明确“拒绝连接器后任务仍会继续（不使用该连接器）”。
- **验证方法**：键盘/读屏走查弹窗；断言 Esc/拒绝/仅此一次/本对话始终允许的结果；模拟连续 409 四次，断言错误文案；英文界面断言无中文。

### P2-6 消息操作行在移动端过密；静态信息用 `span[aria-label]` 可靠性不足

- **现象**：v74 给每条 agent 消息加了 branch/regenerate/usage/end-time/hash/report，加上原有 copy/retry/up/down/share，共 9 个按钮 + 2~3 个静态信息；移动端 `@media (hover:none)` 让整行常显并换行，占据大量纵向空间。`staticAction` 用 `<span>` 承载 `aria-label/title`，在通用角色上 `aria-label` 不一定被读屏暴露。
- **证据**：`web/js/components/chat-stream.js:366-377`（`staticAction`）、`:379-483`（`agentActions`）；`web/css/all.css:6253-6274`（hover/focus 显示）、`:9699-9712`（移动端 44px）。
- **影响**：移动端每条回答被操作行挤压；读屏对用量/结束时间信息可能读不到或读重复。
- **修复建议**：把低频操作（branch/regenerate/hash/report）收进“更多”菜单；静态信息改为 `role="text"` 或普通可读文本（或 `<dl>`/`<output>`），不要只靠 `aria-label`；移动端考虑折叠操作行。
- **验证方法**：390px 截图检查操作行高度；读屏/axe 检查静态信息可读；键盘可达性。

### P2-7 时间线模式切换后旧模式的展开覆盖会“复活”；`expandedRunModes` 与定时器不清理

- **现象**：`expandedRunModes` 是模块级 Map，按 group key 记录“在哪个模式下手动展开过”；`hasModeOverride` 只比较 `expandedRunModes.get(key) === mode`。因此“在 current 展开 → 切 collapsed（收起）→ 切回 current”会因 Map 仍记录 current 且 `expandedRuns[key]=true` 而重新展开，和注释“a mode switch starts from the new mode's default”/测试名“resets mode-scoped expansion”不一致（现有测试没覆盖“切回原模式”这一序列）。另外 `applyRunExpanded` 的 640ms 定时器不保存/不取消，快速连点会提前移除新动画 class；`destroy()` 也不清 `expandedRunModes`。
- **证据**：`web/js/components/chat-stream.js:1998-2010`（`hasModeOverride`）、`:2123`（`expandedRunModes.set`）、`:1936-1948`（`toggleRunGroup`）、`:1970-1995`（定时器）、`:2499`（Map）、`:3450` 附近（`destroy`）。
- **影响**：模式切换后行可能意外展开；快速点击动画闪烁；聊天流重建时残留旧展开状态。
- **修复建议**：明确语义：若“切换模式回到默认”，在模式变化时清除该 key 的 mode override（或把 override 与 mode 绑定并在切回时不恢复）；定时器按 group 保存并在新点击/销毁时清除；`destroy` 清 Map 或改为实例级。
- **验证方法**：新增测试：current 展开 → collapsed → current，断言不自动展开；快速双击 head，断言 class 稳定；remount/destroy 后断言无残留。

### P2-8 分支功能的边界：不能从用户消息触发；seed 保存失败仍报成功；分支丢失过程数据

- **现象**：`buildBranchTurn` 支持 `target.role === 'user'`，但 `userActions` 只有“编辑”，没有分支按钮，用户无法从自己的提问直接分支。`createConversation` 的 seed 保存 `saveConversationState(...)` 返回值被忽略；quota/存储失败时仍 toast“已把这一轮复制到新的子会话”，实际新会话为空。seed 只复制 messages，不复制 thinking/steps/taskRuns，分支丢失这一轮的工具过程（如果产品期望复制完整轮次）。
- **证据**：`web/js/app.js:5398-5448`（user 分支处理）、`:1796-1803`（seed 保存返回值忽略）、`:5468-5471`（成功 toast）；`web/js/components/chat-stream.js:486-497`（`userActions` 只有 edit）。
- **影响**：用户消息无法分支；存储满时假成功/数据丢失；分支只得到文本，时间线过程缺失。
- **修复建议**：在 `userActions` 增加“分支新对话”（如果产品需要）；检查 `saveConversationState` 返回值，失败则回滚新会话/提示；明确分支是否复制过程数据并实现（或文案说明只复制对话）。
- **验证方法**：从用户消息分支；模拟 localStorage 配额失败；带 thinking/steps 的轮次分支后检查是否保留/说明。

### P2-9 `all.css`/manifest 与源码不同步；`--check` 在干净检出时可能误报

- **现象**：快照时 `node scripts/bundle-web.mjs --check` 退出 1，提示 `all.css`/`all.manifest.json` 缺失或过期；`v35-layout.css` 的 mtime 与 manifest 记录不一致（工作区 CSS 被 v76 改动后未重建）。网关会在运行时检测并拼接源码兜底，因此线上样式不会立刻坏，但静态产物/CI 检查是红的；manifest 内嵌 `mtimeMs` 使干净 checkout 后 `--check` 可能误报。
- **证据**：`scripts/bundle-web.mjs:264-300`（`--check` 比较 `mtimeMs`）；`web/css/all.manifest.json` 的 `sources`；实际运行 `node scripts/bundle-web.mjs --check` 输出。
- **影响**：CI/发布检查失败；`all.css` 不是当前源码的真实产物；依赖网关兜底掩盖问题。
- **修复建议**：CSS 定稿后运行 `node scripts/bundle-web.mjs` 并提交 `all.css`/manifest；`--check` 改为以内容 hash 为准（或忽略 mtime），避免干净检出误报；v74 CSS 继续按 index.html 单独加载（当前是有意设计）。
- **验证方法**：干净检出后 `node scripts/bundle-web.mjs --check` 返回 0；网关不再打印 stale 警告；对比 `all.css` 与源码内容。

### P2-10 i18n 英文覆盖仍不完整（v76-i18n 仍在进行，快照）

- **现象**：虽然 `t()` 的缺失键回退逻辑正常（扫描 `app.js`/`components/*` 的 `t()` 调用时，快照时刻已无缺失键），但仍有大量硬编码中文：`utils/dom.js` 的 `formatRelative`（刚刚/分钟前/小时前/月日）；`chat-stream.js` 的 `fallbackDescribeRunError`、`planActivityText`/`latestToolActivity` 的“正在”前缀、复制哈希 toast、根 `aria-label`、知识引用文案；`app.js` 仍有约 277 行含中文的界面/错误/默认值；`web/index.html` 的静态 aria-label 与 noscript 也是中文。全局单例 `sheet` 的关闭按钮等静态标签在语言切换后不会重建。
- **证据**：`web/js/utils/dom.js:406-416`；`web/js/components/chat-stream.js:1073-1084,1819-1830,1877-1889`；`web/js/app.js`（快照统计 277 行 CJK）；`web/index.html:2,24,28,30,34,59,62`；`web/js/components/sheet.js` 的全局单例。
- **影响**：英文界面会混入中文（日期、错误原因、运行标题前缀、toast、静态 aria-label）；i18n 语言切换不是完整双语。
- **修复建议**：把 `formatRelative`/错误原因/“正在”前缀/静态 HTML 标签纳入 i18n；`sheet` 在 locale 变化时更新静态 aria-label 或随 shell 重建；用脚本扫描未走 `t()` 的 CJK 字符串并逐项确认（数据/用户内容除外）；补 en 快照测试。
- **验证方法**：`setLocale('en')` 后遍历主要页面/空态/错误态，断言无中文 UI 文案；运行 CJK 扫描；切换语言后检查单例 sheet 的 aria-label。

### P2-11 活动按会话独立基本正确，但 `addActivity` 无会话/epoch 守卫，`activityUnread` 是全局死状态

- **现象**：`activity` 随会话快照保存/恢复（`conversationStateFor` 的 `activity: snapshot.activity`），切换会话正常；但 `addActivity` 只向当前 `state.activity` 追加，不校验 `conversationId`/`conversationEpoch`。`refreshHealth`、`createMirrorSession`、`destroySessionInternal` 等异步流程完成后若用户已切会话，可能把旧流程的日志写进新会话。`activityUnread` 是全局内存值，不持久化，也没有 UI 读取。
- **证据**：`web/js/app.js:728-741`（`addActivity`）、`:1398-1399`（快照恢复）、`:3989-3994`（清零）；`ACTIVITY-PANEL.md` §2.2 的实机/代码分析。
- **影响**：跨会话活动串写（窗口较小但真实存在）；未读数不可见且切换即归零。
- **修复建议**：给 `addActivity` 增加 `{conversationId, epoch}` 守卫，或为全局环境事件单独建流；把 `activityUnread` 做成 per-conversation 并在入口显示，或删除。
- **验证方法**：模拟慢健康检查期间切换会话，断言日志不落到新会话；检查活动入口未读数（若实现）。

## 建议测试

1. **消息组契约**：`chat.message` 带 `groupId/tokens/finishedAt` → `applyAgentMessage` 保留 → 保存/重载后仍保留；delta 更新后哈希不变；`reportMessage` 的 `groupId` 等于界面显示哈希。
2. **分支隔离**：带回执/验收的任务分支后，不出现空回执卡、不请求旧 taskId 回执；分支与原会话来回切换，回执/验收卡内容不串。
3. **活动状态机**：1264 打开活动 → 拉宽 1440 → 关闭按钮；1440 右栏 Esc；`v76-activity-check.mjs` 全绿。
4. **连接器入口一致性**：rail/抽屉/更多菜单/设置页四个入口都进入新页面并显示系统开关；旧 sheet 文案/函数无残留。
5. **断点矩阵**：1024/1099/1100/1279/1280 下右栏形态与 `isDesktop()` 一致；`v74-shell-test.mjs` 全绿。
6. **i18n 回归**：默认环境与 `setLocale('zh')`/`setLocale('en')` 下跑 v74 测试；选择器不依赖语言；en 模式无中文 UI（数据除外）。
7. **可访问性**：隐藏右栏/抽屉 `inert`；键盘 Tab 不进入不可见控件；打开时焦点入面板；移动端 44px 目标；操作行读屏。
8. **模式切换**：current 展开 → collapsed → current 不自动展开；快速点击动画稳定；remount 后状态正确。
9. **举报/反馈**：举报与踩在反馈 store 中可区分；groupId/hash 入库；偏好提示不被举报污染。
10. **CSS bundle**：`node scripts/bundle-web.mjs --check` 在干净检出返回 0；`all.css` 与源码一致。

## 已核对/未发现

- **v73 API 死代码清理**：`knowledgeStats/cancelTaskV2/askTaskQuestion/removeReceipt/listFeedback/feedbackSummary/listGrades/runGrader` 在 `web/js` 中已无调用（只剩注释）；`api.getContextPreview` 是 context-lens 的可选 fallback，不影响现有路径。
- **语法**：快照时刻 `node --check` 遍历 `web/js/**/*.js` 全部通过。
- **ui-prefs 监听器**：设置页的 `buildTimelineModeBlock` 在 sheet `onClose` 中 `dispose` 并 unsubscribe（`app.js:5038` 起、`openSettings` 的 `onClose`）；`chat-stream.destroy()` 会 unsubscribe，v76 shell remount 也会调用 destroy。当前未发现重复订阅泄漏（但 `chat-stream` 若被外部重建而未 destroy，仍需注意）。
- **正常会话的 `buildTurns`/`taskRuns` 契约**：普通会话下 footer 的分组/重试锚点正常；分支复制 dangling taskId 是例外（见 P1-2）。
- **`inert` 与 reduced-motion**：折叠的 run body 有 `inert`；v74-timeline/v74-shell 有 `prefers-reduced-motion` 规则；`applyRunExpanded` 也检查 `prefersReducedMotion()`。
- **活动按会话独立**：正常切换路径通过快照隔离，见 P2-11 的边界风险。
- **v73 CSS bundle**：网关在 bundle 过期时会拼接源码兜底，因此当前工作区样式仍能生效；但产物未重建（见 P2-9）。

---

*审查快照：HEAD `b7a53f9` + 上述未提交改动。v76-i18n 仍在运行时，P1-5/P1-6/P2-10 可能随后续修改变化，请在合并前重新运行两条 v74 回归测试与 `scripts/bundle-web.mjs --check`。*
