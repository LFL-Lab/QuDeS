// Grids of small features (indium bumps, hardstops, flux holes) over a rectangle of a chip.
//
// A grid is laid out centered in its rectangle, so the rows and columns sit evenly between the edges. Points that would
// fall on a structure of the chip, or nearer to one than `clearance`, are left out, and so are points where a feature
// of the same kind already is. Lengths are in mm, as everywhere in the Design tab's document.

import { pointInPolygon } from './plane.js'

const EPS = 1e-9

/** The rectangle [x0, y0, x1, y1] reordered so x0 <= x1 and y0 <= y1. */
export const normRect = ([a, b, c, d]) => [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]

/** The overlap of two rectangles, or null when they do not overlap. */
export function overlap(r, s) {
  const common = [Math.max(r[0], s[0]), Math.max(r[1], s[1]), Math.min(r[2], s[2]), Math.min(r[3], s[3])]
  return common[0] < common[2] - EPS && common[1] < common[3] - EPS ? common : null
}

/** The rectangle shrunk by `m` on every side, or null when nothing is left. */
export function inset(r, m) {
  const shrunk = [r[0] + m, r[1] + m, r[2] - m, r[3] - m]
  return shrunk[0] <= shrunk[2] + EPS && shrunk[1] <= shrunk[3] + EPS ? shrunk : null
}

/**
 * Grid points in a rectangle, centered so the margins left over at both ends are equal.
 *
 * @param {number[]} rect [x0, y0, x1, y1] (mm), corners in any order.
 * @param {number} pitchX Spacing in x (mm).
 * @param {number} [pitchY=pitchX] Spacing in y (mm).
 * @param {number} [limit=50000] The most points allowed.
 * @returns {number[][]} The points [x, y], row by row. Empty when a pitch is not positive.
 * @throws {Error} When the grid would have more than `limit` points.
 */
export function gridPoints(rect, pitchX, pitchY = pitchX, limit = 50000) {
  const [x0, y0, x1, y1] = normRect(rect)
  if (!(pitchX > 0) || !(pitchY > 0)) return []
  const columns = Math.floor((x1 - x0) / pitchX + EPS) + 1
  const rows = Math.floor((y1 - y0) / pitchY + EPS) + 1
  if (columns * rows > limit) {
    throw new Error(`That grid has ${columns * rows} points (more than ${limit}): use a larger pitch or a smaller area`)
  }
  const startX = x0 + (x1 - x0 - (columns - 1) * pitchX) / 2
  const startY = y0 + (y1 - y0 - (rows - 1) * pitchY) / 2
  const points = []
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) points.push([startX + i * pitchX, startY + j * pitchY])
  }
  return points
}

function ringBox(ring) {
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  for (const [x, y] of ring) {
    box[0] = Math.min(box[0], x)
    box[1] = Math.min(box[1], y)
    box[2] = Math.max(box[2], x)
    box[3] = Math.max(box[3], y)
  }
  return box
}

// The shortest distance from a point to a closed ring's edges.
function distToRing(p, ring) {
  let best = Infinity
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j]
    const [bx, by] = ring[i]
    const dx = bx - ax
    const dy = by - ay
    const lengthSquared = dx * dx + dy * dy
    const t = lengthSquared ? Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / lengthSquared)) : 0
    best = Math.min(best, Math.hypot(p[0] - ax - t * dx, p[1] - ay - t * dy))
  }
  return best
}

/**
 * A test for whether a point is clear of the structures.
 *
 * A point is blocked when it is inside a polygon (and outside its holes), or nearer than `clearance` to one of its
 * edges. The feature's own radius belongs in `clearance`.
 *
 * @param {number[][][][]|null} polygons The structures, each [outline, hole...].
 * @param {number} clearance The distance to keep (mm).
 * @returns {function(number[]): boolean} True for a clear point.
 */
export function clearOf(polygons, clearance) {
  const items = []
  for (const poly of polygons ?? []) {
    if (!poly?.[0]?.length) continue
    const box = ringBox(poly[0])
    items.push({ poly, box: [box[0] - clearance, box[1] - clearance, box[2] + clearance, box[3] + clearance] })
  }
  return (p) => {
    for (const { poly, box } of items) {
      if (p[0] < box[0] || p[0] > box[2] || p[1] < box[1] || p[1] > box[3]) continue
      if (pointInPolygon(p, poly[0]) && !poly.slice(1).some((hole) => pointInPolygon(p, hole))) return false
      if (clearance > 0 && poly.some((ring) => distToRing(p, ring) < clearance)) return false
    }
    return true
  }
}

/**
 * The points not within `minDist` of any taken point.
 *
 * The taken points go in a bucket grid one `minDist` wide, so only the nine buckets around a point need checking and
 * thousands of points stay fast.
 *
 * @param {number[][]} points Candidate points [x, y].
 * @param {number[][]} taken Points already in use.
 * @param {number} minDist The least distance (mm).
 * @returns {number[][]} The candidates that are far enough. `points` itself when nothing is taken.
 */
export function awayFrom(points, taken, minDist) {
  if (!taken.length || !(minDist > 0)) return points
  const cell = minDist
  const bucketKey = (x, y) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`
  const buckets = new Map()
  for (const point of taken) {
    const key = bucketKey(point[0], point[1])
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(point)
  }
  return points.filter(([x, y]) => {
    const cellX = Math.floor(x / cell)
    const cellY = Math.floor(y / cell)
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        for (const other of buckets.get(`${cellX + i},${cellY + j}`) ?? []) {
          if (Math.hypot(other[0] - x, other[1] - y) < minDist - EPS) return false
        }
      }
    }
    return true
  })
}

/** The markers inside a rectangle, each marker with `lx` and `ly` in the canvas frame. */
export const markersIn = (markers, rect) => {
  const [x0, y0, x1, y1] = normRect(rect)
  return markers.filter((m) => m.lx >= x0 && m.lx <= x1 && m.ly >= y0 && m.ly <= y1)
}
