"""SQuADDS (services/squadds): what the panel may ask for, where the database lives and how it is downloaded.

The rules:
- a query names one of three systems (qubit + quarter-wave resonator, qubit only, resonator only) and gives exactly
  that system's targets as finite numbers - frequencies, kappa and g above 0, the anharmonicity below 0 - with 1 to 50
  designs and a supported metric; anything else is refused with a sentence saying what is wrong;
- the database and every cache of the libraries that read it (Hugging Face, matplotlib, numba, temp files) live in the
  app's data folder (user_data/squadds, moved with QUDES_SQUADDS_DIR) - never in the user's home folder; the worker
  runs with the Hugging Face libraries offline;
- downloading is a background job the user starts: it reports bytes and files as it goes, writes each file as
  <name>.part and renames it only when it is complete and looks like JSON, leaves nothing behind when canceled or
  failing, fetches only the files that are missing unless forced, and records the revision in manifest.json.
"""
from __future__ import annotations

import io
import json

import pytest

from backend.services import app_paths
from backend.services.squadds import store, systems


@pytest.fixture
def data(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SQUADDS_DIR', str(tmp_path / 'squadds'))
    return tmp_path / 'squadds'


# --- systems ------------------------------------------------------------------------------------------------------

GOOD = {'qubit_frequency_GHz': 4, 'anharmonicity_MHz': -200, 'cavity_frequency_GHz': 6.2, 'kappa_kHz': 120, 'g_MHz': 70}


def test_a_query_is_validated_and_keeps_only_its_systems_targets():
    system, targets, n, metric = systems.check_query('qubit', {**GOOD, 'extra': 'ignored'}, '3', 'Manhattan')
    assert (system, n, metric) == ('qubit', 3, 'Manhattan')
    assert targets == {'qubit_frequency_GHz': 4.0, 'anharmonicity_MHz': -200.0}


@pytest.mark.parametrize('system, targets, n, metric, match', [
    ('fluxonium9', GOOD, 5, 'Euclidean', 'Unknown system'),
    ('qubit_cavity', {**GOOD, 'g_MHz': None}, 5, 'Euclidean', 'coupling'),
    ('qubit_cavity', {**GOOD, 'kappa_kHz': 'fast'}, 5, 'Euclidean', 'linewidth'),
    ('qubit_cavity', {**GOOD, 'kappa_kHz': float('inf')}, 5, 'Euclidean', 'finite'),
    ('qubit', {**GOOD, 'anharmonicity_MHz': 200}, 5, 'Euclidean', 'negative'),
    ('cavity', {**GOOD, 'cavity_frequency_GHz': 0}, 5, 'Euclidean', 'above 0'),
    ('qubit', GOOD, 0, 'Euclidean', 'between 1 and'),
    ('qubit', GOOD, 51, 'Euclidean', 'between 1 and'),
    ('qubit', GOOD, 'many', 'Euclidean', 'whole number'),
    ('qubit', GOOD, 5, 'Custom', 'Unknown metric'),
    ('qubit', [4, -200], 5, 'Euclidean', 'object'),
])
def test_bad_queries_are_refused_with_a_reason(system, targets, n, metric, match):
    with pytest.raises(systems.QueryError, match=match):
        systems.check_query(system, targets, n, metric)


def test_describe_gives_the_panel_systems_targets_units_and_defaults():
    d = systems.describe()
    assert [s['id'] for s in d['systems']] == ['qubit_cavity', 'qubit', 'cavity']
    assert d['targets']['kappa_kHz']['unit'] == 'kHz' and d['targets']['anharmonicity_MHz']['default'] < 0
    assert d['metrics'][0] == 'Euclidean'


# --- where things live -------------------------------------------------------------------------------------------------

def test_the_database_is_in_the_apps_data_folder_by_default(monkeypatch):
    monkeypatch.delenv('QUDES_SQUADDS_DIR', raising=False)
    assert app_paths.squadds_dir() == app_paths.user_data_dir() / 'squadds'
    assert store.dataset_dir() == app_paths.user_data_dir() / 'squadds' / 'SQuADDS_DB'


def test_every_library_cache_of_the_worker_is_in_the_data_folder(data):
    env = store.child_env({'PATH': 'x', 'HF_HOME': r'C:\Users\someone\.cache\huggingface'})
    for key in ('HF_HOME', 'HF_HUB_CACHE', 'HUGGINGFACE_HUB_CACHE', 'HF_DATASETS_CACHE', 'MPLCONFIGDIR', 'NUMBA_CACHE_DIR',
                'TMP', 'TEMP', 'TMPDIR'):
        assert env[key].startswith(str(data)), key
    assert env['HF_HUB_OFFLINE'] == env['HF_DATASETS_OFFLINE'] == '1'
    assert env['PATH'] == 'x'
    assert (data / 'hf').is_dir() and (data / 'tmp').is_dir()


def test_status_lists_the_files_and_what_is_missing(data):
    st = store.status()
    assert not st['downloaded'] and st['dataset_dir'] == str(data / 'SQuADDS_DB')
    assert st['download_bytes'] == sum(f['size'] for f in store.FILES)
    assert [f['name'] for f in st['files']] == [f['name'] for f in store.FILES]
    assert st['download']['state'] == 'idle' and 'Quantum' in st['citation']


# --- download -----------------------------------------------------------------------------------------------------------

class FakeHub:
    """Serves each file as JSON, counts the requests; `fail` / `html` / `short` make one file go wrong."""

    def __init__(self, fail=None, html=None, short=None):
        self.asked = []
        self.fail, self.html, self.short = fail, html, short

    def __call__(self, url):
        name = url.rsplit('/', 1)[1]
        self.asked.append(name)
        if name == self.fail:
            raise OSError('connection reset')
        body = b'<html>rate limited</html>' if name == self.html else json.dumps([{'n': name}] * 20000).encode()
        length = len(body) + (10 if name == self.short else 0)
        return io.BytesIO(body), length, 'abc123'


def test_a_download_fetches_every_file_with_progress_and_records_the_revision(data, monkeypatch):
    monkeypatch.setenv('QUDES_SQUADDS_URL', 'https://mirror.example/db/')
    hub = FakeHub()
    d = store.Downloader(opener=hub)
    first = d.start()
    assert first['state'] == 'running' and first['files_total'] == len(store.FILES)
    d.wait(10)
    st = d.state()
    assert st['state'] == 'done' and st['files_done'] == len(store.FILES) and st['done_bytes'] > 0
    assert hub.asked == [f['name'] for f in store.FILES]
    assert store.downloaded()
    assert not list((data / 'SQuADDS_DB').glob('*.part'))
    m = store.manifest()
    assert m['revision'] == 'abc123' and m['source'] == 'https://mirror.example/db' and set(m['files']) == {f['name'] for f in store.FILES}


def test_only_missing_files_are_fetched_unless_forced(data):
    store.dataset_dir().mkdir(parents=True)
    (store.dataset_dir() / store.FILES[0]['name']).write_text('[]', encoding='utf-8')
    hub = FakeHub()
    d = store.Downloader(opener=hub)
    d.start()
    d.wait(10)
    assert hub.asked == [store.FILES[1]['name']]
    d.start(force=True)
    d.wait(10)
    assert hub.asked[1:] == [f['name'] for f in store.FILES]


@pytest.mark.parametrize('trouble, match', [('fail', 'connection reset'), ('html', 'not a JSON file'), ('short', 'got')])
def test_a_failed_file_leaves_nothing_that_looks_downloaded(data, trouble, match):
    name = store.FILES[1]['name']
    d = store.Downloader(opener=FakeHub(**{trouble: name}))
    d.start()
    d.wait(10)
    st = d.state()
    assert st['state'] == 'error' and match in st['error']
    assert not (store.dataset_dir() / name).exists()
    assert not list(store.dataset_dir().glob('*.part'))
    assert not store.downloaded()


def test_a_canceled_download_stops_and_removes_its_partial_file(data):
    d = store.Downloader(opener=FakeHub())
    d.cancel()  # nothing running: harmless
    d._state = d.initial(list(store.FILES))
    d._cancel.set()
    d._run(list(store.FILES))  # in this thread, canceled from the start
    assert d.state()['state'] == 'cancelled'
    assert not list(store.dataset_dir().glob('*'))
