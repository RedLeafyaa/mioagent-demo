# SIDEBAR-DOCS-FEASIBILITY.md — 侧边栏文档功能可行性调研（v98-sidebar-docs）

- **范围**：右栏「文档」tab（PDF 查看 / 代码与文本查看+编辑 / Markdown 预览 / 与 AI 协同编辑）。**不含浏览器控制**。
- **方法**：只读阅读代码 + 1 个 headless Chrome 只读实验（PDF 在 CSP 下的 iframe 渲染）。**未改产品代码，未重启 `:8790` 网关。**
- **时间**：2026-12-20（Asia/Singapore）。网关运行中：`http://127.0.0.1:8790`，`mode=local-chrome`。
- **说明**：`v98-coedit-deep` 正在写 `COEDIT-DESIGN.md`，本文写作时未见该文件；下文协议对齐建议基于已经提交的 [`COEDIT-RESEARCH.md`](COEDIT-RESEARCH.md)，最终以 `COEDIT-DESIGN.md` 为准。

---

## 0. 结论（先看）

**结论：Go（最小可演示版可行），但必须做范围裁剪；不建议在本轮做 CRDT/OT、PDF 编辑、DOCX、多人实时协同。**

| 项目 | 结论 |
|---|---|
| 最小可演示版 | **7–9 轮**（表内合计 7–9.5；建议按 8 轮排；每轮 20–40 分钟，约 2.3–6 小时纯 agent 轮次） |
| 完整体（含 revision 历史/回退、实时刷新、差异可见性、完备测试） | **13–17 轮**（含可选 #10 的 0–2 轮；不含 #10 为 13–15；建议按 14–15 轮排） |
| 占项目工期 | 项目已有 **91 个提交**、31 个 `tests/*.mjs`：最小约 **8–10%**，完整约 **14–19%** |
| 推荐路径 | 先用**内容哈希 CAS + 现有 `artifacts` 读接口 + DSH 自带的 `fs-observation-policy`** 落地最小版；整数 revision/历史/实时事件按 `COEDIT-DESIGN.md` 二期补齐 |
| 关键前提 | ① 右栏当前只有 240–320px，必须为「文档」加宽或改用全屏 sheet；② PDF 不能直接 `<iframe src=...>`（带不上身份 header），必须 fetch→Blob→`blob:` URL；③ 需在 `index.html` 的 CSP 加 `frame-src 'self' blob:`；④ 需重启网关才能验证新路由 |

**三个最重要的发现**

1. **文件 API 已经有一半**：`GET /api/mirror/artifacts` 实际就是「当前会话 workspace 文件列表」（扫描 `stableWorkspace`，排除 `uploads/`、隐藏文件、敏感名、符号链接、`node_modules`，最多 100 条）；`/api/mirror/artifacts/download?path=` 能读字节并带 MIME。缺的是**上传文件（uploads）列表/读取接口**、**文本写入 + revision/CAS**、以及**保存接口的 body 限制（当前 JSON 上限 64KB）**。
2. **PDF 用浏览器原生 viewer 就行**：实测 headless Chrome（`--headless=new`）在 `frame-src 'self' blob:` 下能完整渲染 blob PDF；当前产品 CSP 没有 `frame-src`，`blob:` iframe 被 `default-src 'self'` 拦截（已有报错证据）。`pdf-text.js` 只是用 `pdftotext` 抽文本，不能渲染，不需要也不应该复用它做显示。
3. **AI 协同不需要新工具就有第一层保护**：DSH 自带 `read/write/edit/apply_patch` 工具；其 `fs-observation-policy` 插件可让「未先 read 的覆盖/修改」和「read 之后文件又变了」的写入失败（`FS_NOT_OBSERVED` / `FS_STALE_VERSION`），强制 AI 重新读取。该插件在当前 DSH base 里被 `disabled: true`，但可通过对 run patch 覆盖启用。侧边栏保存时再做**内容哈希 CAS**，双向保护即可覆盖核心需求；**只有要 AI 显式看到「改了哪些行/diff/建议/回退」时才需要新增文档 MCP 工具或 revision 历史**。

---

## 1. 现状与关键发现（代码为准）

### 1.1 右栏 / 侧边栏现状

- **布局**：[`layout.css`](web/css/layout.css#L222-L245) 在 `>=1100px` 使用三列 grid：`--rail-w minmax(0,1fr) --activity-w`。右栏 `desktop-activity-panel` 是**静态 push 列**，不是 overlay。宽度 token 默认 `--activity-w: 300px`（[`tokens.css`](web/css/tokens.css#L99)），实际媒体查询为 240/280/300/320px（[`v35-layout.css`](web/css/v35-layout.css#L74-L144)、[`v35-skin.css`](web/css/v35-skin.css#L2428-L2493)）；V94 实测 1440 宽 `panelW=280`、1264 宽 `panelW=240`（[`V94-UI-CHECK.md`](V94-UI-CHECK.md#L25)）。
- **状态机**：[`app.js`](web/js/app.js#L426) `ui.rightPanelVisible` 默认 true；`openActivity()` 在桌面端只做 `rightPanelVisible: true` 并切到 push 列，不做 overlay（[`app.js`](web/js/app.js#L4438-L4462)）；`closeActivity()` 清两个 flag（[`app.js`](web/js/app.js#L4464-L4468)）。`render()` 用 `state.ui.rightPanelVisible === false` 切换 `.activity-hidden` 让第三列宽度动画到 0（[`app.js`](web/js/app.js#L6457-L6476)）。`<1100px` 时同一组件以 `activityOpen` 抽屉/全屏页形式出现；跨断点时 `matchMedia` 监听清掉 `activityOpen`（[`app.js`](web/js/app.js#L6690-L6700)）。
- **右栏实例**：`desktopActivityPage` 和全屏 `activityPage` 都是 `createActivityPage()`，DOM id 用不同 prefix（[`app.js`](web/js/app.js#L1297-L1304)）。**加文档 tab 会同时出现在两个实例里**，必须处理共享状态，或只在桌面实例启用、窄屏用 sheet 打开。
- **现有 tab**：[`activity-page.js`](web/js/components/activity-page.js#L9-L14) `SEGMENTS` 固定 4 项：`tasks / sentinel / permissions / activity`（列表 / 批准 / 身份 / 活动）。tab 使用标准 `role=tablist/tab/tabpanel`、roving tabindex、方向键/Home/End（[`activity-page.js`](web/js/components/activity-page.js#L217-L268)）。i18n 键在 [`i18n.js`](web/js/i18n.js#L489-L493) 与 [`i18n.js`](web/js/i18n.js#L1963-L1967)。
- **4-tab 布局是 v95 N4 特意修的 2×2 网格**：[`v74-shell.css`](web/css/v74-shell.css#L162-L221) `grid-template-columns: repeat(2, ...)`，避免 240px 下英文标签被截断。**加第 5 个 tab 必须改这个布局**（例如第 5 项跨两列，或改成 3 行/图标+短标签），否则会多出半行空格或更挤。
- **活动页在每次 store 更新时按 key 重建内容**：`update()` 计算 `key` 后 `clear(content)` 并重建卡片（[`activity-page.js`](web/js/components/activity-page.js#L422-L468)）。**不能把 textarea 编辑器直接塞进现有 `entries` 渲染路径**——任何 store 通知都会重建 DOM、丢光标/选区/未保存草稿。需要独立的 docs 子组件与独立 key/状态，`update()` 在 `activeSegment === 'docs'` 时只更新 docs 面板、不 `clear(content)`。
- **顶部头像/名字/状态占高**：`createActivityPage()` 固定渲染头像、名字、状态、tab 栏、内容（[`activity-page.js`](web/js/components/activity-page.js#L177-L287)）。文档视图需要隐藏 `.activity-avatar-wrap / .activity-name / .activity-status`（给容器加 `.is-docs` 类），否则 240px 宽下可用高度更少。
- **`browser-viewport.js` 不是 iframe**：浏览器卡片用 **CDP screencast 帧 → canvas**（`onSandboxEvent`、`createImageBitmap`、`drawImage`；[`browser-viewport.js`](web/js/components/browser-viewport.js#L4-L6)、[`#L974-L1020`](web/js/components/browser-viewport.js#L974-L1020)），另有一个 `overlayHost` 挂到 body 做全屏。**PDF/代码预览不能复用它**；可复用的是 overlayHost 的挂载方式、空态/加载/HUD 的交互习惯，以及「展开/收起」状态管理。

**加「文档」tab 要动的地方（清单）**

1. `web/js/components/activity-page.js`：`SEGMENTS` 增加 `docs`；`icon` 需在 [`dom.js`](web/js/utils/dom.js#L9-L141) 的 `ICON_PATHS` 加一个文档图标（当前只有 `newspaper`/`folder`/`paperclip` 等，无 `file-text`）；`update()` 对 docs 分支特殊处理；tab 切换时保留 docs 草稿。
2. 新建 docs 组件（建议 `web/js/components/docs-panel.js`）+ 共享文档控制器（建议 `web/js/state/docs.js`），而不是塞进 `activity-page` 的卡片渲染。
3. `web/js/app.js`：`ctx` 需要暴露/传入 `api`、`store`、`toast`、`actions`；切换会话时重置/刷新 docs 状态；底部 `update(state)` 调用 docs 控制器（或在 docs 组件里订阅）。
4. `web/index.html`：CSP 加 `frame-src 'self' blob:`；若新建 `web/css/v98-docs.css` 在 head 引入（当前 style 走 `v74-shell.css` 等单文件链接，[`index.html`](web/index.html#L17-L24)）。
5. CSS：第 5 个 tab 布局；docs 激活时加宽右栏（建议 `.workspace.docs-open { --activity-w: clamp(380px, 34vw, 560px); }`，并在 1100–1279 宽度评估改用全屏 sheet/overlay，避免聊天区过窄）；`.is-docs` 隐藏头像区；编辑器/预览/PDF 样式。
6. i18n：`activity.tab.docs`、文档相关错误/保存/冲突/空态等 zh/en 键（放在两处字典对应位置）。
7. 测试：更新 V94/V95 相关断言（tab 数量/名称/2×2 布局在 5 tab 下变了）。

### 1.2 文件从哪来 & 现有路由

**内容真相就是每个会话的 workspace 目录**：

- `stableWorkspace(tenantId, userId, conversationId)` 在 [`agent-runner.js`](mirror-gateway/agent-core/agent-runner.js#L1266-L1278)，路径为 `.agent-workspaces/<tenant>/<user>/<conversation>`，有路径越界/符号链接防护；`ensureWorkspaceDir()` 负责创建（[`#L1284`](mirror-gateway/agent-core/agent-runner.js#L1284)）。
- DSH 每次任务以 `--profile headless` 启动（[`agent-runner.js`](mirror-gateway/agent-core/agent-runner.js#L1863)），bwrap 把 workspace 读写绑定，cwd 设为 workspace（`--bind workspace workspace`、`--chdir workspace`，[`#L1209`](mirror-gateway/agent-core/agent-runner.js#L1209)、[`#L1249`](mirror-gateway/agent-core/agent-runner.js#L1249)）。**AI 写的就是 sidebars 要读的同一目录，无需同步。**

**现有接口（[`server.js`](mirror-gateway/server.js#L9659-L9710) 路由表）**

| 能力 | 路由 | 现状/复用点 |
|---|---|---|
| 列出会话 workspace 文件 | `GET /api/mirror/artifacts`（[`server.js`](mirror-gateway/server.js#L9659-L9663)） | `artifactStore.list(ctx)`（[`artifacts/store.js`](mirror-gateway/artifacts/store.js#L142-L162)）：递归扫描 workspace，**排除 `uploads/`、`node_modules/`、隐藏项、敏感名、符号链接**（[`#L16-L26`](mirror-gateway/artifacts/store.js#L16-L26)），最多 100 条，按 mtime 倒序；返回 `{id,name,relPath,size,mtime,kind}`；`kind` 含 `code/document/data/image/other`。这是现成的「当前会话文件列表」。 |
| 读取任意 workspace 文件 | `GET /api/mirror/artifacts/download?path=...`（[`server.js`](mirror-gateway/server.js#L9664-L9668)、handler [`#L6686-L6703`](mirror-gateway/server.js#L6686-L6703)） | 读字节；MIME 按扩展名（`.pdf` → `application/pdf`，[`#L278`](mirror-gateway/server.js#L278)；`.md/.js/.py/...` 有对应类型，[`artifacts/store.js`](mirror-gateway/artifacts/store.js#L29-L52)）；**始终 `Content-Disposition: attachment`**（[`server.js`](mirror-gateway/server.js#L6698)）；路径校验/realpath/防符号链接在 `artifactStore.read`/`statInsideWorkspace`（[`#L171-L176`](mirror-gateway/artifacts/store.js#L171-L176)、[`#L232-L262`](mirror-gateway/artifacts/store.js#L232-L262)）。 |
| 上传文件列表/读取 | **没有**；只有 `POST /api/mirror/uploads`（[`server.js`](mirror-gateway/server.js#L9694-L9697)） | 上传写到 `workspace/uploads/<id>-<name>`，单文件上限 8MB（[`uploads/store.js`](mirror-gateway/uploads/store.js#L15)）；`UploadStore` 只有 `save()`（[`#L408-L415`](mirror-gateway/uploads/store.js#L408-L415)）。`validateAttachmentPath()` 只接受 `uploads/<直接子文件>` 且防符号链接（[`#L260`](mirror-gateway/uploads/store.js#L260)），`readUploadExtraction()` 读 PDF 抽取结果（[`#L327`](mirror-gateway/uploads/store.js#L327)）。**用户在聊天里上传的 PDF 不在 artifacts 列表里**；要让「看 PDF」对上传文件可用，必须新增 uploads 列表/读取（或给 docs 列表加 `includeUploads`）。 |
| 交付物删除 | `DELETE /api/mirror/artifacts` | 已有，不在本次范围。 |
| Library | `GET/POST/DELETE /api/mirror/library`（[`server.js`](mirror-gateway/server.js#L9684-L9692)） | 账户级 JSON 媒体库（[`library/store.js`](mirror-gateway/library/store.js#L88-L155)），有标题/正文/URL，没有 workspace 路径/revision；适合只读「资料」，不适合作为文档编辑源。 |
| Knowledge | `POST /api/mirror/knowledge/search`、`GET /api/mirror/knowledge/read?sourceId=...`（[`server.js`](mirror-gateway/server.js#L9698-L9709)） | 账户级索引（默认 scope=user，可 `scope=conversation`），按 `sourceId` 读**索引文本**，不提供路径/原文件/写入（[`knowledge/store.js`](mirror-gateway/knowledge/store.js#L1219-L1242)）；扫描 workspace 时会把 `uploads/` 归为 upload（[`#L638-L787`](mirror-gateway/knowledge/store.js#L638-L787)）。**不是文档编辑 API。** |
| Workspace 文件读写 | `/api/mirror/workspace/...` **不存在** | 无文本写入/保存、无 revision、无冲突检测。 |

- 现有 frontend 已通过 `api.listArtifacts(conversationId)` 拉取交付物到 `state.artifacts` 供聊天交付物条使用（[`app.js`](web/js/app.js#L2032-L2046)、[`api-client.js`](web/js/net/api-client.js#L587-L592)）。文档面板应独立调用 `GET docs`，**不要**把 uploads/全部文件混进聊天交付物条。
- 路由鉴权走请求头：`X-User-Id / X-Tenant-Id / X-Conversation-Id / X-Session-Token`（[`identity.js`](web/js/state/identity.js#L144-L154)、[`api-client.js`](web/js/net/api-client.js#L181-L187)）。`extractUserContext` 从 header/body 取上下文（[`tenant/user-context.js`](mirror-gateway/tenant/user-context.js#L110-L130)）。
- `JSON_BODY_LIMIT = 64KB`（[`server.js`](mirror-gateway/server.js#L146)）、上传体 12MB（[`#L157`](mirror-gateway/server.js#L157)）、`readJsonBody` 统一入口（[`#L526`](mirror-gateway/server.js#L526)）。**保存文本需要新的更大 body limit（建议 2MB）**，不要直接改全局 64KB 阈值。

### 1.3 CSP 与 PDF：实测证据

产品 CSP（[`index.html`](web/index.html#L8-L10)）：

```text
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data: blob: https: http:; font-src 'self' data:;
connect-src 'self' ws: wss:; media-src 'self' blob:; worker-src 'self' blob:;
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

- 没有 `frame-src` → 回退到 `default-src 'self'`：同源 iframe 可以，**`blob:` iframe 不行**。
- `object-src 'none'` → `<embed>/<object>` 不可用（不要选旧式 PDF 嵌入）。
- `connect-src 'self'` 允许 fetch 同源 docs API；`img-src` 已允许 blob（但 PDF iframe 归 frame-src 管）。
- 直接用 `<iframe src="/api/...pdf">` **带不上身份 header**：页面里没有 cookie 登录，`X-User-Id` 等都在 fetch header 上；直接导航会落回 default 上下文（未开登录门时）或 401（开登录门/密码账号时）。现有交付物下载已经因此改成 fetch + headers（[`api-client.js`](web/js/net/api-client.js#L594-L610) 的 H2-A 注释与实现）。**PDF 应复用这个 fetch-with-headers→Blob 模式。**

**实验脚本**：[`.lead-chrome-test/v98-pdf-iframe-test.mjs`](.lead-chrome-test/v98-pdf-iframe-test.mjs)（headless Chrome/CDP，本地临时测试服务器，只写 `v98-*.png` 截图；未改产品）。

| 场景 | 结果 | 证据 |
|---|---|---|
| 产品 CSP（无 `frame-src`）+ blob PDF iframe | **被拦截**：`Framing 'blob:...' violates ... "default-src 'self'" ... 'frame-src' was not explicitly set` | [`v98-pdf-blocked-product-csp.png`](.lead-chrome-test/v98-pdf-blocked-product-csp.png) |
| 测试 CSP 加 `frame-src 'self' blob:` + blob PDF iframe | **正常渲染**（Chrome 内置 viewer：页缩略图、工具栏、正文都出现） | [`v98-pdf-blob-iframe.png`](.lead-chrome-test/v98-pdf-blob-iframe.png) |
| 同源 HTTP PDF（`Content-Type: application/pdf`、`Content-Disposition: inline`）iframe | 正常渲染 | [`v98-pdf-sameorigin-iframe.png`](.lead-chrome-test/v98-pdf-sameorigin-iframe.png) |
| 顶层直接打开 PDF | 正常渲染 | [`v98-pdf-direct.png`](.lead-chrome-test/v98-pdf-direct.png) |

**结论**：补一行 CSP `frame-src 'self' blob:` 即可；PDF 字节由现有/新增的认证读取 API fetch 回来，构造 `new Blob([bytes], {type:'application/pdf'})` → `URL.createObjectURL` → `iframe.src`。`Content-Disposition: attachment` 不影响 blob URL 渲染；若将来要「在新标签页打开 PDF」，再考虑新增 inline raw 路由。移动端浏览器对 iframe PDF 支持不一致（iOS 通常可看第一页；部分 Android Chrome 会触发下载），UI 需保留「下载/新标签打开」fallback。

> 注意：headless Chrome 的 PDF viewer 是浏览器内部插件，**DOM 不可通过 CDP 检查**（`contentDocument` 为空/被隔离）；自动化只能验截图、加载/控制台状态和 API 响应。这一点在测试计划里要说明。

### 1.4 代码编辑器 / Markdown：现状与推荐

- **零构建/零依赖是现状**：`web/js/package.json` 只有 `{"private":true,"type":"module"}`；`web/js/**` 是浏览器原生 ES module，DOM 全部走 [`el()`](web/js/utils/dom.js#L195-L284) + `textContent`，没有 `vendor/`、没有 markdown/highlight 库（检索 `web/` 无 vendor/highlight/prism/marked）。
- **Markdown 已有安全渲染器**：[`renderMarkdown(text)`](web/js/utils/markdown.js#L474-L479) 支持段落、粗体/斜体、行内代码、fenced code（带语言 class，[`#L300`](web/js/utils/markdown.js#L300)）、标题、有序/无序列表、表格、引用、http(s) 链接与图片；**只建 DOM，不解析 HTML，raw HTML 按文本显示**。聊天已经用它（[`chat-stream.js`](web/js/components/chat-stream.js#L526)）。**MD 预览直接复用，不 vendor marked。** 需要的话再补 GFM 任务列表/删除线等少数块级语法。
- **编辑器推荐（MVP）**：原生 `<textarea>` + 行号 gutter + 等宽字体 + 关闭 soft wrap（`white-space: pre; overflow:auto`）+ Tab 插入空格 + 「保存」按钮 + dirty 标记 + 冲突提示。理由：原生撤销/重做、IME、选区、键盘与无障碍都免费；不引入高亮库的打包/许可/安全负担；符合当前 `el()` 安全约束（`textarea.value` 走属性，不走 HTML）。代码只读查看也可以用 `<pre>`；但既然要求协同编辑，编辑态统一用 textarea。
- **不做语法高亮（MVP）**：若后续要，建议只在**只读预览**里 vendor 轻量的 Prism（核心 + 少量语言，几十 KB 级），或者只做代码块语言标签；不建议在可编辑 textarea 上叠高亮层（对齐、滚动、IME、选区会显著复杂化）。highlight.js 全量体积更大，且没有现成 vendor 管线，性价比低。
- **注意 `el()` 的属性安全**：[`dom.js`](web/js/utils/dom.js#L128-L186) 对 `attrs` 的 `src/href` 只允许 http(s)、`./assets/...` 和 data:image；给 iframe 设 `src` 应使用 `iframe.src = blobUrl` 或通过普通属性路径，**不要走 `attrs` 的 `src` 白名单**（相对 API 路径会被拒绝）。`srcdoc`/`innerHTML` 被禁用，符合安全基线。

### 1.5 AI 协同 / DSH 工具（关键）

- **DSH 自带文件工具**：安装的 DSH `0.3.0-rc.4` 包含 `dsh-tool-fs`（`read` / `read_image` / `write` / `edit` / `apply_patch`）与 `dsh-tool-fs-search`；profile `headless` 的组合是 `dsh-base + dsh-headless`（[`dsh-standalone/.dsh-home/profiles/headless/package.json`](dsh-standalone/.dsh-home/profiles/headless/package.json)，`.lead-dsh-home` 下是同构副本）。工具说明见安装包 `node_modules/@deepseek-ai/dsh-tool-fs/README.md`。
- **内置的 read-before-edit 保护**：`@deepseek-ai/dsh-fs-observation-policy` 让写/改操作必须**先 read 且 read 后文件未变**，否则失败并返回明确的「请重新读取再重试」；`write` 创建新文件可以，覆盖已有文件需先观察。`dsh-base` 中该行是 `disabled: true`（`node_modules/@deepseek-ai/dsh-base/cordis.patch.yml:311-313`，插件 README 第 30 行也说明「shipped compositions leave it off」）。
- **如何启用**：profile 的 patch 层支持按 id 覆盖 loader 行（profile 的 `cordis.patch.yml` 注释即「id-targeted config overrides, disables」）。`agent-runner.js` 每次 run 都生成并 `--patch` 最后一个 `subagent-policy.patch.yml`（[`writeSubagentPolicyPatch`](mirror-gateway/agent-core/agent-runner.js#L1443-L1450)、patch 压栈 [`#L1858-L1862`](mirror-gateway/agent-core/agent-runner.js#L1858-L1862)），模板是 [`agent-core/subagent-policy.patch.yml`](mirror-gateway/agent-core/subagent-policy.patch.yml)。**最小改法：在该模板追加一行 `- id: fs-observation-policy` / `disabled: false`（或另建始终生效的 patch 模板）**，不改 MCP 浏览器 patch，也不影响「关掉浏览器 MCP」时的策略独立性。**需要 1 次真实 DSH smoke 验证 patch 覆盖确实生效**（`--dump-config` 或跑一个真实任务）。
- **语义边界**：
  - 该保护的 observed version 是 DSH 自己的读取记录，**不是我们的 revision**；会话恢复/新进程后不持久化（README 明确说 resumed sessions must read again）。这足够防止「AI 在同一任务中拿着旧内容覆盖用户刚保存的内容」。
  - **`bash`/`pwsh` 工具可以直接写文件，绕过 policy**；`apply_patch`、`write`、`edit` 受保护。因此它是「AI 侧第一层防线」，不是严格 CAS。
  - **gateway 目前不消费 DSH 的 `workspace/changes` 事件**：`event-stream.js` 只把 `tool_call`/`tool_result` 归一成 `task.step`（[`event-stream.js`](mirror-gateway/agent-core/event-stream.js#L12-L13)、[`#L234-L256`](mirror-gateway/agent-core/event-stream.js#L234-L256)）。`dsh-workspace-changes` 的 turn diff 能力已经在安装的 DSH 里，但本项目的网关/UI 没有接。聊天里能看到工具调用步骤，却没有「文件 diff 卡片」。
  - 因此：**AI 读同一文件就能知道用户改了什么（下次 read 即最新）**；要 AI **在写之前被强制感知**，启用 observation policy；要 AI **看到具体 diff/历史/建议**，需要 revision 日志 + 新接口或 MCP 工具（二期）。
- **是否需要新增独立 MCP server**：**最小版不需要**。DSH 的 `read/write/edit` 已直接读写 workspace；侧边栏只要读同一目录并做保存 CAS。若将来要「AI 查询 revision / 取 diff / 提交建议而不直接写文件」，可：
  - 加一个独立 MCP server（参考 `dsh-standalone/mcp-browser/server.js` 的 stdio JSON-RPC 模式与 `userbrowser/` 的原型结构），或
  - 在现有 mcp-browser 上加文档工具（不推荐：职责混淆、allowlist 需扩展）。
  - 注意 MCP 子进程走 Unix socket，`mcpSocketRouteAllowed()` 目前只放行白名单路径（[`server.js`](mirror-gateway/server.js#L342-L356)），**新文档路由若要让 MCP 调，需要同步加白名单**；仅给 UI 用则不走这里。
- **与 `COEDIT-RESEARCH.md` 的差异（工程建议）**：
  - 研究稿建议 `headRevision` 为单调递增整数 + 监听器补齐外部写入（`COEDIT-RESEARCH.md` §4.2–4.4）。该方案需要 revision 状态与 watcher 才能不丢外部修改。
  - **更省工的 MVP**：把 `revision` 定义成 **`sha256(content)` 的强 ETag**（不透明字符串），`save` 带 `baseRevision`；内容变了就必然不匹配，**无需 watcher 也能检测 AI/bash/外部编辑**，且跨重启稳定、无需迁移。设计稿要求的「revision 变了但内容没变」用 hash 天然幂等。
  - 若 `COEDIT-DESIGN.md` 坚持整数 revision/历史：可在**读/写时按内容哈希惰性对账**（发现 hash 与记录不一致就递增 revision，并把 actor 记为 external），watcher 只负责实时推送，不再是正确性的前提；这比从零做 watcher 更稳。建议把该对齐工作放在完整版（2–3 轮）。
- **AI 写用户保存/用户写 AI 保存的双向保护**：
  1. 用户保存 → 服务端校验 `baseRevision`（hash）；若 AI 刚改过文件，hash 不匹配 → `409 STALE_REVISION`，前端提示重新加载/保留草稿，**不会覆盖 AI 改动**。
  2. AI 写 → DSH observation policy 校验它自己上次 read 的版本；若用户刚保存，`FS_STALE_VERSION` → AI 必须重读，**不会覆盖用户改动**（bash 除外）。
  3. 协同编辑（AI 改完、侧边栏看到新内容）→ 文档面板在**打开/聚焦/任务结束后**重新拉列表与当前文件 hash；完整版再加 watcher + WS `doc.updated`。

### 1.6 测试 / 验证路径

- **后端离线测试**：`tests/run-all.mjs` 自动发现所有 `tests/*.mjs`（[`tests/run-all.mjs`](tests/run-all.mjs)）；现有 `tests/v47-http-regression-test.mjs` 已经用「临时网关 + 临时 `MIRROR_DATA_DIR` + 假 DSH」测过 artifacts list/download/delete（[`tests/v47-http-regression-test.mjs`](tests/v47-http-regression-test.mjs#L406-L476)），可直接照这个模式加 `tests/v98-docs-test.mjs`，覆盖 docs list/read/save/CAS/路径安全。
- **UI 真实页面验证**：`.lead-chrome-test/v94-ui-verify.mjs`（headless Chrome/CDP、新建用户、API + 页面双验、截图、结果 JSON）和 `v95-ui-fixes-test.mjs` / `v96-ui-verify.mjs` 可复用（`freePort`、Chrome 启动、CDP `send`/`Runtime.evaluate`/`Page.captureScreenshot`、`api()` 带 `x-user-id/x-tenant-id/x-conversation-id`）。V94 已覆盖 tab 名称/数量、ARIA、1264 宽度、无横向溢出、console/异常收集。
- **PDF**：本次已证明 headless Chrome 能渲染 blob iframe PDF（截图）；UI 脚本可用「元素存在 + iframe.src 以 blob: 开头 + 屏幕截图非空白/文件生成」+ 页面无 CSP 错误来验证。**不能依赖 contentDocument 检查 PDF 内容**（插件隔离）。
- **编辑器**：CDP `Runtime.evaluate` 设 textarea value + 触发 input，或 `Input.insertText` 模拟输入；点保存后通过 API 读回文件内容与 revision；冲突用 CDP `Fetch` 注入/先改文件再保存触发 409。
- **文件 API**：无需 headless 即可测（Node fetch + 临时网关）；前端只需验证 fetch 带身份 header、Blob 构造和 object URL。
- 新增测试预计：1 个后端 `tests/v98-docs-test.mjs`，UI 验证脚本放 `.lead-chrome-test/v98-docs-ui.mjs`（不属于 `tests/` 自动套件）；测试文件 31 → 32。

---

## 2. 推荐方案

### 2.1 总体设计

```text
workspace 文件（唯一内容真相）
  ├─ DSH 工具：read / write / edit / apply_patch（+ 启用 fs-observation-policy）
  ├─ 侧边栏 docs 面板：GET docs list / content / raw；POST save(baseRevision)
  └─ 新 docs 后端路由：路径校验 + 内容哈希 revision + 原子写 + CAS
PDF：fetch(认证 header)→Blob(application/pdf)→blob: URL→iframe（CSP frame-src 'self' blob:）
```

- **不新建独立存储**：继续以 workspace 文件为内容源，不复制一份到 library/knowledge。
- **revision 先做内容哈希**（`sha256` 十六进制，可截断 32 位展示）；保存必须带 `baseRevision`。`409` 返回当前 `revision` 与 `contentHash`，前端提示重新加载；可选返回当前文本（限大小）。
- **写操作只有 docs 路由与 DSH 工具**（外加 bash 这一不可控路径，已知）。docs 保存在 Node 内按路径串行化（内存 mutex + read-hash-compare + tmp+rename），避免同进程两个保存并发。
- **路径规则复用 artifacts**：相对路径、拒绝 `..`/绝对路径/盘符/UNC/隐藏项/敏感名/符号链接；只允许当前会话 workspace；**写**只允许普通 workspace 文本文件（不能写 `uploads/`、`node_modules/`、隐藏/敏感文件）；**读**允许 `uploads/` 直接子文件（PDF/文本）但排除 `uploads/parts/` 内部件与 `.meta.json`。
- **大小限制**：文本读/写建议 ≤ 1 MiB（或 512KiB 文本 + 行数上限）；PDF 沿用上传 8MB 上限；保存 body 上限 2MB（独立于 64KB JSON 上限）。超限返回 413/400。
- **编码**：只接受 UTF-8 文本；遇到 NUL/非法 UTF-8 按二进制拒绝编辑（仅预览/下载）。PDF 永不走文本编辑。
- **前端**：新增 `docs` 状态控制器（列表、当前路径、draft、baseRevision、dirty、conflict、loading），桌面右栏与全屏/窄屏实例共享；组件只负责渲染；切换会话/关闭面板不丢未保存草稿（或明确提示）。

### 2.2 后端 API 草案（形状，不是已实现）

| 方法/路径 | 请求 | 成功响应 | 错误/说明 |
|---|---|---|---|
| `GET /api/mirror/docs?conversationId=` | — | `{ok:true, items:[{path,name,kind,size,mtime,source:'workspace'\|'upload',editable}]}` | 合并 artifacts 列表 + uploads 直接子文件；可选 `kind` 过滤；不返回 host 绝对路径。 |
| `GET /api/mirror/docs/content?path=` | — | `{ok:true, path, kind, text, encoding:'utf8', revision, size, mtime, editable}` | 只对文本；二进制返回 415/`NOT_TEXT`（前端改用 raw）。 |
| `GET /api/mirror/docs/raw?path=` | — | 原始字节，`Content-Type` 按 MIME，`Content-Disposition: inline`，`X-Content-Type-Options: nosniff` | PDF/图片/大文件；也可先复用 `/artifacts/download`（attachment 对 blob 无影响）。 |
| `POST /api/mirror/docs/save` | `{path, content, baseRevision}` | `{ok:true, path, revision, contentHash, size, mtime}` | `409 {ok:false,error:'STALE_REVISION', revision, contentHash}`；`400 INVALID_PATH/NOT_TEXT/...`；`413 TOO_LARGE`；`404 NOT_FOUND`；body ≤ 2MB。 |
| `GET /api/mirror/docs/stat?path=`（可选） | — | `{ok:true, revision, contentHash, size, mtime}` | 用于前端轮询/聚焦刷新；完整版换成 watcher + WS。 |

- 保存实现：校验 ctx 与路径 → 读当前文件算 hash → 若当前 hash ≠ `baseRevision` 返回 409 → 写同目录临时文件（0600，`flag:'wx'`，realpath 校验在 workspace 内）→ `rename` 原子替换 → 返回新 hash/revision。**不与全局 64KB 限制冲突**；新路由单独 `readJsonBody(req, DOC_BODY_LIMIT)`。
- 错误码沿用现有风格：`STALE_REVISION` 是新增；路径错误复用/类比 artifact 的 `INVALID_PATH` / `FORBIDDEN` / `NOT_FOUND`；`NOT_TEXT` 新增。
- 会话上下文：与 artifacts 相同，`conversationId` 可来自 query 或 header；**所有当前用户只能访问自己的 workspace**（现有 `userContextFrom` 语义）。

### 2.3 前端集成

- **Tab 与布局**：`SEGMENTS` 增加 `{id:'docs', icon:'file-text', labelKey:'activity.tab.docs'}`；第 5 个按钮在 2 列网格中 `grid-column: 1 / -1`（或改 3 行）；桌面激活时给 `.workspace` 加 `docs-open` 类以加宽第三列；`<1100px` 的 overlay 实例可用 `createSheet()` 承载全屏文档查看（可复用 [`sheet.js`](web/js/components/sheet.js)）。
- **docs 组件**：`web/js/components/docs-panel.js` 负责：文件列表（按 kind 分组：文档/代码/其他，或直接平铺）、MD 预览（`renderMarkdown`）、代码/文本 textarea + 行号、PDF iframe、加载/空/错误状态、保存/冲突 banner。列表项点击选中；不要求搜索（完整版加）。
- **编辑器状态**：`draft` 存在 docs 控制器；textarea 的 `input` 只改 draft，不重建 DOM；保存调用 `api.saveDoc`；409 时展示「文件已被外部修改」并给「重新加载（丢弃草稿）/ 保留草稿复制」两个按钮，**禁止静默覆盖**。不做自动保存（MVP）；可以 30s 自动草稿到内存。
- **切换 tab 不丢草稿**：activity-page 的 `update()` 在 docs 分支不 `clear(content)`；只在进入 docs 时挂载一次 docs 组件。离开 docs 可保留 DOM 或保存草稿；返回时恢复。`setSegment('docs')` 触发首次加载。
- **刷新时机**：进入 docs、窗口 focus/visibilitychange、任务完成（`agent.phase` 终止）后：`GET docs` + 当前文件的 `stat`/`content`；hash 变化且本地无 dirty → 自动更新预览；有 dirty → 提示外部已变。MVP 可选 2–3s 轮询，完整版换 WS。
- **加宽**：建议 1440 宽下 `--activity-w` 约 420–520px（chat 仍 ≥ 600px）；1100–1279 宽时 chat 会偏窄，建议 docs 直接以全屏 sheet 打开或允许折叠 rail。V94 的 1264 布局断言需要更新。
- **PDF 视图**：`api.fetchDocBytes(path)`（复用 `downloadArtifact` 的 headers 模式，返回 `Blob`）→ `URL.createObjectURL`；组件 `destroy`/切换文件时 `revokeObjectURL`；`iframe` 用 `iframe.src = blobUrl`（不要走 `el` 的 attrs src 白名单）。`loading` 时显示占位；失败显示「用下载按钮打开/新标签打开」。
- **无障碍**：tab 沿用现有 roving tabindex/方向键；编辑器有 label；PDF iframe 有 `title`；冲突提示 `role=alert`；按钮有可见文本/aria-label。
- **i18n**：所有新增文案（包括错误/冲突/加载/空态/保存成功）加 zh/en 两套；不要在 JS 硬编码中文。
- **CSP**：只加 `frame-src 'self' blob:`；保留 `object-src 'none'`。`frame-ancestors 'none'` 在 meta 中浏览器会忽略并产生一条既有 console 警告，V94 的 `isBenignConsole` 已忽略它，不必改。

### 2.4 复用点清单（精确）

| 复用点 | 文件:行 | 用途 |
|---|---|---|
| 右栏 push/抽屉/1100 断点/aria | [`app.js`](web/js/app.js#L1412-L1416)、[`#L4438-L4468`](web/js/app.js#L4438-L4468)、[`#L6457-L6476`](web/js/app.js#L6457-L6476)、[`#L6690-L6700`](web/js/app.js#L6690-L6700) | 文档 tab 复用同一开合与断点语义；加宽只改 CSS 变量/类 |
| 右栏 tab 框架/ARIA/空态/卡片 | [`activity-page.js`](web/js/components/activity-page.js#L163-L287)、[`#L362-L380`](web/js/components/activity-page.js#L362-L380) | 加 `docs` segment；空态/加载样式可复用 |
| 2×2 tab CSS / 面板宽度 | [`v74-shell.css`](web/css/v74-shell.css#L162-L221)、[`tokens.css`](web/css/tokens.css#L99) | 5-tab 适配；docs 加宽 |
| 交付物列表接口（即 workspace 文件列表） | [`server.js`](mirror-gateway/server.js#L6677-L6703)、[`artifacts/store.js`](mirror-gateway/artifacts/store.js#L142-L176) | docs 列表的后端基础；路径安全/排除规则直接沿用 |
| 上传保存与 PDF 工具 | [`uploads/store.js`](mirror-gateway/uploads/store.js#L260-L323)、[`#L408-L535`](mirror-gateway/uploads/store.js#L408-L535) | uploads 列表/读取校验；PDF 只读；文本抽取不进文档显示路径 |
| API client 的认证 fetch/Blob 下载 | [`api-client.js`](web/js/net/api-client.js#L156-L198)、[`#L587-L610`](web/js/net/api-client.js#L587-L610) | 新 docs 方法；PDF bytes→Blob；身份 header 一致 |
| 安全 DOM 构造 | [`dom.js`](web/js/utils/dom.js#L195-L284) | 所有 UI 节点；注意 iframe src 白名单 |
| Markdown 渲染 | [`markdown.js`](web/js/utils/markdown.js#L474-L479) | MD 预览，无需 marked |
| Sheet（窄屏全屏文档） | [`sheet.js`](web/js/components/sheet.js#L8-L100) | `<1100` 的文档全屏承载；Esc/backdrop 已有 |
| i18n | [`i18n.js`](web/js/i18n.js#L484-L493) | zh/en 字典 |
| DSH 工具与策略 | [`agent-runner.js`](mirror-gateway/agent-core/agent-runner.js#L1858-L1863)、[`subagent-policy.patch.yml`](mirror-gateway/agent-core/subagent-policy.patch.yml) | 在 always-on patch 中启用 `fs-observation-policy` |
| 测试脚手架 | [`v94-ui-verify.mjs`](.lead-chrome-test/v94-ui-verify.mjs)、[`v47-http-regression-test.mjs`](tests/v47-http-regression-test.mjs#L406-L476) | CDP/UI 与离线 HTTP 回归 |
| **不复用** | [`browser-viewport.js`](web/js/components/browser-viewport.js#L4-L6)；[`pdf-text.js`](mirror-gateway/uploads/pdf-text.js#L204) | 前者是 screencast canvas；后者只抽文本 |

### 2.5 明确不做（本轮）

- CRDT/OT、多人光标、离线合并、多端同步（COEDIT-RESEARCH 已论证 MVP 不需要）。
- PDF 版面编辑/批注（只读 viewer；批注 sidecar 属于完整版/未来）。
- DOCX/XLSX 原生渲染/编辑。
- 代码运行/终端（DSH 已有 bash，但侧边栏不做执行器）。
- 语法高亮（MVP）；vendor highlight.js/marked 均不需要。
- 新增文档 MCP 工具（完整版可选；首版用 DSH 自带工具 + observation policy + 侧边栏 CAS）。

---

## 3. 工期估算

**口径**：1 轮 = 1 个 agent 迭代（实现 + 自测 + 修复），20–40 分钟；基线：仓库 91 个提交、`web/js/**` 约 34k 行、`mirror-gateway/**/*.js` 约 41k 行、31 个 `tests/*.mjs`、15 个 `v9x` Chrome 验证脚本、71 个根目录 md 文档。项目累计约 90+ 轮。

### 3.1 拆任务

| # | 任务 | 1 轮(20–40min)可完成? | 最小 | 完整 | 说明 |
|---|---|---|---|---|---|
| 1 | 后端 docs 存储/路由：合并 artifacts + uploads 列表；文本读取 + hash revision；raw PDF | 可行 | 1 | 1 | 沿用 artifactStore 扫描/校验；新增 uploads 列表遍历；加 readJsonBody 分流 |
| 2 | 后端保存：CAS + 原子写 + 路径/大小/编码限制 + 单测 | 紧但可行（建议独立一轮） | 1 | 1–2 | 并发 mutex、tmp+rename、409 语义；tests/v98-docs-test.mjs |
| 3 | 前端 docs tab + 文件列表 + API client + docs 控制器 + 5-tab CSS/加宽 | 可行 | 1 | 1 | 两个 activity 实例共享状态；activity-page update 分支；i18n 键 |
| 4 | 查看/编辑：MD 预览 + 代码 textarea/行号 + dirty + 保存 + 409 冲突 UI | 一轮偏紧，建议 2 轮 | 1–2 | 1–2 | 不改现有 cards 渲染；防重建丢光标 |
| 5 | PDF：fetch→Blob→iframe + CSP + fallback + revoke | 可行 | 0.5–1 | 1 | 本次已实测；CSP 一行；窄屏 sheet |
| 6 | i18n zh/en + 无障碍 + 窄屏/加宽细节 | 可行 | 0.5 | 1 | 文案/焦点/键盘 |
| 7 | AI 侧：在 always-on patch 启用 fs-observation-policy + 真实/离线 smoke + 回滚预案 | 可行 | 0.5–1 | 1 | 需验证 DSH 真的拒绝 stale 写入；关注模型适应成本 |
| 8 | 协同增强：整数 revision/history/回退（按 COEDIT-DESIGN，惰性对账 + 记录 + UI） | 否（需 2 轮） | — | 2 | 依赖协议定稿；不与最小版抢跑 |
| 9 | 实时/差异：watcher 或轮询 + WS `doc.updated` + AI 修改提示/diff | 否（需 2 轮） | — | 2 | 正确性可先由哈希 CAS 保证；这层是体验/可见性 |
| 10 | 可选：文档 MCP 工具（status/diff/suggest） | 否（可选 0–2 轮） | — | 0–2 | 首版建议不做；做则需 socket 白名单/工具契约测试 |
| 11 | UI headless 验证脚本 + 修复 | 可行 | 1 | 1 | 复用 V94/V95/V96；截图证据 |
| 12 | 安全复核 + run-all 全量回归 + 文档（CONTRACTS/README 等） | 可行 | 0.5–1 | 1 | 不改用户其他文档归属；由 lead 协调 |

**合计（按范围）**

- **最小可演示版（子集 1,2,3,4,5,6,7,11,12，不含 8/9/10）**：表内合计 **7–9.5 轮**，按 **7–9 轮**排（建议按 8 轮排）。
  - 建议排期：第 1 轮后端读+写（如太紧拆 2 轮）；第 2 轮前端 tab/列表/控制器；第 3–4 轮 MD/代码编辑 + PDF；第 5 轮 AI policy + smoke；第 6 轮 i18n/窄屏/冲突打磨；第 7 轮 UI 验证与修复；第 8 轮缓冲区。
- **完整版（含 8/9/11/12 的完整形态，10 可选）**：不含 #10 为 **13–15 轮**；含 #10 为 **13–17 轮**。建议排 14–15 轮；#10 要明确为额外范围。
- **占项目比例**：7–9 / 91 ≈ **7.7–9.9%**（表内上限 9.5 → 10.4%）；13–17 / 91 ≈ **14.3–18.7%**。测试文件新增约 1 个（31 → 32，另加 `.lead-chrome-test/v98-*` 验证脚本不算自动套件）。
- **墙钟时间**：仅按 agent 轮次 20–40 分钟计，最小约 2.3–6 小时，完整约 4.3–11.3 小时（不含等待 review/网关重启/真实模型 live 验证）。

### 3.2 最小可演示版定义

- 桌面 1440 右栏出现「文档」tab；可看当前会话 workspace + uploads 的文件列表。
- 点击 MD → 安全渲染预览；点击代码/文本 → 可编辑 textarea（行号/等宽/保存）；点击 PDF → 浏览器内渲染（只读）。
- 保存带 `baseRevision`：外部（AI/其他）修改后保存返回 409，UI 提示重新加载，不静默覆盖。
- 启用 DSH `fs-observation-policy`：AI 在用户保存后尝试写旧版本会被拒绝并重读。
- 切换 tab/语言/1264 布局无横向溢出；新代码有离线测试与 headless UI 证据。

### 3.3 完整体定义

在最小版之上：整数 revision/历史/回退（按 `COEDIT-DESIGN.md`）；watcher 或轮询 + WS 实时刷新；AI 修改的 diff/提示（或文档 MCP 工具）；更完整的 uploads 搜索/过滤、错误态、移动端 sheet、a11y；完整回归与安全复核。**仍不做 CRDT/OT/PDF 编辑。**

### 3.4 Go / No-Go

- **最小可演示版：GO。** 复用点明确、PDF 路径已实测、后端工作量和风险可控；7–9 轮占项目约 8–10%。
- **完整版：GO（有条件）。** 条件：① `COEDIT-DESIGN.md` 定稿后确认整数 revision/历史协议；② 接受「PDF 只读、AI 写保护对 bash 不完美」的边界；③ 若要做 #10 MCP 工具，单独排 2–3 轮并更新工具契约/白名单。
- **No-Go：** 在本轮做 CRDT/OT/多人实时、PDF 版面编辑、DOCX 原生编辑、或把侧边栏改造成完整 IDE。这些会显著超出 13–17 轮并牵动现有产品定位。

---

## 4. 风险与待验证事项

1. **`COEDIT-DESIGN.md` 未定稿**：整数 revision/历史/建议协议可能与本文的内容哈希最小方案不同；最小版先只承诺 `baseRevision` 字符串 CAS，完整版再对齐，避免返工。
2. **面板宽度/5-tab 布局**：当前 240–320px 不适合文档；加宽会影响 1264/1100 的聊天宽度和 V94 断言。需要 UI 实测（1440/1264/1100）并更新回归脚本。
3. **AI 策略启用**：需验证 `--patch` 覆盖 `fs-observation-policy` 生效；可能改变真实模型行为（更多 read 调用）；保留一键回滚（移除 patch 行）。`bash` 可绕过保护。
4. **上传文件列表**：现无接口，新增时要确保只列 `uploads/` 直接子文件，不暴露 `uploads/parts/`、`.meta.json`；不要返回 host 路径；权限与 artifacts 一致。
5. **保存并发/原子性**：Node 内 mutex 只覆盖网关进程；DSH/bash 是独立进程，仍有极小 TOCTOU 窗口；用 hash CAS + 原子 rename 把风险降到可接受，并在错误信息里引导重读。
6. **PDF 测试**：headless Chrome 已验证 blob iframe 渲染，但插件 DOM 不可查；移动端 iframe PDF 兼容性需人工验证；`Content-Disposition: attachment` 的 raw 路由如果直接被顶层打开会触发下载，blob 路径不受影响。
7. **网关运行态**：当前 `:8790` 未重启到新代码；新增路由/改 CSP 后需重启并重新验证（现有运行中的前端不会自动加载新文件）。
8. **安全**：文档保存入口可能成为新的写入口；必须保持路径遍历/符号链接/敏感文件名/大小限制/UTF-8 校验，并加针对性测试；`STALE_REVISION` 不能吞掉当前内容导致覆盖。
9. **体积**：`GET docs` 合并 uploads 时避免扫描 `uploads/parts` 大目录；文本读取/保存设上限；PDF blob 内存占用（8MB 上限可接受）。

---

## 5. 验证计划（实施后）

**后端（新 `tests/v98-docs-test.mjs`，离线）**

- 当前会话列表包含 workspace 文件（md/js/py/pdf…）与 `uploads/` 直接子文件；不含 `uploads/parts`、隐藏、敏感名、`node_modules`、其他会话/用户文件。
- 文本读取返回 `revision` 且等于内容哈希；两次读取不变；外部改文件后变化。
- 保存成功：内容落盘、revision 更新、baseRevision 不匹配 → 409 `STALE_REVISION` 且文件保持原样；无 baseRevision/空路径/`..`/绝对路径/符号链接 → 400/403；`uploads/` 不可写；二进制/超限 → 4xx。
- `POST` body 超过 docs 限制 → 413；不影响其他 64KB 路由。
- PDF raw 返回 `application/pdf` 且字节一致；`Content-Disposition` 符合预期。
- 鉴权头/会话隔离：用户 A 看不到/改不到用户 B 的文档。
- （若启用 policy）离线/真实 DSH smoke：写现有文件不先 read 失败；read 后改文件再 edit 失败并提示重读；新文件 write 成功；移除 patch 回滚后恢复旧行为。

**UI（`.lead-chrome-test/v98-docs-ui.mjs`，复用 V94/V95/V96）**

- 1440：右栏 5 个 tab 含文档；tab ARIA/id 唯一；docs 激活时面板加宽且无横向溢出；切回其他 tab 再回 docs 草稿还在。
- 新用户 + 预置 workspace 文件/上传 PDF：列表项齐全；MD 预览安全（无脚本执行）；代码 editable、行号正确、保存成功（API 读回一致）；注入外部修改后保存出现冲突提示；PDF iframe src 为 blob: 且截图为非空渲染。
- 401/登录门场景（若开启）：PDF 仍能通过 fetch+headers 加载；直接 iframe 不可用（说明为何用 blob）。
- 英文界面：新增文案无 CJK；1264/1100 宽度无溢出；console/异常仅既有 `frame-ancestors` 无害警告。
- 截图证据命名 `v98-docs-*.png`；结果日志。

---

## 6. 本次实验记录（只读）

- 脚本：[`.lead-chrome-test/v98-pdf-iframe-test.mjs`](.lead-chrome-test/v98-pdf-iframe-test.mjs)
  - 运行：`cd /home/aoi/bishe/dockerdemo && node .lead-chrome-test/v98-pdf-iframe-test.mjs`
  - 内容：本地临时 HTTP 服务提供测试 HTML/PDF；headless Chrome `--headless=new` + CDP；4 个场景截图；不访问业务数据；不修改仓库产品文件。
- 证据截图：
  - [`v98-pdf-blob-iframe.png`](.lead-chrome-test/v98-pdf-blob-iframe.png)：加 `frame-src 'self' blob:` 后 blob PDF 正常渲染。
  - [`v98-pdf-sameorigin-iframe.png`](.lead-chrome-test/v98-pdf-sameorigin-iframe.png)：同源 inline PDF iframe 渲染。
  - [`v98-pdf-direct.png`](.lead-chrome-test/v98-pdf-direct.png)：顶层 PDF 渲染。
  - [`v98-pdf-blocked-product-csp.png`](.lead-chrome-test/v98-pdf-blocked-product-csp.png)：产品 CSP（无 frame-src）下 blob iframe 被拦截（控制台报错已记录）。
- 本实验只验证浏览器能力与 CSP 行为；**不证明** DSH policy 启用、认证 fetch 路径、或 UI 集成已可用，这些列为实施后的验证项。

---

## 7. 主要参考文件

- 前端：[`web/index.html`](web/index.html)、[`web/js/app.js`](web/js/app.js)、[`web/js/components/activity-page.js`](web/js/components/activity-page.js)、[`web/js/components/browser-viewport.js`](web/js/components/browser-viewport.js)、[`web/js/components/sheet.js`](web/js/components/sheet.js)、[`web/js/components/task-trace.js`](web/js/components/task-trace.js)、[`web/js/utils/dom.js`](web/js/utils/dom.js)、[`web/js/utils/markdown.js`](web/js/utils/markdown.js)、[`web/js/net/api-client.js`](web/js/net/api-client.js)、[`web/js/i18n.js`](web/js/i18n.js)、[`web/css/v74-shell.css`](web/css/v74-shell.css)、[`web/css/tokens.css`](web/css/tokens.css)、[`web/css/layout.css`](web/css/layout.css)。
- 后端：[`mirror-gateway/server.js`](mirror-gateway/server.js)、[`mirror-gateway/artifacts/store.js`](mirror-gateway/artifacts/store.js)、[`mirror-gateway/uploads/store.js`](mirror-gateway/uploads/store.js)、[`mirror-gateway/uploads/pdf-text.js`](mirror-gateway/uploads/pdf-text.js)、[`mirror-gateway/library/store.js`](mirror-gateway/library/store.js)、[`mirror-gateway/knowledge/store.js`](mirror-gateway/knowledge/store.js)、[`mirror-gateway/agent-core/agent-runner.js`](mirror-gateway/agent-core/agent-runner.js)、[`mirror-gateway/agent-core/event-stream.js`](mirror-gateway/agent-core/event-stream.js)、[`mirror-gateway/agent-core/subagent-policy.patch.yml`](mirror-gateway/agent-core/subagent-policy.patch.yml)。
- 协同/协议：[`COEDIT-RESEARCH.md`](COEDIT-RESEARCH.md)（`COEDIT-DESIGN.md` 以 v98-coedit-deep 输出为准）。
- DSH 运行包（只读证据）：`dsh-standalone/.dsh-home/profiles/headless/package.json`、`dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/@deepseek-ai/dsh-tool-fs/README.md`、`.../dsh-fs-observation-policy/README.md`、`.../dsh-base/cordis.patch.yml`、`.../dsh-workspace-changes/README.md`。
- 验证脚本/报告：[`V94-UI-CHECK.md`](V94-UI-CHECK.md)、[`V95-UI-RECHECK.md`](V95-UI-RECHECK.md)、[`.lead-chrome-test/v94-ui-verify.mjs`](.lead-chrome-test/v94-ui-verify.mjs)、[`tests/run-all.mjs`](tests/run-all.mjs)、[`tests/v47-http-regression-test.mjs`](tests/v47-http-regression-test.mjs)。
