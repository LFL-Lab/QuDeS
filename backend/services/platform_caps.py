"""What this computer's OS lets the app do, served at GET /api/platform.

The pages use it to hide or explain what cannot run here.

``aedt_supported``
    Ansys Electronics Desktop runs on Windows and Linux, not on macOS. Without it the Simulate page cannot build or
    solve an AEDT project, and the Results page cannot export results or read EPR from one. A project can still be
    sent to the HPC from the HPC page, and every Palace feature works.
``palace_via_wsl``
    On Windows the local Palace runs inside WSL. On Linux and macOS it is called directly, as a native build named by
    ``palace_local.palace`` in site.json.
"""
from __future__ import annotations

import platform
import sys

AEDT_NOTE = ('Ansys Electronics Desktop does not run on macOS, so AEDT projects cannot be built, solved or exported on '
             'this computer. Use Palace, or send an existing AEDT project to the HPC from the HPC page.')

_OS_NAMES = {'win32': 'windows', 'darwin': 'macos'}


def os_name() -> str:
    """Return 'windows', 'macos' or 'linux'. Any other OS is reported as its ``sys.platform``."""
    if sys.platform in _OS_NAMES:
        return _OS_NAMES[sys.platform]
    if sys.platform.startswith('linux'):
        return 'linux'
    return sys.platform


def aedt_supported() -> bool:
    """Whether Ansys Electronics Desktop can run on this OS."""
    return sys.platform != 'darwin'


def caps() -> dict:
    """Return the platform capabilities as the JSON body of GET /api/platform."""
    supported = aedt_supported()
    return {
        'os': os_name(),
        'machine': platform.machine(),
        'aedt_supported': supported,
        'aedt_note': None if supported else AEDT_NOTE,
        'palace_via_wsl': sys.platform == 'win32',
    }
