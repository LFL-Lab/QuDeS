"""The junctions' energy participations of a solved HFSS eigenmode design, read with pyEPR (sim_worker action 'epr').

This runs in the worker process, like the results export. A non-graphical AEDT opens the project and pyEPR's
DistributedAnalysis integrates each mode's saved fields: the total electric and magnetic energy and the current across
each junction sheet. The participations p_mj, their signs s_mj, the energies U_E and U_H, each mode's frequency and Q,
and the ports' Q are written to ``<project>_results/<design>_<setup>_epr.json``. ``epr.py`` quantizes them in the web
server, so changing the Fock space or the modes needs no AEDT.

The junctions are the design's lumped RLC boundaries with an inductance: the sheet, its current line and Lj. The
Simulate page's builds draw each junction's line (JJline<i>, not part of the model). A project from elsewhere gets one
drawn on the boundary's current line. The project is not saved, so it is left as it was.
"""
from __future__ import annotations

import json
import math
import os
import sys
import time
from pathlib import Path

from backend.services import aedt_file, lom
from backend.services.quantum import sources

FORMAT = 'qudes-epr'


class EprAedtError(RuntimeError):
    """A project, design or setup the EPR read cannot use."""


def eigenmode_setups(aedt: str) -> list[dict]:
    """``[{'design', 'setup'}]`` of the project's HFSS eigenmode designs, read from the .aedt file without AEDT."""
    info = aedt_file.list_setups(aedt)
    return [{'design': d['name'], 'setup': s['name']} for d in info['designs']
            if 'eigen' in str(d.get('solution_type') or '').lower() for s in d['setups']]


def out_path(results_dir: str, design: str, setup: str) -> Path:
    """Where the participations of one design and setup are written."""
    from backend.services.results_parse import safe_name

    return Path(results_dir) / f'{safe_name(design)}_{safe_name(setup)}{sources.EPR_SUFFIX}'


MM_PER_UNIT = {'mm': 1.0, 'um': 1e-3, 'nm': 1e-6, 'cm': 10.0, 'm': 1e3, 'meter': 1e3, 'mil': 0.0254, 'in': 25.4}


def _coord(value, units: str) -> float:
    """A coordinate as AEDT gives it, converted to model units.

    AEDT gives either a bare number in model units or text with a unit, such as '0.149mm'.
    """
    try:
        return float(value)
    except (TypeError, ValueError):
        return lom.quantity(value, 'm', 'm') * 1e3 / MM_PER_UNIT.get(units, 1.0)


def _ends(line: dict) -> tuple[list, list] | None:
    """The two end points of a boundary's current line, or None.

    pyaedt writes the line as ``{'Start', 'End'}``. Read back from a saved project it is
    ``{'GeometryPosition': [{'XPosition', 'YPosition', 'ZPosition'}, ...]}``.
    """
    if line.get('Start') and line.get('End'):
        return line['Start'], line['End']
    positions = line.get('GeometryPosition') or []
    if len(positions) == 2:
        return tuple([q.get(f'{axis}Position') for axis in 'XYZ'] for q in positions)
    return None


def _sheet_name(app, obj) -> str:
    """A boundary's object name, given as a name or as the object id a saved project gives."""
    if isinstance(obj, str) and not obj.isdigit():
        return obj
    try:
        return app.modeler.objects[int(obj)].name
    except Exception:  # noqa: BLE001 - older pyaedt: ask the editor
        return app.modeler.oeditor.GetObjectNameByID(int(obj))


def _junctions(app, log) -> list[dict]:
    """The lumped RLC boundaries with an inductance.

    Returns ``[{'name', 'sheet', 'start', 'end', 'lj'}]``, with the end points in model units and Lj as AEDT's text.
    Boundaries without an inductance, a sheet or a current line are logged and left out.
    """
    units = app.modeler.model_units
    junctions = []
    for boundary in app.boundaries:
        if str(getattr(boundary, 'type', '')).replace(' ', '').lower() != 'lumpedrlc':
            continue
        props = boundary.props
        if props.get('UseInduct') is False or not props.get('Inductance'):
            log(f'  {boundary.name}: no inductance - not a junction, left out')
            continue
        objects = props.get('Objects') or []
        ends = _ends(props.get('CurrentLine') or {})
        if not objects or not ends:
            log(f'  {boundary.name}: no sheet or current line - left out')
            continue
        junctions.append({'name': boundary.name, 'sheet': _sheet_name(app, objects[0]),
                          'start': [_coord(v, units) for v in ends[0]], 'end': [_coord(v, units) for v in ends[1]],
                          'lj': props['Inductance']})
    return junctions


def _line_for(app, j: dict, k: int, log) -> str:
    """A polyline along the junction's current line: the build's own JJline with the same end points, or a new one.

    A new line is drawn as a non-model object, so it does not change the solve.
    """
    def near(a, b):
        return all(abs(x - y) < 1e-6 * max(1.0, abs(y)) for x, y in zip(a, b))

    for name in app.modeler.object_names:
        if not name.lower().startswith('jjline'):
            continue
        try:
            points = [v.position for v in app.modeler[name].vertices]
        except Exception:  # noqa: BLE001
            continue
        if len(points) != 2:
            continue
        same_direction = near(points[0], j['start']) and near(points[1], j['end'])
        reversed_direction = near(points[1], j['start']) and near(points[0], j['end'])
        if same_direction or reversed_direction:
            return name
    line = app.modeler.create_polyline([j['start'], j['end']], name=f'qudes_eprline{k}')
    line.model = False
    log(f'  drew a current line for {j["name"]} ({line.name})')
    return line.name


def _num(v) -> float | None:
    """The real part of a pyEPR value as a float, or None when it is not a finite number."""
    try:
        x = float(complex(v).real)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


def _free_port() -> int:
    """A TCP port on localhost that is free right now."""
    import socket

    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def _check_job(aedt: Path, design, setup) -> None:
    """Refuse a missing, locked or unpicked project before AEDT is started."""
    if not aedt.is_file():
        raise EprAedtError(f'Project not found: {aedt}')
    if Path(f'{aedt}.lock').exists():
        raise EprAedtError(
            f'{aedt.name} is locked ({aedt.name}.lock exists): it is open in AEDT - close it there first. If no AEDT '
            'has it open (e.g. AEDT crashed), delete the .lock file next to the project and retry.')
    if not design or not setup:
        raise EprAedtError('Pick the eigenmode design and setup.')


def _tolerant_console() -> None:
    """Let the console streams replace characters they cannot encode.

    pyEPR prints characters such as 'ℰ', and a cp1252 console must not stop it.
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors='replace')
        except (AttributeError, ValueError):
            pass


def _junction_inductances(app, juncs: list[dict], log) -> dict[str, float]:
    """Each junction's Lj in H, finding or drawing its current line on the way (stored in ``j['line']``)."""
    lj = {}
    for k, junction in enumerate(juncs, 1):
        junction['line'] = _line_for(app, junction, k, log)
        text = str(junction['lj']).strip()
        # The build's Lj is a design variable (Lj1, ...) whose value is wanted. A literal is the value itself.
        value = app[text] if text in app.variable_manager.variable_names else text
        lj[junction['name']] = lom.quantity(value, 'H', 'n')
        log(f"  junction {junction['name']}: sheet {junction['sheet']}, line {junction['line']}, "
            f"Lj {lj[junction['name']] * 1e9:.4g} nH")
    return lj


def _result_tables(res, names: list[str]) -> tuple[list, list, list, list]:
    """The modes, participations, signs and field energies of one pyEPR variation's results, per mode."""
    pm, sm, sols = res['Pm'], res['Sm'], res['sols']
    freqs = list(res['freqs_hfss_GHz'])
    qs = list(res['Qs']) if res.get('Qs') is not None else [None] * len(freqs)
    qc = res.get('Qm_coupling')
    modes, p, s, energy = [], [], [], []
    for m in list(pm.index):
        mi = int(m)
        row = {'f_ghz': _num(freqs[mi]), 'q': _num(qs[mi]) if mi < len(qs) else None}
        if qc is not None and len(getattr(qc, 'columns', [])) and m in qc.index:
            row['q_coupling'] = {str(c): _num(qc.loc[m, c]) for c in qc.columns}
        modes.append(row)
        p.append([_num(pm.loc[m, n]) or 0.0 for n in names])
        # pyEPR names the sign columns 's_<junction>'
        s.append([1.0 if (_num(sm.loc[m, f's_{n}']) or 1.0) >= 0 else -1.0 for n in names])
        energy.append({'u_e': _num(sols.loc[m, 'U_E']), 'u_h': _num(sols.loc[m, 'U_H'])})
    return modes, p, s, energy


def run(job: dict, log) -> dict:
    """Read the junction participations of one HFSS eigenmode design and setup with pyEPR and save them.

    Parameters
    ----------
    job : dict
        ``paths`` as ``sim_jobs.resolve_paths`` gives them (``aedt``, ``results_dir``) and ``options``:
        ``design``, ``setup`` and ``aedt_version``.
    log : callable
        Called with each progress line.

    Returns
    -------
    dict
        ``file`` (the JSON written), ``modes`` (their count) and ``junctions`` (their names).

    Raises
    ------
    EprAedtError
        For a missing or locked project, an unpicked design or setup, a design that is not an eigenmode one, or one
        without junctions.
    """
    paths = job['paths']
    opts = job.get('options') or {}
    aedt = Path(paths['aedt'])
    design, setup = opts.get('design'), opts.get('setup')
    _check_job(aedt, design, setup)
    results_dir = Path(paths['results_dir'])
    results_dir.mkdir(parents=True, exist_ok=True)

    os.environ.setdefault('PYEPR_USE_PYAEDT', '1')
    _tolerant_console()
    import pandas as pd
    import pyEPR as epr
    from ansys.aedt.core import Desktop
    from ansys.aedt.core.generic.design_types import get_pyaedt_app
    from ansys.aedt.core.generic.settings import settings as aedt_settings

    from backend.services.ansys_build import _patch_pyepr_ureg

    _patch_pyepr_ureg()
    epr.config.root_dir = results_dir / 'pyEPR'  # pyEPR's own data file: beside the project, not in the home folder
    aedt_settings.enable_error_handler = False
    t0 = time.time()
    log(f"Starting AEDT {opts.get('aedt_version') or '(latest)'} non-graphical ...")
    # A port of its own: with other AEDTs running (batch runs, ...) pyaedt otherwise tries a port one of them holds.
    desktop = Desktop(version=opts.get('aedt_version') or None, non_graphical=True, new_desktop=True,
                      close_on_exit=True, port=_free_port())
    log(f'AEDT {desktop.aedt_version_id} ready')
    try:
        oproject = desktop.odesktop.OpenProject(str(aedt))
        if design not in list(oproject.GetTopDesignList()):
            raise EprAedtError(f'{aedt.name} has no design {design}.')
        app = get_pyaedt_app(oproject.GetName(), design, desktop)  # the existing design, as AEDT has it
        kind = str(app.odesign.GetSolutionType())
        if 'eigen' not in kind.lower():
            raise EprAedtError(f'{design} is an HFSS {kind} design, not an eigenmode one.')
        juncs = _junctions(app, log)
        if not juncs:
            raise EprAedtError(f'{design} has no junction: no lumped RLC boundary with an inductance.')
        lj = _junction_inductances(app, juncs, log)

        pinfo = epr.ProjectInfo(project_path=str(aedt.parent) + os.sep, project_name=aedt.stem, design_name=design,
                                setup_name=setup)
        for junction in juncs:
            pinfo.junctions[junction['name']] = {'Lj_variable': str(junction['lj']), 'rect': junction['sheet'],
                                                 'line': junction['line']}
        eprd = epr.DistributedAnalysis(pinfo)
        # Lj comes from the boundary (a variable's value or a literal), not from pyEPR's lookup of a design variable.
        eprd.get_junctions_L_and_C = lambda variation: (pd.Series({n: lj[n] for n in lj}, dtype='float64'),
                                                        pd.Series({n: 0.0 for n in lj}, dtype='float64'))
        log('pyEPR: integrating each mode\'s fields ...')
        eprd.do_EPR_analysis()
        variation = list(eprd.results.keys())[0]
        names = [j['name'] for j in juncs]
        modes, p, s, energy = _result_tables(eprd.results[variation], names)
        data = {
            'format': FORMAT, 'version': 1, 'project': str(aedt), 'design': design, 'setup': setup,
            'variation': str(variation), 'created_at': time.time(),
            'modes': modes, 'junctions': [{'name': n, 'lj_h': lj[n], 'cj_f': 0.0} for n in names],
            'p': p, 's': s, 'energy': energy, 'pyepr_data': str(eprd.data_filename),
        }
        out = out_path(str(results_dir), design, setup)
        out.write_text(json.dumps(data, indent=1), encoding='utf-8')
        log(f'Wrote {out} ({len(modes)} modes, {len(names)} junctions) in {time.time() - t0:.0f} s')
        return {'file': str(out), 'modes': len(modes), 'junctions': names}
    finally:
        try:
            desktop.release_desktop(close_projects=True, close_on_exit=True)
        except Exception as exc:  # noqa: BLE001
            log(f'(AEDT release: {type(exc).__name__}: {exc})')
