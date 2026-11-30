"""Third e2e design: three CPW-like sections end to end on a 1 mm chip, to test the band at a join.

  B  x -0.30..-0.10 mm      A  x -0.10..+0.10 mm      C  x +0.10..+0.30 mm
Each is a 10 um trace (metal) in its own 5 um gap cutout (subtract), all along y = 0, so A's two ends are joins
with B (left, x = -0.1 mm) and with C (right, x = +0.1 mm).
"""
from qiskit_metal import Dict, MetalGUI, designs, draw
from qiskit_metal.qlibrary.core import QComponent


class Section(QComponent):
    """A straight trace from (x0, 0) to (x1, 0) with its gap cutout."""

    default_options = Dict(x0='-0.1mm', x1='0.1mm', trace='10um', gap='5um', layer='1')

    def make(self):
        p = self.p
        line = draw.LineString([(p.x0, 0), (p.x1, 0)])
        self.add_qgeometry('path', {'trace': line}, width=p.trace, layer=p.layer)
        self.add_qgeometry('path', {'cut': line}, width=p.trace + 2 * p.gap, layer=p.layer, subtract=True)


design = designs.DesignPlanar()
design.overwrite_enabled = True
design.chips.main.size.size_x = '1mm'
design.chips.main.size.size_y = '1mm'

Section(design, 'B', options=dict(x0='-0.3mm', x1='-0.1mm'))
Section(design, 'A', options=dict(x0='-0.1mm', x1='0.1mm'))
Section(design, 'C', options=dict(x0='0.1mm', x1='0.3mm'))

print('e2e joined design built')
gui = MetalGUI(design)
gui.rebuild()
gui.autoscale()
