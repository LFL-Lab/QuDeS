import { describe, expect, it } from 'vitest'
import { describeStep, diffDocs, docPrint, rebuildHistory, revertStep } from './docHistory.js'

const Q = (id, x = 0, params = { pad_gap: '30um' }) => ({ id, component: 'TransmonPocket', params, x, y: 0, rotation: 0, mirror: false })
const base = {
  tool: 'gdsfactory', name: 'd', chip: { size_x: 5, size_y: 5 },
  instances: [Q('Q1'), Q('Q2', 1), Q('R1', 2)],
  connections: [{ id: 'c1', a: { instance: 'Q1', port: 'a' }, b: { instance: 'R1', port: 'in' }, kind: 'route', params: {} }],
}

describe('a step of the design history', () => {
  it('says what changed', () => {
    expect(diffDocs(base, base)).toBeNull()
    const del = diffDocs(base, { ...base, instances: base.instances.filter((i) => i.id !== 'Q2') })
    expect(describeStep(del)).toBe('Deleted component Q2')
    const moved = diffDocs(base, { ...base, instances: base.instances.map((i) => (i.id === 'Q1' ? { ...i, x: 0.5 } : i)) })
    expect(describeStep(moved)).toBe('Moved Q1')
    const param = diffDocs(base, { ...base, instances: base.instances.map((i) => (i.id === 'Q1' ? { ...i, params: { pad_gap: '20um' } } : i)) })
    expect(describeStep(param)).toBe('Q1: pad_gap')
    expect(describeStep(diffDocs(base, { ...base, chip: { size_x: 6, size_y: 5 } }))).toBe('Changed chip size')
  })

  it('a deletion five steps back comes back on its own; the steps after it stay', () => {
    const s1 = { ...base, instances: base.instances.filter((i) => i.id !== 'Q2') } // delete Q2
    const step = diffDocs(base, s1)
    let now = { ...s1, instances: s1.instances.map((i) => (i.id === 'Q1' ? { ...i, x: 3 } : i)) } // later: Q1 moved
    now = { ...now, instances: [...now.instances, Q('Q3', 4)] } // later: Q3 added
    const { doc, skipped } = revertStep(now, step)
    expect(skipped).toEqual([])
    expect(doc.instances.map((i) => i.id)).toEqual(['Q1', 'Q2', 'R1', 'Q3']) // back where it was
    expect(doc.instances.find((i) => i.id === 'Q1').x).toBe(3) // the later move stays
  })

  it('a reverted addition goes, with the connections to it', () => {
    const s1 = { ...base, instances: [...base.instances, Q('Q4')] }
    const step = diffDocs(base, s1)
    const now = { ...s1, connections: [...s1.connections, { id: 'c2', a: { instance: 'Q4', port: 'a' }, b: { instance: 'Q1', port: 'b' }, kind: 'snap', params: {} }] }
    const { doc } = revertStep(now, step)
    expect(doc.instances.map((i) => i.id)).toEqual(['Q1', 'Q2', 'R1'])
    expect(doc.connections.map((c) => c.id)).toEqual(['c1'])
  })

  it('a reverted edit goes back field by field, leaving what was changed again since', () => {
    const s1 = { ...base, instances: base.instances.map((i) => (i.id === 'Q1' ? { ...i, x: 1, params: { pad_gap: '20um', w: 1 } } : i)) }
    const step = diffDocs(base, s1)
    const now = { ...s1, instances: s1.instances.map((i) => (i.id === 'Q1' ? { ...i, x: 2 } : i)) } // moved again later
    const { doc, skipped } = revertStep(now, step)
    const q1 = doc.instances.find((i) => i.id === 'Q1')
    expect(q1.params).toEqual({ pad_gap: '30um' }) // the parameters back (the one it added gone)
    expect(q1.x).toBe(2)
    expect(skipped).toEqual(['component Q1: x has changed since'])
  })

  it('a deleted item whose name is taken now stays out, and says so', () => {
    const s1 = { ...base, instances: base.instances.filter((i) => i.id !== 'Q2') }
    const step = diffDocs(base, s1)
    const now = { ...s1, instances: [...s1.instances, Q('Q2', 9)] }
    const { doc, skipped } = revertStep(now, step)
    expect(doc.instances.filter((i) => i.id === 'Q2')).toHaveLength(1)
    expect(skipped).toEqual(['component Q2: the name is taken now'])
  })

  it('bumps: a deleted bump comes back; a merged group loses bumps that are gone', () => {
    const b = (id, x) => ({ id, kind: 'bump', shape: 'round', x, y: 0, size: 0.015, chip: 'c1' })
    const d0 = { ...base, fixtures: [b('B1', 0), b('B2', 0.05)], bump_groups: [{ id: 'G1', members: ['B1', 'B2'] }] }
    const add = diffDocs(d0, { ...d0, fixtures: [...d0.fixtures, b('B3', 0.1)] })
    const d1 = { ...d0, fixtures: [...d0.fixtures, b('B3', 0.1)], bump_groups: [{ id: 'G1', members: ['B1', 'B2', 'B3'] }] }
    const { doc } = revertStep(d1, add)
    expect(doc.fixtures.map((f) => f.id)).toEqual(['B1', 'B2'])
    expect(doc.bump_groups).toEqual([{ id: 'G1', members: ['B1', 'B2'] }])
    expect(describeStep(add)).toBe('Added bump / hardstop B3')
  })

  it('a document field goes back unless changed since', () => {
    const step = diffDocs(base, { ...base, etch_bias: 0.3 })
    expect(revertStep({ ...base, etch_bias: 0.3 }, step).doc).toEqual(base)
    expect(revertStep({ ...base, etch_bias: 0.5 }, step).skipped).toEqual(['etch bias has changed since'])
  })
})

describe('the history kept over a refresh', () => {
  it('rebuilds the undo and redo stacks from the steps alone', () => {
    const d0 = base
    const d1 = { ...d0, instances: d0.instances.filter((i) => i.id !== 'Q2') }
    const d2 = { ...d1, instances: d1.instances.map((i) => (i.id === 'Q1' ? { ...i, x: 3, params: { pad_gap: '20um' } } : i)) }
    const d3 = { ...d2, chip: { size_x: 7, size_y: 5 } }
    const steps = [diffDocs(d0, d1), diffDocs(d1, d2)].map((diff, i) => ({ n: i + 1, diff }))
    const undone = [{ n: 3, diff: diffDocs(d2, d3) }]
    const { past, future } = rebuildHistory(d2, steps, undone)
    expect(past).toEqual([d0, d1])
    expect(future).toEqual([d3])
  })

  it('a document has a fingerprint of its own', () => {
    expect(docPrint(base)).toBe(docPrint(JSON.parse(JSON.stringify(base))))
    expect(docPrint(base)).not.toBe(docPrint({ ...base, name: 'other' }))
  })
})
