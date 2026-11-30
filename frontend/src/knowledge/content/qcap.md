---
id: qcap
title: QCap - capacitance matrix from the SQuADDS network
section: capacitance
order: 1
summary: SQuADDS's QCap, a coarse thin-film method of moments corrected by graph networks trained on the SQuADDS_PlanarCapacitance Ansys Q3D designs, on components picked in the Design tab's design, and the Q3D dataset it was trained on.
module: /modules/qcap
code: backend/services/qcap/geometry.py, backend/services/qcap/layout.py, backend/services/qcap/solve.py, backend/services/qcap/worker.py, backend/services/qcap/compare.py, frontend/src/pages/QcapCapacitancePage.jsx, frontend/src/pages/CapacitanceDatabasePage.jsx
status: Checked end to end on a Qiskit Metal TransmonPocket; the published accuracy is QCap's own
---

## Input

- The Design tab's design, built, and the components picked on the QCap capacitance subtab. Or the layout open in GDS 4 Fab
  (see "A layout from GDS 4 Fab" below), where nets are picked instead of components.
- A margin: metal this far around the picked components is included, and everything is clipped to that window.
- The substrate of the chip: its permittivity (from its material, silicon 11.45) and thickness (the chip's). When none
  is set, QCap's training substrate is used: 350 um silicon, as the SQuADDS_PlanarCapacitance dataset card states.
- The model: `qcap` (two coarse solves, extrapolated, corrected by the networks) or `qcap-fast` (a learned prior in
  place of the solves; screening of the trained component families only).
- The model files (7 files, MIT license) from
  [huggingface.co/SQuADDS/QCap](https://huggingface.co/SQuADDS/QCap), downloaded on request into
  `user_data/squadds/QCap` and checked against the sha256 values SQuADDS publishes.

## What is done

### 1. The conductors around the pick

The build's metal (ground plane and every shape that is not a cut-out, a helper or a junction) is merged into bodies
of touching metal. A body that touches the ground plane is ground. The window is the bounding box of the picked
components' bodies, the margin wider on every side, and every body is clipped to it. Bodies that are not picked and
not ground stay in as nets of their own, held at 0 V while another net is driven, as Q3D does, so their screening is in
the numbers. Junctions are left out, so the two pads of a qubit are two nets; each junction in the window is reported
with the two nets it bridges and the $L_J$ its component gives, for the LOM under the result.

A pick on a flip-chip pair has metal on two facing chip faces. QCap knows one face and no gap, so such a pick is
refused.

### A layout from GDS 4 Fab

The source selector of the page switches from the Design tab to the document and cell open in GDS 4 Fab. The page says
so when nothing is open there. Each layer of the cell gets a role, with the wording of the Simulate Import GDS dialog:
Metal, Cut-out (etched from the metal) or Ignore. The default of a layer is the role that dialog would guess, and a
helper layer counts as Ignore. The roles are remembered per file path in the browser.

The metal is the Metal layers minus the Cut-out layers, for the cell and everything below it. A Cut-out is subtracted
from every Metal layer, so a Cut-out polygon is the etched area itself (the gaps around a pad), not a region that also
holds the pad. Each connected piece of metal is one net. The largest piece that reaches the edge of the metal's
bounding box is the ground and is named `ground`; the others are `body_1`, `body_2` and so on from the largest area
down. If no piece reaches the edge, the largest one is taken as the ground and the page says so. Nets are picked by
clicking a body in the view or ticking it in the list. The window, the margin and the model are as for the Design tab, and from here on the conductors are handled exactly as in step 1 above. The conversion
is `backend/services/gds_source.py`.

What a GDS has no way to say is left out: junctions are not found (the junction layers are Ignore), so there is no
LOM under the result, and the substrate is the default silicon. The estimate is recorded in the Simulation Tracker with
the GDS file and cell as its design.

### 2. The layout in QCap's convention

The window's ground is written on GDS layer 1/0 and every other net on 1/10, holes as keyhole polygons. QCap reads
the conductors as the connected bodies of 1/10 in file order. The app then matches each body to its net by a point
inside it. A net that the window cut into separate pieces comes back as several bodies, and they are joined by adding
their rows and columns: shorting nets $i$ and $j$ puts them at one potential, so the joined net's charge is
$Q_i + Q_j$ and

$$C_{(ij),k} = C_{ik} + C_{jk}, \qquad C_{(ij),(ij)} = C_{ii} + 2C_{ij} + C_{jj}.$$

### 3. The physics prior

QCap's prior is a thin-film method of moments on a coarse grid of the layout, solved at two grid scales
$p = 1.5$ and $p = 3$ and extrapolated to zero cell size (Richardson extrapolation). The substrate is a slab of the
given permittivity and thickness. This prior alone scores about 1.8 % on new layouts in the QCap paper.

### 4. The correction

Graph networks read a geometric embedding of the layout, with one node per conductor (ground included) described
by its shape (area, aspect, elongation, compactness, the narrowest half-width, Fourier and granulometry spectra of its
outline) and one edge per pair of conductors, and predict a correction to every entry of the prior. The model ships
three trained networks (three seeds). The served model was trained on every labeled design of the dataset, so on
those designs its answer is in-sample.

Because the ground is one of the nodes, the correction depends on the shape of the ground around the conductors.
Its training layouts had the conductors in a closed pocket of ground, so a
window that cuts through the pocket puts QCap outside its training data. The page says whether the window's ground
closes around the pick and how much ground is left past the pocket, and warns when it does not close. A thin ring of
ground past the pocket makes the estimate less reliable; the app applies no threshold to it.

### 5. Where it runs

torch, the networks and the numba-compiled solver live in a long-lived worker process (`services/qcap/worker.py`),
never in the API process. The first estimate compiles the solver, which can take up to a few minutes once
(cached in `user_data/squadds/numba`). Afterwards a layout takes one to a few seconds, and a layout seen before (same
geometry hash) comes back at once.

## Output

- `nets` and `matrix_fF`: the Maxwell capacitance matrix of the nets in the window, ground excluded (ground is the
  reference), in fF.
- `junctions`: the junctions in the window and the nets each bridges, for the LOM.
- `details.qcap`: QCap's own warnings (its physical checks, gaps below its resolution floor, metal it ignored, the
  QCap-Fast screening card), its timing, the substrate it was given, and `ground` (whether the window closes the
  ground around the pick, and the narrowest rim of ground past the pocket).
- `notes`: where the layout leaves QCap's training range (the ground window, more than 7 conductors, another
  substrate, a net the window cut in two).

The result can be saved with the Simulation Tracker (kind `estimate.qcap`).

## The dataset

Modules > Capacitance database browses SQuADDS_PlanarCapacitance (CC-BY-4.0): Ansys Q3D Maxwell matrices of
interdigital, paddle, concentric, star and multipad-star capacitors, Xmon, TransmonPocket and shielded concentric
qubits, and generated layouts, all on 350 um silicon with zero-thickness metal. The tables (designs, layouts,
simulations, labels; about 32 MB) download on request; a design's GDS is fetched when it is opened. **Compare** solves
the design with QCap and QCap-Fast and marks every entry with its difference from Q3D. The dataset names the nets
G, N, S, P1, ... in the order of the conductor bodies in the GDS, which is QCap's C1, C2, ... order. On a labeled
design QCap is in-sample: its agreement there says how well it learned the data, not how it does on a new layout.

## Accuracy

QCap's model card gives a 1.05 % median error against Ansys Q3D on new layouts. A window that cuts the ground open
around the pick (the page warns) puts the layout outside QCap's training range, where its numbers are not to be
trusted: give it a margin that closes the ground around the pick.

## Assumptions

- One chip face, zero-thickness metal, isotropic substrate.
- Junctions are open (the two pads are separate nets), as in Q3D.
- The ground is clipped to the window. QCap is sensitive to that clipping: give it a generous margin.

## References

- S. A. Shanto et al., "QCap: a physics-corrected graph neural network for the capacitance matrix of any planar
  superconducting device layout" (2026),
  [lfl-lab.github.io/SQuADDS/ml-paper/paper](https://lfl-lab.github.io/SQuADDS/ml-paper/paper/).
- S. Shanto et al., "SQuADDS: A validated design database and simulation workflow for superconducting qubit
  design", Quantum 8, 1465 (2024), [doi:10.22331/q-2024-09-09-1465](https://doi.org/10.22331/q-2024-09-09-1465).
- The model and the dataset: [huggingface.co/SQuADDS/QCap](https://huggingface.co/SQuADDS/QCap) (MIT) and
  [huggingface.co/datasets/SQuADDS/SQuADDS_PlanarCapacitance](https://huggingface.co/datasets/SQuADDS/SQuADDS_PlanarCapacitance)
  (CC-BY-4.0).
