import { describe, expect, it } from 'vitest'
import { paramCue } from './cue.js'
import { evaluateDetailed, withDefaults } from './model.js'
import * as ops from './ops.js'

// More of what a parameter stands for on the canvas (sketch/cue.js; the main rules are in cue.test.js). paramCue gives one
// arrow ({ a, b, axis, label }) where the drawing measures the parameter, marks ([x, y]) on what it rounds or places, and
// the shapes it moves. When a shape's size is exactly the parameter the arrow is labeled "<name> = <value>"; when it only
// enters into it (cx = 2*c), the arrow is labeled with that formula and its value. Covered here: a circle's center, a
// repeat's step, a pin's width, a boolean's rounded corner, a pin it only places, and the shapes outlined for a connection or
// an attachment side.

const cueOf = (d0, name) => {
  const d = withDefaults(d0)
  const { result, corners } = evaluateDetailed(d)
  return paramCue(d, { ...result, corner: corners }, name)
}
const r6 = (v) => Math.round(v * 1e6) / 1e6
const rounded = (dim) => ({ ...dim, a: dim.a.map(r6), b: dim.b.map(r6) })
const base = () => withDefaults({ name: 'X' })

describe('paramCue, more shapes', () => {
  it("a circle's center: an arrow from the axis to the center, labeled with the formula when it is not the parameter itself", () => {
    let d = ops.addParam(base(), 'c', 30).defn
    d = ops.addCircle(d, 0, 0, 5).defn
    d = ops.setShape(d, 's1', { cx: '2*c', cy: '1' })
    expect(cueOf(d, 'c').dims.map(rounded)).toEqual([{ a: [0, 1], b: [60, 1], axis: 'x', label: '2*c = 60' }])
    expect(cueOf(d, 'c').shapes).toEqual(['s1'])
    d = ops.setShape(d, 's1', { cx: '1', cy: 'c' })
    expect(cueOf(d, 'c').dims.map(rounded)).toEqual([{ a: [1, 0], b: [1, 30], axis: 'y', label: 'c = 30' }])
  })

  it("a repeat's step: an arrow from a corner of the shape to the same corner of the first copy", () => {
    let d = ops.addParam(base(), 'pitch', 50).defn
    d = ops.addRect(d, 0, 0, 10, 10).defn
    d = ops.addRepeat(d, 's1', { count: '3', dx: 'pitch', dy: '0' }).defn
    const cue = cueOf(d, 'pitch')
    expect(cue.dims.map(rounded)).toEqual([{ a: [0, 0], b: [50, 0], axis: 'x', label: 'pitch = 50' }])
    expect(cue.shapes).toEqual(['s2'])
    // a step along y only
    expect(cueOf(ops.setShape(d, 's2', { dx: '0', dy: 'pitch' }), 'pitch').dims[0]).toMatchObject({ axis: 'y', label: 'pitch = 50' })
  })

  it('a step along both x and y is an arrow along the step, not labeled as the parameter with the diagonal length', () => {
    let d = ops.addParam(base(), 'pitch', 50).defn
    d = ops.addRect(d, 0, 0, 10, 10).defn
    d = ops.addRepeat(d, 's1', { count: '3', dx: 'pitch', dy: 'pitch' }).defn
    const [dim] = cueOf(d, 'pitch').dims.map(rounded)
    expect(dim).toMatchObject({ a: [0, 0], b: [50, 50], axis: null })
    expect(dim.label).not.toBe('pitch = 70.7107')
    expect(dim.label).toBe('hypot(pitch,pitch) = 70.7107')
  })

  it('a repeat whose count is the parameter is outlined but has no arrow', () => {
    let d = ops.addParam(base(), 'n', 4).defn
    d = ops.addRect(d, 0, 0, 10, 10).defn
    d = ops.addRepeat(d, 's1', { count: 'n', dx: '20', dy: '0' }).defn
    const cue = cueOf(d, 'n')
    expect(cue.shapes).toEqual(['s2'])
  })

  it("a pin's width: an arrow across the pin", () => {
    let d = ops.addParam(base(), 'pw', 10).defn
    d = ops.addPin(d, { name: 'a', x: 5, y: 0, angle: 0, width: 'pw' }).defn
    expect(cueOf(d, 'pw').dims.map(rounded)).toEqual([{ a: [5, 5], b: [5, -5], axis: null, label: 'pw = 10' }])
  })

  it('a pin it only places is marked where the pin is', () => {
    let d = ops.addParam(base(), 'px', 7).defn
    d = ops.addPin(d, { name: 'a', x: 'px*2', y: 3 }).defn
    expect(cueOf(d, 'px')).toMatchObject({ dims: [], points: [[14, 3]] })
  })

  it("a boolean's rounded corner is marked where it is", () => {
    let d = ops.addParam(base(), 'rr', 3).defn
    d = ops.addRect(d, -40, -20, 40, 20).defn
    d = ops.addRect(d, -10, -5, 10, 5).defn
    d = ops.addBoolean(d, ['s1'], ['s2'], 'subtract').defn
    d = ops.roundBooleanCorners(d, ['p5'], 'rr').defn
    expect(cueOf(d, 'rr').points).toEqual([[-10, -5]])
  })

  it('a connection or an attachment side that uses it is outlined', () => {
    let d = ops.addParam(base(), 'neck', 40).defn
    d = ops.addCircle(d, 0, 0, 10).defn
    d = ops.addCircle(d, 60, 0, 10).defn
    d = ops.addBridge(d, 's1', 's2', evaluateDetailed(d).result).defn
    d = ops.setShape(d, 's3', { style: 'arc', radius: 'neck' })
    expect(cueOf(d, 'neck').shapes).toEqual(['s3'])
    let a = ops.addParam(base(), 'arm', 100).defn
    a = ops.addRect(a, 60, -10, 80, 10).defn
    a = ops.addAttach(a, ['s1'], evaluateDetailed(a).result, 'claw').defn
    a = ops.addSite(a, 's2')
    a = ops.setSite(a, 's2', 1, { dx: 'arm' }).defn
    expect(cueOf(a, 'arm').shapes).toEqual(['s2'])
  })

  it('a shape that cannot be evaluated is skipped', () => {
    let d = ops.addParam(base(), 'r', 5).defn
    d = ops.addCircle(d, 0, 0, 5).defn
    d = ops.setShape(d, 's1', { r: 'r', cx: 'broken +' })
    expect(cueOf(d, 'r')).toMatchObject({ dims: [], points: [], shapes: [] })
  })
})
