"""The engine host process (services/layout/engine_host.py): the Design tab's long-lived worker.

It reads one JSON request per stdin line - ``{"id", "engine", "op", "args"}`` - and writes one JSON answer per line:
``{"id", "ok": true, "result"}`` or ``{"id", "ok": false, "error": "<Type>: <message>", "traceback"}``. Rules:

- blank lines are ignored; a line that is not JSON, an unknown op or an engine that does not exist is answered with
  ``ok: false`` (id null when the line could not be read) and the host keeps serving - nothing an engine does may stop it;
- ``engine`` names the module ``backend.services.layout.engine_<engine>``; most ops call that module's function of the
  same name with ``args`` as keyword arguments; ``sensitivity`` / ``ruler_params`` are generic (sensitivity.py works on
  any engine's build), and ``import_match`` is the GDS import's (gds_import/host_ops.py);
- ``main`` moves ``print`` output to stderr so a library talking cannot corrupt the answers.
"""
from __future__ import annotations

import io
import json
import subprocess
import sys
import types
from pathlib import Path

import pytest

from backend.services.layout import engine_host


@pytest.fixture
def fake_engine(monkeypatch):
    mod = types.ModuleType('backend.services.layout.engine_fake')
    mod.status = lambda: {'available': True}
    mod.build = lambda doc: {'built': doc['name']}

    def library():
        raise RuntimeError('the PDK is broken')

    mod.library = library
    mod.script = lambda doc: sys.exit(2)  # even SystemExit is answered, not obeyed
    monkeypatch.setitem(sys.modules, 'backend.services.layout.engine_fake', mod)
    return mod


def serve(*requests) -> list[dict]:
    lines = [r if isinstance(r, str) else json.dumps(r) for r in requests]
    out = io.StringIO()
    engine_host.serve(io.StringIO('\n'.join(lines) + '\n'), out)
    return [json.loads(line) for line in out.getvalue().splitlines()]


def test_each_request_is_answered_on_its_own_line_with_its_id(fake_engine):
    answers = serve({'id': 1, 'engine': 'fake', 'op': 'status'}, '', '   ',
                    {'id': 2, 'engine': 'fake', 'op': 'build', 'args': {'doc': {'name': 'chip'}}})
    assert answers == [{'id': 1, 'ok': True, 'result': {'available': True}},
                       {'id': 2, 'ok': True, 'result': {'built': 'chip'}}]


def test_an_engine_failure_is_answered_with_its_type_message_and_traceback(fake_engine):
    [answer] = serve({'id': 3, 'engine': 'fake', 'op': 'library'})
    assert answer['id'] == 3 and answer['ok'] is False
    assert answer['error'] == 'RuntimeError: the PDK is broken'
    assert 'Traceback' in answer['traceback'] and 'the PDK is broken' in answer['traceback']


def test_the_host_survives_anything_and_keeps_serving(fake_engine):
    answers = serve('{not json', {'id': 4, 'engine': 'fake', 'op': 'delete_everything'},
                    {'id': 5, 'engine': 'nosuch', 'op': 'status'}, {'id': 6, 'engine': 'fake', 'op': 'script', 'args': {'doc': {}}},
                    {'id': 7, 'engine': 'fake', 'op': 'status'})
    assert answers[0]['id'] is None and answers[0]['ok'] is False and answers[0]['error'].startswith('JSONDecodeError')
    assert answers[1]['error'] == "ValueError: Unknown op 'delete_everything'"
    assert answers[2]['error'].startswith('ModuleNotFoundError') and 'engine_nosuch' in answers[2]['error']
    assert answers[3]['error'] == 'SystemExit: 2'
    assert answers[4] == {'id': 7, 'ok': True, 'result': {'available': True}}


def test_results_that_are_not_json_are_written_as_text(fake_engine):
    fake_engine.status = lambda: {'path': Path('a/b')}
    assert serve({'id': 8, 'engine': 'fake', 'op': 'status'})[0]['result'] == {'path': str(Path('a/b'))}


def test_drag_handles_and_ruler_parameters_go_through_the_generic_measuring_code(fake_engine, monkeypatch):
    from backend.services.layout import sensitivity

    seen = []
    monkeypatch.setattr(sensitivity, 'compute', lambda engine, **kw: seen.append(('compute', engine, kw)) or {'handles': 1})
    monkeypatch.setattr(sensitivity, 'ruler_params', lambda engine, **kw: seen.append(('ruler', engine, kw)) or {'params': 2})
    answers = serve({'id': 1, 'engine': 'fake', 'op': 'sensitivity', 'args': {'doc': {}, 'instance_id': 'Q1'}},
                    {'id': 2, 'engine': 'fake', 'op': 'ruler_params', 'args': {'points': [[0, 0], [1, 1]]}})
    assert [a['result'] for a in answers] == [{'handles': 1}, {'params': 2}]
    assert seen[0] == ('compute', fake_engine, {'doc': {}, 'instance_id': 'Q1'})
    assert seen[1] == ('ruler', fake_engine, {'points': [[0, 0], [1, 1]]})


def test_the_gds_import_match_gets_the_engine_and_its_name(fake_engine, monkeypatch):
    from backend.services.gds_import import host_ops

    monkeypatch.setattr(host_ops, 'import_match', lambda engine, name, **kw: {'engine': engine is fake_engine, 'name': name, **kw})
    [answer] = serve({'id': 9, 'engine': 'fake', 'op': 'import_match', 'args': {'piece': 1}})
    assert answer['result'] == {'engine': True, 'name': 'fake', 'piece': 1}


def test_every_op_the_manager_uses_is_known_to_the_host():
    assert {'status', 'library', 'library_warnings', 'route_params', 'build', 'script', 'sensitivity', 'ruler_params',
            'import_match', 'thumbnail'} == set(engine_host.OPS)


def test_the_host_process_answers_on_stdout_only(tmp_path):
    requests = '\n'.join([json.dumps({'id': 1, 'engine': 'metal', 'op': 'route_params'}),
                          json.dumps({'id': 2, 'engine': 'metal', 'op': 'nope'})]) + '\n'
    proc = subprocess.run([sys.executable, str(Path(engine_host.__file__))], input=requests, capture_output=True, text=True,
                          timeout=120, cwd=str(tmp_path))
    answers = [json.loads(line) for line in proc.stdout.splitlines()]
    assert proc.returncode == 0
    assert answers[0]['id'] == 1 and answers[0]['ok'] and answers[0]['result'][0]['name'] == 'style'
    assert answers[1] == {**answers[1], 'id': 2, 'ok': False, 'error': "ValueError: Unknown op 'nope'"}
