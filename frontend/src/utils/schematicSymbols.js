// Geometry of the Schematic tab's symbols: where each component's terminals are, how big it is, and how a placed
// component (position, rotation, mirror) maps local points to the sheet.
//
// The backend owns the electrical meaning of each type and terminal (services/schematic/skrf/catalog.py,
// services/schematic/jc/catalog.py). This file only has to agree on the names. A type name means the same drawing in
// both engines; which types an engine offers is that engine's catalog, not this table.

// Sheet grid spacing (px).
export const GRID = 20

// Types with one terminal at the symbol's origin (the body extends to the right or down from it).
const ONE_TERMINAL = {
  port: 'p',
  ground: 'g',
  node: 'n',
  open: 'o',
  short: 's',
  match: 'm',
  load: 'l',
  delay_open: 't',
  delay_short: 't',
  delay_load: 't',
}

// scqubits' subsystem blocks: one terminal, the link a coupling is wired to, at the left of the box.
export const QUBIT_BLOCKS = [
  'transmon',
  'tunable_transmon',
  'fluxonium',
  'flux_qubit',
  'zeropi',
  'full_zeropi',
  'cos2phi',
  'generic_qubit',
  'oscillator',
  'kerr_oscillator',
]
for (const type of QUBIT_BLOCKS) ONE_TERMINAL[type] = 'l'

const TWO_TERMINAL = [
  'resistor',
  'capacitor',
  'inductor',
  'capacitor_q',
  'inductor_q',
  'series_z',
  'shunt_y',
  'jj',
  'jj2',
  'jjn',
  'jjs',
  'coupling',
  'squid',
  'thru',
  'attenuator',
  'isolator',
  'impedance_mismatch',
  'lossless_mismatch',
  'tline',
  'cpw',
  'mline',
  'coax',
  'rect_wg',
  'circ_wg',
  'freespace',
  'distributed',
  'defined_line',
]

// Four-port couplers: ports 1 / 4 down the left, 2 / 3 down the right, or (dual coupler) 1 / 3 and 2 / 4.
const PORTS_14_23 = [['1', -40, -10], ['4', -40, 10], ['2', 40, -10], ['3', 40, 10]]
const COUPLER_PORTS = {
  hybrid: PORTS_14_23,
  quad_hybrid: PORTS_14_23,
  hybrid180: PORTS_14_23,
  coupler: PORTS_14_23,
  dual_coupler: [['1', -40, -10], ['3', -40, 10], ['2', 40, -10], ['4', 40, 10]],
}

// The most ports of a block, as the backend's catalog.MAX_BLOCK_PORTS.
const MAX_BLOCK_PORTS = 64
const MAX_SPLITTER_PORTS = 16

// The N-port blocks whose terminals are numbered down the two sides, and the parameter that holds N.
const COUNTED = { touchstone: 'nports', splitter: 'n', tee: null }

/**
 * The number of ports of an N-port block.
 *
 * @param {string} type 'tee', 'splitter' or 'touchstone'.
 * @param {object} params The component's parameters.
 * @returns {number} 3 for a tee. A splitter has 3 to 16 (4 when unset), a Touchstone block 1 to 64 (2 when unset).
 */
export function blockPorts(type, params) {
  if (type === 'tee') return 3
  const n = Math.round(Number(params?.[COUNTED[type]]))
  if (type === 'splitter') return Number.isFinite(n) ? Math.max(3, Math.min(n, MAX_SPLITTER_PORTS)) : 4
  return Number.isFinite(n) ? Math.max(1, Math.min(n, MAX_BLOCK_PORTS)) : 2
}

/** The number of ports of a Touchstone block. */
export const touchstonePorts = (params) => blockPorts('touchstone', params)

// Ports 1 to ceil(n / 2) go down the left side, the rest down the right side.
function blockLayout(n) {
  const left = Math.ceil(n / 2)
  const right = n - left
  const rows = Math.max(left, right)
  const y = (i, count) => (i - (count - 1) / 2) * GRID
  const terminals = []
  for (let i = 0; i < left; i++) terminals.push({ id: String(i + 1), x: -40, y: y(i, left) })
  for (let i = 0; i < right; i++) terminals.push({ id: String(left + i + 1), x: 40, y: y(i, right) })
  return { terminals, rows }
}

/** Whether a type is an N-port block (Touchstone, splitter, tee). */
export const isBlock = (type) => type in COUNTED

/** Whether a type is a four-port coupler. */
export const isCoupler = (type) => type in COUPLER_PORTS

/**
 * A type's terminals in the component's own frame, in the order of the backend's terminal list.
 *
 * @param {string} type The component type.
 * @param {object} params Its parameters, which set a block's port count.
 * @returns {{id: string, x: number, y: number}[]} The terminals. Empty for an unknown type.
 */
export function terminalLayout(type, params) {
  if (TWO_TERMINAL.includes(type)) {
    return [
      { id: '1', x: -40, y: 0 },
      { id: '2', x: 40, y: 0 },
    ]
  }
  if (type in ONE_TERMINAL) return [{ id: ONE_TERMINAL[type], x: 0, y: 0 }]
  if (isBlock(type)) return blockLayout(blockPorts(type, params)).terminals
  if (isCoupler(type)) {
    const order = ['1', '2', '3', '4']
    return order.map((id) => COUPLER_PORTS[type].find((t) => t[0] === id)).map(([id, x, y]) => ({ id, x, y }))
  }
  return []
}

/**
 * The box around a symbol in its own frame, used as hit area, selection box and for fit-to-view.
 *
 * @param {string} type The component type.
 * @param {object} params Its parameters.
 * @returns {{x0: number, y0: number, x1: number, y1: number}} The box.
 */
export function localBounds(type, params) {
  if (type === 'port') return { x0: -42, y0: -16, x1: 4, y1: 16 }
  if (type === 'ground') return { x0: -14, y0: -4, x1: 14, y1: 24 }
  if (type === 'node') return { x0: -8, y0: -8, x1: 8, y1: 8 }
  if (type === 'open') return { x0: -4, y0: -8, x1: 24, y1: 8 }
  if (type === 'short') return { x0: -4, y0: -12, x1: 26, y1: 12 }
  if (type === 'match' || type === 'load') return { x0: -4, y0: -12, x1: 54, y1: 12 }
  if (type.startsWith('delay_')) return { x0: -4, y0: -12, x1: 88, y1: 12 }
  if (type === 'squid') return { x0: -42, y0: -22, x1: 42, y1: 22 }
  if (type === 'mutual' || type === 'ml' || type === 'circuit') return { x0: -24, y0: -14, x1: 24, y1: 14 }
  if (QUBIT_BLOCKS.includes(type)) return { x0: -4, y0: -20, x1: 66, y1: 20 }
  if (isCoupler(type)) return { x0: -42, y0: -22, x1: 42, y1: 22 }
  if (isBlock(type)) {
    const { rows } = blockLayout(blockPorts(type, params))
    const h = rows * GRID * 0.5 + 6
    return { x0: -42, y0: -h, x1: 42, y1: h }
  }
  return { x0: -42, y0: -16, x1: 42, y1: 16 }
}

/**
 * A point of a placed component's own frame on the sheet.
 *
 * The optional mirror (x to -x) comes first, then quarter turns clockwise on screen, since y points down.
 *
 * @param {{x: number, y: number, rotation?: number, mirror?: boolean}} comp The placed component.
 * @param {{x: number, y: number}} p The point in its frame.
 * @returns {{x: number, y: number}} The point on the sheet.
 */
export function toWorld(comp, p) {
  const x = comp.mirror ? -p.x : p.x
  const y = p.y
  const quarter = (((comp.rotation || 0) % 360) + 360) % 360
  let turned
  if (quarter === 90) turned = { x: -y, y: x }
  else if (quarter === 180) turned = { x: -x, y: -y }
  else if (quarter === 270) turned = { x: y, y: -x }
  else turned = { x, y }
  return { x: comp.x + turned.x, y: comp.y + turned.y }
}

/** Where a terminal of a placed component is on the sheet, or null when it has no such terminal. */
export function terminalPoint(comp, terminal) {
  const found = terminalLayout(comp.type, comp.params).find((t) => t.id === terminal)
  return found ? toWorld(comp, found) : null
}

/** A placed component's terminals with their sheet positions, each keeping its own-frame position as `local`. */
export function worldTerminals(comp) {
  return terminalLayout(comp.type, comp.params).map((t) => ({ ...t, ...toWorld(comp, t), local: { x: t.x, y: t.y } }))
}

/** The axis-aligned box of a placed component on the sheet. */
export function worldBounds(comp) {
  const box = localBounds(comp.type, comp.params)
  const corners = [
    toWorld(comp, { x: box.x0, y: box.y0 }),
    toWorld(comp, { x: box.x1, y: box.y0 }),
    toWorld(comp, { x: box.x1, y: box.y1 }),
    toWorld(comp, { x: box.x0, y: box.y1 }),
  ]
  const xs = corners.map((p) => p.x)
  const ys = corners.map((p) => p.y)
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
}

/** The SVG transform that draws a symbol, given in its own frame, at its place on the sheet. */
export function symbolTransform(comp) {
  return `translate(${comp.x} ${comp.y}) rotate(${comp.rotation || 0}) scale(${comp.mirror ? -1 : 1} 1)`
}

const UNIT_LABEL = {
  ohm: 'Ω',
  um: 'µm',
  nm: 'nm',
  fF: 'fF',
  nH: 'nH',
  nA: 'nA',
  GHz: 'GHz',
  'dB/m': 'dB/m',
  S: 'S',
  mm: 'mm',
  dB: 'dB',
  deg: '°',
  'S/m': 'S/m',
  'ohm/m': 'Ω/m',
  'nH/m': 'nH/m',
  'pF/m': 'pF/m',
  pH: 'pH',
}

/** A catalog unit as displayed, e.g. 'Ω' for 'ohm'. Unknown units are returned as they are. */
export function prettyUnit(unit) {
  return UNIT_LABEL[unit] ?? unit
}

// The parameters written under each symbol, as typed, with the display unit added to a bare number.
const SHOWN = {
  resistor: ['r'],
  capacitor: ['c', 'ec'],
  inductor: ['l', 'el'],
  capacitor_q: ['c', 'q'],
  inductor_q: ['l', 'q'],
  series_z: ['r', 'x'],
  shunt_y: ['g', 'b'],
  jj: ['ic', 'ej'],
  jj2: ['ej', 'ej2'],
  jjn: ['ej', 'ej2'],
  jjs: ['ej'],
  squid: ['ic', 'flux'],
  tline: ['z0', 'length'],
  cpw: ['w', 's', 'length'],
  mline: ['w', 'length'],
  coax: ['dint', 'dout'],
  rect_wg: ['a', 'b'],
  circ_wg: ['r'],
  freespace: ['length'],
  distributed: ['length'],
  defined_line: ['z0', 'length'],
  attenuator: ['s21'],
  impedance_mismatch: ['z1', 'z2'],
  lossless_mismatch: ['s11'],
  match: ['z0'],
  load: ['gamma'],
  delay_open: ['length'],
  delay_short: ['length'],
  delay_load: ['length', 'gamma'],
  coupler: ['coupling'],
  dual_coupler: ['c1', 'c2'],
  splitter: ['n'],
  port: ['z0'],
  mutual: ['k'],
  ml: ['eml'],
  coupling: ['g'],
  transmon: ['EJ', 'EC'],
  tunable_transmon: ['EJmax', 'EC', 'flux'],
  fluxonium: ['EJ', 'EC', 'EL'],
  flux_qubit: ['flux'],
  zeropi: ['EJ', 'EL'],
  full_zeropi: ['EJ', 'EL'],
  cos2phi: ['EJ', 'EL'],
  generic_qubit: ['E'],
  oscillator: ['E_osc'],
  kerr_oscillator: ['E_osc', 'K'],
}

const PREFIX_LABEL = {
  flux: 'Φ=',
  q: 'Q=',
  gamma: 'Γ=',
  k: 'k=',
  n: 'N=',
  x: 'jX=',
  b: 'jB=',
  ec: 'EC=',
  el: 'EL=',
  ej: 'EJ=',
  ej2: 'EJ2=',
  eml: 'EML=',
  g: 'g=',
  EJ: 'EJ=',
  EC: 'EC=',
  EL: 'EL=',
  EJmax: 'EJmax=',
  E: 'E=',
  E_osc: 'f=',
  K: 'K=',
}

// One parameter as written under a symbol.
function shownValue(key, raw, spec) {
  const prefix = PREFIX_LABEL[key]
  if (prefix) return `${prefix}${raw}`
  const isBareNumber = /^[+-]?[\d.]+(e[+-]?\d+)?$/i.test(raw)
  if (isBareNumber) return `${raw} ${prettyUnit(spec.unit)}`.trim()
  return raw
}

/**
 * The value text written under a symbol, e.g. "50 Ω", parts joined by " · ". A CPW's width and gap are joined by "/".
 *
 * @param {object} comp The component.
 * @param {object|null} def Its catalog definition.
 * @returns {string} The text, '' when the type shows nothing.
 */
export function valueLabel(comp, def) {
  if (!def) return ''
  const shown = SHOWN[comp.type]
  if (!shown) return ''
  const parts = []
  for (const key of shown) {
    const spec = def.params.find((p) => p.key === key)
    const raw = String(comp.params?.[key] ?? '').trim()
    if (!spec || raw === '') continue
    parts.push(shownValue(key, raw, spec))
  }
  if (comp.type === 'cpw') return parts.length === 3 ? `${parts[0]}/${parts[1]} · ${parts[2]}` : parts.join(' · ')
  return parts.join(' · ')
}
