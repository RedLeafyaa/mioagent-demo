# V53 UI 复测报告 — 双视口 + CSS 收尾

- 验证时间：2026-12-18 23:24–23:34（Asia/Singapore）；最终全量复测 23:31:44–23:32:16。
- 工作区：`/home/aoi/bishe/dockerdemo`
- 验证对象：已运行的真实网关 `http://127.0.0.1:8790/?user=alice`（最终一次运行前后 PID 均为 `154719`，**本任务未重启网关**）。
- 约束：无头 Chrome 独立临时 profile；未调用真实 LLM；未发送任务、未删除/写入业务数据；未改 `web/js/**` 与 `index.html`。
- 最终结果：**147/147 项检查通过，0 失败**；10 个页面 + 设置面板 + 浏览器紧凑卡片，在 1264×900 与 1440×900 下共 **24/24 视图通过**。

## 1. 验证方法

脚本：`.lead-chrome-test/v53-ui-audit.mjs`（零依赖，CDP 驱动 `/home/aoi/chrome-install/opt/google/chrome/chrome --headless=new`）。
证据：`.lead-chrome-test/v53-ui-audit-result.json`（完整数据）、`.lead-chrome-test/v53-ui-audit.log`（147 项逐条日志）。
截取的 24 张临时截图仅用于人工目检，验证结束后已全部删除；临时 Chrome profile 也已清理。

每次运行会：冷启动到 alice 在线 → 校验样式表顺序 → 校验模型下拉 → 逐页点击左侧导航并等待页面落地 → 检查横向溢出 / 越界元素 / 可见文本计算字号 / JS 错误与 4xx-5xx → 打开设置面板检查 → 关闭 → 回到聊天，用本地合成的 `sandbox.ready` 事件显示紧凑浏览器卡片检查 → 汇总。

## 2. 逐页结果表

通用结论（在 1264×900 与 1440×900 两个视口、全部页面均成立）：
`docOverflow = 0`、`offenders = 0`、最小计算字号 `12px`、`<12px` 文本元素 `0`、JS 异常/console error/Log error 均为 `0`、4xx/5xx 与失败资源为 `0`。

| 页面 | 1264×900 | 1440×900 | 说明 |
|---|---|---|---|
| 聊天 | 通过 | 通过 | 主会话欢迎卡、3 个建议 chip、输入区与模型下拉可见；1440 右侧活动面板显示空态（1264 下不显示） |
| 技能 | 通过 | 通过 | 标题「技能」；双列表单 + 空态卡片；空态文案平衡换行 |
| 已排定 | 通过 | 通过 | 标题「已排定」；原空态文案单字孤行「作。」已修复为 2 行（10/16 字） |
| 媒体库 | 通过 | 通过 | 标题「媒体库」；搜索框 + 分类筛选 + 条目列表正常 |
| 目标 | 通过 | 通过 | 标题「目标」；新增目标表单（2 列行）+ 空态 |
| 灵感 | 通过 | 通过 | 导航、`aria-label`、页面标题均为「灵感」（旧 v47 脚本写的是「想法」，已过时，见 §7） |
| 收件箱 | 通过 | 通过 | 标题「收件箱」；真实通知列表与未读角标正常，内部滚动不溢出页面 |
| 用量 | 通过 | 通过 | 标题「用量」；配额/近 14 天/总计面板正常；v5.3 `usage-tokens` 块当前 `hidden`，见 §7 |
| 身份 | 通过 | 通过 | 标题「身份」；名字/人格/语气/语言表单与保存/重置行对齐 |
| 连接器 | 通过 | 通过 | 标题「连接器」；内置连接器、HTTPS 连接器、新增行（名称+URL+按钮）单行对齐 |
| 设置面板 | 通过 | 通过 | `.sheet-layer.is-open` 标题「设置」；账号/记忆/权限中心加载完成；溢出 0、字号 ≥12、错误 0 |
| 浏览器紧凑卡片 | 通过 | 通过 | 520×192（≤520×200）、圆角 12px、无阴影、缩略区 94px、「打开浏览器」可见；卡片在视口内（右边界 892 / 856） |

### 关键量化证据

| 指标 | 1264×900 | 1440×900 |
|---|---:|---:|
| 页面落地 | 10/10 | 10/10 |
| 横向溢出 `docOverflow` | 0 | 0 |
| 超出视口且未被裁剪的元素 | 0 | 0 |
| 可见文本最小计算字号 | 12px | 12px |
| 低于 12px 的可见文本元素 | 0 | 0 |
| 模型下拉选项数 | 7/7 | 7/7 |
| 4xx/5xx / 失败资源 | 0 / 0 | 0 / 0 |
| JS exception / console error / Log error | 0 / 0 / 0 | 0 / 0 / 0 |
| 设置面板 / 浏览器卡片 溢出 | 0 / 0 | 0 / 0 |

只读性：全程非 GET 请求只有应用启动自带的 2 次 `POST /api/mirror/sandbox/control {}`（无业务写入）；未产生任务；网关 PID 在最终运行前后一致。

## 3. `v51-polish.css` 是否生效 / 是否 last

**已加载且生效**：`link[rel=stylesheet]` 共 46 个；`v51-polish.css` 位于第 43 位（0-based 42），`cssRules = 67`。计算样式哨兵全部命中：

- `.app-frame` 背景包含 `radial-gradient`（v51 的暖色画布渐变生效）
- `.composer` 圆角 `22px`（v51 输入区样式生效）
- 当前 `.rail-item[aria-current=page]` 圆角 `12px`（v51 侧栏激活项样式生效）

**但不再是最后一个 stylesheet。** 当前 `<head>` 末尾顺序为：

```
v51-polish.css → v53-front.css → v53-usage.css → v53-polish.css
```

这是 v53-frontend 接线新增的 v5.3 分层（上下文/回执/PlanMode → 用量 token 块 → 最终 polish）。最终层 `v53-polish.css` 位于第 46 位（last，0-based 45，`cssRules = 2`）。若坚持「v51-polish 必须 last」，会覆盖 v53 新层；建议维持现状，以 `v53-polish.css` 作为最后保障。该结论已与 v53-frontend 协调，`index.html` 的两条新 `<link>` 由 v53-frontend 添加，非本任务修改。

## 4. 字号审计（对比计算样式）

- 两个视口下，所有可见文本元素（含按钮、表单控件、当前打开的设置面板、浏览器卡片）的计算 `font-size` 最小值为 **12px**，低于 12px 的元素数为 **0**。
- 静态扫描全部已链接 CSS，仍有 3 处 11px 硬编码（来自 v5.1/v5.3 新增文件）：
  - `web/css/v51-context.css:505` → `.ctx-badge { font-size: 11px }`
  - `web/css/v53-usage.css:24` → `.usage-tokens__tag { font-size: 11px }`
  - `web/css/v53-usage.css:102` → `.usage-token__unit { font-size: 11px }`
- 这三处已在 `v53-polish.css` 中统一覆盖为 12px；用 CSS 探针（无数据、无网络）实测计算值为 12px：`ctx-badge 12px`、`ctx-chip 12px`、`usage-tokens__tag 12px`、`usage-token__unit 12px`。
- 其余已链接 CSS 无固定 <12px 字号；两处相对字号 `.md__code-inline`（`0.9em` / `0.88em`）只在消息 Markdown 中出现，本次无真实消息，未做运行时测量（按 15px 消息正文推断 ≥12px，见 §7）。

## 5. 模型下拉是否完整

网关 `GET /api/mirror/models`（alice）返回 `default = deepseek-v4.1-flash` 与 6 个模型：

| # | value | label |
|---|---|---|
| 0 | `''` | 预设模型 |
| 1 | `deepseek-v4.1-flash` | DeepSeek-V4.1-Flash |
| 2 | `hy4flash-free` | HY4 Flash Free |
| 3 | `kimi-k3.1-pro` | Kimi K3.1 Pro |
| 4 | `glm-5.4` | GLM-5.4 |
| 5 | `minimax-m4` | MiniMax M4 |
| 6 | `deepseek-v4.1-pro` | DeepSeek-V4.1-Pro |

两个视口下 `#composer-slot select.composer__model` 均为 **7 个 option**，值/文案与接口逐项一致，默认选中 `DeepSeek-V4.1-Flash`；控件 `aria-label=选择模型`，计算高度 32px、宽 188px、`scrollWidth == clientWidth`（未截断），完全位于视口内。原生下拉弹出层无法在无头截图中展开，但选项列表、当前值、宽度与标签完整性已通过 DOM 核对。

## 6. 我修了什么

新建 `web/css/v53-polish.css`（已由 v53-frontend 作为最后一个 stylesheet 接入）：

```css
.ctx-badge,
.usage-tokens__tag,
.usage-token__unit {
  font-size: 12px;
}

.empty-state__text,
.library-empty__text {
  text-wrap: balance;
}
```

1. **12px 字号底线**：覆盖 `v51-context.css` 与 `v53-usage.css` 中三处 11px 硬编码，CSS 探针均回到 12px。
2. **空态文案孤字修复**：`已排定` 空态说明原为第一行「建立第一个排定任务，让 MioAgent 按时为你工」+ 第二行单字「作。」；改为 `text-wrap: balance` 后为两行均衡（10 / 16 字），无孤字。技能等页空态同步受益。

未修改 `web/js/**`、`web/index.html`、`v51-polish.css` 及其他 CSS；未删除任何数据。新增/保留的验证文件：`web/css/v53-polish.css`、`V53-UI-VERIFY.md`、`.lead-chrome-test/v53-ui-audit.mjs`、`.lead-chrome-test/v53-ui-audit-result.json`、`.lead-chrome-test/v53-ui-audit.log`。

## 7. 仍存在的问题 / 限制（非本次 CSS 修复项）

1. **11px 源级残留**：`v51-context.css:505`、`v53-usage.css:24/102` 的源文件仍是 11px，目前靠 `v53-polish.css` 覆盖。若以后调整样式表顺序或移除 `v53-polish.css`，字号会回退到 11px。建议由文件所有者把源值直接改为 12px（纯 CSS，一行/处）；本次为减少并发冲突未改同伴文件。
2. **v5.3 Token 用量块当前不可见**：`usage-page.js` 中 `tokenPanel.hidden = true`，只有模型上报 token 后才显示；当前 alice 的 token 计数器全为 0，所以实时页面看不到该块。验证时临时本地取消 `hidden` 测量：横向溢出 0、最小字号 12px、标签/单位 12px 均通过，随后已恢复隐藏。若产品希望无数据时也展示「—/0」，需要改 `web/js/components/usage-page.js`（JS，非 CSS 修复范围）。
3. **未在真实任务中目检的新组件**：`.ctx-chip`、上下文透视面板、任务回执卡需要真实消息/任务才会出现；本次只读且不调用 LLM，仅通过 CSS 探针确认 `ctx-badge`/`ctx-chip` 12px，未做整体视觉目检。建议后续做一次带真实消息的回归（无需改代码即可）。
4. **两处相对字号未运行时测量**：`.md__code-inline` 的 `0.9em` / `0.88em` 不会在当前无消息会话出现；按消息正文 15px 计算为 13.5px / 13.2px，但如果以后消息容器字号下调，可能跌破 12px，需在真实消息回归中确认。
5. **`frame-ancestors` CSP 警告**：每个视口启动各 1 条（合计 2 条）已知浏览器警告 —— `<meta>` 中 `frame-ancestors` 被忽略。不是 JS 错误；若需消除，应改 `index.html` 的 CSP（不在本任务可写范围）或移到 HTTP 响应头。
6. **旧冒烟脚本字段过时**：`.lead-chrome-test/v47-ui-smoke.mjs` 仍期望灵感页标题/`aria-label` 为「想法」，当前实现已是「灵感」（导航标签一直为「灵感」）。若重跑 v47 脚本会误报；应把 `PAGE_SPECS` 的 `ideas` 期望改为「灵感」。这不是 UI 缺陷。
7. **验证期间的外部并发变动**：第一次试跑（23:26 左右）时 `v53-front.css` 尚未落盘，产生过 `v53-front.css` 的 404/MIME 拒绝，且网关被其他代理重启过一次（PID 147155 → 147293）；最终全量复测在文件齐全、PID 154719 稳定后进行，上述现象均未复现，最终日志 0 错误。若后续复跑，请等 v53 前端/网关文件稳定后再执行。

## 8. 最终判定

- 通过视图：**24/24**（10 页 × 2 视口 + 设置面板 × 2 + 浏览器紧凑卡片 × 2）。
- 检查项：**147/147**。
- 结论：v5.3 双视口 UI 复测通过；本轮 CSS 收尾只做了 12px 字号底线与空态平衡换行，无阻塞性视觉问题。
