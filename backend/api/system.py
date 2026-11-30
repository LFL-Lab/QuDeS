"""System routes: the health check and the environment facts shown on the Home page."""
import platform
import socket
import tomllib
from pathlib import Path
from importlib.metadata import PackageNotFoundError, version

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter(prefix='/api', tags=['system'])

_ROOT = Path(__file__).resolve().parents[2]


def app_version() -> str:
    """Return the version of the running app.

    Returns
    -------
    str
        The installed build, such as '0.9.0+20260928.1441', read from the VERSION file the installers add. From a
        source checkout it is the project version with '+dev'. 'unknown' when neither can be read.
    """
    try:
        installed = (_ROOT / 'VERSION').read_text(encoding='utf-8').strip()
        if installed:
            return installed
    except OSError:
        pass
    try:
        project = tomllib.loads((_ROOT / 'pyproject.toml').read_text(encoding='utf-8'))['project']['version']
        return f'{project}+dev'
    except (OSError, KeyError, tomllib.TOMLDecodeError):
        return 'unknown'


class HealthResponse(BaseModel):
    ok: bool


class InfoResponse(BaseModel):
    app_version: str
    python_version: str
    qiskit_metal_version: str | None
    pyaedt_version: str | None
    lan_ip: str | None


def _guess_lan_ipv4() -> str | None:
    """Best-effort LAN IPv4 address (for reaching this machine from another device)."""
    try:
        # Connecting a UDP socket sends nothing; it only makes the OS pick the outgoing interface.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(('8.8.8.8', 80))
            return sock.getsockname()[0]
    except OSError:
        return None


def _pkg_version(name: str) -> str | None:
    """Return an installed package's version from its metadata, or None when it is not installed.

    Importing qiskit_metal or pyaedt just to ask would add seconds to every /info call.
    """
    try:
        return version(name)
    except PackageNotFoundError:
        return None


@router.get('/health', response_model=HealthResponse)
def health() -> HealthResponse:
    """Answer that the backend is up."""
    return HealthResponse(ok=True)


@router.get('/info', response_model=InfoResponse)
def info() -> InfoResponse:
    """Report the app, Python and solver package versions and the LAN address."""
    return InfoResponse(
        app_version=app_version(),
        python_version=platform.python_version(),
        qiskit_metal_version=_pkg_version('quantum-metal'),
        pyaedt_version=_pkg_version('pyaedt'),
        lan_ip=_guess_lan_ipv4(),
    )


@router.get('/platform')
def platform_caps() -> dict:
    """What this computer's OS lets the app do (services/platform_caps.py).

    The keys are os, machine, aedt_supported, aedt_note and palace_via_wsl.
    """
    from backend.services import platform_caps as caps

    return caps.caps()
