"""The Results page's Palace summary (results_view.summary): which problem the user chose, and which mesh the Mesh tab
shows - the job's input mesh, which Palace's own AMR may have refined without saving."""
from __future__ import annotations

import json

from backend.services.palace import results_view


def _job(tmp_path, results: dict, manifest: dict, palace: dict | None = None):
    (tmp_path / 'results.json').write_text(json.dumps(results))
    (tmp_path / 'manifest.json').write_text(json.dumps(manifest))
    if palace is not None:
        (tmp_path / 'palace.json').write_text(json.dumps(palace))
    return results_view.summary(tmp_path)


def test_an_electrostatic_run_is_called_electrostatic_not_maxwell(tmp_path):
    s = _job(tmp_path, {'kind': 'maxwell', 'nets': ['Q1'], 'matrix_F': [[1e-13]]}, {'kind': 'electrostatic', 'solver': {}})
    assert s['kind'] == 'electrostatic'


def test_the_kind_falls_back_to_the_results(tmp_path):
    s = _job(tmp_path, {'kind': 'eigenmode', 'modes': []}, {'solver': {}})
    assert s['kind'] == 'eigenmode'


def test_palace_s_amr_refines_a_mesh_it_does_not_save(tmp_path):
    s = _job(tmp_path, {'kind': 'maxwell'}, {'kind': 'electrostatic', 'solver': {'amr_iterations': 3, 'amr_tolerance': 1e-3}},
             {'Model': {'Mesh': 'mesh.msh', 'Refinement': {'Tol': 1e-3, 'MaxIts': 3}}})
    assert s['mesh_kind'] == 'input-refined'


def test_without_refinement_the_input_mesh_is_the_solved_one(tmp_path):
    s = _job(tmp_path, {'kind': 'maxwell'}, {'kind': 'electrostatic', 'solver': {'amr_iterations': 0}},
             {'Model': {'Mesh': 'mesh.msh'}})
    assert s['mesh_kind'] == 'solved'
    # no palace.json in the folder: the manifest's solver settings say it
    (tmp_path / 'palace.json').unlink()
    (tmp_path / 'manifest.json').write_text(json.dumps({'kind': 'electrostatic', 'solver': {'amr_iterations': 2,
                                                                                            'amr_tolerance': 1e-3}}))
    assert results_view.summary(tmp_path)['mesh_kind'] == 'input-refined'
