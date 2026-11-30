---
id: palace-eigenmode
title: Eigenmode - modes, Q and energy participation
section: palace
order: 3
summary: The resonant modes of the whole chip in its box near a target frequency - complex frequencies (f and Q), each junction's share of each mode's inductive energy, and the first-order EPR Hamiltonian (anharmonicities, cross-Kerr).
module: /simulate
code: backend/services/palace/config.py, backend/services/palace/rf.py
status: Runnable (here and on the HPC)
---

## Input

- The design, the Model & GDS tab (substrate permittivity and **loss tangent**, the box).
- **Junction rows** (Model & GDS tab): each junction's $L_J$ (required), $C_J$, $R_J$.
- **Ports** (optional): lumped ports act as loads (their impedance), wave ports as matched boundaries.
- Palace > Eigenmode: find modes near $f_t$ (5 GHz), number of modes (4), eigensolver tolerance ($10^{-6}$),
  eigensolver (Default / SLEPc / ARPACK), modes whose fields are saved, EPR on/off, Palace AMR passes and tolerance.
- Box boundaries: default all **PEC** (a closed package).

## What is done

### 1. Boundaries

- every conductor (ground and signal): **PEC**, $\hat{\mathbf n}\times\mathbf E = 0$ (superconducting metal);
- each box face: PEC, PMC ($\hat{\mathbf n}\times\mathbf H = 0$) or absorbing (first-order: $\hat{\mathbf n}\times\mathbf H \approx \hat{\mathbf n}\times(\hat{\mathbf n}\times\mathbf E)/\eta_0$);
- each junction: a **lumped port** that is never excited, an $L_J \parallel C_J (\parallel R_J)$ element across its
  rectangle, along its integration direction;
- each lumped port: its resistance $R$ (a load); wave ports: matched (no excitation).

### 2. The eigenproblem

Time-harmonic fields $\mathbf E e^{i\omega t}$ in a source-free box satisfy

$$\nabla\times\mu_r^{-1}\nabla\times\mathbf E - \frac{\omega^2}{c^2}\,\varepsilon_r\,\mathbf E = 0$$

with $\varepsilon_r$ complex in lossy dielectrics ($\varepsilon_r(1 - i\tan\delta)$). Discretized with Nédélec edge
elements, and with the lumped elements' surface admittance on their rectangles (an inductor adds a stiffness-like term
$\propto 1/L$, a capacitor a mass-like term $\propto C$, a resistor or absorbing face a damping term $\propto i\omega$):

$$\big(\mathbf K + i\omega\,\mathbf C + (i\omega)^2\mathbf M\big)\,\mathbf e = 0$$

a **quadratic** eigenvalue problem when there is any loss (linear, $\mathbf K\mathbf e = \omega^2\mathbf M\mathbf e$,
when there is none). Palace solves it with SLEPc (or ARPACK) using a **shift-and-invert** around the target
$\omega_t = 2\pi f_t$: the $N$ eigenvalues nearest the target converge first, each to the given relative tolerance.

### 3. Frequency and Q

Each mode has a complex angular frequency $\omega = \omega' + i\omega''$:

$$f = \frac{\omega'}{2\pi}, \qquad Q = \frac{\omega'}{2\omega''}$$

$Q$ includes every loss in the model: the lumped ports' resistances (a feedline's 50 Ω ends: $\kappa$), dielectric
loss tangents, an absorbing face (radiation), junction $R_J$. With no loss anywhere $Q = \infty$. Written to
`eig.csv`.

### 4. Energy participation

For each mode $m$ and junction $j$, Palace reports the share of the mode's **inductive** energy stored in the junction's
inductor (`port-EPR.csv`):

$$p_{mj} = \frac{\tfrac12 L_j\,|I_{mj}|^2}{\mathcal E_{\text{ind},m}}$$

### 5. EPR Hamiltonian (first order)

When EPR is on, the app quantizes with the energy-participation method (Minev et al. 2021). With
$E_J = (\hbar/2e)^2/L_J$ and $hf_m$ the mode energy, the zero-point phase of junction $j$ in mode $m$ is

$$\varphi_{mj}^2 = \frac{p_{mj}\,h f_m}{2E_J}$$

and to first order in the junction nonlinearity (the quartic term of the cosine):

$$\alpha_m = -\sum_j \frac{E_J}{2}\,\varphi_{mj}^4, \qquad \chi_{mn} = -\sum_j E_J\,\varphi_{mj}^2\varphi_{nj}^2$$

(the Black-box and LOM modules go beyond first order; for a transmon the first-order $\alpha$ is the usual
$\approx -E_C$).

### 6. Palace's AMR and modes

The error indicator drives refinement toward wherever the solved modes have field, so
with AMR on ask for as few modes as the question needs.

## Output

`results.json`: per mode $f$ (GHz) and $Q$; the junctions ($L_J$); `participation` $p_{mj}$; with EPR, `epr`:
$\alpha_m$ and the $\chi_{mn}$ matrix. Saved fields (|E|, |B|,
energy densities) for the Results page.

## Tips

- Put the target a little below the mode you want: shift-and-invert finds the nearest ones, box modes included.
- A transmon-resonator pair: $N \ge 2$, and look at $p_{mj}$ to tell which is the qubit.
- $Q$ of a resonator coupled to a feedline needs the feedline's ends as 50 Ω lumped ports (or wave ports).
- An absorbing face adds radiation loss; with an all-PEC box, high-$Q$ modes are limited only by the materials and
  ports.

## References

- Palace, [problem types: Eigenmode](https://awslabs.github.io/palace/stable/guide/problem/) and
  [postprocessing](https://awslabs.github.io/palace/stable/guide/postprocessing/) (`eig.csv`, `port-EPR.csv`).
- Z. K. Minev et al., "Energy-participation quantization of Josephson circuits", *npj Quantum Inf.* **7**, 131 (2021)
  - [doi:10.1038/s41534-021-00461-8](https://doi.org/10.1038/s41534-021-00461-8). EPR, $\varphi_{mj}$, $\alpha$ and
  $\chi$ to first order.
- V. Hernandez, J. E. Roman and V. Vidal, "SLEPc: a scalable and flexible toolkit for the solution of eigenvalue
  problems", *ACM Trans. Math. Softw.* **31**, 351 (2005) -
  [doi:10.1145/1089014.1089019](https://doi.org/10.1145/1089014.1089019). The eigensolver.
- J.-C. Nédélec (1980), [doi:10.1007/BF01396415](https://doi.org/10.1007/BF01396415). Edge elements.
