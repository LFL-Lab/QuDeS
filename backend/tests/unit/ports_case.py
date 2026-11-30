"""A small chip with every kind of port for the mesh tests: a 1 mm chip centered at (1, 1) mm (GDS offset -1000 um), a
100 x 100 um pad in a pocket, a drawn junction on a wire from the pad's top edge to the ground, a lumped port across the
pocket's 50 um gap left of the pad, and a wave port on the chip's left edge (x = 0.5 mm) across the ground."""
from __future__ import annotations

from backend.services import junctions, ports
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, polys, subtract=False):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': polys, 'lines': []}


def design(wave: bool = True, lumped: bool = True, junction: bool = True) -> dict:
    shapes = [_shape(0, 'Q', 'pad', [_sq(0.95, 1.0, 1.05, 1.1)]),
              _shape(1, 'Q', 'pocket', [_sq(0.9, 0.9, 1.1, 1.2)], subtract=True)]
    chips = [{'name': 'main', 'bounds': [0.5, 0.5, 1.5, 1.5]}]
    d = {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
         'ground': compute_ground(chips, shapes), 'components': [{'name': 'Q'}]}
    if junction:
        w, p = junctions.normalize({'wires': [{'id': 'w1', 'width_um': 3, 'points': [[1.0, 1.09], [1.0, 1.21]]}],
                                    'points': [{'id': 'p1', 'name': 'J', 'wire': 'w1', 'pos': [1.0, 1.15],
                                                'length_um': 2}]}, d)
        d = {**d, 'jj_wires': w, 'jj_points': p}
    items = []
    if lumped:
        items.append({'name': 'L1', 'kind': 'lumped', 'method': 'line', 'layer': 1, 'a': [0.95, 1.05],
                      'b': [0.9, 1.05], 'width_um': 10, 'impedance_ohm': 50})
    if wave:
        items.append({'name': 'W1', 'kind': 'wave', 'layer': 1, 'edge': [[0.5, 0.5], [0.5, 1.5]],
                      'center': [0.5, 0.7], 'normal': [1, 0], 'width_um': 100, 'height_um': 100, 'impedance_ohm': 50})
    if items:
        d['ports'] = ports.normalize(items, d)
    return d


SETTINGS = {'model': {'project_name': 'ports', 'substrate_thickness': 100, 'vacuum_above': 100, 'vacuum_below': 100,
                      'layers': [{'layer': 1, 'include': True, 'name': 'metal', 'model': 'sheet', 'elevation': 0,
                                  'thickness': 0, 'material': 'pec'}],
                      'junctions': [{'key': 'jj/J', 'lj': '12nH', 'cj': '2fF', 'rj': ''}]},
            'mesh': {'mesh_min_um': 2, 'mesh_max_um': 100, 'edge_cells': 1, 'growth': 1.0}}
