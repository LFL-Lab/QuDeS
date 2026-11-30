"""SQuADDS on the real database, through to a built Qiskit Metal layout.

The rules (on top of the unit tests' tiny database):
- the published files read and merge into the tables SQuADDS works on (thousands of qubits and quarter-wave
  resonators, tens of thousands of combinations);
- a query for a 4 GHz / -200 MHz qubit read out by a 6.2 GHz, 120 kHz resonator with g = 70 MHz finds designs within
  15 percent of each target, and the interpolated design;
- placed in a Qiskit Metal design, the closest and the interpolated designs build without an error, the route joins
  the coupler to the claw, and the resonator Metal draws is SQuADDS's meander length (the Design tab's total length
  less the coupled line tee's secondary trace, which it counts too).

Skipped unless the database is on this computer: the app's user_data/squadds/SQuADDS_DB (the panel's Download), or
the folder in QUDES_SQUADDS_REAL_DIR. Never downloads.
"""
from __future__ import annotations

import os
from pathlib import Path

import pytest

from backend.services import app_paths
from backend.services.squadds import library, to_design

REAL = Path(os.environ.get('QUDES_SQUADDS_REAL_DIR') or app_paths.ROOT / 'user_data' / 'squadds' / 'SQuADDS_DB')
pytestmark = pytest.mark.skipif(not ((REAL / library.QUBIT_FILE).is_file() and (REAL / library.CAVITY_FILE).is_file()),
                                reason=f'the SQuADDS database is not downloaded ({REAL})')

TARGETS = {'qubit_frequency_GHz': 4.0, 'anharmonicity_MHz': -200, 'cavity_frequency_GHz': 6.2, 'kappa_kHz': 120, 'g_MHz': 70}


@pytest.fixture(scope='module')
def result(tmp_path_factory):
    import tempfile

    old, tempfile.tempdir = tempfile.tempdir, str(tmp_path_factory.mktemp('tmp'))  # pyaedt's import log: not in the system temp
    try:
        import squadds.core.analysis  # noqa: F401
    finally:
        tempfile.tempdir = old
    lib = library.Library(REAL)
    counts = lib.load()
    return counts, lib.query('qubit_cavity', dict(TARGETS), num_top=5)


def test_the_published_tables_load(result):
    counts, _ = result
    assert counts['qubits'] > 1000 and counts['resonators'] > 500 and counts['combinations'] > 10000


def test_the_closest_designs_are_near_the_targets(result):
    _, r = result
    assert len(r['rows']) == 5 and not r['outside']
    for key, err in r['rows'][0]['error'].items():
        assert abs(err) < 0.15, (key, err)
    assert r['interpolated']['design']['qubit']['cross_length'].endswith('um')


def _built_route_length(doc):
    from backend.services.layout import engine_metal

    built = engine_metal.build(doc)
    assert not built['errors'], built['errors']
    assert all(c['ok'] for c in built['connections']), built['connections']
    ns = {}
    exec(built['script'].replace('gui = MetalGUI(design)', '').replace('gui.', '#gui.'), ns)  # noqa: S102 - generated here, no GUI
    route = ns['design'].components[f"{doc['connections'][0]['id']}_route"]
    return float(route.options._actual_length.split()[0])


@pytest.mark.parametrize('which', ['closest', 'interpolated'])
def test_a_placed_design_builds_with_the_resonator_squadds_simulated(result, which):
    _, r = result
    design = r['rows'][0]['design'] if which == 'closest' else r['interpolated']['design']
    placed = to_design.add({'tool': 'metal', 'name': 'squadds', 'chip': {'size_x': 5, 'size_y': 3},
                            'instances': [], 'connections': []}, design, system='qubit_cavity')
    drawn_mm = _built_route_length(placed['doc'])
    assert drawn_mm == pytest.approx(to_design.um(design['resonator']['total_length']) / 1000, abs=2e-3)
