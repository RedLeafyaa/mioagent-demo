# FS-OBSERVATION：启用 DSH `fs-observation-policy`（v101）

> 目标：让 DSH 内置 `write`/`edit`/`apply_patch` 感知用户（或外部）对 workspace 文件的改动，至少不再**悄悄覆盖**用户刚保存的编辑；与侧边栏 docs 的内容哈希 CAS 组成双向保护。`bash`/脚本仍是已知绕过路径，单独对账（见「与 docs CAS 的关系」与「遗留 / P2」）。

## 1. DSH 机制（已核对安装版本 `0.3.0-rc.4`）

证据均来自仓库内运行包（只读）：

- 插件源码/文档：`dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/@deepseek-ai/dsh-fs-observation-policy/`（`src/index.ts`、`README.md`）。
- 默认关闭的 base 行：`.../dsh-base/cordis.patch.yml:311-313`
  ```yaml
  - id: fs-observation-policy
    name: '@deepseek-ai/dsh-fs-observation-policy'
    disabled: true
  ```
- 工具侧说明：`.../dsh-tool-fs/README.md`「The tools / Policy and sandbox behavior」；工具实现 `.../dsh-tool-fs/src/{read,write,edit,patch/*}.ts`。

### 1.1 配置与 patch 写法

- **无需配置项**：插件 `apply(ctx)` 不读 config、不注册 service，只监听 `fs/*` 事件（`fs/write-intent`、`fs/edit-intent`、`fs/delete-intent`、`fs/observed`）。`dsh-base` 里只有 `id` / `name` / `disabled` 三行。
- **启用方式**：patch 层是按 `id` 覆盖 loader 行的 YAML 数组，覆盖 `disabled: false` 即可；`name` 与 base 行相同即可保留原位置。最小 patch：
  ```yaml
  - id: fs-observation-policy
    name: '@deepseek-ai/dsh-fs-observation-policy'
    disabled: false
  ```
- **已用真实 DSH `--dump-config` 验证**：
  - 不带 patch：`- id: fs-observation-policy` → `disabled: true`
  - 带 `--patch` 上述文件：`# == @deepseek-ai/dsh-base, patched by .../fs-observation.patch.yml` 下为 `disabled: false`，行位置不变。

### 1.2 行为（插件 README + `src/index.ts`）

插件为每个 agent session 维护一个**弱引用**的「观察记录」表（`WeakMap<session, Map<targetKey, observation>>`），观察只有三种逻辑状态：未观察、确认不存在、在某版本存在。**状态不持久化**，会话恢复/新进程后需要重新 `read`；插件被卸载（HMR）时清空。

| 工具/事件 | 未观察 | 确认不存在 | 已观察且未变 | 已观察但文件已变 |
|---|---|---|---|---|
| `write` 覆盖已有文件 | 失败 `FS_NOT_OBSERVED`（工具层提示先 read） | 允许**受保护创建**（`createIfAbsent`，并发创建仍受保护） | 允许覆盖（`replaceIfVersion` 用观察到的版本做原子 CAS） | 失败 `FS_STALE_VERSION` |
| `write` 新建文件 | 允许（`createIfAbsent`；若并发出现则保护） | 允许 | — | — |
| `edit` | 失败 `FS_NOT_OBSERVED` | 失败 `FS_NOT_FOUND` | 允许（`replaceIfVersion`） | 失败 `FS_STALE_VERSION` |
| `delete` / `apply_patch` 的删除/移动源 | 失败 `FS_NOT_OBSERVED` | 失败 `FS_NOT_FOUND` | 允许 | 失败 `FS_STALE_VERSION` |
| `apply_patch` 的目标文件 | 沿用 write/edit 的 intent | 同左 | 同左 | 同左 |
| `read` / `read_image` | 正常读；成功后记录 `fs/observed`（存在则记录 version，缺失则记录 absent） | — | — | — |

- 版本令牌由底层 `ctx.fs` provider 生成并在锁内原子校验；**不是** docs 的 revision/hash。
- 成功的 `write`/`edit`/`apply_patch` 也会回写新的观察版本（`tool-fs/src/mutation-result.ts`、`patch/execute.ts`），同一回合内连续修改不会误报。
- 模型可见错误（`tool-fs/src/error.ts` 归一化）：
  - `FS_NOT_OBSERVED` → `cannot modify "<path>": file has not been read — read the file, then retry`
  - `FS_STALE_VERSION` → `<provider reason> — re-read the file, then retry`（本项目实测为 `cannot edit "<path>": file changed since it was read — re-read the file, then retry`；write 同理）
- **不影响 `read` 工具本身**，也不改 prompt/schema；额外 token 为零（只有失败时多一条小错误结果）。它只覆盖 DSH 内置文件工具；`bash`/`pwsh`/任意脚本直接写文件不经过 `fs/*` 事件，仍然绕过。
- 已知限制（插件 README）：观察状态不跨会话；没有 agent session 的直调无法满足 policy（写只走 `createIfAbsent`）；直接 `ctx.fs` 读取不会发出 `fs/observed`；任意窗口 read 即可授权整文件覆盖（只要版本未变，弱于 full-view 规则）。

## 2. 我们怎么启用（always-on，最小改动）

新增/修改（未触碰 DSH 本体与 `web/**`）：

| 文件 | 作用 |
|---|---|
| [`mirror-gateway/agent-core/fs-observation.patch.yml`](mirror-gateway/agent-core/fs-observation.patch.yml) | 新增 always-on patch 模板：按 id 把 `fs-observation-policy` 改为 `disabled: false` |
| [`mirror-gateway/agent-core/agent-runner.js`](mirror-gateway/agent-core/agent-runner.js) | `renderFsObservationPatch` / `writeFsObservationPatch`；每次 run 渲染到 `DSH_HOME/tmp/fs-observation-*.yml`（0600）并 `--patch`；纳入清理、失败路径与 bwrap 的 `originalPatches` 列表 |
| [`tests/v101-fs-policy-test.mjs`](tests/v101-fs-policy-test.mjs) | 离线 fake-DSH 捕获 + 真实 DSH 行为验证（见下） |

- **独立性**：与 `MCP_DOCS_MCP`、浏览器 MCP/connector 开关无关；`extraPatchPath: ''`（关浏览器）或 `MIRROR_DOCS_MCP=off` 时仍会加载 fs-observation patch。
- **argv 顺序**：浏览器 patch → connector → docs → **fs-observation** →（可能的 model-proxy/model overlay）→ subagent policy（最后）。各 patch 的 id 不重叠，无重复 `--patch` 路径。
- **回滚**：`MIRROR_FS_OBSERVATION=off`（也接受 `0/false/no/disabled`）只跳过本 patch，其余策略不变；或删掉模板中的 `disabled: false` 行。
- **失败关闭**：模板缺失/未启用该行时 `renderFsObservationPatch` 返回 `FS_OBSERVATION_PATCH_TEMPLATE_MISSING/INVALID`，run 在 spawn 前失败并清理临时文件；不会静默变成 no-op。
- 临时文件随 run 结束（`finally` / spawn 前失败路径）删除；沙盒模式下路径已在 `DSH_HOME/tmp` 内，仍纳入 `patchPaths` 绑定/去重逻辑（`agent-runner.js:2110`）。
- 8790 端口/生产进程未重启；所有验证都用隔离临时目录与 mock 模型。

## 3. 与 docs CAS 的关系

两层保护各管一侧，不是同一把锁：

1. **侧边栏/用户侧 → docs 后端**：docs 保存带 `baseRevision` 做内容哈希 CAS；若 AI（或外部）已改文件，hash 不匹配 → `STALE_REVISION`（由 v101 docs 后端实现，本子任务不改）。用户不会覆盖 AI 的新内容。
2. **AI 侧 → workspace 文件**：本 patch 启用后，DSH 内置 `write`/`edit`/`apply_patch` 必须先在**同一 session** 里读过目标文件，且写时文件版本仍等于读到的那一版；用户刚保存 → `FS_STALE_VERSION` → 模型被明确要求重新 `read` 后重试。AI 不会拿着旧内容覆盖用户刚保存的编辑。
3. **仍绕过的路径**：`bash`/`pwsh`/脚本/重定向可以直接写 workspace 文件，不触发 `fs/*` intent；这类改动只能由 docs 侧在读取/保存时按内容哈希**对账为 external**（或任务结束/监听器刷新），本 patch 不解决。它也不是严格 CAS：观察记录是 session 内弱引用、不持久化；新文件创建没有「用户版本」可对比；用户删除/外部删除后按插件的 absent 语义处理。

## 4. 验证结果（真实观察，非静态推断）

运行 `node tests/v101-fs-policy-test.mjs`：**40/40 checks passed, 0 failed**。关键用例：

- **离线 fake DSH 捕获**：默认 run 的 `--patch` 列表包含启用的 fs-observation patch（内容 `disabled: false`、文件名 `fs-observation-*.yml`、模式 `0600`）；顺序 browser < docs < fs-observation < subagent policy；所有 patch 路径唯一；run 结束全部清理。`MIRROR_FS_OBSERVATION=off` 只去掉 fs patch；`extraPatchPath: ''` 时 fs patch 仍在。
- **真实 DSH `--dump-config`**：带渲染后的 patch 时组合树中 `fs-observation-policy` 为 `disabled: false`；baseline 为 `disabled: true`。
- **真实 DSH + 隔离临时 `DSH_HOME`/workspace + loopback mock Messages API**（mock 模型在 AI `read` 之后、发起下一次 `edit`/`write` 之前改写文件来模拟用户保存）：
  - `read` → 外部保存 → `edit`：退出码 0；`tool_result` `callId=t2` `status=error`，`error.code=FS_STALE_VERSION`，`result` 为 `cannot edit "<path>": file changed since it was read — re-read the file, then retry`；文件仍是用户保存的内容（`USER SAVED line\nsecond line\n`）。
  - `read` → 外部保存 → `write`（整文件覆盖）：同样 `FS_STALE_VERSION`；用户内容保留。
  - 未 `read` 直接 `edit`：`FS_NOT_OBSERVED`，`cannot modify "<path>": file has not been read — read the file, then retry`；文件未变。
  - 未 `read` 直接 `write` **新文件**：成功创建（符合预期，保护的是覆盖）。
  - **对照组**：不带 patch 的同样 `read` → 外部保存 → `write`：`status=completed`，文件被 `AI overwrite` 覆盖——证明失败确实来自该 patch，而非测试环境。
  - 真实 DSH 的工具列表仍包含 `read`/`write`/`edit`（启用 policy 不移除工具）。
- 超时/清理：每个真实 DSH 子进程 30s 硬超时并 kill；临时 home/workspace 测试结束删除；不接触 :8790、真实 DSH home 或真实 workspace。

全量回归：`node tests/run-all.mjs` → **34/34 test files passed, 0 failed**（总耗时 87329ms；`v101-fs-policy-test.mjs` 40/40 checks、11208ms；报告写入 `tests/test-results.json`）。期间未重启 :8790。

## 5. 遗留 / P2 建议

- **P2-1（关键）bash 仍可绕过**：`bash`、here-doc、重定向、`node -e`、`sed -i` 等都能写 workspace 文件且不触发 `fs/*`；`apply_patch` 只在 DSH 工具层受保护。建议：
  - docs 侧继续以内容哈希做对账：读取/保存/任务结束时发现文件 hash 与记录的 revision 不一致，就把 change actor 记为 `external`（不静默覆盖，也不把它算成 AI 改动）；这是 v101 docs 后端的职责。
  - 需要更强时，可对「文档协同任务」在 always-on patch 里临时禁用 `tool-bash`/`tool-pwsh`（代价是 AI 不能跑构建/测试），或给 shell 的 workspace 挂载只读、只让文档工具写（需要 DSH 侧能力，超出本次「不改 DSH 本体」范围）。不建议用命令字符串黑名单（易绕过）。
- **P2-2 会话内观察不持久**：resume / 新 task 后必须重新 `read`；若模型习惯先 `write` 老内容会得到 `FS_NOT_OBSERVED` 而不是静默覆盖——这是期望行为，但会多一点 read 往返。可在提示/工具说明中保留「先读后改」的引导。
- **P2-3 任意窗口 read 授权整文件覆盖**：只要版本没变，读 50 行也可以整文件 `write`；对防止覆盖用户改动足够，但不是 full-view 授权。需要更强约束时再考虑 full-view 或仅允许 `edit`。
- **P2-4 新文件与并发创建**：新文件创建不要求 read；外部同时创建由 provider 的 `createIfAbsent` 原子保护（返回冲突而非覆盖）。docs 对账仍需把新文件视为 external/新文档。
- **P2-5 观测版本与 docs revision 是两套**：不要混用；docs 的 CAS 用内容哈希，fs-observation 用 provider version（mtime/size 等），前者是用户可见的 revision 语义，后者只是 DSH 会话内的 freshness 检查。
- **监控/回归**：`tests/v101-fs-policy-test.mjs` 已覆盖 patch 渲染、argv 顺序、env 回滚、真实 DSH 的 `FS_STALE_VERSION`/`FS_NOT_OBSERVED`/新建例外/对照；后续升级 DSH 版本时，该测试会先替我们检查插件/行为是否仍存在（若插件被上游改名或改语义，`--dump-config` 与真实用例会失败并提示）。

## 6. 未修改的路径

- `web/**`、`mirror-gateway/docs/*`、`mirror-gateway/server.js`、`dsh-standalone/**`、`README.md`、`docs/**`、其他 tests 现有断言：均未改。
- 未修改 DSH 安装包/源码；只新增 agent-core patch 模板并配置 `agent-runner.js`。
- 未重启 :8790；未触碰真实 DSH home、真实模型或真实 workspace。
