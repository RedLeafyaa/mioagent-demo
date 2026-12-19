# 脚本沙盒性能实测（v76）

> 采样时间：2026-12-19 23:07–23:09（Asia/Shanghai，UTC 15:07–15:09）。
> 采样对象：`mirror-gateway/script-sandbox.js`（v76 原型，bwrap + systemd-run + prlimit 后端）。
> 复现入口：`node .lead-chrome-test/v76-sandbox-net-test.mjs`（会打印 launch/run/OOM/并发数字；阈值刻意放宽）。
> 未改 `server.js`/`web/**`/`tests/**`；未重启 8790。

## 1. 环境

| 项 | 值 |
|---|---|
| 系统 | Ubuntu 26.04.1 LTS（WSL2），用户 `aoi`（uid 1000，非 root） |
| 内核 | `6.18.58.1-microsoft-standard-WSL2` |
| CPU / 内存 | 32 逻辑 CPU；`MemTotal` 约 7,785 MB；无 swap 使用 |
| Node / Python | Node v24.23.0 / Python 3.14.4 |
| 隔离工具 | bubblewrap 0.11.1；systemd 259；util-linux 2.41.3 `prlimit` |
| Docker | 守护进程可用；本地镜像 `ubuntu:24.04`（Docker 后端未在模块内实现，仅作路径对比） |

说明：这是共享 WSL2 主机上的单次采样（多数为 5 次中位数；Docker 3 次；OOM/超时/输出各 3 次；并发 2 轮），不是隔离的基准测试机。绝对值会有 ±10–30% 波动，结论看数量级和相对关系。

## 2. 启动/执行耗时

### 2.1 沙盒与各后端启动

| 测量 | 方式 | 中位数 / 结果 |
|---|---|---|
| 创建沙盒元数据 | `createScriptSandbox()`，500 次平均 | **0.06 ms/次**（总计 29.4 ms） |
| bwrap 路径 | `bwrap --unshare-all [--unshare-user --disable-userns] --ro-bind / / --proc /proc --dev /dev /bin/true`，5 次 | **8.5 ms** |
| unshare 路径 | `unshare -rn /bin/true`，5 次 | **3.4 ms** |
| systemd scope | `systemd-run --user --scope --quiet --collect --unit=... -p MemoryMax=67108864 -p MemorySwapMax=0 /bin/true`，5 次 | **10.9 ms** |
| Docker 路径 | `docker run --rm --network none --memory 64m --memory-swap 64m --pids-limit 32 --cpus 0.5 --cap-drop ALL --security-opt no-new-privileges --read-only ubuntu:24.04 true`，3 次 | **504.9 ms** |
| `runScript` bash `true` | 完整 bwrap + systemd-run + prlimit，5 次 | **76 ms** |
| `runScript` Python `print(6*7)` | 5 次 | **87 ms** |
| `runScript` Node `console.log(1)` | 5 次 | **102 ms** |
| 直接 Python `python3 -c 'print(1)'` | 5 次 | **21.0 ms** |
| 直接 Node `node -e 'console.log(1)'` | 5 次 | **41.1 ms** |
| 直接 Bash `bash -c true` | 5 次 | **2.5 ms** |

结论：

- bwrap/unshare/systemd-run 本身都是 **个位数到十几毫秒**；`runScript` 的 ~76–102 ms 主要是 Python/Node 解释器启动 + systemd scope + prlimit + 输出/审计开销。直接 Python 21 ms → 沙盒 Python 87 ms，沙盒固定开销约 **66 ms**。
- Docker `docker run` 约 **0.5 s**，是本地 bwrap 路径的约 6 倍（主要是容器创建/启动）。Docker 后端适合容器化部署或需要更强隔离/网络控制的场景，不适合每个 snippet 都走容器；如果接线，建议常驻/复用容器或明确接受 ~0.5 s 启动延迟。
- Node 比 Python 慢约 15–20 ms，符合 V8 启动成本；`--max-old-space-size` 只在无 cgroup 时注入，本机有 cgroup 所以走 cgroup 内存限制。

### 2.2 allowlist 代理开销

| 测量 | 中位数 |
|---|---|
| `runScript` Python `print(1)`，`network:false` | **87 ms** |
| `runScript` Python `print(1)`，`network:'allowlist'` | **153 ms** |
| allowlist 额外开销（代理 + relay + 就绪探测） | **+66 ms** |
| allowlist 访问 `https://raw.githubusercontent.com/psf/requests/main/README.md` | **753 ms**（3 次均 HTTP 200；含公网下载） |
| 解压 318 字节 zip（3 文件） | **0.97 ms** |

说明：allowlist 模式每次 run 创建一个宿主 egress proxy（Unix socket）和一个沙盒内 Node relay，并轮询 `/dev/tcp` 等待 relay 就绪；~66 ms 是这些固定成本。默认 `network:false` 不启动代理/relay，因此没有这部分开销。真实 GitHub raw 的 753 ms 主要是网络往返，不代表代理本身；三次都返回 200 且未调用 `authorizeNetwork`。

## 3. 资源限制触发

| 场景 | 配置 / 脚本 | 结果 |
|---|---|---|
| 64MB 内存上限 OOM | `memoryMb:64`，Python `x = bytearray(200*1024*1024)` | 3 次：**177 / 128 / 134 ms**；全部 `exitCode=137`，`failureKind='memory'`，`error='MEMORY_LIMIT'`；没有输出 |
| 墙钟超时 | `timeoutMs:500`，Python `time.sleep(5)` | 3 次：**507 / 506 / 505 ms**；`timedOut=true`，`failureKind='timeout'`，`signal='SIGKILL'` |
| 输出上限 | `maxOutputBytes:4096`，Python `print('x'*(1024*1024))` | 3 次：**93 / 116 / 79 ms**；`outputLimitExceeded=true`，`failureKind='output_limit'`，`stdoutTruncated=true`；累计收到约 329–512 KB 后被杀，保留输出仍被截到 4 KB |

结论：

- **OOM 杀得很快**（约 0.13–0.18 s，含 Python 启动与分配），64MB 下 Python 分配 200MB 稳定触发；systemd cgroup 的 `MemoryMax` 生效。注意这是 64MB 小上限；默认 256MB 下触发时间会随分配/触碰页速度变化，但机制相同。
- 墙钟超时精度约 **±10 ms**（500 ms 请求在 505–507 ms 返回），SIGKILL 生效。
- 输出上限触发很快（<120 ms）；进程在产生大量输出时被杀，`stdoutBytes` 记录的是实际到达网关的字节数（用于审计），返回给 agent 的 stdout 被截到 `maxOutputBytes`。持续输出型脚本不会无限占用管道/内存。

## 4. 并发 2 个沙盒

脚本：两个独立 workspace 的沙盒各分配 64MB Python `bytearray` 并 `sleep 1.2s`；在宿主侧扫描 `/proc/*/cgroup` 找到两个 `script-sandbox-*.scope`，读取 `memory.peak` / `memory.current` / `cpu.stat`，同时记录 `/proc/meminfo` 的 `MemAvailable`。

| 轮次 | 墙钟 | 宿主 MemAvailable 前→采样 | 沙盒 A memory.peak | 沙盒 B memory.peak | A/B CPU usage |
|---|---|---|---|---|---|
| 1 | **1,359.7 ms** | 6,865,480 → 6,729,584 KB（-132.7 MB） | **71.9 MB** | **71.7 MB** | 88.6 / 87.6 ms |
| 2 | **1,368.9 ms** | 6,858,128 → 6,718,724 KB（-136.1 MB） | **71.4 MB** | **71.6 MB** | 81.2 / 75.6 ms |

- 两个 1.2s 的沙盒并发执行，墙钟约 **1.36s**（不是 2.4s），说明可以并行；各自 cgroup 内存峰值约 **71–72 MB**（64MB Python 数据 + 解释器/bwrap 开销），宿主可用内存下降约 **133–136 MB**，与两个沙盒的合计相符。
- 每个沙盒 CPU 时间约 **76–89 ms**（主要是启动和 64MB 触碰页；`sleep` 不占 CPU），两个并发时 CPU 远不是瓶颈（本机 32 逻辑 CPU）。真正的限制通常是内存、磁盘/workspace 大小和 systemd scope 数量。

## 5. 结论与建议

### 5.1 适合多少并发

- **本机（8GB 内存 / 32 vCPU）默认建议：每网关进程并发 2–4 个脚本沙盒**。2 个并发实测合计约 143 MB cgroup 内存、墙钟 1.36s；4 个按 256MB 上限估算约 0.6–1GB 峰值，仍在 8GB 主机的安全范围（还要留内存给网关、浏览器和系统）。
- 如果每个沙盒都按默认 `memoryMb:256` 并跑满（如 numpy/Node 构建），4 个并发理论上可到 ~1GB；8 个并发约 2GB。**不建议在 8GB 主机上默认超过 4–8 个**；超过时先降低单沙盒 `memoryMb` 或加内存/换独立主机。
- 对当前原型，单次 run 默认 `memoryMb:256`、`cpuQuotaPercent:100`（1 核）、`tasksMax:64` 是合理起点；小脚本（纯 Python/文本处理）可降到 64–128MB，Node/构建类保持 256–512MB。
- 建议在网关层加 `maxConcurrentRuns`（如 4）和排队/拒绝策略；当前原型没有全局并发信号量，调用方需要自己限流。

### 5.2 内存 / CPU 建议

| 项 | 建议 |
|---|---|
| 默认内存 | **256MB**（与 `DEFAULT_LIMITS` 一致）；最小 64MB 适合已验证的小脚本；上限 2048MB 需管理员/产品确认 |
| 默认 CPU | **100%（1 核）**；`CPUQuota` + `RLIMIT_CPU` 双保险；构建/编译类可按需 200–400% |
| 进程数 | `TasksMax=64`（上限 512）；不要用 `RLIMIT_NPROC`（按真实 UID 会波及网关） |
| 并发上限 | 8GB 主机建议 2–4 个默认；>8 个需评估内存和 workspace 磁盘 |
| 超时 | 默认 10s；构建类可到 60–120s；单次 run 的墙钟上限 120s |
| 输出 | 64KB/流默认；前端/agent 只需摘要时降到 4–16KB；超限立即杀进程 |
| 磁盘 | **workspace 仍无总量配额**；一次 zip 解压上限 256MB（`DEFAULT_UPLOAD_LIMITS`），建议加 workspace 周期扫描/总配额、TTL 清理 |
| 上传 | archive 64MB、entries 2000、单条目 64MB、解压后 256MB；这些是“一次上传”的上限，不是 workspace 配额 |

### 5.3 实现/选型建议

- 本地 WSL/裸 Linux 用 **bwrap + systemd-run + prlimit** 最划算：启动 ~8–11 ms 基础成本，完整 `runScript` 约 76–102 ms；Docker 路径约 0.5 s，适合容器化部署/更强隔离，不适合每个 snippet 都冷启动。
- allowlist 模式每次 run 多 ~66 ms（代理 + relay）；如果产品默认让所有脚本都走 allowlist，需要接受这个固定成本，或把代理/relay 做成沙盒级复用（原型是 per-run，便于隔离和清理）。
- 若未来接入 Docker 后端，建议预置本地镜像 + 常驻/复用容器，并单独测容器内存/启动；当前 Docker 只做了启动路径参考（`--network none --memory 64m ...`）。
- 性能阈值测试是宽松的（bwrap/unshare/systemd < 3s、runScript < 5s、并发 < 8s、OOM < 15s、超时 < 4s、输出上限 < 5s），用于防止明显退化，不用于精确基准。

## 6. 交叉验证

`node .lead-chrome-test/v76-sandbox-net-test.mjs` 的打印值（测试脚本每项次数更少、阈值更宽松；与上面的独立采样同量级，属正常波动）：

- 较早一轮：bwrap 9.2 ms、unshare 4.0 ms、systemd 10.2 ms、docker 521.5 ms；Python 91 ms、Node 129.5 ms、Bash 68 ms；plain 90 ms、allowlist 148 ms（+58 ms）；OOM 155 ms（`memory`）、timeout 507 ms、output cap 98 ms；并发墙钟 1,361 ms，两个 scope 的 `memory.peak` 约 71.6 MB，CPU 约 90–92 ms。
- 最后一轮（v76 回归）：bwrap 7.8 ms、unshare 3.5 ms、systemd 10.3 ms、docker 473.5 ms；Python 84 ms、Node 118.5 ms、Bash 51 ms；plain 92 ms、allowlist 155 ms（+63 ms）；OOM 232 ms（`memory`）、timeout 510 ms、output cap 114 ms；并发墙钟 1,394 ms，两个 scope 的 `memory.peak` 约 71.6 MB，CPU 约 96–98 ms。

（独立采样脚本为 5 次中位数、Docker 3 次、OOM/超时/输出各 3 次、并发 2 轮；原始 JSON 未入库，只保留本文件与测试输出。共享 WSL2 主机上 OOM 时间可在约 130–230 ms 波动，Bash 启动可在约 50–70 ms 波动。）

## 7. 限制与未测项

- 没有测：cgroup I/O 限速、workspace 总磁盘配额、长时间（分钟级）持续运行、fork bomb/TasksMax 压力、Docker 容器的并发内存、GPU、Windows 侧/非 WSL 主机、无 systemd 的降级路径性能。
- 测量在共享 WSL2 主机上完成；其他负载会影响结果。
- allowlist 真实出网只测了 `raw.githubusercontent.com`（3/3 200）；其他白名单域名未逐一做真实下载。
- `createScriptSandbox` 元数据创建 0.06 ms 是纯对象/校验成本；真正的“创建”成本是每次 run 的进程启动（见 §2.1），沙盒对象本身不常驻进程。
- 原型没有全局并发限制、没有活跃 run 登记/取消强杀；接线时应补 `activeRuns` 和 `maxConcurrentRuns`，并在 task cancel/TTL sweep 时杀进程组 + `systemctl --user stop`。
