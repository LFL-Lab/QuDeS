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
    private_file = folder / 'recovery-mlkem1024.key'
    public_file = folder / 'recovery-mlkem1024.pub'
    private = private_file.read_text()
    public = public_file.read_text()
    public_file.unlink()  # the public half is written again from the private one
    assert drc_crypt.recovery_keygen(folder) == first
    assert private_file.read_text() == private and public_file.read_text() == public


def test_the_app_folder_has_no_recovery_key():
    # run from the app folder (not the service's copy), nothing gets a recovery copy
    assert not drc_crypt.recovery_dir().is_dir()
    assert not drc_crypt.has_recovery(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules'))


def test_recover_gives_a_new_passphrase_without_the_old_one(tmp_path, keys):
    deck = tmp_path / 'lab.qdeck'
    deck.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules'))
    data = deck.read_bytes()
    rec = json.loads(data)['recovery']
    assert rec['scheme'] == 'ml-kem-1024-aes256gcm'
    assert len(base64.b64decode(rec['encapsulated'])) == 1568
    assert drc_crypt.has_recovery(data) and drc_crypt.decrypt(data, PHRASE) == PLAIN
    assert b'MET.W.1' not in data
    with pytest.raises(drc_crypt.CryptError, match='at least 12'):
        drc_crypt.recover([deck], keys / drc_crypt.RECOVERY_PRIVATE, 'short')
    drc_crypt.recover([deck], keys / drc_crypt.RECOVERY_PRIVATE, NEW)
    data = deck.read_bytes()
    assert drc_crypt.decrypt(data, NEW) == PLAIN and drc_crypt.label_of(data) == 'Lab rules'
    with pytest.raises(drc_crypt.CryptError):
        drc_crypt.decrypt(data, PHRASE)
    assert drc_crypt.has_recovery(data)  # recoverable again
    assert sorted(p.name for p in tmp_path.iterdir()) == ['home-recovery', 'lab.qdeck']  # no .new left


def test_existing_x25519_decks_can_upgrade_with_or_without_the_passphrase(tmp_path, monkeypatch):
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF

    def b64(data):
        return base64.b64encode(data).decode('ascii')

    folder = tmp_path / 'home-recovery'
    folder.mkdir()
    old_key = X25519PrivateKey.generate()
    old_private, old_public = old_key.private_bytes_raw(), old_key.public_key().public_bytes_raw()
    old_file = folder / 'recovery.key'
    old_file.write_text(b64(old_private), encoding='ascii')
    # Build a v1 recovery entry independently of the new recovery writer.
    scheme = 'x25519-hkdf-sha256-aes256gcm'
    eph = X25519PrivateKey.generate()
    eph_pub = eph.public_key().public_bytes_raw()
    kek = HKDF(algorithm=hashes.SHA256(), length=32, salt=eph_pub + old_public, info=scheme.encode('ascii'))
    aes_key = kek.derive(eph.exchange(old_key.public_key()))
    nonce = b'\0' * 12
    env = json.loads(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules', recovery=False))
    env['recovery'] = {'scheme': scheme, 'public': b64(old_public), 'key_id': drc_crypt.key_id(old_public),
                       'ephemeral': b64(eph_pub), 'nonce': b64(nonce),
                       'ciphertext': b64(AESGCM(aes_key).encrypt(nonce, PLAIN, b'Lab rules'))}
    legacy = json.dumps(env).encode()

    monkeypatch.setattr(drc_crypt, 'recovery_dir', lambda: folder)
    opened, forgotten = tmp_path / 'opened.qdeck', tmp_path / 'forgotten.qdeck'
    opened.write_bytes(legacy)
    forgotten.write_bytes(legacy)
    assert drc_crypt.decrypt(legacy, PHRASE) == PLAIN
    assert drc_crypt.decrypt_recovery(legacy, old_private) == PLAIN
    with pytest.raises(drc_crypt.CryptError, match='ML-KEM-1024'):
        drc_crypt.rekey([opened], PHRASE, NEW)
    assert opened.read_bytes() == legacy

    drc_crypt.recovery_keygen(folder)
    assert base64.b64decode(old_file.read_bytes()) == old_private
    assert drc_crypt.add_recovery([opened], PHRASE) == [opened.name]
    assert json.loads(opened.read_bytes())['recovery']['scheme'] == 'ml-kem-1024-aes256gcm'

    drc_crypt.recover([opened, forgotten], folder / 'recovery-mlkem1024.key', NEW)
    for path in (opened, forgotten):
        data = path.read_bytes()
        assert drc_crypt.decrypt(data, NEW) == PLAIN
        assert json.loads(data)['recovery']['scheme'] == 'ml-kem-1024-aes256gcm'


def test_recover_changes_nothing_when_one_deck_cannot_be_recovered(tmp_path, keys):
    good, old, other = tmp_path / 'a.qdeck', tmp_path / 'b.qdeck', tmp_path / 'c.qdeck'
    good.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules'))
    old.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules', recovery=None))
    drc_crypt.recovery_keygen(tmp_path / 'elsewhere')
    foreign = base64.b64decode((tmp_path / 'elsewhere' / drc_crypt.RECOVERY_PUBLIC).read_text())
    other.write_bytes(drc_crypt.encrypt(PLAIN, PHRASE, 'Lab rules', recovery=foreign))
    before = good.read_bytes()
    with pytest.raises(drc_crypt.CryptError, match='b.qdeck: It has no recovery copy'):
        drc_crypt.recover([good, old], keys / drc_crypt.RECOVERY_PRIVATE, NEW)
    with pytest.raises(drc_crypt.CryptError, match='c.qdeck: Its recovery copy is for another recovery key'):
        drc_crypt.recover([good, other], keys / drc_crypt.RECOVERY_PRIVATE, NEW)
    env = json.loads(good.read_bytes())
    env['recovery']['ciphertext'] = env['recovery']['ciphertext'][:-4] + 'AAA='
    (tmp_path / 'd.qdeck').write_text(json.dumps(env))
    with pytest.raises(drc_crypt.CryptError, match='changed or damaged'):
        drc_crypt.recover([tmp_path / 'd.qdeck'], keys / drc_crypt.RECOVERY_PRIVATE, NEW)
    env = json.loads(before)
    encapsulated = bytearray(base64.b64decode(env['recovery']['encapsulated']))
    encapsulated[0] ^= 1
    env['recovery']['encapsulated'] = base64.b64encode(encapsulated).decode('ascii')
    (tmp_path / 'd.qdeck').write_text(json.dumps(env))
    with pytest.raises(drc_crypt.CryptError, match='changed or damaged'):
        drc_crypt.recover([good, tmp_path / 'd.qdeck'], keys / drc_crypt.RECOVERY_PRIVATE, NEW)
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
    drc_crypt.recover([deck], keys / drc_crypt.RECOVERY_PRIVATE, PHRASE)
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
    bad = run('recover', keys / drc_crypt.RECOVERY_PRIVATE, deck, old, stdin=NEW + '\n')
    assert bad.returncode == 1 and 'old.qdeck: It has no recovery copy' in bad.stderr
    # as the scripts run it: Windows PowerShell's byte-order mark in front of what it pipes
    assert run('recover', keys / drc_crypt.RECOVERY_PRIVATE, deck, stdin=f'﻿{NEW}\n').returncode == 0
    assert drc_crypt.decrypt(deck.read_bytes(), NEW) == PLAIN
    assert run('nonsense', deck).returncode == 2  # what a copy of this file without the command answers
