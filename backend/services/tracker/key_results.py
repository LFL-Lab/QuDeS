"""The key results of each simulation kind: what a "results only" save keeps by default, by name, with units.

A definition takes the run's answer (and its request) and gives a list of results, each one of these::

    number   a value                       R.num(key, label, value, unit)
    text     a short text                  R.text(key, label, value)
    matrix   {rows, cols, values}          R.matrix(key, label, names, values, unit)
    table    {columns, rows: [{col: v}]}   R.table(key, label, columns, rows, unit)

Everything else the run gave is still offered in the Save dialog under "Other values", not ticked.

The fast estimates (the Chen meander, the meander from the design, QCap capacitance, surface loss analytic and from the Palace cross-section solve,
the transmon targets and coherence) are defined so far. Every other kind (AEDT, Palace runs, meshing, quantization)
uses the generic rule.
"""
from __future__ import annotations

import math
from typing import Any, Callable

# Longest preview of a text result (characters).
_TEXT_PREVIEW_CHARS = 80
_MHZ_PER_GHZ = 1e3


def _fmt(v: Any) -> str:
    """A value as display text, floats to six significant digits."""
    if isinstance(v, float):
        return f'{v:.6g}'
    return str(v)


class R:
    """Builders of key results. Each returns None for a missing value, so a definition can list results freely."""

    @staticmethod
    def num(key: str, label: str, value: Any, unit: str | None = None, default: bool = True) -> dict | None:
        """A number result, or None unless `value` is a finite int or float."""
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
            return None
        return {'key': key, 'label': label, 'type': 'number', 'value': value, 'unit': unit, 'preview': _fmt(value),
                'default': default}

    @staticmethod
    def text(key: str, label: str, value: Any, default: bool = True) -> dict | None:
        """A text result (a bool as 'yes' or 'no'), or None for a missing or empty value."""
        if value is None or value == '':
            return None
        if isinstance(value, bool):
            text = 'yes' if value else 'no'
        else:
            text = str(value)
        return {'key': key, 'label': label, 'type': 'text', 'value': text, 'unit': None,
                'preview': text[:_TEXT_PREVIEW_CHARS], 'default': default}

    @staticmethod
    def matrix(key: str, label: str, names: list[str], values: Any, unit: str | None = None,
               default: bool = True) -> dict | None:
        """A square matrix result, or None for no values. Rows are numbered when `names` does not fit."""
        if not isinstance(values, list) or not values:
            return None
        if len(names) == len(values):
            names = [str(n) for n in names]
        else:
            names = [str(i + 1) for i in range(len(values))]
        return {'key': key, 'label': label, 'type': 'matrix', 'unit': unit, 'default': default,
                'value': {'rows': names, 'cols': names, 'values': values}, 'preview': f'{len(values)}×{len(values)}'}

    @staticmethod
    def table(key: str, label: str, columns: list[str], rows: list[dict], unit: str | None = None,
              default: bool = True) -> dict | None:
        """A table result with the given columns, or None when no row is a dict."""
        rows = [{c: r.get(c) for c in columns} for r in rows or [] if isinstance(r, dict)]
        if not rows:
            return None
        plural = 's' if len(rows) > 1 else ''
        return {'key': key, 'label': label, 'type': 'table', 'unit': unit, 'default': default,
                'value': {'columns': columns, 'rows': rows}, 'preview': f"{len(rows)} row{plural}"}


def _d(v: Any) -> dict:
    """`v` when it is a dict, else {}."""
    return v if isinstance(v, dict) else {}


def _l(v: Any) -> list:
    """`v` when it is a list, else []."""
    return v if isinstance(v, list) else []


def _mhz(ghz: Any) -> Any:
    """A frequency in GHz as MHz, or None when it is not a number."""
    if isinstance(ghz, (int, float)) and not isinstance(ghz, bool):
        return ghz * _MHZ_PER_GHZ
    return None


def _surface(out: dict, palace: bool) -> list:
    """Surface loss: participation and Q per interface, T1 bound, and the refinement history or size scan."""
    c = out.get('c_F_per_m')
    res = [
        R.table('interfaces', 'Participation and Q per interface',
                ['name', 'thickness_nm', 'eps_r', 'tan_delta', 'p', 'q'], _l(out.get('interfaces'))),
        R.num('p_surface', 'Surface participation (MA + MS + SA)', out.get('p_surface')),
        R.num('q_total', 'Q from the losses', out.get('q_total')),
        R.num('t1_us', 'T1 bound', out.get('t1_us'), 'µs'),
        R.num('freq_ghz', 'At frequency', out.get('freq_ghz'), 'GHz'),
        R.num('c_pF_per_m', 'Capacitance per length', c * 1e12 if isinstance(c, (int, float)) else None, 'pF/m'),
        R.text('geometry', 'Geometry', f"{out.get('kind')}: width {_fmt(out.get('width_um'))} µm, gap "
                                       f"{_fmt(out.get('gap_um'))} µm, εs {_fmt(out.get('eps_s'))}"
               if out.get('kind') else None),
    ]
    if palace:
        res.append(R.table('history', 'Participation per mesh refinement', ['iteration', 'ma', 'ms', 'sa', 'substrate'],
                           _l(out.get('history'))))
    else:
        res.append(R.num('edge_cutoff_um', 'Edge cutoff', out.get('edge_cutoff_um'), 'µm'))
        res.append(R.table('scan', 'Q against size (width and gap scaled together)',
                           ['factor', 'width_um', 'gap_um', 'q_total', 'p_surface', 'q_ma', 'q_ms', 'q_sa', 'q_substrate'],
                           _l(out.get('scan'))))
    return res


def surface_loss(out: dict, _inp: Any) -> list:
    """Surface loss from the fast 2D solver."""
    return _surface(out, palace=False)


def surface_loss_palace(out: dict, _inp: Any) -> list:
    """Surface loss from the Palace cross-section solve."""
    return _surface(out, palace=True)


# ------------------------------------------------------------------------------------------------------ transmon

def _qubit(q: dict, k: str = 'qubit') -> list:
    """A transmon's frequency, anharmonicity, energies and charge dispersion."""
    return [
        R.num(f'{k}.f01_ghz', 'Qubit frequency f01', q.get('f01_ghz'), 'GHz'),
        R.num(f'{k}.alpha_mhz', 'Anharmonicity', _mhz(q.get('alpha_ghz')), 'MHz'),
        R.num(f'{k}.ec_ghz', 'EC', q.get('ec_ghz'), 'GHz'),
        R.num(f'{k}.ej_ghz', 'EJ', q.get('ej_ghz'), 'GHz'),
        R.num(f'{k}.ej_ec', 'EJ / EC', q.get('ej_ec')),
        R.num(f'{k}.f12_ghz', 'f12', q.get('f12_ghz'), 'GHz', default=False),
        R.num(f'{k}.dispersion01_mhz', 'Charge dispersion of f01', _mhz(q.get('dispersion01_ghz')), 'MHz', default=False),
    ]


def transmon_targets(out: dict, _inp: Any) -> list:
    """Transmon from targets: the qubit, the capacitance to draw, junctions, SQUID range, couplings, flux line."""
    sq = _d(out.get('squid'))
    fl = _d(out.get('flux_line'))
    return [
        *_qubit(_d(out.get('qubit'))),
        R.num('c_sum_ff', 'Total capacitance CΣ', out.get('c_sum_ff'), 'fF'),
        R.num('c_shunt_ff', 'Shunt capacitance to draw (CΣ − Cj)', out.get('c_shunt_ff'), 'fF'),
        R.table('junctions', 'Junctions', ['ej_ghz', 'lj_nh', 'ic_na', 'rn_ohm', 'area_um2', 'cj_ff'], _l(out.get('junctions'))),
        R.num('squid.f_max_ghz', 'SQUID: highest frequency (sweet spot)', sq.get('f_max_ghz'), 'GHz'),
        R.num('squid.f_min_ghz', 'SQUID: lowest frequency', sq.get('f_min_ghz'), 'GHz'),
        R.table('resonators', 'Resonator couplings',
                ['name', 'f_ghz', 'g_mhz', 'cg_ff', 'chi_mhz', 'kappa_mhz', 't1_purcell_us'], _l(out.get('resonators'))),
        R.num('flux_line.m_ph', 'Flux line M', fl.get('m_ph'), 'pH'),
        R.num('flux_line.i_phi0_ma', 'Flux line current per Φ0', fl.get('i_phi0_ma'), 'mA'),
        R.num('flux_line.t1_us', 'T1 limit from the flux line', fl.get('t1_us'), 'µs'),
    ]


def coherence(out: dict, _inp: Any) -> list:
    """Coherence: T1 and T2, the budget per channel, and the sweep against flux."""
    return [
        R.num('t1_us', 'T1', out.get('t1_us'), 'µs'),
        R.num('t2_ramsey_us', 'T2 Ramsey', out.get('t2_ramsey_us'), 'µs'),
        R.num('t2_echo_us', 'T2 echo', out.get('t2_echo_us'), 'µs'),
        R.num('t2_limit_us', '2 T1 limit', out.get('t2_limit_us'), 'µs', default=False),
        *_qubit(_d(out.get('qubit')))[:2],
        R.table('t1', 'T1 by channel', ['name', 'kind', 't_us', 'share'], _l(out.get('t1')), 'µs'),
        R.table('tphi', 'Dephasing by channel', ['name', 'kind', 't_us', 't_echo_us'], _l(out.get('tphi')), 'µs'),
        R.table('sweep', 'Against flux', ['flux', 'f01_ghz', 't1_us', 't2_ramsey_us', 't2_echo_us', 'tphi_flux_us'],
                _l(out.get('sweep'))),
    ]


def qcap_capacitance(out: dict, _inp: Any) -> list:
    """QCap capacitance: the Maxwell matrix, per-net totals, junctions and the model used."""
    nets = [str(n.get('name')) for n in _l(out.get('nets'))]
    m = _l(out.get('matrix_fF'))
    rows = []
    for i, n in enumerate(_l(out.get('nets'))):
        row = m[i] if i < len(m) and isinstance(m[i], list) else []
        rows.append({'net': n.get('name'), 'components': ', '.join(n.get('components') or []),
                     'c_total_ff': row[i] if i < len(row) else None,
                     'c_ground_ff': sum(x for x in row if isinstance(x, (int, float))) if row else None})
    return [
        R.matrix('matrix_fF', 'Maxwell capacitance matrix', nets, m, 'fF'),
        R.table('nets', 'Nets: total capacitance and capacitance to ground', ['net', 'components', 'c_total_ff',
                                                                              'c_ground_ff'], rows, 'fF'),
        R.table('junctions', 'Junctions (the Lj of each)', ['name', 'component', 'nets', 'lj_nh'],
                [{**j, 'nets': ' - '.join(j.get('nets') or [])} for j in _l(out.get('junctions'))], 'nH'),
        R.text('method', 'Method', out.get('method')),
    ]


# ------------------------------------------------------------------------------------------------------ meander

def meander_chen(out: dict, _inp: Any) -> list:
    """Meander resonator: its resonances, total length, and the same length unmeandered."""
    modes = _l(out.get('modes_ghz'))
    return [
        R.num('f0_ghz', 'Fundamental resonance', modes[0] if modes else None, 'GHz'),
        R.table('modes', 'Resonances (poles of Z_in)', ['mode', 'f_ghz'],
                [{'mode': i, 'f_ghz': f} for i, f in enumerate(modes)], 'GHz'),
        R.num('length_um', 'Total length N d + (N - 1) π s', out.get('length_um'), 'µm'),
        R.num('unmeandered_f0_ghz', 'Same length, not meandered', out.get('unmeandered_f0_ghz'), 'GHz'),
    ]


def meander_design(out: dict, _inp: Any) -> list:
    """Meander resonator from a design: Chen's inputs as read, how the drawn line maps onto them, and the resonances."""
    modes = _l(out.get('modes_ghz'))
    prof = _d(out.get('profile'))
    return [
        R.text('route', 'Resonator', out.get('route')),
        R.num('f0_ghz', 'Fundamental resonance', modes[0] if modes else None, 'GHz'),
        R.table('modes', 'Resonances (poles of Z_in)', ['mode', 'f_ghz'],
                [{'mode': i, 'f_ghz': f} for i, f in enumerate(modes)], 'GHz'),
        R.num('n', 'Straights N', prof.get('n')),
        R.num('d_um', 'Coupled length d', prof.get('d_um'), 'µm'),
        R.num('s_um', 'Spacing s', prof.get('s_um'), 'µm'),
        R.num('w_um', 'Trace width w', prof.get('w_um'), 'µm'),
        R.num('g_um', 'Gap g', prof.get('g_um'), 'µm'),
        R.num('drawn_um', 'Drawn length', prof.get('drawn_um'), 'µm'),
        R.num('chen_um', "Chen's length, with the connecting lines", prof.get('chen_um'), 'µm'),
        R.table('bends', 'Bends: drawn length and pi s', ['side', 'drawn_um', 'chen_um'], _l(prof.get('bends')), 'µm',
                default=False),
        R.num('unmeandered_f0_ghz', 'Same length, not meandered', out.get('unmeandered_f0_ghz'), 'GHz'),
    ]


DEFINED: dict[str, Callable[[dict, Any], list]] = {
    'estimate.meander-chen': meander_chen,
    'estimate.meander-design': meander_design,
    'estimate.qcap': qcap_capacitance,
    'estimate.surface-loss': surface_loss,
    'estimate.surface-loss-palace': surface_loss_palace,
    'estimate.transmon-targets': transmon_targets,
    'estimate.coherence': coherence,
}


def defined(kind: str, outputs: Any, inputs: Any) -> list[dict] | None:
    """Return the kind's key results, or None when the kind has no definition yet.

    Results that came out None are dropped, and each kept one is marked ``defined``.
    """
    fn = DEFINED.get(kind)
    if fn is None or not isinstance(outputs, dict):
        return None
    return [{**r, 'defined': True} for r in fn(outputs, inputs) if r]
