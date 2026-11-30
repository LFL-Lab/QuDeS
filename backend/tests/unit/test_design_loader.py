"""The loaded-design state machine (services/design_loader.py).

design_loader keeps ONE current result in memory (mirrored to a JSON cache
so a backend restart keeps it):
  _current = {ok, script_path, design, region, warning, notice, log, ...}
- load(path): runs the script in a child process (run_script ->
  design_worker.py). Re-loading the SAME script carries the user's edits
  over by name (_reapply_edits): ground merges, open ends, fine-mesh rules,
  ports, junction wires/points, and the simulation region.
- Edits (apply_boolean, set_junctions, set_open_ends, set_ports,
  set_mesh_rules) push the previous design on an undo stack (max
  _MAX_HISTORY) and clear redo; undo()/redo() swap designs between them.
  set_region is NOT an undoable edit.
- Every response goes through _with_edit_state: can_undo/can_redo, the
  region applied (design = as simulated, full_design = whole chip), junction
  previews, and ports validated against the simulated design.

run_script is replaced by a fake here (no child process, no Metal import).
"""
import json
import subprocess

import pytest

from backend.services import design_loader as dl
from backend.services import geometry_edit, junctions, open_ends, ports, region
from backend.services.geometry_export import compute_ground, geom_from_polygons


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, kind='poly', subtract=False):
    return {'id': i, 'component': comp, 'element': el, 'kind': kind, 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _design(with_rec=True):
    """A pad in a cutout, a rectangle 'rec1' inside the cutout touching its
    right edge, and a CPW from the chip's left edge (for wave ports)."""
    shapes = [_shape(0, 'Q1', 'pad', _sq(-0.1, -0.05, 0.1, 0.05)),
              _shape(1, 'Q1', 'cut', _sq(-0.2, -0.1, 0.2, 0.1), subtract=True),
              _shape(3, 'cpw', 'trace', _sq(-0.5, 0.295, -0.3, 0.305)),
              _shape(4, 'cpw', 'cut', _sq(-0.5, 0.289, -0.3, 0.311), subtract=True)]
    if with_rec:
        shapes.insert(2, _shape(2, 'rec1', 'rectangle', _sq(0.15, -0.1, 0.2, 0.1)))
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    names = sorted({s['component'] for s in shapes})
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes),
            'components': [{'name': n, 'shape_count': 1, 'pins': []} for n in names]}


@pytest.fixture
def state(tmp_path, monkeypatch):
    """Isolated loader state: a temp cache file, empty history, no design."""
    monkeypatch.setattr(dl, '_CACHE_PATH', tmp_path / 'cache' / 'current.json')
    monkeypatch.setattr(dl, '_current', None)
    monkeypatch.setattr(dl, '_undo', [])
    monkeypatch.setattr(dl, '_redo', [])
    return tmp_path


@pytest.fixture
def fake_run(state, monkeypatch):
    """run_script replaced: returns the design currently in `box['design']`."""
    box = {'design': _design(), 'ok': True, 'warning': None}

    def run(path, timeout_s=0):
        if not box['ok']:
            return {'ok': False, 'error': 'boom', 'design': None, 'script_path': str(path), 'log': 'x'}
        return {'ok': True, 'script_path': str(path), 'log': '', 'design': json.loads(json.dumps(box['design'])),
                'warning': box['warning'], 'loaded_at': 0.0}

    monkeypatch.setattr(dl, 'run_script', run)
    script = state / 'chip.py'
    script.write_text('# design\n', encoding='utf-8')
    box['script'] = script
    return box


@pytest.fixture
def loaded(fake_run):
    dl.load(str(fake_run['script']))
    return fake_run


# --- paths, log tail, the child process ----------------------------------------

def test_validate_script_path(tmp_path):
    """Only an existing, absolute .py file can be loaded (the worker runs it
    from its own folder, so relative paths would be ambiguous)."""
    py = tmp_path / 'a.py'
    py.write_text('')
    txt = tmp_path / 'a.txt'
    txt.write_text('')
    assert dl.validate_script_path(str(py)) == py.resolve()
    with pytest.raises(dl.InvalidScriptPath, match='absolute'):
        dl.validate_script_path('a.py')
    with pytest.raises(dl.InvalidScriptPath, match='not found'):
        dl.validate_script_path(str(tmp_path / 'missing.py'))
    with pytest.raises(dl.InvalidScriptPath, match='Not a Python file'):
        dl.validate_script_path(str(txt))


def test_tail_truncates_long_logs():
    """The script log sent to the browser keeps only the last _LOG_TAIL_CHARS."""
    assert dl._tail('short') == 'short'
    long = 'x' * (dl._LOG_TAIL_CHARS + 10)
    out = dl._tail(long)
    assert out.startswith('…(truncated)…\n') and len(out) == dl._LOG_TAIL_CHARS + len('…(truncated)…\n')


def test_run_script_reads_the_worker_result(tmp_path, monkeypatch):
    """run_script spawns design_worker.py with the script and an output path,
    headless env and the script's folder as cwd, then returns the worker's
    JSON plus log, script_path, elapsed_s and loaded_at."""
    script = tmp_path / 's.py'
    script.write_text('')
    seen = {}

    def fake(cmd, **kw):
        seen.update(cmd=cmd, **kw)
        with open(cmd[3], 'w', encoding='utf-8') as f:
            json.dump({'ok': True, 'design': {'x': 1}}, f)
        return subprocess.CompletedProcess(cmd, 0, stdout='printed\n')

    monkeypatch.setattr(dl.subprocess, 'run', fake)
    out = dl.run_script(script, timeout_s=12)
    assert out['ok'] and out['design'] == {'x': 1} and out['log'] == 'printed\n'
    assert out['script_path'] == str(script) and 'elapsed_s' in out and 'loaded_at' in out
    assert seen['cmd'][1] == str(dl.WORKER_PATH) and seen['cmd'][2] == str(script)
    assert seen['cwd'] == str(tmp_path) and seen['timeout'] == 12
    assert seen['env']['QISKIT_METAL_HEADLESS'] == '1' and seen['env']['MPLBACKEND'] == 'Agg'


def test_run_script_without_result_and_on_timeout(tmp_path, monkeypatch):
    """A worker that dies without writing its result, or a script that runs
    past the timeout, comes back as ok=False with an explanatory error and
    the captured log (bytes or text) - run_script never raises for these."""
    script = tmp_path / 's.py'
    script.write_text('')
    monkeypatch.setattr(dl.subprocess, 'run',
                        lambda cmd, **kw: subprocess.CompletedProcess(cmd, 3, stdout=None))
    out = dl.run_script(script)
    assert not out['ok'] and 'exited with code 3' in out['error'] and out['log'] == ''

    def slow(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, kw['timeout'], output=b'partial \xff')

    monkeypatch.setattr(dl.subprocess, 'run', slow)
    out = dl.run_script(script, timeout_s=5)
    assert not out['ok'] and 'within 5 s' in out['error'] and out['log'].startswith('partial')
    assert out['design'] is None and out['script_path'] == str(script)

    def slow_text(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, 1, output='text log')

    monkeypatch.setattr(dl.subprocess, 'run', slow_text)
    assert dl.run_script(script, timeout_s=1)['log'] == 'text log'


# --- the on-disk cache ----------------------------------------------------------

def test_cache_roundtrip_and_invalid_contents(state):
    """_save_cache mirrors _current to disk (removing the file when nothing is
    loaded); _load_cache only accepts an ok result with a design."""
    dl._current = {'ok': True, 'design': {'shapes': []}, 'script_path': 'x'}
    dl._save_cache()
    assert dl._load_cache() == dl._current
    dl._CACHE_PATH.write_text(json.dumps({'ok': False, 'design': None}))
    assert dl._load_cache() is None
    dl._CACHE_PATH.write_text('not json')
    assert dl._load_cache() is None
    dl._CACHE_PATH.write_text('[1, 2]')  # valid JSON, wrong shape
    assert dl._load_cache() is None
    dl._current = None
    dl._save_cache()
    assert not dl._CACHE_PATH.exists()
    assert dl._load_cache() is None


def test_save_cache_swallows_os_errors(state, monkeypatch):
    """The cache is best effort: an unwritable location never fails a request."""
    blocker = state / 'file'
    blocker.write_text('')
    monkeypatch.setattr(dl, '_CACHE_PATH', blocker / 'sub' / 'current.json')  # parent is a file
    dl._current = {'ok': True, 'design': {}}
    dl._save_cache()  # no exception


# --- load / reload --------------------------------------------------------------

def test_load_sets_current_and_failures_leave_it(fake_run):
    """A successful load becomes the current design with fresh history; a
    failed run is returned as-is (traceback, log) and the previous design
    stays current."""
    res = dl.load(str(fake_run['script']))
    assert res['ok'] and res['can_undo'] is False and res['can_redo'] is False
    assert dl.current()['script_path'] == str(fake_run['script'].resolve())
    assert dl._CACHE_PATH.is_file()
    fake_run['ok'] = False
    bad = dl.load(str(fake_run['script']))
    assert bad['ok'] is False and 'can_undo' not in bad
    assert dl.current()['ok'] is True


def test_reload_same_script_keeps_all_edits(loaded):
    """Re-running the same script keeps, by name: ground merges, open ends,
    fine-mesh rules, ports and junctions - listed in the notice - and starts
    a fresh undo history."""
    dl.apply_boolean('ground', [2])
    edge = [[0.1, -0.05], [0.1, 0.05]]
    dl.set_open_ends([{**open_ends.propose(dl.current()['design'], edge), 'name': 'o1'}])
    dl.set_mesh_rules([{'shapes': [['Q1', 'pad']], 'length_um': 5, 'band': False}])
    wave = dl.propose_port('wave', [[-0.5, 0.295], [-0.5, 0.305]])
    dl.set_ports([{**wave, 'name': 'W1'}])
    dl.set_junctions({'wires': [{'id': 'w1', 'points': [[0.1, 0.0], [0.15, 0.0]], 'width_um': 3}],
                      'points': [{'id': 'p1', 'name': 'JJ1', 'wire': 'w1', 'pos': [0.125, 0.0], 'length_um': 2}]})
    assert dl.current()['can_undo']
    again = dl.load(str(loaded['script']))
    d = again['design']
    assert [e['name'] for e in d['open_ends']] == ['o1']
    assert [r['shapes'] for r in d['mesh_rules']] == [[['Q1', 'pad']]]
    assert [p['name'] for p in d['ports']] == ['W1'] and d['ports'][0]['error'] is None
    assert [p['name'] for p in d['jj_points']] == ['JJ1'] and 'jj_preview' in d
    for part in ('merged into ground', 'junction wire', 'open end', 'fine-mesh rule'):
        assert part in again['notice']
    assert not again['can_undo']


def test_reload_reports_merges_that_no_longer_match(loaded):
    """A merged shape missing from the new run is named in the notice; a mesh
    rule whose shapes are all gone is dropped."""
    dl.apply_boolean('ground', [2])
    dl.set_mesh_rules([{'shapes': [['rec1', 'rectangle']], 'length_um': 5, 'band': False}])
    loaded['design'] = _design(with_rec=False)
    again = dl.load(str(loaded['script']))
    assert 'No longer in the design, not merged: rec1.rectangle.' in again['notice']
    assert again['design']['mesh_rules'] == []


def test_reapply_edits_drops_edits_that_no_longer_validate():
    """_reapply_edits never fails a reload: open ends / ports / junctions that
    no longer validate are dropped; mesh rules that fail to normalize are
    kept as they were (only filtered by present shapes)."""
    old = {**_design(), 'open_ends': [{'edge': [[0, 0], [0, 0]], 'normal': [1, 0]}],
           'ports': [{'kind': 'bogus'}],
           'jj_wires': [{'id': 'w1', 'points': [[0, 0]]}],
           'mesh_rules': [{'shapes': [['Q1', 'pad']], 'length_um': 0}]}
    result = {'design': _design()}
    note = dl._reapply_edits(old, result)
    d = result['design']
    assert d['open_ends'] == [] and 'ports' not in d
    assert d['jj_wires'] == [] and d['jj_points'] == []
    assert d['mesh_rules'] == [{'shapes': [['Q1', 'pad']], 'length_um': 0}]
    assert note == 'Kept from before the reload: 1 fine-mesh rule(s).'
    assert dl._reapply_edits({'shapes': []}, {'design': _design()}) is None


def test_reload_keeps_the_region_or_resets_it_with_a_warning(loaded):
    """The simulation region survives a reload while it still applies; if its
    objects are gone it resets to the full chip, appended to any script
    warning."""
    dl.set_region({'method': 'objects', 'components': ['rec1']})
    again = dl.load(str(loaded['script']))
    assert again['region']['components'] == ['rec1'] and again['full_design']
    loaded['design'] = _design(with_rec=False)
    loaded['warning'] = 'late error'
    again = dl.load(str(loaded['script']))
    assert not again.get('region') and 'full_design' not in again
    assert again['warning'].startswith('late error; Simulation region reset to the full chip')


def test_loading_another_script_starts_clean(loaded, state):
    """Edits are carried over only for the same script path."""
    dl.apply_boolean('ground', [2])
    other = state / 'other.py'
    other.write_text('')
    res = dl.load(str(other))
    assert not res.get('notice') and not any(s.get('ground') for s in res['design']['shapes'])


# --- the client view -----------------------------------------------------------

def test_with_edit_state_region_view_and_fallback(loaded):
    """With a region, `design` is the region as simulated and `full_design`
    the whole chip; if an edit makes the region invalid, the full chip is
    served with region=None and region_error explaining why."""
    dl.set_region({'method': 'cut', 'rect': [0, -0.5, 0.5, 0.5]})
    view = dl.current()
    assert view['region']['inner'] == [0, -0.5, 0.5, 0.5] and 'outer' in view['region']
    assert len(view['full_design']['shapes']) > len(view['design']['shapes'])
    dl._current = {**dl._current, 'region': {'method': 'objects', 'components': ['Gone'],
                                              'extend': dict.fromkeys(region.SIDES, 0.0)}}
    view = dl.current()
    assert view['region'] is None and 'Gone' in view['region_error'] and 'full_design' not in view


def test_with_edit_state_never_fails_on_a_preview(loaded, monkeypatch):
    """Junction previews are attached to both designs, but a preview error
    never blocks the page."""
    dl.set_junctions({'wires': [{'id': 'w1', 'points': [[0.1, 0.0], [0.15, 0.0]], 'width_um': 3}], 'points': []})
    assert 'jj_preview' in dl.current()['design']

    def boom(d):
        raise RuntimeError('x')

    monkeypatch.setattr(junctions, 'previews', boom)
    view = dl.current()
    assert 'jj_preview' not in view['design'] and view['design']['jj_wires']


def test_ports_are_validated_against_the_simulated_region(loaded):
    """A wave port valid on the full chip gets an error once a region cut
    moves the chip edge away from it."""
    wave = dl.propose_port('wave', [[-0.5, 0.295], [-0.5, 0.305]])
    assert dl.set_ports([{**wave, 'name': 'W1'}])['design']['ports'][0]['error'] is None
    view = dl.set_region({'method': 'cut', 'rect': [-0.4, -0.5, 0.5, 0.5]})
    assert 'Not on the edge' in view['design']['ports'][0]['error']


# --- edits, undo / redo -------------------------------------------------------------

@pytest.mark.parametrize('call', [
    lambda: dl.apply_boolean('unite', [0, 2]),
    lambda: dl.set_junctions({}),
    lambda: dl.set_open_ends([]),
    lambda: dl.set_ports([]),
    lambda: dl.set_mesh_rules([]),
    lambda: dl.set_region(None),
    lambda: dl.undo(),
    lambda: dl.redo(),
    lambda: dl.propose_port('wave', [[0, 0], [0, 1]]),
    lambda: dl.propose_mesh_rule([0]),
    lambda: dl.propose_open_end([[0, 0], [0, 1]]),
])
def test_everything_needs_a_loaded_design(state, call):
    """Every edit / proposal without a loaded design raises NoDesignLoaded
    (the API turns it into 409)."""
    with pytest.raises(dl.NoDesignLoaded):
        call()


def test_boolean_ops_undo_redo(loaded):
    """unite / subtract / ground each push an undo step and clear redo;
    undo/redo move designs between the stacks; an unknown op is an EditError
    and changes nothing; undo with nothing to undo is a no-op."""
    with pytest.raises(geometry_edit.EditError, match='Unknown operation'):
        dl.apply_boolean('xor', [0, 2])
    assert not dl.current()['can_undo']
    res, nid = dl.apply_boolean('subtract', [1, 2], keep_tools=True)
    assert nid is not None and res['can_undo'] and not res['can_redo']
    res, nid = dl.apply_boolean('unite', [0, 3])
    assert any(s['id'] == nid for s in res['design']['shapes'])
    back = dl.undo()
    assert back['can_redo'] and not any(s['id'] == nid for s in back['design']['shapes'])
    fwd = dl.redo()
    assert any(s['id'] == nid for s in fwd['design']['shapes'])
    dl.undo()
    dl.apply_boolean('ground', [0])
    assert not dl.current()['can_redo']  # a new edit drops the redo stack
    dl.undo(), dl.undo()
    same = dl.undo()  # nothing left
    assert not same['can_undo'] and same['design'] == dl.current()['design']


def test_history_is_capped(loaded, monkeypatch):
    """Only the last _MAX_HISTORY designs are kept for undo."""
    monkeypatch.setattr(dl, '_MAX_HISTORY', 2)
    for _ in range(4):
        dl.set_open_ends([])
    assert len(dl._undo) == 2


def test_each_setter_is_undoable(loaded):
    """Junctions, open ends, ports and mesh rules are undoable edits like the
    boolean ones; their validation errors leave the design unchanged."""
    before = dl.current()['design']
    dl.set_mesh_rules([{'shapes': [['Q1', 'pad']], 'length_um': 5, 'band': False}])
    assert dl.current()['design']['mesh_rules']
    assert dl.undo()['design'].get('mesh_rules') is None
    for call, exc in ((lambda: dl.set_junctions({'wires': [{'points': [[0, 0]]}]}), junctions.JunctionError),
                      (lambda: dl.set_open_ends([{'edge': None}]), open_ends.OpenEndError),
                      (lambda: dl.set_ports([{'kind': 'x'}]), ports.PortError)):
        with pytest.raises(exc):
            call()
    assert dl.current()['design'] == before and not dl.current()['can_undo']


def test_set_region_validates_and_clears(loaded):
    """set_region stores a normalized spec after checking it applies; an
    invalid one raises RegionError and keeps the old region; None clears it.
    It is not an undo step."""
    with pytest.raises(region.RegionError):
        dl.set_region({'method': 'objects', 'components': ['Nope']})
    assert dl.current().get('region') is None
    res = dl.set_region({'method': 'objects', 'components': ['Q1']})
    assert res['region']['components'] == ['Q1'] and not res['can_undo']
    assert dl.set_region(None)['region'] is None


def test_proposals_use_the_design_as_simulated(loaded):
    """Proposals are sized on the region view: e.g. an open-end proposal for
    the pad's right edge, and a mesh-rule proposal for the pad."""
    prop = dl.propose_open_end([[0.1, -0.05], [0.1, 0.05]])
    assert prop['normal'] == pytest.approx([1, 0]) and prop['layer'] == 1
    (rule,) = dl.propose_mesh_rule([0])
    assert rule['shapes'] == [('Q1', 'pad')]


# --- snapshot / restore / clear --------------------------------------------------

def test_snapshot_restore_and_clear(loaded):
    """snapshot() is a deep copy of the raw current state (whole chip + region
    spec), restore() makes a saved one current with a notice and fresh
    history, and rejects states without a design; clear() forgets everything."""
    dl.set_region({'method': 'objects', 'components': ['Q1']})
    dl.apply_boolean('ground', [2])
    snap = dl.snapshot()
    snap['design']['shapes'].clear()
    assert dl.current()['design']['shapes']  # a copy
    snap = dl.snapshot()
    assert snap['region']['components'] == ['Q1'] and 'full_design' not in snap
    with pytest.raises(ValueError, match='no design'):
        dl.restore({'ok': True, 'design': None})
    res = dl.restore(snap, note='restored')
    assert res['notice'] == 'restored' and not res['can_undo'] and res['full_design']
    dl.clear()
    assert dl.current() is None and dl.snapshot() is None and not dl._CACHE_PATH.exists()


def test_each_workspace_has_its_own_loaded_design(monkeypatch, tmp_path):
    """A browser tab kept separate (its own X-QuDeS-Workspace) loads and edits a design of its own; the main workspace,
    shared by the connected tabs, keeps the module's state and its cache file."""
    from backend.services import workspace

    monkeypatch.setattr(dl, '_CACHE_PATH', tmp_path / 'current.json')
    monkeypatch.setattr(dl, '_current', {'ok': True, 'script_path': 'main.py', 'design': {'shapes': []}})
    monkeypatch.setattr(dl._S, 'others', {})
    token = workspace.use('tab-b')
    try:
        assert dl.current() is None  # nothing loaded in the separate tab yet
        dl._S.current = {'ok': True, 'script_path': 'b.py', 'design': {'shapes': []}}
        dl._save_cache()
        assert (tmp_path / 'current.tab-b.json').is_file()
        assert dl.current()['script_path'] == 'b.py'
    finally:
        workspace.reset(token)
    assert dl.current()['script_path'] == 'main.py'
    # a restart: the separate tab's design comes back from its own cache
    monkeypatch.setattr(dl._S, 'others', {})
    token = workspace.use('tab-b')
    try:
        assert dl.current()['script_path'] == 'b.py'
    finally:
        workspace.reset(token)
    assert workspace.clean('../etc') == 'main' and workspace.clean('ws-1') == 'ws-1'


def test_the_workspace_header_reaches_the_request(monkeypatch):
    from fastapi.testclient import TestClient

    from backend.main import app

    monkeypatch.setattr(dl, '_current', None)
    monkeypatch.setattr(dl._S, 'others', {'tab-c': {'current': {'ok': True, 'script_path': 'c.py', 'log': '', 'design': {'shapes': []}}, 'undo': [], 'redo': []}})
    client = TestClient(app)
    assert client.get('/api/design/current').json() is None
    got = client.get('/api/design/current', headers={'X-QuDeS-Workspace': 'tab-c'}).json()
    assert got['script_path'] == 'c.py'
