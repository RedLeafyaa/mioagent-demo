# Subagent Trace / Observability Contract (v103)

This document is the data contract between the gateway backend and the UI for
subagent (子智能体) flow visualisation. It describes what the DSH plugin emits,
what the gateway normalises and broadcasts, and what the task trace contains.

## Why this exists

DSH headless `--json` (`dsh-headless/src/json-stream.ts`) only projects the
**root** Agent's Session (`if (session !== agent.session) return`), so a
subagent's steps never appear in the normal NDJSON stream. DSH does publish
events for every Session through `ctx.on('session/event', ...)` and
`session/created`, plus `subagent/start` / `subagent/end` lifecycle events.

The gateway therefore layers an always-on DSH Host plugin
(`mirror-gateway/agent-core/subagent-trace.js`) through
`subagent-policy.patch.yml`. It observes all Sessions and mirrors subagent
activity to the DSH child's stdout as self-contained JSON lines. The gateway's
agent-runner already parses every stdout line as NDJSON, so main-flow parsing is
untouched and subagent lines are routed separately.

```
DSH process (headless --json)
  ├─ main-session NDJSON (root agent)        → existing normalizeEvent path
  └─ subagent-trace.js → stdout JSON lines  → normalizeEvent → server onEvent
                                                  ├─ observability.recordSubagentEvent → trace spans
                                                  ├─ broadcastTaskEvent → control WS `type:'subagent'`
                                                  └─ receipt step attribution (optional)
```

## 1. Plugin stdout line contract

Source: `mirror-gateway/agent-core/subagent-trace.js` (loaded by
`subagent-policy.patch.yml` insert row `muse-subagent-trace`; disable with
`MIRROR_SUBAGENT_TRACE=off`, which removes only this row — the depth guard
stays active).

Every line is one complete JSON object prefixed with `{"type":"subagent",...}`.
The plugin never writes plain text to stdout. All strings are control-char
cleaned, secrets redacted and bounded.

### Common fields

| field | type | notes |
|---|---|---|
| `type` | `'subagent'` | constant |
| `phase` | `'started' \| 'event' \| 'finished'` | lifecycle |
| `parentSessionId` | string | DSH session id of the direct creator (main session at depth 0) |
| `childSessionId` | string | DSH session id of the subagent child (may be a UUID, not always `session-...`) |
| `subagentName` | string? | reserved agent name from the parent's `subagent/catalog` event (e.g. `reader`); arrives via later `meta` line |
| `description` | string? | short task label from `subagent/catalog.label` / child `subagent/descriptor.label` |
| `promptPreview` | string? | bounded first child prompt summary (only on `started`, `meta`, `finished` lines) |
| `ts` | ISO string | emit time |

### `phase:'started'`

Emitted once per child, on child `session/created` (or `subagent/start` for an
external child with no local Session). Extra fields: `origin` (`subagent`),
`delegationDepth`. May be followed by `event.type:'meta'` lines once
name/description/prompt become known (catalog/descriptor/user message arrive
after creation).

### `phase:'event'`

`event` contains one mapped child-session event:

| `event.type` | source DSH session event | fields |
|---|---|---|
| `meta` | `subagent/descriptor`, parent `subagent/catalog`, first child `user/message` | top-level `subagentName` / `description` / `promptPreview` may update; `provider`, `mode` |
| `text` | `assistant/message` content block `text` | `text` (≤ 2000 chars) |
| `thinking` | `assistant/message` content block `reasoning` | `text` clipped to 240 chars, `thinking:true`, `truncated:true` when clipped. Never full chain-of-thought. |
| `tool_call` | `tool/call` | `callId`, `tool` (DSH tool name), `input` (parsed + secret-key redacted + clipped; may be a truncated string) |
| `tool_result` | `tool/result` | `callId`, `status` (`done` \| `error`), `result` (text, clipped ≤ 1500), `error?` `{name?, code?, reason?}` |
| `status` | `turn/start`, `turn/end`, `step/start`, `step/end` | `phase`: `turn_start` \| `turn_end` \| `step_start` \| `step_end`; `turn`, `step?`, `reason?` (turn_end kind) |

Notes:
- Tool input is parsed from `data.arguments` (raw JSON string); if invalid it is
  kept as `{ raw: "…" }`. Object keys matching secret-like names
  (`secret|token|password|api_key|authorization|cookie|credential|…`) become
  `"***"`. Common token formats (`sk-…`, `Bearer …`, `ghp_…`, `AKIA…`, JWT)
  are redacted in all text fields; URL query strings are redacted.
- Reasoning is deliberately clipped and flagged, not streamed in full.
- `subagent/descriptor` events can arrive before `session/created`; the plugin
  emits `started` first and folds the label into a `meta` line.

### `phase:'finished'`

Emitted once on `subagent/end`. Extra fields: `status` (`ok` \| `error` \|
`cancelled`), `stopReason` (`completed` \| `aborted` \| `error` \|
`max-tokens` \| `refusal` \| …), `finalTextPreview` (bound 300 chars).

## 2. Gateway normalised event (WebSocket wire)

`agent-core/event-stream.js` maps each plugin line via
`normalizeEvent` / `normalizeSubagentEvent` to:

```jsonc
{
  "type": "subagent",
  "phase": "started" | "event" | "finished",
  "subagentId": "b7728534-…",          // == plugin childSessionId
  "parentSessionId": "session-…",      // when present
  "subagentName": "reader",            // when known
  "description": "Inspect the local file",
  "taskId": "<gateway task id>",
  "ts": "<ISO>",

  // phase === 'event' only:
  "eventType": "meta" | "text" | "thinking" | "tool_call" | "tool_result" | "status",
  "eventPhase": "turn_start" | "turn_end" | "step_start" | "step_end", // eventType status
  "turn": 1, "step": 1, "reason": "completed",                         // eventType status
  "text": "…",                                                          // text / thinking (clipped)
  "thinking": true, "truncated": true,                                  // thinking
  "tool": "read", "callId": "c1",                                       // tool_call / tool_result
  "inputPreview": "{\"file_path\":\"report.txt\"}",                     // tool_call (bounded 1000)
  "inputKeys": ["file_path"],                                           // tool_call
  "status": "done" | "error",                                           // tool_result (+ finished: ok|error|cancelled)
  "resultPreview": "…",                                                 // tool_result (bounded 1000, redacted)
  "error": { "name": "…", "code": "…", "reason": "…" }, "errorCode": "E_READ", // tool_result failure
  "promptPreview": "…",                                                 // meta/started (bounded 300)

  // server adds before broadcast:
  "conversationId": "<conversation>",
  "taskTraceId": "tsk_…", "conversationTraceId": "cv_…",               // when available
  "sessionId": "<browser session id>"                                   // when task has one (same rule as main events)
}
```

The gateway's `onEvent` routes these *before* the main chat.message /
recordAgentEvent / messageIndex logic, so main `messageId` sequencing,
tool counters, terminal detection and plan/question extraction are unaffected.

### WS delivery

- Same `broadcastTaskEvent` path as other task events: delivered on the
  conversation **control WebSocket** (`/ws/mirror/control/<conversationId>`,
  tenant+user scoped identity) and on the browser session socket when one
  exists.
- Filtering is by the authenticated connection identity (`tenantId` + `userId`),
  matching `broadcastControl`'s fail-closed rules. Events carry `taskId` and
  `conversationId`; unknown owners never receive them.
- Ordering: subagent events are broadcast in arrival order interleaved with
  main events. `phase:'event'` `meta` lines may repeat metadata updates; UI
  should upsert by `subagentId` and ignore `meta` for step lists (use it to
  fill `subagentName` / description / promptPreview).
- `status` events are useful for phase pills (turn/step start/end). They are
  not recorded as trace spans.
- UI grouping suggestion: a group per distinct `subagentId`, ordered by
  first appearance; group index = `subagent.index` from the trace (01, 02, …)
  or a client-side sequence when only WS data is available. Display name =
  `subagentName` if present else `子智能体 NN`.

## 3. Task trace (`GET /api/mirror/tasks/:taskId/trace`)

Owner-scoped trace includes the usual spans plus subagent spans.

### Span field

Every span emitted by a subagent carries:

```jsonc
"subagent": {
  "id": "b7728534-…",          // childSessionId / subagentId
  "name": "reader",            // reserved catalog name ('' until known)
  "description": "Inspect the local file",
  "index": 1,                  // 1-based first-appearance order (01, 02, …)
  "label": "01"                // zero-padded display label
}
```

Main-task spans never have a `subagent` field. `index`/`label` are assigned by
first appearance (including `meta`-only appearances), stable across events and
persisted/reloaded traces. When name/description arrive after `started`,
existing spans for that subagent are backfilled.

### Subagent span names

| span name | kind | timing | attrs |
|---|---|---|---|
| `subagent.start` | `subagent` | zero-length at `started` | `subagentId`, `subagentName`, `description`, `promptPreview`, `parentSessionId`, `origin`, `delegationDepth?`, `provider?` |
| `subagent.message` | `llm_turn` | zero-length at child text commit | `subagentId`, `subagentName`, `description`, `messageIndex`, `textLength` (no content) |
| `subagent.tool_call` | `tool` | zero-length at call | `subagentId`, `subagentName`, `description`, `tool`, `callId`, `inputKeys`, `inputPreview` (bound 300, redacted) |
| `subagent.tool_result` | `tool` | `startedAt` = matching call time, duration | `subagentId`, `subagentName`, `description`, `tool`, `callId`, `errorCode?`, `resultPreview?` (bound 300, redacted); status `ok`/`error`/`cancelled` |
| `subagent.finish` | `subagent` | zero-length at finished | `subagentId`, `subagentName`, `description`, `stopReason`, `status`, `finalTextPreview?`, `errorCode?`; status mapped from stopReason |

`thinking` and `status` events are broadcast on WS but produce no trace span.
Tool call/result correlation is per (task, subagentId, callId), FIFO fallback
when callId is missing; pending subagent tools are closed as
`TOOL_RESULT_MISSING` on finish. `subagent.message` indexes are per subagent.

### Main-flow `subagent` tool call span

The existing main `tool_call` span for `tool === 'subagent'` (or
`subagent_fork`) gains bounded attrs:

```jsonc
{
  "tool": "subagent", "callId": "m1",
  "inputKeys": ["description", "name", "prompt"],
  "description": "Inspect the local file",     // from tool input, ≤ 200
  "subagentName": "reader",                    // from tool input `name` or linked catalog name
  "promptPreview": "Read report.txt and …",    // from tool input `prompt`, ≤ 200, secret-redacted
  "subagentId": "b7728534-…"                   // attached once a child started/meta matches `description`
}
```

Matching is by `description` against the child's catalog/descriptor label; the
matching main `tool_result` span also gets `subagentId`/`subagentName` when
known. If no label matches, `subagentId` is omitted (the other attrs remain).

### Metrics / stats

Existing `metrics` (`toolCalls`, `toolErrors`, `llmTurns`, …) continue to count
main-flow spans only; subagent spans are additive evidence for the UI and show
up in `spanCounts` in `/api/mirror/traces/stats`.

### Persistence / redaction

Spans live in the same per-task trace document (`.data/traces/<taskId>.json`).
`cloneSpan` re-validates `subagent` and re-sanitises attrs on every read, so a
tampered/legacy trace cannot leak secrets. Preview strings are redacted with
the same observability secret rules (Bearer, `sk-`, env-style secrets, URL
queries, prompt fragments).

## 4. Receipts (optional attribution)

`receipt.steps[]` produced by the gateway may include (when the step ran in a
subagent):

```jsonc
{ "tool": "read", "status": "ok", "detail": "…", "subagentId": "b7728534-…", "subagentName": "reader" }
```

These fields are additive; steps without subagent attribution are unchanged.
Child calls are keyed with a child-scoped prefix internally so callId
collisions with the main agent cannot mix evidence.

## 5. Configuration / safety

- `MIRROR_SUBAGENT_TRACE=off` — remove only the `muse-subagent-trace` insert
  row; guard + other patches unchanged. Default on.
- The plugin is observation-only: no tool/prompt/policy mutation. The
  `muse-subagent-depth-guard` still removes delegation tools from child
  Sessions (verified in the real-DSH test).
- The plugin runs inside the DSH child; it adds no environment variables and
  never receives gateway secrets. v83 env allowlist/secret scrubbing unchanged.
- Every plugin line is bounded (text 2 KB, tool input JSON 4 KB, result 1.5 KB,
  prompt/final ≤ 300 chars) and written as a single `JSON.stringify` + newline.
- No `web/**` changes are part of this backend contract; the frontend consumes
  the WS events and trace spans documented above.
