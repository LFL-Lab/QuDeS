"""packaging/export_requirements.py: the pip requirements files in requirements/ match the uv locks.

The files let a conda or pip user install the same versions as ``uv sync`` (README, "From source"). After a change of
uv.lock, tools/layout_env/uv.lock or tools/mesh_env/uv.lock, run ``uv run python packaging/export_requirements.py``.
The check needs uv; without it the test is skipped.
"""
import importlib.util
import shutil
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]


def _module():
    spec = importlib.util.spec_from_file_location('export_requirements', ROOT / 'packaging' / 'export_requirements.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.skipif(shutil.which('uv') is None, reason='uv is not installed')
def test_the_requirements_files_are_up_to_date_with_the_locks():
    assert _module().main(['--check']) == 0


def test_the_app_file_names_the_cpu_torch_index_and_the_pinned_git_dependencies():
    text = (ROOT / 'requirements' / 'app.txt').read_text(encoding='utf-8')
    assert '--extra-index-url https://download.pytorch.org/whl/cpu' in text
    for package in ('quantum-metal @ git+', 'pyepr-quantum @ git+', 'squadds @ git+'):
        assert package in text
    assert './packaging/wheels/numpy-1.26.4-cp313-cp313-win_amd64.whl' in text
    for name in ('layout.txt', 'mesh.txt'):
        assert (ROOT / 'requirements' / name).is_file()
