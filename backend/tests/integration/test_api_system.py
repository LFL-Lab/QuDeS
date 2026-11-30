"""Integration tests for /api/health and /api/info (Home page status), plus
the app-level wiring in backend/main.py (routers, CORS)."""
import types


def test_health(client):
    res = client.get('/api/health')
    assert res.status_code == 200
    assert res.json() == {'ok': True}


def test_info_shape(client):
    res = client.get('/api/info')
    assert res.status_code == 200
    body = res.json()
    assert set(body.keys()) == {'app_version', 'python_version', 'qiskit_metal_version', 'pyaedt_version', 'lan_ip'}
    assert body['qiskit_metal_version']  # installed in this env


def test_app_version_prefers_the_installed_version_file(client, monkeypatch, tmp_path):
    from backend.api import system
    (tmp_path / 'VERSION').write_text('1.2.3+20260101.1200\n', encoding='utf-8')
    monkeypatch.setattr(system, '_ROOT', tmp_path)
    assert client.get('/api/info').json()['app_version'] == '1.2.3+20260101.1200'


def test_app_version_of_a_source_checkout_is_the_project_version_marked_dev(client):
    assert client.get('/api/info').json()['app_version'].endswith('+dev')


# --- environment probing degrades gracefully ---------------------------------

def test_info_versions_are_read_from_package_metadata(client, monkeypatch):
    """/info reports installed versions via importlib.metadata (importing
    qiskit_metal/pyaedt would add seconds to every call)."""
    from backend.api import system

    monkeypatch.setattr(system, 'version', lambda name: {'quantum-metal': '9.9', 'pyaedt': '1.2'}[name])
    body = client.get('/api/info').json()
    assert body['qiskit_metal_version'] == '9.9' and body['pyaedt_version'] == '1.2'


def test_info_missing_packages_are_null_not_an_error(client, monkeypatch):
    """A package that is not installed shows as null (the Home page hides it)."""
    from importlib.metadata import PackageNotFoundError

    from backend.api import system

    def missing(name):
        raise PackageNotFoundError(name)
    monkeypatch.setattr(system, 'version', missing)
    res = client.get('/api/info')
    assert res.status_code == 200
    assert res.json()['qiskit_metal_version'] is None and res.json()['pyaedt_version'] is None


def test_info_lan_ip_is_null_when_offline(client, monkeypatch):
    """With no network route the LAN address cannot be guessed: null, not a 500."""
    from backend.api import system

    class Offline:
        def __init__(self, *a):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def connect(self, addr):
            raise OSError('Network is unreachable')
    monkeypatch.setattr(system, 'socket', types.SimpleNamespace(socket=Offline, AF_INET=2, SOCK_DGRAM=2))
    assert client.get('/api/info').json()['lan_ip'] is None


def test_cors_allows_pages_of_this_computer_only(client, monkeypatch):
    """A page on this computer (any port) may call the API directly. A LAN page or any other site is refused (403, no
    CORS header): other devices need QUDES_LAN=1, and then only for the host the request was made to
    (services/local_guard.py)."""
    monkeypatch.delenv('QUDES_LAN', raising=False)
    for origin in ('http://localhost:5174', 'http://127.0.0.1:5173'):
        res = client.get('/api/health', headers={'Origin': origin})
        assert res.headers.get('access-control-allow-origin') == origin
    for origin in ('http://192.168.1.20:5174', 'http://10.0.0.5', 'https://evil.example.com'):
        res = client.get('/api/health', headers={'Origin': origin})
        assert res.status_code == 403 and 'access-control-allow-origin' not in res.headers


def test_all_feature_routers_are_mounted(client):
    """The app exposes system, design, sim, lom and hpc routes under /api."""
    paths = set(client.get('/openapi.json').json()['paths'])
    for prefix in ('/api/health', '/api/design/load', '/api/sim/jobs', '/api/lom/analyze', '/api/hpc'):
        assert any(p.startswith(prefix) for p in paths), prefix
