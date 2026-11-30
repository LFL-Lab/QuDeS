import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { resetPlatformCaps } from '../hooks/usePlatformCaps.js'
import EprPage from './EprPage.jsx'

// The Modules page's EPR subtab (pages/EprPage.jsx, /api/modules/epr/*): an eigenmode run picked from the results
// folder shows its modes and signed participations, the ticked modes go to the analysis, and its modes and χ matrix are
// shown. An AEDT project lists its eigenmode setups; reading one starts the AEDT job, and its file opens when it is done.

const FOLDER = 'D:\\sims'
const RUN = 'D:\\sims\\eig'
const AEDT = 'D:\\sims\\chip.aedt'
const SRC = {
  path: RUN, engine: 'palace', label: 'eig (Palace eigenmode)', warnings: [], energy: null,
  modes: [{ f_ghz: 6.4562, q: 1e7 }, { f_ghz: 7.2, q: 2e4 }],
  junctions: [{ name: 'jj_J', lj_h: 12e-9, cj_f: 2e-15 }],
  p: [[0.9937], [0.004]], s: [[-1], [1]],
}
const RESULT = {
  modes: [
    { mode: 1, f_ghz: 6.4562, kind: 'qubit', junction: 'jj_J', q: 1e7, kappa_mhz: 0.0006, t1_us: 246, participation: [0.9937], sign: [-1], f_dressed_ghz: 6.05217, alpha_mhz: -447.2, alpha1_mhz: -377.8 },
    { mode: 2, f_ghz: 7.2, kind: 'resonator', junction: null, q: 2e4, kappa_mhz: 0.36, t1_us: 0.44, participation: [0.004], sign: [1], f_dressed_ghz: 7.19, alpha_mhz: -0.01, alpha1_mhz: -0.01 },
  ],
  chi_mhz: [[-447.2, -3.1], [-3.1, -0.01]], chi1_mhz: [[-377.8, -2.9], [-2.9, -0.01]],
  junctions: [{ name: 'jj_J', lj_nh: 12, ej_ghz: 13.62 }], hilbert_dim: 75, warnings: [],
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('qudes.modules.sourceFolder', FOLDER)
  vi.spyOn(api.modules, 'sourcesDefault').mockResolvedValue({ folder: null })
  vi.spyOn(api.modules, 'sources').mockResolvedValue({
    folder: FOLDER,
    items: [
      { kind: 'eigenmode', engine: 'palace', path: RUN, label: 'eig', mtime: 0 },
      { kind: 'aedt', engine: 'ansys', path: AEDT, label: 'chip (AEDT project: read the participations)', mtime: 0 },
    ],
  })
  vi.spyOn(api.modules, 'eprLoad').mockResolvedValue(SRC)
  vi.spyOn(api.modules, 'eprAnalyze').mockResolvedValue(RESULT)
  vi.spyOn(api.modules, 'eprAedtJob').mockResolvedValue(null)
})

afterEach(() => vi.restoreAllMocks())

describe('EprPage', () => {
  it('quantizes the ticked modes of a Palace eigenmode run', async () => {
    render(<EprPage />)
    fireEvent.click(await screen.findByRole('option', { name: /^Palace\s*eig/ }))
    const solved = await screen.findByRole('table', { name: 'Solved modes' })
    expect(within(solved).getByText('−0.994')).toBeInTheDocument() // the sign of p
    fireEvent.click(screen.getByLabelText('Use mode 2'))
    fireEvent.click(screen.getByRole('button', { name: /Analyze/ }))
    await screen.findByRole('table', { name: 'Modes' })
    expect(api.modules.eprAnalyze).toHaveBeenCalledWith({ path: RUN, modes: [0], renorm: true, fock: { nonlinear: 15, linear: 5 } })
    const modes = screen.getByRole('table', { name: 'Modes' })
    expect(within(modes).getByText('6.05217')).toBeInTheDocument()
    expect(within(modes).getByText('-447.2')).toHaveAttribute('title', 'first order -377.8')
    expect(within(screen.getByRole('table', { name: 'Cross-Kerr' })).getAllByText('-3.1')).toHaveLength(2)
  })

  it('reads the participations of an AEDT eigenmode setup and opens them when the job is done', async () => {
    vi.spyOn(api.modules, 'eprAedtSetups').mockResolvedValue({ path: AEDT, locked: false, setups: [{ design: 'HFSS_Eigen', setup: 'Setup1', saved: null }] })
    vi.spyOn(api.modules, 'eprAedtRun').mockResolvedValue({ id: 'j1', status: 'running', log: ['Starting AEDT'] })
    api.modules.eprAedtJob.mockResolvedValue({ id: 'j1', status: 'succeeded', log: ['Wrote it'], result: { ok: true, file: 'D:\\sims\\chip_results\\HFSS_Eigen_Setup1_epr.json' } })
    render(<EprPage />)
    fireEvent.click(await screen.findByRole('option', { name: /chip \(AEDT project/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Read participations' }))
    expect(api.modules.eprAedtRun).toHaveBeenCalledWith({ path: AEDT, design: 'HFSS_Eigen', setup: 'Setup1' })
    await waitFor(() => expect(api.modules.eprLoad).toHaveBeenCalledWith('D:\\sims\\chip_results\\HFSS_Eigen_Setup1_epr.json'), { timeout: 4000 })
  })

  it('on macOS (no AEDT) says so and does not offer to read from the project', async () => {
    resetPlatformCaps()
    vi.spyOn(api, 'platform').mockResolvedValue({ os: 'macos', aedt_supported: false, aedt_note: 'Ansys Electronics Desktop does not run on macOS.' })
    vi.spyOn(api.modules, 'eprAedtSetups').mockResolvedValue({ path: AEDT, locked: false, setups: [{ design: 'HFSS_Eigen', setup: 'Setup1', saved: null }] })
    vi.spyOn(api.modules, 'eprAedtRun').mockResolvedValue({ id: 'j1', status: 'running', log: [] })
    render(<EprPage />)
    fireEvent.click(await screen.findByRole('option', { name: /chip \(AEDT project/ }))
    const button = await screen.findByRole('button', { name: 'Read participations' })
    await waitFor(() => expect(button).toBeDisabled())
    expect(screen.getByTestId('aedt-unsupported')).toHaveTextContent('does not run on macOS')
    fireEvent.click(button)
    expect(api.modules.eprAedtRun).not.toHaveBeenCalled()
    resetPlatformCaps()
  })
})
