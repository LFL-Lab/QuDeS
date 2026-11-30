"""Custom gdsfactory and gdswell cells for the Design tab, picked up from a folder per tool.

The cells are the Component Builder's generated ones and your own. Every ``*.py`` file not starting with ``_`` in
``<app>/custom_components/<tool>/`` that lists its cell functions in ``QUDES_CELLS`` shows up in that tool's library
under "Custom". ``QUDES_SKETCH_DIR`` moves ``custom_components``. A hand-written file works the same way::

    import gdsfactory as gf

    @gf.cell
    def my_pad(width: float = 100.0) -> gf.Component:
        ...

    QUDES_CELLS = ['my_pad']

Files are re-read when they change. A file that fails to import, or a cell whose name the PDK already uses, is reported
in the Design tab instead of silently missing. This module runs in the layout environment (engine_host.py).
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

from backend.services.layout import imported_polygons
from backend.services.layout.common import is_listed, library_entry, with_sides
from backend.services.sketch import store

CATEGORY = 'Custom'
# tool -> the expression a generated design script names its library's cells table with
_LIBRARY_TABLES = {'gdsfactory': 'PDK.cells', 'gdswell': 'CELLS'}

# tool -> {path: (mtime, module)}
_loaded: dict[str, dict[str, tuple[float, object]]] = {}
# (tool, cell name) -> the file it is defined in, as of the last load()
_files: dict[tuple[str, str], Path] = {}
# (tool, cell name) -> {option: [side, ...]}: the options that choose sides of an attachment (QUDES_CHOICES)
_choices: dict[tuple[str, str], dict] = {}
# (tool, cell name) -> {option: [side, ...]}: the sides it cannot be on (QUDES_BLOCKED)
_blocked: dict[tuple[str, str], dict] = {}
# (tool, cell name) -> {argument: [value, ...]}: the values it can have (QUDES_SELECT)
_select: dict[tuple[str, str], dict] = {}


def folder(tool: str) -> Path:
    """Return the custom-cell folder of `tool`."""
    return store.tool_dir(tool)


def _module_name(tool: str, path: Path) -> str:
    """Return the module name a custom-cell file is imported under."""
    return f'qudes_custom_{tool}_{path.stem}'


def _import_cached(tool: str, path: Path, seen: dict):
    """Return the module of a custom-cell file, importing it again only when its mtime changed."""
    key = str(path)
    mtime = path.stat().st_mtime
    if key in seen and seen[key][0] == mtime:
        return seen[key][1]
    name = _module_name(tool, path)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    seen[key] = (mtime, module)
    return module


def _per_cell(module, table: str, cell_name: str) -> dict:
    """Return a copy of one cell's entry in a module-level ``{cell name: {...}}`` table, or ``{}``."""
    return dict((getattr(module, table, None) or {}).get(cell_name) or {})


def load(tool: str, taken: set[str] | frozenset = frozenset()) -> tuple[dict, list[str]]:
    """Import the custom cells of `tool`'s folder.

    Parameters
    ----------
    tool : str
        ``'gdsfactory'`` or ``'gdswell'``.
    taken : set of str
        The PDK's cell names. A custom cell with one of these names is refused.

    Returns
    -------
    cells : dict
        Cell name -> cell function.
    warnings : list of str
        One message per file or cell that was left out, and why.
    """
    cells: dict = {}
    # A .sketch.json edited outside the app has its code generated again first.
    warnings: list[str] = store.sync_generated(tool)
    here = folder(tool)
    seen = _loaded.setdefault(tool, {})
    if not here.is_dir():
        return cells, warnings
    if str(here) not in sys.path:
        sys.path.insert(0, str(here))
    for path in sorted(here.glob('*.py')):
        if path.name.startswith('_'):
            continue
        try:
            module = _import_cached(tool, path, seen)
        except BaseException as exc:  # noqa: BLE001 - a broken user file must not break the library
            seen.pop(str(path), None)
            warnings.append(f'{path.name}: {type(exc).__name__}: {exc}')
            continue
        names = getattr(module, 'QUDES_CELLS', None)
        if not names:
            warnings.append(f'{path.name}: lists no cells in QUDES_CELLS')
            continue
        for cell_name in names:
            fn = getattr(module, cell_name, None)
            if not callable(fn):
                warnings.append(f'{path.name}: QUDES_CELLS names {cell_name!r}, which it does not define')
            elif cell_name in taken:
                warnings.append(f'{path.name}: {cell_name!r} is already a cell of the PDK; rename the component')
            elif cell_name in cells:
                warnings.append(f'{path.name}: {cell_name!r} is defined in another file too; this one is left out')
            else:
                cells[cell_name] = fn
                _files[(tool, cell_name)] = path
                _choices[(tool, cell_name)] = _per_cell(module, 'QUDES_CHOICES', cell_name)
                _blocked[(tool, cell_name)] = _per_cell(module, 'QUDES_BLOCKED', cell_name)
                _select[(tool, cell_name)] = _per_cell(module, 'QUDES_SELECT', cell_name)
    for key in [k for k in seen if not Path(k).exists()]:
        seen.pop(key)
    return cells, warnings


def with_select(params: list[dict], select: dict | None) -> list[dict]:
    """Mark the arguments limited to a list of values as type ``'choice'``, a drop-down in the Design tab.

    `select` is ``QUDES_SELECT``, ``{argument: [value, ...]}``, from a Component Builder parameter's values. The value
    is still passed as a number (see common.coerce_params).
    """
    if not select:
        return params
    return [{**p, 'type': 'choice', 'choices': list(select[p['name']])} if p['name'] in select else p for p in params]


def choices_of(tool: str, cell_name: str) -> dict:
    """Return ``{option: [side, ...]}`` of a custom cell's attachments, as of the last load()."""
    return _choices.get((tool, cell_name), {})


def _custom_entry(tool: str, name: str, entry: dict) -> dict:
    """Return a custom cell's palette entry: category "Custom", attachment sides, value choices and its own file."""
    params = with_sides(entry['params'], choices_of(tool, name), _blocked.get((tool, name)))
    source = str(file_of(tool, name) or entry.get('source') or '') or None
    return {**entry, 'category': CATEGORY, 'params': with_select(params, _select.get((tool, name))), 'source': source}


def library_entries(tool: str, cells: dict, custom: dict) -> list[dict]:
    """Return the library of a PDK tool (gdsfactory or gdswell) for the Design tab.

    Parameters
    ----------
    tool : str
        ``'gdsfactory'`` or ``'gdswell'``.
    cells : dict
        All cells by name, the PDK's and the custom ones.
    custom : dict
        The custom cells by name, from :func:`load`. They go under "Custom" with their attachment sides.

    Returns
    -------
    list of dict
        The listed cells' entries, sorted by category and name.
    """
    entries = []
    for name, fn in cells.items():
        if not is_listed(name):
            continue
        entry = library_entry(name, fn)
        if name in custom:
            entry = _custom_entry(tool, name, entry)
        if name == imported_polygons.NAME:
            # The GDS import's and flux holes' own component, not offered to place by hand.
            entry = {**entry, 'internal': True}
        entries.append(entry)
    return sorted(entries, key=lambda e: (e['category'], e['name']))


def file_of(tool: str, cell_name: str) -> Path | None:
    """Return the file a custom cell comes from (as of the last load()), for the generated design script."""
    return _files.get((tool, cell_name))


def script_block(tool: str, used: list[str], base: str) -> list[str]:
    """Return the lines of a design script that import the custom cells it uses and build its cells table.

    Parameters
    ----------
    tool : str
        ``'gdsfactory'`` or ``'gdswell'``.
    used : list of str
        The custom cells the design uses.
    base : str
        An expression for the table to add them to, such as ``{**PDK.cells}``.

    Returns
    -------
    list of str
        Lines ending with ``cells = {...}``.
    """
    files = {n: file_of(tool, n) for n in used}
    files = {n: f for n, f in files.items() if f is not None}
    if not files:
        return [f'cells = {base}']
    lines = ['import sys', '', f'# custom cells (custom_components/{tool}): where their files are']
    lines += [f'sys.path.insert(0, {str(d)!r})' for d in sorted({str(f.parent) for f in files.values()})]
    lines += [f'from {f.stem} import {n}' for n, f in sorted(files.items())]
    extra = ', '.join(f'{n!r}: {n}' for n in sorted(files))
    return ['', *lines, '', f'cells = {{**{base}, {extra}}}']


def cells_table(tool: str, doc: dict, custom: dict) -> list[str]:
    """Return the cells table of a gdsfactory or gdswell design script.

    It is the library's table (``PDK.cells`` for gdsfactory, ``CELLS`` from gdswell_cells.py for gdswell), plus the
    fallback component's source when the design uses it, plus the `custom` cells (from :func:`load`) the design uses,
    imported from their files.
    """
    used = {i['component'] for i in doc['instances']}
    library = _LIBRARY_TABLES[tool]
    lines, base = [], library
    if imported_polygons.NAME in used:
        lines = [imported_polygons.source(tool).strip(), '']
        base = f"{{**{library}, {imported_polygons.NAME!r}: imported_polygons}}"
    return lines + script_block(tool, sorted(set(custom) & used), base)
