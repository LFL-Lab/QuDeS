"""How long the installed app takes to start, and how much memory it holds.

    <app>/.venv/bin/python packaging/measure_startup.py [--app <app folder>] [--runs 3] [--idle 20] [--built-ui]
        [--json out.json]
    (Windows: <app>\\.venv\\Scripts\\python.exe)

Each run starts the launcher in console mode without a browser, on ports no other QuDeS uses (--web-port, default
15174; the API, HPC and assistant servers take --api-port and the two after it, default 18767), and times how long it
takes until the launcher reports that every server answers. The first run after an install is a cold start (no Python
bytecode yet); the later runs are warm. An installed app serves the built web app; in a source folder the launcher runs
the Vite dev server unless --built-ui is given, which passes the launcher's own --built-ui (it needs `npm run build`). Memory is the resident set of the launcher and every process it
started, once when it is ready and again after --idle seconds, when the background warmups have run. Then the run is
stopped: the launcher's process tree, and anything still listening on the run's own ports.

It needs psutil, which the app's environment has. The report is Markdown on stdout (and in $GITHUB_STEP_SUMMARY when
set), JSON with --json. It measures and never fails on slowness; it fails only when the app does not start.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import psutil

READY = 'Running at '


def tree(pid: int) -> list[psutil.Process]:
    try:
        root = psutil.Process(pid)
        return [root, *root.children(recursive=True)]
    except psutil.NoSuchProcess:
        return []


def on_ports(ports: set[int]) -> list[psutil.Process]:
    """The processes listening on these ports (an HPC or assistant server the launcher left running)."""
    found = {}
    for c in psutil.net_connections(kind='tcp'):
        if c.status == psutil.CONN_LISTEN and c.laddr and c.laddr.port in ports and c.pid:
            try:
                found[c.pid] = psutil.Process(c.pid)
            except psutil.NoSuchProcess:
                pass
    return list(found.values())


def rss_mb(procs: list[psutil.Process]) -> float:
    total = 0
    for p in procs:
        try:
            total += p.memory_info().rss
        except psutil.Error:
            pass
    return total / 1e6


def stop(procs: list[psutil.Process]) -> None:
    for p in procs:
        try:
            p.kill()
        except psutil.Error:
            pass
    psutil.wait_procs(procs, timeout=15)


def one_run(app: Path, python: str, web: int, api: int, idle: float, timeout: float, built_ui: bool = False) -> dict:
    ports = {web, api, api + 1, api + 2}
    if on_ports(ports):
        raise RuntimeError(f'something already listens on {sorted(ports)}: pick other ports')
    env = {**os.environ, 'PYTHONUNBUFFERED': '1'}
    t0 = time.perf_counter()
    proc = subprocess.Popen([python, str(app / 'launcher' / 'launcher.py'), '--console', '--no-browser',
                             '--web-port', str(web), '--api-port', str(api), *(['--built-ui'] if built_ui else [])],
                            cwd=app, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8',
                            errors='replace')
    lines, ready = [], threading.Event()

    def read():
        for line in proc.stdout:
            lines.append(line.rstrip())
            if READY in line:
                ready.set()
    threading.Thread(target=read, daemon=True).start()
    try:
        if not ready.wait(timeout):
            raise RuntimeError('the app did not report ready within %.0f s:\n%s' % (timeout, '\n'.join(lines[-20:])))
        seconds = time.perf_counter() - t0
        procs = {p.pid: p for p in tree(proc.pid) + on_ports(ports)}
        at_ready = rss_mb(list(procs.values()))
        time.sleep(idle)
        procs.update({p.pid: p for p in tree(proc.pid) + on_ports(ports)})
        return {'seconds_to_ready': round(seconds, 2), 'rss_mb_at_ready': round(at_ready, 1),
                'rss_mb_after_idle': round(rss_mb(list(procs.values())), 1), 'processes': len(procs)}
    finally:
        stop([*tree(proc.pid), *on_ports(ports)])


def markdown(runs: list[dict], idle: float) -> str:
    lines = ['### Startup', '', f'| Run | Seconds to ready | Memory at ready | Memory after {idle:.0f} s | Processes |',
             '|---|---:|---:|---:|---:|']
    for i, r in enumerate(runs):
        lines.append(f'| {"first (cold)" if i == 0 else i + 1} | {r["seconds_to_ready"]} | {r["rss_mb_at_ready"]} MB '
                     f'| {r["rss_mb_after_idle"]} MB | {r["processes"]} |')
    return '\n'.join(lines) + '\n'


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--app', type=Path, default=Path(__file__).resolve().parents[1])
    ap.add_argument('--python', default=sys.executable, help='the Python that runs the launcher')
    ap.add_argument('--runs', type=int, default=3)
    ap.add_argument('--idle', type=float, default=20)
    ap.add_argument('--timeout', type=float, default=300)
    ap.add_argument('--web-port', type=int, default=15174)
    ap.add_argument('--api-port', type=int, default=18767)
    ap.add_argument('--built-ui', action='store_true',
                    help="serve the built web app in a source folder too (the launcher's --built-ui)")
    ap.add_argument('--json', type=Path)
    a = ap.parse_args(argv)
    runs = [one_run(a.app.resolve(), a.python, a.web_port, a.api_port, a.idle, a.timeout, a.built_ui)
            for _ in range(a.runs)]
    md = markdown(runs, a.idle)
    sys.stdout.write(md)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as f:
            f.write(md + '\n')
    if a.json:
        a.json.write_text(json.dumps({'runs': runs, 'idle_seconds': a.idle, 'built_ui': a.built_ui,
                                      'platform': sys.platform,
                                      'cpus': os.cpu_count(), 'memory_gb': round(psutil.virtual_memory().total / 1e9, 1)},
                                     indent=1), encoding='utf-8')
    return 0


if __name__ == '__main__':
    sys.exit(main())
