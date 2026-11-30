---
id: meander-chen
title: Meander resonator (L. Chen's coupled-line model)
section: resonators
order: 1
summary: A meandered CPW as N coupled lines, port-reduced into a resonator, as in L. Chen's PhD thesis (§3.4-3.5), from typed matrices or from a resonator of the loaded design.
module: /modules/meander
code: backend/services/chen_meander.py, backend/services/meander_design/
status: Published method
---

## What it is

This module implements the meander model of L. Chen's PhD thesis, "Addressing Key Scaling Challenges in Fixed-Frequency
Transmon Architectures" (UC Berkeley, 2025, [escholarship.org/uc/item/6644g65v](https://escholarship.org/uc/item/6644g65v)),
sections 3.4 and 3.5. It follows the thesis step by step and adds nothing to the model.

## Procedure

1. A 2D cross-section of the N parallel traces gives the N x N inductance and capacitance matrices per unit length. The
   thesis computes them with Ansys Q2D. They are inputs to the module, together with the single CPW's L and C.
2. The coupled lines are split into their normal modes, each mode is treated as a line of its own (eq. 3.79 and 3.80),
   and the result is taken back to the physical ports. For N lines the thesis refers to Paul, "Analysis of
   Multiconductor Transmission Lines" (2nd ed., 2007), chapter 7.
3. Adjacent ports are joined, alternately at the far and the near end, with $V_i = V_{i+2}$ and
   $I_i = -I_{i+2}$ (Fig. 3.10). This leaves a 2-port.
4. Each bend has length π s. A share $r_\mathrm{bend}$ of it counts as coupled line: the two lines that meet at a bend
   are each longer by $r_\mathrm{bend}$ π s / 2, and the bend's remaining (1 − $r_\mathrm{bend}$) π s is an uncoupled
   single line (Fig. 3.12(b)). The total length is N d + (N − 1) π s.
5. One end is shorted (a λ/4 resonator) or left open (λ/2), and the resonances are the poles of the impedance at the
   other end.

## Input

You give N, the straight length d, the center-to-center spacing s, $r_\mathrm{bend}$, the far-end termination, the N x N
matrices and the single CPW's L and C. The thesis found $r_\mathrm{bend}$ = 0.3 by fitting measured
resonators. That value belongs to its device and process, so treat it as a starting point.

## Output

The resonance frequencies between the two frequencies you give, the total length, the frequency the same length
would have unmeandered, and |$Z_\mathrm{in}$| against frequency.

## From the design

The module has two modes. "By hand" is the procedure above with typed matrices. "From the design" takes a resonator of the design loaded on the Simulate page, or of the cell open in GDS 4 Fab, and fills the same model's inputs from its geometry. The model is Chen's and is not changed. The app only measures the design to fill its inputs and adds connecting lines.

1. The CPW pieces of the design are measured from its metal: each strip of signal metal gives a centerline, a width w and a gap g to the ground plane. The resonator is the chosen route plus the pieces joined to it end to end, taken as one line from one free end to the other. If three or more pieces meet at a point the line stops there and the page says so.
2. The line is cut into straight runs and the short chords of its bends. The meander is the longest sequence of neighboring straights that run anti-parallel, side by side, at one spacing. They are Chen's N coupled lines. Their spacing s is the mean center-to-center distance, and d is the length they all share along their direction.
3. The far end is read from the metal just past it: ground is a short, bare gap is an open end. The line is turned so that it starts at an open end, which is Chen's probe. An end on another component's metal is read as open, and the capacitance of that metal is not in the model.
4. L and C for the N traces at pitch s, and L1 and C1 for the lone CPW, come from 2D cross-sections, solved with Palace's 2D electrostatic solver on this computer (tens of seconds to minutes per cut, cached on disk so a repeated cut costs nothing). Palace is the only solver of this mode: if it is not installed, the page says so and does not offer another one. The substrate is the one of the Simulate page's model settings, and a facing chip of a flip-chip stack is not modeled.
5. Everything on the drawn line that is not in Chen's profile is a connecting line of its measured length. These are the lead-in before the first straight, the tail after the last, and the length each end straight has beyond the common length d. A connecting line is a lone CPW with the L and C per length of its own w and g, joined in series to Chen's network at its probe end and at its far end. The composition is in `backend/services/meander_design/compose.py` and wraps the network of `chen_meander.py` without changing it. With no connecting lines it is that network exactly.

### A layout from GDS 4 Fab

The source selector of this mode switches from the Simulate design to the document and cell open in GDS 4 Fab. Each layer gets a role with the wording of the Import GDS dialog (Metal, Cut-out or Ignore, remembered per file path), the metal is the Metal layers minus the Cut-out layers, and every connected piece of metal is a body: `ground` for the largest one that reaches the edge of the metal, and `body_1`, `body_2` and so on for the rest. A Cut-out polygon is the etched area itself, the gaps of the CPW, not a region that also holds the trace. The CPW pieces are then measured in this metal exactly as in a Simulate design, and the routes are listed, mapped and solved the same way. The substrate is the default, 350 µm silicon, because a GDS carries none.

A CPW that is shorted into the ground at one end is part of the ground body by connectivity, so there is no separate strip to find. The field "Signal strip up to" splits it off: a protrusion of the ground narrower than that width (the opening of the ground by half of it removes it) becomes a piece named `strip_1`, `strip_2` and so on, and the ground keeps the rest. Pick a width above the trace and below the narrowest ground feature that should stay ground. A ground feature narrower than the width is taken for a strip too. A line open at both ends needs no split and is a body of its own. The conversion is `backend/services/gds_source.py`, and a run is recorded in the Simulation Tracker with the GDS file and cell as its design.

### Where the drawn line differs from Chen's profile

The page and the saved result show the following, and nothing is corrected silently.

- N, d, s, w and g as read, and the spread of the spacings when they are not equal.
- Each bend. Chen's network uses a bend of length π s for every bend, with the r_bend split, and so does this mode. A semicircular U-turn between straights at pitch s is drawn with about π s / 2, half of that. The page lists the drawn length of each bend beside π s. A drawn bend is the line between the coupled parts of two neighboring straights, so it includes whatever the two straights have beyond the common length d.
- The drawn length of the resonator beside Chen's N d + (N − 1) π s plus the connecting lines, and their difference. Because of the bend length these are generally not equal. The thesis defines the bend length as l_bend = π s with s the center-to-center separation of the straights (section 3.5 and the caption of Fig. 3.12), and this mode keeps that definition, so the difference is reported and not corrected.
- The straights of unequal length. An end straight that is longer than d at the end where the line enters or leaves puts the excess into the lead-in or the tail. Other excess goes into the bend it is next to.

The meander in the picture is colored by part: the coupled block, the bends and the connecting lines. A feedline or another line running beside the resonator is not part of Chen's model and is left out, so the result is that of the resonator alone. The cross-sections are drawn on the page with the line along which each was cut.

### Checks of this mode

The unit tests build a made-up meandered CPW from polygons, read it back, and compare the resonances with `chen_meander.run` for the same N, d, s, L, C, L1 and C1. The tests do not need Palace: the cross-section solve is replaced by a stand-in that returns matrices computed from the cut, so what they check is the mapping and the composition, not the field solve. They agree to 1e-3 relative. The residual comes from d reading about 1 µm short of the drawn straights, which moves a resonance by about 5e-4. With a lead-in and a tail they are compared with the same Chen network with two lone lines in series. A composition without connecting lines is compared with `chen_meander.circuit` to rounding error. The GDS source is tested by writing the same made-up meander as a GDS file, reading it back through the API and comparing the profile and the resonances with those of the Simulate design.

## What it leaves out

The network is lossless. Kinetic inductance and substrate overetch are not in it, as in the thesis, which absorbed them
in a fitted frequency correction (eq. 3.94). This module does no fitting.

## Checks

The unit tests check three of the thesis's own results. One line gives v / 4d. Two coupled lines give the port
reduction of eq. 3.88 to rounding error. Uncoupled lines give one line of the full length for any $r_\mathrm{bend}$
(eq. 3.92).

## References

- L. Chen, "Addressing Key Scaling Challenges in Fixed-Frequency Transmon Architectures", PhD thesis, UC Berkeley
  (2025), sections 3.4 and 3.5. [escholarship.org/uc/item/6644g65v](https://escholarship.org/uc/item/6644g65v)
- C. R. Paul, "Analysis of Multiconductor Transmission Lines", 2nd ed., Wiley-IEEE Press (2007), chapter 7.
