import { describe, expect, it } from 'vitest'
import { mismatchedEnds, removePart, smoothConnect, taperedEnds, taperProblemsOf, taperSpecsOf, umOf, unsmoothConnect } from './routeTaper.js'

const inst = (id, component) => ({ id, component, params: {}, x: 0, y: 0, rotation: 0, mirror: false })
const doc = {
  tool: 'metal', name: 'd', chip: { size_x: 5, size_y: 5 },
  instances: [inst('LP1', 'LaunchpadWirebond'), inst('LP2', 'LaunchpadWirebond')],
  connections: [{ id: 'c1', a: { instance: 'LP1', port: 'tie' }, b: { instance: 'LP2', port: 'tie' }, kind: 'route', params: { trace_gap: '8um' } }],
}
const pin = { width: 0.01, gap: 0.006 } // 10 / 6 um
// a taper class of the user's (QUDES_TAPER = True) with options and pins of its own names, as the library lists it
const LIB = [
  { name: 'LaunchpadWirebond' },
  { name: 'MyTaper', taper: { options: { trace_width_start: 'w1', trace_gap_start: 'g1', trace_width_end: 'w2', trace_gap_end: 'g2', length: 'len' }, pins: { start: 'in', end: 'out' } } },
  { name: 'Broken', taper: { problem: 'Broken says QUDES_TAPER = True but has no option length' } },
]
const specs = taperSpecsOf(LIB)
const taper = { name: 'MyTaper', ...specs.MyTaper }

describe('smooth connect', () => {
  it('lengths in um', () => {
    expect(umOf('8um')).toBe(8)
    expect(umOf(' 7.5 µm')).toBe(7.5)
    expect(umOf('8mm')).toBeNull()
  })

  it('the library\'s taper classes, and the ones that cannot be used with why', () => {
    expect(Object.keys(specs)).toEqual(['MyTaper'])
    expect(taperProblemsOf(LIB)).toEqual([{ name: 'Broken', problem: 'Broken says QUDES_TAPER = True but has no option length' }])
  })

  it('finds the ends whose pin is not the route\'s size', () => {
    expect(mismatchedEnds(doc.connections[0], { a: pin, b: pin })).toEqual(['a', 'b'])
    expect(mismatchedEnds(doc.connections[0], { a: pin, b: { width: 0.01, gap: 0.008 } })).toEqual(['a'])
    expect(mismatchedEnds({ ...doc.connections[0], params: {} }, { a: pin, b: pin })).toEqual([]) // the defaults: 10 / 6
  })

  it('puts the chosen taper snapped onto each such pin, the route running between their far ends', () => {
    const r = smoothConnect(doc, 'c1', { a: pin, b: pin }, 25, taper)
    const [t1, t2] = r.doc.instances.filter((i) => i.component === 'MyTaper')
    expect(r.tapers).toEqual([t1.id, t2.id])
    expect(t1.params).toEqual({ len: '25um', w1: '10um', g1: '6um', w2: '10um', g2: '8um' }) // the class's own option names
    const route = r.doc.connections.find((c) => c.id === 'c1')
    expect(route.a).toEqual({ instance: t1.id, port: 'out' })
    expect(route.b).toEqual({ instance: t2.id, port: 'out' })
    expect(route.params).toEqual({ trace_gap: '8um' })
    const snaps = r.doc.connections.filter((c) => c.kind === 'snap')
    expect(snaps.map((s) => [s.a, s.b])).toEqual([
      [{ instance: 'LP1', port: 'tie' }, { instance: t1.id, port: 'in' }],
      [{ instance: 'LP2', port: 'tie' }, { instance: t2.id, port: 'in' }],
    ])
    expect(new Set(r.doc.connections.map((c) => c.id)).size).toBe(3)
  })

  it('without a taper class chosen it changes nothing', () => {
    expect(smoothConnect(doc, 'c1', { a: pin, b: pin }, 25, null)).toEqual({ doc, tapers: [] })
  })

  it('undone: the tapers go and the route ends on the pins again', () => {
    const r = smoothConnect(doc, 'c1', { a: pin, b: pin }, 25, taper)
    expect(Object.keys(taperedEnds(r.doc, r.doc.connections.find((c) => c.id === 'c1'), specs))).toEqual(['a', 'b'])
    expect(taperedEnds(r.doc, r.doc.connections.find((c) => c.id === 'c1'), {})).toEqual({}) // not a taper class
    const u = unsmoothConnect(r.doc, 'c1', specs)
    expect(u.tapers).toEqual(r.tapers)
    expect(u.doc.instances.map((i) => i.id)).toEqual(['LP1', 'LP2'])
    expect(u.doc.connections).toEqual(doc.connections)
    expect(taperedEnds(u.doc, u.doc.connections[0], specs)).toEqual({})
  })
})

describe('removing a taper', () => {
  it('keeps its route: the route ends on the pin the taper was snapped onto', () => {
    const r = smoothConnect(doc, 'c1', { a: pin, b: pin }, 25, taper)
    const [t1] = r.tapers
    const after = removePart(r.doc, t1, specs)
    expect(after.instances.some((i) => i.id === t1)).toBe(false)
    const route = after.connections.find((c) => c.id === 'c1')
    expect(route.a).toEqual({ instance: 'LP1', port: 'tie' })
    expect(route.b).toEqual({ instance: r.tapers[1], port: 'out' }) // the other taper stays
    expect(after.connections.filter((c) => c.kind === 'snap')).toHaveLength(1)
  })

  it('any other component goes with its connections', () => {
    expect(removePart(doc, 'LP1', specs).connections).toEqual([])
  })
})
