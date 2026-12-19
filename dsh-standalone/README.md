# dsh-standalone

`dsh-standalone` is the isolated DeepSeek Harness (DSH) runtime and the loopback
orchestration bridge for the `dockerdemo` project.

- **Independent DSH Web** — `http://127.0.0.1:13080`, started by
  `scripts/start-dsh.sh`.
- **Bridge** — `http://127.0.0.1:18791`, started by
  `scripts/start-bridge.sh` or `node bridge/bridge.js`.
- **Mirror gateway** — `http://127.0.0.1:8790`, owned by another component.
  The bridge never serves `web/` and the gateway never creates Chrome containers.
- **Cloned Chrome CDP ports** — `127.0.0.1:19222–19299` only, allocated by the
  bridge. CDP is never published on a public interface.

> **Current environment fact: Docker is not installed in this WSL.**
> Preview mode is the only mode verified end to end. The Docker code paths are
> implemented and fail truthfully when Docker/image/CDP is missing, but they
> must be marked **待 Docker 启用后验证** until a real Docker daemon and the
> `dockerdemo/chrome-node:latest` image exist. Preview mode never produces live
> fares, room availability, ticket availability or any other real website data.

---

## 1. Isolation and fixed environment

The frozen environment (see `../CONTRACTS.md`) is:

```sh
export DSH_HOME=/home/aoi/bishe/dockerdemo/dsh-standalone/.dsh-home
export DSH_TELEMETRY_MODE=DISABLED
export npm_config_cache=/home/aoi/bishe/dockerdemo/dsh-standalone/.npm-cache
```

Every entry script (`scripts/install-dsh.sh`, `scripts/start-dsh.sh`,
`scripts/start-bridge.sh`) forces these exports at the top before any `dsh`,
`npm` or bridge command. They source the shared Pre-flight Guard
(`scripts/preflight-guard.sh`) which refuses to run when:

- the script is not in the frozen workspace `/home/aoi/bishe/dockerdemo`;
- `DSH_HOME` is not exactly the workspace `.dsh-home`;
- `npm_config_cache` is not exactly the workspace `.npm-cache`;
- `DSH_HOME` resolves outside the workspace, equals `HOME`, or resolves to the
  host DSH config directory (`~/.dsh`);
- any write target (runtime/logs) resolves outside the workspace;
- `DSH_TELEMETRY_MODE` is not `DISABLED`.

The scripts do not read the host DSH configuration directory and do not use the
host npm configuration files. Install-time npm is pointed at two empty npmrc
files inside the workspace `.npm-cache`, and at a workspace-only prefix.

Model credentials live only in `config/model.env` (mode 600, ignored by
`config/.gitignore`). `start-dsh.sh` loads that file into the child process
environment without printing the values; `config/model.env.example` is the safe
placeholder. The home-level model patch is the isolated
`.dsh-home/cordis.patch.yml`, initialized from
`config/cordis.patch.example.yml` when missing. No host DSH config is touched.

Runtime-only directories (not source):

| Path | Purpose |
|---|---|
| `dsh-standalone/.dsh-home` | isolated `DSH_HOME` (first `dsh web` run initializes the web profile here) |
| `dsh-standalone/.npm-cache` | isolated npm cache and empty npmrc files |
| `dsh-standalone/.dsh-runtime` | legacy workspace-only npm prefix for `@deepseek-ai/dsh` (kept as fallback) |
| `dsh-standalone/.dsh-runtimes` | versioned npm prefixes (`<version>/node_modules/.bin/dsh`) written by `update-dsh.mjs` |
| `dsh-standalone/.dsh-runtime.json` | active runtime pointer (`current` / `previous` / `updatedAt` / `bin`) |
| `dsh-standalone/logs` | `dsh-web.log` (mode 600, contains the one-time auth URL) |

No source file is written outside the C-agent paths
(`dsh-standalone/scripts/*`, `dsh-standalone/config/*`,
`dsh-standalone/bridge/*`, `dsh-standalone/README.md`).

### Why the local `@deepseek-ai/dsh` CLI is used

The `dsh` found on `PATH` in this WSL is a desktop-channel helper script: it can
talk to the host DSH desktop, but it has no `web` command. Both install and
start scripts probe `dsh web --help` (with the isolated environment) and only
accept a binary that really supports `web`. When the helper is the only
candidate, `install-dsh.sh` installs the official `@deepseek-ai/dsh` CLI into
the workspace-only `.dsh-runtime` prefix with the workspace-only cache. No
global installation and no `sudo` are used.

---

## 2. Ports and component boundaries

| Address | Component | Notes |
|---|---|---|
| `127.0.0.1:13080` | independent `dsh web` | `--port 13080 --host 127.0.0.1 --no-open`; HTTP 401 on `/` without the one-time token |
| `127.0.0.1:18791` | `dsh-standalone/bridge` | leases, container/CDP lifecycle, probes, control, Sentinel, events |
| `127.0.0.1:8790` | `mirror-gateway` (B) | serves `web/`, `/api/mirror/*`, `/api/cases`, `/ws/mirror/:sessionId` |
| `127.0.0.1:19222–19299` | dynamic cloned Chrome CDP | internal loopback only; one port per task lease |

Boundaries:

- **Gateway (8790)**: browser-facing REST/WebSocket, HMAC tokens, screencast
  binary framing, UI, session registry. It may use the bridge for leases,
  control, approvals and events, or create its own container-manager sessions
  and register them with the bridge as *external* leases.
- **Bridge (18791)**: task/lease state, one cloned container per bridge-managed
  task, loopback CDP probes, input/navigation forwarding, checkpoint recovery,
  agent/human control, Sentinel approvals, event fan-out. It does **not** serve
  the Web UI, does not issue gateway tokens, and does not proxy screencast
  frames; it exposes the page WebSocket URL so the gateway can own screencast.
- **Independent DSH Web (13080)**: a separate DSH UI/agent runtime. It is not
  the mirror gateway and is not embedded in the web app. Conversations use the
  credential loaded from `config/model.env`; startup and HTTP probes do not
  need the model key.
- **Chrome image**: `dockerdemo/chrome-node:latest`, built by the Docker agent
  (A). The bridge does not build images. If the image is missing, Docker task
  creation returns `503 CHROME_IMAGE_UNAVAILABLE`.

---

## 3. Install the isolated DSH CLI

```sh
cd /home/aoi/bishe/dockerdemo/dsh-standalone
./scripts/install-dsh.sh --mode preview
```

Resolution order:

1. `DSH_BIN` if set and it supports `dsh web --help`;
2. `dsh-standalone/.dsh-runtime/node_modules/.bin/dsh` if present and working;
3. `dsh` on `PATH`, but only if it supports `dsh web --help`;
4. otherwise a workspace-local npm install of
   `@deepseek-ai/dsh@0.3.0-rc.3` (override with `DSH_NPM_SPEC`; only the
   `@deepseek-ai/dsh` package is accepted) into `.dsh-runtime`:

```sh
npm install --prefix .dsh-runtime --cache .npm-cache \
  --no-audit --no-fund --ignore-scripts --save-exact \
  @deepseek-ai/dsh@0.3.0-rc.3
```

- `npm_config_prefix`, `npm_config_userconfig`, `npm_config_globalconfig`,
  `npm_config_cache` and their uppercase variants are all forced to workspace
  paths. No global install.
- `--ignore-scripts` is used. The installed CLI is verified with
  `dsh web --help` before the script reports success.
- Node.js 24.x is recommended; `@deepseek-ai/dsh@0.3.0-rc.3` declares
  `node: ^24.22.3 || >=26.13.1`.
- First install needs network access to the npm registry; later runs reuse the
  local `.dsh-runtime` and `.npm-cache`.
- `--mode` is a hint for the next step. Installation does not require Docker.
  `--mode docker` only warns when Docker is unavailable.

`DSH_BIN` is optional. If set, the start script uses it too. The host desktop
helper is never treated as a standalone DSH runtime.

---

## 3.1 Update the isolated DSH CLI (更新 DSH, v72-dshupgrade)

The community package `@deepseek-ai/dsh` is installed as-is. **No file inside
`node_modules/@deepseek-ai/dsh` is patched or forked**; an upgrade is a clean
npm install into a new prefix. The gateway resolves the DSH executable at every
spawn, so a pointer switch applies to the next task without restarting
`mirror-gateway`.

Each version gets its own workspace-local prefix:

```text
dsh-standalone/.dsh-runtimes/<version>/node_modules/.bin/dsh
```

The active version is selected by the pointer file
`dsh-standalone/.dsh-runtime.json`:

```json
{
  "current": "0.3.0-rc.4",
  "previous": "0.3.0-rc.3",
  "updatedAt": "2026-12-19T11:09:44.054Z",
  "bin": "dsh-standalone/.dsh-runtimes/0.3.0-rc.4/node_modules/.bin/dsh"
}
```

Commands (run from the repository root; no global install):

```sh
# current version + registry latest + current-runtime compatibility (default)
node dsh-standalone/scripts/update-dsh.mjs --check

# installed versions + current (offline)
node dsh-standalone/scripts/update-dsh.mjs --list

# install a specific version, preflight it, then switch the pointer
node dsh-standalone/scripts/update-dsh.mjs --to 0.3.0-rc.4

# resolve the registry latest, install it and switch
node dsh-standalone/scripts/update-dsh.mjs --latest

# switch back to the recorded previous version (offline; legacy is allowed)
node dsh-standalone/scripts/update-dsh.mjs --rollback
```

What the updater guarantees:

- npm uses only the workspace cache (`dsh-standalone/.npm-cache`) and the
  version prefix; `npm_config_userconfig` / `npm_config_globalconfig` point at
  empty workspace files. There is no global install and no host npm config read.
  Read-only registry lookups (`--check` / `--latest` version discovery) use an
  ephemeral cache under the OS temp dir, so `--check` writes nothing in the
  workspace.
- Installation goes into `.dsh-runtimes/.tmp-<version>-*` first. The version
  directory is renamed into place only after `dsh --version` confirms the target
  version. The pointer is written with tmp + fsync + rename only after every
  check passed. Any failure leaves the pointer byte-for-byte unchanged and
  removes the temp directory.
- **Compatibility preflight** before a switch (also run by `--check` against the
  active runtime and by `--rollback` against the target):

  | command | required flags |
  |---|---|
  | `dsh --version` | output contains the target version |
  | `dsh --help` | `--profile`, `--patch`, `--version` |
  | `dsh --profile headless --help` | `--json`, `--session-id`, `--permission-mode`, `--approval-policy`, `--add-dir` |
  | `dsh web --help` | `--port`, `--host`, `--no-open` |

  The preflight uses a throwaway `DSH_HOME` under the OS temp dir, so it never
  reads or writes the real `.dsh-home`. If any command fails or any flag is
  missing, the switch is refused with the exact diff (for example
  `dsh --profile headless --help: 缺少 --json`). A version directory created by
  this run is removed again; the pointer is never touched.
- Resolution order in `mirror-gateway/dsh-runtime.js`:
  `MIRROR_DSH_BIN` -> pointer `current` -> legacy
  `dsh-standalone/.dsh-runtime/node_modules/.bin/dsh`. A pointer whose binary is
  missing falls back to legacy and logs a warning. `MIRROR_DSH_BIN` wins over
  the pointer even when it points at a missing file.
- `DSH_HOME` is not migrated or rewritten: sessions and user data stay in
  `dsh-standalone/.dsh-home`. Upgrading only changes the executable.
- Offline: `--list` and `--rollback` need no network. `--check` / `--latest`
  need the npm registry and print a clear error without changing anything when
  it is unreachable. `--to <version>` needs the registry unless that version
  directory already exists (then it only re-runs the preflight and switches).
- `GET /api/mirror/health` reports `dshVersion` and
  `dshRuntime: { bin, source }`; the gateway logs one `[dsh] runtime` line at
  startup. The version is cached per resolved binary; health does not spawn
  `dsh --version` on every request.
- Environment overrides: `MIRROR_DSH_RUNTIME_DIR` (default
  `dsh-standalone/.dsh-runtimes`), `MIRROR_DSH_RUNTIME_POINTER` (default
  `dsh-standalone/.dsh-runtime.json`). `MIRROR_ROOT` moves the workspace root
  used by the updater.
- The old `dsh-standalone/.dsh-runtime` prefix is never deleted by the updater;
  it remains the legacy fallback. `scripts/install-dsh.sh` still installs that
  legacy prefix for a fresh workspace. `scripts/start-dsh.sh` (independent
  `dsh web`) still reads the legacy prefix; the versioned pointer is used by the
  embedded gateway runtime.

### Upgrade runbook (社区版发布新版本时)

1. Read the upstream release notes for `@deepseek-ai/dsh` (GitHub
   `@deepseek-ai/dsh`) and check the interface surface below for breaking
   changes.
2. Run `node dsh-standalone/scripts/update-dsh.mjs --latest` (or `--to <version>`
   for a pinned release). The command installs into
   `.dsh-runtimes/<version>/`, runs the compatibility preflight, and only then
   switches the pointer. If the preflight fails, the pointer is unchanged and
   the missing flags are printed.
3. Run a real smoke task, for example:

   ```sh
   MIRROR_SERVE_WEB=0 MIRROR_PORT=8791 node mirror-gateway/kernel.js
   # in another shell, POST a small task through /api/mirror/* or run
   # runAgentTask({ prompt: '只回复 OK' }) with a temporary MIRROR_DSH_HOME
   ```

   A successful task ends with `finalText: "OK"` and `ok: true`.
4. If the smoke task or the preflight fails, run
   `node dsh-standalone/scripts/update-dsh.mjs --rollback`. The pointer goes
   back to the recorded `previous` version (the legacy prefix is accepted when
   its version matches) and the pointer is only written after the target's
   preflight passes.
5. If an upstream change is intentional, adapt our side (see below) and then
   upgrade. Do not patch files inside `node_modules/@deepseek-ai/dsh`.

### Interface surface we depend on (当前支持 0.3.0-rc.3 / 0.3.0-rc.4)

Only public CLI output, file layout and the MCP stdio protocol are used. The
following is the complete list of coupling points; an upstream change here
needs an adapter on our side, not a fork of DSH.

| Surface | What we rely on | Where to adapt if upstream changes |
|---|---|---|
| Launcher flags | `--profile <name>`, `--patch <path>` (repeatable), `--version` / `-V` | `mirror-gateway/agent-core/agent-runner.js` args; `COMPATIBILITY_GROUPS` in `update-dsh.mjs` |
| Headless profile flags | `--json`, `--session-id <id>`, `--permission-mode <preset>`, `--approval-policy <ask\|never>`, `--add-dir <path>` (repeatable), `-` reads stdin | same as above; preflight list |
| Headless I/O | one-shot task from stdin; final text on stdout, diagnostics on stderr; `--json` emits NDJSON events on stdout | `agent-runner.js` spawn/stdin/exit handling; `agent-core/event-stream.js` |
| `--json` NDJSON events | event types `session`, `text`, `thinking`, `tool_call`, `tool_result`, `status` (`phase` includes `turn_start` / `step_start` / `step_end` / `turn_end`), `final` (`reason.kind`), `error`; fields such as `sessionId`, `text`, `tool`, `input`, `result`, `status`, `error`, `reason`, `phase`, `turn`, `step`, `usage` | `agent-core/event-stream.js` (`normalizeEvent` / `phaseFromStatus` / `reasonKind`); `agent-runner.js` final/error selection |
| `--patch` YAML | patch list entries `- id: <plugin>` with `config`; the `insert` overlay used by the MCP patch; `!!js` values for env forwarding | `agent-core/mcp-browser.patch.yml` (template), `writeModelPatch()` in `agent-runner.js`, connector patches, `config/cordis.patch.example.yml` |
| Model / provider ids | plugin ids `llm-deepseek` and `agent-default-model`; provider `deepseek-official`; model `deepseek-v4.1-flash` in the example patch | `config/cordis.patch.example.yml`, `.dsh-home/cordis.patch.yml`, `config/model.env` |
| MCP stdio | `@deepseek-ai/dsh-mcp-client` plugin id, `transport: stdio`, `command` / `args` / `env`, `toolCallTimeoutMs`, `startupTimeoutMs`, `failOnStartupError`; MCP server speaks JSON-RPC over stdio | `agent-core/mcp-browser.patch.yml`; `dsh-standalone/mcp-browser/server.js` |
| `DSH_HOME` layout | `sessions/<cwd-slug>/<sessionId>`, `storages/session_projcache/sessions/<id>.json`, `tmp/`, `cordis.patch.yml`, `profiles/` | `dshSessionExists()` / session cleanup in `agent-runner.js` and `server.js`; `stableWorkspace()` cwd derivation |
| Environment | `DSH_HOME`, `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`, `DSH_TELEMETRY_MODE`, `npm_config_cache`; `MUSE_*` forwarded to the MCP child | `buildDshEnv()` in `agent-runner.js`; `install-dsh.sh` / `start-dsh.sh` |
| Web profile flags | `dsh web --port <port> --host <host> --no-open`; `dsh web --help` | `dsh-standalone/scripts/start-dsh.sh` / `install-dsh.sh` (not changed by v72) |

Known upstream-change triage:

- **Flag renamed/removed**: the updater refuses the switch with the missing flag;
  update the preflight list and the corresponding args, then re-run `--to`.
- **NDJSON event shape changed**: tasks may still run but the UI loses
  steps/final text; update `event-stream.js` normalization and add a smoke test.
- **Patch schema or plugin id changed**: the MCP browser or model patch fails to
  mount; update the patch templates and re-run a real browser/model smoke task.
- **`DSH_HOME` layout changed**: resume detection or session cleanup breaks;
  update `dshSessionExists()` / the cleanup slug logic and verify a two-turn
  conversation.
- **`web` flags changed**: the independent `dsh web` start script fails before
  listening; update `start-dsh.sh` and the preflight `web` group.

---

## 4. Start independent DSH Web

```sh
./scripts/start-dsh.sh --mode preview
```

- Default mode is `preview`.
- `--mode docker` requires `docker` and a working daemon; otherwise the script
  exits non-zero with explicit installation/WSL-integration guidance.
- `--mode auto` resolves to `docker` only when `docker info` succeeds, else
  `preview`.
- The command is always:

```sh
dsh web --port 13080 --host 127.0.0.1 --no-open
```

- The script first checks that port 13080 is free and refuses to kill whatever
  owns it.
- Child stdout/stderr is written to `dsh-standalone/logs/dsh-web.log` (mode
  600, truncated at each start). The first run auto-initializes the web profile
  inside the isolated `DSH_HOME`.
- `dsh web` prints a root URL containing a one-time token, for example
  `http://127.0.0.1:13080/?token=<one-time>`. The script waits for it and prints
  it to the terminal with a warning; it does not copy the token into any other
  log. The log itself is mode 600. Do not share the URL.
- `start-dsh.sh` loads `config/model.env` (mode 600) and exports
  `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` to the child only. If the file is
  missing, the UI still starts and answers HTTP, but conversations need the
  key; the script warns and never claims model availability. Startup and `/`
  HTTP probing do not need the key.
- The script also ensures the home-level `$DSH_HOME/cordis.patch.yml` exists
  (copying `config/cordis.patch.example.yml` when missing), so the default model
  is `deepseek-v4.1-flash` on the demo endpoint. See the model section below.
- The script runs in the foreground and stops its child on Ctrl+C / SIGTERM.
  It never touches the host DSH service or configuration.
- Observed in this environment (with `config/model.env` present): the script
  reported loading the model env without printing values, `dsh web` started,
  `/` returned HTTP 401 without the token, the auth URL was printed, the log
  was mode 600, the API key was not present in start stdout or `dsh-web.log`,
  and the process/port were cleaned up on SIGTERM.

### Model environment and default model

- `config/model.env` (mode 600, ignored by `config/.gitignore`) holds
  `DEEPSEEK_API_KEY` and `DEEPSEEK_BASE_URL=https://llm.mioai.cloud/v1`.
  `config/model.env.example` is the placeholder. The key is loaded by
  `start-dsh.sh` into the child environment and is never printed or written to
  any log. The file lives in the workspace config directory; no host DSH config
  is touched.
- `start-dsh.sh` ensures the home-level `$DSH_HOME/cordis.patch.yml` exists. If
  missing, it copies `config/cordis.patch.example.yml` (mode 600). The patch:
  - adds `deepseek-v4.1-flash` (name `DeepSeek-V4.1-Flash`, contextWindow
    `1000000`, inputModalities `text`/`image`) to the `llm-deepseek` model
    catalog and sets `baseURL: https://llm.mioai.cloud/v1`;
  - sets `agent-default-model` to provider `deepseek-official`, model
    `deepseek-v4.1-flash`.
  It intentionally has no `protocol` field.
- Verification in this workspace: `dsh --profile web --dump-config` (with the
  model key unset) exits 0 and shows the home-level patch applied:
  `llm-deepseek` has the new baseURL/model entry and `agent-default-model`
  uses `deepseek-v4.1-flash`. The dump did not contain the API key.
- The lead also verified `dsh --profile headless "只回复 OK"` returns `OK`
  (exit 0) in a separate temporary DSH_HOME; this workspace did not repeat the
  model call, per the lead's instruction. The model catalog/default-model
  configuration in this workspace is verified by `dump-config` and the actual
  Web startup above.

---

## 5. Start the bridge

```sh
./scripts/start-bridge.sh --mode preview
# or
node bridge/bridge.js --mode preview
```

Bridge modes:

| Mode | Behavior |
|---|---|
| `auto` (default) | detect Docker; run `docker` mode if available, else `preview` |
| `preview` | register leases/control/approvals/events only; **no browser, no container, no CDP, no live data** |
| `docker` | requires Docker; exits non-zero with guidance if unavailable |

The bridge always binds loopback (`127.0.0.1` by default). Non-loopback
`BRIDGE_HOST` is rejected.

### Bridge environment variables

| Variable | Default | Meaning |
|---|---|---|
| `BRIDGE_MODE` / `--mode` | `auto` | `auto`, `preview`, `docker` |
| `BRIDGE_HOST` / `--host` | `127.0.0.1` | loopback only |
| `BRIDGE_PORT` / `--port` | `18791` | HTTP port |
| `CHROME_IMAGE` (or `DOCKER_IMAGE`) | `dockerdemo/chrome-node:latest` | cloned Chrome image |
| `DOCKER_NETWORK` | empty | optional Docker network for clones (e.g. the egress network); empty = Docker default bridge |
| `SEED_PROFILE_HOST_DIR` | `<workspace>/docker/chrome-node/seed-profile` | read-only seed profile host dir; relative values resolve from the workspace base; mount only if it exists and is non-empty; `off` disables |
| `CDP_PORT_MIN` / `CDP_PORT_MAX` | `19222` / `19299` | loopback CDP port range |
| `PROBE_INTERVAL_MS` | `3000` | three-level probe interval |
| `PROBE_FAILURE_THRESHOLD` | `2` | consecutive failures before auto recovery |
| `MAX_AUTO_RECOVERIES` | `2` | maximum automatic recoveries per task |
| `RECOVERY_RETRY_MS` | `3000` | delay before retrying a failed recovery |
| `TASK_IDLE_TTL_SEC` | `600` | idle TTL; `0` disables idle reclaim |
| `TASK_SWEEP_INTERVAL_MS` | `5000` | idle/approval sweep interval |
| `CDP_READY_TIMEOUT_MS` | `30000` | wait for `/json/version` after container start |
| `CONTAINER_MEMORY` / `CONTAINER_SHM_SIZE` / `CONTAINER_PIDS_LIMIT` | `2g` / `1g` / `256` | clone limits |
| `GATEWAY_URL` | `http://127.0.0.1:8790` | optional best-effort event push target; `off` disables |
| `GATEWAY_EVENT_PATH` | `/internal/bridge/events` | gateway event receiver path |
| `MIRROR_BRIDGE_TOKEN` | empty | optional Bearer token for event push |
| `SENTINEL_POLICY_FILE` | `../config/sentinel-policy.yml` | Sentinel YAML |
| `BRIDGE_ALLOWED_ORIGINS` | `http://127.0.0.1:8790,http://localhost:8790` | CORS allowlist |
| `BRIDGE_MAX_BODY_BYTES` | `1048576` | JSON body limit |
| `MAX_ACTIVE_TASKS` | `0` | optional active lease limit (`0` = unlimited) |

### Clone container details (Docker mode)

Each bridge-managed task gets its own container, its own CDP port and its own
browser context; the single-browser exclusive lock is never shared. The bridge
uses `docker run -d --rm` with:

- `--publish 127.0.0.1:<port>:9222` (never a public port);
- labels `dsh.managed=true`, `dsh.bridge=standalone`, `dsh.task.id=<taskId>`,
  `dsh.bridge.instance=<instance>`;
- `--memory 2g`, `--shm-size 1g`, `--pids-limit 256`, `--cap-drop ALL`,
  `--security-opt no-new-privileges:true`;
- optional `--network <DOCKER_NETWORK>`;
- optional `-v <SEED_PROFILE_HOST_DIR>:/seed/profile:ro` when the seed dir
  exists and is non-empty. The image entrypoint copies it to a writable
  `/data/profile`; the bridge never writes the host seed directory. If the seed
  directory is absent/empty, the container starts from its built-in state.

The bridge never publishes `9222` directly. CDP is reached only through the
loopback port. The bridge destroys its container on close/fail/idle expiry and
on graceful shutdown. A `--rm` container is also removed when it exits.

---

## 6. Bridge HTTP API

Base: `http://127.0.0.1:18791`.

- All JSON responses use `Content-Type: application/json; charset=utf-8`.
- Every path below is also available with an `/api` prefix. For example
  `GET /healthz` == `GET /api/healthz`, `POST /tasks` == `POST /api/tasks`,
  `POST /control` == `POST /api/control`.
- Unknown API → `404 { ok:false, error:"NOT_FOUND" }`.
- Unsupported method on a known path → `405 { ok:false, error:"METHOD_NOT_ALLOWED", allow:[...] }`
  with an `Allow` header.
- Body limit is 1 MiB. Invalid JSON → `400 INVALID_JSON`; non-object body →
  `400 INVALID_BODY`.
- Error shape: `{ "ok": false, "error": "<CODE>", "message": "...", ...extra }`.
- The bridge is an **internal loopback service**; it has no authentication.
  Do not bind it to a public interface. The gateway is the authenticated
  browser-facing edge.

### 6.1 Health

#### `GET /healthz`

Always 200 (including preview mode). Exact required shape:

```json
{
  "ok": true,
  "service": "dsh-bridge",
  "mode": "preview",
  "dockerAvailable": false,
  "activeTasks": 0,
  "timestamp": "2026-12-17T09:00:00.000Z"
}
```

`activeTasks` counts non-terminal leases, including preview and external
leases. `mode` is the resolved operating mode (`preview` or `docker`);
`dockerAvailable` is the current Docker detection fact (false in this WSL).

#### `GET /api/health`

Detailed health: configured mode, Docker version/reason, image availability,
CDP port range, seed-profile status, task counts by status, external lease
count, Sentinel policy source, pending approvals, gateway push configuration
(no secrets), probe/TTL config, uptime.

#### `GET /api/info`

Service metadata and the endpoint list.

### 6.2 Task / lease API

#### `POST /api/tasks`

Body (all optional for the internal API; the gateway enforces its own prompt
rules):

```json
{
  "prompt": "帮我看看澳门境外还有没有看复仇者联盟5的票",
  "caseId": "macau-avengers5",
  "sessionId": "optional-existing-id",
  "taskId": "alias-of-sessionId",
  "quality": "normal",
  "customQuality": 70,
  "initialUrl": "https://example.com/",
  "viewport": { "width": 1280, "height": 800 },
  "idleTtlSec": 600,
  "external": false
}
```

- `prompt` ≤ 2000 chars; `caseId` must be one of
  `macau-avengers5`, `hk-kids-dining`, `ny-marriott-xmas`;
  `quality` is `low|normal|high|custom`; `custom` needs integer
  `customQuality` 10–100; viewport width 640–1920, height 480–1200.
- `sessionId`/`taskId` (if supplied) are adopted as the lease ID. They must
  match if both are supplied. `sessionId === taskId` always.
- If the supplied ID already has an **active** lease, the bridge reuses it
  (updates prompt/caseId/quality/viewport/idleTtl, returns `reused:true`)
  instead of creating a second container. A terminal lease with the same ID
  returns `409 TASK_ID_CONFLICT`.
- `external:true` (or `managed:false`) creates an *external* shadow lease: the
  bridge records control/approvals/events but does not create, probe, destroy
  or idle-reclaim a container.
- Response: `202`.

Preview mode:

```json
{
  "ok": true,
  "taskId": "task_...",
  "sessionId": "task_...",
  "status": "preview",
  "mode": "preview",
  "external": false,
  "reused": false,
  "dockerAvailable": false,
  "message": "当前为预览模式：任务租约已登记，但未启动隔离浏览器，也未抓取任何实时数据。"
}
```

Docker mode returns `202` with `status:"starting"` and `mode:"docker"`.
Container startup is asynchronous; poll `GET /api/tasks/:id` until
`running|degraded|failed`. Synchronous Docker/image failures:
`503 { ok:false, error:"DOCKER_UNAVAILABLE" }` or
`503 { ok:false, error:"CHROME_IMAGE_UNAVAILABLE" }`.

#### `GET /api/tasks`

Optional query: `active=1`, `status=<status>`, `mode=preview|docker`,
`external=1|0`. Response `{ ok:true, tasks:[summary...], count, activeTasks }`.
Task summaries include `taskId`, `sessionId`, `status`, `mode`, `external`,
`managed`, `prompt`, `caseId`, `quality`, timestamps, `expiresAt`,
`controlOwner`, `healthStatus`, `container`.

#### `GET /api/tasks/:taskId`

Full lease view: status, mode, external/managed, prompt/caseId/quality,
viewport, TTL, timestamps, `expiresAt` (null while human owns control, for
external leases, or when TTL is 0), `control` (owner, since, changedAt, note,
`pausedIdleReclaim`, history), `health` (status, consecutiveFailures,
lastProbeAt, checks.container/cdp/page, reason, degradedAt, recoveredAt),
`checkpoint`, `recovery` (attempts, manualAttempts, maxAttempts, inFlight,
lastAttemptAt, lastError, history), `container`, `cdpEndpoint`,
`externalSession`, `sentinel` (lastCheck, L2 denial/block fields), `error`,
`failedAt`, `closedAt`, `closedReason`, and `approvals`.

#### `DELETE /api/tasks/:taskId`

Destroys the bridge-managed container, closes pending approvals, marks the
lease closed. Response `200 { ok:true, taskId, sessionId, status:"closed",
previousStatus, closedAt, containerUntouched, alreadyClosed }`. Idempotent for
an already-closed lease; unknown → `404 TASK_NOT_FOUND`. For an external lease
`containerUntouched:true` (the bridge never touches that container).

#### `POST /api/tasks/:taskId/control`

Body `{ "owner": "agent"|"human", "note"?: "..." }`.
Response `200 { ok:true, taskId, sessionId, owner, previousOwner,
controlChangedAt, note, pausedIdleReclaim, control }`. Unknown task → 404;
invalid owner → 400; terminal task → 409 `TASK_NOT_ACTIVE`.

`agent -> human` pauses idle TTL; `human -> agent` resets the idle clock and
resumes it. Every actual owner/note change broadcasts `control.changed`.
The bare alias is `POST /control` with body
`{ sessionId|taskId, owner, note?, registerIfMissing? }`. With
`registerIfMissing:true`, an unknown sessionId is first registered as an
external lease (so a gateway-managed session can take control without a prior
register call).

#### `POST /api/tasks/:taskId/input`

Forwards one browser input event (see §6.5). Preview mode → `409 PREVIEW_MODE`;
external lease without `cdpEndpoint` → `409 EXTERNAL_SESSION_NOT_MANAGED`;
not ready → `409 TASK_NOT_READY`; CDP failure → `502 CDP_ERROR`/`NAVIGATION_FAILED`.
After an L2 Sentinel denial, agent-owned input is blocked with
`403 L2_POLICY_DENY` until a human takes control (§6.4).

#### `POST /api/tasks/:taskId/navigate`

Body `{ "url": "https://..." }`. Same URL rules and preview/readiness behavior
as the input `navigate` event. Returns `{ ok:true, forwarded:true, type:"navigate",
url, navigated, errorText, loaded, loadTimedOut }`.

#### `POST /api/tasks/:taskId/viewport`

Body `{ "width": 1280, "height": 800 }` (partial update allowed). Stores the
viewport and, when a CDP endpoint exists, applies
`Emulation.setDeviceMetricsOverride`. Returns `{ ok:true, viewport, applied }`.

#### `POST /api/tasks/:taskId/heartbeat`

Updates `lastActivityAt`, returns `{ ok:true, taskId, sessionId,
lastActivityAt, expiresAt }`. Works for preview/external leases too.

#### `POST /api/tasks/:taskId/checkpoint`

Body `{ "url"?: "https://...", "note"?: "..." }`. Saves the URL-level
checkpoint used by recovery. Returns `{ ok:true, taskId, checkpoint }`.

#### `POST /api/tasks/:taskId/recover`

Manual recovery. Preview → `409 PREVIEW_MODE`; external →
`409 EXTERNAL_SESSION_NOT_MANAGED`; already recovering → `409
RECOVERY_IN_PROGRESS`. Docker mode → `202 { ok:true, status:"recovering" }`.
Manual recovery does not consume the two automatic-recovery budget, but a
failed manual recovery can still end in failure when no automatic budget
remains.

#### `POST /api/tasks/:taskId/probe`

Runs the three-level probe immediately. Preview/external returns 200 with
`probed:false` and the truthful health status; Docker returns the new health.

#### `GET /api/tasks/:taskId/cdp`

Returns the loopback CDP information for the gateway:

```json
{
  "ok": true,
  "taskId": "task_...",
  "mode": "docker",
  "cdpEndpoint": "http://127.0.0.1:19222",
  "browserWsUrl": "ws://127.0.0.1:19222/devtools/browser/...",
  "pageWsUrl": "ws://127.0.0.1:19222/devtools/page/...",
  "pageTarget": { "id": "...", "title": "...", "url": "..." },
  "targetCount": 1,
  "container": { "name": "...", "id": "...", "port": 19222 }
}
```

Preview returns 200 with `cdpEndpoint:null` and a truthful message. A missing
CDP endpoint returns `503 CDP_UNAVAILABLE`. The bridge does not proxy
screencast; the gateway may use `pageWsUrl` for its own CDP screencast/input.

#### `GET /api/tasks/:taskId/approvals`

Lists approvals for the task. Response `{ ok:true, taskId, approvals, count }`.

#### `POST /api/tasks/:taskId/sentinel/check`

Evaluates one proposed action (see §6.4). Returns `200` with
`{ ok:true, decision:"allow"|"pending"|"deny", risk, approvalId?, status,
reason, ... }`. Terminal task → 409. L0 → allow; L1 → pending approval or
allow on a task grant; L2 → immediate deny plus a denied approval record.

#### `POST /api/tasks/:taskId/events`

Relays agent/UI events that the bridge itself does not generate. Allowed
`type`: `agent.phase`, `chat.message`, `task.step`, `activity.log`. The bridge
broadcasts the payload unchanged (plus `taskId`, `sessionId`, `ts`) over SSE
and gateway push. Returns `202 { ok:true, accepted:true, type }`. It never
fabricates agent content.

#### Session aliases

`sessionId === taskId`, and these paths are aliases of the task API:

- `POST /api/sessions` — create a session lease. Docker mode → `201` (or `202`
  when reusing). Preview mode → `503 { ok:false, error:"DOCKER_UNAVAILABLE",
  mode:"preview", reason }`; if Docker exists but the bridge was explicitly
  started in preview, `error:"PREVIEW_MODE"`. It never returns a fake session.
- `POST /api/sessions/register` — register an external session
  (`{ sessionId, mode?, cdpEndpoint?, containerName?, initialUrl?, viewport?,
  quality?, idleTtlSec? }`). New → `201` with `status:"external",
  external:true, managed:false`; existing → `200`/`202` with `reused:true`.
- `GET|DELETE /api/sessions/:sessionId` — same as task get/delete.
- `POST /api/sessions/:sessionId/control` — same as task control.
- `POST /api/sessions/:sessionId/input` — same as task input.
- `POST /api/sessions/:sessionId/navigate` — same as task navigate.
- `POST /api/sessions/:sessionId/viewport` — same as task viewport.
- `POST /api/sessions/:sessionId/heartbeat` — same as task heartbeat.
- `POST /api/sessions/:sessionId/checkpoint` — same as task checkpoint.
- `POST /api/sessions/:sessionId/recover` — same as task recover.
- `POST /api/sessions/:sessionId/probe` — same as task probe.
- `GET /api/sessions/:sessionId/cdp` — same as task CDP info.
- `GET /api/sessions/:sessionId/approvals` — same as task approvals.
- `POST /api/sessions/:sessionId/sentinel/check` — same as task Sentinel check.
- `POST /api/sessions/:sessionId/events` — same as task event relay.

External leases are for gateway-managed containers. The bridge does not probe,
destroy, recover or idle-reclaim them; control, approvals, checkpoints and
events still work. Input forwarding works only when the external lease was
registered with a loopback `cdpEndpoint`. Deleting an external lease leaves its
container untouched.

### 6.3 Control state machine

```
agent --(POST control owner=human)--> human
human --(POST control owner=agent)--> agent
```

- Every actual transition broadcasts
  `control.changed { taskId, sessionId, owner, previousOwner, note?, pausedIdleReclaim, at }`.
- While `owner === "human"`, idle TTL is paused (`expiresAt` is null,
  `pausedIdleReclaim:true`) and the sweeper skips the task. Handback resets
  `lastActivityAt` and resumes the countdown.
- Explicit `DELETE` still closes a human-owned lease (operator action).
- After an L2 Sentinel denial, agent-owned input is rejected with
  `403 L2_POLICY_DENY`. A human takeover clears that block; a later L2 check
  blocks agent input again.

### 6.4 Sentinel policy and approvals

Policy file: `config/sentinel-policy.yml` (YAML). L0 read-only/navigation,
L1 form/booking/login/cart/submit-query, L2 payment/credit card/sensitive
credentials/OTP transfer/delete. No secrets.

Classification (`POST /api/tasks/:id/sentinel/check`):

```json
{
  "action": "form.fill",
  "risk": "L1",
  "actionKey": "form.fill",
  "summary": "填写预订信息",
  "url": "https://example.com/booking",
  "approvalId": "optional-id-for-idempotency",
  "expiresInSec": 600
}
```

- `action` is required. `risk` is optional `L0|L1|L2`. Explicit L0/L1 can be
  **escalated** to L2 by L2 action names/keywords; an explicit L0 cannot hide
  an L1 action name. L2 never downgrades.
- No explicit risk: L2 signal wins; exact L1 action; exact L0 action; L1
  keyword; L0 keyword; otherwise `unknownRisk` (L1).
- L2 keywords include `payment`, `支付`, `付款`, `信用卡`, `卡号`, `安全码`,
  `输入密码`, `填写密码`, `敏感凭据`, `验证码转账`, `转账`, `删除数据`,
  `删除账号`, `delete data`, `purchase`, `cvv`, etc. L1 includes `form`,
  `表单`, `booking`, `预订`, `login`, `登录`, `cart`, `购物车`, `submit`,
  `提交查询`, `提交`, etc.
- `L0` → `{ decision:"allow", status:"auto_allowed", reason:"L0_AUTO_ALLOW" }`.
- `L1` → `{ decision:"pending", approvalId, status:"pending",
  expiresAt, approvable:true }` and broadcasts `approval.required`. If the task
  already has an approved `scope:"task"` grant for the same `actionKey`, the
  result is `{ decision:"allow", reason:"TASK_SCOPE_GRANT" }`.
- `L2` → immediate `{ decision:"deny", approvalId, status:"denied",
  approvable:false, requiresHumanTakeover:true }`. The approval record is
  already policy-denied. The bridge broadcasts `approval.required`
  (`status:"denied", approvable:false`) and `approval.decided`
  (`decidedBy:"policy"`), and blocks agent input until human takeover.
- Re-checking with the same `approvalId`:
  - pending → pending again (no duplicate approval);
  - approved `once` and unconsumed → allow and mark consumed
    (`APPROVAL_ONCE_CONSUMED`);
  - approved `once` and consumed → `decision:"deny"`,
    `reason:"APPROVAL_ALREADY_CONSUMED"` (retryable: create a new approval);
  - approved `task` → allow (`TASK_SCOPE_GRANT`);
  - denied/expired → deny.
- Approval IDs supplied by the caller must match
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`. Same ID + same content is idempotent
  (returns the existing record); same ID + different content →
  `409 APPROVAL_ID_CONFLICT`.
- Approvals expire after `approvalTtlSec` (default 600s); expiry is checked on
  access and by the sweeper.

#### `POST /api/approvals/:approvalId` (and `.../decision`)

Body `{ "decision": "approve"|"deny", "scope"?: "once"|"task",
"reason"?: "..." }` (`scope` defaults to `once`; ignored for `deny`).

- Success: `200 { ok:true, approvalId, taskId, sessionId, decision, scope,
  status:"approved"|"denied", decidedAt, decidedBy, risk, action, reason }`.
  `scope` is `null` for a deny.
- Unknown → `404 APPROVAL_NOT_FOUND`.
- Already decided (L1) → `409 APPROVAL_ALREADY_DECIDED` (covers UI double-click
  and replay).
- Expired → `410 APPROVAL_EXPIRED`.
- L2: any decision → `403 L2_POLICY_DENY`; L2 is policy-decided at creation.
- `scope:"task"` records a grant for the same task + `actionKey`; subsequent
  L1 checks of that action are auto-allowed until the task ends. `scope:"once"`
  is consumed by re-checking with the approvalId or by calling
  `POST /api/approvals/:approvalId/consume`.

#### `GET /api/approvals`

Optional query `status=pending|approved|denied|expired`, `taskId`, `risk`.
Returns `{ ok:true, approvals:[...], count }`.

#### `GET /api/approvals/:approvalId`

Returns `{ ok:true, approval }` or `404 APPROVAL_NOT_FOUND`.

#### `POST /api/approvals/:approvalId/consume`

Explicitly consumes an approved once approval. Task-scoped approvals are
reusable. Errors: `409 APPROVAL_PENDING`, `409 APPROVAL_ALREADY_CONSUMED`,
`403 APPROVAL_DENIED`, `410 APPROVAL_EXPIRED`, `403 L2_POLICY_DENY`.

### 6.5 Input event shapes

`POST /api/tasks/:id/input` (or `/api/sessions/:id/input`) accepts:

- Mouse: `{ "type":"mouse", "event":"move"|"down"|"up"|"click"|"wheel",
  "x":0.5, "y":0.5, "button"?: "left"|"middle"|"right"|1|2|3,
  "deltaX"?: 0, "deltaY"?: 0 }`.
  Coordinates in `[0,1]` are treated as normalized and multiplied by the
  task viewport; values outside that range are treated as CSS pixels. Values
  are clamped. Wheel maps to `Input.dispatchMouseEvent` `mouseWheel`.
- Key: `{ "type":"key", "event":"down"|"up"|"press", "key":"Enter",
  "code"?: "Enter", "text"?: "\r", "modifiers"?: 0 }`. Modifier bitmask:
  Alt=1, Ctrl=2, Meta=4, Shift=8. `press` sends keyDown then keyUp.
- Text: `{ "type":"text", "text":"中文" }` ≤ 512 characters; uses
  `Input.insertText` (never splits CJK into keyDown).
- Navigate: `{ "type":"navigate", "url":"https://..." }`.

URLs must be `http:`/`https:`; credentials, `localhost`, `.localhost`, `.local`,
`.internal`, `.home.arpa`, private/loopback/link-local/multicast/cloud-metadata
IP literals (including IPv4-mapped IPv6) are rejected with `400 INVALID_URL`.
DNS rebinding is not resolved by the bridge; the gateway and container egress
policy are the final network boundary.

### 6.6 Events

#### SSE (pull, always available)

`GET /api/events` (alias `/events`) returns `text/event-stream`:

```
event: control.changed
data: {"taskId":"...","sessionId":"...","owner":"human","previousOwner":"agent","at":"..."}

```

A `hello` event is sent on connect and a `: ping` comment every 15 seconds.
Event types:

| Type | Data |
|---|---|
| `task.created` | `taskId, sessionId, status, mode, external, caseId?, prompt?, createdAt` |
| `task.updated` | `taskId, sessionId, status, previousStatus, mode, external, error?, at` |
| `task.closed` | `taskId, sessionId, status, previousStatus, reason, containerUntouched, at` |
| `task.failed` | `taskId, sessionId, status, previousStatus, error, reason, recoveries, at` |
| `health.degraded` | `taskId, sessionId, health, at` |
| `health.recovered` | `taskId, sessionId, health, at` |
| `task.recovered` | `taskId, sessionId, attempt, manual, reason, checkpoint, cdpEndpoint, container, at` |
| `control.changed` | `taskId, sessionId, owner, previousOwner, note?, pausedIdleReclaim, at` |
| `approval.required` | `approvalId, taskId, sessionId, risk, action, actionKey, summary, url?, status, expiresAt?, approvable, requiresHumanTakeover, ...` |
| `approval.decided` | `approvalId, taskId, sessionId, risk, action, actionKey, decision, scope, status, reason?, decidedBy, decidedAt, ...` |
| `approval.consumed` | `approvalId, taskId, sessionId, actionKey, consumedAt, ...` |
| `approval.expired` | `approvalId, taskId, sessionId, risk, action, status:"expired", reason, expiredAt` |
| `activity.log` | `level, message, ts, meta?` (bridge lifecycle logs; relayed logs keep the sender's payload) |
| `agent.phase` | relayed payload: `phase, label, taskId?, ...` |
| `chat.message` | relayed payload: `role, text, ts, ...` |
| `task.step` | relayed payload: `taskId, stepId, title, status, detail?, ...` |

The bridge itself produces task/health/control/approval/activity events. It
never fabricates `agent.phase`, `chat.message` or `task.step`; those arrive via
`POST /api/tasks/:id/events` from the agent/gateway.

#### Gateway push (optional, best-effort)

If `GATEWAY_URL` is set (default `http://127.0.0.1:8790`; set `off` to disable),
the bridge POSTs one JSON envelope per event to
`${GATEWAY_URL}${GATEWAY_EVENT_PATH}` (default `/internal/bridge/events`):

```json
{
  "type": "control.changed",
  "data": { "taskId": "...", "sessionId": "...", "owner": "human", "previousOwner": "agent" },
  "ts": "2026-12-17T09:00:00.000Z",
  "source": "dsh-bridge",
  "seq": 12
}
```

If `MIRROR_BRIDGE_TOKEN` is set, the request carries
`Authorization: Bearer <token>`. Timeout is 1.5s, no retries, and a failed push
never blocks or fails a lease operation. Push failures are logged at most once
per minute. SSE remains available when push is disabled or the gateway is down.

---

## 7. Probes, degradation, recovery and idle TTL

- **Probe interval**: 3 seconds (configurable). Only Docker-managed, non-terminal
  tasks are probed.
- **Level 1 — container/process**: `docker inspect` must report running and not
  healthcheck-unhealthy.
- **Level 2 — CDP**: `GET <cdpEndpoint>/json/version` must succeed.
- **Level 3 — page session**: connect to the page WebSocket and evaluate
  `1+1` through `Runtime.evaluate`.
- Any failed level marks the task `degraded` and records the checks and reason.
  A successful probe after degradation marks it `running` again and broadcasts
  `health.recovered`.
- After `PROBE_FAILURE_THRESHOLD` consecutive failures, the bridge starts an
  automatic recovery (if the automatic budget remains):
  1. close the CDP client and destroy the old container;
  2. create a new container on a fresh loopback CDP port;
  3. wait for CDP and connect a new page session;
  4. restore the URL checkpoint (`checkpoint.url`, else `initialUrl`) and mark
     the task `running`;
  5. broadcast `task.recovered`.
- `MAX_AUTO_RECOVERIES` default 2. A failed recovery with no budget left marks
  the task `failed`, records the error/history, destroys the container, cancels
  pending approvals and broadcasts `task.failed`. Manual `POST .../recover` is
  available but does not consume the automatic budget.
- Checkpoints are **URL-level** (plus note/timestamps). Cookies and
  localStorage beyond the cloned profile are not serialized by the bridge.
- **Idle TTL**: default 600s. Agent-owned idle leases are closed (`status:
  "expired"`, reason `idle_ttl`). Human-owned leases are skipped; handback
  resets the clock. `TASK_IDLE_TTL_SEC=0` disables reclaim. Preview leases
  follow the same TTL unless they are external.

---

## 8. Config files

### `config/dsh-config.example.yml`

Reference configuration for the independent DSH Web, bridge, Docker clone,
gateway and Sentinel. Contains ports, workspace/runtime paths, image/network,
TTL, probe/recovery settings and the `DEEPSEEK_API_KEY` **env name only**
(`apiKeyValue` is empty). No real secrets. The bridge reads its runtime settings
from environment variables; this file is an example/reference.

### `config/model.env` and `config/model.env.example`

`config/model.env` (mode 600) is the local credential file:
`DEEPSEEK_API_KEY=...` and `DEEPSEEK_BASE_URL=https://llm.mioai.cloud/v1`.
It is ignored by `config/.gitignore` and must never be committed or printed.
`config/model.env.example` is the safe placeholder. `start-dsh.sh` loads the
file into the child environment only; `install-dsh.sh` and the bridge do not
read it.

### `config/cordis.patch.example.yml` / `.dsh-home/cordis.patch.yml`

Home-level DSH patch. `start-dsh.sh` copies the example to the isolated home
when the home-level file is missing. It adds the `deepseek-v4.1-flash` catalog
entry to `llm-deepseek` and sets `agent-default-model` to
`deepseek-official` / `deepseek-v4.1-flash`. It intentionally has no
`protocol` field. Verified with `dsh --profile web --dump-config`.

### `config/sentinel-policy.yml`

Three-level policy (L0 allow, L1 approval, L2 deny), action lists, keywords,
default TTL, approval ID pattern, L2 human-takeover flag and task-scope grant
flag. The bridge loads it with a small dependency-free YAML-subset parser
(block mappings, scalar lists, comments). The YAML files
(`dsh-config.example.yml`, `sentinel-policy.yml`,
`cordis.patch.example.yml`) were validated with Python `yaml.safe_load`
(PyYAML 6.0.3) in the self-check.

### Self-check

Actual commands and results in this WSL:

```text
node --check bridge/bridge.js bridge/pool-client.js bridge/sentinel-hook.js
  -> all exit 0
bash -n scripts/install-dsh.sh scripts/start-dsh.sh scripts/start-bridge.sh scripts/preflight-guard.sh
  -> all exit 0
python3 -c 'yaml.safe_load(...)' config/dsh-config.example.yml config/sentinel-policy.yml
  -> both parse as dict; bridge YAML-subset parser produces matching top-level keys
bridge preview on 127.0.0.1:18791
  -> GET /healthz 200 {"ok":true,"service":"dsh-bridge","mode":"preview","dockerAvailable":false,"activeTasks":0,...}
  -> POST /api/tasks 202 status=preview, container=null, cdpEndpoint=null
  -> control agent->human->agent 200; SSE received control.changed
  -> Sentinel L0 allow; L1 pending -> approve once -> re-check allow -> replay 409;
     task scope grant allow; L2 deny -> approve/deny 403 L2_POLICY_DENY
  -> unknown path 404; PUT /api/tasks 405 with Allow; external register/control/delete 201/200/200
  -> preview input 409 PREVIEW_MODE; preview POST /api/sessions 503 DOCKER_UNAVAILABLE
  -> TASK_IDLE_TTL_SEC=2 run: human takeover paused expiry; handback expired with reason idle_ttl
  -> ports 18791/18792 free after cleanup
start-dsh.sh --mode preview
  -> loaded config/model.env without printing values; home-level cordis.patch.yml present
  -> dsh web started on 127.0.0.1:13080; GET / returned HTTP 401 without token
  -> logs/dsh-web.log mode 600; one-time auth URL printed (redacted in this document)
  -> API key absent from start stdout and dsh-web.log
  -> SIGTERM cleaned up the child; port 13080 free
start-dsh.sh --mode docker
  -> exit 1 with Docker installation/WSL-integration guidance (Docker absent)
start-bridge.sh --mode preview
  -> GET /healthz 200 with mode=preview, dockerAvailable=false
seed-profile mount argument unit test (execFile mocked; no Docker execution)
  -> existing non-empty seed dir adds -v <abs>:/seed/profile:ro; empty/missing/off adds no mount
dsh --profile web --dump-config (isolated DSH_HOME; model key unset)
  -> exit 0; home-level cordis.patch.yml applied:
     agent-default-model provider=deepseek-official model=deepseek-v4.1-flash
     llm-deepseek baseURL=https://llm.mioai.cloud/v1, models includes
     deepseek-v4.1-flash (contextWindow 1000000, inputModalities text,image)
  -> dump did not contain the API key
python3 yaml.safe_load on config/dsh-config.example.yml, config/sentinel-policy.yml,
  config/cordis.patch.example.yml, .dsh-home/cordis.patch.yml
  -> all parse successfully
```

**Not verified / 待 Docker 启用后验证:**

- Real `docker run` container creation, Chrome startup, `/json/version`,
  page target, probe, recovery and CDP input forwarding.
- Chrome image build/seed profile copy (owned by the Docker agent).
- Real end-to-end mirror-gateway + bridge + cloned Chrome flow.
- `docker` mode startup (`start-dsh.sh --mode docker` fails honestly now).

Model call note: the lead verified `dsh --profile headless "只回复 OK"` returns
`OK` (exit 0) in a separate temporary DSH_HOME. This workspace verified the
same home-level patch via `dump-config` and the actual Web startup, and did not
repeat the model call per the lead's instruction.

---

## 9. Known limitations

- **No Docker in the current WSL**: preview mode is fully usable for
  orchestration/UI/approval demos, but it never starts Chrome and never returns
  live fares, ticket availability, hotel room availability or prices.
- **Docker mode is implemented but unverified** until a Docker daemon and
  `dockerdemo/chrome-node:latest` exist. Missing Docker/image/CDP produces
  explicit 503/failed states; nothing is faked.
- **Bridge is loopback-only and unauthenticated**. Use it only as an internal
  service behind the gateway. The gateway owns browser auth/tokens/WS.
- **In-memory state**: tasks, approvals, grants and event sequence are lost on
  bridge restart. Pending approvals are cancelled when a task closes/fails.
- **Checkpoint is URL-level**, not a full cookie/storage snapshot.
- **Screencast is not proxied by the bridge**: the gateway should use the
  exposed `pageWsUrl` and own the binary framing/quality/backpressure logic.
- **Raw input is not classified by the bridge**. The agent must call
  `/sentinel/check`; after an L2 denial, agent input is blocked until human
  takeover, but a gateway/agent that bypasses the bridge for input bypasses
  that enforcement.
- **SSRF validation is syntactic** (URL scheme/host/IP checks). DNS rebinding
  and redirects must be handled by the gateway/container egress policy.
- **Preview idle TTL** applies to preview leases; gateway callers should
  heartbeat or re-create a lease if they keep a preview task longer than the
  TTL. External leases are not auto-reclaimed.
- **Seed profile**: mounted read-only only when the host directory exists and
  is non-empty; the bridge never creates or modifies it. The default path is
  `<workspace>/docker/chrome-node/seed-profile`; override with
  `SEED_PROFILE_HOST_DIR` if the Docker agent stores it elsewhere. Relative
  `SEED_PROFILE_HOST_DIR` values resolve from the workspace base. At self-check
  time the default seed-profile directory had not been populated yet, so no
  seed mount was added; it will be added automatically once the directory
  exists and contains files.
- **Network**: an empty `DOCKER_NETWORK` uses Docker's default bridge (egress
  normally available). If clones must join a specific egress network, set
  `DOCKER_NETWORK`; do not join an `internal: true` network if the browser
  needs public pages.
- **DSH Web auth**: the one-time auth URL contains a token; it is printed to
  the terminal and stored in a mode-600 log. Do not share or copy it into
  shared logs. Independent conversations use the credential loaded from
  `config/model.env`; the key is never printed.
- **Local DSH install** needs npm registry access on first use. It is pinned to
  `@deepseek-ai/dsh@0.3.0-rc.3` by default; override with `DSH_NPM_SPEC`.
- **No host DSH config is read or written**; the Pre-flight Guard rejects
  non-workspace paths and host-config paths. The bridge does not depend on the
  host DSH service.
