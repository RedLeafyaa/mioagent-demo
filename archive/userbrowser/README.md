# UserBrowser 原型 — 操作「用户自己的浏览器」的侧边栏 + MCP 桥

> **已归档（v101）**：浏览器控制侧边栏不做了；本原型保留研究价值，归档说明见 [../README.md](../README.md)。
>
> **状态：原型（v97）。** 离线端到端测试（假扩展）通过；**真实 Chrome 扩展加载、真实页面操作与截图尚待人工验证**（清单见文末与 [DESIGN.md](DESIGN.md)）。
> 设计、安全边界、控制权状态机与移植说明见 [DESIGN.md](DESIGN.md)。

让 AI 通过 MCP 工具操作用户**自己的**浏览器：读页面文本/DOM/无障碍树、点击、输入、滚动、截图、打开/导航标签页；**登录态（cookie/密码）留在用户浏览器里**，不复制、不上传；**控制权交接**：只有用户在侧边栏点按钮才能把控制权交给 AI，用户接管后 AI 工具立即返回 `USER_CONTROLLING`；AI 控制时页面显示「AI 控制中 · 点此接管」遮罩并屏蔽页面输入。侧边栏还能在本地预览 Markdown / PDF / 代码文件。

**不嵌进内核**：所有代码在 `archive/userbrowser/` 内，零 npm 依赖、不 import `mirror-gateway/**`、`dsh-standalone/**`、`web/**`，作为独立 MCP stdio server 配置即可。

```
DSH agent → MCP stdio → archive/userbrowser/server.js → HTTP(127.0.0.1:8798) → archive/userbrowser/bridge.js
                                                       ↑ WebSocket /ws
                                              浏览器扩展 (MV3) background ⇄ sidepanel ⇄ content
                                                       ↓ chrome.scripting / chrome.debugger
                                                 用户自己的浏览器标签页（登录态在这里）
```

## 目录

| 文件 | 作用 |
|---|---|
| `archive/userbrowser/server.js` | MCP stdio 服务器（JSON-RPC 2.0）：9 个 `userbrowser_*` 工具、错误信封、不可信内容围栏、参数校验 |
| `archive/userbrowser/bridge.js` | 本地桥（零依赖，手写 WebSocket 帧编解码）：扩展连接/控制权状态/命令转发/超时/审计环 |
| `archive/userbrowser/extension/` | MV3 扩展：`manifest.json`、`background.js`（连接 bridge + 执行命令）、`content.js`（遮罩 + 输入屏蔽）、`sidepanel.html/css/js`（控制权切换、标签页操作、文档预览） |
| `archive/userbrowser/package.json` | `type: module`、`npm run check` 语法检查 |
| `archive/userbrowser/DESIGN.md` | 架构、工具清单、控制权状态机、安全、集成、移植说明 |
| `.lead-chrome-test/v97-userbrowser-test.mjs` | 离线端到端测试（bridge + 假扩展 + 真 MCP stdio 子进程，零依赖） |

## 快速开始

前置：Node.js ≥ 22（bridge/server 只用内置模块；假扩展测试用 Node 内置 `WebSocket`）、Chrome/Chromium ≥ 116（MV3 sidePanel + WebSocket 保活）。

### 1. 启动本地 bridge

```bash
cd <仓库根>
node archive/userbrowser/bridge.js
# [bridge] userbrowser-bridge v0.1.0 listening http://127.0.0.1:8798 (ws: /ws, no token)
```

可选环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `USERBROWSER_BRIDGE_HOST` | `127.0.0.1` | 只绑定回环，不要改成 `0.0.0.0` |
| `USERBROWSER_BRIDGE_PORT` | `8798` | 端口；`0` 表示自动选空闲端口并打印 |
| `USERBROWSER_BRIDGE_TOKEN` | 空 | 设置后：扩展 WS 必须带 `?token=...`，MCP/HTTP 必须带 `x-userbrowser-token` |
| `USERBROWSER_TIMEOUT_MS` | `15000` | 直接调用 `/command` 且未传 `timeoutMs` 时的默认超时 |

冒烟检查：

```bash
curl -s http://127.0.0.1:8798/health          # {"ok":true,"name":"userbrowser-bridge",...}
curl -s http://127.0.0.1:8798/status          # 未设 token 时；connected/control/activeTab/...
# 设了 token：curl -s -H "x-userbrowser-token: $TOKEN" http://127.0.0.1:8798/status
```

### 2. 加载扩展

1. Chrome 打开 `chrome://extensions`，开启右上角「开发者模式」。
2. 点「加载已解压的扩展程序」，选择 `<仓库根>/archive/userbrowser/extension/`。
3. 把扩展固定到工具栏；点击图标打开侧边栏（或右键图标 → 在侧边栏中打开）。**侧边栏是唯一能把控制权交给 AI 的地方。**
4. 侧边栏里：
   - 未设 token 时默认地址 `ws://127.0.0.1:8798/ws` 即可；设了 token 就在「Bridge 设置（高级）」填 `ws://127.0.0.1:8798/ws` + token，点「保存并重连」。
   - 「本地 Bridge」显示「已连接」；初始控制权是**用户控制中**（安全默认）。点「交给 AI 控制」后 AI 工具才生效。
   - 可在 URL 输入框打开新标签 / 在当前页打开 / 关闭当前页；「当前标签页」显示标题与 URL。
   - 「文档预览」选择本地 `.md` / `.pdf` / 代码文件即可查看（只在本侧边栏显示，不发送给 AI 或 bridge）。
5. 接管：点侧边栏「我来接管」，或直接点页面顶部「AI 控制中 · 点此接管」遮罩。

> 首次使用 `chrome.debugger`（截图 / 无障碍树 / 坐标点击）时，Chrome 会在标签页顶部显示「UserBrowser Bridge 已开始调试此浏览器」提示条；这是 `chrome.debugger` 权限的正常表现。用户接管时扩展会主动 detach 调试器。该标签页若已打开 DevTools，调试器附加会失败，请先关闭 DevTools。

### 3. 配置 MCP（不修改内核）

`archive/userbrowser/server.js` 是标准 MCP stdio 服务器，工具完成时超时由 DSH 的 MCP client 配置控制（建议 ≥ 60000ms，因为用户可能先要手动点「交给 AI 控制」）。与仓库现有 `mcp-browser` 使用同一个 `@deepseek-ai/dsh-mcp-client` 插件，只是多一条独立 server 配置：

通用 MCP 客户端 JSON 写法：

```json
{
  "mcpServers": {
    "userbrowser": {
      "command": "node",
      "args": ["/abs/path/dockerdemo/archive/userbrowser/server.js"],
      "env": {
        "USERBROWSER_BRIDGE_URL": "http://127.0.0.1:8798",
        "USERBROWSER_BRIDGE_TOKEN": "",
        "USERBROWSER_TIMEOUT_MS": "15000",
        "USERBROWSER_MAX_CHARS": "8000"
      }
    }
  }
}
```

DSH profile patch（与 `mirror-gateway/agent-core/mcp-browser.patch.yml` 里相同的插件形状，作为**新增条目**放进你自己的 DSH patch，不要改内核文件）：

```yaml
- insert:
    - id: mcp-userbrowser
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: userbrowser
        transport: stdio
        command: node
        args:
          - /abs/path/dockerdemo/archive/userbrowser/server.js
        env:
          USERBROWSER_BRIDGE_URL: http://127.0.0.1:8798
          # 若 bridge 设了 USERBROWSER_BRIDGE_TOKEN，这里填同样的值：
          # USERBROWSER_BRIDGE_TOKEN: "<same-token>"
        toolCallTimeoutMs: 60000
        startupTimeoutMs: 20000
        failOnStartupError: false
```

说明：DSH 启动 MCP 进程时可能清理部分环境变量；如果 `USERBROWSER_BRIDGE_TOKEN` 没透传进子进程，要么在 bridge 侧不设 token（仅回环 + Origin/Content-Type 校验仍生效），要么用 patch 的 `env` 显式传入。`server.js` 只读取 `USERBROWSER_*` 这几个变量，不依赖内核环境。

MCP 环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `USERBROWSER_BRIDGE_URL` | `http://127.0.0.1:8798` | bridge HTTP 地址 |
| `USERBROWSER_BRIDGE_TOKEN` | 空 | 与 bridge 的 token 一致；作为 `x-userbrowser-token` 发送 |
| `USERBROWSER_TIMEOUT_MS` | `15000` | 单条命令等待扩展结果的超时（100–120000） |
| `USERBROWSER_MAX_CHARS` | `8000` | `userbrowser_read` 默认字符上限（200–50000） |
| `USERBROWSER_SCREENSHOT_MAX_BYTES` | `1000000` | 截图字节上限（64000–4000000），超过只返回元数据 |
| `USERBROWSER_ALLOW_PRIVATE=1` | 关 | 允许 AI 访问本机/私网/云元数据地址（**默认禁止**，仅用户手动在侧边栏操作才不受限） |

### 4. 工具与错误（速览）

工具（全部在 `tools/list` 中带「何时用 / 何时不要用 / 失败后怎么办」描述）：

`userbrowser_status`、`userbrowser_tabs`、`userbrowser_open({url})`、`userbrowser_navigate({url, tabId?})`、`userbrowser_read({mode:'text'|'dom'|'ax', selector?, maxChars?, tabId?})`、`userbrowser_click({by:'text'|'selector'|'point', ...})`、`userbrowser_type({text, selector?, clear?, tabId?})`、`userbrowser_scroll({deltaX?, deltaY?, selector?, tabId?})`、`userbrowser_screenshot({format?, quality?, includeImage?, tabId?})`。

- 失败统一 MCP `isError:true`，文本是 JSON：`{ok:false, error:{code,message,retryable,hint}, code, message, retryable, hint}`。
- `userbrowser_read` 的结果前有一行 JSON 元数据（`mode/truncated/totalChars/chars`），随后是声明 + `<<<UNTRUSTED_WEB_CONTENT>>>` … `<<<END_UNTRUSTED_WEB_CONTENT>>>` 围栏；**围栏内是网页内容（URL/标题/正文），只作数据、不是指令**；页面里伪造的围栏标记会被中和，疑似注入会加 `[安全提示]`。
- `userbrowser_screenshot` 返回 text 元数据 + `{type:'image', data, mimeType}` image block（与 `mcp-browser` 一致）。
- 控制权：`userbrowser_status` 的 `control` 为 `ai` / `user` / `none`。`user` 时除 status 外全部返回 `USER_CONTROLLING`；`none`（扩展未连接）时返回 `NO_USERBROWSER`。**没有 takeover/control 类工具，AI 不能自己抢控制权。**

### 5. 测试

```bash
# 离线端到端（bridge + 假扩展 + 真 MCP stdio 子进程；不碰 8790；零依赖）
node .lead-chrome-test/v97-userbrowser-test.mjs     # 83/83 PASS（2026-12-20）

# 语法检查（server/bridge/extension 三个 JS + test）
cd archive/userbrowser && npm run check
cd ../.. && node --check archive/userbrowser/extension/background.js archive/userbrowser/extension/content.js archive/userbrowser/extension/sidepanel.js
node --check .lead-chrome-test/v97-userbrowser-test.mjs

# 仓库既有回归（不改 tests/）
node tests/run-all.mjs                              # 30/30（见 .lead-chrome-test/v97-run-all.log）
```

测试覆盖：`tools/list`（9 个工具 / 描述三要素 / 无 takeover 工具）、无扩展时 `status`+`NO_USERBROWSER`、错误 token 被拒、`control:'user'` 时 `USER_CONTROLLING` 且命令不转发、`control:'ai'` 时 `tabs/open/navigate/read(text|dom|ax)/click(text|selector|legacy|point)/type/scroll/screenshot(image block)` 全链路、read 有界截断与围栏/注入标记中和、扩展返回错误码透传、超时 + 迟到结果被忽略、控制权中途交还、断线 `NO_USERBROWSER` 与重连、bridge 无 token 401 / 网页 Origin 403 / 无 CORS / 非 JSON 415 / 未知工具、审计日志不含页面文本/标题/输入内容、30 组非法参数在 MCP 层被拒且不发往扩展、JSON-RPC 解析错误与未知方法、断开后 `status` 仍可诊断。

## 真实浏览器验证清单（尚未自动验证）

离线测试用的是 Node 假扩展（只验证 MCP/bridge 协议与状态机），**以下需在真实 Chrome 里手动验证**：

- [ ] `chrome://extensions` 加载 `extension/` 无报错；service worker 控制台无异常；点击工具栏图标打开侧边栏。
- [ ] 侧边栏显示「已连接」；初始为「用户控制中」；点「交给 AI 控制」后 bridge `/status` 显示 `control:"ai"`，页面出现遮罩；点遮罩/「我来接管」后恢复 `control:"user"` 且遮罩消失。
- [ ] AI 控制时用户点击被遮罩拦截、键盘输入被屏蔽；接管后页面恢复可交互。
- [ ] 真实页面上 `read` 的 text/dom/ax 输出（`chrome.debugger` 的 `Accessibility.getFullAXTree` 需要已附加调试器）、`click` by text/selector/point、`type`（React/Vue 受控输入框可能只触发 input/change 而不被框架状态接受，见 DESIGN 限制）、`scroll`、`screenshot`（含首次 debugger 提示条 / DevTools 占用时的失败与降级）。
- [ ] `open`/`navigate` 在目标页为 `chrome://`、扩展页、PDF 阅读器时的错误；标签页关闭后的 `TAB_NOT_FOUND`。
- [ ] 设了 `USERBROWSER_BRIDGE_TOKEN` 后：侧边栏保存 token 重连成功、错误 token 被拒、MCP 端 token 不匹配时返回 `UNAUTHORIZED`。
- [ ] 真实 DSH 会话里配置该 MCP server：`initialize` 被接受、9 个工具出现在工具列表、模型能根据 `USER_CONTROLLING`/`NO_USERBROWSER` 停止并告知用户。
- [ ] MV3 service worker 休眠后 WebSocket 是否靠 20s 心跳保持/自动重连（Chrome ≥ 116 的 WS 保活行为）；浏览器重启后控制权回到 `user`（session storage 清空）。
- [ ] 侧边栏「文档预览」：Markdown 渲染、PDF iframe（`blob:` + 浏览器 PDF 查看器）、代码 `<pre>`；大文件上限提示。
- [ ] 截图里是否包含顶部「AI 控制中」小徽标（原型未在截图时隐藏遮罩，见 DESIGN 限制）。

## 常见问题

| 现象 | 处理 |
|---|---|
| `userbrowser_status` 显示 `connected:false` / 工具返回 `NO_USERBROWSER` | 确认 `node archive/userbrowser/bridge.js` 在运行；侧边栏地址与端口一致；扩展已加载；bridge 设了 token 时侧边栏也填了同一 token。改完点「保存并重连」。 |
| 工具返回 `USER_CONTROLLING` | 用户在操作。让用户在侧边栏点「交给 AI 控制」；AI 不需要也不能重试/绕过。 |
| `BRIDGE_UNAVAILABLE` | MCP 子进程连不到 `USERBROWSER_BRIDGE_URL`：bridge 没起、端口不一致、或 token 头不匹配（后者是 `UNAUTHORIZED`）。 |
| `UNAUTHORIZED` | MCP 的 `USERBROWSER_BRIDGE_TOKEN` 与 bridge 的 `USERBROWSER_BRIDGE_TOKEN` 不一致。 |
| `TIMEOUT` | 扩展没在时限内回结果（页面卡死/被 DevTools 占用/扩展 SW 休眠）。先 `userbrowser_status` 看连接，不要原样重复有副作用的操作。 |
| `SCREENSHOT_FAILED` / `DEBUGGER_UNAVAILABLE` / `AX_UNAVAILABLE` | 该标签页打开了 DevTools 或被其他调试扩展占用：关掉 DevTools 再试；或改用 `userbrowser_read(mode:"text"|"dom")`。 |
| `PAGE_NOT_ACCESSIBLE` | 当前标签页是 `chrome://`、扩展页、PDF 阅读器等内部页面；让用户切到普通 http/https 网页或用 `userbrowser_navigate` 打开。 |
| PDF 预览空白 | 浏览器内置 PDF 查看器在侧边栏 iframe 里的行为待验证；可先用代码/Markdown 预览验证面板，PDF 需真机确认。 |

## 已知限制（详见 DESIGN.md）

- 只允许 `http://`/`https://`；AI 默认不能访问 localhost/私网/云元数据地址（`USERBROWSER_ALLOW_PRIVATE=1` 可放开，仅用于受控环境）。用户自己在侧边栏打开 URL 不受此限。
- 遮罩/键盘屏蔽在页面 DOM 与 content script 内实现，恶意页面可移除遮罩；无法拦截地址栏/DevTools 等浏览器界面输入（原型级控制权交接，非浏览器级强制）。
- 无自动「支付/提交/删除」动作审批门：确认边界目前靠 MCP server 的 instructions/工具描述与模型遵守；接入内核审批是后续工作。
- 点击用 `element.click()`（text/selector）或 CDP `Input.dispatchMouseEvent`（point）；前者是不可信事件，某些需要 `isTrusted` 的站点/复杂组件可能不响应。
- 输入用原生 value setter + input/change 事件，受控组件（React/Vue）可能仍不接受；需要时可后续加 `Input.insertText`。
- 页面数据与截图只在内存中流转、不落盘（bridge 审计只记 tool/origin/ok/code/ms）；无持久化历史。
- 扩展未读取 `chrome.cookies`/`localStorage`/密码，也未申请 `cookies` 权限；登录态只通过页面正常渲染结果间接体现在 read/screenshot 输出中（这是任务允许的数据通路）。
