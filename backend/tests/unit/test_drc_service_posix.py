"""The DRC service on Linux and macOS: services/drc_service_ctl.py's systemd and launchd backends, app_paths following
the service's vault, and packaging/drc_service_install.py (the installer the app runs there).

Rules specified here:
- need_setup (Linux, macOS): a deck this account can read in user_data/drc_vault (the drop folder) -> 'install'; no
  deck and never set up -> None; set up (service.json with the home) and the service's code is the app's -> None,
  older -> 'update'; a vault left without its service (the setup stopped, or uninstalled keeping the vault) -> 'install'.
- Once set up, the app's vault is the one service.json names (Windows' service.json has none: the drop folder).
- Start / Stop as the user: Linux `systemctl --no-ask-password start|stop qudes-drc.service`, macOS
  `sudo -n /bin/launchctl kickstart|kill TERM system/app.qudes.drc`; refused, both go through the installer's setup
  --start / --stop (an administrator prompt); the setup and the passphrase window are the installer's `setup` and
  `unlock --gui`. Other OSes have no DRC service.
- The installer copies the same files the app compares, pins the same packages as the Windows one, writes a systemd
  unit run as qudes-drc in a sandbox and started on demand only, a polkit rule for start / stop / restart of that unit
  only, a LaunchDaemon run as _qudesdrc and a sudoers rule for exactly kickstart and kill TERM.
- Its setup explains what it will do and runs the install in a terminal with sudo (dry run: the text and the command).
- A test install (--stage, POSIX only) encrypts a plain deck into the vault with the passphrase, wipes the plain file,
  locks the vault (0700 / 0600) and writes service.json with where everything is.
"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.services import app_paths, drc_service_ctl as ctl

ROOT = Path(__file__).resolve().parents[3]


def _load_installer():
    spec = importlib.util.spec_from_file_location('drc_service_install', ROOT / 'packaging' / 'drc_service_install.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


inst = _load_installer()


@pytest.fixture(params=['linux', 'darwin'])
def posix(request, tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'WINDOWS', False)
    monkeypatch.setattr(ctl, 'PLATFORM', request.param)
    monkeypatch.setenv('QUDES_DATA_DIR', str(tmp_path / 'data'))
    monkeypatch.delenv('QUDES_DRC_VAULT', raising=False)
    (tmp_path / 'data').mkdir()
    return SimpleNamespace(os=request.param, data=tmp_path / 'data', drop=tmp_path / 'data' / 'drc_vault', tmp=tmp_path)


def _service_home(tmp_path) -> Path:
    home = tmp_path / 'svc'
    for f in ctl.DRC_FILES:
        (home / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / f, home / f)
    return home


def _marker(data: dict) -> None:
    ctl.marker().parent.mkdir(parents=True, exist_ok=True)
    ctl.marker().write_text(json.dumps(data), encoding='utf-8')


# ------------------------------------------------------------------------------------------------ need_setup
def test_a_deck_in_the_drop_folder_must_be_set_up(posix):
    assert ctl.need_setup() is None
    posix.drop.mkdir()
    assert ctl.need_setup() is None
    (posix.drop / 'acme.json').write_text('{}')
    assert ctl.need_setup() == 'install'
    (posix.drop / 'acme.json').unlink()
    (posix.drop / 'acme.qdeck').write_text('{}')  # encrypted elsewhere: still moved into the vault
    assert ctl.need_setup() == 'install'


def test_set_up_is_ready_until_the_code_changes(posix):
    home = _service_home(posix.tmp)
    vault = posix.tmp / 'vault'
    _marker({'home': str(home), 'vault': str(vault), 'port': 8781})
    assert ctl.need_setup() is None
    (home / 'backend' / 'services' / 'drc.py').write_text('# older')
    assert ctl.need_setup() == 'update'
    posix.drop.mkdir()
    (posix.drop / 'lab.json').write_text('{}')  # a new deck dropped in after the setup
    assert ctl.need_setup() == 'install'


def test_a_vault_without_its_service_is_set_up_again(posix):
    _marker({'vault': str(posix.tmp / 'vault'), 'uninstalled': 'x'})
    assert ctl.need_setup() == 'install'
    _marker({'home': str(posix.tmp / 'gone'), 'vault': str(posix.tmp / 'vault')})
    assert ctl.need_setup() == 'install'


def test_other_oses_have_no_drc_service(monkeypatch):
    monkeypatch.setattr(ctl, 'WINDOWS', False)
    monkeypatch.setattr(ctl, 'PLATFORM', 'freebsd14')
    assert ctl.need_setup() is None
    with pytest.raises(ctl.DrcError, match='Windows, Linux and macOS'):
        ctl.start()


# ------------------------------------------------------------------------------------------------ the vault the app uses
def test_the_vault_follows_service_json(posix, monkeypatch):
    assert app_paths.drc_vault_dir() == posix.drop  # before any setup: the drop folder
    _marker({'home': '/opt/qudes-drc', 'vault': '/var/lib/qudes-drc/vault'})
    assert app_paths.drc_vault_dir() == Path('/var/lib/qudes-drc/vault')
    _marker({'home': 'C:\\Program Files\\QuDeS-DRC', 'port': 8781})  # Windows' service.json: no vault, the folder is locked in place
    assert app_paths.drc_vault_dir() == posix.drop
    monkeypatch.setenv('QUDES_DRC_VAULT', str(posix.tmp / 'v'))  # what the service itself is told
    assert app_paths.drc_vault_dir() == posix.tmp / 'v'


# ------------------------------------------------------------------------------------------------ start / stop
@pytest.fixture
def calls(monkeypatch):
    out = SimpleNamespace(run=[], installer=[], threads=[], code=0)

    def run(cmd, **kw):
        out.run.append(cmd)
        return SimpleNamespace(returncode=out.code)

    monkeypatch.setattr(ctl.subprocess, 'run', run)
    monkeypatch.setattr(ctl, '_installer', lambda *a: out.installer.append(a))
    monkeypatch.setattr(ctl.threading, 'Thread', lambda target, daemon: SimpleNamespace(start=lambda: out.threads.append(target)))
    monkeypatch.setattr(ctl, '_powershell', lambda *a, **k: pytest.fail('no PowerShell off Windows'))
    monkeypatch.setattr(ctl, '_hung', lambda: False)
    return out


def test_start_and_stop_as_the_user(posix, calls, monkeypatch):
    monkeypatch.setattr(ctl, 'need_setup', lambda: None)
    assert ctl.start() == {'action': 'started', 'need': None}
    assert ctl.stop() == {'action': 'stopped'}
    if posix.os == 'linux':
        assert calls.run == [['systemctl', '--no-ask-password', 'start', 'qudes-drc.service'],
                             ['systemctl', '--no-ask-password', 'stop', 'qudes-drc.service']]
    else:
        assert calls.run == [['sudo', '-n', '/bin/launchctl', 'kickstart', 'system/app.qudes.drc'],
                             ['sudo', '-n', '/bin/launchctl', 'kill', 'TERM', 'system/app.qudes.drc']]
    assert calls.threads == [ctl._unlock_when_up] and calls.installer == []


def test_refused_start_and_stop_ask_for_administrator_rights(posix, calls, monkeypatch):
    monkeypatch.setattr(ctl, 'need_setup', lambda: None)
    calls.code = 1
    assert ctl.start()['action'] == 'elevate' and calls.installer[-1] == ('setup', '--start')
    assert ctl.stop()['action'] == 'elevate' and calls.installer[-1] == ('setup', '--stop')


def test_start_sets_up_first_and_locked_rules_open_the_passphrase_window(posix, calls, monkeypatch):
    from backend.services import drc_client

    monkeypatch.setattr(ctl, 'need_setup', lambda: 'install')
    assert ctl.start() == {'action': 'setup', 'need': 'install'} and calls.installer == [('setup',)] and calls.run == []
    monkeypatch.setattr(drc_client, '_listening', lambda: True)
    monkeypatch.setattr(drc_client, 'rulesets', lambda: [{'id': 'acme', 'locked': True}])
    ctl._unlock_when_up(timeout_s=1)
    assert calls.installer[-1] == ('unlock', '--gui')


def test_the_installer_runs_with_the_apps_python_and_logs(posix, monkeypatch):
    seen = {}
    monkeypatch.setattr(ctl.subprocess, 'Popen', lambda cmd, **kw: seen.update(cmd=cmd, kw=kw))
    ctl._installer('setup', '--start')
    assert seen['cmd'][:4] == [sys.executable, str(ctl.INSTALLER), 'setup', '--start']
    assert seen['cmd'][-4:] == ['--app-dir', str(ctl.ROOT), '--data-dir', str(posix.data)]
    assert seen['kw']['start_new_session'] is True
    assert (posix.data / 'logs' / 'drc-service.log').read_text(encoding='utf-8').count('setup --start') == 1


# ------------------------------------------------------------------------------------------------ texts per OS
def test_the_unlock_and_not_running_texts_name_this_oses_way():
    from backend.services import drc, drc_client

    win = drc.unlock_how('win32')
    assert 'Unlock rules' in win and 'drc-unlock.ps1' in win and 'Start menu' not in win
    assert 'packaging/linux/drc-unlock.sh' in drc.unlock_how('linux')
    assert 'packaging/macos/drc-unlock.sh' in drc.unlock_how('darwin')
    assert 'Start-ScheduledTask' in drc_client.not_running_text('win32')
    assert 'systemctl start qudes-drc.service' in drc_client.not_running_text('linux')
    assert 'launchctl kickstart system/app.qudes.drc' in drc_client.not_running_text('darwin')
    assert 'PowerShell' not in drc_client.not_running_text('linux') + drc.unlock_how('darwin')


# ------------------------------------------------------------------------------------------------ the installer
def test_the_installer_copies_the_files_compared_and_pins_the_windows_packages():
    assert inst.DRC_FILES == ctl.DRC_FILES
    ps = (ROOT / 'packaging' / 'windows' / 'drc-service-install.ps1').read_text(encoding='utf-8')
    pins = re.findall(r"'([a-z]+==[\d.]+)'", ps)
    assert sorted(pins) == sorted(inst.PACKAGES)
    assert inst.UNIT == ctl.UNIT and inst.LABEL == ctl.LABEL and inst.PORT == 8781


def test_the_systemd_unit_runs_sandboxed_as_its_own_account_on_demand():
    lay = inst.Layout(macos=False)
    unit = inst.systemd_unit(lay, 8781)
    assert '[Install]' not in unit.splitlines() and 'WantedBy' not in unit  # started from the app only
    for line in ('User=qudes-drc', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes',
                 'IPAddressAllow=localhost', 'IPAddressDeny=any', 'Restart=on-failure',
                 'ReadWritePaths=/var/lib/qudes-drc /var/log/qudes-drc',
                 'ExecStart=/opt/qudes-drc/venv/bin/python -E -s /opt/qudes-drc/run_service.py'):
        assert line in unit.splitlines(), line
    rule = inst.POLKIT_RULE
    assert '"qudes-drc.service"' in rule and 'org.freedesktop.systemd1.manage-units' in rule
    assert re.findall(r'verb == "(\w+)"', rule) == ['start', 'stop', 'restart'] and 'subject.active' in rule


def test_the_launch_daemon_and_the_sudoers_rule():
    lay = inst.Layout(macos=True)
    plist = inst.launchd_plist(lay)
    assert '<key>UserName</key><string>_qudesdrc</string>' in plist and f'<string>{inst.LABEL}</string>' in plist
    assert '<key>SuccessfulExit</key><false/>' in plist
    assert '/Library/Application Support/QuDeS-DRC/venv/bin/python' in plist
    rule = [line for line in inst.SUDOERS.splitlines() if line and not line.startswith('#')]
    assert rule == ['%staff ALL=(root) NOPASSWD: /bin/launchctl kickstart system/app.qudes.drc, '
                    '/bin/launchctl kill TERM system/app.qudes.drc']
    assert lay.vault.as_posix().startswith('/Library/Application Support/QuDeS-DRC') and lay.logs.as_posix() == '/Library/Logs/QuDeS-DRC'


def test_a_staged_layout_puts_every_system_path_under_the_stage(tmp_path):
    for macos in (False, True):
        lay = inst.Layout(macos=macos, stage=tmp_path)
        for p in (lay.home, lay.vault, lay.work, lay.data, lay.logs, lay.service_file, lay.permission_file):
            assert str(p).startswith(str(tmp_path))


@pytest.mark.parametrize('macos', [False, True])
def test_the_setup_explains_and_runs_the_install_with_sudo_in_a_terminal(tmp_path, monkeypatch, capsys, macos):
    monkeypatch.setattr(inst, 'MACOS', macos)
    monkeypatch.setenv('QUDES_DRC_SETUP_DRYRUN', '1')
    monkeypatch.setattr(inst, 'find_terminal', lambda: ['/usr/bin/gnome-terminal', '--'])
    data = tmp_path / 'user_data'
    (data / 'drc_vault').mkdir(parents=True)
    (data / 'drc_vault' / 'acme.json').write_text('{}')
    run = lambda *a: inst.run(inst.parser().parse_args(['setup', '--app-dir', str(tmp_path), '--data-dir', str(data), *a]))  # noqa: E731
    assert run() == 2
    out = capsys.readouterr().out
    assert 'acme.json' in out and 'encrypt' in out and 'administrator rights' in out
    cmd = next(line for line in out.splitlines() if line.startswith('RUN: '))
    assert 'sudo' in cmd and ' install ' in cmd and '--from-app' in cmd and '--owner' in cmd
    assert ('Terminal' in cmd) if macos else cmd.startswith('RUN: /usr/bin/gnome-terminal -- bash -c')
    (data / 'drc_vault' / 'acme.json').unlink()
    (data / 'drc_vault' / 'acme.qdeck').write_text('{}')
    run()
    out = capsys.readouterr().out
    assert 'keep it encrypted' in out and 'plain file' not in out
    run('--start')
    out = capsys.readouterr().out
    assert 'To start the QuDeS DRC service' in out
    assert ('launchctl kickstart system/app.qudes.drc' in out and 'administrator privileges' in out) if macos else \
        ('pkexec' in out and 'start qudes-drc.service' in out)
    run('--uninstall')
    assert '--unlock-vault' in capsys.readouterr().out


def test_without_a_terminal_linux_uses_pkexec_and_passphrase_windows(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(inst, 'MACOS', False)
    monkeypatch.setenv('QUDES_DRC_SETUP_DRYRUN', '1')
    monkeypatch.setenv('DISPLAY', ':0')
    monkeypatch.setattr(inst, 'find_terminal', lambda: None)
    inst.run(inst.parser().parse_args(['setup', '--app-dir', str(tmp_path), '--data-dir', str(tmp_path / 'd')]))
    cmd = next(line for line in capsys.readouterr().out.splitlines() if line.startswith('RUN: '))
    assert cmd.startswith('RUN: pkexec ') and '--gui' in cmd and '--display :0' in cmd


@pytest.mark.skipif(sys.platform == 'win32', reason='POSIX ownership and modes')
def test_a_staged_install_encrypts_moves_wipes_and_locks(tmp_path, monkeypatch):
    """The deck handling of a test install, with the service's Python replaced by this one (drc_crypt from the repo)."""
    monkeypatch.setattr(inst, 'MACOS', False)
    app, data, stage = tmp_path / 'app', tmp_path / 'app' / 'user_data', tmp_path / 'stage'
    (data / 'drc_vault').mkdir(parents=True)
    deck = {'version': 1, 'name': 'Lab', 'rules': []}
    (data / 'drc_vault' / 'lab.json').write_text(json.dumps(deck))
    args = inst.parser().parse_args(['install', '--app-dir', str(app), '--data-dir', str(data), '--stage', str(stage)])
    ctx = inst.Ctx(args)
    ctx.lay.home.mkdir(parents=True)
    (ctx.lay.home / 'venv' / 'bin').mkdir(parents=True)
    # a wrapper, not a symlink: a symlinked venv python looks for pyvenv.cfg beside the link and loses its packages
    ctx.lay.python.write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
    ctx.lay.python.chmod(0o755)
    (ctx.lay.home / 'backend').symlink_to(ROOT / 'backend')
    answers = iter(['correct horse battery', 'correct horse battery'])
    monkeypatch.setattr(inst, 'ask_passphrase', lambda c, prompt, python=None: next(answers))
    inst.make_dirs(ctx, os.getuid(), os.getgid())
    phrase = inst.protect_decks(ctx, os.getuid(), os.getgid())
    assert phrase == 'correct horse battery'
    assert not (data / 'drc_vault' / 'lab.json').exists()
    enc = ctx.lay.vault / 'lab.qdeck'
    from backend.services import drc_crypt

    assert json.loads(drc_crypt.decrypt(enc.read_bytes(), phrase)) == deck
    assert ctx.lay.vault.stat().st_mode & 0o777 == 0o700 and enc.stat().st_mode & 0o777 == 0o600
    assert sorted(p.name for p in ctx.lay.vault.iterdir()) == ['lab.qdeck']  # no .new / .check / probe left behind


# ---------------------------------------------------------------- the passphrase goes only to the service's account

PROC_TCP = """  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:224D 00000000:0000 0A 00000000:00000000 00:00000000 00000000   997        0 1 1 0000000000000000 100 0 0 10 0
   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2 1 0000000000000000 100 0 0 10 0
   2: 0100007F:224D 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 3 1 0000000000000000 100 0 0 10 0
"""


def test_the_listeners_owner_is_read_from_proc_net_tcp(monkeypatch):
    monkeypatch.setattr(inst.sys, 'platform', 'linux')
    real = inst.Path.read_text

    def fake(self, *a, **k):
        if str(self).replace('\\', '/') == '/proc/net/tcp':
            return PROC_TCP
        if str(self).replace('\\', '/') == '/proc/net/tcp6':
            raise OSError('no ipv6')
        return real(self, *a, **k)

    monkeypatch.setattr(inst.Path, 'read_text', fake)
    assert inst.listener_uids(8781) == [997]  # 0x224D = 8781, listening; the connected socket does not count
    assert inst.listener_uids(8080) == [1000]
    assert inst.listener_uids(9) == []


def test_a_listener_running_as_you_gets_no_passphrase(monkeypatch):
    ctx = type('C', (), {'lay': type('L', (), {'account': 'qudes-drc'})()})()
    monkeypatch.setattr(inst, 'listener_uids', lambda port: [os.getuid() if hasattr(os, 'getuid') else 1000])
    if hasattr(os, 'getuid'):
        with pytest.raises(inst.SetupError, match='passphrase was not sent'):
            inst.check_listener(ctx, 8781)
    monkeypatch.setattr(inst, 'listener_uids', lambda port: [])
    inst.check_listener(ctx, 8781)  # nothing listening: the request itself says so


def test_the_root_deck_editor_runs_only_the_services_own_python_whatever_service_json_says(tmp_path, monkeypatch):
    """cmd_edit runs as root (sudo). service.json is the user's to rewrite, so its home / vault must not choose the Python
    that runs or the file that is chowned: the service's fixed folders are used."""
    monkeypatch.setattr(inst, 'MACOS', False)
    app, data, stage = tmp_path / 'app', tmp_path / 'app' / 'user_data', tmp_path / 'stage'
    data.mkdir(parents=True)
    args = inst.parser().parse_args(['edit', '--ruleset', 'lab', '--app-dir', str(app), '--data-dir', str(data), '--stage', str(stage)])
    ctx = inst.Ctx(args)
    ctx.lay.vault.mkdir(parents=True)
    (ctx.lay.vault / 'lab.qdeck').write_text('{}')
    evil = tmp_path / 'evil'
    (evil / 'vault').mkdir(parents=True)
    (evil / 'vault' / 'lab.qdeck').write_text('{}')
    ctx.marker.parent.mkdir(parents=True)
    ctx.marker.write_text(json.dumps({'home': str(evil), 'vault': str(evil / 'vault')}))
    asked, ran = [], []
    monkeypatch.setattr(inst, 'ask_passphrase', lambda c, prompt, python=None: asked.append(python) or 'pw')
    monkeypatch.setattr(inst.subprocess, 'run', lambda cmd, **kw: ran.append(cmd) or SimpleNamespace(returncode=3))
    assert inst.cmd_edit(args) == 0  # "No change"
    assert asked == [ctx.lay.python]
    assert ran[0][0] == str(ctx.lay.python) and ran[0][-1] == str(ctx.lay.vault / 'lab.qdeck')
    assert not any(str(evil) in str(part) for cmd in ran for part in cmd)



# ------------------------------------------------------------------------------------------------ the DRC rules menu
def _edit_args(tmp_path, *flags):
    app, data, stage = tmp_path / 'app', tmp_path / 'app' / 'user_data', tmp_path / 'stage'
    data.mkdir(parents=True, exist_ok=True)
    args = inst.parser().parse_args(['edit', '--app-dir', str(app), '--data-dir', str(data), '--stage', str(stage), *flags])
    ctx = inst.Ctx(args)
    ctx.lay.vault.mkdir(parents=True, exist_ok=True)
    ctx.marker.parent.mkdir(parents=True, exist_ok=True)
    ctx.marker.write_text(json.dumps({'home': str(ctx.lay.home)}))
    return args, ctx


def test_change_passphrase_rekeys_every_deck_with_the_services_python_then_unlocks(tmp_path, monkeypatch):
    monkeypatch.setattr(inst, 'MACOS', False)
    args, ctx = _edit_args(tmp_path, '--change-passphrase')
    for n in ('a.qdeck', 'b.qdeck'):
        (ctx.lay.vault / n).write_text('{}')
    answers = iter(['old passphrase 1', 'short', 'old passphrase 1', 'new passphrase 1', 'typo', 'new passphrase 1',
                    'new passphrase 1'])
    monkeypatch.setattr(inst, 'ask_passphrase', lambda c, prompt, python=None: next(answers))
    ran, unlocked = [], []
    monkeypatch.setattr(inst.subprocess, 'run',
                        lambda cmd, **kw: ran.append((cmd, kw['input'])) or SimpleNamespace(returncode=0, stderr=b''))
    monkeypatch.setattr(inst, 'send_unlock', lambda c, phrase: unlocked.append(phrase) or True)
    assert inst.cmd_edit(args) == 0
    cmd, given = ran[0]
    assert cmd[0] == str(ctx.lay.home / 'venv' / 'bin' / 'python')
    assert cmd[-3:] == ['rekey', str(ctx.lay.vault / 'a.qdeck'), str(ctx.lay.vault / 'b.qdeck')]
    assert given == b'old passphrase 1\nnew passphrase 1\n'  # too short, the same as the old, and a typo were asked again
    assert unlocked == ['new passphrase 1']
    # the service's copy of drc_crypt predates rekey (exit 2), or a wrong passphrase (exit 1): said, nothing changed
    for code, said in ((2, 'older copy'), (1, 'Wrong passphrase')):
        answers = iter(['old passphrase 1', 'new passphrase 1', 'new passphrase 1'])
        monkeypatch.setattr(inst, 'ask_passphrase', lambda c, prompt, python=None: next(answers))
        monkeypatch.setattr(inst.subprocess, 'run',
                            lambda cmd, code=code, **kw: SimpleNamespace(returncode=code, stderr=b'a.qdeck: Wrong passphrase'))
        with pytest.raises(inst.SetupError, match=said):
            inst.cmd_edit(args)
    (ctx.lay.vault / 'a.qdeck').unlink()
    (ctx.lay.vault / 'b.qdeck').unlink()
    with pytest.raises(inst.SetupError, match='no encrypted deck'):
        inst.cmd_edit(args)


@pytest.mark.parametrize('key_name', ['recovery-mlkem1024.key', 'recovery.key'])
def test_recover_gives_every_deck_a_new_passphrase_with_the_recovery_key_then_unlocks(tmp_path, monkeypatch, key_name):
    monkeypatch.setattr(inst, 'MACOS', False)
    args, ctx = _edit_args(tmp_path, '--recover')
    for n in ('a.qdeck', 'b.qdeck'):
        (ctx.lay.vault / n).write_text('{}')
    with pytest.raises(inst.SetupError, match='no recovery key'):  # set up before recovery keys: update first
        inst.cmd_edit(args)
    ctx.lay.recovery.mkdir(parents=True)
    (ctx.lay.recovery / key_name).write_text('key')
    if key_name == 'recovery-mlkem1024.key':
        (ctx.lay.recovery / 'recovery.key').write_text('legacy key')
    answers = iter(['short', 'new passphrase 1', 'typo', 'new passphrase 1', 'new passphrase 1'])
    monkeypatch.setattr(inst, 'ask_passphrase', lambda c, prompt, python=None: next(answers))
    ran, unlocked = [], []
    monkeypatch.setattr(inst.subprocess, 'run',
                        lambda cmd, **kw: ran.append((cmd, kw['input'])) or SimpleNamespace(returncode=0, stderr=b''))
    monkeypatch.setattr(inst, 'send_unlock', lambda c, phrase: unlocked.append(phrase) or True)
    assert inst.cmd_edit(args) == 0
    cmd, given = ran[0]
    assert cmd[0] == str(ctx.lay.home / 'venv' / 'bin' / 'python')
    assert cmd[-4:] == ['recover', str(ctx.lay.recovery / key_name), str(ctx.lay.vault / 'a.qdeck'),
                        str(ctx.lay.vault / 'b.qdeck')]
    assert given == b'new passphrase 1\n' and unlocked == ['new passphrase 1']  # too short and a typo asked again
    assert ctx.lay.recovery == ctx.lay.home.with_name(ctx.lay.home.name + '-recovery')  # next to the home, not in it
    for code, said in ((2, 'older copy'), (1, 'no recovery copy')):
        answers = iter(['new passphrase 1', 'new passphrase 1'])
        monkeypatch.setattr(inst, 'ask_passphrase', lambda c, prompt, python=None: next(answers))
        monkeypatch.setattr(inst.subprocess, 'run',
                            lambda cmd, code=code, **kw: SimpleNamespace(returncode=code, stderr=b'b.qdeck: It has no recovery copy'))
        with pytest.raises(inst.SetupError, match=said):
            inst.cmd_edit(args)


@pytest.mark.skipif(sys.platform == 'win32', reason='the service Python is a shell wrapper')
def test_change_passphrase_for_real_in_a_staged_vault(tmp_path, monkeypatch):
    from backend.services import drc_crypt

    monkeypatch.setattr(inst, 'MACOS', False)
    args, ctx = _edit_args(tmp_path, '--change-passphrase')
    (ctx.lay.home / 'venv' / 'bin').mkdir(parents=True)
    ctx.lay.python.write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
    ctx.lay.python.chmod(0o755)
    (ctx.lay.home / 'backend').symlink_to(ROOT / 'backend')
    deck = ctx.lay.vault / 'lab.qdeck'
    deck.write_bytes(drc_crypt.encrypt(b'{"name": "Lab", "rules": []}', 'old passphrase 1', 'Lab'))
    deck.chmod(0o600)
    answers = iter(['old passphrase 1', 'new passphrase 1', 'new passphrase 1'])
    monkeypatch.setattr(inst, 'ask_passphrase', lambda c, prompt, python=None: next(answers))
    monkeypatch.setattr(inst, 'send_unlock', lambda c, phrase: False)
    assert inst.cmd_edit(args) == 0
    assert drc_crypt.decrypt(deck.read_bytes(), 'new passphrase 1') == b'{"name": "Lab", "rules": []}'
    assert deck.stat().st_mode & 0o777 == 0o600 and sorted(p.name for p in ctx.lay.vault.iterdir()) == ['lab.qdeck']


def test_start_over_sets_everything_in_the_vault_aside_where_only_root_can_open_it(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(inst, 'MACOS', False)
    args, ctx = _edit_args(tmp_path, '--start-over')
    for n in ('acme.qdeck', 'lab.qdeck'):
        (ctx.lay.vault / n).write_text('{}')
    assert inst.cmd_edit(args) == 0
    assert list(ctx.lay.vault.iterdir()) == []
    (aside,) = (ctx.lay.recovery / 'set-aside').iterdir()
    assert sorted(p.name for p in aside.iterdir()) == ['acme.qdeck', 'lab.qdeck']
    if sys.platform != 'win32':
        assert all(d.stat().st_mode & 0o777 == 0o700 for d in (aside, aside.parent, ctx.lay.recovery))
    out = capsys.readouterr().out
    assert str(ctx.drop) in out and 'Start DRC service' in out and 'new passphrase' in out
    assert inst.cmd_edit(args) == 0 and 'empty already' in capsys.readouterr().out


@pytest.mark.parametrize('macos', [False, True])
def test_the_rules_menu_runs_the_edit_with_sudo_in_a_terminal(tmp_path, monkeypatch, capsys, macos):
    monkeypatch.setattr(inst, 'MACOS', macos)
    monkeypatch.setenv('QUDES_DRC_SETUP_DRYRUN', '1')
    monkeypatch.setattr(inst, 'find_terminal', lambda: ['/usr/bin/gnome-terminal', '--'])
    monkeypatch.setattr(inst, 'trusted_installer', lambda lay: None)

    def run(*a):
        return inst.run(inst.parser().parse_args(['setup', '--app-dir', str(tmp_path), '--data-dir', str(tmp_path / 'd'), *a]))

    for flag, said, passed in (('--edit', 'editor window', ' edit '), ('--change-passphrase', 'a new one', '--change-passphrase'),
                               ('--recover', 'recovery key', '--recover'), ('--start-over', 'only root can open', '--start-over')):
        assert run(flag) == 2
        out = capsys.readouterr().out
        cmd = next(line for line in out.splitlines() if line.startswith('RUN: '))
        assert said in out and 'administrator rights' in out
        assert 'sudo' in cmd and ' edit --app-dir ' in cmd and passed in cmd and 'Nothing was changed' in cmd
    # the service's own copy of the installer predates the action: it says to update first, and runs nothing as root
    old = tmp_path / 'old_installer.py'
    old.write_text('# an older drc_service_install.py\n')
    monkeypatch.setattr(inst, 'trusted_installer', lambda lay: old)
    run('--start-over')
    out = capsys.readouterr().out
    assert 'older copy' in out and 'sudo' not in out.split('RUN: ', 1)[1]
