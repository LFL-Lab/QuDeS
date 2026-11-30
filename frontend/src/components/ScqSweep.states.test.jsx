import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import ScqSweep from './ScqSweep.jsx'
import { DESCRIBE, PAIR } from '../utils/scqTestData.js'

// The initial / final states of a transitions sweep restored from the panel storage (qudes.schematic.scq.panel.v1) need
// not be text - a hand-edited store may hold a number or a list. They are read like the wavefunction's states
// (utils/scqSheet.parseStates): as text, split on spaces, commas or semicolons.

vi.mock('./LineChart.jsx', () => ({ default: () => <div role="img" /> }))

let sweep
beforeEach(() => {
  localStorage.clear()
  sweep = vi.spyOn(api.schematic.scq, 'sweep').mockResolvedValue({ ok: true, param: { id: 'Q1.EJ', label: 'EJ', unit: 'GHz' }, x: [10, 15], subsystems: ['Q1', 'R1'], photon_number: 1, transitions: [] })
})
afterEach(() => vi.restoreAllMocks())

describe('states of a transitions sweep restored from storage', () => {
  it.each([
    [1, [2, 0], [1], [2, 0]],
    [0, '1 1', [0], [1, 1]],
    ['', 3, null, [3]],
  ])('initial %j and final %j are sent as %j and %j', async (initial, final, sentInitial, sentFinal) => {
    localStorage.setItem('qudes.schematic.scq.panel.v1', JSON.stringify({ sweep: { kind: 'transitions', initial, final } }))
    render(<ScqSweep doc={PAIR} info={DESCRIBE} target="__system__" sub={null} ready onProblem={vi.fn()} onSelectPart={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('First axis parameter'), { target: { value: 'Q1.EJ' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Run sweep/ })))
    expect(sweep).toHaveBeenCalledTimes(1)
    expect(sweep.mock.calls[0][2]).toMatchObject({ kind: 'transitions', initial: sentInitial, final: sentFinal })
  })
})
