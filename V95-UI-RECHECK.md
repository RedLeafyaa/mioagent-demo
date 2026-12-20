# V95 UI 复测报告（v96-ui-recheck / 真实页面 headless Chrome + CDP）

- **结论**：**V94 基线 93 项 + v96 专项 12 项 = 105 项检查，105 通过，0 失败，0 跳过**。v95 的 N1–N4 四项修复全部确认；未发现新的功能回归，未捕获 JS 异常 / 意外 console / 意外 HTTP / 网络失败均为 0。两条 V94“在线任务失败”检查按 N2 修正适配了触发方式（见下方“适配说明”）；N1 id 唯一性与 N3 的 toast=95 断言按 v95 预期加强；其余基线检查保持原逻辑。
- **时间**：2026-12-20 20:06:26 – 2026-12-20 20:07:49（Asia/Singapore）；网关 `http://127.0.0.1:8790` 运行中，**未重启、未改产品代码**。
- **网关状态**：`GET /api/mirror/health` → 200，`mode:"local-chrome"`，`browserAvailable:true`，`dockerAvailable:false`，`dshReady:false`（与 V94 相同）。
- **浏览器**：headless Chrome（`/home/aoi/chrome-install/opt/google/chrome/chrome`），全新 profile；视口 **1440×1000** 与 **1264×1000**。
- **测试账号**：全新用户 `v96-ui-1797768386589`，会话 `main-3a4875b1-88be-4c78-aa87-6a7f126177fb`。
- **真实任务**：done `2e5dd263-8e3a-4d29-914c-2dd25bcae652`；经 API 取消 `610aa89a-0544-45bf-b6d5-f83ace3e2edc`（gateway status=cancelled）；经 UI 停止按钮取消 `bd4c58d5-5492-425c-8522-31867fa97e2d`（gateway status=cancelled）。
- **脚本**：[v96-ui-verify.mjs](.lead-chrome-test/v96-ui-verify.mjs)（V94 脚本复制，输出名改为 v96；保留 93 条基线检查并新增 N1–N4 断言，结果 JSON 中以 `kind:"baseline" / "added"` 区分）。
- **原始证据**：[v96-ui-result.log](.lead-chrome-test/v96-ui-result.log)（JSON：105 条 checks + 全量异常 / 网络 / API 记录）、[v96-ui-verify.log](.lead-chrome-test/v96-ui-verify.log)（运行日志）。
- **复现**：`cd /home/aoi/bishe/dockerdemo && node .lead-chrome-test/v96-ui-verify.mjs`。

> **适配说明**：V94 的两条“在线任务失败”检查（zh / en）原先以“API 取消任务被网关广播成 error”作为在线失败触发；v95 N2 修复后该路径正确落在 cancelled / 空闲，已无法再产生失败态。v96 改为在真实页面内动态 import 产品模块 `/js/components/activity-page.js`，用显式的 `connection:"online" + agentPhase:"error"` 状态（并以 `connection:"offline" + agentPhase:"error"` 作对照）渲染活动页并断言 `任务失败` / `Task failed` 与 `is-error`。这是基线检查中仅有的两条触发方式调整；API 取消的真实路径由新增 N2 检查覆盖。N1 id 唯一性与 N3 toast=95 断言按 v95 预期加强，其余基线与 V94 一致。
>
> **测试夹具**：401 由 CDP `Fetch` 模拟；trace 加载 / 错误 / 空态、230 span 截断由 CDP `Fetch` 构造；`app.sandbox` 凭据查询失败由 CDP `Fetch` 注入 500；脚本审批卡与浏览器审批卡来自真实 `POST /api/mirror/script-sandbox/open` 与 `POST /api/mirror/sandbox/request` 流程。注入的失败在原始 JSON 中标记 `injected:true`，不计入正常页面错误。真实任务通过页面 composer 发送，取消分别经 API 与页面停止按钮完成。

---

## N1–N4 修复确认

### N1 ✅ 活动页 DOM id 按实例唯一，ARIA 与键盘正常

- **重复 id**：`[]`（0 个重复；全文档仅检查两实例的 `[id]`）。
- **右栏实例**（`.desktop-activity-panel`）：tabpanel `activity-content`；4 个 tab id 为 `activity-tab-tasks / activity-tab-sentinel / activity-tab-permissions / activity-tab-activity`；所有 `aria-controls` 均为 `activity-content` 且解析到本实例 tabpanel；tabpanel `aria-labelledby` 为 `activity-tab-tasks` 且匹配当前选中 tab（`ariaLabelledbyMatchesSelected:true`）。
- **全屏实例**（`#activity-slot`）：tabpanel `overlay-activity-content`；4 个 tab id 为 `overlay-activity-tab-tasks / overlay-activity-tab-sentinel / overlay-activity-tab-permissions / overlay-activity-tab-activity`；所有 `aria-controls` 均为 `overlay-activity-content` 且解析到本实例 tabpanel；tabpanel `aria-labelledby` 为 `overlay-activity-tab-tasks` 且匹配当前选中 tab（`ariaLabelledbyMatchesSelected:true`）。
- **键盘**：聚焦右栏 tab 后 ArrowRight → 选中「批准」，按钮 id 与 tabpanel `aria-labelledby` 均为 `activity-tab-sentinel`；详情 `{"text":"批准","labelledby":"activity-tab-sentinel","id":"activity-tab-sentinel"}`。
- **确认检查**：基线 `activity ARIA…`、`activity keyboard…`、`activity tab/tabpanel ids are unique…`（V94 原失败项）；新增 `N1: overlay activity page aria-controls/aria-labelledby resolve to its own ids`。全部通过。

### N2 ✅ API / 页面停止取消均显示「已取消 / Cancelled」，状态一致

- **zh API 取消**：任务卡正文 `已取消`（标题 `V96-CANCEL Please write a 500-wo…`）；右栏头部 `空闲中`（`activity-status`，不含 `is-error`）；`state.tasks` 中 `status=cancelled`，`state.taskRuns` 中 `status=cancelled`、`outcome=cancelled`、`terminal=true`，`agentPhase=idle`。
- **en API 取消**：卡片正文 `Cancelled`（非 `Failed`）；头部 `Idle`，不含 `is-error`。
- **页面停止按钮取消**：en 卡片 `Cancelled`；切回 zh 后同一任务卡 `已取消`；清理后 `state.tasks` / `taskRuns` 中该任务 `status=cancelled` / `cancelled`（`outcome=cancelled`、`terminal=true`），`agentPhase=idle`。
- **时序说明**：首个 `V96-CANCEL` 任务在脚本 45s 等待窗口内未回报 final cancelled，脚本按既有重试逻辑发起第二个；会话内两个 `V96-CANCEL` 任务最终均为 `cancelled`，断言命中的是 `610aa89a-0544-45bf-b6d5-f83ace3e2edc`。截取的中间态快照里另一张首轮卡片短暂显示「正在取消」，终态无残留。
- **确认检查**：基线 `task card status zh: cancelled (UI stop) -> 已取消`、`task card status en: cancelled (UI stop) -> Cancelled`；新增 `N2 zh: API-cancelled task card shows 已取消…`、`N2 zh: right-panel header is not 任务失败…`、`N2 zh: state.tasks + taskRuns agree…`、`N2 en: API-cancelled task card shows Cancelled…`、`N2 en: right-panel header is not Task failed…`、`N2: state.tasks + taskRuns agree on cancelled after UI stop`。全部通过。

```json
{
  "zhApiCancel": {
    "card": {
      "title": "V96-CANCEL Please write a 500-wo…",
      "body": "已取消",
      "traceBtn": "查看轨迹",
      "traceExpanded": "false"
    },
    "header": {
      "text": "空闲中",
      "className": "activity-status"
    },
    "state": {
      "task": {
        "taskId": "610aa89a-0544-45bf-b6d5-f83ace3e2edc",
        "title": "V96-CANCEL Please write a 500-wo…",
        "status": "cancelled"
      },
      "run": {
        "status": "cancelled",
        "outcome": "cancelled",
        "terminal": true
      },
      "agentPhase": "idle"
    }
  },
  "enApiCancel": {
    "card": {
      "title": "V96-CANCEL Please write a 500-wo…",
      "body": "Cancelled",
      "traceBtn": "View trace",
      "traceExpanded": "false"
    },
    "header": {
      "text": "Idle",
      "className": "activity-status"
    }
  },
  "uiStop": {
    "cardEn": {
      "title": "V96-UI-CANCEL Please write a lon…",
      "body": "Cancelled",
      "traceBtn": "View trace",
      "traceExpanded": "false"
    },
    "cardZh": {
      "title": "V96-UI-CANCEL Please write a lon…",
      "body": "已取消",
      "traceBtn": "查看轨迹",
      "traceExpanded": "false"
    },
    "stateEn": {
      "id": "bd4c58d5-5492-425c-8522-31867fa97e2d",
      "task": {
        "status": "cancelled"
      },
      "run": {
        "status": "cancelled",
        "outcome": "cancelled",
        "terminal": true
      },
      "agentPhase": "idle"
    },
    "attempts": [
      {
        "taskId": "bd4c58d5-5492-425c-8522-31867fa97e2d",
        "stopReady": true,
        "status": "cancelled"
      }
    ]
  }
}
```

### N3 ✅ `--z-toast` 计算值 95，palette 55 < sheet 60 < toast 95

- **tokens**：`--z-palette=55`、`--z-sheet=60`、`--z-toast=95`。
- **计算 z-index**：`.search-palette-layer=55`、`.sheet-slot=60`、`#toast-region=95`；顺序 **55 < 60 < 95**。`tokens.css` 的 95 不再被 `v35-skin.css` / `all.css` 覆盖为 90。
- **设置 / 登录引导覆盖搜索面板**：从搜索面板执行「打开设置」→ 设置 sheet 打开、palette 自动关闭；401 LOGIN_REQUIRED → 登录 sheet 打开、palette 自动关闭。登录 sheet 打开时的 z 信息：`{"paletteClosed":true,"sheetOpen":true,"paletteLayer":"55","sheetSlot":"60"}`；登录 sheet 的 slot 计算 z-index 为 60 > palette 的 55。
- **说明**：`.sheet-layer.is-open` 自身计算的 z-index 为 1，它位于 `z-index:60` 的 `.sheet-slot` 内，层叠由 slot 决定；与 V94 检查口径一致。V96 首轮曾误把 sheet-layer 的 1 当作层级失败，已按真实层叠结构修正测试断言并重跑（本报告为修正后结果）。
- **确认检查**：基线 `layer z-index: palette 55 < sheet 60 < toast`（已要求 toast=95 且 token=95）、`palette layer is below a sheet layer`、`login sheet layer is above the palette layer (55 < 60)`、`opening settings from the palette auto-closes the palette`；新增 `N3: computed --z-toast is 95 and palette(55) < sheet(60) < toast(95)`。全部通过。

### N4 ✅ 1440 / 1264、zh / en 右栏 4 个 tab 完整不截断

下表每列的含义：**span** 为各 tab 文本 span 的 `scrollWidth=clientWidth`（按 tab 顺序），**按钮** 为各 tab 按钮的 `scrollWidth=clientWidth`；全部 `overflowX=0`。

| 宽度 | 语言 | 右栏宽 | tab 文案 | span scrollWidth=clientWidth | 按钮 scrollWidth=clientWidth | 横向溢出 | 结果 |
|---|---|---|---|---|---|---|---|
| 1440 | zh | 280 | 列表 / 批准 / 身份 / 活动 | 24=24 / 24=24 / 24=24 / 24=24 | 117=117 / 117=117 / 117=117 / 117=117 | 0 | ✅ 通过 |
| 1264 | zh | 240 | 列表 / 批准 / 身份 / 活动 | 24=24 / 24=24 / 24=24 / 24=24 | 94=94 / 94=94 / 94=94 / 94=94 | 0 | ✅ 通过 |
| 1440 | en | 280 | List / Approvals / Identity / Activity | 21=21 / 60=60 / 46=46 / 45=45 | 112=112 / 112=112 / 112=112 / 112=112 | 0 | ✅ 通过 |
| 1264 | en | 240 | List / Approvals / Identity / Activity | 21=21 / 60=60 / 46=46 / 45=45 | 94=94 / 94=94 / 94=94 / 94=94 | 0 | ✅ 通过 |

- **确认检查**：基线 `1440: right panel tabs are 列表/批准/身份/活动`；新增 `N4 zh @1440`、`N4 zh @1264`、`N4 en @1440`、`N4 en @1264`。全部通过。

### 回归确认

- **首页健康**：boot 窗口内 JS 异常 / console / 意外 HTTP / 网络失败均为 `[]`（`exceptions:0, console:0, http:0, net:0`）；最终扫描 `unexpected.exceptions=0`、`console=0`、`http=0`、`network=0`、`fetchHandlerErrors=0`。
- **⌘K / 搜索 / 设置 / 层级**：Ctrl+K 打开（空查询显示最近会话 / 常用命令）、Esc 关闭并恢复焦点、头部搜索按钮打开、sheet 打开时 Ctrl+K 被阻止、关闭后恢复、设置 / 登录 sheet 自动关闭 palette——基线检查全部通过。
- **任务轨迹**：真实 done 任务渲染 10 spans、5 metrics、status `done`；>200 spans 截断显示 200 / 共 230 并「显示全部」展开至 230；加载 / 错误 / 重试 / 空态 / cancelled 失败归因去重全部通过。
- **i18n**：`html lang=en`、locale `en`、rail 含 `Chat / Settings`、搜索 `Search`；任务卡 done/cancelled、auth.* 错误、trace.spans 截断、sandbox.script 卡与 app.sandbox toast 的 zh/en 文案全部匹配且无残留 CJK（en）。
- **右栏 push**：1440 `panelPosition=static`、`panelW=280`、`chatRight=1159 ≤ panelLeft=1160`；1264 `panelW=240`、`chatRight=1023 ≤ panelLeft=1024`；两宽度 `overflowX=0`。
- **连接器**：en `Connectors` / `System connectors / My connectors · this account only / Add connector`；1264 zh 标题「连接器」、系统连接器 / 我的连接器 · 仅对本账号生效 / 新增连接器——通过。
- **媒体库搜索**：1264 查询 `V96LIB` → 1 条，状态「找到 1 条相关资料 · 已索引 3 篇 / 7 段」，无横向溢出——通过。

---

## V94 基线 93 项结果表

以下 93 条为 V94 检查的逐项复跑结果（其中 zh/en 两条“在线任务失败”为适配后的渲染态探针；每条证据完整内容见原始 JSON）。

### 0. 健康检查（1 项，1 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| gateway reachable on http://127.0.0.1:8790 | ✅ 通过 | `HTTP 200` |

### 1. 启动 / 首页 / 布局（1440，zh）（12 项，12 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| boot: page reaches online for a fresh user | ✅ 通过 | `user=v96-ui-1797768386589` |
| boot: active conversation id is usable | ✅ 通过 | `main-3a4875b1-88be-4c78-aa87-6a7f126177fb` |
| 1440: left rail + header are visible | ✅ 通过 | `{"railW":200,"headerVisible":true}` |
| 1440: right panel is a static grid column (push, not overlay) | ✅ 通过 | `{"position":"static","panelW":280}` |
| 1440: chat is pushed and not covered by the right panel | ✅ 通过 | `{"chatRight":1159,"panelLeft":1160}` |
| 1440: no horizontal overflow | ✅ 通过 | `overflowX=0` |
| 1440: right panel tabs are 列表/批准/身份/活动 | ✅ 通过 | `列表\|批准\|身份\|活动` |
| 1440: header search button is visible | ✅ 通过 | `{"visible":true,"label":"搜索"}` |
| boot/home: no JS exceptions | ✅ 通过 | `[]` |
| boot/home: no console errors | ✅ 通过 | `[]` |
| boot/home: no unexpected HTTP errors | ✅ 通过 | `[]` |
| boot/home: no unexpected network failures | ✅ 通过 | `[]` |

### 2. 搜索面板 / 设置 / 层级（1440）（11 项，11 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| Ctrl+K opens the search palette | ✅ 通过 | `` |
| palette: empty query shows 最近会话 / 常用命令 | ✅ 通过 | `最近会话 · 1 \| 常用命令 · 4` |
| Esc closes the palette and restores focus outside the input | ✅ 通过 | `{"closed":true,"focus":""}` |
| header search button opens the palette | ✅ 通过 | `` |
| layer z-index: palette 55 < sheet 60 < toast | ✅ 通过 | `{"tokenPalette":"55","tokenSheet":"60","tokenToast":"95","paletteLayerZ":"55","sheetSlotZ":"60","sheetLayerZ":null,"toastRegionZ":"95","paletteOpen":true,"sheetOpen":false}` |
| palette layer is below a sheet layer | ✅ 通过 | `{"palette":"55","sheet":"60","toast":"95","tokenToast":"95"}` |
| opening settings from the palette auto-closes the palette | ✅ 通过 | `{"hit":true,"title":"设置","paletteClosed":true}` |
| settings: fullscreen at 1440 | ✅ 通过 | `{"panel":{"x":0,"y":0,"w":1440,"h":1000},"viewport":{"w":1440,"h":1000}}` |
| settings: fullscreen panel has no rounded corners and a visible close button | ✅ 通过 | `{"radius":"0px","close":true}` |
| Ctrl+K does not open the palette while a sheet is open | ✅ 通过 | `{"paletteOpen":false,"sheetOpen":true}` |
| Ctrl+K works again after the sheet closes | ✅ 通过 | `` |

### 3. 401 登录 / 设密码引导（8 项，8 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| 401 LOGIN_REQUIRED opens the login sheet while the palette is open | ✅ 通过 | `{"title":"登录账号","paletteOpen":false}` |
| login sheet layer is above the palette layer (55 < 60) | ✅ 通过 | `{"palette":"55","sheet":"60","sheetLayer":"1","sheetOpen":true}` |
| 401 login sheet renders zh guidance + password field | ✅ 通过 | `{"passwordInputs":1,"text":"登录账号 账号：v96-ui-1… 密码 此账号已设置密码，请输入密码后继续。 取消 登录"}` |
| 401 login guidance raises no uncaught JS exception | ✅ 通过 | `[]` |
| auth.loginInvalidResponse renders in zh | ✅ 通过 | `"登录失败：登录回应不完整，请重试。（INVALID_RESPONSE）"` |
| 401 SET_PASSWORD_REQUIRED opens the set-password sheet and closes the palette | ✅ 通过 | `{"title":"设置账号密码","paletteOpen":false,"passwordInputs":2}` |
| 401 set-password guidance raises no uncaught JS exception | ✅ 通过 | `[]` |
| auth.setPasswordInvalidResponse renders in zh | ✅ 通过 | `"设置失败：设置回应不完整，请重试。（INVALID_RESPONSE）"` |

### 4. 真实 composer 任务（4 项，4 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| task 1 created via the real composer | ✅ 通过 | `2e5dd263-8e3a-4d29-914c-2dd25bcae652` |
| task 1 reaches done | ✅ 通过 | `status=done` |
| task 2 created and cancel requested | ✅ 通过 | `{"id":"610aa89a-0544-45bf-b6d5-f83ace3e2edc","cancelRequested":true}` |
| task 2 reaches cancelled | ✅ 通过 | `status=cancelled` |

### 5. 任务卡 / 活动页 ARIA / N1 / N2 / 轨迹（1440，zh）（20 项，20 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| online task failure shows 任务失败 (not 连接错误; rendered-state probe) | ✅ 通过 | `{"online":{"text":"任务失败","className":"activity-status is-error"},"offline":{"text":"连接错误","className":"activity-status is-error"}}` |
| activity ARIA: tablist/tab/tabpanel, one aria-selected, aria-controls + aria-labelledby | ✅ 通过 | `{"tabs":[{"text":"列表","selected":"true","role":"tab","controls":"activity-content","tabindex":"0","id":"activity-tab-tasks"},{"text":"批准","selected":"false","role":"tab","controls":"activity-content","tabindex":"-1","id":"activity-tab-sentinel"},{"text":"身份","selected":"false","role":"tab","controls":"activity-content","tabindex":"-1","id":"activity-tab-permissions"},{"text":"活动","selected":"false","role":"tab","controls":"activity-content","tabindex":"-1","id":"activity-tab-activity"}],"tabpanelId":"activity-conte…（全文见 v96-ui-result.log）` |
| activity keyboard: ArrowRight moves aria-selected and updates aria-labelledby | ✅ 通过 | `{"text":"批准","labelledby":"activity-tab-sentinel","id":"activity-tab-sentinel"}` |
| activity tab/tabpanel ids are unique across desktop panel + overlay page | ✅ 通过 | `{"duplicates":[],"desktopPanel":"activity-content","overlayPanel":"overlay-activity-content"}` |
| task card status zh: done -> 已完成 | ✅ 通过 | `V96-CANCEL Please write a 500-wo :: 已取消 \| V96-CANCEL Please write a 500-wo :: 正在取消 \| V96-UI-OK Reply with OK only. Do :: 已完成 \| V96-UI-OK Reply with OK only. Do :: 已提交给 MioAgent \| V96-CANCEL Please write a 500-wo :: 已提交给 MioAgent \| V96-CANCEL Please write a 500-wo :: 已提交给 MioAgent` |
| clicking 查看轨迹 opens the task trace panel | ✅ 通过 | `{"btn":"查看轨迹","expandedBefore":"false"}` |
| trace: spans + 5 metrics render for the completed task | ✅ 通过 | `{"metrics":["LLM 回合=1","工具调用=0","失败数=0","耗时=7.88 s","Tokens=16525"],"spans":10,"status":"done"}` |
| trace: span timeline has names/status/depth | ✅ 通过 | `task.start:ok:d0 \| task.finish:ok:d1 \| agent.phase:ok:d1 \| agent.phase:ok:d1 \| agent.phase:ok:d1` |
| trace: loading state renders while the request is held | ✅ 通过 | `task-trace task-trace--loading :: 正在加载任务轨迹…` |
| trace >200 spans: shows first 200 and total with hint + 显示全部 | ✅ 通过 | `{"count":"显示前 200 / 共 230 个 span","hint":"已截断：仅显示前 200 个 span，共 230 个。","expand":"显示全部"}` |
| trace: 显示全部 expands to 230 spans and removes the truncation hint | ✅ 通过 | `{"spans":230,"count":"230 步"}` |
| trace synthetic render raised no uncaught JS exception | ✅ 通过 | `[]` |
| failure attribution dedupes an identical error code (single 错误码 row) | ✅ 通过 | `[{"label":"类别","value":""},{"label":"步骤","value":"0"},{"label":"错误码","value":"ABORTED"},{"label":"错误信息","value":"ABORTED"}]` |
| trace: error state renders 轨迹加载失败 + 重试 | ✅ 通过 | `轨迹加载失败 :: 轨迹加载失败：无法连接网关。请确认 mirror-gateway 已在本机启动（默认 http://127.0.0.1:8790）。 · NETWORK_ERROR` |
| trace error injection raised no uncaught JS exception | ✅ 通过 | `[]` |
| trace: retry after the error loads the trace again | ✅ 通过 | `spans=10` |
| trace: empty state renders 暂无轨迹 | ✅ 通过 | `暂无轨迹 :: 该任务还没有可显示的轨迹数据。` |
| cancelled trace: failure attribution renders (类别 用户/策略) | ✅ 通过 | `{"title":"失败归因","category":"用户/策略","dataCategory":"policy-user","details":[{"label":"类别","value":""},{"label":"错误码","value":"ABORTED"},{"label":"错误信息","value":"ABORTED"}]}` |
| cancelled trace still renders spans + 5 metrics | ✅ 通过 | `spans=4 metrics=5 status=cancelled` |
| cancelled trace has no duplicated 错误码 row | ✅ 通过 | `错误码 rows=1 :: [{"label":"类别","value":""},{"label":"错误码","value":"ABORTED"},{"label":"错误信息","value":"ABORTED"}]` |

### 6. 沙盒审批卡 / app.sandbox toast（zh）（6 项，6 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| script sandbox approval card renders in zh with no database task (real approval request) | ✅ 通过 | `{"title":"MioAgent 想运行脚本","requestId":"a79d705a-1b5d-4ba0-837d-96a3e12c6dc9"}` |
| sandbox.script keys zh: title/buttons/aria/language/limits/preview/scope | ✅ 通过 | `{"buttons":["拒绝","仅此一次","一直允许"],"aria":"脚本沙盒申请","rows":[{"label":"语言","value":"未指定"},{"label":"限制","value":"网络：默认断网"}],"empty":"未提供代码预览（卡内不会执行任何代码）。","scope":"「仅此一次」只在本次运行创建临时沙盒，运行结束后销毁；「一直允许」在当前对话内复用脚本沙盒，回收后需重新确认。"}` |
| script card deny settles the card (is-denied) and the approval API returned 200 | ✅ 通过 | `{"status":200,"denied":true}` |
| browser sandbox approval card renders for the toast test | ✅ 通过 | `{"kind":"browser","requestId":"0eb3c707-fbd5-4c76-bb09-8f0cd7caf2ce","title":"MioAgent 想打开浏览器沙盒","buttons":["拒绝","仅此一次","一直允许"]}` |
| app.sandbox zh: credential lookup failure toast uses approvedCredentialFailed | ✅ 通过 | `"沙盒已批准，但获取会话凭证失败：V96_LOOKUP_FAIL simulated credential lookup failure"` |
| raw sandbox approval + credential lookup injection raises no uncaught JS exception (v91 F1) | ✅ 通过 | `exceptions=0 []` |

### 7. 英文界面 / N2 en / N4 en（1440）（16 项，16 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| language: switching to English redraws the shell (Settings/rail) | ✅ 通过 | `{"lang":"en","title":"Settings"}` |
| language: English persists in lang/localStorage/rail/search | ✅ 通过 | `{"lang":"en","locale":"en","search":"Search","rail":["Chat","Search","Connectors","Skills","Scheduled","Library","Goals","Ideas","Inbox","Usage","Identity","New chat","Current account: v96-ui-1797768386589. Click to switch.","Settings"],"select":"en"}` |
| task card status en: done -> Completed | ✅ 通过 | `V96-CANCEL Please write a 500-wo :: Cancelled \| V96-CANCEL Please write a 500-wo :: Cancelling \| V96-UI-OK Reply with OK only. Do :: Completed \| V96-UI-OK Reply with OK only. Do :: Sent to MioAgent \| V96-CANCEL Please write a 500-wo :: Sent to MioAgent \| V96-CANCEL Please write a 500-wo :: Sent to MioAgent` |
| online task failure en: shows Task failed (rendered-state probe) | ✅ 通过 | `{"online":{"text":"Task failed","className":"activity-status is-error"},"offline":{"text":"Connection error","className":"activity-status is-error"}}` |
| task card status en: cancelled (UI stop) -> Cancelled | ✅ 通过 | `{"attempts":[{"taskId":"bd4c58d5-5492-425c-8522-31867fa97e2d","stopReady":true,"status":"cancelled"}],"uiCancel":{"taskId":"bd4c58d5-5492-425c-8522-31867fa97e2d","card":{"title":"V96-UI-CANCEL Please write a lon…","body":"Cancelled","traceBtn":"View trace","traceExpanded":"false"}},"cards":["V96-UI-CANCEL Please write a lon :: Cancelled","V96-CANCEL Please write a 500-wo :: Cancelled","V96-CANCEL Please write a 500-wo :: Cancelling","V96-UI-OK Reply with OK only. Do :: Completed","V96-UI-OK Reply with OK only. Do :…（全文见 v96-ui-result.log）` |
| auth.loginInvalidResponse renders in en (Sign-in failed, no CJK) | ✅ 通过 | `"Sign-in failed: Incomplete sign-in response. Please try again.（INVALID_RESPONSE）"` |
| auth.setPasswordInvalidResponse renders in en (Setup failed, no CJK) | ✅ 通过 | `"Setup failed: Incomplete password setup response. Please try again.（INVALID_RESPONSE）"` |
| trace.spans en: Showing first 200 of 230 spans + Show all + Span timeline, no CJK | ✅ 通过 | `{"count":"Showing first 200 of 230 spans","hint":"Truncated: showing the first 200 of 230 spans.","button":"Show all","title":"Task trace","section":true,"cjk":false}` |
| trace.spans en: Show all expands to 230 steps | ✅ 通过 | `{"spans":230,"count":"230 steps"}` |
| sandbox.script en: title/buttons/aria/language/preview/scope, no CJK | ✅ 通过 | `{"title":"MioAgent wants to run a script","buttons":["Deny","Just this once","Always allow"],"aria":"Script sandbox request","cjk":false,"text":"On-demand · reclaimed after use MioAgent wants to run a script Reason: V96 script approval card en Language Unspecified Limits Network: No network by default No code preview provided (nothing runs in this card). Valid for 5 min · until 20:12 Scope: just this o"}` |
| script card en deny settles the card | ✅ 通过 | `{"status":200,"denied":true}` |
| app.sandbox en: credential failure toast has no CJK | ✅ 通过 | `"Sandbox approved, but getting session credentials failed: V96_LOOKUP_FAIL simulated credential lookup failure"` |
| app.sandbox en toast raises no uncaught JS exception | ✅ 通过 | `exceptions=0 []` |
| connectors en: Connectors / System connectors / My connectors | ✅ 通过 | `{"title":"Connectors","panels":["System connectors","My connectors · this account only","Add connector"]}` |
| language: switching back to Chinese redraws the shell (设置) | ✅ 通过 | `{"lang":"zh-CN","title":"设置"}` |
| task card status zh: cancelled (UI stop) -> 已取消 | ✅ 通过 | `{"title":"V96-UI-CANCEL Please write a lon…","body":"已取消","traceBtn":"查看轨迹","traceExpanded":"false"}` |

### 8. 1264 宽度回归（10 项，10 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| 1264: left rail + header are visible | ✅ 通过 | `{"railW":200,"headerVisible":true}` |
| 1264: right panel pushes the chat (static column, chatRight <= panelLeft) | ✅ 通过 | `{"position":"static","panelW":240,"chatRight":1023,"panelLeft":1024}` |
| 1264: no horizontal overflow | ✅ 通过 | `overflowX=0` |
| 1264: settings sheet is fullscreen | ✅ 通过 | `{"panel":{"x":0,"y":0,"w":1264,"h":1000},"viewport":{"w":1264,"h":1000},"radius":"0px"}` |
| 1264: Ctrl+K does not open the palette while settings is open | ✅ 通过 | `` |
| 1264: Ctrl+K opens the palette within the viewport | ✅ 通过 | `{"x":292,"y":90,"w":680,"h":484.15625,"vw":1264,"overflowX":0}` |
| 1264: trace panel renders spans + metrics without horizontal overflow | ✅ 通过 | `{"spans":10,"metrics":5,"scrollWidth":199,"clientWidth":199,"overflowX":0}` |
| 1264: connectors page opens with 系统连接器 / 我的连接器 · 仅对本账号生效 | ✅ 通过 | `{"title":"连接器","panels":["系统连接器","我的连接器 · 仅对本账号生效","新增连接器"]}` |
| 1264: media-library search returns the V96LIB fixture and reports found count | ✅ 通过 | `{"count":1,"status":"找到 1 条相关资料 · 已索引 3 篇 / 7 段","first":{"title":"V96 media library search fixture","meta":"媒体库 · 会话 main-3a4875b1-88be-4c7…","snippet":"V96LIB media library search regression sample. 这是一条用于媒体库搜索回归的测试资料。"}}` |
| 1264: media-library search has no horizontal overflow | ✅ 通过 | `overflowX=0` |

### 9. 最终页面健康扫描（5 项，5 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| final: no uncaught JS exceptions outside injected failures | ✅ 通过 | `[]` |
| final: no unexpected console errors | ✅ 通过 | `[]` |
| final: no unexpected HTTP errors | ✅ 通过 | `[]` |
| final: no unexpected network failures | ✅ 通过 | `[]` |
| final: request-interception handler completed without errors | ✅ 通过 | `[]` |

---

## v96 新增 N1–N4 专项检查（12 项）

### 1. 启动 / 首页 / 布局（1440，zh）（1 项，1 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| N4 zh @1440: four right-panel tab labels fully visible (scrollWidth<=clientWidth), no horizontal overflow | ✅ 通过 | `{"innerWidth":1440,"panelW":280,"segCols":"116.5px 116.5px","overflowX":0,"tabs":[{"text":"列表","btnText":"列表","btnCW":117,"btnSW":117,"spanCW":24,"spanSW":24,"spanW":24,"textOverflow":"clip","whiteSpace":"nowrap","visible":true},{"text":"批准","btnText":"批准","btnCW":117,"btnSW":117,"spanCW":24,"spanSW":24,"spanW":24,"textOverflow":"clip","whiteSpace":"nowrap","visible":true},{"text":"身份","btnText":"身份","btnCW":117,"btnSW":117,"spanCW":24,"spanSW":24,"spanW":24,"textOverflow":"clip","whiteSpace":"nowrap","visible":tru…（全文见 v96-ui-result.log）` |

### 2. 搜索面板 / 设置 / 层级（1440）（1 项，1 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| N3: computed --z-toast is 95 and palette(55) < sheet(60) < toast(95) | ✅ 通过 | `{"tokens":{"palette":"55","sheet":"60","toast":"95"},"computed":{"palette":"55","sheet":"60","toast":"95"}}` |

### 5. 任务卡 / 活动页 ARIA / N1 / N2 / 轨迹（1440，zh）（4 项，4 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| N1: overlay activity page aria-controls/aria-labelledby resolve to its own ids | ✅ 通过 | `{"tablistRole":"tablist","tabs":[{"id":"overlay-activity-tab-tasks","role":"tab","controls":"overlay-activity-content","selected":"true"},{"id":"overlay-activity-tab-sentinel","role":"tab","controls":"overlay-activity-content","selected":"false"},{"id":"overlay-activity-tab-permissions","role":"tab","controls":"overlay-activity-content","selected":"false"},{"id":"overlay-activity-tab-activity","role":"tab","controls":"overlay-activity-content","selected":"false"}],"tabpanelId":"overlay-activity-content","tabpanelRo…（全文见 v96-ui-result.log）` |
| N2 zh: API-cancelled task card shows 已取消 (not 执行失败) | ✅ 通过 | `{"card":{"title":"V96-CANCEL Please write a 500-wo…","body":"已取消","traceBtn":"查看轨迹","traceExpanded":"false"},"status":"空闲中","statusClass":"activity-status"}` |
| N2 zh: right-panel header is not 任务失败 after API cancel | ✅ 通过 | `{"text":"空闲中","className":"activity-status"}` |
| N2 zh: state.tasks + taskRuns agree on cancelled after API cancel | ✅ 通过 | `{"task":{"taskId":"610aa89a-0544-45bf-b6d5-f83ace3e2edc","title":"V96-CANCEL Please write a 500-wo…","status":"cancelled"},"run":{"status":"cancelled","outcome":"cancelled","terminal":true},"agentPhase":"idle"}` |

### 7. 英文界面 / N2 en / N4 en（1440）（5 项，5 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| N4 en @1440: List/Approvals/Identity/Activity fully visible (scrollWidth<=clientWidth), no horizontal overflow | ✅ 通过 | `{"innerWidth":1440,"panelW":280,"segCols":"111.5px 111.5px","overflowX":0,"tabs":[{"text":"List","btnText":"List","btnCW":112,"btnSW":112,"spanCW":21,"spanSW":21,"spanW":20.98,"textOverflow":"clip","whiteSpace":"nowrap","visible":true},{"text":"Approvals","btnText":"Approvals","btnCW":112,"btnSW":112,"spanCW":60,"spanSW":60,"spanW":59.5,"textOverflow":"clip","whiteSpace":"nowrap","visible":true},{"text":"Identity","btnText":"Identity","btnCW":112,"btnSW":112,"spanCW":46,"spanSW":46,"spanW":46,"textOverflow":"clip",…（全文见 v96-ui-result.log）` |
| N2 en: API-cancelled task card shows Cancelled (not Failed) | ✅ 通过 | `{"card":{"title":"V96-CANCEL Please write a 500-wo…","body":"Cancelled","traceBtn":"View trace","traceExpanded":"false"},"status":"Idle","cards":[{"title":"V96-CANCEL Please write a 500-wo…","body":"Cancelled","traceBtn":"View trace","traceExpanded":"false"},{"title":"V96-CANCEL Please write a 500-wo…","body":"Cancelling","traceBtn":"View trace","traceExpanded":"false"},{"title":"V96-UI-OK Reply with OK only. Do…","body":"Completed","traceBtn":"View trace","traceExpanded":"false"},{"title":"V96-UI-OK Reply with OK …（全文见 v96-ui-result.log）` |
| N2 en: right-panel header is not Task failed after API cancel | ✅ 通过 | `{"text":"Idle","className":"activity-status"}` |
| N2: state.tasks + taskRuns agree on cancelled after UI stop | ✅ 通过 | `{"id":"bd4c58d5-5492-425c-8522-31867fa97e2d","task":{"status":"cancelled"},"run":{"status":"cancelled","outcome":"cancelled","terminal":true},"agentPhase":"idle"}` |
| N4 en @1264: List/Approvals/Identity/Activity fully visible (scrollWidth<=clientWidth), no horizontal overflow | ✅ 通过 | `{"innerWidth":1264,"panelW":240,"segCols":"93.5px 93.5px","overflowX":0,"tabs":[{"text":"List","btnText":"List","btnCW":94,"btnSW":94,"spanCW":21,"spanSW":21,"spanW":20.98,"textOverflow":"clip","whiteSpace":"nowrap","visible":true},{"text":"Approvals","btnText":"Approvals","btnCW":94,"btnSW":94,"spanCW":60,"spanSW":60,"spanW":59.5,"textOverflow":"clip","whiteSpace":"nowrap","visible":true},{"text":"Identity","btnText":"Identity","btnCW":94,"btnSW":94,"spanCW":46,"spanSW":46,"spanW":46,"textOverflow":"clip","whiteSp…（全文见 v96-ui-result.log）` |

### 8. 1264 宽度回归（1 项，1 通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| N4 zh @1264: four right-panel tab labels fully visible (scrollWidth<=clientWidth), no horizontal overflow | ✅ 通过 | `{"innerWidth":1264,"panelW":240,"segCols":"93.5px 93.5px","overflowX":0,"tabs":[{"text":"列表","btnText":"列表","btnCW":94,"btnSW":94,"spanCW":24,"spanSW":24,"spanW":24,"textOverflow":"clip","whiteSpace":"nowrap","visible":true},{"text":"批准","btnText":"批准","btnCW":94,"btnSW":94,"spanCW":24,"spanSW":24,"spanW":24,"textOverflow":"clip","whiteSpace":"nowrap","visible":true},{"text":"身份","btnText":"身份","btnCW":94,"btnSW":94,"spanCW":24,"spanSW":24,"spanW":24,"textOverflow":"clip","whiteSpace":"nowrap","visible":true},{"tex…（全文见 v96-ui-result.log）` |

---

## 剩余问题

1. **无失败 / 阻塞问题**：本轮 105/105 通过（基线 93 + 专项 12），无跳过项。
2. **非阻塞代码观察（未改产品代码）**：`mirror-gateway/server.js:1060` 的 `broadcastFinalTaskPhase` 仍把 `finalRecord.status === "cancelled"` 映射为 `phase:"error"`（携带 ABORTED 等取消码）。当前前端 v95 修复已按取消码 / cancelled 标记正确显示「已取消 / Cancelled」且头部回到空闲，但若有第三方客户端直接消费该 WS 事件、不做取消判定，仍可能将其读作 error。建议后续版本在网关侧也统一为 cancelled 语义（不影响本轮 UI 结论）。
3. **“在线任务失败”文案的覆盖方式**：N2 修复后 API 取消不再产生失败态，本轮未构造出真实的在线失败任务；该文案改用真实页面模块 + 显式 online/error state 的渲染态探针验证（zh/en）。这不影响 N2 的真实取消路径验证，但属于触发方式变化。
4. **已知噪声（既有、已过滤，非新问题）**：任务绑定探测可能对 `GET /api/mirror/receipts/:taskId`、`GET /api/mirror/grader/tasks/:taskId` 返回 404（本轮 6 + 2 条 HTTP / 8 条 console，非注入）；另有 1 条 `frame-ancestors` meta 提示。按 V89/V94 既有规则过滤；注入的 401×2、500×8、ERR_FAILED×1 不计入。原始 `v96-ui-result.log` 保留全部记录，`unexpected` 均为空。

---

## 未覆盖 / 限制

1. **真实密码登录**：网关登录门未开启，401 通过 CDP `Fetch` 模拟；未实际设置密码、未覆盖成功登录后重试原请求的路径。
2. **脚本沙盒真实执行**：覆盖了真实脚本审批卡的展示 / i18n / 拒绝结算与浏览器审批卡；未点击批准后创建 / 运行脚本沙盒，`script.network` 卡未单独触发。
3. **app.sandbox toast**：`approvedCredentialFailed` 通过点击批准后注入 `GET /api/mirror/sandbox/:id` 500 触发；未覆盖正常凭证 ready 路径上的成功 toast 或其他 `app.sandbox.*` 分支。
4. **媒体库搜索数据**：使用为本轮新用户通过 API 创建的 `V96LIB` 夹具文档；未使用大数据集，未覆盖分页 / 删除语义。
5. **>200 span 与 trace 状态**：230 span、加载 / 错误 / 空态通过 CDP 响应拦截构造（真实产品渲染路径）；真实任务轨迹 span 数 < 200，未直接产生网关侧真实 >200 span。
6. **宽度 / 设备**：只覆盖 1440 与 1264 桌面宽度；未覆盖 <1100 的右栏抽屉 / 遮罩、移动端与触控；1264 的功能性检查在 zh 下完成，en 在 1264 仅补测 N4 tab。
7. **辅助技术**：验证 ARIA 属性与键盘 ArrowRight，未使用真实屏幕阅读器 / 无障碍树检查。
8. **在线失败态**：见“剩余问题”第 3 条，未用真实失败任务触发。
9. **并发影响**：验证期间网关同时服务其他代理 / 任务，任务耗时 / 模型回复可能受影响；本轮未重启网关、未修改产品代码。

---

## 证据文件

| 文件 | 内容 |
|---|---|
| [v96-ui-verify.mjs](.lead-chrome-test/v96-ui-verify.mjs) | 可重复运行的 headless Chrome / CDP 复测脚本（93 基线 + 12 专项） |
| [v96-ui-result.log](.lead-chrome-test/v96-ui-result.log) | JSON 原始证据：105 条 checks、网络 / API 日志、异常与注入标记 |
| [v96-ui-verify.log](.lead-chrome-test/v96-ui-verify.log) | 运行日志（PASS / FAIL 明细） |
| [v96-ui-report-gen.mjs](.lead-chrome-test/v96-ui-report-gen.mjs) | 由原始 JSON 生成本报告的脚本（仅写报告文件） |
| [v96-ui-home-1440.png](.lead-chrome-test/v96-ui-home-1440.png) | 1440 首页 / 推挤布局 |
| [v96-ui-search-1440.png](.lead-chrome-test/v96-ui-search-1440.png) | 1440 Ctrl+K 搜索面板 |
| [v96-ui-settings-1440.png](.lead-chrome-test/v96-ui-settings-1440.png) | 1440 设置全屏 |
| [v96-ui-login-401-1440.png](.lead-chrome-test/v96-ui-login-401-1440.png) | 401 登录 sheet 覆盖在搜索面板之上 |
| [v96-ui-setpassword-401-1440.png](.lead-chrome-test/v96-ui-setpassword-401-1440.png) | 401 设置账号密码 sheet |
| [v96-ui-task-cancelled-zh-1440.png](.lead-chrome-test/v96-ui-task-cancelled-zh-1440.png) | API 取消后右栏任务卡「已取消」+ 空闲头部 |
| [v96-ui-trace-1440.png](.lead-chrome-test/v96-ui-trace-1440.png) | 真实 done 任务轨迹 spans + metrics |
| [v96-ui-trace-truncated-1440.png](.lead-chrome-test/v96-ui-trace-truncated-1440.png) | 230 span 截断提示 + 显示全部（zh） |
| [v96-ui-trace-cancelled-1440.png](.lead-chrome-test/v96-ui-trace-cancelled-1440.png) | cancelled 轨迹失败归因（去重后） |
| [v96-ui-script-card-zh-1440.png](.lead-chrome-test/v96-ui-script-card-zh-1440.png) | 脚本审批卡 zh |
| [v96-ui-app-sandbox-toast-zh-1440.png](.lead-chrome-test/v96-ui-app-sandbox-toast-zh-1440.png) | app.sandbox 凭据失败 toast zh |
| [v96-ui-settings-en-1440.png](.lead-chrome-test/v96-ui-settings-en-1440.png) | 英文设置页 |
| [v96-ui-task-cancelled-en-1440.png](.lead-chrome-test/v96-ui-task-cancelled-en-1440.png) | 英文界面 + UI 停止按钮取消的 Cancelled 卡 |
| [v96-ui-trace-truncated-en-1440.png](.lead-chrome-test/v96-ui-trace-truncated-en-1440.png) | trace.spans en 截断文案 |
| [v96-ui-script-card-en-1440.png](.lead-chrome-test/v96-ui-script-card-en-1440.png) | 脚本审批卡 en |
| [v96-ui-app-sandbox-toast-en-1440.png](.lead-chrome-test/v96-ui-app-sandbox-toast-en-1440.png) | app.sandbox 凭据失败 toast en |
| [v96-ui-home-1264.png](.lead-chrome-test/v96-ui-home-1264.png) | 1264 首页 / 推挤布局 |
| [v96-ui-search-1264.png](.lead-chrome-test/v96-ui-search-1264.png) | 1264 搜索面板 |
| [v96-ui-trace-1264.png](.lead-chrome-test/v96-ui-trace-1264.png) | 1264 任务轨迹 |
| [v96-ui-connectors-1264.png](.lead-chrome-test/v96-ui-connectors-1264.png) | 1264 连接器页 |
| [v96-ui-library-search-1264.png](.lead-chrome-test/v96-ui-library-search-1264.png) | 1264 媒体库搜索 |

---

*报告生成：`node .lead-chrome-test/v96-ui-report-gen.mjs`；本轮未修改产品代码、未重启 8790。*
