"""Who started a request: the person at the page, or the sidebar assistant acting through its tools.

The assistant's requests to the app's API carry the ``X-QuDeS-Actor: assistant`` header (``assistant/app_api.py``),
and the middleware in ``backend/main.py`` makes it the actor of the request. A tool that the MCP server runs itself is
marked in ``tools.run``.

The Simulation Tracker stores the actor with every run (``tracker/track.py``). That way what the assistant computed can
be told apart from what the user did, and checked, since each run keeps its full inputs and outputs. Some things only a
person may do, such as waiving a DRC finding (``drc_runs.waive``), and those refuse the assistant.
"""
from __future__ import annotations

import contextvars

USER = 'user'
ASSISTANT = 'assistant'
HEADER = 'x-qudes-actor'
_current: contextvars.ContextVar[str] = contextvars.ContextVar('qudes_actor', default=USER)


def clean(raw: str | None) -> str:
    """Return ``ASSISTANT`` when `raw` names the assistant, otherwise ``USER``."""
    if (raw or '').strip().lower() == ASSISTANT:
        return ASSISTANT
    return USER


def current() -> str:
    """Return the actor of the running request."""
    return _current.get()


def use(raw: str | None) -> contextvars.Token:
    """Make `raw` the actor of the running request.

    The value is a context variable, so work the request hands to the thread pool sees it too.

    Parameters
    ----------
    raw : str or None
        The ``X-QuDeS-Actor`` header value, if any.

    Returns
    -------
    contextvars.Token
        Pass it to :func:`reset` when the request ends.
    """
    return _current.set(clean(raw))


def reset(token: contextvars.Token) -> None:
    """Restore the actor that was current before the matching :func:`use`."""
    _current.reset(token)
