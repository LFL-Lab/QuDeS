"""The Slurm script of a Palace job: mesh with Meshwell, then Palace on MPI.

Resource options are the AEDT job's (``hpc.check_resources`` and ``hpc.RESOURCE_FLAGS``), the same fields on the HPC
page. Palace is MPI over ``ntasks``, so tasks matter. CPUs per task only feed the Meshwell and Gmsh threads, and OpenMP
in Palace.

The ``setup`` lines run first: module loads, activating the Python environment that has meshwell, and anything that
makes ``palace`` available. ``palace_cmd`` replaces the default ``palace``, for example
``apptainer exec /path/palace.sif palace``. The job starts the Python runner with ``python3``; set ``QUDES_PYTHON``
in the setup lines to choose another interpreter.
"""
from __future__ import annotations

import shlex

from backend.services import hpc

RUNNER_NAME = 'qudes_palace_run.py'

# More ranks than GPUs on one node: start one NVIDIA MPS server for the job, so the ranks share each GPU through a
# single context. NVIDIA recommends MPS for several MPI ranks per GPU, rather than ranks time-sharing the GPU in
# separate contexts.
MPS_LINES = [
    'if [ "${SLURM_JOB_NUM_NODES:-1}" -eq 1 ] && [ "${SLURM_NTASKS:-1}" -gt "${SLURM_GPUS_ON_NODE:-1}" ] '
    '&& command -v nvidia-cuda-mps-control >/dev/null; then',
    '  export CUDA_MPS_PIPE_DIRECTORY=/tmp/$USER-mps-$SLURM_JOB_ID/pipe CUDA_MPS_LOG_DIRECTORY=/tmp/$USER-mps-$SLURM_JOB_ID/log',
    '  mkdir -p "$CUDA_MPS_PIPE_DIRECTORY" "$CUDA_MPS_LOG_DIRECTORY"',
    '  nvidia-cuda-mps-control -d && echo "NVIDIA MPS started: $SLURM_NTASKS ranks share the GPU(s)" '
    "&& trap 'echo quit | nvidia-cuda-mps-control; rm -rf /tmp/$USER-mps-$SLURM_JOB_ID' EXIT",
    'fi',
]


def job_script(opts: dict, manifest_name: str = 'manifest.json') -> str:
    """The Slurm batch script of a Palace job.

    Parameters
    ----------
    opts : dict
        The HPC page's resource fields plus ``palace_cmd``, ``device`` and ``mesh_only``.
    manifest_name : str
        The manifest file the runner reads.

    Returns
    -------
    str
        The script text, ending in a newline.

    Raises
    ------
    Exception
        Whatever ``hpc.script_head`` raises for bad resource settings.
    """
    lines = hpc.script_head(opts, 'palace')

    def option(key):
        value = opts.get(key)
        if value is None:
            return ''
        return str(value).strip()

    palace_cmd = option('palace_cmd')
    device = option('device')
    if palace_cmd:
        lines.append(f'export QUDES_PALACE_CMD={shlex.quote(palace_cmd)}')
    if device:
        lines.append(f'export QUDES_PALACE_DEVICE={shlex.quote(device)}')
    if device.upper() == 'GPU':
        lines += MPS_LINES
    mesh_only = ' --mesh-only' if opts.get('mesh_only') else ''
    lines += ['echo "Palace job started $(date)"',
              f'"${{QUDES_PYTHON:-python3}}" {RUNNER_NAME} {shlex.quote(manifest_name)}{mesh_only}',
              'echo "Palace job finished $(date)"']
    return '\n'.join(lines) + '\n'
