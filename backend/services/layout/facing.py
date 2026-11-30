"""Flip-chip parts: components with shapes on both chips of a stack, such as an alignment mark or a pad that couples across
the gap.

Such a component has an option ``chip_face``. It is one the Component Builder makes with shapes on its ``facing_metal``
and ``facing_gap`` layers, or one of your own written the same way. With ``'own'`` (the default) it draws what is on the
chip it is placed on. With ``'facing'`` it draws what is on the chip facing it across the gap, mirrored across its own y
axis, which is how that chip's own frame sees it. Its file lists it in a module-level ``QUDES_FACING`` (Metal class names
or cell function names), which is read here from the source without importing it:

    QUDES_FACING = ['AlignMark']

In a stack each chip is built alone (stack.py), so the facing part is a second instance, ``<id>__facing``, on the facing
chip. It is placed where the first build put the component (its pose in mm, in that chip's frame), carried over into the
facing chip's frame: x mirrored, the turn reversed, and the flip across its own x axis kept. The copy is folded back into
the component in the merged result, with its shapes under the component's own name, so it is selected and listed as one.

Notes
-----
Placed on chip A at pose (t, theta, m), a part q is at R(theta) M q + t. The facing chip sees x mirrored by F, and
F (R M q + t) = R(-theta) M (F q) + F t. That is the 'facing' drawing F q placed at F t (plus the chips' offsets), with
turn -theta and the same flip.
"""
from __future__ import annotations

import ast
import re
from pathlib import Path

from backend.services.layout import opposite_cutouts

SUFFIX = '__facing'
OPTION = 'chip_face'
_MARK = re.compile(r'^QUDES_FACING\s*=\s*(\[[^\n]*\])', re.M)
_scanned: dict[str, tuple[float, frozenset[str]]] = {}  # path -> (mtime, names)


def _folders(tool: str) -> list[Path]:
    """Return the custom-component folders of `tool`."""
    from backend.services.sketch import store

    if tool == 'metal':
        from backend.services.layout import metal_custom

        return metal_custom.custom_dirs()
    if tool in ('gdsfactory', 'gdswell'):
        folder = store.tool_dir(tool)
        return [folder] if folder.is_dir() else []
    return []


def _names_in(path: Path) -> frozenset[str]:
    """Return the names a file lists in ``QUDES_FACING``, cached by mtime. Empty when it has none or cannot be read."""
    key = str(path)
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return frozenset()
    cached = _scanned.get(key)
    if cached and cached[0] == mtime:
        return cached[1]
    names: frozenset[str] = frozenset()
    try:
        match = _MARK.search(path.read_text(encoding='utf-8', errors='replace'))
        if match:
            value = ast.literal_eval(match.group(1))
            names = frozenset(str(v) for v in value if isinstance(v, str))
    except (OSError, ValueError, SyntaxError):
        names = frozenset()
    _scanned[key] = (mtime, names)
    return names


def faced(tool: str) -> frozenset[str]:
    """Return the components of `tool` with shapes on the facing chip (``QUDES_FACING`` of the custom-component files)."""
    names: set[str] = set()
    for folder in _folders(tool):
        for path in folder.glob('*.py'):
            if not path.name.startswith('_'):
                names |= _names_in(path)
    return frozenset(names)


def any_faced(doc: dict) -> bool:
    """Return whether a stack has an instance of a facing component on a chip that has another chip facing it."""
    if not doc.get('stack'):
        return False
    names = faced(doc.get('tool') or 'metal')
    first = doc['stack'][0]['id']
    return any(i['component'] in names and opposite_cutouts.facing(doc, i.get('chip') or first) for i in doc['instances'])


def copy_pose(src: dict, tgt: dict, pose: dict) -> dict:
    """Return where the facing copy goes on chip `tgt`, for a component at `pose` on chip `src`.

    Parameters
    ----------
    src, tgt : dict
        The stack entries of the component's chip and of the chip facing it.
    pose : dict
        ``{x, y, rotation, mirror}``: position (mm, `src`'s frame), turn (degrees) and flip.

    Returns
    -------
    dict
        The copy's ``{x, y, rotation, mirror}`` in `tgt`'s frame.
    """
    shared_x, shared_y = opposite_cutouts._to_shared(src, pose['x'], pose['y'])
    x, y = opposite_cutouts._to_chip(tgt, shared_x, shared_y)
    return {'x': round(x, 9), 'y': round(y, 9), 'rotation': (-float(pose.get('rotation') or 0)) % 360,
            'mirror': bool(pose.get('mirror'))}


def copies(doc: dict, parts: dict[str, dict]) -> dict[str, list[dict]]:
    """Return the facing copies to add to each chip's document.

    Parameters
    ----------
    doc : dict
        The stack document.
    parts : dict
        Chip id -> that chip's first build result, whose ``'instances'`` say where each component went.

    Returns
    -------
    dict
        Chip id -> the ``'facing'`` instances to add to it.
    """
    if not doc.get('stack'):
        return {}
    names = faced(doc.get('tool') or 'metal')
    if not names:
        return {}
    chips = {c['id']: c for c in doc['stack']}
    first = doc['stack'][0]['id']
    by_chip: dict[str, list[dict]] = {}
    for inst in doc.get('instances') or []:
        if inst['component'] not in names:
            continue
        src = inst.get('chip') or first
        tgt = opposite_cutouts.facing(doc, src)
        pose = ((parts.get(src) or {}).get('instances') or {}).get(inst['id'])
        if not tgt or not pose:
            continue
        params = {**inst.get('params', {}), OPTION: 'facing'}
        by_chip.setdefault(tgt, []).append({'id': inst['id'] + SUFFIX, 'component': inst['component'], 'params': params,
                                            **copy_pose(chips[src], chips[tgt], pose)})
    return by_chip


def with_copies(sub: dict, extra: dict) -> dict:
    """Return a chip's document with what its second build adds (manager.second_pass).

    The ``facing`` instances of `extra` go in with the chip's own instances. Every other key of `extra` replaces the
    document's.
    """
    facing_instances = extra.get('facing') or []
    merged = {**sub, **{k: v for k, v in extra.items() if k != 'facing'}}
    if facing_instances:
        merged['instances'] = list(sub['instances']) + [dict(i) for i in facing_instances]
    return merged


def owner(name: str) -> str:
    """Return the component a shape or instance name belongs to. A facing copy belongs to the component it was made for."""
    if isinstance(name, str) and name.endswith(SUFFIX):
        return name[:-len(SUFFIX)]
    return name


def _is_copy(name) -> bool:
    """Return whether a shape's or component's name is a facing copy's."""
    return str(name).endswith(SUFFIX)


def _folded_shape(shape: dict) -> dict:
    """Return a shape named after its owner, marked ``'facing'`` when it came from a facing copy."""
    folded = {**shape, 'component': owner(shape.get('component'))}
    if _is_copy(shape.get('component', '')):
        folded['facing'] = True
    return folded


def fold(result: dict) -> dict:
    """Fold one chip's facing copies into the components they belong to.

    The copies' shapes are named after their components, their entries in ``'instances'`` and ``'components'`` go, and
    their errors are reported as their components' errors.
    """
    instances = result.get('instances') or {}
    errors = result.get('errors') or {}
    if not any(k.endswith(SUFFIX) for k in instances) and not any(k.endswith(SUFFIX) for k in errors):
        return result
    folded = {**result, 'instances': {k: v for k, v in instances.items() if not k.endswith(SUFFIX)}}
    folded_errors = {}
    for name, error in errors.items():
        folded_errors[owner(name)] = f'Its part on the facing chip: {error}' if name.endswith(SUFFIX) else error
    folded['errors'] = folded_errors
    design = result.get('design')
    if design:
        folded['design'] = {**design,
                            'shapes': [_folded_shape(s) for s in design.get('shapes') or []],
                            'components': [k for k in design.get('components') or [] if not _is_copy(k.get('name', ''))]}
    return folded
