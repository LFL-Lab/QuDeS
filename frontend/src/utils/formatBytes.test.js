import { describe, expect, it } from 'vitest'
import { formatBytes } from './formatBytes.js'

describe('formatBytes', () => {
  it.each([
    [0, '0 B'],
    [512, '512 B'],
    [1536, '1.5 KB'],
    [5 * 1024 ** 2, '5.0 MB'],
    [24 * 1024 ** 2, '24.0 MB'],
    [3 * 1024 ** 3, '3.0 GB'],
    [2 * 1024 ** 4, '2.0 TB'],
    [3000 * 1024 ** 4, '3000.0 TB'],
    [1024 ** 2 - 30, '1.0 MB'],
    [1024 ** 3 - 30, '1.0 GB'],
  ])('%s is %s', (n, text) => {
    expect(formatBytes(n)).toBe(text)
  })

  it('is empty for a size that is not a number', () => {
    for (const n of [null, undefined, NaN, Infinity]) expect(formatBytes(n)).toBe('')
  })
})
