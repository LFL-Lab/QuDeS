---
id: junction-circuits
title: Junction circuits
section: foundations
order: 5
summary: One description of a Josephson-junction structure, used by GDS 4 Fab, the Design tab and Simulate. Pads on metal edges, wires of their own widths and junctions on the wires, drawn from templates (a single junction, a two-pad SQUID) or by hand. What it draws for the fab, what it becomes in a simulation and why.
code: backend/services/jj_circuit.py, backend/services/gdsfab.py, backend/services/layout/metal_internal/junction_circuit.py, frontend/src/gdsfab/circuitEdit.js, frontend/src/utils/junctionCircuit.js, frontend/src/components/gdsfab/JunctionPanel.jsx
status: Built
---

## What a junction circuit is

A junction circuit is three kinds of parts. A pad sits on a metal edge where the junction metal lands on the base
metal. A wire is a line of its own width between two or more points. A junction sits on a wire. The whole circuit is
one JSON description in micrometers, so the same structure can be drawn in GDS 4 Fab, placed in the Design tab and
simulated, and it can be edited by hand outside the app.

No size is built in. Every size is set by the user: a pad's box, a wire's width, a junction's finger width, finger
length, taper length and gap, and every setting of a template. A circuit with a size missing is refused with the list
of what is still to be set, and the panels show those fields empty and outlined until they are filled in.

A pad is a box on the metal edge. In the pad's own frame (u pointing out of the metal into the gap, v along the edge),
it reaches `inset` past the edge into the gap, `back` behind the edge (behind the cut-out's deepest point when it has
one), and `side` past the cut-out's top and bottom (or either side of its middle without a cut-out), moved `shift`
along the edge. A pad may have a cut-out in the base metal, and its shape is the user's: a polygon given as a ring of
u,v points, with its open side on the edge, or none. A pad may also carry a triangle, one optional contact shape the
user draws, pointing into the gap. Its base, height, overlap with the pad and shift are the user's.

A wire has square ends and mitered corners, so a wire that ends on a pad or on the middle of another wire overlaps it.
A junction has a taper from the wire's width down to the finger's width, the finger, and the gap. Where it
sits, the wire is cut and the junction put in. The cut takes every wire through the junction, so no wire can bridge
its gap.

## What it draws for the fab

The base metal loses the cut-outs. The junction layer (11/0 by default) gets the pads, their triangles, the wires,
and each junction's taper and finger. The device layer (12/0 by default) gets each junction's taper, finger and gap
traced as one shape, which the app draws dashed over the junction metal.

## What it becomes in a simulation

A junction connection of the Design tab (a junction class of the design tool drawn between two pins, with leads to it)
arrives as a circuit of the same kind: its leads are wires of their width, and its junction is a sheet as long as the
junction drawn along the pin-to-pin line and as wide as the leads (as the junction drawn, when it has no leads), placed
where it was drawn. The junction's own drawing stays out of the simulation; the sheet stands for it.

The pads, triangles and wires become metal in the base-metal plane. Each junction's box, from the start of its taper
to the end of its gap and as wide as its wire, becomes the junction's sheet, a lumped inductance or a lumped port,
with its integration line along the junction from the island side to the ground side.

The reason for this split is where the inductance and the capacitance of a junction structure live. The Josephson
inductance is in the tunnel barrier under the finger, so the finger region is the lumped element. The pads, the loop
arms and the bars are aluminum thin film a few micrometers wide and tens of micrometers long. Their geometric
inductance can be a sizeable fraction of the junction inductance. A SQUID loop tens of micrometers across encloses a flux that sets its modulation period.
The pads add capacitance to the island and to ground. None of that is in a model that keeps only a lumped sheet
across the metal gap, so the wiring stays as metal. The junction metal is a thin film, so its height above the base
metal is small next to these micrometer features, and it is drawn in the same plane.

## Templates

A template builds a circuit from its settings and places it from a click. Its settings start empty: the junction
sizes, the lead and wire widths, the pads' inset, back and side, the pads' cut-out (none or a ring of points), and the
triangles (none, or on both pads, the island's or the ground's, with their sizes). The metal gap is measured from the
click (in the Design tab, which has no click, it is a setting too). Until every setting is set, the template is not
placed and the panel lists what is missing.

- **Single junction.** A pad at each edge of a gap, a lead from the
  island's pad, the junction, and a wire to the ground's pad. The click finds the gap's two edges along the chosen
  direction and centers the junction in the gap.
- **Two-pad SQUID.** A rectangular loop with a junction in each arm between the same two pads.

Any other structure (more pads, other loops) is drawn by hand from a placed template: see below.

## Editing by hand

In GDS 4 Fab a template is shown where it was clicked, with handles for the pads, the wire points and the junctions.
Dragging a junction moves it along its wire. Moving a wire's point keeps each junction on that wire as far along it
as it was. Wires can be added with their own widths, junctions on a wire, and pads on an edge, and any part can be
picked to set its sizes, flip it or delete it. A template changed by hand is a hand-drawn circuit from then on. Add to
layout draws it as one undo step, and the layout's sidecar file keeps the circuit, so it can be edited again or
deleted after the file was saved and opened again. Deleting gives the base metal back where the cut-outs were.

## Limits

A click finds metal edges by rays along the junction's direction. On a layout that already has a junction's cut-out at
the click's height, the ray stops at the back of the cut-out, deeper than the edge, and the template is placed off by
that depth. On fresh metal this does not happen.

A circuit's polygons are found again by where they are: a shape wholly inside what the circuit drew is taken as the
circuit's. A shape drawn by hand inside a junction's footprint would be removed with it.

Recognizing junction structures already drawn in an imported GDS as editable circuits is not built.
In a GDS with no device layer, the junctions would have to be found as the narrow gaps in the junction layer.

## References

- G. J. Dolan, "Offset masks for lift-off photoprocessing", *Appl. Phys. Lett.* **31**, 337 (1977)
  - [doi:10.1063/1.89690](https://doi.org/10.1063/1.89690). The shadow-evaporated bridge junction that the finger and
  its gap draw.
- J. Koch et al., "Charge-insensitive qubit design derived from the Cooper pair box", *Phys. Rev. A* **76**, 042319
  (2007) - [doi:10.1103/PhysRevA.76.042319](https://doi.org/10.1103/PhysRevA.76.042319). The SQUID as a
  flux-tunable Josephson inductance.
- Z. K. Minev et al., "Energy-participation quantization of Josephson circuits", *npj Quantum Inf.* **7**, 131 (2021)
  - [doi:10.1038/s41534-021-00461-8](https://doi.org/10.1038/s41534-021-00461-8). A junction as a lumped inductance in
  a field solve, with the rest of the circuit as distributed metal.
