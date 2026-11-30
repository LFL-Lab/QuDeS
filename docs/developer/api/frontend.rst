Frontend modules
================

This page lists the main frontend modules and their roles. It is not generated. The JSDoc comments in the source are
the source of truth for signatures, parameters and return values, so read the file for details. Paths are relative to
``frontend/src``. :doc:`../architecture/frontend` describes the folders.

App shell
---------

.. list-table::
   :header-rows: 1
   :widths: 34 66

   * - Module
     - Role
   * - ``main.jsx``
     - Mounts the app inside a ``BrowserRouter``.
   * - ``App.jsx``
     - The sidebar, the routes, the status bar under the page, the overlays and the tutorial and assistant providers.
   * - ``components/Sidebar.jsx``
     - Navigation in groups, expanded or collapsed to an icon rail, the Search button, the Tutorials, Report Bug,
       Request Feature, Browser tabs and Appearance buttons, and the version.
   * - ``components/CommandPalette.jsx``
     - The Ctrl+K search over pages, Modules subtabs, actions and tutorials. It reaches the sidebar's tools through the
       window events of ``commandEvents.js``.
   * - ``components/StatusBar.jsx``, ``components/Toaster.jsx``
     - The bar under every page (backend, AEDT, logged-in clusters) and the short confirmations that ``toast()`` from
       ``ui/toast.js`` shows. ``ui/EmptyState.jsx`` is what a page shows before it has anything to show.
   * - ``workspace/workspace.js``
     - Connected and separate browser tabs, workspace-scoped storage (``wsStorage``) and change announcements between
       tabs.
   * - ``workspace/tabs.js``
     - The list of other open tabs, for the sidebar and the Browser tabs dialog.

Talking to the backend
----------------------

.. list-table::
   :header-rows: 1
   :widths: 34 66

   * - Module
     - Role
   * - ``api/client.js``
     - The ``api`` object, a thin fetch wrapper over the same-origin ``/api`` path. It adds the workspace, actor and HPC
       host headers and throws failed requests as errors whose message starts with the status code.
   * - ``api/errors.js``
     - Strips the status code from an error message for display.
   * - ``hooks/usePlatformCaps.js``
     - What this computer's OS lets the app do (``GET /api/platform``), so pages can hide what cannot run.
   * - ``sim/useSimJob.js``
     - Polls an AEDT build job and marks it lost when the backend restarted.

Pages
-----

.. list-table::
   :header-rows: 1
   :widths: 34 66

   * - Module
     - Role
   * - ``pages/Home.jsx``
     - The home page with shortcut cards.
   * - ``pages/Schematic.jsx``
     - Switches between the three schematic editors, ``SchematicSkrf.jsx``, ``SchematicJc.jsx`` and
       ``SchematicScq.jsx``.
   * - ``pages/Layout.jsx``
     - The Design tab (``/design``): the document editor, builds, save, DRC and stacks.
   * - ``pages/ComponentBuilder.jsx``
     - The Component Builder (``/design/builder``).
   * - ``pages/GdsFab.jsx``
     - GDS 4 Fab (``/gds4fab``).
   * - ``pages/SimulatePage.jsx``
     - The Simulate page with its Setup subtab (``pages/Design.jsx``) and Mesh subtab (``pages/MeshViewer.jsx``).
   * - ``pages/ModulesPage.jsx``
     - The Modules page and its subtabs (the quantization modules, transmon design, coherence, surface loss, the
       meander resonator and QCap capacitance).
   * - ``pages/Results.jsx``
     - Results of an AEDT project, read from the exports.
   * - ``pages/TrackerPage.jsx``
     - The Simulation Tracker.
   * - ``pages/Hpc.jsx``
     - Cluster login, terminal, jobs, queue and files.
   * - ``knowledge/KnowledgePage.jsx``
     - The Knowledge page.

State
-----

.. list-table::
   :header-rows: 1
   :widths: 34 66

   * - Module
     - Role
   * - ``state/layoutState.js``
     - Loads and saves the Design tab's document in workspace storage.
   * - ``state/layoutBuildCache.js``
     - The last Design-tab build, kept while the app is open.
   * - ``state/schematicState.js``
     - Each schematic engine's document and the engine last used.
   * - ``state/designState.js``
     - The Simulate viewer's state across route changes. The design itself is fetched again from the backend.
   * - ``sim/simSchema.js``
     - Every Simulate settings field with its default, unit and validation.
   * - ``sim/simSettings.js``
     - Loading, saving and normalizing settings per design.
   * - ``utils/layoutDoc.js``
     - The Design tab's document model and its rules, the twin of ``services/layout/document.py``.

Features
--------

.. list-table::
   :header-rows: 1
   :widths: 34 66

   * - Module
     - Role
   * - ``drc/useDrc.js``
     - A page's DRC button: runs a check with the chosen rule set and keeps the result.
   * - ``drc/useDrcFixList.js``
     - Records each DRC result and reads the history and fix list.
   * - ``assistant/AssistantContext.jsx``
     - The assistant's state and the tab's bridge socket to the backend.
   * - ``assistant/clientTools.js``
     - The assistant's tools that run in the browser.
   * - ``sketch/model.js``
     - The Component Builder's model in JavaScript, held to the same golden file as the Python one.
   * - ``tutorials/registry.js``
     - Builds and validates the tutorial catalog from ``tutorials/content``.

Where to start reading
----------------------

For a page, start with its file in ``pages/``, then follow the imports into ``components/`` and ``utils/``. Each
module's opening comment says what it is for, and its tests (``*.test.js`` or ``*.test.jsx`` next to it) state the
rules it follows.
