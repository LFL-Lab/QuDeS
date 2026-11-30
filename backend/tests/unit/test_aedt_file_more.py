"""More of services/aedt_file.py - reading designs/setups out of an .aedt
without AEDT. (test_aedt_file.py has the basic HFSS + Q3D project.)

How the parser works: it keeps a stack of open `$begin 'X'` blocks. A
design is a block ending in 'Model' at depth 2 (directly inside the
project block). Inside a design:
  * `Name=` / `SolutionType=` count only at the design's own depth;
  * a block whose parent is 'SolveSetups' is a setup (its SetupType /
    IsEnabled|Enabled are read at the setup's own depth);
  * a block under '<setup>/Sweeps' is a sweep of that setup;
  * a block under 'OptimetricsSetups' is an Optimetrics setup.
A design without a Name is dropped when its block closes.
"""
from __future__ import annotations

import pytest

from backend.services import aedt_file


def _write(tmp_path, text, name='p.aedt'):
    f = tmp_path / name
    f.write_text(text, encoding='utf-8')
    return f


def _project(*designs):
    return "$begin 'AnsoftProject'\n" + ''.join(designs) + "$end 'AnsoftProject'\n"


# ---------------------------------------------------------------- synthetic edge cases

MAXWELL = """\t$begin 'Maxwell3DModel'
\t\tName='Coil'
\t\tSolutionType='Magnetostatic'
\t\t$begin 'SolveSetups'
\t\t\t$begin 'MagSetup'
\t\t\t\tSetupType='Magnetostatic'
\t\t\t\tEnabled=false
\t\t\t$end 'MagSetup'
\t\t$end 'SolveSetups'
\t$end 'Maxwell3DModel'
"""


def test_maxwell_design_and_disabled_setup(tmp_path):
    """Any '<X>Model' block is a design of type X (Maxwell3D here);
    'Enabled=false' marks the setup disabled."""
    (d,) = aedt_file.list_setups(_write(tmp_path, _project(MAXWELL)))['designs']
    assert (d['name'], d['type'], d['solution_type']) == ('Coil', 'Maxwell3D', 'Magnetostatic')
    assert d['setups'] == [{'name': 'MagSetup', 'type': 'Magnetostatic', 'enabled': False, 'sweeps': []}]


def test_sweeps_only_under_their_own_setup(tmp_path):
    """Sweeps are credited to the setup they sit in; a 'Sweeps' block
    elsewhere in the setup's subtree (deeper) or outside any setup is
    ignored."""
    text = _project("""\t$begin 'HFSSModel'
\t\tName='D'
\t\t$begin 'SolveSetups'
\t\t\t$begin 'S1'
\t\t\t\t$begin 'Sweeps'
\t\t\t\t\t$begin 'Fast'
\t\t\t\t\t$end 'Fast'
\t\t\t\t\t$begin 'Disc'
\t\t\t\t\t\t$begin 'Inner'
\t\t\t\t\t\t$end 'Inner'
\t\t\t\t\t$end 'Disc'
\t\t\t\t$end 'Sweeps'
\t\t\t\t$begin 'Other'
\t\t\t\t\t$begin 'Sweeps'
\t\t\t\t\t\t$begin 'NotASweep'
\t\t\t\t\t\t$end 'NotASweep'
\t\t\t\t\t$end 'Sweeps'
\t\t\t\t$end 'Other'
\t\t\t$end 'S1'
\t\t\t$begin 'S2'
\t\t\t$end 'S2'
\t\t$end 'SolveSetups'
\t\t$begin 'Sweeps'
\t\t\t$begin 'Orphan'
\t\t\t$end 'Orphan'
\t\t$end 'Sweeps'
\t$end 'HFSSModel'
""")
    (d,) = aedt_file.list_setups(_write(tmp_path, text))['designs']
    assert [(s['name'], s['sweeps']) for s in d['setups']] == [('S1', ['Fast', 'Disc']), ('S2', [])]


def test_nested_names_and_keys_do_not_leak(tmp_path):
    """Name=/SolutionType= inside nested blocks (materials, boundaries) are
    not the design's; SetupType in a setup's child block isn't the setup's
    type; only the first Name/SolutionType at design level count."""
    text = _project("""\t$begin 'Q3DModel'
\t\t$begin 'Boundaries'
\t\t\tName='Boundary'
\t\t\tSolutionType='wrong'
\t\t$end 'Boundaries'
\t\tName='Real'
\t\tName='Second'
\t\tSolutionType='Q3D Extractor'
\t\t$begin 'SolveSetups'
\t\t\t$begin 'S'
\t\t\t\t$begin 'Child'
\t\t\t\t\tSetupType='wrong'
\t\t\t\t\tIsEnabled=false
\t\t\t\t$end 'Child'
\t\t\t\tSetupType='Matrix'
\t\t\t$end 'S'
\t\t$end 'SolveSetups'
\t$end 'Q3DModel'
""")
    (d,) = aedt_file.list_setups(_write(tmp_path, text))['designs']
    assert (d['name'], d['solution_type']) == ('Real', 'Q3D Extractor')
    assert d['setups'] == [{'name': 'S', 'type': 'Matrix', 'enabled': True, 'sweeps': []}]


def test_model_blocks_not_at_design_depth_are_not_designs(tmp_path):
    """Only depth-2 '*Model' blocks are designs: a top-level one (depth 1)
    or one nested inside a design (e.g. 'ModelSetup' is not, but a
    'SubModel' child) is not a separate design."""
    text = ("$begin 'StrayModel'\n\tName='top level'\n$end 'StrayModel'\n" + _project("""\t$begin 'HFSSModel'
\t\tName='D'
\t\t$begin 'SubModel'
\t\t\tName='inner'
\t\t$end 'SubModel'
\t$end 'HFSSModel'
"""))
    assert [d['name'] for d in aedt_file.list_setups(_write(tmp_path, text))['designs']] == ['D']


def test_design_without_name_or_unclosed_is_dropped(tmp_path):
    """A design block with no Name is dropped; a design still open at end
    of file (truncated file) is not reported either."""
    text = ("$begin 'AnsoftProject'\n\t$begin 'HFSSModel'\n\t$end 'HFSSModel'\n"
            "\t$begin 'Q3DModel'\n\t\tName='Cut'\n")
    assert aedt_file.list_setups(_write(tmp_path, text))['designs'] == []


def test_stray_end_lines_are_tolerated(tmp_path):
    """An extra `$end` (nothing open) doesn't crash the parser."""
    text = "$end 'Nothing'\n" + _project(MAXWELL) + "$end 'Extra'\n"
    assert [d['name'] for d in aedt_file.list_setups(_write(tmp_path, text))['designs']] == ['Coil']


def test_values_quotes_and_bytes(tmp_path):
    """Values: outer single quotes stripped (inner ones kept), unquoted
    values kept as is; invalid UTF-8 bytes don't stop parsing."""
    text = _project("""\t$begin 'HFSSModel'
\t\tName='it''s'
\t\tSolutionType=Eigenmode
\t$end 'HFSSModel'
""")
    f = tmp_path / 'p.aedt'
    f.write_bytes(b'\xff\xfe binary junk\n' + text.encode())
    (d,) = aedt_file.list_setups(f)['designs']
    assert (d['name'], d['solution_type']) == ("it''s", 'Eigenmode')
    assert aedt_file._val("  'x'  ") == 'x' and aedt_file._val("'") == "'" and aedt_file._val('a') == 'a'


def test_uppercase_suffix_and_str_path(tmp_path):
    """'.AEDT' is accepted (Windows names), and a str path works."""
    f = _write(tmp_path, _project(MAXWELL), name='P.AEDT')
    assert aedt_file.list_setups(str(f))['designs'][0]['name'] == 'Coil'


def test_directory_named_like_a_project_is_rejected(tmp_path):
    """A folder called x.aedt is not a project."""
    (tmp_path / 'x.aedt').mkdir()
    with pytest.raises(aedt_file.AedtFileError, match='Not an .aedt project'):
        aedt_file.list_setups(tmp_path / 'x.aedt')


def test_several_optimetrics_and_multiple_designs_order(tmp_path):
    """Designs and their Optimetrics setups keep file order."""
    text = _project("""\t$begin 'HFSSModel'
\t\tName='A'
\t\t$begin 'OptimetricsSetups'
\t\t\t$begin 'Param1'
\t\t\t$end 'Param1'
\t\t\t$begin 'Opt2'
\t\t\t$end 'Opt2'
\t\t$end 'OptimetricsSetups'
\t$end 'HFSSModel'
""", MAXWELL)
    info = aedt_file.list_setups(_write(tmp_path, text))
    assert [d['name'] for d in info['designs']] == ['A', 'Coil']
    assert info['designs'][0]['optimetrics'] == ['Param1', 'Opt2']


# ---------------------------------------------------------------- solve_targets labels

def test_solve_target_labels():
    """Labels: design '(solution type) - all setups'; setups list their
    sweeps and '(disabled)'; Optimetrics marked; no solution type -> no
    parentheses. Every target carries its design name."""
    info = {'designs': [
        {'name': 'D', 'solution_type': 'Eigenmode', 'optimetrics': ['P'],
         'setups': [{'name': 'S1', 'enabled': True, 'sweeps': ['F1', 'F2']},
                    {'name': 'S2', 'enabled': False, 'sweeps': []}]},
        {'name': 'E', 'solution_type': None, 'optimetrics': [], 'setups': []},
    ]}
    assert aedt_file.solve_targets(info) == [
        {'value': 'D', 'label': 'D (Eigenmode) - all setups', 'design': 'D'},
        {'value': 'D:Nominal:S1', 'design': 'D', 'label': 'D / S1 + sweeps F1, F2'},
        {'value': 'D:Nominal:S2', 'design': 'D', 'label': 'D / S2 (disabled)'},
        {'value': 'D:Optimetrics:P', 'design': 'D', 'label': 'D / P (Optimetrics)'},
        {'value': 'E', 'label': 'E - all setups', 'design': 'E'},
    ]
    assert aedt_file.solve_targets({'designs': []}) == []
