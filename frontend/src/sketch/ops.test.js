import { describe, expect, it } from 'vitest'
import { evaluate, withDefaults } from './model.js'
import * as ops from './ops.js'

// Component Builder editing operations (sketch/ops.js): pure functions from definition to definition. Rules: shapes get
// unique ids and names; a rectangle is a polygon kept square by four constraints; removing a constraint freezes what it
// drove; parameters cannot be deleted while a formula uses them and renaming rewrites the formulas; a constraint cannot
// drive a coordinate twice or make points depend on each other in a circle; pins can be tied to an edge.

const empty = () => withDefaults({ name: 'Demo' })
const ev = (d) => evaluate(d)
const pointsOf = (d, sid) => d.shapes.find((s) => s.id === sid).points

describe('tangent connections between circles', () => {
  const two = () => {
    const a = ops.addCircle(empty(), -100, 50, 40)
    const b = ops.addCircle(a.defn, 0, 0, 60)
    return { d: b.defn, a: a.shapeId, b: b.shapeId }
  }

  it('joins two circles with the straight outer tangents to start with, and it follows the circles', () => {
    const { d, a, b } = two()
    const r = ops.addBridge(d, a, b, ev(d))
    expect(r.defn.shapes[2]).toMatchObject({ kind: 'bridge', a, b, style: 'straight', name: 'connection1' })
    expect(ev(r.defn).ok).toBe(true)
    expect(ev(r.defn).shapes[2].polygon).toHaveLength(4)
    const moved = ops.translateShape(r.defn, a, 30, 0)
    expect(ev(moved).shapes[2].polygon).not.toEqual(ev(r.defn).shapes[2].polygon)
    expect(ops.translateShape(r.defn, r.shapeId, 30, 0)).toEqual(r.defn) // the connection itself has nothing to move
  })

  it('the suggested arc radius is one that works', () => {
    const { d, a, b } = two()
    const r = ops.addBridge(d, a, b, ev(d))
    const arc = ops.setShape(r.defn, r.shapeId, { style: 'arc' })
    expect(ev(arc).ok).toBe(true)
    expect(ev(ops.setShape(arc, r.shapeId, { curve: 'convex', radius: '400' })).ok).toBe(true)
    expect(ev(ops.setShape(arc, r.shapeId, { radius: '2' })).errors[0].message).toMatch(/too small/)
  })

  it('refuses what is not two different, unjoined circles', () => {
    const { d, a, b } = two()
    expect(ops.addBridge(d, a, a, ev(d)).error).toMatch(/two different/)
    expect(ops.addBridge(d, a, 's9', ev(d)).error).toMatch(/two circles/)
    const once = ops.addBridge(d, a, b, ev(d)).defn
    expect(ops.addBridge(once, b, a, ev(once)).error).toMatch(/already joined/)
  })

  it('a selection is connectable when it is exactly two circles not joined yet', () => {
    const { d, a, b } = two()
    expect(ops.connectable(d, new Set([a, b]))).toEqual({ ok: true, a, b })
    expect(ops.connectable(d, new Set([a]))).toEqual({ ok: false })
    const rect = ops.addRect(d, 200, 0, 240, 40)
    expect(ops.connectable(rect.defn, new Set([a, rect.shapeId])).reason).toMatch(/two circles/)
    const once = ops.addBridge(d, a, b, ev(d))
    expect(ops.connectable(once.defn, new Set([b, a]))).toMatchObject({ ok: false, existing: once.shapeId })
  })

  it('deleting a circle takes its connections with it; formulas in a connection are renamed with the parameters', () => {
    const { d, a, b } = two()
    const joined = ops.addBridge(d, a, b, ev(d)).defn
    expect(ops.deleteShape(joined, ev(joined), a).shapes.map((s) => s.id)).toEqual([b])
    let withParam = ops.addParam(joined, 'neck', 90).defn
    withParam = ops.setShape(withParam, 's3', { style: 'arc', radius: 'neck' })
    expect(ops.paramUses(withParam, 'neck')).toBe(1)
    expect(ops.renameParam(withParam, 'neck', 'waist').defn.shapes[2].radius).toBe('waist')
    expect(ev(withParam).ok).toBe(true)
  })
})

describe('adding shapes', () => {
  it('a polygon gets the next ids and a unique name', () => {
    const a = ops.addPolygon(empty(), [[0, 0], [10, 0], [0, 10]])
    const b = ops.addPolygon(a.defn, [[20, 0], [30, 0], [20, 10]], 'gap')
    expect(a.shapeId).toBe('s1')
    expect(b.shapeId).toBe('s2')
    expect(b.defn.shapes.map((s) => s.name)).toEqual(['shape1', 'shape2'])
    expect(pointsOf(b.defn, 's2').map((p) => p.id)).toEqual(['p4', 'p5', 'p6'])
    expect(b.defn.shapes[1].layer).toBe('gap')
  })

  it('a rectangle is kept horizontal and vertical by four constraints', () => {
    const { defn, shapeId } = ops.addRect(empty(), 0, 0, 40, 20)
    expect(defn.constraints.map((c) => c.type)).toEqual(['horizontal', 'vertical', 'horizontal', 'vertical'])
    expect(ev(defn).shapes[0].polygon).toEqual([[0, 0], [40, 0], [40, 20], [0, 20]])
    expect(shapeId).toBe('s1')
  })

  it('a circle and a path', () => {
    const c = ops.addCircle(empty(), 5, 6, 7)
    expect(ev(c.defn).shapes[0]).toMatchObject({ kind: 'circle', cx: 5, cy: 6, r: 7 })
    const p = ops.addPath(empty(), [[0, 0], [50, 0], [50, 30]], 8)
    expect(ev(p.defn).shapes[0]).toMatchObject({ kind: 'path', width: 8 })
    expect(p.defn.shapes[0].name).toBe('path1')
  })

  it('coordinates are rounded to a tenth of a nanometer', () => {
    const { defn } = ops.addPolygon(empty(), [[0.123456789, 1 / 3], [10, 0], [0, 10]])
    expect(pointsOf(defn, 's1')[0]).toMatchObject({ x: '0.1235', y: '0.3333' })
  })
})

describe('editing a shape', () => {
  const tri = () => ops.addPolygon(empty(), [[0, 0], [100, 0], [0, 100]]).defn

  it('a corner is a fillet or a chamfer, never both', () => {
    let d = ops.setCorner(tri(), 'p1', 'fillet', 12)
    expect(pointsOf(d, 's1')[0]).toMatchObject({ fillet: '12', chamfer: '0' })
    d = ops.setCorner(d, 'p1', 'chamfer', 5)
    expect(pointsOf(d, 's1')[0]).toMatchObject({ fillet: '0', chamfer: '5' })
    d = ops.setCorner(d, 'p1', 'chamfer', '')
    expect(pointsOf(d, 's1')[0].chamfer).toBe('0')
  })

  it('clearing a fillet keeps a chamfer that was set', () => {
    let d = ops.setCorner(tri(), 'p1', 'chamfer', 5)
    d = ops.setCorner(d, 'p1', 'fillet', 0)
    expect(pointsOf(d, 's1')[0]).toMatchObject({ fillet: '0', chamfer: '5' })
  })

  it('all corners at once', () => {
    const d = ops.setAllCorners(tri(), 's1', 'fillet', 4)
    expect(pointsOf(d, 's1').map((p) => p.fillet)).toEqual(['4', '4', '4'])
  })

  it('a vertex can be inserted into an edge', () => {
    const { defn, pointId } = ops.insertPoint(tri(), 's1', 0, 50, 0)
    expect(pointsOf(defn, 's1').map((p) => p.id)).toEqual(['p1', pointId, 'p2', 'p3'])
    expect(ev(defn).points[pointId]).toEqual([50, 0])
  })

  it('a polygon keeps three vertices and a path two', () => {
    expect(ops.deletePoint(tri(), ev(tri()), 'p1').error).toMatch(/at least 3/)
    const path = ops.addPath(empty(), [[0, 0], [10, 0]]).defn
    expect(ops.deletePoint(path, ev(path), 'p1').error).toMatch(/at least 2/)
    const quad = ops.addPolygon(empty(), [[0, 0], [10, 0], [10, 10], [0, 10]]).defn
    expect(pointsOf(ops.deletePoint(quad, ev(quad), 'p2').defn, 's1')).toHaveLength(3)
  })

  it('translating shifts numbers and adds an offset to formulas, leaving driven coordinates to their drivers', () => {
    let d = ops.addRect(empty(), 0, 0, 10, 10).defn
    d = ops.setPointField(d, 'p1', 'x', 'w')
    d = ops.addParam(d, 'w', 3).defn
    d = ops.translateShape(d, 's1', 5, -2)
    const pts = ev(d).shapes[0].polygon
    expect(pts[0]).toEqual([8, -2]) // p1: x = (w) + 5, y = 0 - 2
    expect(pointsOf(d, 's1')[0].x).toBe('(w) + 5')
    expect(pts[1][1]).toBe(-2) // p2.y is driven by p1.y and follows it
  })

  it('deleting a shape removes its constraints and keeps the others', () => {
    let d = ops.addRect(empty(), 0, 0, 10, 10).defn
    d = ops.addCircle(d, 0, 0, 3).defn
    const out = ops.deleteShape(d, ev(d), 's1')
    expect(out.shapes.map((s) => s.id)).toEqual(['s2'])
    expect(out.constraints).toEqual([])
  })
})

describe('parameters', () => {
  it('names are checked and unique', () => {
    const d = ops.addParam(empty(), 'w', 5).defn
    expect(ops.addParam(d, 'w', 6).error).toMatch(/already a parameter/)
    expect(ops.addParam(d, '2x', 6).error).toMatch(/letters, digits/)
    expect(d.params[0]).toMatchObject({ name: 'w', value: 5, unit: 'um', exposed: true })
  })

  it('renaming rewrites every formula that uses the name, and only whole words', () => {
    let d = ops.addParam(empty(), 'w', 5).defn
    d = ops.addParam(d, 'wide', 9).defn
    d = ops.addPolygon(d, [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.setPointField(d, 'p2', 'x', 'w*2 + wide')
    d = ops.addPin(d, { name: 'a', x: 'w', width: 'w + 1' }).defn
    const r = ops.renameParam(d, 'w', 'width_1')
    expect(pointsOf(r.defn, 's1')[1].x).toBe('width_1*2 + wide')
    expect(r.defn.pins[0]).toMatchObject({ x: 'width_1', width: 'width_1 + 1' })
    expect(r.defn.params.map((p) => p.name)).toEqual(['width_1', 'wide'])
    expect(ops.renameParam(d, 'w', 'wide').error).toMatch(/already a parameter/)
  })

  it('a parameter in use cannot be deleted', () => {
    let d = ops.addParam(empty(), 'w', 5).defn
    d = ops.addPolygon(d, [[0, 0], [10, 0], [0, 10]]).defn
    d = ops.setPointField(d, 'p2', 'x', 'w')
    expect(ops.deleteParam(d, 'w').error).toMatch(/used in 1 formula/)
    const free = ops.setPointField(d, 'p2', 'x', '10')
    expect(ops.deleteParam(free, 'w').defn.params).toEqual([])
  })
})

describe('constraints', () => {
  const quad = () => ops.addPolygon(empty(), [[0, 0], [100, 0], [100, 50], [0, 50]]).defn

  it('a constraint replaces what it drives', () => {
    const d = quad()
    const r = ops.addConstraint(d, ev(d), { type: 'horizontal', a: 'p3', b: 'p4' })
    expect(r.error).toBeUndefined()
    const moved = ops.setPointField(r.defn, 'p3', 'y', '80')
    expect(ev(moved).points.p4[1]).toBe(80)
  })

  it('a distance or length dimension starts from the current geometry', () => {
    const d = quad()
    const dx = ops.addConstraint(d, ev(d), { type: 'distance', a: 'p1', b: 'p2', axis: 'x' }).defn
    expect(dx.constraints[0]).toMatchObject({ axis: 'x', value: '100' })
    const len = ops.addConstraint(d, ev(d), { type: 'length', a: 'p1', b: 'p3' }).defn
    expect(Number(len.constraints[0].value)).toBeCloseTo(Math.hypot(100, 50), 3)
    expect(Number(len.constraints[0].angle)).toBeCloseTo((Math.atan2(50, 100) * 180) / Math.PI, 3)
  })

  it('refuses unknown points, the same point twice, a coordinate driven twice and circular dependencies', () => {
    const d = quad()
    expect(ops.addConstraint(d, ev(d), { type: 'horizontal', a: 'p1', b: 'p9' }).error).toMatch(/existing points/)
    expect(ops.addConstraint(d, ev(d), { type: 'horizontal', a: 'p1', b: 'p1' }).error).toMatch(/two different/)
    const h = ops.addConstraint(d, ev(d), { type: 'horizontal', a: 'p1', b: 'p2' }).defn
    expect(ops.addConstraint(h, ev(h), { type: 'coincident', a: 'p3', b: 'p2' }).error).toMatch(/already driven/)
    expect(ops.addConstraint(h, ev(h), { type: 'horizontal', a: 'p2', b: 'p1' }).error).toMatch(/already have a horizontal constraint/)
    expect(ops.addConstraint(h, ev(h), { type: 'vertical', a: 'p2', b: 'p3' }).error).toBeUndefined()
    const v = ops.addConstraint(d, ev(d), { type: 'vertical', a: 'p2', b: 'p3' }).defn
    expect(ops.addConstraint(v, ev(v), { type: 'distance', a: 'p1', b: 'p3', axis: 'x' }).error).toMatch(/p3.x is already driven .*vertical k1 from p2/)
  })

  describe('stacked on the same two points', () => {
    // p1 (0,0) and p2 (0,80): a vertical pair; p3 (60,0) and p4 (130,0): a level pair
    const pts = () => {
      let d = ops.addPolygon(empty(), [[0, 0], [0, 80], [60, 0], [130, 0]]).defn
      d = ops.setPointField(d, 'p2', 'x', '7') // off the upright, so the vertical has something to do
      return d
    }
    const with_ = (d, spec) => {
      const r = ops.addConstraint(d, ev(d), spec)
      expect(r.error).toBeUndefined()
      return r.defn
    }

    it('vertical, then a length: both hold, the length sets only y', () => {
      let d = with_(pts(), { type: 'vertical', a: 'p1', b: 'p2' })
      d = with_(d, { type: 'length', a: 'p1', b: 'p2' })
      expect(d.constraints[1]).toMatchObject({ type: 'length', axis: 'y', dir: '1', value: '80' })
      d = { ...d, constraints: d.constraints.map((c) => (c.type === 'length' ? { ...c, value: '50' } : c)) }
      d = ops.setPointField(d, 'p1', 'x', '20')
      const e = ev(d)
      expect(e.ok).toBe(true)
      expect(e.points.p2[0]).toBeCloseTo(20, 9) // still upright above p1
      expect(Math.hypot(e.points.p2[0] - e.points.p1[0], e.points.p2[1] - e.points.p1[1])).toBeCloseTo(50, 9)
    })

    it('a length, then vertical: the length gives up x, both hold', () => {
      let d = with_(pts(), { type: 'length', a: 'p1', b: 'p2', value: '40' })
      d = with_(d, { type: 'vertical', a: 'p1', b: 'p2' })
      expect(d.constraints[0]).toMatchObject({ type: 'length', axis: 'y', dir: '1' })
      expect(d.constraints[0].angle).toBeUndefined()
      const e = ev(d)
      expect(e.points.p2).toEqual([0, 40])
    })

    it('the second pick order does not matter: picked the other way round, the length is turned to the driven point', () => {
      let d = with_(pts(), { type: 'vertical', a: 'p1', b: 'p2' })
      d = with_(d, { type: 'length', a: 'p2', b: 'p1', value: '30' })
      expect(d.constraints[1]).toMatchObject({ a: 'p1', b: 'p2', axis: 'y' })
      expect(ev(d).points.p2).toEqual([0, 30])
    })

    it('horizontal and a length: the length sets x, and points left of a stay left', () => {
      let d = with_(pts(), { type: 'horizontal', a: 'p4', b: 'p3' })
      d = with_(d, { type: 'length', a: 'p4', b: 'p3' })
      expect(d.constraints[1]).toMatchObject({ axis: 'x', dir: '-1', value: '70' })
      d = { ...d, constraints: d.constraints.map((c) => (c.type === 'length' ? { ...c, value: '25' } : c)) }
      expect(ev(d).points.p3).toEqual([105, 0])
    })

    it('dragging the end of a length that sets one coordinate changes the length (and the side it is on)', async () => {
      const { dragPoint } = await import('./solve.js')
      let d = with_(pts(), { type: 'vertical', a: 'p1', b: 'p2' })
      d = with_(d, { type: 'length', a: 'p1', b: 'p2' })
      const up = dragPoint(d, 'p2', [0, 120])
      expect(ev(up).points.p2).toEqual([0, 120])
      expect(up.constraints[1].value).toBe('120')
      const down = dragPoint(d, 'p2', [0, -30])
      expect(ev(down).points.p2[1]).toBeCloseTo(-30, 9)
      expect(down.constraints[1].dir).toBe('-1')
    })

    it('the same constraint twice is refused, either way round; so is a length on a point held in x and y', () => {
      let d = with_(pts(), { type: 'vertical', a: 'p1', b: 'p2' })
      d = with_(d, { type: 'length', a: 'p1', b: 'p2' })
      expect(ops.addConstraint(d, ev(d), { type: 'vertical', a: 'p2', b: 'p1' }).error).toMatch(/already have a vertical constraint \(k1\)/)
      expect(ops.addConstraint(d, ev(d), { type: 'length', a: 'p2', b: 'p1' }).error).toMatch(/already have a length constraint/)
      const dx = with_(pts(), { type: 'distance', a: 'p3', b: 'p4', axis: 'x' })
      expect(ops.addConstraint(dx, ev(dx), { type: 'distance', a: 'p3', b: 'p4', axis: 'x' }).error).toMatch(/already have a distance along x/)
      expect(ops.addConstraint(dx, ev(dx), { type: 'distance', a: 'p3', b: 'p4', axis: 'y' }).error).toBeUndefined()
      const both = with_(with_(pts(), { type: 'vertical', a: 'p1', b: 'p2' }), { type: 'horizontal', a: 'p1', b: 'p2' })
      expect(ops.addConstraint(both, ev(both), { type: 'length', a: 'p1', b: 'p2' }).error).toMatch(/already driven/)
    })
  })

  it('one point following another in y while that one follows it in x is no circle; through a formula it is', () => {
    const d = quad()
    const y = ops.addConstraint(d, ev(d), { type: 'distance', a: 'p1', b: 'p3', axis: 'y', value: '10' }).defn
    expect(ops.addConstraint(y, ev(y), { type: 'distance', a: 'p3', b: 'p1', axis: 'x', value: '-5' }).error).toBeUndefined()
    // p1's x placed through p3's: a horizontal p1 -> p3 (p3.y = p1.y) is fine, but p3's x from p1 is not
    const f = ops.setPointField(d, 'p1', 'x', 'p3x - 5')
    expect(ops.addConstraint(f, ev(f), { type: 'horizontal', a: 'p1', b: 'p3' }).error).toBeUndefined()
    const message = ops.addConstraint(f, ev(f), { type: 'vertical', a: 'p1', b: 'p3' }).error
    expect(message).toMatch(/circle [(].*->/)
    expect(message).not.toMatch(/depends on itself/) // the message of the evaluator is cut down to the chain
  })

  it('a point can be fixed once', () => {
    const d = quad()
    const f = ops.addConstraint(d, ev(d), { type: 'fixed', a: 'p1' })
    expect(ops.isFixed(f.defn, 'p1')).toBe(true)
    expect(ops.addConstraint(f.defn, ev(f.defn), { type: 'fixed', a: 'p1' }).error).toMatch(/already fixed/)
  })

  it('removing a constraint freezes the coordinates it drove', () => {
    let d = ops.addRect(empty(), 0, 0, 40, 20).defn
    d = ops.setPointField(d, 'p1', 'y', '7')
    const before = ev(d).points
    const without = ops.removeConstraint(d, ev(d), 'k1') // p2.y = p1.y
    expect(ev(without).points.p2).toEqual(before.p2)
    expect(pointsOf(without, 's1')[1].y).toBe('7')
    expect(ops.isDriven(without, 'p2', 'y')).toBe(false)
  })

  it('a dimension can be named, which makes it a parameter', () => {
    let d = quad()
    d = ops.addConstraint(d, ev(d), { type: 'distance', a: 'p1', b: 'p2', axis: 'x' }).defn
    const r = ops.promoteDimension(d, 'k1', 'span')
    expect(r.defn.params[0]).toMatchObject({ name: 'span', value: 100, exposed: true })
    expect(r.defn.constraints[0].value).toBe('span')
    expect(ops.promoteDimension(r.defn, 'k1', 'again').error).toMatch(/already uses a formula/)
    expect(ops.promoteDimension(r.defn, 'k9', 'x').error).toMatch(/Only distance and length/)
  })
})

describe('pins', () => {
  it('names are unique and valid', () => {
    const d = ops.addPin(empty(), { name: 'tie' }).defn
    expect(ops.addPin(d, { name: 'tie' }).error).toMatch(/already a pin/)
    expect(ops.addPin(d).defn.pins.map((p) => p.name)).toEqual(['tie', 'pin1'])
    expect(ops.renamePin(d, 'tie', 'out').defn.pins[0].name).toBe('out')
    expect(ops.renamePin(ops.addPin(d, { name: 'b' }).defn, 'b', 'tie').error).toMatch(/already a pin/)
    expect(ops.renamePin(d, 'tie', '1x').error).toMatch(/letters/)
  })

  it.each([
    ['counter-clockwise right edge', [[0, 0], [100, 0], [100, 50], [0, 50]], 1, 100, 25, 0],
    ['counter-clockwise bottom edge', [[0, 0], [100, 0], [100, 50], [0, 50]], 0, 50, 0, -90],
    ['counter-clockwise left edge', [[0, 0], [100, 0], [100, 50], [0, 50]], 3, 0, 25, 180],
    ['clockwise right edge', [[0, 0], [0, 50], [100, 50], [100, 0]], 2, 100, 25, 0],
    ['clockwise top edge', [[0, 0], [0, 50], [100, 50], [100, 0]], 1, 50, 50, 90],
  ])('a pin on an edge faces out of the shape: %s', (_name, pts, edge, x, y, angle) => {
    let d = ops.addPolygon(empty(), pts).defn
    const r = ops.pinOnEdge(d, ev(d), 's1', edge, 'tie')
    expect(r.error).toBeUndefined()
    d = r.defn
    const pin = ev(d).pins[0]
    expect(pin.x).toBeCloseTo(x)
    expect(pin.y).toBeCloseTo(y)
    expect(((pin.angle % 360) + 360) % 360).toBeCloseTo((angle + 360) % 360)
  })

  it('an edge pin follows the edge when the shape changes, and is as wide as the edge', () => {
    let d = ops.addRect(empty(), 0, 0, 100, 50).defn
    d = ops.pinOnEdge(d, ev(d), 's1', 1, 'tie').defn
    expect(ev(d).pins[0].width).toBeCloseTo(50)
    d = ops.setPointField(d, 'p3', 'y', '80')
    expect(ev(d).pins[0]).toMatchObject({ y: 40, width: 80 })
  })

  it('only polygon and path edges can carry a pin', () => {
    const c = ops.addCircle(empty(), 0, 0, 5).defn
    expect(ops.pinOnEdge(c, ev(c), 's1', 0, 'x').error).toMatch(/edge of a polygon/)
    const path = ops.addPath(empty(), [[0, 0], [10, 0], [10, 10]]).defn
    expect(ops.pinOnEdge(path, ev(path), 's1', 2, 'x').error).toMatch(/Pick an edge/)
    expect(ops.pinOnEdge(path, ev(path), 's1', 1, 'x').error).toBeUndefined()
  })
})

describe('making corners sharp again', () => {
  it('clears the fillet and chamfer of the corners given that have one, formulas too', () => {
    let d = ops.addRect(withDefaults({ name: 'D' }), 0, 0, 10, 10).defn
    d = ops.setCorner(d, 'p1', 'fillet', '2')
    d = ops.setCorner(d, 'p2', 'chamfer', 'r/2')
    d = ops.setCorner(d, 'p3', 'fillet', '1')
    expect(['p1', 'p2', 'p3', 'p4'].map((pid) => ops.isRounded(ops.findPoint(d, pid).point))).toEqual([true, true, true, false])
    const out = ops.clearCorners(d, ['p1', 'p2', 'p4'])
    expect(out.shapes[0].points.map((p) => [p.fillet, p.chamfer])).toEqual([['0', '0'], ['0', '0'], ['1', '0'], ['0', '0']])
    expect(ops.clearCorners(out, ['p4'])).toBe(out) // nothing to clear: unchanged
  })
})

describe('attachments', () => {
  // a cross (two bars) and a claw on its east arm with its pin
  const cross = () => {
    let d = withDefaults({ name: 'Cross' })
    d = ops.addRect(d, -200, -10, 200, 10).defn
    d = ops.addRect(d, -10, -200, 10, 200).defn
    d = ops.addRect(d, 215, -30, 255, 30).defn
    d = ops.addPin(d, { name: 'a', x: 255, y: 0, angle: 0, width: 12 }).defn
    d = ops.addPin(d, { name: 'tip', x: 0, y: -200, angle: 270, width: 5 }).defn
    return d
  }
  const ev = (d) => evaluate(d)

  it('makes the selected shapes an attachment, drawn on the side they sit on, with the pins on them', () => {
    const d = cross()
    const r = ops.addAttach(d, ['s3'], ev(d), 'claw')
    const a = r.defn.shapes.find((s) => s.id === r.shapeId)
    expect(a).toMatchObject({ kind: 'attach', name: 'claw', of: ['s3'], pins: ['a'], option: 'claw_sides', sites: [{ name: 'east', on: true }] })
    expect(ops.attachmentOf(r.defn, 's3')).toBe(r.shapeId)
    expect(ops.addAttach(r.defn, ['s3'], ev(r.defn)).error).toMatch(/in an attachment already/)
    expect(ops.addAttach(r.defn, [r.shapeId], ev(r.defn)).error).toMatch(/is an attachment already/)
  })

  it('adds sides: the other quarter turns of a cross, or one more turn at a time', () => {
    let d = cross()
    const r = ops.addAttach(d, ['s3'], ev(d), 'claw')
    d = ops.addQuarterTurns(r.defn, r.shapeId)
    const sites = () => d.shapes.find((s) => s.id === r.shapeId).sites
    expect(sites().map((x) => [x.name, x.angle ?? '0', x.on])).toEqual([['east', '0', true], ['north', '90', false], ['west', '180', false], ['south', '270', false]])
    expect(ops.addQuarterTurns(d, r.shapeId)).toEqual(d) // there already
    d = ops.addSite(d, r.shapeId)
    expect(sites()[4]).toMatchObject({ name: 'east2', angle: '0' }) // 270 + 90: back to east, a name of its own
    const e = evaluate(d).shapes.find((s) => s.kind === 'attach')
    expect(e.sites.map((x) => x.name)).toEqual(['east', 'north', 'west', 'south', 'east2'])
  })

  it('edits a side; the first only by its name and whether it is on', () => {
    let d = cross()
    const r = ops.addAttach(d, ['s3'], ev(d), 'claw')
    d = ops.addQuarterTurns(r.defn, r.shapeId)
    d = ops.setSite(d, r.shapeId, 1, { on: true, dx: '5', mirror: 'x' }).defn
    expect(d.shapes.find((s) => s.id === r.shapeId).sites[1]).toMatchObject({ on: true, dx: '5', mirror: 'x' })
    d = ops.setSite(d, r.shapeId, 0, { angle: '45', name: 'right' }).defn
    expect(d.shapes.find((s) => s.id === r.shapeId).sites[0]).toEqual({ name: 'right', on: true })
    expect(ops.setSite(d, r.shapeId, 1, { name: 'west' }).error).toMatch(/already a side named west/)
    expect(ops.setSite(d, r.shapeId, 1, { name: 'tip' }).error).toMatch(/the name of another pin/)
    expect(ops.setSite(d, r.shapeId, 1, { name: '2nd' }).error).toMatch(/letters, digits/)
    expect(ops.setAttachOption(d, r.shapeId, 'w').defn.shapes.find((s) => s.id === r.shapeId).option).toBe('w')
    d = ops.addParam(d, 'w', 5).defn
    expect(ops.setAttachOption(d, r.shapeId, 'w').error).toMatch(/name of a parameter/)
    d = ops.removeSite(d, r.shapeId, 2)
    expect(d.shapes.find((s) => s.id === r.shapeId).sites.map((x) => x.name)).toEqual(['right', 'north', 'south'])
    expect(ops.removeSite(d, r.shapeId, 0)).toBe(d) // the drawing itself stays
  })

  it('a parameter in a side is renamed with it; pins renamed or deleted are followed', () => {
    let d = cross()
    const r = ops.addAttach(d, ['s3'], ev(d), 'claw')
    d = ops.addQuarterTurns(r.defn, r.shapeId)
    d = ops.addParam(d, 'turn', 90).defn
    d = ops.setSite(d, r.shapeId, 1, { angle: 'turn' }).defn
    d = ops.renameParam(d, 'turn', 'quarter').defn
    expect(d.shapes.find((s) => s.id === r.shapeId).sites[1].angle).toBe('quarter')
    d = ops.renamePin(d, 'a', 'out').defn
    expect(d.shapes.find((s) => s.id === r.shapeId).pins).toEqual(['out'])
    d = ops.deletePin(d, 'out')
    expect(d.shapes.find((s) => s.id === r.shapeId).pins).toEqual([])
  })

  it('deleting the attachment keeps its shapes; deleting its last shape removes it', () => {
    const d = cross()
    const r = ops.addAttach(d, ['s3'], ev(d), 'claw')
    const kept = ops.deleteShape(r.defn, ev(r.defn), r.shapeId)
    expect(kept.shapes.map((s) => s.id)).toEqual(['s1', 's2', 's3'])
    const gone = ops.deleteShape(r.defn, ev(r.defn), 's3')
    expect(gone.shapes.map((s) => s.id)).toEqual(['s1', 's2'])
    expect(ops.translateShape(r.defn, r.shapeId, 10, 0)).toEqual(r.defn) // it follows its shapes
  })
})
