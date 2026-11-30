---
name: qudes-results
description: Read and interpret QuDeS / Ansys simulation results - convergence, mesh, S-parameters, resonances, linewidths and Q. Use after a simulation finished, or when the user asks what their results mean or whether they converged.
---

# Reading results

1. Find the project: `get_simulation_job` gives the last build's `.aedt` path; otherwise ask the user for it.
2. `results_index`: what has been exported. Nothing exported: `export_results` (the user is asked first; it opens a
   background Ansys session), follow it with `get_simulation_job` (`results_export`), then read.
3. `results_setup` for each setup of interest: convergence passes, mesh statistics, solve time and memory, and for each
   S-parameter trace its range and its resonances (dips / peaks with prominence).
4. Zoom into a resonance with `sparam_trace` (`f_min_ghz` / `f_max_ghz` around it, a few hundred points).
5. A Palace run: `palace_results` with its bundle or results folder (a fetched cluster job's too; without a path, the
   last run on this computer) gives eigenmodes with Q and EPR, S-parameters, capacitance matrices and convergence.

Interpreting:

- Converged? The last passes should change the quantity the user cares about by much less than the precision they
  need. A delta-S that just met its target does not mean the resonance frequency or linewidth converged: compare the
  last two or three passes, and say when more passes or a finer mesh are needed.
- A notch in S21 at f0 with full width at half depth df: loaded Q is about f0 / df; with the depth, separate internal
  and coupling Q (for a symmetric notch with minimum |S21| = Smin, Qi = Ql / Smin and Qc = Ql / (1 - Smin) in the simple
  model). Say which model you use.
- Report numbers with units and the setup they come from; say when the sweep's resolution limits a linewidth.

For several setups or projects, the `results-analyst` subagent can read them side by side.
