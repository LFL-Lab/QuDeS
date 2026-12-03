"""launcher/launcher.py: the launcher's window, its terminal mode and its command line.

    <venv python> launcher/launcher.py [--setup] [--no-browser] [--web-port 5174] [--api-port 8767] [--console]

The command line
- the ports default to QUDES_WEB_PORT / ANSYS_SIM_WEB_PORT, else 5174 / 8767;
- --console, or a Python without tkinter, runs in the terminal; otherwise the small window.

The window (run_window): the app name, a status line, an indeterminate progress bar and four buttons - Open in browser
(enabled once everything runs), Restart backend, Logs (opens the log folder) and Quit - plus Copy link with QUDES_LAN=1. The launcher works in a background thread and
reports through a queue that the window polls every 400 ms:
- a status message replaces the status line (in the normal color again after an error);
- an error shows in red and stops the bar;
- 'started' stops the bar and enables Open in browser; from then on a process that stops is reported in red and the
  button is disabled again;
- Quit and the close box: "Stopping ...", every process stopped, the window destroyed (only once, however often it is
  asked);
- an icon that could not be loaded is shown as a red line (the window still works).

The terminal mode (run_console) prints "[kind] text" for each status, "Press Ctrl+C to stop." once running, then checks
every second: a stopped process ends it with 1 (naming it and the log folder); a failed start
prints "[error] ..." and returns 1; Ctrl+C returns 0. Every way out stops the processes.

Tk is replaced by recording fakes, the launcher by a scripted one; no window, process or browser is opened.
"""
import importlib.util
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture
def mod(monkeypatch, tmp_path):
    spec = importlib.util.spec_from_file_location('qudes_launcher_window', ROOT / 'launcher' / 'launcher.py')
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    monkeypatch.setattr(m, 'log_dir', lambda: tmp_path)
    return m


class FakeLauncher:
    """Scripted Launcher: `start_does(status)` runs in start(); `gone` (a value or a function) is what watch() returns."""

    instances = []

    def __init__(self, web_port, api_port, setup, open_browser, status, built_ui=None):
        self.web_port, self.api_port, self.setup, self.built_ui = web_port, api_port, setup, built_ui
        self.open_browser, self.status = open_browser, status
        self.url = f'http://localhost:{web_port}/'
        self.logs = Path('D:/app/user_data/logs')
        self.stops = 0
        self.gone = None
        self.start_does = lambda status: None
        self.backend = object()  # started by this window (None: found running)
        self.job = False  # a background job running in the app (None: the backend does not answer)
        self.restarts = []  # request_restart(now) calls
        self.apps_opened = 0  # open_app() calls (the browser, with the app's key)
        FakeLauncher.instances.append(self)

    def _busy_jobs(self):
        return None if self.job is None else ['Local Palace run'] if self.job else []

    def request_restart(self, now=True):
        self.restarts.append(now)

    def open_app(self):
        self.apps_opened += 1

    def start(self):
        self.start_does(self.status)

    def watch(self):
        return self.gone() if callable(self.gone) else self.gone

    def stop(self):
        self.stops += 1


def args(**kw):
    base = dict(web_port=5174, api_port=8767, setup=False, no_browser=False, console=False, built_ui=False)
    return SimpleNamespace(**{**base, **kw})


# --- the command line ------------------------------------------------------------------------------------------------

@pytest.fixture
def modes(mod, monkeypatch):
    ran = []
    monkeypatch.setattr(mod, 'run_console', lambda a: ran.append(('console', a)) or 0)
    monkeypatch.setattr(mod, 'run_window', lambda a: ran.append(('window', a)) or 0)
    for var in ('QUDES_WEB_PORT', 'ANSYS_SIM_WEB_PORT'):
        monkeypatch.delenv(var, raising=False)
    return ran


def test_the_default_is_the_window_on_the_usual_ports(mod, modes):
    assert mod.main([]) == 0
    (mode, a), = modes
    assert mode == 'window' and (a.web_port, a.api_port) == (5174, 8767)
    assert a.setup is False and a.no_browser is False


def test_the_ports_come_from_the_environment_or_the_options(mod, modes, monkeypatch):
    monkeypatch.setenv('QUDES_WEB_PORT', '5300')
    monkeypatch.setenv('ANSYS_SIM_WEB_PORT', '9100')
    mod.main(['--setup', '--no-browser'])
    mod.main(['--web-port', '6000', '--api-port', '9200'])
    assert [(a.web_port, a.api_port, a.setup, a.no_browser) for _, a in modes] == [
        (5300, 9100, True, True), (6000, 9200, False, False)]


def test_console_or_no_tkinter_runs_in_the_terminal(mod, modes, monkeypatch):
    mod.main(['--console'])
    monkeypatch.setitem(sys.modules, 'tkinter', None)  # a Python built without Tk
    mod.main([])
    assert [m for m, _ in modes] == ['console', 'console']


# --- the terminal mode -----------------------------------------------------------------------------------------------

@pytest.fixture
def no_sleep(mod, monkeypatch):
    monkeypatch.setattr(mod, 'time', SimpleNamespace(sleep=lambda s: None))


@pytest.fixture
def scripted(mod, monkeypatch):
    """Replaces Launcher: each new one runs `script['start']` in start() and answers `script['gone']` from watch()."""
    script = {'start': lambda status: None, 'gone': None}

    class Scripted(FakeLauncher):
        def __init__(self, *a, **k):
            super().__init__(*a, **k)
            self.start_does, self.gone = script['start'], script['gone']
    FakeLauncher.instances = []
    monkeypatch.setattr(mod, 'Launcher', Scripted)
    return script


def test_console_reports_a_process_that_stopped_and_fails(mod, scripted, no_sleep, capsys):
    scripted['gone'] = 'frontend'
    assert mod.run_console(args()) == 1
    assert capsys.readouterr().out.splitlines()[-1] == f'The frontend stopped - see {Path("D:/app/user_data/logs")}'
    assert FakeLauncher.instances[0].stops == 1


def test_console_prints_a_failed_start_and_fails(mod, scripted, capsys):
    def start(status):
        raise RuntimeError('Port 8767 is used by another program.')
    scripted['start'] = start
    assert mod.run_console(args()) == 1
    assert capsys.readouterr().out.strip() == '[error] Port 8767 is used by another program.'
    assert FakeLauncher.instances[0].stops == 1


def test_ctrl_c_stops_the_console_cleanly(mod, scripted):
    def start(status):
        raise KeyboardInterrupt
    scripted['start'] = start
    assert mod.run_console(args()) == 0
    assert FakeLauncher.instances[0].stops == 1


# --- the window ------------------------------------------------------------------------------------------------------

class Widget:
    def __init__(self, master=None, **kw):
        self.kw, self.grids, self.states, self.running = dict(kw), [], [], None
        self.removed = False
        Tk.widgets.append(self)

    def grid(self, **kw):
        self.grids.append(kw)

    def grid_remove(self):
        self.removed = True

    def configure(self, **kw):
        self.kw.update(kw)

    def state(self, flags):
        self.states.append(flags)

    def start(self, interval):
        self.running = True

    def stop(self):
        self.running = False


class StringVar:
    def __init__(self, value=''):
        self.value, self.history = value, [value]

    def set(self, v):
        self.value = v
        self.history.append(v)

    def get(self):
        return self.value


class Tk:
    widgets = []
    current = None
    hook = None  # called with the root after each callback mainloop runs

    def __init__(self):
        self.titled, self.pending, self.protocols, self.destroyed, self.steps = None, [], {}, 0, 0
        Tk.current = self

    def title(self, t):
        self.titled = t

    def resizable(self, *a):
        pass

    def after(self, ms, fn):
        self.pending.append((ms, fn))

    def protocol(self, name, fn):
        self.protocols[name] = fn

    def update(self):
        pass

    def destroy(self):
        self.destroyed += 1

    def mainloop(self):
        """Runs the scheduled callbacks in order (at most 8 rounds), until the window is destroyed."""
        while self.pending and not self.destroyed and self.steps < 8:
            self.steps += 1
            _, fn = self.pending.pop(0)
            fn()
            if Tk.hook:
                Tk.hook(self)


@pytest.fixture
def window(mod, monkeypatch, scripted):
    """Fake tkinter / ttk, the background thread run at once, the icon loaded; returns a helper to find widgets."""
    Tk.widgets, Tk.hook = [], None
    tk = types.ModuleType('tkinter')
    tk.Tk, tk.StringVar = Tk, StringVar
    ttk = types.ModuleType('tkinter.ttk')
    ttk.Frame = ttk.Label = ttk.Progressbar = ttk.Button = Widget
    tk.ttk = ttk
    monkeypatch.setitem(sys.modules, 'tkinter', tk)
    monkeypatch.setitem(sys.modules, 'tkinter.ttk', ttk)
    monkeypatch.setattr(mod, 'WINDOWS', False)
    monkeypatch.setattr(mod, 'set_window_icon', lambda root, icons: None)
    monkeypatch.setattr(mod, 'threading', SimpleNamespace(
        Thread=lambda target, daemon: SimpleNamespace(start=target)))
    opened = []
    monkeypatch.setattr(mod.webbrowser, 'open', opened.append)

    def find(text=None, var=False):
        for w in Tk.widgets:
            if text is not None and w.kw.get('text') == text:
                return w
            if var and 'textvariable' in w.kw:
                return w
        raise LookupError(text)

    return SimpleNamespace(find=find, opened=opened, script=scripted,
                           bar=lambda: next(w for w in Tk.widgets if w.kw.get('mode') == 'indeterminate'))


def test_the_window_shows_the_progress_then_enables_open_in_browser(mod, window):
    def start(status):
        status('Starting the backend ...')
        status('Running at http://localhost:5174/', 'ok')
    window.script['start'] = start
    assert mod.run_window(args()) == 0
    root = Tk.current
    assert root.titled == 'QuDeS'
    status = window.find(var=True).kw['textvariable']
    assert status.history[:3] == ['Starting ...', 'Starting the backend ...', 'Running at http://localhost:5174/']
    assert window.bar().running is False and window.bar().removed
    open_btn = window.find('Open in browser')
    assert open_btn.kw['state'] == 'disabled' and open_btn.states == [['!disabled']]
    open_btn.kw['command']()
    assert FakeLauncher.instances[-1].apps_opened == 1  # the launcher opens it, with the app's key
    assert window.find('Closing this window stops the app.')


def test_a_failed_start_is_shown_in_red(mod, window):
    def start(status):
        raise RuntimeError('Port 8767 is used by another program.')
    window.script['start'] = start
    mod.run_window(args())
    label = window.find(var=True)
    assert label.kw['textvariable'].get() == 'Port 8767 is used by another program.'
    assert label.kw['foreground'] == '#b91c1c' and window.bar().removed
    assert window.find('Open in browser').states == []  # never enabled


def test_a_status_after_an_error_is_back_in_the_normal_color(mod, window):
    def start(status):
        status('The backend did not start after the code change', 'error')
        status('Running at http://localhost:5174/ - backend restarted', 'ok')
    window.script['start'] = start
    mod.run_window(args())
    assert window.find(var=True).kw['foreground'] == ''


def test_a_process_stopping_after_the_start_is_reported_and_open_is_disabled(mod, window):
    polls = iter([None, 'backend'])
    window.script['gone'] = lambda: next(polls, None)
    mod.run_window(args())
    label = window.find(var=True)
    assert label.kw['textvariable'].get() == ('The backend stopped unexpectedly. See the logs; Quit and start the app '
                                              'again.')
    assert label.kw['foreground'] == '#b91c1c'
    assert window.find('Open in browser').states == [['!disabled'], ['disabled']]


def test_quit_and_the_close_box_stop_the_app_once(mod, window):
    def hook(root):
        if root.steps == 2:
            window.find('Quit').kw['command']()
            root.protocols['WM_DELETE_WINDOW']()  # a second close does nothing
    Tk.hook = hook
    mod.run_window(args())
    assert Tk.current.destroyed == 1 and FakeLauncher.instances[0].stops == 1
    assert Tk.current.steps == 2  # the poll stopped rescheduling itself


def test_leaving_the_main_loop_any_other_way_still_stops_the_app(mod, window):
    """mainloop returning without Quit (8 rounds here, a Tk error in real life) stops the processes in its finally."""
    mod.run_window(args())
    assert Tk.current.destroyed == 0 and FakeLauncher.instances[0].stops == 1


def test_an_icon_that_could_not_be_loaded_is_shown_in_red(mod, window, monkeypatch):
    monkeypatch.setattr(mod, 'set_window_icon', lambda root, icons: 'Could not load the window icon x.ico: bad')
    mod.run_window(args())
    w = window.find('Could not load the window icon x.ico: bad')
    assert w.kw['foreground'] == '#b91c1c'


def test_the_window_icon_comes_from_the_launcher_icons_folder(mod, window, monkeypatch):
    seen = []
    monkeypatch.setattr(mod, 'set_window_icon', lambda root, icons: seen.append(icons))
    mod.run_window(args())
    assert seen == [ROOT / 'launcher' / 'icons']


@pytest.mark.parametrize('windows, macos, expect', [(False, True, 'open'), (False, False, 'xdg-open'),
                                                    (True, False, 'startfile')])
def test_logs_opens_the_log_folder(mod, window, monkeypatch, windows, macos, expect):
    monkeypatch.setattr(mod, 'MACOS', macos)
    opened = []
    monkeypatch.setattr(mod.subprocess, 'Popen', lambda cmd: opened.append(cmd))
    monkeypatch.setattr(mod.os, 'startfile', lambda p: opened.append(['startfile', p]), raising=False)
    mod.run_window(args())
    monkeypatch.setattr(mod, 'WINDOWS', windows)
    window.find('Logs').kw['command']()
    assert opened == [[expect, str(Path('D:/app/user_data/logs'))]]


def test_on_windows_the_window_gets_its_own_taskbar_entry(mod, window, monkeypatch):
    ids = []
    fake_ctypes = types.ModuleType('ctypes')
    fake_ctypes.windll = SimpleNamespace(shell32=SimpleNamespace(SetCurrentProcessExplicitAppUserModelID=ids.append))
    monkeypatch.setitem(sys.modules, 'ctypes', fake_ctypes)
    monkeypatch.setattr(mod, 'WINDOWS', True)
    mod.run_window(args())
    assert ids == ['QuDeS']
    fake_ctypes.windll = None  # an older Windows without it: the window opens anyway
    mod.run_window(args())
    assert len(FakeLauncher.instances) == 2


# --- Restart backend ---------------------------------------------------------------------------------------------------

@pytest.fixture
def asked(monkeypatch):
    """A fake tkinter.messagebox: askyesnocancel answers `asked.answer` and records the question."""
    box = types.ModuleType('tkinter.messagebox')
    state = SimpleNamespace(answer=True, questions=[])

    def ask(title, text):
        state.questions.append((title, text))
        return state.answer
    box.askyesnocancel = ask
    monkeypatch.setitem(sys.modules, 'tkinter.messagebox', box)
    sys.modules['tkinter'].messagebox = box
    return state


def test_restart_backend_is_enabled_once_running_and_restarts_at_once_when_nothing_runs(mod, window, asked):
    mod.run_window(args())
    btn = window.find('Restart backend')
    assert btn.kw['state'] == 'disabled' and btn.states == [['!disabled']]
    assert window.find(var=True)  # the status line is still the first text variable
    btn.kw['command']()
    assert FakeLauncher.instances[0].restarts == [True] and asked.questions == []
    note = next(w for w in Tk.widgets if 'textvariable' in w.kw and 'HPC' in w.kw['textvariable'].get())
    assert note.kw['textvariable'].get() == 'Restart backend keeps the HPC login and the assistant chats.'


@pytest.mark.parametrize('answer, restarts', [(True, [True]), (False, [False]), (None, [])])
def test_with_a_simulation_running_it_asks_now_later_or_not(mod, window, asked, answer, restarts):
    mod.run_window(args())
    launcher = FakeLauncher.instances[0]
    launcher.job, asked.answer = True, answer
    window.find('Restart backend').kw['command']()
    assert asked.questions and 'stops it' in asked.questions[0][1]
    assert 'Local Palace run' in asked.questions[0][1]  # the jobs are named
    assert launcher.restarts == restarts


def test_a_backend_that_does_not_answer_is_restarted_at_once(mod, window, asked):
    """The button is also for a stuck backend: no answer is not a reason to ask."""
    mod.run_window(args())
    launcher = FakeLauncher.instances[0]
    launcher.job = None
    window.find('Restart backend').kw['command']()
    assert asked.questions == [] and launcher.restarts == [True]


def test_a_backend_found_running_is_not_this_windows_to_restart(mod, window):
    window.script['start'] = lambda status: setattr(FakeLauncher.instances[0], 'backend', None)
    mod.run_window(args())
    assert window.find('Restart backend').states == []
    notes = [w.kw['textvariable'].get() for w in Tk.widgets if 'textvariable' in w.kw]
    assert any('already running when this window opened' in n for n in notes)
