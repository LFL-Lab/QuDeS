"""The assistant host, the one process that runs the sidebar's Claude Code sessions.

Each chat is a ``claude`` CLI in a pseudo-terminal owned by the process that started it. Inside the main backend every
chat would end whenever that backend restarts, which in development happens on every saved code change, cutting off
what Claude was doing. So the sessions can run here instead, in a small process that the backend's code changes leave
alone, like the HPC server (``hpc_server.py``)::

    uv run python backend/assistant_server.py      # port ANSYS_SIM_ASSISTANT_PORT, default 8769

The launcher restarts this process only when its own code changes and no chat is busy (the ``busy`` field of the
health route). It first asks the process to end the chats with their record kept (``POST /api/assistant-server/stop``),
and the tabs then reopen them, resumed. ``claude_code.py`` is reloaded in place (``terminal.py``), so changing how chats
start needs no restart.

The process serves what the sessions need: ``/api/assistant/sessions``, the terminals (``/api/assistant/term/<id>``),
Claude Code's hooks, the tabs' session socket (``/api/assistant/events``), status, and the files given to Claude. The
app's MCP server and the bridge that runs the browser-side tools stay in the main backend (``backend/api/assistant.py``),
because the tools act on its state.

The launcher starts both processes and sets ``ANSYS_SIM_ASSISTANT_PORT`` for both, and for Vite, which then proxies
those paths here. The main backend leaves the session routes out when that variable is set. Without it, the main
backend runs the sessions itself.

Like the rest of the assistant, the host answers only this computer (``api/assistant.py: local_only``; the real client
comes from Vite's X-Forwarded-For).
"""
import os
import sys
from pathlib import Path

_ROOT_DIR = Path(__file__).resolve().parents[1]
if str(_ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(_ROOT_DIR))

import uvicorn
from fastapi import Depends, FastAPI

from backend.services import app_paths, local_guard

# Keep every temp file of the app in the app folder. This must run before anything creates one.
app_paths.use_app_temp()

from backend.api import assistant
from backend.services.assistant import terminal

DEFAULT_PORT = 8769

app = FastAPI(title='QuDeS - assistant', version='0.1.0')
app.add_middleware(local_guard.LocalGuard)  # only this computer and its own pages (services/local_guard.py)
app.include_router(assistant.sessions_router)


@app.get('/api/assistant-server/health')
def health() -> dict:
    """The launcher waits for this before it opens the app."""
    return {'ok': True, 'sessions': len(terminal.sessions()), 'busy': terminal.busy()}


@app.post('/api/assistant-server/stop', dependencies=[Depends(assistant.local_only)])
def stop() -> dict:
    """End every chat but keep its record, before the launcher restarts this process.

    The launcher calls this when this process's code changed and no chat is busy. The tabs then reopen the chats,
    resumed, from the new process.
    """
    assistant.shutdown()
    return {'ok': True}


@app.on_event('shutdown')
def _stop_sessions() -> None:
    # The chats end with this process. They reopen, resumed, when it starts again.
    assistant.shutdown()


def main() -> None:
    """Serve the assistant sessions until the process is stopped."""
    uvicorn.run(
        app,
        host=os.environ.get('ANSYS_SIM_ASSISTANT_HOST', '127.0.0.1'),  # only Vite and Claude Code's hooks talk to it
        port=int(os.environ.get('ANSYS_SIM_ASSISTANT_PORT') or DEFAULT_PORT),
        # The chats must outlive code edits, which is the reason this process exists.
        reload=False,
        # No line per request, since the tabs poll. Errors still go to the log.
        access_log=False,
    )


if __name__ == '__main__':
    main()
