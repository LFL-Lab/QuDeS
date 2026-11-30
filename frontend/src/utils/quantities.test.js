import { describe, expect, it } from 'vitest'
import { cjFf, ljNh } from './quantities.js'

describe('quantities', () => {
  it('reads inductances as nH', () => {
    expect(ljNh('10nH')).toBe(10)
    expect(ljNh('12 nH')).toBe(12)
    expect(ljNh('0.01uH')).toBe(10)
    expect(ljNh(7)).toBe(7)
    expect(ljNh('8')).toBe(8)
    expect(ljNh('abc')).toBeNull()
    expect(ljNh('')).toBeNull()
  })

  it('reads capacitances as fF', () => {
    expect(cjFf('2fF')).toBe(2)
    expect(cjFf('0.5 pF')).toBe(500)
    expect(cjFf('0fF')).toBe(0)
    expect(cjFf(null)).toBeNull()
  })
})
