"""ansys_build.build(): the entry point the sim worker calls - GDS export,
AEDT session, project open / create, design replacement, per-design
results and release - plus _wait_for_aedt and _drop_results. Runs against
the fake pyaedt in fake_aedt.py (install() replaces ansys.aedt.core in
sys.modules), with write_gds / write_band_gds and the clock patched, so
nothing starts Ansys and nothing sleeps.
"""
import pytest
import shapely.geometry as sg
from fake_aedt import GDS, CHIP, FakeClock, World, default_gds, default_model, design_settings, install, \
    layer_row, world_with_metal

from backend.services import ansys_build as ab
from backend.services.ansys_build import BuildError


@pytest.fixture
def clock(monkeypatch):
    c = FakeClock()
    monkeypatch.setattr(ab, 'time', c)
    return c


@pytest.fixture
def world(monkeypatch, clock):
    """Fake AEDT + fake GDS writers (logged as 'write_gds' / 'write_band_gds')."""
    w = install(monkeypatch, world_with_metal())
    w.gds_summary = default_gds()

    def write_gds(design, model, path, jj_wires=True, gds_layers=False):
        w.log('write_gds', path, jj_wires=jj_wires)
        return {**w.gds_summary, 'path': str(path)}

    def write_band_gds(bands, path, first_layer):
        w.log('write_band_gds', path, bands=bands, first_layer=first_layer)
        return {layer: first_layer + i for i, layer in enumerate(sorted(bands))}

    monkeypatch.setattr(ab, 'write_gds', write_gds)
    monkeypatch.setattr(ab, 'write_band_gds', write_band_gds)
    return w


def _job(tmp_path, enabled=('eigenmode',), action=None, **model):
    settings = {'model': default_model(**model)}
    for key in ('eigenmode', 'drivenmodal', 'q3d', 'maxwell'):
        settings[key] = design_settings(key, enabled=key in enabled)
    return {'design': {'units': 'mm', 'bounds': CHIP, 'chips': [{'name': 'main', 'bounds': CHIP}]},
            'settings': settings, 'action': action,
            'paths': {'gds': GDS, 'results_dir': str(tmp_path / 'results'), 'aedt': str(tmp_path / 'proj.aedt')}}


def _stub_designs(monkeypatch, world, fail=()):
    """Replace the four design builders with stubs that log and create an
    app (so last_app / oproject work like the real ones)."""
    def make(key):
        def stub(self, project):
            world.log('build_design', key, project)
            self.last_app = world.Hfss(project=project, design=self.settings[key]['design_name'])
            if key in fail:
                raise RuntimeError(f'{key} broke')
            return {'design_name': self.settings[key]['design_name']}
        return stub

    for key in ('eigenmode', 'drivenmodal', 'q3d', 'maxwell'):
        monkeypatch.setattr(ab.Builder, f'build_{key}', make(key))


# ---------------------------------------------------------------- GDS stage


def test_gds_only_action_writes_the_gds_and_never_starts_aedt(world, tmp_path):
    """action 'gds': the GDS (and summary) only - no AEDT session."""
    logs = []
    out = ab.build(_job(tmp_path, action='gds'), logs.append)
    assert set(out) == {'gds', 'warnings', 'elapsed_s'} and out['gds']['path'] == GDS
    assert world.names() == ['write_gds'] and not world.desktops
    assert (tmp_path / 'results').is_dir()


def test_nothing_enabled_is_an_error(world, tmp_path):
    with pytest.raises(BuildError, match='No Ansys design is enabled'):
        ab.build(_job(tmp_path, enabled=()), lambda m: None)
    assert not world.desktops


@pytest.mark.parametrize('model, words', [
    ({'substrate_thickness': None}, 'Set the substrate thickness (Model & GDS tab, Substrate, Thickness)'),
    ({'layers': [layer_row(1, name='m1', thickness='')]}, 'Set the thickness of layer 1 (m1), a 3D solid'),
])
def test_a_blank_substrate_or_solid_layer_thickness_stops_the_build_before_aedt(world, tmp_path, model, words):
    # the app has no process thicknesses of its own: the build names the field and starts no AEDT
    with pytest.raises(BuildError) as err:
        ab.build(_job(tmp_path, **model), lambda m: None)
    assert words in str(err.value) and not world.desktops
    # the GDS alone needs neither
    assert ab.build(_job(tmp_path, action='gds', **model), lambda m: None)['gds']['path'] == GDS


def test_a_2d_sheet_needs_no_thickness(world, tmp_path, monkeypatch):
    _stub_designs(monkeypatch, world)
    ab.build(_job(tmp_path, layers=[layer_row(1, thickness='', model='sheet')]), lambda m: None)
    assert world.desktops


def test_q3d_alone_leaves_the_junction_wires_out(world, tmp_path, monkeypatch):
    """Q3D models the design's own metal: the drawn junction wires are only
    written to the GDS when another (HFSS) design is built too - then with
    a warning that Q3D gets them as well."""
    _stub_designs(monkeypatch, world)
    ab.build(_job(tmp_path, enabled=('q3d',)), lambda m: None)
    assert world.find('write_gds')[0]['jj_wires'] is False
    out = ab.build(_job(tmp_path, enabled=('q3d', 'eigenmode')), lambda m: None)
    assert world.find('write_gds')[1]['jj_wires'] is True
    assert out['warnings'] == ['Q3D is built together with other designs: the drawn junction wires are included '
                               'for all of them.']


def test_mesh_side_files_are_written_on_layers_above_the_design(world, tmp_path):
    """Bands, regions and gaps (popped from the summary - shapely objects
    stay out of the JSON result) each get their own GDS, on layers above
    every design / junction layer. Regions are grown by 0.05 um (or use
    their precomputed tool outline) so the imprint never shares an edge."""
    poly = sg.box(0, 0, 10, 10)
    world.gds_summary = default_gds(junction_layer=14, mesh_bands={1: [{'polygon': poly, 'mesh_um': 2}]},
                                    mesh_regions={1: [{'polygon': poly, 'mesh_um': 1}]},
                                    mesh_gaps={1: [{'polygon': poly, 'mesh_um': 1}]})
    out = ab.build(_job(tmp_path, action='gds'), lambda m: None)
    assert not {'mesh_bands', 'mesh_regions', 'mesh_gaps'} & set(out['gds'])
    files = world.find('write_band_gds')
    assert [c.args[0].rsplit('\\', 1)[-1].rsplit('/', 1)[-1] for c in files] == [
        'ground_mesh_bands.gds', 'metal_mesh_regions.gds', 'gap_mesh_regions.gds']
    assert all(c['first_layer'] == 15 for c in files)
    grown = files[1]['bands'][1][0]['polygon']
    assert grown.bounds == pytest.approx((-0.05, -0.05, 10.05, 10.05))


def test_mesh_rules_are_logged(world, tmp_path):
    """Each fine-mesh rule is summarized in the build log: gap rules, cut
    regions, width-subdivided pieces, or a single length, plus the band."""
    job = _job(tmp_path, action='gds')
    job['design']['mesh_rules'] = [
        {'kind': 'gap', 'name': 'g', 'label': 'G', 'length_um': 1},
        {'name': 'c', 'label': 'C', 'cuts': True, 'pieces_preview': [{'mesh_um': 1}, {'mesh_um': 2.5}], 'band': False},
        {'name': 's', 'label': 'S', 'subdivide': True, 'band': False,
         'pieces': [{'length_um': 1, 'min_width_um': 0}, {'length_um': 4, 'min_width_um': 10}]},
        {'name': 'p', 'label': 'P', 'length_um': 3, 'band': True, 'band_um': 20, 'band_mesh_edited': True,
         'band_mesh_um': 4},
    ]
    logs = []
    ab.build(job, logs.append)
    assert '  fine mesh g (G): 1 um in the gap' in logs
    assert '  fine mesh c (C): 2 regions at 1, 2.5 um' in logs
    assert '  fine mesh s (S): 1 um (narrowest), 4 um (>= 10 um wide)' in logs
    assert '  fine mesh p (P): 3 um, ground band 20 um wide at 4 um' in logs


# ---------------------------------------------------------------- AEDT session


def test_locked_project_is_refused_before_aedt_starts(world, tmp_path):
    """A .lock next to the project means another AEDT has it open: refuse,
    with how to recover, and do not start an AEDT session."""
    (tmp_path / 'proj.aedt.lock').write_text('')
    with pytest.raises(BuildError, match=r'proj\.aedt is locked .*delete the \.lock file'):
        ab.build(_job(tmp_path), lambda m: None)
    assert not world.desktops


@pytest.mark.parametrize('non_graphical, release', [(True, (True, True)), (False, (False, False))])
def test_desktop_start_and_release(world, tmp_path, monkeypatch, non_graphical, release):
    """A fresh AEDT (new_desktop) of the chosen version; pyaedt errors raise
    (enable_error_handler off). Non-graphical sessions are closed at the
    end; graphical ones stay open on the built project for inspection."""
    _stub_designs(monkeypatch, world)
    ab.build(_job(tmp_path, non_graphical=non_graphical, aedt_version='2025.1'), lambda m: None)
    (d,) = world.desktops
    assert d.kwargs == {'version': '2025.1', 'non_graphical': non_graphical, 'new_desktop': True,
                        'close_on_exit': non_graphical}
    assert world.aedt_settings.enable_error_handler is False
    (rel,) = world.find('desktop.release_desktop')
    assert (rel['close_projects'], rel['close_on_exit']) == release
    assert world.names()[-1] == 'desktop.release_desktop'


def test_release_error_never_masks_the_result(world, tmp_path, monkeypatch):
    _stub_designs(monkeypatch, world)
    world.release_error = RuntimeError('gone')
    logs = []
    out = ab.build(_job(tmp_path), logs.append)
    assert out['ok'] and '(AEDT release: RuntimeError: gone)' in logs


def test_release_happens_even_when_the_build_raises(world, tmp_path, monkeypatch):
    """The session is released in a finally: e.g. an AEDT that never
    answers after OpenProject still gets released."""
    (tmp_path / 'proj.aedt').write_text('')
    world.project_list_answers = [None] * 1000
    with pytest.raises(BuildError, match='did not respond'):
        ab.build(_job(tmp_path), lambda m: None)
    assert world.names()[-1] == 'desktop.release_desktop'


# ---------------------------------------------------------------- project


def test_new_project_takes_its_name_from_the_first_design(world, tmp_path, monkeypatch):
    """No .aedt yet: the first design is created on the project path, later
    designs use the project that design created (last_app.oproject), and
    the project is saved at the end."""
    _stub_designs(monkeypatch, world)
    world.project.name = 'proj'
    out = ab.build(_job(tmp_path, enabled=('q3d', 'eigenmode')), lambda m: None)
    first, second = world.find('build_design')
    assert first.args == ('q3d', str(tmp_path / 'proj.aedt')) and second.args == ('eigenmode', 'proj')
    assert not world.find('odesktop.OpenProject')
    assert world.names()[-2] == 'project.Save'
    assert out['project'] == str(tmp_path / 'proj.aedt') and out['ok']


def test_existing_project_drops_old_results_then_opens(world, tmp_path, monkeypatch):
    """An existing project: the saved results of the designs being rebuilt
    are removed BEFORE OpenProject (stale results make graphical AEDT stop
    on a modal 'Recover?' dialog), then the build waits for AEDT."""
    (tmp_path / 'proj.aedt').write_text('')
    _stub_designs(monkeypatch, world)
    monkeypatch.setattr(ab, '_drop_results', lambda aedt, designs, log: world.log('_drop_results', aedt, designs))
    ab.build(_job(tmp_path, enabled=('eigenmode', 'drivenmodal')), lambda m: None)
    drop = world.index('_drop_results')
    assert world.calls[drop].args[1] == ['HFSS_Eigen', 'HFSS_Driven']
    assert drop < world.index('odesktop.OpenProject') < world.index('odesktop.GetProjectList')
    assert [c.args[1] for c in world.find('build_design')] == ['project', 'project']


def test_existing_design_is_replaced_one_at_a_time(world, tmp_path, monkeypatch):
    """Designs this build owns (same name) are deleted, the project saved,
    and AEDT waited for - pyaedt cannot create a design over a just-deleted
    one otherwise; other designs in the project are untouched."""
    (tmp_path / 'proj.aedt').write_text('')
    world.project.designs = ['HFSS_Eigen', 'Other']
    _stub_designs(monkeypatch, world)
    logs = []
    ab.build(_job(tmp_path), logs.append)
    i = world.index('project.DeleteDesign')
    assert world.calls[i].args == ('HFSS_Eigen',)
    assert world.names()[i + 1:i + 3] == ['project.Save', 'odesktop.GetProjectList']
    assert i < world.index('build_design')
    assert world.project.designs == ['Other']
    assert 'Replacing existing design HFSS_Eigen' in logs


def test_a_failing_design_does_not_stop_the_others(world, tmp_path, monkeypatch):
    """Each design's error is caught and reported in its result; the build
    continues with the next one, and ok is False overall."""
    _stub_designs(monkeypatch, world, fail=('maxwell',))
    logs = []
    out = ab.build(_job(tmp_path, enabled=('maxwell', 'eigenmode')), logs.append)
    assert out['designs']['maxwell'] == {'ok': False, 'design_name': 'Maxwell',
                                         'error': 'RuntimeError: maxwell broke'}
    assert out['designs']['eigenmode'] == {'ok': True, 'design_name': 'HFSS_Eigen'}
    assert not out['ok'] and 'ERROR in Maxwell: RuntimeError: maxwell broke' in logs
    assert [c.args[0] for c in world.find('build_design')] == ['maxwell', 'eigenmode']  # DESIGN_KEYS order


def test_result_dict(world, tmp_path, monkeypatch, clock):
    _stub_designs(monkeypatch, world)
    out = ab.build(_job(tmp_path), lambda m: None)
    assert set(out) == {'project', 'gds', 'designs', 'warnings', 'elapsed_s', 'ok'}
    assert out['elapsed_s'] == 0.0 and out['gds']['layers'] == {1: 2}


def test_end_to_end_eigenmode_with_the_fake_aedt(world, tmp_path):
    """The real eigenmode builder under build(): the fake app ends up with
    the substrate, box and two metal bodies, and the result is ok."""
    out = ab.build(_job(tmp_path), lambda m: None)
    assert out['ok'] and out['designs']['eigenmode']['design_name'] == 'HFSS_Eigen'
    assert {'substrate', 'vacuum_box', 'metal_1', 'metal_2'} <= set(world.objects)
    assert world.find('create_setup') and world.names().count('project.Save') == 1


# ---------------------------------------------------------------- _wait_for_aedt


def _wait(world, clock, answers, **kw):
    world.project_list_answers = list(answers)
    logs = []
    ab._wait_for_aedt(world.desktops[0] if world.desktops else world.Desktop(), logs.append, **kw)
    return logs


def test_wait_returns_at_once_when_aedt_answers(clock):
    world = World()
    assert _wait(world, clock, []) == [] and clock.sleeps == []


def test_wait_polls_every_5_s_until_a_list_comes_back(clock):
    """None (busy) and exceptions both mean 'not yet'; the user is told once
    that the build waits, and when AEDT is back."""
    world = World()
    logs = _wait(world, clock, [None, RuntimeError('COM busy')])
    assert clock.sleeps == [5, 5]
    assert logs == ['Waiting for AEDT to respond ...', 'AEDT responding again after 10 s']


def test_wait_hints_at_an_open_dialog_after_30_s(clock):
    world = World()
    logs = _wait(world, clock, [None] * 8)
    hints = [line for line in logs if 'if a dialog is open' in line]
    assert len(hints) == 1 and logs.index(hints[0]) == 1
    assert logs[-1] == 'AEDT responding again after 40 s'


def test_wait_gives_up_after_the_timeout(clock):
    world = World()
    with pytest.raises(BuildError, match='AEDT did not respond for 20 s'):
        _wait(world, clock, [None] * 100, timeout_s=20)
    assert 20 <= sum(clock.sleeps) <= 25  # gives up on the first poll past the timeout


def test_default_timeout_is_15_minutes(clock):
    world = World()
    with pytest.raises(BuildError, match='900 s'):
        _wait(world, clock, [None] * 1000)
    assert 900 <= sum(clock.sleeps) <= 905


# ---------------------------------------------------------------- _drop_results


def test_drop_results_logs_and_survives_errors(tmp_path, monkeypatch):
    """Only the rebuilt designs' .results / .asol go (see also
    test_driven_sweeps.py); a file that cannot be removed is logged, not
    fatal."""
    res = tmp_path / 'p.aedtresults'
    res.mkdir()
    (res / 'D.asol').write_text('x')
    logs = []
    ab._drop_results(tmp_path / 'p.aedt', ['D', 'missing'], logs.append)
    assert logs == ['Removed old results D.asol (the design is rebuilt)']
    (res / 'E.asol').write_text('x')

    def locked(self, *a, **k):
        raise PermissionError('in use')

    monkeypatch.setattr(type(res / 'E.asol'), 'unlink', locked)
    ab._drop_results(tmp_path / 'p.aedt', ['E'], logs.append)
    assert logs[-1] == '(could not remove E.asol: in use)'
