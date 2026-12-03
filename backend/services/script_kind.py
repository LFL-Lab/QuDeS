"""Decide which toolchain a design script belongs to, and where it runs.

``metal``
    Qiskit Metal. The script runs in design_worker.py in the app's own interpreter.
``layout``
    gdswell or gdsfactory. The script runs in layout_worker.py in the Python 3.13 sidecar environment under
    tools/layout_env, because gdswell requires Python 3.13.

The kind comes from what the script imports, looking into the sibling modules next to it as well, since custom
components usually live there. A directive in the first lines wins over everything::

    # qudes: gdswell

The directive also accepts gdsfactory, layout, metal, qiskit-metal and devicelayout. A devicelayout script (the Design
tab writes one for a DeviceLayout.jl design) runs in the layout environment and calls Julia itself.
"""
from __future__ import annotations

import ast
import os
import re
import sys
from pathlib import Path

METAL = 'metal'
LAYOUT = 'layout'

_ROOT_DIR = Path(__file__).resolve().parents[2]
LAYOUT_ENV_DIR = _ROOT_DIR / 'tools' / 'layout_env'

_METAL_MODULES = {'qiskit_metal'}
_LAYOUT_MODULES = {'gdswell', 'gdsfactory', 'kfactory', 'qpdk'}
_DIRECTIVE = re.compile(r'^\s*#\s*qudes\s*:\s*([\w\- ]+?)\s*$', re.IGNORECASE)
_DIRECTIVE_KINDS = {'metal': METAL, 'qiskit-metal': METAL, 'qiskit_metal': METAL,
                    'gdswell': LAYOUT, 'gdsfactory': LAYOUT, 'layout': LAYOUT, 'devicelayout': LAYOUT}
_MAX_DEPTH = 3  # how many files deep sibling imports are followed
_HEAD_LINES = 10  # how many first lines may hold a ``# qudes:`` directive


def _imports(source: str) -> set[str]:
    """Return the top-level names of the modules a source imports, or an empty set when it does not parse.

    A relative ``from . import sibling`` contributes the sibling's name, and ``from .sibling import name`` the sibling's.
    """
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return set()
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(a.name.split('.')[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            names.add(node.module.split('.')[0])
        elif isinstance(node, ast.ImportFrom) and node.level:
            names.update(a.name.split('.')[0] for a in node.names)
            if node.module:
                names.add(node.module.split('.')[0])
    return names


def detect(script: Path) -> str:
    """Return 'metal' or 'layout' for a design script.

    A ``# qudes:`` directive in the first lines decides. Otherwise the imports do, and a script that imports neither
    toolchain, or both, defaults to Metal. An unreadable script is Metal too.
    """
    try:
        head = script.read_text(encoding='utf-8', errors='replace').splitlines()[:_HEAD_LINES]
    except OSError:
        return METAL
    for line in head:
        match = _DIRECTIVE.match(line)
        if match and match.group(1).lower() in _DIRECTIVE_KINDS:
            return _DIRECTIVE_KINDS[match.group(1).lower()]
    names = _all_imports(script, script.parent, set(), 0)
    uses_metal, uses_layout = bool(names & _METAL_MODULES), bool(names & _LAYOUT_MODULES)
    if uses_layout and not uses_metal:
        return LAYOUT
    return METAL


def _all_imports(path: Path, folder: Path, seen: set[Path], depth: int) -> set[str]:
    """Return every module the script imports, and the ones its sibling modules import.

    Siblings are followed up to ``_MAX_DEPTH`` files deep. A toolchain library module itself is never looked into.
    """
    if path in seen or depth > _MAX_DEPTH:
        return set()
    seen.add(path)
    try:
        names = _imports(path.read_text(encoding='utf-8', errors='replace'))
    except OSError:
        return set()
    found = set(names)
    for name in names - _METAL_MODULES - _LAYOUT_MODULES:
        sibling = folder / f'{name}.py'
        if sibling.is_file():
            found |= _all_imports(sibling, folder, seen, depth + 1)
    return found


def tool_of(script: Path) -> str:
    """Return the Design tab's tool a script is written for: 'metal', 'gdswell', 'gdsfactory' or 'devicelayout'.

    A ``# qudes:`` line decides, else what the script imports: a script that imports gdswell is gdswell, and any
    other layout script is gdsfactory. Only the directive makes a script 'devicelayout'.
    """
    try:
        head = script.read_text(encoding='utf-8', errors='replace').splitlines()[:_HEAD_LINES]
    except OSError:
        head = []
    for line in head:
        match = _DIRECTIVE.match(line)
        if match:
            word = match.group(1).lower()
            if word in ('gdswell', 'gdsfactory', 'devicelayout'):
                return word
            if _DIRECTIVE_KINDS.get(word) == METAL:
                return METAL
    if detect(script) == METAL:
        return METAL
    names = _all_imports(script, script.parent, set(), 0)
    if 'gdswell' in names:
        return 'gdswell'
    return 'gdsfactory'


def layout_python() -> Path | None:
    """Return the sidecar environment's interpreter, or None if it is not set up.

    ``QUDES_LAYOUT_PYTHON`` overrides the environment under tools/layout_env.
    """
    override = os.environ.get('QUDES_LAYOUT_PYTHON')
    if override:
        python = Path(override)
        return python if python.is_file() else None
    for rel in ('.venv/Scripts/python.exe', '.venv/bin/python'):
        python = LAYOUT_ENV_DIR / rel
        if python.is_file():
            return python
    return None


SETUP_HINT = ('Set it up with Set up on the Design tab, or run `python launcher/layout_setup.py --tool layout-env` '
              '(or point QUDES_LAYOUT_PYTHON at a Python 3.13 interpreter that has gdswell / gdsfactory).')


def interpreter_for(kind: str) -> tuple[str | None, str | None]:
    """Return ``(python executable, error message)`` for a script of `kind`. One of the two is None."""
    if kind == LAYOUT:
        python = layout_python()
        if python is None:
            return None, f'This is a gdswell / gdsfactory script, but the layout environment is not set up. {SETUP_HINT}'
        return str(python), None
    return sys.executable, None
