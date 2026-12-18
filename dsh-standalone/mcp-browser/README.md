# MCP Browser Server（Personal Agent 内核 · 手）

连接 **DSH（大脑）** 与 **真实隔离浏览器（手）** 的 MCP server。DSH 通过
`dsh-mcp-client` 以 stdio 方式为每个用户/会话启动一个本进程；本 server 通过
`mirror-gateway` 的 HTTP API 驱动真实 Chromium 浏览器会话。

- 原生 JSON-RPC 2.0 over stdio，**零第三方依赖**（Node.js >= 24，仅用 `node:*` 内置模块）。
- **多用户天然隔离**：session token 只保存在本进程内存的 `Map<sessionId, token>`，
  绝不写日志、绝不返回给模型；进程由 DSH 每用户/会话独立拉起，token 与浏览器状态不跨进程共享。
- **诚实原则**：所有文本都来自真实浏览器；搜不到就说 `no results`，不伪造任何搜索结果。
- 所有返回给模型的文本默认截断到 **8000 字符**，避免撑爆上下文。

## 工具清单

DSH 会把这些工具注册为 `mcp__<serverName>__<tool>`，例如
`mcp__browser__browser_search`。

| 工具 | 参数 | 说明 |
|---|---|---|
| `browser_session_open` | `initialUrl?`, `viewport?` (`{width,height}`), `quality?` (`low\|normal\|high`) | 打开真实隔离浏览器会话。返回 `sessionId` / `wsPath`，**不返回 token**。 |
| `browser_navigate` | `url`, `sessionId?` | 导航到公网 URL。仅 http(s)，拦截本机/私网/云元数据/解析到私网的域名。 |
| `browser_search` | `query`, `engine?` (`google\|bing`), `sessionId?` | 真实导航到 Google/Bing 搜索页，等待约 2 秒后提取正文；无内容则 `no results`。 |
| `browser_extract_page` | `selector?`, `sessionId?`, `maxChars?` | 通过网关 CDP evaluate 提取 `document.body.innerText` 或指定元素的文本。表达式由服务端用 `JSON.stringify` 安全构造，模型无法注入 JS。 |
| `browser_click` | `selector`, `sessionId?` | 点击匹配 CSS 选择器的元素（真实 CDP 动作）。 |
| `browser_fill` | `selector`, `text`, `sessionId?` | 填入输入框；只回传填入长度，不回显文本（可能是密码）。 |
| `browser_scroll` | `deltaY`, `sessionId?` | 垂直滚动像素（正数向下）。 |
| `browser_key` | `key`, `sessionId?` | 发送按键（如 `Enter`、`Ctrl+A`）。 |
| `browser_screenshot` | `sessionId?` | 截图；只返回格式与大小元数据，base64 不返回给模型。实时画面走 `wsPath` 的 screencast。 |
| `browser_close` | `sessionId?` | 关闭会话，真实终止 Chromium 并清理临时 profile。 |

所有工具都可省略 `sessionId`：自动复用本进程最近打开的会话（单进程单用户/会话）。
所有错误均以 MCP 标准 `isError:true` 返回，不会导致 server 崩溃。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MIRROR_GATEWAY_URL` | `http://127.0.0.1:8790` | mirror-gateway 地址。 |
| `MIRROR_TOKEN` | 空 | 可选。内部 `/internal/browser/*` 接口的 Bearer token 覆盖值。留空时使用创建会话时拿到的 session token（gateway 团队已确认接受合法 session token）。 |
| `MCP_MAX_RESULT_CHARS` | `8000` | 工具结果默认截断长度（范围 200–100000）。 |
| `MCP_GATEWAY_TIMEOUT_MS` | `30000` | 单次网关 HTTP 请求超时（毫秒）。 |
| `MCP_SEARCH_WAIT_MS` | `2000` | 搜索页导航后等待渲染的毫秒数。 |
| `DSH_USER_ID` / `DSH_SESSION_ID` | 空 | DSH 拉起进程时注入的身份标识，仅用于诊断日志，**不返回给模型**。 |

## 被 DSH MCP client 配置

在 DSH 的 MCP 配置里增加一条（`- id: mcp-browser`），`transport: stdio`，
`command` 指向 `node`，`args` 指向本目录的 `server.js`。`dsh-mcp-client` 会对
stdio 先做一次探测进程再做正式连接，注意命令要能在干净环境里启动。

```yaml
- id: mcp-browser
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: browser
    transport: stdio
    command: node
    args:
      - /home/aoi/bishe/dockerdemo/dsh-standalone/mcp-browser/server.js
    # DSH 会为每个用户/会话单独拉起一个进程并注入身份：
    env:
      DSH_USER_ID: !!js process.env.DSH_USER_ID
      DSH_SESSION_ID: !!js process.env.DSH_SESSION_ID
      MIRROR_GATEWAY_URL: http://127.0.0.1:8790
      # 可选：若 gateway 内部接口使用独立 token，由部署注入同一个值：
      # MIRROR_TOKEN: !!js process.env.MIRROR_INTERNAL_TOKEN
```

注册后模型看到的工具名为 `mcp__browser__browser_*`。

## 手动自检（不依赖 gateway）

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node server.js
```

应返回合法的 `initialize` 结果与 `tools/list`（10 个工具）。对话式调用工具用
`tools/call`，例如 `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"browser_extract_page","arguments":{"maxChars":500}}}`。
未打开会话时工具返回 `isError:true` 与清晰提示，而不是崩溃。

## 网关内部接口约定（由 gateway 团队实现，本 server 按约定调用）

- `POST /internal/browser/:sessionId/evaluate` body `{expression}` → `{ok:true, value}`。
  `expression` 由本 server 用 `JSON.stringify` 安全构造，不含用户原始 JS。
- `POST /internal/browser/:sessionId/action` body `{type, selector?, text?, key?, deltaY?}`，
  `type ∈ {click,fill,scroll,key,screenshot}`；screenshot 返回 `{ok:true, data:<base64>, mimeType}`。
  若网关尚未实现这些接口，工具会返回清晰错误，不会伪造成功。
