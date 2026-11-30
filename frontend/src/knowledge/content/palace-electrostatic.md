---
id: palace-electrostatic
title: Electrostatic - the capacitance matrix
section: palace
order: 2
summary: Laplace's equation on the 3D mesh with each signal net at 1 V in turn, the Maxwell capacitance matrix from the solutions - the Q3D-equivalent answer the LOM page takes.
module: /simulate
code: backend/services/palace/config.py, backend/services/palace/runner.py
status: Runnable (here and on the HPC)
---

## Input

- The design and the Model & GDS tab: substrate permittivity and thickness, the vacuum box.
- Palace > Electrostatic: element order (2), Palace AMR passes (3) and tolerance ($10^{-3}$), linear tolerance
  ($10^{-10}$).
- The initial mesh (Mesh page).

No ports, no frequency, no junction values: junctions are left open, so the two sides of a junction are two nets.

## What is done

### 1. Nets to boundaries

- every metal body holding ground-plane metal, and the **outer wall** of the box: `Ground` (0 V);
- every other body (a signal net): a numbered `Terminal`, in the order of the signal nets, so row $i$ of the matrix is
  net $i$.

### 2. The equation

With no time dependence, $\nabla\times\mathbf E = 0$, so $\mathbf E = -\nabla V$, and Gauss's law in the dielectrics
gives

$$-\nabla\cdot\big(\varepsilon_0\varepsilon_r(\mathbf x)\,\nabla V\big) = 0 \quad \text{in the volumes}$$

For each terminal $j$ Palace solves it with $V = 1$ on terminal $j$ and $V = 0$ on every other terminal and on ground
(Dirichlet conditions), by continuous (H1) finite elements of the chosen order, CG with a multigrid preconditioner.

### 3. The capacitance matrix

The charge on conductor $i$ for excitation $j$ is the flux of $\mathbf D$ out of its surface,
$Q_i^{(j)} = -\oint_{S_i}\varepsilon\,\nabla V^{(j)}\cdot\hat{\mathbf n}\,dS$ (the normal points out of the metal), and

$$C_{ij} = Q_i^{(j)}, \qquad \text{equivalently} \qquad C_{ij} = \int_\Omega \varepsilon\,\nabla V^{(i)}\cdot\nabla V^{(j)}\,dV$$

The energy form is the one that converges fastest with the mesh (it is variational: the error is the square of the
field error). Palace writes the Maxwell matrix to `terminal-C.csv` (farads); diagonal $C_{ii} > 0$, off-diagonal
$C_{ij} \le 0$.

### 4. Convergence

AMR (Palace's own, default 3 passes) re-solves on refined meshes. With the voltages fixed,
the finite-element field minimizes the energy over the discrete space, so the discrete energy - and every self
capacitance $C_{ii} = 2W^{(i)}$ at 1 V - is at least the true value and falls as the mesh is refined. Mutual entries
have no such bound and can move either way: judge convergence on every entry over two passes, not on one number.

## Output

`results.json`: `nets` (signal nets, in terminal order), `matrix_F` (Maxwell, farads), `kind: maxwell`. The LOM page
reads it directly; the Simulation Tracker keeps it.

## References

- Palace, [problem types](https://awslabs.github.io/palace/stable/guide/problem/) and
  [postprocessing](https://awslabs.github.io/palace/stable/guide/postprocessing/) (Electrostatic, `terminal-C.csv`).
- R. Anderson et al. (2021), [doi:10.1016/j.camwa.2020.06.009](https://doi.org/10.1016/j.camwa.2020.06.009). MFEM's H1
  elements and multigrid.
- K. Nabors and J. White (1991), [doi:10.1109/43.97624](https://doi.org/10.1109/43.97624). The Maxwell capacitance
  matrix convention shared with Q3D.
