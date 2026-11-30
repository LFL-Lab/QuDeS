---
id: surface-loss
title: Surface loss - overview
section: surface-loss
order: 1
summary: What goes in, the two ways the surface fields are computed (conformal map and Palace cross-section), the shared thin-layer formulas and what comes out.
module: /modules/surface-loss
code: backend/services/surface_loss/analytic.py, backend/services/surface_loss/palace_xsec.py
status: Checked against Palace cross-sections
---

## Why participation

Two-level-system (TLS) defects in thin amorphous layers at a device's surfaces (native oxides, residues) are a leading
loss in superconducting resonators and qubits. Each interface layer $i$ has a loss tangent $\tan\delta_i$ and holds a
fraction $p_i$ of the mode's electric energy, its **participation**:

$$\frac1Q = \sum_i p_i\tan\delta_i, \qquad T_1 \le \frac{Q}{2\pi f}$$

Three interfaces: **MA** (metal-air / vacuum), **MS** (metal-substrate), **SA** (substrate-air), plus the bulk
substrate.

## Input

| Input | Used by | Default |
|---|---|---|
| Kind: CPW (center width, gap) or pad pair (pad width, gap between pads) | analytic, Palace | CPW 10 / 6 um |
| Substrate permittivity $\varepsilon_s$ | both | 11.45 |
| Per interface: thickness $t$, permittivity $\varepsilon_i$, $\tan\delta_i$ | both | 3 nm, 10, $2\times10^{-3}$ (placeholders) |
| Edge cutoff | both | the thinnest layer's thickness |
| Substrate $\tan\delta$ | both | $10^{-7}$ |
| Frequency (for the $T_1$ bound) | both | - |
| Metal thickness, substrate, ground beyond each gap, vacuum, order, AMR | Palace | 0.2 um, 500 um, 200 um, 500 um, order 2, AMR off |

## What is done

| Path | Takes | Does | Gives |
|---|---|---|---|
| [Conformal map](knowledge:surface-loss-analytic) | CPW / pads, $\varepsilon_s$, layers | closed-form surface field of zero-thickness metal, integrated with an edge cutoff | $p_\text{MA}$, $p_\text{MS}$, $p_\text{SA}$, $C$ per length, a size scan (ms) |
| [Palace cross-section](knowledge:surface-loss-palace) | the same + metal thickness | 2D FEM electrostatics with interface postprocessing | the same with sidewalls (s - min) |

Both share the **thin-layer energy** forms and the **edge cutoff** below.

## The thin-layer energy

A layer is far thinner than any feature, so the field in it follows from the field just outside, with the boundary
conditions deciding which component is continuous:

$$U_\text{MA} = \frac{\varepsilon_0 t}{2\varepsilon_i}\int_\text{metal}E_\text{vac}^2, \qquad U_\text{MS} = \frac{\varepsilon_0 t}{2\varepsilon_i}\int_\text{metal}\varepsilon_s^2E_\text{sub}^2, \qquad U_\text{SA} = \frac{\varepsilon_0\varepsilon_i t}{2}\int_\text{gaps}E_t^2$$

$E_\text{vac}$, $E_\text{sub}$ are the normal fields just off the metal on its vacuum and substrate sides. On the
metal $D$ is normal and continuous into the layer, so the layer's field is $D/\varepsilon_0\varepsilon_i$ (hence the
$1/\varepsilon_i$, and $\varepsilon_s^2$ on the substrate side). For a sheet on a thick substrate with vacuum above,
$E_\text{sub} = E_\text{vac}$ (the potential is the same function above and below). In the gaps $E$ is tangential and
continuous. Then $p_i = U_i/U$, $U = \frac12 CV^2$ (or $\frac12\sum Q_nV_n$).

## The edge cutoff

At a thin conductor's edge $E \propto d^{-1/2}$, so $\int E^2$ **diverges logarithmically**. The thin-layer model stops
holding within about a layer thickness of the edge, so every path cuts each edge off at that distance (the thinnest
layer, 3 nm by default). Results depend on it through $\ln(\text{cutoff})$ only.

> **Note**
> A finite-element participation with no cutoff never converges. It keeps growing as the corner mesh is refined, like the
> logarithm of the inverse cutoff. A $p$ quoted without its cutoff or corner mesh cannot be compared with another.

## Output

Per interface: $p$, $t$, $\varepsilon_i$, $\tan\delta$, $Q_i = 1/(p_i\tan\delta_i)$; the substrate's $p$ and $Q$; the total
surface participation; $Q_\text{total}$; at a frequency the $T_1$ bound $Q/2\pi f$. Analytic: also $C$ per length and a
scan of $Q$ against size. Palace: each AMR iteration's numbers.

## References

- J. Wenner et al., "Surface loss simulations of superconducting coplanar waveguide resonators", *Appl. Phys. Lett.*
  **99**, 113513 (2011) - [doi:10.1063/1.3637047](https://doi.org/10.1063/1.3637047),
  [arXiv:1107.4698](https://arxiv.org/abs/1107.4698).
- C. Wang et al., "Surface participation and dielectric loss in superconducting qubits", *Appl. Phys. Lett.* **107**,
  162601 (2015) - [doi:10.1063/1.4934486](https://doi.org/10.1063/1.4934486),
  [arXiv:1509.01854](https://arxiv.org/abs/1509.01854).
- J. Gao et al., *Appl. Phys. Lett.* **92**, 152505 (2008) - [doi:10.1063/1.2906373](https://doi.org/10.1063/1.2906373),
  [arXiv:0802.4457](https://arxiv.org/abs/0802.4457). Surface distribution of TLS.
- J. M. Martinis et al., "Decoherence in Josephson qubits from dielectric loss", *Phys. Rev. Lett.* **95**, 210503
  (2005) - [doi:10.1103/PhysRevLett.95.210503](https://doi.org/10.1103/PhysRevLett.95.210503).
- C. E. Murray, "Material matters in superconducting qubits", *Mater. Sci. Eng. R* **146**, 100646 (2021) -
  [doi:10.1016/j.mser.2021.100646](https://doi.org/10.1016/j.mser.2021.100646).
