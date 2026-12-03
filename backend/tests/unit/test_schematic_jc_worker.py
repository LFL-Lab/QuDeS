"""The JosephsonCircuits.jl process of the Schematic tab (services/schematic/jc/worker.py), without Julia: the process is
replaced by a stand-in that speaks the same line protocol.

How the app talks to Julia:
- status() checks on disk only: Julia found (QUDES_JULIA / tools), the project's Manifest.toml present and listing
  JosephsonCircuits with a version.
- The process is started on the first request: `julia --project=<project> ... jc_worker.jl`. Its stdout is read line by
  line; only lines starting with MARK ('@@QUDES@@ ') carry JSON, everything else is ignored. Its stderr is kept (the
  last 40 lines) to explain a failure. The first message must be {"ready": true, ...} (kept as info()).
- A request is one JSON line on stdin; the answer is the next marked line.
- Failures are SchematicErrors: Julia or the package missing (with the setup hint), a start that does not say ready, the
  process ending (with its exit code and the last stderr lines), a timeout (the process is killed), a broken pipe.
- A process that died is started again by the next request.
"""
import json
import queue
import threading

import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.jc import worker


class FakeProc:
    """A worker process: says `hello` when started, answers each request with `answer(request)` (a list of stdout lines;
    None in it ends the process with `code`)."""

    def __init__(self, hello, answer, stderr=(), code=1, broken_stdin=False):
        self.out = queue.Queue()
        self.code, self.exit_code, self.answer = None, code, answer
        self.args = None
        self.received = []
        for line in hello:
            self._emit(line)
        self.stdout = iter(self.out.get, None)
        self.stderr = iter([f'{s}\n' for s in stderr])
        proc = self

        class Stdin:
            def write(self, text):
                if broken_stdin:
                    raise BrokenPipeError('pipe closed')
                req = json.loads(text)
                proc.received.append(req)
                for line in proc.answer(req):
                    proc._emit(line)

            def flush(self):
                pass

        self.stdin = Stdin()

    def _emit(self, line):
        if line is None:
            self.code = self.exit_code
            self.out.put(None)
        else:
            self.out.put(line + '\n')

    def poll(self):
        return self.code

    def kill(self):
        if self.code is None:
            self.code = -9
            self.out.put(None)


def marked(obj):
    return worker.MARK + json.dumps(obj)


@pytest.fixture
def setup(monkeypatch, tmp_path):
    """Julia 'found', the project 'installed', and Popen replaced: setup(make) where make(args) -> FakeProc."""
    (tmp_path / 'Manifest.toml').write_text('', encoding='utf-8')
    monkeypatch.setenv('QUDES_JC_PROJECT', str(tmp_path))
    monkeypatch.setattr(worker, '_julia', lambda: 'julia.exe')
    procs = []

    def install(make):
        def popen(args, **kw):
            p = make()
            p.args = args
            procs.append(p)
            return p
        monkeypatch.setattr(worker.subprocess, 'Popen', popen)
        return procs

    w = worker._Worker()
    yield w, install, tmp_path
    w.stop()


def echo(req):
    return ['some log line', marked({'ok': True, 'echo': req})]


# --- status -----------------------------------------------------------------------------------------------------------

def test_without_julia_the_engine_is_not_available(monkeypatch):
    monkeypatch.setattr(worker, '_julia', lambda: None)
    st = worker.status()
    assert st['available'] is False and st['version'] is None and st['note'].startswith('Julia not found.')


def test_the_project_folder_can_be_moved_by_the_environment(monkeypatch, tmp_path):
    monkeypatch.setenv('QUDES_JC_PROJECT', str(tmp_path))
    assert worker._project() == tmp_path
    monkeypatch.delenv('QUDES_JC_PROJECT')
    assert worker._project() == worker.PROJECT_DIR


# --- starting and talking ---------------------------------------------------------------------------------------------

def test_a_request_starts_the_process_and_gets_the_marked_answer(setup):
    w, install, project = setup
    procs = install(lambda: FakeProc(['Julia banner', marked({'ready': True, 'version': '0.5', 'threads': 4})], echo))
    assert w.request({'op': 'solve', 'n': 1}, timeout=5) == {'ok': True, 'echo': {'op': 'solve', 'n': 1}}
    assert w.info == {'ready': True, 'version': '0.5', 'threads': 4}
    assert procs[0].args == ['julia.exe', f'--project={project}', '--threads=auto', '--startup-file=no', str(worker.WORKER)]
    w.request({'op': 'again'}, timeout=5)
    assert len(procs) == 1 and procs[0].received == [{'op': 'solve', 'n': 1}, {'op': 'again'}]  # one process for both


def test_a_process_that_died_is_started_again(setup):
    w, install, _ = setup
    procs = install(lambda: FakeProc([marked({'ready': True})], echo))
    w.request({'op': 1}, timeout=5)
    procs[0].kill()
    w.request({'op': 2}, timeout=5)
    assert len(procs) == 2 and procs[1].received == [{'op': 2}]


def test_julia_or_the_package_missing_is_explained(setup, monkeypatch):
    w, _, project = setup
    (project / 'Manifest.toml').unlink()
    with pytest.raises(SchematicError, match='JosephsonCircuits.jl is not installed in'):
        w.request({'op': 1})
    monkeypatch.setattr(worker, '_julia', lambda: None)
    with pytest.raises(SchematicError, match=r'Julia not found. Set it up with Set up in the harmonic balance panel, or run `python launcher/layout_setup.py --tool josephson`'):
        w.request({'op': 1})


def test_a_start_that_does_not_say_ready_is_a_failure_with_its_stderr(setup):
    w, install, _ = setup
    install(lambda: FakeProc([marked({'ready': False})], echo, stderr=['ERROR: LoadError', 'Package not found']))
    with pytest.raises(SchematicError) as err:
        w.request({'op': 1}, timeout=5)
    assert str(err.value) == 'JosephsonCircuits.jl did not start: ERROR: LoadError | Package not found'
    assert w.proc is None


def test_a_restart_does_not_quote_the_dead_process_stderr(setup):
    w, install, _ = setup
    made = iter([FakeProc([marked({'ready': True})], echo),
                 FakeProc([marked({'ready': False})], echo, stderr=['boom'])])
    install(lambda: next(made))
    w.tail.append('old line')
    w._start()
    assert list(w.tail) == []
    w.stop()
    with pytest.raises(SchematicError) as err:
        w._start()
    assert 'boom' in str(err.value) and 'old line' not in str(err.value)


def test_a_process_that_ends_while_answering_reports_its_exit_code(setup):
    w, install, _ = setup
    install(lambda: FakeProc([marked({'ready': True})], lambda req: ['working', None], code=3))
    with pytest.raises(SchematicError, match=r'JosephsonCircuits.jl stopped \(exit code 3\)'):
        w.request({'op': 1}, timeout=5)
    assert w.proc is None


def test_an_answer_that_does_not_come_in_time_stops_the_process(setup):
    w, install, _ = setup
    procs = install(lambda: FakeProc([marked({'ready': True})], lambda req: []))
    with pytest.raises(SchematicError, match=r'Timed out trying to solve \(0 s\)'):
        w.request({'op': 1}, timeout=0.2)
    assert procs[0].code == -9 and w.proc is None


def test_a_process_that_exits_silently_is_noticed(setup):
    w, install, _ = setup

    def quiet(req):
        procs[0].code = 7  # gone, but its output pipe never ends
        return []

    procs = install(lambda: FakeProc([marked({'ready': True})], quiet))
    with pytest.raises(SchematicError, match=r'stopped \(exit code 7\)'):
        w.request({'op': 1}, timeout=5)


def test_a_broken_pipe_to_the_process_is_reported(setup):
    w, install, _ = setup
    install(lambda: FakeProc([marked({'ready': True})], echo, broken_stdin=True))
    with pytest.raises(SchematicError, match='Could not talk to JosephsonCircuits.jl: pipe closed'):
        w.request({'op': 1}, timeout=5)
    assert w.proc is None


def test_stderr_lines_are_kept_to_explain_failures():
    w = worker._Worker()
    w._pump(iter(f'line {i}\n' for i in range(50)), None)
    assert len(w.tail) == 40 and w.tail[-1] == 'line 49'
    assert w._why() == ': ' + ' | '.join(f'line {i}' for i in range(44, 50))
    assert worker._Worker()._why() == ''


def test_stdout_lines_go_to_the_queue_and_end_with_a_marker():
    w = worker._Worker()
    q = queue.Queue()
    w._pump(iter(['a\n', 'b\n']), q)
    assert [q.get(), q.get(), q.get()] == ['a\n', 'b\n', None]


def test_the_module_requests_go_to_one_shared_worker(monkeypatch):
    seen = []
    monkeypatch.setattr(worker._worker, 'request', lambda payload, timeout: seen.append((payload, timeout)) or {'ok': 1})
    assert worker.request({'op': 'x'}, 12) == {'ok': 1} and seen == [({'op': 'x'}, 12)]
    monkeypatch.setattr(worker._worker, 'info', {'version': 'v'})
    assert worker.info() == {'version': 'v'}


def test_stopping_twice_is_harmless():
    w = worker._Worker()
    w.stop()
    w.proc = FakeProc([], echo)
    w.stop()
    w.stop()
    assert w.proc is None
