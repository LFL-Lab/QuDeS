"""The workspace a request belongs to.

Browser tabs of the app are connected by default. They share one workspace, ``main``, so they see the same work. A tab
the user keeps separate has a workspace of its own and names it on every request in the ``X-QuDeS-Workspace`` header,
which the frontend's api client sets.

The state the backend keeps per user, such as the design loaded in Simulate with its edit history, is then kept per
workspace (see design_loader.py). What there is only one of on the machine, such as the AEDT job queue and the HPC
login, stays shared by every workspace.
"""
from __future__ import annotations

import contextvars
import re

MAIN = 'main'
HEADER = 'x-qudes-workspace'
_ID = re.compile(r'^[A-Za-z0-9_-]{1,40}$')
_current: contextvars.ContextVar[str] = contextvars.ContextVar('qudes_workspace', default=MAIN)


def clean(raw: str | None) -> str:
    """Return the workspace id from a header value, or the main one when it is missing or not a plain id."""
    raw = (raw or '').strip()
    if _ID.match(raw):
        return raw
    return MAIN


def current() -> str:
    """Return the workspace of the running request."""
    return _current.get()


def use(raw: str | None) -> contextvars.Token:
    """Make `raw` the workspace of the running request and of what it runs in the thread pool.

    Returns
    -------
    contextvars.Token
        Pass it to :func:`reset` when the request ends.
    """
    return _current.set(clean(raw))


def reset(token: contextvars.Token) -> None:
    """Restore the workspace that was current before :func:`use`."""
    _current.reset(token)
