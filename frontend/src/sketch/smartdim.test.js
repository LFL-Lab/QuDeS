import { describe, expect, it } from 'vitest'
import { evaluate, withDefaults } from './model.js'
import * as ops from './ops.js'
import * as smartdim from './smartdim.js'
import { applyDim, samePick, showDim, smartDims } from './smartdim.js'

// The Smart dimension tool (sketch/smartdim.js): picks of corners, sides and the origin give live measurements - length,
// distance, dx / dy, corner to side, side to side, angle, position from the origin - and each can be set to a typed value
// as a driving constraint (it then holds when other sizes change) or by moving the geometry once.

const empty = () => withDefaults({ name: 'Demo' })
const ev = (d) => evaluate(d)
const V = (pid) => ({ kind: 'vertex', pid })
const E = (sid, index) => ({ kind: 'edge', sid, index })
const O = { kind: 'origin' }
const dimsOf = (d, picks) => smartDims(d, ev(d), picks).dims
const one = (d, picks, label) => dimsOf(d, picks).find((x) => x.label === label)
const set = (d, picks, label, mode, text) => {
  const r = applyDim(d, one(d, picks, label), mode, text)
  expect(r.error).toBeUndefined()
  return r.defn
}
const dist = (p, q) => Math.hypot(q[0] - p[0], q[1] - p[1])

// p1 (0,0) p2 (100,0) p3 (100,50) p4 (0,50) of a rectangle; p5 (150,10) p6 (190,40) p7 (150,90) of a free triangle
const sketch = () => {
  const r = ops.addRect(empty(), 0, 0, 100, 50).defn
  return ops.addPolygon(r, [[150, 10], [190, 40], [150, 90]]).defn
}

describe('measuring', () => {
  it('a side: its length; a slanted one also its dx and dy', () => {
    const d = sketch()
    expect(dimsOf(d, [E('s1', 0)]).map((x) => [x.label, x.value])).toEqual([['Length', 100]])
    expect(dimsOf(d, [E('s2', 0)]).map((x) => [x.label, x.value])).toEqual([['Length', 50], ['Horizontal (dx)', 40], ['Vertical (dy)', 30]])
    expect(showDim(one(d, [E('s2', 0)], 'Length'))).toBe('50 µm')
  })

  it('two corners: distance, dx and dy; a corner alone or with the origin: its position', () => {
    const d = sketch()
    expect(dimsOf(d, [V('p1'), V('p5')]).map((x) => [x.label, ops.round(x.value)])).toEqual([['Distance', ops.round(Math.hypot(150, 10))], ['Horizontal (dx)', 150], ['Vertical (dy)', 10]])
    const pos = dimsOf(d, [V('p6')]).map((x) => [x.label, x.value])
    expect(pos).toEqual([['x from the origin', 190], ['y from the origin', 40], ['Distance from the origin', Math.hypot(190, 40)]])
    expect(dimsOf(d, [O, V('p6')]).map((x) => x.label)).toEqual(pos.map((x) => x[0]))
    expect(dimsOf(d, [V('p6'), O]).map((x) => x.label)).toEqual(pos.map((x) => x[0]))
    expect(smartDims(d, ev(d), [O]).reason).toMatch(/pick a corner or a side/)
  })

  it('a corner and a side, either order: the distance square to the side', () => {
    const d = sketch()
    const m = one(d, [V('p6'), E('s1', 1)], 'Distance to the side') // the right side x = 100
    expect(m.value).toBeCloseTo(90, 9)
    expect(m.axis).toBe('x')
    expect(one(d, [E('s1', 1), V('p6')], 'Distance to the side').value).toBeCloseTo(90, 9)
    expect(one(d, [V('p1'), E('s2', 0)], 'Distance to the side').axis).toBeNull() // slanted
  })

  it('two parallel sides: the distance between them; two others: the angle between them', () => {
    const d = sketch()
    expect(one(d, [E('s1', 0), E('s1', 2)], 'Distance between the sides').value).toBeCloseTo(50, 9)
    expect(one(d, [E('s1', 0), E('s1', 1)], 'Angle between the sides').value).toBeCloseTo(90, 9)
    const a = one(d, [E('s2', 0), E('s2', 1)], 'Angle between the sides') // at p6, between p6->p5 and p6->p7
    const want = Math.acos(((-40) * -40 + -30 * 50) / (50 * Math.hypot(40, 50))) * (180 / Math.PI)
    expect(a.value).toBeCloseTo(want, 9)
    expect(a.unit).toBe('°')
  })

  it('the same part twice, or a part that is gone, measures nothing', () => {
    const d = sketch()
    expect(smartDims(d, ev(d), [V('p1'), V('p1')]).dims).toEqual([])
    expect(smartDims(d, ev(d), [V('p99')]).dims).toEqual([])
    expect(samePick(E('s1', 0), E('s1', 0))).toBe(true)
    expect(samePick(E('s1', 0), E('s1', 1))).toBe(false)
  })
})

describe('setting a measurement as a constraint', () => {
  it('a rectangle side: the width holds when the rectangle is moved by its corner', () => {
    let d = set(sketch(), [E('s1', 0)], 'Length', 'constrain', '120')
    expect(dist(ev(d).points.p1, ev(d).points.p2)).toBeCloseTo(120, 9)
    expect(d.constraints.some((c) => c.type === 'distance' && c.value === '120')).toBe(true)
    d = ops.setPointField(d, 'p1', 'x', '-30')
    expect(ev(d).points.p2[0]).toBeCloseTo(90, 9)
    // again: the same constraint is changed, not a second one added
    const again = set(d, [E('s1', 0)], 'Length', 'constrain', '80')
    expect(again.constraints.length).toBe(d.constraints.length)
  })

  it('a slanted side: a length constraint; a parameter name works as the value', () => {
    let d = ops.addParam(sketch(), 'arm', 70).defn
    d = set(d, [E('s2', 0)], 'Length', 'constrain', 'arm')
    expect(d.constraints.find((c) => c.type === 'length')).toMatchObject({ a: 'p5', b: 'p6', value: 'arm' })
    expect(dist(ev(d).points.p5, ev(d).points.p6)).toBeCloseTo(70, 9)
  })

  it('dx and dy between two corners of different shapes: distance constraints', () => {
    let d = set(sketch(), [V('p2'), V('p5')], 'Horizontal (dx)', 'constrain', '20')
    d = set(d, [V('p2'), V('p5')], 'Vertical (dy)', 'constrain', '0')
    const p = ev(d).points
    expect(p.p5[0] - p.p2[0]).toBeCloseTo(20, 9)
    expect(p.p5[1]).toBeCloseTo(p.p2[1], 9)
  })

  it('a corner to a vertical side, and two parallel sides', () => {
    let d = set(sketch(), [E('s1', 1), V('p5')], 'Distance to the side', 'constrain', '30')
    expect(ev(d).points.p5[0]).toBeCloseTo(130, 9)
    d = set(d, [E('s1', 0), E('s1', 2)], 'Distance between the sides', 'constrain', '70')
    expect(ev(d).points.p4[1] - ev(d).points.p1[1]).toBeCloseTo(70, 9)
  })

  it('the angle between two sides: it holds when the first side turns', () => {
    let d = set(sketch(), [E('s2', 0), E('s2', 1)], 'Angle between the sides', 'constrain', '60')
    expect(one(d, [E('s2', 0), E('s2', 1)], 'Angle between the sides').value).toBeCloseTo(60, 6)
    const len = dist(ev(d).points.p6, ev(d).points.p7)
    d = ops.setPointField(d, 'p5', 'y', '-20') // turns side p5-p6
    expect(one(d, [E('s2', 0), E('s2', 1)], 'Angle between the sides').value).toBeCloseTo(60, 6)
    expect(dist(ev(d).points.p6, ev(d).points.p7)).toBeCloseTo(len, 6) // the side keeps its length
  })

  it('what cannot be a constraint says why, and Move still works', () => {
    const d = sketch()
    const pos = one(d, [V('p6')], 'x from the origin')
    expect(applyDim(d, pos, 'constrain', '5').error).toMatch(/own coordinate/)
    expect(applyDim(d, one(d, [V('p1'), E('s2', 0)], 'Distance to the side'), 'constrain', '5').error).toMatch(/slanted/)
    expect(applyDim(d, pos, 'move', '-5').error).toMatch(/not negative/)
    expect(applyDim(d, pos, 'move', 'w').error).toMatch(/number/)
    expect(applyDim(d, pos, 'move', '').error).toMatch(/Type a value/)
  })
})

describe('moving once', () => {
  it('a corner to a position from the origin, nothing added', () => {
    const d = sketch()
    const out = set(d, [V('p6')], 'x from the origin', 'move', '210')
    expect(ev(out).points.p6).toEqual([210, 40])
    expect(out.constraints).toEqual(d.constraints)
    const r = set(d, [O, V('p6')], 'Distance from the origin', 'move', '100')
    expect(dist([0, 0], ev(r).points.p6)).toBeCloseTo(100, 4)
  })

  it('a slanted side to a new length along its direction', () => {
    const out = set(sketch(), [E('s2', 0)], 'Length', 'move', '100')
    const p = ev(out).points
    expect(p.p5).toEqual([150, 10])
    expect(p.p6[0]).toBeCloseTo(230, 6)
    expect(p.p6[1]).toBeCloseTo(70, 6)
    expect(out.constraints.length).toBe(2 * 2) // only the rectangle's own four
  })

  it('a rectangle side through what places it: its width changes, it stays a rectangle', () => {
    const out = set(sketch(), [E('s1', 0)], 'Length', 'move', '60')
    const p = ev(out).points
    expect(p.p2[0] - p.p1[0]).toBeCloseTo(60, 9)
    expect(p.p3[0]).toBeCloseTo(60, 9)
  })

  it('a corner to a side, two parallel sides, the angle', () => {
    let d = set(sketch(), [V('p5'), E('s1', 1)], 'Distance to the side', 'move', '10')
    expect(ev(d).points.p5[0]).toBeCloseTo(110, 9)
    d = set(sketch(), [E('s1', 0), E('s1', 2)], 'Distance between the sides', 'move', '20')
    expect(ev(d).points.p3[1]).toBeCloseTo(20, 9)
    d = set(sketch(), [E('s2', 0), E('s2', 1)], 'Angle between the sides', 'move', '90')
    expect(one(d, [E('s2', 0), E('s2', 1)], 'Angle between the sides').value).toBeCloseTo(90, 6)
    expect(d.constraints.length).toBe(4)
  })

  it('a fixed corner cannot be moved, and says so', () => {
    const d = ops.addConstraint(sketch(), ev(sketch()), { type: 'fixed', a: 'p6' }).defn
    expect(applyDim(d, one(d, [V('p6')], 'x from the origin'), 'move', '5').error).toMatch(/fixed/)
  })
})

describe('choosing what moves, as Smart measure does', () => {
  const { movers, smartDimsOf } = smartdim
  const pick = (d, picks, label) => smartDimsOf(d, ev(d), picks).dims.find((x) => x.label === label)
  const moversOf = (d, m) => movers(d, ev(d), m)

  it('two corners of two shapes: either corner, either whole shape, and the parameters that change it', () => {
    let d = ops.addParam(sketch(), 'w', 100).defn
    d = ops.setPointField(d, 'p2', 'x', 'w')
    const m = pick(d, [V('p2'), V('p5')], 'Horizontal (dx)')
    const list = moversOf(d, m)
    expect(list.map((x) => [x.label, x.ok])).toEqual([
      ['corner p5', true], ['corner p2', true], ['the whole shape shape2', true], ['the whole shape shape1', true], ['parameter w (now 100)', true],
    ])
    // the whole triangle moves: its shape is kept
    const whole = list.find((x) => x.id === 'shape:s2')
    const r = applyDim(d, m, 'move', '20', whole)
    expect(r.error).toBeUndefined()
    const p = ev(r.defn).points
    expect(p.p5[0] - p.p2[0]).toBeCloseTo(20, 6)
    expect([p.p6[0] - p.p5[0], p.p7[1] - p.p5[1]]).toEqual([40, 80])
    // or the parameter: the rectangle widens to 130
    const byW = applyDim(d, m, 'move', '20', list.find((x) => x.id === 'param:w'))
    expect(byW.defn.params[0].value).toBeCloseTo(130, 6)
    expect(ev(byW.defn).points.p5[0]).toBe(150)
  })

  it('a fixed corner is offered grayed out, with the reason; using it says so', () => {
    const d = ops.addConstraint(sketch(), ev(sketch()), { type: 'fixed', a: 'p5' }).defn
    const m = pick(d, [V('p2'), V('p5')], 'Distance')
    const fixed = moversOf(d, m).find((x) => x.id === 'corner:p5')
    expect(fixed.ok).toBe(false)
    expect(fixed.why).toMatch(/does not change/)
    expect(applyDim(d, m, 'move', '30', fixed).error).toMatch(/corner p5/)
    expect(moversOf(d, m).find((x) => x.id === 'corner:p2').ok).toBe(true)
  })

  it('constrain with a mover: that one moves to the value, then the dimension holds it there', () => {
    const d = sketch()
    const m = pick(d, [E('s1', 1), V('p5')], 'Distance to the side') // the rectangle's right side x = 100, p5 at x = 150
    const side = moversOf(d, m).find((x) => x.id === 'side:p2:p3')
    const r = applyDim(d, m, 'constrain', '30', side)
    expect(r.error).toBeUndefined()
    const p = ev(r.defn).points
    expect(p.p5[0]).toBe(150) // the corner stayed: the side came to it
    expect(p.p2[0]).toBeCloseTo(120, 6)
    expect(r.defn.constraints.some((c) => c.type === 'distance' && c.value === '30')).toBe(true)
  })

  it('an angle: the far corner or the side turns about where the sides meet', () => {
    const d = sketch()
    const m = pick(d, [E('s2', 0), E('s2', 1)], 'Angle between the sides')
    const list = moversOf(d, m)
    expect(list.some((x) => x.id.startsWith('shape:'))).toBe(false) // moving a whole shape does not turn it
    const r = applyDim(d, m, 'move', '75', list.find((x) => x.id === 'side:p6:p7'))
    expect(r.error).toBeUndefined()
    expect(pick(r.defn, [E('s2', 0), E('s2', 1)], 'Angle between the sides').value).toBeCloseTo(75, 4)
  })
})
