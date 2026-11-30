// Shared hooks and small builders for the Schematic tutorials (content/schematic.js).
// Palette buttons are found by their type (data-tour="palette-<type>": port, resistor, touchstone, mutual, ...): their icons
// carry text, so the visible label is not a reliable match.
// Only the visible engine's elements are ever matched (the other engine's editor is hidden), so the same selectors
// serve both the scikit-rf and the JosephsonCircuits tab.

export const CANVAS = '[data-testid="schematic-canvas"]'
export const PARTS = `${CANVAS} [data-comp]`
export const WIRES = `${CANVAS} [data-wire]`
export const PALETTE = '.sch-palette'
export const RESULTS = '.sch-results'
export const BAR = '.sch-engine .sch-bar'
export const STATUS = '.sch-actions-right .status-badge'
export const NAME_FIELD = '[aria-label="Component name"]'
export const PROBLEM = '.sch-results .banner-error'
export const CHART_DB = '[role="img"][aria-label="|S| (dB) versus Frequency (GHz)"]'

export const tab = (name) => ({ sel: '[role="tab"]', text: name, exact: true })
export const tabIs = (name) => ({ attr: { sel: '[role="tab"]', text: name, exact: true, name: 'aria-selected', equals: 'true' } })
export const item = (type) => `[data-tour="palette-${type}"]`
export const armed = (type) => ({ attr: { sel: item(type), name: 'aria-pressed', equals: 'true' } })
export const disarmed = (type) => ({ attr: { sel: item(type), name: 'aria-pressed', equals: 'false' } })
export const terminal = (key) => `[data-terminal="${key}"]`
export const part = (id) => `[data-comp="${id}"] .sch-hit`
export const parts = (n) => ({ count: { sel: PARTS, eq: n } })
export const wires = (n) => ({ count: { sel: WIRES, eq: n } })
export const field = (label) => `[aria-label="${label}"]`
export const hasValue = (label, v) => ({ value: { sel: field(label), equals: v } })

// A click on the empty sheet at a fraction of its size (the sheet is the scrollless area under the bar).
export const onSheet = (fx, fy) => ({ click: CANVAS, at: [fx, fy] })

// "Selecting R1 shows its name in the Properties panel."
export const selected = (id) => hasValue('Component name', id)

// A wire drawn by clicking one terminal and then the other.
export const wireBetween = (a, b) => [{ click: terminal(a) }, { click: terminal(b) }]

// A tutorial that needs a JosephsonCircuits circuit on the sheet.
export const NEEDS_JPA = {
  route: '/schematic',
  check: { all: [{ appear: '[data-testid="hb-panel"]' }, { count: { sel: PARTS, gte: 3 } }] },
  message: 'Open the **JosephsonCircuits** tab and draw (or open) a circuit with a **Port**, a **Josephson junction** and a **Ground**.',
  tutorial: 'schematic-switch-engine',
}

// A tutorial that needs a scikit-rf circuit with two wired ports.
export const NEEDS_CIRCUIT = {
  route: '/schematic',
  check: { all: [{ count: { sel: PARTS, gte: 3 } }, { count: { sel: WIRES, gte: 2 } }] },
  message: 'Draw a circuit first: on **Schematic** (scikit-rf tab) place two **Port** parts and a **Resistor** and wire them in a row.',
  tutorial: 'schematic-first-circuit',
}
