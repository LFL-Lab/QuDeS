// Small plane-geometry helpers shared by the canvases (Component Builder, GDS 4 Fab, Design tab). Points are [x, y].

/**
 * The distance from a point to a segment, or to its first end when the segment has no length.
 *
 * @param {number[]} p The point.
 * @param {number[]} a The segment's first end.
 * @param {number[]} b The segment's second end.
 * @returns {number} The distance.
 */
export function distToSegment(p, a, b) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2))
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))
}

/**
 * Whether a point is inside a ring, by even-odd ray casting.
 *
 * @param {number[]} p The point.
 * @param {number[][]} poly The ring. It may or may not repeat its first point.
 * @returns {boolean} True when inside.
 */
export function pointInPolygon(p, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

/**
 * A "nice" grid step that keeps the lines at least `minPx` apart.
 *
 * @param {number} scale Pixels per world unit.
 * @param {number} [minPx=14] The least line spacing (px).
 * @returns {number} A step of 1, 2 or 5 x 10^n world units.
 */
export function niceStep(scale, minPx = 14) {
  const raw = minPx / scale
  const pow = 10 ** Math.floor(Math.log10(raw))
  for (const m of [1, 2, 5, 10]) {
    if (m * pow >= raw) return m * pow
  }
  return 10 * pow
}
