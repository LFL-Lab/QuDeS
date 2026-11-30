// What the scqubits panels read off the backend's description of the sheet (POST /scq/describe): operators to choose
// from, the variables of a circuit, the subsystems a coupling joins, and sensible sweep ranges. Pure functions.

// Sweeps start with this many points.
const DEFAULT_POINTS = '41'

/**
 * Operator choices.
 *
 * @param {object[]} subs Every subsystem of the system.
 * @param {object|null} sub One subsystem, or null for the whole system.
 * @returns {{value: string, label: string}[]} The subsystem's operators, or every operator of every subsystem with
 *   values like "Q1:n_operator".
 */
export function operatorChoices(subs, sub) {
  if (sub) return sub.operators.map((o) => ({ value: o.name, label: o.label }))
  return subs.flatMap((s) => s.operators.map((o) => ({ value: `${s.id}:${o.name}`, label: `${s.id}: ${o.label}` })))
}

/** State numbers from typed text, e.g. "0, 1, 2" gives [0, 1, 2]. */
export const parseStates = (text) =>
  String(text)
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map(Number)

/**
 * The variables of a circuit that a wavefunction can be drawn against.
 *
 * @param {object|null} sub The circuit subsystem, with `var_categories`.
 * @returns {{index: number, kind: string}[]} Periodic and extended variables, sorted by index.
 */
export function circuitVariables(sub) {
  const categories = sub?.var_categories
  if (!categories) return []
  const periodic = categories.periodic.map((i) => ({ index: i, kind: 'periodic' }))
  const extended = categories.extended.map((i) => ({ index: i, kind: 'extended' }))
  return [...periodic, ...extended].sort((a, b) => a.index - b.index)
}

/**
 * A sensible range for a swept parameter: one period for a flux or an offset charge, otherwise +-50 % of its value.
 *
 * @param {object|null} p The parameter, with `unit` and `value`.
 * @returns {{start: string, stop: string, points: string}} The range as field text.
 */
export function defaultRange(p) {
  if (!p) return { start: '', stop: '', points: DEFAULT_POINTS }
  if (p.unit === 'Φ0') return { start: '-0.5', stop: '0.5', points: DEFAULT_POINTS }
  if (p.unit === '2e') return { start: '0', stop: '1', points: DEFAULT_POINTS }
  const value = p.value
  if (!value) return { start: '-1', stop: '1', points: DEFAULT_POINTS }
  const [low, high] = [value * 0.5, value * 1.5].sort((x, y) => x - y)
  return { start: String(Number(low.toPrecision(4))), stop: String(Number(high.toPrecision(4))), points: DEFAULT_POINTS }
}

// Noise channel methods. A circuit's per-branch channel ("t1_capacitive0") is its method with an index.
const CHANNEL_BASES = new Set([
  't1_capacitive',
  't1_inductive',
  't1_charge_impedance',
  't1_flux_bias_line',
  't1_quasiparticle_tunneling',
  't1_purcell',
  'tphi_1_over_f_flux',
  'tphi_1_over_f_cc',
  'tphi_1_over_f_ng',
])

/** A noise channel's catalog name: its method without a trailing branch index, or the name itself. */
export function baseChannel(name) {
  const stripped = name.replace(/\d+$/, '')
  return CHANNEL_BASES.has(stripped) ? stripped : name
}

/**
 * The two subsystems a coupling joins.
 *
 * @param {object} info The description of the sheet.
 * @param {string} id The coupling.
 * @returns {{a: object, b: object}|null} The subsystems, or null when the coupling is not found.
 */
export function couplingSides(info, id) {
  const link = info?.couplings?.find((c) => c.id === id)
  if (!link) return null
  const find = (name) => info.subsystems.find((s) => s.id === name)
  return { a: find(link.a), b: find(link.b) }
}

/**
 * The properties-panel parameters of a coupling.
 *
 * The operator pickers replace op1 and op2, and the expression fields show only in the expression form.
 *
 * @param {object[]} params The coupling's parameter specs.
 * @param {string} mode The coupling form, e.g. 'expression'.
 * @returns {object[]} The specs to show.
 */
export function couplingParams(params, mode) {
  const isOperatorPicker = (p) => p.key === 'op1' || p.key === 'op2'
  const isExpressionField = (p) => ['expr', 'ops1', 'ops2'].includes(p.key)
  return params.filter((p) => !isOperatorPicker(p) && (mode === 'expression' || !isExpressionField(p)))
}

/**
 * The range of the finite numbers of a matrix.
 *
 * @param {Array[]} z The matrix z[row][column].
 * @param {boolean} [diverging=false] Make the range symmetric around zero.
 * @returns {number[]|null} [min, max], widened by 1 each way when all values are equal. Null when there is no finite
 *   number.
 */
export function valueRange(z, diverging = false) {
  let lo = Infinity
  let hi = -Infinity
  for (const row of z) {
    for (const v of row) {
      if (v === null || v === undefined || !Number.isFinite(v)) continue
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
  }
  if (lo === Infinity) return null
  if (diverging) {
    const largest = Math.max(Math.abs(lo), Math.abs(hi)) || 1
    return [-largest, largest]
  }
  return lo === hi ? [lo - 1, hi + 1] : [lo, hi]
}
