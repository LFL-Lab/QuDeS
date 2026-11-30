import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import SurfaceLossPage from './SurfaceLossPage.jsx'

// The Modules page's Surface loss subtab (pages/SurfaceLossPage.jsx, /api/modules/surface-loss): the analytic model is
// asked again (blanks dropped) as the inputs change, its participations and Qs fill the table beside a Palace run's, the
// Palace run is started with the same inputs and polled, its AMR passes listed; the inputs are remembered.

const seen = vi.hoisted(() => ({ chart: null }))
vi.mock('../components/LineChart.jsx', () => ({
  default: (props) => {
    seen.chart = props
    return <div data-testid="chart" />
  },
}))

const row = (name, p, q) => ({ name, p, q, thickness_nm: 3, eps_r: 10, tan_delta: 2e-3 })
const ANALYTIC = {
  interfaces: [row('ma', 8.7e-6, 5.7e7), row('ms', 1.15e-3, 4.4e5), row('sa', 8.7e-4, 5.7e5), row('substrate', 0.92, 1.1e7)],
  q_total: 2.4e5, t1_us: 7.6, edge_cutoff_um: 0.003, c_F_per_m: 1.7e-10,
  scan: [{ width_um: 5, q_total: 1e5, q_ma: 1e7, q_ms: 2e5, q_sa: 3e5 }, { width_um: 10, q_total: 2.4e5, q_ma: 5e7, q_ms: 4e5, q_sa: 6e5 }],
}
const PALACE = {
  interfaces: [row('ma', 2.2e-5, 2.3e7), row('ms', 1.42e-3, 3.8e5), row('sa', 1.2e-3, 4.2e5), row('substrate', 0.914, 1.1e7)],
  q_total: 1.9e5, t1_us: 6.1, c_F_per_m: 1.65e-10, folder: 'D:\\app\\user_data\\surface_loss_runs\\x',
  settings: { corner_um: 0.003, mesh_min_um: 0.05, order: 2 },
  history: [{ iteration: 1, ma: 2e-5, ms: 1.2e-3, sa: 1.1e-3, substrate: 0.914 }, { iteration: 2, ma: 2.2e-5, ms: 1.42e-3, sa: 1.2e-3, substrate: 0.914 }],
}

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(api.modules, 'surfaceLoss').mockResolvedValue(ANALYTIC)
  vi.spyOn(api.modules, 'palaceAvailable').mockResolvedValue({ ok: true, detail: 'Palace v0.18.1' })
  vi.spyOn(api.modules, 'palaceStatus').mockResolvedValue({ state: 'idle' })
})

afterEach(() => vi.restoreAllMocks())

const cell = (label, col) => within(within(screen.getByRole('table', { name: 'Participation and Q' })).getAllByRole('row').find((r) => r.firstChild?.textContent === label)).getAllByRole('cell')[col]

describe('SurfaceLossPage', () => {
  it('sends one analytic request for several quick edits, and none for a change that leaves the request as it was', async () => {
    vi.useFakeTimers()
    try {
      render(<SurfaceLossPage />)
      const wait = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
      const edit = (value) => fireEvent.change(screen.getByLabelText('MS loss tangent'), { target: { value } })
      await wait(599)
      expect(api.modules.surfaceLoss).not.toHaveBeenCalled()
      await wait(1)
      expect(api.modules.surfaceLoss).toHaveBeenCalledTimes(1)
      edit('3e-4')
      await wait(300)
      edit('4e-4')
      await wait(300)
      edit('5e-4')
      await wait(599)
      expect(api.modules.surfaceLoss).toHaveBeenCalledTimes(1)
      await wait(1)
      expect(api.modules.surfaceLoss).toHaveBeenCalledTimes(2)
      expect(api.modules.surfaceLoss.mock.calls[1][0].layers.ms.tan_delta).toBe('5e-4')
      edit('6e-4')
      edit('5e-4')
      await wait(700)
      expect(api.modules.surfaceLoss).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks the analytic model with the default inputs and shows its participations and the size scan', async () => {
    render(<SurfaceLossPage />)
    await waitFor(() => expect(api.modules.surfaceLoss).toHaveBeenCalled())
    const body = api.modules.surfaceLoss.mock.calls[0][0]
    expect(body).toMatchObject({ kind: 'cpw', width_um: '10', gap_um: '6', eps_s: '11.45' })
    expect(body).not.toHaveProperty('edge_cutoff_um') // blank: the backend's default
    expect(body.layers.ms).toEqual({ thickness_nm: '3', eps_r: '10', tan_delta: '2e-3' })
    expect(await screen.findByText('1.15e-3')).toBeInTheDocument()
    expect(screen.getByText('2.40e+5')).toBeInTheDocument()
    expect(seen.chart.series.map((s) => s.label)).toEqual(['Total', 'MA', 'MS', 'SA'])
    expect(seen.chart.logX && seen.chart.logY).toBe(true)
  })

  it('asks again when an input changes and remembers it', async () => {
    render(<SurfaceLossPage />)
    await waitFor(() => expect(api.modules.surfaceLoss).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByLabelText('Two pads'))
    fireEvent.change(screen.getByLabelText('MS loss tangent'), { target: { value: '5e-4' } })
    await waitFor(() => expect(api.modules.surfaceLoss.mock.calls.at(-1)[0]).toMatchObject({ kind: 'pads', layers: { ms: { tan_delta: '5e-4' } } }))
    expect(JSON.parse(localStorage.getItem('qudes.surfaceLoss.v1')).layers.ms.tan_delta).toBe('5e-4')
    expect(screen.queryByLabelText('Ground width (µm)')).not.toBeInTheDocument() // pads have no ground
  })

  it('runs Palace with the same inputs, polls it and puts its numbers beside the analytic ones', async () => {
    vi.spyOn(api.modules, 'palaceStart').mockResolvedValue({ state: 'running', stage: 'Meshing the cross-section' })
    render(<SurfaceLossPage />)
    await screen.findByText('1.15e-3')
    api.modules.palaceStatus.mockResolvedValue({ state: 'done', result: PALACE, request: null })
    fireEvent.change(screen.getByLabelText('Metal thickness (µm)'), { target: { value: '0.3' } })
    fireEvent.click(screen.getByRole('button', { name: /Run Palace/ }))
    expect(api.modules.palaceStart.mock.calls[0][0]).toMatchObject({ metal_um: '0.3', width_um: '10' })
    expect(await screen.findByText('Meshing the cross-section')).toBeInTheDocument()
    expect(await screen.findByText('1.42e-3', {}, { timeout: 3000 })).toBeInTheDocument()
    expect(screen.getByText('1.90e+5')).toBeInTheDocument()
    expect(screen.getByText(/the inputs have changed since this run/)).toBeInTheDocument()
    expect(screen.getByRole('table', { name: 'Adaptive mesh iterations' })).toBeInTheDocument()
    expect(cell('MS', 4).textContent).toBe('1.23') // Palace over analytic
  })

  it('a failed status read (a backend restart) is tried again instead of leaving the run going forever', async () => {
    vi.spyOn(api.modules, 'palaceStart').mockResolvedValue({ state: 'running', stage: 'Meshing the cross-section' })
    render(<SurfaceLossPage />)
    await screen.findByText('1.15e-3')
    api.modules.palaceStatus.mockRejectedValueOnce(new Error('502 Bad Gateway')).mockResolvedValue({ state: 'done', result: PALACE, request: null })
    fireEvent.click(screen.getByRole('button', { name: /Run Palace/ }))
    expect(await screen.findByText(/Bad Gateway/, {}, { timeout: 3000 })).toBeInTheDocument()
    expect(await screen.findByText('1.42e-3', {}, { timeout: 6000 })).toBeInTheDocument() // the next try (2 s later) got it
    expect(screen.queryByText(/Bad Gateway/)).toBeNull()
  })

  it('says when Palace cannot run here', async () => {
    api.modules.palaceAvailable.mockResolvedValue({ ok: false, detail: 'wsl.exe not found' })
    render(<SurfaceLossPage />)
    expect(await screen.findByText(/Palace cannot run here: wsl.exe not found/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Run Palace/ })).toBeDisabled()
  })

  it('shows the analytic model\'s error', async () => {
    api.modules.surfaceLoss.mockRejectedValue(new Error('400 the edge cutoff (4 um) must be smaller'))
    render(<SurfaceLossPage />)
    expect(await screen.findByText('the edge cutoff (4 um) must be smaller')).toBeInTheDocument()
  })
})
