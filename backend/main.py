"""FastAPI backend for the QuDeS web app.

Loads Qiskit Metal design scripts in a child process, with MetalGUI stubbed out (see services/design_worker.py), and
serves the resulting geometry to the React frontend. The frontend draws it with its own viewer instead of the Qt GUI.

The assistant sessions (assistant_server.py) and the HPC routes (hpc_server.py) can run in their own processes, so that
restarting this backend does not end the chats or log the user out of the cluster. The environment variables
ANSYS_SIM_ASSISTANT_PORT and ANSYS_SIM_HPC_PORT say that such a process exists, and the routes are then left out here.

Run (from the app folder, so uv picks up pyproject.toml):
    uv run python backend/run.py

Or directly with uvicorn's CLI from the project root:
    uv run uvicorn backend.main:app --reload --port 8767
"""
import os
import sys
import threading
from pathlib import Path

# Project root (parent of backend/) must be on sys.path so `import backend...`
# resolves no matter where this was launched from.
_ROOT_DIR = Path(__file__).resolve().parents[1]
if str(_ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(_ROOT_DIR))

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from backend.services import app_paths, local_guard

# Must run before anything creates a temp file or starts a program, so that the app's temp files stay in the
# app folder.
app_paths.use_app_temp()

# The long computations (the modules' jobs, the schematic solves) run as threads of this process. Switching threads
# every 0.5 ms instead of the default 5 ms keeps other requests (file lists, status polls) from starving behind one busy
# thread. A busy thread can delay a small request by a large factor; a short switch interval keeps that delay small.
sys.setswitchinterval(0.0005)

from backend.services import actor as actor_service
from backend.services import reports as reports_service
from backend.services import workspace as workspace_service
from backend.services.layout import manager as layout_manager
from backend.api import (
    assistant, design, drc, foundry, gds_source, gdsfab, gdsimport, hpc, jobs, layout, lom, meander_design, mesh, modules,
    optional_tools, palace, qcap, reports, results, schematic, sim, sketch, squadds, system, tracker, tutorials,
)

app = FastAPI(title='QuDeS', version=system.app_version().split('+')[0])

# The Vite dev server proxies /api to this backend on the same origin, so browser CORS is not normally exercised.
# A page on this computer may still call the API directly. Pages from anywhere else are refused
# (services/local_guard.py).
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=local_guard.CORS_ORIGIN_REGEX,
    allow_methods=['*'],
    allow_headers=['*'],
)


class _WorkspaceMiddleware:
    """The workspace of each request (a browser tab kept separate sends its own, see services/workspace.py)."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if scope['type'] not in ('http', 'websocket'):
            return await self.inner(scope, receive, send)
        headers = dict(scope.get('headers') or [])
        raw = headers.get(workspace_service.HEADER.encode(), b'').decode('latin-1')
        token = workspace_service.use(raw)
        # Who asked: the user, or the assistant through its tools. The Simulation Tracker records it (services/actor.py).
        who = actor_service.use(headers.get(actor_service.HEADER.encode(), b'').decode('latin-1'))
        try:
            return await self.inner(scope, receive, send)
        finally:
            actor_service.reset(who)
            workspace_service.reset(token)


app.add_middleware(_WorkspaceMiddleware)
# Added last, so it is the outermost layer. Only this computer, its own pages and its own host name reach the API,
# which blocks DNS rebinding and cross-site requests.
app.add_middleware(local_guard.LocalGuard)


@app.on_event('startup')
def _warm_layout_engines() -> None:
    threading.Thread(target=app_paths.clean_temp, daemon=True, name='temp-clean').start()
    # The Design tab's engines take many seconds to import, so start them now, not when the tab is first opened.
    if not os.environ.get('QUDES_NO_WARM'):
        threading.Thread(target=layout_manager.warm, daemon=True, name='layout-warm').start()
    # Sends unsynced bug reports and feature requests to GitHub whenever it can.
    reports_service.start_background()
    if not os.environ.get('QUDES_NO_WARM'):
        threading.Thread(target=_warm_first_calls, daemon=True, name='first-calls-warm').start()
    from backend.services.tracker import store as tracker_store

    # Drops the Simulation Tracker's unsaved runs older than 30 days.
    tracker_store.prune_soon()


def _warm_first_calls() -> None:
    """Warm up what the first visit to a page would otherwise wait for.

    That is the Modules' solver imports (a few seconds on the first Transmon or scqubits call) and the local Palace
    check (a few seconds while WSL starts).
    """
    import importlib

    for name in ('backend.services.transmon.targets', 'backend.services.transmon.coherence', 'scqubits'):
        try:
            importlib.import_module(name)
        except Exception:  # noqa: BLE001 - this is only a warm-up
            pass
    from backend.services.palace import local as palace_local

    palace_local.warm()


app.include_router(system.router)
app.include_router(reports.router)
app.include_router(design.router)
app.include_router(schematic.router)
app.include_router(layout.router)
app.include_router(gdsfab.router)
app.include_router(gdsimport.router)
app.include_router(drc.router)
app.include_router(foundry.router)
app.include_router(sketch.router)
app.include_router(sim.router)
app.include_router(lom.router)
app.include_router(results.router)
app.include_router(palace.router)
app.include_router(mesh.router)
app.include_router(modules.router)
app.include_router(meander_design.router)
app.include_router(squadds.router)
app.include_router(qcap.router)
app.include_router(gds_source.router)
app.include_router(tracker.router)
app.include_router(tutorials.router)
app.include_router(optional_tools.router)
app.include_router(jobs.router)  # /api/jobs/busy: the launcher waits on it before it restarts this backend
app.include_router(assistant.bridge_router)
app.include_router(assistant.mcp_router)  # /mcp: the app's tools for Claude Code


def mount_assistant_sessions(target: FastAPI, separate: bool) -> None:
    """The sidebar's Claude Code sessions: here, or - `separate` - left out because assistant_server.py (its own
    process, never auto-reloaded) runs them, so a restart of this backend does not end the chats."""
    if separate:
        return
    target.include_router(assistant.sessions_router)

    @target.on_event('shutdown')
    def _stop_assistant_sessions() -> None:
        assistant.shutdown()  # the sidebar's Claude Code processes end with the backend that runs them


mount_assistant_sessions(app, bool(os.environ.get('ANSYS_SIM_ASSISTANT_PORT')))


def mount_hpc(target: FastAPI, separate: bool) -> None:
    """The routes that need the cluster login: here, or - `separate` - left out because hpc_server.py (its own
    process, never auto-reloaded) serves them, so a restart of this backend does not log the user out of the HPC."""
    if not separate:
        target.include_router(hpc.router)
        target.include_router(palace.hpc_router)


mount_hpc(app, bool(os.environ.get('ANSYS_SIM_HPC_PORT')))
