// The design's GDS grid, mirroring backend/services/gds_grid.py.
//
// A design is written on one database unit (1 nm by default, or the finer unit of a GDS file it was imported from), or
// with a two-step snap: every coordinate goes to a coarse grid first, then to a fine one, and the fine step is the GDS
// database unit. The document keeps it as `gds_grid_um`, a list of one or two steps in micrometers, coarsest first,
// and only when it is not the default [0.001].

export const DEFAULT_UNIT_UM = 0.001
export const TWO_STEP_DEFAULT_UM = [0.005, 0.001]
export const MAX_STEPS = 2
// How far a ratio of two steps may be from a whole number and still count as one (0.005 / 0.001 in floating point).
const RATIO_TOL = 1e-6

/**
 * Why a grid is not valid, or null when it is.
 *
 * @param {number[]} steps The steps (um), coarsest first.
 * @returns {string|null} The message, worded as the backend's.
 */
export function gridError(steps) {
  if (!Array.isArray(steps) || !steps.length) return null
  if (steps.length > MAX_STEPS) return `The GDS grid has at most ${MAX_STEPS} steps (a coarse and a fine one)`
  for (const raw of steps) {
    const step = typeof raw === 'string' && raw.trim() === '' ? NaN : Number(raw)
    if (!Number.isFinite(step)) return `A GDS grid step must be a number (um), got ${JSON.stringify(raw)}`
    if (step <= 0) return `A GDS grid step must be above 0 um, got ${raw}`
  }
  if (steps.length === 2) {
    const [coarse, fine] = steps.map(Number)
    const ratio = coarse / fine
    if (ratio < 2 - RATIO_TOL || Math.abs(ratio - Math.round(ratio)) > RATIO_TOL * ratio) {
      return `The coarse GDS grid (${coarse} um) must be a whole multiple of the fine one (${fine} um), larger than it`
    }
  }
  return null
}

/** The grid steps (um, coarsest first) of a document: its own, else one 1 nm unit. */
export function gridSteps(doc) {
  const steps = doc?.gds_grid_um
  return Array.isArray(steps) && steps.length && !gridError(steps) ? steps.map(Number) : [DEFAULT_UNIT_UM]
}

/** The GDS database unit of a document (um): its finest step. */
export const gridUnitUm = (doc) => gridSteps(doc).at(-1)

/** A step in nanometers as text: 0.005 -> "5", 0.0005 -> "0.5". */
export const nm = (um) => String(Math.round(Number(um) * 1e7) / 1e4)

/** The grid in words: "1 nm", or "5 nm, then 1 nm". */
export const gridLabel = (steps) => steps.map((s) => `${nm(s)} nm`).join(', then ')

/**
 * Sets the GDS grid of a document.
 *
 * @param {object} doc The document.
 * @param {number[]|null} steps One unit or a coarse and a fine step (um). Null, or the default single 1 nm, removes
 *   the key.
 * @returns {object} The new document.
 * @throws {Error} When the grid is not valid (see gridError).
 */
export function setGdsGrid(doc, steps) {
  const { gds_grid_um: _old, ...rest } = doc
  if (!steps?.length) return rest
  const problem = gridError(steps)
  if (problem) throw new Error(problem)
  const values = steps.map(Number)
  if (values.length === 1 && Math.abs(values[0] - DEFAULT_UNIT_UM) < 1e-12) return rest
  return { ...rest, gds_grid_um: values }
}
