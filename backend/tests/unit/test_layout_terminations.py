"""Short to ground (services/layout/terminations.py): the patch over the end gap of a trace, in its two methods.

A synthetic trace: 10 um wide (y from -5 to 5), running along x from 0 to 100, its end at x = 100 with a 6 um gap all round:
the cut is the trace grown by 6 um on every side, so it reaches x = 106 at the end and is 22 um wide across it.
"""

import pytest

from backend.services.layout import document as docmod
from backend.services.layout import terminations as tm

UM = 1e-3


def rect(x0, y0, x1, y1):
    return [[[x0 * UM, y0 * UM], [x1 * UM, y0 * UM], [x1 * UM, y1 * UM], [x0 * UM, y1 * UM], [x0 * UM, y0 * UM]]]


def shape(component, element, polygon, subtract=False, helper=False, idx=0, layer=1):
    return {'id': idx, 'component': component, 'element': element, 'kind': 'poly', 'layer': layer, 'chip': 'main',
            'subtract': subtract, 'helper': helper, 'polygons': [polygon], 'lines': []}


def design(*extra):
    return {'shapes': [shape('T', 'trace', rect(0, -5, 100, 5), idx=0),
                       shape('T', 'trace_sub', rect(-6, -11, 106, 11), subtract=True, idx=1), *extra]}


END = (100 * UM, 0.0)  # the middle of the end edge


def um(ring):
    return [[round(x / UM, 3), round(y / UM, 3)] for x, y in ring]


def test_extending_the_trace_carries_it_across_the_end_gap():
    p = tm.end_patch(design(), 'T', END, 'extend')
    assert um(p['ring']) == [[100, -5], [100, 5], [106, 5], [106, -5], [100, -5]]  # as wide as the trace, as long as the gap
    assert p['gap'] == pytest.approx(6 * UM) and p['width'] == pytest.approx(10 * UM) and p['across'] == pytest.approx(22 * UM)


def test_bringing_the_ground_up_fills_the_whole_end_gap_and_adds_no_trace():
    p = tm.end_patch(design(), 'T', END, 'ground')
    assert um(p['ring']) == [[100, -11], [100, 11], [106, 11], [106, -11], [100, -11]]  # the gap side to side


def test_the_two_methods_differ_in_what_they_add_to_the_trace():
    ext = tm.end_patch(design(), 'T', END, 'extend')
    gnd = tm.end_patch(design(), 'T', END, 'ground')
    area = lambda ring: abs(sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, ring[1:]))) / 2  # noqa: E731
    assert area(ext['ring']) == pytest.approx(10 * 6 * UM * UM)  # a bit of trace
    assert area(gnd['ring']) == pytest.approx(22 * 6 * UM * UM)  # ground the width of the whole gap


def test_the_patch_takes_the_layer_of_the_trace():
    d = design()
    d['shapes'][0]['layer'] = 3
    assert tm.end_patch(d, 'T', END, 'extend')['layer'] == 3


def test_the_hint_may_be_a_little_off_the_edge():
    p = tm.end_patch(design(), 'T', (100 * UM + 0.02, 0.01), 'extend')  # 20 um beyond and 10 um up
    assert um(p['ring'])[0] == [100, -5]


def test_it_works_at_any_angle_and_for_the_other_end():
    # the same trace turned to run along -y: its end is at (0, -100)
    turned = lambda poly: [[[-y, x] for x, y in ring] for ring in poly]  # noqa: E731
    d = {'shapes': [shape('T', 'trace', turned(rect(0, -5, 100, 5)), idx=0), shape('T', 'trace_sub', turned(rect(-6, -11, 106, 11)), subtract=True, idx=1)]}
    p = tm.end_patch(d, 'T', (0.0, 100 * UM), 'extend')
    xs = sorted({round(x / UM, 3) for x, _ in p['ring']})
    ys = sorted({round(y / UM, 3) for _, y in p['ring']})
    assert xs == [-5, 5] and ys == [100, 106]
    p = tm.end_patch(design(), 'T', (0.0, 0.0), 'extend')  # the start of the trace: the cut is there too
    assert um(p['ring'])[0][0] == 0 and min(x for x, _ in um(p['ring'])) == -6


def test_a_click_that_is_not_an_end_is_refused_with_the_reason():
    with pytest.raises(ValueError, match='No trace end found'):
        tm.end_patch(design(), 'T', (50 * UM, 100 * UM), 'extend')  # nowhere near the metal
    with pytest.raises(ValueError, match='not the end of a trace'):
        tm.end_patch(design(), 'T', (50 * UM, 5 * UM), 'extend')  # a long side edge
    with pytest.raises(ValueError, match='no gap around'):
        tm.end_patch({'shapes': [shape('T', 'trace', rect(0, -5, 100, 5))]}, 'T', END, 'extend')  # no gap at all


def test_a_component_without_metal_or_without_that_name_is_refused():
    with pytest.raises(ValueError, match='no metal'):
        tm.end_patch(design(), 'other', END, 'extend')


def test_helper_shapes_are_ignored():
    d = design(shape('T', 'jj', rect(100, -2, 104, 2), helper=True, idx=2))
    assert um(tm.end_patch(d, 'T', END, 'extend')['ring'])[2] == [106, 5]


# --- the document, the statuses, the shapes and the scripts ----------------------------------------------------------------

def doc(method='extend', tool='metal', **kw):
    return {'tool': tool, 'name': 'd', 'instances': [{'id': 'T', 'component': 'x', 'x': 0, 'y': 0}],
            'terminations': [{'id': 't1', 'instance': 'T', 'hint': [100 * UM, 0.0], 'method': method, **kw}]}


def built(**inst):
    return {'design': design(), 'instances': {'T': {'x': 0.0, 'y': 0.0, 'rotation': 0, **inst}}, 'script': "x = 1\ngui = MetalGUI(design)\n"}


def test_a_termination_is_validated_and_defaulted():
    d = docmod.normalize(doc())
    assert d['terminations'] == [{'id': 't1', 'instance': 'T', 'hint': [0.1, 0.0], 'method': 'extend'}]
    assert 'terminations' not in docmod.normalize({'instances': [{'id': 'T', 'component': 'x'}]})  # nothing written when there are none
    d = docmod.normalize({'instances': [{'id': 'T', 'component': 'x'}], 'terminations': [{'instance': 'T', 'hint': [0, 0]}]})
    assert d['terminations'][0]['id'] == 't1' and d['terminations'][0]['method'] == 'extend'


@pytest.mark.parametrize('bad, message', [
    ({'instance': 'nope', 'hint': [0, 0]}, 'unknown instance'),
    ({'instance': 'T', 'hint': [0]}, 'hint'),
    ({'instance': 'T', 'hint': [0, 'x']}, 'hint'),
    ({'instance': 'T', 'hint': [0, 0], 'method': 'wish'}, 'method'),
    ({'id': 'bad id', 'instance': 'T', 'hint': [0, 0]}, 'unique identifier'),
])
def test_bad_terminations_are_refused(bad, message):
    with pytest.raises(docmod.LayoutDocError, match=message):
        docmod.normalize({'instances': [{'id': 'T', 'component': 'x'}], 'terminations': [bad]})


def test_duplicate_ids_are_refused():
    with pytest.raises(docmod.LayoutDocError, match='unique'):
        docmod.normalize({'instances': [{'id': 'T', 'component': 'x'}], 'terminations': [{'id': 'a', 'instance': 'T', 'hint': [0, 0]}, {'id': 'a', 'instance': 'T', 'hint': [0, 0]}]})


def test_the_hint_follows_the_component_when_it_moves_and_turns():
    out = tm.compute(docmod.normalize(doc()), built(x=1.0, y=2.0, rotation=90))
    assert out['statuses'][0]['ok'] is False  # the design above is not moved: the hint now points at empty space
    moved = {'shapes': [{**s, 'polygons': [[[[1.0 - y, 2.0 + x] for x, y in ring] for ring in poly] for poly in s['polygons']]} for s in design()['shapes']]}
    out = tm.compute(docmod.normalize(doc()), {**built(x=1.0, y=2.0, rotation=90), 'design': moved})
    assert out['statuses'][0]['ok'] is True
    xs = {round(p[0], 6) for p in out['patches'][0]['ring']}
    assert xs == {round(1.0 - 0.005, 6), round(1.0 + 0.005, 6)}  # across the turned trace


def test_apply_adds_the_patch_as_a_metal_shape_of_the_component_and_extends_the_script():
    out = tm.apply(docmod.normalize(doc()), built())
    patch = next(s for s in out['design']['shapes'] if s['element'] == 't1_short')
    assert patch['component'] == 'T' and patch['subtract'] is False and patch['helper'] is False and patch['layer'] == 1
    assert patch['id'] == 2 and um(patch['polygons'][0][0])[2] == [106, 5]
    assert out['terminations'][0]['ok'] is True and out['terminations'][0]['gap'] == pytest.approx(6 * UM)
    assert 'EndPatches' in out['script'] and out['script'].index('EndPatches(design') < out['script'].index('gui = MetalGUI(design)')


def test_apply_does_not_change_the_build_it_is_given():
    b = built()
    before = len(b['design']['shapes'])
    tm.apply(docmod.normalize(doc()), b)
    assert len(b['design']['shapes']) == before and 'EndPatches' not in b['script']


def test_without_terminations_nothing_changes_and_no_statuses_are_reported():
    d = docmod.normalize({'instances': [{'id': 'T', 'component': 'x'}]})
    out = tm.apply(d, built())
    assert out['terminations'] == [] and out['design'] == built()['design']


def test_a_termination_that_cannot_be_done_is_reported_not_raised():
    d = docmod.normalize(doc())
    d['terminations'][0]['hint'] = [0.05, 0.05]
    out = tm.apply(d, built())
    assert out['terminations'][0]['ok'] is False and 'No trace end' in out['terminations'][0]['error']
    assert not any(s['element'].endswith('_short') for s in out['design']['shapes'])


def test_the_tools_that_cannot_write_it_say_so():
    out = tm.apply(docmod.normalize(doc(tool='devicelayout')), built())
    assert out['terminations'][0]['ok'] is False and 'Metal, gdsfactory and gdswell' in out['terminations'][0]['error']


def test_a_component_that_failed_to_build_is_reported():
    out = tm.apply(docmod.normalize(doc()), {**built(), 'instances': {}})
    assert 'could not be built' in out['terminations'][0]['error']


@pytest.mark.parametrize('tool, expect', [
    ('metal', "EndPatches(design, 'T_ends'"),
    ('gdsfactory', 'design.add_polygon([(100.0, -5.0), (100.0, 5.0), (106.0, 5.0), (106.0, -5.0)], (1, 0))'),
    ('gdswell', 'design.add_polygon([(100.0, -5.0), (100.0, 5.0), (106.0, 5.0), (106.0, -5.0)], gw.Layer(1, 0))'),
])
def test_the_script_gets_the_patch_in_the_tools_own_calls(tool, expect):
    marker = {'metal': 'gui = MetalGUI(design)', 'gdsfactory': '# Chip size for the simulation (mm)', 'gdswell': '# Chip size for the simulation (mm)'}[tool]
    patches = tm.compute(docmod.normalize(doc(tool=tool)), built())['patches']
    text = tm.inject(tool, f'a = 1\n{marker}\nb = 2\n', patches)
    assert expect in text
    assert text.index(expect.split('(')[0]) < text.index(marker)  # before the lines that finish the script
    compile(text.replace('gui = MetalGUI(design)', 'pass'), '<script>', 'exec')  # it is valid Python


def test_the_metal_script_without_its_marker_still_gets_the_patch_at_the_end():
    text = tm.inject('metal', 'a = 1\n', tm.compute(docmod.normalize(doc()), built())['patches'])
    assert text.startswith('a = 1') and 'EndPatches(design' in text


def test_no_patches_no_change():
    assert tm.inject('metal', 'x = 1\n', []) == 'x = 1\n'


def test_a_bend_is_not_an_end():
    # a trace with a rounded corner: the short segments of the arc are not trace ends
    import math as m
    arc = [[(10 + 10 * m.cos(a)) * UM, (10 * m.sin(a)) * UM] for a in [i * m.pi / 20 for i in range(0, 11)]]
    ring = arc + [[0.0, 10 * UM], [0.0, 0.0]] + [arc[0]]
    d = {'shapes': [shape('T', 'trace', [ring], idx=0), shape('T', 'trace_sub', rect(-6, -11, 40, 30), subtract=True, idx=1)]}
    mid = [((a[0] + b[0]) / 2, (a[1] + b[1]) / 2) for a, b in zip(arc, arc[1:])][5]
    with pytest.raises(ValueError, match='not the end of a trace'):
        tm.end_patch(d, 'T', tuple(mid), 'extend')
