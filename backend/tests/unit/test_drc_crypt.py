"""Rule decks encrypted with the user's passphrase (services/drc_crypt.py) and the vault's locked / unlocked states.

- a .qdeck round-trips with the passphrase; a wrong one, or a changed label or ciphertext, opens nothing;
- in the vault a .qdeck is a rule set that is locked (its label shown, no rules, checks refused with how to unlock)
  until `unlock` with the passphrase; the deck hash is the decrypted deck's, so encrypting again keeps it;
- the DRC service's /unlock: a wrong passphrase makes the next tries wait;
- the command line the setup and edit scripts use.
"""
import json
import subprocess
import sys
from pathlib import Path

import pytest

from backend.services import drc, drc_crypt
from backend.services.drc import DrcError

ROOT = Path(__file__).resolve().parents[3]
PHRASE = 'correct horse battery'
DECK = {'name': 'Lab', 'rules': [{'id': 'MET.W.1', 'kind': 'width', 'layer': '1/0', 'value': 2}]}
DESIGN = {'units': 'mm', 'shapes': [{'layer': 1, 'subtract': False, 'helper': False,
                                      'polygons': [[[[0, 0], [0.1, 0], [0.1, 0.0005], [0, 0.0005], [0, 0]]]]}], 'ground': []}


@pytest.fixture(autouse=True)
def fast_scrypt(monkeypatch):
    monkeypatch.setattr(drc_crypt, 'SCRYPT', {'n': 2 ** 10, 'r': 8, 'p': 1})
    yield
    drc.lock_all()


@pytest.fixture
def vault(tmp_path, monkeypatch):
    v = tmp_path / 'vault'
    v.mkdir()
    monkeypatch.setenv('QUDES_DRC_VAULT', str(v))
    plain = json.dumps(DECK).encode()
    (v / 'lab.qdeck').write_bytes(drc_crypt.encrypt(plain, PHRASE, 'Lab'))
    return v


def test_round_trip_and_a_wrong_passphrase_or_a_change_opens_nothing():
    plain = json.dumps(DECK).encode()
    data = drc_crypt.encrypt(plain, PHRASE, 'Lab')
    assert b'MET.W.1' not in data and b'width' not in data and drc_crypt.label_of(data) == 'Lab'
    assert drc_crypt.decrypt(data, PHRASE) == plain
    with pytest.raises(drc_crypt.CryptError, match='Wrong passphrase'):
        drc_crypt.decrypt(data, PHRASE + '!')
    env = json.loads(data)
    with pytest.raises(drc_crypt.CryptError):  # the label is authenticated with the deck
        drc_crypt.decrypt(json.dumps({**env, 'label': 'Other'}).encode(), PHRASE)
    with pytest.raises(drc_crypt.CryptError):
        drc_crypt.decrypt(json.dumps({**env, 'ciphertext': env['ciphertext'][:-8] + 'AAAAAAA='}).encode(), PHRASE)
    with pytest.raises(drc_crypt.CryptError, match='at least 12'):
        drc_crypt.encrypt(plain, 'short', 'x')
    with pytest.raises(drc_crypt.CryptError, match='Not an encrypted'):
        drc_crypt.decrypt(b'{"rules": []}', PHRASE)


def test_an_encrypted_deck_is_locked_until_unlocked(vault):
    entry = next(s for s in drc.rulesets() if s['id'] == 'lab')
    assert entry['id'] == 'lab' and entry['locked'] and entry['label'] == 'Lab' and entry['count'] is None
    assert 'unlock' in entry['error'] and 'library' not in entry
    with pytest.raises(DrcError, match='Lab rules are locked'):
        drc.load_deck('lab')
    with pytest.raises(drc_crypt.CryptError):
        drc.unlock('not the passphrase')
    assert drc.locked('lab')
    assert drc.unlock(PHRASE) == ['lab']
    entry = next(s for s in drc.rulesets() if s['id'] == 'lab')
    assert not entry['locked'] and entry['count'] == 1 and 'error' not in entry
    out = drc.public(drc.check_design(DESIGN, drc.load_deck('lab')), 'lab')
    assert out['counts']['error'] == 1 and out['markers'][0]['rule'] == 'MET.W.1'
    first = out['deck_hash']
    (vault / 'lab.qdeck').write_bytes(drc_crypt.encrypt(json.dumps(DECK).encode(), PHRASE, 'Lab'))  # again, new salt
    drc.unlock(PHRASE)
    assert drc.deck_hash('lab') == first
    drc.lock_all()
    assert drc.locked('lab')


def test_a_plain_deck_next_to_encrypted_ones_needs_no_unlocking(vault):
    (vault / 'other.json').write_text(json.dumps({'name': 'Other', 'rules': []}))
    by = {s['id']: s for s in drc.rulesets()}
    assert by['lab']['locked'] and not by['other']['locked'] and by['other']['label'] == 'Other'


def test_the_service_unlocks_and_makes_wrong_tries_wait(vault):
    from fastapi.testclient import TestClient

    from backend import drc_service

    drc_service._tries.update(failed=0, until=0.0)
    client = TestClient(drc_service.app)
    assert next(s for s in client.get('/rulesets').json() if s['id'] == 'lab')['locked'] is True
    bad = client.post('/unlock', json={'passphrase': 'nope nope nope'})
    assert bad.status_code == 400 and 'Wrong passphrase' in bad.json()['detail']
    wait = client.post('/unlock', json={'passphrase': PHRASE})
    assert wait.status_code == 429 and 'try again' in wait.json()['detail']  # even the right one, right after a wrong one
    drc_service._tries['until'] = 0.0
    ok = client.post('/unlock', json={'passphrase': PHRASE})
    assert ok.status_code == 200 and ok.json() == {'unlocked': ['lab']}
    out = client.post('/check/design', json={'design': DESIGN, 'ruleset': 'lab'}).json()
    assert out['counts']['error'] == 1 and set(out['markers'][0]) == {'rule', 'severity', 'poly', 'bbox'}


def test_the_command_line_the_scripts_use(tmp_path):
    src = tmp_path / 'deck.json'
    src.write_text(json.dumps(DECK))
    run = lambda *a, phrase=PHRASE: subprocess.run([sys.executable, '-m', 'backend.services.drc_crypt', *map(str, a)],  # noqa: E731
                                                   input=phrase + '\n', text=True, capture_output=True, cwd=ROOT)
    assert run('encrypt', src, tmp_path / 'deck.qdeck').returncode == 0
    assert drc_crypt.label_of((tmp_path / 'deck.qdeck').read_bytes()) == 'Lab'
    assert run('decrypt', tmp_path / 'deck.qdeck', tmp_path / 'back.json').returncode == 0
    assert (tmp_path / 'back.json').read_bytes() == src.read_bytes()
    bad = run('decrypt', tmp_path / 'deck.qdeck', tmp_path / 'no.json', phrase='wrong wrong wrong')
    assert bad.returncode == 1 and 'Wrong passphrase' in bad.stderr and not (tmp_path / 'no.json').exists()


def test_rekey_changes_every_deck_or_none(tmp_path):
    plain = json.dumps(DECK).encode()
    a, b = tmp_path / 'a.qdeck', tmp_path / 'b.qdeck'
    a.write_bytes(drc_crypt.encrypt(plain, PHRASE, 'Lab'))
    b.write_bytes(drc_crypt.encrypt(b'{"name": "Other", "rules": []}', PHRASE, 'Other'))
    before = a.read_bytes(), b.read_bytes()
    new = 'a brand new passphrase'
    with pytest.raises(drc_crypt.CryptError, match='at least 12'):
        drc_crypt.rekey([a, b], PHRASE, 'short')
    with pytest.raises(drc_crypt.CryptError, match='is the old one'):
        drc_crypt.rekey([a, b], PHRASE, PHRASE)
    b.write_bytes(drc_crypt.encrypt(b'{}', 'another passphrase', 'Other'))  # a deck the old passphrase does not open
    with pytest.raises(drc_crypt.CryptError, match='b.qdeck: Wrong passphrase'):
        drc_crypt.rekey([a, b], PHRASE, new)
    assert a.read_bytes() == before[0]  # nothing written: every deck is opened before any is replaced
    b.write_bytes(before[1])
    drc_crypt.rekey([a, b], PHRASE, new)
    assert drc_crypt.decrypt(a.read_bytes(), new) == plain and drc_crypt.label_of(a.read_bytes()) == 'Lab'
    assert drc_crypt.label_of(b.read_bytes()) == 'Other'
    with pytest.raises(drc_crypt.CryptError):
        drc_crypt.decrypt(a.read_bytes(), PHRASE)
    assert sorted(p.name for p in tmp_path.iterdir()) == ['a.qdeck', 'b.qdeck']  # no .new left


def test_rekey_on_the_command_line(tmp_path):
    deck = tmp_path / 'lab.qdeck'
    deck.write_bytes(drc_crypt.encrypt(json.dumps(DECK).encode(), PHRASE, 'Lab'))
    # as the scripts run it: -X utf8, and Windows PowerShell's byte-order mark in front of what it pipes
    run = lambda old, new: subprocess.run([sys.executable, '-X', 'utf8', '-m', 'backend.services.drc_crypt', 'rekey', str(deck)],  # noqa: E731
                                          input=f'﻿{old}\n{new}\n', text=True, encoding='utf-8', capture_output=True, cwd=ROOT)
    bad = run('wrong wrong wrong', 'a brand new passphrase')
    assert bad.returncode == 1 and 'Wrong passphrase' in bad.stderr
    assert run(PHRASE, 'a brand new passphrase').returncode == 0
    assert json.loads(drc_crypt.decrypt(deck.read_bytes(), 'a brand new passphrase')) == DECK


def test_the_editor_saves_a_valid_deck_encrypted_and_refuses_a_broken_one(tmp_path, monkeypatch):
    import tkinter as tk
    from tkinter import messagebox

    from backend.services import drc_deck_editor

    try:  # the editor is a window: a Linux machine without a display (CI runs this under xvfb-run) cannot open it
        tk.Tk().destroy()
    except tk.TclError as e:
        pytest.skip(f'no display for a Tk window: {e}')

    path = tmp_path / 'lab.qdeck'
    path.write_bytes(drc_crypt.encrypt(json.dumps(DECK).encode(), PHRASE, 'Lab'))
    errors = []
    monkeypatch.setattr(messagebox, 'showerror', lambda title, text, **kw: errors.append(text))
    edits = iter(['{ broken', json.dumps({**DECK, 'name': 'Lab v2'})])

    def mainloop(root):  # what a user does: edit, Save (twice: a broken deck first), close
        box = next(w for w in root.winfo_children() if isinstance(w, tk.Text))
        save = next(b for f in root.winfo_children() if isinstance(f, tk.Frame) for b in f.winfo_children()
                    if isinstance(b, tk.Button) and b.cget('text') == 'Save')
        for text in edits:
            box.delete('1.0', 'end')
            box.insert('1.0', text)
            save.invoke()
        root.destroy()

    monkeypatch.setattr(tk.Tk, 'mainloop', mainloop)
    monkeypatch.setattr(sys, 'stdin', __import__('io').StringIO(PHRASE + '\n'))
    assert drc_deck_editor.main([str(path)]) == 0
    assert len(errors) == 1 and 'cannot be used' in errors[0]
    data = path.read_bytes()
    assert b'MET.W.1' not in data and drc_crypt.label_of(data) == 'Lab v2'
    assert json.loads(drc_crypt.decrypt(data, PHRASE))['name'] == 'Lab v2'
    assert sorted(p.name for p in tmp_path.iterdir()) == ['lab.qdeck']  # no plain copy left anywhere
