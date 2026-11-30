// The scikit-rf engine's schematic document, mirroring services/schematic/skrf/document.py:
//
//   { engine: 'skrf', name, substrate, sweep, components: [{ id, type, x, y, rotation, mirror, params }], wires }
//
// Nothing here knows the JosephsonCircuits engine. A document of that engine is never read as this one's.
import { docName, normalizeSheet } from './schematicDoc.js'

export const ENGINE = 'skrf'
export const DEFAULT_SUBSTRATE = { h: '500', eps_r: '11.45', t: '200', tand: '1e-7' }

// The sweep settings, all kept as field text:
//   solver        'hybrid' (node by node, with scikit-rf's Circuit for a part with no admittance) or 'circuit'
//                 (scikit-rf's Circuit)
//   by            'points' (how many) or 'step' (their spacing in MHz, linear only, as many as fit from the start)
//   mode          'single' (one pass) or 'auto' (auto-refine around the resonances it finds)
//   windows       [{ center (GHz), span (MHz), points }], dense stretches always merged into the sweep
//                 (services/schematic/skrf/refine.py)
//   refine_step   (Hz) and refine_width (linewidths): the window around a resolved line, from auto-refine or added by
//                 picking the line
export const DEFAULT_SWEEP = {
  start: '1',
  stop: '10',
  points: '10001',
  scale: 'linear',
  solver: 'hybrid',
  by: 'points',
  step: '0.9',
  mode: 'single',
  windows: [],
  refine_step: '200',
  refine_width: '20',
}

// Points of an evenly spaced refinement window.
export const WINDOW_POINTS = '1001'

// Fallback spacing (GHz) of a result with fewer than two frequencies.
const FALLBACK_SPACING_GHZ = 0.001

/**
 * A refinement window as kept in the document.
 *
 * @param {object} w The window.
 * @returns {object} { center (GHz), span (MHz), points } as text. A window spaced around a line of linewidth kappa
 *   (MHz), densest at the line, also keeps shape 'lorentzian' and its kappa (services/schematic/skrf/refine.py).
 */
export function windowOf(w) {
  const kept = { center: String(w.center ?? ''), span: String(w.span ?? ''), points: String(w.points ?? '') }
  if (w.shape !== 'lorentzian') return kept
  return { ...kept, shape: 'lorentzian', kappa: String(w.kappa ?? '') }
}

/**
 * The points of a Lorentzian-spaced window around a line, as refine.lorentzian_count.
 *
 * @param {number} spanHz The window width (Hz).
 * @param {number} kappaHz The line's linewidth (Hz).
 * @param {number} stepHz The spacing at the line (Hz).
 * @returns {number} The point count.
 */
export const lorentzianCount = (spanHz, kappaHz, stepHz) => Math.ceil((2 * Math.atan(spanHz / kappaHz) * kappaHz) / 2 / stepHz) + 1

/**
 * A refinement window around a frequency of a result.
 *
 * Around a resolved resonance it spans `width` linewidths (the kappa from the solve), Lorentzian-spaced and `stepHz`
 * apart at the line. Around an unresolved resonance it spans 4 of the result's spacings there, and with no resonance
 * near, 50 spacings, both evenly with WINDOW_POINTS points.
 *
 * @param {object} res The solve result, with `freq_ghz` and `resonances`.
 * @param {number} ghz The frequency picked (GHz).
 * @param {object} [options]
 * @param {number|null} [options.stepHz=null] The spacing at the line (Hz).
 * @param {number} [options.width=20] The span in linewidths.
 * @returns {object} The window as kept (see `windowOf`), plus `kappaFound` (MHz) when it is a resonance's.
 */
export function windowAt(res, ghz, { stepHz = null, width = 20 } = {}) {
  const freqs = res?.freq_ghz ?? []
  let k = 0
  while (k < freqs.length - 1 && freqs[k + 1] < ghz) k++
  let spacing = FALLBACK_SPACING_GHZ
  if (freqs.length > 1) spacing = Math.abs(freqs[Math.min(k + 1, freqs.length - 1)] - freqs[k]) || Math.abs(freqs[1] - freqs[0])
  const near = (res?.resonances ?? [])
    .filter((r) => Math.abs(r.f_ghz - ghz) <= Math.max(5 * r.kappa_mhz / 1000, 2 * spacing))
    .sort((a, b) => Math.abs(a.f_ghz - ghz) - Math.abs(b.f_ghz - ghz))[0]
  const center = near ? (near.dip_ghz ?? near.f_ghz) : ghz
  const isResolved = near?.resolved
  let spanMhz = 50 * spacing * 1000
  if (near) spanMhz = isResolved ? width * near.kappa_mhz : 4 * spacing * 1000
  const significant = (v, digits) => String(Number(v.toPrecision(digits)))
  const found = near ? { kappaFound: near.kappa_mhz } : {}
  if (!isResolved) return { center: significant(center, 12), span: significant(spanMhz, 6), points: WINDOW_POINTS, ...found }
  const points = stepHz > 0 ? String(lorentzianCount(spanMhz * 1e6, near.kappa_mhz * 1e6, stepHz)) : WINDOW_POINTS
  return {
    center: significant(center, 12),
    span: significant(spanMhz, 6),
    points,
    shape: 'lorentzian',
    kappa: significant(near.kappa_mhz, 9),
    ...found,
  }
}

/**
 * The sweep's other numbers, worked out from the fields.
 *
 * A sweep set by points gives its spacing. A sweep set by spacing gives its number of points and where the last one
 * is.
 *
 * @param {object} sweep The sweep settings.
 * @returns {{points: number|null, step: number|null, last: number|null}} Point count, spacing (MHz) and last
 *   frequency (GHz). Nulls when the fields do not read as numbers.
 */
export function sweepDerived(sweep) {
  const num = (v) => (String(v ?? '').trim() === '' ? NaN : Number(v))
  const [start, stop] = [num(sweep.start), num(sweep.stop)]
  if (sweep.by === 'step') {
    const stepGhz = num(sweep.step) / 1000
    if (!(stepGhz > 0) || !(stop >= start)) return { points: null, step: null, last: null }
    const count = Math.floor((stop - start) / stepGhz + 1e-9) + 1
    return { points: count, step: stepGhz * 1000, last: start + (count - 1) * stepGhz }
  }
  const count = num(sweep.points)
  if (!(Number.isInteger(count) && count >= 2) || !(stop > start)) return { points: count, step: null, last: stop }
  return { points: count, step: ((stop - start) / (count - 1)) * 1000, last: stop }
}

/** A new, empty scikit-rf document called `name`. */
export function emptyDoc(name = 'schematic') {
  return { engine: ENGINE, name, substrate: { ...DEFAULT_SUBSTRATE }, sweep: { ...DEFAULT_SWEEP }, components: [], wires: [] }
}

/**
 * A document read from storage or a file, with anything missing filled in so the page never meets a bad shape.
 *
 * A section this engine does not have, such as another engine's harmonic-balance setup, is dropped.
 *
 * @param {object} raw The stored document.
 * @returns {object} A complete document.
 */
export function normalizeDoc(raw) {
  const base = emptyDoc(docName(raw))
  if (!raw || typeof raw !== 'object') return base
  let windows = []
  if (Array.isArray(raw.sweep?.windows)) windows = raw.sweep.windows.filter((w) => w && typeof w === 'object').map(windowOf)
  return {
    ...base,
    substrate: { ...base.substrate, ...(raw.substrate || {}) },
    sweep: { ...base.sweep, ...(raw.sweep || {}), windows },
    ...normalizeSheet(raw),
  }
}

/** Whether this engine can open `raw`. A JosephsonCircuits document is not; one with no engine field is, too. */
export const isOwnDoc = (raw) => Boolean(raw) && typeof raw === 'object' && (raw.engine === undefined || raw.engine === ENGINE)
