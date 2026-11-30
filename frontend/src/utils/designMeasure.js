// Measuring in the Design tab.
//
// The snapping is the Simulate tab's (utils/geometry.js): a corner beats an edge midpoint, which beats an edge, and
// Shift locks the ruler horizontal or vertical. On top of that each measured point remembers which component it sits
// on, so a "smart" measurement can move one of the two components to make the measured distance a chosen length.

import { BUMP_VERTICES } from './bumpRules.js'
import { collectSegments, collectVertices, snapMeasurePoint } from './geometry.js'
import { distToSegment, pointInPolygon } from './plane.js'

const closed = (ring) => {
  const [first, last] = [ring[0], ring[ring.length - 1]]
  return ring.length > 1 && first[0] === last[0] && first[1] === last[1] ? ring : [...ring, ring[0]]
}

// A rounded corner of a built shape is a run of short, equal segments that each turn a little the same way. The corner
// it rounds off, where the straight edges on either side of the run meet, is not a vertex, but it is what a dimension
// is usually measured to.

// The most one segment of a rounded corner turns from the one before it (radians).
const ARC_TURN = (35 * Math.PI) / 180
// How much longer one segment of a rounded corner may be than another.
const ARC_LENGTHS = 1.6
// Turns smaller than this (radians) count as straight, not as part of an arc.
const MIN_ARC_TURN = 1e-3
// A found corner farther than this many arc lengths from the arc is a spurious, near-parallel intersection.
const MAX_CORNER_REACH_IN_ARCS = 3

/**
 * The corners the rounded corners of a ring round off.
 *
 * @param {number[][]} ring Points [x, y], closed or not.
 * @returns {number[][]} The corner points.
 */
export function filletCorners(ring) {
  return roundedCorners(ring).map((corner) => corner.at)
}

/**
 * The rounded corners of a ring.
 *
 * @param {number[][]} ring Points [x, y], closed or not.
 * @returns {{at: number[], ends: number[][]}[]} For each rounded corner, the corner it rounds off and the two points
 *   where its arc starts and ends.
 */
export function roundedCorners(ring) {
  const points = closed(ring).slice(0, -1)
  const n = points.length
  if (n < 5) return []
  const segments = points.map((p, i) => {
    const q = points[(i + 1) % n]
    return { dx: q[0] - p[0], dy: q[1] - p[1], len: Math.hypot(q[0] - p[0], q[1] - p[1]) }
  })
  // The turn at vertex i, from segment i - 1 to segment i.
  const turns = segments.map((b, i) => {
    const a = segments[(i - 1 + n) % n]
    return Math.atan2(a.dx * b.dy - a.dy * b.dx, a.dx * b.dx + a.dy * b.dy)
  })
  const isSmallTurn = (t) => Math.abs(t) > MIN_ARC_TURN && Math.abs(t) <= ARC_TURN
  // A segment of an arc turns a little at both ends, the same way.
  const isArcLike = segments.map((segment, i) => {
    const turnIn = turns[i]
    const turnOut = turns[(i + 1) % n]
    return segment.len > 0 && isSmallTurn(turnIn) && isSmallTurn(turnOut) && Math.sign(turnIn) === Math.sign(turnOut)
  })
  const isLengthOutOfRange = (ratio) => ratio > ARC_LENGTHS || ratio < 1 / ARC_LENGTHS

  // A run can begin at a segment that is not part of an arc, or whose length or turn differs from the one before. A
  // straight edge between two rounded corners also turns a little at both ends, but it is longer.
  const breaksRun = (m) => {
    const previous = (m - 1 + n) % n
    const ratio = segments[m].len / segments[previous].len
    return !isArcLike[m] || !isArcLike[previous] || isLengthOutOfRange(ratio) || Math.sign(turns[m]) !== Math.sign(turns[previous])
  }
  const start = segments.findIndex((_, m) => breaksRun(m))
  // A circle has no corner.
  if (start < 0) return []

  const corners = []
  let i = 0
  while (i < n) {
    const k = (start + i) % n
    if (!isArcLike[k]) {
      i += 1
      continue
    }
    // A run of arc segments of about one length, from segment k on.
    const run = [k]
    let j = i + 1
    while (j < n) {
      const m = (start + j) % n
      if (!isArcLike[m]) break
      const ratio = segments[m].len / segments[k].len
      if (isLengthOutOfRange(ratio) || Math.sign(turns[m]) !== Math.sign(turns[k])) break
      run.push(m)
      j += 1
    }
    i = j
    if (run.length < 2) continue
    const corner = cornerOfRun(points, segments, run)
    if (corner) corners.push(corner)
  }
  return corners
}

/** The corner a run of arc segments rounds off, or null when the edges around it do not make one. */
function cornerOfRun(points, segments, run) {
  const n = segments.length
  const before = segments[(run[0] - 1 + n) % n]
  const afterIndex = (run[run.length - 1] + 1) % n
  const after = segments[afterIndex]
  // The straight edges on either side must be longer than the arc's segments.
  if (before.len < segments[run[0]].len * ARC_LENGTHS || after.len < segments[run[0]].len * ARC_LENGTHS) return null
  // Where the edge before ends and where the edge after starts.
  const p = points[run[0]]
  const q = points[afterIndex]
  const denominator = before.dx * after.dy - before.dy * after.dx
  // Parallel edges make a U-turn, which has no corner.
  if (Math.abs(denominator) < 1e-12 * before.len * after.len) return null
  const t = ((q[0] - p[0]) * after.dy - (q[1] - p[1]) * after.dx) / denominator
  const at = [p[0] + t * before.dx, p[1] + t * before.dy]
  const arcLength = run.reduce((sum, m) => sum + segments[m].len, 0)
  const isNearArc = Math.hypot(at[0] - p[0], at[1] - p[1]) <= MAX_CORNER_REACH_IN_ARCS * arcLength
  if (!isNearArc) return null
  return { at, ends: [p, q] }
}

const closedPolygons = (polygons) => polygons.map((polygon) => polygon.map(closed))

/**
 * Everything a measured point can snap to, and who owns it.
 *
 * The other chips of a stack are snapped to as well: their metal, their ground plane with its gaps, and their outline.
 * They belong to no part of this chip, so nothing of theirs is moved by a measured length.
 *
 * @param {object} design The built design JSON (mm).
 * @param {object} instances The build's instances by id, each with its `ports`.
 * @param {number[]|null} chip The chip rectangle [x0, y0, x1, y1] (mm).
 * @param {number[][]} [guidePoints=[]] Extra snap points, such as path waypoints and lead tips.
 * @param {object[]} [others=[]] The other chips of a stack in this chip's frame, as the X-ray data: `parts`, `metal`,
 *   `junctions` and `ground` (lists of shapes, each a list of polygons) and `outline` (a ring).
 * @param {object[]} [hardstops=[]] [{ id, lx, ly, size, shape }] in this chip's frame.
 * @returns {object} { shapes, pins, corners, vertices, segments, others } for `snapPoint` and `ownerAt`. `others` is
 *   the chip outline and the other chips' geometry, which is snapped to but owned by no component here.
 */
export function buildTargets(design, instances, chip, guidePoints = [], others = [], hardstops = []) {
  const shapes = []
  for (const shape of design?.shapes ?? []) {
    if (shape.helper || !shape.polygons?.length) continue
    shapes.push({
      component: shape.component,
      polygons: closedPolygons(shape.polygons),
      lines: [],
      ...(shape.cuts_metal ? { cutsMetal: true } : {}),
    })
  }
  // Hardstops are not in the built shapes, but their edges snap too, and a point on one belongs to it.
  for (const hardstop of hardstops ?? []) {
    shapes.push({ component: hardstop.id, polygons: [[closed(markerOutline(hardstop))]], lines: [] })
  }

  const pins = []
  for (const [id, info] of Object.entries(instances ?? {})) {
    for (const port of info.ports ?? []) pins.push({ owner: id, at: [port.x, port.y] })
  }

  let chipRing = null
  if (chip) chipRing = [[[chip[0], chip[1]], [chip[2], chip[1]], [chip[2], chip[3]], [chip[0], chip[3]], [chip[0], chip[1]]]]
  const extra = chipRing ? [chipRing] : []
  for (const other of others ?? []) {
    // The other chip's components, metal and gaps: a point on one of their edges is on that component.
    for (const part of other.parts ?? []) {
      shapes.push({ component: part.component, polygons: closedPolygons(part.polygons), lines: [], chip: other.chip })
    }
    if (other.outline?.length) extra.push([closed(other.outline)])
    // Junctions are on their own layer, kept apart from the metal for drawing.
    for (const shape of [...(other.metal ?? []), ...(other.junctions ?? []), ...(other.ground ?? [])]) {
      for (const polygon of shape) extra.push(polygon.map(closed))
    }
  }

  // The corners that rounded corners round off snap too, and belong to their shape. The other chips' have no owner.
  const corners = []
  for (const shape of shapes) {
    for (const polygon of shape.polygons) {
      for (const ring of polygon) {
        for (const corner of roundedCorners(ring)) corners.push({ owner: shape.component, ...corner })
      }
    }
  }
  for (const polygon of extra) {
    for (const ring of polygon) {
      for (const corner of roundedCorners(ring)) corners.push({ owner: null, ...corner })
    }
  }

  const snapPoints = [...pins.map((pin) => pin.at), ...guidePoints, ...corners.map((corner) => corner.at)]
  return {
    shapes,
    pins,
    corners,
    vertices: collectVertices([...shapes, { polygons: extra, lines: [] }], snapPoints),
    segments: collectSegments(shapes, extra),
    others: extra,
  }
}

// A marker's outline: its square, or the BUMP_VERTICES-gon of its circle, as a bump becomes geometry.
function markerOutline({ lx, ly, size, shape }) {
  const r = size / 2
  if (shape === 'round') {
    return Array.from({ length: BUMP_VERTICES }, (_, k) => [
      lx + r * Math.cos((2 * Math.PI * k) / BUMP_VERTICES),
      ly + r * Math.sin((2 * Math.PI * k) / BUMP_VERTICES),
    ])
  }
  return [[lx - r, ly - r], [lx + r, ly - r], [lx + r, ly + r], [lx - r, ly + r]]
}

/**
 * Snaps a world point like the Simulate tab's ruler.
 *
 * @param {number[]} world The point [x, y] (mm).
 * @param {object} targets From `buildTargets`.
 * @param {object} options
 * @param {number} options.radius Snap radius (mm).
 * @param {object|null} [options.start=null] The ruler's first point, for the Shift lock.
 * @param {boolean} [options.ortho=false] Whether Shift locks the second point horizontal or vertical.
 * @returns {object} The snapped point, as `snapMeasurePoint` gives it.
 */
export function snapPoint(world, targets, { radius, start = null, ortho = false }) {
  return snapMeasurePoint({ x: world[0], y: world[1] }, { vertices: targets.vertices, segments: targets.segments, radius, start, ortho })
}

/**
 * The component a point belongs to.
 *
 * That is the component whose outline or pin is within `tol` of the point, or else the one the point lies inside. A
 * cut-out through another component's metal, such as a junction's (`cutsMetal`), leaves its outline in that metal
 * too. On such an edge the cut-out's component wins.
 *
 * @param {object} targets From `buildTargets`.
 * @param {{x: number, y: number}} p The point (mm).
 * @param {number} tol Capture distance (mm).
 * @returns {string|null} The component id, or null for the chip or empty space.
 */
export function ownerAt(targets, p, tol) {
  const point = [p.x, p.y]
  let best = null
  let bestDistance = tol
  let bestCutsMetal = false
  for (const shape of targets.shapes) {
    for (const polygon of shape.polygons) {
      for (const ring of polygon) {
        for (let i = 0; i < ring.length - 1; i++) {
          const distance = distToSegment(point, ring[i], ring[i + 1])
          const isTie = Math.abs(distance - bestDistance) <= 1e-9
          if (distance < bestDistance - 1e-9 || (isTie && shape.cutsMetal && !bestCutsMetal)) {
            [best, bestDistance, bestCutsMetal] = [shape.component, distance, Boolean(shape.cutsMetal)]
          }
        }
      }
    }
  }
  for (const pin of targets.pins) {
    const distance = Math.hypot(p.x - pin.at[0], p.y - pin.at[1])
    if (distance < bestDistance) [best, bestDistance] = [pin.owner, distance]
  }
  // The corner a rounded corner rounds off belongs to its shape, though it lies off the outline.
  for (const corner of targets.corners ?? []) {
    const distance = Math.hypot(p.x - corner.at[0], p.y - corner.at[1])
    if (distance < bestDistance) [best, bestDistance] = [corner.owner, distance]
  }
  if (best) return best

  // A point on the chip outline or on another chip's edge was measured to that edge. It belongs to no component here,
  // not even the one whose pocket it happens to lie in.
  for (const polygon of targets.others ?? []) {
    for (const ring of polygon) {
      for (let i = 0; i < ring.length - 1; i++) {
        if (distToSegment(point, ring[i], ring[i + 1]) < tol) return null
      }
    }
  }
  for (const shape of targets.shapes) {
    for (const polygon of shape.polygons) {
      if (polygon[0] && pointInPolygon(point, polygon[0])) return shape.component
    }
  }
  return null
}

/**
 * How far to move a component so the ruler a to b becomes `length` long.
 *
 * @param {number[]} a The ruler's first end [x, y] (mm).
 * @param {number[]} b The ruler's second end [x, y] (mm).
 * @param {'a'|'b'} side The end that belongs to the component being moved.
 * @param {number} length The wanted length (mm).
 * @returns {number[]} The move [dx, dy] (mm).
 */
export function moveDelta(a, b, side, length) {
  const distance = Math.hypot(b[0] - a[0], b[1] - a[1])
  const [ux, uy] = distance > 0 ? [(b[0] - a[0]) / distance, (b[1] - a[1]) / distance] : [1, 0]
  const change = side === 'b' ? length - distance : distance - length
  // Adding 0 turns -0 into 0.
  return [ux * change + 0, uy * change + 0]
}

/**
 * How far to move a component so only the x or only the y distance of the ruler a to b becomes `length`.
 *
 * The other distance stays as it is. The sign of the distance is kept, or reversed with `flip`, which puts b on the
 * other side of a.
 *
 * @param {number[]} a The ruler's first end [x, y] (mm).
 * @param {number[]} b The ruler's second end [x, y] (mm).
 * @param {'a'|'b'} side The end that belongs to the component being moved.
 * @param {number} length The wanted distance (mm).
 * @param {'x'|'y'} axis The distance to set.
 * @param {boolean} [flip=false] Whether to reverse the direction.
 * @returns {number[]} The move [dx, dy] (mm).
 */
export function axisDelta(a, b, side, length, axis, flip = false) {
  const ruler = [b[0] - a[0], b[1] - a[1]]
  const index = axis === 'x' ? 0 : 1
  const sign = (ruler[index] < 0 ? -1 : 1) * (flip ? -1 : 1)
  // How much the vector b - a changes along the axis.
  const change = sign * length - ruler[index]
  const delta = [0, 0]
  delta[index] = side === 'b' ? change : -change
  return [delta[0] + 0, delta[1] + 0]
}

/**
 * Which of the ruler's two components can be moved, and why not otherwise.
 *
 * @param {object} ruler The ruler, with `a.owner` and `b.owner`.
 * @param {object} state
 * @param {Set<string>} state.ids The placed component ids.
 * @param {Set<string>} state.locked The locked component ids.
 * @param {Set<string>} state.placed The ids positioned by a connection.
 * @returns {{side: string, id: string|null, reason: string|null}[]} One entry per end. `reason` is null when movable.
 */
export function moveOptions(ruler, { ids, locked, placed }) {
  const owners = [ruler.a.owner, ruler.b.owner]
  const isSameComponent = owners[0] && owners[0] === owners[1]
  return ['a', 'b'].map((side, i) => {
    const id = owners[i]
    let reason = null
    if (!id) reason = 'not on a component'
    else if (isSameComponent) reason = 'both ends are on the same component'
    else if (!ids.has(id)) reason = 'not a placed component'
    else if (locked.has(id)) reason = 'locked'
    else if (placed.has(id)) reason = 'positioned by its connection'
    return { side, id, reason }
  })
}

// --- Underbump sizes -----------------------------------------------------------------------------------------------
// A ruler across a bump's underbump square, edge to opposite edge or along a side, sets that square's size for every
// bump of the design, as if the square were a component with a size parameter. Across a merged group's rectangle it
// sets the group's margin in that direction: the rectangle grows or shrinks on both sides, never below its bumps'
// squares. A bump's own circle is fixed.

// How near the ruler's ends must be to the outline (mm). A round bump's polygon (BUMP_VERTICES of bumpRules.js sides) lies within this of its circle.
const UB_TOL = 2e-4

// mm to um, to 6 significant digits.
const um = (mm) => Number((mm * 1000).toPrecision(6))

const onRect = (p, r, tol) =>
  p[0] > r[0] - tol && p[0] < r[2] + tol && p[1] > r[1] - tol && p[1] < r[3] + tol &&
  Math.min(Math.abs(p[0] - r[0]), Math.abs(p[0] - r[2]), Math.abs(p[1] - r[1]), Math.abs(p[1] - r[3])) < tol

const onBump = (p, f, tol) => {
  if (f.shape === 'square') return onRect(p, [f.x - f.size / 2, f.y - f.size / 2, f.x + f.size / 2, f.y + f.size / 2], tol)
  return Math.abs(Math.hypot(p[0] - f.x, p[1] - f.y) - f.size / 2) < tol
}

/**
 * What a ruler across an underbump can set, as extra choices for the Smart and Cross measure box.
 *
 * The measured length is the x or y distance given by `axis`, or the straight length of a horizontal or vertical
 * ruler. A ruler with both ends on one bump's circle offers the bump, refused, because the bump is fixed.
 *
 * @param {number[]} a The ruler's first end [x, y] (mm), in the frame of the chip shown.
 * @param {number[]} b The ruler's second end [x, y] (mm).
 * @param {number|null} length The typed length (mm), null while it is not a number.
 * @param {'x'|'y'|null} axis The distance measured, or null for the ruler's own direction.
 * @param {object} geometry
 * @param {object[]} [geometry.underbumps=[]] [{ owner, members, middle, outer }], rectangles in this frame.
 * @param {object[]} [geometry.bumps=[]] [{ id, x, y, size, shape, pads }].
 * @param {number} [tol=UB_TOL] How near the ends must be to an outline (mm).
 * @returns {object[]} [{ side, id, label, pad, reason, hint }], where `pad` is { kind: 'pads', key: 'middle', value }
 *   for the UBM square under every bump or { kind: 'margin', group, key: 'margin_x' | 'margin_y', value } for a merged
 *   group's margin, all in mm.
 */
export function underbumpOptions(a, b, length, axis, { underbumps = [], bumps = [] }, tol = UB_TOL) {
  const circle = bumps.find((f) => onBump(a, f, tol) && onBump(b, f, tol))
  if (circle) {
    const what = `${um(circle.size)} µm ${circle.shape === 'square' ? 'square' : 'circle'}`
    return [{
      side: `ub:${circle.id}:bump`,
      id: circle.id,
      label: `${circle.id}: the bump itself`,
      reason: `a bump is a fixed ${what}: set its underbump squares instead`,
    }]
  }
  const ruler = [b[0] - a[0], b[1] - a[1]]
  const direction = axis ?? axisOf(ruler)
  if (!direction) return []
  const index = direction === 'x' ? 0 : 1
  const extent = Math.abs(ruler[index])
  const byId = new Map(bumps.map((f) => [f.id, f]))
  const options = []
  for (const underbump of underbumps) {
    const layer = 'middle'
    const rect = underbump[layer]
    const size = rect[index + 2] - rect[index]
    if (Math.abs(extent - size) > tol || !onRect(a, rect, tol) || !onRect(b, rect, tol)) continue
    if (underbump.members.length === 1) {
      options.push(padSizeOption(underbump, layer, size, length))
    } else {
      options.push(groupMarginOption(underbump, layer, size, length, direction, index, byId))
    }
  }
  return options.filter((option, n) => options.findIndex((other) => other.side === option.side) === n)
}

/** The choice that sets the UBM square of every bump from a ruler across one bump's square. */
function padSizeOption(underbump, layer, size, length) {
  const reason = length !== null && !(length > 0) ? 'a square must be larger than nothing' : null
  return {
    side: `ub:pads:${layer}`,
    id: underbump.owner,
    label: 'UBM square of every bump',
    pad: { kind: 'pads', key: layer, value: length },
    reason,
    hint: length === null ? null : `${um(size)} → ${um(length)} µm`,
  }
}

/** The choice that sets a merged group's margin from a ruler across its rectangle. */
function groupMarginOption(underbump, layer, size, length, direction, index, byId) {
  // Without margins, the group's rectangle is the bounding box of its members' squares.
  const members = underbump.members.map((m) => byId.get(m)).filter(Boolean)
  const squareSide = members[0]?.pads?.[layer]
  let tight = size
  if (members.length && squareSide) {
    const coordinates = members.map((f) => (index ? f.y : f.x))
    tight = Math.max(...coordinates) - Math.min(...coordinates) + squareSide
  }
  const key = direction === 'x' ? 'margin_x' : 'margin_y'
  const currentMargin = (size - tight) / 2
  const margin = length === null ? null : Math.round(((length - tight) / 2) * 1e7) / 1e7
  const reason = margin !== null && margin < -1e-9 ? `smaller than the squares of its bumps (at least ${um(tight)} µm)` : null
  return {
    side: `ub:${underbump.owner}:${key}`,
    id: underbump.owner,
    label: `${underbump.owner}: merged UBM rectangle, ${direction === 'x' ? 'width' : 'height'} (its ${direction} margin)`,
    pad: { kind: 'margin', group: underbump.owner, key, value: margin === null ? null : Math.max(0, margin) },
    reason,
    hint: margin === null ? null : `margin ${um(Math.max(0, currentMargin))} → ${um(Math.max(0, margin))} µm each side`,
  }
}

/**
 * A typed length in mm.
 *
 * @param {string} text A bare number is in um. The suffixes "um", "µm" and "mm" are understood.
 * @returns {number|null} The length (mm), or null when unusable or negative.
 */
export function parseLength(text) {
  const match = String(text).trim().match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(um|µm|μm|mm)?$/i)
  if (!match) return null
  const unitMm = match[2]?.toLowerCase() === 'mm' ? 1 : 1e-3
  const value = Number(match[1]) * unitMm
  return Number.isFinite(value) && value >= 0 ? value : null
}

// --- Dimensions that stay ------------------------------------------------------------------------------------------
// A length set with Smart measure is kept as a dimension. A horizontal or vertical one fixes only that direction, the
// x or the y distance, so a later move at right angles to it leaves it alone. Any other one fixes the straight-line
// distance.

// A ruler this close (mm) to horizontal or vertical counts as one.
const AXIS_TOL = 5e-4

/**
 * The axis a ruler vector lies along.
 *
 * @param {number[]} w The ruler vector [dx, dy] (mm).
 * @returns {'x'|'y'|null} 'x' for horizontal, 'y' for vertical, null for slanted or zero length.
 */
export function axisOf(w) {
  if (Math.abs(w[0]) < AXIS_TOL && Math.abs(w[1]) < AXIS_TOL) return null
  if (Math.abs(w[1]) < AXIS_TOL) return 'x'
  if (Math.abs(w[0]) < AXIS_TOL) return 'y'
  return null
}

/**
 * The direction a length that was set keeps.
 *
 * It is the ruler's direction after the change or, when that has no length (a gap set to 0), as it was measured. So a
 * vertical ruler set to 0 fixes the y distance, not the x one.
 *
 * @param {number[]} after The ruler vector after the change (mm).
 * @param {number[]} before The ruler vector as measured (mm).
 * @returns {'x'|'y'|null} The axis, or null for the straight length.
 */
export function dimensionAxis(after, before) {
  const axis = axisOf(after)
  if (axis) return axis
  if (Math.hypot(after[0], after[1]) < AXIS_TOL) return axisOf(before)
  return null
}

/**
 * What a dimension fixes.
 *
 * @param {number[]} w The ruler vector (mm).
 * @param {'x'|'y'|null} axis The dimension's axis.
 * @returns {number} The x or y distance for an axis dimension, the length otherwise (mm).
 */
export function dimensionValue(w, axis) {
  if (axis === 'x') return Math.abs(w[0])
  if (axis === 'y') return Math.abs(w[1])
  return Math.hypot(w[0], w[1])
}

/**
 * The first dimension that moving a component would change.
 *
 * A dimension inside one component, or between two components that move together, does not change.
 *
 * @param {object[]} dims [{ a: [x, y], b: [x, y], ownerA, ownerB, axis }] at current positions.
 * @param {string|Set<string>} id The component moved, or a selection of components moved together.
 * @param {number[]} delta The move [dx, dy] (mm).
 * @returns {{dim: object, value: number}|null} The dimension and its current value (mm), or null when none would change.
 */
export function conflictingDimension(dims, id, delta) {
  const isMoved = (owner) => (typeof id === 'string' ? owner === id : Boolean(owner) && id.has(owner))
  for (const dim of dims) {
    if (isMoved(dim.ownerA) === isMoved(dim.ownerB)) continue
    const ruler = [dim.b[0] - dim.a[0], dim.b[1] - dim.a[1]]
    const sign = isMoved(dim.ownerB) ? 1 : -1
    const after = [ruler[0] + sign * delta[0], ruler[1] + sign * delta[1]]
    const before = dimensionValue(ruler, dim.axis)
    if (Math.abs(dimensionValue(after, dim.axis) - before) > AXIS_TOL) return { dim, value: before }
  }
  return null
}
