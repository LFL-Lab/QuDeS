// Fillets, chamfers, circles and circle bridges of the Component Builder.
//
// This is the same algorithm, step for step, as backend/services/sketch/corners.py, whose source the generated Metal
// class embeds. The preview here is therefore the geometry the generated class draws. Keep the arithmetic in the same
// order as the Python so the two agree bit for bit.
//
// A fillet of radius r at a corner with interior angle theta touches both edges at distance t = r / tan(theta / 2) from
// the corner. Neighboring corners share the edge between them, so t (and with it r) is reduced when both do not fit.
// Collinear corners are left alone, and the ends of a polyline are never rounded.

const MIN_EDGE = 1e-12 // um: an edge this short has no direction
const STRAIGHT_ANGLE_TOL = 1e-9 // rad: a corner this close to 0 or pi is not rounded
const ARC_STEP_TOL = 1e-9 // keeps a sweep of exactly a quarter turn at `res` steps

/**
 * Describe how corner i is cut.
 *
 * @returns {Array | null} [ax, ay, bx, by, theta, t, isFillet] with unit vectors to the previous and next corner, the
 *   interior angle (rad) and the tangent distance t (um); null when the corner is left as it is.
 */
function cornerCut(points, fillets, chamfers, closed, i) {
  const n = points.length
  const [x, y] = points[i]
  if ((!closed && (i === 0 || i === n - 1)) || n < 3) return null
  const [px, py] = points[(i - 1 + n) % n]
  const [qx, qy] = points[(i + 1) % n]
  let ax = px - x
  let ay = py - y
  let bx = qx - x
  let by = qy - y
  const la = Math.hypot(ax, ay)
  const lb = Math.hypot(bx, by)
  if (la < MIN_EDGE || lb < MIN_EDGE) return null
  ax /= la
  ay /= la
  bx /= lb
  by /= lb
  const theta = Math.acos(Math.max(-1, Math.min(1, ax * bx + ay * by)))
  const r = Math.max(fillets[i], 0)
  const d = Math.max(chamfers[i], 0)
  if (theta < STRAIGHT_ANGLE_TOL || theta > Math.PI - STRAIGHT_ANGLE_TOL || (r <= 0 && d <= 0)) return null
  const t = r > 0 ? r / Math.tan(theta / 2) : d
  return [ax, ay, bx, by, theta, t, r > 0]
}

/** Scale factors that shrink each corner's tangent distance so neighboring cuts fit on their shared edge. */
function edgeScales(points, cuts, closed) {
  const n = points.length
  const scale = new Array(n).fill(1)
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    if (j === 0 && !closed) continue
    const length = Math.hypot(points[j][0] - points[i][0], points[j][1] - points[i][1])
    if (cuts[i] === null || cuts[j] === null) {
      // A corner next to an end, or next to an uncut corner, may use up to the whole edge.
      for (const k of [i, j]) {
        if (cuts[k] !== null && cuts[k][5] > length && length > 0) scale[k] = Math.min(scale[k], length / cuts[k][5])
      }
      continue
    }
    const total = cuts[i][5] + cuts[j][5]
    if (total > length && length > 0) {
      const f = length / total
      scale[i] = Math.min(scale[i], f)
      scale[j] = Math.min(scale[j], f)
    }
  }
  return scale
}

/** Append the fillet arc of corner (x, y) to `out`, from its tangent point p1 to p2. */
function pushFilletArc(out, x, y, cut, t, p1, p2, res) {
  const [ax, ay, bx, by, theta] = cut
  const r = t * Math.tan(theta / 2)
  const mx = ax + bx
  const my = ay + by
  const ml = Math.hypot(mx, my)
  const cx = x + (mx / ml) * (r / Math.sin(theta / 2))
  const cy = y + (my / ml) * (r / Math.sin(theta / 2))
  const a1 = Math.atan2(p1[1] - cy, p1[0] - cx)
  const a2 = Math.atan2(p2[1] - cy, p2[0] - cx)
  const delta = arcSweep(a1, a2)
  const steps = Math.max(1, Math.ceil((Math.abs(delta) / (Math.PI / 2)) * res - ARC_STEP_TOL))
  for (let k = 0; k <= steps; k++) {
    const a = a1 + (delta * k) / steps
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
  }
}

/**
 * Round the corners of an outline with fillets and chamfers.
 *
 * @param {number[][]} points The corners, [[x, y], ...] in um.
 * @param {number[]} fillets The fillet radius at each corner (um); 0 or less for none.
 * @param {number[]} chamfers The chamfer distance at each corner (um), used where there is no fillet.
 * @param {boolean} [closed] Whether the outline is a polygon; a polyline's two ends are never rounded.
 * @param {number} [res] Arc points per quarter turn.
 * @returns {number[][]} The rounded outline as [[x, y], ...].
 */
export function roundCorners(points, fillets, chamfers, closed = true, res = 8) {
  const n = points.length
  const cuts = []
  for (let i = 0; i < n; i++) cuts.push(cornerCut(points, fillets, chamfers, closed, i))
  const scale = edgeScales(points, cuts, closed)
  const out = []
  for (let i = 0; i < n; i++) {
    const [x, y] = points[i]
    const cut = cuts[i]
    if (cut === null) {
      out.push([x, y])
      continue
    }
    const [ax, ay, bx, by, , t0, isFillet] = cut
    const t = t0 * scale[i]
    const p1 = [x + ax * t, y + ay * t]
    const p2 = [x + bx * t, y + by * t]
    if (isFillet) pushFilletArc(out, x, y, cut, t, p1, p2, res)
    else out.push(p1, p2)
  }
  return out
}

/**
 * The shorter turn from one angle to another, as Python's ((a2 - a1 + pi) % 2pi) - pi.
 *
 * @param {number} a1 The start angle (rad).
 * @param {number} a2 The end angle (rad).
 * @returns {number} The signed turn in [-pi, pi) (rad).
 */
export function arcSweep(a1, a2) {
  // Python's % takes the sign of the divisor; JavaScript's takes the sign of the dividend.
  return ((((a2 - a1 + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI
}

/**
 * Points evenly spaced around a circle, counterclockwise from angle 0.
 *
 * @param {number} cx The center's x (um).
 * @param {number} cy The center's y (um).
 * @param {number} r The radius (um).
 * @param {number} [segments] The number of points.
 * @returns {number[][]} The points as [[x, y], ...].
 */
export function circlePoints(cx, cy, r, segments = 64) {
  const pts = []
  for (let k = 0; k < segments; k++) {
    pts.push([cx + r * Math.cos((2 * Math.PI * k) / segments), cy + r * Math.sin((2 * Math.PI * k) / segments)])
  }
  return pts
}

/** The shorter arc of the circle (cx, cy, r) from p1 to p2, both ends included. */
function arcPoints(cx, cy, r, p1, p2, res = 8) {
  const a1 = Math.atan2(p1[1] - cy, p1[0] - cx)
  const a2 = Math.atan2(p2[1] - cy, p2[0] - cx)
  const delta = arcSweep(a1, a2)
  const steps = Math.max(2, Math.ceil((Math.abs(delta) / (Math.PI / 2)) * res - ARC_STEP_TOL))
  const out = []
  for (let k = 0; k <= steps; k++) {
    out.push([cx + r * Math.cos(a1 + (delta * k) / steps), cy + r * Math.sin(a1 + (delta * k) / steps)])
  }
  return out
}

/**
 * The upper side of a straight bridge: the outer common tangent, in the frame with circle a at the origin and b at
 * (d, 0).
 */
function straightCurve(d, ar, br) {
  const c = (ar - br) / d
  const s = Math.sqrt(Math.max(0, 1 - c * c))
  return [[ar * c, ar * s], [d + br * c, br * s]]
}

/** The upper side of an arc bridge: an arc of `radius` tangent to both circles, in the same frame as straightCurve. */
function arcCurve(d, ar, br, radius, convex, res) {
  if (radius <= 0) throw new Error('The arc radius must be positive')
  // Distances from the arc's center to the two circle centers.
  let ra
  let rb
  if (convex) {
    ra = radius - ar
    rb = radius - br
    if (ra <= 1e-9 || rb <= 1e-9) throw new Error('A convex arc needs a radius larger than both circles')
  } else {
    ra = radius + ar
    rb = radius + br
  }
  const x = (d * d + ra * ra - rb * rb) / (2 * d)
  const y2 = ra * ra - x * x
  if (y2 < 0) {
    throw new Error(convex ? 'The arc radius is too small to enclose both circles' : 'The arc radius is too small to reach both circles')
  }
  const y = Math.sqrt(y2)
  let f
  let ta
  let tb
  if (convex) {
    f = [x, -y]
    ta = [f[0] + ((0 - f[0]) * radius) / ra, f[1] + ((0 - f[1]) * radius) / ra]
    tb = [f[0] + ((d - f[0]) * radius) / rb, f[1] + ((0 - f[1]) * radius) / rb]
  } else {
    f = [x, y]
    ta = [(x * ar) / ra, (y * ar) / ra]
    tb = [d + ((x - d) * br) / rb, (y * br) / rb]
  }
  return arcPoints(f[0], f[1], radius, ta, tb, res)
}

/** The upper side of a spline bridge: a cubic Bezier curve, in the same frame as straightCurve. */
function splineCurve(d, ar, br, angleA, angleB, tension, res) {
  if (!(angleA > 0 && angleA < 180 && angleB > 0 && angleB < 180)) {
    throw new Error('A spline leaves a circle at an angle between 0 and 180 degrees')
  }
  if (tension <= 0) throw new Error('The spline tension must be positive')
  const qa = (angleA * Math.PI) / 180
  const qb = (angleB * Math.PI) / 180
  const pa = [ar * Math.cos(qa), ar * Math.sin(qa)]
  const pb = [d - br * Math.cos(qb), br * Math.sin(qb)]
  const h = (tension * Math.hypot(pb[0] - pa[0], pb[1] - pa[1])) / 3
  const c1 = [pa[0] + Math.sin(qa) * h, pa[1] - Math.cos(qa) * h]
  const c2 = [pb[0] - Math.sin(qb) * h, pb[1] - Math.cos(qb) * h]
  const n = Math.max(8, res * 4)
  const curve = []
  for (let k = 0; k <= n; k++) {
    const t = k / n
    const w0 = (1 - t) ** 3
    const w1 = 3 * (1 - t) ** 2 * t
    const w2 = 3 * (1 - t) * t * t
    const w3 = t ** 3
    curve.push([w0 * pa[0] + w1 * c1[0] + w2 * c2[0] + w3 * pb[0], w0 * pa[1] + w1 * c1[1] + w2 * c2[1] + w3 * pb[1]])
  }
  return curve
}

/**
 * Join two circles by two curves, each tangent to both circles, as one polygon.
 *
 * This is `_bridge_points` in backend/services/sketch/corners.py. The polygon's two ends run inside the circles.
 *
 * @param {number[]} a The first circle, [x, y, r] in um.
 * @param {number[]} b The second circle, [x, y, r] in um.
 * @param {object} [options]
 * @param {string} [options.style] 'straight' (the outer common tangents), 'arc' (a circular arc tangent to both) or
 *   'spline' (a cubic curve).
 * @param {number} [options.radius] The arc's radius (um).
 * @param {boolean} [options.convex] Whether the arc bulges out (encloses both circles) rather than curving in.
 * @param {number} [options.angleA] The angle (degrees from the line of centers) at which the spline leaves circle a.
 * @param {number} [options.angleB] The same at circle b.
 * @param {number} [options.tension] Scales the spline's handles.
 * @param {number} [options.res] Arc points per quarter turn.
 * @returns {number[][]} The polygon as [[x, y], ...].
 * @throws {Error} Saying why, when the circles cannot be joined that way.
 */
export function bridgePoints(a, b, { style = 'straight', radius = 50, convex = false, angleA = 60, angleB = 60, tension = 1, res = 8 } = {}) {
  const [ax, ay, ar] = a
  const [bx, by, br] = b
  const d = Math.hypot(bx - ax, by - ay)
  if (d < 1e-9) throw new Error('The two circles have the same center')
  if (d <= Math.abs(ar - br) + 1e-9) throw new Error('One circle lies inside the other, so there is no tangent between them')
  const ux = (bx - ax) / d
  const uy = (by - ay) / d
  let curve
  if (style === 'straight') curve = straightCurve(d, ar, br)
  else if (style === 'arc') curve = arcCurve(d, ar, br, radius, convex, res)
  else if (style === 'spline') curve = splineCurve(d, ar, br, angleA, angleB, tension, res)
  else throw new Error('The connection style must be straight, arc or spline')
  if (Math.min(...curve.map((p) => p[1])) <= 1e-9) {
    throw new Error('The two sides of the connection would cross: use a larger arc radius or a smaller spline angle / tension')
  }
  // Rotate the frame back onto the line of centers; side -1 mirrors the upper curve into the lower one.
  const place = (p, side) => [ax + ux * p[0] - uy * side * p[1], ay + uy * p[0] + ux * side * p[1]]
  return [...curve.map((p) => place(p, 1)), ...[...curve].reverse().map((p) => place(p, -1))]
}
