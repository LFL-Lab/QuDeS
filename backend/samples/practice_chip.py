"""Practice chip for the in-app tutorials (Tutorials tab -> Open practice design).

2 mm x 2 mm chip: a TransmonPocket Q1 at the origin and a short CPW feed
('feed', a custom component defined below) from the chip's left edge
(x = -1 mm) towards the qubit. It gives the tutorials

- components to select (Q1, feed),
- a pad edge facing ground for a lumped port (Q1's top pad),
- a CPW end on the chip boundary for a wave port (feed at x = -1 mm, y = 0),
- room above Q1's top pad to draw a junction wire into the ground plane.

Keep the geometry in step with frontend/e2e/fixtures/e2e_design.py: the tutorial
automation (frontend/e2e/tutorials.spec.js) clicks at these coordinates.
"""
from qiskit_metal import Dict, MetalGUI, designs, draw
from qiskit_metal.qlibrary.core import QComponent
from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket


class Feedline(QComponent):
    """A straight CPW from (x0, 0) to (x1, 0): trace + its gap cut."""

    default_options = Dict(x0='-1mm', x1='-0.45mm', width='10um', gap='6um', layer='1')

    def make(self):
        p = self.p
        line = draw.LineString([(p.x0, 0), (p.x1, 0)])
        self.add_qgeometry('path', {'trace': line}, width=p.width, layer=p.layer)
        self.add_qgeometry('path', {'cut': line}, width=p.width + 2 * p.gap, subtract=True, layer=p.layer)


design = designs.DesignPlanar()
design.overwrite_enabled = True
design.chips.main.size.size_x = '2mm'
design.chips.main.size.size_y = '2mm'

# Top pad: x -227.5..227.5 um, y 15..105 um; pocket 650 x 650 um around the origin.
q1 = TransmonPocket(design, 'Q1', options=dict(pos_x='0mm', pos_y='0mm', pad_width='455um', pad_height='90um',
                                               pad_gap='30um', pocket_width='650um', pocket_height='650um',
                                               connection_pads=dict()))
feed = Feedline(design, 'feed')

print('practice design built')
gui = MetalGUI(design)
gui.rebuild()
gui.autoscale()
