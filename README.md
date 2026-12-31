<div align="center">

<img src="web/assets/mio-avatar.svg" width="76" height="76" alt="MioAgent Demo" />

# MioAgent Demo

**Bringing local-first DeepSeek Harness to distributed cloud servers — a reference showcase ("sample room") and embeddable AI Agent platform centered on a real-Chrome cloud browser sandbox.**

[![Live Demo](https://img.shields.io/badge/Live%20Demo-agentdemo.mioai.cloud-c25d3a?style=flat-square)](https://agentdemo.mioai.cloud/)
[![DeepSeek Harness](https://img.shields.io/badge/Built%20on-DeepSeek%20Harness-1f7a5c?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Cloud Chrome Sandbox](https://img.shields.io/badge/Sandbox-Real%20Chrome%20Desktop-2d5a7b?style=flat-square)](#1-real-chrome-cloud-browser-sandbox-flagship)
[![Service-Separated](https://img.shields.io/badge/Architecture-Service--Separated-6e6459?style=flat-square)](#architecture--deployment)

[Live Demo](https://agentdemo.mioai.cloud/) · [Positioning](#-positioning--design-inspirations) · [Core Capabilities](#-core-capabilities) · [Caching Architecture](#-kv-cache--context-caching-architecture) · [Memory &amp; Concurrency](#-memory--concurrency-optimization) · [Architecture &amp; Deployment](#-architecture--deployment) · [Open-Source Projects](#-open-source-projects--links)

**English** | [简体中文](README-CN.md)

</div>

---

<p align="center">
  <img src="docs/assets/preview-cloud-browser.png" alt="MioAgent Demo with Live Real-Chrome Cloud Browser Sandbox" width="100%" />
  <br /><sub><b>Live Cloud Browser Sandbox</b> · Real desktop Chrome running in an isolated container, docked beside the conversation with one-click human takeover</sub>
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/preview-workbench-light.png" alt="MioAgent Demo Reasoning Workbench" width="100%" />
      <br /><sub><b>Multi-Model Reasoning Workbench</b> · Streaming answers, formulas &amp; follow-ups</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/preview-choice-card.png" alt="Persistent Interactive Choice Cards" width="100%" />
      <br /><sub><b>Persistent Interactive Choice Cards</b> · Saved to database, survive reloads &amp; restarts</sub>
    </td>
  </tr>
</table>

---

## 🎯 Positioning &amp; Design Inspirations

**DeepSeek Harness** is a strong local-first agent harness — great on one developer's machine. **MioAgent Demo** re-engineers it for **distributed, multi-tenant cloud servers**, without modifying upstream DeepSeek Harness source code.

Think of this repository as a **reference showcase ("sample room")**:

- **What this Demo is**: A server-hosted, multi-tenant cloud AI Agent workbench built by re-engineering local-first **DeepSeek Harness** for cloud deployment — combining a real-Chrome cloud browser sandbox, offline script execution, two-tier Model Context Protocol connectors, parallel subagents, and persistent interactive choice cards as a complete working showcase and contract reference.
- **Graduation Project Integration (L1 + L2 for Automated Booking)**: Next, the **L1 (DeepSeek Harness warm pool &amp; in-process tool bridge)** and **L2 (multi-tenant control plane, conversation state, Model Context Protocol mapping, and sandbox orchestration)** layers will be extracted and integrated into my graduation project as the core agent framework for **automated reservation/booking workflows**.
- **Future Vision — Multi-Human + Multi-Agent Group Chat Collaboration**: Keeping the current single-user mode unboxed, the next architectural stage explores a **multi-human (group owner + invited human members) + multiple peer agents** group-chat workspace featuring chat bubbles, an internal **Kanban / Forum Board** (agents post tasks, comment, `@mention` peers, and close/hide completed threads), and **instant inter-agent messaging**.

### Where the Ideas Come From

| Inspiration | What We Adapted |
| :--- | :--- |
| **DeepSeek Harness** | Core agent loop, system-prompt slot assembly, native model switching, and context compaction — kept untouched for clean upstream upgrades. |
| **Pi (Server-as-a-Workspace)** | Treating the server as a shared multi-user workspace where multiple users run isolated sessions concurrently instead of fighting over a single local process. |
| **Muse** | A visual cloud-sandbox butler experience: users watch the agent operate inside a real browser/desktop sandbox and take over smoothly whenever needed. |
| **Gemini** | Structured Model Context Protocol connector workflows, clean workbench layout, and everyday personal-assistant ergonomics (memory, docs, goals, schedules, choice cards). |

---

## Core Capabilities

### 1. Real-Chrome Cloud Browser Sandbox *(Flagship)*

Instead of relying solely on bare headless scripts, MioAgent Demo runs **real desktop Google Chrome / Chromium** inside isolated containers (`dockerdemo/chrome-desktop:latest`), managed by a standalone browser service on port `8902`.

- **Live visual desktop stream**: Watch the real Chrome window update in real time right beside the chat via X11 desktop streaming, with zoom and full-screen expand controls.
- **Single-container multi-profile isolation**: One container hosts up to 3 isolated Chrome `--profile-directory` slots, letting users choose between **Shared Login** (keep cookies/sessions across chats) and **Isolated Profile** (clean throwaway session per conversation).
- **Structured element interaction**: Uses `playwright-core` over Chrome DevTools Protocol (`connectOverCDP`) to attach to the container's desktop Chrome and return cross-iframe accessibility snapshots (`[ref=eN]`) so agents click and type accurately through iframes and cookie dialogs.
- **Human-in-the-loop takeover & recovery**: Take control of the browser with one click for logins, confirmations, or payment steps (payment pages automatically pause and request human takeover), plus one-click recovery if a window is closed.

### 2. Service Separation &amp; Distributed Architecture

Every major responsibility is decoupled behind clean contracts so you can start on one machine today and scale horizontally tomorrow:

- **Control Plane (`apps/mio-node/`)**: Handles multi-tenant authentication, daily quotas, immutable conversation storage, Model Context Protocol credential management, approvals, and subagent orchestration.
- **Shared DeepSeek Harness Worker Pool (`packages/l1_dsh_engine/bridges/`)**: Keeps warm DeepSeek Harness worker processes ready for concurrent multi-tenant turns with O(1) event dispatch and 13 in-process tools — never spawning a fresh subprocess per request or modifying upstream `dsh-standalone/`.
- **Cloud Chrome Browser Service (`services/sandbox-browser/`)**: Standalone container orchestrator and desktop streaming proxy.
- **Script Sandbox (`services/sandbox-script/` / `run_script`)**: Isolated container execution for Python 3, Node.js, and Bash.
- **Model Context Protocol Gateway (`services/mcp-gateway/`)**: Dedicated boundary for credential injection and outbound request governance.

### 3. Two-Tier Model Context Protocol Mapping &amp; Three-Tier Network Boundary

- **Model Context Protocol (MCP) Mapping** *(inspired by Gemini-style connector workflows)*:
  - **System-level connectors** (read-only platform services) and **Tenant-level remote HTTP/HTTPS connectors** (user-added tools).
  - Tenant credentials are encrypted at rest with **AES-256-GCM** and injected exclusively by the gateway — the model never sees raw secrets.
  - Connector catalogs are projected incrementally per conversation to keep KV-Cache prefixes stable.
- **Three-Tier Tool &amp; Network Execution Boundary** *(clarifying why an offline script sandbox does not break web access)*:

| Tool | Where It Runs | Network Policy | Approval | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **`curl_fetch`** | **Outside** the Docker script sandbox (directly on the server control plane) | Outbound public HTTP/HTTPS allowed, guarded by per-hop SSRF + DNS pinning | Automatic | Fast reading of public webpages &amp; APIs (`readable` or `raw` mode); works even without Docker |
| **`browser_open_and_extract`** | Standalone **Cloud Real-Chrome Sandbox** service (`:8902`) | Online interactive browsing with live desktop stream | Manual approval on first container launch (`RL-01`) | Interactive sites, dynamic rendering, forms, logins, and visual human takeover |
| **`run_script`** | Isolated **Docker Script Sandbox** container | Strictly offline (`--network=none`) | Mandatory manual approval every run (`RL-01`) | Running arbitrary Python 3, Node.js, or Bash code safely with live terminal output |

### 4. Security Standards &amp; Multi-Tenant Governance

- **Out-of-band HMAC capability tokens**: Every internal tool call is authorized by a gateway-signed token. Identity claims or spoofed `<tenant_mcp_catalog>` tags inside user prompts are ignored; web and connector responses are always treated as untrusted data.
- **Hard approval invariants**: `RL-01` ensures browser sandbox launches and script executions can never be auto-approved; `RL-03` keeps system-level connectors permanently read-only.
- **Safe outbound fetch**: Every redirect hop in `curl_fetch` and every remote Model Context Protocol request passes SSRF validation and DNS pinning to block private/loopback/metadata IP ranges.
- **Secret &amp; workspace hygiene**: API keys, encryption keys, SQLite databases, and runtime state (`.env`, `model.env`, `.mcp_master.key`, `.mio-node-data/`, `*.sqlite*`) are excluded via [`.gitignore`](.gitignore).
- **Isolation boundary for untrusted public tenants**: Default Docker sandboxes share the host kernel and suit trusted or semi-trusted deployments; for public, untrusted tenants, prefer **Firecracker** or **Cloud Hypervisor** MicroVMs for kernel-level isolation (enterprise contract &amp; extension points: [`packages/adapters-cloud/src/microvm-drivers.ts`](packages/adapters-cloud/src/microvm-drivers.ts), [`deploy/docker-compose.enterprise.yml`](deploy/docker-compose.enterprise.yml)).

### 5. Multi-Model, Parallel Subagents &amp; Persistent Workspace

- **Seamless multi-model routing**: Built-in verified catalog (`DeepSeek-V4.1-Flash`, `Kimi-K3.2-Flash`, `MiniMax-M4`) plus any OpenAI-compatible gateway, with native `{{model}}` identity injection and mid-conversation `model-selection` notices.
- **Parallel subagents with bidirectional consultation**: Emit multiple `delegate_task` calls concurrently (`depth ≤ 1`), reuse sessions via `subConvId`, isolate forked conversations from parent subagents, and consult the main agent mid-task with `ask_parent` / `reply_subagent`.
- **Database-persisted interactive choice cards &amp; workspace**: Selectable `ask_user_question` cards stored in SQLite with zero waiting threads (surviving refreshes, restarts, and next-day resumes), zero-copy conversation branching, `/compact` checkpoints, docs, 24h temp &amp; long-term library, quick notes, memory, custom personas, goals, scheduled tasks, and daily token quotas (`10M/day` guest, `30M/day` account).

---

## ⚡ KV-Cache &amp; Context Caching Architecture

Multi-turn and multi-tenant agent workloads quickly get expensive if every turn rewrites the system prompt or tool definitions. MioAgent Demo structures context into four cache-friendly tiers so warm turns stay fast and keep high prefix hit rates:

![KV-Cache Prompt Layering and Stateless Flows](docs/v4-prompt-and-flows.svg)

1. **L0 — Shared Static Prefix (Cross-Tenant Reuse)**: Follows DeepSeek Harness native `system-prompt` ordering (`harness:identity` at `-1000` → `deployment:persona-prefix` at `0` with native `{{model}}` interpolation → deduplicated `mio:runtime-prefix` at `150`), followed by 13 deterministically ordered in-process tool schemas. All tenants using the same model share a byte-identical prefix (95–98% cache hit on warm turns).
2. **L1 — Frozen Session Snapshot (Immutable History)**: On turn 1, the active persona, enabled skills, long-term memory, and initial Model Context Protocol catalog freeze into `[Session Profile]` and persist in SQLite — never re-injected or mutated in prior turns.
3. **L2 — Append-Only Turn Deltas**: Mid-conversation changes to memory, skills, connectors, persona, or the active model only append a 1-line delta at the tail of the turn (including DeepSeek Harness native `model-selection` notices `A → B`), preserving upstream KV-Cache prefixes.
4. **Warm Pool Memory Control &amp; Cross-Worker Recovery**: Worker pool LRU/TTL session eviction bounds memory under high concurrency, while the immutable SQLite message tree and DeepSeek Harness native `/compact` checkpoints allow seamless cold recovery across any shared worker.

---

## 🚀 Memory &amp; Concurrency Optimization

Bringing local-first [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and real desktop Chrome to multi-tenant cloud servers hits one hard wall first: **process count and memory scale linearly with concurrency**. Without modifying upstream DeepSeek Harness source code, MioAgent Demo addresses this on two fronts: **engine warm pooling** and **dual-mode single-container Chrome concurrency**.

### 1. DeepSeek Harness Shared Warm Pool &amp; Zero-Subprocess Tools

- **Why naive cloud ports stall**: Native [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) is designed for a single-user local workspace — each instance runs its own process and spawns child processes for configured `stdio` Model Context Protocol servers. Giving every active user a dedicated kernel (`~190.6 MB / session`), or spawning `1 DeepSeek Harness + 4 stdio MCP = 5 processes` per concurrent turn (`350–550 MB / turn`) as in early multi-tenant wrappers, exhausts an 8 GB host at roughly 18–42 concurrent sessions.
- **MioAgent Demo's solution**: Keep a fixed pool of **2–4 slim shared warm workers** (23 host-local plugins disabled, `~190.6 MB` baseline each, graceful **512 MB RSS / 3,000-task drain-and-rotate** so in-flight streams never drop). All 13 core platform tools run as **in-process native plugins** authorized via out-of-band HMAC capability tokens (**zero `stdio` child processes**), while user-configured remote Model Context Protocol connectors terminate in the pooled control-plane `McpGateway`.

![Engine Memory Scaling Curve — Concurrency N from 0 to 1000](docs/v4-bench-engine.svg)

| Metric | Early 1+4 Multi-Process | Single Kernel / Session (No `stdio`) | MioAgent Demo Shared Warm Pool |
| :--- | :--- | :--- | :--- |
| **Memory Scaling Function** | `M(N) ≈ 0.45 · N GB` (`350–550 MB/turn`) | `M(N) ≈ 0.1906 · N GB` *(linear extrapolation)* | `M(N) = 0.3812 + 0.0000788 · N GB` *(2 workers)* |
| **Processes Spawned / Turn** | **5** (1 kernel + 4 `stdio` MCP) | **1** (dedicated kernel process) | **0** (13 in-process tools) |
| **8 GB Host Limit / Measured** | Hits ceiling at `N ≈ 18` | Hits ceiling at `N ≈ 42` | **1,000 / 1,000 stress pass**, total **+78.8 MB Δ** |

### 2. Dual-Mode Single-Container Chrome: More Concurrent Sessions per User, Lower Server Cost

- **Measured Scaling (1 User, `W = 0 → 20` Real Websites)**: Measured inside Docker using non-reclaimable cgroup working memory (`anon`) across 5 live external sites (`example.com`, Hacker News, Wikipedia, httpbin, IANA):
  - **Separate `--user-data-dir` Instances / 1 Container per Window**: Each extra independent instance adds **`~154 MB` and `12` Chrome processes**; `20` windows reach **`3,065.0 MB` (242 processes)** — or **`~3.40 GB`** with `20` separate containers (adding `~21.7 MB` Xvfb + Fluxbox each).
  - **Single Container Multi-Window (1 Container)**: The base container is **`150.1 MB`** (Xvfb + Fluxbox alone is just `21.7 MB`), and each extra live website window adds only **`~34.5 MB`**. Running **`20` live windows inside 1 container** uses just **`805.2 MB` (31 processes)** — **`3.8×` less RAM (−73.7%, saving `2.26 GB`)**.

> All figures above are measured on the default **Docker** sandbox. For public, untrusted tenants, enable **Firecracker / Cloud Hypervisor** MicroVM isolation (see the enterprise extension points above); MicroVMs add a small dedicated guest kernel &amp; minimal rootfs memory overhead, whose exact value depends on the image and runtime configuration.
- **Deliberate Product Safety Cap (`W ≤ 3`) &amp; Dual Modes**: For Docker security isolation and host fairness, **MioAgent Demo caps each user container at `3` concurrent windows** (`1` for guests, `3` for logged-in accounts) — a deliberate policy cap rather than a container ceiling — while offering two modes via `--profile-directory` inside that single container (plus zero in-memory log retention and a 10-minute idle reaper):
  - **Stay Signed In (`Default` profile)**: Separate windows and tabs per conversation while sharing login state (`~242 MB` measured at `W = 3`), ideal for everyday browsing without re-authenticating.
  - **Isolated Per-Chat (`Iso_<n>` profile)**: Dedicated cookies, storage, and login state per conversation, wiped on close (`323 MB` measured at `W = 3`), ideal for multi-account workflows or privacy tasks without spawning extra Docker containers.

![Single-User Cloud Chrome Memory Curve — Windows W from 0 to 20](docs/v4-bench-browser.svg)

| Single-User Windows `W` | Separate `--user-data-dir` (Measured `anon`) | Single Container Multi-Window (Measured `anon`) | Ratio / Savings |
| :--- | :--- | :--- | :--- |
| **`W = 1`** | `147.0 MB` (11 procs) | `150.1 MB` (11 procs) | `1.0×` |
| **`W = 3` (Product Safety Cap)** | `514.5 MB` (39 procs) | Shared **`~242 MB`** / Isolated **`323 MB`** | **`2.1×`** *(−37% even isolated)* |
| **`W = 10`** | `1,607.6 MB` (127 procs) | **`508.1 MB`** (22 procs) | **`3.2×`** |
| **`W = 20` (Stress Test)** | **`3,065.0 MB`** (242 procs; `~3.40 GB` w/ 20c) | **`805.2 MB`** (31 procs, 1 container) | **`3.8×` (−2.26 GB / −73.7%)** |

---

## 🏗️ Architecture &amp; Deployment

![MioAgent Demo — Distributed DeepSeek Harness Cloud Architecture](docs/v4-architecture.svg)

### Quick Start (Single-Host Demo)

#### Prerequisites

- **Node.js `>= 22.18.0`** *(v24 recommended)*
- **DeepSeek Harness runtime** under `dsh-standalone/` *(see [`dsh-standalone/README.md`](dsh-standalone/README.md))*
- **Docker** *(optional — needed only for the Cloud Real-Chrome Sandbox and offline Script Sandbox)*

#### 1. Clone &amp; install

```bash
git clone https://github.com/cheesesnowleopard-create/mioagent-demo.git
cd mioagent-demo
npm install
```

#### 2. Configure upstream model gateway

```bash
cp dsh-standalone/config/model.env.example dsh-standalone/config/model.env
```

Edit `dsh-standalone/config/model.env`:

```env
DEEPSEEK_API_KEY=<your-api-key>
DEEPSEEK_BASE_URL=<your-openai-compatible-base-url>
MIRROR_DEFAULT_MODEL=deepseek-v4.1-flash
```

#### 3. Build optional sandbox images

```bash
# Cloud Real-Chrome desktop image (requires base image dockerdemo/chrome-node:latest)
docker build -t dockerdemo/chrome-desktop:latest -f Dockerfile.chrome-desktop .

# Offline script sandbox image
docker build -t dockerdemo/mio-script-sandbox:latest -f Dockerfile.script-sandbox .
```

#### 4. Launch services

```bash
# (Optional) Start Cloud Real-Chrome Sandbox service on port 8902
npm run start:sandbox-browser

# Start MioAgent Demo server on port 8790 (2 warm DeepSeek Harness workers)
MIO_DSH_POOL_SIZE=2 npm run start:node
```

Visit **`http://127.0.0.1:8790`**. The main server warms DSH workers on listen without sending model requests. Use `/livez` for HTTP liveness. `/readyz`, `/healthz` and `/api/mirror/health` return 200 when at least one worker is ready, or 503 while none are ready or the server is draining. Readiness does not validate upstream credentials or quota. Failed or rotated workers are replaced automatically, with backoff on failures. The sandbox browser still uses `/healthz`.

Start with two workers and tune for available memory, concurrency, and measured latency. With multiple warm workers, runtime upgrades replace one worker at a time. If a replacement fails to become ready, the remaining workers keep serving the previous version. A pool of one is an option for resource-constrained deployments, but it has no standby and may briefly report not ready during a switch.

### Distributed &amp; Custom Deployment

| Deployment Profile | File | When to Use |
| :--- | :--- | :--- |
| **Single-Host Demo** | [`boot.mjs`](boot.mjs) + `npm run start:sandbox-browser` | Local evaluation, personal cloud server, live reference demo |
| **Single-Server Docker** | [`deploy/docker-compose.core.yml`](deploy/docker-compose.core.yml) | Team server with SQLite + Docker sandboxes |
| **Multi-Node Distributed** | [`deploy/docker-compose.enterprise.yml`](deploy/docker-compose.enterprise.yml) | High-concurrency production: Nginx gateway, multiple control-plane nodes (`brain-a` / `brain-b`), PostgreSQL, Redis, MinIO, standalone MCP &amp; sandbox services |

<details>
<summary><b>Environment Variables, Upgrades &amp; Testing</b></summary>
<br />

| Variable | Description | Default |
| :--- | :--- | :--- |
| `DEEPSEEK_API_KEY` | Upstream model API key | — |
| `DEEPSEEK_BASE_URL` | Upstream OpenAI-compatible base URL | `https://api.deepseek.com/v1` |
| `MIRROR_DEFAULT_MODEL` | Default model ID | `deepseek-v4.1-flash` |
| `MIRROR_HOST` / `MIRROR_PORT` | Bind host &amp; port for `boot.mjs` | `127.0.0.1` / `8790` |
| `MIRROR_DATA_DIR` | SQLite &amp; workspace storage directory | `./.mio-node-data` |
| `MIO_DSH_POOL_SIZE` | Warm DeepSeek Harness workers on the single-host server (`1–8`, independent of CPU count) | `2` |
| `SANDBOX_BROWSER_URL` | Cloud Chrome Sandbox service URL | `http://127.0.0.1:8902` |
| `MIO_COMPACT_THRESHOLD_RATIO` | Automatic compaction threshold ratio | `0.14` |
| `MIO_COMPACT_RETAIN_TOKENS` | Tokens retained on automatic compaction | `16384` |

```bash
# Upgrade upstream DeepSeek Harness runtime without patching
node dsh-standalone/scripts/update-dsh.mjs

# Architecture, security invariants, 1,000-tenant stress test & live pool smoke test
npm run test:v4:arch

# End-to-end test suite
npm run test:v4
```

</details>

## 📂 Repository Structure &amp; Framework Overview

Key directories committed to GitHub and their responsibilities:

```text
mioagent-demo/
├── apps/mio-node/             # v4 Node.js control plane (auth, quotas, message tree, choice cards; entry: boot.mjs)
├── packages/
│   ├── l1_dsh_engine/bridges/ # L1 DeepSeek Harness bridge & 13 in-process tool plugins
│   ├── l1-dsh-pool/           # L1 shared warm-pool scheduler & graceful rotation
│   ├── l2-kernel/             # L2 control-plane orchestration & contracts
│   ├── l3-enterprise/         # L3 enterprise governance & multi-node extensions
│   ├── adapters-local/        # Single-host local adapters (SQLite, etc.)
│   ├── adapters-cloud/        # Distributed cloud adapters (PostgreSQL / Redis / MinIO)
│   └── shared-protocol/       # Shared cross-service protocol & type definitions
├── services/
│   ├── sandbox-browser/       # Real-Chrome desktop container manager & X11 streaming service (:8902)
│   ├── sandbox-script/        # Offline script sandbox execution service (--network=none)
│   └── mcp-gateway/           # Centralized remote Model Context Protocol gateway & AES-256-GCM injection
├── web/                       # Zero-build frontend workbench (chat, formulas, live browser, choice cards)
├── dsh-standalone/            # Unmodified DeepSeek Harness wrapper, config templates & update-dsh.mjs
├── deploy/                    # docker-compose.core.yml & docker-compose.enterprise.yml manifests
├── tests/v4/                  # Architecture invariants, 1,000-tenant stress test & E2E tests
├── docs/                      # 4 v4 architecture/curve SVGs & 3 live UI screenshots
├── boot.mjs                   # Single-host startup entrypoint
└── Dockerfile.{node-only,chrome-desktop,script-sandbox}
```

> Runtime secrets, local data, and upstream binaries (`model.env`, `.mcp_master.key`, `.mio-node-data/`, `*.sqlite*`, `dsh-standalone/.dsh-runtimes/`) are excluded via [`.gitignore`](.gitignore) and never pushed to GitHub.

## 🔗 Open-Source Projects &amp; Links

| Project | Role |
| :--- | :--- |
| **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** | Core agent harness runtime (`dsh-standalone/`, unmodified upstream) |
| **[Playwright](https://github.com/microsoft/playwright)** | Uses `playwright-core` as a Chrome DevTools Protocol client (`connectOverCDP`) to attach to desktop Chrome for cross-iframe accessibility tree interaction |
| **[Model Context Protocol (MCP)](https://modelcontextprotocol.io/)** ([GitHub](https://github.com/modelcontextprotocol)) | Standardized connector and tool-calling protocol |
| **[Node.js](https://nodejs.org/)** | Server runtime and built-in `node:sqlite` storage |
