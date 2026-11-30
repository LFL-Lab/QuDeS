// The 2D cross-sections Modules > Meander resonator (From the design) solved: how one cut is drawn across the line, with
// x in um across it, and how the picked cut is lit up on the layout (backend/services/meander_design: xsec.view).

/**
 * The picked cut's lines, lit up on the layout as a DesignViewer overlay.
 *
 * Each line becomes a ring there and back, which draws as a stroke.
 *
 * @param {object|null} cut The cut, with `lines` of [x0, y0, x1, y1] in design units.
 * @returns {object[]|null} One overlay with tone 'main', or null without lines.
 */
export function pickedCutOverlay(cut) {
  const lines = cut?.lines ?? []
  if (!lines.length) return null
  return [{ polygons: lines.map((l) => [[[l[0], l[1]], [l[2], l[3]], [l[0], l[1]]]]), tone: 'main' }]
}

/**
 * The x range a cut is drawn over.
 *
 * @param {object} view The cut view, with `metal` and `traces` in um.
 * @param {boolean} [whole=false] Show all its metal instead of the traces and gaps.
 * @returns {number[]} [lo, hi] (um): the traces and gaps with one CPW width more on each side, or all the metal.
 *   [0, 1] without metal.
 */
export function cutWindow(view, whole = false) {
  const metal = view?.metal ?? []
  if (!metal.length) return [0, 1]
  if (whole) return [Math.min(...metal.map((m) => m.x0_um)), Math.max(...metal.map((m) => m.x1_um))]
  const traces = view.traces ?? []
  const pad = Math.max(...traces.map((t) => t.w_um + 2 * t.g_um))
  const lo = Math.min(...traces.map((t) => t.x_um - t.w_um / 2 - t.g_um)) - pad
  const hi = Math.max(...traces.map((t) => t.x_um + t.w_um / 2 + t.g_um)) + pad
  return [lo, hi]
}

/**
 * A round length for a scale bar, about a fifth of the span.
 *
 * @param {number} span The width shown (um).
 * @returns {number} The largest 1, 2, 5 or 10 times a power of ten not above span / 5 (um).
 */
export function scaleBar(span) {
  const target = span / 5
  const pow = 10 ** Math.floor(Math.log10(target))
  return [1, 2, 5, 10].map((k) => k * pow).filter((v) => v <= target).at(-1) ?? pow
}
