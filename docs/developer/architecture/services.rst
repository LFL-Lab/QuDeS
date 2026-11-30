Backend services
================

The backend splits into two layers. ``backend/api/`` holds the FastAPI routers, one module per page or feature. They
validate the request, call a service and turn its errors into HTTP status codes. ``backend/services/`` does the work
and knows nothing about HTTP. Most services can be called from a test or a shell without a server.

The descriptions below are taken from each module's docstring, which stays the authoritative text. The
:doc:`../api/index` has the full module list.

Packages
--------

.. list-table::
   :header-rows: 1
   :widths: 22 78

   * - Package
     - What it holds
   * - ``admittance``
     - Black-box quantization of a driven simulation's Touchstone file with the junctions as ports. It gives the
       modes, their linewidths, the Kerr and cross-Kerr shifts and each junction's Purcell T1 (Modules, Black-box
       quantization).
   * - ``assistant``
     - The sidebar assistant. ``agents.py`` lists the coding agents it can run (Claude Code, Codex, Gemini, Grok,
       Copilot and Perplexity), ``claude_code.py`` and ``terminal.py`` run them, ``mcp.py`` and ``tools.py`` serve
       the app's tools over MCP, and ``bridge.py`` relays the tools that run in an open browser tab.
   * - ``gds_import``
     - Takes a GDS file apart and recreates it in a design tool as a Design-tab document: library components where
       they reproduce the file, polygons where they do not, checked against the file.
   * - ``layout``
     - The Design tab. ``document.py`` defines the tool-independent document, ``manager.py`` runs the engine host
       processes, and ``engine_*.py`` realize the document in Qiskit Metal, gdsfactory, gdswell or DeviceLayout.jl.
       Other modules handle chip stacks, ground edits, flux holes, custom components and thumbnails.
   * - ``meander_design``
     - The "From the design" mode of the meander resonator: it measures the drawn resonator, fills Chen's inputs, joins
       connecting lines and solves the cross-sections with Palace (Modules, Meander resonator).
   * - ``mesh``
     - The initial mesh of a design, independent of any solver. ``spec.py`` makes the mesh spec, ``mesher.py`` meshes
       it with Meshwell in the mesh environment, and ``local.py`` runs the job on this computer.
   * - ``palace``
     - AWS Palace simulations. It writes a self-contained bundle (GDS, manifest, runner, config generator, mesher and
       mesh), submits it to Slurm through the HPC session, or runs it locally, and reads the results back.
   * - ``qcap``
     - SQuADDS's QCap graph network for the capacitance matrix of a planar layout, and the Q3D dataset it was trained
       on. It runs in a long-lived worker process that holds torch.
   * - ``quantum``
     - Quantization of finished simulations (Modules, LOM, EPR and Black-box). ``sources.py`` finds the results,
       ``epr.py`` quantizes an eigenmode solve, and ``epr_aedt.py`` reads participations from AEDT.
   * - ``schematic``
     - The Schematic tab's three engines, each with its own library, document and analyses: scikit-rf (``skrf``),
       JosephsonCircuits.jl (``jc``) and scqubits (``scq``). Shared code covers units, files and stopping a run.
   * - ``sketch``
     - The Component Builder. ``model.py`` evaluates a JSON definition to geometry, ``expr.py`` is its formula
       language, and ``codegen_*.py`` generate the Qiskit Metal class or the gdsfactory and gdswell cell.
   * - ``squadds``
     - SQuADDS in the Design tab, from target Hamiltonian parameters to Qiskit Metal components. A worker process
       holds the database in memory.
   * - ``surface_loss``
     - Surface (TLS) loss of planar lines and pads: the participation of the metal-air, metal-substrate and
       substrate-air interfaces and the Q and T1 bound they give (Modules, Surface loss).
   * - ``tracker``
     - The Simulation Tracker. Every run is recorded as an unsaved run for 30 days, and runs the user saves are kept
       under their design, whole or as key results only.
   * - ``transmon``
     - Transmon design and coherence estimates: the charge-basis Hamiltonian, target parameters to the circuit to
       draw, and a fast T1 and T2 budget.

Modules by area
---------------

The top-level modules of ``backend/services`` group as follows.

.. list-table::
   :header-rows: 1
   :widths: 22 78

   * - Area
     - Modules
   * - Design loading
     - ``design_loader.py`` runs a design script in a child process (``design_worker.py`` for Qiskit Metal,
       ``layout_worker.py`` for gdswell and gdsfactory) and keeps the result. ``script_kind.py`` decides which
       toolchain a script belongs to. ``metal_capture.py`` stubs out MetalGUI. ``geometry_export.py`` and
       ``layout_export.py`` turn a built design into the JSON the frontend draws. ``script_import_worker.py`` brings a
       script into the Design tab.
   * - Geometry edits
     - ``geometry_edit.py`` (unite and subtract), ``region.py`` (simulate part of the chip), ``open_ends.py``,
       ``etch_bias.py``, ``virtual_shapes.py`` and ``cross_section.py``.
   * - Ports, junctions, mesh rules
     - ``ports.py``, ``port_mesh.py``, ``junctions.py``, ``jj_circuit.py``, ``jj_design_import.py``,
       ``junction_impedance.py``, ``mesh_rules.py`` and ``mesh_features.py``.
   * - AEDT
     - ``sim_jobs.py`` runs one background build at a time in ``sim_worker.py``, which calls ``ansys_build.py``.
       ``gds_export.py`` writes the GDS that AEDT imports, on the design's GDS grid (``gds_grid.py``: one database unit
       or a two-step snap, which ``design_loader.for_build`` also applies to every simulation input).
       ``results_export.py`` and ``results_parse.py`` export and read results. ``aedt_file.py`` reads a project file
       without AEDT. ``resweep.py``, ``sim_scene.py``, ``sim_compare.py``, ``stack_sim.py``, ``sim_thickness.py`` and
       ``design_states.py`` cover new sweeps, the 3D view, overwrite checks, chip stacks, the thicknesses the user sets,
       and saved states.
   * - HPC
     - ``hpc.py`` holds one paramiko SSH session per cluster for the terminal, SFTP and Slurm commands.
       ``site_config.py`` reads the site's cluster settings.
   * - DRC and checks
     - ``drc.py`` is the KLayout rule engine. ``drc_deck.py`` and ``drc_deck_format.py`` define the rule language,
       and ``drc_bridge.py`` and ``drc_dolan.py`` add air-bridge and junction rules. ``foundry.py`` reads the foundry profiles that
       hold a process's numbers and name its rule deck. ``drc_design.py`` checks a
       Design-tab build the way a foundry would. ``drc_client.py`` talks to the DRC service, ``drc_service_ctl.py``
       starts and stops it, ``drc_crypt.py`` encrypts decks, and ``drc_deck_editor.py`` edits an encrypted deck.
       ``drc_runs.py`` keeps history and fix lists. ``connectivity.py`` (connectivity check of the design's nets) and
       ``ground_check.py`` are foundry-independent checks.
   * - GDS 4 Fab
     - ``gdsfab.py`` edits a GDS or OASIS layout at the layer, shape and cell level with KLayout.
   * - LOM
     - ``lom.py`` turns a Q3D capacitance matrix into a lumped oscillator model.
   * - Resonators
     - ``chen_meander.py`` is L. Chen's coupled-line model of a meandered CPW resonator (Modules, Meander resonator), which
       ``meander_design`` feeds from a drawn resonator.
   * - App plumbing
     - ``app_paths.py`` (folders), ``local_guard.py`` (request guard), ``workspace.py`` and ``actor.py`` (request
       context), ``atomic.py`` (atomic file writes), ``file_cache.py``, ``proc_util.py`` (process groups),
       ``blas.py`` (BLAS threads), ``platform_caps.py`` (what this OS can do), ``file_dialog.py``, ``reveal.py`` and
       ``win_reveal.py`` (native dialogs and file manager) and ``reports.py`` (bug reports to GitHub
       Issues).
