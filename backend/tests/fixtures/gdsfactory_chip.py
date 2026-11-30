"""Sample gdsfactory design: a CPW-like straight with an etch gap, one component placed beside another."""
import gdsfactory as gf

gf.gpdk.PDK.activate()

M1_DRAW, M1_ETCH = (1, 0), (1, 1)


@gf.cell
def pad(width: float = 100.0, height: float = 60.0) -> gf.Component:
    c = gf.Component()
    c.add_polygon([(0, 0), (width, 0), (width, height), (0, height)], layer=M1_DRAW)
    c.add_polygon([(-20, -20), (width + 20, -20), (width + 20, height + 20), (-20, height + 20)], layer=M1_ETCH)
    c.add_port(name='o1', center=(width, height / 2), width=10.0, orientation=0, layer=M1_DRAW)
    c.add_port(name='o2', center=(0, height / 2), width=10.0, orientation=180, layer=M1_DRAW)
    return c


design = gf.Component('design')
a = design.add_ref(pad(), name='A')
b = design.add_ref(pad(width=50.0), name='B')
b.connect('o2', a.ports['o1'])
QUDES_CHIP = {'size_x': 1.0, 'size_y': 0.5}
