// Text of the viewer's "Tool help" popover, opened by the "?" at the end of the toolbar. Edit the wording here;
// ToolHelp.jsx only lays it out.

/**
 * One entry per viewer tool, in toolbar order.
 *
 * Each entry has a stable `id` (also the entry's test id), a `name` for the heading, the keyboard shortcut in `keys`
 * ('' when there is none), an `icon` key resolved in ToolHelp.jsx, and `text`, a plain-language explanation of two to
 * four sentences for a new user.
 *
 * @type {Array<{id: string, name: string, keys: string, icon: string, text: string}>}
 */
export const TOOL_HELP = [
  {
    id: 'select-object',
    name: 'Select: Object',
    keys: '1',
    icon: 'object',
    text: 'Click a whole Qiskit Metal component (a qubit, a resonator, a launch pad ...) to select it. Ctrl-click adds more. Pick this when you want to move around the design or choose parts by name.',
  },
  {
    id: 'select-metal',
    name: 'Select: Metal',
    keys: '2',
    icon: 'metal',
    text: 'Click single metal shapes (pads, trace segments, junction wires). Use it to unite, subtract or merge shapes into the ground plane, or to pick metal that should get a finer mesh.',
  },
  {
    id: 'select-gap',
    name: 'Select: Gap',
    keys: '3',
    icon: 'gap',
    text: 'Click the gaps (cut-outs) between the metal, including the gap created by an Open-to-ground edge. Pick gaps, then press Fine mesh to mesh them more finely.',
  },
  {
    id: 'select-port',
    name: 'Select: Port',
    keys: '4',
    icon: 'portobj',
    text: 'Click a wave port, a lumped port or a junction sheet (a junction set to port or to RLC boundary). Select them and press Fine mesh to refine the mesh around them.',
  },
  {
    id: 'fine-mesh',
    name: 'Fine mesh',
    keys: '',
    icon: 'finemesh',
    text: 'Not a mode, an action: first select metal, gaps or ports, then press it. It adds a rule to the Fine mesh list in the Model & GDS tab, where you can set the element size and edit or delete the rule. It stays gray until something meshable is selected.',
  },
  {
    id: 'measure',
    name: 'Measure',
    keys: 'M',
    icon: 'measure',
    text: 'Click two points to get a ruler with its length and the dx / dy. Points snap to corners, edge midpoints and edges (switch the magnet off for free points). Hold Shift to keep the ruler horizontal or vertical; Esc cancels.',
  },
  {
    id: 'cut',
    name: 'Cut chip',
    keys: 'C',
    icon: 'cut',
    text: 'Simulate only a part of the chip: click twice to draw a horizontal or vertical line across the whole chip. The cuts appear in the Simulation region panel, where you choose the piece to keep and can remove a cut again.',
  },
  {
    id: 'junction',
    name: 'Junction',
    keys: 'J',
    icon: 'junction',
    text: 'A Josephson junction is modeled as a small wire bridging two pads. First use "Draw wire" and click along the path from the pad to ground (double-click or Enter finishes), then use "Place junction point" and click a spot on that wire. In the Model tab choose for each junction whether it is a Lumped port or an RLC boundary, and set Lj / Cj. "Place junction circuit" instead puts a ready-made junction circuit (Single or Two-pad SQUID) in a metal gap.',
  },
  {
    id: 'open',
    name: 'Open to ground',
    keys: 'O',
    icon: 'open',
    text: 'Leave the end of a trace open to the ground plane: click a metal edge (for example the end of a CPW). A gap is cut in the ground plane next to the edge for the Ansys model. To refine the mesh there, switch to the Gap select tool, click the created gap and press Fine mesh. The list of open ends is in the Model & GDS tab.',
  },
  {
    id: 'port',
    name: 'Ports',
    keys: 'P',
    icon: 'port',
    text: 'Excitation ports for the HFSS Driven Modal solve. Pick one of three sub-tools; created ports are listed in the Ports table, where you can rename or delete them.',
  },
  {
    id: 'lumped-line',
    name: 'Lumped port (drawn line)',
    keys: '',
    icon: 'lumped-line',
    text: 'Click the two ends of a line from the signal conductor to the ground plane. The arrow shows the integration line (the direction of the voltage), and you set the width in the Ports table.',
  },
  {
    id: 'lumped-edge',
    name: 'Port from edge',
    keys: '',
    icon: 'lumped-edge',
    text: 'Click a metal edge, such as a launch pad end. The port extends in the chip plane, perpendicular to that edge, until it reaches the ground plane.',
  },
  {
    id: 'wave',
    name: 'Wave port',
    keys: '',
    icon: 'wave',
    text: 'Click the end of a CPW (or the chip outline) on the edge of the chip region. A wave port launches the transmission-line mode, so use it for feedlines going off the chip.',
  },
  {
    id: 'zoom',
    name: 'Zoom, pan and fit',
    keys: '',
    icon: 'zoom',
    text: 'Scroll the mouse wheel to zoom around the cursor and drag the drawing to pan. The + and - buttons zoom around the center, and Fit design (or a double-click in select mode) shows the whole chip again.',
  },
]
