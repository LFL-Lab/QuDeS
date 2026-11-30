import { describe, expect, it } from 'vitest'
import { evaluateDetailed, withDefaults } from './model.js'
import * as ops from './ops.js'
import { measureDims, pairGapDims, selectionDims } from './bind.js'

// Distances between parts of the drawing as parameters (sketch/bind.js): a measurement from a corner or a side to another, and
// the gaps between two selected shapes - an island inside the etch around it, each side with a gap of its own.

const ev = (d) => ({ ...evaluateDetailed(d).result, corner: evaluateDetailed(d).corners })
const pick = (shapes) => ({ shapes: new Set(shapes), points: new Set(), edge: null, pin: null })
const vertex = (pid) => ({ kind: 'vertex', pid })
const edge = (sid, index) => ({ kind: 'edge', sid, index })
const tie = (d, dim, name, value) => {
  const withParam = ops.addParam(d, name, value).defn
  const r = dim(withParam).apply(withParam, name)
  expect(r.error).toBeUndefined()
  return r.defn
}
// an island (s1, p1..p4) inside an etch (s2, p5..p8); sides: 0 bottom, 1 right, 2 top, 3 left
const island = () => {
  let d = ops.addRect(withDefaults({ name: 'Pad' }), -40, -20, 40, 20).defn
  d = ops.addRect(d, -50, -35, 60, 25, 'gap').defn
  return d
}
const box = (d, sid) => {
  const p = ev(d).points
  const s = d.shapes.find((x) => x.id === sid)
  const xs = s.points.map((q) => p[q.id][0])
  const ys = s.points.map((q) => p[q.id][1])
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

describe('the gaps between two selected shapes', () => {
  it('offers a gap on each side of an island and all four together', () => {
    const d = island()
    expect(pairGapDims(d, ev(d), pick(['s1', 's2'])).map((x) => [x.label, x.value])).toEqual([
      ['Gap on every side', 10],
      ['Gap on the left', 10],
      ['Gap on the right', 20],
      ['Gap at the bottom', 15],
      ['Gap at the top', 5],
    ])
    expect(pairGapDims(d, ev(d), pick(['s1', 's2']))[0].mixed).toBe(true)
  })

  it('gives each side its own parameter, and the etch follows the island', () => {
    let d = island()
    const gap = (label) => (dd) => pairGapDims(dd, ev(dd), pick(['s1', 's2'])).find((x) => x.label === label)
    d = tie(d, gap('Gap on the left'), 'g_left', 10)
    d = tie(d, gap('Gap on the right'), 'g_right', 20)
    d = tie(d, gap('Gap at the bottom'), 'g_bottom', 15)
    d = tie(d, gap('Gap at the top'), 'g_top', 5)
    expect(box(d, 's2')).toEqual([-50, -35, 60, 25]) // nothing moved
    d = ops.setParam(d, 'g_left', { value: 3 })
    d = ops.setParam(d, 'g_top', { value: 12 })
    expect(box(d, 's2')).toEqual([-43, -35, 60, 32])
    // the island grows: the etch keeps its gaps
    d = selectionDims(d, ev(d), pick(['s1'])).find((x) => x.label === 'shape1 width').apply(d, '100').defn
    expect(box(d, 's1')).toEqual([-40, -20, 60, 20])
    expect(box(d, 's2')).toEqual([-43, -35, 80, 32])
    // the rows show the parameters now
    expect(pairGapDims(d, ev(d), pick(['s1', 's2'])).slice(1).map((x) => x.text.replace(/^-/, ''))).toEqual(['g_left', 'g_right', 'g_bottom', 'g_top'])
  })

  it('one parameter for every side', () => {
    let d = island()
    d = tie(d, (dd) => pairGapDims(dd, ev(dd), pick(['s1', 's2']))[0], 'gap', 8)
    expect(box(d, 's2')).toEqual([-48, -28, 48, 28])
    d = ops.setParam(d, 'gap', { value: 2 })
    expect(box(d, 's2')).toEqual([-42, -22, 42, 22])
  })

  it('shapes apart: the gap between the sides that face each other', () => {
    let d = ops.addRect(withDefaults({ name: 'Two' }), 0, 0, 10, 10).defn
    d = ops.addRect(d, 25, 0, 35, 10).defn
    const dims = pairGapDims(d, ev(d), pick(['s1', 's2']))
    expect(dims.map((x) => [x.label, x.value])).toEqual([
      ['Gap between them (x)', 15],
      ['Offset of the bottom sides', 0],
      ['Offset of the top sides', 0],
    ])
    d = tie(d, (dd) => pairGapDims(dd, ev(dd), pick(['s1', 's2']))[0], 'spacing', 15)
    d = ops.setParam(d, 'spacing', { value: 4 })
    expect(box(d, 's2')).toEqual([14, 0, 24, 10])
  })

  it('needs two polygons', () => {
    let d = island()
    d = ops.addCircle(d, 0, 0, 5).defn
    expect(pairGapDims(d, ev(d), pick(['s1', 's3']))).toEqual([])
    expect(pairGapDims(d, ev(d), pick(['s1']))).toEqual([])
  })
})

describe('a measurement made a parameter', () => {
  it('across one shape\'s own metal it is a width; across a gap shape, a gap; from one shape to another, a gap', () => {
    let d = withDefaults({ name: 'Demo' })
    d = ops.addRect(d, -40, -20, 40, 20).defn // p1 bottom-left, p2 bottom-right, p3 top-right, p4 top-left
    const across = measureDims(d, ev(d), edge('s1', 0), edge('s1', 2)).dims[0] // the bottom side to the top one
    expect(across.label).toBe('Width (y): shape1 side p1–p2 → shape1 side p3–p4')
    expect(across.suggest).toBe('width')
    d = ops.setShape(d, 's1', { layer: 'gap' })
    expect(measureDims(d, ev(d), edge('s1', 0), edge('s1', 2)).dims[0].label).toMatch(/^Gap \(y\)/) // an etch's own width: a gap
  })

  it('a side measured to moves as a whole, even when nothing held it level before', () => {
    let d = withDefaults({ name: 'Demo' })
    d = ops.addRect(d, -40, -3, 40, 3).defn // the trace: p1 .. p4, its top side p3-p4 at y = 3
    d = ops.addPolygon(d, [[-40, 10], [40, 10], [40, 20], [-40, 20]], 'gap').defn // a gap above it, drawn freehand: no level sides
    const e = ev(d)
    const gapSide = d.shapes[1].points.slice(0, 2).map((p) => p.id) // its bottom side, at y = 10
    const m = measureDims(d, e, edge('s1', 2), edge('s2', 0)) // the trace's top side to the gap's bottom side: 7
    expect(m.dims[0].value).toBe(7)
    d = tie(d, () => m.dims[0], 'conn_gap', 7)
    d = ops.setParam(d, 'conn_gap', { value: 3 })
    const after = ev(d)
    expect(gapSide.map((p) => after.points[p][1])).toEqual([6, 6]) // both corners of the side came down: it stays level
  })

  it('between two parallel sides: the gap square to them', () => {
    let d = island()
    const m = measureDims(d, ev(d), edge('s1', 3), edge('s2', 3))
    expect(m.reason).toBeNull()
    expect(m.dims.map((x) => [x.label, x.value])).toEqual([['Gap (x): shape1 side p4–p1 → shape2 side p8–p5', 10]])
    d = tie(d, (dd) => measureDims(dd, ev(dd), edge('s1', 3), edge('s2', 3)).dims[0], 'etch', 10)
    d = ops.setParam(d, 'etch', { value: 6 })
    expect(box(d, 's2')).toEqual([-46, -35, 60, 25])
    expect(measureDims(d, ev(d), edge('s1', 3), edge('s2', 3)).dims[0].text).toBe('-etch')
  })

  it('from a corner to a side, and between two corners', () => {
    const d = island()
    expect(measureDims(d, ev(d), vertex('p1'), edge('s2', 0)).dims.map((x) => [x.label, x.value])).toEqual([['Distance (y): shape1 corner p1 → shape2 side p5–p6', 15]])
    expect(measureDims(d, ev(d), vertex('p1'), vertex('p5')).dims.map((x) => [x.label.split(':')[0], x.value])).toEqual([
      ['Across (x)', 10],
      ['Up (y)', 15],
      ['Straight', Math.hypot(10, 15)],
    ])
  })

  it('says why when there is no one distance', () => {
    let d = island()
    expect(measureDims(d, ev(d), edge('s1', 0), edge('s2', 1)).reason).toMatch(/not parallel/)
    expect(measureDims(d, ev(d), edge('s1', 0), edge('s1', 0)).reason).toMatch(/same part/)
    expect(measureDims(d, ev(d), null, edge('s1', 0)).reason).toMatch(/corner or a side/)
    d = ops.addPolygon(d, [[100, 0], [120, 10], [100, 20]]).defn
    expect(measureDims(d, ev(d), edge('s3', 0), vertex('p1')).reason).toMatch(/slanted/)
  })

  it('a distance both ends of which are already placed cannot be set, and says so', () => {
    let d = island()
    // both rectangles' widths are set: the right-hand sides are placed by them, so the right gap would fight them
    for (const sid of ['s1', 's2']) d = selectionDims(d, ev(d), pick([sid])).find((x) => x.label.endsWith('width')).apply(d, String(box(d, sid)[2] - box(d, sid)[0])).defn
    const r = measureDims(d, ev(d), edge('s1', 1), edge('s2', 1)).dims[0].apply(d, '20')
    expect(r.error).toMatch(/already placed by other sizes/)
    // the left gap is free
    expect(measureDims(d, ev(d), edge('s1', 3), edge('s2', 3)).dims[0].apply(d, '10').error).toBeUndefined()
  })
})

describe('a gap that places an island inside a pad that moves', () => {
  it('the island moves whole with the pad (it keeps its size) instead of being squeezed', () => {
    // a pad (s1, 0..40) whose left side is at `start` from the origin, an island (s2, 2..38) in it
    let d = ops.addRect(withDefaults({ name: 'Pad' }), 0, -20, 40, 20).defn
    d = ops.addRect(d, 2, -15, 38, 15).defn
    d = ops.addParam(d, 'start', 0).defn
    d = ops.setPointField(d, 'p1', 'x', 'start')
    // the pad keeps its width (a parameter of its own), the island 2 inside its left side
    d = tie(d, (dd) => measureDims(dd, ev(dd), edge('s1', 3), edge('s1', 1)).dims[0], 'pad_w', 40)
    d = tie(d, (dd) => measureDims(dd, ev(dd), edge('s1', 3), edge('s2', 3)).dims[0], 'gap', 2)
    expect(box(d, 's2')).toEqual([2, -15, 38, 15])
    d = ops.setParam(d, 'start', { value: 100 })
    expect(box(d, 's1')[0]).toBe(100)
    expect(box(d, 's2')).toEqual([102, -15, 138, 15]) // moved along, still 36 wide
  })
})
