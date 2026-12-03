"""packaging/drc_service_install.py takes only signed DRC code (Linux / macOS; Windows: test_drc_signed_windows.py).

Rules:
- an install copies the code it uses into <home>/incoming and checks it there with the service's own Python against the
  release key pinned in <home>/trust (the first install: the app's key, pinned once a signed release is installed);
- unsigned or changed code is used only after UNSIGNED is typed, with the changed files listed; anything else stops and
  leaves nothing behind;
- a key the app brings never replaces the pinned one (an agent signing its own code with its own key is "not signed");
- the service keeps root's copies of the elevated scripts, and the elevated steps run those once they exist;
- when the checked copy brings another installer, that one goes on (from <home>/incoming, told it is checked).
"""
from __future__ import annotations

import importlib.util
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[3]


def _load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'packaging' / f'{name}.py')
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


dv = _load('drc_verify')
sd = _load('sign_drc')
inst = _load('drc_service_install')
PASS = 'correct horse battery'


def _app(root: Path) -> Path:
    for f in dv.SIGNED_FILES + ('pyproject.toml',):
        (root / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / f, root / f)
    return root


def _sign(root: Path, key: Path):
    sd.SCRYPT = {'n': 2 ** 10, 'r': 8, 'p': 1}
    if not key.exists():
        sd.keygen(key, ask=lambda p: PASS, root=root)
    sd.sign(key, ask=lambda p: PASS, root=root)


@pytest.fixture
def world(tmp_path, monkeypatch):
    """A staged install (every system path under the stage) whose service Python is this one (it has cryptography)."""
    monkeypatch.setattr(inst, 'MACOS', False)
    monkeypatch.setattr(inst.Layout, 'python', property(lambda self: Path(sys.executable)))
    app = _app(tmp_path / 'app')
    args = inst.parser().parse_args(['install', '--app-dir', str(app), '--stage', str(tmp_path / 'stage')])
    ctx = inst.Ctx(args)
    ctx.lay.home.mkdir(parents=True)
    answers = []
    monkeypatch.setattr(inst, 'ask_typed', lambda c, prompt: answers.pop(0) if answers else '')
    return SimpleNamespace(app=app, ctx=ctx, lay=ctx.lay, key=tmp_path / 'keys' / 'drc.key', answers=answers, tmp=tmp_path)


def test_a_signed_release_is_checked_in_incoming_and_its_key_pinned(world, capsys):
    _sign(world.app, world.key)
    src = inst.stage_code(world.ctx)
    assert src == world.lay.incoming and world.ctx.signed
    out = capsys.readouterr().out
    assert 'signed by the release key' in out and 'From now on this service takes only DRC code signed' in out
    for f in dv.SIGNED_FILES:
        assert (src / f).read_bytes() == (world.app / f).read_bytes()
    inst.build_home(world.ctx, src)
    inst.pin_trust(world.ctx, src)
    assert (world.lay.trust / dv.PUBLIC_KEY).read_bytes() == (world.app / dv.PUBLIC_KEY).read_bytes()
    for f in dv.SCRIPT_FILES:
        assert (world.lay.trust / f).is_file()
    assert (world.lay.home / 'backend/services/drc.py').read_bytes() == (world.app / 'backend/services/drc.py').read_bytes()


def test_changed_code_needs_unsigned_typed_and_lists_what_changed(world, capsys):
    _sign(world.app, world.key)
    inst.pin_trust(world.ctx, inst.stage_code(world.ctx))
    inst.build_home(world.ctx, world.lay.incoming)
    with open(world.app / 'backend/services/drc.py', 'a', encoding='utf-8') as f:
        f.write('\nprint("the rules")\n')
    capsys.readouterr()
    world.answers.append('yes')  # not the word
    with pytest.raises(inst.SetupError, match='not confirmed'):
        inst.stage_code(world.ctx)
    out = capsys.readouterr().out
    assert 'not signed by the release key' in out and '  backend/services/drc.py' in out
    assert '  backend/drc_service.py' not in out  # unchanged files are not listed
    assert not world.lay.incoming.exists()  # nothing left behind
    world.answers.append('UNSIGNED')
    src = inst.stage_code(world.ctx)
    assert not world.ctx.signed and 'print("the rules")' in (src / 'backend/services/drc.py').read_text()


def test_code_signed_with_another_key_is_not_signed(world, capsys):
    """An agent cannot make its own key trusted: it re-signs changed code with a key of its own and puts that key in the
    app folder, but the service checks against the key it pinned."""
    _sign(world.app, world.key)
    inst.pin_trust(world.ctx, inst.stage_code(world.ctx))
    pinned = (world.lay.trust / dv.PUBLIC_KEY).read_bytes()
    with open(world.app / 'backend/services/drc.py', 'a', encoding='utf-8') as f:
        f.write('\nprint("the rules")\n')
    (world.app / dv.PUBLIC_KEY).unlink()
    _sign(world.app, world.tmp / 'agent' / 'agent.key')
    world.answers.append('')
    with pytest.raises(inst.SetupError):
        inst.stage_code(world.ctx)
    assert 'not signed by the trusted release key' in capsys.readouterr().out
    world.answers.append('UNSIGNED')
    inst.pin_trust(world.ctx, inst.stage_code(world.ctx))
    assert (world.lay.trust / dv.PUBLIC_KEY).read_bytes() == pinned  # never replaced


def test_without_any_key_the_code_is_unsigned_and_no_key_is_pinned(world, capsys):
    world.answers.append('UNSIGNED')
    src = inst.stage_code(world.ctx)
    assert 'no release key is trusted yet' in capsys.readouterr().out
    inst.pin_trust(world.ctx, src)
    assert not (world.lay.trust / dv.PUBLIC_KEY).exists()
    assert (world.lay.trust / 'packaging/drc_service_install.py').is_file()


def test_a_released_copy_never_offers_to_install_unsigned_code(world):
    """A payload built for release (packaging/release.json) installs signed code only: no UNSIGNED override."""
    (world.app / inst.RELEASE_MARKER).write_text('{}')
    world.answers.append('UNSIGNED')  # would be typed, but it is never asked
    with pytest.raises(inst.SetupError, match='released copy'):
        inst.stage_code(world.ctx)
    assert world.answers == ['UNSIGNED'] and not world.lay.incoming.exists()
    _sign(world.app, world.key)  # signed code installs as before
    assert inst.stage_code(world.ctx) == world.lay.incoming and world.ctx.signed


def test_a_released_copy_refuses_unsigned_added_files(world):
    world.answers.append('UNSIGNED')
    src = inst.stage_code(world.ctx)  # an earlier development copy
    (src / 'backend/services/drc_deck.py').unlink()
    (world.app / inst.RELEASE_MARKER).write_text('{}')
    world.answers.append('UNSIGNED')
    with pytest.raises(inst.SetupError, match='released copy'):
        inst.add_unknown_files(world.ctx, src)
    assert world.answers == ['UNSIGNED'] and not src.exists()


def test_an_incomplete_app_is_refused(world):
    (world.app / 'backend/services/drc_dolan.py').unlink()
    with pytest.raises(inst.SetupError, match='drc_dolan.py is missing'):
        inst.stage_code(world.ctx)


def test_a_checked_copy_with_a_new_installer_goes_on_with_that_one(world, monkeypatch):
    _sign(world.app, world.key)
    src = inst.stage_code(world.ctx)
    calls = []
    monkeypatch.setattr(inst.subprocess, 'call', lambda cmd: calls.append(cmd) or 7)
    assert inst.run_checked_installer(world.ctx, src, ['install', '--app-dir', 'A']) is None  # the same installer
    with open(src / 'packaging/drc_service_install.py', 'a', encoding='utf-8') as f:
        f.write('\n# the next release\n')
    assert inst.run_checked_installer(world.ctx, src, ['install', '--app-dir', 'A', '--staged']) == 7
    assert calls == [[sys.executable, '-I', str(src / 'packaging/drc_service_install.py'), 'install', '--app-dir', 'A',
                      '--staged', '--signed']]


def test_the_elevated_steps_run_the_services_own_copy_once_it_has_one(world, monkeypatch):
    def argv():
        return inst.install_argv(world.ctx, 'install', None)
    assert argv()[1] == str(Path(inst.__file__).resolve())  # not installed yet: the app's
    world.answers.append('UNSIGNED')
    inst.pin_trust(world.ctx, inst.stage_code(world.ctx))
    monkeypatch.setattr(inst, 'root_owned', lambda path, stage=None: True)
    assert argv()[1] == str(world.lay.trust / 'packaging/drc_service_install.py')
    monkeypatch.setattr(inst, 'root_owned', lambda path, stage=None: False)  # one your account could change: not used
    assert argv()[1] == str(Path(inst.__file__).resolve())


@pytest.mark.skipif(sys.platform == 'win32', reason='POSIX ownership and modes')
def test_root_owned_means_no_folder_above_is_writable_by_others(tmp_path):
    stage = tmp_path / 'stage'
    f = stage / 'opt' / 'x.py'
    f.parent.mkdir(parents=True)
    f.write_text('')
    stage.chmod(0o755)
    f.parent.chmod(0o755)
    f.chmod(0o644)
    assert inst.root_owned(f, stage)
    f.parent.chmod(0o777)
    assert not inst.root_owned(f, stage)


def test_files_a_service_copy_lacks_are_shown_and_confirmed(world, capsys):
    """The installer runs from a checked copy that lacks the modules added later: it brings
    them in from the app and asks UNSIGNED for them (answering no removes the copy and installs nothing), or with a signed
    release checks them against the key."""
    new = ('backend/services/drc_deck.py', 'backend/services/drc_deck_format.py')
    world.answers.append('UNSIGNED')
    src = inst.stage_code(world.ctx)
    for f in new:  # as an installer that did not know them left the checked copy
        (src / f).unlink()
    world.answers.append('no')
    with pytest.raises(inst.SetupError, match='not confirmed'):
        inst.add_unknown_files(world.ctx, src)
    out = capsys.readouterr().out
    assert all(f'  {f}' in out for f in new) and not src.exists()
    world.answers.append('UNSIGNED')
    src = inst.stage_code(world.ctx)
    for f in new:
        (src / f).unlink()
    world.answers.append('UNSIGNED')
    inst.add_unknown_files(world.ctx, src)
    assert all((src / f).read_bytes() == (world.app / f).read_bytes() for f in new)
    capsys.readouterr()
    _sign(world.app, world.key)  # a signed release: the added files are checked against the key, nothing is asked
    world.ctx.signed = True
    src = inst.stage_code(world.ctx)
    for f in new:
        (src / f).unlink()
    inst.add_unknown_files(world.ctx, src)
    assert all((src / f).is_file() for f in new) and 'did not show' not in capsys.readouterr().out


def test_other_copies_skips_package_folders_but_searches_a_built_payload(tmp_path):
    """Copies of a deck left under the app folder are found in a worktree, in user_data and in dist (a built installer's
    payload is a full copy of the app). They are never looked for inside node_modules, .venv or .git: no deck lives
    there, and walking them made the Windows setup sit silent for minutes."""
    for rel in ('worktree/w1/decks/acme.json', 'user_data/work/x/acme.json',
                'dist/payload/app/decks/acme.json', 'node_modules/pkg/acme.json',
                '.venv/lib/acme.json', '.git/objects/acme.json', 'other.json'):
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('{}')
    ctx = SimpleNamespace(app=tmp_path)
    found = sorted(p.relative_to(tmp_path).as_posix() for p in inst.other_copies(ctx, ['acme.json']))
    assert found == ['dist/payload/app/decks/acme.json', 'user_data/work/x/acme.json', 'worktree/w1/decks/acme.json']
