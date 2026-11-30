import { describe, expect, it } from 'vitest'
import { evaluate, withDefaults } from './model.js'
import * as ops from './ops.js'
import { dragPoint } from './solve.js'

// Which end of a distance dimension stays where it is when its value changes (ops.setDistanceKeep): the end it is measured
// from, the other one, or the middle - both ends then move by half, like a stub kept centered on the line it hangs from.

// a 60 x 70 stub, its height the parameter h: drawn from p1 (-30, -35) to p3 (30, 35), the height on the side p2-p3
const stub = () => {
  let d = withDefaults({ name: 'X' })
  d = ops.addParam(d, 'h', 70).defn
  d = ops.addRect(d, -30, -35, 30, 35).defn
  return ops.addConstraint(d, evaluate(d), { type: 'distance', a: 'p2', b: 'p3', axis: 'y', value: 'h' }).defn
}
const heightId = (d) => d.constraints.find((c) => c.type === 'distance').id
const ys = (d, h) => {
  const ev = evaluate(d, h === undefined ? null : { h })
  return ['p1', 'p2', 'p3', 'p4'].map((p) => Math.round(ev.points[p][1] * 1e6) / 1e6)
}
const keep = (d, at) => {
  const r = ops.setDistanceKeep(d, evaluate(d), heightId(d), at)
  expect(r.error).toBeUndefined()
  return r.defn
}

describe('setDistanceKeep', () => {
  it('as drawn, the end it is measured from stays: the top moves', () => {
    const d = stub()
    expect(ops.distanceKeep(d.constraints.find((c) => c.id === heightId(d)))).toBe('p2')
    expect(ys(d, 100)).toEqual([-35, -35, 65, 65])
  })

  it('keeping the middle, both sides move by half - the bottom side too, its level constraint turned around', () => {
    const d = keep(stub(), 'mid')
    expect(ys(d)).toEqual([-35, -35, 35, 35]) // nothing moves when it is chosen
    expect(ys(d, 100)).toEqual([-50, -50, 50, 50])
    const c = d.constraints.find((k) => k.id === heightId(d))
    expect(c).toMatchObject({ a: 'p2', b: 'p3', value: 'h', mid: '0' })
    expect(d.constraints.find((k) => k.type === 'horizontal' && [k.a, k.b].includes('p1'))).toMatchObject({ a: 'p2', b: 'p1' })
  })

  it('keeping the other end, the bottom moves instead; and back again', () => {
    const top = keep(stub(), 'p3')
    expect(ys(top, 100)).toEqual([-65, -65, 35, 35])
    expect(top.constraints.find((k) => k.id === heightId(top))).toMatchObject({ a: 'p3', b: 'p2', value: '-h' })
    const mid = keep(top, 'mid')
    expect(ys(mid, 100)).toEqual([-50, -50, 50, 50])
    const bottom = keep(mid, 'p2')
    expect(ys(bottom)).toEqual([-35, -35, 35, 35])
    expect(ys(bottom, 100)).toEqual([-35, -35, 65, 65])
  })

  it('a centered dimension: moving the shape moves its middle; dragging one end moves the other the other way', () => {
    const d = keep(stub(), 'mid')
    const moved = ops.translateShape(d, 's1', 0, 10)
    expect(ys(moved)).toEqual([-25, -25, 45, 45])
    expect(ys(moved, 100)).toEqual([-40, -40, 60, 60])
    const dragged = dragPoint(d, 'p3', [30, 45])
    expect(dragged.params.find((p) => p.name === 'h').value).toBeCloseTo(90)
    expect(ys(dragged)).toEqual([-45, -45, 45, 45])
  })

  it('an end set by something other than a level side, or placed by a formula, cannot move: it says so', () => {
    let d = stub()
    d = ops.addConstraint(d, evaluate(d), { type: 'fixed', a: 'p2' }).defn
    expect(ops.setDistanceKeep(d, evaluate(d), heightId(d), 'mid').error).toMatch(/cannot be kept: p2 is fixed/)
    const placed = ops.setPointField(stub(), 'p1', 'y', '-h/2') // the bottom side, through p1, is -h/2
    expect(ops.setDistanceKeep(placed, evaluate(placed), heightId(placed), 'mid').error).toMatch(/p2 y is placed by its formula -h\/2/)
  })
})
