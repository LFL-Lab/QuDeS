"""Junction circuits from a Design-tab build (services/jj_design_import.py, called by geometry_export.export_design)
and how the Simulate page keeps them over a reload (design_loader._merge_circuits).

A JunctionCircuit component (the Design tab's, written by another part of the app: faked here as the exported
component dict) becomes a simulated circuit; so does a junction connection (what layout/metal_junction.py drew, as it
keeps it in the design's metadata: faked here): its leads as wires, its junction a sheet as long as the junction drawn
and as wide as the leads, where it was drawn.
"""
import json

import pytest

from backend.services import design_loader as dl
from backend.services import geometry_export, jj_design_import as imp, junctions as jj
from backend.services.geometry_export import compute_ground
from backend.tests.unit import jj_sizes as sz


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _design(components):
    shapes = [{'id': 0, 'component': 'Q', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': False, 'helper': False, 'polygons': [_sq(-0.15, -0.02, 0.0, 0.02)], 'lines': []},
              {'id': 1, 'component': 'Q', 'element': 'pocket', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': True, 'helper': False, 'polygons': [_sq(-0.2, -0.05, 0.03, 0.05)], 'lines': []}]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'variables': {'jjx': '0.1mm'}, 'components': components}


CIRCUIT = {'name': 'SQ_A', 'class_name': 'JunctionCircuit',
           'options': {'template': 'squid', 'settings': {**sz.squid(), 'loop_length': '10', 'lead_width': '1.5um'}, 'spec': None,
                       'jj_layer': '11', 'device_layer': '12', 'layer': '1', 'pos_x': '0.015mm', 'pos_y': '0mm',
                       'orientation': '0', 'chip': 'main'}}
# a junction connection c1 between two pins 40 um apart along y (x = 0.1 mm): the junction drawn 8 um long along that line
# and 6 um across, 2 um above the middle; a lead 1.5 um wide from each pin to it
JJ_COMP = {'name': 'c1_jj', 'class_name': 'jj_manhattan', 'options': {}}
RECORDS = {'c1_jj': {'connection': 'c1', 'class': 'jj_manhattan', 'x': 0.1, 'y': 0.202, 'angle': 90.0, 'length': 0.008,
                     'width': 0.006, 'layer': 1, 'chip': 'main'}}
LEADS = {'c1': {'owner': 'c1_jj', 'paths': [[[0.1, 0.18], [0.1, 0.199]], [[0.1, 0.22], [0.1, 0.205]]], 'width': 0.0015}}


@pytest.mark.parametrize('option', ['settings', 'spec'])
def test_a_circuit_option_that_is_not_an_object_is_a_note_not_an_exception(option):
    bad = {**CIRCUIT, 'options': {**CIRCUIT['options'], option: '[1]' if option == 'settings' else '"x"'}}
    circuits, notes = imp.from_components(_design([bad]))
    assert circuits == [] and len(notes) == 1 and 'SQ_A' in notes[0]


def test_a_junction_circuit_component_is_a_simulated_circuit():
    """JunctionCircuit: its template and settings (um; '1.5um' read as 1.5; the cut-out's points kept), placed at its position, simulate on, source
    'design', id 'design:<name>'; its junctions are named after the component."""
    (c,), notes = imp.from_components(_design([CIRCUIT]))
    assert notes == []
    assert (c['id'], c['name'], c['template'], c['source'], c['simulate']) == ('design:SQ_A', 'SQ_A', 'squid', 'design', True)
    assert c['settings']['lead_width'] == 1.5 and c['settings']['loop_length'] == 10.0 and c['settings']['cutout'] == sz.RING
    assert c['at'] == [0.015, 0.0] and c['angle'] == 0 and c['layer'] == 1
    assert c['component'] == 'SQ_A' and c['component_class'] == 'JunctionCircuit'
    assert [j['name'] for j in c['junctions']] == ['SQ_A_jj_a', 'SQ_A_jj_b']
    # laid out: two sheets, at the same place as a SQUID drawn there
    lay = jj.layout({**_design([]), 'jj_circuits': [c]})
    assert len(lay['junctions']) == 2 and lay['junctions'][0]['polygon'].bounds[0] == pytest.approx(0.01415)


def test_a_junction_connection_is_a_lumped_junction_where_it_was_drawn():
    """The leads as wires of their width; the junction on a wire as long as the junction drawn, along its line, as wide as
    the leads: its sheet. Simulated, source 'design', named after the connection."""
    (c,), notes = imp.from_components(_design([JJ_COMP]), records=RECORDS, leads=LEADS)
    assert notes == []
    assert (c['id'], c['name'], c['template'], c['source'], c['simulate']) == ('design:c1_jj', 'c1', 'custom', 'design', True)
    assert (c['component'], c['component_class']) == ('c1_jj', 'jj_manhattan')
    wires = {w['id']: w for w in c['spec']['wires']}
    assert wires['lead1']['width'] == 1.5 and wires['lead1']['points'] == [[100.0, 180.0], [100.0, 199.0]]
    assert wires['bridge1']['points'] == [[100.0, 198.0], [100.0, 206.0]] and wires['bridge1']['width'] == 1.5
    assert [(j['name'], j['width_um'], j['length_um']) for j in c['junctions']] == [('c1_jj', 1.5, 8.0)]
    # laid out: the sheet is the junction's box, 1.5 um x 8 um, centered where it was drawn
    lay = jj.layout({**_design([]), 'jj_circuits': [c]})
    (sheet,) = lay['junctions']
    assert sheet['polygon'].bounds == pytest.approx((0.09925, 0.198, 0.10075, 0.206))


def test_a_junction_connection_without_leads_is_as_wide_as_the_junction_drawn():
    (c,), _ = imp.from_components(_design([JJ_COMP]), records=RECORDS, leads={})
    assert [w['id'] for w in c['spec']['wires']] == ['bridge1']
    assert [(j['width_um'], j['length_um']) for j in c['junctions']] == [(6.0, 8.0)]
    # a record of a component that is not in the design (a stale one) is left out
    assert imp.from_components(_design([]), records=RECORDS, leads=LEADS) == ([], [])


def test_a_connection_with_two_junctions_and_no_leads_keeps_both_at_their_drawn_width():
    """Each junction's own wire must not count as a lead: the second junction is as wide as drawn, not 0."""
    second = {'name': 'c1_jj2', 'class_name': 'jj_manhattan', 'options': {}}
    records = {**RECORDS, 'c1_jj2': {**RECORDS['c1_jj'], 'y': 0.215, 'width': 0.004}}
    (c,), notes = imp.from_components(_design([JJ_COMP, second]), records=records, leads={})
    assert notes == []
    assert [w['id'] for w in c['spec']['wires']] == ['bridge1', 'bridge2']
    assert [(j['width_um'], j['length_um']) for j in c['junctions']] == [(6.0, 8.0), (4.0, 8.0)]


def test_bad_components_are_noted_not_fatal_and_others_are_ignored():
    bad = {'name': 'SQ_B', 'class_name': 'JunctionCircuit', 'options': {'template': 'squid', 'settings': {'nope': 1}}}
    empty = {'name': 'SQ_C', 'class_name': 'JunctionCircuit', 'options': {'template': 'single', 'settings': {}}}
    other = {'name': 'Q1', 'class_name': 'TransmonPocket', 'options': {}}
    circuits, notes = imp.from_components(_design([bad, other, empty, CIRCUIT]))
    assert [c['name'] for c in circuits] == ['SQ_A']
    assert len(notes) == 2 and 'nope' in notes[0]
    assert notes[1].startswith('SQ_C: ') and 'Set these first: metal_gap, junction_offset' in notes[1]  # its sizes not set


def test_export_design_adds_the_circuits_through_the_designs_own_parser():
    """export_design's hook: the QDesign's parse_value reads the options (here a stand-in for it)."""
    class FakeDesign:
        def parse_value(self, v):
            return imp.simple_parser('mm', {'jjx': '0.1mm'})(v)

    class WithConnections(FakeDesign):
        metadata = {'qudes_junctions': RECORDS, 'qudes_junction_leads': LEADS}

    out = _design([CIRCUIT, JJ_COMP])
    geometry_export._add_junction_circuits(out, WithConnections())
    assert [c['id'] for c in out['jj_circuits']] == ['design:SQ_A', 'design:c1_jj']
    assert 'jj_circuit_notes' not in out
    plain = _design([])
    geometry_export._add_junction_circuits(plain, FakeDesign())
    assert 'jj_circuits' not in plain


# --- reload: the Design tab's circuits refresh, the user's toggles and drawn circuits stay ----------------------

@pytest.fixture
def loaded(tmp_path, monkeypatch):
    monkeypatch.setattr(dl, '_CACHE_PATH', tmp_path / 'cache' / 'current.json')
    monkeypatch.setattr(dl, '_current', None)
    monkeypatch.setattr(dl, '_undo', [])
    monkeypatch.setattr(dl, '_redo', [])
    base = _design([CIRCUIT, JJ_COMP])
    base['jj_circuits'], _ = imp.from_components(base, records=RECORDS, leads=LEADS)
    box = {'design': base}

    def run(path, timeout_s=0):
        return {'ok': True, 'script_path': str(path), 'log': '', 'design': json.loads(json.dumps(box['design'])),
                'warning': None, 'loaded_at': 0.0}

    monkeypatch.setattr(dl, 'run_script', run)
    script = tmp_path / 'chip.py'
    script.write_text('# design\n', encoding='utf-8')
    box['script'] = script
    dl.load(str(script))
    return box


def test_drawn_and_design_circuits_survive_a_rebuild(loaded):
    """The user turns the circuit off and keeps the connection's junction on, and draws a circuit; the design is rebuilt
    with the circuit's settings changed: the design's circuits come from the new build, each with the user's toggle, and
    the drawn circuit is kept."""
    d = dl.current()['design']
    circuits = [{**c, 'simulate': c['id'] == 'design:c1_jj'} for c in d['jj_circuits']]
    circuits.append({'id': 'c1', 'name': 'SQ9', 'template': 'squid', 'settings': sz.squid(), 'at': [0.015, 0.0], 'angle': 0})
    out = dl.set_junctions({'wires': [], 'points': [], 'circuits': circuits})
    assert [(c['id'], c['simulate']) for c in out['design']['jj_circuits']] == [
        ('design:SQ_A', False), ('design:c1_jj', True), ('c1', True)]
    assert 'jj_preview' in out['design'] and set(out['design']['jj_preview']['circuits']) == {'design:SQ_A', 'design:c1_jj', 'c1'}

    rebuilt = _design([{**CIRCUIT, 'options': {**CIRCUIT['options'], 'settings': {**sz.squid(), 'lead_width': '1.25'}}}, JJ_COMP])
    rebuilt['jj_circuits'], _ = imp.from_components(rebuilt, records=RECORDS, leads=LEADS)
    loaded['design'] = rebuilt
    again = dl.load(str(loaded['script']))
    cs = {c['id']: c for c in again['design']['jj_circuits']}
    assert list(cs) == ['design:SQ_A', 'design:c1_jj', 'c1']
    assert cs['design:SQ_A']['simulate'] is False and cs['design:SQ_A']['settings']['lead_width'] == 1.25
    assert cs['design:c1_jj']['simulate'] is True
    assert cs['c1']['source'] == 'drawn'
    assert 'junction circuit' in again['notice']


def test_set_junctions_without_circuits_keeps_them_and_the_fit_endpoint_places_one(loaded):
    d = dl.current()['design']
    out = dl.set_junctions({'wires': [], 'points': []})
    assert [c['id'] for c in out['design']['jj_circuits']] == [c['id'] for c in d['jj_circuits']]
    f = dl.fit_circuit('squid', [0.004, 0.0], 0, sz.SQUID)
    assert f['at'] == pytest.approx([0.015, 0.0], abs=1e-9)
    with pytest.raises(jj.JunctionError, match='Set these first'):
        dl.fit_circuit('squid', [0.004, 0.0], 0, {})
    with pytest.raises(jj.JunctionError):
        dl.set_junctions({'wires': [], 'points': [], 'circuits': d['jj_circuits'] + [{'id': 'x', 'name': 'SQ_A', 'template': 'squid'}]})
