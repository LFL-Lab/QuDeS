# Size and startup measurements

This page says how QuDeS measures the size of its installers, what the browser loads at startup, and how long the app
takes to start, and it records the first baseline. The measurements report numbers and never fail a build. Budgets come
once there are enough runs on comparable machines to set them from.

## What is measured, and where

`frontend/scripts/bundle-report.mjs` reads the manifest of a production web build (`frontend/dist`, or `dist-demo` for
the Pages demo) and reports what the first screen makes the browser load: the entry chunk with every chunk and
stylesheet it imports statically, plus the home page's chunk when the home page is loaded lazily, raw and gzipped. It
also lists the largest chunks and the total of all JavaScript and CSS. The CI frontend job runs it on both builds and
puts the tables in the job summary. Run it yourself with `npm run build` and `node scripts/bundle-report.mjs dist` in
`frontend`.

`packaging/size_report.py` adds up a payload folder, an installed app folder or a package (`.zip`, `.tar.gz`) by part:
the tutorial media, the tutorial search model, the bundled numpy wheels, the rest of the web app, the backend, the tools
and everything else. A setup program or disk image is reported by its size. The release workflow runs it on every
package it builds.

`packaging/measure_startup.py` starts the launcher in console mode without a browser, on ports of its own, and times how
long it takes until the launcher reports that every server answers. It then records the memory of the launcher and
every process it started, at that moment and after 20 seconds, and stops them. The release workflow's Windows and Linux
smoke jobs run it three times on the freshly installed app (the first run is the cold start), together with the time
the install took and the size of the installed folder. Run it yourself from an app folder with the app's Python:
`.venv\Scripts\python.exe packaging\measure_startup.py` on Windows, `.venv/bin/python packaging/measure_startup.py`
elsewhere. In a source folder the launcher runs the Vite dev server; `--built-ui` makes it serve the built web app
instead, as an installed app does (run `npm run build` in `frontend` first).

## Baseline, 2 December 2026

These numbers were taken at commit `bba183c` of `main` on one workstation: an AMD Ryzen Threadripper PRO 3955WX (16
cores, 32 threads), 137 GB of memory and an NVMe SSD, running Windows 11 Enterprise and Node.js 24.19. They describe
this commit on this machine and are not yet a budget.

The production web build loads 1,172 kB gzipped (4,239 kB raw) for the first screen, in two files. Almost all of it is
one entry chunk of 1,130 kB gzipped, because the app shell imports most pages, the 3D viewers and the tutorial content
up front. All JavaScript and CSS together are 1,371 kB gzipped in 35 files. The build folder is 95 MB, nearly all of it
the tutorial media copied from `frontend/public`.

A Linux payload (the files a Linux package contains, before compression) is 133.1 MB in 3,512 files. The tutorial
media are 82.2 MB of it, the numpy wheels 26.7 MB (every payload carries both the Windows and the Linux wheel), the
tutorial search model 7.9 MB, the rest of the web app 10.2 MB, the backend 3.8 MB, the tools 0.4 MB and everything else
1.8 MB. The v1.0.0 packages were about 120 MB each.

Started from a source checkout with the developer's Python environment (`QUDES_APP_PYTHON`) and with Python's bytecode
and Vite's caches already present, the app took 25.3 to 26.3 seconds until every server answered, in three runs. Its
20 processes held 1.22 to 1.29 GB at that moment and 1.40 to 1.41 GB 20 seconds later, after the background warmups.
The first of these runs was therefore not a cold start; the smoke jobs measure that on a fresh install.

## After splitting the web bundle

At commit `18fd07d` on the same machine, every page except the home page loads when it is first opened, and so do the
3D views (three.js), the terminals (xterm.js) and the tutorial catalog. The first screen now loads 186 kB gzipped (608
kB raw) in two files, down from 1,172 kB; the Pages demo loads 188 kB. The rest arrives when it is used. The tutorial
catalog is 352 kB gzipped and loads when the tutorials panel, the tutorials page, the command palette, a guided tour or
the assistant first needs it. The chunk with three.js is 138 kB and loads with the first 3D view, and the xterm.js
chunk is 80 kB and loads with the first assistant chat or the HPC page. All JavaScript and CSS together are 1,409 kB
gzipped in 110 files, 38 kB more than the 1,371 kB in 35 files before the split.

## After serving the built web app

An installed app no longer runs the Vite dev server. The web app is built when the release is made and served by
`backend/web_server.py`, a small Python server that also keeps the open link check and passes the API, HPC and assistant
requests and WebSockets on to their servers. The installers therefore no longer run `npm ci` for the web app, and
Node.js is needed only for the Claude Code assistant.

A Windows payload built this way is 129.8 MB in 2,966 files, down from 140.0 MB when it carried the web app's whole
source folder. The tutorial media (82.2 MB), the numpy wheels (26.7 MB) and the search model (7.9 MB) are unchanged;
the rest of the web app is 6.9 MB.

At commit `7267676` on the same machine, the same source checkout started three times with the Vite dev server and
three times with `--built-ui`, with the developer's Python environment and warm bytecode caches. With Vite every server
answered after 25.1 to 25.3 seconds; with the built web app after 19.7 seconds in all three runs, about 5.5 seconds
sooner. Twenty seconds after that point, when the background warmups have run, the processes held 1.34 to 1.36 GB with
Vite and 1.21 GB with the built web app, about 130 MB less. At the moment of ready the built run held only 0.70 GB
against 1.38 to 1.42 GB, but most of that gap is timing: the built run reaches ready before the warmups have loaded
their modules. The built run counted 18 processes against 17 with Vite.

## Targets

Issue #10 proposes a ceiling of 60 MB for the core installer and 750 kB gzipped for the first screen's JavaScript. The
bundle report counts the entry chunk and the home page's chunk with everything they import statically, so moving code
into a lazy chunk the home page still needs does not lower the number. They become checks once the smoke jobs have
recorded enough runs to compare.

## Slurm queries and command output

The HPC page asks the HPC server for the stored job list every 5 seconds while it is visible. That request reads the
job list and runs no command on the cluster. The cluster is asked by the background poller, every 60 seconds while a
host is logged in and a job is live, and by explicit actions: Refresh, Cancel, a rerun or a new sweep, stopping a
download, and the assistant's job tool.

Each of those refreshes used to run one `squeue` per live job and, for each job that had left the queue, one `sacct`
for its final state and one more for its queue wait when it was never seen running. Ten live jobs of which three had
finished took 16 commands. A refresh now runs one `squeue` for all live jobs of a host and one `sacct` for those that
left the queue, so the same ten jobs take 2 commands, and ten jobs still in the queue take 1 instead of 10. Refreshes
asked for at the same time are coalesced: one runs at a time, and a caller that waited takes the result of a refresh
that began after it asked, so all the requests that arrive while one refresh runs are answered by a single next
refresh. These counts come from the tests in
`backend/tests/unit/test_hpc_jobs.py`, which run against a scripted cluster.

Every command the app runs on the cluster now has one deadline for the whole command, however slowly its output
arrives, and its standard output and standard error are read together. Standard output longer than 32 MB is an error
rather than a silent cut, and standard error keeps its first 1 MB.

## A smaller installer

Every payload used to carry both numpy wheels of `packaging/wheels`, the Windows one (12.2 MB) and the Linux one (14.6
MB), although each platform installs only its own. Each payload now carries only its own platform's wheel, since `uv
sync --frozen` reads only the wheel it installs. The Windows payload went from 129.8 MB to 115.2 MB and the Linux
payload is 117.7 MB.

An installed app also syncs its environment without the default dependency groups of `pyproject.toml`: `dev` (pytest,
pre-commit) and `ensight-viz` (the trame viewer stack), which the app does not use. That leaves out 21 packages of 266,
34.7 MB of an installed Linux environment, and their downloads. A source checkout keeps the groups.

The tutorials' pictures and clips and the tutorial search model are now an optional download, the tutorial pack of each
release (packaging/README.md says how it is made and installed). The installers keep only the getting-started
tutorial's media. Until the pack is installed the tutorials show their text and search uses its keyword layers.

## Optional tools on first use

A fresh install used to set up every optional tool: the gdswell / gdsfactory environment, the mesh environment, Julia
with DeviceLayout.jl and JosephsonCircuits.jl, and Claude Code. On a Windows install these took 541 MB, 1,329 MB, 702
MB (Julia itself, without its packages) and 284 MB, about 2.9 GB in all, and most of the first setup's time. Now the
installers set up none of them. Each is offered where it is first needed and set up in the background, and
`layout_setup.py` (or the installers' `-WithOptionalTools` and `--with-optional-tools`) still sets them all up at once
for a computer that will be offline. An upgrade brings only the tools already set up to the new version.
