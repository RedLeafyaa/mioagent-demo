# MioAgent

A modular **4-Layer Python AI Agent Runtime & Multi-Tenant Workbench** featuring true token-by-token streaming, model thinking-capability adaptation, live CDP browser sandbox screencasting, zero-approval empty-sandbox web fetching (`sys__curl`), IP-isolated accountless access, and a trilingual (`zh-TW` / `zh-CN` / `en`) editorial web UI.

## Architecture (L1–L4)

![MioAgent 4-Layer Architecture](docs/architecture.svg)

| Layer | Directory | Responsibility |
| :--- | :--- | :--- |
| **L1 — DSH Engine** | `packages/l1_dsh_engine/` | Encapsulates the upgradable DeepSeek Harness (DSH) CLI runtime, environment loading, and isolated task execution. |
| **L2 — Agent Kernel** | `packages/l2_agent_kernel/` | Portable, UI-free, billing-agnostic multi-tenant FastAPI kernel: token streaming, 4-mode thinking matrix (`always_on`, `toggleable`, `effort`, `none`), two-tier MCP projector (AES-256-GCM encrypted user HTTP/HTTPS MCP + built-in `sys__curl`), native Python CDP screencast browser sandbox, unified multi-turn `conversations` memory, and raw token usage telemetry. |
| **L3 — Demo Shell** | `apps/mio_demo/server/` | Pluggable customer-facing business shell (`PersonaPlugin`, `UserMcpPlugin`, `WorkspacePlugin`, billing/quota): bilingual SOUL & memory injection, auth/guest sessions, DeepSeek-equivalent billing/quota persistence (local storage in Demo or MongoDB in host apps), preferences sync, goals, schedules, library, and uploads. |
| **L4 — Editorial UI** | `web/` | Warm Paper (Light) × Softened Nocturne (Dark) web workbench with automatic browser-language detection, trilingual Auth Gate, Claude-style circular quota ring, live browser takeover canvas, and command palette (`⌘K`). |

### Request & Memory Linkage Flow

![MioAgent Request & Memory Flow](docs/request-flow.svg)

See [`docs/LAYER-CONTRACTS.md`](docs/LAYER-CONTRACTS.md) for layer boundaries and interface contracts.

## Quick Start

### 1. Prerequisites
- Python **3.11+** (tested on Python 3.14)
- Optional: Google Chrome / Chromium for the live CDP browser sandbox (`MIRROR_CHROME_BIN` or standard `/usr/bin/google-chrome`)
- Optional: Node.js + DSH runtime under `dsh-standalone/` for full L1 tool-calling mode

### 2. Install Dependencies
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### 3. Configure Upstream Model
Copy the example environment file and fill in your OpenAI-compatible API key and base URL:
```bash
cp dsh-standalone/config/model.env.example dsh-standalone/config/model.env
# Edit dsh-standalone/config/model.env with DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL
```

### 4. Launch
```bash
# Full stack (L4 Web UI + L3 Demo Shell + L2 Kernel + L1 Engine)
python boot.py --layer=l4 --port=8791

# Headless L3 API only (no Web UI)
python boot.py --layer=l3 --port=8791

# Pure L2 portable kernel only
python boot.py --layer=l2 --port=8791
```

Open `http://127.0.0.1:8791` in your browser.
- Toggle built-in `sys__curl` off for browser-sandbox testing via `--disable-curl-mcp` or `MIO_ENABLE_CURL_MCP=0`.

## Running Tests

```bash
# 1. 4-layer architecture, thinking matrix, MCP security, streaming & CDP browser sandbox
.venv/bin/python tests/test_py_4layer.py

# 2. Live multi-site connectivity & L1 DSH tool execution
.venv/bin/python tests/test_connectivity_and_dsh_call.py

# 3. Real Headless Chrome end-to-end UI test (auto-i18n, Auth Gate, logout reset, prefs sync, live chat, quota ring)
.venv/bin/python tests/test_browser_ui_e2e.py
```

## Security Highlights
- **Multi-Tenant Isolation**: Server-verified session tokens (`scrypt` salted password hashes for accounts; IP-hash isolation for accountless mode) prevent `X-User-Id` header spoofing.
- **Two-Tier MCP Projection**: User MCP servers are restricted to remote `http(s)` with SSRF checks and AES-256-GCM encrypted credentials (`0600` auto-generated `.mcp_master.key`).
- **Resident Empty-Sandbox `sys__curl`**: Zero-approval web fetcher runs in an isolated empty directory with per-hop redirect SSRF protection and zero access to user uploads.
- **No Secrets in Git**: `.env`, `model.env`, `.mcp_master.key`, `.data-py/`, `.venv/`, and `old/` are all excluded via `.gitignore`.
