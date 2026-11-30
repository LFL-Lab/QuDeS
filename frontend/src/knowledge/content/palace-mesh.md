---
id: palace-mesh
title: Mesh and convergence
section: palace
order: 6
summary: How the initial mesh is made (Meshwell, with automatic sizes), and how it is converged with Palace's AMR.
module: /simulate/mesh
code: backend/services/mesh/mesher.py, backend/services/mesh/spec.py, backend/services/palace/runner.py, backend/services/palace/config.py
status: Shared by every 3D type
---

## Input

- The Mesh page's settings: mesher, edge cells, smallest size `min_um`, growth per um, largest size `max_um`, elements
  per wavelength at a frequency, fine-mesh rules from the Simulate page.
- Per Palace type: AMR passes and tolerance.

## What is done

### 1. The initial mesh

The GDS is read, every merged metal body matched to a net, and the 3D model built: the substrate block(s) in a vacuum
box, conductors as zero-thickness surfaces on the substrate top, built with OpenCASCADE booleans through Meshwell and
meshed by Gmsh. One chip is meshed; a chip stack (flip chip) is not meshed here. The GDS is written on the design's GDS
grid (1 nm unless the Design tab sets a finer unit or a two-step snap), and the metal and the fine-mesh rules are cut
on its database unit, which is also Meshwell's point tolerance.

**Automatic sizes**: at each metal edge facing a gap the local width (that gap, or the trace the edge bounds) divided by
`edge_cells`, never below `min_um`; away from the edges growing linearly by `growth` per um; never more than `max_um`,
nor a wavelength over `per_wavelength` at `freq_ghz`:

$$h(\mathbf x) = \min\!\Big(\max\big(\tfrac{w_\text{local}}{n_\text{edge}},\ h_\text{min}\big) + \gamma\,d(\mathbf x),\ \ h_\text{max},\ \ \frac{c}{f\sqrt{\varepsilon_r}\,n_\lambda}\Big)$$

($d$ = distance to the nearest metal edge, $\varepsilon_r$ = 1 in vacuum).

### 2. Palace's AMR (Model.Refinement)

Palace solves, estimates the error per element, marks elements by **Dörfler marking** (the smallest set holding a
fraction 0.7 of the total squared error; `UpdateFraction`), **bisects** them (conforming refinement), and solves again -
up to the given passes or until the error estimate is below the tolerance. Nodes never move and nothing coarsens, so
DOFs can grow fast; it is the default only for Electrostatic (3 passes).

> **Note**
> The AMR stop test is on Palace's error estimate of the field; the outputs are derived from the field. For a
> capacitance matrix, check that every entry has settled over two passes, within a tolerance you choose.

## Output

The final mesh (the Results page's Mesh tab).

## References

- W. Dörfler, "A convergent adaptive algorithm for Poisson's equation", *SIAM J. Numer. Anal.* **33**, 1106 (1996) -
  [doi:10.1137/0733054](https://doi.org/10.1137/0733054). The marking strategy of Palace's AMR.
- O. C. Zienkiewicz and J. Z. Zhu, "The superconvergent patch recovery and a posteriori error estimates", *Int. J.
  Numer. Methods Eng.* **33**, 1331 (1992) - [doi:10.1002/nme.1620330702](https://doi.org/10.1002/nme.1620330702).
  Recovery-based error indicators like Palace's.
- Palace, [model and mesh](https://awslabs.github.io/palace/stable/guide/model/) (refinement settings).
- [Meshwell](https://github.com/simbilod/meshwell), the CAD-to-Gmsh layer the mesher uses.
- J. Meixner (1972), [doi:10.1109/TAP.1972.1140243](https://doi.org/10.1109/TAP.1972.1140243). Why the field at metal
  edges converges slowly.
