"""The optional tools, set up where they are first needed: the layout and mesh environments, Julia with
DeviceLayout.jl and JosephsonCircuits.jl, and Claude Code for the Assistant panel.

A fresh install sets none of them up. A page that needs one asks for it here; the setup runs the steps of
launcher/layout_setup.py (the same the installers and the launcher run) in a thread, one setup at a time, so the app
stays usable meanwhile. Every step is stamped when it is done, so a setup cut short (the app closed, a lost connection)
goes on where it stopped the next time it is asked for, and never stops the rest of the app from starting.
"""
from __future__ import annotations

import collections
import importlib.util
import shutil
import sys
import threading
import time
from types import ModuleType

from backend.services import app_paths

LOG_LINES = 200  # lines of the running setup's output kept for the page
SHOWN_LINES = 40
LAYOUT_TOOLS = ('layout-env', 'devicelayout')  # the tools of the Design tab's engine host (layout/manager.py)

_lock = threading.Lock()
_job: dict = {'tool': None, 'state': 'idle', 'error': None, 'log': collections.deque(maxlen=LOG_LINES)}
_module: ModuleType | None = None


class ToolBusy(RuntimeError):
    """Another optional tool is being set up."""


def setup_module() -> ModuleType:
    """launcher/layout_setup.py, loaded once (it is stdlib only, and the installers run it as a script)."""
    global _module  # pylint: disable=global-statement
    if _module is None:
        path = app_paths.ROOT / 'launcher' / 'layout_setup.py'
        spec = importlib.util.spec_from_file_location('qudes_layout_setup', path)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        _module = module
    return _module


def status() -> dict:
    """Every optional tool with its state ('ready', 'outdated', 'missing'), and the setup running or last run."""
    ls = setup_module()
    tools = [{'id': tool, **info, 'state': ls.state(app_paths.ROOT, tool)} for tool, info in ls.TOOLS.items()]
    with _lock:
        job = {key: _job[key] for key in ('tool', 'state', 'error')}
        job['log'] = list(_job['log'])[-SHOWN_LINES:]
    return {'tools': tools, 'job': job}


def start(tool: str) -> dict:
    """Start setting up `tool`; returns the status. Asking again while it runs changes nothing.

    Raises
    ------
    KeyError
        For an unknown tool.
    ToolBusy
        While another tool is being set up.
    """
    ls = setup_module()
    if tool not in ls.TOOLS:
        raise KeyError(tool)
    with _lock:
        already = _job['state'] == 'running'
        if already and _job['tool'] != tool:
            raise ToolBusy(f"{ls.TOOLS[_job['tool']]['label']} is being set up: wait until it is done.")
        if not already:
            _job.update(tool=tool, state='running', error=None)
            _job['log'].clear()
    if not already:
        threading.Thread(target=_run, args=(tool,), name=f'optional-tool-{tool}', daemon=True).start()
    return status()  # outside the lock, which status() takes


def run_now(tool: str) -> dict:
    """Set up `tool` in this thread (for a caller that waits, the Assistant panel's Install); returns the status.

    Raises
    ------
    KeyError
        For an unknown tool.
    ToolBusy
        While a tool is being set up.
    """
    ls = setup_module()
    if tool not in ls.TOOLS:
        raise KeyError(tool)
    with _lock:
        if _job['state'] == 'running':
            raise ToolBusy(f"{ls.TOOLS[_job['tool']]['label']} is being set up: wait until it is done.")
        _job.update(tool=tool, state='running', error=None)
        _job['log'].clear()
    _run(tool)
    return status()


def _log(line: str) -> None:
    with _lock:
        _job['log'].append(line)


def _run(tool: str) -> None:
    ls = setup_module()
    try:
        if tool in LAYOUT_TOOLS:
            # The Design tab's engine host runs in the layout environment; Windows will not replace files it has open.
            from backend.services.layout import manager

            manager.shutdown()
        problems = ls.ensure(app_paths.ROOT, [tool], None, _log, npm=shutil.which('npm'))
    except Exception as exc:  # noqa: BLE001 - reported on the page, never raised in a thread
        problems = [f'{type(exc).__name__}: {exc}']
    with _lock:
        _job.update(state='error' if problems else 'done', error='\n'.join(problems) or None)
        lines = list(_job['log'])
    try:
        log = app_paths.logs_dir() / 'optional_tools.log'
        with log.open('a', encoding='utf-8') as f:
            f.write(f"\n===== {time.strftime('%Y-%m-%d %H:%M:%S')}  {tool}\n" + '\n'.join(lines + problems) + '\n')
    except OSError:
        pass
