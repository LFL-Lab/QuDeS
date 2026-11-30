"""A tiny route taper written for the tests (QUDES_TAPER = True): the app ships no taper, the user defines one. Its sizes
are illustrative, not a process's.

``install(tmp_path, monkeypatch)`` writes it into a custom-components folder of the test's own and points the Metal
library at it; ``remove()`` forgets the imported module afterwards.
"""
from __future__ import annotations

import sys
import textwrap

from backend.services.layout import metal_custom

TAPER = '''
from qiskit_metal import draw
from qiskit_metal.qlibrary.core import QComponent
from qiskit_metal.toolbox_python.attr_dict import Dict


class QtTaper(QComponent):
    """A straight CPW piece whose trace width and gap change linearly from pin start to pin end."""
    QUDES_TAPER = True
    default_options = Dict(length='12um', trace_width_start='4um', trace_gap_start='3um',
                           trace_width_end='7um', trace_gap_end='5um')

    def make(self):
        self.draw_taper(self.p, self.p.length)

    def draw_taper(self, p, n):
        ws, gs, we, ge = p.trace_width_start / 2, p.trace_gap_start, p.trace_width_end / 2, p.trace_gap_end
        trace = draw.Polygon([(0, -ws), (n, -we), (n, we), (0, ws)])
        gap = draw.Polygon([(0, -ws - gs), (n, -we - ge), (n, we + ge), (0, ws + gs)])
        start = draw.LineString([(0, -ws), (0, ws)])  # facing -x
        end = draw.LineString([(n, we), (n, -we)])  # facing +x
        items = draw.rotate([trace, gap, start, end], p.orientation, origin=(0, 0))
        trace, gap, start, end = draw.translate(items, xoff=p.pos_x, yoff=p.pos_y)
        self.add_qgeometry('poly', dict(trace=trace), layer=p.layer)
        self.add_qgeometry('poly', dict(gap=gap), subtract=True, layer=p.layer)
        self.add_pin('start', start.coords, p.trace_width_start, gap=p.trace_gap_start)
        self.add_pin('end', end.coords, p.trace_width_end, gap=p.trace_gap_end)


class QtNamedTaper(QtTaper):
    """The same taper, its length under an option name of its own (QUDES_TAPER_OPTIONS maps it)."""
    QUDES_TAPER_OPTIONS = {'length': 'run'}
    default_options = Dict(run='12um')

    def make(self):
        self.draw_taper(self.p, self.p.run)


class QtNotATaper(QComponent):
    """Says it is a taper but has none of the options."""
    QUDES_TAPER = True
    default_options = Dict(width='5um')

    def make(self):
        pass
'''


def install(tmp_path, monkeypatch):
    """The taper classes in a folder of the test's own, the only custom components; returns the folder."""
    folder = tmp_path / 'metal'
    folder.mkdir()
    (folder / 'qudes_t_taper.py').write_text(textwrap.dedent(TAPER), encoding='utf-8')
    monkeypatch.setattr(metal_custom, 'custom_dirs', lambda: [metal_custom.INTERNAL_DIR, folder])
    return folder


def remove():
    sys.modules.pop('qudes_t_taper', None)
