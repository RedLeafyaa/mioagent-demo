"""L3: MioAgent Demo Application Backend Shell.

Cascade-boots L2 AgentKernel (which in turn prepares L1 DSH Engine), mounts
L3 Demo Business Plugins (Persona, UserMcp, Workspace), and optionally serves
the L4 Editorial Frontend when booted at layer=l4.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from apps.mio_demo.server.plugins.persona import PersonaPlugin
from apps.mio_demo.server.plugins.user_mcp import UserMcpPlugin
from apps.mio_demo.server.plugins.workspace import WorkspacePlugin
from packages.l2_agent_kernel.kernel import AgentKernel


def create_mio_demo_app(
    *,
    repo_root: Path | None = None,
    data_dir: Path | None = None,
    serve_web: bool = True,
    web_root: Path | None = None,
) -> tuple[FastAPI, AgentKernel]:
    """Build L3 (+ L2 + L1) and optionally attach L4 static frontend."""
    kernel = AgentKernel(repo_root=repo_root, data_dir=data_dir)
    kernel.register_plugin(PersonaPlugin())
    kernel.register_plugin(UserMcpPlugin())
    kernel.register_plugin(WorkspacePlugin())

    app = FastAPI(title="MioAgent Demo (L3 + L2 + L1)", version="2.0.0-py")
    kernel.boot(app=app)

    if serve_web:
        root = Path(web_root or (kernel.engine.root / "web")).resolve()
        if root.is_dir():
            app.mount("/", StaticFiles(directory=str(root), html=True), name="l4-web")

    return app, kernel
