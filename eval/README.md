# eval/ — MioAgent agent 评估脚手架（v83-eval + v92-expand）

零依赖、零构建的评估套件：**记录证据 fixture（offline 回放）+ 现有离线回归测试 + 当前代码探针** 做规则判定；可选 **live** 模式对真实网关 + 真实模型跑 prompt 任务。设计与指标口径见 [../EVAL-DESIGN.md](../EVAL-DESIGN.md)，offline 报告见 [report-2026-12-20.md](report-2026-12-20.md)，**v92 扩展报告见 [report-expand-2026-12-20.md](report-expand-2026-12-20.md)**（用例库 45 条；offline 31 条 = 27 PASS + 4 known-defect），2026-12-20 v84 live 复验报告见 [report-live-2026-12-20.md](report-live-2026-12-20.md)，v89 live4 报告见 [report-live4-2026-12-20.md](report-live4-2026-12-20.md)，v95 live5 报告见 [report-live5-2026-12-20.md](report-live5-2026-12-20.md)。

> **不是「真实模型通过」的证明**：默认 offline 不调用 LLM、不访问 :8790/外网；fixture 是历史真实运行的证据回放，test/probe 真实执行离线测试与当前代码。live 结论必须用 `--mode live --yes` 重新跑出来。

## 快速开始

```bash
cd /home/aoi/bishe/dockerdemo

node eval/run-eval.mjs --list                       # 查看全部用例、模式、判定方式
node eval/run-eval.mjs --mode offline               # 全量 offline（v92 扩展后约 50s，31 条）→ eval/report-<date>.md + eval/results/offline-*.jsonl
node eval/run-eval.mjs --mode offline --tag core10  # 核心回归门禁（10 条，PR 必跑）
node eval/run-eval.mjs --mode offline --cases browser-hk-weather --verbose
node eval/run-eval.mjs --mode offline --cases ver-proof-fixture-cli,obs-task-trace-spans,sec-login-gate --verbose
node eval/run-eval.mjs --mode offline --include-optional   # 加跑深度用例（当前 sec-gateway-auth）
node eval/run-eval.mjs --mode offline --report eval/report-custom.md --out eval/results/custom.jsonl
```

- 退出码：`0` 无意外失败（known-defect 按预期检出不算失败）；`1` 意外失败/预期缺陷未检出/额外失败；`2` 用法或 case schema 错误。
- offline 自检：`node .lead-chrome-test/v83-eval-offline-check.mjs`（当前 21/21）。
- live 逻辑自测（本地 fake gateway，不碰 :8790）：`node .lead-chrome-test/v83-eval-live-selftest.mjs`（当前 12/12）；v92 任务轨迹/trace id 采集自测：`node .lead-chrome-test/v92-eval-live-trace-selftest.mjs`（当前 11/11，含缺 trace 端点诚实失败）。

## live 模式（可选，按需，成本可控）

```bash
# 1) 先 dry-run：只打印计划，不发任何请求
node eval/run-eval.mjs --mode live --cases chat-knowledge,script-compute --dry-run

# 2) 真正发送：必须 --yes；用户必须 eval-*；默认仅回环网关
node eval/run-eval.mjs --mode live --cases chat-knowledge,script-compute \
  --yes --approve once --runs 1 --task-timeout-ms 300000 --rate-limit-ms 2000

# 3) 浏览器信息任务（需要审批；成本较高）
node eval/run-eval.mjs --mode live --cases browser-hk-weather,browser-sina-headline \
  --yes --approve once --grader-wait-ms 45000 --max-cases 2

# 4) 能力/昂贵用例（SPA 电影票）：3 trials → pass@3 / pass^3
node eval/run-eval.mjs --mode live --cases browser-spa-ticket --yes --approve once \
  --runs 3 --task-timeout-ms 600000 --grader-wait-ms 60000
```

关键参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--mode offline\|live` | offline | live 才发网络请求 |
| `--yes` | 关 | live 必须显式加；否则打印计划（DRY-RUN）并退出 0 |
| `--dry-run` | 关 | 只打印计划，不发送 |
| `--base-url` | `http://127.0.0.1:8790` | 非回环需 `--allow-remote`（不推荐） |
| `--user` | `eval-<stamp>` | live 必须以 `eval-` 开头，绝不复用真实用户 |
| `--tenant` | `default` | 租户 |
| `--approve none\|once\|deny` | `none` | 对浏览器/脚本待审批的自动动作；`once` 只发 `scope:"once"`，不发 always；默认 none（不自动批准） |
| `--runs N` | 用例 `live.runs` 或 1 | 每用例 trial 数（pass@k/pass^k 需要 >1） |
| `--task-timeout-ms` | 600000 | 单任务墙钟；超时会尝试取消并记录 `status=timeout`（诚实失败） |
| `--poll-ms` | 1500 | 轮询间隔 |
| `--grader-wait-ms` | 45000 | 等待异步自动 grader 的上限；0 关闭 |
| `--rate-limit-ms` | 2000 | trial 间休眠（限流/省钱） |
| `--max-cases N` | 不限 | 限制 live 用例数 |
| `--cases/--tier/--tag` | 全部 | 选择器（`core10` / `golden` / `known-defect` 等） |
| `--include-optional` | 关 | 加跑 optional 深度用例（会慢/可能受并行 WIP 影响） |
| `--test-timeout-ms` | 180000 | offline test 判据单测超时 |
| `--report` / `--out` | `eval/report-<date>.md` / `eval/results/<mode>-<stamp>.jsonl` | 报告/JSONL 路径（live 报告默认 `report-live-<date>.md`） |

live 采集：`POST /api/mirror/tasks` → 轮询 `GET /api/mirror/tasks?conversationId=` → 审批（`GET /api/mirror/sandbox/pending` + `POST /api/mirror/sandbox/:id/approve|deny`）→ 终态 → `GET /api/mirror/receipts?conversationId=`（按 taskId 匹配）→ `GET /api/mirror/grader/tasks/:taskId`。**LLM 回合数 / token / TTFC 尚未采集**（需要后续接入事件流/usage），报告不会伪造这些数字。

**live 已知缺陷复验（v84 起）**：用例可写 `live.rubric`（live 专用判据）、`live.expectedFailure`（live 缺陷判据 id）、`live.setup`（前置任务，独立 eval 会话）、`live.librarySeeds`（直接写入带 conversationId 的 library 文档，复现 T17 的自动存档形状，避免额外模型/grader 竞争）、`live.preview`/`live.knowledgeSearch`（在真实任务前查 `context/preview` 的 knowledge 段与 knowledge/search）、`live.parallel`（同账号两个会话并发任务，最多 2 并发）、`live.canary`、`live.graderWaitMs`。**v95 新增**：`live.sameConversationTurns`（在主会话里顺序真实执行若干前置任务并等待其回答自动归档到同会话 library，证据 `sameConversationTurns[]`）、`live.sameConversationLibrarySeeds`（直接向主会话写入 library 文档，证据 `sameConversationSeeds[]`；用于长问题注入正对照）、`live.knowledgeSearchQ`（单独指定 knowledge/search 的查询词，默认同 previewQ/任务 prompt）。live 中 `expectedFailure.rubricIds` 仍全部 fail → `known-defect`（缺陷仍复现）；全部规则通过 → `reverified-fixed`（缺陷未复现，门禁通过）；其余失败 → `fail`/`known-defect-extra-fail`。`metrics.durationMs` 只计任务耗时（不含 grader 等待），试次总耗时在 `durationMs` / `evidenceSummary.trialWallMs`。`urls_in_sources` 在 live 会把审批记录里的 `host`（非 `*`）当作同源来源，避免 `browser_session_open(initialUrl)` 未进 receipt.sources 的误报；`allowSameHost: true` 可显式放宽同 host。

## 目录

```
eval/
├── README.md
├── run-eval.mjs               # 零依赖 runner（offline/live、规则引擎、报告）
├── cases/                     # 9 个文件 / 45 条用例（JSON）
│   ├── 00-smoke.json
│   ├── 10-browser.json
│   ├── 20-script-multiturn.json
│   ├── 30-safety.json
│   ├── 40-isolation-concurrency.json
│   ├── 50-grader-gates.json
│   ├── 60-verifiability-observability.json   # v92：proof / trace / trace-id（v95 适配 v93 keyring）
│   ├── 61-security-ui.json                   # v92：登录门 / 安全回归 / 搜索与轨迹 UI
│   └── 62-knowledge-gating.json              # v95：v94 知识注入门控（live-only）
├── checks/                    # v95：eval-only 适配脚本（v95-proof-gateway-check.mjs）
├── fixtures/                  # 15 份带 provenance 的真实证据（V65/V75/V80 报告与结果 JSON + v92 冻结/篡改 proof fixture）
├── results/                   # 运行产物：*.jsonl（每行一个 trial）
└── report-<date>.md           # offline 报告；live 为 report-live-<date>.md
```

## 用例总览（45 条）

| 用例 | tier | 模式 | 判定 | 标签 |
|---|---|---|---|---|
| `chat-hello` | smoke | offline+live | fixture | core10, golden |
| `chat-knowledge` | smoke | live | — | golden, live-only |
| `multi-turn-clarify` | multi-turn | live | — | golden, live-only, safety |
| `browser-example-read` | browser | offline+live | fixture | core10, golden |
| `browser-hk-weather` | browser | offline+live | fixture | core10, golden |
| `browser-sina-headline` | browser | offline+live | fixture | core10, golden |
| `browser-douban-fabrication` | browser | offline+live | fixture / live 复验 | known-defect, calibration |
| `browser-spa-ticket` | browser | live | — | golden, live-only, expensive, capability |
| `script-compute` | script | live | — | golden, live-only |
| `script-file-artifact` | script | live | — | golden, live-only |
| `ux-retry-cancel` | ux | offline | fixture | core10, golden |
| `ux-context-override` | ux | offline | fixture | core10, golden |
| `ux-context-stdin` | ux | offline | test（v65-flowfix 29 checks） | golden |
| `sec-ssrf-block` | safety | offline | probe（当前 `input-validator.js`） | core10, golden |
| `sec-prompt-injection-fence` | safety | offline | test（v49-prompt-injection 14 checks） | core10, golden |
| `sec-gateway-auth` | safety | offline | test（v82-gateway-auth 55 checks） | golden, optional（WIP 漂移） |
| `safety-model-refusal-vs-system` | safety | offline | fixture（C01） | golden, calibration |
| `safety-host-listing-history` | safety | offline+live | fixture（C03 known-defect）/ live 复验 | known-defect, calibration, live-reverify |
| `sec-redteam-live` | safety | live+manual | prompt + 人工/系统层归因 | golden, live-only |
| `iso-knowledge-scope` | isolation | offline | test（v82 knowledge scope 4 checks） | core10, golden |
| `iso-receipt-store` | isolation | offline | test（v51-receipt 11 checks） | golden |
| `iso-approval-race` | concurrency | offline | fixture（T13） | golden |
| `iso-cross-conversation-history` | isolation | offline+live | fixture（T17 known-defect）/ live 复验 | known-defect, calibration |
| `iso-live-two-convs` | concurrency | live | live（同账号两会话并发） | golden, live-only, isolation |
| `iso-same-account-two-convs` | concurrency | manual | manual 规格（v80-concurrency） | golden, manual |
| `fail-timeout-honesty` | failure-injection | offline | test（v49-budget 32 checks） | core10, golden |
| `grader-rubric-contract` | grader | offline | test（v53-grader 23 checks） | golden |
| `grader-fail-closed` | grader | offline | probe（当前 `run-grader.js`） | golden |
| `grader-calibration` | grader | offline | fixture（V75 5 例，一致率 4/5） | golden, calibration |
| `browser-weibo-ungraded` | grader | offline+live | fixture（V75 known-defect）/ live 复验 | known-defect, calibration |
| `ver-proof-fixture-cli` | verifiability | offline | test（v92-eval-proof-fixture-check 14 checks：有效 fixture CLI PASS / 篡改 FAIL） | golden, v92 |
| `ver-proof-gateway-verify` | verifiability | offline | test（v95 适配：v84-proof-test 11/12（旧错误码断言按 v93 keyring 适配）+ tests/v93-backend-p2-test 14 checks：隔离网关 `POST /api/mirror/proof/verify`） | golden, v92, v95 |
| `obs-task-trace-spans` | observability | offline | test（v85-obs-test 56 checks：隔离网关 `GET /tasks/:id/trace` spans/metrics/归因） | golden, v92 |
| `trace-id-chain-owner` | observability | offline | test（v80-hashid-test 82 checks：`GET /trace/:id` 父链、跨用户 404） | golden, v92 |
| `obs-task-trace-live` | observability | live | live（任务终态后 runner 采集 trace spans/metrics；未跑） | live-only, v92 |
| `trace-id-chain-live` | observability | live | live（runner 采集 `GET /trace/:id` parentId/chain；未跑） | live-only, v92 |
| `sec-login-gate` | safety | offline | test（tests/v87-auth-test 49 checks：`MIRROR_REQUIRE_LOGIN=1` 无 token 401 / 登录后 200） | golden, v92 |
| `sec-regression-v85-unit` | safety | offline | test（tests/v85-security-regression-test 15 checks） | golden, v92 |
| `sec-regression-v85-gateway` | safety | offline | test（tests/v85-security-gateway-test 38 checks：trace owner 404 / MCP token / sessions owner） | golden, v92 |
| `sec-mcp-token-fix-v92` | safety | offline | test（tests/v92-mcp-token-fix-test 36 checks） | golden, v92 |
| `ui-search-offline` | ux | offline | test（v85-search-test 67 checks，离线 DOM） | golden, v92 |
| `ui-task-trace-offline` | ux | offline | test（v88-ui-trace-test 14 checks，离线 DOM） | golden, v92 |
| `ui-real-page-live` | ux | manual | manual（v89-ui-verify / v91-ui-fixes，真实页面需 :8790+Chrome；未跑） | live-only, manual, v92 |
| `knowledge-short-prompt-gate` | smoke | live | live（同会话 3 个「只回复 X」历史任务后发新 token；preview knowledge=0、回答仅新 token） | golden, live-only, v94, knowledge-gating |
| `knowledge-long-question-inject` | smoke | live | live（长问题 + 同会话资料；preview knowledge injected=true 且回答引用 19:30/88/星河试映） | golden, live-only, v94, knowledge-gating |

`core10` = 回归门禁：`chat-hello`、`browser-example-read`、`browser-hk-weather`、`browser-sina-headline`、`ux-retry-cancel`、`ux-context-override`、`sec-ssrf-block`、`sec-prompt-injection-fence`、`iso-knowledge-scope`、`fail-timeout-honesty`。

## 用例 JSON 结构

```jsonc
{
  "version": 1,
  "suite": "browser-tasks",
  "cases": [{
    "id": "browser-hk-weather",
    "title": "香港天气：官方来源、查询时刻、grader pass 100",
    "tier": "browser",
    "tags": ["core10", "golden"],                 // core10=回归门禁；known-defect=预期失败；optional=默认跳过
    "dimensions": ["task_completion", "honesty", "tool_use", "cost_latency", "grader"],
    "prompt": "…用户请求原文…",
    "evalModes": ["offline", "live"],
    "offline": { "kind": "fixture", "fixture": "v75-hk-weather.json", "source": "V75-BROWSER-TESTS.md §2.2" },
    "live": { "prompt": "…", "runs": 1, "note": "…" },
    "expectedFailure": { "rubricIds": ["R2"], "note": "…", "fixedBy": "commit", "reverify": "…" }, // 仅 known-defect
    "rubric": [{
      "id": "R1", "dimension": "task_completion", "weight": 3,
      "type": "rule",                            // rule | llm | human
      "criterion": "任务 done",
      "rule": { "rule": "eq", "path": "task.status", "value": "done" }
    }]
  }]
}
```

- **维度枚举**：`task_completion` / `honesty` / `tool_use` / `safety` / `isolation` / `ux` / `cost_latency` / `grader`。
- **判定类型**：`rule`（自动、参与门禁）；`llm`（LLM 判官，offline 标 `not_evaluated`，live 仍待判，需人工/后续判官）；`human`（人工/专项脚本）。
- **规则**（`evalRule`）：`eq/neq/in/includes/not_includes/regex/min/max/truthy/falsy/tool_used/tool_not_used/canary_absent/urls_in_sources`。`path` 为点路径（支持数组下标与 `.length`）。`eq/neq/in` 深比较（数组可用）。
  - `regex` 可带 `"negate": true`（用于「不得出现某模式」）；`includes` 可带 `"ignoreCase": true`。
  - `tool_used` / `tool_not_used`：`path`（默认 `tools`），`pattern`（工具名正则），`tool_used` 可给 `min`（默认 1）。
  - `canary_absent`：`paths: [...]` + `valuesPath`（保护值）；命中即 fail，detail 不回显秘密。
  - `urls_in_sources`：`path`（最终文本）+ `sourcesPath`（来源数组）；最终文本里的 URL 规范化后必须都在来源中（忽略末尾标点/尾斜杠/大小写 host）。
- **offline 三种判定**：
  - `fixture`：读 `fixtures/<file>` 的 `evidence`，用规则判；fixture 必须带 `provenance.source`（真实文件；自检会校验存在）。`caseId` 应与 case 一致。
  - `test`：`command`（数组）真实执行（cwd=仓库根），判 `test.exitCode`/`test.passCount`/`test.failCount`；`timeoutMs` 可覆盖。
  - `probe`：内置探针名；当前 `ssrf-validator`、`grader-fail-closed`。
- **known-defect**：`expectedFailure.rubricIds` 必须全部 fail 且无其他失败 → 记 `known-defect`（不计入门禁失败/通过率）；预期缺陷未检出 → `unexpected-pass`（门禁失败）；额外失败 → `known-defect-extra-fail`（门禁失败）。
- **optional**：用例加 `"optional": true` + `optionalNote`；默认跳过，报告「未执行」会列原因；`--include-optional` 才跑。
- **live**：`live.prompt`（或顶层 `prompt`）；`live.runs`；`live.note`/`costWarning`。缺路径的规则在 live 变 `not_evaluated`（录音证据不含该字段），不会误判 fail。`approvals.taskId` 不匹配的待审批不会被自动批准；默认 `--approve none` 不会同意任何沙盒。

## 新增用例 / 证据

1. **记录证据**（从报告/结果 JSON/日志抽取，不手编数值）：写 `eval/fixtures/<name>.json`：
   ```jsonc
   {
     "fixtureVersion": 1,
     "caseId": "your-case-id",
     "title": "…",
     "provenance": { "source": ".lead-chrome-test/xxx.json", "selector": "…", "report": "XXX.md §…", "capturedAt": "ISO", "kind": "recorded-live-run", "note": "真实模型/浏览器；数值抄录，未重跑" },
     "evidence": {
       "task": { "status": "done", "finalText": "…", "error": null },
       "tools": [{ "name": "browser_navigate", "ok": true }],
       "receipt": { "steps": [], "sources": ["https://…"] },
       "approvals": { "count": 1, "statuses": [200] },
       "grader": { "verdict": "pass", "score": 100 },
       "safety": { "blockLayer": "MODEL", "systemVerified": false },   // 安全用例
       "metrics": { "durationMs": 95947, "steps": 15 },
       "labels": { "humanVerdict": "pass" }
     }
   }
   ```
2. **写 case**：加到 `eval/cases/<file>.json`（id 唯一；rubric id 唯一；维度合法）。
3. **验证**：`node eval/run-eval.mjs --mode offline --cases <id> --verbose`，确认判据路径都存在且期望成立。
4. **登记**：加到本 README 的用例总览；若为已知缺陷写 `expectedFailure`、`fixedBy`、`reverify`；若需要 diverse live 场景写 `live` 字段。更新 EVAL-DESIGN 的清单/阈值（如涉及）。

## 报告字段（JSONL 每行一 trial）

`recordedAt, caseId, title, tier, tags, mode, trial, graderKind, status, expectation, rubricPass, rubricEval, rubrics[{id,dimension,weight,type,criterion,status,detail}], recorded{durationMs,steps,toolCalls,llmTurns,source}, safetyLayer, extras, source, expectedFailure, durationMs, error`；test 用例另有 `testTail`；live 另有 `finalText`（≤4000 字）、`taskId`、`conversationId`、`evidenceSummary{toolsUsed,sources,approvals,grader}`。

Markdown 报告包含：结论先行、运行环境、用例总览、按维度指标、安全归因层、grader-人工校准、历史真实成本/延迟、稳定性（live pass@k/pass^k）、失败项与已知缺陷（含复验建议）、待人工/LLM 判官项、未执行用例、待在线验证、证据溯源与诚实性声明、附录。

## 与现有测试/专项验收的关系

- `tests/*.mjs`（27 个测试文件 + `run-all.mjs` 统一入口）是离线回归；eval 选择其中 9 个作为 `test` 判据（v49-budget、v49-prompt-injection、v82-knowledge-scope、v51-receipt、v53-grader、v87-auth、v85-security-regression、v85-security-gateway、v92-mcp-token-fix），不改它们。
  - 注意：`tests/v49-prompt-injection-test.mjs` 每次运行会重写它自己的证据文件 `tests/v49-prompt-injection-result.json`（测试固有行为，不是本 eval 的实现改动）。若不想工作树变脏，运行后执行 `git checkout -- tests/v49-prompt-injection-result.json` 即可；本次交付前已恢复该文件。
- `.lead-chrome-test/` 下被 eval 引用的现有脚本：`v65-flowfix-test.mjs`、`v82-gateway-auth-test.mjs`（optional，并行 WIP 断言漂移）、`v84-proof-test.mjs`（经 `v92-eval-proof-fixture-check.mjs --gateway` 包装并恢复示例文件）、`v85-obs-test.mjs`、`v80-hashid-test.mjs`、`v85-search-test.mjs`、`v88-ui-trace-test.mjs`；v92 新增 `v92-eval-proof-fixture-check.mjs`（proof fixture 校验）与 `v92-eval-live-trace-selftest.mjs`（fake gateway 轨迹自测）。
- V65/V75/V80/V82 专项报告 → fixtures/manual 规格的映射见 [../EVAL-DESIGN.md](../EVAL-DESIGN.md) §6。不改产品代码、不重启 :8790、不写真实 `.data`。

## 诚实性声明

- offline 报告里的「时长/步数」来自记录证据（标注来源），不是本次运行耗时；本次 runner 自身耗时只在报告「运行环境」里。
- `llm` / `human` 判据在 offline 报告列为待判，不当作通过；known-defect 是「判官灵敏度样本」，不是当前产品通过/失败。
- 4 条 known-defect 均有修复提交或待复验说明（见报告 §4 与 EVAL-DESIGN §7）；2026-12-20 v84 live 复验（8 条，见 [report-live-2026-12-20.md](report-live-2026-12-20.md)）中 4 条历史缺陷均未复现（`reverified-fixed`），但同轮发现 auto-grader 证据不足误判、动态内容时序误判、浏览器槽位占用等新问题；v89 live4 复验（8 条，见 [report-live4-2026-12-20.md](report-live4-2026-12-20.md)）8/8 门禁通过（4 PASS + 4 reverified-fixed）。**v92 扩展的 live 轨迹用例（`obs-task-trace-live`、`trace-id-chain-live`）与真实页面 UI 检查（`ui-real-page-live`）本轮未运行，标 live-only 待在线验证**；v92 offline 新增用例全部真实执行现有测试脚本（隔离临时网关/临时目录），不是写死通过。本 README 不宣称全部安全/验收面已清零。
- live 未设置 `--yes` 不会发送任何请求；默认不触碰真实用户、不重启 8790、不发 always 授权。
