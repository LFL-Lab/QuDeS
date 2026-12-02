"""services/drc_service_ctl.py and the scripts behind the Design tab's Start DRC service / Stop DRC service.

- whether Start must set the service up first: a deck this account can read (not protected yet) or a setup that did not
  finish -> 'install'; a service with older DRC code -> 'update'; ready -> None;
- Start sets up (the setup script, which asks for administrator rights) or runs the task, and opens the passphrase
  window once the service answers with locked rules; Stop ends the task; refused the task, both go through the
  setup script's -Start / -Stop;
- a task Windows still runs while nothing answers is ended before Start runs it again (refused: -Stop, then Start
  again), and a Start the service does not answer in time is reported in the DRC status;
- nothing at the app's start: the launcher has no DRC code;
- the scripts: the files the install copies are the ones compared, the installer ships them, and each administrator
  prompt is preceded by a box that says what for (dry run: the text).
"""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.services import drc_client, drc_service_ctl as ctl

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture
def data(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'WINDOWS', True)
    monkeypatch.setenv('QUDES_DATA_DIR', str(tmp_path / 'data'))
    monkeypatch.setenv('QUDES_DRC_VAULT', str(tmp_path / 'data' / 'drc_vault'))
    (tmp_path / 'data').mkdir()
    return tmp_path / 'data'


def lock(monkeypatch, vault):
    real = Path.iterdir

    def iterdir(p):
        if Path(p) == vault:
            raise PermissionError(13, 'Access is denied')
        return real(p)
    monkeypatch.setattr(Path, 'iterdir', iterdir)


def test_a_deck_not_protected_yet_must_be_set_up(data):
    assert ctl.need_setup() is None
    (data / 'drc_vault').mkdir()
    assert ctl.need_setup() is None
    (data / 'drc_vault' / 'acme.json').write_text('{}')
    assert ctl.need_setup() == 'install'
    (data / 'drc_vault' / 'acme.json').unlink()
    (data / 'drc_vault' / 'acme.qdeck').write_text('{}')  # an encrypted deck copied from another computer
    assert ctl.need_setup() == 'install'


def test_a_locked_vault_is_ready_while_the_setup_finished_and_the_code_is_the_apps(data, tmp_path, monkeypatch):
    (data / 'drc_vault').mkdir()
    lock(monkeypatch, data / 'drc_vault')
    home = tmp_path / 'svc'
    for f in ctl.DRC_FILES:
        (home / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / f, home / f)
    assert ctl.need_setup() == 'install'  # its files copied, but the setup did not finish (no service.json)
    ctl.marker().parent.mkdir(parents=True)
    ctl.marker().write_text(json.dumps({'home': str(home)}), encoding='utf-8-sig')
    assert ctl.need_setup() is None
    (home / 'backend' / 'services' / 'drc.py').write_text('# older')
    assert ctl.need_setup() == 'update'


@pytest.fixture
def calls(monkeypatch):
    out = {'ps': [], 'schtasks': [], 'code': 0, 'threads': []}
    monkeypatch.setattr(ctl, '_powershell', lambda script, *a, console=False: out['ps'].append((script.name, a, console)))
    monkeypatch.setattr(ctl, '_schtasks', lambda *a: out['schtasks'].append(a) or out['code'])
    monkeypatch.setattr(ctl.threading, 'Thread', lambda target, daemon: SimpleNamespace(start=lambda: out['threads'].append(target)))
    monkeypatch.setattr(ctl, '_hung', lambda: False)
    return out


def test_start_sets_up_first_when_it_must(data, calls, monkeypatch):
    monkeypatch.setattr(ctl, 'need_setup', lambda: 'install')
    assert ctl.start() == {'action': 'setup', 'need': 'install'}
    assert calls['ps'] == [('drc-service-setup.ps1', (), False)] and calls['schtasks'] == []


def test_start_runs_the_task_and_stop_ends_it_without_an_administrator(data, calls, monkeypatch):
    monkeypatch.setattr(ctl, 'need_setup', lambda: None)
    assert ctl.start() == {'action': 'started', 'need': None}
    assert calls['schtasks'] == [('/run', '/tn', 'QuDeS DRC service')] and calls['ps'] == []
    assert calls['threads'] == [ctl._unlock_when_up]  # the passphrase window once it answers, if locked
    assert ctl.stop() == {'action': 'stopped'}
    assert calls['schtasks'][-1] == ('/end', '/tn', 'QuDeS DRC service')


def test_refused_the_task_start_and_stop_ask_for_administrator_rights(data, calls, monkeypatch):
    monkeypatch.setattr(ctl, 'need_setup', lambda: None)
    calls['code'] = 1
    assert ctl.start()['action'] == 'elevate' and calls['ps'][-1] == ('drc-service-setup.ps1', ('-Start',), False)
    assert ctl.stop()['action'] == 'elevate' and calls['ps'][-1] == ('drc-service-setup.ps1', ('-Stop',), False)


def test_a_hung_service_is_ended_then_started(data, calls, monkeypatch):
    # the task runs but nothing listens: Windows would ignore /run ("already running"), so /end first
    monkeypatch.setattr(ctl, 'need_setup', lambda: None)
    monkeypatch.setattr(ctl, '_hung', lambda: True)
    states = iter([True, False])
    monkeypatch.setattr(ctl, '_running', lambda: next(states, False))
    monkeypatch.setattr(ctl.time, 'sleep', lambda s: None)
    assert ctl.start() == {'action': 'started', 'need': None}
    assert calls['schtasks'] == [('/end', '/tn', 'QuDeS DRC service'), ('/run', '/tn', 'QuDeS DRC service')]


def test_a_hung_service_windows_will_not_let_this_account_end_goes_through_the_stop_prompt(data, calls, monkeypatch):
    monkeypatch.setattr(ctl, 'need_setup', lambda: None)
    monkeypatch.setattr(ctl, '_hung', lambda: True)
    calls['code'] = 1
    assert ctl.start() == {'action': 'elevate-stop', 'need': None}
    assert calls['schtasks'] == [('/end', '/tn', 'QuDeS DRC service')]
    assert calls['ps'] == [('drc-service-setup.ps1', ('-Stop',), False)] and calls['threads'] == []


def test_a_start_the_service_does_not_answer_is_reported(data, calls, monkeypatch):
    monkeypatch.setattr(ctl, 'need_setup', lambda: None)
    monkeypatch.setattr(drc_client, '_listening', lambda: False)
    monkeypatch.setattr(ctl.time, 'sleep', lambda s: None)
    ctl.marker().parent.mkdir(parents=True, exist_ok=True)
    ctl.marker().write_text(json.dumps({'home': 'D:/QuDeS-DRC'}), encoding='utf-8')
    assert ctl.start()['action'] == 'started' and ctl.start_failure() is None
    ctl._unlock_when_up(timeout_s=0.01)
    text = ctl.start_failure()
    assert 'did not answer' in text and 'service.log' in text
    ctl.start()   # a new Start forgets it
    assert ctl.start_failure() is None
    # an administrator prompt can take any time: no report for it
    calls['code'] = 1
    ctl.start()
    ctl._unlock_when_up(timeout_s=0.01)
    assert ctl.start_failure() is None


@pytest.mark.parametrize('os_name, out, code, running', [
    ('win32', 'Running', 0, True), ('win32', 'Ready', 0, False), ('win32', '', 1, False),
    ('linux', '', 0, True), ('linux', '', 3, False),
    ('darwin', 'state = running', 0, True), ('darwin', 'state = not running', 0, False)])
def test_whether_the_os_has_the_service_running(monkeypatch, os_name, out, code, running):
    monkeypatch.setattr(ctl, '_os', lambda: os_name)
    # The Windows branch passes a Windows-only creation flag, which subprocess lacks on Linux and macOS.
    monkeypatch.setattr(ctl.subprocess, 'CREATE_NO_WINDOW', 0x08000000, raising=False)
    seen = []
    monkeypatch.setattr(ctl.subprocess, 'run', lambda cmd, **kw: seen.append(cmd) or SimpleNamespace(returncode=code, stdout=out))
    assert ctl._running() is running
    assert any(w in ' '.join(seen[0]) for w in ('Get-ScheduledTask', 'is-active', 'launchctl print'))


def test_hung_means_running_and_not_answering(monkeypatch):
    for listening, running, hung in ((False, True, True), (True, True, False), (False, False, False)):
        monkeypatch.setattr(drc_client, '_listening', lambda v=listening: v)
        monkeypatch.setattr(ctl, '_running', lambda v=running: v)
        assert ctl._hung() is hung


def test_once_up_locked_rules_open_the_passphrase_window(monkeypatch):
    monkeypatch.setattr(ctl, 'WINDOWS', True)  # Windows' passphrase window (test_drc_service_posix.py: Linux, macOS)
    opened = []
    monkeypatch.setattr(ctl, '_powershell', lambda script, *a, console=False: opened.append((script.name, console)))
    monkeypatch.setattr(drc_client, '_listening', lambda: True)
    monkeypatch.setattr(drc_client, 'rulesets', lambda: [{'id': 'acme', 'locked': True}])
    ctl._unlock_when_up(timeout_s=1)
    assert opened == [('drc-unlock.ps1', True)]
    opened.clear()
    monkeypatch.setattr(drc_client, 'rulesets', lambda: [{'id': 'acme', 'locked': False}])
    ctl._unlock_when_up(timeout_s=1)
    assert opened == []


def test_unlock_rules_opens_the_passphrase_window_only_while_the_service_runs(monkeypatch):
    monkeypatch.setattr(ctl, 'WINDOWS', True)
    opened = []
    monkeypatch.setattr(ctl, '_powershell', lambda script, *a, console=False: opened.append((script.name, console)))
    monkeypatch.setattr(drc_client, '_listening', lambda: False)
    with pytest.raises(ctl.DrcError, match='Start DRC service first'):
        ctl.unlock()
    assert opened == []
    monkeypatch.setattr(drc_client, '_listening', lambda: True)
    assert ctl.unlock() == {'action': 'unlock'}
    assert opened == [('drc-unlock.ps1', True)]


def test_the_api_starts_and_stops_and_says_when_start_sets_up(data, monkeypatch):
    from fastapi.testclient import TestClient

    from backend.main import app

    client = TestClient(app)
    monkeypatch.setattr(ctl, 'start', lambda: {'action': 'started', 'need': None})
    monkeypatch.setattr(ctl, 'stop', lambda: {'action': 'stopped'})
    assert client.post('/api/drc/service/start').json() == {'action': 'started', 'need': None}
    assert client.post('/api/drc/service/stop').json() == {'action': 'stopped'}
    monkeypatch.setattr(ctl, 'unlock', lambda: {'action': 'unlock'})
    assert client.post('/api/drc/service/unlock').json() == {'action': 'unlock'}
    (data / 'drc_vault').mkdir()
    (data / 'drc_vault' / 'lab.json').write_text(json.dumps({'name': 'Lab', 'rules': []}))
    assert client.get('/api/drc/status').json()['setup'] == 'install'  # Start will set up: the button says so


def test_the_app_start_does_not_touch_the_drc_service():
    src = (ROOT / 'launcher' / 'launcher.py').read_text(encoding='utf-8')
    assert 'drc' not in src.lower()


def test_the_service_copy_is_the_files_compared():
    ps = (ROOT / 'packaging' / 'windows' / 'drc-service-install.ps1').read_text(encoding='utf-8')
    i = ps.index('$DrcFiles = @(')
    copied = sorted(f.replace('\\', '/') for f in re.findall(r"'(backend[^']+)'", ps[i:ps.index(')', i)]))
    assert copied == sorted(ctl.DRC_FILES)
    assert '-AtStartup' not in ps  # started from the app, not with Windows
    assert '(A;;GRGX;;;AU)' in ps  # signed-in users may run and end the task


def test_the_installer_ships_the_drc_scripts():
    payload = (ROOT / 'packaging' / 'build_payload.py').read_text(encoding='utf-8')
    for name in ('drc-service-setup.ps1', 'drc-service-install.ps1', 'drc-service-uninstall.ps1', 'drc-unlock.ps1', 'drc-edit.ps1'):
        assert f'packaging/windows/{name}' in payload and (ROOT / 'packaging' / 'windows' / name).is_file()
    iss = (ROOT / 'packaging' / 'windows' / 'QuDeS.iss').read_text(encoding='utf-8')
    assert 'set up the DRC service' in iss and 'drc-service-setup.ps1" -Uninstall' in iss
    assert 'drc-unlock.ps1' in iss and 'drc-edit.ps1' in iss


@pytest.mark.skipif(not sys.platform.startswith('win'), reason='Windows PowerShell')
def test_every_windows_script_parses():
    """An apostrophe inside a single-quoted string ('the app's ...') ends it early; a script that does not parse runs
    nothing, and the elevated ones fail only once someone has approved the administrator prompt."""
    scripts = sorted((ROOT / 'packaging' / 'windows').glob('*.ps1'))
    names = ', '.join(f"'{p}'" for p in scripts)
    cmd = (f'foreach ($f in @({names})) {{ $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('
           '$f, [ref]$null, [ref]$e); foreach ($x in $e) { "$(Split-Path -Leaf $f):$($x.Extent.StartLineNumber): $($x.Message)" } }')
    out = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', cmd], capture_output=True,
                         text=True, timeout=60)
    assert len(scripts) >= 7 and out.returncode == 0
    assert out.stdout.strip() == '', out.stdout


@pytest.mark.skipif(not sys.platform.startswith('win'), reason='Windows PowerShell')
def test_before_windows_asks_for_admin_rights_a_box_says_what_for(tmp_path):
    """Windows' own prompt only names "Windows PowerShell": the setup says first what it is for (dry run: the text)."""
    script = ROOT / 'packaging' / 'windows' / 'drc-service-setup.ps1'
    vault = tmp_path / 'user_data' / 'drc_vault'
    vault.mkdir(parents=True)
    (vault / 'acme.json').write_text('{}')
    env = {**os.environ, 'QUDES_DRC_SETUP_DRYRUN': '1'}
    run = lambda *a: subprocess.run(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(script),  # noqa: E731
                                     '-AppDir', str(tmp_path), *a], env=env, capture_output=True, text=True)
    out = run()
    assert out.returncode == 2 and 'acme.json' in out.stdout and str(vault) in out.stdout
    assert 'encrypt' in out.stdout and 'Windows PowerShell' in out.stdout and 'administrator rights' in out.stdout
    # the elevated window may be another (administrator) account: the user's uv is found here and passed on
    args = next(line for line in out.stdout.splitlines() if line.startswith('ARGS: '))
    assert '-Uv' in args and 'uv.exe' in args and '-FromApp' in args
    (vault / 'acme.json').unlink()
    (vault / 'acme.qdeck').write_text('{}')  # encrypted, copied from another computer: protected, not encrypted again
    out = run().stdout
    assert 'acme.qdeck' in out and 'keep it encrypted' in out and 'plain file' not in out
    (vault / 'acme.qdeck').unlink()
    assert 'did not finish' in run().stdout  # nothing readable, no service.json: the last setup stopped half way
    assert run('-Uninstall').returncode == 0  # no service set up: nothing to say, nothing to do
    (tmp_path / 'user_data' / 'state' / 'qudes_drc').mkdir(parents=True)
    (tmp_path / 'user_data' / 'state' / 'qudes_drc' / 'service.json').write_text('{}')
    assert 'older copy of the DRC code' in run().stdout
    out = run('-Uninstall').stdout
    assert 'is being removed' in out
    me = f"{os.environ['USERDOMAIN']}\\{os.environ['USERNAME']}"
    assert '-UnlockVault' in out and f'-Owner "{me}"' in out  # the vault goes back to the user, not the administrator
    assert 'To start the QuDeS DRC service' in run('-Start').stdout
    assert 'To stop the QuDeS DRC service' in run('-Stop').stdout



def test_the_rules_menu_runs_the_edit_script_once_the_service_is_set_up(data, monkeypatch):
    opened = []
    monkeypatch.setattr(ctl, '_powershell', lambda script, *a, console=False: opened.append((script.name, a, console)))
    with pytest.raises(ctl.DrcError, match='not set up'):
        ctl.rules_action('edit')
    ctl.marker().parent.mkdir(parents=True)
    ctl.marker().write_text('{}', encoding='utf-8')
    with pytest.raises(ctl.DrcError, match='Unknown'):
        ctl.rules_action('delete-everything')
    assert [ctl.rules_action(a) for a in ('edit', 'passphrase', 'recover', 'start-over')] == [
        {'action': 'edit'}, {'action': 'passphrase'}, {'action': 'recover'}, {'action': 'start-over'}]
    assert opened == [('drc-edit.ps1', (), False), ('drc-edit.ps1', ('-ChangePassphrase',), False),
                      ('drc-edit.ps1', ('-Recover',), False), ('drc-edit.ps1', ('-StartOver',), False)]


def test_the_rules_menu_on_linux_and_macos_runs_the_installers_setup(data, monkeypatch):
    monkeypatch.setattr(ctl, 'WINDOWS', False)
    monkeypatch.setattr(ctl, 'PLATFORM', 'linux')
    ran = []
    monkeypatch.setattr(ctl, '_installer', lambda *a: ran.append(a))
    ctl.marker().parent.mkdir(parents=True)
    ctl.marker().write_text('{}', encoding='utf-8')
    for a in ('edit', 'passphrase', 'recover', 'start-over'):
        ctl.rules_action(a)
    assert ran == [('setup', '--edit'), ('setup', '--change-passphrase'), ('setup', '--recover'), ('setup', '--start-over')]


def test_the_rules_menu_api(data, monkeypatch):
    from fastapi.testclient import TestClient

    from backend.main import app

    client = TestClient(app)
    monkeypatch.setattr(ctl, '_powershell', lambda *a, **k: None)
    r = client.post('/api/drc/service/rules/passphrase')
    assert r.status_code == 400 and 'not set up' in r.json()['detail']
    ctl.marker().parent.mkdir(parents=True)
    ctl.marker().write_text('{}', encoding='utf-8')
    assert client.post('/api/drc/service/rules/start-over').json() == {'action': 'start-over'}
    assert client.post('/api/drc/service/rules/recover').json() == {'action': 'recover'}
    assert client.post('/api/drc/service/rules/nope').status_code == 400


def test_the_edit_script_has_the_three_modes_and_asks_before_the_admin_prompt():
    ps = (ROOT / 'packaging' / 'windows' / 'drc-edit.ps1').read_text(encoding='utf-8')
    assert '[switch]$ChangePassphrase' in ps and '[switch]$StartOver' in ps
    assert ps.index('.Popup($text') < ps.index('-Verb RunAs')  # the box says what for, then Windows asks
    assert 'drc_crypt rekey' in ps and "'*S-1-5-32-544:(OI)(CI)F'" in ps and '/inheritance:r' in ps
    # an older copy of the script in the service's home is never replaced by the app folder's for the new modes
    assert 'never fall back' in ps


def test_the_service_copy_alone_imports_the_design_checker(tmp_path):
    for name in ctl.DRC_FILES:
        target = tmp_path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(ROOT / name, target)
    result = subprocess.run([sys.executable, '-c', 'import backend.services.drc_design'], cwd=tmp_path,
                            capture_output=True, text=True, env={**os.environ, 'PYTHONPATH': ''})
    assert result.returncode == 0, result.stderr
