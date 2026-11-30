import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import AccountUsage, { accountNote } from './AccountUsage.jsx'

// AccountUsage: on the HPC page, the user's Slurm accounts side by side to pick one (components/AccountUsage.jsx).
//
// Inputs: `info` (the accounts: { accounts, default_account, fairshare: { account: 0..1 } }), `usage` (GET
// /hpc/account-usage: { days, accounts: { account: { now_jobs, now: [{ user, running, pending }], recent_jobs,
// recent: [{ user, jobs }] } } }), busy / error, the selected account, onPick(account) and onRefresh().
// One row per account: name ("(default)" on the default one), the user's fairshare, who has jobs running or waiting
// now, and who ran jobs in the last `days` days (7 when not said). At most 4 people are listed, then "+ n more"; the
// full list is the cell's tooltip. A row without usage says "looking..." while busy, else "-". Clicking a row picks it.
// accountNote(info, account) is the fairshare text the account list shows: " · fairshare 0.732", " · highest" on the
// best of several accounts, tiny values in exponent form, '' when sshare gave none.

const info = {
  accounts: ['lab', 'shared'],
  default_account: 'lab',
  fairshare: { lab: 0.7321, shared: 0.0004 },
}

const usage = {
  days: 14,
  accounts: {
    lab: {
      now_jobs: 4,
      now: [
        { user: 'bob', running: 1, pending: 2 },
        { user: 'alice', running: 1, pending: 0 },
      ],
      recent_jobs: 1,
      recent: [{ user: 'bob', jobs: 1 }],
    },
    shared: {
      now_jobs: 0,
      now: [],
      recent_jobs: 12,
      recent: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'].map((user) => ({ user, jobs: 2 })),
    },
  },
}

const rows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1)
const cells = (row) => within(row).getAllByRole('cell')

describe('accountNote', () => {
  it('gives the fairshare to three decimals and marks the highest of several accounts', () => {
    expect(accountNote(info, 'lab')).toBe(' · fairshare 0.732 · highest')
    expect(accountNote(info, 'shared')).toBe(' · fairshare 4.0e-4')
  })

  it('fairshare without an account list is not "highest" and does not throw', () => {
    expect(accountNote({ fairshare: { lab: 0.5 } }, 'lab')).toBe(' · fairshare 0.5')
  })

  it('a single known account is never "highest"', () => {
    expect(accountNote({ accounts: ['lab'], fairshare: { lab: 0.5, other: 0.1 } }, 'lab')).toBe(' · fairshare 0.5')
  })

  it('a tie is not "highest"', () => {
    expect(accountNote({ accounts: ['a', 'b'], fairshare: { a: 0.5, b: 0.5 } }, 'a')).toBe(' · fairshare 0.5')
  })

  it('is empty without a fairshare for the account', () => {
    expect(accountNote(info, 'nope')).toBe('')
    expect(accountNote({ accounts: ['a'] }, 'a')).toBe('')
    expect(accountNote(null, 'a')).toBe('')
  })

  it('a zero fairshare is "0"', () => {
    expect(accountNote({ accounts: ['a'], fairshare: { a: 0 } }, 'a')).toBe(' · fairshare 0')
  })
})

describe('AccountUsage', () => {
  it('shows nothing when the user has no accounts', () => {
    const { container } = render(<AccountUsage info={{ accounts: [] }} onPick={() => {}} onRefresh={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('one row per account with the fairshare, who uses it now and recently', () => {
    render(<AccountUsage info={info} usage={usage} selected="shared" onPick={() => {}} onRefresh={() => {}} />)
    expect(screen.getByRole('columnheader', { name: 'Last 14 days' })).toBeInTheDocument()
    const [lab, shared] = rows()
    expect(cells(lab).map((c) => c.textContent)).toEqual(['lab (default)', '0.732 · highest', '4 jobs: bob 1 running, 2 waiting · alice 1 running', '1 job: bob 1 job'])
    expect(cells(shared)[1]).toHaveTextContent('4.0e-4')
    expect(cells(shared)[2]).toHaveTextContent('none')
    expect(shared).toHaveClass('selected')
    expect(shared).toHaveAttribute('aria-selected', 'true')
    expect(lab).toHaveAttribute('aria-selected', 'false')
  })

  it('lists at most four people, then "+ n more", with everyone in the tooltip', () => {
    render(<AccountUsage info={info} usage={usage} onPick={() => {}} onRefresh={() => {}} />)
    const recent = cells(rows()[1])[3]
    expect(recent).toHaveTextContent('12 jobs: u1 2 jobs · u2 2 jobs · u3 2 jobs · u4 2 jobs · + 2 more')
    expect(recent.getAttribute('title').split('\n')).toHaveLength(6)
  })

  it('without usage yet: "looking..." while busy, "-" otherwise; a missing fairshare is "-"', () => {
    const noFs = { accounts: ['lab'], default_account: null, fairshare: {} }
    const { rerender } = render(<AccountUsage info={noFs} busy onPick={() => {}} onRefresh={() => {}} />)
    expect(screen.getByRole('columnheader', { name: 'Last 7 days' })).toBeInTheDocument()
    let c = cells(rows()[0])
    expect(c.map((x) => x.textContent)).toEqual(['lab', '-', 'looking…', 'looking…'])
    expect(screen.getByRole('button', { name: 'Refresh account use' })).toBeDisabled()
    rerender(<AccountUsage info={noFs} onPick={() => {}} onRefresh={() => {}} />)
    c = cells(rows()[0])
    expect(c.map((x) => x.textContent)).toEqual(['lab', '-', '-', '-'])
  })

  it('picks the account of a clicked row and refreshes on request', () => {
    const onPick = vi.fn()
    const onRefresh = vi.fn()
    render(<AccountUsage info={info} usage={usage} onPick={onPick} onRefresh={onRefresh} />)
    fireEvent.click(rows()[1])
    expect(onPick).toHaveBeenCalledWith('shared')
    expect(rows()[1]).toHaveAttribute('title', 'Use shared')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh account use' }))
    expect(onRefresh).toHaveBeenCalled()
  })

  it('says when the use could not be read', () => {
    render(<AccountUsage info={info} error="sacct timed out" onPick={() => {}} onRefresh={() => {}} />)
    expect(screen.getByText('Could not read who uses the accounts: sacct timed out')).toBeInTheDocument()
  })
})
