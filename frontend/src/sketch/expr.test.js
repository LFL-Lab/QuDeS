import { describe, expect, it } from 'vitest'
import { CONSTANTS, ExprError, FUNCTIONS, POINT_VAR, RESERVED, fmt, parse } from './expr.js'

// The Component builder's formula language (sketch/expr.js), the twin of backend/services/sketch/expr.py: every size of a
// drawing - a coordinate, a fillet, a parameter's value - is a formula. The golden file shared with the backend checks the two
// agree on whole drawings; this file states the language itself.
//
// - Numbers (12, 1.5, .5, 2e3), names (parameters, and p<N>x / p<N>y for a corner's coordinates), + - * / // % **, unary
//   minus / plus, parentheses, the constant pi, the comparisons < <= == >= > (chained, 1 or 0) and a fixed list of functions
//   (sqrt, sin, cos, tan, asin, acos, atan, atan2, radians, degrees, hypot, abs, min, max, floor, ceil, round, tiers, when).
//   Nothing else is accepted, so a formula cannot run code.
// - Python's rules: // floors, % takes the sign of the divisor, ** is right-associative and binds tighter than a unary minus
//   on its left (-2**2 = -4), round() sends halves to the even neighbor and takes a number of decimals.
// - parse(text) checks the formula and lists the names it uses (constants are not names); evaluate(env) computes it.
//   Problems are ExprErrors with a message for the user: what cannot be read, division by zero, an unknown name, a wrong
//   number of arguments, a result that is not a real or finite number, a formula too long (over 400 characters) or nested
//   too deeply (over 40 levels).
// - fmt(value) writes a number as short text that reads back exactly (integers as they are, others to 12 significant digits).

const val = (text, env = {}) => parse(text).evaluate(env)
const err = (fn) => {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(ExprError)
    return e.message
  }
  throw new Error('no ExprError')
}

describe('reading formulas', () => {
  it('numbers in every form, and a number given as a number', () => {
    expect([val('12'), val('1.5'), val('.5'), val('2e3'), val('2.5E-1'), val('3.')]).toEqual([12, 1.5, 0.5, 2000, 0.25, 3])
    expect(val(7)).toBe(7)
    expect(parse('  w / 2  ').text).toBe('w / 2') // trimmed
  })

  it('the names a formula uses, without constants and function names', () => {
    expect([...parse('pad_w/2 + p3x - pi*r + sqrt(gap)').names].sort()).toEqual(['gap', 'p3x', 'pad_w', 'r'])
    expect(POINT_VAR.exec('p12y').slice(1)).toEqual(['12', 'y'])
    expect(RESERVED.has('sqrt') && RESERVED.has('pi')).toBe(true)
    expect(CONSTANTS.pi).toBe(Math.PI)
  })

  it('what cannot be read is refused with the reason', () => {
    expect(err(() => parse(''))).toBe('Empty expression')
    expect(err(() => parse('   '))).toBe('Empty expression')
    expect(err(() => parse(null))).toBe('Empty expression')
    expect(err(() => parse(true))).toBe('A number or formula is needed')
    expect(err(() => parse(Infinity))).toBe('Not a finite number')
    expect(err(() => parse('x'.repeat(401)))).toBe('Expression is too long')
    expect(err(() => parse('2 $ 3'))).toBe('Cannot read "2 $ 3": unexpected "$"')
    expect(err(() => parse('2 +'))).toBe('Cannot read "2 +": it ends too early')
    expect(err(() => parse('(2 + 3'))).toBe('Cannot read "(2 + 3": a ) is missing')
    expect(err(() => parse('min(2, 3'))).toBe('Cannot read "min(2, 3": a ) is missing')
    expect(err(() => parse('2 3'))).toBe('Cannot read "2 3": unexpected "3"')
    expect(err(() => parse('* 2'))).toBe('Cannot read "* 2": "*" is not allowed here')
    expect(err(() => parse('exec(1)'))).toMatch(/^exec is not a function here \(use abs, acos, asin, atan, atan2, ceil, cos, degrees, floor, hypot, max, min, radians, round, sin, sqrt, tan, tiers, when\)$/)
    expect(err(() => parse(`${'('.repeat(45)}1${')'.repeat(45)}`))).toBe('Expression is nested too deeply')
  })
})

describe('arithmetic, as Python does it', () => {
  it('precedence, associativity and unary signs', () => {
    expect(val('2 + 3 * 4')).toBe(14)
    expect(val('(2 + 3) * 4')).toBe(20)
    expect(val('10 - 4 - 3')).toBe(3)
    expect(val('2 ** 3 ** 2')).toBe(512) // right-associative
    expect(val('-2 ** 2')).toBe(-4) // ** binds tighter than the minus on its left
    expect(val('2 ** -1')).toBe(0.5) // a minus on its right is allowed
    expect(val('+5 - -5')).toBe(10)
  })

  it('// floors and % takes the sign of the divisor', () => {
    expect([val('7 // 2'), val('-7 // 2'), val('7 % 3'), val('-7 % 3'), val('7 % -3')]).toEqual([3, -4, 1, 2, -2])
  })

  it('division by zero, in every form, is an error', () => {
    for (const t of ['1 / 0', '1 // 0', '1 % 0', '0 ** -1']) expect(err(() => val(t))).toBe('Division by zero')
  })

  it('a power that is not real, or too large, is an error', () => {
    expect(err(() => val('(-8) ** 0.5'))).toBe('Result is not a real number')
    expect(err(() => val('10 ** 400'))).toBe('Number too large')
  })

  it('a sum that overflows is too large', () => {
    expect(err(() => val('x * x', { x: 1e200 }))).toBe('Number too large')
  })

  it('names take their value from the environment; an unknown one is an error', () => {
    expect(val('w/2 + p1x', { w: 10, p1x: 3 })).toBe(8)
    expect(val('2*pi')).toBeCloseTo(2 * Math.PI)
    expect(err(() => val('w + 1'))).toBe('Unknown name "w"')
  })
})

describe('functions', () => {
  it('each gives what its Math counterpart gives; angles convert', () => {
    expect(val('sqrt(16)')).toBe(4)
    expect(val('degrees(pi)')).toBeCloseTo(180)
    expect(val('radians(180)')).toBeCloseTo(Math.PI)
    expect(val('sin(radians(90)) + cos(0) + tan(0)')).toBeCloseTo(2)
    expect(val('degrees(asin(1)) + degrees(acos(1)) + degrees(atan(1))')).toBeCloseTo(135)
    expect(val('degrees(atan2(1, -1))')).toBeCloseTo(135)
    expect(val('hypot(3, 4)')).toBe(5)
    expect(val('hypot(1, 2, 2)')).toBe(3)
    expect([val('abs(-3)'), val('min(4, 2, 8)'), val('max(4, 2, 8)'), val('floor(-1.5)'), val('ceil(1.2)')]).toEqual([3, 2, 8, -2, 2])
    expect(Object.keys(FUNCTIONS)).toHaveLength(19)
    // a size by category of another: the value of the highest threshold reached, the first one below them all
    expect([0, 99.9, 100, 150, 200, 1e6].map((x) => val(`tiers(${x}, 30, 100, 40, 200, 60)`))).toEqual([30, 30, 40, 40, 60, 60])
    expect(val('tiers(150, 1, 200, 3, 100, 2)')).toBe(2)
    expect(() => val('tiers(1, 2, 3)')).toThrow(/threshold, value pairs/)
    // a size by conditions on ranges: the value of the first condition that holds (comparisons are 1 or 0, chained), else the last
    const f = 'when(5 <= x <= 100, 30, 100 < x < 200, 40, x == 200, 50, x > 200, 60, x >= -1, 10, 20)'
    expect([5, 100, 100.5, 199.9, 200, 200.1, 0, -1, -2].map((x) => parse(f).evaluate({ x }))).toEqual([30, 30, 40, 40, 50, 60, 10, 10, 20])
    expect([val('3 < 4 <= 4'), val('3 < 4 < 4'), val('2 + 1 == 3')]).toEqual([1, 0, 1])
    expect([...parse(f).names]).toEqual(['x'])
    expect(() => val('when(1, 2, 3, 4)')).toThrow(/condition, value pairs/)
    expect(() => parse('x != 1')).toThrow()
  })

  it('round sends halves to the even neighbor, and takes a number of decimals', () => {
    expect([val('round(0.5)'), val('round(1.5)'), val('round(2.5)'), val('round(2.4)'), val('round(2.6)'), val('round(-0.5)'), val('round(-1.5)')]).toEqual([0, 2, 2, 2, 3, 0, -2])
    expect(val('round(3.14159, 2)')).toBe(3.14)
    expect(val('round(1234, -2)')).toBe(1200)
  })

  it('the wrong number of arguments, or a result that is not finite, is an error', () => {
    expect(err(() => val('sqrt()'))).toBe('sqrt: wrong number of arguments')
    expect(err(() => val('sqrt(1, 2)'))).toBe('sqrt: wrong number of arguments')
    expect(err(() => val('atan2(1)'))).toBe('atan2: wrong number of arguments')
    expect(err(() => val('round(1, 2, 3)'))).toBe('round: wrong number of arguments')
    expect(err(() => val('sqrt(-1)'))).toBe('sqrt: not a finite number')
    expect(err(() => val('asin(2)'))).toBe('asin: not a finite number')
  })
})

describe('fmt', () => {
  it('integers as they are; other numbers short, reading back exactly', () => {
    expect(fmt(40)).toBe('40')
    expect(fmt(-3)).toBe('-3')
    expect(fmt(0.1 + 0.2)).toBe('0.3')
    expect(fmt(1 / 3)).toBe('0.333333333333')
    expect(fmt(1e20)).toBe('100000000000000000000') // too big for the integer form: through 12 digits
    expect(Number(fmt(12.5))).toBe(12.5)
  })
})
