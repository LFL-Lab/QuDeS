// Simulate: settings - part 4: the cross-section line (shared by Q2D and the Palace Mode analysis), the Q2D settings and the
// small settings that do not belong to a bigger tutorial (top cell, junction layer, substrate losses, extra Q3D solves).
import {
  BUILD_BUTTON, NEXT, PRACTICE_READY, SETUP, buildInstead, fieldSel, fill, look, openTab, pick, press, sectionSel, tick,
} from './_simulate-settings-kit.js'

const requires = PRACTICE_READY
const CANVAS = 'svg.design-svg'
const XSEC = sectionSel('cross-section')
const DRAW = `${XSEC} .xsection-actions button:first-child`
const DRAWING = `${XSEC} .xsection-actions button.active` // the Draw button while a line is being drawn
const POINT = (end, axis) => `input[aria-label="Cross-section ${end} ${axis}"]`
const SUMMARY = '[data-testid="xsection-summary"]'
const LINE = '[data-testid="xsec-line"]'

// The line must exist (the `sim-xsection-line` setup preset stores one across the practice qubit).
const LINE_DRAWN = [
  ...PRACTICE_READY,
  {
    route: '/simulate',
    check: { appear: LINE },
    message: 'Draw the cross-section line first: pick **Q2D** in the **Simulation** dropdown and click **Draw in the viewer**, then click the two ends across the qubit (see "Draw the cross-section line").',
    tutorial: 'sim-cross-section-line',
  },
]

export default [
  // ------------------------------------------------------------------------------------ the cross-section line
  {
    id: 'sim-cross-section-line',
    title: 'Draw the cross-section line for Q2D and mode analysis',
    summary: 'Cut a line across your transmission line in the viewer (or type its two end points), then reverse or clear it.',
    level: 'beginner',
    minutes: 4,
    prerequisites: ['open-practice-design'],
    related: ['sim-q2d-setup', 'sim-palace-mode-analysis', 'sim-choose-solver-type'],
    keywords: ['cross-section', 'cross section', 'cut line', 'q2d', 'mode analysis', '2d', 'line a b', 'draw in the viewer', 'reverse', 'cpw', 'transmission line', 'impedance'],
    questions: [
      'Build Q2D is grayed out and says draw the cross-section line',
      'how do I draw a cut through my transmission line',
      'what are Cross-section A and B',
      'reverse the direction of the line',
      'the cross-section line disappeared',
      'where do I type the end points of the cut',
      'the line crosses no metal error',
      'how do I stop drawing the cross-section line',
    ],
    overview:
      'Q2D (Ansys) and Mode analysis (Palace) do not simulate the whole chip. They solve the 2D slice you get when you cut the design along one straight line, for example across the gap, the trace and the gap of a coplanar waveguide. You tell the app where the cut is by drawing that line once; both simulations share it.',
    requires,
    setup: SETUP,
    steps: [
      openTab('q2d', 'Q2D', { text: 'Pick **Q2D** in the **Simulation** dropdown in the bar under the viewer. Its **Cross-section** box holds the line.' }),
      buildInstead('Q2D'),
      {
        id: 'blocked',
        title: 'Build is blocked without a line',
        text: 'Hover the grayed **Build Q2D** button. Its tooltip says "Draw the cross-section line first": neither Q2D nor Palace mode analysis can be built until the line exists. The **Build & results** tab lists the same blocker.',
        target: BUILD_BUTTON,
        placement: 'bottom',
        clip: true,
        done: { next: true },
        do: [{ hover: BUILD_BUTTON }, { click: NEXT }],
      },
      look({
        id: 'box',
        title: 'The Cross-section box',
        text: 'The box has two points, **A** and **B**, each with **x (mm)** and **y (mm)** in design coordinates, three buttons and a summary line that says "No line yet: draw one in the viewer or type its two end points."',
        target: XSEC,
        placement: 'left',
      }),
      press({
        id: 'draw',
        title: 'Click Draw in the viewer',
        text: 'Click **Draw in the viewer**. The button turns into **Cancel drawing** and the status line under the drawing asks for the first end of the line.',
        target: DRAW,
        placement: 'left',
        done: { appear: DRAWING },
      }),
      {
        id: 'first-end',
        title: 'Click the first end',
        text: 'In the drawing click once in the ground plane **below the qubit**, about 0.4 mm under the chip center (the qubit is the pair of pads in the middle). This is point **A**.',
        target: CANVAS,
        placement: 'left',
        clip: true,
        done: { text: { sel: '.viewer-coords', includes: 'click the other end of the cross-section line' } },
        do: [{ world: [0, -0.4] }],
        hint: 'The status line under the drawing says "click the first end of the cross-section line, across the conductors".',
      },
      {
        id: 'second-end',
        title: 'Click the second end',
        text: 'Click again in the ground plane **above the qubit**, so that the line runs across the lower pad, the gap between the pads and the upper pad. The second click finishes the line; there is nothing to confirm.',
        target: CANVAS,
        placement: 'left',
        clip: true,
        done: { appear: LINE },
        do: [{ world: [0, 0.4] }],
        hint: 'Hold [[Shift]] while clicking to keep the line exactly horizontal or vertical.',
        detail: 'The line is drawn dashed in the viewer with an arrow from **A** to **B** and the letters A and B at its ends. Only the metal the line crosses becomes part of the 2D model, with the layer stack and the substrate from the Model & GDS tab.',
      },
      look({
        id: 'length',
        title: 'Read the length',
        text: 'The summary now says "Length ... µm, read from A to B." Here about 800 µm (a little different if the ends snapped to an edge). The four boxes above it hold the end points that you clicked.',
        target: SUMMARY,
        placement: 'left',
      }),
      fill({
        id: 'type-a',
        title: 'Type an end point instead',
        text: 'You can also type the points. Set **A x** (mm) to `-0.05`: the line moves, and the viewer redraws it at once.',
        sel: POINT('A', 'x'),
        value: '-0.05',
        placement: 'left',
      }),
      press({
        id: 'reverse',
        title: 'Click Reverse',
        text: 'Click **Reverse**. A and B swap places, so the direction of the arrow flips. The direction matters only for how the result is read; the model is the same.',
        target: `${XSEC} .xsection-actions button:nth-child(2)`,
        placement: 'left',
        done: { changed: POINT('A', 'y') },
      }),
      press({
        id: 'clear',
        title: 'Click Clear',
        text: 'Click **Clear** to remove the line. The summary is back to "No line yet" and **Build Q2D** is blocked again.',
        target: `${XSEC} .xsection-actions button:nth-child(3)`,
        placement: 'left',
        done: { text: { sel: SUMMARY, includes: 'No line yet' } },
      }),
      press({
        id: 'draw-again',
        title: 'Start drawing once more',
        text: 'Click **Draw in the viewer** again, this time only to see how to stop.',
        target: DRAW,
        placement: 'left',
        done: { appear: DRAWING },
      }),
      {
        id: 'escape',
        title: 'Press Esc to cancel',
        text: 'Press [[Esc]] to end the drawing without a line (press it twice if you had already clicked the first end: the first press drops that half-drawn line). The button goes back to **Draw in the viewer**.',
        target: DRAW,
        placement: 'left',
        done: { gone: DRAWING },
        do: [{ press: 'Escape' }, { press: 'Escape' }],
      },
      look({
        id: 'saved',
        title: 'The line is saved with the settings',
        text: 'The line is stored with the **Model & GDS** settings of this design, so it survives a reload, and Q2D and the Palace **Mode analysis** use the same one. Next: "Set up a Q2D simulation".',
      }),
    ],
    troubleshooting: [
      {
        problem: 'Build Q2D is grayed out and the tooltip says Draw the cross-section line first',
        fix: 'Pick **Q2D** (or Palace **Mode analysis**) in the **Simulation** dropdown, click **Draw in the viewer** and click the two ends of the line in the drawing, or type **A** and **B** in the **Cross-section** box. Two identical points do not count as a line.',
      },
      {
        problem: 'The build says: The cross-section line crosses no metal: draw it across the conductors.',
        fix: 'The line misses the metal of the imported layers. Zoom in, **Clear** the line and draw it across the trace and its gaps, and check that **Import** is ticked for the layer in **Layer stack** on Model & GDS.',
      },
      {
        problem: 'The build says: The cross-section line crosses no signal conductor, only ground',
        fix: 'A line that crosses only the ground plane has nothing to solve. Extend it so that it crosses at least one trace or pad.',
      },
      {
        problem: 'The build says: The cross-section line is shorter than 1 um',
        fix: 'A and B are almost the same point. **Clear** the line and draw it across the whole structure.',
      },
      {
        problem: 'I clicked once and the drawing mode will not end',
        fix: 'Press [[Esc]] (twice when a first end was already placed) or click **Cancel drawing** in the **Cross-section** box.',
      },
      {
        problem: 'The dashed line is not in the viewer',
        fix: 'No line is set yet (the summary says "No line yet") or one of the four boxes is empty. Fill in all of **A x**, **A y**, **B x** and **B y**.',
      },
    ],
    tips: [
      'The coordinates are in mm, the same as the viewer shows (y up).',
      'On a coplanar waveguide draw the line across the narrow direction: a little beyond the gap on both sides of the trace. On the practice chip the line crosses the two pads of the qubit.',
    ],
  },

  // ------------------------------------------------------------------------------------------------- Q2D
  {
    id: 'sim-q2d-setup',
    title: 'Set up a Q2D (2D cross-section) capacitance and inductance simulation',
    summary: 'Name the design, set the extra width and the sheet thickness, choose which solves run (capacitance, inductance, inside the conductors) and the units.',
    level: 'intermediate',
    minutes: 5,
    prerequisites: ['sim-cross-section-line', 'sim-choose-solver-type'],
    related: ['sim-q3d-capacitance-setup', 'sim-convergence-settings', 'sim-palace-mode-analysis'],
    keywords: ['q2d', 'q2d extractor', '2d', 'capacitance per length', 'inductance per length', 'cpw', 'transmission line', 'characteristic impedance', 'cross-section', 'rl', 'solve inside', 'sheet thickness', 'per unit length'],
    questions: [
      'what is Q2D',
      'capacitance per length of my CPW',
      'characteristic impedance of my line from Ansys',
      'what does Solve inside the conductors do',
      'Q2D versus Q3D, which one do I need',
      'what is the thickness of 2D sheet layers',
      'how do I get inductance per length',
      'what is extra width beyond the line ends',
    ],
    overview:
      'Q2D extracts the capacitance and, if you ask for it, the inductance per unit length of the conductors that the cross-section line crosses. It is the quick way to get the impedance and the effective permittivity of a transmission line, where Q3D would simulate the whole chip.',
    requires: LINE_DRAWN,
    setup: [...SETUP, 'sim-xsection-line'],
    steps: [
      openTab('q2d', 'Q2D', { text: 'Pick **Q2D** in the **Simulation** dropdown in the bar under the viewer (it comes after **Q3D**).' }),
      buildInstead('Q2D'),
      fill({
        id: 'design-name',
        title: 'Name the Q2D design',
        text: 'In the **Design** box set **Design name** to `Q2D_cpw`. This is the name of the design inside the Ansys project.',
        key: 'design_name',
        value: 'Q2D_cpw',
      }),
      fill({
        id: 'side-margin',
        title: 'Add width beyond the line ends',
        text: 'Set **Extra width beyond the line ends** to `20` (µm). It adds substrate and vacuum beyond both ends of the cross-section line; with the default 0 the section is exactly as wide as the line.',
        key: 'side_margin',
        value: '20',
      }),
      fill({
        id: 'sheet-thickness',
        title: 'Give sheets a thickness',
        text: 'Set **Thickness of 2D sheet layers** to `0.2` (µm, default 0.1). A 2D cross-section has no sheets, so a layer modeled as a **2D sheet** (or 0 nm thick) is drawn this thick. Layers modeled as a **3D solid** keep their own thickness.',
        key: 'sheet_thickness',
        value: '0.2',
      }),
      look({
        id: 'line',
        title: 'The line is the one you drew',
        text: 'The **Cross-section** box shows the line from the previous tutorial. Change it here whenever you want a different cut; nothing else in the box is Q2D specific.',
        target: XSEC,
        placement: 'left',
      }),
      fill({
        id: 'adaptive-frequency',
        title: 'Set the adaptive frequency',
        text: 'In **Adaptive setup** set **Adaptive frequency** (GHz) to `6`. It is used only for the inductance (RL) solve; the capacitance (CG) solve is static.',
        key: 'adaptive_freq',
        value: '6',
      }),
      look({
        id: 'passes',
        title: 'Passes and error target',
        text: 'The convergence fields work as for Q3D (see "Control how many mesh passes there are and when the solver stops") and start at **Maximum passes** 10, **Minimum passes** 1, **Minimum converged passes** 1, **Percent error** 0.5 and **Solution order** High.',
        target: sectionSel('adaptive-setup'),
        placement: 'left',
      }),
      tick({
        id: 'solve-rl',
        title: 'Also solve the inductance',
        text: 'In **Solver** tick **Solve inductance (RL)**. Q2D then returns the inductance per unit length next to the capacitance (**Solve capacitance (CG)** stays on).',
        key: 'solve_rl',
        on: true,
      }),
      tick({
        id: 'solve-inside',
        title: 'Solve inside the conductors',
        text: 'Tick **Solve inside the conductors** only for metal with a real finite conductivity (niobium, aluminum ...) when you want the field inside it solved too (finite-conductivity effects such as skin depth). Off, the conductors are solved on their boundary, which is right for perfect conductors (the default material).',
        key: 'solve_inside',
        on: true,
      }),
      pick({
        id: 'cap-units',
        title: 'Report in pF',
        text: 'In **Results** set **Capacitance units** to `pF` (default fF). **Export capacitance matrix** and **Save fields** work as in Q3D.',
        key: 'cap_units',
        value: 'pF',
      }),
      look({
        id: 'build-button',
        title: 'Ready to build',
        text: 'The build bar now says **Build Q2D** and it is enabled, because the cross-section line exists. The next tutorials take it from there.',
        target: BUILD_BUTTON,
        placement: 'bottom',
      }),
    ],
    troubleshooting: [
      {
        problem: 'Build Q2D is grayed out',
        fix: 'Hover it. "Draw the cross-section line first" means the **Cross-section** box has no line (see "Draw the cross-section line"). "Q2D has 1 problem" means a red field in the Q2D settings.',
      },
      {
        problem: 'Thickness of 2D sheet layers says Min 0.001',
        fix: 'The sheet thickness must be at least 0.001 µm. Type a small positive number such as 0.1.',
      },
      {
        problem: 'I need the characteristic impedance but only see capacitances',
        fix: 'Tick **Solve inductance (RL)** so Q2D computes the inductance per length as well. The impedance follows from the inductance and the capacitance. (Palace **Mode analysis** has a **Characteristic impedance** tick instead.)',
      },
      {
        problem: 'Q2D and Q3D give different capacitances',
        fix: 'Q2D models only the slice along the line, per unit length, with no ends; Q3D solves the whole chip. Use Q3D for a qubit, Q2D for a long transmission line.',
      },
      {
        problem: 'I changed settings on Q2D but the build did something else',
        fix: 'Another simulation is chosen. Pick **Q2D** in the **Simulation** dropdown.',
      },
    ],
    tips: ['Q2D is one of the six Ansys simulations in the **Simulation** dropdown: **Maxwell 3D**, **Q3D**, **Q2D**, **HFSS Eigenmode**, **HFSS Driven Modal** and **HFSS Driven Terminal**.'],
  },

  // ------------------------------------------------------------------------------------ the small settings
  {
    id: 'sim-settings-little-features',
    title: 'Smaller settings you may need: top cell, junction layer, substrate losses and extra Q3D solves',
    summary: 'Name the GDS top cell, move the junction layer, set the substrate loss tangent and thermal conductivity, and switch on the Q3D resistance solves.',
    level: 'intermediate',
    minutes: 4,
    prerequisites: ['sim-project-and-folder'],
    related: ['sim-export-gds', 'sim-substrate-material', 'sim-q3d-capacitance-setup'],
    keywords: ['top cell', 'junction layer', 'gds layer', 'klayout', 'loss tangent', 'tan delta', 'thermal conductivity', 'bulk conductivity', 'mass density', 'solve ac rl', 'solve dc rl', 'auto-increase', 'resistance', 'inductance'],
    questions: [
      'what is the top cell name for',
      'junction layer already used',
      'set the loss tangent of silicon',
      'what do Solve AC RL and DC RL do',
      'KLayout shows a different top cell',
      'what is the junction GDS layer',
      'where do I set the thermal conductivity of the substrate',
      'what is auto-increase solution order',
    ],
    overview:
      'A handful of settings are not worth a tutorial of their own but are the answer to a very specific question: the name of the top cell in the GDS file, the layer the junctions are written on, the loss of the substrate, and the extra solves of Q3D.',
    requires,
    setup: SETUP,
    steps: [
      openTab('model', 'Model & GDS'),
      fill({
        id: 'top-cell',
        title: 'Name the top cell',
        text: 'In **GDS export** set **Top cell name** to `CHIP`. A GDS file is a tree of cells; this is the name of the one that holds the whole chip, and the cell KLayout shows when you open the file (default `TOP`). It may not be empty.',
        key: 'top_cell',
        value: 'CHIP',
      }),
      fill({
        id: 'junction-layer',
        title: 'Choose the junction layer',
        text: 'Set **Junction GDS layer** to `5`. The junction shapes go on their own layer so that the lumped boundaries can be assigned to them after the import (default 11). Pick a number that none of the design layers uses.',
        key: 'junction_layer',
        value: '5',
      }),
      {
        id: 'junction-range',
        title: 'See the allowed range',
        text: 'Try `70000`. The box turns red: **Max 65535**. A GDS layer number is a whole number from 0 to 65535.',
        target: fieldSel('junction_layer'),
        placement: 'right',
        done: { text: { sel: `${fieldSel('junction_layer')} .sim-error`, includes: 'Max 65535' } },
        do: [{ fill: `${fieldSel('junction_layer')} input`, value: '70000' }],
        detail: 'If the number is valid but a design layer already uses it, Export GDS and Build stop with "Junction GDS layer ... is already used by the design geometry - pick another one."',
      },
      fill({
        id: 'junction-fix',
        title: 'Put it back',
        text: 'Type `11` again to go back to the default.',
        key: 'junction_layer',
        value: '11',
      }),
      press({
        id: 'edit-substrate',
        title: 'Unlock the substrate values',
        text: 'In **Substrate** click **Edit** next to **Material properties**, so that the property fields can be typed into.',
        target: `${fieldSel('substrate_props_edited')} button`,
        placement: 'right',
        done: { appear: `${fieldSel('substrate_loss_tangent')} input:not([readonly])` },
      }),
      fill({
        id: 'loss-tangent',
        title: 'Set the dielectric loss',
        text: 'Set **Dielectric loss tangent tan δ** to `1e-6`. It is the loss of the substrate and sets the loss-limited quality factor of the modes that live in it. Silicon starts at 1e-7.',
        key: 'substrate_loss_tangent',
        value: '1e-6',
      }),
      fill({
        id: 'thermal',
        title: 'Optional properties',
        text: 'Set **Thermal conductivity** to `150` (W/(m·K)). **Bulk conductivity** (S/m) and **Mass density** (kg/m³) work the same way. Leave an optional box blank to keep the Ansys library value.',
        key: 'substrate_thermal_conductivity',
        value: '150',
      }),
      openTab('q3d', 'Q3D', { text: 'Now pick **Q3D** in the **Simulation** dropdown for its extra solves.' }),
      look({
        id: 'auto-increase',
        title: 'Auto-increase solution order',
        text: 'In **Solver**, **Auto-increase solution order** (on by default) lets Ansys raise the solution order by itself when the mesh passes ask for more accuracy.',
        target: fieldSel('auto_increase_order'),
        placement: 'right',
      }),
      tick({
        id: 'ac-rl',
        title: 'Solve AC resistance and inductance',
        text: 'Tick **Solve AC RL**. Q3D then also solves the resistance and inductance matrices at the adaptive frequency (default off).',
        key: 'solve_ac_rl',
        on: true,
      }),
      tick({
        id: 'dc-rl',
        title: 'Solve DC resistance and inductance',
        text: 'Tick **Solve DC RL** for the DC values. **Solve capacitance (CG)** next to them is the normal capacitance matrix and stays on.',
        key: 'solve_dc_rl',
        on: true,
      }),
      look({
        id: 'where',
        title: 'Where the RL results appear',
        text: 'The **Build & results** tab of this app shows only the capacitance matrix and its convergence. The resistance and inductance results are in the Ansys project: open the built `.aedt` file and look in the Q3D results of that setup.',
      }),
    ],
    troubleshooting: [
      {
        problem: 'KLayout shows a different top cell than I expected',
        fix: 'The GDS holds one cell, named by **Top cell name** on Model & GDS (default `TOP`). Change the name there and export again.',
      },
      {
        problem: 'Junction GDS layer <n> is already used by the design geometry - pick another one.',
        fix: 'Change **Junction GDS layer** (GDS export box) to a number that is not one of your design layers, then export or build again.',
      },
      {
        problem: 'Top cell name shows Required',
        fix: 'The name may not be empty. Type a name, for example `TOP`; Export GDS and Build stay disabled until you do.',
      },
      {
        problem: 'I ticked Solve AC RL but the matrix is the same',
        fix: 'The capacitance matrix does not change. The resistance and inductance results are in the Ansys project (the `.aedt` file), not on the **Build & results** tab.',
      },
      {
        problem: 'The loss tangent field will not let me type',
        fix: 'The values of a named material are locked. Click **Edit** next to **Material properties** or choose **Custom** in **Material**.',
      },
    ],
  },
]
