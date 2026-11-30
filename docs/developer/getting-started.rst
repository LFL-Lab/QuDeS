Getting started
===============

Requirements
------------

You need `uv <https://docs.astral.sh/uv/>`_, git and Node.js 20.19+ or 22.12+ (21 and 22.0 to 22.11 are too old). The project runs on Python 3.13, which uv
installs by itself. Ansys AEDT is only needed to build and solve AEDT projects. It runs on Windows and Linux, and the
app finds it on its own. Everything else works without it.

If your system drive is small, point ``UV_CACHE_DIR`` and npm's cache at a folder on another drive before the first
install (check with ``uv cache dir`` and ``npm config get cache``).

Set up the environments
-----------------------

From the repository root:

.. code-block:: bash

   uv sync                              # the app's Python 3.13 environment in .venv
   cd frontend && npm ci && cd ..       # the web app's packages

The design tools need environments of their own. gdswell and gdsfactory need numpy 2, while the app holds numpy 1 for
Qiskit Metal, so they live in ``tools/layout_env``:

.. code-block:: bash

   uv sync --project tools/layout_env
   uv run python launcher/layout_setup.py   # Julia, DeviceLayout.jl and JosephsonCircuits.jl; skips what is done

The sidebar assistant is the Claude Code CLI pinned in ``tools/claude_code``. Run ``npm ci`` in that folder to install
it; the assistant needs Node.js 22 or newer. Tests and features that need a missing environment skip themselves or say what is missing.

Site settings
-------------

Settings that belong to a site or a person, such as the cluster host and where reports are filed, stay out of the
code. ``services/site_config.py`` reads the first of ``$ANSYS_SIM_SITE_CONFIG``, ``config/site.json`` (ignored by
git), ``user_data/settings/site.json`` and ``config/site.example.json``. Copy the example and fill it in. Its
``_comment`` field explains every key.

Run the app
-----------

The usual way starts everything and opens the browser:

.. code-block:: bash

   uv run python launcher/launcher.py

Run from a source checkout (no ``VERSION`` file), the launcher restarts the backend when a backend ``.py`` file
changes. It first waits until ``GET /api/jobs/busy`` reports no running background job (see
:ref:`flow-busy`). Vite reloads the frontend by itself.

To run the two main servers yourself:

.. code-block:: bash

   uv run python backend/run.py         # API on http://localhost:8767, with auto-reload
   cd frontend && npm run dev           # app on http://localhost:5174

Started this way, there is no ``QUDES_TOKEN``, so no token is asked for, and the backend serves the HPC and assistant
routes itself. ``ANSYS_SIM_WEB_HOST``, ``ANSYS_SIM_WEB_PORT`` and ``ANSYS_SIM_WEB_RELOAD`` change the backend's host,
port and reload.

Do not point experiments or end-to-end tests at the app you are using. Tests load designs into the backend and replace
what is open. ``npm run test:e2e:isolated`` starts its own servers on other ports (see :doc:`testing`). A backend that
an agent or a script starts should set ``QUDES_NO_NATIVE_DIALOGS=1``, so a file picker raises an error instead of
opening a window that waits for a person.

Where data lives
----------------

Everything the app makes and keeps stays inside the app folder: the repository in a checkout, the install folder when
installed. Nothing goes into the home folder. ``backend/services/app_paths.py`` is the one place that decides the
folders.

.. list-table::
   :header-rows: 1
   :widths: 32 68

   * - Folder
     - Contents
   * - ``custom_components/``
     - Components: the user's own and the Component Builder's. Under version control.
   * - ``design_templates/``
     - The Design tab's templates (the default of ``QUDES_TEMPLATE_DIR``). Under version control.
   * - ``user_data/layouts/``
     - Saved designs, GDS files and AEDT projects.
   * - ``user_data/schematics/``
     - Saved schematics.
   * - ``user_data/settings/``
     - ``site.json``, the GitHub token and unsent bug reports.
   * - ``user_data/drc_vault/``
     - The foundries' rule decks. Once the DRC service is installed, only its account can read them.
   * - ``user_data/foundries/``
     - The foundry profiles (``<id>.json``).
   * - ``user_data/logs/``
     - The launcher's logs.
   * - ``user_data/state/``
     - Working state: the Simulate page's loaded design, the HPC job list and known hosts, the layout engines' working
       folder and DRC output.
   * - ``user_data/squadds/``
     - The SQuADDS database and the caches of the libraries that read it.
   * - ``user_data/tracker/``
     - The Simulation Tracker's records.
   * - ``user_data/tmp/``
     - The temp folder of the app and of every program it starts (the default of ``QUDES_TEMP_DIR``).

``user_data/`` is ignored by git. ``app_paths.use_app_temp()`` points ``TEMP`` and ``TMP`` at ``user_data/tmp`` before
anything else runs, so AEDT, gmsh, Julia and Node also write their temporary files there. Each server calls it first
thing.

Environment variables move single folders. ``QUDES_DATA_DIR`` moves all of ``user_data``, ``QUDES_DRC_VAULT`` the rule
decks and ``ANSYS_SIM_STATE_DIR`` the state folder. ``QUDES_SKETCH_DIR``, ``QUDES_LAYOUT_DIR``,
``QUDES_SCHEMATIC_DIR``, ``QUDES_SQUADDS_DIR``, ``QUDES_REPORTS_DIR``, ``QUDES_TRACKER_DIR``, ``QUDES_FOUNDRIES``,
``QUDES_TEMPLATE_DIR`` and ``QUDES_TEMP_DIR`` move one folder each.

A design's simulations are kept with the design. ``services/sim_jobs.py`` puts AEDT projects, exports and results in a
``simulations/`` folder beside the design script unless the settings name another folder.
