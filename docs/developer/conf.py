"""Sphinx configuration for the QuDeS developer documentation.

Build from the repository root (see README.md in this folder):

    .docs-venv\\Scripts\\python.exe -m sphinx -b html docs/developer docs/developer/_build/html

autodoc imports the backend modules. Their third-party packages (numpy, scipy, shapely, FastAPI, pydantic, ...) come
from the app's own environment: set QUDES_DOCS_SITE to its site-packages folder (several folders may be joined with
os.pathsep). Without it, the site-packages of a ``.venv`` in the repository root is used when there is one. The heavy or
Windows-only packages listed in ``autodoc_mock_imports`` are never imported, so the build stays light.
"""
from __future__ import annotations

import os
import site
import sys
import tomllib
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]  # the repository: pyproject.toml, backend/, frontend/

# --- import path -------------------------------------------------------------------------------------------------------

# The repository root first, so `import backend` finds this checkout.
sys.path.insert(0, str(ROOT))


def _site_packages() -> list[Path]:
    """The folders that hold the app's third-party packages, from QUDES_DOCS_SITE or the repository's .venv."""
    env = os.environ.get('QUDES_DOCS_SITE', '').strip()
    if env:
        return [Path(p) for p in env.split(os.pathsep) if p.strip()]
    for candidate in (ROOT / '.venv' / 'Lib' / 'site-packages',):  # Windows layout
        if candidate.is_dir():
            return [candidate]
    return sorted((ROOT / '.venv' / 'lib').glob('python3*/site-packages'))  # Linux and macOS layout


SITE_PACKAGES = [p for p in _site_packages() if p.is_dir()]
# Appended, not prepended: Sphinx, docutils and Jinja2 come from the docs environment, the rest from the app's.
# addsitedir also reads the folder's .pth files (editable installs, pywin32's extra folders).
for _p in SITE_PACKAGES:
    site.addsitedir(str(_p))

# --- keep imports from touching the app's data ---------------------------------------------------------------------------

# Importing some backend modules creates folders (backend/services/app_paths.py). Point all of them at a scratch
# folder inside _build, and turn off the startup work, before autodoc imports anything.
_SCRATCH = HERE / '_build' / '.qudes_data'
os.environ.setdefault('QUDES_DATA_DIR', str(_SCRATCH))
os.environ.setdefault('ANSYS_SIM_STATE_DIR', str(_SCRATCH / 'state'))
os.environ.setdefault('QUDES_DRC_VAULT', str(_SCRATCH / 'drc_vault'))
os.environ.setdefault('QUDES_TEMP_DIR', str(_SCRATCH / 'tmp'))
os.environ.setdefault('QUDES_NO_WARM', '1')
os.environ.setdefault('QUDES_NO_NATIVE_DIALOGS', '1')
os.environ.setdefault('MPLBACKEND', 'Agg')

# --- project -------------------------------------------------------------------------------------------------------------

with open(ROOT / 'pyproject.toml', 'rb') as _f:
    _pyproject = tomllib.load(_f)

project = 'QuDeS developer guide'
author = 'The QuDeS authors'
copyright = '2026, The QuDeS authors'
release = _pyproject.get('project', {}).get('version', '')
version = release

# --- extensions ----------------------------------------------------------------------------------------------------------

extensions = [
    'sphinx.ext.autodoc',
    'sphinx.ext.autosummary',
    'sphinx.ext.napoleon',
    'sphinx.ext.viewcode',
    'sphinx.ext.intersphinx',
]

templates_path = ['_templates']
exclude_patterns = ['_build', 'README.md', '.gitignore']
root_doc = 'index'
language = 'en'

# autosummary writes one page per module (api/generated/, not under version control).
autosummary_generate = True
autosummary_imported_members = False

autodoc_member_order = 'bysource'
autodoc_typehints = 'signature'
autodoc_preserve_defaults = True

# Packages that are heavy to import (Qt, CUDA), Windows-only, or live in other environments (the layout sidecar under
# tools/layout_env, the mesh environment, the Palace bundle's own modules). autodoc replaces them with stand-ins.
autodoc_mock_imports = [
    # Qiskit Metal pulls in Qt and takes seconds to import
    'qiskit_metal',
    'PySide2',
    'PySide6',
    # Ansys AEDT scripting
    'pyaedt',
    'ansys',
    # QCap's graph network
    'torch',
    # Windows-only modules (pywin32, pywinpty) and their POSIX counterpart
    'win32api',
    'win32con',
    'win32gui',
    'win32process',
    'win32com',
    'pywintypes',
    'pythoncom',
    'winpty',
    'ptyprocess',
    # the layout sidecar environment (tools/layout_env)
    'gdsfactory',
    'gdswell',
    'qpdk',
    # the mesh environment
    'gmsh',
    'meshwell',
    'meshio',
    # modules shipped inside a Palace bundle, imported by the runner on the cluster
    'qudes_palace_config',
    'qudes_mesh',
    'qudes_palace_rf',
    'qudes_palace_fields',
]

if not SITE_PACKAGES:
    # No app environment: mock its packages too. Pages still build, but members made by decorators from mocked
    # packages (FastAPI routes, numba kernels) are missing. README.md explains how to point at the real environment.
    autodoc_mock_imports += [
        'numpy', 'scipy', 'shapely', 'fastapi', 'pydantic', 'starlette', 'uvicorn', 'skrf', 'klayout', 'numba',
        'matplotlib', 'gdstk', 'pandas', 'paramiko', 'scqubits', 'packaging', 'mcp', 'squadds', 'huggingface_hub',
        'datasets',
    ]

# NumPy-style docstrings only.
napoleon_google_docstring = False
napoleon_numpy_docstring = True
napoleon_use_rtype = True
napoleon_use_param = True
# Dataclass and NamedTuple fields are listed by autodoc already; render the NumPy 'Attributes' sections as
# instance variables so each field is not documented twice (duplicate object description warnings).
napoleon_use_ivar = True

# The same short class name exists in several packages, so a bare :class:`Name` in a docstring is ambiguous. Sphinx picks
# one match anyway; the warning only says there were several.
suppress_warnings = ['ref.python']

intersphinx_mapping = {
    'python': ('https://docs.python.org/3', None),
    'numpy': ('https://numpy.org/doc/stable/', None),
    'scipy': ('https://docs.scipy.org/doc/scipy/', None),
}
intersphinx_timeout = 10
# A failed inventory download is a warning, which ``-W`` turns into an error. Set QUDES_DOCS_OFFLINE=1 (CI does) to skip
# the cross-links to the Python, NumPy and SciPy manuals so a network hiccup cannot fail the build.
if os.environ.get('QUDES_DOCS_OFFLINE', '').strip() not in ('', '0'):
    intersphinx_mapping = {}

# --- HTML ----------------------------------------------------------------------------------------------------------------

try:
    import furo  # noqa: F401

    html_theme = 'furo'
except ImportError:
    html_theme = 'alabaster'

html_title = f'QuDeS {release} developer guide'
html_show_sourcelink = False
