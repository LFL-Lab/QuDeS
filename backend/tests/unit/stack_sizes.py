"""Illustrative chip-stack sizes for the tests (mm unless said). The app has no built-in stack sizes: every test sets its own.

These are made-up numbers for exercising the code, not a process's values.
"""

THICKNESS = 0.5      # a chip's substrate
GAP = 0.012          # a chip over the one below it (the bump height)
BUMP = 0.025         # a bump's diameter (or side)
UBM = 0.034          # the UBM square under a bump
HARDSTOP = 0.08      # a hardstop's side
CLEARANCE = 0.12     # the opening in the metal around a hardstop
HOLE = 0.006         # a flux hole's side
UBM_NM = 120.0       # the UBM film's thickness (nm), as set for Simulate's "Include underbumps"


def bump(fid='B1', x=0.0, y=0.0, chip=None, **over):
    f = {'id': fid, 'kind': 'bump', 'shape': 'round', 'x': x, 'y': y, 'size': BUMP}
    if chip:
        f['chip'] = chip
    return {**f, **over}


def hardstop(fid='H1', x=0.0, y=0.0, chip=None, **over):
    f = {'id': fid, 'kind': 'hardstop', 'shape': 'square', 'x': x, 'y': y, 'size': HARDSTOP}
    if chip:
        f['chip'] = chip
    return {**f, **over}


def hole(hid='F1', x=0.0, y=0.0, chip=None, **over):
    return {'id': hid, 'chip': chip, 'x': x, 'y': y, 'size': HOLE, 'shape': 'square', **over}


# what a document with bumps and hardstops needs besides them
PARTS = {'bump_pads': {'middle': UBM}, 'hardstop_clearance': CLEARANCE}
