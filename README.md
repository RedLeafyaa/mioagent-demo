<div align="center">

<img src="web/assets/mio-avatar.svg" width="76" height="76" alt="MioAgent" />

# MioAgent

**An open-source AI Agent workbench with live cloud browsers, isolated code sandboxes, parallel subagents, and multi-model reasoning.**

[![Live Demo](https://img.shields.io/badge/Live%20Demo-agentdemo.mioai.cloud-c25d3a?style=flat-square)](https://agentdemo.mioai.cloud/)
[![Node.js](https://img.shields.io/badge/Node.js-22.18%2B%20%7C%20v24-3c873a?style=flat-square)](#quick-start)
[![Zero Python](https://img.shields.io/badge/Runtime-Pure%20Node.js-1f7a5c?style=flat-square)](#architecture)
[![DSH Powered](https://img.shields.io/badge/Engine-DeepSeek%20Harness-2d5a7b?style=flat-square)](#architecture)

[Live Demo](https://agentdemo.mioai.cloud/) · [Features](#-features) · [Quick Start](#-quick-start) · [Architecture](#-architecture) · [Roadmap](#-roadmap)

**English** | [简体中文](README-CN.md)

</div>

---

<p align="center">
  <img src="docs/assets/preview-workbench-light.png" alt="MioAgent Warm Paper Workbench" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/preview-workbench-dark.png" alt="Softened Nocturne Dark Mode" width="100%" />
      <br /><sub><b>Softened Nocturne Dark Mode</b> · Offline KaTeX &amp; rich Markdown</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/preview-choice-card.png" alt="Persistent Interactive Choice Cards" width="100%" />
      <br /><sub><b>Interactive Choice Cards</b> · Saved to DB, survive reloads &amp; restarts</sub>
    </td>
  </tr>
</table>

---

## What is MioAgent?

MioAgent is a self-hostable, multi-tenant AI Agent workbench built purely on Node.js. It pairs deep-reasoning models with real interactive tools — a live cloud Chrome browser, an offline Docker code sandbox, encrypted private MCP connectors, and background subagents — inside a calm, distraction-free editorial interface.

No Python virtual environment required. No sprawling microservices needed to get started. One command brings up the entire workbench with warm-pooled **DeepSeek Harness (DSH)** workers.

## ✨ Features

- **🧠 Multi-Model & Always-On Reasoning**
  Switch between `DeepSeek-V4.1-Flash`, `Kimi-K3.2-Flash`, `MiniMax-M4`, or any OpenAI-compatible gateway — even mid-conversation, with automatic context continuity and high KV-Cache hit rates.
- **🌐 Live Cloud Browser Sandbox**
  Launch real Chrome sessions with live X11 desktop streaming and one-click human takeover. A single container supports up to 3 isolated profiles (*shared login* or *clean per-chat profile*), with automatic payment-page protection and one-click window recovery.
- **🧪 Offline Script Sandbox**
  Execute Python 3, Node.js, and Bash scripts inside network-disabled (`--network=none`) Docker containers with live streaming terminal output and mandatory human approval.
- **🤝 Parallel Subagents**
  Delegate multi-step research to concurrent background subagents that can consult the main agent mid-task when blocked or ambiguous, then deliver structured summaries automatically.
- **🗳️ Persistent Choice Cards & Branching**
  Built-in interactive option cards are saved directly to SQLite with zero waiting threads — answer immediately, after a refresh, or the next day. Includes zero-copy conversation branching and `/compact` context compression.
- **📚 Complete Personal Workspace**
  Workspace Docs, 24h Temp & Long-Term Library, Quick Notes, Long-Term Memory, Custom Personas, Goals, Scheduled Tasks, and encrypted remote MCP connectors — with built-in trilingual UI (`en` / `zh-CN` / `zh-TW`) and offline KaTeX math.

## 🚀 Quick Start

### Prerequisites

- **Node.js `>= 22.18.0`** *(v24 recommended for native TypeScript execution)*
- **DSH runtime** under `dsh-standalone/` *(see [`dsh-standalone/README.md`](dsh-standalone/README.md))*
- **Docker** *(optional — required only for the Cloud Browser and Script sandboxes)*

### 1. Clone & install

```bash
git clone https://github.com/cheesesnowleopard-create/mioagent-demo.git
cd mioagent-demo
npm install
```

### 2. Configure your model gateway

```bash
cp dsh-standalone/config/model.env.example dsh-standalone/config/model.env
```

Edit `dsh-standalone/config/model.env` with any OpenAI-compatible provider:

```env
DEEPSEEK_API_KEY=<your-api-key>
DEEPSEEK_BASE_URL=<your-openai-compatible-base-url>
MIRROR_DEFAULT_MODEL=deepseek-v4.1-flash
```

### 3. Start MioAgent

```bash
# (Optional) Start the Cloud Chrome Sandbox service (port 8902)
npm run start:sandbox-browser

# Start MioAgent v4 (port 8790, 2 warm DSH workers)
MIO_DSH_POOL_SIZE=2 npm run start:node
```

Open **`http://127.0.0.1:8790`** in your browser. Health endpoints are exposed at `/healthz` on both `8790` and `8902`.

## 🏗️ Architecture

MioAgent keeps its core clean and upgrade-friendly: a single Node.js control plane manages auth, quotas, SQLite state, MCP credentials, and sandbox lifecycle, while a persistent DSH worker pool runs agent loops with zero-stdio in-process tools. The upstream `dsh-standalone/` runtime is never patched.

![MioAgent v4 Architecture](docs/v4-architecture.svg)

<details>
<summary><b>Deep Dive: KV-Cache Prompt Layering &amp; Stateless Flows</b></summary>
<br />

![KV-Cache Prompt Layering and Stateless Flows](docs/v4-prompt-and-flows.svg)

- **Shared static prefix**: DSH assembles `harness:identity` (`-1000`), `deployment:persona-prefix` (`0`, interpolating `{{model}}`), and a compact `mio:runtime-prefix` (`150`) ahead of the 13 in-process tool schemas — keeping same-model multi-tenant prefixes byte-identical.
- **Append-only deltas**: User persona, skills, memory, and MCP catalogs freeze once per session; subsequent turns append compact deltas and native `model-selection` notices on model switches.
- **Zero-wait choice cards**: Interactive choice cards live in SQLite (`pending → answered | skipped | dismissed`, `409` on duplicate submit). Submitting sends the choice as the next turn to any available worker.
- **Strict fork isolation**: Branching a conversation never reuses parent subagents.

</details>

<details>
<summary><b>Project Structure, Environment Variables &amp; Operations</b></summary>
<br />

#### Repository Layout

| Path | Role |
| :--- | :--- |
| [`boot.mjs`](boot.mjs) | Unified pure-Node.js entrypoint (port `8790`) |
| [`apps/mio-node/src/`](apps/mio-node/src/) | Control plane, DSH pool wrapper, SQLite store, MCP gateway, subagent orchestrator, and plugins |
| [`packages/l1_dsh_engine/bridges/`](packages/l1_dsh_engine/bridges/) | DSH warm-pool bridge, in-process tool plugin, and shared system prompt |
| [`services/sandbox-browser/`](services/sandbox-browser/) | Multi-profile Cloud Chrome desktop & CDP service (port `8902`) |
| [`web/`](web/) | Editorial frontend (Warm Paper × Nocturne, offline KaTeX) |
| [`dsh-standalone/`](dsh-standalone/) | Upgradable DSH runtime config templates & updater scripts |
| [`tests/v4/`](tests/v4/) | Architecture, concurrency stress, and E2E test suites |

#### Common Environment Variables

| Variable | Description | Default |
| :--- | :--- | :--- |
| `DEEPSEEK_API_KEY` | Upstream model API key | — |
| `DEEPSEEK_BASE_URL` | Upstream OpenAI-compatible base URL | `https://api.deepseek.com/v1` |
| `MIRROR_DEFAULT_MODEL` | Default model ID (`deepseek-v4.1-flash`, `kimi-k3.2-flash`, `minimax-m4`) | `deepseek-v4.1-flash` |
| `MIRROR_HOST` / `MIRROR_PORT` | Server bind address & port | `127.0.0.1` / `8790` |
| `MIRROR_DATA_DIR` | SQLite & workspace directory | `./.mio-node-data` |
| `MIO_DSH_POOL_SIZE` | Persistent warm DSH worker count | `1` *(recommend `>= 2`)* |
| `SANDBOX_BROWSER_URL` | Cloud Chrome sandbox service URL | `http://127.0.0.1:8902` |
| `MIO_COMPACT_THRESHOLD_RATIO` | Auto-compaction threshold ratio | `0.14` |
| `MIO_COMPACT_RETAIN_TOKENS` | Tokens retained on auto-compaction | `16384` |

#### Optional Sandbox Images

```bash
docker build -t dockerdemo/chrome-desktop:latest -f examples/python-sandbox-images/chrome-desktop.Dockerfile .
docker build -t dockerdemo/mio-script-sandbox:latest -f Dockerfile.script-sandbox .
```

#### Upgrade DSH &amp; Run Tests

```bash
# Upgrade DSH runtime cleanly (no patches required)
node dsh-standalone/scripts/update-dsh.mjs

# Architecture, security invariants, 1,000-tenant stress test & live DSH smoke test
npm run test:v4:arch

# End-to-end v4 test suite
npm run test:v4
```

</details>

## 🔒 Security by Design

- **Verified tenant isolation**: Gateway-signed HMAC capability tokens authorize internal tool calls; user text claims and spoofed catalog tags are never trusted.
- **Human-in-the-loop sandboxes**: Browser launches and offline script runs always require explicit user approval (`RL-01`); system connectors remain permanently read-only (`RL-03`).
- **Safe web &amp; MCP access**: `curl_fetch` and remote MCP connectors enforce SSRF checks with DNS pinning, and tenant MCP credentials are encrypted at rest with AES-256-GCM.
- **Clean secret hygiene**: Keys, databases, and runtime state (`.env`, `model.env`, `.mcp_master.key`, `.mio-node-data/`, `*.sqlite*`) are excluded by [`.gitignore`](.gitignore).

## 🗺️ Roadmap

- [x] Pure Node.js v4 runtime with warm DSH worker pool & zero-stdio in-process tools
- [x] Single-container multi-profile Cloud Chrome sandbox with live takeover & recovery
- [x] Native `{{model}}` prompt layering, mid-session `model-selection`, and offline KaTeX
- [x] Parallel subagents with real-time bidirectional consultation (`ask_parent` / `reply_subagent`)
- [x] DB-persisted zero-wait interactive choice cards & daily token quotas (10M guest / 30M account)
- [ ] Multi-agent group chat workspace with shared Kanban board & instant inter-agent messaging
- [ ] Production PostgreSQL & Redis adapters for horizontal multi-node deployments
- [ ] Extensible plugin & tool-pack marketplace

## 🤝 Contributing &amp; Acknowledgments

Issues, PRs, and feedback are warmly welcome. Deep-dive docs live in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/LAYER-CONTRACTS.md`](docs/LAYER-CONTRACTS.md).

Built on the shoulders of **DeepSeek Harness (DSH)**, **Playwright**, and **KaTeX**.
