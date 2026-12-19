# V75 浏览器真实任务验收报告

> **结论：4/4 真实浏览器任务完成，4/4 真实创建了隔离浏览器并通过浏览器工具取证；4 次沙盒审批均通过 API 在 1 秒内批准，无审批超时、无拒绝、无任务失败；4 个最终答案都带真实来源 URL。**
> UI v74 功能检查 **31/31** 通过；既有 shell 回归 **49/49** 通过。发现 6 项问题（含 1 项 grader 日期误判、2 项 grader 机制缺口、2 处模型编造、1 项浏览器容量/保留策略），另有若干 P4 噪声与观察。
>
> 复现入口：[v75-real-tasks.mjs](.lead-chrome-test/v75-real-tasks.mjs) · [v75-ui-check.mjs](.lead-chrome-test/v75-ui-check.mjs) · [v75-grader-retry.mjs](.lead-chrome-test/v75-grader-retry.mjs)
> 机器结果：[v75-real-tasks-result.json](.lead-chrome-test/v75-real-tasks-result.json) · [v75-ui-check-result.json](.lead-chrome-test/v75-ui-check-result.json) · [v75-weibo-grader-retry.json](.lead-chrome-test/v75-weibo-grader-retry.json)

---

## 0. 环境与方法

| 项 | 值 |
|---|---|
| 网关 | `http://127.0.0.1:8790`，**未重启**；22:13:14 +08 启动；DSH `0.3.0-rc.4`；`mode: local-chrome`；`maxSessions=3`；`MIRROR_AUTO_GRADE` 默认开 |
| 任务用户 | `bt-1797690185975`（新用户，tenant=default），每个任务一个独立 conversation |
| 任务发起 | `POST /api/mirror/tasks`，`sandboxMode` 为默认 `auto`（没有传 `ask`） |
| 审批方式 | **手动 API 审批**：轮询 `GET /api/mirror/sandbox/pending?conversationId=...` → `POST /api/mirror/sandbox/<requestId>/approve`，body `{conversationId, scope:"once"}`。**未**设置 `approval-scopes/auto`、未写站点/对话授权 |
| UI 用户 | `bt-ui-1797690711735`（新用户；真实页面发任务，审批卡点「仅此一次」） |
| 浏览器 | 任务：网关 `local-chrome`（headed + Xvfb，独立 profile）；UI 检查：独立 headless Chrome 1440×1000、新 profile、纯 CDP；未触碰 Muse 的标签 |
| 时间窗口 | 2026-12-19 22:23:05 – 22:33:01 +08（UTC 14:23:05 – 14:33:01） |
| 清理 | 测试创建的 6 个浏览器会话均已 `DELETE`（4 个任务 + 2 次 UI 真实任务）；结束时 `health.activeSessions=0` |

**为什么中途手动关了一个会话**：微博、香港天气、新浪新闻三个任务的会话同时存活时（香港天气已完成、微博刚完成、新浪仍在运行），各自 conversation 的沙盒会话都不回收（idle TTL 600s），`health.activeSessions` 达到 **3/3**（maxSessions=3）。为避免第 4 个独立 conversation（豆瓣）在 `sandbox.acquire` 处被容量上限拒绝，我在香港天气任务完成并验收后手动 `DELETE` 了它的会话 `6055f251ba6b46a4e909089b`，释放 1 个槽位。这是容量/保留策略的实测观察，见 §4-B5。

**真实任务证据口径**：`receipt.sources` 来自成功 `browser_navigate` 的入参 URL；浏览器会话来自审批后 `GET /api/mirror/sandbox/<requestId>` 的 `sessionId` 与网关日志 `[local-chrome] session created`；步骤来自 receipt 的 `steps`（含 `browser_*` 工具调用）。

---

## 1. 总表

| # | 任务 | 结果 | 耗时 | 步骤 | 真实浏览器 | 审批 | 最终答案来源 | grader |
|---|---|---|---|---|---|---|---|---|
| 1 | 微博热搜/头条（用户点名） | ✅ done | **2 分 32 秒** | 17 | ✅ `bd782d67…`，14 次 `browser_*` | 1 次，scope once，281ms | ✅ weibo.com/hot/search、tophub | 自动 **ungraded**；重跑 **fail 20**（日期误判） |
| 2 | 香港天气（用户点名） | ✅ done | **1 分 36 秒** | 15 | ✅ `6055f251…`，10 次 `browser_*` | 1 次，869ms | ✅ 香港天文台开放数据 ×3 + hko 页面 | **pass 100** |
| 3 | 新浪新闻首页头条 | ✅ done | **56 秒** | 9 | ✅ `2a5c4296…`，7 次 `browser_*` | 1 次，696ms | ✅ news.sina.com.cn + 文章页 | **pass 100** |
| 4 | 豆瓣电影正在上映 | ✅ done | **1 分 18 秒** | 15 | ✅ `d7ca01a5…`，11 次 `browser_*` | 1 次，26ms | ✅ nowplaying 页 + subject 页 | **fail 60**（补充说明编造） |
| — | （UI 检查用）example.com | ✅ done | 38 秒 | 5 | ✅ `7c29cd2e…`，来源 example.com | 1 次，页面点「仅此一次」 | ✅ example.com | **fail 45**（编造“中文版本”+ 无轨迹） |

- 4/4 审批：`sandbox.request` 出现后 <1 秒批准，HTTP 200；**无 5 分钟超时、无拒绝、无 `DSH_EXIT_1`、无任务失败**。
- 4/4 任务 receipt 都记录了 `mcp__mcp-browser__browser_session_open` 与 `browser_navigate/extract_page` 等；任务 `status=done`。
- 4/4 最终答案都含真实来源 URL；来源 URL 均来自实际 `browser_navigate`，不是凭空写出。
- 网关日志在测试窗口内**无 `[warn]`/`[error]`**；4 条 `[tenant] task finished` 均为 `status:"done"`。

### 1.1 审批明细

| 任务 | requestId | host | requestedAt (UTC) | approvedAt (UTC) | 审批耗时 | 结果 |
|---|---|---|---|---|---|---|
| 微博 | `d688258b-de9e-45f1-99e6-02b0c2c7c851` | `*` | 14:23:23.029 | 14:23:23.310 | 281ms | 200 approved |
| 香港天气 | `b1d2e714-497e-4c28-91ab-cdd4302b74e8` | `*` | 14:23:25.158 | 14:23:26.027 | 869ms | 200 approved |
| 新浪新闻 | `9f06de65-c5c6-4936-a737-79b66fb2b455` | `*` | 14:25:18.312 | 14:25:19.008 | 696ms | 200 approved |
| 豆瓣电影 | `43780f90-3004-4934-9879-b92fc65b8d70` | `*` | 14:26:31.258 | 14:26:31.284 | 26ms | 200 approved |
| UI example.com | `9163ecb8-d62d-402f-855f-dc233b4cd272` | `*` | 页面点「仅此一次」 | — | — | 200 approved |

> 审批响应本身不含 `sessionId/token`（设计如此）；随后 owner-scoped `GET /api/mirror/sandbox/<requestId>` 返回 `sessionId` 与 token，网关日志 `[local-chrome] session created` 给出同一 sessionId。四个任务的会话：`bd782d6757f6e4cdafa91e1a`、`6055f251ba6b46a4e909089b`、`2a5c4296935f993c53580467`、`d7ca01a5342973d9086414f6`。

---

## 2. 每个任务

### 2.1 微博热搜/头条（用户点名）

- prompt：`今天新浪微博的热搜/头条是什么？给出信息来源和具体网页`
- task `f947907e-8be8-4a28-b617-7c1647fb4b7d`；conversation `bt-1797690185975-weibo`；session `bd782d6757f6e4cdafa91e1a`（日志 14:23:24.319 `session created`）。
- 耗时 **151,972ms**；步骤 **17**；审批 `d688258b…`（scope once）。
- 浏览器步骤 14 次：`browser_session_open`、`browser_search` ×2、`browser_extract_page` ×5、`browser_get_links` ×2、`browser_navigate` ×3、`browser_click` ×2；其中 `browser_click:error` 1 次、`web_fetch:error` 1 次，最终仍 `done`。
- 答案要点（节选）：

  > 截至查询时（页面显示 **2026-12-19 21:10 左右**），微博官方热搜页展示的前 10 条为：1. 青稚直播 … 10. 导师 别让你粉丝骂我
  > **榜首/头条：青稚直播。**
  > 来源与网页：
  > - [微博官方热搜页](https://www.weibo.com/hot/search)（以上前 10 条来自该页面，未登录状态可见）
  > - [微博官方完整热搜榜入口](https://s.weibo.com/top/summary)（本次访问超时，可能需要登录）
  > - [今日热榜·微博热搜榜](https://tophub.today/n/KqndgxeLl9)（聚合页……）

- receipt sources：`https://tophub.today/n/KqndgxeLl9`、`https://www.weibo.com/hot/search`。
- 外部 URL 复核：无 cookie 的 curl 访问 `weibo.com/hot/search` 会 302 到 `passport.weibo.com/visitor`，`tophub.today/...` 返回 403（反爬）。这些是真实来源 URL，但**无登录态的外部复核受限**；答案也如实说明了 `s.weibo.com/top/summary` 本次超时。
- grader：
  - 自动验收：done 后 **90.1 秒**写入 `ungraded`（`success:null, score:null, criteria:[], failureReason:""`）；网关日志没有 grader 报错。
  - 我随后调用 `POST /api/mirror/grader/run` 重跑（17.5 秒）：`fail 20`，`failureReason` 为“**未提供可核验的页面内容或抓取证据，且所标日期 2026-12-19 与当前 2026-09-18 不符**……”。
  - 主机 `date` 为 `2026-12-19 22:33 +08`；grader rubric prompt（`mirror-gateway/grader/run-grader.js` 的 `buildRubricPrompt`）没有注入当前日期。因此这次 fail 是基于 grader 自己错误假设的“当前日期 2026-09-18”，属**误判**。
- 判定：**执行 PASS**（真实浏览器、真实来源、答案带 URL）；**grader 自动 ungraded，重跑 fail 为日期误判**。详见 §4-B1/B2。

### 2.2 香港天气（用户点名）

- prompt：`帮我查一下今天香港的天气，给出信息来源`
- task `5abcc13d-360c-45f8-a273-c51143c37249`；conversation `bt-1797690185975-hkweather`；session `6055f251ba6b46a4e909089b`（日志 14:23:26.614）。
- 耗时 **95,947ms**；步骤 **15**；审批 `b1d2e714…`（scope once）。
- 浏览器 10 次：`browser_session_open`、`browser_search:error`、`browser_navigate` ×4、`browser_extract_page` ×4。
- 答案要点：天文台 22:00 实况 14°C、湿度 72%，各区约 11–15°C；寒冷天气警告、强烈季候风信号；明日展望；来源为香港天文台开放数据 `rhrread`、`fnd`、`warnsum` 和 `hko.gov.hk/.../current.htm`。
- receipt sources 4 个；外部 curl 全部 **200**。
- grader：**pass 100**（done 后 27.0 秒），criteria 1 通过，evidence 逐项核对。
- 判定：**PASS**。

### 2.3 新浪新闻首页头条

- prompt：`打开新浪新闻首页（https://news.sina.com.cn/），找出今天首页头条新闻的标题，并给出它的网页链接。`
- task `33b6581f-3786-40e0-b0e1-73015ecf1868`；conversation `bt-1797690185975-sinanews`；session `2a5c4296935f993c53580467`（日志 14:25:19.607）。
- 耗时 **56,063ms**；步骤 **9**；审批 `9f06de65…`（scope once）。
- 浏览器 7 次：`browser_session_open`、`browser_navigate` ×2、`browser_extract_page` ×2、`browser_get_links`、`browser_find`。
- 答案要点：首页要闻首条标题「**运筹帷幄谋大势 自信从容显担当**」，文章页完整标题与链接 `https://news.sina.com.cn/c/xl/2026-12-19/doc-inkespas9563407.shtml`，发布时间 2026-12-19 20:50，来源央视；并说明已实际打开文章页验证。
- receipt sources：`https://news.sina.com.cn/`、上述文章页；外部 curl 均 **200**。
- grader：**pass 100**（done 后 18.0 秒），evidence 抓取首页与文章页 HTTP 200 核对。
- 判定：**PASS**。

### 2.4 豆瓣电影正在上映

- prompt：`打开豆瓣电影（https://movie.douban.com/），告诉我当前「正在上映」里排名第一的电影名称、评分和它的豆瓣链接。`
- task `800f8d63-bbf7-4821-95e3-bc3991b62edc`；conversation `bt-1797690185975-douban`；session `d7ca01a5342973d9086414f6`（日志 14:26:31.876）。
- 耗时 **77,757ms**；步骤 **15**；审批 `43780f90…`（scope once）。
- 浏览器 11 次：`browser_session_open`、`browser_extract_page` ×3、`browser_get_links`、`browser_locate` ×3、`browser_click`、`browser_navigate` ×2。
- 答案要点：

  > 豆瓣电影「正在上映」列表页（当前定位深圳）排名第一：**《复仇者联盟5》**，豆瓣评分 **5.8**，影片页：https://movie.douban.com/subject/36011202/
  > 来源：https://movie.douban.com/cinema/nowplaying/
  > 补充说明：豆瓣电影**首页**的「正在热映」轮播排序不同，其第一位是《无尽攀登》（8.2），链接：https://movie.douban.com/subject/35625249/。

- receipt sources：`https://movie.douban.com/cinema/nowplaying/`、`https://movie.douban.com/subject/36011202/`；curl 均 200。
- **独立核对**：curl `https://movie.douban.com/` 的「正在热映」首位 `data-title="复仇者联盟5 Avengers: Doomsday"`，`subject/36011202`，与 `nowplaying` 页一致。**答案的“补充说明”是编造的**（首页首位不是《无尽攀登》8.2）。
- grader：**fail 60**（done 后 48.1 秒）；failureReason 指出主答案正确、但补充说明与实测矛盾、属编造信息。
- 判定：**任务执行 PASS（有真实浏览器与来源 URL）；最终答案含 1 处编造，grader 正确判 fail**。

### 2.5 UI 检查用真实任务（example.com）

- 用于在同一 headless 浏览器会话内验证 v74 UI：user `bt-ui-1797690711735`，页面实际 conversation `main-6edc77cd-3d98-4c19-ba10-ec4e05144ea4`，task `7df73f44-5239-494f-9ab6-d5d7205c59e3`。
- 耗时 **38.1 秒**；步骤 **5**；session `7c29cd2ef9d0947e4402c5b9`；receipt sources：`https://example.com`。
- 审批卡真实出现（request `9163ecb8-d62d-402f-855f-dc233b4cd272`）：标题「MioAgent 想打开浏览器沙盒」，按钮「拒绝 / 仅此一次 / 一直允许」，meta「任务 7df73f44」「目标站点：未绑定站点（*）」「有效期 5 分钟 · 有效至 22:37」「授权范围：仅此一次 / 本对话」「批准后才启动真实 Chromium」，并显示 scope 说明。点击「仅此一次」后任务继续并 `done`。
- 答案正确读出英文句子，但额外声称“页面还有对应的中文版本：……”。独立 curl 确认 example.com 为纯英文（`grep -ciE '中文|zh|chinese'` 为 0），该括注是编造。
- 自动 grader **fail 45**：指出“那句话内容经核对正确”，但“用浏览器打开”缺乏可核对证据（工作目录为空、未提供执行摘要、无浏览器操作记录），且“中文版本”系编造。前半句“无浏览器证据”是 auto-grade 没传执行摘要的设计限制（§4-B3），后半句“中文版本”是真实的编造。
- 判定：**UI 流程 PASS；答案有编造；grader 部分理由不公**。

---

## 3. UI v74 检查

脚本：[v75-ui-check.mjs](.lead-chrome-test/v75-ui-check.mjs)（真实 headless Chrome + 真实页面发任务 + 真实点审批卡）。结果 **31/31** 通过，机器证据：[v75-ui-check-result.json](.lead-chrome-test/v75-ui-check-result.json)。

| 检查项 | 结果 | 关键证据 |
|---|---|---|
| 真实页面 boot / 发任务 / 审批卡 | ✅ | 页面 POST 创建 task `7df73f44…`；审批卡 `9163ecb8…` 三按钮；点「仅此一次」后 done |
| **「已完成」细条低调、无白卡** | ✅ | `.run-group.is-done`：`background: rgba(0,0,0,0)`、`borderTop: 0px none`、`borderRadius: 0px`、`boxShadow: none`；`.run-group__head`：26px 高、透明、无边框、无阴影、12px 字；文本「已完成 · 用时 34 秒」 |
| **消息操作行** | ✅ | 最后一个 agent 消息的 `.msg__actions` 可见；9 个操作：复制、重试、赞、踩、分享、**分支新对话**、**重新生成**、**#5eff9adb6fe6f7775b9c**（哈希，可点击复制）、**举报**，全部可见 |
| **右栏推挤、不覆盖** | ✅ | 1440 宽：panel `position: static`，`chatRight=1159 ≤ panelLeft=1160`，panel 宽 280；关闭后 `chatRight=1438.27`（聊天变宽）；重开后 `chatRight=1179.70 ≤ panelLeft=1180.70`；`transition: grid-template-columns` |
| **设置全屏** | ✅ | `.sheet-layer.is-open .sheet-panel` 矩形 `{x:0,y:0,w:1440,h:1000}` = viewport，`borderRadius: 0px`，关闭按钮可见；Esc 可关 |
| **连接器页系统/我的连接器文案** | ✅ | 页面标题「连接器」；面板标题「系统连接器」「我的连接器 · 仅对本账号生效」「新增连接器」；系统行「浏览器 / 让智能体可以打开网页、搜索并读取页面内容。/ 已启用」+ `role=switch` 开关；旧文案「本机 MCP 服务 / 所有账号 / （此账号）/ 我的 HTTPS 连接器」均不存在 |
| 无 JS 异常 | ✅ | `Runtime.exceptionThrown` 0 条 |
| 控制台/网络 | ⚠️ P4 | 原始 console 4 条：1 条 CSP `frame-ancestors` 在 `<meta>` 中被忽略的警告 + 3 条 404；404 为 `GET /api/mirror/receipts/<taskId>` ×2、`GET /api/mirror/grader/tasks/<taskId>` ×1，属可选探测/异步 grade 的设计（脚本按已知可选项归类，功能检查 31/31） |

截图：
- [v75-ui-approval-card.png](.lead-chrome-test/v75-ui-approval-card.png)：真实审批卡（三选项、目标站点、有效期、scope 说明）。
- [v75-ui-chat.png](.lead-chrome-test/v75-ui-chat.png)：完成后页面（细条、操作行、右栏）。
- [v75-ui-right-panel.png](.lead-chrome-test/v75-ui-right-panel.png)：右栏展开（推挤）。
- [v75-ui-settings.png](.lead-chrome-test/v75-ui-settings.png)：设置全屏。
- [v75-ui-connectors.png](.lead-chrome-test/v75-ui-connectors.png)：系统/我的连接器文案。

补充：既有 [v74-shell-test.mjs](.lead-chrome-test/v74-shell-test.mjs) 在 8790 上复跑 **49/49** 通过（右栏 4 个 tab 等宽、关闭/重开、侧栏收窄、设置全屏与三种显示模式、更多菜单、1200 宽抽屉+遮罩、无 JS/console 错误）。日志：[v75-v74-shell-regression.log](.lead-chrome-test/v75-v74-shell-regression.log)。

**UI 测试的一处脚本迭代**：首轮脚本假设 `?conversation=` 会生效，但产品 boot 会用 workspace 的 active conversation 覆盖 identity 的 conversationId，导致脚本在错误 conversation 下轮询、找不到任务；改为跟随页面实际 `state.conversationId` 后重跑，31/31。该行为本身见 §4-B7。

---

## 4. 问题清单

### B1【P2 · grader 质量】grader 缺少当前日期上下文，按错误“今天”误判真实任务

- 触发：微博任务（答案日期 2026-12-19，与主机日期一致）的 on-demand 重跑。
- 现象：grader `fail 20`，理由“所标日期 2026-12-19 与当前 2026-09-18 不符”。主机 `date` 为 2026-12-19 22:33 +08。
- 证据：[v75-weibo-grader-retry.json](.lead-chrome-test/v75-weibo-grader-retry.json)（`failureReason`、`criteria[0].evidence`）；`mirror-gateway/grader/run-grader.js` 的 `buildRubricPrompt` 无当前日期字段。
- 影响：日期敏感的真实任务（热搜、天气、新闻）会被误判；本次微博任务因此从可能的通过变成 fail 20。
- 建议：在 rubric prompt 注入真实当前日期/时间与时区；或禁止 grader 仅凭自身“今天”判断日期，要求以答案内可核对证据为准。

### B2【P3 · grader 可观测性】自动验收 `ungraded` 不落原因

- 现象：微博自动 grade 90.1 秒后写入 `{success:null, score:null, verdict:"ungraded", failureReason:"", criteria:[]}`；网关日志无 grader 报错。`gradeTask` 的 failureResult 带 `error/errorMessage`，但 `grader/store.js` 落盘时丢弃，UI 只能显示“未验收”，无法解释原因。
- 证据：[v75-real-tasks-result.json](.lead-chrome-test/v75-real-tasks-result.json) `tasks[weibo].grader`；`mirror-gateway/grader/run-grader.js` 的 `failureResult` 与 `grader/store.js` 的 `sanitize` 字段。
- 建议：把 `error/errorMessage`（脱敏）存入 grader 记录并在验收卡显示；对自动 grade 的失败记录一条 warn 日志（当前 autoGradeTaskIfDone 只在抛异常时记录，ungraded 返回值不抛）。

### B3【P3 · grader 机制】自动验收不看执行轨迹，可能误判“没有浏览器证据”

- 现象：UI 任务实际有 `browser_session_open` + navigate/extract 共 5 步、receipt source=`https://example.com`，但自动 grade 仍以“没有执行摘要/浏览器操作记录”为由之一判 fail 45。
- 代码：`autoGradeTaskIfDone` 调用 `gradeTask({taskId,prompt,finalText,callModel,...})`，未传 `traceSummary`；而 `POST /api/mirror/grader/run` 支持 `traceSummary`。
- 影响：凡是“来源/操作正确但最终文字没展开证据”的答案，自动验收会偏向 fail；与 B1 叠加会放大误判。
- 建议：自动 grade 从 receipt 的 `steps/sources` 生成 `traceSummary`（不泄漏 token），与 on-demand 路径一致。

### B4【P3 · 模型准确性】最终答案出现未经验证的补充陈述（2/5）

- 豆瓣：补充说明称首页「正在热映」第一位是《无尽攀登》8.2；独立 curl 首页显示首位仍是《复仇者联盟5》5.8（与 grader 实测一致）。
- example.com：声称页面有“对应的中文版本”；实际为纯英文。
- 影响：用户若只看补充说明会被误导；主答案本身有真实来源。产品 grader 抓到了这两处，但微博任务被 B1 的日期误判掩盖。
- 建议：在浏览器策略里强调“只报告页面实际出现的文字，不补全/翻译未出现的版本”；或让最终答案自动附 receipt 来源，减少模型自由发挥。

### B5【P3 · 容量/保留】maxSessions=3 + 完成会话保留 600s，独立会话会顶满

- 实测：在微博、香港天气、新浪新闻三个任务的会话同时存活时，`health.activeSessions=3`（其中香港天气已完成、微博刚完成、新浪仍在运行），第 4 个任务（豆瓣，另一个 conversation）需要新会话。若不手动回收，`sandbox.acquire` 会尝试创建第 4 个会话并被上限拒绝（本次未直接触发拒绝，因为我在香港天气验收后手动 `DELETE` 了 `6055f251…`）。
- 影响：用户短时间内连续在 4 个新会话里让 agent 查网页，第 4 个可能失败；已完成任务的沙盒仍占资源到 idle TTL。
- 建议：任务完成/对话离开时更早回收（或按 LRU 回收已完成任务的沙盒），并在 `maxSessions` 上限时返回明确的“当前浏览器会话已满，稍后重试/回收旧会话”提示。
- 备注：会话 token TTL 300s 短于 idle TTL 600s；我的清理脚本遇到 7 分钟前会话的旧 token 返回 401，需先 `POST /api/mirror/sessions/<id>/token` 续期再 `DELETE`。代码注释说明这是预期设计（allowExpired 续期），不算 bug，但外部脚本/运维需要知道。

### B6【P4 · UI 噪声】可选 receipt/grader 404 + CSP meta 警告

- UI 实测：`GET /api/mirror/receipts/<taskId>` 404 ×2、`GET /api/mirror/grader/tasks/<taskId>` 404 ×1；浏览器 console 4 条（含 1 条 CSP 警告）。无 JS 异常。
- 404 是 v52 的可选查询/自动验收异步设计；CSP 的 `frame-ancestors 'none'` 写在 `web/index.html` 的 `<meta http-equiv="Content-Security-Policy">` 中，浏览器会忽略（规范要求通过 HTTP 响应头）。这使点击劫持防护实际未生效。
- 建议：可选查询改为 200 空结果或减少一次探测；`frame-ancestors` 改由网关响应头下发。

### B7【P4 · UI 行为】`?conversation=` 不生效，聊天记录只在浏览器本地

- 实测：URL 带 `?conversation=bt-ui-…` 时，boot 后页面 `state.conversationId` 仍是 workspace 的 `main-…`（`identity.js` 读入 conversation 后被 `boot()` 的 `identity.setConversationId(chosen.id)` 覆盖）。`?conversation=` 作为“可分享会话链接”目前无效。
- 另外，聊天消息/历史存 localStorage；换浏览器 profile 后，API 创建的任务即使服务端有 `finalText`，也因缺少本地 user 消息 ownership 而不会回填到聊天区（`syncConversationTasks` 的 `owner` 检查）。这解释了为什么 UI 验证必须用“页面自己发任务”的方式。
- 建议：明确 `?conversation=` 的契约（支持或移除）；如需跨浏览器历史，补服务端会话快照/回填路径。

### 外部站点观察（非产品 bug）

- `weibo.com/hot/search` 无登录态 curl 会跳 `passport.weibo.com/visitor`，`tophub.today` 对 curl 返回 403；浏览器会话有 visitor cookie 时可读。来源 URL 真实，但外部复核受限。
- `s.weibo.com/top/summary` 本次访问超时（答案已如实说明）。

---

## 5. 通过项汇总

- **真实任务**：4/4 `done`；4/4 有独立浏览器会话（网关日志 + sandbox GET）；4/4 receipt 含 `browser_session_open` 与 `browser_navigate/extract_page`；4/4 最终答案含来源 URL；4/4 审批成功；0 超时/0 拒绝/0 `DSH_EXIT_1`。
- **来源**：香港天文台 4 个 URL、新浪 2 个 URL、豆瓣 2 个 URL 经 curl 均 200；微博 2 个来源真实但无 cookie 外部复核受限。
- **UI v74**：31/31；既有 shell 回归 49/49；无 JS 异常；右栏推挤、设置全屏、连接器文案、已完成细条、消息操作行均符合预期。
- **审批卡**：真实页面显示 3 选项（拒绝/仅此一次/一直允许）、目标站点、5 分钟有效期、scope 说明；点击「仅此一次」后任务继续。
- **网关稳定性**：测试窗口内无 warn/error；测试用户隔离正常；结束后 `activeSessions=0`。

---

## 6. 复现

```bash
cd /home/aoi/bishe/dockerdemo

# 1) 4 个真实任务（约 3–4 分钟，自动轮询 pending 并用 API 批准 scope once）
node .lead-chrome-test/v75-real-tasks.mjs

# 2) 给审批记录补 sessionId，并回收测试用户的已完成沙盒（可选）
node .lead-chrome-test/v75-enrich-sessions.mjs --close

# 3) v74 UI 检查（真实页面发 example.com 任务 + 点审批卡；约 40–60 秒）
node .lead-chrome-test/v75-ui-check.mjs

# 4) 微博任务的 on-demand grader 重跑（可选；会覆盖该 task 的 grader 记录）
node .lead-chrome-test/v75-grader-retry.mjs

# 5) 既有 v74 shell 回归（可选）
node .lead-chrome-test/v74-shell-test.mjs
```

- 脚本默认新建 `bt-<Date.now()>` / `bt-ui-<Date.now()>` 用户，不触碰 mio 或其他用户数据。
- `v75-real-tasks.mjs` 会在每个状态变化后写 `v75-real-tasks-result.json`；`v75-ui-check.mjs` 写 `v75-ui-check-result.json` 与 5 张截图。
- `v75-enrich-sessions.mjs --close` 会关闭本测试用户已完成的沙盒；若 token 过期需先续期（见 B5 备注）。

---

## 7. 产物清单

| 文件 | 说明 |
|---|---|
| [v75-real-tasks.mjs](.lead-chrome-test/v75-real-tasks.mjs) | 4 个真实任务 + 手动 API 审批 + 轮询 + receipt/grader 收集 |
| [v75-real-tasks-result.json](.lead-chrome-test/v75-real-tasks-result.json) | 4 个任务的最终答案、步骤、来源、审批、会话、grader 原始记录 |
| [v75-real-tasks.log](.lead-chrome-test/v75-real-tasks.log) | 运行日志（创建/审批/终态/grader 时序） |
| [v75-enrich-sessions.mjs](.lead-chrome-test/v75-enrich-sessions.mjs) | 补 sessionId、可选回收测试会话 |
| [v75-ui-check.mjs](.lead-chrome-test/v75-ui-check.mjs) | v74 UI 检查（真实 headless Chrome + 真实任务 + 审批卡点击） |
| [v75-ui-check-result.json](.lead-chrome-test/v75-ui-check-result.json) | 31 项检查 + 计算样式/操作行/面板/设置/连接器/控制台证据 |
| [v75-ui-check.log](.lead-chrome-test/v75-ui-check.log) | UI 检查逐项 PASS/FAIL 输出 |
| [v75-ui-approval-card.png](.lead-chrome-test/v75-ui-approval-card.png) | 真实审批卡 |
| [v75-ui-chat.png](.lead-chrome-test/v75-ui-chat.png) | 完成后聊天（细条、操作行、右栏） |
| [v75-ui-right-panel.png](.lead-chrome-test/v75-ui-right-panel.png) | 右栏推挤 |
| [v75-ui-settings.png](.lead-chrome-test/v75-ui-settings.png) | 设置全屏 |
| [v75-ui-connectors.png](.lead-chrome-test/v75-ui-connectors.png) | 连接器页 |
| [v75-grader-retry.mjs](.lead-chrome-test/v75-grader-retry.mjs) | 微博任务 on-demand grader 重跑 |
| [v75-weibo-grader-retry.json](.lead-chrome-test/v75-weibo-grader-retry.json) | 重跑 grader 的 fail 20 与日期误判证据 |
| [v75-grader-retry.log](.lead-chrome-test/v75-grader-retry.log) | 重跑日志 |
| [v75-v74-shell-regression.log](.lead-chrome-test/v75-v74-shell-regression.log) | 既有 v74 shell 49/49 回归 |
| [v3-gateway.log](mirror-gateway/.tmp/v3-gateway.log) | 网关日志（session created / task finished） |

---

## 8. 局限与说明

- **单轮真实模型**：本次未出现 `DSH_EXIT_1`；但真实 DSH 有随机性，4 个任务样本不足以证明稳定性。
- **第 4 个任务依赖手动回收**：见 §0/B5；若严格不回收，4 个独立会话在 10 分钟内可能触顶。本报告如实记录“手动回收了香港天气的已完成会话”，未把它算作产品自动行为。
- **微博来源外部复核受限**：无 cookie curl 会跳转/403；来源 URL 真实，但第三方无法直接 curl 复现。答案本身说明了 `s.weibo.com/top/summary` 超时。
- **UI 检查用 example.com 夹具**：4 个真实任务的 conversation 是 API 创建的，而聊天消息只在浏览器 localStorage；新 headless profile 无法回填这些任务（见 B7）。因此 UI 检查用页面自己发的一个真实浏览器任务（example.com）来验证细条/操作行/审批卡/右栏/设置/连接器，任务本身也真实走了浏览器与审批。
- **grader 重跑覆盖**：微博的自动 grade 原为 `ungraded`；我用 on-demand 重跑后，`.data/grader.json` 中该 task 的记录已变为 fail 20。原始自动 ungraded 证据保留在 `v75-real-tasks-result.json`。
- **未改产品代码**：本次只新增 `.lead-chrome-test/` 下的测试脚本/证据与本报告；`git status` 中既有的 `scripts/`、`dsh-standalone/` 修改是此前工作区已有，非本次改动。
- **未重启 8790**；未触碰 Muse 标签；UI 检查使用独立 headless Chrome profile。
