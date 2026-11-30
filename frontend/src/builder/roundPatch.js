// The rounded corners of a boolean's result, for the canvas.
//
// The generated code rounds the result itself, because it knows the result's outline there (see _corner_patch in
// backend/services/sketch/codegen_metal.py). The canvas draws the result with SVG masks and never has that outline. It
// finds the two sides of the result that meet at the corner by probing the shapes the boolean combines: of the sides of
// those shapes that pass through the corner, it keeps the ones with the result on one hand and not on the other.

import { arcSweep } from '../sketch/corners.js'
import { distToSegment, pointInPolygon } from './hit.js'

// Two side directions closer than this (unit vectors) count as the same side.
const SAME_DIRECTION_TOL = 1e-6
// Angles (radians) this close to 0 or pi mean the two sides are in line, so there is no corner.
const STRAIGHT_ANGLE_TOL = 1e-6

const unit = ([x, y]) => {
  const length = Math.hypot(x, y)
  if (length > 0) return [x / length, y / length]
  return null
}

/** The four corners of the box a path segment from `a` to `b` covers at the given width. Null for a zero-length one. */
function segmentBox(a, b, width) {
  const direction = unit([b[0] - a[0], b[1] - a[1]])
  if (!direction) return null
  const n = [(-direction[1] * width) / 2, (direction[0] * width) / 2]
  return [[a[0] + n[0], a[1] + n[1]], [b[0] + n[0], b[1] + n[1]], [b[0] - n[0], b[1] - n[1]], [a[0] - n[0], a[1] - n[1]]]
}

/** The outlines of an evaluated shape in micrometers: a path as one box per segment, a repeat as its copies. */
function ringsOf(byId, s) {
  if (s.kind === 'boolean') {
    return [...s.a, ...s.b].flatMap((id) => {
      if (!byId.get(id)) return []
      return ringsOf(byId, byId.get(id))
    })
  }
  if (s.kind === 'repeat') {
    const source = byId.get(s.of)
    if (!source) return []
    return ringsOf(byId, source).flatMap((ring) => s.offsets.map(([dx, dy]) => ring.map(([x, y]) => [x + dx, y + dy])))
  }
  if (s.kind === 'path') {
    const boxes = []
    for (let i = 0; i + 1 < s.outline.length; i++) {
      const box = segmentBox(s.outline[i], s.outline[i + 1], s.width)
      if (box) boxes.push(box)
    }
    return boxes
  }
  if (s.polygon) return [s.polygon]
  return []
}

/** Combines whether a point is in the boolean's `a` and `b` shapes according to its operation. */
function combine(op, inA, inB) {
  if (op === 'union') return inA || inB
  if (op === 'subtract') return inA && !inB
  if (op === 'intersect') return inA && inB
  return inA !== inB
}

/**
 * Tells whether a point is in an evaluated shape.
 *
 * @param {object} ev the evaluation, with its `shapes`
 * @param {Map<string, object>} byId the evaluated shapes by id
 * @param {object} s the evaluated shape. A boolean applies its operation to the shapes it combines.
 * @param {number[]} q the point [x, y] in micrometers
 * @returns {boolean} true when the point is inside
 */
export function insideShape(ev, byId, s, q) {
  if (s.kind === 'boolean') {
    const insideAny = (ids) => ids.some((id) => byId.get(id) && insideShape(ev, byId, byId.get(id), q))
    const inA = insideAny(s.a)
    const inB = insideAny(s.b)
    return combine(s.op, inA, inB)
  }
  if (s.kind === 'repeat') {
    const source = byId.get(s.of)
    return Boolean(source) && s.offsets.some(([dx, dy]) => insideShape(ev, byId, source, [q[0] - dx, q[1] - dy]))
  }
  if (s.kind === 'path') {
    for (let i = 0; i + 1 < s.outline.length; i++) {
      if (distToSegment(q, s.outline[i], s.outline[i + 1]) <= s.width / 2) return true
    }
    return false
  }
  return Boolean(s.polygon) && pointInPolygon(q, s.polygon)
}

/** The unit directions of the sides of the combined shapes that run out of the corner `p`, without duplicates. */
function sideDirectionsAt(byId, b, p, tol) {
  const directions = []
  const addDirection = (d) => {
    if (!d) return
    const known = directions.some((e) => Math.hypot(e[0] - d[0], e[1] - d[1]) < SAME_DIRECTION_TOL)
    if (!known) directions.push(d)
  }
  for (const ring of ringsOf(byId, b)) {
    ring.forEach((start, i) => {
      const end = ring[(i + 1) % ring.length]
      if (distToSegment(p, start, end) > tol) return
      if (Math.hypot(start[0] - p[0], start[1] - p[1]) > tol) addDirection(unit([start[0] - p[0], start[1] - p[1]]))
      if (Math.hypot(end[0] - p[0], end[1] - p[1]) > tol) addDirection(unit([end[0] - p[0], end[1] - p[1]]))
    })
  }
  return directions
}

/**
 * Finds the piece a rounded corner of a boolean adds or cuts.
 *
 * A corner pointing in gets a piece added; a corner pointing out gets one cut away.
 *
 * @param {object} ev the evaluation, with its `shapes`
 * @param {object} b the evaluated boolean shape
 * @param {{x: number, y: number, r: number}} round the corner and its radius from the evaluation, in micrometers
 * @param {number} [res=8] arc points per quarter turn
 * @returns {{points: number[][], add: boolean} | null} the piece as [corner, touch point, ...arc, touch point], and
 *   whether it is added (true) or cut (false). Null when the result has no corner there.
 */
export function roundPatch(ev, b, round, res = 8) {
  const byId = new Map(ev.shapes.map((s) => [s.id, s]))
  const { x, y, r } = round
  if (!(r > 0)) return null
  const p = [x, y]
  const tol = 1e-6 * Math.max(1, r)
  const directions = sideDirectionsAt(byId, b, p, tol)

  // Probe a short way along each direction, just to either side of it. A side of the result has the result on one
  // hand only.
  const probeDistance = r / 4
  const probeOffset = probeDistance / 20
  const inside = (q) => insideShape(ev, byId, b, q)
  const sides = directions.filter((d) => {
    const m = [p[0] + d[0] * probeDistance, p[1] + d[1] * probeDistance]
    const left = [m[0] - d[1] * probeOffset, m[1] + d[0] * probeOffset]
    const right = [m[0] + d[1] * probeOffset, m[1] - d[0] * probeOffset]
    return inside(left) !== inside(right)
  })
  if (sides.length !== 2) return null

  const [ua, ub] = sides
  const theta = Math.acos(Math.max(-1, Math.min(1, ua[0] * ub[0] + ua[1] * ub[1])))
  if (theta < STRAIGHT_ANGLE_TOL || Math.PI - theta < STRAIGHT_ANGLE_TOL) return null
  const touchDistance = r / Math.tan(theta / 2)
  const bisector = unit([ua[0] + ub[0], ua[1] + ub[1]])
  const centerDistance = r / Math.sin(theta / 2)
  const center = [p[0] + bisector[0] * centerDistance, p[1] + bisector[1] * centerDistance]
  const t1 = [p[0] + ua[0] * touchDistance, p[1] + ua[1] * touchDistance]
  const t2 = [p[0] + ub[0] * touchDistance, p[1] + ub[1] * touchDistance]
  const a1 = Math.atan2(t1[1] - center[1], t1[0] - center[0])
  const a2 = Math.atan2(t2[1] - center[1], t2[0] - center[0])
  const sweep = arcSweep(a1, a2)
  const steps = Math.max(2, Math.ceil((res * Math.abs(sweep)) / (Math.PI / 2)))
  const arc = []
  for (let j = 1; j < steps; j++) {
    const angle = a1 + (sweep * j) / steps
    arc.push([center[0] + r * Math.cos(angle), center[1] + r * Math.sin(angle)])
  }
  // The corner points out, and is cut, when the result lies between its two sides there, which puts the bisector
  // inside it.
  const add = !inside([p[0] + bisector[0] * probeDistance * 0.5, p[1] + bisector[1] * probeDistance * 0.5])
  return { points: [p, t1, ...arc, t2], add }
}
