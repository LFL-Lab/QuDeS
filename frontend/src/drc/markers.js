/**
 * Returns the box to zoom to for a DRC violation.
 *
 * The marker's own box is grown to at least `min`, so that a marker far smaller than anything else is still shown
 * with its surroundings, and then padded by `pad` times its size.
 *
 * @param {{bbox: number[]}} marker The violation, with bbox [x0, y0, x1, y1] in the page's length unit.
 * @param {number} [min] The smallest box side, in the page's length unit.
 * @param {number} [pad] The zoom-out factor.
 * @returns {number[]} The box [x0, y0, x1, y1].
 */
export function markerBox(marker, min = 10, pad = 3) {
  const [x0, y0, x1, y1] = marker.bbox
  const centerX = (x0 + x1) / 2
  const centerY = (y0 + y1) / 2
  const half = Math.max((x1 - x0) / 2, (y1 - y0) / 2, min / 2) * pad
  return [centerX - half, centerY - half, centerX + half, centerY + half]
}
