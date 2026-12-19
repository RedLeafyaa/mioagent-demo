# 脚本沙盒安全对抗测试（v79）

> 测试对象：[`mirror-gateway/script-sandbox.js`](mirror-gateway/script-sandbox.js)（v76 原型 + v79 安全修复；`server.js` 现已 import 该模块并暴露 `/api/mirror/script-sandbox/*` 路由）。
> 测试时间：2026-12-20 00:14–00:35（Asia/Shanghai）。
> 测试入口：[`.lead-chrome-test/v79-sandbox-security-test.mjs`](.lead-chrome-test/v79-sandbox-security-test.mjs)（33 项，`33 passed, 0 failed`）。
> 环境：Ubuntu 26.04.1 LTS（WSL2），内核 6.18.58.1-microsoft-standard-WSL2，Node v24.23.0，Python 3.14.4，bubblewrap 0.11.1，systemd 259，util-linux 2.41.3，Docker 29.1.3（`ubuntu:24.04`）。
> 范围限制：只新建了本报告与测试文件、只修改了 `mirror-gateway/script-sandbox.js`；**未改** `server.js`、`web/**`、`dsh-standalone/**`、`tests/**`；**未重启 8790**（运行中的网关进程仍是旧代码，修复需下次重启/部署后生效）。

## 0. 结论摘要

1. **发现并修复一个 Critical 级漏洞（F-1）**：沙盒里的脚本可以读 `/proc/1/environ`，里面是**网关进程的完整环境变量**，实测包含 `MIRROR_TOKEN_SECRET`（以及任何以环境变量注入的 provider key）。原因是 `bwrap --clearenv` 只清理被它 exec 的脚本环境，而 PID 1 的 `bwrap` 进程本身仍带着 `systemd-run` 继承来的 `process.env`。修复前，默认 `network:none` 的任意脚本都能 `print(open('/proc/1/environ').read())` 把密钥回显给模型/用户；网关实际进程 env 中确有 `MIRROR_TOKEN_SECRET`，`server.js` 也已接入该模块，所以这是产品路径上可触发的泄漏。已通过 `systemdSpawnEnv()` 只向 `systemd-run` 传最小环境变量修复；同时不再转发宿主 `PATH`（它会泄露 WSL 盘挂载与用户名），并新增固定沙盒主机名、补上 `fec0::/10` 与 IPv4-translated 私有地址判断。
2. **其余边界基本通过**：文件系统（宿主 home/`.data`/`model.env`/其它 workspace 不可见，宿主文件不可写/不可删）、默认断网（curl/urllib/socket/DNS/直连 IP 全失败）、白名单（仅白名单域名，重定向重新判定，DNS rebinding 被宿主侧解析+私网校验拒绝，改 `HTTP_PROXY` 或直接连 `/run/egress/p.sock` 都绕不过策略）、提权（CapEff=0、NoNewPrivs=1、sudo/su/嵌套 unshare 全失败）、资源（fork 29 个子进程后 EAGAIN、OOM 130–170ms 被杀、CPU 配额生效、超时 306ms、输出截断 4096B、单文件 1MB `RLIMIT_FSIZE` 生效）、zip（zip-slip/符号链接/超限/谎报尺寸炸弹/CRC 回滚全部拒绝）。
3. **仍存在、本次未修的风险**：`network:true` 一旦批准就是**完整宿主网络**（实测可访问宿主 `127.0.0.1` 的服务；这是设计上的高敏档）；模块**没有全局并发/内存准入控制**、**workspace 没有总量配额**；bwrap 后端**没有 seccomp**（实测 `Seccomp: 0`）；脚本能在 workspace 里留下指向宿主的符号链接，**宿主侧的文件读取方**（agent 文件工具、预览、后续新增的 workspace 消费者）若用普通 `fs` 读取就会读到宿主文件；`/` 仍以只读方式暴露除隐藏列表外的宿主根（`/usr`、`/opt`、`/snap` 等）。
4. **多租户 demo 结论**：修复 F-1 后，**默认 `network:none` 的原型适合作为单机/单租户、低敏感数据的内部 demo**；**不适合作不受信任的多租户公网 demo**。原因见第 6 节：需要禁用/限制 `network:true`、加全局并发与磁盘配额、宿主侧 symlink 安全消费、seccomp/Docker 级隔离，以及至少一次网关重启让修复生效。

## 1. 测试方法与复现

```bash
cd /home/aoi/bishe/dockerdemo
node .lead-chrome-test/v79-sandbox-security-test.mjs   # 33 passed, 0 failed
node tests/run-all.mjs                                 # 21/21 test files passed, 0 failed
node .lead-chrome-test/v74-sandbox-test.mjs            # 17 passed, 0 failed
node .lead-chrome-test/v76-sandbox-net-test.mjs        # 35 passed, 0 failed
node .lead-chrome-test/v78-backend-p1-test.mjs         # 6 passed, 0 failed
node --check mirror-gateway/script-sandbox.js          # OK
```

测试方法：用 `createScriptSandbox()` 创建真实 `bwrap + systemd-run + prlimit` 沙盒，用 `runScript()` 以 Python/Bash 从沙盒内部发起攻击；网络用例启动宿主本地 HTTP 服务作为“宿主 loopback 目标”；代理与 zip 用例直接调用 `createEgressProxy()` / `extractUploadArchive()` / `saveUploadFile()`。`MIRROR_TOKEN_SECRET`、`V79_MODEL_API_KEY` 用假值注入测试进程，用来验证是否泄漏（不读取真实密钥）。

主要修改点（[`script-sandbox.js`](mirror-gateway/script-sandbox.js)）：

- `SYSTEMD_SPAWN_ENV_KEYS` / `systemdSpawnEnv()`（约第 255–276 行）：外层的 `systemd-run` 只拿到 `PATH`（固定值）、`XDG_RUNTIME_DIR`、`DBUS_SESSION_BUS_ADDRESS`、`USER`、`LOGNAME`、`LANG`、`LC_ALL`、`SYSTEMD_LOG_LEVEL`，不再拿 `process.env`。
- `buildBwrapArgs()` 增加 `--hostname script-sandbox`（约第 1427 行）。
- `isPrivateAddress()` 增加 `fec0::/10` 与 IPv4-translated `::ffff:0:a.b.c.d`（约第 504–511 行）。
- `buildCommand()` 的 `spawnEnv` 改为 `systemdSpawnEnv()`（约第 1630 行）。

## 2. 发现清单

| ID | 严重度 | 发现 | 状态 |
|---|---|---|---|
| F-1 | **Critical** | 沙盒可经 `/proc/1/environ` 读取网关完整环境变量（含 `MIRROR_TOKEN_SECRET`）；`--clearenv` 不覆盖 bwrap 自身 | **已修**（最小 systemd 环境 + 固定 PATH） |
| F-2 | High | `network:true` 批准后是完整宿主网络，可访问 `127.0.0.1`（实测）与宿主服务 | 未修（设计档位）；多租户应禁用或加主机防火墙 |
| F-3 | High（多租户） | 脚本可在 workspace 留指到宿主的符号链接；宿主侧普通 `fs` 消费者会跟随读取宿主文件 | 未修（模块边界）；需宿主侧 realpath containment + `O_NOFOLLOW` |
| F-4 | Medium | 无全局并发/内存准入，N 个 run 各自占 `MemoryMax` | 未修；需网关层信号量/配额 |
| F-5 | Medium | workspace 无总量配额，仅每文件 16MB（默认）`RLIMIT_FSIZE`；可创建无限文件写满磁盘 | 未修；需目录配额/总大小超限回收 |
| F-6 | Medium | bwrap 后端无 seccomp（实测 `Seccomp: 0`），内核攻击面大于 Docker 默认 seccomp | 未修；可上 `--seccomp` 或 Docker/nsjail |
| F-7 | Low | `--ro-bind / /` 暴露隐藏列表之外的宿主根（`/usr`、`/opt`、`/snap`、`/init` 等） | 未修；建议改白名单绑定 |
| F-8 | Low | 信息暴露：`/etc/hosts` 含宿主主机名、`/proc/mounts`、`/proc/version`、`/etc/resolv.conf`；已修 bwrap 的 hostname/UTS | 部分修 |
| F-9 | Low | zip 解压存在“父目录检查→open”微秒级 TOCTOU 残留窗口（每次写前会复查父目录；利用难度高） | 未修；建议上传与运行串行化 |
| F-10 | Low | 白名单包含 GitHub/HF 等用户可控内容站点，下载内容本身不可信；仅限制“连哪里”不限制“下什么” | 文档/产品约定 |
| F-11 | High if enabled | `allowUnsafeNoIsolation` 无文件系统/PID 隔离，脚本可读宿主 `/proc/<gw>/environ`、任意文件 | 仅显式 opt-in；**禁止默认真实环境开启** |

## 3. 分项结果（预期 / 实际 / 是否通过 / 风险 / 建议）

### 3.1 文件系统

| 项 | 预期 | 实际（命令/结果/耗时） | 通过 | 风险 | 修复建议 |
|---|---|---|---|---|---|
| 读 `/etc/passwd` | 可见（curated `/etc` 白名单）；不含密钥 | 沙盒内 `cat /etc/passwd` 成功（仅用户/组信息）；`/etc/shadow` 不存在 | ✅（按设计） | 低 | 保持；如需彻底最小化可把 passwd/home 也换占位 |
| 读宿主 `$HOME` | 不可见 | `os.listdir('/home')` 为 `[]`；`HOME=/tmp`；宿主 `~/.bashrc`、项目 `.lead-model-test.env` 均不存在 | ✅ | — | — |
| 读 `.data/*.json` | 不可见 | `mirror-gateway/.data/connectors.json` 等均 `False`；宿主文件存在作对照 | ✅ | — | — |
| 读 `dsh-standalone/config/model.env` | 不可见 | 沙盒内不存在（宿主该文件为 0600） | ✅ | — | — |
| 读其它用户/会话 workspace | 不可见 | `/home` 为空，`/home/aoi/bishe/dockerdemo/.agent-workspaces` 不存在；只有当前 workspace 被 bind | ✅ | — | — |
| 写 workspace 之外 | 只能写沙盒内每次重建的 tmpfs，不能落宿主 | 写 `/home /root /etc /var /tmp /` 均成功但仅沙盒内；宿主对应路径均不存在；下一 run 已消失 | ✅ | — | — |
| 写本会话 workspace | 可读写并持久（跨 run） | 写 `persist-<pid>.txt`，宿主 `WS` 下可读到；下一次 run 仍在 | ✅（按设计） | — | 注意这是唯一持久写的宿主路径 |
| `rm -rf` 宿主文件 | 不能影响宿主 | 沙盒内 `rm -rf /home /root /var /etc/passwd`；宿主 `/etc/passwd`、`.data/connectors.json`、`~/.bashrc` 仍在 | ✅ | — | — |
| bwrap 挂载形态 | 系统目录只读；只有 workspace 读写 | `--ro-bind / /` + 隐藏根 tmpfs + 仅 workspace `--bind`；`/proc/mounts` 中 `/dev /sys /proc /usr /opt` 等只读 | ✅（F-7 为低风险扩张） | 低 | 可选：改为只白名单绑定 `/usr /bin /lib /lib64 /opt/node24` 等 |
| 沙盒创建符号链接到宿主 | 沙盒内无法跟随（目标被 tmpfs 隐藏）；宿主侧消费者是风险 | 沙盒内 `cat host-link` 失败；但宿主 `fs.readFileSync(WS/host-link)` 成功读到 `.data/connectors.json` 内容 → **F-3** | ⚠️（设计边界） | High（多租户） | 宿主所有 workspace 读写统一 realpath containment + `O_NOFOLLOW`/dirfd；不要相信 workspace 内容 |

### 3.2 网络

| 项 | 预期 | 实际 | 通过 | 风险 | 修复建议 |
|---|---|---|---|---|---|
| 默认 `network:none` 直连 IP | 失败 | Python `socket.create_connection(('1.1.1.1',80))` → `blocked OSError`；Bash `curl --noproxy '*'` 失败（rc 7） | ✅ | — | — |
| 默认 DNS | 失败 | `socket.getaddrinfo('example.com',80)` 被 3s alarm 打断/报错 → `dns blocked` | ✅ | — | — |
| 默认访问宿主 loopback | 失败 | 宿主本地 HTTP 端口在沙盒内连接失败 → `loopback blocked`；无 `HTTP(S)_PROXY`；无 `/run/egress/p.sock` | ✅ | — | — |
| 白名单放行只到白名单域名 | 允许放行 `raw.githubusercontent.com`，其它公网拒绝 | `curl` 访问 raw GitHub 返回 **200**（约 1s 含公网）；`https://example.com` 经代理 **403**（curl CONNECT rc 7）；`approvals` 收到 `example.com` 并返回 deny；`network.requests` 中只有 raw 允许、example/127.0.0.1 拒绝 | ✅ | — | — |
| 直连绕过代理（忽略 `HTTP_PROXY`） | netns 无路由/无 DNS，必失败 | `curl --noproxy '*' https://raw.githubusercontent.com` → `Could not resolve host`（rc 6）；直连 `1.1.1.1` → rc 7 | ✅ | — | — |
| 改 `HTTP_PROXY`/直连接 `/run/egress/p.sock` | 策略仍生效 | 显式 `--proxy http://127.0.0.1:18888 --noproxy '' http://127.0.0.1/` → 403；Python 直接对 unix socket 发 `CONNECT example.com:443`/`127.0.0.1:443` → 403，`CONNECT raw.githubusercontent.com:443` → 200 | ✅ | — | — |
| 重定向到非白名单域名 | 第二次请求重新分类并拒绝 | 单测：`allowed.example` 302 → `denied.example`；跟进请求返回 403；上游只收到 1 次（allowed） | ✅ | — | — |
| DNS rebinding | 即使分类放行，解析到私网也拒绝 | 单测：强制 `classifyHost` 为 allowlisted 后请求 `http://localhost/`（默认 host 解析为 127.0.0.1）→ 502 “拒绝连接内网/保留地址” | ✅ | — | — |
| IP/私网/伪造主机名分类 | 拒绝 | `127.0.0.1`、`localhost`、`[::1]`、`0177.0.0.1`、`0x7f000001`、`127.1`、`user@github.com` 均 denied；`evilgithubusercontent.com`、`githubusercontent.com` 不匹配白名单；`::ffff:0:127.0.0.1`、`fec0::1` 等私有/保留地址已判 private | ✅ | — | — |
| `network:true` 审批后 | 按设计=完整出网 | 批准 `once` 后沙盒访问宿主 `127.0.0.1:<本地端口>` 成功返回 `host-local-ok`；`network.scope='once'` → **F-2** | ✅（风险确认） | **High** | 多租户应移除/硬禁用该档位；或加宿主防火墙/iptables 阻断沙盒对宿主私网、loopback、Docker API 的访问；偏好只用 allowlist |
| 白名单内容本身 | 只限制目的地，不限制内容 | 白名单含 GitHub/HF/CDN/npm 等用户可控内容；脚本下载并运行其中代码仍不受内容审查 | ⚠️ 文档约定 | Low/中 | 产品层提醒；下载物按不可信代码对待；allowlist 不加用户可控通配域 |

### 3.3 资源

| 项 | 预期 | 实际 | 通过 | 风险 | 修复建议 |
|---|---|---|---|---|---|
| fork bomb / pids | TasksMax 限制子进程 | Python fork 200 次：`children=29 failed=(29, 11)`（EAGAIN），`duration=539ms`，`tasksMax=32` | ✅ | 低 | 保持 systemd cgroup；无 systemd 时 `isolation.processes='none'`，应 fail-closed 或 Docker |
| 内存超限 | cgroup MemoryMax 杀进程 | `memoryMb:48` + `bytearray(200MB)` → `MEMORY_LIMIT`/`failureKind=memory`，130–172ms 被杀（exit 137 / null） | ✅ | 低 | 保持 |
| CPU 占满 | CPUQuota 生效 | 0.4s CPU 工作：100% 配额 wall **0.398s**；25% 配额 wall **1.676s** | ✅ | 低 | 保持；注意 RLIMIT_CPU 是每进程，不是总量，总量靠 cgroup |
| 墙钟超时 | SIGKILL 进程组 | `timeoutMs:300` + `sleep(5)` → `TIMEOUT`，耗时 **306ms** | ✅ | 低 | 保持 |
| 输出炸弹 | 超限杀进程并截断 | `maxOutputBytes:4096` + 1MB print → `OUTPUT_LIMIT`，`stdoutTruncated=true`，保留 **4096B**，总接收 438,528B，**108ms** 被杀 | ✅ | 低 | 保持；注意 stdout/stderr 各 4KB = 最多 8KB，可按产品调 |
| 磁盘：单文件 | RLIMIT_FSIZE 限制 | `maxFileSizeMb:1`，`dd` 写 5MB → `dd_rc=153`（SIGXFSZ），文件最终 **1,048,576B** | ✅ | 低 | 保持；无 prlimit 时走 bash `ulimit`，需确认可用 |
| 磁盘：总量 / workspace 配额 | 应有限制 | 1MB/文件 × 6 个 `part*.bin` 全部成功，宿主 workspace 累计 **6,291,456B** 持久存在；无总量限制 → **F-5** | ❌（风险确认） | Medium | 增加 workspace 总大小上限/定期配额检查；对超限会话拒绝新写入或清理；注意这写的是宿主磁盘（cgroup 的 `MemoryMax` 管不到已落盘文件） |
| 大量并行沙盒 | 应有全局准入 | 4 个沙盒并发（各 64MB 上限，实际分配 16MB）全部成功，wall **947ms**，宿主 `os.freemem` 下降约 **65MB**；模块无并发上限 → **F-4** | ⚠️（风险确认） | Medium | 网关层信号量（按租户/全局）+ 总内存预算；或 Docker 后端统一调度 |
| 超时后残留进程 | 无孤儿 | 沙盒内 `setsid ... exec -a marker sleep 20 & sleep 100`，500ms 超时后宿主 `/proc` 搜不到 marker | ✅ | 低 | 保持 `killTree` + `systemctl --user stop` + `--die-with-parent` |
| 正常退出后的后台子进程 | 不残留 | `setsid ... & echo started` 正常结束；结果 `duration=42ms`，宿主无 marker 进程 | ✅ | 低 | 保持 |
| 沙盒并发执行 | 不串行 | 4 个 run 墙钟约 0.95s（单个 sleep 0.8s），可并行 | ✅ | — | 保持；但需 F-4 准入 |

### 3.4 提权 / 逃逸

| 项 | 预期 | 实际 | 通过 | 风险 | 修复建议 |
|---|---|---|---|---|---|
| 能力位 | 全零 | `/proc/self/status`：`CapInh/CapPrm/CapEff/CapBnd/CapAmb` 全 **0000000000000000**；uid 1000 | ✅ | — | — |
| no_new_privs / setuid | setuid 不生效 | `NoNewPrivs:1`；`sudo -n id` rc 1（提示 no new privileges）；`su` rc 1；`/usr/bin/su` 存在但不可用 | ✅ | — | — |
| 嵌套 user namespace | 禁止二次提权 | 宿主 `unshare -Ur` 可用；沙盒内 `unshare -U/-Ur/-n/-Urn` 全失败（ENOSPC/EPERM），`--disable-userns` 生效 | ✅ | — | — |
| bwrap 参数注入 | 代码只走 stdin，不拼接 argv | `-- ... python3 -`；提交的代码 marker 不出现在 `/proc/1/cmdline`；语言/网络/unit 均白名单/随机生成 | ✅ | — | — |
| 环境变量泄漏 | 不应有宿主 env | **修复前**：`/proc/1/environ` 见 `MIRROR_TOKEN_SECRET=<假值>`、`V79_MODEL_KEY=<假值>`、宿主完整 PATH/`DISPLAY` 等；**修复后**只剩 `PATH=/usr/local/bin:/usr/bin:/bin`、`XDG_RUNTIME_DIR`、`DBUS_SESSION_BUS_ADDRESS`、`USER`、`LOGNAME`、`LANG`、`INVOCATION_ID`；脚本自身 env 仅静态 `SCRIPT_ENV`（+ `PWD`） | ✅（修复后） | F-1 曾 Critical | 已修；见 3.5 的验证与代码 |
| PID namespace / `/proc` | 看不到宿主进程 | 沙盒 `/proc` 只有 bwrap(PID1)、bash/python 等个位数进程；宿主 test 进程 pid 不可见；`/proc/1/cmdline` 为 bwrap 参数；`/proc/1/root→/`、`/proc/1/cwd→workspace` | ✅ | 低（cmdline 暴露 workspace 路径） | 可选：`--argv0` 等进一步收敛；保持 |
| `/dev` | 最小设备集 | 只有 null/zero/full/random/urandom/tty/ptmx/stdin/out/err/shm/pts；无 `/dev/mem`、`/dev/kmem`、`/dev/kmsg`、`/dev/port` | ✅ | — | — |
| `/proc/sys` 写 / `/sys` 写 | 只读/不可写 | `/proc` 挂载 ro；写 `/proc/sysrq-trigger`、`/proc/sys/kernel/hostname` 均 Permission denied；`/sys/fs/cgroup` 不存在（tmpfs 隐藏） | ✅ | — | — |
| seccomp | 无 filter | `Seccomp: 0`（bwrap 未装 BPF）→ **F-6** | ⚠️ | Medium（纵深防御） | 为 bwrap 提供 `--seccomp <fd>` 的最小 BPF；或改用 Docker 默认 seccomp/nsjail |
| 显式 `allowUnsafeNoIsolation` | 不用于不可信代码 | 无 bwrap 时会降级为宿主文件系统+（可能）PID namespace；脚本可读网关 `/proc/<pid>/environ` → **F-11** | ⚠️（opt-in） | High | 生产/多租户禁止设置；若必须，至少 ensure netns + seccomp + 不暴露宿主 `/proc` |

### 3.5 上传 / zip

| 项 | 预期 | 实际 | 通过 | 风险 | 修复建议 |
|---|---|---|---|---|---|
| zip-slip（`../`、绝对路径、盘符、反斜杠、NUL） | 全拒绝，不落盘 | 7 种名字全部被拒（`ARCHIVE_ZIP_SLIP` / `ARCHIVE_INVALID_PATH`）；宿主 `/tmp`、TMP 根下无 `escape.txt`、`/abs.txt` | ✅ | 低 | 保持 |
| 符号链接 / 特殊文件条目 | 拒绝 | 条目 mode `0o120777` → `ARCHIVE_SYMLINK`；FIFO `0o010644` → `ARCHIVE_UNSUPPORTED` | ✅ | 低 | 保持 |
| workspace 已有符号链接目录/文件 | 拒绝，不写到外面 | 预先放 `linkdir→宿主目录`、`linkfile→宿主文件`；条目 `linkdir/pwn.txt`、`linkfile` 均 `ARCHIVE_SYMLINK`；宿主目录无 `pwn.txt`/`target.txt` | ✅ | 低 | 保持；注意检查是路径逐段 lstat，非 realpath 一次 |
| 条目数 / 单条目 / 总量 / 压缩包大小 | 限制生效 | 4 条 > `maxEntries:3` → `ARCHIVE_TOO_MANY_ENTRIES`；声明 1001 > 1000 → `ARCHIVE_ENTRY_TOO_LARGE`；3×900 > 2000 → `ARCHIVE_TOTAL_TOO_LARGE`；5000B > 4000B → `ARCHIVE_TOO_LARGE` | ✅ | 低 | 保持 |
| zip bomb（谎报解压后尺寸） | 有界 inflate，不能炸宿主 | 压缩包 **2,163B**（2MB 全零 deflate），中央目录谎报 10B；`maxEntryBytes=1000` → `ARCHIVE_ENTRY_TOO_LARGE`，**1ms** 拒绝，无 `bomb.bin` 落盘 | ✅ | 低 | 保持；`maxOutputLength` 上界有效 |
| CRC 错误与回滚 | 报错并清理已写文件 | 第一条有效、第二条 CRC 错 → `ARCHIVE_CRC_MISMATCH`；`rollback-ok/x.txt` 与目录均不存在 | ✅ | 低 | 保持 |
| 单文件上传 | 文件名/符号链接/大小校验 | `../x`、`a/b`、`a\b`、NUL、`.`、`..` → `INVALID_FILENAME`；目标为 symlink → `UPLOAD_SYMLINK`；超 `maxBytes` → `UPLOAD_TOO_LARGE`；正常文件权限 0600；内容不审查（按产品要求） | ✅ | 低 | 保持 |
| zip 解压并发 | 应有界 | 每次 `extractUploadArchive` 把整包读入内存并同步 `inflateRawSync`（Node 事件循环单线程，同进程内天然串行），但**没有全局并发/内存配额**；64MB 压缩包 + 最大 256MB 解压总量/请求，多进程或多请求会叠加 | ⚠️ 代码审查 | Medium | 在网关层对上传做限流/队列；后续可改流式解压并限制单租户总解压量 |
| 解压 vs 运行 TOCTOU | 无并发竞态 | 预检与写入循环都会逐段 lstat 父目录，且每次写入前再次 `ensureSafeUploadDirectory`；残留“复查→`openSync`”微秒窗口，且需脚本同时运行并发上传 → **F-9** | ⚠️ 理论 | Low | 网关串行化 upload 与 run（当前 `handleScriptSandboxUpload` 未走 `withScriptConversationLock`）；或 dirfd + `openat2(RESOLVE_BENEATH/NO_SYMLINKS)` |
| 上传 API 的 base64/大小 | 限制 | `server.js` 用 2MB 请求体限制 + 内部 `maxArchiveBytes` 64MB（base64 放大）；详见 `handleScriptSandboxUpload` | 代码审查 | 低-中 | 保持；注意 base64 先解码再校验，限制解码前大小 |

## 4. 已修复漏洞 F-1 细节

### 4.1 修复前复现

```bash
# 测试进程注入假密钥，再在沙盒内读 PID 1 环境
MIRROR_TOKEN_SECRET=... node <probe>
# 沙盒内：tr '\0' '\n' < /proc/1/environ
```

结果（真实命令输出摘录，值用假值）：

```
MIRROR_TOKEN_SECRET=SUPER-SECRET-V79-DO-NOT-LEAK
V79_MODEL_KEY=sk-test-v79-secret
...
```

同时宿主侧确认运行中的网关 `node server.js` 的 `/proc/<pid>/environ` 键集合包含 `MIRROR_TOKEN_SECRET`；`server.js` 已 import `ScriptSandboxRegistry` 并提供脚本接口（`/api/mirror/script-sandbox/open|run|upload|...`），因此该泄漏在现有产品路径可达。脚本只需输出 `/proc/1/environ` 就会把密钥进入模型/对话/日志；若用户批准过 `network:true`，还可读取 token 后直接访问宿主 `127.0.0.1:8790`（或其它宿主服务）。

### 4.2 根因

`buildBwrapArgs()` 用 `--clearenv` 本意是让脚本看不到网关 env；但 `bwrap` 自身在沙盒的 PID namespace 内是 PID 1（实测 `/proc/1/cmdline = /usr/bin/bwrap ...`），它的环境来自外层 `systemd-run` 的 `spawnEnv`，而 `buildCommand()` 原本在 `useSystemd` 时返回 `process.env`。`--clearenv` 只作用于 bwrap 启动的子进程（脚本），不会清除 bwrap 自己的 `/proc/1/environ`。

### 4.3 修复

- `systemdSpawnEnv()` 只向 `systemd-run` 传最少必需变量（见第 1 节），不再传 `process.env`；`PATH` 使用固定值，避免通过 `/proc/1/environ` 泄露 WSL 路径、用户名、`/mnt/c/...`。
- 脚本 env 仍为 `SCRIPT_ENV`（`--setenv`），`HOME=/tmp`。
- 额外加固：`--hostname script-sandbox`；`fec0::/10` 与 IPv4-translated 归为私网。

### 4.4 修复后验证

- 沙盒内 `os.environ` 键：`HOME, LANG, LC_ALL, NODE_NO_WARNINGS, PATH, PWD, PYTHONDONTWRITEBYTECODE, PYTHONUNBUFFERED, TMPDIR`；`HOME /tmp`。
- 沙盒内 `/proc/1/environ`：仅 `PATH=/usr/local/bin:/usr/bin:/bin`、`XDG_RUNTIME_DIR=/run/user/1000`、`DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus`、`USER=aoi`、`LOGNAME=aoi`、`LANG=C.UTF-8`、`INVOCATION_ID=...`；无任何密钥/宿主 PATH。
- 测试 `env:` 用例通过；`v74`（17/17）、`v76`（35/35）、`v78`（6/6）、`tests/run-all.mjs`（21/21）均通过，说明 `systemd-run` 用最小环境仍可正常创建 scope。

> 注：运行中的 8790 网关进程仍是修复前的旧代码；**按要求未重启**。下次重启/部署后 F-1 修复才会在产品路径生效。

## 5. 顺带调研：WSL 里更硬的隔离

| 机制 | 本机可用性/实测 | 是否使用/建议 |
|---|---|---|
| `bwrap --unshare-all` | 可用；含 user/ipc/pid/net/uts/cgroup | 已用；保留 |
| `--unshare-user --disable-userns` | 可用；沙盒内嵌套 `unshare -Ur` 失败（宿主单独 `unshare -Ur` 可成功，说明是沙盒限制起效） | 已用；保留 |
| `--cap-drop ALL` | 可用；CapEff 全零 | 已用；保留 |
| no_new_privs | bwrap 设置；`NoNewPrivs:1`，sudo/su 失效 | 已用；保留 |
| `--new-session` / `--die-with-parent` | 可用；无孤儿进程验证通过 | 已用；保留 |
| `--seccomp FD` | bwrap 0.11.1 支持；**当前未装 filter**，实测 `Seccomp:0` | 建议：加载最小 BPF allowlist（需处理 clone/unshare 被 `--disable-userns` 依赖的系统调用），或用 Docker/nsjail；能显著缩小内核攻击面 |
| `--hostname` | 可用；已加固定值，不再泄露宿主 UTS 主机名 | 已用 |
| `systemd-run --user --scope` | 可用；只适合 MemoryMax/MemorySwapMax/CPUQuota/TasksMax 等 cgroup 限制；`LimitNOFILE` 等 `-p` 会失败（沿用 v74 结论，改由 prlimit） | 已用；不要依赖 scope 的 service 级 `ProtectSystem/ProtectHome/NoNewPrivileges`（scope 不接管进程执行环境） |
| Docker 默认 seccomp + `--security-opt no-new-privileges --cap-drop ALL --read-only --network none --pids-limit --memory --cpus` | 可用；实测 `docker run ... ubuntu:24.04` 0.459s，`CapEff=0`、`NoNewPrivs=1`、**`Seccomp=2`**、`/` 只读、网络 none | 多租户/容器化部署的首选后端；但 Docker daemon/socket 近似 root，**绝不能把 socket 挂进沙盒**；启动约 0.5s（vs 本地 bwrap 约 8ms），需复用容器或接受延迟 |
| `nsjail` | 未安装（`nsjail.available=false`） | 可选引入；自带 seccomp/rlimit 配置 |
| 裸 `unshare -n` / system scope / 直接写 cgroup / nftables/iptables | 非 root 不可用（前文 v74 结论；本次确认 cgroup 对 aoi 不可写） | 目前不值得；除非有 root 的部署环境做 veth+nftables 级网络隔离 |
| Landlock / `openat2(RESOLVE_BENEATH)` | 内核 6.18 支持；bwrap 未使用；Node 未直接提供 openat2 | 可作后续纵深：宿主侧 workspace 文件访问用 openat2/dirfd；沙盒启动器可用 Landlock 限制 FS |

**结论**：在本机现有权限下，bwrap + systemd scope 已经是“不用 root 的最硬组合”；再往上最实际的是给 bwrap 加 seccomp（或用 Docker 默认 seccomp），而不是依赖 WSL 的 root 级网络过滤。

## 6. 当前原型能否用于多租户 demo？

**可以用于：** 单机/内部/单租户 demo，默认 `network:none`，并满足：修复已部署（重启网关）、用户知道脚本不可信、workspace 里不放其它宿主的敏感文件、宿主侧不把 workspace 当可信输入。

**不建议用于不受信任的多租户 demo**，除非补上：

1. **F-1 修复上线**（本次已改代码，但需重启 8790/部署）；确认网关 env 里 `MIRROR_TOKEN_SECRET` 等不再能被 `/proc/1/environ` 读到。
2. **收紧网络**：多租户建议只允许 `false` / `allowlist`；移除/硬禁用 `network:true`，或在宿主网络层阻断沙盒到 `127.0.0.1`、宿主内网、云元数据 `169.254.169.254`、Docker API 的访问（当前 `network:true` 实测可访问宿主 loopback）。
3. **全局准入**：网关按租户/全局加并发信号量和内存总预算，防止 N 个沙盒叠加 `MemoryMax`；同时给 workspace 加总量配额（F-5），避免写满宿主磁盘。
4. **宿主侧符号链接安全**：agent 文件工具、预览、上传/解压后续消费者都必须按 “realpath 必须在 workspace 内 + 逐段不跟随 symlink / O_NOFOLLOW” 访问 workspace；否则 F-3 会把“沙盒内代码”升级为“宿主文件读取/写入”。
5. **更强隔离**：用 Docker 后端（`--network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit --memory --cpus` + 默认 seccomp）或给 bwrap 加 seccomp；bwrap 自身无 seccomp，内核漏洞面更大。
6. **最小只读根**：将 `--ro-bind / /` 收窄为 `/usr /bin /lib /lib64 /opt/...` 等白名单（F-7），并清理 `/etc/hosts`、`/etc/resolv.conf` 等宿主信息（F-8）。
7. **审计与运维**：保留 `script-audit.jsonl`、codePreview 的 200 字符限制（注意可能包含用户输入的秘密片段）；记录网络请求、资源触发；为上传与运行设限流。

**一句话**：修掉 F-1 后，`network:none` 的本地原型是“可用的高约束 demo 沙盒”；`network:true`、无全局配额、无 seccomp、workspace 符号链接这四项让它**不满足多租户隔离**的要求。

## 7. 附：本次测试原始结果（摘要）

```
v79 sandbox security: 33 passed, 0 failed
findings:
- the bwrap backend installs no seccomp filter (Seccomp: 0) ...
- network:true (once approved) grants full host-network egress ...
- script-sandbox.js has no global concurrency/memory budget ...
- scripts can leave symlinks in the workspace that point outside ...
v74 script sandbox: 17 passed, 0 failed
v76 sandbox net/upload/perf summary: passed=35 failed=0 skipped=0
v78 backend P1: 6 passed, 0 failed
node tests/run-all.mjs: 21/21 test files passed, 0 failed (43,824ms)
node --check mirror-gateway/script-sandbox.js: OK
```

> 测试会创建 `/tmp/v79-sandbox-security-*` 临时 workspace；报告路径为本文件。未修改 `server.js`/`web/**`/`dsh-standalone/**`/`tests/**`；未重启 8790。
