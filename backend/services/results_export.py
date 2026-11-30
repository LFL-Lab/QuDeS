"""Export the results of an AEDT project to plain files the web app reads.

This runs inside the worker process (sim_worker.py, action 'results'). A non-graphical AEDT opens the project, and for
every solved setup of every design it writes, under ``<project>_results/native/<design>/<setup>/``::

    summary.json         convergence and mesh statistics tables, the solver profile (tree and raw text),
                         S-parameter traces, the mesh object list
    mesh/<object>.json   one triangle mesh per object (results_parse.parse_aedtplt)

plus ``native/index.json`` listing what exists. Each piece is exported on its own, so a failure is recorded in
``summary['errors']`` and the rest still goes through. The server then only reads these files (api/results.py), with
no AEDT and no graphics.
"""
from __future__ import annotations

import json
import time
from pathlib import Path
from types import SimpleNamespace

from backend.services import results_parse as rp

NATIVE_DIR = 'native'
_MAX_TREE_NODES = 4000
_MAX_TREE_DEPTH = 10


class ExportError(RuntimeError):
    """The project cannot be exported, or AEDT failed on one piece."""


def native_dir(results_dir: str | Path) -> Path:
    """The folder of the exported files: ``<results_dir>/native``."""
    return Path(results_dir) / NATIVE_DIR


def setup_dir(results_dir: str | Path, design: str, setup: str) -> Path:
    """The folder of one setup's exported files: ``native/<design>/<setup>`` with file-safe names."""
    return native_dir(results_dir) / rp.safe_name(design) / rp.safe_name(setup)


def _read(path) -> str:
    """A text file's content, with undecodable bytes replaced."""
    return Path(path).read_text(encoding='utf-8', errors='replace')


def _first_existing(base: Path) -> Path | None:
    """`base` itself, or a sibling AEDT made from it (Q3D adds CG / RL before the extension)."""
    if base.is_file():
        return base
    found = sorted(base.parent.glob(f'{base.stem}*{base.suffix}'))
    return found[0] if found else None


# ------------------------------------------------------------------ pieces

def export_convergence(app, setup: str, folder: Path) -> dict | None:
    """The setup's convergence report, parsed (``results_parse.parse_convergence``), or None when AEDT wrote none."""
    report = folder / 'convergence.txt'
    app.export_convergence(setup, output_file=str(report))
    written = _first_existing(report)
    if not written:
        return None
    return rp.parse_convergence(_read(written))


def export_mesh_stats(app, setup: str, folder: Path) -> dict | None:
    """The setup's mesh statistics, parsed, or None when AEDT wrote none.

    Raises
    ------
    Exception
        The last error AEDT raised, when both forms of the setup name failed.
    """
    report = folder / 'meshstats.ms'
    last_error = None
    # The module wants one form of the name or the other, depending on the design type.
    for name in (setup, f'{setup} : LastAdaptive'):
        try:
            app.export_mesh_stats(name, output_file=str(report))
            if report.is_file():
                return rp.parse_mesh_stats(_read(report))
        except Exception as exc:  # noqa: BLE001
            last_error = exc
    if last_error:
        raise last_error
    return None


def _dump_node(obj, name: str, budget: list[int], depth: int = 0) -> dict:
    """An AEDT object-tree node as ``{'name', 'props': {...}, 'children': [...]}``.

    ``budget`` is a one-item list holding the nodes still allowed, shared by the whole walk. The walk stops at
    ``_MAX_TREE_DEPTH`` levels, and a property or child AEDT cannot read is left out or set to None.
    """
    budget[0] -= 1
    props = {}
    try:
        for p in obj.GetPropNames():
            try:
                props[p] = obj.GetPropValue(p)
            except Exception:  # noqa: BLE001
                props[p] = None
    except Exception:  # noqa: BLE001
        pass
    children = []
    if depth < _MAX_TREE_DEPTH:
        try:
            names = list(obj.GetChildNames())
        except Exception:  # noqa: BLE001
            names = []
        for child in names:
            if budget[0] <= 0:
                break
            try:
                children.append(_dump_node(obj.GetChildObject(child), child, budget, depth + 1))
            except Exception:  # noqa: BLE001
                continue
    return {'name': name, 'props': props, 'children': children}


def profile_tree(app, setup: str) -> list[dict]:
    """The solver profile as AEDT keeps it (Results > Solution Data > Profile).

    There is one node per solve, with its tasks as children, each carrying every property AEDT stores (real and CPU
    time, memory, info, and so on).
    """
    root = app.get_oo_object(app.odesign, 'results/profile')
    if not root:
        return []
    budget = [_MAX_TREE_NODES]
    solves = []
    for name in app.get_oo_name(app.odesign, 'results/profile') or []:
        if setup in name:
            solves.append(_dump_node(app.get_oo_object(root, name), name, budget))
    return solves


def export_profile(app, setup: str, folder: Path, errors: list) -> dict:
    """The solver profile as ``{'tree', 'raw'}``; a part that fails is recorded in ``errors`` and left empty."""
    report = folder / 'profile.prof'
    raw = ''
    try:
        app.export_profile(setup, output_file=str(report))
        if report.is_file():
            raw = _read(report)
    except Exception as exc:  # noqa: BLE001
        errors.append(f'profile file: {type(exc).__name__}: {exc}')
    tree: list[dict] = []
    try:
        tree = profile_tree(app, setup)
    except Exception as exc:  # noqa: BLE001
        errors.append(f'profile tree: {type(exc).__name__}: {exc}')
    return {'tree': tree, 'raw': raw}


def export_sparams(app, setup: str, sweeps: list[str], log) -> list[dict]:
    """The S traces of each sweep of the setup and of its last adaptive pass: ``[{'name', 'freq_ghz', 'traces'}]``."""
    expressions = app.get_traces_for_plot(category='S')
    if not expressions:
        return []
    sweep_traces = []
    for sweep in [*sweeps, 'LastAdaptive']:
        solution = app.post.get_solution_data(expressions=expressions, setup_sweep_name=f'{setup} : {sweep}')
        if not solution:
            continue
        freqs = list(solution.primary_sweep_values)
        if not freqs:
            continue
        unit = (getattr(solution, 'units_sweeps', None) or {}).get(solution.primary_sweep) or 'GHz'
        data = {expression: (list(solution.data_real(expression)), list(solution.data_imag(expression)))
                for expression in solution.expressions}
        sweep_traces.append({'name': sweep, **rp.sparam_traces(freqs, unit, data)})
        log(f'    S-parameters {sweep}: {len(freqs)} point(s), {len(data)} trace(s)')
    return sweep_traces


def _object_meta(app, name: str) -> dict:
    """An object's name, material, sheet flag and RGB color (None when AEDT gives none)."""
    obj = app.modeler[name]
    color = None
    try:
        color = [int(c) for c in obj.color][:3]
    except Exception:  # noqa: BLE001
        pass
    return {
        'name': name,
        'material': str(getattr(obj, 'material_name', '') or ''),
        'sheet': not bool(getattr(obj, 'is3d', True)),
        'color': color,
    }


def export_mesh(app, setup: str, folder: Path, log) -> dict:
    """The surface mesh of every object, one file each, so the page loads only what is shown.

    Vacuum and air objects (the air box) are exported too. The page leaves them unticked, so they cost only the export
    time. A failure on one object is recorded on that object and the export goes on.
    """
    mesh_dir = folder / 'mesh'
    mesh_dir.mkdir(exist_ok=True)
    solution = f'{setup} : LastAdaptive'
    objects = []
    names = list(app.modeler.object_names)
    log(f'    mesh: {len(names)} object(s)')
    for i, name in enumerate(names, 1):
        meta = _object_meta(app, name)
        plot = None
        try:
            faces = [face.id for face in app.modeler[name].faces]
            if not faces:  # a line (a junction wire, for example) has nothing to mesh-plot
                meta['skipped'] = 'no surface'
                objects.append(meta)
                continue
            plot = app.post.create_fieldplot_surface(faces, 'Mesh', solution, None)
            if not plot:
                raise ExportError('AEDT could not create a mesh plot')
            path = app.post.export_field_plot(plot.name, str(mesh_dir), file_name=rp.safe_name(name))
            if not path:
                raise ExportError('AEDT could not export the plot')
            mesh = rp.parse_aedtplt(_read(path))
            Path(path).unlink(missing_ok=True)
            meta.update({'file': f'{rp.safe_name(name)}.json', 'triangles': len(mesh['triangles']) // 3,
                         'vertices': len(mesh['vertices']) // 3, 'bbox': mesh['bbox']})
            (mesh_dir / meta['file']).write_text(json.dumps({'name': name, **mesh}), encoding='utf-8')
        except Exception as exc:  # noqa: BLE001
            meta['error'] = f'{type(exc).__name__}: {exc}'
            log(f'    mesh of {name}: {meta["error"]}')
        finally:
            if plot is not None:
                try:
                    plot.delete()
                except Exception:  # noqa: BLE001
                    pass
        objects.append(meta)
        if i % 10 == 0:
            log(f'    mesh: {i}/{len(names)}')
    return {'units': getattr(app.modeler, 'model_units', 'mm'), 'solution': solution, 'objects': objects}


# --------------------------------------------------------------- one setup

def _listed_sweeps(app, setup: str) -> list[str]:
    """The setup's sweeps from the solutions AEDT lists ('Setup1 : Sweep1'), without LastAdaptive."""
    sweeps = []
    for solution in app.existing_analysis_sweeps:
        parts = solution.split(':')
        if parts[0].strip() == setup and parts[1].strip() != 'LastAdaptive':
            sweeps.append(parts[1].strip())
    return sweeps


def export_setup(app, design: str, setup_obj, results_dir: str, log) -> dict:
    """Export every piece of one setup and write its summary.json.

    Parameters
    ----------
    app
        The pyaedt design application.
    design : str
        The design name.
    setup_obj
        The setup, with at least a ``name``.
    results_dir : str
        The project's results folder.
    log : callable
        Takes one progress line.

    Returns
    -------
    dict
        The summary, with ``errors`` listing the pieces that failed.
    """
    setup = setup_obj.name
    folder = setup_dir(results_dir, design, setup)
    folder.mkdir(parents=True, exist_ok=True)
    errors: list[str] = []
    summary: dict = {
        'design': design, 'setup': setup, 'design_type': getattr(app, 'design_type', ''),
        'solution_type': getattr(app, 'solution_type', ''), 'exported_at': time.time(), 'errors': errors,
        'convergence': None, 'mesh_stats': None, 'profile': None, 'sparams': [], 'mesh': None,
    }

    def step(label: str, key: str, fn) -> None:
        log(f'  {design} / {setup}: {label}')
        try:
            summary[key] = fn()
        except Exception as exc:  # noqa: BLE001
            errors.append(f'{label}: {type(exc).__name__}: {exc}')
            log(f'    {label} failed: {type(exc).__name__}: {exc}')

    sweeps = [sweep.name for sweep in (getattr(setup_obj, 'sweeps', None) or [])]
    if not sweeps:
        try:
            sweeps = _listed_sweeps(app, setup)
        except Exception:  # noqa: BLE001
            pass
    step('convergence', 'convergence', lambda: export_convergence(app, setup, folder))
    step('mesh statistics', 'mesh_stats', lambda: export_mesh_stats(app, setup, folder))
    step('solver profile', 'profile', lambda: export_profile(app, setup, folder, errors))
    if _ports_only(setup_obj):
        # A "Solve ports only" setup has no S-parameters and meshes only the ports. Asking AEDT for its S-parameter
        # solution data crashes AEDT itself, so neither those nor the objects' mesh are read.
        summary['ports_only'] = True
        log(f'  {design} / {setup}: ports only - no S-parameters or object mesh to export')
    else:
        step('S-parameters', 'sparams', lambda: export_sparams(app, setup, sweeps, log))
        step('mesh', 'mesh', lambda: export_mesh(app, setup, folder, log))
    (folder / 'summary.json').write_text(json.dumps(summary, default=str), encoding='utf-8')
    return summary


def _setups(app, log) -> list:
    """The design's setups as objects with a ``.name``.

    ``app.setups`` can come back empty for a project opened without a GUI, so this falls back to the names AEDT lists.
    """
    found = list(getattr(app, 'setups', None) or [])
    if not found:
        names = list(getattr(app, 'setup_names', None) or [])
        log(f'  app.setups is empty; setup names from AEDT: {names}')
        found = [SimpleNamespace(name=name, sweeps=[], from_name=True) for name in names]
    return found


def _ports_only(setup_obj) -> bool:
    """Whether an HFSS setup solves the ports only (SolveType 'PortsOnly', as the Simulate tab's port-impedance builds
    make). A setup known by name only (no properties) counts as a full one."""
    try:
        props = getattr(setup_obj, 'props', None) or {}
        return props.get('SolveType') == 'PortsOnly' or bool(props.get('PortsOnly'))
    except Exception:  # noqa: BLE001
        return False


def _is_solved(app, setup_obj) -> bool:
    """Whether the setup has a solution: pyaedt's ``is_solved``, else a solution AEDT lists for it."""
    try:
        # pyaedt's is_solved raises IndexError for a setup with no report quantities, which is an unsolved one.
        if getattr(setup_obj, 'is_solved', False):
            return True
    except Exception:  # noqa: BLE001 - then the solutions AEDT lists decide
        pass
    try:
        return any(str(x).split(':')[0].strip() == setup_obj.name for x in app.existing_analysis_sweeps)
    except Exception:  # noqa: BLE001
        return False


# ------------------------------------------------------------------- entry

def _update_index(results_dir: str, aedt: str, entries: list[dict]) -> None:
    """Merge the exported designs into native/index.json; an entry replaces the one of the same design name."""
    path = native_dir(results_dir) / 'index.json'
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        index = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        index = {}
    designs = {design['name']: design for design in index.get('designs', [])}
    for entry in entries:
        designs[entry['name']] = entry
    path.write_text(json.dumps({'project': aedt, 'exported_at': time.time(), 'designs': list(designs.values())},
                               default=str), encoding='utf-8')


def _has_data(summary: dict) -> bool:
    """Whether anything of a setup could be exported."""
    if any(summary[key] for key in ('convergence', 'mesh_stats', 'sparams')):
        return True
    profile = summary['profile'] or {}
    return bool(profile.get('tree') or profile.get('raw') or (summary['mesh'] or {}).get('objects'))


def export(job: dict, log) -> dict:
    """Export every solved setup of the project's designs.

    Parameters
    ----------
    job : dict
        ``job['paths']`` as ``sim_jobs.resolve_paths`` makes it. ``job['options']`` is ``{'designs': [names] | None,
        'aedt_version': str | None}``.
    log : callable
        Takes one progress line.

    Returns
    -------
    dict
        ``{'project', 'native_dir', 'designs', 'elapsed_s'}``.

    Raises
    ------
    ExportError
        When the project is missing or locked by an AEDT that has it open.
    """
    paths = job['paths']
    opts = job.get('options') or {}
    aedt = Path(paths['aedt'])
    if not aedt.is_file():
        raise ExportError(f'Project not found: {aedt}')
    if Path(f'{aedt}.lock').exists():
        raise ExportError(
            f'{aedt.name} is locked ({aedt.name}.lock exists): it is open in AEDT - close it there first. If no AEDT '
            'has it open (e.g. AEDT crashed), delete the .lock file next to the project and retry.')
    Path(paths['results_dir']).mkdir(parents=True, exist_ok=True)

    from ansys.aedt.core import Desktop
    from ansys.aedt.core.generic.design_types import get_pyaedt_app
    from ansys.aedt.core.generic.settings import settings as aedt_settings

    aedt_settings.enable_error_handler = False
    t0 = time.time()
    log(f"Starting AEDT {opts.get('aedt_version') or '(latest)'} non-graphical ...")
    desktop = Desktop(version=opts.get('aedt_version') or None, non_graphical=True, new_desktop=True,
                      close_on_exit=True)
    log(f'AEDT {desktop.aedt_version_id} ready')
    entries: list[dict] = []
    try:
        oproject = desktop.odesktop.OpenProject(str(aedt))
        project = oproject.GetName()
        wanted = opts.get('designs')
        for design in list(oproject.GetTopDesignList()):
            if wanted and design not in wanted:
                continue
            log(f'Design {design}')
            try:
                app = get_pyaedt_app(project, design, desktop)
            except Exception as exc:  # noqa: BLE001
                log(f'  could not open {design}: {type(exc).__name__}: {exc}')
                entries.append({'name': design, 'type': '', 'error': f'{type(exc).__name__}: {exc}', 'setups': []})
                continue
            entry = {'name': design, 'type': getattr(app, 'design_type', ''),
                     'solution_type': getattr(app, 'solution_type', ''), 'setups': []}
            for setup_obj in _setups(app, log):
                row = {'name': setup_obj.name, 'solved': _is_solved(app, setup_obj),
                       'dir': rp.safe_name(setup_obj.name)}
                if not row['solved']:
                    log(f'  {design} / {setup_obj.name}: no solution found - trying anyway')
                summary = export_setup(app, design, setup_obj, paths['results_dir'], log)
                row['solved'] = row['solved'] or _has_data(summary)
                row['errors'] = len(summary['errors'])
                if not row['solved']:
                    log(f'  {design} / {setup_obj.name}: nothing could be exported - skipped')
                entry['setups'].append(row)
            entries.append(entry)
        _update_index(paths['results_dir'], str(aedt), entries)
    finally:
        try:
            desktop.release_desktop(close_projects=True, close_on_exit=True)
        except Exception as exc:  # noqa: BLE001
            log(f'(AEDT release: {type(exc).__name__}: {exc})')
    n_solved = sum(1 for entry in entries for row in entry['setups'] if row['solved'])
    log(f'Exported {n_solved} solved setup(s) in {time.time() - t0:.0f} s -> {native_dir(paths["results_dir"])}')
    return {'project': str(aedt), 'native_dir': str(native_dir(paths['results_dir'])), 'designs': entries,
            'elapsed_s': round(time.time() - t0, 1)}
