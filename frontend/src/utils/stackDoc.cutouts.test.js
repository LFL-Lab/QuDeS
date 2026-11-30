import { describe, expect, it } from 'vitest'
import { oppositeCutoutOf, setOppositeCutout } from './stackDoc.js'

// A planned cut-out ('within', written into the document by hand) sits beside a component's plain one (a coupler: its feedline
// part cleared whole) - neither replaces the other.
const ring = [[0, 0], [1, 0], [1, 1]]
const planned = { instances: [], connections: [], opposite_cutouts: [{ id: 'CLT6', spacing: 0.005, parts: ['prime_cpw'] },
  { id: 'CLT6', spacing: 0.003, within: [ring] }] }

describe('planned cut-outs', () => {
  it("the Design tab's field edits the plain cut-out and leaves the plan", () => {
    expect(oppositeCutoutOf(planned, 'CLT6')).toEqual(planned.opposite_cutouts[0])
    const off = setOppositeCutout(planned, 'CLT6', null)
    expect(off.opposite_cutouts).toEqual([{ id: 'CLT6', spacing: 0.003, within: [ring] }])
    expect(oppositeCutoutOf(off, 'CLT6')).toBeNull()
    const wider = setOppositeCutout(planned, 'CLT6', 0.01)
    expect(wider.opposite_cutouts).toContainEqual({ id: 'CLT6', spacing: 0.01, parts: ['prime_cpw'] })
    expect(wider.opposite_cutouts).toContainEqual({ id: 'CLT6', spacing: 0.003, within: [ring] })
  })
})
