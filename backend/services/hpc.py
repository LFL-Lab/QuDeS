"""HPC (Slurm) runs over one interactive SSH session per cluster.

One paramiko Transport per session carries everything: the interactive shell
shown in the web terminal, SFTP (upload the .aedt, download the
.aedtresults) and exec channels (sbatch / squeue / sacct / scancel). So the
login happens once per session. The login is a password, a key file or a key of the user's
SSH agent, nothing more: the password typed on the HPC page answers the server's password
prompt, and a server that asks anything else fails the login. Only two questions of the SSH
connection itself are forwarded to the page, where the backend waits for the user's answer:
an unknown host key and the passphrase of an encrypted key. Each carries an id, and only an
answer naming the waiting prompt counts. (Windows' OpenSSH can't share one login between
ssh and scp: no ControlMaster, which is why this doesn't drive the ssh binary.)

The host key is checked before the password is sent: against known_hosts (OpenSSH's and the
app's own, [host]:port for other ports) or the fingerprints site.json publishes, refusing a
changed key or one of another type (Session._check_host_key). Disconnect ends a login in
progress too (Session.disconnect).

Nothing typed in answer to a prompt, nor the password, is stored or logged;
the password is dropped as soon as the login is done or canceled. Downloads stay inside their
destination folder (_download_tree, _get_file, inside_folder).

Several clusters can be logged in to at once (a CPU cluster and a GPU cluster, say): one Session per host (session_for).
`session` is the login a request is for - the host its X-QuDeS-Hpc-Host header names (api/hpc.py sets it, `using`
here), else the one that is connected (the last connected of several), and a job's own actions (log, cancel, fetch,
a new sweep) run on the host stored in its record, whichever host the page has chosen.
"""
from __future__ import annotations

import contextlib
import contextvars
import functools
import heapq
import json
import os
import posixpath
import re
import shlex
import shutil
import socket
import stat
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Callable

from backend.services import app_paths, atomic
from backend.services.site_config import DEFAULT_PROBE_ROOTS

STATE_DIR = app_paths.state_dir()
JOBS_FILE = STATE_DIR / 'ansys_sim_hpc_jobs.json'
KNOWN_HOSTS = STATE_DIR / 'ansys_sim_hpc_known_hosts'
PROMPT_TIMEOUT_S = 300  # how long a host-key or passphrase question waits for the user
SCROLLBACK_BYTES = 200_000
EXEC_CHANNELS = 3  # the app's own commands in flight at once on one login (Session.run)
MAX_SHELLS = 2  # terminal tabs (shells) on one login besides its own: sshd allows ~10 channels per login, the rest are for
               # commands and transfers (EXEC_CHANNELS, SFTP)
CHANNEL_RETRY_S = (0.5, 1.0, 2.0)  # waits before asking again for a channel the cluster refused (Session._channel)
RUN_OUTPUT_MAX = 32 * 2**20  # bytes of standard output one of the app's commands may return (Session.run)
RUN_ERROR_MAX = 2**20  # bytes of its standard error that are kept; the rest is read and dropped
POLL_S = 60
FINAL_STATES = {'COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT', 'OUT_OF_MEMORY', 'NODE_FAIL', 'PREEMPTED',
                'BOOT_FAIL', 'DEADLINE', 'SUBMIT_FAILED'}

MORE_THAN_PASSWORD = 'The cluster asked for more than a password; this app logs in with a password or key only.'


NO_PASSWORD = 'Enter a password (or choose a key file) to log in.'

ANY_PROMPT = object()  # Session.answer without a prompt id: whichever prompt waits (the app's own cancel)
AGENT_KEYS = 3  # SSH agent keys tried at most, so a full agent does not use up the server's login attempts


class HpcError(RuntimeError):
    pass


class LoginCanceled(HpcError):
    """Disconnect (or a newer login) ended a login that was still in progress."""


# ---------------------------------------------------------------- slurm script

SLURM_NAME = re.compile(r'[A-Za-z0-9_.,-]+')  # a partition (or a comma list of them) or an account

# The solve command (placeholders {target} and {aedt}). Modeled on working AEDT
# runs under Slurm, adapted for HFSS Driven Modal:
#   $AEDT_LAUNCH     Ansys' Slurm launcher + `srun -n 1 -N 1 --cpu-bind=none
#                    --mem-per-cpu=0`: AEDT starts as a job step inside the
#                    allocation without being pinned to one core or capped by the
#                    step's memory (set by AEDT_ENV_SNIPPET; empty when the
#                    launcher is not installed -> plain `ansysedt`)
#   -ng -monitor     no GUI, progress on stdout
#   -waitforlicense  queue for a license instead of failing
#   -distributed     spread the frequency points and parametric variations over
#                    the tasks (no effect with 1 task)
#   -machinelist     host:tasks:cores from the Slurm allocation (MACHINES_SNIPPET)
#   -batchoptions    project folder, a scratch TempDirectory (removed at exit) and
#                    the HPC license type (Pool by default; `export
#                    AEDT_LICENSE_TYPE=Pack` in the setup commands for HPC Packs)
DEFAULT_COMMAND = (
    '$AEDT_LAUNCH "${AEDT_BIN:-ansysedt}" -ng -monitor -waitforlicense '
    '-distributed "includeTypes=Variations,Frequencies" '
    '-machinelist list="$AEDT_MACHINES" '
    '-batchoptions "\'Desktop/ProjectDirectory\'=\'$PWD\' \'TempDirectory\'=\'$AEDT_TEMP\' '
    '\'HPCLicenseType\'=\'${AEDT_LICENSE_TYPE:-Pool}\'" '
    '-batchsolve {target}{aedt}'
)

# AEDT's machine list (host:tasks:cores,...) from what Slurm allocated: every
# node of the job, its tasks and tasks x CPUs per task, so one node or many,
# one task or several, the solve uses what the job got.
MACHINES_SNIPPET = '\n'.join([
    'TASKS_PER_NODE=${SLURM_NTASKS_PER_NODE:-$(( ${SLURM_NTASKS:-1} / ${SLURM_JOB_NUM_NODES:-1} ))}',
    '[ "$TASKS_PER_NODE" -ge 1 ] 2>/dev/null || TASKS_PER_NODE=1',
    'CPUS_PER_TASK=${SLURM_CPUS_PER_TASK:-1}',
    'AEDT_MACHINES=$(scontrol show hostnames "$SLURM_JOB_NODELIST" 2>/dev/null | '
    'awk -v t="$TASKS_PER_NODE" -v c="$CPUS_PER_TASK" '
    '\'{printf "%s%s:%d:%d", (NR > 1 ? "," : ""), $1, t, t * c}\')',
    '[ -n "$AEDT_MACHINES" ] || AEDT_MACHINES="localhost:$TASKS_PER_NODE:$(( TASKS_PER_NODE * CPUS_PER_TASK ))"',
    'echo "AEDT machines: $AEDT_MACHINES"',
    # One task = one AEDT engine = one frequency point at a time: say so in the log when many cores sit in one task.
    'if [ "$(( TASKS_PER_NODE * ${SLURM_JOB_NUM_NODES:-1} ))" -le 1 ] && [ "$CPUS_PER_TASK" -ge 16 ]; then',
    '  echo "NOTE: 1 task, so AEDT solves one frequency point at a time ($CPUS_PER_TASK CPUs only speed up each solve). '
    'To solve points in parallel give the job several tasks, e.g. 8 tasks x 8 CPUs."',
    'fi',
])

# What AEDT needs from the environment to run under Slurm (working AEDT job
# scripts set the same): its MPI wrapper (starts remote engines with srun, since ssh between
# nodes is usually not allowed), the common prefix, no lock files, a scratch
# TempDirectory that is removed when the job ends (also on failure) together
# with stale project locks. The AEDT install is found from `ansysedt` on the
# PATH (the module loaded by the setup commands), so nothing is site specific
# here. Runs after the setup commands; safe under `set -e` when ansysedt is
# missing (the solve command then fails with a clear "command not found").
AEDT_ENV_SNIPPET = '\n'.join([
    'AEDT_BIN=$(command -v ansysedt 2>/dev/null) || AEDT_BIN=""',
    'AEDT_ROOT=""',
    '[ -z "$AEDT_BIN" ] || AEDT_ROOT=$(dirname "$(readlink -f "$AEDT_BIN")")',
    'if [ -n "$AEDT_ROOT" ]; then',
    '  export ANSYSEM_GENERIC_MPI_WRAPPER="$AEDT_ROOT/schedulers/scripts/utils/slurm_srun_wrapper.sh"',
    '  export ANSYSEM_COMMON_PREFIX="$AEDT_ROOT/common"',
    'fi',
    'export ANSOFT_PASS_DEBUG_ENV_TO_REMOTE_ENGINES=1',
    'export ANSYS_LOCK=OFF',
    'AEDT_TEMP="$SLURM_SUBMIT_DIR/.aedt_tmp_${SLURM_JOB_ID:-$$}"',
    'mkdir -p "$AEDT_TEMP"',
    "trap 'rm -rf \"$AEDT_TEMP\"; rm -f ./*.aedt.lock' EXIT",
    'AEDT_LAUNCH=""',
    'AEDT_LAUNCHER="$AEDT_ROOT/schedulers/scripts/utils/ansysedt_launcher.sh"',
    'if [ -n "$AEDT_ROOT" ] && [ -x "$AEDT_LAUNCHER" ] && command -v srun >/dev/null 2>&1; then',
    '  AEDT_LAUNCH="$AEDT_LAUNCHER /usr/bin/env srun --overcommit --export=ALL -n 1 -N 1 --cpu-bind=none --mem-per-cpu=0"',
    'fi',
])

# The resource options (opts key -> #SBATCH flag); each only when set.
RESOURCE_FLAGS = [('nodes', 'nodes'), ('ntasks', 'ntasks'), ('ntasks_per_node', 'ntasks-per-node'),
                  ('cpus', 'cpus-per-task'), ('mem', 'mem'), ('mem_per_cpu', 'mem-per-cpu'),
                  ('gpus', 'gpus'), ('gpus_per_node', 'gpus-per-node')]

MEM_RE = re.compile(r'^\d+[KMGT]?$', re.I)
# a GPU count, optionally with its type (Slurm's --gpus=[type:]count): 2, a100:2
GPU_RE = re.compile(r'^([A-Za-z0-9_.-]+:)?[1-9]\d*$')
TIME_RE = re.compile(r'^(\d+-)?\d+(:\d{1,2}){0,2}$')


def check_resources(opts: dict) -> list[str]:
    """What is wrong with a job's resource settings (the page checks the
    same, plus the partition's node sizes): cores (CPUs per task, tasks or
    tasks per node) and memory (per node or per CPU, not both) are needed;
    counts are whole numbers > 0, memory like 32G, time like 04:00:00 or
    1-00:00:00."""
    def val(k):
        v = opts.get(k)
        return '' if v is None else str(v).strip()

    out = []
    for k, label in (('nodes', 'Nodes'), ('ntasks', 'Tasks'), ('ntasks_per_node', 'Tasks per node'),
                     ('cpus', 'CPUs per task')):
        if val(k) and not (val(k).isdigit() and int(val(k)) > 0):
            out.append(f'{label} must be a whole number above 0 (got {val(k)!r}).')
    for k, label in (('gpus', 'GPUs'), ('gpus_per_node', 'GPUs per node')):
        if val(k) and not GPU_RE.match(val(k)):
            out.append(f'{label} must be a count above 0, optionally with its type (2, a100:2; got {val(k)!r}).')
    if not any(val(k) for k in ('cpus', 'ntasks', 'ntasks_per_node')):
        out.append('Say how many cores the job needs: CPUs per task (and/or tasks, tasks per node).')
    if not val('mem') and not val('mem_per_cpu'):
        out.append('Say how much memory the job needs: memory per node or memory per CPU.')
    if val('mem') and val('mem_per_cpu'):
        out.append('Set memory per node or memory per CPU, not both (Slurm takes only one).')
    for k, label in (('mem', 'Memory per node'), ('mem_per_cpu', 'Memory per CPU')):
        if val(k) and not MEM_RE.match(val(k)):
            out.append(f'{label} must be a whole number with an optional K/M/G/T unit, like 32G (got {val(k)!r}).')
    if val('time') and not TIME_RE.match(val('time')):
        out.append(f'Time limit must look like 04:00:00 or 1-00:00:00 (got {val("time")!r}).')
    n, t, tpn = (int(val(k)) if val(k).isdigit() else None for k in ('nodes', 'ntasks', 'ntasks_per_node'))
    if n and t and tpn and t > n * tpn:
        out.append(f'{t} tasks do not fit on {n} node(s) x {tpn} tasks per node.')
    if n and t and t < n:
        out.append(f'{t} task(s) cannot spread over {n} nodes; use at least one task per node.')
    return out


def script_head(opts: dict, default_name: str) -> list[str]:
    """The lines every job script starts with: the #SBATCH header (the job name, `default_name` when `opts` has none,
    partition, account, time, the resources, the output files, extra_sbatch), then `set -e`, the cd to the submit
    folder and the setup lines. HpcError when check_resources finds a problem."""
    problems = check_resources(opts)
    if problems:
        raise HpcError('Fix the job settings: ' + ' '.join(problems))

    def val(k):
        v = opts.get(k)
        return '' if v is None else str(v).strip()

    lines = ['#!/bin/bash']

    def sb(flag, value):
        if value not in (None, ''):
            if any(c in str(value) for c in '\r\n'):  # a line break would add lines of its own to the script
                raise HpcError(f'Fix the job settings: the {flag} must be one line.')
            text = str(value)
            if re.search(r'''[\s"'#\\]''', text):
                # sbatch splits a directive at whitespace, starts a comment at '#' and groups text in quotes
                # (get_argument in Slurm's sbatch.c), so such a value is written in double quotes.
                text = '"' + text.replace('\\', '\\\\').replace('"', '\\"') + '"'
            lines.append(f'#SBATCH --{flag}={text}')

    for key in ('partition', 'account'):  # Slurm names: letters, digits, _ . , - (a comma list of partitions)
        if opts.get(key) not in (None, '') and not SLURM_NAME.fullmatch(str(opts[key])):
            raise HpcError(f'Fix the job settings: {opts[key]!r} is not a Slurm {key} name (letters, digits, _ . , - only).')
    sb('job-name', opts.get('job_name') or default_name)
    sb('partition', opts.get('partition'))
    sb('account', opts.get('account'))
    sb('time', opts.get('time') or '04:00:00')
    for key, flag in RESOURCE_FLAGS:
        sb(flag, val(key))
    lines.append('#SBATCH --output=slurm-%j.out')
    lines.append('#SBATCH --error=slurm-%j.err')  # stderr apart from stdout
    for extra in (opts.get('extra_sbatch') or '').splitlines():
        if extra.strip():
            lines.append(extra.strip() if extra.strip().startswith('#SBATCH') else f'#SBATCH {extra.strip()}')
    lines += ['', 'set -e', 'cd "$SLURM_SUBMIT_DIR"']
    lines += [ln for ln in (opts.get('setup') or '').splitlines() if ln.strip()]
    return lines


def slurm_script(opts: dict, aedt_name: str) -> str:
    """The job script for one AEDT batch solve. `opts` (all optional):
    job_name, partition, account, time, the resources - nodes, ntasks,
    ntasks_per_node, cpus (per task), mem (per node) or mem_per_cpu - each
    written only when set, extra_sbatch (lines), setup (lines run before the
    solve, e.g. module load), command (with {aedt} and {target}
    placeholders; $AEDT_MACHINES is the machine list), solve_target
    ('Design:Nominal:Setup', blank = every setup of every design)."""
    lines = script_head(opts, Path(aedt_name).stem)
    lines += MACHINES_SNIPPET.splitlines()
    lines += AEDT_ENV_SNIPPET.splitlines()
    target = (opts.get('solve_target') or '').strip()
    # Plain replacement, not str.format: the command is shell and has ${...}.
    cmd = ((opts.get('command') or DEFAULT_COMMAND)
           .replace('{target}', f'{shlex.quote(target)} ' if target else '')
           .replace('{aedt}', shlex.quote(aedt_name)))
    lines += ['echo "AEDT batch solve started $(date)"', cmd, 'echo "AEDT batch solve finished $(date)"']
    return '\n'.join(lines) + '\n'


# ---------------------------------------------------------------- session

# ---------------------------------------------------------------- host keys

# The host key algorithms that a known key of each type answers to: an RSA key is stored as ssh-rsa and signs with
# rsa-sha2-512 / rsa-sha2-256 too.
_KEY_ALGORITHMS = {'ssh-rsa': ('rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa')}


def known_hosts_name(host: str, port: int) -> str:
    """The host's name in known_hosts: ``host`` on port 22, else ``[host]:port`` (as OpenSSH writes it)."""
    return host if int(port) == 22 else f'[{host}]:{port}'


def fingerprint(key) -> str:
    """The key's SHA256 fingerprint as OpenSSH shows it (``ssh-keygen -lf``): ``SHA256:`` and unpadded base64."""
    import base64
    import hashlib

    return 'SHA256:' + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode('ascii').rstrip('=')


def _known_hosts():
    """The host keys of ``~/.ssh/known_hosts`` and the app's own file (a file paramiko cannot read is left out)."""
    import paramiko

    known = paramiko.HostKeys()
    for f in (Path.home() / '.ssh' / 'known_hosts', KNOWN_HOSTS):
        if f.is_file():
            try:
                known.load(str(f))
            except Exception:
                pass
    return known


def _open_agent():
    """The user's SSH agent (paramiko.Agent), or None when none runs or QUDES_HPC_NO_AGENT is set."""
    if os.environ.get('QUDES_HPC_NO_AGENT'):
        return None
    try:
        import paramiko

        return paramiko.Agent()
    except Exception:
        return None


def _prefer_known_key_types(transport, host: str, port: int) -> None:
    """Ask the server only for host key types already known for it, so it cannot answer with a type the user has never
    seen (and get asked about as an unknown host). Nothing known, or no known type this paramiko speaks: unchanged."""
    stored = _known_hosts().lookup(known_hosts_name(host, port)) or {}
    wanted = {alg for name in stored for alg in _KEY_ALGORITHMS.get(name, (name,))}
    options = transport.get_security_options()
    usable = tuple(alg for alg in options.key_types if alg in wanted)
    if usable:
        options.key_types = usable


class Shell:
    """Another shell on a login (a terminal tab of its own): its own channel with a pty on the login's transport - no
    new login - with its own scrollback and listeners ({'type': 'output', 'data'} events). Lives until it is closed
    (its tab closed) or the shell exits; the login's own shell is not one of these."""

    def __init__(self, transport, size: tuple[int, int], on_end: Callable[['Shell'], None]):
        self.chan = transport.open_session()
        self.chan.get_pty(term='xterm-256color', width=size[0], height=size[1])
        self.chan.invoke_shell()
        self.scrollback = bytearray()
        self._listeners: list[Callable[[dict], None]] = []
        self._lock = threading.Lock()
        self._on_end = on_end
        threading.Thread(target=self._pump, daemon=True).start()

    def add_listener(self, fn):
        with self._lock:
            self._listeners.append(fn)
        if self.scrollback:
            fn({'type': 'output', 'data': self.scrollback.decode('utf-8', 'replace')})

    def remove_listener(self, fn):
        with self._lock:
            if fn in self._listeners:
                self._listeners.remove(fn)

    def _output(self, text: str):
        self.scrollback += text.encode('utf-8', 'replace')
        del self.scrollback[: max(0, len(self.scrollback) - SCROLLBACK_BYTES)]
        for fn in list(self._listeners):
            try:
                fn({'type': 'output', 'data': text})
            except Exception:
                pass

    def _pump(self):
        try:
            while True:
                data = self.chan.recv(32768)
                if not data:
                    break
                self._output(data.decode('utf-8', 'replace'))
        except Exception:
            pass
        self._output('\r\n[shell closed]\r\n')
        self._on_end(self)

    def send(self, data: str):
        self.chan.send(data.encode('utf-8'))

    def resize(self, cols: int, rows: int):
        try:
            self.chan.resize_pty(width=max(20, int(cols)), height=max(5, int(rows)))
        except Exception:
            pass

    def close(self):
        try:
            self.chan.close()
        except Exception:
            pass


class Session:
    """The login to one cluster. Listeners (web terminals) get
    {'type': 'output' | 'prompt' | 'status', ...} events (a prompt is a host-key or key-passphrase question)."""

    def __init__(self):
        self.state = 'disconnected'  # connecting | auth | connected | error
        self.message = ''
        self.host = self.user = None
        self.port = 22
        self.transport = None
        self.shell = None
        self._listeners: list[Callable[[dict], None]] = []
        self._lock = threading.Lock()
        self._answer: dict | None = None
        self._answer_ready = threading.Event()
        self._pending_prompt: dict | None = None
        self._scrollback = bytearray()
        self._size = (120, 32)
        self._password: str | None = None
        self._attempt = 0  # counts logins started and Disconnects: a login thread whose number is old has been canceled
        self._handshake = None  # the transport of the login in progress, which Disconnect closes
        self.since = 0.0  # when the last login started: of several connected, the latest is the default
        self.shells: dict[str, Shell] = {}  # the other terminal tabs' shells by id (open_shell)
        self._exec_slots = threading.BoundedSemaphore(EXEC_CHANNELS)

    # ---- events
    def add_listener(self, fn):
        with self._lock:
            self._listeners.append(fn)
        fn(self.status())
        if self._scrollback:
            fn({'type': 'output', 'data': self._scrollback.decode('utf-8', 'replace')})
        if self._pending_prompt:
            fn(self._pending_prompt)

    def remove_listener(self, fn):
        with self._lock:
            if fn in self._listeners:
                self._listeners.remove(fn)

    def _emit(self, event: dict):
        for fn in list(self._listeners):
            try:
                fn(event)
            except Exception:
                pass

    def _set_state(self, state, message=''):
        self.state, self.message = state, message
        self._emit(self.status())

    def status(self) -> dict:
        return {'type': 'status', 'state': self.state, 'message': self.message, 'host': self.host, 'user': self.user,
                'port': self.port, 'shells': list(self.shells)}

    def _output(self, text: str):
        data = text.encode('utf-8', 'replace')
        self._scrollback += data
        del self._scrollback[: max(0, len(self._scrollback) - SCROLLBACK_BYTES)]
        self._emit({'type': 'output', 'data': text})

    # ---- prompts relayed to the browser
    def _ask(self, title: str, instructions: str, prompts: list[tuple[str, bool]]) -> list[str]:
        """Relay a question to the page and wait for its answer. The prompt carries a new id, and only an answer that
        names it counts (answer), so an answer meant for an earlier prompt cannot answer this one."""
        with self._lock:
            self._answer = None
            self._answer_ready.clear()
            self._pending_prompt = {'type': 'prompt', 'id': uuid.uuid4().hex, 'title': title,
                                    'instructions': instructions,
                                    'prompts': [{'text': p, 'echo': bool(e)} for p, e in prompts]}
        self._set_state('auth', 'Waiting for your answer')
        self._emit(self._pending_prompt)
        try:
            if not self._answer_ready.wait(PROMPT_TIMEOUT_S):
                raise HpcError('Timed out waiting for an answer to the login prompt.')
            answer = self._answer or {}
            if answer.get('cancel'):
                raise HpcError('Login canceled.')
            values = list(answer.get('answers') or [])
            return (values + [''] * len(prompts))[: len(prompts)]
        finally:
            self._pending_prompt = None
            self._answer = None

    def answer(self, answers: list[str] | None = None, cancel: bool = False, prompt_id=ANY_PROMPT) -> bool:
        """Answer (or cancel) the prompt waiting now. `prompt_id` must be that prompt's id (the web terminal sends it);
        the app's own calls (Disconnect) leave it out. No prompt waiting, or another prompt's id: ignored, False."""
        with self._lock:
            pending = self._pending_prompt
            if pending is None or (prompt_id is not ANY_PROMPT and prompt_id != pending.get('id')):
                return False
            self._answer = {'answers': answers or [], 'cancel': cancel}
            self._answer_ready.set()
            return True

    # ---- connect / disconnect
    def connect(self, host: str, port: int, user: str, key_path: str | None = None, password: str | None = None):
        # claimed in the same locked step as the check: a double click or a second tab cannot start a second login
        # (two logins at once, and a transport left behind when the first is overwritten)
        with self._lock:
            if self.state in ('connecting', 'auth', 'connected'):
                raise HpcError('Already connected (or connecting) - disconnect first.')
            self.state = 'connecting'
            self._attempt += 1
            attempt = self._attempt
            self._password = password or None
        self.host, self.user, self.port = host, user, int(port or 22)
        self.since = time.time()
        self._scrollback.clear()
        threading.Thread(target=self._connect, args=(host, int(port or 22), user, key_path, attempt),
                         daemon=True).start()

    def _connect(self, host, port, user, key_path, attempt=None):
        """Log in (on its own thread). `attempt` is the number connect gave this login: once Disconnect (or a newer
        login) has moved the count on, the login stops at its next step, closes its transport and changes nothing."""
        import paramiko

        if attempt is None:  # called directly (tests): this is the login in progress
            attempt = self._attempt

        def still_wanted():
            if self._attempt != attempt:
                raise LoginCanceled('Login canceled.')

        if self._attempt != attempt:  # disconnected before this thread started
            return
        self._set_state('connecting', f'Connecting to {host}:{port} ...')
        self._output(f'\r\nConnecting to {user}@{host}:{port} ...\r\n')
        t = None
        try:
            sock = socket.create_connection((host, port), timeout=20)
            t = paramiko.Transport(sock)
            with self._lock:  # only while this is the login in progress: never over a newer login's handshake
                if self._attempt == attempt:
                    self._handshake = t
            still_wanted()
            _prefer_known_key_types(t, host, port)
            t.start_client(timeout=20)
            still_wanted()
            self._check_host_key(host, port, t.get_remote_server_key())
            still_wanted()
            self._authenticate(t, user, key_path)
            still_wanted()
            t.set_keepalive(30)
            chan = t.open_session()
            chan.get_pty(term='xterm-256color', width=self._size[0], height=self._size[1])
            chan.invoke_shell()
            with self._lock:  # in one step with the check: a Disconnect now cannot be missed
                still_wanted()
                self.transport, self.shell = t, chan
                if self._handshake is t:
                    self._handshake = None
            self._set_state('connected', f'Connected to {host}')
            threading.Thread(target=self._pump, args=(chan,), daemon=True).start()
            _poller.start()
        except Exception as exc:
            if t is not None and t is not self.transport:  # a half-open login is not self.transport yet
                try:
                    t.close()
                except Exception:
                    pass
            with self._lock:
                if self._handshake is t:
                    self._handshake = None
                current_login = self._attempt == attempt
            if current_login:  # a canceled login leaves the session to Disconnect (or to the newer login)
                msg = str(exc) or type(exc).__name__
                self._output(f'\r\n\x1b[31m{msg}\x1b[0m\r\n')
                self._close_transport()
                self._set_state('error', msg)
        finally:
            with self._lock:
                if self._attempt == attempt:
                    self._password = None

    def _check_host_key(self, host, port, key):
        """Accept the server's host key only when it is the one known for this host and port, or the user (or the site's
        published fingerprint) vouches for a host seen the first time; refuse a changed key or a key of another type.

        The keys come from OpenSSH's ``~/.ssh/known_hosts`` (hashed entries too) and the app's own file; a host on another
        port than 22 is ``[host]:port`` there, as in OpenSSH, so its keys are separate.
        """
        name = known_hosts_name(host, port)
        stored = _known_hosts().lookup(name) or {}
        fp = fingerprint(key)
        if stored:
            if key.get_name() not in stored:
                raise HpcError(f'{name} is known with a {", ".join(sorted(stored))} host key, but it offered a '
                               f'{key.get_name()} key ({fp}). Refusing to connect - check with the HPC admins.')
            if stored[key.get_name()] != key:
                raise HpcError(f'Host key for {name} has CHANGED ({fp}). Refusing to connect - check with the HPC '
                               'admins, then remove the old entry from known_hosts.')
            return
        from backend.services import site_config

        published = site_config.host_fingerprints(host, port)
        if published:
            if fp not in published:
                raise HpcError(f'The host key of {name} ({fp}) is not one the site configuration lists for it. '
                               'Refusing to connect - check with the HPC admins.')
            self._output(f'Host key {fp} matches the site configuration.\r\n')
        else:
            (ans,) = self._ask('Unknown host', f"The authenticity of host '{name}' can't be established.\r\n"
                               f'{key.get_name()} key fingerprint is {fp}.\r\n'
                               'Answer yes only if it matches the fingerprint your HPC admins publish for this host.',
                               [('Continue connecting (yes/no)? ', True)])
            if ans.strip().lower() not in ('yes', 'y'):
                raise HpcError('Host key not accepted.')
        KNOWN_HOSTS.parent.mkdir(parents=True, exist_ok=True)
        with open(KNOWN_HOSTS, 'a', encoding='utf-8') as fh:
            fh.write(f'{name} {key.get_name()} {key.get_base64()}\n')

    def _authenticate(self, t, user, key_path):
        import paramiko

        try:
            t.auth_none(user)
            return
        except paramiko.BadAuthenticationType as exc:
            allowed = list(exc.allowed_types)
        except paramiko.SSHException:
            allowed = ['publickey', 'keyboard-interactive', 'password']

        if key_path and 'publickey' in allowed:
            key = self._load_key(Path(key_path).expanduser())
            allowed = t.auth_publickey(user, key) or []  # partial success lists what's still needed
            self._output('Public key accepted.\r\n')
        elif 'publickey' in allowed:
            allowed = self._try_agent(t, user, allowed)
            if t.is_authenticated():
                return

        used = {'password': False}

        def handler(title, instructions, prompt_list):
            if not prompt_list:
                return []
            if not all(_is_password(p, e) for p, e in prompt_list):
                raise HpcError(MORE_THAN_PASSWORD)
            # The password typed on the page, once: a second ask means it was wrong.
            if self._password and not used['password']:
                used['password'] = True
                pw, self._password = self._password, None
                return [pw] * len(prompt_list)
            raise HpcError('Password not accepted - check it and connect again.' if used['password']
                           else NO_PASSWORD)

        tries = 0
        while not t.is_authenticated():
            tries += 1
            if tries > 4:
                raise HpcError('Authentication failed.')
            if 'keyboard-interactive' in allowed:
                allowed = t.auth_interactive(user, handler) or []
            elif 'password' in allowed:
                if not self._password:
                    raise HpcError('Password not accepted - check it and connect again.' if used['password']
                                   else NO_PASSWORD)
                pw, self._password = self._password, None
                used['password'] = True
                allowed = t.auth_password(user, pw) or []
            else:
                raise HpcError(f'No supported login method (server offers: {", ".join(allowed) or "none"}).')

    def _try_agent(self, t, user, allowed: list[str]) -> list[str]:
        """Log in with a key of the user's SSH agent (ssh-agent, or the OpenSSH agent service on Windows) when no key
        file was chosen: at most AGENT_KEYS keys, each signing in the agent, so no key or passphrase passes through the
        app. Returns what the server still allows (the given list when no agent key was accepted)."""
        import paramiko

        agent = _open_agent()
        if agent is None:
            return allowed
        try:
            for key in list(agent.get_keys())[:AGENT_KEYS]:
                try:
                    rest = t.auth_publickey(user, key) or []
                except paramiko.AuthenticationException:
                    continue
                self._output('Logged in with a key from the SSH agent.\r\n' if not rest
                             else 'SSH agent key accepted.\r\n')
                return rest
        except paramiko.SSHException:
            pass
        finally:
            try:
                agent.close()
            except Exception:
                pass
        return allowed

    def run_quiet(self, cmd: str, timeout: float = 30) -> str:
        rc, out, _ = self.run(cmd, timeout)
        return out if rc == 0 else ''

    def _load_key(self, path: Path):
        import paramiko

        if not path.is_file():
            raise HpcError(f'Key file not found: {path}')
        try:
            return paramiko.PKey.from_path(str(path))
        except (paramiko.PasswordRequiredException, TypeError):
            # paramiko 5 lets cryptography's TypeError ('... password was not provided') through for an encrypted key
            (pp,) = self._ask('Key passphrase', '', [(f'Passphrase for {path.name}: ', False)])
            # positional: the argument is `passphrase` in paramiko 4 and `password` in 5; cryptography wants bytes
            return paramiko.PKey.from_path(str(path), pp.encode('utf-8'))

    def _pump(self, chan):
        try:
            while True:
                data = chan.recv(32768)
                if not data:
                    break
                self._output(data.decode('utf-8', 'replace'))
        except Exception:
            pass
        if self.shell is chan:
            self._output('\r\n[connection closed]\r\n')
            self._close_transport()
            self._set_state('disconnected', 'Connection closed')

    def _close_transport(self):
        for sh in list(self.shells.values()):
            sh.close()
        self.shells.clear()
        for obj in (self.shell, self.transport):
            try:
                if obj is not None:
                    obj.close()
            except Exception:
                pass
        self.shell = self.transport = None

    def disconnect(self):
        """End the login, also one still in progress: its handshake is closed (which wakes paramiko from waiting on the
        server), a question it waits on is canceled, and the password it was given is dropped."""
        with self._lock:
            self._attempt += 1
            handshake, self._handshake = self._handshake, None
            self._password = None
        self.answer(cancel=True)
        if handshake is not None:
            try:
                handshake.close()
            except Exception:
                pass
        self._close_transport()
        self._set_state('disconnected', 'Disconnected')

    # ---- terminal I/O
    def send(self, data: str):
        if self.shell is not None:
            self.shell.send(data.encode('utf-8'))

    def resize(self, cols: int, rows: int):
        self._size = (max(20, int(cols)), max(5, int(rows)))
        if self.shell is not None:
            try:
                self.shell.resize_pty(width=self._size[0], height=self._size[1])
            except Exception:
                pass

    # ---- more shells on the same login (terminal tabs)
    def open_shell(self, shell_id: str) -> Shell:
        """The shell of terminal tab `shell_id`, opened on this login the first time it is asked for."""
        def too_many():
            return HpcError(
                f'{self.host} already has {len(self.shells)} more shells open on this login '
                f'({", ".join(self.shells)}) - the most there can be, so the cluster keeps channels for commands '
                'and transfers. Close one you do not need first.')

        with self._lock:
            sh = self.shells.get(shell_id)
            if sh is not None:
                return sh
            if len(self.shells) >= MAX_SHELLS:
                raise too_many()
            transport = self._require()
        # the channel is opened outside the lock (its retries can wait seconds): the other tabs' terminals, which add and
        # remove listeners under the same lock, do not freeze meanwhile
        new = self._channel(lambda: Shell(transport, self._size, self._shell_ended))
        with self._lock:
            sh = self.shells.get(shell_id)
            if sh is None and len(self.shells) >= MAX_SHELLS:
                sh, err = None, too_many()
            else:
                err = None
            if sh is None and err is None:
                self.shells[shell_id] = sh = new
                new = None
        if new is not None:  # another socket opened this tab's shell meanwhile, or the limit was reached: not needed
            try:
                new.close()
            except Exception:  # noqa: BLE001 - only tidying up
                pass
        if err is not None:
            raise err
        if new is None and self.shells.get(shell_id) is sh:
            self._emit(self.status())
        return sh

    def close_shell(self, shell_id: str) -> None:
        with self._lock:
            sh = self.shells.pop(shell_id, None)
        if sh is not None:
            sh.close()
            self._emit(self.status())

    def _shell_ended(self, sh: Shell) -> None:
        with self._lock:
            ids = [k for k, v in self.shells.items() if v is sh]
            for k in ids:
                del self.shells[k]
        if ids:
            self._emit(self.status())

    # ---- helpers on the same login
    def _require(self):
        if self.transport is None or not self.transport.is_authenticated():
            raise HpcError('Not connected to the HPC - connect first.')
        return self.transport

    def _channel(self, open_fn):
        """open_fn() on this login, retried a few times when the cluster refuses the channel: an SSH server allows only so
        many channels on one login at once (sshd MaxSessions, often 10) - the login's shell, every terminal tab, every
        transfer and command in flight - and the short commands free theirs again in a moment. Still refused: HpcError."""
        import paramiko

        for wait in (*CHANNEL_RETRY_S, None):
            try:
                return open_fn()
            except paramiko.ChannelException as exc:
                if wait is None:
                    raise HpcError(
                        f'{self.host} refused another SSH channel on this login ({exc.text or exc}): too many are open at '
                        f'once - the shell, {len(self.shells)} more terminal tab(s), transfers and commands. Close a '
                        'terminal tab you do not need, or try again in a moment.') from exc
                time.sleep(wait)

    def run(self, cmd: str, timeout: float = 60) -> tuple[int, str, str]:
        # the app's own commands share a few channels: many at once (the page's queue, accounts, nodes, the poller) would
        # use up what the cluster allows on the login and leave nothing for a transfer or a terminal tab
        import paramiko

        with self._exec_slots:
            chan = self._channel(self._require().open_session)
            chan.settimeout(timeout)
            try:
                chan.exec_command(cmd)
                rc, out, err = _drain(chan, time.monotonic() + timeout, cmd)
            except (socket.timeout, TimeoutError) as exc:  # a busy controller: squeue / sinfo / du past the timeout
                raise HpcError(f'{self.host} did not answer within {timeout:.0f} s ({cmd.split()[0] if cmd.split() else cmd}). '
                               'The cluster may be busy: try again in a moment.') from exc
            except (paramiko.SSHException, EOFError) as exc:  # the login dropped
                raise HpcError(f'The connection to {self.host} dropped ({exc}). Connect again.') from exc
            finally:
                chan.close()
        return rc, out.decode('utf-8', 'replace'), err.decode('utf-8', 'replace')

    def sftp(self):
        import paramiko

        transport = self._require()
        return self._channel(lambda: paramiko.SFTPClient.from_transport(transport))


def _drain(chan, deadline: float, cmd: str) -> tuple[int, bytes, bytes]:
    """Read a command's standard output and error together until it exits: (exit code, output, error).

    Both streams are read as they arrive, so a command that writes much to one of them never stalls on the other, and
    the whole read ends at `deadline` (time.monotonic), however slowly the output trickles in. Standard error keeps its
    first RUN_ERROR_MAX bytes and the rest is read and dropped.

    Raises
    ------
    TimeoutError
        When the command has not ended by `deadline`.
    HpcError
        When its standard output is longer than RUN_OUTPUT_MAX bytes.
    """
    out, err = bytearray(), bytearray()
    pause = 0.001
    while True:
        got = False
        while chan.recv_ready():
            out += chan.recv(65536)
            got = True
            if len(out) > RUN_OUTPUT_MAX:
                name = cmd.split()[0] if cmd.split() else cmd
                raise HpcError(f'{name} printed more than {RUN_OUTPUT_MAX // 2**20} MB; the app stopped reading it.')
        while chan.recv_stderr_ready():
            data = chan.recv_stderr(65536)
            err += data[:max(0, RUN_ERROR_MAX - len(err))]
            got = True
        if chan.exit_status_ready() and (chan.eof_received or chan.closed) and not (chan.recv_ready()
                                                                                    or chan.recv_stderr_ready()):
            return chan.recv_exit_status(), bytes(out), bytes(err)
        if got:
            pause = 0.001
            continue
        if time.monotonic() > deadline:
            raise TimeoutError
        time.sleep(pause)
        pause = min(pause * 2, 0.05)


def _is_password(text: str, echo: bool) -> bool:
    return not echo and 'password' in (text or '').lower()


LIVE_STATES = ('connecting', 'auth', 'connected')
HOST_HEADER = 'x-qudes-hpc-host'  # the cluster a request is for (several logged in at once)
_sessions: dict[str, Session] = {}
_sessions_lock = threading.Lock()
_host: contextvars.ContextVar[str | None] = contextvars.ContextVar('qudes_hpc_host', default=None)


def host_key(host: str | None) -> str:
    return (host or '').strip().lower()


def session_for(host: str | None) -> Session:
    """The login to `host` (made, not connected, the first time it is asked for)."""
    with _sessions_lock:
        return _sessions.setdefault(host_key(host), Session())


def sessions() -> list[Session]:
    with _sessions_lock:
        return list(_sessions.values())


def current() -> Session:
    """The login of the host in use (`using`), else the one connected - of several the last connected - else the
    last one tried."""
    host = _host.get()
    if host:
        return session_for(host)
    every = sessions()
    live = [s for s in every if s.state in LIVE_STATES]
    if live or every:
        return max(live or every, key=lambda s: s.since)
    return session_for('')


def use_host(host: str | None) -> contextvars.Token:
    """Make `host` the one in use for the rest of this context (a request); '' / None: the default (current)."""
    return _host.set(host_key(host) or None)


@contextlib.contextmanager
def using(host: str | None):
    token = use_host(host)
    try:
        yield current()
    finally:
        _host.reset(token)


def statuses() -> list[dict]:
    """The status of every host logged in to (or tried) since the start, in the order they were first used."""
    return [s.status() for s in sessions() if s.host]


class _Current:
    """`session`: the Session of the host in use (current) - attribute access goes to it."""

    def __getattr__(self, name):
        return getattr(current(), name)

    def __setattr__(self, name, value):
        setattr(current(), name, value)


session = _Current()


def _thread(fn, *args) -> None:
    """Run fn(*args) in a background thread on the login in use now (it stays on that host)."""
    host = current().host

    def run():
        with using(host):
            fn(*args)

    threading.Thread(target=run, daemon=True).start()


def wrong_port(job: dict, s: 'Session') -> str | None:
    """Why the job cannot be acted on over login `s`: the login is to another port of the job's host name (a job of an
    older record, which has no port, matches any). None when it is the job's own login."""
    if job.get('port') and s.host and int(s.port) != int(job['port']):
        return (f"The job was submitted over {job.get('host')} port {job['port']}, but the login to {s.host} is on port "
                f'{s.port}. Log in on port {job["port"]} to work with it.')
    return None


def on_job_host(fn):
    """fn(job_id, ...) runs on the login the job was submitted over (its host and port)."""
    @functools.wraps(fn)
    def wrapper(job_id, *args, **kwargs):
        job = get_job(job_id)
        with using(job.get('host')) as s:
            reason = wrong_port(job, s)
            if reason:
                raise HpcError(reason)
            return fn(job_id, *args, **kwargs)
    return wrapper


MAX_LIST = 2000


def listdir(path: str) -> dict:
    """One remote folder (SFTP): {'path' (absolute), 'parent', 'entries':
    [{name, dir, size, mtime}], 'truncated'} - folders first, then files, by
    name; hidden (dot) entries left out."""
    sftp = session.sftp()
    try:
        home = _remote_home(sftp)
        target = _expand(path or '~', home) if (path or '').strip() else home
        try:
            target = sftp.normalize(target)
            attrs = sftp.listdir_attr(target)
        except OSError as exc:
            raise HpcError(f'Cannot open {target} on the cluster: {exc.strerror or exc}') from exc
        entries = []
        for a in attrs:
            if a.filename.startswith('.'):
                continue
            is_dir = stat.S_ISDIR(a.st_mode or 0)
            if not is_dir and stat.S_ISLNK(a.st_mode or 0):
                try:  # a link to a folder browses like one
                    is_dir = stat.S_ISDIR(sftp.stat(posixpath.join(target, a.filename)).st_mode or 0)
                except OSError:
                    pass
            entries.append({'name': a.filename, 'dir': is_dir, 'size': None if is_dir else a.st_size,
                            'mtime': a.st_mtime})
        entries.sort(key=lambda e: (not e['dir'], e['name'].lower()))
        return {'path': target, 'parent': posixpath.dirname(target) if target != '/' else None,
                'entries': entries[:MAX_LIST], 'truncated': len(entries) > MAX_LIST}
    finally:
        sftp.close()


def mkdir(parent: str, name: str) -> str:
    """A new folder `name` inside `parent` (absolute); its path."""
    name = (name or '').strip()
    if not name or '/' in name or name in ('.', '..'):
        raise HpcError('Give the new folder a plain name (no slashes).')
    sftp = session.sftp()
    try:
        path = posixpath.join(_expand(parent, _remote_home(sftp)), name)
        try:
            sftp.mkdir(path)
        except OSError as exc:
            raise HpcError(f'Cannot create {path}: {exc.strerror or exc}') from exc
        return path
    finally:
        sftp.close()


_transfer_lock = threading.Lock()  # one file transfer at a time over a login (its SSH channels are few)


def _transfer_paths(local: str, remote: str) -> Path:
    """Check both ends of a transfer before anything is opened, and return the local path.

    A blank or relative local path is refused because it resolves against the backend's working directory (the app
    folder), which would upload the app folder. A blank remote path is refused because it means the home
    folder, which is never meant.
    """
    if not (local or '').strip():
        raise HpcError('Give the local file or folder as an absolute path (it was empty).')
    if not (remote or '').strip():
        raise HpcError('Give the cluster file or folder (it was empty).')
    path = Path(local).expanduser()
    if not path.is_absolute():
        raise HpcError(f'Give the local file or folder as an absolute path, not {local!r}.')
    return path


def put_files(local: str, remote: str) -> dict:
    """Upload a local file, or a folder with everything in it, to `remote` on the cluster (SFTP over the login's own
    session: one channel, full speed). Remote folders are made as needed. `local` must be an absolute path (after ``~``
    is expanded) and neither path may be blank. {'files', 'bytes', 'remote'}."""
    src = _transfer_paths(local, remote)
    if not src.exists():
        raise HpcError(f'No such local file or folder: {src}')
    with _transfer_lock:
        sftp = session.sftp()
        try:
            dest = _expand(remote, _remote_home(sftp))
            files = [src] if src.is_file() else sorted(p for p in src.rglob('*') if p.is_file())
            done = 0
            for f in files:
                target = dest if src.is_file() else posixpath.join(dest, f.relative_to(src).as_posix())
                _makedirs(sftp, posixpath.dirname(target))
                sftp.put(str(f), target)
                done += f.stat().st_size
            return {'files': len(files), 'bytes': done, 'remote': dest}
        except OSError as exc:
            raise HpcError(f'Upload to {remote} failed: {exc.strerror or exc}') from exc
        finally:
            sftp.close()


def get_files(remote: str, local: str, exclude: list[str] | None = None) -> dict:
    """Download a remote file, or a folder with everything in it, to `local` (SFTP over the login's own session).
    `local` must be an absolute path (after ``~`` is expanded). `exclude`: glob patterns of names left out (for example ``'*.msh'``).
    {'files', 'bytes', 'local'}."""
    out = _transfer_paths(local, remote)
    with _transfer_lock:
        sftp = session.sftp()
        try:
            src = _expand(remote, _remote_home(sftp))
            try:
                attr = sftp.stat(src)
            except OSError as exc:
                raise HpcError(f'No such file or folder on the cluster: {src}') from exc
            size = [0]

            def on_bytes(n):
                size[0] += n

            # Everything lands inside `out` (a folder) or next to it (one file), through .part files (_get_file).
            if stat.S_ISDIR(attr.st_mode or 0):
                count = _download_tree(sftp, src, out, on_bytes, root=out, exclude=exclude)
            elif stat.S_ISREG(attr.st_mode or 0):
                if out.is_dir():
                    name = posixpath.basename(src)
                    if not safe_name(name):
                        raise HpcError(f'{name!r} is not a file name this computer can keep; give the local file name.')
                    out = out / name
                out.parent.mkdir(parents=True, exist_ok=True)
                _get_file(sftp, src, out, on_bytes, root=out.parent)
                count = 1
            else:
                raise HpcError(f'{src} is neither a file nor a folder (a pipe, socket or device); nothing was copied.')
            return {'files': count, 'bytes': size[0], 'local': str(out)}
        except OSError as exc:
            raise HpcError(f'Download of {remote} failed: {exc.strerror or exc}') from exc
        finally:
            sftp.close()


def _makedirs(sftp, path: str) -> None:
    parts, cur = [p for p in path.split('/') if p], '/' if path.startswith('/') else ''
    for p in parts:
        cur = posixpath.join(cur, p) if cur else p
        try:
            sftp.stat(cur)
        except OSError:
            sftp.mkdir(cur)


# What the logged-in user has on the cluster, in one round trip: home, the
# scratch folders, the Slurm accounts (default first), the user's fairshare in
# each (sshare: 0-1, higher starts sooner), their project folders and the
# partitions. The partitions are read from the cluster, never from the site
# config. They are the ones the user may submit to (partition_access: each
# partition's AllowAccounts / AllowGroups / DenyAccounts from scontrol against
# the user's accounts and Unix groups, since a cluster can open a partition to
# one group only), narrowed to those of the user's associations when these
# name partitions, or sinfo's list when scontrol is not there. The scratch and
# project folders are looked for under the usual roots, which site.json's
# probe_roots can replace (user_info_script). Tagged lines, so missing
# commands just leave their part empty.
USER_INFO_SCRIPT = r"""
echo "HOME=$HOME"
for d in /scratch*/"$USER"; do [ -d "$d" ] && echo "SCRATCH=$d"; done
def=$(sacctmgr -nP show user "$USER" format=defaultaccount 2>/dev/null | head -n1)
[ -n "$def" ] && echo "DEFACCT=$def"
accts=$( (sacctmgr -nP show assoc user="$USER" format=account 2>/dev/null
          sshare -h -U -u "$USER" -o Account 2>/dev/null) | tr -d ' ' | grep -v '^$' | sort -u)
sshare -h -P -U -u "$USER" -o Account,FairShare 2>/dev/null |
  awk -F'|' '{gsub(/ /, "", $1); gsub(/ /, "", $2); if ($1 != "" && $2 != "") print "FS=" $1 "=" $2}'
for a in $accts; do
  echo "ACCT=$a"
  for d in /project*/"$a"; do [ -d "$d" ] && echo "PROJ=$a=$d"; done
done
sacctmgr -nP show assoc user="$USER" format=partition 2>/dev/null | tr -d ' ' | grep -v '^$' | sort -u | sed 's/^/APART=/'
sinfo -h -o '%P' 2>/dev/null | awk '!seen[$0]++' | sed 's/^/PART=/'
echo "GROUPS=$(id -Gn 2>/dev/null)"
scontrol show partition -o 2>/dev/null | sed 's/^/SPART=/'
true
"""
# Who owns a folder under each kind of root, as the script names it.
_PROBE_OWNERS = {'scratch': '"$USER"', 'project': '"$a"'}
# A probe root: an absolute path of plain characters and glob wildcards, nothing else the shell would read.
_PROBE_ROOT = re.compile(r'^/[A-Za-z0-9_.*?/-]*$')


def user_info_script(roots: dict | None = None) -> str:
    """Return USER_INFO_SCRIPT looking for the scratch and project folders under the site's own roots.

    Parameters
    ----------
    roots : dict, optional
        ``{'scratch': [glob, ...], 'project': [glob, ...]}``, as site_config gives it. A kind that is missing, empty
        or the same as DEFAULT_PROBE_ROOTS keeps the script's own roots.

    Returns
    -------
    str
        The script. It is USER_INFO_SCRIPT itself when nothing changes.

    Raises
    ------
    HpcError
        When a root is not an absolute path of plain characters and glob wildcards.
    """
    roots = roots or {}
    script = USER_INFO_SCRIPT
    for kind, owner in _PROBE_OWNERS.items():
        given = [str(root) for root in roots.get(kind) or []]
        default = DEFAULT_PROBE_ROOTS[kind]
        if not given or given == default:
            continue
        for root in given:
            if not _PROBE_ROOT.match(root):
                raise HpcError(f'Invalid {kind} folder root in site.json: {root!r}.')
        globs = ' '.join(f'{root.rstrip("/")}/{owner}' for root in given)
        script = script.replace(f'for d in {default[0]}/{owner}; do', f'for d in {globs}; do')
    return script


def parse_user_info(out: str) -> dict:
    """USER_INFO_SCRIPT's output -> {'accounts': [...] (default first),
    'default_account', 'fairshare': {account: 0-1}, 'storage': [{name, path,
    kind}]} - storage named by the top folder (home, scratch2) or, for a
    project, its account. An account sshare lists more than once (several
    clusters) keeps its first fairshare; one it does not list has none."""
    home, default, accounts, scratch, projects, fairshare = None, None, [], [], [], {}
    assoc_parts, all_parts, default_part, groups, rules = [], [], None, [], []
    for line in out.splitlines():
        key, _, val = line.strip().partition('=')
        if not val:
            continue
        if key == 'HOME':
            home = val
        elif key == 'SCRATCH':
            scratch.append(val)
        elif key == 'DEFACCT':
            default = val
        elif key == 'ACCT' and val not in accounts:
            accounts.append(val)
        elif key == 'FS':
            acct, _, value = val.partition('=')
            try:
                fairshare.setdefault(acct, float(value))
            except ValueError:
                pass
        elif key == 'PROJ':
            acct, _, path = val.partition('=')
            projects.append((acct, path))
        elif key == 'APART' and val not in assoc_parts:
            assoc_parts.append(val)
        elif key == 'GROUPS':
            groups = val.split()
        elif key == 'SPART':
            rules.append(dict(f.split('=', 1) for f in val.split() if '=' in f))
        elif key == 'PART':
            name = val.rstrip('*')
            if val.endswith('*'):
                default_part = name
            if name and name not in all_parts:
                all_parts.append(name)
    if default and default in accounts:
        accounts.remove(default)
    if default:
        accounts.insert(0, default)
    partitions = all_parts
    if rules:  # scontrol: the partitions open to this user, the cluster's default among them
        partitions = [r['PartitionName'] for r in rules if r.get('PartitionName') and partition_access(r, accounts, groups)]
        default_part = next((r['PartitionName'] for r in rules if r.get('Default') == 'YES'), default_part)
    if assoc_parts:  # the associations name partitions: only those
        partitions = [p for p in partitions if p in assoc_parts] or assoc_parts

    def top(path):
        return path.strip('/').split('/')[0] or path

    storage, seen = [], set()
    places = (([(top(home), home, 'home')] if home else [])
              + [(top(p), p, 'scratch') for p in scratch] + [(a, p, 'project') for a, p in projects])
    for name, path, kind in places:
        if path in seen:
            continue
        seen.add(path)
        if any(x['name'] == name for x in storage):
            name = f'{name} ({path})'
        storage.append({'name': name, 'path': path, 'kind': kind, 'exists': True})
    return {'accounts': accounts, 'default_account': default or (accounts[0] if accounts else None),
            'fairshare': {a: v for a, v in fairshare.items() if a in accounts}, 'storage': storage,
            'partitions': partitions,
            'default_partition': default_part if default_part in partitions else None}


def partition_access(rule: dict, accounts: list[str], groups: list[str]) -> bool:
    """May this user submit to the partition `rule` (one line of scontrol show partition -o, as a dict)? Its
    AllowAccounts and AllowGroups ('ALL' or comma lists) must each let one of the user's accounts / Unix groups in, and
    DenyAccounts must not hold every one of their accounts. A hidden or inactive partition is not offered."""
    def names(key):
        v = rule.get(key)
        return None if v in (None, '', 'ALL', '(null)') else set(v.split(','))

    if rule.get('Hidden') == 'YES' or rule.get('State') == 'INACTIVE':
        return False
    allow_acct, allow_grp, deny = names('AllowAccounts'), names('AllowGroups'), names('DenyAccounts')
    if allow_acct is not None and not allow_acct & set(accounts):
        return False
    if allow_grp is not None and not allow_grp & set(groups):
        return False
    if deny is not None and accounts and set(accounts) <= deny:
        return False
    return True


def user_info(extra: list[dict] | None = None, roots: dict | None = None) -> dict:
    """Return the logged-in user's accounts and storage places.

    Parameters
    ----------
    extra : list of dict, optional
        Extra storage places of the site config, ``[{name, path?}]``, resolved like `storage`. Each one not already
        found is added with kind ``'config'``.
    roots : dict, optional
        The site's folder roots for the scratch and project folders, as `user_info_script` takes them.

    Returns
    -------
    dict
        What `parse_user_info` reads from the cluster, with the extra storage places added to ``storage``.
    """
    session._require()
    info = parse_user_info(session.run_quiet(user_info_script(roots), timeout=60))
    if extra:
        have = {x['path'] for x in info['storage']}
        names = {x['name'] for x in info['storage']}
        for x in storage(extra):
            if x['path'] not in have and x['name'] not in names:
                info['storage'].append({**x, 'kind': 'config'})
    return info


# Who uses the user's accounts: squeue for the jobs running or waiting now,
# sacct for the jobs of the last USAGE_DAYS days (one row per job, steps left
# out). Tagged lines; {accounts} is a comma list of checked names.
USAGE_DAYS = 7
ACCOUNT_USAGE_SCRIPT = r"""
squeue -h -A {accounts} -o '%a|%u|%T' 2>/dev/null | sed 's/^/NOW=/'
since=$(date -d '{days} days ago' +%Y-%m-%dT%H:%M:%S 2>/dev/null)
[ -n "$since" ] && sacct -n -X -P -a -A {accounts} -S "$since" -E now -o Account,User,State 2>/dev/null | sed 's/^/WEEK=/'
echo "DONE=1"
true
"""
_ACCOUNT_RE = re.compile(r'^[A-Za-z0-9_.-]{1,64}$')


def parse_account_usage(out: str, accounts: list[str]) -> dict:
    """ACCOUNT_USAGE_SCRIPT's output -> {account: {'now': [{user, running,
    pending}], 'recent': [{user, jobs}], 'recent_jobs': n, 'now_jobs': n}},
    users with the most jobs first. Accounts are matched without case (Slurm
    lower-cases them); rows for other accounts are ignored."""
    by_lower = {a.lower(): a for a in accounts}
    now: dict[str, dict[str, dict]] = {a: {} for a in accounts}
    recent: dict[str, dict[str, int]] = {a: {} for a in accounts}
    for line in out.splitlines():
        key, _, val = line.strip().partition('=')
        parts = [x.strip() for x in val.split('|')]
        if key not in ('NOW', 'WEEK') or len(parts) < 3:
            continue
        acct = by_lower.get(parts[0].lower())
        user, state = parts[1], parts[2].upper()
        if not acct or not user:
            continue
        if key == 'NOW':
            row = now[acct].setdefault(user, {'user': user, 'running': 0, 'pending': 0})
            if state.startswith('RUN'):
                row['running'] += 1
            elif state.startswith('PEND'):
                row['pending'] += 1
        else:
            recent[acct][user] = recent[acct].get(user, 0) + 1
    out_ = {}
    for a in accounts:
        rows_now = sorted(now[a].values(), key=lambda r: (-(r['running'] + r['pending']), r['user']))
        rows_recent = sorted(({'user': u, 'jobs': n} for u, n in recent[a].items()), key=lambda r: (-r['jobs'], r['user']))
        out_[a] = {'now': rows_now, 'recent': rows_recent,
                   'now_jobs': sum(r['running'] + r['pending'] for r in rows_now),
                   'recent_jobs': sum(r['jobs'] for r in rows_recent)}
    return out_


def account_usage(accounts: list[str]) -> dict:
    """Who is using each of `accounts` right now (running / pending jobs per
    user) and in the last USAGE_DAYS days (jobs per user), read on the
    cluster in one round trip: {'days', 'accounts': {...}} (parse_account_usage).
    What sacct shows of other users' jobs depends on the cluster's Slurm
    settings; a cluster that hides them gives only the user's own."""
    session._require()
    accounts = [a.strip() for a in accounts if a and a.strip()]
    bad = [a for a in accounts if not _ACCOUNT_RE.match(a)]
    if bad:
        raise HpcError(f'Invalid account name: {bad[0]!r}.')
    if not accounts:
        return {'days': USAGE_DAYS, 'accounts': {}}
    script = ACCOUNT_USAGE_SCRIPT.replace('{accounts}', shlex.quote(','.join(accounts))).replace('{days}', str(USAGE_DAYS))
    return {'days': USAGE_DAYS, 'accounts': parse_account_usage(session.run_quiet(script, timeout=60), accounts)}


def storage(entries: list[dict]) -> list[dict]:
    """The site config's storage places resolved on the cluster:
    [{name, path, exists}]. A 'path' may use {user}; without one the first
    existing of /<name>/<user>, /project/<name>, /<name>."""
    session._require()
    user = session.user or ''
    tried: list[tuple[str, list[str]]] = []
    for e in entries:
        if e.get('path'):
            cands = [e['path'].replace('{user}', user)]
        else:
            n = e['name']
            cands = [f'/{n}/{user}', f'/project/{n}', f'/{n}']
        tried.append((e['name'], cands))
    # One round trip: every candidate that exists.
    flat = sorted({c for _, cs in tried for c in cs if not c.startswith('~')})
    found = set()
    if flat:
        out = session.run_quiet('for d in ' + ' '.join(shlex.quote(c) for c in flat)
                                + '; do [ -d "$d" ] && echo "$d"; done; true')
        found = {ln.strip() for ln in out.splitlines() if ln.strip()}
    res = []
    for name, cands in tried:
        hit = next((c for c in cands if c in found or c.startswith('~')), None)
        res.append({'name': name, 'path': hit or cands[0], 'exists': hit is not None})
    return res


# ---------------------------------------------------------------- jobs

_jobs_lock = threading.Lock()


_PARTITION_RE = re.compile(r'^[A-Za-z0-9_.-]{1,64}$')
_DURATION_RE = re.compile(r'^(?:(\d+)-)?(\d+)(?::(\d+))?(?::(\d+))?$')
MAX_QUEUE_JOBS = 300  # per-job rows returned to the page


def slurm_duration(text: str) -> int | None:
    """Slurm's time format in seconds: D-HH:MM:SS, D-HH:MM, D-HH, HH:MM:SS,
    MM:SS or MM (squeue prints HH:MM:SS / D-HH:MM:SS). None for UNLIMITED,
    INFINITE, N/A, NOT_SET or anything unreadable."""
    m = _DURATION_RE.match((text or '').strip())
    if not m:
        return None
    days, a, b, c = m.groups()
    parts = [int(x) for x in (a, b, c) if x is not None]
    if days is not None:  # D-HH[:MM[:SS]]
        h, mi, s = (parts + [0, 0])[:3]
        return int(days) * 86400 + h * 3600 + mi * 60 + s
    if len(parts) == 3:
        return parts[0] * 3600 + parts[1] * 60 + parts[2]
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    return parts[0] * 60  # a bare number is minutes


def simulate_queue(capacity: int | None, running: list[tuple[int | None, int]],
                   pending: list[tuple[int | None, int]], my_cpus: int = 1) -> dict:
    """When would the cores free up for a job submitted now?

    Model ("normal scheduling", deliberately simple): the partition has
    `capacity` cores; running jobs hold theirs until their time left runs out
    (a None time left = never); the pending jobs, in priority order, start
    one after another (no queue jumping) as soon as enough cores are free and
    hold them for their full time limit; the new job queues behind them and
    needs `my_cpus` cores. Every job is assumed to use its whole time limit,
    but most finish early, so the times are UPPER bounds. Memory, GPUs,
    reservations and backfill are ignored.

    running = [(seconds left | None, cpus)], pending = [(limit seconds | None,
    cpus)]. Returns seconds from now: start_s (None when the capacity is
    unknown or held forever by UNLIMITED jobs), done_s (all running and waiting jobs finished; None when the
    capacity is unknown and jobs are waiting).
    """
    ends = [left for left, _ in running if left is not None]
    known_limits = [lim for lim, _ in pending if lim is not None]
    fallback = max(known_limits) if known_limits else 0  # an UNLIMITED pending job: assume the longest seen
    done = max(ends, default=0)
    if not capacity:
        return {'start_s': None, 'done_s': None if pending else done}
    releases = [(left, cpus) for left, cpus in running if left is not None]
    heapq.heapify(releases)
    free = capacity - sum(cpus for _, cpus in running)
    t = 0

    def start(cpus: int) -> int | None:
        nonlocal t, free
        cpus = min(max(cpus, 1), capacity)
        while free < cpus and releases:
            end, freed = heapq.heappop(releases)
            t = max(t, end)
            free += freed
        if free < cpus:  # the cores are held by jobs that never end (UNLIMITED)
            return None
        free -= cpus
        return t

    for limit, cpus in pending:
        s = start(cpus)
        if s is None:
            continue  # never starts
        end = s + (fallback if limit is None else limit)
        heapq.heappush(releases, (end, min(max(cpus, 1), capacity)))
        done = max(done, end)
    return {'start_s': start(my_cpus), 'done_s': done}


_NODE_FIELD = re.compile(r'(\w+)=(.*?)(?= \w+=|$)')


def parse_nodes(out: str) -> list[dict]:
    """`scontrol show node -o` (one line per node) -> [{name, partitions, arch, cpus, cpus_alloc, memory_mb,
    memory_alloc_mb, gpus: [{type, count}], features, state}]. A value may hold spaces (OS=Linux 5.14 ...): a field
    runs to the next ' key='."""
    def num(v):
        try:
            return int(float(v))
        except (TypeError, ValueError):
            return None

    nodes = []
    for line in out.splitlines():
        f = dict(_NODE_FIELD.findall(line.strip()))
        if not f.get('NodeName'):
            continue
        gpus = []
        for g in (f.get('Gres') or '').split(','):
            parts = g.split('(')[0].split(':')  # gpu:h200:1, gpu:2, gpu:a100:2(S:0-1)
            if parts[0] == 'gpu' and len(parts) >= 2:
                count = num(parts[-1])
                gpus.append({'type': parts[1] if len(parts) > 2 else '', 'count': count or 0})
        nodes.append({'name': f['NodeName'], 'partitions': [p for p in (f.get('Partitions') or '').split(',') if p],
                      'arch': f.get('Arch') or '', 'cpus': num(f.get('CPUTot')), 'cpus_alloc': num(f.get('CPUAlloc')),
                      'memory_mb': num(f.get('RealMemory')), 'memory_alloc_mb': num(f.get('AllocMem')), 'gpus': gpus,
                      'gpus_alloc': sum(num(m.group(1)) or 0 for m in re.finditer(r'gres/gpu=(\d+)', f.get('AllocTRES') or '')),
                      'features': [x for x in (f.get('AvailableFeatures') or '').split(',') if x and x != '(null)'],
                      'state': f.get('State') or ''})
    return nodes


def partition_nodes(partitions: list[str]) -> list[dict]:
    """The nodes of `partitions` as the cluster describes them right now (parse_nodes): what a job there runs on -
    its CPU architecture, cores, memory, GPUs and how much of each is in use. Read-only: sinfo + scontrol show node."""
    names = [p.strip() for p in partitions if p and p.strip()]
    bad = [p for p in names if not _PARTITION_RE.match(p)]
    if bad:
        raise HpcError(f'Invalid partition name: {bad[0]!r}.')
    if not names:
        return []
    q = shlex.quote(','.join(names))
    rc, out, err = session.run(f'nodes=$(sinfo -h -N -p {q} -o "%N" | sort -u | paste -sd, -); '
                               '[ -z "$nodes" ] || scontrol show node -o "$nodes"', timeout=60)
    if rc != 0:
        raise HpcError((err or out).strip() or f'scontrol failed (exit {rc}).')
    return parse_nodes(out)


def queue_ahead(partition: str, cpus: int = 1) -> dict:
    """How busy a partition's queue is right now: the jobs a job submitted
    at this moment would be waiting behind, and roughly how long that takes.

    `ahead` = jobs PENDING in the partition (a job array counts every task,
    like Slurm's own queue does); `running` = jobs RUNNING there. Slurm
    decides the real order by priority (fair-share, age, size), which cannot
    be known for a job that does not exist yet, so `ahead` is the number of
    jobs waiting for resources - an estimate, not a guaranteed position.

    Time (from squeue's time limit / time left and sinfo's core counts, see
    simulate_queue): `ahead_limit_total_s` / `ahead_limit_max_s` (time
    allocated to the waiting jobs), `running_left_max_s`, `start_eta_s` (wait
    until `cpus` cores are free for a new job) and `done_eta_s` (until every
    job ahead has finished). All are upper bounds - jobs usually end before
    their limit. `jobs` lists them (state, cpus, limit_s, left_s).
    Read once per call (squeue + sinfo); nothing polls it.
    """
    partition = (partition or '').strip()
    if not _PARTITION_RE.match(partition):
        raise HpcError(f'Invalid partition name: {partition!r}.')
    cpus = max(int(cpus or 1), 1)
    q = shlex.quote(partition)
    rc, out, err = session.run(f'squeue -h -r -p {q} --sort=-p -o "%T|%C|%l|%L"', timeout=30)
    if rc != 0:
        raise HpcError((err or out).strip() or f'squeue failed (exit {rc}).')
    jobs = []
    for line in out.splitlines():
        f = line.strip().split('|')
        if len(f) < 4 or f[0] not in ('PENDING', 'RUNNING'):
            continue
        jobs.append({'state': f[0], 'cpus': int(f[1]) if f[1].isdigit() else 1,
                     'limit_s': slurm_duration(f[2]), 'left_s': slurm_duration(f[3]) if f[0] == 'RUNNING' else None})
    running = [j for j in jobs if j['state'] == 'RUNNING']
    pending = [j for j in jobs if j['state'] == 'PENDING']
    for j in running:  # no time left given: the whole limit is the safe bound
        if j['left_s'] is None:
            j['left_s'] = j['limit_s']

    capacity = None
    rc, out, _ = session.run(f'sinfo -h -p {q} -o "%C"', timeout=30)  # cores allocated/idle/other/total
    if rc == 0:
        total = 0
        for line in out.splitlines():
            f = line.strip().split('/')
            if len(f) == 4 and all(x.isdigit() for x in f):
                total += int(f[3]) - int(f[2])  # down / drained cores are not usable
        capacity = total or None

    sim = simulate_queue(capacity, [(j['left_s'], j['cpus']) for j in running],
                         [(j['limit_s'], j['cpus']) for j in pending], cpus)
    limits = [j['limit_s'] for j in pending if j['limit_s'] is not None]
    lefts = [j['left_s'] for j in running if j['left_s'] is not None]
    return {'partition': partition, 'ahead': len(pending), 'running': len(running), 'cpus': cpus,
            'capacity_cpus': capacity, 'ahead_limit_total_s': sum(limits), 'ahead_limit_max_s': max(limits, default=0),
            'running_left_max_s': max(lefts, default=0), 'start_eta_s': sim['start_s'], 'done_eta_s': sim['done_s'],
            'unlimited': any(j['limit_s'] is None for j in jobs), 'jobs': jobs[:MAX_QUEUE_JOBS],
            'checked_at': time.time()}


def _load_jobs() -> list[dict]:
    try:
        return json.loads(JOBS_FILE.read_text(encoding='utf-8'))
    except OSError:
        return []
    except ValueError:
        # unreadable (a half-written file): kept aside, so the next save does not overwrite the job history
        try:
            JOBS_FILE.replace(JOBS_FILE.with_name(f'{JOBS_FILE.name}.unreadable-{int(time.time())}'))
        except OSError:
            pass
        return []


def _save_jobs(jobs: list[dict]):
    # rewritten often (progress of uploads and downloads) and read by the main backend too: never half written
    atomic.write_text(JOBS_FILE, json.dumps(jobs, indent=1))


def _add_job(job: dict) -> None:
    """A new job record, first in the list."""
    with _jobs_lock:
        jobs = _load_jobs()
        jobs.insert(0, job)
        _save_jobs(jobs)


def _update(job_id: str, **fields) -> dict:
    with _jobs_lock:
        jobs = _load_jobs()
        for j in jobs:
            if j['id'] == job_id:
                j.update(fields)
                _save_jobs(jobs)
                return j
    raise HpcError(f'Unknown HPC job {job_id}.')


def list_jobs() -> list[dict]:
    with _jobs_lock:
        return _load_jobs()


def get_job(job_id: str) -> dict:
    for j in list_jobs():
        if j['id'] == job_id:
            return j
    raise HpcError(f'Unknown HPC job {job_id}.')


def _remote_home(sftp) -> str:
    return sftp.normalize('.')


def _expand(path: str, home: str) -> str:
    path = (path or '').strip() or '~/aedt_runs'
    # A Windows path here is a cluster path that Git Bash rewrote on the way in (/project/x -> C:/Program Files/Git/
    # project/x); joined to home it would silently put the run in the home folder.
    if re.match(r'^[A-Za-z]:[\\/]', path) or '\\' in path:
        raise HpcError(f'Remote folder {path!r} is a Windows path, not a cluster path (a shell such as Git Bash may '
                       'have converted it; set MSYS_NO_PATHCONV=1).')
    if path == '~' or path.startswith('~/'):
        path = home + path[1:]
    return path if path.startswith('/') else posixpath.join(home, path)


def submit(aedt_path: str, remote_base: str, opts: dict, auto_fetch: bool = True) -> dict:
    """Upload the project, write the Slurm script and sbatch it. The upload
    runs in the background; the job record tracks progress."""
    aedt = Path(aedt_path)
    if not aedt.is_file() or aedt.suffix.lower() != '.aedt':
        raise HpcError(f'Not an .aedt project: {aedt}')
    if Path(f'{aedt}.lock').exists():
        raise HpcError(f'{aedt.name} is open in AEDT (a .lock file exists) - save and close it first, so the copy '
                       'sent to the HPC is complete.')
    slurm_script(opts, aedt.name)  # bad resource settings: say so before uploading
    session._require()
    job = {
        'id': uuid.uuid4().hex[:10], 'name': opts.get('job_name') or aedt.stem, 'local_aedt': str(aedt),
        'host': session.host, 'port': session.port, 'user': session.user, 'remote_dir': None, 'slurm_id': None,
        'state': 'UPLOADING', 'progress': 0.0, 'submitted_at': time.time(), 'finished_at': None,
        'elapsed': None, 'message': '', 'auto_fetch': bool(auto_fetch), 'fetch': None, 'opts': opts,
    }
    _add_job(job)
    _thread(_submit_worker, job['id'], aedt, remote_base, opts)
    return job


def _new_remote_dir(sftp, remote_base: str, stem: str) -> str:
    """Make the job's dated folder `<remote_base>/<stem>_<date>_<time>` on the cluster (`remote_base` as typed: ~ is
    the home, a relative path is under it); its path."""
    base = _expand(remote_base, _remote_home(sftp))
    remote_dir = posixpath.join(base, f"{stem}_{time.strftime('%Y%m%d_%H%M%S')}")
    rc, _, err = session.run(f'mkdir -p {shlex.quote(remote_dir)}')
    if rc:
        raise HpcError(f'mkdir failed: {err.strip()}')
    return remote_dir


def _sbatch(remote_dir: str, job_file: str) -> str:
    """Submit the job script `job_file` of `remote_dir`; its Slurm id."""
    rc, out, err = session.run(f'cd {shlex.quote(remote_dir)} && sbatch --parsable {job_file}')
    if rc:
        raise HpcError(f'sbatch failed: {(err or out).strip()}')
    return out.strip().split(';')[0]


def _submit_worker(job_id: str, aedt: Path, remote_base: str, opts: dict):
    try:
        sftp = session.sftp()
        try:
            remote_dir = _new_remote_dir(sftp, remote_base, aedt.stem)
            _update(job_id, remote_dir=remote_dir, message=f'Uploading {aedt.name}')
            size = max(aedt.stat().st_size, 1)
            last = [0.0]

            def progress(done, _total):
                if time.time() - last[0] > 1:
                    last[0] = time.time()
                    _update(job_id, progress=round(done / size, 3))

            sftp.put(str(aedt), posixpath.join(remote_dir, aedt.name), callback=progress)
            with sftp.open(posixpath.join(remote_dir, 'job.sh'), 'w') as fh:
                fh.write(slurm_script(opts, aedt.name))
        finally:
            sftp.close()
        slurm_id = _sbatch(remote_dir, 'job.sh')
        _update(job_id, slurm_id=slurm_id, state='PENDING', progress=1.0, queued_at=time.time(),
                message=f'Submitted as Slurm job {slurm_id}')
    except Exception as exc:
        _update(job_id, state='SUBMIT_FAILED', message=str(exc) or type(exc).__name__)


_MEM = re.compile(r'([\d.]+)\s*([KMGT])B?\b')
_STAGE_MEM = re.compile(r'\[PROFILE\]\s+(?P<stage>[A-Za-z][A-Za-z ]*?)\s*:.*?Max memory/process:\s*(?P<mem>[\d.]+\s*[KMGT])B?')
_SOLVE_MEM = re.compile(r'\[PROFILE\] Matrix Solve : .*? : Memory (?P<mem>[\d.]+\s*[KMGT])\b')
_UNIT_GB = {'K': 1 / 1024 ** 2, 'M': 1 / 1024, 'G': 1.0, 'T': 1024.0}


def _gb(text: str) -> float:
    m = _MEM.match(text.strip())
    return round(float(m.group(1)) * _UNIT_GB[m.group(2)], 2) if m else 0.0


def parse_peak_memory(text: str) -> dict:
    """What AEDT's [PROFILE] lines of a Slurm output say about memory: {'adaptive_gb', 'sweep_gb' (Max memory per
    process of the adaptive meshing and of the frequency sweep, from AEDT's summary), 'peak_solve_gb' (the biggest
    single matrix solve), 'node_gb' (RAM of the node AEDT ran on)}; each None when the log has no such line."""
    out = {'adaptive_gb': None, 'sweep_gb': None, 'peak_solve_gb': None, 'node_gb': None}
    solves = []
    for line in text.splitlines():
        m = _STAGE_MEM.search(line)
        if m:
            stage = m.group('stage').strip().lower()
            if stage == 'adaptive meshing':
                out['adaptive_gb'] = _gb(m.group('mem'))
            elif stage == 'frequency sweep':
                out['sweep_gb'] = _gb(m.group('mem'))
        m = _SOLVE_MEM.search(line)
        if m:
            solves.append(_gb(m.group('mem')))
        m = re.search(r'\[(\d+) MB\]: RAM:', line)
        if m and out['node_gb'] is None:
            out['node_gb'] = round(int(m.group(1)) / 1000, 1)
    out['peak_solve_gb'] = max(solves) if solves else None
    return out


@on_job_host
def peak_memory(job_id: str) -> dict:
    """The memory the job's AEDT solve used, read from its Slurm output on the cluster (a grep of the [PROFILE] lines,
    see parse_peak_memory). A new frequency sweep first rebuilds the mesh and matrix in a fresh AEDT process, so the
    adaptive-stage number - not the sweep's - is what each task needs."""
    job = get_job(job_id)
    if not job.get('remote_dir') or not job.get('slurm_id'):
        raise HpcError('The job has no Slurm output yet.')
    path = posixpath.join(job['remote_dir'], f"slurm-{job['slurm_id']}.out")
    rc, out, err = session.run(f'grep -h -E "Max memory/process|PROFILE\\] Matrix Solve|\\]: RAM:" {shlex.quote(path)}', timeout=60)
    if rc not in (0, 1):  # 1 = no matching line
        raise HpcError(f'Could not read {path}: {(err or out).strip()}')
    return parse_peak_memory(out)


def _require_settled(src: dict, before: str) -> None:
    """A finished job whose remote folder no other job is still working in - what a new sweep or a run again needs
    (`before` finishes the message for a job that has not finished yet)."""
    if not src.get('remote_dir'):
        raise HpcError('The job has no remote folder.')
    if src['state'] not in FINAL_STATES:
        raise HpcError(f"The job is {src['state']}: wait until it has finished before {before}.")
    if any(j.get('remote_dir') == src['remote_dir'] and j['state'] not in FINAL_STATES for j in list_jobs()):
        raise HpcError('Another job is still working in this folder on the cluster; wait for it to finish.')


def _remote_names(remote_dir: str) -> set[str]:
    """The names in a job's remote folder (SFTP)."""
    sftp = session.sftp()
    try:
        return set(sftp.listdir(remote_dir))
    except OSError as exc:
        raise HpcError(f'Cannot read {remote_dir} on the cluster ({exc}) - submit the project again.') from exc
    finally:
        sftp.close()


def _has_sweep(remote_dir: str, aedt_name: str, name: str) -> bool:
    """Does the project on the cluster have something named `name` (a grep for its $begin line)?"""
    _rc, out, _ = session.run(f"grep -c \"\\$begin '{name}'\" {shlex.quote(posixpath.join(remote_dir, aedt_name))}")
    return out.strip().isdigit() and int(out.strip()) > 0


@on_job_host
def resweep(job_id: str, design: str, setup: str, sweep: dict, opts: dict | None = None) -> dict:
    """A different frequency sweep for the project of a finished job, solved on the cluster from the converged
    solution already there (see services/resweep.py): no upload, the project and its .aedtresults stay where they
    are. `sweep` is {name, sweep_type, start, stop (GHz), points, save_fields}; `opts` overrides the Slurm settings of
    the first job (e.g. a shorter time limit). Returns the new job record, which shares the first job's remote
    folder, so downloading it brings back the project with the new sweep."""
    from backend.services import resweep as rs

    src = get_job(job_id)
    _require_settled(src, 'adding a sweep to its project')
    try:
        sw = rs.normalize_sweep(sweep)
    except rs.ResweepError as exc:
        raise HpcError(str(exc)) from exc
    if not design or not setup:
        raise HpcError('Choose the design and setup the sweep belongs to.')
    session._require()
    local = Path(src['local_aedt'])
    aedt_name, results_name = local.name, f'{local.stem}.aedtresults'
    remote_dir = src['remote_dir']
    names = _remote_names(remote_dir)
    for needed in (aedt_name, results_name):
        if needed not in names:
            raise HpcError(f'{needed} is missing from {remote_dir} on the cluster - submit the project again '
                           '(a new sweep needs the solved project and its .aedtresults there).')
    if _has_sweep(remote_dir, aedt_name, sw['name']):
        earlier = next((j for j in list_jobs() if j.get('remote_dir') == remote_dir
                        and (j.get('resweep') or {}).get('sweep', {}).get('name') == sw['name']), None)
        if earlier:
            raise HpcError(f"The project on the cluster already has the sweep {sw['name']}, added by the job "
                           f"'{earlier['name']}' ({earlier['state']}): use that job's Run again button to solve it again "
                           'with a different time limit, cores or memory, or pick another sweep name.')
        raise HpcError(f"The project on the cluster already has something named {sw['name']}: pick another sweep name.")

    merged = {**(src.get('opts') or {}), **(opts or {})}
    merged['job_name'] = f"{local.stem}_{sw['name']}"
    merged['solve_target'] = rs.solve_target(design, setup)
    solve_cmd = merged.get('command') or DEFAULT_COMMAND
    merged['command'] = rs.command(solve_cmd, sw['name'])
    script = slurm_script(merged, aedt_name)  # bad resource settings: say so before writing anything
    new_id = uuid.uuid4().hex[:10]
    job_file = f'job_{new_id}.sh'
    sftp = session.sftp()
    try:
        with sftp.open(posixpath.join(remote_dir, rs.SCRIPT_NAME), 'w') as fh:
            fh.write(rs.aedt_script(aedt_name, design, setup, sw))
        with sftp.open(posixpath.join(remote_dir, job_file), 'w') as fh:
            fh.write(script)
    finally:
        sftp.close()
    slurm_id = _sbatch(remote_dir, job_file)
    job = {
        'id': new_id, 'name': f"{src['name']} + {sw['name']}", 'local_aedt': src['local_aedt'],
        'host': session.host, 'port': session.port,
        'user': session.user, 'remote_dir': remote_dir, 'slurm_id': slurm_id, 'state': 'PENDING', 'progress': 1.0,
        'submitted_at': time.time(), 'queued_at': time.time(), 'finished_at': None, 'elapsed': None,
        'message': f'New sweep {sw["name"]} submitted as Slurm job {slurm_id} (nothing was uploaded)',
        'auto_fetch': False, 'fetch': None, 'opts': merged,
        'resweep': {'of': job_id, 'design': design, 'setup': setup, 'sweep': sw, 'solve_cmd': solve_cmd},
    }
    _add_job(job)
    return job


@on_job_host
def rerun(job_id: str, opts: dict | None = None) -> dict:
    """Run the sweep of a finished new-sweep job again - it timed out, ran out of memory or was canceled - with other
    Slurm settings (time limit, tasks, CPUs, memory). The project on the cluster already has the sweep (the first run
    added it), so nothing is added or uploaded: the new job checks the sweep is there and solves it. `opts` overrides the
    first run's Slurm settings. Returns the new job record (same remote folder)."""
    from backend.services import resweep as rs

    src = get_job(job_id)
    info = src.get('resweep')
    if not info:
        raise HpcError('This job did not add a sweep, so there is nothing to run again: submit a new sweep from the '
                       'job that solved the project.')
    _require_settled(src, 'running it again')
    session._require()
    local = Path(src['local_aedt'])
    aedt_name, results_name = local.name, f'{local.stem}.aedtresults'
    remote_dir = src['remote_dir']
    names = _remote_names(remote_dir)
    for needed in (aedt_name, results_name):
        if needed not in names:
            raise HpcError(f'{needed} is missing from {remote_dir} on the cluster - submit the project again.')
    name = info['sweep']['name']
    if not _has_sweep(remote_dir, aedt_name, name):
        raise HpcError(f'The project on the cluster does not have the sweep {name}: add it again with New '
                       'sweep on the job that solved the project.')
    merged = {**(src.get('opts') or {}), **(opts or {})}
    merged['job_name'] = f'{local.stem}_{name}'
    merged['solve_target'] = rs.solve_target(info['design'], info['setup'])
    merged['command'] = rs.rerun_command(info.get('solve_cmd') or DEFAULT_COMMAND, name)
    script = slurm_script(merged, aedt_name)  # bad resource settings: say so before writing anything
    new_id = uuid.uuid4().hex[:10]
    job_file = f'job_{new_id}.sh'
    sftp = session.sftp()
    try:
        with sftp.open(posixpath.join(remote_dir, job_file), 'w') as fh:
            fh.write(script)
    finally:
        sftp.close()
    slurm_id = _sbatch(remote_dir, job_file)
    base = re.sub(r' \(again\)$', '', src['name'])
    job = {
        'id': new_id, 'name': f'{base} (again)', 'local_aedt': src['local_aedt'],
        'host': session.host, 'port': session.port,
        'user': session.user, 'remote_dir': remote_dir, 'slurm_id': slurm_id, 'state': 'PENDING', 'progress': 1.0,
        'submitted_at': time.time(), 'queued_at': time.time(), 'finished_at': None, 'elapsed': None,
        'message': f'Sweep {name} submitted again as Slurm job {slurm_id} (nothing was uploaded)',
        'auto_fetch': False, 'fetch': None, 'opts': merged, 'resweep': {**info, 'rerun_of': job_id},
    }
    _add_job(job)
    return job


def _queue_wait(submit: str, start: str) -> int | None:
    """Seconds between Slurm's Submit and Start times of a job (both in the cluster's clock, so their difference
    does not depend on its time zone); None when it never started or the accounting does not say."""
    try:
        fmt = '%Y-%m-%dT%H:%M:%S'
        return max(0, int(time.mktime(time.strptime(start, fmt)) - time.mktime(time.strptime(submit, fmt))))
    except (ValueError, OverflowError):
        return None


_refresh_lock = threading.Lock()
_refresh_started = float('-inf')  # time.monotonic() when the last refresh began asking the cluster


def refresh() -> list[dict]:
    """Update Slurm states and start the automatic downloads of jobs that completed.

    Each host that is logged in gets one squeue for all its live jobs and, when some have left the queue, one sacct
    for those. Refreshes are coalesced: one runs at a time, and a caller that waited while another began after it
    asked takes that one's states instead of asking the cluster again. So all the requests (the poller, the page's
    Refresh, the assistant) that arrive while one refresh runs are answered by a single next one, and a refresh always
    reflects the cluster after it was asked."""
    global _refresh_started
    asked = time.monotonic()
    with _refresh_lock:
        if _refresh_started > asked:
            return list_jobs()
        _refresh_started = time.monotonic()
        by_host: dict[str, list[dict]] = {}
        for job in list_jobs():
            if job.get('slurm_id') and job['state'] not in FINAL_STATES and job.get('host'):
                by_host.setdefault(host_key(job['host']), []).append(job)
        for host, jobs in by_host.items():
            with using(host) as s:
                if s.transport is None:
                    continue
                jobs = [j for j in jobs if not wrong_port(j, s)]
                if jobs:
                    _refresh_jobs(jobs)
    return list_jobs()


def _in_order(ids) -> list[str]:
    return sorted(ids, key=lambda i: (len(i), i))


def _job_ids(ids) -> str:
    return ','.join(shlex.quote(i) for i in _in_order(ids))


def _squeue_rows(ids: list[str]) -> dict[str, tuple[str, str]] | None:
    """{Slurm id: (state, time used)} of the jobs squeue still lists; None when squeue failed.

    Slurm answers "Invalid job id" when a job it is asked about by itself has left the queue; asked about several, it
    lists the ones it knows. Should it refuse a list like that, each job is asked about on its own."""
    rc, out, err = session.run(f'squeue -h -j {_job_ids(ids)} -o "%i|%T|%M"', timeout=30)
    if rc != 0:
        if 'invalid job id' not in f'{out}{err}'.lower():
            return None
        if len(ids) == 1:
            return {}
        rows = {}
        for i in _in_order(ids):
            one = _squeue_rows([i])
            if one is None:
                return None
            rows.update(one)
        return rows
    rows = {}
    for line in out.splitlines():
        sid, state, used = ([part.strip() for part in line.split('|')] + ['', ''])[:3]
        if sid:
            rows.setdefault(sid, (state, used))
    return rows


def _refresh_jobs(jobs: list[dict]) -> None:
    """Refresh the live jobs of one host, whose login `session` is."""
    by_sid: dict[str, list[dict]] = {}
    for job in jobs:
        by_sid.setdefault(str(job['slurm_id']), []).append(job)
    try:
        rows = _squeue_rows(list(by_sid))
    except Exception as exc:
        for job in jobs:
            _update(job['id'], message=f'Status check failed: {exc}')
        return
    if rows is None:
        for job in jobs:
            _update(job['id'], message='Status check failed: squeue returned an error')
        return
    gone = []
    for sid, sid_jobs in by_sid.items():
        state, used = rows.get(sid, ('', ''))
        # squeue still lists a job for a few minutes after it ended (MinJobAge), as COMPLETED / FAILED ...: a final
        # state goes to sacct below, which records when it finished and starts the automatic download
        if not state or state in FINAL_STATES:
            gone.append(sid)
            continue
        for job in sid_jobs:
            started = {}
            if state != 'PENDING' and job.get('wait_s') is None:  # first seen started: how long it waited in the queue
                spent, queued = slurm_duration(used), job.get('queued_at') or job.get('submitted_at')
                if spent is not None and queued:
                    started['wait_s'] = max(0, int(time.time() - spent - queued))
            _update(job['id'], state=state, elapsed=used, **started)
    if gone:
        _settle(gone, by_sid)


def _settle(gone: list[str], by_sid: dict[str, list[dict]]) -> None:
    """The final state of the jobs that left the queue, from one sacct: when they finished, how long they waited, and
    the automatic download of those that completed."""
    try:
        rc, out, _ = session.run(f'sacct -n -X -P -j {_job_ids(gone)} -o JobID,State,Elapsed,Submit,Start',
                                 timeout=30)
    except Exception as exc:
        for sid in gone:
            for job in by_sid[sid]:
                _update(job['id'], message=f'Status check failed: {exc}')
        return
    rows = {}
    for line in (out.splitlines() if rc == 0 else []):
        sid, *rest = [part.strip() for part in line.split('|')]
        if sid:
            rows.setdefault(sid, (rest + ['', '', '', ''])[:4])
    for sid in gone:
        for job in by_sid[sid]:
            try:
                _settle_job(job, rows.get(sid))
            except Exception as exc:
                _update(job['id'], message=f'Status check failed: {exc}')


def _settle_job(job: dict, row: list[str] | None) -> None:
    if not row:
        _update(job['id'], message='Final state unknown: sacct gave no answer. Check the job on the cluster.')
        return
    state, elapsed, submit, start = row
    state = state.split()[0].rstrip('+') if state else ''
    if state not in FINAL_STATES:
        _update(job['id'], message=f'Final state unknown: sacct reports {state or "nothing"}. Check the job on the cluster.')
        return
    job = _update(job['id'], state=state, elapsed=elapsed, finished_at=time.time())
    if job.get('wait_s') is None:  # never seen running (it started and ended between two looks): Slurm knows
        wait = _queue_wait(submit, start)
        if wait is not None:
            job = _update(job['id'], wait_s=wait)
    if state == 'COMPLETED' and job.get('auto_fetch') and not job.get('fetch'):
        fetch(job['id'])


@on_job_host
def cancel(job_id: str) -> dict:
    job = get_job(job_id)
    if not job.get('slurm_id'):
        raise HpcError('The job has no Slurm id yet.')
    rc, out, err = session.run(f"scancel {shlex.quote(job['slurm_id'])}")
    if rc:
        raise HpcError(f'scancel failed: {(err or out).strip()}')
    return _update(job_id, message='Cancel requested')


@on_job_host
def log(job_id: str, lines: int = 200) -> dict:
    """The last `lines` lines of the job's Slurm output files in its remote
    folder: {'log': slurm-<id>.out, 'err': slurm-<id>.err, 'out_path', 'err_path'}.
    'log' is the text, or the reason it could not be read (e.g. not written
    yet). 'err' is None when there is no .err file. Before the job has a remote
    folder and a Slurm id both are empty. The page calls this again on Refresh
    - nothing polls it."""
    job = get_job(job_id)
    if not job.get('remote_dir') or not job.get('slurm_id'):
        return {'log': '', 'err': None, 'out_path': None, 'err_path': None}
    n = int(lines)
    out_path = posixpath.join(job['remote_dir'], f"slurm-{job['slurm_id']}.out")
    err_path = posixpath.join(job['remote_dir'], f"slurm-{job['slurm_id']}.err")
    rc, out, err = session.run(f'tail -n {n} {shlex.quote(out_path)}', timeout=30)
    text = out if rc == 0 else (err or out)
    rc, eout, eerr = session.run(f'tail -n {n} {shlex.quote(err_path)}', timeout=30)
    if rc == 0:
        err_text = eout
    else:  # no such file (the job has not written it yet); anything else is worth showing
        err_text = None if 'No such file' in (eerr or eout) else (eerr or eout)
    return {'log': text, 'err': err_text, 'out_path': out_path, 'err_path': err_path}


def _tree_bytes(path: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.stat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return total


def existing_downloads(job: dict, dest_dir: str | None) -> list[dict]:
    """What a download into `dest_dir` (None = next to the local project) would overwrite: the results
    folder, the .aedt and the saved Slurm log, as [{'name', 'path', 'kind' ('results'|'project'|'log'),
    'bytes', 'modified'}]. Only what exists is listed, so [] means nothing would be replaced."""
    local = Path(job['local_aedt'])
    stem = local.stem
    target = Path(dest_dir).expanduser() if dest_dir and str(dest_dir).strip() else local.parent
    out = []
    candidates = [(target / f'{stem}.aedtresults', 'results'), (target / local.name, 'project')]
    if job.get('slurm_id'):
        candidates.append((target / f"{stem}_slurm-{job['slurm_id']}.out", 'log'))
    for path, kind in candidates:
        if not path.exists():
            continue
        out.append({'name': path.name, 'path': str(path), 'kind': kind,
                    'bytes': _tree_bytes(path) if path.is_dir() else path.stat().st_size,
                    'modified': path.stat().st_mtime})
    return out


@on_job_host
def fetch_info(job_id: str, dest_dir: str | None = None) -> dict:
    """What a download would transfer, so the page can show the size and ask
    where to put it before anything is copied: {'bytes' (None if the size
    could not be read), 'remote_path', 'default_dir' (the local project's
    folder), 'name', 'existing' (what already exists in `dest_dir`, or in the
    default folder: see existing_downloads - the page asks "replace?" for it)}.
    One `du -sb` over ssh; nothing is downloaded."""
    job = get_job(job_id)
    if job.get('kind') == 'palace':
        from backend.services.palace import jobs as palace_jobs
        return palace_jobs.fetch_info(job_id, dest_dir)
    if not job.get('remote_dir'):
        raise HpcError('The job has no remote folder.')
    local = Path(job['local_aedt'])
    stem = local.stem
    results = posixpath.join(job['remote_dir'], f'{stem}.aedtresults')
    return {'bytes': _remote_size(job), 'remote_path': results, 'default_dir': str(local.parent), 'name': stem,
            'existing': existing_downloads(job, dest_dir)}


def _remote_size(job: dict) -> int | None:
    """Bytes a download of the job would transfer (results folder + solved .aedt), None if unreadable."""
    local = Path(job['local_aedt'])
    paths = [posixpath.join(job['remote_dir'], f'{local.stem}.aedtresults'), posixpath.join(job['remote_dir'], local.name)]
    rc, out, _err = session.run('du -sb ' + ' '.join(shlex.quote(p) for p in paths), timeout=120)
    sizes = []
    for line in out.splitlines():
        head = line.split('\t', 1)[0].strip()
        if head.isdigit():
            sizes.append(int(head))
    return sum(sizes) if sizes else None  # du still prints the sizes it could read when one path is missing


class FetchCanceled(Exception):
    """The user stopped a running download."""


_fetch_events: dict[str, threading.Event] = {}  # job id -> set when its running download should stop
_fetch_claim_lock = threading.Lock()


def claim_fetch(job_id: str) -> bool:
    """Whether a download of the job may start now, claimed in one locked step: the poller's refresh and the page's
    Refresh can both see a job finish, and must not start two downloads into one folder. The claim itself is the entry
    in _fetch_events (its worker removes it when it ends): the job's fetch state becomes 'running' only after the claim,
    so it cannot decide. A download marked running with no entry (the server restarted while it ran) is stale and may
    start again."""
    with _fetch_claim_lock:
        get_job(job_id)  # an unknown job raises here
        if job_id in _fetch_events:
            return False
        _fetch_events[job_id] = threading.Event()
        return True


def cancel_fetch(job_id: str) -> dict:
    """Stop a running download. The worker removes the partial files; the local project and results stay as they were."""
    job = get_job(job_id)
    event = _fetch_events.get(job_id)
    if (job.get('fetch') or {}).get('state') != 'running':
        raise HpcError('No download is running for this job.')
    if event is None:  # marked running, but no process runs it (a restart): mark it stopped
        return _update(job_id, fetch={**job['fetch'], 'state': 'cancelled', 'message': 'The download stopped when the app restarted'})
    event.set()
    return _update(job_id, fetch={**job['fetch'], 'message': 'Stopping the download'})


@on_job_host
def fetch(job_id: str, dest_dir: str | None = None) -> dict:
    """Download the solved project and its .aedtresults (in the background).

    Without `dest_dir` (or with the local project's own folder) they go next to
    the local project: the local .aedtresults is replaced only after the download
    completed and the local .aedt is kept as .aedt.pre_hpc. With another
    `dest_dir` the files are saved there instead and the local project is not
    touched."""
    job = get_job(job_id)
    if job.get('kind') == 'palace':
        from backend.services.palace import jobs as palace_jobs
        return palace_jobs.fetch(job_id, dest_dir)
    if not job.get('remote_dir'):
        raise HpcError('The job has no remote folder.')
    local = Path(job['local_aedt'])
    dest = Path(dest_dir).expanduser() if dest_dir and str(dest_dir).strip() else None
    if dest is not None and dest.resolve() == local.parent.resolve():
        dest = None
    if dest is None and Path(f'{local}.lock').exists():
        raise HpcError(f'{local.name} is open in AEDT locally - close it before fetching the results.')
    if dest is not None:
        if dest.exists() and not dest.is_dir():
            raise HpcError(f'{dest} is not a folder.')
        try:
            dest.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise HpcError(f'Cannot use {dest}: {exc}') from exc
    if not claim_fetch(job_id):  # one is running already
        return get_job(job_id)
    try:
        job = _update(job_id, fetch={'state': 'running', 'done_bytes': 0, 'total_bytes': None, 'started_at': time.time(),
                                     'message': 'Starting download',
                                     'dest_dir': str(dest if dest is not None else local.parent)})
        _thread(_fetch_worker, job, str(dest) if dest is not None else None)
    except BaseException:
        _fetch_events.pop(job_id, None)  # no worker will: the claim must not block the next download
        raise
    return job


MAX_FETCHES = 2  # job downloads running at once (each holds an SFTP channel of its login); the others wait their turn
_fetch_slots = threading.BoundedSemaphore(MAX_FETCHES)


@contextlib.contextmanager
def fetch_slot(stop: threading.Event, waiting: Callable[[], None]):
    """Hold one of the MAX_FETCHES download slots while the block runs. waiting() is called once if the download has to
    wait for a slot; a stop meanwhile raises FetchCanceled."""
    if not _fetch_slots.acquire(blocking=False):
        waiting()
        while not _fetch_slots.acquire(timeout=0.5):
            if stop.is_set():
                raise FetchCanceled()
    try:
        yield
    finally:
        _fetch_slots.release()


def _get_file(sftp, remote: str, local: Path, on_bytes, root: Path | None = None):
    """sftp.get that reports the bytes as they arrive (on_bytes(n) with n new bytes); on_bytes may raise to stop.

    The file arrives as ``<name>.part`` next to `local` and replaces `local` only when complete, so a stopped or failed
    transfer never leaves a cut file under the real name. With `root`, `local`'s folder must lie inside it after links
    are resolved (inside_folder)."""
    if root is not None:
        inside_folder(local, root)
    part = local.with_name(local.name + '.part')
    seen = [0]

    def progress(done, _total):
        n, seen[0] = done - seen[0], done
        on_bytes(n)

    on_bytes(0)
    try:
        if part.is_symlink() or part.exists():
            part.unlink()
        sftp.get(remote, str(part), callback=progress)
        os.replace(part, local)
    except BaseException:
        part.unlink(missing_ok=True)
        raise


_WINDOWS_DEVICES = {'CON', 'PRN', 'AUX', 'NUL', *(f'COM{i}' for i in range(1, 10)), *(f'LPT{i}' for i in range(1, 10))}


def safe_name(name: str) -> bool:
    """Whether a file name from the cluster stays a plain name here. A Linux name may hold a backslash or a colon, which
    Windows reads as a folder or a drive (such a name could land outside the download folder), characters Windows does
    not allow in a name, a trailing dot or space (which Windows drops), or be a device name such as ``NUL`` or
    ``COM1.txt``."""
    if not name or name in ('.', '..'):
        return False
    if any(c in name for c in '/\\:*?"<>|') or any(ord(c) < 32 for c in name) or name[-1] in ' .':
        return False
    return name.split('.')[0].rstrip(' ').upper() not in _WINDOWS_DEVICES


def _name_key(name: str) -> str:
    """The name as this computer's file system compares it: Windows and macOS ignore the case."""
    return name.casefold() if os.name == 'nt' or sys.platform == 'darwin' else name


def inside_folder(path: Path, root: Path) -> Path:
    """`path`, once its folder is known to lie inside `root` after links and junctions are resolved: a link placed in
    the destination cannot send a downloaded file somewhere else. Raises HpcError otherwise."""
    real_root = root.resolve()
    parent = path.parent.resolve()
    if parent != real_root and real_root not in parent.parents:
        raise HpcError(f'{path} would be written outside {root} (through a link). The download stopped.')
    return path


def _download_tree(sftp, remote: str, local: Path, on_bytes, root: Path | None = None,
                   exclude: list[str] | None = None) -> int:
    """Download the remote folder into `local`; the number of files. Only folders and regular files are taken: a link
    on the cluster could point anywhere there, and a pipe or device would never end. Names that are not plain here
    (safe_name) and names matching an `exclude` pattern are left out. Two names this computer cannot tell apart (case
    only, on Windows and macOS) stop the download, so neither silently replaces the other."""
    import fnmatch

    root = root or local
    local.mkdir(parents=True, exist_ok=True)
    inside_folder(local / '_', root)
    seen: dict[str, str] = {}
    count = 0
    for entry in sftp.listdir_attr(remote):
        name = entry.filename
        mode = entry.st_mode or 0
        if not safe_name(name) or any(fnmatch.fnmatch(name, p) for p in exclude or ()):
            continue
        if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
            continue  # a link, pipe, socket or device
        key = _name_key(name)
        if key in seen:
            raise HpcError(f'{remote} holds both {seen[key]} and {name}, which are the same name on this computer. '
                           'The download stopped so that neither replaces the other.')
        seen[key] = name
        rpath = posixpath.join(remote, name)
        if stat.S_ISDIR(mode):
            count += _download_tree(sftp, rpath, local / name, on_bytes, root, exclude)
        else:
            _get_file(sftp, rpath, local / name, on_bytes, root)
            count += 1
    return count


def _fetch_worker(job: dict, dest_dir: str | None = None):
    local = Path(job['local_aedt'])
    stem = local.stem
    remote_dir = job['remote_dir']
    # dest_dir None: next to the local project, replacing its results.
    # Otherwise: a separate folder; the local project is left alone.
    target = Path(dest_dir) if dest_dir else local.parent
    done = [0]
    last = [0.0]
    stop = _fetch_events.setdefault(job['id'], threading.Event())
    started = (job.get('fetch') or {}).get('started_at') or time.time()
    total = [None]

    def report(message='Downloading results'):
        _update(job['id'], fetch={'state': 'running', 'done_bytes': done[0], 'total_bytes': total[0],
                                  'started_at': started, 'message': message, 'dest_dir': str(target)})

    def on_bytes(n):
        if stop.is_set():
            raise FetchCanceled()
        done[0] += n
        if time.time() - last[0] > 1:
            last[0] = time.time()
            report()

    tmp = target / f'{stem}.aedtresults.hpc_download'
    solved = target / f'{stem}.aedt.hpc_download'
    log_dest = target / f"{stem}_slurm-{job['slurm_id']}.out"
    try:
        try:
            total[0] = _remote_size(job)
        except Exception:
            total[0] = None  # the size is only for the progress text
        report('Starting download')
        with fetch_slot(stop, lambda: report('Waiting for another download to finish')):
            sftp = session.sftp()
            try:
                names = set(sftp.listdir(remote_dir))
                if f'{stem}.aedtresults' not in names:
                    raise HpcError(f'No {stem}.aedtresults in {remote_dir} - did the solve run? See the Slurm log.')
                if tmp.is_symlink():
                    tmp.unlink()
                elif tmp.exists():
                    shutil.rmtree(tmp)
                _download_tree(sftp, posixpath.join(remote_dir, f'{stem}.aedtresults'), tmp, on_bytes, root=target)
                _get_file(sftp, posixpath.join(remote_dir, local.name), solved, on_bytes, root=target)
                log_name = f"slurm-{job['slurm_id']}.out"
                if log_name in names:
                    _get_file(sftp, posixpath.join(remote_dir, log_name), log_dest, on_bytes, root=target)
            finally:
                sftp.close()
        results = target / f'{stem}.aedtresults'
        if results.is_symlink():  # the link goes, never what it points to
            results.unlink()
        elif results.exists():
            shutil.rmtree(results)
        tmp.rename(results)
        if dest_dir:
            saved = target / local.name
            if saved.exists():
                shutil.copy2(saved, target / f'{stem}.aedt.pre_hpc')
            os.replace(solved, saved)
        else:
            # Swap in the solved project (which the results belong to); keep the previous one as a backup.
            if local.exists():
                shutil.copy2(local, local.with_name(f'{stem}.aedt.pre_hpc'))
            os.replace(solved, local)
        _update(job['id'], fetch={'state': 'done', 'done_bytes': done[0], 'finished_at': time.time(),
                                  'dest_dir': str(target),
                                  'message': f'Downloaded {_fmt_bytes(done[0])} to {results}'})
    except FetchCanceled:
        shutil.rmtree(tmp, ignore_errors=True)  # the partial download; nothing local was replaced
        solved.unlink(missing_ok=True)
        log_dest.unlink(missing_ok=True)
        _update(job['id'], fetch={'state': 'cancelled', 'done_bytes': done[0], 'total_bytes': total[0],
                                  'dest_dir': str(target),
                                  'message': 'Download stopped; the partial files were removed and nothing local was changed'})
    except Exception as exc:
        _update(job['id'], fetch={'state': 'failed', 'done_bytes': done[0], 'dest_dir': str(target),
                                  'message': str(exc) or type(exc).__name__})
    finally:
        _fetch_events.pop(job['id'], None)


def _fmt_bytes(n: float) -> str:
    """A byte count in B, KB, MB or GB (GB is the largest unit)."""
    n = float(n)
    for unit in ('B', 'KB', 'MB'):
        if n < 1024:
            return f'{n:.0f} {unit}' if unit == 'B' else f'{n:.1f} {unit}'
        n /= 1024
    return f'{n:.1f} GB'


def forget(job_id: str) -> None:
    with _jobs_lock:
        _save_jobs([j for j in _load_jobs() if j['id'] != job_id])


class _Poller:
    """Refresh job states every POLL_S seconds while any host is logged in."""

    def __init__(self):
        self._thread = None

    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self):
        while any(s.transport is not None for s in sessions()):
            try:
                if any(j.get('slurm_id') and j['state'] not in FINAL_STATES for j in list_jobs()):
                    refresh()
            except Exception:
                pass
            time.sleep(POLL_S)


_poller = _Poller()
