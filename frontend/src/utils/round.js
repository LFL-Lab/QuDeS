// Rounding for lengths in the Design tab's document, which are in mm.

import { DEFAULT_UNIT_UM } from './gdsGrid.js'

/** A position worked out in the document, stored to a tenth of a um (1e-4 mm). */
export const round4 = (v) => Math.round(v * 1e4) / 1e4

/**
 * A position a length was set to (Smart or Cross measure, a moved selection), kept to the design's GDS unit.
 *
 * The unit is 1 nm (1e-6 mm) unless the design's grid is finer (utils/gdsGrid.js `gridUnitUm`), as an imported
 * half-nanometer file's is. The fine step means a length set to 0 is 0, not what a tenth of a um leaves over. NaN and
 * -0 become 0.
 *
 * @param {number} v The length (mm).
 * @param {number} [unitUm=DEFAULT_UNIT_UM] The design's GDS unit (um).
 * @returns {number} The length on that unit (mm).
 */
export const roundNm = (v, unitUm = DEFAULT_UNIT_UM) => {
  const perMm = 1000 / unitUm
  const rounded = Math.round(v * perMm) / perMm
  if (!rounded) return 0
  return rounded
}
