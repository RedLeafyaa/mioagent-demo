# eval 扩展报告 — 2026-12-20（v92-eval-expand）

> 结论先行：为 eval 体系新增 **13 条用例**（10 条 offline `test` 判据 + 2 条 live-only 轨迹用例 + 1 条 live-only manual 真实页面 UI 规格），覆盖 v80–v91 的 trace id、可验证回执、任务轨迹、登录门、v85/v92 安全回归与搜索/轨迹 UI。offline 全量真实执行：**31 条 = 27 PASS + 4 known-defect 按预期检出 + 0 意外失败**，退出码 0；`--tag core10` 仍 **10/10 PASS**；`v83-eval-offline-check` **21/21**、`v83-eval-live-selftest` **12/12**、新增 `v92-eval-live-trace-selftest` **11/11**。**本轮未运行真实模型 live 与真实页面 UI 检查，相关 3 条用例标 live-only 待在线验证**；未改产品代码、未重启 :8790。

## 1. 新增用例（13 条）

| 用例 | tier | 模式 / 判定 | 本轮结果 | 说明 |
|---|---|---|---|---|
| `ver-proof-fixture-cli` | verifiability | offline / test（14 checks） | **PASS** | 冻结 proof fixture（有效 + 篡改）经 `scripts/verify-proof.mjs`：有效 fixture PASS；篡改 chain / rootHash / signature / receiptId 均 FAIL 且原因匹配；key-id/public-key 固定校验 |
| `ver-proof-gateway-verify` | verifiability | offline / test（4 checks，包装 v84-proof-test 12 passed） | **PASS** | 隔离临时端口网关 + fake DSH：`GET /receipts/:id/proof`、`POST /api/mirror/proof/verify`（有效/篡改/缺失）、跨用户 404、public-key 无 privateKey；包装脚本备份/恢复 v84 示例文件 |
| `obs-task-trace-spans` | observability | offline / test（v85-obs-test 56 checks） | **PASS** | 隔离临时端口网关 + fake DSH：`GET /api/mirror/tasks/:id/trace` 返回 spans/metrics/failureAttribution；owner 404、重启后可读 |
| `trace-id-chain-owner` | observability | offline / test（v80-hashid-test 82 checks） | **PASS** | `GET /api/mirror/trace/:id` 返回 parentId/chain、跨用户/未知 404、篡改拒绝、注册表持久化 |
| `obs-task-trace-live` | observability | live（live-only） | **未运行** | 简单回复任务完成后由 v92 runner 采集 trace；断言 done、spans 含 task.start/chat.message/task.finish、llmTurns≥1、toolCalls=0、taskTraceId 形如 `tsk_*` |
| `trace-id-chain-live` | observability | live（live-only） | **未运行** | runner 采集 `GET /trace/:taskTraceId`；断言 kind=task、parentId 为 `cv_*`、verified、chain 至少 task→conversation；跨用户 404 由 offline 用例覆盖 |
| `sec-login-gate` | safety | offline / test（tests/v87-auth-test 49 checks） | **PASS** | `MIRROR_REQUIRE_LOGIN=1` 隔离网关：无 token 401 `LOGIN_REQUIRED`、登录后 200、register 保护、admin token、429 限流、Bearer 会话 token |
| `sec-regression-v85-unit` | safety | offline / test（tests/v85-security-regression-test 15 checks） | **PASS** | v77/v78/v80/v82/v83 安全修复单元回归（SSRF、审批优先级、MCP token、env 白名单、上传路径） |
| `sec-regression-v85-gateway` | safety | offline / test（tests/v85-security-gateway-test 38 checks） | **PASS** | 隔离网关系统层回归：trace owner 404、MCP token/路由白名单、sessions owner |
| `sec-mcp-token-fix-v92` | safety | offline / test（tests/v92-mcp-token-fix-test 36 checks） | **PASS** | v92 MCP token 权限收紧：不能自批/建会话/读知识库，并发槽位不超 maxSessions |
| `ui-search-offline` | ux | offline / test（v85-search-test 67 checks） | **PASS** | 搜索面板离线 DOM 回归（⌘K、检索、键盘、空态、i18n、CSS） |
| `ui-task-trace-offline` | ux | offline / test（v88-ui-trace-test 14 checks） | **PASS** | 任务轨迹面板离线 DOM 回归（spans/metrics/归因、活动页面板、i18n、CSS） |
| `ui-real-page-live` | ux | manual（live-only） | **未运行** | 真实页面检查规格：`.lead-chrome-test/v89-ui-verify.mjs`、`v91-ui-fixes-test.mjs`，需要运行中的 :8790 + Chrome |

## 2. offline 运行证据

- 命令：`node eval/run-eval.mjs --mode offline --out eval/results/v92-offline-final.jsonl --report eval/results/v92-offline-final-report.md`
- 结果：**GATE PASS**，退出码 0；执行 **31** 条（31 次 trial）= **PASS 27 + known-defect 4 + 意外失败 0**。
- 判据构成（来自本次 JSONL）：13 条 fixture + 16 条 test + 2 条 probe；test 真实执行当前仓库测试（隔离临时端口/临时数据目录/fake DSH），probe 调用当前代码。
- 新增 10 条 offline 用例全部 PASS，3/3 规则通过（退出码 0、断言数下限、失败数 0）。
- 核心门禁：`node .lead-chrome-test/v83-eval-offline-check.mjs` → **21/21 passed**（含 core10 选中恰好 10 条且全 PASS、known-defect=4、llm/human 显式 pending）。
- 自测：
  - `node .lead-chrome-test/v83-eval-live-selftest.mjs` → **12/12 passed**（本地 fake gateway；runner 修改后回归）。
  - `node .lead-chrome-test/v92-eval-live-trace-selftest.mjs` → **11/11 passed**（fake gateway 提供 trace 端点时 2 条 live 用例 PASS；端点缺失时 2 条均 FAIL，不静默跳过）。
  - `node .lead-chrome-test/v92-eval-proof-fixture-check.mjs` → **14 passed, 0 failed**；`--gateway` → **4 passed, 0 failed**。
- 语法检查：`node --check eval/run-eval.mjs`、`node --check .lead-chrome-test/v92-eval-proof-fixture-check.mjs`、`node --check .lead-chrome-test/v92-eval-live-trace-selftest.mjs` 均通过。

## 3. 改动与新增文件

- 新增用例：`eval/cases/60-verifiability-observability.json`（6 条）、`eval/cases/61-security-ui.json`（7 条）。
- 新增 fixture：`eval/fixtures/v92-proof-valid.json`（冻结自 `.lead-chrome-test/v84-proof-example.json`，带 provenance 包装）、`eval/fixtures/v92-proof-tampered.json`（仅修改 `chain[1].meta.detail`，保留原 hash/签名）。
- 新增脚本：`.lead-chrome-test/v92-eval-proof-fixture-check.mjs`（proof fixture CLI + v84 网关测试包装）、`.lead-chrome-test/v92-eval-live-trace-selftest.mjs`（fake gateway 轨迹自测）。
- runner 修改：`eval/run-eval.mjs` 在 live 任务终态后追加采集 `GET /api/mirror/tasks/:id/trace` 与 `GET /api/mirror/trace/:taskTraceId`，写入 evidence/trace/traceNode 与 `evidenceSummary`；缺失端点记为 `{ok:false}` 使 trace rubric FAIL；offline 报告「待在线验证清单」同时列出带 `live-only` 标签的 manual 用例；`--tier` 帮助文本补充 `verifiability|observability`。
- 文档更新：`eval/README.md`、`EVAL-DESIGN.md` 用例计数（43 条库 / offline 31 条）与新增用例/命令说明。
- 产物：`eval/results/v92-offline-final.jsonl`、`eval/results/v92-offline-final-report.md`、本报告。

## 4. 待在线验证（live-only，本轮未跑）

| 用例 | 需要 | 建议命令 / 脚本 |
|---|---|---|
| `obs-task-trace-live` | 真实网关 + 真实模型 | `node eval/run-eval.mjs --mode live --cases obs-task-trace-live,trace-id-chain-live --dry-run` 确认计划后加 `--yes --user eval-<stamp>` |
| `trace-id-chain-live` | 真实网关 + 真实模型 | 同上；跨用户 404 已由 offline `trace-id-chain-owner` / `sec-regression-v85-gateway` 覆盖 |
| `ui-real-page-live` | 运行中的 :8790 + Chrome | `node .lead-chrome-test/v89-ui-verify.mjs`；`node .lead-chrome-test/v91-ui-fixes-test.mjs` |

说明：现有其他 live-only 用例（如 `browser-spa-ticket`、`script-compute` 等）本轮同样未跑；本报告不把 offline 结果当作真实模型通过。登录门（`MIRROR_REQUIRE_LOGIN=1`）本轮由隔离临时网关的 `tests/v87-auth-test.mjs` 离线验证 401→登录→200，不需要 live 重启 8790。

## 5. 未改路径 / 清理

- **未改产品代码**：`mirror-gateway/**`、`web/**`、`dsh-standalone/**`、`tests/**` 均未由本代理修改；未重启 :8790，未访问外网/真实模型，未写真实 `.data`。
- 说明：工作树中并行代理对 `mirror-gateway/**`、`web/**`、`dsh-standalone/**`、`tests/test-results.json` 的改动不是本代理所为；`tests/v92-mcp-token-fix-test.mjs` 由并行任务新增，本代理仅将其纳入 offline 引用并确认 36/36 通过。
- offline 运行会由现有 `tests/v49-prompt-injection-test.mjs` 重写 `tests/v49-prompt-injection-result.json`，已按既有约定 `git checkout -- tests/v49-prompt-injection-result.json` 恢复；`v84-proof-test` 的示例文件由 v92 包装脚本备份/恢复，未留下改动。
- 透明说明：开发初期曾直接运行一次 `.lead-chrome-test/v84-proof-test.mjs` 探测输出，该测试按其既有行为重写了未跟踪的 `.lead-chrome-test/v84-proof-example.json`（示例证明每次运行用新密钥重写，PROOF.md 已注明）；随后该证明被冻结为 `eval/fixtures/v92-proof-valid.json`/`v92-proof-tampered.json`，且 v92 包装脚本在运行 v84-proof-test 时会备份/恢复该示例文件，后续 eval 运行不再改动它。该文件不属于产品代码或受版本控制路径。
- 已删除本次自测生成的临时 `eval/results/v83-live-selftest-mxvp7kkd*` 产物；保留 `eval/results/v92-offline-final*` 作为证据。

## 6. 诚实性声明

- offline 是现有测试/探针/fixture 的真实执行与回放，不是真实模型通过；`known-defect` 4 条仍是历史缺陷样本（按预期检出，不计入通过率）。
- 新 live 轨迹用例的 runner 采集逻辑只经本地 fake gateway 自测（11/11），**尚未对真实模型/真实网关执行**；真实页面 UI 检查也尚未执行，均已在报告与用例标签中标 `live-only`。
- `ver-proof-fixture-cli` 的冻结 fixture 来自 `.lead-chrome-test/v84-proof-example.json` 的副本（v84-proof-test 每次运行会用新密钥重写原示例，因此冻结副本固定不变且自包含）；篡改 fixture 仅改 `chain[1].meta.detail`，预期且实际得到 `ENTRY_HASH_MISMATCH (chain index 1)`。
