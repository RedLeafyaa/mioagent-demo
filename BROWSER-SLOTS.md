# BROWSER-SLOTS — 浏览器会话槽位 / TTL 配置化与回收（v86-browser-slots）

背景：`eval/report-live-2026-12-20.md` §5.4 记录 `maxSessions=3`、idle TTL 600s，探针会话占满 3 个槽位后 live 测试无法创建浏览器会话（回退 bash），只能等待约 10 分钟自然过期。

本次改动只涉及：

- `mirror-gateway/config.js`
- `mirror-gateway/local-chrome-manager.js`
- `.lead-chrome-test/v86-browser-slots-test.mjs`
- 本文件

**未改** `server.js`、`runtime-manager.js`、`container-manager.js`、`web/**`、`dsh-standalone/**`、`tests/**`；**未重启 :8790**。

## 1. 配置项（环境变量）

`LocalChromeManager` 构造时用 `getConfig(process.env)` 读取下列配置（env 在网关启动/构造 manager 前设置；改后需重启网关才生效）。新变量名优先，旧变量名作为兼容回退。

| 用途 | 新环境变量 | 旧环境变量（回退） | 默认值 | 说明 |
|---|---|---|---|---|
| 并发会话上限 | `MIRROR_MAX_BROWSER_SESSIONS` | `MIRROR_MAX_SESSIONS` / `MAX_SESSIONS` | **`5`**（原 3） | 同时存在的活跃 + creating 会话数上限 |
| 空闲 TTL | `MIRROR_BROWSER_IDLE_TTL_MS` | `IDLE_TTL_SEC` | `600000`（600s） | `sandboxKeep` 会话按 `lastActivityAt` 回收；普通会话仅 agent 且有 WS 观看时按 idle 回收（保持原语义） |
| detached TTL | `MIRROR_BROWSER_DETACHED_TTL_MS` | `DETACHED_TTL_SEC` | `120000`（120s） | 非 `sandboxKeep` 且无 WS 客户端（`clients===0`）的会话 |
| 任务结束后的释放 TTL | `MIRROR_BROWSER_RELEASED_TTL_MS` | — | 默认等于 detached TTL（120s） | `sandboxKeep` 被清为 false（`markSandboxSession(id,false)` 或 `releaseSession`）后按此短 TTL 回收 |
| 最大寿命 | `MIRROR_BROWSER_MAX_SESSION_TTL_MS` | `MAX_SESSION_TTL_SEC` | `3600000`（1h） | 到期无条件回收（`max_ttl`） |
| 回收扫描间隔 | `MIRROR_BROWSER_REAPER_INTERVAL_MS` | `MIRROR_REAPER_INTERVAL_MS` | `5000`（5s） | reaper 定时器间隔 |

- 毫秒变量允许 `0`（立即到期）；秒变量按 `×1000` 转毫秒。
- `LocalChromeManager` 仍保留 `maxSessions`、`idleTtlSec`、`detachedTtlSec`、`maxSessionTtlSec`、`releasedTtlSec` 属性，兼容 `server.js` / bridge 对 `manager.idleTtlSec` 等旧字段的读取。
- 构造参数仍可覆盖 env：`maxSessions`、`idleTtlMs` / `idleTtlSec`、`detachedTtlMs` / `detachedTtlSec`、`releasedTtlMs` / `releasedTtlSec`、`maxSessionTtlMs` / `maxSessionTtlSec`、`reaperIntervalMs`（测试用）。
- `config.js` 新增快照字段：`browserMaxSessions`、`browserIdleTtlMs`、`browserDetachedTtlMs`、`browserReleasedTtlMs`、`browserMaxSessionTtlMs`、`browserReaperIntervalMs`。

### 如何调

例如想让 live 测试期间更宽松、任务结束后更快释放：

```bash
MIRROR_MAX_BROWSER_SESSIONS=5 \
MIRROR_BROWSER_IDLE_TTL_MS=600000 \
MIRROR_BROWSER_DETACHED_TTL_MS=120000 \
MIRROR_BROWSER_RELEASED_TTL_MS=30000 \
MIRROR_BROWSER_MAX_SESSION_TTL_MS=3600000 \
MIRROR_BROWSER_REAPER_INTERVAL_MS=5000 \
node mirror-gateway/server.js
```

注意：`MIRROR_BROWSER_IDLE_TTL_MS` 的默认值 600s 与 `server.js` 的 `SANDBOX_IDLE_TTL_SEC = 600` 对齐；若把它调得与 600s 不同，`server.js` 的复用判断（`sandboxLiveSessionFor`）仍按 600s 硬编码，需按 §4 改 server.js 才能完全一致。

## 2. 会话回收行为

### 2.1 `markSandboxSession(id, false)` / 已完成会话短 TTL

`server.js` 通过直接设置 `session.sandboxKeep = false`（`markSandboxSession`）表示任务结束/不再保留。manager 在每次回收扫描时观察该属性：

- 看到 `sandboxKeep === true`：记录 `keepObserved`，清除 `releasedAtMs`（重新被保留则重新计时）。
- 看到 `keepObserved === true` 且 `sandboxKeep` 变为 false：记录 `releasedAtMs = now`，此后按 `releasedTtlMs` 回收，原因 `released_ttl`，**不再等 600s idle TTL**。
- 如果会话从创建到结束从未被回收扫描看到 `sandboxKeep=true`，则按普通会话规则处理（无客户端时 `detached_ttl`，默认 120s），同样不会占 10 分钟。

也可显式调用 `await manager.releaseSession(sessionId, { ttlMs })`：立即标记 `sandboxKeep=false`、`releasedAtMs=now`；`ttlMs: 0` 立即销毁；`ttlMs` 可覆盖本次释放 TTL。返回 `{found, released, destroyed, ...}`。

> **现状提醒**：截至本次改动，`server.js` 中只有 `markSandboxSession(id, true)` 的调用（创建/复用 sandbox 时），**没有**在任务结束时调用 `markSandboxSession(id, false)`。因此在 server.js 补上任务结束/取消/超时时的 `markSandboxSession(id, false)`（或调用 `releaseSession`）之前，`released_ttl` 路径不会被生产代码触发，sandbox 会话仍按 `sandboxKeep` + 600s idle 回收。这是需要在 server.js 侧完成的改动（见 §4）。

### 2.2 槽位满时（`maxSessions`）

`LocalChromeManager.createSession()` 在启动 Chromium 之前调用 `await this.ensureCapacity()`：

1. 若 `sessions.size + creating < maxSessions` 直接通过。
2. 否则先 `await this.reapIdle({ pressure: true })`：
   - 正常按 `max_ttl` / `released_ttl` / `detached_ttl` / `idle_ttl` 回收；
   - 额外以 `pressure_detached` 立即回收**非 `sandboxKeep` 且 `clients===0`** 的会话（按 `lastActivityAt` 从旧到新）；
   - `sandboxKeep === true` 的会话**不会**被 pressure 规则回收。
3. 回收后仍满则抛出 `SessionLimitError`（`name=SessionLimitError`、`code=MAX_SESSIONS`），**不会死等**。`server.js` 的 `createErrorToHttp` 已把 `MAX_SESSIONS` 映射为 HTTP 429（`{ok:false,error:'MAX_SESSIONS'}`），无需改 server.js。

`maxSessions` 的检查原本就在 `local-chrome-manager.js` 内（不在 server.js），所以本次已直接在 manager 内实现回收 + 明确错误。

### 2.3 `sandboxKeep` 不被误收

- `sandboxKeep === true` 的会话跳过 `detached_ttl` 和 `pressure_detached`。
- 只会在 `max_ttl` 或 `idle_ttl`（`lastActivityAt + idleTtlMs`，默认 600s）到期时回收（保持原设计）。
- `sandboxKeep` 由 `server.js` 直接赋值，manager 只读观察，不改 server 语义。

### 2.4 新增/调整的方法

- `manager.collectReapable(now, { pressure })`：返回 `{session, reason}[]`，纯判断（会更新 `keepObserved/releasedAtMs` 观察状态）。
- `manager.reap(now)`：定时器调用的 fire-and-forget 扫描，返回已安排回收的 `{sessionId, reason}[]`。
- `manager.reapIdle({ now, pressure })`：异步、等待清理完成，返回每个会话的 `{sessionId, reason, found, removed, cleanupOk, ...}`；测试和 `ensureCapacity()` 使用。
- `manager.releaseSession(sessionId, { ttlMs })`：见 2.1。
- `manager.ensureCapacity()`：见 2.2。

## 3. 可观测

- `GET /api/mirror/health` 已由 `server.js` 暴露 `activeSessions`（`manager.listSessions().length`）与 `maxSessions`（`manager.maxSessions`）。health 在 server.js，本次未改。
  - **已知偏差**：`RuntimeManager` 构造时把 `maxSessions`/`idleTtlSec` 从 Docker 的 `ContainerManager` 复制到自身（`mirror-gateway/runtime-manager.js` 第 27–28 行），health 读的是 `RuntimeManager` 的属性。local-chrome 模式下 health 的 `maxSessions` 仍会显示 Docker manager 的值（默认 3），而 local-chrome 实际按 `browserMaxSessions`（默认 5）执行。要让 health 准确反映 local-chrome 上限，需要改 `runtime-manager.js`/`server.js`（本次范围外）；临时对齐可同时设置共享的 `MIRROR_MAX_SESSIONS=5`（Docker 与 local 都读取）。
- `manager.listSessions()` 原有 `createdAt`、`expiresAt`、`lastActivityAt`、`sandboxKeep`、`idleTtlSec`、`clients`，本次新增 `detachedTtlSec`、`releasedTtlSec`、`maxSessionTtlSec`，以及存在时的 `releasedAt`、`detachedSince`。
- `manager.getSummary()` 新增：返回 `{activeSessions, maxSessions, creating, idleTtlMs, detachedTtlMs, releasedTtlMs, maxSessionTtlMs, reaperIntervalMs, sessions}`。目前 server.js 的 `/api/mirror/health` 尚未调用它；接入只需在 health 响应里加 `browser: manager.local?.getSummary?.()` 或等价字段（需改 server.js/runtime-manager）。

## 4. 未做 / 需要 server.js 或 runtime-manager 的后续改动

1. **任务结束调用 `markSandboxSession(id, false)`（server.js）**：目前 server.js 只有 true 调用；在任务 done/failed/cancel/timeout 的收尾路径调用 `markSandboxSession(sessionId, false)`（保留 sandbox 的 10 分钟策略若仍需要，则不要调用），即可让本 manager 的 `released_ttl` 生效。也可以给 `RuntimeManager` 增加 `releaseSession` 转发到 `this.local` 后在 server 调用。
2. **health 展示真实 local 槽位/TTL（server.js / runtime-manager.js）**：health 已有 `activeSessions/maxSessions`，但 `RuntimeManager.maxSessions` 来自 Docker manager（runtime-manager.js 27–28 行）。可改为按当前 runtime 选择，或在 health 中附带 `manager.local.getSummary()` / `manager.local.maxSessions`。
3. **`SANDBOX_IDLE_TTL_SEC` 硬编码 600（server.js 约 4755 行、`sandboxLiveSessionFor` 等）**：若调整 `MIRROR_BROWSER_IDLE_TTL_MS` 不等于 600s，需让 server 的复用判断/广播 TTL 读取 manager 的 idle TTL，否则会出现 server 认为可复用但 reaper 已回收（或反之）的偏差。
4. **README 环境变量表**：`mirror-gateway/README.md` 仍写 `MIRROR_MAX_SESSIONS` 默认 3、旧 TTL 名；本次未改 README（不在可写范围），以本文件为准。
5. **Docker 模式**：`container-manager.js` 的 `maxSessions`/TTL 逻辑未改，仍只读 `MIRROR_MAX_SESSIONS`/`MAX_SESSIONS` 与旧秒级变量；新 `MIRROR_BROWSER_*` 变量只作用于 local-chrome manager。
6. **未做 live/真实 Chromium 验证**：按要求未重启 :8790、未创建真实会话；验证为 mock/单元测试 + 离线回归。

## 5. 验证

```bash
node --check mirror-gateway/local-chrome-manager.js
node --check mirror-gateway/config.js
node --check .lead-chrome-test/v86-browser-slots-test.mjs
node .lead-chrome-test/v86-browser-slots-test.mjs   # 47/47 checks passed
node tests/run-all.mjs                              # 24/24 test files passed
```

`v86-browser-slots-test.mjs` 覆盖：

- config 默认值（5 / 600s / 120s / released=detached / 3600s / 5s）与新旧 env 覆盖/优先级；
- manager 构造从 env 读取、构造参数覆盖 env、旧秒级参数兼容；
- 满槽时回收 released/detached 会话、`sandboxKeep` 保留、全 kept 时返回 `MAX_SESSIONS`（含 `createSession` 路径）；
- `max_ttl` / `detached_ttl` / `idle_ttl` / `released_ttl` 边界；
- `sandboxKeep` 不被 detached/pressure 误收，但 idle 到期仍回收；
- `releaseSession`（标记、`ttlMs: 0` 立即销毁、`ttlMs` 覆盖）；
- `listSessions` / `getSummary` 可观测字段。

测试不启动真实 Chromium、不访问网络、不触碰 :8790。
