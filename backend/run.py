"""
Entrypoint for the FastAPI backend, with auto-reload for development.

Usage (from the app folder)::
    uv run python backend/run.py

Environment:

- ANSYS_SIM_WEB_HOST (default 127.0.0.1: only this computer; the network only on purpose, with QUDES_LAN=1)
- ANSYS_SIM_WEB_PORT (default 8767)
- ANSYS_SIM_WEB_RELOAD (default 1; 0 for the installed app's launcher)
"""
import os
from pathlib import Path

import uvicorn

_ROOT_DIR = Path(__file__).resolve().parents[1]


def main() -> None:
    host = os.environ.get('ANSYS_SIM_WEB_HOST', '127.0.0.1')
    port = int(os.environ.get('ANSYS_SIM_WEB_PORT', '8767'))
    uvicorn.run(
        'backend.main:app',
        host=host,
        port=port,
        reload=os.environ.get('ANSYS_SIM_WEB_RELOAD', '1') != '0',
        # Only watch the backend itself - otherwise editing a design script
        # (or a notebook) anywhere else in this folder would restart the server.
        reload_dirs=[str(_ROOT_DIR / 'backend')],
        app_dir=str(_ROOT_DIR),
        # No line per request (the pages poll every second or so): errors and tracebacks still go to the log.
        access_log=False,
    )


if __name__ == '__main__':
    main()
