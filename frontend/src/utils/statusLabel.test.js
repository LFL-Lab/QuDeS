import { describe, expect, it } from 'vitest'
import { slurmStateLabel, statusLabel } from './statusLabel.js'

describe('statusLabel', () => {
  it('shows the status key "cancelled" as canceled and leaves other statuses alone', () => {
    expect(statusLabel('cancelled')).toBe('canceled')
    expect(statusLabel('running')).toBe('running')
    expect(statusLabel('done')).toBe('done')
  })
})

describe('slurmStateLabel', () => {
  it('reads a leading CANCELLED as CANCELED, with what follows', () => {
    expect(slurmStateLabel('CANCELLED')).toBe('CANCELED')
    expect(slurmStateLabel('CANCELLED by 1234')).toBe('CANCELED by 1234')
    expect(slurmStateLabel('RUNNING')).toBe('RUNNING')
    expect(slurmStateLabel(undefined)).toBeUndefined()
  })
})
