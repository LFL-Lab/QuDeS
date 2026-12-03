"""The JosephsonCircuits.jl process of the Schematic tab's JosephsonCircuits engine.

Julia runs in one long-lived process (jc_worker.jl), so the package is loaded and compiled only once. This module
starts the process on demand, talks to it with one JSON line per request and per answer, and restarts it when it dies.
It can also report whether the pieces are installed without starting anything.

Answer lines start with `MARK`; every other line on the process's output is ignored.
"""
from __future__ import annotations

import atexit
import json
import os
import queue
import re
import subprocess
import threading
import time
from collections import deque
from pathlib import Path

from backend.services import child_env
from backend.services.layout.engine_devicelayout import _julia
from backend.services.schematic.common import SchematicError

PROJECT_DIR = Path(__file__).resolve().parents[4] / 'tools' / 'schematic_env' / 'julia'
WORKER = Path(__file__).with_name('jc_worker.jl')
MARK = '@@QUDES@@ '
STARTUP_TIMEOUT_S = float(os.environ.get('QUDES_JC_STARTUP_TIMEOUT_S', '900'))
SOLVE_TIMEOUT_S = float(os.environ.get('QUDES_JC_TIMEOUT_S', '900'))
SETUP_HINT = ('Set it up with Set up in the harmonic balance panel, or run `python launcher/layout_setup.py --tool '
              'josephson` (it installs Julia and the packages), or set QUDES_JULIA to a Julia 1.10+ executable and add '
              f'JosephsonCircuits and JSON3 to the project in {PROJECT_DIR}.')


STDERR_LINES_KEPT = 40  # last lines of the process's stderr kept for error messages
STDERR_LINES_SHOWN = 6  # of those, how many an error message quotes
MANIFEST_ENTRY_CHARS = 2000  # how far after its header a Manifest.toml entry's version line is looked for


def _project() -> Path:
    """The Julia project folder (QUDES_JC_PROJECT overrides the bundled one)."""
    return Path(os.environ.get('QUDES_JC_PROJECT') or PROJECT_DIR)


# ------------------------------------------------------------------ the Julia process

def _missing() -> tuple[str | None, Path, str | None]:
    """The Julia executable, the project folder, and what is missing to start the worker (None if nothing is)."""
    julia = _julia()
    project = _project()
    if not julia:
        return julia, project, f'Julia not found. {SETUP_HINT}'
    if not (project / 'Manifest.toml').is_file():
        return julia, project, f'JosephsonCircuits.jl is not installed in {project}. {SETUP_HINT}'
    return julia, project, None


def status() -> dict:
    """Report whether Julia and the package are in place, checked on disk without starting anything.

    Returns
    -------
    dict
        ``available`` (bool), ``version`` (e.g. ``'JosephsonCircuits 0.4.1'``, or None) and ``note`` (what is
        missing and how to install it, or None).
    """
    _, project, missing = _missing()
    if missing:
        return {'available': False, 'version': None, 'note': missing}
    manifest = project / 'Manifest.toml'
    manifest_text = manifest.read_text(encoding='utf-8')
    head = manifest_text.find('[[deps.JosephsonCircuits]]')
    match = None
    if head >= 0:
        entry = manifest_text[head:head + MANIFEST_ENTRY_CHARS]
        match = re.search(r'^version = "([^"]+)"', entry, re.M)
    if not match:
        return {'available': False, 'version': None,
                'note': f'JosephsonCircuits.jl is not in {manifest}. {SETUP_HINT}'}
    return {'available': True, 'version': f'JosephsonCircuits {match.group(1)}', 'note': None}


class Canceled(SchematicError):
    """The run was stopped from the page by `cancel`, which ended the Julia process."""


class _Worker:
    """The one Julia process and the lock that lets one request at a time talk to it."""

    def __init__(self) -> None:
        self.cancelled = False  # cancel() ended the process while a request waited on it
        self.busy = False
        self.proc: subprocess.Popen | None = None
        self.lines: queue.Queue = queue.Queue()
        self.tail: deque = deque(maxlen=STDERR_LINES_KEPT)
        self.lock = threading.Lock()
        self.info: dict = {}

    def _pump(self, stream, lines: queue.Queue | None) -> None:
        """Drain one of the process's pipes into `lines`, or into `tail` when `lines` is None.

        Each process has its own queue, so a process that was killed can never put its end-of-output marker (None)
        into the queue of the process that replaced it.
        """
        for line in stream:
            if lines is not None:
                lines.put(line)
            else:
                self.tail.append(line.rstrip())
        if lines is not None:
            lines.put(None)

    def _start(self) -> None:
        """Start the Julia process and wait for its ready line."""
        julia, project, missing = _missing()
        if missing:
            raise SchematicError(missing)
        self.tail.clear()
        self.lines = queue.Queue()
        self.proc = subprocess.Popen(
            [julia, f'--project={project}', '--threads=auto', '--startup-file=no', str(WORKER)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8',
            errors='replace', bufsize=1, env=child_env.clean_env())
        threading.Thread(target=self._pump, args=(self.proc.stdout, self.lines), daemon=True).start()
        threading.Thread(target=self._pump, args=(self.proc.stderr, None), daemon=True).start()
        ready = self._read(STARTUP_TIMEOUT_S, 'start JosephsonCircuits.jl')
        if not ready.get('ready'):
            self.stop()
            raise SchematicError('JosephsonCircuits.jl did not start' + self._why())
        self.info = ready

    def _why(self) -> str:
        """The last stderr lines, to append to an error message ('' if there are none)."""
        if not self.tail:
            return ''
        return ': ' + ' | '.join(list(self.tail)[-STDERR_LINES_SHOWN:])

    def _read(self, timeout: float, what: str) -> dict:
        """Wait up to `timeout` seconds for the next answer line; `what` names the wait in the timeout message."""
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                self.stop()
                raise SchematicError(f'Timed out trying to {what} ({timeout:.0f} s)')
            try:
                line = self.lines.get(timeout=min(left, 1.0))
            except queue.Empty:
                # A process that died without closing its pipe still has to end the wait.
                if self.proc is not None and self.proc.poll() is not None:
                    self.lines.put(None)
                continue
            if line is None:
                code = self.proc.poll() if self.proc else None
                self.stop()
                if self.cancelled:
                    raise Canceled('Stopped')
                raise SchematicError(f'JosephsonCircuits.jl stopped (exit code {code})' + self._why())
            if line.startswith(MARK):
                return json.loads(line[len(MARK):])

    def request(self, payload: dict, timeout: float = SOLVE_TIMEOUT_S) -> dict:
        """Send one request, starting the process if needed, and return its answer."""
        with self.lock:
            self.cancelled, self.busy = False, True
            try:
                if self.proc is None or self.proc.poll() is not None:
                    self._start()
                try:
                    self.proc.stdin.write(json.dumps(payload) + '\n')
                    self.proc.stdin.flush()
                except OSError as exc:
                    self.stop()
                    if self.cancelled:
                        raise Canceled('Stopped') from None
                    raise SchematicError(f'Could not talk to JosephsonCircuits.jl: {exc}') from None
                return self._read(timeout, 'solve')
            finally:
                self.busy = False

    def cancel(self) -> bool:
        """End the process if a request is waiting on it (the page's Stop), and return whether one was."""
        if not self.busy:
            return False
        self.cancelled = True
        self.stop()
        return True

    def stop(self) -> None:
        """Kill the process if it is running."""
        proc, self.proc = self.proc, None
        if proc is not None and proc.poll() is None:
            proc.kill()


_worker = _Worker()
atexit.register(_worker.stop)


def stop_worker() -> None:
    """Kill the Julia process if it is running."""
    _worker.stop()


def cancel() -> bool:
    """Stop the run in progress, if there is one; its request raises `Canceled`. Returns whether there was one."""
    return _worker.cancel()


def request(payload: dict, timeout: float = SOLVE_TIMEOUT_S) -> dict:
    """Send one request to the Julia process, started on demand, and return its answer.

    Raises
    ------
    SchematicError
        If the process cannot start, fails or times out after `timeout` seconds.
    Canceled
        If the run was stopped from the page.
    """
    return _worker.request(payload, timeout)


def info() -> dict:
    """Return what the running process said about itself when it started (version, threads)."""
    return _worker.info
