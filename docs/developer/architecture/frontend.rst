Frontend layout
===============

The frontend is a React app built with Vite, in ``frontend/``. Check ``frontend/package.json`` for the versions in use
(at the time of writing React 19, React Router 7, Vite 8 and Vitest 5). It uses plain JavaScript with JSX, CSS files
next to their components, three.js for 3D views and xterm.js for terminals.

``src/main.jsx`` mounts the app inside a ``BrowserRouter``. ``src/App.jsx`` holds the sidebar, the routes and the
context providers for tutorials and the assistant. Large pages are loaded lazily.

Folders under ``frontend/src``
------------------------------

.. list-table::
   :header-rows: 1
   :widths: 18 82

   * - Folder
     - Role
   * - ``pages/``
     - One component per route. Note the two similar names. ``Layout.jsx`` is the Design tab (``/design``), and
       ``Design.jsx`` is the Simulate page's Setup subtab, hosted by ``SimulatePage.jsx`` together with
       ``MeshViewer.jsx``. ``ModulesPage.jsx`` hosts the Modules subtabs (``TransmonDesignPage.jsx``,
       ``SurfaceLossPage.jsx``, ``MeanderChenPage.jsx`` and others). ``TrackerPage.jsx``, ``Hpc.jsx``,
       ``GdsFab.jsx``, ``Results.jsx``, ``Schematic.jsx`` and ``ComponentBuilder.jsx`` are the other pages.
   * - ``components/``
     - Shared panels, viewers and dialogs, such as ``DesignViewer.jsx``, ``LayoutCanvas.jsx``, ``PortsPanel.jsx``,
       ``DrcPanel.jsx``, ``DrcFixList.jsx``, ``GdsImportDialog.jsx`` and the sidebar.
   * - ``ui/``
     - Small building blocks with no app logic: the in-app text prompt (``askText.js``).
   * - ``utils/``
     - Pure helpers without React, such as geometry, units, the Design tab's document (``layoutDoc.js``), the three
       schematic engines' documents (``skrfDoc.js``, ``jcDoc.js``, ``scqDoc.js``), foundry settings and result
       parsing. Most have unit tests next to them.
   * - ``api/``
     - ``client.js`` is the one fetch wrapper for the backend. It calls the same-origin ``/api`` path, adds the
       workspace, actor and HPC host headers, and announces design changes to the other tabs. ``errors.js`` strips
       the HTTP status from error messages for display.
   * - ``hooks/``
     - Reusable React hooks: theme, narrow layout, platform capabilities (``usePlatformCaps``), undo
       (``useUndoable``), split panes and the scqubits analysis state.
   * - ``state/``
     - Module-level singletons that survive route changes, since React Router unmounts a page when it is left.
       ``layoutState.js`` and ``schematicState.js`` mirror the documents to browser storage. ``designState.js`` keeps
       the Simulate viewer's toggles. ``layoutBuildCache.js`` keeps the last Design-tab build.
   * - ``workspace/``
     - Connected and separate browser tabs. ``workspace.js`` gives each tab a workspace (``main`` by default),
       prefixes its storage keys (``wsStorage``), relays changes between tabs through storage events and a
       ``BroadcastChannel``, and supplies the ``X-QuDeS-Workspace`` header. ``tabs.js`` lists the other open tabs.
   * - ``sim/``
     - The Simulate settings. ``simSchema.js`` defines every settings field, its default, unit and validation.
       ``simSettings.js`` loads, saves and normalizes settings per design. ``useSimJob.js`` polls a build job.
   * - ``drc/``
     - ``useDrc.js`` runs a page's DRC button and keeps the result. ``useDrcFixList.js`` records each result and
       reads the history and fix list. ``lyrdb.js`` and ``markers.js`` handle KLayout marker files and canvas
       markers.
   * - ``hpc/``
     - Helpers for the HPC page: the terminal socket and keys, Slurm time formats, queue times and parallelism.
   * - ``assistant/``
     - The assistant panel (``AssistantPanel.jsx``, ``AssistantTerminal.jsx``), its context and bridge socket
       (``AssistantContext.jsx``), and the tools that run in the browser (``clientTools.js``, ``simTools.js``,
       ``hpcTools.js``).
   * - ``builder/`` and ``sketch/``
     - The Component Builder's canvas and panels (``builder/``), and the JavaScript twin of the backend's sketch
       model (``sketch/``: formulas, corners, constraint solver). Both twins are held to
       ``backend/tests/fixtures/sketch_golden.json``.
   * - ``tutorials/``
     - The guided tutorials. ``content/`` holds the tutorials as plain data, ``registry.js`` builds the catalog,
       ``engine/`` runs a tour on the real screen, ``panel/`` shows the panel and written guides, and ``search/``
       ranks results. ``tutorials/README.md`` explains how to write one.
   * - ``knowledge/``
     - The Knowledge page, which renders Markdown solver notes.
   * - ``gdsfab/``, ``mesh/``, ``appearance/``
     - Helpers for GDS 4 Fab, the mesh viewer's data, and the appearance: light or dark, the seven color schemes
       (``palettes.css``), the Flat, Soft or Vivid surface style (``styles.css``) and the accessibility options.
       ``index.css`` holds the design tokens (type scale, spacing, radii, durations) that the stylesheets use.
   * - ``test-utils/``
     - Fixtures and harnesses for the component tests.

Files at the top of ``frontend/``
---------------------------------

``vite.config.js`` sets the ports and the proxy routes to the three backends, and configures Vitest.
``qudesGate.js`` is the Vite plugin that lets only the browser the launcher opened use the proxy. ``e2e/`` holds the
Playwright specs and ``e2e/run-isolated.mjs``, which runs Playwright in isolated mode, where ``playwright.config.js`` starts its own backend and Vite. ``scripts/`` holds
the tutorial capture and search-model builders.
