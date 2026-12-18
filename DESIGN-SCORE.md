# MioAgent 界面视觉评审 — DESIGN-SCORE

> 评审快照：2026-12-18 17:42–17:48（Asia/Shanghai），`http://127.0.0.1:8790/?user=alice`，网关未重启、产品代码未改。  
> 视口：1264×900（桌面主视口）、390×844（手机），另抽查 1440×900 三栏。每页均为关闭弹层后的干净状态。  
> 方法：无头 Chrome 实拍 + 计算样式/几何测量 + CSS/JS 静态扫描（10 个页面 × 2 视口，另有 1440 两张）。截图与测量原始数据在 `.tmp/v39-score/`（`*-v2.png`、`measure.json`、`metrics.json`）。  
> 说明：评审期间有其它代理在并发改文件，本评审锁定 17:42 快照（最后改动 17:35）。本机为 Linux 无头 Chrome、en-US locale；字体回退、部分 emoji、原生日期/时间控件的显示受环境影响，相关项已在评分中降权，不拿来当主要罪证。

## 总分：52.5 / 100

评分口径（10 个维度各 10 分）：0–3 不可用；4–5.9 粗糙/半成品；6–7.9 可用但不高级；8–9 优秀；9.5+ 行业标杆。**本界面属于“能用但丑”：配色和骨架有设计意识，但排版轴、首屏空态、移动端导航和细节打磨把它拉到了不及格线附近。**

| 维度 | 分数 | 核心证据 |
|---|---:|---|
| 视觉一致性 | **6.0** | 色板、卡片圆角、主按钮基本统一；但**内容左轴有 5 套**（chat 内容 372 / 普通页 326 / 身份页 366 / 连接器页 316 / 输入框 220），内容/页面最大宽度 720/760/780/860/880 五种；同一产品里两套 token（`--r-*` 与 `--radius-*`、`--text-*` 在两个 `:root` 重复定义）。另有“灵感/想法”命名冲突、繁简混排。 |
| 信息层级与排版 | **5.0** | 1264×900 聊天页：欢迎内容止于 y≈311，输入框 y≈831，中间约 **520px 完全空白**；390 宽约 340px 空白，首屏像未加载完。页面层级只有 20px 的 H2 + 13px 副标题，表单页全平；列表页又大半屏空白，密度两极分化。 |
| 色彩与对比度 | **7.0** | 暖白 + 单蓝的克制方向是对的；文字对比度实测全部过 AA（`--muted` #6b675f on #faf9f7 = 5.35:1，主蓝/白 = 5.39:1，自动扫描 10 页 × 2 视口未发现低对比文本）。**但**白卡 vs 画布仅 1.05:1、卡片描边 #efede9 vs 画布 1.11:1；用量柱图填充 #cfe3fb vs 白 = **1.31:1**，低于非文本 3:1。 |
| 组件精致度 | **5.5** | 按钮、输入框、焦点环有统一样式；但模型下拉硬截断、三个 32px 圆钮是“白/白/米灰实心”两套语言、空态图标框 48px 与页头 40px 图标重复、收件箱一条通知叠“任务完成 + 任务已完成 + 蓝点”三重状态。 |
| 布局与响应式 | **4.0** | 1264 为 200 导航 + 1064 主区；1440 为 200/960/280，右栏 280px 基本是空态。**手机端 `<1024px` 隐藏整栏（390 实测 display:none），抽屉里只有会话/用户/连接器/设置，8 个页面（技能、已排定、媒体库、目标、灵感、收件箱、用量、身份）没有入口。** 桌面输入框 1024px 宽 vs 内容 720px。未发现水平溢出。 |
| 品牌与个性 | **4.5** | 暖纸感 + 品牌蓝 + M 头像有一点自己气味；但整体是通用 AI SaaS 模板（白卡 + 蓝按钮 + 系统字体）。首屏文案“我不会编造票价、余票或房态”与三个旅游/餐厅案例把产品讲成旅行 demo；1440 下左栏、右栏、顶栏三处重复 “MioAgent/空闲中”。 |
| 交互反馈 | **6.0** | 有 hover、`:focus-visible`（layout.css:78）、120–180ms 过渡、reduced-motion 降级、空态/加载文案；这方面比大多数原型完整。但禁用发送按钮没有说明、收件箱筛选 chip 只有 27px 高、模型下拉不可解释、空聊天页没有“从这里开始”的视觉锚点。 |
| 细节完成度 | **5.0** | 连接器“重新载入”按钮高 32px、标题 26px 顶部对齐导致基线错开；连接器新增行输入框 42px、按钮 32px，底边不齐；目标页当前值/目标值两列右边缘错位；原生 `date/time` 在中文界面里显示 `mm/dd/yyyy`、`05:42 PM`（本机 locale 相关）；CSS 里有 **77 处** 9–11px 字号。 |
| 与顶级产品差距 | **4.5** | 对比 Linear / ChatGPT / Claude / Gemini：缺少同轴的内容与输入框、空的聊天页应垂直居中、密度/字号需要更克制的体系（现在系统字体 + 650 字重无变量字体支撑）、移动端导航缺失。差距不是配色，是**骨架精度与状态设计**。 |
| 第一印象 | **5.0** | 第一眼干净、不廉价、也不吓人；但紧接着是“这页是不是没加载完？”——大面积空、欢迎卡贴顶、输入框和正文不对齐、没有人和品牌温度。会用，但不会觉得好看，也不会截图分享。 |

**合计：52.5 / 100。**

---

## 最刺眼的 10 个具体问题（按严重程度）

### 1. 手机端丢掉 8 个页面入口（P0，功能级）
- **截图现象**：390 宽没有底部导航；顶栏只有 44px 汉堡、"MioAgent · 空闲中"、44px 更多。打开汉堡抽屉，只有 会话/用户/连接器/设置/搜索/新建会话；技能、已排定、媒体库、目标、灵感、收件箱、用量、身份全部找不到。[chat-390-v2.png](.tmp/v39-score/chat-390-v2.png)、[mobile-drawer2.png](.tmp/v39-score/mobile-drawer2.png)
- **代码位置**：`web/js/components/desktop-rail.js:10-24` 的 11 项导航只挂在 `#desktop-rail`；`web/css/v35-layout.css:212-287` 在 `<1024px` 隐藏该栏（768–1023 与 <768 两段）并显示 `.bottom-nav-slot`；但 `web/index.html` 与 `web/js/**` 里**没有** `.bottom-nav` 的 DOM/代码（grep 为 0）；`web/js/components/drawer.js:47-90` 的抽屉只有 conversationSection + moreSection；`web/css/layout.css:189` 的 `.bottom-nav-slot` 是死样式。
- **修复建议**：把 `desktop-rail.js` 的 `TOP` 导出为共享 `NAV_ITEMS`，在 `drawer.js` 的 `drawer-scroll` 最前面渲染一个“页面”分组，逐项调用 `ctx.actions.setView(id)` / `openConnectors()`；或者实现 `bottom-nav-slot`（5 个主入口 + “更多” sheet 列其余 6 个）。两者选其一即可，别保留死类名。
- **预计工作量**：3–5 小时（含 390/768 两个断点回归）。

### 2. 五条左对齐线，输入框和正文各走各的
- **截图现象**：1264 下，侧栏 200、主区 1064。聊天内容 720 宽，x=372；气泡文字 x=391；底部输入框 **1024 宽、x=220**；普通页标题 x=378、面板 x=326；身份页标题 x=418、面板 x=366；连接器标题 x=368、面板 x=316。1440 下更明显：内容 720、输入框 912。顶栏胶囊 x=220、输入框 x=220，中间内容 x=372——“上宽、中窄、下宽”，一眼就觉得没对齐。[chat-1264-v2.png](.tmp/v39-score/chat-1264-v2.png)、[chat-1440.png](.tmp/v39-score/chat-1440.png)
- **代码位置**：`web/js/components/composer.js:367-368` 的根是 `.composer-wrap`，直接挂进 `.composer-slot`；`web/css/v35b.css:7` 只给 `.composer-wrap { position: relative }`，**没有 max-width**；`web/css/layout.css:183` 和 `web/css/v35-skin.css:207` 明明写了 `.composer-inner { max-width: var(--content-max) }`，但 DOM 里没有这个节点。页面宽度：`v35c.css:15` 860、`v37e.css:8` 780、`v38-profiles.css:8` 760、`v39-connectors.css:8` 880；`v35-skin.css:157` 的内容上限是 720。
- **修复建议**：统一一个 720 内容轴，页面外壳按“720 + 两侧 24 padding = 768”处理；或给每页加统一的 `.v35-page__inner`。同时把 composer 宽度收进 720。见“只改 3 处”第 1 条代码。
- **预计工作量**：2–4 小时（主要是回归各页表单宽度）。

### 3. 空聊天页的 520px 空白，像加载失败
- **截图现象**：1264×900：欢迎语文字 y=102–156，建议卡 y=223–279，最后一行说明 y=295–313，输入框从 y=831 开始。中间 **518px 无任何内容**，没有插画、快捷任务、提示或品牌元素。390×844 同样有约 340px 空白。空态整体贴顶，而窗口很高。[chat-1264-v2.png](.tmp/v39-score/chat-1264-v2.png)、[chat-390-v2.png](.tmp/v39-score/chat-390-v2.png)
- **代码位置**：`web/css/layout.css:149-167` 的 `.chat-scroll` 只有普通块级流，`.chat-inner { margin: 0 auto }` 只做水平居中；`web/js/components/welcome-view.js` 没有空态专属布局 class；`web/js/app.js` 也没有给 chat 容器加 `is-empty`。
- **修复建议**：`.chat-scroll { display:flex; flex-direction:column }`，`.chat-inner { flex:0 0 auto; margin-top:auto; margin-bottom:auto }`，或在 app.js 里根据 `state.messages.length === 0` 给 `#chat-view` 加 `.is-empty`，只对空态居中。清掉首屏里那句旅游防御文案，换成 2–3 个跨场景的真实任务示例。
- **预计工作量**：1–2 小时（CSS 10 行 + 文案）。

### 4. 一边自称“12px 字号下限”，一边在用 9–11px
- **截图现象**：用量页柱图日期（10px×15 个文本节点）、柱值（10px）、总计卡标签（11px）、说明小字（11px）是全站最小的字；390 下更小。自动扫描 10 个页面，只有用量页实际渲染了低于 12px 的文字，但 CSS 里远不止这一处。
- **代码位置**：`web/css/v35-skin.css:11` 注释写“12px floor”；`web/css/v37d.css:118`（`.usage-bar__value` 10px）、`:149`（`.usage-bar__label` 10px）、`:205`（`.usage-total__label` 11px）；全站 CSS 共 **77 处** `font-size: 9/9.5/10/10.5/11px`（9px×7、9.5px×12、10px×25、10.5px×9、11px×24），集中在 `components.css`、`drawer.css`、`v32.css`、`v31.css`。
- **修复建议**：把文字下限真正定为 12px：优先收拢到 `--text-2xs/--text-xs` 两个 token；用量图日期改为 12px，只在 14 天里隔一天标，或改成 hover tooltip；柱值保留在顶端 12px。工具徽标这类“非内容”标签如果必须小，统一 11px 并且只用于装饰。
- **预计工作量**：2–3 小时。

### 5. 卡片和图表对比度低，像渲染坏了
- **截图现象**：主区 #faf9f7、侧栏 #f4f2ef，白卡 #ffffff，靠 1px #efede9/#e7e4de 描边区分；缩到正常视距时卡片边缘几乎看不见。用量页 14 天柱图只有最右一根蓝柱，其余填充 #cfe3fb 在白底上几乎消失，又无 Y 轴/网格，第一眼以为是加载失败。[usage-1264-v2.png](.tmp/v39-score/usage-1264-v2.png)、[usage-390-v2.png](.tmp/v39-score/usage-390-v2.png)
- **代码位置**：`web/css/v35-skin.css:18-29`（`--color-bg`、`--color-border`、`--color-border-subtle`）；`:116` 的 `--shadow-1` 只有 0 1px 2px；`web/css/v37d.css:136-146` 的 `.usage-bar__fill` 使用 `--color-accent-line`；`web/css/v39-connectors.css:51` 还在用不存在的 `--green-strong` 的 fallback 颜色。
- **修复建议**：卡片描边换 `--color-border-strong`（#d6d2ca）或 `--color-border`，主卡片加 `--shadow-2`；柱图非今日柱改 **#3b8ff0**（对白 3.30:1）或直接 30% 透明蓝；给图表加一条 0 基线/最大值说明即可。白 vs 画布对比 1.05:1 是刻意的“暖纸”取向，但描边必须补足视觉分离。
- **预计工作量**：1–2 小时（CSS 变量级改动）。

### 6. 输入区模型名被截断，三个圆钮两种语言
- **截图现象**：1264 下模型下拉显示 “DeepSeek-V4.1-Fla”（无省略号，箭头紧跟），390 下拉仅 110px 宽，显示 “DeepSee”；同一行里回形针、麦克风是白底描边，加号是米灰实心，发送是灰底禁用态——四个圆形控件四种处理。[chat-1264-v2.png](.tmp/v39-score/chat-1264-v2.png)
- **代码位置**：`web/css/v35b.css:54-56` 的 `.composer__model, .composer__model-select { max-width:150px }`；`web/js/components/composer.js:367` 把 attach/voice/plus/mode/input/model/send 全塞在一行；三个按钮类名不同：`composer__tool-btn`（白底，`v35-skin.css:1269`）、`composer__plus`（surface-2 实心，`v35-skin.css:1252`）。
- **修复建议**：模型选择移到“更多”菜单或独立的小弹层，输入框只显示短名（DeepSeek V4.1）；若保留 select，用简写 label 并保证 24px 尾留白。四个圆钮统一成一种：要么全白描边，要么全无描边浅底；发送按钮的禁用/可发送只靠颜色，不要同时改形状。
- **预计工作量**：1–2 小时（含模型名映射）。

### 7. 空状态卡片过大、图标重复、每个页面首屏都被截一半
- **截图现象**：技能页“我的技能”空态卡约 300px 高，只有一个 48px 图标 + 两行字，卡片右半全空；页头又有同风格的 40px 图标，两个图标框互相打架。目标/身份/媒体库的空态或底部模块在 900 高视口只剩半张卡；技能/已排定/目标的“新增表单”都常驻在页面上方，导致空态永远是次要信息。[skills-1264-v2.png](.tmp/v39-score/skills-1264-v2.png)、[goals-1264-v2.png](.tmp/v39-score/goals-1264-v2.png)、[identity-1264-v2.png](.tmp/v39-score/identity-1264-v2.png)
- **代码位置**：`web/css/v35-skin.css:599-650`（empty-state 40px padding、48px 图标框）、`web/css/v35c.css:263`（`.v35-empty` 22px 12px padding）；`web/css/v35c.css:97-105`（v35-item 默认 surface-2 底）与上方 `.v35-panel` 的白底嵌套。
- **修复建议**：统一空态组件为 120–160px 高的紧凑块：32px 线性图标（不要外框）+ 一行标题 + 一个主按钮；新增表单改成“新增 X”按钮打开的 sheet（与技能/目标文案对齐），默认不占首屏。这样列表/空态成为主角，表单不再把内容顶出视口。
- **预计工作量**：2–3 小时（各页 JS 结构改动 + 空态样式）。

### 8. 重复语义、命名冲突、繁简混排
- **截图现象**：收件箱每条通知同时显示“任务完成”药丸、蓝色粗体“任务已完成”标题、一个游离蓝点，三重表达同一件事；`会话 conv-con…` 是无意义 ID 截断。[inbox-1264-v2.png](.tmp/v39-score/inbox-1264-v2.png)；侧栏写“灵感”、页面标题写“想法”；连接器页同时有“内建 · 所有账号”和“瀏覽器 MCP（本機）/本機 stdio MCP 伺服器/所有帳號預設可用”繁体。[connectors-1264-v2.png](.tmp/v39-score/connectors-1264-v2.png)
- **代码位置**：`web/js/components/inbox-page.js:13`、`:198-207`（kind badge + title + unread dot + conv preview）；`web/js/components/desktop-rail.js:17` 用“灵感”，`web/js/components/ideas-page.js:172` 用“想法”；繁体来自 gateway：`mirror-gateway/connectors/store.js:25-28`。
- **修复建议**：每条通知只保留“图标 + 一行标题 + 时间”三层；状态用图标色表示，去掉蓝点或去掉“任务完成”徽标其中一个；会话 ID 用会话标题/首条消息摘要替代，或干脆不显示；命名统一以产品词表为准；把 gateway 两条内置描述改为简体（或整个项目统一 zh-Hans 字符串）。
- **预计工作量**：1–2 小时。

### 9. 导航信息架构平铺 11 项；1440 右栏 20% 宽度在重复品牌/状态
- **截图现象**：左栏 11 个等权入口（聊天、搜索、连接器、技能、已排定、媒体库、目标、灵感、收件箱、用量、身份）+ 新建会话 + 会话列表 + 账号/设置，没有分组、没有“常用/更多”层级；且“搜索/新建会话”在顶栏/抽屉重复。1440 三栏里右栏 280px（占 19.4%）只有 MioAgent logo、空闲中、四个工具图标、“暂时没有项目”，与左栏/顶栏的 MioAgent、空闲中、活动、新建会话语义重复。[chat-1440.png](.tmp/v39-score/chat-1440.png)
- **代码位置**：`web/js/components/desktop-rail.js:10-24`（单一 `TOP` 数组平铺）；`web/css/v35-layout.css` 的 `@media (min-width:1440px) { :root { --activity-w:280px } }`；右栏内容来自 app.js 的 activity page（MioAgent 空闲中 + 暂时没有项目 + 从主对话开始）。
- **修复建议**：导航分成“对话 / 工作 / 个人 / 系统”四组，默认只显示常用项，其余收进“更多”；搜索与新建会话收回顶栏，不在左栏重复。右栏空态默认折叠（`activity-hidden`），或改成真正的“最近任务/正在运行”列表；去掉 logo 与空闲中，避免重复。
- **预计工作量**：3–6 小时（IA 调整 + 1440 回归）。

### 10. 表单和控件像素级错位；原生日期/时间语言不统一
- **截图现象**：连接器新增行：输入框高 42px、按钮高 32px，底边不齐；“重新载入”按钮高 32px 与 20px 标题（行高 26px）顶对齐，基线明显错开；目标页“当前值/目标值”两列右边缘与上方整行输入框错几像素；已排定“重复/时间”两列不等宽；中文界面出现 `mm/dd/yyyy`、`05:42 PM`（本机 locale 下）。[scheduled-1264-v2.png](.tmp/v39-score/scheduled-1264-v2.png)、[goals-1264-v2.png](.tmp/v39-score/goals-1264-v2.png)、[connectors-1264-v2.png](.tmp/v39-score/connectors-1264-v2.png)
- **代码位置**：`web/css/v35c.css:201-205` 的 `.v35-form__row` 用 `flex: 1 1 140px`，没有等分；`web/css/v39-connectors.css:12-20` 的 `.connector-add input` 各自 flex-basis；`web/js/components/connectors-page.js:174` 直接并排 input + button；`web/js/components/scheduled-page.js:114/119`、`goals-page.js:131` 用原生 `time/date` 且没设 locale 样式；`.v35-page__head` 与按钮没有统一 align-items。
- **修复建议**：表单统一 2 列 `grid-template-columns: repeat(2, minmax(0,1fr))`，输入/下拉/按钮统一 36px 高；`.v35-form__row` 改 grid；`connector-add` 改 `display:grid; grid-template-columns: 1fr 2fr auto; align-items:center`，按钮同高；把页头按钮 alignment 与标题基线对齐。日期时间：统一换成自绘/本地化 placeholder，或在 `html lang=zh-CN` 下确认浏览器本地化；不要出现英文占位。
- **预计工作量**：2–3 小时。

---

## 如果只能改 3 处

### 第 1 处：统一 720 内容轴 + 空聊天垂直居中（收益最大，CSS 级）
目标：让“标题/卡片/正文/输入框”在同一条 x 轴上，同时消灭首屏 520px 的“未加载感”。

在 `web/css/v35-skin.css` 末尾追加（或在 `v35-layout.css` 的对应断点统一改）：
```css
:root { --page-max: calc(var(--content-max) + 48px); } /* 720 + 两侧 24px */

/* 页面：去掉 860/780/880 三套宽度，内容与 chat-inner 同轴 */
.v35-page { max-width: var(--page-max); }
.v37e-page, .v38-profiles.v35-page, .v39-connectors.v35-page { max-width: var(--page-max); }

/* 输入框：composer-wrap 不要顶满 1064 */
.composer-wrap { width: 100%; max-width: var(--content-max); margin-inline: auto; }

/* 空聊天：让 welcome 在 scroll 区垂直居中（有消息时 auto margin 自动变 0） */
.chat-scroll { display: flex; flex-direction: column; }
.chat-inner { flex: 0 0 auto; margin-top: auto; margin-bottom: auto; }
```
若担心居中影响有消息状态，可在 `web/js/app.js` 的渲染分支给 `#chat-view` 加 `.is-empty`（`state.messages.length === 0 && state.tasks.length === 0`），只对 `.is-empty .chat-inner` 应用 `margin-block:auto`。**预计 2–3 小时。**

### 第 2 处：手机端补回 8 个页面的入口（否则一半产品在手机上不存在）
在 `web/js/components/desktop-rail.js` 把 `TOP` 导出为 `NAV_ITEMS`；在 `web/js/components/drawer.js` 的 `conversationSection` 之前插入：
```js
const pagesSection = el('section', { class: 'drawer-section' },
  el('div', { class: 'drawer-section__title', text: '页面' }),
  el('div', { class: 'drawer-nav' },
    ...NAV_ITEMS.map((item) => el('button', {
      class: 'drawer-nav__row',
      type: 'button',
      attrs: { 'aria-label': item.tip },
      on: { click: () => { ctx.actions.setView?.(item.id); ctx.actions.closeDrawer?.(); } },
    }, svgIcon(item.icon, 17), el('span', { text: item.tip })))),
);
```
并把 `pagesSection` 放进 `document.querySelector('.drawer-scroll')` 的最前面；`连接器` 映射到 `ctx.actions.openConnectors()`，`搜索` 映射到 `ctx.actions.openDrawerSearch()`。样式只需 8 行（复用 `.drawer-more-row`）。**不要**再保留 `.bottom-nav-slot` 的死 CSS——要么真做底部导航，要么删掉。**预计 3–4 小时。**

### 第 3 处：视觉底线：字号 ≥12px + 把对比度补到能看见
只改 CSS，不动结构：
```css
/* 用量图 10px 小字抬到 12px（web/css/v37d.css） */
.usage-bar__value, .usage-bar__label,
.usage-total__label, .usage-totals__note { font-size: 12px; }
.usage-bar__fill { background: #3b8ff0; }     /* 对白 3.30:1，不再用 1.31:1 的 cfe3fb */
.usage-bar.is-today .usage-bar__fill { background: var(--color-accent); }

/* 卡片边界（web/css/v35-skin.css） */
.v35-panel, .welcome__greeting, .welcome__chip, .activity-card {
  border-color: var(--color-border);           /* #e7e4de，较 #efede9 更可辨 */
  box-shadow: var(--shadow-1);
}
```
再 grep 掉 `components.css`/`drawer.css`/`v32.css` 中所有 9–11px 的**文字**字号（工具徽标可用 11px，但仅限非正文）。**预计 2–3 小时。**

> 如果三处必须再砍一刀：优先做第 1 处 + 第 2 处。它们分别解决“看起来很丑”和“手机上找不到功能”，都是结构性的；第 3 处是观感加分的性价比项。

---

## 一句话结论

**“能用但丑”，不是“没法看”**：配色克制、骨架统一、无横向溢出，但五条左对齐线、520px 首屏空洞、9–11px 小字、低对比卡片和手机端 8 个页面无入口，把它按在了 52.5 分——像一套干净但没做完的半成品，而不是一个打磨完成的产品界面。

---

### 附：评审产物
- 10 页 × 2 视口干净截图：`.tmp/v39-score/*-1264-v2.png`、`.tmp/v39-score/*-390-v2.png`
- 1440 三栏抽查：`.tmp/v39-score/chat-1440.png`、`goals-1440.png`
- 原始几何/对比度数据：`.tmp/v39-score/metrics.json`、`measure.json`
- 只读确认：本评审未修改 `web/`、`mirror-gateway/` 下任何文件；唯一写入工作区的交付文件是本文件；临时截图与测量脚本仅放在 `.tmp/v39-score/`。
