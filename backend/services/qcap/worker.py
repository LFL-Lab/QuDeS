"""The QCap worker: a long-lived child process holding torch and the loaded QCap models.

    python -m backend.services.qcap.worker <model folder>

Importing torch and SQuADDS's ML package takes a few seconds. The first prediction compiles the method-of-moments solver
with numba, which takes up to a few minutes once and is then cached in <app>/user_data/squadds/numba. A loaded
model also caches the embedding and prior of every layout it has seen. So the API keeps one of these alive (host.py)
instead of paying that per estimate, and torch never loads into the API process.

The protocol is JSON lines, like the SQuADDS worker::

    {"id": 3, "op": "predict", "args": {"gds": "...", "model": "qcap", "eps_r": 11.45, "thickness_um": 350}}
 -> {"id": 3, "ok": true, "result": {"names": [...], "matrix_fF": [[...]], "points": [[x, y], ...], ...}}

The ops are ``ping`` and ``predict``. ``points`` holds one point inside each conductor body (C1..Cn) of the prepared
layout, so the API can tell which of its nets each body is.
"""
from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path

_ROOT_DIR = Path(__file__).resolve().parents[3]
OPS = ('ping', 'predict')
MODELS = ('qcap', 'qcap-fast')
_MAX_DEFAULT_THREADS = 8  # torch threads per predictor unless QUDES_QCAP_THREADS says otherwise


class InputError(ValueError):
    """A request the worker cannot serve as asked: unknown op or model, missing layout, missing model files."""


class Models:
    """The predictors, one per model, made when first asked for."""

    def __init__(self, folder: str | None):
        self.folder = folder
        self._pred: dict = {}

    def predictor(self, name: str):
        """The loaded predictor of one model, loading and checking its files the first time.

        Raises
        ------
        InputError
            For an unknown model, or model files that are missing or fail their sha256 check.
        """
        if name not in MODELS:
            raise InputError(f'Unknown QCap model {name!r}; one of {", ".join(MODELS)}')
        if name not in self._pred:
            from squadds.ml.capacitance import CapacitancePredictor, load_model
            from squadds.ml.capacitance.models import ModelIntegrityError

            try:
                model = load_model(name, path=self.folder)
            except ModelIntegrityError as exc:
                raise InputError(f'The {name} model files are missing or altered ({exc}); download them again') from exc
            threads = int(os.environ.get('QUDES_QCAP_THREADS') or min(_MAX_DEFAULT_THREADS, os.cpu_count() or 1))
            self._pred[name] = CapacitancePredictor(model, threads=threads)
        return self._pred[name]

    def predict(self, gds: str, model: str = 'qcap', eps_r: float = 11.45, thickness_um: float = 350.0) -> dict:
        """QCap's capacitance matrix of one GDS layout.

        Returns
        -------
        dict
            ``names`` and ``matrix_fF`` (ground first), ``points`` (one per body), ``warnings``, ``checks``, timing and
            model details, and ``min_gap_um``.
        """
        import warnings

        from squadds.ml.capacitance import prepare_layout

        if not Path(gds).is_file():
            raise InputError(f'No layout file {gds}')
        predictor = self.predictor(model)
        prepared = prepare_layout(gds)
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')  # every warning is in the result
            result = predictor.predict(prepared, eps_r=float(eps_r), thickness_um=float(thickness_um))
        points = [list(b.representative_point().coords[0]) for b in prepared.conductors]
        return {
            'names': list(result.names), 'matrix_fF': [[float(v) for v in row] for row in result.matrix_fF],
            'points': points, 'warnings': list(result.warnings), 'checks': result.checks,
            'timing_s': result.timing_s, 'model': result.model, 'title': result.title,
            'prior_version': result.prior_version, 'substrate': result.substrate,
            'weights_sha256': result.weights_sha256, 'cached': bool(result.cached), 'threads': result.threads,
            'min_gap_um': float(prepared.min_gap_um),
        }


def serve(stdin, protocol_out, models: Models) -> None:
    """Answer JSON-line requests from ``stdin`` on ``protocol_out`` until the input ends.

    Every failure becomes an error response, so the worker survives any request. ``input`` marks errors that are the
    request's fault rather than the worker's.
    """
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get('id')
            op = req.get('op')
            if op not in OPS:
                raise InputError(f'Unknown op {op!r}')
            if op == 'ping':
                result = {'pid': os.getpid()}
            else:
                result = models.predict(**(req.get('args') or {}))
            response = {'id': req_id, 'ok': True, 'result': result}
        except BaseException as exc:  # noqa: BLE001 - the worker must survive any request
            input_err = isinstance(exc, (InputError, ValueError, FileNotFoundError))
            if input_err:
                message = str(exc)
            else:
                message = f'{type(exc).__name__}: {exc}'
            response = {'id': req_id, 'ok': False, 'error': message, 'input': input_err,
                        'traceback': traceback.format_exc()}
        protocol_out.write(json.dumps(response, default=str) + '\n')
        protocol_out.flush()


def main(argv: list[str]) -> int:
    """Entry point: serve stdin with the models in ``argv[1]``, keeping stdout for the protocol."""
    if str(_ROOT_DIR) not in sys.path:
        sys.path.insert(0, str(_ROOT_DIR))
    protocol_out = sys.stdout
    sys.stdout = sys.stderr  # stray prints must not corrupt the response stream
    serve(sys.stdin, protocol_out, Models(argv[1] if len(argv) > 1 else None))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
