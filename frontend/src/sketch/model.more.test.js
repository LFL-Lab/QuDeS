import { describe, expect, it } from 'vitest'
import { attachPinNames, bindingTargets, evaluate, evaluateDetailed, siteAngle, siteMatrix, sitePoint, withDefaults } from './model.js'
import * as ops from './ops.js'

// Evaluating a Component builder definition (sketch/model.js) when parts of it are wrong, and the small helpers of sides and
// constraints. The happy paths are pinned to the backend by sketch.golden.test.js; this file states the rules for problems:
//
// evaluate(defn, overrides) never throws. Each formula that cannot be read or computed is listed in `errors` as
// { kind: 'param' | 'point' | 'shape' | 'pin', id, message }, and whatever it places is left out of the result (the shape,
// the corner, the pin) - so the canvas draws everything else. A formula that depends on a broken one fails with "Depends on
// something that has an error"; a formula that depends on itself names the loop. `overrides` ({ name: value }) replace
// parameter values (how the cue and each side's own values are computed). Shape-specific rules: a circle needs a positive
// radius, a path a positive width, a repeat a whole number of copies from 1 to 1000 (and the shape it copies drawn before
// it), a boolean's rounded corner a radius of 0 or more.

const base = () => withDefaults({ name: 'Demo' })
const rect = (d = base(), box = [-40, -20, 40, 20]) => ops.addRect(d, ...box).defn

describe('withDefaults', () => {
  it('fills every optional field: Qiskit Metal, default settings, parameters as micrometers not exposed', () => {
    const d = withDefaults({ params: [{ name: 'w', value: 1 }], settings: { arc_resolution: 16 } })
    expect(d).toEqual({
      version: 1,
      name: '',
      description: '',
      target: 'metal',
      settings: { arc_resolution: 16, circle_segments: 64 },
      params: [{ name: 'w', value: 1, unit: 'um', exposed: false, label: '', metal_default: null }],
      shapes: [],
      pins: [],
      constraints: [],
    })
  })
})

describe('evaluating a definition with problems', () => {
  it('a parameter that cannot be read is listed and what uses it is left out', () => {
    let d = ops.addParam(rect(), 'w', '2 +', { exposed: false }).defn
    d = ops.setPointField(d, 'p2', 'x', 'w')
    const ev = evaluate(d)
    expect(ev.ok).toBe(false)
    expect(ev.errors).toContainEqual({ kind: 'param', id: 'w', message: 'Cannot read "2 +": it ends too early' })
    // a formula that uses it is told the name is unknown (as the backend does: the parameter that cannot be read has no formula)
    expect(ev.errors).toContainEqual({ kind: 'point', id: 'p2', message: 'Unknown name "w"' })
    expect(ev.errors).toContainEqual({ kind: 'point', id: 'p3', message: 'Depends on something that has an error' }) // p3 x follows p2 x
    expect(ev.params.w).toBeNull()
    expect(ev.shapes).toEqual([]) // its shape needs every corner
    expect(ev.points.p1).toBeUndefined()
  })

  it('an unknown name and a loop are reported where they are', () => {
    let d = ops.addParam(base(), 'a', 'b + 1', { exposed: false }).defn
    d = ops.addParam(d, 'b', 'a * 2', { exposed: false }).defn
    d = ops.addParam(d, 'c', 'nobody', { exposed: false }).defn
    const { errors } = evaluate(d)
    expect(errors).toContainEqual({ kind: 'param', id: 'c', message: 'Unknown name "nobody"' })
    expect(errors.find((e) => e.id === 'a').message).toMatch(/^This formula depends on itself \(through /)
  })

  it('with several unknown names the last alphabetically is reported, as the backend does', () => {
    const d = ops.addParam(base(), 'c', 'foo + bar', { exposed: false }).defn
    expect(evaluate(d).errors).toContainEqual({ kind: 'param', id: 'c', message: 'Unknown name "foo"' })
  })

  it('overrides replace parameter values', () => {
    let d = ops.addParam(rect(), 'w', 80).defn
    d = ops.setPointField(d, 'p2', 'x', 'w/2')
    expect(evaluate(d, { w: 100 }).points.p2[0]).toBe(50)
    expect(evaluate(d, { w: '30' }).params.w).toBe(30)
  })

  it('a circle needs a positive radius; a circle with a broken center is left out', () => {
    let d = ops.addCircle(base(), 0, 0, 5).defn
    d = ops.setShape(d, 's1', { r: '0' })
    expect(evaluate(d).errors).toEqual([{ kind: 'shape', id: 's1', message: 'A circle needs a positive radius' }])
    d = ops.setShape(d, 's1', { r: '5', cx: 'oops' })
    expect(evaluate(d).shapes).toEqual([])
  })

  it('a path needs a positive width; a broken width leaves the path out', () => {
    let d = ops.addPath(base(), [[0, 0], [10, 0]], 4).defn
    d = ops.setShape(d, 's1', { width: '-1' })
    expect(evaluate(d).errors).toEqual([{ kind: 'shape', id: 's1', message: 'A path needs a positive width' }])
    d = ops.setShape(d, 's1', { width: 'x +' })
    const ev = evaluate(d)
    expect(ev.shapes).toEqual([])
    expect(ev.points.p1).toEqual([0, 0]) // its corners are still placed
  })

  it('a repeat needs a whole number of copies from 1 to 1000, and its shape', () => {
    let d = rect()
    d = ops.addRepeat(d, 's1', { count: '2.5', dx: '100' }).defn
    expect(evaluate(d).errors).toEqual([{ kind: 'shape', id: 's2', message: 'The number of copies must be a whole number from 1 to 1000 (it is 2.5)' }])
    d = ops.setShape(d, 's2', { count: '1001' })
    expect(evaluate(d).errors[0].message).toBe('The number of copies must be a whole number from 1 to 1000 (it is 1001)')
    d = ops.setShape(d, 's2', { count: '0' })
    expect(evaluate(d).errors[0].message).toBe('The number of copies must be a whole number from 1 to 1000 (it is 0)')
    d = ops.setShape(d, 's2', { count: '1/3' })
    expect(evaluate(d).errors[0].message).toBe('The number of copies must be a whole number from 1 to 1000 (it is 0.333333)')
    d = ops.setShape(d, 's2', { count: '2', dx: 'bad +' })
    expect(evaluate(d).shapes.map((s) => s.id)).toEqual(['s1'])
    // the shape it copies broken: the repeat is left out without an error of its own
    d = ops.setShape(d, 's2', { dx: '100' })
    d = ops.setPointField(d, 'p1', 'x', 'nope')
    const ev = evaluate(d)
    expect(ev.shapes).toEqual([])
    expect(ev.errors.every((e) => e.id !== 's2')).toBe(true)
  })

  it('a repeat draws its copies one step apart, on the layer of its shape', () => {
    let d = rect()
    d = ops.setShape(d, 's1', { layer: 'gap' })
    d = ops.addRepeat(d, 's1', { count: '3', dx: '100', dy: '5' }).defn
    expect(evaluate(d).shapes[1]).toMatchObject({ kind: 'repeat', layer: 'gap', count: 3, offsets: [[100, 5], [200, 10]] })
  })

  it('a connection between circles that cannot be computed is left out', () => {
    let d = ops.addCircle(base(), 0, 0, 10).defn
    d = ops.addCircle(d, 60, 0, 10).defn
    d = ops.addBridge(d, 's1', 's2', evaluate(d)).defn
    expect(evaluate(d).shapes.map((s) => s.id)).toEqual(['s1', 's2', 's3'])
    expect(evaluate(ops.setShape(d, 's3', { radius: 'q*' })).shapes.map((s) => s.id)).toEqual(['s1', 's2'])
    expect(evaluate(ops.setShape(d, 's2', { r: '-1' })).shapes.map((s) => s.id)).toEqual(['s1'])
  })

  it('a boolean: a rounded corner needs a radius of 0 or more; one at a corner that is not placed leaves the result out', () => {
    let d = rect()
    d = rect(d, [-10, -5, 10, 5])
    d = ops.addBoolean(d, ['s1'], ['s2'], 'subtract').defn
    d = ops.roundBooleanCorners(d, ['p5'], '-2').defn
    expect(evaluate(d).errors).toEqual([{ kind: 'shape', id: 's3', message: 'The rounding at p5 needs a radius of 0 or more' }])
    expect(evaluate(d).shapes.map((s) => s.id)).toEqual(['s1', 's2'])
    d = ops.setBooleanRound(d, 's3', 'p5', '2')
    expect(evaluate(d).shapes[2]).toMatchObject({ kind: 'boolean', op: 'subtract', a: ['s1'], b: ['s2'], rounds: [{ at: 'p5', x: -10, y: -5, r: 2 }] })
    // a shape it combines broken: the boolean is left out
    expect(evaluate(ops.setPointField(d, 'p6', 'x', 'nah')).shapes.map((s) => s.id)).toEqual(['s1'])
  })

  it('an attachment side with a broken formula leaves the attachment out', () => {
    let d = rect(rect(), [60, -10, 80, 10])
    d = ops.addAttach(d, ['s2'], evaluate(d), 'claw').defn
    d = ops.addSite(d, 's3')
    expect(evaluate(d).shapes.find((s) => s.id === 's3').sites.map((s) => s.name)).toEqual(['east', 'north'])
    d = ops.setSite(d, 's3', 1, { dx: 'nope' }).defn
    const ev = evaluate(d)
    expect(ev.shapes.find((s) => s.id === 's3')).toBeUndefined()
    expect(ev.errors).toContainEqual({ kind: 'shape', id: 's3', message: 'Unknown name "nope"' })
  })

  it('a pin with a broken formula is left out', () => {
    let d = ops.addPin(base(), { name: 'a', x: 'nope' }).defn
    d = ops.addPin(d, { name: 'b', x: 3 }).defn
    const ev = evaluate(d)
    expect(ev.pins.map((p) => p.name)).toEqual(['b'])
    expect(ev.errors).toEqual([{ kind: 'pin', id: 'a', message: 'Unknown name "nope"' }])
  })

  it('evaluateDetailed also gives each corner its fillet and chamfer, 0 where they cannot be computed', () => {
    let d = rect()
    d = ops.setCorner(d, 'p1', 'fillet', '5')
    d = ops.setCorner(d, 'p2', 'chamfer', 'bad')
    const { corners } = evaluateDetailed(d)
    expect(corners.p1).toEqual({ fillet: 5, chamfer: 0 })
    expect(corners.p2).toEqual({ fillet: 0, chamfer: 0 })
  })
})

describe('constraints as formulas', () => {
  it('symmetric across a horizontal line mirrors y and copies x; across a vertical line the other way', () => {
    let d = { ...rect(rect(), [60, -10, 80, 10]), constraints: [] }
    d = { ...d, constraints: [{ id: 'k1', type: 'symmetric', a: 'p1', b: 'p5', axis: 'x', about: '10' }] }
    expect(evaluate(d).points.p5).toEqual([-40, 40]) // p1 = (-40, -20) mirrored about y = 10
    d = { ...d, constraints: [{ id: 'k1', type: 'symmetric', a: 'p1', b: 'p5', axis: 'y', about: '0' }] }
    expect(evaluate(d).points.p5).toEqual([40, -20])
  })

  it('which coordinates each kind of constraint drives', () => {
    expect(bindingTargets({ type: 'horizontal', a: 'p1', b: 'p2' })).toEqual([['p2', 'y']])
    expect(bindingTargets({ type: 'vertical', a: 'p1', b: 'p2' })).toEqual([['p2', 'x']])
    for (const type of ['symmetric', 'coincident', 'length']) expect(bindingTargets({ type, a: 'p1', b: 'p2' })).toEqual([['p2', 'x'], ['p2', 'y']])
    expect(bindingTargets({ type: 'distance', a: 'p1', b: 'p2', axis: 'y' })).toEqual([['p2', 'y']])
    expect(bindingTargets({ type: 'distance', a: 'p1', b: 'p2', axis: 'y', mid: '0' })).toEqual([['p1', 'y'], ['p2', 'y']])
    expect(bindingTargets({ type: 'fixed', a: 'p1' })).toEqual([])
  })
})

describe('sides of an attachment', () => {
  it('a quarter turn is exact; a flip across x or y comes before the turn; then the move', () => {
    expect(sitePoint(siteMatrix(90, 0, 0, 0, 0), 10, 0)).toEqual([0, 10])
    expect(sitePoint(siteMatrix(-90, 0, 0, 0, 0), 10, 0)).toEqual([0, -10])
    expect(sitePoint(siteMatrix(0, 0, 5, 0, 0, 'x'), 3, 1)).toEqual([3, 9]) // flipped across y = 5
    expect(sitePoint(siteMatrix(0, 5, 0, 0, 0, 'y'), 1, 3)).toEqual([9, 3]) // flipped across x = 5
    expect(sitePoint(siteMatrix(180, 10, 0, 1, 2), 20, 0)).toEqual([1, 2]) // turned about (10, 0), then moved
    const m = siteMatrix(45, 0, 0, 0, 0)
    expect(sitePoint(m, 1, 0).map((v) => +v.toFixed(6))).toEqual([0.707107, 0.707107])
  })

  it("a pin's direction after the flip and the turn", () => {
    expect(siteAngle(0, 90)).toBe(90)
    expect(siteAngle(30, 0, 'x')).toBe(330)
    expect(siteAngle(30, 0, 'y')).toBe(150)
    expect(siteAngle(270, 180)).toBe(90)
  })

  it('pin names: the side name for a single pin, <pin>_<side> for several; on all sides or on the one named', () => {
    expect(attachPinNames({ pins: ['tip'], sites: [{ name: 'east' }, { name: 'west' }] })).toEqual(['east', 'west'])
    expect(attachPinNames({ pins: ['a', 'b'], sites: [{ name: 'east' }] })).toEqual(['a_east', 'b_east'])
    expect(attachPinNames({ pins: ['a', 'b'], sites: [{ name: 'east' }, { name: 'west' }] }, 'west')).toEqual(['a_west', 'b_west'])
  })
})
