---
name: qudes-simulate
description: Set up and run a QuDeS simulation - load a design into Simulate, add ports, fine mesh, set the region and solver settings, build or solve the Ansys project and follow the job. Use for anything on the Simulate page.
---

# Setting up a simulation

1. `get_simulate_design` (detail `summary`): what is loaded, its ports, junctions, region, fine-mesh rules, errors.
   Nothing loaded: `list_saved_designs`, then `load_design_in_simulate` with the design's `.py` script (the user is
   asked first; it runs the script).
2. Ports (driven simulations):
   - `add_port` how `wave_at_pin` for a feedline that ends on the chip edge (a launch pad's pin), `lumped_at_pin` for a
     lumped port from a pin's end to the ground, `lumped_line` with `a`, `b` in design units when there is no pin
     (`get_simulate_design` detail `components` shows pins; detail `shapes` the geometry).
   - Check each port in the result: an `error` (for example a wave port not on the region's edge) must be fixed.
   - `propose_port_mesh` adds the fine mesh a port needs.
3. Region: `set_region` keeps part of the chip (`objects` or `cut`). Cut metal touches the extra ground: say so.
4. Settings: `get_sim_settings` (overview), then `get_sim_settings` with the tab you change, then `set_sim_settings`
   with its real keys. Fix every problem the result lists. Junction inductances (Lj) and capacitances are in the Model
   tab's junction table.
5. Build: `start_simulation` (`solve` to solve too; the user is asked first). If the project exists and would change,
   the call fails and names its path: ask the user before calling it again with `replace_existing` and `project` set
   to that path. Follow it with `get_simulation_job`. Palace: `palace_run_local` solves on this computer (follow it
   with `palace_local_status`), or `palace_bundle` then `palace_submit` runs it on a cluster (skill `qudes-hpc`).
6. Undo your own Simulate edits with `simulate_undo`; never undo edits you did not make.

Convergence: aim to converge what the user needs - S-parameters and linewidths for driven runs, Q and fields for
eigenmode, every entry of the C / L matrix for Q3D - not only the default delta-S. Suggest enough passes and a
tight enough criterion, and check the convergence table after the run (skill `qudes-results`).
