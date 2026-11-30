"""PinPoint: a Qiskit Metal pin with no metal, a point for a route to end at."""
from qiskit_metal import draw
from qiskit_metal.qlibrary.core import QComponent
from qiskit_metal.toolbox_python.attr_dict import Dict


class PinPoint(QComponent):
    r"""A pin on its own, with no metal: a point to route to (a route's socket centered right above or below a qubit on the
    other chip, say). The pin is at the component's position, facing along its orientation (0: +x): a route leaves it that way.

    Default Options:
        * width: '' -- the width of the pin (of the CPW that ends at it): set it
        * gap: '' -- the gap of the pin (of that CPW): set it
    """

    default_options = Dict(width='', gap='')
    """Default options"""

    TOOLTIP = """A pin with no metal: a point to route to. Set its width and gap to the CPW that ends at it."""
    QUDES_CATEGORY = 'Terminations'

    def make(self):
        """Add the pin, after checking that its width and gap are set."""
        if not (str(self.options.width).strip() and str(self.options.gap).strip()):
            raise ValueError('Set the pin\'s width and gap: the CPW that ends at it.')
        p = self.p
        if p.width <= 0 or p.gap < 0:
            raise ValueError('The pin\'s width must be above 0 and its gap 0 or more.')
        half = p.width / 2.
        line = draw.LineString([(0, half), (0, -half)])  # across the pin, so the pin faces +x before the turn
        line = draw.rotate(line, p.orientation, origin=(0, 0))
        line = draw.translate(line, xoff=p.pos_x, yoff=p.pos_y)
        self.add_pin('pin', line.coords, p.width, gap=p.gap)
