"""How the app runs a DRC check, and a foundry's check without reading the rules.

The app's own decks, the open QPDK rules in backend/drc_decks/, are public: they are listed and checked in-process
(the `local_*` functions) whatever the service's state, and the service is never asked for them. A vault deck with the
same id replaces a built-in one. The rest of this text is about the vault's decks.

The decks live in the DRC vault (see "where the rules come from" in services/drc.py). Once the DRC service is
installed (Windows: packaging/windows/drc-service-install.ps1; Linux and macOS: packaging/drc_service_install.py),
only its own account can read them. The app sends it the layout over localhost (backend/drc_service.py) and gets back
`drc.public(result)`: rule codes, severities and regions, never a value. Nothing logs in. The service listens on
127.0.0.1 only and anyone on the machine may ask it, since all it answers with is codes and regions.

Before the service is installed (a development checkout, the tests) the vault is an ordinary folder and the same check
runs in-process (the `local_*` functions), with the same public answer. With the vault locked and the service not
running there is no way to check, and the error says so.

The environment variable QUDES_DRC_SERVICE sets the service's address (default http://127.0.0.1:<QUDES_DRC_PORT>,
port 8781).
"""
from __future__ import annotations

import base64
import json
import os
import urllib.error
import urllib.request
from typing import Any

from backend.services import drc
from backend.services.drc import DrcError

PORT = int(os.environ.get('QUDES_DRC_PORT') or 8781)
TIMEOUT_S = 30 * 60  # a check of a big layout


def service_url() -> str:
    """Return the DRC service's base URL, without a trailing slash."""
    return (os.environ.get('QUDES_DRC_SERVICE') or f'http://127.0.0.1:{PORT}').rstrip('/')


class _Down(Exception):
    """Nothing is listening at the service's address."""


_up = {'at': 0.0, 'url': '', 'up': False}  # the last answer to "is anything listening", kept for UP_TTL_S
UP_TTL_S = 5.0
_CONNECT_TIMEOUT_S = 0.5


def _listening() -> bool:
    """Whether anything listens at the service's address, remembered for UP_TTL_S seconds.

    It tries a connect with a short timeout. On Windows a refused local connection takes about 2 s, and since this is
    asked for every check and status poll, the app would otherwise wait seconds while no service runs.
    """
    import socket
    import time
    from urllib.parse import urlsplit

    url = service_url()
    now = time.monotonic()
    if _up['url'] == url and now - _up['at'] < UP_TTL_S:
        return _up['up']
    parts = urlsplit(url)
    try:
        with socket.create_connection((parts.hostname or '127.0.0.1', parts.port or 80), timeout=_CONNECT_TIMEOUT_S):
            up = True
    except OSError:
        up = False
    _up.update(at=now, url=url, up=up)
    return up


def _call(method: str, path: str, body: Any = None, timeout: float = TIMEOUT_S) -> Any:
    """Send one JSON request to the service and return its JSON answer.

    Raises
    ------
    _Down
        When nothing listens at the service's address.
    DrcError
        With the service's error detail, or when it does not answer.
    """
    if not _listening():
        raise _Down
    data = json.dumps(body).encode('utf-8') if body is not None else None
    # Never the app's token: the service does not use it, and the port may belong to another program until it starts.
    headers = {'Content-Type': 'application/json'}
    request = urllib.request.Request(service_url() + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode('utf-8'))
    except urllib.error.HTTPError as exc:
        try:
            detail = json.loads(exc.read().decode('utf-8')).get('detail')
        except ValueError:
            detail = None
        raise DrcError(str(detail or f'The DRC service answered {exc.code}')) from exc
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, ConnectionRefusedError):
            raise _Down from exc
        raise DrcError(f'The DRC service at {service_url()} did not answer: {exc.reason}') from exc
    except ConnectionError as exc:
        raise _Down from exc


def vault_locked() -> bool:
    """Whether the vault is there but this account cannot read it, because it belongs to the DRC service."""
    try:
        os.listdir(drc.vault_dir())
        return False
    except FileNotFoundError:
        return False
    except PermissionError:
        return True


def not_running_text(platform: str | None = None) -> str:
    """Return what to do when the rules are locked for a service that is not running, on this OS."""
    import sys

    platform = platform or sys.platform
    if platform == 'win32':
        return ('The DRC rules are kept for the DRC service, which is not running. Start it (an administrator: '
                'Start-ScheduledTask "QuDeS DRC service"), or install it again with '
                'packaging\\windows\\drc-service-install.ps1.')
    if platform == 'darwin':
        how, again = 'sudo launchctl kickstart system/app.qudes.drc', 'packaging/macos/drc-service-install.sh'
    else:
        how, again = 'systemctl start qudes-drc.service', 'packaging/linux/drc-service-install.sh'
    return (f'The DRC rules are kept for the DRC service, which is not running. Start it with Start DRC service in the '
            f'Design tab (or: {how}), or install it again with {again}.')


def _local(fn, *args):
    """Run a check in-process. The last argument is the check's rule set.

    Raises DrcError when the rule set may be in a vault that belongs to a service that is not running. A built-in rule
    set needs no vault, so it runs anyway.
    """
    if vault_locked() and not drc.builtin(drc.resolve(args[-1]) or ''):
        raise DrcError(not_running_text())
    return fn(*args)


# ---------------------------------------------------------------------- the checks (the service runs these too)
def local_rulesets() -> list[dict]:
    """List the built-in rule sets and those of the vault, read in-process."""
    return drc.rulesets()


def local_design(design: dict, ruleset: str | None) -> dict:
    """Check a built Design-tab layout in-process and return the public answer."""
    resolved = drc.resolve(ruleset)
    deck = drc.load_deck(resolved)
    return drc.public(drc.check_design(design, deck, os.environ.get('QUDES_DRC_WORK')), resolved)


def local_gds(data: bytes, cell_name: str, ruleset: str | None) -> dict:
    """Check a cell of a GDS file (its bytes) in-process and return the public answer.

    A cell that is a submission's top is checked chip by chip (drc.check_cell).
    """
    import klayout.db as db

    resolved = drc.resolve(ruleset)
    deck = drc.load_deck(resolved)
    layout = db.Layout()
    layout.read_bytes(data)
    cell = layout.cell(cell_name)
    if cell is None:
        raise DrcError(f'There is no cell {cell_name!r} in the layout.')
    return drc.public(drc.check_cell(layout, cell, deck), resolved)


# ---------------------------------------------------------------------- what the app calls
def _service_ids() -> list[str] | None:
    """Return the rule sets the service holds, or None when it does not run."""
    try:
        return [entry['id'] for entry in _call('GET', '/rulesets', timeout=30)]
    except _Down:
        return None


def _use_service(ruleset: str | None) -> tuple[bool, str | None]:
    """Return whether a check goes to the service, and the rule set it names.

    A check goes to the service when it runs and holds the rule set (a vault deck, which wins over a built-in one).
    A built-in rule set the service does not hold is checked in-process. With no rule set chosen the default is used,
    and its name is sent so the service does not pick its own.
    """
    held = _service_ids()
    if held is None:
        return False, ruleset
    if ruleset is None and (drc.DEFAULT_RULESET in held or drc.builtin(drc.DEFAULT_RULESET)):
        ruleset = drc.DEFAULT_RULESET
    if ruleset in held or not drc.builtin(ruleset or ''):
        return True, ruleset
    return False, ruleset


def rulesets() -> list[dict]:
    """List the rule sets: the service's vault decks when it runs, and the built-in ones, the default first.

    Without the service the vault is read in-process, and a vault the service owns lists no vault deck.
    """
    try:
        held = _call('GET', '/rulesets', timeout=30)
    except _Down:
        return local_rulesets()
    held = [{'builtin': False, **entry} for entry in held]
    held_ids = {entry['id'] for entry in held}
    every = held + [entry for entry in local_rulesets() if entry['builtin'] and entry['id'] not in held_ids]
    return ([entry for entry in every if entry['id'] == drc.DEFAULT_RULESET]
            + [entry for entry in every if entry['id'] != drc.DEFAULT_RULESET])


def check_design(design: dict, ruleset: str | None) -> dict:
    """Check a built Design-tab layout through the service, or in-process for a built-in set or without a service."""
    service, ruleset = _use_service(ruleset)
    if service:
        return _call('POST', '/check/design', {'design': design, 'ruleset': ruleset})
    return _local(local_design, design, ruleset)


def check_layout(layout, cell_name: str, ruleset: str | None) -> dict:
    """Check a cell of a KLayout layout (a GDS 4 Fab document), sent to the service as GDS when it holds the rules."""
    import klayout.db as db

    options = db.SaveLayoutOptions()
    options.format = 'GDS2'
    data = layout.write_bytes(options)
    service, ruleset = _use_service(ruleset)
    if service:
        body = {'gds': base64.b64encode(data).decode('ascii'), 'cell': cell_name, 'ruleset': ruleset}
        return _call('POST', '/check/gds', body)
    return _local(local_gds, data, cell_name, ruleset)


def status() -> dict:
    """Return ``{service, url, locked}`` for the DRC panel's error and the docs.

    `service` says whether the service answers, and `locked` whether the vault belongs to it.
    """
    try:
        _call('GET', '/health', timeout=5)
        running = True
    except (_Down, DrcError):
        running = False
    return {'service': running, 'url': service_url(), 'locked': vault_locked()}
