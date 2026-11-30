import { describe, expect, it } from 'vitest'
import { evaluate, withDefaults } from './model.js'
import * as ops from './ops.js'

// Booleans in the Component Builder (sketch/ops.js): shapes combined into one - united, one cut out of another, their
// overlap, or either but not both. The shapes stay in the definition, editable, and are drawn only as part of the result;
// picking a shape that is already combined picks its boolean; deleting a boolean gives its shapes back.

const ev = (d) => evaluate(d)
// an etch around a pad, and a hole to the right
const pocket = () => {
  let d = withDefaults({ name: 'Pocket' })
  d = ops.addRect(d, -70, -50, 70, 50, 'gap').defn // s1
  d = ops.addRect(d, -50, -30, 50, 30).defn // s2
  d = ops.addCircle(d, 100, 0, 10, 'gap').defn // s3
  return d
}

describe('booleans', () => {
  it('cuts one shape out of another: on the layer of A, its shapes marked as part of it', () => {
    const d = pocket()
    const r = ops.addBoolean(d, ['s1'], ['s2'], 'subtract')
    const b = r.defn.shapes.find((s) => s.id === r.shapeId)
    expect(b).toMatchObject({ kind: 'boolean', name: 'cut1', layer: 'gap', op: 'subtract', a: ['s1'], b: ['s2'] })
    const e = ev(r.defn)
    expect(e.ok).toBe(true)
    expect(e.shapes.filter((s) => s.operand === r.shapeId).map((s) => s.id)).toEqual(['s1', 's2'])
    expect(ops.booleanOf(r.defn, 's2')).toBe(r.shapeId)
  })

  it('needs something in B to cut, overlap or compare; a union does not', () => {
    const d = pocket()
    expect(ops.addBoolean(d, ['s1'], [], 'subtract').error).toMatch(/at least two shapes/)
    expect(ops.addBoolean(d, ['s1', 's3'], [], 'union').defn).toBeTruthy()
    expect(ops.addBoolean(d, ['s1'], ['s2'], 'minus').error).toMatch(/Unknown operation/)
  })

  it('a shape already combined stands for its boolean, so booleans nest', () => {
    let d = pocket()
    const first = ops.addBoolean(d, ['s1'], ['s2'], 'subtract')
    d = first.defn
    const r = ops.addBoolean(d, ['s2'], ['s3'], 'subtract') // the pad: picked on the canvas, it means the pocket
    const b = r.defn.shapes.find((s) => s.id === r.shapeId)
    expect(b.a).toEqual([first.shapeId])
    expect(ops.combinedAs(r.defn, 's2')).toBe(r.shapeId)
    expect(ops.addBoolean(r.defn, ['s1'], ['s2'], 'union').error).toBeTruthy() // both stand for the same boolean
  })

  it('changes its operation, swaps A and B, moves a shape across, takes one out', () => {
    const d = ops.addBoolean(pocket(), ['s1'], ['s2', 's3'], 'subtract')
    const id = d.shapeId
    let x = ops.setBooleanOp(d.defn, id, 'intersect').defn
    expect(x.shapes.find((s) => s.id === id).op).toBe('intersect')
    x = ops.swapBoolean(x, id).defn
    expect(x.shapes.find((s) => s.id === id)).toMatchObject({ a: ['s2', 's3'], b: ['s1'] })
    x = ops.setOperandSide(x, id, 's1', 'a').defn
    expect(x.shapes.find((s) => s.id === id)).toMatchObject({ a: ['s1', 's2', 's3'], b: [] })
    expect(ops.swapBoolean(x, id).error).toMatch(/B is empty/)
    x = ops.releaseOperand(x, id, 's3').defn
    expect(x.shapes.find((s) => s.id === id)).toMatchObject({ a: ['s1', 's2'], b: [] })
    expect(ev(x).shapes.find((s) => s.id === 's3').operand).toBeUndefined()
    const one = ops.releaseOperand(x, id, 's2').defn
    expect(ops.releaseOperand(one, id, 's1').error).toMatch(/A needs at least one shape/)
    expect(ops.setOperandSide(one, id, 's1', 'b').error).toMatch(/A needs at least one shape/)
  })

  it('deleting a boolean gives its shapes back; deleting its last A shape deletes it, and B is drawn again', () => {
    const r = ops.addBoolean(pocket(), ['s1'], ['s2'], 'subtract')
    const released = ops.deleteShape(r.defn, ev(r.defn), r.shapeId)
    expect(released.shapes.map((s) => s.id)).toEqual(['s1', 's2', 's3'])
    expect(ev(released).shapes.every((s) => !s.operand)).toBe(true)
    const gone = ops.deleteShape(r.defn, ev(r.defn), 's1')
    expect(gone.shapes.map((s) => s.id)).toEqual(['s2', 's3'])
    const outer = ops.addBoolean(r.defn, [r.shapeId], ['s3'], 'subtract')
    const cascade = ops.deleteShape(outer.defn, ev(outer.defn), 's1') // the pocket goes, and with it the boolean built on it
    expect(cascade.shapes.map((s) => s.id)).toEqual(['s2', 's3'])
  })

  it('a repeat and the shape it repeats are combined together', () => {
    let d = withDefaults({ name: 'Comb' })
    d = ops.addRect(d, 0, -10, 200, 10).defn // s1
    d = ops.addRect(d, 10, -12, 14, 12).defn // s2: a tooth
    d = ops.addRepeat(d, 's2', { count: '3', dx: '20', dy: '0' }).defn // s3
    const r = ops.addBoolean(d, ['s1'], ['s3'], 'subtract')
    expect(r.defn.shapes.find((s) => s.id === r.shapeId).b).toEqual(['s2', 's3'])
    expect(ops.setOperandSide(r.defn, r.shapeId, 's2', 'a').defn.shapes.find((s) => s.id === r.shapeId).a).toEqual(['s1', 's2', 's3'])
  })

  it('an attachment takes a boolean with its shapes; a boolean of shapes in an attachment goes in it', () => {
    let d = pocket()
    const r = ops.addBoolean(d, ['s1'], ['s2'], 'subtract')
    const a = ops.addAttach(r.defn, [r.shapeId], ev(r.defn), 'pocket')
    expect(a.defn.shapes.find((s) => s.id === a.shapeId).of).toEqual(['s1', 's2', r.shapeId])
    expect(ops.addAttach(r.defn, ['s2'], ev(r.defn)).error).toMatch(/built on these shapes/)
    d = ops.addAttach(pocket(), ['s1', 's2'], ev(pocket()), 'pocket').defn
    const inside = ops.addBoolean(d, ['s1'], ['s2'], 'subtract')
    expect(inside.defn.shapes.find((s) => s.kind === 'attach').of).toContain(inside.shapeId)
    expect(ops.addBoolean(d, ['s1'], ['s3'], 'subtract').error).toMatch(/same attachment/)
  })

  it('keeps a boolean after the shapes it combines', () => {
    let d = pocket()
    const r = ops.addBoolean(d, ['s1'], ['s2'], 'subtract')
    d = ops.addRect(r.defn, 200, 0, 220, 20).defn // drawn after the boolean
    const n = ops.addBoolean(d, [r.shapeId, d.shapes.at(-1).id], [], 'union')
    const order = n.defn.shapes.map((s) => s.id)
    expect(order.indexOf(n.shapeId)).toBeGreaterThan(order.indexOf(r.shapeId))
    expect(ev(n.defn).ok).toBe(true)
  })
})
