"""Child-process entry point: run one Qiskit Metal design script and dump its geometry as JSON.

Usage::

    python design_worker.py <script.py> <out.json>

design_loader.py spawns it in its own interpreter for two reasons. A script that crashes, hangs or leaks global state
cannot take the web server down with it, and every load starts from a clean Metal import. The script also sees a normal
``__main__`` environment: the working directory and ``sys.path[0]`` are the script's own folder, so sibling imports
(custom QComponents such as my_qubit.py) work exactly as they do when the script is run by hand.

MetalGUI is stubbed before the script runs (see metal_capture.py), so the Qt window never opens. Everything the script
prints goes to this process's stdout and stderr, which the parent captures as the script log. The structured result
only ever goes to <out.json>.
"""
from __future__ import annotations

import json
import os
import sys
import time
import traceback
from pathlib import Path

_ROOT_DIR = Path(__file__).resolve().parents[2]

_NO_DESIGN_MESSAGE = ('The script finished but no Qiskit Metal design was found (no MetalGUI(design) call and no '
                      'QDesign variable).')


def _write(out_path: str, payload: dict) -> None:
    """Write the result payload as JSON to `out_path`."""
    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(payload, f)


def main(script_path: str, out_path: str) -> int:
    """Run the design script and write its exported geometry to `out_path`.

    Parameters
    ----------
    script_path : str
        The Qiskit Metal design script.
    out_path : str
        Where the JSON result goes.

    Returns
    -------
    int
        Always 0. Failures are reported in the JSON result (``ok`` false, with ``error`` and ``traceback``).

    Notes
    -----
    A script that raises after building its design, for example a later cell that tries to start Ansys, still gets
    drawn: the result is ``ok`` with the error as a ``warning``.
    """
    script = Path(script_path).resolve()
    t0 = time.perf_counter()

    # Python puts this file's folder at sys.path[0]. Replace it with the script's folder, and append the repo root so
    # `backend` imports without shadowing anything the script itself imports.
    sys.path[0] = str(script.parent)
    if str(_ROOT_DIR) not in sys.path:
        sys.path.append(str(_ROOT_DIR))
    os.chdir(script.parent)

    from backend.services.metal_capture import find_design, install_gui_stub

    install_gui_stub()
    t_import = time.perf_counter() - t0

    namespace = {'__name__': '__main__', '__file__': str(script), '__builtins__': __builtins__}
    sys.argv = [str(script)]
    script_error = None
    try:
        source = script.read_text(encoding='utf-8')
        code = compile(source, str(script), 'exec')
        exec(code, namespace)
    except SystemExit as exc:
        if exc.code not in (None, 0):
            script_error = {'message': f'Script called sys.exit({exc.code!r})', 'traceback': traceback.format_exc()}
    except BaseException as exc:  # noqa: BLE001 - report anything the script raises
        script_error = {'message': f'{type(exc).__name__}: {exc}', 'traceback': traceback.format_exc()}
    t_script = time.perf_counter() - t0 - t_import

    design = find_design(namespace)
    if design is None:
        if script_error:
            error, error_traceback = script_error['message'], script_error['traceback']
        else:
            error, error_traceback = _NO_DESIGN_MESSAGE, None
        _write(out_path, {'ok': False, 'error': error, 'traceback': error_traceback, 'design': None})
        return 0

    from backend.services.geometry_export import export_design

    try:
        exported = export_design(design)
    except BaseException as exc:  # noqa: BLE001
        _write(out_path, {
            'ok': False,
            'error': f'Failed to export design geometry: {type(exc).__name__}: {exc}',
            'traceback': traceback.format_exc(),
            'design': None,
        })
        return 0

    # Stamp the GDS layers the script set for particular structures (QUDES_GDS_LAYERS) on the shapes as metadata.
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
