---
id: palace-driven
title: Driven - S-parameters over a sweep
section: palace
order: 4
summary: The frequency response seen from the ports - each port excited in turn, the full S-matrix over a sweep with Palace's adaptive (reduced-order) sweep, a Touchstone file, and junctions as ports for black-box quantization.
module: /simulate
code: backend/services/palace/config.py, backend/services/palace/rf.py
status: Runnable (here and on the HPC)
---

## Input

- The design, the Model & GDS tab (substrate permittivity and loss tangent, the box), junction rows.
- **Ports** (at least one): lumped ports (an impedance across a gap, along an integration direction) and/or wave ports
  (a rectangle on a box face, with a de-embedding offset).
- Palace > Driven: start / stop / step (4-8 GHz, 10 MHz), save fields every $n$-th point (0), **adaptive sweep
  tolerance** ($10^{-3}$; 0 = solve every point), write a Touchstone file (on), **junctions as ports** (off).
- Box boundaries: default all **absorbing** (an open chip).

## What is done

### 1. Boundaries and ports

- every conductor: PEC; each box face: PEC, PMC or absorbing (second order in a driven problem);
- each **lumped port** $k$: a surface impedance over its rectangle equivalent to the resistor $R_k$, plus an excitation;
- each **wave port**: the port's 2D cross-section is solved for its fundamental mode (as in
  [Mode analysis](knowledge:palace-mode-analysis)), and the boundary absorbs that mode and launches it when excited;
- each **junction**: an unexcited $L_J \parallel C_J$ lumped element - or, with *junctions as ports*, a 50 Ω port of
  its own (numbered after the other ports).

### 2. The equation

For each frequency $\omega$ and each excited port, the time-harmonic Maxwell equation with sources:

$$\nabla\times\mu_r^{-1}\nabla\times\mathbf E - \frac{\omega^2}{c^2}\,\varepsilon_r\,\mathbf E + \text{(port and absorbing terms)} = \text{(port excitation)}$$

Discretized: $\big(\mathbf K + i\omega\mathbf C - \omega^2\mathbf M\big)\mathbf e = \mathbf b(\omega)$, a complex linear
system solved by GMRES with a multigrid preconditioner (the app turns on Palace's complex coarse solve, which can be
faster for a frequency-domain problem; see the Palace documentation).

### 3. S-parameters

Each port in turn is excited with an incident wave; the voltages (lumped) or modal amplitudes (wave) at every port
give one column of the scattering matrix:

$$S_{ij}(\omega) = \frac{b_i}{a_j}, \qquad \text{for lumped ports } S_{ij} = \frac{V_i - \delta_{ij}V_j^{\text{inc}}}{V_j^{\text{inc}}}$$

normalized to each port's own reference impedance. One run gives the whole matrix (Palace writes magnitude in dB and
phase in degrees, `port-S.csv`).

### 4. Adaptive sweep

With an adaptive tolerance, Palace does not solve every frequency. It builds a **reduced-order model** (a projection of
the system onto the solutions at a few frequencies), adds the frequency where the model's estimated error is largest,
and repeats until the error is below the tolerance everywhere; every requested point is then evaluated from the model.
A fine sweep (thousands of points, sharp resonances) costs a few dozen solves.

### 5. Touchstone

The S-matrix is written as `<project>.s<N>p` (real/imaginary format, each port's own reference impedance): it opens in
a Touchstone block of the Schematic tab, in scikit-rf, or in any RF tool.

### 6. Junctions as ports (black-box quantization)

With *junctions as ports*, each junction is a 50 Ω port instead of $L_J \parallel C_J$. The Touchstone file then goes to
Modules > Black-box quantization, which puts each $L_J$ back across its port, finds the modes as the poles of the
impedance seen by the junctions, and gives $f$, $\kappa$, $\chi$ / ZZ and Purcell $T_1(f)$ - including the dissipation
through every port.

## Output

`results.json`: the ports (index, name, kind, impedance), the frequencies and the S-matrix; the Touchstone file; saved
fields at the saved points.

## Tips

- Port impedance should match the line it terminates (50 Ω for a 50 Ω feedline), or every port reflects.
- Wave ports need the line to meet the box face square and the face's own boundary does not matter under the port.
- A high-$Q$ resonance between sweep points: the adaptive sweep finds it; a fixed sweep with a coarse step can miss it.

## References

- Palace, [problem types: Driven](https://awslabs.github.io/palace/stable/guide/problem/),
  [boundaries (lumped / wave ports, absorbing)](https://awslabs.github.io/palace/stable/guide/boundaries/),
  [postprocessing](https://awslabs.github.io/palace/stable/guide/postprocessing/) (`port-S.csv`).
- S. E. Nigg et al., "Black-box superconducting circuit quantization", *Phys. Rev. Lett.* **108**, 240502 (2012) -
  [doi:10.1103/PhysRevLett.108.240502](https://doi.org/10.1103/PhysRevLett.108.240502). Why a driven response at the
  junctions' ports quantizes the circuit.
- J.-C. Nédélec (1980), [doi:10.1007/BF01396415](https://doi.org/10.1007/BF01396415). Edge elements.
