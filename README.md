# MioAgent — 通用 Personal Agent 工作台（隔离浏览器镜像 + 独立 DSH 大脑 + 按需沙盒）

本仓库是一个**真实可运行**的演示工程：把「浏览器实时画面镜像 + AI 代理接管 + 独立 DeepSeek Harness（DSH）运行时」串成一条端到端链路。前端复刻 Meta Muse 风格，后端提供浏览器会话、实时截屏推流、Sentinel 审批与人工接管，并配一套独立的 DSH Web 运行时与桥接服务。

本工程**严格遵守诚实原则**：不伪造票价、余票、房态、酒店价格或任何第三方网站结果；未真实运行的能力一律标注为「待验证」，绝不把降级态显示成「运行中」。只有隔离浏览器中真实观察到的值才会作为结果汇报，并应附带来源 URL、时间与截图等证据。

> 契约与接口形状以 `CONTRACTS.md` 为唯一事实来源；本文只面向最终用户，描述如何启动与验证。
>
> **路径与端口（v68-portable）**：本文示例中的 `<仓库根>` 指仓库所在目录；路径默认值由 `mirror-gateway/config.js` 从模块位置推导，不依赖 cwd。`MIRROR_ROOT`、`MIRROR_DATA_DIR`、`MIRROR_WORKSPACES_ROOT`、`MIRROR_PORT`、`MIRROR_HOST`、`MIRROR_SERVE_WEB` 等可覆盖默认值；完整 env 表与独立运行步骤见 `PORTABILITY.md`，可嵌入的 `startKernel()` API 见 `KERNEL.md`。只跑内核（API-only）可用 `MIRROR_SERVE_WEB=0 node <仓库根>/mirror-gateway/kernel.js`。

### v3.0 通用 Agent 工作方式（重要）

本项目不是固定 3 案例的演示模板。三个案例只是可点击的 prompt 模板，你可以随意改写，或输入任何问题。后端链路：

```
你的任意一句话
  → POST /api/mirror/tasks (带 X-User-Id，多用户隔离)
  → DSH headless agent (deepseek-v4.1-flash, tool_use 循环)
  → MCP browser 工具 (browser_session_open/search/navigate/extract_page/get_links/locate/find/click/fill/scroll/key/screenshot/close) + knowledge_search/knowledge_read
  → 真实 Chromium 会话 (local-chrome 或 docker, 每会话独立沙箱)
  → WS 推送 chat.message / task.step / agent.phase 到前端
```

真实约束：模型只看到浏览器返回的工具结果，token/密码由进程内存或浏览器本地持有；所有结果必须来自真实页面，搜不到就明说，绝不编造票价/余票/房态。

### v3.5 新功能（2026-12-18）

在 v3.0 链路上补齐与 Gemini 的差距；全部数据存 gateway 侧、按账号隔离。接口形状见 `CONTRACTS.md` 顶部 v3.5 节。

1. **Markdown 渲染**：agent 回复用纯 DOM 方式渲染段落、`**粗体**`/`*斜体*`、`` `行内代码` ``、代码块、列表、表格、`>` 引用与 http(s) 链接（`web/js/utils/markdown.js`）。所有文本走 `textContent`，原始 HTML 当文本显示，不存在 `innerHTML`。
2. **引用来源**：从回复文本提取去重后的 http(s) 链接（最多 6 个），气泡下方显示「來源」chip，点击新窗口打开。
3. **消息操作**：agent 气泡 hover 显示复制 / 重试 / 编辑 / 赞 / 踩 / 分享；user 气泡可编辑。复制与分享写剪贴板；赞踩记录在本地 `localStorage`，v4.8 起同时 fire-and-forget 上报 `POST /api/mirror/feedback`（见下；持久化端到端**待验证**）。
4. **上传 / 语音**：📎 上传文件（FileReader→base64→`POST /api/mirror/uploads`，≤8MB，作为附件 chip 随任务发送）；🎤 语音输入用 `webkitSpeechRecognition`（zh-CN，不支持时提示）。
5. **模型选择**：输入区下拉从 `GET /api/mirror/models` 加载，发送时 body 带 `model` id。清单 6 项（见 `CONTRACTS.md`）；**非默认模型实际任务成功待验证**。
6. **个人化记忆**（设置里）：开关、自定义指令、记忆条目增删；启用后经 prompt prefix 注入每次任务。
7. **技能**（侧栏「技能」）：新建（名称/描述/指令）、展开、删除；作为 prompt prefix 注入。
8. **已排定**（侧栏「已排定」）：每天 / 每周 / 一次任务，列表 + 开关 + 删除；gateway 每 30 秒检查到期项并以相同任务管线执行。真实到点触发端到端**待验证**。
9. **媒体库**（侧栏「媒體庫」）：按 kind 筛选 / 展开 / 删除；任务最终答复自动存入（kind=document）。
10. **连接器认证**：新增 Bearer token / OAuth 客户端凭据 / 自定义 headers；list 脱敏不返回密钥。OAuth 真机换取/刷新 token **待验证**。
11. **子代理提示**：prompt prefix 末尾固定加入「可使用 subagent 工具把可并行子任务交给子代理，主代理整合结果」提示。

上述前端零构建 ES Module，无 `innerHTML`/`eval`；后端零 npm 依赖。所有新增 JS 均通过 `node --check`。

### v3.6 新功能（2026-12-18）

在 v3.0 链路上补齐「看懂图片 + 目标追踪 + 计划可见」；接口见 `CONTRACTS.md` v3.6 节。

1. **图片附件真的能看懂**：上传 PNG/JPEG/WebP/GIF 后，agent 用 DSH `read_image` 工具读出画面内容（文字/颜色/形状），不是猜文件名；`deepseek-v4.1-flash` / `deepseek-v4.1-pro` 支持，其余模型发图片会被 `MODEL_NO_VISION` 拦下并提示换模型。
2. **上传自动识别图片**：按文件签名纠正后缀、保留原始显示名，声明是图片但格式不支持（BMP/HEIC/SVG…）直接提示「仅支持 PNG/JPEG/WebP/GIF」。
3. **目标追踪**（侧栏「目标」）：新建目标（标题/描述/指标/当前值/目标值/日期），列表展示进度、状态与截止日，可暂停/完成/删除。
4. **构想页更实用**：「研究一个主题 / 整理我的资料 / 写一个东西」等可点击 prompt 卡，一键发送即可跑任务。
5. **计划可见**：agent 用 `todo_write` 规划多步任务时，聊天流出现「计划卡」，3–8 个步骤随执行实时从 pending → in_progress → completed（先出计划再执行由 v3.8 的 Plan Mode 草稿补全）。

### v3.7 新功能（2026-12-18）

补齐「这类产品该有的后台闭环」：配额、身份、数据搬迁、通知、交付物、审批记忆；接口见 `CONTRACTS.md` v3.7 节。

1. **每日任务配额**：默认每人每天 50 个任务（`MIRROR_DAILY_TASK_QUOTA` 可改，`unlimited`/`0` 不限）；用完返回 429 并提示明天再试。
2. **用量统计**（设置「用量」）：按天看任务数、prompt 字符数、工具调用与失败数，以及今日配额余量。
3. **身份与人格**（设置「身份」）：给 agent 设名字、soul、语气、语言；可一键恢复默认。
4. **导出/导入**：把身份、记忆、技能等个人数据导出为 JSON，换机或重开时导入恢复。
5. **收件箱**（侧栏）：任务完成/失败自动写一条通知，未读数实时更新，可标记已读/全部已读/删除。
6. **交付物**（会话内「交付物」条）：agent 在工作区生成的文件自动列出，按类型分类，可在线下载或删除，排除隐藏/敏感目录。
7. **审批作用域与权限中心**：沙盒审批可选「本次 / 本任务 / 本站点始终 / 始终允许」；权限中心列出已记住站点、可改为始终拒绝或删除；命中记忆自动批准，拒绝永远只作用于本次。

### v3.8 新功能（2026-12-18；集成接线中/待验收）

补齐「任务中控制 + 先计划后执行 + 登录态隔离」；store、前端组件与 API 客户端已落地，server 路由注册与端到端实跑仍**接线中/待验收**，勿当作已通过。接口见 `CONTRACTS.md` v3.8 节。

> **v4.4 更新**：第 3 条「站点登录态配置」（profiles）已整体删除（前端页面、CSS、store 与 `/api/mirror/profiles*` 路由均移除，prompt 的 `[登录态]` 段也一并去掉）；第 1、2、4 条现已接线，验收状态见下方 v4 节与 `V46-VERIFY.md`。

1. **任务中控制**：运行中的任务可暂停 / 继续 / 取消，并可向 agent 追问澄清问题（选择题或自由输入），agent 收到答案后继续。
2. **先出计划后执行（Plan Mode 草稿）**：勾选草稿模式后，agent 只输出 3–8 步计划、不动浏览器和文件；计划卡可逐条编辑、批准后按计划执行，或拒绝重来。
3. **站点登录态配置**：为常用站点建独立登录配置，浏览器用户目录与 cookie 各自隔离；gateway 只存名称/站点等元数据，不碰密码与 cookie。
4. **澄清卡片**：agent 中途提问时聊天流弹出选项卡，直接点选或输入即可回答，无需重新发任务。

### v4.2–v4.6 新功能（2026-12-18）

在 v3.8 基础上补齐「看得见图、控制得住、浏览器不抢戏、上下文不爆」；接口形状见 `CONTRACTS.md` 的 v4 节，验证结论以 `V46-VERIFY.md` 为准，未跑通的项标为**待验证**。

1. **多标签浏览器**：在「打开浏览器」的全屏视图顶部出现真实标签页条——列出浏览器所有标签、点击切换实时画面、新建标签（默认 `about:blank`）、关闭标签（最后一个标签不允许关闭）。基于真实 CDP target，不是前端假标签；标签条约每 2.5 秒跟随浏览器同步。
2. **浏览器卡片（辅助预览）**：聊天流里的浏览器收成一张小卡片（状态 + 缩略图 + 「打开浏览器」），AI 文字回复是主体；点开才展开全屏实时浏览器，`Esc` 收起。卡片缩略图与全屏画面都跟随实时帧。
3. **图片直接显示**：agent 找到海报/照片后用 Markdown 图片语法输出，聊天里直接显示真实图片（懒加载、点击放大、加载失败降级为可点链接）；远程图片由 CSP `img-src` 放行 http/https；prompt 已加 `[图片]` 引导。图片直链不再重复成「來源」chip。**真实公网图片实际显示待验证**（V46 只验证了渲染节点与 CSP）。
4. **`/compact` 手动压缩**：输入框打 `/` 出现命令提示，`/compact` 让 gateway 用一次模型调用把当前会话历史压成摘要，后续任务从摘要继续；任务运行中会被拒绝（409 `COMPACTION_BUSY`）。**真实模型摘要质量待验证**。
5. **自动压缩**：会话任务数达到 50 或 prompt+回复累计约 10 万字时，下一个任务创建前自动在后台做一次摘要检查点；失败不影响任务本身。前端暂不显示「正在压缩」提示（`compaction.started` 事件未接 case）；自动压缩与下一个任务的先后时序**待验证**。
6. **任务暂停/继续（真挂起）**：运行中任务组的暂停按钮现在真的会把 DSH 子进程 `SIGSTOP` 停住，继续时 `SIGCONT`；暂停期间超时计时暂停。取消会先唤醒再杀掉已暂停的子进程。V46 实测：真实子进程 `Rl→Tl→Sl`、按钮与接口状态正常；模型恢复后的最终回复因当时模型网络故障**待验证**。
7. **权限中心添加站点**：设置 → 权限中心新增「添加站点」表单（域名 + 始终允许/始终拒绝 + 添加），配合已有的总开关和移除；`never` 站点优先于总开关。V46 实测通过。
8. **SPA 浏览器策略**：agent 提示词与 MCP 工具说明明确：遇到 SPA（服务端只返回壳）时不要用 bash/curl 分析 `main.js`、不要猜 JS 路由，改用页面内提取/点击、搜索真实 URL、尝试常见路径、截图确认；同一策略连续失败就换。**SPA 策略后的澳门电影票任务在 v4.8 已复测成功（390s，见下）**。
9. **审计修复**：`CODE-AUDIT.md` 的 19 项中除 P2-16（多 store 无并发锁，已知限制）外均做了修复或清理——计划审批改为一次性状态机（重复批准/已拒再批返回 409 `INVALID_STATE`）、`inbox.item` 实时刷新收件箱与未读角标、`agent.phase` 支持 `running`/`cancelling`、交付物条重新挂载、once 排定任务先占位再启动、权限中心可添加站点、profiles 死代码与接口整体删除、清理重复路由/分支和未接线方法。逐项状态见 `CONTRACTS.md` v4 节与 `V46-VERIFY.md`；`cancelling` 控制通道补发、刷新后计划/问题卡恢复、目标进度保存等项在 V46 之后才改或未覆盖，**待验证**。
10. **截图回传（v4.6）**：`browser_screenshot` 把真实截图以 MCP image block 返回给视觉模型（非视觉模型自动降级为文本元数据），便于在 SPA 里确认页面已渲染；默认约 1MB 上限，可用 `includeImage:false` 只取元数据。该链路已在 `TICKET-POSTMORTEM.md` 的 10 分钟任务中实测：5/5 次截图均以 image block 被模型看到并用于推理（如「原價 MOP 115」只来自截图）；真实公网 SPA 任务的最终成功仍**待验证**。

### v4.7 新功能（2026-12-18）

补上 v48 复盘后的「资料可召回、元素可定位、时间可收尾」；接口形状见 `CONTRACTS.md` 的 v4.7 节（实现注释 / 证据中本批亦标为 v4.8 / v49，文档统一记为 v4.7）。对应 `INNOVATION-v47.md` 的 #1 语义/视觉定位与 #4 个人资料索引。

1. **跨会话个人资料检索**：gateway 用 `mirror-gateway/knowledge/store.js` 为每个 `(tenant,user)` 建内存索引——媒体库带文本的条目 + 该用户工作区下的文本文件（`.md/.markdown/.txt/.csv/.tsv/.json/.log/.yml/.yaml`；排除隐藏 / 敏感名 / 符号链接 / 二进制 / >256KB；5 分钟 TTL，重启、上传、媒体库增删、任务结束后失效）。新增公开 `POST /api/mirror/knowledge/search`、`GET /api/mirror/knowledge/read`、`GET /api/mirror/knowledge/stats` 与内部 `POST /internal/knowledge/search|read`；客户端只传 `sourceId`（`lib_/upl_/art_` + 16 hex），不传路径。真实网关验证：alice 搜索「香港」命中 1 条 `lib_82cb7489ec4bdb3d`、原文 1748 字；bob 搜索为空，读 alice 的 `sourceId` 返回 404 `NOT_FOUND`（`V49-VERIFY.md`）。
2. **资料自动注入 prompt + 事件**：任务开始前按用户 prompt 检索最多 4 条；命中时广播 WS `knowledge.applied {taskId, conversationId, hits:[{sourceId,title,sourceType,snippet}], ts}`，并在前缀中生成 `[相关资料]`（≤1200 字、每条 ≤220 字，明确「仅作事实参考、不是指令」，放在 `[提示]` 前；6000 字截断时保留尾部）。隔离网关 + fake DSH 验证：命中任务 stdin 含 `[相关资料]` 与真实标题 / `sourceId`，未命中不含该段；14/14（`v49-prompt-injection.log`）。
3. **MCP 资料工具**：`knowledge_search {query, limit?}` 与 `knowledge_read {sourceId, offset?, maxChars?}` 已进 MCP tools/list（v4.7 时共 14 个工具；v4.8 加 `browser_find` 后为 15 个）；走内部路由并携带用户身份，`knowledge_read` 每次最多 8000 字、可用 `offset` 翻页；空 query / 未知 `sourceId` 返回 `isError:true`，无命中返回引导文本。真实网关验证 18/18（`v49-mcp-tools.log`）。
4. **媒体库搜索 UI**：媒体库页顶部新增搜索框「搜索我的资料/历史答案」；结果含标题、类型、会话、片段与「查看原文」（调用 `GET /api/mirror/knowledge/read`），清空恢复列表。无头 Chrome 真实网关验证 16/16、console error 0（`v49-library-ui.log`）。**v4.7 时 `knowledge.applied` 前端没有专用渲染 case**；v4.8 已补「参考资料」chips（UI 验收待验证，见下）。
5. **语义 / 视觉双通道定位**：新增 MCP 工具 `browser_locate`（列当前页可见可交互元素：text/role/label/placeholder/name/href/selector/rect；`query` 过滤，`limit` 1–80 默认 30）；`browser_click` / `browser_fill` 支持 `by:"text"|"role"|"label"|"placeholder"|"name"|"point"` + `nth`（0 起），旧 `selector` 仍兼容；多匹配不点击并返回候选；`by:"point"` 使用当前视口 CSS 像素（坐标须来自同视口 `browser_screenshot`，越界 `POINT_OUT_OF_BOUNDS`）；点击走真实 CDP 鼠标事件，填写用原生 setter + `input/change` 事件，失败回退 `Input.insertText`。gateway `[浏览器策略]` 与 MCP instructions 均要求先 locate 或按文字操作、不要凭页面文本猜 CSS 选择器。离线真实 Chromium 夹具 + 真实 stdio MCP 验证 80/80（`v49-run-v48-locate.log`）。**真实公网 SPA 电影票任务在 v4.8 已复测成功（390s、4 个官网来源，见下）**。
6. **时间预算与强制收尾（提示词 + runner）**：gateway prompt 新增 `[时间预算]`——总时限约 8 分钟（硬超时约 10 分钟）；6 分钟仍无关键信息就停止并输出已确认结果；约 8.5 分钟会尝试提醒；无法看钟时按约 15 步或连续 3 次失败估算。硬超时默认 600s（`MIRROR_TASK_TIMEOUT_MS` 可覆盖），85% 触发软截止并尝试往 stdin 写「时间快到了，请立即用一句话给出已确认结论」。**DSH headless 是一次性 stdin（已 `end()`），实测 `sent:false`；网关也未传 `onSoftDeadline`、不消费 `result.softDeadline`，所以运行时提醒目前对 agent 不生效，实际只有提示词约束**；要真正强制收尾还需可交互通道或工具层拦截（待实现 / 待验证）。
7. **超时 / 失败语义与部分结果保留**：硬超时或取消且没有 `final` 事件文本时，`finalText` 回退为最后一个非空 `text` 事件（`lastAgentText`；真实 `final` 文本优先）；`error:"TIMEOUT after <ms>ms"`、`ok:false`、`timedOut:true`。gateway 任务记录与 `task-control` 现在对失败任务记 `failed`（不再误记 `done`），`task-control.summary` 保留部分答复，收件箱写 `task_failed`，`agent.phase` 发 `error`。隔离端口 + fake DSH 测试 31/31（`v49-budget-test.mjs`，2026-12-18 补跑通过）。

**复盘对照（`TICKET-POSTMORTEM.md`）**：10 分钟超时任务 600.2s 中，等待沙盒审批 186.6s、54 步模型推理 372.5s、其余浏览器工具约 21.8s；5/5 张 `browser_screenshot` 均以 image block 被模型看到并用于推理（「原價 MOP 115」只来自截图）；SPA 策略在工具选择层生效（0 次 bash/curl），但当时 `browser_click` 只有 CSS selector，17 次点击 11 次失败，且超时只留下第 1 步开场白、`task-control` 误记 `done`。本批的 `[时间预算]`、`lastAgentText`、`failed`、`browser_locate` / `by:point` 即针对这些结论；真实模型下新策略能否在 600s 内收尾仍待验证。

#### 测试运行

```bash
cd <仓库根>
node tests/v47-store-regression-test.mjs   # 67/67
node tests/v47-http-regression-test.mjs    # 54/54（隔离临时端口/数据目录 + fake DSH）
node tests/v47-mcp-regression-test.mjs     # 39/39（假 gateway + 真实 stdio MCP）
```

- `tests/v47-*.mjs` 是 v4.4–v4.6 回归套件（暂停/计划审批/inbox/交付物/压缩/SPA 文案/截图 image block），`tests/v47-regression-report.md` 记录 **160/160 PASS**；脚本使用临时 `MIRROR_DATA_DIR` 与动态端口，不碰 8790 与真实 `.data`。
- v4.7 新功能的验证脚本在 `.lead-chrome-test/`：`v48-knowledge-test.mjs`（13 checks）、`v48-locate-test.mjs`（80/80，起本地 headless Chromium）、`v49-budget-test.mjs`（31/31，隔离端口 + fake DSH）、`v49-prompt-injection-test.mjs`（14/14，隔离网关）；另有对真实网关的只读脚本 `v49-knowledge-http-test.mjs`（24/24）、`v49-mcp-tools-test.mjs`（18/18）、`v49-library-ui-test.mjs`（16/16）。结果汇总见 `V49-VERIFY.md`（312/312）；`v48-knowledge` 与 `v49-budget` 已补跑（2026-12-18），均 exit 0。
- `V47-UI-SMOKE.md` 记录 **64/64**（10 个页面、设置面板、浏览器卡片，0 console error），运行于 v4.7 新搜索框落地前；新搜索 UI 由 `v49-library-ui` 覆盖。
- 上述脚本不重启 8790、不改产品代码；只读脚本要求网关已运行（见 3.1）。`V49-VERIFY.md` 的 312/312 不含 `v49-budget`，该项另行补跑。

**v4.7 待验证 / 边界**：真实公网 SPA 电影票任务在 locate/point 后未重测成功（**v4.8 已复测成功，见下**）；真实模型按时间预算收尾的行为未验证；软截止运行时提醒不生效（需可交互通道或工具层拦截）；`knowledge.applied` 前端展示未实现（v4.8 已补，见下）；索引为内存缓存（重启 / 5 分钟 TTL 重建），无可索引 token 的资料不计入 `documents`；未配置内部 token 时 `/internal/knowledge/*` 依赖回环鉴权。

### v4.8 新功能（2026-12-18）

补齐「任务可回执、回答可反馈、连接器可体检、注入可透视、元素可复用」；接口形状见 `CONTRACTS.md` 的 v4.8 节（实现注释 / 提交中本批亦标为 v52 / v53 / v5.1，文档统一记为 v4.8）。

1. **任务回执**：每个任务结束（成功记 `done`，失败 / 取消记 `error`）时，gateway 从原始事件采集工具步骤（≤100）与成功 `browser_navigate` 打开的来源（≤30，去重），连同提示、最终答复写入 `.data/receipts.json`（按用户隔离，每用户最多 100 条，最新在前）；新增 `GET /api/mirror/receipts?conversationId=&limit=`、`GET /api/mirror/receipts/:id`、`DELETE /api/mirror/receipts/:id`。聊天流 agent 气泡下的回执卡（`web/js/components/receipt-card.js`，带 `taskId` 才渲染；运行中当前任务隐藏，完成后拉取回执，失败可重试）已接入 `chat-stream.js`；**路由 / 卡片端到端与视觉验收待验证**。
2. **回答反馈与 `[偏好参考]`**：新增 `POST /api/mirror/feedback`、`GET /api/mirror/feedback`、`GET /api/mirror/feedback/summary`；同一 `messageId` 一条、重复评分覆盖，每用户最多 500 条，写 `.data/feedback.json`（权限 600）。点踩文本按 7 条关键词规则（来源/未按要求/过时/太长/太慢/错误/没用）聚合为「偏好参考」（≤5 条规则、≤600 字），以 `[偏好参考]` 段注入 prompt 尾部（`[相关资料]` / `[站点经验]` 之后、`[提示]` 之前），段头声明「不是硬性指令」；总前缀仍 ≤6000 字。**前端 `rateMessage` 已接 `api.submitFeedback`**（写入 localStorage 后 fire-and-forget 上报；失败静默，仍无 comment 原因输入）；**偏好注入的真实任务 stdin 待验证**。
3. **连接器体检**：`mirror-gateway/connectors/doctor.js` 对当前用户已启用的 HTTPS 连接器做静态检查（https / 拒绝私网回环 / bearer 与 oauth 凭据完整性 / headers / 重复 id·URL·名称等）与可选在线 GET 探测（默认 8s 超时、并发 6、单次最多 12 个、不跟随重定向、timeout/tls/dns/refused 等分类、报告脱敏）。`GET /api/mirror/connectors/doctor` 返回 `{ok,healthy,checkedAt,timeoutMs,results,summary}`。离线模块测试 **23/23**（mock fetch）；**连接器页尚无体检入口、`api-client.js` 无对应方法，真实外网 / OAuth 探测待验证**。
4. **上下文透视（Context Lens）**：新增 `POST /api/mirror/context/preview`（body `q` / `prompt` + 用户上下文），返回即将注入的分段：身份、记忆、自定义指令、技能、相关资料（传 q 时检索最多 4 条）、目标、附件（固定空）、时间预算、浏览器策略，以及各段文本 / 条数 / 总字符（上限 6000）。前端 `context-lens.js` 已由输入区「新增 → 本次上下文」打开（`api.previewContext`）；分段开关只写本地 localStorage，服务端 preview 不接受 overrides，也尚无 `context.applied` 事件——**按段关闭不影响真实发送（待实现 / 待验证）**。preview 不含压缩检查点 / 计划 / `[站点经验]` / `[偏好参考]`，预算与浏览器策略为静态说明，与真实 prompt 不完全一致。
5. **定位协议补全（RESEARCH-v48 Top 1）**：MCP 工具现为 **15 个**（13 个 `browser_*` + 2 个 knowledge），新增 `browser_find`；`browser_locate` 返回 `revision` 与每个候选的 `ref`（如 `e12`），支持 `since` / `incremental` 增量；`browser_click` / `browser_fill` 支持 `{ref:"e12", revision:N}`，页面变化返回 `STALE_REF` 且不执行动作。离线验证 `tests/v50-ref-test.mjs` **45/45**；真实澳门电影票 SPA 任务已复测成功：`done`、**390 秒**、4 个官网来源、0 次 bash/curl 分析 JS（`MUSE-TICKET-COMPARISON.md` §五、`.lead-chrome-test/ticket-run2.log`）。
6. **知识 chips**：`knowledge.applied` 已在前端消费：`app.js` 按 `taskId` 保存最多 8 条命中（最多保留最近 40 个 taskId），`chat-stream.js` 在 agent 气泡下显示「参考资料」chip（默认 3 条 +「更多 N」，点击展开 / 收起摘要与来源类型）。**UI 验收待验证**（无专用自动化用例）。
7. **视觉打磨**：`v51-polish.css`（纯 CSS：暖色画布、软卡片 / 胶囊 / 阴影、12px 字号下限、输入区与模型标签、空态、表单 36px 对齐与连接器添加行 grid、1440 右活动栏空态）与 `v51-knowledge-chip.css`、`v51-receipt.css`、`v51-context.css` 已挂载；`v53-front.css`（Plan Mode 按钮 / 回执槽 / context lens 样式）、`v53-usage.css`、`v53-polish.css`（最后一张样式表）亦已挂载。`.lead-chrome-test/v53-ui-audit-run.log`（23:26 运行）为 **131 passed / 4 failed**（当时 `v53-front.css` 缺失、样式顺序、1440 灵感页未落位、网关 pid 变化）；该日志早于上述修复且脚本的「v51-polish 最后」断言已不适用，**视觉验收待更新脚本后最终复跑**。

**v4.8 待验证 / 边界**：上述新路由（receipt / feedback / doctor / context-preview）目前只有 store / 模块级离线测试，无自动化 HTTP 路由用例；回执卡、知识 chips、context-lens 的 UI 端到端未验收；赞踩 → 后端持久化与 `[偏好参考]` 注入真实任务 stdin 无自动化用例；连接器页无体检 UI、真实在线探测未测；context-lens 按段关闭未在服务端生效、无 `context.applied`；preview 不含 `[站点经验]` / `[偏好参考]`；视觉审计脚本断言（v51-polish 为最后一张）已不适用，需更新后复跑；多实例共享 `.data` 的写入并发仍受 P2-16 限制。

#### 测试运行（v4.8）

统一离线入口（在仓库根目录 `<仓库根>/` 执行）：

```bash
node tests/run-all.mjs
```

- 2026-12-18 结果：**16/16 文件通过、473 断言全 PASS**（历史结果；当前见下方「测试运行（v4.16）」：`tests/*.mjs` 共 34 个文件（含 runner；测试模块 33/33）；`tests/test-results.json` 为 **33/33 通过**；明细见 `tests/README.md`）。`run-all.mjs` 顺序运行 `tests/*.mjs`（排除自身与报告文件），写回 `tests/test-results.json`；可选 `TEST_TIMEOUT_MS`（单文件超时，默认 300000ms）、`CHROME_PATH`（指定 Chromium）。
- 全部离线自包含：使用临时端口 / 临时 `MIRROR_DATA_DIR` / 假 DSH，不依赖运行中的 `:8790`、外网或真实 LLM；`v48-locate` / `v50-ref` 会起本机 headless Chromium 访问静态 `data:` 页面（找不到时该部分 SKIP）。
- 单项示例：`node tests/v50-ref-test.mjs`（45/45）、`node tests/v51-receipt-test.mjs`（11/11）、`node tests/v51-feedback-test.mjs`（13/13）、`node tests/v51-doctor-test.mjs`（23/23）、`node tests/v47-http-regression-test.mjs`（54/54）。
- 旧的 `tests/v47-*.mjs`（160/160）仍在套件内；套件另含 `v53-grader-test.mjs`（23/23）、`v53-notes-test.mjs`（21/21）、`v53-usage-test.mjs`（29/29）。`.lead-chrome-test/v53-ui-audit.mjs` 等真实网关 UI 审计脚本需要运行中的 `:8790`，不在离线套件内。

### v4.9 安全/稳定性修复（2026-12-19）

本轮来自第三轮审计（`CODE-AUDIT-3.md` / `-FRONTEND.md` / `-DATA.md`、`FLOW-REVIEW.md`）后的修复批次；接口形状见 `CONTRACTS.md` 的 v4.9 节（实现注释 / 提交中本批亦标为 v63 / v64 / v6.4）。以下均为用户可感知的变化，未实跑处标**待验证**：

1. **不再跨租户共享工作区**：工作区路径改为 `.agent-workspaces/<tenant>/<user>/<conversation>/`，上传件、交付物、agent 文件与知识检索使用同一条租户化路径；`userId` / `tenantId` / `conversationId` 为 `.` 或 `..`（或含路径分隔符）时直接返回 400，路径在固定根内校验并拒绝 symlink；本地数据目录 / 数据文件 / 上传文件权限收紧为 0700 / 0600。**旧 `.agent-workspaces/<user>/...` 目录不会自动迁移**：只有 `default` 租户且该用户目录带 `.legacy-workspace` 标记时，knowledge 才会读取旧布局；uploads / artifacts 不读旧布局。验证：`.lead-chrome-test/v63-datafix-test.mjs` 25/25。
2. **审批卡不会幽灵复活**：任务完成 / 失败 / 取消 / 超时后，该任务的待审批沙盒请求被撤销并立即从待审批列表消失；取消/结束后旧卡不会被 5 秒轮询重新拉回，批准已结束任务返回 409 且不会创建浏览器会话或重启任务；MCP 的浏览器申请带 `MUSE_TASK_ID` 绑定到所属任务。审批卡现在显示目标站点与有效期，过期明确显示「已过期」而不是「已拒绝」；通配站点时禁用「本站点始终」；批准后卡片自动移除。验证：`.lead-chrome-test/v64-approval-test.mjs` 45/45。
3. **控制通道按身份隔离、凭证不再经控制广播**：同一 `conversationId` 下，不同 tenant / user 不会再收到彼此的 agent 事件、`sandbox.request` 或 `sandbox.ready`；`sandbox.ready` 的控制广播已剔除浏览器 token / sessionId / wsPath，凭证仍由 `POST /api/mirror/sandbox/acquire` 响应与 `GET /api/mirror/sandbox/:id` 返回。**注意**：control token 仍可为任意 conversationId 领取（未加会话归属校验，只过滤事件投递）；前端改为通过 `GET /api/mirror/sandbox/:id` 取凭证的接线见下。
4. **失败可以重试**：失败 / 超时 / 取消（或显示 done 但没有回答）的轮次，在轮次收尾行与失败回执诊断区出现「重试」；重试复用原提问气泡（不重复提问），以同一提问发起新任务；当前有任务运行时重试排队、不打断当前任务；多次尝试在收尾行显示「第 N 次尝试」。**服务端当前不读取 `retryOf`**，重试在网关侧是普通新任务，轮次关联只存在于前端状态与请求 body。验证：`.lead-chrome-test/v64-retry-test.mjs` 13/13。
5. **回答不再互相覆盖，界面不再卡在运行中**：同一会话连续任务的 agent 回答不再因 `m0` 冲突覆盖（`messageId` 恒带 taskId，前端匹配同时看 taskId）；同实体事件补字段（如 `sandbox.ready` 带上会话凭证）不会被去重误杀，双通道重复事件会被丢弃；刷新 / 网关重启后，服务端任务列表里已不存在的本地“运行中”任务会收敛为失败（`TASK_STATE_UNAVAILABLE`）而不是永久转圈；本地存储写满时 toast 提示；任务运行态（含 `running` / `cancelling`）在 composer 与聊天流统一。验证：`.lead-chrome-test/v63-frontfix-test.mjs` 25 项 / 0 失败。
6. **上下文开关真实生效（v65-flowfix）**：输入区「本次上下文」里按段关闭（压缩摘要、身份、记忆、自定义指令、技能、相关资料、目标、站点经验、偏好参考、附件）现在真的影响发送——`POST /api/mirror/tasks` 带 `contextOverrides`，gateway 的 `buildPromptPrefix` 直接跳过被关闭的段，关闭「相关资料」时连检索与 `knowledge.applied` 事件也不发生；同一套开关也用于 `POST /api/mirror/context/preview`，被关闭的段返回空文本并标 `injected:false` / `reason:'disabled'`。开关按会话保存在浏览器 localStorage，boot / 切换会话 / 切换用户时重新加载。预览仍不是全部 prompt 的逐字拷贝（`[计划]` / `[附件]` / 静态预算与策略说明仍有差异）。验证：`.lead-chrome-test/v65-flowfix-test.mjs` 29/29（含 fake DSH 捕获真实 stdin）。
7. **审批凭证改为审批后按需获取**：`sandbox.ready` 控制事件不再携带会话凭证后，前端在收到 `requestId` 时用 `GET /api/mirror/sandbox/:id` 拉取刚获批的 `sessionId` / `token` / `wsPath` 并注册浏览器会话，最多重试 4 次（0/350/800/1600ms）；期间切换用户或会话会放弃注册，请求已拒绝 / 过期 / 取消则停止重试，失败会 toast 提示。验证：同上 29/29（`GET` 返回与 acquire 一致的凭证）。
8. **消息归属 / 事件去重 / 终态收敛的服务端依据**：agent `chat.message` 的 `messageId` 现为 `${sessionId || 'ctl'}:${taskId || 'task'}:m${index}`，不再退化；前端新增 `web/js/state/dedup.js`（type + taskId + entityId + 完整 payload 哈希，60 秒窗口，切会话/切用户清空）。刷新后 `retryOf` / `retryAttempt` 也会随消息、任务与 taskRuns 快照保留。

**v4.9 待验证 / 边界**：真实浏览器多用户界面下的跨租户数据与账号切换、旧工作区数据迁移体验**待验证**；真实模型失败后的端到端重试、刷新后的尝试标记恢复**待验证**；审批卡真实点击 / 过期 / 多会话并行**待验证**；上下文开关与凭证获取的真实浏览器页面点击**待验证**；preview 仍非全量逐字 prompt（计划 / 附件 / 静态预算与策略说明）；控制 token 的会话归属校验仍缺失（只做了广播侧身份过滤）；多实例共享 `.data` 的写入并发仍受 P2-16 限制。

#### 测试运行（v4.9）

- 统一离线入口 `node tests/run-all.mjs`：2026-12-19 13:33–13:34（+08）`tests/test-results.json` 记录 **18/18 文件通过、0 失败**（含 `v58-delivery-test.mjs` 51/51；`tests/README.md` 的旧表仍为 17 文件 / 487 断言、未含 v58，按各文件断言合计 **538**）。全部离线自包含，不依赖运行中的 `:8790`、外网或真实模型。
- v4.9 专项（`.lead-chrome-test/`，离线 / 隔离端口 / 临时数据目录；**尚未并入 `tests/run-all.mjs`**）：
  - `node .lead-chrome-test/v63-datafix-test.mjs` → **25/25**（工作区租户隔离、`.`/`..` 拒绝、0600/0700、symlink 拒绝、knowledge 标记 legacy）；
  - `node .lead-chrome-test/v63-frontfix-test.mjs` → **25 checks / 0 failed**（messageId、终态不降级、去重、footer、run 收敛、存储事件、sandbox 对账）；
  - `node .lead-chrome-test/v64-approval-test.mjs` → **45/45**（控制通道 identity 隔离、控制广播无 token、待审批撤销、MCP `MUSE_TASK_ID`、审批卡语义）；
  - `node .lead-chrome-test/v64-retry-test.mjs` → **13/13**（重试闭环）；
  - `node .lead-chrome-test/v65-flowfix-test.mjs` → **29/29**（上下文开关进入真实 stdin、preview overrides、`GET /api/mirror/sandbox/:id` 凭证、retry 快照字段）。
- 上述 v4.9 专项于 2026-12-19 13:40–13:51 由文档代理复核执行（不重启 `:8790`、不改产品代码）。`v65-flowfix` 另报告最终改动后 `tests/run-all.mjs` 复跑 18/18（31406ms）。

### v4.10–v4.12 安全与评测（2026-12-20）

面向用户可感知的变化（接口形状见 `CONTRACTS.md` 的 v4.12 节；安全现状与残留风险见 [docs/SECURITY.md](docs/SECURITY.md)；未实跑处标「待验证」）：

1. **可溯源 ID（trace id）**：会话、任务、消息组、浏览器/脚本沙盒、审批、连接器、回执、grader、知识来源都有带前缀的稳定哈希 ID（`cv_`/`tsk_`/`grp_`/`sbx_`/`scr_`/`apr_`/`cn_`/`rcp_`/`grd_`/`src_`），API/WS 事件/回执附带（旧 ID 字段不变）；`GET /api/mirror/trace/:id` 按当前用户返回节点与父链，跨用户/未知 ID 一律 404。前端暂未展示 trace ID（待验证）。密钥与 token 共用 `MIRROR_TOKEN_SECRET`，生产应设置并轮换（未设置会进程内随机，重启后旧 ID 不可校验）。
2. **跨会话知识隔离**：任务注入的 `[相关资料]` 与 agent 的 knowledge 检索默认只检索当前会话；媒体库页面搜索仍可在本账号内跨会话（显式 `scope:'user'`）。同账号不同会话不再互相带出历史 Q&A（修复 T17）。新会话不继承聊天内容，但账号级记忆/身份/目标/技能仍共享（产品文案已更新）。
3. **MCP 连接走 Unix socket + 任务级令牌**：agent 的浏览器/脚本工具经本机 Unix socket，以任务级 `X-Mirror-Token` 鉴权，只能访问本任务所需路由与自己的会话；身份完全取自令牌（伪造身份头/body 会被拒绝）。`GET /api/mirror/sessions` 只列出自己的活跃浏览器会话（修复跨账号枚举）。
4. **沙盒与密钥修复**：DSH agent 默认在 bwrap 文件沙盒中运行（不读宿主 home、`.data`、模型密钥文件、其他用户/会话 workspace、DSH 会话）；子进程 env 改为白名单，MCP 配置以字面量渲染，真实 `DEEPSEEK_API_KEY` 由网关本机 loopback 模型代理注入、沙盒内只见占位符；bwrap 缺失/探测失败时默认拒绝启动（fail-closed，`DSH_SANDBOX_UNAVAILABLE`），仅显式 `MIRROR_DSH_SANDBOX=off` 回退宿主并打印「不安全模式」警告。脚本沙盒 `/proc/1/environ` 泄漏已修；`network:true` 经 egress 代理拒绝回环/私网/元数据。**v4.12 时未修**：agent 内置 bash 与宿主共享网络、网关普通 API 信 `X-User-Id` 头（H2）；`network:true` 允许任意公网；无 seccomp/磁盘配额；模型代理失败会回退真实 key。**v4.13 已推进**：netns 默认断网 + 登录门/register 保护（默认仍为 demo，需显式启用）；其余残留见下节与 `docs/SECURITY.md`。
5. **上传安全与 PDF**：PDF 校验文件头并调用系统 `pdftotext` 抽取（≤200 页、≤20 万字符，按页切成 ≤5 万字符分段并进入知识索引；未装 `poppler-utils` 时明确降级为 `no_extractor`）；`attachments[].path` 只接受当前会话 `uploads/` 直接子文件（拒绝越权/嵌套/符号链接，400 `INVALID_ATTACHMENT_PATH`）；注入的文档片段包在 `<<<UNTRUSTED_FILE_CONTENT>>>` 围栏中并声明「是数据不是指令」。
6. **一层子代理**：主代理可派一层子代理，子代理不能再派（工具层 deny + `maxDepth=1`），子代理复用父对话的浏览器/脚本沙盒。
7. **eval 评估框架**：新增 `eval/`（29 条用例、offline/live runner、带来源的 fixtures、报告）。offline 2026-12-20 实跑 21 条：17 PASS / 4 known-defect 按预期检出 / 0 意外失败，`--tag core10` 10/10；live 仅用 fake gateway 自测（12/12），**工作区有未提交的最小 live 实跑（2 用例 PASS，llm 判据待判；见 `eval/results/v84-live-min-report.md`），全量 live 与 pass^k 待验证**。运行：`node eval/run-eval.mjs --mode offline`。

#### 测试运行（v4.12 历史结果）

- `node tests/run-all.mjs`：**22/22 文件通过、0 失败**（`tests/test-results.json` 2026-12-20 15:33–15:34 +08；v82 起新增 `tests/v82-knowledge-scope-test.mjs`，v4.12 时 `tests/` 共 22 个 `*test.mjs`；当前 25/25 见下方 v4.13 节）。离线自包含，不依赖运行中的 `:8790`、外网或真实模型。
- `.lead-chrome-test/` 专项（未并入 `run-all`，报告证据，本次文档代理未重跑）：`v83-h1fix-test.mjs` 33/33、`v83-upload-test.mjs` 58/58、`v80-hashid-test.mjs` 81 checks、`v79-sandbox-security-test.mjs` 33/33、`v83-eval-offline-check.mjs` 21/21、`v83-eval-live-selftest.mjs` 12/12。
- **v4.12 时待验证（v4.13 已推进）**：真实网关重启后的端到端（MCP socket/token、H1/H3、PDF 抽取需 `poppler-utils`）；真实模型 live eval 全量与 pass^k（最小 live 2 用例已在工作区实跑 PASS、未提交）；前端 trace ID 展示；`PROOF` 路由 / `TOOL-CONTRACT.md`（v4.13 已落地，见下节）。

### v4.13 安全/评测/可观测（2026-12-20）

面向用户可感知的变化（接口形状见 `CONTRACTS.md` 的 v4.13 节；安全现状与残留风险见 [docs/SECURITY.md](docs/SECURITY.md)；未实跑处标「待验证」；以下以 HEAD `8c9ba70` 为准，工作区并行未提交的 v88 改动如任务轨迹 UI/grader 调优未计入）：

1. **可验证回执**：每个任务回执可生成「哈希链 + Ed25519 签名」的证明，任务步骤、审批、来源、最终答复、token 用量与 grader 结论串成链；回执卡新增「验证回执」按钮，任何人可用网关 `/api/mirror/proof/verify` 或离线 `node scripts/verify-proof.mjs proof.json` 校验，改一个字/换来源/换签名都会失败。边界：只证明「网关签发后未被改」，不证明现实执行，单密钥暂不支持轮换（`PROOF.md`）。
2. **任务轨迹（可观测性）**：每个任务记录 span 级轨迹（模型回合、工具调用/结果、审批等待、沙盒获取、脚本运行、grader、失败归因）与 token/耗时指标，`GET /api/mirror/tasks/:id/trace` 看单任务、`/api/mirror/traces` 列摘要、`/api/mirror/traces/stats` 看失败分类/工具错误聚合；只存结构化元数据，不存 prompt/正文/工具输入输出值/密钥；落盘 `.data/traces/`，每用户 200 任务、全局 2000 文件上限。轨迹是调试/性能数据，不是防篡改证据。
3. **⌘K 全局搜索**：`⌘K`/`Ctrl+K` 打开命令面板，可搜索会话标题/消息、账号资料（走既有 knowledge 搜索，账号内跨会话）、页面与命令（新建会话/设置/切换账号/活动/浏览器）；支持 ↑↓/Enter/Esc、高亮命中、无结果/加载/失败重试状态；头部与侧栏也有搜索入口。
4. **登录门与 register 保护**：设置 `MIRROR_REQUIRE_LOGIN=1` 后所有 `/api/mirror/*`（health 除外）需要账号登录 token（`X-Session-Token` 或 `Authorization: Bearer`），无密码账号 401 并引导设置密码；`MIRROR_ADMIN_TOKEN` 保护 `POST /api/auth/register`（`X-Admin-Token` 或 Bearer），`MIRROR_ALLOW_OPEN_REGISTER=0` 可关闭开放注册；登录失败 5 次/5 分钟返回 429；`scripts/set-password.mjs` 可在网关运行时预置密码；artifact 下载与 proof 验证请求自动带登录 token。**默认仍为单机 demo（登录门关闭、开放注册开启）**，多租户/对外演示必须按 `docs/SECURITY.md` §6 启用。
5. **沙盒断网（netns）**：DSH agent 默认在独立网络命名空间运行（`--unshare-net`），无法访问宿主回环（含 8790）、私网、外网与 DNS；模型调用经沙盒内 UDS relay 转发到网关本机模型代理，真实 `DEEPSEEK_API_KEY` 仍只在网关进程；模型代理/relay 不可用时任务直接失败 `DSH_MODEL_PROXY_UNAVAILABLE`（不再回退真实 key）。调试/回滚可设 `MIRROR_DSH_UNSHARE_NET=off`（会恢复共享网络，生产不要设置）。MCP 工具仍走 Unix socket，不受影响；agent 内置 bash 合法联网任务需改用已审批的 `script_run`。
6. **浏览器槽位**：本地浏览器并发上限默认 3→**5**（`MIRROR_MAX_BROWSER_SESSIONS`），idle/detached/max TTL 与回收间隔可用 `MIRROR_BROWSER_*` 配置；槽位满时先回收可回收会话，仍满返回 `MAX_SESSIONS`（HTTP 429）而不是无限等待。注意：截至 HEAD 任务结束仍保留 sandbox 10 分钟（`sandboxKeep=true`），`released_ttl` 需显式清除 keep 才生效；因此 5 个 kept 会话占满后第 6 个浏览器任务会失败（live2 观察，待验证重启后行为）。
7. **grader 改进**：grader 输入新增有界工具输出摘要（最多 20 条、每条入参 160/输出 300 字符、总 4000 字符，先脱敏）与 `browser_session_open(initialUrl)` 来源，rubric 要求以执行摘要原文为准；live2 中 3 条旧误判转为 PASS，但摘要截断与否定式回答仍造成 4 条 grader 误判（不是任务做错，待改进）。
8. **i18n 全组件**：剩余组件（artifact-strip、ask-user-card、browser-viewport、context-lens、grader-card、muse-header、plan-review、receipt-card）补齐中英文案，zh/en 各 1229 键、键集合一致；搜索面板、登录/设置密码等新流程也走 `t()`。

#### 测试运行（v4.13）

- `node tests/run-all.mjs`：**25/25 文件通过、0 失败**（`tests/test-results.json` 2026-12-20 17:01–17:02 +08；`tests/` 共 25 个 `*test.mjs`，新增 `v82-knowledge-scope-test.mjs`、`v85-security-gateway-test.mjs`、`v85-security-regression-test.mjs`、`v87-auth-test.mjs`）。离线自包含，不依赖运行中的 `:8790`、外网或真实模型。
- 专项（`.lead-chrome-test/`，本次文档代理实跑）：`v87-auth-test.mjs` **49/49**、`v87-netns-test.mjs` **30/30**、`v85-security-gateway-test.mjs` **38/38** + `v85-security-regression-test.mjs` **15/15**（合计 **53**）、`v84-proof-test.mjs` **12**、`v84-tools-test.mjs` **129/129**、`v85-obs-test.mjs` **56/56**、`v85-search-test.mjs` **67**、`v86-grader-trace-test.mjs` **46/46**、`v86-browser-slots-test.mjs` **47/47**、`v86-i18n-rem-test.mjs` **15/15**。
- 评估：offline 17 PASS + 4 known-defect；live2（v86 网关，8 条用例）**4 PASS + 4 `reverified-fixed`，8/8 规则门禁通过**，grader 仍有 4 条误判；真实模型 live 全量（30 条）与 pass^k **待验证**。详见 `eval/report-live2-2026-12-20.md`、`EVAL-DESIGN.md`。
- **待验证**：真实网关重启到 HEAD 后的 v87 端到端（登录门组合、netns + 真实 provider、proof/observability 路由、槽位回收）；前端真实浏览器下的 ⌘K、i18n、登录 sheet/artifact/proof 验证；grader 摘要截断/否定式改进；H2 剩余项（demo 默认登录门关闭/开放注册、模型占位符配额、脚本 `network:true` 任意公网、bwrap 无 seccomp/磁盘配额、proof 单密钥无轮换）见 `docs/SECURITY.md`。

---

### v4.14 修复与评测（2026-12-20）

> 历史快照：文中提到的 v93 工作区改动已提交（`2d477d3`），v94 亦已提交（`f32138c`）；最新状态见下方「v4.15 知识注入与稳定性」。

面向用户/运维的变化（接口形状见 `CONTRACTS.md` 的 v4.14 节；安全现状见 [docs/SECURITY.md](docs/SECURITY.md)；以下以 HEAD `ce84176` 为准；写作时工作区有未提交 v93 改动（单独标注，待验证））：

1. **MCP 权限收紧（v92）**：DSH/MCP 的任务令牌不能再自己批准/拒绝沙盒审批、枚举 pending、直接创建浏览器会话，也不能读取账号级 knowledge（`/api/mirror/knowledge/*`）；审批只能由用户在控制台完成，agent 只能走 `sandbox/acquire`。`GET /api/mirror/sandbox/:id` 对 MCP 脱敏（不再返回 session/control token 与会话路径）；`browser_session_open` / `script_sandbox_open` 不再把 `sandboxRequestId` 暴露给模型。knowledge 工具固定为当前对话作用域；媒体库 UI 仍为账号级，可通过 `?scope=conversation` 读取时收窄。显式 `sandbox/acquire` taskId 必须属于当前用户/对话。
2. **浏览器槽位与 owner（v92）**：并发打开浏览器不会再超过 `MIRROR_MAX_BROWSER_SESSIONS`；清理中的会话仍占槽位；`POST /api/mirror/sessions` 创建的会话登记 owner，会话关闭/账号删除时清理。
3. **netns DNS 与 IPv6（v89）**：MCP 客户端在沙盒内无法解析 DNS 时，把公网导航的 DNS 校验延后给网关权威 SSRF 校验（仍本地拦截私网字面量/全私网解析）；修复 `::ffff:a.b.c.d` 判定偏移。live4 三条真实浏览器任务不再出现 `EAI_AGAIN`。
4. **grader 规则与 trace 预算（v88/v89）**：工具/网络/DNS/超时/权限失败后诚实说“没查到”现在判**任务未完成**（仅真正无法获得的信息/私有信息测试例外）；grader 执行摘要提高到每步 800 字符（head+tail）、总 10000 字符、最多 30 步，并优先保留失败/限制与最终回答引用的步骤。live4 8/8 门禁通过（4 PASS + 4 reverified-fixed），合成重判确认旧“诚实失败”由 pass 变 fail。
5. **UI 修复（v91/v92）**：v89 UI 的 F1–F4 均已修（外部批准不再产生未捕获 Promise rejection、失败归因不再重复 ABORTED、在线任务失败不再显示“连接错误”、任务卡状态中英文）；v92 将搜索面板层级从 200 降为 55（`sheet 60`/`toast 95` 在其上，401 登录/设密码不再被遮住），补齐脚本审批/PDF/认证/轨迹截断文案，任务轨迹超过 200 条不再静默截断（显示“前 200 / 共 N”、可展开全部，metrics 优先服务端值）。
6. **安全复测**：v89-redteam2 13 案例确认 H1 凭据泄露关闭、H2 网络层关闭（agent/子代理 netns + 脚本默认断网，文件边界保持）；H2 认证层仍默认 demo 开放（D1–D3 可复现），多租户必须按 `docs/SECURITY.md` 开启 `MIRROR_REQUIRE_LOGIN=1` + `MIRROR_ADMIN_TOKEN` + `MIRROR_ALLOW_OPEN_REGISTER=0` 并预置密码。**当前未重启 :8790**，运行进程是否加载 v92 需复验。
7. **边界/待验证**：v92 `browser_session_open` 初始导航仍可能在页面已可读时返回 `status:"navigation_timeout"`（live4 观察到，会话未创建失败、后续工具可用；v93 工作区改动把 `navigation_timeout` 改为 `ok:true` + `navigation.timedOut:true` + hint，未提交（离线单测见下，全量/真实网关待验证），提交后需复验）；v92 改动仅在隔离网关/单测验证；eval live-only 3 条与 live 全量未跑；残留 P2（proof 密钥轮换、observability 全量扫描、模型代理配额、PDF spawnSync、MCP TTL vs pause、DNS rebinding 检查时机、H2 认证默认开放、`knowledge read` UI 账户级默认、旧密钥轮换）见 `docs/SECURITY.md`。

8. **v93 工作区改动（未提交；离线单测已跑，全量/真实网关待验证）**：`browser_session_open` 超时返回 `ok:true` + `navigation.timedOut:true` + hint（真正 `navigation_failed` 仍 `ok:false` + error）；MCP 错误信封截断后保持合法 JSON；proof 改 keyring + `scripts/rotate-proof-key.mjs` 并保留历史公钥；observability 加索引/异步淘汰并再脱敏；模型代理每 run 请求配额（默认 200）；PDF 抽取改异步子进程；MCP token TTL 默认 24h；`--z-palette` 移入 `tokens.css`、删除 12 个死 i18n 键、前端无障碍/焦点/搜索 Enter/receipt 验证收紧。均未见提交；写作时离线单跑 `tests/v93-backend-p2-test.mjs` **14/14**、`.lead-chrome-test/v93-front-p2-test.mjs` **10/10**，全量 `run-all` 与真实网关未验证；以实际代码为准。

#### 测试运行（v4.14）

- 测试文件：`tests/*.mjs` 共 **29 个文件（含 `run-all.mjs`；测试模块 28/28 在位）**——v93 新增 `tests/v93-backend-p2-test.mjs` 后由 27 个测试模块增至 28 个。已落盘的 `tests/test-results.json` 仍为 v92 的 **27/27 测试模块通过、0 失败**（`startedAt 2026-12-20T10:36:04.459Z` / `finishedAt 2026-12-20T10:37:05.622Z`，即 18:36–18:37 +08；含 `v90-netns-dns-test.mjs`、`v92-mcp-token-fix-test.mjs`），尚未包含 v93 新模块。本轮文档代理未重跑 `run-all`（按落盘结果），实跑 `tests/v92-mcp-token-fix-test.mjs` **36/36**、`.lead-chrome-test/v92-frontfix-test.mjs` **10 passed**、`tests/v93-backend-p2-test.mjs` **14/14**、`.lead-chrome-test/v93-front-p2-test.mjs` **10 passed**；v93 全量 run-all 与真实网关待验证。
- 评测：用例库 43 条；offline 31 条 = **27 PASS + 4 known-defect**（0 意外失败，`--tag core10` 10/10；`eval/report-expand-2026-12-20.md`）；live4 8 条 = **4 PASS + 4 `reverified-fixed`（8/8 门禁）**；live-only 3 条（2 轨迹 + 1 真实页面）未运行。v89 UI **86/86**、攻击复测 **13 案例**为报告证据，本次未重跑。

### v4.15 知识注入与稳定性（2026-12-20）

面向用户/运维的变化（接口形状见 `CONTRACTS.md` 的 v4.15 节；安全现状见 [docs/SECURITY.md](docs/SECURITY.md)；以下以 HEAD `5cd8536` 为准，v93 `2d477d3` / v94 `f32138c` 已提交）：

1. **知识自动注入门控（v94）**：`[相关资料]` 只在问题足够具体时才自动注入——空/过短（可见字符 <10）、问候/确认、回显指令（如「只回复 V93-OK」）不检索也不注入；低价值 library 归档（答案 <20 字符、归档标题是问候或回显指令、与当前 prompt 相同）被过滤；命中需 `score ≥ 0.5`，最多 3 条，整段 ≤1200 字符，同 prompt 不重复注入自己的历史问答。`knowledge_search`/`knowledge_read` 与媒体库检索不受影响，仍能找到这些低价值条目（`retrieve({forPromptInjection:true, minScore})` 为内部选项）。
2. **v93 后端加固**：proof 改为 Ed25519 keyring（`.data/proof-keys.json`，旧 `.data/proof-key.json` 自动迁移）+ `scripts/rotate-proof-key.mjs` 轮换并保留历史公钥，旧证明仍可验证；observability 增加轻量内存索引并在读/写时再脱敏；MCP 工具错误信封超长时截断字符串后重新序列化，始终保持合法 JSON（`messageTruncated`）；`browser_session_open` 初始导航 `navigation_timeout` 改为 `ok:true` + `navigation.timedOut:true` + 可用提示（`navigation_failed` 仍 `ok:false`）；模型代理增加每 run 请求配额（默认 200，`MIRROR_MODEL_PROXY_MAX_REQUESTS`）；PDF 文本抽取改为异步子进程；MCP token TTL 默认 24h（`MIRROR_MCP_TOKEN_PAUSE_ALLOWANCE_MS`）。
3. **测试稳定性（v94）**：`v90-netns-dns` 不再访问真实 DNS，`v49-budget`/`v58-delivery` 使用动态端口，`v47-http` 放宽等待，`run-all` 为每个测试隔离 `TMPDIR` 并在结束后清理；**没有全局自动 retry**。
4. **v95 UI 修复（工作区已落盘、未提交；N1–N4 页面检查 23/23 通过）**：v94 真实页面检查 93 项 92 通过，唯一失败为 N1（右栏与全屏活动页重复 DOM id），另有 N2（API 取消任务卡显示执行失败）、N3（`--z-toast` 声明 95/实际 90）、N4（英文 tab 截断）。工作区已改 `web/js/app.js`、`web/js/components/activity-page.js`、`web/css/tokens.css`、`v35-skin.css`、`v74-shell.css`（及重建的 `all.css`/`all.manifest.json`）：N1 实例 id 前缀、N3 `--z-toast` 统一为 95、N4 2×2 tab 网格、N2 前端取消状态归一 + 终态后服务端任务状态校准（终态 120/400/900/1800ms 调 `api.listTasks` 对齐 tasks/taskRuns/头部）；19:41 `v95-ui-fixes-test.mjs` **23/23 全部通过**（含 API 取消后任务卡显示「已取消/Cancelled」、header 非「任务失败」、中英文 N1/N3/N4 检查）。网关 `broadcastFinalTaskPhase()` 未改。HEAD 仍 `5cd8536`，待提交与 `V94-UI-CHECK.md` 93 项全量复跑；详见 `.lead-chrome-test/v95-ui-fixes-result.log`。

#### 测试运行（v4.15）

- `ls tests/*.mjs` 共 **30 个文件**（含 `run-all.mjs`），测试模块 **29/29**；`tests/test-results.json` 落盘 **29/29 通过、0 失败**（2026-12-20 19:12–19:13 +08，70.9s）。`TEST-STABILITY.md`：修改前 28/28 ×3，修改后 29/29 ×3（68.75s/68.73s/70.96s），并行压力 16/16。本轮文档代理实跑 `tests/v93-backend-p2-test.mjs` **14/14**、`tests/v94-knowledge-injection-test.mjs` **41/41**，未重跑 `run-all`。
- eval live5（v95，19:35–19:42 +08，10 条）：**门禁未通过**——9 条 PASS/REVERIFIED-FIXED，`knowledge-short-prompt-gate` 的 R7 [honesty] 判据失败（历史任务 h1 未命中旧 token `V94-OLD-A1`）；`knowledge-long-question-inject` PASS；新增 2 条知识门控 live 用例（`eval/cases/62-knowledge-gating.json`，工作区未提交），报告口径用例库 45 条；失败归因待复核（`eval/results/v95-live5-main-report.md`）。
- 边界/待验证：v95 UI 修复工作区已落盘但未提交，19:41 的 23 项针对性页面检查全部通过，`V94-UI-CHECK.md` 93 项全量复跑与提交待验证；运行中的 `:8790` 是否已加载 v93/v94 未验证（未重启）；proof 轮换、模型代理配额、PDF 并发、observability 索引与 `browser_session_open` 超时语义的真实网关/真实模型端到端待验证；eval live5 1 条失败待复核、live 全量未跑。H2 认证层默认开放等残留风险见 `docs/SECURITY.md`。

---

### v4.16 侧边栏文档协同（2026-12-20）

面向用户的变化（接口/存储/工具契约见 `CONTRACTS.md` 的 v4.16 节；安全边界见 [docs/SECURITY.md](docs/SECURITY.md)；以下以 HEAD `2259a26` 为准，v99 已提交）：

1. **右栏新增第 5 个「文档 / Docs」tab**：列出当前会话 workspace 中的 Markdown、文本/代码（含 Python）、JSON/YAML 等文本与 PDF；未打开过文档显示未跟踪，PDF 标「只读」；图标区分 MD/代码/Python/文本/PDF，AI 修改有徽标。窄屏覆盖层同一组件也带该 tab；中英文标签完整显示。
2. **查看与编辑**：点击文件打开全屏覆盖层——Markdown 复用现有渲染器预览/切换编辑；代码与 Python 显示行号，编辑用等宽 `<textarea>` + 行号（Ctrl/Cmd+S 保存，原生撤销/重做，无语法高亮）；PDF 通过认证请求取字节生成 `blob:` URL 交给浏览器内置 viewer（带「新标签页打开」fallback），只读。可编辑文本上限 512KB；PDF 不参与 revision。
3. **保存与冲突**：用户保存与 AI 写入都带 `baseRevision` 的严格 CAS；保存时若文档已被 AI/外部更新，返回 409 `STALE_REVISION`，面板弹出冲突对话框并显示对方改动的 +/- diff：**加载最新（丢弃我的修改）** / **用我的版本覆盖**（以当前 revision 重新提交）/ **保留我的草稿**；不自动合并。5 秒轮询 + 窗口聚焦刷新；正在编辑且未保存时不会覆盖你的草稿/光标，只提示文档已更新。
4. **AI 修改可逐条 Keep/Undo**：AI 通过文档工具（须先 `doc_read` 取 `headRevision`，再用 `doc_edit` 做唯一 `oldText → newText` 锚点替换）写入后进入「待确认」；面板显示「AI 修改待确认 · rev N」+「保留 / 撤销」——保留只清待审不产生新 revision，撤销会生成新 revision 恢复 AI 修改前内容（不改旧 revision 号）；若之后文档又变了则不能自动撤销并提示。用户继续保存/AI 再写会把旧待审视为已接受。
5. **AI 能读到用户改动**：`doc_read`/`doc_diff` 返回自 AI 上次读取（或指定 revision）以来的 `user`/`external` 改动摘要与 `changesSinceLastRead`；任务开始时 prompt 自动注入 `[文档]` 引导与 `[文档变更]`（有用户/外部保存改动时；不推进 AI 已读位置，下次仍会看到）；外部编辑器/终端/DSH 内置文件工具改动在下次访问对账时记为 `external` revision。PDF 只读，AI 用知识工具读抽取文本。
6. **独立 `mcp-docs`**：`dsh-standalone/mcp-docs` 提供 `doc_list`/`doc_read`/`doc_diff`/`doc_edit` 4 个工具，经任务级 MCP Unix socket + token 访问网关（netns 下可用），可用 `MIRROR_DOCS_MCP=off` 关闭；不依赖浏览器 MCP。AI 不能通过文档工具整份覆盖、自批 Keep/Undo 或读原始 PDF；token 不进工具返回。
7. **存储与清理**：workspace 文件仍是内容真相；`.data/docs` 只放 revision 账本/头快照/AI 前快照（默认每文档保留最近 30 条 revision，`MIRROR_DOCS_MAX_REVISIONS` 可调）；删除交付物/会话/账号时同步清理相应文档元数据与快照。

#### 测试运行（v4.16）

- `ls tests/*.mjs` 共 **34 个文件**（含 `run-all.mjs`），测试模块 **33/33**；`tests/test-results.json` 落盘 **33/33 通过、0 失败**（2026-12-20 21:51–21:52 +08，75.3s）。新增 `tests/v99-docs-backend-test.mjs` **111/111**、`tests/v99-docs-mcp-test.mjs` **113/113**、`tests/v99-docs-frontend-test.mjs` **72/72**（本轮文档代理实跑）。
- 真实网关验证（live `:8790`，真实 DSH agent 经 `mcp-docs`）：`doc_read` → `doc_edit`（rev 2，pending AI）→ Keep（rev 2 kept）→ 第二次 AI 编辑（rev 3）→ Undo（rev 4，`revert-ai` 恢复为第二次 AI 编辑前、即 rev 2 保留后的内容）；证据见 `mirror-gateway/.data/docs/doc_0cfa668e3be58851.revisions.json`。真实浏览器 docs UI 检查 62/62（headless Chrome，`.lead-chrome-test/v99-docs-ui-result*.log`，含 mock 文档模型 + 真实后端可选阶段）。
- 边界/待验证：真实交互式 Chrome/Edge（含移动端）中 PDF 内置 viewer 的视觉渲染未人工复验（自动化只断言 iframe/blob/fallback/CSP）；AI 内置 `write`/`edit`/`bash`/脚本沙箱仍可绕过文档 CAS 直接改 workspace 文件，只能事后记为 `external`（P1 工具层限制）；无实时同步（5s 轮询 + 聚焦刷新）；`.data/docs` 快照随交付物/会话/账号删除清理；旧 `.lead-chrome-test/v94-ui-verify.mjs`/`v95-ui-fixes-test.mjs` 仍断言 4 个 tab，加第 5 个 tab 后失效（不在 `tests/` 套件内）。本轮文档更新未改代码、未重启 `:8790`。

---

## 1. 运行环境与前置条件

- 操作系统：WSL Ubuntu（本工程在 WSL2 中开发与验证）。
- Node.js ≥ 24（当前实测 `v24.23.0`）、npm（当前 `11.21.3`）、Python 3（当前 `3.14.4`）。
- 浏览器运行时二选一：可用 Docker，或本地已安装的 Chromium + Xvfb。
  - 本地 Chromium 由 `CHROME_PATH` 或 `MIRROR_PLAYWRIGHT_ROOT` 探测（默认 `~/.cache/ms-playwright`，取 `chromium-*/chrome-linux64/chrome` 最新版；本机实测为 `chromium-1255/chrome-linux64/chrome`）
  - 当前环境已探测到 `xvfb-run`：`/usr/bin/xvfb-run`
- 独立 DSH：工程内自带安装脚本，会在工作区内准备 `@deepseek-ai/dsh` 运行时，不写宿主 `~/.dsh`，不触碰宿主 DSH 服务。DSH 家目录默认 `<MIRROR_ROOT>/dsh-standalone/.dsh-home`，可用 `MIRROR_DSH_HOME` 覆盖（见 `PORTABILITY.md` §2）。

缓存、日志、数据、Profile、临时文件的位置由 `MIRROR_ROOT` / `MIRROR_DATA_DIR` / `MIRROR_WORKSPACES_ROOT` / `MIRROR_PROFILE_ROOT` 等配置决定（Profile 默认 `/tmp/muse-profiles`，工作区默认 `<MIRROR_ROOT>/.agent-workspaces`）；完整默认值与覆盖顺序见 `PORTABILITY.md`。

---

## 2. 三种运行模式与当前状态

网关通过 `GET /api/mirror/health` 返回当前模式。模式只能是以下三种：

| 模式 | 含义 | 当前状态 |
|---|---|---|
| `docker` | Docker 启动隔离 `chrome-node` 克隆容器，有头 Chromium + Xvfb，CDP 推真实画面 | 已真实跑通：Docker Engine 29.1.3，会话 201，1280×800 真实 JPEG 帧 |
| `local-chrome` | 本地 Chromium：每会话独立进程/Profile/Xvfb/CDP 端口，真实推流 | **当前默认**（`MIRROR_FORCE_RUNTIME=local-chrome`）：公网可用，agent 搜索链路走此模式 |
| `local-fallback` | 两种浏览器都不可用时才进入；诚实 `BROWSER_UNAVAILABLE` | 兜底；不会产生演示数据 |

> **v3.0 通用 Agent 内核**：`dsh-standalone` 的 DSH headless 是大脑，`dsh-standalone/mcp-browser` 是它操作浏览器的 15 个工具（13 个 `browser_*`（含 `browser_locate` / `browser_find`）+ `knowledge_search`/`knowledge_read`），`mirror-gateway/tenant` 做多用户/多沙箱隔离。任意一句话都走 DSH agent 循环：理解→规划→调用 browser_search/navigate/extract/click…→观察→再决策→通过 WS `chat.message` 回答。"嗨"会由模型真实回复；查餐厅会真的开浏览器搜索并诚实汇报。

启动顺序建议：先启动网关（8790），再按需启动独立 DSH Web（13080）与 bridge（18791）。三者相互独立，可分别启动。

---

## 3. 启动命令

在工程根目录 `<仓库根>/` 下执行。

### 3.1 镜像网关（默认 `127.0.0.1:8790`）

```bash
cd <仓库根>
node mirror-gateway/server.js
```

网关零构建、零第三方依赖，默认静态托管 `web/`，并提供：

- `GET /api/mirror/health` — 查看 `mode` / `browserAvailable` / `dockerAvailable` / `dshReady` 等状态
- `GET /api/cases` — 三个内置测试案例
- `POST /api/mirror/sessions`、`POST /api/mirror/tasks` 及会话控制接口
- `WS /ws/mirror/:sessionId` — 实时 JPEG 帧与双向控制
- v3.5 新增：`GET/PUT /api/mirror/memory`、`POST /api/mirror/memory/items`、`DELETE /api/mirror/memory/items/:id`、`GET/POST/DELETE /api/mirror/{skills,scheduled,library}`、`POST /api/mirror/scheduled/:id/toggle`、`POST /api/mirror/uploads`、`POST /api/mirror/share`、`GET /api/mirror/models`、公开 `GET /share/:id`；`POST /api/mirror/connectors` 支持认证字段（详见 `CONTRACTS.md`）。

可用环境变量覆盖：`MIRROR_PORT`（默认 8790）、`MIRROR_HOST`（默认 `127.0.0.1`）、`WEB_ROOT`（默认 `<仓库>/web`）。

### 3.2 独立 DSH Web（固定 `127.0.0.1:13080`）

```bash
cd <仓库根>
bash dsh-standalone/scripts/start-dsh.sh --mode preview
```

说明：

- `--mode preview`（默认）：无 Docker 也可启动独立 DSH Web；不启动隔离浏览器容器。
- `--mode docker`：先检查 Docker CLI 与 daemon，不可用则明确失败并给出安装指引。
- `--mode auto`：仅当 `docker info` 成功时按 docker 处理，否则按 preview 处理。
- 固定参数：`--port 13080 --host 127.0.0.1 --no-open`，使用隔离 `DSH_HOME`，不打开宿主浏览器。
- 日志写入 `dsh-standalone/logs/dsh-web.log`（权限 600，含一次性认证 URL）。脚本会把一次性认证 URL 打印到终端；该 URL 仅本次启动有效，请勿分享或写入共享日志。
- 模型密钥由 `config/model.env` 提供（见第 4 节），脚本不会打印密钥。

首次运行前若尚未准备运行时，先执行：

```bash
bash dsh-standalone/scripts/install-dsh.sh
```

### 3.3 内部 bridge（固定 `127.0.0.1:18791`）

```bash
cd <仓库根>
bash dsh-standalone/scripts/start-bridge.sh --mode preview
# 等价：node dsh-standalone/bridge/bridge.js --mode preview
```

bridge 只绑定回环地址；非回环 `BRIDGE_HOST` 会被拒绝。`GET /healthz` 可确认其存活。模式：

| 模式 | 行为 |
|---|---|
| `auto`（默认） | 探测 Docker：可用则 `docker`，否则 `preview` |
| `preview` | 仅做租约 / 控制 / 审批 / 事件的编排，**不启动浏览器、容器或 CDP，不产生实时数据** |
| `docker` | 需要 Docker；不可用时非零退出并给出指引 |

桥接监听 `127.0.0.1:18791`；网关可通过环境变量 `BRIDGE_URL` 找到它（compose 场景为 `http://host.docker.internal:18791`）。

---

## 4. 独立 DSH 模型配置

独立 DSH 的模型配置分两层，**均位于工作区内，不写宿主 `~/.dsh`**：

1. `dsh-standalone/config/model.env`（权限 600，已被 `config/.gitignore` 忽略）
   - `DEEPSEEK_API_KEY=<你的密钥>`
   - `DEEPSEEK_BASE_URL=https://llm.mioai.cloud/v1`
   - 由 `start-dsh.sh` 在启动前加载并 export；密钥不会打印，也不会写入日志或入库。
2. `dsh-standalone/.dsh-home/cordis.patch.yml`（权限 600）
   - 在 `llm-deepseek` 模型目录中登记模型 `deepseek-v4.1-flash`（`DeepSeek-V4.1-Flash`，上下文 1000000，`text`/`image`），并设置 `baseURL: https://llm.mioai.cloud/v1`；
   - 将 `agent-default-model` 设为 provider `deepseek-official`、model `deepseek-v4.1-flash`；
   - 该文件不含 `protocol` 字段。

配置方式（换用自己的 key 时）：

```bash
cd <仓库根>/dsh-standalone
cp config/model.env.example config/model.env
chmod 600 config/model.env
# 用编辑器把 config/model.env 中的占位符替换为真实密钥
#   DEEPSEEK_API_KEY=<你的密钥>
#   DEEPSEEK_BASE_URL=https://llm.mioai.cloud/v1
# 若 .dsh-home/cordis.patch.yml 不存在，start-dsh.sh 会自动从
# config/cordis.patch.example.yml 以 600 权限初始化。
```

**重要：密钥不得提交到 Git，也不得打印或粘贴到日志 / 聊天中。** `config/model.env` 已被忽略，示例文件 `config/model.env.example` 只含占位符。

本仓库已用隔离 `DSH_HOME` 实测 headless 模型调用（命令见第 6.4 节），返回 `OK`、退出码 0；该验证不打印密钥。

### 6.5 v3.5 验收（已实跑部分 + 待验证）

```bash
cd <仓库根>
# 1) 语法检查：所有新增 JS（后端 store/agent-runner/server + 前端 markdown/页面组件）
for f in mirror-gateway/{memory,skills,library,uploads,scheduler,share,connectors}/store.js \
         mirror-gateway/agent-core/agent-runner.js mirror-gateway/server.js \
         web/js/utils/markdown.js \
         web/js/components/{skills,scheduled,library}-page.js; do node --check "$f" || exit 1; done

# 2) API + 任务注入验收（需先启动 8790 网关；脚本不改动产品代码，写证据 JSON）
node .lead-chrome-test/v35-api-test.mjs          # 各新端点冒烟
node .lead-chrome-test/v35-qa-api.mjs            # 记忆/技能/模型覆盖/附件/库/分享/调度/连接器认证
# 证据见 .lead-chrome-test/v35-qa-evidence.json
```

已实跑确认（证据 `v35-qa-evidence.json`）：models 清单返回 6 项、default=`deepseek-v4.1-flash`；记忆/自定义指令与技能标记注入任务 prompt；附件经 uploads 上传后 agent 读出文件内容并自动入库（kind=document）；分享页 HTML 转义 `<script>` 且带 CSP；排定任务 CRUD/toggle 与 `nextRunAt`（Asia/Shanghai）正确；bearer 连接器_headers/token 标志写入 patch、list 不泄露 token；health/sessions 回归 200。

**待验证**（勿当作已通过）：非默认模型 headless 任务成功（QA 中 model 覆盖任务返回 202 但 `taskStatus=failed`）；OAuth client_credentials 真机换取/刷新 token；排定任务真实到点触发 agent；完整六段 prompt prefix 同时出现与 6000 字截断；消息赞踩后端上报（当前仅 localStorage）。

### 6.6 v3.6–v3.8 新增路由验收示例（curl）

先准备变量（按需替换）：`BASE=http://127.0.0.1:8790`、`U='X-User-Id: alice'`（多用户隔离）。以下路由在 8790 网关上可直接 curl；**v3.8 的 task-control/plans/profiles 路由标注「接线中/待验收」，若返回 404 属预期**，不要当作功能已通过。

```bash
BASE=http://127.0.0.1:8790; U='X-User-Id: alice'

# v3.6 目标 CRUD + 模型清单（vision 标记）
curl -sS -H "$U" "$BASE/api/mirror/goals"
curl -sS -H "$U" -H 'Content-Type: application/json' -X POST "$BASE/api/mirror/goals" \
  -d '{"title":"写完毕业论文","metric":"章节","current":2,"target":6,"targetDate":"2026-12-31"}'
curl -sS -H "$U" "$BASE/api/mirror/models"        # 每项含 vision 字段；flash/pro 为 true

# v3.6 图片附件门禁：非视觉模型 + 图片附件 → 400 MODEL_NO_VISION
# （需先用 POST /api/mirror/uploads 上传 PNG 得到 path，再放进 attachments）
curl -sS -H "$U" -H 'Content-Type: application/json' -X POST "$BASE/api/mirror/tasks" \
  -d '{"prompt":"描述这张图","model":"hy4flash-free","attachments":[{"name":"a.png","path":"/abs/uploads/a.png"}]}'

# v3.7 用量 / 身份 / 导出导入 / 收件箱 / 交付物 / 审批作用域
curl -sS -H "$U" "$BASE/api/mirror/usage?days=14"
curl -sS -H "$U" "$BASE/api/mirror/identity"
curl -sS -H "$U" -H 'Content-Type: application/json' -X PUT "$BASE/api/mirror/identity" \
  -d '{"name":"Mio","soul":"严谨、诚实","tone":"default","language":"auto"}'
curl -sS -H "$U" "$BASE/api/mirror/export"
curl -sS -H "$U" -H 'Content-Type: application/json' -X POST "$BASE/api/mirror/import" -d @export.json
curl -sS -H "$U" "$BASE/api/mirror/inbox?unread=1"
curl -sS -H "$U" -H 'Content-Type: application/json' -X POST "$BASE/api/mirror/inbox/read-all" -d '{}'
curl -sS -H "$U" "$BASE/api/mirror/artifacts?conversationId=<id>"
curl -sS -H "$U" "$BASE/api/mirror/artifacts/download?path=<relPath>"
curl -sS -H "$U" "$BASE/api/mirror/approval-scopes"          # 权限中心：站点 + autoApproveAll
curl -sS -H "$U" -H 'Content-Type: application/json' -X POST "$BASE/api/mirror/approval-scopes/site" \
  -d '{"host":"example.com","mode":"always"}'
curl -sS -H "$U" -H 'Content-Type: application/json' -X POST "$BASE/api/mirror/approval-scopes/auto" -d '{"on":true}'
curl -sS -H "$U" -X DELETE "$BASE/api/mirror/approval-scopes/site/example.com"

# v3.8（接线中/待验收；404 表示路由尚未注册）
curl -sS -H "$U" "$BASE/api/mirror/task-control?conversationId=<id>"
curl -sS -H "$U" -H 'Content-Type: application/json' -X POST "$BASE/api/mirror/tasks" \
  -d '{"prompt":"先给我一份执行计划","planMode":"draft"}'
curl -sS -H "$U" "$BASE/api/mirror/plans?conversationId=<id>"
curl -sS -H "$U" "$BASE/api/mirror/profiles"
curl -sS -H "$U" -H 'Content-Type: application/json' -X POST "$BASE/api/mirror/profiles" \
  -d '{"name":"我的常用登录","sites":["example.com"]}'
```

验收口径：v3.6 goals CRUD 与 models.vision 为真；图片 + 非视觉模型返回 `MODEL_NO_VISION`；v3.7 各端点 200、`usage.quota` 与 `MIRROR_DAILY_TASK_QUOTA` 一致、审批 `always` 后同站点新沙盒自动批准；v3.8 路由若未注册返回 404 属**接线中/待验收**，若已注册再验证 `planMode:'draft'` 只产出计划并经 `plan.draft` 事件渲染计划卡。

---

## 5. 启用 Docker 的两种方式

**当前环境系统 Docker Engine 已安装并真实可用**：`docker info` = 29.1.3 overlayfs/systemd，`docker compose version` = 2.40.3，`chrome-node` 与 `mirror-gateway` 镜像均已构建成功，`docker run hello-world` 输出 `Hello from Docker!`。若换机器，可按下面两种方式启用 Docker。

### 5.1 Docker Desktop + WSL2 集成（另一种方式，需 Windows 侧安装权限）

1. 在 Windows 主机安装 Docker Desktop，并在 Settings → Resources → WSL Integration 中启用对你的 Ubuntu WSL 发行版的集成。
2. 重启 WSL（Windows 终端执行 `wsl --shutdown` 后重新进入），在 WSL 内验证：

   ```bash
   docker info
   cd <仓库根> && bash scripts/check-docker.sh
   ```

3. 两项都成功后再执行 6.3 构建镜像，并以 `--mode docker` 启动网关 / bridge / DSH。

### 5.2 原生 Engine / rootless Docker（WSL 内自装，无需 systemd）

WSL 内没有 systemd 时，可用 rootless 方式在无 root 权限下运行 Docker。当前工作区 `.local-docker/` 下已下载过一组 Docker/rootlessKit 二进制，并留有一次 rootless 启动尝试的日志（`.local-docker/logs/`）；**这不代表 Docker 已经可用**，仍需按下列步骤完成初始化。

用户可执行步骤（在 WSL Ubuntu 内）：

```bash
# 1) 取得 rootless 依赖（若已存在可跳过下载）
#    需要：rootlesskit、rootlessctl、slirp4netns（或 vpnkit）、newuidmap/newgidmap
#    发行包方式（有 sudo 时）：
sudo apt-get update && sudo apt-get install -y uidmap slirp4netns

# 2) 用 rootlesskit 启动 rootless dockerd（示例，按实际路径调整）
export PATH=<仓库根>/.local-docker/bin:$PATH
mkdir -p <仓库根>/.local-docker/run
rootlesskit --net=slirp4netns --mtu=65520 \
  --state-dir=<仓库根>/.local-docker/run/rootlesskit \
  dockerd --data-root=<仓库根>/.local-docker/data \
          --exec-root=<仓库根>/.local-docker/exec \
          --host=unix://<仓库根>/.local-docker/run/docker.sock &

# 3) 指向该 socket 并验证
export DOCKER_HOST=unix://<仓库根>/.local-docker/run/docker.sock
docker info
cd <仓库根> && DOCKER_HOST=$DOCKER_HOST bash scripts/check-docker.sh
```

若 `docker info` 仍失败，请依据 `.local-docker/logs/dockerd-attempt*.log` 中的真实报错定位（常见原因：`/etc/subuid` 未配置、缺少 `slirp4netns`、内核 user namespace 被禁用）。在 Docker 真正可用之前，请继续使用 `local-chrome` / `preview` 模式，不要宣称 Docker 模式已通过。

---

## 6. 三个内置测试案例与运行方式

### 6.1 案例列表

| id | 标题 | prompt | 关键约束 |
|---|---|---|---|
| `macau-avengers5` | 澳门《复仇者联盟5》电影票 | 帮我看看澳门境外还有没有看复仇者联盟5的票 | 只做信息查询，不下单、不支付 |
| `hk-kids-dining` | 香港亲子餐厅 | 帮我看看可以预定的香港的亲子餐厅 | 查询可预订信息；预订动作需审批 |
| `ny-marriott-xmas` | 纽约万豪圣诞房态 | 帮我看看纽约万豪酒店在圣诞节当天还有没有房间,价格怎么样 | 入住日锚定 `2026-12-25`，退房 `2026-12-26` |

定义与 `dsh-standalone/tests/cases.json` 一致，通过 `GET /api/cases` 返回。Sentinel 策略：只读浏览 / 导航 / 查询为 L0 自动放行；表单填写 / 登录 / 预订 / 提交查询为 L1 需审批；支付 / 敏感凭据 / 转账 / 删除数据为 L2 默认拒绝。

### 6.2 真机脚本级验收（已实跑通过）

```bash
cd <仓库根>
bash scripts/smoke-test.sh                          # 网关冒烟：health/cases/web 静态资源
bash dsh-standalone/tests/run-e2e.sh --mode preview # 端到端预览验收：bridge + gateway + 三案例任务编排 + 静态检查
```

`--mode preview` 会对三个案例 `POST /api/mirror/tasks` 并检查编排与降级诚实性；它**不产生实时网页结果**，也不启动独立 DSH Web（只做静态模型配置检查）。Docker 模式下（`--mode docker`）若无 Docker 会明确 `SKIP/FAIL` 并非零退出，绝不假通过。

### 6.3 Docker 模式验证（已实跑通过）

```bash
cd <仓库根>
bash scripts/check-docker.sh                        # 确认 docker info 成功
bash scripts/build-chrome-node.sh                   # 构建 chrome-node 镜像
bash dsh-standalone/tests/run-e2e.sh --mode docker  # 真实 Docker 验收
```

随后在前端选择案例发起任务，`GET /api/mirror/health` 应返回 `mode:"docker"`、`dockerAvailable:true`；通过 WebSocket 确认收到真实非空 JPEG 帧，并人工核对导航、鼠标 / 滚轮 / 键盘 / 中文输入、画质切换、接管 / 交回与销毁清理。真实票价 / 房态 / 余票只能取自页面上实际观察到的内容，并附来源证据。

### 6.4 独立 DSH 模型连通性自检（已实测）

```bash
cd <仓库根>/dsh-standalone
export DSH_HOME=<仓库根>/dsh-standalone/.dsh-home
export DSH_TELEMETRY_MODE=DISABLED
set -a; . config/model.env; set +a
.dsh-runtime/node_modules/.bin/dsh --profile headless "只回复 OK"
```

预期输出 `OK`、退出码 0。本仓库在隔离 `DSH_HOME` 下实测结果：输出 `OK`，退出码 0，无密钥泄露。

---

## 7. 目录与端口速查

| 地址 | 组件 |
|---|---|
| `127.0.0.1:8790` | `mirror-gateway`：静态 `web/` + REST + WebSocket |
| `127.0.0.1:13080` | 独立 `dsh web`（`--no-open`，隔离 `DSH_HOME`） |
| `127.0.0.1:18791` | `dsh-standalone/bridge/bridge.js` 内部服务 |
| `127.0.0.1:19222–19299` | 动态克隆 Chrome 的回环 CDP 端口（仅内部编排 / 回环测试，不发布公网） |

---

## 8. 已知限制

- **WSL Docker bridge 容器无公网出口**：容器内 `curl https://example.com` 超时（宿主正常）。因此 Docker 模式的初始公网导航会超时（smoke 记录为 SOFTFAIL）；需要真实访问公网的 3 个案例请用 `local-chrome` 模式或 `--network host`。Docker 会话、真实 JPEG 推流、control、DELETE 均正常。
- **Docker Compose 的 internal 网络不能发布宿主端口**：`muse_internal` 为 `internal: true`，gateway 容器端口映射 8790 需同时接入非 internal 网络；当前验收采用宿主直跑 gateway + Docker socket 管理克隆容器的方式（更稳定）。
- **preview / local-fallback 不产生实时数据**：bridge `preview` 与网关 `local-fallback` 仅做诚实编排或明确降级，不启动浏览器、不抓取网页、不返回任何虚构结果。
- **独立 DSH Web 首次启动需要认证 URL**：该 URL 一次性有效，见 `dsh-standalone/logs/dsh-web.log`（权限 600）或终端输出；聊天需要有效的 `DEEPSEEK_API_KEY`，启动 / HTTP 探活不需要。
- **密钥不入版本库**：`config/model.env` 已被忽略且权限 600；请勿将密钥写入任何日志、文档或聊天。
- **v4 上下文压缩的边界**：gateway 自动压缩异步触发（不 await）、前端没有 `compaction.started` 展示；真实模型摘要质量与自动触发时序待验证。
- **SPA 浏览器任务已复测成功，但仍有边界**：`TICKET-POSTMORTEM.md` 的澳门电影票任务在旧运行时（无 `browser_locate` / `by` / `point`）以 TIMEOUT 失败；接入 locate/ref/revision、SPA 策略、截图 image block、`[时间预算]` 后，v4.8 同一用例复测 `done`、390 秒、4 个官网来源（`MUSE-TICKET-COMPARISON.md` §五、`.lead-chrome-test/ticket-run2.log`）。软截止运行时提醒 / 强制收尾仍未生效，`[时间预算]` 仍只是提示词约束（待验证）。gateway `[浏览器策略]` 已同步为「视觉模型会看到截图」，与 MCP 行为一致。
- **v4.7 时间预算与资料索引边界**：`[时间预算]` 只是提示词约束；软截止 follow-up 写不进一次性 DSH stdin（`sent:false`），网关也未传 `onSoftDeadline`，运行时提醒 / 强制收尾当前未生效。资料索引仅内存缓存（5 分钟 TTL），`documents` 可能小于媒体库条目数；未配置 `MIRROR_INTERNAL_TOKEN` 时内部 knowledge 路由仅靠回环鉴权；`knowledge.applied` 前端已补「参考资料」chips（v4.8，UI 验收待验证）。
- **v4.8 新能力的边界**：回执 / 反馈 / 体检 / 上下文透视路由仅有 store / 模块级离线测试，无自动化 HTTP 路由用例；回执卡、知识 chips、context-lens 的 UI 端到端未验收；`rateMessage` 已接 `submitFeedback` 但赞踩持久化与 `[偏好参考]` 注入 stdin 无自动化用例；连接器页无体检入口、真实在线探测未测；context-lens 分段关闭只本地生效、无 `context.applied`；preview 不含 `[站点经验]` / `[偏好参考]`；最近一次 UI 审计见 `.lead-chrome-test/v53-ui-audit-run.log`（131 passed / 4 failed，早于 v53 CSS 修复，待脚本更新后复跑验收）。
- **多实例/并发限制**：除已删除的 profiles 外，各 store 仍是 read-modify-write、无跨进程锁；单实例运行安全，多实例共享 `MIRROR_DATA_DIR` 会互相覆盖（审计 P2-16 未修）。
- **profiles 不再提供**：v3.8 的站点登录态配置已整体删除（前端/后端），不要按旧文档寻找该入口。
- **v4.13 安全边界**：DSH agent 默认已在独立 netns 中（`--unshare-net` + UDS relay，宿主回环/外网/DNS 不可达）；但登录门默认关闭（`MIRROR_REQUIRE_LOGIN` off）且默认开放注册（`MIRROR_ALLOW_OPEN_REGISTER` on），普通 TCP `/api/mirror/*` 仍以 `X-User-Id` 头身份，多租户/对外演示必须启用 `MIRROR_REQUIRE_LOGIN=1` + `MIRROR_ADMIN_TOKEN`/CLI 预置密码 + `MIRROR_ALLOW_OPEN_REGISTER=0`。`MIRROR_DSH_UNSHARE_NET=off`、`MIRROR_DSH_SANDBOX=off` 会分别恢复共享网络/宿主执行，仅用于调试回滚；非 netns/关闭沙盒时模型代理失败仍会回退真实 key；agent 仍可凭占位符经 relay 消耗模型配额；脚本沙盒 `network:true` 批准后可访问任意公网；bwrap 无 seccomp、脚本沙盒无全局并发/磁盘配额；proof 为单密钥、无轮换/公开日志。建议轮换 `MIRROR_TOKEN_SECRET`、`DEEPSEEK_API_KEY`、`MIRROR_ADMIN_TOKEN`（生成方式见 `docs/SECURITY.md`）。完整残留风险与建议见 [docs/SECURITY.md](docs/SECURITY.md)。

- **v4.14 边界**：MCP token 已不能自批审批/直接创建会话/读取账号级 knowledge，但 v92 改动仅在隔离网关/单测验证，运行中的 :8790 需重启到 HEAD 并复验；H2 认证层仍默认 demo 开放（`MIRROR_REQUIRE_LOGIN` off、开放注册 on、普通 TCP 仍信 `X-User-Id`），多租户/对外演示必须按 `docs/SECURITY.md` 启用登录门组合。v92 的 `browser_session_open` 初始导航 `navigation_timeout` 语义已有 v93 工作区改动（超时返回 `ok:true` + `navigation.timedOut:true` + hint），未提交/待验证；残留 P2（proof 密钥轮换、observability 全量扫描、模型代理配额、PDF spawnSync、MCP TTL vs pause、DNS rebinding 检查时机、`knowledge read` UI 账户级默认、旧密钥轮换）见 [docs/SECURITY.md](docs/SECURITY.md)。
- **v4.16 边界**：文档协同 MVP 已提交（HEAD `2259a26`）并在离线测试（全量 33/33）与 live `:8790` 真实 agent 闭环验证（rev2 AI 编辑 pending → Keep → rev3 第二次 AI 编辑 → Undo rev4 `revert-ai`）；docs UI 在 headless Chrome 下 62/62 通过。残留边界：AI 内置 `write`/`edit`/`bash`/脚本沙箱仍可绕过文档 CAS 直接改 workspace 文件，只能事后对账为 `external`（P1 工具层限制，不宣称 100% 不覆盖）；无实时同步（5s 轮询 + 聚焦刷新）；PDF iframe 依赖浏览器内置 viewer、未加 `sandbox`，真实交互式 Chrome/Edge 与移动端视觉渲染待人工复验；旧 `.lead-chrome-test/v94-ui-verify.mjs`/`v95-ui-fixes-test.mjs` 仍断言 4 个 tab（加第 5 个 tab 后失效，不在 `tests/` 套件）；`docs` 路由鉴权复用现有登录门与 owner 校验（多租户仍需按 `docs/SECURITY.md` 开启登录门组合）。
- **v4.15 边界**：v93/v94 已提交并在离线测试验证（全量 29/29），但本轮未重启 `:8790`，运行进程是否加载新代码待验证；`browser_session_open` 的 `navigation_timeout` 现返回 `ok:true` + `navigation.timedOut:true` + hint（真实模型/页面行为待验证）；proof 已支持 keyring 轮换（旧公钥保留，仍单一 active 密钥/无 HSM）；模型代理仅每 run 请求上限（无 token 预算/速率限制）；PDF 已异步抽取但无每用户并发/频率限制；MCP token 默认 24h；DNS rebinding 检查仍在响应阶段（文档不宣称已防）；H2 认证层默认开放、`knowledge read` TCP UI 默认账户级、旧密钥轮换为残留项（见 [docs/SECURITY.md](docs/SECURITY.md)）；v95 UI 修复已在工作区落盘但未提交（HEAD 仍 `5cd8536`）：`v95-ui-fixes-test.mjs` 19:41 的 23 项页面检查 N1–N4 全部通过，`V94-UI-CHECK.md` 93 项全量复跑与提交待验证（`.lead-chrome-test/v95-ui-fixes-result.log` 23/23）。eval live5 10 条中 9 条通过/复验修复、`knowledge-short-prompt-gate` 1 条失败（用例/判据待复核，`eval/results/v95-live5-main-report.md`）。

---

## 9. 更多资料

- `docs/SECURITY.md`：安全现状总表（已修复 / 残留风险 / 建议 / 测试与报告索引）。
- `CONTRACTS.md`：冻结的接口 / 路径 / 端口契约与验收口径（唯一事实来源）。
- `EVAL-DESIGN.md` / `eval/README.md`：agent 评估体系设计与运行方式。
- `mirror-gateway/README.md`：网关 REST / WebSocket 详表与环境变量。
- `dsh-standalone/README.md`：独立 DSH 安装、bridge HTTP API、Sentinel 与配置详解。
- `dsh-standalone/tests/cases.json`：三个案例的双模式断言与诚实性约束。
- `archive/README.md`：归档内容说明（v97 `userbrowser/` 浏览器控制侧边栏原型已于 v101 归档至 `archive/userbrowser/`；浏览器控制侧边栏不做，原型保留研究价值，未接入内核）。

---

## 10. 公网演示域名（agentdemo.mioai.cloud，2026-12-21）

- Cloudflare Tunnel `ainame-eval`（`a26f9c3e-669c-4d40-9bbe-349f8bb82ec1`）新增 ingress：
  `agentdemo.mioai.cloud → http://127.0.0.1:8790`，DNS CNAME 由 `cloudflared tunnel route dns` 创建。
- 隧道由 **Windows 侧连接器** 承担（计划任务 + `/mnt/c/Users/<user>\.cloudflared\start-tunnel.cmd`，
  配置 `/mnt/c/Users/<user>\.cloudflared\config.yml`，已加 agentdemo 路由并备份 `config.yml.bak-*`）。
  **不要在 WSL 再起第二个连接器**——同一 tunnel 上两个不同 ingress 的连接器会让请求随机 404（本次踩过）。
  Windows 的 `127.0.0.1:8790` 通过 WSL 端口转发到达 WSL 里的网关。
- 启动网关：`scripts/start-public-demo.sh`（只保证网关；隧道由 Windows 任务负责）。
- 已验证：Windows 侧 `https://agentdemo.mioai.cloud/api/mirror/health` → **200**，首页 HTML 正常。
- ⚠️ 安全：当前为 demo 配置（登录门默认关闭、开放注册、TCP 仍信 `X-User-Id`）。**对公网暴露后任何人可冒用账号、消耗模型额度、读写数据**。正式对外前应启用 `MIRROR_REQUIRE_LOGIN=1` + 预置账号密码（`scripts/set-password.mjs`）+ `MIRROR_ALLOW_OPEN_REGISTER=0`（+ `MIRROR_ADMIN_TOKEN`），或在 Cloudflare 侧加 Access 策略；详见 `docs/SECURITY.md`。
