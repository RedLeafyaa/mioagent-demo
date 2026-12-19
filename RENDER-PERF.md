# RENDER-PERF — 聊天流渲染测量与优化（v73-render）

日期：2026-12-19
范围：`web/js/components/chat-stream.js`、`web/js/components/browser-viewport.js`（以及新增的回归测试 `.lead-chrome-test/v73-render-test.mjs`）。
未改动：`web/js/app.js`、`web/js/state/timeline.js`、`web/js/state/conversations.js`、`web/js/state/store.js`、`mirror-gateway/**`、`tests/**`、`web/css/**`、`web/index.html`。未重启 8790。

## 1. 测量方法

- 环境：Node v24.23.0；离线 DOM shim（与 `.lead-chrome-test/v70-ui-test.mjs` 相同的 `FakeNode`，不是真实浏览器）。
- 基准：把改动前的 `chat-stream.js` 复制到 `/tmp` 并把相对 import 改成绝对 `file://` 路径，与改动后的模块在**同一进程、同一份 state、同一套 shim** 下对比，避免环境差异。
- 夹具：`messages = 200`、`steps = 60`、`thinking = 30`、`taskRuns = 30`（29 个 done + 1 个 running 尾部任务）、`plans = 2`、`taskTurns = 30`。
  渲染结果：30 个 `.run-group`、29 个 `.turn-footer`、1 个 running group、1 个 `[data-run-elapsed]`、**6141 个 DOM 节点**。
- 同一帧合并的测量：把 `requestAnimationFrame` 换成手工队列，连续调用 5 次 `update()` 后统一 flush，统计 `root.replaceChildren` 次数（一次 rebuild）。
- `syncRunClocks`：拦截 `setInterval(..., 1000)` 的回调，直接调用 80/100 次取中位数；同时给 `stream.el.querySelectorAll` 装计数器，验证 1s tick 不再查询整棵流。
- 数字口径：毫秒为该 shim 下的中位数（同一机器、同一进程、一次运行）。shim 的选择器匹配和节点创建比真实浏览器慢很多，**绝对毫秒数不等于浏览器耗时**；可靠的是前后比例、rebuild 次数和 DOM 结构是否一致。

### 1.1 slices 大小与旧实现的序列化成本（改动前每次 update 都会做）

| slice | 大小 | 中位耗时 |
|---|---:|---:|
| `JSON.stringify(taskRuns)` | 7,290 B | 0.037 ms |
| `JSON.stringify(taskTurns)` | 345 B | 0.0035 ms |
| `JSON.stringify(plans)` | 403 B | 0.0024 ms |
| `messages` 拼接串 | 38,389 B | 0.039 ms |
| `steps` 拼接串 | 2,203 B | 0.011 ms |
| `thinking` 拼接串 | 2,293 B | 0.0064 ms |

合计约 **0.10 ms / 次 update**，且每次 store 通知（包括只改 `health`/`activity`/`localSessions` 的通知）都会重复做一遍。这是长会话下随消息数线性增长的部分。

## 2. 前后数字

| 场景（200 消息 / 30 run-group / 6141 DOM 节点） | 改动前 | 改动后 | rebuild 次数（前 → 后） |
|---|---:|---:|---|
| 无关 slice 变化（只改 `health`）的一次 update | 0.103 ms | **0.0016 ms** | 0 → 0 |
| 仅 `taskRuns[].lastEventAt` 变化（touchRun，20 次） | 111.44 ms / 次 | **0.019 ms / 次** | 20 → **0** |
| 同一帧 5 次消息增量 update + 一次 rAF flush | 559.30 ms 合计 | **90.93 ms 合计** | 5 → **1** |
| 单次内容变化 update + flush | 110.40 ms | 88.06 ms | 1 → 1 |
| 强制同步 rebuild（点击路径） | 109.21 ms | 87.93 ms | 1 → 1 |
| 1 秒 `syncRunClocks` tick | 19.14 ms | **0.0038 ms** | 不 rebuild |
| 一次 agent 消息事件（3 次 store 通知） | 3 rebuild | **1 rebuild** | 3 → 1 |
| 一次 `task.step` 事件（1 次 store 通知） | 1 rebuild | 1 rebuild | 1 → 1 |
| 一次仅 activity 通知（1 次 store 通知） | 0 rebuild | 0 rebuild | 0 → 0 |

行为/外观核对：改动前后 DOM 结构完全一致——30 个 run-group、29 个 footer、1 个 running、1 个 elapsed 节点、6141 个节点；v70 的每轮 footer、组状态、迟到事件归属语义未改。

### 2.1 说明

- 旧实现的「无关更新」虽然也不会 rebuild，但每次都要先构造全部 slices（约 0.10 ms，且随会话变长）。改成引用比较后，这类更新只做 20 个引用的 `===` 比较。
- 真正的 rebuild（构建 200 条消息 / 30 个组的全部 DOM）仍然存在，约 88 ms（shim）；同一帧内多次 update 现在只触发一次。
- `syncRunClocks` 旧实现每秒 `querySelectorAll('[data-run-elapsed]')` 遍历整棵流，再对每个节点 `closest` + `querySelector`；现在重建时缓存目标节点，tick 只更新文本，文本没变就不写（真实 DOM 中重复写 `textContent` 会重建文本节点）。
- 浏览器卡片 `update()` 每次 store 通知都会执行：旧代码无条件写约 8 处 `textContent`，现在只在值变化时写；`aria-checked` 同样加了比较。`refreshTabs` 本来就有 2500 ms 节流、帧解码本来就有 `pendingFrame` 合并，未再改。

## 3. 改动内容

### `web/js/components/chat-stream.js`

1. **slices 比较改为引用比较**（`slicesOf` / `slicesUnchanged`）
   - 不再对 `taskRuns/taskTurns/plans/questions/planReviews/artifacts/knowledgeApplied/grades` 做 `JSON.stringify`，也不再拼 `messages/steps/thinking` 全量字符串。
   - 依赖 store 现有的不可变更新约定：改动某个 slice 时 app 会替换新数组/新对象，未改的 slice 引用不变。
2. **同帧 update 合并**
   - 非 `force` 的 update 通过 `requestAnimationFrame` 合并到下一帧；同一帧内的多次通知只保留最新 state。
   - `force` 更新（点击、过期检查、`forceUpdateRef`）仍同步渲染，保证交互和既有测试的行为。
   - 没有 `requestAnimationFrame` 的环境（如 v60 的离线 harness）回退为同步渲染。
   - 更新的 no-op 状态会取消更早的待渲染帧；`destroy()` 丢弃待渲染帧。
3. **`lastEventAt`-only 变化不重建**
   - `touchRun()` 在每条 agent 消息/思考事件后只更新 `taskRuns[taskId].lastEventAt`。该字段只影响 stall hint（由 1s tick 刷新），不参与 `buildItems` 的任何可见节点。
   - 检测到只有该字段变化时：更新 `lastSlices/lastState`，调用 `syncRunClocks()` 就地刷新 stall 文本/class，**不 rebuild**；其它 run 字段（status/outcome/terminal/startedAt/finishedAt/errorCode 等）变化仍触发 rebuild。
4. **时钟目标缓存**
   - rebuild 时缓存 `{ node, taskId, startedAt, groupEl, stallNode }`；1s tick 不再查询整棵流。
   - 每个 tick 用 `Map` 对同一 taskId 只 normalize 一次 run；elapsed 文本相同则不写。
5. **未改**：`deriveChatItems`、`buildItems`、`runGroupNode`、每轮 footer、组状态、迟到事件归属、滚动/焦点逻辑。

### `web/js/components/browser-viewport.js`

- 新增 `setText(node, value)`，对 `modeChip/qualityValue/controlLabel/errorLine/openLabel/ownerChip/frameChip/hintChip` 约 8 处改为按值写入。
- `qualityButtons` 的 `aria-checked` 仅在变化时 `setAttribute`。
- 其它（`refreshTabs` 节流、帧合并）保持原样。

### `web/js/state/store.js`

未改。引用比较不需要 revision：store 已经按不可变方式更新；若未来引入就地修改 slice 的代码，需要改为版本号或保留内容校验（见下）。

## 4. 未做的建议（含风险）

1. **keyed reconcile / 增量更新消息与 run-group 节点**
   - 现状：只要 slices 变化就整棵流重建（200 消息 / 30 组约 88 ms shim；真实浏览器会小很多，但流式增量仍会重复创建大量节点）。
   - 建议：按 `message.id` / `group.key` 复用节点，流式 agent 消息只更新文本节点；run-group 只更新状态 class/标题/meta。
   - 风险：焦点恢复、用户展开状态、滚动位置、每轮 footer 插入位置、迟到事件折叠归属都依赖重建顺序，需要完整回归 v60/v67/v70。
2. **messages/steps/thinking 的字段级比较**（类似本次对 taskRuns 做的）
   - 可跳过只改非渲染字段的更新；但必须逐一列出渲染真正读取的字段（`renderMarkdown`、`extractSources`、`deriveChatItems` 等），漏一个就会显示旧内容。
   - 风险：中；建议在 store 层加 revision 或 slice 级版本号后再做。
3. **流式 markdown 增量渲染**
   - 每条 delta 重新 `renderMarkdown` 整条消息文本；长回答时是 rebuild 之外的主要 CPU 成本。
   - 风险：markdown 块级状态（代码块/列表/链接）跨 delta 合并容易出错。
4. **超长会话虚拟化 / 折叠旧轮次**
   - 200 条消息的 DOM 节点约 6k；上千条时会线性增长。
   - 风险：滚动锚点、Ctrl+F、可访问性、每轮 footer 与迟到事件的定位。
5. **浏览器卡片进一步减少每次 render 的工作**
   - 把 `refreshTabs(false)` 从 `update()` 移到定时器/可见性事件；缓存 `emptyInfo()`；`range.style.setProperty` 加值比较。
   - 风险：低，但收益相对小。
6. **store revision 计数器**
   - 如果未来不能保证 slice 不可变，给 `createStore` 加递增 revision，组件只比较 revision；或在 `taskRunsRenderSame` 里保留一次内容校验。
   - 风险：加 revision 本身低；但 revision 是全局的，仍需按 slice 判断是否相关，不能替代引用比较。

## 5. 验证

- `node --check web/js/components/chat-stream.js` — 通过
- `node --check web/js/components/browser-viewport.js` — 通过
- `node --check web/js/state/store.js` — 通过
- `node .lead-chrome-test/v73-render-test.mjs` — **10/10 通过**（行为不变 + 引用比较 + 同帧合并 + 无 rAF 回退 + liveness-only + 时钟缓存 + destroy）
- `node tests/run-all.mjs` — **21/21 通过**
- 既有 UI 回归：`v70-ui-test` 10/10、`v67-footer-test` 6/6 通过。
  - 注：旧的 `v60-chatui-test` / `v64-retry-test` 有与本次改动无关的失败（`index.html` 的 v57/v64 CSS 链接、`v60` 的 think-only 组时长文案）；用改动前/后的 `chat-stream.js` 分别渲染同一 think-only state，两者输出一致（`title=已完成分析, meta=思考`），确认不是本次引入。`index.html` 与 `timeline.js` 当前正被其它并行任务修改。

## 6. 复现

`.lead-chrome-test/v73-render-test.mjs` 会在通过时打印 `long-session rebuild`、`no-op update median`、`clock tick median` 三项测量值，可直接对比机器差异。基准对比脚本未入库（仅在 `/tmp` 中用于本次 before/after）；方法同上：同一 shim、同一 state、改动前模块副本 vs 当前模块。
