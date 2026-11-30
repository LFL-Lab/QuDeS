---
name: qudes-design
description: Build or change a chip layout on the QuDeS Design tab - place library components, set their parameters, connect pins, start a new design. Use when the user asks to add, move, size or connect qubits, resonators, launch pads, couplers or other components.
---

# Working on the Design tab

1. `get_app_state`: the page, and the Design tab's design (layout tool, chip, components with parameters and positions,
   connections). If the user is not on the Design page, `navigate` to `/design` so they see the changes.
2. Pick real names: `list_components` for the design's tool, then `describe_component` for each one you use. Use the
   parameter names and units exactly as the library gives them (Qiskit Metal takes strings with units such as
   `'400um'`; gdsfactory / gdswell parameters are numbers in um unless the library says otherwise).
3. Say in one sentence what you will change, then `edit_design` with a short `summary` and the operations. Keep each
   call to one logical change (it is one Undo for the user).
4. Read the build result `edit_design` returns: the ports each component has (for connections) and errors. Fix errors
   before going on. Connect with the port names the build reported.
5. Positions are in mm, rotation in degrees. `snap` places the second component against the first (no position of its
   own); `route` draws a CPW between two pins.

Airbridges over a CPW route (Qiskit Metal): use the `place_airbridges` operation of `edit_design` (route, airbridge
class, spacing, end margin, straights first), never `add_component`. That is what the Design tab's **Airbridges** panel
(top of the **Connections** tab) does: each airbridge is linked to its route (`on_route` in the design), so the user can
select, place again or remove that route's airbridges together there, and still edit each one on its own. Airbridges that
were added another way are linked with `link_airbridges` (no need to remove and place them again). `remove_airbridges`
takes a route's away.

Things only the user can do (tell them where): **Save** / **Save as** (File menu), **Run DRC**, **Send to Simulate**,
Import GDS / script, the Component Builder.

Rules of thumb worth offering: CPW 10 / 6 um on silicon is about 50 ohm; a transmon near 4-6 GHz with EJ/EC about 50;
keep resonators and feedlines a few hundred um apart unless you mean them to couple.
