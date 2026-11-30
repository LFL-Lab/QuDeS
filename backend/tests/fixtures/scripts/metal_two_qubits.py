from qiskit_metal import designs, Dict
from qiskit_metal.qlibrary.core import QComponent
from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket
from qiskit_metal.qlibrary.tlines.meandered import RouteMeander
from qiskit_metal import draw

design = designs.DesignPlanar()
design.chips.main.size.size_x = '6mm'
design.chips.main.size.size_y = '4mm'
q1 = TransmonPocket(design, 'Q1', options=dict(pos_x='-1.5mm', pos_y='0mm', pad_width='400um',
                    connection_pads=dict(a=dict(loc_W=+1, loc_H=+1))))
q2 = TransmonPocket(design, 'Q2', options=dict(pos_x='1.5mm', pos_y='0mm', orientation='180',
                    connection_pads=dict(b=dict(loc_W=+1, loc_H=+1))))
RouteMeander(design, 'bus', options=dict(pin_inputs=Dict(start_pin=Dict(component='Q1', pin='a'), end_pin=Dict(component='Q2', pin='b')),
             total_length='5mm', fillet='50um', trace_width='12um'))


class Marker(QComponent):
    default_options = Dict(size='100um')

    def make(self):
        p = self.p
        r = draw.rectangle(p.size, p.size, p.pos_x, p.pos_y)
        self.add_qgeometry('poly', dict(r=r), layer=1)


Marker(design, 'mark', options=dict(pos_x='0mm', pos_y='1.5mm'))
