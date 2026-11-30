"""The Slurm script of a Palace job (services/palace/slurm.py) - the parts test_palace.py does not pin.

Rules:
- the header: job name (default 'palace'), partition and account only when set, time (default 04:00:00), then each
  resource option the HPC page has (hpc.RESOURCE_FLAGS) only when set, the output / error logs slurm-%j.out / .err
- extra #SBATCH lines: one per non-blank line, '#SBATCH ' added unless the line already starts with it
- the body: `set -e`, cd to the submit folder, the setup lines (blank ones dropped), QUDES_PALACE_CMD and
  QUDES_PALACE_DEVICE exported (shell-quoted) only when set, then the runner on the manifest between two echo lines
- bad resources are refused with the HPC page's own messages
"""
import pytest

from backend.services import hpc
from backend.services.palace import slurm

BASE = {'ntasks': '4', 'mem': '16G'}


def _lines(**opts):
    return slurm.job_script({**BASE, **opts}).splitlines()


def test_the_defaults_name_the_job_palace_for_four_hours():
    lines = _lines()
    assert lines[:4] == ['#!/bin/bash', '#SBATCH --job-name=palace', '#SBATCH --time=04:00:00', '#SBATCH --ntasks=4']
    assert '#SBATCH --mem=16G' in lines
    assert not any('partition' in ln or 'account' in ln or 'cpus-per-task' in ln for ln in lines)
    assert lines[-3:] == ['echo "Palace job started $(date)"',
                          '"${QUDES_PYTHON:-python3}" qudes_palace_run.py manifest.json',
                          'echo "Palace job finished $(date)"']


def test_partition_account_and_every_resource_flag_when_set():
    lines = _lines(partition='gpu', account='grp', nodes='2', ntasks_per_node='2', cpus='3')
    for line in ('#SBATCH --partition=gpu', '#SBATCH --account=grp', '#SBATCH --nodes=2', '#SBATCH --ntasks-per-node=2',
                 '#SBATCH --cpus-per-task=3', '#SBATCH --output=slurm-%j.out', '#SBATCH --error=slurm-%j.err'):
        assert line in lines


def test_extra_sbatch_lines_get_the_prefix_once():
    lines = _lines(extra_sbatch='--gres=gpu:1\n\n#SBATCH --exclusive\n  --qos=long  ')
    extra = lines[lines.index('#SBATCH --error=slurm-%j.err') + 1:lines.index('')]
    assert extra == ['#SBATCH --gres=gpu:1', '#SBATCH --exclusive', '#SBATCH --qos=long']


def test_the_device_and_palace_command_are_exported_quoted():
    lines = _lines(device='GPU', palace_cmd='  srun palace  ')
    assert "export QUDES_PALACE_CMD='srun palace'" in lines and 'export QUDES_PALACE_DEVICE=GPU' in lines
    plain = _lines(device='  ', palace_cmd=None)
    assert not any(ln.startswith('export') for ln in plain)


def test_the_setup_lines_run_in_the_submit_folder_without_blank_lines():
    lines = _lines(setup='module load gcc\n\n   \nsource env/bin/activate\n')
    i = lines.index('cd "$SLURM_SUBMIT_DIR"')
    assert lines[i - 1] == 'set -e' and lines[i + 1:i + 3] == ['module load gcc', 'source env/bin/activate']


def test_another_manifest_name_is_quoted():
    assert '"${QUDES_PYTHON:-python3}" qudes_palace_run.py \'my manifest.json\'' in \
        slurm.job_script(BASE, manifest_name='my manifest.json')


def test_conflicting_memory_settings_are_refused_with_the_hpc_message():
    with pytest.raises(hpc.HpcError, match='Fix the job settings: Set memory per node or memory per CPU, not both'):
        slurm.job_script({**BASE, 'mem_per_cpu': '2G'})


def test_a_gpu_job_asks_slurm_for_the_gpus_and_palace_for_the_device():
    lines = _lines(device='GPU', gpus='a100:2', gpus_per_node='2', ntasks='2')
    assert '#SBATCH --gpus=a100:2' in lines and '#SBATCH --gpus-per-node=2' in lines and '#SBATCH --ntasks=2' in lines
    assert 'export QUDES_PALACE_DEVICE=GPU' in lines
    assert not any('--gpus' in ln for ln in _lines())  # none unless asked for


def test_a_gpu_job_starts_mps_before_palace_when_ranks_outnumber_the_gpus():
    # ranks sharing a GPU go through one MPS server for the job
    lines = _lines(device='GPU', ntasks='4')
    start = next(i for i, ln in enumerate(lines) if ln.startswith('if ') and 'SLURM_GPUS_ON_NODE' in ln)
    assert '"${SLURM_NTASKS:-1}" -gt "${SLURM_GPUS_ON_NODE:-1}"' in lines[start]
    assert '"${SLURM_JOB_NUM_NODES:-1}" -eq 1' in lines[start]  # one server: one node
    assert any('nvidia-cuda-mps-control -d' in ln and "trap 'echo quit | nvidia-cuda-mps-control" in ln for ln in lines)
    assert start < next(i for i, ln in enumerate(lines) if slurm.RUNNER_NAME in ln)
    assert not any('mps' in ln.lower() for ln in _lines(device='CPU', ntasks='4'))


@pytest.mark.parametrize('bad', ['0', 'two', 'a100:', ':2', '-1'])
def test_a_bad_gpu_count_is_refused(bad):
    assert any('GPUs must be a count' in p for p in hpc.check_resources({'cpus': 4, 'mem': '8G', 'gpus': bad}))
    assert not hpc.check_resources({'cpus': 4, 'mem': '8G', 'gpus': 'h100:4', 'gpus_per_node': '4'})
