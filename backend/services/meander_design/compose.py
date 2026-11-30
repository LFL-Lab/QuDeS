"""Chen's meander with connecting lines joined in series at its ends.

The meander network is exactly ``services/chen_meander.py``: its N x N L and C, its bends of pi s with the r_bend split,
its probe at the open start of line 0. This module adds only what a drawn resonator has around that profile: lone-CPW
lines of their measured lengths between the probe port and the meander's start (the lead-in), and between the meander's
last straight and the far termination (the tail). Each connecting line is a single CPW of its own w and g, with its own
L and C per length. The tail runs to the short or the open that closes the resonator.

The resonances are the poles of the impedance seen at the probe, found as in ``chen_meander.resonances`` (the rising
zeros of Im Y_in, refined with Brent's method).
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
import skrf as rf
from scipy.optimize import brentq

from backend.services import chen_meander as chen

UM = chen.UM


@dataclass
class Line:
    """A lone CPW of a measured length (um) and its per-unit-length L (H/m) and C (F/m)."""

    length_um: float
    L1: float
    C1: float


@dataclass
class Composite:
    """Chen's meander with its connecting lines."""

    meander: chen.Meander
    lead_in: list = field(default_factory=list)  # [Line], from the probe port to the meander's start
    tail: list = field(default_factory=list)  # [Line], from the meander's last straight to the far termination

    @property
    def length_um(self) -> float:
        """Total length of the resonator in this model: Chen's N d + (N - 1) pi s plus the connecting lines (um)."""
        return self.meander.length_um + sum(x.length_um for x in self.lead_in + self.tail)


def _series(freq: rf.Frequency, lines: list, tag: str) -> list:
    """The connecting lines as scikit-rf networks, in order, skipping zero lengths."""
    return [chen._single(freq, x.L1, x.C1, x.length_um * UM, f'{tag}{k}') for k, x in enumerate(lines)
            if x.length_um > 0]


def circuit(c: Composite, f_hz) -> rf.Network:
    """The resonator as a 1-port seen at the probe: the lead-in, Chen's meander, the tail and the far termination."""
    freq = rf.Frequency.from_f(np.atleast_1d(np.asarray(f_hz, dtype=float)), unit='Hz')
    node, tail_node = chen.connection_nodes(c.meander, freq)
    port = rf.circuit.Circuit.Port(freq, 'probe', z0=chen.Z_PORT)
    if c.meander.end == 'short':
        term = rf.circuit.Circuit.Ground(freq, 'end', z0=chen.Z_PORT)
    else:
        term = rf.circuit.Circuit.Open(freq, 'end', z0=chen.Z_PORT)
    start, end = node.pop('n0'), node.pop(tail_node)
    connections = []
    prev = [(port, 0)]
    for line in _series(freq, c.lead_in, 'lead'):
        connections.append(prev + [(line, 0)])
        prev = [(line, 1)]
    connections.append(prev + start)
    prev = end
    for line in _series(freq, c.tail, 'tail'):
        connections.append(prev + [(line, 0)])
        prev = [(line, 1)]
    connections.append(prev + [(term, 0)])
    return rf.circuit.Circuit(connections + list(node.values())).network


def _b_in(c: Composite, f_hz) -> np.ndarray:
    """Im Y_in (S) of the resonator at `f_hz` (Hz)."""
    s11 = circuit(c, f_hz).s[:, 0, 0]
    with np.errstate(divide='ignore', invalid='ignore'):
        return ((1 - s11) / (1 + s11) / chen.Z_PORT).imag


def resonances(c: Composite, f_min_hz: float, f_max_hz: float, points: int = 2001, max_modes: int = 6) -> list[float]:
    """The poles of Z_in between two frequencies (Hz), lowest first, as chen_meander.resonances finds them."""
    f = np.linspace(f_min_hz, f_max_hz, points)
    b = _b_in(c, f)
    poles = []
    for i in range(len(f) - 1):
        if np.isfinite(b[i]) and np.isfinite(b[i + 1]) and b[i] < 0 <= b[i + 1]:
            poles.append(brentq(lambda x: _b_in(c, x)[0], f[i], f[i + 1], xtol=chen._ROOT_XTOL_HZ,
                                rtol=chen._ROOT_RTOL))
            if len(poles) == max_modes:
                break
    return poles


def run(c: Composite, f_min_ghz: float, f_max_ghz: float, points: int = 1501) -> dict:
    """Check the model, find its resonances and sweep ``|Z_in|``, as ``chen_meander.run`` does.

    The unmeandered frequency is that of a lone line of the model's total length with the meander's own L1 and C1.
    """
    c.meander.check()
    if not (0 < f_min_ghz < f_max_ghz):
        raise chen.MeanderError('give a frequency range with 0 < f_min < f_max')
    f = np.linspace(f_min_ghz, f_max_ghz, points) * chen._HZ_PER_GHZ
    with np.errstate(divide='ignore', invalid='ignore'):
        s11 = circuit(c, f).s[:, 0, 0]
        abs_z = np.abs(chen.Z_PORT * (1 + s11) / (1 - s11))
    modes = resonances(c, f_min_ghz * chen._HZ_PER_GHZ, f_max_ghz * chen._HZ_PER_GHZ)
    m = c.meander
    v = 1 / math.sqrt(m.L1 * m.C1)
    fraction = 4 if m.end == 'short' else 2
    return {
        'modes_ghz': [x / chen._HZ_PER_GHZ for x in modes],
        'length_um': c.length_um,
        'z0_single_ohm': math.sqrt(m.L1 / m.C1),
        'v_single_over_c': v / chen._SPEED_OF_LIGHT,
        'unmeandered_f0_ghz': v / (fraction * c.length_um * UM) / chen._HZ_PER_GHZ,
        'sweep': {'f_ghz': (f / chen._HZ_PER_GHZ).tolist(),
                  'abs_z_ohm': [float(x) if np.isfinite(x) else None for x in abs_z]},
    }
