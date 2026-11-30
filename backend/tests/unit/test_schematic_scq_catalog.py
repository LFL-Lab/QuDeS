"""Schematic tab, scqubits engine: the element library and the document (services/schematic/scq/catalog.py, document.py, values.py).

Rules: every predefined subsystem offers exactly the constructor parameters of its scqubits class, with scqubits' own defaults
(``default_params()``), its operators are methods of the class and its noise channels are the class's ``supported_noise_channels``;
parameters stay text and are read as numbers with bounds when a model is built; an energy takes a physical suffix (10fF, 2nH, 30nA) that
scqubits converts with its own helper; a document of another engine is refused and files carry the engine in their name; a coupling
expression is checked before it can reach scqubits' eval.
"""
# pylint: disable=redefined-outer-name,unused-argument
import inspect
import math

import pytest
from scipy import constants

from backend.services.schematic import files
from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog, document, runtime, values
from scq_support import comp, raw_doc

H, E = constants.h, constants.e
PHI0 = H / (2 * E)
INFRA = {'self', 'id_str', 'evals_method', 'evals_method_options', 'esys_method', 'esys_method_options'}
GRID_KEYS = {'grid_min', 'grid_max', 'grid_pts'}


@pytest.fixture(scope='module')
def lib():
    return runtime.scq()


@pytest.mark.parametrize('type_', catalog.BLOCK_TYPES)
def test_a_block_offers_every_constructor_parameter_of_its_scqubits_class(lib, type_):
    spec = catalog.SUBSYSTEMS[type_]
    cls = getattr(lib, spec['cls'])
    wanted = set(inspect.signature(cls.__init__).parameters) - INFRA
    ours = {p['key'] for p in spec['params']}
    ours = (ours - GRID_KEYS) | ({'grid'} if GRID_KEYS & ours else set())
    if type_ == 'generic_qubit':
        wanted.discard('truncated_dim')
    assert ours == wanted


@pytest.mark.parametrize('type_', catalog.BLOCK_TYPES)
def test_defaults_are_scqubits_own_default_params(lib, type_):
    spec = catalog.SUBSYSTEMS[type_]
    theirs = getattr(lib, spec['cls']).default_params()
    for p in spec['params']:
        if p['key'] in theirs:
            assert float(p['default']) == pytest.approx(float(theirs[p['key']])), p['key']


@pytest.mark.parametrize('type_', catalog.BLOCK_TYPES)
def test_noise_channels_and_operators_are_those_of_the_class(lib, type_):
    spec = catalog.SUBSYSTEMS[type_]
    cls = getattr(lib, spec['cls'])
    supported = cls.supported_noise_channels() if hasattr(cls, 'supported_noise_channels') and type_ not in ('generic_qubit', 'oscillator', 'kerr_oscillator') else []
    assert set(spec['noise']) == set(supported)
    for name in (o['name'] for o in spec['operators']):
        assert name == 'a_plus_adag' or callable(getattr(cls, name)), name
    for ch in spec['noise']:
        assert ch in catalog.CHANNELS and callable(getattr(cls, ch))


def test_every_sweepable_parameter_is_a_float_parameter_of_the_block():
    for type_, spec in catalog.SUBSYSTEMS.items():
        keys = {p['key']: p for p in spec['params']}
        for key in spec['sweepable']:
            assert key in keys and keys[key].get('type', 'float') in ('float', 'optfloat'), (type_, key)


def test_the_palette_has_the_netlist_parts_the_blocks_the_coupling_and_the_circuit_settings():
    types = [c['type'] for c in catalog.public()['components']]
    assert types == ['ground', 'node', 'capacitor', 'inductor', 'jj', 'jj2', 'jjn', 'jjs', 'ml', *catalog.BLOCK_TYPES, 'coupling', 'circuit']
    cats = {c['type']: c['category'] for c in catalog.public()['components']}
    assert {cats[t] for t in catalog.BLOCK_TYPES} == {'Qubits & resonators'}
    assert cats['coupling'] == 'Coupling'
    for c in catalog.public()['components']:
        assert c['category'] in catalog.CATEGORIES


def test_a_document_must_say_it_is_a_scqubits_one():
    for other in ('skrf', 'jc'):
        with pytest.raises(SchematicError, match='scikit-rf|JosephsonCircuits'):
            document.normalize({'engine': other, 'name': 'x', 'components': [], 'wires': []})
    with pytest.raises(SchematicError, match='does not say'):
        document.normalize({'name': 'x', 'components': [], 'wires': []})
    assert document.normalize(raw_doc([]))['settings'] == {'diag': 'default'}


def test_the_other_engines_refuse_a_scqubits_document():
    from backend.services.schematic.jc import document as jc_document
    from backend.services.schematic.skrf import document as skrf_document
    for mod in (jc_document, skrf_document):
        with pytest.raises(SchematicError, match='scqubits'):
            mod.normalize(raw_doc([]))


def test_document_validation_follows_the_sheet_rules():
    with pytest.raises(SchematicError, match='unknown type'):
        document.normalize(raw_doc([comp('X1', 'resistor')]))
    with pytest.raises(SchematicError, match='no terminal'):
        document.normalize(raw_doc([comp('Q1', 'transmon'), comp('G', 'ground')], [{'id': 'w', 'a': {'component': 'Q1', 'terminal': 'x'}, 'b': {'component': 'G', 'terminal': 'g'}}]))
    with pytest.raises(SchematicError, match='diag'):
        document.normalize({**raw_doc([]), 'settings': {'diag': 'magic'}})
    out = document.normalize(raw_doc([comp('Q1', 'transmon', EJ=20)]))
    assert out['components'][0]['params']['EJ'] == '20' and out['components'][0]['params']['EC'] == '0.3'   # missing ones default


def test_files_of_the_engine_are_named_scq_schematic_json(tmp_path):
    saved = files.save('scq', raw_doc([comp('Q1', 'transmon')]), document.normalize, str(tmp_path))
    assert saved['path'].endswith('t.scq.schematic.json')
    assert [d['name'] for d in files.list_documents('scq', str(tmp_path))] == ['t']
    assert files.list_documents('jc', str(tmp_path)) == [] and files.list_documents('skrf', str(tmp_path)) == []
    assert files.load_document('scq', saved['path'], document.normalize)['components'][0]['id'] == 'Q1'
    with pytest.raises(ValueError):
        files.load_document('jc', saved['path'], document.normalize)


# ------------------------------------------------------------------ values

def test_numbers_are_read_with_their_bounds():
    spec = next(p for p in catalog.SUBSYSTEMS['transmon']['params'] if p['key'] == 'ncut')
    assert values.read(spec, '30', 'Q1') == 30 and isinstance(values.read(spec, '30', 'Q1'), int)
    for bad, msg in (('', 'empty'), ('x', 'cannot read'), ('2.5', 'whole'), ('0', 'at least 1'), ('99999', 'at most'), ('nan', 'finite')):
        with pytest.raises(SchematicError, match=msg):
            values.read(spec, bad, 'Q1')
    positive = next(p for p in catalog.SUBSYSTEMS['transmon']['params'] if p['key'] == 'EJ')
    with pytest.raises(SchematicError, match='positive'):
        values.read(positive, '-1', 'Q1')
    optional = next(p for p in catalog.SUBSYSTEMS['oscillator']['params'] if p['key'] == 'l_osc')
    assert values.read(optional, '', 'R1') is None


@pytest.mark.parametrize('text,quant,expected', [
    ('0.3', 'EC', 0.3),
    ('80fF', 'EC', E**2 / (2 * 80e-15 * H) * 1e-9),
    ('0.2pF', 'EC', E**2 / (2 * 0.2e-12 * H) * 1e-9),
    ('2nH', 'EL', PHI0**2 / (2e-9 * H * (2 * math.pi) ** 2) * 1e-9),
    ('30nA', 'EJ', 30e-9 * PHI0 / (2 * math.pi * H) * 1e-9),
    ('5GHz', 'EJ', 5.0),
    ('2000MHz', 'EC', 2.0),
    ('1e-3eV', 'EL', 1e-3 * E / H * 1e-9),
])
def test_an_energy_with_a_physical_suffix_is_converted_with_scqubits_formulas(text, quant, expected):
    spec = {'label': 'Energy', 'quant': quant}
    with runtime.locked():
        _, ghz = values.energy_text(spec, text, 'C1')
    assert ghz == pytest.approx(expected, rel=1e-9)


@pytest.mark.parametrize('text,quant', [('5nH', 'EC'), ('3fF', 'EL'), ('1 mA H', 'EJ'), ('abc', 'EC'), ('10xyz', 'EC'), ('-1', 'EC'), ('0', 'EJ')])
def test_an_energy_with_the_wrong_unit_or_sign_is_refused(text, quant):
    with runtime.locked(), pytest.raises(SchematicError):
        values.energy_text({'label': 'Energy', 'quant': quant}, text, 'C1')


# ------------------------------------------------------------------ coupling expressions

@pytest.mark.parametrize('expr', ['g*(a+a.dag())*(b+b.dag())', 'g*a.dag()*b + g*a*b.dag()', 'g*cos(a+a.dag())*b', '0.5*g*(a*b).dag()', 'g*sqrt(2)*a.conj()*b'])
def test_arithmetic_on_the_named_operators_is_accepted(expr):
    values.check_expression(expr, {'g', 'a', 'b'}, 'g1')


@pytest.mark.parametrize('expr', [
    "__import__('os').system('echo hi')", 'a.__class__', 'open("x")', '[x for x in a]', 'a[0]', 'lambda: 1', 'g*c', 'eval("1")', 'a.dag(1)', 'a if g else b',
    'a.full()', '(a+b)(g)', 'g; a', '', 'g*',
])
def test_anything_else_is_refused_before_it_reaches_eval(expr):
    with pytest.raises(SchematicError):
        values.check_expression(expr, {'g', 'a', 'b'}, 'g1')


def test_name_lists_are_read_as_assignments():
    assert values.assignments('a=annihilation_operator, n=n_operator', 'names', 'g1') == {'a': 'annihilation_operator', 'n': 'n_operator'}
    for bad in ('a', 'a=b, a=c', '1a=x', '=x'):
        with pytest.raises(SchematicError):
            values.assignments(bad, 'names', 'g1')
