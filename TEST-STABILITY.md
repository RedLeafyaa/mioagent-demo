# TEST-STABILITY — v94 测试稳定性加固

范围：仅 `tests/**`（健壮性修改）与新建 `TEST-STABILITY.md`。未改 `mirror-gateway/**`、`web/**`、`dsh-standalone/**` 等产品代码；未重启 8790。

## 1. 基线连跑（修改前）

`node tests/run-all.mjs` 连跑 3 次，全部 28/28，耗时（日志 `/usr/bin/time elapsed`）：

| 轮次 | 结果 | 耗时 | 日志 |
|---|---|---|---|
| 1 | 28/28，0 failed | 62.88s | `.lead-chrome-test/v94-stability-baseline-1.log` |
| 2 | 28/28，0 failed | 64.50s | `.lead-chrome-test/v94-stability-baseline-2.log` |
| 3 | 28/28，0 failed | 63.09s | `.lead-chrome-test/v94-stability-baseline-3.log` |

本次基线复跑未复现失败，但结合代码路径与历史日志可以定位以下 flaky 源。

## 2. flaky 清单、原因与修法

| # | 测试 | 原因 | 修法 |
|---|---|---|---|
| 1 | `tests/v90-netns-dns-test.mjs` | 最后一条 “real public URL returns” 会调用真实 `node:dns/promises` 解析 `example.com`。WSL DNS 慢/不可用时，`resolveHost()` 超过 `DNS_TIMEOUT_MS`（3s）抛出无 `error.code` 的 `DNS 解析超时`，无法走 EAI 延后分支，于是 `validateNavigationUrl` 抛 `INVALID_URL`，全量运行偶发失败（单跑通常成功）。 | 删除真实 DNS 调用，改为 mock 解析器同时覆盖：公网 IP 返回 URL、`EAI_AGAIN` 延后返回规范化 URL；并断言 4 次校验全部走 mock。原有 9 种 DNS 错误码延后返回 URL、3s 超时、私网/混合地址、非 DNS 错误等断言全部保留，未削弱。 |
| 2 | `tests/v49-budget-test.mjs` | 网关固定监听 `8796`，残留隔离网关或其他并行测试占用端口时启动失败（历史 8796 被占）。 | 默认 `listen(0)` 取 OS 分配空闲端口（仍支持 `V49_TEST_PORT` 显式覆盖），并拒绝 8790；清理改为 `maxRetries` 容错；文件末尾显式 `process.exit()`，避免残留句柄把测试挂到 runner 超时。 |
| 3 | `tests/v58-delivery-test.mjs` | 固定端口 `8797` 同上；历史 `/tmp/v81-runall3.log` 显示任务已 terminal 但 `budgetHit/partial/deliveryOnly`、receipt 尚未可见的竞态；历史 ENOENT 与读取 fake DSH 环境快照（`runner-env-*.json`）过早/child 尚未落盘相关；历史 `/tmp/v83-run-all.log` 有 300s SIGTERM（测试无显式成功退出路径）。 | 动态端口（支持 `V58_TEST_PORT`，拒绝 8790）；receipt 用 `waitFor` 轮询至落库（最多 5s）；终态任务元数据短暂轮询至完整（最多 4s，断言字段不变）；`readJsonFile` 等待快照最多 2s 并给出明确错误；直连 runner 超时 1200→2400ms、no-text 900→1500ms、gateway 1800→2600ms 及其派生断言阈值按比例同步（仅增大余量，未降低断言）；MCP RPC 8→12s、gateway 任务收敛 12→20s；末尾显式 `process.exit()`，临时目录 `maxRetries` 清理。 |
| 4 | `tests/v47-http-regression-test.mjs` | 已使用动态端口与独立临时目录/工作区 user；并行高负载下 3s/8s/10s 的 `waitFor` 与无超时的 WS 建连等待偏紧。 | 仅放宽等待：默认 8→12s，SIGSTOP 8→15s，SIGCONT 3→8s，任务/计划收敛 10→15s，WS hello 3→8s，broadcast 3→8s，网关 boot 20s 不变；WS open 增加 10s 超时。所有断言与检查项不变。 |
| 5 | `tests/run-all.mjs` | 所有测试共享进程级 `TMPDIR`；测试虽用 `mkdtemp`，但临时目录/异常退出产物可能跨测试或跨轮次残留。 | 顺序执行不变；为每个测试创建并注入独立 `TMPDIR`/`TMP`/`TEMP`，测试结束后（成功或失败）立即递归删除，整套结束删除根临时目录，并注册 exit 清理兜底。**未加自动 retry**，避免掩盖真实失败；根因已在上列测试中修复。 |

端口盘点：不再有任何测试监听固定非 8790 端口（`v49`/`v58` 已动态化；`v47-http`、`v48/v50`、`v72`、`v85/v87/v92/v93` 等原本即 `listen(0)` 或动态 `freePort`）。`tests/v85-security-regression-test.mjs` 中的 `MIRROR_PORT='8799'` 仅为模块配置快照环境变量，不实际监听。

## 3. 并行压力验证

2 轮、每轮同时启动 8 个进程（`v49-budget`、`v58-delivery`、`v47-http`、`v90-netns-dns` 各 2 份并发），共 16/16 通过，日志 `.lead-chrome-test/v94-stability-stress-r{1,2}-*.log`。

## 4. 修改后连跑 3 次

期间其他代理新增了 `tests/v94-knowledge-injection-test.mjs`，`run-all` 自动纳入，因此为 29 个文件：

| 轮次 | 结果 | 耗时 | 日志 |
|---|---|---|---|
| 1 | 29/29，0 failed | 68.75s | `.lead-chrome-test/v94-stability-final-1.log` |
| 2 | 29/29，0 failed | 68.73s | `.lead-chrome-test/v94-stability-final-2.log` |
| 3 | 29/29，0 failed | 70.96s | `.lead-chrome-test/v94-stability-final-3.log` |

最终 29/29 含原有 28 个测试 + 其他代理新增的 v94 knowledge injection 测试；原 28 个测试全部通过。

## 5. 检查与残留

- `node --check`：`tests/*.mjs`（含 `run-all.mjs`）全部语法通过。
- 运行后检查：`/tmp/v47-http-*`、`/tmp/v49-budget-*`、`/tmp/v58-delivery-*`、`/tmp/dsh-run-all-*` 残留 0；`fake-dsh` 与 `mirror-gateway/server.js` 残留进程 0。
- 原有测试中的断言均保留（包括 `v90` 的 EAI 延后返回 URL、DNS 超时、非 DNS 错误抛出；`v58` 的 budget/partial/收据/无文本超时等），仅增加等待、独立端口/临时目录与清理。
