# Custom components

Your own components for the Design tab. Put a Python file in the folder of the tool it is for; the component then shows
up in that tool's library under **Custom** (reload the Design page after editing a file). The app ships no designed
components of its own: this folder is where yours and the ones the Component builder makes go.

## Qiskit Metal - `custom_components/metal/`

Any `*.py` file (not starting with `_`) that defines a `QComponent` subclass. Besides this folder, QuDeS also reads the
folders in the `QUDES_METAL_COMPONENTS` environment variable (separated like `PATH`), so components can also live
elsewhere.

- The class name is the component name. A custom class replaces a Qiskit Metal library class of the same name.
- Its `default_options` become the editable parameters (strings with units, as in Metal); `pos_x`, `pos_y` and
  `orientation` are the placement, set from the canvas.
- Pins added with `add_pin` are the points you connect. A qubit-like component only has pins for the pads listed in its
  `connection_pads` option.
- A file that fails to import is reported at the top of the Design tab instead of silently missing.
- A saved design puts the folder on `sys.path` and imports the class by its file name, so the generated script is an
  ordinary Metal script. Keep the file where it is (or copy it next to the script) when you move the script to another
  computer.

### A junction connection's junction and cut-out

A Qiskit Metal **junction** connection (a route's kind changed to `junction`) draws a junction class between two pins that
face each other across a gap, with a lead of the width you set from each pin to it. Its junction classes are Metal's own
(`jj_manhattan`, `jj_dolan`, `SQUID_LOOP`, `SNAIL`, `BridgeFreeJunction`) and any of yours that says so:

- `QUDES_JUNCTION = True` offers the class as a junction class. Its drawing is put with the middle of its outline in the
  gap; `QUDES_JUNCTION_AXIS = 'x'` or `'y'` names the axis its two electrodes are on (without it, the longer side of its
  outline runs pin to pin; the connection can turn it by 90 degrees).
- `QUDES_CUTOUT = True` lists the class first among the cut-outs. Any of your components can be the cut-out: the app puts
  one at each pin, its first pin on the connection's pin and facing the same way (out of the metal), so its shapes on the
  gap layer (`subtract`) go into the metal behind the pin; the lead starts on its pin. A cut-out the connection places cuts
  through the metal it sits on (a qubit's pad as well as the ground); a component placed by hand does that when it says
  `QUDES_CUTS_METAL = True`.

In the Component builder: draw the cut-out's shape on the **gap** layer and put a pin where the lead starts, on the edge
that faces the gap.

### A route taper: Smooth connect

The Design tab's **Smooth connect** joins a Metal route to a pin of another CPW size (trace width or gap) with a taper at
that end. The app ships no taper: you define what a taper looks like, then choose it in the route's **Taper** select and
type its length. Until one exists the select is disabled and Smooth connect is off. A taper is any component that says:

- `QUDES_TAPER = True`;
- options for the trace width and the gap at its start, the same at its end, and its length. Their names are
  `trace_width_start`, `trace_gap_start`, `trace_width_end`, `trace_gap_end` and `length`, or any names you map with
  `QUDES_TAPER_OPTIONS = {'length': 'run', ...}` (only the ones that differ);
- two pins, `start` and `end` (or `QUDES_TAPER_PINS = {'start': 'a', 'end': 'b'}`). Smooth connect snaps the start pin
  onto the pin with the pin's size and runs the route from the end pin with the route's size, so give each pin the trace
  width of its end and its gap (`add_pin(name, points, width, gap=...)`).

A class that says `QUDES_TAPER = True` but lacks one of the options is listed in the route's note with what is missing.
In the Component builder: expose a parameter for each of the five sizes, draw the taper with them, put a pin at each end
whose width is the trace width there, then tick **Route taper** in the Pins tab and choose which parameter and pin is which
(the generated pins carry the gap parameters as their gaps).

## Without writing code: the Component builder

The Design tab's **Component builder** (button next to New / Open, or `/design/builder`) makes these components visually and writes
the Python for you. Draw rectangles, polygons, circles and paths on the metal / gap layers; drag corners and sides; round corners
with fillets and chamfers; tie any length to a named **parameter** or a formula; add constraints (horizontal, vertical, coincident,
symmetric, distance, length, fixed); put **pins** on edges. **Save** writes `<Name>.sketch.json` and the generated class
`<name>.py` into this folder: the sketch in `designs/`, the code in `metal/`, `gdsfactory/` or `gdswell/`
(`QUDES_SKETCH_DIR` moves it); in the repository they are under version control like the rest - the class is in the Metal library under **Custom** at once.
The generated file is self-contained, starts with a `# GENERATED` line, and is replaced on every save, so edit the sketch, not the file.

### The shape of a chip stack's bumps and hardstops: `IndiumBump` and `HardStop`

The app ships no bump or hardstop shape and no sizes for them. Until you define them, every bump and hardstop of a chip
stack takes the size and shape you type in the Design tab's **Chip stack** panel (with the UBM square under the bumps and
the clearance around the hardstops), and nothing can be placed before those are set.

To draw them once for all your designs, press **Define IndiumBump shape** (or **Define HardStop shape**) in the Chip stack
panel. The Component builder opens on a new, empty component of that name; draw it and save. It is written as
`designs/IndiumBump.sketch.json` (or `designs/HardStop.sketch.json`), and from then on every bump (or hardstop) of the
design has that shape, the panel's size fields are locked to it, and **Edit IndiumBump shape** (grayed out until the
file exists) opens it again. The shapes are found by name, so use these names:

- `IndiumBump`: `bump` is the bump (a circle for a round bump, a polygon for a square one, its bounding square) on the
  GDS layer you give it. `ubm` is the underbump square under it, drawn on the chip the bump stands on and, as `ubm_top`
  on the facing chip's layer, on the flip chip above.
- `HardStop`: `post` is the post (a circle or a square). `clearance` is the opening in the metal of the chip it stands
  on (cut out of that chip's ground).

Any other shape with a GDS layer of its own is drawn around every bump or hardstop too (a keep-out area around a
hardstop, say). A file that cannot be read, or that lacks one of the named shapes, is reported at the top of the Design
tab, and the sizes typed in the panel are used for what it does not give. Delete the file to go back to typing the
sizes. Bumps and hardstops are still placed with the bump tools of the Design tab (grids, the bump rules, merged UBMs),
not from the library.


Placed components of any tool, builder-made or not, get **parameter handles**: select a component in the layout and purple diamonds
appear on the edges its numeric parameters move (found by nudging each parameter and watching the outline); drag one to change that
parameter.
