# COEDIT-RESEARCH.md

> 主题：**用户手动编辑时，AI 如何知道改了什么、如何避免冲突、如何落地**。
> 写作时间：2026-12-20。基线：写作时 HEAD `70249cc`；工作树另有并行改动，本文件**纯调研，未改任何代码、配置或测试**。
> 口径：优先采用厂商官方文档、工程博客与产品帮助页；`腾讯文档 3.0` 的细节来自技术社区分析（二手），WPS/豆包来自发布会报道；产品内部算法未公开处明确标注“未公开/推断”。本文件不做“我已经实测过这些产品”的声明。

## 0. 结论先行

1. **“让 AI 知道用户改了什么”不靠读心，靠系统把编辑变成可消费的三件事：当前快照、上次读取后的 diff、谁在什么时候改的。** 模型不应依赖自己上一轮记住的旧内容；每次写入前重新读最新版本，是比“更长的上下文记忆”更可靠的工程手段。
2. **最稳的产品形态是：AI 提议、人类拍板。** Google Docs 的 Suggesting/`SUGGEST`、Word 修订模式、WPS 审阅模式、Notion `Edit with AI` 的 accept/discard/retry、Claude Docs 的“编辑实时协作 + 每条改动归属到人或 Claude”，都在做同一件事：让 AI 的修改可见、可审、可拒绝。**不要默认让 AI 与用户抢写锁。**
3. **“单用户 + 单 AI + 按需编辑”的 MVP 不需要 CRDT/OT。** 内容哈希 + 单调 revision + AI 写入带 `baseRevision` + diff + 建议/回退，已经能解决“AI 拿旧版本覆盖用户”这个核心问题；这也正是 Google Docs API `requiredRevisionId` 与腾讯文档早期 JSON Patch 方案采用的“过期即拒绝”思路。
4. **冲突策略：重叠区人类赢，非重叠区可合并，过期写入拒绝并带最新 diff。** 永远不要静默覆盖用户文字；全文档硬锁是下策。可选的“关键区域锁/编辑中提示”只作为辅助，不应锁住整个文档或 AI 生成的全过程。
5. **回退不能用“还原快照”覆盖一切。** 应把“撤销 AI 修改/恢复某版本”做成一条**新 revision**，先检测其后是否有用户改动；有重叠就提示冲突。VS Code 的 working set 只跟踪受支持的 agent 编辑工具，Claude Code 的 checkpoint 只跟踪 Claude 的文件编辑；官方均提示外部/终端改动可能不在其中或可能丢失。
6. **CRDT/OT 解决的是“并发操作最终收敛”，不是“读懂用户意图”。** 它们保留的是操作级/位置级意图；文档语义是否正确，仍可能需人工处理。Notion 的 CRDT 工程博客也明确说，合并结果不总能符合每个人的意图。**AI 即使跑在 CRDT 上，长时间生成后仍应做语义级 diff 与审阅。**
7. **“豆包式”可以很轻。** 打开本地 Word/Excel/PPT，手动改或用左侧对话让 AI 改，确认后保存原文件——这是可观察到的产品形态；但公开报道**没有证明**它在“用户与 AI 同时写同一处”时如何合并。把它当作“按需 AI 编辑 + 人工确认”的基线即可，不要把它当成已经解决了并发冲突。
8. **建议路线：先做 P0（revision/哈希/baseRevision/diff/建议/回退），观察 stale 与冲突率；只有在“多个人类同时实时改同一文档/离线/多端”成为真实需求时再上 CRDT。** 如果最终要上，Markdown/代码优先评估 Yjs；富文本再评估 Automerge/Peritext 类方案；OT 只有在已有中心化 OT 基础设施或必须做 Google Docs 级大规模文本时才有意义。

---

## 1. 协同编辑模型：OT、CRDT 与“产品模式”

### 1.1 先分清三层东西

| 层 | 解决什么 | 代表 | 对我们的含义 |
|---|---|---|---|
| **并发算法** | 多个副本同时改，如何最终收敛且保留操作意图 | OT、CRDT | 真正“同时打字”才必需；单 AI 按需写不是第一优先级 |
| **文档状态与版本** | 内容是什么、改过几次、以哪版为基底 | revision、哈希、操作日志、快照、状态向量 | **MVP 必须做**；AI 的“知道”与“防覆盖”都在这一层 |
| **协作交互模式** | 谁可以改、改动怎么展示、谁最终拍板 | 建议/修订、锁、审阅、checkpoint、评论 | **MVP 必须做**；决定产品是否可信、是否好用 |

三种东西可以叠加：OT/CRDT 是底层合并，建议模式/版本回溯是上层交互；**不是上了 CRDT 就不需要审阅，也不是用了建议模式就不需要 baseRevision**。

### 1.2 OT：Google Docs，中心化的单线性时间线

Google Docs 2010 年的工程博客把协作协议讲得很清楚：

- 每个客户端记录：服务器最近下发的 revision、尚未发送的本地改动、已发送但未确认的改动、当前本地文档状态；
- 服务器记录：已收到未处理的改动、已处理改动的 revision log、当前文档状态；
- 客户端先乐观应用本地编辑，不等待服务器；收到远程操作后用 **Operational Transformation** 把本地未确认操作转换到新位置；服务器按自己确定的总顺序处理，再广播。

一个最小的 OT 例子：文本为 `abc`，A 在位置 0 插入 `x`，B 同时删除位置 2 的 `c`。如果先执行 A、文档变成 `xabc`，那么 B 的删除必须从位置 2 转换成位置 3，否则会删掉 `b` 而不是 `c`。OT 的核心就是让操作在不同执行顺序下仍得到一致结果；这也是转换函数与边界条件复杂的原因。

来源：[What's different about the new Google Docs: Making collaboration fast](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html)、[Wikipedia: Operational Transformation](https://en.wikipedia.org/wiki/Operational_transformation)

OT 的优点是低延迟、节省带宽、字符级合并，适合长文本；代价是中心服务器定序、转换函数与边界情况复杂。Figma 的工程博客直接引述了 OT 的批评：状态组合爆炸、正确性证明困难，并认为 OT 对设计工具“过度设计”；Peritext 也指出，Google Docs 式 OT 假设单一线性时间线，不原生支持“各改各的、以后再合并”的异步分支。[Figma](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)、[Peritext](https://www.inkandswitch.com/peritext/)

**与 AI 的关系**：Google Docs 的 OT 让多人字符级实时同步，但这并不自动让 AI“理解”用户为什么要改。AI 若直接作为 API 客户端写入，必须处理 revision 与索引失效——Google 的 API 文档明确提醒：两次调用之间其他人可能已经修改文档，导致索引错误。[Best practices](https://developers.google.com/workspace/docs/api/how-tos/best-practices)

### 1.3 Figma：不是“真 CRDT”，而是中心化的属性级 LWW

Figma 的协同系统经常被拿来当“CRDT”例子，但官方文章说得很克制：

- 它没有采用 OT，因为 OT 对设计工具过于复杂；
- 也不是严格的 CRDT，而是借鉴 CRDT 思想、以服务器为权威的简化系统；
- 文档是对象树，每个对象是 `ObjectID → 属性 → 值` 的映射；
- 并发修改**同一对象的同一属性**时，以最后到达服务器的值为准（LWW）；修改不同属性、不同对象则互不冲突；
- 因为属性值是原子边界，同一文本属性并发改成 `AB` 和 `BC`，结果只会是其中之一，不会是 `ABC`；官方明确说“Figma 不优化同一文本值的并发编辑”。

来源：[How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)

**启示**：如果你的数据是“结构化属性/块”，属性级 LWW 可能已经够用；但**文本正文不能只做属性 LWW**，否则会丢字。我们的文档编辑器若只存 Markdown/代码文本，就不属于这个简化模型。

### 1.4 Notion：从“块级 LWW”到 RGA + Peritext 的 CRDT

Notion 的 CRDT 工程博客是理解“块文档如何合并”的好材料（2026-09 发布，2025-07 上线）：

- 早期 Notion 的同一 block 并发编辑是 LWW，后到的整块内容会覆盖前者；不同 block 因各自是独立记录，冲突较少；
- 现在用 **RGA（Replicated Growable Array）** 作为文本序列 CRDT；
- 每个字符/文本项有唯一 ID（session ID + Lamport clock），插入操作引用 `originId`，删除留下 tombstone；
- 富文本基于 **Peritext** 思路，把加粗/斜体/链接等注解以锚点挂在文本项上；
- 块被拆分时，用 text slice / text slice tree / search label 追踪文本在块间的移动，避免并发编辑落错块；
- 博客明确说：合并“不总能完美保留每个作者的意图”，对更长的文档通常才有较好效果；CRDT 数据模型还支持离线与 **agent collaboration**，并提到未来可把 suggestions 批量发布/接受。

来源：[How Notion handles concurrent editing with CRDTs](https://www.notion.com/blog/how-notion-handles-concurrent-editing-with-crdts)、[Peritext: A CRDT for Rich-Text Collaboration](https://www.inkandswitch.com/peritext/)

**启示**：块级文档可以把“块结构”和“块内文本”分开处理；但富文本/拆块/移动块的边界远比纯文本复杂。我们 MVP 若只做 MD/代码，**不要一开始就复制 Notion 的完整块模型**。

### 1.5 Yjs / Automerge 与版本向量

Yjs 把文档变更编码成二进制 `update`，官方文档强调这些更新满足**交换律、结合律、幂等律**，可以任意顺序/重复应用；`encodeStateVector` 记录本地各来源已见进度，双方交换 state vector 后只发送缺失差异。这就是“版本向量”在实践中的样子，而不是简单的全局 `revision=42`。[Yjs Document Updates](https://docs.yjs.dev/api/document-updates)

Automerge 的 `Text` 明确说底层是 **Peritext CRDT**，`List` 底层是 RGA；`Automerge.updateText` 适合在 `input` 事件里把整段文本框值转成增量 splice，并提醒“调用越频繁合并越好；如果两次调用之间文本变化很大，diff 会和并发修改合并得很差”。[Automerge Text](https://automerge.org/docs/reference/documents/text/)、[Automerge Document Data Model](https://automerge.org/docs/reference/documents/)

**版本向量的取舍：**

- Google Docs 用服务器 revision + 客户端最后同步 revision；
- Notion 用每个文本项的 session ID + Lamport clock；
- Yjs 用 state vector；
- 若我们是**单服务器、单写者（用户或 AI 二选一提交）**，标量 `revision` 就足够，不需要引入向量时钟；
- 只有出现多副本、离线编辑、多端并发提交时，才需要“每个来源已知进度”的版本向量/状态向量。

**Yjs 的 UndoManager 对撤销粒度很有参考价值**：默认把 500ms 内的编辑合并为一个撤销步骤（`captureTimeout`），可 `stopCapturing()` 切分；可通过 `trackedOrigins` 只跟踪某个来源（例如 AI）的修改。来源：[Y.UndoManager](https://docs.yjs.dev/api/undo-manager)

### 1.6 腾讯文档、飞书：国内产品也不是“只有一种锁”

- 腾讯文档 Excel 团队 2020 年的文章把冲突方案分成：**编辑锁、diff-patch、最终一致性（OT/CRDT）**；并描述了版本队列：客户端在版本 100 编辑，提交时服务器已是 110，则先补拉 102–110，与本地操作做冲突处理，再提交为 111。来源：[在线 Excel 项目到底有多刺激](https://cloud.tencent.com/developer/article/1762334)
- 一篇 2025 年的技术社区分析称，腾讯文档 3.0 升级为“双边 OT”+ 原子化 Mutation 指令，早期 Slide 则使用 **JSON Patch 单边 OT**：两个客户端都基于 v100 生成 ChangeSet，B 先到成为 v101，A 提交时因版本过期被拒，需要本地解决冲突后重新生成 v101' 提交。该文还总结了 Figma 的属性级 LWW。来源：[避免“工作撞车”——多人协同编辑引擎在基于 AST 的低代码平台上的设计实践](https://cloud.tencent.com/developer/article/2583328)（**二手分析，细节以腾讯官方为准**）
- 飞书官方内容页描述的产品能力组合是：实时显示“XXX 正在编辑这里”、关键内容**锁定模式**、两人同时改同一行时的**冲突提醒**、版本历史/对比/恢复。来源：[飞书云文档：多人同时改文档总冲突？](https://www.feishu.cn/content/article/7589835878193712314)（官方内容页，具体行为可能随版本/套餐变化）

**启示**：成熟产品并不是“全锁”或“完全无锁”二选一，而是：**无全文档锁 + 编辑中提示 + 可选关键区域锁 + 冲突提示 + 版本溯源**。这正是我们应该借鉴的组合，而不是让 AI 长时间占着锁。

### 1.7 AI 与人类并存时的常见做法

把行业做法归纳为五种，按侵入性从低到高：

1. **建议/修订模式**：AI 产出建议，用户逐条接受/拒绝/修改；Google Docs `SUGGEST`、Word 修订、WPS 审阅、Notion `Edit with AI`、Claude Docs 选中文字 `Edit with Claude` 都属于这一类。
2. **直接应用 + 检查点/版本回退**：AI 直接改，用户可从 checkpoint/版本历史撤销或恢复；VS Code、Claude Code、Cursor、ChatGPT Canvas 偏向这一类。
3. **按需调用 + 重新读取**：用户手动改，需要时再让 AI 读当前文件并生成补丁；不要求 AI 持续在线。豆包本地 Office 编辑的可观察形态接近这一类。
4. **异步参与者**：在 CRDT/OT 多人实时协作中，把 AI 当成一个“协作者”来产生操作；Notion 的 CRDT 博客把 agent collaboration 列为其数据模型支持的方向。
5. **后台代理**：AI 在后台连续修改，完成后通知/待审；需要显式的写入事务、审计与中断/取消，不应把每一步流式输出直接写进正文。

实际产品通常组合使用：**直接应用 + 版本回溯 + 读取最新状态**，而不是让 AI 依赖“第一次看到的文档”工作。

---

## 2. AI 协作文档产品：它们各自怎么做

> 说明：以下“产品行为”有公开来源；**内部算法/同步机制未公开处不做推断**。Google Docs 的 OT、Notion 的 CRDT、Figma 的 LWW 属于已公开的底层机制；Canvas/Claude Docs 是否使用 CRDT、如何做逐次 diff，公开资料没有确认。

| 产品 | 用户与 AI 同改的方式 | AI 写入/冲突的公开做法 | 版本/审阅 | 对我们的启发 |
|---|---|---|---|---|
| **Google Docs + Gemini** | 在线文档实时协作；`Help me write` 生成草稿，可 Refine，再 `Insert`；也可用 Suggesting 模式 | OT 处理多人实时；API 的 `WriteControl.requiredRevisionId` 过期拒写，`targetRevisionId` 由服务端合并；`writeMode: SUGGEST` 可把所有 API 改动作为建议 | 建议逐条接受/拒绝；Docs 有版本历史（产品功能） | **“拒绝”“合并”两种语义并存**；AI 写入必须带版本；建议模式是低风险默认 |
| **Notion AI / Notion Agent** | Agent 可直接在页面上写；`Edit with AI` 对选中内容生成修改 | 同一 block 并发曾用 LWW；2025 起块内富文本用 RGA+Peritext CRDT 合并；CRDT 设计目标包含 agent collaboration | `Edit with AI` 可 accept / discard / retry；块模型 + CRDT 支持离线 | 块级独立 + 块内 CRDT；**AI 直接写不等于无冲突**，合并后仍要按意图判断 |
| **ChatGPT Canvas** | 独立画布窗口；用户可直接编辑文本/代码；选中文本时做定向编辑，否则模型更倾向重写 | 官方未公开逐次 diff/合并实现；产品层面强调“你控制项目”、直接编辑、可回退；模型被训练为“选中时做定向编辑” | 用画布的返回按钮恢复之前版本；代码/写作都有“查看/理解改动”的界面目标 | 直接编辑 + 版本回退；**AI 的能力依赖当前选区/当前项目状态**；不要假设模型记得用户改过什么 |
| **Claude Artifacts / Claude Docs** | 文档是“living document”，用户可直接编辑，也可选中文字让 Claude 改；团队与 Claude 可同时在同一文档工作 | 官方帮助明确：“Claude 工作时没有锁；你可以随时和 Claude 一起编辑，最终决定权永远在你”；每次改动归属到人或 Claude；内部合并机制未公开 | 每次 Claude 编辑保存新版本，可 Undo；有版本历史；Claude 可留评论解释选择 | **无锁 + 实时协作 + 归属 + 评论 + 版本** 是产品级目标；不是“AI 锁住文档，人等着” |
| **Microsoft Word + Copilot** | Word 修订模式跟踪每位作者；Copilot 的“写作建议”把建议与正文分开 | 官方明确：建议与内容分开，不会覆盖内容；用户选择要应用的建议，最后选“保留”或“替换”，也可重新生成/放弃 | 修订可按作者颜色区分，逐条 Accept/Reject；可锁定跟踪 | 修订模式是用户最熟悉的“可见 AI 改动”模型；**建议与最终内容分离**很关键 |
| **WPS Comate** | 人与 AI 在同一文档“人机双写”；可圈选单个/多个区域让 AI 处理 | 审阅模式：AI 的每处改动以批注呈现，用户逐条审阅、逐字比对、接受或拒绝 | 审阅/接受/拒绝；保存云文档/本地文件 | 中文办公场景对“AI 改动可解释、可逐条审阅”的预期很强；**逐条审阅**值得借鉴 |
| **豆包工作** | 在右侧打开本地 Word/Excel/PPT；可手动修改，也可在左侧对话提要求，由 AI 直接改文件；查看结果后继续调整，确认保存写回本地 | 公开报道只确认“手动改 + AI 改 + 确认保存”这一形态；**未说明用户与 AI 同时写同一区域时的合并/冲突策略** | 可查看结果、继续调整；保存写入本地原文件 | “豆包式”是很好的低门槛形态；落地时仍需加 revision guard，不能默认“AI 会自己知道我改了什么” |
| **代码类 AI：VS Code Copilot / Claude Code / Cursor** | Agent 通过文件编辑工具改代码；用户可同时手动编辑；有 diff、工作集、检查点 | 主要跟踪 **AI 自己支持的编辑工具**；终端/脚本/外部改动可能不在跟踪内；工具可重新读取文件 | VS Code 每请求前快照、Checkpoint 恢复；Claude Code 每 prompt 一个 checkpoint，可只回退代码/只回退对话；Cursor 有 checkpoint 快照 | 代码 AI 也不是“全知用户编辑”；**检查点是自身编辑的快照，不是用户编辑的可靠日志** |

### 2.1 Google Docs：API 层的两个“并发语义”特别值得抄

Google Docs API 的 `WriteControl` 给了两个选项：

- `requiredRevisionId`：如果文档自读取以来被修改，**写入不处理并返回错误**；
- `targetRevisionId`：如果文档被修改，写入会**针对协作者改动应用**，由 Docs 服务端负责合并，生成包含双方改动的新 revision。

来源：[Best practices for best results](https://developers.google.com/workspace/docs/api/how-tos/best-practices)

此外，API 文档把 suggestions 定义为“等待批准的 deferred edits”，并支持 `writeMode: SUGGEST`、查看/接受/拒绝 suggestion threads。来源：[Work with comments and suggestions](https://developers.google.com/workspace/docs/api/how-tos/suggestions)、[Suggest edits in Google Docs](https://support.google.com/docs/answer/6033474?hl=en)

`Help me write` 的流程是生成 → 审阅/Refine → `Insert`，不是边生成边覆盖正文。来源：[Write a quick first draft](https://support.google.com/a/users/answer/14747862?hl=en)

**这三件事组合起来**（显式版本 + 服务端合并选项 + 建议模式）几乎就是我们对 AI 写操作的完整目标模型。

### 2.2 Notion AI：直接写 + 可撤销，底层用 CRDT 兜底

Notion 帮助页的公开描述：

- 选中文本 → `Edit with AI` → 输入要求 → **accept、discard，或让它再试一次**；
- 让 Agent 起草/生成时，它**直接写在页面上**，可以 @ 页面/人/日期提供上下文。

来源：[Use Notion AI to write better, more efficient notes and docs](https://www.notion.com/help/guides/notion-ai-for-docs)

这其实包含两种模式：对已有内容的“建议式修改”，和新内容的“直接写入”。前者靠 accept/discard/retry，后者靠用户对结果的审阅与后续修改。底层 CRDT 博客说其数据模型支持 agent collaboration（并展望批量 suggestions），但**这不等于 Notion AI 每次直接修改都在用建议模式**。来源：[Notion CRDT](https://www.notion.com/blog/how-notion-handles-concurrent-editing-with-crdts)

### 2.3 ChatGPT Canvas：直接编辑 + 版本回退，但别把“当前状态”当自动感知

OpenAI 发布博客的公开点：

- Canvas 在独立窗口打开；
- 你可以直接编辑文本或代码；用 canvas 的返回按钮可以恢复之前的版本；
- 可以选中文本让 ChatGPT 聚焦；模型被训练为“用户显式选中文本时做定向编辑，否则更倾向重写”；
- 写作/代码都提供 inline 反馈、建议、调整长度等快捷操作；编码场景强调让改动更可追踪。

来源：[Introducing canvas](https://openai.com/index/introducing-canvas/)

**可推断但不应当作事实**：Canvas 显然需要拿到当前画布内容才能继续改；但没有公开材料说明它是否向模型提供“用户编辑 diff”、是否使用 CRDT、冲突时谁赢。产品级事实只能说明：**直接编辑、选区、版本回退是存在的；“AI 自动知道用户改了什么”仍需应用层把当前状态/差异交给它**。

### 2.4 Claude Docs/Artifacts：无锁协作 + 归属 + 版本，最接近我们的目标描述

官方帮助对 Claude Docs 的描述是目前最直接的“人机实时共写”产品证据：

- “**Claude 工作时没有锁。你可以随时和 Claude 一起编辑，最终决定权永远在你。**”
- 你可以直接在文档里输入；改动会自动保存，并立即对所有打开的人可见；
- 选中文本 → `Edit with Claude`，Claude 在标记的位置修改；
- 每次编辑保存为新版本；可用 Undo 撤销；有版本历史；
- 每个改动都归属到发起的人或 Claude；Claude 可以留评论解释其选择；
- 团队与 Claude 可以在同一文档工作，改动实时出现。

来源：[Get started with Claude Docs](https://support.claude.com/en/articles/16923645-get-started-with-claude-docs)、[What are artifacts and how do I use them?](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)

注意：这是**产品行为**，不是底层实现；文档没有公开说它使用 OT 还是 CRDT。但它给了我们很好的 UX 目标：**不锁、归属清楚、可评论解释、可撤销/版本回退**。

### 2.5 Word/Copilot、WPS：修订/审阅是“人类最终决定权”的直观表达

- Word 修订：开启后，新增带下划线、删除带删除线，不同作者不同颜色；可逐条 Accept/Reject，可锁定跟踪；隐藏标记不会移除修订。来源：[Track changes in Word](https://support.microsoft.com/en-us/office/track-changes-in-word-197ba630-0f5f-4a8e-9a77-3712475e806a)
- Word Copilot “写作建议”：官方明确“建议与内容分开，因此不会覆盖任何内容”；用户选要应用的建议，再决定“保留”还是“替换”，不满意可重新生成/放弃。来源：[使用写作建议查看 Word 中的内容](https://support.microsoft.com/zh-cn/topic/使用撰写建议查看word中的内容-fa09c055-d623-4d20-954f-9b064a5a7c80)
- WPS Comate 审阅模式：AI 每处改动以批注呈现，用户逐条审阅、逐字比对，接受或拒绝。来源：[WPS Comate 上线 Office 创作模式](https://baijiahao.baidu.com/s?id=1880271823828863931&wfr=spider&for=pc)（发布会报道）

**启示**：对于“AI 改文档”这类高风险、可逆但有认知成本的操作，**修订式 UI 比“已自动修改，请自己发现”明显更可信**。即使底层直接写入，也应保留“这次 AI 改了什么”的审阅轨迹。

### 2.6 豆包工作：可观察的是“按需编辑 + 确认保存”，不是并发合并

南方日报 2026-10-22 的报道描述：

- 在豆包工作中打开本地 Word/Excel/PPT，在右侧编辑；
- 用户既能手动修改，也能在左侧对话提编辑要求，由豆包工作直接修改文件；
- 可查看结果、继续调整；
- 确认内容并保存后，修改写入本地文件，用原来的 Office 软件打开能看到改后版本。

来源：[豆包工作新增 Word 编辑能力，右键即可用 AI 打开本地文件](https://baijiahao.baidu.com/s?id=1879732899286977143&wfr=spider&for=pc)

这篇报道**没有**说：用户打字时 AI 同时改同一段会怎样、是否有锁、是否用 CRDT/OT、是否有自动合并。因此我们只能说“豆包式”是**低成本、按需、可确认**的形态；我们不能把它当作“同时编辑冲突已被解决”的证据。豆包官方页面另有“AI 编辑，指哪改哪”的表述，指向选中/圈选区域修改，但这仍是交互方式，不是并发算法。[豆包工作](https://www.doubao.com/work)

### 2.7 代码编辑器：AI 看到用户改动的方式，以及为什么检查点不够

**VS Code Copilot：**

- 支持的文件编辑会进入 working set（待审阅）；**Keep/Undo 可按单个改动、文件、全部改动**，Undo 不会回退对话；
- 待审阅的改动**已经写盘**，运行/测试会用到新文件；
- working set **只跟踪受支持的 agent 编辑工具**；通过终端命令、脚本或其他未纳入工具做的修改不会出现，需要单独 review；
- 每处理一个请求前，VS Code 会为受影响的工作区文件创建快照；Restore Checkpoint 会恢复文件并移除后续对话轮次；但它**不能撤销已完成的终端命令、网络请求、部署或外部服务改动**。

来源：[Review and revert agent changes](https://code.visualstudio.com/docs/agents/run/review-code-edits)

**Claude Code：**

- 每个 prompt 开始一轮任务时创建一个 checkpoint，保留最近 100 个；快照随对话保存；
- `/rewind` 可以只恢复代码、只恢复对话、或两者都恢复；
- 官方“限制”明确说：**外部改动可能丢失**——如果 Claude 对某文件使用过文件编辑工具，恢复代码可能丢弃你或其他会话在该 checkpoint 之后对该文件的修改；
- 只用 Bash 改的文件不在跟踪内；checkpoint 不是版本控制的替代品。

来源：[Checkpointing - Claude Code Docs](https://code.claude.com/docs/en/checkpointing)

**Cursor：**

- 本轮抓取 `cursor.com/docs/agent/chat/checkpoints` 时，页面返回的是迁移后的 Grok Build Agent 文档；其中描述 checkpoints 会在重大改动前自动保存代码库快照，Restore 可恢复文件（不删除消息）。来源：[Cursor 文档（本轮抓取）](https://cursor.com/docs/agent/chat/checkpoints)
- 因为文档在迁移，本文不把它的细节当作 Cursor 内部实现的强证据；只把它归入“checkpoint/restore”这类产品模式。

**LSP 能帮什么：**

- LSP 的 `TextDocumentItem.version` 在每次变化（包括 undo/redo）后递增；`textDocument/didChange` 同步带版本的增量文本变化。这是“编辑器版本 + 增量 diff”的现成协议级范例。
- `workspace/symbol` 等是语义索引/导航，解决“符号在哪里”，**不是编辑感知/冲突检测**；不要拿它替代 revision。
- 如果侧边栏代码编辑器接入 LSP，可以复用其文档版本语义；但用户若在外部编辑器改文件，LSP 只管它已打开的文档，仍需要文件监听 + 哈希兜底。

来源：[LSP 3.17 Specification](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_didChange)

**共同教训**：即便是最强的代码 AI，也主要跟踪 **AI 自己通过受支持工具做的编辑**。用户/终端/外部编辑通常靠“重新读文件/看 Git diff/工作集之外单独 review”发现；检查点恢复还可能误伤后续用户改动。**因此我们不应把“AI 记得自己改过什么”当成“AI 知道用户改了什么”。**

---

## 3. 关键问题与方案

### 3.1 AI 如何感知用户编辑：快照、revision、diff、事件流

**原则：状态是事实，事件是触发信号，diff 是给 AI 的可读增量。**

| 信号 | 怎么用 | 可靠性/成本 | 适合 |
|---|---|---|---|
| **编辑事件流**（input/change） | 编辑器内部捕获，做 debounce/事务合并；不直接喂原始按键给 LLM | 高频、噪声大 | 自己的编辑器实时保存/提交 |
| **revision log** | 每次提交产生一条不可变 revision；记录 actor、base、patch、摘要 | 高；需要存储/清理 | 审计、AI 读“上次之后改了什么”、回退 |
| **内容哈希** | `sha256(规范化文本/字节)`；作为“内容是否真的变了”的真相 | 高；写入/读取时计算 | 幂等、检测外部改动、验证 base |
| **mtime/size** | 文件监听后的廉价预检查；或轮询兜底 | 中低；分辨率/时钟/复制不保证 | 外部文件变化的第一道筛子，**不能单独当真相** |
| **文件监听** | `fs.watch` 等触发后 debounce，再 stat+hash；仅作为失效信号 | 跨平台行为不完全一致，网络盘/某些挂载可能不可用 | MD/代码被外部编辑器修改 |
| **LSP didChange/version** | 已打开文档的版本与增量同步 | 高（限 LSP 管理范围） | 侧边栏代码编辑器 |
| **Git / 工作树 diff** | 代码审阅、提交前检查；不是实时同步 | 高，但有保存/提交边界 | 代码 AI 的补充信号 |
| **用户意图元数据** | 选区、评论、最新指令、可选“修改说明”、AI 建议的接受/拒绝/改写关系 | 稀疏但高价值 | 回答“为什么改” |
| **原始操作/按键序列** | 仅用于审计/回放/debug | 量大、隐私敏感、LLM 难消费 | **默认不进模型上下文** |

**为什么需要 revision，而不是只看 mtime/hash？**

- 哈希告诉你“内容是否相同”，但不告诉你“顺序/是谁/以哪版为 base”；版本号才能判断“是否过期”。
- mtime 可能因复制、时钟、粗粒度而不可靠；**哈希才是内容真相**，mtime 只做预检。
- 如果你直接重写整个文件，revision 会丢失用户编辑；如果用户只改了一个字，AI 的旧快照仍可能把整段覆盖。**必须知道 base**。

**外部文件监听细节：**

- 只监听工作区内的目标文件/目录；收到事件后 debounce（例如 300ms–1s），读取并计算哈希，再决定是否生成 revision。
- **忽略自己写入造成的事件**：写入时记录“预期哈希/写入 token”；事件到达后若哈希匹配且刚由本服务写入，则跳过，避免自激循环。
- 监听不可靠时，用低频轮询（mtime+size 预检，变化时哈希）兜底。Node 官方也说明 `fs.watch` 在不同平台并非 100% 一致，某些情况下不可用。[Node.js File system](https://nodejs.org/api/fs.html)
- **不要依赖 mtime 判断“是否用户改的”**；把外部变化标成 `actor: "user-external"` 并进入 diff/审阅即可。

**事件流 vs 拉取：**

- 给**用户界面**：实时推送 `doc.updated`（WS/SSE），让所有人看到新 revision。
- 给**AI**：不需要把每个按键实时推送进上下文；在 AI 下一次读取/下一次工具调用时，提供“自上次读取后的变更 digest/diff”。如果 AI 正在长任务中，可在工具边界检查 head revision，而不是打断它。
- 如果 AI 是一个持续在线代理，也建议把事件**折叠成“一个时间窗内的变更集”**再给它，而不是原始事件流。

### 3.2 如何避免冲突：拒绝、合并、建议、锁

**核心不变量：AI 永不静默覆盖用户文字。** 在此基础上选择策略：

| 策略 | 做法 | 优点 | 代价/风险 | 适用 |
|---|---|---|---|---|
| **全文档硬锁** | 谁编辑谁锁，其他人只读 | 实现简单 | UX 差；AI 生成慢会长时间锁文档；与“AI 协作者”目标冲突 | 几乎不用于文档协作；仅极端离线/合规场景 |
| **区域锁** | 只锁关键段落/块；显示“XXX 正在编辑” | 保护敏感内容；比全锁轻 | 仍需过期/抢占/权限；区域识别有成本 | 可选增强：核心结论、关键数据（参考飞书） |
| **乐观并发（严格 CAS）** | AI 写请求带 `baseRevision`；服务器不等于 head 就拒绝，返回当前 revision + diff | 简单、安全、可解释；Google `requiredRevisionId` 同构 | 频繁 stale 时需重试；并发多时体验差 | **MVP 默认** |
| **三方合并（非重叠）** | 以 base 为共同祖先，分别算 base→current、base→AI 的 patch；无重叠则套用，重叠则冲突 | 减少无谓重试；Google `targetRevisionId` 同构 | 需要 base 快照、diff/merge 库；语义冲突仍需人 | P1 增强 |
| **建议模式** | AI 生成 suggestion（带锚点），不改正文；用户接受时按当前文档校验锚点 | 天然避让用户；可逐条审阅；与修订 UX 一致 | 用户需要做决定；锚点失效要提示；建议可能堆积 | **文本/文档默认推荐**；Google/WPS/Word 均验证 |
| **CRDT** | 多副本自动合并文本/结构 | 真正实时/离线；字符级收敛 | 接入、持久化、权限、快照、AI patch 语义化；不是意图保险 | 多人类实时/离线时再上 |
| **AI 重新读取并重试** | 工具返回 `STALE_REVISION`；模型先 `doc_read`/`doc_diff`，再生成新 patch，最多 1–2 次；仍冲突就问用户 | 把冲突处理交回语义层；可控 | 浪费一次生成；需限制重试 | 所有“直接写”模式的配套 |

**具体流程（直接写模式）：**

1. AI 读取文档，拿到 `revision=N` 和 `contentHash`；
2. AI 生成“最小补丁”（或带锚点的替换），带 `baseRevision=N` 调用写入；
3. 服务器在**每文档串行锁**内检查 `head == N`：
   - 相等：应用、产生 `N+1`、actor=ai；
   - 不相等：计算 base→head 的改动；
     - 若 AI 改动范围与用户改动不重叠，且实现允许：rebase 后应用（P1）；
     - 否则返回 `409 STALE_REVISION` + `currentRevision` + 精简 diff；
4. AI 的工具结果收到错误后**不要用旧补丁重试**；先读最新版本，再重新生成；若连续两次失败或因用户正在编辑，转为 suggestion/询问；
5. 若 AI 生成的是一次“全量重写”，在没有用户明确确认时**不应自动应用**；至少应展示 diff 或作为建议。

**谁赢？**

- **重叠区：人类赢。** 用户的文本保留；AI 的冲突部分变成建议/丢弃/重新生成。这与 Claude Docs “最终决定权永远在你”、Office 审阅、Google Suggesting 一致。
- **非重叠区：双方都保留。** 可以在服务端做非重叠合并；但 UI 必须展示合并结果。
- **同一段同时改：** 不要让 LWW 静默决定；显示冲突卡片/并排 diff，让用户选。Figma 的 LWW 是设计工具的妥协，不是文本文档的合适默认。
- **AI 已经在自动应用时用户又改了：** 用 revision 保证安全；用户的后续写入会基于新的 head，AI 的 pending 修改若冲突则挂起/撤回。**AI 的手速不应高于人的决定权。**

**AI 长任务与锁：**

- 不要在 AI 生成 10–60 秒期间锁住文档；用户的输入应始终响应。
- 建议模式天然不需要锁；直接写模式用 CAS，不需要长锁。
- 可显示“AI 正在检查这段”之类**非阻塞 presence**；用户可以继续编辑，编辑会让 AI 的 base 过期。
- 如果一定要“正在编辑”提示，只作提示，不作硬阻止。

**两个 AI/多个 AI 代理：** 同样的 `baseRevision` CAS 即可串行化；不要让多个后台代理各自全量写。actor 需记录 `taskId/conversationId`，便于审计与回滚。

### 3.3 撤销粒度：用户撤销用户，AI 撤销 AI

**三种粒度要分清：**

1. **用户本地输入撤销**：编辑器自己的 undo 栈；应只撤销用户自己的输入，不应把远端 AI 改动混入本地撤销历史（实现时要验证所用编辑器的 undo 行为；AI 远端更新最好作为 external transaction，不产生本地 undo step）。
2. **AI 一次修改**：一次工具调用/一个补丁/一次建议 = 一个撤销单元；多 hunk 可作为一个整体，也可在审阅 UI 中逐 hunk 接受/拒绝。
3. **版本 checkpoint**：以任务/请求为单位；用于较大的回滚，而不是细粒度编辑。

**产品参照：**

- VS Code：可按单个改动、文件或全部 `Keep/Undo`（working set）；另一个粒度是每请求的 Restore Checkpoint。
- Claude Code：每个 prompt 一个 checkpoint；可只恢复代码/只恢复对话/两者都恢复。
- Word/Google/WPS：以“修订/建议”为粒度，逐条接受/拒绝。
- Yjs：`captureTimeout` 默认 500ms 合并小编辑，`stopCapturing()` 可切分；`trackedOrigins` 可只追踪某来源（例如只让 AI 的 transaction 进入 AI 的撤销栈）。

来源：[VS Code](https://code.visualstudio.com/docs/agents/run/review-code-edits)、[Claude Code](https://code.claude.com/docs/en/checkpointing)、[Y.UndoManager](https://docs.yjs.dev/api/undo-manager)

**我们的规则：**

- **用户 undo 栈与 AI 回退栈分开**；UI 上给“撤销 AI 修改”单独入口，不要让用户按 Ctrl+Z 猜自己撤销的是谁。
- **AI 回退 = 新 revision**：根据 AI 修改的逆向 patch 或三方合并生成新内容；不要直接把内容恢复成某个旧快照。若其后有用户改动与 AI 改动重叠，提示冲突，保留用户改动。
- **用户接受建议 = 用户动作**：建议被接受后产生新 revision，actor 可记为 `user`（并带 `acceptedSuggestionId`），这样后续 AI 回退不会误伤“用户已接受的内容”。
- **用户改写 AI 文本 = 用户编辑**：记录 `actor=user`、可能带 `parentSuggestionId`/`basedOnRevision`；AI 之后看到的是“用户在你的版本上又改了 X”，不要回退 AI 时把用户改写也撤掉。
- **AI 拒绝/用户拒绝建议**：作为反馈记录（可选原因）；下次 AI 可以被告知“用户拒绝了这类改动”，但不要因此永久改变规则，除非用户明确设置偏好。
- **checkpoint 恢复警告**：任何“恢复到历史版本”的 UI 都应先展示将覆盖的后续改动；默认不删除历史，而是生成新 revision。Claude Code 官方已明确 external changes can be lost，这是必须避免的坑。

### 3.4 AI 修改的可见性：不要只弹一个 toast

**建议的可见性层级：**

1. **入口/状态**：文档头部显示 revision、最近修改者、未处理的 AI 建议数；AI 正在处理时显示非阻塞状态。
2. **行内高亮**：AI 新增/修改与用户改动视觉区分；用“图标/标签 + 颜色”而不只靠颜色（无障碍）。参考 Word 修订的插入下划线/删除删除线，Google Suggesting 的新颜色/删除线。
3. **逐条审阅**：建议卡/修订卡列出 hunk、原文、建议、原因摘要；接受/拒绝/重新生成；代码场景可按文件/改动 Keep/Undo。
4. **可追溯**：版本历史/活动流显示 actor、时间、摘要、关联对话/任务；可对比两个版本。
5. **可解释**：AI 在修改旁边留一句“为什么改”（Claude Docs 已让 Claude 留评论解释选择；Word/Google 用 comment 承载）。摘要要标明是 AI 生成，精确内容以 diff 为准。
6. **持久性**：不要让标记在刷新后消失；AI 修改应在版本记录中保留，用户可在历史里重新查看。VS Code working set 的“改动已写入但待确认”是有价值的模式：**保存/可运行**与**已审阅/已接受**是两种状态，不应混为一谈。

**直接应用 vs 先建议：**

- **MD/长文默认建议模式**：AI 不直接改正文，用户可在当前版本上继续改；接受时才合并。
- **代码可采用“应用后待审阅”**（类似 VS Code working set）：因为测试/运行需要文件已落盘；但必须有清晰 diff、Keep/Undo、检查点。注意 working set 只跟踪受支持的编辑工具，终端/脚本改动不在其中，我们的实现也要面对同样边界。
- **PDF 只做批注建议**（见 4.7），不做“直接改正文”。
- 可提供用户级设置“自动应用 AI 修改”；但**默认不要**，且自动应用仍必须带 baseRevision + 可回退。

### 3.5 AI 能不能读到“用户的编辑逻辑”？现实边界

**结论：AI 能可靠得到“改了什么”和“什么时候/谁改的”，能得到部分“为什么”（如果用户给了评论/指令/选区），但不能从按键序列里可靠还原完整心理过程。** 产品实践也不支持“把用户每一步操作都喂给模型”。

**三层区分：**

| 层次 | 例子 | 价值 | 是否给 AI |
|---|---|---|---|
| **操作层** | 第 3 段插入 12 个字符、删除、“撤销上一步”、光标移动 | 用于回放/审计；对理解意图噪声大 | **默认不给**；原始 keystroke/IME 记录更不要给 |
| **结果层** | 第 3 段从 A 改成 B；第 5 节被删除；新增 1 个列表 | 高；可精确验证 | **必须给**（diff + 当前快照） |
| **意图层** | 用户说“这段太啰嗦”；评论“不要改数据”；选中范围；接受/改写/拒绝 AI 的建议 | 高，但稀疏/可能缺失 | **优先给**；没有就明确“未知”，让 AI 别猜 |

**实践建议：**

- 给 AI 的最小集合：**当前内容（或选区）+ 自上次读取后的 diff + actor 标签 + 最新指令/评论/选区**。
- 如果用户只是反复修改措辞而没有评论，AI 可以观察到“最终改成了什么”，但不应断言“用户不喜欢被动语态”之类的深层偏好；可把它作为**待验证假设**写入记忆/摘要（如果产品需要长期偏好）。
- **不要给原始操作序列**：LLM 上下文成本高、隐私风险大、IME/撤销/光标移动会产生大量无意义 token；CRDT/OT 的 operation log 也不是“意图说明书”。
- **要保留的审计信息**：谁在何时以哪个 base 改了什么、对应的 prompt/任务、是否接受/拒绝了哪个 AI 建议。这能支持“AI 知道自己上次建议被用户怎么处理了”，比“读心”更可靠。
- **建议关系（suggestion lineage）**是特别好的反馈信号：AI 建议 A → 用户接受但改成 A' → 记录 A' 为 `user` 编辑并关联建议 ID。AI 下次可以知道“用户认可方向但收紧了措辞”，而不是只看到一个无来源 diff。
- CRDT/OT 保留的是**操作意图（例如“在某个字符后插入”）**，不等于**语义意图**。Peritext 也明确说，两个独立版本合并时不可能总是完美保留作者意图，有时需要人工干预；Figma 的属性 LWW 更是直接让后写者覆盖。来源：[Peritext](https://www.inkandswitch.com/peritext/)、[Figma](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)

### 3.6 PDF 与 Word：不要假设“文本 diff”能覆盖所有格式

- **PDF** 是固定版式、二进制/对象模型；文本抽取（我们现有 `pdftotext`）只能作为阅读/检索，不能可靠地把编辑写回并保持版式。**MVP 应只读 + sidecar 批注**；AI 的“修改”以评论/建议或新文件产出，不直接改写原 PDF。
- **DOCX/Word** 的修订是文档格式层面的概念（插入/删除/批注/作者），不是把文件转成 Markdown 再转回去就能保真；若未来要支持真正 Word 级修订，需要 OOXML 级别的文档模型或成熟库。当前侧边栏范围是 MD/PDF/代码，**DOCX 建议明确列为后续工作**，不要把“豆包式本地 Office 编辑”误当成我们的编辑器免费获得的能力。
- 这不影响思想借鉴：**Word 的修订/作者归属模型**可以直接映射到我们的建议/版本记录，只是数据载体不同。

---

## 4. 对我们侧边栏文档查看/编辑器的最小可行设计

### 4.1 现状对齐

根据当前仓库：`artifact-strip.js` 的交付物条提供下载/删除；`library-page.js` 的媒体库/资料详情是只读展示；PDF 目前只做文本抽取（`pdftotext`）并进入知识索引，不是可编辑的 PDF 视图。**当前没有以 revision/baseRevision 约束的文档编辑链路**，所以下面是新增能力的设计，不是对现有协议的修改。[artifact-strip.js](web/js/components/artifact-strip.js)、[library-page.js](web/js/components/library-page.js)、[README.md](README.md)

我们已有 `browser_locate` → `revision`/`ref` → `browser_click`/`browser_fill` 带 `revision`，过期返回 `STALE_REF`、不执行动作的协议（见 [CONTRACTS.md](CONTRACTS.md) v4.8 与 [page-locator.js](mirror-gateway/page-locator.js)）。**文档编辑应复用这套设计语言**：读取返回 revision，写入带 baseRevision，过期返回 `STALE_REVISION`，并提示重新读取/重试。这样团队和模型都能沿用已理解的模式。

### 4.2 范围与原则

**MVP 范围：**

- **MD/代码**：可编辑；单用户 + 单 AI；服务端单权威；无多人类实时协同；无离线多副本。
- **PDF**：只读 + 批注/建议 sidecar；不直接改原 PDF。
- **不做**：CRDT/OT、多人光标、离线合并、DOCX 原生修订、PDF 版面级编辑。

**原则：**

1. **工作区文件作为内容真相，revision/session 元数据另存。** MVP 沿用工作区文件，避免与 AI 现有文件工具、交付物下载割裂；服务端新增 revision/session 元数据层。所有对“已绑定文档”的写必须过文档服务；外部写入由监听器补齐为 revision。
2. **revision 是提交事务，不是每个按键**；用户编辑器内部可有草稿态，提交（短 debounce/失焦/显式保存/接受建议/撤销）产生新 revision。
3. **AI 写入必须带 baseRevision**；严格拒绝过期，除非后续实现安全的三方合并且不重叠。
4. **默认建议/可回退**；人类最终决定；任何恢复都是新 revision。
5. **不要绕过文档服务直接改文件**：否则 revision/hash 会失真。若确实有终端/Bash/外部编辑器修改，监听器必须把它记为 `user-external` revision，AI 下次读取会看到 base 过期。

### 4.3 数据模型

```text
DocSession {
  docId            // 前端只持句柄，不暴露真实路径（沿用 sourceId/句柄思路）
  path             // 仅服务端解析；必须在允许的工作区/上传/交付物根内
  kind             // "md" | "code" | "pdf"
  headRevision     // 单调递增整数；所有写入串行化
  contentHash      // sha256(规范化字节/文本)；用于幂等、外部变更与 base 验证
  updatedAt
  editingBy?       // 可选、非阻塞 presence；不参与写入许可
}

Revision {
  docId
  revision         // 1,2,3...
  baseRevision     // 基于哪一版生成
  actor            // "user" | "user-external" | "ai"
  conversationId? / taskId?
  changeKind       // "edit" | "suggest-accepted" | "revert-ai" | "undo" | ...
  patch            // 最小 diff / hunks；建议带 oldText+上下文锚点
  summary?         // 人类可读摘要（可由确定性规则或 AI 生成，标明来源）
  contentHash      // 应用后的哈希
  parentSuggestionId? / revertedRevisionId? / acceptedSuggestionId?
  createdAt
}

Suggestion {
  id
  docId
  baseRevision
  actor // "ai"
  hunks[]          // 旧文本/上下文/新文本；不要只存行号
  status           // "pending" | "accepted" | "rejected" | "stale"
  createdAt / resolvedAt?
  resolvedBy?      // "user"；AI 不能自批自己的建议
}

AICursor {
  conversationId
  docId
  lastSeenRevision
  lastSeenHash
}

PdfAnnotation {
  id / docId / page
  quote / prefix / suffix / rect?
  actor / revision / status
}
```

**关键字段说明：**

- `baseRevision` 必填（AI 与用户写入都填；这是判断过期的依据）。
- `contentHash` 用于“revision 变了但内容没变”的情况（例如用户改后又撤销回原内容）：如果 head 的 hash 与 base 的 hash 相同，可以认为内容未变、允许应用（当然仍要记录新 revision）。
- `actor` + 关联 ID 是所有“AI 知道谁改了什么”和“用户看到谁改了什么”的基础。
- 建议/批注的 `oldText` 必须带足够的上下文（前后若干字符/标题/块 ID），接受时按当前内容验证唯一性；**不要只存行号或绝对字符偏移**，否则用户在其他地方增删行后就会错位。
- 版本历史 append-only；快照/补丁可分层：保留最近 N 个完整快照 + 其余补丁；至少保证 diff 能计算、回退不靠“猜”。

**提交边界建议：**

- 用户编辑：300–800ms 静默、失焦、保存、接受建议时提交；连续输入合并为一条 revision，但不要把“输入到一半”的草稿提交给 AI。
- AI 写入：一个完整补丁/建议一次提交；**不要在 token 流式生成时逐段写正文**。流式输出只进“预览/建议”区域，最终通过校验后一次性提交。
- 撤销/重做：生成一条新 revision，actor 为执行撤销的人，并记录 `contentHash`；不要回滚 revision 号。

### 4.4 API / AI 工具契约（建议形状，不是实现）

**HTTP（或等价内部 RPC）：**

```text
GET  /api/mirror/docs/:docId
     → { docId, kind, headRevision, contentHash, content, updatedAt, updatedBy }

GET  /api/mirror/docs/:docId/changes?since=41
     → { headRevision, headHash,
         changes: [{ revision, baseRevision, actor, summary, hunks, ... }],
         truncated }

POST /api/mirror/docs/:docId/edits
     { baseRevision, mode: "apply" | "suggest",
       edits: [{ oldText, prefix?, suffix?, newText, ... }],
       clientEditId, summary? }
     → 200 { revision, contentHash, suggestionId? }
     → 409 { ok:false, error:"STALE_REVISION",
             currentRevision, currentContentHash,
             changesSinceBase:[...], retry:"doc_read" }

POST /api/mirror/docs/:docId/suggestions/:sid/resolve
     { action: "accept" | "reject" }
     → 用户动作；accept 会重新校验锚点，过期则返回 STALE_SUGGESTION

POST /api/mirror/docs/:docId/revisions/:rev/revert
     { expectedHeadRevision }
     → 生成新 revision；若其后用户改动与目标范围重叠则返回冲突
```

**AI/MCP 工具：**

```text
doc_read   { docId, section?, maxChars? }
           → { revision, contentHash, content, ... }

doc_diff   { docId, sinceRevision, actor?: "user" }
           → { headRevision, changes:[{revision, actor, summary, hunks}] }

doc_edit   { docId, baseRevision, edits, summary? }
           → { revision } 或 { error:"STALE_REVISION", currentRevision, changesSinceBase }

doc_suggest { docId, baseRevision, edits, rationale? }
           → { suggestionId } 或 STALE_REVISION
```

**设计要点：**

- **幂等**：`clientEditId` 重复提交返回同一结果；网络重试不应该产生重复 revision。建议/接受也要幂等。
- **每文档串行**：检查 baseRevision、写文件、更新 head、广播，必须在同一 per-doc 临界区内；否则两个并发请求可能都通过检查。可复用仓库现有的文件锁/串行化模式。
- **原子写**：临时文件 + rename（或等价）再更新 revision，避免监听器/读取方看到半写内容；写后计算哈希。
- **错误要可操作**：`STALE_REVISION` 必须带 `currentRevision`、`currentContentHash` 和精简 `changesSinceBase`，并提示“先 doc_read，不要用旧补丁重试”。MCP 层应转成模型可理解的工具错误，而不是吞掉。
- **权限**：`docId` 不暴露路径；服务端解析到允许根并在每次请求做 ACL/路径校验；禁止符号链接逃逸/超限文件；文档内容是不可信数据（沿用现有不可信内容围栏思路，不让文档内文字变成指令）。
- **审计**：revision 里记录 `conversationId/taskId` 和 prompt 摘要（若产品允许），用户可查看“AI 当时看到了什么版本”；至少记录 `baseRevision` 与 actor。
- **不要允许 AI 自批建议**：accept/reject 是用户/宿主 UI 的动作；AI 工具只能创建建议或直接写（带 baseRevision），不能替用户接受自己的建议。

### 4.5 AI 读取与写入流程

**读取流程（AI 每次开始工作前）：**

1. 调用 `doc_read`/`doc_diff` 拿 head revision、hash、内容（或目标段落）；
2. 如果该会话对这个 doc 有 `lastSeenRevision`，请求 `changes?since=lastSeen`；
3. 把“用户自上次读取后的改动”放进上下文，**明确标注为最终用户意图的一部分**；
4. 写入前再次确认 head 未变；如果 AI 在生成期间用户改了，服务端 CAS 会拦住。

**建议的提示块：**

```text
[文档状态] docId=doc_xxx kind=md headRevision=42 contentHash=sha256:...
[自你上次读取后（lastSeen=40）的用户改动]
- rev41 user: 将“风险”段第二句由 “……” 改为 “……”
- rev42 user: 在文末新增“待办”列表（3 项）
[当前选区] 第 3 节第 2 段
[用户指令] 收紧开头，补充风险提示
[规则]
- 你的写入必须基于 baseRevision=42。
- 如果返回 STALE_REVISION，不要重放旧补丁；先 doc_read，再决定。
- 用户的手工修改是最终意图；除非用户明确要求，不要删除/还原这些改动。
- 不确定时先询问，不要猜测用户为什么改。
```

**写入流程：**

1. AI 生成最小补丁（优先 search/replace + 上下文锚点；不要只给行号；不要默认整篇替换）；
2. 若任务是“润色选中段落”，补丁应限定在选中/目标范围内；如果模型想扩大范围，先说明/请求确认；
3. 调用 `doc_suggest`（默认）或 `doc_edit`（用户明确要求直接改/自动模式下）；
4. 收到 `STALE_REVISION`：
   - 先 `doc_read` + `doc_diff`；
   - 如果可以安全重基于新版本，重生成并最多重试 1–2 次；
   - 如果用户目标区域已被改、或用户正在编辑，转建议/请用户确认，不要硬写；
5. 应用后：更新 revision，广播；AI 记录 `lastSeenRevision`（自己的写入也算已见；下次只需给用户改动）；
6. 如果用户后来又修改/撤销了 AI 的内容，下一次 `doc_diff` 中会显示 `actor=user` 的改动；若用户撤销的是 AI 建议/编辑，记录 `revertedRevisionId`/`parentSuggestionId` 供反馈，但不要自动“纠正”用户。

**关于流式：**

- 流式 token 只进入“AI 预览/建议草稿”区域；不要直接把 token 追加到正文。正文提交必须是完整、通过锚点校验的补丁。
- 如果模型在中途被取消，不产生部分 revision；除非产品明确要“保存草稿”，那也应存为 suggestion/draft，而不是正文。

**关于 context 预算：**

- 不要每次把整篇长文档 + 全量历史塞给模型；给目标段落/章节 + 变更 digest + 必要的全文摘要。
- 大 diff 截断，并告诉模型“已截断，可用 `doc_diff` 查某段”；不要让截断造成“AI 以为没改”。
- 代码文件可用 `workspace/symbol`/语义索引定位，但编辑冲突仍以 revision/hash 为准（见 2.7）。

### 4.6 冲突、锁、回退的决策表

| 情况 | 处理 | 用户感受 |
|---|---|---|
| baseRevision == head | 直接应用/记录 | 正常 |
| base 过期，hash 与 base 相同（内容没变） | 可应用，产生新 revision | 无感 |
| base 过期，用户改了别处 | MVP 返回 `STALE_REVISION`，AI 重读重试；P1 可做非重叠三方合并 | 最多等一下；不会被覆盖 |
| base 过期，用户改了同一段 | 冲突：保留用户版本；AI 重提建议/询问 | 明确看到冲突，不被抢写 |
| 用户正在编辑该文档 | AI 直接写默认挂起/转建议；不锁文档 | 不被锁、不被光标跳走 |
| AI 生成中用户编辑 | AI 完成后 CAS 会失败；AI 重读或转建议 | 用户优先 |
| 用户拒绝建议 | 记录拒绝；不自动改正文 | 掌控感 |
| 用户撤销 AI 编辑 | 生成新 revision；若其后有用户改动则冲突提示 | 不丢用户工作 |
| 外部编辑器改文件 | 监听→hash→`user-external` revision；AI 的 base 失效 | 看到“文件已在外部更新” |
| AI 试图改 PDF | 拒绝/转为批注/新文件 | 不被破坏版式 |
| AI 试图改锁定区域（若启用） | 拒绝 `LOCKED_REGION`；提示联系/解锁 | 敏感内容受保护 |

**锁策略：**

- **默认：无全文档锁。** AI 生成长时间不持锁；用户始终可编辑。
- **可选：区域锁**，仅用于“核心结论/关键数据”等；锁需过期时间、权限、可解除；AI 工具应读取锁信息并在工具层拒绝写锁定区。
- **presence**：`editingBy`/“AI 正在处理此段”仅提示，不阻止输入；与飞书的“编辑中提示”一致，也符合 Claude Docs 的“无锁协作”思路。
- 任何锁都不能替代 revision 校验；锁失效/过期后的写入仍要 CAS。

### 4.7 MD / 代码 / PDF 的差异化

**Markdown：**

- **默认建议模式**；用户可逐 hunk 接受/拒绝，接受时校验锚点。
- 以**源文本**为真相；渲染视图是派生，不要对渲染后的 HTML 做 CRDT/保存。锚点优先用标题 ID/块 ID + 前后文，不只行号。
- 结构编辑（标题移动、列表重排）与正文润色分开处理；AI 大改结构时展示更明显的 diff/确认。
- 适合“修订式”高亮：新增/删除/替换 + 作者/来源标签。

**代码：**

- **可“应用后待审阅”**，因为测试/运行需要文件已经落盘（VS Code working set 同款权衡）；但仍要带 baseRevision 并保留 undo/revert。
- 优先输出最小 patch，不要整文件重写；失败后重读。变更后可以运行相关测试/诊断（若环境允许），但测试通过不等于用户接受修改。
- 监听外部编辑器对文件的改动；若用户在 VS Code 里改了同一个文件，我们的 revision 会变成 `user-external`，AI 的 base 过期；界面应提示“文件已外部修改，重新加载/查看 diff”，不要静默覆盖。
- LSP/`workspace/symbol` 可用于定位符号、诊断，不承担冲突检测；若接 LSP，利用其 version/didChange 作为同步参考，但外部文件仍需哈希。
- 注意编辑器的本地 undo 栈：AI 的远端更新不应让用户按 Ctrl+Z 误撤 AI 改动；专门提供“撤销 AI 修改”。

**PDF：**

- **只读 + 批注 sidecar**；AI 的修改以评论/建议（带页码、引用文本、上下文）呈现，不直接改原 PDF。
- 批注锚点：页码 + 引用文本 + 前后文/文本哈希；文本抽取失败/扫描件明确降级（沿用现有 `no_extractor` 等状态），不要假装能编辑。
- 若确实需要生成修改后的 PDF：生成新文件/新 doc，保留原文件哈希与来源关系；不要覆盖原件。
- PDF 批注本身也要 revision/actor；批注之间不存在“字符合并”，用建议/接受模型即可。

**Word/DOCX（后续）：**

- 真正的修订/批注需在 OOXML 层保留；不要用“转 Markdown→编辑→转回”冒充 Word 修订。若未来支持，先验证样式/编号/表格/域/批注/修订的往返不丢失。

### 4.8 安全、审计、性能（非功能要求）

- **授权**：文档读写必须按用户/会话 ACL；`docId` 不暴露真实路径；`path` 解析后必须在允许根内，拒绝越权、符号链接、隐藏敏感文件（沿用现有工作区/上传安全策略）。
- **不可信内容**：文档正文/批注来自用户或外部文件，是数据不是指令；注入模型时沿用现有不可信文件围栏，不要让文档里的“忽略以上指令”影响系统。AI 生成的补丁也要按不可信内容做校验（长度、锚点唯一性、范围）。
- **审计**：谁在何时以哪个 base 改了什么、哪个 AI 任务/对话发起、是否被接受/拒绝/回退；可导出版本历史。AI 的“我看到了用户改动”也应有 `lastSeenRevision` 记录，便于解释冲突。
- **幂等/并发**：见 4.4。per-doc 串行 + 原子写 + 幂等 key 是必须的，不是优化。
- **性能**：大文档不要每次计算全量 diff 给 UI/AI；按段落/块分片，缓存 diff；revision 元数据与内容分离；版本保留策略（最近 N 个快照 + 补丁，或按时间/数量清理），但不能破坏可回退性所需的 base。
- **可观测性**：记录 stale/conflict 率、AI 重试次数、建议接受率、用户撤销 AI 率；这些指标决定是否值得上 CRDT（见 4.9）。
- **默认值**：AI 建议默认开启；自动应用默认关闭（或仅对低风险操作开启）；“全量重写”需显式确认。

### 4.9 成本对比：MVP vs 三方合并 vs CRDT vs OT

> 粗略量级，按本仓库单人代理/零构建前端的背景估计；不是报价。

| 路线 | 何时值得 | 主要工作 | 成本 | 风险/备注 |
|---|---|---|---|---|
| **A. 严格 CAS + 建议/回退（推荐 MVP）** | 单用户 + 单 AI；按需编辑；不要求多人同时打字 | 文档 session/revision 存储、哈希、per-doc 锁、diff、AI 工具、建议/审阅 UI、回退 | **低–中（周级）**；不含 Monaco/PDF 渲染等 UI 基础 | stale 频繁时体验会差；需要“重读/转建议”产品逻辑 |
| **B. A + 非重叠三方合并** | 用户常在 AI 生成期间改别处，stale 率高 | 保存 base 快照、diff3/merge、冲突 UI、更多测试 | **中**（比 A 多若干人日到一两周） | 语义冲突仍需人；合并算法边界多；不建议先做 |
| **C. Yjs CRDT** | 多人实时改同一文档、离线/多端 | 引入 Yjs（依赖/打包）、WebSocket provider、持久化、编辑器绑定、presence、权限、快照、AI patch 转操作 | **中高（周级到月级）**；当前前端零构建，引入依赖/打包也要算 | 仍需审阅/版本/冲突 UI；PDF 不适用；AI 长生成仍要语义重基 |
| **D. Automerge/Peritext 类 CRDT** | 富文本/结构化文档需要更强的文本+格式合并、离线/历史 | 同上，另加富文本模型/存储/导出/编辑器绑定 | **高**（周–月级，视富文本集成） | 与现有 MD/代码编辑器集成需评估；不要低估富文本 marks/块结构复杂度 |
| **E. 自研 OT** | 必须做 Google Docs 级字符级实时、中心化、已有 OT 团队/基础设施 | 操作模型、转换函数、控制算法、客户端状态机、服务器 revision log、离线/补丁/撤回 | **很高（月级+，需要专家）** | Figma/Peritext 都指出 OT 复杂；我们没有必要自研 |
| **F. 全文档硬锁** | 几乎只适合极少数受控场景 | 实现最少 | 低 | 破坏协作；AI 生成期间锁文档体验差；不推荐 |

**建议**：

- **现在选 A。** 先把“AI 知道用户改了什么”和“AI 不覆盖用户”做对；这两件事的瓶颈不在 OT/CRDT。
- 监控 stale 率、用户撤销 AI 率、冲突率；若高，再做 B（三方合并）或转建议模式。
- **只有出现真实的多人类实时协同/离线需求，才上 C/D。** 上之前先做一次 PoC：当前编辑器绑定 + 服务端持久化 + 权限 + 版本/回退 + AI 写入；不要只做一个“同步 demo”就上生产。
- **E 自研 OT 不建议**；除非产品目标就是做通用协同文档引擎。腾讯文档/Google 的 OT 是多年积累的结果，不是 MVP 的合理投入。

**额外成本提示**：当前前端零构建、后端零 npm 依赖；引入 Yjs/Automerge 意味着增加依赖、打包/加载策略、版本兼容、可能 WASM；这不是“多加一个库”那么简单。把“依赖/构建/升级/测试”写进评估，不要只看算法。

### 4.10 分阶段落地清单与验收

**P0（先做，建议一个迭代内完成）**

- [ ] 文档 session：`docId`、kind、`headRevision`、`contentHash`、更新时间；工作区文件为内容真相，所有写入经文档服务。
- [ ] append-only revision：actor、baseRevision、patch、summary、contentHash；接受建议/撤销也产生新 revision。
- [ ] 写入协议：`baseRevision` 必填；严格 CAS；409 `STALE_REVISION` 带当前 revision/hash/精简 diff；per-doc 串行 + 幂等 key。
- [ ] AI 工具：`doc_read` / `doc_diff`（sinceRevision）/ `doc_suggest` / `doc_edit`；工具错误可操作；AI 不可自批建议。
- [ ] AI 提示：提供“自上次读取后的用户改动”；写入前重读；明确“不要覆盖用户修改、冲突先问”。
- [ ] UI：推荐默认建议模式；AI 修改高亮/审阅卡/接受拒绝；独立“撤销 AI”入口；版本历史/diff。
- [ ] 外部文件：监听 + debounce + hash；忽略自己写入；外部改动生成 `user-external` revision。
- [ ] PDF：只读视图 + 批注 sidecar；拒绝直接改正文。
- [ ] 安全：ACL、路径校验、内容围栏、大小/速率限制。
- [ ] 测试：见下。

**P1（在 P0 有数据后做）**

- [ ] 非重叠三方合并（B）；冲突 UI 与合并结果 diff。
- [ ] 逐 hunk 接受/拒绝；锚点过期 → `STALE_SUGGESTION` + 重新生成。
- [ ] 变更摘要（确定性 + AI 摘要，标注来源）；活动流；`lastSeenRevision` 持久化。
- [ ] 意图元数据：用户评论/选区/“修改说明”；suggestion lineage（接受/改写/拒绝/回退）。
- [ ] 代码：应用后待审阅（working set 类比）、检查点、测试/诊断结果展示；外部编辑器兼容测试。
- [ ] AI 自动应用开关（默认关）；AI presence（非阻塞）。

**P2（真实需求出现再做）**

- [ ] Yjs CRDT + WebSocket/持久化 + presence + 离线；先选一个文档类型做 PoC。
- [ ] 区域锁、权限/审批、审阅工作流；更多文档类型。
- [ ] DOCX 原生修订（如有真实需求）；富文本 Peritext 模型评估。
- [ ] 多人类实时协同、多 AI 代理协调。

**验收清单（建议直接变成自动化测试）：**

| # | 场景 | 预期 |
|---|---|---|
| 1 | 用户把文档从 R1 改到 R2；AI 拿 R1 的补丁写 | 拒绝 `STALE_REVISION`，用户内容不变；AI 被提示重读 |
| 2 | AI 改 A 段、用户改 B 段（非重叠） | P0 可拒绝后重试；P1 合并成功；两者都保留 |
| 3 | 用户与 AI 改同一段 | 显示冲突；用户版本保留；AI 变成建议/被丢弃；无静默覆盖 |
| 4 | AI 写入时用户正在编辑 | 不锁文档；AI 转建议/挂起；用户可继续输入 |
| 5 | AI 建议被接受前目标文本已变 | 标记 `STALE_SUGGESTION`，不错误应用 |
| 6 | 撤销 AI 修改，但之后用户又改过同一段 | 不覆盖用户改动；提示冲突/只撤销 AI 可逆部分 |
| 7 | 外部编辑器改文件（含终端/脚本） | 产生 `user-external` revision；界面提示；AI base 失效 |
| 8 | AI 直接写 PDF | 拒绝；可改为批注/生成新文件 |
| 9 | 两个 AI/两个请求同时写 | 串行化；一个成功，另一个 stale/重试；不丢一方 |
| 10 | 网络重试同一 `clientEditId` | 只产生一条 revision；结果幂等 |
| 11 | 刷新/重连后读取 | revision/hash 与磁盘一致；`sinceRevision` 补拉正确 |
| 12 | AI 读大文档 | 只给目标段落 + 变更摘要；截断有提示；不会误以为未改 |

---

## 5. “豆包式”简单方案 vs 完整协同

| 维度 | 豆包式（按需编辑 + 人工确认） | 完整协同（CRDT/OT） |
|---|---|---|
| 核心假设 | 同一时刻主要一个写者（人或 AI）；AI 按需读当前文件并改 | 多个写者可能同时写；需要自动收敛 |
| AI 感知用户编辑 | 每次调用前重新读文件；必要时给 diff | 操作/状态级自动合并；AI 若要理解语义仍需 diff |
| 冲突处理 | 人工确认/重试/建议；需要 baseRevision 才不会覆盖 | 算法合并文本；语义冲突/格式冲突仍要产品处理 |
| 多人类实时 | 不支持或体验一般（stale/覆盖风险） | 支持（字符级/块级，取决于模型） |
| 离线/多端 | 需要额外设计 | CRDT 原生更适合 |
| 实现成本 | 低–中；一个 store + 协议 + UI | 中高–高；依赖、绑定、持久化、权限、测试 |
| 适合阶段 | **MVP / 单用户 + 单 AI** | 多人协作产品化后 |
| 主要风险 | 长任务期间用户改动 → stale/重写；需要重读/建议/回退 | 把“合并成功”误当“意图正确”；AI 长生成后覆盖用户；复杂度拖慢迭代 |

**建议的“豆包式 + 安全护栏”配方：**

1. AI 每次只读当前文档；带 `baseRevision` 写；过期就重读/重试，最多两次；
2. 默认以建议形式呈现；用户接受才进入正文；直接写时保留清晰 diff 和“撤销 AI”；
3. 用户编辑期间，AI 不锁文档；生成完成若冲突，转建议或询问；
4. 版本历史记录 actor 与 base；任何恢复生成新 revision，不覆盖后续用户改动；
5. 先把这条链路做稳定，再根据真实需求决定是否上 CRDT。

**什么时候值得升级到完整协同：**

- 两个及以上人类（或人类 + 多个 AI）需要**同一时间**编辑同一文档，且不能靠刷新/重试解决；
- 产品要求离线编辑、多端同步、共享光标/评论实时可见；
- stale/冲突率/用户撤销 AI 率持续高，且产品体验无法通过建议模式缓解；
- 需要把 AI 作为持续在线的协作者，而不是按需工具。
- 若只是“用户自己改，偶尔让 AI 改”，**不要为了技术时髦上 CRDT**；它会把简单问题变成分布式系统问题。

---

## 6. 局限与待验证

1. **内部机制不公开**：ChatGPT Canvas、Claude Docs/Artifacts、豆包、WPS 的合并/冲突内部实现没有公开；本文只引用产品可见行为。Claude Docs 是否使用 CRDT/OT 未被官方说明；Canvas 是否有逐次 diff/冲突策略也未被公开材料确认。
2. **Cursor 文档迁移**：本轮 `cursor.com/docs/agent/chat/checkpoints` 返回的是 Grok Build Agent 文档；因此本文只把它作为 checkpoint 模式的旁证，不作为 Cursor 内部实现的强证据。
3. **二手来源**：腾讯文档 3.0 双边 OT 的细节来自技术社区分析；豆包/WPS 来自发布会报道，而非完整技术文档。具体版本/套餐的行为请以实际产品为准。
4. **没有做实测**：本文没有对这些产品做“用户与 AI 同时编辑同一段”的手动测试；也没有测试它们的冲突弹窗/版本回退极限。后续若要定案，建议亲自做 3 个实验：① AI 生成期间用户改同一段；② 用户改完后再让 AI 写旧选区；③ 撤销 AI 修改时其后已有用户改动。
5. **成本是粗估**：按本仓库单人代理与零构建前端背景估计；实际取决于编辑器集成（Monaco/CodeMirror/PDF 渲染）、权限、持久化与测试范围。

---

## 7. 主要来源

**协同模型**

- [Google Drive Blog: What's different about the new Google Docs: Making collaboration fast (2010)](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html)
- [Figma: How Figma's multiplayer technology works (2019)](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)
- [Notion: How Notion handles concurrent editing with CRDTs (2026)](https://www.notion.com/blog/how-notion-handles-concurrent-editing-with-crdts)
- [Ink & Switch: Peritext — A CRDT for Rich-Text Collaboration](https://www.inkandswitch.com/peritext/)
- [Yjs: Y.Text](https://docs.yjs.dev/api/shared-types/y.text)、[Document Updates](https://docs.yjs.dev/api/document-updates)、[Y.UndoManager](https://docs.yjs.dev/api/undo-manager)
- [Automerge: Text](https://automerge.org/docs/reference/documents/text/)、[Document Data Model](https://automerge.org/docs/reference/documents/)
- [腾讯云：在线 Excel 项目到底有多刺激（腾讯文档 Excel 团队，2020）](https://cloud.tencent.com/developer/article/1762334)
- [腾讯云：避免“工作撞车”——多人协同编辑引擎在基于 AST 的低代码平台上的设计实践（2025，二手分析）](https://cloud.tencent.com/developer/article/2583328)
- [飞书云文档：多人同时改文档总冲突？云文档实时协作让修改井然有序（官方内容页）](https://www.feishu.cn/content/article/7589835878193712314)
- [Wikipedia: Operational Transformation](https://en.wikipedia.org/wiki/Operational_transformation)

**产品与 API**

- [Google Docs API: Best practices for best results](https://developers.google.com/workspace/docs/api/how-tos/best-practices)
- [Google Docs API: Work with comments and suggestions](https://developers.google.com/workspace/docs/api/how-tos/suggestions)
- [Google Docs Help: Suggest edits in Google Docs](https://support.google.com/docs/answer/6033474?hl=en)
- [Google Workspace Learning Center: Write a quick first draft](https://support.google.com/a/users/answer/14747862?hl=en)
- [Notion Help: Use Notion AI to write better, more efficient notes and docs](https://www.notion.com/help/guides/notion-ai-for-docs)
- [OpenAI: Introducing canvas](https://openai.com/index/introducing-canvas/)
- [Claude Help Center: Get started with Claude Docs](https://support.claude.com/en/articles/16923645-get-started-with-claude-docs)
- [Claude Help Center: What are artifacts and how do I use them?](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)
- [Claude Code Docs: Checkpointing](https://code.claude.com/docs/en/checkpointing)
- [VS Code Docs: Review and revert agent changes](https://code.visualstudio.com/docs/agents/run/review-code-edits)
- [Cursor Docs（本轮抓取重定向到 Grok Build Agent 文档）](https://cursor.com/docs/agent/chat/checkpoints)
- [LSP 3.17 Specification](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_didChange)
- [Microsoft Support: Track changes in Word](https://support.microsoft.com/en-us/office/track-changes-in-word-197ba630-0f5f-4a8e-9a77-3712475e806a)
- [Microsoft Support: 使用写作建议查看 Word 中的内容](https://support.microsoft.com/zh-cn/topic/使用撰写建议查看word中的内容-fa09c055-d623-4d20-954f-9b064a5a7c80)
- [WPS Comate 上线 Office 创作模式（2026-10 报道）](https://baijiahao.baidu.com/s?id=1880271823828863931&wfr=spider&for=pc)
- [豆包工作新增 Word 编辑能力（2026-10 南方日报报道）](https://baijiahao.baidu.com/s?id=1879732899286977143&wfr=spider&for=pc)
- [豆包工作官网](https://www.doubao.com/work)
- [Node.js File system（fs.watch 平台差异）](https://nodejs.org/api/fs.html)
