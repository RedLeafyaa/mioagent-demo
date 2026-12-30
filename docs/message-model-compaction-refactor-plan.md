# MioAgent 消息模型、压缩规则与交互修复重构方案

> **适用范围**：本次正式版发布前的精简架构重构。
> **核心边界**：本次**不实现** Agent 群聊、贴吧式看板与内部即时通信业务，也**不提前创建未定型的空表**；只把现有普通模式（单聊）的数据模型与消息契约彻底正交化，修完当下全部 Bug，同时确保未来接入群聊与双内部协作系统时**零推翻普通模式、零破坏 KV-Cache**。

---

## 一、背景与根因诊断

当前实测暴露的 4 个问题并非孤立缺陷，而是同一个底层设计问题与两个局部疏漏叠加的结果：

| # | 现象 | 源码根因 |
|---|---|---|
| 1 | 压缩摘要出现在聊天记录中，且长成「用户发出的右对齐气泡」 | `apps/mio-node/src/dsh-runner.ts` 中 `getConversationActivity` 使用了二元映射 `m.role === 'assistant' ? 'agent' : 'user'`，`role: 'summary'` 被误归为 `'user'` |
| 2 | 极短对话执行 `/compact` 后看起来仍是一模一样的原文 | DSH 原生 `dsh-compaction-basic` 的防膨胀护栏拒绝提交「不比原文更短」的摘要（`summary is not smaller than the shadowed content`），而 MioAgent 捕获失败后没有判断「无需压缩」，直接进入了 `fallback` 原文拼接（每条截 120 字） |
| 3 | 紧接着第二次 `/compact` 套娃输出 `- summary: [上下文摘要]...` | `storage.ts` 的 `getAncestorChain(..., { stopAtSummary: true })` 会把上一次的 `summary` 节点本身作为长度 `1` 的数组返回；上层未过滤摘要节点本身，又落入 `fallback` 原文拼接 |
| 4 | 拖动网页内的 `M` 头像图标误弹出「松开鼠标上传文件或图片」遮罩 | Chromium 拖动任意 `<img>` 时 `dataTransfer.types` 会自动携带 `'Files'`；站内头像未禁拖，且全局 `dragenter`/`dragover` 监听未排除页面内部发起的拖拽 |

**深层共同根因**：旧表 `messages` 只有一个扁平的 `role` 字段，把**发送者是谁（身份）、消息是什么（类型）、给谁看（可见性）、如何投影给 LLM** 四件事揉在了一起。每加一种系统消息（子代理唤醒、压缩摘要、系统提示）或切换一次人格，就要靠 `role` 猜测和正则补丁去补漏。

---

## 二、设计原则

1. **本次正式版保持克制**：聚焦解决普通模式（单聊）的消息语义混乱、`/compact` 伪摘要与套娃、以及页内拖拽误触发，不提前塞入未定型的群聊/看板空表。
2. **不框死普通模式，预留干净扩展接缝**：把 `conversations` 与 `messages` 的契约按正交维度拆开。普通模式保持现有阅读质感（Agent 无气泡框、用户右侧气泡）；未来群聊作为**独立页面结构与独立增量模块**接入，直接复用同一套身份快照与消息契约。
3. **不破现有 KV-Cache 体系**：保留 `generation`、`initial_context_snapshot`、`mcp_ver` / `mem_ver` / `skill_ver` / `persona_ver` 增量机制，确保同用户/跨租户新对话首轮 ~98% 缓存命中不受影响。
4. **允许干净重建本地数据库**：开发/测试库可直接清空重建新表结构，避免历史脏数据与冗余兼容分支。

---

## 三、本次正式版数据架构设计（SQLite 精简升级）

> 注：保留 `kv_store` 表不变（租户配置、额度、用户、记忆、技能等继续使用）；仅升级会话指针表与消息节点表，**本次不新增未定型的群聊/看板/内部通信空表**。

### 3.1 `conversations` 表（升级字段）

```sql
CREATE TABLE IF NOT EXISTS conversations (
  conversation_id TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  room_type TEXT NOT NULL DEFAULT 'direct',      -- 'direct' | 'subagent' | 预留 'group'
  kind TEXT NOT NULL DEFAULT 'user',             -- 保留兼容现有接口: 'user' | 'branch' | 'subagent'
  title TEXT NOT NULL DEFAULT '',
  head_message_id TEXT NULL,                     -- 不可变消息树头指针（支持分支 fork）
  parent_conv_id TEXT NULL,
  parent_task_id TEXT NULL,
  fork_at_msg_id TEXT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  role_label TEXT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  result_summary TEXT NULL,
  active_compaction_id TEXT NULL,                -- 指向最新有效 compaction_checkpoint 消息 ID
  mcp_ver INTEGER NOT NULL DEFAULT 0,
  mem_ver INTEGER NOT NULL DEFAULT 0,
  skill_ver INTEGER NOT NULL DEFAULT 0,
  persona_ver INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 1,         -- /compact（真压缩）与 /clear 时递增
  initial_context_snapshot TEXT NULL,
  active_sandbox TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_key, conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_conversations_owner_kind ON conversations (owner_key, kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_parent_task ON conversations (owner_key, parent_task_id);
CREATE INDEX IF NOT EXISTS idx_conversations_owner_room_type ON conversations (owner_key, room_type, updated_at DESC);
```

### 3.2 `messages` 表（正交 4 维字段拆分）

```sql
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  owner_key TEXT NOT NULL,
  parent_id TEXT NULL,                           -- 不可变消息树父节点
  role TEXT NOT NULL,                            -- 兼容 DSH/既有测试投影: 'user' | 'assistant' | 'summary' | 'system'
  kind TEXT NOT NULL DEFAULT 'chat',             -- 语义类型: 'chat' | 'compaction_checkpoint' | 'system_event' | 'internal_wakeup'
  visibility TEXT NOT NULL DEFAULT 'public',     -- 可见性: 'public' | 'llm_only'
  sender_type TEXT NOT NULL DEFAULT 'human',     -- 发送方类别: 'human' | 'agent' | 'system'
  sender_id TEXT NULL,                           -- 稳定 ID（用户 ID / 人格或 Agent ID / 'system:...'）
  sender_name TEXT NULL,                         -- 落盘即固化的显示名快照（改名/换人格不篡改历史）
  sender_avatar TEXT NULL,                       -- 落盘即固化的头像标识/URL 快照
  sender_color TEXT NULL,                        -- 预留身份配色（供未来群聊气泡徽章使用）
  mentions_json TEXT NULL,                       -- 预留 @ 对象数组 JSON（例如 ["agent_arch","user_bob"]）
  content TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',          -- usage / steps / docCards / followups / steered / cancelled 等
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_owner_parent ON messages (owner_key, parent_id);
CREATE INDEX IF NOT EXISTS idx_messages_owner_kind ON messages (owner_key, kind, created_at DESC);
```

### 3.3 四维语义矩阵（彻底消灭混淆）

| 场景 | `role`（兼容） | `kind` | `visibility` | `sender_type` | `sender_id` / `sender_name` |
|---|---|---|---|---|---|
| 用户正常提问 / 插话补充 | `'user'` | `'chat'` | `'public'` | `'human'` | `ctx.userId` / 用户显示名 |
| 助手正常回复 / 中止留痕 | `'assistant'` | `'chat'` | `'public'` | `'agent'` | `activePersonaId` / 当前活跃人格名快照 |
| **真 LLM 压缩检查点** | `'summary'` | `'compaction_checkpoint'` | `'public'` | `'system'` | `'system:compact'` / `'System'` |
| 居中轻量系统事件（如重命名/入群等） | `'system'` | `'system_event'` | `'public'` | `'system'` | `'system:event'` / `'System'` |
| 子代理完成回报 / 中途请示唤醒 | `'user'` | `'internal_wakeup'` | `'llm_only'` | `'system'` | `'system:wakeup'` / `'System'` |

---

## 四、前端消息渲染与模式解耦规范

### 4.1 统一三级判定（彻底取代 `role` 猜测与正则过滤）

前端渲染与后端 `GET /api/mirror/conversations/:id/messages`、`getConversationActivity` 统一遵循以下优先级：

1. **可见性硬过滤**：`visibility === 'llm_only'` 或 `kind === 'internal_wakeup'` → **直接不透出、不渲染**（逐步淘汰正则 `INTERNAL_WAKEUP_PROMPT_RE` 兜底依赖）。
2. **消息类型分流**：
   - `kind === 'compaction_checkpoint'` → 渲染为**居中可折叠细分割线**（`.msg-compact-divider`）：
     - 文案：`── 已压缩此前 N 条对话 · 查看摘要 ▾ ──`
     - 默认折叠不占阅读空间，点击展开 `.msg-compact-body` 以 Markdown 渲染结构化摘要。
     - **禁止**渲染为右对齐用户气泡，**禁止**在其下方挂载追问胶囊（`followup-chips`），**禁止**参与 `lastAgentIdx` 计算。
   - `kind === 'system_event'` → 渲染为居中浅灰轻量提示条（`.msg-system-event`）。
3. **正常聊天 `kind === 'chat'`（按 `room_type` 决定视觉容器）**：
   - **普通模式（`room_type === 'direct'`，本次正式版）**：
     - `sender_type === 'human'` → 右对齐用户气泡。
     - `sender_type === 'agent'` → **保持无气泡框**（编辑纸感开放排版）；作者名优先读取落盘快照 `m.senderName || m.personaName || getActivePersonaName()`，保证切换人格后历史消息作者名不再串改。
   - **未来群聊模式（`room_type === 'group'`，不在本次实现）**：
     - 独立页面容器与样式作用域渲染，不与普通单聊共享气泡开关逻辑。

---

## 五、新版 `/compact` 压缩规则（彻底删除伪摘要拼接）

核心原则：**宁可不压并如实告知用户，绝不伪造比原文还长的拼接摘要，绝不自我套娃。**

```mermaid
flowchart TD
    A["用户触发 /compact 或 POST /api/mirror/compaction"] --> B["读取最新 compaction_checkpoint 之后的纯 kind='chat' 且 visibility='public' 消息"]
    B --> C{"新消息数量 == 0?"}
    C -- "是" --> S1["跳过 · ALREADY_COMPACTED<br/>Toast: 当前上下文已是最新压缩状态，无需重复压缩"]
    C -- "否" --> D{"新消息 < 4 条<br/>或累计字符 < 1,200?"}
    D -- "是" --> S2["跳过 · TOO_SHORT<br/>Toast: 当前对话内容较短，无需压缩"]
    D -- "否" --> E["检查 DSH 池是否存在该会话的空闲热实例"]
    E -- "否" --> S3["跳过 · SESSION_IDLE<br/>Toast: 当前会话尚未进入活跃状态，发一条消息后再试"]
    E -- "是" --> F["调用 DSH compactor.compactNow(agent, AbortSignal.timeout(40s))"]
    F -- "返回 null / not smaller" --> S4["跳过 · NOT_SMALLER<br/>Toast: 当前对话已足够精简，无需压缩"]
    F -- "真异常" --> E1["返回 ok: false<br/>Toast: 压缩失败，请稍后重试"]
    F -- "成功产出结构化摘要" --> G["落盘 kind='compaction_checkpoint'（保留末尾 4 条原文）<br/>更新 active_compaction_id & generation + 1<br/>销毁旧热会话 · 前端渲染居中可折叠分割线"]
```

### 关键收益与不变量

- **4 种跳过态均不写库、不递增 `generation`、不销毁热会话、不破坏 KV-Cache**：
  - 统一返回 `{ ok: true, skipped: true, mode: 'skipped', reason, compactedCount: 0, message }`。
  - 前端收到 `skipped: true` 时**仅弹出温和 Toast**，不向聊天记录插入任何假通知或摘要卡片。
- **彻底删除原 `fallback` 原文拼接分支**：只有 `mode: 'dsh-llm'` 真摘要成功时，才落盘检查点并刷新会话视图拉取新的居中分割线。
- **彻底杜绝套娃**：计算 `freshChats` 时显式排除 `kind === 'compaction_checkpoint'` 与 `visibility === 'llm_only'`，连续触发两次 `/compact` 第二次必命中 `ALREADY_COMPACTED`。
- **客户端超时匹配**：保持前端 `api.compactConversation` 的 `timeoutMs: 60000`（已修复），避免真 LLM 摘要耗时 11–16s 时被默认 15s 中断。

---

## 六、`M` 图标拖动误触发文件上传遮罩修复方案

采用**双层防御**（事件源头阻断 + 全局监听器排除）：

1. **源头禁拖**（`web/css/editorial.css` + 头像 `<img>` 渲染处）：
   - 给 `.brand-mark, .msg-avatar, .msg-avatar img, .avatar-circle, .ed-icon, .sidebar img` 添加：
     ```css
     -webkit-user-drag: none;
     user-drag: none;
     user-select: none;
     ```
   - 给渲染 `M` 图标/头像的 `<img>` 节点显式设置 `draggable: 'false'`。
2. **全局拖拽监听器区分页内/页外拖拽**（`web/js/editorial-app.js`）：
   - 维护模块级标记 `let isInternalDrag = false;`；
   - `window.addEventListener('dragstart', () => { isInternalDrag = true; })`；
   - `window.addEventListener('dragend', () => { isInternalDrag = false; dragDepth = 0; dropOverlayEl.classList.add('hidden'); })`；
   - 在 `dragenter`、`dragover`、`dragleave`、`drop` 顶部统一增加 `if (isInternalDrag) return;`，确保拖动站内任何图片/图标/选中文本均不会误弹出全屏上传遮罩，而从桌面/资源管理器拖入真实文件仍正常工作。

---

## 七、未来扩展预留接缝（仅边界约定，本次不写死）

当你后续正式启动 **Agent 群聊** 开发时，可基于本次升级后的契约**增量挂载**，无需改动普通模式代码：

1. **独立群聊页面结构（`room_type = 'group'`）**：
   - 与普通单聊完全分离的路由/视图组件，采用类微信群聊布局；
   - 面向用户的群聊消息直接复用 `messages` 表的 `sender_type` / `sender_id` / `sender_name` / `sender_avatar` / `sender_color` / `mentions_json`：
     - 自己（当前真人用户）→ 右侧气泡；
     - 拉进来的其他真人 → 左侧气泡 + 真人头像与昵称；
     - 多个平级 Agent → 左侧气泡框 + 各自专属头像、角色名与配色徽章。
2. **成员表（未来增量新增 `room_participants`）**：
   - 维护真人群主（`owner`）、拉进来的真人（`member`）与多个平级 Agent（`peer_agent`）的成员关系与独立配置（模型、人格提示词、工具权限、退群保留历史快照）。
3. **Agent 内部双协作系统（未来增量新增独立表，不污染主群聊 `messages`）**：
   - **贴吧式看板**（`room_board_posts` + `room_board_comments`）：任意 Agent 可发帖、在帖子下盖楼评论并 `@某 Agent` 召唤查看；发帖 Agent（或群主）可关闭帖子（`status='closed'`），默认对 Agent 隐藏，仅在显式要求查看隐藏/已关闭帖时返回。
   - **即时内部通信**（`room_internal_messages`）：类似子代理双向通讯的平级 Agent 点对点私信/请示/交接通道，完全隔离于面向用户的群聊消息流（群主可按需在右侧面板旁观）。
4. **多 Agent KV-Cache 与会话隔离约定**：
   - 同一群聊内每个平级 Agent 拥有独立热会话键 `${roomId}:${agentParticipantId}`，共享同一份全局 L0 静态系统前缀，预计首轮缓存命中率仍可维持 ~98%。

---

## 八、实施清单与验收标准

### 涉及文件（落地时执行）

| 文件 | 改动内容 |
|---|---|
| `apps/mio-node/src/storage.ts` | 升级 `conversations`（`room_type`、`active_compaction_id`）与 `messages` 正交字段 DDL，保留全部既有方法签名兼容；`stopAtSummary` 同时识别 `kind === 'compaction_checkpoint'` |
| `apps/mio-node/src/cluster-adapters.ts` | 同步 `ConversationRecord` 与 `MessageNode` TypeScript 类型定义 |
| `apps/mio-node/src/dsh-runner.ts` | 补齐 4 处 `appendMessage` 新字段写入；修复 `getConversationActivity` 映射与硬过滤；彻底重构 `compactConversationWithLlm`（删除伪摘要拼接，实现 4 态 `skipped`） |
| `apps/mio-node/src/server.ts` | `GET /api/mirror/conversations/:id/messages` 硬过滤 `llm_only`/`internal_wakeup`；`/api/mirror/compaction` 透传 `skipped`/`reason`/`message`/`mode` |
| `web/js/editorial-app.js` | 新增 `compaction_checkpoint` 居中可折叠分割线与 `system_event` 居中提示渲染；作者名优先读取 `senderName` 快照；`/compact` 适配 `skipped` 仅弹 Toast；加入 `isInternalDrag` 拖拽屏蔽与头像 `draggable="false"` |
| `web/css/editorial.css` | 新增 `.msg-compact-divider` / `.msg-compact-body` / `.msg-system-event` 深浅色样式；补齐站内图片/头像 `-webkit-user-drag: none` |

### 验收清单

- [ ] **清空旧库干净重建**：删除 `.mio-node-data/mio.sqlite*` 后重启，新表结构自动创建无报错。
- [ ] **回归全绿**：`npm run test:v4`（3/3）与 `npm run test:v4:arch`（7/7）全部通过。
- [ ] **普通模式排版保持**：单聊中 Agent 无气泡框，用户右侧气泡，切换人格不改变历史发言者姓名，动态追问正常出现。
- [ ] **短对话 `/compact`**：弹出「当前对话内容较短，无需压缩」Toast，不写库、不破热会话、不出现任何伪摘要气泡。
- [ ] **长对话 `/compact` 与防套娃**：真实 8K+ token 对话压缩成功（`mode: 'dsh-llm'`），渲染为居中可折叠细分割线（默认折叠、点开看摘要、无追问胶囊）；紧接着再执行一次 `/compact` 返回 `ALREADY_COMPACTED` 并温和提示，零套娃。
- [ ] **内部消息硬隐藏**：`visibility='llm_only'` / `kind='internal_wakeup'` 绝不出现在聊天记录中。
- [ ] **`M` 图标拖拽**：拖动 `M` 头像或侧边栏图标到输入框区域，绝不触发全屏上传遮罩；从系统拖入真实文件仍正常上传。
