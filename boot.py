#!/usr/bin/env python3
"""MioAgent Unified Cascading Bootstrapper (boot.py).

Single-command launcher supporting strict top-down cascading startup:
  - `--layer=l4` (default): boots L4 Web -> L3 Demo Backend -> L2 Kernel -> L1 DSH
  - `--layer=l3`          : boots L3 Demo Backend -> L2 Kernel -> L1 DSH (API-only)
  - `--layer=l2`          : boots L2 Kernel -> L1 DSH (pure headless core, zero business shell)

All layers run inside a single Python process and single port by default.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

import uvicorn

REPO_ROOT = Path(__file__).resolve().parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def build_app(layer: str, data_dir: Path | None = None, curl_mcp_enabled: bool | None = None):
    layer = layer.lower().strip()
    if layer == "l2":
        from packages.l2_agent_kernel.kernel import AgentKernel

        kernel = AgentKernel(repo_root=REPO_ROOT, data_dir=data_dir, curl_mcp_enabled=curl_mcp_enabled)
        return kernel.boot(), "L2 -> L1 (Pure Headless Core)"
    if layer == "l3":
        from apps.mio_demo.server.app import create_mio_demo_app

        app, _ = create_mio_demo_app(
            repo_root=REPO_ROOT, data_dir=data_dir, serve_web=False, curl_mcp_enabled=curl_mcp_enabled
        )
        return app, "L3 -> L2 -> L1 (Demo Backend API-only)"
    if layer == "l4":
        from apps.mio_demo.server.app import create_mio_demo_app

        app, _ = create_mio_demo_app(
            repo_root=REPO_ROOT, data_dir=data_dir, serve_web=True, curl_mcp_enabled=curl_mcp_enabled
        )
        return app, "L4 -> L3 -> L2 -> L1 (Full Stack)"
    raise ValueError(f"Unsupported layer: {layer} (expected l2, l3, or l4)")


def main() -> None:
    parser = argparse.ArgumentParser(description="MioAgent Cascading Layer Bootstrapper")
    parser.add_argument("--layer", choices=["l2", "l3", "l4"], default=os.environ.get("MIO_LAYER", "l4"))
    parser.add_argument("--host", default=os.environ.get("MIRROR_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("MIRROR_PORT", "8791")))
    parser.add_argument("--data-dir", default=os.environ.get("MIRROR_DATA_DIR", ""))
    parser.add_argument(
        "--disable-curl-mcp",
        action="store_true",
        help="Disable built-in L2 sys__curl MCP (useful when testing Browser Sandbox)",
    )
    args = parser.parse_args()

    data_dir = Path(args.data_dir) if args.data_dir else None
    curl_flag = False if args.disable_curl_mcp else None
    os.environ["MIRROR_PORT"] = str(args.port)
    app, desc = build_app(args.layer, data_dir=data_dir, curl_mcp_enabled=curl_flag)
    print(f"[boot] {desc} listening on http://{args.host}:{args.port}", flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
