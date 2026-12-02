"""services/site_config.py - the site's HPC settings kept out of the code.

Lookup order (first existing file wins):
  1. $ANSYS_SIM_SITE_CONFIG
  2. <ROOT>/config/site.json          (git-ignored, per checkout)
  3. <user_data>/settings/site.json (put there by hand, for installed copies)
  4. <ROOT>/config/site.example.json  (committed placeholders)

Every test that reads files points ROOT and user_data at tmp dirs, so the real
config/site.json of this checkout is never read or written, except the one test that
reads the committed example (it only reads it).
"""
from __future__ import annotations

import json

import pytest

from backend.services import site_config


@pytest.fixture
def places(tmp_path, monkeypatch):
    """ROOT and user_data in tmp; no env override. Returns a writer: put(which, data)
    with which in env/root/home (user_data's settings)/example."""
    root, home = tmp_path / 'app', tmp_path / 'home'
    (root / 'config').mkdir(parents=True)
    home.mkdir()
    monkeypatch.setattr(site_config, 'ROOT', root)
    monkeypatch.setenv('QUDES_DATA_DIR', str(home))
    monkeypatch.delenv('ANSYS_SIM_SITE_CONFIG', raising=False)
    paths = {'env': tmp_path / 'env_site.json', 'root': root / 'config' / 'site.json',
             'home': home / 'settings' / 'site.json', 'example': root / 'config' / 'site.example.json'}

    def put(which, data):
        p = paths[which]
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(data if isinstance(data, str) else json.dumps(data), encoding='utf-8')
        if which == 'env':
            monkeypatch.setenv('ANSYS_SIM_SITE_CONFIG', str(p))
        return p

    put.paths = paths
    return put


def _host(put, which):
    put(which, {'hpc': {'host': f'{which}.example'}})


def test_lookup_order(places):
    """env beats config/site.json beats user_data beats the example -
    removing the winner each time reveals the next one; _source says
    which file was used."""
    for which in ('example', 'home', 'root', 'env'):
        _host(places, which)
    for which in ('env', 'root', 'home', 'example'):
        h = site_config.hpc()
        assert h['host'] == f'{which}.example' and h['source'] == str(places.paths[which])
        places.paths[which].unlink()
    assert site_config.load() == {'_source': None}


def test_env_pointing_to_a_missing_file_falls_through(places, monkeypatch):
    """A stale $ANSYS_SIM_SITE_CONFIG path is skipped, not an error."""
    monkeypatch.setenv('ANSYS_SIM_SITE_CONFIG', str(places.paths['env']))
    _host(places, 'root')
    assert site_config.hpc()['host'] == 'root.example'


def test_candidates_without_env(places):
    """_candidates lists the three fixed places when no env var is set."""
    assert site_config._candidates() == [places.paths['root'], places.paths['home'], places.paths['example']]


def test_malformed_json_is_a_clear_error(places):
    """A broken file is not skipped silently (the user would wonder why
    their host isn't used): ValueError naming the file."""
    p = places('root', '{"hpc": {"host": ')
    _host(places, 'example')
    with pytest.raises(ValueError, match='Could not read .*site.json'):
        site_config.load()
    assert str(p) in str(pytest.raises(ValueError, site_config.hpc).value)


def test_load_returns_the_whole_file_plus_source(places):
    """load() keeps unrelated top-level keys (other features' settings)."""
    p = places('root', {'hpc': {}, 'other': {'x': 1}})
    assert site_config.load() == {'hpc': {}, 'other': {'x': 1}, '_source': str(p)}


def test_defaults_without_any_file(places):
    """No config at all: empty name and host, port 22, no storage/partitions, subfolder aedt_runs, no resources card,
    both job kinds, no other clusters, source None."""
    assert site_config.hpc() == {'name': '', 'host': '', 'port': 22, 'storage': [], 'default_subfolder': 'aedt_runs',
                                 'partitions': [], 'default_partition': '', 'default_setup': '', 'resources': None,
                                 'palace': {'default_setup': '', 'palace_cmd': '', 'default_subfolder': 'palace_runs'},
                                 'jobs': ['aedt', 'palace'],
                                 'probe_roots': {'scratch': ['/scratch*'], 'project': ['/project*']},
                                 'source': None, 'host_keys': [], 'clusters': []}


def test_probe_roots_are_the_sites_or_the_usual_ones(places):
    """probe_roots: a string or a list per kind; a kind not given keeps the usual root; a second cluster shares them."""
    places('root', {'hpc': {'probe_roots': {'scratch': '/fast', 'project': ['/groups', ' ']},
                            'clusters': [{'host': 'h2'}]}})
    assert site_config.hpc()['probe_roots'] == {'scratch': ['/fast'], 'project': ['/groups']}
    assert site_config.hpc('h2')['probe_roots'] == {'scratch': ['/fast'], 'project': ['/groups']}
    places('root', {'hpc': {'probe_roots': {'project': '/groups'}}})
    assert site_config.hpc()['probe_roots'] == {'scratch': ['/scratch*'], 'project': ['/groups']}


def test_palace_block_is_normalized(places):
    """hpc.palace: setup lines (list or string), the palace command and the remote subfolder."""
    places('root', {'hpc': {'palace': {'default_setup': ['module load py', 'source v/bin/activate'],
                                       'palace_cmd': 'apptainer exec p.sif palace', 'default_subfolder': 'pal'}}})
    assert site_config.hpc()['palace'] == {'default_setup': 'module load py\nsource v/bin/activate',
                                           'palace_cmd': 'apptainer exec p.sif palace', 'default_subfolder': 'pal'}
    places('root', {'hpc': {'palace': 'nonsense'}})
    assert site_config.hpc()['palace']['default_subfolder'] == 'palace_runs'


def test_port_and_types_are_normalized(places):
    """Port may be a string; host/subfolder are stringified; port 0/None
    falls back to 22."""
    places('root', {'hpc': {'host': 'h', 'port': '2222', 'default_subfolder': 'runs'}})
    h = site_config.hpc()
    assert (h['port'], h['default_subfolder']) == (2222, 'runs')
    places('root', {'hpc': {'port': None}})
    assert site_config.hpc()['port'] == 22


def test_storage_entries(places):
    """Storage: strings become {name}; entries without a name are dropped;
    'path' kept only when non-empty."""
    places('root', {'hpc': {'storage': ['home', {'name': 'p', 'path': '/p/{user}'}, {'name': 'q', 'path': ''},
                                        {'path': '/nameless'}, {'name': ''}]}})
    assert site_config.hpc()['storage'] == [{'name': 'home'}, {'name': 'p', 'path': '/p/{user}'}, {'name': 'q'}]


def test_partitions_and_default_partition_fallback(places):
    """Partitions: strings allowed, nameless dropped, purpose defaults to
    ''. default_partition must be one of them, else the first one."""
    places('root', {'hpc': {'partitions': ['main', {'name': 'gpu', 'purpose': 'GPUs'}, {'purpose': 'x'}],
                            'default_partition': 'gpu'}})
    h = site_config.hpc()
    assert h['partitions'] == [{'name': 'main', 'purpose': ''}, {'name': 'gpu', 'purpose': 'GPUs'}]
    assert h['default_partition'] == 'gpu'
    places('root', {'hpc': {'partitions': ['main', 'gpu'], 'default_partition': 'nope'}})
    assert site_config.hpc()['default_partition'] == 'main'
    places('root', {'hpc': {'partitions': ['main', 'gpu']}})
    assert site_config.hpc()['default_partition'] == 'main'
    places('root', {'hpc': {'default_partition': 'gpu'}})
    assert site_config.hpc()['default_partition'] == ''


def test_resources_card_normalization():
    """The reference card: a partitions marker table, data tables with
    their columns/rows, rows that aren't lists dropped, tables without
    columns or rows dropped, partition_column kept only if it indexes a
    column; defaults for title/source/updated/summary."""
    r = site_config._resources({
        'tables': [
            {'partitions': True},
            {'title': 'Nodes', 'columns': ['Partition', 'CPUs', 3], 'rows': [['main', 64, None], 'bad', ['gpu', 32]],
             'note': 'n', 'partition_column': 0},
            {'title': 'Oob', 'columns': ['a'], 'rows': [['x']], 'partition_column': 5},
            {'title': 'Str', 'columns': ['a'], 'rows': [['x']], 'partition_column': '0'},
            {'title': 'No rows', 'columns': ['a'], 'rows': []},
            {'title': 'No cols', 'rows': [['x']]},
            {'title': 'Only bad rows', 'columns': ['a'], 'rows': ['x', 1]},
        ]})
    assert r['title'] == 'Cluster resources' and (r['source'], r['updated'], r['summary']) == ('', '', '')
    assert r['tables'] == [
        {'title': 'Partitions', 'partitions': True},
        {'title': 'Nodes', 'columns': ['Partition', 'CPUs', '3'], 'rows': [['main', 64, None], ['gpu', 32]],
         'note': 'n', 'partition_column': 0},
        {'title': 'Oob', 'columns': ['a'], 'rows': [['x']], 'note': '', 'partition_column': None},
        {'title': 'Str', 'columns': ['a'], 'rows': [['x']], 'note': '', 'partition_column': None},
    ]


def test_resources_card_header_fields_and_non_dict():
    """Header strings are passed through; anything but a dict -> None
    (the page then shows no card)."""
    r = site_config._resources({'title': 'T', 'source': 'wiki', 'updated': '2026-01', 'summary': 's'})
    assert (r['title'], r['source'], r['updated'], r['summary'], r['tables']) == ('T', 'wiki', '2026-01', 's', [])
    for bad in (None, [], 'card', 3):
        assert site_config._resources(bad) is None


def test_resources_reach_hpc(places):
    """hpc() includes the normalized card."""
    places('root', {'hpc': {'resources': {'tables': [{'partitions': True, 'title': 'Queues'}]}}})
    assert site_config.hpc()['resources']['tables'] == [{'title': 'Queues', 'partitions': True}]


def test_non_dict_table_entry_is_skipped():
    """A table entry that isn't an object should be ignored, like a row
    that isn't a list."""
    r = site_config._resources({'tables': ['oops', {'partitions': True}]})
    assert r['tables'] == [{'title': 'Partitions', 'partitions': True}]


def test_committed_example_is_valid_and_placeholder_only(monkeypatch):
    """The committed example parses and yields a usable config (it is the
    last fallback of a fresh checkout)."""
    ex = site_config.ROOT / 'config' / 'site.example.json'
    if not ex.is_file():
        pytest.skip('no site.example.json in this checkout')
    data = json.loads(ex.read_text(encoding='utf-8'))
    assert isinstance(data.get('hpc', {}), dict)
    hosts = [data['hpc']['host'], *(c['host'] for c in data['hpc'].get('clusters', []))]
    assert hosts and all(h.endswith('.example.edu') for h in hosts)
    assert data['reports']['repo'] == 'owner/name'

    def strings(node, key=''):
        if isinstance(node, dict):
            for k, v in node.items():
                yield from strings(v, k)
        elif isinstance(node, list):
            for v in node:
                yield from strings(v, key)
        elif isinstance(node, str) and key != '_comment':
            yield node

    paths = [s for s in strings(data) if s.startswith('/') or ':\\' in s or '~' in s]
    assert all(s.startswith('/shared/') for s in paths)  # no folder of a real machine
    monkeypatch.setenv('ANSYS_SIM_SITE_CONFIG', str(ex))
    cluster = site_config.hpc()
    assert cluster['host'].endswith('.example.edu') and cluster['partitions']
    assert site_config.palace_local()['palace'] == 'palace'  # blank in the example: palace on the PATH


def test_default_setup_is_a_string_or_a_list_of_lines(places):
    """hpc.default_setup pre-fills the HPC page's Setup commands: a string is
    kept, a list becomes one line per item; surrounding blank lines are dropped;
    anything missing is ''."""
    places('root', {'hpc': {'default_setup': ['module purge', 'module load ansysedt/25.2']}})
    assert site_config.hpc()['default_setup'] == 'module purge\nmodule load ansysedt/25.2'
    places('root', {'hpc': {'default_setup': '\nmodule load x\n'}})
    assert site_config.hpc()['default_setup'] == 'module load x'
    places('root', {'hpc': {}})
    assert site_config.hpc()['default_setup'] == ''
