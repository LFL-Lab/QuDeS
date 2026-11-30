"""Solving the scikit-rf engine's circuit.

A schematic document becomes a ``skrf.circuit.Circuit``.

* Every wire joins two terminals. Terminals joined by wires, and all ground symbols, form *nodes*.
* Every component is a scikit-rf ``Network``. The lumped elements are series two-ports, the transmission-line media
  are line models, the networks and terminations use the media's own builders (``Media.attenuator``, ``tee``,
  ``delay_load`` and so on), the couplers come from ``skrf.media.device``, and Touchstone blocks are N-ports. A node
  with several terminals is an ideal junction.
* Ports are the external ports of the circuit, ordered by their port number.

Elements are modeled as *series* two-ports between their two terminals, so a "shunt" element is one whose second
terminal is ground. Parts of the schematic that cannot influence a port, because they connect to one only through
ground, are dropped with a warning. A terminal left unwired is treated as an open circuit, with a warning.

The circuit is solved by nodal analysis where every part has an admittance matrix, and by scikit-rf's Circuit where
one does not. ``build`` is shared with the junction-mode analysis (modes.py), which replaces the doc's own ports by
probe ports. Nothing here knows about JosephsonCircuits.
"""
from __future__ import annotations

import math
import threading
import warnings
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import skrf as rf
from scipy import constants, special
from skrf.circuit import Circuit
from skrf.media import CPW, MLine
from skrf.media.circularWaveguide import CircularWaveguide
from skrf.media.coaxial import Coaxial
from skrf.media.definedAEpTandZ0 import DefinedAEpTandZ0
from skrf.media.device import DualCoupler, Hybrid, Hybrid180, MatchedSymmetricCoupler, QuadratureHybrid
from skrf.media.distributedCircuit import DistributedCircuit
from skrf.media.freespace import Freespace
from skrf.media.media import DefinedGammaZ0
from skrf.media.rectangularWaveguide import RectangularWaveguide

from backend.services import blas
from backend.services.schematic import common
from backend.services.schematic.common import GND, SchematicError
from backend.services.schematic.skrf import catalog, document, refine
from backend.services.schematic.units import QuantityError, parse_complex, parse_quantity

C0 = constants.c
PHI0 = constants.h / (2 * constants.e)  # flux quantum, Wb
REF_Z0 = 50.0

# A SQUID whose critical current drops below this share of its full value (a symmetric SQUID at half a flux quantum)
# is an open junction.
_SUPPRESSED_IC = 1e-12
# Slack on the step count of a sweep set by its spacing, so a stop that is a whole number of steps is included.
_STEP_COUNT_SLACK = 1e-9
# Relative slack on a Touchstone file's frequency range.
_RANGE_SLACK = 1e-9
# A passive load's |Γ0| may exceed 1 by round-off this large.
_GAMMA_SLACK = 1e-12
# A coupler whose largest singular value of S exceeds 1 by more than this amplifies.
_GAIN_SLACK = 1e-9
# Resistivity (ohm m) standing for a superconductor; scikit-rf needs one whenever a thickness is given.
_SUPERCONDUCTOR_RHO = 1e-30


# ------------------------------------------------------------------ numbers

def quantity(c: dict, key: str, *, positive: bool = False, nonneg: bool = False) -> float:
    """Return parameter `key` of component `c` in SI units."""
    return common.quantity(c, catalog.COMPONENTS, key, positive=positive, nonneg=nonneg)


def whole(c: dict, key: str, low: int = 0) -> int:
    """Return parameter `key` of component `c` as a whole number of at least `low`."""
    value = quantity(c, key)
    if value != int(value) or value < low:
        raise SchematicError(f"{c['id']} {_label(c, key).lower()} must be a whole number from {low}", c['id'])
    return int(value)


def _label(c: dict, key: str) -> str:
    """The display label of parameter `key` of component `c`."""
    return next(p for p in catalog.COMPONENTS[c['type']]['params'] if p['key'] == key)['label']


def complex_param(c: dict, key: str) -> complex:
    """Return parameter `key` of component `c` as a complex number."""
    raw = c['params'].get(key, '')
    try:
        return parse_complex(raw, f"{c['id']} {_label(c, key).lower()}")
    except QuantityError as exc:
        raise SchematicError(str(exc), c['id']) from None


def substrate(doc: dict) -> dict:
    """Return the doc's substrate in SI units: h (m), eps_r, t (m, 0 for none) and tand.

    Raises
    ------
    SchematicError
        If a value does not parse or is out of range.
    """
    values = {}
    for param in catalog.SUBSTRATE_PARAMS:
        if param['label'].startswith('Substrate'):
            label = param['label']
        else:
            label = f"Substrate {param['label'].lower()}"
        try:
            values[param['key']] = parse_quantity(doc['substrate'][param['key']], param['unit'], label)
        except QuantityError as exc:
            raise SchematicError(str(exc)) from None
    if values['h'] <= 0 or values['eps_r'] < 1 or values['t'] < 0 or values['tand'] < 0:
        raise SchematicError('Substrate: height must be positive, permittivity at least 1, thickness and loss tangent '
                             'not negative')
    return values


def _line_substrate(doc: dict) -> dict:
    """The doc's substrate when a line of the schematic may need it, else {}, so an unused substrate is not checked."""
    if any(c['type'] in catalog.LINES for c in doc['components']):
        return substrate(doc)
    return {}


def frequency(doc: dict, start: float | None = None, stop: float | None = None, points: int | None = None,
              scale: str | None = None) -> rf.Frequency:
    """Return the sweep as an skrf Frequency: its grid and its refinement windows, merged.

    The arguments override the doc's sweep, with start and stop in Hz. When any of `start`, `stop` or `points` is
    given, the result is the grid alone.
    """
    grid = _grid(doc, start, stop, points, scale)
    windows = doc['sweep'].get('windows') or []
    if not windows or any(v is not None for v in (start, stop, points)):
        return grid
    return rf.Frequency.from_f(refine.merged(grid.f, *refine.window_freqs(windows)), unit='hz')


def _grid(doc: dict, start: float | None, stop: float | None, points: int | None, scale: str | None) -> rf.Frequency:
    """The sweep's own grid: start to stop, by its points or its spacing."""
    sweep = doc['sweep']
    try:
        if start is not None:
            lo = start
        else:
            lo = parse_quantity(sweep['start'], 'GHz', 'Sweep start')
        if stop is not None:
            hi = stop
        else:
            hi = parse_quantity(sweep['stop'], 'GHz', 'Sweep stop')
        by_step = points is None and sweep.get('by') == 'step'
        step = None
        n = points
        if by_step:
            step = parse_quantity(sweep.get('step', ''), 'MHz', 'Sweep spacing')
        elif points is None:
            n = int(parse_quantity(sweep['points'], '', 'Sweep points'))
    except QuantityError as exc:
        raise SchematicError(str(exc)) from None
    scale = scale or sweep['scale']
    if by_step:
        # As many points as fit from the start, `step` apart, with the last at or below the stop.
        if scale == 'log':
            raise SchematicError('A sweep set by its spacing is linear: set the number of points for a logarithmic one')
        if not step > 0:
            raise SchematicError('The sweep spacing must be above 0')
        if lo <= 0:
            raise SchematicError('The sweep must start above 0 Hz')
        if hi < lo:
            raise SchematicError('The sweep stop must be above its start')
        n = int(math.floor((hi - lo) / step + _STEP_COUNT_SLACK)) + 1
        return rf.Frequency.from_f(lo + step * np.arange(n), unit='hz')
    if lo <= 0:
        raise SchematicError('The sweep must start above 0 Hz')
    if n < 1:
        raise SchematicError('The sweep needs at least 1 point')
    if n > 1 and hi <= lo:
        raise SchematicError('The sweep stop must be above its start')
    if n == 1:
        f = np.array([lo])
    elif scale == 'log':
        f = np.geomspace(lo, hi, n)
    else:
        f = np.linspace(lo, hi, n)
    return rf.Frequency.from_f(f, unit='hz')


# ------------------------------------------------------------------ element models

def series_two_port(freq: rf.Frequency, name: str, *, z: np.ndarray | None = None, y: np.ndarray | None = None,
                    z0: float = REF_Z0) -> rf.Network:
    """Return an impedance `z`, or an admittance `y`, in series between two ports referred to `z0`."""
    if y is not None:
        d = 1 + 2 * z0 * y
        s11, s21 = 1 / d, 2 * z0 * y / d
    else:
        d = z + 2 * z0
        s11, s21 = z / d, 2 * z0 / d
    s = np.zeros((len(freq), 2, 2), dtype=complex)
    s[:, 0, 0] = s[:, 1, 1] = s11
    s[:, 0, 1] = s[:, 1, 0] = s21
    return rf.Network(frequency=freq, s=s, z0=z0, name=name)


def one_port(freq: rf.Frequency, name: str, reflection: complex, z0: float = REF_Z0) -> rf.Network:
    """Return a one-port of constant `reflection` referred to `z0`."""
    return rf.Network(frequency=freq, s=np.full((len(freq), 1, 1), reflection, dtype=complex), z0=z0, name=name)


def junction_model(c: dict) -> tuple[float | None, float]:
    """Return (Lj in H, or None for an open junction; Cj in F) of a 'jj' or 'squid'."""
    cj = quantity(c, 'cj', nonneg=True)
    ic = quantity(c, 'ic', positive=True)
    if c['type'] == 'squid':
        d = quantity(c, 'asym')
        if not 0 <= d <= 1:
            raise SchematicError(f"{c['id']} asymmetry must be between 0 and 1", c['id'])
        phase = math.pi * quantity(c, 'flux')
        ic = ic * math.sqrt(math.cos(phase) ** 2 + d ** 2 * math.sin(phase) ** 2)
    if ic < _SUPPRESSED_IC * quantity(c, 'ic', positive=True):
        return None, cj
    return PHI0 / (2 * math.pi * ic), cj


def junction_admittance(c: dict, omega: np.ndarray) -> np.ndarray:
    """Return the admittance (S) of a linearized junction, Lj in parallel with Cj, at `omega` (rad/s)."""
    lj, cj = junction_model(c)
    y = 1j * omega * cj
    if lj is not None:
        y = y + 1 / (1j * omega * lj)
    return y


def _line(freq: rf.Frequency, name: str, gamma: np.ndarray, z0: np.ndarray | float, length: float) -> rf.Network:
    """A matched line of propagation constant `gamma` (1/m) and `length` (m), referred to its own `z0`."""
    s = np.zeros((len(freq), 2, 2), dtype=complex)
    s[:, 0, 1] = s[:, 1, 0] = np.exp(-gamma * length)
    return rf.Network(frequency=freq, s=s, z0=z0, name=name)


def _quiet(fn, *args, **kwargs):
    """Call into scikit-rf, whose media warn about perfectly good input (divisions at DC, large arguments)."""
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')
        return fn(*args, **kwargs)


def _reference_media(freq: rf.Frequency, z0: float = REF_Z0, eps: float = 1.0) -> DefinedGammaZ0:
    """A lossless line medium of impedance `z0` and effective permittivity `eps` (the base of the media builders)."""
    gamma = 1j * 2 * math.pi * freq.f * math.sqrt(eps) / C0
    return DefinedGammaZ0(frequency=freq, z0=z0, gamma=gamma)


def _eps(c: dict, key: str = 'eps_eff') -> float:
    """A relative permittivity parameter, checked to be at least 1."""
    eps = quantity(c, key)
    if eps < 1:
        raise SchematicError(f"{c['id']} {_label(c, key).lower()} must be at least 1", c['id'])
    return eps


def _planar_media(c: dict, freq: rf.Frequency, sub: dict):
    """The CPW or microstrip medium of a planar line on the doc's substrate."""
    w = quantity(c, 'w', positive=True)
    if sub['t'] > 0:
        thickness = sub['t']
        rho = _SUPERCONDUCTOR_RHO
    else:
        thickness = None
        rho = None
    options = {'t': thickness, 'rho': rho, 'tand': sub['tand'], 'ep_r': sub['eps_r'], 'h': sub['h'], 'w': w}
    if c['type'] == 'cpw':
        return _quiet(CPW, frequency=freq, s=quantity(c, 's', positive=True), **options)
    return _quiet(MLine, frequency=freq, **options)


def line_media(c: dict, freq: rf.Frequency, sub: dict):
    """Return the scikit-rf Media of a line component, which the read-outs use too.

    `z0_port` is the circuit's reference impedance, so the line's S-parameters are what a 50 ohm circuit sees.
    """
    t = c['type']
    port = {'z0_port': REF_Z0}
    if t in catalog.PLANAR:
        return _planar_media(c, freq, sub)
    if t == 'coax':
        dint, dout = quantity(c, 'dint', positive=True), quantity(c, 'dout', positive=True)
        if dout <= dint:
            raise SchematicError(f"{c['id']} outer diameter must be larger than the inner diameter", c['id'])
        return _quiet(Coaxial, frequency=freq, Dint=dint, Dout=dout, epsilon_r=_eps(c, 'er'),
                      tan_delta=quantity(c, 'tand', nonneg=True), sigma=quantity(c, 'sigma', positive=True), **port)
    if t == 'rect_wg':
        m, n = whole(c, 'm'), whole(c, 'n')
        mode = common.choice(c, catalog.COMPONENTS, 'mode_type')
        if mode == 'tm' and (m < 1 or n < 1):
            raise SchematicError(f"{c['id']}: a TM mode needs m and n of at least 1", c['id'])
        if m == 0 and n == 0:
            raise SchematicError(f"{c['id']}: m and n cannot both be 0", c['id'])
        return _quiet(RectangularWaveguide, frequency=freq, a=quantity(c, 'a', positive=True),
                      b=quantity(c, 'b', positive=True), mode_type=mode, m=m, n=n, ep_r=_eps(c, 'er'),
                      rho=1 / quantity(c, 'sigma', positive=True), **port)
    if t == 'circ_wg':
        m, n = whole(c, 'm'), whole(c, 'n', 1)
        # Ideal walls, because scikit-rf's wall loss is not defined below cutoff (it returns NaN there).
        return _quiet(CircularWaveguide, frequency=freq, r=quantity(c, 'r', positive=True),
                      mode_type=common.choice(c, catalog.COMPONENTS, 'mode_type'), m=m, n=n, ep_r=_eps(c, 'er'),
                      rho=None, **port)
    if t == 'freespace':
        ur = quantity(c, 'ur')
        if ur <= 0:
            raise SchematicError(f"{c['id']} relative permeability must be positive", c['id'])
        return _quiet(Freespace, frequency=freq, ep_r=_eps(c, 'er') + 0j, mu_r=ur + 0j,
                      ep_loss_tan=quantity(c, 'tand', nonneg=True), **port)
    if t == 'distributed':
        return _quiet(DistributedCircuit, frequency=freq, R=quantity(c, 'r', nonneg=True),
                      L=quantity(c, 'l', positive=True), G=quantity(c, 'g', nonneg=True),
                      C=quantity(c, 'c', positive=True), **port)
    if t == 'defined_line':
        return _quiet(DefinedAEpTandZ0, frequency=freq, A=quantity(c, 'a', nonneg=True),
                      f_A=quantity(c, 'f_a', positive=True), ep_r=_eps(c, 'er'), tanD=quantity(c, 'tand', nonneg=True),
                      z0=quantity(c, 'z0', positive=True), **port)
    raise SchematicError(f"{c['id']}: {t} is not a line", c['id'])  # pragma: no cover - the catalog is exhaustive


TOUCHSTONE_CACHE = 64  # parsed files kept, so each of a schematic's many-port Touchstone blocks is read once
TOUCHSTONE_CACHE_BYTES = 512 * 2 ** 20  # and at most this much of their arrays, since one many-port block can be large
_touchstone: dict[tuple, rf.Network] = {}
_touchstone_bytes: dict[tuple, int] = {}
_touchstone_lock = threading.Lock()  # several solves (requests, the junction-mode threads) share the cache


def _network_bytes(n: rf.Network) -> int:
    return int(sum(getattr(a, 'nbytes', 0) for a in (getattr(n, 's', None), getattr(n, 'f', None), getattr(n, 'z0', None))))


def _read_touchstone(p: Path) -> rf.Network:
    """The file parsed once per version (path, size, modification time): scikit-rf's reader is pure Python and slow
    for a block of many ports, and the junction-mode analysis builds the circuit a dozen times. The network is
    only read from (interpolate makes a new one), so the cached object is shared. The oldest entries go first past TOUCHSTONE_CACHE
    files or TOUCHSTONE_CACHE_BYTES of arrays; a network bigger than that alone is returned but not kept."""
    st = p.stat()
    key = (str(p.resolve()), st.st_size, st.st_mtime_ns)
    with _touchstone_lock:
        hit = _touchstone.get(key)
    if hit is not None:
        return hit
    hit = _quiet(rf.Network, str(p))  # outside the lock: two threads may parse the same file once each, never wrongly
    size = _network_bytes(hit)
    with _touchstone_lock:
        if size > TOUCHSTONE_CACHE_BYTES:
            return hit
        _touchstone.pop(key, None)
        _touchstone_bytes.pop(key, None)
        while _touchstone and (len(_touchstone) >= TOUCHSTONE_CACHE
                               or sum(_touchstone_bytes.values()) + size > TOUCHSTONE_CACHE_BYTES):
            old = next(iter(_touchstone))
            _touchstone.pop(old)
            _touchstone_bytes.pop(old, None)
        _touchstone[key] = hit
        _touchstone_bytes[key] = size
    return hit


def touchstone_network(c: dict, freq: rf.Frequency) -> rf.Network:
    """Return a Touchstone block's network interpolated onto `freq`.

    Raises
    ------
    SchematicError
        If the file is missing or unreadable, has the wrong number of ports, or does not cover the sweep.
    """
    path = c['params'].get('path', '').strip()
    if not path:
        raise SchematicError(f"{c['id']} has no Touchstone file", c['id'])
    p = Path(path).expanduser()
    if not p.is_file():
        raise SchematicError(f"{c['id']}: file not found: {path}", c['id'])
    try:
        ntwk = _read_touchstone(p)
    except Exception as exc:
        raise SchematicError(f"{c['id']}: could not read {p.name}: {exc}", c['id']) from None
    want = len(catalog.terminals_of('touchstone', c['params']))
    if ntwk.nports != want:
        raise SchematicError(f"{c['id']}: {p.name} has {ntwk.nports} ports but the block has {want}", c['id'])
    if len(freq) and (freq.f[0] < ntwk.f[0] * (1 - _RANGE_SLACK) or freq.f[-1] > ntwk.f[-1] * (1 + _RANGE_SLACK)):
        raise SchematicError(
            f"{c['id']}: {p.name} covers {ntwk.f[0] / 1e9:.4g}-{ntwk.f[-1] / 1e9:.4g} GHz, "
            f"the sweep goes {freq.f[0] / 1e9:.4g}-{freq.f[-1] / 1e9:.4g} GHz", c['id'])
    # Cubic interpolation needs at least 4 samples.
    if len(ntwk) >= 4:
        kind = 'cubic'
    else:
        kind = 'linear'
    interpolated = _quiet(ntwk.interpolate, freq, kind=kind)
    interpolated.name = c['id']
    return interpolated


def _passive_gamma(c: dict) -> complex:
    """The reflection coefficient Γ0 of a load or delayed load, which a passive load keeps within the unit circle."""
    gamma = complex_param(c, 'gamma')
    if abs(gamma) > 1 + _GAMMA_SLACK:
        raise SchematicError(f"{c['id']}: a passive load has |Γ0| of at most 1", c['id'])
    return gamma


def termination_network(c: dict, freq: rf.Frequency) -> rf.Network:
    """Return the one-port of a termination: open, short, match, load, or one of the delayed ones."""
    t, name = c['type'], c['id']
    if t == 'open':
        return one_port(freq, name, 1.0)
    if t == 'short':
        return one_port(freq, name, -1.0)
    if t == 'match':
        return one_port(freq, name, 0.0, quantity(c, 'z0', positive=True))
    if t == 'load':
        return one_port(freq, name, _passive_gamma(c), quantity(c, 'z0', positive=True))
    z0, length, eps = quantity(c, 'z0', positive=True), quantity(c, 'length', nonneg=True), _eps(c)
    gamma0 = {'delay_open': 1.0, 'delay_short': -1.0}.get(t)
    if gamma0 is None:
        gamma0 = _passive_gamma(c)
    network = _reference_media(freq, z0, eps).delay_load(gamma0, length, 'm', name=name)
    network.name = name
    return network


def _db_to_amplitude(db: float) -> float:
    return 10 ** (db / 20)


def _coupler(c: dict, freq: rf.Frequency) -> rf.Network:
    """The four-port of a coupler or hybrid from ``skrf.media.device``."""
    media, t = _reference_media(freq), c['type']
    if t == 'hybrid':
        dev = Hybrid(media, t_phase=quantity(c, 't_phase'), phase_diff=quantity(c, 'phase_diff'))
    elif t == 'quad_hybrid':
        dev = QuadratureHybrid(media, t_phase=quantity(c, 't_phase'))
    elif t == 'hybrid180':
        dev = Hybrid180(media)
    elif t == 'coupler':
        coupling = quantity(c, 'coupling')
        if coupling > 0:
            raise SchematicError(f"{c['id']}: the coupling is a loss, zero or negative in dB", c['id'])
        dev = MatchedSymmetricCoupler(media, c=_db_to_amplitude(coupling), t_phase=quantity(c, 't_phase'),
                                      phase_diff=quantity(c, 'phase_diff'))
    else:
        c1, c2 = quantity(c, 'c1'), quantity(c, 'c2')
        if c1 > 0 or c2 > 0:
            raise SchematicError(f"{c['id']}: a coupling is a loss, zero or negative in dB", c['id'])
        dev = DualCoupler(media, c1=_db_to_amplitude(c1), c2=_db_to_amplitude(c2))
    network = _quiet(lambda: dev.ntwk)
    if t in ('hybrid', 'coupler') and np.linalg.svd(network.s, compute_uv=False).max() > 1 + _GAIN_SLACK:
        raise SchematicError(f"{c['id']}: these phases make the coupler amplify; a lossless coupler has ±90° between "
                             f"its arms", c['id'])
    return network


def element_network(c: dict, freq: rf.Frequency, sub: dict) -> rf.Network:
    """Return the scikit-rf Network of a component that is neither a node nor a termination.

    The network's ports are in the order of the component's terminals.
    """
    t, name, w = c['type'], c['id'], 2 * math.pi * freq.f
    n = len(freq)
    if t == 'resistor':
        return series_two_port(freq, name, z=np.full(n, quantity(c, 'r', nonneg=True), dtype=complex))
    if t == 'capacitor':
        cap = quantity(c, 'c', positive=True)
        return series_two_port(freq, name, y=1j * w * cap + w * cap * quantity(c, 'tand', nonneg=True))
    if t == 'inductor':
        return series_two_port(freq, name, z=1j * w * quantity(c, 'l', positive=True) + quantity(c, 'rs', nonneg=True))
    if t == 'series_z':
        return series_two_port(freq, name, z=np.full(n, quantity(c, 'r') + 1j * quantity(c, 'x'), dtype=complex))
    if t == 'shunt_y':
        return series_two_port(freq, name, y=np.full(n, quantity(c, 'g') + 1j * quantity(c, 'b'), dtype=complex))
    if t in ('capacitor_q', 'inductor_q'):
        media = _reference_media(freq)
        q, f0 = quantity(c, 'q', positive=True), quantity(c, 'f0', positive=True)
        if t == 'capacitor_q':
            out = _quiet(media.capacitor_q, quantity(c, 'c', positive=True), f0, q, name=name)
        else:
            ind, rdc = quantity(c, 'l', positive=True), quantity(c, 'rdc', nonneg=True)
            if rdc >= 2 * math.pi * f0 * ind / q:
                raise SchematicError(f'{name}: the DC resistance has to be below the loss at f0, ωL/Q', name)
            out = _quiet(media.inductor_q, ind, f0, q, rdc=rdc, name=name)
        out.name = name
        return out
    if t in catalog.JUNCTIONS:
        return series_two_port(freq, name, y=junction_admittance(c, w))
    if t == 'thru':
        return _quiet(_reference_media(freq).thru, name=name)
    if t == 'tee':
        return _quiet(_reference_media(freq).tee, name=name)
    if t == 'splitter':
        count = len(catalog.terminals_of('splitter', c['params']))
        return _quiet(_reference_media(freq).splitter, count, name=name)
    if t == 'attenuator':
        return _quiet(_reference_media(freq, eps=_eps(c)).attenuator, quantity(c, 's21'), True,
                      quantity(c, 'length', nonneg=True), 'm', name)
    if t == 'isolator':
        source = int(common.choice(c, catalog.COMPONENTS, 'source')) - 1
        return _quiet(_reference_media(freq).isolator, source, name=name)
    if t == 'impedance_mismatch':
        z1, z2 = quantity(c, 'z1', positive=True), quantity(c, 'z2', positive=True)
        return _quiet(_reference_media(freq).impedance_mismatch, z1, z2, name=name)
    if t == 'lossless_mismatch':
        s11 = quantity(c, 's11')
        if s11 > 0:
            raise SchematicError(f'{name}: the return loss is zero or negative in dB', name)
        return _quiet(_reference_media(freq).lossless_mismatch, s11, True, name=name)
    if t == 'tline':
        z0, length = quantity(c, 'z0', positive=True), quantity(c, 'length', nonneg=True)
        eps = _eps(c)
        alpha = quantity(c, 'loss', nonneg=True) * math.log(10) / 20  # dB/m to Np/m
        return _line(freq, name, alpha + 1j * w * math.sqrt(eps) / C0, z0, length)
    if t in catalog.PLANAR:
        media = line_media(c, freq, sub)
        return _line(freq, name, np.asarray(media.gamma), np.asarray(media.z0), quantity(c, 'length', nonneg=True))
    if t in catalog.LINES:
        media = line_media(c, freq, sub)
        out = _quiet(media.line, quantity(c, 'length', nonneg=True), 'm', name=name)
        out.name = name
        return out
    if t in ('hybrid', 'quad_hybrid', 'hybrid180', 'coupler', 'dual_coupler'):
        out = _coupler(c, freq)
        out.name = name
        return out
    if t == 'touchstone':
        return touchstone_network(c, freq)
    raise SchematicError(f'{name}: cannot solve a {t}', name)  # pragma: no cover - the catalog is exhaustive


def cutoff_hz(c: dict) -> float | None:
    """Return the cutoff frequency (Hz) of a waveguide component's mode, or None for other types."""
    if c['type'] == 'rect_wg':
        a, b = quantity(c, 'a', positive=True), quantity(c, 'b', positive=True)
        m, n = whole(c, 'm'), whole(c, 'n')
        return C0 / (2 * math.sqrt(_eps(c, 'er'))) * math.hypot(m / a, n / b)
    if c['type'] == 'circ_wg':
        m, n = whole(c, 'm'), whole(c, 'n', 1)
        # TM modes cut off at the zeros of J_m, TE modes at the zeros of its derivative.
        if common.choice(c, catalog.COMPONENTS, 'mode_type') == 'tm':
            zeros = special.jn_zeros(m, n)
        else:
            zeros = special.jnp_zeros(m, n)
        return float(zeros[-1]) * C0 / (2 * math.pi * quantity(c, 'r', positive=True) * math.sqrt(_eps(c, 'er')))
    return None


def derived(c: dict, freq: rf.Frequency, sub: dict) -> list[dict]:
    """Return the read-outs for the properties panel as ``[{label, value, unit}]``.

    A junction shows Lj, E_J and its plasma frequency. A line shows Z0, the effective permittivity and the frequencies
    at which it is a quarter and a half wavelength long, or a waveguide its cutoff.
    """
    out: list[dict] = []
    fmid = float(freq.f[len(freq) // 2])
    if c['type'] in catalog.JUNCTIONS:
        lj, cj = junction_model(c)
        if lj is None:
            return [{'label': 'Lj', 'value': None, 'unit': 'nH'}]
        out.append({'label': 'Lj', 'value': lj * 1e9, 'unit': 'nH'})
        out.append({'label': 'EJ / h', 'value': PHI0 ** 2 / (4 * math.pi ** 2 * lj) / constants.h / 1e9, 'unit': 'GHz'})
        if cj > 0:
            out.append({'label': 'Plasma frequency', 'value': 1 / (2 * math.pi * math.sqrt(lj * cj)) / 1e9, 'unit': 'GHz'})
    elif c['type'] in catalog.LINES:
        length = quantity(c, 'length', nonneg=True)
        if c['type'] == 'tline':
            z0, eps = quantity(c, 'z0'), quantity(c, 'eps_eff')
        else:
            media = line_media(c, rf.Frequency.from_f([fmid], unit='hz'), sub)
            z0 = float(np.real(media.z0[0]))
            gamma = np.asarray(media.gamma)[0]
            beta = float(np.imag(gamma))
            eps = (beta * C0 / (2 * math.pi * fmid)) ** 2
            out.append({'label': 'Z0', 'value': z0, 'unit': 'ohm'})
            out.append({'label': 'ε_eff', 'value': eps, 'unit': ''})
            fc = cutoff_hz(c)
            if fc is not None:
                out.append({'label': 'Cutoff fc', 'value': fc / 1e9, 'unit': 'GHz'})
                return out
        if eps > 0 and length > 0:
            v = C0 / math.sqrt(eps)
            out.append({'label': 'λ/4 at', 'value': v / (4 * length) / 1e9, 'unit': 'GHz'})
            out.append({'label': 'λ/2 at', 'value': v / (2 * length) / 1e9, 'unit': 'GHz'})
    return out


# ------------------------------------------------------------------ building the circuit

@dataclass
class Built:
    """A built circuit, its external ports and, once solved, their S-parameters."""
    circuit: Circuit
    external: list[str]                       # external port names, in the order they were asked for
    z0: dict[str, float]                      # their reference impedances
    warnings: list[str] = field(default_factory=list)
    s: np.ndarray | None = None               # (points, ports, ports): the external S, ports in `external` order


def net_map(doc: dict) -> dict[tuple[str, str], tuple]:
    """(component, terminal) -> node key. All ground symbols share one node."""
    return common.net_map(doc, catalog.terminals_of)


def _part_network(c: dict, freq: rf.Frequency, sub: dict) -> rf.Network:
    """The network of one part of the circuit: a termination, an element, or a doc port.

    A doc port is a part only when probing, and is then terminated in its impedance.
    """
    if c['type'] == 'port':
        return one_port(freq, c['id'], 0.0, quantity(c, 'z0', positive=True))
    if c['type'] in catalog.TERMINATIONS:
        return termination_network(c, freq)
    return element_network(c, freq, sub)


@blas.one_thread  # many small dense solves per frequency: faster than on every core of a busy machine
def build(doc: dict, freq: rf.Frequency, *, probes: list[tuple[str, str]] | None = None, omit: str | None = None,
          keep_ports: bool = False, _circuit_only: bool = False) -> Built:
    """Return the circuit for `doc`, solved by the doc's sweep solver.

    The 'hybrid' solver solves node by node where it can and falls back on scikit-rf's Circuit elsewhere; the
    'circuit' solver uses scikit-rf's Circuit alone.

    Parameters
    ----------
    doc : dict
        The normalized scikit-rf document.
    freq : skrf.Frequency
        The frequencies to solve at.
    probes : list of (str, str), optional
        (component, terminal) pairs that become the external ports. The doc's own ports are then terminated in
        their impedance. Without probes, the doc's ports are the external ports.
    omit : str, optional
        A component left out. Its terminals still exist, so they can be probed.
    keep_ports : bool
        With `probes`, keep the doc's ports external too, first and in port-number order, with the probes after.
    _circuit_only : bool
        Solve with scikit-rf's Circuit even under the 'hybrid' solver. Used for the frequencies the nodal solve
        cannot do.

    Raises
    ------
    SchematicError
        If there is no port, a port or probe is unconnected, two ports are wired together, a part's value is
        invalid, or the circuit is singular.
    """
    sub = _line_substrate(doc)
    nets = net_map(doc)
    gnd = nets[GND]
    by_id = {c['id']: c for c in doc['components']}
    warn: list[str] = []

    # The external ports as [(network, label, node)] and the parts as [(component, node per terminal)].
    ports = common.port_numbers([c for c in doc['components'] if c['type'] == 'port'])
    external: list[tuple[rf.Network, str, tuple]] = []
    z0s: dict[str, float] = {}
    parts: list[tuple[dict, list[tuple]]] = []
    for c in doc['components']:
        if c['type'] in catalog.NODE_TYPES or c['id'] == omit:
            continue
        keys = [nets[(c['id'], t)] for t in catalog.terminals_of(c['type'], c['params'])]
        if c['type'] == 'port':
            quantity(c, 'z0', positive=True)
            if probes is None or keep_ports:
                # Added below, in port-number order.
                continue
        parts.append((c, keys))
    if probes is None or keep_ports:
        for c in ports:
            z0 = quantity(c, 'z0', positive=True)
            external.append((Circuit.Port(freq, c['id'], z0=z0), c['id'], nets[(c['id'], 'p')]))
            z0s[c['id']] = z0
    if probes is not None:
        for k, (cid, term) in enumerate(probes):
            if (cid, term) not in nets:
                raise SchematicError(f'{cid} has no terminal {term!r}', cid)
            name = f'_probe{k}'
            external.append((Circuit.Port(freq, name, z0=REF_Z0), name, nets[(cid, term)]))
            z0s[name] = REF_Z0
    if not external:
        raise SchematicError('Add at least one port to the schematic (a Port from the Ports & wires group)')

    # Drop what no port can see: whatever is not reachable from the external ports' nodes without passing through
    # ground.
    alive = common.visible_from({node for _, _, node in external}, [(c['id'], keys) for c, keys in parts], gnd)
    for c, _ in parts:
        if c['id'] not in alive and c['type'] not in ('port', 'open'):
            warn.append(f'{c["id"]} is not connected to any port, so it was ignored')

    # Everything on each node, as (network, port index, label, terminal, kind). Only the parts a port can see get a
    # network, so a bad value on an ignored part does not stop the solve.
    members: dict[tuple, list] = defaultdict(list)
    for port, label, node in external:
        members[node].append((port, 0, label, 'p', 'ext'))
    for c, keys in parts:
        if c['id'] in alive:
            part_network = _part_network(c, freq, sub)
            terms = catalog.terminals_of(c['type'], c['params'])
            for i, node in enumerate(keys):
                members[node].append((part_network, i, c['id'], terms[i], 'elem'))
    ground_net = Circuit.Ground(freq, '_gnd', z0=REF_Z0)
    if gnd in members:
        members[gnd].append((ground_net, 0, '_gnd', 'g', 'gnd'))

    connections = _connections(members, by_id, freq, warn)
    labels = [label for _, label, _ in external]
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')
            circuit = Circuit(connections)
            # Solved now, so that a singular circuit is reported here.
            s = None
            if doc['sweep'].get('solver', 'hybrid') != 'circuit' and not _circuit_only:
                s = _hybrid_s(doc, freq, connections, external, ground_net, [z0s[n] for n in labels],
                              probes, omit, keep_ports)
            if s is None:
                s = _whole_circuit_s(doc, freq, circuit, labels, probes, omit, keep_ports)
    except np.linalg.LinAlgError:
        raise SchematicError('The circuit cannot be solved (for example a loop made only of ideal shorts)') from None
    except (AttributeError, ValueError, IndexError, KeyError) as exc:
        raise SchematicError(f'The circuit cannot be solved: {exc}') from None
    return Built(circuit, labels, z0s, warn, s)


def _connections(members: dict[tuple, list], by_id: dict[str, dict], freq: rf.Frequency,
                 warn: list[str]) -> list[list[tuple]]:
    """One connection per node, the (network, port index) of everything on it, for scikit-rf's Circuit.

    A node with a single member is dropped when it is ground, a termination or a terminated port. An unwired
    element terminal gets an open circuit and a warning in `warn`.

    Raises
    ------
    SchematicError
        If a port or probe is connected to nothing, or ports are wired directly together.
    """
    connections: list[list[tuple]] = []
    for node_members in members.values():
        if len(node_members) == 1:
            _, _, label, term, kind = node_members[0]
            if kind == 'gnd' or by_id.get(label, {}).get('type') in catalog.TERMINATIONS:
                continue
            if kind == 'ext':
                if not label.startswith('_probe'):
                    raise SchematicError(f'Port {label} is not connected to anything', label)
                raise SchematicError('Nothing is connected to the probed terminals')
            if by_id[label]['type'] == 'port':
                # A terminated port with no wire.
                continue
            warn.append(f'{label} terminal {term} is not connected, so it is treated as an open circuit')
            node_members.append((one_port(freq, f'_open{len(connections)}', 1.0), 0, '_open', 'o', 'open'))
        if all(m[4] == 'ext' for m in node_members):
            raise SchematicError('Ports ' + ' and '.join(m[2] for m in node_members) + ' are wired directly together; '
                                 'put something between them', node_members[0][2])
        connections.append([(m[0], m[1]) for m in node_members])
    return connections


def _hybrid_s(doc: dict, freq: rf.Frequency, connections: list[list[tuple]], external: list[tuple], ground_net,
              z0: list[float], probes, omit, keep_ports) -> np.ndarray | None:
    """The external S by nodal admittance, with scikit-rf's Circuit at the frequencies where that fails.

    The nodal solve joins the same networks node by node, in a matrix the size of the nodes rather than of all the
    parts' ports as scikit-rf's Circuit solves. Returns None when the nodal solve does not apply or fails everywhere.
    """
    solved = nodal_s(connections, [p for p, _, _ in external], ground_net, z0)
    if solved is None:
        return None
    s, bad = solved
    if bad.all():
        return None
    if bad.any():
        s[bad] = build(doc, rf.Frequency.from_f(freq.f[bad], unit='hz'), probes=probes, omit=omit,
                       keep_ports=keep_ports, _circuit_only=True).s
    return s


def _whole_circuit_s(doc: dict, freq: rf.Frequency, circuit: Circuit, labels: list[str], probes, omit,
                     keep_ports) -> np.ndarray:
    """The external S by scikit-rf's Circuit, CIRCUIT_CHUNK frequencies at a time.

    The Circuit's matrices are points x (all the parts' ports)^2, so a long sweep is solved in chunks.
    """
    if len(freq) <= CIRCUIT_CHUNK:
        return _circuit_s(circuit, labels)
    chunks = np.array_split(freq.f, int(np.ceil(len(freq) / CIRCUIT_CHUNK)))
    return np.concatenate([build(doc, rf.Frequency.from_f(chunk, unit='hz'), probes=probes, omit=omit,
                                 keep_ports=keep_ports, _circuit_only=True).s
                           for chunk in chunks])


def _circuit_s(circuit: Circuit, labels: list[str]) -> np.ndarray:
    """(points, ports, ports) S of scikit-rf's Circuit, the ports in `labels` order."""
    names = list(circuit.port_names)
    idx = [names.index(n) for n in labels]
    return np.asarray(circuit.network.s)[:, idx][:, :, idx]


# A part whose (I + S) has a condition number above this at a frequency has no admittance there, and the Circuit
# solves that frequency.
COND_LIMIT = 1e9
# The same for the terminated node matrix.
TERMINATED_LIMIT = 1e13
CIRCUIT_CHUNK = 2000  # the Circuit solves at most this many frequencies at a time (its matrices are points x ports^2)


def _inv_masked(a: np.ndarray, limit: float) -> tuple[np.ndarray, np.ndarray]:
    """The inverse of each matrix of the stack `a`, and where it is good.

    A matrix is good where its 1-norm condition number is below `limit`. An ideal tee has no admittance matrix, and
    inverting it anyway would give large wrong numbers.
    """
    eye = np.eye(a.shape[-1])
    with np.errstate(all='ignore'):
        finite = np.all(np.isfinite(a), axis=(-2, -1))
        safe = np.where(finite[:, None, None], a, eye)
        bad = np.zeros(len(a), bool)
        try:
            inv = np.linalg.inv(safe)
        except np.linalg.LinAlgError:
            # Some are exactly singular, so they are inverted one at a time.
            inv = np.empty_like(safe)
            for k, m in enumerate(safe):
                try:
                    inv[k] = np.linalg.inv(m)
                except np.linalg.LinAlgError:
                    inv[k], bad[k] = eye, True
        cond = np.abs(safe).sum(axis=-2).max(axis=-1) * np.abs(inv).sum(axis=-2).max(axis=-1)
    ok = finite & ~bad & np.isfinite(cond) & (cond < limit)
    return inv, ok


def _admittance(net: rf.Network) -> tuple[np.ndarray, np.ndarray]:
    """The (points, n, n) admittance of a part, 0 where it has none, and the frequencies where it has one.

    With real reference impedances, which every part here has except a lossy line, the wave definitions agree and
    Y = G^-1 (I - S)(I + S)^-1 G^-1 with G = diag(sqrt(z0)). It is computed directly, because scikit-rf's s2y first
    nudges each S by an eigendecomposition, which takes most of the time of a long sweep.
    """
    z0 = np.asarray(net.z0)
    if np.any(np.abs(z0.imag) > 1e-12 * np.abs(z0.real)) or np.any(z0.real <= 0):
        with np.errstate(all='ignore'):
            y = np.asarray(net.y)
        ok = np.all(np.isfinite(y), axis=(-2, -1)) & np.all(np.abs(y) < 1e12, axis=(-2, -1))
        return np.where(ok[:, None, None], y, 0), ok
    s = np.asarray(net.s)
    eye = np.eye(net.nports)
    inv, ok = _inv_masked(eye + s, COND_LIMIT)
    g = 1 / np.sqrt(z0.real)  # (points, n)
    with np.errstate(all='ignore'):
        y = g[:, :, None] * ((eye - s) @ inv) * g[:, None, :]
    return np.where(ok[:, None, None], y, 0), ok


def nodal_s(connections: list[list[tuple]], ports: list, ground, z0: list[float]) -> tuple[np.ndarray, np.ndarray] | None:
    """Return the external S of the circuit that scikit-rf's Circuit would make of `connections`, by nodal analysis.

    Parameters
    ----------
    connections : list of list of tuple
        One entry per node: the (network, port) pairs joined there.
    ports : list
        The external Port networks, in order.
    ground : skrf.Network
        The Ground network. Its node is the reference.
    z0 : list of float
        The ports' real reference impedances (ohm).

    Returns
    -------
    (ndarray, ndarray) or None
        S and `bad`, which marks the frequencies where a part has no admittance matrix (an ideal tee, a short) or the
        terminated matrix is singular. The Circuit solves those. None when nodal analysis does not take the circuit:
        a port on ground, two ports on one node, or a part's port on no node.

    Notes
    -----
    Every part's admittance matrix is added at its nodes, and so is each port's reference impedance, from its node
    to ground. The inverse of that terminated matrix at the port nodes, Zt, gives S = 2 R^-1/2 Zt R^-1/2 - I, with R
    the ports' impedances. Because the ports are terminated, it stays well conditioned at a resonance of the inner
    circuit.
    """
    node_of: dict[tuple[int, int], int] = {}
    nets: dict[int, rf.Network] = {}
    ground_node = None
    for k, cnx in enumerate(connections):
        for net, p in cnx:
            node_of[(id(net), p)] = k
            nets[id(net)] = net
            if net is ground:
                ground_node = k
    keep = [k for k in range(len(connections)) if k != ground_node]
    pos = {k: i for i, k in enumerate(keep)}
    port_ids = {id(p) for p in ports}
    npts = len(ports[0].frequency)
    bad = np.zeros(npts, bool)
    # Each part's admittance and the node of each of its ports, None for a port on ground.
    parts: list[tuple[np.ndarray, list]] = []
    for nid, net in nets.items():
        if nid in port_ids or net is ground:
            continue
        at = [node_of.get((nid, p)) for p in range(net.nports)]
        if any(a is None for a in at):
            return None
        y, ok = _admittance(net)
        bad |= ~ok
        parts.append((y, [pos.get(a) for a in at]))
    ext = [pos.get(node_of.get((id(p), 0))) for p in ports]
    if any(e is None for e in ext) or len(set(ext)) != len(ext):
        return None
    r = np.asarray(z0, dtype=float)
    if len(keep) >= SPARSE_FROM:
        zpp, ok = _sparse_port_z(parts, ext, r, len(keep), npts, TERMINATED_LIMIT)
    else:
        zpp, ok = _dense_port_z(parts, ext, r, len(keep), npts, TERMINATED_LIMIT)
    bad |= ~ok
    g = 1 / np.sqrt(r)
    with np.errstate(all='ignore'):
        s = 2 * g[None, :, None] * zpp * g[None, None, :] - np.eye(len(ports))
    bad |= ~np.all(np.isfinite(s), axis=(-2, -1))
    return s, bad


SPARSE_FROM = 64  # nodes: from here the terminated matrix is solved sparse (one LU per frequency, port columns only)


def _dense_port_z(parts: list, ext: list[int], r: np.ndarray, n: int, npts: int,
                  limit: float) -> tuple[np.ndarray, np.ndarray]:
    """(Zt at the port nodes (points, k, k), where it is good) of the terminated node matrix, inverted dense."""
    y_nodes = np.zeros((npts, n, n), dtype=complex)
    for y, idx in parts:
        for i, ni in enumerate(idx):
            if ni is None:
                continue
            for j, nj in enumerate(idx):
                if nj is not None:
                    y_nodes[:, ni, nj] += y[:, i, j]
    for e, rk in zip(ext, r):
        y_nodes[:, e, e] += 1 / rk
    zt, ok = _inv_masked(y_nodes, limit)
    return zt[:, ext][:, :, ext], ok


def _sparse_port_z(parts: list, ext: list[int], r: np.ndarray, n: int, npts: int,
                   limit: float) -> tuple[np.ndarray, np.ndarray]:
    """(Zt at the port nodes (points, k, k), where it is good) of the terminated node matrix, assembled sparse.

    A large schematic has hundreds of nodes, each touching a few parts, so the dense inverse (n^3 per
    frequency, and points x n^2 of memory) would be most of its solve. Each frequency is one sparse LU and k solves.
    Its condition number uses the LU's 1-norm estimate (Hager), where the dense path uses the exact 1-norm.
    """
    from scipy.sparse import csc_matrix
    from scipy.sparse.linalg import splu

    rows, cols = [], []
    for _, idx in parts:
        for ni in idx:
            if ni is None:
                continue
            for nj in idx:
                if nj is not None:
                    rows.append(ni)
                    cols.append(nj)
    rows += list(ext)
    cols += list(ext)
    key = np.asarray(cols, np.int64) * n + np.asarray(rows, np.int64)  # column-major: the CSC order
    uniq, where = np.unique(key, return_inverse=True)
    indices = (uniq % n).astype(np.int32)
    indptr = np.searchsorted(uniq // n, np.arange(n + 1)).astype(np.int32)
    data = np.zeros((npts, len(uniq)), dtype=complex)
    at = 0
    for y, idx in parts:
        live = [i for i, ni in enumerate(idx) if ni is not None]
        m = len(live) ** 2
        if not m:
            continue
        ii = np.repeat(live, len(live))
        jj = np.tile(live, len(live))
        p = where[at:at + m]
        at += m
        vals = y[:, ii, jj]
        if len(np.unique(p)) == len(p):
            data[:, p] += vals
        else:
            # Two of the part's ports are on one node, and fancy-index += would add only one of them.
            np.add.at(data, (slice(None), p), vals)
    data[:, where[at:]] += 1 / r
    k = len(ext)
    rhs = np.zeros((n, k), dtype=complex)
    rhs[ext, np.arange(k)] = 1.0
    col_abs = np.add.reduceat(np.abs(data), indptr[:-1], axis=1)  # every node has a part on it: no empty column
    a_norm = col_abs.max(axis=1)
    out = np.full((npts, k, k), np.nan, dtype=complex)
    ok = np.zeros(npts, bool)
    with np.errstate(all='ignore'):
        for f in range(npts):
            if not np.all(np.isfinite(data[f])):
                continue
            try:
                lu = splu(csc_matrix((data[f], indices, indptr), shape=(n, n)))
            except RuntimeError:
                # Exactly singular.
                continue
            x = lu.solve(rhs)
            cond = a_norm[f] * _inv_norm1(lu, n)
            out[f] = x[ext]
            ok[f] = np.isfinite(cond) and cond < limit and np.all(np.isfinite(out[f]))
    return out, ok


def _inv_norm1(lu, n: int, steps: int = 5) -> float:
    """An estimate of ||A^-1||_1 from A's LU.

    This is Hager's method for complex matrices, with Higham's alternating vector as a second guess. It is a lower
    bound, in practice within a small factor of the exact value.
    """
    x = np.full(n, 1.0 / n, dtype=complex)
    est = 0.0
    last = -1
    for it in range(steps):
        y = lu.solve(x)
        est = max(est, float(np.abs(y).sum()))
        mag = np.abs(y)
        xi = np.where(mag > 0, y / np.where(mag > 0, mag, 1), 1.0)
        z = lu.solve(xi, trans='H')
        j = int(np.argmax(np.abs(z)))
        if it > 0 and (j == last or np.abs(z[j]) <= (z.conj() @ x).real):
            break
        x = np.zeros(n, dtype=complex)
        x[j] = 1.0
        last = j
    alt = np.array([(-1) ** i * (1 + i / max(n - 1, 1)) for i in range(n)], dtype=complex)
    return max(est, 2 * float(np.abs(lu.solve(alt)).sum()) / (3 * n))


def external_s(built: Built) -> np.ndarray:
    """Return the (points, ports, ports) S matrix with the ports in `built.external` order."""
    if built.s is not None:
        return built.s
    return _circuit_s(built.circuit, built.external)


# ------------------------------------------------------------------ the analysis

READ_OUT_TYPES = (*catalog.JUNCTIONS, *catalog.LINES)


def solve(doc: dict, *, start: float | None = None, stop: float | None = None, points: int | None = None) -> dict:
    """Return the S-parameters of the schematic's ports over the sweep.

    Parameters
    ----------
    doc : dict
        The scikit-rf document.
    start, stop : float, optional
        Override the sweep's range (Hz).
    points : int, optional
        Override the sweep's number of points.

    Returns
    -------
    dict
        The frequencies, the ports, the S-parameters, warnings, the read-outs of junctions and lines, the resonances
        found, and what auto-refine added.

    Raises
    ------
    SchematicError
        If the document is invalid or the circuit cannot be solved.

    Notes
    -----
    In the sweep's 'auto' mode, and when the range is not overridden, each pass puts a window round each resonance
    the pass before shows and solves only those new frequencies. The dip polish then samples the bottom of each dip
    finer until its depth settles.
    """
    doc = document.normalize(doc)
    freq = frequency(doc, start, stop, points)
    built, s = _solved(doc, freq)
    refined: list[dict] = []
    passes = 1
    dip_rounds = 0
    if doc['sweep']['mode'] == 'auto' and all(v is None for v in (start, stop, points)):
        freq, s, refined, passes = _auto_refine(doc, freq, s)
        if refined:
            freq, s, dip_rounds = _dip_polish(doc, freq, s)
    found = refine.resonances(freq.f, s)
    sub = _line_substrate(doc)
    info = {}
    for c in doc['components']:
        if c['type'] in READ_OUT_TYPES:
            try:
                info[c['id']] = derived(c, freq, sub)
            except SchematicError:
                pass
    nports = len(built.external)
    return {
        'ok': True,
        'engine': catalog.ENGINE,
        'freq_ghz': (freq.f / 1e9).tolist(),
        'ports': [{'id': name, 'z0': built.z0[name]} for name in built.external],
        's_re': [[np.real(s[:, i, j]).tolist() for j in range(nports)] for i in range(nports)],
        's_im': [[np.imag(s[:, i, j]).tolist() for j in range(nports)] for i in range(nports)],
        'warnings': built.warnings,
        'derived': info,
        'resonances': _resonance_entries(found, refine.dips(freq.f, s, found)),
        'refined': refined,
        'passes': passes,
        'dip_rounds': dip_rounds,
    }


def _resonance_entries(found: list[dict], dips: list) -> list[dict]:
    """The resonances as the result gives them, each with the bottom of its dip when one was found.

    The linewidth kappa is an upper bound when the line is not resolved. The dip is in ``|S21|``, or ``|S11|`` for one port,
    with where it is, how deep, and the spacing there.
    """
    entries = []
    for r, dip in zip(found, dips):
        entry = {'f_ghz': r['f0'] / 1e9, 'kappa_mhz': r['kappa'] / 1e6, 'resolved': r['resolved']}
        if dip:
            entry.update({'dip_ghz': dip['f'] / 1e9, 'dip_db': dip['db'], 'dip_spacing_hz': dip['spacing']})
        entries.append(entry)
    return entries


def _auto_refine_settings(doc: dict) -> tuple[float, float]:
    """The auto-refine spacing at the line (Hz) and window width (linewidths), checked to be above 0."""
    try:
        step_hz = parse_quantity(doc['sweep']['refine_step'], 'Hz', 'Auto-refine spacing')
        kappas = parse_quantity(doc['sweep']['refine_width'], '', 'Auto-refine width')
    except QuantityError as exc:
        raise SchematicError(str(exc)) from None
    if not (step_hz > 0 and kappas > 0):
        raise SchematicError('The auto-refine spacing and width must be above 0')
    return step_hz, kappas


def _new_frequencies(f: np.ndarray, extra: np.ndarray) -> np.ndarray:
    """The frequencies of `extra` (Hz) farther than MERGE_HZ from every frequency of the sorted sweep `f`."""
    if len(f) > 1:
        at = np.searchsorted(f, extra).clip(1, len(f) - 1)
        near = np.minimum(np.abs(f[at] - extra), np.abs(f[at - 1] - extra))
    else:
        near = np.abs(f[0] - extra)
    return extra[near > refine.MERGE_HZ]


def _auto_refine(doc: dict, freq: rf.Frequency, s: np.ndarray) -> tuple[rf.Frequency, np.ndarray, list[dict], int]:
    """Run auto-refine passes, returning the sweep and S with the windows merged in, the windows kept, and the passes.

    Each pass puts a window round each resonance the pass before shows, and only the new frequencies are solved.
    """
    covered = refine.window_freqs(doc['sweep']['windows'])
    step_hz, kappas = _auto_refine_settings(doc)
    refined: list[dict] = []
    passes = 1
    while passes < refine.MAX_PASSES:
        fresh = refine.auto_windows(refine.resonances(freq.f, s), covered, step_hz, kappas)
        if not fresh:
            break
        passes += 1
        covered += refine.window_freqs(fresh)
        # The finest window of each line is the one kept, so a wide first try is dropped.
        for window in fresh:
            center_mhz = float(window['center']) * 1e3
            refined = [k for k in refined if abs(float(k['center']) * 1e3 - center_mhz) > float(k['span']) / 2]
            refined = refined + [window]
        new = _new_frequencies(freq.f, refine.merged(*refine.window_freqs(fresh)))
        if len(new):
            _, s_new = _solved(doc, rf.Frequency.from_f(new, unit='hz'))
            f_all = np.concatenate([freq.f, new])
            order = np.argsort(f_all)
            s = np.concatenate([s, s_new])[order]
            freq = rf.Frequency.from_f(f_all[order], unit='hz')
    return freq, s, refined, passes


def _dip_polish(doc: dict, freq: rf.Frequency, s: np.ndarray) -> tuple[rf.Frequency, np.ndarray, int]:
    """Sample the bottom of each dip in rounds 10 times finer until its depth settles; return the rounds done too."""
    lines = refine.resonances(freq.f, s)
    before = refine.dips(freq.f, s, lines)
    settled: set[int] = set()
    dip_rounds = 0
    for _ in range(refine.DIP_ROUNDS):
        freq, s, added = _add_points(doc, freq, s, refine.dip_points(freq.f, s, lines, settled))
        if not added:
            break
        dip_rounds += 1
        after = refine.dips(freq.f, s, lines)
        for i, (a, b) in enumerate(zip(before, after)):
            if a is None or b is None or abs(a['db'] - b['db']) < refine.DIP_SETTLED_DB:
                settled.add(i)
        before = after
    return freq, s, dip_rounds


def _add_points(doc: dict, freq: rf.Frequency, s: np.ndarray, extra: np.ndarray) -> tuple[rf.Frequency, np.ndarray, int]:
    """The sweep with the frequencies `extra` (Hz) not yet in it solved and merged in.

    The count returned is 1 when there were any new frequencies (a pass), else 0.
    """
    if len(extra):
        extra = refine.merged(extra)
    if not len(extra):
        return freq, s, 0
    at = np.searchsorted(freq.f, extra).clip(1, len(freq.f) - 1)
    new = extra[np.minimum(np.abs(freq.f[at] - extra), np.abs(freq.f[at - 1] - extra)) > refine.MERGE_HZ]
    if not len(new):
        return freq, s, 0
    _, s_new = _solved(doc, rf.Frequency.from_f(new, unit='hz'))
    f_all = np.concatenate([freq.f, new])
    order = np.argsort(f_all)
    return rf.Frequency.from_f(f_all[order], unit='hz'), np.concatenate([s, s_new])[order], 1


def _solved(doc: dict, freq: rf.Frequency) -> tuple[Built, np.ndarray]:
    """The circuit built and solved at `freq`, and its external S."""
    built = build(doc, freq)
    s = external_s(built)
    if not np.all(np.isfinite(s)):
        raise SchematicError('The circuit has no finite solution (it contains an ideal resonance or a singular loop)')
    return built, s


def touchstone_info(path: str) -> dict:
    """Port count and frequency range of a Touchstone file, for placing a block."""
    p = Path(path).expanduser()
    if not p.is_file():
        raise SchematicError(f'File not found: {path}')
    try:
        ntwk = _quiet(rf.Network, str(p))
    except Exception as exc:
        raise SchematicError(f'Could not read {p.name}: {exc}') from None
    if ntwk.nports > catalog.MAX_BLOCK_PORTS:
        raise SchematicError(f'{p.name} has {ntwk.nports} ports; the block supports up to {catalog.MAX_BLOCK_PORTS}')
    return {'path': str(p), 'name': p.stem, 'nports': ntwk.nports, 'points': len(ntwk),
            'f_start_ghz': float(ntwk.f[0] / 1e9), 'f_stop_ghz': float(ntwk.f[-1] / 1e9)}
