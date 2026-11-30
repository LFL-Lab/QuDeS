// Shared helpers for the "Simulate: settings" tutorials (simulate-settings.js and its parts).
// Pure data builders; every selector is either an existing aria-label / role or a data-tour hook in
// components/SimSettings.jsx:
//   sim-tab-model / -build   the Model & GDS and Build & results tab buttons
//   sim-tab-<sim key>        the one simulation tab (its "Simulation" button and the "Simulation to build"
//                            dropdown); it carries the key of the simulation picked in the dropdown
//                            (maxwell, q3d, q2d, eigenmode, drivenmodal, driventerminal, palace_<type>)
//   field-<field key>        the row (label + control) of a settings field
//   table-<field key>        a table field (sweeps, ports, excitations, layers, junctions)
//   section-<legend slug>    a fieldset ("Vacuum box" -> section-vacuum-box)

// The practice chip must be loaded (see the tutorial "Open the practice design").
export const PRACTICE_LOADED = [
  {
    route: '/simulate',
    check: { appear: '.toolbar-status .status-ok' },
    message: 'Load a design first: on **Simulate** click **Open practice design**.',
    tutorial: 'open-practice-design',
  },
]

// ... and a junction must have been drawn on it (the Junction tool, key J, in the viewer).
export const JUNCTION_DRAWN = [
  ...PRACTICE_LOADED,
  {
    route: '/simulate',
    check: { appear: '.layer-jj .jj-point' },
    message:
      'Draw a junction first: pick the **Junctions** tool (key [[J]]) in the viewer, draw a wire from the qubit pad into the ground plane (double-click to finish) and click on the wire to place a junction point.',
    tutorial: 'draw-junction-wire-and-point',
  },
]

// ... and the process thicknesses typed: the app has none of its own, so until the substrate's and each 3D-solid metal
// layer's thickness are set on Model & GDS, Build (and Export GDS) are blocked and the Build button's tooltip names them.
export const THICKNESS_SET = {
  route: '/simulate',
  check: { gone: '[data-tour="sim-build"][title*="Set the substrate thickness"], [data-tour="sim-build"][title*="a 3D solid (Model & GDS"]' },
  message:
    'Type the process thicknesses first: on **Model & GDS** set the substrate **Thickness** (µm) in **Substrate**, and the **Thickness** (nm) of each **3D solid** layer in **Layer stack**. The app has no values of its own.',
  tutorial: 'sim-substrate-material',
}
export const PRACTICE_READY = [...PRACTICE_LOADED, THICKNESS_SET]

// Automation start state: the practice chip is loaded, its thicknesses typed, and the settings panel starts on the Build
// & results tab, so that "open the X tab" is a real step in every tutorial (a user may be on any tab).
export const SETUP = ['design-loaded', 'sim-tab-build', 'sim-thickness-set']
export const SETUP_JUNCTION = ['design-loaded', 'sim-tab-build', 'design-with-junction', 'sim-thickness-set']
// ... without the thicknesses: the tutorials that have the user type them
export const SETUP_NO_THICKNESS = ['design-loaded', 'sim-tab-build']

export const tabSel = (key) => `[data-tour="sim-tab-${key}"]`
export const fieldSel = (key) => `[data-tour="field-${key}"]`
export const tableSel = (key) => `[data-tour="table-${key}"]`
export const sectionSel = (slug) => `[data-tour="section-${slug}"]`
// The simulation tab: its "Simulation" button and the dropdown that picks the simulation that is built (and shown).
export const SIM_PICK = '.sim-tab-wrap.sim-pick'
export const SIM_SELECT = 'select.sim-pick-select'
export const SIM_TAB_BUTTON = '.sim-tab-wrap.sim-pick [role="tab"]'
// The simulation tab's button while <key> is the simulation picked.
export const simTabButton = (key) => `[data-tour="sim-tab-${key}"] [role="tab"]`
export const BUILD_BUTTON = '[data-tour="sim-build"]'
// The tour's Next button (for steps that have an action AND end with Next).
export const NEXT = '.tour-btn--primary'
export const ENGINE = (label) => ({ sel: '[role="group"][aria-label="Simulator"] button', text: label, exact: true })
export const RESET_BUTTON = { sel: '.sim-tabbar-actions button.icon-btn', text: 'to defaults' }
export const EXPORT_BUTTON = { sel: '.sim-tabbar-actions button.icon-btn', text: 'Export settings' }
export const IMPORT_BUTTON = { sel: '.sim-tabbar-actions button.icon-btn', text: 'Import settings' }

const kebab = (s) => s.replace(/_/g, '-')

// Model & GDS and Build & results are plain tabs; every simulation shares the one "Simulation" tab.
const PLAIN_TABS = ['model', 'build']

// "Click the <label> tab" (done when it is the selected tab). For a simulation (any key but model / build)
// this is "pick <label> in the Simulation dropdown" (see pickSim).
export function openTab(key, label, extra = {}) {
  if (!PLAIN_TABS.includes(key)) return pickSim(key, label, extra)
  return {
    id: `open-${kebab(key)}`,
    title: `Open the ${label} tab`,
    text: `Click the **${label}** tab in the bar under the viewer.`,
    route: '/simulate',
    target: tabSel(key),
    placement: 'top',
    done: { attr: { sel: tabSel(key), name: 'aria-selected', equals: 'true' } },
    do: [{ click: tabSel(key) }],
    hint: `The tabs sit directly under the viewer. If the panel is hidden, click the arrow at the right end of the bar first.`,
    ...extra,
  }
}

// "Pick <label> in the Simulation dropdown": the picked simulation is the one that is built, and the
// Simulation tab shows its settings. Done when <label> is picked and the Simulation tab is open.
export function pickSim(key, label, extra = {}) {
  return {
    id: `open-${kebab(key)}`,
    title: `Pick ${label}`,
    text: `Pick **${label}** in the **Simulation** dropdown in the bar under the viewer. The simulation you pick is the one that gets built, and the tab shows its settings.`,
    route: '/simulate',
    target: SIM_PICK,
    placement: 'top',
    done: { attr: { sel: simTabButton(key), name: 'aria-selected', equals: 'true' } },
    do: [{ select: SIM_SELECT, value: key }],
    hint: `The dropdown is in the second tab of the bar under the viewer, after **Model & GDS**. If ${label} is already picked, click the **Simulation** tab itself.`,
    ...extra,
  }
}

// Open the Simulation tab (the settings of the simulation already picked in the dropdown).
export function openSimTab(key, label, extra = {}) {
  return {
    id: `open-${kebab(key)}`,
    title: `Open the ${label} settings`,
    text: `Click the **Simulation** tab in the bar under the viewer. ${label} is picked in its dropdown, so the tab shows the ${label} settings.`,
    route: '/simulate',
    target: SIM_TAB_BUTTON,
    placement: 'top',
    done: { attr: { sel: simTabButton(key), name: 'aria-selected', equals: 'true' } },
    do: [{ click: SIM_TAB_BUTTON }],
    hint: `It is the second tab, after **Model & GDS**. If another simulation is picked in its dropdown, pick **${label}** there.`,
    ...extra,
  }
}

// Type a value into a field (or any input given by `sel`, optionally the `nth` match).
export function fill({ key, sel, nth, value, target, ...step }) {
  const input = sel || `${fieldSel(key)} input`
  const spec = nth ? { sel: input, nth } : input
  return {
    ...step,
    target: target ?? (sel ? spec : fieldSel(key)),
    done: { value: { sel: input, ...(nth ? { nth } : {}), equals: String(value) } },
    do: [{ fill: spec, value }],
  }
}

// Choose an option (by its value) of a select field.
export function pick({ key, sel, nth, value, target, ...step }) {
  const input = sel || `${fieldSel(key)} select`
  const spec = nth ? { sel: input, nth } : input
  return {
    ...step,
    target: target ?? (sel ? spec : fieldSel(key)),
    done: { value: { sel: input, ...(nth ? { nth } : {}), equals: String(value) } },
    do: [{ select: spec, value }],
  }
}

// Tick (on: true) or untick a checkbox.
export function tick({ key, sel, nth, on, target, ...step }) {
  const input = sel || `${fieldSel(key)} input[type="checkbox"]`
  const spec = nth ? { sel: input, nth } : input
  return {
    ...step,
    target: target ?? (sel ? spec : fieldSel(key)),
    done: { checked: { sel: input, ...(nth ? { nth } : {}), is: !!on } },
    do: [on ? { check: spec } : { uncheck: spec }],
  }
}

// Click something; `done` says what that changes.
export function press({ target, done, ...step }) {
  return { ...step, target, done, do: [{ click: target }] }
}

// Look at something and press Next.
export function look(step) {
  return { ...step, done: { next: true } }
}

// After picking a simulation in the Simulation dropdown: the Build button now creates it.
export const buildInstead = (label) =>
  look({
    id: 'build-instead',
    title: `${label} is the next build`,
    text: `Picking it in the dropdown also chose it for the next build: the button now reads **Build ${label}**.`,
    target: { sel: BUILD_BUTTON, text: `Build ${label}` },
    placement: 'bottom',
  })
