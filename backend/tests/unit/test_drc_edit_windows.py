"""packaging/windows/drc-edit.ps1: Change passphrase, Recover and Start over (Windows).

The script needs administrator rights, so the two modes are cut out of it and run as they are, with this Python as the
service's, the passphrases typed by a stand-in for Read-Secret, and icacls recorded instead of run (without
administrator rights the set-aside folder could not be locked and then written to).

- Change passphrase: every deck is encrypted again with the new passphrase (drc_crypt rekey), after a too short
  passphrase, the old one and a typo were each asked again; a wrong current passphrase changes nothing; the running
  service gets the new one.
- Recover: every deck is opened with the recovery key (<home>-recovery) and encrypted with a new passphrase; a deck
  without a recovery copy changes nothing; without a recovery key it says to update the service.
- Start over: the service's task is stopped, everything in the vault moves to <home>-recovery\\set-aside\\<date-time>
  (the recovery folder locked to Administrators and SYSTEM; each moved file, never the folder itself, takes its
  entries), and the vault goes back to the user.
"""
from __future__ import annotations

import base64
import json
import subprocess
import sys
from pathlib import Path

import pytest

from backend.services import drc_crypt

pytestmark = pytest.mark.skipif(sys.platform != 'win32', reason='Windows PowerShell')

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / 'packaging' / 'windows' / 'drc-edit.ps1'
OLD, NEW = 'old passphrase 1', 'new passphrase 1'
DECK = {'name': 'Lab', 'rules': []}


def _run(tmp_path: Path, mode: str, secrets: list[str]) -> subprocess.CompletedProcess:
    text = SCRIPT.read_text(encoding='utf-8')
    part = text[text.index('function Read-Secret'):text.index('$Host.UI.RawUI.WindowTitle = "QuDeS - editing the DRC rules')]
    part = part.replace('function Read-Secret(', 'function Read-Secret-Real(').replace('function Send-Unlock(', 'function Send-Unlock-Real(')
    answers = ', '.join(f"'{s}'" for s in secrets)
    pre = f"""
$ErrorActionPreference = 'Stop'
$global:answers = [System.Collections.Queue]::new(@({answers}))
function Read-Secret($p) {{ Write-Output "ASKED: $p" | Out-Host; return $global:answers.Dequeue() }}
function Send-Unlock($phrase) {{ Write-Output "UNLOCKED: $phrase" | Out-Host; return $true }}
function Read-Host($p) {{ return '' }}
function Stop-ScheduledTask {{ Write-Output 'STOPPED' | Out-Host }}
function icacls.exe {{ Write-Output "ICACLS: $($args -join ' ')" | Out-Host; $global:LASTEXITCODE = 0 }}
function Get-NetTCPConnection {{ return $null }}
function Get-Acl {{ return [pscustomobject]@{{ AreAccessRulesProtected = $true }} }}
$Mode = '{mode}'; $Owner = 'ME\\user'; $Vault = '{tmp_path / 'vault'}'; $serviceHome = '{tmp_path / 'home'}'
$Py = '{sys.executable}'; $task = 'the task'
$svc = [pscustomobject]@{{ home = '{ROOT}'; port = 8781 }}
"""
    ps = tmp_path / 'harness.ps1'
    ps.write_text(pre + part, encoding='utf-8-sig')
    return subprocess.run(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(ps)],
                          capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=120)


@pytest.fixture
def vault(tmp_path, monkeypatch):
    monkeypatch.setattr(drc_crypt, 'SCRYPT', {'n': 2 ** 10, 'r': 8, 'p': 1})
    v = tmp_path / 'vault'
    v.mkdir()
    (v / 'lab.qdeck').write_bytes(drc_crypt.encrypt(json.dumps(DECK).encode(), OLD, 'Lab'))
    (v / 'other.qdeck').write_bytes(drc_crypt.encrypt(b'{"name": "Other", "rules": []}', OLD, 'Other'))
    return v


def test_change_passphrase_encrypts_every_deck_again_and_unlocks_the_service(tmp_path, vault):
    r = _run(tmp_path, 'ChangePassphrase', [OLD, 'short', OLD, NEW, 'typo', NEW, NEW])
    assert r.returncode == 0, r.stdout + r.stderr
    assert 'At least 12 characters' in r.stdout and 'That is the current passphrase' in r.stdout and 'They differ' in r.stdout
    assert json.loads(drc_crypt.decrypt((vault / 'lab.qdeck').read_bytes(), NEW)) == DECK
    assert drc_crypt.label_of((vault / 'other.qdeck').read_bytes()) == 'Other'
    assert f'UNLOCKED: {NEW}' in r.stdout and 'The passphrase is changed' in r.stdout
    assert sorted(p.name for p in vault.iterdir()) == ['lab.qdeck', 'other.qdeck']


def test_a_wrong_current_passphrase_changes_nothing(tmp_path, vault):
    before = (vault / 'lab.qdeck').read_bytes()
    r = _run(tmp_path, 'ChangePassphrase', ['wrong wrong wrong', NEW, NEW])
    assert r.returncode != 0 and 'Nothing was changed' in r.stdout + r.stderr and 'Wrong passphrase' in r.stdout + r.stderr
    assert (vault / 'lab.qdeck').read_bytes() == before and 'UNLOCKED' not in r.stdout


def test_start_over_sets_the_vault_aside_locked_and_gives_the_folder_back(tmp_path, vault):
    r = _run(tmp_path, 'StartOver', [])
    assert r.returncode == 0, r.stdout + r.stderr
    assert 'STOPPED' in r.stdout and list(vault.iterdir()) == []
    recovery = tmp_path / 'home-recovery'
    (aside,) = (recovery / 'set-aside').iterdir()
    assert sorted(p.name for p in aside.iterdir()) == ['lab.qdeck', 'other.qdeck']
    icacls = [line[len('ICACLS: '):] for line in r.stdout.splitlines() if line.startswith('ICACLS: ')]
    assert icacls[:2] == [f'{recovery} /setowner *S-1-5-32-544',
                          f'{recovery} /inheritance:r /grant:r *S-1-5-32-544:(OI)(CI)F *S-1-5-18:(OI)(CI)F']
    # each moved file takes the locked folder's entries; the set-aside folder itself is never reset (it would inherit
    # from above again)
    assert icacls[2:4] == [f'{aside / "lab.qdeck"} /reset /T /C', f'{aside / "other.qdeck"} /reset /T /C']
    assert icacls[4:] == [f'{vault} /setowner ME\\user /T /C', f'{vault} /reset /T /C']
    assert "Copy the foundry's deck" in r.stdout and 'Start DRC service' in r.stdout


def _recoverable(tmp_path, vault):
    """A recovery key pair where the script looks (<home>-recovery) and the vault's decks with a recovery copy for it."""
    folder = tmp_path / 'home-recovery'
    drc_crypt.recovery_keygen(folder)
    public = base64.b64decode((folder / drc_crypt.RECOVERY_PUBLIC).read_text())
    for n, label in (('lab.qdeck', 'Lab'), ('other.qdeck', 'Other')):
        plain = drc_crypt.decrypt((vault / n).read_bytes(), OLD)
        (vault / n).write_bytes(drc_crypt.encrypt(plain, OLD, label, recovery=public))
    return folder


def test_recover_gives_every_deck_a_new_passphrase_without_the_old_one(tmp_path, vault):
    _recoverable(tmp_path, vault)
    r = _run(tmp_path, 'Recover', ['short', NEW, 'typo typo typo', NEW, NEW])
    assert r.returncode == 0, r.stdout + r.stderr
    assert r.stdout.count('ASKED: A new passphrase') == 3 and 'At least 12' in r.stdout and 'They differ' in r.stdout
    assert json.loads(drc_crypt.decrypt((vault / 'lab.qdeck').read_bytes(), NEW)) == DECK
    assert drc_crypt.has_recovery((vault / 'other.qdeck').read_bytes())  # recoverable again
    assert f'UNLOCKED: {NEW}' in r.stdout and 'Recovered' in r.stdout
    assert sorted(p.name for p in vault.iterdir()) == ['lab.qdeck', 'other.qdeck']


def test_recover_changes_nothing_without_a_recovery_copy_or_key(tmp_path, vault):
    r = _run(tmp_path, 'Recover', [NEW, NEW])
    assert r.returncode != 0 and 'There is no recovery key' in r.stdout + r.stderr and 'ASKED' not in r.stdout
    _recoverable(tmp_path, vault)
    (vault / 'other.qdeck').write_bytes(drc_crypt.encrypt(b'{"name": "Other", "rules": []}', OLD, 'Other', recovery=None))
    before = (vault / 'lab.qdeck').read_bytes()
    r = _run(tmp_path, 'Recover', [NEW, NEW])
    assert r.returncode != 0 and 'Nothing was changed' in r.stdout + r.stderr and 'no recovery copy' in r.stdout + r.stderr
    assert (vault / 'lab.qdeck').read_bytes() == before and 'UNLOCKED' not in r.stdout
