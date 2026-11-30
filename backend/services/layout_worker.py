"""Child-process entry point for gdswell and gdsfactory design scripts.

This is the counterpart of ``design_worker.py``, which runs Qiskit Metal scripts::

    python layout_worker.py <script.py> <out.json>

It runs in the layout environment (``tools/layout_env``), because gdswell and gdsfactory need numpy 2 while the main
app holds numpy 1 for Qiskit Metal. It writes the same result JSON as ``design_worker.py``, so ``design_loader.py``
and everything after it treat a layout script exactly like a Metal one.

The script sees a normal ``__main__``: the working directory and ``sys.path[0]`` are its own folder.
``cell.show()`` and ``component.show()`` do nothing here, because the web app draws the design itself. The design is
the cell or component the script leaves behind. A variable with a design-like name (``design``, ``chip``, ``top``,
...) wins; otherwise the last one defined is used.

Optional script variables:

``QUDES_CHIP``
    ``(size_x, size_y)`` in mm, or a dict with ``size_x``, ``size_y``, ``center_x``, ``center_y``, ``material`` and
    ``size_z``.
``QUDES_LAYER_MAP``
    ``{(layer, datatype) or "name": {"layer": 1, "subtract": True}}``. See ``layout_export.classify_layer``.
``QUDES_ETCH_BIAS``
    Micrometers by which every metal edge is taken back (``services/etch_bias.py``).
``QUDES_FOUNDRY``
    The foundry the design is made for, no foundry when not given.
``QUDES_GDS_GRID_UM``
    The GDS grid steps in um, coarsest first (``services/gds_grid.py``); one 1 nm unit when not given.
``QUDES_NAMES``
    ``{instance.name: "component name"}``, the components' names in the app. gdswell names instances itself, and
    instances given the same name merge.
``QUDES_GDS_LAYERS``
    The GDS layer and datatype of particular structures, by component name (``services/layout/gds_layers.py``).
"""
from __future__ import annotations

import json
import os
import sys
import time
import traceback
from pathlib import Path

_ROOT_DIR = Path(__file__).resolve().parents[2]
_PREFERRED_NAMES = ('design', 'chip', 'top', 'device', 'layout', 'component', 'cell', 'c')

_NO_DESIGN_MESSAGE = (
    'The script finished but no gdswell Cell or gdsfactory Component was found '
    '(leave your top-level cell in a variable, e.g. `design = ...`).'
)


def _write(out_path: str, payload: dict) -> None:
    """Write the result payload as JSON for the parent process."""
    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(payload, f)


def _stub_show() -> None:
    """Make ``.show()`` a no-op, because it would try to talk to a KLayout GUI."""
    try:
        import gdswell as gw

        gw.Cell.show = lambda self, *a, **k: None
    except Exception:  # noqa: BLE001 - gdswell not installed is fine for a gdsfactory script
        pass
    try:
        import gdsfactory as gf

        gf.Component.show = lambda self, *a, **k: None
    except Exception:  # noqa: BLE001
        pass


def _activate_gdsfactory_pdk(source: str) -> None:
    """Activate gdsfactory's generic PDK for scripts that use gdsfactory but do not pick a PDK.

    gdsfactory needs an active PDK before any component exists.
    """
    if 'gdsfactory' not in source and 'import gf' not in source:
        return
    if '.activate(' in source:
        return
    try:
        import gdsfactory as gf

        gf.gpdk.PDK.activate()
    except Exception:  # noqa: BLE001
        pass


def find_design(namespace: dict):
    """Pick the design the script left behind in its namespace.

    Parameters
    ----------
    namespace : dict
        The script's global namespace after it ran.

    Returns
    -------
    object or None
        The layout object under the first of ``_PREFERRED_NAMES`` that holds one, else the last layout object
        defined, else None.
    """
    from backend.services.layout_export import is_layout_object

    found = [(name, value) for name, value in namespace.items()
             if not name.startswith('_') and is_layout_object(value)]
    if not found:
        return None
    found_by_name = dict(found)
    for name in _PREFERRED_NAMES:
        if name in found_by_name:
            return found_by_name[name]
    return found[-1][1]


def _prepare_script_environment(script: Path) -> None:
    """Give the script its own folder as ``sys.path[0]`` and working directory, with the repo root importable."""
    sys.path[0] = str(script.parent)
    if str(_ROOT_DIR) not in sys.path:
        sys.path.append(str(_ROOT_DIR))
    os.chdir(script.parent)


def _run_script(script: Path, source: str, namespace: dict) -> dict | None:
    """Execute the script in `namespace`; return its error as ``{'message', 'traceback'}``, or None on success."""
    sys.argv = [str(script)]
    try:
        exec(compile(source, str(script), 'exec'), namespace)
    except SystemExit as exc:
        if exc.code not in (None, 0):
            return {'message': f'Script called sys.exit({exc.code!r})', 'traceback': traceback.format_exc()}
    except BaseException as exc:  # noqa: BLE001 - report anything the script raises
        return {'message': f'{type(exc).__name__}: {exc}', 'traceback': traceback.format_exc()}
    return None


def main(script_path: str, out_path: str) -> int:
    """Run a layout script and write its exported design (or the error) to `out_path`.

    Parameters
    ----------
    script_path : str
        The gdswell or gdsfactory script to run.
    out_path : str
        Where to write the result JSON.

    Returns
    -------
    int
        The process exit code, always 0. Failures are reported in the JSON.
    """
    script = Path(script_path).resolve()
    t0 = time.perf_counter()

    _prepare_script_environment(script)
    source = script.read_text(encoding='utf-8')
    _stub_show()
    _activate_gdsfactory_pdk(source)
    t_import = time.perf_counter() - t0

    namespace = {'__name__': '__main__', '__file__': str(script), '__builtins__': __builtins__}
    script_error = _run_script(script, source, namespace)
    t_script = time.perf_counter() - t0 - t_import

    design = find_design(namespace)
    if design is None:
        if script_error:
            message, trace = script_error['message'], script_error['traceback']
        else:
            message, trace = _NO_DESIGN_MESSAGE, None
        _write(out_path, {'ok': False, 'error': message, 'traceback': trace, 'design': None})
        return 0

    from backend.services.layout_export import export_layout

    try:
        exported = export_layout(design, chip=namespace.get('QUDES_CHIP'), layer_map=namespace.get('QUDES_LAYER_MAP'),
                                 names=namespace.get('QUDES_NAMES'), etch_bias=namespace.get('QUDES_ETCH_BIAS'),
                                 foundry=namespace.get('QUDES_FOUNDRY'),
                                 gds_grid_um=namespace.get('QUDES_GDS_GRID_UM'))
    except BaseException as exc:  # noqa: BLE001
        _write(out_path, {
            'ok': False,
            'error': f'Failed to export design geometry: {type(exc).__name__}: {exc}',
            'traceback': traceback.format_exc(),
            'design': None,
        })
        return 0

    # Record the GDS layers the script set for particular structures (QUDES_GDS_LAYERS) as metadata on the shapes.
    from backend.services.layout.gds_layers import SCRIPT_NAME, stamp
    stamp(exported, namespace.get(SCRIPT_NAME))
    _write(out_path, {
        'ok': True,
        'error': None,
        'warning': script_error['message'] if script_error else None,
        'traceback': script_error['traceback'] if script_error else None,
        'design': exported,
        'timings': {
            'metal_import_s': round(t_import, 2),
            'script_s': round(t_script, 2),
            'export_s': round(time.perf_counter() - t0 - t_import - t_script, 2),
        },
    })
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1], sys.argv[2]))
