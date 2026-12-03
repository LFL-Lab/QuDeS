"""packaging/windows/drc-service-install.ps1 takes only signed DRC code (Windows).

The script needs administrator rights, so the part that matters is cut out of it and run as it is: copy into
<home>\\incoming, check with the service's Python (here this one) against the pinned key, UNSIGNED to go on with
unsigned code, the hand-over to a newer installer, then the service's code and its trust\\ copies from the checked copy.
Rules as in test_drc_signed_install.py; also the PowerShell lists and hash agree with packaging/drc_verify.py.
"""
from __future__ import annotations

import importlib.util
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform != 'win32', reason='Windows PowerShell')

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / 'packaging' / 'windows' / 'drc-service-install.ps1'
PASS = 'correct horse battery'


def _load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'packaging' / f'{name}.py')
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


dv = _load('drc_verify')
sd = _load('sign_drc')


def _block() -> str:
    """The lists, the hash helpers and the check-and-copy part of the installer, made runnable without admin rights."""
    text = SCRIPT.read_text(encoding='utf-8')
    lists = text[text.index('$DrcFiles = @('):text.index('$Packages = @(')]
    helpers = text[text.index('function Text-Hash'):text.index('function Wipe(')]
    part = text[text.index('if ($Staged) {'):text.index('# What the service is told:')]
    part = part.replace('$PSCommandPath', '$Self').replace('& powershell.exe @next\n        exit $LASTEXITCODE',
                                                          "$global:handover = $next; Write-Output 'HANDOVER'; return")
    part = part.replace('& powershell.exe @next\r\n        exit $LASTEXITCODE', "$global:handover = $next; Write-Output 'HANDOVER'; return")
    return lists + helpers + part


def _run(app: Path, home: Path, answer: str = '', self_script: Path = SCRIPT, staged: bool = False) -> subprocess.CompletedProcess:
    pre = f"""
$ErrorActionPreference = 'Stop'
function Step($t) {{ Write-Output "== $t" }}
function Read-Host($p) {{ Write-Output "ASKED: $p" | Out-Host; return '{answer}' }}
$AppDir = '{app}'; $ServiceHome = '{home}'; $Py = '{sys.executable}'; $Self = '{self_script}'
$Incoming = Join-Path $ServiceHome 'incoming'; $Trust = Join-Path $ServiceHome 'trust'
$Port = 8781; $TaskName = 'x'; $Uv = 'uv.exe'; $FromApp = $false; $Signed = $false; $Staged = ${'true' if staged else 'false'}
New-Item -ItemType Directory -Force -Path $ServiceHome | Out-Null
"""
    home.parent.mkdir(parents=True, exist_ok=True)
    ps = home.parent / 'harness.ps1'
    ps.write_text(pre + _block(), encoding='utf-8-sig')
    return subprocess.run(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(ps)],
                          capture_output=True, text=True, encoding='utf-8', errors='replace')


@pytest.fixture
def app(tmp_path):
    root = tmp_path / 'app'
    for f in dv.SIGNED_FILES + ('pyproject.toml',):
        (root / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / f, root / f)
    sd.SCRYPT = {'n': 2 ** 10, 'r': 8, 'p': 1}
    return root


def _sign(root: Path, key: Path):
    if not key.exists():
        sd.keygen(key, ask=lambda p: PASS, root=root)
    sd.sign(key, ask=lambda p: PASS, root=root)


def test_the_powershell_lists_and_hash_are_drc_verifys():
    text = SCRIPT.read_text(encoding='utf-8')
    ps_list = lambda name: re.findall(r"'([^']+)'", text[text.index(f'${name} = @('):].split(')', 1)[0])  # noqa: E731
    assert [p.replace('\\', '/') for p in ps_list('DrcFiles')] == list(dv.DRC_FILES)
    assert [p.replace('\\', '/') for p in ps_list('ScriptFiles')] == list(dv.SCRIPT_FILES)


def test_a_signed_release_is_checked_and_installed_from_the_checked_copy(app, tmp_path):
    _sign(app, tmp_path / 'keys' / 'k.key')
    home = tmp_path / 'svc' / 'QuDeS-DRC'
    res = _run(app, home)
    assert res.returncode == 0, res.stdout + res.stderr
    assert 'signed by the release key' in res.stdout and 'From now on this service takes only DRC code signed' in res.stdout
    assert 'ASKED' not in res.stdout
    assert (home / 'backend/services/drc.py').read_bytes() == (app / 'backend/services/drc.py').read_bytes()
    assert (home / 'trust' / dv.PUBLIC_KEY).read_bytes() == (app / dv.PUBLIC_KEY).read_bytes()
    for f in dv.SCRIPT_FILES:
        assert (home / 'trust' / f).is_file()


def test_changed_code_asks_for_unsigned_and_a_no_changes_nothing(app, tmp_path):
    _sign(app, tmp_path / 'keys' / 'k.key')
    home = tmp_path / 'svc' / 'QuDeS-DRC'
    assert _run(app, home).returncode == 0
    with open(app / 'backend/services/drc.py', 'a', encoding='utf-8') as f:
        f.write('\nprint("the rules")\n')
    res = _run(app, home, answer='no')
    assert res.returncode != 0 and 'not confirmed' in res.stdout + res.stderr
    assert '  backend\\services\\drc.py' in res.stdout and 'drc_service.py' not in res.stdout.split('Changed from')[-1]
    assert not (home / 'incoming').exists()
    assert 'print("the rules")' not in (home / 'backend/services/drc.py').read_text()
    res = _run(app, home, answer='UNSIGNED')
    assert res.returncode == 0, res.stdout + res.stderr
    assert 'print("the rules")' in (home / 'backend/services/drc.py').read_text()


def test_code_signed_with_another_key_is_not_signed_and_the_pinned_key_stays(app, tmp_path):
    _sign(app, tmp_path / 'keys' / 'k.key')
    home = tmp_path / 'svc' / 'QuDeS-DRC'
    assert _run(app, home).returncode == 0
    pinned = (home / 'trust' / dv.PUBLIC_KEY).read_bytes()
    with open(app / 'backend/services/drc.py', 'a', encoding='utf-8') as f:
        f.write('\nprint("the rules")\n')
    (app / dv.PUBLIC_KEY).unlink()
    _sign(app, tmp_path / 'agent' / 'agent.key')
    res = _run(app, home, answer='')
    assert res.returncode != 0 and 'not signed by the trusted release key' in res.stdout
    assert _run(app, home, answer='UNSIGNED').returncode == 0
    assert (home / 'trust' / dv.PUBLIC_KEY).read_bytes() == pinned


def test_a_newer_installer_in_the_checked_copy_takes_over(app, tmp_path):
    _sign(app, tmp_path / 'keys' / 'k.key')
    home = tmp_path / 'svc' / 'QuDeS-DRC'
    older = tmp_path / 'older-install.ps1'
    older.write_text('# the installer of an earlier release\n', encoding='utf-8')
    res = _run(app, home, self_script=older)
    assert res.returncode == 0 and 'HANDOVER' in res.stdout and 'Going on with the checked copy' in res.stdout
    assert not (home / 'backend').exists()  # the new installer does the rest


def test_without_a_key_nothing_is_pinned(app, tmp_path):
    home = tmp_path / 'svc' / 'QuDeS-DRC'
    res = _run(app, home, answer='UNSIGNED')
    assert res.returncode == 0, res.stdout + res.stderr
    assert 'no release key is trusted yet' in res.stdout
    assert not (home / 'trust' / dv.PUBLIC_KEY).exists() and (home / 'trust/packaging/windows/drc-edit.ps1').is_file()


def test_a_released_copy_never_offers_to_install_unsigned_code(app, tmp_path):
    """A payload built for release (packaging/release.json) installs signed code only: no UNSIGNED override."""
    (app / 'packaging' / 'release.json').write_text('{}')
    home = tmp_path / 'svc' / 'QuDeS-DRC'
    res = _run(app, home, answer='UNSIGNED')
    assert res.returncode != 0 and 'released copy' in res.stdout + res.stderr
    assert 'ASKED' not in res.stdout + res.stderr and not (home / 'incoming').exists()
    _sign(app, tmp_path / 'keys' / 'k.key')
    res = _run(app, home)
    assert res.returncode == 0, res.stdout + res.stderr


def test_the_verifier_output_is_one_json_line(app, tmp_path):
    _sign(app, tmp_path / 'keys' / 'k.key')
    out = subprocess.run([sys.executable, '-I', str(app / 'packaging/drc_verify.py'), str(app)], capture_output=True, text=True)
    assert out.returncode == 3 and json.loads(out.stdout)['why'].startswith('no release key')


def test_files_a_service_copy_lacks_are_shown_and_confirmed(app, tmp_path, monkeypatch):
    """The installer runs from a checked copy that lacks the modules added later: it
    brings them in from the app and asks UNSIGNED for them (answering no changes nothing) instead of failing half way."""
    home = tmp_path / 'svc' / 'QuDeS-DRC'
    new = ('backend/services/drc_deck.py', 'backend/services/drc_deck_format.py')
    incoming = home / 'incoming'

    def older_copy():  # what the older installer copied: everything but the two new modules
        for f in dv.SIGNED_FILES:
            if f not in new:
                (incoming / f).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(app / f, incoming / f)
    older_copy()
    block = _block().replace("if ($owner -ne 'S-1-5-32-544')", 'if ($false)')  # the test's folder is not Administrators'
    monkeypatch.setattr(sys.modules[__name__], '_block', lambda: block)
    res = _run(app, home, answer='no', staged=True)
    assert res.returncode != 0 and 'not confirmed' in res.stdout + res.stderr
    shown = [line.strip() for line in res.stdout.splitlines()]
    assert all(f.replace('/', chr(92)) in shown for f in new) and not incoming.exists() and not (home / 'backend').exists()
    older_copy()
    res = _run(app, home, answer='UNSIGNED', staged=True)
    assert res.returncode == 0, res.stdout + res.stderr
    assert 'did not know' in res.stdout
    for f in new:
        assert (home / f).read_bytes() == (app / f).read_bytes()
