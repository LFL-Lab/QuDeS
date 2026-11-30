// Small pure helpers of the scqubits analysis panels: sweep requests from the text the user typed, series for the
// line chart, CSV text of the results and the readable form of bare-state labels.
import { PALETTE } from './results.js'

/** A number typed in a field, or NaN when the field is blank or not a number. */
export const num = (v) => (String(v ?? '').trim() === '' ? NaN : Number(v))

/**
 * A sweep axis from the typed fields.
 *
 * @param {string} id The parameter to sweep.
 * @param {{start: string, stop: string, points: string}} cfg The typed fields.
 * @param {string} [what='The sweep'] How the error messages name the sweep.
 * @returns {{axis: {id: string, start: number, stop: number, points: number}} | {error: string}} The axis, or an
 *   error the panel shows.
 */
export function sweepAxis(id, cfg, what = 'The sweep') {
  const start = num(cfg.start)
  const stop = num(cfg.stop)
  const points = num(cfg.points)
  if (!id) return { error: `${what}: choose the parameter to sweep.` }
  if (!Number.isFinite(start) || !Number.isFinite(stop)) return { error: `${what} needs a start and a stop value.` }
  if (start === stop) return { error: `${what}: the start and the stop must differ.` }
  if (!Number.isInteger(points) || points < 2) return { error: `${what} needs at least 2 points.` }
  return { axis: { id, start, stop, points } }
}

/**
 * A bare-state label, one level per subsystem, as text.
 *
 * @param {number[]|null} bare The levels.
 * @param {string[]} [names] The subsystems' names.
 * @returns {string} "Q1:1 R1:0" when every subsystem has a name, else "(1, 0)". '—' without a label.
 */
export function bareText(bare, names) {
  if (!bare) return '—'
  if (names?.length === bare.length) return bare.map((level, i) => `${names[i]}:${level}`).join(' ')
  return `(${bare.join(', ')})`
}

/**
 * Line-chart series, one palette color each.
 *
 * @param {number[]} x The shared x values.
 * @param {{id?: string, label: string, y: number[]}[]} rows The curves.
 * @param {number} [offset=0] Where in the palette to start.
 * @returns {object[]} [{ id, label, color, x, y }].
 */
export function chartSeries(x, rows, offset = 0) {
  return rows.map((row, i) => ({ id: row.id ?? `s${i}`, label: row.label, color: PALETTE[(i + offset) % PALETTE.length], x, y: row.y }))
}

/**
 * CSV text: a header line and rows of numbers or text.
 *
 * Text with commas, quotes or newlines is quoted. Missing and non-finite numbers are empty cells.
 *
 * @param {Array} header The header cells.
 * @param {Array[]} rows The rows.
 * @returns {string} The CSV, ending with a newline.
 */
export function toCsv(header, rows) {
  const cell = (v) => {
    if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return ''
    const text = String(v)
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  return [header, ...rows].map((row) => row.map(cell).join(',')).join('\n') + '\n'
}

/**
 * CSV of curves against a swept parameter.
 *
 * @param {string} xHeader The first column's header.
 * @param {number[]} x The swept values, in the first column.
 * @param {{label: string, y: number[]}[]} curves One column per curve.
 * @returns {string} The CSV.
 */
export function curvesCsv(xHeader, x, curves) {
  return toCsv([xHeader, ...curves.map((c) => c.label)], x.map((v, i) => [v, ...curves.map((c) => c.y[i])]))
}

/** CSV of a map z[row][column]: the x values along the top, each row headed by its y value. */
export const mapCsv = (x, y, z) => toCsv(['y \\ x', ...x], z.map((row, i) => [y[i], ...row]))

/** The axis title of a swept parameter: its label and unit, 'a.u.' when it has none. */
export const axisLabel = (param) => `${param.label} (${param.unit || 'a.u.'})`

// The panels' file buttons hand their CSV to the browser through this re-export, so their tests can replace it here.
export { download } from './download.js'

/**
 * A matrix with row and column labels, as CSV rows.
 *
 * @param {Array[]} matrix The matrix.
 * @param {function(number): *} [rowLabel] Labels row i.
 * @param {function(number): *} [colLabel] Labels column j.
 * @returns {{header: Array, rows: Array[]}} The header and rows for `toCsv`.
 */
export function matrixRows(matrix, rowLabel = (i) => i, colLabel = (j) => j) {
  const header = ['', ...matrix[0].map((_, j) => colLabel(j))]
  return { header, rows: matrix.map((row, i) => [rowLabel(i), ...row]) }
}

/**
 * A time in ns as readable text in ns, µs, ms or s.
 *
 * @param {number|null} ns The time (ns).
 * @param {function(number, number): string} fmt Formats a number to some significant digits.
 * @returns {string} E.g. "12.3 µs", or '—' when missing.
 */
export function timeText(ns, fmt) {
  if (ns === null || ns === undefined || !Number.isFinite(ns)) return '—'
  const magnitude = Math.abs(ns)
  if (magnitude >= 1e9) return `${fmt(ns / 1e9, 4)} s`
  if (magnitude >= 1e6) return `${fmt(ns / 1e6, 4)} ms`
  if (magnitude >= 1e3) return `${fmt(ns / 1e3, 4)} µs`
  return `${fmt(ns, 4)} ns`
}
