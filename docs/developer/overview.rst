Overview
========

QuDeS runs on the user's own computer as a handful of cooperating processes. The browser shows a React app served by
the Vite dev server. Vite forwards every ``/api`` request to one of three Python servers. A fourth Python server, the
DRC service, runs under an account of its own and is started from the Design tab. The desktop launcher starts and stops
the other servers and Vite.

Processes
---------

.. list-table::
   :header-rows: 1
   :widths: 18 28 14 40

   * - Process
     - Entry point
     - Default port
     - What it does
   * - Launcher
     - ``launcher/launcher.py``
     - none
     - Starts the backend, the HPC server, the assistant host and Vite, makes the per-launch token, opens the browser
       and shows a small window. Closing the window stops everything. It uses the standard library only, so it also
       runs before the project environment exists.
   * - Backend
     - ``backend/run.py`` (``backend.main:app``)
     - 8767
     - The FastAPI app with every route under ``backend/api``. It loads designs, builds layouts, runs DRC, starts AEDT,
       mesh and Palace jobs, and serves the app's MCP server at ``/mcp``.
   * - HPC server
     - ``backend/hpc_server.py``
     - API port + 1 (8768)
     - Holds the SSH login to the cluster in memory, so a backend restart never asks for a new login. It serves
       ``/api/hpc/*`` and ``/api/palace/submit-bundle``. It is restarted only with the app.
   * - Assistant host
     - ``backend/assistant_server.py``
     - API port + 2 (8769)
     - Runs the sidebar's Claude Code sessions in pseudo-terminals, so a backend restart never ends a chat. The
       launcher restarts it when its own code changes and no chat is busy.
   * - Vite dev server
     - ``frontend/`` (``npm run dev``)
     - 5174
     - Serves the frontend and proxies ``/api`` to the backends. It adds the per-launch token to what it forwards, but
       only for the browser the launcher opened (``frontend/qudesGate.js``).
   * - DRC service
     - ``python -m backend.drc_service``
     - 8781
     - The only process that reads the foundries' rule decks. It runs under its own OS account and answers with rule
       codes and regions, never with rule values. The Design tab's **Start DRC service** button starts it.

The ports come from environment variables, which the launcher sets for every process it starts. They are
``ANSYS_SIM_WEB_PORT`` for the backend, ``ANSYS_SIM_HPC_PORT`` and ``ANSYS_SIM_ASSISTANT_PORT`` for the two side
servers, ``QUDES_WEB_PORT`` for Vite and ``QUDES_DRC_PORT`` for the DRC service. When ``ANSYS_SIM_HPC_PORT`` or
``ANSYS_SIM_ASSISTANT_PORT`` is not set, the backend mounts those routes itself (``mount_hpc`` and
``mount_assistant_sessions`` in ``backend/main.py``). That is the case when you run ``backend/run.py`` by hand.

The servers also start short-lived child processes. Qiskit Metal scripts run in ``services/design_worker.py``. The
Design tab keeps one engine host per Python environment (``services/layout/engine_host.py``). AEDT builds run in
``services/sim_worker.py``. The mesher runs in the mesh environment, local Palace runs inside WSL on Windows, and each
chat is a ``claude`` CLI process. ``services/proc_util.py`` starts each in a process group, so a cancel stops the whole
tree.

How they talk
-------------

.. code-block:: text

   browser tab
     │
     └─► Vite :5174
           ├─ /api (everything else) ──────────────► backend :8767 ──HTTP──► DRC service :8781
           ├─ /api/hpc, /api/palace/submit-bundle ─► HPC server :8768 ──SSH──► cluster (Slurm)
           └─ /api/assistant/sessions, term, events ► assistant host :8769 ──pty──► claude CLI

   claude CLI ──MCP /mcp──────────────────────────► backend :8767
   claude CLI ──hooks, status line────────────────► assistant host :8769
   browser tab ◄──bridge WebSocket────────────────► backend :8767

The browser only ever talks to Vite, on the same origin. ``frontend/src/api/client.js`` sends every request to the
relative path ``/api``, and ``frontend/vite.config.js`` routes it to the right server by path. Long requests are
allowed 15 minutes through the proxy.

Each open tab keeps a WebSocket to the backend's bridge (``/api/assistant/bridge``, ``services/assistant/bridge.py``).
The assistant's tools that act on browser state run in that tab and send their result back on the socket. Tabs also
keep a session socket to wherever the chats run (``/api/assistant/events``).

Claude Code calls the app's tools over MCP's Streamable HTTP transport at ``http://127.0.0.1:8767/mcp``
(``services/assistant/mcp.py``). Its hooks and status line post to the assistant host.

The backend reaches the DRC service over HTTP on 127.0.0.1 (``services/drc_client.py``). It never sends the app token
there, because another program could be listening on that port before the service starts.

A few request headers carry context. ``X-QuDeS-Workspace`` names the workspace of a browser tab that is kept separate
(``services/workspace.py``). ``X-QuDeS-Actor: assistant`` marks requests made by the assistant's tools
(``services/actor.py``). ``X-QuDeS-Hpc-Host`` picks the cluster when several are logged in, and ``X-QuDeS-Tab`` names
the tab a tool call comes from.

Security: LocalGuard and tokens
-------------------------------

The app runs scripts, opens cluster shells and starts Claude Code, so every server guards every request.
``services/local_guard.py`` holds the one guard, the ASGI middleware ``LocalGuard``. The backend, the HPC server and
the assistant host install it. The DRC service installs it without the token check.

A request is served only when all of these hold.

#. The client and every proxy hop listed in ``X-Forwarded-For`` are loopback addresses.
#. The ``Host`` header names this computer (``localhost``, ``127.0.0.1`` or ``[::1]``). This stops DNS rebinding, where
   a foreign page rebinds its own name to 127.0.0.1 but still sends that name.
#. If the request has an ``Origin`` header, it names a page on this computer. Browsers send it on cross-site requests
   and WebSocket handshakes, so another site cannot drive the API. Programs that are not browsers send no ``Origin``.
#. When ``QUDES_TOKEN`` is set, the request carries it in ``X-QuDeS-Token``, or carries a narrow token valid for that
   route.
#. A request marked ``X-QuDeS-Actor: assistant`` does not target a route in ``ASSISTANT_REFUSED``.

``QUDES_LAN=1`` opens the app to other devices on the network. The client and ``Host`` checks are then skipped, and a
foreign ``Origin`` is still refused unless it is the host the request was made to. ``QUDES_ALLOWED_HOSTS`` adds host
names, separated by commas.

Inside a GitHub Codespace (``QUDES_CODESPACES=1``, set by ``.devcontainer/devcontainer.json``, with ``CODESPACE_NAME`` set
by Codespaces) the host names and the https ``Origin`` of that one Codespace also count as this computer, and the
``X-Forwarded-For`` hops of the forwarding service are not checked. The connection itself must still come from a
loopback address. This is not the ``QUDES_LAN`` opening; see ``backend/services/local_guard.py`` and
``docs/codespaces.md``.

The per-launch token
~~~~~~~~~~~~~~~~~~~~

The launcher makes a new random secret at each start and passes it to every process as ``QUDES_TOKEN``. The backends
then refuse any request without it. Vite's proxy adds the header, but only for the browser the launcher opened. That
browser gets a ``SameSite=Strict``, ``HttpOnly`` cookie from ``/__qudes/open``, and ``frontend/qudesGate.js`` checks
the cookie and the origin before forwarding. The launcher's link carries a one-time code, not the token: the code is
signed with the token (HMAC-SHA256), lasts two minutes (ten for the launcher's Copy link), and opens the app once, so
a link in the browser's history or a copied link is useless afterwards. The cookie holds a key derived from the token,
never the token itself. Another account on the computer, or a page served from another local port, therefore
cannot use the servers. Without ``QUDES_TOKEN``, as in the tests or with ``uv run python backend/run.py``, no token is
asked for.

Narrow tokens for hooks and MCP
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

The sidebar's Claude Code never gets the app token, because any command it runs could use it on every route. It gets
narrow tokens instead. ``scoped_token(purpose)`` derives each one from the app token as an HMAC-SHA256 of
``qudes-scope:<purpose>``, so every server of the same launch can check it without being told.

.. list-table::
   :header-rows: 1
   :widths: 15 85

   * - Purpose
     - Routes it opens
   * - ``hook``
     - ``POST /api/assistant/hook`` (Claude Code's hooks) and ``GET /api/assistant/term/<id>/line`` (its status line).
   * - ``mcp``
     - ``/mcp`` with ``POST``, ``GET`` or ``DELETE``. The last two only answer 405, but an MCP client tries them.

No WebSocket accepts a narrow token, so neither can open a terminal. ``services/assistant/claude_code.py`` writes them
into Claude Code's settings.

Routes the assistant never reaches
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

Whatever token it carries, a request marked ``X-QuDeS-Actor: assistant`` is refused on the routes matched by
``ASSISTANT_REFUSED``. These are the DRC service controls and its rules menu (``/api/drc/service/...``), Save result
of a DRC run (``/api/drc/save``), the assistant's own routes, ``/mcp``,
and the cluster login (``/api/hpc/connect``, ``/api/hpc/disconnect``, ``/api/hpc/terminal``).
