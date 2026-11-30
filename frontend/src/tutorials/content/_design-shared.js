// Shared pieces of the Design tutorials (design-page.js, _design-page-editing.js, design-advanced.js, design-chip.js): the route,
// the target helpers and selectors they have in common, and their `requires` builders.
// (Files starting with "_" are not read as sections.)

export const DESIGN = '/design'
export const NEXT = '.tour-btn--primary'

// ---- target helpers (stable hooks first: aria-labels, classes, then data-tour attributes in Layout.jsx)
export const SEARCH = '[aria-label="Search components"]'
export const INSTANCE_ROWS = '.layout-instances .layout-instance' // the rows of the Components list (connection heads share the class)
export const row = (id) => ({ sel: INSTANCE_ROWS, text: id })
export const props = (id) => `[aria-label="Properties of ${id}"]`
export const pin = (id, port) => `g.lc-pin[aria-label="Pin ${id}.${port}"] circle`
export const shape = (id) => `g[data-component="${id}"]` // a component's drawing on the canvas
export const item = (name) => ({ sel: '.layout-component', text: name, exact: true })
export const STATUS = '.layout-status'
export const CANVAS = '.layout-canvas'
export const SVG = '.layout-canvas svg'
export const HINT = '.lc-hint' // the line on the canvas while a connection or a measurement is half made
export const WIDTH = '[aria-label="Chip width"]'
export const INSTANCES = '[aria-label="Components in the design"]'
export const INSPECTOR = '.layout-inspector'
export const INSTANCE_X = '[data-tour="instance-x"]'
export const CONNECTIONS = '[aria-label="Connections"]'
export const CONN_ROWS = '.layout-connections li'
export const UNDO = '[aria-label="Undo"]'

// ---- the side tabs on the right: Components (N), Connections (N), Ground & checks, Chip (or Chip stack)
export const sideTab = (id) => `[data-tour="side-tab-${id}"]` // parts, connections, ground, stack
// how many connections the design has, read from the Connections tab's label (visible whichever tab is open)
export const connCount = (n) => ({ text: { sel: sideTab('connections'), includes: `Connections (${n})` } })
// A step that opens one of the side tabs. `label` is the tab's label without its count.
export const openTab = (id, label, text, o = {}) => ({
  id: `open-${id}-tab`,
  title: `Open the ${label} tab`,
  text,
  target: sideTab(id),
  placement: 'left',
  done: { attr: { sel: sideTab(id), name: 'aria-selected', equals: 'true' } },
  do: [{ click: sideTab(id) }],
  ...o,
})

// ---- the parameter handles (purple diamonds on the selected component) can lie over its pins: two steps that hide
// them with the Handles switch in the canvas's View menu, then close the menu so it does not cover the canvas. Spread
// the result into a tutorial's steps.
export const HANDLES_SWITCH = '[data-tour="handles-switch"]'
const CANVAS_VIEW = '[data-tour="canvas-view"]'
export const hideHandles = (text = 'Selecting a component puts purple diamonds (its parameter handles) on its edges, and they can lie over a pin. Open **View** above the canvas and switch **Handles** off, so the pins are easy to click.', o = {}) => [
  {
    id: 'hide-handles',
    title: 'Hide the parameter handles',
    text,
    target: CANVAS_VIEW,
    placement: 'left', // the View menu opens below the button
    done: { attr: { sel: HANDLES_SWITCH, name: 'aria-pressed', equals: 'false' } },
    do: [{ click: CANVAS_VIEW }, { click: HANDLES_SWITCH }],
    ...o,
  },
  {
    id: 'close-view',
    title: 'Close the View menu',
    text: 'Click **View** again to close the menu.',
    target: CANVAS_VIEW,
    placement: 'bottom',
    done: { gone: HANDLES_SWITCH },
    do: [{ click: CANVAS_VIEW }],
    ...(o.route ? { route: o.route } : {}),
  },
]

// ---- a component's Parameters: a folded section at the bottom of its properties, opened by a click on its title
export const PARAMS = '.layout-inspector details.lp-params'
export const openParams = (text = 'Scroll down the properties and click **Parameters** to unfold the parameters of the component. The section stays open while you work on the page.', o = {}) => ({
  id: 'open-parameters',
  title: 'Unfold the parameters',
  text,
  target: `${PARAMS} > summary`,
  placement: 'left',
  done: { attr: { sel: PARAMS, name: 'open', equals: '' } },
  do: [{ click: `${PARAMS} > summary` }],
  ...o,
})

// ---- requirement helpers (what a user must have before the tutorial makes sense)
export const needEngine = (label) => ({
  route: DESIGN,
  check: { appear: { sel: '.layout-tool.active', text: label, exact: true } },
  message: `Pick **${label}** in the engine picker at the top of the Design page.`,
  tutorial: 'switch-engine',
})
export const needComponents = (n, message, tutorial = 'add-components-from-library') => ({
  route: DESIGN,
  check: { count: { sel: INSTANCE_ROWS, gte: n } },
  message,
  tutorial,
})
