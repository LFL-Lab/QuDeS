"""packaging/sign_drc.py and packaging/drc_verify.py: the DRC service takes only code a release signed.

Rules:
- the manifest lists every file the service runs and every script that runs with administrator rights, by SHA-256 with
  CRLF read as LF (a Windows and a Linux checkout hash the same);
- check() is ok only for a manifest signed by the trusted key whose every file is unchanged; otherwise it says why and
  lists what changed;
- the release key is encrypted with a passphrase, refused inside the app folder, never overwritten, and sign() refuses
  a public key file that is not the key's own half.
"""
from __future__ import annotations

import base64
import importlib.util
import json
import shutil
import sys
from pathlib import Path

import pytest

from backend.services import drc_service_ctl as ctl

ROOT = Path(__file__).resolve().parents[3]


def _load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'packaging' / f'{name}.py')
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


dv = _load('drc_verify')
sd = _load('sign_drc')


@pytest.fixture
def app(tmp_path, monkeypatch):
    """A copy of the signed files (and pyproject.toml) in an app folder of its own, the release key beside it."""
    root = tmp_path / 'app'
    for f in dv.SIGNED_FILES + ('pyproject.toml',):
        (root / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / f, root / f)
    monkeypatch.setattr(sd, 'ROOT', root)
    monkeypatch.setattr(sd, 'SCRYPT', {'n': 2 ** 10, 'r': 8, 'p': 1})  # fast in tests
    answers = iter(['correct horse battery'] * 3)
    return type('App', (), {'root': root, 'key': tmp_path / 'keys' / 'drc.key', 'ask': lambda self, prompt: next(answers)})()


def _signed(app):
    public = sd.keygen(app.key, ask=app.ask, root=app.root)
    sd.sign(app.key, ask=app.ask, root=app.root)
    return public


def test_the_signed_list_is_the_services_code_and_every_elevated_script():
    assert dv.DRC_FILES == ctl.DRC_FILES
    for script in ('packaging/drc_service_install.py', 'packaging/drc_verify.py', 'packaging/windows/drc-service-install.ps1',
                   'packaging/windows/drc-edit.ps1', 'packaging/windows/drc-service-uninstall.ps1'):
        assert script in dv.SIGNED_FILES
    inst = _load('drc_service_install')
    assert inst.DRC_FILES == dv.DRC_FILES and inst.SCRIPT_FILES == dv.SCRIPT_FILES


def test_line_endings_do_not_change_a_hash(tmp_path):
    (tmp_path / 'lf').write_bytes(b'a\nb\n')
    (tmp_path / 'crlf').write_bytes(b'a\r\nb\r\n')
    assert dv.file_hash(tmp_path / 'lf') == dv.file_hash(tmp_path / 'crlf')


def test_a_signed_release_checks_out_and_any_change_is_named(app):
    public = _signed(app)
    result = dv.check(app.root, public)
    assert result['ok'] and result['changed'] == [] and result['key'] == dv.fingerprint(public)
    assert json.loads((app.root / dv.MANIFEST).read_text())['version'] == sd.version(app.root)
    # a change after signing (an agent adding a print to the engine, an edited elevated script)
    with open(app.root / 'backend/services/drc.py', 'a', encoding='utf-8') as f:
        f.write('\nprint("rules")\n')
    (app.root / 'packaging/windows/drc-edit.ps1').write_text('evil', encoding='utf-8')
    result = dv.check(app.root, public)
    assert not result['ok']
    assert result['changed'] == ['backend/services/drc.py', 'packaging/windows/drc-edit.ps1']
    assert 'changed since release' in result['why']


def test_another_key_a_forged_signature_or_no_signature_is_not_ok(app):
    public = _signed(app)
    other = bytes(32 * [7])
    assert 'not signed by the trusted release key' in dv.check(app.root, other)['why']
    sig = base64.b64decode((app.root / dv.SIGNATURE).read_text())
    (app.root / dv.SIGNATURE).write_text(base64.b64encode(bytes([sig[0] ^ 1]) + sig[1:]).decode())
    assert not dv.check(app.root, public)['ok']
    (app.root / dv.SIGNATURE).unlink()
    assert 'not signed' in dv.check(app.root, public)['why']
    assert 'no release key is trusted' in dv.check(app.root, None)['why']


def test_a_file_missing_from_the_signed_list_is_not_ok(app):
    public = _signed(app)
    (app.root / 'backend/services/drc_dolan.py').unlink()
    assert dv.check(app.root, public)['changed'] == ['backend/services/drc_dolan.py']


def test_the_command_line_prints_json_and_exits_3_when_not_signed(app, capsys):
    public = _signed(app)
    pub_file = app.root / dv.PUBLIC_KEY
    assert dv.main([str(app.root), str(pub_file)]) == 0
    assert json.loads(capsys.readouterr().out)['ok'] is True
    (app.root / 'backend/drc_service.py').write_text('x')
    assert dv.main([str(app.root), str(pub_file)]) == 3
    assert dv.read_public_key(pub_file) == public


def test_the_release_key_is_encrypted_kept_out_of_the_app_and_never_overwritten(app):
    public = sd.keygen(app.key, ask=app.ask, root=app.root)
    stored = json.loads(app.key.read_text())
    assert base64.b64decode(stored['public']) == public and stored['kdf'] == 'scrypt'
    assert 'correct horse battery' not in app.key.read_text()
    with pytest.raises(sd.SignError, match='Wrong passphrase'):
        sd.decrypt_key(stored, 'not the passphrase')
    with pytest.raises(sd.SignError, match='exists already'):
        sd.keygen(app.key, ask=app.ask, root=app.root)
    with pytest.raises(sd.SignError, match='inside the app folder'):
        sd.keygen(app.root / "user_data" / "k.key", ask=app.ask, root=app.root)


def test_a_short_or_mistyped_passphrase_makes_no_key(app):
    with pytest.raises(sd.SignError, match='Too short'):
        sd.keygen(app.key, ask=lambda p: 'short', root=app.root)
    answers = iter(['correct horse battery', 'correct horse batterY'])
    with pytest.raises(sd.SignError, match='differ'):
        sd.keygen(app.key, ask=lambda p: next(answers), root=app.root)
    assert not app.key.exists()


def test_sign_refuses_a_public_key_file_that_is_not_the_keys_half(app):
    sd.keygen(app.key, ask=app.ask, root=app.root)
    (app.root / dv.PUBLIC_KEY).write_text(base64.b64encode(bytes(32)).decode() + '\n')
    with pytest.raises(sd.SignError, match='not the public half'):
        sd.sign(app.key, ask=app.ask, root=app.root)


def test_every_os_ships_every_signed_file_and_the_signature_once_there_is_one():
    bp = _load('build_payload')
    for target, files in bp.DRC_SCRIPTS.items():
        for f in dv.SIGNED_FILES:
            assert f in files or f.startswith('backend/'), (target, f)  # the backend ships whole (INCLUDE)
        for f in (dv.MANIFEST, dv.SIGNATURE, dv.PUBLIC_KEY):
            assert f in files and f in bp.OPTIONAL, (target, f)
