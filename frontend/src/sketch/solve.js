// What dragging means in the Component Builder.
//
// A coordinate is a formula, so dragging a corner must change whatever the coordinate depends on, the way a CAD sketch
// changes the dimension that drives a line:
//
//   - a literal coordinate ("40")                       -> the number is rewritten
//   - "<expression> + 5" / "- 5"                        -> the 5 is adjusted (an offset typed into the formula)
//   - a formula of parameters ("pad_width/2")           -> the parameter is changed so the formula gives the new value
//   - a coordinate driven by a constraint:
//       horizontal / vertical / coincident / symmetric  -> the point that drives it moves instead
//       distance                                        -> the dimension's value changes (twice the move when it keeps
//                                                          its middle, since the other end moves the other way)
//       length                                          -> the dimension's value and angle change
//
// A drag is always computed from the definition as it was when the drag started, not from the previous mouse event. That
// way there is no drift and the whole drag is one undo step. A "fixed" point does not move, and nothing can drag it.
import { evaluate, bindingTargets } from './model.js'
import { fmt, parse } from './expr.js'
import { drivenSet, findPoint, isFixed, isNumberText, round, setPin, setPointField, setShape, twiceArea } from './ops.js'

const MAX_DEPTH = 8

// Newton's method on one number: at most this many rounds, stopping once the formula is this close (um) to its goal,
// and accepted when it ends within the looser tolerance.
const NEWTON_ROUNDS = 12
const NEWTON_STOP = 1e-7
const NEWTON_ACCEPT = 1e-5
// Slopes below this mean the number has no effect on the formula.
const FLAT_SLOPE = 1e-9
// Decimals kept when a dragged value is written back into a formula.
const DRAG_DECIMALS = 6
// rad: a bridge end dragged this close to the straight tangent's angle makes the bridge straight.
const STRAIGHT_SNAP = 0.005
// um: larger arc radii are treated as no solution.
const MAX_ARC_RADIUS = 1e6
// um: the smallest radius a circle can be dragged to.
const MIN_CIRCLE_RADIUS = 0.001

/** The names a formula can use in an evaluated sketch: parameters with a value and point coordinates (p12x, p12y). */
function envOf(ev) {
  const env = {}
  for (const [name, value] of Object.entries(ev.params)) {
    if (value !== null) env[name] = value
  }
  for (const [pid, [x, y]] of Object.entries(ev.points)) {
    env[`${pid}x`] = x
    env[`${pid}y`] = y
  }
  return env
}

/** The value of formula `text` in definition `d`, or null if it cannot be evaluated. */
function valueOf(d, text) {
  try {
    return parse(text).evaluate(envOf(evaluate(d)))
  } catch {
    return null
  }
}

/** Every number a formula could be changed through: parameters with a numeric value and free literal coordinates. */
function leaves(d) {
  const found = []
  const driven = drivenSet(d)
  for (const p of d.params) {
    if (typeof p.value === 'number') found.push({ kind: 'param', name: p.name, value: p.value })
  }
  for (const s of d.shapes) {
    for (const pt of s.points ?? []) {
      if (isFixed(d, pt.id)) continue
      for (const axis of ['x', 'y']) {
        if (driven.has(`${pt.id}:${axis}`) || !isNumberText(pt[axis])) continue
        found.push({ kind: 'point', pid: pt.id, axis, value: Number(pt[axis]) })
      }
    }
  }
  return found
}

/** The definition with one leaf number set to `value`. */
function withLeaf(d, leaf, value) {
  if (leaf.kind === 'param') {
    return { ...d, params: d.params.map((p) => (p.name === leaf.name ? { ...p, value } : p)) }
  }
  return setPointField(d, leaf.pid, leaf.axis, fmt(round(value, DRAG_DECIMALS)))
}

/** Which leaves to try first: parameters the formula names, then other parameters, then literal coordinates. */
function leafPriority(leaf, names) {
  if (leaf.kind !== 'param') return 2
  return names.has(leaf.name) ? 0 : 1
}

/**
 * Change one leaf number by Newton's method until formula `text` gives `desired`.
 *
 * It is exact in one step for the linear formulas that dimensions are, and takes a few rounds for the rest.
 *
 * @returns {object | null} The new definition, or null when this leaf cannot reach the value.
 */
function solveLeaf(d, leaf, text, desired, current) {
  let work = d
  let value = leaf.value
  let have = current
  let moved = false
  for (let i = 0; i < NEWTON_ROUNDS && Math.abs(have - desired) > NEWTON_STOP; i++) {
    const step = 0.01 * (Math.abs(value) + 1)
    const probe = valueOf(withLeaf(d, leaf, value + step), text)
    if (probe === null) break
    const slope = (probe - have) / step
    if (Math.abs(slope) < FLAT_SLOPE) break
    value += (desired - have) / slope
    work = withLeaf(d, leaf, value)
    have = valueOf(work, text)
    moved = true
    if (have === null) break
  }
  if (moved && have !== null && Math.abs(have - desired) <= NEWTON_ACCEPT) return work
  return null
}

/**
 * Rewrite a definition so that a formula evaluates to a wanted value.
 *
 * A literal is rewritten in place. A formula ending in a literal offset ("<expression> + 5") has the offset changed.
 * Otherwise the parameter or free coordinate it depends on is changed, preferring parameters the formula names.
 *
 * @param {object} d The sketch definition.
 * @param {string | number} text The formula.
 * @param {number} desired The value it should give.
 * @param {function(object, string): object} write Stores new text where the formula lives, `write(d, newText)`; used
 *   when the formula is a literal or has a literal offset.
 * @returns {object | null} The new definition, or null if nothing the formula depends on can be changed.
 */
export function driveFormula(d, text, desired, write) {
  const formula = String(text).trim()
  if (isNumberText(formula)) return write(d, fmt(round(desired, DRAG_DECIMALS)))
  let parsed
  try {
    parsed = parse(formula)
  } catch {
    return null
  }
  const { tree, names } = parsed
  // "<expression> + 5": the offset is the dimension.
  const hasLiteralOffset = tree.t === 'bin' && (tree.op === '+' || tree.op === '-') && tree.r.t === 'num' && tree.l.t !== 'num'
  if (hasLiteralOffset) {
    const lhs = formula.slice(0, formula.lastIndexOf(tree.op))
    const base = valueOf(d, lhs)
    if (base !== null) {
      const offset = tree.op === '+' ? desired - base : base - desired
      const sign = offset < 0 ? '-' : '+'
      return write(d, `${lhs.trim()} ${sign} ${fmt(round(Math.abs(offset), DRAG_DECIMALS))}`)
    }
  }
  const candidates = leaves(d)
    .map((leaf) => ({ leaf, priority: leafPriority(leaf, names) }))
    .sort((a, b) => a.priority - b.priority)
  const current = valueOf(d, formula)
  if (current === null) return null
  for (const { leaf } of candidates) {
    const solved = solveLeaf(d, leaf, formula, desired, current)
    if (solved) return solved
  }
  return null
}

/** The constraint that drives point `pid`'s coordinate `axis`, or undefined. */
function drivenBy(d, pid, axis) {
  return d.constraints.find((c) => bindingTargets(c).some(([p, a]) => p === pid && a === axis))
}

const setConstraint = (d, id, patch) => ({ ...d, constraints: d.constraints.map((c) => (c.id === id ? { ...c, ...patch } : c)) })

/** A `write` callback for driveFormula that stores the text in one field of constraint `id`. */
const constraintField = (id, field) => (dd, text) => setConstraint(dd, id, { [field]: text })

/** Drag a coordinate driven by a distance constraint by changing the distance. */
function dragDistance(d, ev, c, pid, target) {
  if (c.mid !== undefined && c.mid !== null) {
    // The dimension keeps its middle, so the other end moves the other way: the distance changes by twice the move.
    const mid = valueOf(d, c.mid)
    if (mid === null) return d
    const value = pid === c.b ? 2 * (target - mid) : 2 * (mid - target)
    return driveFormula(d, c.value, value, constraintField(c.id, 'value')) ?? d
  }
  const a = ev.points[c.a]
  if (!a) return d
  const origin = a[c.axis === 'x' ? 0 : 1]
  return driveFormula(d, c.value, target - origin, constraintField(c.id, 'value')) ?? d
}

/** Drag a coordinate driven by a length constraint along one axis: the other coordinate stays as it is. */
function dragAxisLength(d, ev, c, pid, target) {
  const a = ev.points[c.a]
  const b = ev.points[pid]
  if (!a || !b) return d
  const other = c.axis === 'x' ? 1 : 0
  const along = target - a[c.axis === 'x' ? 0 : 1]
  const length = Math.hypot(along, b[other] - a[other])
  const resized = driveFormula(d, c.value, length, constraintField(c.id, 'value')) ?? d
  // Crossing to the other side of `a` flips the direction instead of asking for a negative length.
  if ((along < 0) === (c.dir === '-1')) return resized
  return setConstraint(resized, c.id, { dir: along < 0 ? '-1' : '1' })
}

/**
 * Move one coordinate of a point by changing what drives it.
 *
 * @param {object} d The sketch definition.
 * @param {string} pid The point's id.
 * @param {'x' | 'y'} axis The coordinate.
 * @param {number} target The coordinate's new value (um).
 * @param {number} [depth] How many constraints have been followed, to stop cycles.
 * @returns {object} The new definition; the same one back means it could not be moved (fixed, or nothing to change).
 */
export function dragAxis(d, pid, axis, target, depth = 0) {
  if (depth > MAX_DEPTH || isFixed(d, pid)) return d
  const found = findPoint(d, pid)
  if (!found) return d
  const c = drivenBy(d, pid, axis)
  if (!c) {
    const moved = driveFormula(d, found.point[axis], target, (dd, text) => setPointField(dd, pid, axis, text))
    return moved ?? d
  }
  const ev = evaluate(d)
  switch (c.type) {
    case 'horizontal': // b.y = a.y: move the point that drives it
    case 'vertical':
    case 'coincident':
      return dragAxis(d, c.a, axis, target, depth + 1)
    case 'symmetric': {
      const about = valueOf(d, c.about) ?? 0
      const mirroredAxis = c.axis === 'y' ? 'x' : 'y'
      const mirroredTarget = axis === mirroredAxis ? 2 * about - target : target
      return dragAxis(d, c.a, axis, mirroredTarget, depth + 1)
    }
    case 'distance':
      return dragDistance(d, ev, c, pid, target)
    case 'length': {
      if (c.axis) return dragAxisLength(d, ev, c, pid, target)
      // One drag fixes both the length and the angle, so the other axis is done in the same call.
      const a = ev.points[c.a]
      const b = ev.points[pid]
      if (!a || !b) return d
      const goal = axis === 'x' ? [target, b[1]] : [b[0], target]
      return dragLength(d, c, goal)
    }
    default:
      return d
  }
}

/** Set a length constraint's length and angle so its end lands on `goal` = [x, y] (um). */
function dragLength(d, c, goal) {
  const a = evaluate(d).points[c.a]
  if (!a) return d
  const length = Math.hypot(goal[0] - a[0], goal[1] - a[1])
  const angle = (Math.atan2(goal[1] - a[1], goal[0] - a[0]) * 180) / Math.PI
  let out = driveFormula(d, c.value, length, constraintField(c.id, 'value')) ?? d
  out = driveFormula(out, c.angle, angle, constraintField(c.id, 'angle')) ?? out
  return out
}

/**
 * Drag a point to a new position.
 *
 * A point at the end of a length constraint takes both coordinates at once.
 *
 * @param {object} d The sketch definition.
 * @param {string} pid The point's id.
 * @param {number[]} target The new position, [x, y] in um.
 * @returns {object} The new definition.
 */
export function dragPoint(d, pid, target) {
  const lengthConstraint = d.constraints.find((c) => c.type === 'length' && !c.axis && c.b === pid)
  if (lengthConstraint && !isFixed(d, pid)) return dragLength(d, lengthConstraint, target)
  let out = dragAxis(d, pid, 'x', target[0])
  out = dragAxis(out, pid, 'y', target[1])
  return out
}

/** The side of an edge that is outside the shape: +1 for a counter-clockwise polygon (and for paths, which have no inside). */
function windingSign(ev, s) {
  if (s.kind !== 'polygon') return 1
  return twiceArea(s.points.map((p) => ev.points[p.id]).filter(Boolean)) >= 0 ? 1 : -1
}

/**
 * Drag an edge along its normal.
 *
 * @param {object} d The sketch definition.
 * @param {object} ev The evaluated sketch.
 * @param {string} sid The shape's id.
 * @param {number} index The edge runs from vertex `index` to the next one.
 * @param {number} distance How far to move it (um); positive moves it outwards.
 * @returns {object} The new definition.
 */
export function dragEdge(d, ev, sid, index, distance) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s) return d
  const n = s.points.length
  const a = s.points[index]
  const b = s.points[(index + 1) % n]
  const pa = ev.points[a.id]
  const pb = ev.points[b.id]
  if (!pa || !pb) return d
  const len = Math.hypot(pb[0] - pa[0], pb[1] - pa[1])
  if (len < 1e-12) return d
  const sign = windingSign(ev, s)
  // Outward for a counter-clockwise polygon: (dy, -dx).
  const nx = (sign * (pb[1] - pa[1])) / len
  const ny = (-sign * (pb[0] - pa[0])) / len
  // Snap tiny components to zero so an axis-aligned edge stays aligned.
  const move = [nx * distance, ny * distance].map((v) => (Math.abs(v) < 1e-9 ? 0 : v))
  let out = d
  for (const [pt, p0] of [[a, pa], [b, pb]]) {
    if (move[0] !== 0) out = dragAxis(out, pt.id, 'x', p0[0] + move[0])
    if (move[1] !== 0) out = dragAxis(out, pt.id, 'y', p0[1] + move[1])
  }
  return out
}

/**
 * The fillet radius that puts the fillet's apex at a given distance from the corner.
 *
 * @param {number} apexDistance The distance from the corner to the arc's middle (um).
 * @param {number} theta The corner's interior angle (rad).
 * @returns {number} The radius (um); 0 for a corner too straight to round.
 */
export function radiusForApex(apexDistance, theta) {
  const k = 1 / Math.sin(theta / 2) - 1
  return k > 1e-9 ? Math.max(apexDistance / k, 0) : 0
}

/**
 * Set a corner's fillet or chamfer size by changing what its formula depends on.
 *
 * A corner has one or the other, so the other one is set to 0.
 *
 * @param {object} d The sketch definition.
 * @param {string} pid The corner's point id.
 * @param {'fillet' | 'chamfer'} kind Which size to set.
 * @param {number} size The new size (um); negative counts as 0.
 * @returns {object} The new definition.
 */
export function dragCorner(d, pid, kind, size) {
  const found = findPoint(d, pid)
  if (!found) return d
  const other = kind === 'fillet' ? 'chamfer' : 'fillet'
  const sized = driveFormula(d, found.point[kind], Math.max(size, 0), (dd, text) => setPointField(dd, pid, kind, text))
  const base = sized ?? d
  if (isNumberText(found.point[other]) && Number(found.point[other]) === 0) return base
  return setPointField(base, pid, other, '0')
}

/**
 * Move a pin by changing what its x and y formulas depend on.
 *
 * @param {object} d The sketch definition.
 * @param {string} name The pin's name.
 * @param {number[]} target The new position, [x, y] in um.
 * @returns {object} The new definition.
 */
export function dragPin(d, name, target) {
  const pin = d.pins.find((p) => p.name === name)
  if (!pin) return d
  let out = driveFormula(d, pin.x, target[0], (dd, text) => setPin(dd, name, { x: text })) ?? d
  out = driveFormula(out, pin.y, target[1], (dd, text) => setPin(dd, name, { y: text })) ?? out
  return out
}

/**
 * Drag a circle's center or its rim.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The circle's id.
 * @param {'center' | 'radius'} part What is dragged.
 * @param {number[]} target The new center, or the rim point being dragged, [x, y] in um.
 * @returns {object} The new definition.
 */
export function dragCircle(d, sid, part, target) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s || s.kind !== 'circle') return d
  if (part === 'center') {
    let out = driveFormula(d, s.cx, target[0], (dd, text) => setShape(dd, sid, { cx: text })) ?? d
    out = driveFormula(out, s.cy, target[1], (dd, text) => setShape(dd, sid, { cy: text })) ?? out
    return out
  }
  const circle = evaluate(d).shapes.find((x) => x.id === sid)
  if (!circle) return d
  const radius = Math.max(Math.hypot(target[0] - circle.cx, target[1] - circle.cy), MIN_CIRCLE_RADIUS)
  return driveFormula(d, s.r, radius, (dd, text) => setShape(dd, sid, { r: text })) ?? d
}

/**
 * Find where a connection touches its circles.
 *
 * The polygon is the curve from circle a to circle b on one side of the line of centers, then the mirrored curve back.
 *
 * @param {number[][]} polygon The evaluated bridge polygon.
 * @returns {{ at: number[], end: ('a' | 'b') }[]} The four touch points, two on each side of the line of centers; empty
 *   for a polygon that is not two halves.
 */
export function bridgeTouches(polygon) {
  const n = polygon.length / 2
  if (!polygon.length || n !== Math.floor(n)) return []
  return [
    { at: polygon[0], end: 'a' },
    { at: polygon[n - 1], end: 'b' },
    { at: polygon[n], end: 'b' },
    { at: polygon[2 * n - 1], end: 'a' },
  ]
}

/**
 * Drag where a connection leaves one of its circles.
 *
 * The angle of the target around that circle, measured from the line to the other circle, sets the spline angle there.
 * For other styles it sets the radius of the arc tangent at that point: concave below the straight tangent's angle and
 * convex above it, so a straight connection becomes an arc. The connection stays symmetric about the line of centers.
 *
 * @param {object} d The sketch definition.
 * @param {string} sid The bridge's id.
 * @param {'a' | 'b'} end Which circle's end is dragged.
 * @param {number[]} target The point dragged to, [x, y] in um.
 * @returns {object | null} The new definition, or null when no connection of this style can start there.
 */
export function dragBridge(d, sid, end, target) {
  const s = d.shapes.find((x) => x.id === sid)
  if (!s || s.kind !== 'bridge') return null
  const ev = evaluate(d)
  const circle = (id) => ev.shapes.find((x) => x.id === id)
  const [me, other] = end === 'a' ? [circle(s.a), circle(s.b)] : [circle(s.b), circle(s.a)]
  if (!me || !other) return null
  const dist = Math.hypot(other.cx - me.cx, other.cy - me.cy)
  if (dist < 1e-9) return null
  const towards = Math.atan2(other.cy - me.cy, other.cx - me.cx)
  let theta = Math.abs(Math.atan2(target[1] - me.cy, target[0] - me.cx) - towards) % (2 * Math.PI)
  if (theta > Math.PI) theta = 2 * Math.PI - theta
  const deg = (theta * 180) / Math.PI
  const fits = (dd) => {
    const r = evaluate(dd).shapes.find((x) => x.id === sid)
    return r ? dd : null
  }

  if (s.style === 'spline') {
    if (deg < 1 || deg > 179) return null
    const field = end === 'a' ? 'angle' : 'angle_b'
    return fits(driveFormula(d, s[field], round(deg, 2), (dd, text) => setShape(dd, sid, { [field]: text })) ?? d)
  }

  // The arc of radius R tangent to this circle at theta and to the other one: concave runs outside both circles,
  // convex runs around both.
  const [r1, r2] = [me.r, other.r]
  const cos = Math.cos(theta)
  const straight = Math.acos(Math.max(-1, Math.min(1, (r1 - r2) / dist)))
  if (Math.abs(theta - straight) < STRAIGHT_SNAP) return setShape(d, sid, { style: 'straight' })
  const convex = theta > straight
  const top = r2 * r2 - r1 * r1 - dist * dist + 2 * dist * r1 * cos
  const radius = convex ? top / (2 * (r2 - r1 + dist * cos)) : top / (2 * (r1 - r2 - dist * cos))
  if (!Number.isFinite(radius) || radius <= 0 || radius > MAX_ARC_RADIUS) return null
  if (convex && radius <= Math.max(r1, r2)) return null
  const styled = setShape(d, sid, { style: 'arc', curve: convex ? 'convex' : 'concave' })
  return fits(driveFormula(styled, s.radius, round(radius, 3), (dd, text) => setShape(dd, sid, { radius: text })) ?? styled)
}
