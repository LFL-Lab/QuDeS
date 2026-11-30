// Measuring on the Design canvases: two points give a distance, its horizontal and vertical parts, and its angle.
//
// Pure helpers shared by the layout canvas (mm) and the component builder (um, passed in as mm / 1000 for display).

// Distances below this count as zero length, which has no angle.
const MIN_LENGTH = 1e-12

/**
 * The distance and its parts between two points.
 *
 * @param {number[]} a The first point [x, y].
 * @param {number[]} b The second point [x, y].
 * @returns {{dx: number, dy: number, dist: number, angle: number}} In the units given. The angle is in degrees,
 *   counter-clockwise from +x, and 0 for coincident points.
 */
export function measure(a, b) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const angle = dist0(dx, dy) ? (Math.atan2(dy, dx) * 180) / Math.PI : 0
  return { dx, dy, dist: Math.hypot(dx, dy), angle }
}

// Whether a vector has a length at all.
const dist0 = (dx, dy) => Math.hypot(dx, dy) > MIN_LENGTH

/**
 * A length given in mm, as text.
 *
 * @param {number} mm The length (mm).
 * @returns {string} um below 1 mm ("123.4 µm", three decimals under 10 um), else mm ("1.2346 mm").
 */
export function formatLength(mm) {
  const magnitude = Math.abs(mm)
  if (magnitude === 0) return '0 µm'
  if (magnitude < 1) return `${trim(mm * 1000, magnitude * 1000 < 10 ? 3 : 1)} µm`
  return `${trim(mm, 4)} mm`
}

const trim = (v, digits) => String(Number(v.toFixed(digits)))

/** An angle as text, normalized to 0-360 degrees, e.g. "35.2°". */
export function formatAngle(deg) {
  return `${trim(((deg % 360) + 360) % 360, 2)}°`
}

/** Point b moved so a to b is horizontal or vertical, whichever is nearer (Shift while clicking). */
export function constrainAxis(a, b) {
  return Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]) ? [b[0], a[1]] : [a[0], b[1]]
}

/**
 * The nearest candidate within `tol` of a point.
 *
 * @param {number[]} p The point [x, y].
 * @param {{at: number[]}[]} candidates Objects with a position `at`.
 * @param {number} tol The largest distance.
 * @returns {object|null} The candidate, or null. On a tie the later candidate wins.
 */
export function nearestCandidate(p, candidates, tol) {
  let best = null
  let bestDistance = tol
  for (const candidate of candidates) {
    const distance = Math.hypot(candidate.at[0] - p[0], candidate.at[1] - p[1])
    if (distance <= bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }
  return best
}

/**
 * One line of text for a measurement, e.g. "1.2346 mm   Δx 1 mm   Δy 723.4 µm   ∠35.2°".
 *
 * @param {number[]} a The first point.
 * @param {number[]} b The second point.
 * @param {number} [toMm=1] Factor from the points' units to mm.
 * @returns {string} The description.
 */
export function describe(a, b, toMm = 1) {
  const m = measure(a, b)
  return `${formatLength(m.dist * toMm)}   Δx ${formatLength(m.dx * toMm)}   Δy ${formatLength(m.dy * toMm)}   ∠${formatAngle(m.angle)}`
}
