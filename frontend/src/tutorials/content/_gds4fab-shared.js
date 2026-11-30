// Shared pieces of the "GDS 4 Fab" tutorials (gds4fab.js): target specs, completion conditions and the steps that
// every tutorial starts with. (Files starting with "_" are not read as sections.)

export const ROUTE = '/gds4fab'
export const START = '[data-testid="gds-start"]'
export const FILE = '[data-testid="gds-file"]'
export const CANVAS = '[data-testid="gds-canvas"]'
export const STATUS = '.gf-status'
export const SUMMARY = '[data-testid="selection-summary"]'
export const DRC_SUMMARY = '[data-testid="drc-summary"]'
export const VIOLATION = '[data-testid="drc-violations"] .drc-marker'
export const RUN_DRC = '[data-tour="run-drc"]'
export const BOOLEAN = 'section[aria-label="Boolean operations"]'
export const SELECTION = 'section[aria-label="Selection"]'

// Start screen and top-bar buttons.
export const NEW_LAYOUT = { sel: `${START} .gf-btn`, text: 'New layout', exact: true }
export const OPEN_LAYOUT = { sel: `${START} .gf-btn`, text: 'Open a layout', exact: true }
export const bar = (text) => ({ sel: '.gf-bar .gf-btn', text, exact: true })
export const tool = (name) => ({ sel: '.gf-tools .gf-btn', text: name, exact: true })
export const FIT = tool('Fit')
export const toolOn = (name) => ({ attr: { sel: '.gf-tools .gf-btn', text: name, exact: true, name: 'aria-pressed', equals: 'true' } })
export const tab = (name) => ({ sel: '.gf-tabs [role="tab"]', text: name, exact: true })
export const tabOn = (name) => ({ attr: { sel: '.gf-tabs [role="tab"]', text: name, exact: true, name: 'aria-selected', equals: 'true' } })
export const sel = (name) => ({ sel: `${SELECTION} .gf-btn`, text: name, exact: true })

// Layer rows.
export const layerRow = (key) => `[data-testid="layer-${key}"]`
export const layerName = (key) => `[data-testid="layer-${key}"] .gf-layer-name`
export const layerEye = (key) => `[data-testid="layer-${key}"] .gf-icon`
export const layerCount = (key) => `[data-testid="layer-${key}"] .gf-count`
// The shape count of a layer is exactly n.
export const countIs = (key, n) => ({ text: { sel: layerCount(key), matches: `^${n}$` } })
// The layer is the one shapes are drawn on.
export const layerActive = (key) => ({ attr: { sel: layerName(key), name: 'aria-pressed', equals: 'true' } })

// The "Add a layer" form.
export const ADD_NUMBER = 'input[aria-label="New layer number"]'
export const ADD_NAME = 'input[aria-label="New layer name"]'
export const ADD_BUTTON = { sel: 'form[aria-label="Add a layer"] .gf-btn', text: 'Add', exact: true }

// ---- steps every tutorial starts with ---------------------------------------------------------------------------------

export const startNew = {
  id: 'new-layout',
  title: 'Start an empty layout',
  text: 'Click **New layout**. The page opens an empty layout with one cell called `TOP`, and the toolbar, the side panels and the canvas appear.',
  route: ROUTE,
  target: NEW_LAYOUT,
  done: { appear: FILE },
  do: [{ click: NEW_LAYOUT }],
  hint: 'The button is in the middle of the page. Once a layout is open the top bar has a **New** button too.',
}

export const startOpen = {
  id: 'open-layout',
  title: 'Open the layout',
  text: 'Click **Open a layout**. A file dialog opens on the computer that runs the app; pick a `.gds` or `.oas` file. The layout, its layers and its cells appear.',
  route: ROUTE,
  target: OPEN_LAYOUT,
  done: { appear: FILE },
  do: [{ click: OPEN_LAYOUT }],
  hint: 'The dialog is a file window of the operating system; it can sit behind the browser. Look at the taskbar.',
}

// Three steps: number, name, Add. `n` is the layer number (datatype stays 0), `prefix` keeps step ids unique.
export function addLayerSteps(prefix, n, name) {
  return [
    {
      id: `${prefix}-number`,
      title: `Type the layer number ${n}`,
      text: `Under the layer list, type \`${n}\` in the **Layer** box. The **Type** (datatype) box next to it stays 0.`,
      route: ROUTE,
      target: ADD_NUMBER,
      done: { value: { sel: ADD_NUMBER, equals: String(n) } },
      do: [{ fill: ADD_NUMBER, value: n }],
    },
    {
      id: `${prefix}-name`,
      title: `Name it ${name}`,
      text: `Type \`${name}\` in the **Name** box. The name is optional, but it makes the list and the Boolean menus easier to read.`,
      target: ADD_NAME,
      done: { value: { sel: ADD_NAME, equals: name } },
      do: [{ fill: ADD_NAME, value: name }],
    },
    {
      id: `${prefix}-add`,
      title: 'Click Add',
      text: `Click **Add**. Layer \`${n}/0\` appears in the list with 0 shapes and becomes the active layer: the one shapes are drawn on.`,
      target: ADD_BUTTON,
      done: { appear: layerRow(`${n}/0`) },
      do: [{ click: ADD_BUTTON }],
    },
  ]
}

// The rule set box next to Run DRC: the open QPDK rule sets that ship with the app (built in), then one entry per deck in
// the backend's DRC vault. The automation picks the QPDK deck by its id.
export const RULE_SET = 'select[aria-label="DRC rule set"]'
export const pickRuleFile = {
  id: 'rule-set',
  title: 'Choose the rules to check against',
  text: 'Next to **Run DRC** a box picks the design rules. The open QPDK rules ship with the app and are listed first, tagged "built in"; a foundry\'s own deck that you add to the app\'s DRC vault is listed after them. Choose **QPDK (gdsfactory quantum-rf-pdk)**, then click **Next**.',
  target: RULE_SET,
  placement: 'bottom',
  done: { next: true },
  do: [{ select: RULE_SET, value: 'qpdk' }, { click: '.tour-btn--primary' }],
  hint: 'No box next to Run DRC? The backend\'s rule sets have not arrived yet; see the troubleshooting list of this tutorial.',
}
