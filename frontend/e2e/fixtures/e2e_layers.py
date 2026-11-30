"""Second e2e design: 3 components on 2 layers, with overlapping metal.

  Q1     TransmonPocket at (-0.5 mm, 0), layer 1 (top pad y 15..105 um, x -727.5..-272.5 um)
  Q2     TransmonPocket at (+0.5 mm, 0), layer 2
  strap  a 30 um wide bar (custom Bar class) on layer 1 across Q1's top pad, at y = 60 um,
         x -600..-400 um: it lies inside Q1's pad, so Unite / Subtract have real overlap
  wire2  a 10 um bar on layer 2 at y = -0.5 mm (only there so layer 2 has a second component)
"""
from qiskit_metal import Dict, MetalGUI, designs, draw
from qiskit_metal.qlibrary.core import QComponent
from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket


class Bar(QComponent):
    """A straight metal bar (a path) from (x0, y) to (x1, y)."""

    default_options = Dict(x0='-0.1mm', x1='0.1mm', y='0mm', width='30um', layer='1')

    def make(self):
        p = self.p
        self.add_qgeometry('path', {'bar': draw.LineString([(p.x0, p.y), (p.x1, p.y)])}, width=p.width, layer=p.layer)


design = designs.DesignPlanar()
design.overwrite_enabled = True
design.chips.main.size.size_x = '2mm'
design.chips.main.size.size_y = '2mm'

common = dict(pad_width='455um', pad_height='90um', pad_gap='30um', pocket_width='650um', pocket_height='650um',
              connection_pads=dict())
TransmonPocket(design, 'Q1', options=dict(pos_x='-0.5mm', pos_y='0mm', layer='1', **common))
TransmonPocket(design, 'Q2', options=dict(pos_x='0.5mm', pos_y='0mm', layer='2', **common))
Bar(design, 'strap', options=dict(x0='-0.6mm', x1='-0.4mm', y='0.06mm', width='30um', layer='1'))
Bar(design, 'wire2', options=dict(x0='-0.2mm', x1='0.2mm', y='-0.5mm', width='10um', layer='2'))

print('e2e layers design built')
gui = MetalGUI(design)
gui.rebuild()
gui.autoscale()
