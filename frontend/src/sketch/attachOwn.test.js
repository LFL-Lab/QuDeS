import { describe, expect, it } from 'vitest'
import golden from '../../../backend/tests/fixtures/sketch_golden.json'
import { evaluate, withDefaults } from './model.js'
import * as ops from './ops.js'

// An attachment's parameters of each side's own (sketch/ops.js attachParams, setAttachOwn, setSiteValue): the claw's size
// on each arm of a cross is its own - changing it on one side leaves the others as they are.

// a bar with a claw on its east end: the claw's width is claw_w (only the claw uses it), the bar's length arm (both use it)
const cross = () => {
  let d = withDefaults({ name: 'X' })
  d = ops.addParam(d, 'arm', 100).defn
  d = ops.addParam(d, 'claw_w', 60).defn
  d = ops.addRect(d, -10, -10, 100, 10).defn // s1, the bar
  d = ops.setPointField(d, 'p2', 'x', 'arm')
  d = ops.addRect(d, 110, -30, 120, 30).defn // s2, the claw
  d = ops.setPointField(d, 'p5', 'x', 'arm + 10')
  d = ops.setPointField(d, 'p5', 'y', '-claw_w/2')
  d = ops.setPointField(d, 'p7', 'y', 'claw_w/2')
  return d
}
const halfWidth = (shape) => Math.max(...shape.polygon.map((p) => Math.abs(p[1])))

describe('parameters of each side of an attachment', () => {
  it('making the attachment makes the parameters only its drawing uses its sides\' own; shared ones stay shared', () => {
    const d = cross()
    expect(ops.attachParams({ ...d, shapes: [...d.shapes, { id: 's9', kind: 'attach', of: ['s2'], pins: [], sites: [{ name: 'east' }] }] }, 's9')).toEqual({ inside: ['arm', 'claw_w'], alone: ['claw_w'] })
    const r = ops.addAttach(d, ['s2'], evaluate(d), 'claw')
    expect(r.defn.shapes.find((s) => s.id === r.shapeId).own).toEqual(['claw_w'])
  })

  it('a new side starts from the value now; changing the parameter (the first side) leaves it, its own value changes it alone', () => {
    let d = cross()
    const { defn, shapeId } = ops.addAttach(d, ['s2'], evaluate(d), 'claw')
    d = ops.addQuarterTurns(defn, shapeId)
    const sites = () => d.shapes.find((s) => s.id === shapeId).sites
    expect(sites().slice(1).map((x) => x.values)).toEqual([{ claw_w: 60 }, { claw_w: 60 }, { claw_w: 60 }])
    const north = () => evaluate(d).shapes.find((s) => s.id === shapeId).sites[1]
    expect(halfWidth(north().shapes[0])).toBeCloseTo(30)
    // the parameter is the east claw's: the north one keeps its 60
    d = ops.setParam(d, 'claw_w', { value: 40 })
    expect(halfWidth(evaluate(d).shapes.find((s) => s.id === 's2'))).toBeCloseTo(20)
    expect(halfWidth(north().shapes[0])).toBeCloseTo(30)
    // and the north one changes on its own
    d = ops.setSiteValue(d, shapeId, 1, 'claw_w', '24').defn
    expect(halfWidth(north().shapes[0])).toBeCloseTo(12)
    expect(halfWidth(evaluate(d).shapes.find((s) => s.id === 's2'))).toBeCloseTo(20)
    expect(ops.setSiteValue(d, shapeId, 1, 'claw_w', 'wide').error).toMatch(/is a number/)
  })

  it('a shared parameter can be made each side\'s own, and back; renaming or deleting the parameter follows', () => {
    let d = cross()
    const { defn, shapeId } = ops.addAttach(d, ['s2'], evaluate(d), 'claw')
    d = ops.addSite(defn, shapeId)
    d = ops.setAttachOwn(d, shapeId, 'arm', true, 100).defn
    const a = () => d.shapes.find((s) => s.id === shapeId)
    expect(a().own).toEqual(['claw_w', 'arm'])
    expect(a().sites[1].values).toEqual({ claw_w: 60, arm: 100 })
    d = ops.renameParam(d, 'claw_w', 'cw').defn
    expect(a().own).toEqual(['cw', 'arm'])
    expect(a().sites[1].values).toEqual({ cw: 60, arm: 100 })
    d = ops.setAttachOwn(d, shapeId, 'arm', false).defn
    expect(a().own).toEqual(['cw'])
    expect(a().sites[1].values).toEqual({ cw: 60 })
  })

  it('the golden claw cross with the claw\'s width each side\'s own: the north claw is drawn 40 wide, the others 60', () => {
    const ev = evaluate(golden.claw_cross_own.definition)
    const sites = ev.shapes.find((s) => s.kind === 'attach').sites
    expect(sites.map((x) => x.values?.claw_w)).toEqual([undefined, 40, 60, 60, 60])
  })
})
