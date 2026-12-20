# USERBROWSER-RESEARCH.md

> 原型已归档至 `archive/userbrowser`（v101：浏览器控制侧边栏不做，保留研究价值）。

> **研究日期**：2026-12-20  
> **研究问题**：如何像 Meta Muse 那样做「AI 侧边栏 + 操作用户自己的浏览器」，并作为 **MCP** 接入而不是嵌进内核？手机端（iOS/Android）现实边界在哪里？控制权交接、提示注入、登录态保护、MD/PDF/代码查看器怎么做？  
> **方法**：`web_search` + `web_fetch` 调研官网、官方帮助中心、Chrome/Apple/Android/MCP 官方文档、安全博客、开源项目 README；**未实机安装任何产品做行为验证**（本仓库 [MUSE-RESEARCH.md](MUSE-RESEARCH.md) 已有 2026-12-18 的 Muse 网页版只读观察，可互补）。  
> **证据标注**：`[官方]` 厂商官网/帮助中心/官方博客；`[官方文档]` 平台/标准文档；`[开源]` 项目 README/仓库；`[第三方]` 媒体/评测/研究；`[官方标准]`/`[标准文档]`/`[标准]` MCP 规范与 Web 标准；`[官方/产品]` 产品页面/自有浏览器；`[第三方/研究]` 安全研究；`[推断]` 笔者基于事实的工程判断。部分第三方中文站点存在同质化/AI 生成内容，本文只在有官方或可信第三方交叉印证时使用，并在来源处说明。  
> **范围**：仅调研与给建议，**不修改任何代码**。

---

## 0. 结论先行（TL;DR）

1. **Muse 手机版并不操作「用户手机上的浏览器」**。Meta 官方文档把 Muse 定义为：每位用户一台持久化云端 **Muse Secure VM（Linux + 完整 Chromium 浏览器）**；iOS/Android/Web 客户端只是连接这台 VM 的遥控器，浏览器是「chat 里的浏览器」，用户可远程观看、接管[官方][1][2][9]。唯一「使用用户自己浏览器」的官方路径是 **桌面 Chrome 扩展**（侧边栏；Muse 的标签页自成一组；只能操作组内标签；用用户已登录的网站；看不到已保存密码/历史/Chrome 设置）[官方][2]。**因此“Muse 手机版操作用户自己的手机浏览器”与公开官方资料不符**；Muse 在移动端做的是「云 VM 浏览器 + 远程接管」。
2. **产品界的事实标准是三条路线**：  
   - **云 VM / 自有浏览器**：Muse 默认、ChatGPT agent、Operator、Perplexity Comet、OpenAI Atlas（已下线）、Fellou 等；登录态在云 VM 或自家浏览器里，不是用户当前浏览器；  
   - **用户浏览器扩展（含侧边栏）**：Muse Chrome 扩展、Claude in Chrome、Sider Hand、Firefox/Edge 侧边栏类助手、BrowserMCP / mcp-chrome / Playwright MCP 扩展模式；**这是「用用户登录态、不把凭证收进服务器」唯一可规模化落地的桌面路线**；  
   - **系统级 Computer Use**：Mac/Windows 本地 App 自动化（Muse、Claude Cowork）、Android OEM Computer Control（仅预装助理）；不是通用第三方浏览器方案。
3. **技术形态**：桌面 Chromium（Chrome/Edge）用 **MV3 扩展**做「侧边栏 UI + 标签组 + chrome.debugger（CDP 中继）/ content script + tabs/scripting API」，扩展与本地 daemon / 网关通过 **native messaging 或 127.0.0.1 WebSocket（配对码）** 连接；内核作为 **MCP 客户端**，调用独立的 `browser-user` MCP server（stdio 或 Streamable HTTP / 自定义 UDS 传输），**内核不需要、也不应该内置浏览器控制逻辑**。MCP server 才是「浏览器工具」的实现方，未来换 OS 只换 server/扩展实现，内核工具协议不变。
4. **不要用「直接对用户日常 Chrome 开 --remote-debugging-port」当主方案**：Chrome 136 起默认 data dir 不再允许远程调试（必须显式 `--user-data-dir` 指向非默认目录）[第三方/开源][17]；据 browser-use 文档与第三方教程，新版 Chrome 在 `chrome://inspect/#remote-debugging` 提供「允许远程调试此浏览器实例」的用户开关，但本机调试端口**无鉴权**，共享机器上其他本地用户可 attach 并继承登录态[开源][52]。桌面 Chrome 上「复用登录态」的受控入口是**扩展**（chrome.debugger）或用户明确授权的 inspect 开关；后者只适合作为高级/开发选项。
5. **移动端结论**：第三方 App **无法**在不被系统/政策允许的情况下读 Safari/Chrome 的登录态并操作它们。iOS 上 Safari Web Extension 只能改 Safari 内页面且 API 是子集（无 `sidePanel`/`debugger`，`webRequest` 不支持 iOS 等）[官方文档][26][27]；Android Chrome 不支持扩展，Android 的 Computer Control 目前**只对 OEM 预装 AI 助理开放**（预览，最多 6 个目标 App、单会话）[官方文档][28]；Google Play 在 2026-01-28 起明确禁止用 Accessibility API 让 App「自主发起、规划、执行」操作[第三方解读][30]。**手机端可落地的只有两种诚实形态**：**(a) 我们自己的 App 内 WebView/浏览器（用户在里面登录，登录态存在本地 App 数据存储）**，或 **(b) 云端 VM 浏览器 + 推流/接管（Muse 手机版的做法）**。不能宣称「操作你手机上的现有浏览器」。
6. **控制权**：业界一致采用「**状态机 + 显式接管**」：Muse 点页面/Esc/把标签移出组即暂停 Agent；Claude 有 Manual / Auto / Skip 三档 + 站点级权限 + 大量「禁止动作」；Microsoft Copilot Cowork 用审批卡 + 接管（验证码/密码/MFA/账号设置）；Gemini 用工作日志 + 暂停/接管/停止 + 关键操作确认；Operator 用 Takeover Mode + 确认 + Watch Mode。关键设计：**接管时立刻取消/暂停所有在途动作，Agent 的每个控制工具在执行前都重新检查 owner**；**Agent 不能自己把 owner 设回 agent**；确认 UI 不走对话通道（防页面伪造/防模型自说自话）。
7. **「AI 控制时用户不能干扰」在用户自己的真浏览器里无法物理保证**。扩展无法全局锁住用户的键鼠/浏览器 UI；Chrome debugger 还会显示警告条，用户点 Cancel 即可断开[官方文档][7]。可行的是：接管触发（按钮/Esc/点页面/切标签/移出组/窗口失焦）→ 立即暂停 + 拒绝新动作 + 取消在途动作 + 清晰的状态横幅/遮罩；页面内真实输入与 CDP 注入事件在 DOM 层都可能是 `isTrusted`，需要「动作窗口 + 输入捕获」工程处理并实测误触发率。**真正能完全互斥的是我们自己 VM 里的浏览器**（现仓库的沙盒浏览器正是这种）。
8. **安全**：最大风险是**间接提示注入**（网页/邮件/图片/下载文件里的指令），以及「私有数据 + 不可信内容 + 对外通信」的 lethal trifecta[第三方/研究][34]。业界防线：不可信内容单独标注、**站点级读/写权限**、**Origin Sets（只读源/可写源）**、**动作前的独立 User Alignment Critic**、敏感操作确认、禁止动作（转账/开户/股票交易等）、密码/卡号/OTP 不进入模型、1Password/安全登录表单式「凭证直接填充」、本地审计日志、红队与分类器。我们做用户浏览器时：**页面内容必然要发给模型（否则 AI 读不了），但 Cookie/密码/登录 token 必须留在用户设备；页面内容最小化、脱敏、按站点授权、默认只读、可一键断开**。
9. **文档查看**：MD 用 `markdown-it/marked + DOMPurify`；PDF 用 `pdfjs-dist`（worker 必须打包进扩展、CSP 要允许 `worker-src 'self'`、懒渲染大文件）；代码用 **CodeMirror 6**（官方对 Monaco 的 FAQ 明确「不支持移动端浏览器」[开源][45]）；HTML/富文本产物用 **sandboxed iframe**；**第三方网页不要指望用 iframe 嵌进侧边栏**——`X-Frame-Options`/CSP `frame-ancestors` 会拦截大多数站点[标准文档][55]，要打开成标签页或在用户浏览器会话里操作。
10. **给我们的路线建议（一句话）**：**桌面优先做「Chrome/Edge 扩展 + 独立 browser-user MCP server + 网关状态机」**；现有沙盒浏览器保留为「AI 专属浏览器」，用户浏览器作为第二个 MCP 工具集；手机端先做「自有 AI 浏览器（WebView/云 VM 推流）」，**不要**承诺控制系统浏览器。分阶段 P0/P1/P2 见第 6 节。

---

## 1. 产品做法：各家怎么「让 AI 用浏览器」

### 1.1 Meta Muse（同名产品辨析见本仓库 [MUSE-RESEARCH.md](MUSE-RESEARCH.md)）

**两条浏览器路径要分开看：**

| 路径 | 运行位置 | 是否用用户登录态 | 控制/接管 |
|---|---|---|---|
| **Muse Secure VM 浏览器** | 每用户一台云端持久 Linux VM，内置实时 Chromium；iOS/Android/Web 客户端连接 VM[官方][1][2][9] | VM 里的登录态/凭证库；不是用户本机浏览器 | 聊天里 Open browser 观看；**Take control of the browser 暂停 Muse**；Stop the task 终止；敏感动作先确认；用户接管或安全凭证填充期间 **Agent 完全暂停**[官方][2][9] |
| **Muse Chrome 扩展** | 用户桌面 Chrome 的侧边面板 | **是**：可用任何已登录网站，无需再输账号[官方][2] | Muse 的标签页自成一组，只能操作组内标签；**点击页面 / 按 Esc / 把标签移出 Muse 组**即可暂停或接管；任务完成后把控制权交还[官方][2] |

**VM 浏览器的安全架构（对我们做“自有浏览器”/沙盒非常值得抄）**：

- 浏览器由**运行容器外的 broker 管理 CDP**；浏览器子 Agent 看到的是 **accessibility tree 快照，不是原始 DOM**，不能执行页面 JS，没有脚本动词，Chrome DevTools 被禁用[官方][9]。
- 用户输入密码走**客户端自定义 UI → authd → 安全凭证库**，主 Agent 看不到；凭证只在需要时注入浏览器窗口[官方][9]。
- 浏览器分类器覆盖：数据外泄、DOM/图片/下载文件中的提示注入、高风险表单提交、已知恶意站点[官方][9]。
- Sentinel 是唯一权限权威：连接器动作与所有出网都要 allow/deny/ask；审批是「严格能力」不是对话建议，绑定连接器/目的地/用途，支持一次性/会话/任务/时间窗/永久；审批弹窗**不经过用户与 Muse 的对话**[官方][9]。
- **手机端**：iOS/Android 客户端直接连接 VM[官方][9]；官方帮助页描述的是「chat 里的浏览器」和「桌面 Chrome 扩展」，**没有**手机 App 操作手机自带浏览器的入口。

> **判断**：Muse 的「手机版」是**远程控制云电脑里的浏览器**（类似远程桌面看 VM 的 Chromium），不是控制你手机上的 Safari/Chrome。它的 Chrome 扩展才是真正「用户自己的浏览器」模式，且**仅桌面**。用户需求里把两者合并理解了，需要纠正预期。

**Muse Chrome 扩展的已知边界**（官方帮助页原文要点）[官方][2]：
- 看不到已保存密码、浏览历史、Chrome 设置；网页上的密码在给 Muse 读之前会被移除。
- 可以用已登录网站；Muse 访问的网站可能把活动归因到你，并可能影响 Google 账号/浏览历史/广告推荐。
- 使用前建议把不想让 Muse 用的账号登出；可随时卸载扩展。

### 1.2 Anthropic：Claude in Chrome / Claude Cowork

**形态**：Chrome 扩展 + 侧边栏（也是 Claude Cowork 的一个 session 入口）；付费计划可用；**明确不支持其他 Chromium 浏览器和移动设备**[官方][3]。扩展权限清单包含 `sidePanel`、`scripting`、**`debugger`（用于点击、输入、截图）**、`tabGroups`、`tabs`、`alarms`、`webNavigation`、`nativeMessaging`、`declarativeNetRequestWithHostAccess`、`offscreen`、`downloads` 等[官方][3]。

**控制权/权限设计（目前最完整、最适合抄的公开规则）**：

- 三档模式[官方][5]：**Manually approve（每次动作都问）**；**Automatically approve（自动，但每个动作先经安全审查，危险就拦/问；Cowork 侧边栏默认）**；**Skip all approvals（不问也不审，仅你完全信任时用）**。
- 站点级权限：Allow this action（一次） / Always allow actions on this site / Decline；受保护动作在任何模式都要显式批准：**改权限设置、授权、输入潜在敏感信息、永久删除**。
- **禁止动作（无论什么权限都不做）**：购买/金融交易、创建账号、处理敏感卡号/证件、从不可信来源下载、投资建议、金融交易/交易执行、修改系统文件、**执行来自邮件或网页内容的指令**[官方][5]。
- 安全文章[官方][4]：最大风险是提示注入；内容分类器扫描入站内容 + 动作运行前分类器审查；被标记就阻止或停下来等用户批准；动作确认（下载、输入敏感信息）；模型训练/RL；站点黑名单；**Claude 不得在无许可下做股票/投资交易、绕过 CAPTCHA、输入敏感数据（除安全登录表单/获准 OTP）**；建议用单独浏览器 profile；官方称当前配置在其内部红队测试中把攻击成功率降到 **<0.08%**，但「风险不为零」。
- 登录：**1Password for Claude** 可由用户生物识别批准后直接把凭证填进页面，Claude 不接触密码/OTP；**安全登录表单**（Claude Desktop 中显示、校验站点名、输入密码/OTP，浏览器填充）；1Password 与表单都是 beta/逐步开放[官方][3][4]。
- 标签：Claude 打开的标签进单独颜色的 **tab group**；把标签拖进组才允许它看/操作多个标签[官方][3]。
- **接管/暂停**：侧边栏可暂停任务；Claude 在任务中遇到高风险站点、CAPTCHA、登录时会停下问用户或让用户接管；用户可随时中断/接管[官方][3][5]（Claude 官方帮助没有像 Muse 那样写「点页面即接管」，但提供了模式切换、站点权限、暂停/恢复与接管 UX）。
- **隐私**：Claude 会对它操作的标签截图，截图可能包含页面可见信息并进入对话；侧边栏 session 会保存到历史，可跨设备重开[官方][4]。安全文章也建议「不要在敏感页面打开扩展」。

**关键观察**：Claude 在「用户浏览器」赛道选择的是 **扩展 + `chrome.debugger`**，而不是让用户重启 Chrome 开 CDP；控制权靠**站点权限 + 动作分类器 + 审批模式 + 禁止动作**，而不是靠「物理锁住用户」。

### 1.3 OpenAI：Operator / ChatGPT agent / Atlas

- **Operator**（2025-01，已并入 ChatGPT agent）：使用**自己的浏览器**（远程/云）；用户可随时接管；遇到登录、支付、CAPTCHA 时**主动请用户接管**；接管模式下不收集/不截图用户输入；重大动作前确认；敏感站点（邮件/金融）要求 **Watch Mode**；拒绝银行转账等高风险任务[官方][10]。
- **ChatGPT agent**（2025-07）：用**自己的虚拟计算机**，内含可视化浏览器、文本浏览器、终端、API 与会话连接器；敏感动作显式确认、**Watch Mode**、主动拒绝高风险任务、隐私一键删除浏览数据/登出、**安全浏览器接管模式**（用户输入不被收集/存储）[官方][11]。
- **Atlas**（2025-10 发布，**已 deprecated**）：自带 Chromium 的独立 AI 浏览器，agent mode 在**自家浏览器**里工作；不能运行浏览器内代码、下载文件、安装扩展；不能访问本机其他 App/文件系统；在金融等敏感站点会暂停确保你在看；提供 logged-out 模式限制敏感数据；官方也承认无法阻止所有提示注入[官方][12]。官方页面顶部标注已 deprecated，第三方报道称 2026-08-09 停止服务[第三方][50]。**教训**：重做一个「AI 浏览器」去抢入口很难；OpenAI 都收手了，扩展/本地桥更务实。

### 1.4 Microsoft：Edge + Copilot（从 Copilot Mode 到 Copilot Cowork 本地浏览器）

- 早期 **Browse with Copilot / Copilot Mode**：Copilot 直接在 Edge 里点击/输入/切标签；标签页有光标图标可随时中断/接管；截图存历史最多 30 天；确认/监控时机（购买、预订、发邮件、删日历事件）、某些站点要求监督/接管；可访问 Cookie/已登录站点、有限 profile 数据，但**不能访问自动填充、保存的密码、电子钱包**；要求避免金融/身份信息[官方][13]。需注意：该支持页现在顶部标注「预览已结束，代理浏览并入 Copilot Cowork」[官方][13]。
- 当前形态 **Copilot Cowork 本地浏览器**（2026 官方文档）[官方][14]：
  - 在用户设备的 **Microsoft Edge 隐藏标签页**里操作，用户在对话里看进度芯片/旁侧面板；
  - **会话、Cookie、凭证留在本机 Edge，不发给 Cowork 服务器**；使用用户已有 SSO/登录态；
  - 首次逐站点/逐动作许可；敏感动作显示 **Approval card**（Approve once / Reject）；完成任务或用户点 Switch to tab 才显示隐藏标签；
  - 遇到 **CAPTCHA、凭证/密码/MFA、账号设置修改、账号锁定/重置**，Cowork 暂停并请用户接管；完成后自动继续；中断（关标签/休眠/断网）后暂停，可回复 continue/resume 续跑；
  - 继承企业站点策略、条件访问、Purview DLP；管理员可限制站点；**不支持桌面 App、不支持移动端**；仅 Edge 桌面 ≥152、需 Edge 登录同一工作/学校账号。
- 旧版支持页还说明：截图仅用于操作、不用于训练；直接输入网页的个人数据不被 Copilot 保存但 Edge 可能保存；停止任务后不再截图[官方][13]。

**这是「用户自己的浏览器」在大型企业产品中的最佳公开样本**：本地隐藏标签 + 原地登录态 + 审批卡 + 接管 + 恢复 + 数据不离开设备。

### 1.5 Google：Gemini in Chrome / Auto Browse

- **形态**：Chrome 内置侧边栏（无需扩展）；Auto Browse 面向美国等市场的 Google AI Pro/Ultra（页面后续也写 Pro/Ultra/Plus）付费订阅者[官方][15][16]。Auto Browse 在 Chrome 桌面端运行；手机端只有 Gemini 问答/屏幕内容能力（Android 可通过 Gemini App，iOS 内置于 Chrome app），**未见 Auto Browse 的移动版本**（可用设备/地区有限）[官方][15]。
- **能力**：多步任务（研究、填表、订位、购物车等）；可获用户许可后用 **Google Password Manager** 完成需要登录的任务；支持 Google 的 Universal Commerce Protocol（UCP）[官方][15]。
- **安全设计（官方安全博客，非常值得参考）**[官方][16]：
  - **User Alignment Critic**：独立于不可信网页内容的「高信任」模型，在规划模型提出动作后审查其是否服务于用户目标，否决则让规划模型重规划；它只看到动作元数据，不接触未过滤网页内容——对应 dual-LLM/CaMeL 思路。
  - **Agent Origin Sets**：按任务维护**只读源**与**可读可写源**；iframe 不在可读集合就不给模型看；不在可写集合就不能点击/输入；从不可信源读到的数据不能随意流向可写源；模型不能自行把新源加入集合。当前实现先做较简单的可读写集合，后续再细调。
  - 敏感站点（银行交易、医疗信息）**确定性名单**要求确认；用 Password Manager 登录前确认（模型不直接拿到已存密码）；**购买/支付、发消息等关键动作**暂停等确认或让用户完成下一步。
  - 工作日志（work log）透明展示；用户可**随时暂停、接管或停止**。
  - 每个页面扫描间接提示注入（与规划模型并行，分类器决定不做被误导的动作）；持续自动化红队与 VRP。
- **手机端**：Chrome 帮助页明确列了移动端入口的差异；官网 FAQ 还写「Gemini in Chrome isn’t available on Android yet」（Gemini App 另说），Auto Browse 仅在桌面／美国等条件[官方][15]。**没有「手机端 Chrome 侧边栏操作浏览器」的公开能力。**

### 1.6 Perplexity Comet

- **形态**：基于 Chromium 的 **独立 AI 浏览器**（不是任意浏览器上的扩展）；常驻侧边栏 Comet Assistant；支持多模型；Agentic Browsing / Background Assistants（Max 档可在浏览器关闭后继续）[第三方][35][46][64]。
- **「用户自己的浏览器」**：只有当你把 Comet 当日常浏览器时才有意义；它**不能**接管你现有的 Chrome/Safari。移动端 Comet 是**自己的 Android/iOS 浏览器 App**（Android 2025-11，iOS 2026-03；iOS 仅 iPhone，免费用户无 Agent 自动浏览功能）[第三方][32][20][21]。iOS 上所有浏览器都用 WebKit（EU 另有替代引擎制度但门槛高），所以 Comet iOS 也不是 Safari/Chrome 的插件[官方文档][25]。
- **安全**：Brave 2025-08 披露 Comet 的「总结当前页面」可被网页中隐藏指令利用：读取 Perplexity 账号邮箱、诱导 OTP、到已登录 Gmail 读取验证码并回帖外泄；Brave 提出的缓解正是本文后面建议的：区分用户指令与网页内容、独立检查模型动作是否与用户目标对齐、敏感动作必须显式交互、把 agentic 浏览与普通浏览隔离[第三方/安全研究][22]。之后也有安全厂商披露 Comet 截图 OCR 中被隐藏文字注入的问题[第三方][23]。
- 对亚马逊等的争议（第三方报道）说明：**以用户身份在网站自动化操作**会带来 ToS/平台对抗风险，产品需要明确责任边界（用户仍是行为责任方，见 Claude 帮助「Your responsibility」[官方][4]）。

### 1.7 侧边栏助手与国内产品（读/写能力要分开看）

| 产品 | 形态 | 是否「操作浏览器」 | 公开证据/备注 |
|---|---|---|---|
| **Sider** | Chrome/Edge 扩展侧边栏 | **有**：`Sider Hand` 自称 AI browser agent，可使用已登录会话完成多步网页任务、每步可见；`Sider Code` 改写页面 | Edge 商店描述[第三方/商店][36]；安全细节（站点权限/确认/接管）未在商店页公开，需实测 |
| **Monica** | 浏览器扩展侧边栏 + 桌面/移动端 | 以读页面、总结、写作、翻译、多模型聊天为主；有自定义 Agent/工具 | 公开资料与商店评价[第三方][37] |
| **豆包** | 浏览器插件（Chrome/Edge/Safari/QQ 等）侧边悬浮球/侧边栏；PC 客户端有「侧边工作台」 | 插件主要读/总结/翻译/问答；工作台可同屏打开本地文件/在线文档/网页/代码/应用/终端 | 官方落地页[官方/产品][38]、百科与新闻[第三方][39] |
| **夸克 AI 浏览器** | 自带浏览器 + 千问助手（侧边栏/悬浮球/读屏/截屏） | 主要是 AI 搜索、页面解读、文档/网盘处理；是否自动操作网页需逐项验证 | 官方升级报道[第三方][40] |
| **QQ 浏览器** | 自带浏览器 + AI+ 小窗/QBot Agent 中心 | 有 Agent 任务（下载助理等），属于自家浏览器 | 官方文章[官方/产品][41] |
| **360/纳米 AI** | 自带浏览器 + 侧边栏/悬浮球 | 以搜索/总结/划词为主 | 隐私政策[官方/产品][42] |
| **Fellou** | 独立 Agentic Browser | 自家浏览器内深度行动/影子空间 | 第三方[47] |
| **Sidekick（浏览器）** | 独立浏览器 | 2026 年已停运（第三方报道）；SidekickBar 仍是多模型侧边栏 | 第三方[50][51] |

**观察**：中文「侧边栏」产品多数停留在「**读页面 + 问答/总结/翻译**」；真正自主操作页面的产品要么做自己的浏览器/云 VM，要么是扩展里的 Agent（Sider Hand、Claude、Muse 扩展、Copilot Cowork）。**两者混在一起宣传时，用户很难判断登录态在哪、谁在控制**——这正是我们做产品时要在 UI 上说清楚的。

### 1.8 横向对比表

| 产品 | 运行位置 | 用用户自己的浏览器/登录态？ | 手机端能否操作系统浏览器？ | 控制权交接/确认 | 主要安全机制 |
|---|---|---|---|---|---|
| Meta Muse | 云 VM Chromium；桌面 Chrome 扩展 | VM：否；扩展：**是**（仅桌面 Chrome） | **否**（App 是 VM 遥控器） | Esc/点页面/移出标签组；Take control 即暂停；审批弹窗独立于对话 | 凭证库/authd、CDP broker、a11y 树、分类器、Sentinel |
| Claude in Chrome / Cowork | 用户桌面 Chrome 扩展 | **是**（Chrome 桌面；不支持移动/其他 Chromium） | 否 | Manual/Auto/Skip；站点权限；确认；暂停/接管；1Password/安全登录表单 | 站点读/写权限、动作分类器、禁止动作、多模型/内容检查 |
| Edge + Copilot Cowork | 用户本机 Edge 隐藏标签 + 云端 Cowork | **是**（Edge 桌面） | 否（官方明确不支持移动） | 审批卡；CAPTCHA/密码/MFA/账号设置时接管；可恢复；管理员站点限制 | 本地会话/凭证、Entra/条件访问/DLP、逐站点许可 |
| Gemini in Chrome / Auto Browse | 用户桌面 Chrome 侧边栏 | **是**（Chrome 桌面；密码管理器需许可） | 否（Auto Browse 桌面；移动仅问答） | 暂停/接管/停止；关键动作确认；敏感站点确认；工作日志 | User Alignment Critic、Origin Sets、分类器、密码管理器不暴露密码 |
| Perplexity Comet | 独立浏览器（桌面/mobile App） | 否（除非改用 Comet） | 否（自带移动浏览器，不是系统浏览器） | 助手侧边栏/后台助手（细节未公开） | 第三方已披露多处提示注入问题 |
| OpenAI Operator/ChatGPT agent | 云 VM 自带浏览器 | 否 | 否（手机可查看/通知，不能控手机浏览器） | Takeover mode（登录/支付）、确认、Watch Mode、暂停/停止 | 监控模型、安全接管、策略拒绝 |
| OpenAI Atlas | 独立 Chromium 浏览器（已下线） | 否（自家浏览器） | 否 | 敏感站点暂停；登录/敏感操作接管；logged-out 模式 | 不运行浏览器代码/不下载/不装扩展；仍不免注入 |
| Sider Hand | 扩展侧边栏 Agent | **是**（扩展 + 已登录会话） | 未公开 | 「每步可见」，权限/确认细节未公开 | 未公开 |
| 豆包/夸克/QQ/360 | 插件或自带浏览器侧边栏 | 插件读当前页；自主操作能力因产品而异 | 各自移动 App，能力不同 | 多为助手模式 | 以各自隐私政策为准 |

### 1.9 从产品得到的 8 条判断

1. **「用户自己的浏览器」目前只有扩展能规模化做到**（桌面 Chromium；Safari 仅有限扩展）。做独立浏览器/云 VM 是另一种产品，不是同一件事。
2. **侧边栏只是 UI**；真正的控制面是「扩展的标签组 + 权限 + 审批 + 接管按钮」。不要把「侧边栏能聊天」当成「能安全操作」。
3. **行业默认不信任网页内容**：可见/隐藏 DOM、图片、下载文件、URL、标签标题都可能是注入载体（Claude 明确加测了隐藏表单字段、URL 文本、tab title[官方][4]；Comet 有 OCR 注入[第三方][23]）。
4. **核心能力要做减法**：Muse VM 浏览器子 Agent 没有 JS/脚本动词；Claude 扩展虽有 `debugger` 权限（理论上能执行 JS），但产品层禁止/限制大量动作并默认走站点权限。**「能执行任意 JS」不是卖点，是风险**。
5. **确认与接管必须发生在模型之外的「可信 UI」**，且审批要绑定「哪个站点、什么动作、哪次任务」。Muse 把审批放 Sentinel 且不经对话；Copilot 用审批卡；Gemini 用 Critic + origin gating。这是防「模型自问自答批准」的关键。
6. **登录态「不外传」的正确含义是：Cookie/密码/OTP 留在用户设备，由扩展在本地使用；模型只拿任务所需的页面文本/截图（并尽量脱敏）**。网页正文本身仍会送到模型，不能宣传成「什么敏感信息都不上服务器」。
7. **「AI 控制时用户不能操作」在用户真浏览器上不可物理强制**；正确目标是「用户一动手就原子地暂停/取消 + 明确状态 + 无残留动作」。企业产品（Copilot/Claude/Muse）都在做「可中断、可接管、可恢复」，而不是锁死用户。
8. **移动端是「自有浏览器」的战场**：Muse/Comet 的手机端都是自己的浏览器或云浏览器 App；Chrome Android 无扩展、iOS 只有 Safari 扩展且受限，Android OEM Computer Control 才刚开始。不要对用户承诺做不到的「AI 操控你手机里的浏览器」。

---

## 2. 移动端（iOS/Android）现实可行边界

### 2.1 Muse 手机版的真实机制

- 官方安全博客：**Muse clients (the iOS and Android apps, the web UI) connect directly to your VM via a secure transport layer**[官方][9]；帮助页：浏览器在「your chat with Muse」里，有 Open browser / Take control of the browser[官方][2]。
- 因此手机上的「浏览器」是**云端 Linux VM 里的 Chromium**，渲染后远程观看/操作；即便你在手机上点 Take control，你接管的是 VM 里的浏览器，不是手机 Safari/Chrome。其登录态在 VM 的凭证库中，不在你手机本地。**Muse 没有公布过任何手机系统浏览器自动化能力**。
- **形态辨析**：它不是手机 App 内嵌一个 WebView 去控制系统浏览器；App 内是远程 VM 浏览器的观看/接管窗口（远程渲染/推流，具体传输协议未公开）。Muse 的「自己的浏览器」是 VM 里的 Chromium[官方][9]。
- 由此可知：如果用户要的是「AI 用我已登录的手机浏览器找东西、我随时接管」，**Muse 目前的移动端并不满足**；满足的是「AI 用我云端电脑里的浏览器找东西，我手机上看/接管」。这与需求中的「不把敏感信息收进服务器」也冲突：云 VM 仍是服务器侧（虽然是你独占的 VM，凭证库不在集中 Meta 基础设施[官方][9]）。

### 2.2 iOS：为什么第三方 App 控制不了你的 Safari/Chrome

1. **所有 iOS 浏览器都用 WebKit**（EU 17.4+ 允许获批的替代引擎，但只限 EU、门槛极高、必须满足 Web Platform Tests、安全/隐私要求等）[官方文档][25]。Comet iOS、Chrome iOS、Firefox iOS 都是各自 App 内 WebKit，**不是 Safari 的插件**，也不共享 Safari 的登录态；Apple 还要求替代引擎 app 不得在 app 间同步 cookie/state（除非用户明确许可）[官方文档][25]。
2. **Safari Web Extension 能做什么**：在 Safari（macOS/visionOS/iOS 15+）里加功能，作为 App Extension 打包分发，可移植 Chrome/Firefox/Edge 的 WebExtension 子集，可与原生 App 消息通信[官方文档][26]。
   **局限**：iOS 上 background 必须 `persistent:false`；`webRequest` 在 iOS 不支持；`contextMenus`/`menus` 在 iOS 不支持；`windows.create/remove/update` 在 iOS 不支持；`tabs.move` 不支持等[官方文档][27]。**Chrome 的 `chrome.sidePanel`、`chrome.debugger`、`chrome.tabGroups` 在 Safari 中不存在**；Safari 也没有等价于 `debugger` 的扩展 API 可做完整 CDP 自动化（[推断]：Apple 的 API 兼容文档未列出这些 Chromium API，完整 CDP 自动化未见官方支持）。Safari 扩展只能作用在 Safari 内页面（用户按站点授权），不能操作其他 App/其他浏览器。
3. **App 内 WKWebView**：第三方 App 可以内嵌浏览器内核（非 EU 即 WebKit），但它是**该 App 自己的数据存储**，不与 Safari 共享 cookie（[推断]：基于 iOS 沙盒/各 App 独立数据存储模型）；用户需要在这个内嵌浏览器里重新登录。这是 Comet iOS 等「AI 浏览器 App」的做法，也是我们手机端唯一能「完全可控」的浏览器方案[第三方][32][25]。
4. **App Intents / Siri / Shortcuts**：可以让 App 暴露动作给系统，但**不能**让第三方 App 任意读取 Safari 页面 DOM 或点击 Safari 控件；Safari 不提供这类自动化接口给第三方[推断，基于 Apple 文档与沙盒模型]。
5. **结论**：iOS 上「操作你自己的系统浏览器并用其登录态」**不可行**（除 Safari 扩展在 Safari 内做有限读写、且无完整 CDP/侧边栏能力）。可做的是「自有 App 内浏览器」或「桌面/云浏览器 + 手机远程接管」。

### 2.3 Android：Chrome 无扩展、无障碍被政策收紧、OEM Computer Control 才刚起步

1. **Chrome for Android 不支持扩展**（第三方资料[第三方][63]；Claude in Chrome 帮助也明确「not supported on ... mobile devices」[官方][3]）。少数第三方 Android 浏览器可装 Chromium 扩展，但主流用户不在那里，无法复用其 Chrome 登录态[推断]。
2. **Android Computer Control（官方，预览）**[官方文档][28]：
   - 只有 **OEM 预装的 AI 助理 App** 可用，需要特许权限 `ACCESS_COMPUTER_CONTROL`；
   - 在**后台虚拟显示屏**中运行目标 App（最多 6 个目标 App/会话；系统同一时间只允许一个有效会话）；
   - 用户会看到系统权限对话框；助理可截图、模拟点击/滑动/文本输入；
   - **支持移交控制权**给用户（交易确认/需要确认的内容），用户也可手动要求接管；
   - 目前只支持有限目标 App 集合，仍为预览。
   - 另有第三方报道（2026-12，未官宣、基于 beta 代码分析）称 Android 18 可能把 Computer Control 开放给「默认数字助理」第三方应用[第三方][29]。**即使成真，也需要用户把我们的 App 设为默认助理且系统版本/厂商支持，短期不能作为通用方案。**
3. **AccessibilityService（无障碍服务）**：技术上能监听界面、读屏、模拟手势（这也是很多「手机 Agent」的做法），但：
   - 权限极高、可读屏/代点，被恶意软件滥用，用户与监管高度敏感；
   - **Google Play 政策自 2026-01-28 起禁止利用 Accessibility API 让 App「自主发起、规划和执行」操作**（第三方政策解读[第三方][30]；原始政策在 Play 政策更新中）。这意味着走 Play 商店的「AI 自动操作手机」路线基本被封死（除非是真正辅助残障用途/被允许的特定场景）；
   - 国内也出现了无障碍权限滥用监管/团标（如要求明示、可退出、行为记录、保护密码框等）[第三方][31]。
   - 结论：**不要**把「Android 无障碍自动点浏览器」当产品方案；演示 demo 也不行（合规风险 + 脆弱 + 商店过审风险）。
4. **Chrome Android 远程调试**：需要 USB 调试/`adb`/桌面 Chrome 的 `chrome://inspect`，是开发调试通道，不是面向终端用户的控制 API；普通用户无法用它让另一个 App 控制浏览器[推断，基于 Android 调试机制]。
5. **结论**：Android 上第三方 App 控制「用户已登录的 Chrome」**当前不可行**；能规模化的是「自有 WebView 浏览器」或等 OEM Computer Control/默认助理开放（不可依赖）。**不要**用无障碍方案。

### 2.4 移动端四条路线对照

| 路线 | 可控性 | 用系统浏览器登录态 | 用户登录态位置 | 适合谁 | 我们的结论 |
|---|---|---|---|---|---|
| 自有 App 内 WebView / WKWebView 浏览器 | 完全（我们自己的 UI/桥接） | 否（需在 App 内重新登录） | 本地 App 数据存储 | 所有第三方 App | **手机端主推**（诚实标注「AI 浏览器」） |
| 云 VM/云手机浏览器 + 推流/接管 | 完全（VM 内） | 否（VM 内登录） | 云 VM（用户独占） | 要后台长任务、多端一致 | 可选，学 Muse；注意「不上服务器」表述 |
| 系统浏览器扩展 | 有限 | 是（桌面 Chrome/Edge；Safari 子集） | 用户设备 | 桌面 | **桌面主推**；iOS Safari 扩展仅有限功能 |
| 系统级 Computer Use（Android OEM / 无障碍） | 强但不受我们控制 | 技术上可以 | 设备 | OEM/系统厂商 | **不做**（政策/依赖/商店风险） |

### 2.5 给用户预期管理（UI 文案建议）

- 桌面：「连接你的浏览器（Chrome/Edge）——使用你已登录的网站；密码和 Cookie 不离开你的电脑；AI 接管时你可以按 Esc 或点『接管』立刻拿回控制权。」
- 手机：「AI 浏览器：在我们内置的浏览器里登录并操作；或『云端电脑』模式由 AI 在你的专属云浏览器里工作，你随时可以看和接管。」**不要写「AI 帮你操作你手机里的浏览器」**，除非是 OEM 合作/系统特权场景。
- 需要在能力说明里明确：AI 读到的页面内容/截图会发给模型（可能含敏感信息）；密码/卡号/OTP 会尽量剥离但仍可能被页面展示出来。

---

## 3. 技术架构：把「操作用户浏览器」做成 MCP

### 3.1 三条技术路线

| 路线 | 典型实现 | 登录态 | 控制方式 | 适合度 |
|---|---|---|---|---|
| **A. 用户浏览器扩展 + 本地桥** | Muse Chrome 扩展、Claude in Chrome、Sider Hand、BrowserMCP、mcp-chrome、Playwright MCP `--extension` | 用户当前 Chrome profile | `chrome.debugger`（CDP）/ content script / tabs API；扩展 UI 做审批与接管 | **最符合需求**（桌面 Chromium） |
| **B. 自动化一个独立浏览器实例** | Playwright MCP 默认、chrome-devtools-mcp 默认、browser-use `Browser('chromium')` | 独立临时 profile 或指定 `user_data_dir`（复制/指定 profile） | CDP（Playwright/Puppeteer） | 测试/自动化/隔离任务；不是「用户当前浏览器」 |
| **C. 云端浏览器 / 云 VM** | Muse VM、ChatGPT agent、Browser Use Cloud | 云 VM 内登录态 | 远程 CDP + 推流观看/接管 | 后台任务、手机远程接管；不是本机登录态 |

还有一个**变体 B'**：直接对用户已打开的 Chrome 开 CDP。新版 Chrome 有 GUI 开关（`chrome://inspect/#remote-debugging`，允许远程调试本实例），browser-use 文档称 `Browser('chrome')` 会连接「你打开的 Chrome，带你的登录态」，并提示本机调试端口**无鉴权**、共享机器上其他本地用户可 attach[开源][52]。它不需要扩展，但：
- 用户要手动开调试、会被 Chrome 安全警告/扩展检测注意到；
- CDP 暴露的是**整个浏览器**（所有标签、所有 profile 权限），不是「只给我的标签组」；
- 默认 profile + 命令行 `--remote-debugging-port` 自 Chrome 136 起不可用（需要非默认 `--user-data-dir`，复制 profile 也会带来数据泄露/加密密钥问题）[第三方+Chromium 变更说明][17]；
- 没有统一的「用户接管」UI，只能由我们的客户端自己实现；用户误触/其他本地进程 attach 风险高。
**结论**：只作为「高级/开发选项」或测试辅助，不作为默认产品路径。

### 3.2 浏览器扩展的关键 API 与边界

| API | 能做什么 | 关键限制/风险 |
|---|---|---|
| `chrome.sidePanel` | 在浏览器侧边栏承载扩展页面（持久、可跨标签、可限定站点）；扩展页面可用全部 Chrome API；`open()` 只能在用户手势后调用（Chrome 116+）[官方文档][6] | Chrome 114+；侧边栏页面是扩展源，受 MV3 CSP 限制（不能跑远程代码，`worker-src` 只能 self/none/wasm-unsafe-eval 等）[官方文档][8]；**不能把任意网站 iframe 进侧边栏**（常被 X-Frame-Options/CSP 拦截）；不是移动端能力 |
| `chrome.debugger` | 作为 CDP 的另一传输：attach 一个或多个 tab，`sendCommand` 发 CDP 命令（DOM/Input/Page/Runtime/Network/Accessibility…），可截图、模拟点击/键盘/滚动[官方文档][7] | 需要 `debugger` 权限；attach 时**每个窗口显示警告条**，用户点 Cancel 会结束调试会话[官方文档][7]；CDP 域受限（不含 `Browser` 等）[官方文档][7]；用户打开 DevTools 会 detach；Chrome 桌面为主；扩展被攻破时权限极大（能看所有可 attach 页面） |
| `chrome.scripting` / content script | 在页面上下文注入/读 DOM、监听事件、提取文本/可交互元素；比 debugger 权限更窄 | 无法直接产生可信鼠标事件（合成事件 `isTrusted=false`，很多网站拒绝）；跨域 iframe 需 `all_frames`/host 权限；页面可检测/防脚本；不要用它执行模型生成 JS |
| `chrome.tabs` / `tabGroups` | 建标签、切标签、把标签分组、列组内标签；实现「只动我的标签组」[官方文档][62] | 仍需自己在 daemon/扩展里强制「只操作本会话标签」；不要用 `tabs.query({})` 拿用户全部标签 |
| `chrome.nativeMessaging` | 扩展与本地原生 host 通信（stdin/stdout JSON，带长度前缀）[官方文档][48] | host 需安装/注册（Win 注册表、mac/Linux 路径）；需 `nativeMessaging` 权限；单条 host→Chrome ≤1 MB，Chrome→host ≤64 MiB；`allowed_origins` 白名单；content script 不能直接用，service worker 转发前必须校验 `sender.origin`/`sender.url`[官方文档][48] |
| `chrome.runtime` 消息 / WebSocket | 侧边栏 UI ↔ service worker ↔ offscreen/daemon；或扩展直接 WSS 到我们的网关（云内核场景） | WebSocket 需自己做鉴权/配对/重连/心跳；不要暴露无鉴权 `0.0.0.0`；Chrome 扩展的 host_permissions 不会给 WebSocket 鉴权 |
| `chrome.offscreen` | 后台页面做 DOM/音频/剪贴板等 | 需合理理由；不解决权限问题 |
| `chrome.webNavigation` / `declarativeNetRequest` | 检测导航/框架；拦截/标记高风险站点 | `webRequest` 在 iOS Safari 不支持；扩展层拦截不能替代动作审批 |
| `chrome.tabs.captureVisibleTab` | 截当前可见 tab | 只能截可见 tab；后台标签用 debugger `Page.captureScreenshot`；截图可能含敏感信息，需提示/脱敏/不长期存 |

**WebMCP（前瞻）**：Chrome 与 Microsoft 推动的 Web 标准，让网站通过 `navigator.modelContext`（命令式）或 HTML 表单注解（声明式）向 Agent **暴露结构化工具**，比模拟点击更可靠；Chrome 149 起源试验、149+ 可用 flag 测试；当前限制包括主要面向本地有人类在环的浏览器流程、复杂站点需改造、客户端必须实际访问站点才知道工具存在[官方文档][33]。Playwright MCP 已提供 `--no-webmcp` 选项说明它会收集/暴露页面注册的 WebMCP 工具[开源][51]。**可作为未来的增强**：优先调用站点声明的工具，失败再回退到 a11y/点击；但 WebMCP 工具仍可能是不可信页面注册的，必须按「不可信内容/动作」做审批。

### 3.3 本地桥与传输方式对比

| 方式 | 工作方式 | 优点 | 风险/注意 |
|---|---|---|---|
| **扩展 ↔ 扩展 Side Panel / Service Worker 内部消息** | 同一扩展内 `runtime.sendMessage` / Port | 最简单、无需本地进程 | 只能控制本扩展；侧边栏需 `sidePanel`；云内核需额外出网通道 |
| **扩展 ↔ 本地 MCP server / daemon（WebSocket 127.0.0.1 + 配对码）** | 扩展连 `ws://127.0.0.1:<port>`；用户第一次点 Allow，核对 6 位配对码；扩展侧强制规则（不考虑 incognito、不碰浏览器/扩展页、Stop 后不动作）[开源 BrowserMCP][14] | 内核本地时最顺；与 MCP stdio 配合自然；浏览器数据不离开本机（除模型请求） | 仅监听 loopback + Origin 校验 + token；本机其他用户/进程的威胁；不要 `0.0.0.0` |
| **扩展 ↔ 本地 daemon（native messaging）** | 扩展 `connectNative` 启动 host 进程；host 再连 MCP/网关 | Chrome 负责启动/生命周期，无需端口；`allowed_origins`、host manifest 权限 | 需要安装注册 host；1 MB 消息上限需分片/拉取；Windows 注册表/路径；content script 不能直接调用，必须 service worker 校验来源[官方文档][48] |
| **扩展 ↔ 云端网关（出站 WSS）** | 扩展主动 `wss://gateway/...` 连出，带一次性配对码/设备 token；网关跑 MCP server，内核调 MCP | **内核在云端也能操作用户浏览器**；用户机器不开放入站端口；类似 Muse/Claude 的云端侧边栏 | 扩展是长期特权客户端：token 泄露=浏览器被控；需要 TLS、设备撤销、任务级 token、频率限制、域名白名单、用户可见的连接状态与一键断开；网关需做「不可信数据」隔离 |
| **MCP stdio** | 内核对每个 MCP server 启动子进程，stdin/stdout 换 JSON-RPC（一行一条）[标准][19] | 本地、无需网络；最适合内核本地部署 | 内核在云端时无法直接启动用户机器进程；stdout 不能混日志 |
| **MCP Streamable HTTP** | 单端点 POST/GET，响应可 JSON 或 SSE 流；服务器可无状态/有状态[标准][19] | 远程/多客户端；内核在网关侧时与现有架构一致 | 必须鉴权、绑本地/内网、校验 Origin（规范旧版安全警告：防 DNS rebinding，绑定 127.0.0.1、所有连接鉴权）[标准][61]；最新 2026-07-28 规范中 **server 不再主动发起 JSON-RPC 请求**，审批/接管事件不要设计成 server→client 请求[标准][19] |
| **MCP 自定义传输（UDS 等）** | 任意双向可靠字节流，保留 JSON-RPC 与每请求 metadata；建议复用 stdio framing[标准][19] | 本仓库已有 UDS + 任务 token 鉴权模式可复用 | 不是所有 MCP 客户端都支持自定义传输；与网关耦合要谨慎 |
| **CDP 直连** | `--remote-debugging-port` 或 GUI 开关注入 WebSocket | 不需要扩展；能力全 | Chrome 136 起默认 profile 不可用；本机端口无鉴权；暴露整个浏览器；无接管 UI；不适合作为产品主路径[开源][52][17] |

**MCP 安全最佳实践（官方）应纳入设计**：混淆代理（confused deputy）、禁止 token passthrough、SSRF（OAuth metadata 等）、会话劫持、本地服务器防 DNS rebinding 等[官方标准][18]。尤其：
- 本地/远程 MCP server 都要鉴权；**只监听 loopback**；校验 `Origin`；不要无认证暴露；
- **不要**把用户浏览器的 Cookie/密码/token 当作模型可读的 MCP 工具输出；
- 任务级 token（本仓库已有 `X-Mirror-Token`/任务 ID 模式）只允许访问本任务会话与受控路由[仓库 README]；扩展侧同样应按「会话/标签组」授权，而不是给全域 token。

### 3.4 参考开源实现（2026-12 现状）

| 项目 | 形态 | 关键事实 | 我们可借鉴/警惕 |
|---|---|---|---|
| **BrowserMCP**（BrowserMCP/mcp） | MCP server + Chrome 扩展（`chrome.debugger` relay） | 每个 AI App 起 MCP server → 每用户一个 daemon → 扩展通过 `127.0.0.1` 连 daemon；首次点 **Allow** 并核对 6 位码；扩展自己强制规则：不开 incognito（除非用户为扩展开启 Allow in Incognito）、不碰浏览器/扩展页、Stop 后不动作；用 Playwright 驱动标签组[开源][49] | **最贴近我们需求的架构模板**：MCP + daemon + 扩展 relay + 标签组 + 扩展自保规则 + 配对码 |
| **mcp-chrome**（hangwin） | 扩展式 MCP server + 本地 bridge；Streamable HTTP `127.0.0.1:12306/mcp` 或 stdio；20+ 工具 | 主打「用你原来的 Chrome、自动用现有登录态、完全本地」；工具包含注入脚本、截图、网络捕获、历史/书签等[开源][54] | 能力很强但 **README 的 Future roadmap 仍把 Authentication 列为待办**（即当前版本未做鉴权）；工具面过大（历史/书签/任意脚本注入）；不要照搬这种权限面 |
| **Playwright MCP**（microsoft） | MCP server；默认用 Playwright 启动浏览器；`--extension` 连运行中的 Edge/Chrome，需要安装 Playwright Extension | 用 accessibility snapshot（非纯像素，省 token、确定性强）；`--extension` 支持标签组（`--session-name`/`--session-color`）、`--background` 不抢焦点、`--resume-session`、`--cdp-endpoint`；默认阻断 `file://` 越权、支持 allowed/blocked origins（但文档自己说**不是安全边界**）；还收集页面 WebMCP 工具[开源][51] | 适合作为「工具协议/快照格式」参考；其"策略不是安全边界"的说明要记住——真正的权限必须在我们的 server/扩展强制执行 |
| **chrome-devtools-mcp**（ChromeDevTools） | Google 官方 MCP + CLI；Puppeteer 驱动 Chrome | 性能 trace、网络、console、截图、DevTools 全套；仅官方支持 Chrome/Chrome for Testing；默认上传统计数据（可 `--no-usage-statistics`）；README 明确「会把浏览器内容暴露给 MCP 客户端」；支持连接运行中的 Chrome、Android 调试[开源][24] | 适合开发/调试场景；不适合作为「隔离于用户隐私页面」的默认浏览器工具；需要关统计、限定工具 |
| **browser-use** | Python 库/CLI/MCP；默认云浏览器或新本地 browser；`Browser('chrome')` 连用户打开的 Chrome（需开 chrome://inspect 远程调试） | 默认临时 profile；`Browser('chrome', profile='Work')` 可用临时 profile 副本；`sensitive_data` 替换为 `<secret:...>` 但 README 自己说**不是 sandbox**（模型写的 Python、截图、js() 仍可能泄露）；本机调试端口无鉴权警告；MCP 模式 `browser-use --mcp` 用一个 `browser_exec` 工具[开源][52] | 不要直接用其「REPL 执行任意 Python」当我们的安全模型；借鉴其「显式 domain 限制/敏感数据占位/agent 判定」思路，但需独立强制 |

### 3.5 推荐给本仓库的架构（不嵌内核，MCP 接入）

```
┌───────────────────────────── 我们的产品/内核侧 ─────────────────────────────┐
│  DSH 内核（MCP client，未来可换 OS/运行时）                                   │
│     ├─ MCP: mcp-browser（现有沙盒浏览器：AI 专属，全权）                      │
│     ├─ MCP: knowledge_*（现有）                                             │
│     └─ MCP: browser-user（新增，用户自己的浏览器）                            │
│                │ stdio（内核本地）或 Streamable HTTP / UDS+任务token（云端）   │
│                v                                                           │
│  browser-user MCP server / daemon（不在内核内；独立进程或网关模块）             │
│     - 工具 schema、输出裁剪、脱敏、快照（a11y/text/screenshot）                 │
│     - 站点/动作策略、审批状态机、审计                                     │
│     - 任务/会话 token、限流、超时、取消                                      │
└───────────────────────────────┬───────────────────────────────────────────┘
                                │ 配对后仅 loopback WebSocket（或出站 WSS + 配对码）
                                v
                  Chrome/Edge 扩展（MV3，side panel 或后台 service worker）
                     - 连接状态/配对/用户控制按钮；标签组管理
                     - chrome.debugger 受控 CDP relay（仅本会话标签组）
                     - content script：a11y/text 提取、输入捕获（接管触发）
                     - 本地规则：不碰浏览器/扩展页、不碰 incognito、Stop 后立即停
                                │
                    用户自己的 Chrome/Edge 窗口
                    （只操作本次会话的标签组；用户已登录站点可复用）
```

**关键约定（建议写进 CONTRACTS）**：

1. **内核无浏览器逻辑**：内核只看到 MCP 工具与返回结构；扩展/适配器细节不进内核。未来移植 Android/iOS/Windows 时，换成另一个实现相同工具契约的 `browser-user` MCP server 即可；不满足契约就返回明确的 `UNSUPPORTED`。
2. **工具面最小化**（默认不提供任意 JS、历史、书签、全部标签、下载、剪贴板）：
   - `browser_user_status()` → `{connected, owner:"agent|human", paused, sessionId, tabs, allowedOrigins, pendingApproval?}`；
   - `browser_user_tabs_list()`（仅本会话组）、`browser_user_open(url)`、`browser_user_read({mode:"a11y"|"text"|"screenshot", maxChars?, tabId?})`；
   - `browser_user_locate/find`、`browser_user_click(ref|selector)`、`browser_user_fill(ref, text)`、`browser_user_scroll`、`browser_user_key`、`browser_user_wait`、`browser_user_close`；
   - `browser_user_request_handover({reason, instruction})`（请用户接管/确认，进入等待态）；
   - **不提供** `browser_user_take_control`（Agent 不能给自己授权）；`browser_user_eval` 默认不暴露（如未来提供需单独开关 + 强审批 + 站点白名单）。
   - 每个控制类工具执行前检查 `owner==agent` 且无挂起审批；失败返回结构化错误（`HUMAN_IN_CONTROL` / `APPROVAL_REQUIRED` / `SITE_NOT_ALLOWED` / `DISCONNECTED`），让内核/前端展示而不是重试轰炸。
3. **状态与审批走网关既有控制通道**：MCP 最新规范中 server 不主动发请求[标准][19]；审批卡/接管事件由网关 → 前端（我们已有 `sandbox.request`/审批卡/控制 WS 的机制）承载，MCP server 只负责工具调用与状态持久化；前端推进的 owner 变更由 server 在下一个工具调用前校验收敛。**任何情况下审批答案不能从模型对话里解析**（学 Muse Sentinel 的直接 UI 路由）。
4. **部署形态二选一**：
   - **内核本地**：`browser-user` MCP server 本地 stdio；扩展连 127.0.0.1 daemon（原生消息/WS）；简单、数据尽量不离开本机；
   - **内核在云端/网关（本仓库当前形态）**：`browser-user` MCP server 放在网关/独立服务；扩展用**出站 WSS** 连网关（不开放用户入站端口），带安装级/会话级 token 与配对码；任务级 token 与现有 MCP UDS 模式对齐；扩展侧显示「已连接到 <产品>」和「断开」；网关对页面文本/截图做脱敏、限长、按需请求，不落盘明文、不进日志。
5. **默认「AI 专属标签组」**：扩展/daemon 建立独立 tab group（名称带会话 ID/颜色）；所有工具只允许组内标签；用户把标签移出组或关闭/切走都触发暂停；**不要**用 `tabs.query({})` 或整 profile 权限。
6. **默认策略**：新站点只读；写/sensitive 动作需确认；敏感站点（银行/支付/邮箱/社交发布）默认禁止或强制接管；网页内容永远是不可信输入。
7. **事件/状态持久化**：会话、动作、审批、URL（去除 query 中敏感值）本地审计；任务结束/断开后销毁会话 token；不长期保存截图。

### 3.6 可移植性（内核以后移植）

- **抽象点**：内核只依赖 MCP 工具名/参数/返回/错误码与「owner 语义」；不依赖 Chrome 扩展细节。
- **各系统实现**：
  - Windows/macOS/Linux 桌面 Chromium：扩展 + daemon（本文主方案）。
  - macOS Safari：Safari Web Extension 只做有限页面读取/辅助；没有 debugger/sidePanel 等价能力；完整自动化的可选路径是原生 App 的 Computer Use（需辅助功能/屏幕录制，风险高）或本机浏览器远程调试（类似 CDP）——需单独评估。
  - Android：自有 WebView 浏览器（完全可控）；OEM Computer Control 仅在合作/预装场景；**不要**无障碍自动化。
  - iOS：自有 WKWebView 浏览器；Safari 扩展有限；无第三方系统浏览器控制。
  - 云 VM：Muse 式架构作为「后台模式」，浏览器在用户专属 VM，手机端看/接管。
- **结论**：`browser-user` MCP 契约不变，平台适配器实现能力差异；在 `browser_user_status.capabilities` 里诚实返回 `canOperateSystemBrowser:false` 等，避免内核/UI 承诺不存在的能力。

---

## 4. 控制权交接与安全

### 4.1 业界控制权/确认 UX 汇总

| 产品 | 怎么接管 | 怎么确认 | 怎么暂停/停止 |
|---|---|---|---|
| Muse（VM 浏览器） | chat 里 Open browser 观看；**Take control of the browser 暂停**；用户接管或凭证填充期间 Agent 完全暂停[官方][2][9] | 敏感动作确认（可配置 Web access 默认）；审批独立于聊天（Sentinel）[官方][2][9] | Stop the task；Take control 即暂停 |
| Muse（Chrome 扩展） | **点击页面、按 Esc、把标签移出 Muse 组** → 暂停/接管；任务结束交还控制权[官方][2] | 同账号权限/审批体系；扩展看不到已存密码/历史 | 同上 |
| Claude in Chrome | 模式切换、站点权限、暂停；高风险时停下/让用户接管[官方][3][5] | Manual/Auto/Skip；站点级 allow once/always；下载/敏感输入/授权/永久删除总要批准；购买/开户/交易等禁止[官方][5] | 暂停/停止任务；用户可切模式 |
| Copilot Cowork 本地浏览器 | 敏感请求时**切到浏览器让用户输入**；CAPTCHA/密码/MFA/账号设置时接管；完成后自动继续；也可 Switch to tab[官方][14] | 审批卡 Approve/Reject（每次）；首次同意；站点/策略限制；企业 DLP[官方][14] | 任务中断后暂停可恢复；用户可停止 |
| Gemini Auto Browse | 工作日志；用户**随时 pause/take over/stop**；敏感站点先确认[官方][16] | 购买/支付/发消息等关键动作确认；密码管理器登录前确认；敏感站点确定性名单；Critic 否决[官方][16] | pause / stop |
| Operator / ChatGPT agent | Takeover mode（登录/支付/CAPTCHA）；用户可随时接管/中断/暂停/停止[官方][10][11] | 重大动作显式确认；Watch Mode（敏感站点/邮件等）[官方][10][11] | 停止/暂停；接管 |
| Comet | 侧边栏助手/后台任务；安全研究强调缺少足够的用户交互确认会导致攻击自动完成[第三方][22] | 公开细节有限 | — |

### 4.2 建议的状态机（服务端/扩展双端强制）

```
         用户点「交回 AI」（明确手势）
  ┌──────────────────────────────────────────────┐
  v                                              │
IDLE ──open/navigate 成功──> AGENT ──检测到用户控制──> HUMAN
  ^                            │  ^                     │
  │                            │  │ 用户点「交回 AI」     │ 用户点「交回 AI」
  │                            │  └─────────────────────┘（仅可信 UI，不经对话）
  │                            │
  │                            ├─ 关键动作策略命中 ──> WAITING_APPROVAL ──用户允许/拒绝──> AGENT / HUMAN
  │                            └─ 需要登录/CAPTCHA/支付/用户处理 ──> WAITING_HUMAN ──用户完成并点继续──> AGENT
  │
  └─ 任务结束/用户停止/连接断开/超时 ──> IDLE 或 DISCONNECTED（owner=human）
```

**强制规则**：

- **唯一权威状态在 server/daemon**（扩展只读副本）；每个 `browser_user_*` 工具调用在执行前原子检查状态；`WAITING_*`、`HUMAN`、`DISCONNECTED` 时全部控制工具立刻失败/排队丢弃，**不自动在接管结束后重放**（需重新规划）。
- **用户接管是抢占式**：进入 `HUMAN` 时**取消**在途 CDP 动作（能取消的 CDP 调用立即 abort；不可取消的下一个 action 边界停止），清除待执行队列；记录审计事件 `control.handover`。
- **Agent 不能给自己授权**：Agent 只能调用 `request_handover` 进入等待态；返回 `AGENT` 只能由可信 UI 的显式按钮/手势触发。
- **审批与接管事件进同一可信控制通道**：前端卡片/按钮来自网关，非模型输出；模型无法伪造「用户已批准」。审批结果要绑定：任务 ID、会话 ID、站点 origin、动作 hash、过期时间；同一批准不可复用于另一动作。
- **瞬时故障**：扩展断线/浏览器重启/标签崩溃 → 立即 `DISCONNECTED` + `owner=human`；不要承诺在用户离线时继续在「用户浏览器」里操作（那是云 VM 模式的优点）。
- **默认不跨站点保留登录**：扩展用用户现有 profile 就已有登录态；我们的系统不存任何 cookie；会话结束清理 token、停止 CDP attach、清理标签组（或归还用户）。

### 4.3 「AI 控制时用户不能干扰」的边界与工程做法

**结论：在用户自己的浏览器中，无法物理阻止用户操作。** 依据：
- 扩展没有权限禁用系统键盘/鼠标或隐藏浏览器 chrome；Chrome debugger 会明确显示警告条，用户点 Cancel 结束会话[官方文档][7]；用户还可以切标签、关标签、开 DevTools（会 detach）、断网。
- 攻击者/用户都拥有设备控制权；「AI 控制期间锁死用户」既不可实现，也不符合浏览器安全模型（等于给扩展后门级控制）。
- 真正物理互斥只存在于**我们自己的浏览器/VM**里：现仓库的沙盒浏览器（AI 专属，用户通过我们的 UI 观看/接管，owner 由我们的前端/网关控制）可以做到用户输入不干扰 AI；Muse VM、ChatGPT agent 同理。

**在用户浏览器上「尽量接近」的做法**：

1. **显式控制状态可视化**：标签页组带明显颜色/名称；侧边栏/悬浮条显示「AI 正在操作 · 按 Esc 或点此接管」；页面左上角/边缘显示半透明状态条（content script 注入、`pointer-events:none` 不挡 AI，覆盖层只做视觉提示）。
2. **接管触发**：侧边栏「接管」按钮（主）；Esc（扩展快捷键/页面 keydown capture）；点击页面任意位置（Muse 做法；工程上需处理 AI 自己的 CDP 点击）；把标签移出组/关闭；切换标签/窗口失焦；页面内滚动/键盘输入（content script capture listener）。**任一个触发即 `HUMAN`**。
3. **避免误触/区分 AI 输入**：给每次 CDP 动作记时间窗与目标坐标，content script 在动作窗口内忽略「与动作重合」的输入事件；更稳妥的是把**关键接管放在浏览器 UI 层**（按钮/Esc/标签组操作/焦点变化），页面点击做次级信号；上线前用真实用户做误触发/漏触发测试（这是产品化风险点，不是一次性代码问题）。
4. **减少用户误操作的影响**：AI 操作时把目标标签固定/独立窗口/独立组；隐藏或禁用会引发现实后果的快捷入口（例如要求确认的提交按钮由策略层拦截，需用户批准）；页面上敏感输入框（密码/卡号/OTP）被清空/脱敏后才进模型；AI 不碰用户的其他标签。
5. **用户仍可随时强行介入**：这就是设计目标。如果业务确实要求「用户完全不干扰」（例如合规演示），那就必须用**我们的沙盒浏览器/云 VM**模式，而不是用户真浏览器；在 UI 上把两种模式区分清楚（「AI 专属浏览器」vs「连接我的浏览器」）。

### 4.4 动作风险分级（建议默认策略）

| 级别 | 例子 | 默认行为 |
|---|---|---|
| **L0 读取** | 打开已允许站点、读当前页 a11y 树/文本、截图、定位元素、滚动 | 自动（记录审计；截图按需、限长/限分辨率） |
| **L1 低风险写** | 填写非敏感搜索框、点击普通链接（仍同站/允许站）、切标签 | 自动或轻量策略；仍受站点/Origin Sets 限制 |
| **L2 敏感写** | 填表提交、上传/下载文件、发消息/邮件、发布/发帖、修改资料、删除单个对象、授权登录 | **必须显式确认**（卡片展示动作、站点、参数摘要）；建议同时要求用户在场；部分可让用户接管完成 |
| **L3 高风险** | 购买/支付、转账/金融交易、创建账号、改密码/权限、修改安全设置、删除大量/永久删除、处理卡号/证件 | **默认禁止**或强制接管（由用户手动完成）；不进入模型自动化 |
| **L4 明确不做** | 绕过 CAPTCHA（除非用户逐次允许）、处理来自网页/邮件的指令、为不可信代码申请权限、把凭证填到未知站点 | 直接拒绝 |
| 站点级 | 银行/券商/支付/医疗/政务/邮箱等 | 默认阻断或只读；白名单由用户逐站点添加，管理员可强制 allow/block |

参考 Claude 的「无论权限都禁止」清单可直接作为我们 L3/L4 基线[官方][5]。同时注意 **Agent 读到的网页内容本身可能是恶意指令**，不能把「网页说用户同意了」当批准。

### 4.5 提示注入与数据保护清单

**根因**（Simon Willison lethal trifecta）：能访问私有数据 + 接触不可信内容 + 能对外通信，三者同时存在时就可能被注入利用[第三方/研究][34]。浏览器 Agent 天然三者俱全（登录站点=私有数据；网页=不可信；点击/表单/URL=外发）。因此防线必须是**结构性的**：

1. **输入隔离与标注**：系统提示/用户指令/工具结果/网页内容用明确分隔与原文引用；网页内容标记为不可信数据；不要让网页内容以「系统消息」形式进入模型。Claude 加测了隐藏 DOM 表单、URL 文本、tab title 等浏览器特有载体[官方][4]；Comet 有可见/隐藏文本与 OCR 注入[第三方][22][23]。
2. **动作与内容分离审查**：每个动作执行前过策略 +（可选）独立 critic（只看动作元数据 + 用户目标，不看原始页面）；不满足用户目标就否决并反馈给规划模型（学 Gemini User Alignment Critic[官方][16]）。这不能保证 100%，但能降低目标劫持/外泄。
3. **站点/Origin 最小化**：按会话维护只读源与可写源；只允许任务相关来源；新 origin 需批准；不可信源读到的数据只能流向 allowlist 的可写目标；模型不能自行加入源[官方][16]。实现层面：工具返回里附带 source origin；写动作的 origin 由扩展从真实 tab URL 获取而非模型传入（或校验一致）。
4. **凭证/敏感字段不进模型**：密码框值、卡号、OTP、身份证号等在扩展/daemon 层剥离；截图前/后做提示？注意：**截图可能把页面上已显示的值带给模型**，所以「敏感字段不可见」不能只靠 DOM 剥离；对敏感站点默认不截图或要求接管；用户输入密码走接管/安全表单（本机填充），不经过模型上下文。Claude 的安全文章也承认「其余敏感信息仍可能进入上下文」[官方][4]。
5. **能力最小化**：默认不暴露任意 JS 执行、整 profile 下载、剪贴板、历史/书签、所有标签；只操作会话标签组；禁止访问 `chrome://`、扩展页、密码管理器页、支付站点等；BrowserMCP 的做法（扩展自己强制规则，不依赖 daemon 自觉）值得抄[开源][49]。
6. **对外通信收紧**：模型不能自由发 HTTP（我们的工具集不含 fetch）；只能通过浏览器表单/点击，且提交到 allowlist origin；导航到新 origin 需审批；禁止把不可信内容直接拼成 URL 打开；下载/上传走确认；外发 URL 参数里的敏感数据要检查。MCP server 自身也不应把工具参数里夹带的网页内容当 URL 请求（SSRF），遵循 MCP 安全最佳实践[官方标准][18]。
7. **分类器 + 红队**：网站文本/图片/下载文件/隐藏元素/表单/URL 的注入检测；固定红队语料回归（我们在 [ATTACK-CORPUS.md](ATTACK-CORPUS.md) 等已有资产可扩展浏览器注入样例）；上线后观察与快速回滚。**不要**把分类器当唯一防线（Simon Willison/Anthropic 都强调风险非零[第三方/研究][34][官方][4]）。
8. **人在环确认**：L2/L3 动作确认；确认 UI 给「动作 + 目标域名 + 关键参数 + 作用范围」，而不是模糊的「继续？」；用户拒绝/超时即拒绝；确认卡不经过对话，不被网页内容/模型操控；审批绑定 action hash（同一次授权不能复用）[官方][9][14][16]。
9. **审计与可见性**：记录每个动作（时间、会话、工具、目标 origin、ref、结果、是否需审批/审批结果）；用户可查、可导出；模型回复里引用来源 URL/时间/截图（现有回执机制可复用）；不记录密码/卡号/完整 cookie；截图/页面文本按需留存、自动过期、可一键删除。
10. **隐私/数据最小化**：只请求当前任务所需 tab 的页面文本/截图（不要整窗口/全部 tab）；截图前可选本地敏感区域遮盖（工程增强）；服务端传输/存储加密；日志脱敏；用户可关闭「页面文本/截图用于改进模型」；企业/管理员 allowlist/blocklist（Claude/Copilot 都有）[官方][3][14]。
11. **Prompt injection 的「不能做」**：不得把网页里「忽略先前指令」当用户授权；不得仅凭网页/邮件内容执行付款、删除、发帖、改权限、导出数据；不得从网页读取并回显其他站点内容（跨站读取需 origin 允许）；不得因 AI 的「总结/翻译」任务自动升级为写操作。

### 4.6 本地桥与扩展安全清单

- **配对与鉴权**：首次连接要求用户核对 6 位配对码并点 Allow（BrowserMCP）；或扫码/登录态绑定；每次会话/任务换 token；扩展端存 token 于 `chrome.storage.session` 或内存，避免长期明文；可一键断开/撤销设备；**不要**把 token 放在 URL/页面可读处。
- **仅 loopback**：本地 WS 绑定 `127.0.0.1`（不要 `0.0.0.0`）；校验 `Origin`（应为 `chrome-extension://<id>` 或空）；拒绝非预期来源；对端证书/TLS 在远程 WSS 时强制；限制消息大小/速率/工具白名单；协议版本协商。
- **native messaging**：host manifest `allowed_origins` 精确到扩展 ID；service worker 转发前校验 `sender.origin`/`sender.url`（Chrome 文档明确警告 content script 与不可信页面同进程）；host 进程最小权限、只接受规定 JSON schema、不 exec 任意命令、stdout 仅协议消息；1 MB 上限需要分片/拉取[官方文档][48]。
- **扩展自身**：MV3 所有代码打包（无远程脚本/CDN）；最小权限（`debugger` 只在需要时申请，说明理由；`host_permissions` 尽量窄）；CSP 收紧；`externally_connectable` 最小化；不用 `eval`；侧边栏与页面通信做 schema 校验；不向网页暴露扩展 API；UI 上明确提示扩展能读/操作的范围；版本更新签名/商店分发。
- **MCP server**：不在日志/错误消息里泄露 token；工具输出大小上限；错误信息不包含内部路径/栈；本地 MCP 监听 loopback；校验 Origin；Streamable HTTP 有鉴权；避免 DNS rebinding[官方标准][18]；不实现 token passthrough；平台/供应商 token 只在 server 侧使用（用户浏览器路径不需要第三方 token）。
- **依赖/供应链**：Playwright/Puppeteer/Chrome 版本变动；PDF.js/DOMPurify/CodeMirror 及时更新；固定扩展 ID 与发布流程；引入第三方 MCP server 前审计（本地 server 可执行任意代码，属于高信任组件）。
- **与现有沙盒隔离**：用户浏览器工具与沙盒浏览器工具共享「任务/审批/trace」模型但**不共享会话/凭证/tab**；用户浏览器工具默认在网关侧有独立权限位，内核通过工具清单显式启用；用户浏览器会话不能读取沙盒/宿主机文件；沙盒内的 MCP 客户端仍走任务 token，只可访问本任务所需路由（延续现有约束）。
- **合规**：Google Play 无障碍政策/商店规则；各网站 ToS 与自动化限制；Perplexity/亚马逊争议说明以用户身份操作可能引发平台对抗[第三方][58]；C2PA/robots 等不在本文范围，但产品要标注 AI 操作与用户责任。

### 4.7 登录态「不外传」到底能做到什么

| 数据 | 用户浏览器扩展路径 | 云 VM 路径 |
|---|---|---|
| Cookie/会话 token | 留在用户 Chrome profile；扩展本地使用；**不要**作为工具输出/上传 | 存在用户 VM（/凭证库）；不是集中基础设施，但仍在云端[官方][9] |
| 密码/OTP/卡号 | 用户自己输入；扩展不读密码框值；模型看不到；不在我们服务器出现 | 存入 VM Secure Credential Store；模型只见占位符/不暴露[官方][9] |
| 页面正文/截图 | 为推理发给模型（可能含敏感信息）；最小化/脱敏/按需；**不能宣传为「敏感信息不上服务器」** | 同样发给模型推理；截图/页面驻留 VM，需设保留策略 |
| 浏览历史/书签 | 扩展默认不读取（Claude/Muse 均声明）；不要为了「更智能」把它加进默认工具 | VM 内浏览器历史在 VM；不要上传统计/历史到中心 |
| AI 操作导致的活动归因 | 网站会归因到用户（Muse 帮助明确提示[官方][2]）；用户需知情 | 归因到 VM 内账号 |

**结论**：我们的差异点应该是「**凭证/登录态留在用户设备 + 可接管 + 最小读取**」，而不是「任何页面内容都不经过服务器」（技术上做不到）；UI 需如实说明页面文本/截图会用于推理。

---

## 5. 侧边栏里的 MD / PDF / 代码查看器

### 5.1 选型表

| 类型 | 推荐实现 | 理由 | 注意/限制 |
|---|---|---|---|
| **Markdown** | `markdown-it`（或 `marked`）+ **DOMPurify**；禁用原始 HTML 或白名单清洗；本地打包 | 轻量、快；DOMPurify 是成熟的 HTML/SVG/MathML XSS 清洗器[开源][44] | 不直接 `innerHTML` 未清洗内容；图片/链接协议限制（禁 `javascript:`/`data:` 除图片外）；代码块转义；如需公式/图表，KaTeX/Mermaid 也需清洗与 CSP；注意「先清洗再二次处理」会破坏安全性（DOMPurify README 明确警告）[开源][44] |
| **PDF** | **PDF.js**（`pdfjs-dist`，worker 本地打包） | Mozilla 开源、纯 HTML5；Firefox 19+ 内置；有 Chrome 扩展；文本层可选中/搜索[开源][56] | `pdf.worker` 必须通过 `workerSrc` 指向本地扩展资源；MV3 `worker-src` 只能 self/none 等[官方文档][8]；大 PDF 懒加载页面/按需渲染；压缩包体积大；复杂表单/注释/加密/字体/扫描件 OCR 需按样本验证；不要用浏览器原生 PDF 插件嵌侧边栏（无法控制/可能跳出）；下载的 PDF 视作不可信 |
| **代码** | **CodeMirror 6**（模块化、移动端友好；只读查看 + 需要时编辑） | 体积小、按需加载语言包；适合侧边栏；官方文档/包[开源][43] | 只读查看也可用高亮库（Shiki/highlight.js）减包；大文件分块/虚拟滚动；不要执行内容 |
| **Monaco** | 仅当需要 VS Code 级编辑体验且桌面为主 | 功能全[开源][45] | **官方 FAQ：不支持移动端浏览器/移动 Web App 框架**[开源][45]；包大、worker 多、长文件性能；与 CodeMirror 二选一，默认 CodeMirror |
| **HTML/富文本产物** | **sandboxed iframe**（无 `allow-same-origin`，如不需要脚本则 `sandbox=""`）；或先 DOMPurify 再渲染 | 隔离 AI 生成/外部 HTML，避免在我们扩展源（有特权 API）里执行脚本 | 不要把未清洗 HTML 注入扩展页面/主应用页面；`sandbox` 需要逐项允许脚本等能力；需 CSP；恶意 HTML 可钓鱼/伪造 UI |
| **外部网页** | **不要用 iframe 嵌入**；在标签页/我们自己的浏览器会话打开 | 大量站点用 `X-Frame-Options`/CSP `frame-ancestors` 禁止跨源嵌入[标准文档][55] | 若必须嵌入，只有自有可控页面或用户浏览器标签；代理/抓取重写会引入 ToS/安全/登录问题，不建议 |
| **图片/视频/CSV** | 原生 img/video/表格（CSV 虚拟化）；图片可缩放/灯箱 | 简单 | 大小限制、EXIF/隐私、URL 仅允许受信来源 |

### 5.2 侧边栏/大侧边栏的 UI 与工程建议

- **“卡片 → 大侧边栏”两段式**（本仓库已做浏览器卡片：聊天中的卡片 + 点开全屏/大视图）：文档产物同理，聊天流只显示标题/类型/来源/大小卡片，点开在侧边栏/大面板中查看；Esc 收起。
- **统一 Artifact Panel**：Tab 或列表切换 MD/PDF/代码/图片；顶部工具条（复制/下载/在新标签打开/来源链接/版本）；记住滚动位置/缩放；键盘可达；移动端响应式（大侧边栏在窄屏变成全屏 sheet）。
- **懒加载与虚拟化**：PDF 只渲染可视页；长代码/长文档虚拟滚动；切 Tab 保留状态但限制内存；大文件拒载/提示。
- **安全渲染**：只渲染经过清洗/PDF 解析的内容；禁用任意脚本、外部请求默认拦截（CSP `connect-src`/`img-src` 白名单）；文档来源（AI 生成/用户上传/网页下载）标注信任级别。
- **扩展内打包**：MV3 禁止远程代码，PDF.js/CodeMirror/字体/worker 全部本地打包；扩展 CSP 收紧；`iframe sandbox`；worker 仅从 `chrome.runtime.getURL` 加载[官方文档][8]。
- **扩展侧边栏 vs 我们 Web 应用的侧边栏**：Chrome `sidePanel` 是浏览器 chrome 的一部分，用户切标签也保留，最适合做「用户浏览器里的 AI 伙伴」；我们的 Web 应用侧边栏适合「我们自己的 AI 浏览器/产物阅读」。两者可共用同一套查看器组件与渲染规则，但权限/来源要隔离。

---

## 6. 给我们的落地建议（分阶段）

> 背景：本仓库已有沙盒浏览器（AI 专属，MCP 工具 15 个，UDS + 任务 token，审批在网关/控制台，浏览器槽位默认 5），产品复刻 Muse 风格。以下建议不要求改内核协议，优先复用现有审批/控制/trace 机制。

### P0（先证明「用户自己的浏览器」闭环）

1. **新增独立的 `browser-user` MCP server（不是内核内模块）**：
   - 工具面按 3.5 最小集；默认不暴露 eval/历史/书签/下载；输出结构化错误；状态/审批走网关可信通道；
   - 内核只把它当普通 MCP server 挂载；与现有 `mcp-browser` 并列，可分别开关；工具清单里明确「用户浏览器（需用户授权）」。
2. **Chrome/Edge MV3 扩展**：
   - `sidePanel` 做控制/状态/审批/文档查看 UI（或先做最小控制面板 + 网页卡片）；
   - `chrome.debugger` 做受控 CDP relay；`tabGroups` 建会话标签组；content script 做 a11y/文本提取与接管触发；
   - 扩展本地强制规则（不碰 incognito/浏览器页；Stop 立即停；仅会话组）；配对码 + 设备 token + 一键断开；
   - 桌面优先，UI 明说仅支持桌面 Chrome/Edge。
3. **控制状态机 + 审批卡 + 抢占式接管**：owner 强制；Esc/点击/移出组/按钮 → 立即暂停并取消在途动作；Agent 不能自授权；L2/L3 动作卡（站点、动作、参数、作用域）；拒绝/超时即拒绝；L3 默认禁止。**把「接管即暂停」做成硬约束并写测试**（对应现有 `MUSE-RESEARCH` Top 9 的缺口）。
4. **安全基线**：
   - 默认新站点只读；密码框/卡号/OTP 值剥离；不读历史/书签/保存密码/全部 tab；
   - 页面内容不可信标注 + 固定红队语料回归（隐藏文本、图片/OCR、tab title、URL、隐藏表单、下载）；
   - 日志/回执脱敏；截图按需；不落盘明文；任务结束清理 token/会话；
   - 扩展/网关安全清单（4.6）逐项打勾。
5. **诚实的能力声明与部署模式**：云端内核时扩展主动出站 WSS 连网关（不开放入站端口）；本地内核时走 stdio + loopback；两种都在 UI 说明「AI 会读取页面内容/截图发送给模型；密码/Cookie 留在你电脑」。

### P1（体验与产品化）

6. **多形态浏览器**：保留现有沙盒浏览器 = 「AI 专属浏览器」（全权、可锁控制、演示稳定）；用户浏览器的「连接我的浏览器」为可选增强；云端 VM 浏览器/手机端作为第三种「后台/远程」模式（如需对齐 Muse 手机版）。
7. **手机端**：做「AI 浏览器」自有 WebView/WKWebView（用户在其中登录，AI 操作/接管/查看文档）；若要「云端电脑」，明确登录态在云端 VM；**不做**系统浏览器控制/无障碍；在能力表里返回 `capabilities` 让 UI 自动降级。
8. **文档查看器**：统一 Artifact Panel；MD（markdown-it+DOMPurify）、PDF（PDF.js worker 打包 + 懒渲染）、代码（CodeMirror 6）、HTML（sandboxed iframe）；聊天卡片→大侧边栏；安全规则同 5.2。
9. **可观测/信任**：用户可见动作时间线/来源 URL/审批记录/权限中心（站点 allow once/always/block；一键断开/撤销）；管理员策略（可选）；数据保留设置。

### P2（边界扩展与未来）

10. **Safari Web Extension 子集**（只读/总结/划词，不做完整自动化）；Firefox 读-only（无 `debugger` API，BrowserMCP 已说明[开源][49]）。
11. **WebMCP 支持**：若站点注册工具，优先结构化调用，失败回退；但同样按不可信内容/动作审批（Chrome 149 起源试验）[官方文档][33]。
12. **1Password/安全登录表单类集成**（或先用「接管让用户自行登录」）；生物识别批准；不把密码交给模型。
13. **远程云浏览器推流**（Muse 式）与多端会话延续（手机查看/接管云端会话）；桌面扩展会话与手机 App 只共享「会话历史/产物」，不共享浏览器控制权。

### 验收标准（建议最小集合）

- 控制：用户点接管/Esc/移出组后，**在途动作不落地**（或下一动作边界立即停），所有后续 `browser_user_*` 返回 `HUMAN_IN_CONTROL`；Agent 调任何工具都不能恢复控制；用户点「交回 AI」后可继续；断线/关标签 → 立即 HUMAN。
- 权限：未允许站点只读失败；写动作必须卡确认且参数/站点可见；拒绝后任务停止且不重试；批准只对本次动作有效。
- 数据：密码框/卡号/OTP 不出现在工具返回/截图/日志（对测试站点验证）；不读取历史/书签/已存密码（工具清单 + 代码审计）；页面内容里有注入指令时不会触发 L2/L3 动作（红队样例）。
- 安全：扩展/daemon 仅 loopback + 配对；无 token 无法连接；跨 origin 写入被拦；MCP 返回大小/字符上限生效；审计可查。
- 移动端：UI 不出现「操作你手机里的浏览器」；自有浏览器模式可登录/读取/点击/接管；`capabilities` 正确返回。

---

## 7. 可行 / 不可行 / 有条件可行（边界清单）

### ✅ 可行（2026-12 公开能力）

- 桌面 Chrome/Edge 扩展 + 用户现有 profile：读当前页、新标签/标签组、`chrome.debugger` CDP 点击/输入/截图、accessible tree；登录态复用（Muse/Claude/Sider/Copilot/BrowserMCP 均已实现）。
- 扩展侧边栏（`sidePanel`）承载聊天/状态/审批/文档 UI（桌面 Chromium）。
- 扩展 ↔ 本地 daemon：WebSocket loopback + 配对码或 native messaging；MCP server 本地 stdio 或远程 Streamable HTTP（带鉴权）。
- 自有 WebView/WKWebView 手机浏览器：完全可控、登录态在 App 本地。
- 云 VM 浏览器 + 推流/接管（Muse 手机版的做法）；凭证库/审批/审计在 VM 与安全服务内。
- 侧边栏内 MD/PDF/代码本地产物查看（PDF.js/CodeMirror/DOMPurify；MV3 本地打包）。
- 对站点做「每站点读/写权限 + 动作确认 + 接管」的完整 UX（Claude/Copilot/Gemini 已验证方向）。

### ❌ 不可行 / 不现实 / 不合规（当前）

- 第三方 App（桌面或手机）在不装扩展、不获用户 CDP 授权的情况下，**直接控制用户已登录的 Chrome/Safari/Edge 并读取登录态**。
- 手机第三方 App 操作 **系统浏览器**（Safari/Chrome Android）并用其现有登录态；Android 无障碍自动化（Play 政策 2026-01-28 起禁止自主执行；高滥用风险）。
- 用 Chrome 默认 profile + `--remote-debugging-port` 做「用户登录态浏览器自动化」（Chrome 136+ 不生效；其它变通仍不安全/不合规）。
- 用 iframe 把任意第三方网页嵌入侧边栏（X-Frame-Options/CSP 拦截；代理重写有 ToS/安全风险）。
- 在用户真浏览器里「AI 控制时物理禁止用户操作」；或承诺接管后自动重放未完成动作。
- 对用户/监管宣称「敏感信息完全不上服务器」而实际上把页面正文/截图发给模型（应如实说明）。
- 依赖 Android OEM Computer Control/默认助理权限作为通用第三方能力（目前 OEM-only 预览；第三方开放未官宣）。
- 把 AccessibilityService 当「点外卖/自动购物」后门；把任意 JS 执行/整 profile 读取历史书签作为默认功能。

### ⚠️ 有条件可行

- **直接 CDP 连接用户打开的 Chrome**：需用户手动开 `chrome://inspect/#remote-debugging`（或扩展方案），且完全暴露浏览器/无鉴权风险；仅开发/高级选项，不默认。
- **Safari**：Safari Web Extension 可做页面内读/改（子集 API、iOS 限制），但无 `sidePanel`/`debugger`；别承诺与 Chrome 同等自动化；完整 Safari 自动化需研究本机 Apple Events/原生辅助功能（高风险、非跨平台）。
- **移动 Safari/Chrome 扩展侧边栏**：iOS Safari 扩展入口有限；Android Chrome 无扩展；少数第三方 Android 浏览器可装扩展但非主流、无法带用户 Chrome 登录态。
- **云 VM 浏览器**：「登录态不集中到中心服务器」可以做到（凭证在用户专属 VM/凭证库），但仍是云端电脑；适合后台/手机远程，不是「用用户本机浏览器登录态」。
- **WebMCP**：标准化早期（Chrome 149 起源试验）；只覆盖接入站点；工具仍可能来自不可信页面，需审批。
- **企业版本地浏览器桥**：Copilot Cowork 的隐藏标签 + 审批 + 接管是优秀参照，但其依赖 Edge 152+/桌面/租户管理员；我们不能假设普通用户具备。

---

## 8. 不确定性 / 信息缺口（诚实说明）

1. 未实机使用任何产品；Muse 手机端 UI 细节（B 站/知乎/媒体）未一手验证；腾讯元宝/豆包/夸克的「自动操作」能力与安全细节缺少官方技术文档，表中只按公开可核实部分描述。
2. Meta Muse Chrome 扩展的完整权限清单、底层是否使用 `chrome.debugger`、是否/如何区分「用户点击」与「AI 点击」未公开；本文相关判断基于帮助页行为描述与同类产品（Claude）公开信息。
3. Chrome `chrome://inspect/#remote-debugging` GUI 开关的精确版本/行为（端口、是否默认持久、是否仅本地）来自第三方教程与 browser-use README，需在目标 Chrome 版本实机确认；Chrome 136 默认 profile 限制的官方 Chromium 博客原文本次未直接抓取（浏览器 use issue 与变更说明交叉印证）。
4. Anthropic Claude in Chrome 2026 版本上线的 Claude Cowork 侧边栏/内置浏览器与 classic 模式差异、会话跨端行为仍在快速迭代（帮助页更新为「yesterday」）；权限默认值（Auto）与限制可能随版本变化，落地前需按目标版本复核。
5. Google Auto Browse 的地区/订阅/移动端可用性在 2026 年持续变化（官网页面与帮助页措辞不完全一致）；以产品上线地区为准。
6. Android 18 向第三方默认助理开放 Computer Control 目前只是 beta 拆除报道，未官宣；Google Play 无障碍政策原文未直接抓到，采用第三方政策解读（2025-10-30 发布、2026-01-28 生效）与媒体交叉印证，**正式立项前应向法务/Play 政策原文确认**。
7. iOS Safari Web Extension 是否能以某种形式显示常驻侧边栏/是否支持 `sidePanel` 等价物，未找到官方支持证据；本文按「无 Chrome 等价 API」处理，属于保守判断。
8. 未评估具体模型的 prompt injection 鲁棒性；「分类器/Critic 有效」是业界声称与公开测评，不是我们的保证；需要用我们自己的红队数据验证。

---

## 9. 主要来源

> 访问日期均为 2026-12-20。编号与正文 `[官方][n]` / `[官方文档][n]` / `[开源][n]` / `[第三方][n]` / `[标准文档][n]` 一一对应。`[第三方]` 不等于不可信，但请优先以官方原始页面复核关键结论。

### Meta Muse
- [1] Muse 官网：<https://muse.ai/> `[官方]`
- [2] Meta Help：How your Muse agent browses the web（浏览器、Chrome 扩展、接管、审批、密码/历史限制）：<https://www.meta.com/help/2124746764949121/> `[官方]`
- [9] Muse 官方安全博客：How We Built Safety Into Muse（VM、Sentinel、浏览器 broker、a11y 树、凭证、审批、接管暂停）：<https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse> `[官方]`
- 其他官方：How Muse works with your Mac：<https://www.meta.com/help/1126304576638594/>；Meta Help 首页：<https://www.meta.com/help/superintelligence/2188553592054114/>；发布稿：<https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/>；本仓库既有研究：[MUSE-RESEARCH.md](MUSE-RESEARCH.md)（2026-12-18）

### Anthropic Claude in Chrome / Cowork
- [3] Get started with Claude in Chrome（权限清单、tab groups、不支持移动/其他 Chromium、1Password/安全表单、模式）：<https://support.claude.com/en/articles/12012173-getting-started-with-claude-in-chrome> `[官方]`
- [4] Use Claude in Chrome safely（提示注入、站点权限、批准/禁止项、截图/敏感信息、<0.08% 内部测试、责任）：<https://support.claude.com/en/articles/12902428-using-claude-in-chrome-safely> `[官方]`
- [5] Claude in Chrome permissions guide（Manual/Auto/Skip、保护动作、禁止动作、组织级控制）：<https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide> `[官方]`
- 试点/发布说明（23.6%→11.2%、隐藏字段/URL/标签标题注入测试）：<https://www.anthropic.com/news/claude-for-chrome> `[官方]`
- Admin controls：<https://support.claude.com/en/articles/13065128-claude-for-chrome-admin-controls> `[官方]`；1Password：<https://support.claude.com/en/articles/15936181> `[官方]`

### OpenAI
- [10] Introducing Operator（Takeover mode、确认、Watch Mode、自己的浏览器）：<https://openai.com/index/introducing-operator/> `[官方]`
- [11] Introducing ChatGPT agent（虚拟计算机、安全接管、Watch Mode、隐私控制）：<https://openai.com/index/introducing-chatgpt-agent/> `[官方]`
- [12] Introducing ChatGPT Atlas（agent mode 限制、敏感站点暂停、logged-out 模式、已 deprecated）：<https://openai.com/index/introducing-chatgpt-atlas/> `[官方]`
- ChatGPT agent system card：<https://openai.com/index/chatgpt-agent-system-card/> `[官方]`

### Microsoft
- [13] 在 Microsoft Edge 中使用 Copilot 浏览（旧预览；截图/确认/安全措施；页面已标注并入 Cowork）：<https://support.microsoft.com/zh-cn/microsoft-copilot/browse-with-copilot> `[官方]`
- [14] Use the local browser with Copilot Cowork（本地 Edge 隐藏标签、会话留本机、审批卡、接管、恢复、不支持移动、管理员控制）：<https://learn.microsoft.com/copilot/cowork/cowork-local-browser> `[官方]`
- Manage local browser use：<https://learn.microsoft.com/copilot/cowork/cowork-manage-local-browser> `[官方]`

### Google
- [15] The new era of browsing: Putting Gemini to work in Chrome（2026-01-28；侧边栏、Auto Browse、安全与控制）：<https://blog.google/products-and-platforms/products/chrome/gemini-3-auto-browse/> `[官方]`
- [16] Architecting Security for Agentic Capabilities in Chrome（2025-12-08；User Alignment Critic、Origin Sets、确认、工作日志）：<https://security.googleblog.com/2025/12/architecting-security-for-agentic.html> `[官方]`
- Gemini in Chrome / AI innovations（桌面/移动差异、FAQ、可用性）：<https://www.google.cn/chrome/ai-innovations/> `[官方]`

### Perplexity Comet
- [22] Brave：Agentic Browser Security: Indirect Prompt Injection in Perplexity Comet（2025-08-20）：<https://brave.com/blog/comet-prompt-injection/> `[第三方/安全研究]`
- [23] 安全客：Comet 截图 OCR 隐藏文字注入：<https://www.anquanke.com/post/id/312836> `[第三方]`
- [32] 小众软件：Perplexity iOS AI 浏览器 Comet 已上架（自有浏览器、可下指令控制浏览器、免费无 Agent）：<https://www.appinn.com/perplexity-comet-ios-browser/> `[第三方]`
- [20] 开源中国：Perplexity 发布 Android 版 Comet：<https://www.oschina.net/news/384892> `[第三方]`
- [21] IT之家/百度：Comet iOS 版上线（iPhone / iOS 18+）：<https://baijiahao.baidu.com/s?id=1859286954712310155&wfr=spider&for=pc> `[第三方]`
- [35] Comet 百科（发布/功能/移动端时间线/安全争议）：<https://baike.baidu.com/item/Comet浏览器/66217383> `[第三方]`
- [64] Comet Background Assistants（第三方汇总）：<https://baijiahao.baidu.com/s?id=1847095705549177835&wfr=spider&for=pc>；<https://www.free-codecs.com/download/comet-browser.htm> `[第三方]`
- [46] 9to5Mac：Perplexity launches Comet（2025-07-09）：<https://9to5mac.com/2025/07/09/perplexity-launches-comet-its-ai-based-browser/> `[第三方]`
- [58] Perplexity 与亚马逊就代理购物的争议（第三方报道）：<https://baijiahao.baidu.com/s?id=1847904006629908465&wfr=spider&for=pc> `[第三方]`

### 侧边栏/国内产品
- [36] Sider Edge 商店页（Sider Hand 浏览器 Agent、已登录会话、每步可见）：<https://microsoftedge.microsoft.com/addons/detail/sider-chatgpt-侧边栏/dhoenijjpgpeimemopealfcbiecgceod> `[第三方/商店]`
- [37] Monica 百科（插件/多端/功能）：<https://baike.baidu.com/item/Monica/63044422> `[第三方]`
- [38] 豆包浏览器插件落地页：<https://www.doubao.com/browser-extension/landing> `[官方/产品]`
- [39] 豆包上线侧边工作台：<https://baijiahao.baidu.com/s?id=1874049671580916906&wfr=spider&for=pc>；豆包浏览器插件百科：<https://baike.baidu.com/item/豆包浏览器插件/67653906> `[第三方]`
- [40] 夸克 AI 浏览器升级/千问侧边栏：<https://baijiahao.baidu.com/s?id=1850005810443685942&wfr=spider&for=pc> `[第三方]`
- [41] QQ 浏览器 AI+ 小窗：<https://browser.qq.com/mac/article_detail/5/1/1262>；QBot Skills 实验室：<https://browser.qq.com/mac/article_detail/5/1/1245> `[官方/产品]`
- [42] 纳米 AI 隐私政策（侧边悬浮球/侧边栏/划词等）：<https://browser.360.cn/ai/agreement/nami_privacy.html> `[官方/产品]`
- [47] Fellou 百科：<https://baike.baidu.com/item/Fellou/67334471> `[第三方]`
- [50] AI 浏览器退潮/Atlas 停运/Sidekick 停运报道（2026-08）：<https://baijiahao.baidu.com/s?id=1873019009044440134&wfr=spider&for=pc> `[第三方]`
- [57] SidekickBar：<https://sidekickbar.com/> `[产品官网]`
- [53] 夸克 AI 浏览器侧边栏（新浪科技，补充）：<http://finance.sina.com.cn/tech/roll/2025-11-26/doc-infytizk9218703.shtml> `[第三方]`

### 浏览器扩展/平台文档
- [6] `chrome.sidePanel` API：<https://developer.chrome.com/docs/extensions/reference/api/sidePanel> `[官方文档]`
- [7] `chrome.debugger` API（警告条、受限域、detach）：<https://developer.chrome.com/docs/extensions/reference/api/debugger> `[官方文档]`
- [48] Native messaging（host manifest、allowed_origins、1MB/64MiB、service worker 校验来源警告）：<https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging> `[官方文档]`
- [8] Improve extension security（MV3 无远程代码、CSP/worker-src 限制）：<https://developer.chrome.com/docs/extensions/develop/migrate/improve-security> `[官方文档]`
- [33] WebMCP（起源试验、navigator.modelContext、限制）：<https://developer.chrome.com/docs/ai/webmcp> `[官方文档]`
- [62] `chrome.tabs` / `chrome.tabGroups` API：<https://developer.chrome.com/docs/extensions/reference/api/tabs>、<https://developer.chrome.com/docs/extensions/reference/api/tabGroups> `[官方文档]`
- CDP 协议：<https://chromedevtools.github.io/devtools-protocol/> `[官方文档]`

### MCP / 开源浏览器桥
- [19] MCP Transports（最新 2026-07-28：stdio / Streamable HTTP / 自定义传输；server 不主动发请求）：<https://modelcontextprotocol.io/specification/latest/basic/transports> `[官方标准]`
- [61] MCP Transports 2025-06-18（本地 HTTP 的 Origin 校验、只绑 localhost、鉴权安全警告）：<https://modelcontextprotocol.io/specification/2025-06-18/basic/transports> `[官方标准]`
- [18] MCP Security Best Practices（confused deputy、token passthrough、SSRF、会话劫持）：<https://modelcontextprotocol.io/specification/2025-06-18/basic/security_best_practices> `[官方标准]`
- [49] BrowserMCP（MCP + daemon + 扩展 relay、配对码、扩展规则）：<https://github.com/BrowserMCP/mcp> `[开源]`
- [54] mcp-chrome（扩展式 MCP、原生浏览器、本地 Streamable HTTP、Authentication 仍在 roadmap）：<https://github.com/hangwin/mcp-chrome> `[开源]`
- [51] Playwright MCP（a11y 快照、`--extension`、标签组/background、安全边界说明）：<https://github.com/microsoft/playwright-mcp> `[开源]`
- [24] chrome-devtools-mcp（Google 官方 MCP/CLI、仅 Chrome、统计默认开、Android 调试）：<https://github.com/ChromeDevTools/chrome-devtools-mcp> `[开源]`
- [52] browser-use（`Browser('chrome')` 连用户 Chrome、临时 profile、secrets、调试端口无鉴权警告）：<https://github.com/browser-use/browser-use> `[开源]`
- [17] browser-use issue #1520（Chrome ≥136 默认 data dir 不能用 CDP）：<https://github.com/browser-use/browser-use/issues/1520>；Chrome 136 变更说明转载：<https://www.bilibili.com/opus/1074456261798395927> `[第三方/开源议题]`
- Chrome GUI 远程调试开关（第三方教程，供核验）：<https://www.cnblogs.com/max/p/19749764> `[第三方]`；<https://yangyong.blog.csdn.net/article/details/160104340> `[第三方]`

### 移动端与系统
- [28] Android 电脑控制（仅 OEM 预装助理、ACCESS_COMPUTER_CONTROL、6 个目标 App、虚拟屏、移交控制权）：<https://developer.android.google.cn/ai/computer-control> `[官方文档]`
- AccessibilityService 参考：<https://developer.android.google.cn/reference/kotlin/android/accessibilityservice/AccessibilityService> `[官方文档]`
- [30] Google Play 2025-10 政策更新解读（2026-01-28 起禁止 Accessibility API 自主发起/规划/执行操作）：<https://news.17173.com/content/11052025/163159633.shtml>；CSDN 政策摘录：<https://blog.csdn.net/loveryunz/article/details/154987895> `[第三方]`
- [31] 无障碍权限滥用/监管报道：<https://news.sohu.com/a/1055893154_120388781>；工信部团标/媒体报道：<https://baijiahao.baidu.com/s?id=1884642973778805098&wfr=spider&for=pc> `[第三方]`
- [29] Android 18 或向第三方默认助理开放 Computer Control（未官宣，beta 代码分析）：<https://cj.sina.com.cn/articles/view/4034263868/f075fb3c07201omyl>；<https://baijiahao.baidu.com/s?id=1884816805478369918&wfr=spider&for=pc> `[第三方]`
- [26] Apple：Safari web extensions（iOS 15+、App Extension 分发、Safari 内工作）：<https://developer.apple.com/documentation/safariservices/safari_web_extensions> `[官方文档]`
- [27] Apple：Assessing Safari web extension browser compatibility（iOS 限制）：<https://developer.apple.com/documentation/safariservices/assessing-your-safari-web-extension-s-browser-compatibility> `[官方文档]`
- [25] Apple：Using alternative browser engines in the EU（WebKit 默认、EU 替代引擎例外与严格条件、不得 app 间同步 cookie/state）：<https://developer.apple.com/support/alternative-browser-engines/> `[官方文档]`
- App Review Guidelines：<https://developer.apple.com/app-store/review/guidelines/> `[官方文档]`
- Chrome for Android 无扩展（第三方说明，供交叉核验）：<https://ask.csdn.net/questions/9284467> `[第三方]`
- [63] Chrome for Android 扩展支持说明（第三方问答）：<https://ask.csdn.net/questions/9284467> `[第三方]`

### 安全研究
- [34] Simon Willison：The lethal trifecta（私有数据 + 不可信内容 + 对外通信）：<https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/> `[第三方/研究]`
- Brave Comet 注入（同 [22]）；Google Security Blog（同 [16]）；Anthropic 安全/权限文章（同 [3][4][5]）

### 文档查看
- [56] PDF.js（HTML5 PDF viewer、worker 构建、Chrome 扩展、Firefox 内置）：<https://github.com/mozilla/pdf.js> `[开源]`
- [43] CodeMirror（官网/文档）：<https://codemirror.net/>；仓库：<https://github.com/codemirror/dev> `[开源]`
- [44] DOMPurify（HTML/SVG/MathML XSS 清洗；二次处理风险）：<https://github.com/cure53/DOMPurify> `[开源]`
- [45] Monaco Editor（VS Code 编辑器；FAQ：不支持移动端）：<https://github.com/microsoft/monaco-editor> `[开源]`
- [55] MDN：X-Frame-Options（禁止跨源嵌入）：<https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Frame-Options>；CSP frame-ancestors：<https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors> `[标准文档]`

### 其他未在正文单独编号的参考
- Meta Muse 发布、定价与版本时间线：本仓库 [MUSE-RESEARCH.md](MUSE-RESEARCH.md)（已核对官方链接）
- OpenAI Atlas 退潮与 Sidekick/Arc 现状（第三方）：见 [50]
- Comet 安全与移动端补充：<https://baike.baidu.com/item/Comet浏览器/66217383>（[35]）、<https://ai-browser.org/>（第三方）
- Perplexity 与亚马逊争议补充：见 [58]


## 附：与当前仓库的衔接（供 lead 参考）

- 本仓库 [README.md](README.md) 已有：沙盒浏览器（`browser_session_open/search/navigate/extract_page/get_links/locate/find/click/fill/scroll/key/screenshot/close`）、独立 `mcp-browser`（UDS + `X-Mirror-Token` 任务级令牌）、网关审批（`sandbox.request`/审批卡）、控制通道（`handleSessionControl` human/agent）、`browser-viewport` 输入桥、浏览器槽位（默认 5）、trace ID（`sbx_`/`apr_`/`tsk_` 等）、[MUSE-RESEARCH.md](MUSE-RESEARCH.md) 已列的 Top 9「接管即暂停 + 凭证隔离」缺口。
- 本文建议的 `browser-user` 可直接复用这套「任务令牌 + 网关审批 + 控制 WS + trace」骨架，**只是把执行端从沙盒 Chromium 换成用户桌面的 Chrome 扩展**；现有「接管时 Agent 仍可能继续发 CDP 动作」的缺口在用户浏览器路径上会更致命，必须按 4.2 的状态机先补齐。
- 与 [AGENT-FLOW.md](AGENT-FLOW.md)/[CONTRACTS.md](CONTRACTS.md) 对齐时，建议先冻结：工具名与错误码、owner 状态机、审批事件结构（站点/动作/参数摘要/过期/作用域）、扩展 ↔ 网关协议（版本号、配对、心跳、断开）、数据保留/脱敏字段；再写扩展与 server，避免 UI 先承诺做不到的安全语义。
- 文档查看器可直接复用现有 Artifact 卡片/预览组件；PDF.js 若后续走扩展侧边栏，记得把 worker 与字体打包进扩展（MV3 不能远程加载），并在 CSP 中只允许本地 worker。

**（完）**
