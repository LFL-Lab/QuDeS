"""The shapes of a chip stack's bumps and hardstops, from two Component Builder files the user draws.

Nothing is shipped. Until the user defines them (the Design tab's Chip stack panel, Define shape, opens the Component
Builder on a new empty ``IndiumBump`` or ``HardStop``), bumps and hardstops have the size and shape typed in the Chip
stack panel, and so do the UBM square and the hardstop clearance. Once a file exists, every indium bump of the Design
tab has the shape of the component ``IndiumBump``, and every hardstop that of ``HardStop``. Both live in
custom_components/designs/<name>.sketch.json and are opened, changed and saved in the Component Builder like any
component. They can also be edited by hand. Their shapes are found by name:

    IndiumBump   bump        the bump: a circle (a round bump) or a polygon (a square one, its bounding square); its GDS layer
                 ubm         the underbump (UBM) square under it; its GDS layer
    HardStop     post        the post (its bounding square)
                 clearance   the opening in the metal of the chip the hardstop stands on (its bounding square)

Any other shape with a GDS layer of its own, and the post when it has one, is an extra part of every bump or hardstop.
It is drawn around it on that layer as the file has it: on the chip it stands on, or on the chip above for a shape on a
facing layer. A keep-out area around a hardstop is an example. Extras are listed as ``extras: [{name, layer, datatype,
face: 'own' | 'facing', ring: [[x, y] um, ...]}]``.

The sizes are in um in the files and in mm here, the frame of layout/stack.py. A file that is missing gives nothing
(``defined`` False, every value None, the layers stack.BUMP_LAYERS). One that cannot be read or lacks a shape leaves
those values None and says so in ``notes``. There are no built-in sizes. A file is read again when it changes.
"""
from __future__ import annotations

from pathlib import Path

from backend.services.sketch import model, store

NAMES = {'bump': 'IndiumBump', 'hardstop': 'HardStop'}

# The named shapes that set each fixture's sizes.
_SIZED_SHAPES = {'bump': ('bump', 'ubm'), 'hardstop': ('post', 'clearance')}
# The shapes the stack draws itself, by role. Every other shape with a GDS layer of its own is drawn as the file has it.
_DRAWN_BY_STACK = {'bump': ('bump', 'ubm', 'ubm_top'), 'hardstop': ('clearance',)}

_cache: dict = {'key': None, 'spec': None}


def _defaults() -> dict:
    """Return the undefined bump and hardstop: no sizes, and stack.py's GDS layers."""
    from backend.services.layout import stack

    return {
        'bump': {'size': None, 'shape': None, 'ubm': None, 'layers': dict(stack.BUMP_LAYERS), 'extras': [], 'defined': False,
                 'exists': False},
        'hardstop': {'size': None, 'shape': None, 'clearance': None, 'extras': [], 'defined': False, 'exists': False},
    }


def _path(kind: str) -> Path:
    """Return the Component Builder file of `kind` (``'bump'`` or ``'hardstop'``)."""
    return store.designs_dir() / f'{NAMES[kind]}.sketch.json'


def _evaluated(kind: str) -> tuple[dict, dict]:
    """Evaluate the file of `kind`.

    Returns ``({shape name: evaluated shape}, {shape name: its definition})``. Raises ValueError with the first two
    evaluation errors.
    """
    definition = model.normalize(store.load(NAMES[kind]))
    evaluated = model.evaluate(definition)
    if evaluated.get('errors'):
        messages = (str(e.get('message', e)) if isinstance(e, dict) else str(e) for e in evaluated['errors'][:2])
        raise ValueError('; '.join(messages))
    by_id = {s['id']: s for s in evaluated['shapes']}
    shapes = {s['name']: by_id[s['id']] for s in definition['shapes'] if s['id'] in by_id}
    return shapes, {s['name']: s for s in definition['shapes']}


def _side(shape: dict) -> float:
    """Return the side of a shape's bounding square (its larger extent), in mm."""
    poly = shape.get('polygon') or []
    if shape.get('kind') == 'circle' and shape.get('r') is not None:
        return 2 * float(shape['r']) / 1000
    xs = [p[0] for p in poly]
    ys = [p[1] for p in poly]
    return max(max(xs) - min(xs), max(ys) - min(ys)) / 1000


def _layer(shape: dict, default: int) -> int:
    """Return the GDS layer number a shape is written on (its own GDS layer), else `default`."""
    gds = model.gds_of(shape.get('gds'), shape.get('name', ''))
    return int(gds.split('/')[0]) if gds else default


def _shape_kind(shape: dict) -> str:
    """Return ``'round'`` for a circle and ``'square'`` for anything else."""
    return 'round' if shape.get('kind') == 'circle' else 'square'


def _add_extras(kind: str, shapes: dict, defs: dict, spec: dict) -> None:
    """Append the file's extra parts (shapes with a GDS layer of their own the stack does not draw) to ``spec['extras']``."""
    for part, definition in defs.items():
        if part in _DRAWN_BY_STACK[kind] or not definition.get('gds') or part not in shapes:
            continue
        layer, datatype = (int(v) for v in model.gds_of(definition['gds'], part).split('/'))
        ring = [[round(float(x), 6), round(float(y), 6)] for x, y in shapes[part].get('polygon') or []]
        if len(ring) < 3:
            continue
        face = 'facing' if str(definition.get('layer', '')).startswith(model.FACING) else 'own'
        spec['extras'].append({'name': part, 'layer': layer, 'datatype': datatype, 'face': face, 'ring': ring})


def _apply_bump(shapes: dict, defs: dict, spec: dict) -> None:
    """Take the bump's size, shape, underbump size and GDS layers from the file's shapes."""
    if 'bump' in shapes:
        spec['size'] = round(_side(shapes['bump']), 9)
        spec['shape'] = _shape_kind(shapes['bump'])
        spec['layers']['bump'] = _layer(defs['bump'], spec['layers']['bump'])
    if 'ubm' in shapes:
        spec['ubm'] = round(_side(shapes['ubm']), 9)
        spec['layers']['underbump'] = _layer(defs['ubm'], spec['layers']['underbump'])


def _apply_hardstop(shapes: dict, spec: dict) -> None:
    """Take the hardstop's size, shape and clearance from the file's shapes."""
    if 'post' in shapes:
        spec['size'] = round(_side(shapes['post']), 9)
        spec['shape'] = _shape_kind(shapes['post'])
    if 'clearance' in shapes:
        spec['clearance'] = round(_side(shapes['clearance']), 9)


def _read(kind: str, out: dict, notes: list[str]) -> None:
    """Update ``out[kind]`` from the file of `kind`, appending to `notes` what could not be taken from it."""
    name = NAMES[kind]
    if not _path(kind).is_file():
        return  # not defined (yet): the sizes typed in the Chip stack panel
    out[kind]['exists'] = True  # there is a file to edit (Edit shape), even one that cannot be read
    try:
        shapes, defs = _evaluated(kind)
    except Exception as exc:  # noqa: BLE001 - a broken file must not break the Design tab
        notes.append(f'{name} cannot be read ({exc}): the {kind}s take the size and shape set in the Chip stack panel')
        return
    spec = out[kind]
    _add_extras(kind, shapes, defs, spec)
    missing = [w for w in _SIZED_SHAPES[kind] if w not in shapes]
    if missing:
        notes.append(f"{name} has no shape named {' or '.join(missing)}: that part takes the size set in the Chip stack panel")
    if kind == 'bump':
        _apply_bump(shapes, defs, spec)
    else:
        _apply_hardstop(shapes, spec)
    spec['file'] = name
    spec['defined'] = True


def spec() -> dict:
    """Return the bump and hardstop shapes from the two files, cached until a file changes.

    Returns
    -------
    dict
        ``{'bump': {size, shape, ubm, layers: {bump, underbump}, defined, file?}, 'hardstop': {size, shape, clearance,
        defined, file?}, 'notes': [...]}`` with sizes in mm. Values are None where there is no file or it says nothing.
    """
    key = tuple((p.stat().st_mtime if p.is_file() else None) for p in map(_path, NAMES))
    if _cache['key'] == key and _cache['spec'] is not None:
        return _cache['spec']
    shapes = _defaults()
    notes: list[str] = []
    for kind in NAMES:
        _read(kind, shapes, notes)
    shapes['notes'] = notes
    _cache.update(key=key, spec=shapes)
    return shapes
