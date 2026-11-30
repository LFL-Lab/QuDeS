"""Which design a run belongs to.

A chip stack is one design. A chip's script (``<name>_<chip>.py``, with its stack line) counts as the stack ``<name>``,
with the chip noted.

The design is looked up by what the run is about (its ``source``)::

    'simulate'    the design loaded in Simulate (its script)
    'design-doc'  the Design tab document the request carries (its name), else the one last built there
    'gdsfab'      the GDS file and cell open in GDS 4 Fab that the request names (its ``gds``: ``doc_id`` and ``cell``)
    'context'     neither (a schematic, a file picked in a module)

When that finds nothing, the fallbacks in order are the design pinned in the tracker, the one last built in the
Design tab, the one loaded in Simulate, and finally 'Unassigned'.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from backend.services import workspace

from . import store

UNASSIGNED = 'Unassigned'


def from_script(path: str | None) -> dict | None:
    """Return the design of a Simulate script, or None without a path.

    A chip script of a stack names the stack, with the active chip noted.
    """
    if not path:
        return None
    script = Path(path)
    from backend.services.layout import stack as stack_mod

    try:
        info = stack_mod.read_stack_header(script.read_text(encoding='utf-8'))
    except (OSError, UnicodeDecodeError):
        info = None
    if info and info.get('stack_script'):
        return {'name': Path(str(info['stack_script'])).stem, 'chip': info.get('active'), 'script': str(script)}
    return {'name': script.stem, 'chip': None, 'script': str(script)}


def from_doc(doc: Any) -> dict | None:
    """Return the design of a Design tab document (its name and its stack's chips), or None when it has no name."""
    if not isinstance(doc, dict) or not str(doc.get('name') or '').strip():
        return None
    chips = [str(c.get('name') or c.get('id')) for c in doc.get('stack') or [] if isinstance(c, dict)]
    return {'name': str(doc['name']).strip(), 'chip': None, 'chips': chips or None}


def simulate() -> dict | None:
    """Return the design loaded in Simulate, or None."""
    from backend.services import design_loader

    try:
        current = design_loader.current() or {}
    except Exception:  # noqa: BLE001 - the tracker never breaks a run
        return None
    return from_script(current.get('script_path'))


def _doc_in(kwargs: dict) -> dict | None:
    """The Design tab document a request carries, at the top of an argument or in its ``opts``."""
    for v in kwargs.values():
        v = v.model_dump() if hasattr(v, 'model_dump') else v
        if not isinstance(v, dict):
            continue
        for holder in (v, v.get('opts') or {}):
            if isinstance(holder, dict) and isinstance(holder.get('doc'), dict):
                return holder['doc']
    return None


def _gds_in(kwargs: dict) -> dict | None:
    """The GDS 4 Fab source a request names (``gds`` with a ``doc_id``), at the top of an argument or in its ``opts``."""
    for v in kwargs.values():
        v = v.model_dump() if hasattr(v, 'model_dump') else v
        if not isinstance(v, dict):
            continue
        for holder in (v, v.get('opts') or {}):
            if isinstance(holder, dict) and isinstance(holder.get('gds'), dict) and holder['gds'].get('doc_id'):
                return holder['gds']
    return None


def or_gdsfab(default: str):
    """A ``tracked`` source that is 'gdsfab' for a request that names a GDS 4 Fab source and `default` otherwise."""
    return lambda kwargs: 'gdsfab' if _gds_in(kwargs) else default


def from_gds(gds: dict | None) -> dict | None:
    """Return the design of a GDS 4 Fab layout and cell (the file's name, the cell and the file), or None."""
    if not gds:
        return None
    from backend.services import gdsfab

    try:
        path = gdsfab.get(str(gds.get('doc_id'))).path
    except Exception:  # noqa: BLE001 - the layout was closed meanwhile; the run is still recorded
        path = None
    name = Path(path).stem if path else 'GDS 4 Fab layout (not saved)'
    return {'name': name, 'chip': None, 'cell': gds.get('cell'), 'file': str(path) if path else None}


def _ctx() -> dict:
    """The tracker context of the current workspace."""
    return store.read_context().get(workspace.current()) or {}


def _set_ctx(**fields) -> None:
    """Set fields of the current workspace's tracker context."""
    data = store.read_context()
    current_workspace = workspace.current()
    data[current_workspace] = {**(data.get(current_workspace) or {}), **fields}
    store.write_context(data)


def saw_doc(doc: Any) -> None:
    """Note that the Design tab built this document, so runs that name no design go with it."""
    design = from_doc(doc)
    if design and (_ctx().get('last_doc') or {}).get('name') != design['name']:
        _set_ctx(last_doc=design)


def pinned() -> str | None:
    """Return the design pinned in the tracker for this workspace, or None."""
    return _ctx().get('pinned') or None


def pin(name: str | None) -> None:
    """Pin a design for this workspace's runs, or unpin with None or an empty name."""
    _set_ctx(pinned=(name or '').strip() or None)


def resolve(source: str, kwargs: dict) -> dict:
    """Return the design a run belongs to, with 'from' saying where it was found.

    Parameters
    ----------
    source : str
        'simulate', 'design-doc', 'gdsfab' or 'context' (see the module docstring).
    kwargs : dict
        The endpoint's keyword arguments, searched for a Design tab document.
    """
    found = None
    if source == 'design-doc':
        found = from_doc(_doc_in(kwargs))
        if found:
            saw_doc(_doc_in(kwargs))
        else:
            found = _ctx().get('last_doc')
    elif source == 'simulate':
        found = simulate()
    elif source == 'gdsfab':
        found = from_gds(_gds_in(kwargs))
    if found:
        return {**found, 'from': source}
    if pinned():
        return {'name': pinned(), 'chip': None, 'from': 'pinned'}
    if _ctx().get('last_doc'):
        return {**_ctx()['last_doc'], 'from': 'design-doc'}
    loaded = simulate()
    if loaded:
        return {**loaded, 'from': 'simulate'}
    return {'name': UNASSIGNED, 'chip': None, 'from': 'none'}
