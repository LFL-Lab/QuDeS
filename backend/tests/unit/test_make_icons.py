"""launcher/make_icons.py: draws the app icon and writes every file the app and its installers use.

The icon is a "Q" for QuDeS on a dark blue rounded tile (#17306b): a white ring (the chip loop) with a gap at the lower
right (45 degrees clockwise from +x) where the Q's tail would be; inside the ring a light-blue triangular finite-element
mesh that is twice as fine, and yellow, near the gap; in the gap a Josephson junction drawn as a boxed X.

It is drawn twice from the same geometry (a 64 x 64 design box):
- svg()  - the web favicon (frontend/public/favicon.svg), viewBox 0 0 64 64;
- draw() - a 1024 px raster tile with macOS-style margins and a soft shadow, drawn at 2x and downsampled.

`python launcher/make_icons.py` (main) writes favicon.svg and, in launcher/icons: app.png (1024 px), app-256.png (the
window icon on macOS / Linux), qudes.ico (16 to 256 px, the Windows shortcut and window icon) and app.icns (macOS).

The mesh: `_mesh(spacing, ...)` joins each node of a triangular lattice to its right, lower-right and lower-left
neighbors, so every edge ends on nodes; the origin is fixed, so the fine mesh (half the spacing) contains every node of
the coarse one. Here main() writes into a temporary folder, never over the shipped icons.
"""
import importlib.util
import math
import re
from pathlib import Path

import pytest
from PIL import Image

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture(scope='module')
def icons():
    spec = importlib.util.spec_from_file_location('qudes_make_icons', ROOT / 'launcher' / 'make_icons.py')
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


@pytest.fixture(scope='module')
def written(icons, tmp_path_factory):
    """main() run once with its output folders moved into tmp."""
    out = tmp_path_factory.mktemp('icons')
    old = icons.OUT, icons.FAVICON
    icons.OUT, icons.FAVICON = out / 'icons', out / 'favicon.svg'
    try:
        icons.main()
    finally:
        icons.OUT, icons.FAVICON = old
    return out


def test_main_writes_the_favicon_and_every_icon_file(written):
    assert sorted(p.name for p in (written / 'icons').iterdir()) == ['app-256.png', 'app.icns', 'app.png', 'qudes.ico']
    assert (written / 'favicon.svg').is_file()


def test_the_raster_icons_have_their_sizes(written):
    with Image.open(written / 'icons' / 'app.png') as im:
        assert im.size == (1024, 1024) and im.mode == 'RGBA'
        assert im.getpixel((0, 0))[3] == 0  # transparent margin around the tile
        assert im.getpixel((512, 160))[3] == 255  # the tile itself is opaque
    with Image.open(written / 'icons' / 'app-256.png') as im:
        assert im.size == (256, 256)


def test_the_windows_ico_holds_every_size_from_16_to_256(written):
    with Image.open(written / 'icons' / 'qudes.ico') as im:
        assert im.format == 'ICO'
        assert set(im.info['sizes']) == {(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)}


def test_the_macos_icns_is_an_icns_file(written):
    assert (written / 'icons' / 'app.icns').read_bytes()[:4] == b'icns'


def test_the_tile_is_the_background_blue(icons, written):
    blue = tuple(int(icons.BG[i:i + 2], 16) for i in (1, 3, 5))
    with Image.open(written / 'icons' / 'app.png') as im:
        assert im.getpixel((150, 512))[:3] == blue  # inside the tile, left of the ring


def test_the_favicon_is_the_same_drawing_in_a_64_box(icons, written):
    svg = (written / 'favicon.svg').read_text(encoding='utf-8')
    assert svg == icons.svg()
    assert svg.startswith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">')
    assert f'fill="{icons.BG}"' in svg and f'stroke="{icons.RING}"' in svg
    assert f'stroke="{icons.MESH}"' in svg and f'stroke="{icons.FINE}"' in svg
    # the junction sits on the ring at 45 degrees, in the gap
    jx, jy = icons._pt(45.0)
    assert f'translate({jx:.2f} {jy:.2f})' in svg
    assert math.isclose(math.hypot(jx - 32, jy - 32), icons.R)


def test_the_ring_leaves_a_gap_around_the_junction(icons):
    svg = icons.svg()
    start, end = re.search(r'<path d="M([\d.]+ [\d.]+) A19\.0 19\.0 0 1 1 ([\d.]+ [\d.]+)"', svg).groups()
    sx, sy = map(float, start.split())
    ex, ey = map(float, end.split())
    to_deg = lambda x, y: math.degrees(math.atan2(y - 32, x - 32)) % 360  # noqa: E731
    assert round(to_deg(sx, sy)) == 45 + 19 and round(to_deg(ex, ey)) == 45 - 19  # the arc runs 64 -> 386 degrees


def test_every_mesh_edge_has_one_lattice_side_and_starts_on_a_node(icons):
    spacing = 7.0
    h = spacing * math.sqrt(3) / 2
    edges = icons._mesh(spacing, 8, 8, 56, 56)
    assert len(edges) % 3 == 0  # three edges per node
    for x0, y0, x1, y1 in edges:
        assert math.isclose(math.hypot(x1 - x0, y1 - y0), spacing)
        j = round(y0 / h)
        assert math.isclose(y0, j * h, abs_tol=1e-9)
        i = (x0 - (j % 2) * spacing / 2) / spacing
        assert math.isclose(i, round(i), abs_tol=1e-9)


def test_the_fine_mesh_contains_every_node_of_the_coarse_one(icons):
    coarse = {(round(x, 6), round(y, 6)) for x, y, _, _ in icons._mesh(7.0, 26, 26, 56, 56)}
    fine = {(round(x, 6), round(y, 6)) for x, y, _, _ in icons._mesh(3.5, 0, 0, 80, 80)}
    assert coarse <= fine
