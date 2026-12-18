# dockerdemo 回归测试套件

统一入口：

```bash
node tests/run-all.mjs
```

- 按文件名顺序串行运行 `tests/*.mjs`（排除 `run-all.mjs` 本身与 `report*` / `*.report.mjs`）。
- 每个文件打印独立退出码与耗时，最后输出 PASS/FAIL 汇总，并把结果写入 `tests/test-results.json`。
- 任一文件非 0 退出则整体退出码为 1。
- 单文件也可单独运行，例如 `node tests/v48-knowledge-test.mjs`。
- 可选环境变量：`TEST_TIMEOUT_MS`（单文件超时，默认 300000ms）、`CHROME_PATH`（指定 Chromium 路径）。

所有测试均为**离线自包含**：不依赖运行中的 `:8790` 网关、不访问外网、不调用真实 LLM。
需要时使用临时端口、临时 `MIRROR_DATA_DIR` 与假 DSH 二进制。
`v48-locate-test` / `v50-ref-test` 会启动本机 headless Chromium 访问静态 `data:` 页面（无网络），找不到 Chromium 时该部分自动 SKIP，并打印 `SKIP chrome part`。

## 最新运行结果

`node tests/run-all.mjs`（2026-12-18，Node v24.23.0）：

```
17/17 test files passed, 0 failed, 23027ms total
```

| 测试文件 | 覆盖内容 | 断言 | 结果 |
| --- | --- | --- | --- |
| `v42-mcp-links-test.mjs` | MCP browser server 链接提取脚本有效（无 `__import__`）、`browser_search` 返回真实链接指引、防反复猜测提示 | 4/4 | PASS (exit 0) |
| `v42-rate-backpressure-test.mjs` | 高频输入风暴下不产生 `RATE_LIMITED`、离散输入按序执行、move 洪泛合并且不节流 | 6/6 | PASS (exit 0) |
| `v47-http-regression-test.mjs` | 隔离网关 HTTP/WS 回归：TaskControl pause/resume、Plan 二次 approve 409、approval-scopes、inbox 广播、artifacts、compaction checkpoint | 54/54 | PASS (exit 0) |
| `v47-mcp-regression-test.mjs` | MCP browser SPA 策略说明与 `browser_screenshot` 图片块结构（假网关，无 Chromium） | 39/39 | PASS (exit 0) |
| `v47-store-regression-test.mjs` | Plan/TaskControl/ApprovalScope/Inbox/Artifact/Compaction store 状态机与隔离 | 67/67 | PASS (exit 0) |
| `v48-knowledge-test.mjs` | knowledge store 分词/分块/索引/检索/限额/超额跳过（临时数据目录） | 13/13 | PASS (exit 0) |
| `v48-locate-test.mjs` | 语义/视觉双通道定位：页面定位表达式与动作（headless Chromium，静态 data URL）+ MCP server 假网关 stdio | 80/80 | PASS (exit 0) |
| `v49-budget-test.mjs` | 时间预算提示、软截止、超时回退最后一次文本、任务 failed 状态（隔离网关 + 假 DSH） | 31/31 | PASS (exit 0) |
| `v49-prompt-injection-test.mjs` | `buildPromptPrefix` 命中时注入 `[相关资料]`、未命中不注入（隔离网关 + 假 DSH） | 14/14 | PASS (exit 0) |
| `v50-ref-test.mjs` | 页面 revision + ref + `STALE_REF` 保护 + `browser_find` + 增量 locate | 45/45 | PASS (exit 0) |
| `v51-doctor-test.mjs` | 连接器 doctor 离线检查：带凭据/URL/headers 静态校验、OAuth 完整性、在线探测状态映射、超时/TLS/DNS/拒绝分类、token 脱敏、并发合并与 maxOnline 上限（mock fetch，无外网） | 23/23 | PASS (exit 0) |
| `v51-feedback-test.mjs` | feedback store：up/down 覆盖、校验、列表/统计/租户隔离、500 条上限、preferenceHints 规则聚合与长度约束、原子写入与损坏恢复 | 13/13 | PASS (exit 0) |
| `v51-receipt-test.mjs` | receipt store：增删查、字段截断与畸形丢弃、租户/用户隔离、100 条上限、持久化与损坏恢复、原子写入 | 11/11 | PASS (exit 0) |
| `v53-grader-test.mjs` | grader store 增删查/upsert/租户隔离/200 条上限/持久化与损坏容忍 + run-grader 评分提示词、JSON 解析、失败降级、同步/异步假模型（不调用真实 LLM） | 23/23 | PASS (exit 0) |
| `v53-notes-test.mjs` | site gotchas store：增删查/校验/去重、单 host 20 与单用户 200 上限、租户隔离、搜索与 hintsFor 截断、recordFromTask 记录策略、损坏恢复（临时数据目录） | 21/21 | PASS (exit 0) |
| `v53-usage-test.mjs` | usage store token/cache 计数：日桶与总计累加、字段别名与 total 回退、非法值归零、零增量不写盘、旧 usage.json 无损升级、owner 隔离（临时数据目录） | 29/29 | PASS (exit 0) |
| `v57-failreceipt-test.mjs` | 失败回执：ReceiptStore 诊断推导（timeout / no_sources / tool_errors / stale_ref / blocked / explicit）、旧回执向后兼容、失败回执卡片渲染（部分结果 + hints + 重试文案、HTML 注入防护）与成功卡片不受影响 | 14/14 | PASS (exit 0) |

合计 487 项断言全部 PASS。`v49-prompt-injection-test.mjs` 会在本目录写 `v49-prompt-injection-result.json` 作为证据；`run-all.mjs` 写 `test-results.json`。

## 从 `.lead-chrome-test/` 已合并的测试

`v42-mcp-links-test`、`v42-rate-backpressure-test`、`v48-knowledge-test`、`v48-locate-test`、`v49-budget-test`、`v49-prompt-injection-test`、`v50-ref-test`、`v51-doctor-test`、`v51-feedback-test`、`v51-receipt-test`、`v53-usage-test`、`v53-grader-test`、`v53-notes-test`、`v57-failreceipt-test`。

适配改动仅限：
- 注释中的 Run 路径 `.lead-chrome-test/` → `tests/`；
- `v48-knowledge-test.mjs` 的硬编码 `REPO = '/home/aoi/bishe/dockerdemo'` 改为基于 `import.meta.url` 的 `path.resolve(__dirname, '..')`；
- `v42-mcp-links-test.mjs` 的硬编码 `SERVER` 路径改为基于 `__dirname` 拼 `dsh-standalone/mcp-browser/server.js`；
- `v48-locate-test.mjs` / `v50-ref-test.mjs` 的 Chromium 候选路径保留原有回退（可用 `CHROME_PATH` 覆盖）；
- `v51-*-test.mjs` 仅把注释中的 Run 路径 `.lead-chrome-test/` 改为 `tests/`，其余源码原样保留（均用 `import.meta.url` 解析仓库路径，临时数据写入 `os.tmpdir()`）；
- `v57-failreceipt-test.mjs` 仅把注释中的 Run 路径 `.lead-chrome-test/` 改为 `tests/`，逻辑未改（`import.meta.url` 推 `ROOT = path.resolve(__dirname, '..')`，临时数据写入 `os.tmpdir()`，完全离线）。

## 未合并（跳过）的测试及原因

以下脚本依赖运行中的真实网关 `:8790` 或需要针对该网关的真实浏览器验收，不满足离线条件，因此未放入 `tests/`：

| 原始脚本 | 跳过原因 |
| --- | --- |
| `v47-ui-smoke.mjs` | 需要运行中的 `:8790` 网关 + 真实 Chrome 页面点击验收 |
| `v49-knowledge-http-test.mjs` | 对运行中 `:8790` 的只读 HTTP 验收 |
| `v49-mcp-tools-test.mjs` | MCP server 需连接运行中 `:8790` 的网关 |
| `v49-library-ui-test.mjs` | 需要运行中 `:8790` + headless Chrome 的知识库搜索 UI 验收 |
| `v46-frontend-test.mjs` / `v46-live-api-test.mjs` | 需要运行中网关与真实 LLM/前端环境 |
| `v35-qa-*` 系列、`e2e-*`、`*-test.mjs`（依赖 CDP/实时网关的探索脚本） | 依赖运行中的外部服务/浏览器会话，属于阶段性调查脚本 |

`v47-ui-smoke.mjs` 生成的截图/JSON 证据与 `v47-regression-report.md` 原样保留在 `.lead-chrome-test/`，未复制到仓库 `tests/`。

v54 合并说明：`v53-usage-test.mjs`、`v53-grader-test.mjs`、`v53-notes-test.mjs` 已从 `.lead-chrome-test/` 合并进 `tests/`，仅把注释中的 Run 路径 `.lead-chrome-test/` 改为 `tests/`，逻辑未改；三者均基于 `import.meta.url` 解析仓库路径，临时数据写入 `os.tmpdir()`，完全离线。

`.lead-chrome-test/` 中仍保留但本次未合并的 v53 脚本：
- `v53-trust-test.mjs`：未在本次合并清单内（本任务仅要求合并 usage/grader/notes 三个），待后续任务确认后合并。
- `v53-ui-audit.mjs` 及其截图/JSON/日志证据：依赖运行中的网关与真实浏览器页面审计，不满足离线条件。

v59 合并说明：`v57-failreceipt-test.mjs` 已从 `.lead-chrome-test/` 合并进 `tests/`，仅把注释中的 Run 路径 `.lead-chrome-test/` 改为 `tests/`，源码逐字节一致（用 `import.meta.url` 解析 `ROOT = path.resolve(__dirname, '..')`，临时数据写入 `os.tmpdir()`，完全离线）。`.lead-chrome-test/v58-delivery-test.mjs` 不存在，本次无可合并内容，未跳过任何新增脚本。
