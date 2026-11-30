// Picking and snapping on the Component Builder's canvas.
//
// These are pure functions of the evaluated geometry (micrometers) and the zoom (pixels per micrometer). The canvas
// turns a mouse position into a world point and asks what is there.

import { bridgeTouches } from '../sketch/solve.js'
import { twiceArea } from '../sketch/ops.js'
import { distToSegment, pointInPolygon } from '../utils/plane.js'

export { distToSegment, pointInPolygon }

// Edges shorter than this (micrometers) make a corner degenerate.
const MIN_EDGE_LENGTH = 1e-12
// Corner angles (radians) this close to 0 or pi are not corners.
const STRAIGHT_ANGLE_TOL = 1e-6
// Least distance (pixels) between a corner and its grip, so the grip stays clear of the vertex handle.
const GRIP_MIN_PX = 18
// Shapes whose areas differ by less than this (square micrometers) count as the same size when picking.
const AREA_TIE_TOL = 1e-9
// Placement matrices with a smaller determinant cannot be inverted.
const SINGULAR_DET = 1e-12

/**
 * Describes the corner at a vertex of a polygon or path.
 *
 * @param {number[][]} points the outline's points in micrometers
 * @param {number} index the vertex
 * @param {boolean} closed true for a polygon, false for a path
 * @returns {{p: number[], theta: number, bisector: number[], la: number, lb: number} | null} the vertex, its interior
 *   angle (radians), the unit vector from the vertex into the shape along the bisector, and the lengths of the two
 *   edges. Null for the ends of a path and for degenerate corners.
 */
export function cornerInfo(points, index, closed) {
  const n = points.length
  if (n < 3 || (!closed && (index === 0 || index === n - 1))) return null
  const p = points[index]
  const a = points[(index - 1 + n) % n]
  const b = points[(index + 1) % n]
  const la = Math.hypot(a[0] - p[0], a[1] - p[1])
  const lb = Math.hypot(b[0] - p[0], b[1] - p[1])
  if (la < MIN_EDGE_LENGTH || lb < MIN_EDGE_LENGTH) return null
  const ua = [(a[0] - p[0]) / la, (a[1] - p[1]) / la]
  const ub = [(b[0] - p[0]) / lb, (b[1] - p[1]) / lb]
  const theta = Math.acos(Math.max(-1, Math.min(1, ua[0] * ub[0] + ua[1] * ub[1])))
  if (theta < STRAIGHT_ANGLE_TOL || theta > Math.PI - STRAIGHT_ANGLE_TOL) return null
  const mx = ua[0] + ub[0]
  const my = ua[1] + ub[1]
  const ml = Math.hypot(mx, my)
  return { p, theta, bisector: [mx / ml, my / ml], la, lb }
}

/** Distance along the bisector from a corner to the apex of its fillet, or to the middle of its chamfer's cut. */
function cornerApex(theta, radius, chamfer) {
  if (radius > 0) return radius * (1 / Math.sin(theta / 2) - 1)
  if (chamfer > 0) return chamfer * Math.cos(theta / 2)
  return 0
}

/**
 * Places a corner's grip on the bisector.
 *
 * The grip sits at the fillet's apex, or at the middle of a chamfer's cut when there is one, or `minDistance` from the
 * corner if that is farther.
 *
 * @param {object} info the corner, from cornerInfo
 * @param {number} radius the fillet radius in micrometers
 * @param {number} minDistance least distance from the corner in micrometers
 * @param {number} [chamfer=0] the chamfer's distance along the edges in micrometers
 * @returns {number[]} the grip position [x, y] in micrometers
 */
export function gripPosition(info, radius, minDistance, chamfer = 0) {
  const distance = Math.max(cornerApex(info.theta, radius, chamfer), minDistance)
  return [info.p[0] + info.bisector[0] * distance, info.p[1] + info.bisector[1] * distance]
}

/**
 * Projects a cursor onto a corner's bisector.
 *
 * @param {object} info the corner, from cornerInfo
 * @param {number[]} cursor the cursor [x, y] in micrometers
 * @returns {number} distance from the corner along the bisector in micrometers; cursors behind the corner give 0
 */
export function apexDistance(info, cursor) {
  return Math.max(0, (cursor[0] - info.p[0]) * info.bisector[0] + (cursor[1] - info.p[1]) * info.bisector[1])
}

const nearest = (list, p, tol) => {
  let best = null
  for (const item of list) {
    const d = Math.hypot(p[0] - item.at[0], p[1] - item.at[1])
    if (d <= tol && (best === null || d < best.d)) best = { ...item, d }
  }
  return best
}

/** The evaluated points of a shape's vertices, or null when the shape has no vertices or one is not evaluated. */
function shapePoints(s, ev) {
  if (!s.points) return null // circles, connections and repeats have no corners
  const points = s.points.map((pt) => ev.points[pt.id])
  if (points.some((q) => !q)) return null
  return points
}

/** The grips of the selected corners, each { type: 'grip', pid, at }. */
function cornerGrips(defn, ev, scale, selected) {
  const grips = []
  for (const s of defn.shapes) {
    const points = shapePoints(s, ev)
    if (!points) continue
    s.points.forEach((pt, i) => {
      if (!selected.points.has(pt.id)) return
      const info = cornerInfo(points, i, s.kind === 'polygon')
      if (!info) return
      const radius = Number(ev.corner?.[pt.id]?.fillet ?? 0)
      const chamfer = Number(ev.corner?.[pt.id]?.chamfer ?? 0)
      const at = gripPosition(info, radius, GRIP_MIN_PX / scale, radius > 0 ? 0 : chamfer)
      grips.push({ type: 'grip', pid: pt.id, at })
    })
  }
  return grips
}

/** Where each selected connection leaves its circles, each { end, at, sid }. */
function selectedBridgeEnds(ev, selected) {
  const ends = []
  for (const s of ev.shapes) {
    if (s.kind !== 'bridge' || !selected.shapes?.has(s.id)) continue
    for (const touch of bridgeTouches(s.polygon)) ends.push({ ...touch, sid: s.id })
  }
  return ends
}

/** Every vertex handle: each polygon or path point, and a circle's rim and center handles. */
function vertexHandles(defn, ev) {
  const outlineById = new Map(ev.shapes.map((s) => [s.id, s]))
  const handles = []
  for (const s of defn.shapes) {
    if (s.kind === 'circle') {
      const circle = outlineById.get(s.id)
      if (circle) {
        handles.push(
          { type: 'vertex', pid: null, sid: s.id, at: [circle.cx + circle.r, circle.cy], circle: 'radius' },
          { type: 'vertex', pid: null, sid: s.id, at: [circle.cx, circle.cy], circle: 'center' },
        )
      }
      continue
    }
    if (!s.points) continue
    for (const pt of s.points) {
      if (ev.points[pt.id]) handles.push({ type: 'vertex', pid: pt.id, sid: s.id, at: ev.points[pt.id] })
    }
  }
  return handles
}

/** The side nearest `p` within `tol`, as { type: 'edge', sid, index, d }, or null. */
function nearestEdge(defn, ev, p, tol) {
  let edge = null
  for (const s of defn.shapes) {
    const points = shapePoints(s, ev)
    if (!points) continue
    const sideCount = s.kind === 'polygon' ? points.length : points.length - 1
    for (let i = 0; i < sideCount; i++) {
      const d = distToSegment(p, points[i], points[(i + 1) % points.length])
      if (d <= tol && (edge === null || d < edge.d)) edge = { type: 'edge', sid: s.id, index: i, d }
    }
  }
  return edge
}

/** Maps world point `p` back through an attachment site's placement matrix, or returns null for a singular one. */
function undoPlacement(matrix, p) {
  const m = matrix
  const det = m[0] * m[3] - m[1] * m[2]
  if (Math.abs(det) < SINGULAR_DET) return null
  const x = p[0] - m[4]
  const y = p[1] - m[5]
  return [(m[3] * x - m[1] * y) / det, (-m[2] * x + m[0] * y) / det]
}

/**
 * Picks the shape under `p`.
 *
 * Shapes nest (an island in the etch around it), so the smallest one under the point wins and every shape can be
 * picked; on a tie the topmost (last drawn) wins. A connection joining two circles overlaps them, so the circles are
 * picked first. A copy of a repeated shape picks the repeat, and a copy on another side of an attachment picks the
 * attachment.
 */
function pickShape(defn, ev, p, tol) {
  const onShape = (s, q) => {
    if (s.kind === 'path') {
      const line = defn.shapes.find((x) => x.id === s.id).points.map((pt) => ev.points[pt.id])
      if (line.some((point) => !point)) return false
      for (let i = 0; i < line.length - 1; i++) {
        if (distToSegment(q, line[i], line[i + 1]) <= Math.max(s.width / 2, tol)) return true
      }
      return false
    }
    return Boolean(s.polygon) && pointInPolygon(q, s.polygon)
  }
  const area = (s) => {
    const polygon = s.kind === 'repeat' ? ev.shapes.find((o) => o.id === s.of)?.polygon : s.polygon
    if (s.kind === 'path' || !polygon) return 0
    return Math.abs(twiceArea(polygon)) / 2
  }

  let best = null
  const bridgesLast = [...ev.shapes].reverse().sort((a, b) => (a.kind === 'bridge') - (b.kind === 'bridge'))
  for (const s of bridgesLast) {
    if (s.kind === 'attach') {
      // A copy on one of the other sides, drawn or ghost: undo that side's placement and look there.
      const parts = ev.shapes.filter((o) => o.template === s.id && o.kind !== 'repeat')
      const on = s.sites.slice(1).some((site) => {
        const q = undoPlacement(site.matrix, p)
        if (!q) return false
        return parts.some((o) => onShape(o, q))
      })
      const size = parts.reduce((total, o) => total + area(o), 0)
      if (on && (!best || size < best.a - AREA_TIE_TOL)) best = { sid: s.id, a: size }
      continue
    }
    let on
    if (s.kind === 'repeat') {
      const source = ev.shapes.find((o) => o.id === s.of)
      on = Boolean(source) && s.offsets.some(([dx, dy]) => onShape(source, [p[0] - dx, p[1] - dy]))
    } else {
      on = onShape(s, p)
    }
    if (!on) continue
    if (s.kind === 'bridge') {
      if (best) return { type: 'shape', sid: best.sid }
      return { type: 'shape', sid: s.id }
    }
    const a = area(s)
    if (!best || a < best.a - AREA_TIE_TOL) best = { sid: s.id, a }
  }
  if (best) return { type: 'shape', sid: best.sid }
  return null
}

/**
 * Finds what is under a world point.
 *
 * @param {object} defn the sketch definition
 * @param {object} ev the evaluation. `ev.corner` ({ pid: { fillet, chamfer } }, from evaluateDetailed) sets where a
 *   corner's grip sits.
 * @param {number[]} p the point [x, y] in micrometers
 * @param {number} scale pixels per micrometer
 * @param {{points: Set<string>, shapes: Set<string>}} [selected] the selection; only selected corners show a grip
 * @param {number} [tolPx=8] pick tolerance in pixels
 * @returns {object | null} the first hit in this priority: { type: 'grip', pid }, { type: 'bridge-end', sid, end },
 *   { type: 'vertex', pid, sid } (or { type: 'vertex', sid, circle } for a circle's handle), { type: 'pin', name },
 *   { type: 'edge', sid, index }, { type: 'shape', sid }; null when nothing is there
 */
export function hitTest(defn, ev, p, scale, selected = { points: new Set(), shapes: new Set() }, tolPx = 8) {
  const tol = tolPx / scale

  const grip = nearest(cornerGrips(defn, ev, scale, selected), p, tol)
  if (grip) return { type: 'grip', pid: grip.pid }

  // A selected connection's ends come before the circles' own handles, which can sit on the same rim.
  const bridgeEnd = nearest(selectedBridgeEnds(ev, selected), p, tol)
  if (bridgeEnd) return { type: 'bridge-end', sid: bridgeEnd.sid, end: bridgeEnd.end }

  const vertex = nearest(vertexHandles(defn, ev), p, tol)
  if (vertex) {
    if (vertex.circle) return { type: 'vertex', sid: vertex.sid, circle: vertex.circle }
    return { type: 'vertex', pid: vertex.pid, sid: vertex.sid }
  }

  for (const pin of ev.pins) {
    if (Math.hypot(p[0] - pin.x, p[1] - pin.y) <= tol) return { type: 'pin', name: pin.name }
  }

  const edge = nearestEdge(defn, ev, p, tol)
  if (edge) return { type: 'edge', sid: edge.sid, index: edge.index }

  return pickShape(defn, ev, p, tol)
}

/**
 * Chooses the resize cursor for dragging a side.
 *
 * A side moves along its normal, so a vertical side gets ew-resize, a horizontal one ns-resize, and a slanted one the
 * diagonal nearest its normal. Angles are taken on screen, where y points down.
 *
 * @param {object} defn the sketch definition
 * @param {object} ev the evaluation
 * @param {string} sid the shape
 * @param {number} index the side, from its start vertex
 * @returns {string} a CSS cursor name; 'move' when the side cannot be found
 */
export function edgeCursor(defn, ev, sid, index) {
  const points = defn.shapes.find((x) => x.id === sid)?.points
  if (!points?.[index]) return 'move'
  const a = ev.points[points[index].id]
  const b = ev.points[points[(index + 1) % points.length].id]
  if (!a || !b) return 'move'
  const deg = ((((Math.atan2(-(b[1] - a[1]), b[0] - a[0]) * 180) / Math.PI) % 180) + 180) % 180
  if (deg < 22.5 || deg >= 157.5) return 'ns-resize'
  if (deg < 67.5) return 'nesw-resize'
  if (deg < 112.5) return 'ew-resize'
  return 'nwse-resize'
}

/**
 * Snaps a world point to an existing vertex within `tolPx`, or else to the grid.
 *
 * @param {number[]} p the point [x, y] in micrometers
 * @param {object} ev the evaluation, whose `points` are the snap targets
 * @param {number} scale pixels per micrometer
 * @param {object} [options]
 * @param {number} [options.grid=0] grid pitch in micrometers; 0 turns grid snapping off
 * @param {boolean} [options.vertices=true] whether to snap to vertices
 * @param {number} [options.tolPx=10] vertex snap tolerance in pixels
 * @returns {{point: number[], to: 'vertex' | 'grid' | null, pid?: string}} the snapped point, what it snapped to, and
 *   the vertex id when it snapped to one
 */
export function snapPoint(p, ev, scale, { grid = 0, vertices = true, tolPx = 10 } = {}) {
  if (vertices) {
    const targets = Object.entries(ev.points).map(([pid, at]) => ({ pid, at }))
    const hit = nearest(targets, p, tolPx / scale)
    if (hit) return { point: [...hit.at], to: 'vertex', pid: hit.pid }
  }
  if (grid > 0) return { point: [Math.round(p[0] / grid) * grid, Math.round(p[1] / grid) * grid], to: 'grid' }
  return { point: [...p], to: null }
}

/** A "nice" grid pitch, at least 14 px apart (see niceStep in utils/plane.js). */
export { niceStep as niceGrid } from '../utils/plane.js'

/**
 * The points of a polygon or path being clicked, without the repeat that a double click's second click adds.
 *
 * @param {number[][]} pts The clicked points.
 * @returns {number[][]} `pts`, or without the last point when it has the same coordinates as the one before.
 */
export function withoutRepeatedLast(pts) {
  if (pts.length < 2) return pts
  const [x, y] = pts[pts.length - 1]
  const [x0, y0] = pts[pts.length - 2]
  return x === x0 && y === y0 ? pts.slice(0, -1) : pts
}
