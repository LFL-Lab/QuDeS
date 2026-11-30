"""A long-lived engine process for the Design tab.

    python engine_host.py

Importing gdsfactory, qpdk or Qiskit Metal takes seconds, so the Design tab keeps one process per Python environment
alive and talks to it in JSON lines: one request per stdin line, one response per stdout line.

::

    {"id": 7, "engine": "gdswell", "op": "build", "args": {"doc": {...}}}
 -> {"id": 7, "ok": true, "result": {...}}
 -> {"id": 7, "ok": false, "error": "ValueError: ...", "traceback": "..."}

The ops are listed in ``OPS``. Most are a function of the same name in the engine module
``backend.services.layout.engine_<name>``. The exceptions are ``sensitivity`` and ``ruler_params`` (drag handles, see
sensitivity.py), ``thumbnail`` (one component built alone for the Design tab's palette pictures, see thumbnails.py) and
``import_match`` (the GDS import, see gds_import/).

Anything the libraries print goes to stderr, so it can never corrupt the protocol stream.
"""
from __future__ import annotations

import importlib
import json
import os
import sys
import traceback
from pathlib import Path

_ROOT_DIR = Path(__file__).resolve().parents[3]
OPS = ('status', 'library', 'library_warnings', 'route_params', 'build', 'script', 'sensitivity', 'ruler_params', 'import_match', 'thumbnail')


def thumbnail_shapes(built: dict) -> dict:
    """Reduce a one-component build to what a palette picture needs.

    Parameters
    ----------
    built : dict
        The engine's build result.

    Returns
    -------
    dict
        ``{'shapes': [{subtract, helper, polygons}], 'error': str | None}``: the drawn shapes' polygons (mm), fixtures
        left out, and the component's error if it did not build.
    """
    shapes = []
    for shape in (built.get('design') or {}).get('shapes') or []:
        if shape.get('fixture'):
            continue
        shapes.append({'subtract': bool(shape.get('subtract')), 'helper': bool(shape.get('helper')),
                       'polygons': shape.get('polygons') or []})
    errors = built.get('errors') or {}
    error = next(iter(errors.values()), None) if errors else None
    return {'shapes': shapes, 'error': error}


def _run(request: dict):
    """Carry out one request and return its result. Raises whatever the engine raises."""
    op = request.get('op')
    if op not in OPS:
        raise ValueError(f'Unknown op {op!r}')
    engine = importlib.import_module(f"backend.services.layout.engine_{request['engine']}")
    args = request.get('args') or {}
    if op in ('sensitivity', 'ruler_params'):
        # Generic over engines: they only need the engine's build and library.
        from backend.services.layout import sensitivity

        if op == 'sensitivity':
            return sensitivity.compute(engine, **args)
        return sensitivity.ruler_params(engine, **args)
    if op == 'thumbnail':
        return thumbnail_shapes(engine.build(**args))
    if op == 'import_match':
        # The GDS import fits a library component to a piece of a GDS.
        from backend.services.gds_import import host_ops

        return host_ops.import_match(engine, request['engine'], **args)
    return getattr(engine, op)(**args)


def serve(stdin, protocol_out) -> None:
    """Answer JSON-line requests from `stdin` on `protocol_out` until `stdin` ends."""
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get('id')
            response = {'id': request_id, 'ok': True, 'result': _run(request)}
        except BaseException as exc:  # noqa: BLE001 - the host must survive any engine failure
            response = {'id': request_id, 'ok': False, 'error': f'{type(exc).__name__}: {exc}',
                        'traceback': traceback.format_exc()}
        protocol_out.write(json.dumps(response, default=str) + '\n')
        protocol_out.flush()


def main() -> int:
    """Run the host on stdin and stdout."""
    if str(_ROOT_DIR) not in sys.path:
        sys.path.insert(0, str(_ROOT_DIR))
    os.environ.setdefault('QISKIT_METAL_HEADLESS', '1')
    os.environ.setdefault('MPLBACKEND', 'Agg')
    protocol_out = sys.stdout
    sys.stdout = sys.stderr  # stray prints must not corrupt the response stream
    serve(sys.stdin, protocol_out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
