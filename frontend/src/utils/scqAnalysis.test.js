import { describe, expect, it } from 'vitest'
import { bareText, chartSeries, matrixRows, num, sweepAxis, timeText, toCsv } from './scqAnalysis.js'
import { fmt } from './results.js'

// Requests and text of the scqubits analysis tabs.

describe('a sweep axis typed in the page', () => {
  const cfg = { start: '5', stop: '25', points: '21' }

  it('becomes a request with numbers', () => {
    expect(sweepAxis('Q1.EJ', cfg)).toEqual({ axis: { id: 'Q1.EJ', start: 5, stop: 25, points: 21 } })
    expect(sweepAxis('Q1.EJ', { start: '1e-3', stop: '-2', points: '2' }).axis).toEqual({ id: 'Q1.EJ', start: 0.001, stop: -2, points: 2 })
  })

  it('says what is wrong before asking the backend', () => {
    expect(sweepAxis('', cfg).error).toMatch(/choose the parameter/)
    expect(sweepAxis('Q1.EJ', { ...cfg, start: '' }).error).toMatch(/start and a stop/)
    expect(sweepAxis('Q1.EJ', { ...cfg, stop: 'x' }).error).toMatch(/start and a stop/)
    expect(sweepAxis('Q1.EJ', { ...cfg, stop: '5' }).error).toMatch(/must differ/)
    expect(sweepAxis('Q1.EJ', { ...cfg, points: '1' }).error).toMatch(/at least 2 points/)
    expect(sweepAxis('Q1.EJ', { ...cfg, points: '2.5' }).error).toMatch(/at least 2 points/)
    expect(sweepAxis('Q1.EJ', { ...cfg, points: '' }, 'The second axis').error).toMatch(/^The second axis/)
  })

  it('reads empty text as not a number', () => {
    expect(num('')).toBeNaN()
    expect(num(' 3 ')).toBe(3)
    expect(num(undefined)).toBeNaN()
  })
})

describe('text and data of results', () => {
  it('names a bare state with the subsystems when the labels fit', () => {
    expect(bareText([1, 0], ['Q1', 'R1'])).toBe('Q1:1 R1:0')
    expect(bareText([1, 0], ['Q1'])).toBe('(1, 0)')
    expect(bareText(null, ['Q1'])).toBe('—')
  })

  it('writes a time in the unit that suits it', () => {
    expect(timeText(250, fmt)).toBe('250 ns')
    expect(timeText(29107, fmt)).toBe('29.11 µs')
    expect(timeText(3.2e6, fmt)).toBe('3.2 ms')
    expect(timeText(4e9, fmt)).toBe('4 s')
    expect(timeText(null, fmt)).toBe('—')
    expect(timeText(Infinity, fmt)).toBe('—')
  })

  it('gives each series its own color, repeating after the palette', () => {
    const s = chartSeries([0, 1], [{ label: 'a', y: [1, 2] }, { label: 'b', y: [3, 4], id: 'bee' }])
    expect(s.map((x) => x.id)).toEqual(['s0', 'bee'])
    expect(s[0].color).not.toBe(s[1].color)
    expect(s[0].x).toEqual([0, 1])
    expect(chartSeries([0], Array.from({ length: 9 }, (_, i) => ({ label: String(i), y: [0] }))).at(-1).color).toBe(s[0].color)
  })

  it('builds CSV with quoting and empty cells for missing numbers', () => {
    expect(
      toCsv(
        ['x', 'y'],
        [
          [1, 2.5],
          [null, 'a,b'],
          [NaN, 'say "hi"'],
        ],
      ),
    ).toBe('x,y\n1,2.5\n,"a,b"\n,"say ""hi"""\n')
  })

  it('labels the rows and columns of a matrix for export', () => {
    const { header, rows } = matrixRows(
      [
        [1, 2],
        [3, 4],
      ],
      (i) => `r${i}`,
      (j) => `c${j}`,
    )
    expect(header).toEqual(['', 'c0', 'c1'])
    expect(rows).toEqual([
      ['r0', 1, 2],
      ['r1', 3, 4],
    ])
  })
})
