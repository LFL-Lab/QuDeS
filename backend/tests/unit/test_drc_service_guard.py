"""backend/drc_service.py: only the app on this computer reaches the DRC service; a web page cannot read the rule
sets or send it layouts (another site's Origin, or a name rebound to 127.0.0.1)."""
from fastapi.testclient import TestClient

from backend import drc_service


def test_the_app_reaches_it_and_web_pages_do_not(monkeypatch):
    monkeypatch.delenv('QUDES_LAN', raising=False)
    c = TestClient(drc_service.app)
    assert c.get('/health').status_code == 200  # the app's client: no Origin, a local Host
    assert c.get('/rulesets', headers={'Origin': 'https://evil.example'}).status_code == 403
    assert c.post('/check/gds', headers={'Origin': 'https://evil.example', 'Content-Type': 'text/plain'},
                  content='{"gds": "", "cell": "TOP"}').status_code == 403
    assert c.get('/rulesets', headers={'Host': 'rebound.example:8781'}).status_code == 403
    assert c.post('/unlock', headers={'X-Forwarded-For': '10.0.0.9'}, json={'passphrase': 'x'}).status_code == 403
