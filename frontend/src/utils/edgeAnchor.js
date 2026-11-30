// Edge snaps: a pin held on an edge of another component.
//
// The edge is found again from that component's geometry at every build, following the backend's
// services/layout/edge_anchor.py. The connection's first end is { instance, port: 'edge:<element>' } and its
// params.edge says which edge, in that component's own frame (unrotated, unmirrored):
//
//   element  the polygon's element name
//   angle    the direction the edge faces out of the polygon (degrees)
//   level    which line of edges facing that way, 0 being the outermost
//   piece    which stretch of edge on that line
//   along    distance (mm) from the middle of that stretch
import { DEFAULT_UNIT_UM } from './gdsGrid.js'
import { roundNm } from './round.js'

export const EDGE_PREFIX = 'edge:'
export const isEdgePort = (port) => typeof port === 'string' && port.startsWith(EDGE_PREFIX)
export const edgePort = (element) => `${EDGE_PREFIX}${element}`

// Edges whose normal is within this angle (degrees) of the wanted direction face that way.
const ANGLE_TOL_DEG = 0.5
// Edges whose offsets differ by less than this (mm) lie on one line.
const LINE_TOL = 1e-7

const rad = (deg) => (deg * Math.PI) / 180

const dot = (a, b) => a[0] * b[0] + a[1] * b[1]

/** The outward unit normal and the unit tangent (normal turned +90 degrees) of an edge facing `angle` degrees. */
const frameOfAngle = (angle) => {
  const normal = [Math.cos(rad(angle)), Math.sin(rad(angle))]
  return { normal, tangent: [-normal[1], normal[0]] }
}

/**
 * A design point in a component's own frame.
 *
 * @param {{x: number, y: number, rotation?: number, mirror?: boolean}} pose The component's placement. A mirrored
 *   component is flipped across its own x axis, then turned.
 * @param {number[]} point [x, y] in the design (mm).
 * @returns {number[]} [x, y] in the component's frame (mm).
 */
export function toLocal(pose, [x, y]) {
  const angle = rad(pose.rotation ?? 0)
  const dx = x - pose.x
  const dy = y - pose.y
  const localX = dx * Math.cos(angle) + dy * Math.sin(angle)
  const localY = -dx * Math.sin(angle) + dy * Math.cos(angle)
  return pose.mirror ? [localX, -localY] : [localX, localY]
}

/**
 * A point of a component's own frame in the design.
 *
 * @param {{x: number, y: number, rotation?: number, mirror?: boolean}} pose The component's placement.
 * @param {number[]} point [x, y] in the component's frame (mm).
 * @param {boolean} [direction=false] Treat the point as a direction: rotate and mirror it, but do not translate.
 * @returns {number[]} [x, y] in the design (mm).
 */
export function toWorld(pose, [lx, ly], direction = false) {
  const unmirroredY = pose.mirror ? -ly : ly
  const angle = rad(pose.rotation ?? 0)
  const x = lx * Math.cos(angle) - unmirroredY * Math.sin(angle)
  const y = lx * Math.sin(angle) + unmirroredY * Math.cos(angle)
  return direction ? [x, y] : [x + pose.x, y + pose.y]
}

const signedArea = (ring) => ring.reduce((sum, p, i) => {
  const q = ring[(i + 1) % ring.length]
  return sum + p[0] * q[1] - q[0] * p[1]
}, 0) / 2

const openRing = (ring) => {
  const points = ring.map((p) => [Number(p[0]), Number(p[1])])
  const [first, last] = [points[0], points.at(-1)]
  return points.length > 1 && first[0] === last[0] && first[1] === last[1] ? points.slice(0, -1) : points
}

/**
 * The edges of some polygons, with their outward normals.
 *
 * @param {number[][][][]} polygons Each polygon is [outer ring, holes...].
 * @returns {{p: number[], q: number[], n: number[]}[]} Each edge's ends and its unit normal pointing out of the
 *   material. A hole's edges face into the hole.
 */
export function edgesOf(polygons) {
  const edges = []
  for (const polygon of polygons) {
    polygon.forEach((rawRing, ringIndex) => {
      const ring = openRing(rawRing)
      if (ring.length < 3) return
      const isCounterClockwise = signedArea(ring) > 0
      const isOuter = ringIndex === 0
      const turnsRight = isOuter ? isCounterClockwise : !isCounterClockwise
      ring.forEach((p, i) => {
        const q = ring[(i + 1) % ring.length]
        const dx = q[0] - p[0]
        const dy = q[1] - p[1]
        const length = Math.hypot(dx, dy)
        if (length < 1e-12) return
        edges.push({ p, q, n: turnsRight ? [dy / length, -dx / length] : [-dy / length, dx / length] })
      })
    })
  }
  return edges
}

/**
 * The edges facing a direction, grouped by line, outermost first, as edge_anchor.levels in the backend.
 *
 * With no edge facing that way, the single line through the outermost corners in that direction is returned.
 *
 * @param {number[][][][]} polygons The component's polygons in its own frame.
 * @param {number} angle The direction (degrees).
 * @returns {{offset: number, pieces: number[][]}[]} Each line's offset along the direction (mm) and its merged stretches
 *   [lo, hi] along the tangent (mm).
 */
export function levels(polygons, angle) {
  const { normal, tangent } = frameOfAngle(angle)
  const cosTol = Math.cos(rad(ANGLE_TOL_DEG))
  const edges = edgesOf(polygons)
  const facing = edges.filter((e) => dot(e.n, normal) >= cosTol).map((e) => {
    const [a, b] = [dot(e.p, tangent), dot(e.q, tangent)]
    return [(dot(e.p, normal) + dot(e.q, normal)) / 2, Math.min(a, b), Math.max(a, b)]
  })
  if (!facing.length) {
    if (!edges.length) return []
    const corners = edges.map((e) => [dot(e.p, normal), dot(e.p, tangent)])
    const outermost = Math.max(...corners.map((c) => c[0]))
    const along = corners.filter((c) => c[0] > outermost - LINE_TOL).map((c) => c[1])
    return [{ offset: outermost, pieces: [[Math.min(...along), Math.max(...along)]] }]
  }

  facing.sort((a, b) => b[0] - a[0])
  const lines = []
  for (const [offset, lo, hi] of facing) {
    if (lines.length && lines.at(-1).offset - offset < LINE_TOL) lines.at(-1).spans.push([lo, hi])
    else lines.push({ offset, spans: [[lo, hi]] })
  }
  return lines.map((line) => ({ offset: line.offset, pieces: mergeSpans(line.spans) }))
}

/** Sorts spans [lo, hi] and merges those that touch or overlap within LINE_TOL. Sorts `spans` in place. */
function mergeSpans(spans) {
  const pieces = []
  for (const [lo, hi] of spans.sort((a, b) => a[0] - b[0])) {
    const last = pieces.at(-1)
    if (pieces.length && lo <= last[1] + LINE_TOL) last[1] = Math.max(last[1], hi)
    else pieces.push([lo, hi])
  }
  return pieces
}

/**
 * Where an edge spec lies on a component's polygons, in its own frame.
 *
 * @param {number[][][][]} polygons The component's polygons in its own frame.
 * @param {object} edge The edge spec from params.edge.
 * @returns {{point: number[], normal: number[], width: number}|null} The point, the outward normal and the stretch's
 *   width (mm), or null when the edge is gone.
 */
export function pointOf(polygons, edge) {
  const lines = levels(polygons, edge.angle)
  const line = lines[edge.level ?? 0]
  if (!line) return null
  const [lo, hi] = line.pieces[Math.min(edge.piece ?? 0, line.pieces.length - 1)]
  const normal = [Math.cos(rad(edge.angle)), Math.sin(rad(edge.angle))]
  const along = (lo + hi) / 2 + (edge.along ?? 0)
  return {
    point: [line.offset * normal[0] - along * normal[1], line.offset * normal[1] + along * normal[0]],
    normal,
    width: hi - lo,
  }
}

/**
 * Like `nearestEdge`, with the direction the edge faces out of its polygon.
 *
 * @param {object[]} shapes Shapes with `polygons`, in the design's frame.
 * @param {number[]} world The point [x, y] (mm).
 * @param {number} tol The largest distance (mm).
 * @returns {{d: number, shape: object, p: number[], q: number[], n: number[]}|null} The nearest edge, or null.
 */
export function nearestFacedEdge(shapes, world, tol) {
  let best = null
  for (const shape of shapes) {
    for (const edge of edgesOf(shape.polygons ?? [])) {
      const dx = edge.q[0] - edge.p[0]
      const dy = edge.q[1] - edge.p[1]
      const lengthSquared = dx * dx + dy * dy
      const s = lengthSquared ? Math.max(0, Math.min(1, ((world[0] - edge.p[0]) * dx + (world[1] - edge.p[1]) * dy) / lengthSquared)) : 0
      const distance = Math.hypot(edge.p[0] + s * dx - world[0], edge.p[1] + s * dy - world[1])
      if (distance <= tol && (!best || distance < best.d)) best = { d: distance, shape, p: edge.p, q: edge.q, n: edge.n }
    }
  }
  return best
}

/**
 * The nearest edge to a point among some shapes.
 *
 * @param {object[]} shapes Shapes with `polygons`, in the design's frame.
 * @param {number[]} world The point [x, y] (mm).
 * @param {number} tol The largest distance (mm).
 * @returns {{d: number, shape: object, p: number[], q: number[]}|null} The nearest edge in the design's frame, or null.
 */
export function nearestEdge(shapes, world, tol) {
  const hit = nearestFacedEdge(shapes, world, tol)
  if (!hit) return null
  const { n: _n, ...edge } = hit
  return edge
}

/**
 * The edge spec of a click on an edge of a shape.
 *
 * @param {object} shape The clicked shape, in the design's frame, with its `element` and `polygons`.
 * @param {object} pose The placement of the shape's component.
 * @param {number[]} p The edge's first end [x, y] (mm, design frame).
 * @param {number[]} q The edge's second end [x, y] (mm, design frame).
 * @param {number[]} world The click [x, y] (mm, design frame).
 * @param {number} [magnet=0] Within this distance (mm) of the stretch's middle the click snaps to the middle (along 0).
 * @param {number} [unitUm=DEFAULT_UNIT_UM] The design's GDS unit (um), which `along` is rounded to.
 * @returns {{edge: object, point: number[], normal: number[]}|null} The edge spec, and the point and normal in the
 *   design's frame, or null when the edge is not found.
 */
export function edgeAt(shape, pose, p, q, world, magnet = 0, unitUm = DEFAULT_UNIT_UM) {
  const local = (shape.polygons ?? []).map((polygon) => polygon.map((ring) => ring.map((point) => toLocal(pose, point))))
  const [localP, localQ, localClick] = [toLocal(pose, p), toLocal(pose, q), toLocal(pose, world)]
  const hit = edgesOf(local).find(
    (e) => Math.hypot(e.p[0] - localP[0], e.p[1] - localP[1]) < 1e-9 && Math.hypot(e.q[0] - localQ[0], e.q[1] - localQ[1]) < 1e-9,
  )
  if (!hit) return null

  const angle = Math.round(((Math.atan2(hit.n[1], hit.n[0]) * 180) / Math.PI + 360) % 360 * 1e6) / 1e6
  const { normal, tangent } = frameOfAngle(angle)
  const offset = (dot(hit.p, normal) + dot(hit.q, normal)) / 2
  const span = [dot(hit.p, tangent), dot(hit.q, tangent)].sort((a, b) => a - b)
  const lines = levels(local, angle)
  const level = lines.findIndex((line) => Math.abs(line.offset - offset) < 1e-6)
  if (level < 0) return null

  const piece = Math.max(0, lines[level].pieces.findIndex(([lo, hi]) => lo <= span[0] + 1e-6 && hi >= span[1] - 1e-6))
  const [lo, hi] = lines[level].pieces[piece]
  const middle = (lo + hi) / 2
  const at = Math.max(lo, Math.min(hi, dot(localClick, tangent)))
  const along = Math.abs(at - middle) <= magnet ? 0 : roundNm(at - middle, unitUm)
  const edge = { element: shape.element, angle, level, piece, along }
  const spot = pointOf(local, edge)
  return { edge, point: toWorld(pose, spot.point), normal: toWorld(pose, spot.normal, true) }
}
