import { describe, expect, it } from 'vitest'
import { doubleTime } from './slurmTime.js'

// Slurm time limits: minutes, minutes:seconds, hours:minutes:seconds, days-hours, days-hours:minutes[:seconds].
describe('doubleTime', () => {
  it('doubles every Slurm form and writes d-hh:mm:ss', () => {
    expect(doubleTime('01:00:00')).toBe('02:00:00')
    expect(doubleTime('04:30:15')).toBe('09:00:30')
    expect(doubleTime('23:00:00')).toBe('1-22:00:00') // past a day
    expect(doubleTime('1-12')).toBe('3-00:00:00') // days-hours
    expect(doubleTime('1-00:30')).toBe('2-01:00:00') // days-hours:minutes
    expect(doubleTime('90')).toBe('03:00:00') // minutes
    expect(doubleTime('45:30')).toBe('01:31:00') // minutes:seconds
    expect(doubleTime(' 06:00:00 ')).toBe('12:00:00')
  })

  it('is null for anything that is not a Slurm time', () => {
    for (const bad of ['', null, undefined, 'soon', '1h', '1:2:3:4', '-5']) expect(doubleTime(bad)).toBeNull()
  })
})
