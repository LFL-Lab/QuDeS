Main flows
==========

This page follows the main features from the page through the routes to the services. Module paths are relative to
``backend/`` or ``frontend/src/``.

.. _flow-design-build:

Design tab build
----------------

The Design tab (``pages/Layout.jsx``) edits a *document*: placed component instances and pin-to-pin connections,
independent of the layout tool (``services/layout/document.py``, ``utils/layoutDoc.js``). The document is small, so
``state/layoutState.js`` mirrors it to the tab's workspace storage. It survives a page change and a refresh.

#. When the document changes, the page posts it to ``POST /api/layout/build`` (``api/layout.py``).
#. ``services/layout/manager.py`` picks the engine host for the document's tool. The ``main`` host runs in the app's
   own interpreter for Qiskit Metal. The ``layout`` host runs in ``tools/layout_env`` for gdsfactory, gdswell and the
   DeviceLayout.jl driver, because those need numpy 2. Each host is a long-lived ``engine_host.py`` process, started at
   backend startup (``layout_manager.warm``), restarted when it dies or a call times out, and called one request at a
   time.
#. The host's engine (``engine_metal.py``, ``engine_gdsfactory.py``, ``engine_gdswell.py`` or
   ``engine_devicelayout.py``) places the components, solves snaps (pins meet) and routes, and returns the design JSON.
   That JSON has the same shape as ``geometry_export.export_design`` makes for a Metal script, so everything
   downstream is shared. Chip stacks, ground patches, fillets, flux holes and terminations are applied by the
   matching modules in ``services/layout``.
#. The page draws the result (``components/LayoutCanvas.jsx``) and keeps it in ``state/layoutBuildCache.js``.

``POST /api/layout/save`` writes two files side by side (``services/layout/files.py``). ``<name>.py`` is the script
the Simulate page loads, and ``<name>.design.json`` is the document to reopen. A chip stack saves one script per chip
plus the stack script. Custom components come from ``custom_components/`` (``metal_custom.py``, ``sketch_cells.py``).

.. _flow-simulate:

Simulate to AEDT and Palace
---------------------------

**Loading.** The Simulate page (``pages/SimulatePage.jsx`` with ``pages/Design.jsx``) loads a design script with
``POST /api/design/load``. ``services/design_loader.py`` runs it in a child process and keeps the result per
workspace, so a refresh does not run it again. ``script_kind.py`` decides the toolchain. Qiskit Metal scripts run in
``design_worker.py`` in the app's interpreter with MetalGUI stubbed out (``metal_capture.py``). gdswell and gdsfactory
scripts run in ``layout_worker.py`` in the layout environment.

**Editing.** Boolean edits, junctions, ports, open ends, fine-mesh rules and the simulation region are stored in the
design payload by the ``/api/design/*`` routes. Each edit is a pure function from one payload to the next, so undo is
a stack. Named snapshots of a design with its settings are saved states (``design_states.py``).

**Settings.** ``sim/simSchema.js`` defines every settings field. ``sim/simSettings.js`` keeps settings per design and
sends them normalized (``normalizeSettings``). Geometry always comes from the backend's current design, never from
the browser.

**AEDT.** ``POST /api/sim/jobs`` (``api/sim.py``) starts a build through ``services/sim_jobs.py``, which allows one job
at a time. The job runs ``sim_worker.py`` in a child process, because pyaedt holds a process-wide AEDT session and a
build can take many minutes. The worker calls ``ansys_build.build``. It writes the edited geometry to GDS
(``gds_export.py``), opens or creates the project, and builds each enabled design (Maxwell 3D, Q3D, Q2D, HFSS
eigenmode, HFSS driven modal) with substrate, vacuum box, layers, junctions, ports, mesh, setups and sweeps. It can
then solve and collect results. The worker's output streams into the job log, which ``sim/useSimJob.js`` polls through
``GET /api/sim/jobs/{id}``. The same worker exports results (``results_export.py``) to
``<project>_results/native/``, which the Results page reads without AEDT (``api/results.py``, ``results_parse.py``).

**Palace.** Palace takes a mesh as its input. The Mesh subtab makes it with ``POST /api/mesh``
(``services/mesh/local.py``, Meshwell in the mesh environment). ``POST /api/palace/bundle`` then writes a
self-contained bundle folder (``services/palace/bundle.py``) with the GDS, the manifest, the runner, the config
generator, the mesher and the mesh. The bundle runs in one of two places.

* On the cluster, ``POST /api/palace/submit-bundle`` goes to the HPC server, which uploads the bundle and submits it
  with ``sbatch`` (``services/palace/jobs.py``, ``slurm.py``). Palace jobs then appear as HPC jobs.
* On this computer, ``POST /api/palace/local/start`` runs the same runner with the local Palace
  (``services/palace/local_run.py``). On Windows Palace runs inside WSL, configured by ``palace_local`` in
  ``site.json``.

The ``/api/palace/results/*`` routes serve the mesh, fields and adaptation history of a finished run.

.. _flow-hpc:

HPC jobs
--------

The HPC page (``pages/Hpc.jsx``) logs in with ``POST /api/hpc/connect``. ``services/hpc.py`` opens one paramiko
transport per cluster. The login is a password, a key file or a key of the user's SSH agent, and nothing more: the
password answers the SSH password prompt, and a server that asks anything else fails the login with a plain message.
Two questions of the SSH connection itself (an unknown host key and the passphrase of an encrypted key) are forwarded
to the page, where the backend waits for the answer. Each prompt carries an id, and only an answer that names the
waiting prompt counts. Nothing typed is stored or logged.

The host key is checked before any password is sent (``Session._check_host_key``): against OpenSSH's
``~/.ssh/known_hosts`` and the app's own file, with ``[host]:port`` entries for other ports, or against the
fingerprints ``site.json`` lists under ``host_keys``. The handshake asks only for key types already known for the host,
and a changed key or a key of another type is refused. Disconnect also ends a login in progress: it closes the
handshake, cancels a waiting prompt and drops the password, and the login thread, whose attempt number is then out of
date, changes nothing after that. The user-facing side is in ``docs/hpc-login.md``.

Several clusters can be logged in at once. ``X-QuDeS-Hpc-Host`` picks one, and a job's own actions always use the host
stored in its record, refusing a login to another port of that host name (``wrong_port``).

Downloads (``get_files``, the AEDT and Palace job fetches) take only regular files and folders, skip names Windows
cannot keep, stop on names that differ only in case, check that every file lands inside the destination after links
are resolved (``inside_folder``), write through ``.part`` files, and hold one of ``MAX_FETCHES`` slots while they run.

The transport carries everything: the interactive shell behind the terminal WebSocket (``/api/hpc/terminal``), SFTP
for uploads and downloads (``/api/hpc/files/put`` and ``/get``), and exec channels for ``sbatch``, ``squeue``,
``sacct`` and ``scancel``.

An AEDT job (``POST /api/hpc/jobs``) uploads the project, writes and submits the Slurm script, and records the job.
Records live in ``user_data/state/ansys_sim_hpc_jobs.json``, so the HPC server and the backend share them and they
survive restarts. Later calls refresh the state, show the log, cancel, rerun, add a sweep without a new adaptive
solve (``resweep.py``), and fetch the results back. The cluster's host, partitions and module setup come from
``site.json`` (``site_config.hpc``).

All of this runs in the HPC server when the launcher started the app, so a backend restart never ends the login.

.. _flow-drc:

DRC
---

The rules are defined on the backend and never in the pages. The Design and GDS 4 Fab tabs only have a **Run DRC**
button, and nobody edits rules in the UI.

**Decks and the vault.** A deck is a JSON file in the rule language of ``docs/drc/rule-language.md``
(``drc_deck.py``), kept in the DRC vault (``user_data/drc_vault``). The app ships the open QPDK deck in ``backend/drc_decks``, which is public: it is
listed and checked in-process, never encrypted, and a vault deck of the same id replaces it. A deck can be
encrypted with a passphrase only the user knows (``<id>.qdeck``, ``drc_crypt.py``). The passphrase is never stored,
and after each start of the service the rules stay locked until it is typed. A recovery key in a folder only
administrators can open allows recovery of a forgotten passphrase.

**The service.** ``backend/drc_service.py`` is the only process that reads decks. It runs under its own account: a
scheduled task as Local Service on Windows, a systemd unit as ``qudes-drc`` on Linux and a LaunchDaemon on macOS.
``drc_service_ctl.py`` starts and stops it from the Design tab. It listens on 127.0.0.1 only and answers with rule
codes, severities and regions (``drc.public``), never with a value.

**Signed code.** The service only runs code that a release signed. Each release signs a manifest of the service's
files and administrator scripts with an Ed25519 key. The service pins the public key at its first setup and checks
every later copy against it. On a development copy with changed DRC code, the setup asks you to type ``UNSIGNED``;
a released copy (one with ``packaging/release.json``) refuses unsigned code without asking.
``docs/drc-signing.md`` has the details.

**A check.** ``POST /api/drc/check/design`` (``api/drc.py``) goes to ``drc_client.py``, which sends the layout to the
service. There ``drc_design.py`` writes the design as GDS on the foundry's layer numbers on the design's GDS grid
(``gds_grid.py``: 1 nm unless the design sets a finer unit or a two-step snap), and checks it with ``drc.py`` on
KLayout's region engine. Before the service is installed (a development checkout, the tests), the same check runs
in-process with the same public answer. ``GET /api/drc/status`` then reports ``local`` and every page shows a warning
that the rules are not protected. The connectivity check (``connectivity.py``) and the ground check
(``ground_check.py``) need no hidden rules, run in the app, and answer in the same shape.

**History, fix list and saved results.** ``drc_runs.py`` keeps each design's runs beside it, in
``<design folder>/drc/``. Every check is recorded (``POST /api/drc/record``) with only ``run.json`` and
``result.json``. **Save result** (``POST /api/drc/save``) adds the design as checked, the built layout, a KLayout
marker database and the checked GDS, so the run can be checked again later (``rerun``). The fix list follows one rule
set's findings from run to run. A finding is the same one in the next run when a finding of the same rule lies within
a small tolerance. Each finding is open, fixed (and in which run) or new. A person can waive a finding with a reason,
but a request from the assistant is refused. In the frontend, ``drc/useDrc.js`` and ``drc/useDrcFixList.js`` drive
``components/DrcPanel.jsx`` and ``components/DrcFixList.jsx``.

.. _flow-tracker:

Simulation Tracker
------------------

Every simulation run is recorded. That covers schematic analyses, Modules runs, AEDT and Palace solves here or on
the HPC, meshing, and LOM, EPR and Black-box post-processing (``services/tracker``).

#. An endpoint that runs a simulation carries the ``@tracked(...)`` decorator (``tracker/track.py``). It writes an
   unsaved record when the run starts and fills it in when it ends. The record keeps a compact summary
   (``compact.py``), the complete request and answer, the files the run made, and who started it (``services/actor.py``).
#. An endpoint that only starts a background job names a ``Job`` that says how to follow it (``tracker/jobs.py``).
   A watcher thread polls the job and completes the record, whether or not a page is open.
#. ``designs.py`` decides which design a run belongs to. A chip stack counts as one design.
#. Unsaved records live in ``user_data/tracker/runs/`` and are pruned after 30 days (``store.py``).
#. **Save simulation results** (``POST /api/tracker/runs/{id}/save``, ``saved.py``) keeps a run for good under its
   design, in ``user_data/tracker/saved/<design>/<id>/``. A *full* save copies every file the run made, in a
   background thread. A *results only* save keeps the settings, the design as it was and the key results the user
   ticks (``keys.py``, ``key_results.py``, which also defines what each kind keeps).

The tracker never breaks a run. Anything it fails at is logged, and the endpoint goes on as without it. The page is
``pages/TrackerPage.jsx``, and the routes are in ``api/tracker.py``.

.. _flow-assistant:

The assistant and its tools
---------------------------

The sidebar's assistant is an unmodified coding-agent CLI, signed in with the person's own account. Claude Code is
pinned in ``tools/claude_code`` and installed by setup; Codex, Gemini, Grok, Copilot and Perplexity (the Codex CLI on Perplexity's Agent API) are installed on request into
``tools/agents/<package>``. ``services/assistant/agents.py`` is the registry of these agents: how each is started, its
home folder under ``user_data/agents/<id>`` and its keys (``secrets_store.py``). Each runs with its own configuration
folder, so its login is separate from any other copy of the same tool. Their instructions, skills and subagents ship
in ``assistant/`` (``CLAUDE.md``, ``AGENTS.md`` and ``.claude/``).

**Sessions.** ``services/assistant/terminal.py`` runs each chat as a ``claude`` process in its own pseudo-terminal
(ConPTY through pywinpty on Windows, ptyprocess elsewhere), owned by one browser tab. The assistant host serves these
sessions, so a backend restart leaves them alone. ``claude_code.py`` builds the command line and settings, including
the narrow ``hook`` and ``mcp`` tokens, and is reloaded in place when it changes.

**Tools.** ``services/assistant/tools.py`` is the one registry. Each tool has an input model, a side, an approval
line and the topics it changes.

* A ``server`` tool runs in the backend (``simulate.py``, ``results.py``, the documents and the component
  library). ``app_api.py`` also exposes the app's REST routes to the assistant.
* A ``client`` tool runs in an open browser tab, where the state lives: the page, the Design tab's document, the
  Simulate settings and the HPC login. ``bridge.py`` sends the call over the tab's WebSocket, and
  ``assistant/clientTools.js`` runs it and answers.
* Before a tool with an approval line runs, ``mcp.py`` asks the user in the chat's tab, whoever calls it (any
  panel agent, a shell command that reaches ``/mcp``, an MCP client of the user's own). The question shows the
  tool's line and its exact arguments in full; an unanswered question is a no after five minutes. Claude Code's
  settings allow these tools, so it does not ask a second time.
* After a tool succeeds, open pages refresh the topics it changed (``design``, ``sim-job``).

``services/assistant/mcp.py`` serves the registry over MCP's Streamable HTTP transport at ``/mcp`` on the backend,
since the tools act on the backend's state. Requests made by the tools carry ``X-QuDeS-Actor: assistant``. The tracker
records that, and LocalGuard refuses those requests on the routes in ``ASSISTANT_REFUSED`` (see :doc:`../overview`).
``knowledge.py`` gives the assistant a word search over the Knowledge docs (``frontend/src/knowledge/content``) and the tutorial catalog.

.. _flow-busy:

Background jobs and the restart guard
-------------------------------------

Long work runs in background threads or child processes of the backend. Restarting the backend ends its whole process
tree, and with it every job. So before the launcher restarts the backend, for a code change or for the window's
Restart backend, it asks ``GET /api/jobs/busy`` (``api/jobs.py``). The answer is
``{busy: bool, jobs: [{kind, label}]}``.

``RUNNERS`` lists each kind of job and how to read its state. It covers the AEDT worker (build, results export and EPR
read), the local Palace run, meshing, the surface-loss Palace run, the GDS import, the QCap and SQuADDS downloads and
a Simulation Tracker save.

Each check reads the module from ``sys.modules`` and never imports it. A module that was never imported has never
started a job, and importing it just to ask would load its solvers. A check that fails counts as busy, so a broken
check holds the restart instead of cutting a job short. When the backend does not answer, the launcher also treats it
as busy, because a solve can keep it from answering in time. It gives up waiting when the backend process has exited
or has given no clear answer for ``UNANSWERED_GIVE_UP_S``.

Cluster jobs and their uploads are not listed, because they run in the HPC server, which a backend restart leaves
alone. Chats run in the assistant host, which has its own ``busy`` flag in ``/api/assistant-server/health``.

When you add a new kind of background job to the backend, add it to ``RUNNERS`` so a restart waits for it.
