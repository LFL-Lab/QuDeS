"""Merge-into-ground edits and drawn junction wires/points.

Fine mesh of a drawn junction is rule-based (mesh_rules.py): a 'port' rule on
('jj', point id) meshes its sheet(s) (-> gds summary junctions[*]['mesh_um']), a
'metal' rule on ('jj', wire name) its wire like other metal (-> summary
mesh_regions / mesh_bands). The junction has no mesh fields of its own."""
import pytest
from shapely.geometry import Point

from backend.services import geometry_edit, junctions, mesh_rules, region
from backend.services.gds_export import build_library
from backend.services.geometry_export import compute_ground, geom_from_polygons


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, kind='poly', subtract=False):
    return {'id': i, 'component': comp, 'element': el, 'kind': kind, 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _design():
    # A pad in a cutout; a rectangle inside the cutout touching its right
    # edge (a "rec" ground extension); a Metal junction across the
    # whole gap.
    shapes = [
        _shape(0, 'Q1', 'pad', _sq(-0.1, -0.05, 0.1, 0.05)),
        _shape(1, 'Q1', 'cut', _sq(-0.2, -0.1, 0.2, 0.1), subtract=True),
        _shape(2, 'rec1', 'rectangle', _sq(0.15, -0.1, 0.2, 0.1)),
        _shape(3, 'Q1', 'rect_jj', _sq(0.1, -0.005, 0.2, 0.005), kind='junction'),
    ]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': [{'name': 'Q1'}, {'name': 'rec1'}],
            'variables': {}}


def test_merge_into_ground_adds_shape_to_the_plane():
    d = _design()
    before = geom_from_polygons(d['ground'][0]['polygons']).area
    out, _ = geometry_edit.to_ground(d, [2])
    plane = geom_from_polygons(out['ground'][0]['polygons'])
    assert plane.area == pytest.approx(before + 0.05 * 0.2, rel=1e-6)
    assert plane.contains(Point(0.175, 0))
    # The body is ground and rec1 no longer names a conductor.
    _, summary = build_library(out, {'ground_as_metal': True})
    ground = [b for b in summary['bodies'][1] if b['is_ground']]
    assert len(ground) == 1 and 'rec1' not in ground[0]['components']
    with pytest.raises(geometry_edit.EditError):
        geometry_edit.to_ground(d, [1])  # a cutout


def test_drawn_junction_replaces_metal_junction_and_bridges_pad_to_ground():
    d, _ = geometry_edit.to_ground(_design(), [2])
    # Wire from the pad edge (x = 0.1) to the rectangle (x = 0.15), junction
    # in the middle of the 50 um gap.
    wires, points = junctions.normalize({
        'wires': [{'id': 'w1', 'points': [[0.1, 0.0], [0.15, 0.0]], 'width_um': 3}],
        'points': [{'id': 'p1', 'name': 'JJ1', 'wire': 'w1', 'pos': [0.125, 0.0003], 'length_um': 2}],
    }, d)
    assert points[0]['pos'] == [0.125, 0.0]  # snapped onto the wire
    d = {**d, 'jj_wires': wires, 'jj_points': points}
    _, summary = build_library(d, {'ground_as_metal': True, 'junction_layer': 14})
    assert summary['junction_source'] == 'drawn'
    (jj,) = summary['junctions']
    assert jj['key'] == 'jj/JJ1'
    # Integration line along the wire, across the 2 um gap (um, centered GDS coords).
    (x0, y0), (x1, y1) = jj['line_um']
    assert (x1 - x0, y1 - y0) == pytest.approx((2.0, 0.0))
    # The gap touches two bodies: the pad (via the wire) and ground (via the rectangle).
    bodies = {tuple(b['bbox_um']): b for b in summary['bodies'][1]}
    touched = [bodies[tuple(bb)] for bb in jj['bodies']]
    assert sorted(b['is_ground'] for b in touched) == [False, True]


def test_wire_validation_and_region_clip():
    d = _design()
    with pytest.raises(junctions.JunctionError):
        junctions.normalize({'wires': [{'id': 'w', 'points': [[0, 0]], 'width_um': 3}]}, d)
    with pytest.raises(junctions.JunctionError):
        junctions.normalize({'wires': [], 'points': [{'wire': 'nope'}]}, d)
    wires, points = junctions.normalize({
        'wires': [{'id': 'w1', 'points': [[-0.4, 0.3], [0.4, 0.3]], 'width_um': 3}],
        'points': [{'wire': 'w1', 'name': 'A', 'pos': [-0.3, 0.3], 'length_um': 2},
                   {'wire': 'w1', 'name': 'B', 'pos': [0.1, 0.3], 'length_um': 2}],
    }, d)
    d = {**d, 'jj_wires': wires, 'jj_points': points}
    cut = region.apply_region(d, region.normalize({'method': 'cut', 'rect': [0.0, 0.0, 0.5, 0.5],
                                                   'cuts': {'x': [0.0], 'y': [0.0]}}))
    assert [p['name'] for p in cut['jj_points']] == ['B']
    assert cut['jj_wires'][0]['points'][0][0] == pytest.approx(0.0)


def test_objects_region_keeps_ground_merged_shapes_of_other_components():
    d, _ = geometry_edit.to_ground(_design(), [2])
    out = region.apply_region(d, region.normalize({'method': 'objects', 'components': ['Q1']}))
    plane = geom_from_polygons(out['ground'][0]['polygons'])
    assert plane.contains(Point(0.175, 0))  # rec1 is still part of the plane


def test_reload_keeps_ground_merges_and_drawn_junctions(tmp_path, monkeypatch):
    from backend.services import design_loader

    script = tmp_path / 'chip.py'
    script.write_text('# design', encoding='utf-8')

    def fake_run(path, timeout_s=0):
        return {'ok': True, 'script_path': str(path), 'log': '', 'design': _design(), 'loaded_at': 0.0}

    monkeypatch.setattr(design_loader, 'run_script', fake_run)
    monkeypatch.setattr(design_loader, '_save_cache', lambda: None)
    monkeypatch.setattr(design_loader, '_current', None)
    first = design_loader.load(str(script))
    assert not first.get('notice')
    design_loader.apply_boolean('ground', [2])
    design_loader.set_junctions({'wires': [{'id': 'w1', 'points': [[0.1, 0.0], [0.15, 0.0]], 'width_um': 3}],
                                 'points': [{'id': 'p1', 'name': 'JJ1', 'wire': 'w1', 'pos': [0.125, 0.0], 'length_um': 2}]})
    again = design_loader.load(str(script))
    d = again['design']
    assert next(s for s in d['shapes'] if s['component'] == 'rec1').get('ground') is True
    assert geom_from_polygons(d['ground'][0]['polygons']).contains(Point(0.175, 0))
    assert [p['name'] for p in d['jj_points']] == ['JJ1']
    assert 'merged into ground' in again['notice'] and 'junction wire' in again['notice']
    assert not again['can_undo']


def test_q3d_leaves_drawn_wires_out_but_keeps_the_junction_hints():
    d, _ = geometry_edit.to_ground(_design(), [2])
    wires, points = junctions.normalize({
        'wires': [{'id': 'w1', 'points': [[0.1, 0.0], [0.15, 0.0]], 'width_um': 3}],
        'points': [{'id': 'p1', 'name': 'JJ1', 'wire': 'w1', 'pos': [0.125, 0.0], 'length_um': 2}],
    }, d)
    with_wires = {**d, 'jj_wires': wires, 'jj_points': points}
    _, plain = build_library(d, {'ground_as_metal': True})
    _, q3d = build_library(with_wires, {'ground_as_metal': True}, jj_wires=False)
    # Same metal bodies as the design without any drawn wiring ...
    assert sorted(tuple(b['bbox_um']) for b in q3d['bodies'][1]) == sorted(tuple(b['bbox_um']) for b in plain['bodies'][1])
    # ... and the junction still knows it bridges the pad and ground (via its leads).
    (jj,) = q3d['junctions']
    bodies = {tuple(b['bbox_um']): b for b in q3d['bodies'][1]}
    assert sorted(bodies[tuple(bb)]['is_ground'] for bb in jj['bodies']) == [False, True]


def _squid_design(kind, lines_user=None):
    def sq(x0, y0, x1, y1):
        return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]

    def shape(i, el, poly, subtract=False):
        return {'id': i, 'component': 'Q', 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
                'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}

    # A pad at y 0..0.1 mm in a pocket reaching y = 0.2; the ground above.
    shapes = [shape(0, 'pad', sq(-0.05, 0.0, 0.05, 0.1)), shape(1, 'pocket', sq(-0.1, -0.1, 0.1, 0.2), True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    d = {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
         'ground': compute_ground(chips, shapes), 'components': []}
    # Wire from the pad (y = 0.09) up into the ground (y = 0.21); SQUID at y = 0.15.
    spec = {'wires': [{'id': 'w1', 'name': 'wire1', 'width_um': 3, 'points': [[0, 0.09], [0, 0.21]]}],
            'points': [{'id': 'p1', 'name': 'JJ1', 'wire': 'w1', 'pos': [0, 0.15], 'length_um': 2, 'kind': kind,
                        **({'loop_w_um': 12, 'loop_h_um': 14} if kind != 'single' else {}),
                        **({'lines_user': lines_user} if lines_user else {})}]}
    wires, points = junctions.normalize(spec, d)
    return {**d, 'jj_wires': wires, 'jj_points': points}


def test_single_junction_line_points_pad_to_ground():
    d = _squid_design('single')
    (j,) = junctions.layout(d)['junctions']
    (x0, y0), (x1, y1) = j['line']
    assert y1 > y0  # toward the ground (the wire end at y = 0.21)
    assert j['row_key'] == 'jj/JJ1' and j['kind'] == 'single'
    # Drawn the wire the other way round: still pad -> ground.
    d2 = {**d, 'jj_wires': [{**d['jj_wires'][0], 'points': [[0, 0.21], [0, 0.09]]}]}
    (j2,) = junctions.layout(d2)['junctions']
    assert j2['line'][1][1] > j2['line'][0][1]


def test_squid_two_arms_two_gaps_and_rows():
    d = _squid_design('squid_sym')
    p = d['jj_points'][0]
    assert p['loop_w_um'] == 12 and p['loop_h_um'] == 14  # as set
    lay = junctions.layout(d)
    a, b = lay['junctions']
    assert (a['name'], b['name']) == ('JJ1_a', 'JJ1_b')
    assert a['row_key'] == b['row_key'] == 'jj/JJ1'  # symmetric: one row
    # Arms 12 um apart, centered on the wire; each gap 2 um (along) x 3 um (across).
    cxs = sorted(round(j['polygon'].centroid.x * 1e3, 6) for j in (a, b))
    assert cxs == [-6.0, 6.0]
    assert a['polygon'].area == pytest.approx(0.002 * 0.003)
    # Both lines point pad -> ground (+y).
    assert all(j['line'][1][1] > j['line'][0][1] for j in (a, b))
    # The loop: metal around a hole in the middle; the gaps cut both arms.
    metal = lay['metal']['w1']
    assert not metal.contains(Point(0, 0.15))  # the loop's inside
    assert metal.contains(Point(-0.006, 0.15 - 0.0045))  # arm a below its gap
    assert not metal.contains(Point(-0.006, 0.15)) and not metal.contains(Point(0.006, 0.15))  # the gaps
    # Asymmetric: a row per junction.
    a2, b2 = junctions.layout(_squid_design('squid_asym'))['junctions']
    assert (a2['row_key'], b2['row_key']) == ('jj/JJ1/a', 'jj/JJ1/b')


def test_drawn_line_sets_the_direction_only():
    d = _squid_design('squid_sym', lines_user=[[[0, 0.2], [0, 0.1]], None])
    a, b = junctions.layout(d)['junctions']
    assert a['line'][1][1] < a['line'][0][1] and a['line_drawn']  # reversed, as drawn
    assert b['line'][1][1] > b['line'][0][1] and not b['line_drawn']  # default
    # Always the full gap, along the wire.
    assert abs(a['line'][1][1] - a['line'][0][1]) == pytest.approx(0.002)


def test_squid_too_small_is_rejected():
    d = _squid_design('squid_sym')
    with pytest.raises(junctions.JunctionError, match='wider'):
        junctions.normalize({'wires': d['jj_wires'], 'points': [{**d['jj_points'][0], 'loop_w_um': 3}]}, d)
    with pytest.raises(junctions.JunctionError, match='long'):
        junctions.normalize({'wires': d['jj_wires'], 'points': [{**d['jj_points'][0], 'loop_h_um': 5}]}, d)


def test_squid_in_the_gds_two_junction_sheets():
    _, summary = build_library(_squid_design('squid_asym'), {'ground_as_metal': True, 'junction_layer': 14})
    js = summary['junctions']
    assert [(j['key'], j['row_key']) for j in js] == [('jj/JJ1_a', 'jj/JJ1/a'), ('jj/JJ1_b', 'jj/JJ1/b')]
    # The loop joins the pad and the ground through the two junctions only.
    assert all(len(j['bodies']) == 2 for j in js)


def _rules(d, *specs):
    return {**d, 'mesh_rules': mesh_rules.normalize(list(specs), d)}


def test_junction_fine_mesh_is_a_rule_not_a_point_field():
    """A point has no mesh fields (normalize drops any given); the
    sheet's length is the 'port' rule on ('jj', point id) - proposed as the
    smaller of wire width (3 um) and gap (2 um) / 2 - and is what layout reports."""
    from backend.services import port_mesh

    d = _squid_design('single')
    (p,) = d['jj_points']
    assert not any(k.startswith('mesh') for k in p)
    _, points = junctions.normalize({'wires': d['jj_wires'], 'points': [{**p, 'mesh': True, 'mesh_jj_um': 5}]}, d)
    assert not any(k.startswith('mesh') for k in points[0])
    (rule,) = port_mesh.propose(d, [['jj', 'p1']])
    assert rule['length_um'] == 1 and not rule['length_edited'] and rule['shapes'] == [['jj', 'p1']]
    assert junctions.layout(_rules(d, {**rule, 'length_um': 0.3, 'length_edited': True}))['junctions'][0][
        'mesh_jj_um'] == 0.3
    with pytest.raises(mesh_rules.MeshRuleError, match='must be positive'):
        _rules(d, {**rule, 'length_um': -1})


@pytest.mark.parametrize('kind', ['single', 'squid_asym'])
def test_junction_fine_mesh_wire_and_sheet_in_the_gds(kind):
    from backend.services import gds_export

    d = _squid_design(kind)
    d = _rules(d, {'id': 'm1', 'name': 'sheet', 'kind': 'port', 'shapes': [['jj', 'p1']], 'length_um': 0.9,
                   'length_edited': True},
               {'id': 'm2', 'name': 'wire', 'shapes': [['jj', 'wire1']], 'length_um': 1.5, 'length_edited': True,
                'band': False})
    _, sm = gds_export.build_library(d, {'layers': []})
    assert [j['mesh_um'] for j in sm['junctions']] == [0.9] * (1 if kind == 'single' else 2)
    # The pad-side lead is imprinted on the pad; the ground-side one is cut
    # out of the plane - both at the wire rule's length, the wire as simulated (cap to cap).
    (region,) = sm['mesh_regions'][1]
    (band,) = sm['mesh_bands'][1]
    assert region['mesh_um'] == band['mesh_um'] == 1.5
    assert region['polygon'].bounds[1] == pytest.approx(88.5, abs=1e-6)  # the whole wire, incl. its square cap inside the pad (y = 0.0885 mm)
    assert band['polygon'].bounds[3] == pytest.approx(211.5, abs=1e-6)  # to the far cap, inside the plane (y = 0.2115 mm)
    # No rules: no mesh on the wire, sheets use the global length.
    _, sm = gds_export.build_library(_squid_design(kind), {'layers': []})
    assert not sm['mesh_regions'] and not sm['mesh_bands']
    assert all(j['mesh_um'] is None for j in sm['junctions'])
