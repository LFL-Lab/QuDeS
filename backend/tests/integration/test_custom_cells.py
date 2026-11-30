"""Component Builder components generated for gdsfactory and gdswell (services/sketch/codegen_cells.py): saved into the
tool's custom folder, listed in its library under Custom (layout/sketch_cells.py), built with their parameters and ports,
routed to, and carried into the design script.

The engine hosts read QUDES_SKETCH_DIR when they start, so each test restarts them on a fresh folder.
"""
import math

import pytest

from backend.services.layout import manager
from backend.services.sketch import store
from backend.tests import sketch_cases as cases


def _available(tool):
    return manager.status().get(tool, {}).get('available')


@pytest.fixture
def sketch_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(tmp_path))
    manager.shutdown()
    yield tmp_path
    manager.shutdown()


def pad(target):
    """A 100 x 40 um pad in a 10 um etch, its width a parameter, a pin on the right facing out."""
    d = cases.island()
    d.update(name='TestPad', target=target)
    d['pins'] = [{'name': 'out', 'x': 'p2x + gap_right', 'y': '0', 'angle': '0', 'width': '10'}]
    return d


def _doc(tool, instances, connections=()):
    return {'tool': tool, 'name': 'custom', 'chip': {'size_x': 3, 'size_y': 2}, 'instances': instances, 'connections': list(connections)}


@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_a_saved_cell_is_in_the_library_builds_and_routes(sketch_dir, tool):
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    saved = store.save(pad(tool))
    assert saved['target'] == tool and saved['library_name'] == 'test_pad'
    assert saved['module_path'] == str(sketch_dir / tool / 'test_pad.py')

    entry = next(c for c in manager.library(tool) if c['name'] == 'test_pad')
    assert entry['category'] == 'Custom'
    params = {p['name']: p for p in entry['params']}
    assert params['w']['default'] == 80.0 and params['gap_left']['type'] == 'number' and params['layer']['default'] == 1
    assert manager.library_warnings(tool) == []

    a = {'id': 'A', 'component': 'test_pad', 'params': {'w': 120.0}, 'x': -0.6, 'y': 0, 'rotation': 0, 'mirror': False}
    b = {'id': 'B', 'component': 'test_pad', 'params': {}, 'x': 0.6, 'y': 0.3, 'rotation': 180, 'mirror': False}
    route = {'id': 'c1', 'kind': 'route', 'a': {'instance': 'A', 'port': 'out'}, 'b': {'instance': 'B', 'port': 'out'}, 'params': {}}
    body = manager.build(_doc(tool, [a, b], [route]))
    assert body['errors'] == {}, body['errors']
    assert all(c['ok'] for c in body['connections']), body['connections']
    (port,) = body['instances']['A']['ports']
    # the pin: right of the 120 um pad (x -60..60) plus its 20 um gap, facing +x
    assert (port['name'], port['x'], port['y'], port['angle']) == ('out', pytest.approx(-0.6 + 0.08), pytest.approx(0), 0)
    metal = [s for s in body['design']['shapes'] if s['component'] == 'A' and not s['subtract'] and not s['helper']]
    xs = [p[0] for s in metal for poly in s['polygons'] for ring in poly for p in ring]
    assert (min(xs), max(xs)) == (pytest.approx(-0.66), pytest.approx(-0.54))
    assert any(s['subtract'] for s in body['design']['shapes'] if s['component'] == 'A')

    script = body['script']
    assert 'from test_pad import test_pad' in script and repr(str(sketch_dir / tool)) in script
    assert "'test_pad': test_pad" in script


def test_switching_the_tool_moves_the_generated_file(sketch_dir):
    store.save(pad('gdsfactory'))
    assert (sketch_dir / 'gdsfactory' / 'test_pad.py').is_file()
    store.save(pad('metal'))
    assert not (sketch_dir / 'gdsfactory' / 'test_pad.py').exists() and (sketch_dir / 'metal' / 'test_pad.py').is_file()
    assert store.list_sketches()[0]['target'] == 'metal'
    assert store.delete('TestPad') and not (sketch_dir / 'metal' / 'test_pad.py').exists()


def test_gdswell_ports_face_along_x_or_y(sketch_dir):
    d = pad('gdswell')
    d['pins'][0]['angle'] = '30'
    assert any('turned to the nearest quarter turn' in w for w in store.save(d)['warnings'])
    assert not any('quarter turn' in w for w in store.save(pad('gdsfactory'))['warnings'])


@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_saving_again_changes_the_cell_in_a_running_engine(sketch_dir, tool):
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    a = {'id': 'A', 'component': 'test_pad', 'params': {}, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}

    def width():
        body = manager.build(_doc(tool, [a]))
        assert body['errors'] == {}, body['errors']
        xs = [p[0] for s in body['design']['shapes'] if s['component'] == 'A' and not s['subtract']
              for poly in s['polygons'] for ring in poly for p in ring]
        return round(max(xs) - min(xs), 6)

    store.save(pad(tool))
    assert width() == 0.08
    d = pad(tool)
    d['params'][0]['value'] = 150  # w
    store.save(d)
    assert width() == 0.15


@pytest.mark.parametrize('tool, component, pins', [('metal', 'LaunchpadWirebond', ['tie']),
                                                    ('gdswell', 'launcher', None), ('gdsfactory', 'launcher', None)])
def test_a_library_component_starts_a_new_one(client, sketch_dir, tool, component, pins):
    """The component is built alone and comes back as builder polygons and pins; saved, it builds the same."""
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    r = client.post('/api/sketch/from-library', json={'tool': tool, 'component': component})
    assert r.status_code == 200, r.text
    d = r.json()['definition']
    assert d['target'] == tool and d['name'].endswith('Custom') and d['shapes']
    assert all(s['kind'] == 'polygon' for s in d['shapes'])
    if pins is not None:
        assert [p['name'] for p in d['pins']] == pins
    assert d['pins'], 'its ports are pins'
    ev = client.post('/api/sketch/evaluate', json={'definition': d}).json()
    assert ev['ok'], ev['errors']

    original = manager.build(_doc(tool, [{'id': 'O', 'component': component, 'params': {}, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}]))
    saved = client.post('/api/sketch/save', json={'definition': d}).json()
    copy = manager.build(_doc(tool, [{'id': 'C', 'component': saved['library_name'], 'params': {}, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}]))
    assert copy['errors'] == {}, copy['errors']

    def metal(body, inst):
        from shapely.geometry import Polygon
        from shapely.ops import unary_union
        return unary_union([Polygon(p[0], p[1:]).buffer(0) for s in body['design']['shapes']
                            if s['component'] == inst and not s['subtract'] and not s['helper'] and s['kind'] != 'junction'
                            for p in s['polygons']])

    a, b = metal(original, 'O'), metal(copy, 'C')
    assert a.symmetric_difference(b).area <= 1e-3 * a.area
    assert [p['name'] for p in copy['instances']['C']['ports']] == [p['name'] for p in d['pins']]


def test_an_unknown_library_component_is_a_clear_error(client, sketch_dir):
    r = client.post('/api/sketch/from-library', json={'tool': 'metal', 'component': 'NoSuchThing'})
    assert r.status_code == 400 and 'could not be built' in r.json()['detail']


@pytest.mark.parametrize('tool, component, changes', [
    ('metal', 'TransmonPocket', {'pad_width': ('600um', 600), 'pad_gap': ('50um', 50), 'pocket_height': ('800um', 800)}),
    ('metal', 'LaunchpadWirebond', {'pad_width': ('120um', 120), 'taper_height': ('80um', 80)}),
    ('gdswell', 'launcher', {'pad_width': (300.0, 300.0), 'taper_length': (180.0, 180.0)}),
    ('gdsfactory', 'launcher', {'straight_length': (300.0, 300.0)}),
])
def test_inherited_parameters_draw_what_the_library_draws(sketch_dir, tool, component, changes):
    """Started from a library component, its size parameters come along: set to other values in the builder, the drawing
    and the pins are what the library component draws with those values."""
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    from backend.services.sketch import from_library, model

    r = from_library.from_library(tool, component)
    d = r['definition']
    inherited = {p['name'] for p in d['params']}
    builder_values = {}
    for name, (_, v) in changes.items():
        builder_values[name] = v
    assert set(builder_values) <= inherited, (inherited, r['warnings'])
    ev = model.evaluate(d, builder_values)
    assert ev['ok'], ev['errors']

    lib = manager.build(_doc(tool, [{'id': 'L', 'component': component, 'params': {n: o for n, (o, _) in changes.items()},
                                     'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}]))
    for layer, subtract in (('metal', False), ('gap', True)):
        want = unary_union([Polygon(p[0], p[1:]).buffer(0) for s in lib['design']['shapes']
                            if s['component'] == 'L' and bool(s['subtract']) == subtract and not s['helper'] and s['kind'] != 'junction'
                            for p in s['polygons']])
        got = unary_union([Polygon(s['polygon']).buffer(0) for s in ev['shapes'] if s['layer'] == layer])
        got = Polygon() if got.is_empty else got
        scaled = unary_union([Polygon([(x / 1000, y / 1000) for x, y in g.exterior.coords]) for g in getattr(got, 'geoms', [got]) if not g.is_empty]) if not got.is_empty else got
        assert scaled.symmetric_difference(want).area <= 1e-3 * max(want.area, 1e-9), (layer, scaled.area, want.area)
    want_ports = {p['name']: p for p in lib['instances']['L']['ports']}
    for pin in ev['pins']:
        w = want_ports[pin['name']]
        assert (pin['x'] / 1000, pin['y'] / 1000) == (pytest.approx(w['x'], abs=1e-6), pytest.approx(w['y'], abs=1e-6))


def test_a_qubits_connection_pad_sizes_are_inherited_too(sketch_dir):
    """TransmonCross's claw (connection pad a): its lengths come along as claw_length, claw_width... (the one pad: no a_);
    changed in the builder, the claw is what Metal draws with them."""
    if not _available('metal'):
        pytest.skip('Qiskit Metal is not installed')
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    from backend.services.sketch import from_library, model

    r = from_library.from_library('metal', 'TransmonCross')
    names = {p['name'] for p in r['definition']['params']}
    assert {'cross_width', 'cross_length', 'cross_gap', 'claw_length', 'claw_width', 'claw_gap', 'ground_spacing'} <= names, r['warnings']
    ev = model.evaluate(r['definition'], {'claw_length': 50, 'claw_width': 15, 'cross_length': 260})
    assert ev['ok']
    lib = manager.build(_doc('metal', [{'id': 'L', 'component': 'TransmonCross', 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False, 'params': {
        'cross_length': '260um', 'connection_pads': {'a': {'connector_location': '0', 'claw_length': '50um', 'claw_width': '15um'}}}}]))
    for layer, subtract in (('metal', False), ('gap', True)):
        want = unary_union([Polygon(p[0], p[1:]).buffer(0) for s in lib['design']['shapes'] if s['component'] == 'L'
                            and bool(s['subtract']) == subtract and not s['helper'] and s['kind'] != 'junction' for p in s['polygons']])
        got = unary_union([Polygon([(x / 1000, y / 1000) for x, y in s['polygon']]).buffer(0) for s in ev['shapes'] if s.get('layer') == layer and 'polygon' in s])
        assert got.symmetric_difference(want).area <= 1e-3 * want.area, layer
    # the claw is an attachment: on any of the four arms, on by default on the one the library had it on
    attach = next(s for s in r['definition']['shapes'] if s['kind'] == 'attach')
    assert attach['option'] == 'pad_sides' and attach['pins'] == ['a']
    assert [(x['name'], x['on']) for x in attach['sites']] == [('west', True), ('north', False), ('east', False), ('south', False)]
    # each arm's claw has sizes of its own
    assert {'claw_length', 'claw_width', 'claw_gap'} <= set(attach['own'])
    assert attach['sites'][1]['values']['claw_length'] == pytest.approx(30)


@pytest.mark.parametrize('tool', ['metal', 'gdsfactory', 'gdswell'])
def test_an_attachments_sides_are_an_option_of_the_saved_component(sketch_dir, tool):
    """The claw cross: in the Design tab's library its claw_sides option is a choice of sides; each placed copy gets the
    claw on the sides it names, with a pin on each named after the side."""
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    d = cases.claw_cross()
    d['target'] = tool
    saved = store.save(d)
    name = saved['library_name']
    entry = next(c for c in manager.library(tool) if c['name'] == name)
    sides = next(p for p in entry['params'] if p['name'] == 'claw_sides')
    assert sides['type'] == 'sides' and sides['choices'] == ['east', 'north', 'west', 'south', 'far'] and sides['default'] == 'east,north'

    def built(value):
        params = {} if value is None else {'claw_sides': value}
        body = manager.build(_doc(tool, [{'id': 'C', 'component': name, 'params': params, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}]))
        assert body['errors'] == {}, body['errors']
        return body

    body = built(None)
    assert sorted(p['name'] for p in body['instances']['C']['ports']) == ['east', 'north', 'tip']
    body = built('west,south')
    ports = {p['name']: p for p in body['instances']['C']['ports']}
    assert sorted(ports) == ['south', 'tip', 'west']
    assert (ports['west']['x'], ports['west']['y'], ports['west']['angle']) == (pytest.approx(-0.255), pytest.approx(0), 180)
    assert (ports['south']['x'], ports['south']['y'], ports['south']['angle']) == (pytest.approx(0), pytest.approx(-0.255), 270)
    xs = [p[0] for s in body['design']['shapes'] if s['component'] == 'C' for poly in s['polygons'] for ring in poly for p in ring]
    assert min(xs) == pytest.approx(-0.255)  # the west claw's back
    body = built('')
    assert [p['name'] for p in body['instances']['C']['ports']] == ['tip']


def _expected_areas(defn, params=None):
    """Area per layer (um^2) of what a definition draws, worked out from the builder's own evaluation with shapely: the
    reference the generated code's booleans are checked against."""
    from shapely import affinity
    from shapely.geometry import LineString, Polygon
    from shapely.ops import unary_union

    from backend.services.sketch import model
    ev = model.evaluate(model.normalize(defn), params)
    assert ev['ok'], ev['errors']
    geom, layer = {}, {}
    for s in ev['shapes']:
        if s['kind'] == 'repeat':
            src = geom[s['of']]
            geom[s['id']] = unary_union([affinity.translate(src, dx, dy) for dx, dy in s['offsets']])
        elif s['kind'] == 'boolean':
            a = unary_union([geom[x] for x in s['a']])
            b = unary_union([geom[x] for x in s['b']])
            geom[s['id']] = {'union': a.union(b), 'subtract': a.difference(b), 'intersect': a.intersection(b),
                             'xor': a.symmetric_difference(b)}[s['op']]
        elif s['kind'] == 'path':
            geom[s['id']] = LineString(s['outline']).buffer(s['width'] / 2, cap_style=2, join_style=2)
        else:
            geom[s['id']] = Polygon(s['polygon'])
        layer[s['id']] = s['layer']
    drawn = [s['id'] for s in ev['shapes'] if 'operand' not in s]
    return {lay: unary_union([geom[x] for x in drawn if layer[x] == lay]).area for lay in ('metal', 'gap')}


@pytest.mark.parametrize('tool', ['metal', 'gdsfactory', 'gdswell'])
def test_booleans_draw_the_combined_shapes(sketch_dir, tool):
    """Shapes united, cut, overlapped and exclusive-or'ed (cases.booleans): every tool draws the areas the builder's own
    geometry gives - for Metal in polygons without holes (a cut-out pad leaves the etch around it in pieces) - and a
    parameter of an operand still changes the result."""
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    d = cases.booleans()
    d['target'] = tool
    name = store.save(d)['library_name']
    for params in ({}, {'n': 5, 'gap': 30}):
        want = _expected_areas(cases.booleans(), params)
        assert want['gap'] == pytest.approx(140 * 100 - 100 * 60 + 4000 if not params else 160 * 120 - 100 * 60 + 4000)
        # the pocket's rounded corners: one sticking out (5 um) cut, one of the hole (gap / 2) filled in
        want['gap'] += (1 - math.pi / 4) * ((params.get('gap', 20) / 2) ** 2 - 5 ** 2)
        sent = {k: (f'{v}um' if tool == 'metal' and k != 'n' else v) for k, v in params.items()}
        body = manager.build(_doc(tool, [{'id': 'B', 'component': name, 'params': sent, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}]))
        assert body['errors'] == {}, body['errors']
        shapes = [s for s in body['design']['shapes'] if s['component'] == 'B' and not s['helper']]
        if tool == 'metal':
            assert all(len(poly) == 1 for s in shapes for poly in s['polygons'])  # no holes

        def area(ring):  # shoelace, mm -> um: a cut line to a hole adds nothing
            return abs(sum(x0 * y1 - x1 * y0 for (x0, y0), (x1, y1) in zip(ring, ring[1:] + ring[:1]))) / 2 * 1e6

        for lay, subtract in (('metal', False), ('gap', True)):
            got = sum(area(poly[0]) - sum(area(h) for h in poly[1:]) for s in shapes if bool(s['subtract']) == subtract for poly in s['polygons'])
            assert got == pytest.approx(want[lay], rel=2e-3), (lay, params)
        assert [p['name'] for p in body['instances']['B']['ports']] == ['out']


@pytest.mark.parametrize('tool', ['metal', 'gdsfactory', 'gdswell'])
def test_the_junction_of_united_shapes_is_rounded(sketch_dir, tool):
    """A pad and a lead ending on its side, united and rounded where the lead's corners meet the pad: each junction is
    filled in with a quarter circle's worth of metal - which filleting the lead's own corners cannot do."""
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')

    def rect(sid, pid, x0, y0, x1, y1):
        return {'id': sid, 'name': f'r{sid}', 'kind': 'polygon', 'layer': 'metal', 'points': [
            cases.pt(f'p{pid}', x0, y0), cases.pt(f'p{pid + 1}', x1, y0), cases.pt(f'p{pid + 2}', x1, y1), cases.pt(f'p{pid + 3}', x0, y1)]}

    d = cases.base('Junction', target=tool, params=[{'name': 'r', 'value': 5, 'unit': 'um', 'exposed': True}],
                   shapes=[rect('s1', 1, '0', '-50', '100', '50'), rect('s2', 5, '-100', '-10', '0', '10'),
                           {'id': 's3', 'name': 'body', 'kind': 'boolean', 'op': 'union', 'a': ['s1', 's2'], 'b': [],
                            'rounds': [{'at': 'p6', 'r': 'r'}, {'at': 'p7', 'r': 'r'}]}])
    name = store.save(d)['library_name']
    for r in (5, 8):
        sent = {'r': f'{r}um'} if tool == 'metal' else {'r': r}
        body = manager.build(_doc(tool, [{'id': 'J', 'component': name, 'params': sent, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}]))
        assert body['errors'] == {}, body['errors']
        polys = [poly for s in body['design']['shapes'] if s['component'] == 'J' and not s['helper'] for poly in s['polygons']]
        area = sum(abs(sum(x0 * y1 - x1 * y0 for (x0, y0), (x1, y1) in zip(ring, ring[1:] + ring[:1]))) / 2 * 1e6 for poly in polys for ring in poly[:1])
        fillets = 2 * (1 - math.pi / 4) * r * r
        assert area == pytest.approx(100 * 100 + 100 * 20 + fillets, abs=0.04 * fillets), (tool, r)  # arcs of 8 sides a quarter


@pytest.mark.parametrize('tool', ['metal', 'gdsfactory', 'gdswell'])
def test_each_side_of_an_attachment_has_its_own_values_of_its_own_parameters(sketch_dir, tool):
    """The claw cross with the claw's width each side's own: an option claw_w_<side> for every side instead of claw_w;
    the north claw is drawn with its width, the east one with its own - changing one leaves the other as it was."""
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    d = cases.claw_cross_own()
    d['target'] = tool
    saved = store.save(d)
    name = saved['library_name']
    entry = next(c for c in manager.library(tool) if c['name'] == name)
    names = {p['name'] for p in entry['params']}
    assert {'claw_w_east', 'claw_w_north', 'claw_w_west', 'claw_w_south', 'claw_w_far'} <= names and 'claw_w' not in names

    def claw_halves(params):
        """Half the width of the east claw (its extent in y beyond the arm) and of the north one (in x), um."""
        body = manager.build(_doc(tool, [{'id': 'C', 'component': name, 'params': {'claw_sides': 'east,north', **params},
                                          'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}]))
        assert body['errors'] == {}, body['errors']
        pts = [p for s in body['design']['shapes'] if s['component'] == 'C' and not s.get('subtract') for poly in s['polygons'] for ring in poly for p in ring]
        east = max(abs(y) for x, y in pts if x > 0.2155) * 1000
        north = max(abs(x) for x, y in pts if y > 0.2155) * 1000
        return round(east, 3), round(north, 3)

    um = (lambda v: f'{v}um') if tool == 'metal' else float
    assert claw_halves({}) == (30, 20)  # 60 and 40 wide, as saved
    assert claw_halves({'claw_w_north': um(30)}) == (30, 15)  # the north one alone changes
    assert claw_halves({'claw_w_east': um(50)}) == (25, 20)  # the east one alone changes


@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_a_flip_chip_part_puts_its_facing_shapes_on_the_flip_chip(sketch_dir, tool):
    """A cell with shapes on the facing chip: in a stack its facing part is built on the flip chip, opposite it."""
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    d = cases.flip_mark()
    d['target'] = tool
    name = store.save(d)['library_name']
    assert 'QUDES_FACING' in (sketch_dir / tool / f'{name}.py').read_text(encoding='utf-8')
    stack = [{'id': 'bottom', 'size_x': 3, 'size_y': 2, 'thickness': 0.5},
             {'id': 'top', 'size_x': 2, 'size_y': 2, 'thickness': 0.45, 'flipped': True, 'dx': 0.1, 'gap': 0.012}]
    inst = {'id': 'M1', 'component': name, 'params': {}, 'x': 0.5, 'y': 0.2, 'rotation': 90, 'mirror': False, 'chip': 'bottom'}
    body = manager.build({'tool': tool, 'name': 'fm', 'stack': stack, 'instances': [inst], 'connections': []})
    assert body['errors'] == {}, body['errors']
    assert list(body['instances']) == ['M1'] and [p['name'] for p in body['instances']['M1']['ports']] == ['a']
    far = [s for s in body['design']['shapes'] if s['component'] == 'M1' and s['chip'] == 'top']
    metal = [s for s in far if not s['subtract'] and not s['helper']]
    assert metal and any(s['subtract'] for s in far)
    # back in the shared frame (x = 0.1 - x_top): the bar drawn at x 40..60, y -5..5 um, turned 90 and moved to (0.5, 0.2)
    pts = [(0.1 - x, y) for s in metal for poly in s['polygons'] for ring in poly[:1] for x, y in ring]
    box = (min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts))
    assert box == (pytest.approx(0.495), pytest.approx(0.24), pytest.approx(0.505), pytest.approx(0.26))


@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_an_argument_with_a_list_of_values_is_a_drop_down_and_builds_with_the_pick(sketch_dir, tool):
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    d = cases.tiered_islands()
    d.update(target=tool)
    d['params'][0]['choices'] = [40, 60, 110]
    name = store.save(d)['library_name']
    spec = next(p for p in next(c for c in manager.library(tool) if c['name'] == name)['params'] if p['name'] == 'stub_len')
    assert spec['type'] == 'choice' and spec['choices'] == [40, 60, 110] and spec['default'] == 60
    inst = {'id': 'I1', 'component': name, 'params': {'stub_len': '110'}, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}
    body = manager.build(_doc(tool, [inst]))
    assert body['errors'] == {}, body['errors']
    # a cell's shapes are not named one by one: the whole width is the stub and the (left) outer square, 110 + 90 um
    pts = [p for s in body['design']['shapes'] if s['component'] == 'I1' for poly in s['polygons'] for ring in poly[:1] for p in ring]
    assert max(p[0] for p in pts) - min(p[0] for p in pts) == pytest.approx(0.2)  # stub 110 -> inner 60 -> outer 90
