"""Designs and setups read from an .aedt file (no AEDT)."""
import pytest

from backend.services import aedt_file

AEDT = """$begin 'AnsoftProject'
\tCreated='x'
\t$begin 'HFSSModel'
\t\tName='HFSS_DrivenModal'
\t\tSolutionType='HFSS Modal Network'
\t\t$begin 'ModelSetup'
\t\t\t$begin 'Thing'
\t\t\t\tName='not a design'
\t\t\t$end 'Thing'
\t\t$end 'ModelSetup'
\t\t$begin 'AnalysisSetup'
\t\t\t$begin 'SolveSetups'
\t\t\t\t$begin 'Setup1'
\t\t\t\t\tSetupType='HfssDriven'
\t\t\t\t\tIsEnabled=true
\t\t\t\t\t$begin 'MeshLink'
\t\t\t\t\t\tImportMesh=false
\t\t\t\t\t$end 'MeshLink'
\t\t\t\t\t$begin 'Sweeps'
\t\t\t\t\t\t$begin 'Sweep1'
\t\t\t\t\t\t\tType='Interpolating'
\t\t\t\t\t\t$end 'Sweep1'
\t\t\t\t\t$end 'Sweeps'
\t\t\t\t$end 'Setup1'
\t\t\t\t$begin 'Setup2'
\t\t\t\t\tSetupType='HfssDriven'
\t\t\t\t\tIsEnabled=false
\t\t\t\t$end 'Setup2'
\t\t\t$end 'SolveSetups'
\t\t$end 'AnalysisSetup'
\t\t$begin 'Optimetrics'
\t\t\t$begin 'OptimetricsSetups'
\t\t\t\t$begin 'ParametricSetup1'
\t\t\t\t$end 'ParametricSetup1'
\t\t\t$end 'OptimetricsSetups'
\t\t$end 'Optimetrics'
\t$end 'HFSSModel'
\t$begin 'Q3DModel'
\t\tName='Q3D'
\t\t$begin 'SolveSetups'
\t\t\t$begin 'Setup1'
\t\t\t\tSetupType='Matrix'
\t\t\t\tEnabled=true
\t\t\t$end 'Setup1'
\t\t$end 'SolveSetups'
\t$end 'Q3DModel'
$end 'AnsoftProject'
"""


def test_designs_setups_sweeps_and_optimetrics(tmp_path):
    f = tmp_path / 'p.aedt'
    f.write_text(AEDT, encoding='utf-8')
    info = aedt_file.list_setups(f)
    hfss, q3d = info['designs']
    assert (hfss['name'], hfss['type'], hfss['solution_type']) == ('HFSS_DrivenModal', 'HFSS', 'HFSS Modal Network')
    assert [(s['name'], s['type'], s['enabled'], s['sweeps']) for s in hfss['setups']] == [
        ('Setup1', 'HfssDriven', True, ['Sweep1']), ('Setup2', 'HfssDriven', False, [])]
    assert hfss['optimetrics'] == ['ParametricSetup1']
    assert (q3d['name'], q3d['type'], [s['name'] for s in q3d['setups']]) == ('Q3D', 'Q3D', ['Setup1'])
    assert [t['value'] for t in aedt_file.solve_targets(info)] == [
        'HFSS_DrivenModal', 'HFSS_DrivenModal:Nominal:Setup1', 'HFSS_DrivenModal:Nominal:Setup2',
        'HFSS_DrivenModal:Optimetrics:ParametricSetup1', 'Q3D', 'Q3D:Nominal:Setup1']


def test_not_an_aedt(tmp_path):
    with pytest.raises(aedt_file.AedtFileError):
        aedt_file.list_setups(tmp_path / 'nope.aedt')
    (tmp_path / 'x.txt').write_text('x')
    with pytest.raises(aedt_file.AedtFileError):
        aedt_file.list_setups(tmp_path / 'x.txt')
