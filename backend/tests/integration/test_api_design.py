"""Integration tests for /api/design/* - real child-process script runs."""
from backend.services import design_loader, file_dialog


def test_load_sample_design(client, sample_script):
    res = client.post('/api/design/load', json={'path': str(sample_script)})
    assert res.status_code == 200
    body = res.json()
    assert body['ok'] is True, body['error'] + '\n' + (body['traceback'] or '') + body['log']
    assert body['warning'] is None
    assert 'script ran to the end' in body['log']

    design = body['design']
    names = {c['name'] for c in design['components']}
    assert names == {'Q1', 'Q2', 'bus', 'square'}
    # Sibling-module QComponent was importable from the script's folder.
    assert next(c for c in design['components'] if c['name'] == 'square')['class_name'] == 'MySquare'

    # Current design is remembered for page reloads.
    cur = client.get('/api/design/current')
    assert cur.status_code == 200
    assert cur.json()['script_path'] == body['script_path']


def test_current_is_null_before_any_load(client):
    res = client.get('/api/design/current')
    assert res.status_code == 200
    assert res.json() is None


def test_script_error_reports_traceback(client, script_dir):
    bad = script_dir / 'bad.py'
    bad.write_text('print("before")\nraise RuntimeError("boom in design")\n', encoding='utf-8')
    body = client.post('/api/design/load', json={'path': str(bad)}).json()
    assert body['ok'] is False
    assert 'boom in design' in body['error']
    assert 'RuntimeError' in body['traceback']
    assert 'before' in body['log']
    # A failed load doesn't replace the current design.
    assert client.get('/api/design/current').json() is None


def test_error_after_design_built_still_draws(client, script_dir):
    script = script_dir / 'late_error.py'
    script.write_text(
        'from qiskit_metal import designs, MetalGUI\n'
        'from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket\n'
        'design = designs.DesignPlanar()\n'
        "TransmonPocket(design, 'Q1')\n"
        'gui = MetalGUI(design)\n'
        'raise RuntimeError("Ansys not running")\n',
        encoding='utf-8',
    )
    body = client.post('/api/design/load', json={'path': str(script)}).json()
    assert body['ok'] is True
    assert 'Ansys not running' in body['warning']
    assert [c['name'] for c in body['design']['components']] == ['Q1']


def test_script_without_design(client, script_dir):
    script = script_dir / 'nothing.py'
    script.write_text('x = 1\n', encoding='utf-8')
    body = client.post('/api/design/load', json={'path': str(script)}).json()
    assert body['ok'] is False
    assert 'no Qiskit Metal design was found' in body['error']


def test_design_found_without_gui_call(client, script_dir):
    script = script_dir / 'no_gui.py'
    script.write_text(
        'from qiskit_metal import designs\n'
        'from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket\n'
        'design = designs.DesignPlanar()\n'
        "TransmonPocket(design, 'Q7')\n",
        encoding='utf-8',
    )
    body = client.post('/api/design/load', json={'path': str(script)}).json()
    assert body['ok'] is True
    assert [c['name'] for c in body['design']['components']] == ['Q7']


def test_load_rejects_bad_paths(client, script_dir):
    assert client.post('/api/design/load', json={'path': str(script_dir / 'missing.py')}).status_code == 400
    txt = script_dir / 'notes.txt'
    txt.write_text('hi', encoding='utf-8')
    assert client.post('/api/design/load', json={'path': str(txt)}).status_code == 400
    assert client.post('/api/design/load', json={'path': 'relative.py'}).status_code == 400


def test_pick_file_returns_dialog_result(client, monkeypatch):
    monkeypatch.setattr(file_dialog, 'pick_python_file', lambda: r'C:\designs\chip.py')
    assert client.post('/api/design/pick-file').json() == {'path': r'C:\designs\chip.py'}

    monkeypatch.setattr(file_dialog, 'pick_python_file', lambda: None)
    assert client.post('/api/design/pick-file').json() == {'path': None}


def test_current_design_survives_backend_restart(client, script_dir):
    import importlib

    script = script_dir / 'no_gui2.py'
    script.write_text(
        'from qiskit_metal import designs\n'
        'from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket\n'
        'design = designs.DesignPlanar()\n'
        "TransmonPocket(design, 'Q9')\n",
        encoding='utf-8',
    )
    assert client.post('/api/design/load', json={'path': str(script)}).json()['ok']
    # A fresh module import is what a uvicorn reload does.
    reloaded = importlib.reload(design_loader)
    assert reloaded.current()['design']['components'][0]['name'] == 'Q9'
    reloaded.clear()
    assert importlib.reload(design_loader).current() is None


def test_practice_chip_is_offered_and_loads(client):
    """The Tutorials tab opens a bundled practice chip (Q1 + a CPW feed) without a file dialog."""
    res = client.get('/api/design/sample')
    assert res.status_code == 200
    path = res.json()['path']
    assert path.endswith('practice_chip.py')

    body = client.post('/api/design/load', json={'path': path}).json()
    assert body['ok'] is True, body['error'] + '\n' + (body['traceback'] or '') + body['log']
    assert {c['name'] for c in body['design']['components']} == {'Q1', 'feed'}
