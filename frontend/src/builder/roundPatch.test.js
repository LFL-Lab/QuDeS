import { describe, expect, it } from 'vitest'
import { evaluate, withDefaults } from '../sketch/model.js'
import * as ops from '../sketch/ops.js'
import { roundPatch } from './roundPatch.js'

// Rounded corners of a boolean's result on the canvas (builder/roundPatch.js): the piece a fillet at a corner of the
// combined shape adds - a junction where two shapes meet - or cuts - a corner pointing out - found by probing the shapes
// it combines, since the canvas never has the result's outline.

const area = (pts) => Math.abs(pts.reduce((t, p, i) => t + p[0] * pts[(i + 1) % pts.length][1] - pts[(i + 1) % pts.length][0] * p[1], 0)) / 2
const FILLET = (r) => (1 - Math.PI / 4) * r * r // between a right-angled corner and a quarter circle

// a pad, and a lead ending on its left side (its corners p5..p8; p6 and p7 where it meets the pad)
function padAndLead() {
  let d = withDefaults({ name: 'Pad' })
  d = ops.addRect(d, 0, -50, 100, 50).defn // s1: p1..p4
  d = ops.addRect(d, -100, -10, 0, 10).defn // s2: p5..p8
  const r = ops.addBoolean(d, ['s1', 's2'], [], 'union')
  return { d: r.defn, b: r.shapeId }
}

describe('roundPatch', () => {
  it('fills in the junction where two united shapes meet', () => {
    const { d, b } = padAndLead()
    const ev = evaluate(d)
    const entry = ev.shapes.find((s) => s.id === b)
    const patch = roundPatch(ev, entry, { x: 0, y: 10, r: 5 }, 64)
    expect(patch.add).toBe(true)
    expect(patch.points[0]).toEqual([0, 10])
    expect(area(patch.points)).toBeCloseTo(FILLET(5), 2)
    // it touches the lead's top 5 um left of the corner, and the pad's side 5 um above it
    expect(patch.points.slice(1).map((p) => p.map((v) => Math.round(v * 1e6) / 1e6))).toContainEqual([-5, 10])
    expect(patch.points.slice(1).map((p) => p.map((v) => Math.round(v * 1e6) / 1e6))).toContainEqual([0, 15])
  })

  it('cuts a corner that points out, and finds no corner in the middle of a side or inside the shape', () => {
    const { d, b } = padAndLead()
    const ev = evaluate(d)
    const entry = ev.shapes.find((s) => s.id === b)
    const out = roundPatch(ev, entry, { x: 100, y: 50, r: 10 }, 64)
    expect(out.add).toBe(false)
    expect(area(out.points)).toBeCloseTo(FILLET(10), 1)
    expect(roundPatch(ev, entry, { x: 100, y: 0, r: 5 })).toBeNull() // on a straight side
    expect(roundPatch(ev, entry, { x: 0, y: -50, r: 0 })).toBeNull() // no radius
  })

  it('a corner of a hole cut out of a shape is filled in', () => {
    let d = withDefaults({ name: 'Pocket' })
    d = ops.addRect(d, -70, -50, 70, 50, 'gap').defn
    d = ops.addRect(d, -50, -30, 50, 30).defn
    const r = ops.addBoolean(d, ['s1'], ['s2'], 'subtract')
    const ev = evaluate(r.defn)
    const patch = roundPatch(ev, ev.shapes.find((s) => s.id === r.shapeId), { x: -50, y: -30, r: 10 }, 64)
    expect(patch.add).toBe(true)
    expect(area(patch.points)).toBeCloseTo(FILLET(10), 1)
  })
})

// Rounding a boolean at corners of its shapes: the sketch operations roundBooleanCorners, setBooleanRound and
// releaseOperand, checked on the same fixtures as the patches above.
describe('rounding a boolean at corners of its shapes', () => {
  it('goes on the outermost boolean, keeps one radius per corner, and goes when the corner does', () => {
    const { d, b } = padAndLead()
    expect(ops.roundBooleanCorners(d, ['p6', 'p7'], '5').defn.shapes.find((s) => s.id === b).rounds).toEqual([
      { at: 'p6', r: '5' },
      { at: 'p7', r: '5' },
    ])
    let x = ops.roundBooleanCorners(d, ['p6', 'p7'], '5').defn
    x = ops.roundBooleanCorners(x, ['p6'], 'gap').defn
    expect(x.shapes.find((s) => s.id === b).rounds).toEqual([
      { at: 'p6', r: 'gap' },
      { at: 'p7', r: '5' },
    ])
    expect(evaluate(ops.setBooleanRound(x, b, 'p6', null)).shapes.find((s) => s.id === b).rounds.map((r) => r.at)).toEqual(['p7'])
    expect(ops.releaseOperand(x, b, 's2').defn.shapes.find((s) => s.id === b).rounds).toEqual([]) // the lead is out: its corners too
    expect(ops.roundBooleanCorners(withDefaults({ name: 'X', shapes: [] }), ['p1'], '5').error).toMatch(/combined in a boolean/)
    // a boolean around the first: the rounding is of the outer one, whose result is what is drawn
    let y = ops.addRect(d, 200, 0, 220, 20).defn
    y = ops.addBoolean(y, [b, y.shapes.at(-1).id], [], 'union').defn
    const outer = y.shapes.at(-1)
    expect(ops.roundBooleanCorners(y, ['p6'], '5').defn.shapes.find((s) => s.id === outer.id).rounds).toEqual([{ at: 'p6', r: '5' }])
  })
})
