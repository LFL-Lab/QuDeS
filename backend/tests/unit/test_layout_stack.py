"""Multi-chip stacks (services/layout/stack.py and the stack part of document.py).

Rules: a stack is a list of chips from the bottom up; each instance is on one chip and a connection stays on one chip; the
bottom chip's patterned face is at z = 0 and each chip above rests `gap` over the top of the one below; a flipped chip has its
patterned face down; bumps and hardstops stand on a chip and reach the one above; each chip is built alone and the results
are put together.
"""
import pytest

from backend.services.layout import document as docmod
from backend.services.layout import manager, stack
from backend.services.layout.document import LayoutDocError

from backend.tests.unit.stack_sizes import BUMP, CLEARANCE, GAP, HARDSTOP, PARTS, UBM


def _doc(**kw):
    base = {
        'tool': 'gdsfactory', 'name': 'flip',
        'stack': [{'id': 'qubit', 'size_x': 5, 'size_y': 3, 'thickness': 0.5},
                  {'id': 'carrier', 'size_x': 4, 'size_y': 2, 'thickness': 0.4, 'flipped': True, 'gap': GAP, 'dx': 0.5}],
        'instances': [{'id': 'Q1', 'component': 'x'}, {'id': 'R1', 'component': 'y', 'chip': 'carrier'},
                      {'id': 'R2', 'component': 'y', 'chip': 'carrier'}],
        'connections': [],
    }
    base.update(kw)
    return base


def test_a_design_without_a_stack_is_unchanged():
    d = docmod.normalize({'instances': [{'id': 'A', 'component': 'x'}]})
    assert 'stack' not in d and 'fixtures' not in d and 'chip' not in d['instances'][0]


def test_the_stack_is_filled_in_and_the_first_chip_is_the_design_chip():
    d = docmod.normalize(_doc())
    assert d['chip'] == {'size_x': 5.0, 'size_y': 3.0}
    q, c = d['stack']
    assert (q['material'], q['flipped'], q['gap'], q['dx']) == ('silicon', False, 0.0, 0.0)
    assert (c['flipped'], c['gap'], c['dx']) == (True, GAP, 0.5)
    assert [i['chip'] for i in d['instances']] == ['qubit', 'carrier', 'carrier']  # the bottom chip when it says nothing


@pytest.mark.parametrize('bad, text', [
    ([{'id': 'a', 'thickness': 0.5}, {'id': 'a', 'thickness': 0.5, 'gap': GAP}], 'unique'),
    ([{'id': 'a', 'size_x': 0, 'thickness': 0.5}], 'positive'),
    ([{'id': 'a', 'thickness': 0.5}, {'id': 'b', 'thickness': 0.5, 'gap': -1}], 'negative'),
    ([{'id': 'a', 'thickness': 'x'}], 'number'),
    ('nope', 'list'),
])
def test_bad_chips(bad, text):
    with pytest.raises(LayoutDocError, match=text):
        docmod.normalize(_doc(stack=bad))


def test_a_chip_has_no_built_in_thickness_or_gap():
    # every chip's thickness and every chip's gap to the one below (the bump height) are the user's: said, not filled in
    with pytest.raises(LayoutDocError, match='Chip qubit has no thickness: set it'):
        docmod.normalize(_doc(stack=[{'id': 'qubit'}, {'id': 'carrier', 'thickness': 0.4, 'gap': GAP}]))
    with pytest.raises(LayoutDocError, match='Chip carrier has no gap to the chip below it'):
        docmod.normalize(_doc(stack=[{'id': 'qubit', 'thickness': 0.5}, {'id': 'carrier', 'thickness': 0.4}]))
    # the bottom chip needs no gap
    assert docmod.normalize(_doc(stack=[{'id': 'qubit', 'thickness': 0.5}, {'id': 'carrier', 'thickness': 0.4, 'gap': GAP}]))['stack'][0]['gap'] == 0.0


def test_an_instance_must_be_on_a_chip_of_the_stack():
    with pytest.raises(LayoutDocError, match='not in the stack'):
        docmod.normalize(_doc(instances=[{'id': 'Q1', 'component': 'x', 'chip': 'ghost'}]))


def test_a_connection_stays_on_one_chip():
    conn = {'id': 'c1', 'a': {'instance': 'Q1', 'port': 'o1'}, 'b': {'instance': 'R1', 'port': 'o1'}, 'kind': 'route'}
    with pytest.raises(LayoutDocError, match='different chips'):
        docmod.normalize(_doc(connections=[conn]))
    ok = {'id': 'c1', 'a': {'instance': 'R1', 'port': 'o1'}, 'b': {'instance': 'R2', 'port': 'o1'}, 'kind': 'route'}
    assert docmod.normalize(_doc(connections=[ok]))['connections'][0]['id'] == 'c1'


def test_heights_of_a_flip_chip():
    d = docmod.normalize(_doc())
    q, c = stack.z_layout(d['stack'])
    assert (q['z_bottom'], q['z_top'], q['z_face']) == (-0.5, 0.0, 0.0)          # the qubit chip's face is up, at z = 0
    assert (c['z_bottom'], c['z_top'], c['z_face']) == pytest.approx((0.012, 0.412, 0.012))  # the carrier's face is down, one bump above


def test_heights_of_a_flip_chip_on_an_interposer():
    d = docmod.normalize(_doc(stack=[
        {'id': 'qubit', 'thickness': 0.5},
        {'id': 'interposer', 'thickness': 0.2, 'gap': GAP},
        {'id': 'carrier', 'thickness': 0.5, 'gap': 0.02, 'flipped': True},
    ]))
    _, i, c = stack.z_layout(d['stack'])
    assert (i['z_bottom'], i['z_top'], i['z_face']) == pytest.approx((0.012, 0.212, 0.212))  # face up
    assert (c['z_bottom'], c['z_face']) == pytest.approx((0.232, 0.232))


def test_a_flipped_bottom_chip_has_its_face_at_zero_too():
    z = stack.z_layout(docmod.normalize(_doc(instances=[], stack=[{'id': 'a', 'thickness': 0.5, 'flipped': True}, {'id': 'b', 'thickness': 0.4, 'gap': GAP}]))['stack'])
    assert (z[0]['z_bottom'], z[0]['z_top'], z[0]['z_face']) == (0.0, 0.5, 0.0)


def test_fixtures_stand_on_a_chip_and_reach_the_next():
    d = docmod.normalize(_doc(fixtures=[{'id': 'b1', 'x': 1, 'y': 0.5, 'shape': 'round', 'size': BUMP},
                                        {'id': 'h1', 'kind': 'hardstop', 'shape': 'square', 'size': HARDSTOP}], **PARTS))
    b, h = d['fixtures']
    assert (b['kind'], b['shape'], b['size'], b['chip']) == ('bump', 'round', BUMP, 'qubit')  # the size and shape given
    assert (h['kind'], h['shape'], h['size']) == ('hardstop', 'square', HARDSTOP)
    assert (d['bump_pads'], d['hardstop_clearance']) == ({'middle': UBM}, CLEARANCE)
    assert stack.fixture_span(d, b) == pytest.approx((0.0, GAP))


@pytest.mark.parametrize('fixture, extra, text', [
    ({'id': 'b1', 'shape': 'round'}, PARTS, 'Bump b1 has no size: set it in the Chip stack panel'),
    ({'id': 'b1', 'size': BUMP}, PARTS, 'Bump b1 has no shape: set round or square'),
    ({'id': 'h1', 'kind': 'hardstop', 'shape': 'square'}, PARTS, 'Hardstop h1 has no size'),
    ({'id': 'b1', 'shape': 'round', 'size': BUMP}, {'hardstop_clearance': CLEARANCE}, 'The bumps have no UBM square'),
    ({'id': 'h1', 'kind': 'hardstop', 'shape': 'square', 'size': HARDSTOP}, {'bump_pads': {'middle': UBM}}, 'The hardstops have no clearance'),
])
def test_a_bump_or_hardstop_has_no_built_in_size_shape_ubm_or_clearance(fixture, extra, text):
    with pytest.raises(LayoutDocError, match=text):
        docmod.normalize(_doc(fixtures=[fixture], **extra))


def test_a_clearance_of_zero_cuts_no_opening():
    d = docmod.normalize(_doc(fixtures=[{'id': 'h1', 'kind': 'hardstop', 'shape': 'square', 'size': HARDSTOP}], hardstop_clearance=0))
    assert d['hardstop_clearance'] == 0.0 and stack.hardstop_clearances(d, 'qubit') == []


@pytest.mark.parametrize('bad, text', [
    ({'id': 'f', 'kind': 'screw'}, 'kind'),
    ({'id': 'f', 'shape': 'star', 'size': BUMP}, 'shape'),
    ({'id': 'f', 'chip': 'carrier', 'shape': 'round', 'size': BUMP}, 'no chip above'),
    ({'id': 'f', 'size': -1, 'shape': 'round'}, 'positive'),
])
def test_bad_fixtures(bad, text):
    with pytest.raises(LayoutDocError, match=text):
        docmod.normalize(_doc(fixtures=[bad], **PARTS))


def test_each_chip_has_its_own_document():
    d = docmod.normalize(_doc(connections=[{'id': 'c1', 'a': {'instance': 'R1', 'port': 'o1'}, 'b': {'instance': 'R2', 'port': 'o1'}}]))
    q, c = stack.sub_doc(d, 'qubit'), stack.sub_doc(d, 'carrier')
    assert [i['id'] for i in q['instances']] == ['Q1'] and q['connections'] == [] and q['chip'] == {'size_x': 5.0, 'size_y': 3.0}
    assert [i['id'] for i in c['instances']] == ['R1', 'R2'] and [x['id'] for x in c['connections']] == ['c1']
    assert c['chip'] == {'size_x': 4.0, 'size_y': 2.0}
    assert 'stack' not in c and all('chip' not in i for i in c['instances'])


def test_building_puts_the_chips_together(monkeypatch):
    seen = []

    def fake_call(tool, op, args=None, **_):
        sub = args['doc']
        seen.append([i['id'] for i in sub['instances']])
        sx = sub['chip']['size_x']
        first = sub['instances'][0]['id']
        return {'ok': True, 'errors': {}, 'connections': [{'id': f'c_{first}', 'ok': True}],
                'instances': {i['id']: {'x': 0, 'y': 0, 'ports': []} for i in sub['instances']},
                'design': {'design_class': 'x', 'units': 'mm', 'bounds': [-sx / 2, -1, sx / 2, 1], 'layers': [1] if sx > 4 else [1, 2],
                           'chips': [{'name': 'main', 'bounds': [-sx / 2, -1, sx / 2, 1]}],
                           'shapes': [{'id': f'{first}.s', 'layer': 1, 'chip': 'main', 'polygons': []}],
                           'ground': [{'chip': 'main', 'layer': 1, 'polygons': []}], 'components': [{'id': first}], 'variables': {}}}

    monkeypatch.setattr(manager, '_call', fake_call)
    monkeypatch.setattr(manager, '_require', lambda tool: None)
    body = manager.build(_doc(fixtures=[{'id': 'b1', 'x': 1, 'shape': 'round', 'size': BUMP}], **PARTS))
    out = body['design']
    assert {k: v['chip'] for k, v in body['instances'].items()} == {'Q1': 'qubit', 'R1': 'carrier', 'R2': 'carrier'}
    assert [c['chip'] for c in body['connections']] == ['qubit', 'carrier']
    assert seen == [['Q1', 'qudes_flux_holes'], ['R1', 'R2', 'qudes_flux_holes']]  # each chip with the hidden piece that makes its ground plane
    assert [c['name'] for c in out['chips']] == ['qubit', 'carrier']
    q, c = out['chips']
    assert (q['flipped'], q['z_face'], q['material']) == (False, 0.0, 'silicon')
    assert (c['flipped'], c['offset'], c['size']) == (True, [0.5, 0.0], [4.0, 2.0])
    assert [s['chip'] for s in out['shapes'] if not s.get('fixture')] == ['qubit', 'carrier']      # retagged with the chip's id
    # the bump's shapes: its UBM square on both chips (where it stands, where it lands on the flip chip), its circle
    assert [(s['element'], s['chip']) for s in out['shapes'] if s.get('fixture')] == [('underbump', 'qubit'), ('underbump', 'carrier'), ('bump', 'qubit')]
    assert [g['chip'] for g in out['ground']] == ['qubit', 'carrier']
    assert out['layers'] == [1, 2, 71, 72]
    assert out['fixtures'][0]['z_bottom'] == 0.0 and out['fixtures'][0]['z_top'] == pytest.approx(GAP)
    assert out['bounds'] == [-2.5, -1.5, 2.5, 1.5]


def test_one_script_for_a_stack_is_refused(monkeypatch):
    monkeypatch.setattr(manager, '_require', lambda tool: None)
    with pytest.raises(manager.LayoutError, match='several chips'):
        manager.script(_doc())


def test_a_chip_named_like_a_preset_keeps_its_name():
    chips = [{'id': 'chip1', 'name': 'Carrier'}, {'id': 'chip2', 'name': 'Flip chip'}]
    assert stack.chip_label(chips, 0) == 'Level 1 · Carrier'
    assert stack.chip_label(chips, 1) == 'Level 2 · Flip chip'
    assert stack.chip_label([{'id': 'chip1', 'name': 'chip1'}], 0) == 'Level 1'
    assert stack.chip_label([{'id': 'chip1', 'name': ''}], 0) == 'Level 1'
    assert stack.chip_label([{'id': 'chip1', 'name': '  Qubit  '}], 0) == 'Level 1 · Qubit'


def test_each_chip_has_its_own_script_and_save_writes_them(monkeypatch, tmp_path):
    from backend.services.layout import files

    monkeypatch.setattr(manager, '_require', lambda tool: None)
    monkeypatch.setattr(manager, '_call', lambda tool, op, args=None, **_: f"# {','.join(i['id'] for i in args['doc']['instances'])}\n")
    texts = manager.chip_scripts(_doc())
    assert texts == {'qubit': '# Q1,qudes_flux_holes\n', 'carrier': '# R1,R2,qudes_flux_holes\n'}  # with what makes each ground plane
    saved = files.save(_doc(), texts, str(tmp_path))
    assert saved['script_path'].endswith('flip_qubit.py')                     # script_path is the first chip's script
    assert saved['stack_script'].endswith('flip.py')
    assert sorted(saved['chip_scripts']) == ['carrier', 'qubit']
    carrier = (tmp_path / 'flip_carrier.py').read_text()
    assert carrier.startswith('# R1,R2,qudes_flux_holes\n') and (tmp_path / 'flip.design.json').is_file()
    # with the stack it is part of at the end, for Simulate's cross-section (test_stack_header.py)
    assert stack.read_stack_header(carrier)['active'] == 'carrier' and stack.read_stack_header(carrier)['chips'][1]['z_top'] == 0.412
    assert files.load_document(saved['document_path'])['stack'][1]['flipped'] is True  # the stack comes back with the design


def test_bump_problems_of_bumps_without_a_ubm_size_is_empty_and_does_not_raise():
    d = docmod.normalize(_doc(fixtures=[{'id': 'b1', 'x': 1, 'y': 0.5, 'shape': 'round', 'size': BUMP}], **PARTS))
    d.pop('bump_pads')
    assert stack.bump_problems(d) == []
