"""Parsing what the results export gets out of AEDT (services/results_parse.py).

Rules:
- The text exports (convergence, mesh statistics, profile) are read as tables:
  a header row followed by numeric rows; numbers become numbers, "N/A" None.
  Several tables in one file are all returned, each with its title.
- A "Mesh" field plot (.aedtplt) becomes shared-vertex triangles: faces that
  appear twice are kept once, unused nodes are dropped, 2nd-order elements
  contribute their corner nodes.
- S-parameter data is converted to GHz and JSON-safe (NaN/inf -> None).
"""
import math

from backend.services import results_parse as rp

CONV = """Solution Convergence
Pass Number\tTetrahedra\tMax Mag. Delta S\tDelta Freq (%)
1\t12034\tN/A\t0
2\t15210\t0.0521\t1.5
3\t19876\t0.0089\t0.2
"""


def test_parse_tables_header_title_and_values():
    (t,) = rp.parse_tables(CONV)
    assert t['title'] == 'Solution Convergence'
    assert t['columns'] == ['Pass Number', 'Tetrahedra', 'Max Mag. Delta S', 'Delta Freq (%)']
    assert t['rows'][0] == [1, 12034, None, 0]
    assert t['rows'][2] == [3, 19876, 0.0089, 0.2]


def test_parse_tables_multiple_tables_and_space_separated():
    text = """CG
Pass  Triangles  Total Energy
1     1000       1.5e-12
2     1400       1.6e-12

RL
Pass  Triangles  Delta
1     900        N/A
"""
    a, b = rp.parse_tables(text)
    assert (a['title'], b['title']) == ('CG', 'RL')
    assert a['rows'][1] == [2, 1400, 1.6e-12]
    assert b['rows'] == [[1, 900, None]]


def test_parse_tables_nothing_table_like():
    assert rp.parse_tables('hello\nworld\n') == []
    assert rp.parse_convergence('x')['raw'] == 'x'


def test_trailing_tab_does_not_add_a_column():
    (t,) = rp.parse_tables('A\tB\t\n1\t2\t\n3\t4\t\n')
    assert t['columns'] == ['A', 'B'] and t['rows'] == [[1, 2], [3, 4]]


def _plt(per_element, elements, nodes):
    return (
        '$begin Drawing\n'
        f'BoundingBox(0, 0, 0, 1, 1, 0)\n'
        f'Elements({len(elements) // (per_element + 5)}, 0, '
        + ', '.join(map(str, elements)) + ')\n'
        'Nodes(' + ', '.join(map(str, nodes)) + ')\n'
        '$end Drawing\n'
    )


def test_aedtplt_triangles_dedupe_and_drop_unused_nodes():
    # Two triangles sharing an edge, plus a repeat of the first (same face, other order); node 5 unused.
    nodes = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 9, 9, 9]
    hdr = [0, 0, 0, 0, 3]
    elements = hdr + [1, 2, 3] + hdr + [1, 3, 4] + hdr + [3, 2, 1]
    out = rp.parse_aedtplt(_plt(3, elements, nodes))
    assert len(out['triangles']) == 6
    assert len(out['vertices']) == 12  # 4 used nodes
    assert out['bbox'] == [0, 0, 0, 1, 1, 0]


def test_aedtplt_second_order_tetrahedron_uses_corners():
    nodes = []
    for i in range(10):
        nodes += [i, 0, 0]
    out = rp.parse_aedtplt(_plt(10, [0, 0, 0, 0, 10] + list(range(1, 11)), nodes))
    assert len(out['triangles']) == 12  # 4 faces
    assert len(out['vertices']) == 12  # corners 0, 2, 5, 9 only


def test_aedtplt_empty():
    assert rp.parse_aedtplt('nothing here') == {'vertices': [], 'triangles': [], 'bbox': None}


def test_sparam_traces_units_and_nan():
    out = rp.sparam_traces([1000, 2000], 'MHz', {'S(1,1)': ([0.5, float('nan')], [0.1, 0.2])})
    assert out['freq_ghz'] == [1.0, 2.0]
    t = out['traces'][0]
    assert t['name'] == 'S(1,1)' and t['re'] == [0.5, None] and t['im'] == [0.1, 0.2]
    assert math.isfinite(out['freq_ghz'][0])


def test_safe_name():
    assert rp.safe_name('HFSS Design/1') == 'HFSS_Design_1'
    assert rp.safe_name('///') == 'x'
    assert rp.safe_name('..') == 'x' and rp.safe_name('.') == 'x' and rp.safe_name('../x') == 'x'
    assert rp.safe_name('a/../b') == 'a_.._b' and rp.safe_name('Design.1') == 'Design.1'


# AEDT 2025 R2's convergence report: a head with the stop criterion, then a '|' table.
CONV_2025 = """Setup : Setup1

==================
Number of Passes
Completed : 5
Maximum   : 50
Minimum   : 1
==================
Criterion : Max Mag. Delta S
Target    : 0.002
Current   : 0.00030154
Target Consecutive Passes  : 3
Current Consecutive Passes : 3
Converged : Yes
==================
Pass Number|Solved Elements|Max Mag. Delta S|
          1|         100000|             N/A|
          2|         150000|            0.02|
          3|         150400|           0.004|
"""


def test_a_pipe_table_is_read_and_ruler_lines_are_not_headers():
    (t,) = rp.parse_tables(CONV_2025)
    assert t['columns'] == ['Pass Number', 'Solved Elements', 'Max Mag. Delta S']
    assert t['rows'] == [[1, 100000, None], [2, 150000, 0.02], [3, 150400, 0.004]]


def test_the_convergence_report_states_its_stop_criteria():
    conv = rp.parse_convergence(CONV_2025)
    assert conv['criteria'] == [{'name': 'Max Mag. Delta S', 'target': 0.002, 'current': 0.00030154, 'converged': True}]
    assert conv['raw'] == CONV_2025
    # an unsolved setup's report names its criterion and target, nothing else
    assert rp.parse_convergence('Criterion : Max Delta Freq. %\nTarget : 1\nCurrent : N/A\n')['criteria'] == [
        {'name': 'Max Delta Freq. %', 'target': 1, 'current': None, 'converged': None}]
    assert rp.parse_convergence('Converged : No\nTarget : 3\n')['criteria'] == []  # no criterion named: none
    assert rp.parse_convergence(CONV)['criteria'] == []
