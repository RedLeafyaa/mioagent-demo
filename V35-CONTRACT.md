# v3.5 契约（并行开发用，禁止改本文件）

目标：补齐与 Gemini 的差距（**不做「对话/任务」双模式**）。
所有存储都在 gateway 侧、按 `tenant + user` 隔离（conversationId 只在需要时用）。
存储文件统一放 `mirror-gateway/.data/*.json`，写入用「临时文件 + rename」原子写。

> 分工与独占路径见每个子代理的任务书；**跨路径一律不许改**。

---

## A. 后端模块（新建文件）

### A1. `mirror-gateway/memory/store.js`（agent-v35-runner 负责）
```js
export class MemoryStore {
  get(ctx)            // -> { enabled:boolean, customInstructions:string, memories:[{id,text,createdAt}] }
  set(ctx, patch)     // patch:{enabled?,customInstructions?,memories?} -> 保存后的 memory 对象
  addItem(ctx, text)  // -> {ok, memory}   去重、最多 50 条
  removeItem(ctx,id)  // -> {ok, memory}
}
```
- ctx 形状：`{tenantId,userId,conversationId}`（缺省用 'default'）。
- 存储 key：`${tenantId}\0${userId}`。

### A2. `mirror-gateway/skills/store.js`（agent-v35-runner 负责）
```js
export class SkillStore {
  list(ctx)                         // -> [{id,name,description,instructions,createdAt,updatedAt}]
  add(ctx,{name,description,instructions}) // -> {ok:true, skill}  | {ok:false,error,message}
  remove(ctx,id)                    // -> {ok:true} | {ok:false,error}
}
```
- 校验：name 1..60、description ≤300、instructions ≤8000；每人最多 30 个；同名拒绝。
- 存储 key 同上。

### A3. `mirror-gateway/library/store.js`（agent-v35-data 负责）
```js
export class LibraryStore {
  list(ctx,{kind}={})      // -> [{id,kind,title,text,name,mime,size,url,createdAt,conversationId}]
  add(ctx,item)            // item:{kind,title,text?,name?,mime?,size?,url?} -> {ok,item}
  remove(ctx,id)           // -> {ok}
}
```
- kind ∈ `document | file | capture | style`；每人最多 200 条（超出丢最旧）。
- 文本截断 20000 字。

### A4. `mirror-gateway/uploads/store.js`（agent-v35-data 负责）
```js
export class UploadStore {
  save(ctx,{name,mime,dataBase64}) // -> {ok,file:{id,name,mime,size,path,relPath}} | {ok:false,error,message}
}
```
- 写到该会话工作区：`<stableWorkspace(userId,conversationId)>/uploads/<id>-<safeName>`（从 `../agent-core/agent-runner.js` import `stableWorkspace`，**agent-v35-runner 必须导出它**）。
- base64 解码后 ≤ 8MB；name 只保留 `[A-Za-z0-9._-]`，截 80 字符。

### A5. `mirror-gateway/scheduler/store.js`（agent-v35-data 负责）
```js
export class SchedulerStore {
  list(ctx)                                   // -> [{id,prompt,schedule,enabled,conversationId,createdAt,lastRunAt,nextRunAt}]
  add(ctx,{prompt,schedule,conversationId})   // -> {ok,item} | {ok:false,error,message}
  remove(ctx,id)                              // -> {ok}
  setEnabled(ctx,id,enabled)                  // -> {ok,item}
  due(nowMs)                                  // -> [{ctx:{tenantId,userId,conversationId}, item}]
  markRun(ctx,id,nextRunAtIso)                // -> 更新 lastRunAt/nextRunAt
}
```
- `schedule`：`{type:'once', date:'YYYY-MM-DD', time:'HH:MM'}` 或 `{type:'daily', time:'HH:MM'}` 或 `{type:'weekly', weekday:0-6, time:'HH:MM'}`（本地时区 Asia/Shanghai）。
- nextRunAt 用 ISO 字符串；`due()` 返回 `enabled && nextRunAt <= now` 的项。
- prompt ≤ 2000。

### A6. `mirror-gateway/share/store.js`（agent-v35-data 负责）
```js
export class ShareStore {
  create(ctx,{title,messages}) // messages:[{role,text}] -> {ok,id,createdAt}
  get(id)                      // -> {id,title,messages,createdAt} | null
}
```
- id 用 12 位随机 hex；messages 截断每条 8000 字、最多 200 条。

### A7. `mirror-gateway/connectors/store.js`（agent-v35-data 负责，扩展现有文件）
`add(ctx, {name, url, headers, authType, token, oauthClientId, oauthClientSecret, tokenUrl})`
- `authType`: `'none'|'bearer'|'oauth'`；`bearer` 用 `token` 生成 `Authorization: Bearer <token>`；
  `oauth` 用 `tokenUrl + oauthClientId + oauthClientSecret` 做 client_credentials 换 token（存 accessToken/expiresAt，过期时在 buildPatchFor 里刷新）。
- `headers` 额外自定义 header（对象，最多 10 个，值 ≤2000）。
- `buildPatchFor(ctx)` **改成 async**（因为要刷新 token），返回 patch 路径或 null；patch 里为每个 connector 输出 `headers:`（YAML 安全转义）。
- `list()` 返回时**脱敏**：`oauthClientSecret`/`token`/`accessToken` 不返回，只返回 `hasToken:true/false`。

### A8. `mirror-gateway/agent-core/agent-runner.js`（agent-v35-runner 负责）
- **导出** `stableWorkspace(userId, conversationId)`。
- `runAgentTask(opts)` 新增：
  - `opts.promptPrefix`：字符串，写在 stdin prompt 之前（`promptPrefix + prompt`）。
  - `opts.model`：`{provider, model}`，生成一个临时 patch 文件覆盖 `agent-default-model` 并追加 `--patch`。
  - 保留现有 `connectorPatchPath`、`extraPatchPath` 行为。

---

## B. HTTP API（agent-v35-api 在 `mirror-gateway/server.js` 实现）

所有接口都走 `userContextFrom(req, body)` 拿 ctx；响应统一 `{ok:true,...}`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/mirror/memory` | `{ok, memory}` |
| PUT | `/api/mirror/memory` | body `{enabled?,customInstructions?,memories?}` → `{ok,memory}` |
| POST | `/api/mirror/memory/items` | body `{text}` → `{ok,memory}` |
| DELETE | `/api/mirror/memory/items/:id` | → `{ok,memory}` |
| GET | `/api/mirror/skills` | `{ok, skills}` |
| POST | `/api/mirror/skills` | body `{name,description,instructions}` → 201 `{ok,skill}` |
| DELETE | `/api/mirror/skills/:id` | → `{ok}` |
| GET | `/api/mirror/scheduled` | `{ok, items}` |
| POST | `/api/mirror/scheduled` | body `{prompt,schedule,conversationId}` → 201 `{ok,item}` |
| DELETE | `/api/mirror/scheduled/:id` | → `{ok}` |
| POST | `/api/mirror/scheduled/:id/toggle` | body `{enabled}` → `{ok,item}` |
| GET | `/api/mirror/library` | `{ok, items}`（可带 `?kind=`） |
| POST | `/api/mirror/library` | body `{kind,title,text,name,mime,size,url}` → 201 `{ok,item}` |
| DELETE | `/api/mirror/library/:id` | → `{ok}` |
| POST | `/api/mirror/uploads` | body `{name,mime,dataBase64}` → 201 `{ok,file}` |
| POST | `/api/mirror/share` | body `{title,messages}` → `{ok,id,url:'/share/<id>'}` |
| GET | `/api/mirror/models` | `{ok, default, models:[{id,label,provider}]}` |
| GET | `/share/:id` | 公开 HTML 页（转义文本），无鉴权 |

`POST /api/mirror/connectors` 接受新字段（A7）并原样传给 `connectorStore.add`。

### 任务创建扩展（`handleTaskCreate`）
- body 新增 `model`（字符串 id）与 `attachments`（`[{name,path}]`）。
- 在 `runTaskInBackground` 调 `core.runAgentTask` 前组装 `promptPrefix`：
  ```
  [使用者記憶]
  - ...
  [自訂指令]
  ...
  [技能]
  - 名称：描述
    指令：...
  [附件]
  - /abs/path 文件名
  [提示]
  你可以使用 subagent 工具把可并行的子任务交给子代理，主代理负责整合结果。
  ```
  （各段非空才输出；总长 ≤ 6000 字。）
- 把 `model` 转成 `{provider:'deepseek-official', model}` 传给 `runAgentTask`。
- 任务结束时若 `result.finalText` 非空 → `libraryStore.add(ctx,{kind:'document',title:prompt.slice(0,60),text:finalText,conversationId})`（忽略失败）。

### 调度器（server.js）
- `setInterval(30_000)`：`schedulerStore.due(Date.now())` → 对每项用**现有任务管线**起任务（抽出 `startAgentTask(ctx,{prompt,...})` 复用），prompt 前缀 `[排定任務] `；然后 `markRun`。
- 需要能找到该 conversation 的 dshSessionId（`tenantRegistry.dshSessionFor(ctx)` 已有）。

### 模型列表
- `GET /api/mirror/models` 返回固定清单（provider 都是 `deepseek-official`）：
  `deepseek-v4.1-flash`(DeepSeek-V4.1-Flash), `hy4flash-free`(HY4 Flash Free), `kimi-k3.1-pro`(Kimi K3.1 Pro), `glm-5.4`(GLM-5.4), `minimax-m4`(MiniMax M4), `deepseek-v4.1-pro`(DeepSeek-V4.1-Pro)。
- 需要把这几条加进 `dsh-standalone/.dsh-home/cordis.patch.yml` 的 `llm-deepseek.config.models`（每条 `{id,name,contextWindow:1000000,inputModalities:[text,image]}`）——**这一步由 lead 做，agent-v35-api 不用改**。

---

## C. 前端（agent-v35-ui 负责，`web/*` 全部）

### C1. `web/js/utils/markdown.js`（新建）
- `export function renderMarkdown(text)` → 返回 DocumentFragment/元素，**只用 el()/textContent，禁止 innerHTML**。
- 支持：段落、`**粗体**`、`*斜体*`、`` `行内代码` ``、```代码块```、`- / 1.` 列表、`| 表格 |`（表头分隔行）、`> 引用`、`[文本](https://...)` 链接（只允许 http/https，target=_blank rel=noopener）。
- 纯文本安全：任何 HTML 都当文本显示。

### C2. 引用来源
- `chat-stream.js` 的 agent 气泡用 `renderMarkdown` 渲染。
- 从消息文本里提取所有 http(s) 链接（去重，最多 6 个）→ 气泡下方渲染「來源」chip 行（点击新窗口打开）。

### C3. 消息操作（agent 气泡下，hover 显示）
- 复制（navigator.clipboard，失败 fallback toast）、重试（把该消息之前的 user 文本重新 `sendPrompt`）、編輯（把该 user 文本填回输入框并 focus）、讚/踩（POST `/api/mirror/feedback` 可选；没有就本地记录 + toast）、分享（POST `/api/mirror/share`，复制链接）。
- user 气泡：編輯。

### C4. 输入区
- 📎 上传：`<input type=file>` → FileReader 转 base64 → `api.uploadFile` → 显示附件 chip（可删）→ 发送时 body 带 `attachments:[{name,path}]`。
- 🎤 语音输入：`webkitSpeechRecognition`（lang zh-CN），不支持则 toast 说明。
- 模型选择：`GET /api/mirror/models` → 下拉（放在输入框右侧/更多菜单），发送时 body 带 `model`。
- `@` 提及：输入 `@` 弹出连接器/技能候选（来自 `/api/mirror/connectors` + `/api/mirror/skills`），选中后插入 `@名称` 文本（纯文本，不做特殊解析）。

### C5. 新页面 + 侧栏入口
- 侧栏加：`技能`、`已排定`、`媒體庫`（用现有图标：`sparkles`/`clock`/`folder`）。
- 页面组件（新文件）：
  - `web/js/components/skills-page.js` — 列表 + 新建（名称/描述/指令）+ 删除。
  - `web/js/components/scheduled-page.js` — 列表 + 新建（prompt + 每天/每周/一次 + 时间）+ 开关 + 删除。
  - `web/js/components/library-page.js` — 按 kind 分组/筛选 + 删除 + 点击展开文本。
- `app.js`：注册这些页面到 `pages`、`setView` 能切、侧栏按钮可用。
- `web/css/v35.css`（新建）+ `index.html` 引用。

### C6. 设置里加「個人化記憶」
- 开关（enabled）、自定义指令 textarea、记忆条目列表（可加/删）。
- 调 `GET/PUT /api/mirror/memory`、`POST /api/mirror/memory/items`、`DELETE /api/mirror/memory/items/:id`。

### C7. 连接器面板加认证
- 表单加：认证方式（无/Bearer/OAuth 客户端凭据）、token、OAuth clientId/clientSecret/tokenUrl。

---

## D. 约束（所有 agent）
- 零构建 ES Modules；`web/js` 内 **禁止 `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`eval`/`new Function`**；URL 只允许 http/https。
- 后端零 npm 依赖（Node 24 内置模块）。
- 所有新 JS 必须 `node --check` 通过。
- 不要改 `CONTRACTS.md` / `README.md` / `AGENT-FLOW.md` / 本文件（lead 最后统一写文档）。
- 不要重启 8790 网关（lead 统一重启联调）。
- 完成后四行汇报：改了什么 / 怎么验证的 / 遗留 / 未改哪些路径。
