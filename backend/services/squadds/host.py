"""The API's side of the SQuADDS worker (worker.py): started when first needed, kept alive, restarted if it dies.

Calls are serialized: one worker answers one query at a time. ``state()`` is what the panel shows: ``stopped`` (never
started, or stopped), ``starting`` (importing SQuADDS and reading the database, 10-30 s the first time), ``ready`` or
``error``.
"""
from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time
from typing import Any

from backend.services import app_paths
from backend.services.squadds import store

CALL_TIMEOUT_S = float(os.environ.get('QUDES_SQUADDS_CALL_TIMEOUT_S', '300'))
_MIN_WAIT_S = 0.1  # shortest wait for a response line, so a passed deadline still reads once


class SquaddsError(RuntimeError):
    """The worker failed, exited or timed out."""


class SquaddsInputError(SquaddsError):
    """The worker could not answer the query as asked (a bad target, the database not downloaded...)."""


class _Worker:
    """One worker child process, spoken to in JSON lines over its stdin and stdout."""

    LABEL = 'SQuADDS'  # in the messages
    LOG_NAME = 'worker.log'  # in store.data_dir()

    def __init__(self):
        self._lock = threading.Lock()
        self._proc: subprocess.Popen | None = None
        self._lines: queue.Queue[str | None] = queue.Queue()
        self._next_id = 0
        self._state: dict[str, Any] = {'state': 'stopped', 'error': None, 'loaded': None, 'since': None}
        self._log = None

    def state(self) -> dict:
        """A copy of the worker's state, 'stopped' when a ready worker's process has gone."""
        state = dict(self._state)
        if state['state'] == 'ready' and (self._proc is None or self._proc.poll() is not None):
            state['state'] = 'stopped'
        return state

    def _command(self) -> list[str]:
        """The command line of the worker process."""
        return [sys.executable, '-m', 'backend.services.squadds.worker', str(store.dataset_dir())]

    def _start(self) -> None:
        """Start the process, its stderr going to the log, and a thread pumping its stdout lines into a queue."""
        root = store.data_dir()
        root.mkdir(parents=True, exist_ok=True)
        # the log stays open as long as the process writes to it
        self._log = open(root / self.LOG_NAME, 'a', encoding='utf-8', errors='replace')  # noqa: SIM115
        self._log.write(f'\n--- {self.LABEL} worker started {time.strftime("%Y-%m-%d %H:%M:%S")} ---\n')
        self._log.flush()
        self._proc = subprocess.Popen(
            self._command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self._log, text=True,
            encoding='utf-8', errors='replace', env=store.child_env(), cwd=str(app_paths.ROOT),
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        self._lines = lines = queue.Queue()
        proc = self._proc

        def pump() -> None:
            assert proc.stdout is not None
            for line in proc.stdout:
                lines.put(line)
            lines.put(None)

        threading.Thread(target=pump, daemon=True, name='squadds-worker-pump').start()

    def stop(self) -> None:
        """Kill the process and close the log; the state becomes 'stopped' unless it shows an error."""
        proc, self._proc = self._proc, None
        if proc and proc.poll() is None:
            proc.kill()
        if self._log:
            self._log.close()
            self._log = None
        if self._state['state'] != 'error':
            self._state.update(state='stopped')

    def call(self, op: str, args: dict | None = None, timeout: float = CALL_TIMEOUT_S) -> Any:
        """Send one request to the worker, starting it if needed, and wait for its answer.

        Raises
        ------
        SquaddsInputError
            If the worker says the request cannot be answered as asked.
        SquaddsError
            If the worker fails, exits or does not answer within ``timeout`` seconds (it is then restarted on the
            next call).
        """
        with self._lock:
            if self._proc is None or self._proc.poll() is not None:
                self._state.update(state='starting', error=None, since=time.time())
                self._start()
            elif self._state['state'] != 'ready':
                self._state.update(state='starting', since=self._state.get('since') or time.time())
            assert self._proc is not None and self._proc.stdin is not None
            self._next_id += 1
            req_id = self._next_id
            try:
                self._proc.stdin.write(json.dumps({'id': req_id, 'op': op, 'args': args or {}}) + '\n')
                self._proc.stdin.flush()
            except OSError:
                self._fail(f'The {self.LABEL} worker stopped; try again.')
            deadline = time.monotonic() + timeout
            while True:
                try:
                    line = self._lines.get(timeout=max(_MIN_WAIT_S, deadline - time.monotonic()))
                except queue.Empty:
                    self._fail(f'{self.LABEL} did not answer within {timeout:.0f} s and was restarted.')
                if line is None:
                    self._fail(f'The {self.LABEL} worker exited unexpectedly (see {store.data_dir() / self.LOG_NAME}).')
                try:
                    resp = json.loads(line)
                except ValueError:
                    continue
                if resp.get('id') != req_id:
                    continue
                if not resp.get('ok'):
                    self._state.update(state='ready')
                    if resp.get('input'):
                        raise SquaddsInputError(resp.get('error') or 'Bad query')
                    raise SquaddsError(resp.get('error') or f'{self.LABEL} error')
                if op == 'load':
                    self._state.update(loaded=resp['result'])
                self._state.update(state='ready', error=None)
                return resp['result']

    def _fail(self, message: str):
        """Stop the worker, show the error and raise it."""
        self.stop()
        self._state.update(state='error', error=message)
        raise SquaddsError(message)


worker = _Worker()


def warm() -> None:
    """Start the worker and load the database in the background, so the first query does not wait for it.

    The panel calls this when it opens. Nothing happens when the database is not downloaded or the worker is already
    starting or ready.
    """
    if not store.downloaded() or worker.state()['state'] in ('starting', 'ready'):
        return

    def run() -> None:
        try:
            worker.call('load')
        except SquaddsError:
            pass  # the state says what went wrong

    worker._state.update(state='starting', error=None, since=time.time())
    threading.Thread(target=run, daemon=True, name='squadds-warm').start()


def query(**args) -> dict:
    """Ask the worker for the designs closest to a set of targets (see ``library.Library.query``)."""
    return worker.call('query', args)
