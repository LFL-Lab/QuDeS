import { describe, expect, it } from 'vitest'
import { evaluate, withDefaults } from './model.js'
import * as ops from './ops.js'
import { bridgeTouches, dragAxis, dragBridge, dragCorner, dragEdge, dragPoint, driveFormula, radiusForApex } from './solve.js'

// What dragging does in the Component Builder (sketch/solve.js): a coordinate is a formula, so a drag changes what the
// formula depends on - a literal, an offset typed into the formula, a parameter, or the dimension / driving point of a
// constraint. A fixed point never moves. Every drag is computed from the definition at the start of the drag.

const empty = () => withDefaults({ name: 'Demo' })
const ev = (d) => evaluate(d)
const pt = (d, pid) => ev(d).points[pid]
const text = (d, pid, axis) => d.shapes.flatMap((s) => s.points ?? []).find((p) => p.id === pid)[axis]
const close = (a, b) => [a[0], a[1]].forEach((v, i) => expect(v).toBeCloseTo(b[i], 5))

describe('a free point', () => {
  const tri = () => ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn

  it('its literal coordinates are rewritten', () => {
    const d = dragPoint(tri(), 'p2', [120, 7])
    close(pt(d, 'p2'), [120, 7])
    expect(text(d, 'p2', 'x')).toBe('120')
  })

  it('other points stay where they were', () => {
    const d = dragPoint(tri(), 'p2', [120, 7])
    close(pt(d, 'p1'), [0, 0])
    close(pt(d, 'p3'), [0, 100])
  })

  it('a point that does not exist is ignored', () => {
    const d = tri()
    expect(dragPoint(d, 'p9', [1, 1])).toEqual(d)
  })
})

describe('a coordinate that is a formula', () => {
  it('a parameter formula changes the parameter, not the formula', () => {
    let d = ops.addParam(empty(), 'w', 80).defn
    d = ops.addPolygon(d, [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.setPointField(d, 'p2', 'x', 'w/2')
    const out = dragPoint(d, 'p2', [55, 0])
    expect(out.params[0].value).toBeCloseTo(110) // w/2 = 55
    expect(text(out, 'p2', 'x')).toBe('w/2')
    close(pt(out, 'p2'), [55, 0])
  })

  it('a negative formula still lands on the target', () => {
    let d = ops.addParam(empty(), 'w', 80).defn
    d = ops.addPolygon(d, [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.setPointField(d, 'p1', 'x', '-w/2')
    close(pt(dragPoint(d, 'p1', [-70, 0]), 'p1'), [-70, 0])
    expect(dragPoint(d, 'p1', [-70, 0]).params[0].value).toBeCloseTo(140)
  })

  it('dragging one corner of a parametric rectangle moves every side that uses the parameter', () => {
    let d = ops.addParam(empty(), 'w', 80).defn
    d = ops.addPolygon(d, [[-40, -10], [40, -10], [40, 10], [-40, 10]]).defn
    d = ops.setPointField(d, 'p1', 'x', '-w/2')
    d = ops.setPointField(d, 'p4', 'x', '-w/2')
    d = ops.setPointField(d, 'p2', 'x', 'w/2')
    d = ops.setPointField(d, 'p3', 'x', 'w/2')
    const out = dragPoint(d, 'p3', [60, 10])
    expect(out.params[0].value).toBeCloseTo(120)
    for (const [p, x] of [['p1', -60], ['p4', -60], ['p2', 60], ['p3', 60]]) expect(pt(out, p)[0]).toBeCloseTo(x)
  })

  it('an offset typed into the formula is the dimension', () => {
    let d = ops.addPolygon(empty(), [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.setPointField(d, 'p2', 'x', 'p1x + 10')
    const out = dragPoint(d, 'p2', [25, 0])
    expect(text(out, 'p2', 'x')).toBe('p1x + 25')
    const back = dragPoint(out, 'p2', [-5, 0])
    expect(text(back, 'p2', 'x')).toBe('p1x - 5')
  })

  it('a formula with nothing editable in it is left alone', () => {
    let d = ops.addPolygon(empty(), [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.setPointField(d, 'p2', 'x', 'pi * 3')
    expect(text(dragPoint(d, 'p2', [50, 0]), 'p2', 'x')).toBe('pi * 3') // nothing it depends on can be changed
  })

  it('prefers a parameter the formula names over other things that would also work', () => {
    let d = ops.addParam(empty(), 'a', 10).defn
    d = ops.addParam(d, 'b', 10).defn
    d = ops.addPolygon(d, [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.setPointField(d, 'p2', 'x', 'a * 2')
    const out = dragPoint(d, 'p2', [50, 0])
    expect(out.params.find((p) => p.name === 'a').value).toBeCloseTo(25)
    expect(out.params.find((p) => p.name === 'b').value).toBe(10)
  })

  it('non-linear formulas converge', () => {
    let d = ops.addParam(empty(), 'r', 10).defn
    d = ops.addPolygon(d, [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.setPointField(d, 'p2', 'x', 'r ** 2')
    close(pt(dragPoint(d, 'p2', [400, 0]), 'p2'), [400, 0])
  })
})

describe('fixed points', () => {
  it('do not move, and drag nothing else', () => {
    let d = ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn
    d = ops.addConstraint(d, ev(d), { type: 'fixed', a: 'p1' }).defn
    expect(dragPoint(d, 'p1', [5, 5])).toEqual(d)
    close(pt(dragPoint(d, 'p2', [120, 0]), 'p1'), [0, 0])
  })

  it('a formula depending on a fixed point is changed through something else', () => {
    let d = ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn
    d = ops.setPointField(d, 'p2', 'x', 'p1x + 100')
    d = ops.addConstraint(d, ev(d), { type: 'fixed', a: 'p1' }).defn
    expect(text(dragPoint(d, 'p2', [130, 0]), 'p2', 'x')).toBe('p1x + 130')
  })
})

describe('constraints', () => {
  const quad = () => ops.addPolygon(empty(), [[0, 0], [100, 0], [100, 50], [0, 50]]).defn

  it('horizontal: dragging the driven end moves the driving one', () => {
    let d = quad()
    d = ops.addConstraint(d, ev(d), { type: 'horizontal', a: 'p3', b: 'p4' }).defn
    const out = dragPoint(d, 'p4', [0, 70])
    expect(pt(out, 'p3')[1]).toBeCloseTo(70)
    expect(pt(out, 'p4')[1]).toBeCloseTo(70)
  })

  it('vertical and coincident follow the same rule', () => {
    let d = quad()
    d = ops.addConstraint(d, ev(d), { type: 'vertical', a: 'p1', b: 'p4' }).defn
    expect(pt(dragPoint(d, 'p4', [-20, 50]), 'p1')[0]).toBeCloseTo(-20)
    d = quad()
    d = ops.addConstraint(d, ev(d), { type: 'coincident', a: 'p1', b: 'p4' }).defn
    const out = dragPoint(d, 'p4', [-5, -6])
    close(pt(out, 'p1'), [-5, -6])
    close(pt(out, 'p4'), [-5, -6])
  })

  it('symmetric: dragging one point mirrors the other', () => {
    let d = quad()
    d = ops.setPointField(d, 'p1', 'x', '-40')
    d = ops.addConstraint(d, ev(d), { type: 'symmetric', a: 'p1', b: 'p2', axis: 'y', about: '0' }).defn
    expect(pt(d, 'p2')[0]).toBeCloseTo(40)
    const out = dragPoint(d, 'p2', [55, 12])
    close(pt(out, 'p2'), [55, 12])
    expect(pt(out, 'p1')[0]).toBeCloseTo(-55) // the driver moved the opposite way
    expect(pt(out, 'p1')[1]).toBeCloseTo(12)
  })

  it('distance: dragging changes the dimension', () => {
    let d = quad()
    d = ops.addConstraint(d, ev(d), { type: 'distance', a: 'p1', b: 'p2', axis: 'x' }).defn
    const out = dragPoint(d, 'p2', [130, 0])
    expect(out.constraints[0].value).toBe('130')
    expect(pt(out, 'p2')[0]).toBeCloseTo(130)
    expect(pt(out, 'p1')[0]).toBeCloseTo(0)
  })

  it('a named distance changes its parameter', () => {
    let d = quad()
    d = ops.addConstraint(d, ev(d), { type: 'distance', a: 'p1', b: 'p2', axis: 'x' }).defn
    d = ops.promoteDimension(d, 'k1', 'span').defn
    const out = dragPoint(d, 'p2', [140, 0])
    expect(out.params.find((p) => p.name === 'span').value).toBeCloseTo(140)
    expect(out.constraints[0].value).toBe('span')
  })

  it('length: dragging changes both the length and the angle', () => {
    let d = quad()
    d = ops.addConstraint(d, ev(d), { type: 'length', a: 'p1', b: 'p2' }).defn
    const out = dragPoint(d, 'p2', [30, 40])
    close(pt(out, 'p2'), [30, 40])
    expect(Number(out.constraints[0].value)).toBeCloseTo(50)
    expect(Number(out.constraints[0].angle)).toBeCloseTo(53.1301, 3)
  })

  it('a rectangle from the rectangle tool resizes when a corner or a side is dragged', () => {
    const d = ops.addRect(empty(), 0, 0, 40, 20).defn
    const corner = dragPoint(d, 'p3', [60, 35])
    expect(ev(corner).shapes[0].polygon).toEqual([[0, 0], [60, 0], [60, 35], [0, 35]].map((p) => p.map((v) => expect.closeTo(v, 5))))
    const left = dragPoint(d, 'p1', [-10, -5])
    expect(ev(left).shapes[0].polygon).toEqual([[-10, -5], [40, -5], [40, 20], [-10, 20]].map((p) => p.map((v) => expect.closeTo(v, 5))))
  })
})

describe('dragging an edge', () => {
  it('moves the edge along its normal, keeping a rectangle rectangular', () => {
    const d = ops.addRect(empty(), 0, 0, 40, 20).defn
    const right = dragEdge(d, ev(d), 's1', 1, 15) // the right edge, outward is +x
    expect(ev(right).shapes[0].polygon).toEqual([[0, 0], [55, 0], [55, 20], [0, 20]].map((p) => p.map((v) => expect.closeTo(v, 5))))
    const top = dragEdge(d, ev(d), 's1', 2, 10)
    expect(ev(top).shapes[0].polygon[2][1]).toBeCloseTo(30)
    const inward = dragEdge(d, ev(d), 's1', 1, -10)
    expect(ev(inward).shapes[0].polygon[1][0]).toBeCloseTo(30)
  })

  it('on a parametric shape changes the parameter', () => {
    let d = ops.addParam(empty(), 'w', 80).defn
    d = ops.addPolygon(d, [[-40, -10], [40, -10], [40, 10], [-40, 10]]).defn
    for (const [p, f] of [['p1', '-w/2'], ['p4', '-w/2'], ['p2', 'w/2'], ['p3', 'w/2']]) d = ops.setPointField(d, p, 'x', f)
    const out = dragEdge(d, ev(d), 's1', 1, 10) // right edge: x = w/2 grows by 10
    expect(out.params[0].value).toBeCloseTo(100)
    expect(pt(out, 'p1')[0]).toBeCloseTo(-50)
  })

  it('a slanted edge moves perpendicular to itself', () => {
    const d = ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn
    const out = dragEdge(d, ev(d), 's1', 1, 10 * Math.SQRT2) // the hypotenuse; outward is (+1, +1) / sqrt(2)
    close(pt(out, 'p2'), [110, 10])
    close(pt(out, 'p3'), [10, 110])
  })

  it('an edge of a fixed corner keeps that corner', () => {
    let d = ops.addRect(empty(), 0, 0, 40, 20).defn
    d = ops.addConstraint(d, ev(d), { type: 'fixed', a: 'p2' }).defn
    const out = dragEdge(d, ev(d), 's1', 1, 15)
    close(pt(out, 'p2'), [40, 0])
  })
})

describe('corners', () => {
  it('the fillet radius for a handle dragged to a distance from the corner', () => {
    // a right-angle corner: apex distance = r * (sqrt(2) - 1)
    expect(radiusForApex(10 * (Math.SQRT2 - 1), Math.PI / 2)).toBeCloseTo(10)
    expect(radiusForApex(0, Math.PI / 2)).toBe(0)
    expect(radiusForApex(5, Math.PI)).toBe(0) // a straight line has no corner
  })

  it('dragCorner sets a literal radius, or changes the parameter behind it', () => {
    let d = ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn
    expect(text(dragCorner(d, 'p1', 'fillet', 12), 'p1', 'fillet')).toBe('12')
    d = ops.addParam(d, 'rad', 5).defn
    d = ops.setCorner(d, 'p1', 'fillet', 'rad * 2')
    const out = dragCorner(d, 'p1', 'fillet', 30)
    expect(out.params[0].value).toBeCloseTo(15)
    expect(text(out, 'p1', 'fillet')).toBe('rad * 2')
  })

  it('a chamfer replaces a fillet', () => {
    let d = ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn
    d = ops.setCorner(d, 'p1', 'fillet', 8)
    const out = dragCorner(d, 'p1', 'chamfer', 6)
    expect(out.shapes[0].points[0]).toMatchObject({ fillet: '0', chamfer: '6' })
  })

  it('never goes negative', () => {
    const d = ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn
    expect(text(dragCorner(d, 'p1', 'fillet', -5), 'p1', 'fillet')).toBe('0')
  })
})

describe('driveFormula', () => {
  it('returns null when nothing can be changed', () => {
    const d = ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn
    expect(driveFormula(d, 'pi * 2', 10, (dd) => dd)).toBeNull()
    expect(driveFormula(d, 'nope + ', 10, (dd) => dd)).toBeNull()
  })

  it('dragAxis on a missing point changes nothing', () => {
    const d = ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn
    expect(dragAxis(d, 'p9', 'x', 3)).toBe(d)
  })
})

describe('where a connection leaves its circles', () => {
  // circle a at (-100, 50) r 40, circle b at (0, 0) r 60, joined (straight to start with)
  const joined = (patch = {}) => {
    const a = ops.addCircle(empty(), -100, 50, 40)
    const b = ops.addCircle(a.defn, 0, 0, 60)
    const r = ops.addBridge(b.defn, a.shapeId, b.shapeId, ev(b.defn))
    return { d: ops.setShape(r.defn, r.shapeId, patch), sid: r.shapeId, a: [-100, 50, 40], b: [0, 0, 60] }
  }
  // the angle (degrees) at which the connection leaves circle `c`, measured from the line to the other circle `o`
  const leaves = (d, sid, end, c, o) => {
    const t = bridgeTouches(ev(d).shapes.find((s) => s.id === sid).polygon).find((x) => x.end === end).at
    const q = Math.atan2(t[1] - c[1], t[0] - c[0]) - Math.atan2(o[1] - c[1], o[0] - c[0])
    expect(Math.hypot(t[0] - c[0], t[1] - c[1])).toBeCloseTo(c[2], 6) // on the rim
    return Math.abs(((((q * 180) / Math.PI + 540) % 360) - 180))
  }
  // a point on circle c at `deg` from the line to o, on either side
  const rim = (c, o, deg, side = 1) => {
    const q = Math.atan2(o[1] - c[1], o[0] - c[0]) + (side * deg * Math.PI) / 180
    return [c[0] + c[2] * Math.cos(q), c[1] + c[2] * Math.sin(q)]
  }

  it('a straight connection dragged below its tangent becomes a concave arc that leaves the circle there', () => {
    const { d, sid, a, b } = joined()
    const out = dragBridge(d, sid, 'a', rim(a, b, 55))
    expect(out.shapes.find((s) => s.id === sid)).toMatchObject({ style: 'arc', curve: 'concave' })
    expect(leaves(out, sid, 'a', a, b)).toBeCloseTo(55, 2)
    // the other side and the other circle work the same way
    expect(leaves(dragBridge(d, sid, 'a', rim(a, b, 55, -1)), sid, 'a', a, b)).toBeCloseTo(55, 2)
    expect(leaves(dragBridge(d, sid, 'b', rim(b, a, 70)), sid, 'b', b, a)).toBeCloseTo(70, 2)
  })

  it('dragged past the straight tangent it bulges out (convex), and back onto it it is straight again', () => {
    const { d, sid, a, b } = joined()
    const out = dragBridge(d, sid, 'a', rim(a, b, 130))
    expect(out.shapes.find((s) => s.id === sid)).toMatchObject({ style: 'arc', curve: 'convex' })
    expect(leaves(out, sid, 'a', a, b)).toBeCloseTo(130, 2)
    const straight = (Math.acos((40 - 60) / Math.hypot(100, 50)) * 180) / Math.PI
    expect(dragBridge(out, sid, 'a', rim(a, b, straight)).shapes.find((s) => s.id === sid).style).toBe('straight')
  })

  it('a spline takes the angle at the circle dragged, the other end keeps its own', () => {
    const { d, sid, a, b } = joined({ style: 'spline' })
    const out = dragBridge(d, sid, 'b', rim(b, a, 40))
    expect(out.shapes.find((s) => s.id === sid)).toMatchObject({ angle: '60', angle_b: '40' })
    expect(leaves(out, sid, 'b', b, a)).toBeCloseTo(40, 2)
  })

  it('a radius set by a parameter changes the parameter; a place no arc can start from is refused', () => {
    let { d, sid, a, b } = joined()
    d = ops.addParam(d, 'neck', 90).defn
    d = ops.setShape(d, sid, { style: 'arc', radius: 'neck' })
    const out = dragBridge(d, sid, 'a', rim(a, b, 50))
    expect(out.shapes.find((s) => s.id === sid).radius).toBe('neck')
    expect(leaves(out, sid, 'a', a, b)).toBeCloseTo(50, 2)
    expect(dragBridge(d, sid, 'a', rim(a, b, 1))).toBeNull() // the two sides would cross
  })
})
