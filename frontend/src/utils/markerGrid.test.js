import { describe, expect, it } from 'vitest'
import { awayFrom, clearOf, gridPoints, inset, markersIn, normRect, overlap } from './markerGrid.js'

// Grids of bumps, hardstops and flux holes (utils/markerGrid.js): points centered in a rectangle, left out where they would
// fall on a structure or next to a feature already there.

describe('grids', () => {
  it('are centered in their rectangle, the margins left over equal at both ends', () => {
    const pts = gridPoints([0, 0, 1, 0.5], 0.3, 0.2)
    // 4 columns (0.9 wide) and 3 rows (0.4 high): 0.05 left over at each end
    expect(pts).toHaveLength(12)
    expect(pts[0].map((v) => +v.toFixed(6))).toEqual([0.05, 0.05])
    expect(pts[11].map((v) => +v.toFixed(6))).toEqual([0.95, 0.45])
    // a rectangle smaller than the pitch gets its middle
    expect(gridPoints([0, 0, 0.1, 0.1], 1)).toEqual([[0.05, 0.05]])
  })

  it('refuses a grid that would be enormous', () => {
    expect(() => gridPoints([0, 0, 10, 10], 0.001)).toThrow(/more than/)
  })

  it('rectangles: normalized, overlapped and shrunk', () => {
    expect(normRect([1, 2, 0, -1])).toEqual([0, -1, 1, 2])
    expect(overlap([0, 0, 2, 2], [1, 1, 3, 3])).toEqual([1, 1, 2, 2])
    expect(overlap([0, 0, 1, 1], [2, 2, 3, 3])).toBeNull()
    expect(inset([0, 0, 1, 1], 0.2)).toEqual([0.2, 0.2, 0.8, 0.8])
    expect(inset([0, 0, 1, 1], 0.6)).toBeNull()
  })
})

describe('keeping clear', () => {
  const square = [[[0, 0], [1, 0], [1, 1], [0, 1]]]
  const ring = [[[0, 0], [4, 0], [4, 4], [0, 4]], [[1, 1], [3, 1], [3, 3], [1, 3]]] // a frame with a hole in it

  it('of structures: not on them, not within the clearance, but inside a hole is fine', () => {
    const clear = clearOf([square, ring.map((r) => r.map(([x, y]) => [x + 10, y]))], 0.1)
    expect(clear([0.5, 0.5])).toBe(false) // on the square
    expect(clear([1.05, 0.5])).toBe(false) // too near its edge
    expect(clear([1.2, 0.5])).toBe(true)
    expect(clear([12, 2])).toBe(true) // in the frame's hole, far from its edges
    expect(clear([10.5, 2])).toBe(false) // on the frame
  })

  it('of features already there', () => {
    const pts = [[0, 0], [1, 0], [2, 0]]
    expect(awayFrom(pts, [[1.02, 0]], 0.5)).toEqual([[0, 0], [2, 0]])
    expect(awayFrom(pts, [], 0.5)).toEqual(pts)
  })

  it('markers inside a drawn box', () => {
    const m = [{ id: 'a', lx: 0, ly: 0 }, { id: 'b', lx: 2, ly: 2 }]
    expect(markersIn(m, [1, 1, -1, -1]).map((x) => x.id)).toEqual(['a'])
  })
})
