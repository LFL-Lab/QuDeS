// Editing a route through waypoints (Qiskit Metal's "path" route).
//
// The route is the straight line from one pin to the other, bent through the connection's `anchors` ([[x, y], ...]
// in mm). The guide the user edits is the chain: first lead tip, waypoints, second lead tip. A route leaves a pin
// straight for its lead before it may turn. All of this is plain arithmetic on points in mm.
//
// A waypoint is [x, y] or [x, y, locked, fillet, angle, length], with trailing parts left out when they are not set:
//
//   locked  0 or 1
//   fillet  the radius of that corner (um) when it differs from the route's own
//   angle   the direction (degrees) the route has to pass the point in
//   length  how long (mm) the piece that ends at the waypoint has to be; the route gets a meander to make it that long
//
// The piece that ends at the second lead tip has no waypoint. Its length is the connection's `last_piece_length`.

import { round4 } from './round.js'

/** A waypoint with x and y rounded to 1e-4 mm, its other parts kept. */
export const roundPoint = (p) => [round4(p[0]), round4(p[1]), ...p.slice(2)]

/** Whether a waypoint is locked. */
export const isLocked = (p) => p?.[2] === 1

/** The radius (um) of this corner when it has its own, else null, meaning the route's fillet applies. */
export const filletOf = (p) => (Number.isFinite(p?.[3]) ? p[3] : null)

/** The direction (degrees) the route has to pass this waypoint in, else null. */
export const angleOf = (p) => (Number.isFinite(p?.[4]) ? p[4] : null)

/** How long (mm) the piece that ends at this waypoint has to be, else null. */
export const lengthOf = (p) => (Number.isFinite(p?.[5]) && p[5] > 0 ? p[5] : null)

/**
 * A waypoint in its shortest form: the lock, fillet, direction and length are written only when they are set.
 *
 * @param {number} x X (mm).
 * @param {number} y Y (mm).
 * @param {boolean} [locked=false] Whether it is locked.
 * @param {number|null} [fillet=null] Its own corner radius (um).
 * @param {number|null} [angle=null] The direction to pass it in (degrees).
 * @param {number|null} [length=null] The length of the piece ending at it (mm).
 * @returns {Array} The waypoint.
 */
export function makePoint(x, y, locked = false, fillet = null, angle = null, length = null) {
  const point = [x, y, locked ? 1 : 0, fillet ?? null, angle ?? null, length ?? null]
  while (point.length > 2 && (point[point.length - 1] === null || (point.length === 3 && point[2] === 0))) point.pop()
  return point
}

// Point p with the lock, fillet, angle and length of waypoint `like`.
const withFlags = (p, like) => makePoint(p[0], p[1], isLocked(like), filletOf(like), angleOf(like), lengthOf(like))

// The waypoint with some of its parts ({ locked, fillet, angle, length }) replaced.
const patched = (p, change) => {
  const parts = { locked: isLocked(p), fillet: filletOf(p), angle: angleOf(p), length: lengthOf(p), ...change }
  return makePoint(p[0], p[1], parts.locked, parts.fillet, parts.angle, parts.length)
}

/** The guide line: first lead tip, every waypoint in order, second lead tip. */
export const chainOf = (a, points, b) => [a, ...points, b]

/**
 * The middle of every straight piece of the guide, where the "break the line" handles go.
 *
 * @param {number[][]} chain The guide.
 * @returns {number[][]} Midpoint i lies on the piece between chain[i] and chain[i + 1].
 */
export function midpoints(chain) {
  return chain.slice(0, -1).map((p, i) => [(p[0] + chain[i + 1][0]) / 2, (p[1] + chain[i + 1][1]) / 2])
}

/** The waypoints with a new one at position `index`, between chain[index] and chain[index + 1]. */
export const insertAt = (points, index, p) => [...points.slice(0, index), roundPoint([p[0], p[1]]), ...points.slice(index)]

/** The waypoints with waypoint `index` moved to p. It keeps its lock, fillet, angle and length. */
export const moveAt = (points, index, p) => points.map((q, i) => (i === index ? withFlags(roundPoint([p[0], p[1]]), q) : q))

/** The waypoints without waypoint `index`. */
export const removeAt = (points, index) => points.filter((_, i) => i !== index)

/** With Shift: p kept on the horizontal or vertical line through `from`, whichever the pointer is nearer to. */
export function constrain(from, p) {
  return Math.abs(p[0] - from[0]) >= Math.abs(p[1] - from[1]) ? [p[0], from[1]] : [from[0], p[1]]
}

/**
 * The route's waypoints as stored in a connection, cleaned of malformed entries.
 *
 * @param {object} connection The connection.
 * @returns {Array[]} The waypoints. Empty for a straight route with nothing stored.
 */
export function anchorsOf(connection) {
  const anchors = connection?.params?.anchors
  if (!Array.isArray(anchors)) return []
  return anchors
    .filter((p) => Array.isArray(p) && p.length >= 2 && p.length <= 6 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .map((p) => {
      const fillet = Number.isFinite(p[3]) && p[3] >= 0 ? p[3] : null
      const angle = Number.isFinite(p[4]) ? p[4] : null
      const length = Number.isFinite(p[5]) && p[5] > 0 ? p[5] : null
      return makePoint(p[0], p[1], p[2] === 1, fillet, angle, length)
    })
}

// A piece this close (mm) to vertical or horizontal counts as one.
const AXIS_TOL = 1e-4

/**
 * The axis of a straight piece.
 *
 * @param {number[]} p One end.
 * @param {number[]} q The other end.
 * @returns {'v'|'h'|null} 'v' for vertical, 'h' for horizontal, null for slanted or zero length.
 */
export function pieceAxis(p, q) {
  const dx = Math.abs(q[0] - p[0])
  const dy = Math.abs(q[1] - p[1])
  if (dx < AXIS_TOL && dy >= AXIS_TOL) return 'v'
  if (dy < AXIS_TOL && dx >= AXIS_TOL) return 'h'
  return null
}

const same = (p, q) => Math.abs(p[0] - q[0]) < 1e-9 && Math.abs(p[1] - q[1]) < 1e-9

/**
 * Pushes a straight piece sideways.
 *
 * Vertical piece i (between chain[i] and chain[i + 1]) moves to the cursor's x, a horizontal one to the cursor's y.
 * What happens at each end depends on what is there:
 *
 * - A lead tip (an end of the guide): a new waypoint is added straight out of it, so the route runs out from the pin,
 *   along the moved piece and back. This extends it with CPW.
 * - A waypoint whose other piece is at a right angle, or slanted: the waypoint goes along with the piece.
 * - A waypoint whose other piece continues in the same direction: the waypoint stays and a new one is added, so the
 *   route gets a jog (a section across) instead of the continuing piece turning diagonal.
 *
 * @param {number[]} a The first lead tip.
 * @param {Array[]} points The waypoints.
 * @param {number[]} b The second lead tip.
 * @param {number} i The piece index.
 * @param {number[]} cursor The cursor [x, y] (mm).
 * @returns {Array[]|null} The new waypoints, or null when the piece is slanted.
 */
export function pushPiece(a, points, b, i, cursor) {
  const chain = chainOf(a, points, b)
  const p = chain[i]
  const q = chain[i + 1]
  const axis = pieceAxis(p, q)
  if (!axis) return null
  const shift = (point, like) => {
    const moved = roundPoint(axis === 'v' ? [cursor[0], point[1]] : [point[0], cursor[1]])
    return like ? withFlags(moved, like) : moved
  }
  const startsAtTip = i === 0
  const endsAtTip = i + 1 === chain.length - 1
  const keepStart = !startsAtTip && pieceAxis(chain[i - 1], p) === axis
  const keepEnd = !endsAtTip && pieceAxis(q, chain[i + 2]) === axis
  const pushed = []
  if (startsAtTip) pushed.push(shift(p))
  points.forEach((point, k) => {
    if (k === i - 1) {
      if (keepStart) pushed.push(point, shift(p))
      else pushed.push(shift(p, point))
    } else if (k === i) {
      if (keepEnd) pushed.push(shift(q), point)
      else pushed.push(shift(q, point))
    } else {
      pushed.push(point)
    }
  })
  if (endsAtTip) pushed.push(shift(q))
  return pushed
}

/**
 * Drags a waypoint without breaking the right angles around it.
 *
 * A waypoint between two pieces in line only slides along them, so the middle dot of a straight run moves up and down.
 * A corner takes the pieces on its sides along: a neighboring waypoint follows, or stays and gets a jog when its other
 * piece continues in line. A lead tip cannot move, so next to one the corner moves only along the piece that leaves
 * the tip.
 *
 * @param {number[]} a The first lead tip.
 * @param {Array[]} points The waypoints.
 * @param {number[]} b The second lead tip.
 * @param {number} i The waypoint index.
 * @param {number[]} cursor The cursor [x, y] (mm).
 * @param {object} [options]
 * @param {boolean} [options.free=false] Put the waypoint where the cursor is, letting pieces turn diagonal.
 * @returns {Array[]} The new waypoints.
 */
export function dragWaypoint(a, points, b, i, cursor, { free = false } = {}) {
  if (free) return moveAt(points, i, cursor)
  const chain = chainOf(a, points, b)
  const c = i + 1
  const [prev, cur, next] = [chain[c - 1], chain[c], chain[c + 1]]
  const prevAxis = pieceAxis(prev, cur)
  const nextAxis = pieceAxis(cur, next)
  // Slanted on both sides: there is nothing to keep square.
  if (!prevAxis && !nextAxis) return moveAt(points, i, cursor)
  let [x, y] = cursor
  // In line: slide along the run.
  if (prevAxis && prevAxis === nextAxis) return moveAt(points, i, prevAxis === 'v' ? [cur[0], y] : [x, cur[1]])
  const prevMovable = c - 1 > 0 && !isLocked(points[i - 1])
  const nextMovable = c + 1 < chain.length - 1 && !isLocked(points[i + 1])
  // A vertical piece shares x with its other end and a horizontal one shares y. If that end cannot move, neither can
  // this coordinate.
  if (prevAxis && !prevMovable) [x, y] = prevAxis === 'v' ? [prev[0], y] : [x, prev[1]]
  if (nextAxis && !nextMovable) [x, y] = nextAxis === 'v' ? [next[0], y] : [x, next[1]]
  // Where a neighbor must be for its piece to stay straight.
  const target = (axis, neighbor) => (axis === 'v' ? [x, neighbor[1]] : [neighbor[0], y])
  const dragged = []
  points.forEach((point, k) => {
    if (k === i - 1 && prevAxis && prevMovable && !same(point, target(prevAxis, point))) {
      const moved = roundPoint(target(prevAxis, point))
      // When its other piece continues in line with the shared one, it stays and a new point is added.
      if (pieceAxis(chain[c - 2], point) === prevAxis) dragged.push(point, moved)
      else dragged.push(withFlags(moved, point))
    } else if (k === i) {
      dragged.push(withFlags(roundPoint([x, y]), point))
    } else if (k === i + 1 && nextAxis && nextMovable && !same(point, target(nextAxis, point))) {
      const moved = roundPoint(target(nextAxis, point))
      if (pieceAxis(point, chain[c + 2]) === nextAxis) dragged.push(moved, point)
      else dragged.push(withFlags(moved, point))
    } else {
      dragged.push(point)
    }
  })
  return dragged
}

/** The waypoints with waypoint `index` locked or unlocked. Its other parts are kept. */
export const setLocked = (points, index, on) => points.map((p, i) => (i === index ? patched(p, { locked: on }) : p))

/** All the waypoints locked or unlocked. */
export const setAllLocked = (points, on) => points.map((p) => patched(p, { locked: on }))

/** The waypoints with waypoint `index` given its own fillet radius (um), or back to the route's fillet with null. */
export const setFillet = (points, index, um) => points.map((p, i) => (i === index ? patched(p, { fillet: um }) : p))

/** The waypoints with waypoint `index` made to pass in direction `degrees`, or any direction with null. */
export const setAngle = (points, index, degrees) => points.map((p, i) => (i === index ? patched(p, { angle: degrees }) : p))

/** The waypoints with the piece ending at waypoint `index` given a length to reach (mm), or none with null. */
export const setLength = (points, index, mm) => points.map((p, i) => (i === index ? patched(p, { length: mm }) : p))

/**
 * The length (mm) asked of piece `i` of the guide, between chain[i] and chain[i + 1], else null.
 *
 * The last piece has no waypoint, so its length is `last`.
 */
export const pieceTarget = (points, last, i) => {
  if (i < points.length) return lengthOf(points[i])
  return last ?? null
}

/** How many pieces of the guide have a length of their own. */
export const targetCount = (points, last) => points.filter((p) => lengthOf(p) !== null).length + (last ? 1 : 0)

/**
 * The guide pieces' lengths as the route will have them.
 *
 * Each is the straight length less half of what its two rounded corners take off the route, so the pieces add up to
 * the route's length between the lead tips. A direction pinned to a waypoint is not taken into account.
 *
 * @param {number[][]} chain The guide.
 * @param {Array[]} points The waypoints, for their own fillets (um).
 * @param {number} fillet The route's corner radius (mm).
 * @returns {number[]} The lengths (mm), one per piece.
 */
export function pieceLengths(chain, points, fillet) {
  const n = chain.length
  const cut = chain.map((corner, k) => {
    if (k === 0 || k === n - 1) return 0
    const radius = filletOf(points[k - 1]) !== null ? filletOf(points[k - 1]) / 1000 : fillet
    const toPrev = [chain[k - 1][0] - corner[0], chain[k - 1][1] - corner[1]]
    const toNext = [chain[k + 1][0] - corner[0], chain[k + 1][1] - corner[1]]
    const [prevLength, nextLength] = [Math.hypot(...toPrev), Math.hypot(...toNext)]
    if (!(radius > 0) || prevLength < 1e-12 || nextLength < 1e-12) return 0
    const cosTheta = (toPrev[0] * toNext[0] + toPrev[1] * toNext[1]) / (prevLength * nextLength)
    const theta = Math.acos(Math.max(-1, Math.min(1, cosTheta)))
    if (theta < 1e-6 || Math.abs(theta - Math.PI) < 1e-6) return 0
    // The tangent length, limited to half of each piece, or all of a piece that ends at a lead tip.
    const tangent = Math.min(radius / Math.tan(theta / 2), k - 1 === 0 ? prevLength : prevLength / 2, k + 1 === n - 1 ? nextLength : nextLength / 2)
    // Two tangent lengths replaced by the arc of the effective radius tangent * tan(theta / 2).
    return 2 * tangent - tangent * Math.tan(theta / 2) * (Math.PI - theta)
  })
  return chain.slice(0, -1).map((p, i) => Math.hypot(chain[i + 1][0] - p[0], chain[i + 1][1] - p[1]) - (cut[i] + cut[i + 1]) / 2)
}

// --- Snapping a waypoint being placed ----------------------------------------------------------------------------------

/**
 * Where a dragged waypoint ends up when snapping is on.
 *
 * It snaps onto a point it is close to. Failing that, each coordinate lines up with the same coordinate of one of the
 * `align` points, so a right angle is easy to make. Failing that, with a grid, it snaps onto the grid.
 *
 * @param {number[]} p The dragged point (mm).
 * @param {object} targets
 * @param {number[][]} [targets.points=[]] Pins, component corners, lead tips and the other waypoints.
 * @param {number[][]} [targets.align=[]] Points to line up with.
 * @param {number} targets.radius How close counts as close (mm).
 * @param {number} [targets.grid=0] Grid spacing (mm), 0 for none.
 * @returns {number[]} The point [x, y].
 */
export function snapWaypoint(p, { points = [], align = [], radius, grid = 0 }) {
  let best = null
  let bestDistance = radius
  for (const q of points) {
    const distance = Math.hypot(q[0] - p[0], q[1] - p[1])
    if (distance <= bestDistance) [best, bestDistance] = [q, distance]
  }
  if (best) return [best[0], best[1]]
  const alignedCoordinate = (k) => {
    let at = null
    let nearest = radius
    for (const q of align) {
      const distance = Math.abs(q[k] - p[k])
      if (distance <= nearest) [at, nearest] = [q[k], distance]
    }
    return at
  }
  const aligned = [alignedCoordinate(0), alignedCoordinate(1)]
  return aligned.map((v, k) => {
    if (v !== null && v !== undefined) return v
    return grid > 0 ? Math.round(p[k] / grid) * grid : p[k]
  })
}

/** Whether a waypoint at either end of piece `i` is locked, so pushing the piece would move it. Lead tips never are. */
export const pieceLocked = (points, i) => [points[i - 1], points[i]].some((p) => isLocked(p))

/** The point of the straight piece a to b nearest to p, not rounded. */
export function nearestOnPiece(a, b, p) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2))
  return [a[0] + t * dx, a[1] + t * dy]
}

/**
 * The piece of the guide a point lies on: the nearest within `tol` mm.
 *
 * On a tie, such as a point on a corner, it is the earlier piece, the same one routeInsert's nearestOnChain picks.
 *
 * @param {number[][]} chain The guide.
 * @param {number[]} p The point (mm).
 * @param {number} tol The largest distance (mm).
 * @returns {number|null} The piece index, or null.
 */
export function nearestPiece(chain, p, tol) {
  let best = null
  let bestDistance = tol
  for (let i = 0; i < chain.length - 1; i++) {
    const q = nearestOnPiece(chain[i], chain[i + 1], p)
    const distance = Math.hypot(p[0] - q[0], p[1] - q[1])
    const isCloser = best === null ? distance <= tol : distance < bestDistance
    if (isCloser) [best, bestDistance] = [i, distance]
  }
  return best
}

// --- Leads: how far a route runs straight out of a pin before it may turn ---------------------------------------------

// A length typed as text ("40um", "0.04mm", or a bare number in mm x `bare`), in mm. 0 when not a usable length.
function typedMm(text, bare) {
  const match = String(text ?? '').trim().match(/^([-+]?(?:\d+\.?\d*|\.\d+))\s*(um|µm|μm|mm)?$/i)
  if (!match) return 0
  const unit = match[2]?.toLowerCase()
  let unitMm = 1e-3
  if (unit === undefined) unitMm = bare
  else if (unit === 'mm') unitMm = 1
  const value = Number(match[1]) * unitMm
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** A lead as typed ("40um", "0.04mm", or "40" in um), in mm. 0 when not a usable length. */
export const leadMm = (text) => typedMm(text, 1e-3)

/** A lead as an option value: whole um. */
export const leadText = (mm) => `${Math.max(0, Math.round(mm * 1000))}um`

/**
 * Where the lead of a pin ends.
 *
 * @param {number[]} pin The pin [x, y] (mm).
 * @param {number} angle The pin's direction (degrees).
 * @param {number} leadLength The lead (mm).
 * @param {number} [halfWidth=0.005] Half the trace width (mm), Metal's minimum lead.
 * @returns {number[]} The lead tip [x, y] (mm).
 */
export function leadTip(pin, angle, leadLength, halfWidth = 0.005) {
  const length = Math.max(leadLength, halfWidth)
  const rad = (angle * Math.PI) / 180
  return [pin[0] + Math.cos(rad) * length, pin[1] + Math.sin(rad) * length]
}

/**
 * Lengthens or shortens a lead.
 *
 * The tip moves along the pin's direction, and the route follows it the way it follows a dragged corner: the piece
 * that leaves the tip at a right angle goes along, its waypoint following, or staying and getting a jog when the next
 * piece continues in line.
 *
 * @param {number[]} pin The pin (mm).
 * @param {number[]} tipOld The current lead tip (mm).
 * @param {number[]} tipNew The wanted lead tip (mm).
 * @param {Array[]} points The waypoints.
 * @param {number[]} otherTip The other lead tip (mm).
 * @param {object} [options]
 * @param {boolean} [options.reverse=false] For the lead at the end of the route.
 * @returns {{tip: number[], points: Array[]}} Where the tip ended up (it cannot move when the waypoint after it is
 *   locked) and the new waypoints.
 */
export function moveLead(pin, tipOld, tipNew, points, otherTip, { reverse = false } = {}) {
  const run = reverse ? [...points].reverse() : points
  const dragged = dragWaypoint(pin, [roundPoint(tipOld), ...run], otherTip, 0, tipNew)
  const rest = dragged.slice(1)
  return { tip: [dragged[0][0], dragged[0][1]], points: reverse ? [...rest].reverse() : rest }
}

// --- Making two pieces one straight line -----------------------------------------------------------------------------

/**
 * The waypoints without any that sits on the point before it, or on the end. This is what is left when a section
 * across shrinks to nothing.
 */
export function dropRepeats(a, points, b) {
  const kept = []
  let last = a
  for (const p of points) {
    if (!same(p, last)) {
      kept.push(p)
      last = p
    }
  }
  while (kept.length && same(kept[kept.length - 1], b)) kept.pop()
  return kept
}

/**
 * Makes piece `to` colinear with piece `from`.
 *
 * `to` is moved sideways onto the line of `from`, the way pushing it would, and the section across that joined them
 * disappears, so the two pieces become one straight run with a waypoint where they meet. Only parallel pieces that run
 * the same way qualify: two verticals both going down, not one down and one up.
 *
 * @returns {{points: Array[]} | {error: string}} The new waypoints, or why not.
 */
export function alignPieces(a, points, b, from, to) {
  const chain = chainOf(a, points, b)
  if (from === to) return { error: 'Pick a second piece to move onto the first.' }
  const [f0, f1, t0, t1] = [chain[from], chain[from + 1], chain[to], chain[to + 1]]
  const axis = pieceAxis(f0, f1)
  if (!axis || axis !== pieceAxis(t0, t1)) return { error: 'Both pieces must be straight and parallel: both vertical or both horizontal.' }
  // The coordinate along the pieces.
  const k = axis === 'v' ? 1 : 0
  if (Math.sign(f1[k] - f0[k]) !== Math.sign(t1[k] - t0[k])) {
    return { error: 'The pieces run in opposite directions, so they cannot form one straight line.' }
  }
  if (pieceLocked(points, to)) return { error: 'The piece to move has a locked point.' }
  const line = axis === 'v' ? f0[0] : f0[1]
  const pushed = pushPiece(a, points, b, to, axis === 'v' ? [line, 0] : [0, line])
  return pushed ? { points: dropRepeats(a, pushed, b) } : { error: 'That piece cannot be moved.' }
}

// --- A diagonal to a corner, and back ---------------------------------------------------------------------------------

// Whether waypoint k is a plain point (no lock, fillet, direction or length) in the middle of a straight run, where
// it does nothing.
function idle(chain, points, k) {
  const [p, q, r] = [chain[k], chain[k + 1], chain[k + 2]]
  const axis = pieceAxis(p, q)
  if (points[k].length > 2 || !axis || axis !== pieceAxis(q, r)) return false
  const j = axis === 'v' ? 1 : 0
  return Math.sign(q[j] - p[j]) === Math.sign(r[j] - q[j])
}

// Whether the route turns right round at q: in along an axis from p, and straight back out along it to r.
function doublesBack(p, q, r) {
  const axis = p && r ? pieceAxis(p, q) : null
  if (!axis || axis !== pieceAxis(q, r)) return false
  const j = axis === 'v' ? 1 : 0
  return Math.sign(q[j] - p[j]) !== Math.sign(r[j] - q[j])
}

/**
 * Makes slanted piece `i` a vertical and a horizontal one by adding a corner waypoint.
 *
 * Of the two possible corners, the one where the route does not double back over the pieces either side wins, then
 * the one with fewer turns, so the route goes on the way it came in. A waypoint left in the middle of a straight run is
 * taken out.
 *
 * @param {number[]} a The first lead tip.
 * @param {Array[]} points The waypoints.
 * @param {number[]} b The second lead tip.
 * @param {number} i The piece index.
 * @param {object} [options]
 * @param {boolean} [options.flip=false] Take the other corner.
 * @returns {{points: Array[]} | {error: string}} The new waypoints, or why not.
 */
export function squarePiece(a, points, b, i, { flip = false } = {}) {
  const chain = chainOf(a, points, b)
  const [p, q] = [chain[i], chain[i + 1]]
  if (!p || !q || same(p, q)) return { error: 'There is no such piece.' }
  if (pieceAxis(p, q)) return { error: 'That piece is already vertical or horizontal.' }
  const [before, after] = [chain[i - 1], chain[i + 2]]
  // Doubling back costs far more than an extra turn. Booleans add as 0 and 1.
  const cost = (corner) => {
    const doublings = doublesBack(before, p, corner) + doublesBack(corner, q, after)
    const turnIn = before ? pieceAxis(before, p) !== pieceAxis(p, corner) : 0
    const turnOut = after ? pieceAxis(corner, q) !== pieceAxis(q, after) : 0
    return 10 * doublings + (turnIn + turnOut)
  }
  // Vertical first, then horizontal first.
  const corners = [[p[0], q[1]], [q[0], p[1]]]
  const best = cost(corners[1]) < cost(corners[0]) ? 1 : 0
  let squared = insertAt(points, i, corners[flip ? 1 - best : best])
  for (const k of [i + 1, i - 1]) {
    if (k >= 0 && k < squared.length && idle(chainOf(a, squared, b), squared, k)) squared = removeAt(squared, k)
  }
  return { points: squared }
}

/**
 * Makes pieces `from` and `to`, and any between them, one diagonal, by taking out the waypoints between the start of
 * the first and the end of the last.
 *
 * @returns {{points: Array[]} | {error: string}} The new waypoints, or why not.
 */
export function joinPieces(a, points, b, from, to) {
  const [lo, hi] = [Math.min(from, to), Math.max(from, to)]
  if (lo === hi) return { error: 'Pick a second piece to join to the first.' }
  const removed = points.slice(lo, hi)
  if (removed.some((p) => isLocked(p))) return { error: 'A point between the pieces is locked.' }
  return { points: dropRepeats(a, [...points.slice(0, lo), ...points.slice(hi)], b) }
}

// Which axis a unit direction runs along: 0 for x, 1 for y, -1 for neither.
const axisIndexOf = (d) => {
  if (Math.abs(d[0]) > 1 - 1e-6) return 0
  if (Math.abs(d[1]) > 1 - 1e-6) return 1
  return -1
}

/**
 * The waypoints of a new connection between two pins.
 *
 * The route leaves each pin straight and has no sharp corner at a pin: a lead of at least the fillet radius out of
 * each pin, then right-angled pieces between the two lead tips. That is one corner when the pins face across each
 * other at a right angle, a Z for pins that face each other, and a U for pins that face the same way. Pins that do not
 * point along an axis only get their leads.
 *
 * @param {{pin: number[], dir: number[]}} a The first pin and its outward direction.
 * @param {{pin: number[], dir: number[]}} b The second pin and its outward direction.
 * @param {number} lead The lead to ask for (mm).
 * @param {number} [half=0.005] Half the trace width (mm), the shortest lead.
 * @returns {{leadA: number, leadB: number, points: number[][]}} The leads and waypoints (mm).
 */
export function autoPath(a, b, lead, half = 0.005) {
  const unit = (d) => {
    const n = Math.hypot(d[0], d[1]) || 1
    return [d[0] / n, d[1] / n]
  }
  const [dirA, dirB] = [unit(a.dir), unit(b.dir)]
  const [axisA, axisB] = [axisIndexOf(dirA), axisIndexOf(dirB)]
  const dot = (p, q) => p[0] * q[0] + p[1] * q[1]
  let leadLength = Math.max(lead, half)
  const facing = dot(dirA, dirB) < -1 + 1e-6
  // How far b is along a's direction.
  const gap = dot([b.pin[0] - a.pin[0], b.pin[1] - a.pin[1]], dirA)
  // Pins close together: the leads must not cross.
  if (facing && gap > 0) leadLength = Math.max(Math.min(leadLength, gap / 2), half)
  const tip = (end, d) => [end.pin[0] + d[0] * leadLength, end.pin[1] + d[1] * leadLength]
  const [tipA, tipB] = [tip(a, dirA), tip(b, dirB)]
  const path = { leadA: leadLength, leadB: leadLength, points: [] }
  if (axisA < 0 || axisB < 0) return path

  const r5 = (v) => Math.round(v * 1e5) / 1e5
  const near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-6
  const keep = (pts) => pts.filter((p) => !near(p, tipA) && !near(p, tipB)).map((p) => [r5(p[0]), r5(p[1])])
  const across = axisA === 0 ? 1 : 0
  if (facing && gap > 0) {
    // Straight across.
    if (Math.abs(tipA[across] - tipB[across]) < 1e-6) return path
    const middle = (tipA[axisA] + tipB[axisA]) / 2
    path.points = keep(axisA === 0 ? [[middle, tipA[1]], [middle, tipB[1]]] : [[tipA[0], middle], [tipB[0], middle]])
    return path
  }
  if (axisA !== axisB) {
    for (const corner of [[tipB[0], tipA[1]], [tipA[0], tipB[1]]]) {
      const outOfA = [corner[0] - tipA[0], corner[1] - tipA[1]]
      const intoB = [tipB[0] - corner[0], tipB[1] - corner[1]]
      if (dot(outOfA, dirA) >= -1e-9 && dot(intoB, [-dirB[0], -dirB[1]]) >= -1e-9) {
        path.points = keep([corner])
        return path
      }
    }
  }
  // A U, or the long way round: out beyond both lead tips along a's direction, across, and back.
  const sign = dirA[axisA]
  const far = sign * Math.max(sign * tipA[axisA], sign * tipB[axisA]) + sign * leadLength
  path.points = keep(axisA === 0 ? [[far, tipA[1]], [far, tipB[1]]] : [[tipA[0], far], [tipB[0], far]])
  return path
}

/** The point of piece `i` of the guide nearest to p, rounded: where a new waypoint goes when the piece is double-clicked. */
export function projectOnPiece(chain, i, p) {
  return roundPoint(nearestOnPiece(chain[i], chain[i + 1], p))
}

// --- Keeping a total length while the pieces of a meander are edited -----------------------------------------------

// Newton-style iterations for the U-turn push in keepLength.
const KEEP_LENGTH_ITERATIONS = 40

/**
 * Makes the route as long as `target` by moving its unlocked U-turns.
 *
 * A U-turn is a piece between two waypoints with the two pieces around it at right angles to it and running opposite
 * ways: the top or the bottom of a meander tooth. Each is pushed outward, or inward to shorten, by the same amount,
 * which lengthens or shortens the two pieces next to it. The pieces beside a pushed piece may not become shorter than
 * two corner radii, or than they already are when that is less.
 *
 * @param {number[]} a The first lead tip.
 * @param {Array[]} points The waypoints.
 * @param {number[]} b The second lead tip.
 * @param {object} options
 * @param {number} options.fillet The route's corner radius (mm).
 * @param {number} options.target The wanted length between the lead tips, corners rounded (mm), as `pieceLengths`
 *   adds up.
 * @param {Set<number>} [options.touched] Waypoint indices the user just moved. Their U-turns stay where they were put.
 * @returns {{points: Array[], reached: boolean, adjustable: number}} The new waypoints, whether the length was reached
 *   (false when no U-turn is free or the pieces beside them would get too short), and the number of free U-turns.
 */
export function keepLength(a, points, b, { fillet, target, touched = new Set() }) {
  const chain = chainOf(a, points, b)
  const unit = (p, q) => {
    const n = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1
    return [(q[0] - p[0]) / n, (q[1] - p[1]) / n]
  }
  const total = (pts) => pieceLengths(chainOf(a, pts, b), pts, fillet).reduce((x, y) => x + y, 0)

  const caps = []
  const used = new Set()
  for (let i = 1; i < chain.length - 2; i++) {
    const [startPoint, endPoint] = [points[i - 1], points[i]]
    if (isLocked(startPoint) || isLocked(endPoint) || touched.has(i - 1) || touched.has(i) || used.has(i - 1) || used.has(i)) continue
    const axis = pieceAxis(chain[i], chain[i + 1])
    const [before, after] = [pieceAxis(chain[i - 1], chain[i]), pieceAxis(chain[i + 1], chain[i + 2])]
    if (!axis || !before || !after || before === axis || after === axis) continue
    const [inward, outward] = [unit(chain[i - 1], chain[i]), unit(chain[i + 1], chain[i + 2])]
    // Not a U-turn unless the legs run roughly opposite ways.
    if (inward[0] * outward[0] + inward[1] * outward[1] > -0.5) continue
    caps.push({ i, dir: inward })
    used.add(i - 1).add(i)
  }

  const current = total(points)
  if (Math.abs(target - current) < 1e-7) return { points, reached: true, adjustable: caps.length }
  if (!caps.length) return { points, reached: false, adjustable: 0 }

  const pushed = (t, rounded = false) => {
    const moved = points.map((p) => p)
    for (const { i, dir } of caps) {
      for (const k of [i - 1, i]) {
        const at = [points[k][0] + dir[0] * t, points[k][1] + dir[1] * t]
        moved[k] = withFlags(rounded ? roundPoint(at) : at, points[k])
      }
    }
    return moved
  }

  const legs = new Map()
  for (const { i } of caps) {
    for (const leg of [i - 1, i + 1]) legs.set(leg, (legs.get(leg) ?? 0) + 1)
  }
  let lowestPush = -Infinity
  for (const [leg, count] of legs) {
    const length = Math.hypot(chain[leg + 1][0] - chain[leg][0], chain[leg + 1][1] - chain[leg][1])
    lowestPush = Math.max(lowestPush, (Math.min(length, 2 * fillet) - length) / count)
  }

  // Each push of t lengthens the route by about 2 t per U-turn.
  let t = 0
  for (let k = 0; k < KEEP_LENGTH_ITERATIONS; k++) {
    const error = target - total(pushed(t))
    if (Math.abs(error) < 1e-9) break
    t = Math.max(t + error / (2 * caps.length), lowestPush)
  }
  // Stored to a tenth of a um, so the length is right to about a um.
  const result = pushed(t, true)
  return { points: result, reached: Math.abs(target - total(result)) < 1e-3, adjustable: caps.length }
}

/** A length typed as text ("4mm", "4000um", or "4" in mm), in mm. 0 when not a usable length. */
export const totalMm = (text) => typedMm(text, 1)

// Which axis a unit direction runs along: 'x', 'y' or null.
const axisNameOf = (d) => {
  if (Math.abs(d[0]) > 1 - 1e-6) return 'x'
  if (Math.abs(d[1]) > 1 - 1e-6) return 'y'
  return null
}

/**
 * Auto-route that keeps the locked waypoints.
 *
 * The route runs in right-angled stretches from lead tip A to the first locked point, from each locked point to the
 * next, and from the last one to lead tip B. A stretch is straight when its ends line up, and otherwise turns once:
 * out of a lead along the lead, into a lead along it, and between two locked points across (in x) first. A lead that
 * does not run along x or y gets a straight stretch.
 *
 * @param {number[]} tipA Lead tip A (mm).
 * @param {number[]} dirA The direction the route leaves tip A in.
 * @param {Array[]} locked The locked waypoints, in order.
 * @param {number[]} tipB Lead tip B (mm).
 * @param {number[]} dirB The direction the route reaches tip B in, its pin's direction.
 * @returns {Array[]} The waypoints, the locked ones as they were.
 */
export function routeThroughLocked(tipA, dirA, locked, tipB, dirB) {
  const near = (p, q) => Math.abs(p[0] - q[0]) < 1e-9 && Math.abs(p[1] - q[1]) < 1e-9
  const r5 = (v) => Math.round(v * 1e5) / 1e5
  const ends = [tipA, ...locked, tipB]
  const route = []
  for (let i = 0; i < ends.length - 1; i += 1) {
    const [p, q] = [ends[i], ends[i + 1]]
    let corner = null
    if (Math.abs(p[0] - q[0]) > 1e-9 && Math.abs(p[1] - q[1]) > 1e-9) {
      if (i === 0) {
        // On out of lead A the way it goes, then turn.
        const axis = axisNameOf(dirA)
        if (axis) corner = axis === 'x' ? [q[0], p[1]] : [p[0], q[1]]
      } else if (i === ends.length - 2) {
        // Turn, then into lead B along it.
        const axis = axisNameOf(dirB)
        if (axis) corner = axis === 'x' ? [p[0], q[1]] : [q[0], p[1]]
      } else {
        corner = [q[0], p[1]]
      }
    }
    if (corner && !near(corner, p) && !near(corner, q)) route.push([r5(corner[0]), r5(corner[1])])
    if (i < ends.length - 2) route.push(locked[i])
  }
  return route
}
