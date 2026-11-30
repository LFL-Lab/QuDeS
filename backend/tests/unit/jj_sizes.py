"""Illustrative junction-circuit sizes for the tests (um). The app has no built-in sizes: every test sets its own.

These are made-up numbers for exercising the code, not a process's values.
"""

# a pad's cut-out in its frame (u out of the metal into the gap, v along the edge): a slot 2.5 deep and 5 tall, 1.5 behind
# the edge, reached by a neck 1.6 tall open on the edge
RING = [[0.0, -0.8], [-1.5, -0.8], [-1.5, -2.5], [-4.0, -2.5], [-4.0, 2.5], [-1.5, 2.5], [-1.5, 0.8], [0.0, 0.8]]

JUNCTION = {'width': 0.3, 'finger_length': 1.0, 'taper_length': 0.5, 'gap': 0.2}
PAD = {'inset': 1.0, 'back': 3.0, 'side': 3.0, 'shift': 0.0}
TRIANGLE = {'base': 6.0, 'height': 4.0, 'overlap': 9.0, 'shift': 0.0}
WIRE = 1.5

SINGLE = {'junction_offset': 0.0, 'junction_gap': 0.2, 'junction_width': 0.3, 'finger_length': 1.0, 'taper_length': 0.5,
          'lead_width': 1.5, 'wire_width': 1.5, 'pad_inset': 1.0, 'pad_back': 3.0, 'pad_side': 3.0, 'cutout': RING,
          'triangle_sides': 'both', 'triangle_base': 6.0, 'triangle_height': 4.0, 'triangle_overlap': 9.0}
SQUID = {**{k: v for k, v in SINGLE.items() if k != 'junction_width'}, 'junction_width_a': 0.3, 'junction_width_b': 0.25,
         'loop_length': 10.0, 'loop_width': 14.0}
GAP = 30.0  # the metal gap the tests' templates are drawn across


def single(**over):
    return {**SINGLE, 'metal_gap': GAP, **over}


def squid(**over):
    return {**SQUID, 'metal_gap': GAP, **over}


def settings(name: str, **over) -> dict:
    return single(**over) if name == 'single' else squid(**over)
