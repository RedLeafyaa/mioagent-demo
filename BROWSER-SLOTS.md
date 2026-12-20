# BROWSER-SLOTS — 浏览器会话槽位 / TTL 配置化与回收（v86-browser-slots → v88-slots2）

背景：`eval/report-live-2026-12-20.md` §5.4 记录 `maxSessions=3`、idle TTL 600s，探针会话占满 3 个槽位后 live 测试无法创建浏览器会话（回退 bash），只能等待约 10 分钟自然过期。

`eval/report-live2-2026-12-20.md` §3.4 复测发现：`maxSessions=5` 生效，但任务结束后的快速释放没有出现——产品语义是**任务结束后保留 10 分钟**（`server.js` 任务收尾有意 `markSandboxSession(id, true)`，并广播 `sandbox.idle`），因此 `released_ttl` 只在用户回收/显式清除 keep 时生效；5 个不同 (tenant,user,conversation) 的 kept 会话可占满槽位，第 6 个浏览器任务 `browser_session_open` 失败并回退 `web_fetch`。

v88-slots2 在保留“正常路径 10 分钟保留”语义的前提下，补上**槽位压力回收**和**启动时 stale socket 清理**。

本次改动只涉及：

- `mirror-gateway/config.js`
- `mirror-gateway/local-chrome-manager.js`
- `mirror-gateway/runtime-manager.js`
- `.lead-chrome-test/v88-slots2-test.mjs`
- 本文件

**未改** `server.js`、`web/**`、`agent-core/**`、`tests/**`、`NETNS.md`；**未重启 :8790**。

## 1. 配置项（环境变量）

`LocalChromeManager` 构造时用 `getConfig(process.env)` 读取下列配置（env 在网关启动/构造 manager 前设置；改后需重启网关才生效）。新变量名优先，旧变量名作为兼容回退。

| 用途 | 新环境变量 | 旧环境变量（回退） | 默认值 | 说明 |
|---|---|---|---|---|
| 并发会话上限 | `MIRROR_MAX_BROWSER_SESSIONS` | `MIRROR_MAX_SESSIONS` / `MAX_SESSIONS` | **`5`**（原 3；v88 保持 5） | 同时存在的活跃 + creating 会话数上限 |
| 空闲 TTL | `MIRROR_BROWSER_IDLE_TTL_MS` | `IDLE_TTL_SEC` | `600000`（600s） | `sandboxKeep` 会话按 `lastActivityAt` 回收；普通会话仅 agent 且有 WS 观看时按 idle 回收（保持原语义） |
| detached TTL | `MIRROR_BROWSER_DETACHED_TTL_MS` | `DETACHED_TTL_SEC` | `120000`（120s） | 非 `sandboxKeep` 且无 WS 客户端（`clients===0`）的会话 |
| 任务结束后的释放 TTL | `MIRROR_BROWSER_RELEASED_TTL_MS` | — | 默认等于 detached TTL（120s） | `sandboxKeep` 被清为 false（`markSandboxSession(id,false)` 或 `releaseSession`）后按此短 TTL 回收 |
| 最大寿命 | `MIRROR_BROWSER_MAX_SESSION_TTL_MS` | `MAX_SESSION_TTL_SEC` | `3600000`（1h） | 到期无条件回收（`max_ttl`） |
| 回收扫描间隔 | `MIRROR_BROWSER_REAPER_INTERVAL_MS` | `MIRROR_REAPER_INTERVAL_MS` | `5000`（5s） | reaper 定时器间隔（v88 未改，5s 足以覆盖 60s 级压力阈值与 120s/600s TTL） |
| **槽位压力下的保留会话空闲阈值** | `MIRROR_BROWSER_PRESSURE_IDLE_MS` | — | **`60000`（60s）** | **仅** `ensureCapacity()` 满槽且第一轮回收仍无空位时使用；`sandboxKeep && clients===0 && idle ≥ 该值` 才可回收 |
| **启动时 stale socket 清理年龄** | `MIRROR_STALE_SOCKET_MAX_AGE_MS` | — | **`600000`（10min）** | `RuntimeManager.init()` 启动清理 `.tmp/*.sock` 的 mtime 阈值 |

- 毫秒变量允许 `0`（立即到期 / 立即视为 stale）；秒变量按 `×1000` 转毫秒。
- `LocalChromeManager` 仍保留 `maxSessions`、`idleTtlSec`、`detachedTtlSec`、`maxSessionTtlSec`、`releasedTtlSec` 属性，兼容 `server.js` / bridge 对 `manager.idleTtlSec` 等旧字段的读取；v88 新增 `pressureIdleMs`。
- 构造参数仍可覆盖 env：`maxSessions`、`idleTtlMs` / `idleTtlSec`、`detachedTtlMs` / `detachedTtlSec`、`releasedTtlMs` / `releasedTtlSec`、`maxSessionTtlMs` / `maxSessionTtlSec`、`reaperIntervalMs`、`pressureIdleMs` / `pressureIdleSec`（测试用）。
- `config.js` 快照字段：`browserMaxSessions`、`browserIdleTtlMs`、`browserDetachedTtlMs`、`browserReleasedTtlMs`、`browserMaxSessionTtlMs`、`browserReaperIntervalMs`、`browserPressureIdleMs`、`staleSocketMaxAgeMs`。

### 为什么默认上限保持 5、没有改成 8

v88 选择**槽位压力回收**作为主要手段，`MIRROR_MAX_BROWSER_SESSIONS` 默认仍为 **5**，理由：

1. 现有 v86 配置契约测试（`.lead-chrome-test/v86-browser-slots-test.mjs`）断言默认值为 5；保持默认值不改动既有测试契约。
2. 8GB 机器单 Chromium 约 70–100MB，8 个槽位内存可承受，但 5 个槽位 + 60s 压力回收已经覆盖本次 live 观察到的“5 个 kept 占满、第 6 个失败”场景；需要更大突发余量时**直接设环境变量** `MIRROR_MAX_BROWSER_SESSIONS=8` 即可，无需改代码。
3. 真正的产品语义问题是“满槽时 kept 会话永不释放”，只调大上限会把问题推迟到第 9 个会话；压力回收才是根治。

### 如何调

例如想让 live 测试期间更宽松、任务结束后更快释放：

```bash
MIRROR_MAX_BROWSER_SESSIONS=8 \
MIRROR_BROWSER_IDLE_TTL_MS=600000 \
MIRROR_BROWSER_DETACHED_TTL_MS=120000 \
MIRROR_BROWSER_RELEASED_TTL_MS=30000 \
MIRROR_BROWSER_MAX_SESSION_TTL_MS=3600000 \
MIRROR_BROWSER_REAPER_INTERVAL_MS=5000 \
MIRROR_BROWSER_PRESSURE_IDLE_MS=60000 \
MIRROR_STALE_SOCKET_MAX_AGE_MS=600000 \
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

> **保留语义（v88 确认）**：`server.js` 任务收尾路径（`finalizeTask` 附近）有意调用 `markSandboxSession(id, true)` 并广播 `sandbox.idle`，把沙盒保留 10 分钟（`lastActivityAt` 刷新为任务结束时刻）。**正常无压力时** manager 仍只在 `idle_ttl` 600s 或 `max_ttl` 时回收；`released_ttl` 只在用户 DELETE/显式 `releaseSession`/调用方清除 keep 时触发。v88 不改变这一语义。

### 2.2 槽位满时（`maxSessions`）— v88 两阶段压力回收

`LocalChromeManager.createSession()` 在启动 Chromium 之前调用 `await this.ensureCapacity()`：

1. 若 `sessions.size + creating < maxSessions` 直接通过。
2. **阶段 1**：`await this.reapIdle({ pressure: true })`：
   - 正常按 `max_ttl` / `released_ttl` / `detached_ttl` / `idle_ttl` 回收；
   - 额外以 `pressure_detached` 立即回收**非 `sandboxKeep` 且 `clients===0`** 的会话（按 `lastActivityAt` 从旧到新）；
   - `sandboxKeep === true` 的会话在此阶段**不会**被 pressure 规则回收。
3. **阶段 2（v88 新增）**：若仍满，`reapIdle({ keepPressure: true, limit: needed })`：
   - 只回收 `sandboxKeep === true`、**`clients===0`**、且 `now - lastActivityAt >= pressureIdleMs`（默认 60s）的会话，原因 `pressure_keep_idle`；
   - 按 `lastActivityAt` 从旧到新，**每次只回收补足当前缺口所需的最少数量**（`limit = sessions.size + creating - maxSessions + 1`），不会把全部 kept 会话一次清空；
   - 每次回收记录 `logger.warn('[local-chrome] pressure reclaiming kept idle session', {...})`，并在 manager 上 `emit('pressureReclaim', { sessionId, reason, idleMs, pressureIdleMs, clients })`；
   - **`clients > 0` 的会话无论空闲多久都不会被回收**；正在被 WS 观看/使用的会话安全。
4. 回收后仍满则抛出 `SessionLimitError`（`name=SessionLimitError`、`code=MAX_SESSIONS`），**不会死等**。`server.js` 的 `createErrorToHttp` 已把 `MAX_SESSIONS` 映射为 HTTP 429（`{ok:false,error:'MAX_SESSIONS'}`），无需改 server.js。

`maxSessions` 的检查原本就在 `local-chrome-manager.js` 内（不在 server.js），所以本次已直接在 manager 内实现回收 + 明确错误。

### 2.3 `sandboxKeep` 不被误收（正常路径）

- `sandboxKeep === true` 的会话跳过 `detached_ttl` 和 `pressure_detached`。
- 正常路径（定时 reaper、无槽位压力）只会在 `max_ttl` 或 `idle_ttl`（`lastActivityAt + idleTtlMs`，默认 600s）到期时回收——**10 分钟内无压力不回收**。
- 只有 `ensureCapacity()` 在满槽且阶段 1 回收后仍无空位时，才会启用 `pressure_keep_idle`；空闲阈值默认 60s，可通过 `MIRROR_BROWSER_PRESSURE_IDLE_MS` 调整。
- `sandboxKeep` 由 `server.js` 直接赋值，manager 只读观察，不改 server 语义。

### 2.4 沙盒重用核对（v88）

`server.js` 的 `handleSandboxAcquire()` 在创建新会话前先调用 `sandboxLiveSessionFor(ctx)`（按 tenant+user+conversation 查找 `sandboxStore` 记录的 live session），命中则：

- `manager.touch(existing.sessionId)` 刷新 `lastActivityAt`；
- `markSandboxSession(existing.sessionId, true)` 再次保留；
- 返回 `reused: true`，**不会调用 `manager.createSession()` / `ensureCapacity()`**。

因此同一 (tenant,user,conversation) 的后续任务会复用已有沙盒；即便已有沙盒空闲超过 60s，只要仍在 `SANDBOX_IDLE_TTL_SEC=600s` 内，复用路径先命中并刷新活跃时间，**不会被 `ensureCapacity()` 的压力回收误杀**。`ensureCapacity()` 只会在**另一个会话真正调用 `createSession()`** 且槽位已满时触发；此时被回收的是“其他会话最老的、空闲 ≥60s、且无客户端”的 kept 沙盒，属于预期的压力腾挪，不是复用路径的误杀。测试 `v88-slots2-test.mjs` 模拟了 touch 后压力不回收。

补充：如果 `handleSandboxAcquire` 的审批等待期间该旧会话被其他会话的压力回收删除，审批通过后会再次 `sandboxLiveSessionFor(ctx)` 返回 null，然后正常创建新会话（不会导致任务失败）。`sandboxLiveSessionFor` 在会话缺失时会 `sandboxStore.forgetSession()`。

### 2.5 新增/调整的方法

- `manager.collectReapable(now, { pressure, keepPressure })`：返回 `{session, reason}[]`，纯判断（会更新 `keepObserved/releasedAtMs` 观察状态）；`pressure || keepPressure` 时按 `lastActivityAt` 从旧到新排序。
- `manager.reap(now)`：定时器调用的 fire-and-forget 扫描，返回已安排回收的 `{sessionId, reason}[]`（正常路径，不启用 keepPressure）。
- `manager.reapIdle({ now, pressure, keepPressure, limit })`：异步、等待清理完成，返回每个会话的 `{sessionId, reason, found, removed, cleanupOk, ...}`；支持 `limit` 限制本次最多回收数量；测试和 `ensureCapacity()` 使用。
- `manager.releaseSession(sessionId, { ttlMs })`：见 2.1。
- `manager.ensureCapacity({ now })`：见 2.2；`now` 可注入用于确定性测试。

## 3. 启动时 stale socket 清理（v88）

`RuntimeManager.init()` 在启动 manager 之前调用 `cleanupStaleSockets()`（由 `runtime-manager.js` 导出，便于单测）：

- 扫描 `<MIRROR_ROOT>/.tmp` 下**所有 `*.sock`**（包含 v87 netns 模型代理的 `model-proxy-*.sock`、已退出临时网关遗留的 `mcp-gateway-<port>.sock` 等）；
- 仅删除 mtime 早于 `now - MIRROR_STALE_SOCKET_MAX_AGE_MS`（默认 10 分钟）的条目；
- **保护当前网关自己的 MCP socket**（`config.mcpSocket`，默认 `.tmp/mcp-gateway.sock` 或 `.tmp/mcp-gateway-<port>.sock`；可用 `MIRROR_MCP_SOCKET` 指定），即使它很旧也不会被删；
- 只处理 `*.sock` 文件，不删除日志/数据/测试残留普通文件；
- 目录不存在（首次启动）不报错；
- 返回 `{ dir, maxAgeMs, removed: [...], skipped: [{name, reason}], errors: [...] }`；有删除或错误时 `logger.info('[runtime] stale socket cleanup', {...})`，读取目录失败时 `logger.warn`。
- 说明：NETNS.md §4.6 记录的“SIGKILL 后可能留下 stale socket”现在由网关下次启动自动清理；正常/失败路径仍由 `agent-runner.js` 的 `cleanupModelProxy()` 即时删除。

reaper 相关：`LocalChromeManager.init()` 会 `logger.info('[local-chrome] reaper config', { maxSessions, reaperIntervalMs, idleTtlMs, detachedTtlMs, releasedTtlMs, maxSessionTtlMs, pressureIdleMs })`；定时扫描仍为 5s（`MIRROR_BROWSER_REAPER_INTERVAL_MS`），每次回收有 `reaping session` 日志，压力回收 keep 会话额外有 `warn` + `pressureReclaim` 事件。

## 4. 可观测

- `GET /api/mirror/health` 已由 `server.js` 暴露 `activeSessions`（`manager.listSessions().length`）与 `maxSessions`（`manager.maxSessions`）。
  - v88 核对：`RuntimeManager` 构造时已把 `this.local.maxSessions` / `this.local.idleTtlSec` 暴露到自身（`runtime-manager.js` 27–35 行，v86 后续修复），health 现在反映 local-chrome 的真实上限（默认 5）。
- `manager.listSessions()` 原有 `createdAt`、`expiresAt`、`lastActivityAt`、`sandboxKeep`、`idleTtlSec`、`clients`，v86 新增 `detachedTtlSec`、`releasedTtlSec`、`maxSessionTtlSec`，以及存在时的 `releasedAt`、`detachedSince`。
- `manager.getSummary()` 返回 `{activeSessions, maxSessions, creating, idleTtlMs, detachedTtlMs, releasedTtlMs, maxSessionTtlMs, reaperIntervalMs, pressureIdleMs, sessions}`。目前 server.js 的 `/api/mirror/health` 尚未调用它；接入只需在 health 响应里加 `browser: manager.local?.getSummary?.()` 或等价字段（需改 server.js）。
- 压力回收事件：`manager.on('pressureReclaim', ({ sessionId, reason, idleMs, pressureIdleMs, clients }) => ...)`；也可从网关日志 `[local-chrome] pressure reclaiming kept idle session` 观察。

## 5. 未做 / 需要 server.js 或 runtime-manager 的后续改动

1. **任务结束立即释放**：产品明确保留 10 分钟（`server.js` 有意 `markSandboxSession(id, true)`），v88 **没有**改成任务结束立即释放；`released_ttl` 只在用户回收/显式清除 keep 时生效。若将来产品要改为任务结束快速释放，需在 server.js 的 done/failed/cancel/timeout 收尾路径调用 `markSandboxSession(id, false)` 或 `releaseSession`。
2. **health 展示完整 local 摘要**：`getSummary()` 已含 `pressureIdleMs`，但 health 尚未接入（需改 server.js，范围外）。
3. **`SANDBOX_IDLE_TTL_SEC` 硬编码 600（server.js）**：若调整 `MIRROR_BROWSER_IDLE_TTL_MS` 不等于 600s，需让 server 的复用判断/广播 TTL 读取 manager 的 idle TTL，否则会出现 server 认为可复用但 reaper 已回收（或反之）的偏差。`MIRROR_BROWSER_PRESSURE_IDLE_MS` 不影响复用判断（复用路径先 `touch`）。
4. **README 环境变量表**：`mirror-gateway/README.md` 仍写 `MIRROR_MAX_SESSIONS` 默认 3、旧 TTL 名；本次未改 README（不在可写范围），以本文件为准。
5. **Docker 模式**：`container-manager.js` 的 `maxSessions`/TTL 逻辑未改，仍只读 `MIRROR_MAX_SESSIONS`/`MAX_SESSIONS` 与旧秒级变量；新 `MIRROR_BROWSER_*` 变量只作用于 local-chrome manager。
6. **stale socket 清理范围**：只清 `.tmp/*.sock`；`agent-runner.js` 在路径过长时回退到 `os.tmpdir()/mirror-model-*.sock` 的兜底 socket 不在本次清理范围（正常路径会即时删除，SIGKILL 残留需手工清理或后续扩展）。
7. **未做 live/真实 Chromium 验证**：按要求未重启 :8790、未创建真实会话；验证为 mock/单元测试 + 离线回归。

## 6. 验证

```bash
node --check mirror-gateway/local-chrome-manager.js
node --check mirror-gateway/config.js
node --check mirror-gateway/runtime-manager.js
node --check .lead-chrome-test/v88-slots2-test.mjs
node .lead-chrome-test/v88-slots2-test.mjs   # 31/31 checks passed
node .lead-chrome-test/v86-browser-slots-test.mjs  # 47/47 checks passed (回归)
node tests/run-all.mjs                              # 25/25 test files passed
```

`v88-slots2-test.mjs` 覆盖：

- config 默认值（`browserPressureIdleMs=60000`、`staleSocketMaxAgeMs=600000`、`browserMaxSessions=5`）与 env 覆盖、0 值；
- manager 默认上限 5 / 默认压力阈值 60000，构造 `pressureIdleMs` / `pressureIdleSec` 覆盖、env 读取、`getSummary().pressureIdleMs`；
- 满槽压力回收 kept 空闲会话（阈值边界：`idle === pressureIdleMs` 回收，`pressureIdleMs - 1` 不回收并抛 `MAX_SESSIONS`）；
- `clients>0` 的 kept 会话永不回收；
- 阶段 1 先回收非 keep detached 会话、fresh kept 保留；
- 只回收补足缺口所需的最老 kept 会话（`limit`/最旧优先）；
- 正常路径无压力不回收（`reapIdle` 599999ms 保留、600000ms 才 `idle_ttl`；`pressure=true` 单独也不碰 keep）；
- 复用路径 `touch` 刷新活跃时间后不被压力误杀；
- `pressureReclaim` 事件与 warn 日志；
- stale socket 清理：超龄 `model-proxy-*.sock` / `mcp-gateway-<port>.sock` 删除、fresh 保留、保护当前 mcp socket、非 `.sock` 文件不删、目录不存在不报错、`maxAgeMs=0` 删除剩余 socket、env 默认值。

测试不启动真实 Chromium、不访问网络、不触碰 :8790。
