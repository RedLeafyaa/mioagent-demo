# TICKET-POSTMORTEM — 澳门今晚《复仇者联盟5》场次/票价任务 10 分钟超时（v48）

- 分析对象：MioAgent / dockerdemo，用户 `alice`，会话 `main-c1bdef70-4a75-45a8-92a4-1607fb8c832b`
- 任务原文：`请用浏览器打开澳门影院官网，查一下今晚有没有漫威电影《复仇者联盟5》的场次和票价，说明信息来源和你打开的具体网页。`
- 任务记录：`taskId=c943bedb-45e7-42e5-9261-fde2f52e0cab`，`mirror-gateway/.data/task-control.json` 中 `createdAt=2026-12-18T14:28:06.224Z`、`updatedAt=2026-12-18T14:38:06.413Z`（本地 22:28:06 → 22:38:06，共 600.2s）
- DSH session：`session-a0b17246-0264-4527-a7ce-eed8fb6ea736`
- 会话文件：`/home/aoi/bishe/dockerdemo/dsh-standalone/.dsh-home/sessions/--home-aoi-bishe-dockerdemo-.agent-workspaces-alice-main-c1bdef70-4a75-45a8-92a4-1607fb8c832b--/session-a0b17246-0264-4527-a7ce-eed8fb6ea736/session.v4.jsonl.zstd`
  - 160,492 字节压缩；用 Node 24 的 `zlib.zstdDecompressSync` 解压为 432,250 字节、300 条 JSONL（`zstd` 命令未安装）
  - 会话事件统计：`step/start` 54、`assistant/message` 54、`tool/call` 53、`tool/result` 53、`turn/start` 1、`turn/end` 1、`llm/retry` 5
- 浏览器会话：`98793dc412b37dc01c351a23`；沙盒请求：`5e7f19ef-9d04-4c18-8c7f-bebd025f5209`
- 网关日志：`mirror-gateway/.tmp/v3-gateway.log`（本次网关启动于 22:25:48.427）
- 本次运行时的真实工具 schema：取自会话内 `request/header`（seq 10，42 个工具）。**当时 `browser_click` 参数只有 `selector` 和 `sessionId`，没有 `by`、没有 `browser_locate`、也没有 `by=point`。**
  - 说明：工作区当前 `dsh-standalone/mcp-browser/server.js` / `client.js` 的 mtime 为 22:42，晚于本次 22:28 的测试；其中已有 `by=text`、`browser_locate`、`by=point` 等 v48 改动，但这些改动**不属于本次运行**。

## 结论摘要

1. **不是工具挂死，也不是卡死在单个页面。** 浏览器沙盒启动后只跑了约 6.4 分钟；53 次工具调用里 52 次是 `browser_*`、1 次 `todo_write`，**0 次 bash / curl / web_fetch**；除 `browser_session_open` 外所有浏览器工具都在 0–2.6s 内返回。
2. **最大单笔时间是 186.6s 的 `browser_session_open` 等待**（22:28:35 → 22:31:42），而 Chrome 真正启动只用了 1.183s。`approval-scopes.json` 为空、`autoApproveAll=false`，该请求走了“人工批准后才创建浏览器”的路径；约 185s 花在等待审批决策上，占 600s 预算约 31%。
3. **第二大头是 54 步串行 LLM 往返：372.5s（含 5 次 TRANSPORT 重试），平均 6.9s/步。** 除 `session_open` 外的浏览器工具总耗时仅 21.8s。也就是说，每多猜一次选择器，大约额外花 7s。
4. **SPA 策略在“工具选择”层面生效，在“可执行性”层面失败。** 与 21:21 同一 prompt 的上一次运行（17 次 bash，含 `curl main.js`、`grep main.js`）相比，本次零 bash/curl，且模型读到了空链接提示并明确承认 SPA；但运行时 `browser_click` 只接受 CSS selector，无法按可见文字/坐标点击 SPA 的 `div/span/onClick` 导航，17 次点击 11 次失败，始终没有进入场次页。
5. **截图图片能力正常。** 5 次 `browser_screenshot` 全部以 `image` block（1280×800 JPEG）返回给模型；模型后续 reasoning 多次引用图片内容，包括只在截图里出现过、工具文本里没有的“原價 MOP 115”和空白页判断。不是“图片没进模型”的问题。
6. **22:32:48 已经拿到可用的官网信息，本可提前收尾。** 当时官网首页文本已确认：《復仇者聯盟5：末日降臨》在“現正預售”列表，含 2D / 2D ATMOS / 2D MX4D、151 分鐘、分級 `IIA(香港), B(澳門)`，并有「【 澳門 】2D戲票一律MOP 60」；22:36:55 又从截图看到“澳門葡京人限定 … 2D戲票 MOP 60 原價 MOP 115”。缺的只是“今晚具体场次”，agent 本可如实说明未确认并给出已确认信息与官网链接，但它直到被杀都没有再输出任何用户可见文字。
7. **“连续失败换策略”规则未被执行。** 系统提示和工具描述里都有“同一站点连续 2 次点击无效就换策略”“单一策略最多 3 次”，但模型把“换一个 selector”当成换策略；11 次点击失败后仍在猜。agent 也没有任何剩余时间感知，没有“软截止/强制收尾”机制。
8. **超时后的结果展示有误导。** 会话中只有第 1 步产生过一句用户可见文字 `I'll start by planning the steps, then use the browser to check Macau cinema websites.`；DSH 在 step 54 的 reasoning 刚打出 `B` 就被杀。gateway 的 `finalText` 只拼接 `text` 流事件，因此超时结果是这句开场白；`task-control.json` 又把该任务记为 `status:"done"`、`summary` 为这句开场白，而 `inbox.json` 同时记为 `task_failed` / `TIMEOUT after 600000ms`。

## 1. 时间分解（本地时间，UTC+8）

| 阶段 | 起止 | 时长 | 说明 |
|---|---|---:|---|
| A. 任务创建 → DSH session | 22:28:06.224 → 22:28:25.310 | 19.1s | gateway 准备 + DSH 子进程启动，之后才开始 600s 硬超时内的 DSH turn |
| B. 第 1 步 | 22:28:25.404 → 22:28:31.617 | 6.2s | 生成计划 + `todo_write`；产出唯一一句用户可见文字 |
| C. 沙盒申请 | 22:28:35.522 → 22:31:42.153 | **186.6s** | `browser_session_open`；Chrome session 在 22:31:42.122 才创建（startupMs 1183） |
| D. 打开站点 | 22:31:42 → 22:32:48.409 | 66.3s | Google 失败 → Bing 2 次 → 官网首页 → 已拿到影片/票价信息 |
| E. 交互失败与空转 | 22:32:48.409 → 22:38:06.268 | **317.9s** | 41 次调用（17 次点击）；无新的场次信息；step 54 被杀 |

- Turn 总时长：580.9s（22:28:25.404 → 22:38:06.268）；含任务启动合计 600.2s。
- 53 次工具调用总耗时 **208.4s**（占 turn 35.9%）：其中 `browser_session_open` 186.6s，其余 52 次工具合计 21.8s。
- 模型侧（上一工具结果 → 下一步 assistant message）合计 **372.5s**（占 turn 64.1%），54 步平均 6.9s/步。其中含 5 次 `DeepSeek Messages transport failed` 重试（step 4 一次、step 28 一次、step 32 三次），全部自动恢复，不是根因。
- 阶段 E（41 次调用，22:32:57–22:38:00）：工具本身约 14.5s，其余约 303s 都是模型生成；**无任何时刻发起过场次/购票页请求。**

## 2. 关键事件时间线

| 本地时间 | step | 事件 |
|---|---:|---|
| 22:28:06.224 | — | `task-control.json` 记录任务创建（600s 硬超时开始） |
| 22:28:25.310 | — | DSH session 创建；22:28:25.404 `turn/start` |
| 22:28:31.596 | 1 | assistant 文本：`I'll start by planning the steps, then use the browser to check Macau cinema websites.`；调用 `todo_write`（之后从未更新） |
| 22:28:35.522 | 2 | `browser_session_open`，`initialUrl=https://www.google.com/search?q=...` |
| 22:31:42.122 | — | gateway 日志 `[local-chrome] session created`（Chrome/159，startupMs 1183） |
| 22:31:42.153 | 2 | 工具返回 `ok:true`、`status:"starting"`、sessionId、`sandboxRequestId` |
| 22:31:46 | 3 | `extract_page` → “页面没有可提取的文本” |
| 22:32:00.736 | 4 | `browser_search`（默认 Google）→ 0.16s 后失败：`CDP_UNAVAILABLE ... net::ERR_CONNECTION_RESET`；gateway 22:32:00.886 记录 Google 导航失败 |
| 22:32:04 | 5 | `extract_page` → `This site can't be reached ... ERR_CONNECTION_RESET` |
| 22:32:11 / 22:32:17 | 6–7 | 改用 Bing，两次 `browser_search`；第 2 次结果含 `emperorcinemas.com/zh/main`、`hkmovie6.com/cinema`、`lisboetamacau.com/.../emperor-cinemas` |
| 22:32:24 | 8 | `browser_get_links` → 空，返回 SPA 提示（第 1 次） |
| 22:32:30 | 9 | `browser_navigate` → `https://www.emperorcinemas.com/zh/main`，成功 |
| 22:32:36 | 10 | `extract_page` 返回 CSS/script 文本（当时还没渲染完） |
| 22:32:40 | 11 | `browser_screenshot includeImage:true` → 截图 #1 作为 image block 返回 |
| 22:32:48.409 | 12 | `extract_page` 返回官网首页文本：`現正預售` 列表含 `復仇者聯盟5：末日降臨`、`2D / 2D ATMOS / 2D MX4D`、`IIA(香港), B(澳門)`、`151分鐘`，末尾有 `【 澳門 】2D戲票一律MOP 60` |
| 22:32:57 | 13 | `browser_get_links` → 空，SPA 提示（第 2 次） |
| 22:33:07 / 22:33:13 | 14–15 | `scroll`；截图 #2 → 模型描述“看到 Avengers 5 海报和 cookie 横幅” |
| 22:33:22 | 16 | 第 1 次点击失败：`selector not found`（`img[alt*="復仇者聯盟5"]`） |
| 22:33:28 | 17 | Bing `site:emperorcinemas.com ...` → 返回快递查询（无关） |
| 22:33:37–22:33:59 | 18–21 | 重新导航官网；点击 `a[href*="movie"]`、`::-p-text(接受所有)`、`[class*="accept"]` 全部失败（其中 `::-p-text` 为 `Error: Uncaught`） |
| 22:34:06 / 22:34:16 / 22:34:22 | 22–24 | 第 2 次 Bing垃圾结果（QQ 邮箱）；点击 `a:has-text("電影")` → `Uncaught`；第 3 次 Bing（巴黎酒店） |
| 22:34:31–22:34:52 | 25–28 | 导航 `cinematicketing.galaxymacau.com`；截图 #3（6,757 字节，纯白）→ 模型说“Blank white page.”；`extract_page` 空；`get_links` 空（第 3 次） |
| 22:34:59 | 29 | 返回 `emperorcinemas.com/zh/main` |
| 22:35:08–22:35:25 | 30–32 | 3 次点击失败：`div:contains("電影")`（`Uncaught`）、`[class*="nav"]`（not found）、`li`（not found） |
| 22:35:33 / 22:35:47 | 33, 35 | 点击 `span`、`a` 成功，但页面没跳转（点到了非导航元素） |
| 22:36:10–22:36:20 | 38–39 | 猜路径 `navigate /zh/movie`；`extract_page` 返回与首页相同的文本 → 模型判断“Same page regardless of path — SPA fallback” |
| 22:36:25–22:36:48 | 40–44 | 点击 `button`、`button:last-of-type`（切了轮播图）；截图 #4、#5 |
| 22:36:55 | 45 | 模型从截图读到：`澳門葡京人限定 全民共享 | 一至日 | 2D戲票 MOP 60 原價 MOP 115`（“原價 MOP 115”只在图片里，工具文本中没有） |
| 22:37:12–22:37:49 | 47–52 | 继续猜：`[class*="sidebar"]`、`[class*="Mui"]`（not found）、`[class*="mantine"]`（成功但无变化）、`a:nth-of-type(2)`（not found）、`a:first-of-type`（成功但无跳转） |
| 22:37:57–22:38:00 | 53 | 第 7 次 `browser_search`（Bing）→ 返回学习通/超星（完全无关） |
| 22:38:06.266 | 54 | assistant message `interrupted:true`，reasoning 只有 `B`（正在生成下一步时被终止） |
| 22:38:06.268 | — | `turn/end`：`{"kind":"aborted","reason":{"kind":"disposed"}}` |
| 22:38:06.413 | — | `task-control.json` 更新：`status:"done"`，`summary:"I'll start by planning the steps, then use the browser to check Macau cinema websites."` |
| 22:38:06.415 | — | `inbox.json` 新增 `task_failed` / `TIMEOUT after 600000ms`（taskId 同上） |
| 22:38:06.419 | — | gateway 日志：`[tenant] task finished status:"failed"`，`dshSessionId` 指向本 session |

## 3. 工具统计

| 工具 | 调用 | 失败 | 总耗时 | 说明 |
|---|---:|---:|---:|---|
| `browser_session_open` | 1 | 0 | 186.6s | 唯一的大头；`initialUrl` 是 Google，之后 Google 导航失败 |
| `browser_click` | 17 | **11** | 0.5s | 8 次 `selector not found` + 3 次 `Error: Uncaught`（`::-p-text`、`:has-text`、`:contains` 这些 Playwright/jQuery 伪类） |
| `browser_search` | 7 | 1 | 14.4s | 1 次 Google 失败；6 次 Bing 成功中仅 step 7 与影院相关，4 次完全无关（快递、QQ 邮箱、巴黎酒店、学习通），1 次是澳门泛结果 |
| `browser_navigate` | 5 | 0 | 5.3s | 官网 `/zh/main` ×3、`/zh/movie` ×1、银河购票站根路径 ×1；从未导航到任何场次/购票 URL |
| `browser_extract_page` | 13 | 0 | 0.4s | 多次只能读到相同首页文本、CSS 或空；选 `a`/`span:nth-of-type(4)` 等常拿不到内容 |
| `browser_screenshot` | 5 | 0 | 1.1s | 全部 `includeImage:true`；全部返回图片 |
| `browser_get_links` | 3 | 0 | 0.1s | 3 次都为空，并每次都返回同一段 SPA 提示 |
| `browser_scroll` | 1 | 0 | 0.0s | 一次向下滚动 |
| `todo_write` | 1 | 0 | 0.0s | 只在开头调用一次，之后再未更新 |
| **合计** | **53** | **12** | **208.4s** | 0 次 bash / curl / web_fetch / web_search |

点击失败明细：

- `selector not found`（8 次）：step 16 `img[alt*="復仇者聯盟5"]`、step 19 `a[href*="movie"]`、step 21 `[class*="accept"]`、step 31 `[class*="nav"]`、step 32 `li`、step 47 `[class*="sidebar"]`、step 48 `[class*="Mui"]`、step 51 `a:nth-of-type(2)`
- `Error: Uncaught`（3 次）：step 20 `::-p-text(接受所有)`、step 23 `a:has-text("電影")`、step 30 `div:contains("電影")`（运行时工具只做 `document.querySelector`，不支持这些伪类，也没有给出解释性错误）
- 6 次“成功”的点击也没有把页面带到场次页：step 33 `span`、step 35 `a`、step 40 `button`、step 43 `button:last-of-type`（轮播）、step 49 `[class*="mantine"]`、step 52 `a:first-of-type`（logo/首页链接）

## 4. 逐题回答

### Q1. 时间都花在哪？有没有卡在某个页面或重复步骤？

- **主要时间不是工具执行，而是等待和模型往返。** 600s 中：
  - 约 19.1s：gateway/DSH 启动（任务创建到 turn 开始前）
  - 约 **186.6s（31%）**：`browser_session_open` 等沙盒审批；Chrome 真实启动 1.183s
  - 约 **372.5s（62%）**：54 步串行 LLM 往返（含 5 次 transport 重试）
  - 其余浏览器工具执行约 21.8s（3.6%）
- **不是单个工具挂住。** 除 `session_open` 外，最慢的 `browser_search` 是 2.6s；`navigate` 0.6–1.9s；`screenshot` 0.1–0.3s；`click` 全部 0–0.1s。没有出现 CDP 超时或页面加载阻塞（Google 那一次除外，它 0.16s 就报错了）。
- **但存在“同一站点重复失败”的模式。** 17 次点击全部发生在英皇官网，11 次报错，6 次成功也未进入新页面；官网 `/zh/main` 被导航 3 次，`/zh/movie` 被猜 1 次；`get_links` 空提示重复触发 3 次；Bing 搜索 7 次中有 4 次完全无关。从 22:32:48 拿到首页信息后，剩余 5 分 18 秒、41 次调用没有新增任何场次信息（只有 22:36:55 从截图补到“原價 MOP 115”）。
- **可提前结束的证据在 22:32:48 已出现**（见 Q4），但 agent 没有产出阶段性回答，也没有更新 todo。

### Q2. SPA 策略有没有生效？

**分成两层看：工具选择生效，交互结果失败。**

- **生效的部分：**
  - 本次运行时 0 次 `bash` / `curl` / `web_fetch`；所有网页动作都走 `mcp__mcp-browser__browser_*`。
  - 对照同一 prompt、重启前的会话 `session-fa26dfd3-370a-4b84-9946-40c9443baa60`（21:21–21:28）：它用了 **17 次 bash**，包含 `curl https://www.emperorcinemas.com/`、`curl ... main.js`、`grep ... main.js` 猜路由，以及 9 次 navigate；本次完全没有这类操作。
  - `browser_get_links` 的空结果提示被读到了：step 13 的 reasoning 明确写 `No accessible links (SPA). I need to click.`；之后也确实用了 `extract_page` 读正文、`screenshot` 确认渲染、`browser_search` 换入口。
- **没生效/卡死的部分：**
  - 运行时 `browser_click` 只支持 CSS selector（schema 里只有 `selector`/`sessionId`），而提示却说“可用页面文本线索构造 CSS 选择器”。SPA 的导航是 `span/div + onClick`、没有 href、没有稳定 class，模型只能不断猜 `:has-text`、`::-p-text`、`:contains`、`[class*=...]`，全部失败。
  - 提示建议“必要时 `browser_screenshot` 确认已渲染”，截图也确实返回并被模型看到；但运行时没有 `by=point` / 坐标点击，视觉看到的按钮无法变成动作。
  - 提示说“用 browser_search 拿真实 URL 再 navigate”，但运行时 `browser_search` 只返回 Bing 的页面文本（没有追加真实 URL 列表）；模型从文本里抄到了官网首页 URL，却拿不到场次页 URL；`hkmovie6`、`lisboetamacau` 这些结果 URL 也没有被打开。
  - 路径猜测 `/zh/movie` 返回的仍是首页内容（SPA fallback），模型自己也识别了，但没有改用其他入口或收尾。

结论：**SPA 策略改变了行为（不再 curl 分析 JS），但没有提供能完成 SPA 交互的工具能力；策略里的“点击导航元素”在本次运行环境中不可执行。**

### Q3. `browser_screenshot` 的 image block 有没有被模型看到？

**看到了，而且确实用于决策。**

- 5 次截图调用（step 11/15/26/42/44）全部 `includeImage:true`，结果内容都是 `[text, image]`；image block 是 `attachment` 形式的 1280×800 JPEG（会话记录中可见 `attachmentId=sha256:...`、`mediaType=image/jpeg`）。
- 后续 reasoning 的对应证据：
  - 截图 #1 后（step 12）：“The page rendered. It's Emperor Cinemas (Hong Kong) website... There's a cookie banner.”
  - 截图 #2 后（step 16）：“I can see the movie poster for Avengers 5: Doomsday. Also ... the cookie banner.”
  - 截图 #3 后（step 27）：“Blank white page.”
  - 截图 #4/#5 后（step 43）：“The cookie banner remains. The banner buttons are at bottom right...”（坐标/位置只能从图里得出）
  - 截图 #5 后（step 45）：“the promotion slide says `澳門葡京人限定 全民共享 | 一至日 | 2D戲票 MOP 60 原價 MOP 115`”。全量检索会话 JSON：“原價 MOP 115” 只出现在这条 reasoning 里，任何 `tool/result` 文本中都没有——**这是图片被模型实际消费的硬证据**。
- 视觉链路结论：截图→image block→模型理解正常，空白页也能靠图片识别（6,757 字节 JPEG）。问题不在“模型看不到”，而在“看到后没有可用的文本/坐标点击路径”，以及工具没有把“疑似空白/未渲染”作为结构化信号返回，导致 galaxy 空白页用掉 navigate→screenshot→extract→get_links 四个步骤才排除。

### Q4. 最后一次任务 10 分钟超时失败，中间有没有可用信息能提前结束？3 次失败换策略规则有没有执行？

**有，而且不少。**

22:32:48（step 12，任务开始后约 4 分 42 秒）官网首页文本已经给出：

- 影片《復仇者聯盟5：末日降臨》出现在「現正預售」列表；
- 版本：`2D`、`2D ATMOS`、`2D MX4D`；
- 时长 `151分鐘`（另有 2D 150 分钟版本）；分级 `IIA(香港), B(澳門)`；
- 官网：`https://www.emperorcinemas.com/zh/main`；
- 首页推广：`【 澳門 】2D戲票一律MOP 60`。

22:36:55（step 45）又从截图#5 得到：

- `澳門葡京人限定 全民共享 | 一至日 | 2D戲票 MOP 60 原價 MOP 115`（即澳门葡京人英皇戏院 2D 票价 MOP 60，原价 MOP 115）。

**仍未确认的只有：今晚（2026-12-18）具体场次时间。** 但一个合格的止损回答完全可以写成“官网首页显示该片正在预售（澳门分级 B，2D/ATMOS/MX4D），澳门 2D 票价 MOP 60；但我未能进入具体场次页，无法确认今晚具体场次时间，以上来源为 https://www.emperorcinemas.com/zh/main”。模型在 22:33 之后又花了约 5 分钟、41 次工具调用，没有产出任何用户可见文本。

**3 次失败换策略规则：没有执行。**

- 规则确实在提示中：`同一 URL 或同一策略连续失败 2 次立即换来源/换策略；任何单一策略最多尝试 3 次，第 3 次失败必须换策略`；`browser_click` 的描述也写了“同一站点连续 2 次点击无效（含 selector not found）就换策略”。
- 实际点击失败序列：step 16/19/20/21 连续 4 次失败后，step 23 仍继续；切到银河只做了 1 次导航，step 30/31/32 又连续 3 次失败后，step 33 继续点；后续 step 47/48/51 仍在猜。总计 11 次失败，没有一次触发“停止该策略并输出已知信息”。
- 搜索同样：6 次 Bing 成功里 4 次完全无关（快递/QQ 邮箱/巴黎酒店/学习通），仍然在第 7 次搜索后才被超时打断。
- 根因不是“规则没写”，而是：① 没有强制的失败计数与拦截，模型把每个新 selector 当成“新策略”；② 没有剩余时间感知（提示未注入时间预算，也没有计时工具/软截止）；③ 即使停止点击，也没有一个明确的“停止后必须输出什么”的强制动作；④ 22:32:48 之后的每一步都在等模型“再试一下”，而每步约 7s 的成本累积到超时。

**超时后 finalText 的问题：**

- 全量统计 54 条 assistant message，只有 step 1 含用户可见 `text`（`I'll start by planning...`），其余全是 reasoning + tool-call。
- step 54 在 22:38:06.266 被标记 `interrupted:true`，reasoning 仅 `B`；0.002s 后 DSH `turn/end` 为 `aborted/disposed`。
- `agent-core/agent-runner.js` 的 `finalText` 只累积 `text` 事件，所以超时结果就是 step 1 的句子。
- `server.js` 的 `trackTaskFinish()` 对非 cancelled 任务一律写 `status:'done'` 且把 `result.finalText` 写进 `summary`；而 `inbox.json` 正确记录 `task_failed` + `TIMEOUT after 600000ms`。因此 UI 任务列表可能显示“已完成 + 开场白”，与失败通知不一致。

## 5. 修复建议（按优先级；本轮不建议先改超时阈值）

### P0-1 消除 186.6s 的沙盒审批等待（运营/测试流程 + 可观测性）

- **无人值守测试/自动评测**：在任务开始前用同一个 `(tenant,user,conversation)` 预先 `browser_session_open`（10 分钟内会直接复用，不再弹审批），或把 `emperorcinemas.com` 等目标域写入站点的 `approval-scopes`（当前 `approval-scopes.json` 为空、`autoApproveAll=false`），让 `browser_session_open` 走自动批准路径。
- **人工测试**：发起任务后立即批准“浏览器沙盒申请”卡片，不要等模型开始操作才点；这 186s 是纯墙钟时间，模型只拿到结果后才继续。
- **网关侧可观测性**：把“等待审批”和“agent 运行”分别计时；在任务详情里显示 `sandbox.waitMs`，这样超时归因不会误导成“agent 不会用浏览器”。若审批等待超过 N 秒，UI 应有明显待处理提示。
- **不要用 Google 搜索 URL 作为 `initialUrl`**：Google 在当前环境 `ERR_CONNECTION_RESET`；建议默认 `about:blank` 或已知可达目标。`browser_session_open` 应等初始导航完成/失败后再返回，而不是先返回 `status:starting` 让模型在 18s 后用 `browser_search` 撞上同一失败。`browser_search` 默认 `google`，应在检测到 Google 不可达时自动回退 Bing（或直接默认 Bing）。
- **超时阈值**：在审批和收尾修好之前，单纯把 600s 提到更长只是“缓刑”；如果仍需在同一任务上验证，可临时设为 900s，但应同时给 agent 明确的截止时间。

### P0-2 让 agent 知道时间并强制收尾（提示词 + 网关）

- **注入时间预算**：gateway 已知 600s 硬超时和开始时间；在 system prompt 或 task prompt 里写明：“本次任务硬超时 10 分钟；最晚 **HH:MM** 必须停止检索并输出最终答复（可说明未查到）。”当前模型完全不知道已经过了 5 分钟还是 9 分钟。
- **软截止 + 强制收尾**：在剩余预算约 20–25% 时（或对每次工具结果附上 `elapsed`/`remaining`），在工具结果或系统消息里追加：`[TIME] 已用 Xs / 剩余 Ys；请立即收尾：输出已确认事实、未确认项、来源 URL，不要再发起新的 browser_click/browser_search`。到点后 gateway 应保留这次最终输出，而不是直接杀在 reasoning 中间。
- **明确且可执行的 fallback**：提示词里加：“如果无法进入具体场次/购票页，必须明确说‘未能确认今晚具体场次’，并给出已确认的官网链接、在映/预售信息与已知票价；禁止用猜测填补时间/场次/价格。”同时明确“今晚”按澳门时区（UTC+8）理解。
- **把“3 次失败换策略”变成硬约束**：在 MCP 工具层计数（同一 session + 同一 URL/动作类型连续失败），第 3 次失败时返回 `isError:true` 的强提示，例如：`已连续 3 次 browser_click 失败。禁止继续尝试 CSS 选择器；下一步必须用 by=text/browser_locate、切换到其它来源，或直接输出已知信息`。如果工具仍无可用定位方式，则应允许直接拒绝第 4 次点击（比让模型继续消耗每步 7s 更好）。同时把“策略”定义为动作/来源级，不是每个新 selector。
- **阶段性输出**：可要求 agent 在拿到首批确证信息后（如已确认影片/官网/票价）先输出一条简短的阶段性结论，或至少在 todo 中更新进度；这样即使超时，最终呈现也能保留实质信息，而不是第 1 步开场白。

### P0-3 让 SPA 真正可操作（部署已存在于当前工作区的 v48 改动）

- **部署并确认运行时加载**：当前 `dsh-standalone/mcp-browser/server.js` / `client.js` 已有 `by=text`、`by=role`、`by=label`、`by=placeholder`、`by=name`、`by=point`、`browser_locate`，以及失败时候选元素回填。本次 22:28 运行时的 schema 没有这些；请确认这些文件已被实际运行中的 MCP 进程加载（本次日志显示 gateway 22:25 重启，但 MCP 进程可能仍是旧版或文件 22:42 才更新）。
- **错误要可采取行动**：对于 `:has-text`、`::-p-text`、`:contains` 等非标准选择器，在客户端预检并返回 `不支持的伪类；请改用 by=text`，而不是 `Error: Uncaught`。失败时回传候选元素（文本、role、selector、rect），减少额外 `extract_page`。
- **视觉到动作**：`browser_screenshot` + `browser_click {by:'point'}`（坐标来自同视口截图）能解决 `div/span onClick` 且无稳定 class 的 SPA 导航；本次模型已经从截图看到了底部按钮和轮播，却没有任何坐标点击能力。
- **页面就绪/空白判定**：`browser_navigate` 后等待 `document.readyState`/关键文本；`browser_extract_page` 返回 `url/title/readyState/body 字符数/疑似空白`，别只给“页面没有可提取的文本”；`browser_screenshot` 可加 `suspectedBlank` 元数据并在空白时自动等待重试一次（本次 galaxy 空白页花了 4 步才确认）。
- **`browser_get_links` 提示与真实能力对齐**：提示当前让模型“用页面文本线索构造 CSS 选择器”，但导航是无 href 的 span/div 时这不成立；应改为推荐 `browser_locate` / `by=text` / `by=point`，并说明 SPA 下不要凭 URL 猜路径。
- **搜索入口**：`browser_search` 应追加真实结果 URL（当前 HEAD 的代码注释已写明这是为 Macau 任务加的）；同时加结果相关性判断，Bing 返回 QQ 邮箱/快递/酒店时明确返回“未找到相关结果”，而不是把整页垃圾文本交给模型。可尝试 Bing 的 `cc=mo` / `setlang=zh-hant` 参数或增加 DuckDuckGo/Baidu 引擎；必要时允许内置 `web_search` 仅做 URL 发现，再由浏览器打开验证。
- **搜索路径建议**：提示词可直接给出官方入口（`https://www.emperorcinemas.com/zh/main`）和搜索到的澳门葡京人场馆页（`https://www.lisboetamacau.com/zh-hant/enjoy/emperor-cinemas`），不要鼓励模型先 Google 再猜 `/showtimes`、`/cinema`、`/tickets`、`/movie`；本次 `/zh/movie` 是 SPA fallback，白费一步。

### P1 超时结果与状态一致性

- **不要用第一步进度句作为超时 `finalText`**：超时时 gateway 应返回明确的失败状态，并构造“未完成”的结果；可以附带最近工具摘要（如打开过的 URL、已确认的票价/上映信息），不要把 `I'll start by planning...` 当最终答案。若无法摘要，至少 `finalText` 为空并标记 `TIMEOUT`。
- **`task-control.json`**：`trackTaskFinish` 目前对非 cancelled 一律写 `status:'done'`，失败任务（`result.ok=false`/TIMEOUT）应记录为 failed/cancelled，`summary` 也不应保存开场白；应与 `inbox` 的 `TIMEOUT` 状态一致。
- **保留被杀时的有效输出**：如果将来 agent 在超时前已输出部分结论，gateway 应保留最后一条有内容的 assistant text（而不是只累积到第一步）；并在 UI 上区分“部分结果/超时”。

### P1 任务范围与验收

- 缩小到单一目标：“只查英皇戲院（澳門葡京人）的官网，今晚《復仇者聯盟5》有没有场次；查不到场次就报告已确认的上映/票价信息并说明未确认项。”避免在多个澳门影院（银河/英皇）间来回切换。
- 明确“今晚”为 2026-12-18 澳门时间（UTC+8），并要求最终答案列出来源 URL 与打开时间。
- 验收标准除“正确信息”外，再加两条：**在 600s 内输出最终答复**、**达到失败阈值即止损，不编造**。当前任务没有任何“何时必须停”的验收约束，模型倾向于继续尝试。

### P2 建议的验证顺序（不改产品代码也可先做）

1. 先在一个可立即自动批准的浏览器沙盒里重跑同一用例，确认 `browser_session_open` < 5s；观察剩余时间是否足够。
2. 仅加时间预算与“连续 3 次失败强制收尾”提示/网关附加信息，确认超时前能产出包含官网信息的部分答案。
3. 加载 `by=text`/`browser_locate`/`by=point` 的 MCP 版本，确认点击官网导航能进入场次页；若仍不能，至少错误信息应给出候选元素。
4. 最后一次再考虑调整 600s 阈值；当前数据显示，审批等待 186.6s + 54 步模型生成 372.5s 已经占满 560s，10 分钟对“必须打开 SPA 场次页”的任务偏紧。

## 6. 未改动声明

- 本次只新建了本报告 `/home/aoi/bishe/dockerdemo/TICKET-POSTMORTEM.md`。
- **没有修改** `mirror-gateway/`、`dsh-standalone/`（含 `mcp-browser/` 和 `.dsh-home/sessions/` 会话存档）、`web/`、`tests/`、`docker/`、`scripts/` 等任何产品代码、配置或会话文件；没有重启网关，没有调用写接口。
- 仅进行了只读解析/检索：会话 JSONL、`mirror-gateway/.tmp/v3-gateway.log`、`.data/inbox.json`、`.data/task-control.json`、`.data/approval-scopes.json`、相关源码（`mirror-gateway/agent-core/agent-runner.js`、`mirror-gateway/server.js`、`dsh-standalone/mcp-browser/server.js`、`client.js`）；解压后的会话内容仅存放在 `/tmp/session.v4.jsonl` 等临时分析文件，不在产品仓库内。
