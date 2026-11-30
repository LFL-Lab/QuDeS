---
id: palace-mode-analysis
title: Mode analysis - guided modes of a cross-section
section: palace
order: 5
summary: A 2D eigenproblem on the cross-section along a line you draw - propagation constant, effective index, and each conductor's characteristic impedance and L, C per length, in seconds.
module: /simulate
code: backend/services/palace/config.py, backend/services/palace/runner.py, backend/services/cross_section.py
status: Runnable (here and on the HPC)
---

## Input

- The design and a **cut line** drawn in the Simulate viewer (Cross-section panel); the Model & GDS tab's substrate
  (permittivity, loss tangent), vacuum above and below.
- Palace > Mode analysis: frequency (5 GHz), number of modes (1), target effective index (blank: from the materials),
  tolerance ($10^{-6}$), modes whose fields are saved, characteristic impedance (on), extra width beyond the line ends,
  element sizes at and far from the metal (blank: automatic), order (2).

## What is done

### 1. The 2D domain

The design is cut along the line: every metal crossing becomes an interval at its layer's height and thickness, the
substrate and the vacuum above and below make the box (plus the extra side margin), and the outer wall is PEC. Gmsh
meshes it directly in the (x along the cut, z) plane: element size at the metal a third of the smallest width, thickness
or gap (0.1-2 um), growing to a tenth of the section's width.

### 2. The eigenproblem

Fields of a mode guided along the line (out of the plane, $y$) vary as $e^{i(\omega t - k_n y)}$. Substituting into
Maxwell's equations gives a 2D eigenproblem in the cross-section for the propagation constant $k_n$ at the given
$\omega$ (all conductors PEC, no terminals):

$$\mathbf A(\omega)\,\mathbf u = k_n^2\,\mathbf B\,\mathbf u$$

(the transverse field by edge elements, the longitudinal one by nodal elements). Palace finds the $N$ modes nearest the
target index $n_t$ (searching near $k_n = n_t\,\omega/c$), and reports

$$n_\text{eff} = \frac{k_n}{k_0}, \qquad k_0 = \frac{\omega}{c}, \qquad \text{Im}\,k_n:\ \text{the attenuation (dielectric loss)}$$

### 3. Characteristic impedance (power-voltage)

For each signal conductor the app draws the **voltage path**: a straight line across the gap from the conductor's edge
to the nearest ground metal on its layer, at the layer's mid-height. With $V = \int_\text{path}\mathbf E\cdot d\mathbf l$
and $P$ the mode's power flow,

$$Z_{PV} = \frac{|V|^2}{2P}, \qquad L = \frac{Z\,\text{Re}\,k_n}{\omega}, \qquad C = \frac{\text{Re}\,k_n}{\omega Z}$$

(per unit length). A conductor with no ground beside it on its layer gets no impedance.

## Output

`results.json`: per mode $k_n$ (1/m, real and imaginary), $n_\text{eff}$, the solver's error estimates and, per
signal conductor, $Z_{PV}$ (Ω), $L_{PV}$ (H/m), $C_{PV}$ (F/m).

## Tips

- A CPW on silicon has $n_\text{eff} \approx \sqrt{(\varepsilon_r + 1)/2} \approx 2.5$; if the wrong mode comes out,
  set the target index.
- The power-voltage $Z$ needs a ground on the conductor's own layer; a microstrip-like line over a far plane has none
  by this definition.

## References

- Palace, [problem types: Boundary mode](https://awslabs.github.io/palace/stable/guide/problem/) and
  [examples](https://awslabs.github.io/palace/stable/examples/examples/) (`cpw2d`).
- C. P. Wen (1969), [doi:10.1109/TMTT.1969.1127105](https://doi.org/10.1109/TMTT.1969.1127105). The CPW closed form
  to check $Z$ and $n_\text{eff}$ against.
- R. Simons, *Coplanar Waveguide Circuits, Components, and Systems* (Wiley, 2001) -
  [doi:10.1002/0471224758](https://doi.org/10.1002/0471224758). Impedance definitions for CPW.
