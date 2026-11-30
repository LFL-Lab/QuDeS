"""Exporting an AEDT project's results to plain files (services/results_export.py): every piece, its fallbacks and the
whole-project entry point, against small hand-made pyaedt stand-ins (no Ansys).

What the export is for: the Results tab must show convergence, mesh statistics, the solver profile, S-parameters and the
surface mesh of a solved project without AEDT running in the web server. So a worker process (sim_worker.py, action
'results') opens the project in a non-graphical AEDT once and writes everything to
<project>_results/native/<design>/<setup>/summary.json (+ mesh/<object>.json), and native/index.json lists what exists.

Rules specified here:
- Convergence: AEDT may write the file under a sibling name (Q3D adds CG / RL before the extension); the first such
  sibling is read. No file at all -> None.
- Mesh statistics: the setup name is tried as given, then as '<setup> : LastAdaptive' (each design type wants one form);
  the first form that writes the file wins. If every form raised, the last error is raised; if none wrote anything and
  none raised, the result is None.
- Profile: {'tree', 'raw'}. 'raw' is the exported .prof text; 'tree' is AEDT's Results > Profile object tree for the
  nodes whose name contains the setup. Each of the two may fail on its own and is recorded as 'profile file: ...' /
  'profile tree: ...' in summary['errors'] while the other is still returned. The tree dump never fails on a bad node
  (unreadable property -> None, unreadable child -> left out) and is capped in depth (10) and in total nodes (4000).
- S-parameters: one entry per sweep of the setup plus 'LastAdaptive'; a sweep without a solution or without frequency
  points is left out; frequencies are converted to GHz from the sweep's unit (GHz when AEDT gives none). No S traces in
  the design -> [].
- Mesh: one file per object, vacuum / air (the air box) included; objects without faces skipped as 'no surface'; an
  object AEDT cannot plot or export gets an 'error' instead of a file; the temporary mesh plot is always deleted (a
  failing delete is ignored); progress is logged every 10 objects.
- Sweeps of a setup come from the setup object, else from AEDT's 'Setup : Sweep' solution list (never LastAdaptive).
- Setups come from app.setups, else (a project opened without a GUI) from app.setup_names. A setup counts as solved
  when AEDT says so, when a solution of it is listed, or when anything at all could be exported from it.
- export(job): refuses a missing project and a locked one (<name>.aedt.lock: open in AEDT) before AEDT is started;
  exports only the designs asked for; a design that cannot be opened is listed with its error; AEDT is always released,
  and a failing release is only logged; native/index.json is written and a summary returned.
"""
import json
import sys
import types
from types import SimpleNamespace

import pytest

from backend.services import results_export as rx

CONV = 'Pass\tTetrahedra\tDelta S\n1\t100\tN/A\n2\t150\t0.01\n'
MS = 'Pass\tTetrahedra\tMin edge\n2\t150\t0.001\n'
PLT = ('$begin Drawing\nElements(1, 0, 0, 0, 0, 0, 3, 1, 2, 3)\nNodes(0, 0, 0, 1, 0, 0, 0, 1, 0)\n$end Drawing\n')


# --------------------------------------------------------------------------------------------------- convergence

def test_convergence_is_read_from_the_sibling_file_q3d_writes(tmp_path):
    class App:
        def export_convergence(self, setup, output_file):
            # Q3D writes convergenceCG.txt / convergenceRL.txt instead of the name it was given
            (tmp_path / 'convergenceRL.txt').write_text('x')
            (tmp_path / 'convergenceCG.txt').write_text(CONV)

    out = rx.export_convergence(App(), 'S1', tmp_path)
    assert out['raw'] == CONV  # the first sibling in name order: CG before RL
    assert out['tables'][0]['rows'][0] == [1, 100, None]


def test_convergence_is_none_when_aedt_wrote_no_file(tmp_path):
    class App:
        def export_convergence(self, setup, output_file):
            pass

    assert rx.export_convergence(App(), 'S1', tmp_path) is None


# ------------------------------------------------------------------------------------------------ mesh statistics

def test_mesh_stats_tries_the_last_adaptive_form_when_the_plain_setup_name_fails(tmp_path):
    tried = []

    class App:
        def export_mesh_stats(self, name, output_file):
            tried.append(name)
            if name == 'S1':
                raise RuntimeError('wants a solution name')
            open(output_file, 'w').write(MS)

    out = rx.export_mesh_stats(App(), 'S1', tmp_path)
    assert tried == ['S1', 'S1 : LastAdaptive']
    assert out['tables'][0]['columns'] == ['Pass', 'Tetrahedra', 'Min edge']


def test_mesh_stats_stops_at_the_first_form_that_writes_the_file(tmp_path):
    tried = []

    class App:
        def export_mesh_stats(self, name, output_file):
            tried.append(name)
            open(output_file, 'w').write(MS)

    rx.export_mesh_stats(App(), 'S1', tmp_path)
    assert tried == ['S1']


def test_mesh_stats_raises_the_last_error_when_every_form_fails(tmp_path):
    class App:
        def export_mesh_stats(self, name, output_file):
            raise RuntimeError(f'no {name}')

    with pytest.raises(RuntimeError, match='no S1 : LastAdaptive'):
        rx.export_mesh_stats(App(), 'S1', tmp_path)


def test_mesh_stats_is_none_when_nothing_was_written_and_nothing_failed(tmp_path):
    class App:
        def export_mesh_stats(self, name, output_file):
            pass

    assert rx.export_mesh_stats(App(), 'S1', tmp_path) is None


# ------------------------------------------------------------------------------------------------------- profile

class Node:
    """An AEDT object-tree node; `bad_props` raise on read, `bad_kids` raise when opened."""

    def __init__(self, props=None, kids=None, bad_props=(), bad_kids=(), names_fail=False, list_fail=False):
        self.props, self.kids = props or {}, kids or {}
        self.bad_props, self.bad_kids = bad_props, bad_kids
        self.names_fail, self.list_fail = names_fail, list_fail

    def GetPropNames(self):  # noqa: N802 - AEDT API name
        if self.names_fail:
            raise RuntimeError('no props')
        return list(self.props) + list(self.bad_props)

    def GetPropValue(self, p):  # noqa: N802
        if p in self.bad_props:
            raise RuntimeError('unreadable')
        return self.props[p]

    def GetChildNames(self):  # noqa: N802
        if self.list_fail:
            raise RuntimeError('no children')
        return list(self.kids) + list(self.bad_kids)

    def GetChildObject(self, n):  # noqa: N802
        if n in self.bad_kids:
            raise RuntimeError('gone')
        return self.kids[n]


def test_a_tree_node_keeps_readable_properties_and_children_and_survives_bad_ones():
    node = Node({'Real time': '00:01'}, {'Mesh': Node({'Memory': '1 GB'})}, bad_props=('Info',), bad_kids=('Broken',))
    out = rx._dump_node(node, 'S1', [100])
    assert out['name'] == 'S1'
    assert out['props'] == {'Real time': '00:01', 'Info': None}  # an unreadable property is None, not an error
    assert [c['name'] for c in out['children']] == ['Mesh']  # an unreadable child is left out
    assert out['children'][0]['props'] == {'Memory': '1 GB'}


def test_a_node_whose_property_or_child_list_cannot_be_read_is_still_a_node():
    out = rx._dump_node(Node(names_fail=True, list_fail=True), 'x', [100])
    assert out == {'name': 'x', 'props': {}, 'children': []}


def test_the_tree_dump_stops_at_ten_levels():
    leaf = Node()
    for _ in range(15):
        leaf = Node(kids={'k': leaf})
    out, depth = rx._dump_node(leaf, 'root', [1000]), 0
    while out['children']:
        out, depth = out['children'][0], depth + 1
    assert depth == rx._MAX_TREE_DEPTH


def test_the_tree_dump_stops_when_the_node_budget_is_spent():
    root = Node(kids={f'c{i}': Node() for i in range(10)})
    budget = [4]
    out = rx._dump_node(root, 'root', budget)
    assert len(out['children']) == 3 and budget[0] == 0  # the root and three children used up the four nodes


def make_profile_app(names, tree_fail=False, file_fail=False, write=True):
    solve = Node({'Real time': '3 s'})

    class App:
        odesign = object()

        def export_profile(self, setup, output_file):
            if file_fail:
                raise RuntimeError('no profile')
            if write:
                open(output_file, 'w').write('Task\tTime\n')

        def get_oo_object(self, parent, name):
            if tree_fail:
                raise RuntimeError('tree locked')
            return solve if parent is not self.odesign else Node(kids={n: solve for n in names})

        def get_oo_name(self, parent, name):
            return names

    return App()


def test_the_profile_tree_holds_only_the_solves_of_the_setup():
    tree = rx.profile_tree(make_profile_app(['S1 : Last Adaptive', 'S2 : Last Adaptive', 'S1 : Sweep']), 'S1')
    assert [n['name'] for n in tree] == ['S1 : Last Adaptive', 'S1 : Sweep']
    assert tree[0]['props'] == {'Real time': '3 s'}


def test_no_profile_folder_in_the_design_is_an_empty_tree():
    class App:
        odesign = object()

        def get_oo_object(self, parent, name):
            return None

    assert rx.profile_tree(App(), 'S1') == []


def test_a_failing_profile_file_is_recorded_and_the_tree_still_returned(tmp_path):
    errors = []
    out = rx.export_profile(make_profile_app(['S1 : x'], file_fail=True), 'S1', tmp_path, errors)
    assert out['raw'] == '' and [n['name'] for n in out['tree']] == ['S1 : x']
    assert errors == ['profile file: RuntimeError: no profile']


def test_a_failing_profile_tree_is_recorded_and_the_raw_text_still_returned(tmp_path):
    errors = []
    out = rx.export_profile(make_profile_app(['S1 : x'], tree_fail=True), 'S1', tmp_path, errors)
    assert out == {'tree': [], 'raw': 'Task\tTime\n'}
    assert errors == ['profile tree: RuntimeError: tree locked']


def test_a_profile_export_that_writes_nothing_has_empty_raw_text(tmp_path):
    errors = []
    assert rx.export_profile(make_profile_app([], write=False), 'S1', tmp_path, errors) == {'tree': [], 'raw': ''}
    assert errors == []


# ------------------------------------------------------------------------------------------------- S-parameters

class Sol:
    def __init__(self, freqs, unit='GHz', has_units=True):
        self.primary_sweep = 'Freq'
        self.primary_sweep_values = freqs
        self.expressions = ['S(1,1)', 'S(2,1)']
        if has_units:
            self.units_sweeps = {'Freq': unit}

    def data_real(self, e):
        return [0.5] * len(self.primary_sweep_values)

    def data_imag(self, e):
        return [-0.5] * len(self.primary_sweep_values)


def sparam_app(solutions, traces=('S(1,1)', 'S(2,1)')):
    asked = []

    class Post:
        def get_solution_data(self, expressions, setup_sweep_name):
            asked.append((tuple(expressions), setup_sweep_name))
            return solutions.get(setup_sweep_name)

    class App:
        post = Post()

        def get_traces_for_plot(self, category):
            assert category == 'S'
            return list(traces)

    return App(), asked


def test_s_parameters_are_read_for_every_sweep_then_the_last_adaptive_pass():
    app, asked = sparam_app({'S1 : Sweep1': Sol([4e9, 5e9], 'Hz'), 'S1 : LastAdaptive': Sol([5.1], has_units=False)})
    logs = []
    out = rx.export_sparams(app, 'S1', ['Sweep1'], logs.append)
    assert [s for _, s in asked] == ['S1 : Sweep1', 'S1 : LastAdaptive']
    assert asked[0][0] == ('S(1,1)', 'S(2,1)')
    assert [e['name'] for e in out] == ['Sweep1', 'LastAdaptive']
    assert out[0]['freq_ghz'] == pytest.approx([4.0, 5.0])  # Hz -> GHz
    assert out[1]['freq_ghz'] == [5.1]  # no unit from AEDT: GHz
    assert [t['name'] for t in out[0]['traces']] == ['S(1,1)', 'S(2,1)']
    assert out[0]['traces'][1] == {'name': 'S(2,1)', 're': [0.5, 0.5], 'im': [-0.5, -0.5]}
    assert logs == ['    S-parameters Sweep1: 2 point(s), 2 trace(s)', '    S-parameters LastAdaptive: 1 point(s), 2 trace(s)']


def test_sweeps_without_a_solution_or_without_points_are_left_out():
    app, _ = sparam_app({'S1 : Sweep1': None, 'S1 : Sweep2': Sol([]), 'S1 : LastAdaptive': Sol([5.0])})
    assert [e['name'] for e in rx.export_sparams(app, 'S1', ['Sweep1', 'Sweep2'], lambda m: None)] == ['LastAdaptive']


def test_a_design_without_s_traces_has_no_s_parameters():
    app, asked = sparam_app({}, traces=())
    assert rx.export_sparams(app, 'S1', ['Sweep1'], lambda m: None) == [] and asked == []


# --------------------------------------------------------------------------------------------------------- mesh

class Obj:
    def __init__(self, material='pec', is3d=True, faces=(7,), color=(10, 20, 30, 255)):
        self.material_name, self.is3d, self.color = material, is3d, color
        self.faces = [SimpleNamespace(id=f) for f in faces]


class BadColor(Obj):
    @property
    def color(self):
        raise RuntimeError('no color')

    @color.setter
    def color(self, v):
        pass


def mesh_app(objs, plot_ok=True, export_ok=True, delete_fails=False):
    deleted = []

    class Plot:
        name = 'MeshPlot'

        def delete(self):
            deleted.append(self.name)
            if delete_fails:
                raise RuntimeError('cannot delete')

    class Modeler:
        object_names = list(objs)
        model_units = 'um'

        def __getitem__(self, n):
            return objs[n]

    class Post:
        def create_fieldplot_surface(self, faces, quantity, solution, intrinsics):
            return Plot() if plot_ok else None

        def export_field_plot(self, name, folder, file_name=''):
            if not export_ok:
                return ''
            p = f'{folder}/{file_name}.aedtplt'
            open(p, 'w').write(PLT)
            return p

    return SimpleNamespace(modeler=Modeler(), post=Post()), deleted


def test_object_meta_reads_material_sheet_and_the_first_three_color_values():
    app, _ = mesh_app({'s': Obj('copper', is3d=False), 'b': BadColor(None)})
    assert rx._object_meta(app, 's') == {'name': 's', 'material': 'copper', 'sheet': True, 'color': [10, 20, 30]}
    assert rx._object_meta(app, 'b') == {'name': 'b', 'material': '', 'sheet': False, 'color': None}


def test_a_mesh_plot_aedt_cannot_create_is_an_error_on_that_object(tmp_path):
    app, deleted = mesh_app({'chip': Obj()}, plot_ok=False)
    logs = []
    out = rx.export_mesh(app, 'S1', tmp_path, logs.append)
    (chip,) = out['objects']
    assert chip['error'] == 'ExportError: AEDT could not create a mesh plot' and 'file' not in chip
    assert deleted == []  # no plot was made, nothing to delete
    assert '    mesh of chip: ExportError: AEDT could not create a mesh plot' in logs


def test_a_mesh_plot_aedt_cannot_export_is_an_error_and_the_plot_is_still_deleted(tmp_path):
    app, deleted = mesh_app({'chip': Obj()}, export_ok=False)
    out = rx.export_mesh(app, 'S1', tmp_path, lambda m: None)
    assert out['objects'][0]['error'] == 'ExportError: AEDT could not export the plot'
    assert deleted == ['MeshPlot']


def test_a_plot_that_cannot_be_deleted_does_not_spoil_the_exported_mesh(tmp_path):
    app, deleted = mesh_app({'chip': Obj()}, delete_fails=True)
    out = rx.export_mesh(app, 'S1', tmp_path, lambda m: None)
    chip = out['objects'][0]
    assert chip['file'] == 'chip.json' and chip['triangles'] == 1 and chip['vertices'] == 3
    assert chip['bbox'] == [0.0, 0.0, 0.0, 1.0, 1.0, 0.0]
    assert deleted == ['MeshPlot']
    assert not list((tmp_path / 'mesh').glob('*.aedtplt'))  # the AEDT plot file is removed once parsed


def test_the_mesh_result_names_the_units_and_solution_and_air_objects_are_exported(tmp_path):
    app, _ = mesh_app({'Air': Obj('AIR'), 'box': Obj('vacuum')})
    out = rx.export_mesh(app, 'Setup 1', tmp_path, lambda m: None)
    assert out['units'] == 'um' and out['solution'] == 'Setup 1 : LastAdaptive'
    assert [(o['file'], o['material']) for o in out['objects']] == [('Air.json', 'AIR'), ('box.json', 'vacuum')]
    assert not any('skipped' in o for o in out['objects'])


def test_mesh_progress_is_logged_every_ten_objects(tmp_path):
    app, _ = mesh_app({f'o{i}': Obj() for i in range(21)})
    logs = []
    rx.export_mesh(app, 'S1', tmp_path, logs.append)
    assert logs[0] == '    mesh: 21 object(s)'
    assert [m for m in logs if '/' in m] == ['    mesh: 10/21', '    mesh: 20/21']


def test_object_names_become_safe_file_names(tmp_path):
    app, _ = mesh_app({'Q1 pad:top': Obj()})
    out = rx.export_mesh(app, 'S1', tmp_path, lambda m: None)
    assert out['objects'][0]['file'] == 'Q1_pad_top.json'
    saved = json.loads((tmp_path / 'mesh' / 'Q1_pad_top.json').read_text())
    assert saved['name'] == 'Q1 pad:top' and saved['triangles'] == [0, 1, 2]


# ------------------------------------------------------------------------------------------------- one setup

def full_app(sweeps_listed=('S1 : Sweep9', 'S1 : LastAdaptive', 'S2 : SweepX'), sweeps_fail=False):
    """Enough of an app for export_setup: convergence fails, the rest is empty, S-parameters record the sweeps asked."""
    asked = []

    class Post:
        def get_solution_data(self, expressions, setup_sweep_name):
            asked.append(setup_sweep_name)
            return None

    class App:
        design_type, solution_type = 'Q3D Extractor', ''
        odesign = object()
        post = Post()
        modeler = SimpleNamespace(object_names=[], model_units='mm')

        @property
        def existing_analysis_sweeps(self):
            if sweeps_fail:
                raise RuntimeError('no solutions')
            return list(sweeps_listed)

        def export_convergence(self, setup, output_file):
            raise RuntimeError('not solved')

        def export_mesh_stats(self, name, output_file):
            pass

        def export_profile(self, setup, output_file):
            pass

        def get_oo_object(self, parent, name):
            return None

        def get_traces_for_plot(self, category):
            return ['S(1,1)']

    return App(), asked


def test_sweeps_come_from_the_solutions_aedt_lists_when_the_setup_names_none(tmp_path):
    app, asked = full_app()
    summary = rx.export_setup(app, 'D1', SimpleNamespace(name='S1'), str(tmp_path), lambda m: None)
    assert asked == ['S1 : Sweep9', 'S1 : LastAdaptive']  # not S2's, and LastAdaptive only once
    assert summary['design_type'] == 'Q3D Extractor'
    assert summary['errors'] == ['convergence: RuntimeError: not solved']
    saved = json.loads((rx.setup_dir(tmp_path, 'D1', 'S1') / 'summary.json').read_text())
    assert saved['setup'] == 'S1' and saved['sparams'] == [] and saved['mesh']['objects'] == []


def test_a_solution_list_aedt_cannot_give_means_only_the_last_adaptive_pass(tmp_path):
    app, asked = full_app(sweeps_fail=True)
    rx.export_setup(app, 'D1', SimpleNamespace(name='S1', sweeps=[]), str(tmp_path), lambda m: None)
    assert asked == ['S1 : LastAdaptive']


def test_each_step_is_logged_with_design_and_setup(tmp_path):
    app, _ = full_app()
    logs = []
    rx.export_setup(app, 'D1', SimpleNamespace(name='S1'), str(tmp_path), logs.append)
    steps = [m for m in logs if m.startswith('  D1 / S1: ')]
    assert steps == ['  D1 / S1: convergence', '  D1 / S1: mesh statistics', '  D1 / S1: solver profile',
                     '  D1 / S1: S-parameters', '  D1 / S1: mesh']
    assert '    convergence failed: RuntimeError: not solved' in logs


# ---------------------------------------------------------------------------------------- setups and solved

def test_setups_fall_back_to_the_names_aedt_lists():
    logs = []
    app = SimpleNamespace(setups=[], setup_names=['A', 'B'])
    found = rx._setups(app, logs.append)
    assert [s.name for s in found] == ['A', 'B'] and found[0].sweeps == [] and found[0].from_name is True
    assert logs == ["  app.setups is empty; setup names from AEDT: ['A', 'B']"]
    real = SimpleNamespace(name='S')
    assert rx._setups(SimpleNamespace(setups=[real]), logs.append) == [real]


def test_a_setup_is_solved_when_aedt_says_so_or_lists_a_solution_of_it():
    assert rx._is_solved(SimpleNamespace(), SimpleNamespace(name='S1', is_solved=True)) is True
    app = SimpleNamespace(existing_analysis_sweeps=['S1 : LastAdaptive'])
    assert rx._is_solved(app, SimpleNamespace(name='S1')) is True
    assert rx._is_solved(app, SimpleNamespace(name='S10')) is False  # the name before ':' must match exactly
    assert rx._is_solved(SimpleNamespace(), SimpleNamespace(name='S1')) is False  # nothing listed (raises inside)


class _UnsolvedSetup:
    """pyaedt's setup of an unsolved design: is_solved indexes an empty list of report quantities."""

    def __init__(self, name):
        self.name = name

    @property
    def is_solved(self):
        return [][0]


def test_a_setup_whose_is_solved_raises_is_judged_by_the_solutions_aedt_lists():
    # it must not end the whole export after the setups before it have been exported
    assert rx._is_solved(SimpleNamespace(existing_analysis_sweeps=[]), _UnsolvedSetup('Setup2')) is False
    app = SimpleNamespace(existing_analysis_sweeps=['Setup2 : LastAdaptive'])
    assert rx._is_solved(app, _UnsolvedSetup('Setup2')) is True


def test_a_corrupt_index_is_replaced(tmp_path):
    path = rx.native_dir(tmp_path) / 'index.json'
    path.parent.mkdir(parents=True)
    path.write_text('{not json')
    rx._update_index(str(tmp_path), 'p.aedt', [{'name': 'A', 'setups': []}])
    idx = json.loads(path.read_text())
    assert idx['project'] == 'p.aedt' and idx['designs'] == [{'name': 'A', 'setups': []}]


# ---------------------------------------------------------------------------------------- the whole project

def job(tmp_path, **opts):
    aedt = tmp_path / 'proj.aedt'
    return {'paths': {'aedt': str(aedt), 'results_dir': str(tmp_path / 'proj_results')}, 'options': opts}


def test_a_missing_project_is_refused_before_aedt_starts(tmp_path):
    with pytest.raises(rx.ExportError, match='Project not found'):
        rx.export(job(tmp_path), lambda m: None)


def test_a_locked_project_is_refused_with_how_to_unlock_it(tmp_path):
    (tmp_path / 'proj.aedt').write_text('x')
    (tmp_path / 'proj.aedt.lock').write_text('')
    with pytest.raises(rx.ExportError) as err:
        rx.export(job(tmp_path), lambda m: None)
    assert 'proj.aedt is locked (proj.aedt.lock exists)' in str(err.value) and 'delete the .lock file' in str(err.value)


class FakeDesktop:
    """The fake ansys.aedt.core.Desktop: one project with the given designs."""
    instances = []

    def __init__(self, version=None, non_graphical=False, new_desktop=False, close_on_exit=False, designs=(),
                 release_fails=False):
        self.kwargs = dict(version=version, non_graphical=non_graphical, new_desktop=new_desktop,
                           close_on_exit=close_on_exit)
        self.aedt_version_id = version or '2025.2'
        self.released = []
        self.release_fails = release_fails
        names = designs
        self.odesktop = SimpleNamespace(OpenProject=lambda path: SimpleNamespace(
            GetName=lambda: 'proj', GetTopDesignList=lambda: list(names), path=path))
        FakeDesktop.instances.append(self)

    def release_desktop(self, close_projects=False, close_on_exit=False):
        self.released.append((close_projects, close_on_exit))
        if self.release_fails:
            raise RuntimeError('already gone')


@pytest.fixture
def fake_pyaedt(monkeypatch):
    """Installs fake ansys.aedt.core modules; returns a dict to configure designs and apps."""
    cfg = {'designs': ['D1'], 'apps': {}, 'release_fails': False, 'settings': SimpleNamespace(enable_error_handler=True)}
    FakeDesktop.instances = []

    def desktop(**kw):
        return FakeDesktop(designs=cfg['designs'], release_fails=cfg['release_fails'], **kw)

    def get_pyaedt_app(project, design, desk):
        app = cfg['apps'].get(design)
        if isinstance(app, Exception):
            raise app
        return app

    core = types.ModuleType('ansys.aedt.core')
    core.Desktop = desktop
    generic = types.ModuleType('ansys.aedt.core.generic')
    dt = types.ModuleType('ansys.aedt.core.generic.design_types')
    dt.get_pyaedt_app = get_pyaedt_app
    st = types.ModuleType('ansys.aedt.core.generic.settings')
    st.settings = cfg['settings']
    for name, mod in {'ansys': types.ModuleType('ansys'), 'ansys.aedt': types.ModuleType('ansys.aedt'),
                      'ansys.aedt.core': core, 'ansys.aedt.core.generic': generic,
                      'ansys.aedt.core.generic.design_types': dt, 'ansys.aedt.core.generic.settings': st}.items():
        monkeypatch.setitem(sys.modules, name, mod)
    return cfg


def solved_app(setups):
    """A design whose setups export convergence only (enough to count as solved)."""
    class App:
        design_type, solution_type = 'HFSS', 'Eigenmode'
        odesign = object()
        post = SimpleNamespace(get_solution_data=lambda **k: None)
        modeler = SimpleNamespace(object_names=[], model_units='mm')
        existing_analysis_sweeps = []

        def __init__(self):
            self.setups = setups

        def export_convergence(self, setup, output_file):
            if setup == 'Solved':
                open(output_file, 'w').write(CONV)

        def export_mesh_stats(self, name, output_file):
            pass

        def export_profile(self, setup, output_file):
            pass

        def get_oo_object(self, parent, name):
            return None

        def get_traces_for_plot(self, category):
            return []

    return App()


def test_export_writes_every_wanted_design_releases_aedt_and_returns_a_summary(tmp_path, fake_pyaedt):
    (tmp_path / 'proj.aedt').write_text('x')
    fake_pyaedt['designs'] = ['D1', 'Broken', 'Skipped']
    fake_pyaedt['apps'] = {'D1': solved_app([SimpleNamespace(name='Solved', sweeps=[]), SimpleNamespace(name='Empty', sweeps=[])]),
                           'Broken': RuntimeError('cannot open')}
    logs = []
    out = rx.export(job(tmp_path, designs=['D1', 'Broken'], aedt_version='2024.2'), logs.append)

    (desk,) = FakeDesktop.instances
    assert desk.kwargs == {'version': '2024.2', 'non_graphical': True, 'new_desktop': True, 'close_on_exit': True}
    assert desk.released == [(True, True)]
    assert fake_pyaedt['settings'].enable_error_handler is False  # errors raise instead of being swallowed by pyaedt
    assert out['project'] == str(tmp_path / 'proj.aedt')
    assert out['native_dir'] == str(rx.native_dir(tmp_path / 'proj_results'))
    d1, broken = out['designs']  # 'Skipped' was not asked for
    assert d1['name'] == 'D1' and d1['type'] == 'HFSS' and d1['solution_type'] == 'Eigenmode'
    assert [(s['name'], s['dir']) for s in d1['setups']] == [('Solved', 'Solved'), ('Empty', 'Empty')]
    assert d1['setups'][0]['solved'] is True and d1['setups'][0]['errors'] == 0
    assert broken == {'name': 'Broken', 'type': '', 'error': 'RuntimeError: cannot open', 'setups': []}
    idx = json.loads((rx.native_dir(tmp_path / 'proj_results') / 'index.json').read_text())
    assert [d['name'] for d in idx['designs']] == ['D1', 'Broken']
    assert 'Starting AEDT 2024.2 non-graphical ...' in logs
    assert '  D1 / Empty: no solution found - trying anyway' in logs
    assert '  could not open Broken: RuntimeError: cannot open' in logs
    assert logs[-1].startswith('Exported ')


def test_a_setup_from_which_nothing_could_be_exported_is_not_solved(tmp_path, fake_pyaedt):
    (tmp_path / 'proj.aedt').write_text('x')
    fake_pyaedt['apps'] = {'D1': solved_app([SimpleNamespace(name='Empty', sweeps=[])])}
    logs = []
    out = rx.export(job(tmp_path), logs.append)
    assert out['designs'][0]['setups'][0]['solved'] is False
    assert '  D1 / Empty: nothing could be exported - skipped' in logs
    assert logs[-1].startswith('Exported 0 solved setup(s) in ')


def test_without_a_design_filter_every_design_is_exported_with_the_latest_aedt(tmp_path, fake_pyaedt):
    (tmp_path / 'proj.aedt').write_text('x')
    fake_pyaedt['designs'] = ['A', 'B']
    fake_pyaedt['apps'] = {'A': solved_app([]), 'B': solved_app([])}
    logs = []
    out = rx.export(job(tmp_path), logs.append)
    assert [d['name'] for d in out['designs']] == ['A', 'B']
    assert FakeDesktop.instances[0].kwargs['version'] is None
    assert 'Starting AEDT (latest) non-graphical ...' in logs


def test_a_failing_aedt_release_is_only_logged(tmp_path, fake_pyaedt):
    (tmp_path / 'proj.aedt').write_text('x')
    fake_pyaedt['designs'] = []
    fake_pyaedt['release_fails'] = True
    logs = []
    out = rx.export(job(tmp_path), logs.append)
    assert out['designs'] == []
    assert '(AEDT release: RuntimeError: already gone)' in logs


def test_aedt_is_released_even_when_opening_the_project_fails(tmp_path, fake_pyaedt, monkeypatch):
    (tmp_path / 'proj.aedt').write_text('x')

    class Boom(FakeDesktop):
        def __init__(self, **kw):
            super().__init__(**kw)

            def fail(path):
                raise RuntimeError('corrupt project')

            self.odesktop = SimpleNamespace(OpenProject=fail)

    monkeypatch.setattr(sys.modules['ansys.aedt.core'], 'Desktop', lambda **kw: Boom(**kw))
    with pytest.raises(RuntimeError, match='corrupt project'):
        rx.export(job(tmp_path), lambda m: None)
    assert FakeDesktop.instances[-1].released == [(True, True)]
