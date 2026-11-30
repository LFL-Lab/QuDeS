"""The gdswell engine's own cell library, built straight from gdswell's components.

gdswell ships plain geometry cells (``gdswell.components``): straights, bends, an S-bend, a coupler, rectangles,
circles and text. They take a cross-section or a layer object, which the Design tab cannot edit, so the cells below
wrap each one with plain numbers instead: the coplanar waveguide's width and gap in um and an integer GDS layer. One
more cell, ``launcher``, is a wire-bond pad tapering to the waveguide, drawn as polygons.

The coplanar waveguide follows the layer roles the rest of the app reads (layout_export.py): the center conductor is
drawn metal on ``(layer, 0)`` and its two gaps are cut out of the ground on ``(layer, 1)``.

Waveguide ports are named ``o1`` (start) and ``o2`` (end), as in gdsfactory's cells, and the coupler's are ``o1`` to
``o4``. The engine builds the cells with :func:`make_cells`, and a generated design script carries the same source
(:func:`source`), so it runs with gdswell alone.
"""
from __future__ import annotations

# The library in gdswell's form, executed with ``gw`` (the gdswell module) in scope. This text is copied into generated
# scripts as it is.
SOURCE = '''
import klayout.db as _kdb
from gdswell.components.bend_circular import bend_circular as _gw_bend_circular
from gdswell.components.bend_s import bend_s as _gw_bend_s
from gdswell.components.circle import circle as _gw_circle
from gdswell.components.coupler import coupler as _gw_coupler
from gdswell.components.rectangle import rectangle as _gw_rectangle
from gdswell.components.straight import straight as _gw_straight
from gdswell.components.text import text as _gw_text

CPW_WIDTH = 10.0  # um, center conductor of the default coplanar waveguide
CPW_GAP = 6.0  # um, each gap between the center conductor and the ground
_ENDS = {'0': 'o1', '1': 'o2'}  # gdswell's port names on a waveguide -> the library's


def cpw(width: float = CPW_WIDTH, gap: float = CPW_GAP, layer: int = 1) -> gw.CrossSection:
    """Coplanar waveguide: the center conductor on (layer, 0), its two gaps cut out of the ground on (layer, 1)."""
    metal = gw.Layer(layer, 0)
    cut = gw.Layer(layer, 1)
    offset = (width + gap) / 2
    return gw.CrossSection((
        gw.LayerSection('conductor', metal, width),
        gw.LayerSection('gap_pos', cut, gap, offset),
        gw.LayerSection('gap_neg', cut, gap, -offset),
    ))


def _wrapped(inner: gw.Cell, names: dict) -> gw.Cell:
    """A new cell holding `inner`, with its ports renamed by `names` ({gdswell's name: the library's})."""
    c = gw.Cell()
    ref = c.add_ref(inner)
    for old, new in names.items():
        c.add_port(ref[old].renamed(new))
    return c


@gw.cell
def straight(length: float = 100.0, width: float = CPW_WIDTH, gap: float = CPW_GAP, layer: int = 1) -> gw.Cell:
    """Straight coplanar waveguide along x, from o1 to o2."""
    return _wrapped(_gw_straight(cross_section=cpw(width, gap, layer), length=length), _ENDS)


@gw.cell
def bend_circular(radius: float = 100.0, angle: float = 90.0, width: float = CPW_WIDTH, gap: float = CPW_GAP,
                  layer: int = 1) -> gw.Cell:
    """Circular coplanar-waveguide bend from o1 to o2; the angle is in degrees, a multiple of 90."""
    return _wrapped(_gw_bend_circular(cross_section=cpw(width, gap, layer), radius=radius, angle=angle), _ENDS)


@gw.cell
def bend_s(length: float = 200.0, offset: float = 50.0, width: float = CPW_WIDTH, gap: float = CPW_GAP,
           layer: int = 1) -> gw.Cell:
    """Smooth coplanar-waveguide S-bend from o1 to o2: `length` along x and `offset` across, both in um."""
    return _wrapped(_gw_bend_s(cross_section=cpw(width, gap, layer), width=length, height=offset), _ENDS)


@gw.cell
def coupler(length: float = 200.0, spacing: float = 40.0, width: float = CPW_WIDTH, gap: float = CPW_GAP,
            layer: int = 1) -> gw.Cell:
    """Two parallel coplanar waveguides `spacing` um apart center to center: o1 to o2 on top, o3 to o4 below."""
    inner = _gw_coupler(cross_section=cpw(width, gap, layer), length=length, gap=spacing)
    return _wrapped(inner, {'w0': 'o1', 'e0': 'o2', 'w1': 'o3', 'e1': 'o4'})


@gw.cell
def launcher(pad_width: float = 250.0, pad_length: float = 250.0, pad_gap: float = 120.0, taper_length: float = 300.0,
             width: float = CPW_WIDTH, gap: float = CPW_GAP, layer: int = 1) -> gw.Cell:
    """Wire-bond pad tapering to a coplanar waveguide, which leaves at port o1 (the origin, facing +x)."""
    back = -(taper_length + pad_length)
    metal = [(back, -pad_width / 2), (-taper_length, -pad_width / 2), (0.0, -width / 2),
             (0.0, width / 2), (-taper_length, pad_width / 2), (back, pad_width / 2)]
    outer_half = pad_width / 2 + pad_gap
    line_half = width / 2 + gap
    outline = [(back - pad_gap, -outer_half), (-taper_length, -outer_half), (0.0, -line_half),
               (0.0, line_half), (-taper_length, outer_half), (back - pad_gap, outer_half)]

    c = gw.Cell()
    dbu = c.kdb.layout().dbu  # um per database unit

    def region(points):
        return _kdb.Region(_kdb.DPolygon([_kdb.DPoint(x, y) for x, y in points]).to_itype(dbu))

    c.kdb.shapes(c.layer(gw.Layer(layer, 0))).insert(region(metal))
    c.kdb.shapes(c.layer(gw.Layer(layer, 1))).insert(region(outline) - region(metal))
    c.add_port(gw.Port('o1', (0.0, 0.0), 0, cpw(width, gap, layer)))
    return c


def rectangle(width: float = 100.0, height: float = 100.0, layer: int = 1, datatype: int = 0) -> gw.Cell:
    """Rectangle with its lower-left corner at the origin, on (layer, datatype)."""
    return _gw_rectangle(layer=gw.Layer(layer, datatype), width=width, height=height)


def circle(radius: float = 50.0, layer: int = 1, datatype: int = 0) -> gw.Cell:
    """Disk centered on the origin, on (layer, datatype)."""
    return _gw_circle(layer=gw.Layer(layer, datatype), radius=radius)


def text(text: str = 'TEXT', size: float = 50.0, layer: int = 1, datatype: int = 0) -> gw.Cell:
    """Text in gdswell's bitmap font, `size` um tall, on (layer, datatype)."""
    return _gw_text(text=text, layer=gw.Layer(layer, datatype), size=size)


CELLS = {
    'straight': straight,
    'bend_circular': bend_circular,
    'bend_s': bend_s,
    'coupler': coupler,
    'launcher': launcher,
    'rectangle': rectangle,
    'circle': circle,
    'text': text,
}
'''


def source() -> str:
    """Return the library's source for a generated gdswell script, which must import gdswell as ``gw`` first."""
    return SOURCE


def make_cells() -> dict:
    """Define the library and return its cell functions by name. A generated script gets the same text."""
    import gdswell as gw

    namespace: dict = {'gw': gw}
    exec(SOURCE, namespace)  # noqa: S102 - our own constant
    return dict(namespace['CELLS'])
