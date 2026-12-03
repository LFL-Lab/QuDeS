"""The app's saved credentials: API keys and tokens the user gives the Assistant panel for an agent's account
(``agents.py``), and the GitHub token for bug reports (``reports.py``, key ``reports:github_token``).

They are kept in the app's own folder (``user_data/agents/secrets.json``). An agent's values are sent only to the one
agent process that uses them, as the environment variable that agent reads; the reports' token only to GitHub.

On Windows each value is encrypted with DPAPI (``CryptProtectData``) for the signed-in Windows user, so the file is of
no use on another account or computer. Elsewhere the file is written readable by its owner only (0600). The panel is
only ever told whether a value is set, never the value.
"""
from __future__ import annotations

import base64
import json
import os
import sys
import threading
from pathlib import Path

from backend.services import app_paths

_lock = threading.Lock()


def _file() -> Path:
    """Return the path of the secrets file."""
    return app_paths.user_data_dir() / 'agents' / 'secrets.json'


if sys.platform == 'win32':
    import ctypes
    from ctypes import wintypes

    class _Blob(ctypes.Structure):
        """DPAPI's DATA_BLOB."""

        _fields_ = [('cbData', wintypes.DWORD), ('pbData', ctypes.POINTER(ctypes.c_char))]

    _crypt32 = ctypes.windll.crypt32
    _kernel32 = ctypes.windll.kernel32
    _ENTROPY = b'QuDeS assistant agent account'
    _CRYPTPROTECT_UI_FORBIDDEN = 0x1  # fail rather than show a prompt: the backend has no desktop to show it on
    _SEALED_PREFIX = 'dpapi:'

    def _blob_of(data: bytes) -> _Blob:
        """Return a DATA_BLOB pointing at a copy of `data`."""
        buffer = ctypes.create_string_buffer(data, len(data))
        return _Blob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char)))

    def _call(fn, data: bytes) -> bytes:
        """Run CryptProtectData or CryptUnprotectData `fn` on `data` and return the result."""
        source = _blob_of(data)
        entropy = _blob_of(_ENTROPY)
        result = _Blob()
        if not fn(ctypes.byref(source), None, ctypes.byref(entropy), None, None, _CRYPTPROTECT_UI_FORBIDDEN,
                  ctypes.byref(result)):
            raise OSError(f'DPAPI failed ({ctypes.GetLastError()})')
        try:
            return ctypes.string_at(result.pbData, result.cbData)
        finally:
            _kernel32.LocalFree(result.pbData)

    def _seal(text: str) -> str:
        """Return `text` encrypted for the current Windows user, as stored in the file."""
        sealed = _call(_crypt32.CryptProtectData, text.encode('utf-8'))
        return _SEALED_PREFIX + base64.b64encode(sealed).decode('ascii')

    def _open(stored: str) -> str:
        """Return the plain text of a stored value. A value stored unencrypted is returned as it is."""
        if not stored.startswith(_SEALED_PREFIX):
            return stored
        sealed = base64.b64decode(stored[len(_SEALED_PREFIX):])
        return _call(_crypt32.CryptUnprotectData, sealed).decode('utf-8')
else:
    def _seal(text: str) -> str:
        """Return `text` as stored in the file (the file's 0600 mode protects it)."""
        return text

    def _open(stored: str) -> str:
        """Return the plain text of a stored value."""
        return stored


def _read() -> dict[str, str]:
    """Return the stored values by key, or {} when the file is missing or unreadable."""
    try:
        data = json.loads(_file().read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {key: value for key, value in data.items() if isinstance(key, str) and isinstance(value, str)}


def _write(data: dict[str, str]) -> None:
    """Replace the file with `data`, through a temporary file so a crash never leaves half a file."""
    path = _file()
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix('.tmp')
    temporary.unlink(missing_ok=True)
    # Created with owner-only access from the start, so the file is never readable by others, even for a moment.
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w', encoding='utf-8') as handle:
        handle.write(json.dumps(data, indent=2))
    os.replace(temporary, path)


def get(key: str) -> str | None:
    """Return the value stored under `key`, or None when it is not set or cannot be decrypted."""
    with _lock:
        stored = _read().get(key)
    if not stored:
        return None
    try:
        return _open(stored)
    except (OSError, ValueError):  # another Windows user's value, or a damaged file: as if not set
        return None


def keys() -> list[str]:
    """Return the keys that have a value stored."""
    with _lock:
        return sorted(_read())


def put(key: str, value: str | None) -> None:
    """Set one value, or remove it when `value` is None or ''."""
    with _lock:
        data = _read()
        if value:
            data[key] = _seal(value)
        else:
            data.pop(key, None)
        _write(data)
