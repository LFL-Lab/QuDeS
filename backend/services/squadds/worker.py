"""The SQuADDS worker: a long-lived child process holding the database in memory.

    python -m backend.services.squadds.worker <dataset folder>

Importing SQuADDS takes 10-20 s, because it brings pyEPR, pyaedt, scqubits and numba, and merging the qubit and
resonator tables takes a few seconds more. So the API keeps one of these alive (host.py) instead of paying that per
query. The protocol is JSON lines, like the Design tab's engine host::

    {"id": 3, "op": "query", "args": {"system": "qubit_cavity", "targets": {...}, "num_top": 5}}
 -> {"id": 3, "ok": true, "result": {...}}
 -> {"id": 3, "ok": false, "error": "...", "input": true}     # a query the database cannot answer as asked

The ops are ``ping``, ``load`` (read and merge the tables, which the panel's warm-up asks for) and ``query``. SQuADDS
prints a lot, so the real stdout is kept for the protocol and everything else goes to stderr, which the host writes to
worker.log.
"""
from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path

_ROOT_DIR = Path(__file__).resolve().parents[3]
OPS = ('ping', 'load', 'query')


def serve(stdin, protocol_out, library) -> None:
    """Answer JSON-line requests from ``stdin`` on ``protocol_out`` until the input ends.

    Every failure becomes an error response, so the worker survives any query. ``input`` marks a query error or a
    missing database file, which are the request's fault rather than the worker's.
    """
    from backend.services.squadds.systems import QueryError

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
                raise QueryError(f'Unknown op {op!r}')
            if op == 'ping':
                result = {'pid': os.getpid()}
            elif op == 'load':
                result = library.load()
            else:
                result = library.query(**(req.get('args') or {}))
            response = {'id': req_id, 'ok': True, 'result': result}
        except BaseException as exc:  # noqa: BLE001 - the worker must survive any query
            if isinstance(exc, QueryError):
                message = str(exc)
            else:
                message = f'{type(exc).__name__}: {exc}'
            response = {'id': req_id, 'ok': False, 'error': message,
                        'input': isinstance(exc, (QueryError, FileNotFoundError)),
                        'traceback': traceback.format_exc()}
        protocol_out.write(json.dumps(response, default=str) + '\n')
        protocol_out.flush()


def main(argv: list[str]) -> int:
    """Entry point: serve stdin with the database in ``argv[1]``, keeping stdout for the protocol."""
    if str(_ROOT_DIR) not in sys.path:
        sys.path.insert(0, str(_ROOT_DIR))
    os.environ.setdefault('MPLBACKEND', 'Agg')
    os.environ.setdefault('QISKIT_METAL_HEADLESS', '1')
    protocol_out = sys.stdout
    sys.stdout = sys.stderr  # stray prints must not corrupt the response stream
    from backend.services.squadds.library import Library

    serve(sys.stdin, protocol_out, Library(argv[1] if len(argv) > 1 else None))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
