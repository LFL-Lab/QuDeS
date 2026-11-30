import { describe, expect, it } from 'vitest'
import {
  bboxOfPoints, fitTransform, fmtUm, hitsShape, isSelected, niceStep, shapeBox, pickAt, pickInBox, pointInPolygon, selectionBox,
  snapTo, toScreen, toWorld, toggleItem, unionBox, zoomAt,
} from './geometry.js'

const box = (i, x0, y0, x1, y1, extra = {}) => ({ i, k: 'box', hull: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], holes: [], ...extra })

describe('boxes', () => {
  it('bounds points and unions boxes (null-safe)', () => {
    expect(bboxOfPoints([[1, 5], [-2, 3], [4, 0]])).toEqual([-2, 0, 4, 5])
    expect(bboxOfPoints([])).toBeNull()
    expect(unionBox(null, [0, 0, 1, 1])).toEqual([0, 0, 1, 1])
    expect(unionBox([0, 0, 1, 1], [-1, 2, 0.5, 3])).toEqual([-1, 0, 1, 3])
  })
})

describe('hit testing', () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]]
  it('point in polygon', () => {
    expect(pointInPolygon([5, 5], sq)).toBe(true)
    expect(pointInPolygon([11, 5], sq)).toBe(false)
  })

  it('a hole is not hit, the rim of the shape is when a tolerance is given', () => {
    const ring = { k: 'polygon', hull: sq, holes: [[[4, 4], [6, 4], [6, 6], [4, 6]]] }
    expect(hitsShape([5, 5], ring)).toBe(false)
    expect(hitsShape([1, 1], ring)).toBe(true)
    expect(hitsShape([10.4, 5], ring)).toBe(false)
    expect(hitsShape([10.4, 5], ring, 0.5)).toBe(true) // a thin shape can still be picked by its edge
  })

  it('a text smaller than 1 um is hit where its box is', () => {
    const small = { k: 'text', x: 0, y: 0, size: 0.4, text: 'Q' }
    expect(shapeBox(small)).toEqual([0, 0, 0.6, 1])
    expect(hitsShape([0.55, 0], small)).toBe(true)
    expect(hitsShape([0.65, 0], small)).toBe(false)
  })

  it('a text is hit near its anchor', () => {
    expect(hitsShape([1.2, 1], { k: 'text', x: 1, y: 1, size: 1, text: 'Q' })).toBe(true)
    expect(hitsShape([5, 5], { k: 'text', x: 1, y: 1, size: 1, text: 'Q' })).toBe(false)
  })

  const view = {
    shapes: { '1/0': [box(0, 0, 0, 10, 10), box(1, 5, 5, 15, 15)], '2/0': [box(0, 20, 0, 30, 10)] },
    instances: [{ i: 0, bbox: [40, 0, 50, 10] }],
  }

  it('picks the topmost shape (the later one) and honors hidden layers', () => {
    expect(pickAt(view, {}, [7, 7])).toEqual({ layer: '1/0', i: 1 })
    expect(pickAt(view, {}, [2, 2])).toEqual({ layer: '1/0', i: 0 })
    expect(pickAt(view, { '1/0': false }, [7, 7])).toBeNull()
    expect(pickAt(view, {}, [25, 5])).toEqual({ layer: '2/0', i: 0 })
  })

  it('picks an instance by its box, and nothing in empty space', () => {
    expect(pickAt(view, {}, [45, 5])).toEqual({ inst: 0 })
    expect(pickAt(view, {}, [100, 100])).toBeNull()
  })

  it('a box selects everything it touches, including instances, but not hidden layers', () => {
    expect(pickInBox(view, {}, [9, 9], [-1, -1])).toEqual([{ layer: '1/0', i: 0 }, { layer: '1/0', i: 1 }])
    expect(pickInBox(view, { '1/0': false }, [-1, -1], [60, 60])).toEqual([{ layer: '2/0', i: 0 }, { inst: 0 }])
  })

  it('selection helpers', () => {
    const sel = [{ layer: '1/0', i: 0 }, { inst: 2 }]
    expect(isSelected(sel, { inst: 2 })).toBe(true)
    expect(isSelected(sel, { layer: '1/0', i: 1 })).toBe(false)
    expect(toggleItem(sel, { inst: 2 })).toEqual([{ layer: '1/0', i: 0 }])
    expect(toggleItem(sel, { layer: '2/0', i: 0 })).toHaveLength(3)
    expect(selectionBox(view, [{ layer: '1/0', i: 0 }, { inst: 0 }])).toEqual([0, 0, 50, 10])
    expect(selectionBox(view, [])).toBeNull()
  })
})

describe('the view transform', () => {
  it('fits a box and round-trips screen <-> world (y flipped)', () => {
    const t = fitTransform([0, 0, 100, 50], 400, 300, 0)
    expect(t.scale).toBe(4)
    const [px, py] = toScreen(t, 100, 50)
    expect(px).toBeCloseTo(400)
    expect(py).toBeLessThan(toScreen(t, 0, 0)[1]) // up in the world is up on screen
    const [wx, wy] = toWorld(t, px, py)
    expect([wx, wy]).toEqual([100, 50].map((v) => expect.closeTo(v)))
  })

  it('without a box (empty layout) it still returns a usable transform', () => {
    expect(fitTransform(null, 400, 300).scale).toBeGreaterThan(0)
  })

  it('zoom keeps the point under the cursor fixed', () => {
    const t = { scale: 2, ox: 10, oy: 200 }
    const z = zoomAt(t, 120, 80, 3)
    expect(toWorld(z, 120, 80)[0]).toBeCloseTo(toWorld(t, 120, 80)[0])
    expect(toWorld(z, 120, 80)[1]).toBeCloseTo(toWorld(t, 120, 80)[1])
    expect(z.scale).toBe(6)
  })

  it('snaps to a grid (0 = off) and picks a 1-2-5 grid step', () => {
    expect(snapTo(1.26, 0.5)).toBe(1.5)
    expect(snapTo(1.26, 0)).toBe(1.26)
    expect(niceStep(10)).toBe(2) // >= 1.4 um
    expect(niceStep(0.1)).toBe(200)
  })

  it('formats micrometers without trailing noise', () => {
    expect(fmtUm(12.3456)).toBe('12.35')
    expect(fmtUm(0.12345)).toBe('0.123')
    expect(fmtUm(1234.56)).toBe('1234.6')
    expect(fmtUm(NaN)).toBe('')
  })
})
