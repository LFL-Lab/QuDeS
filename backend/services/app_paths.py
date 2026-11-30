"""Where the app keeps what the user makes and sets.

Everything lives inside the app folder: the repository when run from a checkout, the install folder when installed.
Nothing goes in the user's home folder or the system temp folder. The layout is::

    <app>/custom_components/      components: the user's and the Component Builder's (designs/*.sketch.json, metal/,
                                  gdsfactory/, gdswell/); under version control
    <app>/design_templates/       the Design tab's templates (Save as template / New from template), all the user's,
                                  since none ship with the app; under version control
    <app>/user_data/layouts/      saved designs, GDS and AEDT projects (the Design tab's Save / Open folder)
    <app>/user_data/schematics/   saved schematics
    <app>/user_data/settings/     site.json, the GitHub token, unsent bug reports
    <app>/user_data/drc_vault/    the foundries' DRC rule decks (<id>.json)
    <app>/user_data/foundries/    the foundry profiles (<id>.json)
    <app>/user_data/logs/         the launcher's logs
    <app>/user_data/state/        working state: the Simulate page's loaded design, the HPC job list and known hosts,
                                  the layout engine's working folder, DRC output
    <app>/user_data/squadds/      the SQuADDS database (downloaded on request) and every cache of the libraries that
                                  read it (Hugging Face, matplotlib, numba, their temp files)
    <app>/user_data/tracker/      the Simulation Tracker: a record of every simulation run, with snapshots of its inputs
    <app>/user_data/tmp/          the temp folder of the app and of every program it starts (AEDT, gmsh, Julia, Node);
                                  see :func:`use_app_temp`

Once the DRC service is installed (backend/drc_service.py), the rule decks are read only by the service's own account,
never by the app or an agent. Windows locks the folder in place, while Linux and macOS move the decks into the
service's vault.

Environment variables move folders. ``QUDES_DATA_DIR`` moves user_data and ``QUDES_DRC_VAULT`` the DRC rule decks.
``QUDES_SKETCH_DIR``, ``QUDES_TEMPLATE_DIR``, ``QUDES_LAYOUT_DIR``, ``QUDES_SCHEMATIC_DIR``, ``QUDES_SQUADDS_DIR``,
``QUDES_REPORTS_DIR``, ``QUDES_FOUNDRIES``, ``QUDES_TRACKER_DIR`` and ``QUDES_TEMP_DIR`` move one folder each, and
``ANSYS_SIM_STATE_DIR`` moves the state folder.
"""
from __future__ import annotations

import os
import shutil
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

_SECONDS_PER_DAY = 86400


def components_dir() -> Path:
    """The custom components folder (``QUDES_SKETCH_DIR``)."""
    return Path(os.environ.get('QUDES_SKETCH_DIR') or ROOT / 'custom_components')


def templates_dir() -> Path:
    """The Design tab's templates (<name>.design.json), kept with the code under version control."""
    return Path(os.environ.get('QUDES_TEMPLATE_DIR') or ROOT / 'design_templates')


def user_data_dir() -> Path:
    """The user_data folder (``QUDES_DATA_DIR``)."""
    return Path(os.environ.get('QUDES_DATA_DIR') or ROOT / 'user_data')


def settings_dir() -> Path:
    """The settings folder: site.json, report_token, reports/."""
    return user_data_dir() / 'settings'


def drc_drop_dir() -> Path:
    """Where the user puts the DRC rule decks, user_data/drc_vault.

    On Windows the DRC service locks them in place. On Linux and macOS its setup moves them out of here into the
    service's own vault.
    """
    return user_data_dir() / 'drc_vault'


def drc_service_marker() -> Path:
    """The service.json the DRC service's setup writes when it finishes.

    The writers are packaging/windows/drc-service-install.ps1 and packaging/drc_service_install.py.
    """
    return user_data_dir() / 'state' / 'qudes_drc' / 'service.json'


def drc_vault_dir() -> Path:
    """The folder of DRC rule decks (services/drc.py), one <ruleset id>.json or .qdeck each.

    Notes
    -----
    The first that applies wins:

    1. ``$QUDES_DRC_VAULT``, which is what the service is told.
    2. The ``vault`` the service's setup reports in service.json (Linux /var/lib/qudes-drc/vault, macOS
       /Library/Application Support/QuDeS-DRC/vault).
    3. The drop folder, on Windows and before any setup.
    """
    env = os.environ.get('QUDES_DRC_VAULT')
    if env:
        return Path(env)
    try:
        import json

        vault = json.loads(drc_service_marker().read_text(encoding='utf-8-sig')).get('vault')
        if vault:
            return Path(vault)
    except (OSError, ValueError, AttributeError):
        pass
    return drc_drop_dir()


def foundries_dir() -> Path:
    """The foundry profiles (services/foundry.py), one ``<foundry id>.json`` each.

    ``$QUDES_FOUNDRIES`` when set, else ``user_data/foundries``.
    """
    return Path(os.environ.get('QUDES_FOUNDRIES') or user_data_dir() / 'foundries')


def layouts_dir() -> Path:
    """The saved designs folder (``QUDES_LAYOUT_DIR``)."""
    return Path(os.environ.get('QUDES_LAYOUT_DIR') or user_data_dir() / 'layouts')


def schematics_dir() -> Path:
    """The saved schematics folder (``QUDES_SCHEMATIC_DIR``)."""
    return Path(os.environ.get('QUDES_SCHEMATIC_DIR') or user_data_dir() / 'schematics')


def squadds_dir() -> Path:
    """The SQuADDS database and the caches of the libraries that read it (services/squadds)."""
    return Path(os.environ.get('QUDES_SQUADDS_DIR') or user_data_dir() / 'squadds')


def logs_dir() -> Path:
    """The launcher's logs folder."""
    return user_data_dir() / 'logs'


def tracker_dir() -> Path:
    """The Simulation Tracker's records (services/tracker): one JSON file per run, and the snapshots."""
    return Path(os.environ.get('QUDES_TRACKER_DIR') or user_data_dir() / 'tracker')


def temp_dir() -> Path:
    """The app's temp folder (``QUDES_TEMP_DIR``)."""
    return Path(os.environ.get('QUDES_TEMP_DIR') or user_data_dir() / 'tmp')


def use_app_temp() -> Path:
    """Make user_data/tmp the temp folder of this process and of every program it starts.

    It sets ``tempfile.tempdir`` and the TMP, TEMP and TMPDIR variables. The backend and the HPC server call it first
    thing, and the launcher sets the same variables.

    Returns
    -------
    Path
        The temp folder.
    """
    folder = temp_dir()
    folder.mkdir(parents=True, exist_ok=True)
    for name in ('TMP', 'TEMP', 'TMPDIR'):
        os.environ[name] = str(folder)
    tempfile.tempdir = str(folder)
    return folder


def clean_temp(days: float = 7) -> int:
    """Remove leftovers of runs that stopped without cleaning up.

    Both the temp folder and the SQuADDS worker's own temp folder (squadds/tmp) are swept. Only entries older than
    `days` go, so a job running now keeps its files. Entries still in use are skipped and tried again next time.

    Parameters
    ----------
    days : float
        Minimum age of an entry to remove, in days.

    Returns
    -------
    int
        How many entries were removed.
    """
    cutoff = time.time() - days * _SECONDS_PER_DAY
    removed = 0
    for folder in (temp_dir(), squadds_dir() / 'tmp'):
        if not folder.is_dir():
            continue
        for item in folder.iterdir():
            try:
                if item.lstat().st_mtime > cutoff:
                    continue
                if item.is_dir() and not item.is_symlink():
                    shutil.rmtree(item)
                else:
                    item.unlink()
                removed += 1
            except OSError:
                pass
    return removed


def state_dir() -> Path:
    """The app's working state folder (``ANSYS_SIM_STATE_DIR``): design cache, HPC jobs and so on."""
    env = os.environ.get('ANSYS_SIM_STATE_DIR')
    if env:
        return Path(env)
    return user_data_dir() / 'state'
