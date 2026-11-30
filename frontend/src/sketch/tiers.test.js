import { describe, expect, it } from 'vitest'
import { categoryOf, readTiers, writeTiers } from './tiers.js'

// Sizes by category (sketch/tiers.js): the Parameters tab's table read from a tiers() formula and written back.

describe('sizes by category', () => {
  it('a tiers() formula of numbers reads as a table, from the lowest threshold up, and writes back the same', () => {
    const t = readTiers('tiers(stub_len, 30, 90, 60, 40, 40)')
    expect(t).toEqual({ by: 'stub_len', otherwise: 30, rows: [{ from: 40, value: 40 }, { from: 90, value: 60 }] })
    expect(writeTiers(t)).toBe('tiers(stub_len, 30, 40, 40, 90, 60)')
    expect(readTiers('tiers(w, 5)')).toEqual({ by: 'w', otherwise: 5, rows: [] })
  })

  it('anything else is not a table: a number, an equation, formulas inside, a missing value', () => {
    for (const text of ['40', 'w/2', 'tiers(w, 30, 100, h)', 'tiers(w, 30, 100)', 'max(w, 2)', '']) expect(readTiers(text)).toBeNull()
  })

  it('the category a value is in', () => {
    const t = readTiers('tiers(b, 30, 40, 40, 90, 60)')
    expect([20, 40, 60, 110].map((x) => categoryOf(t, x)?.value ?? 'otherwise')).toEqual(['otherwise', 40, 40, 60])
  })
})
