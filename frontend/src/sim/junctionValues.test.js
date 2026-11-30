import { describe, expect, it } from 'vitest'
import { cjFromJc, ljFromJc, PHI0, quantityIn, rowKeysOf, UNITS } from './junctionValues.js'

describe('junction calculators', () => {
  it('Lj from the junction size and Jc: Ic = Jc x area, Lj = Phi0 / (2 pi Ic)', () => {
    const r = ljFromJc({ length: 0.2, width: 0.15, jc: 1 }) // 0.03 um^2 at 1 uA/um^2
    expect(r.ic).toBeCloseTo(0.03, 12)
    const exact = PHI0 / (2 * Math.PI * 0.03e-6) * 1e9 // nH
    expect(r.lj).toBe(Number(exact.toFixed(4)))
    expect(r.lj).toBeCloseTo(10.9702, 4) // 0.32911 nH·uA / 0.03 uA
    // A 10 nH junction: Ic = 32.9 nA.
    expect(ljFromJc({ length: 1, width: 1, jc: 0.0329106 }).lj).toBeCloseTo(10, 3)
    expect(ljFromJc({ length: 0, width: 1, jc: 1 }).error).toMatch(/positive/)
  })

  it('Cj: capacitance per area linear in Jc through two points, times the area', () => {
    const cal = { p1jc: 1, p1c: 50, p2jc: 3, p2c: 70 } // fF/um^2 at 1 and 3 uA/um^2
    const r = cjFromJc({ ...cal, jc: 2, length: 0.2, width: 0.15 })
    expect(r.perArea).toBeCloseTo(60, 12) // halfway
    expect(r.cj).toBe(1.8) // 60 fF/um^2 x 0.03 um^2
    // Outside the two points: the same line, extrapolated.
    expect(cjFromJc({ ...cal, jc: 5, length: 1, width: 1 }).cj).toBe(90)
    expect(cjFromJc({ ...cal, p2jc: 1, jc: 2, length: 1, width: 1 }).error).toMatch(/different Jc/)
    expect(cjFromJc({ ...cal, jc: -10, length: 1, width: 1 }).error).toMatch(/negative/)
  })
})

describe('quantityIn: stored Ansys quantity -> plain number in the column unit', () => {
  // The settings keep strings like "10nH"; the Model tab's boxes show numbers
  // in nH / fF / kOhm (UNITS). Anything unreadable shows as an empty box.
  it('column units are nH, fF and kOhm', () => {
    expect(UNITS.lj.unit).toBe('nH')
    expect(UNITS.cj.unit).toBe('fF')
    expect(UNITS.rj.unit).toBe('kOhm')
  })

  it('converts every known unit of each column', () => {
    expect(quantityIn('10nH', 'lj')).toBe('10')
    expect(quantityIn('500pH', 'lj')).toBe('0.5')
    expect(quantityIn('1uH', 'lj')).toBe('1000')
    expect(quantityIn('1µH', 'lj')).toBe('1000')
    expect(quantityIn('1mH', 'lj')).toBe('1000000')
    expect(quantityIn('1e-8H', 'lj')).toBe('10')
    expect(quantityIn('500aF', 'cj')).toBe('0.5')
    expect(quantityIn('2pF', 'cj')).toBe('2000')
    expect(quantityIn('1nF', 'cj')).toBe('1000000')
    expect(quantityIn('1e-15F', 'cj')).toBe('1')
    expect(quantityIn('50ohm', 'rj')).toBe('0.05')
    expect(quantityIn('8kOhm', 'rj')).toBe('8')
    // m and M are told apart for ohms: mega-ohm is 1000 kOhm, milli-ohm 1e-6 kOhm; an all-lowercase or all-capital spelling is ambiguous.
    expect(quantityIn('2MOhm', 'rj')).toBe('2000')
    expect(quantityIn('2mOhm', 'rj')).toBe('0.000002')
    expect(quantityIn('2mohm', 'rj')).toBe('')
    expect(quantityIn('2MOHM', 'rj')).toBe('')
  })

  it('is case-insensitive, allows a space before the unit and a bare number (already in the column unit)', () => {
    expect(quantityIn('10NH', 'lj')).toBe('10')
    expect(quantityIn(' 10 nH ', 'lj')).toBe('10')
    expect(quantityIn('12.5', 'lj')).toBe('12.5')
    expect(quantityIn(3, 'cj')).toBe('3') // numbers too
    expect(quantityIn('-2fF', 'cj')).toBe('-2')
  })

  it('hides floating-point noise from the conversion (12 significant digits)', () => {
    expect(quantityIn('0.1pF', 'cj')).toBe('100')
    expect(quantityIn('0.3nH', 'lj')).toBe('0.3')
    expect(quantityIn('0.7pH', 'lj')).toBe('0.0007')
  })

  it('empty, missing, malformed or a unit of the wrong column -> empty string', () => {
    expect(quantityIn('', 'lj')).toBe('')
    expect(quantityIn(null, 'lj')).toBe('')
    expect(quantityIn(undefined, 'cj')).toBe('')
    expect(quantityIn('abc', 'lj')).toBe('')
    expect(quantityIn('10 n H', 'lj')).toBe('')
    expect(quantityIn('10fF', 'lj')).toBe('') // a capacitance in the Lj column
    expect(quantityIn('10xyz', 'rj')).toBe('')
  })
})

describe('rowKeysOf: the settings rows of a junction point', () => {
  it('single junctions and symmetric SQUIDs have one row jj/<name> (no arm label)', () => {
    expect(rowKeysOf({ name: 'JJ1', kind: 'single' })).toEqual([['jj/JJ1', '']])
    expect(rowKeysOf({ name: 'JJ1' })).toEqual([['jj/JJ1', '']]) // no kind: a single junction
    expect(rowKeysOf({ name: 'S1', kind: 'squid_sym' })).toEqual([['jj/S1', '']])
  })

  it('an asymmetric SQUID has one row per junction: jj/<name>/a (A) and jj/<name>/b (B)', () => {
    expect(rowKeysOf({ name: 'S1', kind: 'squid_asym' })).toEqual([['jj/S1/a', 'A'], ['jj/S1/b', 'B']])
  })
})

describe('calculators: inputs and edge cases', () => {
  it('Phi0 is h / 2e and Lj [nH] = 0.32911 / Ic [uA]', () => {
    expect(PHI0).toBeCloseTo(6.62607015e-34 / (2 * 1.602176634e-19), 24)
    expect(ljFromJc({ length: 1, width: 1, jc: 1 }).lj).toBe(0.3291)
    expect(ljFromJc({ length: 2, width: 5, jc: 0.01 })).toMatchObject({ area: 10, lj: 3.2911 }) // Ic 0.1 uA
  })

  it('ljFromJc takes the strings of the input boxes', () => {
    expect(ljFromJc({ length: '0.2', width: '0.15', jc: '1' }).lj).toBe(10.9702)
  })

  it('ljFromJc: every one of length, width, Jc must be a positive number', () => {
    const msg = 'Length, width and Jc must be positive numbers.'
    expect(ljFromJc({ length: 1, width: -1, jc: 1 }).error).toBe(msg)
    expect(ljFromJc({ length: 1, width: 1, jc: 0 }).error).toBe(msg)
    expect(ljFromJc({ length: 'x', width: 1, jc: 1 }).error).toBe(msg)
    expect(ljFromJc({ length: 1, width: 1, jc: Infinity }).error).toBe(msg)
    expect(ljFromJc({ length: '', width: 1, jc: 1 }).error).toBe(msg) // '' -> 0
  })

  it('cjFromJc: non-numeric input, non-positive size', () => {
    const cal = { p1jc: 1, p1c: 50, p2jc: 3, p2c: 70, jc: 2 }
    expect(cjFromJc({ ...cal, length: 'a', width: 1 }).error).toBe('Fill in every field with a number.')
    expect(cjFromJc({ ...cal, length: 1, width: 1, p2c: undefined }).error).toBe('Fill in every field with a number.')
    expect(cjFromJc({ ...cal, length: 1, width: 0 }).error).toBe('Length and width must be positive.')
    expect(cjFromJc({ ...cal, length: -1, width: 1 }).error).toBe('Length and width must be positive.')
  })

  it('cjFromJc: the line may slope either way, and zero C/A is allowed (not negative)', () => {
    // Falling line: 70 at Jc 1, 50 at Jc 3 -> 60 at Jc 2.
    expect(cjFromJc({ p1jc: 1, p1c: 70, p2jc: 3, p2c: 50, jc: 2, length: 1, width: 1 }).cj).toBe(60)
    // Points given in either order give the same line.
    expect(cjFromJc({ p1jc: 3, p1c: 70, p2jc: 1, p2c: 50, jc: 2, length: 1, width: 1 }).cj).toBe(60)
    // Extrapolated to exactly 0 fF/um^2.
    expect(cjFromJc({ p1jc: 1, p1c: 50, p2jc: 3, p2c: 70, jc: -4, length: 1, width: 1 })).toMatchObject({ perArea: 0, cj: 0 })
    // A flat line: C/A does not depend on Jc.
    expect(cjFromJc({ p1jc: 1, p1c: 55, p2jc: 3, p2c: 55, jc: 10, length: 1, width: 1 }).cj).toBe(55)
  })

  it('cjFromJc: the negative-C/A error quotes the value, rounded to 4 decimals', () => {
    const r = cjFromJc({ p1jc: 0, p1c: 1, p2jc: 3, p2c: 2, jc: -3.5, length: 1, width: 1 }) // 1 - 3.5/3
    expect(r.error).toBe('That Jc gives a negative capacitance per area (-0.1667 fF/µm²).')
  })

  it('cjFromJc returns the area and the unrounded C/A alongside Cj (4 decimals)', () => {
    const r = cjFromJc({ p1jc: 1, p1c: 50, p2jc: 4, p2c: 70, jc: 1.5, length: 0.2, width: 0.15 })
    expect(r.area).toBeCloseTo(0.03, 12)
    expect(r.perArea).toBeCloseTo(53.33333333, 6)
    expect(r.cj).toBe(1.6)
  })
})
