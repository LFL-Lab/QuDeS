"""The open browser tabs as the sidebar's Claude Code sessions see them.

Each tab keeps one socket (``/api/assistant/events``) to wherever the sessions run. That is the assistant host process
(``assistant_server.py``), or the main backend when there is none. Over it a tab hears which sessions it has and what
state they are in (``terminal.py``), and it reports the page it is on, for Claude Code's status line. The messages
are::

    backend -> tab   {type: 'sessions', host, sessions, resumable}   on connect: what runs for this tab, what can
                     reopen, and which process runs them (a new one: the chats the tab showed were ended by a restart)
                     {type: 'term', id, title, state, message, ...}   a session's new state
    tab -> backend   {type: 'page', page}

This is kept apart from ``bridge.py`` (the tools that run in a tab), because that one lives with the MCP server in the
main backend, which restarts on code changes, and the sessions must not.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any


@dataclass
class Tab:
    """One connected browser tab: its id, workspace, socket sender and current page."""

    id: str
    workspace: str
    send: Any  # async (dict) -> None
    page: str = ''
    seen: float = field(default_factory=time.time)


_tabs: dict[str, Tab] = {}


def open_tabs() -> set[str]:
    """Return the ids of the connected tabs."""
    return set(_tabs)


def page_of(tab_id: str) -> str:
    """Return the page the tab shows, or '' for an unknown tab."""
    tab = _tabs.get(tab_id)
    if tab:
        return tab.page
    return ''


def attach(tab: Tab) -> None:
    """Register a newly connected tab, replacing an older connection of the same tab."""
    _tabs[tab.id] = tab


def detach(tab: Tab) -> None:
    """Forget a closed tab, unless a newer connection of it has replaced it."""
    if _tabs.get(tab.id) is tab:
        del _tabs[tab.id]


def on_message(tab: Tab, msg: dict) -> None:
    """Handle one message from a tab, which only reports its page."""
    tab.seen = time.time()
    if msg.get('type') == 'page':
        tab.page = str(msg.get('page') or '')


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
