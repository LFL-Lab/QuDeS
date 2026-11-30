"""Fine meshing of port objects = mesh rules of kind 'port' (services/port_mesh.py).

Port objects are the SHEETS in the Ansys model: drawn lumped ports, wave ports and
junctions (their sheet - both arms of a SQUID - as lumped port or RLC boundary).
Select them in Port mode, press Fine mesh: one rule per object

  {kind:'port', shapes:[[type, id]], length_um, length_edited, feature_um, label,
   local, left_um, right_um, above_um, below_um, window_preview}

(type 'port' = ports[].id, 'jj' = jj_points[].id). This is the only place a port or
junction sheet gets a length mesh; no rule = AEDT meshes it itself. Defaults:
half the integration line (a junction: its smaller side / 2). Wave ports can limit
the mesh to a window around the CPW (local, with margins).
"""
import pytest
import test_ports as tp

from backend.services import junctions, mesh_rules, port_mesh, ports as ports_mod


def _design():
    d = tp._design()
    wave_prop = ports_mod.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]])
    edge_prop = ports_mod.propose(d, 'edge', [[0.05, -0.05], [0.05, 0.05]])
    ports = ports_mod.normalize([{**wave_prop, 'id': 'p1', 'name': 'W1'}, {**edge_prop, 'id': 'p2', 'name': 'L1'}], d)
    wires, points = junctions.normalize(
        {'wires': [{'id': 'w1', 'name': 'wire1', 'layer': 1, 'width_um': 3.0, 'points': [[0.0, 0.05], [0.0, 0.2]]}],
         'points': [{'id': 'j1', 'name': 'JJ1', 'wire': 'w1', 'pos': [0.0, 0.1], 'length_um': 6.0}]}, d)
    return {**d, 'ports': ports, 'jj_wires': wires, 'jj_points': points}


def _rule(**kw):
    base = {'kind': 'port', 'id': 'm1', 'name': 'mesh1', 'shapes': [['port', 'p1']], 'length_um': 3.0}
    return {**base, **kw}


# ---------------------------------------------------------------- the objects


def test_objects_lists_ports_and_junctions_with_their_default_lengths():
    objs = port_mesh.objects(_design())
    assert set(objs) == {('port', 'p1'), ('port', 'p2'), ('jj', 'j1')}
    assert objs[('port', 'p1')]['kind'] == 'wave' and objs[('port', 'p1')]['name'] == 'W1'
    assert objs[('port', 'p2')]['kind'] == 'lumped'
    assert objs[('jj', 'j1')]['kind'] == 'junction'
    # Wave port on the CPW: integration line across one 6 um gap -> 3 um; the pad-edge port reaches 20 um -> 10 um.
    assert objs[('port', 'p1')]['auto_um'] == pytest.approx(3.0)
    assert objs[('port', 'p2')]['auto_um'] == pytest.approx(10.0)
    assert objs[('port', 'p2')]['feature_um'] == pytest.approx(20.0, abs=1e-3)
    # A junction sheet: its smaller side / 2 (gap 6 um, wire 3 um wide -> 1.5 um).
    assert objs[('jj', 'j1')]['auto_um'] == pytest.approx(1.5) and objs[('jj', 'j1')]['feature_um'] == pytest.approx(3.0)


# ---------------------------------------------------------------- proposing


def test_propose_makes_one_sized_rule_per_object():
    rules = port_mesh.propose(_design(), [['port', 'p1'], ['port', 'p2'], ['jj', 'j1']])
    assert [r['shapes'] for r in rules] == [[['port', 'p1']], [['port', 'p2']], [['jj', 'j1']]]
    assert [r['length_um'] for r in rules] == pytest.approx([3.0, 10.0, 1.5])
    assert [r['label'] for r in rules] == ['wave port: W1', 'lumped port: L1', 'junction: JJ1']
    assert all(r['kind'] == 'port' and r['length_edited'] is False and r['local'] for r in rules)


def test_propose_accepts_dicts_ignores_duplicates_and_unknown_objects():
    rules = port_mesh.propose(_design(), [{'type': 'port', 'id': 'p2'}, ['port', 'p2'], ['port', 'nope'], ['jj', 'zz']])
    assert [r['shapes'] for r in rules] == [[['port', 'p2']]]


def test_propose_nothing_is_an_error():
    with pytest.raises(mesh_rules.MeshRuleError, match='Select wave ports, lumped ports or junctions'):
        port_mesh.propose(_design(), [['port', 'gone']])


# ---------------------------------------------------------------- normalizing and previews


def test_mesh_rules_normalize_keeps_a_port_rule_with_the_common_fields():
    d = _design()
    (r,) = mesh_rules.normalize([_rule(label='wave port: W1', length_edited=True, feature_um=6)], d)
    assert r['kind'] == 'port' and r['length_um'] == 3.0 and r['length_edited'] is True
    assert r['local'] is True and (r['left_um'], r['right_um'], r['above_um'], r['below_um']) == (6.0, 6.0, 2.0, 2.0)
    # The fields every consumer of rules can rely on.
    assert r['band'] is False and r['pieces'] == [] and r['cuts'] == [] and r['band_preview'] == [] and r['pieces_preview'] == []


@pytest.mark.parametrize('bad, msg', [
    (dict(length_um=0), 'mesh length must be positive'),
    (dict(shapes=[]), 'has no objects'),
    (dict(shapes=[['cable', 'x']]), 'unknown port object type'),
    (dict(left_um=-1), 'cannot be negative'),
])
def test_normalize_rejects_bad_port_rules(bad, msg):
    with pytest.raises(mesh_rules.MeshRuleError, match=msg):
        mesh_rules.normalize([_rule(**bad)], _design())


def test_duplicate_rule_names_are_refused():
    with pytest.raises(mesh_rules.MeshRuleError, match='Two mesh rules are named'):
        mesh_rules.normalize([_rule(), _rule(id='m2', shapes=[['port', 'p2']])], _design())


def test_a_wave_port_rule_previews_its_window_around_the_cpw():
    d = _design()
    (r,) = mesh_rules.normalize([_rule()], d)
    # The CPW is 10 um trace + 2 x 6 um gaps, ground edges at +-11 um; margins 6 um -> +-17 um along the chip edge.
    assert sum(r['window_preview'], []) == pytest.approx([-0.5, 0.017, -0.5, -0.017])
    (wide,) = mesh_rules.normalize([_rule(left_um=1, right_um=20)], d)
    assert sum(wide['window_preview'], []) == pytest.approx([-0.5, 0.012, -0.5, -0.031])
    (whole,) = mesh_rules.normalize([_rule(local=False)], d)
    assert whole['window_preview'] is None  # the whole port is meshed
    (lumped,) = mesh_rules.normalize([_rule(shapes=[['port', 'p2']])], d)
    assert lumped['window_preview'] is None


# ---------------------------------------------------------------- what the builder gets


def test_ports_without_a_rule_are_not_meshed_and_mesh_fields_on_a_port_never_reach_the_builder():
    d = _design()
    built = {p['id']: p for p in port_mesh.apply_to_ports({**d, 'mesh_rules': []})}
    assert built['p1']['mesh_on'] is False and built['p1']['mesh_um'] is None
    assert built['p2']['mesh_on'] is False
    assert not any(k.startswith('mesh_') and k not in ('mesh_on', 'mesh_um') for k in built['p1'])


def test_a_rule_turns_the_port_mesh_on_with_its_length_and_the_wave_window():
    d = _design()
    rules = mesh_rules.normalize([_rule(length_um=2.5, left_um=1), _rule(id='m2', name='mesh2', shapes=[['port', 'p2']],
                                                                       length_um=7)], d)
    built = {p['id']: p for p in port_mesh.apply_to_ports({**d, 'mesh_rules': rules})}
    w, lump = built['p1'], built['p2']
    assert w['mesh_on'] is True and w['mesh_um'] == 2.5 and w['mesh_local'] is True and w['mesh_left_um'] == 1
    assert sum(w['mesh_window'], []) == pytest.approx([-0.5, 0.012, -0.5, -0.017])
    assert lump['mesh_on'] is True and lump['mesh_um'] == 7.0 and 'mesh_window' not in lump


def test_a_wave_rule_with_the_window_off_meshes_the_whole_port():
    d = _design()
    rules = mesh_rules.normalize([_rule(local=False)], d)
    (w, _) = port_mesh.apply_to_ports({**d, 'mesh_rules': rules})
    assert w['mesh_on'] is True and w['mesh_local'] is False and w['mesh_window'] is None


# ---------------------------------------------------------------- keeping rules in step


def test_prune_drops_rules_of_objects_that_are_gone():
    d = _design()
    rules = mesh_rules.normalize([_rule(), _rule(id='m2', name='mesh2', shapes=[['jj', 'j1']])], d)
    gone = {**d, 'ports': [p for p in d['ports'] if p['id'] != 'p1']}
    assert [r['shapes'] for r in port_mesh.prune(gone, rules)] == [[['jj', 'j1']]]
    nojj = {**d, 'jj_points': []}
    assert [r['shapes'] for r in port_mesh.prune(nojj, rules)] == [[['port', 'p1']]]


def test_prune_keeps_a_rule_with_what_is_left_and_leaves_real_shape_rules_alone():
    d = _design()
    rule = {**mesh_rules.normalize([_rule()], d)[0], 'shapes': [['port', 'p1'], ['port', 'p2']]}
    gone = {**d, 'ports': [p for p in d['ports'] if p['id'] != 'p1']}
    (kept,) = port_mesh.prune(gone, [rule])
    assert kept['shapes'] == [['port', 'p2']]
    metal = {'kind': 'metal', 'shapes': [['Q1', 'pad']], 'length_um': 4}
    assert port_mesh.prune(gone, [metal]) == [metal]  # real shapes: not this module's business


def test_prune_drops_rules_of_removed_open_ends_and_wires():
    d = _design()
    gap = {'kind': 'gap', 'shapes': [['open end', 'open1']], 'length_um': 3}
    wire = {'kind': 'metal', 'shapes': [['jj', 'wire1']], 'length_um': 3}
    assert port_mesh.prune(d, [gap]) == []  # the open end was removed
    assert port_mesh.prune({**d, 'jj_wires': []}, [wire]) == []
    assert port_mesh.prune(d, [wire]) == [wire]
