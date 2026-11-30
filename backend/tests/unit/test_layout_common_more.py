"""The small helpers every Design-tab engine shares (services/layout/common.py), beyond which parameters are editable
(test_layout_common.py):

- ``category_of`` files a library component under a heading of the library panel by words in its name (first match
  wins, in the order Imported, Qubits, Resonators, Couplers, Junctions, Capacitors & inductors, Waveguides, Test chips),
  'Other' when nothing matches;
- ``is_listed`` hides private cells (leading underscore), ``transform_component`` and the ``*_all_angle`` variants;
- ``first_line`` is the one-line description shown under a component: the docstring's first line, spaces collapsed;
- ``with_sides`` turns the options a Component Builder cell lists in ``QUDES_CHOICES`` into 'sides' check boxes;
- ``library_entry`` is one library row: name, category, description, editable params;
- ``port_dict`` is a port as the UI draws it: micrometers to mm, angle in [0, 360);
- ``new_names`` lists, in order, the names that appeared (the pieces a router added).
"""
from pathlib import Path

import pytest

from backend.services.layout import common


@pytest.mark.parametrize('name, category', [
    ('imported_polygons', 'Imported'),
    ('double_pad_transmon', 'Qubits'), ('TransmonCross', 'Qubits'), ('xmon_qubit', 'Qubits'), ('flipmon', 'Qubits'),
    ('quarter_wave_resonator', 'Resonators'),
    ('CoupledLineTee', 'Couplers'),  # 'tee'
    ('josephson_junction', 'Junctions'), ('squid', 'Junctions'),
    ('interdigital_capacitor', 'Capacitors & inductors'), ('meander_inductor', 'Capacitors & inductors'),
    ('straight', 'Waveguides'), ('bend_circular', 'Waveguides'), ('launcher', 'Waveguides'), ('taper_cross_section', 'Waveguides'),
    ('test_chip_simple', 'Test chips'), ('chip_edge', 'Test chips'),
    ('Rectangle', 'Other'), ('', 'Other'),
])
def test_a_component_is_filed_by_the_words_in_its_name(name, category):
    assert common.category_of(name) == category


def test_the_first_matching_heading_wins():
    assert common.category_of('transmon_coupler') == 'Qubits'  # 'transmon' comes before 'coupler'
    assert common.category_of('resonator_straight') == 'Resonators'


@pytest.mark.parametrize('name, listed', [
    ('straight', True), ('_private', False), ('transform_component', False), ('bend_euler_all_angle', False),
    ('all_angle_thing', True),
])
def test_private_and_helper_cells_are_not_listed(name, listed):
    assert common.is_listed(name) is listed


def test_the_description_is_the_first_docstring_line_with_spaces_collapsed():
    assert common.first_line('\n   A   pad\twith a  lead.\n\n   More text.') == 'A pad with a lead.'
    assert common.first_line(None) == '' and common.first_line('') == ''


def test_options_listed_as_choices_become_side_check_boxes():
    params = [{'name': 'pads', 'type': 'string', 'default': 'east'}, {'name': 'width', 'type': 'number', 'default': 1.0}]
    out = common.with_sides(params, {'pads': ('east', 'west', 'north')})
    assert out[0] == {'name': 'pads', 'type': 'sides', 'default': 'east', 'choices': ['east', 'west', 'north']}
    assert out[1] == params[1]
    assert common.with_sides(params, None) is params and common.with_sides(params, {}) is params


def test_a_library_entry_carries_name_category_description_and_parameters():
    def straight(length: float = 10.0, width: float = 5.0):
        """A straight piece of waveguide.

        Longer text."""

    entry = common.library_entry('straight', straight)
    assert Path(entry.pop('source')).samefile(__file__)
    assert entry == {
        'name': 'straight', 'category': 'Waveguides', 'doc': 'A straight piece of waveguide.',
        'params': [{'name': 'length', 'type': 'number', 'default': 10.0}, {'name': 'width', 'type': 'number', 'default': 5.0}]}


def test_a_function_without_a_signature_has_no_editable_parameters():
    assert common.editable_params(42) == []  # not callable at all


def test_a_port_is_converted_to_mm_and_its_angle_wrapped():
    assert common.port_dict('o1', 1500.0, -250.0, -90, 10.0) == {'name': 'o1', 'x': 1.5, 'y': -0.25, 'angle': 270.0, 'width': 0.01}
    assert common.port_dict(3, 0.12345678, 0, 720.5, 0)['name'] == '3'
    assert common.port_dict('p', 0.12345678, 0, 720.5, 0)['x'] == 0.0001235  # rounded to 7 decimals of a mm
    assert common.port_dict('p', 0, 0, 720.5, 0)['angle'] == 0.5


def test_new_names_are_the_ones_not_there_before_in_their_order():
    assert common.new_names({'a', 'b'}, ['a', 'x', 'b', 'y']) == ['x', 'y']
    assert common.new_names(set(), iter(['p', 'q'])) == ['p', 'q']
