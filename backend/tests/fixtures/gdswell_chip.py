"""Sample gdswell design: two pads with a gap cut-out (a crude qubit) and a CPW
stub, connected port to port."""
import gdswell as gw

M1_DRAW, M1_ETCH = gw.Layer(1, 0), gw.Layer(1, 1)
cpw = gw.CrossSection((gw.LayerSection('conductor', M1_DRAW, width=10.0),
                       gw.LayerSection('gap', M1_ETCH, width=30.0)))


@gw.cell
def pads(width: float = 200.0, height: float = 100.0, gap: float = 30.0) -> gw.Cell:
    c = gw.Cell()
    c.add_polygon([(-width - gap / 2, -height / 2), (-gap / 2, -height / 2), (-gap / 2, height / 2), (-width - gap / 2, height / 2)], M1_DRAW)
    c.add_polygon([(gap / 2, -height / 2), (width + gap / 2, -height / 2), (width + gap / 2, height / 2), (gap / 2, height / 2)], M1_DRAW)
    c.add_polygon([(-width - gap, -height / 2 - gap), (width + gap, -height / 2 - gap), (width + gap, height / 2 + gap), (-width - gap, height / 2 + gap)], M1_ETCH)
    c.add_port(gw.Port('feed', (width + gap, 0), 0, cpw))
    return c


@gw.cell
def stub(length: float = 300.0) -> gw.Cell:
    c = gw.Cell()
    c.add_polygon([(0, -5), (length, -5), (length, 5), (0, 5)], M1_DRAW)
    c.add_polygon([(0, -20), (length, -20), (length, 20), (0, 20)], M1_ETCH)
    c.add_port(gw.Port('a', (0, 0), 180, cpw))
    c.add_port(gw.Port('b', (length, 0), 0, cpw))
    return c


design = gw.Cell()
q1 = design.add_ref(pads(), origin=(0, 0))
line = design.add_ref_connected(stub(), 'a', q1.get('feed'))
QUDES_CHIP = (2.0, 1.0)
