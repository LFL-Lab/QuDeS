"""ImportedPolygons: the GDS import's Qiskit Metal component for geometry the Metal library has no part for."""
import json

from shapely.geometry import Polygon

from qiskit_metal import draw
from qiskit_metal.toolbox_python.attr_dict import Dict
from qiskit_metal.qlibrary.core import QComponent

_HELPER_PREFIX = 'helper:'
_CUTOUT_DATATYPE = '1'  # a role "n/1" is a ground cut-out on layer n


def _role_layer(role):
    """Return (layer, subtract, helper) of a shape role such as "1/0", "1/1" or "helper:15/0"."""
    helper = role.startswith(_HELPER_PREFIX)
    layer_and_datatype = role[len(_HELPER_PREFIX):] if helper else role
    layer, _, datatype = layer_and_datatype.partition('/')
    subtract = not helper and datatype == _CUTOUT_DATATYPE
    return int(layer), subtract, helper


class ImportedPolygons(QComponent):
    r"""Polygons kept as they were drawn (made by the QuDeS GDS import for geometry the Metal library does not have).

    The component has no pins. Its single option, ``shapes``, is JSON text

        {"shapes": [{"role": "1/0", "polygons": [[hull, hole, ...], ...]}, ...]}

    A ring is ``[[x, y], ...]`` in micrometers relative to the component's position. ``role`` is ``"n/0"`` for metal on
    layer n, ``"n/1"`` for a ground cut-out (``subtract``) on layer n, and ``"helper:L/D"`` for geometry that is drawn but
    not simulated.

    Default Options:
        * shapes: '{}' -- the polygons, as above
    """

    default_options = Dict(shapes='{}')

    def make(self):
        """Draw every polygon, turned by the orientation and moved to the position, grouped by layer and kind."""
        p = self.p
        unit = self.design.parse_value('1um')
        groups = {}
        for item in json.loads(self.options.shapes or '{}').get('shapes', []):
            role = item['role']
            geoms = {}
            for k, rings in enumerate(item['polygons']):
                shell = [(x * unit, y * unit) for x, y in rings[0]]
                holes = [[(x * unit, y * unit) for x, y in ring] for ring in rings[1:]]
                poly = draw.rotate(Polygon(shell, holes), p.orientation, origin=(0, 0))
                geoms[f'poly_{k}'] = draw.translate(poly, p.pos_x, p.pos_y)
            group = groups.setdefault(_role_layer(role), {})
            group.update({f'{role}_{name}': geom for name, geom in geoms.items()})
        for (layer, subtract, helper), geoms in groups.items():
            self.add_qgeometry('poly', geoms, subtract=subtract, helper=helper, layer=layer)
