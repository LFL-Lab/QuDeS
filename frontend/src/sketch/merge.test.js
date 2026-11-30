import { describe, expect, it } from 'vitest'
import { evaluate, withDefaults } from './model.js'
import * as ops from './ops.js'

// Uniting polygons into one (sketch/ops.js mergePolygons): the outline of them all becomes one polygon in place of the
// first, and the formulas carry over - kept corners keep their points, a new corner where two sides cross takes x from
// the vertical side and y from the horizontal one, and whatever used a corner now inside gets that corner's formula.

const ev = (d) => evaluate(d)
const outline = (d, sid) => d.shapes.find((s) => s.id === sid).points.map((p) => ev(d).points[p.id])

// a pad (its size from parameters) and a lead running into its left side
function padAndLead() {
  let d = withDefaults({ name: 'Pad' })
  d = ops.addParam(d, 'w', 100).defn
  d = ops.addRect(d, 0, -50, 100, 50).defn // s1: p1..p4, kept a rectangle by constraints
  d = ops.setPointField(d, 'p2', 'x', 'w')
  d = ops.addRect(d, -100, -10, 20, 10).defn // s2: p5..p8, its right end inside the pad
  return d
}

describe('uniting polygons', () => {
  it('makes one polygon: the outline of both, in place of the first', () => {
    const d = padAndLead()
    const r = ops.mergePolygons(d, ev(d), ['s1', 's2'])
    expect(r.error).toBeUndefined()
    expect(r.defn.shapes.map((s) => s.id)).toEqual(['s1'])
    expect(ev(r.defn).ok).toBe(true)
    const pts = outline(r.defn, 's1')
    expect(pts).toHaveLength(8)
    for (const q of [[0, 10], [0, -10], [-100, 10], [-100, -10], [100, 50]]) expect(pts).toContainEqual(q)
    expect(pts).not.toContainEqual([20, 10]) // the lead's end is inside the pad
  })

  it('keeps the formulas: the corners that stay are the same points, the new ones follow the sides they are on', () => {
    const d = padAndLead()
    const r = ops.mergePolygons(d, ev(d), ['s1', 's2'])
    const ids = r.defn.shapes[0].points.map((p) => p.id)
    for (const pid of ['p1', 'p2', 'p3', 'p4', 'p5', 'p8']) expect(ids).toContain(pid)
    // the pad gets wider: the outline follows; the lead's join stays on the pad's left side
    const wider = ops.setParam(r.defn, 'w', { value: 150 })
    expect(outline(wider, 's1')).toContainEqual([150, 50])
    const join = r.defn.shapes[0].points.find((p) => !['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'].includes(p.id))
    expect(join.x).toMatch(/^p[14]x$/) // on the pad's left side
  })

  it('a pin that used a corner now inside the outline gets its formula', () => {
    let d = padAndLead()
    d = ops.addPin(d, { name: 'end', x: 'p6x', y: '0', angle: '0', width: '5' }).defn
    const r = ops.mergePolygons(d, ev(d), ['s1', 's2'])
    expect(ev(r.defn).pins[0].x).toBeCloseTo(20)
    expect(r.defn.pins[0].x).not.toMatch(/p6x/)
  })

  it('refuses shapes apart, a hole, and what is not a polygon', () => {
    let d = padAndLead()
    d = ops.addRect(d, 300, 0, 320, 20).defn
    expect(ops.mergePolygons(d, ev(d), ['s1', 's3']).error).toMatch(/do not touch or overlap/)
    d = ops.addCircle(d, 0, 0, 5).defn
    expect(ops.mergePolygons(d, ev(d), ['s1', 's4']).error).toMatch(/only polygons/)
    // a ring of four bars around a square hole
    let ring = withDefaults({ name: 'Ring' })
    ring = ops.addRect(ring, 0, 0, 100, 10).defn
    ring = ops.addRect(ring, 90, 0, 100, 100).defn
    ring = ops.addRect(ring, 0, 90, 100, 100).defn
    ring = ops.addRect(ring, 0, 0, 10, 100).defn
    expect(ops.mergePolygons(ring, ev(ring), ['s1', 's2', 's3', 's4']).error).toMatch(/hole/)
  })

  it('a union boolean becomes one shape, named as it was, its rounded junctions fillets', () => {
    let d = withDefaults({ name: 'J' })
    d = ops.addRect(d, 0, -50, 100, 50).defn
    d = ops.addRect(d, -100, -10, 0, 10).defn // ends on the pad's side: its corners p6, p7 are the junctions
    const b = ops.addBoolean(d, ['s1', 's2'], [], 'union')
    d = ops.roundBooleanCorners(b.defn, ['p6', 'p7'], '5').defn
    const r = ops.mergeBoolean(d, ev(d), b.shapeId)
    expect(r.defn.shapes.map((s) => [s.id, s.name, s.kind])).toEqual([['s1', 'union1', 'polygon']])
    const fillets = r.defn.shapes[0].points.filter((p) => p.fillet === '5').map((p) => ev(r.defn).points[p.id])
    expect(fillets).toEqual(expect.arrayContaining([[0, -10], [0, 10]]))
  })
})
