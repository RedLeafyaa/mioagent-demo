# SEARCH-RESEARCH.md — 「搜索」页现状、竞品与改造建议（v74）

> 调研日期：2026-12-19（Asia/Singapore）
> 作者：v74-search（子代理）
> 工作区：`/home/aoi/bishe/dockerdemo/`
> 方法：只读产品代码（`grep` / `sed` / `read`），**未启动应用、未登录任何站点、未改任何产品代码 / 测试 / 配置**。竞品资料优先官方文档；`web_search` 无可用凭据，`web_fetch` 对 OpenAI / Claude 帮助页可用，对 Google / Perplexity 帮助页失败。
> 证据等级：**[A]** 官方文档 / 官方源码（本轮抓取）；**[B]** 本地一手观察，或官方文档但本轮未重抓；**[C]** 本轮未核实，仅作问题线索，不作为契约依据。
> 行号说明：调研期间 `web/js/app.js` / `web/index.html` / `mirror-gateway/server.js` / `mirror-gateway/knowledge/store.js` 正被并行 v74 任务修改（shell / timeline / activity / 其他）；本文行号取自撰写时快照，若漂移以函数名与代码片段为准。搜索相关行为（无 `search` 页面、`openDrawerSearch`、keydown 仅 Esc）在撰写时未变。

---

## 0. 结论先行

**一句话：现在左栏的「搜索」不是一个搜索页，而是「打开左侧抽屉并聚焦会话标题过滤框」的快捷键；抽屉里又原样放了一遍左栏的页面导航、会话列表、设置和新建会话，所以用户看到「左边一个右边一个一模一样的东西」。它既不搜聊天消息，也不搜资料，更不联网；真正的资料 / 历史答案搜索在「媒体库」页里。**

- **建议：选 B —— 合并进顶部全局搜索（⌘K 命令面板）**，同时做「抽屉去重」清理；不新增第 12 个页面，不把联网搜索塞进这个入口。
- **工作量：约 4.5–7 人日（M）**。MVP 不需要改后端；会话搜索扫 `localStorage` 快照，资料搜索复用现有 `/api/mirror/knowledge/search`。
- **用户原话 → 代码事实：**

| 用户原话 | 代码事实 |
|---|---|
| 「左边一个右边一个一模一样的东西」 | 左栏 `TOP` 与抽屉「页面」分区都来自同一个 `NAV_ITEMS`；左栏会话列表与抽屉会话列表都读 `state.conversations`（`desktop-rail.js:10-21`、`drawer.js:48-76`、`drawer.js:78-85`、`desktop-rail.js:80-82`）。桌面 ≥1024 时左栏仍可见，抽屉只在 `#app` 内左滑，于是两列导航并排出现（`drawer.css:29-58`、`v35-layout.css:93-99`、`v35-layout.css:201-212`）。 |
| 「还有个设置」 | 左栏底部齿轮（`desktop-rail.js:27`）、抽屉页脚齿轮（`drawer.js:127-135`）、头部「更多」菜单里的「设置」（`app.js:3988`）三处入口。 |
| 「还有个添加新的会话」 | 左栏 `NEW`（`desktop-rail.js:26`）、桌面头部 `newPill`（`muse-header.js:144-151`）、抽屉页脚 `newBtn`（`drawer.js:155-164`）、输入框「+」菜单里的「新建会话」（`app.js:4049`）四处入口。 |
| 「搜索页」 | `pages` 注册表里**没有** `search`（`app.js:1074-1085`）；左栏 `搜索` 的 action 是 `openDrawerSearch`，不是 `setView`（`desktop-rail.js:11`）。`setView('search')` 会被 `if (!pages[view]) return` 直接丢弃（`app.js:3806-3813`）。 |

---

## 1. 现状：这个「搜索」到底是什么

### 1.1 一次点击的完整链路

```
左栏 rail 点击「搜索」
  → desktop-rail.js:11  action: 'openDrawerSearch'
  → app.js:5339-5342   updateUi({ drawerOpen: true }) + setTimeout(drawer.focusSearch, 0)
  → drawer.js:200-218  打开抽屉，自动聚焦「搜索会话」input
  → drawer.js:317-320  按 state.conversations[i].title 做 toLowerCase().includes(query)
```

- 抽屉是**左侧滑入的整块菜单**，不是页面：`drawer.css:29-58` 的 `.drawer-panel` 为 `position:absolute; left:0; width:min(86%,360px); transform:translateX(-105%)`；打开时 `translateX(0)`。
- 桌面端 `>=1024px` 左栏是真实网格列（`v35-layout.css:93-99`、`v35-layout.css:156-163`），抽屉只在 `#app` 内覆盖聊天区，所以**左栏和抽屉会同时可见**——这就是「左边一个右边一个」的来源。
- `aria-current` 永远不会落到「搜索」上：左栏和抽屉都按 `state.view` 高亮（`desktop-rail.js:155-160`、`drawer.js:277-284`），而 `state.view` 永远不可能是 `'search'`。它是一个动作，不是页面。

### 1.2 抽屉里到底有什么

`drawer.js` 从下到上（实际 DOM 顺序）渲染：

1. **头部**：头像 + `MioAgent` 名称按钮（`drawer.js:9-28`）。
2. **搜索框**：`placeholder="搜索会话"`，`aria-label="搜索会话"`（`drawer.js:34-44`）。
3. **「页面」分区**：遍历 `NAV_ITEMS`，11 个入口（聊天 / 搜索 / 连接器 / 技能 / 已排定 / 媒体库 / 目标 / 灵感 / 收件箱 / 用量 / 身份），与左栏 `TOP` 完全同源（`drawer.js:48-76`）。
4. **「会话」分区**：主会话 + 子会话列表，带删除按钮（`drawer.js:78-85`、`drawer.js:228-286`）。
5. **「更多」分区**：用户 / 连接器 / 连接器状态卡（local-chrome、Docker、DSH、Sessions）（`drawer.js:87-125`）。
6. **页脚**：设置、搜索、新建会话三个按钮（`drawer.js:127-180`）。

也就是说，抽屉是「移动端全功能导航 + 会话列表 + 连接器状态 + 设置 + 新建会话」的合集；搜索只是其中最上面的一个输入框。桌面端打开它时，左栏已经提供了同样的导航、会话列表、设置和新建会话。

### 1.3 重复清单

| 能力 | 左栏 rail | 抽屉 | 桌面头部 | 其他 |
|---|---|---|---|---|
| 页面导航（11 项） | ✅ `TOP` | ✅ 同 `NAV_ITEMS` | — | — |
| 会话列表 | ✅ `state.conversations` | ✅ 同 `state.conversations` | — | 头部标题 pill 打开抽屉 |
| 搜索 | ✅ 图标 → 打开抽屉 | ✅ 输入框 + 页脚搜索按钮 | — | — |
| 设置 | ✅ 底部齿轮 | ✅ 页脚齿轮 | — | 「更多」菜单也有 |
| 新建会话 | ✅ `NEW` | ✅ 页脚按钮 | ✅ `newPill` | 输入框「+」菜单也有 |
| 切换用户 | ✅ 底部账号 | ✅ 「更多」用户行 | — | 「更多」菜单也有 |
| 连接器 | ✅ 页面入口 | ✅ 页面 + 「更多」 | — | — |

> 结论：抽屉与左栏在桌面端是**同一套 IA 的两份渲染**；在移动端（`<1024px` 左栏隐藏）抽屉才是必要的导航载体。问题不是「抽屉存在」，而是**「搜索」这个入口把用户带进了整块抽屉**。

### 1.4 搜索能力边界（它到底能搜什么）

| 能力 | 现状 | 证据 |
|---|---|---|
| 搜会话标题 | ✅ 大小写不敏感子串 | `drawer.js:317-320` |
| 搜会话消息正文 | ❌ 不搜 | 只读 `item.title`；消息在 `state.messages` / `localStorage` 快照里 |
| 搜资料 / 历史答案 | ❌ 不搜 | 资料搜索在 `library-page.js` |
| 联网搜索 | ❌ 不搜 | 联网搜索在聊天里由 agent 工具完成 |
| 结果片段 / 高亮 / 来源 | ❌ 没有 | 只有标题列表过滤 |
| 空结果提示 | ✅「没有符合的会话。」 | `drawer.js:328-334` |
| 快捷键 | ❌ 只有 Esc 关闭抽屉 | `app.js:5891-5899` 只处理 Escape；无 Ctrl/Cmd+K |
| 独立 URL / 可分享 | ❌ 不是 view，没有路由 | `app.js:1074-1085` |

**两个额外发现：**

1. **会话标题本身只有首条消息的前 12 个字**（`app.js:618-630` 的 `makeConversationTitle`）。因此「搜标题」实际只覆盖每个会话第一句话的开头 12 字，后面几百条消息完全搜不到。
2. **抽屉内点「搜索」会关闭抽屉**：`drawer.js:56-61` 先 `openDrawerSearch()`，紧接着 `closeDrawer()`；`openDrawerSearch` 的 `setTimeout` 再对已隐藏的输入框 `focus()`。净效果是「点了搜索，抽屉关了」。这是当前搜索入口最直接的坏体验之一。

### 1.5 和聊天、媒体库（知识搜索）的区别

| 入口 | 数据源 | 后端 | 用户能做什么 | 不能做什么 |
|---|---|---|---|---|
| **左栏「搜索」** | 当前用户会话列表（标题） | 无，纯前端 `state.conversations` | 按标题过滤、切换会话 | 搜消息正文、搜资料、联网 |
| **聊天** | 当前会话消息 / 任务 / 工具 | gateway + DSH | 向 agent 提问，agent 可 `browser_search` / `web_search`；相关历史资料会被自动注入并在回答上方显示「参考资料」chips | 主动搜索所有历史会话；主动按关键词搜资料（没有用户侧搜索 UI） |
| **媒体库** | `library` 条目（文档 / 文件 / 截图 / 风格）+ 工作区文本文件 | `POST /api/mirror/knowledge/search`、`GET /api/mirror/knowledge/read` | 搜「我的资料 / 历史答案」，看片段、来源类型、会话 id、「查看原文」 | 搜聊天消息正文；按会话标题找会话 |
| **agent 知识工具** | 同媒体库的 `KnowledgeStore` | `/internal/knowledge/search`、`/internal/knowledge/read` | agent 在任务中检索资料、读原文 | 用户没有直接入口 |

关键事实：

- `KnowledgeStore` 的索引范围是 **① `libraryStore.list(ctx)` 中带 `text` 的条目** + **② 用户工作区里的文本文件**（`mirror-gateway/knowledge/store.js:1-25`、`store.js:748-782`）。它**不索引聊天消息**。
- 但每次任务结束，最终回答会以 `kind:'document'` 存进媒体库（`mirror-gateway/server.js:2972-2987`），所以知识搜索能搜到「历史答案」；**用户自己发的消息**和中间回答不在索引里。
- 聊天里出现的「参考资料」chips 是 `knowledge.applied` 注入结果的展示（`chat-stream.js:96-170`），不是用户发起的搜索。
- 媒体库页的搜索框（`library-page.js:136-181`）调用 `api.searchKnowledge`（`api-client.js:432-437`），结果行展示标题、来源类型、会话 id、片段和「查看原文」（`library-page.js:326-390`）；清空搜索恢复媒体库列表（`library-page.js:405-460`）。
- 因此：**「找历史答案 / 资料」已经有真实能力，只是藏在媒体库页；「找历史会话」只有标题过滤；「联网搜索」在聊天里。左栏「搜索」三者都不完整，却占了一个一级入口。**

### 1.6 为什么它让人觉得「鸡肋」

1. **名不副实**：叫「搜索」，实际是「打开菜单 + 标题过滤」。用户期望的是搜聊天内容、搜资料、搜命令，得到的却是一个菜单。
2. **视觉重复**：桌面端左栏 + 抽屉两套导航并排，设置 / 新建会话 / 会话列表都出现两次以上；搜索页本应「只做搜索」，却把整个抽屉的 chrome 都带了出来。
3. **能力错位**：真正的知识搜索在媒体库；联网搜索在聊天；用户为了「搜索」点进左栏，反而离目标更远。
4. **没有键盘入口**：同类产品普遍支持 Ctrl/Cmd+K；本应用只有 Esc，且 Esc 只关抽屉。
5. **有一个明显的点击 bug**：抽屉内点「搜索」会关抽屉。

---

## 2. 竞品：同类产品的「搜索」入口分别在解决什么

### 2.1 ChatGPT：把「找我的内容」和「联网搜索」明确分开

- **侧栏 Search（找我的内容）**：官方帮助页明确写「Sidebar search finds your existing content. It does not search the web.」；可搜 **chats、projects、images、files**，并可按 **All / Chats / Images / Documents / Projects** 筛选；网页端快捷键 **Ctrl+K / Cmd+K**；搜索匹配**会话标题或消息**；归档会话可搜，删除的不可搜；锁定会话不进入普通搜索。选中结果打开对应的会话 / 项目 / 图片 / 文档 / 文件夹。[A] <https://help.openai.com/en/articles/10056348-chatgpt-search-chats>
- **Web search（联网搜索）**：是**对话输入框里的能力**，不是侧栏搜索页。网页端在输入框 `+` 菜单选 **Web search**，或输入 `@` 选择；回答带引用，`•••` → **View sources** 可看来源；官方同样明确「Web search is different from sidebar search」。[A] <https://help.openai.com/en/articles/9237897-chatgpt-search>
- **交互要点**：搜索是一个**覆盖层 / 侧栏入口**（不是独立页面），有范围筛选和结果类型；结果直接跳到原会话或文件；联网搜索留在对话里，两者不混。

### 2.2 Claude：UI 找会话 + 模型侧检索历史 + 联网搜索，三层分开

- **让模型检索历史会话**：官方帮助页说明，可以直接让 Claude 搜索以前的对话（例如「What did we discuss about [topic]?」），使用 **RAG**，在对话里表现为**工具调用**；引用历史会话时会给出**指向原会话的引用**；范围是「项目外的所有会话」或「单个项目内的会话」；有 **Settings → Search and reference chats** 开关；**incognito 会话不参与**；还有独立的 **memory**（按主题保存、可审阅/编辑/关闭）。[A] <https://support.claude.com/en/articles/11817273-using-claude-s-chat-search-and-memory>
- **UI 找会话**：Claude 的侧栏 / 最近会话 / 资料库（Library）用于找到历史会话与 artifacts；本轮没有抓到一个专门描述「侧栏搜索 UI」的官方页，因此这里只把它作为**交互参考**，不把具体快捷键/筛选写死。[B/C]
- **联网搜索**：是对话内的 web search 开关/能力，与「找历史」不是同一个入口。[B]
- **交互要点**：把「找会话」（UI）与「让模型用历史上下文」（工具）分开；历史检索是**可关闭、可见（tool call）、可追溯（引用）**的；项目边界明确。

### 2.3 Gemini（本轮未抓到官方帮助页，[C]）

- 已知交互：Gemini 网页/移动端的侧栏提供 **Search chats / 最近会话** 入口，用于按标题或内容找历史会话；主输入框里的「搜索网页」/联网能力是**对话内的工具**，与找历史会话分开；Gems 是自定义助手，NotebookLM 是独立的产品。
- 证据等级：[C]。本轮 `web_fetch` 对 `support.google.com/gemini` 连续失败（代理无凭据 / fetch failed），因此**不作为契约依据**，仅用于说明「找历史会话」和「联网搜索」是两件事这一行业共识。

### 2.4 Perplexity（本轮未抓到官方帮助页，[C]）

- 已知交互：Perplexity 是**搜索优先**的产品——首页就是一个「Ask anything」搜索框，Web / Deep Research 等模式是核心；历史会话在侧栏的 **Threads / History**；**Spaces** 用来组织集合、文件与指令；**Library** 管理上传文件。
- 它的「搜索」入口解决的是**联网搜索**，不是「找历史会话」；找历史是侧栏的次级入口。
- 证据等级：[C]。本轮 `web_fetch` 对 `help.perplexity.ai` 与官网失败，未重新核实细节。

### 2.5 Meta Muse（本仓库复刻对象；本地一手观察，[B]）

- 2026-12-18 在 `muse.ai` 网页版（中文界面）实机观察：左侧窄图标栏（无文字）包含 **聊天、搜索、动态、点子、目标、资源库、设置** 等入口；**资源库（Library）** 左侧子导航另有**搜索框**，下面按「空间 / 文档 / 图片 / 视频 / 播客 / 系统文件」分类。见 `MUSE-RESEARCH.md:171`、`MUSE-RESEARCH.md:203`。
- 这说明参考产品把「搜索」作为**左栏一级入口**保留，同时资料库内也有自己的搜索；本次没有点开 Muse 的搜索入口确认其具体界面，因此**只把它作为「入口应保留」的证据，不推断其搜索范围**。
- 对 MioAgent 的启示：左栏「搜索」本身不是错；错的是点开后变成了整块导航抽屉。

### 2.6 横向对比

| 产品 | 找历史会话 | 联网搜索 | 找我的资料 / 文件 | 入口与交互 | 证据 |
|---|---|---|---|---|---|
| **ChatGPT** | ✅ 侧栏 Search；标题 + 消息；All / Chats / Images / Documents / Projects 筛选；Ctrl/Cmd+K；归档可搜 | ✅ 对话内 `+` → Web search / `@`；引用与来源 | ✅ 同一侧栏可搜 projects / images / documents / files（含连接的 Google Drive） | 侧栏搜索覆盖层 + 筛选；联网在输入框 | [A] |
| **Claude** | ✅ UI 侧栏 / 最近 / Library 找会话；✅ 另可让模型 RAG 检索历史会话（工具调用、引用原会话、可关、项目内限定） | ✅ 对话内 web search | ✅ Projects 知识 / 文件；memory 另算 | 找会话 UI + 模型工具；联网是对话能力 | [A]（RAG）/ [B]（UI） |
| **Gemini** | ✅（已知）侧栏 Search chats / 最近会话 | ✅（已知）对话内联网 | ◐ Gems / 文件；NotebookLM 是独立产品 | 侧栏搜索 + 对话内搜索 | [C] |
| **Perplexity** | ◐ 侧栏 Threads / History | ✅ 核心：搜索框 + 模式（Web / Deep Research 等） | ✅ Spaces（集合 / 文件 / 指令）、Library | 搜索优先首页；历史在侧栏 | [C] |
| **Muse** | ◐ 左栏有「搜索」一级入口（未点开确认行为） | ？本轮未确认 | ✅ 资源库内有搜索框（空间 / 文档 / 图片 / 视频 / 播客 / 系统文件） | 左栏搜索图标 + 资源库搜索框 | [B] 本地一手 |

### 2.7 可以抄的与不该抄的

**可以抄：**

1. **「找我的东西」和「联网搜索」分开**：ChatGPT 官方明确说侧栏搜索不搜网。MioAgent 的「搜索」入口应只解决「找我自己的会话 / 资料 / 页面」，联网留给聊天里的 agent 工具。
2. **搜索是覆盖层 / 侧栏入口，不是独立页面**：ChatGPT、Claude 都把「找会话」放在侧栏/⌘K，而不是加一个页面；这样不会挤占主导航，也不会出现「搜索页里又带一套导航」。
3. **结果带类型、筛选、片段、跳转**：ChatGPT 的 All / Chats / Images / Documents / Projects；结果直接打开原会话或文件。MioAgent 的资料结果已有片段 / 来源 / 查看原文，可以直接复用。
4. **键盘优先**：Ctrl/Cmd+K 打开、↑↓ 选择、Enter 打开、Esc 关闭；本应用目前只有 Esc。
5. **把设置 / 新建会话当作命令，而不是常驻按钮**：用户输入「设置」「新建」时出现，回车执行；不在搜索界面里永久堆一排按钮。

**不该抄：**

1. 不要做「搜索页 + 页内又一套页面导航」——这正是当前的问题。
2. 不要把「联网搜索」塞进这个入口；聊天已经是联网搜索的入口。
3. 不要为了搜索新建第 12 个左栏页面；先做覆盖层，真的需要「查看全部结果」再加页面。
4. 不要照搬 Claude 的「模型自动检索历史」为 UI 搜索；MioAgent 的知识注入 / `knowledge_search` 已经是另一层能力，应保持分工。

---

## 3. 方案对比与建议

### 3.1 三个方案

| 维度 | A. 改造成「搜索我的对话与资料」页面 | **B. 合并进顶部全局搜索（⌘K 命令面板）** | C. 去掉该页，能力并入聊天 / 媒体库 |
|---|---|---|---|
| 解决「左栏 + 抽屉重复」 | ✅ 页面只做搜索 | ✅ 搜索不再打开抽屉；同时清理抽屉重复 | ✅ 入口消失 |
| 找历史会话 | ✅ 页面内结果 | ✅ 覆盖层「会话」区 | ◐ 只在左栏/媒体库有标题过滤，能力弱 |
| 找资料 / 历史答案 | ✅ 页面内结果 | ✅ 覆盖层「资料」区，复用 knowledge API | ✅ 媒体库已有 |
| 找页面 / 操作 | ◐ 可加，但不是重点 | ✅ 命令面板天然支持 | ❌ 分散在左栏/菜单 |
| 键盘 / 速度 | ◐ 页面跳转，较慢 | ✅ ⌘K 随时打开 | — |
| 新增导航负担 | ❌ 第 12 个左栏页面 | ✅ 不加页面 | ✅ 减页面 |
| 工作量 | M–L（约 5.5–9 人日） | **M（约 4.5–7 人日）** | S（约 0.5–1 人日） |
| 风险 | 与媒体库搜索重复、页面内又长 chrome | 需要处理会话扫描性能、移动端入口 | 丢失一级搜索入口；与 Muse 的一级「搜索」不对齐 |
| 可演示性 | 高（页面直观） | **高（⌘K 演示效果好）** | 低（「搜索没了」） |

### 3.2 推荐：B（全局搜索 / 命令面板），并同步清理抽屉

**理由：**

1. **它直接命中用户抱怨的根因**：用户不是讨厌「搜索」，而是讨厌「点搜索出来一整套重复导航 / 设置 / 新建会话」。B 让搜索成为一个**只做搜索的覆盖层**，不再携带抽屉 chrome。
2. **符合行业主模式**：ChatGPT 的侧栏 Search（Ctrl/Cmd+K）、Claude 的 ⌘K、Muse 左栏一级搜索入口，都把「找自己的东西」放在一个轻量、随时可调的入口，而不是独立页面。
3. **不加第 12 个页面**：当前左栏已有 11 个入口；再加一个「搜索」页面会继续稀释导航，且容易出现「搜索页里再带一套导航」的旧问题。
4. **复用已有能力，工作量可控**：资料搜索已有 `/api/mirror/knowledge/search` 和「查看原文」；页面 / 操作是静态清单；会话消息在本地快照里。MVP 不需要改后端。
5. **可以自然演进到 A**：如果之后需要「查看全部结果 / 按时间 / 按类型筛选」的完整结果页，只需在面板底部加「查看全部结果」→ 复用同一个搜索服务；不需要现在就把页面建出来。
6. **命令面板顺带解决「设置 / 新建会话」重复**：它们从常驻按钮变成「输入设置 / 新建」时可执行的命令；既保留可达性，又不占搜索界面的视觉空间。

**为什么不是 A：** A 需要新增页面、页面内筛选、结果列表、跳转、与媒体库搜索的关系处理；而且如果页面复用左栏/抽屉的 chrome，很容易重演「搜索页里又带导航」的问题。A 更适合作为 B 的「查看全部结果」后续阶段。
**为什么不是 C：** 删掉入口会让「找历史会话」只剩左栏/抽屉的标题过滤（而且只能搜首句前 12 字），「找资料」仍藏在媒体库；同时与 Muse 的一级「搜索」入口不对齐。用户的问题是「搜索名不副实」，不是「不该有搜索」。

### 3.3 B 的产品定义

**名称：** 全局搜索 / 命令面板（内部可叫 `search-palette`；界面标题「搜索」）。
**解决的问题：** 找我的会话、找我的资料 / 历史答案、快速跳到页面 / 执行动作。
**不解决的问题：** 联网搜索（留在聊天，由 agent 的 `browser_search` / `web_search` 完成）；不替代媒体库的分类浏览。

**入口：**

- 左栏「搜索」图标：保留，改为打开面板（不再打开抽屉）。
- 桌面头部：增加一个「搜索 ⌘K」pill（放在标题旁或右侧动作区），提示快捷键。
- 键盘：`Ctrl+K`（Windows/Linux）/ `Cmd+K`（macOS）随时打开；`Esc` 关闭。
- 移动端：抽屉「页面」里的「搜索」项（或头部搜索图标）；点击后先关抽屉，再开面板。不要依赖当前不存在的 `bottom-nav-slot`（CSS 有规则，但 `index.html` 没有该节点，JS 也没有实现）。

### 3.4 界面草图（文字描述）

**桌面（≥1024）：**

```
┌──────────────┬───────────────────────────────────────────────┬──────────────┐
│ 左栏 rail    │  聊天 / 当前页面（背景变暗）                   │ 活动面板     │
│  ...         │                                               │              │
│  🔍 搜索     │      ┌─────────────────────────────────┐      │              │
│  ...         │      │ 🔍 搜索会话、资料、页面…    Esc  │      │              │
│              │      │ ┌ 全部 ┐ 会话  资料  页面        │      │              │
│              │      ├─────────────────────────────────┤      │              │
│              │      │ 会话 · 3                        │      │              │
│              │      │  ▸ 标题…「…命中片段…」 2 天前   │      │              │
│              │      │ 资料 · 2                        │      │              │
│              │      │  ▸ [文档] 标题「…片段…」 查看原文│      │              │
│              │      │ 页面 · 2                        │      │              │
│              │      │  ▸ 媒体库   ▸ 新建会话          │      │              │
│              │      └─────────────────────────────────┘      │              │
│              │         ↑↓ 选择  Enter 打开  Esc 关闭          │              │
└──────────────┴───────────────────────────────────────────────┴──────────────┘
```

**移动（<1024）：** 面板变成全屏 / 底部大 sheet；输入框在顶部，范围 tab 横滑，结果纵向列表；返回 / Esc 关闭。移动端入口优先放在抽屉的「搜索」项；不新增底部导航依赖。

**空查询（刚打开）：**

- 顶部：输入框（自动聚焦）+ 范围 tab（全部 / 会话 / 资料 / 页面）。
- 「最近会话」：最近 5 个会话（标题 + 相对时间），点击切换。
- 「快捷操作」：新建会话、设置、媒体库（三个命令，不是常驻在页面里的按钮栏）。

**输入后：**

- 结果按「会话 / 资料 / 页面」分区，每区显示数量；当前 tab 只显示对应区。
- 会话行：类型图标 + 标题 + 命中片段（高亮）+ 相对时间 + 会话类型（主 / 旁聊）。
- 资料行：来源类型（媒体库 / 上传文件 / 工作区文件）+ 标题 + 片段 + 「查看原文」；按 Enter 打开阅读 sheet（或跳媒体库对应结果）。
- 页面 / 操作行：图标 + 名称 + 副说明（如「媒体库 · 浏览我的资料」）；Enter 执行 `setView` / `openSettings` / `newConversation`。
- 底部：`↑↓ 选择 · Enter 打开 · Esc 关闭`。

**状态：**

- 资料搜索中：该区显示「搜索资料中…」占位，会话 / 页面结果先出（不阻塞）。
- 资料接口失败：该区显示「资料搜索失败：…」+ 重试；会话 / 页面结果仍可用。
- 无结果：「没有找到与『…』匹配的会话 / 资料 / 页面」+ 建议（换关键词 / 搜全部）。
- 超长文本：片段截断，不渲染完整消息。

### 3.5 交互细节

1. **打开 / 关闭**：`Ctrl/Cmd+K` 打开；`Esc` 关闭；点击遮罩关闭；关闭后把焦点还给打开前的元素。
2. **键盘**：`↑/↓` 在扁平结果列表里移动；`Enter` 打开当前项；`Tab` / `Shift+Tab` 切范围 tab；`/` 聚焦输入（可选）；`Ctrl/Cmd+K` 再次按下可关闭（可选）。
3. **搜索语义**：
   - 会话：大小写不敏感子串；中文按字符子串即可；命中标题优先，其次消息；会话标题命中权重高于消息片段。
   - 资料：调用 `api.searchKnowledge(q, limit)`，由服务端做 tokenization / BM25；默认 limit 可调到 20；用 `seq` 防过期响应（参考 `library-page.js:405-460` 的 `searchSeq`）。
   - 页面 / 操作：对 label / tip / 关键词做大小写不敏感子串。
   - 空查询不请求知识接口，只显示最近会话 + 快捷操作。
4. **防抖 / 取消**：输入 150–250ms 防抖；资料请求用递增序号丢弃过期响应；组件关闭时不再写 DOM。
5. **跳转**：
   - 会话 → `switchConversation(id)` + `setView('chat')` + 关闭面板；消息命中时给目标消息节点加 `data-message-id`，`scrollIntoView({block:'center'})` 并短暂加 `is-search-hit` 高亮。聊天流目前渲染全部 `state.messages`（`chat-stream.js:2638`），没有虚拟列表，MVP 可直接定位；若以后引入虚拟列表，需要改为按 messageId 定位。
   - 资料 → 复用 `readKnowledge(sourceId, {maxChars:4000, offset:0})`，在 sheet 里显示标题 / 来源 / 原文；或 `setView('library')` 并带上 query。建议优先抽一个共享 reader，避免复制媒体库的 `toggleRead` 逻辑。
   - 页面 / 操作 → 直接执行 action。
6. **无障碍**：`role="dialog"` + `aria-modal="true"`；输入框 `aria-label`；结果列表 `role="listbox"` / 选项 `role="option"` + `aria-selected`；结果数量用 `aria-live="polite"` 播报；焦点 trap；`prefers-reduced-motion` 时不做高亮动画。
7. **安全 / 隐私**：所有文本用 `el()` / `textContent`，不用 `innerHTML`；只读当前用户 / 当前租户的数据；不把查询内容写日志；知识接口沿用现有 identity / tenant 隔离；片段不包含敏感文件（知识索引已跳过敏感文件名）。
8. **性能**：
   - 会话扫描：`state.conversations` 最多 24 个（`limits.js:29`），每个快照最多 200 条消息、单条文本最多 12000 字（`limits.js:13`、`limits.js:23`）。最坏约 24 × 200 × 12000 ≈ 57.6M 字符，不能每次按键都全量扫。建议：打开面板时懒加载并缓存 `[{conversationId,title,messages:[{id,role,text}]}]`；保存 / 删除 / 切换会话时失效；查询时先扫标题，再扫消息；必要时用 `requestIdleCallback` / 分片。
   - 资料搜索：走网络，防抖 + seq；不要每次按键都发请求。
   - 页面 / 操作：静态数组，直接过滤。

### 3.6 数据来源与可行性

| 结果类型 | 数据来源 | 后端改动 | 备注 |
|---|---|---|---|
| 会话 | `state.conversations`（标题）+ `loadConversationState(id)`（消息） | 无 | 会话快照在 `localStorage`，每会话一个 key（`state/conversations.js:26-33`、`:573`、`:596`） |
| 资料 | `api.searchKnowledge(q, limit)` → `/api/mirror/knowledge/search` | 无 | 已覆盖 library 文本 + 工作区文本文件；最终回答已自动入库（`server.js:2972-2987`） |
| 页面 / 操作 | `NAV_ITEMS` + 静态动作表 | 无 | `NAV_ITEMS` 已从 `desktop-rail.js` 导出，抽屉也在复用 |
| 会话消息全文 | 本地快照 | 无（MVP） | 若要多端同步 / 服务端搜索，需新增会话索引（L，不在本轮） |

**注意：** 知识搜索不索引用户消息 / 中间回答；会话搜索扫本地快照，二者合起来才是「搜索我的对话与资料」。如果用户要搜「我去年问过什么」，MVP 能搜到本地快照里的用户消息；如果用户要搜「agent 当时给我的最终答案」，知识搜索能搜到（最终回答已入媒体库）。这两条路径都要在结果里标注来源，避免用户误以为是一个统一的全文索引。

### 3.7 工作量（估算）

| 阶段 | 内容 | 主要文件 | 估时 |
|---|---|---|---|
| P0 面板骨架 | overlay / 键盘 / 范围 tab / 页面与操作 / 最近会话 | 新 `search-palette.js`、`app.js`、`index.html`、新 CSS | 1.5–2 人日 |
| P0 入口与去重 | 左栏改为打开面板；移除抽屉搜索框 / 页脚搜索；修复抽屉内点搜索的 bug；桌面隐藏抽屉重复导航；移动端保留入口 | `desktop-rail.js`、`drawer.js`、`app.js`、CSS | 0.5–1 人日 |
| P1 会话搜索 | 懒加载会话快照、标题 + 消息扫描、片段、跳转 / 高亮 | `search-palette.js`、`chat-stream.js`（加锚点）、`state/conversations.js`（读取辅助） | 1–1.5 人日 |
| P1 资料搜索 | 防抖 + seq、结果行、阅读 sheet（复用 / 抽取 reader）、错误 / 空状态 | `search-palette.js`、`library-page.js`（抽取 reader）、`api-client.js`（无需改） | 1–1.5 人日 |
| P2 移动 / 验收 | 移动入口、a11y、E2E、文档 | `muse-header.js`（可选）、`tests`、`README` | 0.5–1 人日 |
| **合计** | | | **约 4.5–7 人日（M）** |

> 如果选择 A（独立页面），在 B 的基础上加页面外壳、筛选 / 排序、与媒体库搜索的关系处理，约 +1–2 人日；如果要做服务端会话全文索引，另 +2–3 人日（L）。

### 3.8 风险与边界

1. **会话扫描性能**：24 × 200 条上限下，最坏情况较慢；用懒加载缓存 + 分片 + 只在打开面板时构建，避免每次按键全量扫描。若未来会话上限提高，应改为服务端索引。
2. **消息定位**：当前聊天流无虚拟列表，可直接 `scrollIntoView`；若以后改虚拟列表，跳转需按 `messageId` 驱动。MVP 至少做到「切换到会话」，定位是加分项。
3. **资料与媒体库的关系**：媒体库搜索框保留（它是资料库内的浏览 / 筛选，和全局搜索不是同一层；ChatGPT 也同时有 Library 管理和侧栏搜索）。本轮不要动它，避免范围膨胀和 v59 冒烟测试破坏；后续可把它改成「查看全部资料结果」的深链。
4. **抽屉的移动端职责**：`<1024px` 左栏隐藏，抽屉仍是移动端唯一导航；**不能把抽屉整个删掉**。只清理桌面端重复的页面导航 / 设置 / 新建会话，并移除抽屉里的搜索输入。
5. **`bottom-nav-slot` 是空壳**：CSS 有规则（`v35-layout.css`），但 `index.html` 没有该节点，JS 也没有实现；移动端入口不要依赖它，先用抽屉「搜索」项。
6. **测试**：现有 `tests` 没有针对抽屉搜索 / `openDrawerSearch` 的断言（`grep` 无命中）；`v59-ui-smoke.mjs` 检查的是媒体库搜索框（`input[placeholder="搜索我的资料/历史答案"]`），本轮保留媒体库搜索即可不破坏它。需要新增 E2E 覆盖面板。
7. **命名混淆**：`openDrawerSearch` 目前被左栏和抽屉共用；改为 `openSearchPalette` 后，记得删除旧 action 的调用，避免死代码。
8. **不要顺手改的范围**：不改 `mirror-gateway/**`、`tests/**`（本轮只读）；不在搜索面板里做联网搜索；不做跨用户搜索；不把设置 / 新建会话继续堆成常驻按钮。

---

## 4. 实施清单

### P0 — 最小可用（面板 + 入口 + 去重）

- [ ] **新建 `web/js/components/search-palette.js`**（或 `command-palette.js`）：
  - 导出 `createSearchPalette(ctx)`，返回 `{ el, open(query?), close(), isOpen(), update(state) }`。
  - 结构：backdrop + dialog；输入框；范围 tab（全部 / 会话 / 资料 / 页面）；结果区；底部键盘提示。
  - 实现空查询的「最近会话 + 快捷操作」。
  - 实现 `Ctrl/Cmd+K`、`Esc`、`↑/↓`、`Enter`、`Tab` 范围切换；焦点 trap 与归还。
  - 结果文本全部走 `el()` / `textContent`；命中高亮用 `<mark>` + 文本节点，不用 `innerHTML`。
- [ ] **`web/index.html`**：增加挂载点（如 `<div id="search-slot"></div>`）或由 `app.js` 追加到 `document.body`；保持现有 `#sheet-slot` / `#drawer-slot` 结构不变。
- [ ] **`web/js/app.js`**：
  - 引入并创建 palette；在 `dom` 中加入挂载点。
  - 新增 `openSearchPalette(query?)`、`closeSearchPalette()`；`ctx.actions` 暴露。
  - 全局 `keydown` 增加 `Ctrl/Cmd+K`（注意 `event.metaKey || event.ctrlKey`、`event.key.toLowerCase() === 'k'`、`preventDefault()`）；已有 Escape 逻辑保持。
  - 把 `openDrawerSearch` 的调用点全部替换；确认 `setView('search')` 不会出现。
- [ ] **`web/js/components/desktop-rail.js`**：`search` 项 action 改为 `openSearchPalette`；保留图标与提示「搜索」；`NAV_ITEMS` 不变。
- [ ] **`web/js/components/drawer.js`**：
  - 移除顶部 `搜索会话` 输入框与页脚搜索按钮（`drawer.js:34-44`、`137-153`、`166-180`）。
  - 抽屉「页面」里的搜索项：改为 `ctx.actions.openSearchPalette()`，并且**不要**紧接着 `closeDrawer()`；正确顺序是先 `closeDrawer()` 再 `openSearchPalette()`（或在 palette 的 `open()` 中统一关抽屉）。
  - 桌面端（≥1024）隐藏「页面」分区和页脚设置 / 新建（或由 `drawer.update` 根据 `window.matchMedia('(min-width: 1024px)')` 切换），移动端保留。
  - 保留会话列表与「更多」；抽屉继续承担移动端导航。
- [ ] **`web/js/components/muse-header.js`**：桌面头部增加「搜索 ⌘K」pill（或图标），点击 `openSearchPalette`；移动端可保留菜单按钮，不强制加搜索图标。
- [ ] **`web/css/v74-search.css`**：palette 的 backdrop / dialog / input / tabs / results / mark / empty / loading / mobile 全屏样式；加入 `web/css/all.manifest.json` 的 `order`，运行 `node scripts/bundle-web.mjs`（`--check` 应通过）。
- [ ] **验收**：点左栏「搜索」只出现搜索面板，不出现抽屉 / 页面导航 / 设置 / 新建会话常驻按钮；`Esc` 关闭；`Ctrl/Cmd+K` 打开；移动端抽屉「搜索」可用；无 console error。

### P1 — 会话搜索 + 资料搜索

- [ ] **会话搜索**：
  - 在 palette 打开时懒加载：遍历 `state.conversations`，对每个 id 调 `loadConversationState(id)`（`state/conversations.js:573`）；提取 `messages` 的 `text`（及 `title`）。
  - 搜索：标题命中优先，其次消息命中；生成命中片段（前后各约 30–60 字）；返回 `{conversationId, messageId, role, title, snippet, updatedAt, kind}`。
  - 缓存：按 `state.conversations` 的 key（id + updatedAt + 标题）失效；会话保存 / 删除 / 切换后失效；必要时分片扫描，避免阻塞输入。
  - 跳转：`switchConversation(id)` + `setView('chat')` + 关闭面板；给消息节点加 `data-message-id`（`chat-stream.js` 消息节点处），`scrollIntoView({block:'center'})`，短暂高亮。
  - 注意：`state.conversations` 是索引，消息在各自 `mioagent.state.<id>` key；不要只读当前会话。
- [ ] **资料搜索**：
  - 输入防抖 150–250ms；调用 `ctx.api.searchKnowledge(q, 20)`（`api-client.js:432-437`）；用 `seq` 丢弃过期响应。
  - 结果行：`title`、`sourceLabel(sourceType)`（媒体库 / 上传文件 / 工作区文件）、`snippet`、`conversationId`（可选）；「查看原文」。
  - 阅读：抽一个共享 `createKnowledgeReader(ctx)`（从 `library-page.js:326-390` 抽 `toggleRead` / `readKnowledge` 逻辑），palette 用 sheet 或内联展开显示原文；`readKnowledge(sourceId, {maxChars:4000, offset:0})`。
  - 失败 / 空状态：资料区独立错误提示，不阻塞会话 / 页面结果。
- [ ] **页面 / 操作**：
  - 页面：`NAV_ITEMS` 中的全部页面（聊天 / 连接器 / 技能 / 已排定 / 媒体库 / 目标 / 灵感 / 收件箱 / 用量 / 身份）。
  - 动作：新建会话、设置、切换用户、收拢/展开左栏（按 `ctx.actions` 实际存在的方法）。
  - 搜索 label / tip；Enter 执行；页面 action 走 `setView`。
- [ ] **验收**：输入只出现在消息里的词能命中会话并跳转；输入资料里的词能命中资料并查看原文；输入「设置」「新建会话」「媒体库」能执行对应动作；资料接口失败时会话结果仍可用。

### P2 — 移动端 / 可访问性 / 测试 / 文档

- [ ] 移动端入口：抽屉「搜索」项（修复后）或头部搜索图标；面板在窄屏为全屏 / 大 sheet；`Esc` / 返回关闭。
- [ ] 可访问性：dialog / listbox / option / aria-selected / aria-live / 焦点 trap / 键盘全覆盖；`prefers-reduced-motion`。
- [ ] E2E（建议新建 `.lead-chrome-test/v74-search-e2e.mjs`，本轮未写）：
  1. 打开应用，点左栏「搜索」→ 断言出现 `[role="dialog"]` 搜索面板，**不**出现 `.drawer-panel` 或 `.drawer-nav`。
  2. 按 `Ctrl/Cmd+K` → 面板打开；`Esc` 关闭；焦点回到触发元素。
  3. 输入一条只存在于会话消息的文本 → 断言「会话」结果出现；Enter → 会话切换。
  4. 输入一个媒体库资料词 → 断言「资料」结果出现；打开原文。
  5. 输入「设置」→ 断言「设置」命令出现并执行。
  6. 资料接口失败（mock / 断网）→ 断言错误提示且会话结果仍在。
  7. 无 console error；`node scripts/bundle-web.mjs --check` 通过。
- [ ] 文档：更新 `README.md` / `AGENT-FLOW.md` 的导航说明（如涉及）；在 `CONTRACTS.md` 如需要记录新 action / 组件边界。
- [ ] 回归：`tests/run-all.mjs`（或项目约定的测试入口）；确认 `v59-ui-smoke` 的媒体库搜索框仍在。

---

## 5. 验收标准（建议）

1. **一个入口，一个表面**：左栏 / 头部 / ⌘K 都打开**同一个**搜索面板；搜索面板内不出现页面导航、设置、新建会话的常驻按钮。
2. **搜索范围写清楚**：结果分区显示「会话 / 资料 / 页面」，每区有来源；空结果有明确提示。
3. **会话可搜消息**：标题之外的正文命中能出现，并能跳到对应会话；标题命中排在正文命中之前。
4. **资料可搜可读**：复用知识接口，结果显示来源类型与片段，能看原文；失败不拖垮会话结果。
5. **命令可用**：设置 / 新建会话 / 各页面可通过搜索执行。
6. **不回归**：抽屉仍是移动端导航；媒体库搜索仍可用；没有新增控制台错误；CSS bundle 检查通过。
7. **隐私**：只读当前用户 / 当前租户；不把查询或片段写日志；不跨用户搜索。

---

## 6. 局限与未核实

1. 本轮是**静态代码阅读 + 公开资料**，没有启动 MioAgent 应用，也没有在真实浏览器里复现抽屉 / 搜索行为；代码行号以 2026-12-19 的工作区为准，后续并行改动可能漂移。
2. ChatGPT / Claude 的结论来自本轮抓取的官方帮助页（[A]）；Gemini / Perplexity 的官方帮助页抓取失败（`web_fetch` 无凭据 / fetch failed），相关结论标 [C]，不作为实现契约。
3. Muse 的结论来自本地 `MUSE-RESEARCH.md` 的 2026-12-18 实机观察（[B]）；本轮没有重新登录 `muse.ai`，也没有确认其搜索入口点开后的具体界面。
4. 会话搜索的「扫 localStorage」方案只在当前 24 会话 × 200 消息上限下可行；若产品要提高上限或做多端同步，需要服务端会话索引（L），本轮不建议做。
5. 没有创建 `.lead-chrome-test/v74-search-*.mjs` 测试脚本；E2E 步骤写在 P2 清单里，待实现后由实现者落地。
6. 本轮**未修改任何产品代码、测试或配置**；仅新增本报告文件。

---

## 附录 A：关键代码索引

| 文件:行 | 内容 |
|---|---|
| `web/js/components/desktop-rail.js:10-21` | `TOP` 导航；`:11` 搜索 → `openDrawerSearch` |
| `web/js/components/desktop-rail.js:26-27` | `NEW` 新建会话、`BOTTOM` 设置 |
| `web/js/components/desktop-rail.js:80-82` | 左栏会话列表 |
| `web/js/components/drawer.js:34-44` | 抽屉「搜索会话」输入框 |
| `web/js/components/drawer.js:48-76` | 抽屉「页面」导航（复用 `NAV_ITEMS`） |
| `web/js/components/drawer.js:56-61` | 抽屉内点搜索 → `openDrawerSearch` + `closeDrawer`（bug） |
| `web/js/components/drawer.js:127-180` | 抽屉页脚设置 / 搜索 / 新建会话 |
| `web/js/components/drawer.js:317-320` | 搜索只过滤标题 |
| `web/js/app.js:1074-1085` | `pages` 注册表，无 `search` |
| `web/js/app.js:3806-3813` | `setView` 只接受 `pages` 中存在的 view |
| `web/js/app.js:5339-5342` | `openDrawerSearch` |
| `web/js/app.js:5891-5899` | 全局 keydown 只处理 Escape |
| `web/js/app.js:618-630` | 会话标题 = 首条消息前 12 字 |
| `web/js/components/muse-header.js:98-128` | 菜单按钮 / 标题 pill 打开抽屉 |
| `web/js/components/muse-header.js:144-151` | 头部新建会话 |
| `web/css/drawer.css:29-58` | 抽屉左侧滑入 |
| `web/css/v35-layout.css:93-99` | ≥1280 左栏可见 |
| `web/css/v35-layout.css:156-163` | 1024–1279 左栏可见 |
| `web/css/v35-layout.css:201-212` | 768–1023 左栏隐藏（抽屉导航） |
| `web/js/components/library-page.js:136-181` | 媒体库搜索框 |
| `web/js/components/library-page.js:405-460` | `runSearch` / 结果渲染 |
| `web/js/net/api-client.js:432-445` | `searchKnowledge` / `readKnowledge` |
| `mirror-gateway/knowledge/store.js:1-25` | 知识索引范围（library + workspace 文本） |
| `mirror-gateway/knowledge/store.js:748-782` | `_build` 的两个来源 |
| `mirror-gateway/server.js:2972-2987` | 最终回答自动入媒体库 |
| `mirror-gateway/server.js:7009-7021` | 知识搜索 / 读取路由 |
| `web/js/state/conversations.js:26-33` | localStorage key / 每会话快照 key |
| `web/js/state/conversations.js:573` | `loadConversationState` |
| `web/js/state/limits.js:13` / `:23` / `:29` | 消息 200 / 单条 12000 字 / 会话 24 |
| `web/js/components/chat-stream.js:96-170` | 聊天「参考资料」chips |
| `web/js/components/chat-stream.js:2638` | 渲染全部 `state.messages`（无虚拟列表） |

## 附录 B：来源与可信度

| ID | 来源（URL / 文件） | 等级 | 备注 |
|---|---|---|---|
| S1 | [Finding your chats, projects, and files in ChatGPT](https://help.openai.com/en/articles/10056348-chatgpt-search-chats) | A | 2026-12-19 抓取；侧栏搜索不搜网；Ctrl/Cmd+K；筛选与匹配规则 |
| S2 | [Searching the web with ChatGPT](https://help.openai.com/en/articles/9237897-chatgpt-search) | A | 2026-12-19 抓取；联网搜索在输入框；与侧栏搜索分开 |
| S3 | [Use Claude's chat search and memory](https://support.claude.com/en/articles/11817273-using-claude-s-chat-search-and-memory) | A | 2026-12-19 抓取；RAG 工具调用、引用原会话、开关、incognito、memory |
| S4 | `MUSE-RESEARCH.md:171`、`:203` | B | 2026-12-18 本地实机观察；左栏「搜索」一级入口、资源库搜索框 |
| S5 | `MUSE-RESEARCH.md` 全文 | B | 参考产品背景 |
| S6 | Gemini / Perplexity 官方帮助页 | C | 本轮抓取失败；仅用已知交互，不作为契约 |
| S7 | 本地代码（见附录 A） | A（一手代码） | 2026-12-19 工作区快照 |

---

*只新增本报告；未修改 `web/**`、`mirror-gateway/**`、`tests/**` 或任何配置，未启动 / 重启服务，未读取或改动真实用户数据。*
