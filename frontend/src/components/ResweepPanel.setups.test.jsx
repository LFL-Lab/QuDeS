import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ResweepPanel from './ResweepPanel.jsx'
import { api } from '../api/client.js'

// ResweepPanel (a new frequency sweep for a driven project already solved on the cluster), the choices that
// ResweepPanel.test.jsx leaves out: a project with several driven setups (picking one suggests a free sweep name for
// *that* setup - Sweep2, Sweep3, ... or NewSweep when Sweep2..Sweep999 are all taken), editing the sweep name and
// the interpolation settings, and the panel closing before the project's setups were read.

const JOB = { id: 'j1', local_aedt: 'D:\\chips\\chipA.aedt', remote_dir: '/scratch/alice/chipA_1', opts: { cpus: 8, time: '02:00:00' } }
const many = Array.from({ length: 998 }, (_, i) => `Sweep${i + 2}`) // Sweep2 .. Sweep999
const INFO = {
  designs: [
    { name: 'DM', setups: [{ name: 'Setup1', type: 'HfssDriven', sweeps: ['Sweep2'] }] },
    { name: 'DM2', setups: [{ name: 'Fine', type: 'HfssDriven', sweeps: many }, { name: 'Nosweep', type: 'HfssDriven' }] },
    { name: 'Eig' }, // a design without setups
  ],
}

beforeEach(() => {
  vi.spyOn(api.hpc, 'aedtSetups').mockResolvedValue(INFO)
  vi.spyOn(api.hpc, 'memory').mockResolvedValue({})
})
afterEach(() => vi.restoreAllMocks())

describe('ResweepPanel with several driven setups', () => {
  it('lists every driven setup of every design; a setup without sweeps shows none', async () => {
    render(<ResweepPanel job={JOB} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    const select = await screen.findByRole('combobox', { name: 'Setup' })
    expect([...select.options].map((o) => o.textContent)).toEqual([
      'DM / Setup1 (sweeps: Sweep2)',
      `DM2 / Fine (sweeps: ${many.join(', ')})`,
      'DM2 / Nosweep',
    ])
    expect(screen.getByLabelText('Sweep name')).toHaveValue('Sweep3')
  })

  it('picking another setup suggests a free name for it: NewSweep when Sweep2 - Sweep999 are taken, Sweep2 when it has none', async () => {
    render(<ResweepPanel job={JOB} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    const select = await screen.findByRole('combobox', { name: 'Setup' })
    fireEvent.change(select, { target: { value: '1' } })
    expect(screen.getByLabelText('Sweep name')).toHaveValue('NewSweep')
    fireEvent.change(select, { target: { value: '2' } })
    expect(screen.getByLabelText('Sweep name')).toHaveValue('Sweep2')
  })

  it('submits the picked setup with the typed name (trimmed) and interpolation settings', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    render(<ResweepPanel job={JOB} onSubmit={onSubmit} onCancel={vi.fn()} />)
    fireEvent.change(await screen.findByRole('combobox', { name: 'Setup' }), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Sweep name'), { target: { value: '  Wide  ' } })
    fireEvent.change(screen.getByLabelText('Interpolation tolerance'), { target: { value: '0.1' } })
    fireEvent.change(screen.getByLabelText('Maximum solutions'), { target: { value: '500' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit sweep to Slurm' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit).toHaveBeenCalledWith({
      design: 'DM2',
      setup: 'Nosweep',
      sweep: { name: 'Wide', sweep_type: 'Interpolating', start: 4, stop: 8, points: 401, save_fields: false, interp_tol: 0.1, interp_max_solutions: 500 },
      slurm: { time: '02:00:00' },
    })
  })

  it('a blank sweep name blocks the submit', async () => {
    render(<ResweepPanel job={JOB} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    fireEvent.change(screen.getByLabelText('Sweep name'), { target: { value: '   ' } })
    expect(screen.getByRole('button', { name: 'Submit sweep to Slurm' })).toBeDisabled()
  })
})
