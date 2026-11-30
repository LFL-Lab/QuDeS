"""The API side of the Design tab (services/layout/manager.py): engine host processes and what is asked of them.

An engine host (engine_host.py) is a long-lived child process spoken to in JSON lines: one request
``{"id", "engine", "op", "args"}`` per line on its stdin, one answer ``{"id", "ok", "result" | "error"}`` per line on its
stdout. The manager's ``_Host``:

- starts the process on first use (the app's own Python for 'main' hosts; the layout environment's for 'layout' hosts -
  EngineUnavailable when that is not set up) and again whenever it has died;
- skips any line that is not JSON (a library printing) and any answer to an earlier request (a late answer after a
  timeout);
- turns ``ok: false`` into a LayoutError with the engine's message;
- kills and restarts the process when it does not answer in time, and reports a process that exits.

On top of that: the tool status (asked once and cached), the library (asked each time for tools whose library reads
user files), route options (cached), build (flux holes in, terminations applied, the hidden flux-hole component taken out
again; a stack is built chip by chip and merged), scripts (one per chip for a stack), and the drag-handle / ruler
measurements (cached per component, parameters and pose).

test_layout_hosts.py specifies which process each operation goes to; here the rest.
"""
from __future__ import annotations

import sys
import textwrap

import pytest

from backend.services.layout import manager
from backend.services.layout.document import LayoutDocError
from backend.services.layout.manager import EngineUnavailable, LayoutError

FAKE_HOST = '''
import json, os, sys, time

for line in sys.stdin:
    req = json.loads(line)
    op, rid = req['op'], req['id']
    if op == 'noisy':
        print('a library talking on stdout', flush=True)
        print(json.dumps({'id': rid - 1, 'ok': True, 'result': 'a late answer to an earlier call'}), flush=True)
        print(json.dumps({'id': rid, 'ok': True, 'result': {'engine': req['engine'], 'args': req['args']}}), flush=True)
    elif op == 'fail':
        print(json.dumps({'id': rid, 'ok': False, 'error': 'ValueError: no such cell'}), flush=True)
    elif op == 'fail_quietly':
        print(json.dumps({'id': rid, 'ok': False}), flush=True)
    elif op == 'pid':
        print(json.dumps({'id': rid, 'ok': True, 'result': os.getpid()}), flush=True)
    elif op == 'hang':
        time.sleep(60)
    elif op == 'die':
        sys.exit(0)
'''


@pytest.fixture
def host(tmp_path, monkeypatch):
    script = tmp_path / 'fake_host.py'
    script.write_text(textwrap.dedent(FAKE_HOST), encoding='utf-8')
    monkeypatch.setattr(manager, 'HOST_PATH', script)
    h = manager._Host('main')
    yield h
    h.stop()


# --- the host process --------------------------------------------------------------------------------------------------

def test_a_host_answers_its_own_request_and_skips_chatter_and_late_answers(host):
    assert host.call('metal', 'noisy', {'doc': 1}) == {'engine': 'metal', 'args': {'doc': 1}}
    assert host.call('metal', 'noisy') == {'engine': 'metal', 'args': {}}  # no args: an empty object


def test_the_same_process_serves_one_call_after_another(host):
    first = host.call('metal', 'pid')
    assert host.call('metal', 'pid') == first


def test_an_engine_error_becomes_a_layout_error_with_its_message(host):
    with pytest.raises(LayoutError, match='ValueError: no such cell'):
        host.call('metal', 'fail')
    with pytest.raises(LayoutError, match='^Engine error$'):
        host.call('metal', 'fail_quietly')
    assert isinstance(host.call('metal', 'pid'), int)  # the process is still there


def test_a_host_that_does_not_answer_in_time_is_restarted(host):
    before = host.call('gdsfactory', 'pid')
    with pytest.raises(LayoutError, match=r'^gdsfactory did not answer within 1 s and was restarted\.$'):
        host.call('gdsfactory', 'hang', timeout=1)
    assert host._proc is None  # killed
    assert host.call('gdsfactory', 'pid') != before  # a new process


def test_a_host_that_exits_is_reported_and_started_again_next_time(host):
    before = host.call('metal', 'pid')
    with pytest.raises(LayoutError, match='exited unexpectedly'):
        host.call('metal', 'die', timeout=30)
    assert host.call('metal', 'pid') != before


def test_main_hosts_use_this_python_and_layout_hosts_the_layout_environment(monkeypatch):
    assert manager._Host('main')._python() == sys.executable
    assert manager._Host('main_aux')._python() == sys.executable
    monkeypatch.setattr(manager.script_kind, 'interpreter_for', lambda kind: ('/env/python', None))
    assert manager._Host('layout_aux')._python() == '/env/python'
    monkeypatch.setattr(manager.script_kind, 'interpreter_for', lambda kind: (None, 'the layout environment is not set up'))
    with pytest.raises(EngineUnavailable, match='not set up'):
        manager._Host('layout')._python()


def test_stopping_a_host_that_never_started_is_harmless():
    manager._Host('main').stop()


# --- what is asked of the engines --------------------------------------------------------------------------------------

class Calls:
    """Stands in for manager._call: records the calls and answers from a table (a callable or a value per op)."""

    def __init__(self, answers):
        self.answers, self.log = answers, []

    def __call__(self, tool, op, args=None, timeout=None):
        self.log.append((tool, op, args))
        answer = self.answers.get(op)
        if isinstance(answer, Exception):
            raise answer
        return answer(tool, args) if callable(answer) else answer


AVAILABLE = {'available': True, 'version': 'x 1', 'note': None}


@pytest.fixture
def engine(monkeypatch):
    def install(**answers):
        answers.setdefault('status', lambda tool, args: AVAILABLE)
        calls = Calls(answers)
        monkeypatch.setattr(manager, '_call', calls)
        manager._cache.clear()
        manager._SENSITIVITY_CACHE.clear()
        return calls

    yield install
    manager._cache.clear()
    manager._SENSITIVITY_CACHE.clear()


def test_an_unknown_tool_is_refused_before_any_process_is_asked():
    with pytest.raises(LayoutError, match="Unknown tool 'klayout'"):
        manager._call('klayout', 'build')


def test_the_status_is_asked_once_and_an_engine_that_fails_is_unavailable(engine):
    calls = engine(status=lambda tool, args: AVAILABLE if tool == 'metal' else (_ for _ in ()).throw(LayoutError('no env')))
    out = manager.status()
    assert list(out) == list(manager.ENGINE_HOST)
    assert out['metal'] == {'label': 'Qiskit Metal', **AVAILABLE}
    assert out['gdswell'] == {'label': 'gdswell', 'available': False, 'version': None, 'note': 'no env'}
    asked = len(calls.log)
    assert manager.status() is out and len(calls.log) == asked  # cached
    manager.status(refresh=True)
    assert len(calls.log) == 2 * asked


def test_an_unavailable_tool_is_refused_with_its_reason(engine):
    engine(status=lambda tool, args: {'available': False, 'version': None, 'note': 'gdswell not importable'})
    with pytest.raises(EngineUnavailable, match='^gdswell is not available: gdswell not importable$'):
        manager.library('gdswell')
    with pytest.raises(LayoutError, match="Unknown tool 'nope'"):
        manager._require('nope')


def test_libraries_that_read_user_files_are_asked_each_time_others_once(engine):
    calls = engine(library=lambda tool, args: [{'name': f'{tool}-cell'}])
    assert manager.library('metal') == [{'name': 'metal-cell'}]
    manager.library('metal')
    manager.library('devicelayout')
    manager.library('devicelayout')
    asked = [t for t, op, _a in calls.log if op == 'library']
    assert asked == ['metal', 'metal', 'devicelayout']


def test_route_options_are_asked_once_per_tool(engine):
    calls = engine(route_params=[{'name': 'radius'}])
    assert manager.route_params('gdswell') == [{'name': 'radius'}]
    manager.route_params('gdswell')
    assert sum(1 for _t, op, _a in calls.log if op == 'route_params') == 1


def test_library_warnings_are_empty_when_the_engine_cannot_be_asked(engine):
    engine(library_warnings=LayoutError('down'))
    assert manager.library_warnings('metal') == []
    engine(library_warnings=['broken.py: SyntaxError'])
    assert manager.library_warnings('metal') == ['broken.py: SyntaxError']


def built_result(tool, args):
    names = [i['id'] for i in args['doc']['instances']]
    return {'ok': True, 'design': {'chips': [{'name': 'main', 'bounds': [-1, -1, 1, 1]}], 'shapes': [
        {'component': n, 'layer': 1, 'polygons': []} for n in names], 'components': [{'name': n} for n in names],
        'ground': [], 'layers': [1]},
            'instances': {n: {'x': 0, 'y': 0} for n in names}, 'errors': {}, 'connections': [], 'script': '# script\n'}


def test_a_build_validates_the_document_first(engine):
    engine(build=built_result)
    with pytest.raises(LayoutDocError):
        manager.build({'tool': 'metal', 'instances': [{'id': 'class', 'component': 'x'}]})


def test_a_build_adds_the_flux_holes_as_a_hidden_component_and_takes_it_out_of_the_result(engine):
    calls = engine(build=built_result)
    doc = {'tool': 'metal', 'instances': [{'id': 'Q1', 'component': 'TransmonPocket'}],
           'flux_holes': [{'id': 'F1', 'x': 0.5, 'y': 0.5, 'size': 0.006, 'shape': 'square'}]}
    out = manager.build(doc)
    sent = calls.log[-1][2]['doc']
    assert [i['id'] for i in sent['instances']] == ['Q1', 'qudes_flux_holes'] and 'flux_holes' not in sent
    assert list(out['instances']) == ['Q1']  # the hidden component is not something the user placed
    assert [c['name'] for c in out['design']['components']] == ['Q1']
    assert next(s for s in out['design']['shapes'] if s['component'] == 'qudes_flux_holes')['flux_holes'] is True
    assert out['terminations'] == [] and 'notes' not in out


def test_devicelayout_builds_say_that_the_flux_holes_are_left_out(engine):
    calls = engine(build=built_result)
    doc = {'tool': 'devicelayout', 'instances': [{'id': 'Q1', 'component': 'x'}],
           'flux_holes': [{'id': 'F1', 'x': 0.5, 'y': 0.5, 'size': 0.006, 'shape': 'square'},
                          {'id': 'F2', 'x': 0.6, 'y': 0.5, 'size': 0.006, 'shape': 'round'}]}
    out = manager.build(doc)
    assert [i['id'] for i in calls.log[-1][2]['doc']['instances']] == ['Q1']
    assert out['notes'] == ['2 flux holes are not built: DeviceLayout.jl has no component to cut them from the ground']


STACK = [{'id': 'bottom', 'size_x': 4, 'size_y': 3, 'thickness': 0.5},
         {'id': 'top', 'size_x': 2, 'size_y': 2, 'thickness': 0.45, 'flipped': True, 'gap': 0.012}]


def stacked_doc():
    return {'tool': 'metal', 'stack': STACK,
            'instances': [{'id': 'Q1', 'component': 'TransmonPocket', 'chip': 'bottom'},
                          {'id': 'R1', 'component': 'Rectangle', 'chip': 'top'}]}


def test_a_stack_is_built_chip_by_chip_and_merged(engine):
    calls = engine(build=built_result)
    out = manager.build(stacked_doc())
    sent = [a['doc'] for _t, op, a in calls.log if op == 'build']
    assert [d['chip'] for d in sent] == [{'size_x': 4.0, 'size_y': 3.0}, {'size_x': 2.0, 'size_y': 2.0}]
    # each chip alone, with its ground plane made by the hidden component
    assert [[i['id'] for i in d['instances']] for d in sent] == [['Q1', 'qudes_flux_holes'], ['R1', 'qudes_flux_holes']]
    assert out['instances'] == {'Q1': {'x': 0, 'y': 0, 'chip': 'bottom'}, 'R1': {'x': 0, 'y': 0, 'chip': 'top'}}
    assert [c['name'] for c in out['design']['chips']] == ['bottom', 'top']


def test_the_script_of_a_single_chip_and_the_scripts_of_a_stack(engine):
    engine(script=lambda tool, args: f"# {'+'.join(i['id'] for i in args['doc']['instances'])}\n")
    single = {'tool': 'metal', 'instances': [{'id': 'Q1', 'component': 'TransmonPocket'}]}
    assert manager.script(single) == '# Q1\n'
    with pytest.raises(LayoutError, match='one script for each chip'):
        manager.script(stacked_doc())
    assert manager.chip_scripts(stacked_doc()) == {'bottom': '# Q1+qudes_flux_holes\n', 'top': '# R1+qudes_flux_holes\n'}
    with pytest.raises(LayoutError, match='single chip'):
        manager.chip_scripts(single)


def test_a_script_with_terminations_builds_the_design_once_to_place_them(engine, monkeypatch):
    calls = engine(script='# base\n', build=built_result)
    seen = {}
    monkeypatch.setattr(manager.terminations, 'compute', lambda doc, built: seen.update(built=built) or {'patches': ['P']})
    monkeypatch.setattr(manager.terminations, 'inject', lambda tool, text, patches: f'{text}# patched {patches}\n')
    doc = {'tool': 'gdsfactory', 'instances': [{'id': 'S1', 'component': 'straight'}],
           'terminations': [{'instance': 'S1', 'hint': [0.1, 0]}]}
    assert manager.script(doc) == "# base\n# patched ['P']\n"
    assert [op for _t, op, _a in calls.log if op in ('script', 'build')] == ['script', 'build']
    assert list(seen['built']['instances']) == ['S1']
    calls.log.clear()
    assert manager.script({**doc, 'tool': 'devicelayout'}) == '# base\n'  # DeviceLayout scripts take no patches
    assert [op for _t, op, _a in calls.log if op == 'build'] == []


def test_drag_handles_are_measured_once_per_component_parameters_and_pose(engine):
    calls = engine(sensitivity=lambda tool, args: {'handles': [args['instance_id']]})
    doc = {'tool': 'metal', 'instances': [{'id': 'Q1', 'component': 'TransmonPocket', 'params': {'pad_gap': '30um'}},
                                          {'id': 'Q2', 'component': 'TransmonPocket', 'params': {'pad_gap': '30um'}}]}
    assert manager.sensitivity(doc, 'Q1') == {'handles': ['Q1'], 'instance': 'Q1'}
    # the same component, parameters and pose (Q2 is a copy of Q1 where Q1 is): the measurement is reused, named for Q2
    assert manager.sensitivity(doc, 'Q2') == {'handles': ['Q1'], 'instance': 'Q2'}
    assert sum(1 for _t, op, _a in calls.log if op == 'sensitivity') == 1
    manager.sensitivity(doc, 'Q1', pose={'x': 1, 'y': 0, 'rotation': 0, 'mirror': False})  # moved by a snap: measured again
    assert sum(1 for _t, op, _a in calls.log if op == 'sensitivity') == 2
    with pytest.raises(LayoutError, match='No component Q9 in the design'):
        manager.sensitivity(doc, 'Q9')


def test_the_drag_handle_memory_is_emptied_when_it_grows_past_200(engine):
    engine(sensitivity={'handles': []})
    manager._SENSITIVITY_CACHE.update({f'k{i}': {} for i in range(201)})
    manager.sensitivity({'tool': 'metal', 'instances': [{'id': 'Q1', 'component': 'X'}]}, 'Q1')
    assert len(manager._SENSITIVITY_CACHE) == 1


def test_ruler_parameters_pass_the_points_and_only_a_real_axis(engine):
    calls = engine(ruler_params=lambda tool, args: {'params': ['pad_gap']})
    doc = {'tool': 'metal', 'instances': [{'id': 'Q1', 'component': 'X'}]}
    assert manager.ruler_params(doc, 'Q1', [[0, 0], [1, 0]], axis='x') == {'params': ['pad_gap'], 'instance': 'Q1'}
    assert calls.log[-1][2]['axis'] == 'x' and calls.log[-1][2]['points'] == [[0, 0], [1, 0]]
    manager.ruler_params(doc, 'Q1', [[0, 0], [1, 0]], axis='z')
    assert 'axis' not in calls.log[-1][2]
    with pytest.raises(LayoutError, match='No component Q2'):
        manager.ruler_params(doc, 'Q2', [[0, 0], [1, 0]])
    # a route's own lengths, with where the build put the components
    routed = {'tool': 'metal', 'instances': [{'id': 'Q1', 'component': 'X'}, {'id': 'Q3', 'component': 'X'}],
              'connections': [{'id': 'r1', 'kind': 'route', 'a': {'instance': 'Q1', 'port': 'a'}, 'b': {'instance': 'Q3', 'port': 'b'}}]}
    manager.ruler_params(routed, 'r1_route', [[0, 0], [1, 0]], poses={'Q1': {'x': 1}})
    assert calls.log[-1][2]['instance_id'] == 'r1_route' and calls.log[-1][2]['poses'] == {'Q1': {'x': 1}}
