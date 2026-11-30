"""Component Builder definitions used by the Python tests and, through backend/tests/fixtures/sketch_golden.json, by the
JavaScript ones: the same definition must give the same geometry in both implementations."""
from __future__ import annotations

import copy


def pt(pid, x, y, fillet='0', chamfer='0'):
    return {'id': pid, 'x': x, 'y': y, 'fillet': fillet, 'chamfer': chamfer}


def base(name='Demo', **kw):
    d = {'version': 1, 'name': name, 'description': '', 'settings': {'arc_resolution': 8, 'circle_segments': 64},
         'params': [], 'shapes': [], 'pins': [], 'constraints': []}
    d.update(kw)
    return d


def rounded_rect():
    """A 100 x 60 rectangle: one filleted corner, one chamfered, one fillet that is too big and gets clamped."""
    return base('RoundedRect', params=[{'name': 'w', 'value': 100, 'unit': 'um', 'exposed': True},
                                       {'name': 'h', 'value': 60, 'unit': 'um', 'exposed': True}],
                shapes=[{'id': 's1', 'name': 'body', 'kind': 'polygon', 'layer': 'metal', 'points': [
                    pt('p1', '-w/2', '-h/2', fillet='10'), pt('p2', 'w/2', '-h/2', chamfer='8'),
                    pt('p3', 'w/2', 'h/2', fillet='500'), pt('p4', '-w/2', 'h/2')]}])


def circle_and_path():
    return base('CirclePath', params=[{'name': 'r', 'value': 12.5, 'unit': 'um', 'exposed': True},
                                      {'name': 'trace', 'value': 10, 'unit': 'um', 'exposed': False}],
                shapes=[{'id': 's1', 'name': 'hole', 'kind': 'circle', 'layer': 'gap', 'cx': '5', 'cy': '-3', 'r': 'r'},
                        {'id': 's2', 'name': 'line', 'kind': 'path', 'layer': 'metal', 'width': 'trace', 'points': [
                            pt('p1', '0', '0'), pt('p2', '100', '0', fillet='20'), pt('p3', '100', '80', fillet='30'),
                            pt('p4', '200', '80')]}],
                pins=[{'name': 'out', 'x': '200', 'y': '80', 'angle': '0', 'width': 'trace'}])


def unknown_names():
    """A formula with two unknown names: both implementations report the last of them in alphabetical order."""
    return base('UnknownNames', shapes=[{'id': 's1', 'name': 'disc', 'kind': 'circle', 'layer': 'metal', 'cx': '0', 'cy': '0',
                                         'r': 'foo + bar'}])


def constrained():
    """Symmetric, horizontal, vertical, distance and length constraints (coordinates driven by other points)."""
    pts = [pt('p1', '-40', '-20'), pt('p2', '0', '0'), pt('p3', '0', '0'), pt('p4', '0', '0'), pt('p5', '10', '10')]
    return base('Constrained', params=[{'name': 'gap', 'value': 25, 'unit': 'um', 'exposed': True},
                                       {'name': 'ang', 'value': 30, 'unit': '', 'exposed': True},
                                       {'name': 'half', 'value': 'gap/2', 'unit': 'um', 'exposed': False}],
                shapes=[{'id': 's1', 'name': 'blob', 'kind': 'polygon', 'layer': 'metal', 'points': pts}],
                constraints=[
                    {'id': 'k1', 'type': 'symmetric', 'a': 'p1', 'b': 'p2', 'axis': 'y', 'about': '0'},
                    {'id': 'k2', 'type': 'horizontal', 'a': 'p2', 'b': 'p3'},
                    {'id': 'k3', 'type': 'distance', 'a': 'p3', 'b': 'p4', 'axis': 'y', 'value': 'half'},
                    {'id': 'k4', 'type': 'length', 'a': 'p4', 'b': 'p5', 'value': 'gap', 'angle': 'ang'},
                    {'id': 'k5', 'type': 'fixed', 'a': 'p1'}])


def formulas():
    return base('Formulas', params=[{'name': 'a', 'value': 30, 'unit': 'um', 'exposed': True},
                                    {'name': 'b', 'value': 40, 'unit': 'um', 'exposed': True}],
                shapes=[{'id': 's1', 'name': 'tri', 'kind': 'polygon', 'layer': 'helper', 'points': [
                    pt('p1', '0', '0'), pt('p2', 'a', '0'), pt('p3', 'a', 'hypot(a, b) - sqrt(a**2 + b**2) + b'),
                    pt('p4', 'max(a, b) % 7 + 2**3', 'abs(-b) // 3 + cos(radians(60)) * 10 + pi')]}])


def launchpad():
    import json
    from pathlib import Path

    return json.loads((Path(__file__).parent / 'fixtures' / 'sketch_launchpad.json').read_text(encoding='utf-8'))


def ears():
    """Three circles joined by tangent connections: straight, a concave arc, a spline, a convex arc - and one that cannot be made."""
    def circle(sid, name, cx, cy, r):
        return {'id': sid, 'name': name, 'kind': 'circle', 'layer': 'metal', 'cx': cx, 'cy': cy, 'r': r}

    def bridge(sid, name, a, b, **kw):
        return {'id': sid, 'name': name, 'kind': 'bridge', 'layer': 'metal', 'a': a, 'b': b, **kw}

    return base('Ears', params=[{'name': 'neck', 'value': 120, 'unit': 'um', 'exposed': True}],
                shapes=[circle('s1', 'left', '-120', '70', '40'), circle('s2', 'mid', '0', '-10', '70'), circle('s3', 'right', '120', '60', '45'),
                        bridge('s4', 'web_l', 's1', 's2'),
                        bridge('s5', 'web_r', 's2', 's3', style='arc', radius='neck'),
                        bridge('s6', 'web_top', 's1', 's3', style='spline', angle='50', angle_b='70', tension='1.3'),
                        bridge('s7', 'web_out', 's1', 's2', style='arc', curve='convex', radius='300'),
                        bridge('s8', 'web_bad', 's1', 's3', style='arc', radius='2')])


def interdigital():
    """An interdigital capacitor: one finger of each comb, repeated - their number is a parameter."""
    fw, gap, ln = 'finger_w', 'gap', 'finger_l'
    return base('Interdigital', params=[{'name': 'n', 'value': 4, 'unit': '', 'exposed': True},
                                        {'name': 'finger_w', 'value': 4, 'unit': 'um', 'exposed': True},
                                        {'name': 'gap', 'value': 3, 'unit': 'um', 'exposed': True},
                                        {'name': 'finger_l', 'value': 40, 'unit': 'um', 'exposed': True}],
                shapes=[{'id': 's1', 'name': 'finger_a', 'kind': 'polygon', 'layer': 'metal', 'points': [
                            pt('p1', '0', '0'), pt('p2', fw, '0'), pt('p3', fw, ln, fillet='1'), pt('p4', '0', ln)]},
                        {'id': 's2', 'name': 'fingers_a', 'kind': 'repeat', 'layer': 'metal', 'of': 's1', 'count': 'n',
                         'dx': f'2*({fw} + {gap})', 'dy': '0'},
                        {'id': 's3', 'name': 'finger_b', 'kind': 'polygon', 'layer': 'metal', 'points': [
                            pt('p5', f'{fw} + {gap}', gap), pt('p6', f'2*{fw} + {gap}', gap), pt('p7', f'2*{fw} + {gap}', f'{ln} + {gap}'),
                            pt('p8', f'{fw} + {gap}', f'{ln} + {gap}')]},
                        {'id': 's4', 'name': 'fingers_b', 'kind': 'repeat', 'layer': 'metal', 'of': 's3', 'count': 'n - 1',
                         'dx': f'2*({fw} + {gap})', 'dy': '0'}])


def island():
    """A pad in the etch around it, a different gap on each side: distance constraints from the pad's sides to the etch's,
    as the builder makes them for the gaps between two selected shapes (and the pad's size a parameter too)."""
    params = [{'name': n, 'value': v, 'unit': 'um', 'exposed': True}
              for n, v in (('w', 80), ('h', 40), ('gap_left', 10), ('gap_right', 20), ('gap_bottom', 15), ('gap_top', 5))]
    hv = [('horizontal', 'p1', 'p2'), ('vertical', 'p2', 'p3'), ('horizontal', 'p3', 'p4'), ('vertical', 'p1', 'p4'),
          ('horizontal', 'p5', 'p6'), ('vertical', 'p6', 'p7'), ('horizontal', 'p7', 'p8'), ('vertical', 'p5', 'p8')]
    constraints = [{'id': f'k{i + 1}', 'type': t, 'a': a, 'b': b} for i, (t, a, b) in enumerate(hv)]
    constraints += [{'id': 'k9', 'type': 'distance', 'a': 'p4', 'b': 'p5', 'axis': 'x', 'value': '-gap_left'},
                    {'id': 'k10', 'type': 'distance', 'a': 'p2', 'b': 'p6', 'axis': 'x', 'value': 'gap_right'},
                    {'id': 'k11', 'type': 'distance', 'a': 'p1', 'b': 'p5', 'axis': 'y', 'value': '-gap_bottom'},
                    {'id': 'k12', 'type': 'distance', 'a': 'p3', 'b': 'p7', 'axis': 'y', 'value': 'gap_top'}]
    return base('Island', params=params, constraints=constraints,
                shapes=[{'id': 's1', 'name': 'pad', 'kind': 'polygon', 'layer': 'metal', 'points': [
                            pt('p1', '-w/2', '-h/2'), pt('p2', 'w/2', '-h/2'), pt('p3', '40', '20'), pt('p4', '-40', '20')]},
                        {'id': 's2', 'name': 'etch', 'kind': 'polygon', 'layer': 'gap', 'points': [
                            pt('p5', '-50', '-35'), pt('p6', '60', '-35'), pt('p7', '60', '25'), pt('p8', '-50', '25')]}])


def flip_mark():
    """A flip-chip alignment mark: a 20 um metal square on its own chip (x 10..30), a pin on it; on the facing chip a
    10 um tall metal bar (x 40..60) in a gap window (x 35..65, y -15..15). Off the origin, so a mirror shows."""
    def rect(sid, name, layer, pid, x0, y0, x1, y1):
        return {'id': sid, 'name': name, 'kind': 'polygon', 'layer': layer, 'points': [
            pt(f'p{pid}', str(x0), str(y0)), pt(f'p{pid + 1}', str(x1), str(y0)), pt(f'p{pid + 2}', str(x1), str(y1)), pt(f'p{pid + 3}', str(x0), str(y1))]}
    return base('FlipMark', params=[{'name': 'size', 'value': 20, 'unit': 'um', 'exposed': True}],
                shapes=[rect('s1', 'own_square', 'metal', 1, 10, -10, '10 + size', 10),
                        rect('s2', 'window', 'facing_gap', 5, 35, -15, 65, 15),
                        rect('s3', 'bar', 'facing_metal', 9, 40, -5, 60, 5)],
                pins=[{'name': 'a', 'x': '10 + size', 'y': '0', 'angle': '0', 'width': '10'}])


def tiered_islands():
    """Two islands joined by a stub, their sizes by category, not by an equation: the outer square's side from the inner
    one's (50 below 40, 70 from 40, 90 from 60), the inner one's from the stub length (30 below 40, 40 from 40, 60 from
    90). The stub is 60 long, so the inner side is 40 and the outer 70."""
    params = [{'name': 'stub_len', 'value': 60, 'unit': 'um', 'exposed': True},
              {'name': 'inner', 'value': 'tiers(stub_len, 30, 40, 40, 90, 60)', 'unit': 'um', 'exposed': False},
              {'name': 'outer', 'value': 'tiers(inner, 50, 40, 70, 60, 90)', 'unit': 'um', 'exposed': False}]
    sq = lambda sid, name, p, cx, half, layer='metal': {'id': sid, 'name': name, 'kind': 'polygon', 'layer': layer, 'points': [  # noqa: E731
        pt(f'p{p}', f'{cx} - {half}', f'-{half}'), pt(f'p{p + 1}', f'{cx} + {half}', f'-{half}'),
        pt(f'p{p + 2}', f'{cx} + {half}', half), pt(f'p{p + 3}', f'{cx} - {half}', half)]}
    return base('TieredIslands', params=params, shapes=[
        sq('s1', 'outer_l', 1, '-stub_len/2 - outer/2', 'outer/2'), sq('s2', 'inner_l', 5, '-stub_len/2 - outer/2', 'inner/2'),
        {'id': 's3', 'name': 'stub', 'kind': 'polygon', 'layer': 'metal', 'points': [
            pt('p9', '-stub_len/2', '-5'), pt('p10', 'stub_len/2', '-5'), pt('p11', 'stub_len/2', '5'), pt('p12', '-stub_len/2', '5')]}])


def ranged_islands():
    """The islands of tiered_islands set by conditions on ranges (when, with < <= == >= >): the inner side 30 for
    5 <= stub_len <= 40, 40 for 40 < stub_len < 90, 50 at exactly 90, 60 above 90 (else 20); the outer side 70 when
    the inner one is at least 40, else 50. The stub is 60 long, so the inner side is 40 and the outer 70."""
    d = tiered_islands()
    d['name'] = 'RangedIslands'
    d['params'][1]['value'] = ('when(5 <= stub_len <= 40, 30, 40 < stub_len < 90, 40, stub_len == 90, 50, '
                               'stub_len > 90, 60, 20)')
    d['params'][2]['value'] = 'when(inner >= 40, 70, 50)'
    return d


def centered_stub():
    """A stub whose height is a parameter that keeps its middle where it is (y = 5): both its top and its bottom move by
    half a change, the bottom side's other corner following through a turned-around horizontal constraint."""
    constraints = [{'id': 'k1', 'type': 'horizontal', 'a': 'p2', 'b': 'p1'}, {'id': 'k2', 'type': 'vertical', 'a': 'p2', 'b': 'p3'},
                   {'id': 'k3', 'type': 'horizontal', 'a': 'p3', 'b': 'p4'}, {'id': 'k4', 'type': 'vertical', 'a': 'p1', 'b': 'p4'},
                   {'id': 'k5', 'type': 'distance', 'a': 'p2', 'b': 'p3', 'axis': 'y', 'value': 'stub_h', 'mid': '5'}]
    return base('CenteredStub', params=[{'name': 'stub_h', 'value': 100, 'unit': 'um', 'exposed': True}], constraints=constraints,
                shapes=[{'id': 's1', 'name': 'stub', 'kind': 'polygon', 'layer': 'metal', 'points': [
                    pt('p1', '-30', '-30'), pt('p2', '30', '-30'), pt('p3', '30', '40'), pt('p4', '-30', '40')]}])


def claw_cross():
    """A cross with a claw that each placed copy can have on any of its four arms (an attachment): drawn once on the east
    arm, the other arms are quarter turns about the center; a fifth side is the east one flipped and moved out. East and
    north are on by default."""
    def rect(sid, name, pid, x0, y0, x1, y1):
        return {'id': sid, 'name': name, 'kind': 'polygon', 'layer': 'metal', 'points': [
            pt(f'p{pid}', x0, y0), pt(f'p{pid + 1}', x1, y0), pt(f'p{pid + 2}', x1, y1), pt(f'p{pid + 3}', x0, y1)]}

    claw = {'id': 's3', 'name': 'claw', 'kind': 'polygon', 'layer': 'metal', 'points': [
        pt('p9', 'arm + gap', '-claw_w/2'), pt('p10', 'arm + gap + 10', '-claw_w/2'), pt('p11', 'arm + gap + 10', '-6'),
        pt('p12', 'arm + gap + 40', '-6'), pt('p13', 'arm + gap + 40', '6'), pt('p14', 'arm + gap + 10', '6'),
        pt('p15', 'arm + gap + 10', 'claw_w/2', fillet='3'), pt('p16', 'arm + gap', 'claw_w/2')]}
    sites = [{'name': 'east', 'on': True},
             {'name': 'north', 'angle': '90', 'cx': '0', 'cy': '0', 'on': True},
             {'name': 'west', 'angle': '180', 'cx': '0', 'cy': '0', 'on': False},
             {'name': 'south', 'angle': '270', 'cx': '0', 'cy': '0', 'on': False},
             {'name': 'far', 'angle': '30', 'cx': 'arm', 'cy': '0', 'dx': '100', 'dy': '-20', 'mirror': 'x', 'on': False}]
    return base('ClawCross', params=[{'name': 'arm', 'value': 200, 'unit': 'um', 'exposed': True},
                                     {'name': 'gap', 'value': 15, 'unit': 'um', 'exposed': True},
                                     {'name': 'claw_w', 'value': 60, 'unit': 'um', 'exposed': True}],
                shapes=[rect('s1', 'bar_x', 1, '-arm', '-10', 'arm', '10'), rect('s2', 'bar_y', 5, '-10', '-arm', '10', 'arm'), claw,
                        {'id': 's4', 'name': 'claws', 'kind': 'attach', 'of': ['s3'], 'pins': ['a'], 'option': 'claw_sides',
                         'sites': sites}],
                pins=[{'name': 'a', 'x': 'arm + gap + 40', 'y': '0', 'angle': '0', 'width': '12'},
                      {'name': 'tip', 'x': '0', 'y': '0', 'angle': '270', 'width': '5'}])


def claw_cross_own():
    """The claw cross with the claw's width a value of each side's own: 60 as drawn (east, the parameter), 40 on the north
    arm, the parameter's value on the others (west, south and far have none of their own)."""
    d = claw_cross()
    d['name'] = 'ClawCrossOwn'
    attach = next(s for s in d['shapes'] if s['kind'] == 'attach')
    attach['own'] = ['claw_w']
    attach['sites'][1]['values'] = {'claw_w': 40}
    return d


def booleans():
    """Shapes combined: a pocket (the etch with the pad cut out, on the gap layer; one outer corner and one corner of the
    hole rounded), a lead (a path and a circle united)
    with teeth cut out of it (a boolean of a boolean, and a repeat), a lens (two shapes' overlap) and an exclusive or."""
    def rect(sid, name, pid, x0, y0, x1, y1, layer='metal'):
        return {'id': sid, 'name': name, 'kind': 'polygon', 'layer': layer, 'points': [
            pt(f'p{pid}', x0, y0), pt(f'p{pid + 1}', x1, y0), pt(f'p{pid + 2}', x1, y1), pt(f'p{pid + 3}', x0, y1)]}

    shapes = [rect('s1', 'etch', 1, '-w/2 - gap', '-h/2 - gap', 'w/2 + gap', 'h/2 + gap', 'gap'),
              rect('s2', 'pad', 5, '-w/2', '-h/2', 'w/2', 'h/2'),
              {'id': 's3', 'name': 'pocket', 'kind': 'boolean', 'op': 'subtract', 'a': ['s1'], 'b': ['s2'],
               'rounds': [{'at': 'p1', 'r': '5'}, {'at': 'p5', 'r': 'gap/2'}]},  # an outer corner, a corner of the hole
              {'id': 's4', 'name': 'trace', 'kind': 'path', 'layer': 'metal', 'width': '10',
               'points': [pt('p9', '150', '0'), pt('p10', '250', '0')]},
              {'id': 's5', 'name': 'knob', 'kind': 'circle', 'layer': 'metal', 'cx': '250', 'cy': '0', 'r': '20'},
              {'id': 's6', 'name': 'lead', 'kind': 'boolean', 'op': 'union', 'a': ['s4', 's5'], 'b': []},
              rect('s7', 'tooth', 11, '160', '-8', '164', '8'),
              {'id': 's8', 'name': 'teeth', 'kind': 'repeat', 'layer': 'metal', 'of': 's7', 'count': 'n', 'dx': '15', 'dy': '0'},
              {'id': 's9', 'name': 'comb', 'kind': 'boolean', 'op': 'subtract', 'a': ['s6'], 'b': ['s7', 's8']},
              rect('s10', 'bar', 15, '-30', '100', '30', '140'),
              {'id': 's11', 'name': 'disc', 'kind': 'circle', 'layer': 'metal', 'cx': '0', 'cy': '120', 'r': '25'},
              {'id': 's12', 'name': 'lens', 'kind': 'boolean', 'op': 'intersect', 'a': ['s10'], 'b': ['s11']},
              rect('s13', 'left', 19, '-200', '100', '-120', '140', 'gap'),
              rect('s14', 'right', 23, '-160', '110', '-80', '150', 'gap'),
              {'id': 's15', 'name': 'either', 'kind': 'boolean', 'op': 'xor', 'a': ['s13'], 'b': ['s14']}]
    return base('Booleans', shapes=shapes,
                params=[{'name': 'w', 'value': 100, 'unit': 'um', 'exposed': True},
                        {'name': 'h', 'value': 60, 'unit': 'um', 'exposed': True},
                        {'name': 'gap', 'value': 20, 'unit': 'um', 'exposed': True},
                        {'name': 'n', 'value': 3, 'unit': '', 'exposed': True}],
                pins=[{'name': 'out', 'x': '270', 'y': '0', 'angle': '0', 'width': '10'}])


CASES = {'launchpad': launchpad, 'rounded_rect': rounded_rect, 'circle_and_path': circle_and_path,
         'constrained': constrained, 'formulas': formulas, 'ears': ears, 'interdigital': interdigital,
         'island': island, 'claw_cross': claw_cross, 'booleans': booleans, 'centered_stub': centered_stub,
         'claw_cross_own': claw_cross_own, 'tiered_islands': tiered_islands,
         'ranged_islands': ranged_islands, 'unknown_names': unknown_names}


def all_cases():
    return {name: copy.deepcopy(make()) for name, make in CASES.items()}
