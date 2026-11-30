// Shared pieces of the "Simulate: fine mesh" tutorials (simulate-mesh.js): target specs and `requires`.
// (Files starting with "_" are not read as sections.)

// The practice chip must be loaded (Simulate page).
export const PRACTICE = {
  route: '/simulate',
  check: { appear: '.toolbar-status .status-ok' },
  message: 'Load a design first: on **Simulate** click **Open practice design**.',
  tutorial: 'open-practice-design',
}

// A fine-mesh rule of any kind is in the Fine mesh list.
export const hasRule = (message) => ({
  route: '/simulate',
  check: { appear: ANY_RULE },
  message: `${message} (The rules are listed in the **Model & GDS** tab; open it if you already made some.)`,
  tutorial: 'fine-mesh-metal',
})

// A lumped port, a junction and a wave port are drawn (the Port select tutorials of simulate-basics.js and
// simulate-mesh.js).
export const PORTS_PLACED = [
  {
    route: '/simulate',
    check: { appear: '[data-portobj="port:p1"]' },
    message: 'Add a lumped port first: on **Simulate** open the practice design, press **Ports**, choose **Lumped port**, click in the middle of the top pad and then up in the ground plane (see "Add a lumped port by drawing a line").',
    tutorial: 'add-lumped-port-drawn',
  },
  {
    route: '/simulate',
    check: { appear: '[data-portobj="jj:p1"]' },
    message: 'Place a junction first: press **Junctions** (J), draw a wire from the top pad into the ground plane and click a junction point on it (see "Place a Josephson junction").',
    tutorial: 'draw-junction-wire-and-point',
  },
  {
    route: '/simulate',
    check: { appear: '[data-portobj="port:p2"]' },
    message: 'Add a wave port first: press **Ports**, choose **Wave port** and click the left end of the feed line at the chip edge (see "Add a wave port on a feedline").',
    tutorial: 'add-wave-port',
  },
]

// ---- targets -------------------------------------------------------------------------------

// The canvas of the Simulate viewer.
export const VIEWER = 'svg.design-svg'
// The toolbar button that turns the selection into fine-mesh rules.
export const FINE_BTN = 'button.fine-mesh-btn'
// The select tool: its main button (aria-label "Select Metal" ...) and the arrow that opens the kind menu.
export const SELECT_MAIN = 'button.select-main'
export const SELECT_CARET = 'button.select-caret'
// The Fine mesh list (Model & GDS tab); falls back to the tab when another tab is showing.
export const MESH_LIST = ['[data-tour="mesh-panel"]', '[data-tour="sim-tab-model"]', { sel: '[role="tab"]', text: 'Model & GDS', exact: true }]
// The "Selected shapes (n)" panel on the right (Metal / Gap mode).
export const SHAPES_PANEL = 'section.shape-selection'
// The lumped port p1 in the viewer (picked with the Port select kind).
export const LUMPED_PORT = '[data-portobj="port:p1"]'

// A rule row by kind ('metal' | 'gap' | 'port'), and things inside it.
export const rule = (kind) => `tr[data-tour="mesh-rule"][data-kind="${kind}"]`
export const ANY_RULE = 'tr[data-tour="mesh-rule"]'
export const label = (name) => `input[aria-label="${name}"]`

// The select tool is in this kind now.
export const selectIs = (kind) => ({ attr: { sel: SELECT_MAIN, name: 'aria-label', equals: `Select ${kind}` } })
// Something is selected in the shapes panel.
export const shapeSelected = (text) => ({ text: { sel: SHAPES_PANEL, includes: text } })
// The mouse wheel / zoom changed the view (the scale bar label changes).
export const viewChanged = { changed: '.scale-bar span' }
