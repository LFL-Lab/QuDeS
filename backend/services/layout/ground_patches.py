"""Hand-applied patches to a chip's ground plane: a piece cut out of it, or a piece of metal filled in.

A design may carry ``ground_patches``:

    "ground_patches": [{"id": "GP1", "chip": "chip2", "kind": "cut",
                        "polygon": [[x, y], ...],
                        "rule": "G1", "note": "sliver 0.30 um"}]

``kind`` is ``"cut"`` (taken out of the ground) or ``"fill"`` (metal added). The polygon is in mm, in the stack's shared
frame, or in the chip's own frame for a single chip. ``rule`` and ``note`` optionally say what the patch fixed.

The Design tab's Check ground writes these entries when the user presses a finding's Fix button, with the polygon that
services/ground_check.py proposes. Each is an explicit entry, never applied on its own, that can be edited by hand or
removed like any other.

A cut goes into the chip's build with its other cut-outs (``cutouts_um``) and a fill with the ground fillets' metal
(``fills_um``, see flux_holes.inject), so both appear in its drawing, its script, the GDS and Simulate. A cut only takes
ground away. The metal of a component over it, such as a trace or a pad, stays.
"""
from __future__ import annotations

import math
from typing import Any

KINDS = ('cut', 'fill')


class PatchError(ValueError):
    """A malformed ``ground_patches`` entry."""


def _checked_polygon(pid: str, points: Any) -> list[list[float]]:
    """Return a patch's polygon as ``[[x, y], ...]`` floats (mm). Raises PatchError when it is not a usable polygon."""
    try:
        polygon = [[float(x), float(y)] for x, y in points or []]
    except (TypeError, ValueError):
        raise PatchError(f'Ground patch {pid}: polygon must be a list of [x, y] points (mm)') from None
    if len(polygon) < 3 or not all(math.isfinite(v) for point in polygon for v in point):
        raise PatchError(f'Ground patch {pid}: the polygon needs at least three points')
    return polygon


def normalize(raw: Any, chip_ids: list[str]) -> list[dict]:
    """Check a document's ``ground_patches`` and return them in canonical form.

    Parameters
    ----------
    raw : Any
        The document's ``ground_patches`` value, or None.
    chip_ids : list of str
        The stack's chip ids, first chip first. Empty for a single chip.

    Returns
    -------
    list of dict
        ``{id, chip?, kind, polygon, rule?, note?}`` per patch, with ``chip`` only for a stack. Empty when there are
        none.

    Raises
    ------
    PatchError
        For a malformed entry, a repeated id, an unknown kind or chip, or a polygon with fewer than three points.
    """
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        raise PatchError('ground_patches must be a list of {id, chip, kind, polygon}')
    patches, seen = [], set()
    for n, item in enumerate(raw):
        if not isinstance(item, dict):
            raise PatchError('each ground patch must be {id, chip, kind, polygon}')
        pid = str(item.get('id') or f'GP{n + 1}')
        if pid in seen:
            raise PatchError(f'Ground patch {pid} is given twice')
        seen.add(pid)
        if item.get('kind') not in KINDS:
            raise PatchError(f'Ground patch {pid}: kind must be "cut" or "fill"')
        entry = {'id': pid, 'kind': item['kind'], 'polygon': _checked_polygon(pid, item.get('polygon'))}
        if chip_ids:
            chip = item.get('chip') or chip_ids[0]
            if chip not in chip_ids:
                raise PatchError(f'Ground patch {pid}: chip must be one of {", ".join(chip_ids)}')
            entry['chip'] = chip
        for key in ('rule', 'note'):
            if item.get(key):
                entry[key] = str(item[key])
        patches.append(entry)
    return patches


def polygons(doc: dict) -> dict:
    """Return the patch polygons per chip, in um and in each chip's own frame.

    Returns
    -------
    dict
        Chip id (None for a single chip) -> ``{'cut': [[ring]], 'fill': [[ring]]}``. A patch on a chip the stack does
        not have is left out.
    """
    from backend.services.layout.opposite_cutouts import _to_chip

    chips = {c['id']: c for c in doc.get('stack') or []}
    by_chip: dict = {}
    for patch in doc.get('ground_patches') or []:
        chip = chips.get(patch.get('chip'))
        if chips and chip is None:
            continue
        if chip:
            ring = [list(_to_chip(chip, x, y)) for x, y in patch['polygon']]
        else:
            ring = [[x, y] for x, y in patch['polygon']]
        key = patch.get('chip') if chips else None
        kinds = by_chip.setdefault(key, {'cut': [], 'fill': []})
        kinds[patch['kind']].append([[[round(x * 1000, 6), round(y * 1000, 6)] for x, y in ring]])
    return by_chip


def with_patches(doc: dict, chip_id: str | None = None) -> dict:
    """Return one chip's document with its ground patches added to ``cutouts_um`` and ``fills_um``.

    Parameters
    ----------
    doc : dict
        A single chip's document, or a stack's sub-document that still carries the whole stack's patches.
    chip_id : str or None
        The chip whose patches to add. None for a single chip.
    """
    kinds = polygons(doc).get(chip_id)
    if not kinds:
        return doc
    patched = dict(doc)
    if kinds['cut']:
        patched['cutouts_um'] = list(doc.get('cutouts_um') or []) + kinds['cut']
    if kinds['fill']:
        patched['fills_um'] = list(doc.get('fills_um') or []) + kinds['fill']
    return patched
