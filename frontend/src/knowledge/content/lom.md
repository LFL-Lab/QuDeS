---
id: lom
title: LOM (qubit parameters from a capacitance matrix)
section: quantization
order: 1
summary: From a simulated capacitance matrix and the junctions to qubit frequencies, anharmonicities and dispersive shifts - circuit quantization by normal modes and the full junction cosine in a Fock basis.
module: /modules/lom
code: backend/services/lom.py, backend/services/quantum/sources.py, frontend/src/pages/LomPage.jsx, frontend/src/components/CapacitanceLom.jsx
status: Runs on a finished capacitance simulation
---

## Input

- A finished capacitance simulation picked on the LOM page, either an Ansys Q3D matrix export (`*_capacitance.txt`)
  or a Palace [electrostatic](knowledge:palace-electrostatic) run. The page reads the Maxwell matrix $\mathbf C$ from
  it (converted to fF) together with its net names.
- The junctions between the nets, prefilled from the build's circuit hints (the two nets each junction bridges, or a
  net and ground, and its $L_J$) and all editable; optional junction capacitance $C_J$.
- Optional resonators: a net, a bare frequency $f_r$, an impedance $Z_0$, a kind ($\lambda/4$, $\lambda/2$, lumped).
- Grounded nets (held at 0 V; a ground plane that Q3D exported as a net of its own is one), and Fock cutoffs (10 for a
  nonlinear mode, 5 for a linear one by default).

## What is done

### 1. The circuit

The node fluxes $\boldsymbol\Phi$ are those of the nets that are not grounded. For a branch between nets $a$ and $b$
let $\mathbf v$ be its incidence vector ($+1$ at $a$, $-1$ at $b$, nothing for ground). Then

$$\mathbf C \leftarrow \mathbf C + \sum_\text{junctions} C_J\,\mathbf v\mathbf v^T + \sum_\text{resonators} C_r\,\mathbf v\mathbf v^T, \qquad \mathbf L^{-1} = \sum_\text{junctions}\frac{\mathbf v\mathbf v^T}{L_J} + \sum_\text{resonators}\frac{\mathbf v\mathbf v^T}{L_r}$$

A resonator hung on a net is its lumped equivalent near resonance seen from its open (coupled) end, $\omega_r = 2\pi f_r$:

$$C_r = \frac{\pi}{4\omega_r Z_0}\ (\lambda/4), \qquad \frac{\pi}{2\omega_r Z_0}\ (\lambda/2), \qquad \frac{1}{\omega_r Z_0}\ (\text{lumped}), \qquad L_r = \frac{1}{\omega_r^2 C_r}$$

Each junction's Josephson energy is $E_J = \varphi_0^2/L_J$ with $\varphi_0 = \hbar/2e$.

### 2. Free coordinates

Directions of $\boldsymbol\Phi$ with no inductive energy (a floating island, the common mode of a floating two-pad
qubit) have no restoring force. Diagonalize $\mathbf L^{-1} = \mathbf S\,\boldsymbol\Lambda\,\mathbf S^T$ and split
$\mathbf S = [\mathbf S_r\ \mathbf S_n]$ into the range (eigenvalues above $10^{-9}$ of the largest) and the null
space. In the rotated coordinates the free coordinates' conjugate charges are conserved; set to zero, they leave the
effective inverse capacitance of the rest:

$$\mathbf K^{-1} = \Big[(\mathbf S^T\mathbf C\,\mathbf S)^{-1}\Big]_{rr}$$

### 3. Linear normal modes

The linearized Hamiltonian (junctions as inductors) is
$H = \tfrac12\mathbf Q^T\mathbf K^{-1}\mathbf Q + \tfrac12\boldsymbol\Phi_r^T\boldsymbol\Lambda_r\boldsymbol\Phi_r$. With
$\mathbf K^{-1/2}$ the symmetric square root,

$$\mathbf K^{-1/2}\,\boldsymbol\Lambda_r\,\mathbf K^{-1/2}\,\mathbf U = \mathbf U\,\boldsymbol\Omega^2$$

gives the mode frequencies $\omega_m$ and the zero-point node fluxes (one column per mode)

$$\boldsymbol\Phi^\text{zpf} = \mathbf S_r\,\mathbf K^{-1/2}\,\mathbf U\,\text{diag}\sqrt{\hbar/2\omega_m}$$

The zero-point phase of inductor $i$ in mode $m$ is $\varphi_{im} = \mathbf v_i^T\boldsymbol\Phi^\text{zpf}_{:,m}/\varphi_0$,
and its **energy participation**

$$p_{im} = \frac{(\varphi_0\varphi_{im})^2/2L_i}{\hbar\omega_m/4}, \qquad \sum_i p_{im} = 1$$

A mode is a *qubit* if some junction participates more than 5 %; it is labeled by its dominant inductor (> 50 %).

### 4. The nonlinear Hamiltonian

$$\frac{H}{h} = \sum_m f_m\,a_m^\dagger a_m - \sum_j E_J^{(j)}\left[\cos\hat\varphi_j + \frac{\hat\varphi_j^2}{2} - 1\right], \qquad \hat\varphi_j = \sum_m \varphi_{jm}\,(a_m + a_m^\dagger)$$

The quadratic part of the cosine is already in the linear modes, so it is subtracted. The **full cosine** is kept (not
a $\varphi^4$ expansion), which matters for small $E_J/E_C$ and for higher levels. Numerically:

- each mode gets a Fock cutoff: 10 if its largest junction participation is above 0.05, else 5, lowered on the largest
  until the product is at most 3000;
- $\cos\hat\varphi_j$ = Re of the Kronecker product of $e^{i\varphi_{jm}\hat x_m}$, each built on a space 12 levels
  larger and then truncated (a much smaller truncation error than exponentiating the truncated $\hat x$);
- $\hat\varphi_j^2$ is assembled term by term from Kronecker products (no full-size matrix products);
- the lowest eigenvalues are found (scipy `eigh`, a subset).

### 5. Dressed quantities

Each bare Fock state $|n_1 n_2 \ldots\rangle$ needed is assigned the eigenstate with the largest overlap on it. With
$E_{\ldots}$ those energies:

$$f_{01}^{(m)} = E_{1_m} - E_0, \qquad \alpha_m = E_{2_m} - 2E_{1_m} + E_0, \qquad \chi_{mn} = E_{1_m 1_n} - E_{1_m} - E_{1_n} + E_0$$

Per junction, from the effective inverse capacitance in node space $\mathbf K^{-1}_\text{nodes} = \mathbf S_r\mathbf K^{-1}\mathbf S_r^T$:

$$E_C = \frac{e^2\,\mathbf v^T\mathbf K^{-1}_\text{nodes}\mathbf v}{2}, \qquad C_\Sigma = \frac{e^2}{2E_C}$$

## Output

- `modes`: linear and dressed frequency, $\alpha$ (MHz), kind, Fock cutoff, participation of every inductor;
- `chi_mhz`: the matrix of $\chi_{mn}$ (diagonal = $\alpha_m$);
- `junctions`: $L_J$, $C_J$, $E_J$, $E_C$, $E_J/E_C$, $C_\Sigma$;
- `resonators`: their lumped $L_r$, $C_r$;
- warnings: $E_J/E_C < 20$ (offset-charge dispersion not modeled), a resonator no mode is dominated by (strong
  hybridization), Fock cutoffs $\le 3$.

## Limits

> **Limit**
> - Offset charge is ignored (transmon regime).
> - A resonator is one lumped mode: its higher modes and its distributed coupling are not in.
> - Lossless: no $\kappa$, no Purcell (see the Black-box quantization module for that).
> - Only as good as $\mathbf C$: an error $\delta C_\Sigma/C_\Sigma$ moves $f_{01}$ by about half of it.

## References

- U. Vool and M. Devoret, "Introduction to quantum electromagnetic circuits", *Int. J. Circ. Theor. Appl.* **45**, 897
  (2017) - [doi:10.1002/cta.2359](https://doi.org/10.1002/cta.2359), [arXiv:1610.03438](https://arxiv.org/abs/1610.03438).
  Node fluxes, the circuit Hamiltonian and free coordinates (steps 1-3).
- J. Koch et al., "Charge-insensitive qubit design derived from the Cooper pair box", *Phys. Rev. A* **76**, 042319
  (2007) - [doi:10.1103/PhysRevA.76.042319](https://doi.org/10.1103/PhysRevA.76.042319). $E_J$, $E_C$, $C_\Sigma$ and
  the transmon regime.
- S. E. Nigg et al., "Black-box superconducting circuit quantization", *Phys. Rev. Lett.* **108**, 240502 (2012) -
  [doi:10.1103/PhysRevLett.108.240502](https://doi.org/10.1103/PhysRevLett.108.240502). Linear modes plus the junction
  cosine expanded in them (step 4).
- Z. K. Minev et al., "Circuit quantum electrodynamics (cQED) with modular quasi-lumped models" (2021) -
  [arXiv:2103.10344](https://arxiv.org/abs/2103.10344). The lumped-oscillator model from a capacitance matrix, as
  Qiskit Metal's LOM does it.
