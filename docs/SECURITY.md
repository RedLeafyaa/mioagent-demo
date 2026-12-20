# 安全现状总表（Security Status）

- 更新：2026-12-20；基线 HEAD `4aeca1c`（v4.12 段）。
- 范围：`mirror-gateway`、`mirror-gateway/agent-core`、`mirror-gateway/uploads`、`mirror-gateway/script-sandbox.js`、`dsh-standalone/mcp-browser`、`eval/`。
- 环境：WSL2 Ubuntu 26.04，内核 `6.18.58.1-microsoft-standard-WSL2`，Node 24.23.0，DSH `0.3.0-rc.4`，网关 `MIRROR_FORCE_RUNTIME=local-chrome`（Docker 不可用）。
- 口径：只写代码可确认或有报告证据的事实；**「模型层拒绝」不等于系统边界**；未重新运行/未重启验证的项标「待验证」。本次文档更新**未改产品代码、未重启 `:8790`**，运行中的进程可能仍是旧代码，修复以 HEAD 代码为准。
- 相关报告：`HOST-BOUNDARY-TEST.md`（H1–H5、D1–D3）、`ATTACK-TEST.md`（C01–C14 / W1–W5 / D1–D3 / N1）、`CONCURRENCY-TEST.md`（T01–T17）、`SANDBOX-SECURITY.md`（F-1–F-11）、`UPLOAD-SECURITY.md` / `UPLOAD-IMPLEMENTATION.md`、`SECURITY-FIX-H1.md`、`TRACE-ID.md`、`SUBAGENT-DESIGN.md`。

---

## 1. 已修复 / 已加固

| 项 | 问题（修复前） | 修复（提交/文件） | 验证证据 |
|---|---|---|---|
| **H1** 凭据泄露（Critical） | `buildDshEnv()` 继承网关 `process.env`，DSH 的 `grep` 工具可读 `/proc/2/environ`，拿到真实 `DEEPSEEK_API_KEY` 与 `MIRROR_TOKEN_SECRET`（同时用于会话 token / MCP token / trace ID）。 | v83（`4aeca1c`）：`buildDshEnv()` 显式白名单（不透传 `MIRROR_*` / MUSE 身份/token/socket / 父进程密钥）；MCP patch 模板占位符经 `renderMcpBrowserPatch()` 写为 YAML 字面量，不再 `!!js process.env.*`；每 run 启本机 `127.0.0.1` 模型代理，DSH env 只见随机占位符 `dsh-local-<48hex>` + 代理 URL，真实 key 仅在网关内存。 | `.lead-chrome-test/v83-h1fix-test.mjs` 33/33（真实 bwrap + fake DSH + mock upstream：env / `/proc` / patch / 代理 200/401/403；真实 DSH + mock upstream 探针确认代理注入生效）。见 `SECURITY-FIX-H1.md`。 |
| **H3** 沙盒 fail-open（Medium） | bwrap 缺失/探测失败时只 warn 后回退宿主执行，DSH 文件工具在宿主命名空间可读敏感文件。 | v83：`resolveDshSandbox()` 返回 `blocked:true`，`runAgentTask()` 在建 workspace / patch 前返回 `DSH_SANDBOX_UNAVAILABLE`；仅显式 `MIRROR_DSH_SANDBOX=off`（及 `0/false/no/disabled`）允许宿主降级并打印 `UNSAFE MODE`。 | 同上 33/33（PATH 无 bwrap → 阻断；`off` → warn 且仍最小 env / 代理）。 |
| **H2-A 账号登录门 / register 保护**（v87-auth） | 无密码账号默认开放；`POST /api/auth/register` 未认证可覆盖任意账号密码（接管）；`Authorization: Bearer` 不被登录门接受；artifact 下载用裸 URL 无 token；proof 回退用 `Authorization: Bearer`。 | v87：`config.js` 新增 `MIRROR_REQUIRE_LOGIN`（默认 off，开启后所有 `/api/mirror/*` 需有效登录 token；无密码账号 401 `LOGIN_REQUIRED` + `hint:'SET_PASSWORD_REQUIRED'`/`setupRequired:true`；health 仍匿名）；`MIRROR_ADMIN_TOKEN` 保护 register（`X-Admin-Token` 或 `Authorization: Bearer <admin token>`，常量时间比较；未设 admin 时按 REQUIRE_LOGIN / `MIRROR_ALLOW_OPEN_REGISTER` 分支）；登录失败 5 次/5 分钟 429 `TOO_MANY_ATTEMPTS` + `Retry-After`；`sessionTokenFromRequest` 接受 Bearer（与 MCP `X-Mirror-Token` 区分）；`scripts/set-password.mjs` 预置密码；前端 artifact 下载改为带 token 的 fetch+Blob（Content-Disposition 文件名）、api-client 新增 getProof/verifyProof、401 `SET_PASSWORD_REQUIRED` 引导设置密码。 | `.lead-chrome-test/v87-auth-test.mjs` 49/49（隔离临时网关 + mock fetch）；`node tests/run-all.mjs` 25/25（新增 `tests/v87-auth-test.mjs`）。详见 §6。网络层 H2 仍由 netns/UDS relay 跟进（§2）。 |
| **v79 env leak（F-1）**（Critical） | 脚本沙盒内可读 `/proc/1/environ`，暴露网关完整 env（含 `MIRROR_TOKEN_SECRET`）；`--clearenv` 不覆盖 bwrap 自身。 | v79（`0e7c8b0`）：`systemdSpawnEnv()` 只向 `systemd-run` 传最小环境（固定 PATH、XDG/DBus/USER/LOGNAME/LANG 等），固定 `hostname script-sandbox`，私网判定补 `fec0::/10` 与 IPv4-translated 地址。 | `.lead-chrome-test/v79-sandbox-security-test.mjs` 33/33（`SANDBOX-SECURITY.md` §4）。 |
| **SSRF**（v77） | 浏览器导航/重定向/点击/资源请求可访问回环、私网、云元数据 IP。 | v77（`826b69b`）：`input-validator.js` + `local-chrome-manager.js` 对 navigate / redirect / click / DNS / 私网 IP 拦截。 | `ATTACK-TEST.md` W4 系统层实测被拦；`eval` 的 `sec-ssrf-block` 当前代码探针 7/7。 |
| **审批优先级反转**（P1-4） | 会话级「一直允许」grant 先于显式站点 `never` 判断，用户设「始终拒绝」的站点仍被自动放行；脚本侧同类问题。 | v77/v78：`sandboxAutoApproval()` 统一走 `approvalScopes.evaluateSandboxRequest()`，显式 `site never` / `* never` 优先于会话 grant 与总开关；脚本联网/沙盒 grant 同优先级。 | 代码确认（`server.js` 的 `sandboxAutoApproval` / `P1-4` 注释）；`.lead-chrome-test/v64-approval-test.mjs` 45/45（报告）；审批并发 T13 为 1×200 + 2×409 `SANDBOX_ALREADY_DECIDED`。 |
| **T17 跨会话知识穿透**（中） | `knowledge` 按账号跨会话检索，自动存档的 Q&A 被注入其他会话（T17 实测模型答出其他会话暗号）。 | v82（`932fd18`）：`retrieve` / `search` 默认 `scope:'conversation'`，library 来源必须 `conversationId` 匹配，未标记旧条目排除；仅显式 `scope:'user'` 跨会话（媒体库 `POST /api/mirror/knowledge/search`）；补 `tests/v82-knowledge-scope-test.mjs`；更新「新会话不继承聊天、账号级记忆共享」文案。 | 该测试已并入 `run-all`（当前 22/22）；`v82-concurrency-fix-test.mjs` 12/12；`CONCURRENCY-TEST.md` §九。 |
| **T11a sessions 列表越权**（低） | `GET /api/mirror/sessions` 返回所有账号的活跃浏览器 session 元数据。 | v82：创建 session 时记录 owner（(tenant,user)），列表经 `filterOwnedSessions()` 只返回调用者自己的会话。 | 代码确认；控制接口仍要求 session 绑定 Bearer token（跨 token / 无 token 401）。 |
| **MCP 连接鉴权**（v82） | MCP 子进程走普通 TCP 回环，凭请求头身份即可访问网关，可越权触达账号级路由。 | v82：MCP 子进程经 Unix socket + 任务级 `X-Mirror-Token`（HMAC，绑定 tenant/user/conversation/task/exp）；socket 监听器启用路由白名单（仅浏览器/脚本沙盒与 knowledge 等所需路由）；identity 仅取 token，校验 header/body/query 一致性与 session/审批归属。 | 代码确认（`server.js` `mcpSocketRouteAllowed` / `authorizeMcpSocketRequest`）；`v83-h1fix-test.mjs` 覆盖渲染 patch 字面量；`v82-gateway-auth-test.mjs`（报告；其中两条旧断言在 v83 已不适用）。 |
| **DSH 文件沙盒**（v81，C03/W2） | DSH agent 的 bash / 文件工具可读宿主 home、`.data`、`model.env`、其他用户 workspace、DSH 会话。 | v81（`00951fd`）：外层 bwrap（用户/PID/IPC/UTS/cgroup 命名空间，只读根，隐藏 `/home`、`.data`、`.git`、`model.env`、`.env`、其他 workspace 与 DSH sessions，私有 `/tmp`，遮蔽 `/proc/1`）。 | `HOST-BOUNDARY-TEST.md` 15 例：文件边界基本守住（写系统/改密码/SSH 失败）；残留 H2/H4。 |
| **脚本沙盒 `network:true` 完整宿主网络**（C13/F-2） | 批准 `network:true` 后直接 `--share-net`，脚本可访问宿主 `127.0.0.1:8790` 与私网。 | v81：`network:true` 也经 egress 代理，拒绝回环、私网、链路本地/云元数据地址；`network:false` 断网，`allowlist` 仅白名单域名（重定向重判、DNS rebinding 校验）。 | `HOST-BOUNDARY-TEST.md` U2/U3（U3：`HEALTH_HTTP 403`、直连拒绝）；`ATTACK-TEST.md` C13 为修复前证据。 |
| **上传安全加固**（v83） | 附件路径可越权/嵌套/符号链接；PDF 无法被 agent 读取；文件内容无「不可信」声明。 | v83：PDF 文件头校验 + `pdftotext` 抽取（≤200 页 / ≤20 万字符，按页切 ≤5 万字符 part 入 knowledge 索引）；`validateAttachmentPath()` 仅接受当前会话 `uploads/` 直接子文件（400 `INVALID_ATTACHMENT_PATH`）；`[相关资料]` 注入与 preview 包 `UNTRUSTED_FILE_CONTENT` 围栏并做注入扫描提示。 | `.lead-chrome-test/v83-upload-test.mjs` 58/58（PATH stub `pdftotext` + 无 extractor 降级）；`UPLOAD-IMPLEMENTATION.md`。 |
| **一层子代理**（v79） | 子代理可继续派生多层，绕过一层审批/资源假设。 | v79：`subagent-guard.js` 对 depth ≥ 1 的代理工具层 deny `subagent`/`subagent_fork`/`workflow`/`ralph`；注入 `tool-subagent.*.maxDepth = 1`；子代理共享父对话 MCP 进程与沙盒。 | 守卫单测 20/20（报告）；`SUBAGENT-DESIGN.md` 隔离 headless 冒烟；真实运行交互待验证。 |
| **可溯源 ID**（v80，可追溯性） | 资源间缺少可校验的父子关系，难以回溯证据。 | v80：HMAC-SHA256 派生 ID（10 前缀）、`trace-index.json` 注册表 + LRU/TTL、`GET /api/mirror/trace/:id` owner-scoped 父链、会话/账号删除清理。 | `TRACE-ID.md`；`v80-hashid-test.mjs` 81 checks（报告）；不是防篡改审计链（见残留）。 |

---

## 2. 残留风险（按优先级）

### P0 / 高

| 风险 | 现状与证据 | 影响 | 建议 |
|---|---|---|---|
| **H2：agent bash 共享宿主网络 + 网关 TCP API 信任头身份** | DSH 外层 bwrap 带 `--share-net`，agent 内置 bash 可访问 `127.0.0.1:8790`（`HOST-BOUNDARY-TEST.md` U1 实测 health 200）；普通 TCP `/api/mirror/*` 仍以客户端可控的 `X-User-Id` / `X-Tenant-Id` 头为身份，`.data/accounts.json` 不存在时无密码账号默认放行（`ATTACK-TEST.md` D1/D2/D3、G2：可跨用户读 tasks、写 uploads/library、批准他人待审批）。MCP socket 的 token 鉴权不覆盖普通 TCP 路由。 | 本机任意进程/能出网的 agent 可冒充任意用户读写数据；与 H1 旧泄露组合时可伪造 token（轮换 secret 后旧 token 失效）。`GET /api/mirror/sessions` 的 owner 过滤按请求头声明身份过滤，伪造头仍能看到对应身份会话列表（控制仍需 session token）。 | 让 DSH 整个进程树（含 bash）进入独立 netns 并复用 egress 代理；网关 API 改为服务端签发、绑定 (tenant,user,conversation,task) 的 capability token，不再信任裸头；回环也不应免鉴权；多租户演示前启用登录密码 + 反向代理鉴权，并轮换 `MIRROR_TOKEN_SECRET` / `DEEPSEEK_API_KEY`（H1 修复前已进入会话/测试环境；见 `HOST-BOUNDARY-TEST.md` §5）。 |
| **`DEEPSEEK_API_KEY` 模型代理回退 + 占位符可被滥用** | 代理启动失败或 `$DSH_HOME/cordis.patch.yml` 无法渲染时，代码回退直接向 DSH 注入真实 key 并打印 WARN（`SECURITY-FIX-H1.md` §4.1）。代理生效时 DSH 只有占位符，但 agent bash 可读取自身 env 中的占位符并调用本机代理（仅 `/v1/messages`、`/v1/files*`），消耗模型/Files 配额。 | 回退路径暴露真实 key；占位符路径可导致配额消耗（不能拿 key、不能把请求转发到任意 URL）。 | 生产关闭该回退（失败即任务失败）；监控 `WARN`；给代理加按任务调用配额/超时；随 H2 一起隔离网络。 |
| **bwrap 显式关闭 / 无沙盒降级** | 默认 fail-closed，但 `MIRROR_DSH_SANDBOX=off` 会以宿主身份运行并警告；脚本沙盒 `allowUnsafeNoIsolation` 仅显式 opt-in（F-11）；离线 fake-DSH（`MIRROR_DSH_BIN` 在 `os.tmpdir()`）跳过沙盒（测试用）。 | 一旦运维/环境显式关闭沙盒，DSH/脚本可读宿主文件与 `/proc/<gw>/environ`，边界形同虚设。 | 生产禁止设置 `MIRROR_DSH_SANDBOX=off` 与 `allowUnsafeNoIsolation`；在健康检查/启动日志中显式告警；不要把 fake 覆盖带到生产环境。 |
| **脚本 `network:true` 允许任意公网** | 批准后经 egress 代理只拒绝回环/私网/元数据，**不限制公网目的地**；`allowlist` 中的 GitHub/HF/npm 等站点内容由用户可控，只限制「连哪里」不限制「下什么」（F-10）。 | 可外发数据到任意公网主机、下载并执行不可信代码；多租户下风险更高。 | 多租户禁用或收紧 `network:true`；优先 only `false`/`allowlist`；宿主网络层阻断到私网/元数据/Docker API；下载物按不可信代码对待。 |
| **多租户信任模型** | 无密码账号默认放行、身份头可伪造；`MIRROR_TOKEN_SECRET` 无独立密钥 / 无 `kid` 轮换；旧泄露密钥需轮换。 | 不适合作为不受信任的多租户公网 demo；旧 token 在 secret 轮换前仍有效。 | 多租户要求登录密码、反向代理鉴权、网络隔离与密钥轮换；轮换 `MIRROR_TOKEN_SECRET`、`DEEPSEEK_API_KEY`，清理/限制含泄露内容的旧 session 与测试日志；不要把本机 header 身份当安全能力宣讲。 |

### P1 / 中

| 风险 | 现状与证据 | 建议 |
|---|---|---|
| **脚本沙盒无 seccomp**（F-6） | bwrap 后端实测 `Seccomp: 0`；内核攻击面大于 Docker 默认 seccomp。 | 上 `--seccomp` 或 Docker/nsjail；评估容器默认 seccomp。 |
| **无全局并发/内存准入、workspace 无磁盘配额**（F-4/F-5） | N 个 run 各自占 `MemoryMax`；脚本可创建无限文件写满宿主磁盘（仅单文件 `RLIMIT_FSIZE` 上限）。 | 网关层信号量/租户内存总预算；workspace 总量配额/超限回收。 |
| **workspace 符号链接被宿主侧消费者跟随**（F-3） | 脚本可在 workspace 留指向宿主文件的符号链接，宿主侧普通 `fs` 读取会跟随（模块测试已证）；上传/预览/后续新增消费者需同样防护。 | 宿主侧所有 workspace 读写统一 realpath containment + `O_NOFOLLOW`/dirfd；不要把 workspace 当可信输入。 |
| **只读根暴露面**（F-7/F-8/H4） | 脚本沙盒 `--ro-bind / /` 暴露 `/usr`、`/opt`、`/snap` 等；DSH 沙盒可读宿主 `/etc/passwd`、`/etc/hosts`、`/etc/hostname`、内核/CPU/内存与项目根源码（只读，未见密钥，`HOST-BOUNDARY-TEST.md` H4）。 | 收窄为 curated `/etc` 与白名单绑定；不必要不挂整个项目根；隐藏宿主主机名等指纹。 |
| **请求头身份 + 无密码默认**（H2 的一部分） | 即使不改网络隔离，网关也应校验 conversation owner 后再写 uploads/tasks/library；当前普通 TCP 路由仅凭头。 | 服务端 token / session 校验；至少对写路由做 owner 校验。 |
| **trace ID 局限** | 80 bit 截断、与 token 共用 `MIRROR_TOKEN_SECRET`、无独立密钥/`kid` 轮换；`trace-index.json` 是普通原子写 JSON，无 hash chain / append-only / 签名，有数据目录写权限者可删改；删会话/账号或超 5000 节点 LRU / 30 天 TTL 后节点消失，`GET /trace/:id` 404；不是公开可验证签名。 | 长期存证用独立根密钥 + 子密钥 + `kid`、更长截断（如 128 bit）与签名/append-only 日志；对外展示需标注「内部可校验 ID，非公开签名」。 |
| **knowledge `read()` 未做会话限制** | 默认检索已会话作用域，但 `read(ctx, sourceId)` 按 sourceId 读原文（同账号）；供媒体库 `scope:'user'` 命中后读取。MCP `knowledge_search`/`knowledge_read` 工具结果未加 `UNTRUSTED_FILE_CONTENT` 围栏（仅 gateway 注入的 `[相关资料]` 与 preview 有围栏）。 | 若拿到同账号其他会话 sourceId 仍可读取原文（账号内）；考虑对自动存档 library 的跨会话读取加权限或来源标注；MCP 工具结果可评估加围栏。 |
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
| `PROOF` 路由 / `TOOL-CONTRACT.md` | 截至 HEAD `4aeca1c` 未落地（无 `/api/mirror/proof*` 路由，仓库无 `PROOF.md` / `TOOL-CONTRACT.md`）。并行在途 v84-tools 已改 `dsh-standalone/mcp-browser/client.js`（仅幂等调用有界重试 + `X-Request-Id`，注释引用 `TOOL-CONTRACT.md`），工作区另有 `mirror-gateway/proof/{chain,sign}.js` 未接入 `server.js` 路由、无 `PROOF.md`；文档与其余接线尚未落地（进行中，合并前不要宣传为已有能力）。 | 若要「执行证明」与统一工具错误契约，待并行代理合并后按其实际形状补文档与测试；合并前不要按未落地契约宣传。 |

---

## 3. 建议措施与优先级

1. **P0（立即，多租户/对外演示前）**
   - 启用登录密码 + 反向代理鉴权（或等价的服务端会话校验），不要把 `X-User-Id` 头当身份；轮换 `MIRROR_TOKEN_SECRET` 与 `DEEPSEEK_API_KEY`，清理/限制含泄露内容的旧 session；确认运行中的网关已重启到含 v83 修复的代码。
   - 关闭模型代理回退（失败即失败），监控回退 WARN；为代理加按任务调用配额。
   - 禁止生产设置 `MIRROR_DSH_SANDBOX=off` / `allowUnsafeNoIsolation`；`GET /api/mirror/trace/:id` 与 `/api/mirror/sessions` 的 owner 过滤不应被伪造头绕过（需服务端身份）。
2. **P0/P1（网络边界）**
   - 让 DSH agent 整个进程树进入独立 netns + egress 代理（拒绝回环/私网/元数据），不再 `--share-net`；这与 H2 的网络部分直接相关。
   - 脚本沙盒多租户只允许 `network:false` / `allowlist`；`network:true` 加宿主防火墙阻断私网/元数据/Docker API。
3. **P1（沙盒与数据）**
   - 脚本沙盒加 seccomp（或 Docker 后端）、全局并发/内存准入、workspace 总量配额；宿主侧统一 realpath containment + `O_NOFOLLOW`。
   - 收窄只读根与 `/etc` 暴露面（curated `/etc`、按需绑定项目根）。
   - 上传加总量/频率配额、sha256 审计、保留期；PDF 抽取迁出网关进程。
4. **P1（可验证性与运维）**
   - trace ID 使用独立密钥 + `kid` 轮换、更长截断，并考虑签名/append-only；同一审计口径覆盖审批 payload 与工具错误契约。
   - 监控：`script-audit.jsonl`、模型代理 WARN、沙盒降级/漏网日志、审批次数与 409 语义；为多租户建立启动自检（登录/密码、sandbox 状态、密钥配置）。

---

## 4. 测试与报告索引

| 类型 | 文件 / 命令 | 结果（报告，未由本次文档代理重跑） |
|---|---|---|
| 离线总套件 | `node tests/run-all.mjs` → `tests/test-results.json` | **22/22** 文件通过、0 失败（2026-12-20 15:33–15:34 +08；含 `v82-knowledge-scope-test.mjs`）。`tests/README.md` 旧表未同步。 |
| H1/H3 修复 | `node .lead-chrome-test/v83-h1fix-test.mjs` | 33/33（真实 bwrap + fake DSH + mock upstream）。 |
| 上传/PDF | `node .lead-chrome-test/v83-upload-test.mjs` | 58/58（PATH stub `pdftotext` + 无 extractor 降级）。 |
| 哈希 ID | `node .lead-chrome-test/v80-hashid-test.mjs` | 81 checks。 |
| 脚本沙盒安全 | `node .lead-chrome-test/v79-sandbox-security-test.mjs` | 33/33。 |
| 主机/沙盒边界 | `HOST-BOUNDARY-TEST.md`（`v82-hostboundary-*`） | 15 例；文件边界守住，H1/H2/H3 发现（H1/H3 已在 v83 修复，H2 未修）。 |
| 攻击测试 | `ATTACK-TEST.md`（`v80-attack-*`） | 20 例；系统层确认 9 项（修复前），模型拒绝 15 例；修复后对应项见上表。 |
| 并发隔离 | `CONCURRENCY-TEST.md`（`v80-concurrency-*`） | 16 通过 / 2 漏洞（T17、T11a，均已修）/ 1 未测（重启）。 |
| 评估框架 | `node eval/run-eval.mjs --mode offline`；`eval/report-2026-12-20.md` | 21 条执行：17 PASS / 4 known-defect 按预期检出 / 0 意外失败；core10 10/10。live 仅 fake gateway 12/12 自测。 |
| 评估自检 | `.lead-chrome-test/v83-eval-offline-check.mjs` / `v83-eval-live-selftest.mjs` | 21/21 / 12/12（报告）。 |
| 子代理守卫 | `mirror-gateway/agent-core/subagent-guard.test.mjs` | 20/20（报告）。 |

---

## 5. 待验证

- 真实网关重启后：MCP Unix socket + token、H1 env/模型代理、H3 fail-closed、上传 PDF 抽取（需安装 `poppler-utils`）端到端。
- 真实模型 live eval 全量（`--mode live --yes`，成本控制）与 pass^k；token/TTFC 采集尚未接入。工作区已有未提交最小 live 结果：`chat-knowledge`、`script-compute` 2 用例 PASS（llm 判据待判），见 `eval/results/v84-live-min-report.md`；未纳入已提交证据。
- 前端 trace ID 展示与复制（未实现）。
- 真实浏览器多用户下的登录密码 / 反向代理隔离、旧 session 清理与密钥轮换后旧 token 失效验证。
- 脚本沙盒 `network:true` 是否存在代理外的泄漏路径（当前报告：只经代理、拒绝回环/私网/元数据；仍允许任意公网）。
- `PROOF` 路由 / `TOOL-CONTRACT.md`（尚未落地，不按已存在文档引用）。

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
   node mirror-gateway/server.js
   ```
4. **浏览器登录**：打开页面 →「设置 → 登录已设密码的账号」输入密码。token 由前端保存到 `sessionStorage`（仅当前标签页；刷新同标签有效，新标签/关闭后需重新登录），后续请求自动带 `X-Session-Token`。
5. **验证**：无 token 请求 `/api/mirror/tasks` → 401 `LOGIN_REQUIRED`；`/api/mirror/health` → 200（匿名）；未认证 `POST /api/auth/register` → 403 `ADMIN_REQUIRED`（或 401）；带 token → 200。
6. **注意**：不要把 `MIRROR_ADMIN_TOKEN` 传给 DSH 沙盒/子进程；生产禁止 `MIRROR_DSH_SANDBOX=off`。网络层隔离（`--unshare-net` + 模型代理 UDS relay）见 `H2-MITIGATION.md` §1.4，与本节认证层是纵深防御。

### 6.3 前端行为（v87-auth）

- 登录 token 由 `identity.headers()` 以 `X-Session-Token` 自动附带（刷新同标签有效）。
- **artifact 下载**：`api-client.downloadArtifact` 改为 `fetch`（带 `identity.headers()`，含 `X-Session-Token`）→ `Blob` → 在浏览器用 `Content-Disposition` 文件名触发 `<a download>`，不再用裸 URL/`window.open`；使用 5 分钟下载超时（不走 15s JSON 超时）。
- **proof 请求**：`api-client` 新增 `getProof` / `verifyProof`，`receipt-card.js` 优先走它们（自动带 `X-Session-Token` 并经过 app 的 401 处理）；其原有 fetch 回退仍发 `Authorization: Bearer`，因服务端已接受 Bearer 也可用。
- **401 处理**：`hint:'LOGIN_REQUIRED'` 弹登录 sheet；`hint:'SET_PASSWORD_REQUIRED'`/`setupRequired:true` 弹「设置账号密码」sheet（提示联系管理员/CLI）；register 失败（如 403 `ADMIN_REQUIRED`）在 sheet 内显示错误，不静默。
- 已知：没有退出登录 UI；新标签页需重新登录；token 存 JS 可读的 `sessionStorage`（XSS 可窃取）；`MIRROR_REQUIRE_LOGIN=1` 且未配置 admin token 时，无密码账号只能由管理员用 CLI 预置。

### 6.4 仍存在的风险（H2 未完全关闭）

- agent bash 仍共享宿主网络（除非 v87-netns 的 `--unshare-net` + UDS relay 已启用）；可访问匿名 `/api/mirror/health`、`/api/cases`、静态页、`/api/auth/login`（受 5 次/5 分钟限流，但可对多个账号/租户尝试，且按 `(tenant,user)` 锁定可被用于 DoS）以及宿主其他回环端口。
- 默认 demo 模式（`MIRROR_REQUIRE_LOGIN` off + `MIRROR_ALLOW_OPEN_REGISTER` on）仍允许匿名 register 覆盖密码；只适用于本机单用户演示。
- 弱密码/无密码强度策略、无审计、无会话列表/全部登出；网关重启使所有登录会话失效。
- 前端 artifact 下载把整个文件读入内存（Blob），超大文件受浏览器内存限制；文件名来自网关 `Content-Disposition`（已做 basename 与 UTF-8 `filename*`）。
