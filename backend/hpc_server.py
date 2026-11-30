"""The HPC server, the one process that owns the SSH login to the cluster.

The login is an authenticated paramiko transport, set up with a password or a key, and it exists only in memory. Inside the main backend it would be lost whenever that backend restarts,
which in development happens on every saved code change, and each loss needs a new login. So the HPC routes
can run here instead, in a small process that is never auto-reloaded and restarts only when stopped on purpose::

    uv run python backend/hpc_server.py      # port ANSYS_SIM_HPC_PORT, default 8768

It serves exactly what needs the login: ``/api/hpc/*`` (terminal, jobs, files, queue) and
``/api/palace/submit-bundle``. Everything else stays in the main backend.

The desktop launcher starts both processes and sets ``ANSYS_SIM_HPC_PORT`` for both, and for Vite, which then proxies
those paths here. The main backend leaves the HPC routes out when that variable is set (``backend/main.py``). Without
it, the main backend serves them itself.

Like the rest of the HPC API, the server answers only this computer (``api/hpc.py: local_only``; the real client comes
from Vite's X-Forwarded-For). Job records live in a file (``services/hpc.py``), so both processes share them and they
survive a restart of either.
"""
import os
import sys
from pathlib import Path

_ROOT_DIR = Path(__file__).resolve().parents[1]
if str(_ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(_ROOT_DIR))

import uvicorn
from fastapi import FastAPI

from backend.services import app_paths, local_guard

# Keep every temp file of the app in the app folder. This must run before anything creates one.
app_paths.use_app_temp()

from backend.api import hpc, palace
from backend.services import hpc as hpc_service

DEFAULT_PORT = 8768

app = FastAPI(title='QuDeS - HPC', version='0.1.0')
app.add_middleware(local_guard.LocalGuard)  # only this computer and its own pages (services/local_guard.py)
app.include_router(hpc.router)
app.include_router(palace.hpc_router)


@app.get('/api/hpc-server/health')
def health() -> dict:
    """The launcher waits for this before it opens the app; it says nothing about the cluster login."""
    return {'ok': True, 'login': hpc_service.session.status()['state']}


def main() -> None:
    """Serve the HPC routes until the process is stopped."""
    uvicorn.run(
        app,
        host=os.environ.get('ANSYS_SIM_HPC_HOST', '127.0.0.1'),  # only the Vite proxy talks to it
        port=int(os.environ.get('ANSYS_SIM_HPC_PORT') or DEFAULT_PORT),
        # The login must outlive code edits, which is the reason this process exists.
        reload=False,
        # The pages poll and the terminal socket is long-lived, so access lines would fill the log.
        # Errors are still logged.
        access_log=False,
    )


if __name__ == '__main__':
    main()
