"""/api/gds-import/* - the conversion job's life (api/gdsimport.py), with the conversion itself replaced by a stand-in.

POST /convert {path, tool, ...} checks the tool (Qiskit Metal, gdswell or gdsfactory, else 400), starts a job in a
thread and answers {job}. The job runs pipeline.Conversion(...).run() with the request's options and its progress
callback, then (save=true) writes the design files. Its status ends as:

    done       result = the conversion's result (+ 'files' when saved), progress 'Done' 1.0
    ``cancelled``  POST /jobs/{id}/cancel was called (the conversion stops at its next progress report)
    error      with the message and a code: 400 a bad file / request (GdsImportError, LayoutDocError, ValueError),
               409 the engine is not available, 502 the engine failed or a file could not be written, 500 anything else

GET /jobs/{id} shows the job (without its cancel flag) with ``elapsed`` seconds; an unknown id is 404, for cancel too.
At most MAX_JOBS are kept: the oldest finished ones make room for a new one; running ones are never dropped.

The tests run the job function (_run) directly, so no thread timing is involved.
"""
import pytest

from backend.api import gdsimport as api
from backend.services.gds_import import deconstruct, pipeline
from backend.services.layout import files, manager
from backend.services.layout.document import LayoutDocError


@pytest.fixture(autouse=True)
def clean_jobs(monkeypatch):
    monkeypatch.setattr(api, '_jobs', {})


class FakeConversion:
    """Records how it was made; run() reports progress and returns `result` or raises `error`."""
    made = []
    error = None
    result = {'doc': {'name': 'chip'}, 'instances': []}

    def __init__(self, path, tool, **kw):
        self.kw = {'path': path, 'tool': tool, **kw}
        FakeConversion.made.append(self.kw)

    def run(self):
        self.kw['progress']('Recognizing', 0.31234)
        if self.kw['canceled']():
            raise pipeline.ConversionCanceled('Canceled')
        if FakeConversion.error is not None:
            raise FakeConversion.error
        return dict(FakeConversion.result)


@pytest.fixture
def fake(monkeypatch):
    FakeConversion.made, FakeConversion.error = [], None
    monkeypatch.setattr(pipeline, 'Conversion', FakeConversion)
    return FakeConversion


def start(job_id='j1', **body):
    req = api.ConvertRequest(**{'path': 'chip.gds', 'tool': 'gdswell', **body})
    api._jobs[job_id] = {'id': job_id, 'status': 'running', 'cancel': False, 'started': 0.0,
                         'progress': {'text': 'Starting', 'fraction': 0.0}}
    api._run(job_id, req)
    return api._jobs[job_id]


def test_a_finished_job_has_the_result_and_the_requests_options_reached_the_conversion(fake):
    job = start(top='TOP', layers={'7/0': 'metal'}, tol_um=0.05, mode='approximate', name='chip', recenter=False, thin_um=8.0)
    assert job['status'] == 'done' and job['result'] == {'doc': {'name': 'chip'}, 'instances': []}
    assert job['progress'] == {'text': 'Done', 'fraction': 1.0} and 'finished' in job
    kw = fake.made[0]
    assert (kw['path'], kw['tool'], kw['top'], kw['tol_um'], kw['mode'], kw['name'], kw['recenter'], kw['thin_um']) == (
        'chip.gds', 'gdswell', 'TOP', 0.05, 'approximate', 'chip', False, 8.0)
    assert kw['layer_map'] == {'7/0': {'layer': 7, 'subtract': False}}  # the roles as a layer map
    assert kw['cpw_split'] is True and kw['cpw_settings'] is None  # traces are cut free unless asked not to


def test_the_cpw_split_option_and_its_tolerances_reach_the_conversion(fake):
    start(cpw_split=False, cpw_settings={'max_width_um': 15, 'min_trace_um': 100})
    kw = fake.made[0]
    assert kw['cpw_split'] is False and kw['cpw_settings'] == {'max_width_um': 15.0, 'min_trace_um': 100.0}


def test_progress_is_kept_rounded_while_running(fake, monkeypatch):
    seen = {}

    def run(self):
        self.kw['progress']('Recognizing', 0.31234)
        seen.update(api._jobs['j1']['progress'])
        return {}

    monkeypatch.setattr(FakeConversion, 'run', run)
    start()
    assert seen == {'text': 'Recognizing', 'fraction': 0.312}


def test_saving_writes_the_design_files_and_lists_them(fake, monkeypatch):
    saved = {}
    monkeypatch.setattr(manager, 'script', lambda doc: f'# script of {doc["name"]}')

    def save(doc, script, directory):
        saved.update(doc=doc, script=script, directory=directory)
        return {'script': 'x.py', 'design': 'x.design.json'}

    monkeypatch.setattr(files, 'save', save)
    job = start(save=True, directory='D:/somewhere')
    assert job['result']['files'] == {'script': 'x.py', 'design': 'x.design.json'}
    assert saved == {'doc': {'name': 'chip'}, 'script': '# script of chip', 'directory': 'D:/somewhere'}


def test_a_canceled_job_says_so(fake):
    api._jobs['j1'] = {'id': 'j1', 'status': 'running', 'cancel': True, 'started': 0.0, 'progress': {}}
    api._run('j1', api.ConvertRequest(path='chip.gds', tool='metal'))
    assert api._jobs['j1']['status'] == 'cancelled' and api._jobs['j1']['error'] == 'Canceled'


@pytest.mark.parametrize('error, code, message', [
    (deconstruct.GdsImportError('no such file'), 400, 'no such file'),
    (LayoutDocError('bad doc'), 400, 'bad doc'),
    (ValueError('bad value'), 400, 'bad value'),
    (manager.EngineUnavailable('Qiskit Metal is not installed'), 409, 'Qiskit Metal is not installed'),
    (manager.LayoutError('the engine crashed'), 502, 'the engine crashed'),
    (OSError('disk full'), 502, 'disk full'),
    (KeyError('x'), 500, "KeyError: 'x'"),
])
def test_a_failed_job_keeps_the_message_and_an_http_like_code(fake, error, code, message):
    fake.error = error
    job = start()
    assert (job['status'], job['code'], job['error']) == ('error', code, message)
    assert 'finished' in job


# --- the endpoints ----------------------------------------------------------------------------------------------------

def test_convert_refuses_other_tools(client):
    res = client.post('/api/gds-import/convert', json={'path': 'a.gds', 'tool': 'devicelayout'})
    assert res.status_code == 400 and 'Qiskit Metal, gdswell and gdsfactory' in res.json()['detail']


def test_a_job_view_hides_the_cancel_flag_and_says_how_long_it_ran(client):
    api._jobs['j1'] = {'id': 'j1', 'status': 'done', 'cancel': False, 'started': 100.0, 'finished': 112.34}
    body = client.get('/api/gds-import/jobs/j1').json()
    assert 'cancel' not in body and body['elapsed'] == 12.3 and body['status'] == 'done'


def test_cancel_sets_the_flag_of_a_job(client):
    api._jobs['j1'] = {'id': 'j1', 'status': 'running', 'cancel': False, 'started': 0.0}
    assert client.post('/api/gds-import/jobs/j1/cancel').status_code == 200
    assert api._jobs['j1']['cancel'] is True


def test_unknown_jobs_are_404(client):
    assert client.get('/api/gds-import/jobs/nope').status_code == 404
    res = client.post('/api/gds-import/jobs/nope/cancel')
    assert res.status_code == 404 and res.json()['detail'] == 'No such import job.'


def test_old_finished_jobs_make_room_and_running_ones_stay(client, monkeypatch):
    monkeypatch.setattr(api, 'MAX_JOBS', 3)
    monkeypatch.setattr(api, '_run', lambda job_id, req: None)  # the job thread does nothing
    api._jobs.update({
        'old': {'id': 'old', 'status': 'done', 'started': 0.0, 'finished': 1.0},
        'newer': {'id': 'newer', 'status': 'error', 'started': 0.0, 'finished': 5.0},
        'busy': {'id': 'busy', 'status': 'running', 'started': 0.0},
    })
    jid = client.post('/api/gds-import/convert', json={'path': 'a.gds', 'tool': 'metal'}).json()['job']
    assert sorted(api._jobs) == sorted(['newer', 'busy', jid])
    assert api._jobs[jid]['status'] == 'running' and api._jobs[jid]['progress'] == {'text': 'Starting', 'fraction': 0.0}
