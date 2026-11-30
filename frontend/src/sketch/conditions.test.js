import { describe, expect, it } from 'vitest'
import { parse } from './expr.js'
import { holds, leaderOf, readCondition, readFollower, readTable, rowNow, shownCondition, writeCondition, writeFollower } from './conditions.js'

// Sizes by condition (sketch/conditions.js): the formulas when(x < 10, 6, ..., otherwise) of the parameters that follow
// one parameter, read as one table - a row per condition, a column per parameter - and written back.

const by = 'span_um'

describe('a condition', () => {
  it('reads and writes every comparison, one limit or a lower and an upper one', () => {
    for (const [text, clauses, shown] of [
      ['4 <= span_um <= 12', [{ op: '>=', value: 4 }, { op: '<=', value: 12 }], '4 ≤ span_um ≤ 12'],
      ['12 < span_um <= 24', [{ op: '>', value: 12 }, { op: '<=', value: 24 }], '12 < span_um ≤ 24'],
      ['span_um == 40', [{ op: '==', value: 40 }], 'span_um = 40'],
      ['span_um > 24', [{ op: '>', value: 24 }], 'span_um > 24'],
      ['span_um >= 2.5', [{ op: '>=', value: 2.5 }], 'span_um ≥ 2.5'],
      ['span_um < -3', [{ op: '<', value: -3 }], 'span_um < -3'],
    ]) {
      expect(readCondition(text, by)).toEqual(clauses)
      expect(writeCondition(clauses, by).text).toBe(text)
      expect(shownCondition(clauses, by)).toBe(shown)
    }
    expect(readCondition('40 == span_um', by)).toEqual([{ op: '==', value: 40 }]) // the other way round
    expect(readCondition('24 < span_um', by)).toEqual([{ op: '>', value: 24 }])
    expect(readCondition('other > 2', by)).toBeNull()
    expect(readCondition('span_um * 2 > 2', by)).toBeNull()
  })

  it('refuses limits that do not make one range', () => {
    expect(writeCondition([], by).error).toMatch(/needs a comparison/)
    expect(writeCondition([{ op: '>', value: 1 }, { op: '>=', value: 2 }], by).error).toMatch(/lower one .* upper one/)
    expect(writeCondition([{ op: '==', value: 1 }, { op: '<', value: 2 }], by).error).toMatch(/lower one .* upper one/)
    expect(writeCondition([{ op: '>', value: 20 }, { op: '<', value: 10 }], by).error).toBe('No value is 20 < span_um < 10')
    expect(writeCondition([{ op: '>=', value: 5 }, { op: '<', value: 5 }], by).error).toMatch(/No value/)
    expect(writeCondition([{ op: '>=', value: 5 }, { op: '<=', value: 5 }], by).text).toBe('5 <= span_um <= 5')
    expect(writeCondition([{ op: '<', value: NaN }], by).error).toMatch(/number/)
  })

  it('holds as the formula does', () => {
    expect([3, 4, 12, 12.5].map((x) => holds([{ op: '>=', value: 4 }, { op: '<=', value: 12 }], x))).toEqual([false, true, true, false])
    expect([39, 40].map((x) => holds([{ op: '==', value: 40 }], x))).toEqual([false, true])
  })
})

describe('the parameters that follow one', () => {
  const params = [
    { name: by, value: 20, exposed: true },
    { name: 'island_w', value: 'when(4 <= span_um <= 12, 55, 12 < span_um <= 24, 85, 24 < span_um <= 36, 110, 25)' },
    { name: 'island_h', value: 'when(4 <= span_um <= 12, 35, span_um == 40, 65, 15)' },
    { name: 'gap', value: 'island_w / 10' },
    { name: 'old', value: 'tiers(span_um, 1, 10, 2, 30, 3)' },
    { name: 'other', value: 'when(z > 1, 2, 3)' },
    { name: 'z', value: 1 },
  ]

  it('are read as one table: a row per condition, the cells a parameter has no row for left empty', () => {
    const t = readTable(params, by)
    expect(t.followers).toEqual(['island_w', 'island_h', 'old'])
    expect(t.rows.map((r) => shownCondition(r.clauses, by))).toEqual([
      '4 ≤ span_um ≤ 12', '12 < span_um ≤ 24', '24 < span_um ≤ 36', 'span_um = 40', '10 ≤ span_um < 30', 'span_um ≥ 30',
    ])
    expect(t.rows[0].values).toEqual({ island_w: 55, island_h: 35 })
    expect(t.rows[3].values).toEqual({ island_h: 65 })
    expect(t.otherwise).toEqual({ island_w: 25, island_h: 15, old: 1 })
    expect(rowNow(t, 20)).toBe(1)
    expect(rowNow(t, 3)).toBe(-1)
  })

  it('are written back as formulas that give the same values', () => {
    const t = readTable(params, by)
    for (const name of t.followers) {
      const text = writeFollower(t, by, name).text
      const before = parse(params.find((p) => p.name === name).value)
      for (const x of [0, 4, 9.9, 10, 12, 20, 24, 29, 30, 36, 37, 40]) expect(parse(text).evaluate({ span_um: x })).toBe(before.evaluate({ span_um: x }))
    }
    expect(writeFollower(t, by, 'island_h').text).toBe('when(4 <= span_um <= 12, 35, span_um == 40, 65, 15)')
    expect(writeFollower({ rows: [], otherwise: { a: 5 } }, by, 'a').text).toBe('5')
    expect(writeFollower({ rows: [], otherwise: {} }, by, 'a').error).toMatch(/when no condition holds/)
  })

  it('a follower knows which parameter it follows', () => {
    expect(['island_w', 'island_h', 'old', 'gap', 'other', by, 'nope'].map((n) => leaderOf(params, n))).toEqual([by, by, by, null, 'z', null, null])
    expect(readFollower('when(span_um > 1, w, 3)', by)).toBeNull() // a formula inside: edited as text
  })
})
