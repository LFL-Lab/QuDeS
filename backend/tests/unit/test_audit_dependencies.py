"""packaging/audit_dependencies.py: accepted advisories are ignored until their day, then checked again.

The audit itself needs the internet and runs in the Security checks workflow; these tests only cover the allowlist.
"""
import importlib.util
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


def _module():
    spec = importlib.util.spec_from_file_location('audit_dependencies', ROOT / 'packaging' / 'audit_dependencies.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_every_accepted_advisory_names_its_package_an_end_day_an_issue_and_a_reason():
    mod = _module()
    for vid, (package, until, issue, why) in mod.ALLOWED.items():
        assert vid and package and why, vid
        assert isinstance(until, date), vid
        assert issue.startswith('https://github.com/LFL-Lab/QuDeS/issues/'), vid


def test_an_advisory_is_ignored_up_to_and_including_its_day_and_checked_again_after(monkeypatch):
    mod = _module()
    monkeypatch.setattr(mod, 'ALLOWED', {
        'PYSEC-0000-1': ('pkg', date(2027, 1, 31), 'https://github.com/LFL-Lab/QuDeS/issues/1', 'no fix yet'),
        'PYSEC-0000-2': ('pkg', date(2026, 12, 1), 'https://github.com/LFL-Lab/QuDeS/issues/1', 'no fix yet'),
    })
    assert mod.ignored(date(2027, 1, 31)) == ['PYSEC-0000-1']
    assert mod.ignored(date(2027, 2, 1)) == []


def test_the_ignored_ids_reach_pip_audit(monkeypatch):
    mod = _module()
    seen = {}
    monkeypatch.setattr(mod, 'pinned_versions', lambda project: ['orjson==3.12.0'])

    class Done:
        returncode = 0

    def run(cmd, cwd=None):
        seen['cmd'] = cmd
        return Done()

    monkeypatch.setattr(mod.subprocess, 'run', run)
    assert mod.audit('layout environment', 'tools/layout_env', ['PYSEC-0000-1']) == 0
    cmd = seen['cmd']
    assert cmd[cmd.index('--ignore-vuln') + 1] == 'PYSEC-0000-1'
