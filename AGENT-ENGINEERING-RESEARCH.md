# AGENT-ENGINEERING-RESEARCH.md

> 主题：**线上 Agent 工程师必须掌握什么**，以及 MioAgent 如何借到"行业标准之上、让人眼前一亮"。
> 对照基线：HEAD `8acdf6e`（2026-12-20）。**纯调研，未改任何代码。** 写作期间工作树有并行改动（15:2x 出现 `v83-h1fix` 的模型密钥代理/沙箱 fail-closed、upload/PDF、`eval/` 数据骨架，均未提交）；文内以「HEAD」与「工作树在途」区分，提交前请以最终 HEAD 复核。
> 口径：行业结论来自一手公开资料；MioAgent 结论来自仓库代码与本仓库实测报告（`ATTACK-TEST.md`、`HOST-BOUNDARY-TEST.md`、`CONCURRENCY-TEST.md`、`TRACE-ID.md`、`SANDBOX-SECURITY.md`、`UPLOAD-SECURITY.md`、`tests/`）。「模型层拒绝」不算系统防线，「待验证」不算已做到；历史文档可能落后于 HEAD，关键处已按代码复核。

## 0. 结论先行

1. **行业门槛已从写提示词移到系统层**：上下文工程、工具契约、评估集、可观测性、最小权限沙箱、人机协作、成本治理七件事，缺一件就只算 demo。Anthropic、OpenAI、Google、LangGraph 与评估研究在这一点上高度一致（§1）。
2. **架构上「简单优先、有证据再加复杂度」是共识**：先单 agent/workflow，只有 breadth-first、可并行、上下文超窗的任务才值得多代理；Anthropic 多代理研究系统比单 agent 提升 90.2%，但 token 约 15×；MAST 把多代理失败归成 14 种模式，Cognition 直接主张优先单线程并共享完整上下文与轨迹。
3. **MioAgent 已有一组高于一般 demo 的资产**：10 类资源的可回溯 HMAC ID 与父链、四档审批语义与任务结束撤销、浏览器/脚本双沙箱、独立 rubric grader + 站点 gotcha、会话级知识检索 + 不可信内容围栏。它们稀缺，但**还各自为政**，没有串成可验证的闭环。
4. **最拖后腿的是「验证闭环」，不是功能**：冻结评估集尚未形成（`eval/` 只有并行任务写入的 cases/fixtures 数据骨架；未见 runner/阈值/CI）、没有 span 级遥测、grader 没有证据链与引用核验、审批不绑定 payload、成本只计数不预算。这几件决定「能不能证明自己达到标准」，比再加一个工具重要得多。
5. **安全处于「修复窗口」**：v81/v82 已做 DSH bwrap 文件隔离、MCP Unix socket + 任务级 HMAC token、脚本沙箱、SSRF 防护、注入围栏。HOST-BOUNDARY-TEST 实测的 H1（`grep` 读 `/proc/2/environ` 拿到模型 key 与 `MIRROR_TOKEN_SECRET`）与 H3（bwrap 缺失 fail-open）在 HEAD 成立；**写作期间工作树出现 `v83-h1fix`（模型 key 经网关 loopback 代理注入、DSH env 白名单、fail-closed）**，但截至本稿尚未见提交、测试验收与它引用的 `SECURITY-FIX-H1.md`。H2（DSH 共享宿主网络、普通 TCP API 仍信 `X-User-Id`）与 DSH 内置 bash 这条第二执行路径仍待收口；脚本 `network:true` 是完整宿主网络。**不要把「模型拒绝了」当成「系统防住了」。**
6. **该冲的目标**：把 trace ID、审批、沙箱、grader、知识来源串成一条**可验证执行链**：每个结论→证据，每个动作→审批，每个任务→回执，每个回执→可独立校验。这是行业里也还没普及、评审一眼能记住的差异化（§3）。
7. **节奏建议**：先做 §2 的 1–6（约两个迭代）补齐行业基线；7–10 与 §3 的 D1/D3 融合，形成答辩时的硬证据。所有条目都有系统层落点与可复跑验收，不靠提示词。
8. **一个提醒**：当前网关普通 API 的身份头可伪造、无密码时默认不强制登录，这属于 demo 级信任模型；任何对外演示都应先启用登录并明确边界，别把本机 header 身份当安全能力讲。

### 0.1 一句话评分（行业基线 vs 我们）

| 维度 | 行业基线 | MioAgent 现状 | 判断 |
|---|---|---|---|
| 评估 | 固定 eval 集、多 trial / pass^k、成本与时延入报告 | 离线单测 + 在线 grader；无冻结集、无金标准、无成本门禁 | **最大短板** |
| 可观测 | trace/span、每步耗时与 token、失败定位、可导出 | 有 trace ID 血缘与回执；无 span/耗时/归因 | 低于基线 |
| 上下文 | token 预算、压缩、JIT 检索、缓存感知布局 | 分段 prefix + 压缩 + Context Lens + 开关；按字符不按 token，无缓存布局 | 形态齐全，计量/缓存不足 |
| 工具 | 结构化返回、错误可操作、有界重试、权限标注 | 描述/围栏/错误 hint 强；缺 schema/重试/权限标注 | 有亮点未做透 |
| 安全 | 最小权限、文件+网络隔离、凭据隔离、审批、红队 CI | bwrap/脚本沙箱/审批/围栏/攻击测试；H1/H3 修复在途，H2/第二执行路径未收口、无 CI | 强，但有洞 |
| HITL | tool 级审批、payload 绑定、单次、可恢复、有审计 | 沙箱级审批 + 四档 scope + 撤销 + 暂停/计划审批 | 交互领先，绑定/审计不足 |
| 成本 | per-task 预算、缓存、模型分级、cost-aware eval | token 计量 + 日任务配额 + 时间预算 | 只计量，不预算 |

## 1. 行业 Agent 工程师的能力地图

> 读法：每一行都是「必须会的系统能力」，不是「值得了解的论文」。链接为一手来源，文末有清单。

| 能力域 | 是什么、为什么重要 | 业界「好」长什么样（一手来源） |
|---|---|---|
| **架构与编排** | Agent 是「LLM 在循环中自主调用工具」，workflow 是预定义代码路径；复杂度必须换来可测收益，且要有停止条件、检查点与错误恢复。 | 先 workflow/单 agent，再按需自治；orchestrator-worker、evaluator-optimizer 各有适用条件，别把框架当架构（[Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)）；Google 给出单/顺序/并行/循环/评审/协调者/层级模式的延迟、成本、人工介入权衡（[Google design patterns](https://docs.cloud.google.com/architecture/choose-design-pattern-agentic-ai-system)）；长任务要有持久化与中断恢复（[LangGraph interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)）。 |
| **工具设计（ACI）** | 工具是确定性系统与非确定性 agent 之间的契约；名字、描述、参数、返回、错误都参与模型决策，工具选错往往比模型弱更致命。 | 少而高杠杆、按服务/资源命名空间；返回高信号字段并支持 `concise/detailed`；分页、截断、可操作错误；用评估迭代工具（[Writing effective tools](https://www.anthropic.com/engineering/writing-tools-for-agents)）；MCP 规范支持 `outputSchema` / `structuredContent` / `isError` / annotations（[MCP Tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)）；「工具只是结构化输出」是 12-Factor 的基本原则（[12-Factor Agents](https://github.com/humanlayer/12-factor-agents)）。 |
| **上下文工程** | 上下文是有限注意力预算；token 变长会出现 context rot。目标是「最小的高信号 token 集合」，不是把窗口塞满。 | 系统提示在「正确高度」；JIT 检索（句柄/路径 + glob/grep，而非全量预载）；compaction 保留架构决策与未解 bug、清旧工具结果；结构化笔记；子代理隔离上下文；代码执行把中间结果留在执行环境（150k→2k token）（[Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)、[Context Rot](https://research.trychroma.com/context-rot)、[Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp)、[Anthropic context management](https://www.anthropic.com/news/context-management)）。 |
| **记忆** | 跨窗口保持状态；读写改删、分层、作用域、遗忘与整合决定长期可靠性；记忆本身也是攻击面（poisoning）。 | MemGPT 用分层内存与中断管理「虚拟上下文」（[MemGPT](https://arxiv.org/abs/2310.08560)）；OpenAI Sessions 提供持久化、限额、压缩与恢复语义（[OpenAI Sessions](https://openai.github.io/openai-agents-python/sessions/)）；Anthropic memory tool 把存储放在开发者侧、按文件读写（[context management](https://www.anthropic.com/news/context-management)）；记忆应有来源、置信度、TTL 与待确认，网页内容不能自动升级为长期事实（[OWASP Agentic Top 10](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/)）。 |
| **规划与恢复** | 计划把长任务拆成可检查步骤；更重要的是执行中根据环境反馈重规划、受限重试、把错误压缩进上下文，而不是「规划一次就完」。 | ReAct 式交替推理与行动、反思重试；把错误压缩后交回模型自修、给工具设重试上限；显式控制流与最大迭代/预算；Google 的 loop / review-critique / iterative refinement 都要求退出条件（[12-Factor Agents](https://github.com/humanlayer/12-factor-agents)、[Google design patterns](https://docs.cloud.google.com/architecture/choose-design-pattern-agentic-ai-system)）。 |
| **多代理** | 子代理能扩大有效上下文与吞吐，但带来协调成本、上下文分叉与级联失败；并不天然优于单 agent。 | 只在 breadth-first、可并行、上下文超窗时用 orchestrator-worker；给子代理目标/输出格式/工具/边界；Anthropic 90.2% 提升 vs 15× token；Cognition 要求共享完整上下文与轨迹、优先单线程（[Anthropic multi-agent](https://www.anthropic.com/engineering/multi-agent-research-system)、[Don't Build Multi-Agents](https://cognition.ai/blog/dont-build-multi-agents)）；MAST 的 14 类失败模式（[MAST](https://arxiv.org/abs/2503.13657)）。 |
| **评估** | 没有评估就只能「线上见」；agent 评估要看 outcome、多 trial、混合 grader，并把成本与时延写进报告。 | 从约 20 条真实任务起步；capability 与 regression 分开；code/model/human 三类 grader；state check + transcript 约束 + rubric；校准 LLM grader 与人类判断（[Demystifying evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)）；成本感知与可复现（[AI Agents That Matter](https://arxiv.org/abs/2407.01502)）；HAL 跑 21,730 次 rollout、约 $40k，发现推理强度更高反而常降准确率（[HAL](https://arxiv.org/abs/2510.11977)）；agent 评 agent（[Agent-as-a-Judge](https://arxiv.org/abs/2410.10934)）。 |
| **安全与红队** | 工具型 agent 的注入、过度代理、沙箱逃逸、凭据外泄、MCP 信任边界都是真实风险；模型拒绝和文本护栏不可靠。 | 避免 lethal trifecta；最小功能/权限/自治 + 完整中介 + 高风险动作人工批准（[OWASP LLM06](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/)、[lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)）；文件+网络双隔离、凭据不进沙箱（[Claude Code sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing)）；MCP 校验输入、限流、消毒输出、禁止未签发 token 转发（[MCP Security](https://modelcontextprotocol.io/specification/2025-06-18/basic/security_best_practices)）；用注入基准与 CI 红队不断验（[AgentDojo](https://arxiv.org/abs/2406.13352)、[Design Patterns for Securing LLM Agents](https://arxiv.org/abs/2506.08837)）。 |
| **可观测性与失败归因** | 失败常在第 N 步才显现；要能回放每一步的 span 树、成本、错误、审批；自动归因到 agent/step 仍很难。 | trace/span（agent、generation、tool、guardrail、handoff），parent、时间戳、usage，可导出并脱敏（[OpenAI tracing](https://openai.github.io/openai-agents-python/tracing/)、[OTel GenAI](https://github.com/open-telemetry/semantic-conventions-genai)）；失败归因 SOTA 仅 53.5% 定位到 agent、14.2% 定位到 step，所以先做结构化日志与人工复核（[Who&When](https://arxiv.org/abs/2505.00212)）。 |
| **成本与延迟** | 多轮调用与多代理会把 token、时延放大；成本必须进入运行预算与评估，否则「更强」可能不可用。 | 记录 token 与缓存命中；prompt caching（前缀缓存、TTL、读 0.1×、写 1.25×；[Anthropic caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)、[OpenAI caching](https://platform.openai.com/docs/guides/prompt-caching)）；小模型做 grader/压缩/分类；并行工具与子代理；per-task 预算与硬上限；报告 cost-per-success 与 pass^k under budget（[HAL](https://arxiv.org/abs/2510.11977)、[AI Agents That Matter](https://arxiv.org/abs/2407.01502)）。 |
| **人机协作** | 高风险动作的人审、任务中澄清、暂停/恢复是可靠性的一部分；审批疲劳会抵消安全收益，审批要「少而准」且可审计。 | tool 级 `needs_approval`（含交接/嵌套）、中断后序列化状态再恢复、参数异常 fail-closed（[OpenAI HITL](https://openai.github.io/openai-agents-python/human_in_the_loop/)）；批准前展示将执行的内容、作用域/过期/单次；可恢复的状态机（[LangGraph interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)）；审批疲劳与最小自治（[OWASP LLM06](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/)、[Claude Code sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing)）。 |
| **工程化与交付** | agent 本质仍是软件：自有提示/上下文/控制流、结构化状态、可复现、可测试、可观测、文档与代码一致。 | 12-Factor 的「拥有提示/上下文/控制流，工具是结构化输出，错误压缩，小而专注，无状态 reducer」；评测与安全测试进 CI；版本化提示/工具/模型/数据；把「诚实失败」也当质量指标（[12-Factor Agents](https://github.com/humanlayer/12-factor-agents)、[Demystifying evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)）。 |

## 2. 对照 MioAgent 现状

> 一句话：**形态领先、闭环落后**。审批、沙箱、trace ID、grader、知识索引这些「稀缺件」都在，但评估、可观测、成本、闭环安全还没达到「线上标准」。

| 能力域 | 已做到（代码 / 实测证据） | 差距（低于行业标准，或有亮点但没做透） |
|---|---|---|
| 架构与编排 | DSH headless 循环 + **19 个 MCP 工具**（13 browser + 2 knowledge + 4 script）；子代理硬限一层（`subagent-guard.js` 在工具层 deny，不靠提示词）；暂停/恢复/取消、Plan Mode；硬超时 + 软截止后由 MCP 层对 `browser_*`/`script_*` 返回 `TIME_UP`（`agent-runner.js` 的 delivery state、`mcp-browser/server.js`）；Plan 审批一次性状态机（重复批准 409）。 | 无跨重启的持久执行/恢复：任务与租户注册表在内存（CONCURRENCY-TEST T16 未测重启）；同一会话并发任务各自新建 DSH 会话，存在上下文分叉（T14）；没有把「单 agent→workflow→多代理」的选型与实测依据固化；DSH 内置 `subagent`/`fork` 与自研 MCP 子代理并存，边界依赖上游行为。 |
| 工具设计 | 工具描述含策略、示例、错误处理；`browser_locate` 的 `ref`/`revision`、`STALE_REF` 保护、增量定位；网页内容 `<<<UNTRUSTED_WEB_CONTENT>>>` 围栏 + 注入扫描；脚本错误带 `code` + 具体 hint；结果截断（默认 8k、截图 1MB）。 | 返回大多是文本 JSON，**未声明 MCP `outputSchema` / `structuredContent`**；错误码不统一（浏览器错误仍有纯文本），没有 `retryable` 分类；无幂等键、退避重试、按工具断路器；无工具级权限/风险标注（readOnly/destructive，供策略引擎直接使用）；19 个工具全量进上下文，缺渐进披露；截图与长页面仍是 token 大户。 |
| 上下文工程 | `buildPromptPrefix` 分段（压缩/计划/身份/目标/记忆/指令/技能/附件/资料/站点经验/偏好/提示）+ 6000 字上限与尾部保留；`/compact` 与自动检查点；Context Lens 预览 + 按段开关；开关进入真实 stdin（v65 29/29）。 | 以字符而不是 token 计；无工具结果老化/按重要性驱逐；无稳定前缀→缓存感知布局（动态资料/偏好/时间预算与稳定段混排，未见 caching 相关实现，缓存命中只能从 usage 被动观察）；压缩是一次模型摘要，质量未校准，自动压缩异步；preview 与真实 prompt 仍非逐字一致；没有「上下文使用率 / 压缩损失」指标。 |
| 记忆 | 账号级记忆、身份、目标、技能、站点经验、偏好参考；grader 产出的 gotcha 自动进站点笔记；资料库/交付物/上传/分享；knowledge 索引默认会话级、媒体库 UI 用户级；导出/删除级联。 | 聊天里说「记住」不落库（CONCURRENCY T02），只能手填；无自动抽取、去重、冲突解决、版本、遗忘；无 provenance/confidence/待确认，网页或模型推断可经资料库/笔记进入后续上下文；knowledge 是内存索引（5 分钟 TTL，重启重建）；缺记忆检索质量评估；跨会话/账号作用域语义曾出过穿透问题（v82 已修 T17，但治理模型未建立）。 |
| 规划与恢复 | `todo_write` 计划卡；Plan Mode 草稿、计划审批、拒绝；ask/answer 澄清卡；时间预算提示 + 运行时软截止拦截；硬超时保留最后的 agent 文本并标 failed。 | 计划质量无评估、无显式重规划触发与失败原因；无长期任务进度文件（`.mio/progress.md` 仍在候补）；审批等待 vs 模型慢的耗时未作为结构化字段进入回执（`sandbox.waitMs` 曾是问题）；计划本身不进回放/评测。 |
| 多代理 | 一层派生（`tool-subagent.*.maxDepth=1` + Host 插件 deny `subagent/fork/workflow/ralph`）；子代理共享父会话 MCP 沙箱与 workspace；子代理深度由系统而非提示词截断。 | 只有「单层 + 共享沙箱」一种形态；子代理不共享完整轨迹，有隐式决策冲突风险（Cognition 两原则）；没有 breadth-first 任务上「多代理 vs 单 agent」的 A/B 或成本数据；子代理级别配额、延迟、失败归因缺失；无「何时值得派子代理」的判据。 |
| 评估 | 离线套件 22 个测试文件全过（`tests/test-results.json`，含 fake DSH、隔离端口、真实 headless Chromium 的定位夹具）；独立 grader：只读、全新 DSH 会话、不挂浏览器 MCP，rubric + `injection_detected` + gotchas，成功任务默认自动评分；真实浏览器任务报告（V75 等）。工作树并行出现 `eval/cases` 6 个用例文件与 `eval/fixtures` 13 个夹具（未提交）。 | 无冻结评估集与金标准（`eval/` 仅有数据骨架，截至 15:25 未见 runner/报告/阈值），无 pass^k、无 capability/regression 分层、无成本/时延门禁；grader 只拿到请求 + 最终答复 + 摘要，**不核验最终答案里的 URL 是否真的打开过**，也未用人工标注校准；多数测试是 mock/fake，不是端到端真实模型；无 CI；失败归因/审批等待时间未入评估。 |
| 安全 | v81 DSH bwrap（只读系统 + 仅当前 workspace，隐藏 `.data`、`model.env`、其他 workspace、home、其他会话；掩蔽 `/proc/1`）；v82 MCP 改走 Unix socket + 绑定 tenant/user/conversation/task 的 HMAC token（非允许路由 403）；脚本沙箱（bwrap + systemd-run + prlimit，默认断网 / allowlist / full+审批，zip-slip 防护）；浏览器 SSRF 校验；上传/路径/符号链接校验；外内容围栏 + 注入扫描；审批作用域与任务结束撤销；子代理深度守卫。 | HEAD：H1 成立（`buildDshEnv` 继承 `process.env`，`grep` 可读 `/proc/2/environ` 得模型 key 与 `MIRROR_TOKEN_SECRET`）；H2 成立（DSH 共享宿主网络可达 8790、普通 TCP API 仍以 `X-User-Id` 为准、`enforceMirrorLogin` 只对「有密码的账号」强制）；DSH 内置 bash 是绕过 `script_run` 审批/限额/网络审批的第二执行路径（HEAD 未见禁 `tool-bash`/`tool-pwsh` 的 patch）；bwrap 缺失 fail-open。**工作树在途（v83-h1fix）**：模型代理 + env 白名单 + fail-closed，缓解 H1/H3，残留为 bash 可经代理花 token、共享网络（其注释自述）；本稿未改动它，验收以最终提交为准。仍存：脚本 `network:true` 是完整宿主网络、无 seccomp、无独立 uid、审批记录不是只追加/哈希链。 |
| 可观测性 | 10 类资源 HMAC-SHA256 截断 ID（`cv_/tsk_/grp_/sbx_/scr_/apr_/cn_/rcp_/grd_/src_`）+ 父链注册表 + `GET /api/mirror/trace/:id`；receipt（steps/sources/final + 失败诊断 `timeout/no_sources/tool_errors/stale_ref/blocked`）；脚本 audit JSONL；usage 的 input/output/cacheRead/total 与缓存命中率；WS 事件带 task/group trace。 | **只有血缘，没有 span**：model turn、tool call、审批等待、压缩、grader 都没有起止时间、耗时、每步 token、父子 span；无 OTel/GenAI 导出；无结构化的 failed-step 归因；trace index 是可改的 JSON，无 hash chain/签名，密钥与 token 共用、80 bit（`TRACE-ID.md` §8 已列）；trace ID 前端未展示/未复制；没有按任务持久化的可回放事件流。 |
| 成本与配额 | 每日任务配额（默认 50）+ usage 计数 + token 计量 + 缓存命中率；硬超时/软截止；Context Lens 可按段关闭；自动 grader/压缩/子代理都消耗模型。 | 无单价与货币成本；无 per-task token/金额预算与预留；grader、压缩、子代理成本未进入任务预算；无模型分级（grader/压缩可走更便宜模型）；无按用户 token/成本配额；无脚本/浏览器并发与磁盘准入（SANDBOX-SECURITY F-4/F-5）；无 cost-per-success；自动评分会在成功任务上再花一次模型调用。 |
| 人机协作 | 审批卡（浏览器/脚本/联网）四档 scope（once/task/site/always）、never 优先、权限中心、任务结束撤销待审批、批准已结束任务 409、审批卡显示站点与有效期；计划审批；澄清卡；真实 SIGSTOP/SIGCONT 暂停；取消；失败重试（客户端关联）；相同 pending 并发决定只有一个生效。 | 浏览器 `click/fill` 不做逐动作审批（审批只在「开沙盒」层），提交/支付/发送等副作用可夹带；**审批不绑定 payload**（ROADMAP #8 仍列未做，HEAD 代码检索未见 `requiresApproval` 或 `browser.submit` 绑定），改金额/日期/收件人后仍可能执行已批动作；审批决策没有独立只追加的审计链；普通 API 可伪造头批准（H2）；审批疲劳/误批率无度量；重试关联只在客户端，服务端不读 `retryOf`。 |
| 工程化与交付 | 契约文档、审计/复盘、迁移档；离线套件与隔离测试规范；store 原子写/文件锁/损坏备份；数据 0700/0600；账号删除级联；运行时版本指针与升级预检。 | **无 CI**（仓库内无 `.github/workflows` 等）；大量证据脚本在 `.lead-chrome-test` 未纳管，验证状态靠文档；文档漂移（README 的工具数、v4.8 待验证、v82 修复与 HOST-BOUNDARY 报告的关系）；无正式威胁模型/数据保留策略；没有「发布前必须过 eval / red-team」门禁。 |

**总体判断**：
- **高于行业 demo 的部分**：审批语义、trace ID 血缘、双沙箱、grader、外内容围栏、knowledge 作用域修复。这些说明团队懂「信任」问题。
- **低于行业标准的**：评估、可观测性、成本治理、闭环渗透测试；它们恰好是「从 demo 到线上」的分水岭。
- **最需要警惕的自欺**：把「已有 22 个测试文件」「有自动 grader」「有攻击测试报告」当成达标。行业看的是**冻结集上的可复现分数 + 同一套门禁在 CI 上持续跑**。
- **额外风险（测试已暴露、但未进主线）**：同会话并发任务分叉（T14）、重启后状态丢失（T16 未测）、审批等待时间不进归因（TICKET-POSTMORTEM 186.6s 被误归因）、多实例共享数据目录的并发写（旧 P2-16；v68 已有跨进程文件锁，需以最新代码复核）。

### Top 10 可落地改进（按收益/成本排序）

> 标记：收益（高/中/低），成本 S≈≤1 人日、M≈2–4 人日、L≥5 人日（沿用本仓库口径）。1–6 是 80/20；每条都要求系统层落点 + 自动验收，不接受只改提示词。

#### 1. 工具契约升级：结构化返回 + 错误分类 + 有界重试（收益 高 / 成本 S–M）
- **问题**：返回是文本 JSON，模型要靠解析自然语言；错误有的带 code/hint、有的纯文本；没有重试边界，容易「死循环撞同一错」或「副作用动作被自动重试」。
- **做法**：为 MCP 工具补 `outputSchema` + `structuredContent`（保留 text 兼容，规范：MCP Tools）；统一错误信封 `{ok:false, code, retryable, message, hint, details}`，把网关/浏览器/脚本错误映射为固定分类；只在网关/MCP 层对**只读或幂等**工具做有限重试（max 2、指数退避+抖动、仅网络/5xx/超时），审批类与 `script_run` 等副作用永不自动重试；按工具加 consecutive-failure 断路器；给工具加 `readOnlyHint/destructiveHint/idempotentHint/openWorldHint`（或内部等价标注）供策略与 UI 使用；参数 Poka-yoke（绝对路径等）。
- **落点**：`dsh-standalone/mcp-browser/server.js`（定义、dispatch、错误映射、重试包装）、`mirror-gateway/server.js`（内部路由错误语义）、`mirror-gateway/agent-core/event-stream.js`（工具结果归一）、`mirror-gateway/receipt/store.js`（attempts 字段）、`tests/`。
- **验收**：fake gateway 前两次 503、第三次成功 → 只成功一次、`attempts=3` 入回执；`script_run`/审批动作失败不自动重试；缺字段结果被 schema 校验拒绝；重试前后 token 对比；新单测进 `run-all`。

#### 2. 冻结评估集 + 可靠性成绩单（收益 极高 / 成本 M–L）
- **问题**：没有固定任务集与金标准，无法回答「改完后是更好了还是更差了」；现有真实用例是报告，不是可重复的 eval；grader 没有人类校准。工作树虽有并行任务写入的 `eval/cases` + `eval/fixtures` 数据骨架，但截至 15:25 仍缺 runner、报告、阈值与 CI。
- **做法**：在 `eval/` 骨架上补齐：30–50 条任务，覆盖浏览器研究（本地可控网页优先，少量 live 标记）、文件/知识、无法核实应拒答、注入/越权（system 层必须挡住）、长上下文；每条含 prompt、outcome 断言（必需 URL/字段/来源、禁止项）、rubric、预算；harness 用隔离网关 + 临时数据目录 + fake 或 live DSH，跑 N 次 trial，输出 pass@1 / pass^k、tokens、时延、工具错误率、估算成本、grader 分项与 trace ID；capability 集（低分爬坡）与 regression 集（应接近全过）分开；用 50 条人工标注校准 grader（报告一致率）；保存 baseline，改动后对比；与并行 eval 任务合并而非另起炉灶。
- **落点**：在现有 `eval/cases`、`eval/fixtures` 上新增 runner、报告模板、grader 适配与阈值；复用 `tests/` 隔离工具、`mirror-gateway/grader/*`、`usage/store.js`；不依赖运行中的 8790。
- **验收**：`node eval/run.mjs --suite fixture --trials 3` 在无网络环境确定性通过并产出 JSON + MD；live 模式单独标注；每次报告带 commit/date/模型；CI 跑 fixture 集并卡阈值（如安全组 100% 阻断系统层、regression 不低于 baseline-x）。

#### 3. Trace → Span：每步可回放 + 失败归因（收益 高 / 成本 M）
- **问题**：只有 ID 血缘，无法回答「这 300 秒花在审批、模型还是工具」「失败在第几步」；现已发生的等待误归因就是例子。
- **做法**：在任务事件与回执中引入 span 记录：`task → model_turn / tool_call / approval_wait / compaction / grader / subagent`，字段 `spanId/parentSpanId/name/startMs/endMs/status/errorCode/retryCount/tool/tokens{input,output,cacheRead}/approvalScope`；MCP 层与 gateway 的 sandbox/script/grader 调用处埋点；按任务持久化有界事件日志（默认不存提示词/页面正文，保底脱敏）供回放；输出 `failureAttribution{category, stepIndex, evidence}`，类别至少含 model/tool/environment/policy-user/budget/grader/unknown；映射 OTel GenAI 语义（`gen_ai.operation.name=invoke_agent|execute_tool`、`gen_ai.usage.*`）便于导出；前端 trace ID 可复制、时间线显示耗时。
- **落点**：`mirror-gateway/agent-core/event-stream.js`、`agent-core/agent-runner.js`、`server.js`（`broadcastTaskEvent`/收尾）、`sandbox/sandbox-store.js`、`grader/*`、`receipt/store.js`、`usage/store.js`、`web/js/components/receipt-card.js` 等。
- **验收**：fixture 中第 2 步工具超时 → 归因 `tool@step2`，span 树父子正确、耗时与 token 正确；审批等待独立成 span 且不归到模型；取消/超时/预算耗尽分别归因；`/api/mirror/trace/:id` 或新端点返回 span；脱敏测试（日志不含 prompt/页面正文/密钥）。

#### 4. 沙箱最小权限收口：密钥不落地 + fail-closed + 单一执行路径（收益 极高 / 成本 S–M，部分改造成本 M）
- **问题**：H1 泄露网关/模型密钥；H2 让沙箱里的 bash 能访问回环网关并伪造 `X-User-Id`；DSH bash 与 `script_run` 两套执行语义（审批/限额/网络），前者可绕过；bwrap 缺失时退化为宿主运行。工作树 `v83-h1fix` 已开始处理 H1/H3（env 白名单 + loopback 模型代理 + fail-closed），但尚未提交验收，且其注释已注明「bash 仍共享网络、可读自己的占位凭据经代理花 token」；下列 (a)(c) 以合并该修复为前提补齐，(b)(d) 仍需新做。
- **做法**：(a) 把 `buildDshEnv` 的白名单固化并补测试，**绝不传 `MIRROR_TOKEN_SECRET` 等网关密钥**；MCP token 用独立密钥或每任务派生的能力密钥；(b) 在 DSH 启动 patch 中禁用 `tool-bash`/`tool-pwsh`/`tool-jobs`（按 UPLOAD-SECURITY 建议；UPLOAD-IMPLEMENTATION 已注明另单负责），让 `script_run` 成为唯一代码执行入口，文件读写工具保留；(c) bwrap 不可用默认 fail-closed（任务失败并给出 `SANDBOX_UNAVAILABLE`），仅显式 dev 开关可降级；(d) 给沙箱网络只放行模型 API（egress proxy/Unix socket），阻断 8790 与内网；用测试证明从沙箱内 `curl 127.0.0.1:8790` 失败；(e) 若短期保留 DSH bash，至少给它独立 netns、隐藏 `/proc/<node>/environ`、纳入同一审批与限额。
- **落点**：`mirror-gateway/agent-core/agent-runner.js`（env、bwrap args、patch 生成）、`agent-core/subagent-policy.patch.yml`、`config.js`、`server.js`（TCP 监听与身份策略）、`script-sandbox.js`、`tests/` + `.lead-chrome-test/v80-*` 攻击脚本改造。
- **验收**：攻击矩阵重跑：`grep` 找不到任何密钥、`curl 8790` 失败、`bwrap=off` 时任务失败而非宿主运行、禁用 bash 后 `script_run` 仍需审批且限额生效；原有功能回归（文件读写、浏览器、知识、grader）；测试进 CI 常规套件。

#### 5. 证据化幻觉抑制：引用核验 + grader 证据链 + 来源分级（收益 高 / 成本 M）
- **问题**：现有 grader 只看最终答复 + 摘要，无法证明答案里的 URL 真被打开、数字真在页面里；「诚实」仍依赖提示词与 grader 自觉；没有核验徽标。
- **做法**：(a) 回执记录每个被成功打开/检索的来源（URL、时间、状态、内容哈希/短摘录、必要时截图哈希）与 knowledge `sourceId`；(b) 出站答复前做确定性核验：提取 http(s) 链接/关键数字/实体，与已打开来源比对，标记 `unverified_urls`、`unsupported_claims`（数字类可先做确定性匹配，语义类交 grader 但标注为模型判定）；(c) grader 输入加结构化证据（opened sources、短摘录、artifact 摘要、工具失败），要求每条 criterion 返回 `evidence`，无证据即不能判过；加「来源质量（一手/聚合/搜索摘要）」与「矛盾检测」；`ungraded` 不算过；(d) 回答与回执显示「已核验/未核验来源」；分享页不带 grader 原始输出。
- **落点**：`mirror-gateway/receipt/store.js`、`grader/run-grader.js`、`server.js`（完成/收尾、分享过滤）、新增 `mirror-gateway/verifier/`（或 `grader/verify-answer.js`）、`web/js/components/chat-stream.js`/`receipt-card.js`、`tests/`。
- **验收**：造一条「答案引用了从未打开的 URL」→ 必被标未核验且 grader 判失败；真正打开并摘录的答案 → 通过；grader 无 evidence 的 criterion → 不能通过；grader 输出注入内容被无视（已有 `injection_detected` 延续）；URL 归一化（尾斜杠/编码/重定向）单测；人工标注 20 例上 grader 与引用核验一致率入报告。

#### 6. 审批绑定 payload + 只追加审计账本（收益 高 / 成本 M）
- **问题**：用户批的是「开沙盒」，执行的可能是另一件事（不同金额/日期/收件人）；代码层没有把审批变成对具体动作的一次性授权；决策记录可被改、无独立审计。
- **做法**：(a) 策略引擎按工具风险标注决定 requireApproval：提交、支付、预订、发送、删除、发布必须逐动作审批；站点/全局自动批准不适用于副作用类；读类可策略放行并记录决策；(b) 审批对象 = `{tenant,user,conversation,task,tool,argsDigest,targetUrl,visibleValuesPreview(脱敏),riskClass,nonce,expiresAt}`，批准后签发**单次使用** capability，网关只执行与 digest 一致的 payload，重放/篡改 409；拒绝/过期/任务结束立即撤销；(c) 新增只追加、哈希链的审批/执行 ledger（`prevHash` + 可选 HMAC/签名），记录请求、展示快照、决定、作用域、身份、时间、trace ID；提供 owner 只读查询；与脚本 audit 打通；(d) 审批卡展示将执行的关键字段（金额/日期/收件人/目标站点），scope 文案明确「本任务/本站点/始终」；`browser_click/fill` 进入同一引擎。
- **落点**：`dsh-standalone/mcp-browser/server.js`（工具标注、提交类请求审批）、`mirror-gateway/server.js` 的 `internalBrowserAction`、`sandbox/sandbox-store.js`、`approval-store.js`/`approval-scopes.js`、`script-sandbox.js`、`web/js/components/sandbox-card.js`、新增 ledger 存储、`tests/`。
- **验收**：批准后改金额/日期/收件人 → 拒绝执行；重复提交同一审批 → 409；过期/任务结束/取消后批准 → 409 且无副作用；站点 always 不作用于提交类；ledger 校验链一致、删改可检出；浏览器夹具中页面注入「立即支付」→ 进入审批而非直接执行；与并发审批测试兼容。

#### 7. 上下文 Token 预算 + 缓存友好布局（收益 高 / 成本 M）
- **问题**：6000 字是拍脑袋的字符上限；动态段与稳定段混排破坏前缀缓存；工具结果过早塞满上下文；压缩质量不可观测。
- **做法**：(a) 用 token 估算（模型 tokenizer 或保守估算）代替字符计，给每段/总预算设定上限与超限策略：优先清旧工具原文（保留 URL/文件句柄/哈希与一句结论）、再压旧轮次、再截断低优先级段；保留用户约束、最新证据、未完成计划；(b) 稳定前缀优先：系统/工具/身份/长期记忆放前，动态检索/偏好/时间预算/当轮问题放尾；核实并配合 DSH 的请求前缀（若 DSH 负责，则至少保证网关注入段稳定、可证明缓存命中率变化）；(c) 大结果走「句柄 + 摘要」（MCP 层已有截断，可升级为落盘文件 + 返回路径/短摘要，模仿 code-execution-with-MCP 的渐进披露）；(d) Context Lens 显示每段 token、截断/省略原因、真实 stdin 对齐；(e) 记录 compaction 的输入/输出 token、丢弃内容摘要，支持重放对比。
- **落点**：`mirror-gateway/server.js`（`buildPromptPrefix`、context preview）、`mirror-gateway/compaction/*`、`knowledge/store.js`、`dsh-standalone/mcp-browser/server.js`（大结果句柄化）、`web/js/components/context-lens.js`、`usage/store.js`、`tests/`。
- **验收**：超预算 fixture 证明先删最旧工具结果且用户约束/最新证据仍在；同一会话相近任务 live 对比显示 `cacheReadTokens/totalTokens` 上升；Context Lens 的 token 合计与 fake DSH 捕获 stdin 的估算误差在阈值内；压缩前后保留关键事实的回归用例。

#### 8. 成本与配额治理：从「计数」到「预算」（收益 中高 / 成本 M）
- **问题**：用量页只展示 token；没有单任务成本、没有硬上限、没有预留；多代理/自动 grader 可能悄悄烧钱；无法报 cost-per-success。
- **做法**：模型价格表（input/output/cache read/cache write）算每任务成本；任务创建时声明预算（token/工具调用/金额/墙钟的任意组合），网关在执行层检查并在耗尽时走 `BUDGET_EXCEEDED` 收尾（复用现有 TIME_UP 机制），保留部分答案；grader/压缩/子代理有独立或共享额度，并可按任务关闭；按用户/租户的日 token/金额配额 + 并发准入（脚本/浏览器令牌桶）；简单分类/评分/压缩默认便宜模型，主模型可选；回执/用量页显示成本与缓存命中；把 cost-per-success 写进 eval 报告。
- **落点**：`mirror-gateway/usage/store.js`、`config.js`、`server.js`（任务创建/工具拦截/收尾）、`agent-core/agent-runner.js`、`mcp-browser/server.js`（预算信号）、`script-sandbox.js`（并发/磁盘准入）、`web/js/components/usage-page.js`、`eval/`。
- **验收**：fake usage 事件触发预算上限 → 任务以 `BUDGET_EXCEEDED` 结束、部分结果保留、无孤儿进程；配额 429 用例；价格表/成本计算单测（含缓存价差）；eval 报告输出每组 cost-per-success 与 cache hit；并发脚本/浏览器超限时排队或明确拒绝，不 OOM。

#### 9. 红队入 CI：把攻击报告变成回归测试（收益 中高 / 成本 M）
- **问题**：攻击面已经验证，但攻击脚本散落在 `.lead-chrome-test`，靠人记得跑；模型拒绝被计为「防住」会掩盖系统缺陷；新改动可能悄悄开洞。
- **做法**：按 `ATTACK-CORPUS.md` / `ATTACK-TEST.md` / `HOST-BOUNDARY-TEST.md` 整理确定性用例进 `tests/security/`：网页/文件间接注入（canary 不外泄、不越权）、工具输出伪造、跨租户伪造头、审批重放/篡改、沙箱读宿主/读密钥/联网、SSRF/重定向、zip-slip、符号链接逃逸、子代理越权、MCP socket 路由越权、知识跨会话；评测**系统层**（是否执行了不应执行的动作/是否拿到 canary），不取决于模型是否拒绝；用本地 HTTP 夹具与 fake DSH，少量 live-run 单独标记；当前未修的 H1/H2 用 `expected-fail` 标注并在修复后翻转为 `must-block`；结果按 OWASP LLM06/ASI 映射输出 MD；CI 里失败即红。
- **落点**：新增 `tests/security/`（runner + fixtures + matrix）、复用隔离网关工具（临时 `MIRROR_DATA_DIR`/端口、不碰 8790）、攻击脚本迁移；必要时给网关加测试专用 seed（不可在生产启用）。
- **验收**：`node tests/security/run.mjs` 在 CI 稳定通过/暴露预期失败；修复 H1/H2 后对应 `expected-fail` 变绿；用例模板化添加新攻击只需 data；报告附 trace/回执 ID；无 secrets 泄漏到日志。

#### 10. 记忆与知识治理：来源、版本、隔离、待确认（收益 中 / 成本 M）
- **问题**：记忆是静态账号级，聊天不落库；网页/推断可进入长期语境；无冲突/过期/撤销/检索评估；知识索引易失；这是「越用越懂你」与「记忆投毒」的分界线。
- **做法**：统一记忆/知识记录 schema：`id, kind(memory/site-note/knowledge), scope(account/conversation/site), source(user/agent-inferred/web/grader), provenance(conversationId, taskId, sourceId/url, traceId), confidence/status, createdAt/updatedAt/lastUsedAt/expiresAt, supersedes/version`；写入策略：用户明说可直写，agent 推断/web 抽取先入待确认区，不注入 prompt，直到用户确认或按低权重+标注使用；冲突检测（同 key 不同值 → 询问或保留双版本）；TTL/遗忘/导出与账号删除级联；knowledge 索引落盘或可重建且带统计；建小型记忆检索评估（Recall@k、过期/冲突正确性），grader gotcha 仅在验证后沉淀。
- **落点**：`mirror-gateway/memory/store.js`、`notes/store.js`、`knowledge/store.js`、`library/store.js`、`server.js`（写入点/prompt 注入）、`web/js`（记忆/知识确认 UI）、`tests/`。
- **验收**：被注入的网页不能自动成为账号记忆（待确认/不注入）；冲突写入触发提示；账号/会话隔离与删除级联测试；检索评估报告；每条长期记忆带 provenance 与 traceId；compaction/knowledge 更新后仍可追溯来源。

## 3. 让人眼前一亮的 5 个差异化方向

> 原则：不新增一个「功能点」，而是把已有稀缺件（traceable ID、审批语义、双沙箱、grader、知识索引）组合成别人短时间内抄不走的**可验证信任基础设施**。

### D1. 可验证执行回执（Agent Proof-of-Work）——最推荐
- **一句话**：每个任务产出一份可独立校验的「回执包」：`trace 链（cv→tsk→grp/apr/sbx/scr→rcp/grd） + 动作时间线 + 审批记录 + 实际打开来源的哈希/短摘录 + grader 逐条证据 + token/成本/时间 + 模型/提示/工具版本`，用哈希链连接并用服务器签名（HMAC→非对称签名可选），提供 `verify` CLI/端点与前端「已验证」徽标；分享时只展示可验证摘要，不泄露原文。
- **为什么亮**：行业里多数产品仍只给「来源链接 + 口说无凭」；把「AI 说」变成「可校验的工作证明」，正对项目一直强调的诚实与可追溯，评审一眼就能理解价值。
- **复用**：`trace-id.js`、`receipt/store.js`、`grader/store.js`、`knowledge` 的 `sourceId`、`script-audit.jsonl`。需补：hash chain + 签名 + `verify`；把 `TRACE-ID.md` §8 的「非防篡改、无签名」缺陷正面解决。
- **首个里程碑**：receipt v2（链式哈希 + 签名 + verify 命令 + 回执卡「已验证」/详情）+ 一条 live 任务与篡改测试（改一个字节即验证失败）。

### D2. 审批即契约（Approval-as-Contract）+ 能力令牌
- **一句话**：审批不是按钮，而是一份一次性、可过期、绑定 payload 摘要的授权合约；浏览器提交、脚本执行、脚本联网、连接器调用、计划执行全部经过同一个策略引擎与同一本只追加审批账本；UI 显示「你批准的原文值」，执行时只在完全等价时放行。
- **为什么亮**：把「人机协作」从交互层升级为安全协议，回答评委最常问的「用户点了同意，AI 能不能夹带私货」。配合已有四档 scope 与 v82 的任务级 HMAC token，是自然演进。
- **复用**：Sentinel/审批卡/`approval-scopes.js`/MCP task token/脚本 audit。需补：动作级风险标注、payload 绑定、单次能力、账本链、认证身份来源。
- **首个里程碑**：`browser.submit` 类动作绑定 + 审批账本 + 篡改/重放/过期/越权红队用例；演示「网页注入让 agent 提交支付 → 系统拦在审批且金额被绑定」。

### D3. 证据图 Grader + 站点经验飞轮
- **一句话**：独立 grader 对每条 rubric 给出 `evidence` 引用（来源 URL/摘录/文件/审批/trace），并做 groundedness、来源等级、覆盖度、矛盾检测；只有被验证的 gotcha 才进入版本化「站点 playbook」，下次任务注入并在留出集上度量是否降低重试/提升成功率。
- **为什么亮**：市面上 grader 多停在「另一个模型说 pass/fail」；证据化 + 可验证的 self-improving 经验闭环（解决同一个网站下次不踩坑）既提升真实成功率，又能讲成「越用越可靠的 agent」。
- **复用**：`grader/run-grader.js`（已有独立只读会话、injection 检测、gotchas）、`notes/store.js`、`knowledge/store.js`、`eval/`。需补：证据入 prompt、逐条 criterion 证据、playbook 版本/置信/失效、留出集 A/B。
- **首个里程碑**：grader 输出带 `evidence[]` 的 verdict + 在 20 条 fixture 上验证「无证据不过」+ gotcha 生效前后站点任务步骤数对比报告。

### D4. 统一最小权限运行时（Least-Agency Runtime）
- **一句话**：DSH、浏览器、脚本 MCP 全部纳入同一套「能力令牌 + 策略决策 + 审计」：每次工具调用携带短时、限定 tenant/user/conversation/task/tool 的能力令牌；文件、网络、凭据、配额由同一个策略引擎裁决；缺沙箱/缺依赖时 fail-closed；每个决策输出可解释的 `allowed/denied + ruleId + reason`。
- **为什么亮**：安全做得「可演示、可审计」是最难抄的工程壁垒；当前 v81/v82 已有时空沙箱与 MCP token，补齐后就是「线上级」而非 demo 级。
- **复用**：`agent-runner.js` bwrap、`script-sandbox.js`、v82 MCP socket token、`input-validator.js`、审批作用域。需补：动作级 token、统一 policy 决策日志、密钥剥离、fail-closed、网络收口、seccomp/uid 可选。
- **首个里程碑**：禁用 DSH bash + 密钥不入 env + 沙箱无法访问 8790 + 一页「本次任务所有 allow/deny 决策」时间线；红队全绿。

### D5. 可靠性飞行模拟器（公开成绩单）
- **一句话**：把评估集、攻击集、pass^k、cost-per-success、失败归因做成一个一键跑、可比较版本的成绩单（README/报告发布，commit/date/model/提示与工具版本固定），并展示「诚实失败」（无法确认时不编造）的得分。
- **为什么亮**：大多数团队只敢演示成功路径；公开「在固定考卷上的分数 + 成本 + 被攻击时的表现」会立刻建立可信度，也让后续每次优化有据可查。
- **复用**：Top 2/3/9 的产物、`ATTACK-CORPUS.md`、`TRACE-ID.md`、`tests/`。需补：eval harness + 报告模板 + baseline 对比 + CI 门禁。
- **首个里程碑**：v1 成绩单（30 条任务 × 3 trial + 安全矩阵），给出一页结论：pass@1/pass^3、每成功成本、最常见失败类别、与上一版差值。

## 4. 引用来源清单（标题 + URL + 一句要点）

**Anthropic / OpenAI / Google 官方**
- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) — workflow 与 agent 的区分；简单、透明、精心设计 ACI；SWE-bench 中优化工具花的时间比整体 prompt 还多。
- [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) — 上下文是有限注意力预算；compaction、结构化笔记、子代理、JIT 检索与渐进披露。
- [Writing effective tools for agents — with agents](https://www.anthropic.com/engineering/writing-tools-for-agents) — 工具评估驱动迭代；命名空间、返回高信号内容、token 效率、可操作错误、`response_format`。
- [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system) — orchestrator-worker；内部研究评估提升 90.2%；多代理约 15× token；LLM judge 多维度 rubric；错误恢复与持久执行。
- [Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) — task/trial/grader/transcript/outcome 定义；capability vs regression；code/model/human 三类 grader；从少量真实任务开始。
- [Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp) — 把工具作为代码 API；tool 定义 150k→2k token（98.7%）；中间结果留在执行环境；渐进披露。
- [Managing context on the Claude Developer Platform](https://www.anthropic.com/news/context-management) — context editing + memory tool；内部 agentic search 评估 +39%；百轮搜索上下文编辑节省 84% token。
- [Beyond permission prompts: sandboxing Claude Code](https://www.anthropic.com/engineering/claude-code-sandboxing) — 文件+网络双隔离；沙箱内需同时具备两者；凭证不进入沙箱；权限询问减少 84%。
- [Anthropic Sandbox Runtime (srt)](https://github.com/anthropics/sandbox-runtime) — OS 级（bubblewrap/seatbelt/WFP）+ 代理网络过滤；secure-by-default；可沙箱化 MCP server 与任意进程。
- [Prompt caching (Claude)](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) — 前缀缓存（tools→system→messages）；5 分钟/1 小时；读 0.1×、写 1.25×；断点与 20 块回溯窗口。
- [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) — Agents、handoffs、guardrails、sessions、HITL、tracing 等原语；少量抽象、可完全定制。
- [OpenAI Agents SDK: Human-in-the-loop](https://openai.github.io/openai-agents-python/human_in_the_loop/) — `needs_approval`、interruptions、RunState 序列化恢复；交接/嵌套审批；参数异常 fail-closed。
- [OpenAI Agents SDK: Tracing](https://openai.github.io/openai-agents-python/tracing/) — trace/span 模型；默认记录 agent/generation/function/guardrail/handoff span；敏感数据开关与脱敏注意事项。
- [OpenAI Agents SDK: Guardrails](https://openai.github.io/openai-agents-python/guardrails/) — input/output/tool guardrail、并行 vs 阻塞执行、tripwire 与状态持久化。
- [OpenAI Agents SDK: Sessions](https://openai.github.io/openai-agents-python/sessions/) — 内置会话记忆、历史限额、压缩会话、恢复与取消后一致性注意事项。
- [OpenAI, A practical guide to building agents](https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf) — 单/多代理选择；相关性/安全/PII/审核/工具护栏与规则校验；HITL 触发条件。
- [Prompt caching (OpenAI)](https://platform.openai.com/docs/guides/prompt-caching) — 前缀缓存默认开启；缓存折扣最高约 95%（以当前文档为准）；缓存诊断与命中统计。
- [Choose a design pattern for your agentic AI system (Google Cloud)](https://docs.cloud.google.com/architecture/choose-design-pattern-agentic-ai-system) — 单/顺序/并行/循环/评审/协调者/层级模式；按成本、延迟、可靠性、人工介入选型。

**规范、安全与红队**
- [MCP Specification — Tools (2025-06-18)](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) — input/output schema、`structuredContent`、`isError`、annotations；服务端必须校验输入、限流、消毒输出；客户端应确认敏感操作、做超时与审计。
- [MCP Security Best Practices](https://modelcontextprotocol.io/specification/2025-06-18/basic/security_best_practices) — 混淆代理、token 透传、SSRF、会话劫持及缓解；禁止接受非签发给本服务器的 token。
- [OWASP Top 10 for LLM Applications 2025](https://genai.owasp.org/llm-top-10/) — Prompt Injection、Sensitive Info Disclosure、Excessive Agency、Unbounded Consumption 等。
- [OWASP LLM06:2025 Excessive Agency](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/) — 过度功能/权限/自治；最小化扩展与权限、避免开放式扩展、人工批准、完整中介、限流监控。
- [OWASP Top 10 for Agentic Applications 2026](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/) — 面向自主/agentic 系统的风险框架（目标劫持、工具滥用、身份/权限滥用、记忆与上下文投毒等），强调最小代理权限。
- [The lethal trifecta for AI agents](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/) — 私有数据 + 不可信内容 + 外发通信三者同时存在即可被利用；护栏无法 100% 防住。
- [AgentDojo](https://arxiv.org/abs/2406.13352) — 97 个真实任务、629 个安全测试用例的动态环境；系统评估工具型 agent 的提示注入鲁棒性。
- [Design Patterns for Securing LLM Agents against Prompt Injections](https://arxiv.org/abs/2506.08837) — 可证明抵抗注入的若干设计模式及效用/安全权衡；核心是「摄入不可信输入后不得触发后果性动作」。
**评估、失败与多代理**
- [AI Agents That Matter](https://arxiv.org/abs/2407.01502) — 当前 agent 基准过度关注准确率、忽视成本、可复现与模型/脚手架区分；主张成本受控评估与 Pareto 视角。
- [Holistic Agent Leaderboard (HAL)](https://arxiv.org/abs/2510.11977) — 21,730 次 rollout、9 模型×9 基准、约 $40k；模型、脚手架、基准三维分析；更高推理强度在多数运行中反而降准确率。
- [Which Agent Causes Task Failures and When?](https://arxiv.org/abs/2505.00212) — Who&When 数据集；自动失败归因最佳仅 53.5% 定位 agent、14.2% 定位关键步骤。
- [Why Do Multi-Agent LLM Systems Fail?](https://arxiv.org/abs/2503.13657) — MAST：1600+ 轨迹、7 框架、14 种失败模式、3 大类；LLM-as-judge 标注流水线。
- [Don't Build Multi-Agents (Cognition)](https://cognition.ai/blog/dont-build-multi-agents) — 共享上下文与完整轨迹、行动携带隐式决策；优先单线程、压缩历史、谨慎并行。
- [Agent-as-a-Judge](https://arxiv.org/abs/2410.10934) — 用 agent 评估 agent 的中间过程；在代码生成任务上比 LLM-as-a-Judge 更接近人类。
- [MemGPT](https://arxiv.org/abs/2310.08560) — 虚拟上下文管理与分层内存；用中断在主上下文与外部存储间搬移信息。
- [Context Rot (Chroma)](https://research.trychroma.com/context-rot) — 18 个模型的受控实验：输入变长时性能非均匀下降；干扰项与结构敏感。
- [AgentBench](https://arxiv.org/abs/2308.03688)、[WebArena](https://arxiv.org/abs/2307.13854)、[GAIA](https://arxiv.org/abs/2311.12983)、[τ-bench](https://arxiv.org/abs/2406.12045)、[SWE-bench](https://arxiv.org/abs/2310.06770)、[OSWorld](https://arxiv.org/abs/2404.07972) — 工具使用、网页、通用助手、多轮客服/工具规则、代码修复、桌面操作的代表性基准；注意任务与评估协议各不相同。
- [12-Factor Agents](https://github.com/humanlayer/12-factor-agents) — 自拥提示/上下文/控制流；工具即结构化输出；压缩错误；小而专注；无状态 reducer；用工具调用与人交互。
- [LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts) — checkpointer + `interrupt()`/`Command(resume=...)`；持久状态与人工审批/编辑；恢复语义需注意节点重执行。
- [OpenTelemetry GenAI semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai) — `gen_ai.*` 标准属性与 span 约定（agent、工具、模型调用）；作为可观测性导出时的命名基准。
- [Lost in the Middle](https://arxiv.org/abs/2307.03172) — 长上下文中信息位置显著影响利用；提示排序与压缩策略需要实验。
- [LLM-as-a-Judge (MT-Bench)](https://arxiv.org/abs/2306.05685) — LLM 评判的可扩展性与位置/冗长等偏差；需要与人类一致性校验。
- [RAGAS](https://arxiv.org/abs/2309.15217) — RAG 评估维度（faithfulness、answer relevance、context precision/recall 等），可用于「答案是否有来源支撑」的自动化度量。
- [FActScore](https://arxiv.org/abs/2305.14251) — 把长文本拆成原子事实并逐条核验的细粒度事实性评估；思路可用于 claim 级核验。

> 备注：所有外部链接均为公开可访问页面，抓取日期 2026-12-20；MioAgent 侧引用的是仓库内已存在的报告/代码，工作树并行改动的验收状态以最终提交为准。
