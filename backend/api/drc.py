"""DRC routes, called by the Run DRC button of the Design and GDS 4 Fab tabs.

The rules are the open QPDK decks that ship with the app (``backend/drc_decks``, checked in-process) and the foundries'
decks in the DRC vault, which only the DRC service reads (``services/drc_client.py``). The pages can run the rules but
never read or change them, and a check answers with rule codes and regions only.
"""
from __future__ import annotations

import os
import time
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services import connectivity, drc, drc_client, drc_runs, drc_service_ctl, gdsfab, ground_check
from backend.services.tracker import tracked

router = APIRouter(prefix='/api/drc', tags=['drc'])


def _guard(fn, *args, **kwargs):
    """Call a DRC function and turn its known errors into a 400."""
    try:
        return fn(*args, **kwargs)
    except (drc.DrcError, gdsfab.GdsError, drc_runs.SaveError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get('/rules')
def rules() -> dict:
    """What would be checked by default, and the state of the DRC service.

    The answer gives the default rule set's name and how many rules are on (None when no rules are defined), whether
    that set ships with the app (``builtin``), and whether the DRC service is running and holds the vault.
    """
    sets = drc_client.rulesets()
    if sets:
        name, count, builtin = sets[0]['label'], sets[0]['count'], sets[0]['builtin']
    else:
        name, count, builtin = None, None, False
    return {'name': name, 'count': count, 'builtin': builtin, **drc_client.status()}


# Every open page asks for /status every 15 s (the security banner), and Design and GDS 4 Fab every 10 s. Each answer
# asks the DRC service twice or reads and hashes the rule decks, so one answer serves everyone for a few seconds.
# Starting or stopping the service from the app forgets it at once.
STATUS_TTL_S = 4.0
_status_cache: dict = {}


@router.get('/status')
def status() -> dict:
    """The DRC engine's state for the indicator next to Run DRC, cached for STATUS_TTL_S seconds (see ``_status``)."""
    hit = _status_cache.get('v')
    if hit and time.monotonic() - hit[0] < STATUS_TTL_S:
        return hit[1]
    fresh = _status()
    _status_cache['v'] = (time.monotonic(), fresh)
    return fresh


def _status() -> dict:
    """The DRC engine's state, for the indicator next to Run DRC.

    Notes
    -----
    ``state`` is one of:

    - ``running``: the DRC service runs and has its rules unlocked.
    - ``locked``: it runs, but encrypted rules wait for the passphrase (``locked_rulesets``).
    - ``stopped``: the rules are locked for the service, which is not running (its setup did not finish, or it
      stopped).
    - ``local``: there is no service, and the app reads the vault's rules itself, not protected yet.
    - ``builtin``: there is no service and no vault deck, only the open rule sets that ship with the app. They are
      public, so nothing is unprotected.
    - ``none``: there are no rules at all (the app's own decks are missing too).

    ``alert`` means the vault's rules are not protected, and the app shows a warning on every page. Built-in rule sets
    never raise it. The environment variable ``QUDES_DRC_UNPROTECTED_OK`` turns it off where unprotected rules are
    meant, such as the e2e tests' made-up deck.

    ``outdated`` means the service runs, but its copy of the DRC code is not the app's (``drc_service_ctl.need_setup``
    says 'update'), so checks through it miss what the app's code has gained since. Stop, then Start sets it up again.

    ``start_failed`` is the text of the last Start that the service did not answer in time
    (``drc_service_ctl.start_failure``), while the service does not answer; else None.
    """
    service_status = drc_client.status()
    sets = drc_client.rulesets()
    locked = [ruleset['id'] for ruleset in sets if ruleset.get('locked')]
    if service_status['service']:
        state = 'locked' if locked else 'running'
    elif service_status['locked']:
        state = 'stopped'
    else:
        own = [ruleset for ruleset in sets if not ruleset['builtin']]
        state = 'local' if own else 'builtin' if sets else 'none'
    alert = state == 'local' and not os.environ.get('QUDES_DRC_UNPROTECTED_OK')
    need = drc_service_ctl.need_setup()
    return {'state': state, 'service': service_status['service'], 'rulesets': [ruleset['id'] for ruleset in sets],
            'locked_rulesets': locked,
            'alert': alert, 'vault': str(drc.vault_dir()) if alert else None,
            'setup': None if service_status['service'] else need,
            'outdated': bool(service_status['service']) and need == 'update',
            'start_failed': None if service_status['service'] else drc_service_ctl.start_failure()}


@router.post('/service/start')
def service_start() -> dict:
    """The Design tab's Start DRC service (``services/drc_service_ctl.py``).

    It sets the service up first when needed (a message box, then Windows asks for administrator rights), else runs
    it. Locked rules then open the passphrase window.
    """
    _status_cache.clear()
    try:
        return _guard(drc_service_ctl.start)
    finally:
        _status_cache.clear()


@router.post('/service/unlock')
def service_unlock() -> dict:
    """The Design tab's Unlock rules: opens the passphrase window when the running service's rules are locked."""
    try:
        return _guard(drc_service_ctl.unlock)
    finally:
        _status_cache.clear()


@router.post('/service/rules/{action}')
def service_rules(action: str) -> dict:
    """The DRC rules menu: edit, passphrase (change it), recover (use the recovery key) or start-over (a forgotten passphrase).

    Each opens a window that explains itself and asks for administrator rights
    (``services/drc_service_ctl.py: rules_action``).
    """
    try:
        return _guard(drc_service_ctl.rules_action, action)
    finally:
        _status_cache.clear()


@router.post('/service/stop')
def service_stop() -> dict:
    """The Design tab's Stop DRC service."""
    _status_cache.clear()
    try:
        return _guard(drc_service_ctl.stop)
    finally:
        _status_cache.clear()


@router.get('/rulesets')
def rulesets() -> list[dict]:
    """The rule sets the user can pick for a check (the first is the default)."""
    return _guard(drc_client.rulesets)


class DocCheck(BaseModel):
    doc_id: str
    cell: str
    ruleset: str | None = None


@router.post('/check/doc')
def check_doc(req: DocCheck) -> dict:
    """Check one cell of a GDS 4 Fab layout."""
    def run():
        doc = gdsfab.get(req.doc_id)
        # Selecting the cell first makes an unknown cell the page's error, not the service's.
        doc.cell(req.cell)
        found = drc_client.check_layout(doc.layout, req.cell, req.ruleset)
        # A layout's markers are in um (drc.check with scale 1), and the fix list matches by this unit.
        found.setdefault('unit', 'um')
        return found
    return _guard(run)


class DesignCheck(BaseModel):
    design: dict[str, Any]
    ruleset: str | None = None


@router.post('/check/design')
def check_design(req: DesignCheck) -> dict:
    """Check a Design-tab build against a rule set, or run Check ground or Check connectivity.

    Each check is a run of the Simulation Tracker, which records who asked, the check and what it found. The built
    layout itself is not kept. It goes in as a positional argument, and the record keeps only what names it.
    """
    shapes = req.design.get('shapes') or []
    components = {shape.get('component') for shape in shapes if shape.get('component')}
    named = {'components': len(components), 'shapes': len(shapes)}
    if req.ruleset == ground_check.GROUND_RULESET:
        # Not a deck: the ground's geometry, whatever the foundry.
        return _ground(req.design, ruleset=req.ruleset, layout=named)
    if req.ruleset == connectivity.RULESET:
        # Not a deck: the drawn conductors against the design's nets.
        return _connectivity(req.design, ruleset=req.ruleset, layout=named)
    return _rules(req.design, ruleset=req.ruleset, layout=named)


def _found(out: dict) -> dict:
    """The check's answer, with what the Tracker shows of it first: clean or not, findings by rule (codes only)."""
    # Specks at polygon resolution (Check ground's `tiny`, under 10 nm) are listed apart and are not real defects. A
    # check that finds only those is clean here, as in the fix list.
    markers = [marker for marker in out.get('markers') or [] if not marker.get('tiny')]
    by_rule: dict[str, int] = {}
    for marker in markers:
        by_rule[marker.get('rule')] = by_rule.get(marker.get('rule'), 0) + 1
    return {'clean': not markers, 'findings': len(markers), 'by_rule': by_rule, **out}


@tracked('check.drc', 'Design rule check', 'check')
def _rules(design: dict, *, ruleset: str | None, layout: dict) -> dict:
    """Run a foundry rule set on a build through the DRC service."""
    return _found(_guard(drc_client.check_design, design, ruleset))


@tracked('check.ground', 'Check ground', 'check')
def _ground(design: dict, *, ruleset: str, layout: dict) -> dict:
    """Run Check ground on a build."""
    return _found(ground_check.check_design(design))


@tracked('check.connectivity', 'Check connectivity', 'check')
def _connectivity(design: dict, *, ruleset: str, layout: dict) -> dict:
    """Run Check connectivity on a build."""
    return _found(connectivity.check_design(design))


class SaveResult(BaseModel):
    directory: str | None = None  # the saved design's folder
    name: str
    doc: dict[str, Any]  # the design as it was when checked
    design: dict[str, Any]  # the built layout the check ran on
    ruleset: str | None = None
    result: dict[str, Any]
    lyrdb: str | None = None
    folder: str | None = None  # the run /record kept of this check: filled in rather than a new folder


@router.post('/save')
def save(req: SaveResult) -> dict:
    """Keep a Design-tab result beside the design: <folder>/drc/<name>_DRC_<date>_<time>/ (services/drc_runs.py)."""
    from backend.api.system import app_version

    def run():
        try:
            return drc_runs.save(req.directory or '', req.name, req.doc, req.design, req.ruleset, req.result, req.lyrdb,
                                 app_version(), req.folder)
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f'Could not write the DRC result: {exc}') from exc
    return _guard(run)


class RecordRun(BaseModel):
    directory: str | None = None  # the saved design's folder
    name: str
    ruleset: str
    result: dict[str, Any]


@router.post('/record')
def record(req: RecordRun) -> dict:
    """Keep a Design-tab check in the design's DRC history (``drc_runs.record``).

    Returns {folder, id, fix_list}, where the fix list is that of its rule set with this run in it.
    """
    from backend.api.system import app_version

    def run():
        try:
            recorded = drc_runs.record(req.directory or '', req.name, req.ruleset, req.result, app_version())
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f'Could not write the DRC run: {exc}') from exc
        return {**recorded, 'fix_list': drc_runs.fix_list(req.directory or '', req.name, req.ruleset)}
    return _guard(run)


@router.get('/history')
def history(directory: str, name: str, ruleset: str | None = None) -> list[dict]:
    """A design's DRC runs, oldest first (drc_runs.history)."""
    return _guard(drc_runs.history, directory, name, ruleset)


@router.get('/fixlist')
def fix_list(directory: str, name: str, ruleset: str) -> dict:
    """A design's violations of a rule set followed from run to run: open, fixed, new (drc_runs.fix_list)."""
    return _guard(drc_runs.fix_list, directory, name, ruleset)


class FixListAt(BaseModel):
    directory: str | None = None
    name: str
    ruleset: str


@router.post('/fixlist/restart')
def restart_fix_list(req: FixListAt) -> dict:
    """Start a design's fix list again from its latest run of the rule set (drc_runs.restart_fix_list)."""
    def run():
        try:
            return drc_runs.restart_fix_list(req.directory or '', req.name, req.ruleset)
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f'Could not write the fix list: {exc}') from exc
    return _guard(run)


class Waive(FixListAt):
    rule: str
    bbox: list[float]  # where the finding is now (the fix list item's bbox)
    reason: str


@router.post('/fixlist/waive')
def waive(req: Waive) -> dict:
    """Waive a finding of the fix list with a reason (``drc_runs.waive``) and return the fix list.

    The request is refused when the assistant asks, because only a person waives.
    """
    def run():
        try:
            return drc_runs.waive(req.directory or '', req.name, req.ruleset, req.rule, req.bbox, req.reason)
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f'Could not write the waiver: {exc}') from exc
    return _guard(run)


class Unwaive(FixListAt):
    waiver: str


@router.post('/fixlist/unwaive')
def unwaive(req: Unwaive) -> dict:
    """Remove a waiver (drc_runs.unwaive). Returns the fix list."""
    def run():
        try:
            return drc_runs.unwaive(req.directory or '', req.name, req.ruleset, req.waiver)
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f'Could not write the waivers: {exc}') from exc
    return _guard(run)
