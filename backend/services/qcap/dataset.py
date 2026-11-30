"""The Q3D dataset QCap was trained on (SQuADDS_PlanarCapacitance), read with SQuADDS's own PlanarCapacitanceDB.

The tables are the ones ``store.py`` downloaded. This module lists the component families and their designs, and gives
one design's Q3D matrix, reference simulation and layout.

The dataset names the nets G, N, S, P1, ... (its ``net_order``). A net's index is the order of the conductor bodies in
the design's GDS, so label net i is QCap's C<i> and the app's C<i>, because ``layout.read_gds`` reads the bodies in
that order.
"""
from __future__ import annotations

import json
import math
import threading
from typing import Any

import numpy as np

from backend.services.qcap import layout, store

DESIGN_COLUMNS = ['design_id', 'layout_id', 'family', 'paper_family', 'collection', 'component_class', 'n_conductors',
                  'net_order', 'chip_w_um', 'chip_h_um', 'min_gap_um', 'metal_area_um2', 'split', 'labelled', 'notes']
LIST_COLUMNS = ['design_id', 'family', 'paper_family', 'split', 'n_conductors', 'labelled', 'min_gap_um', 'chip_w_um',
                'chip_h_um']
_SIMULATION_COLUMNS = ['simulation_id', 'solver', 'solver_version', 'role', 'substrate_material', 'eps_r',
                       'substrate_um', 'metal_model', 'metal_t_um', 'passes_completed', 'converged', 'delta_pct_final',
                       'delta_target_pct', 'wall_s']
_MAX_PAGE = 500  # rows per page of the design list, at most
_lock = threading.Lock()
_cache: dict[str, Any] = {}


class DatasetError(ValueError):
    """The dataset is not downloaded, or it has no such design or layout."""


def db():
    """SQuADDS's reader on the local tables, cached per dataset folder.

    It is constructed with ``local_dir``, so it never asks the Hugging Face Hub.

    Raises
    ------
    DatasetError
        If the dataset is not downloaded.
    """
    if not store.dataset_present():
        raise DatasetError('The capacitance dataset is not downloaded yet')
    from squadds.ml.capacitance.dataset import PlanarCapacitanceDB

    with _lock:
        if _cache.get('dir') != str(store.dataset_dir()):
            _cache.clear()
            _cache['dir'] = str(store.dataset_dir())
            _cache['db'] = PlanarCapacitanceDB(local_dir=store.dataset_dir())
        return _cache['db']


def _designs():
    """The design table (``DESIGN_COLUMNS``) as a dataframe, read once and cached."""
    with _lock:
        df = _cache.get('designs')
    if df is None:
        df = db().designs(columns=DESIGN_COLUMNS)
        with _lock:
            _cache['designs'] = df
    return df


def _clean(v):
    """A table value as plain JSON: numpy scalars and arrays converted, NaN as None."""
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (np.floating, float)):
        if math.isnan(float(v)):
            return None
        return float(v)
    if isinstance(v, np.bool_):
        return bool(v)
    if isinstance(v, np.ndarray):
        return [_clean(x) for x in v.tolist()]
    return v


def _rows(df, columns) -> list[dict]:
    """Dataframe rows as dicts of the given columns that the frame has, values cleaned."""
    return [{c: _clean(row[c]) for c in columns if c in df.columns} for _, row in df.iterrows()]


def families() -> dict:
    """Summarize the dataset per paper family.

    Returns
    -------
    dict
        ``families`` (per family: designs, labeled designs, designs per split and the conductor-count range),
        ``designs`` and ``labelled`` totals.
    """
    df = _designs()
    rows = []
    for family, group in df.groupby('paper_family', sort=True):
        rows.append({'family': family, 'designs': int(len(group)), 'labelled': int(group['labelled'].sum()),
                     'splits': {k: int(v) for k, v in group['split'].value_counts().items()},
                     'n_conductors': [int(group['n_conductors'].min()), int(group['n_conductors'].max())]})
    return {'families': rows, 'designs': int(len(df)), 'labelled': int(df['labelled'].sum())}


def designs(family: str | None = None, split: str | None = None, n_conductors: int | None = None,
            labelled: bool | None = True, search: str | None = None, offset: int = 0, limit: int = 50) -> dict:
    """A page of the designs matching the filters.

    ``search`` matches a substring of the design id, ignoring case. ``limit`` is clamped to 1..500.

    Returns
    -------
    dict
        ``total`` matches, ``offset`` and ``rows`` (``LIST_COLUMNS``).
    """
    df = _designs()
    if family:
        df = df[df['paper_family'] == family]
    if split:
        df = df[df['split'] == split]
    if n_conductors:
        df = df[df['n_conductors'] == int(n_conductors)]
    if labelled is not None:
        df = df[df['labelled'] == bool(labelled)]
    if search:
        df = df[df['design_id'].str.contains(search, case=False, regex=False)]
    limit = max(1, min(int(limit), _MAX_PAGE))
    start = max(0, int(offset))
    page = df.iloc[start: start + limit]
    return {'total': int(len(df)), 'offset': int(offset), 'rows': _rows(page, LIST_COLUMNS)}


def _row(design_id: str) -> dict:
    """One design's table row (``DESIGN_COLUMNS``), or DatasetError when there is none."""
    df = _designs()
    hit = df[df['design_id'] == design_id]
    if hit.empty:
        raise DatasetError(f'No design {design_id!r} in the dataset')
    return _rows(hit, DESIGN_COLUMNS)[0]


def label(design_id: str) -> dict | None:
    """The reference Q3D matrix ``{names, matrix_fF}``, ground first in file order, or None when there is none."""
    labels = db().labels([design_id])
    if design_id not in labels:
        return None
    matrix = labels[design_id]
    return {'names': [str(n) for n in matrix.index], 'matrix_fF': matrix.to_numpy(float).tolist()}


def simulation(design_id: str) -> dict | None:
    """The design's reference Q3D simulation settings, or None when there is none."""
    sims = db().simulations([design_id], role='reference')
    if sims.empty:
        return None
    return _rows(sims.head(1), _SIMULATION_COLUMNS)[0]


def gds_path(design_id: str):
    """The local path of the design's GDS, fetched from the Hub the first time."""
    row = _row(design_id)
    layouts = db().read('layouts', columns=['layout_id', 'path'], filters=[('layout_id', '=', row['layout_id'])])
    if layouts.empty:
        raise DatasetError(f'No layout for {design_id!r}')
    return store.ensure_gds(str(layouts['path'].iloc[0]))


def _ring(coords, ndigits: int = 3) -> list[list[float]]:
    """A closed polygon ring as rounded [x, y] points, without the repeated closing point."""
    return [[round(x, ndigits), round(y, ndigits)] for x, y in list(coords)[:-1]]


def _shape(g) -> list[dict]:
    """A (multi)polygon as ``[{outer, holes}]`` rings for drawing."""
    return [{'outer': _ring(p.exterior.coords), 'holes': [_ring(r.coords) for r in p.interiors]}
            for p in layout._parts(g)]


def design(design_id: str, with_layout: bool = True) -> dict:
    """Everything about one design.

    Returns
    -------
    dict
        ``design`` (its table row), ``params`` (generator options), ``q3d`` (see ``label``), ``simulation`` and, with
        ``with_layout``, ``layout``: the ground and conductor polygons in um and the bounds, for drawing.
    """
    row = _row(design_id)
    params = db().params([design_id]).get(design_id) or {}
    result = {'design': row, 'params': params, 'q3d': label(design_id), 'simulation': simulation(design_id)}
    if with_layout:
        ground, bodies = layout.read_gds(gds_path(design_id))
        result['layout'] = {'ground': _shape(ground),
                            'conductors': [{'name': f'C{i + 1}', 'polygons': _shape(b)} for i, b in enumerate(bodies)],
                            'bounds': [round(v, 3) for v in ground.union(bodies[0]).envelope.bounds]}
    return json.loads(json.dumps(result, default=_clean))
