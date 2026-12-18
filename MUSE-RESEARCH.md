# Meta Muse 研究：我们还没有、但值得抄的点

> 研究日期：2026-12-18
> 研究对象：**Meta 的 Personal AI Agent「Muse」**（官网 `muse.ai`，`about.fb.com` 官方发布，Help Center 在 `meta.com/help/superintelligence/`）
> 研究方法：官网 / 官方博客 / Help Center / Meta Newsroom / 设计总监访谈 / 第三方评测与新闻；**并已在 Chrome 中登录 `muse.ai` 网页版实机观察（2026-12-18，中文界面）**，实机见第 2.12 节。仍未使用移动端/桌面端客户端，移动端细节以官方文章为准。
> 已先核对本仓库：`README.md`、`AGENT-FLOW.md`、`V35-CONTRACT.md`、`web/js/components/`、`mirror-gateway/server.js` 路由与 `approval-store.js`、`connectors/store.js`、`memory/store.js`、`scheduler/store.js`，避免重复推荐。

---

## 0. 先确认是哪个 Muse（同名产品辨析）

| 产品 | 是什么 | 结论 |
|---|---|---|
| **Meta Muse**（`muse.ai`） | Meta 于 2026-09-08 发布的个人 AI Agent；官网现标题 *Muse — Your Personal AI Agent from Meta*；有 Secure VM、Sentinel、@muse.ai 邮箱、Muse Charm 硬件等 | ✅ **本文研究对象**。也正好是本仓库 README 所说"复刻 Meta Muse 风格"的那个 Muse |
| muse.ai（2025 年记录） | G2 上曾显示为视频平台（$5/月起，100GB，视频搜索/嵌入） | ⚠️ 同域名历史产品；2026 年该域名已是 Meta Muse 官网。不要拿 2025 年的 muse.ai 定价当 Meta Muse 定价 |
| MuseAI（`museai.cc`） | 国内 AI 绘画/模型社区 | ❌ 无关 |
| "Muse — canvas for ideas"（App Store） | 第三方思维画布 App | ❌ 无关 |
| 乐队 Muse | 英国摇滚乐队（账号 @muse 已转给 Meta） | ❌ 无关 |

> 结论：**"Muse AI agent" = Meta 的个人 AI 智能体**，不是视频平台、不是 AI 绘画站。下文所有"Muse"都指 Meta Muse。

---

## 1. Muse 是什么

### 1.1 定位

- Meta 官方定义：**"the world's first personal AI agent built for everyone"**（全球首个为所有人打造的个人 AI 智能体）；核心不是"回答问题"，而是"替你把事情办完"。
- 一句话架构：**每位用户一台云端的 Muse Secure VM（带完整浏览器的持久 Linux 电脑）+ 一个主 Agent + 独立的安全审查代理 Sentinel + 跨应用记忆/连接器**。App 只是遥控器，关闭 App 后 Agent 仍在后台继续干活，遇到变化或需要审批时再回来。
- 入口：iOS / Android / 网页 `muse.ai` / macOS / Windows（2026-12-16 上架）/ WhatsApp / Instagram 私信 / Chrome 扩展（侧边栏，使用用户自己的 Chrome）/ Meta AI 眼镜（Beta）/ Muse Charm 硬件。
- 底座模型：Muse Spark 1.3（发布时）；2026-10-12 发布 Muse Wonder / Muse Wonder Full 旗舰模型；2026-12-16 发布 Muse Image 2 / Muse Video 2。
- 时间线：2025 年成立 Meta Superintelligence Labs（MSL）；2026-08 Muse Code / Muse Glimmer；**2026-09-08 Muse 正式发布（美加，18+）**；2026-09-23 Connect 2026（Mac 客户端、眼镜、@muse.ai 邮箱预告、Muse Charm 预告）；2026-09-29 Muse for Small Business；2026-10-12 Muse Wonder；2026-11-05 实时语音 + 表情 Avatar；2026-11-06 Spaces；2026-11-13 Poppy 协议；2026-11-25 Instagram 私信；2026-12-01 Muse Charm 开售（$299）；2026-12-10 香港；2026-12-16 Windows 原生客户端 + Muse Image 2 / Video 2；2026-12-16 印度。
- 目标用户：**Meta 生态里的普通消费者（18+）**——"不用懂 Agent、不用配环境，在 WhatsApp 里说话就行"；后续扩展到小企业（Muse for Small Business）和开发者（Poppy 协议、`platform.muse.ai`）。
- 商业模式：免费 + 用量限制；订阅提额；长期计划从用户经 Muse 完成的交易中抽成（Zuckerberg 在 Connect 上表态，费率未定）；暂无广告（第三方报道）。

### 1.2 定价（官方 Help Center 口径）

| 档位 | 价格 | 额度 |
|---|---|---|
| Free | $0 | 有每周用量上限（首发时 Zuckerberg 口径约 1 亿 token/周；现行帮助页未写死数字） |
| **Power** | **$20/月** | **500M Muse tokens/周** + **10 通电话/天** |
| **Max** | **$100/月** | **3B Muse tokens/周** + **20 通电话/天** |

- 另可单独购买额外 Muse tokens（Help Center 有 "How to buy additional Muse tokens"）。
- 订阅在 `muse.ai` 或移动 App 内购买，月付自动续费；权益/可用性按地区与账号不同。
- 印度市场报道有本地档位（约 ₹1,799/月，第三方口径，未在官方页核实）。
- 早期报道：使用 Muse Wonder 需订阅（$20/$100 档），属第三方报道，未在官方帮助页逐条确认。

### 1.3 官方 / 文档 URL

- 官网：<https://muse.ai/>
- 安全与隐私：<https://muse.ai/security-and-privacy>
- 官方博客：<https://muse.ai/blog>
  - How We Designed Muse：<https://muse.ai/blog/how-we-designed-muse>
  - How We Built Safety Into Muse：<https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse>
  - Poppy（Personal Agent Protocol）：<https://muse.ai/blog/poppy-personal-agent-protocol>
- 发布稿：<https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/>
- Help Center 首页：<https://www.meta.com/help/superintelligence/2188553592054114/>
- 订阅帮助：<https://www.meta.com/help/subscriptions/1625680452306909/>、<https://www.meta.com/help/subscriptions/1021145227643680/>
- 官方博客（Voice / Spaces / Wonder / Charm / Image&Video）见第 8 节。

---

## 2. Muse 功能清单（逐条，带来源）

> 标注：`[官方]` 官方站/博客/Newsroom；`[帮助]` Meta Help Center；`[第三方]` 评测/新闻/访谈整理。

### 2.1 Agent 内核与沙盒

1. **Muse Secure VM**：每位用户独占一台云端持久 Linux 虚拟机，带完整浏览器、文件系统、终端、存储/CPU/内存；用户数据、连接器凭证都在这台 VM 里；别人的 Agent 进不来。`[官方]` <https://muse.ai/>、<https://muse.ai/security-and-privacy>
2. **后台持续执行**：关闭 App 后 Agent 仍在云端推进；任务完成/有变化/需要审批时再回来。`[官方]` <https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/>
3. **Agent 能写代码、自建工具**：有文件系统与终端，能写代码、编译、开发自定义 skill、处理并发子 Agent 和 crons。`[官方]` <https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse>
4. **子 Agent 群（swarms of subagents）**：主 Agent 派发临时子 Agent 并行做事，结果收回；主对话与旁聊都通向同一个主 Agent。`[官方]` 安全博客；`[第三方]` <https://zhuanlan.zhihu.com/p/2102333329747993510>
5. **浏览器子 Agent**：专门的 browser sub-agent 读页面、导航、填表；看到的是 **accessibility tree 快照，不是原始 DOM**；不能执行页面 JS、没有脚本动词、CDP 由运行容器外的 broker 管理。`[官方]` 安全博客
6. **Sentinel 安全代理**：同机独立、系统级隔离；Muse 提议动作，只有 Sentinel 能批准连接器动作和所有出网；决定 allow / deny / ask；每个出网请求在 L4/L7 检查（hostname、IP、端口、协议、方法、路径、解码后的请求）；SSRF 防护；**凭证代理**（模型只见 surrogate token，真实凭证在边界由 Sentinel 替换）；**tainted egress**（eBPF 追踪进程是否读过用户数据，读过就失去自动放行资格）；审批绑定到 connector/目的地/用途，支持一次性、会话、任务、时间窗、永久授权。`[官方]` 安全博客
7. **审批弹窗与对话分离**：Sentinel 把待审批动作直接推到客户端 UI 的对话框（不经过用户与 Muse 的对话），用户的回答直接回 Sentinel；审批是"严格能力"而非对话建议。`[官方]` 安全博客
8. **人工接管浏览器**：聊天里 "Open browser" 打开观看窗口；"Take control of the browser" **暂停** Agent 在浏览器里的动作；"Stop the task" 终止任务；用户接管或安全凭证填充期间 **Agent 完全暂停**。`[帮助]` <https://www.meta.com/help/2124746764949121/>
9. **Chrome 扩展**：在用户自己的 Chrome 侧边栏使用 Muse；Muse 的标签页自成一组，只能操作自己组里的标签；点页面 / 按 Esc / 把标签移出组即可暂停或接管；看不到保存的密码/历史/Chrome 设置，页面密码文本在给模型前被移除。`[帮助]` 同上
10. **Mac / Windows 本机 Computer Use**：可读写文件、读本机 App（Messages/Notes/Reminders/Mail/Calendar）、打开操作 App、点击输入、看屏幕截图；需用户授予 macOS 的 Accessibility / 屏幕录制 / 完整磁盘 / Automation / 通知权限；可按 App 阻止或设 Off/Read only/Read and interact；删除文件进废纸篓可恢复；关电脑后云端任务仍继续。`[帮助]` <https://www.meta.com/help/1126304576638594/>；Windows 版见 <https://www.ithome.com/1/042/526.htm>
11. **凭证保险库**：密码/支付方式存入 Secure Credential Store，模型不可见；用户自己输入浏览器密码时 Agent 也看不到；登录 UI 在客户端捕获后直接送 authd。`[官方]` 安全博客、发布稿
12. **一次性虚拟卡支付**：Stripe Link 为每次购买生成一次性卡号；适用购买有 Link 购买保护；支持保存卡登录支付；购买前**永远**要用户批准。`[帮助]` <https://www.meta.com/help/1436362127544482/>
13. **Confidential VM**：2026 年内推出，整台 VM（含数据和对话）用只有用户持有的密钥加密，连 Meta 都看不到（发布时为 "later this year"）。`[官方]` 发布稿；Help Center 有专页
14. **提示注入防御**：模型层训练、harness 层把外部数据标记为不可信、多个独立分类器检测、人工审批出 VM 的数据；浏览器另有一组分类器检测数据外泄、DOM/图片/下载文件里的注入、高风险表单提交；匹配 Meta 已知恶意网站库。`[官方]` 安全博客
15. **审计**：完整活动日志；用户可要求 Muse 提供回答来源；可按聊天/文件/系统文件/目标/记忆/定时任务查看和删除。`[帮助]` <https://www.meta.com/help/1385290430137537/>、<https://www.meta.com/help/2225571704857152/>

### 2.2 对话与交互（UI）

16. **单一长期主对话 + 气泡**：不像其他 AI 每次新开窗口；消息气泡保留，用来标记一段思路的起止；可打断、可一次发多个任务，不用等上一句回复。`[官方]` <https://muse.ai/blog/how-we-designed-muse>
17. **旁聊（Side chats）**：主对话之外可开独立旁聊组织话题，可删除；主对话与旁聊之间**保持感知**（同一个 Muse）。`[帮助]` <https://www.meta.com/help/1331373868832401/>；`[第三方]` 知乎体验文
18. **顶部头像 + 状态短句**：屏幕顶部始终有 Muse 形象；头像下显示它在做什么（"Is working" / "Making something" / "Is updating memory"）；点开头像看完整 Activity log、已批准权限、Upcoming。`[帮助]` 审批页；`[第三方]` 优设设计访谈
19. **渐进式披露**：默认只显示头像和一句"researching courses"之类的短描述；点开才看完整任务列表；再点进具体任务看步骤、命令、输出。**不把思维链铺在主界面**。`[第三方]` <https://www.uisdc.com/ai-as-colleague>；`[第三方]` 知乎体验文
20. **Goals（目标）标签页**：集中展示 Muse 在替你跟踪的长期目标与计划；可直接在 Goals 里操作，也可在聊天里谈；可删除；会定期 check-in。`[官方]` 设计博客；`[帮助]` <https://www.meta.com/help/2225571704857152/>
21. **Ideas（点子）标签页**：根据近期对话与兴趣动态生成**具体可执行**的任务建议（不是固定功能说明）；首发/引导期还有 tips。`[第三方]` 设计总监访谈、知乎体验文
22. **Feed（信息流）标签页**：用户自定义主题的个性化内容流（如工作日行业资讯、周末亲子内容），每天生成。`[第三方]` 设计总监访谈（官方 Help Center 目录未单列，见不确定性）
23. **Upcoming**：点 Assistant 图标进入，查看所有定时任务与提醒。`[帮助]` <https://www.meta.com/help/1484325780075655/>
24. **Spaces（空间）**：用自然语言让 Muse 生成**可持久、可编辑的交互页面**（礼物追踪器、每日文字游戏、旅行计划、工作台等）；可连接 App 在后台自动更新；可放侧栏、放主标签、隐藏、按日程出现；可继续让 Muse 改。`[官方]` <https://about.fb.com/news/2026/11/introducing-spaces-customize-muse-app/>
25. **Voice + 表情 Avatar**：实时语音可打断；avatar 随对话做表情手势；可选仅语音 / avatar 并排 / 全屏；数百种声音；移动/网页/Mac，右上角电话图标进入；首批美国。`[官方]` <https://about.fb.com/news/2026/11/introducing-muse-ai-voice-expressive-avatars/>
26. **主动消息**：Muse 可在没有提示时发消息；标准是"真正有用、值得打扰"；用户可让它调低/调高/关闭。`[官方]` 设计博客
27. **非轮流式**：Muse 不是 turn-by-turn；用户可中断或一次发多个任务；气泡标记思路边界。`[官方]` 设计博客；`[帮助]` 入门页

### 2.3 计划 / 进度 / 审批 / 接管 / 暂停

28. **审批范围五种**：Allow once / Allow for this task / Allow for this site / Always allow / Deny；可点 "See task details" 先看详情；默认允许普通浏览、对难以撤销的动作停下来；可调"更谨慎/更宽松"。`[帮助]` <https://www.meta.com/help/1385290430137537/>
29. **权限设置**：
   - Connectors：Ask for some actions（每次写动作和重要读动作都问） / Always ask（任何动作都问）
   - Web access defaults：Ask for some actions（信息可能被分享或访问不熟悉网站时问） / Always ask（访问任何网站都问）
   - Manage permissions：按 Connector 管理；按 Artefacts 和 scheduled tasks 管理；Allowed websites 查看并撤销。`[帮助]` 同上
30. **读/写分权**：读动作（看日历、读邮件）与写动作（发消息、购买）区分；许多 Connector 可只给读权限；OAuth 粗粒度 scope 之外还有更细的 connector/process/credential/request 级控制。`[官方]` 安全博客；`[帮助]` 审批页
31. **Undo / Stop**：可在聊天里让 Muse 撤销或停止某些动作（读网站、比价等）；发邮件等不可撤销的会明确说明。`[帮助]` 审批页
32. **重置**：Settings → Data controls → Reset Muse 永久删除所有信息、聊天、文件和活跃任务。`[帮助]` <https://www.meta.com/help/2225571704857152/>
33. **默认权限的渐进学习**：Muse 会逐渐学会哪些决定需要用户签字；用户可随时调整。`[帮助]` 审批页

### 2.4 记忆与身份

34. **Memory.md / Soul.md / Identity.md 文件化**：用户可直接读、直接改；Identity 含 name、creature、vibe、tagline；Soul 含 core truths、boundaries、personality；Memory 存长期信息。`[帮助]` <https://www.meta.com/help/2225571704857152/>、<https://www.meta.com/help/995796179982326/>
35. **自定义 Muse**：名字、性格/语气、沟通风格、emoji/视觉身份、头像、tagline；可对话修改，也可手动编辑；可让 Muse "回到默认性格"。`[帮助]` 同上
36. **记忆来源**：对话中直接说的、观察到的偏好/模式、连接器上下文、文件式记忆系统。`[帮助]` 同上
37. **forget 技能**：在聊天里让 Muse "忘记某个话题/某些交互"，它会尽力在记忆与支持文件中删除；可随时问 Muse 记得什么，或看 MEMORY.md。`[帮助]` <https://www.meta.com/help/2225571704857152/>
38. **从其他助手导入记忆**：Settings → Data controls → Import memory，上传对方导出的 `.zip`，Muse 用来自动建立对你的理解。`[帮助]` <https://www.meta.com/help/995796179982326/>
39. **下载 Muse 数据 / 导出账号信息**：Settings → Data controls → Download your Muse data；或 Accounts Centre 导出。`[帮助]` <https://www.meta.com/help/2225571704857152/>
40. **训练开关**：默认开启"用交互改进 Meta AI 模型"，可关闭；关闭后历史交互也不用于训练；Confidential VM 下不用于训练。`[帮助]` 同上

### 2.5 产出物

41. **Artifacts**：文档、PDF、网页、电子表格、图片、代码、播客、交互式单页工具/可视化、dashboard、tracker、study guide；在聊天里发出，也可独立存在于聊天之外；保存在 Library；可编辑、可引用之前文件；分享需用户开启或审批。`[官方]` 设计博客；`[帮助]` <https://www.meta.com/help/2074655449783957/>
42. **Library**：完成的 artefacts 存入 Library；可看 System files（所有上传/创建的文件）；可删、可打开编辑。`[帮助]` 入门页、数据管理页
43. **Spaces**：见第 24 条——本质是"会持续更新、可交互、可编辑的持久产出物"，是 Artifacts 的进一步产品化。`[官方]` Spaces 发布稿

### 2.6 技能与连接器

44. **内置 Skills（无需安装）**：播客、图像生成、研究整理、文档、dashboard、浏览网页等；Muse 自动判断用哪些；Activity log 可看用了哪些 skill。`[帮助]` <https://www.meta.com/help/2797651547267109/>
45. **Connectors**：连接邮件、日历、Instagram 等；可按 Connector 设权限；可让 Muse 在聊天里 "Connect my Gmail" 连接；可在 Settings → Connectors 断开；断开后历史记忆/对话仍可能保留；可要求 forget。`[帮助]` <https://www.meta.com/help/1687253048996149/>
46. **连接器主动推送**：日历 Connector 可在日程变化时自动更新 Muse；邮箱 Connector 可让 Muse 读新邮件；连接前会标识哪些 Connector 会这样做；Muse 不会下载整个收件箱除非用户要求；可在 Settings 管理是否读新邮件。`[帮助]` 同上
47. **Custom Connector**：Muse 可引导用户为没有现成 Connector 的服务创建自定义连接器，可能需从服务获取 API 信息；凭证存 Secure Credential Store；Meta 不审核自定义连接器。`[帮助]` 同上
48. **@muse.ai 邮箱**：每个 Muse 可有自己的 `@muse.ai` 地址，与个人邮箱分开；可转发选定邮件给 Muse 或让 Muse 发邮件；可验证外部邮箱，让来自该地址的指令被识别为本人；敏感话题（财务、健康、凭证）会额外确认或拒绝；有发送频率限制。`[帮助]` <https://www.meta.com/help/1149305437517250/>
49. **打电话**：Muse 可代打电话（预约、问库存等）；Power/Max 分别 10/20 通/天。`[帮助]` 订阅页；`[第三方]` 腾讯云文章
50. **Muse for Small Business**：接入 Asana、Box、Canva、Dropbox、Figma、QuickBooks、Notion、Shopify、Slack、Stripe、Zoom 等；可设经营目标、找客户、分析销售/财务；发布/发送/支出需批准；2026-12-10 又新增 Adobe、Airtable、Gusto、Hootsuite、HubSpot、Xero、Zendesk。`[第三方]` 新闻；`[官方]` Poppy 博客
51. **Poppy（Personal Agent Protocol）**：开放标准，`poppy.json` 告诉个人 Agent 商家提供什么、怎么联系；支持网站、API/MCP、商家自己的 Agent；支持 OAuth 让顾客授权、识别真实顾客、跨渠道会话、商家 Agent 直接对话；合作伙伴含 Sierra、Genesys、NiCE、Decagon、Rocket、Shopify、Stripe、Walmart；Muse 是首个支持的 Agent；开发者可在 `platform.muse.ai` 申请已验证连接器。`[官方]` <https://muse.ai/blog/poppy-personal-agent-protocol>

### 2.7 主动性与调度

52. **提醒 / 定时任务**：一次、每天、每周、自定义间隔；按用户时区；可查看/取消/修改；提醒以对话消息送达；已过时间会提示并建议替代。`[帮助]` <https://www.meta.com/help/1484325780075655/>
53. **Goals 定期 check-in**：目标会被持续跟踪并发送 check-in。`[帮助]` 数据管理页
54. **事件驱动**：Muse 会按计划、响应相关事件继续工作；完成后台工作后评估结果是否值得打扰，只在有实质新信息或需要输入时通知。`[官方]` 设计博客
55. **心跳 / 主动性**：不等用户唤起，定期自动唤醒检查目标、推进待办。`[第三方]` 人人都是产品经理（设计博客内容转述）

### 2.8 分享与协作

56. **分享产出物**：Muse 不会主动把 artefacts 分享给他人，除非用户打开分享或审批请求；Spaces 的多人协作官方称"正在探索"。`[帮助]`  artefacts 页；`[官方]` Spaces 发布稿
57. **发给别人**：可通过 @muse.ai 邮箱/连接器发邮件、发消息；建议让 Muse 注明"由 AI agent 生成"。`[帮助]` 入门页、邮箱页

### 2.9 多 Agent

58. **一个长期主 Agent + 临时子 Agent**：不是"一支长期存在的 bot 团队"；主 Agent 派发/收回，子 Agent 临时并行；主对话和旁聊共享同一个主 Agent。`[第三方]` 知乎体验文；`[官方]` 安全博客（swarms of subagents）
59. **并发子 Agent + crons**：VM 有足够 CPU/内存处理并发子 Agent 和 crons。`[官方]` 安全博客

### 2.10 平台与分发

60. 入口：iOS / Android / Web / Mac / Windows / WhatsApp / Instagram DM / Chrome 扩展 / AI 眼镜 / Muse Charm / Muse Home Link（USB-C 智能家居桥，ESP32-C5，免费发 5000 台给订阅用户）；Muse Gadgets 开源硬件 SDK。`[官方]` <https://muse.ai/>、<https://about.fb.com/news/2026/12/meet-muse-charm-the-on-the-go-device-made-just-for-your-muse/>；`[第三方]` 36kr / 知乎
61. **Muse Charm**：$299 掌上设备，2 英寸 OLED、双摄、5G、指纹、续航 24h，12-01 开售；Jolly 形象住在屏幕里。`[第三方]` 多篇报道；`[官方]` Newsroom

### 2.11 定价与商业模式

62. 见第 1.2 节。补充：Zuckerberg 称长期靠交易抽成；"免费 + 订阅"是获客，交易是长期变现；目前无广告。`[第三方]` 人人都是产品经理、CNBC 转述

### 2.12 实机观察（网页版 `muse.ai`，已登录，中文界面，2026-12-18）

> 以下是在用户 Chrome 中实际打开并点击观察到的**一手 UI 证据**（非官方文案转述），与第 2 节互相印证。未发送任何消息、未修改任何设置。

**整体布局**
- 左侧窄图标栏（无文字）：聊天、搜索、**动态**、**点子**、**目标**、**资源库**、设置（齿轮）、`+`（创建空间）、下载 Muse 应用、底部菜单（键盘快捷键 `Ctrl+/`、下载应用、报告问题、设置 `Ctrl+,`）。
- 聊天页顶部：左上"聊天"菜单（打开聊天与旁聊）；右上"通话"（电话图标，当时禁用）、"邀请"。
- 聊天页右侧面板（点头像打开）：顶部 Jolly 头像 + 名称 "Muse" + 状态 **"空闲中"**（带小图标）；下方三个 tab：**动态 / 批准 / 身份**。实测打开"动态"、"批准"、"身份"时均一直显示 skeleton 加载占位（本环境数据接口较慢），未看到完整内容。
- 设置是居中模态：左列 **通用 / 浏览器 / 连接器 / 钱包 / 安全存储 / 权限 / 消息渠道 / 设备 / 数据控制 / 帮助与支持 / 法律信息 / 退出**。
  - 通用：Meta 账户、语言、外观（模式：浅色/深色/自动；主题颜色 = 头像配色板）。
  - 权限：空状态"连接即可管理权限"；连接器：空状态"连接即可查看连接器"；浏览器：空状态"连接即可管理浏览器设置"。
  - 数据控制：我们重视你的隐私、**导入记忆**、**导出你的信息**、**重置 Muse**（红字："永久删除你的 Muse 数据，包括聊天记录、文件和正在进行的任务。"）。
  - 消息渠道："在其他消息应用中与你的客服聊天。"
- **头像与状态**：Jolly 毛绒形象（米黄色）+ 名字 + "空闲中"；头像右下角铅笔按钮（编辑形象）；右侧面板关闭后头像会停在左上角。→ 直接验证了"头像下状态短句"的交互。

**聊天页**
- 有 "**小贴士 7：我可以为你制作东西**" 这类 onboarding 卡片：说明已做过"纽约旅行计划空间"，还能做幻灯片、文档、追踪表；提示"可以从左上角菜单开启一个侧边聊天"；底部是**可点击的建议按钮**"好，做一个我附近周末活动的仪表盘"。
- 消息操作：**留下心情**（表情反应）、**回复**、**共享页面**、**更多选项**；生成图片以附件按钮出现（如 `goals.png`、`artifact.png`，可打开）；页面有灰色占位块（内容懒加载）。
- 输入区：`+` 附加文件、`消息` 输入框、麦克风（语音输入）。

**点子页（Ideas）**
- 标题"点子"，副标题"我一直在思考各种新奇的方式来帮你。我会把我觉得超棒的点子放在这里。"
- 按主题分组：**健康与健身 / 购物 / 财务管理 / …**；每条 = emoji + 标题 + 2 行描述 + `…` 菜单；整卡可点。示例：
  - "拍下你的餐食，我会帮你记录每一卡路里。"
  - "告诉我你想买什么。我会为你并排展示每个选项。"
  - "我可以帮你找出并取消那些忘了关掉的订阅。"
  - "设置一个储蓄目标。当你偏离计划时，我会提醒你削减哪些开支。"
- 特点：**具体动作 + 可交付结果**，不是"我能帮你规划"这种空话；这正是我们要抄的写法。

**目标页（Goals）**
- 标题"目标"，右上"目标选项"菜单；分区"**追踪**"（绿色圆点）下列出长期目标，每行：**完成勾选框 + 标题 + 当前进展/阻塞说明 + `…` 菜单**。实测两条：
  - "2027年1月深圳往返纽约行程" —— "距1月15日出发还有28天，12月16日查到达美香港往返JFK为US$1,181、阿联酋深圳往返纽瓦克约US$1,353，仍待确认美签与是否出票。"
  - "东京3日游" —— "行程音频已发送，仍待提供出行日期和人数，才能按每晚¥600-1200查酒店实时价。"
- 下方"**创建目标**"按类别：健康 / 人际关系 / 金融 / 职业 / 兴趣 / 效率提升 / 其他（带箭头）。
- 关键观察：目标不是"任务列表"，而是**带数字、日期、阻塞原因的状态摘要**；用户可以直接勾完成。

**资源库（Library）**
- 左侧子导航：搜索框；文件 → **空间 / 文档**；影音内容 → **图片 / 视频 / 播客**；底部 **系统文件**。路由分别为 `/library/artifacts?view=web`、`?view=documents`、`/library/media?view=images`、`?view=video`、`/library/podcasts`、`/library/files`。
- 主区：标题"空间"，"最近"网格；卡片带缩略图、名称"纽约旅行计划"、副标"空间 · 周五"、勾选框、`…`。右上"选择"、排序、**蓝色主按钮"创建空间"**。
- 说明：Spaces 与文档/图片/视频/播客/系统文件同属 Library，但**在视觉上是第一类**。

**Space 详情（纽约旅行计划）**
- 全屏页面：顶部返回/标题"纽约旅行计划"、`…`、关闭；左侧图标栏出现该 Space 的固定入口（**可钉在侧栏**）。
- 内容是一张**真实可交互的网页**：顶部大图 + "冬日纽约" + "深圳 SZX → 纽瓦克 EWR · 1人" + "1月15日 - 1月29日 · 14晚"；徽章"**距出发还有 28 天**""**机票待订 · 报价 ¥8,943**"。
- 航班卡："阿联酋航空 · 经济舱"、两段行程与中转、总价、"**我订好了，标记已订**"按钮、"打开 emirates.com"外链。
- 页内 tab：**行程 / 灵感 / 预算 / 清单**；"按天排程"显示"0 个安排 · 已排 0/15 天"；预算页有"**+ 记一笔**"。
- 这说明 Space = **带状态、可勾选、可记账、可跳外链的持久小应用**，不是静态卡片；也说明它把"订票/预算"这类行动收进了同一页面。

**其他**
- 左栏"动态"= **Feed**（实测页面标题"动态"，内容为卡片流 + 顶部推荐卡，当时 skeleton 加载中）。这补上了 Help Center 目录没列的 Feed：**它在网页版确实存在**。
- 设置里的"钱包 / 安全存储 / 消息渠道 / 设备"在网页版可见，分别对应支付、凭证、WhatsApp/IG 等入口、Muse Charm/眼镜等设备（本环境未连接，均为空/加载态）。

---

## 3. 我们 vs Muse 对比矩阵

> 我们的能力依据：`README.md`、`AGENT-FLOW.md`、`V35-CONTRACT.md`、`mirror-gateway/server.js`、`web/js/components/`、`mirror-gateway/*/store.js`。
> 状态：✅ 有 / 🟡 部分 / ❌ 无

| # | 能力 | Muse | 我们 | 我们的现状 / 差距 |
|---|---|---|---|---|
| 1 | 每用户独立云端 VM（持久） | ✅ | 🟡 | 我们有每会话独立 Chrome + Xvfb/容器，按需申请、10 分钟空闲保留；**不是持久 VM**，任务结束回收 |
| 2 | 真实浏览器实时画面 | ✅ | ✅ | `browser-viewport.js` + CDP JPEG 推流；`local-chrome`/`docker` |
| 3 | 浏览器人工接管 | ✅ | ✅ | `handleSessionControl`（human/agent）；前端 takeover |
| 4 | 接管时 Agent 暂停 | ✅ | ❌ | 我们只切控制权，Agent 仍可能继续发 CDP 动作 |
| 5 | 停止任务 | ✅ | ✅ | `POST /api/mirror/agent/cancel` + composer 停止按钮 |
| 6 | 审批卡（approve/deny） | ✅ | ✅ | `approval-store.js` + `/api/mirror/approvals/:id` + chat-stream 审批卡 |
| 7 | 审批作用域 once/task | ✅ | ✅ | `server.js:652-660` 仅 `once|task` |
| 8 | 审批作用域 site/always | ✅ | ❌ | 无站点级/连接器级长期授权 |
| 9 | 权限中心（按 connector / 网页 / allowed sites） | ✅ | ❌ | 无统一权限设置页；只有单次审批 |
| 10 | 读/写动作分权 | ✅ | ❌ | 连接器只有 URL/认证，无动作分类 |
| 11 | 活动日志 / 审计 | ✅ | 🟡 | `activity-page.js` 有任务/权限/身份三段；无完整审计导出、无 Upcoming、无"已批准权限"列表 |
| 12 | 渐进式透明（头像下短句、点开看细节） | ✅ | 🟡 | 顶部状态 pill 有；缺"正在做什么"短句；chat-stream 已有可折叠 run-group（思考/工具） |
| 13 | 思考链展示 | 不展示 | ✅ | 我们的差异：DeepSeek 真实 thinking + tool_call；保持默认折叠 |
| 14 | Goals（长期目标/计划/进度/check-in） | ✅ | ❌ | 只有定时任务，无目标概念 |
| 15 | Ideas（动态建议） | ✅ | ❌ | 旧 ideas 占位已删；只有静态案例 chip |
| 16 | Feed（个性化信息流） | ✅ | ❌ | 无 |
| 17 | Spaces（持久交互页面） | ✅ | ❌ | 无 |
| 18 | Artifacts（交互式产出物） | ✅ | 🟡 | 有 Markdown 回复、Library 文档、分享页；无 HTML/交互/版本 |
| 19 | Library | ✅ | ✅ | `library/store.js` + `library-page.js` |
| 20 | 记忆 | ✅ | 🟡 | 有开关/自定义指令/条目，按 tenant+user 注入 prompt；**不是可编辑文件**，agent 不能自主读写 |
| 21 | Identity/Soul 自定义 | ✅ | 🟡 | 可重命名 MioAgent（activity-page）；头像固定；无 tagline/人格文件/声音 |
| 22 | forget 技能 | ✅ | ❌ | 无 |
| 23 | 记忆导入/导出 | ✅ | ❌ | 无 |
| 24 | 数据导出/重置 | ✅ | 🟡 | 可删除账号/清工作区；无整体导出、无 Reset |
| 25 | 技能（用户自定义） | ✅（内置自动选择） | ✅ | `skills/store.js` 注入 prompt；**无内置技能目录/自动选择/使用记录** |
| 26 | 子 Agent | ✅（swarms） | 🟡 | prompt 提示 + DSH subagent 工具；无并行可视化/调度 |
| 27 | 定时任务/提醒 | ✅ | ✅ | `scheduler/store.js` once/daily/weekly + 30s 轮询；真实到点触发**待验证**；无位置/自定义间隔/提醒送达 |
| 28 | 主动消息/心跳 | ✅ | ❌ | 调度只起任务，无主动通知/判断是否值得打扰 |
| 29 | 连接器 | ✅ | ✅ | HTTPS MCP + bearer/oauth/custom headers，最多 12，按用户 patch |
| 30 | 连接器主动推送/事件 | ✅ | ❌ | 无 |
| 31 | 对话式连接 / 自定义连接器 | ✅ | ❌ | 只能手动加 URL；无 OAuth 引导卡；无 agent 生成连接器 |
| 32 | 分享 | ✅ | ✅ | `/api/mirror/share` + `/share/:id` 公开只读页 |
| 33 | 语音输入 | ✅ | ✅ | `webkitSpeechRecognition`（zh-CN） |
| 34 | 实时语音/可打断/表情 Avatar | ✅ | ❌ | 无 |
| 35 | 非轮流式并行任务 | ✅ | 🟡 | 有"插话/排队"和 cancel；同一会话仍单任务（`activeTaskId`） |
| 36 | 旁聊共享感知 | ✅ | 🟡 | 有主/子会话；子会话 DSH 上下文独立；显式记忆按用户共享，但无自动跨会话召回 |
| 37 | 用量/额度/订阅 | ✅ | ❌ | 无 token 计量/配额 UI；`event-stream.js` 已透传 `usage` 可复用 |
| 38 | 多平台客户端 | ✅ | ❌ | Web only |
| 39 | @agent 邮箱 | ✅ | ❌ | 无 |
| 40 | 电话 | ✅ | ❌ | 无 |
| 41 | 支付/一次性卡 | ✅ | ❌ | 无（我们明确不做真实支付） |
| 42 | 训练开关 | ✅ | — | 我们不训练，不应假装有 |
| 43 | 沙盒外审批/凭证隔离 | ✅ | 🟡 | Sentinel 审批在 gateway/bridge；但 agent 工具仍可接触浏览器输入；无凭证保险库 |
| 44 | 本地 Computer Use | ✅ | ❌ | 无 |
| 45 | Chrome 扩展用用户本机 Chrome | ✅ | ❌ | 无（DSH 自带 browser 工具，但产品未接） |

---

## 4. 值得抄的 Top 10

> 排序依据：**对"个人 Agent 可信度 + 产品完整度"的提升 / 实现成本 / 与我们现有架构的契合度**。
> 每条都给出：Muse 怎么做 → 我们现在有什么 → 我们怎么落地（具体文件/接口）→ 工作量（S/M/L）→ 优先级（P0 最高）。

### Top 1. 审批作用域 + 权限中心（once / task / site / always）

- **Muse 怎么做**：审批卡给 5 个选择（Allow once / Allow for this task / Allow for this site / Always allow / Deny），可点 "See task details"；Settings → Permissions 里按 Connector 选 "Ask for some actions / Always ask"、Web access 默认值、Allowed websites 可撤销。审批是"严格能力"，绑定 connector/目的地/用途，不是对话建议。`[帮助]` <https://www.meta.com/help/1385290430137537/>；`[官方]` 安全博客
- **我们现在有什么**：`mirror-gateway/approval-store.js` 有 `scope` 字段；`server.js:652-660` 的 `handleApproval` 只允许 `once|task`；`server.js:2205-2212` 的 `handleSandboxDecide` 同样；`dsh-standalone/bridge/sentinel-hook.js` 有 `taskScopeGrant`；前端审批卡在 `web/js/components/chat-stream.js`，沙盒审批卡在 `app.js`/`chat-stream.js`。已有 "本任务自动批准"。
- **怎么落地**：
  1. **扩 scope**：`server.js` 两处校验改为 `once|task|site|always`；`site` 需要 `approval.url` 的 origin，`always` 需要 `connectorId`/`action`；L2 永远不能给 site/always。把 scope 传给 `bridge.decideApproval`。
  2. **新 store**：`mirror-gateway/permissions/store.js`，按 `${tenant}\0${user}` 存：
     ```js
     {
       connectors: { [id]: { mode: 'some'|'always', read: true, write: false } },
       web: { default: 'some'|'always' },
       allowedSites: [{ origin, actionClass, createdAt }],
       scheduled: { [taskId]: 'auto'|'ask' }
     }
     ```
     原子写（tmp+rename），参考 `memory/store.js`。
  3. **桥接/策略**：`dsh-standalone/bridge/sentinel-hook.js` 的 `evaluate()` 读取 grants：connector+actionClass 或 origin+actionClass 命中则自动放行；写动作/支付/凭证永远不走自动放行。`scope=site|always` 批准时调用 gateway 内部接口 `POST /api/mirror/permissions/grant` 持久化。
  4. **API**：`GET/PUT /api/mirror/permissions`、`GET /api/mirror/permissions/grants`、`DELETE /api/mirror/permissions/grants/:id`（加到 `server.js handleApi`）。
  5. **前端**：`chat-stream.js` 审批卡加四个 scope 按钮 + "查看任务详情"（展示 risk/action/url/summary）；新增 `web/js/components/permissions-page.js`（或放 `drawer.js` 设置里）：按 connector 的 Ask/Always、Web 默认、Allowed websites 列表与撤销；`app.js` 注册页面。
  6. **验收**：同一动作第二次仍问（once）→ 批准 site 后同源自动放行、换源仍问 → deny 不产生 grant → L2 不受影响。
- **工作量**：M
- **优先级**：**P0**（这是 Muse 信任模型的骨架，也最能体现"Sentinel 审批"叙事）

### Top 2. Goals：长期目标 + 计划 + 进度 + 定期 check-in

- **Muse 怎么做**：Goals 标签页集中展示所有长期目标与计划；可在 Goals 里直接操作，也可在聊天里谈；Muse 定期 check-in；Upcoming 里能看到相关提醒。`[官方]` 设计博客；`[帮助]` <https://www.meta.com/help/2225571704857152/>
- **实机补充**（见 2.12）：目标行 = 勾选框 + 标题 + **带日期/价格/阻塞原因的状态摘要** + `…` 菜单；下方"创建目标"按 健康/人际关系/金融/职业/兴趣/效率提升/其他 分类。→ 我们的 goals 字段要支持 `lastNote` 这类"当前进展/卡在哪"的摘要，而不只是 0-100 进度。
- **我们现在有什么**：`mirror-gateway/scheduler/store.js` 只有 once/daily/weekly 的 prompt 任务；`scheduled-page.js` 是任务列表；没有目标、计划、进度、check-in 通知。`buildPromptPrefix` 只有记忆/指令/技能/附件/提示五段。
- **怎么落地**：
  1. 新 `mirror-gateway/goals/store.js`：
     ```js
     { id, title, why, plan:[{step,done}], status:'active'|'paused'|'done',
       progress:0-100, checkIn:{type:'daily'|'weekly'|'once', time, weekday?, date?},
       nextCheckAt, lastCheckAt, lastNote, conversationId, createdAt, updatedAt }
     ```
     按 tenant+user，原子写 `.data/goals.json`。
  2. **路由**：`GET/POST /api/mirror/goals`、`PATCH/DELETE /api/mirror/goals/:id`、`POST /api/mirror/goals/:id/checkin`（立即跑一次）。
  3. **调度**：在 `server.js` 现有 30s 间隔里加 `goals.due()`；到期用现有 `startAgentTask(ctx,{prompt:'[目標檢查] ...', goalId})` 走同一管线；完成后写 `lastCheckAt/nextCheckAt/lastNote`，并把 finalText 摘要推给控制 WS（`chat.message`/`activity.log`），未读计数 +1。
  4. **Prompt 注入**：`buildPromptPrefix` 增加 `[目標]` 段（标题/计划/进度），仍受 6000 字总上限约束。
  5. **让 Agent 能改目标**：在 `dsh-standalone/mcp-browser/server.js` 增加 `goal_update` 工具（或新建 `mcp-goals`），调用 gateway 内部 `/api/mirror/goals/:id`；第一阶段可只做"手动创建 + 调度 check-in"，第二阶段再接工具。
  6. **前端**：新 `web/js/components/goals-page.js`（**勾选框 + 标题 + 状态摘要 + `…` 菜单**；"创建目标"按类别；进度/下次 check-in/暂停/立即检查/删除），侧栏入口，`app.js` 注册 `pages.goals`，样式进 `web/css/v35.css`。
- **工作量**：M（手动目标 + 调度 + 通知）/ L（Agent 自主读写目标）
- **优先级**：**P0**（Muse 最核心的"长期代理"概念，我们现在完全空白）

### Top 3. Identity / Soul / Memory 文件化 + forget + 记忆导入

- **Muse 怎么做**：Identity.md（name/creature/vibe/tagline）、Soul.md（core truths/boundaries/personality）、Memory.md 可直接读改；"forget" 技能可让 Muse 忘记某话题；可从其他助手导出的 `.zip` 导入记忆；可下载全部数据。`[帮助]` <https://www.meta.com/help/2225571704857152/>、<https://www.meta.com/help/995796179982326/>
- **我们现在有什么**：`memory/store.js` 存 `{enabled,customInstructions,memories[]}`，按 tenant+user，注入 prompt；`activity-page.js` 可重命名 MioAgent；头像固定 `./assets/mio-avatar.svg`；无 soul/identity 文件、无 forget、无导入。
- **怎么落地**：
  1. **扩 store**：`memory/store.js` 记录增加 `identity:{name,avatarId,tagline,creature,vibe}`、`soulMd`、`memoryMd`；旧数据自动补默认值，保持 `memories[]` 兼容。
  2. **API**：`GET/PUT /api/mirror/identity`、`GET/PUT /api/mirror/memory/file`、`GET/PUT /api/mirror/soul`（或一个 `/api/mirror/profile` 聚合）。
  3. **Prompt 顺序**：`[身份]` → `[SOUL]` → `[MEMORY.md]` → 现有 `[使用者記憶]`/`[自訂指令]` → `[技能]` → `[附件]` → `[提示]`；总长仍 ≤6000。
  4. **forget**：`POST /api/mirror/memory/forget {query}`，对 `memories[]` 与 `memoryMd` 做大小写不敏感子串匹配并删除，返回 `{removed:[...]}`；同时在 `mcp-browser` 加 `memory_forget` 工具让 Agent 可调用。不要用 LLM 自由发挥删除，保持确定性。
  5. **导入**：`POST /api/mirror/memory/import` 接收 `{text}`（复用 `/api/mirror/uploads` 读 `.txt/.md/.json`），按行拆成记忆条目（去重、≤50 条、≤2000 字/条）；`.zip` 解压后续再做（零依赖限制）。
  6. **前端**：`drawer.js` 设置里加 Identity（名字/头像选择/tagline）、Soul 与 Memory 文本域、"忘记…"搜索、导入按钮；`muse-header.js`/`activity-page.js` 读取 identity.name/avatarId。
- **工作量**：M
- **优先级**：**P1**（人格化是 Muse 的强卖点，成本低、感知强）

### Top 4. 渐进式透明：状态短句 + Activity / Upcoming / 权限下钻

- **Muse 怎么做**：头像下显示 "Is working / Making something / Is updating memory"；点开头像看完整 Activity log、已批准权限、Upcoming；再点任务看步骤/命令/输出；默认不铺思维链。`[帮助]` 审批页；`[第三方]` 优设访谈
- **实机补充**（见 2.12）：网页版右侧面板确实是 **动态 / 批准 / 身份** 三个 tab；头像下状态为"空闲中"；设置里"数据控制"有 导入记忆 / 导出你的信息 / 重置 Muse。→ 我们的 activity-page 三段可以对齐成"动态 / 批准 / 身份"，并把"数据控制"放进设置。
- **我们现在有什么**：`muse-header.js` 有状态 pill（准备浏览器/正在回复/等待确认/接管中/已连接）；`activity-page.js` 有 tasks/permissions/identity 三段；`chat-stream.js` 有可折叠 run-group（思考/工具，默认收起）；无 Upcoming、无已批准权限列表、无"当前正在做什么"短句。
- **怎么落地**：
  1. `muse-header.js` 增加 `statusDetail`（桌面 pill 与移动头像下都显示）：从 `state.tasks` 最新 active step 取 `task.step.title`，用 `chat-stream.js` 现有工具名映射抽成共享 `web/js/utils/tool-labels.js`（browser_search→"正在搜索网页"，browser_navigate→"正在打开网页"，browser_extract_page→"正在读取页面"，否则按 `agent.phase` 显示"正在思考/正在整理结果"）。
  2. `activity-page.js` 新增 `upcoming` 段：读取 `GET /api/mirror/scheduled` + `GET /api/mirror/goals` 的 nextRun/nextCheckAt；新增"已批准权限"列表（来自 Top 1 的 `/api/mirror/permissions/grants`）。
  3. `app.js` 在打开活动页时拉取上述数据；`chat-stream.js` 的任务卡保留现有"输入参数/结果"展开。
  4. 保持 thinking 默认折叠——这是我们的差异化，不要学 Muse 完全藏掉。
- **工作量**：S
- **优先级**：**P1**（小改动、大观感；直接改善"它在干嘛"的焦虑）

### Top 5. Ideas + 空状态引导：解决"不知道能让它做什么"

- **Muse 怎么做**：Ideas 页根据近期对话与兴趣动态生成**具体**建议（标题+可执行 prompt），不是固定功能说明；首发有 onboarding tips；Feed 是更重的内容流。`[第三方]` 设计总监访谈、知乎体验文
- **实机补充**（见 2.12）：Ideas 按主题分组（健康与健身/购物/财务管理…），每条 = emoji + 标题 + 2 行描述 + `…`；写法是"**动作 + 可交付结果**"（如"拍下你的餐食，我会帮你记录每一卡路里"）。聊天里的"小贴士 7"卡片带可点击的建议按钮。→ 我们的 Ideas 文案和 welcome 建议要照这个格式写。
- **我们现在有什么**：`welcome-view.js` 只有一句问候 + 3 个案例 chip；旧 ideas/feed/goals 占位页已删；`skills-page.js` 是用户自定义技能。
- **怎么落地**：
  1. 新 `mirror-gateway/ideas/store.js`：按 tenant+user 缓存 `{items:[{id,title,why,prompt}],generatedAt}`，TTL 24h。
  2. `POST /api/mirror/ideas/refresh`：用现有 DSH headless 跑一个短 prompt，输入 = 该用户最近 20 条任务的 prompt/finalText 摘要 + 可用工具/连接器清单，要求输出 JSON 数组；无历史时回退到静态能力目录（浏览器查价/比价、资料整理、行程、表格、图片理解、文件问答等）。`GET /api/mirror/ideas` 返回缓存。
  3. 新 `web/js/components/ideas-page.js`：卡片标题 + why + "让 Mio 试试" 按钮（直接 `sendPrompt` 或填入 composer）；侧栏入口"想法"；`welcome-view.js` 增加 3 条 onboarding tips 和 "看看 Ideas" 链接。
  4. 隐私：只用本用户自己的任务记录；生成结果只存 gateway。
- **工作量**：S/M（静态目录先上 S，模型生成 M）
- **优先级**：**P1**（成本低、直接提升可发现性；也是 Muse 设计总监强调的核心）

### Top 6. Artifacts（先卡片后交互）+ Spaces（持久界面）

- **Muse 怎么做**：Artifacts 是文档/PDF/网页/表格/图片/代码/播客/交互式单页/dashboard/tracker；在聊天里发、也可独立存在；存 Library；可编辑、可引用、分享需审批。Spaces 则是"用自然语言生成可持久、可编辑、可交互、后台自动更新"的页面，可放侧栏/主标签/隐藏/按日程出现。`[官方]` 设计博客、Spaces 发布稿；`[帮助]` <https://www.meta.com/help/2074655449783957/>
- **实机补充**（见 2.12）：Library 左侧分类是 **空间 / 文档 / 图片 / 视频 / 播客 / 系统文件**；Space 卡片带缩略图，打开后是**带状态的真实网页**（如"距出发还有 28 天""机票待订 · 报价 ¥8,943"、行程/灵感/预算/清单 tab、"+ 记一笔"），并可**钉在左侧栏**。→ 我们的 Spaces 一期至少要做到"可钉侧栏 + 有状态数据"，否则只是静态 HTML 预览。
- **我们现在有什么**：`renderMarkdown` + `library/store.js`（document/file/capture/style）+ `share/store.js` 只读页；无 HTML artifact、无交互、无版本、无侧栏固定。
- **怎么落地（分两期，避免一步做大）**：
  - **一期（Artifact 卡片）**：
    1. 新 `mirror-gateway/artifacts/store.js`：`{id,title,kind:'html'|'markdown'|'file',html?,text?,version,conversationId,createdAt}`，≤200KB；原子写。
    2. 路由：`POST /api/mirror/artifacts`、`GET /api/mirror/artifacts/:id`、`GET /api/mirror/artifacts/:id/raw`（`text/html`，CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; sandbox`）、`DELETE`；`GET /api/mirror/library` 增加 artifact kind。
    3. 产出方式：在 `dsh-standalone/mcp-browser/server.js` 加 `artifact_create {title, html}`；同时 `runTaskInBackground` 可检测最终文本里的 ```html artifact 围栏作为兜底。
    4. 前端：新 `web/js/components/artifact-card.js`，在 `chat-stream.js` 渲染；**用 iframe 的 `src` 指向 `/api/mirror/artifacts/:id/raw`，`sandbox="allow-scripts"`（不加 allow-same-origin）**，不用 `srcdoc`/`innerHTML`，不违反我们"禁 innerHTML"约束；按钮：打开/下载/复制/在 Library 查看。
  - **二期（Spaces）**：
    5. 新 `mirror-gateway/spaces/store.js`：`{id,title,artifactId,pinned:'sidebar'|'tab'|'hidden',schedule?,refreshTaskId}`；侧栏/主标签位置存前端 `state`。
    6. 后台更新：把 Space 刷新做成 scheduler 任务（prompt "更新 Space <id>"），Agent 调 `artifact_update`；`app.js` 渲染侧栏 Space 入口。
    7. 分享：复用 `/share/:id` 的只读逻辑，加 artifact 展示；分享前审批。
  - **安全**：iframe 无 `allow-same-origin`、CSP 禁外部脚本/网络；大小上限；不在宿主页面 eval。
- **工作量**：L（一期 M、二期 L）
- **优先级**：**P1**（一期）/ **P2**（二期）

### Top 7. 旁聊 / 跨会话共享感知

- **Muse 怎么做**：一个长期主对话 + 可删除的旁聊；主对话与旁聊"保持感知"（同一个 Muse）；记忆跨对话持久。`[官方]` 设计博客；`[帮助]` 入门页
- **我们现在有什么**：`web/js/state/conversations.js` 有 `kind:'main'|'sub'` 的主/子会话，子会话有独立 DSH 会话与状态（切换时重置）；`memory/store.js` 按 tenant+user，所以显式记忆/技能/连接器跨会话共享；但**没有自动跨会话内容召回**，也没有主/子从属关系。README/UI 文案写"記憶互不繼承"（指对话内容）。
- **怎么落地**：
  1. `conversations.js` 给子会话加 `parentId`（指向 main），保留 `kind:'sub'`；侧栏在 `app.js` 里把子会话嵌套显示在主会话下，标注"旁聊"。
  2. 后端 ctx 增加可选 `rootConversationId`；`stableWorkspace(userId, rootConversationId)` 让旁聊共用主会话的 `uploads/` 与文件工作区（`agent-core/agent-runner.js:140` 已有 `stableWorkspace`）。
  3. 跨会话召回：gateway 新 `.data/digests.json`，每个会话存最近 20 条消息的 ≤500 字摘要；`buildPromptPrefix` 增加 `[近期對話摘要]`（主会话 + 最近旁聊，≤1500 字，受总 6000 限制）；每次任务结束后在 `runTaskInBackground` 更新。
  4. UI 删除旁聊（已有子会话删除）保持；切换会话仍不杀任务（v3.4 已做）。
- **工作量**：M
- **优先级**：**P2**

### Top 8. 非轮流式：同会话多任务并行 / 可打断

- **Muse 怎么做**：不是 turn-by-turn；用户可打断，也可一次发多个任务不用等；气泡标记思路边界；后台继续。`[官方]` 设计博客；`[帮助]` 入门页
- **我们现在有什么**：`composer.js` 有"插话/排队"模式、停止按钮；`POST /api/mirror/agent/cancel`；但同一会话是单 active task（`state.activeTaskId`），`handleTaskCreate` 会按单任务处理。
- **怎么落地**：
  1. 后端：`server.js` 的 `handleTaskCreate` 允许同会话多活跃任务（`taskRoutes`/任务表按 `taskId` 存）；每个任务独立事件流；新增 per-session 操作队列（`mirror-gateway/sandbox/op-queue.js`），浏览器动作串行、非浏览器任务并行，避免 CDP 竞争；上限 3 个。
  2. 事件：`task.step`/`agent.phase`/`chat.message` 已带 `taskId` 的话直接复用；若缺则补 `taskId`（`event-stream.js`）。
  3. 前端：`state.activeTaskId` → `activeTaskIds[]`；`chat-stream.js` 按 taskId 分组渲染多个 run-group；composer 停止按钮取消"最新/选中"任务；"排队"仍串行，"插话"取消当前再发。
  4. 验收：同会话连发两个任务，两个进度组同时存在；浏览器任务不会互相点错页面。
- **工作量**：M
- **优先级**：**P2**（体验差异，但并发风险需要队列兜底）

### Top 9. 接管即暂停 + 凭证隔离（不把密码交给模型）

- **Muse 怎么做**：Take control 时 Agent 暂停；安全凭证填充期间 Agent 完全暂停；浏览器子 Agent 看 accessibility tree 而非原始 DOM，不能执行页面 JS；CDP 在运行容器外的 broker；用户输入密码直达 authd，模型看不到。`[官方]` 安全博客；`[帮助]` 浏览器页
- **我们现在有什么**：`handleSessionControl` 切 human/agent；`browser-viewport.js`/`input-bridge.js` 支持用户操作；但**接管后 Agent 仍可能继续调 CDP 工具**；密码会经 input-bridge/agent 工具走；没有凭证保险库。
- **怎么落地**：
  1. 接管暂停：`handleSessionControl` 在 owner='human' 时给 session 设 `agentPaused=true`（并发 `control.changed`）；`dsh-standalone/mcp-browser/server.js` 每个 browser_* 工具执行前查 gateway 内部状态（复用现有 internal API），暂停时返回 `{ok:false,error:'AGENT_PAUSED',message:'用户正在接管浏览器，请等待用户交回'}`；交回后清除。
  2. 安全填写：新 `POST /api/mirror/sessions/:id/secure-fill {selector|coords,value}`，由 gateway 直接走 CDP，`value` 不写日志、不进 prompt、不回传模型；`browser-viewport.js` 在需要登录时弹本地对话框（用户输入 → 直接提交），模型只收到 `{filled:true}`。
  3. 登录请求工具：`mcp-browser` 加 `browser_request_login {url, usernameSelector?, passwordSelector?}`，只发事件给 UI，不在工具结果里向模型要密码；system prompt 明确"不要在聊天里索要密码"。
  4. 审批期间同理：已有审批等待即可；补"等待用户接管"状态展示（`muse-header.js` 已有"你正在接管"）。
- **工作量**：M
- **优先级**：**P1**（我们已有接管/审批骨架，补暂停与凭证隔离即可显著提升安全叙事）

### Top 10. 连接器治理：读/写分权 + 对话式连接 + 事件触发

- **Muse 怎么做**：按 connector 设 Ask for some / Always ask；读/写分离；可对话 "Connect my Gmail"；可让 Muse 创建自定义连接器；断开随时；连接器可主动推送（日历变化、新邮件）；凭证在 VM 的 Secure Credential Store。`[帮助]` <https://www.meta.com/help/1687253048996149/>；`[官方]` 安全博客
- **我们现在有什么**：`connectors/store.js` 存 HTTPS MCP URL + bearer/oauth/custom headers（最多 12、脱敏 list）；`buildPatchFor(ctx)` 生成 per-user patch 给 DSH 直连；无读/写权限、无 ask 模式、无事件、无对话式连接、无自定义连接器生成。
- **怎么落地**：
  1. **策略 + UI（M）**：`connectors/store.js` 每项加 `permissions:{mode:'some'|'always', read:true, write:false}`；`list()` 返回；`PUT /api/mirror/connectors/:id` 更新；`drawer.js` 连接器面板加开关（读/写、每次问/仅写问）。
  2. **强制（L，正确做法）**：新建 `mirror-gateway/connectors/proxy.js` 作为本地 streamable-http MCP 代理：`buildPatchFor` 指向代理而不是第三方；代理持有真实认证头（模型不见），按 `permissions` 判断工具是 read 还是 write，写动作发审批事件；这同时实现 Muse 的"凭证在 runtime cell 外"思想。可先做 UI+提示，后做代理强制。
  3. **对话式连接（S/M）**：`mcp-browser` 加 `connector_request {name,url}` 工具 → gateway 内部 `/api/mirror/connectors/request` → 推 WS 事件 → 前端打开连接器表单/OAuth 卡。
  4. **事件（P3）**：给连接器加 `POST /api/mirror/connectors/:id/events` webhook（或定时 poll MCP resources），命中规则时 `startAgentTask`；对应 Muse 的"日历变化主动更新"。
- **工作量**：M（策略/UI）/ L（代理强制/事件）
- **优先级**：**P2**

---

## 5. 其他值得抄（11–16，简版）

11. **用量/额度中心**（Muse：免费周额度、Power $20=500M/周、Max $100=3B/周、额外 token 包）。我们：`event-stream.js:178` 已透传 `usage`，但没计量。落地：新 `mirror-gateway/usage/store.js` 按 tenant+user 累计 input/output tokens，`GET /api/mirror/usage`，header/settings 显示本周进度条与上限；订阅/付费不做，只做"用量可见"。**S/M，P2**。
12. **数据导出 / Reset**（Muse：Download your Muse data；Reset Muse 永久删除）。我们：可删账号，无导出/Reset。落地：`GET /api/mirror/export` 汇总 memory/skills/library/scheduled/goals/connectors（脱敏，不含密钥）；`POST /api/mirror/reset` 清空该用户所有 store（保留账号）；设置页按钮。**S，P2**。
13. **Onboarding 引导**（Muse：前几天的 tips、guided tour）。我们：`welcome-view.js` 静态问候。落地：3 步引导卡（"让我查网页 / 让我做个表 / 让我定时提醒"）+ "什么是沙盒/审批"解释。**S，P2**。
14. **语音输出 / 语音模式**（Muse：实时语音可打断 + 表情 Avatar）。我们：已有语音输入。落地：浏览器 `speechSynthesis` 朗读回复 + 长按说话连续对话；实时 Avatar 不做。**S/M，P3**。
15. **Chrome 扩展 / 用用户自己的浏览器**（Muse：侧边栏、独立标签组、Esc 接管、看不到保存密码）。我们有 DSH 浏览器工具与 MCP，但产品未接。落地：做 Chrome MV3 侧边栏 + native messaging/本地 gateway 的 CDP 连接；**L，P3**（demo 价值高但工程大）。
16. **@agent 邮箱 / 电话**：Muse 给 Agent 独立邮箱和电话能力。落地：需要邮件/号码基础设施与合规；可先用"连接器 + 审批"替代，暂不做。**L，P3**。

---

## 6. 明确不值得抄（对我们当前阶段）

1. **Muse Charm / AI 眼镜 / Home Link / Muse Gadgets 硬件**：需要硬件供应链与量产，和"浏览器沙盒个人 Agent"主线无关；我们最多做 Web/移动端。
2. **WhatsApp / Instagram DM / Messenger 入口**：Meta 的分发优势，不是产品能力；我们没有社交图谱。
3. **Muse Realtime Avatar 实时视频/语音**：成本、延迟、算力极高；而且我们真正的差异是 **DeepSeek 真实 thinking + tool_call 链**，不需要拟人视频。
4. **@muse.ai 邮箱地址**：要自建邮件收发、反垃圾、合规、身份验证；demo 阶段不做。
5. **代打电话**：需要 VoIP/号码/录音合规；不做。
6. **Stripe Link 一次性虚拟卡 / 交易抽成 / Poppy 标准**：我们没有商家网络和支付牌照；Poppy 可关注（MCP/`poppy.json` 思路与我们的连接器模型相通），但不自己造标准。
7. **完整 VM 隔离技术**（systemd-nspawn、eBPF taint、privsep、authd、postgres）：架构思想值得学（"审批在沙盒外、凭证模型不可见、每连接器最小权限"），但**不要照搬实现**——我们已有 Docker/local-chrome 隔离 + gateway/bridge 审批；照搬会拖垮进度。
8. **Feed 个性化信息流**：需要长期兴趣画像 + 每日生成成本 + 内容源；demo 阶段价值低于 Ideas。用 Ideas 替代。
9. **训练开关**：我们不训练模型，做"关闭训练"是假功能，违反诚实原则；不要为了像 Muse 而加。
10. **Meta 账号 / Facebook-Instagram 自动连接**：我们没有 Meta 生态；连接器手动配置即可。
11. **Muse Image 2 / Muse Video 2 / 播客生成**：模型能力，不是 Agent 交互；我们接的是 DeepSeek，不做媒体生成。
12. **小企业 15+ 连接器清单**：我们是通用 MCP 连接器模型，按需连接，不需要预置一大堆 SaaS。
13. **订阅付费/自动续费/应用商店内购**：demo 不做；只做用量可见（第 5 节 #11）。
14. **多平台原生客户端（Mac/Windows/Android/iOS）**：Web 优先；响应式已有，暂不做原生。
15. **"一个长期 bot 团队"（Grok Bot 路线）**：Muse 是"一个主 Agent + 临时子 Agent"；我们已经有 DSH subagent 提示，保持即可，不要改成多角色 bot 团队。
16. **Location-based reminders**（"下次到超市提醒我买鸡蛋"）：需要定位与移动端后台；Web demo 不做。

---

## 7. 不确定性 / 信息缺口（诚实说明）

1. **已实机登录网页版，但只做了只读观察**：2026-12-18 在 Chrome 中登录 `muse.ai`，实际点击了聊天/点子/目标/资源库/Space/设置等页面（见 2.12）；**未发送消息、未连接连接器、未查看移动端/桌面端**。因此：网页版布局为一手证据；移动端/客户端、真实审批弹窗、权限授权后的页面、Voice、Charm 等仍以官方文章与第三方描述为准。观察时"动态/身份/批准"面板与 Feed 处于 skeleton 加载态，未看到完整内容。
2. **官方 Help Center 未单列 "Feed"**：Help Center 目录只列 Chat / Goals / Library / Ideas 等；但 2026-12-18 实机在网页版左栏看到"动态"页（标题"动态"，卡片流），且设计总监访谈与知乎体验文均称之为 Feed。**Feed 在网页版存在已确认；它是否在所有平台/所有账号可用、是否会改版，仍不确定**（本环境 Feed 内容未加载出来）。
3. **"Muse for Small Business"** 的官方发布稿 URL 未直接抓取，连接器清单来自新闻与 Poppy 博客；具体名单/权限以官方为准。
4. **定价**：官方 Help Center 明确 Power $20/月（500M/周）、Max $100/月（3B/周）；免费档具体 token 数只找到首发时 Zuckerberg 口径（约 1 亿/周），现行帮助页未写死。印度本地档位（约 ₹1,799/月）来自第三方，未核实。
5. **Muse Wonder 需订阅**：来自 CNBC 转述，官方帮助页未逐条说明模型档位差异。
6. **Muse Spark / Muse Wonder / Muse Glimmer / Muse Code** 是模型/编码产品线，与"个人 Agent Muse"同名但不同层；本文只在与 Agent 相关处提及。
7. **域名历史**：`muse.ai` 在 2025 年 G2 记录中是视频平台；2026 年已是 Meta Muse 官网。是否为同一主体收购/复用域名，未进一步核实；**不要把 G2 的 $5/月视频定价当成 Meta Muse 定价**。
8. **"Muse" 名称冲突**：`museai.cc`（AI 绘画）、App Store "Muse — canvas for ideas"、乐队 Muse 都与 Meta Muse 无关。
9. **Muse 的"2025 年功能"**：Meta Muse 产品本身 2026-09-08 才发布；2025 年主要是 MSL 成立与团队组建。若用户问"2025–2026 最新功能"，2025 年可写的只有模型/组织铺垫（Muse Glimmer 等为 2026 年）。
10. **安全/隐私争议**：2026-11 起美国多州对 Muse 涉嫌违规收集用户数据调查、亚马逊封禁、macOS 零日漏洞等第三方报道；与"抄什么"无直接关系，但提醒我们：**能力越强权限越多，审批与凭证隔离必须做在前面**。相关报道见 <https://baike.baidu.com/item/2026年美国多州Meta智能体Muse违规收集用户数据调查事件/70113465>。

---

## 8. 参考 URL

### 官方
- Muse 官网：<https://muse.ai/>
- 安全与隐私：<https://muse.ai/security-and-privacy>
- 官方博客：<https://muse.ai/blog>
- How We Designed Muse：<https://muse.ai/blog/how-we-designed-muse>
- How We Built Safety Into Muse：<https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse>
- Poppy：<https://muse.ai/blog/poppy-personal-agent-protocol>
- 发布稿：<https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/>
- Muse Wonder：<https://about.fb.com/news/2026/10/introducing-muse-wonder-models/>
- Muse Voice：<https://about.fb.com/news/2026/11/introducing-muse-ai-voice-expressive-avatars/>
- Spaces：<https://about.fb.com/news/2026/11/introducing-spaces-customize-muse-app/>
- Muse Charm：<https://about.fb.com/news/2026/12/meet-muse-charm-the-on-the-go-device-made-just-for-your-muse/>
- Muse Image 2 / Video 2：<https://about.fb.com/news/2026/12/introducing-muse-image-2-muse-video-2-new-ai-features/>
- 开发者平台：<https://platform.muse.ai/>
- Poppy 站点：<https://personalagentprotocol.org/>

### Help Center（Meta）
- 首页：<https://www.meta.com/help/superintelligence/2188553592054114/>
- 入门：<https://www.meta.com/help/1331373868832401/>
- 引导与审批：<https://www.meta.com/help/1385290430137537/>
- 浏览器：<https://www.meta.com/help/2124746764949121/>
- 连接器：<https://www.meta.com/help/1687253048996149/>
- 数据管理：<https://www.meta.com/help/2225571704857152/>
- 技能：<https://www.meta.com/help/2797651547267109/>
- 记忆与人格：<https://www.meta.com/help/995796179982326/>
- 定时任务/提醒：<https://www.meta.com/help/1484325780075655/>
- Artifacts：<https://www.meta.com/help/2074655449783957/>
- Mac Computer Use：<https://www.meta.com/help/1126304576638594/>
- 支付：<https://www.meta.com/help/1436362127544482/>
- 邮箱：<https://www.meta.com/help/1149305437517250/>
- 订阅：<https://www.meta.com/help/subscriptions/1625680452306909/>、<https://www.meta.com/help/subscriptions/1021145227643680/>

### 第三方（评测 / 访谈 / 新闻）
- 人人都是产品经理·Muse 深度解析：<https://www.woshipm.com/it/6472859.html>
- 优设·Meta Muse 设计总监专访（渐进式披露 / Ideas / Feed）：<https://www.uisdc.com/ai-as-colleague>
- 知乎·谈谈 Muse 的使用体验（活动日志 / Ideas / Feed / Voice / Spaces）：<https://zhuanlan.zhihu.com/p/2102333329747993510>
- 腾讯云·Meta Muse 是什么：<https://cloud.tencent.com/developer/article/2750139>
- IT之家·Windows 客户端：<https://www.ithome.com/1/042/526.htm>
- 百度百科·Muse（Meta 个人 AI 智能体）：<https://baike.baidu.com/item/Muse/68951307>
- 百度百科·Muse Charm：<https://baike.baidu.com/item/Muse%20Charm/69141355>
- G2·muse.ai 定价（2025，旧视频产品，注意不要混用）：<https://www.g2.com/products/muse-ai/pricing>

---

## 附：给 lead 的落地建议顺序（TL;DR）

1. **先做 Top 1（审批作用域 + 权限中心）**：直接补强我们已有的 Sentinel 审批，改动集中、叙事最强。
2. **再做 Top 2（Goals）与 Top 3（Identity/Soul/Memory）**：Muse 的"长期代理"和"人格化"两块空白，都是 gateway 侧新增 store + 页面，不碰主链路。
3. **Top 4（状态短句 + Upcoming/权限下钻）与 Top 5（Ideas）**：S 级小改动，观感提升明显。
4. **Top 9（接管暂停 + 凭证隔离）**：已有接管/审批骨架，补上"暂停"与"模型不见密码"，性价比高。
5. **Top 6（Artifacts/Spaces）与 Top 10（连接器治理）** 放后面：L 级，需要先设计安全边界（iframe sandbox / MCP 代理）。
6. **不要做**：硬件、WhatsApp/IG 入口、实时 Avatar、@muse.ai 邮箱、代打电话、支付/抽成、完整 VM 隔离照搬、Feed、训练开关、多平台原生客户端。
