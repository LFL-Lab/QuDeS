"""Parsing AEDT's exports (services/results_parse.py): table cells, every mesh element kind, and malformed drawings.

Table cells: a cell is a number when its first word is one (a unit after a space is dropped, a trailing '%' too); whole
numbers stay ints; 'N/A', 'NA', 'NaN', '-', '--' and empty cells are None; anything else stays text.

Mesh plots (.aedtplt): each `$begin Drawing` block has Nodes(x, y, z, ...) and Elements(count, ?, then per element five
header numbers - the fifth is the number of nodes per element - and its 1-based node numbers). What is drawn per element:
  3 nodes  - a triangle;
  6 nodes  - a second-order triangle: its corners are nodes 0, 2 and 5;
  4 nodes  - a tetrahedron: its four faces;
  10 nodes - a second-order tetrahedron: the four faces of corners 0, 2, 5, 9.
A triangle with a repeated node, or one naming a node that does not exist, is dropped. A drawing without nodes or with too
short an element list is skipped; several drawings are appended, each with its own node numbering.
"""
import pytest

from backend.services import results_parse as rp


@pytest.mark.parametrize('cell,value', [
    ('12', 12), ('-3', -3), ('1.5', 1.5), ('.5', 0.5), ('2e3', 2000.0), ('12 um', 12), ('1.5%', 1.5), ('+7', 7),
    ('N/A', None), ('na', None), ('NaN', None), ('-', None), ('--', None), ('', None), ('  ', None),
    ('Mesh', 'Mesh'), ('00:01:02', '00:01:02'), ('1.2.3', '1.2.3'),
])
def test_a_table_cell_becomes_a_number_none_or_text(cell, value):
    out = rp._number(cell)
    assert out == value and type(out) is type(value)


def drawing(per, elements, nodes):
    body = []
    for e in elements:
        body += [0, 0, 0, 0, per] + list(e)
    return ('$begin Drawing\n'
            f"Elements({len(elements)}, 0, {', '.join(map(str, body))})\n"
            f"Nodes({', '.join(map(str, nodes))})\n"
            '$end Drawing\n')


def flat_nodes(n):
    out = []
    for i in range(n):
        out += [float(i), float(i % 2), 0.0]
    return out


def tris(out):
    t = out['triangles']
    return [tuple(t[i:i + 3]) for i in range(0, len(t), 3)]


def test_a_second_order_triangle_is_drawn_from_its_three_corners():
    out = rp.parse_aedtplt(drawing(6, [[1, 2, 3, 4, 5, 6]], flat_nodes(6)))
    assert tris(out) == [(0, 1, 2)]
    assert out['vertices'] == [0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 5.0, 1.0, 0.0]  # nodes 1, 3 and 6


def test_a_tetrahedron_is_drawn_as_its_four_faces():
    out = rp.parse_aedtplt(drawing(4, [[1, 2, 3, 4]], flat_nodes(4)))
    assert len(tris(out)) == 4 and len(out['vertices']) == 12


def test_degenerate_triangles_and_missing_nodes_are_dropped():
    out = rp.parse_aedtplt(drawing(3, [[1, 1, 2], [1, 2, 9], [1, 2, 3]], flat_nodes(3)))
    assert tris(out) == [(0, 1, 2)]


def test_drawings_without_nodes_or_elements_are_skipped_and_the_others_appended():
    empty_nodes = '$begin Drawing\nElements(1, 0, 0, 0, 0, 0, 3, 1, 2, 3)\n$end Drawing\n'
    short = '$begin Drawing\nElements(1, 0, 0)\nNodes(0, 0, 0)\n$end Drawing\n'
    a = drawing(3, [[1, 2, 3]], [0, 0, 0, 1, 0, 0, 0, 1, 0])
    b = drawing(3, [[1, 2, 3]], [0, 0, 1, 1, 0, 1, 0, 1, 1])
    out = rp.parse_aedtplt(empty_nodes + a + short + b)
    assert tris(out) == [(0, 1, 2), (3, 4, 5)]  # the second drawing's node 1 is vertex 3
    assert out['bbox'] == [0, 0, 0, 1, 1, 1]


def test_coordinates_are_rounded_to_six_digits_by_default():
    out = rp.parse_aedtplt(drawing(3, [[1, 2, 3]], [0.1234567891, 0, 0, 1, 0, 0, 0, 1, 0]))
    assert out['vertices'][0] == 0.123457
    out = rp.parse_aedtplt(drawing(3, [[1, 2, 3]], [0.1234567891, 0, 0, 1, 0, 0, 0, 1, 0]), digits=2)
    assert out['vertices'][0] == 0.12


def test_lines_outside_a_drawing_are_ignored():
    text = 'Nodes(5, 5, 5)\n$end Drawing\n' + drawing(3, [[1, 2, 3]], flat_nodes(3))
    assert len(rp.parse_aedtplt(text)['vertices']) == 9


@pytest.mark.parametrize('unit,scale', [('Hz', 1e-9), ('kHz', 1e-6), ('MHz', 1e-3), ('GHz', 1.0), ('THz', 1e3), ('', 1.0),
                                        ('furlongs', 1.0)])
def test_frequencies_are_converted_to_ghz_from_any_unit(unit, scale):
    assert rp.sparam_traces([2.0], unit, {})['freq_ghz'] == [pytest.approx(2.0 * scale)]
