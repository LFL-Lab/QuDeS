"""Optional GDS layers for particular structures.

By default a structure's GDS layer follows its design layer: metal on n/0, and the ground with its cut-outs. Nothing here
is needed then. A design may say otherwise for some components or routes:

    "gds_layers": [{"id": "Q1", "layer": 7, "datatype": 2},
                   {"id": "R1", "layer": 17, "datatype": 0, "parts": ["pad"]}]

The first entry puts every shape of Q1 (or of route c3, given its id) on 7/2. The second moves only the named parts of R1
and their gaps.

This is metadata only. The design layer is unchanged, so the ground, the cut-outs, DRC and the simulation are exactly as
without it. Each matching shape of the build is stamped ``gds: [layer, datatype]``, and a GDS written for fabrication
(the Simulate tab's Export GDS) puts those shapes on that layer and datatype instead. The saved script carries the
entries as ``QUDES_GDS_LAYERS`` (``{name: [{layer, datatype, parts}]}``, with a route named ``<id>_route``), so a design
loaded from it has the same stamps. The script can be edited by hand there too.

A component may also name GDS layers for its own shapes, see :func:`component_layers`.
"""
from __future__ import annotations

import ast
import re
from pathlib import Path
from typing import Any

SCRIPT_NAME = 'QUDES_GDS_LAYERS'
# Largest GDS layer or datatype number: GDSII stores both as unsigned 16-bit integers.
_GDS_NUMBER_MAX = 65535


class GdsLayerError(ValueError):
    """A malformed ``gds_layers`` entry."""


def _checked_parts(iid: str, parts: Any) -> None:
    """Raise GdsLayerError unless `parts` is empty or a list of non-empty part names."""
    if parts in (None, []):
        return
    if isinstance(parts, list) and all(isinstance(p, str) and p for p in parts):
        return
    raise GdsLayerError(f'GDS layer of {iid}: parts must be a list of the names of its parts')


def normalize(raw: Any, instance_ids: set[str], connection_ids: set[str]) -> list[dict]:
    """Check a document's ``gds_layers`` and return them in canonical form.

    Parameters
    ----------
    raw : Any
        The document's ``gds_layers`` value, or None.
    instance_ids, connection_ids : set of str
        The ids of the design's components and routes. An entry for any other id is dropped.

    Returns
    -------
    list of dict
        ``{id, layer, datatype, parts?}`` per entry, with repeated part names removed.

    Raises
    ------
    GdsLayerError
        For a malformed entry, two entries for one id, or a layer or datatype outside 0 to 65535.
    """
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        raise GdsLayerError('gds_layers must be a list of {id, layer, datatype}')
    entries, seen = [], set()
    for item in raw:
        if not isinstance(item, dict):
            raise GdsLayerError('each GDS layer entry must be {id, layer, datatype}')
        iid = str(item.get('id') or '')
        if iid not in instance_ids and iid not in connection_ids:
            continue
        if iid in seen:
            raise GdsLayerError(f'{iid} has two GDS layer entries')
        seen.add(iid)
        try:
            layer, datatype = int(item.get('layer')), int(item.get('datatype') or 0)
        except (TypeError, ValueError):
            raise GdsLayerError(f'GDS layer of {iid}: layer and datatype must be whole numbers') from None
        if not (0 <= layer <= _GDS_NUMBER_MAX and 0 <= datatype <= _GDS_NUMBER_MAX):
            raise GdsLayerError(f'GDS layer of {iid}: layer and datatype must be between 0 and 65535')
        parts = item.get('parts')
        _checked_parts(iid, parts)
        entry = {'id': iid, 'layer': layer, 'datatype': datatype}
        if parts:
            entry['parts'] = list(dict.fromkeys(parts))
        entries.append(entry)
    return entries


def mapping(entries: list[dict]) -> dict:
    """Return the entries by the names their shapes carry in a build: the instance id, and ``<id>_route`` for a route."""
    specs_by_name: dict = {}
    for entry in entries or []:
        spec = {'layer': entry['layer'], 'datatype': entry['datatype']}
        if entry.get('parts'):
            spec['parts'] = entry['parts']
        specs_by_name[entry['id']] = [spec]
        specs_by_name[f"{entry['id']}_route"] = [spec]
    return specs_by_name


def _in_parts(element: str, parts) -> bool:
    """Return whether a shape's element name is one of `parts` or a sub-element of one. Any element when no parts."""
    return not parts or any(element == p or element.startswith(f'{p}_') for p in parts)


def stamp(design: dict | None, by_name: Any) -> dict | None:
    """Stamp each shape a GDS layer entry names with ``gds: [layer, datatype]``, in place, and return the design.

    The first spec that applies to a shape wins. A hand-edited spec that cannot be read is skipped, and the shape keeps
    its default.
    """
    if not design or not isinstance(by_name, dict) or not by_name:
        return design
    for shape in design.get('shapes') or []:
        for spec in by_name.get(shape.get('component')) or []:
            try:
                if _in_parts(str(shape.get('element') or ''), spec.get('parts')):
                    shape['gds'] = [int(spec['layer']), int(spec.get('datatype') or 0)]
                    break
            except (TypeError, ValueError, KeyError, AttributeError):
                continue
    return design


# --- a component's own GDS layers -------------------------------------------------------------------------------------
# A component may put some of its shapes on GDS layers of their own: a Component Builder shape with a GDS layer set, or
# your own file. It says so in a module-level line that is read from the source without importing it:
#
#     QUDES_GDS = {'MyMarker': {'cross': [17, 0]}}   # component -> {shape (element) name: [layer, datatype]}
#
# Every placed copy of the component is stamped that way. A GDS layer the design sets for that copy (above) wins.
COMPONENT_NAME = 'QUDES_GDS'
_MARK = re.compile(r'^QUDES_GDS\s*=\s*(\{[^\n]*\})', re.M)
_scanned: dict[str, tuple[float, dict]] = {}  # path -> (mtime, {component: {element: [layer, datatype]}})


def _parse_component_gds(value: Any) -> dict:
    """Return ``{component: {element: [layer, datatype]}}`` from a ``QUDES_GDS`` literal, skipping malformed entries."""
    found: dict = {}
    for component, shapes in (value or {}).items():
        if not isinstance(shapes, dict):
            continue
        layers = {}
        for element, numbers in shapes.items():
            if isinstance(numbers, (list, tuple)) and numbers:
                datatype = int(numbers[1]) if len(numbers) > 1 else 0
                layers[str(element)] = [int(numbers[0]), datatype]
        found[str(component)] = layers
    return found


def _gds_in(path: Path) -> dict:
    """Return the ``QUDES_GDS`` of one file, cached by mtime. Empty when it has none or cannot be read."""
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {}
    cached = _scanned.get(str(path))
    if cached and cached[0] == mtime:
        return cached[1]
    found: dict = {}
    try:
        match = _MARK.search(path.read_text(encoding='utf-8', errors='replace'))
        if match:
            found = _parse_component_gds(ast.literal_eval(match.group(1)))
    except (OSError, ValueError, SyntaxError, TypeError):
        found = {}
    _scanned[str(path)] = (mtime, found)
    return found


def component_layers(tool: str) -> dict:
    """Return ``{component: {shape name: [layer, datatype]}}`` from the ``QUDES_GDS`` of `tool`'s custom-component files."""
    from backend.services.layout import facing

    layers: dict = {}
    for folder in facing._folders(tool):
        for path in folder.glob('*.py'):
            if not path.name.startswith('_'):
                layers.update(_gds_in(path))
    return layers


def by_name(doc: dict, instances: list[dict] | None = None) -> dict:
    """Return what to stamp in a build, by the names its shapes carry.

    Parameters
    ----------
    doc : dict
        The design document.
    instances : list of dict, optional
        The instances being built, such as one chip's own with its facing copies. All of `doc`'s by default.

    Returns
    -------
    dict
        Name -> list of specs: the design's entries (:func:`mapping`) first, then each placed component's own GDS
        layers.
    """
    specs = {k: list(v) for k, v in mapping(doc.get('gds_layers')).items()}
    own = component_layers(doc.get('tool') or 'metal')
    if not own:
        return specs
    if instances is None:
        instances = doc.get('instances') or []
    for inst in instances:
        shapes = own.get(inst.get('component'))
        if shapes:
            specs.setdefault(inst['id'], []).extend(
                {'layer': layer, 'datatype': datatype, 'parts': [name]} for name, (layer, datatype) in shapes.items())
    return specs


def script_lines(names: dict) -> str:
    """Return the lines a saved script ends with to carry what to stamp (:func:`by_name`), or ``''``."""
    if not names:
        return ''
    return (f'\n# GDS layers set for particular structures (the Design tab\'s and the components\' own; edit by hand: name -> '
            f'[{{layer, datatype, parts}}]).\n{SCRIPT_NAME} = {names!r}\n')
