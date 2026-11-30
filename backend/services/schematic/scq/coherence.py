"""Coherence of one qubit or circuit, from scqubits' noise model.

For each noise channel this gives T1 or Tφ (scqubits' ``t1_*`` and ``tphi_1_over_f_*`` methods), then the effective
T1 and T2, and the same against a swept parameter.

Times are in ns, scqubits' time unit for energies in GHz. A level pair is a lower level `l` and an upper level `u`.
T1 is the decay u -> l, summed with l -> u unless `total` is off, as scqubits does. Tφ is the dephasing of the l-u
superposition.
"""
from __future__ import annotations

import re
from typing import Any

import numpy as np

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog, runtime, spectrum, sweep, values
from backend.services.schematic.scq.model import Model, Sub

_SWEEP_POINTS = 200  # default number of points of a coherence sweep


def base_name(channel: str) -> str:
    """Return a channel name without a circuit's per-branch index: ``'t1_capacitive0'`` gives ``'t1_capacitive'``."""
    if channel in catalog.CHANNELS:
        return channel
    return re.sub(r'\d+$', '', channel)


def supported(sub: Sub) -> list[str]:
    """Return the noise channels of a subsystem that this engine offers."""
    names = list(sub.obj.supported_noise_channels())
    return [n for n in names if base_name(n) in catalog.CHANNELS]


def channel_options(channel: str, raw: dict | None) -> dict[str, float]:
    """Return the options of `channel` read from the request.

    The options are numbers by the catalog's parameter names. A blank optional value is left out, so scqubits uses its
    default.
    """
    spec = catalog.CHANNELS[base_name(channel)]
    raw = raw or {}
    options: dict[str, float] = {}
    for param in spec['params']:
        typed = str(raw.get(param['key'], param['default'])).strip()
        value = values.read(param, typed, channel)
        if value is not None:
            options[param['key']] = value
    return options


def _kind(channel: str) -> str:
    """'t1' or 'tphi'."""
    return catalog.CHANNELS[base_name(channel)]['kind']


def _pair(levels: Any, dim: int) -> tuple[int, int]:
    """The level pair (lower, upper), (0, 1) if `levels` is unreadable."""
    try:
        low, up = (int(levels[0]), int(levels[1]))
    except (TypeError, ValueError, IndexError):
        low, up = 0, 1
    if low < 0 or up <= low:
        raise SchematicError('The level pair is a lower level and a higher one, for example 0 and 1')
    if up >= dim:
        raise SchematicError(f'The subsystem has only {dim} levels')
    return low, up


def _channel_call(sub: Sub, name: str, opts: dict, low: int, up: int, total: bool, esys, rate: bool = False) -> float:
    """The time (ns) or, with `rate`, the rate of one channel between levels `low` and `up`."""
    method = getattr(sub.obj, name)
    if _kind(name) == 't1':
        return float(method(i=up, j=low, total=total, esys=esys, get_rate=rate, **opts))
    return float(method(i=low, j=up, esys=esys, get_rate=rate, **opts))


def _point(sub: Sub, chosen: list[tuple[str, dict]], low: int, up: int, total: bool) -> dict[str, Any]:
    """Times (ns) of each channel and the effective T1, Tφ and T2 at the present parameter values.

    The effective Tφ is the inverse of the summed dephasing rates.
    """
    esys = sub.obj.eigensys(evals_count=up + 1)
    rows = []
    for name, opts in chosen:
        try:
            rows.append({'channel': name, 'kind': _kind(name),
                         'time': _channel_call(sub, name, opts, low, up, total, esys),
                         'rate': _channel_call(sub, name, opts, low, up, total, esys, rate=True)})
        except Exception as exc:
            raise SchematicError(f'{sub.id}: {name} failed ({exc})', sub.parts[0]) from None
    t1_channels = [(n, {**o, 'i': up, 'j': low, 'total': total}) for n, o in chosen if _kind(n) == 't1']
    tphi_channels = [(n, {**o, 'i': low, 'j': up}) for n, o in chosen if _kind(n) == 'tphi']
    result: dict[str, Any] = {'channels': rows, 't1_effective': None, 'tphi_effective': None, 't2_effective': None}
    try:
        if t1_channels:
            result['t1_effective'] = float(sub.obj.t1_effective(noise_channels=t1_channels, common_noise_options={},
                                                                esys=esys))
        if tphi_channels:
            rate = sum(r['rate'] for r in rows if r['kind'] == 'tphi')
            result['tphi_effective'] = float(1.0 / rate) if rate else None
        if t1_channels or tphi_channels:
            result['t2_effective'] = float(sub.obj.t2_effective(noise_channels=t1_channels + tphi_channels,
                                                                common_noise_options={}, esys=esys))
    except Exception as exc:
        raise SchematicError(f'{sub.id}: the effective times failed ({exc})', sub.parts[0]) from None
    return result


def _choose(sub: Sub, channels: Any) -> list[tuple[str, dict]]:
    """The requested channels with their options, checked against what the subsystem supports."""
    known = supported(sub)
    if not isinstance(channels, list) or not channels:
        raise SchematicError('Choose at least one noise channel')
    chosen = []
    for entry in channels:
        if isinstance(entry, dict):
            name, raw_options = entry['name'], entry.get('params')
        else:
            name, raw_options = str(entry), None
        if name not in known:
            raise SchematicError(f"{name} is not a noise channel of {sub.id} (it has {', '.join(known) or 'none'})",
                                 sub.parts[0])
        chosen.append((name, channel_options(name, raw_options)))
    return chosen


def _prepare(model: Model, target: str | None) -> Sub:
    """The subsystem whose coherence is asked for, checked to have noise channels."""
    sub = spectrum.target_of(model, target)
    if sub is None:
        raise SchematicError('Coherence is computed for one qubit or circuit: choose it in the list '
                             '(couplings do not enter scqubits\' noise model)')
    if not sub.info.get('cls') or not hasattr(sub.obj, 'supported_noise_channels'):
        raise SchematicError(f'{sub.id} has no noise channels in scqubits')
    spectrum.dense_check(model, sub)
    return sub


def coherence(model: Model, target: str | None, channels: Any, levels: Any = (0, 1),
              total: bool = True) -> dict[str, Any]:
    """Return T1 or Tφ of each channel and the effective times at the present parameter values.

    Parameters
    ----------
    model : Model
        The built model.
    target : str or None
        The subsystem id.
    channels : list
        Channel names, or ``{'name', 'params'}`` objects with the channel's options.
    levels : pair of int
        The lower and upper level.
    total : bool
        Sum the T1 rates of both directions.

    Returns
    -------
    dict
        ``target``, ``levels``, ``total``, ``unit`` (``'ns'``), ``channels`` and the effective times.
    """
    sub = _prepare(model, target)
    low, up = _pair(levels, int(sub.obj.hilbertdim()))
    point = _point(sub, _choose(sub, channels), low, up, bool(total))
    return {'target': sub.id, 'levels': [low, up], 'total': bool(total), 'unit': 'ns', **point}


def available(model: Model, target: str | None) -> dict[str, Any]:
    """Return the noise channels the target subsystem supports."""
    sub = _prepare(model, target)
    return {'target': sub.id, 'channels': supported(sub)}


def coherence_sweep(model: Model, target: str | None, channels: Any, params: list, levels: Any = (0, 1),
                    total: bool = True) -> dict[str, Any]:
    """Return the coherence times against a parameter of the subsystem.

    This is scqubits' ``plot_coherence_vs_paramvals`` as data. Arguments are as in `coherence`, plus `params`, whose
    first entry is the swept parameter (see ``sweep.axis``). The parameter is put back to its base value afterward.
    """
    sub = _prepare(model, target)
    low, up = _pair(levels, int(sub.obj.hilbertdim()))
    chosen = _choose(sub, channels)
    param, x = sweep.axis(model, params[0], _SWEEP_POINTS)
    if not param.touches or param.touches[0] is not sub.obj:
        raise SchematicError('Choose a parameter of the subsystem itself to sweep')
    runtime.check_work(len(x) * (len(chosen) + 2), int(sub.obj.hilbertdim()))
    deadline = runtime.Deadline()
    times_by_channel: dict[str, list] = {n: [] for n, _ in chosen}
    effective: dict[str, list] = {'t1_effective': [], 'tphi_effective': [], 't2_effective': []}
    for value in x:
        deadline.check('The coherence sweep')
        param.apply(float(value))
        point = _point(sub, chosen, low, up, bool(total))
        for row in point['channels']:
            times_by_channel[row['channel']].append(row['time'])
        for key in effective:
            effective[key].append(point[key])
    param.apply(param.base)
    series = [{'channel': n, 'kind': _kind(n), 'y': runtime.reals(np.array(times, dtype=float))}
              for n, times in times_by_channel.items()]
    effective_series = {}
    for key, times in effective.items():
        with_gaps = [np.nan if t is None else t for t in times]
        effective_series[key] = runtime.reals(np.array(with_gaps, dtype=float))
    return {'target': sub.id, 'levels': [low, up], 'unit': 'ns', 'param': sweep.param_info(param),
            'x': runtime.reals(x), 'series': series, **effective_series}
