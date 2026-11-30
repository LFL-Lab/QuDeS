---
id: palace
title: Palace - overview
section: palace
order: 1
summary: What Palace is, how a run goes from your design to an answer in this app (settings, mesh, bundle, solve, results), which simulation type answers which question, and the settings every type shares.
module: /simulate
code: backend/services/palace/manifest.py, backend/services/palace/config.py, backend/services/palace/runner.py, backend/services/palace/rf.py
status: Electrostatic, eigenmode, driven, mode analysis runnable
---

## What Palace is

[Palace](https://github.com/awslabs/palace) (AWS, open source) is a **3D finite-element solver for electromagnetics**
built on the MFEM library. It solves Maxwell's equations on a tetrahedral mesh of the whole model - metal, substrate and
the vacuum box around the chip - with high-order elements, in parallel over MPI, on CPUs or GPUs. It is the open
counterpart of Ansys HFSS / Q3D / Q2D: the same physics and the same kinds of answers, but you drive it with a mesh file
and a JSON configuration instead of a GUI.

The app does all of that for you: it writes the mesh and the configuration from your design and the Simulate page's
settings, runs Palace here or on a cluster, and turns Palace's CSV output into results the other pages read (the LOM
page, the Black-box quantization, Touchstone blocks of the Schematic).

Unlike the [fast modules](knowledge:fast-simulators), Palace makes no planar or quasi-static assumption: metal
thickness can be modeled, the box, the package walls, radiation, dielectric loss and every mode of the structure are
in. That makes it a common final check, and it is also why a run takes minutes to hours.

## Input

| Input | Where you set it |
|---|---|
| The design | Built on the Design tab, loaded on the Simulate page (all chips of a stack merged) |
| Model & GDS settings | Simulate page, Model & GDS tab: substrate material, thickness, permittivity, loss tangent; vacuum above and below; layers; junction rows ($L_J$, $C_J$, $R_J$) |
| Ports | Simulate page, Ports panel: lumped ports (an impedance across a gap) and wave ports (a rectangle on a box face) |
| Simulation type and its settings | Simulate page, Palace tab: Electrostatic, Eigenmode, Driven, Mode analysis (Magnetostatic and Transient keep settings but cannot run yet) |
| The initial mesh | Mesh page (Meshwell): element sizes, wavelength limit, fine-mesh rules |
| Where it runs | Simulate page **Run here** (this computer: through WSL on Windows, natively on Linux and macOS), or the HPC page (a Slurm job, CPU or GPU) |

## What is done

### 1. Manifest

`manifest.py` turns the design and settings into one JSON **manifest**: the mesh spec (layer stack, substrate and
vacuum box, every conductor body, the mesh settings), the problem type and its solver settings, the junctions and the
ports. Nets come from the GDS writer: every connected metal body is a net; bodies holding ground-plane metal are
**ground**, every other body is a **signal net** named after the components whose metal forms it (as the Q3D build
names them).

### 2. Mesh

Palace takes a mesh as its input. The bundle carries the mesh made on the Mesh page while it still matches the design
and settings (its signature); otherwise the job meshes the design itself with the same mesher and the same settings. The
conductors are zero-thickness surfaces (`conductor_<net>`, `conductor_ground`) on the substrate's top; the volumes are
`substrate` and `vacuum`. A chip stack is not meshed here. See [Mesh and convergence](knowledge:palace-mesh).

### 3. Configuration

`config.py` writes `palace.json` from the mesh's physical-group tags (no tag number is hard-coded):

- **Model**: the mesh file, length unit $L_0 = 10^{-6}$ m (the mesh is in um), refinement if any;
- **Domains**: a material per volume - its relative permittivity, and in the frequency-domain types its loss tangent;
- **Boundaries**: what each surface is - per type, see below;
- **Solver**: element order, device (CPU / GPU), the linear solver, the type's own block.

### 4. Solve

Palace runs on MPI (`palace -np N palace.json`), writes `postpro/*.csv` (and fields, if asked). The runner turns those
into `results.json`, and writes compact views of the final mesh and the saved fields for the Results page.

### 5. Results

Results page > Palace: the summary (the type's answer), the final mesh, the saved fields (|E|, |B|, energy densities,
surface currents) on surfaces and on cut planes.

## Output

Per type:

| Type | Question it answers | Main output | Doc |
|---|---|---|---|
| Electrostatic | What is the capacitance matrix? | Maxwell $C$ of the signal nets (for LOM) | [Electrostatic](knowledge:palace-electrostatic) |
| Eigenmode | What are the modes, their $f$, $Q$, and how much of each sits in each junction? | $f_m$, $Q_m$, participations $p_{mj}$, $\alpha$, $\chi$ (EPR) | [Eigenmode](knowledge:palace-eigenmode) |
| Driven | What does the circuit look like from its ports over frequency? | S-matrix, Touchstone file | [Driven](knowledge:palace-driven) |
| Mode analysis | What are the guided modes of a cross-section? | $k_n$, $n_\text{eff}$, $Z$, $L$, $C$ per length | [Mode analysis](knowledge:palace-mode-analysis) |
| Magnetostatic, Transient | Inductance matrix; time-domain response | (not runnable yet) | [Not yet runnable](knowledge:palace-not-yet) |

## Settings every type shares

- **Finite-element order** (default 2): the polynomial degree of the fields on each element. Order 2 on a given mesh
  is far more accurate than order 1 and costs about 5x the unknowns; order 3 is for small high-accuracy models.
- **Linear solver tolerance**: the relative residual each linear solve stops at ($10^{-10}$ electrostatic, $10^{-8}$
  frequency domain). The app asks for CG on electrostatics (real, symmetric positive definite) and GMRES on the
  complex frequency-domain problems, with Palace's default (multigrid) preconditioner.
- **Refinement**: Palace's AMR (refinement passes, tolerance). See [Mesh and convergence](knowledge:palace-mesh).
- **Box boundaries** (eigenmode, driven): each of the six box faces is PEC (a metal wall: a closed package), PMC (a
  symmetry plane) or absorbing (open space: radiation leaves as loss).
- **Send the mesh made on the Mesh page**: on by default.

## Choosing a type

- Qubit $C_\Sigma$, couplings, LOM: **Electrostatic** (cheapest; no ports, no frequency).
- Qubit and resonator frequencies, $Q$, $\alpha$, $\chi$ with the real environment: **Eigenmode** with junctions as
  $L_J$.
- Feedline transmission, filter response, $\kappa$ through a port, Purcell $T_1(f)$: **Driven** (junctions as ports for
  Black-box quantization).
- $Z_0$, $\varepsilon_\text{eff}$, per-length L and C of a line: **Mode analysis** (2D, seconds).

## References

- Palace source and documentation: [github.com/awslabs/palace](https://github.com/awslabs/palace),
  [problem types](https://awslabs.github.io/palace/stable/guide/problem/),
  [boundaries](https://awslabs.github.io/palace/stable/guide/boundaries/),
  [postprocessing](https://awslabs.github.io/palace/stable/guide/postprocessing/),
  [configuration reference](https://awslabs.github.io/palace/stable/config/reference/).
- R. Anderson et al., "MFEM: a modular finite element methods library", *Comput. Math. Appl.* **81**, 42 (2021) -
  [doi:10.1016/j.camwa.2020.06.009](https://doi.org/10.1016/j.camwa.2020.06.009). The library Palace is built on.
- J.-C. Nédélec, "Mixed finite elements in R³", *Numer. Math.* **35**, 315 (1980) -
  [doi:10.1007/BF01396415](https://doi.org/10.1007/BF01396415). The edge (H(curl)) elements of the field solves.
