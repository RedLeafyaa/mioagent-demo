# 内核嵌入 API（KERNEL.md）

> v68-portable。内核 = `agent-core` + sandbox + stores + task engine + knowledge/grader/receipts + `ws-server` + REST API。
> 产品壳 = `web/` + demo UI 脚本，可选。完整 env 表与独立运行步骤见 `PORTABILITY.md`。

## 1. 入口

| 入口 | 用途 |
|---|---|
| `mirror-gateway/kernel.js` | 可嵌入入口：`startKernel(options)`；也可直接 `node mirror-gateway/kernel.js` 独立跑 |
| `mirror-gateway/server.js` | HTTP/WS 实现，导入即自动监听（兼容旧启动方式）；导出 `server` / `manager` / `bridge` / `approvals` / `tenantRegistry` / `accountStore` / `approvalScopes` |
| `mirror-gateway/config.js` | 路径/端口/开关的唯一来源（`config` 快照 + `getConfig(env)`） |

`kernel.js` 不直接实现路由；它把 options 写入环境，再动态 `import('./server.js')`，等 `listening` 后返回 handle。

## 2. `startKernel(options)`

```js
import { startKernel } from '/path/to/dockerdemo/mirror-gateway/kernel.js';

const kernel = await startKernel({
  root: '/srv/dockerdemo',            // MIRROR_ROOT
  dataDir: '/var/lib/mioagent/data',  // MIRROR_DATA_DIR
  workspacesRoot: '/var/lib/mioagent/workspaces', // MIRROR_WORKSPACES_ROOT
  port: 9000,                         // MIRROR_PORT
  host: '127.0.0.1',                  // MIRROR_HOST
  serveWeb: false,                    // MIRROR_SERVE_WEB=0（只提供 API）
  // 可选：DSH / 浏览器 / MCP
  dshBin: '/srv/dsh/node_modules/.bin/dsh',
  dshHome: '/srv/dsh/home',
  modelEnv: '/srv/dsh/model.env',
  mcpBrowserServer: '/srv/dsh/mcp-browser/server.js',
  nodeBin: '/usr/bin/node',
  chromePath: '/usr/bin/chromium',
  playwrightRoot: '/opt/playwright',
  // 其他：webRoot / bridgeToken / internalToken / connectorDir /
  //       taskTimeoutMs / softDeadlineRatio / autoGrade / env
});

console.log(kernel.url);      // http://127.0.0.1:9000
// kernel.server / kernel.manager / kernel.bridge / kernel.approvals /
// kernel.tenantRegistry / kernel.accountStore / kernel.approvalScopes /
// kernel.config / kernel.address / kernel.host / kernel.port / kernel.close()
await kernel.close();         // 关闭 HTTP 服务并 shutdown 浏览器运行时
```

### options → 环境变量

| option | 环境变量 |
|---|---|
| `root` | `MIRROR_ROOT` |
| `dataDir` | `MIRROR_DATA_DIR` |
| `connectorDir` | `MIRROR_CONNECTOR_DIR` |
| `workspacesRoot` | `MIRROR_WORKSPACES_ROOT` |
| `dshHome` | `MIRROR_DSH_HOME`（旧名 `DSH_HOME` 仅在 `MIRROR_ROOT` 内生效） |
| `dshBin` | `MIRROR_DSH_BIN` |
| `modelEnv` | `MIRROR_MODEL_ENV` |
| `mcpBrowserServer` | `MIRROR_MCP_BROWSER_SERVER` |
| `nodeBin` | `MIRROR_NODE_BIN` |
| `chromePath` | `CHROME_PATH` |
| `playwrightRoot` | `MIRROR_PLAYWRIGHT_ROOT` |
| `port` | `MIRROR_PORT` |
| `host` | `MIRROR_HOST` |
| `webRoot` | `MIRROR_WEB_ROOT` |
| `serveWeb` | `MIRROR_SERVE_WEB`（`1`/`0`） |
| `bridgeToken` | `MIRROR_BRIDGE_TOKEN` |
| `internalToken` | `MIRROR_INTERNAL_TOKEN` |
| `taskTimeoutMs` | `MIRROR_TASK_TIMEOUT_MS` |
| `softDeadlineRatio` | `MIRROR_SOFT_DEADLINE_RATIO` |
| `autoGrade` | `MIRROR_AUTO_GRADE`（`1`/`0`） |
| `env` | 任意原始 env（最后应用） |

### 返回 handle

| 字段 | 说明 |
|---|---|
| `server` | `node:http` Server（已监听） |
| `manager` | `RuntimeManager`（docker / local-chrome 选择） |
| `bridge` | `BridgeClient` |
| `approvals` | `ApprovalStore` |
| `tenantRegistry` | 任务 / DSH session 注册表 |
| `accountStore` | 账号 store |
| `approvalScopes` | 权限中心 store |
| `config` | 本次启动生效的 `config` 快照 |
| `address` | `server.address()` |
| `host` / `port` / `url` | 监听地址 |
| `close()` | 关闭 HTTP 服务并调用 `manager.shutdown()` |

## 3. 独立 CLI

```bash
# 完整（带 web/）
node mirror-gateway/kernel.js

# 只跑内核（API-only）
MIRROR_SERVE_WEB=0 MIRROR_PORT=8790 node mirror-gateway/kernel.js

# 从任意 cwd 启动；路径默认由模块位置推导，可用 MIRROR_* 覆盖
cd /tmp && node /path/to/dockerdemo/mirror-gateway/kernel.js
```

CLI 启动后会额外打印一行 `[kernel] listening http://... (serveWeb=...)`；真正的请求日志与信号处理仍由 `server.js` 提供（`SIGINT`/`SIGTERM` 走它的 shutdown）。

## 4. 生命周期与注意事项

1. **一个进程一个内核**：`startKernel()` 第一次调用时应用 options 并导入 `server.js`；之后再次调用返回同一个 Promise/handle（不会重配端口或数据目录）。需要多个实例请起多个进程，并给每个进程不同的 `MIRROR_PORT` 与 `MIRROR_DATA_DIR`（store 无跨进程锁，不要共享同一数据目录）。
2. **先设置 options 再启动**：`config.js` 是导入时快照；`startKernel()` 在导入 `server.js` 之前写环境，因此 options 能生效。若宿主进程已经提前导入过 `server.js` 或 `config.js`，请改为在子进程里启动，或在导入前自行设置环境变量。
3. **`close()` 只关闭本进程内核**：不会结束宿主进程，也不替代 `server.js` 在信号下的 `process.exit`。嵌入式使用建议由宿主管理信号与 `close()`。
4. **API-only 模式**：`serveWeb:false` 等价 `MIRROR_SERVE_WEB=0`。静态路径返回 `404 {ok:false,error:'WEB_UI_DISABLED'}`；`/api/*`、`/internal/*`、`/ws/*`、`/share/:id` 仍由内核提供。`GET /api/mirror/health` 的 `webUiEnabled` 字段反映该开关。
5. **外部依赖仍可配置**：内核不会内置 DSH 运行时 / 模型密钥 / Chrome / MCP browser server；通过 options 或 `MIRROR_*` 指向实际位置。默认值见 `PORTABILITY.md` §2。DSH 可执行文件在**每次 spawn** 时按 `MIRROR_DSH_BIN` → 指针 `.dsh-runtime.json` → legacy `.dsh-runtime` 解析，所以 `node dsh-standalone/scripts/update-dsh.mjs --to <version>` 切换指针后，下一个任务即使用新版本，无需重启内核；升级、兼容性预检与回滚见 `dsh-standalone/README.md` §3.1。内核 options 未单独暴露运行时目录/指针，可用 `env: { MIRROR_DSH_RUNTIME_DIR, MIRROR_DSH_RUNTIME_POINTER }` 或直接设置环境变量。`GET /api/mirror/health` 返回 `dshVersion` 与 `dshRuntime: { bin, source }`（版本按解析结果缓存）。
6. **MCP patch**：默认 `--patch` 由 `agent-core/agent-runner.js` 从模板渲染（node 与 MCP server 路径来自 config），每次运行生成临时文件并在结束时删除；显式 `extraPatchPath` / `connectorPatchPath` 行为不变。

## 5. 最小嵌入示例（API-only + 临时目录）

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startKernel } from './mirror-gateway/kernel.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mio-kernel-'));
const kernel = await startKernel({
  root: tmp,                          // 新根：默认 DSH / web / workspaces 都指向 tmp
  dataDir: path.join(tmp, 'data'),
  workspacesRoot: path.join(tmp, 'workspaces'),
  dshBin: '/path/to/fake-dsh',        // 或真实 DSH
  dshHome: path.join(tmp, 'dsh-home'),
  modelEnv: path.join(tmp, 'model.env'),
  mcpBrowserServer: path.join(tmp, 'mcp-browser.js'),
  port: 0,                            // 让 OS 选空闲端口（kernel.port 为实际端口）
  serveWeb: false,
  autoGrade: false,
});
const health = await fetch(`${kernel.url}/api/mirror/health`).then((r) => r.json());
console.log(health.mode, health.webUiEnabled);
await kernel.close();
```

> 注：`port: 0` 时 `kernel.port` 是系统分配的实际端口；`server.js` 启动日志里打印的是配置值（0），以 handle 的 `port` / `address` 为准。
