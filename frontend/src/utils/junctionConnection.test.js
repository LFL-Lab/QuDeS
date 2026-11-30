import { describe, expect, it } from 'vitest'
import { cutoutClassesOf, junctionClassesOf, junctionParts, withNested } from './junctionConnection.js'

// The junction connection's helpers: which library entries are junction classes and which can be cut-outs (the user's
// own, those that say they are cut-outs first), the options kept as set, and what a junction connection draws (a click
// on it opens the connection).
describe('junction connection', () => {
  const entries = [
    { name: 'jj_manhattan', category: 'Qubits', junction: true },
    { name: 'TransmonPocket', category: 'Qubits' },
    { name: 'MyBar', category: 'Custom', junction: true },
    { name: 'MyShape', category: 'Custom' },
    { name: 'MyNotch', category: 'Custom', cutout: true },
    { name: 'ImportedPolygons', category: 'Custom', internal: true },
  ]

  it('offers the junction classes, and the user own components as cut-outs, the marked ones first', () => {
    expect(junctionClassesOf(entries).map((e) => e.name)).toEqual(['jj_manhattan', 'MyBar'])
    expect(cutoutClassesOf(entries).map((e) => e.name)).toEqual(['MyNotch', 'MyShape'])
    expect(cutoutClassesOf([])).toEqual([])
  })

  it('keeps only the options set', () => {
    expect(withNested(null, 'a', '1um')).toEqual({ a: '1um' })
    expect(withNested({ a: '1um', b: 2 }, 'a', null)).toEqual({ b: 2 })
    expect(withNested({ a: '1um' }, 'a', '')).toBeNull()
  })

  it('names what a junction connection draws: its junctions and cut-outs as built, else its first junction', () => {
    const conns = [{ id: 'c1' }, { id: 'c2' }]
    const parts = junctionParts(conns, [{ id: 'c1', junctions: ['c1_jj', 'c1_jj2'], cutouts: ['c1_cut_a', 'c1_cut_b'] }])
    expect([...parts]).toEqual([['c1_jj', 'c1'], ['c1_jj2', 'c1'], ['c1_cut_a', 'c1'], ['c1_cut_b', 'c1'], ['c2_jj', 'c2']])
  })
})
