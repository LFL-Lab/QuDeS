"""Child-process entry point for an Ansys build job.

Usage::

    python sim_worker.py <job.json> <result.json>

It runs ``ansys_build.build()`` in its own interpreter, or ``results_export.export()`` for the action 'results' and
``quantum/epr_aedt.run()`` for the action 'epr'. A separate process is needed because pyaedt holds a process-wide AEDT
session, a build can take many minutes, and canceling must be able to kill the whole process tree (the worker and the
AEDT it launched) without touching the web server.

Progress goes to stdout line by line, and the parent streams it to the UI. The structured result goes to
<result.json>.
"""
from __future__ import annotations

import json
import sys
import time
import traceback
from pathlib import Path

_ROOT_DIR = Path(__file__).resolve().parents[2]
# The last line on stdout. A graphical AEDT left open for the user inherits this process's stdout, so the pipe stays
# open after the worker exits. The parent stops reading at this marker instead of waiting for EOF.
DONE_MARKER = '__SIM_WORKER_DONE__'


def main(job_path: str, out_path: str) -> int:
    """Run the job in `job_path` and write its result to `out_path`.

    Returns
    -------
    int
        Always 0. A failure is reported in the result (``ok`` false, with ``error`` and ``traceback``).
    """
    # Python puts this file's folder at sys.path[0]. Swap it for the project root.
    sys.path[0] = str(_ROOT_DIR)
    t0 = time.time()

    def log(msg: str) -> None:
        """Print a progress line stamped with the seconds since the start."""
        print(f'[{time.time() - t0:7.1f}s] {msg}', flush=True)

    job = json.loads(Path(job_path).read_text(encoding='utf-8'))
    try:
        if job.get('action') == 'results':
            from backend.services.results_export import export

            result = {'ok': True, **export(job, log)}
        elif job.get('action') == 'epr':
            from backend.services.quantum.epr_aedt import run

            result = {'ok': True, **run(job, log)}
        else:
            from backend.services.ansys_build import build

            result = {'ok': True, **build(job, log)}
    except BaseException as exc:  # noqa: BLE001 - report anything
        log(f'FAILED: {type(exc).__name__}: {exc}')
        result = {'ok': False, 'error': f'{type(exc).__name__}: {exc}', 'traceback': traceback.format_exc()}
    Path(out_path).write_text(json.dumps(result, default=str), encoding='utf-8')
    print(DONE_MARKER, flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1], sys.argv[2]))
