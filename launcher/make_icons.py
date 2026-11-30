"""Draws the app icon and writes it as the web favicon (SVG) plus the launcher's PNG, Windows .ico and
macOS .icns.

The icon is a "Q" for QuDeS: the ring is a chip loop, with a triangular finite-element mesh inside it
(finer, in yellow, around the junction) and a Josephson junction (a boxed X, the circuit symbol) sitting
in the gap at the lower right where the Q's tail would be.

    uv run python launcher/make_icons.py
"""
import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
OUT = HERE / 'icons'
FAVICON = HERE.parent / 'frontend' / 'public' / 'favicon.svg'

# Geometry in a 64 x 64 design box (the SVG viewBox).
BOX = 64
C = (32.0, 32.0)
R = 19.0  # ring radius (center line)
RING_W = 5.0
GAP_DEG = 19.0  # half-gap of the ring around the junction angle
JANG = 45.0  # junction position on the ring, degrees clockwise from +x (lower right)
BG = '#17306b'
RING = '#ffffff'
MESH = '#8fb4ff'
FINE = '#ffe08a'
JJ = '#ffd166'
INNER = R - RING_W / 2


def _pt(deg, r=R):
    a = math.radians(deg)
    return C[0] + r * math.cos(a), C[1] + r * math.sin(a)


def _mesh(spacing, x0, y0, x1, y1):
    """Edges of a triangular mesh built from nodes: each node joins its right, lower-right and lower-left
    neighbors, so all lines meet exactly at nodes. The origin is fixed, so a lattice of half the spacing
    contains every node of the coarse one and its edges lie along the coarse edges."""
    h = spacing * math.sqrt(3) / 2
    out = []
    j0, j1 = int(math.floor(y0 / h)) - 1, int(math.ceil(y1 / h)) + 1
    i0, i1 = int(math.floor(x0 / spacing)) - 2, int(math.ceil(x1 / spacing)) + 2
    for j in range(j0, j1 + 1):
        for i in range(i0, i1 + 1):
            x, y = i * spacing + (j % 2) * spacing / 2, j * h
            out.append((x, y, x + spacing, y))
            out.append((x, y, x + spacing / 2, y + h))
            out.append((x, y, x - spacing / 2, y + h))
    return out


# Edges meet at nodes. The origin is fixed, so the fine mesh contains every node of the coarse one.
COARSE = _mesh(7.0, 8, 8, 56, 56)
FINE_MESH = _mesh(3.5, 26, 26, 56, 56)
JX, JY = _pt(JANG)
FINE_CENTER = (JX - 4.2, JY - 4.2)
FINE_R = 9.0


def svg() -> str:
    a0, a1 = JANG + GAP_DEG, JANG - GAP_DEG + 360
    (x0, y0), (x1, y1) = _pt(a0), _pt(a1)

    def path(lines):
        return ' '.join(f'M{a:.2f} {b:.2f}L{c:.2f} {e:.2f}' for a, b, c, e in lines)

    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {BOX} {BOX}">
<defs>
<clipPath id="in"><circle cx="{C[0]}" cy="{C[1]}" r="{INNER - 0.3:.2f}"/></clipPath>
<clipPath id="fine"><circle cx="{FINE_CENTER[0]:.2f}" cy="{FINE_CENTER[1]:.2f}" r="{FINE_R}"/></clipPath>
</defs>
<rect width="{BOX}" height="{BOX}" rx="13" fill="{BG}"/>
<g clip-path="url(#in)">
<path d="{path(COARSE)}" fill="none" stroke="{MESH}" stroke-width="0.9" stroke-opacity="0.85" stroke-linecap="round"/>
<g clip-path="url(#fine)"><path d="{path(FINE_MESH)}" fill="none" stroke="{FINE}" stroke-width="0.7" stroke-opacity="0.95" stroke-linecap="round"/></g>
</g>
<path d="M{x0:.2f} {y0:.2f} A{R} {R} 0 1 1 {x1:.2f} {y1:.2f}" fill="none" stroke="{RING}" stroke-width="{RING_W}" stroke-linecap="butt"/>
<g transform="translate({JX:.2f} {JY:.2f})">
<rect x="-3.2" y="-3.2" width="6.4" height="6.4" rx="1" fill="{BG}" stroke="{JJ}" stroke-width="1.2"/>
<path d="M-3.2 -3.2L3.2 3.2M3.2 -3.2L-3.2 3.2" stroke="{JJ}" stroke-width="1.1" stroke-linecap="round"/>
</g>
</svg>
'''


def draw() -> Image.Image:
    """The same drawing as svg(), rasterized: a 1024 px tile with macOS-style margins and a soft shadow."""
    S = 1024
    W = S * 2  # draw at 2x and downsample for smooth edges
    margin, radius = 92 * 2, 190 * 2
    k = (W - 2 * margin) / BOX

    def t(x, y):
        return margin + x * k, margin + y * k

    art = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    d = ImageDraw.Draw(art)
    d.rounded_rectangle([margin, margin, W - margin, W - margin], radius=radius, fill=BG)

    def ellipse_mask(cx, cy, r):
        m = Image.new('L', (W, W), 0)
        (px, py), pr = t(cx, cy), r * k
        ImageDraw.Draw(m).ellipse([px - pr, py - pr, px + pr, py + pr], fill=255)
        return m

    def lines_layer(lines, color, width, alpha, mask):
        layer = Image.new('RGBA', (W, W), (0, 0, 0, 0))
        ld = ImageDraw.Draw(layer)
        for a, b, c, e in lines:
            ld.line([t(a, b), t(c, e)], fill=color, width=max(1, round(width * k)))
        layer.putalpha(Image.eval(layer.getchannel('A'), lambda v: v * alpha // 255))
        masked = Image.new('RGBA', (W, W), (0, 0, 0, 0))
        masked.paste(layer, (0, 0), mask)
        return masked

    inner_mask = ellipse_mask(C[0], C[1], INNER - 0.3)
    art.alpha_composite(lines_layer(COARSE, MESH, 0.9, 217, inner_mask))
    fine_mask = Image.new('L', (W, W), 0)
    fine_mask.paste(ellipse_mask(*FINE_CENTER, FINE_R), (0, 0), inner_mask)
    art.alpha_composite(lines_layer(FINE_MESH, FINE, 0.7, 242, fine_mask))

    # Ring: an arc from the end of the gap round to its start (PIL angles run clockwise from +x as well).
    (cx, cy), rr = t(*C), R * k
    d.arc([cx - rr, cy - rr, cx + rr, cy + rr], JANG + GAP_DEG, JANG - GAP_DEG + 360, fill=RING,
          width=round(RING_W * k))

    # Junction: a boxed X straddling the gap.
    jx, jy = t(JX, JY)

    def rot(x, y):
        return jx + x * k, jy + y * k  # upright, so the X stays an X

    box = [rot(-3.2, -3.2), rot(3.2, -3.2), rot(3.2, 3.2), rot(-3.2, 3.2)]
    d.polygon(box, fill=BG)
    d.line(box + [box[0]], fill=JJ, width=round(1.2 * k), joint="curve")
    d.line([rot(-3.2, -3.2), rot(3.2, 3.2)], fill=JJ, width=round(1.1 * k))
    d.line([rot(3.2, -3.2), rot(-3.2, 3.2)], fill=JJ, width=round(1.1 * k))

    art = art.resize((S, S), Image.LANCZOS)
    shadow = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    m, rad = 92, 190
    ImageDraw.Draw(shadow).rounded_rectangle([m, m + 14, S - m, S - m + 14], radius=rad, fill=(0, 0, 0, 110))
    shadow = shadow.filter(ImageFilter.GaussianBlur(18))
    shadow.alpha_composite(art)
    return shadow


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    FAVICON.write_text(svg(), encoding='utf-8')
    img = draw()
    img.save(OUT / 'app.png')
    img.resize((256, 256), Image.LANCZOS).save(OUT / 'app-256.png')
    img.save(OUT / 'qudes.ico', sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    img.save(OUT / 'app.icns')
    print('wrote', FAVICON.name, 'and', ', '.join(sorted(p.name for p in OUT.iterdir())))


if __name__ == '__main__':
    main()
