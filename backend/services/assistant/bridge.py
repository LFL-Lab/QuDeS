"""The link from the backend to the open QuDeS browser tabs.

It serves the tools that run in a tab (side 'client' in ``tools.py``: the page, the Design tab's document, the Simulate
settings, the HPC login), and it tells the tabs what changed.

Every open tab keeps one WebSocket here (``/api/assistant/bridge``). A tool call names the tab it comes from (the
sidebar terminal's tab, header ``X-QuDeS-Tab``) and its workspace. The call goes to that tab when it is connected, else
to the tab of the same workspace that was heard from last. The tab runs the tool
(``frontend/src/assistant/clientTools.js``) and answers. The messages are::

    tab -> backend   {type: 'page', page}  {type: 'result', id, content, is_error}
    backend -> tab   {type: 'call', id, name, input}  {type: 'changed', topics}

The tab, workspace and page of a connection arrive as query parameters of the socket.
"""
from __future__ import annotations

import asyncio
import itertools
import time
from dataclasses import dataclass, field
from typing import Any

# A browser-side tool may rebuild a large Qiskit Metal design or run DRC on a big chip, and the user may take a while
# to answer an approval; each can take minutes.
CALL_TIMEOUT_S = 900


class NoTab(RuntimeError):
    """No connected browser tab can run the tool, or the tab went away before it answered."""


@dataclass
class Tab:
    """One connected browser tab: its id, workspace, WebSocket sender, current page and the calls still waiting."""

    id: str
    workspace: str
    send: Any  # async (dict) -> None
    page: str = ''
    seen: float = field(default_factory=time.time)
    pending: dict[str, asyncio.Future] = field(default_factory=dict)


_tabs: dict[str, Tab] = {}
_ids = itertools.count(1)


def tabs() -> list[Tab]:
    """Return the connected tabs."""
    return list(_tabs.values())


def page_of(tab_id: str) -> str:
    """Return the page the tab shows, or '' for an unknown tab."""
    tab = _tabs.get(tab_id)
    if tab:
        return tab.page
    return ''


def attach(tab: Tab) -> None:
    """Register a newly connected tab.

    A tab that connects again under the same id has reloaded, so nobody will answer the calls its old connection still
    had out. They fail at once.
    """
    old = _tabs.get(tab.id)
    if old:
        _fail(old, 'The browser tab reloaded before the tool finished.')
    _tabs[tab.id] = tab


def detach(tab: Tab) -> None:
    """Forget a closed tab and fail the calls it still had out."""
    if _tabs.get(tab.id) is tab:
        del _tabs[tab.id]
    _fail(tab, 'The browser tab was closed before the tool finished.')


def _fail(tab: Tab, why: str) -> None:
    """Fail every call the tab still has out with :class:`NoTab`."""
    for fut in tab.pending.values():
        if not fut.done():
            fut.set_exception(NoTab(why))
    tab.pending.clear()


def on_message(tab: Tab, msg: dict) -> None:
    """Handle one message from a tab: a page change or a tool result."""
    tab.seen = time.time()
    kind = msg.get('type')
    if kind == 'page':
        tab.page = str(msg.get('page') or '')
    elif kind == 'result':
        fut = tab.pending.pop(str(msg.get('id')), None)
        if fut and not fut.done():
            fut.set_result((msg.get('content'), bool(msg.get('is_error'))))


def pick(tab_id: str | None, workspace: str) -> Tab:
    """Return the tab a call goes to.

    That is the named tab when it is connected, else the tab of `workspace` heard from last.

    Raises
    ------
    NoTab
        When neither exists.
    """
    tab = _tabs.get(tab_id or '')
    if tab:
        return tab
    same_workspace = [t for t in _tabs.values() if t.workspace == workspace]
    if not same_workspace:
        raise NoTab('No QuDeS browser tab is open. Ask the user to open the app in the browser (this tool works on the open page).')
    return max(same_workspace, key=lambda t: t.seen)


async def call(name: str, args: dict, tab_id: str | None, workspace: str,
               timeout: float = CALL_TIMEOUT_S) -> tuple[Any, bool]:
    """Run a client tool in a browser tab.

    Returns
    -------
    tuple
        ``(content, is_error)``. A tab that does not answer within ``timeout`` seconds gives an error result.

    Raises
    ------
    NoTab
        When no tab can take the call, or the tab closes or reloads before it answers.
    """
    tab = pick(tab_id, workspace)
    call_id = f'c{next(_ids)}'
    fut = asyncio.get_running_loop().create_future()
    tab.pending[call_id] = fut
    try:
        await tab.send({'type': 'call', 'id': call_id, 'name': name, 'input': args})
        return await asyncio.wait_for(fut, timeout)
    except asyncio.TimeoutError:
        return f'The browser tab did not answer within {timeout:g} s.', True
    finally:
        tab.pending.pop(call_id, None)


async def tell(tab_id: str | None, workspace: str | None, msg: dict) -> None:
    """Send `msg` to one tab, or to every tab of `workspace`, ignoring send errors.

    When `tab_id` is not a connected tab, the message goes to every tab of `workspace`, or to every tab when
    `workspace` is None.
    """
    if tab_id in _tabs:
        targets = [_tabs[tab_id]]
    else:
        targets = [t for t in _tabs.values() if workspace is None or t.workspace == workspace]
    for tab in targets:
        try:
            await tab.send(msg)
        except Exception:  # a tab going away; its own socket handler cleans up
            pass
