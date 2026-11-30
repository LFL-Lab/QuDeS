"""The DRC service: the one process that reads the foundries' rule decks.

It runs under its own Windows account (packaging/windows/drc-service-install.ps1 sets it up: the account, a locked copy
of this code and its own Python, the vault only that account can read, and a scheduled task without a trigger, which
the Design tab's Start DRC service button runs) and listens on 127.0.0.1 only. The app (services/drc_client.py) sends it a layout and gets back the public result
(services/drc.py `public`): rule codes, severities and regions. No endpoint returns a deck or a value.

    GET  /health                                   {ok, service}
    GET  /rulesets                                 [{id, label, count, hash, library, locked, builtin}]
    POST /unlock        {passphrase}               decrypt the encrypted decks into memory (services/drc_crypt.py)
    POST /check/design  {design, ruleset}          a built Design-tab layout
    POST /check/gds     {gds (base64), cell, ruleset}   a cell of a GDS file

Run it: python -m backend.drc_service (port $QUDES_DRC_PORT, 8781). $QUDES_DRC_VAULT: the decks; $QUDES_DRC_WORK: where
the foundry check writes the GDS it checks (a folder the app can read).
"""
from __future__ import annotations

import base64
import binascii
from typing import Any

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from backend.services import drc_client, local_guard
from backend.services.drc import DrcError

app = FastAPI(title='QuDeS DRC service', docs_url=None, redoc_url=None, openapi_url=None)
# Only the app on this computer may call the service. A web page (another site, or one that rebinds its name to
# 127.0.0.1) cannot read the rule sets or send layouts to probe the rules with (services/local_guard.py).
# There is no app token: the service runs under its own account, and the app never sends its token here, because
# anything could be listening on this port before the service starts.
app.add_middleware(local_guard.LocalGuard, use_token=False)


def _guard(fn, *args):
    try:
        return fn(*args)
    except DrcError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get('/health')
def health() -> dict:
    return {'ok': True, 'service': 'qudes-drc'}


@app.get('/rulesets')
def rulesets() -> list[dict]:
    return drc_client.local_rulesets()


class DesignCheck(BaseModel):
    design: dict[str, Any]
    ruleset: str | None = None


@app.post('/check/design')
def check_design(req: DesignCheck) -> dict:
    return _guard(drc_client.local_design, req.design, req.ruleset)


class Unlock(BaseModel):
    passphrase: str


_tries = {'failed': 0, 'until': 0.0}  # wrong passphrases in a row, and when the next try is taken


@app.post('/unlock')
def unlock(req: Unlock) -> dict:
    """The user's passphrase (packaging/windows/drc-unlock.ps1, or the edit script after an edit): the encrypted decks
    are decrypted into this process's memory. Wrong ones in a row make the next tries wait (2 s each, a minute after
    five), on top of scrypt's own cost, so guessing over this endpoint is slow."""
    import time

    from backend.services import drc, drc_crypt

    now = time.monotonic()
    if now < _tries['until']:
        raise HTTPException(status_code=429, detail=f'Too many wrong passphrases: try again in {int(_tries["until"] - now) + 1} s.')
    try:
        ids = drc.unlock(req.passphrase)
    except drc_crypt.CryptError as exc:
        _tries['failed'] += 1
        _tries['until'] = time.monotonic() + (60 if _tries['failed'] >= 5 else 2)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except DrcError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    _tries.update(failed=0, until=0.0)
    return {'unlocked': ids}


class GdsCheck(BaseModel):
    gds: str
    cell: str
    ruleset: str | None = None


@app.post('/check/gds')
def check_gds(req: GdsCheck) -> dict:
    try:
        data = base64.b64decode(req.gds, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail='The layout is not base64 GDS') from exc
    return _guard(drc_client.local_gds, data, req.cell, req.ruleset)


if __name__ == '__main__':
    import uvicorn

    # by name: run as __main__ (runpy, the installer's run_service.py) pydantic could not resolve the request models
    uvicorn.run('backend.drc_service:app', host='127.0.0.1', port=drc_client.PORT, log_level='warning')
