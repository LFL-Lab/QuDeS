"""HPC endpoints: the SSH terminal (WebSocket) and Slurm jobs
(services/hpc.py).

Everything here is limited to requests from this machine: the app can be
opened to the LAN (QUDES_LAN=1), and an authenticated HPC shell must not be
reachable from other computers. Through the Vite proxy the backend only sees
127.0.0.1, so the proxy forwards the original client (xfwd) and that is what
is checked.
"""
from __future__ import annotations

import asyncio
import shlex
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from starlette.requests import HTTPConnection
from pydantic import BaseModel, Field

from backend.services import aedt_file, file_dialog, hpc, local_guard, site_config
from backend.services.tracker import jobs as tracked_jobs, tracked


async def hpc_host(conn: HTTPConnection) -> None:
    """The cluster this request is for, when several are logged in: the X-QuDeS-Hpc-Host header (the HPC page's
    chosen host; a WebSocket's `host` query parameter). Without it the connected one (services/hpc.py current). Async,
    so the host it sets is the one the (sync) route then sees."""
    host = conn.headers.get(hpc.HOST_HEADER)
    if not host and conn.scope['type'] == 'websocket':
        host = conn.query_params.get('host')
    if host:
        hpc.use_host(host)


router = APIRouter(prefix='/api/hpc', tags=['hpc'], dependencies=[Depends(hpc_host)])


def _is_local(client_host: str | None, forwarded: str | None) -> bool:
    """Return True when the client and every proxy hop in `forwarded` are this computer.

    In a GitHub Codespace (services/local_guard.py `in_codespace`) the forwarded hops are not checked,
    since the port forwarding adds its own; the client itself must still be loopback. ``QUDES_LAN`` never widens this.
    """
    hosts = [client_host]
    if forwarded and not local_guard.in_codespace():
        hosts += [h.strip() for h in forwarded.split(',')]
    for h in hosts:
        if not h:
            return False
        if not local_guard.is_loopback(h):
            return False
    return True


def from_this_computer(conn: Request | WebSocket) -> bool:
    """Whether a request or WebSocket comes from this computer: its client and every proxy hop it was forwarded from."""
    return _is_local(conn.client.host if conn.client else None, conn.headers.get('x-forwarded-for'))


def local_only(request: Request) -> None:
    if not from_this_computer(request):
        raise HTTPException(status_code=403, detail='HPC access is only available from this computer.')


class ConnectRequest(BaseModel):
    host: str
    port: int = 22
    user: str
    key_path: str | None = None
    # Answers the password prompt of this login only; never stored.
    password: str | None = None


class SubmitRequest(BaseModel):
    aedt_path: str
    remote_base: str = '~/aedt_runs'
    slurm: dict[str, Any] = {}
    auto_fetch: bool = True


class ScriptRequest(BaseModel):
    aedt_name: str
    slurm: dict[str, Any] = {}


def _err(exc: Exception) -> HTTPException:
    return HTTPException(status_code=400, detail=str(exc))


@router.get('/status', dependencies=[Depends(local_only)])
def status() -> dict:
    return hpc.session.status()


@router.get('/sessions', dependencies=[Depends(local_only)])
def sessions() -> list[dict]:
    """Every host logged in to (or tried) - several can be connected at once."""
    return hpc.statuses()


@router.post('/connect', dependencies=[Depends(local_only)])
def connect(req: ConnectRequest) -> dict:
    with hpc.using(req.host) as s:  # the login to that host (another host's stays as it is)
        try:
            s.connect(req.host.strip(), req.port, req.user.strip(), (req.key_path or '').strip() or None,
                      req.password or None)
        except hpc.HpcError as exc:
            raise _err(exc) from exc
        return s.status()


class PickRequest(BaseModel):
    initial_dir: str | None = None


@router.post('/pick-aedt', dependencies=[Depends(local_only)])
def pick_aedt(req: PickRequest) -> dict:
    """Native open dialog for the local .aedt project to submit."""
    start = file_dialog.existing_dir(req.initial_dir)
    try:
        return {'path': file_dialog.pick_file('Choose the AEDT project to run on the HPC', [('AEDT project', '*.aedt')],
                                              start)}
    except Exception as exc:  # no display / Tk missing
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc


@router.get('/aedt-setups', dependencies=[Depends(local_only)])
def aedt_setups(path: str) -> dict:
    """The designs and setups of a local .aedt (read from the file), and
    the -batchsolve targets they give, for the Solve picker."""
    try:
        info = aedt_file.list_setups(path.strip().strip('"'))
    except aedt_file.AedtFileError as exc:
        raise _err(exc) from exc
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f'Could not read {path}: {exc}') from exc
    return {**info, 'targets': aedt_file.solve_targets(info)}


@router.get('/config', dependencies=[Depends(local_only)])
def config(host: str | None = None) -> dict:
    """The site's HPC defaults (config/site.json) for the cluster on `host` (the first one without): host, port,
    storage, partitions, ..., and the list of the site's clusters."""
    try:
        return site_config.hpc(host)
    except ValueError as exc:
        raise _err(exc) from exc


@router.get('/user-info', dependencies=[Depends(local_only)])
def user_info() -> dict:
    """The logged-in user's Slurm accounts and storage places (home,
    scratch, the accounts' project folders), read on the cluster; the site
    config's storage entries are optional extras."""
    try:
        cluster = site_config.hpc(hpc.session.host)
        return hpc.user_info(cluster['storage'], cluster['probe_roots'])
    except (hpc.HpcError, ValueError) as exc:
        raise _err(exc) from exc


@router.get('/account-usage', dependencies=[Depends(local_only)])
def account_usage(accounts: str = '') -> dict:
    """Who has used each of the comma-separated Slurm accounts: jobs running
    or waiting now and jobs of the last days, per user. Read once per call,
    when the page asks (after login, or Refresh)."""
    try:
        return hpc.account_usage(accounts.split(','))
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.get('/queue', dependencies=[Depends(local_only)])
def queue(partition: str, cpus: int = Query(1, ge=1)) -> dict:
    """Jobs waiting (and running) in a partition right now: how many are
    ahead of a job submitted at this moment, and an upper-bound estimate of
    when cpus cores would be free for it. One squeue + sinfo per call - the page
    asks again only when the user presses Refresh or changes the partition."""
    try:
        return hpc.queue_ahead(partition, cpus)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.get('/nodes', dependencies=[Depends(local_only)])
def nodes(partitions: str = '') -> dict:
    """The nodes of the user's partitions (comma list) as the cluster describes them now: architecture, cores,
    memory, GPUs, features, how much is in use. Read-only (sinfo + scontrol show node)."""
    try:
        return {'nodes': hpc.partition_nodes(partitions.split(','))}
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.get('/ls', dependencies=[Depends(local_only)])
def ls(path: str = '') -> dict:
    """A folder on the cluster, for the remote folder browser."""
    try:
        return hpc.listdir(path)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


class MkdirRequest(BaseModel):
    parent: str
    name: str


@router.post('/mkdir', dependencies=[Depends(local_only)])
def mkdir(req: MkdirRequest) -> dict:
    try:
        return {'path': hpc.mkdir(req.parent, req.name)}
    except hpc.HpcError as exc:
        raise _err(exc) from exc


class PutRequest(BaseModel):
    local: str = Field(min_length=1)  # absolute; hpc.put_files refuses a blank or relative path
    remote: str = Field(min_length=1)


class GetRequest(BaseModel):
    remote: str = Field(min_length=1)
    local: str = Field(min_length=1)  # absolute; hpc.get_files refuses a blank or relative path
    exclude: list[str] = []


class RunRequest(BaseModel):
    command: str = Field(min_length=1, max_length=20_000)
    timeout_s: float = Field(120, ge=1, le=600)
    lines: int = Field(400, ge=1, le=20_000)


@router.post('/run', dependencies=[Depends(local_only)])
def run_command(req: RunRequest) -> dict:
    """Run one finite command on the cluster of the X-QuDeS-Hpc-Host header (else the connected one).

    It runs in a login shell (bash -lc), so `module` and the user's profile work, and answers its exit code and output
    as `ssh host 'command'` would. Each stream keeps its last `lines` lines. It is for the assistant (hpc_run) and
    scripts; the terminal is for anything interactive. It holds one of the login's few command channels while it runs.
    """
    try:
        rc, out, err = hpc.session.run(f'bash -lc {shlex.quote(req.command)}', timeout=req.timeout_s)
    except hpc.HpcError as exc:
        raise _err(exc) from exc

    def tail(text: str) -> tuple[str, bool]:
        rows = text.splitlines()
        if len(rows) > req.lines:
            return '\n'.join(rows[-req.lines:]), True
        return text, False

    out_tail, out_cut = tail(out)
    err_tail, err_cut = tail(err)
    answer = {'host': hpc.session.host, 'exit_code': rc, 'stdout': out_tail, 'stderr': err_tail}
    if out_cut or err_cut:
        answer['truncated'] = f'only the last {req.lines} lines of each stream are kept'
    return answer


@router.post('/files/put', dependencies=[Depends(local_only)])
def put_files(req: PutRequest) -> dict:
    """Upload a local file or folder to the cluster (SFTP over the logged-in session, one transfer at a time)."""
    try:
        return hpc.put_files(req.local, req.remote)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.post('/files/get', dependencies=[Depends(local_only)])
def get_files(req: GetRequest) -> dict:
    """Download a file or folder from the cluster (SFTP over the logged-in session, one transfer at a time);
    `exclude`: name patterns left out."""
    try:
        return hpc.get_files(req.remote, req.local, req.exclude)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.post('/disconnect', dependencies=[Depends(local_only)])
def disconnect() -> dict:
    hpc.session.disconnect()
    return hpc.session.status()


@router.post('/script', dependencies=[Depends(local_only)])
def script(req: ScriptRequest) -> dict:
    """Preview of the Slurm script a submit would write."""
    try:
        return {'script': hpc.slurm_script(req.slurm, req.aedt_name)}
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.get('/jobs', dependencies=[Depends(local_only)])
def jobs(refresh: bool = False) -> list[dict]:
    return hpc.refresh() if refresh else hpc.list_jobs()


@router.post('/jobs', dependencies=[Depends(local_only)])
@tracked('em.aedt-hpc', 'AEDT on the HPC', 'em', source='simulate', job=tracked_jobs.HPC)
def submit(req: SubmitRequest) -> dict:
    try:
        return hpc.submit(req.aedt_path, req.remote_base, req.slurm, req.auto_fetch)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.post('/jobs/{job_id}/cancel', dependencies=[Depends(local_only)])
def cancel(job_id: str) -> dict:
    try:
        return hpc.cancel(job_id)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


class FetchRequest(BaseModel):
    dest_dir: str | None = None  # None = next to the local project


@router.get('/jobs/{job_id}/fetch-info', dependencies=[Depends(local_only)])
def fetch_info(job_id: str, dest_dir: str | None = None) -> dict:
    """Size of what a download would transfer, the default destination, and what already exists in
    `dest_dir` (nothing is copied)."""
    try:
        return hpc.fetch_info(job_id, dest_dir)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.get('/jobs/{job_id}/memory', dependencies=[Depends(local_only)])
def job_memory(job_id: str) -> dict:
    """The memory the job's AEDT solve used (adaptive stage, frequency sweep, biggest solve), from its Slurm output."""
    try:
        return hpc.peak_memory(job_id)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


class ResweepRequest(BaseModel):
    design: str
    setup: str
    sweep: dict  # {name, sweep_type, start, stop (GHz), points, save_fields}
    slurm: dict | None = None  # overrides of the first job's Slurm settings (time, cpus, ...)


class RerunRequest(BaseModel):
    slurm: dict | None = None  # overrides of the first run's Slurm settings (time, tasks, cpus, mem, ...)


@router.post('/jobs/{job_id}/rerun', dependencies=[Depends(local_only)])
@tracked('em.aedt-hpc', 'AEDT on the HPC (run again)', 'em', source='simulate', job=tracked_jobs.HPC)
def rerun(job_id: str, req: RerunRequest | None = None) -> dict:
    """Run a finished new-sweep job again (it timed out, ran out of memory...) with other Slurm settings; the sweep
    is already in the project on the cluster, so nothing is added or uploaded."""
    try:
        return hpc.rerun(job_id, req.slurm if req else None)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.post('/jobs/{job_id}/resweep', dependencies=[Depends(local_only)])
@tracked('em.aedt-hpc', 'AEDT on the HPC (new sweep)', 'em', source='simulate', job=tracked_jobs.HPC)
def resweep(job_id: str, req: ResweepRequest) -> dict:
    """A new frequency sweep for the project of a finished job, solved on the cluster from its existing solution
    (nothing is uploaded)."""
    try:
        return hpc.resweep(job_id, req.design, req.setup, req.sweep, req.slurm)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.post('/jobs/{job_id}/fetch', dependencies=[Depends(local_only)])
def fetch(job_id: str, req: FetchRequest | None = None) -> dict:
    try:
        return hpc.fetch(job_id, req.dest_dir if req else None)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.post('/jobs/{job_id}/fetch/cancel', dependencies=[Depends(local_only)])
def fetch_cancel(job_id: str) -> dict:
    """Stop a running download (the partial files are removed; nothing local is replaced)."""
    try:
        return hpc.cancel_fetch(job_id)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.post('/pick-folder', dependencies=[Depends(local_only)])
def pick_folder(req: PickRequest) -> dict:
    """Native folder dialog for where to save downloaded results."""
    start = file_dialog.existing_dir(req.initial_dir)
    try:
        return {'path': file_dialog.pick_folder('Choose where to save the HPC results', start)}
    except Exception as exc:  # no display / Tk missing
        raise HTTPException(status_code=500, detail=f'Could not open a folder dialog: {exc}') from exc


@router.get('/jobs/{job_id}/log', dependencies=[Depends(local_only)])
def job_log(job_id: str, lines: int = 200) -> dict:
    try:
        return hpc.log(job_id, lines)
    except hpc.HpcError as exc:
        raise _err(exc) from exc


@router.delete('/jobs/{job_id}', status_code=204, dependencies=[Depends(local_only)])
def forget(job_id: str) -> None:
    hpc.forget(job_id)


@router.delete('/shells/{shell_id}', dependencies=[Depends(local_only)])
def close_shell(shell_id: str) -> dict:
    """Close a terminal tab's shell (not the login's own): on the login of the X-QuDeS-Hpc-Host header's host, else on
    whichever login has a shell of that id - a close that names no host must not miss it and leave it holding a
    channel. 404 when no login has it."""
    owner = hpc.session if hpc.session.shells.get(shell_id) else next(
        (s for s in hpc.sessions() if shell_id in s.shells), None)
    if owner is None:
        raise HTTPException(status_code=404, detail=f'No open shell {shell_id!r} on any login.')
    owner.close_shell(shell_id)
    return owner.status()


@router.websocket('/terminal')
async def terminal(ws: WebSocket):
    """Browser terminal <-> the HPC shell. Client -> server:
    {type: input, data} | {type: resize, cols, rows} | {type: answers, answers}
    | {type: cancel}. Server -> client: output / prompt / status events. One socket per host (`?host=`). With
    `?shell=<id>` (another terminal tab) the socket is that tab's own shell on the login - output events only, opened
    on first use - instead of the login's shell and events."""
    if not from_this_computer(ws):
        await ws.close(code=4403)
        return
    await ws.accept()
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()

    def listener(event: dict):
        loop.call_soon_threadsafe(queue.put_nowait, event)

    async def sender():
        while True:
            await ws.send_json(await queue.get())

    session = hpc.current()  # the login of the socket's host (?host=), for as long as it is open
    shell_id = ws.query_params.get('shell')
    if shell_id:
        try:
            # the tab's own shell: input / resize / output only (opening the SSH channel waits on the cluster: in a
            # worker thread, so the server's other requests and sockets keep going meanwhile)
            session = await asyncio.to_thread(session.open_shell, shell_id)
        except Exception as exc:  # noqa: BLE001 - not logged in, or the channel was refused
            await ws.send_json({'type': 'output', 'data': f'\r\n\x1b[31m{exc}\x1b[0m\r\n'})
            await ws.close(code=4409)  # a refusal: the tab shows it and does not ask again (HpcTerminal)
            return
    session.add_listener(listener)
    task = asyncio.create_task(sender())
    try:
        while True:
            msg = await ws.receive_json()
            if not isinstance(msg, dict):
                continue
            kind = msg.get('type')
            if kind == 'input':
                session.send(str(msg.get('data') or ''))
            elif kind == 'resize':
                session.resize(msg.get('cols') or 120, msg.get('rows') or 32)
            # an answer names its prompt (the prompt event's id): one meant for an earlier prompt is dropped
            elif kind == 'answers' and not shell_id:
                session.answer([str(a) for a in msg.get('answers') or []], prompt_id=msg.get('id'))
            elif kind == 'cancel' and not shell_id:
                session.answer(cancel=True, prompt_id=msg.get('id'))
    except (WebSocketDisconnect, RuntimeError, ValueError):
        pass
    finally:
        session.remove_listener(listener)
        task.cancel()
