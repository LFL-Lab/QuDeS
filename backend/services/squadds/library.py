"""The SQuADDS database as dataframes, and the queries the panel makes on it. This runs in worker.py.

The numbers are SQuADDS's own. The files are read the way SQuADDS's ``SQuADDS_DB.get_dataset`` reads them: one record
per simulation, with the second level of nesting flattened into columns. The qubit and resonator tables are merged the
way its ``create_system_df`` merges them, on the claw length both were simulated with. The closest designs come from its
own ``Analyzer.find_closest`` and ``ScalingInterpolator``.

This module adds two things. Each query gets a fresh analyzer, because the Hamiltonian columns depend on the targets and
SQuADDS's analyzer would keep the first query's for a quarter-wave system. And the results come back as plain JSON,
with each design in one shape whatever system it came from (see :func:`design_of`).
"""
from __future__ import annotations

import copy
import json
import math
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from backend.services.squadds import store
from backend.services.squadds.systems import check_query

QUBIT_FILE = 'qubit-TransmonCross-cap_matrix.json'
CAVITY_FILE = 'cavity_claw-RouteMeander-eigenmode.json'
MERGER_TERMS = ['claw_length']  # what the qubit and the resonator tables share (SQuADDS_DB.claw_merger_terms)

# the claw of a TransmonCross readout pad: what Qiskit Metal's TransmonCross reads
CLAW_KEYS = ('connector_type', 'claw_length', 'ground_spacing', 'claw_width', 'claw_gap', 'claw_cpw_length',
             'claw_cpw_width', 'connector_location')
QUBIT_KEYS = ('cross_width', 'cross_length', 'cross_gap')
CLT_KEYS = ('prime_width', 'prime_gap', 'second_width', 'second_gap', 'coupling_space', 'coupling_length',
            'down_length', 'open_termination')
PARAM_KEYS = ('qubit_frequency_GHz', 'anharmonicity_MHz', 'g_MHz', 'cavity_frequency_GHz', 'kappa_kHz', 'EC', 'EJ')
CAP_KEYS = ('cross_to_ground', 'cross_to_claw', 'claw_to_ground', 'cross_to_cross', 'claw_to_claw')

# L_J = (Phi0 / 2 pi)^2 / (h E_J). With E_J in GHz and L_J in nH the 1e9s cancel: L_J [nH] = 163.46 / E_J [GHz].
_PHI0 = 2.067833848e-15  # Wb
_H = 6.62607015e-34  # J s
LJ_NH_GHZ = (_PHI0 / (2 * math.pi)) ** 2 / _H

_DEFAULT_MEANDER_SPACING = '200um'  # Qiskit Metal's RouteMeander default, used when SQuADDS stores none
_DEFAULT_LEAD = '50um'  # straight lead before the meander, used when SQuADDS stores none (the app's own choice)


def lj_nh(ej_ghz: Any) -> float | None:
    """Junction inductance in nH from E_J in GHz, or None when E_J is not a positive finite number."""
    try:
        ej = float(ej_ghz)
    except (TypeError, ValueError):
        return None
    if ej > 0 and math.isfinite(ej):
        return LJ_NH_GHZ / ej
    return None


def _inflate(value: Any) -> Any:
    """Some nested options come as JSON strings: parse them into dicts all the way down."""
    if isinstance(value, str) and value.lstrip().startswith('{'):
        try:
            value = json.loads(value)
        except ValueError:
            return value
    if isinstance(value, dict):
        return {k: _inflate(v) for k, v in value.items()}
    return value


def _plain(value: Any) -> Any:
    """A value made JSON-safe: numpy scalars as numbers, NaN and infinities as None, anything else unknown as text."""
    if isinstance(value, dict):
        return {str(k): _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    if hasattr(value, 'item') and not isinstance(value, (str, bytes)):
        try:
            value = value.item()
        except (TypeError, ValueError):
            return str(value)
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def _pick(src: Any, keys: tuple[str, ...]) -> dict:
    """The given keys of a dict that are present and not None, made JSON-safe."""
    src = src if isinstance(src, dict) else {}
    return {k: _plain(src[k]) for k in keys if k in src and src[k] is not None}


def _readout(options: dict) -> dict:
    """The claw options of the readout pad, or of the first pad when none is called 'readout'."""
    pads = options.get('connection_pads') or {}
    pad = pads.get('readout')
    if not pad:
        pad = next(iter(pads.values())) if pads else {}
    return _pick(pad, CLAW_KEYS)


def _stored_lj_nh(qubit_options: dict) -> float | None:
    """The Lj an interpolated design carries on its readout pad, as '<value>nH', in nH."""
    pad = (qubit_options.get('connection_pads') or {}).get('readout') or {}
    lj = pad.get('Lj')
    if isinstance(lj, str) and lj.endswith('nH'):
        try:
            return float(lj[:-2])
        except ValueError:
            pass
    return None


def _resonator_parts(cavity_options: dict) -> tuple[dict, dict]:
    """The coupler and the meandered resonator of a resonator's options, in ``design_of``'s shape."""
    cpw = cavity_options.get('cpw_opts') or cavity_options.get('cpw_options') or {}
    if 'left_options' in cpw:  # the unified layout of a merged row
        cpw = cpw['left_options']
    cplr = cavity_options.get('cplr_opts') or cavity_options.get('coupler_options') or {}
    lead = cpw.get('lead') or {}
    coupler = {'type': 'CLT', 'component': 'CoupledLineTee', 'options': _pick(cplr, CLT_KEYS)}
    resonator = {
        'total_length': _plain(cpw.get('total_length')),
        'trace_width': _plain(cpw.get('trace_width')),
        'trace_gap': _plain(cpw.get('trace_gap')),
        'fillet': _plain(cpw.get('fillet')),
        'meander_spacing': _plain((cpw.get('meander') or {}).get('spacing') or _DEFAULT_MEANDER_SPACING),
        'lead': _plain(lead.get('start_straight') or _DEFAULT_LEAD),
    }
    return coupler, resonator


def design_of(qubit_options: Any = None, cavity_options: Any = None, ej_ghz: Any = None) -> dict:
    """One design, in the same shape for every system.

    Parameters
    ----------
    qubit_options : dict, optional
        A TransmonCross's options, as SQuADDS stores them.
    cavity_options : dict, optional
        A resonator's ``{claw_opts, cpw_opts, cplr_opts}``, as SQuADDS stores them.
    ej_ghz : float, optional
        E_J in GHz, for Lj when the qubit options do not carry it.

    Returns
    -------
    dict
        The design::

            {"qubit": {"cross_width", "cross_length", "cross_gap", "claw": {...}} or None,
             "claw": {...} or None,                       # the resonator's claw, when there is no qubit
             "coupler": {"type": "CLT", "component": "CoupledLineTee", "options": {...}} or None,
             "resonator": {"total_length", "trace_width", "trace_gap", "fillet", "meander_spacing", "lead"} or None,
             "Lj_nH": float or None}

    Notes
    -----
    The resonator's ``total_length`` is SQuADDS's: the meander alone, without the coupler's trace.
    """
    q = _inflate(copy.deepcopy(qubit_options)) if qubit_options is not None else None
    c = _inflate(copy.deepcopy(cavity_options)) if cavity_options is not None else None
    design: dict[str, Any] = {'qubit': None, 'claw': None, 'coupler': None, 'resonator': None, 'Lj_nH': None}
    if isinstance(q, dict):
        design['qubit'] = {**_pick(q, QUBIT_KEYS), 'claw': _readout(q)}
        design['Lj_nH'] = _stored_lj_nh(q)
    if isinstance(c, dict):
        design['coupler'], design['resonator'] = _resonator_parts(c)
        if design['qubit'] is None:
            design['claw'] = _readout(c.get('claw_opts') or {})
    if design['Lj_nH'] is None:
        design['Lj_nH'] = lj_nh(ej_ghz)
    if design['Lj_nH'] is not None:
        design['Lj_nH'] = round(design['Lj_nH'], 4)
    return design


class Library:
    """The two database tables, read once, and the qubit x resonator table, merged once (a few seconds)."""

    def __init__(self, folder: Path | str | None = None, qubits=None, cavities=None):
        self.folder = Path(folder) if folder else store.dataset_dir()
        self._qubits = qubits
        self._cavities = cavities
        self._merged = None

    def _read(self, name: str):
        """One database file as a dataframe, flattened the way SQuADDS flattens it."""
        import pandas as pd
        from squadds.core.utils_dataframe import flatten_df_second_level

        path = self.folder / name
        if not path.is_file():
            raise FileNotFoundError(f'{path} is not there: download the SQuADDS database first')
        with open(path, encoding='utf-8') as fh:
            return flatten_df_second_level(pd.DataFrame(json.load(fh)))

    def qubits(self):
        """The TransmonCross qubit table."""
        if self._qubits is None:
            self._qubits = self._read(QUBIT_FILE)
        return self._qubits

    def cavities(self):
        """The quarter-wave resonators on a coupled line tee.

        The half-wave ones would need the 85 MB merged table SQuADDS publishes separately, which is not used.
        """
        if self._cavities is None:
            df = self._read(CAVITY_FILE)
            if 'coupler_type' in df.columns:
                df = df[df['coupler_type'] == 'CLT']
            if 'resonator_type' in df.columns:
                df = df[df['resonator_type'] == 'quarter']
            self._cavities = df.reset_index(drop=True)
        return self._cavities

    def merged(self):
        """Every qubit with every resonator simulated with the same claw length."""
        if self._merged is None:
            from squadds.core.db_merge import create_qubit_cavity_dataframe

            self._merged = create_qubit_cavity_dataframe(self.qubits().copy(), self.cavities().copy(),
                                                         merger_terms=list(MERGER_TERMS))
        return self._merged

    def load(self) -> dict:
        """Read and merge the tables, and return their sizes."""
        return {'qubits': len(self.qubits()), 'resonators': len(self.cavities()), 'combinations': len(self.merged())}

    def _analyzer(self, system: str):
        """A fresh SQuADDS Analyzer on a stand-in for ``SQuADDS_DB`` with the attributes it reads."""
        from squadds.core.analysis import Analyzer

        common = dict(selected_component_name=None, selected_component=None, selected_data_type=None,
                      selected_confg=None, selected_qubit='TransmonCross', selected_cavity='RouteMeander',
                      coupler_df=None, claw_merger_terms=list(MERGER_TERMS))
        if system == 'qubit':
            db = SimpleNamespace(**common, selected_system='qubit', selected_df=self.qubits().copy(),
                                 selected_resonator_type=None, selected_coupler=None, qubit_df=self.qubits(),
                                 cavity_df=None)
        elif system == 'cavity':
            db = SimpleNamespace(**common, selected_system='cavity_claw', selected_df=self.cavities().copy(),
                                 selected_resonator_type='quarter', selected_coupler='CLT', qubit_df=None,
                                 cavity_df=self.cavities())
        else:
            db = SimpleNamespace(**common, selected_system=['qubit', 'cavity_claw'], selected_df=self.merged().copy(),
                                 selected_resonator_type='quarter', selected_coupler='CLT', qubit_df=self.qubits(),
                                 cavity_df=self.cavities())
        return Analyzer(db=db)

    def query(self, system: str, targets: dict, num_top: int = 5, metric: str = 'Euclidean',
              interpolate: bool = True) -> dict:
        """The designs closest to the targets, and for a qubit + resonator system one scaled onto them.

        Returns
        -------
        dict
            ``system``, ``targets``, ``metric``, ``rows`` (see ``_row``), ``interpolated`` (or None), ``ranges`` (each
            target's range in the database), ``outside`` (targets outside it), ``size`` and ``notes``.

        Raises
        ------
        QueryError
            For a query ``systems.check_query`` refuses.
        """
        system, values, num_top, metric = check_query(system, targets, num_top, metric)
        analyzer = self._analyzer(system)
        asked = dict(values)
        if system != 'qubit':
            asked['resonator_type'] = 'quarter'
        closest = analyzer.find_closest(dict(asked), num_top=num_top, metric=metric, display=False)
        df = analyzer.df
        ranges = {k: [_plain(df[k].min()), _plain(df[k].max())] for k in values if k in df.columns}
        outside = [k for k, v in values.items() if k in ranges and None not in ranges[k]
                   and not ranges[k][0] <= v <= ranges[k][1]]
        rows = [self._row(system, idx, row, values) for idx, row in closest.iterrows()]
        interpolated, notes = None, []
        if interpolate and system == 'qubit_cavity':
            try:
                interpolated = self._interpolate(analyzer, asked)
            except Exception as exc:  # noqa: BLE001 - the closest designs still stand
                notes.append(f'The interpolated design could not be made: {type(exc).__name__}: {exc}')
        return {'system': system, 'targets': values, 'metric': metric, 'rows': rows, 'interpolated': interpolated,
                'ranges': ranges, 'outside': outside, 'size': int(len(df)), 'notes': notes}

    @staticmethod
    def _row(system: str, idx: Any, row: Any, targets: dict) -> dict:
        """One found design: its Hamiltonian parameters, capacitances, relative error per target and geometry."""
        keys = row.index
        params = {k: _plain(row[k]) for k in PARAM_KEYS if k in keys}
        if params.get('EJ') is not None:
            params['Lj_nH'] = lj_nh(params['EJ'])
        caps = {k: _plain(row[k]) for k in CAP_KEYS if k in keys}
        if system == 'qubit':
            design = design_of(row['design_options'], None, row.get('EJ'))
        elif system == 'cavity':
            design = design_of(None, row['design_options'])
        else:  # the device as SQuADDS unifies it: the claw meets the resonator directly (no claw CPW stub)
            unified = _inflate(row['design_options'])
            design = design_of(unified['qubit_options'], unified['cavity_claw_options'], row.get('EJ'))
        error = {}
        for key, target in targets.items():
            if params.get(key) is not None and target:
                error[key] = (params[key] - target) / abs(target)
            else:
                error[key] = None
        return {'id': str(idx), 'params': params, 'caps_fF': caps, 'error': error, 'design': design}

    @staticmethod
    def _interpolate(analyzer, asked: dict) -> dict:
        """The closest design scaled onto the targets by SQuADDS's ScalingInterpolator."""
        from squadds.interpolations.physics import ScalingInterpolator

        df = ScalingInterpolator(analyzer, dict(asked)).get_design()
        first = df.iloc[0]
        unified = _inflate(first['design_options'])
        return {'id': 'interpolated', 'design': design_of(unified['qubit_options'], unified['cavity_claw_options']),
                'method': 'SQuADDS ScalingInterpolator: the closest qubit-claw design scaled to the anharmonicity and '
                          'g, the closest resonator to the frequency and kappa'}
