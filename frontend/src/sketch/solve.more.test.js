import { describe, expect, it } from 'vitest'
import { evaluate, withDefaults } from './model.js'
import * as ops from './ops.js'
import { bridgeTouches, dragAxis, dragBridge, dragCircle, dragCorner, dragEdge, dragPin, dragPoint, driveFormula } from './solve.js'

// More of what dragging does in the Component builder (sketch/solve.js; the main rules are in solve.test.js): dragging a pin
// or a circle changes what their formulas depend on, as for a corner; a distance that keeps its middle moves both ends; a
// corner held by a length moves the length and its angle; an edge of a clockwise polygon still moves outwards; and the cases
// where nothing can move give the definition back unchanged (or null where a function says so).

const empty = () => withDefaults({ name: 'Demo' })
const pt = (d, pid) => evaluate(d).points[pid]
const close = (a, b) => [a[0], a[1]].forEach((v, i) => expect(v).toBeCloseTo(b[i], 5))

describe('dragging a pin', () => {
  it('literal coordinates are rewritten', () => {
    const d = ops.addPin(empty(), { name: 'a', x: 5, y: 5 }).defn
    expect(dragPin(d, 'a', [12, -3]).pins[0]).toMatchObject({ x: '12', y: '-3' })
  })

  it('a pin placed by a parameter changes the parameter', () => {
    let d = ops.addParam(empty(), 'L', 50).defn
    d = ops.addPin(d, { name: 'a', x: 'L/2', y: 0 }).defn
    const out = dragPin(d, 'a', [40, 0])
    expect(out.pins[0].x).toBe('L/2')
    expect(out.params[0].value).toBeCloseTo(80, 6)
  })

  it('a pin whose formula cannot change stays; an unknown pin changes nothing', () => {
    const d = ops.addPin(empty(), { name: 'a', x: 'pi', y: 0 }).defn
    expect(dragPin(d, 'a', [9, 9]).pins[0]).toMatchObject({ x: 'pi', y: '9' })
    expect(dragPin(d, 'nope', [1, 1])).toBe(d)
  })
})

describe('dragging a circle', () => {
  it('its center moves to the point; its rim sets the radius to the distance from the center', () => {
    const d = ops.addCircle(empty(), 0, 0, 10).defn
    expect(dragCircle(d, 's1', 'center', [7, -2]).shapes[0]).toMatchObject({ cx: '7', cy: '-2', r: '10' })
    expect(dragCircle(d, 's1', 'radius', [3, 4]).shapes[0].r).toBe('5')
  })

  it('the radius never goes to zero', () => {
    const d = ops.addCircle(empty(), 0, 0, 10).defn
    expect(dragCircle(d, 's1', 'radius', [0, 0]).shapes[0].r).toBe('0.001')
  })

  it('a radius driven by a parameter changes the parameter', () => {
    let d = ops.addParam(empty(), 'R', 10).defn
    d = ops.addCircle(d, 0, 0, 10).defn
    d = ops.setShape(d, 's1', { r: '2*R' })
    const out = dragCircle(d, 's1', 'radius', [30, 0])
    expect(out.shapes[0].r).toBe('2*R')
    expect(out.params[0].value).toBeCloseTo(15, 6)
  })

  it('not a circle, a missing one or a broken one: nothing changes', () => {
    const d = ops.addRect(empty(), 0, 0, 10, 10).defn
    expect(dragCircle(d, 's1', 'center', [1, 1])).toBe(d)
    expect(dragCircle(d, 's9', 'center', [1, 1])).toBe(d)
    const broken = ops.setShape(ops.addCircle(empty(), 0, 0, 10).defn, 's1', { cx: 'nope' })
    expect(dragCircle(broken, 's1', 'radius', [5, 0])).toBe(broken)
  })
})

describe('constraints when dragged', () => {
  // two free squares side by side
  const pair = () => ({ ...ops.addRect(ops.addRect(empty(), 0, 0, 10, 10).defn, 30, 0, 40, 10).defn, constraints: [] })

  it('a distance that keeps its middle: dragging either end moves the other the opposite way', () => {
    let d = pair()
    d = ops.addConstraint(d, evaluate(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'x' }).defn // 20 apart
    d = ops.setDistanceKeep(d, evaluate(d), 'k1', 'mid').defn // the middle at x = 20
    const out = dragAxis(d, 'p5', 'x', 35)
    expect(out.constraints[0].value).toBe('30')
    expect(pt(out, 'p2')[0]).toBeCloseTo(5)
    expect(pt(out, 'p5')[0]).toBeCloseTo(35)
    expect(dragAxis(d, 'p2', 'x', 15).constraints[0].value).toBe('10') // the other end the other way
  })

  it('a middle that cannot be computed stops the drag', () => {
    let d = pair()
    d = ops.addConstraint(d, evaluate(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'x' }).defn
    d = { ...d, constraints: [{ ...d.constraints[0], mid: 'nope' }] }
    expect(dragAxis(d, 'p5', 'x', 35)).toBe(d)
  })

  it('a corner held by a length, dragged along one axis, changes the length and the angle', () => {
    let d = pair()
    d = ops.addConstraint(d, evaluate(d), { type: 'length', a: 'p1', b: 'p5' }).defn // from (0, 0) to (30, 0)
    const out = dragAxis(d, 'p5', 'y', 30)
    expect(Number(out.constraints[0].value)).toBeCloseTo(Math.hypot(30, 30), 4)
    expect(Number(out.constraints[0].angle)).toBeCloseTo(45, 4)
    close(pt(out, 'p5'), [30, 30])
    close(pt(dragPoint(d, 'p5', [0, 30]), 'p5'), [0, 30])
  })

  it('a distance from a corner that is not placed changes nothing', () => {
    let d = pair()
    d = ops.addConstraint(d, evaluate(d), { type: 'distance', a: 'p2', b: 'p5', axis: 'x' }).defn
    d = ops.setPointField(d, 'p2', 'x', 'missing')
    expect(dragAxis(d, 'p5', 'x', 50)).toBe(d)
  })
})

describe('dragging an edge', () => {
  it('a clockwise polygon still moves its edge outwards for a positive distance', () => {
    const d = ops.addPolygon(empty(), [[0, 0], [0, 10], [10, 10], [10, 0]]).defn // clockwise
    const out = dragEdge(d, evaluate(d), 's1', 0, 5) // the left side, x = 0
    close(pt(out, 'p1'), [-5, 0])
    close(pt(out, 'p2'), [-5, 10])
  })

  it('a path side moves to the right of its direction for a positive distance (paths have no inside)', () => {
    const d = ops.addPath(empty(), [[0, 0], [10, 0], [10, 10]], 2).defn
    const out = dragEdge(d, evaluate(d), 's1', 0, 3)
    close(pt(out, 'p1'), [0, -3])
    close(pt(out, 'p2'), [10, -3])
  })

  it('an unknown shape, a side with an unplaced corner or a side of no length changes nothing', () => {
    const d = ops.addPolygon(empty(), [[0, 0], [0, 0], [10, 10]]).defn
    expect(dragEdge(d, evaluate(d), 's9', 0, 5)).toBe(d)
    expect(dragEdge(d, evaluate(d), 's1', 0, 5)).toBe(d)
    const broken = ops.setPointField(d, 'p2', 'x', 'nope')
    expect(dragEdge(broken, evaluate(broken), 's1', 0, 5)).toBe(broken)
  })
})

describe('the edges of what can be changed', () => {
  it('dragCorner on a missing corner changes nothing', () => {
    const d = ops.addRect(empty(), 0, 0, 10, 10).defn
    expect(dragCorner(d, 'p9', 'fillet', 3)).toBe(d)
  })

  it('driveFormula: a formula that cannot be computed, or whose leaves cannot move it, gives null', () => {
    const d = ops.addParam(empty(), 'w', 10).defn
    expect(driveFormula(d, 'w +', 5, () => null)).toBeNull() // cannot be read
    expect(driveFormula(d, 'missing * 2', 5, () => null)).toBeNull() // cannot be computed
    expect(driveFormula(d, 'w * 0 + pi', 5, () => null)).toBeNull() // does not move with anything
  })

  it('a fixed corner is not a leaf: a formula of it is changed through a parameter instead', () => {
    let d = ops.addParam(ops.addRect(empty(), 0, 0, 10, 10).defn, 'off', 2).defn
    d = ops.addConstraint(d, evaluate(d), { type: 'fixed', a: 'p1' }).defn
    const out = driveFormula(d, 'p1x + off', 7, () => null)
    // "+ off" is not a number, so the offset rule does not apply: the parameter is what can change
    expect(out.params[0].value).toBeCloseTo(7, 6)
    expect(out.shapes[0].points[0].x).toBe('0')
  })
})

describe('where a connection leaves its circles: the cases with no answer', () => {
  const joined = () => {
    const a = ops.addCircle(empty(), 0, 0, 10)
    const b = ops.addCircle(a.defn, 60, 0, 10)
    const r = ops.addBridge(b.defn, a.shapeId, b.shapeId, evaluate(b.defn))
    return { d: r.defn, sid: r.shapeId }
  }

  it('bridgeTouches needs an even number of points', () => {
    expect(bridgeTouches([])).toEqual([])
    expect(bridgeTouches([[0, 0], [1, 0], [2, 0]])).toEqual([])
    expect(bridgeTouches([[0, 0], [1, 0], [1, 1], [0, 1]])).toEqual([
      { at: [0, 0], end: 'a' },
      { at: [1, 0], end: 'b' },
      { at: [1, 1], end: 'b' },
      { at: [0, 1], end: 'a' },
    ])
  })

  it('not a connection, a broken circle or two circles at the same place: null', () => {
    const { d, sid } = joined()
    expect(dragBridge(d, 's1', 'a', [0, 10])).toBeNull()
    expect(dragBridge(d, 's9', 'a', [0, 10])).toBeNull()
    expect(dragBridge(ops.setShape(d, 's1', { r: 'nope' }), sid, 'a', [0, 10])).toBeNull()
    expect(dragBridge(ops.setShape(d, 's2', { cx: '0' }), sid, 'a', [0, 10])).toBeNull()
  })

  it('a spline angle too close to the line of centers is refused', () => {
    const { d, sid } = joined()
    const spline = ops.setShape(d, sid, { style: 'spline' })
    expect(dragBridge(spline, sid, 'a', [10, 0.05])).toBeNull() // under 1 degree
    expect(dragBridge(spline, sid, 'a', [-10, 0.05])).toBeNull() // over 179 degrees
    expect(dragBridge(spline, sid, 'a', [0, 10]).shapes.find((s) => s.id === sid).angle).toBe('90')
  })
})
