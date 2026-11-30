import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ResweepPanel from './ResweepPanel.jsx'
import { api } from '../api/client.js'

// ResweepPanel: "solve a different frequency sweep on the cluster" for a finished job. It lists the driven
// setups of the local .aedt (existing sweeps shown, a free sweep name suggested), takes the new sweep and a time
// limit, and hands {design, setup, sweep, slurm} to onSubmit; nothing is uploaded (backend: services/resweep.py).
const JOB = { id: 'j1', local_aedt: 'D:\\chips\\chipA.aedt', remote_dir: '/scratch/alice/chipA_1',
  opts: { partition: 'main', cpus: 16, mem: '64G', time: '03:00:00' } }
const INFO = { designs: [
  { name: 'HFSS_DrivenModal', type: 'HFSS', setups: [
    { name: 'Setup1', type: 'HfssDriven', enabled: true, sweeps: ['Sweep1', 'Sweep2'] },
    { name: 'Eig', type: 'HfssEigen', enabled: true, sweeps: [] },
  ] },
  { name: 'Q3D', type: 'Q3D', setups: [{ name: 'Q', type: 'Q3DSetup', enabled: true, sweeps: [] }] },
], targets: [] }

// What a job log reports: meshing/adapting 150 GB per process, the sweep 52.5 GB, biggest solve 170 GB.
const MEM = { adaptive_gb: 150, sweep_gb: 52.5, peak_solve_gb: 170, node_gb: 256 }

let setups
let memory
beforeEach(() => {
  setups = vi.spyOn(api.hpc, 'aedtSetups').mockResolvedValue(INFO)
  memory = vi.spyOn(api.hpc, 'memory').mockResolvedValue(MEM)
})
afterEach(() => vi.restoreAllMocks())

const field = (name) => screen.getByLabelText(name)

describe('ResweepPanel', () => {
  it('says nothing is uploaded and lists only the driven setups, with their sweeps and a free sweep name', async () => {
    render(<ResweepPanel job={JOB} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByTestId('resweep-panel')).toHaveTextContent('nothing is uploaded')
    expect(screen.getByTestId('resweep-panel')).toHaveTextContent('.aedt.pre_sweep')
    const select = await screen.findByRole('combobox', { name: 'Setup' })
    expect(setups).toHaveBeenCalledWith('D:\\chips\\chipA.aedt')
    expect([...select.options].map((o) => o.textContent)).toEqual(['HFSS_DrivenModal / Setup1 (sweeps: Sweep1, Sweep2)'])
    expect(field('Sweep name')).toHaveValue('Sweep3') // Sweep2 exists already
    expect(field('Sweep time limit')).toHaveValue('03:00:00') // the first job's limit
    expect(screen.getByTestId('resweep-panel')).toHaveTextContent('Same partition and account as the first job (main)')
    expect(field('Memory per node')).toHaveValue('64G') // the first job's memory, editable
    // The first job's layout is kept (not split for you: every task needs its own memory): 1 task x 16 CPUs.
    expect(field('Tasks')).toHaveValue(1)
    expect(field('CPUs per task')).toHaveValue(16)
    expect(screen.getByTestId('resweep-parallel')).toHaveTextContent('1 task × 16 CPUs = 16 cores')
    expect(screen.getByTestId('resweep-parallel')).toHaveTextContent('Interpolating sweep picks its points in rounds')
  })

  it('submits the design, setup, sweep and time limit; Interpolating adds the tolerance and maximum solutions', async () => {
    const onSubmit = vi.fn().mockResolvedValue({})
    render(<ResweepPanel job={JOB} onSubmit={onSubmit} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    fireEvent.change(field('Sweep start'), { target: { value: '3' } })
    fireEvent.change(field('Sweep stop'), { target: { value: '9.5' } })
    fireEvent.change(field('Sweep points'), { target: { value: '601' } })
    fireEvent.change(field('Interpolation tolerance'), { target: { value: '0.05' } })
    fireEvent.change(field('Sweep time limit'), { target: { value: '01:30:00' } })
    fireEvent.click(screen.getByRole('button', { name: /Submit sweep to Slurm/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith({
      design: 'HFSS_DrivenModal', setup: 'Setup1', slurm: { time: '01:30:00' }, // layout unchanged: nothing sent for it
      sweep: { name: 'Sweep3', sweep_type: 'Interpolating', start: 3, stop: 9.5, points: 601, save_fields: false,
        interp_tol: 0.05, interp_max_solutions: 250 },
    })
  })

  it('tasks x CPUs are editable and the hint says what runs at once for the sweep type', async () => {
    const onSubmit = vi.fn().mockResolvedValue({})
    render(<ResweepPanel job={{ ...JOB, opts: { ...JOB.opts, cpus: 64, mem: '512G' } }} onSubmit={onSubmit} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    expect(field('Tasks')).toHaveValue(1) // kept as the first job had it, not split for you
    fireEvent.change(field('Sweep type'), { target: { value: 'Discrete' } })
    expect(screen.getByTestId('resweep-parallel')).toHaveTextContent('1 task × 64 CPUs = 64 cores')
    expect(screen.getByTestId('resweep-parallel')).toHaveTextContent('Every frequency point is independent')
    fireEvent.change(field('Sweep type'), { target: { value: 'Fast' } })
    expect(screen.getByTestId('resweep-parallel')).toHaveTextContent('not split over tasks by frequency')
    fireEvent.change(field('Tasks'), { target: { value: '2' } })
    fireEvent.change(field('CPUs per task'), { target: { value: '32' } })
    expect(screen.getByTestId('resweep-parallel')).toHaveTextContent('2 tasks × 32 CPUs = 64 cores')
    fireEvent.click(screen.getByRole('button', { name: /Submit sweep to Slurm/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0].slurm).toEqual({ time: '03:00:00', ntasks: '2', cpus: '32', ntasks_per_node: '' })
  })

  it("shows what the first job's log says it used, and why a new sweep needs the meshing figure per task", async () => {
    render(<ResweepPanel job={JOB} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    const note = await screen.findByTestId('resweep-memory')
    expect(memory).toHaveBeenCalledWith('j1')
    expect(note).toHaveTextContent('150 GB while meshing and adapting, 52.5 GB during the frequency sweep')
    expect(note).toHaveTextContent('biggest single solve peaked at 170 GB')
    expect(note).toHaveTextContent('first rebuilds the mesh and matrices')
    expect(note).toHaveTextContent('the node had 256 GB')
  })

  it('refuses nothing but warns when the tasks per node would not fit the memory the job asks for', async () => {
    render(<ResweepPanel job={{ ...JOB, opts: { ...JOB.opts, cpus: 64, mem: '256G' } }} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    await screen.findByTestId('resweep-memory')
    expect(screen.queryByTestId('resweep-memory-problem')).toBeNull() // 1 task x 150 GB fits 256G
    fireEvent.change(field('Tasks'), { target: { value: '2' } })
    fireEvent.change(field('CPUs per task'), { target: { value: '32' } })
    expect(screen.getByTestId('resweep-memory-problem')).toHaveTextContent('2 tasks per node × 150 GB = 300 GB is more than the 256 GB per node')
    expect(screen.getByRole('button', { name: /Submit sweep to Slurm/ })).toBeEnabled() // advice, the user decides
  })

  it('has a memory field (the first job\'s --mem): sent only when changed, replacing a per-CPU request', async () => {
    const onSubmit = vi.fn().mockResolvedValue({})
    memory.mockResolvedValue({ adaptive_gb: null, sweep_gb: null, peak_solve_gb: null, node_gb: null })
    render(<ResweepPanel job={JOB} onSubmit={onSubmit} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    expect(field('Memory per node')).toHaveValue('64G')
    fireEvent.click(screen.getByRole('button', { name: /Submit sweep to Slurm/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0].slurm).toEqual({ time: '03:00:00' }) // the time limit alone: the other settings are unchanged
  })

  it('a typed memory replaces the first job\'s (and a per-CPU request)', async () => {
    const onSubmit = vi.fn().mockResolvedValue({})
    memory.mockResolvedValue({ adaptive_gb: null, sweep_gb: null, peak_solve_gb: null, node_gb: null })
    render(<ResweepPanel job={JOB} onSubmit={onSubmit} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    fireEvent.change(field('Memory per node'), { target: { value: '256G' } })
    fireEvent.click(screen.getByRole('button', { name: /Submit sweep to Slurm/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0].slurm).toEqual({ time: '03:00:00', mem: '256G', mem_per_cpu: '' })
  })

  it('a first job that asked for memory per CPU keeps it until a per-node value is typed', async () => {
    const onSubmit = vi.fn().mockResolvedValue({})
    memory.mockResolvedValue({ adaptive_gb: null, sweep_gb: null, peak_solve_gb: null, node_gb: null })
    render(<ResweepPanel job={{ ...JOB, opts: { partition: 'main', cpus: 16, mem_per_cpu: '4G', time: '03:00:00' } }} onSubmit={onSubmit} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    expect(field('Memory per node')).toHaveValue('')
    expect(field('Memory per node')).toHaveAttribute('placeholder', '4G per CPU (first job)')
    fireEvent.click(screen.getByRole('button', { name: /Submit sweep to Slurm/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0].slurm).toEqual({ time: '03:00:00' })
  })

  it('a bad or missing memory value is called out and blocks the submit', async () => {
    memory.mockResolvedValue({ adaptive_gb: null, sweep_gb: null, peak_solve_gb: null, node_gb: null })
    render(<ResweepPanel job={JOB} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    fireEvent.change(field('Memory per node'), { target: { value: 'lots' } })
    expect(screen.getByTestId('resweep-memory-format')).toHaveTextContent('Memory must look like 256G')
    expect(screen.getByRole('button', { name: /Submit sweep to Slurm/ })).toBeDisabled()
    fireEvent.change(field('Memory per node'), { target: { value: '' } }) // blank = keep the first job's
    expect(screen.queryByTestId('resweep-memory-format')).toBeNull()
    expect(field('Memory per node')).toHaveAttribute('placeholder', '64G (first job)')
    expect(screen.getByRole('button', { name: /Submit sweep to Slurm/ })).toBeEnabled()
    fireEvent.change(field('Memory per node'), { target: { value: '200G' } })
    expect(screen.queryByTestId('resweep-memory-format')).toBeNull()
    expect(screen.getByRole('button', { name: /Submit sweep to Slurm/ })).toBeEnabled()
  })

  it('the memory warning follows the memory typed here, not the first job\'s', async () => {
    render(<ResweepPanel job={{ ...JOB, opts: { ...JOB.opts, cpus: 64, mem: '64G' } }} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    await screen.findByTestId('resweep-memory')
    expect(screen.getByTestId('resweep-memory-problem')).toHaveTextContent('150 GB is more than the 64 GB per node') // 1 task x 150 GB > 64G
    fireEvent.change(field('Memory per node'), { target: { value: '256G' } })
    expect(screen.queryByTestId('resweep-memory-problem')).toBeNull()
  })

  it('shows no memory note when the log has no figures (or cannot be read)', async () => {
    memory.mockResolvedValue({ adaptive_gb: null, sweep_gb: null, peak_solve_gb: null, node_gb: null })
    render(<ResweepPanel job={JOB} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    expect(screen.queryByTestId('resweep-memory')).toBeNull()
    memory.mockRejectedValue(new Error('400 no log'))
    render(<ResweepPanel job={{ ...JOB, id: 'j2' }} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    await waitFor(() => expect(memory).toHaveBeenCalledWith('j2'))
    expect(screen.queryByTestId('resweep-memory')).toBeNull()
  })

  it("keeps the first job's tasks and CPUs (no override sent) when it already used several tasks", async () => {
    const onSubmit = vi.fn().mockResolvedValue({})
    render(<ResweepPanel job={{ ...JOB, opts: { ...JOB.opts, ntasks: 4, cpus: 8 } }} onSubmit={onSubmit} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    expect(field('Tasks')).toHaveValue(4)
    fireEvent.click(screen.getByRole('button', { name: /Submit sweep to Slurm/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0].slurm).toEqual({ time: '03:00:00' })
  })

  it('a discrete sweep offers Save fields instead of the interpolation settings', async () => {
    const onSubmit = vi.fn().mockResolvedValue({})
    render(<ResweepPanel job={JOB} onSubmit={onSubmit} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    fireEvent.change(field('Sweep type'), { target: { value: 'Discrete' } })
    expect(screen.queryByLabelText('Interpolation tolerance')).toBeNull()
    fireEvent.click(field('Save fields'))
    fireEvent.click(screen.getByRole('button', { name: /Submit sweep to Slurm/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0].sweep).toEqual({ name: 'Sweep3', sweep_type: 'Discrete', start: 4, stop: 8, points: 401, save_fields: true })
  })

  it('a failed submit shows the reason (without the status code) and the button is usable again', async () => {
    memory.mockResolvedValue({ adaptive_gb: null, sweep_gb: null, peak_solve_gb: null, node_gb: null }) // no memory alert
    const onSubmit = vi.fn().mockRejectedValue(new Error('400 Another job is still working in this folder on the cluster; wait for it to finish.'))
    render(<ResweepPanel job={JOB} onSubmit={onSubmit} onCancel={vi.fn()} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    fireEvent.click(screen.getByRole('button', { name: /Submit sweep to Slurm/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Another job is still working in this folder')
    expect(screen.getByRole('button', { name: /Submit sweep to Slurm/ })).toBeEnabled()
  })

  it('when the local project cannot be read the design and setup are typed', async () => {
    setups.mockRejectedValue(new Error('400 not found'))
    const onSubmit = vi.fn().mockResolvedValue({})
    render(<ResweepPanel job={JOB} onSubmit={onSubmit} onCancel={vi.fn()} />)
    expect(await screen.findByText(/Could not read the setups from the local project/)).toBeInTheDocument()
    const submit = screen.getByRole('button', { name: /Submit sweep to Slurm/ })
    expect(submit).toBeDisabled() // no design / setup yet
    fireEvent.change(field('Design'), { target: { value: 'D' } })
    fireEvent.change(field('Setup'), { target: { value: 'S1' } })
    expect(submit).toBeEnabled()
    fireEvent.click(submit)
    await waitFor(() => expect(onSubmit.mock.calls[0][0]).toMatchObject({ design: 'D', setup: 'S1' }))
  })

  it('Cancel closes without submitting', async () => {
    const onCancel = vi.fn()
    const onSubmit = vi.fn()
    render(<ResweepPanel job={JOB} onSubmit={onSubmit} onCancel={onCancel} />)
    await screen.findByRole('combobox', { name: 'Setup' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------- run an earlier new-sweep job again

// A timed-out new-sweep job: it added Sweep2 to the project on the cluster and ended TIMEOUT after 1 hour.
const TIMED_OUT = { ...JOB, id: 'sw1', state: 'TIMEOUT', elapsed: '01:00:12', opts: { partition: 'main', cpus: 64, mem: '150G', time: '01:00:00' },
  resweep: { of: 'j1', design: 'HFSS_DrivenModal', setup: 'Setup1', sweep: { name: 'Sweep2', sweep_type: 'Interpolating' } } }

describe('ResweepPanel in rerun mode (a new-sweep job that did not complete)', () => {
  it('asks only for the Slurm settings: no setup and no sweep fields, and says what happened', async () => {
    render(<ResweepPanel job={TIMED_OUT} rerun onSubmit={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByText('Run the sweep Sweep2 again')).toBeInTheDocument()
    const note = screen.getByTestId('rerun-note')
    expect(note).toHaveTextContent('This job ended TIMEOUT after 01:00:12')
    expect(note).toHaveTextContent('already has the sweep Sweep2 (HFSS_DrivenModal / Setup1), so nothing is added or uploaded')
    expect(note).toHaveTextContent('starts at twice the last one (01:00:00)')
    expect(setups).not.toHaveBeenCalled() // nothing to pick: the sweep is in the project
    expect(screen.queryByLabelText('Sweep name')).toBeNull()
    expect(screen.queryByLabelText('Sweep start')).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Setup' })).toBeNull()
    expect(field('Sweep time limit')).toHaveValue('02:00:00') // doubled after a timeout
    expect(field('Tasks')).toHaveValue(1)
    expect(field('CPUs per task')).toHaveValue(64)
    expect(field('Memory per node')).toHaveValue('150G')
    expect(memory).toHaveBeenCalledWith('j1') // the memory the FIRST job (which rebuilt the mesh) used
    expect(screen.getByRole('button', { name: /Run again on Slurm/ })).toBeEnabled()
  })

  it('sends only the Slurm settings that changed: time, cores and memory', async () => {
    const onSubmit = vi.fn().mockResolvedValue({})
    render(<ResweepPanel job={TIMED_OUT} rerun onSubmit={onSubmit} onCancel={vi.fn()} />)
    fireEvent.change(field('Sweep time limit'), { target: { value: '06:00:00' } })
    fireEvent.change(field('CPUs per task'), { target: { value: '32' } })
    fireEvent.change(field('Memory per node'), { target: { value: '240G' } })
    fireEvent.click(screen.getByRole('button', { name: /Run again on Slurm/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith({ slurm: { time: '06:00:00', cpus: '32', ntasks: '1', ntasks_per_node: '', mem: '240G', mem_per_cpu: '' } })
  })

  it('an out-of-memory job says so; the time limit is not doubled for it', async () => {
    render(<ResweepPanel job={{ ...TIMED_OUT, state: 'OUT_OF_MEMORY' }} rerun onSubmit={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByTestId('rerun-note')).toHaveTextContent('It ran out of memory: raise the memory per node')
    expect(field('Sweep time limit')).toHaveValue('01:00:00')
  })

  it('a failed run again shows the reason and can be tried again; a bad memory blocks it', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error('400 The project on the cluster does not have the sweep Sweep2'))
    memory.mockResolvedValue({ adaptive_gb: null, sweep_gb: null, peak_solve_gb: null, node_gb: null })
    render(<ResweepPanel job={TIMED_OUT} rerun onSubmit={onSubmit} onCancel={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /Run again on Slurm/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('does not have the sweep Sweep2')
    expect(screen.getByRole('button', { name: /Run again on Slurm/ })).toBeEnabled()
    fireEvent.change(field('Memory per node'), { target: { value: 'lots' } })
    expect(screen.getByRole('button', { name: /Run again on Slurm/ })).toBeDisabled()
  })
})
