// hpc/queueTime.js: the wording and arithmetic behind the "jobs ahead / ETA"
// line of the HPC page (the numbers come from GET /hpc/queue; see
// backend/services/hpc.py queue_ahead / simulate_queue).
//   fmtDuration    seconds -> coarse text ("45 min", "2 h 30 m", "1 d 6 h")
//   requestedCores CPUs per task x tasks of the job being set up
//   countText      "3 jobs ahead · 1 running"
//   timeLines      allocated time / start estimate / all-done estimate
import { describe, expect, it } from 'vitest'
import { countText, fmtDuration, requestedCores, timeLines } from './queueTime.js'

describe('fmtDuration', () => {
  it.each([
    [0, '0 min'], [30, '< 1 min'], [60, '1 min'], [45 * 60, '45 min'], [3600, '1 h'], [5400, '1 h 30 m'],
    [23 * 3600 + 59 * 60, '23 h 59 m'], [86400, '1 d'], [86400 + 6 * 3600, '1 d 6 h'], [3 * 86400, '3 d'],
  ])('%s s -> %s', (s, text) => expect(fmtDuration(s)).toBe(text))

  it('unknown values print "?"', () => {
    expect(fmtDuration(null)).toBe('?')
    expect(fmtDuration(undefined)).toBe('?')
    expect(fmtDuration(NaN)).toBe('?')
  })
})

describe('requestedCores', () => {
  it('CPUs per task x tasks; tasks = Tasks (total), else nodes x tasks per node, else 1', () => {
    expect(requestedCores({ cpus: 8 })).toBe(8)
    expect(requestedCores({ cpus: 8, ntasks: 4 })).toBe(32)
    expect(requestedCores({ cpus: 2, nodes: 3 })).toBe(6) // one task per node by default
    expect(requestedCores({ cpus: 2, nodes: 3, ntasks_per_node: 4 })).toBe(24)
    expect(requestedCores({ cpus: 2, nodes: 3, ntasks_per_node: 4, ntasks: 5 })).toBe(10) // total wins
  })

  it('blank, zero or invalid numbers count as 1; strings are accepted', () => {
    expect(requestedCores({})).toBe(1)
    expect(requestedCores({ cpus: '', ntasks: 'x', nodes: '0' })).toBe(1)
    expect(requestedCores({ cpus: ' 4 ', ntasks: '2' })).toBe(8)
  })
})

describe('countText', () => {
  it('pluralizes and says "No jobs ahead"', () => {
    expect(countText({ ahead: 12, running: 3 })).toBe('12 jobs ahead · 3 running')
    expect(countText({ ahead: 1, running: 0 })).toBe('1 job ahead · 0 running')
    expect(countText({ ahead: 0, running: 5 })).toBe('No jobs ahead · 5 running')
  })
})

describe('timeLines', () => {
  const base = { ahead: 2, running: 1, cpus: 8, ahead_limit_total_s: 9000, ahead_limit_max_s: 7200, running_left_max_s: 3600,
    start_eta_s: 5400, done_eta_s: 10800, unlimited: false }

  it('start estimate for the requested cores, all-done time, allocated time', () => {
    expect(timeLines(base)).toEqual({
      allocated: 'waiting jobs were allotted 2 h 30 m in total (longest 2 h) · running jobs end within 1 h',
      start: 'Est. wait for 8 cores: ≤ 1 h 30 m',
      done: 'all jobs ahead finished within 3 h',
    })
  })

  it('start 0 -> "could start right away" (singular core)', () => {
    expect(timeLines({ ...base, start_eta_s: 0, cpus: 1 }).start).toBe('Your job (1 core) could start right away')
  })

  it('start unknown -> says so, mentioning jobs without a time limit when there are some', () => {
    expect(timeLines({ ...base, start_eta_s: null }).start).toBe("Start time can't be estimated")
    expect(timeLines({ ...base, start_eta_s: null, unlimited: true }).start)
      .toBe("Start time can't be estimated (jobs without a time limit)")
  })

  it('leaves out what does not apply: no waiting jobs, nobody running, empty partition, unknown all-done', () => {
    expect(timeLines({ ...base, ahead: 0 }).allocated).toBe('running jobs end within 1 h')
    expect(timeLines({ ...base, running: 0 }).allocated).toMatch(/^waiting jobs were allotted/)
    expect(timeLines({ ...base, running: 0 }).allocated).not.toMatch(/running jobs/)
    const empty = timeLines({ ...base, ahead: 0, running: 0, start_eta_s: 0, done_eta_s: 0 })
    expect(empty.allocated).toBeNull()
    expect(empty.done).toBeNull()
    expect(timeLines({ ...base, done_eta_s: null }).done).toBeNull()
  })

  it('an answer with counts only produces no lines', () => {
    expect(timeLines({ ahead: 4, running: 2 })).toEqual({ allocated: null, start: null, done: null })
  })
})
