"""All fine meshing is a Fine mesh rule: how the pieces are wired together.

Rules (design['mesh_rules']) name what they mesh:
  - real shapes by (component, element);
  - an open end's gap and a drawn junction wire's metal by their VIRTUAL shapes
    ('open end', open end name) / ('jj', wire name)           (virtual_shapes.py);
  - ports and junction sheets by ('port', port id) / ('jj', point id)   (port_mesh.py).

This file pins down what design_loader / gds_export / the builder do with them
(the units themselves are in test_virtual_shapes.py and test_port_mesh.py):

  payload      design_loader.current() sends `virtual_shapes` for the design and, with a
               region set, for full_design; none when there are no open ends and no wires.
  pruning      set_ports / set_junctions / set_open_ends drop the rules whose object is gone.
  renaming     a junction wire renamed in the junction table (same id) keeps its rule, now
               naming the new wire name.
  reload       re-running the script keeps the rules whose objects still exist (_reapply_edits).
  proposing    propose_mesh_rule(ids, objects): objects = port objects (Port mode); ids may be
               virtual shapes (Gap / Metal mode).
  for_build    the ports carry mesh_on / mesh_um / window from their rules.
  GDS          open-end gap rule -> summary mesh_gaps (cutout minus the metal in it); wire metal
               rule -> mesh_regions / mesh_bands (like other metal); junction port rule ->
               summary junctions[*]['mesh_um'] ('as' still reported).
  builder      a wave port and a lumped port are meshed in AEDT from their rules only.
"""
import json

import pytest
import test_ansys_build_ports as bp
import test_port_mesh as pm
from fake_aedt import FakeApp, default_model, make_builder
from shapely.geometry import box

from backend.services import design_loader as dl
from backend.services import gds_export, mesh_rules, open_ends, port_mesh
from backend.services import virtual_shapes as vs
from backend.services.geometry_export import geom_from_polygons


def _design(rules=()):
    """Wave port p1 on the CPW end, lumped port p2 on the pad, junction j1 on wire 'wire1', open end 'open1'
    at the CPW end - and the given rules."""
    d = pm._design()
    prop = open_ends.propose(d, [[-0.5, -0.005], [-0.5, 0.005]])
    d = {**d, 'open_ends': open_ends.normalize([{**prop, 'name': 'open1', 'id': 'o1'}], d)}
    return {**d, 'mesh_rules': mesh_rules.normalize(list(rules), d)}


WAVE = {'id': 'm1', 'name': 'rw', 'kind': 'port', 'shapes': [['port', 'p1']], 'length_um': 3}
LUMPED = {'id': 'm2', 'name': 'rl', 'kind': 'port', 'shapes': [['port', 'p2']], 'length_um': 7}
SHEET = {'id': 'm3', 'name': 'rj', 'kind': 'port', 'shapes': [['jj', 'j1']], 'length_um': 1.5}
WIRE = {'id': 'm4', 'name': 'rwire', 'shapes': [['jj', 'wire1']], 'length_um': 2, 'band': False}
GAP = {'id': 'm5', 'name': 'rgap', 'kind': 'gap', 'shapes': [['open end', 'open1']], 'length_um': 2}
PAD = {'id': 'm6', 'name': 'rpad', 'shapes': [['lp', 'pad']], 'length_um': 4}
ALL = (WAVE, LUMPED, SHEET, WIRE, GAP, PAD)


@pytest.fixture
def state(tmp_path, monkeypatch):
    monkeypatch.setattr(dl, '_CACHE_PATH', tmp_path / 'current.json')
    monkeypatch.setattr(dl, '_current', None)
    monkeypatch.setattr(dl, '_undo', [])
    monkeypatch.setattr(dl, '_redo', [])
    return tmp_path


def _hold(design):
    dl._current = {'ok': True, 'script_path': 'chip.py', 'log': '', 'design': design}


@pytest.fixture
def loaded(state):
    _hold(_design(ALL))
    return state


# ---------------------------------------------------------------- the payload


def test_the_payload_carries_the_virtual_shapes(loaded):
    cur = dl.current()
    assert [(s['component'], s['element']) for s in cur['design']['virtual_shapes']] == [('open end', 'open1'),
                                                                                         ('jj', 'wire1')]
    assert 'full_design' not in cur


def test_with_a_region_both_the_design_and_the_full_design_carry_them(loaded):
    res = dl.set_region({'method': 'cut', 'rect': [-0.5, -0.5, 0.2, 0.5]})
    for key in ('design', 'full_design'):
        assert [s['element'] for s in res[key]['virtual_shapes']] == ['open1', 'wire1']


def test_no_open_ends_and_no_wires_means_no_virtual_shapes_key(state):
    _hold(pm._design())
    d = dl.current()['design']
    d['jj_wires'], d['jj_points'] = [], []
    _hold({k: v for k, v in d.items() if k not in ('jj_preview', 'virtual_shapes')})
    assert 'virtual_shapes' not in dl.current()['design']


# ---------------------------------------------------------------- pruning on edits


def test_removing_a_port_drops_its_rule_only(loaded):
    left = [p for p in dl.current()['design']['ports'] if p['id'] != 'p1']
    res = dl.set_ports(left)
    assert [r['name'] for r in res['design']['mesh_rules']] == ['rl', 'rj', 'rwire', 'rgap', 'rpad']


def test_removing_a_junction_drops_its_sheet_rule_and_its_wire_rule_with_the_wire(loaded):
    d = dl.current()['design']
    res = dl.set_junctions({'wires': d['jj_wires'], 'points': []})  # the wire stays, the junction goes
    assert [r['name'] for r in res['design']['mesh_rules']] == ['rw', 'rl', 'rwire', 'rgap', 'rpad']
    res = dl.set_junctions({'wires': [], 'points': []})
    assert [r['name'] for r in res['design']['mesh_rules']] == ['rw', 'rl', 'rgap', 'rpad']


def test_removing_the_open_ends_drops_the_gap_rule(loaded):
    res = dl.set_open_ends([])
    assert [r['name'] for r in res['design']['mesh_rules']] == ['rw', 'rl', 'rj', 'rwire', 'rpad']


def test_undo_brings_the_pruned_rules_back(loaded):
    dl.set_open_ends([])
    res = dl.undo()
    assert 'rgap' in [r['name'] for r in res['design']['mesh_rules']]


def test_renaming_a_wire_keeps_its_rule_pointing_at_the_new_name(loaded):
    d = dl.current()['design']
    wires = [{**w, 'name': 'renamed'} for w in d['jj_wires']]  # same id
    res = dl.set_junctions({'wires': wires, 'points': d['jj_points']})
    rules = {r['name']: r['shapes'] for r in res['design']['mesh_rules']}
    assert rules['rwire'] == [['jj', 'renamed']]
    assert rules['rj'] == [['jj', 'j1']]  # the junction sheet (by point id) is not affected
    assert [s['element'] for s in res['design']['virtual_shapes']] == ['open1', 'renamed']


def test_a_new_wire_id_is_a_different_wire_so_the_old_rule_goes(loaded):
    d = dl.current()['design']
    wires = [{**w, 'id': 'w9', 'name': 'other'} for w in d['jj_wires']]
    points = [{**p, 'wire': 'w9'} for p in d['jj_points']]
    res = dl.set_junctions({'wires': wires, 'points': points})
    assert 'rwire' not in [r['name'] for r in res['design']['mesh_rules']]


# ---------------------------------------------------------------- reloading the script


def test_a_reload_keeps_the_rules_whose_objects_still_exist_and_drops_the_others(state, monkeypatch):
    """The old design's rules also name things that are gone (a port id, an open end, a wire, a shape):
    those drop on re-running the script; the rest stay (ports and junction points are carried over)."""
    stale = [{'id': 's1', 'name': 'sp', 'kind': 'port', 'shapes': [['port', 'zz']], 'length_um': 2},
             {'id': 's2', 'name': 'sj', 'kind': 'port', 'shapes': [['jj', 'zz']], 'length_um': 2},
             {'id': 's3', 'name': 'so', 'kind': 'gap', 'shapes': [['open end', 'gone']], 'length_um': 2},
             {'id': 's4', 'name': 'sw', 'shapes': [['jj', 'ghost']], 'length_um': 2},
             {'id': 's5', 'name': 'ss', 'shapes': [['lp', 'nothing']], 'length_um': 2}]
    old = _design(ALL)
    # The stale rules cannot pass normalize against `old`, so they are added as stored data (a saved cache).
    raw = old['mesh_rules'] + [{**r, 'band': False, 'pieces': [], 'cuts': [], 'overrides': []} for r in stale]
    old = {**old, 'mesh_rules': raw}
    fresh = pm.tp._design()  # what the script gives again: no ports, wires, open ends, rules
    script = state / 'chip.py'
    script.write_text('# design\n', encoding='utf-8')
    monkeypatch.setattr(dl, 'run_script', lambda path, timeout_s=0: {
        'ok': True, 'script_path': str(path), 'log': '', 'design': json.loads(json.dumps(fresh)), 'loaded_at': 0.0})
    monkeypatch.setattr(dl, '_save_cache', lambda: None)
    dl._current = {'ok': True, 'script_path': str(script.resolve()), 'log': '', 'design': old}
    res = dl.load(str(script))
    d = res['design']
    assert [p['id'] for p in d['ports']] == ['p1', 'p2'] and [p['id'] for p in d['jj_points']] == ['j1']
    assert [o['name'] for o in d['open_ends']] == ['open1']
    assert [r['name'] for r in d['mesh_rules']] == ['rw', 'rl', 'rj', 'rwire', 'rgap', 'rpad']
    assert '6 fine-mesh rule(s)' in res['notice']


# ---------------------------------------------------------------- proposing


def test_propose_for_port_objects(loaded):
    rules = dl.propose_mesh_rule([], [['port', 'p2'], ['jj', 'j1']])
    assert [(r['kind'], r['shapes']) for r in rules] == [('port', [['port', 'p2']]), ('port', [['jj', 'j1']])]
    assert rules[0]['length_um'] == pytest.approx(10.0) and rules[1]['length_um'] == pytest.approx(1.5)


def test_propose_for_virtual_shapes_by_id(loaded):
    gap, wire = dl.current()['design']['virtual_shapes']
    (g,) = dl.propose_mesh_rule([gap['id']])
    assert g['kind'] == 'gap' and g['shapes'] == [['open end', 'open1']]
    (w,) = dl.propose_mesh_rule([wire['id']])
    assert w['kind'] == 'metal' and [list(k) for k in w['shapes']] == [['jj', 'wire1']]


def test_objects_win_over_shape_ids_and_unknown_objects_are_an_error(loaded):
    (r,) = dl.propose_mesh_rule([0], [['port', 'p1']])
    assert r['kind'] == 'port'
    with pytest.raises(mesh_rules.MeshRuleError):
        dl.propose_mesh_rule([], [['port', 'nope']])


def test_set_mesh_rules_round_trips_a_port_rule(loaded):
    (prop,) = dl.propose_mesh_rule([], [['port', 'p1']])
    res = dl.set_mesh_rules([{**prop, 'id': 'a', 'name': 'only', 'length_um': 2.5, 'length_edited': True, 'left_um': 3}])
    (r,) = res['design']['mesh_rules']
    assert (r['kind'], r['length_um'], r['length_edited'], r['left_um']) == ('port', 2.5, True, 3.0)
    assert r['window_preview'] is not None  # a wave port rule previews its CPW window


# ---------------------------------------------------------------- what the builder is given


def test_for_build_ports_carry_the_mesh_fields_of_their_rules(loaded):
    built = {p['id']: p for p in dl.for_build(dl.current()['design'])['ports']}
    w, lump = built['p1'], built['p2']
    assert w['mesh_on'] is True and w['mesh_um'] == 3.0 and w['mesh_local'] is True and w['mesh_window']
    assert lump['mesh_on'] is True and lump['mesh_um'] == 7.0


def test_for_build_without_rules_switches_every_port_mesh_off(state):
    _hold(_design())
    built = dl.for_build(dl.current()['design'])['ports']
    assert [(p['mesh_on'], p['mesh_um']) for p in built] == [(False, None), (False, None)]
    plain = {'units': 'mm'}
    assert dl.for_build(plain) is plain  # no ports: as is


# ---------------------------------------------------------------- GDS


def test_an_open_end_gap_rule_meshes_the_cutout_minus_the_metal_in_it():
    d = _design([GAP])
    # A bit of metal pokes into the 6 x 22 um cutout (4 x 6 um of it).
    stub = {'id': 90, 'component': 'x', 'element': 'stub', 'kind': 'poly', 'layer': 1, 'chip': 'main',
            'subtract': False, 'helper': False, 'polygons': [[[[-0.504, -0.003], [-0.5, -0.003], [-0.5, 0.003],
                                                              [-0.504, 0.003], [-0.504, -0.003]]]], 'lines': []}
    d = {**d, 'shapes': d['shapes'] + [stub]}
    _, sm = gds_export.build_library(d, {})
    (gap,) = sm['mesh_gaps'][1]
    assert gap['rule'] == 'rgap' and gap['mesh_um'] == 2.0
    (cut,) = [s for s in vs.build(d) if s['virtual'] == 'open_end']
    cutout_um2 = geom_from_polygons(cut['polygons']).area * 1e6
    assert cutout_um2 == pytest.approx(132)
    assert gap['polygon'].area == pytest.approx(cutout_um2 - 4 * 6, rel=1e-6)
    assert gap['polygon'].intersection(box(-504, -3, -500, 3)).area < 1e-6  # nothing on the metal
    # No rule: nothing is meshed there.
    _, none = gds_export.build_library({**d, 'mesh_rules': []}, {})
    assert none['mesh_gaps'] == {}


def test_a_wire_metal_rule_gives_strips_cut_off_the_plane_like_other_metal():
    """In this design the wire joins the pad to the ground plane, so all of it is part of the ground body:
    each lead (the junction gap splits the wire) is cut off the plane as a metal strip named after the
    rule, at the rule's length (an imprint region on a signal body is covered in test_junction_wires.py)."""
    _, sm = gds_export.build_library(_design([WIRE]), {})
    assert not sm['mesh_regions']
    r1, r2 = sm['mesh_bands'][1]
    assert (r1['rule'], r2['rule']) == ('rwire r1', 'rwire r2') and r1['metal'] and r2['metal']
    assert r1['mesh_um'] == r2['mesh_um'] == 2
    assert r1['polygon'].bounds[3] < r2['polygon'].bounds[1]  # the two leads, either side of the junction gap
    # Without the rule: no mesh on the wire.
    _, none = gds_export.build_library(_design(), {})
    assert not none['mesh_regions'] and not none['mesh_bands']


def test_a_junction_port_rule_gives_the_sheet_length_and_the_as_mode_is_still_reported():
    d = _design([SHEET])
    d['jj_points'] = [{**d['jj_points'][0], 'as': 'port'}]
    _, sm = gds_export.build_library(d, {})
    (j,) = sm['junctions']
    assert j['mesh_um'] == 1.5 and j['as'] == 'port' and j['key'] == 'jj/JJ1'
    assert not sm['mesh_regions'] and not sm['mesh_bands']  # the sheet rule meshes no metal
    _, none = gds_export.build_library(_design(), {})
    assert none['junctions'][0]['mesh_um'] is None and 'as' in none['junctions'][0]


def test_ports_rules_do_not_touch_the_gds_bodies():
    _, sm = gds_export.build_library(_design([WAVE, LUMPED]), {})
    assert [b['mesh_um'] for b in sm['bodies'][1]] == [None] * len(sm['bodies'][1])


# ---------------------------------------------------------------- the builder (fake AEDT)


def _built(rules):
    d = _design(rules)
    b, logs = make_builder(model=default_model())
    b.design['ports'] = port_mesh.apply_to_ports(d)
    return b, logs


def test_a_wave_port_and_a_lumped_port_are_meshed_from_their_rules():
    app = FakeApp()
    b, logs = _built([WAVE, LUMPED])
    bp._split_sheet(app, (-500, 0, 0.125))  # the CPW window face the imprint leaves
    b.add_design_ports(app, bp.GEO)
    meshes = app.world.meshes()
    assert set(meshes) == {'mesh_W1', 'mesh_L1'}
    assert float(meshes['mesh_W1']['maximum_length'][:-2]) == 3 and float(meshes['mesh_L1']['maximum_length'][:-2]) == 7
    assert meshes['mesh_L1'].args[0] == ['L1_sheet']
    inner = min(app.modeler['W1_sheet'].faces, key=lambda f: f.area)
    assert meshes['mesh_W1'].args[0] == [inner.id]  # only the window around the CPW
    assert any(line.endswith('(CPW window only)') for line in logs)


def test_ports_without_rules_get_no_mesh_in_aedt():
    app = FakeApp()
    b, _ = _built([])
    b.add_design_ports(app, bp.GEO)
    assert not app.world.find('mesh.assign_length_mesh') and not app.world.find('modeler.imprint')


def test_a_rule_on_one_port_meshes_only_that_port():
    app = FakeApp()
    b, _ = _built([LUMPED])
    b.add_design_ports(app, bp.GEO)
    assert set(app.world.meshes()) == {'mesh_L1'}
