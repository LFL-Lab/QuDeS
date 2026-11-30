import { describe, expect, it } from 'vitest'
import {
  boundsOfShapes,
  collectSegments,
  collectVertices,
  constrainOrtho,
  measure,
  polygonsArea,
  snapMeasurePoint,
  snapToEdge,
  snapToVertex,
  worldToScreen,
  fitView,
  formatLength,
  linesToPath,
  niceScaleBar,
  panBy,
  polygonsToPath,
  screenToWorld,
  viewBoxOf,
  zoomAt,
} from './geometry.js'

const square = [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]
const hole = [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.25]]

describe('polygonsToPath', () => {
  it('flips y and closes each ring', () => {
    expect(polygonsToPath([square])).toBe('M0 0L1 0L1 -1L0 -1L0 0Z')
  })

  it('emits holes as extra subpaths', () => {
    const d = polygonsToPath([[square[0], hole]])
    expect(d.match(/M/g)).toHaveLength(2)
    expect(d.match(/Z/g)).toHaveLength(2)
  })
})

describe('linesToPath', () => {
  it('draws open polylines', () => {
    expect(linesToPath([[[0, 0], [2, 3]]])).toBe('M0 0L2 -3')
  })
})

describe('boundsOfShapes', () => {
  it('covers polygons and lines', () => {
    const shapes = [
      { polygons: [square], lines: [] },
      { polygons: [], lines: [[[-2, 5], [0, 0]]] },
    ]
    expect(boundsOfShapes(shapes)).toEqual([-2, 0, 1, 5])
  })

  it('returns null for nothing', () => {
    expect(boundsOfShapes([])).toBeNull()
  })
})

describe('view math', () => {
  const W = 800
  const H = 400

  it('fits bounds inside the viewport, centered', () => {
    const v = fitView([-2, -1, 2, 1], W, H, 0)
    expect(v.cx).toBe(0)
    expect(v.cy).toBe(0)
    expect(v.scale).toBe(200)
    expect(viewBoxOf(v, W, H)).toEqual([-2, -1, 4, 2])
  })

  it('maps the viewport center and corners to world points (y up)', () => {
    const v = { cx: 1, cy: 2, scale: 100 }
    expect(screenToWorld(v, W, H, W / 2, H / 2)).toEqual({ x: 1, y: 2 })
    expect(screenToWorld(v, W, H, 0, 0)).toEqual({ x: -3, y: 4 })
  })

  it('zooming keeps the point under the cursor fixed', () => {
    const v = { cx: 0.3, cy: -0.2, scale: 50 }
    const before = screenToWorld(v, W, H, 123, 321)
    const after = screenToWorld(zoomAt(v, W, H, 123, 321, 2.5), W, H, 123, 321)
    expect(after.x).toBeCloseTo(before.x, 12)
    expect(after.y).toBeCloseTo(before.y, 12)
  })

  it('panning moves content with the pointer', () => {
    const v = { cx: 0, cy: 0, scale: 100 }
    const p = panBy(v, 100, 50) // drag right+down => view center moves left+up in world
    expect(p.cx).toBe(-1)
    expect(p.cy).toBe(0.5)
  })
})

describe('niceScaleBar', () => {
  it('picks a 1/2/5 length that fits', () => {
    const bar = niceScaleBar(1000, 120) // 1000 px per mm -> max 0.12 mm
    expect(bar.length).toBeCloseTo(0.1)
    expect(bar.px).toBeCloseTo(100)
  })
})

describe('formatLength', () => {
  it('uses um below 1 mm', () => {
    expect(formatLength(0.05)).toBe('50 µm')
    expect(formatLength(2)).toBe('2 mm')
  })

  it('rounds like the builder ruler (measure.js)', () => {
    expect(formatLength(0.0123456)).toBe('12.3 µm')
    expect(formatLength(1.23456789)).toBe('1.2346 mm')
    expect(formatLength(0.0123456, 'um')).toBe('0.01235 um')
  })
})

describe('worldToScreen', () => {
  it('inverts screenToWorld', () => {
    const v = { cx: 0.4, cy: -1.1, scale: 37 }
    const w = screenToWorld(v, 640, 480, 100, 222)
    const s = worldToScreen(v, 640, 480, w.x, w.y)
    expect(s.px).toBeCloseTo(100, 9)
    expect(s.py).toBeCloseTo(222, 9)
  })
})

describe('constrainOrtho', () => {
  const a = { x: 1, y: 1 }
  it('locks to horizontal when dx dominates', () => {
    expect(constrainOrtho(a, { x: 5, y: 2 })).toEqual({ x: 5, y: 1 })
  })
  it('locks to vertical when dy dominates', () => {
    expect(constrainOrtho(a, { x: 0.5, y: -4 })).toEqual({ x: 1, y: -4 })
  })
})

describe('snapToVertex', () => {
  const verts = collectVertices([{ polygons: [square], lines: [] }], [[10, 10]])
  it('collects ring vertices without the closing duplicate, plus extras', () => {
    expect(verts).toEqual([0, 0, 1, 0, 1, 1, 0, 1, 10, 10])
  })
  it('snaps to the nearest vertex within the radius', () => {
    expect(snapToVertex({ x: 0.95, y: 1.02 }, verts, 0.1)).toEqual({ x: 1, y: 1 })
  })
  it('returns null when nothing is close enough', () => {
    expect(snapToVertex({ x: 0.5, y: 0.5 }, verts, 0.1)).toBeNull()
  })
})

describe('measure', () => {
  it('gives dx, dy and distance', () => {
    expect(measure({ x: 0, y: 0 }, { x: 3, y: -4 })).toEqual({ dx: 3, dy: -4, d: 5 })
  })
})

describe('polygonsArea', () => {
  it('subtracts holes', () => {
    const holeRing = [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75], [0.25, 0.25]]
    expect(polygonsArea([[square[0], holeRing]])).toBeCloseTo(0.75)
  })
})

describe('edge snapping', () => {
  // 1x1 square with a 0.5x0.5 hole in the middle (an internal cutout).
  const holeRing = [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75], [0.25, 0.25]]
  const shapes = [{ polygons: [[square[0], holeRing]], lines: [] }]
  const segments = collectSegments(shapes)
  const vertices = collectVertices(shapes)

  it('collects edges of exteriors and holes', () => {
    expect(segments.length).toBe(8 * 4)
  })

  it('snaps to the middle of a long hole edge, where no vertex is near', () => {
    expect(snapToEdge({ x: 0.5, y: 0.27 }, segments, 0.05)).toEqual({ x: 0.5, y: 0.25 })
  })

  it('prefers a vertex over an edge when both are in range', () => {
    const p = snapMeasurePoint({ x: 0.26, y: 0.27 }, { vertices, segments, radius: 0.05 })
    expect(p).toEqual({ x: 0.25, y: 0.25, snapped: 'corner' })
  })

  it('falls back to an edge away from corners and midpoints', () => {
    const p = snapMeasurePoint({ x: 0.4, y: 0.73 }, { vertices, segments, radius: 0.05 })
    expect(p).toEqual({ x: 0.4, y: 0.75, snapped: 'edge' })
  })

  it('snaps to the midpoint of a straight edge', () => {
    const p = snapMeasurePoint({ x: 0.51, y: 0.73 }, { vertices, segments, radius: 0.05 })
    expect(p).toEqual({ x: 0.5, y: 0.75, snapped: 'midpoint' })
  })

  it('ignores midpoints of short (curve/fillet) segments', () => {
    // 0.5-long hole edges are shorter than 4x a 0.2 radius.
    const p = snapMeasurePoint({ x: 0.5, y: 0.7 }, { vertices, segments, radius: 0.2 })
    expect(p.snapped).toBe('edge')
  })

  it('Shift: crossing an edge exactly at its midpoint reports midpoint', () => {
    const start = { x: 0.1, y: 0.5 } // hole's left wall midpoint is (0.25, 0.5)
    const p = snapMeasurePoint({ x: 0.27, y: 0.52 }, { vertices, segments, radius: 0.05, start, ortho: true })
    expect(p).toEqual({ x: 0.25, y: 0.5, snapped: 'midpoint' })
  })

  it('Shift: lands where the horizontal line crosses the hole wall', () => {
    const start = { x: 0.1, y: 0.4 } // inside metal, left of the hole
    const p = snapMeasurePoint({ x: 0.27, y: 0.45 }, { vertices, segments, radius: 0.05, start, ortho: true })
    expect(p).toEqual({ x: 0.25, y: 0.4, snapped: 'edge' })
  })

  it('Shift: vertical line snaps to the far hole wall', () => {
    const start = { x: 0.4, y: 0.1 }
    const p = snapMeasurePoint({ x: 0.42, y: 0.78 }, { vertices, segments, radius: 0.05, start, ortho: true })
    expect(p.x).toBe(0.4)
    expect(p.y).toBeCloseTo(0.75)
    expect(p.snapped).toBe('edge')
  })

  it('Shift without anything nearby just constrains', () => {
    const start = { x: 0.1, y: 0.4 }
    const p = snapMeasurePoint({ x: 0.5, y: 0.45 }, { vertices, segments, radius: 0.05, start, ortho: true })
    expect(p).toEqual({ x: 0.5, y: 0.4, snapped: null })
  })
})

describe('cut pieces', () => {
  it('splits the chip into a grid and finds the piece under a point', async () => {
    const { piecesFromCuts, pieceAt } = await import('./geometry.js')
    const pieces = piecesFromCuts([0, 0, 4, 2], { x: [3, 1, 9], y: [1] })
    expect(pieces).toHaveLength(6)
    expect(pieceAt(pieces, { x: 2, y: 1.5 })).toEqual([1, 1, 3, 2])
    expect(pieceAt(pieces, { x: 5, y: 1 })).toBeNull()
  })
})
