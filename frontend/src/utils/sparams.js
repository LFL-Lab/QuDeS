// Turning the backend's S-parameters into what the Schematic tab plots, and into Touchstone text.
//
// A result is { freq_ghz, ports, s_re[i][j][k], s_im[i][j][k] }, with s_*[i][j][k] the S-parameter from input port j
// to output port i at the k-th frequency. Port numbers here are 0-based indices into `res.ports`.
import { PALETTE } from './results.js'
import { download } from './scqAnalysis.js'

export const TRACE_KINDS = [
  { value: 'db', label: 'Magnitude (dB)', axis: '|S| (dB)' },
  { value: 'phase', label: 'Phase (°)', axis: 'Phase (°)' },
  { value: 'mag', label: 'Magnitude (linear)', axis: '|S|' },
  { value: 'real', label: 'Real part', axis: 'Re S' },
  { value: 'imag', label: 'Imaginary part', axis: 'Im S' },
  { value: 'zre', label: 'Input resistance (reflection only)', axis: 'Re Z (Ω)', reflection: true },
  { value: 'zim', label: 'Input reactance (reflection only)', axis: 'Im Z (Ω)', reflection: true },
  { value: 'vswr', label: 'VSWR (reflection only)', axis: 'VSWR', reflection: true },
  { value: 'smith', label: 'Smith chart (reflection only)', axis: '', reflection: true },
]

// The lowest dB value drawn; zero magnitude and anything below map here.
const FLOOR_DB = -200

// Touchstone v1 puts at most this many complex pairs on one line.
const TOUCHSTONE_PAIRS_PER_LINE = 4

/** The real part of S_ij at frequency index k. */
export const sRe = (res, i, j, k) => res.s_re[i][j][k]

/** The imaginary part of S_ij at frequency index k. */
export const sIm = (res, i, j, k) => res.s_im[i][j][k]

/** |S_ij| at frequency index k. */
export const sMag = (res, i, j, k) => Math.hypot(sRe(res, i, j, k), sIm(res, i, j, k))

/**
 * A magnitude in dB.
 *
 * A lossless network has |S| = 1 up to rounding (1e-13 dB), which would otherwise be drawn as a jagged line with
 * absurd axis labels, so anything within a nano-dB of 0 dB is 0 dB.
 *
 * @param {number} mag The magnitude.
 * @returns {number} 20 log10(mag), never below FLOOR_DB.
 */
export function toDb(mag) {
  if (!(mag > 0)) return FLOOR_DB
  const db = 20 * Math.log10(mag)
  return Math.abs(db) < 1e-9 ? 0 : Math.max(db, FLOOR_DB)
}

/**
 * Phases in degrees without the 360 degree jumps.
 *
 * @param {number[]} values The wrapped phases (degrees).
 * @returns {number[]} The unwrapped phases.
 */
export function unwrapDegrees(values) {
  const unwrapped = []
  let offset = 0
  values.forEach((v, i) => {
    if (i > 0) {
      const jump = v + offset - unwrapped[i - 1]
      if (jump > 180) offset -= 360 * Math.ceil((jump - 180) / 360)
      else if (jump < -180) offset += 360 * Math.ceil((-jump - 180) / 360)
    }
    unwrapped.push(v + offset)
  })
  return unwrapped
}

/**
 * The input impedance behind a reflection S_ii, Z = z0 (1 + S) / (1 - S).
 *
 * @param {object} res The result.
 * @param {number} i The port.
 * @param {number} k The frequency index.
 * @returns {{re: number|null, im: number|null}} The impedance (ohm). Nulls for S = 1, an open circuit.
 */
export function inputImpedance(res, i, k) {
  const z0 = res.ports[i].z0
  const a = sRe(res, i, i, k)
  const b = sIm(res, i, i, k)
  const denominator = (1 - a) * (1 - a) + b * b
  if (denominator < 1e-18) return { re: null, im: null }
  return { re: (z0 * (1 - a * a - b * b)) / denominator, im: (z0 * 2 * b) / denominator }
}

/**
 * One trace over frequency.
 *
 * @param {object} res The result.
 * @param {number} i The output port.
 * @param {number} j The input port.
 * @param {string} kind A TRACE_KINDS value. Phase is unwrapped.
 * @returns {Array<number|null>} The values. Null where there is none, such as the impedance of an open circuit or the
 *   VSWR of a full reflection.
 */
export function traceValues(res, i, j, kind) {
  const count = res.freq_ghz.length
  const values = []
  for (let k = 0; k < count; k++) {
    const re = sRe(res, i, j, k)
    const im = sIm(res, i, j, k)
    if (kind === 'db') values.push(toDb(Math.hypot(re, im)))
    else if (kind === 'phase') values.push((Math.atan2(im, re) * 180) / Math.PI)
    else if (kind === 'mag') values.push(Math.hypot(re, im))
    else if (kind === 'real') values.push(re)
    else if (kind === 'imag') values.push(im)
    else if (kind === 'zre' || kind === 'zim') {
      const z = inputImpedance(res, i, k)
      values.push(kind === 'zre' ? z.re : z.im)
    } else if (kind === 'vswr') {
      const gamma = Math.hypot(re, im)
      values.push(gamma >= 1 ? null : (1 + gamma) / (1 - gamma))
    } else values.push(null)
  }
  return kind === 'phase' ? unwrapDegrees(values) : values
}

/** The name of a trace, e.g. "S21", with 1-based port numbers. */
export const traceName = (res, i, j) => `S${i + 1}${j + 1}`

/** The color of the trace from input j to output i of an n-port. A pair keeps its color whichever traces are shown. */
export const traceColor = (i, j, n) => PALETTE[(i * n + j) % PALETTE.length]

/** Reflection points of port i for the Smith chart: [{ re, im }] over frequency. */
export function smithPoints(res, i) {
  return res.freq_ghz.map((_, k) => ({ re: sRe(res, i, i, k), im: sIm(res, i, i, k) }))
}

/**
 * Touchstone v1 text for the solved ports, in GHz with real and imaginary parts.
 *
 * The format has one reference impedance. When the ports differ the first is used and the rest are noted in a
 * comment. A 2-port is written in the format's S11 S21 S12 S22 order; larger networks row by row, at most four pairs
 * per line, with only a frequency's first line carrying the frequency.
 *
 * @param {object} res The result.
 * @param {string} [title='schematic'] The name in the header comment.
 * @returns {string} The file text.
 */
export function toTouchstone(res, title = 'schematic') {
  const portCount = res.ports.length
  const z0 = res.ports[0].z0
  const lines = [`! ${title}: S-parameters from the QuDeS Schematic tab`]
  if (res.ports.some((port) => port.z0 !== z0)) {
    lines.push(`! Port impedances: ${res.ports.map((port) => `${port.id}=${port.z0}`).join(', ')} (file reference: ${z0})`)
  }
  lines.push(`! Ports: ${res.ports.map((port, i) => `${i + 1}=${port.id}`).join(', ')}`)
  lines.push(`# GHz S RI R ${z0}`)
  const pair = (i, j, k) => `${sRe(res, i, j, k).toExponential(9)} ${sIm(res, i, j, k).toExponential(9)}`
  res.freq_ghz.forEach((f, k) => {
    if (portCount === 1) {
      lines.push(`${f} ${pair(0, 0, k)}`)
      return
    }
    if (portCount === 2) {
      lines.push(`${f} ${pair(0, 0, k)} ${pair(1, 0, k)} ${pair(0, 1, k)} ${pair(1, 1, k)}`)
      return
    }
    for (let i = 0; i < portCount; i++) {
      const row = []
      for (let j = 0; j < portCount; j++) row.push(pair(i, j, k))
      for (let c = 0; c < row.length; c += TOUCHSTONE_PAIRS_PER_LINE) {
        const chunk = row.slice(c, c + TOUCHSTONE_PAIRS_PER_LINE).join(' ')
        lines.push(i === 0 && c === 0 ? `${f} ${chunk}` : `  ${chunk}`)
      }
    }
  })
  return lines.join('\n') + '\n'
}

/** The Touchstone file name for a schematic and its port count, e.g. "schematic.s2p". */
export const touchstoneName = (name, ports) => `${name || 'schematic'}.s${ports}p`

/** Downloads the result as a Touchstone file named after the schematic and its port count. */
export function downloadTouchstone(res, name) {
  download(touchstoneName(name, res.ports.length), toTouchstone(res, name), 'text/plain')
}

/** Every (output, input) pair of an n-port, row by row. */
export function sPairs(n) {
  const pairs = []
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) pairs.push([i, j])
  }
  return pairs
}

/** The traces shown first, as "i-j" strings: every S-parameter up to four ports, else the reflections and S21 only. */
export function defaultTraceSet(n) {
  return new Set(sPairs(n).filter(([i, j]) => n <= 4 || i === j || (i === 1 && j === 0)).map(([i, j]) => `${i}-${j}`))
}
