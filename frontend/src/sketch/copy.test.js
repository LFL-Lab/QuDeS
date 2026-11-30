import { describe, expect, it } from 'vitest'
import { evaluate, withDefaults } from './model.js'
import * as ops from './ops.js'

// Duplicating and pasting shapes in the Component Builder (sketch/ops.js copyShapes): a copy is a shape of its own - new
// ids and name, moved by an offset - that keeps how it is built: its own constraints and the formulas among its corners point
// at the copy, a boolean / attachment / connection / repeat brings the shapes it needs, and parameters it uses come along
// into another component.

const empty = () => withDefaults({ name: 'Demo' })
const ev = (d) => evaluate(d)
const box = (e, sid) => {
  const pts = e.shapes.find((s) => s.id === sid).polygon
  return [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))]
}

describe('duplicating shapes', () => {
  it('a rectangle: a new shape with new ids and name, moved by the offset, still a rectangle', () => {
    const d = ops.addRect(empty(), 0, 0, 40, 20).defn
    const r = ops.duplicateShapes(d, ev(d), ['s1'], 100, -50)
    expect(r.error).toBeUndefined()
    expect(r.shapeIds).toEqual(['s2'])
    const copy = r.defn.shapes[1]
    expect(copy.name).toBe('shape1_copy1')
    expect(copy.points.map((p) => p.id)).toEqual(['p5', 'p6', 'p7', 'p8'])
    expect(box(ev(r.defn), 's2')).toEqual([100, -50, 140, -30])
    expect(box(ev(r.defn), 's1')).toEqual([0, 0, 40, 20]) // the original stays
    // its four constraints were copied onto its own corners: moving one corner keeps it a rectangle
    expect(r.defn.constraints).toHaveLength(8)
    expect(r.defn.constraints.slice(4).map((c) => [c.type, c.a, c.b])).toEqual([
      ['horizontal', 'p5', 'p6'], ['vertical', 'p6', 'p7'], ['horizontal', 'p7', 'p8'], ['vertical', 'p5', 'p8'],
    ])
    const moved = ops.setPointField(r.defn, 'p5', 'y', '-70')
    expect(box(ev(moved), 's2')).toEqual([100, -70, 140, -30])
    expect(box(ev(moved), 's1')).toEqual([0, 0, 40, 20])
  })

  it('formulas among its corners point at the copy; parameters stay shared', () => {
    let d = ops.addParam(ops.addRect(empty(), 0, 0, 40, 20).defn, 'w', 40).defn
    d = ops.setPointField(d, 'p2', 'x', 'p1x + w')
    const r = ops.duplicateShapes(d, ev(d), ['s1'], 0, 50)
    const copy = r.defn.shapes[1]
    expect(copy.points[1].x).toBe('p5x + w')
    const wider = ops.setParam(r.defn, 'w', { value: 60 })
    expect(box(ev(wider), 's1')[2]).toBe(60)
    expect(box(ev(wider), 's2')[2]).toBe(60)
  })

  it('a corner placed by a shape that is not copied keeps where it is, then moves with the copy', () => {
    let d = ops.addRect(empty(), 0, 0, 40, 20).defn
    d = ops.addPolygon(d, [[60, 0], [80, 0], [70, 10]]).defn
    d = ops.addConstraint(d, ev(d), { type: 'horizontal', a: 'p3', b: 'p7' }).defn // the triangle's tip at the rectangle's top
    const r = ops.duplicateShapes(d, ev(d), ['s2'], 0, 100)
    const tip = r.defn.shapes[2].points[2]
    expect(ev(r.defn).points[tip.id]).toEqual([70, 120])
    expect(r.defn.constraints.filter((c) => c.b === tip.id)).toEqual([])
  })

  it('a boolean brings its shapes; a connection its circles; a repeat its shape', () => {
    let d = ops.addRect(empty(), 0, 0, 40, 20).defn
    d = ops.addRect(d, 10, 5, 20, 15).defn
    d = ops.addBoolean(d, ['s1'], ['s2'], 'subtract').defn
    const r = ops.duplicateShapes(d, ev(d), ['s3'], 0, 100)
    const [a, b, bool] = r.defn.shapes.slice(3)
    expect(bool).toMatchObject({ kind: 'boolean', a: [a.id], b: [b.id] })
    expect(r.shapeIds).toEqual([bool.id])
    expect(ev(r.defn).ok).toBe(true)

    let c = ops.addCircle(empty(), 0, 0, 10).defn
    c = ops.addCircle(c, 50, 0, 10).defn
    c = ops.addBridge(c, 's1', 's2', ev(c)).defn
    const rc = ops.duplicateShapes(c, ev(c), ['s3'], 0, 40)
    const [c1, c2, br] = rc.defn.shapes.slice(3)
    expect(br).toMatchObject({ kind: 'bridge', a: c1.id, b: c2.id })
    expect([c1.cy, c2.cy]).toEqual(['40', '40'])

    let p = ops.addRect(empty(), 0, 0, 10, 10).defn
    p = ops.addRepeat(p, 's1', { count: '3', dx: '20' }).defn
    const rp = ops.duplicateShapes(p, ev(p), ['s2'], 0, 30)
    expect(rp.defn.shapes.slice(2).map((s) => s.kind)).toEqual(['polygon', 'repeat'])
    expect(rp.defn.shapes[3].of).toBe(rp.defn.shapes[2].id)
  })

  it('an attachment gets an option of its own and no pins', () => {
    let d = ops.addRect(empty(), 0, 0, 40, 20).defn
    d = ops.addPin(d, { x: 40, y: 10 }).defn
    d = ops.addAttach(d, ['s1'], ev(d), 'claw').defn
    d = ops.setAttachPin(d, 's2', d.pins[0].name, true)
    const r = ops.duplicateShapes(d, ev(d), ['s2'], 0, 50)
    const att = r.defn.shapes.find((s) => s.kind === 'attach' && s.id !== 's2')
    expect(att.option).toBe('claw_copy1_sides')
    expect(att.pins).toEqual([])
    expect(ev(r.defn).ok).toBe(true)
  })

  it('pasted into another component: new ids there, and the parameters it uses come along', () => {
    let src = ops.addParam(empty(), 'w', 30).defn
    src = ops.addParam(src, 'half', 'w/2').defn
    src = ops.addParam(src, 'unused', 5).defn
    src = ops.addRect(src, 0, 0, 30, 10).defn
    src = ops.setPointField(src, 'p2', 'x', 'p1x + 2*half')
    const target = ops.addRect(empty(), 0, 0, 5, 5).defn
    const r = ops.copyShapes(target, src, ev(src), ['s1'], 0, 0)
    expect(r.defn.shapes.map((s) => s.id)).toEqual(['s1', 's2'])
    expect(r.defn.shapes[1].points[1].x).toBe('p5x + 2*half')
    expect(r.defn.params.map((p) => p.name)).toEqual(['w', 'half'])
    expect(ev(r.defn).ok).toBe(true)
    expect(box(ev(r.defn), 's2')).toEqual([0, 0, 30, 10])
  })

  it('nothing to copy says so', () => {
    expect(ops.duplicateShapes(empty(), ev(empty()), ['s9']).error).toMatch(/Select the shapes/)
  })
})
