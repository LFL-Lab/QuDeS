"""JunctionCircuit: the app's own Qiskit Metal part for a junction structure, drawn by ``jj_circuit``."""
import copy
import json
import sys
from pathlib import Path

from shapely import affinity
from shapely.geometry import LineString, MultiPolygon

from qiskit_metal.toolbox_python.attr_dict import Dict
from qiskit_metal.qlibrary.core import QComponent

try:
    from backend.services import jj_circuit
except ImportError:
    # Run outside the app, as a saved script does. This file is in backend/services/layout/metal_internal, so the
    # app's folder, the one that holds backend/, is four levels up.
    sys.path.append(str(Path(__file__).resolve().parents[4]))
    from backend.services import jj_circuit

TEMPLATES = ('single', 'squid', 'custom')
_UNITS_UM = jj_circuit.UNIT_UM  # micrometers per unit


def _plain(value):
    """Return `value` as plain dicts and lists. Metal keeps nested options as its own Dict."""
    return json.loads(json.dumps(value, default=str))


def _um_value(value):
    """Return a template setting as the junction circuit takes it, with lengths in micrometers.

    A length written with a unit ('2um', '300nm') becomes a number of micrometers. Anything else (a flag, a word) is
    passed on as it is.
    """
    if not isinstance(value, str):
        return value
    text = value.strip().lower()
    for unit, scale in _UNITS_UM.items():
        if text.endswith(unit):
            try:
                return float(text[:-len(unit)]) * scale
            except ValueError:
                return value
    return value


class JunctionCircuit(QComponent):
    r"""A junction circuit: Josephson junctions of any shape, as pads on metal edges, wires between them and junctions on the wires.

    The geometry is the app's one model of a junction structure (backend/services/jj_circuit.py), so the Design tab, GDS 4 Fab
    and Simulate all draw the same thing. A circuit is a spec in micrometers in the component's own frame (its origin on
    pos_x / pos_y, turned by orientation):

    * pads, each on a metal edge: ``at`` the origin of its frame on the edge, ``dir`` (degrees) pointing from the metal out
      into the gap. Each pad is a box of the user's sizes (inset, back, side, shift), with an optional cut-out in the base
      metal (a polygon the user defines, a ring of [u, v] points in the pad's frame) and an optional triangle;
    * wires, each a line of its own width through its points;
    * junctions on the wires, each a taper, a finger and a gap, with the user's finger width, lengths and gap.

    No size is built in. ``template`` picks how the spec is made: 'single' (one junction across a metal gap), 'squid' (a loop
    with a junction in each arm), each drawn from ``settings`` (the template's settings in micrometers; every one starts empty
    and the build says which are still to be set), or 'custom', which is ``spec`` as drawn by hand (the Design tab's
    junction circuit editor writes it; it can be edited as JSON too).

    What it draws: the pads, triangles, wires, tapers and fingers in Metal's junction table on ``jj_layer`` (11 by default);
    each junction's taper, finger and gap traced as one shape on ``device_layer`` (12 by default), in the same table; and
    the cut-outs, subtracted from the base metal on ``layer``, through the metal of any component they sit on as well
    (QUDES_CUTS_METAL). Pins: ``pad_<id>`` on each pad's ``at``, pointing out of the metal into the
    gap, so a pad snaps onto a metal edge (as an edge pin does).

    Default Options:
        * template: 'single' -- 'single', 'squid' or 'custom'
        * settings: {} -- The template's settings, in micrometers (all to be set: the junction and pad sizes, the metal gap, the cut-out, the triangles)
        * spec: {} -- template 'custom': the circuit drawn by hand, {pads, wires, junctions} in micrometers in this frame
        * jj_layer: '11' -- The layer of the junction metal
        * device_layer: '12' -- The layer of the shape tracing each junction's taper, finger and gap
        * layer: '1' -- The base metal the cut-outs are taken out of
    """

    default_options = Dict(
        template='single',
        settings=Dict(),
        spec=Dict(),
        jj_layer='11',
        device_layer='12',
        layer='1',
    )

    # The app's own part (backend/services/layout/metal_internal), listed in the library under Junctions.
    QUDES_CATEGORY = 'Junctions'
    # The Design tab offers the template as a choice and shows each template's settings, all empty for the user to set.
    QUDES_SELECT = {'template': list(TEMPLATES)}
    QUDES_PARAM_INFO = {'settings': {'template_defaults': {name: jj_circuit.defaults(name)
                                                           for name in TEMPLATES if name != 'custom'}}}
    # Its cut-outs go through the metal of a component they sit on (a qubit's arm), not only the ground
    # (layout/metal_cut.py).
    QUDES_CUTS_METAL = True

    component_metadata = Dict(short_name='JJC', _qgeometry_table_junction='True', _qgeometry_table_poly='True')

    def resolved(self):
        """Return the circuit's spec in micrometers, in this component's frame.

        That is its template drawn with its settings, or the spec drawn by hand. A custom circuit with nothing drawn
        yet returns None.
        """
        name = str(self.options.get('template') or 'custom').strip().lower()
        if name not in TEMPLATES:
            raise jj_circuit.CircuitError(f'Unknown junction template "{name}"; use one of {", ".join(TEMPLATES)}.')
        if name == 'custom':
            spec = _plain(self.options.get('spec') or {})
            if not spec.get('pads') and not spec.get('wires'):
                return None
            return jj_circuit.resolve('custom', None, spec)
        settings = {k: _um_value(v) for k, v in _plain(self.options.get('settings') or {}).items()}
        return jj_circuit.resolve(name, settings, None)

    def make(self):
        """Draw the junction metal, the device-layer outlines, the cut-outs and one pin per pad."""
        p = self.p
        spec = self.resolved()
        empty = {'pads': [], 'wires': [], 'junctions': []}
        # The build tells the Design tab the spec it drew: the junction circuit editor draws on it, and Convert to
        # custom copies it.
        self.qudes_info = {'spec': copy.deepcopy(spec) if spec is not None else empty}
        if spec is None:
            return
        um = float(self.design.parse_value('1um'))

        def place(g):
            """Turn micrometers in this frame into design units on the chip."""
            g = affinity.scale(g, um, um, origin=(0, 0))
            turned = affinity.rotate(g, float(p.orientation), origin=(0, 0))
            return affinity.translate(turned, float(p.pos_x), float(p.pos_y))

        def pieces(shapes):
            """Return one polygon per name, placed. A wire a junction cuts in two becomes two pieces."""
            out = {}
            for name, g in shapes.items():
                g = place(g)
                if g.is_empty:
                    continue
                parts = list(g.geoms) if isinstance(g, MultiPolygon) else [g]
                if len(parts) == 1:
                    out[name] = parts[0]
                else:
                    out.update({f'{name}_{i}': part for i, part in enumerate(parts)})
            return out

        fab = jj_circuit.fab(spec)
        # The cut-outs come out in the order of the pads that have one.
        with_cut = [pad for pad in spec['pads'] if pad['cutout']]
        cuts = {f'cutout_{pad["id"]}': g for pad, g in zip(with_cut, fab['cut'])}

        for pad in spec['pads']:
            # Half the cut-out's open side on the edge, or half the pad's width when it has no cut-out.
            half = jj_circuit.pad_mouth(pad)
            # The pin sits on the pad's edge point and points out of the metal into the gap (dir), as an edge pin does.
            across = LineString([(0, half), (0, -half)])
            pin = affinity.translate(affinity.rotate(across, pad['dir'], origin=(0, 0)), *pad['at'])
            self.add_pin(f'pad_{pad["id"]}', list(place(pin).coords), width=2 * half * um, input_as_norm=False)
        metal, device = pieces(fab['metal']), pieces(fab['device'])
        if metal:
            self.add_qgeometry('junction', metal, width=0, layer=int(float(p.jj_layer)))
        if device:
            self.add_qgeometry('junction', device, width=0, layer=int(float(p.device_layer)))
        if cuts:
            self.add_qgeometry('poly', pieces(cuts), subtract=True, layer=int(float(p.layer)))
