"""The Design tab document's validation (services/layout/document.py): the refusals not covered by
test_layout_document.py, and the optional parts of a document.

Every refusal is a LayoutDocError with a message the page shows as it is, so each one names the field and the rule:
numbers must be finite numbers, the design name and ids must be identifiers, instances / connections / chips / fixtures /
terminations must be objects with their required fields, a connection id is unique, ``params`` is an object. The
optional ``foundry`` (a short lower-case name such as 'acme') is kept only when it is well-formed; ``etch_bias``,
``terminations`` and ``flux_holes`` only when present, so a design without them normalizes to exactly its fields.
"""
import pytest

from backend.services.layout import document as docmod
from backend.services.layout.document import LayoutDocError


def doc(**kw):
    base = {'tool': 'metal', 'name': 'chip', 'instances': [{'id': 'A', 'component': 'x'}, {'id': 'B', 'component': 'y'}]}
    base.update(kw)
    return base


def link(cid='c1', **kw):
    return {'id': cid, 'a': {'instance': 'A', 'port': 'p'}, 'b': {'instance': 'B', 'port': 'q'}, **kw}


@pytest.mark.parametrize('bad, message', [
    ([], 'The design must be an object'),
    (doc(name='my chip'), "Design name 'my chip' must be a valid identifier"),
    (doc(chip={'size_x': 'wide'}), "Chip size_x must be a number, got 'wide'"),
    (doc(chip={'size_x': float('inf')}), 'Chip size_x must be finite'),
    (doc(chip={'size_y': float('nan')}), 'Chip size_y must be finite'),
    (doc(chip={'size_x': 0}), 'Chip size must be positive'),
    (doc(etch_bias=-0.1), 'The etch bias cannot be negative'),
    (doc(instances=['A']), 'Instance 1 must be an object'),
    (doc(instances=[{'id': 'A'}]), 'Instance A has no component'),
    (doc(instances=[{'id': 'A', 'component': 'x', 'params': [1]}]), 'A: params must be an object'),
    (doc(instances=[{'id': 'A', 'component': 'x', 'x': None, 'y': 'up'}]), "A y must be a number, got 'up'"),
    (doc(connections=['c1']), 'Connection 1 must be an object'),
    (doc(connections=[link(), link()]), "Duplicate connection id 'c1'"),
    (doc(connections=[{'id': 'c1', 'a': {'instance': 'A'}, 'b': {'instance': 'B', 'port': 'q'}}]), 'Connection c1 end a needs an instance and a port'),
    (doc(connections=[{'id': 'c1', 'a': {'instance': 'A', 'port': 'p'}, 'b': 'B.q'}]), 'Connection c1 end b needs an instance and a port'),
    (doc(connections=[link(params='fast')]), 'Connection c1: params must be an object'),
])
def test_each_refusal_names_the_field_and_the_rule(bad, message):
    with pytest.raises(LayoutDocError) as err:
        docmod.normalize(bad)
    assert str(err.value).startswith(message)


def test_a_missing_x_or_y_is_zero_and_rotation_wraps_round():
    inst = docmod.normalize(doc(instances=[{'id': 'A', 'component': 'x', 'x': None, 'rotation': 450}]))['instances'][0]
    assert (inst['x'], inst['y'], inst['rotation']) == (0.0, 0.0, 90.0)


def test_connection_ids_default_to_their_position_and_endpoints_are_text():
    out = docmod.normalize(doc(connections=[{'a': {'instance': 'A', 'port': 1}, 'b': {'instance': 'B', 'port': 'q'}, 'kind': 'route'}]))
    assert out['connections'] == [{'id': 'c1', 'a': {'instance': 'A', 'port': '1'}, 'b': {'instance': 'B', 'port': 'q'},
                                   'kind': 'route', 'params': {}}]


@pytest.mark.parametrize('foundry, kept', [('acme', True), ('none', True), ('a_b9', True), ('ACME', False), ('9x', False),
                                           ('x' * 33, False), (3, False), ('', False)])
def test_the_foundry_is_kept_only_when_it_is_a_short_lower_case_name(foundry, kept):
    out = docmod.normalize(doc(foundry=foundry))
    assert ('foundry' in out) is kept and (out.get('foundry') == foundry if kept else True)


def test_a_document_without_these_fields_normalizes_to_exactly_its_fields():
    out = docmod.normalize(doc(etch_bias=0, terminations=[], flux_holes=None))
    assert set(out) == {'tool', 'name', 'chip', 'instances', 'connections'}


def test_a_stack_needs_a_list_of_chip_objects_with_unique_ids_and_positive_sizes():
    for stack, message in (
            ('chip1', 'stack must be a list of chips'),
            (['chip1'], 'Chip 1 of the stack must be an object'),
            ([{'id': 'a', 'thickness': 0.5}, {'id': 'a', 'thickness': 0.5, 'gap': 0.012}], "Chip id 'a' must be a unique identifier"),
            ([{'id': 'bad id'}], "Chip id 'bad id' must be a unique identifier"),
            ([{'id': 'a', 'thickness': 0}], 'a: the size and the thickness must be positive'),
            ([{'id': 'a', 'thickness': 0.5}, {'id': 'b', 'thickness': 0.5, 'gap': -0.004}], 'b: the gap to the chip below cannot be negative'),
            # no built-in thickness or gap (bump height): the user's
            ([{'id': 'a'}], 'Chip a has no thickness: set it'),
            ([{'id': 'a', 'thickness': 0.5}, {'id': 'b', 'thickness': 0.5}], 'Chip b has no gap to the chip below it')):
        with pytest.raises(LayoutDocError, match=message):
            docmod.normalize(doc(stack=stack))


def test_stacked_instances_sit_on_a_chip_of_the_stack_and_connections_stay_on_one_chip():
    stack = [{'id': 'bottom', 'thickness': 0.5}, {'id': 'top', 'thickness': 0.45, 'gap': 0.012}]
    out = docmod.normalize(doc(stack=stack, instances=[{'id': 'A', 'component': 'x'}, {'id': 'B', 'component': 'y', 'chip': 'top'}]))
    assert [i['chip'] for i in out['instances']] == ['bottom', 'top']  # no chip: the bottom one
    assert out['stack'][0]['gap'] == 0.0 and out['stack'][1]['gap'] == 0.012  # the first chip has nothing below it
    with pytest.raises(LayoutDocError, match="A is on chip 'middle', which is not in the stack"):
        docmod.normalize(doc(stack=stack, instances=[{'id': 'A', 'component': 'x', 'chip': 'middle'}]))
    with pytest.raises(LayoutDocError, match='which are on different chips'):
        docmod.normalize(doc(stack=stack, instances=[{'id': 'A', 'component': 'x'}, {'id': 'B', 'component': 'y', 'chip': 'top'}],
                             connections=[link()]))


def test_fixtures_are_checked_and_stand_on_a_chip_that_has_one_above_it():
    stack = [{'id': 'bottom', 'thickness': 0.5}, {'id': 'top', 'thickness': 0.45, 'gap': 0.012}]
    sized = {'shape': 'round', 'size': 0.025}
    for fixtures, message in (
            ({'id': 'f1'}, 'fixtures must be a list'),
            (['f1'], 'Fixture 1 must be an object'),
            ([{'id': 'f1', **sized}, {'id': 'f1', **sized}], "Fixture id 'f1' must be a unique identifier"),
            ([{'kind': 'glue'}], 'Fixture f1: kind must be one of'),
            ([{'shape': 'star', 'size': 0.025}], 'Fixture f1: shape must be one of'),
            ([{'chip': 'top', **sized}], "Fixture f1 stands on chip 'top', which has no chip above it"),
            ([{'size': 0, 'shape': 'round'}], 'Fixture f1: the size must be positive'),
            # no built-in size or shape (no IndiumBump shape drawn either)
            ([{'shape': 'round'}], 'Bump f1 has no size'),
            ([{'size': 0.025}], 'Bump f1 has no shape')):
        with pytest.raises(LayoutDocError, match=message):
            docmod.normalize(doc(stack=stack, fixtures=fixtures, bump_pads={'middle': 0.034}))
    out = docmod.normalize(doc(stack=stack, fixtures=[{'x': 0.5, **sized}], bump_pads={'middle': 0.034}))
    assert out['fixtures'][0] | {} == {**out['fixtures'][0], 'id': 'f1', 'kind': 'bump', 'shape': 'round', 'size': 0.025, 'chip': 'bottom', 'x': 0.5}


def test_terminations_are_checked():
    for terms, message in (
            ({'id': 't1'}, 'terminations must be a list'),
            (['t1'], 'Termination 1 must be an object'),
            ([{'instance': 'A', 'hint': [0, 0]}, {'id': 't1', 'instance': 'B', 'hint': [0, 0]}], "Termination id 't1' must be a unique identifier"),
            ([{'instance': 'Z', 'hint': [0, 0]}], "Termination t1 refers to unknown instance 'Z'"),
            ([{'instance': 'A', 'hint': [0, True]}], 'Termination t1: hint must be two numbers'),
            ([{'instance': 'A', 'hint': [0, 0], 'method': 'solder'}], 'Termination t1: method must be one of extend, ground')):
        with pytest.raises(LayoutDocError, match=message):
            docmod.normalize(doc(terminations=terms))
    out = docmod.normalize(doc(terminations=[{'instance': 'A', 'hint': [1, 2]}]))
    assert out['terminations'] == [{'id': 't1', 'instance': 'A', 'hint': [1.0, 2.0], 'method': 'extend'}]


def test_a_flux_hole_error_is_a_document_error():
    with pytest.raises(LayoutDocError):
        docmod.normalize(doc(flux_holes='many'))


def test_instance_lookup_and_python_literals_for_the_scripts():
    d = docmod.normalize(doc())
    assert list(docmod.instance_by_id(d)) == ['A', 'B']
    assert docmod.py_literal({'a': True, 'b': None, 'c': [1.5, 'x']}) == "{'a': True, 'b': None, 'c': [1.5, 'x']}"


@pytest.mark.parametrize('conn', [
    {'id': "c1'); import os; os.system('x') #", 'a': {'instance': 'A', 'port': 'p'}, 'b': {'instance': 'B', 'port': 'q'}},
    {'a': {'instance': 'A', 'port': 'p) ; run(`calc`) #'}, 'b': {'instance': 'B', 'port': 'q'}},
    {'a': {'instance': 'A\nimport os', 'port': 'p'}, 'b': {'instance': 'B', 'port': 'q'}},
    {'a': {'instance': 'A', 'port': "edge:x'); import os #"}, 'b': {'instance': 'B', 'port': 'q'}},
])
def test_names_that_would_become_code_in_the_design_script_are_refused(conn):
    """Connection ids, instance names and port names are written into the generated Python / Julia: a design file edited
    (or sent) with code in them is refused when it is opened, not run."""
    with pytest.raises(docmod.LayoutDocError):
        docmod.normalize(doc(connections=[{'kind': 'route', **conn}]))
