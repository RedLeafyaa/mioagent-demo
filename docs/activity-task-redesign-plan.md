# MioAgent「动态（Activity）」产品设计与执行方案

> **状态**：待用户确认（基于 2026-12-29 对 **Muse** 与 **MioAgent `v20261229v107`** 的 4 类同题实测对比）  
> **目标**：把「动态」从**面向研发的 Turn/子代理调试 Trace**，重构为**以主会话为中心、面向客户、理解「什么是完整任务」的工作报告与交付中心**。

---

## 一、背景与问题诊断（Muse vs MioAgent 实测对比）

2026-12-29 在相同 4 类测试用例下对 **Muse（`https://muse.ai/`）** 与 **MioAgent（`https://agentdemo.mioai.cloud/?v=20261229v107`）** 做了逐项实测，结果如下：

| 用例类型 | 测试 Prompt | Muse 实测表现 | MioAgent `v107` 实测表现 | 核心差距 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 简单常识问答**<br>（非任务） | `你好，用两句话介绍一下光合作用` | 生成 **1 张卡**（`介绍光合作用`）；且因内部查记忆为 0 条，详情摘要误写「没有完成」 | **0 张卡**（`暂无活动记录`，不打扰） | **MioAgent 更合理**：纯聊天/常识问答不该污染动态面板 |
| **B. 联网调研对比** | `查一下 Vite 和 Turbopack 的最新核心特点，对比优缺点并给出选型建议` | **1 张卡**：<br>• 标题提炼为 `对比 Vite 和 Turbopack 选型建议`<br>• 时间轴 14 步均为带对象的人话（`找到 9 个网页结果：Vite 8.0 发布和 Rolldown`）<br>• 详情为自然语言说明，零裸 JSON | **1 张卡**：<br>• 标题硬截断原话（`查一下 Vite 和 Turbopack 的最新`）<br>• 时间轴 **33 步**：暴露 `skill` × 2（红叉）+ **29 行重复** `安全抓取公开网页`<br>• 右侧整段裸 JSON（`{"ok":true,...}`） | 面向研发的调试日志，客户无法快速看懂做了什么、引用了哪些来源 |
| **C. 复合调研 + 文档交付** | `帮我同时做两件事：1. 调研 Python FastAPI 与 Go Gin 的性能与生态对比；2. 整理成一份简洁的技术选型对比文档（Markdown）。` | **严格 1 张卡**：<br>• 标题 `对比 FastAPI 与 Gin 技术选型`<br>• 执行中副标题实时推进（调研 → 撰写 → 校验）<br>• 「已完成」右侧直接给出 **2 句摘要 + 可预览 `fastapi-vs-gin-tech-selection.md` 交付卡** | **裂成 3 张平级卡**（1 主卡 + 2 子代理卡）：<br>• 主卡停在第一轮派单说明，**子代理完成后主卡永远不收口**<br>• `性能调研员` 单卡塞入 **46 行** `安全抓取公开网页` + `todo_write` / `skill`<br>• 文档只发聊天，右侧「文档」Tab 为 0 | 按 **LLM Turn / 子代理进程** 建卡，而不是按 **用户的 1 个完整任务** 建卡 |
| **D. 记忆 / 偏好写入** | `记住我平时偏好简洁的要点式回答，以后总结都控制在 5 条以内` | **1 张卡**：<br>• 标题 `记录简洁回答偏好`<br>• 时间轴：`已开始` → `已编辑 ~/MEMORY.md 记录回答偏好` → `已完成`<br>• 右侧清晰展示写入的偏好内容 | **1 张卡**：<br>• 标题硬截断原话<br>• 时间轴：`操作工作区与记忆` × 2<br>• 右侧裸 JSON（含 `memoryVersion: 5`） | 缺少客户视角的变更确认摘要 |

### 三个根本性问题
1. **任务模型错位**：以「单次运行回合 / 隐藏子代理进程」为卡片单位，导致复合任务分裂成多张互不关联的平级卡片，主卡永远停留在“等待子代理中…”。
2. **受众视角错位**：将内部调试工具（`get_goal`、`todo_write`、`skill` 报错、`job_list`、46 行同名 `安全抓取公开网页`、大段裸 JSON）直接暴露给最终用户。
3. **缺少交付收口**：没有把子代理最终结论、参考来源清单与真实生成的工作区文档（`doc_create`）统一收口回主任务卡片。

---

## 二、核心产品定义：什么是「一个任务」与面板边界

### 2.1 成卡门槛（保留 MioAgent 优于 Muse 的原则）
- **不成卡（0 张）**：寒暄、闲聊、纯知识问答、无工具调用且无记忆/文档/协作副作用的单轮回复（如用例 A）。
- **成卡（严格 1 张主任务卡）**：满足任一条件的**用户实质请求**——
  - 执行了对外信息获取（公开网页抓取、搜索、私有 MCP 调用）；
  - 派出了 1 个或多个子代理协作；
  - 修改了用户长期资产（记忆、偏好、速记、工作区文档、资料库文件、定时任务、目标、平台设置）；
  - 在隔离沙盒中执行了脚本或云端浏览器操作。

### 2.2 主会话中心原则
> **1 次用户实质请求 = 动态面板里严格 1 张主任务卡片。**

- 子代理是主任务的**内部执行分支**，**彻底退出**动态面板的平级列表。
- 当主代理派出子代理后：
  - 主任务卡保持 **`执行中`**（不再误标「已完成」或停在「等待子代理回报…」）；
  - 动态副标题实时跟随**当前最活跃的阶段**更新（例如 `正在并行调研：性能基准 / 生态对比` → `已收到 1/2 份回报，继续整理…` → `正在汇总并生成文档…`）；
  - 所有子代理完成后，主代理的 `wakeup` 汇总回合把**最终结论摘要、全部引用来源、真实交付文档**回写到**同一张主任务卡**，卡片此时才变为 **`已完成`**。
- 当用户在主任务等待子代理期间**插话新开一个独立实质任务**时，才创建第 2 张主任务卡；**旧任务与新任务各自维护自己的协作分支与收口**。

### 2.3 四大界面职责清晰分工（不重叠）

| 界面区域 | 服务对象与核心职责 | 展示颗粒度 |
| :--- | :--- | :--- |
| **主对话流** | 实时沟通、思考过程、最终完整回答、内联审批卡 | 按消息回合 |
| **顶部状态胶囊 + 悬停表格** | **当前会话运行态快捷控制台**（仅在有运行中子代理/后台任务时可展开，空闲彻底隐藏） | 按运行中的单个子代理/后台任务（支持直接「停止」） |
| **实时面板 → 动态** | **面向客户的完整任务报告与交付历史** | **严格 1 个用户实质任务 = 1 张主卡**（内含子任务阶段与交付物） |
| **实时面板 → 审批 / 文档** | 待办授权队列 / 工作区文档总览 | 单条审批单 / 单份文档 |

---

## 三、数据模型与后端架构设计

### 3.1 统一主任务记录模型（兼容现有 `task_traces`）

在 `storage` 的 `task_traces` 集合中升级记录结构（保留旧字段做向后兼容，前端统一按新结构渲染，旧记录自动兜底降级）：

```ts
export interface TaskActivityMilestone {
  id: string;
  phase: 'plan' | 'research' | 'consult' | 'write' | 'memory' | 'browser' | 'script' | 'mcp' | 'verify';
  label: string;                // 面向客户的短标题，如 "调研性能基准（查阅 12 个来源）"
  detailText: string;           // 自然语言说明（禁止裸 JSON）
  status: 'running' | 'done' | 'error' | 'cancelled';
  count?: number;               // 聚合次数，例如抓取 12 个来源
  sources?: Array<{             // 仅 research/browser 类携带
    url: string;
    domain: string;
    title?: string;
    ok: boolean;
  }>;
  subRole?: string;             // 若属于某协作子任务，标记协作者名称
  technicalRaw?: string;        // 可选：原始技术细节（默认折叠或按配置隐藏）
  ts: number;
}

export interface TaskSubtaskSummary {
  subConvId: string;
  subTaskId: string;
  role: string;                 // 如 "性能调研员"
  goal: string;                 // 精简任务目标（1 句话）
  status: 'running' | 'waiting_approval' | 'consulting' | 'done' | 'cancelled' | 'error';
  progressLabel: string;        // 当前阶段人话摘要
  sourceCount: number;
  summary?: string;             // 完成后收口的简短结论
  milestones: TaskActivityMilestone[];
  updatedAt: number;
}

export interface TaskDeliverable {
  kind: 'doc' | 'temp_file' | 'vault_file' | 'memory' | 'schedule' | 'setting';
  id: string;
  title: string;                // 如 "fastapi-vs-gin-tech-selection.md"
  previewText?: string;         // 记忆变更/设置变更的 1-2 句人话确认
  downloadUrl?: string;
  scope?: string;
  path?: string;
}

export interface TaskActivityRecord {
  taskId: string;               // 始终是主代理发起该任务的 root taskId
  conversationId: string;       // 主会话 ID
  title: string;                // 6-16 字精炼意图标题（绝不硬截断原话）
  prompt: string;               // 用户原始请求（仅在「已开始」或内部搜索时参考）
  status: 'running' | 'done' | 'cancelled' | 'error';
  category: 'research' | 'doc' | 'memory' | 'browser' | 'script' | 'mcp' | 'collab' | 'done';
  liveSummary: string;          // 卡片副标题（运行中实时推进，结束后为 1-2 句结论）
  finalSummary: string;         // 详情「已完成」右侧的精炼结论（不含"我先…"废话）
  subtasks: TaskSubtaskSummary[];
  milestones: TaskActivityMilestone[];
  deliverables: TaskDeliverable[];
  sources: Array<{ url: string; domain: string; title?: string }>;
  ts: number;                   // 开始时间
  updatedAt: number;            // 最近推进时间
  completedAt?: number;
  /** @deprecated 仅用于兼容旧记录 */
  spans?: Array<Record<string, any>>;
  /** @deprecated 旧子代理独立卡标记，新任务不再生成 */
  isSubagentTrace?: boolean;
}
```

### 3.2 主任务生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> Idle: 普通问答 / 寒暄（无工具、无副作用）
    [*] --> Running: 用户发起实质任务（创建唯一主 taskId）

    state Running {
        [*] --> Executing
        Executing --> Delegating: 派出 1~N 个子代理（写入 subtasks[]）
        Delegating --> Consulting: 子代理 ask_parent / 等待审批（更新 subtask.status）
        Consulting --> Delegating: reply_subagent / 用户批准
        Delegating --> Synthesizing: 子代理陆续完成（wakeup 归属回原 parentTaskId）
        Synthesizing --> Executing: 需创建文档 doc_create / 补充校验
    }

    Running --> Done: 所有子任务结束 + 主代理输出最终结论（回写 finalSummary & deliverables）
    Running --> Cancelled: 用户停止主任务或全部子任务被中止
    Running --> Error: 主任务失败且无可用交付
```

### 3.3 后端关键改造点

1. **`apps/mio-node/src/delegation.ts`**
   - **停止创建独立的 `isSubagentTrace: true` 平级卡片**。
   - 新增回调 `onSubagentProgress(parentTaskId, subtaskSnapshot)`：子代理启动、步骤更新、`ask_parent` 请示、等待审批、`llm/retry` 重连、完成/取消/超时，**全部写入所属 `parentTaskId` 的 `subtasks[]` 与聚合 `milestones[]`**。
   - `parentTaskId` 的传递必须在 `onAsyncComplete` 与 `onSubagentAskParent` 的 `wakeupCtx` 中显式带上 `_parentActivityTaskId: ev.parentTaskId`，确保主代理回调回合更新的是**同一张主任务卡**，而不是新建第 2 张卡或被丢弃。
   - 当某 `parentTaskId` 下还有其他 `running` 子代理时，主任务卡保持 `status: 'running'`，副标题显示 `已完成 1/2，正在整理「性能调研员」结果…`；**全部子代理进入终态且本轮 `wakeup` 回复完成后**，才把主卡置为 `done`。

2. **`apps/mio-node/src/dsh-runner.ts`**
   - `executeTurn()` 支持 `parentActivityTaskId` 参数：当 `_wakeup` 触发且携带 `parentActivityTaskId` 时，将本回合的 `doc_create`、最终总结 `finalSummary`、`deliverables[]` 合并写回原主卡，并把主卡 `status` 收口为 `done`（若无剩余运行子代理）。
   - **屏蔽内部噪音工具**，不写入 `milestones[]`：`get_goal`、`todo_write`、`report_task_title`、`job_list`、失败的内部 `skill` 查找（仅记调试日志，不污染客户视图）。
   - **标题与摘要生成策略**：
     - 优先使用主代理调用的 `report_task_title(title, summary)`；
     - 兜底时做规则提炼（去除 `帮我/请/同时做两件事：1.` 等前缀，提取核心动词+宾语，控制在 8~16 字，避免从句子中间硬截断）；
     - 清洗 `finalSummary` 开头的过渡口癖（`我先…`、`我将…`、`让我…`、`等待子代理…`）。
   - **文档交付引导**：在共享系统提示中明确约定——当用户明确要求「整理成一份文档 / 报告 / Markdown / 文件」时，**必须实际调用 `workspace_tool(doc_create)` 创建工作区文档**（而不仅仅把正文贴在聊天框里），让交付物自动进入主卡 `deliverables[]` 与右侧「文档」Tab。

3. **`apps/mio-node/src/server.ts`**
   - `/api/mirror/traces` 仅返回主任务记录（过滤或自动折叠历史 `isSubagentTrace` 记录，保证升级后老数据也不再混乱）。
   - 保持现有 `/api/mirror/traces/stats` 与 `/api/mirror/tasks/:id/trace` 兼容。
   - **顺带修掉用例 C 实测观察到的偶发 `502`**：排查轮询 `/api/mirror/traces?limit=30` 并发过高或大字段序列化问题，对 `task_traces` 返回做轻量投影（列表接口不返回完整 `sources` / `technicalRaw` 大正文，详情弹窗按需拉取 `/api/mirror/tasks/:id/trace`）。

---

## 四、面向客户的语义化、去噪与聚合规范

### 4.1 内部工具过滤黑名单（客户时间轴永不出现）
| 工具名 | 处理方式 |
| :--- | :--- |
| `get_goal` / `todo_write` / `job_list` | **完全隐藏** |
| `report_task_title` | **完全隐藏**（仅更新卡片标题与摘要） |
| `skill`（尤其 `INVALID_ARGS` / `SKILL_NOT_FOUND`） | **失败时完全隐藏**；仅在成功加载某个用户可见技能时显示 `启用技能「xxx」` |
| `tenant_mcp_describe` | **完全隐藏**（与后续实际 `tenant_mcp_call` 合并） |

### 4.2 带具体对象的语义化映射规范
| 原始工具 | 旧文案（反例） | 新文案（面向客户） |
| :--- | :--- | :--- |
| `curl_fetch`（单次） | `安全抓取公开网页` | `查阅 github.com（FastAPI 仓库信息）` / `查阅 vite.dev 官方文档` |
| `curl_fetch`（连续多次） | 46 行 `安全抓取公开网页` | **聚合为 1 条**：`查阅 12 篇公开资料（vite.dev、github.com 等）`，点击展开可读来源列表 |
| `workspace_tool(doc_create)` | `操作工作区与记忆` | `创建文档：FastAPI 与 Gin 技术选型对比.md` |
| `workspace_tool(memory_add)` | `操作工作区与记忆` | `保存到长期记忆：简洁要点式回答偏好` |
| `workspace_tool(note_create)` | `操作工作区与记忆` | `新建速记笔记：<标题>` |
| `browser_open_and_extract` | `使用云端浏览器沙盒` | `浏览页面：<域名>` |
| `run_script(python)` | `运行隔离脚本 (python)` | `在隔离环境运行 Python 计算脚本` |
| `ask_parent` + `reply_subagent` | 拆成 2 条 `向主代理请示` | **合并为 1 条**：`确认调研口径`（右侧展示简明问答，不含 JSON） |

### 4.3 连续同类操作聚合规则
- 同一个主阶段或同一个 `subtask` 内，**连续的 `curl_fetch` / 检索**自动合并为 **1 条 `research` 里程碑**：
  - 保留去重后的 `sources[]`（最多展示前 20 条，记录真实总数 `count` 与主要域名）；
  - 失败抓取（如 403/404 反爬）不单独刷红叉，只在来源列表中弱化标注或仅当全部失败时提示 `部分来源受限，已改用其他公开资料`。
- 目标：**哪怕背后抓了 46 个网页，客户打开时间轴也只看到 4~8 个清晰里程碑！**

### 4.4 右侧详情面板：零裸 JSON 与交付物优先
- **默认选中项**：运行中默认选中「当前进展」，完成后默认选中 **`已完成`（结果总览）**。
- **结果总览结构（自上而下）**：
  1. **结论摘要**：干净的 Markdown 渲染（2~5 句核心结论，或精简要点）；
  2. **交付物卡片**（若有 `deliverables[]`）：点击可直接预览/下载/打开对应工作区文档；
  3. **协作分工小结**（若有 `subtasks[]`）：简洁卡片展示每个子任务的 `角色 · 状态 · 1 句核心收获`；
  4. **参考来源**（若有 `sources[]`）：可点击外链域名标签列表（最多折叠显示前 8 个 + `展开全部 N 个`）。
- **步骤详情结构**：自然语言说明 + 结构化列表（来源 URL / 记忆写入内容 / 文档路径与字数），**禁止默认裸露 `{"ok":true,...}` JSON**。

---

## 五、前端 UI/UX 改造范围

### 5.1 涉及文件
- `web/js/editorial-pages.js`（动态列表卡片渲染、详情弹窗时间轴与右侧结果总览）
- `web/js/editorial-app.js`（`trace.updated` / `task.completed` 与主卡状态同步、文档卡片联动跳转）
- `web/css/editorial.css`（交付物卡、来源标签、协作者分组、聚合里程碑折叠样式；兼容浅色/深色与窄屏）
- 严守红线：**全站 `web/js/*` 零 `innerHTML`**（统一用 `h()` / `textContent`）。

### 5.2 动态列表卡片视觉要素
- 左侧图标：运行中呼吸圆环；完成后按主任务类型语义着色（调研/文档/记忆/浏览器/脚本/协作）。
- 主标题：6~16 字精炼标题（最多 1 行省略）。
- 副标题：运行中实时阶段文案（如 `已完成 1/2 路调研，正在撰写对比文档…`）；完成后 1~2 行结论摘要。
- 底部元信息行：时间 `HH:MM` + 可选交付物小角标（如 `1 份文档`）+ 若在运行中显示右侧「停止」按钮（停止整张主任务及旗下所有运行子代理）。

### 5.3 详情弹窗左栏时间轴示例（以用例 C 为例）

旧版（3 张卡，主卡 10 项 + 子卡 15 项 + 子卡 52 项 = **77 项，含裸 JSON**）  
↓  
**新版（严格 1 张主卡，左栏共 7 项，全部客户人话）**：
1. `已开始`
2. `规划并行调研（2 个协作任务）`
3. **`性能调研员`**：`确认调研口径`
4. **`性能调研员`**：`查阅 12 篇基准资料（techempower.com 等）`
5. **`生态调研员`**：`查阅 8 篇官方与社区资料（github.com 等）`
6. `生成文档：FastAPI 与 Gin 技术选型对比.md`
7. `已完成`（默认选中，右侧展示摘要 + 文档预览卡 + 2 路协作小结 + 来源清单）

---

## 六、分阶段执行计划与验收标准

| 阶段 | 主要任务 | 核心改动文件 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **Phase 1：后端单任务聚合模型** | 建立 `TaskActivityRecord` 主卡结构；子代理不再写独立 `isSubagentTrace`；`wakeup` 携 `parentActivityTaskId` 回写主卡并仅在全部子任务结束时置 `done`；`traces` 列表轻量化投影 | `apps/mio-node/src/delegation.ts`、`apps/mio-node/src/dsh-runner.ts`、`apps/mio-node/src/server.ts` | 单测验证：1 个主任务派 2 个并行子代理 + 1 次 `ask_parent` + 最终 `wakeup` → 数据库仅存 **1 张主卡**，状态准确 `running → done`，`subtasks.length === 2` |
| **Phase 2：语义化、去噪与文档交付** | 落地黑名单过滤、带对象标题映射、连续抓取聚合算法、标题/摘要清洗、强制要求文档类请求调用 `doc_create` | `apps/mio-node/src/dsh-runner.ts`、`apps/mio-node/src/delegation.ts` | 模拟 46 次 `curl_fetch` + `get_goal` + 失败 `skill` → 输出里程碑 ≤ 8 条，零黑名单工具，零裸 JSON |
| **Phase 3：前端动态卡与详情弹窗重构** | 改造动态列表卡片（交付角标、动态副标题、整任务停止）与详情弹窗（左栏分组里程碑、右栏结论+交付卡+协作者小结+来源清单、窄屏适配） | `web/js/editorial-pages.js`、`web/js/editorial-app.js`、`web/css/editorial.css` | 零 `innerHTML`；深浅色主题正常；`560px` 窄屏无裁切；文档卡点击可直接打开对应文档 |
| **Phase 4：4 类标准用例端到端回归** | 用本方案的用例 A / B / C / D 在公网全流程实测 + `test:v4` + `test:v4:arch` | 测试与验证 | • 用例 A：0 张卡<br>• 用例 B：1 张卡，无 `skill`/`get_goal`，抓取聚合 ≤ 5 条，零裸 JSON<br>• 用例 C：**严格 1 张主卡**（不是 3 张！），完成后主卡含最终摘要 + 工作区 `.md` 交付卡，右侧「文档」Tab 计数 ≥ 1<br>• 用例 D：1 张卡，标题精炼，右侧显示人话偏好确认（**并顺手修复用例 D 本次未弹出记忆审批卡的问题，待确认是否恢复强制审批**） |

---

## 七、待你确认的 3 个产品细节（拍板后即可启动 Phase 1）

1. **动态列表默认范围**：保持现在的 **`当前会话` / `全部` 双切换**（默认 `当前会话`），还是像 Muse 一样全局默认 `全部`？
2. **技术详情（原始 JSON）**：面向客户**彻底移除**，还是在步骤详情底部保留一个默认折叠的 `查看技术详情` 小开关（供自己排查用）？
3. **记忆写入审批（用例 D 实测发现的附带问题）**：刚才实测「记住我平时偏好简洁的要点式回答…」时直接自动写入了记忆、未弹确认卡；按产品预期是否需要恢复**写入记忆前弹出确认卡**？
