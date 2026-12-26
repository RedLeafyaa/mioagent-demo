# MioAgent v4.0 Open-Source Architecture (Full-Stack Node.js / TypeScript Monorepo)

MioAgent v4.0 adopts a **single-repo, full-stack Node.js / TypeScript Monorepo** (`npm workspaces`, Node `>=22.18.0` native TypeScript & `node:sqlite`) designed for **strangler-fig coexistence** with v3.0 Python (`v3.0-python-stable`). The host requires **zero Python installation**—Python runtimes are sealed strictly inside isolated sandbox OCI images / MicroVMs.

## 1. 3-Tier Scaling Spectrum (`MioFeatureFlags`)

One codebase scales cleanly across three deployment profiles via environment flags without rewriting business logic:

| Dimension | `slim` (Restaurant Booking) | `core` (Open-Source Standard) | `enterprise` (Cloud Distributed) |
| --- | --- | --- | --- |
| **Target Use Case** | Vertical single-purpose bot (booking) | Local / single-server dev & small team | Multi-node high-concurrency internal cloud |
| **Storage (`StorageAdapter`)** | SQLite (`node:sqlite`) | SQLite (`node:sqlite`) | PostgreSQL + Row-Level Security (RLS) |
| **Event Bus & Lock (`EventBusAdapter`)** | In-memory (`MemoryEventBus`) | In-memory (`MemoryEventBus`) | Redis Streams + Lua Distributed Lock |
| **Session Workspace (`SessionBlobStore`)** | Local disk | Local disk | S3/MinIO Pull-Run-Push + ETag skip |
| **Sandboxes (`SandboxProvider`)** | Disabled (`NoopRuntimeDriver`) | Local Docker (`DockerRuntimeDriver`) | Remote Kata MicroVM Pool (`firecracker` / `cloud-hypervisor`) |
| **Auth & RBAC** | Local / Anonymous | Local Token + Tenant Scope | OIDC/JWT + RBAC (`viewer` / `member` / `admin`) |
| **LLM Routing** | Single provider | Single provider | Multi-key Round-Robin + HTTP 429 Cooldown Failover |

## 2. Monorepo Layout

```text
packages/
  shared-protocol/    # Unified types, MioFeatureFlags, 4 pluggable Adapter interfaces
  adapters-local/     # SQLite (node:sqlite), MemoryEventBus, LocalBlobStore, Docker/Noop drivers
  adapters-cloud/     # PostgreSQL + RLS DDL, Redis Streams + Lua lock, S3 ETag Pull/Push, Kata MicroVM
  l1-dsh-pool/        # L1 DSH Worker Pool (stateless execution workers, per-session lease)
  l2-kernel/          # L2 MioKernel, HTTP/SSE server, profile bootstrapper (slim/core/enterprise)
  l3-enterprise/      # Local/OIDC Auth, RBAC Engine, LLM Router (429 failover), Structured Audit Logger
services/
  mcp-gateway/        # Persistent HTTP/SSE MCP Gateway + SSRF guard + SYSTEM_CONNECTOR_READONLY + RBAC
  sandbox-script/     # Script Sandbox service (Docker / Firecracker / Cloud Hypervisor unified driver)
  sandbox-browser/    # Isolated Browser Sandbox service (remote headless pool)
examples/
  restaurant-booking/ # Slim-profile vertical demo + booking MCP server (check/create/cancel tables)
  python-sandbox-images/ # Zero-host-Python Dockerfile, Firecracker config, Cloud Hypervisor launcher
deploy/               # docker-compose.core.yml, docker-compose.enterprise.yml, nginx.conf
tests/v4/             # End-to-end automated verification across Slim, Core, and Enterprise tiers
```

## 3. Cross-Tenant Security Invariants

1. **Tenant-Scoped Storage**: Every query enforces `tenant_id` partitioning; PostgreSQL deploys `ENABLE ROW LEVEL SECURITY` (`POSTGRES_RLS_DDL`) with `app.current_tenant_id` session variables.
2. **Read-Only System Connectors (`RL-03`)**: L2 system MCP connectors reject mutation verbs with `403 SYSTEM_CONNECTOR_READONLY`.
3. **SSRF Protection**: User-registered MCP endpoints are checked by `assertSafeUserMcpUrl` to block loopback, link-local metadata (`169.254.169.254`), and RFC1918 private ranges.
4. **No Sandbox Auto-Approve (`RL-01`)**: Sandbox execution always requires explicit policy/user authorization; host Python is never invoked directly.
5. **Hardware-Level Sandbox Isolation**: `SandboxRuntimeDriver` abstracts Docker (`core`), Firecracker, and Cloud Hypervisor (`enterprise` via Kata Containers) behind one uniform `run()` contract.

## 4. Quick Start

```bash
# Run full v4.0 end-to-end test suite (Slim + Core + Enterprise)
npm run test:v4

# Slim profile (Restaurant Booking only, sandboxes disabled)
npm run start:restaurant-mcp
npm run start:slim

# Core profile (Open-source single-node standard)
npm run start:mcp-gateway
npm run start:core

# Enterprise profile (Cloud distributed mode)
npm run start:enterprise
```