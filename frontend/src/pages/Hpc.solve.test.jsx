// The HPC page, part 3: the Solve field. Once the local path ends in .aedt,
// the page asks the backend for that project's setups (GET
// /hpc/aedt-setups?path=..., debounced 300 ms so typing does not spam it) and
// turns the field into a dropdown:
//   ''                     -> "Every setup in the project"
//   'Design'               -> every setup of one design
//   'Design:Setup'         -> one setup
//   'Design:Optimetrics'   -> an optimetrics sweep ... (labels come from the backend)
// A remembered target that the project doesn't have stays selectable as
// "<target> (not in this project)". Without a project (or on error) it is a
// free-text box.
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockHpcApi, renderHpc, saved, STORE_KEY } from '../test-utils/hpcPage.jsx'

vi.mock('../components/HpcTerminal.jsx', () => ({ default: () => <div data-testid="terminal" /> }))

const SETUPS = {
  designs: ['Q1', 'Q2'],
  targets: [
    { value: 'Q1', label: 'Q1 - every setup' },
    { value: 'Q1:Setup1', label: 'Q1 / Setup1' },
    { value: 'Q1:ParametricSetup1', label: 'Q1 / ParametricSetup1 (optimetrics)' },
    { value: 'Q2:Setup1', label: 'Q2 / Setup1' },
  ],
}

const aedtInput = () => screen.getByPlaceholderText('D:\\...\\chip.aedt')
const solve = () => screen.getByLabelText('Solve')

let m
beforeEach(() => {
  localStorage.clear()
  m = mockHpcApi({ aedtSetups: SETUPS })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Solve target', () => {
  it('is a free-text box until a .aedt project is chosen', async () => {
    renderHpc()
    expect(solve().tagName).toBe('INPUT')
    expect(solve()).toHaveAttribute('placeholder', 'choose the .aedt project first')
    expect(solve()).toHaveAttribute('title', 'Blank = every setup')
    fireEvent.change(aedtInput(), { target: { value: 'D:\\chips\\notes.txt' } })
    await new Promise((r) => setTimeout(r, 350))
    expect(m.aedtSetups).not.toHaveBeenCalled()
  })

  it('lists every-setup, designs, setups and optimetrics of the project', async () => {
    renderHpc()
    fireEvent.change(aedtInput(), { target: { value: 'D:\\chips\\chipA.aedt' } })
    const sel = await screen.findByRole('combobox', { name: 'Solve' })
    expect(m.aedtSetups).toHaveBeenCalledWith('D:\\chips\\chipA.aedt')
    expect(within(sel).getAllByRole('option').map((o) => [o.value, o.textContent])).toEqual([
      ['', 'Every setup in the project'],
      ['Q1', 'Q1 - every setup'],
      ['Q1:Setup1', 'Q1 / Setup1'],
      ['Q1:ParametricSetup1', 'Q1 / ParametricSetup1 (optimetrics)'],
      ['Q2:Setup1', 'Q2 / Setup1'],
    ])
    expect(sel).toHaveValue('')
    fireEvent.change(sel, { target: { value: 'Q2:Setup1' } })
    expect(saved().slurm.solve_target).toBe('Q2:Setup1')
  })

  it('waits for a pause in typing and strips surrounding quotes (pasted "Copy as path")', async () => {
    renderHpc()
    // Fast typing: only the last value is looked up.
    fireEvent.change(aedtInput(), { target: { value: 'D:\\a.aedt' } })
    fireEvent.change(aedtInput(), { target: { value: 'D:\\ab.aedt' } })
    fireEvent.change(aedtInput(), { target: { value: '"D:\\abc.aedt"' } })
    await screen.findByRole('combobox', { name: 'Solve' })
    expect(m.aedtSetups).toHaveBeenCalledTimes(1)
    expect(m.aedtSetups).toHaveBeenCalledWith('D:\\abc.aedt')
  })

  it('keeps a remembered target the project does not have, marked "(not in this project)"', async () => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ slurm: { solve_target: 'Old:Setup9' } }))
    renderHpc()
    fireEvent.change(aedtInput(), { target: { value: 'D:\\chipA.aedt' } })
    const sel = await screen.findByRole('combobox', { name: 'Solve' })
    expect(sel).toHaveValue('Old:Setup9')
    expect(within(sel).getByRole('option', { name: 'Old:Setup9 (not in this project)' })).toBeInTheDocument()
    // Once another target is chosen, the stale entry goes away.
    fireEvent.change(sel, { target: { value: 'Q1' } })
    expect(within(sel).queryByRole('option', { name: /not in this project/ })).toBeNull()
  })

  it('a target from the Simulate page that is in the project is simply selected', async () => {
    renderHpc('/hpc?aedt=D%3A%5Cchip.aedt&target=Q1%3ASetup1')
    const sel = await screen.findByRole('combobox', { name: 'Solve' })
    expect(sel).toHaveValue('Q1:Setup1')
    expect(within(sel).queryByRole('option', { name: /not in this project/ })).toBeNull()
  })

  it('when the setups cannot be read, falls back to typing with the reason as tooltip', async () => {
    m.aedtSetups.mockRejectedValue(new Error('404 D:\\gone.aedt does not exist'))
    renderHpc()
    fireEvent.change(aedtInput(), { target: { value: 'D:\\gone.aedt' } })
    await waitFor(() => expect(solve()).toHaveAttribute('title', 'D:\\gone.aedt does not exist'))
    expect(solve().tagName).toBe('INPUT')
    expect(solve()).toHaveAttribute('placeholder', 'Design:Nominal:Setup1')
    fireEvent.change(solve(), { target: { value: 'Q1:Nominal:Setup1' } })
    expect(saved().slurm.solve_target).toBe('Q1:Nominal:Setup1')
  })

  it('goes back to the text box when the path stops being a .aedt', async () => {
    renderHpc()
    fireEvent.change(aedtInput(), { target: { value: 'D:\\chipA.aedt' } })
    await screen.findByRole('combobox', { name: 'Solve' })
    fireEvent.change(aedtInput(), { target: { value: 'D:\\chipA' } })
    expect(solve().tagName).toBe('INPUT')
  })

  it('ignores a late answer for a path that was changed meanwhile', async () => {
    let answerOld
    m.aedtSetups
      .mockImplementationOnce(() => new Promise((r) => (answerOld = r)))
      .mockResolvedValueOnce({ targets: [{ value: 'New:Setup1', label: 'New / Setup1' }] })
    renderHpc()
    fireEvent.change(aedtInput(), { target: { value: 'D:\\old.aedt' } })
    await waitFor(() => expect(m.aedtSetups).toHaveBeenCalledTimes(1))
    fireEvent.change(aedtInput(), { target: { value: 'D:\\new.aedt' } })
    const sel = await screen.findByRole('combobox', { name: 'Solve' })
    answerOld(SETUPS) // arrives after the new one: dropped
    await new Promise((r) => setTimeout(r, 20))
    expect(within(sel).getAllByRole('option').map((o) => o.value)).toEqual(['', 'New:Setup1'])
  })
})
