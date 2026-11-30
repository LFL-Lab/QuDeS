"""The recovery copy in encrypted rule decks (services/drc_crypt.py): an administrator's recovery key opens a deck whose
passphrase is forgotten.

- the key pair is made once and kept; a deck written while it is installed carries a recovery copy, one written
  without it has none;
- recover gives every deck a new passphrase from the recovery key, or changes nothing when one cannot be recovered
  (no copy, another key, a changed copy);
- rekey, add-recovery and the deck editor keep or add the recovery copy, never drop it;
- the command line the elevated scripts use, including recovery-status.
"""
import base64
import json
import subprocess
import sys
from pathlib import Path

import pytest

from backend.services import drc_crypt

ROOT = Path(__file__).resolve().parents[3]
PHRASE = 'correct horse battery'
NEW = 'a brand new passphrase'
DECK = {'name': 'Lab rules', 'rules': [{'id': 'MET.W.1', 'kind': 'width', 'layer': '1/0', 'value': 2}]}
PLAIN = json.dumps(DECK).encode()


@pytest.fixture(autouse=True)
def fast_scrypt(monkeypatch):
    monkeypatch.setattr(drc_crypt, 'SCRYPT', {'n': 2 ** 10, 'r': 8, 'p': 1})


@pytest.fixture
def keys(tmp_path, monkeypatch):
    """An installed recovery key pair (the folder drc_crypt looks in, pointed at tmp)."""
    folder = tmp_path / 'home-recovery'
    drc_crypt.recovery_keygen(folder)
    monkeypatch.setattr(drc_crypt, 'recovery_dir', lambda: folder)
    return folder


def test_the_key_pair_is_made_once_and_kept(tmp_path):
    folder = tmp_path / 'r'
    first = drc_crypt.recovery_keygen(folder)
    private = (folder / 'recovery.key').read_text()
    (folder / 'recovery.pub').unlink()  # the public half is written again from the private one
    assert drc_crypt.recovery_keygen(folder) == first
    assert (folder / 'recovery.key').read_text() == private and (folder / 'recovery.pub').is_file()


def test_the_app_folder_has_no_recovery_key():
    # run from the app folder (not the service's copy), nothing gets a recovery copy
    assert not drc_crypt.recovery_dir().is_dir()
    assert not drc_crypt.has_recovery(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules'))


def test_recover_gives_a_new_passphrase_without_the_old_one(tmp_path, keys):
    deck = tmp_path / 'lab.qdeck'
    deck.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules'))
    data = deck.read_bytes()
    assert drc_crypt.has_recovery(data) and drc_crypt.decrypt(data, PHRASE) == PLAIN
    assert b'MET.W.1' not in data
    with pytest.raises(drc_crypt.CryptError, match='at least 12'):
        drc_crypt.recover([deck], keys / 'recovery.key', 'short')
    drc_crypt.recover([deck], keys / 'recovery.key', NEW)
    data = deck.read_bytes()
    assert drc_crypt.decrypt(data, NEW) == PLAIN and drc_crypt.label_of(data) == 'Lab rules'
    with pytest.raises(drc_crypt.CryptError):
        drc_crypt.decrypt(data, PHRASE)
    assert drc_crypt.has_recovery(data)  # recoverable again
    assert sorted(p.name for p in tmp_path.iterdir()) == ['home-recovery', 'lab.qdeck']  # no .new left


def test_recover_changes_nothing_when_one_deck_cannot_be_recovered(tmp_path, keys):
    good, old, other = tmp_path / 'a.qdeck', tmp_path / 'b.qdeck', tmp_path / 'c.qdeck'
    good.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules'))
    old.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules', recovery=None))
    drc_crypt.recovery_keygen(tmp_path / 'elsewhere')
    foreign = base64.b64decode((tmp_path / 'elsewhere' / 'recovery.pub').read_text())
    other.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules', recovery=foreign))
    before = good.read_bytes()
    with pytest.raises(drc_crypt.CryptError, match='b.qdeck: It has no recovery copy'):
        drc_crypt.recover([good, old], keys / 'recovery.key', NEW)
    with pytest.raises(drc_crypt.CryptError, match='c.qdeck: Its recovery copy is for another recovery key'):
        drc_crypt.recover([good, other], keys / 'recovery.key', NEW)
    env = json.loads(good.read_bytes())
    env['recovery']['ciphertext'] = env['recovery']['ciphertext'][:-4] + 'AAA='
    (tmp_path / 'd.qdeck').write_text(json.dumps(env))
    with pytest.raises(drc_crypt.CryptError, match='changed or damaged'):
        drc_crypt.recover([tmp_path / 'd.qdeck'], keys / 'recovery.key', NEW)
    assert good.read_bytes() == before  # every deck is opened before any is written


def test_rekey_and_add_recovery_keep_or_add_the_copy(tmp_path, keys, monkeypatch):
    deck = tmp_path / 'lab.qdeck'
    deck.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules', recovery=None))  # made before the key existed
    with pytest.raises(drc_crypt.CryptError, match='Wrong passphrase'):
        drc_crypt.add_recovery([deck], 'wrong wrong wrong')
    assert drc_crypt.add_recovery([deck], PHRASE) == ['lab.qdeck']
    assert drc_crypt.has_recovery(deck.read_bytes()) and drc_crypt.decrypt(deck.read_bytes(), PHRASE) == PLAIN
    assert drc_crypt.add_recovery([deck], PHRASE) == []  # has it already: not written again
    # rekey without the installed key (run from elsewhere) keeps the copy the deck had
    monkeypatch.setattr(drc_crypt, 'recovery_dir', lambda: tmp_path / 'nowhere')
    drc_crypt.rekey([deck], PHRASE, NEW)
    assert drc_crypt.has_recovery(deck.read_bytes())
    drc_crypt.recover([deck], keys / 'recovery.key', PHRASE)
    assert drc_crypt.decrypt(deck.read_bytes(), PHRASE) == PLAIN


def test_the_command_line_the_scripts_use(tmp_path, keys):
    deck = tmp_path / 'lab.qdeck'
    deck.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules'))
    old = tmp_path / 'old.qdeck'
    old.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules', recovery=None))
    run = lambda *a, stdin='': subprocess.run([sys.executable, '-X', 'utf8', '-m', 'backend.services.drc_crypt', *map(str, a)],  # noqa: E731
                                              input=stdin, text=True, encoding='utf-8', capture_output=True, cwd=ROOT)
    out = run('recovery-keygen', tmp_path / 'fresh')
    assert out.returncode == 0 and len(out.stdout.strip()) == 16
    status = json.loads(run('recovery-status', deck, old).stdout)
    assert [(d['name'], d['recovery']) for d in status['decks']] == [('lab.qdeck', True), ('old.qdeck', False)]
    bad = run('recover', keys / 'recovery.key', deck, old, stdin=NEW + '\n')
    assert bad.returncode == 1 and 'old.qdeck: It has no recovery copy' in bad.stderr
    # as the scripts run it: Windows PowerShell's byte-order mark in front of what it pipes
    assert run('recover', keys / 'recovery.key', deck, stdin=f'﻿{NEW}\n').returncode == 0
    assert drc_crypt.decrypt(deck.read_bytes(), NEW) == PLAIN
    assert run('nonsense', deck).returncode == 2  # what a copy of this file without the command answers
