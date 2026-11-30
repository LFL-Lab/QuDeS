"""SQuADDS queries (services/squadds/library.py) on a tiny database written by the test (squadds_fixture.py).

The rules:
- the files are read as SQuADDS reads them; only the quarter-wave resonators on a coupled line tee are offered (the
  half-wave ones are filtered out);
- a query returns the closest designs, SQuADDS's own ranking (its Analyzer), with their simulated Hamiltonian
  parameters, the junction inductance the targets need, the relative error to each target and the design in one shape
  for every system: the qubit (cross and claw), the coupler (CoupledLineTee options) and the resonator (meander length,
  CPW width / gap, fillet, spacing, lead);
- each query is fresh: the Hamiltonian columns depend on the targets (E_J comes from the target frequency and
  anharmonicity), so a second query with other targets is not answered from the first one's numbers;
- the qubit + resonator system gives the device as SQuADDS unifies it (the claw meets the resonator: no claw CPW stub)
  and also SQuADDS's interpolated design (ScalingInterpolator);
- the library's range of each target and the targets outside it are reported;
- design_of reads the nested options whatever way SQuADDS stored them (JSON strings, the merged table's layout).

Imports the real SQuADDS (10-20 s, once per test run) - but no network and no downloaded database.
"""
from __future__ import annotations

import json
import math

import pytest

from backend.services.squadds import library
from backend.services.squadds.systems import QueryError

from squadds_fixture import QUBITS, import_squadds_quietly, write


@pytest.fixture(scope='module')
def lib(tmp_path_factory):
    import_squadds_quietly(tmp_path_factory.mktemp('tmp'))
    return library.Library(write(tmp_path_factory.mktemp('squadds_db')))


QC = {'qubit_frequency_GHz': 4.5, 'anharmonicity_MHz': -180, 'cavity_frequency_GHz': 6.2, 'kappa_kHz': 150, 'g_MHz': 60}


def test_the_tables_are_read_and_only_quarter_wave_clt_resonators_are_kept(lib):
    counts = lib.load()
    assert counts['qubits'] == 4 and counts['resonators'] == 3
    assert set(lib.cavities()['coupler_type']) == {'CLT'}
    # merged on the claw length: 2 qubits x 2 resonators with a 150 um claw, 2 x 1 with a 200 um claw
    assert counts['combinations'] == 6


def test_a_qubit_query_ranks_designs_with_their_parameters_and_junction(lib):
    r = lib.query('qubit', {'qubit_frequency_GHz': 4.5, 'anharmonicity_MHz': -180}, num_top=2)
    assert r['system'] == 'qubit' and len(r['rows']) == 2 and r['size'] == 4
    first = r['rows'][0]
    p = first['params']
    assert set(p) >= {'qubit_frequency_GHz', 'anharmonicity_MHz', 'EC', 'EJ', 'Lj_nH'}
    assert p['Lj_nH'] == pytest.approx(library.LJ_NH_GHZ / p['EJ'])
    assert first['error']['anharmonicity_MHz'] == pytest.approx((p['anharmonicity_MHz'] + 180) / 180)
    d = first['design']
    assert d['qubit']['cross_length'].endswith('um') and d['qubit']['claw']['claw_length'].endswith('um')
    assert d['coupler'] is None and d['resonator'] is None and d['Lj_nH'] > 0
    assert d['qubit']['claw']['claw_cpw_length'] == '40um'  # the qubit alone: as it was simulated
    assert first['caps_fF']['cross_to_claw'] > 0
    # the closest has the smallest error
    errs = [math.hypot(*[v for v in row['error'].values()]) for row in r['rows']]
    assert errs[0] <= errs[1] * 1.5
    assert r['interpolated'] is None


def test_each_query_uses_its_own_targets(lib):
    a = lib.query('qubit', {'qubit_frequency_GHz': 4.0, 'anharmonicity_MHz': -200}, num_top=1)
    b = lib.query('qubit', {'qubit_frequency_GHz': 6.0, 'anharmonicity_MHz': -200}, num_top=1)
    assert b['rows'][0]['params']['EJ'] > a['rows'][0]['params']['EJ']


def test_a_resonator_query(lib):
    r = lib.query('cavity', {'cavity_frequency_GHz': 7.1, 'kappa_kHz': 240}, num_top=1)
    row = r['rows'][0]
    assert row['params']['cavity_frequency_GHz'] == pytest.approx(7.0)
    assert row['params']['kappa_kHz'] == pytest.approx(250.0)
    d = row['design']
    assert d['qubit'] is None and d['claw']['claw_length'] == '200um'
    assert d['coupler']['component'] == 'CoupledLineTee' and d['coupler']['options']['coupling_length'] == '400um'
    assert d['resonator'] == {'total_length': '3700um', 'trace_width': '11.7um', 'trace_gap': '5.1um', 'fillet': '49.9um',
                              'meander_spacing': '100um', 'lead': '50um'}
    assert 'orientation' not in d['coupler']['options']  # placement is the Design tab's


def test_a_qubit_and_resonator_query_also_interpolates(lib):
    r = lib.query('qubit_cavity', QC, num_top=3)
    assert len(r['rows']) == 3
    p = r['rows'][0]['params']
    assert set(p) >= {'qubit_frequency_GHz', 'anharmonicity_MHz', 'g_MHz', 'cavity_frequency_GHz', 'kappa_kHz'}
    d = r['rows'][0]['design']
    assert d['qubit'] and d['coupler'] and d['resonator']
    # the device as SQuADDS unifies it: the claw meets the resonator directly, the qubit was simulated with a 40 um stub
    assert (d['qubit']['claw']['claw_cpw_length'], d['qubit']['claw']['claw_cpw_width']) == ('0um', '0um')
    interp = r['interpolated']
    assert interp['id'] == 'interpolated' and 'ScalingInterpolator' in interp['method']
    di = interp['design']
    assert di['qubit']['claw']['claw_cpw_length'] == '0um' and di['Lj_nH'] > 0
    assert di['resonator']['total_length'].endswith('um')
    json.dumps(r)  # all of it is JSON


def test_ranges_and_targets_outside_the_library(lib):
    r = lib.query('cavity', {'cavity_frequency_GHz': 9.0, 'kappa_kHz': 150}, num_top=1)
    lo, hi = r['ranges']['cavity_frequency_GHz']
    assert lo == pytest.approx(5.5) and hi == pytest.approx(7.0)
    assert r['outside'] == ['cavity_frequency_GHz']


def test_a_bad_query_is_refused(lib):
    with pytest.raises(QueryError):
        lib.query('qubit', {'qubit_frequency_GHz': 4.0}, num_top=1)


def test_a_missing_database_says_so(tmp_path):
    with pytest.raises(FileNotFoundError, match='download'):
        library.Library(tmp_path).load()


def test_design_of_reads_json_strings_and_the_merged_layout():
    q = QUBITS[0]['design']['design_options']
    cav = {'claw_opts': {}, 'cplr_opts': json.dumps({'coupling_length': '300um', 'down_length': '50um'}),
           'cpw_opts': {'left_options': {'total_length': '4000um', 'trace_width': '10um', 'trace_gap': '6um',
                                         'meander': json.dumps({'spacing': '80um'})}}}
    d = library.design_of(q, cav, ej_ghz=16.346151)
    assert d['coupler']['options'] == {'coupling_length': '300um', 'down_length': '50um'}
    assert d['resonator']['total_length'] == '4000um' and d['resonator']['meander_spacing'] == '80um'
    assert d['Lj_nH'] == pytest.approx(10.0, rel=1e-4)
    assert d['qubit']['claw']['claw_length'] == '150um' and 'Lj' not in d['qubit']['claw']


def test_a_library_resonator_without_a_stored_spacing_gets_the_meander_default():
    q = QUBITS[0]['design']['design_options']
    cav = {'claw_opts': {}, 'cplr_opts': {}, 'cpw_opts': {'left_options': {'total_length': '4000um'}}}
    d = library.design_of(q, cav, ej_ghz=16.346151)
    assert d['resonator']['meander_spacing'] == '200um'


def test_the_interpolated_junction_comes_from_the_claw():
    q = json.loads(json.dumps(QUBITS[0]['design']['design_options']))
    q['connection_pads']['readout']['Lj'] = '12.5nH'
    assert library.design_of(q, None, ej_ghz=1.0)['Lj_nH'] == 12.5


def test_lj_from_ej():
    assert library.lj_nh(16.346151273375045) == pytest.approx(10.0)
    assert library.lj_nh(0) is None and library.lj_nh('x') is None and library.lj_nh(float('nan')) is None
