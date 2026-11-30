"""Is a file the user is about to save over different from what would be written? (services/sim_compare.py)

The Simulate page asks before replacing a GDS or an AEDT project, but only when something would change.
- GDS: the file is compared with the GDS that Export GDS would write now, record by record, leaving out the dates (the
  BGNLIB / BGNSTR records' contents change on every write; their headers still count). Reading stops at a record whose
  length is impossible (< 4 bytes), so trailing padding does not matter.
- AEDT: a project's bytes come from AEDT and cannot be reproduced. Instead a sidecar `<name>.aedt.qudes.json` written after
  a successful build records a fingerprint of the inputs (the geometry as GDS, the design's ports, mesh rules, open ends
  and junction points, and the model settings minus where the files go, which simulation is built and where it runs) and
  the project file's size and modification time. The project counts as
  unchanged only while all three still match; no sidecar, an unreadable one, a missing project or no fingerprint all count
  as changed. Stamping silently does nothing without a fingerprint, without the project file, or when the sidecar cannot
  be written.
"""
import json
import struct
from pathlib import Path

import pytest

from backend.services import gds_export, sim_compare


def rec(kind, data=b''):
    return struct.pack('>HBB', 4 + len(data), kind, 2) + data


def gds(tmp_path, name, *records):
    p = tmp_path / name
    p.write_bytes(b''.join(records))
    return p


def test_two_gds_files_that_differ_only_in_their_dates_have_the_same_digest(tmp_path):
    a = gds(tmp_path, 'a.gds', rec(0x01, b'2025-01-01'), rec(0x06, b'TOP\x00'), rec(0x05, b'date1'))
    b = gds(tmp_path, 'b.gds', rec(0x01, b'2026-12-31'), rec(0x06, b'TOP\x00'), rec(0x05, b'date2'))
    assert sim_compare.gds_digest(a) == sim_compare.gds_digest(b)


def test_any_other_record_changes_the_digest(tmp_path):
    a = gds(tmp_path, 'a.gds', rec(0x01, b'd'), rec(0x06, b'TOP\x00'))
    b = gds(tmp_path, 'b.gds', rec(0x01, b'd'), rec(0x06, b'CELL'))
    assert sim_compare.gds_digest(a) != sim_compare.gds_digest(b)


def test_reading_stops_at_an_impossible_record_length(tmp_path):
    a = gds(tmp_path, 'a.gds', rec(0x06, b'TOP\x00'))
    b = gds(tmp_path, 'b.gds', rec(0x06, b'TOP\x00'), b'\x00\x00\x00\x00', b'anything after')
    assert sim_compare.gds_digest(a) == sim_compare.gds_digest(b)


@pytest.fixture
def project(tmp_path):
    p = tmp_path / 'chip.aedt'
    p.write_text('built')
    return p


def test_a_stamped_project_is_unchanged_until_the_inputs_or_the_file_change(project):
    sim_compare.stamp(project, 'fp1')
    note = json.loads(Path(f'{project}.qudes.json').read_text())
    assert note['fingerprint'] == 'fp1' and note['size'] == len('built')
    assert sim_compare.aedt_would_change(project, 'fp1') is False
    assert sim_compare.aedt_would_change(project, 'fp2') is True
    assert sim_compare.aedt_would_change(project, None) is True
    project.write_text('built + solved')
    assert sim_compare.aedt_would_change(project, 'fp1') is True


def test_no_or_a_damaged_sidecar_counts_as_changed(project):
    assert sim_compare.aedt_would_change(project, 'fp1') is True
    Path(f'{project}.qudes.json').write_text('{bad')
    assert sim_compare.aedt_would_change(project, 'fp1') is True
    assert sim_compare.aedt_would_change(project.parent / 'gone.aedt', 'fp1') is True


def test_stamping_needs_a_fingerprint_and_the_project_and_never_fails(project, monkeypatch):
    sim_compare.stamp(project, None)
    sim_compare.stamp(project.parent / 'gone.aedt', 'fp')
    assert not list(project.parent.glob('*.qudes.json'))

    def denied(self, *a, **k):
        raise PermissionError('read-only folder')

    monkeypatch.setattr(Path, 'write_text', denied)
    sim_compare.stamp(project, 'fp')  # no error
    monkeypatch.undo()
    assert not Path(f'{project}.qudes.json').exists()


DESIGN = {'units': 'mm', 'chips': [{'name': 'main', 'bounds': [-1, -1, 1, 1]}], 'layers': [1], 'shapes': [], 'ground': []}


@pytest.fixture
def fake_gds(monkeypatch):
    """write_gds writes the design's 'tag' so the geometry part of the fingerprint is controllable."""
    def write(design, model, path, gds_layers=False):
        Path(path).write_bytes(rec(0x06, design.get('tag', 'A').encode() * 2))

    monkeypatch.setattr(gds_export, 'write_gds', write)


def test_where_the_files_go_is_not_part_of_the_fingerprint(fake_gds):
    a = sim_compare.build_fingerprint(DESIGN, {'model': {'project_name': 'a', 'project_dir': 'C:/x', 'gds_file': 'a.gds', 'top_cell': 'T'}})
    b = sim_compare.build_fingerprint(DESIGN, {'model': {'project_name': 'b', 'project_dir': 'D:/y', 'gds_file': 'b.gds', 'top_cell': 'T'}})
    assert a == b and len(a) == 64


def test_the_geometry_and_the_shared_model_settings_are_part_of_the_fingerprint(fake_gds):
    base = {'model': {'top_cell': 'T', 'build_sim': 'q3d'}}
    fp = sim_compare.build_fingerprint(DESIGN, base)
    assert sim_compare.build_fingerprint({**DESIGN, 'tag': 'B'}, base) != fp
    assert sim_compare.build_fingerprint(DESIGN, {'model': {**base['model'], 'top_cell': 'U'}}) != fp
    assert sim_compare.build_fingerprint(DESIGN, {'model': {**base['model'], 'substrate_thickness': 430}}) != fp
    for key, value in [('ports', [{'name': 'P1'}]), ('mesh_rules', [{'name': 'R1'}]),
                       ('jj_points', [[0, 0]]), ('open_ends', [{'name': 'E1'}])]:
        assert sim_compare.build_fingerprint({**DESIGN, key: value}, base) != fp, key


def test_which_simulation_is_built_and_where_it_runs_are_not_part_of_the_fingerprint(fake_gds):
    base = {'model': {'top_cell': 'T', 'build_sim': 'q3d'}, 'eigenmode': {'modes': 2}, 'q3d': {'x': 1}}
    fp = sim_compare.build_fingerprint(DESIGN, base)
    for key, value in [('build_sim', 'eigenmode'), ('palace_sim', 'driven'), ('run_on', 'hpc'), ('simulator', 'palace'),
                       ('non_graphical', True), ('aedt_version', '2025.2')]:
        changed = {**base, 'model': {**base['model'], key: value}}
        assert sim_compare.build_fingerprint(DESIGN, changed) == fp, key
    assert sim_compare.build_fingerprint(DESIGN, {**base, 'eigenmode': {'modes': 3}}) == fp
    assert sim_compare.build_fingerprint(DESIGN, {**base, 'q3d': {'x': 2}}) == fp


def test_an_unknown_fingerprint_is_none(monkeypatch):
    def fail(*a):
        raise gds_export.GdsExportError('no layers')

    monkeypatch.setattr(gds_export, 'write_gds', fail)
    assert sim_compare.build_fingerprint(DESIGN, {'model': {}}) is None


def test_a_gds_would_change_unless_it_holds_what_export_writes_now(tmp_path, fake_gds):
    same = gds(tmp_path, 'same.gds', rec(0x06, b'AA'))
    other = gds(tmp_path, 'other.gds', rec(0x06, b'BB'))
    assert sim_compare.gds_would_change(DESIGN, {}, same) is False
    assert sim_compare.gds_would_change(DESIGN, {}, other) is True


def test_an_exported_gds_with_a_shape_on_its_own_layer_is_not_reported_as_changed(tmp_path):
    from backend.services.geometry_export import compute_ground

    chips = [{'name': 'main', 'bounds': [0.5, 0.5, 1.5, 1.5]}]
    square = [[[0.95, 1.0], [1.05, 1.0], [1.05, 1.1], [0.95, 1.1], [0.95, 1.0]]]
    shapes = [{'id': 0, 'component': 'Q', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main', 'subtract': False,
               'helper': False, 'polygons': [square], 'lines': [], 'gds': [7, 0]}]
    design = {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
              'ground': compute_ground(chips, shapes), 'components': [{'name': 'Q'}]}
    path = tmp_path / 'export.gds'
    gds_export.write_gds(design, {}, path, gds_layers=True)  # what the Export GDS button writes
    assert sim_compare.gds_would_change(design, {}, path) is False
