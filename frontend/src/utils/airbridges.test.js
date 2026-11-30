import { describe, expect, it } from 'vitest'
import { airbridgesOf, isAirbridgeClass, placeAirbridges, pointAt, removeAirbridges, routeLine, setParamOn, spanOption, stations, straightRuns } from './airbridges.js'

const doc = { tool: 'metal', name: 'a', chip: { size_x: 2, size_y: 2 }, instances: [{ id: 'L1', component: 'launch', params: {}, x: 0, y: 0, rotation: 0, mirror: false }], connections: [] }
// an L: 1 mm along +x, then 0.5 mm along +y
const L = [[0, 0], [1, 0], [1, 0.5]]
// the straight-stretch rule is the user's (no default): these tests use 30 um long, 12 um in
const RULE = { minRun: 0.03, clear: 0.012 }
const design = {
  shapes: [
    { component: 'c1_route', subtract: false, centerlines: [L], path_width: 0.01, polygons: [] },
    { component: 'c1_route', subtract: true, centerlines: [L], path_width: 0.026, polygons: [] },
  ],
}

describe('airbridges over a route', () => {
  it('the route as built: its centerline, its trace width and what a bridge spans', () => {
    expect(routeLine(design, 'c1')).toEqual({ line: L, width: 0.01, span: 0.026 })
    expect(routeLine(design, 'c2')).toBeNull()
    expect(isAirbridgeClass('Airbridge')).toBe(true)
    expect(isAirbridgeClass('Air_Bridge')).toBe(true)
    expect(isAirbridgeClass('launchpad')).toBe(false)
  })

  it('evenly spaced, the row centered, none nearer an end than the margin; turned with the route round its bends', () => {
    const at = stations(L, { spacing: 0.4, margin: 0.1, ...RULE }) // 1.5 long: 1.3 of room -> 4 at 0.4, 0.15 left at each end
    expect(at.map((p) => +p.s.toFixed(6))).toEqual([0.15, 0.55, 0.95, 1.35])
    expect(at[0].point.map((v) => +v.toFixed(6))).toEqual([0.15, 0])
    expect(at[0].angle).toBeCloseTo(0, 9)
    expect(at[3].point.map((v) => +v.toFixed(6))).toEqual([1, 0.35])
    expect(at[3].angle).toBeCloseTo(90, 9)
    expect(stations(L, { spacing: 0.4, margin: 0.8, ...RULE })).toEqual([]) // no room
    expect(stations(L, { spacing: 0.4, margin: 0.1 })).toEqual([]) // on straights, but no rule for them given
  })

  it('each one an instance of the class across the route, on its chip; placed again it replaces the route\'s own', () => {
    const at = stations(L, { spacing: 0.4, margin: 0.1, ...RULE })
    const r = placeAirbridges(doc, 'c1', 'Airbridge', at, { params: { crossover_length: spanOption(0.026, 0.002) } })
    expect(r.ids).toEqual(['AB1', 'AB2', 'AB3', 'AB4'])
    expect(r.doc.instances[1]).toEqual({ id: 'AB1', component: 'Airbridge', params: { crossover_length: '30um' }, x: 0.15, y: 0, rotation: 90, mirror: false, on_route: 'c1' })
    expect(r.doc.instances[4].rotation).toBe(180) // on the +y run: its bridge runs along x, across the route
    const again = placeAirbridges(r.doc, 'c1', 'Airbridge', at.slice(0, 2))
    expect(airbridgesOf(again.doc, 'c1').map((i) => i.id)).toEqual(['AB1', 'AB2'])
    expect(placeAirbridges(doc, 'c1', 'Airbridge', []).error).toMatch(/No room/)
  })

  it('removed with the route\'s others or all together; one option set on a selection of them', () => {
    let d = placeAirbridges(doc, 'c1', 'Airbridge', stations(L, { spacing: 0.5, ...RULE })).doc
    d = placeAirbridges(d, 'c2', 'Airbridge', [{ point: [0, 1], angle: 0 }]).doc
    expect(airbridgesOf(d).length).toBe(5)
    expect(airbridgesOf(removeAirbridges(d, 'c1')).map((i) => i.on_route)).toEqual(['c2'])
    expect(removeAirbridges(d).instances.map((i) => i.id)).toEqual(['L1'])
    const set = setParamOn(d, ['AB1', 'AB2'], 'bridge_width', '5um', '7.5um')
    expect(set.instances.filter((i) => i.params.bridge_width === '5um').map((i) => i.id)).toEqual(['AB1', 'AB2'])
    expect(setParamOn(set, ['AB1'], 'bridge_width', '7.5um', '7.5um').instances.find((i) => i.id === 'AB1').params).toEqual({})
  })
})

describe('airbridges on the straights rather than the bends', () => {
  // a U: 1 mm along +x, a filleted half turn of radius 0.1 (Metal draws it in short pieces), 1 mm back along -x
  const arc = Array.from({ length: 17 }, (_, k) => {
    const a = -Math.PI / 2 + (Math.PI * k) / 16
    return [1 + 0.1 * Math.cos(a), 0.1 + 0.1 * Math.sin(a)]
  })
  const U = [[0, 0], ...arc, [0, 0.2]]
  const around = (v) => +v.toFixed(4)
  const bend = 16 * 2 * 0.1 * Math.sin(Math.PI / 32) // the bend's length, in its pieces

  it('finds the straight stretches; a filleted bend is none', () => {
    const runs = straightRuns(U)
    const long = runs.filter((r) => r.s1 - r.s0 > 0.05)
    expect(long.map((r) => [around(r.s0), around(r.s1)])).toEqual([[0, 1], [around(1 + bend), around(2 + bend)]])
  })

  it('the row slides, or one that would fall on the bend goes to the nearest straight, the given distance in from it', () => {
    const total = 2 + bend
    const plain = stations(U, { spacing: 0.3, straight: false }).map((p) => p.s)
    expect(plain.filter((s) => s > 1 && s < 1 + bend)).toHaveLength(2) // 1.007 and 1.307 mm: on the bend
    const moved = stations(U, { spacing: 0.3, ...RULE })
    expect(moved).toHaveLength(plain.length)
    for (const p of moved) expect(p.s <= 1 - RULE.clear + 1e-9 || p.s >= 1 + bend + RULE.clear - 1e-9).toBe(true)
    expect(moved.every((p) => Math.abs(p.angle) < 1e-6 || Math.abs(Math.abs(p.angle) - 180) < 1e-6)).toBe(true) // across a straight
    expect(Math.max(...moved.map((p, k) => Math.abs(p.s - plain[k])))).toBeLessThanOrEqual(0.15 + 1e-9) // at most half the spacing
    expect(moved.at(-1).s).toBeLessThanOrEqual(total)
  })

  it('with no straight near enough, it stays on the bend; two never end up nearer than a third of the spacing', () => {
    // the bend (314 um) is longer than the spacing: sliding the row leaves one on it, and its straight is 17 um away
    const tight = stations(U, { spacing: 0.3, maxShift: 0.01, ...RULE })
    expect(tight.filter((p) => p.s > 1 && p.s < 1 + bend)).toHaveLength(1)
    const dense = stations(U, { spacing: 0.06, ...RULE })
    for (let k = 1; k < dense.length; k += 1) expect(dense[k].s - dense[k - 1].s).toBeGreaterThanOrEqual(0.02 - 1e-9)
  })
})

describe('a meander U-turn is a bend, flat bottom and all', () => {
  it('a straight shorter than the shortest one given (the flat between two quarter turns) is not one an airbridge is moved onto', () => {
    // 1 mm along +x, a quarter turn (radius 50 um) down, 20 um straight down, a quarter turn back, 1 mm along -x
    const arc = (cx, cy, from, to) => Array.from({ length: 9 }, (_, k) => {
      const a = from + ((to - from) * k) / 8
      return [cx + 0.05 * Math.cos(a), cy + 0.05 * Math.sin(a)]
    })
    const line = [[0, 0], ...arc(1, -0.05, Math.PI / 2, 0), ...arc(1, -0.07, 0, -Math.PI / 2), [0, -0.12]]
    const runs = straightRuns(line).filter((r) => r.s1 - r.s0 > 0.015)
    expect(runs.map((r) => Math.round((r.s1 - r.s0) * 1000))).toEqual([1000, 20, 1000])
    const flat = runs[1]
    const total = runs[2].s1
    const onFlat = (p) => p.s > flat.s0 - 1e-9 && p.s < flat.s1 + 1e-9
    const spacing = total / 2 - 1e-6 // three: one at each end, one in the middle - on the flat
    expect(stations(line, { spacing, straight: false }).some(onFlat)).toBe(true)
    const moved = stations(line, { spacing, maxShift: 0.2, ...RULE })
    expect(moved.some(onFlat)).toBe(false)
  })
})

describe('sliding the whole row first', () => {
  it('keeps the spacing when sliding the row by less than half of it takes every one off the bends', () => {
    // two straights of 1 mm joined by a 0.2 mm bend: 0.45 apart, 50 um end margins, one falls on the bend (at 1.1 mm); slid
    // 0.11 mm along (within the margins), none
    const arc = Array.from({ length: 17 }, (_, k) => [1 + (0.2 / Math.PI) * Math.sin((Math.PI * k) / 16), (0.2 / Math.PI) * (1 - Math.cos((Math.PI * k) / 16))])
    const line = [[0, 0], ...arc, [0, (0.4 / Math.PI)]]
    const plain = stations(line, { spacing: 0.45, margin: 0.05, straight: false })
    const placed = stations(line, { spacing: 0.45, margin: 0.05, ...RULE })
    const runs = straightRuns(line).filter((r) => r.s1 - r.s0 > 0.04)
    const onBend = (p) => p.s > runs[0].s1 && p.s < runs[1].s0
    expect(plain.some(onBend)).toBe(true)
    expect(placed.some(onBend)).toBe(false)
    for (let k = 1; k < placed.length; k += 1) expect(placed[k].s - placed[k - 1].s).toBeCloseTo(0.45, 9) // the spacing kept
  })
})

describe('pointAt', () => {
  it('a station past the end lands on the end, also when the last segment is a repeated vertex', () => {
    const line = [[0, 0], [10, 0], [10, 5], [10, 5]]
    expect(pointAt(line, 15)).toEqual({ point: [10, 5], angle: 90 })
    expect(pointAt(line, 99)).toEqual({ point: [10, 5], angle: 90 })
    expect(pointAt(line, 5)).toEqual({ point: [5, 0], angle: 0 })
  })
})
