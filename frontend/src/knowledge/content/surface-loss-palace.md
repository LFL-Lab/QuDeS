---
id: surface-loss-palace
title: Path 2 - Palace cross-section
section: surface-loss
order: 3
summary: The same participations from a 2D finite-element electrostatic solve with finite metal thickness, the interfaces split out on the mesh and Palace's interface-dielectric postprocessing.
module: /modules/surface-loss
code: backend/services/surface_loss/palace_xsec.py
status: Reference for the analytic path
---

## Input

As the [analytic path](knowledge:surface-loss-analytic), plus: metal thickness (0.2 um), substrate thickness
(500 um), ground beyond each gap (200 um), vacuum above and below (500 um), element size at the metal (a quarter of
the metal thickness, at most 1/20 of the narrowest feature, width or gap), element size at the corners (default: the thinnest layer's thickness, never larger than the element size at the metal), element
order (2), AMR iterations (0) and tolerance. Needs Palace on this computer.

## What is done

### 1. The mesh

`palace.runner.build_mode_mesh(interfaces=True)` meshes the 2D box with every metal outline split into its
**vacuum-facing** part (top and sidewalls: MA) and its **bottom** on the substrate (MS), and the bare substrate top
(SA), each a tagged boundary. Corners are meshed down to `corner_um` = the layer thickness (never larger than the element size at the metal): that is where the
thin-layer model stops holding, so it is the same cutoff as the analytic path (AMR would refine the corners without
limit, so it is off by default).

### 2. The solve

Palace `Electrostatic`: the signal metal at 1 V, the rest (the CPW's ground, or the second pad) and the outer walls at
0 V. A pad pair is one pad at 1 V, the other at 0 V, walls far away (close to the pads' odd mode when the box is wide).

### 3. Postprocessing

`Boundaries.Postprocessing.Dielectric` on each interface boundary (thickness $t$, $\varepsilon_i$, $\tan\delta_i$,
type MA / MS / SA) gives, per interface, the thin-layer energy integrated over that boundary of the FEM field (the
same forms as the overview's) and $p$, $Q$ (`surface-Q.csv`); the substrate's share comes from the domain energies
(`domain-E.csv`). With AMR on, every iteration's numbers are kept so the convergence shows.

Runs one at a time in the background; the newest 20 run folders are kept (`user_data/surface_loss_runs`).

## Output

As the analytic path (per interface $p$, $Q$; substrate; total), per AMR iteration, with the run folder.

## References

- Palace documentation, interface dielectric loss postprocessing -
  [awslabs.github.io/palace](https://awslabs.github.io/palace/stable/). The solver and the `Postprocessing.Dielectric`
  boundaries.
- C. Wang et al. (2015), [doi:10.1063/1.4934486](https://doi.org/10.1063/1.4934486),
  [arXiv:1509.01854](https://arxiv.org/abs/1509.01854). The interface forms Palace implements.
- J. Wenner et al. (2011), [doi:10.1063/1.3637047](https://doi.org/10.1063/1.3637047). The corner cutoff.
