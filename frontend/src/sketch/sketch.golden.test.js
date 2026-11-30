import { describe, expect, it } from 'vitest'
import golden from '../../../backend/tests/fixtures/sketch_golden.json'
import { evaluate } from './model.js'

// The Component Builder's formulas and geometry are implemented twice - backend/services/sketch (generates the Metal
// class) and here (draws the live preview). Both are held to the same numbers: backend/tests/fixtures/sketch_golden.json
// holds definitions and what the Python implementation evaluates them to.

const close = (a, b, tol = 1e-9) => {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b))
  return false
}

function expectSame(actual, expected, path = '') {
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), path).toBe(true)
    expect(actual.length, `${path} length`).toBe(expected.length)
    expected.forEach((e, i) => expectSame(actual[i], e, `${path}[${i}]`))
  } else if (expected !== null && typeof expected === 'object') {
    expect(Object.keys(actual).sort(), `${path} keys`).toEqual(Object.keys(expected).sort())
    for (const k of Object.keys(expected)) expectSame(actual[k], expected[k], `${path}.${k}`)
  } else if (typeof expected === 'number') {
    expect(close(actual, expected), `${path}: ${actual} vs ${expected}`).toBe(true)
  } else {
    expect(actual, path).toEqual(expected)
  }
}

describe('JavaScript evaluation equals the Python evaluation', () => {
  for (const [name, c] of Object.entries(golden)) {
    it(`${name}`, () => {
      expectSame(evaluate(c.definition), c.evaluated)
    })
  }

  it('with replaced parameters', () => {
    const c = golden.rounded_rect
    expectSame(evaluate(c.definition, c.overridden.params), c.overridden.evaluated)
  })
})
