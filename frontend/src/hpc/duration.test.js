import { describe, expect, it } from 'vitest'
import { downloadText, fmtDuration, queueText } from './duration.js'

describe('fmtDuration', () => {
  it('seconds, minutes, hours, days', () => {
    expect([0, 5, 59, 60, 725, 3599, 3600, 3900, 86399, 86400, 90000, 200000].map(fmtDuration)).toEqual([
      '0s', '5s', '59s', '1m 00s', '12m 05s', '59m 59s', '1h 00m', '1h 05m', '23h 59m', '1d 0h', '1d 1h', '2d 7h'])
    expect(fmtDuration(-5)).toBe('0s')
    expect(fmtDuration('x')).toBe('0s')
  })
})

describe('queueText', () => {
  const now = 1_000_000 * 1000
  it('a pending job is waiting since sbatch accepted it (or since the submit time when the record has no queued_at)', () => {
    expect(queueText({ state: 'PENDING', queued_at: 1_000_000 - 725 }, now)).toBe('waiting 12m 05s')
    expect(queueText({ state: 'PENDING', submitted_at: 1_000_000 - 3900 }, now)).toBe('waiting 1h 05m')
    expect(queueText({ state: 'PENDING' }, now)).toBeNull()
  })

  it('a job that has started waited as long as recorded; unknown stays blank', () => {
    expect(queueText({ state: 'RUNNING', wait_s: 3600 }, now)).toBe('waited 1h 00m')
    expect(queueText({ state: 'COMPLETED', wait_s: 0 }, now)).toBe('waited 0s')
    expect(queueText({ state: 'COMPLETED' }, now)).toBeNull()
    expect(queueText({ state: 'CANCELLED', wait_s: null }, now)).toBeNull()
    expect(queueText({ state: 'UPLOADING' }, now)).toBeNull()
  })

  it('adds how long the allocation was requested for (the time limit as typed), pending or started', () => {
    expect(queueText({ state: 'RUNNING', wait_s: 5400, opts: { time: '08:00:00' } }, now)).toBe('waited 1h 30m · requested 08:00:00')
    expect(queueText({ state: 'PENDING', queued_at: 1_000_000 - 60, opts: { time: '1-00:00:00' } }, now)).toBe('waiting 1m 00s · requested 1-00:00:00')
    expect(queueText({ state: 'COMPLETED', opts: { time: ' 04:00:00 ' } }, now)).toBe('requested 04:00:00') // wait unknown: still shown
    expect(queueText({ state: 'TIMEOUT', wait_s: 10, opts: {} }, now)).toBe('waited 10s')
    expect(queueText({ state: 'UPLOADING', opts: { time: '04:00:00' } }, now)).toBeNull() // not queued yet
  })
})

describe('downloadText', () => {
  const GB = 1024 ** 3
  const fmt = (n) => `${(n / GB).toFixed(1)} GB`
  const NOW = 1_700_000_000_000

  it('shows 1 GB / 8 GB with the time left at the average speed so far', () => {
    // 1 GB in 100 s -> 7 GB left -> 700 s
    expect(downloadText({ done_bytes: GB, total_bytes: 8 * GB, started_at: NOW / 1000 - 100 }, NOW, fmt)).toBe('1.0 GB / 8.0 GB (ETA 11m 40s)')
  })

  it('has no ETA before any byte arrived, and just the bytes when the total is unknown', () => {
    expect(downloadText({ done_bytes: 0, total_bytes: 8 * GB, started_at: NOW / 1000 - 5 }, NOW, fmt)).toBe('0.0 GB / 8.0 GB')
    expect(downloadText({ done_bytes: GB, total_bytes: null, started_at: NOW / 1000 - 5 }, NOW, fmt)).toBe('1.0 GB')
  })
})
