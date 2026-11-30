---
id: fast-simulators
title: How the fast modules fit together
section: foundations
order: 1
summary: Which questions the Modules page answers in seconds, what each module takes and gives, and where they sit before and after an Ansys / Palace solve.
module: /modules
status: Overview
---

## Why they can be fast

A 3D finite-element run (HFSS, Q3D, Palace) takes minutes to hours and gigabytes. The modules on the Modules page do
not repeat that work. Some of them are closed-form physics that is evaluated as you type, and the others are
post-processing of a 3D simulation that has already finished, so they take seconds.

- The analytic surface-loss path uses a conformal map of zero-thickness coplanar metal on a thick substrate, so the
  surface fields of a CPW or a pad pair are known in closed form.
- Transmon design and Coherence use the standard transmon formulas (Koch et al. 2007 and the decoherence literature)
  on a circuit described by a handful of numbers.
- QCap capacitance runs SQuADDS's QCap network: a coarse method-of-moments solve corrected by networks trained on
  Ansys Q3D layouts, so it gives the capacitance matrix of a layout in seconds without a full field solve.
- The meander resonator treats a meandered CPW as N coupled lines, using the per-length matrices of a 2D cross-section (typed, or measured from a resonator of the loaded design),
  and finds its resonances from the impedance poles.
- LOM, EPR and black-box quantization take the linear electromagnetics from a finished simulation (a capacitance
  matrix, eigenmodes, or a driven response with the junctions as ports) and add only the junction nonlinearity.

## The modules

| Module | Input | Output | Doc |
|---|---|---|---|
| LOM | a Q3D capacitance export or a Palace electrostatic run, the junctions | $f_{01}$, $\alpha$, $\chi$, $E_J$, $E_C$ | [LOM](knowledge:lom) |
| EPR | an HFSS or Palace eigenmode solve | dressed frequencies, $\alpha$, $\chi$ / ZZ, $\kappa$, $T_1$ | [Palace eigenmode](knowledge:palace-eigenmode) |
| Black-box quantization | a driven solve with the junctions as ports (HFSS, Palace) | modes, $\kappa$, $\chi$ / ZZ, Purcell $T_1$ | [Palace driven](knowledge:palace-driven) |
| Transmon design | target $f_{01}$, $\alpha$ or $E_J$, $E_C$, couplings | the junction or SQUID, $C_\Sigma$, the couplings and flux line to draw | |
| Coherence | a transmon circuit, typed in or handed over from Transmon design, and its surface participations | a $T_1$ / $T_2$ budget | |
| Surface loss | a CPW or a pad pair | $p_\text{MA}$, $p_\text{MS}$, $p_\text{SA}$, $Q$, $T_1$ bound | [overview](knowledge:surface-loss) |
| QCap capacitance | components picked in the Design tab's design | their Maxwell capacitance matrix (QCap network), and its LOM | [QCap](knowledge:qcap) |
| Meander resonator | N, the straight length, the spacing, the bend share, the far-end termination, the N x N inductance and capacitance matrices per length of a 2D cross-section, and the single CPW's L and C | the resonance frequencies of the meandered line | [Meander resonator](knowledge:meander-chen) |

The documented modules are laid out the same way: **Input**, then **What is done** (the math), then **Output**.

## Where they sit

1. **Fast modules**: Transmon design turns the targets into a circuit to draw, Coherence budgets its $T_1$ and $T_2$,
   and the analytic surface loss gives the participations of its lines and pads.
2. **Full 3D solve** (Simulate tab): solve the drawn layout with Ansys or Palace.
3. **Quantization** of that solve: LOM, EPR or black-box quantization turn it into qubit parameters to compare with
   the targets of step 1.
4. **Measurement**: the ground truth; it feeds back the loss tangents and the junction inductance.

## References

- J. Koch et al., "Charge-insensitive qubit design derived from the Cooper pair box", *Phys. Rev. A* **76**, 042319
  (2007) - [doi:10.1103/PhysRevA.76.042319](https://doi.org/10.1103/PhysRevA.76.042319).
- S. E. Nigg et al., "Black-box superconducting circuit quantization", *Phys. Rev. Lett.* **108**, 240502 (2012) -
  [doi:10.1103/PhysRevLett.108.240502](https://doi.org/10.1103/PhysRevLett.108.240502).
- Z. K. Minev et al., "Energy-participation quantization of Josephson circuits", *npj Quantum Inf.* **7**, 131 (2021) -
  [doi:10.1038/s41534-021-00461-8](https://doi.org/10.1038/s41534-021-00461-8).
- C. E. Murray, "Material matters in superconducting qubits" (2021) -
  [doi:10.1016/j.mser.2021.100646](https://doi.org/10.1016/j.mser.2021.100646).
