import { describe, expect, it } from 'vitest'
import { evaluate, evaluateDetailed, withDefaults } from './model.js'
import * as ops from './ops.js'
import { addLength, boundParam, isRect, multiSelectionDims, paramTargets, removeParamKeepingValue, selectionDims, toggleSide, unlinkParam } from './bind.js'

// Tying parameters to the drawing (sketch/bind.js): the sizes of a selection - a rectangle's width and height, a side's length,
// a corner's position and rounding, a circle's radius - can be driven by a parameter, and a parameter lists what it drives.

const empty = () => withDefaults({ name: 'Demo' })
const ev = (d) => ({ ...evaluateDetailed(d).result, corner: evaluateDetailed(d).corners })
const pick = (shapes, points = [], edge = null) => ({ shapes: new Set(shapes), points: new Set(points), edge, pin: null })
const dim = (d, sel, label) => selectionDims(d, ev(d), sel).find((x) => x.label === label)
const tie = (d, sel, label, name, value) => {
  const withParam = ops.addParam(d, name, value).defn
  const r = dim(withParam, sel, label).apply(withParam, name)
  expect(r.error).toBeUndefined()
  return r.defn
}
const size = (d, pa, pb) => {
  const p = ev(d).points
  return [Math.abs(p[pb][0] - p[pa][0]), Math.abs(p[pb][1] - p[pa][1])]
}

describe('a rectangle', () => {
  const rect = () => ops.addRect(empty(), -40, -20, 40, 20).defn

  it('a length on any side, picked either way round, sets that side (its corners are held upright / level already)', () => {
    // p1 (-40,-20) p2 (40,-20) p3 (40,20) p4 (-40,20): every side's far corner has x and y placed by its neighbors
    for (const [a, b, axis, want] of [['p1', 'p4', 1, 30], ['p4', 'p1', 1, 30], ['p3', 'p4', 0, 50], ['p2', 'p3', 1, 12], ['p1', 'p2', 0, 66]]) {
      const d = rect()
      const r = addLength(d, ev(d), a, b, String(want))
      expect(r.error).toBeUndefined()
      const out = ev(r.defn)
      expect(out.ok).toBe(true)
      expect(Math.abs(out.points[b][axis] - out.points[a][axis])).toBeCloseTo(want, 9)
      expect(isRect(r.defn, r.defn.shapes[0])).toBe(true)
    }
    // the diagonal: p3's x follows p2, so the length sets its y - the rectangle grows taller to keep it
    const d = rect()
    const diag = addLength(d, ev(d), 'p1', 'p3', '100').defn
    const p = ev(diag).points
    expect(Math.hypot(p.p3[0] - p.p1[0], p.p3[1] - p.p1[1])).toBeCloseTo(100, 9)
    expect(p.p3[0] - p.p1[0]).toBeCloseTo(80, 9)
  })

  it('offers its width and height, and a parameter drives them', () => {
    let d = rect()
    expect(isRect(d, d.shapes[0])).toBe(true)
    expect(selectionDims(d, ev(d), pick(['s1'])).map((x) => [x.label, x.value])).toEqual([
      ['shape1 width', 80],
      ['shape1 height', 40],
      ['Fillet of every corner of shape1', 0],
      ['Chamfer of every corner of shape1', 0],
    ])
    d = tie(d, pick(['s1']), 'shape1 width', 'pad_w', 120)
    d = tie(d, pick(['s1']), 'shape1 height', 'pad_h', 30)
    expect(size(d, 'p1', 'p3')).toEqual([120, 30])
    d = ops.setParam(d, 'pad_w', { value: 200 })
    expect(size(d, 'p1', 'p3')).toEqual([200, 30])
    expect(boundParam(d, dim(d, pick(['s1']), 'shape1 width').text)).toBe('pad_w')
  })

  it('a side clicked on the far edge drives the same width as the near one', () => {
    let d = rect()
    // the top side (p3 -> p4) runs right to left and both its ends are held by the rectangle's constraints
    d = tie(d, pick(['s1'], [], { sid: 's1', index: 2 }), 'Side p3–p4 width', 'w', 50)
    expect(size(d, 'p1', 'p3')[0]).toBe(50)
    expect(boundParam(d, dim(d, pick(['s1']), 'shape1 width').text)).toBe('w')
    expect(boundParam(d, dim(d, pick(['s1'], [], { sid: 's1', index: 0 }), 'Side p1–p2 width').text)).toBe('w')
  })

  it('its corners offer their rounding, and only the coordinates no side holds', () => {
    let d = rect()
    const labels = selectionDims(d, ev(d), pick(['s1'], ['p3'])).map((x) => x.label)
    expect(labels).toEqual(['shape1 width', 'shape1 height', 'p3 y', 'p3 fillet', 'p3 chamfer']) // p3 x follows p2 (vertical side)
    d = tie(d, pick(['s1'], ['p3']), 'p3 fillet', 'r_corner', 6)
    expect(d.shapes[0].points[2].fillet).toBe('r_corner')
    expect(ev(d).corner.p3.fillet).toBe(6)
  })
})

describe('other shapes', () => {
  it('a free corner offers x and y; a polygon side a length; a circle its radius and center', () => {
    let d = ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn
    expect(selectionDims(d, ev(d), pick(['s1'], ['p2'])).map((x) => x.label)).toEqual(['p2 x', 'p2 y', 'p2 fillet', 'p2 chamfer'])
    d = tie(d, pick(['s1'], [], { sid: 's1', index: 1 }), 'Side p2–p3 length', 'hyp', 200)
    const p = ev(d).points
    expect(Math.hypot(p.p3[0] - p.p2[0], p.p3[1] - p.p2[1])).toBeCloseTo(200, 6)

    const c = ops.addCircle(empty(), 0, 0, 25)
    const tied = tie(c.defn, pick([c.shapeId]), 'circle1 radius', 'r_pad', 40)
    expect(ev(tied).shapes[0].r).toBe(40)
  })

  it('the ends of a path have no rounding to offer, and its width is a size', () => {
    const d = ops.addPath(empty(), [[0, 0], [100, 0], [100, 100]]).defn
    expect(selectionDims(d, ev(d), pick(['s1'], ['p1'])).map((x) => x.label)).toEqual(['path1 width', 'p1 x', 'p1 y'])
  })

  it('nothing to offer for no selection or several shapes', () => {
    const d = ops.addCircle(ops.addCircle(empty(), 0, 0, 5).defn, 50, 0, 5).defn
    expect(selectionDims(d, ev(d), pick([]))).toEqual([])
    expect(selectionDims(d, ev(d), pick(['s1', 's2']))).toEqual([])
  })
})

describe('what a parameter drives', () => {
  it('lists every size it is in, each with the selection that shows it', () => {
    let d = ops.addRect(empty(), 0, 0, 80, 40).defn
    d = tie(d, pick(['s1']), 'shape1 width', 'w', 80)
    d = ops.setCorner(d, 'p2', 'fillet', 'w/10')
    d = ops.addParam(d, 'half', 'w/2').defn
    d = ops.addParam(d, 'unused', 3).defn
    const t = paramTargets(d, 'w')
    expect(t.map((x) => x.label)).toEqual(['p2 fillet', 'shape1 p1–p2 width', 'parameter half'])
    expect(t[1].selection.edge).toEqual({ sid: 's1', index: 0 })
    expect(t[0].selection.points).toEqual(new Set(['p2']))
    expect(paramTargets(d, 'unused')).toEqual([])
  })
})

describe('letting go of a parameter', () => {
  it('puts its value where its name was, so nothing moves, and it drives nothing more there', () => {
    let d = ops.addRect(empty(), 0, 0, 80, 40).defn
    d = tie(d, pick(['s1']), 'shape1 width', 'w', 120)
    d = ops.setCorner(d, 'p2', 'fillet', 'w/10')
    const before = ev(d)
    for (const t of paramTargets(d, 'w')) d = unlinkParam(d, 'w', t, 120)
    expect(paramTargets(d, 'w')).toEqual([])
    expect(d.shapes[0].points[1].fillet).toBe('120/10')
    expect(d.constraints.find((c) => c.type === 'distance').value).toBe('120')
    expect(ev(d).points).toEqual(before.points)
  })

  it('a negated parameter becomes the negative number', () => {
    let d = ops.addPolygon(empty(), [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.addParam(d, 'off', 5).defn
    d = ops.setPointField(d, 'p1', 'x', '-off')
    const [t] = paramTargets(d, 'off')
    expect(unlinkParam(d, 'off', t, 5).shapes[0].points[0].x).toBe('-5')
    // a negative value: "-(-3)" becomes the plain number
    expect(unlinkParam(d, 'off', t, -3).shapes[0].points[0].x).toBe('3')
    expect(unlinkParam(d, 'off', t, 0.0015).shapes[0].points[0].x).toBe('-0.0015')
  })

  it('a longer formula with a negated parameter stays a formula', () => {
    let d = ops.addPolygon(empty(), [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.addParam(d, 'off', 5).defn
    d = ops.setPointField(d, 'p1', 'x', '-off-2')
    const [t] = paramTargets(d, 'off')
    expect(unlinkParam(d, 'off', t, 5).shapes[0].points[0].x).toBe('-5-2')
    expect(unlinkParam(d, 'off', t, -3).shapes[0].points[0].x).toBe('-(-3)-2')
  })
})

describe('sizes driven together', () => {
  it('several corners share one fillet parameter, or each gets its own; a whole shape is every corner', () => {
    let d = ops.addRect(empty(), 0, 0, 80, 40).defn
    const sel = pick(['s1'], ['p1', 'p3', 'p4'])
    const group = selectionDims(d, ev(d), sel).find((x) => x.label === 'Fillet of p1, p3, p4')
    expect(group.members.map((m) => m.label)).toEqual(['p1 fillet', 'p3 fillet', 'p4 fillet'])
    d = ops.addParam(d, 'r_round', 5).defn
    d = group.apply(d, 'r_round').defn
    expect(d.shapes[0].points.map((p) => p.fillet)).toEqual(['r_round', '0', 'r_round', 'r_round'])
    const again = selectionDims(d, ev(d), sel).find((x) => x.label === 'Fillet of p1, p3, p4')
    expect(boundParam(d, again.text)).toBe('r_round')
    // mixed: no single formula
    d = ops.setCorner(d, 'p4', 'fillet', '2')
    expect(selectionDims(d, ev(d), sel).find((x) => x.label === 'Fillet of p1, p3, p4').mixed).toBe(true)
    expect(selectionDims(d, ev(d), pick(['s1'])).some((x) => x.label === 'Fillet of every corner of shape1')).toBe(true)
  })

  it('several shapes: the radius of circles, the fillet of every corner of polygons together', () => {
    let d = ops.addCircle(empty(), 0, 0, 5).defn
    d = ops.addCircle(d, 50, 0, 8).defn
    d = ops.addRect(d, 100, 0, 140, 20).defn
    d = ops.addRect(d, 200, 0, 240, 20).defn
    const labels = multiSelectionDims(d, ev(d), pick(['s1', 's2', 's3', 's4'])).map((x) => x.label)
    expect(labels).toEqual(['Radius of circle1, circle2', 'Fillet of every corner of shape1, shape2', 'Chamfer of every corner of shape1, shape2'])
    const radius = multiSelectionDims(d, ev(d), pick(['s1', 's2']))[0]
    d = radius.apply(ops.addParam(d, 'r', 6).defn, 'r').defn
    expect(ev(d).shapes.filter((s) => s.kind === 'circle').map((s) => s.r)).toEqual([6, 6])
  })

  it('a repeat offers its number of copies and its step', () => {
    let d = ops.addRect(empty(), 0, 0, 4, 40).defn
    const r = ops.addRepeat(d, 's1', { count: '3', dx: '14', dy: '0' })
    d = r.defn
    expect(selectionDims(d, ev(d), pick([r.shapeId])).map((x) => [x.label, x.value])).toEqual([
      ['shape1_copies1 number in all', 3],
      ['shape1_copies1 step x', 14],
      ['shape1_copies1 step y', 0],
    ])
    d = tie(d, pick([r.shapeId]), 'shape1_copies1 number in all', 'n', 6)
    expect(ev(d).shapes.find((s) => s.kind === 'repeat').offsets).toHaveLength(5)
    expect(paramTargets(d, 'n').map((t) => t.label)).toEqual(['shape1_copies1 number of copies'])
  })
})

describe('removing a parameter that is in use', () => {
  it('puts its value in every formula that used it, so nothing moves', () => {
    let d = ops.addRect(empty(), -40, -20, 40, 20).defn
    d = ops.addParam(d, 'pad_width', 80).defn
    d = ops.addParam(d, 'half', 'pad_width/2').defn
    d = ops.setPointField(d, 'p1', 'x', '-half')
    d = tie(d, pick(['s1']), 'shape1 height', 'h', 40)
    d = ops.setPointField(d, 'p2', 'x', 'pad_width/2 + 0*h')
    const before = ev(d).points
    const r = removeParamKeepingValue(d, 'pad_width', 80)
    expect(r.error).toBeUndefined()
    expect(r.defn.params.map((p) => p.name)).toEqual(['half', 'h'])
    expect(r.defn.params[0].value).toBe('80/2')
    expect(ev(r.defn).points).toEqual(before)
    const again = removeParamKeepingValue(r.defn, 'h', 40)
    expect(again.defn.constraints.find((c) => c.type === 'distance').value).toBe('40')
    expect(ev(again.defn).points).toEqual(before)
  })
})

describe('a side whose ends are both placed by the shape\'s own level / upright constraints', () => {
  // a rectangle with a corner added on its left side (no longer a plain rectangle - a stub united with its line, say):
  // the top's ends both take their x from the bottom's (upright sides), so its width is set between the bottom's corners
  const stub = () =>
    withDefaults({
      name: 'X',
      params: [],
      shapes: [{ id: 's1', name: 'stub', kind: 'polygon', layer: 'metal', points: [
        { id: 'p1', x: '0', y: '0', fillet: '0', chamfer: '0' }, { id: 'p2', x: '60', y: '0', fillet: '0', chamfer: '0' },
        { id: 'p3', x: '60', y: '70', fillet: '0', chamfer: '0' }, { id: 'p4', x: '0', y: '70', fillet: '0', chamfer: '0' },
        { id: 'p5', x: '0', y: '35', fillet: '0', chamfer: '0' }] }],
      pins: [],
      constraints: [{ id: 'k1', type: 'horizontal', a: 'p1', b: 'p2' }, { id: 'k2', type: 'vertical', a: 'p2', b: 'p3' },
        { id: 'k3', type: 'horizontal', a: 'p3', b: 'p4' }, { id: 'k4', type: 'vertical', a: 'p1', b: 'p4' }],
    })

  it('can take a parameter all the same: the width goes on the corners that are free, the top follows', () => {
    let d = ops.addParam(stub(), 'w', 60).defn
    const ev = { ...evaluate(d), corner: {} }
    const top = selectionDims(d, ev, { shapes: new Set(['s1']), points: new Set(), edge: { sid: 's1', index: 2 }, pin: null })[0]
    expect(top.label).toMatch(/p3–p4 width/)
    const r = top.apply(d, 'w')
    expect(r.error).toBeUndefined()
    d = ops.setParam(r.defn, 'w', { value: 80 })
    const pts = evaluate(d).points
    expect(pts.p3[0] - pts.p4[0]).toBeCloseTo(80)
    // and it is that side's width: it shows the parameter (the dimension may run the other way: -w)
    const again = selectionDims(d, { ...evaluate(d), corner: {} }, { shapes: new Set(['s1']), points: new Set(), edge: { sid: 's1', index: 2 }, pin: null })[0]
    expect(boundParam(d, again.text)).toBe('w')
  })
})

describe('several sides shift-clicked', () => {
  const rect = () => ops.addRect(empty(), -40, -20, 40, 20).defn
  const sides = (d, list) => list.reduce((sel, [sid, index]) => toggleSide(sel, { sid, index }), pick([]))

  it('one parameter sets every side picked: the four sides of a rectangle make it a square', () => {
    let d = ops.addParam(rect(), 'side', 50).defn
    const sel = sides(d, [['s1', 0], ['s1', 1], ['s1', 2], ['s1', 3]])
    expect([...sel.shapes]).toEqual(['s1'])
    const group = selectionDims(d, ev(d), sel)[0]
    expect(group.label).toBe('Length of the 4 selected sides')
    expect(group.members).toHaveLength(4)
    const r = group.apply(d, 'side')
    expect(r.error).toBeUndefined()
    d = r.defn
    expect(size(d, 'p1', 'p3')).toEqual([50, 50])
    d = ops.setParam(d, 'side', { value: 70 })
    expect(size(d, 'p1', 'p3')).toEqual([70, 70])
    // every side now shows the parameter
    expect(selectionDims(d, ev(d), sel).slice(1, 5).map((x) => boundParam(d, x.text))).toEqual(['side', 'side', 'side', 'side'])
  })

  it('shift-clicking a picked side again lets it go; sides on two shapes share a length too', () => {
    let d = rect()
    let sel = sides(d, [['s1', 0], ['s1', 1], ['s1', 0]])
    expect(sel.edges).toEqual([{ sid: 's1', index: 1 }])
    expect(selectionDims(d, ev(d), sel).some((x) => x.label.startsWith('Length of the'))).toBe(false)
    d = ops.addRect(d, 100, 0, 130, 10).defn
    d = ops.addParam(d, 'w', 25).defn
    sel = sides(d, [['s1', 0], ['s2', 0]])
    const group = multiSelectionDims(d, ev(d), sel).find((x) => x.label === 'Length of the 2 selected sides')
    expect(group.apply(d, 'w').error).toBeUndefined()
    const out = group.apply(d, 'w').defn
    expect(size(out, 'p1', 'p2')[0]).toBe(25)
    expect(size(out, 'p5', 'p6')[0]).toBe(25)
  })
})
