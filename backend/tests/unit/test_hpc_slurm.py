"""The Slurm job script (hpc.slurm_script), the resource checks behind it
(hpc.check_resources) and the shell snippet that turns a Slurm allocation
into AEDT's machine list (hpc.MACHINES_SNIPPET).

Script layout, top to bottom:

    #!/bin/bash
    #SBATCH --job-name / --partition / --account / --time   (time defaults to 04:00:00)
    #SBATCH resources (nodes, ntasks, ntasks-per-node, cpus-per-task, mem, mem-per-cpu) - only those set
    #SBATCH --output=slurm-%j.out / --error=slurm-%j.err   (stdout and stderr in separate files)
    extra #SBATCH lines (the user may omit the '#SBATCH' prefix)
    set -e / cd "$SLURM_SUBMIT_DIR"
    setup lines (module load ...)
    MACHINES_SNIPPET  -> $AEDT_MACHINES = host:tasks:cores,...
    AEDT_ENV_SNIPPET  -> AEDT's Slurm environment: MPI wrapper, no locks, scratch
                         $AEDT_TEMP (removed on exit), $AEDT_LAUNCH (launcher + srun)
    echo started / the ansysedt command ({aedt}, {target} filled in) / echo finished

test_hpc.py already covers the basic defaults, the full option set and the
per-rule parametrized check; this file pins the remaining combinations.
"""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

from backend.services import hpc

OK = {'cpus': 4, 'mem': '8G'}  # the minimum a valid job needs: cores + memory


def _sbatch(script):
    return [ln for ln in script.splitlines() if ln.startswith('#SBATCH')]


# ---------------------------------------------------------------- slurm_script

def test_script_line_order():
    """Header, then the fixed body in the documented order - the #SBATCH
    lines must all come before the first command or Slurm ignores them."""
    s = hpc.slurm_script({**OK, 'extra_sbatch': '--exclusive', 'setup': 'module load ansys'}, 'p.aedt')
    lines = s.splitlines()
    assert lines[0] == '#!/bin/bash'
    last_sbatch = max(i for i, ln in enumerate(lines) if ln.startswith('#SBATCH'))
    assert lines[last_sbatch] == '#SBATCH --exclusive'
    assert lines[last_sbatch + 1:last_sbatch + 4] == ['', 'set -e', 'cd "$SLURM_SUBMIT_DIR"']
    order = [s.index(x) for x in ('module load ansys', 'TASKS_PER_NODE=', 'AEDT_BIN=$(command -v ansysedt',
                                  'AEDT batch solve started', '-batchsolve p.aedt', 'AEDT batch solve finished')]
    assert order == sorted(order)
    assert s.endswith('finished $(date)"\n')


def test_minimal_script_has_only_what_was_set():
    """No partition/account given: no such lines; time defaults to
    04:00:00; job name is the project stem; only cpus + mem resources."""
    assert _sbatch(hpc.slurm_script(OK, 'dir/chip_v2.aedt')) == [
        '#SBATCH --job-name=chip_v2', '#SBATCH --time=04:00:00', '#SBATCH --cpus-per-task=4', '#SBATCH --mem=8G',
        '#SBATCH --output=slurm-%j.out', '#SBATCH --error=slurm-%j.err']


def test_job_name_and_time_override():
    """job_name and time from the options win over the defaults."""
    s = hpc.slurm_script({**OK, 'job_name': 'sweep-A', 'time': '2-12:00:00'}, 'p.aedt')
    assert '#SBATCH --job-name=sweep-A' in s and '#SBATCH --time=2-12:00:00' in s
    assert '--time=04:00:00' not in s


@pytest.mark.parametrize('key, flag, value', [
    ('nodes', 'nodes', 2), ('ntasks', 'ntasks', 2), ('ntasks_per_node', 'ntasks-per-node', 1),
    ('cpus', 'cpus-per-task', '16'), ('mem', 'mem', '64G'), ('mem_per_cpu', 'mem-per-cpu', '2G'),
])
def test_each_resource_flag_maps_to_its_sbatch_option(key, flag, value):
    """RESOURCE_FLAGS: options key -> #SBATCH flag, value stringified."""
    opts = {'cpus': 1, 'mem': '4G', 'nodes': 1}
    if key == 'mem_per_cpu':
        opts.pop('mem')
    opts[key] = value
    assert f'#SBATCH --{flag}={value}' in hpc.slurm_script(opts, 'p.aedt')


def test_blank_and_none_resources_are_left_out_and_values_are_trimmed():
    """'' / None / whitespace mean 'not set' (Slurm's default), and set
    values are stripped."""
    s = hpc.slurm_script({'cpus': ' 8 ', 'mem': ' 16G', 'nodes': '  ', 'ntasks': None, 'ntasks_per_node': ''},
                         'p.aedt')
    assert '#SBATCH --cpus-per-task=8' in s and '#SBATCH --mem=16G' in s
    assert '--nodes' not in s and '--ntasks' not in s


def test_extra_sbatch_lines_are_normalized():
    """extra_sbatch: blank lines dropped, whitespace trimmed, '#SBATCH'
    added where the user left it out and not doubled where present."""
    s = hpc.slurm_script({**OK, 'extra_sbatch': '\n  --exclusive  \n\n#SBATCH --gres=gpu:1\n   \n--mail-type=END'},
                         'p.aedt')
    extras = _sbatch(s)[_sbatch(s).index('#SBATCH --error=slurm-%j.err') + 1:]
    assert extras == ['#SBATCH --exclusive', '#SBATCH --gres=gpu:1', '#SBATCH --mail-type=END']


def test_setup_lines_are_kept_verbatim_minus_blank_lines():
    """setup: each non-blank line is written as is (indentation kept, e.g.
    for an if-block), in order, after cd "$SLURM_SUBMIT_DIR"."""
    s = hpc.slurm_script({**OK, 'setup': 'module purge\n\nif true; then\n  export A=1\nfi\n'}, 'p.aedt')
    lines = s.splitlines()
    i = lines.index('cd "$SLURM_SUBMIT_DIR"')
    assert lines[i + 1:i + 5] == ['module purge', 'if true; then', '  export A=1', 'fi']


def test_default_command_without_target_solves_everything():
    """No solve_target: '-batchsolve <project>' (every setup of every design).
    The command (modeled on working AEDT runs under Slurm): Ansys' launcher + srun
    step ($AEDT_LAUNCH, empty when not installed), no GUI, wait for a license,
    frequency points / variations distributed over the tasks, the machine list
    from the allocation, and batch options: project folder, scratch temp dir,
    HPC license type (Pool unless AEDT_LICENSE_TYPE says otherwise)."""
    s = hpc.slurm_script(OK, 'p.aedt')
    assert ('$AEDT_LAUNCH "${AEDT_BIN:-ansysedt}" -ng -monitor -waitforlicense '
            '-distributed "includeTypes=Variations,Frequencies" -machinelist list="$AEDT_MACHINES" '
            '-batchoptions "\'Desktop/ProjectDirectory\'=\'$PWD\' \'TempDirectory\'=\'$AEDT_TEMP\' '
            '\'HPCLicenseType\'=\'${AEDT_LICENSE_TYPE:-Pool}\'" -batchsolve p.aedt') in s


def test_target_and_project_are_shell_quoted():
    """Names with spaces are quoted once each; the target comes before the
    project, separated by one space."""
    s = hpc.slurm_script({**OK, 'solve_target': '  My Design:Nominal:Setup 1 '}, 'my chip.aedt')
    assert "-batchsolve 'My Design:Nominal:Setup 1' 'my chip.aedt'" in s


def test_custom_command_placeholders():
    """A custom command gets {aedt} and {target} (with its trailing space)
    replaced by plain string replacement - shell ${...} in the command is
    left alone (str.format would choke on it)."""
    cmd = 'ansysedt -machinelist "list=${AEDT_MACHINES}" -batchsolve {target}{aedt} && echo {aedt}'
    s = hpc.slurm_script({**OK, 'command': cmd, 'solve_target': 'D:Nominal:S'}, 'p.aedt')
    assert 'ansysedt -machinelist "list=${AEDT_MACHINES}" -batchsolve D:Nominal:S p.aedt && echo p.aedt' in s
    s = hpc.slurm_script({**OK, 'command': 'run {target}{aedt}'}, 'p.aedt')
    assert '\nrun p.aedt\n' in s


def test_aedt_env_snippet_is_always_in_the_script():
    """The Slurm environment for AEDT is set up in every script (also with a
    custom command), after the setup commands (the module that provides
    ansysedt) and the machine list, before the solve."""
    s = hpc.slurm_script({**OK, 'command': 'echo {aedt}', 'setup': 'module load x'}, 'p.aedt')
    assert hpc.AEDT_ENV_SNIPPET in s
    assert s.index('module load x') < s.index(hpc.AEDT_ENV_SNIPPET) < s.index('echo p.aedt')
    assert s.index(hpc.MACHINES_SNIPPET) < s.index(hpc.AEDT_ENV_SNIPPET)


def test_machines_snippet_is_always_in_the_script():
    """$AEDT_MACHINES is computed in every script (also with a custom
    command), right before the solve."""
    s = hpc.slurm_script({**OK, 'command': 'echo {aedt}'}, 'p.aedt')
    assert hpc.MACHINES_SNIPPET in s
    assert s.index('echo "AEDT machines: $AEDT_MACHINES"') < s.index('echo p.aedt')


def test_invalid_settings_raise_with_all_problems():
    """slurm_script refuses bad settings, listing every problem at once (so
    the user fixes them in one go)."""
    with pytest.raises(hpc.HpcError) as e:
        hpc.slurm_script({'cpus': 'x', 'mem': '1.5G', 'time': 'soon'}, 'p.aedt')
    msg = str(e.value)
    assert msg.startswith('Fix the job settings: ')
    for part in ('CPUs per task must be a whole number', 'Memory per node must be', 'Time limit must look like'):
        assert part in msg


# ---------------------------------------------------------------- check_resources

@pytest.mark.parametrize('key, label', [('nodes', 'Nodes'), ('ntasks', 'Tasks'),
                                        ('ntasks_per_node', 'Tasks per node'), ('cpus', 'CPUs per task')])
@pytest.mark.parametrize('bad', ['0', '-2', '1.5', 'two', '4x'])
def test_counts_must_be_positive_integers(key, label, bad):
    """Every count is a whole number > 0 (message names the field and the
    value typed)."""
    opts = {'cpus': 1, 'mem': '4G', key: bad}
    assert f'{label} must be a whole number above 0 (got {bad!r}).' in hpc.check_resources(opts)


@pytest.mark.parametrize('cores', [{'cpus': 2}, {'ntasks': 2}, {'ntasks_per_node': 2}])
def test_any_one_core_setting_is_enough(cores):
    """Cores can be given as cpus, ntasks or ntasks_per_node."""
    assert hpc.check_resources({**cores, 'mem': '1G'}) == []


@pytest.mark.parametrize('mem', ['512', '32G', '32g', '1024M', '1T', '64k'])
def test_memory_formats_accepted(mem):
    """Memory: digits with optional K/M/G/T (any case), Slurm's format."""
    assert hpc.check_resources({'cpus': 1, 'mem': mem}) == []
    assert hpc.check_resources({'cpus': 1, 'mem_per_cpu': mem}) == []


@pytest.mark.parametrize('mem', ['32GB', '1.5G', 'G', '32 G', '-1G'])
def test_memory_formats_rejected(mem):
    """Anything else is refused for both memory fields."""
    assert any('Memory per node must be' in m for m in hpc.check_resources({'cpus': 1, 'mem': mem}))
    assert any('Memory per CPU must be' in m for m in hpc.check_resources({'cpus': 1, 'mem_per_cpu': mem}))


def test_memory_per_node_and_per_cpu_are_exclusive():
    """Slurm takes --mem or --mem-per-cpu, not both."""
    assert hpc.check_resources({'cpus': 1, 'mem': '4G', 'mem_per_cpu': '1G'}) == [
        'Set memory per node or memory per CPU, not both (Slurm takes only one).']


@pytest.mark.parametrize('t', ['90', '04:00', '04:00:00', '1-00:00:00', '1-4', '10-0:5'])
def test_time_formats_accepted(t):
    """Time: minutes, mm:ss, hh:mm:ss, d-hh:mm:ss, d-hh ... (Slurm forms)."""
    assert hpc.check_resources({**OK, 'time': t}) == []


@pytest.mark.parametrize('t', ['4h', '1:2:3:4', '04:000', 'one day', '-1'])
def test_time_formats_rejected(t):
    """Anything not in those forms is refused."""
    assert hpc.check_resources({**OK, 'time': t}) == [
        f'Time limit must look like 04:00:00 or 1-00:00:00 (got {t!r}).']


def test_task_geometry_rules():
    """With nodes, tasks and tasks-per-node all set, tasks must fit
    (t <= n*tpn); tasks must be >= nodes; exactly full is fine."""
    base = {'mem': '4G'}
    assert hpc.check_resources({**base, 'nodes': 2, 'ntasks': 8, 'ntasks_per_node': 4}) == []
    assert hpc.check_resources({**base, 'nodes': 2, 'ntasks': 9, 'ntasks_per_node': 4}) == [
        '9 tasks do not fit on 2 node(s) x 4 tasks per node.']
    assert hpc.check_resources({**base, 'nodes': 3, 'ntasks': 2}) == [
        '2 task(s) cannot spread over 3 nodes; use at least one task per node.']
    assert hpc.check_resources({**base, 'nodes': 2, 'ntasks': 2}) == []


def test_whitespace_only_values_count_as_unset():
    """'  ' is treated like not given (so the page's empty inputs are fine)."""
    assert hpc.check_resources({'cpus': '2', 'mem': '4G', 'time': '  ', 'nodes': ' ', 'mem_per_cpu': ''}) == []


def test_empty_settings_list_both_missing_things():
    """{} -> both 'how many cores' and 'how much memory'."""
    msgs = hpc.check_resources({})
    assert len(msgs) == 2 and 'how many cores' in msgs[0] and 'how much memory' in msgs[1]


# ---------------------------------------------------------------- MACHINES_SNIPPET in a real bash

def _bash():
    """Git Bash on Windows (not WSL's System32 bash, which wouldn't see our
    env / paths), else bash on PATH elsewhere."""
    cands = [r'C:\Program Files\Git\bin\bash.exe', r'C:\Program Files\Git\usr\bin\bash.exe']
    if os.name != 'nt':
        cands.append(shutil.which('bash') or '')
    return next((c for c in cands if c and Path(c).is_file()), None)


BASH = _bash()


def _machines(env: dict, hosts: list[str] | None) -> str:
    """Run MACHINES_SNIPPET with a fake `scontrol show hostnames` that
    prints `hosts` (None: prints nothing, like no scontrol) and return
    $AEDT_MACHINES."""
    fake = 'scontrol() { %s; }' % ("printf '%s\\n' " + ' '.join(hosts) if hosts else ':')
    script = '\n'.join([fake, hpc.MACHINES_SNIPPET, 'printf "RESULT=%s" "$AEDT_MACHINES"'])
    base = {k: v for k, v in os.environ.items() if not k.startswith('SLURM_')}
    out = subprocess.run([BASH, '-c', script], env={**base, **env}, capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    return out.stdout.split('RESULT=')[1]


pytestmark_bash = pytest.mark.skipif(BASH is None, reason='no bash available')


@pytestmark_bash
@pytest.mark.parametrize('env, hosts, expected', [
    # 2 nodes x 4 tasks x 2 cpus -> host:tasks:cores per node
    ({'SLURM_NTASKS_PER_NODE': '4', 'SLURM_CPUS_PER_TASK': '2', 'SLURM_JOB_NUM_NODES': '2'},
     ['n01', 'n02'], 'n01:4:8,n02:4:8'),
    # tasks per node derived from total tasks / nodes when not given
    ({'SLURM_NTASKS': '6', 'SLURM_JOB_NUM_NODES': '2', 'SLURM_CPUS_PER_TASK': '3'}, ['a', 'b'], 'a:3:9,b:3:9'),
    # one task, many cpus: the usual single-node shared-memory solve
    ({'SLURM_CPUS_PER_TASK': '16'}, ['n7'], 'n7:1:16'),
    # fewer tasks than nodes: integer division gives 0 -> clamped to 1
    ({'SLURM_NTASKS': '1', 'SLURM_JOB_NUM_NODES': '2'}, ['a', 'b'], 'a:1:1,b:1:1'),
    # nothing known at all: one task, one core
    ({}, ['solo'], 'solo:1:1'),
])
def test_machine_list_from_the_allocation(env, hosts, expected):
    """Each allocated node becomes host:tasks:(tasks*cpus), comma-joined,
    in scontrol's order."""
    assert _machines({'SLURM_JOB_NODELIST': 'x', **env}, hosts) == expected


def _snippet_output(env: dict) -> str:
    script = '\n'.join(["scontrol() { echo n01; }", hpc.MACHINES_SNIPPET])
    base = {k: v for k, v in os.environ.items() if not k.startswith('SLURM_')}
    out = subprocess.run([BASH, '-c', script], env={**base, 'SLURM_JOB_NODELIST': 'x', **env}, capture_output=True,
                         text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    return out.stdout


@pytestmark_bash
@pytest.mark.parametrize('env, noted', [
    ({'SLURM_CPUS_PER_TASK': '64'}, True),                                   # 1 task x 64 CPUs: one frequency at a time
    ({'SLURM_CPUS_PER_TASK': '16'}, True),
    ({'SLURM_CPUS_PER_TASK': '8'}, False),                                   # a small single task: no note
    ({'SLURM_NTASKS': '8', 'SLURM_CPUS_PER_TASK': '8'}, False),              # 8 tasks: frequencies are distributed
    ({'SLURM_NTASKS_PER_NODE': '2', 'SLURM_CPUS_PER_TASK': '32'}, False),
])
def test_the_log_says_when_many_cores_sit_in_a_single_task(env, noted):
    """One task = one AEDT engine = one frequency point at a time (the CPUs only speed up each solve). A job with
    16+ CPUs in a single task says so in its Slurm log, and how to split them; several tasks print nothing."""
    out = _snippet_output(env)
    assert ('NOTE: 1 task, so AEDT solves one frequency point at a time' in out) is noted
    if noted:
        assert f"({env['SLURM_CPUS_PER_TASK']} CPUs only speed up each solve)" in out
        assert 'e.g. 8 tasks x 8 CPUs' in out


@pytestmark_bash
def test_machine_list_falls_back_to_localhost():
    """No hostnames (scontrol missing / outside Slurm): localhost with the
    same tasks/cores arithmetic, so a test run still gets a valid list."""
    assert _machines({'SLURM_NTASKS_PER_NODE': '2', 'SLURM_CPUS_PER_TASK': '4'}, None) == 'localhost:2:8'
    assert _machines({}, None) == 'localhost:1:1'


@pytestmark_bash
def test_whole_script_runs_under_bash_with_a_fake_ansysedt(tmp_path):
    """The generated script is valid bash end to end: with fake scontrol
    and ansysedt functions it prints the machine list and runs the solve
    command with the quoted target and project."""
    body = hpc.slurm_script({'cpus': 2, 'mem': '1G', 'solve_target': 'D 1:Nominal:S'}, 'my chip.aedt')
    prelude = ('scontrol() { echo nodeA; }\n'
               'ansysedt() { printf "ARGS:"; printf "[%s]" "$@"; echo; }\n'
               'export -f scontrol ansysedt\n')
    script = tmp_path / 'job.sh'
    script.write_text(body, encoding='utf-8', newline='\n')
    env = {k: v for k, v in os.environ.items() if not k.startswith('SLURM_')}
    env.update({'SLURM_SUBMIT_DIR': str(tmp_path).replace('\\', '/'), 'SLURM_CPUS_PER_TASK': '2',
                'SLURM_JOB_NODELIST': 'nodeA'})
    out = subprocess.run([BASH, '-c', prelude + 'bash "$0"', str(script).replace('\\', '/')], env=env,
                         capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    assert 'AEDT machines: nodeA:1:2' in out.stdout
    args = next(ln for ln in out.stdout.splitlines() if ln.startswith('ARGS:'))
    assert args.startswith('ARGS:[-ng][-monitor][-waitforlicense][-distributed][includeTypes=Variations,Frequencies]'
                           '[-machinelist][list=nodeA:1:2][-batchoptions]')
    assert args.endswith("'HPCLicenseType'='Pool'][-batchsolve][D 1:Nominal:S][my chip.aedt]")


# ------------------------------------------- the whole script in a real bash, fake AEDT install
#
# A fake AEDT install (ansysedt, and optionally Ansys' Slurm launcher) and a
# fake srun; the generated job script runs in bash as Slurm would start it.

def _fake_install(tmp_path, launcher: bool):
    root = tmp_path / 'AnsysEM'
    (root / 'schedulers' / 'scripts' / 'utils').mkdir(parents=True)
    ansysedt = root / 'ansysedt'
    ansysedt.write_text('#!/bin/bash\necho "ANSYSEDT $*"\n'
                        'echo "WRAPPER=$ANSYSEM_GENERIC_MPI_WRAPPER"\necho "PREFIX=$ANSYSEM_COMMON_PREFIX"\n'
                        'echo "LOCK=$ANSYS_LOCK REMOTE=$ANSOFT_PASS_DEBUG_ENV_TO_REMOTE_ENGINES"\n'
                        'ls -d "$SLURM_SUBMIT_DIR"/.aedt_tmp_* 2>/dev/null | sed "s/^/TEMP_EXISTS /"\n', newline='\n')
    ansysedt.chmod(0o755)
    if launcher:
        launch = root / 'schedulers' / 'scripts' / 'utils' / 'ansysedt_launcher.sh'
        launch.write_text('#!/bin/bash\necho "LAUNCHER $*"\n', newline='\n')  # the real one runs the command
        launch.chmod(0o755)
    bindir = tmp_path / 'bin'
    bindir.mkdir()
    (bindir / 'srun').write_text('#!/bin/bash\n', newline='\n')
    (bindir / 'srun').chmod(0o755)
    return root, bindir


def _run_job(tmp_path, opts, *, launcher=True, install=True, extra_env=None):
    """Generate the script and run it in bash from a submit dir. Returns
    (result, submit_dir)."""
    submit = tmp_path / 'submit'
    submit.mkdir()
    (submit / 'p.aedt.lock').write_text('stale')
    script = tmp_path / 'job.sh'
    script.write_text(hpc.slurm_script({**OK, **opts}, 'p.aedt'), newline='\n')
    base = {k: v for k, v in os.environ.items() if not k.startswith('SLURM_') and not k.startswith('ANSYS')}
    path = base.get('PATH', '')
    if install:
        root, bindir = _fake_install(tmp_path, launcher)
        path = os.pathsep.join([str(root), str(bindir), path])
    env = {**base, 'PATH': path, 'SLURM_SUBMIT_DIR': str(submit), 'SLURM_JOB_ID': '42', 'SLURM_CPUS_PER_TASK': '4',
           'SLURM_NTASKS': '1', **(extra_env or {})}
    return subprocess.run([BASH, str(script)], env=env, capture_output=True, text=True, timeout=60), submit


@pytest.mark.skipif(BASH is None, reason='no bash available')
def test_job_script_runs_ansysedt_through_the_slurm_launcher(tmp_path):
    """With Ansys' launcher installed next to ansysedt (and srun present) the
    solve goes launcher + srun step + ansysedt with the machine list of the
    allocation; the batch options carry the project folder, the scratch temp
    dir and the license type; the temp dir and stale locks are gone at exit."""
    res, submit = _run_job(tmp_path, {})
    assert res.returncode == 0, res.stderr
    line = next(ln for ln in res.stdout.splitlines() if ln.startswith('LAUNCHER ')).replace('\\', '/')
    assert line.startswith('LAUNCHER /usr/bin/env srun --overcommit --export=ALL -n 1 -N 1 --cpu-bind=none --mem-per-cpu=0 ')
    for part in ('AnsysEM/ansysedt -ng -monitor -waitforlicense', '-distributed includeTypes=Variations,Frequencies',
                 '-machinelist list=localhost:1:4', "'HPCLicenseType'='Pool'", '-batchsolve p.aedt',
                 "'Desktop/ProjectDirectory'='", "'TempDirectory'='", '/.aedt_tmp_42\''):
        assert part in line, part
    assert not list(submit.glob('.aedt_tmp_*')) and not list(submit.glob('*.lock'))


@pytest.mark.skipif(BASH is None, reason='no bash available')
def test_job_script_without_the_launcher_runs_plain_ansysedt_with_its_environment(tmp_path):
    """No launcher: plain ansysedt. Either way AEDT gets the MPI wrapper /
    common prefix of its own install, no lock files, the license type from
    AEDT_LICENSE_TYPE, and the temp dir exists while it runs and is removed
    afterwards."""
    res, submit = _run_job(tmp_path, {}, launcher=False, extra_env={'AEDT_LICENSE_TYPE': 'Pack'})
    assert res.returncode == 0, res.stderr
    out = res.stdout.replace('\\', '/')
    assert 'LAUNCHER' not in out and 'ANSYSEDT -ng -monitor -waitforlicense' in out
    assert "'HPCLicenseType'='Pack'" in out
    assert out.split('WRAPPER=')[1].split('\n')[0].endswith('AnsysEM/schedulers/scripts/utils/slurm_srun_wrapper.sh')
    assert out.split('PREFIX=')[1].split('\n')[0].endswith('AnsysEM/common')
    assert 'LOCK=OFF REMOTE=1' in out
    assert 'TEMP_EXISTS' in out  # created before the solve ...
    assert not list(submit.glob('.aedt_tmp_*')) and not list(submit.glob('*.lock'))  # ... removed after


@pytest.mark.skipif(BASH is None, reason='no bash available')
def test_job_script_without_ansysedt_fails_at_the_solve_not_before(tmp_path):
    """No ansysedt on PATH (module not loaded): the environment block must not
    abort under set -e; the solve fails with 'not found', and the trap still
    removes the temp dir."""
    res, submit = _run_job(tmp_path, {}, install=False)
    assert res.returncode != 0
    assert 'AEDT batch solve started' in res.stdout and 'AEDT batch solve finished' not in res.stdout
    assert 'ansysedt' in res.stderr and not list(submit.glob('.aedt_tmp_*'))
