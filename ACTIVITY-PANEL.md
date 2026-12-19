# 活动面板形态调研（v76-activity）

> **结论先行**：1264px 下用户看到的是 320px 固定抽屉（`position: fixed`，不挤压聊天）；它不是「活动」内容的问题，而是**形态问题**：一个本该是次级、按需查看的「活动与任务」被做成了半常驻的右栏，≥1280 默认常驻，<1280 又退化成遮罩抽屉，而且 4 个 tab 与左栏的收件箱 / 身份 / 聊天时间线重复。  
> **推荐 B（一级页面）**：把「活动与任务」改成主区的一级页面（Muse 的「动态 / 资源库」做法），顶部「活动」胶囊和左栏「活动」入口打开；P0 先原样搬 4 个 tab，P1 再把 tab 收敛为「动态 / 状态」，批准归收件箱、身份归身份页。若必须保留「边看边聊」，用 B2 无遮罩浮层；A 只建议作为临时止血，C 不推荐。  
> **只写报告，未改产品代码**。新增文件：本文件、`.lead-chrome-test/v76-activity-check.mjs`（临时验证脚本）及测试截图 / JSON。

- 报告时间：2026-12-19 23:05（Asia/Shanghai）
- 基线：`HEAD b7a53f9`（用户反馈的 1264 抽屉行为）
- 实机验证：`http://127.0.0.1:8790`，headless Chrome，一次性 `?user=v76-activity-*`，1264×900 / 1440×1000 / 1024×900 / 390×844；未重启网关，未触碰用户浏览器。
- **并行改动提醒**：写作期间工作树有 v76-i18n 的未提交改动（`web/css/v35-layout.css`、`web/css/v74-shell.css`、`muse-header.js`、`desktop-rail.js`、`activity-page.js` 等页面组件、`composer.js`、`welcome-view.js`、新增 `i18n.js`）。其中 `v35-layout.css` / `v74-shell.css` 把**部分** 1280 断点改成了 1100，但 `app.js` 的 `isDesktop()` 仍是 1280，`v35-layout.css` 的 1024–1279 抽屉块也仍在。因此当前工作树的 1264 实测是「仍是抽屉，但标签已显示、遮罩在 1100–1279 被隐藏」的**半改状态**。本文会同时标注 HEAD 与工作树，避免把半改结果当最终现状。**行号以 HEAD 为准**；i18n 改动可能使 `activity-page.js` / `muse-header.js` / `desktop-rail.js` 的行号偏移，落地时请按函数 / 选择器定位。

---

## 1. 现状

### 1.1 断点与布局

| 视口 | HEAD（用户反馈时，按代码） | 当前工作树（v76-i18n 半改中） | JS `isDesktop()` | 实际形态 |
|---|---|---|---|---|
| **1264×900** | 200px rail + 1064px chat 两列；右栏 `position: fixed`、320px、`translateX(102%)`，点开滑入；遮罩可见；4 个 tab 只显示图标 | 同一抽屉块仍生效；320px 抽屉；tab 文字已可见（v74-shell 改为 ≥1100 显示）；**遮罩被 `min-width:1100 { display:none }` 隐藏** | `false`（仍 1280） | 320px 抽屉覆盖聊天；HEAD 有遮罩、当前工作树无遮罩 |
| **1024×900** | 200px rail + 824px chat；右栏 320px 抽屉 + 遮罩；tab 仅图标 | 同 HEAD | `false` | 320px 抽屉 + 遮罩；tab 仅图标 |
| **390×844** | 单列；右栏 320px 抽屉 + 遮罩（覆盖 320/390 = 82% 宽度）；tab 仅图标 | 同 HEAD | `false` | 320px 抽屉 + 遮罩；tab 仅图标 |
| **1280–1439** | rail 200 + chat 自适应 + 右栏 240；`position: static` 推挤 | 同 HEAD | `true` | 常驻三栏；右栏 240 |
| **1440–1535** | 右栏 280（`--activity-w`） | 同 HEAD | `true` | 常驻三栏；右栏 280 |
| **≥1536** | 右栏 300 | 同 HEAD | `true` | 常驻三栏；右栏 300 |

关键证据（HEAD 代码）：

- `web/js/app.js:1105-1109`：`isDesktop()` 明确用 `(min-width: 1280px)`；注释写「Three-column desktop starts at 1280px」。
- `web/css/v35-layout.css`：HEAD 在 `@media (min-width: 1280px)` 设三栏；在 `@media (min-width: 1024px) and (max-width: 1279px)` 设两栏 + 抽屉。
- `web/css/v74-shell.css`（HEAD）：`@media (min-width: 1280px)` 才显示右栏顶栏、等宽 tab 文字、`activity-hidden` 收起；`@media (max-width: 1279px)` 才显示遮罩和顶栏；`@media (min-width: 1280px)` 把遮罩 `display:none`。
- 当前工作树 `git diff`：`v35-layout.css` 只把第一块 `min-width:1280` 改成 1100（但后面的 1024–1279 块仍会覆盖 1100–1279）；`v74-shell.css` 把顶栏 / 标签 / `activity-hidden` / 遮罩的 1280 都改成 1100。**JS 没有同步改**，所以 1264 的抽屉行为仍在，只是标签和遮罩变成了半改状态。
- 历史契约漂移：`CONTRACTS.md:672` 写的是「桌面 >=1100px … 右侧 300px 活动面板；宽度不足时右栏自动折叠为抽屉」，但 HEAD 实现是 1280；`DESIGN-SCORE.md:18` 也记录过「1264 为 200 导航 + 1064 主区；1440 为 200/960/280，右栏 280px 基本是空态」。断点不是一次拍定，历史上就有 1100 / 1280 两套说法。

### 1.2 打开 / 关闭路径与状态机

`web/js/app.js`：

- 默认 `ui.rightPanelVisible: true`、`ui.activityOpen: false`（`app.js:412-419`）。所以 ≥1280 时右栏**默认常驻**，不需要点「活动」。
- `openActivity()`（`app.js:3888-3905`）：
  - 桌面：`updateUi({ rightPanelVisible: true })`，把面板滚回顶部，清 `activityUnread`；**不设置 `activityOpen`**。
  - 非桌面：`ui.activityOpen: true`、`drawerOpen: false`、`rightPanelVisible: true`；清 `activityUnread`。
- `showActivity()`（`app.js:3908-3910`）只是 `openActivity()` 的别名；「更多」菜单（`app.js:4062`）和顶部「活动」胶囊（`muse-header.js` 的 `activityPill` / 移动端 `statusBtn`）都走它。
- `closeActivity()`（`app.js:3912-3918`）：桌面只设 `rightPanelVisible: false`；非桌面只设 `activityOpen: false`。
- `render()`（`app.js:5775-5807`）：`overlayActivity = Boolean(state.ui.activityOpen) && isDesktop()`；当它为真时隐藏所有 `pages`，显示 `#activity-slot` 的整页活动；同时 `workspace.activity-open` 控制抽屉。`activity-hidden` 只在 `isDesktop() && rightPanelVisible === false` 时加。
- 遮罩元素 `v74-activity-backdrop` 在 `app.js:130-140` 创建，点击调用 `closeActivity()`；Esc 在 `app.js:5994-6002` 处理（顺序：browserExpanded → activityOpen → drawerOpen）。

**状态机问题（实机确认）**：

1. `overlayActivity` 需要 `activityOpen && isDesktop()`，但 `activityOpen` 只在非桌面被 `openActivity()` 置真。也就是说，正常情况下**整页 `#activity-slot` 是死路径**：桌面用右栏，非桌面用抽屉，整页活动页永远不会显示。
2. 在 1264 点开抽屉后把窗口拉宽到 ≥1280：`activityOpen` 仍为 true，`isDesktop()` 变 true，`overlayActivity` 立刻为 true —— 中间主区突然出现整页活动页，同时右栏也在（三栏），出现两个「活动与任务」。此时点整页活动页的关闭按钮，`closeActivity()` 走桌面分支只关右栏，`activityOpen` 不清，整页活动页**关不掉**；只能按 Esc。测试脚本的 `v76-activity-check` 在 1440 实测到 `slotHidden=false, chatHidden=true, activityOpen=true`，关闭按钮点击后仍是 `slotHidden=false`；Esc 后才清掉（34 项中唯一失败项）。截图：`.lead-chrome-test/v76-activity-1440-after-widen.png`。
3. 当前工作树的半改状态：1264 遮罩被 `display:none`，`pointer-events` 虽为 auto 但元素不可见，因此**点抽屉外不能关闭**；只能点关闭按钮或 Esc。这比 HEAD 的「有遮罩可点外关闭」更差。

### 1.3 四个 tab 的真实内容

`web/js/components/activity-page.js` 的 `SEGMENTS`（`:7-12`）与 `entriesFor()`（`:32-103`）：

| tab | 数据源 | 实际展示 | 与现有页面的重复 / 问题 |
|---|---|---|---|
| **列表** | `state.tasks`（上限 30）+ `state.messages` 里的 user 消息 | 任务标题 / 状态 / 时间；用户提示词前 80 字 | 任务 + 用户提示与聊天时间线高度重复；任务状态取自 `state.tasks`，不是 `taskRuns` 时间线状态；只读、无操作 |
| **批准** | `state.approvals`（上限 60，来自会话快照） | 审批 summary / action / risk / status / 时间；只读卡片 | 与聊天内审批卡、`收件箱` 的 approval 通知重复；**只读，不能在 tab 内批准/拒绝**；只显示当前会话的审批，而收件箱的审批通知是用户级 |
| **身份** | `state.owner` + `state.health` | 浏览器控制权（human/agent）+ 执行环境（mode/browserAvailable/Docker/DSH） | 名不副实：不是 MioAgent 的身份设置；与左栏「身份」页（名字/人格/语气/语言/记忆/技能导入导出）重复且混淆；与顶栏状态 pill 重复 |
| **活动** | `state.activity`（上限 160；页面只取非 debug 的最后 40 条） | 客户端/服务端日志（连接、健康、会话、审批、错误等），按今天/昨天/较早分组 | 与 `收件箱` 是两套数据；无未读 badge、无筛选/搜索/导出；`activityUnread` 虽在累加但没有任何 UI 读取；不是完整审计 |

补充：

- 活动页的关闭按钮在 `activity-page.js:106-121`，调用 `ctx.actions.closeActivity()`；空态 CTA「从主对话开始」调用 `closeActivity(); setView('chat')`（`:252-260`）。
- 页面的空态是「暂时没有项目」，文案偏向任务；活动 tab 的空态文案才是通用「这个分类当前没有活动纪录」。在 1264 抽屉里，默认 tab 是「列表」，所以第一眼经常是任务空态。
- 面板顶部还有 MioAgent 头像 / 名字 / 状态（`activity-page.js:123-145`）；空态时 `v51-polish.css` 在 ≥1024 会隐藏头像/名字/状态，但左栏和顶栏已经有同样的 MioAgent / 空闲中，信息重复（`DESIGN-SCORE.md:79-82` 已指出）。
- 页面有两个实例：`activityPage` 挂到 `#activity-slot`（整页，正常不可达），`desktopActivityPage` 挂到 `#desktop-activity`（右栏/抽屉）；两者每次 render 都更新（`app.js:1048-1052, 5811, 5816`）。当前抽屉/右栏只显示后者。

### 1.4 为什么 1264 看起来不好看

1. **形态不对**：320px 的固定抽屉从右侧盖住聊天，用户点「活动」只是想看一个次级信息，却得到一个遮住正文的浮层；HEAD 还带一层暗色遮罩，等于「临时弹窗」的体量。
2. **内容空**：默认 tab 是「列表」，多数会话没有任务；右栏/抽屉里大面积「暂时没有项目」。`DESIGN-SCORE.md:18` 已经记录 1440 下 280px 右栏「基本是空态」。
3. **信息重复**：头像 / 名字 / 状态 / 活动入口在左栏、顶栏、右栏三处重复；「批准」重复聊天审批卡与收件箱；「身份」重复左栏身份页；「列表」重复聊天时间线。用户很难回答「我为什么要专门开这一栏」。
4. **标签只有图标（HEAD 1264）**：`v74-shell.css` 在 <1280 把 `.activity-seg__btn span` 设为 `display:none`，1264 抽屉里是 4 个无文字图标（列表 / 批准 / 身份 / 活动）；320px 宽却不肯给文字。当前工作树已把标签改回可见，但这是半改，不能当作已解决。
5. **断点跳变**：1279 是「点开才出现的遮罩抽屉」，1280 突然变成「默认常驻的第三栏」；同一产品在 1px 宽度差下从「浮层」变「固定」，且状态机没有统一，导致上面的 resize bug。
6. **移动端更极端**：390 宽时 320px 抽屉占 82% 宽度，剩下的 70px 聊天几乎不可用；标签仍只有图标；视觉上就是一个没有全屏化的全屏页。
7. **缺少细节**：无拖拽 / 调整宽度、无搜索 / 过滤、无导出、无未读 badge；遮罩点击（HEAD）和 Esc 是仅有的外部关闭方式，没有焦点陷阱。

### 1.5 Muse / ChatGPT / Claude 参考

**Muse（仓库内一手观察，`MUSE-RESEARCH.md`）**

- 左侧是**窄图标栏（无文字）**：聊天、搜索、**动态**、点子、目标、**资源库**、设置、`+` 创建空间、下载 App、底部菜单（`MUSE-RESEARCH.md:171`）。
- 聊天页右侧面板：**点头像打开**，顶部 Jolly 头像 + 名称 + 状态「空闲中」，下方 **动态 / 批准 / 身份** 三个 tab；关闭后头像停在左上角（`:173, :179`）。也就是说，右侧面板是**按需打开的 assistant inspector**，不是常驻第三栏。
- **资源库是独立页面**（左侧子导航：空间/文档/图片/视频/播客/系统文件；`：202-205`）；Space 详情可以「钉在侧栏」（`:208`），这是**用户创建的 Space** 的固定，不是活动面板的固定。
- 左栏「动态」是 Feed 页面（卡片流），与右侧面板里的 Activity log 不是同一个东西（`:215`）。
- 设置是居中模态（左列通用/浏览器/连接器/…，`:174-178`），不是右侧抽屉。

对我们的启示：

- Muse 把**持久的、可浏览的「动态 / 资源库」放在左侧一级页面**；把**与当前对话强相关的 assistant 状态/审批/身份放在按需打开的右侧 inspector**。我们现在恰好反过来：把次级 inspector 做成 ≥1280 常驻、<1280 遮罩抽屉，左侧反而有 11 个平铺页面。
- 「固定到侧栏」在 Muse 是给用户生成的 Space 的，不是给 Activity 的；所以「把活动固定上去」并不符合 Muse 的 IA。
- 我们不需要照抄 Muse 的 3 个 tab；但「持久的活动/历史 → 一级页面，临时的状态/审批 → 按需 inspector」这个分工值得照抄。

**ChatGPT / Claude（一般产品观察，本次未联网复核）**

- 仓库调研记录：Claude Artifacts「在对话旁打开、可直接编辑、可分享、可导出；Artifacts 页集中管理」（`FEATURE-RESEARCH.md:274`）。这同样说明「持久产物集中管理，临时查看在对话旁」。
- 一般观察：ChatGPT Canvas / Claude Artifacts 在宽屏是对话旁的按需面板，窄屏会变成覆盖 / 全屏；主导航仍在左侧，次级面板不默认常驻。此条属于产品常识，本次环境 web_search 不可用，未做新截图复核，故只作为方向参考，不作为硬证据。

---

## 2. 活动是否按会话独立

### 2.1 正常路径：是，按会话切换

代码链路：

1. 会话快照包含 `activity`：`web/js/state/conversations.js:499-571` 的 `normalizeConversationState` 里 `const activity = (Array.isArray(source.activity) ? source.activity : []).slice(-LIMITS.activity).map(normalizeActivity)...`，返回对象包含 `activity`（`:563`）；`LIMITS.activity = 160`（`web/js/state/limits.js:18`）。
2. 保存：`persistActiveConversation()`（`app.js:1243-1269`）把 `state.activity` 写进 `saveConversationState(id, { ..., activity: state.activity, ... })`（`:1258`）。每个会话一个 `mioagent.state.<conversationId>` key（`conversations.js:26-34, 596-610`）。
3. 切换：`switchConversation()`（`app.js:1643-1683`）先 `flushConversationSave()` 把当前会话落盘，再 `conversationStateFor(chosen)`（`:1280-1322`）从目标快照恢复，其中 `activity: snapshot.activity`（`:1307`）、`activityUnread: 0`（`:1308`）。
4. 服务端事件：控制通道按会话建连 `/ws/mirror/control/<conversationId>`（`app.js:2089-2090`），切换时 `restartControlWs()` 关闭旧连接并递增 generation（`app.js:2103-2123, 2144-2148`）；旧 socket 的 message / close 回调因 generation 不匹配被忽略。因此 `activity.log`、`approval.required` 等正常服务端活动只进当前会话。
5. `resetConversationRuntime()`（`app.js:1365-1384`）会关闭浏览器视图 socket（`closeWs()`）并重置 `localSessions`，旧 WS 回调同样有 generation 守卫。

**实机验证（v76-activity-check.mjs）**：

- 在一次性用户下创建主会话 + 子会话，分别向两个会话的 localStorage 快照写入不同的活动：
  - 主会话：`V76-MAIN-ONLY`
  - 子会话：`V76-SUB-ONLY`
- 切换主 → 子 → 主，右栏「活动」tab 的内容分别是：
  - 主：`V76-MAIN-ONLY`，不含 `V76-SUB-ONLY`
  - 子：`V76-SUB-ONLY`，不含 `V76-MAIN-ONLY`
  - 再切回主：又是 `V76-MAIN-ONLY`
- 结果：**33/34 通过**；唯一失败是 1.2 的 resize 状态机 bug，不是会话隔离。切换检查全部 PASS。

### 2.2 残留风险 / 混淆点

| 风险 | 证据 | 影响 | 建议 |
|---|---|---|---|
| **`addActivity()` 是全局写入，不带 conversationId** | `app.js:721-734`：`store.setState(state => ({ activity: [...state.activity, entry]... }))`；没有会话校验 | 任何在 `await` 之后调用 `addActivity` 的客户端流程，如果用户已切会话，会把旧流程的日志写进新会话 | 给 `addActivity(level, message, { conversationId, epoch })` 加作用域；不匹配就丢弃；或在异步流程里用 `conversationEpoch` 守卫 |
| **无 epoch 守卫的客户端活动调用** | `refreshHealth()` 的健康模式变化写活动（`app.js:1795`）；`createMirrorSession()`（`:3018, :3026`）；`destroySessionInternal()`（`:3069`）；`switchSession()`（`:3093`，同步）；`resolveSandboxReadyCredentials()` 的错误路径（`:2377`）；`connectControlWs()` close（`:2132`，有 generation 守卫） | 浏览器会话是**用户级**、不是会话级（`server.js:1359-1388` 的 `createSession` 只接收 viewport/quality/initialUrl），所以「建立/销毁浏览器」的活动落到哪个会话取决于完成时哪个会话在前台；健康检查也是全局的 | 同上；或把这类「全局环境事件」单独放一个不随会话切换的全局活动流，而不是混进会话 activity |
| **`activityUnread` 是全局内存状态，不持久化、不显示** | 只在 `app.js:396, 732, 1308, 3898, 3903` 出现；没有任何组件读取；`normalizeConversationState` 不保存它 | 切换会话直接归零；没有未读提示；未来若加 badge 会跨会话错误 | 要么删掉，要么做成 per-conversation（进快照）并在「活动」入口显示；不要用全局单值 |
| **服务端 inbox 与 activity 是两套数据** | `mirror-gateway/inbox/store.js:35-37` 的 ownerKey 是 `tenant\0user`，**不按会话**；`add` 只把 `conversationId` 当字段存（`:71`），`list` / `unreadCount` 不按会话过滤（`:85-96, :147-151`）；`handleInboxList` 也只按用户（`server.js:4505-4514`） | 收件箱的未读数是**用户级**的，跨会话；「批准」tab 的 `state.approvals` 是**当前会话**的；两者可能显示不同的审批数量 / 状态。不是代码混淆，但产品命名容易让用户以为同一个东西 | 在 UI 文案上区分「本会话活动」vs「全部通知」；如果要在活动页显示收件箱，必须加会话过滤或明确标注「所有会话」；不要直接把 inbox 塞进 activity |
| **活动 tab 不显示未读 / 不完整** | 页面只取最后 40 条非 debug（`activity-page.js:88-91`）；`activityUnread` 无 UI；无导出/筛选 | 用户看不到更早的审计记录，也看不到「有新警告」 | 一级页面可加筛选 / 导出 / 未读；至少把 `activityUnread` 或「最新 warn/error」做成入口 badge |
| **`addActivity` 不触发 `scheduleHistorySave()`** | `app.js:721-734` 只 setState；持久化靠切换 / `beforeunload`（`app.js:5981-5982`） | 极端情况下（崩溃/强杀）最近的活动可能没落盘；正常刷新 / 切换会 flush | P1 在 `addActivity` 里 debounce 保存，或至少确认 `beforeunload` 足够 |

### 2.3 独立性结论

**正常路径下，切换会话会真正切换活动，没有跨会话携带；服务端控制通道也按会话隔离。**  
但 `addActivity()` 本身没有会话参数，少数没有 epoch 守卫的客户端异步流程（建立/销毁浏览器、健康模式变化等）存在把日志写进「当前恰好在前台」的会话的窗口；`activityUnread` 是全局未持久化的死状态；服务端 inbox 是用户级、与活动是两套数据。**建议在把活动做成一级页面时一并修这三件事，而不是只搬 UI。**

---

## 3. 方案对比与推荐

### 3.1 三种形态

| 维度 | A：降低断点到 1100 / 1024，让 1264 也走 push 三栏 | B：并入左侧栏 / 页面（B1）或顶部下拉面板（B2） | C：保留抽屉，重做视觉（宽度 / 遮罩 / 动画 / 可拖拽） |
|---|---|---|---|
| 1264 表现 | rail 200 + chat 824 + panel 240；无抽屉、无遮罩、标签可见；聊天内容 max 720 仍放得下 | B1：rail 200 + 主区页面 1064；聊天被页面替换，无遮罩；B2：右上 360–400 浮层，无遮罩、不挤压聊天 | 仍是 320–400 抽屉覆盖聊天；有遮罩；可拖宽 |
| 1024 表现 | 若断点 1100：1024–1099 仍是抽屉；若断点 1024：rail 200 + chat 584 + panel 240（很挤，需自动收窄 rail 到 56 才有 728） | B1：rail 200 + 页面 824；B2：浮层 380 盖在 chat 824 上，无布局位移 | 320–400 抽屉，占 31–39%；有遮罩 |
| 390 表现 | 仍 320 抽屉（82% 宽）+ 遮罩 + 图标 tab | B1：全宽页面（或底部 tab 进入）；B2：全屏 sheet；都能给 tab 文字 | 320 抽屉（82%）或改成全屏；仍需额外处理 |
| 改动量 | 小：CSS + `isDesktop()` 阈值 + 删 1024–1279 抽屉块；但当前工作树已半改，需先对齐 | 中：B1 可复用现有整页 activity page + 路由/导航/样式；B2 要新组件、定位、焦点、移动端 sheet | 中：CSS + 拖拽/宽度状态 + 焦点；不改路由 |
| 保持聊天可见 | 是（push） | B1 否（页面替换主区）；B2 是（浮层） | 是（被遮住但仍在） |
| 解决「固定也不太好」 | 否，反而把固定栏扩展到 1264 | 是，默认不再常驻 | 否，仍是一个浮层 |
| 解决信息重复 | 否 | B1 可以顺手收敛 tab；B2 仍要收敛 | 否 |
| Muse 对齐 | 低（Muse 的 inspector 不默认常驻） | B1 高（左侧一级页面，类似动态/资源库）；B2 中（按需 inspector） | 低（仍是重型抽屉） |
| 主要风险 | 1100–1279 聊天被压到 660–839；1024 若强行 push 只有 584；状态机 / 断点仍两套；空右栏仍在 | B1 失去边看边聊；左栏已有 11 项，再加一项需分组；B2 4 个 tab + 列表在浮层里局促，移动端要另做 | 治标不治本；拖拽宽度在触摸/键盘/无障碍上复杂；用户已经说不好看 |

### 3.2 推荐：B1（一级页面）

**推荐 B1，而不是 A / C。** 理由：

1. **用户已经明确否定「固定」**：A 只是把 1264 变成 1440 的常驻三栏，方向相反；C 仍是抽屉，只是换个皮肤。
2. **活动是次级、按会话的历史 / 状态**，不是主工作区。Muse 把持久的「动态 / 资源库」放左侧一级页面，把按需的 assistant inspector 放右侧；我们应当对齐这个分工。
3. **现有整页 activity page 已经存在**（`#activity-slot` + `createActivityPage`），只是被 v74 的 `overlayActivity` 逻辑变成了死路径。B1 可以复用它，改动比 B2 小，也比 C 更能解决信息架构问题。
4. **在 1264 / 1024 / 390 都一致**：页面用主区宽度，不遮聊天、不挤聊天；4 个 tab 有足够宽度显示文字；移动端是正常页面，不是 82% 宽的抽屉。
5. **可渐进**：P0 先把容器从右栏/抽屉搬到主区页面（原样 4 个 tab）；P1 再收敛内容。风险可控。

**推荐的具体形态**：

- 在左侧栏加一个「活动」一级入口（图标可用 `activity` / `history`；注意现在「用量」也用了 `activity` 图标，需换一个或用 `list` / `history`），同时在顶部保留「活动」胶囊作为快捷入口；两者都走 `setView('activity')`。
- 主区页面标题「活动与任务」，顶部是「返回对话」/关闭按钮；4 个 tab 保留「列表 / 批准 / 身份 / 活动」作为 P0，P1 收敛为：
  - **动态**：任务 + 活动日志（合并现在的「列表」和「活动」，避免同一件事两处出现；可按「任务 / 日志」二级筛选）。
  - **状态**：浏览器控制权 + 执行环境（现在的「身份」tab 改名；真正的身份设置留在左栏「身份」页）。
  - **批准**：P1 建议移到收件箱 / 审批中心，或保留为「审批记录」只读 tab 并明确「本会话」。
- 页面按会话显示：标题旁显示当前会话名，或至少在页面内写「本会话活动」；不要做成全局审计页（inbox 才是用户级）。
- 如果产品坚持「审批/任务必须边聊边看」，再考虑 **B2**：顶部「活动」胶囊打开一个无遮罩的右上浮层（≥1024 用 380px、内部滚动、点击外/Esc 关闭；<768 用全屏 sheet），但 4 个 tab 的列表在浮层里会比较局促，优先级低于 B1。

**A 的定位**：只作为临时止血。如果今天就要让 1264 不再难看，且接受常驻右栏，可以做 A；但必须同时：
- `app.js` 的 `isDesktop()` 与所有 CSS 断点统一（1100 或 1024，选一个）；
- 把 `v35-layout.css` 的 `1024–1279` 抽屉块改成只覆盖 1024–1099（或删除）；
- 修正 `openActivity/closeActivity` 的状态机，避免 resize 后整页 overlay 关不掉；
- 接受 1100–1279 聊天变窄（1100 时 660px；1024 强行 push 时 584px），以及空右栏仍存在。
当前工作树的半改状态不能直接发布：它只改了 v74-shell 的部分规则，没改 JS 和 1024–1279 块，导致 1264「标签可见但遮罩消失」，比 HEAD 更不一致。

**C 的定位**：如果只想要「先不重做 IA、只让抽屉好看」，C 可以作为一个过渡：宽度 360–400、遮罩柔化、动画、可拖拽、焦点陷阱、移动端全屏。但它仍然是抽屉，无法解决「固定也不太好」和内容重复，不建议作为最终方案。

---

## 4. 具体改动点（推荐 B1）

> 下面以当前代码结构为准；由于 v76-i18n 正在并行改 `muse-header.js` / `desktop-rail.js` / CSS，落地前请先合并 / 对齐，避免覆盖 i18n 改动。

### 4.1 P0：把活动搬到主区一级页面

**`web/js/app.js`**

- 把活动页加入 `pages`：`pages.activity = activityPage.el`（当前 `pages` 在 `:1074-1085`）。
- 把 `activityPage.el` 挂到 `dom.viewRoot`（而不是 `dom.activity`）；可以删掉 `#activity-slot` 的整页 overlay 路径（`dom.activity`、`activityBackdrop`、`overlayActivity`）。
- `openActivity()` 改为 `setView('activity')`；`closeActivity()` 改为返回上一个页面（见下）；`showActivity()` 保持别名。移除桌面 / 非桌面的分支。
- 建议顺手修正 `setView()`（`:3879-3886`）：现在 `previousView: view` 记录的是新 view，不是旧 view；改为 `previousView: state.view`，并让 `closeActivity()` 用 `previousView || 'chat'`。当前只有 `desktop-rail.js` 的 `state.view === 'activity' ? state.previousView : state.view` 用到它，改完一并删掉那个特判。若不想动 `setView`，就在 `ui` 里加 `activityReturnView`。
- `render()`（`:5775-5807`）：删除 `overlayActivity`、`workspace.classList.toggle('activity-open')`、`dom.activity.hidden`、`activity-hidden` 的右栏逻辑；`pages` 循环自然按 `state.view` 显示活动页。若保留右栏（≥1440），则只保留那一段；推荐 P0 直接去掉右栏，避免两套形态。
- 删除 `desktopActivityPage` 的创建 / 挂载 / `update`（`:1048-1052, 5811`）以及 `dom.desktopActivity`（`:116`）；`openActivity()` 里的 `dom.desktopActivity.querySelector('.activity-page')` 滚动逻辑一并删除。
- `switchConversation` / `switchUser` 里的 `activityOpen: false`（`:1668, :1725, :4018`）可删除；若活动页打开时切换会话，页面会自然显示新会话的活动（这是合理的）。
- `openMoreMenu()` 的「活动与任务」（`:4062`）继续调用 `showActivity()`，现在会进入页面。
- `Escape` 处理（`:5994-6002`）：增加 `state.view === 'activity'` 时 `closeActivity()`（或保留 `activityOpen` 兼容，但推荐统一到 view）。
- 若删除右栏，`mountBrowser` 里的 `!state.ui.activityOpen`（`:5830`）可以简化；若保留右栏，保持。

**`web/js/components/desktop-rail.js`**

- 在 `TOP`（现在 i18n 后是 `tipKey` 结构）加入 `{ id: 'activity', icon: 'activity', tipKey: 'nav.activity', action: 'setView' }`；「用量」目前也用 `activity` 图标，建议给「用量」换成别的图标，或给「活动」用 `history` / `list`。
- 删除 `update()` 里 `const view = state.view === 'activity' ? state.previousView || 'chat' : state.view;` 的特判，改为 `const view = state.view;`（活动现在是一级页面，左栏应高亮它）。
- 移动端抽屉用同一个 `NAV_ITEMS`，所以自动获得「活动」入口。`bottom-nav-slot` 目前只有 CSS、`index.html` 没有挂载，不用管；如果以后启用底部导航，再检查 5 个 tab 的位置。

**`web/js/components/activity-page.js`**

- 关闭按钮的 `aria-label` / `title` 从「关闭活动页 / 关闭」改成「返回对话 / 返回」更符合页面语义（`closeActivity` 现在返回上一页）。
- P0 保留 4 个 tab；P1 建议把 `SEGMENTS` 改为「动态 / 状态 / 批准」（或「动态 / 批准 / 状态」），并把 `entriesFor` 的 `tasks` + `activity` 合并为「动态」的两种条目。
- 页面顶部标题 / 空态 / 分组保持；注意页面是主区一级页面后，空态 CTA「从主对话开始」仍应回到 chat（当前已做 `closeActivity(); setView('chat')`）。

**`web/index.html`**

- 若删除右栏：移除 `<aside id="desktop-activity" class="desktop-activity-panel">`（`:59`）。
- 若把活动页挂到 `viewRoot`：`<div id="activity-slot" class="sheet-slot"></div>`（`:46`）可以移除，或保留但不再使用（建议移除，避免重复 DOM / 两个 activity 实例）。
- 保留 `#view-root` 作为页面容器。

**`web/css/v74-shell.css`**

- 删除 / 停用右栏抽屉与遮罩规则：`.v74-activity-backdrop`、`@media (max-width:1279px)` 的遮罩、`@media (min-width:1280px)` 的 `activity-top` / `activity-hidden` / 等宽 tab / 标签显示等（如果右栏删除，这些规则都变成死代码）。
- 新增页面作用域样式（建议用 `.view.activity-view` 或 `.activity-page` 的直接父级，避免污染其他页面）：
  - 页面内容轴：`max-width: 760px; margin: 0 auto; padding: 24px 28px 40px;`（与聊天 / 普通页一致；移动端 `padding: 16px 16px 28px`）。
  - 4 个 tab：等宽 grid，**所有宽度都显示文字**；≥768 一行 4 个，<768 可 2×2 grid 或横向滚动；每个 tab 最小高度 44px，满足触摸目标。
  - 空态居中；不要重复 MioAgent 头像 / 名字 / 状态（左栏和顶栏已有）。
  - 顶部「返回对话」按钮可见；页面内滚动不要出现双滚动条。
- 如果保留右栏（≥1440）：只保留 ≥1440 的推挤规则，把 `<1440` 的抽屉 / 遮罩全部删掉；`isDesktop()` 相应改为 1440（或不再需要）。但推荐 P0 直接去掉右栏。

**`web/css/v35-layout.css`**

- 删除 `@media (min-width:1024px) and (max-width:1279px)` 的抽屉块（当前 `:141-198`）以及三栏块（HEAD 是 `@media (min-width:1280px)`，当前工作树被改成 1100；当前 `:71-120`）里的第三列；若保留右栏，只保留 ≥1440 的三栏。
- 页面模式下，≥1024 保持「rail 200 + 主区 1fr」；<1024 单列；`--activity-w` 不再用于常驻列。这样 1264 是 200 + 1064，1024 是 200 + 824，和用户当前 1264 的聊天宽度一致（页面替换聊天，而不是挤压）。
- 检查 `layout.css` 里 1100 三栏的旧规则是否也需要删除 / 覆盖，避免遗留第三列。

**`web/js/components/muse-header.js`**

- 顶部 `activityPill` 和移动端 `statusBtn` 继续调用 `openActivity()`；现在它会进页面。P0 不需要改结构，只需确认 i18n 后的 `aria-label` / `title` 仍然正确。
- 若删除右栏，`activityPill` 的图标 `panel-right` 可以保留（表示「打开活动页」），或改成 `activity` / `list`；移动端 `statusBtn` 仍可用。

**`web/js/state/limits.js` / `conversations.js`**

- 形态迁移本身不需要改数据；P1 再改 `activityUnread` / `addActivity` 作用域。

### 4.2 P1：内容与数据收敛

1. **tab 收敛**：4 → 2–3。建议：
   - 动态 = 任务 + 活动日志（合并当前「列表」+「活动」；按时间分组，任务可按状态筛选）。
   - 状态 = 浏览器控制权 + 执行环境（当前「身份」tab 改名，避免与左栏身份页冲突）。
   - 批准 = 当前会话审批记录；或者把审批入口统一到 `收件箱`，活动页只保留链接。
2. **批准归位**：`收件箱` 已经是用户级通知中心，审批通知也在里面（`mirror-gateway/server.js:6479-6510`）；活动页的「批准」只读且只显示当前会话。建议二选一：
   - 保留「批准」tab，但明确标题「本会话审批记录」，并提供「去收件箱看全部」；
   - 或者删除 tab，把审批入口统一到聊天审批卡 + 收件箱通知（点通知回到会话审批卡；收件箱本身不直接批准）。
3. **身份归位**：真正的身份设置已在左栏 `身份` 页（`identity-page.js`）；活动页的「身份」改名为「状态」，只放浏览器控制权 + 环境；或把这两个条目移到设置/状态页。
4. **未读**：要么删掉 `activityUnread`，要么改成 per-conversation：
   - 在 `normalizeConversationState` 返回 / `emptyConversationState` 中加入 `activityUnread`（或在快照里按 conversationId 存）；
   - `addActivity` 的 warn/error 递增当前会话的 unread；
   - 在左栏「活动」入口 / 顶部胶囊显示 dot；打开页面时清零当前会话。
5. **addActivity 作用域**：`addActivity(level, message, { conversationId, epoch })`；`refreshHealth` / `createMirrorSession` / `destroySessionInternal` 等无 epoch 守卫的调用传入发起时的 `conversationId`，或把这些全局事件放到独立的全局活动流。
6. **持久化**：`addActivity` 里 `scheduleHistorySave()`（debounce）或确认 `beforeunload` / 切换 flush 足够；避免崩溃丢最新日志。
7. **审计能力**：如果要做成一级页面，建议加「筛选（全部/警告/错误）」「搜索」「导出 JSON」；当前只显示最后 40 条非 debug，作为审计不够。

### 4.3 与并行改动协调

- **当前工作树的半改 A 必须处理**：`v35-layout.css` 的第一块 1100、`v74-shell.css` 的 1100 断点、`app.js` 的 1280 `isDesktop()` 三者不一致。要么补齐 A（改 1024–1279 块 + `isDesktop` + 所有断点），要么回退这些 CSS 断点再实施 B1。不要带着「1264 标签可见但遮罩消失」的状态发布。
- v76-i18n 正在改 `muse-header.js` / `desktop-rail.js` / `activity-page.js` / CSS；B1 的改动会碰同样文件，建议在 i18n 合并后做，或由 lead 协调先后。`activity-page.js` 已在接入 i18n（`activity.tab.*` / `activity.*`），P0 如果保留 4 个 tab，注意复用这些 key，并确认 `nav.activity` 等入口文案已加，避免中英混排。

### 4.4 如果最终选 A / B2 / C（简版改动点）

- **A**：`app.js` `isDesktop()` 1280→1100（或 1024）；`v35-layout.css` 1024–1279 块改为 1024–1099 或删除；`v74-shell.css` 所有 1280 断点统一；`openActivity/closeActivity` 状态机修正；测试 1100/1024/1264/1440。
- **B2**：新增 `activity-popover.js`（或复用 sheet），顶部胶囊 `aria-expanded` 控制；≥1024 用 380px 浮层（无遮罩、内部滚动、点外/Esc 关闭），<768 用全屏 sheet；`openActivity` 切 `ui.activityPopoverOpen`；移除右栏/抽屉；注意焦点陷阱与移动端。
- **C**：`v74-shell.css` 抽屉宽度 360–400、遮罩柔化、动画、拖拽宽度（localStorage 持久化）、焦点陷阱；<768 全屏；`app.js` 增加拖拽状态；但这仍是过渡方案。

---

## 5. 验收标准

### 5.1 布局 / 交互

- **1264×900**：点「活动」不再出现 320px 固定抽屉 / 遮罩；B1 下 `window.__MUSE_MIRROR__.getState().view === 'activity'`，主区显示活动页，左栏仍可见；`#desktop-activity` 不再作为可见右栏 / 抽屉；聊天不被覆盖。
- **1024×900**：同上；rail 200 + 主区 824；无水平滚动；tab 文字可见。
- **390×844**：活动为全宽页面或全屏 sheet；4 个 tab 文字可见（或 2×2 grid）；触摸目标 ≥44px；不出现 82% 宽的抽屉；无水平溢出。
- **≥1440**：若删除右栏，聊天区扩展填满，不再有空右栏；若保留右栏，必须 `position: static` 推挤、宽度 280/300、不遮挡、标签可见、关闭可用；不能默认显示空态右栏。
- **resize**：在 1264 打开活动后拉宽到 1280/1440，不能出现整页 overlay + 右栏双份；关闭 / 返回 / Esc 都能清掉打开状态；拉回 1264 也正常。
- **返回**：从活动页点返回 / 关闭回到打开前的页面（chat 或来源页）；浏览器后退（如果接 hash）不破坏状态。
- **键盘 / 焦点**：Tab 顺序合理；Esc 关闭；焦点不被困在隐藏面板；移动端 sheet 有焦点管理。

### 5.2 数据 / 会话

- 切换会话时活动内容随之切换；主 / 子会话各自的消息不串（用 v76 测试的两个 seed 消息复测）。
- 从会话 A 发起的异步活动（如建立/销毁浏览器、健康检查）在切到会话 B 后不会出现在 B 的 activity；或明确归入全局流。
- `activityUnread` 要么不存在，要么按会话独立、在入口有可见 badge、打开时清零；不再有全局未读假象。
- `收件箱` 仍是用户级（全部会话），活动页是会话级；UI 文案明确区分；点击收件箱条目仍能跳到对应会话。
- 不把 inbox 数据混进 activity；「批准」tab 与收件箱的审批通知数量 / 范围差异有说明。

### 5.3 测试

- 更新 `v74-shell-test.mjs`（当前 1200 宽断言「抽屉 + 遮罩」、1440 断言「push 右栏」）与 `v75-ui-check.mjs`（断言右栏 push）以匹配新形态；或把它们标记为旧形态用例并替换为 v76。
- 新增 / 保留 `v76-activity-check.mjs`：1264 / 1024 / 390 / 1440；tab 文字可见；无 320 抽屉；无 resize 双份；会话切换；inbox 与 activity 区分。
- `node --check web/js/app.js` 与 `node --check .lead-chrome-test/v76-activity-check.mjs`；跑 v74/v75/v76 相关测试；检查 console / exception 为空。
- 复测当前工作树的半改状态，确认已消除（或明确回退）。

---

## 6. 证据与复现

### 6.1 文件

- 临时验证脚本：`.lead-chrome-test/v76-activity-check.mjs`
- 结果 JSON：`.lead-chrome-test/v76-activity-check.json`
- 截图（当前工作树，1264 为「标签可见、遮罩被隐藏」的半改状态）：
  - `.lead-chrome-test/v76-activity-1264-open.png`
  - `.lead-chrome-test/v76-activity-1440-after-widen.png`
  - `.lead-chrome-test/v76-activity-1024-open.png`
  - `.lead-chrome-test/v76-activity-390-open.png`

### 6.2 命令

```bash
cd /home/aoi/bishe/dockerdemo
node --check .lead-chrome-test/v76-activity-check.mjs
node .lead-chrome-test/v76-activity-check.mjs
```

测试结果：**33/34 通过**。唯一失败是 `1280+ full-page activity: its close button actually closes it`（resize 状态机 bug，见 1.2）。其余包括：

- 1264：`grid=200px 1064px`，`isDesktop=false`，右栏 `position=fixed`、`x=944 w=320`（打开后），聊天宽度 `1064 → 1064`（不挤压），遮罩 `display=none`（当前工作树半改）、标签 `block`（当前工作树）。
- 1024：`grid=200px 824px`，抽屉 `w=320`，遮罩可见，标签 `none`。
- 390：`grid=390px`，抽屉 `w=320 x=70`，遮罩可见，标签 `none`。
- 1440：抽屉打开状态下拉宽，`slotHidden=false, chatHidden=true, activityOpen=true`，`#activity-slot` 矩形 `{x:200,y:0,w:959,h:1000}`，右栏 `x=1160 w=280 static`；关闭按钮点击后仍 `slotHidden=false`；Esc 后 `slotHidden=true`。
- 会话：主 `V76-MAIN-ONLY` / 子 `V76-SUB-ONLY` 分别显示、互不携带，切换回来恢复。

### 6.3 HEAD 与工作树的差异（为什么截图与用户反馈不完全一样）

- HEAD `b7a53f9`：`v74-shell.css` 的标签显示 / 遮罩隐藏 / 顶栏 / `activity-hidden` 都在 1280；`v35-layout.css` 三栏在 1280，1024–1279 抽屉。1264 是「320px 抽屉 + 遮罩 + 图标 tab」，与用户反馈一致。
- 当前工作树（v76-i18n 在写）：`v74-shell.css` 把标签 / 遮罩 / 顶栏 / `activity-hidden` 改到 1100；`v35-layout.css` 只把第一块三栏改成 1100，但 1024–1279 抽屉块仍覆盖；`app.js` 仍 1280。因此 1264 仍是抽屉，但标签可见、遮罩被隐藏。**这不是一个完成的 A，也不应作为最终形态。**
- 本文推荐 B1；如果 lead 已经决定走 A，请把当前半改补齐（见 4.3 / 4.4），不要把半改状态发布。

---

## 附：一句话给决策

> 1264 的难看不是「抽屉皮肤」问题，而是**把一个次级、按会话的检查器做成了半常驻右栏**。Muse 的做法是「持久的动态/资源库放左侧一级页面，临时的 assistant 状态放按需右侧 inspector」；建议把「活动与任务」改成一级页面（B1），并顺手把 4 个 tab 收敛到「动态 / 状态」，批准归收件箱、身份归身份页。A 只适合临时止血，C 不建议作为最终方案。
