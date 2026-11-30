"""A small flip chip for the chip-stack simulation tests: a 2 x 2 mm bottom chip (Level 1) facing up and a 1.6 x 1.6 mm
chip (Level 2) face down on it, 12 um above it (one bump height), shifted 0.2 mm in x. Each chip as its own script's
design would come back (its own frame, layer 1, a pad and a ground plane, the hidden flux-hole component on both), and
the stack line of the stack script (layout/stack.py stack_header with no active chip)."""
from __future__ import annotations

import copy


def _rect(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def chip_design(half: float, pad: tuple, comp: str, pin_x: float) -> dict:
    """One chip's design (mm, its own frame): a signal pad `comp` on layer 1 with a pin, the ground plane around it."""
    x0, y0, x1, y1 = pad
    return {
        'design_class': 'DesignPlanar', 'design_name': 'd', 'units': 'mm', 'bounds': [-half, -half, half, half],
        'chips': [{'name': 'main', 'bounds': [-half, -half, half, half], 'material': 'silicon'}],
        'layers': [1],
        'components': [
            {'name': comp, 'id': 1, 'class_name': 'X', 'module': 'x', 'shape_count': 2, 'options': {},
             'pins': [{'name': 'a', 'middle': [pin_x, 0.0], 'normal': [1.0, 0.0], 'width': 0.01, 'gap': 0.006}]},
            {'name': 'qudes_flux_holes', 'id': 2, 'class_name': 'Y', 'module': 'y', 'shape_count': 1, 'options': {},
             'pins': []},
        ],
        'shapes': [
            {'id': 0, 'component': comp, 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main', 'subtract': False,
             'helper': False, 'polygons': [_rect(x0, y0, x1, y1)], 'lines': []},
            {'id': 1, 'component': comp, 'element': 'pad_gap', 'kind': 'poly', 'layer': 1, 'chip': 'main', 'subtract': True,
             'helper': False, 'polygons': [_rect(x0 - 0.02, y0 - 0.02, x1 + 0.02, y1 + 0.02)], 'lines': []},
        ],
        'ground': [{'chip': 'main', 'layer': 1, 'polygons': [_rect(-half, -half, half, half)[0:1] + [
            [[x0 - 0.02, y0 - 0.02], [x0 - 0.02, y1 + 0.02], [x1 + 0.02, y1 + 0.02], [x1 + 0.02, y0 - 0.02], [x0 - 0.02, y0 - 0.02]]]]}],
        'variables': {},
    }


BOTTOM = chip_design(1.0, (0.1, -0.1, 0.3, 0.1), 'Q1', 0.3)
TOP = chip_design(0.8, (0.1, -0.1, 0.3, 0.1), 'R1', 0.3)

INFO = {
    'active': None, 'whole': True, 'stack_script': 'flip.py',
    'chips': [
        {'id': 'chip1', 'label': 'Level 1', 'size': [2, 2], 'thickness': 0.5, 'material': 'silicon', 'flipped': False,
         'dx': 0, 'dy': 0, 'z_bottom': -0.5, 'z_top': 0.0, 'z_face': 0.0, 'script': 'flip_chip1.py'},
        {'id': 'chip2', 'label': 'Level 2 · readout', 'size': [1.6, 1.6], 'thickness': 0.5, 'material': 'sapphire',
         'flipped': True, 'dx': 0.2, 'dy': 0, 'z_bottom': 0.012, 'z_top': 0.512, 'z_face': 0.012, 'script': 'flip_chip2.py'},
    ],
    'fixtures': [
        {'id': 'B1', 'kind': 'bump', 'shape': 'round', 'x': 0.6, 'y': 0.5, 'size': 0.025, 'chip': 'chip1'},
        {'id': 'B2', 'kind': 'bump', 'shape': 'square', 'x': -0.4, 'y': -0.5, 'size': 0.025, 'chip': 'chip1'},
        {'id': 'H1', 'kind': 'hardstop', 'shape': 'square', 'x': 0.0, 'y': 0.6, 'size': 0.05, 'chip': 'chip1'},
    ],
    'bump_pads': {'middle': 0.034},  # the UBM square under every bump (the design's: there is no built-in one)
}


def merged() -> dict:
    from backend.services import stack_sim

    return stack_sim.merge(copy.deepcopy(INFO), {'chip1': copy.deepcopy(BOTTOM), 'chip2': copy.deepcopy(TOP)})


def layer_rows(thickness=150, model='solid') -> list[dict]:
    """The Model & GDS layer table of the merged design: layer 1 (Level 1) and 1001 (Level 2), both on their face."""
    return [{'key': '1', 'layer': 1, 'name': 'L1_metal', 'include': True, 'model': model, 'elevation': 0,
             'thickness': thickness, 'material': 'pec'},
            {'key': '1001', 'layer': 1001, 'name': 'L2_metal', 'include': True, 'model': model, 'elevation': 0,
             'thickness': thickness, 'material': 'pec'}]
