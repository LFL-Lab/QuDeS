"""A new frequency sweep for a driven-modal project that is already solved on the HPC.

The adaptive solution (mesh and matrices) of a solved HFSS setup does not depend on the frequency sweeps, so a
different sweep needs no new adaptive solve: add the sweep to the setup and analyze only that. The project and its
.aedtresults are still in the job's folder on the cluster, so nothing is uploaded (an upload of the .aedt would
also be unnecessary: the sweep is added there, on the cluster).

One Slurm job does it, in the job's own remote folder (see hpc.resweep):
  1. `cp <name>.aedt <name>.aedt.pre_sweep`   a backup, because the next step edits the project;
  2. ansysedt -ng -RunScriptAndExit add_sweep.py   an AEDT script (this module's `aedt_script`) that opens the
     project and inserts the sweep; it only edits the project, no solve;
  3. a check that the project now holds the sweep (an AEDT script that raises can still exit with 0);
  4. the usual -batchsolve command for that setup (hpc.DEFAULT_COMMAND or the original job's own command): HFSS
     solves what is out of date - the new sweep - using the converged adaptive solution already in the project.

Results are then downloaded like any other job's: the new sweep is in the .aedt, its data in the .aedtresults.
"""
from __future__ import annotations

import re
import shlex

# The build's limits and defaults, so a sweep added later is held to the same: the most points in a sweep (the build
# caps all sweeps of a setup at this), and the interpolating sweep tolerance (%) and maximum solutions.
from backend.services.ansys_build import INTERP_MAX_SOLUTIONS, INTERP_TOL_PERCENT, MAX_SWEEP_POINTS

SWEEP_TYPES = ('Fast', 'Interpolating', 'Discrete')
SCRIPT_NAME = 'add_sweep.py'
_NAME = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')


class ResweepError(ValueError):
    """The sweep as typed is not valid."""


def normalize_sweep(spec: dict) -> dict:
    """Check the sweep as typed in the page and return it normalized.

    The checks are those of the Driven Modal tab: a name AEDT accepts, start below stop, and 2 to 25,000 points.

    Parameters
    ----------
    spec : dict
        ``name``, ``sweep_type``, ``start`` and ``stop`` (GHz), ``points``, and optionally ``save_fields``,
        ``interp_tol`` (%) and ``interp_max_solutions``.

    Returns
    -------
    dict
        ``{'name', 'sweep_type', 'start', 'stop', 'points', 'save_fields', 'interp_tol', 'interp_max_solutions'}``.

    Raises
    ------
    ResweepError
        When a field is missing or out of range.

    Notes
    -----
    'Save fields' only applies to discrete sweeps, as in the build. Interpolating sweeps also take the interpolation
    tolerance (default 0.5 %) and maximum solutions (default 250), HFSS's own defaults, as in the build.
    """
    name = str(spec.get('name') or '').strip()
    if not _NAME.match(name):
        raise ResweepError('The sweep name must start with a letter or underscore and use only letters, digits and '
                           'underscores.')
    sweep_type = spec.get('sweep_type') or 'Interpolating'
    if sweep_type not in SWEEP_TYPES:
        raise ResweepError(f'The sweep type must be one of {", ".join(SWEEP_TYPES)}.')
    try:
        start, stop, points = float(spec['start']), float(spec['stop']), int(spec['points'])
    except (KeyError, TypeError, ValueError) as exc:
        raise ResweepError('The sweep needs a start and stop frequency (GHz) and a number of points.') from exc
    if not 0 <= start < stop:
        raise ResweepError('The start frequency must be below the stop frequency.')
    if not 2 <= points <= MAX_SWEEP_POINTS:
        raise ResweepError(f'The number of points must be between 2 and {MAX_SWEEP_POINTS:,}.')
    try:
        interp_tol = float(spec.get('interp_tol') or INTERP_TOL_PERCENT)
        interp_max = int(spec.get('interp_max_solutions') or INTERP_MAX_SOLUTIONS)
    except (TypeError, ValueError) as exc:
        raise ResweepError('The interpolation tolerance and the maximum solutions must be numbers.') from exc
    if not interp_tol > 0 or interp_max < 1:
        raise ResweepError('The interpolation tolerance and the maximum solutions must be positive.')
    return {'name': name, 'sweep_type': sweep_type, 'start': start, 'stop': stop, 'points': points,
            'save_fields': bool(spec.get('save_fields')) and sweep_type == 'Discrete',
            'interp_tol': interp_tol, 'interp_max_solutions': interp_max}


def sweep_properties(sweep: dict) -> dict:
    """The sweep's AEDT properties.

    They are pyaedt's own defaults for an HFSS sweep with the same overrides the build applies in
    ``create_linear_count_sweep``, so a sweep added here is the sweep the build would have made.
    """
    from ansys.aedt.core.modules.setup_templates import SweepHfss3D

    props = dict(SweepHfss3D)
    props.update({'Type': sweep['sweep_type'], 'RangeType': 'LinearCount', 'RangeStart': f"{sweep['start']}GHz",
                  'RangeEnd': f"{sweep['stop']}GHz", 'RangeCount': sweep['points'],
                  'SaveFields': sweep['save_fields'], 'SaveRadFields': False})
    if sweep['sweep_type'] == 'Interpolating':
        props.update({'InterpTolerance': sweep.get('interp_tol', INTERP_TOL_PERCENT),
                      'InterpMaxSolns': sweep.get('interp_max_solutions', INTERP_MAX_SOLUTIONS),
                      'InterpMinSolns': 0,
                      'InterpMinSubranges': 1})
        props['SaveFields'] = False
    return props


def sweep_args(sweep: dict) -> list:
    """``oModule.InsertFrequencySweep``'s property array: ``['NAME:<sweep>', 'Key:=', value, ...]``."""
    args: list = [f"NAME:{sweep['name']}"]
    for key, value in sweep_properties(sweep).items():
        args += [f'{key}:=', value]
    return args


def aedt_script(project_file: str, design: str, setup: str, sweep: dict) -> str:
    """The AEDT script that opens ``project_file``, inserts the sweep into ``design``/``setup`` and saves.

    Notes
    -----
    The script runs under ``ansysedt -ng -RunScriptAndExit``, in IronPython or CPython, so it uses only the scripting
    objects and plain Python. It raises when the design or the setup is missing or a sweep of that name already
    exists, so a wrong project does not turn into a silent no-op.
    """
    args = sweep_args(sweep)
    return f'''# Written by the QuDeS app: add one frequency sweep to a solved HFSS setup (nothing is solved here).
import os
import ScriptEnv

ScriptEnv.Initialize("Ansoft.ElectronicsDesktop")
PROJECT = os.path.abspath({project_file!r})
DESIGN = {design!r}
SETUP = {setup!r}
SWEEP = {sweep['name']!r}
ARGS = {args!r}

oProject = oDesktop.OpenProject(PROJECT)
if oProject is None:
    raise Exception("cannot open " + PROJECT)
oDesign = oProject.SetActiveDesign(DESIGN)
if oDesign is None:
    raise Exception("no design " + DESIGN + " in " + PROJECT)
oModule = oDesign.GetModule("AnalysisSetup")
if SETUP not in list(oModule.GetSetups()):
    raise Exception("no setup " + SETUP + " in design " + DESIGN)
if SWEEP in list(oModule.GetSweeps(SETUP)):
    raise Exception("the setup " + SETUP + " already has a sweep named " + SWEEP)
oModule.InsertFrequencySweep(SETUP, ARGS)
oProject.Save()
print("QuDeS: added sweep " + SWEEP + " to " + DESIGN + " / " + SETUP)
oDesktop.CloseProject(oProject.GetName())
'''


def solve_target(design: str, setup: str) -> str:
    """The batch-solve target of a setup: ``<design>:Nominal:<setup>``."""
    return f'{design}:Nominal:{setup}'


def command(solve_cmd: str, sweep_name: str, script: str = SCRIPT_NAME) -> str:
    """The shell for the job's solve step: back up, add the sweep, check it is in the project, then solve.

    The text is ``hpc.slurm_script``'s ``command``, with its ``{aedt}`` and ``{target}`` placeholders. ``solve_cmd``
    is the normal batch-solve command.
    """
    check = f"\"\\$begin '{sweep_name}'\""
    return '\n'.join([
        'cp -f {aedt} {aedt}.pre_sweep',
        'echo "Adding the frequency sweep %s (backup: {aedt}.pre_sweep)"' % sweep_name,
        '$AEDT_LAUNCH "${AEDT_BIN:-ansysedt}" -ng -waitforlicense -batchoptions '
        '"\'TempDirectory\'=\'$AEDT_TEMP\'" -RunScriptAndExit ' + shlex.quote(script),
        # An AEDT script that raises can still end with exit code 0: look for the sweep in the project text.
        f'grep -q {check} {{aedt}} || {{ echo "The sweep {sweep_name} is not in the project: the script step '
        f'failed, see above"; exit 1; }}',
        'echo "Solving the new sweep (the converged mesh and matrices are reused)"',
        solve_cmd,
    ])


def rerun_command(solve_cmd: str, sweep_name: str) -> str:
    """The shell for running a sweep that is already in the project again.

    This is for a first run that timed out or ran out of memory. There is no backup and no script, because the project
    already has the sweep. The shell checks that the sweep is there, removes a stale lock (a killed run can leave
    one), and runs the normal batch solve, which solves what is still unsolved.
    """
    check = f"\"\\$begin '{sweep_name}'\""
    return '\n'.join([
        'rm -f {aedt}.lock',
        f'grep -q {check} {{aedt}} || {{ echo "The sweep {sweep_name} is missing from the project on the cluster: '
        f'use New sweep on the first job"; exit 1; }}',
        f'echo "Solving the sweep {sweep_name} again (the converged mesh and matrices are reused)"',
        solve_cmd,
    ])
