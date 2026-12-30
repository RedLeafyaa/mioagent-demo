<div align="center">

# MioAgent v4

**Pure Node.js AI Agent Runtime & Multi-Tenant Workbench on a DeepSeek Harness (DSH) Warm Pool**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18%20%7C%20v24-3c873a)](#quick-start)
[![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.4%20Warm%20Pool-1f7a5c)](#upgrading-dsh-runtime)
[![Runtime](https://img.shields.io/badge/Python-Zero%20Dependency-c25d3a)](#architecture)
[![UI](https://img.shields.io/badge/UI-zh--CN%20%7C%20zh--TW%20%7C%20en-2d5a7b)](#capabilities)

**English** | [简体中文](README-CN.md)

</div>

---

MioAgent v4 is a pure Node.js (zero Python runtime) multi-tenant AI agent platform powered by a persistent **DeepSeek Harness (DSH)** worker pool, zero-stdio in-process tools, multi-profile cloud Chrome isolation, offline Docker script execution, immutable SQLite conversation trees, and an editorial web workbench.

## Why MioAgent v4

- **Pure Node.js + Zero-Stdio Warm Pool**: Launches the full stack from a single entrypoint ([`boot.mjs`](boot.mjs)) on Node.js `>= 22.18` (v24 native TypeScript stripping). DSH workers stay warm with O(1) event dispatch and 13 in-process tools — zero per-turn cold spawns, zero stdio MCP subprocess overhead.
- **KV-Cache-First Prompt Engineering**: Follows DSH's native `system-prompt` ordering (`harness:identity` → `deployment:persona-prefix` with `{{model}}` → deduplicated `mio:runtime-prefix`) so same-model tenants share a byte-identical prefix. Mid-session model switches inject native `model-selection` notices without rewriting history.
- **Zero-Patch DSH Upgradability**: Never modifies `dsh-standalone/` runtime internals. Upgrade DSH cleanly via [`dsh-standalone/scripts/update-dsh.mjs`](dsh-standalone/scripts/update-dsh.mjs).
- **Multi-Profile Cloud Chrome Sandbox**: Runs up to **3 isolated Chrome `--profile-directory` slots inside a single Docker container** (`shared` login-preserving or `isolated` per-conversation profiles), with Playwright CDP accessibility trees (`[ref=eN]`), live X11 desktop streaming, human takeover, and one-click closed-window recovery.
- **Zero-Wait DB-Persisted Choice Cards**: `ask_user_question` saves interactive option cards straight to SQLite (`status: pending`) and returns immediately — no hanging workers, no timeout timers. Cards survive page reloads, container restarts, and next-day resumes across any shared worker.
- **Parallel Subagents with Bidirectional Consultation**: Concurrent `delegate_task(..., async=true)` fan-out (`depth ≤ 1`), `subConvId` session reuse, strict fork isolation, and real-time `ask_parent` / `reply_subagent` mid-task guidance.
- **Editorial Web Workbench**: Warm Paper (Light) × Softened Nocturne (Dark) theme, auto-detected `zh-CN` / `zh-TW` / `en`, offline KaTeX math rendering ([`web/vendor/katex`](web/vendor/katex)), coalesced in-place streaming, and instant text selection/copy.

## Architecture

![MioAgent v4 Architecture](docs/v4-architecture.svg)

### Repository Layout

| Path | Responsibility |
| :--- | :--- |
| [`boot.mjs`](boot.mjs) | Unified pure-Node.js v4 server entrypoint (default port `8790`, serves UI + API + SSE/WS + DSH pool) |
| [`apps/mio-node/src/`](apps/mio-node/src/) | Control plane: `server.ts`, `dsh-pool.ts`, `dsh-runner.ts`, `storage.ts`, `mcp-gateway.ts`, `delegation.ts`, `browser-proxy.ts`, `script-runner.ts`, `web-extract.ts`, `models.ts`, and `plugins/` (`workspace`, `user-files`, `connectors`, `persona-memory`, `approvals`, `questions`) |
| [`packages/l1_dsh_engine/bridges/`](packages/l1_dsh_engine/bridges/) | DSH warm-pool bridges: `dsh-daemon-bridge.js`, `dsh-mio-tools-plugin.js`, `mio-shared-prompt.js` |
| [`services/sandbox-browser/`](services/sandbox-browser/) | Cloud Chrome desktop & CDP service (default port `8902`, `playwright-core` + `x11grab`) |
| [`services/sandbox-script/`](services/sandbox-script/) | Standalone isolated script sandbox service |
| [`services/mcp-gateway/`](services/mcp-gateway/) | Standalone MCP gateway package |
| [`web/`](web/) | Editorial workbench (`index.html`, `css/editorial.css`, `js/editorial-app.js`, `js/editorial-pages.js`, `js/net/api-client.js`, `vendor/katex`) |
| [`dsh-standalone/`](dsh-standalone/) | Upgradable DSH runtime configuration templates & updater scripts (runtime untouched) |
| [`examples/`](examples/) | Sandbox image Dockerfiles (`examples/python-sandbox-images/chrome-desktop.Dockerfile`) and sample MCP server |
| [`deploy/`](deploy/) | Docker Compose and Nginx reference configurations |
| [`docs/`](docs/) | Architecture notes, layer contracts, and v4 diagrams |
| [`tests/v4/`](tests/v4/) | v4 architecture, concurrency stress, and end-to-end test suites |

## KV-Cache Prompt Layering & Stateless Flows

![KV-Cache Prompt Layering and Stateless Flows](docs/v4-prompt-and-flows.svg)

1. **System Prompt Stack**: DSH assembles `harness:identity` (`-1000`), `deployment:persona-prefix` (`0`, dynamically interpolating `{{model}}`), and `mio:runtime-prefix` (`150`, compact cross-tool rules) ahead of the 13 in-process tool schemas.
2. **Dynamic Model Switching**: `dsh-daemon-bridge.js` dynamically loads `@deepseek-ai/dsh-agent`'s `installModelSelection` (with a version-safe fallback) and forwards `model-selection` context-injection steps into the UI and SQLite history.
3. **Zero-Wait Choice Cards**: `QuestionsPlugin` persists cards in SQLite under `user_questions` with idempotent atomic transitions (`pending → answered | skipped | dismissed`, duplicate submits return `409`). Sending a regular chat message automatically dismisses any stale pending card.
4. **Immutable Conversation Tree & Compaction**: Zero-copy branching (forked conversations never reuse parent subagents), manual `/compact`, and automatic DSH compaction checkpoints.

## Capabilities

| Module | Details |
| :--- | :--- |
| **Models** | Verified OpenAI-compatible catalog in [`apps/mio-node/src/models.ts`](apps/mio-node/src/models.ts): `deepseek-v4.1-flash` (default), `kimi-k3.2-flash`, `minimax-m4` (vision + always-on reasoning) |
| **Cloud Browser** | Single-container multi-profile Chrome (`dockerdemo/chrome-desktop:latest`), `shared` & `isolated` modes (3 slots), cross-iframe `[ref=eN]` actions, live takeover, closed-window reopen, payment takeover guard |
| **Script Sandbox** | `run_script` executes Python 3 / Node.js / Bash inside `--network=none` Docker containers with live terminal streaming (`RL-01` approval required) |
| **MCP & Web Fetch** | Remote HTTP/HTTPS tenant MCP connectors encrypted with AES-256-GCM; `curl_fetch` (`readable` / `raw`) with SSRF & DNS pinning |
| **Subagents** | Parallel `delegate_task` (`async=true`), `subConvId` reuse, `cancel_subagent`, `ask_parent` / `reply_subagent` |
| **Workbench & Quotas** | Docs, Library (24h Temp + Vault), Quick Notes, Long-Term Memory, Personas, Goals, Scheduled Tasks, Daily Quotas (Guest `10M/day`, Account `30M/day`) |

## Quick Start

### 1. Prerequisites
- **Node.js `>= 22.18.0`** (Node.js v24 recommended for native TypeScript execution)
- **DSH runtime** under `dsh-standalone/` (see [`dsh-standalone/README.md`](dsh-standalone/README.md))
- **Docker** *(optional)* — required only for the Cloud Chrome browser sandbox and offline script sandbox

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Upstream Model Gateway
```bash
cp dsh-standalone/config/model.env.example dsh-standalone/config/model.env
```
Edit `dsh-standalone/config/model.env`:
```env
DEEPSEEK_API_KEY=<your-api-key>
DEEPSEEK_BASE_URL=<your-openai-compatible-base-url>
MIRROR_DEFAULT_MODEL=deepseek-v4.1-flash
```

### 4. Build Optional Sandbox Images
```bash
# Multi-profile Cloud Chrome desktop image (requires base image dockerdemo/chrome-node:latest)
docker build -t dockerdemo/chrome-desktop:latest -f examples/python-sandbox-images/chrome-desktop.Dockerfile .

# Script sandbox image
docker build -t dockerdemo/mio-script-sandbox:latest -f Dockerfile.script-sandbox .
```

### 5. Launch
```bash
# (Optional) Start Cloud Chrome Sandbox service on port 8902
npm run start:sandbox-browser

# Start MioAgent v4 unified server on port 8790 (2 warm DSH workers)
MIO_DSH_POOL_SIZE=2 npm run start:node
# Equivalent to:
# MIO_DSH_POOL_SIZE=2 node boot.mjs --host=0.0.0.0 --port=8790 --data-dir=./.mio-node-data
```

Open `http://127.0.0.1:8790`.
- Main server health: `http://127.0.0.1:8790/healthz`
- Browser sandbox health: `http://127.0.0.1:8902/healthz`

## Environment Variables

| Variable | Description | Default |
| :--- | :--- | :--- |
| `DEEPSEEK_API_KEY` | Upstream model gateway API key (or via `dsh-standalone/config/model.env`) | — |
| `DEEPSEEK_BASE_URL` | Upstream OpenAI-compatible base URL | `https://api.deepseek.com/v1` |
| `MIRROR_DEFAULT_MODEL` | Default model ID | `deepseek-v4.1-flash` |
| `MIRROR_HOST` / `MIRROR_PORT` | Bind host and port for `boot.mjs` | `127.0.0.1` / `8790` |
| `MIRROR_DATA_DIR` | SQLite database and workspace data directory | `./.mio-node-data` |
| `MIO_DSH_POOL_SIZE` | Number of persistent warm DSH worker processes | `1` *(recommend `>= 2`)* |
| `SANDBOX_BROWSER_URL` | Cloud Chrome sandbox service URL | `http://127.0.0.1:8902` |
| `MIO_COMPACT_THRESHOLD_RATIO` | Automatic DSH compaction threshold ratio | `0.14` |
| `MIO_COMPACT_RETAIN_TOKENS` | Tokens retained during automatic DSH compaction | `16384` |

## Upgrading DSH Runtime

Because MioAgent v4 only uses DSH's public configuration patches, prompt slots, and event hooks (`dsh-standalone/` source is never patched), upgrade the runtime directly with:

```bash
node dsh-standalone/scripts/update-dsh.mjs
```

## Testing

```bash
# Architecture, security invariants, 1,000-tenant stress test & live DSH warm-pool smoke check
npm run test:v4:arch

# End-to-end v4 suite
npm run test:v4
```

## Security Highlights

- **Out-of-Band HMAC Capability Tokens**: Tenant and session identity are signed by the gateway and verified out-of-band; user text claims and spoofed `<tenant_mcp_catalog>` tags are ignored.
- **Hard Approval Invariants**: `RL-01` ensures sandbox, browser, and script scopes can never be auto-approved; `RL-03` keeps L2 system connectors permanently read-only.
- **Network & Secret Isolation**: `curl_fetch` and remote tenant MCP connectors enforce SSRF protection with DNS pinning; MCP credentials are encrypted at rest with AES-256-GCM.
- **Clean Git Hygiene**: `.env`, `model.env`, `.mcp_master.key`, `.mio-node-data/`, `*.sqlite*`, `node_modules/`, and `old/` are excluded via [`.gitignore`](.gitignore).

## Further Reading

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — Architecture overview
- [`docs/LAYER-CONTRACTS.md`](docs/LAYER-CONTRACTS.md) — Layer boundaries & contracts
- [`docs/v4-high-concurrency-architecture-plan.md`](docs/v4-high-concurrency-architecture-plan.md) — High-concurrency design notes
