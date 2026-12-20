# V101 UI 回归报告（5 tab 适配 / 真实页面 headless Chrome + CDP）

- **结论**：**全部通过，0 失败、0 跳过**。本轮共运行 8 个脚本：
  - 更新后的 `v94-ui-verify.mjs`：**109/109**（93 条 v94 基线 + 16 条 N1–N4 / 5-tab 专项）
  - 更新后的 `v95-ui-fixes-test.mjs`：**23/23**
  - 未修改的 `v99-docs-ui-test.mjs`：**62/62**（0 skipped，含真实 docs 后端阶段）
  - 新增 `v101-ui-extra-check.mjs`：**16/16**（docs tab 真实空态 zh/en、窄屏活动面板、健康检查）
  - 附加 DOM shim / 回归：`v85-search-test.mjs` 67/67、`v88-ui-trace-test.mjs` 14/14、`v86-i18n-rem-test.mjs` 15/15、`v91-ui-fixes-test.mjs` 8/8
- **时间**：2026-12-20 22:44:44 – 22:46:23（Asia/Singapore）。
- **网关状态**：`http://127.0.0.1:8790` 运行中，**未重启、未改产品代码**（`web/**`、`mirror-gateway/**`、`dsh-standalone/**`、`tests/**` 均未改动）；网关 `GET /api/mirror/health` → 200，`mode:"local-chrome"`，`browserAvailable:true`，`/css/v99-docs.css` 200 且首页已引用。
- **浏览器**：headless Chrome（`/home/aoi/chrome-install/opt/google/chrome/chrome`），全新 profile；视口 **1440×1000**、**1264×1000**（以及 extra 脚本的 **900×1000** 窄屏）。
- **旧证据保留**：v94/v95/v99 历史输出（`v94-ui-result.log`、`v94-ui-verify.log`、`v95-ui-fixes-result.log`、`v99-docs-ui-result*.log` 及其截图）全部保持原样；本轮所有新输出使用 `v101-*` 名字。
- **产品问题**：**无阻塞 / 无功能回归**。仅 1 条低优先代码观察（窄屏 `#activity-slot` overlay 实例不可达，见“产品问题与观察”）；其余为已知噪声。

---

## 1. 各脚本结果

| 脚本 | 结果 | 运行日志 | 结果 JSON / 证据 |
|---|---|---|---|
| [v94-ui-verify.mjs](dockerdemo/.lead-chrome-test/v94-ui-verify.mjs)（已更新 5 tab + N1–N4） | ✅ **109/109**（93 baseline + 16 added） | [v101-ui-v94.log](dockerdemo/.lead-chrome-test/v101-ui-v94.log) | [v101-ui-v94-result.log](dockerdemo/.lead-chrome-test/v101-ui-v94-result.log) + 21 张 `v101-ui-*.png` |
| [v95-ui-fixes-test.mjs](dockerdemo/.lead-chrome-test/v95-ui-fixes-test.mjs)（已更新 5 tab） | ✅ **23/23** | [v101-ui-v95.log](dockerdemo/.lead-chrome-test/v101-ui-v95.log) | [v101-ui-v95-result.log](dockerdemo/.lead-chrome-test/v101-ui-v95-result.log) |
| [v99-docs-ui-test.mjs](dockerdemo/.lead-chrome-test/v99-docs-ui-test.mjs)（未修改） | ✅ **62/62**，0 skipped | [v101-ui-v99.log](dockerdemo/.lead-chrome-test/v101-ui-v99.log) | [v101-ui-v99-result.log](dockerdemo/.lead-chrome-test/v101-ui-v99-result.log) |
| [v101-ui-extra-check.mjs](dockerdemo/.lead-chrome-test/v101-ui-extra-check.mjs)（新增） | ✅ **16/16** | [v101-ui-extra.log](dockerdemo/.lead-chrome-test/v101-ui-extra.log) | [v101-ui-extra-result.log](dockerdemo/.lead-chrome-test/v101-ui-extra-result.log) + [v101-ui-docs-empty-1440.png](dockerdemo/.lead-chrome-test/v101-ui-docs-empty-1440.png)、[v101-ui-docs-empty-en-1440.png](dockerdemo/.lead-chrome-test/v101-ui-docs-empty-en-1440.png)、[v101-ui-activity-overlay-900.png](dockerdemo/.lead-chrome-test/v101-ui-activity-overlay-900.png) |
| [v85-search-test.mjs](dockerdemo/.lead-chrome-test/v85-search-test.mjs)（DOM shim，不需 8790） | ✅ 67 passed / 0 failed | [v101-ui-v85-search-test.log](dockerdemo/.lead-chrome-test/v101-ui-v85-search-test.log) | — |
| [v88-ui-trace-test.mjs](dockerdemo/.lead-chrome-test/v88-ui-trace-test.mjs)（DOM shim，不需 8790） | ✅ 14 passed / 0 failed | [v101-ui-v88-ui-trace-test.log](dockerdemo/.lead-chrome-test/v101-ui-v88-ui-trace-test.log) | — |
| [v86-i18n-rem-test.mjs](dockerdemo/.lead-chrome-test/v86-i18n-rem-test.mjs)（DOM shim，不需 8790） | ✅ 15/15 | [v101-ui-v86-i18n-rem-test.log](dockerdemo/.lead-chrome-test/v101-ui-v86-i18n-rem-test.log) | — |
| [v91-ui-fixes-test.mjs](dockerdemo/.lead-chrome-test/v91-ui-fixes-test.mjs)（Part A shim + Part B 真实页面） | ✅ 8/8 | [v101-ui-v91-ui-fixes-test.log](dockerdemo/.lead-chrome-test/v101-ui-v91-ui-fixes-test.log) | — |

### v94-ui-verify.mjs（109/109）

测试用户 `v101-ui-v94-1797777946351`；真实任务：done `V101-UI-OK ...`、API 取消 `V101-CANCEL ...`、页面停止按钮取消 `V101-UI-CANCEL ...`。分阶段全部通过：健康检查、boot/home、搜索面板/设置/层级、401 登录/设密码、真实任务、任务卡/ARIA/轨迹、沙盒审批卡/凭据 toast、英文界面、1264 宽度、最终健康扫描。

关键证据：

- 右栏 tab（zh，1440）：`列表|批准|身份|活动|文档`；en：`List|Approvals|Identity|Activity|Docs`。
- 5-tab 桌面网格（`web/css/v99-docs.css` 的 2×2 + Docs 整行）：
  - zh@1440：`segCols="116.5px 116.5px"`，文档按钮宽 237（跨整行），`overflowX=0`；
  - zh@1264：`segCols="93.5px 93.5px"`，文档按钮宽 201，`overflowX=0`；
  - en@1440：`segCols="111.5px 111.5px"`，Docs 按钮宽 237，`overflowX=0`；
  - en@1264：`segCols="93.5px 93.5px"`，Docs 按钮宽 191，`overflowX=0`。
  - 所有 tab 的 `span scrollWidth=clientWidth`、按钮 `scrollWidth=clientWidth`，无省略号 / 截断。
- ARIA / N1：5 个 tab 均 `role=tab` 且 `aria-controls=activity-content`，唯一 `aria-selected=true`；右栏与 overlay 实例 id 无重复（`duplicates=[]`，overlay 前缀 `overlay-activity-*`，overlay 第 5 个 tab `overlay-activity-tab-docs`），两实例 tabpanel 分别为 `activity-content` / `overlay-activity-content`；ArrowRight 后 `批准` 选中且 `aria-labelledby=activity-tab-sentinel`。
- N2：API 取消的任务卡 zh `已取消` / en `Cancelled`；右栏头部 `空闲中` / `Idle` 且非 `is-error`；`state.tasks` 与 `taskRuns` 均 `status=cancelled, outcome=cancelled, terminal=true, agentPhase=idle`；UI 停止按钮取消同样一致。在线失败文案（zh `任务失败` / en `Task failed`、离线对照 `连接错误` / `Connection error`）通过真实产品模块的 online+error 渲染态探针验证。
- N3：`--z-palette 55 < --z-sheet 60 < --z-toast 95`，计算值一致（palette 55 / sheetSlot 60 / toastRegion 95）。
- 搜索面板 / sheet：从搜索面板打开设置后 palette 自动关闭（`paletteClosed=true`）；设置 sheet 打开时 Ctrl+K 被阻止、关闭后恢复；401 LOGIN_REQUIRED 打开登录 sheet 且 palette 关闭，登录 sheet 所在 slot z-index 60 > palette 55；401 SET_PASSWORD_REQUIRED 同理。
- 健康：boot 阶段 JS 异常 / console error / 意外 HTTP / 网络失败均 `[]`；最终扫描 `exceptions=0, console=0, http=0, network=0, fetchHandlerErrors=0`（注入失败在 JSON 中标记 `injected:true` 并已过滤）。
- 截图（21 张，见 [v101-ui-home-1440.png](dockerdemo/.lead-chrome-test/v101-ui-home-1440.png) 等）：`v101-ui-home-1440.png`、`v101-ui-search-1440.png`、`v101-ui-settings-1440.png`、`v101-ui-login-401-1440.png`、`v101-ui-setpassword-401-1440.png`、`v101-ui-task-cancelled-zh-1440.png`、`v101-ui-trace-1440.png`、`v101-ui-trace-truncated-1440.png`、`v101-ui-trace-cancelled-1440.png`、`v101-ui-script-card-zh-1440.png`、`v101-ui-app-sandbox-toast-zh-1440.png`、`v101-ui-settings-en-1440.png`、`v101-ui-task-cancelled-en-1440.png`、`v101-ui-trace-truncated-en-1440.png`、`v101-ui-script-card-en-1440.png`、`v101-ui-app-sandbox-toast-en-1440.png`、`v101-ui-home-1264.png`、`v101-ui-search-1264.png`、`v101-ui-trace-1264.png`、`v101-ui-connectors-1264.png`、`v101-ui-library-search-1264.png`。

> 说明：要求里的“~93 项”是 v94 基线数；本轮 5-tab 适配沿用 v96 已加入的 12 条 N1–N4 专项，再加上 4 条 5-tab 布局专项，结果 JSON 中以 `kind:"baseline"`（93）/`kind:"added"`（16）区分，共 109 条，全部通过。

### v95-ui-fixes-test.mjs（23/23）

测试用户 `v101-ui-v95-1797777893945`；真实任务经 API 取消 `3cff2ad5-7cb1-4378-8f68-654ec1ab6942`（gateway `cancelled`）。

- N1：桌面与 overlay 两实例均为 **5 个 tab**，第 5 个分别为 `activity-tab-docs` / `overlay-activity-tab-docs`，文案 `文档`、初始 `aria-selected=false`、`tabindex=-1`、`aria-controls` 指向各自 tabpanel；无重复 id；ArrowRight 行为不变。
- N2：`taskDisplayStatus` 映射、API 取消卡片 `已取消`、`state.tasks`/`taskRuns` 一致、头部非 `任务失败`、切 English 后卡片 `Cancelled`。
- N3：token 与计算值 `55/60/95` 一致。
- N4（1440/1264 × zh/en）：5 个 tab 文案完整可见（span/按钮 scrollWidth ≤ clientWidth），且同一断言内验证 2×2 网格 + Docs 最后整行（`segCols` 两列、前 4 个两行对齐、Docs 左右贴合 tablist 内容边、`activity-tab-docs`）；四组均 `overflowX=0`。
- 健康：未捕获 JS 异常 `[]`；HTTP 仅既有已知噪声（`GET /api/mirror/receipts/:taskId`、`GET /api/mirror/grader/tasks/:taskId` 的 404，按 v89/v94 规则过滤，原始 JSON 保留）。

### v99-docs-ui-test.mjs（62/62，0 skipped）

脚本未修改，只把结果输出重定向到 `v101-*`。mock 阶段覆盖 5th Docs tab 的 DOM/ARIA（两实例）、列表/空态/错误重试、Markdown 预览/编辑/保存、冲突对话框、代码与 PDF 查看、AI 审核条、键盘导航等；**真实后端阶段也执行了**（9 条 `real:` 检查：workspace 文件列出、列表、Markdown 渲染、编辑+Ctrl+S 版本推进、409 STALE_REVISION、覆盖保存、AI 修改提示、Keep 清 pending、Undo 还原）；4 条布局检查 `zh1440/zh1264/en1440/en1264` 验证 5 个 tab 完整可见、Docs 跨整行、无横向溢出；2 条 hygiene 检查通过（10 条预期内的 docs mock 409/500 资源 console error 与 frame-ancestors 被过滤，原始 JSON 保留）。真实后端测试在全新用户 `v99-ui-1797777929806` 的会话 workspace 中创建了夹具文件（`v99-ui-readme.md`、`v99-ui-script.py`），不影响其他用户。

### v101-ui-extra-check.mjs（16/16，新增）

测试用户 `v101-ui-extra-1797777884795`，对真实 `/api/mirror/docs` 后端验证：

- zh@1440：5 个 tab 以 `文档` 结尾；点击 Docs 后请求 `GET /api/mirror/docs?conversationId=<当前会话>`，显示空态标题 `当前会话还没有可查看的文档` 与说明；Docs tab 选中、`is-docs` 生效、tabpanel `aria-labelledby=activity-tab-docs`，`overflowX=0`。
- en@1440：`html lang=en`，5 个 tab 以 `Docs` 结尾；空态 `No viewable documents in this conversation yet`，无 CJK。
- 窄屏 900×1000：Ctrl+K 搜索面板命令「打开活动与任务」打开活动面板；**实际可见的是 `.desktop-activity-panel` 抽屉**（宽度 320px，tab 文字按 v74-shell <1100 规则隐藏、仅图标），5 个按钮仍为 2×2 + Docs 整行几何（列表/批准/身份/活动行 + 文档 282px 跨行），无按钮溢出；`#activity-slot` 保持 `hidden:true`，其 CSS `flex-wrap:wrap` + Docs `flex-basis:100%`（4+1）与桌面 instance 的 `grid-column:1/-1` 均通过 computed style 断言。
- 健康：未捕获 JS 异常 / console / HTTP / 网络失败均 `[]`。

### 附加回归（DOM shim / 真实页面）

- [v85-search-test.mjs](dockerdemo/.lead-chrome-test/v85-search-test.mjs)：67 passed / 0 failed（搜索面板、命令、i18n、键盘、样式）。
- [v88-ui-trace-test.mjs](dockerdemo/.lead-chrome-test/v88-ui-trace-test.mjs)：14 passed / 0 failed（trace 渲染、i18n、CSS、`node --check`）。
- [v86-i18n-rem-test.mjs](dockerdemo/.lead-chrome-test/v86-i18n-rem-test.mjs)：15/15（i18n 字典、组件文案、header 搜索入口、源码/CSS 检查）。
- [v91-ui-fixes-test.mjs](dockerdemo/.lead-chrome-test/v91-ui-fixes-test.mjs)：8/8（F1–F4：去重、在线/离线状态、任务卡 i18n、真实审批降级与错误提示）。

---

## 2. 旧脚本修改点

### [v94-ui-verify.mjs](dockerdemo/.lead-chrome-test/v94-ui-verify.mjs)

以 v96-ui-verify.mjs（已含 N1–N4 专项断言）为基线合入，再适配 v99 的 5-tab UI；所有输出改到 `v101-*`，fixture 标记改为 `V101`（USER `v101-ui-v94-*`，结果 `v101-ui-v94-result.log`，截图 `v101-ui-*.png`）。

1. **首页 tab 断言**（原 v94 唯一 tab 文案检查）：`列表|批准|身份|活动` → `列表|批准|身份|活动|文档`。
2. **tab 测量辅助函数**：`tabMeasure()` 增加 tab 几何（left/right/top/bottom/btnW/btnH/gridColumnStart/End、`segRect`）；`tabsOk()` 期望 5 个标签（zh 含 `文档`、en 含 `Docs`）。
3. **新增 `layoutOk()`**：桌面 `segCols` 必须为两列；前 4 个 tab 两行两列对齐；Docs `top` 在下一行且左右贴合 tablist 内容边（允许 4px padding + 边框，容差 ≤6px）；所有 tab 在 tablist 内。共新增 4 条 `5-tab layout` 断言（zh/en × 1440/1264）。
4. **活动页 ARIA 基线断言**：`tabs.length === 4` → `5`，并追加第 5 个 tab 文案 `文档`、id `activity-tab-docs`、初始未选中。
5. **N1 overlay 专项**：`overlay.tabs.length === 4` → `5`，并断言 `overlay-activity-tab-docs` 存在且 controls/labelledby 解析到本实例。
6. **N4 标签适配**：4 条 N4 断言（zh/en @1440/1264）期望数组加入 `文档` / `Docs`，检查名从 four 改为 five。
7. **N2 触发方式适配（v96 合入）**：原 v94 两条“在线任务失败显示 任务失败 / Task failed”依赖“API 取消被广播成 error”；v95 修复后该路径正确为 cancelled，因此改为动态 `import('/js/components/activity-page.js')` 以显式 `online + agentPhase:"error"` 渲染探针（附 `offline + error` 对照）。另含 N2 的 API 取消卡片 / 头部 / state 一致性断言，以及 UI 停止按钮后的 state 一致性断言。
8. **N3 加强（v96 合入）**：基线层级检查要求计算值 toast=95 且 token 55/60/95；新增 N3 专项。
9. **其余基线**：93 条 v94 基线逻辑保持不变（仅随 N2 适配调整两条触发方式，随 5-tab 调整 tab 断言）。

### [v95-ui-fixes-test.mjs](dockerdemo/.lead-chrome-test/v95-ui-fixes-test.mjs)

输出改到 `v101-ui-v95-result.log`，USER `v101-ui-v95-*`，profile 前缀 `v101-ui-v95-chrome-`。

1. **N1 desktop/overlay tabset 断言**：`tabs.length === 4` → `5`，额外要求第 5 个 tab 为 `activity-tab-docs` / `overlay-activity-tab-docs`、文案 `文档`、未选中且 `tabindex=-1`、`aria-controls` 指向本实例 tabpanel。
2. **N4 断言**：zh 期望 `['列表','批准','身份','活动','文档']`，en 期望 `['List','Approvals','Identity','Activity','Docs']`；`tabs.length===4` → `5`；同一断言内加入 2×2 + Docs 整行几何校验（`layout5()`，来自 `v99-docs.css`）。检查名同步改为 five tabs / + 2x2 grid with Docs last row。断言总数保持 23。

### [v99-docs-ui-test.mjs](dockerdemo/.lead-chrome-test/v99-docs-ui-test.mjs)

未修改（不在可写范围且已原生覆盖 5 tab）；运行时用 `V99_OUT=.lead-chrome-test/v101-ui-v99-result.log` 避免覆盖旧 [v99-docs-ui-result.log](dockerdemo/.lead-chrome-test/v99-docs-ui-result.log)。

### 新增 [v101-ui-extra-check.mjs](dockerdemo/.lead-chrome-test/v101-ui-extra-check.mjs)

补齐旧脚本未直接覆盖的：真实后端 docs tab 空态（zh/en）、900px 窄屏活动面板 5 tab 几何、overlay/desktop Docs tab CSS 规则、健康检查。

---

## 3. 第 3 步专项检查结果

| 检查项 | 结果 | 证据 |
|---|---|---|
| 5 个 tab 在 1440 / 1264、zh / en 下不截断、无横向溢出 | ✅ 通过 | v94 N4 + 4 条 5-tab layout（zh/en × 1440/1264）；v95 4 条 N4（含 2×2+Docs 整行）；v99 4 条 layout（zh1440/zh1264/en1440/en1264）。所有 `spanSW<=spanCW`、`btnSW<=btnCW`、`overflowX=0` |
| 桌面布局 2×2 + Docs 整行 | ✅ 通过 | v94/v95 几何断言 + v99 `Docs spans the row`；截图中可见 5 tab（[v101-ui-home-1440.png](dockerdemo/.lead-chrome-test/v101-ui-home-1440.png)、[v101-ui-task-cancelled-en-1440.png](dockerdemo/.lead-chrome-test/v101-ui-task-cancelled-en-1440.png)） |
| overlay 4+1 规则（`v99-docs.css`） | ✅ CSS 规则通过；⚠️ 当前 UI 不可见（见第 4 节观察 1） | extra 断言 `#activity-slot .activity-seg` `flex-wrap: wrap`、docs `flex-basis:100%`、`flex-grow:1`；900px 实际可见面为 `.desktop-activity-panel` 抽屉 |
| 无 JS / console 错误 | ✅ 通过 | v94 boot 4 类均 `[]`、final 5 类均 `[]`；v95 未捕获异常 `[]`、未预期 HTTP `[]`；v99 hygiene 2 条通过；extra 4 类均 `[]`。注入失败 / 已知 404 / docs mock 409/500 在原始 JSON 中保留 |
| 设置 / 登录 sheet 仍能盖住搜索面板 | ✅ 通过 | v94：从搜索面板打开设置 → sheet 打开且 palette 关闭；401 LOGIN_REQUIRED → 登录 sheet 打开、palette 关闭，slot z-index 60 > palette 55；401 SET_PASSWORD_REQUIRED 同样；设置 sheet 打开时 Ctrl+K 被阻止，关闭后恢复（zh + 1264 均通过） |
| docs tab 空态正常 | ✅ 通过 | extra：真实后端 `GET /api/mirror/docs` 返回 `docs:[]`，zh 显示 `当前会话还没有可查看的文档`、en 显示 `No viewable documents in this conversation yet`，且在全新会话请求携带当前 conversationId；v99 mock 空态与错误重试也通过；截图 [v101-ui-docs-empty-1440.png](dockerdemo/.lead-chrome-test/v101-ui-docs-empty-1440.png)、[v101-ui-docs-empty-en-1440.png](dockerdemo/.lead-chrome-test/v101-ui-docs-empty-en-1440.png) |
| 1440 / 1264 推挤布局与无横向溢出 | ✅ 通过 | v94：1440 `panelPosition=static`、`chatRight=1159 ≤ panelLeft=1160`、`panelW=280`、`overflowX=0`；1264 `panelW=240`、`chatRight=1023 ≤ panelLeft=1024`、`overflowX=0` |

---

## 4. 产品问题与观察

**无失败 / 无阻塞产品问题，未改产品代码。** 记录以下观察（均非本轮引入的功能回归）：

1. **（低，代码/样式注释不一致，既有）窄屏下 overlay 活动页实例不可达，`#activity-slot` 的 4+1 规则当前不会出现在可见界面。**
   - 复现：视口设为 900×1000，Ctrl+K 搜索「活动」并执行「打开活动与任务」；DevTools 查看 `document.querySelector('#activity-slot').hidden` 与 `.workspace.activity-open .desktop-activity-panel`。
   - 现象：可见的是 `.desktop-activity-panel` 右侧抽屉（宽 320px；按 `web/css/v74-shell.css` 的 <1100 规则，tab 文字 `span` 为 `display:none`，仅显示图标；5 个 tab 仍为 2×2 + Docs 整行，无截断/溢出）。`#activity-slot` 保持 `hidden:true`。
   - 原因（只读代码观察）：`web/js/app.js` 的 `render()` 中 `overlayActivity = Boolean(state.ui.activityOpen) && isDesktop()`，而 `openActivity()` 在桌面分支设置 `activityOpen:false`、窄屏分支设置 `activityOpen:true`，因此 `#activity-slot` 在两种宽度下都不会显示；窄屏活动面板由 `.desktop-activity-panel` 抽屉承担。`web/css/v99-docs.css` 顶部注释写 “Overlay (<1100): four per row + Docs full row”，其 `#activity-slot` 规则仍然生效（extra 脚本以 computed style 断言 `flex-wrap:wrap` + Docs `flex-basis:100%`），但不对应可见表面。
   - 影响：无用户可见功能问题（5 tab 在窄屏抽屉仍完整存在、可操作、不溢出）；仅为注释/遗留 overlay 表面一致性问题。建议后续确认是否删除/启用 `#activity-slot` 实例，并同步 `v99-docs.css` 注释。
   - 证据：[v101-ui-extra-result.log](dockerdemo/.lead-chrome-test/v101-ui-extra-result.log) 的 `evidence.narrow900`（`surface:"desktop-drawer"`、`overlayHidden:true`、`overlayCss`、`desktopCss`）；[v101-ui-activity-overlay-900.png](dockerdemo/.lead-chrome-test/v101-ui-activity-overlay-900.png)。
2. **（已知噪声，已过滤，非新问题）**：v95 运行中出现 `GET /api/mirror/receipts/:taskId`、`GET /api/mirror/grader/tasks/:taskId` 的 404（任务绑定探测回退列表，v89 起已知）；v99 运行中出现 docs mock 故意返回的 409/500 资源 console error 与 `frame-ancestors` meta 提示；v94/v101-extra 的最终未预期列表为空。所有原始记录保留在各自 JSON 中。
3. **（测量备注）**：v94 的 `N4 en @1264` 测量时右栏因前序操作处于滚动位置（`segRect.top` 为负），断言只使用宽度/scrollWidth/overflow/几何相对关系，标签仍完整可见；不影响结论。

---

## 5. 未覆盖项 / 限制

1. **真实密码登录**：网关登录门仍未开启，401 LOGIN_REQUIRED / SET_PASSWORD_REQUIRED 仍通过 CDP `Fetch` 模拟；未覆盖设置密码成功后重试原请求的完整成功路径。
2. **脚本沙盒真实执行**：覆盖真实审批卡渲染（zh/en）与拒绝结算、浏览器审批卡、凭据查询失败 toast；未点击批准创建/运行脚本沙盒，`script.network` 卡未单独触发。
3. **真实在线任务失败**：N2 修复后 API 取消不再产生失败态，zh/en 的 `任务失败` / `Task failed` 仍由产品模块 + 显式 online/error 渲染态探针验证（v95 起的既有适配方式）。
4. **>200 span 与 trace 加载/错误/空态**：由 CDP 拦截构造（真实产品渲染路径）；真实任务 span 数 <200；未直接制造网关侧 230 span 真实轨迹。
5. **Docs 查看器/编辑器细项**：冲突、AI 审核、PDF、代码查看等只由 v99（mock + 真实夹具）覆盖，本轮未在 v94/v95 中重复；v99 真实后端阶段在全新用户 workspace 创建了 `v99-ui-readme.md` / `v99-ui-script.py` 夹具文件。
6. **宽度 / 设备**：覆盖 1440、1264 桌面（zh/en）以及 900 窄屏抽屉（仅 zh；窄屏 tab 仅图标为 v74 既有设计）；未覆盖 <760 移动端、触控、无障碍树/真实读屏软件。
7. **空态数据范围**：docs 空态使用全新用户 + 全新会话（真实后端 `docs:[]`）验证；未读取或改动用户已有主会话的 workspace 数据。
8. **并发影响**：验证期间网关同时服务其他代理/任务；本轮未重启 8790、未改产品代码。

---

## 6. 复现

```bash
cd /home/aoi/bishe/dockerdemo
node .lead-chrome-test/v94-ui-verify.mjs            # 109/109；输出 v101-ui-v94-result.log + v101-ui-*.png
node .lead-chrome-test/v95-ui-fixes-test.mjs        # 23/23；输出 v101-ui-v95-result.log
V99_OUT=.lead-chrome-test/v101-ui-v99-result.log node .lead-chrome-test/v99-docs-ui-test.mjs   # 62/62
node .lead-chrome-test/v101-ui-extra-check.mjs      # 16/16；输出 v101-ui-extra-result.log
# 附加：
node .lead-chrome-test/v85-search-test.mjs
node .lead-chrome-test/v88-ui-trace-test.mjs
node .lead-chrome-test/v86-i18n-rem-test.mjs
node .lead-chrome-test/v91-ui-fixes-test.mjs
```

> 说明：v94/v95 脚本已就地更新（只写 `.lead-chrome-test/v94-ui-verify.mjs`、`.lead-chrome-test/v95-ui-fixes-test.mjs`）；旧证据文件未覆盖。v94 当前 `OUT` 为 `v101-ui-v94-result.log`，v95 为 `v101-ui-v95-result.log`。本报告由本轮运行结果手工汇总生成。
