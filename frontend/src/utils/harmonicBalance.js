// Harmonic-balance helpers for the Schematic tab's JosephsonCircuits.jl engine.
//
// Covers the setup stored in the document, what a mixing mode is called, the gain figures worth reading off a result,
// and the pump current a power corresponds to.
//
// A result is { freq_ghz, ports, s_re, s_im, modes, conversion: [{ mode, s_re, s_im }], pumps, ... }. s_*[i][j][k] is
// output port i from input port j at the k-th signal frequency, with 0-based ports as everywhere on this page.
import { toDb } from './sparams.js'

export const MAX_PUMPS = 2

export const DEFAULT_PUMP = { freq: '4.75001', port: '1', power: '-100' }
export const DEFAULT_HB = {
  signal: { start: '4.5', stop: '5', points: '101' },
  pumps: [{ ...DEFAULT_PUMP }],
  dc: { port: '1', current: '0' },
  npump: '12',
  nmod: '6',
  mixing: 'four',
}

export const MIXING = [
  { value: 'four', label: 'Four-wave mixing (Kerr: JPA, TWPA)' },
  { value: 'both', label: 'Three- and four-wave mixing, with DC (SNAIL, DC-biased)' },
]

/**
 * The stored setup with anything missing filled from the defaults, for a document missing fields.
 *
 * @param {object} raw The stored `hb` setup.
 * @returns {object} A complete setup, with at most MAX_PUMPS pumps.
 */
export function normalizeHb(raw) {
  const stored = raw && typeof raw === 'object' ? raw : {}
  let pumps = DEFAULT_HB.pumps.map((pump) => ({ ...pump }))
  if (Array.isArray(stored.pumps)) pumps = stored.pumps.slice(0, MAX_PUMPS).map((pump) => ({ ...DEFAULT_PUMP, ...pump }))
  return {
    ...DEFAULT_HB,
    ...stored,
    signal: { ...DEFAULT_HB.signal, ...(stored.signal || {}) },
    dc: { ...DEFAULT_HB.dc, ...(stored.dc || {}) },
    pumps,
  }
}

/**
 * The Norton current of a pump of a given available power, from P = I^2 z0 / 8.
 *
 * @param {number|string} dbm The available pump power (dBm). A blank field is not 0 dBm.
 * @param {number} [z0=50] The port impedance (ohm).
 * @returns {number|null} The peak current (uA), or null when an input is not usable.
 */
export function pumpCurrentUa(dbm, z0 = 50) {
  const powerDbm = String(dbm).trim() === '' ? NaN : Number(dbm)
  if (!Number.isFinite(powerDbm) || !(z0 > 0)) return null
  return Math.sqrt((8 * 1e-3 * 10 ** (powerDbm / 10)) / z0) * 1e6
}

/**
 * The name of a mixing mode.
 *
 * @param {number[]} mode The mode index tuple, one entry per pump.
 * @returns {string} E.g. "signal", "idler (ωs − 2ωp)" or "(ωs + ωp1 − 3ωp2)".
 */
export function modeLabel(mode) {
  if (!mode.some((k) => k !== 0)) return 'signal'
  const pumpNames = mode.length === 1 ? ['ωp'] : mode.map((_, i) => `ωp${i + 1}`)
  const term = (k, i) => {
    if (k === 0) return ''
    const sign = k < 0 ? '−' : '+'
    const multiple = Math.abs(k) === 1 ? '' : Math.abs(k)
    return ` ${sign} ${multiple}${pumpNames[i]}`
  }
  const terms = mode.map(term).join('')
  const idler = mode.length === 1 && mode[0] === -2 ? 'idler ' : ''
  return `${idler}(ωs${terms})`
}

/**
 * A result view of one output mode, shaped like the signal result so the trace helpers work on it.
 *
 * @param {object} res The harmonic-balance result.
 * @param {string} modeKey 'signal', or a mode's JSON as from `modeOptions`.
 * @returns {object} The result with that mode's S-parameters, or `res` itself when the mode is not found.
 */
export function modeResult(res, modeKey) {
  if (modeKey === 'signal') return res
  const conversion = res.conversion.find((m) => JSON.stringify(m.mode) === modeKey)
  return conversion ? { ...res, s_re: conversion.s_re, s_im: conversion.s_im } : res
}

/** The output modes of a result as { key, label } options, signal first. */
export function modeOptions(res) {
  return [
    { key: 'signal', label: 'Signal (ωs)' },
    ...res.conversion.map((c) => ({ key: JSON.stringify(c.mode), label: modeLabel(c.mode) })),
  ]
}

/**
 * The largest signal gain over every port pair, reflection or transmission.
 *
 * @param {object} res The harmonic-balance result.
 * @returns {object|null} { pair, db, freq_ghz, bandwidth_ghz, atEdge }: the port pair [i, j], the peak gain (dB) and
 *   its frequency (GHz), the width of the band around it that stays within 3 dB of the peak (GHz, null for a single
 *   point), and whether that band reaches the end of the sweep. Null when nothing exceeds 0 dB.
 */
export function peakGain(res) {
  const portCount = res.ports.length
  let best = null
  for (let i = 0; i < portCount; i++) {
    for (let j = 0; j < portCount; j++) {
      const mags = res.freq_ghz.map((_, k) => Math.hypot(res.s_re[i][j][k] ?? 0, res.s_im[i][j][k] ?? 0))
      const k = mags.reduce((argmax, v, index) => (v > mags[argmax] ? index : argmax), 0)
      const db = toDb(mags[k])
      if (!best || db > best.db) best = { i, j, k, db, mags }
    }
  }
  if (!best || best.db <= 1e-6) return null

  // 3 dB down in power is 1 / sqrt(2) in magnitude.
  const floor = best.mags[best.k] / Math.SQRT2
  let lo = best.k
  let hi = best.k
  while (lo > 0 && best.mags[lo - 1] >= floor) lo--
  while (hi < best.mags.length - 1 && best.mags[hi + 1] >= floor) hi++
  const freqs = res.freq_ghz
  const bandwidth = hi > lo ? freqs[hi] - freqs[lo] : null
  return {
    pair: [best.i, best.j],
    db: best.db,
    freq_ghz: freqs[best.k],
    bandwidth_ghz: bandwidth,
    atEdge: lo === 0 || hi === freqs.length - 1,
  }
}

/**
 * One S-parameter at every power of a pump sweep, for plotting against power.
 *
 * @param {object} sweep The sweep result, with `power_dbm`, `s_re` and `s_im`.
 * @param {number} i The output port (0-based).
 * @param {number} j The input port (0-based).
 * @returns {number[]} |S_ij| in dB at each power.
 */
export function sweepGainDb(sweep, i, j) {
  return sweep.power_dbm.map((_, p) => toDb(Math.hypot(sweep.s_re[i][j][p], sweep.s_im[i][j][p])))
}
