import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import JunctionAdmittancePage from './JunctionAdmittancePage.jsx'

// The Modules page's Black-box quantization subtab (pages/JunctionAdmittancePage.jsx, /api/modules/admittance): a
// Touchstone file - typed, or picked from a results folder - is read for its ports (a port named like a junction starts as one), each port gets a role and values,
// the analysis is asked with them, and its modes, cross-Kerr matrix and Purcell T1 curves are shown; the file and the
// roles are remembered.

const seen = vi.hoisted(() => ({ chart: null }))
vi.mock('../components/LineChart.jsx', () => ({
  default: (props) => {
    seen.chart = props
    return <div data-testid="chart" />
  },
}))

const PATH = 'D:\\sims\\readout.s2p'
const INFO = {
  path: PATH, name: 'readout', nports: 2, points: 2001, f_start_ghz: 4, f_stop_ghz: 9,
  ports: [{ index: 1, name: 'JJ_Q1', z0: [50, 0] }, { index: 2, name: 'Feed', z0: [50, 0] }],
}
const RESULT = {
  junctions: [{ name: 'J1 (port 1)', port: 1, lj_nh: 12 }],
  modes: [
    { f_ghz: 4.981653, kind: 'qubit', junction: 'J1 (port 1)', kappa_mhz: 0.00121, q: 4.13e6, t1_us: 132, participation: [0.9987], f_dressed_ghz: 4.74218, alpha_mhz: -256.16, alpha1_mhz: -227.1 },
    { f_ghz: 7.136882, kind: 'resonator', junction: null, kappa_mhz: 3.854, q: 1852, t1_us: 0.0413, participation: [0.0013], f_dressed_ghz: 7.13648, alpha_mhz: -0.0004 },
  ],
  chi_mhz: [[-256.16, -0.7065], [-0.7065, -0.0004]],
  chi1_mhz: [[-227.1, -0.86], [-0.86, -0.0008]],
  curves: [{ junction: 'J1 (port 1)', freq_ghz: [4, 5, 6], t1_us: [300, 132, 20], c_sigma_ff: 85.2 }],
  warnings: [],
}

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(api.modules, 'touchstone').mockResolvedValue(INFO)
  vi.spyOn(api.modules, 'analyzeAdmittance').mockResolvedValue(RESULT)
  vi.spyOn(api.modules, 'sourcesDefault').mockResolvedValue({ folder: null })
  vi.spyOn(api.modules, 'sources').mockResolvedValue({ folder: 'D:\\sims', items: [] })
})

afterEach(() => vi.restoreAllMocks())

async function loadFile() {
  const view = render(<JunctionAdmittancePage />)
  fireEvent.change(screen.getByLabelText('Touchstone file'), { target: { value: PATH } })
  fireEvent.click(screen.getByRole('button', { name: 'Load' }))
  await screen.findByText(/readout: 2 ports, 2001 points/)
  return view
}

describe('JunctionAdmittancePage', () => {
  it('reads the file\'s ports and guesses their roles from the names', async () => {
    await loadFile()
    expect(api.modules.touchstone).toHaveBeenCalledWith(PATH)
    expect(screen.getByLabelText('Role of JJ_Q1')).toHaveValue('junction')
    expect(screen.getByLabelText('Role of Feed')).toHaveValue('load')
    expect(screen.getByLabelText('Lj of JJ_Q1 (nH)')).toHaveValue(10)
    expect(screen.getByLabelText('Load resistance of Feed')).toHaveValue(50)
  })

  it('cleared Fock cutoffs fall back to the cutoffs the boxes start with', async () => {
    await loadFile()
    fireEvent.change(screen.getByLabelText('Fock cutoff, nonlinear modes'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Fock cutoff, linear modes'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
    await waitFor(() => expect(api.modules.analyzeAdmittance).toHaveBeenCalled())
    expect(api.modules.analyzeAdmittance.mock.calls[0][0].fock).toEqual({ nonlinear: 15, linear: 5 })
  })

  it('analyzes with the roles, range and Fock cutoffs and shows the modes, χ and the T1 curve', async () => {
    await loadFile()
    fireEvent.change(screen.getByLabelText('Lj of JJ_Q1 (nH)'), { target: { value: '12' } })
    fireEvent.change(screen.getByLabelText('To (GHz)'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
    await waitFor(() => expect(api.modules.analyzeAdmittance).toHaveBeenCalled())
    const body = api.modules.analyzeAdmittance.mock.calls[0][0]
    expect(body.path).toBe(PATH)
    expect(body.ports).toEqual([{ role: 'junction', lj_nh: '12', cj_ff: '' }, { role: 'load', z_re: '50', z_im: '' }])
    expect(body.f_min_ghz).toBeNull()
    expect(body.f_max_ghz).toBe(8)
    expect(body.fock).toEqual({ nonlinear: 15, linear: 5 })

    const modes = await screen.findByRole('table', { name: 'Modes' })
    expect(within(modes).getByText('1: J1 4.9817 GHz')).toBeInTheDocument()
    expect(within(modes).getByText('-256.2')).toBeInTheDocument()
    expect(within(modes).getByText('3.854')).toBeInTheDocument()
    const chi = screen.getByRole('table', { name: /Cross-Kerr/ })
    expect(within(chi).getAllByText('-0.7065')).toHaveLength(2)
    expect(seen.chart.series[0]).toMatchObject({ x: [4, 5, 6], y: [300, 132, 20] })
    expect(seen.chart.vlines.map((l) => l.label)).toEqual(['1', '2'])
  })

  it('a port switched to a junction starts with an Lj', async () => {
    await loadFile()
    fireEvent.change(screen.getByLabelText('Role of Feed'), { target: { value: 'junction' } })
    expect(screen.getByLabelText('Lj of Feed (nH)')).toHaveValue(10)
  })

  it('remembers the file and its roles, and reads it again on the next visit', async () => {
    const first = await loadFile()
    fireEvent.change(screen.getByLabelText('Role of Feed'), { target: { value: 'open' } })
    const saved = JSON.parse(localStorage.getItem('qudes.junctionAdmittance.v1'))
    expect(saved.path).toBe(PATH)
    expect(saved.roles[PATH][1].role).toBe('open')
    first.unmount()
    api.modules.touchstone.mockClear()
    render(<JunctionAdmittancePage />)
    await waitFor(() => expect(api.modules.touchstone).toHaveBeenCalledWith(PATH))
    await screen.findByText(/readout: 2 ports, 2001 points/)
    expect(screen.getByLabelText('Role of Feed')).toHaveValue('open')
  })

  it('shows a failed read', async () => {
    api.modules.touchstone.mockRejectedValue(new Error('400 File not found: x.s2p'))
    render(<JunctionAdmittancePage />)
    fireEvent.change(screen.getByLabelText('Touchstone file'), { target: { value: 'x.s2p' } })
    fireEvent.click(screen.getByRole('button', { name: 'Load' }))
    expect(await screen.findByText('File not found: x.s2p')).toBeInTheDocument()
  })

  it('takes a Palace driven run from the results folder: its port names, and the junction port with its Lj and Cj', async () => {
    localStorage.setItem('qudes.modules.sourceFolder', 'D:\\sims')
    const run = 'D:\\sims\\drv\\chip.s2p'
    api.modules.sources.mockResolvedValue({
      folder: 'D:\\sims',
      items: [{ kind: 'driven', engine: 'palace', path: run, label: 'chip (drv)', mtime: 0,
        ports: [{ name: 'P1', kind: 'lumped' }, { name: 'jj_Q', kind: 'junction', lj: '12nH', cj: '2fF' }] }],
    })
    api.modules.touchstone.mockResolvedValue({ ...INFO, path: run, name: 'chip', ports: [{ index: 1, name: 'port1', z0: [50, 0] }, { index: 2, name: 'port2', z0: [50, 0] }] })
    render(<JunctionAdmittancePage />)
    fireEvent.click(await screen.findByRole('option', { name: /chip \(drv\)/ }))
    await screen.findByText(/chip: 2 ports/)
    expect(api.modules.sources).toHaveBeenCalledWith('D:\\sims', 'driven')
    expect(screen.getByLabelText('Role of P1')).toHaveValue('load')
    expect(screen.getByLabelText('Role of jj_Q')).toHaveValue('junction')
    expect(screen.getByLabelText('Lj of jj_Q (nH)')).toHaveValue(12)
    expect(screen.getByLabelText('Cj of jj_Q (fF)')).toHaveValue(2)
  })
})
