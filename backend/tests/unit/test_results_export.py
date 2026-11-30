"""Exporting a solved setup's results to files (services/results_export.py), against a small fake pyaedt app.

Rules:
- One setup -> native/<design>/<setup>/summary.json (+ mesh/<object>.json per object).
- Each piece (convergence, mesh stats, profile, S-parameters, mesh) is exported on its own: a failing one is
  listed in summary['errors'] and the others are still there.
- Vacuum / air objects (the air box) are exported like any other object.
- native/index.json lists the designs / setups, and a later export replaces only the designs it exported.
"""
import json
from types import SimpleNamespace

from backend.services import results_export as rx

CONV = 'Pass\tTetrahedra\tDelta S\n1\t100\tN/A\n2\t150\t0.01\n'
MS = 'Pass\tTetrahedra\tMin edge\n2\t150\t0.001\n'
PROF = 'Task\tReal Time\tMemory\nMesh\t3\t100\n'
PLT = ('$begin Drawing\nElements(1, 0, 0, 0, 0, 0, 3, 1, 2, 3)\nNodes(0, 0, 0, 1, 0, 0, 0, 1, 0)\n$end Drawing\n')


class Node:
    def __init__(self, props, children=None):
        self.props, self.kids = props, children or {}

    def GetPropNames(self):
        return list(self.props)

    def GetPropValue(self, p):
        return self.props[p]

    def GetChildNames(self):
        return list(self.kids)

    def GetChildObject(self, n):
        return self.kids[n]


class Plot:
    name = 'Mesh1'

    def delete(self):
        pass


class Solution:
    primary_sweep = 'Freq'
    units_sweeps = {'Freq': 'GHz'}
    expressions = ['S(a,a)']
    primary_sweep_values = [4.0, 5.0]

    def data_real(self, e):
        return [0.1, 0.2]

    def data_imag(self, e):
        return [0.0, -0.1]


class Obj:
    def __init__(self, material, is3d=True):
        self.material_name, self.is3d, self.color = material, is3d, (1, 2, 3)
        self.faces = [SimpleNamespace(id=7)]


def make_app(fail=()):
    objs = {'chip': Obj('silicon'), 'air': Obj('vacuum')}

    class Modeler:
        object_names = list(objs)
        model_units = 'mm'

        def __getitem__(self, n):
            return objs[n]

    class Post:
        def create_fieldplot_surface(self, faces, quantity, solution, intrinsics):
            assert quantity == 'Mesh' and solution == 'S1 : LastAdaptive'
            return Plot()

        def export_field_plot(self, name, folder, file_name=''):
            p = f'{folder}/{file_name}.aedtplt'
            open(p, 'w').write(PLT)
            return p

        def get_solution_data(self, expressions, setup_sweep_name):
            return Solution()

    class App:
        design_type, solution_type, modeler, post = 'HFSS', 'Modal', Modeler(), Post()
        odesign = object()

        def export_convergence(self, setup, output_file):
            if 'convergence' in fail:
                raise RuntimeError('boom')
            open(output_file, 'w').write(CONV)

        def export_mesh_stats(self, setup, output_file):
            open(output_file, 'w').write(MS)

        def export_profile(self, setup, output_file):
            open(output_file, 'w').write(PROF)

        def get_oo_object(self, parent, name):
            sol = Node({'Real time': '00:00:03'}, {'Mesh': Node({'Memory': '1 GB'})})
            return sol if name == 'S1 : Last Adaptive' else Node({}, {'S1 : Last Adaptive': sol})

        def get_oo_name(self, parent, name):
            return ['S1 : Last Adaptive']

        def get_traces_for_plot(self, category):
            return ['S(a,a)']

    return App()


def export(tmp_path, **kw):
    logs = []
    setup = SimpleNamespace(name='S1', sweeps=[SimpleNamespace(name='Sweep1')])
    summary = rx.export_setup(make_app(fail=kw.get('fail', ())), 'D1', setup, str(tmp_path), logs.append)
    return summary, rx.setup_dir(tmp_path, 'D1', 'S1')


def test_export_writes_summary_and_mesh_files(tmp_path):
    summary, folder = export(tmp_path)
    saved = json.loads((folder / 'summary.json').read_text())
    assert saved['errors'] == []
    assert saved['convergence']['tables'][0]['rows'] == [[1, 100, None], [2, 150, 0.01]]
    assert saved['mesh_stats']['tables'][0]['columns'] == ['Pass', 'Tetrahedra', 'Min edge']
    assert saved['profile']['raw'] == PROF
    node = saved['profile']['tree'][0]
    assert node['props'] == {'Real time': '00:00:03'} and node['children'][0]['name'] == 'Mesh'
    assert [s['name'] for s in saved['sparams']] == ['Sweep1', 'LastAdaptive']
    assert saved['sparams'][0]['freq_ghz'] == [4.0, 5.0] and saved['sparams'][0]['traces'][0]['im'] == [0.0, -0.1]
    chip, air = saved['mesh']['objects']
    assert chip['triangles'] == 1 and chip['material'] == 'silicon' and chip['color'] == [1, 2, 3]
    assert air['material'] == 'vacuum' and air['file'] == 'air.json' and air['triangles'] == 1 and 'skipped' not in air
    mesh = json.loads((folder / 'mesh' / chip['file']).read_text())
    assert mesh['triangles'] == [0, 1, 2] and len(mesh['vertices']) == 9


def test_objects_without_faces_are_skipped_not_errors(tmp_path):
    app = make_app()
    app.modeler['chip'].faces = []
    summary = rx.export_setup(app, 'D1', SimpleNamespace(name='S1', sweeps=[]), str(tmp_path), lambda m: None)
    chip = summary['mesh']['objects'][0]
    assert chip['skipped'] == 'no surface' and 'error' not in chip and 'file' not in chip


def test_vacuum_is_always_exported(tmp_path):
    summary, folder = export(tmp_path)
    assert all('file' in o for o in summary['mesh']['objects'])
    assert (folder / 'mesh' / 'air.json').is_file()


def test_one_failing_piece_does_not_stop_the_rest(tmp_path):
    summary, folder = export(tmp_path, fail=('convergence',))
    assert summary['convergence'] is None
    assert len(summary['errors']) == 1 and summary['errors'][0].startswith('convergence: RuntimeError')
    assert summary['mesh']['objects'] and summary['sparams']


def test_index_replaces_only_exported_designs(tmp_path):
    rx._update_index(str(tmp_path), 'p.aedt', [{'name': 'A', 'setups': []}, {'name': 'B', 'setups': []}])
    rx._update_index(str(tmp_path), 'p.aedt', [{'name': 'B', 'setups': [{'name': 'S1'}]}])
    idx = json.loads((rx.native_dir(tmp_path) / 'index.json').read_text())
    by = {d['name']: d for d in idx['designs']}
    assert by['A']['setups'] == [] and by['B']['setups'] == [{'name': 'S1'}]


def test_a_ports_only_setup_exports_no_s_parameters_or_mesh(tmp_path):
    # asking AEDT for a "Solve ports only" setup's S-parameter solution data crashes AEDT, so neither it nor the
    # objects' mesh is read; convergence, mesh statistics and the profile still are
    app = make_app()

    def must_not_run(*a, **k):
        raise AssertionError('S-parameters / mesh read for a ports-only setup')

    app.post.get_solution_data = must_not_run
    app.post.create_fieldplot_surface = must_not_run
    logs = []
    setup = SimpleNamespace(name='S1', sweeps=[], props={'SolveType': 'PortsOnly'})
    summary = rx.export_setup(app, 'D1', setup, str(tmp_path), logs.append)
    assert summary['ports_only'] is True and summary['sparams'] == [] and summary['mesh'] is None
    assert summary['errors'] == [] and summary['convergence'] and summary['mesh_stats'] and summary['profile']
    assert '  D1 / S1: ports only - no S-parameters or object mesh to export' in logs


def test_which_setups_are_ports_only():
    assert rx._ports_only(SimpleNamespace(props={'SolveType': 'PortsOnly'})) is True
    assert rx._ports_only(SimpleNamespace(props={'SolveType': 'Single', 'PortsOnly': True})) is True
    assert rx._ports_only(SimpleNamespace(props={'SolveType': 'Single', 'PortsOnly': False})) is False
    assert rx._ports_only(SimpleNamespace(name='S1', from_name=True)) is False  # known by name only

    class Broken:
        @property
        def props(self):
            raise RuntimeError('no properties')

    assert rx._ports_only(Broken()) is False
