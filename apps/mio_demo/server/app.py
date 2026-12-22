"""L3: MioAgent Demo Application Backend Shell.

Cascade-boots L2 AgentKernel (which in turn prepares L1 DSH Engine), mounts
L3 Demo Business Plugins (Persona, UserMcp, Workspace), and optionally serves
the L4 Editorial Frontend when booted at layer=l4.
"""

from __future__ import annotations

import os
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from apps.mio_demo.server.plugins.billing import BillingPlugin
from apps.mio_demo.server.plugins.persona import PersonaPlugin
from apps.mio_demo.server.plugins.user_mcp import UserMcpPlugin
from apps.mio_demo.server.plugins.workspace import WorkspacePlugin
from packages.l2_agent_kernel.kernel import AgentKernel

DEFAULT_CORS_ORIGINS = [
    "http://127.0.0.1:8790",
    "http://127.0.0.1:8791",
    "http://localhost:8790",
    "http://localhost:8791",
    "https://agentdemo.mioai.cloud",
]


def create_mio_demo_app(
    *,
    repo_root: Path | None = None,
    data_dir: Path | None = None,
    serve_web: bool = True,
    web_root: Path | None = None,
    curl_mcp_enabled: bool | None = None,
) -> tuple[FastAPI, AgentKernel]:
    """Build L3 (+ L2 + L1) and optionally attach L4 static frontend."""
    kernel = AgentKernel(repo_root=repo_root, data_dir=data_dir, curl_mcp_enabled=curl_mcp_enabled)
    billing = BillingPlugin()
    kernel.register_plugin(PersonaPlugin())
    kernel.register_plugin(UserMcpPlugin())
    kernel.register_plugin(billing)
    kernel.register_plugin(WorkspacePlugin(billing=billing))

    app = FastAPI(title="MioAgent Demo (L3 + L2 + L1)", version="2.1.0-py")
    raw_origins = (os.environ.get("MIO_CORS_ORIGINS") or "").strip()
    allow_origins = [o.strip() for o in raw_origins.split(",") if o.strip()] if raw_origins else DEFAULT_CORS_ORIGINS
    app.add_middleware(
        CORSMiddleware,
        allow_origins=allow_origins,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["*"],
    )
    kernel.boot(app=app)

    if serve_web:
        root = Path(web_root or (kernel.engine.root / "web")).resolve()
        if root.is_dir():
            app.mount("/", StaticFiles(directory=str(root), html=True), name="l4-web")

    return app, kernel
