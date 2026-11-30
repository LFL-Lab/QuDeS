import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import DrcFixList, { when } from './DrcFixList.jsx'

// The Design tab's DRC fix list: the design's violations followed across the checks kept in its folder - open ones
// (click: shown on the canvas while the list's last check is the result on the page; click again: deselected), ticked-off
// ones with the check that showed them gone, new ones marked, the checks the list covers, and Start again.

const run = (id, saved, over = {}) => ({ id, saved, folder: `D:/p/chip/drc/${id}`, errors: 1, warnings: 0, truncated: false, full: false, ...over })
const R1 = run('chip_DRC_1', '2026-11-20T14:00:01', { errors: 3 })
const R2 = run('chip_DRC_2', '2026-11-20T14:05:30', { errors: 2, full: true })
const item = (id, over) => ({ id, rule: 'MET.W.1', severity: 'error', message: null, bbox: [1, 2, 1.002, 2.002], status: 'open', new: false, first_seen: R1.id, fixed_in: null, marker: null, ...over })
const LIST = {
  ruleset: 'acme2_1', start: R1, latest: R2, runs: [R1, R2], counts: { total: 3, open: 2, fixed: 1, new: 1 },
  items: [
    item(0, { marker: 0 }),
    item(2, { rule: 'EDGE.2', severity: 'warning', new: true, first_seen: R2.id, marker: 1, bbox: [3, 3, 3.002, 3.002] }),
    item(1, { rule: 'MET.S.1', status: 'fixed', fixed_in: R2.id, bbox: [5, 5, 5.002, 5.002] }),
  ],
}
const MARKERS = [{ rule: 'MET.W.1', bbox: [1, 2, 1.002, 2.002] }, { rule: 'EDGE.2', bbox: [3, 3, 3.002, 3.002] }]

describe('DrcFixList', () => {
  it('shows how much is fixed, since when, and the open ones first', () => {
    render(<DrcFixList list={LIST} markers={MARKERS} />)
    expect(screen.getByTestId('drc-fix-counts')).toHaveTextContent('1 of 3 fixed (1 new since the start)')
    expect(screen.getByText(/Since the check of 2026-11-20 14:00; last check 2026-11-20 14:05\./)).toBeInTheDocument()
    const open = within(screen.getByTestId('drc-fix-open')).getAllByRole('button')
    expect(open.map((b) => b.textContent.trim())).toEqual(['MET.W.1 at (1.001, 2.001)', 'EDGE.2 at (3.001, 3.001)new'])
    expect(screen.getByRole('progressbar', { name: 'Done so far' })).toHaveAttribute('value', '1')
  })

  it('ticks off a fixed one with the check that showed it gone', () => {
    render(<DrcFixList list={LIST} markers={MARKERS} />)
    const done = screen.getByTestId('drc-fix-done')
    expect(done).toHaveTextContent('Fixed (1)')
    expect(done).toHaveTextContent('MET.S.1 at (5.001, 5.001), gone in the check of 2026-11-20 14:05')
    expect(within(done).getByText('MET.S.1').tagName).toBe('S')
  })

  it('clicking an open one shows its marker, clicking it again deselects', () => {
    const onFocus = vi.fn()
    const { rerender } = render(<DrcFixList list={LIST} markers={MARKERS} onFocus={onFocus} />)
    fireEvent.click(screen.getByText('EDGE.2').closest('button'))
    expect(onFocus).toHaveBeenLastCalledWith(MARKERS[1])
    rerender(<DrcFixList list={LIST} markers={MARKERS} focused={MARKERS[1]} onFocus={onFocus} />)
    const btn = screen.getByText('EDGE.2').closest('button')
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(btn)
    expect(onFocus).toHaveBeenLastCalledWith(null)
  })

  it('without the result on the page it asks for a check and the items cannot be clicked', () => {
    render(<DrcFixList list={LIST} markers={null} />)
    expect(screen.getByText(/Run DRC to see what your changes fixed/)).toBeInTheDocument()
    for (const b of within(screen.getByTestId('drc-fix-open')).getAllByRole('button')) expect(b).toBeDisabled()
  })

  it('lists the checks it covers, newest first, with the saved ones marked', () => {
    render(<DrcFixList list={LIST} markers={MARKERS} />)
    const items = within(screen.getByTestId('drc-fix-runs')).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual(['2026-11-20 14:05 2 errorssaved', '2026-11-20 14:00 3 errors'])
  })

  it('says all fixed, or nothing to fix', () => {
    const all = { ...LIST, counts: { total: 1, open: 0, fixed: 1, new: 0 }, items: [LIST.items[2]] }
    const { rerender } = render(<DrcFixList list={all} />)
    expect(screen.getByTestId('drc-fix-counts')).toHaveTextContent('All 1 fixed')
    rerender(<DrcFixList list={{ ...LIST, counts: { total: 0, open: 0, fixed: 0, new: 0 }, items: [] }} />)
    expect(screen.getByTestId('drc-fix-counts')).toHaveTextContent('Nothing to fix')
  })

  it('Start again calls back', () => {
    const onRestart = vi.fn(async () => {})
    render(<DrcFixList list={LIST} onRestart={onRestart} />)
    fireEvent.click(screen.getByRole('button', { name: /Start again/ }))
    expect(onRestart).toHaveBeenCalledOnce()
  })

  it('an unsaved design gets a hint; no runs yet, nothing', () => {
    const { container, rerender } = render(<DrcFixList list={null} unsaved />)
    expect(screen.getByTestId('drc-fix-unsaved')).toHaveTextContent('Save the design to keep a history')
    rerender(<DrcFixList list={{ ...LIST, latest: null }} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('formats a run time to the minute', () => {
    expect(when('2026-11-20T09:07:59')).toBe('2026-11-20 09:07')
    expect(when(null)).toBe('')
  })
})

describe('DrcFixList waivers', () => {
  it('waives an open one only with a reason, then lists it apart with that reason', async () => {
    const onWaive = vi.fn(async () => true)
    render(<DrcFixList list={LIST} markers={MARKERS} onWaive={onWaive} />)
    const row = screen.getByText('EDGE.2').closest('li')
    fireEvent.click(within(row).getByRole('button', { name: 'Waive…' }))
    const save = within(row).getByRole('button', { name: 'Waive' })
    expect(save).toBeDisabled() // no reason yet
    fireEvent.change(within(row).getByRole('textbox', { name: 'Reason for the waiver' }), { target: { value: 'test structure' } })
    fireEvent.click(save)
    expect(onWaive).toHaveBeenCalledWith(LIST.items[1], 'test structure')
    await screen.findAllByRole('button', { name: 'Waive…' }) // the form closes once stored
  })

  it('shows waived ones with their reason, counts them as done, and takes a waiver back', () => {
    const onUnwaive = vi.fn()
    const list = {
      ...LIST, counts: { total: 3, open: 1, waived: 1, fixed: 1, new: 1 },
      items: [LIST.items[0], { ...LIST.items[1], status: 'waived', waiver: { id: 'w1', reason: 'test structure', at: '2026-11-21T09:00:00' } }, LIST.items[2]],
    }
    render(<DrcFixList list={list} markers={MARKERS} onWaive={vi.fn()} onUnwaive={onUnwaive} />)
    expect(screen.getByTestId('drc-fix-counts')).toHaveTextContent('1 of 3 fixed, 1 waived')
    expect(screen.getByRole('progressbar', { name: 'Done so far' })).toHaveAttribute('value', '2')
    const waived = screen.getByTestId('drc-fix-waived')
    expect(waived).toHaveTextContent('Waived (1)')
    expect(waived).toHaveTextContent('EDGE.2 at (3.001, 3.001): test structure (2026-11-21 09:00)')
    fireEvent.click(within(waived).getByRole('button', { name: 'Remove' }))
    expect(onUnwaive).toHaveBeenCalledWith('w1')
  })

  it('says all done when nothing is open and some were waived', () => {
    const list = { ...LIST, counts: { total: 2, open: 0, waived: 1, fixed: 1, new: 0 },
      items: [{ ...LIST.items[0], status: 'waived', waiver: { id: 'w1', reason: 'r', at: null } }, LIST.items[2]] }
    render(<DrcFixList list={list} />)
    expect(screen.getByTestId('drc-fix-counts')).toHaveTextContent('All 2 done: 1 fixed, 1 waived')
  })
})
