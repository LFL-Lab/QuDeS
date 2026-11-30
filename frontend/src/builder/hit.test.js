import { describe, expect, it } from 'vitest'
import { evaluateDetailed, withDefaults } from '../sketch/model.js'
import * as ops from '../sketch/ops.js'
import { apexDistance, cornerInfo, distToSegment, edgeCursor, gripPosition, hitTest, niceGrid, pointInPolygon, snapPoint } from './hit.js'

// Picking and snapping on the builder canvas (builder/hit.js). Priority of what is under the cursor: a fillet grip, a vertex,
// a pin, an edge, then a shape's body (the smallest, then the topmost); tolerances are in pixels, so they follow the zoom.

const empty = () => withDefaults({ name: 'D' })
function setup(build) {
  const defn = build(empty())
  const { result, corners } = evaluateDetailed(defn)
  return { defn, ev: { ...result, corner: corners } }
}
const rect = () => setup((d) => ops.addRect(d, 0, 0, 100, 60).defn)
const SCALE = 2 // pixels per micrometer

describe('geometry helpers', () => {
  it('distance to a segment, including past its ends', () => {
    expect(distToSegment([5, 3], [0, 0], [10, 0])).toBe(3)
    expect(distToSegment([-4, 3], [0, 0], [10, 0])).toBe(5)
    expect(distToSegment([3, 4], [0, 0], [0, 0])).toBe(5)
  })

  it('point in polygon', () => {
    const sq = [[0, 0], [10, 0], [10, 10], [0, 10]]
    expect(pointInPolygon([5, 5], sq)).toBe(true)
    expect(pointInPolygon([15, 5], sq)).toBe(false)
    expect(pointInPolygon([5, -1], sq)).toBe(false)
  })

  it('corner info: neighbors, interior angle and the bisector into the shape', () => {
    const info = cornerInfo([[0, 0], [10, 0], [10, 10], [0, 10]], 0, true)
    expect(info.theta).toBeCloseTo(Math.PI / 2)
    expect(info.bisector[0]).toBeCloseTo(Math.SQRT1_2)
    expect(info.bisector[1]).toBeCloseTo(Math.SQRT1_2)
    expect(cornerInfo([[0, 0], [10, 0], [10, 10]], 0, false)).toBeNull() // the end of a path
    expect(cornerInfo([[0, 0], [5, 0], [10, 0]], 1, true)).toBeNull() // straight through
    expect(cornerInfo([[0, 0], [0, 0], [10, 0]], 1, true)).toBeNull() // a zero-length edge
  })

  it('a grip sits at the apex of the fillet, or a minimum distance out when there is none', () => {
    const info = cornerInfo([[0, 0], [10, 0], [10, 10], [0, 10]], 0, true)
    const g = gripPosition(info, 5, 1)
    expect(Math.hypot(g[0], g[1])).toBeCloseTo(5 * (Math.SQRT2 - 1))
    const none = gripPosition(info, 0, 7)
    expect(Math.hypot(none[0], none[1])).toBeCloseTo(7)
    const near = gripPosition(info, 5, 3) // the apex is only 2.07 away: the minimum distance keeps it clickable
    expect(Math.hypot(near[0], near[1])).toBeCloseTo(3)
    expect(apexDistance(info, [3, 3])).toBeCloseTo(3 * Math.SQRT2)
    expect(apexDistance(info, [-3, -3])).toBe(0)
  })

  it('nice grids are 1, 2 or 5 times a power of ten and keep lines apart', () => {
    for (const scale of [0.05, 0.3, 1, 7, 40]) {
      const g = niceGrid(scale)
      expect(g * scale).toBeGreaterThanOrEqual(14 - 1e-9)
      expect([1, 2, 5, 10].some((m) => Math.abs(Math.log10(g / m) - Math.round(Math.log10(g / m))) < 1e-9)).toBe(true)
    }
  })
})

describe('hitTest', () => {
  it('a vertex within tolerance, in pixels', () => {
    const { defn, ev } = rect()
    expect(hitTest(defn, ev, [101, 61], SCALE)).toEqual({ type: 'vertex', pid: 'p3', sid: 's1' })
    expect(hitTest(defn, ev, [105, 61], SCALE)).not.toMatchObject({ type: 'vertex' }) // 5 um = 10 px away
  })

  it('tolerance is in pixels, so it shrinks in micrometers as you zoom in', () => {
    const { defn, ev } = rect()
    expect(hitTest(defn, ev, [103, 60], 1)).toMatchObject({ type: 'vertex' }) // 3 px away at 1 px/um
    expect(hitTest(defn, ev, [103, 60], 10)).not.toMatchObject({ type: 'vertex' }) // 30 px away at 10 px/um
  })

  it('an edge, away from the vertices', () => {
    const { defn, ev } = rect()
    expect(hitTest(defn, ev, [50, 1], SCALE)).toEqual({ type: 'edge', sid: 's1', index: 0 })
    expect(hitTest(defn, ev, [101, 30], SCALE)).toEqual({ type: 'edge', sid: 's1', index: 1 })
    expect(hitTest(defn, ev, [50, 59], SCALE)).toEqual({ type: 'edge', sid: 's1', index: 2 })
  })

  it('the body of a shape', () => {
    const { defn, ev } = rect()
    expect(hitTest(defn, ev, [50, 30], SCALE)).toEqual({ type: 'shape', sid: 's1' })
    expect(hitTest(defn, ev, [150, 30], SCALE)).toBeNull()
  })

  it('the topmost shape wins where shapes overlap', () => {
    const { defn, ev } = setup((d) => ops.addRect(ops.addRect(d, 0, 0, 100, 100).defn, 20, 20, 80, 80).defn)
    expect(hitTest(defn, ev, [50, 50], SCALE)).toEqual({ type: 'shape', sid: 's2' })
    const same = setup((d) => ops.addRect(ops.addRect(d, 0, 0, 100, 100).defn, 0, 0, 100, 100).defn)
    expect(hitTest(same.defn, same.ev, [50, 50], SCALE)).toEqual({ type: 'shape', sid: 's2' })
  })

  it('a shape inside a bigger one drawn over it (an island in its etch) is still picked', () => {
    const { defn, ev } = setup((d) => ops.addRect(ops.addRect(d, 20, 20, 80, 80).defn, 0, 0, 100, 100).defn)
    expect(hitTest(defn, ev, [50, 50], SCALE)).toEqual({ type: 'shape', sid: 's1' })
    expect(hitTest(defn, ev, [10, 50], SCALE)).toEqual({ type: 'shape', sid: 's2' })
  })

  it('a circle: its center and a point on its rim are vertices, its inside is the shape', () => {
    const { defn, ev } = setup((d) => ops.addCircle(d, 0, 0, 30).defn)
    expect(hitTest(defn, ev, [30, 0], SCALE)).toEqual({ type: 'vertex', sid: 's1', circle: 'radius' })
    expect(hitTest(defn, ev, [0, 0.5], SCALE)).toEqual({ type: 'vertex', sid: 's1', circle: 'center' })
    expect(hitTest(defn, ev, [10, 10], SCALE)).toEqual({ type: 'shape', sid: 's1' })
    expect(hitTest(defn, ev, [40, 40], SCALE)).toBeNull()
  })

  it('a path is picked along its center line, as wide as the path', () => {
    const { defn, ev } = setup((d) => ops.addPath(d, [[0, 0], [100, 0], [100, 80]], 20).defn)
    expect(hitTest(defn, ev, [50, 7], SCALE)).toEqual({ type: 'shape', sid: 's1' }) // inside the 20 um width, away from the edge line
    expect(hitTest(defn, ev, [50, 40], SCALE)).toBeNull()
  })

  it('a pin', () => {
    const { defn, ev } = setup((d) => ops.addPin(ops.addRect(d, 0, 0, 100, 60).defn, { name: 'a', x: 40, y: 30 }).defn)
    expect(hitTest(defn, ev, [41, 30], SCALE)).toEqual({ type: 'pin', name: 'a' })
  })

  it('a vertex beats an edge, a pin beats an edge, and a grip beats a vertex', () => {
    const { defn, ev } = rect()
    expect(hitTest(defn, ev, [0, 2], SCALE)).toMatchObject({ type: 'vertex', pid: 'p1' })
    const sel = { points: new Set(['p1']) }
    // the grip of the selected corner p1 sits 9 um (18 px at 2 px/um) along the bisector
    const grip = hitTest(defn, ev, [6.4, 6.4], SCALE, sel)
    expect(grip).toEqual({ type: 'grip', pid: 'p1' })
    expect(hitTest(defn, ev, [6.4, 6.4], SCALE)).not.toMatchObject({ type: 'grip' }) // not selected, no grip
  })

  it('a grip follows the fillet radius', () => {
    const sel = { points: new Set(['p1']) }
    const { defn, ev } = setup((d) => ops.setCorner(ops.addRect(d, 0, 0, 100, 60).defn, 'p1', 'fillet', 40))
    // the apex of a 40 um fillet in a right angle is 40 * (sqrt(2) - 1) = 16.6 um along the bisector, farther than the
    // 9 um least distance, so the grip sits there: 11.7 um along each axis
    const along = (40 * (Math.SQRT2 - 1)) / Math.SQRT2
    expect(hitTest(defn, ev, [along, along], SCALE, sel)).toEqual({ type: 'grip', pid: 'p1' })
    const plain = rect()
    expect(hitTest(plain.defn, plain.ev, [along, along], SCALE, sel)).not.toMatchObject({ type: 'grip' })
  })

  it('ignores shapes whose formulas are broken', () => {
    const d = ops.setPointField(ops.addRect(empty(), 0, 0, 100, 60).defn, 'p1', 'x', 'ghost')
    const { result, corners } = evaluateDetailed(d)
    expect(hitTest(d, { ...result, corner: corners }, [50, 30], SCALE)).toBeNull()
  })
})

describe('edgeCursor', () => {
  it('a side drags along its normal: left-right for a vertical side, up-down for a horizontal one', () => {
    const { defn, ev } = rect()
    expect(edgeCursor(defn, ev, 's1', 0)).toBe('ns-resize') // bottom
    expect(edgeCursor(defn, ev, 's1', 1)).toBe('ew-resize') // right
    expect(edgeCursor(defn, ev, 's1', 2)).toBe('ns-resize') // top
    expect(edgeCursor(defn, ev, 's1', 3)).toBe('ew-resize') // left
  })

  it('a slanted side gets the diagonal across it', () => {
    const { defn, ev } = setup((d) => ops.addPolygon(d, [[0, 0], [100, 0], [0, 100]]).defn)
    expect(edgeCursor(defn, ev, 's1', 1)).toBe('nesw-resize') // from (100, 0) up-left to (0, 100): its normal points up-right
  })
})

describe('snapPoint', () => {
  it('snaps to a vertex nearby, else the grid, else nowhere', () => {
    const { ev } = rect()
    expect(snapPoint([99, 61], ev, SCALE, { grid: 10 })).toEqual({ point: [100, 60], to: 'vertex', pid: 'p3' })
    expect(snapPoint([53, 27], ev, SCALE, { grid: 10 })).toEqual({ point: [50, 30], to: 'grid' })
    expect(snapPoint([53.3, 27.1], ev, SCALE, { grid: 0 })).toEqual({ point: [53.3, 27.1], to: null })
    expect(snapPoint([99, 61], ev, SCALE, { grid: 10, vertices: false })).toEqual({ point: [100, 60], to: 'grid' })
  })
})
