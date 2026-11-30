"""services/platform_caps.py and GET /api/platform: what the OS lets the app do.

Rules specified here:
- AEDT is supported on Windows and Linux, not on macOS (with a note saying what to use instead).
- The local Palace goes through WSL on Windows only.
- On macOS an AEDT job (build, results export, EPR read) is refused before any process starts, with the same note.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from backend.services import platform_caps, sim_jobs


@pytest.mark.parametrize('platform, os_name, aedt, wsl', [
    ('win32', 'windows', True, True),
    ('linux', 'linux', True, False),
    ('darwin', 'macos', False, False),
])
def test_caps_per_os(monkeypatch, platform, os_name, aedt, wsl):
    monkeypatch.setattr(platform_caps.sys, 'platform', platform)
    c = platform_caps.caps()
    assert (c['os'], c['aedt_supported'], c['palace_via_wsl']) == (os_name, aedt, wsl)
    assert (c['aedt_note'] is None) == aedt
    if not aedt:
        assert 'macOS' in c['aedt_note'] and 'HPC' in c['aedt_note']


def test_the_endpoint_answers_the_caps(monkeypatch):
    from backend.main import app

    monkeypatch.setattr(platform_caps.sys, 'platform', 'darwin')
    res = TestClient(app).get('/api/platform')
    assert res.status_code == 200 and res.json()['aedt_supported'] is False and res.json()['os'] == 'macos'


def test_on_macos_no_aedt_job_is_started(monkeypatch, tmp_path):
    monkeypatch.setattr(platform_caps.sys, 'platform', 'darwin')
    monkeypatch.setattr(sim_jobs, '_jobs', {})
    monkeypatch.setattr(sim_jobs.subprocess, 'Popen', lambda *a, **k: pytest.fail('must not start a worker'))
    with pytest.raises(sim_jobs.SettingsError, match='macOS'):
        sim_jobs.start('build', {}, {'model': {'project_name': 'c'}}, str(tmp_path / 'c.py'))
    aedt = tmp_path / 'p.aedt'
    aedt.write_text('x')
    with pytest.raises(sim_jobs.SettingsError, match='macOS'):
        sim_jobs.start_results(str(aedt), {})
    with pytest.raises(sim_jobs.SettingsError, match='macOS'):
        sim_jobs.start_epr(str(aedt), {})
