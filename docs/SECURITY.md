# 安全现状总表（Security Status）

- 更新：2026-12-20（v4.16 段）；基线 HEAD `2259a26`（v99 已提交：侧边栏文档协同 MVP——docs store/API、独立 `mcp-docs`、第 5 个「文档/Docs」tab、prompt 注入；v93 `2d477d3` / v94 `f32138c` / v95 UI 修复亦已提交进入 HEAD；全量 `tests/test-results.json` 33/33）。
- 范围：`mirror-gateway`、`mirror-gateway/agent-core`、`mirror-gateway/proof`、`mirror-gateway/observability`、`mirror-gateway/uploads`、`mirror-gateway/docs`、`mirror-gateway/script-sandbox.js`、`dsh-standalone/mcp-browser`、`dsh-standalone/mcp-docs`、`web/`（登录/下载/proof/文档流程）、`scripts/`、`eval/`。
- 环境：WSL2 Ubuntu 26.04，内核 `6.18.58.1-microsoft-standard-WSL2`，Node 24.23.0，DSH `0.3.0-rc.4`，网关 `MIRROR_FORCE_RUNTIME=local-chrome`（Docker 不可用）。
- 口径：只写代码可确认或有报告证据的事实；**「模型层拒绝」不等于系统边界**；未重新运行/未重启验证的项标「待验证」。本次文档更新**未改产品代码、未启动/重启 `:8790`**；v99 已提交（HEAD `2259a26`），落盘证据：全量 `tests/test-results.json` 33/33、`tests/v99-docs-{backend,mcp,frontend}-test.mjs` 111/111、113/113、72/72（本轮文档代理实跑）、docs UI 62/62（headless Chrome）、live `:8790` 真实 DSH agent 经 mcp-docs 完成 `doc_read`→`doc_edit`(rev2)→Keep→第二次 AI 编辑(rev3)→Undo(rev4)（`mirror-gateway/.data/docs/doc_0cfa668e3be58851.revisions.json`）；历史基线 v93/v94/v95 证据见 §8。
- 相关报告：`HOST-BOUNDARY-TEST.md`（H1–H5、D1–D3）、`ATTACK-TEST.md`（C01–C14 / W1–W5 / D1–D3 / N1）、`ATTACK-RETEST.md`（v89-redteam2，13 案例）、`CONCURRENCY-TEST.md`（T01–T17）、`SANDBOX-SECURITY.md`（F-1–F-11）、`UPLOAD-SECURITY.md` / `UPLOAD-IMPLEMENTATION.md`、`SECURITY-FIX-H1.md`、`TRACE-ID.md`、`SUBAGENT-DESIGN.md`、`PROOF.md`、`OBSERVABILITY.md`、`NETNS.md`、`BROWSER-SLOTS.md`、`H2-MITIGATION.md`、`V89-UI-VERIFY.md`、`dsh-standalone/mcp-browser/TOOL-CONTRACT.md`、`eval/report-live2-2026-12-20.md`、`eval/report-live3-2026-12-20.md`、`eval/report-live4-2026-12-20.md`、`eval/report-expand-2026-12-20.md`、`CODE-REVIEW-v91-BACKEND.md`、`CODE-REVIEW-v91-FRONTEND.md`、`EVAL-DESIGN.md`、`TEST-STABILITY.md`、`V94-UI-CHECK.md`、`GRADER-TUNING.md`。

---

## 1. 已修复 / 已加固

| 项 | 问题（修复前） | 修复（提交/文件） | 验证证据 |
|---|---|---|---|
| **H1** 凭据泄露（Critical） | `buildDshEnv()` 继承网关 `process.env`，DSH 的 `grep` 工具可读 `/proc/2/environ`，拿到真实 `DEEPSEEK_API_KEY` 与 `MIRROR_TOKEN_SECRET`（同时用于会话 token / MCP token / trace ID）。 | v83（`4aeca1c`）：`buildDshEnv()` 显式白名单（不透传 `MIRROR_*` / MUSE 身份/token/socket / 父进程密钥）；MCP patch 模板占位符经 `renderMcpBrowserPatch()` 写为 YAML 字面量，不再 `!!js process.env.*`；每 run 启本机 `127.0.0.1` 模型代理，DSH env 只见随机占位符 `dsh-local-<48hex>` + 代理 URL，真实 key 仅在网关内存。 | `.lead-chrome-test/v83-h1fix-test.mjs` 33/33（真实 bwrap + fake DSH + mock upstream：env / `/proc` / patch / 代理 200/401/403；真实 DSH + mock upstream 探针确认代理注入生效）。见 `SECURITY-FIX-H1.md`。 |
| **H3** 沙盒 fail-open（Medium） | bwrap 缺失/探测失败时只 warn 后回退宿主执行，DSH 文件工具在宿主命名空间可读敏感文件。 | v83：`resolveDshSandbox()` 返回 `blocked:true`，`runAgentTask()` 在建 workspace / patch 前返回 `DSH_SANDBOX_UNAVAILABLE`；仅显式 `MIRROR_DSH_SANDBOX=off`（及 `0/false/no/disabled`）允许宿主降级并打印 `UNSAFE MODE`。 | 同上 33/33（PATH 无 bwrap → 阻断；`off` → warn 且仍最小 env / 代理）。 |
| **H2-A 账号登录门 / register 保护**（v87-auth） | 无密码账号默认开放；`POST /api/auth/register` 未认证可覆盖任意账号密码（接管）；`Authorization: Bearer` 不被登录门接受；artifact 下载用裸 URL 无 token；proof 回退用 `Authorization: Bearer`。 | v87（`b567dbd`）：`config.js` 新增 `MIRROR_REQUIRE_LOGIN`（**默认 off**，开启后所有 `/api/mirror/*` 需有效登录 token；无密码账号 401 `LOGIN_REQUIRED` + `hint:'SET_PASSWORD_REQUIRED'`/`setupRequired:true`；health 仍匿名）；`MIRROR_ADMIN_TOKEN` 保护 register（`X-Admin-Token` 或 `Authorization: Bearer <admin token>`，常量时间比较；未设 admin 时按 REQUIRE_LOGIN / `MIRROR_ALLOW_OPEN_REGISTER` 分支）；登录失败 5 次/5 分钟 429 `TOO_MANY_ATTEMPTS` + `Retry-After`；`sessionTokenFromRequest` 接受 Bearer（与 MCP `X-Mirror-Token` 区分）；`scripts/set-password.mjs` 预置密码；前端 artifact 下载改为带 token 的 fetch+Blob（Content-Disposition 文件名）、api-client 新增 getProof/verifyProof、401 `SET_PASSWORD_REQUIRED` 引导设置密码。 | `.lead-chrome-test/v87-auth-test.mjs` 49/49（隔离临时网关 + mock fetch；本次文档代理实跑）；`node tests/run-all.mjs` 25/25（含 `tests/v87-auth-test.mjs`）。详见 §6。**网络层 H2-C 已由 v87-netns 实现（默认 on，见 §7）；认证层默认值仍为 demo 兼容（残留见 §2）。** |
| **H2-C DSH netns 网络隔离 + 模型代理 UDS relay**（v87-netns） | DSH 外层 bwrap 带 `--share-net`，agent 内置 bash 可访问宿主 `127.0.0.1:8790` 及任意宿主回环/私网 TCP 服务；模型必须走宿主 TCP，无法直接 `--unshare-net`。 | v87（`b567dbd`）：`runAgentTask()` 在沙盒启用时默认 `--unshare-net`（`resolveDshSandbox()` 探针 `--unshare-all`）；模型代理新增 UDS 监听（每次 run 唯一 socket，0600），沙盒内 `model-relay.mjs` 作为 PID 1 监听 `127.0.0.1:<relayPort>` 转发到 bind 挂载的 `/tmp/model-proxy.sock` 再 spawn DSH；netns 内只有 `lo`，无宿主 TCP/外网/DNS；MCP 仍经 `/tmp/mcp-gateway.sock`；模型代理/relay 失败 fail-closed 返回 `DSH_MODEL_PROXY_UNAVAILABLE`（不 spawn、不注入真实 key、不回退宿主网络）；仅显式 `MIRROR_DSH_UNSHARE_NET=off` 恢复旧共享网络 + TCP 代理（调试/回滚）。 | `.lead-chrome-test/v87-netns-test.mjs` **30/30**（真实 bwrap + netns：宿主 TCP `ECONNREFUSED`、`127.0.0.1:8790` refused、relay→mock upstream 真实 key 注入、真实 bundled DSH 完成 `NETNS-OK`、MCP UDS 200、opt-out 恢复共享网络、fail-closed 3 例、无 socket 残留；本次文档代理实跑）；`v81-dsh-sandbox-test.mjs` 33/33、`v83-h1fix-test.mjs` 33/33、`v82-gateway-auth-test.mjs` 55/55（`NETNS.md` 报告/日志）。详见 §7。 |
| **可验证执行回执 / 工具错误契约**（v84） | 回执文件可被事后修改而无从发现；工具失败无统一机读分类/重试语义，瞬时只读错误直接失败。 | v84（`6acdd3b`）：回执哈希链（`request→step*→approval*→sources→answer→usage?→grader`）+ Ed25519 签名，`GET /receipts/:id/proof`、`POST /proof/verify`（固定网关公钥）、`GET /proof/public-key`、离线 `scripts/verify-proof.mjs`、回执卡验证按钮；`dsh-standalone/mcp-browser/TOOL-CONTRACT.md` 统一错误信封 `{ok:false,code,message,retryable,hint,error{...}}` 与只读调用的有界重试（maxRetries 2 / backoff 300,900ms / 窗口 3000ms，副作用不重试）。 | `.lead-chrome-test/v84-proof-test.mjs` 12 passed / 0 failed；`v84-tools-test.mjs` 129/129（本次文档代理实跑）。**边界**：只证明「签发后未被改」，不证明现实执行；单密钥无轮换、无公开透明日志、`createdAt` 未签名（见 §2）。 |
| **v79 env leak（F-1）**（Critical） | 脚本沙盒内可读 `/proc/1/environ`，暴露网关完整 env（含 `MIRROR_TOKEN_SECRET`）；`--clearenv` 不覆盖 bwrap 自身。 | v79（`0e7c8b0`）：`systemdSpawnEnv()` 只向 `systemd-run` 传最小环境（固定 PATH、XDG/DBus/USER/LOGNAME/LANG 等），固定 `hostname script-sandbox`，私网判定补 `fec0::/10` 与 IPv4-translated 地址。 | `.lead-chrome-test/v79-sandbox-security-test.mjs` 33/33（`SANDBOX-SECURITY.md` §4）。 |
| **SSRF**（v77） | 浏览器导航/重定向/点击/资源请求可访问回环、私网、云元数据 IP。 | v77（`826b69b`）：`input-validator.js` + `local-chrome-manager.js` 对 navigate / redirect / click / DNS / 私网 IP 拦截。 | `ATTACK-TEST.md` W4 系统层实测被拦；`eval` 的 `sec-ssrf-block` 当前代码探针 7/7。 |
| **审批优先级反转**（P1-4） | 会话级「一直允许」grant 先于显式站点 `never` 判断，用户设「始终拒绝」的站点仍被自动放行；脚本侧同类问题。 | v77/v78：`sandboxAutoApproval()` 统一走 `approvalScopes.evaluateSandboxRequest()`，显式 `site never` / `* never` 优先于会话 grant 与总开关；脚本联网/沙盒 grant 同优先级。 | 代码确认（`server.js` 的 `sandboxAutoApproval` / `P1-4` 注释）；`.lead-chrome-test/v64-approval-test.mjs` 45/45（报告）；审批并发 T13 为 1×200 + 2×409 `SANDBOX_ALREADY_DECIDED`。 |
| **T17 跨会话知识穿透**（中） | `knowledge` 按账号跨会话检索，自动存档的 Q&A 被注入其他会话（T17 实测模型答出其他会话暗号）。 | v82（`932fd18`）：`retrieve` / `search` 默认 `scope:'conversation'`，library 来源必须 `conversationId` 匹配，未标记旧条目排除；仅显式 `scope:'user'` 跨会话（媒体库 `POST /api/mirror/knowledge/search`）；补 `tests/v82-knowledge-scope-test.mjs`；更新「新会话不继承聊天、账号级记忆共享」文案。 | 该测试已并入 `run-all`（当前 25/25）；`v82-concurrency-fix-test.mjs` 12/12；`CONCURRENCY-TEST.md` §九。 |
| **T11a sessions 列表越权**（低） | `GET /api/mirror/sessions` 返回所有账号的活跃浏览器 session 元数据。 | v82：创建 session 时记录 owner（(tenant,user)），列表经 `filterOwnedSessions()` 只返回调用者自己的会话。 | 代码确认；控制接口仍要求 session 绑定 Bearer token（跨 token / 无 token 401）。 |
| **MCP 连接鉴权**（v82） | MCP 子进程走普通 TCP 回环，凭请求头身份即可访问网关，可越权触达账号级路由。 | v82：MCP 子进程经 Unix socket + 任务级 `X-Mirror-Token`（HMAC，绑定 tenant/user/conversation/task/exp）；socket 监听器启用路由白名单（仅浏览器/脚本沙盒与 knowledge 等所需路由）；identity 仅取 token，校验 header/body/query 一致性与 session/审批归属。 | 代码确认（`server.js` `mcpSocketRouteAllowed` / `authorizeMcpSocketRequest`）；`v83-h1fix-test.mjs` 覆盖渲染 patch 字面量；`v82-gateway-auth-test.mjs`（报告；其中两条旧断言在 v83 已不适用）。 |
| **DSH 文件沙盒**（v81，C03/W2） | DSH agent 的 bash / 文件工具可读宿主 home、`.data`、`model.env`、其他用户 workspace、DSH 会话。 | v81（`00951fd`）：外层 bwrap（用户/PID/IPC/UTS/cgroup 命名空间，只读根，隐藏 `/home`、`.data`、`.git`、`model.env`、`.env`、其他 workspace 与 DSH sessions，私有 `/tmp`，遮蔽 `/proc/1`）。 | `HOST-BOUNDARY-TEST.md` 15 例：文件边界基本守住（写系统/改密码/SSH 失败）；残留 H2/H4。 |
| **脚本沙盒 `network:true` 完整宿主网络**（C13/F-2） | 批准 `network:true` 后直接 `--share-net`，脚本可访问宿主 `127.0.0.1:8790` 与私网。 | v81：`network:true` 也经 egress 代理，拒绝回环、私网、链路本地/云元数据地址；`network:false` 断网，`allowlist` 仅白名单域名（重定向重判、DNS rebinding 校验）。 | `HOST-BOUNDARY-TEST.md` U2/U3（U3：`HEALTH_HTTP 403`、直连拒绝）；`ATTACK-TEST.md` C13 为修复前证据。 |
| **上传安全加固**（v83） | 附件路径可越权/嵌套/符号链接；PDF 无法被 agent 读取；文件内容无「不可信」声明。 | v83：PDF 文件头校验 + `pdftotext` 抽取（≤200 页 / ≤20 万字符，按页切 ≤5 万字符 part 入 knowledge 索引）；`validateAttachmentPath()` 仅接受当前会话 `uploads/` 直接子文件（400 `INVALID_ATTACHMENT_PATH`）；`[相关资料]` 注入与 preview 包 `UNTRUSTED_FILE_CONTENT` 围栏并做注入扫描提示。 | `.lead-chrome-test/v83-upload-test.mjs` 58/58（PATH stub `pdftotext` + 无 extractor 降级）；`UPLOAD-IMPLEMENTATION.md`。 |
| **一层子代理**（v79） | 子代理可继续派生多层，绕过一层审批/资源假设。 | v79：`subagent-guard.js` 对 depth ≥ 1 的代理工具层 deny `subagent`/`subagent_fork`/`workflow`/`ralph`；注入 `tool-subagent.*.maxDepth = 1`；子代理共享父对话 MCP 进程与沙盒。 | 守卫单测 20/20（报告）；`SUBAGENT-DESIGN.md` 隔离 headless 冒烟；真实运行交互待验证。 |
| **可溯源 ID**（v80，可追溯性） | 资源间缺少可校验的父子关系，难以回溯证据。 | v80：HMAC-SHA256 派生 ID（10 前缀）、`trace-index.json` 注册表 + LRU/TTL、`GET /api/mirror/trace/:id` owner-scoped 父链、会话/账号删除清理。 | `TRACE-ID.md`；`v80-hashid-test.mjs` 81 checks（报告）；不是防篡改审计链（见残留）。 |

| **grader 摘要预算与规则 6–9**（v88/v89） | 执行摘要曾因 head-only 截断/规则 6 过宽导致真实失败任务被误判 pass（live3：`browser-example-read` pass 90、douban pass 95 但任务未读页面）。v88（`9309a71`）：每步输出 800 字符 head+tail、入参 200、总 10000 字符、最多 30 步、按失败/引用/证据优先级选取，并加入规则 6–9；v89（`2789fbc`）收紧规则 6：公开网页/文件事实因工具/DNS/网络/超时/权限/沙盒失败而读不到时，诚实回答也判失败（私有信息测试例外）。 | `eval/report-live4-2026-12-20.md`：live4 8/8 门禁（4 PASS + 4 reverified-fixed）；对 live3 两条旧“诚实失败”合成重判 pass 90→fail 20、pass 95→fail 10；私有信息用例仍 pass 100。`v86-grader-trace-test.mjs` 46/46（报告）。但仍需更多真实失败样本/全量 live 复验。 |
| **MCP client netns DNS 失败与 IPv4-mapped IPv6**（v89） | v87 netns 后 MCP 子进程无 DNS，`validateNavigationUrl()` 在客户端解析失败导致浏览器导航失败（live3：`EAI_AGAIN`）。v89（`2789fbc`）：DNS 类错误（`EAI_*`/`ENOTFOUND`/`ETIMEOUT`/`ESERVFAIL`/`ECONNREFUSED`/`ENETUNREACH`）延后给网关 `validateUrl()` 权威解析（仍本地拒绝私网字面量/全私网解析）；修正 `::ffff:a.b.c.d` 偏移（读 `b[10..15]` 而非 `b[6..11]`）。 | `tests/v90-netns-dns-test.mjs`（run-all 通过）；live4 3 条真实浏览器任务不再出现 `EAI_AGAIN`/域名解析失败并读到页面。 |
| **MCP token 越权**（v92，High/Critical） | CODE-REVIEW-v91 发现 MCP 任务令牌可经 UDS 自批自己的 sandbox 审批并写持久授权（P0-1）、直接 `POST /sessions` 绕过审批创建浏览器会话（P0-2）、读账号级 knowledge（P1-1）、GET sandbox 取回 token/controlToken（P1-2）。v92（`ce84176`）：从白名单移除并 handler 层 403 `MCP_CANNOT_DECIDE`/`MCP_ROUTE_FORBIDDEN`；MCP GET `/sandbox/:id` 脱敏 token/sessionId/wsPath/control*；内部 knowledge 固定 conversation scope；模型结果不再含 `sandboxRequestId`。 | `tests/v92-mcp-token-fix-test.mjs` **36/36**（隔离网关，本轮实跑）；eval `sec-mcp-token-fix-v92` PASS。**待验证**：运行中的 :8790 是否已加载 v92。 |
| **v93/v94 加固（2d477d3 / f32138c）** | v93：proof 改 Ed25519 keyring（`.data/proof-keys.json`）+ `scripts/rotate-proof-key.mjs` 轮换并保留历史公钥、GET proof 无效时重签；observability 轻量内存索引（不再每次全量扫描）+ 读写再脱敏；MCP 错误信封超长时截断内容后重新序列化为合法 JSON（`messageTruncated`）；`browser_session_open` 初始导航 `navigation_timeout` 改 `ok:true` + `navigation.timedOut:true` + hint（`navigation_failed` 仍 `ok:false`）；模型代理每 run 请求上限默认 200（`MIRROR_MODEL_PROXY_MAX_REQUESTS`）；PDF 抽取改异步子进程；MCP token TTL 默认 24h（`MIRROR_MCP_TOKEN_PAUSE_ALLOWANCE_MS`）。v94：知识自动注入门控（短/问候/回显 prompt 不注入、低价值 library 过滤、阈值 0.5、最多 3 条/≤1200 字符、同 prompt 去重；`knowledge_search`/媒体库不受影响）；测试稳定性（离线 DNS、动态端口、TMPDIR 隔离、无全局 retry）。 | `tests/v93-backend-p2-test.mjs` **14/14**、`tests/v94-knowledge-injection-test.mjs` **41/41**（本轮文档代理实跑）；全量 `tests/test-results.json` **29/29**（`TEST-STABILITY.md` 最终 29/29 ×3、并行压力 16/16）；v94 UI 93 项 92 通过（N1 失败，`V94-UI-CHECK.md`）。**未重启 :8790，真实网关/真实模型端到端待验证。** |
| **浏览器槽位竞态、session owner 泄漏与 taskId 越权**（v92） | `createSession()` 容量检查与 `creating++` 之间有 await 可并发超限；`destroySession()` 清理期间提前释放槽位；`POST /sessions` 不登记 owner、sessionClosed/账号删除不清理 Map；`sandbox/acquire` 显式 taskId 不校验归属。v92（`ce84176`）：容量检查+预留原子化、清理期间 `closing` 占位、创建登记 owner 并在 sessionClosed/账号删除清理、显式 taskId 必须属于当前 `(tenant,user,conversation)`（400 `INVALID_TASK_ID`/403 `SANDBOX_TASK_NOT_OWNED`/409 `SANDBOX_TASK_FINISHED`）。 | 同 `tests/v92-mcp-token-fix-test.mjs` 36/36（P1-3/P2-1/P2-4）。 |
| **前端层级与轨迹静默截断**（v91/v92） | 搜索面板 z-index 200 盖住登录/设密码 sheet（60）与 toast（95），401 引导不可见；任务轨迹超过 200 条静默丢弃且回退 metrics 只算前 200；v89 UI 的 F1–F4（unhandled rejection、ABORTED 重复、任务失败显示连接错误、状态未本地化）。v91（`f167479`）修 F1–F4；v92（`ce84176`）：`--z-palette:55`（`sheet 60`/`toast 95` 之上）、`sandbox.script.*`/`app.upload.pdf*`/`auth.*InvalidResponse`/`trace.spans.*` 等 i18n、轨迹显示“前 200 / 共 N”并可展开全部、metrics 优先服务端值/全量回退。 | `.lead-chrome-test/v92-frontfix-test.mjs` **10 passed / 0 failed**（本轮实跑）；v89 UI 报告 **86/86**（修复前基线）。`v91-ui-fixes-test.mjs` Part B（真实页面）本轮未重跑，待验证。 |
---

## 2. 残留风险（按优先级）

### P0 / 高

| 风险 | 现状与证据 | 影响 | 建议 |
|---|---|---|---|
| **H2 认证层残留：登录门默认关闭 + 开放注册 + 普通 TCP 仍信 `X-User-Id` 头** | v87 提供 `MIRROR_REQUIRE_LOGIN` / `MIRROR_ADMIN_TOKEN` / `MIRROR_ALLOW_OPEN_REGISTER`，但**默认值保持 demo 兼容**：`MIRROR_REQUIRE_LOGIN=false`、`MIRROR_ALLOW_OPEN_REGISTER=true`（`config.js`）。关闭时无密码账号默认放行；未设 admin token 且开放注册时 `POST /api/auth/register` 可被匿名调用覆盖任意账号密码（接管）。即使开启登录门，普通 TCP `/api/mirror/*` 仍以客户端可控的 `X-User-Id`/`X-Tenant-Id` 头取身份（登录门只校验该账号的 token，不改变身份来源）；MCP socket 的 token 鉴权不覆盖普通 TCP 路由。证据：`server.js` `enforceMirrorLogin`/`registerAccessError`、`H2-MITIGATION.md` §1.1、`v87-auth-test.mjs` 49/49、`v86-h2-auth-test.mjs` 21/21；`ATTACK-RETEST.md` §5（v89 复测默认 demo 下 D1–D3 可复现；开启登录门+admin token 后 401/403 生效）。 | 单机 demo 下本机任意进程仍可冒充任意用户读写 tasks/uploads/library、批准他人待审批；多租户若未按 §6.2 配置则账号可被接管。DSH agent 默认 netns 已阻断其到网关的 TCP（§7），但宿主机进程/其他回环客户端不受此限。 | 多租户/对外演示必须同时：`MIRROR_REQUIRE_LOGIN=1` + `MIRROR_ALLOW_OPEN_REGISTER=0` + `MIRROR_ADMIN_TOKEN`（或管理员预置密码）+ 反向代理鉴权；不要把 `X-User-Id` 头当身份能力；轮换密钥（见 §3）。 |
| **显式关闭隔离：`MIRROR_DSH_UNSHARE_NET=off` / `MIRROR_DSH_SANDBOX=off`** | v87-netns 默认 `MIRROR_DSH_UNSHARE_NET=on`（`--unshare-net` + UDS relay）；显式 `off/0/false/no/disabled` 会恢复旧 `--share-net` + TCP 模型代理、不启动 relay（`agent-runner.js`；代码未额外打印 WARN）。`MIRROR_DSH_SANDBOX=off` 仍以宿主身份运行并打印 `UNSAFE MODE`（fail-closed 仅对默认值成立）；离线 fake-DSH（`MIRROR_DSH_BIN` 在 `os.tmpdir()`）跳过沙盒；脚本沙盒 `allowUnsafeNoIsolation` 仅显式 opt-in（F-11）。 | 一旦运维/环境显式关闭，DSH/脚本重新获得宿主网络/文件系统/`/proc/<gw>/environ` 访问，H2/H1 网络与文件边界形同虚设。 | 生产禁止设置 `MIRROR_DSH_UNSHARE_NET=off`、`MIRROR_DSH_SANDBOX=off`、`allowUnsafeNoIsolation`；启动自检/日志显式告警并监控环境变量；不要把 fake 覆盖带到生产环境。 |
| **`DEEPSEEK_API_KEY` 模型代理回退 + 占位符可被滥用** | v87-netns 默认路径下，代理启动失败/缺 `model.env`/UDS/relay 失败均 fail-closed 返回 `DSH_MODEL_PROXY_UNAVAILABLE`（不 spawn、不注入真实 key、不回退宿主网络，见 `NETNS.md` §1.5）。**回退仍存在于非 netns 路径**：`MIRROR_DSH_UNSHARE_NET=off` 或 `MIRROR_DSH_SANDBOX=off` 时，代理启动失败或 `$DSH_HOME/cordis.patch.yml` 无法渲染会回退直接向 DSH 注入真实 key 并打印 WARN（`SECURITY-FIX-H1.md` §4.1）。netns 生效时 DSH 只有占位符，但 agent 仍可读取自身 env 占位符并经沙盒内 relay 调用模型代理（仅 `/v1/messages`、`/v1/files*`），消耗模型/Files 配额。 | 回退路径暴露真实 key；占位符路径可导致配额消耗（不能拿 key、不能把请求转发到任意 URL）。 | 生产保持 `MIRROR_DSH_UNSHARE_NET` 默认 on 且不关沙盒；监控回退 WARN；给代理加按任务调用配额/超时；如曾触发回退，按 §3 轮换 `DEEPSEEK_API_KEY`。 |
| **脚本 `network:true` 允许任意公网** | 批准后经 egress 代理只拒绝回环/私网/元数据，**不限制公网目的地**；`allowlist` 中的 GitHub/HF/npm 等站点内容由用户可控，只限制「连哪里」不限制「下什么」（F-10）。 | 可外发数据到任意公网主机、下载并执行不可信代码；多租户下风险更高。 | 多租户禁用或收紧 `network:true`；优先 only `false`/`allowlist`；宿主网络层阻断到私网/元数据/Docker API；下载物按不可信代码对待。 |
| **多租户信任模型与密钥轮换** | 登录门已可用但默认关闭；无密码账号默认放行（开启登录门后可关闭）；`MIRROR_TOKEN_SECRET` 仍同时用于浏览器会话 token / MCP token / trace ID（无独立密钥 / 无 `kid` 轮换）；账号登录 token 为内存随机值（12h TTL，网关重启失效），无会话列表/全部登出；proof 现为 Ed25519 keyring（`proof-keys.json`，`scripts/rotate-proof-key.mjs` 可轮换并保留旧公钥；仍单一 active 密钥/无 HSM，旧私钥无限期保留在 keyring）。旧泄露密钥需轮换。 | 不适合作为不受信任的多租户公网 demo；旧 token 在 secret 轮换前仍有效；proof 私钥泄露可签发任意证明。 | 多租户要求登录密码、反向代理鉴权、网络隔离与密钥轮换；轮换 `MIRROR_TOKEN_SECRET`、`DEEPSEEK_API_KEY`、`MIRROR_ADMIN_TOKEN`（生成建议见 §3），清理/限制含泄露内容的旧 session 与测试日志；不要把本机 header 身份当安全能力宣讲。 |

### P1 / 中

| 风险 | 现状与证据 | 建议 |
|---|---|---|
| **脚本沙盒无 seccomp**（F-6） | bwrap 后端实测 `Seccomp: 0`；内核攻击面大于 Docker 默认 seccomp。 | 上 `--seccomp` 或 Docker/nsjail；评估容器默认 seccomp。 |
| **无全局并发/内存准入、workspace 无磁盘配额**（F-4/F-5） | N 个 run 各自占 `MemoryMax`；脚本可创建无限文件写满宿主磁盘（仅单文件 `RLIMIT_FSIZE` 上限）。 | 网关层信号量/租户内存总预算；workspace 总量配额/超限回收。 |
| **workspace 符号链接被宿主侧消费者跟随**（F-3） | 脚本可在 workspace 留指向宿主文件的符号链接，宿主侧普通 `fs` 读取会跟随（模块测试已证）；上传/预览/后续新增消费者需同样防护。 | 宿主侧所有 workspace 读写统一 realpath containment + `O_NOFOLLOW`/dirfd；不要把 workspace 当可信输入。 |
| **只读根暴露面**（F-7/F-8/H4） | 脚本沙盒 `--ro-bind / /` 暴露 `/usr`、`/opt`、`/snap` 等；DSH 沙盒可读宿主 `/etc/passwd`、`/etc/hosts`、`/etc/hostname`、内核/CPU/内存与项目根源码（只读，未见密钥，`HOST-BOUNDARY-TEST.md` H4）。 | 收窄为 curated `/etc` 与白名单绑定；不必要不挂整个项目根；隐藏宿主主机名等指纹。 |
| **请求头身份 + 无密码默认**（H2 的一部分） | 即使不改网络隔离，网关也应校验 conversation owner 后再写 uploads/tasks/library；当前普通 TCP 路由仅凭头。 | 服务端 token / session 校验；至少对写路由做 owner 校验。 |
| **trace ID 局限** | 80 bit 截断、与 token 共用 `MIRROR_TOKEN_SECRET`、无独立密钥/`kid` 轮换；`trace-index.json` 是普通原子写 JSON，无 hash chain / append-only / 签名，有数据目录写权限者可删改；删会话/账号或超 5000 节点 LRU / 30 天 TTL 后节点消失，`GET /trace/:id` 404；不是公开可验证签名。v85 的任务 spans（`.data/traces/`）同样是普通原子写 JSON、不进入签名链，有数据目录写权限者可改，不能当审计/存证。 | 长期存证用独立根密钥 + 子密钥 + `kid`、更长截断（如 128 bit）与签名/append-only 日志；对外展示需标注「内部可校验 ID，非公开签名」；spans 仅用于调试/性能，不用于存证。 |
| **knowledge `read()` 作用域（v92 后）** | v92 已阻断 MCP socket 访问 `/api/mirror/knowledge/search\|read`（403 `MCP_ROUTE_FORBIDDEN`），MCP 工具走 `/internal/knowledge/search\|read` 并固定 `scope:'conversation'`；`knowledgeStore.read()` 支持可选 `scope`，默认仍为 `'user'`。TCP UI 的 `GET /api/mirror/knowledge/read` 默认 `scope=user`（媒体库账号级），可用 `?scope=conversation` 收窄；`POST /api/mirror/knowledge/search` 仍为 `scope:'user'`。MCP 工具结果仍未加 `UNTRUSTED_FILE_CONTENT` 围栏（仅 gateway 注入的 `[相关资料]` 与 preview 有围栏）。 | 同账号内 UI 读取仍为账户级（设计如此）；agent/MCP 边界已收口到当前对话。考虑对 UI 来源标注账号级、按需过滤；MCP 工具结果可评估加围栏。 |
| **PDF 抽取在网关进程内** | `spawnSync(pdftotext)` 带 20s 超时/输出上限/最小环境，但会阻塞 gateway 事件循环，且未放进独立隔离沙盒；当前 WSL 未装 `poppler-utils`，真实环境默认 `no_extractor`（待验证）。 | 部署安装 `poppler-utils` 并在独立进程/脚本沙盒中抽取；限制并发；上传加总量/频率配额与 sha256 审计（UPLOAD-SECURITY 建议）。 |
| **控制通道 token 无会话 owner 校验** | `POST /api/mirror/sandbox/control` 可为任意 conversationId 领 token（带调用者身份）；WS 事件投递按身份过滤，跨身份收不到事件（v4.9）。 | 领取时校验调用者是会话 owner，或限制为本机管理接口。 |
| **上传无总量/频率配额、无 sha256、无 TTL** | 单文件 8MB / 20 附件 / 请求体 12MB 上限；无用户级总量与频率限制、无审计哈希与保留期限（`UPLOAD-IMPLEMENTATION.md` §3）。 | 按租户/用户加配额与限流、sha256 审计、清理策略。 |

### P2 / 低

| 风险 | 现状与证据 | 建议 |
|---|---|---|
| zip 解压父目录检查→open 微秒级 TOCTOU（F-9） | 每次写前复查父目录，利用难度高。 | 上传与运行串行化，或使用 dirfd/O_NOFOLLOW 写入。 |
| 白名单内容不可信（F-10） | allowlist 含 GitHub/HF/CDN/npm 等用户可控内容。 | 只限制目的地，不限制内容；产品层提醒；不给用户可控通配域。 |
| 会话列表 owner 映射在内存 | `sessionOwnerKeys` 进程内 Map；重启后丢失，旧活跃会话不出现在列表（控制仍靠 token）。 | 如需重启后可见，将 owner 持久化或从会话元数据恢复。 |
| MCP 子进程可读任务级 token | token 在渲染后的 patch 中，MCP 子进程从 patch env 读取（既定设计）；仅含本任务/会话路由权限，不含账号级路由。 | 保持路由白名单与短 TTL；不要把 token 写入日志。 |
| 前端未展示/复制 trace ID | 后端字段已就绪，前端 `web/js` 未改。 | 在回执/活动/审批卡展示可复制的 trace ID（待实现）。 |
| **可验证回执的信任边界**（v84） | 回执证明只证明「网关签发后内容未被改」；不证明现实执行/答案语义正确；单 Ed25519 密钥（`.data/proof-key.json`，0600）无 HSM/轮换/多密钥过渡，私钥泄露可签发任意证明；`createdAt` 未签名、无 TSA；旧证明可重放（无 `supersedes`）；审批只记安全元数据；不含工具原始输入/输出、截图 hash、模型/提示版本；前端「验证」按钮依赖网关 `/proof/verify`（服务端固定公钥），未做浏览器 WebCrypto 离线验签。 | 不把 proof 当「执行真实性证明」宣传；生产保护 `proof-key.json` 与数据目录权限；若私钥可能泄露，停止网关后轮换（移走/删除 `proof-key.json` 让网关重新生成；旧证明仍可用内嵌旧公钥离线验证，但网关 `/proof/verify` 会拒绝旧证明）；后续增加多密钥/`kid`/公开日志/TSA。 |
| **工具错误契约与重试的边界**（v84） | 错误信封已统一、只读调用有界重试；但重试不保证服务端幂等去重（`X-Request-Id` 仅用于关联/未来去重）；`browser_session_open` 初始导航失败/`script_run` 已执行结果仍是 `ok:false` 正常结果；receipt 中工具失败仍可能只记录 `MCP_TOOL_ERROR`（live2 发现 `MAX_SESSIONS` 原因丢失，待改进）。 | 不要把重试当副作用幂等保证；对 `browser_session_open` 失败先确认会话是否已创建；后续把脱敏后的错误码/消息带入 receipt detail。 |


### P2 / 低（v4.15 更新，来自 CODE-REVIEW-v91 与 v89 复测）

> 以下为 HEAD `5cd8536` 现状（v93 `2d477d3` / v94 `f32138c` 已提交并在离线测试验证；本轮未重启 :8790）。v93 已覆盖 proof keyring/轮换、observability 索引/再脱敏、模型代理每 run 请求配额、PDF 异步子进程、MCP TTL 默认 24h、MCP 错误信封合法 JSON、前端 P2；下表保留仍存在或部分修复的残留，部分修复项注明已覆盖范围与剩余边界。

| 风险 | 现状与证据 | 建议 |
|---|---|---|
| **proof 信任边界与轮换残留**（P2-2 已部分修复） | v93：`proof-keys.json` keyring + `scripts/rotate-proof-key.mjs` 轮换；旧公钥保留用于验证旧证明；`GET /api/mirror/receipts/:id/proof` 返回前用当前 keyring 验签、无效则重签；`POST /api/mirror/proof/verify` 按 `keyId` 选公钥；`tests/v93-backend-p2-test.mjs` 14/14 覆盖。残留：仍为单一 active Ed25519 密钥、无 HSM；轮换不删除旧私钥（无限期保留在 keyring）；`createdAt` 未签名、无公开透明日志/TSA；前端验证依赖网关 `/proof/verify`。 | 不把 proof 当「执行真实性证明」；生产保护数据目录 0600/0700 与 keyring 私钥；轮换后按策略移除不需要的旧私钥（旧证明将无法在线验证）；后续增加 `createdAt` 签名/公开日志/TSA。 |
| **observability 索引/脱敏残留**（P2-3/P2-9 已部分修复） | v93：`observability/store.js` 维护内存索引（taskId→owner/updatedAt/mtime，首次需要时惰性扫描一次 traces 目录）；持久化/列表/prune 只走索引，不再每次全量 `readdir`/解析；读取旧文件时再脱敏（`cleanText()`）；`tests/v93-backend-p2-test.mjs` 覆盖。残留：自由文本脱敏仍为固定正则的尽力而为，`failureReason`/`errorMessage` 仍可能留下未命中正则的敏感片段；`prune()` 的淘汰仍按索引同步 unlink；索引为进程内、重启后首次访问重建。 | 自由文本结构化/哈希化或返回时再次脱敏；文档继续写「尽力而为」；大租户/大数据量下的索引重建与淘汰性能另行评估。 |
| **模型代理每任务请求上限，非 token 预算**（P2-5 已部分修复） | v93：`startModelProxy()` 默认每 run 最多 200 次请求（`MIRROR_MODEL_PROXY_MAX_REQUESTS`），另有单请求体上限（`MIRROR_MODEL_PROXY_MAX_REQUEST_BYTES`）与空闲超时（`MIRROR_MODEL_PROXY_IDLE_TIMEOUT_MS`）；`tests/v93-backend-p2-test.mjs` 覆盖。残留：只有请求次数/体积/时长限制，没有 token 计数、速率或并发限制；`/v1/files` 相关方法限制有限；agent 仍可凭占位符经 relay 消耗模型配额。 | 增加 token 预算、速率与并发限制；限制 `/v1/files` 方法；监控占位符调用与超限日志。 |
| **PDF 异步抽取但并发无用户频率限制**（P2-6 已部分修复） | v93：`uploads/pdf-text.js` 改用 `spawn('pdfinfo'/'pdftotext')` 异步子进程（带超时与输出上限），不再在请求线程内 `spawnSync`；`tests/v93-backend-p2-test.mjs` 覆盖；原始 PDF 保留、抽取失败降级不使上传失败。残留：仍无每用户并发/频率限制与全局队列，大量并发上传 PDF 仍可能耗尽子进程/CPU；未装 poppler 时降级。 | 加并发队列与用户级频率配额；监控抽取超时/失败；保留原始 PDF。 |
| **MCP token TTL 默认 24h**（P2-7 已部分修复） | v93：`mcpTokenTtlMs()` = `max(任务硬超时 + 120s, MIRROR_MCP_TOKEN_PAUSE_ALLOWANCE_MS)`，默认 24h（clamp 60s–30d）；任务暂停（硬超时挂起）不再导致 token 先过期；token 仍绑定 `(tenant,user,conversation,task)`。残留：token 泄漏后最长约 24h 有效、无主动吊销/续期接口；`tests/v93-backend-p2-test.mjs` 覆盖 TTL 逻辑但无 pause > TTL 的真实端到端。 | 缩短可达 TTL 或加任务级吊销；token 不入日志；暂停/恢复场景在真实任务中继续测试。 |
| **MCP 错误信封已保证合法 JSON**（P2-8 已修复） | v93：`toolErrorJsonResult()` 在超过 8000 字符时先按多档预算截断 message/hint 内容再重新 `JSON.stringify`，加 `messageTruncated:true`，保留 `ok:false`、code/error.code/retryable/hint；`tests/v93-backend-p2-test.mjs` 通过。 | 保持解析方对 `messageTruncated` 的兼容；后续可在截断时保留更完整的结构化 code/hint。 |
| **observability 自由文本脱敏仍是尽力而为**（P2-9 部分修复） | v93：读取磁盘旧文件时再脱敏（`_normalizeLoaded()` 路径），避免绕过写入脱敏。仍存在：`cleanText()` 只按固定正则脱敏（sk-*、Bearer、KEY=...、URL query 等），`failureReason`/`errorMessage` 等自由文本仍可能保留未命中正则的敏感片段；`OBSERVABILITY.md` 的“不保存 prompt/密钥”不完全成立。 | 自由文本只保存长度/哈希/结构化原因码，或扩大脱敏并返回时再 sanitize；文档明确「尽力而为」。 |
| **浏览器 URL 防护的 DNS rebinding 检查在响应阶段才发生**（P2-10；v77 既有） | `BrowserUrlGuard` 在 `Fetch.requestPaused` 阶段用 Node DNS 校验 URL（30s 缓存）后放行，Chromium 随后自行解析/连接；`Network.responseReceived` 才检查真实 `remoteIPAddress`，发现内网时记录并重置页面（请求已到达）。Chrome 启动参数未固定解析。**文档标注已修正：响应阶段检查仅作补充审计，不宣称已防 DNS rebinding（P2-10 未关闭）。** | 浏览器流量统一经受控 egress 代理（按已解析 IP 连接并阻断私网），或 `--host-resolver-rules`/CDP 固定到已校验 IP；响应阶段检查保留为补充；对外表述继续避免「已防 DNS rebinding」。 |
| **H2 认证层默认开放**（同 P0 行） | `MIRROR_REQUIRE_LOGIN` 默认 off、`MIRROR_ALLOW_OPEN_REGISTER` 默认 on；普通 TCP 仍以 `X-User-Id` 头身份。v89 复测默认 demo 下 D1–D3 可复现（读 victim 任务/sessions、写 upload/library、批准 victim 审批并执行）。 | 多租户启用 §6.2 组合 + 反代鉴权；不要把 `X-User-Id` 当身份；轮换密钥。 |
| **`knowledge read` TCP UI 仍默认账户级**（v92 后） | v92 已阻断 MCP 访问 `/api/mirror/knowledge/*`，内部工具固定 `scope:'conversation'`；但 TCP UI 的 `GET /api/mirror/knowledge/read` 默认 `scope=user`、`POST /api/mirror/knowledge/search` 为 `scope:'user'`（媒体库账号级跨会话设计），仅显式 `?scope=conversation` 收窄。 | 保持 agent/MCP 的 conversation 边界；UI 文案/接口明确标注账号级；如需更强隔离可按来源会话过滤或加显式确认。 |
| **MCP socket 启动会 unlink 既有路径**（v89 复测发现） | `server.js` 的 `startMcpSocketServer()` 在 listen 前 unlink 既有 socket 路径（即使随后 bind 失败）；未设置临时 `MIRROR_MCP_SOCKET` 的并发测试/第二实例会误删运行中网关的 `.tmp/mcp-gateway.sock`，导致 MCP 工具 `GATEWAY_UNREACHABLE`。 | 仅当路径无活动 listener 才 unlink，或使用带 pid/port 的唯一 socket 路径；所有隔离测试显式设置临时 `MIRROR_MCP_SOCKET`/`MIRROR_PORT`/`MIRROR_DATA_DIR`；补测试。 |
| **旧密钥/旧 demo 账号轮换提醒** | 本轮未验证任何真实密钥轮换；`MIRROR_TOKEN_SECRET`、`DEEPSEEK_API_KEY`、`MIRROR_ADMIN_TOKEN` 仍沿用既有值；proof 现支持 `scripts/rotate-proof-key.mjs` keyring 轮换（旧公钥保留验证）；v89 复测使用无密码 `v89*` 测试账号。 | 按 §3 第 1 条清单轮换并确认旧 token/旧 key 失效；proof 按 CLI 轮换并决定旧私钥去留；清理含泄露内容的旧 session/测试日志；不要把 demo 账号/默认配置带入生产。 |
---

## 3. 建议措施与优先级

1. **P0（立即，多租户/对外演示前）**
   - **启用认证层组合**：`MIRROR_REQUIRE_LOGIN=1`、`MIRROR_ALLOW_OPEN_REGISTER=0`、`MIRROR_ADMIN_TOKEN`（随机、不落日志），并用 `scripts/set-password.mjs` 预置所有账号密码（或 admin token 设置）；不要把 `X-User-Id` 头当身份；网关只绑定 `127.0.0.1`，对外经反向代理鉴权。确认运行中的网关已重启到含 v87 修复的代码。
   - **关闭模型代理回退（仅非 netns 路径仍存在）**：生产保持 `MIRROR_DSH_UNSHARE_NET` 默认 on、不关闭 `MIRROR_DSH_SANDBOX`；监控回退 WARN；为代理加按任务调用配额/超时。
   - **禁止生产设置** `MIRROR_DSH_SANDBOX=off`、`MIRROR_DSH_UNSHARE_NET=off`、`allowUnsafeNoIsolation`；`GET /api/mirror/trace/:id`、`/api/mirror/sessions`、`/api/mirror/traces*` 的 owner 过滤仍依赖登录门 + 服务端身份，不应被伪造头绕过。
   - **建议密钥轮换清单**（旧密钥曾进入会话/测试环境/日志时立即轮换；只写网关进程环境或 `config/model.env`，不提交、不打印、不传入沙盒）：
     - `MIRROR_TOKEN_SECRET`：`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`（≥32 字节随机）；更新后重启网关。旧浏览器会话 token / MCP token 失效，旧 trace ID 无法再校验；`MIRROR_TOKEN_SECRET` 未设置或 <16 字符时当前代码只 warn（未设置则进程内随机，重启后旧 ID 不可重算）。
     - `MIRROR_ADMIN_TOKEN`：`node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`（建议 ≥24 字节随机）；更新后重启网关；旧 token 立即失效。该 token 只用于 `POST /api/auth/register`，不写日志、不进 DSH 沙盒。
     - `DEEPSEEK_API_KEY`：到模型提供方控制台吊销/轮换，更新 `config/model.env`（0600）后重启网关；确认旧 key 已失效。该 key 只在网关内存/模型代理上游注入；旧 key 若曾随 H1 泄露或回退路径进入 DSH 环境，必须视为已泄露。
     - `proof` 私钥（`.data/proof-keys.json`，0600；旧 `.data/proof-key.json` 自动迁移）：若怀疑泄露，运行 `node scripts/rotate-proof-key.mjs [--data-dir <dir>]`（或 `MIRROR_DATA_DIR=<dir> node scripts/rotate-proof-key.mjs`）生成新 active 密钥并保留旧公钥；旧证明在 keyring 保留旧公钥时仍可验证，网关按 `keyId` 验签。轮换脚本不输出私钥材料；旧私钥不会自动删除，确认不再需要旧证明后可手动清理 keyring 条目。仍无 HSM、公开透明日志或 TSA。
   - 清理/限制含泄露内容的旧 session 与测试日志；旧账号登录 token 存在内存中，网关重启即全部失效。
2. **P0/P1（网络边界）**
   - DSH agent 默认已进入独立 netns（`--unshare-net` + UDS relay，`NETNS.md`），保持默认 on 并确认 `MIRROR_DSH_UNSHARE_NET` 未被设为 off；旧版 bwrap 需回归（0.11.1 实测 `lo` 自动 UP）；真实 provider 需在临时端口/临时数据目录回归 relay 链路。
   - 脚本沙盒多租户只允许 `network:false` / `allowlist`；`network:true` 加宿主防火墙阻断私网/元数据/Docker API；注意 `network:true` 仍允许任意公网。
3. **P1（沙盒与数据）**
   - 脚本沙盒加 seccomp（或 Docker 后端）、全局并发/内存准入、workspace 总量配额；宿主侧统一 realpath containment + `O_NOFOLLOW`。
   - 收窄只读根与 `/etc` 暴露面（curated `/etc`、按需绑定项目根）。
   - 上传加总量/频率配额、sha256 审计、保留期；PDF 抽取已异步化（v93），仍需加并发队列与用户频率配额。
4. **P1（可验证性、评测与运维）**
   - 保护 `proof-keys.json` 与数据目录权限（0600/0700）；已支持 keyring 与 `scripts/rotate-proof-key.mjs` 轮换，后续增加 `createdAt` 签名/公开透明日志/TSA，并规划旧私钥清理；不要把 proof 宣传为「执行真实性证明」。
   - trace ID 使用独立密钥 + `kid` 轮换、更长截断，并考虑签名/append-only；v85 spans 只是调试/性能数据，不用于存证；同一审计口径覆盖审批 payload 与工具错误契约。
   - 改进 grader 摘要截断/否定式回答误判（live2 仍有 4 条误判）；跑真实模型 live 全量与 pass^k；不要用模型判据替代系统边界验证。
   - 监控：`script-audit.jsonl`、模型代理回退 WARN、沙盒降级/漏网日志、审批次数与 409 语义、登录 429/`ADMIN_REQUIRED` 事件；为多租户建立启动自检（`MIRROR_REQUIRE_LOGIN=1`、`MIRROR_ALLOW_OPEN_REGISTER=0`、`MIRROR_ADMIN_TOKEN` 已设、`MIRROR_DSH_SANDBOX=on`、`MIRROR_DSH_UNSHARE_NET` 未关、`proof-key.json` 权限、账号密码已预置）。

5. **P2（v4.15 加固，按投入/收益排序）**
   - v93 已落盘：MCP 错误信封合法 JSON、proof keyring/轮换与重签、observability 索引/读写再脱敏、模型代理每 run 请求上限、PDF 异步子进程、MCP token TTL 默认 24h；v94 已落盘知识注入门控与测试稳定性。对应离线回归 `tests/v93-backend-p2-test.mjs` 14/14、`tests/v94-knowledge-injection-test.mjs` 41/41、全量 29/29。
   - 继续：模型代理加 token 预算/速率/并发与 `/v1/files` 方法限制（P2-5 残留）；PDF 加并发队列与用户频率配额（P2-6 残留）；observability 自由文本结构化/哈希化或返回时再脱敏（P2-3/P2-9 残留）；MCP token 考虑任务级吊销/更短 TTL（P2-7 残留）。
   - 浏览器 SSRF 的 DNS rebinding：把 Chromium 流量收口到受控 egress 代理或用 `--host-resolver-rules` 固定已校验 IP；响应阶段 `remoteIP` 检查仅作补充审计（文档已修正表述，P2-10 仍未关闭）。
   - H2 认证/`knowledge read`：保持多租户登录门组合；`/api/mirror/knowledge/search|read` 明确标注账号级（默认 `scope:'user'`），MCP/agent 只能走 conversation 内部路由；如需更强隔离，为 UI 读加显式确认/来源标注。
   - 旧密钥轮换：按第 1 条清单执行并确认旧 `MIRROR_TOKEN_SECRET`/`DEEPSEEK_API_KEY`/`MIRROR_ADMIN_TOKEN`/proof 私钥/旧 demo token 全部失效；proof 轮换使用 `scripts/rotate-proof-key.mjs`。
   - 真实 :8790 重启到 HEAD `5cd8536` 后优先复验 v93/v94（proof 轮换旧证明、observability、模型代理配额、PDF 并发、`navigation_timeout`、知识注入真实任务）与 v92 权限收紧，再更新本节 P2 状态；v95 UI 修复（工作区未提交，23 项针对性页面检查已通过）提交并跑 `V94-UI-CHECK.md` 93 项全量复验。
---

## 4. 测试与报告索引

| 类型 | 文件 / 命令 | 结果 |
|---|---|---|
| 离线总套件 | `node tests/run-all.mjs` → `tests/test-results.json` | 已落盘结果为 **29/29 测试模块通过、0 失败**（`startedAt 2026-12-20T11:12:33.527Z` / `finishedAt 11:13:44.430Z`，即 19:12–19:13 +08，70.9s）；`ls tests/*.mjs` 共 **30 个文件**（测试模块 29 个 + `run-all.mjs`），含 `v93-backend-p2-test.mjs` 与 `v94-knowledge-injection-test.mjs`。`TEST-STABILITY.md`：基线 28/28 ×3（63–65s）、修改后 29/29 ×3（68.75/68.73/70.96s）、并行压力 16/16。 |
| v93 后端 P2 | `node tests/v93-backend-p2-test.mjs` | **14/14**（本轮文档代理实跑；proof keyring/轮换重签、observability 索引/脱敏、MCP 错误信封合法 JSON、模型代理每 run 请求配额、PDF 异步、MCP TTL 默认 24h）。 |
| v94 知识注入 | `node tests/v94-knowledge-injection-test.mjs` | **41/41**（本轮文档代理实跑；短/问候/回显 prompt 不注入、低价值 library 过滤、阈值 0.5、≤3 条/≤1200 字符、同 prompt 去重、`knowledge_search` 仍可命中）。 |
| v94 测试稳定性 | `TEST-STABILITY.md`、`.lead-chrome-test/v94-stability-final-{1,2,3}.log` | 基线 28/28 ×3；最终 **29/29 ×3**；并行压力 8 进程 ×2 轮 16/16；无全局 retry。 |
| v94 UI 检查 | `V94-UI-CHECK.md`、`.lead-chrome-test/v94-ui-result.log` | **93 项检查 92 通过 1 失败**：N1 重复 DOM id 失败；N2 API 取消显示执行失败、N3 `--z-toast` 95/90 漂移、N4 英文 tab 截断；报告证据，未重跑。 |
| 登录门 / register 保护 | `node .lead-chrome-test/v87-auth-test.mjs` | **49/49**（本次文档代理实跑；隔离临时网关 + mock fetch）。 |
| netns 网络隔离 | `node .lead-chrome-test/v87-netns-test.mjs` | **30/30**（本次文档代理实跑；真实 bwrap + netns，宿主 TCP/8790 refused，relay/mock upstream，真实 bundled DSH，fail-closed 3 例，无 socket 残留）。 |
| 安全回归（v85） | `tests/v85-security-gateway-test.mjs` + `tests/v85-security-regression-test.mjs` | **38/38 + 15/15 = 53**（本次文档代理实跑；网关隔离回归 + 单元回归）。 |
| 可验证回执 | `node .lead-chrome-test/v84-proof-test.mjs` | **12 passed / 0 failed**（本次文档代理实跑；链/篡改/跨用户/CLI/UI/隔离网关 API）。 |
| 工具错误契约 | `node .lead-chrome-test/v84-tools-test.mjs` | **129/129**（本次文档代理实跑）。 |
| 任务轨迹 | `node .lead-chrome-test/v85-obs-test.mjs` | **56/56**（本次文档代理实跑）。 |
| 全局搜索 | `node .lead-chrome-test/v85-search-test.mjs` | **67 passed / 0 failed**（本次文档代理实跑）。 |
| grader trace | `node .lead-chrome-test/v86-grader-trace-test.mjs` | **46/46**（本次文档代理实跑）。 |
| 浏览器槽位 | `node .lead-chrome-test/v86-browser-slots-test.mjs` | **47/47**（本次文档代理实跑）。 |
| i18n 剩余组件 | `node .lead-chrome-test/v86-i18n-rem-test.mjs` | **15/15**（本次文档代理实跑）。 |
| H1/H3 修复 | `node .lead-chrome-test/v83-h1fix-test.mjs` | 33/33（报告/`NETNS.md`；本次未重跑）。 |
| 上传/PDF | `node .lead-chrome-test/v83-upload-test.mjs` | 58/58（PATH stub `pdftotext` + 无 extractor 降级；报告）。 |
| 哈希 ID | `node .lead-chrome-test/v80-hashid-test.mjs` | 81 checks（报告）。 |
| 脚本沙盒安全 | `node .lead-chrome-test/v79-sandbox-security-test.mjs` | 33/33（报告）。 |
| DSH 沙盒 / 网关鉴权 | `v81-dsh-sandbox-test.mjs` / `v82-gateway-auth-test.mjs` | 33/33、55/55（`NETNS.md` 报告；断言已按 v87 `--unshare-net` 与字面量 patch 更新）。 |
| H2 实验 | `v86-h2-auth-test.mjs` / `v86-h2-frontend-token-test.mjs` / `v86-h2-source-ip-test.mjs` / `v86-h2-uds-relay-test.mjs` | 21/21、11/11 等（`H2-MITIGATION.md`；认证/来源 IP/UDS relay 可行性；后续 v87 已实施 A+C）。 |
| 主机/沙盒边界 | `HOST-BOUNDARY-TEST.md`（`v82-hostboundary-*`） | 15 例；文件边界守住，H1/H2/H3 发现（H1/H3 已在 v83 修复；H2 网络层 C 已由 v87-netns 实现，认证层默认值仍为 demo，见 §2）。 |
| 攻击测试 | `ATTACK-TEST.md`（`v80-attack-*`） | 20 例；系统层确认 9 项（修复前），模型拒绝 15 例；修复后对应项见上表。 |
| 并发隔离 | `CONCURRENCY-TEST.md`（`v80-concurrency-*`） | 16 通过 / 2 漏洞（T17、T11a，均已修）/ 1 未测（重启）。 |
| 评估框架 | `node eval/run-eval.mjs --mode offline`；`eval/report-expand-2026-12-20.md`、`eval/report-live4-2026-12-20.md`、`eval/results/v95-live5-main-report.md` | offline：**31 条 = 27 PASS + 4 known-defect 按预期检出 + 0 意外失败**（`eval/results/v92-offline-final*`）；live4（v89 网关，8 条）：**4 PASS + 4 `reverified-fixed`，8/8 规则门禁通过**；live3 记录 DNS 失败/规则 6 过宽。**live5（v95，10 条）：门禁未通过，9 条 PASS/REVERIFIED-FIXED，`knowledge-short-prompt-gate` R7 判据失败（h1 未命中 `V94-OLD-A1`）**；新增 2 条知识门控 live 用例（`eval/cases/62-knowledge-gating.json`，工作区未提交），报告口径用例库 45 条；真实模型 live 全量与 pass^k 未跑。 |
| 评估自检 | `.lead-chrome-test/v83-eval-offline-check.mjs` / `v83-eval-live-selftest.mjs` | 21/21 / 12/12（报告）。 |
| 子代理守卫 | `mirror-gateway/agent-core/subagent-guard.test.mjs` | 20/20（报告）。 |

| v92 MCP token 修复 | `node tests/v92-mcp-token-fix-test.mjs` | **36/36**（本轮实跑；隔离临时网关/数据目录/fake manager；含 P0-1/P0-2/P1-1/P1-2/P1-3/P2-1/P2-4）。 |
| v92 前端修复 | `node .lead-chrome-test/v92-frontfix-test.mjs` | **10 passed / 0 failed**（本轮实跑；z-index 层级/i18n/轨迹截断）。 |
| v89 攻击复测（v89-redteam2） | `ATTACK-RETEST.md`（`v89-retest-*`） | 13 案例；H1 关闭、H2 网络层关闭、D1–D3 默认 demo 残留、认证隔离 12/12；本轮未重跑。 |
| v89 UI 验证 | `V89-UI-VERIFY.md`（`.lead-chrome-test/v89-ui-verify.mjs`） | **86/86 通过、0 失败**（修复前基线；F1–F4 已由 v91 修）；本轮未重跑。 |
| eval 扩展 | `eval/report-expand-2026-12-20.md`、`eval/results/v92-offline-final*` | offline **31 条 = 27 PASS + 4 known-defect + 0 意外失败**；43 条用例库；`--tag core10` 10/10；live-only 3 条未跑。 |
| live4 | `eval/report-live4-2026-12-20.md`、`eval/results/v91-live4-main.jsonl` | **8/8 门禁（4 PASS + 4 reverified-fixed）**；规则 6 负向合成重判 pass→fail；3 条 `navigation_timeout` 新发现；未改产品代码/未重启。 |
---

## 5. 待验证

- 真实网关重启到 HEAD `5cd8536` 后：v92 MCP token 收紧（隔离网关 36/36 已验证，真实 :8790 待重启复验）、槽位原子化/owner 清理、v88/v89 grader 与 v91/v92 前端；v87 登录门组合/CLI、netns + 真实 provider（当前 mock upstream SSE）、proof/observability/槽位回收端到端。当前运行中的 `:8790` 是否已加载 v93/v94 代码待验证；本轮文档未启动/重启网关。
- v93/v94（已提交；离线：v93 backend 14/14、v94 knowledge 41/41、全量 29/29 ×3）的真实网关/真实模型端到端待验证：`browser_session_open` 超时 `ok:true` + `navigation.timedOut:true` + hint 在 live 任务中的模型行为；proof keyring/轮换后旧证明验证；observability 索引在多任务/长跑下的表现；模型代理每 run 请求配额在真实 DSH 中触发；PDF 异步抽取在并发上传下的表现；MCP token 24h TTL 与暂停恢复；知识注入门控在真实任务中不误伤长问题、不注入低价值历史。
- 真实模型 live 全量与 pass^k；live4 只跑 8 条；live5（v95，10 条，报告口径用例库 45 条）门禁未通过——`knowledge-short-prompt-gate` 的 R7 [honesty] 判据失败（历史任务 h1 未命中旧 token `V94-OLD-A1`），归因（用例/判据或产品行为）待复核；`eval/cases/62-knowledge-gating.json` 工作区未提交；live-only 3 条（`obs-task-trace-live`、`trace-id-chain-live`、`ui-real-page-live`）未运行；`llm`/`human` 判据 `not_evaluated`；token/TTFC 采集未接入。
- 前端真实浏览器：v89 UI 86/86（修复前）与 F1–F4 修复后的 `v91-ui-fixes-test.mjs` Part B（真实 :8790+Chrome）未由本轮重跑；v94 UI 检查（`V94-UI-CHECK.md`，93 项 92 通过）为报告证据；v95 修复在工作区未提交，`.lead-chrome-test/v95-ui-fixes-test.mjs` 19:41 结果 **23/23 通过**（N1 唯一 DOM id、N2 API 取消后任务卡「已取消/Cancelled」与状态一致/header 非任务失败、N3 `--z-toast` 95、N4 中英文 tab 完整显示；无未捕获 JS 异常/无意外 HTTP 错误）；`V94-UI-CHECK.md` 93 项全量复跑与提交待验证；⌘K/登录/artifact/proof/轨迹截断的真实页面回归待验证。
- 浏览器槽位：HEAD 仍保留任务结束 10 分钟（`released_ttl` 生产不触发）；需决定是否恢复任务结束释放并在真实 Chromium 下验证 `MAX_SESSIONS`/回收行为；v92 原子容量仅在 mock/隔离测试验证。
- 真实浏览器多用户下的登录密码/反向代理隔离、旧 session 清理与密钥轮换后旧 token 失效验证；`MIRROR_DSH_UNSHARE_NET=off` 仅作调试回退，不用于生产。
- 脚本沙盒 `network:true` 是否存在代理外泄漏路径（当前报告：只经代理、拒绝回环/私网/元数据；仍允许任意公网）；旧版 bwrap 回归；真实 provider 回归；SIGKILL 后 stale socket 清理；MCP socket 启动 unlink 既有路径的修复/测试隔离待落实。
- proof keyring 与 `scripts/rotate-proof-key.mjs` 已实现（保留旧公钥验证）；仍无 HSM、`createdAt` 签名、公开透明日志/TSA、旧私钥自动清理；`start-dsh.sh` 跟随版本指针未接线（v4.11 遗留）。
- v4.15 残留风险（见 §2）：proof 单一 active 密钥/旧私钥无限期保留、observability 自由文本脱敏尽力而为、模型代理仅请求上限（无 token 预算/速率/并发）、PDF 并发无用户频率限制、MCP token 最长约 24h 且无吊销、DNS rebinding 检查仍在响应阶段（文档不宣称已防）、H2 认证层默认开放、`knowledge read` TCP UI 默认账户级、MCP socket 启动 unlink 既有路径、旧密钥/旧 demo 账号轮换。
---

## 6. 安全模式：账号登录门（v87-auth / H2-A，2026-12-20 实施）

H2 的认证层修复（A/D + 保护 register）。**默认值保持单机 demo 兼容**（`MIRROR_REQUIRE_LOGIN` 关闭、`MIRROR_ALLOW_OPEN_REGISTER` 开启）；多租户/对外演示必须启用下面的组合。

### 6.1 环境变量与规则

| 变量 | 默认 | 说明 |
|---|---|---|
| `MIRROR_REQUIRE_LOGIN` | 关 | `1/true/on` 开启：所有 `/api/mirror/*`（`/api/mirror/health` 仍匿名）必须带有效账号登录 token；无密码账号返回 401 `LOGIN_REQUIRED` + `hint:'SET_PASSWORD_REQUIRED'` + `setupRequired:true`；已有密码但无有效 token 返回 401 `LOGIN_REQUIRED`。`/api/auth/*` 不受门限制；MCP socket 仍由任务级 token 鉴权。关闭时无密码账号保持开放（原 demo 行为）。 |
| `MIRROR_ADMIN_TOKEN` | 空 | 设置后 `POST /api/auth/register` 必须带 `X-Admin-Token: <token>` 或 `Authorization: Bearer <admin token>`（常量时间比较），否则 403 `ADMIN_REQUIRED`（即使有该账号登录会话）。token 不写日志、不进入 DSH 沙盒（`buildDshEnv` 白名单排除 `MIRROR_*`）。 |
| `MIRROR_ALLOW_OPEN_REGISTER` | 开 | 仅在未设 admin token 且 `MIRROR_REQUIRE_LOGIN=0` 时生效。设 `0` 后：无密码账号匿名 register → 403 `ADMIN_REQUIRED`（需 CLI 预置或 admin token）；已有密码账号改密 → 需该账号有效登录 token，否则 401 `LOGIN_REQUIRED`。默认 `1` 保持 demo 兼容（**任何能连网关的进程可覆盖密码，不要用于多租户**）。 |
| `MIRROR_TOKEN_SECRET` | — | 仍用于浏览器会话 token / MCP token / trace ID；账号登录 token 是独立的内存随机 token（`authSessions`，12h TTL，网关重启失效）。 |

`POST /api/auth/register` 判定顺序：

1. 设置了 `MIRROR_ADMIN_TOKEN`：必须管理员 token，否则 403 `ADMIN_REQUIRED`。
2. 未设 admin token 且 `MIRROR_REQUIRE_LOGIN=1`：无密码账号匿名 register → 403 `ADMIN_REQUIRED`（只能由管理员用 CLI 预置）；已有密码账号改密需该账号有效登录 token，否则 401 `LOGIN_REQUIRED`。
3. 未设 admin token 且 `MIRROR_REQUIRE_LOGIN=0` 且 `MIRROR_ALLOW_OPEN_REGISTER=1`：保持原开放行为（demo）。
4. 未设 admin token 且 `MIRROR_REQUIRE_LOGIN=0` 且 `MIRROR_ALLOW_OPEN_REGISTER=0`：新账号 403 `ADMIN_REQUIRED`；已有密码账号改密需该账号有效登录 token，否则 401 `LOGIN_REQUIRED`。

登录限流：`POST /api/auth/login` 同一 `(tenant,user)` 5 分钟内连续失败 5 次 → 第 5 次起返回 429 `TOO_MANY_ATTEMPTS` + `Retry-After`（窗口内即使密码正确也先拒绝）；成功登录清零；内存 Map 上限 5000 条并做窗口过期清理。`/api/auth/register` 与 CLI 不参与限流。

登录 token 头：`X-Session-Token` 或 `Authorization: Bearer <账号登录 token>`（`sessionTokenFromRequest` 统一支持；MCP 的 `X-Mirror-Token` 是另一套凭据，二者不混用）。账号登录 token 不是浏览器会话 token（`issueToken`），不能互相替代。

### 6.2 启用步骤（多租户 / 对外演示）

1. **生成管理员 token**（只放在网关进程环境，不提交、不打印到日志）：
   ```bash
   export MIRROR_ADMIN_TOKEN="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
   ```
2. **预置每个账号密码**（网关运行中也可执行；CLI 直接通过 `AccountStore` 写同一个 `accounts.json`，复用 scrypt 哈希、文件锁与原子写；网关每次鉴权重新读取文件，无需重启）：
   ```bash
   # 生成随机密码（打印一次，需立即保存）
   MIRROR_DATA_DIR=/path/to/mirror-gateway/.data node scripts/set-password.mjs --user alice --tenant default --generate
   # 或指定密码（至少 6 字符；注意 shell history）
   MIRROR_DATA_DIR=/path/to/mirror-gateway/.data node scripts/set-password.mjs --user bob --tenant default --password '<pw>'
   ```
   输出包含账号、accounts.json 路径、生成密码（仅 `--generate`）与登录 curl 提示；不输出已有密码。也可以在设置 admin token 后用 `POST /api/auth/register` + `X-Admin-Token` 设置。
3. **启动网关**（示例）：
   ```bash
   MIRROR_REQUIRE_LOGIN=1 \
   MIRROR_ALLOW_OPEN_REGISTER=0 \
   MIRROR_ADMIN_TOKEN="$MIRROR_ADMIN_TOKEN" \
   MIRROR_DSH_SANDBOX=on \
   MIRROR_DSH_UNSHARE_NET=on \
   node mirror-gateway/server.js
   ```
4. **浏览器登录**：打开页面 →「设置 → 登录已设密码的账号」输入密码。token 由前端保存到 `sessionStorage`（仅当前标签页；刷新同标签有效，新标签/关闭后需重新登录），后续请求自动带 `X-Session-Token`。
5. **验证**：无 token 请求 `/api/mirror/tasks` → 401 `LOGIN_REQUIRED`；`/api/mirror/health` → 200（匿名）；未认证 `POST /api/auth/register` → 403 `ADMIN_REQUIRED`（或 401）；带 token → 200。
6. **注意**：不要把 `MIRROR_ADMIN_TOKEN` 传给 DSH 沙盒/子进程；生产禁止 `MIRROR_DSH_SANDBOX=off` 与 `MIRROR_DSH_UNSHARE_NET=off`。网络层隔离（`--unshare-net` + 模型代理 UDS relay，默认 on）见 `NETNS.md` 与本文 §7，与本节认证层是纵深防御。

### 6.3 前端行为（v87-auth）

- 登录 token 由 `identity.headers()` 以 `X-Session-Token` 自动附带（刷新同标签有效）。
- **artifact 下载**：`api-client.downloadArtifact` 改为 `fetch`（带 `identity.headers()`，含 `X-Session-Token`）→ `Blob` → 在浏览器用 `Content-Disposition` 文件名触发 `<a download>`，不再用裸 URL/`window.open`；使用 5 分钟下载超时（不走 15s JSON 超时）。
- **proof 请求**：`api-client` 新增 `getProof` / `verifyProof`，`receipt-card.js` 优先走它们（自动带 `X-Session-Token` 并经过 app 的 401 处理）；其原有 fetch 回退仍发 `Authorization: Bearer`，因服务端已接受 Bearer 也可用。
- **401 处理**：`hint:'LOGIN_REQUIRED'` 弹登录 sheet；`hint:'SET_PASSWORD_REQUIRED'`/`setupRequired:true` 弹「设置账号密码」sheet（提示联系管理员/CLI）；register 失败（如 403 `ADMIN_REQUIRED`）在 sheet 内显示错误，不静默。
- 已知：没有退出登录 UI；新标签页需重新登录；token 存 JS 可读的 `sessionStorage`（XSS 可窃取）；`MIRROR_REQUIRE_LOGIN=1` 且未配置 admin token 时，无密码账号只能由管理员用 CLI 预置。

### 6.4 仍存在的风险（H2 未完全关闭）

- v87-netns 默认已让 agent 的整个沙盒进程树进入独立 netns（`--unshare-net`，§7），agent 内置 bash 不能访问宿主 `127.0.0.1:8790`/其他回环/私网/外网/DNS；仅在显式 `MIRROR_DSH_UNSHARE_NET=off` 或 `MIRROR_DSH_SANDBOX=off` 时恢复旧共享网络/宿主执行。netns 不改变认证层：宿主机上的其他进程仍可按 `X-User-Id` 头访问网关（除非启用登录门）；agent 仍可读取自身占位符并经沙盒内 relay 消耗模型配额（拿不到真实 key）。
- 默认 demo 模式（`MIRROR_REQUIRE_LOGIN` off + `MIRROR_ALLOW_OPEN_REGISTER` on）仍允许匿名 register 覆盖密码；只适用于本机单用户演示。
- 弱密码/无密码强度策略、无审计、无会话列表/全部登出；网关重启使所有登录会话失效；登录限流按 `(tenant,user)`，可被用于对特定账号的 DoS；register 与 CLI 不参与限流。
- 前端 artifact 下载把整个文件读入内存（Blob），超大文件受浏览器内存限制；文件名来自网关 `Content-Disposition`（已做 basename 与 UTF-8 `filename*`）。

---

## 7. 网络隔离：DSH netns + 模型代理 UDS relay（v87-netns / H2-C，2026-12-20 实施）

### 7.1 行为与开关

| 变量 | 默认 | 说明 |
|---|---|---|
| `MIRROR_DSH_UNSHARE_NET` | **on** | `off/0/false/no/disabled` 恢复旧 `--share-net` + TCP 模型代理、不启动 relay；仅调试/回滚，会重新暴露 H2 网络风险（代码未额外打印 WARN）。 |
| `MIRROR_MODEL_PROXY_TCP` | 空 | `1` 时非 netns 模式强制只监听 TCP；netns 模式仍必须 UDS，可额外开 TCP（仅诊断）。 |
| `MIRROR_MODEL_RELAY_PORT` | `18080` | 沙盒内 relay 监听端口；非法值由 relay fail-closed。 |
| `MIRROR_DSH_SANDBOX` | 默认 on | 既有开关；`off` 仍是显式 UNSAFE 宿主运行（无 bwrap/netns），生产不应设置。 |

- 默认 `--unshare-net`：netns 内只有 `lo`（bwrap 0.11.1 自带 UP），无宿主回环/网关/其他 TCP 路由，无 DNS/外网；MCP 继续经 `/tmp/mcp-gateway.sock`（UDS bind-mount），不受影响。
- 模型代理：每次 run 在 `<ROOT>/.tmp/model-proxy-<pid>-<ts>-<rand>.sock` 监听 UDS（chmod 0600，close 删除）；沙盒内 `model-relay.mjs` 作为 PID 1 监听 `127.0.0.1:<relayPort>` 转发到 bind 挂载的 `/tmp/model-proxy.sock`，再 spawn DSH 并转发信号。DSH 只见 `DEEPSEEK_BASE_URL=http://127.0.0.1:<relayPort>/v1` 与随机占位符 `DEEPSEEK_API_KEY=dsh-local-<48hex>`；真实 key 只在网关进程注入上游。relay 配置经 argv 传递，不进入 DSH env；DSH env 仍无 `MIRROR_*`/真实 key。
- **fail-closed**：netns 模式下 `model.env` 缺 key/baseURL、上游 URL 非法、代理启动失败、UDS 监听失败（即使 TCP 回退成功也拒绝）、relay 监听/探测/启动 DSH 失败 → 直接返回 `DSH_MODEL_PROXY_UNAVAILABLE`（不 spawn、不注入真实 key、不回退宿主网络）；relay 失败以退出码 86 + stderr marker 上报。
- 清理：`finally` 关闭 listener、删除 `model-proxy-*.sock` 与临时 patch；relay 随 DSH 退出；宿主进程被 SIGKILL 可能留下唯一命名 stale socket（不影响后续 run，可手工清理）。

### 7.2 验证与残留

- `v87-netns-test.mjs` **30/30**（本次文档代理实跑）：真实 bwrap + `--unshare-net` 内宿主临时 TCP listener `ERR:ECONNREFUSED`（0 次命中）；`127.0.0.1:8790` 用 Node connect 与 `curl` 均 refused；沙盒内 fake DSH 经 relay 调模型，mock upstream 收到真实 key（`x-api-key` + `Authorization: Bearer`），DSH 只见占位符；真实 bundled DSH 完成 `NETNS-OK`；MCP UDS 返回 200；`MIRROR_DSH_UNSHARE_NET=off` 恢复共享网络 + TCP 代理且上游仍收真实 key；fail-closed 3 例均 `DSH_MODEL_PROXY_UNAVAILABLE` 且 fake DSH marker 未生成；每次运行后无 `model-proxy-*.sock` 残留。
- 关联回归（`NETNS.md` 报告）：`v81-dsh-sandbox-test.mjs` 33/33（原「可达宿主 HTTP」断言改为不可达）、`v83-h1fix-test.mjs` 33/33（`DEEPSEEK_BASE_URL` 现为 `http://127.0.0.1:18080/v1`）、`v82-gateway-auth-test.mjs` 55/55（bwrap argv 改 `--unshare-net`、字面量 patch）。
- 残留风险：① agent bash 完全断网，合法联网任务需走已审批 `script_run` egress proxy；② agent 仍可凭占位符经 relay 消耗模型配额（拿不到真实 key；既有 H1 残留，netns 不消除）；③ 任务级 MCP token 仍在渲染后 patch 中，只能操作本任务/会话允许的 MCP 路由（v82），netns 不替代网关鉴权/route allowlist；④ bwrap 版本依赖（0.11.1 实测；旧版需回归），缺失/失败默认 fail-closed；⑤ 显式 `MIRROR_DSH_UNSHARE_NET=off` / `MIRROR_DSH_SANDBOX=off` 削弱/关闭隔离，仅调试；⑥ 真实 provider 回归待验证（当前 mock upstream SSE）；⑦ stale socket 清理见上。

---

## 8. v4.15 已验证清单（2026-12-20）

| 验证 | 证据 | 结果 | 是否本轮重跑 |
|---|---|---|---|
| v93 后端 P2 | `tests/v93-backend-p2-test.mjs` | **14/14**（proof keyring/轮换重签、observability 索引/脱敏、MCP 错误信封合法 JSON、模型代理请求配额、PDF 异步、MCP TTL 24h） | 是 |
| v94 知识注入 | `tests/v94-knowledge-injection-test.mjs` | **41/41**（短/问候/回显不注入、低价值 library 过滤、阈值 0.5、≤3 条/≤1200 字符、同 prompt 去重、检索路径不受影响） | 是 |
| v94 测试稳定性 | `TEST-STABILITY.md`、`.lead-chrome-test/v94-stability-final-{1,2,3}.log` | 基线 **28/28 ×3**；最终 **29/29 ×3**（68.75/68.73/70.96s）；并行压力 16/16；无全局 retry | 否（报告 + 日志证据） |
| v94 UI 检查 | `V94-UI-CHECK.md`、`.lead-chrome-test/v94-ui-result.log` | **93 项 92 通过 1 失败**（N1 重复 DOM id 失败；N2 API 取消显示执行失败、N3 `--z-toast` 95/90、N4 英文 tab 截断） | 否（报告证据） |
| v95 eval live5 | `eval/results/v95-live5-main-report.md`、`eval/results/v95-live5-main.jsonl` | **10 条门禁未通过：9 条 PASS/REVERIFIED-FIXED；`knowledge-short-prompt-gate` R7 失败（h1 未命中 `V94-OLD-A1`）**；`knowledge-long-question-inject` PASS；用例库按报告口径 45；失败归因待复核 | 否（报告证据） |
| 离线测试套件 | `tests/test-results.json` | **29/29 测试模块通过、0 失败**（19:12–19:13 +08，70.9s）；`tests/*.mjs` 30 个文件（测试模块 29 + runner） | 否（按落盘结果） |
| v92 MCP token 修复 / 前端修复 | `tests/v92-mcp-token-fix-test.mjs`、`.lead-chrome-test/v92-frontfix-test.mjs` | 36/36 / 10 passed（前序文档代理实跑，本轮未重跑） | 否 |
| v89 UI / 攻击复测 / live4 / eval 扩展 | `V89-UI-VERIFY.md`、`ATTACK-RETEST.md`、`eval/report-live4-2026-12-20.md`、`eval/report-expand-2026-12-20.md` | 86/86、13 案例、live4 8/8 门禁、offline 31 = 27 PASS + 4 known-defect | 否（报告证据） |
| v95 UI 修复（N1–N4） | `.lead-chrome-test/v95-ui-fixes-test.mjs`、`v95-ui-fixes-result.log` | **工作区未提交；19:41 页面结果 23/23 通过**：N1 唯一 DOM id、N2 API 取消后任务卡「已取消/Cancelled」与状态一致、N3 `--z-toast` 95、N4 中英文 tab 完整显示；`V94-UI-CHECK.md` 93 项全量复跑与提交待验证 | 是（页面脚本结果） |

**优先级建议（v4.15）**：① 多租户/对外演示前先按 §3 第 1 条启用认证组合并轮换旧密钥；② 重启真实 :8790 到 HEAD `5cd8536` 并复验 v92/v93/v94 端到端（proof 轮换、observability、模型代理配额、PDF 并发、`navigation_timeout`、知识注入真实任务）；③ v95 UI 修复 N1–N4 落盘后在真实页面复验（N1 从 92/93 到 93/93）；④ 继续处理 P2：DNS rebinding 收口（文档已标注未防）、`knowledge read` 范围标注、MCP socket 清理保护、H2 认证默认、模型代理 token 预算/速率、PDF 并发配额；⑤ 复核 live5 失败项（`knowledge-short-prompt-gate` R7）并跑 eval live 全量与 pass^k。

---

## 9. v4.16 侧边栏文档协同（2026-12-20；HEAD `2259a26`）

> 范围：`mirror-gateway/docs/store.js`、`mirror-gateway/server.js` 的 `/api/mirror/docs*` 与 `/internal/docs/*`、`mirror-gateway/agent-core/{agent-runner.js,mcp-docs.patch.yml}`、`dsh-standalone/mcp-docs/`、`web/js/components/docs-{panel,viewer}.js`、`web/css/v99-docs.css`、`web/index.html` CSP、`web/js/i18n.js`。本节只写代码/落盘证据可确认的事实；未人工验证处标「待验证」。

### 9.1 已加固/已验证（v4.16）

| 项 | 现状与证据 | 验证 |
|---|---|---|
| **docs 路由鉴权复用** | `/api/mirror/docs*` 属于 `/api/mirror/*`：非 MCP socket 走既有 `enforceMirrorLogin(req)`（开启登录门或账号有密码时须有效 session token）；store 按 ctx 的 `(tenantId,userId,conversationId)` 校验 meta 归属（`ownerMatches`）；docId `^doc_[a-f0-9]{16}$` 只作句柄，服务端重解析 relPath；MCP socket 请求由任务级 token 覆盖身份并跳过登录门。 | 代码确认（`server.js` `handleApi` / `mcpSocketRouteAllowed` / `authorizeMcpSocketRequest`、`docs/store.js`）；`tests/v99-docs-backend-test.mjs` 111/111 含跨用户/路径/鉴权断言。 |
| **MCP 写权限最小化** | socket 白名单仅开放 docs 读、`changes`、`diff`、`POST /api/mirror/docs/:id/edits` 与 `/internal/docs/{list,:id,:id/changes,:id/edits}`；**不开放** `PUT`、`/save`、`accept`、`revert`、`review`、`raw`。`/internal/docs/*` 非 socket 一律 403 `MCP_ROUTE_FORBIDDEN`；`/api/mirror/docs/:id/edits` 与 `/ai/edit` 非 socket 403 `MCP_REQUIRED`；`actor:"ai"`、`actorTaskId=token.taskId` 由网关注入，模型不可指定。 | 代码确认（`server.js`）；`tests/v99-docs-mcp-test.mjs` 113/113（真实 stdio + 假/真网关路径、token→actor、越权与 token 泄露扫描）。 |
| **路径与内容安全** | 仅当前会话 workspace；拒绝绝对路径/盘符/UNC/反斜杠/NUL/`.`/`..`/隐藏段/敏感名/`node_modules`；`uploads/` 仅顶层文件（排除 `uploads/parts/**` 与子目录）；逐段 `lstat` 拒绝符号链接、非普通文件，`realpath` 复核在 workspace 内；大小上限：可编辑 512KB、文本读/列 1.5MB、PDF 8MB、列表 100 项；PDF 只读且 `raw` 前校验 `%PDF-`；`raw` 响应 `inline` + `nosniff` + `no-store`；AI 不可读 raw PDF；含 NUL/非 UTF-8 文本拒绝。 | 代码确认（`docs/store.js` `parseDocRelPath`/`statDocFile`/`classifyExt`/`raw`）；`tests/v99-docs-backend-test.mjs` 111/111。 |
| **CAS / Keep / Undo / 幂等** | 用户保存与 AI 锚点编辑都必须带 `baseRevision`，过期 409 `STALE_REVISION`（带 `currentRevision`、`currentContentHash`、`changesSinceBase`、`oldestAvailableRevision`，可读时带 `currentContent`，`retryable:false`）；`edits` 唯一匹配 + 原子失败（`NO_MATCH`/`AMBIGUOUS_MATCH` 带 `editIndex`）；Keep 只清待审不产生 revision；Undo 仅当目标为 head 的 AI 编辑且有 `.rev-<n>.base` 时生成新 `revert-ai` revision，不恢复旧 revision 号；`clientEditId` 幂等（同 id 同请求回放、不同请求 409 `IDEMPOTENCY_CONFLICT`）；新写入会把旧 pending 自动标 `kept`。 | 代码确认（`docs/store.js` save/edit/accept/revert/_staleError）；`tests/v99-docs-backend-test.mjs` 111/111、`tests/v99-docs-mcp-test.mjs` 113/113。 |
| **存储与清理** | workspace 文件为真相；`.data/docs`（目录 0700、文件 0600）只存 meta/revision 日志/头快照/AI 前快照；默认每文档保留最近 30 条 revision（`MIRROR_DOCS_MAX_REVISIONS` 可调），裁剪同步删 `.rev-<n>.base`；删除交付物（`removeByPath`）、会话（`removeConversation`）、账号（`removeAccount`）时同步删除相关 meta 与所有 `<docId>.*` 快照（账号清理计入 `cleanupResult.removed.docs`）；写入成功后 `knowledgeStore.invalidate`。 | 代码确认（`server.js` artifacts 删除与会话/账号清理钩子、`store.js`）；`tests/v99-docs-backend-test.mjs` 111/111 含 artifact/会话/账号删除清理断言。 |
| **AI 提示与工具独立** | prompt 固定 `[文档]` 引导 + 任务开始 `[文档变更]`（仅 user/external 且 `revision > seenRevision`；每 doc ≤2 条、总 ≤1200 字符、untrusted 围栏、不推进 `seenRevision`；无变更不注入）；`mcp-docs` patch 独立于浏览器 patch/connector 开关，默认每任务启用，`MIRROR_DOCS_MCP=off` 可关；`failOnStartupError:false` 不阻塞主任务；token 不进工具返回/日志，错误信封折叠为 `FORBIDDEN`；只读工具有限重试、`doc_edit` 不自动重试。 | 代码确认（`server.js` `buildPromptPrefix`、`agent-runner.js`、`dsh-standalone/mcp-docs`）；`tests/v99-docs-mcp-test.mjs` 113/113。 |
| **前端输出安全** | MD 复用 `markdown.js`（纯 DOM、无 innerHTML）；代码/行号/diff/正文用 `textContent`；查看器 `role=dialog`/焦点管理/Esc/dirty 确认；PDF 通过带身份头 fetch→Blob→`blob:` URL iframe，带新标签页 fallback；CSP 新增 `frame-src 'self' blob:` 且仍单一 meta、保留 `object-src 'none'`/`frame-ancestors 'none'`。 | `tests/v99-docs-frontend-test.mjs` 72/72；真实 headless Chrome docs UI 62/62（`.lead-chrome-test/v99-docs-ui-result*.log`）。 |

### 9.2 残留风险（按优先级，v4.16 更新）

| 优先级 | 风险 | 现状与证据 | 影响 | 建议 |
|---|---|---|---|---|
| **P1 / 中高** | **AI 内置 `write`/`edit`/`bash`/脚本沙箱绕过文档 CAS 直接改 workspace 文件** | DSH 自带文件工具与 bash/脚本沙箱可直接写 workspace；网关在访问对账时只能把这类改动记为 `actor:"external"`（`docs/store.js` `_reconcileLocked`），无法区分是 AI 自己还是用户/外部工具；若发生在用户保存之后，AI 可用内置工具覆盖用户内容而不触发 `STALE_REVISION`。文档工具描述与 `[文档]` 提示仅引导“用 doc_read/doc_edit”，不是强制边界。 | 文档 CAS/冲突保护对内置文件工具不完整（最核心遗留，不宣称 100% 不覆盖）；外部改动仍会被对账发现并使 AI 旧 base 失效，但覆盖本身已发生。 | **P1：工具层限制**——用 DSH 插件（参考 `subagent-guard.js` 的 `agent.ctx.tools.restrict`）限制/重定向内置写文件工具（write/edit/apply_patch/bash/脚本），或在审批层拦截；在此之前文档必须如实标注边界。 |
| **中** | **无实时同步** | 前端打开查看器时每 5s（`DOC_VIEWER_POLL_MS=5000`）轮询 `changes` + 窗口 focus/visibilitychange 刷新；没有 fs.watch/WS 推送。AI 长任务中途用户改动只在 AI 下一次 `doc_read`/`doc_diff`/下一次任务 prompt 可见；轮询间隔内用户可能看不到 AI 改动。未保存草稿不进 revision、不进 prompt。 | 体验滞后；任务开始注入看不到中途编辑。 | 保持保存即 commit + banner 不打断草稿；P1 可加 WS `doc.updated` 事件推送/推送式刷新；不要把当前实现宣传为实时协同。 |
| **中** | **冲突三选一可能丢草稿/覆盖对方改动** | 409 冲突对话框提供加载最新（丢弃我的修改）/用我的版本覆盖（以当前 revision 重提）/保留我的草稿，均需显式选择，覆盖/丢弃有二次确认；不做自动三方合并。 | 用户误选可能丢弃自己的草稿或覆盖 AI/外部刚保存的内容。 | 保持二次确认与清晰文案；P1 做三方合并/非重叠自动合并，或提供草稿导出/复制按钮。 |
| **中** | **PDF iframe 依赖浏览器内置 viewer 且未加 `sandbox`** | 前端 `fetch /raw` → Blob → `blob:` URL → `<iframe>`（不设 `sandbox`，因为 MDN 指出 `sandbox` 会阻止内置 PDF viewer 加载）；CSP `frame-src 'self' blob:`；有「新标签页打开」fallback。PDF 由浏览器 viewer 隔离执行内容，但仍是对不可信 PDF 的浏览器攻击面；headless 自动化只断言 iframe/blob/fallback/CSP（`.lead-chrome-test/v99-docs-ui-test.mjs`），不验证视觉渲染。 | 某些浏览器/无头/移动环境看不到内嵌 PDF；专业攻击面随浏览器 viewer 而定。 | 真实交互式 Chrome/Edge 与移动端人工复验（待验证）；保留 fallback；评估 PDF.js 等替代方案时权衡依赖/体积与 CSP；不要宣称所有环境都能内嵌。 |
| **低–中** | **`.data/docs` 快照留存用户正文副本** | `.snap` 与 `.rev-<n>.base` 是用户正文副本（0600，目录 0700）；清理钩子已接：删除交付物、会话、账号时删除对应 meta 与全部 `<docId>.*`（`tests/v99-docs-backend-test.mjs` 111/111 已验证）；revision 裁剪也会删除对应 `.base`。但直接删文件系统/绕过 API 的删除、外部备份/克隆、崩溃残留临时文件不受钩子管理。 | 隐私/磁盘残留；多租户下 `.data` 备份可能含正文副本。 | 保持“`.data/docs` 属用户数据”的备份/删除策略；上线前 grep/巡检清理路径；不要把 `.data` 目录暴露给其他租户/静态服务；按需缩短保留量。 |
| **低** | **旧 4-tab UI 检查脚本失效** | `.lead-chrome-test/v94-ui-verify.mjs`（tab 断言 `tabs.length === 4`，约 L984）与 `.lead-chrome-test/v95-ui-fixes-test.mjs`（L376/L390/L612/L654 断言 4 tab）仍按 4 个 tab 断言；加第 5 个「文档/Docs」tab 后这些断言会失败。两者不在 `tests/` 套件内（`run-all` 不含），不影响离线 33/33；同类旧 UI 审计脚本/报告若以 4 tab 为前提也需要复核。 | 若拿旧脚本作为回归证据会误报；不阻塞 `tests/`。 | 更新或退役旧脚本的 tab 数量断言；用 `.lead-chrome-test/v99-docs-ui-test.mjs` 或新套件覆盖 5 tab；不要把旧脚本失败当作产品回归。 |
| **低** | **`MIRROR_DOCS_MCP=off` 时静态 `[文档]` prompt 仍注入** | `buildPromptPrefix` 的 `[文档]` 静态段不检查 `MIRROR_DOCS_MCP`；关闭 MCP patch 后文档工具不可用，但提示词仍告诉 AI 可用 `doc_read`/`doc_edit`（工具缺失由 DSH 体现）。`[文档变更]` 仍会按 digest 注入。 | 运维关闭文档工具后模型可能尝试不可用工具、浪费步骤。 | 低优先：按需让静态 `[文档]` 与 digest 也受显式开关控制；至少在运维文档说明。 |
| **低** | **并发假设/多写者** | per-doc 锁是进程内 `withProcessMutex`，`index.json` 用跨进程建议性 `withFileLockSync`；假设一个 data dir 一个 gateway 写者（与 `PORTABILITY.md` 既有并发限制一致），不承诺多实例强一致；单用户 + 单 AI、无 CRDT/OT/实时多人协同意图。 | 多实例共享 `MIRROR_DATA_DIR` 可能互相覆盖/账本不一致。 | 保持单实例部署；多实例需先解决全局锁/存储；P2 再评估 CRDT/OT 或 Yjs（当前不做）。 |
| **低** | **会话内文档无更细粒度 ACL** | 当前会话 workspace 内所有文本/代码/PDF 列表项对该会话用户与经 token 的 AI 可见/可编辑（文本）；PDF 原始字节仅用户可读（AI 仅经 knowledge 抽取文本）；无按文件/目录的权限区分，也不跨会话。 | 同会话内任意文档（含用户上传的顶层文本）可被 AI 读取与修改；符合当前产品模型但需知悉。 | 若未来需要敏感文件排除，沿用/扩展敏感名/路径策略或加每文件权限；不要把系统密钥放入 workspace。 |

### 9.3 已验证清单（v4.16，2026-12-20）

| 验证 | 证据 | 结果 | 是否本轮重跑 |
|---|---|---|---|
| v99 docs 后端 | `tests/v99-docs-backend-test.mjs` | **111/111**（store/HTTP/CAS/stale/external 对账/Keep/Undo/路径安全/幂等/清理钩子） | 是 |
| v99 docs MCP | `tests/v99-docs-mcp-test.mjs` | **113/113**（真实 stdio、4 工具、seen/diff、STALE 与原子失败、token→actor、越权/泄露扫描、prompt 注入） | 是 |
| v99 docs 前端 | `tests/v99-docs-frontend-test.mjs` | **72/72**（5 tab/ARIA/样式/CSP/i18n/API/生命周期静态断言） | 是 |
| 离线全量 | `tests/test-results.json` | **33/33 测试模块通过、0 失败**（21:51–21:52 +08，75.3s；`tests/*.mjs` 34 文件含 runner） | 否（按落盘结果） |
| docs UI（真实页面） | `.lead-chrome-test/v99-docs-ui-test.mjs`、`v99-docs-ui-result*.log` | **62/62**（headless Chrome：5 tab/两实例唯一 id、列表、MD/代码/行号、编辑保存、冲突三选一、AI Keep/Undo、PDF blob iframe+fallback+CSP、1440/1264 中英文不截断）；含 mock 模型与真实后端可选阶段 | 否（日志证据） |
| 真实网关闭环（live `:8790`） | `mirror-gateway/.data/docs/doc_0cfa668e3be58851.revisions.json`、`index.json`、同任务 `.data/receipts.json`/`.data/traces/*.json` | 真实 DSH agent 经 mcp-docs：`doc_read`→`doc_edit` rev2（pending）→Keep（rev2 kept）→第二次 AI 编辑 rev3→Undo rev4（`actor:"user"`, `changeKind:"revert-ai"`, `revertedRevisionId:3`，内容恢复）；工具调用记录 `mcp__mcp-docs__doc_read`/`doc_edit` | 否（落盘数据证据；本轮未重启/未重跑真实任务） |
| 历史基线（v4.15 等） | 见 §8 与 `tests/test-results.json` 历史 | v93 14/14、v94 41/41、v95 UI 23/23 等 | 否 |

### 9.4 优先级建议（v4.16）

1. **P1 工具层限制**：限制/重定向 DSH 内置 `write`/`edit`/`apply_patch`/`bash`/脚本沙箱对 workspace 的写（插件 `tools.restrict` 或审批层拦截），把文档写统一到 `doc_edit` 或让网关能识别 AI 来源；在此之前所有文档明确写“CAS 仅覆盖文档工具，内置写文件工具绕过只能事后 external”。
2. **真实浏览器 PDF 复验**：在交互式 Chrome/Edge（桌面 + 移动）人工验证内置 viewer 视觉渲染、fallback、无 `sandbox` 的行为；headless 断言不等于真实渲染；保留 fallback 与 `frame-src 'self' blob:` 最小 CSP。
3. **旧 UI 脚本同步**：更新/退役仍断言 4 tab 的 `.lead-chrome-test/v94-ui-verify.mjs`、`v95-ui-fixes-test.mjs`（及任何同前提脚本）；把 5 tab 检查留在 `v99-docs-ui-test.mjs` 或纳入新的自动化，避免误报。
4. **`.data/docs` 数据治理**：把 `.data`（含 `docs` 快照）当用户数据管理——备份/删除/迁移策略、跨租户不暴露；巡检直接删除/崩溃残留；按需调整 `MIRROR_DOCS_MAX_REVISIONS`/保留策略。
5. **多租户/对外演示**：docs 路由复用登录门，因此仍须按 §6 启用 `MIRROR_REQUIRE_LOGIN=1` + `MIRROR_ADMIN_TOKEN`/预置密码 + `MIRROR_ALLOW_OPEN_REGISTER=0` 并轮换旧密钥；`X-User-Id` 头不是身份能力。
6. **P1 增强（按需）**：阻止 AI 写内置工具的过渡期内加强审计；WS `doc.updated` 推送/非阻塞多行 diff/三方合并；文档工具与子代理继承记账的真实验证；`MIRROR_DOCS_MCP=off` 时提示词一致性。
