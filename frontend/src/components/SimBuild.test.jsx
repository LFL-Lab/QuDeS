// SimBuild is the "Build & results" tab: a purely presentational view of the
// current build job (status, log, per-design results) plus the last GDS
// export. Its only API use is "Show in the file manager" (api.sim.reveal).
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import SimBuild from './SimBuild.jsx'

vi.mock('../api/client.js', () => ({ api: { sim: { reveal: vi.fn(() => Promise.resolve(null)) } } }))

function renderBuild(props = {}) {
  return render(<SimBuild job={null} error={null} gdsResult={null} blockers={[]} onCancel={() => {}} {...props} />, {
    wrapper: MemoryRouter,
  })
}

const job = (over = {}) => ({
  id: 'j1',
  action: 'build',
  status: 'succeeded',
  elapsed_s: 12.3456,
  log: ['line 1', 'line 2'],
  paths: { aedt: 'D:\\p\\chip.aedt', gds: 'D:/p/chip.gds' },
  result: { ok: true, designs: {} },
  ...over,
})

describe('SimBuild: before any job', () => {
  beforeEach(() => vi.clearAllMocks())

  it('explains Build vs Build & run when there is no job and no GDS', () => {
    renderBuild()
    expect(screen.getByText(/writes the GDS and creates the chosen simulation's design/)).toBeInTheDocument()
  })

  it('lists the blockers that stop a build', () => {
    renderBuild({ blockers: ['Q3D has 2 problems', 'Model & GDS has 1 problem'] })
    expect(screen.getByText('Fix these before building: Q3D has 2 problems; Model & GDS has 1 problem.')).toBeInTheDocument()
  })

  it('shows an error message', () => {
    renderBuild({ error: 'AEDT not found' })
    expect(screen.getByText('AEDT not found')).toBeInTheDocument()
  })

  it('summarizes a GDS export and reveals the file on click', () => {
    renderBuild({ gdsResult: { path: 'D:\\out\\chip.gds', layers: { 1: 3, 14: 2 }, junctions: ['a'] } })
    expect(screen.getByText(/2 layer\(s\),/)).toBeInTheDocument()
    expect(screen.getByText(/1 junction\(s\)/)).toBeInTheDocument()
    // The intro hint is hidden once there is a GDS result.
    expect(screen.queryByText(/writes the GDS and creates/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /chip\.gds/ }))
    expect(api.sim.reveal).toHaveBeenCalledWith('D:\\out\\chip.gds')
  })
})

describe('SimBuild: job header and log', () => {
  beforeEach(() => vi.clearAllMocks())

  it('a running job shows Running, a cancel button and an open log', () => {
    const onCancel = vi.fn()
    renderBuild({ job: job({ status: 'running', action: 'build_run', result: null }), onCancel })
    expect(screen.getByText('Running')).toBeInTheDocument()
    expect(screen.getByText(/Build & run · 12.35 s/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Cancel/ }))
    expect(onCancel).toHaveBeenCalled()
    expect(screen.getByText('Log (2 lines)').closest('details')).toHaveAttribute('open')
    // No "Run on HPC" while it is still running.
    expect(screen.queryByRole('link', { name: /Run on HPC/ })).toBeNull()
  })

  it('maps each status to its text', () => {
    const cases = { succeeded: 'Finished', failed: 'Failed', cancelled: 'Canceled', lost: 'No longer tracked', weird: 'weird' }
    for (const [status, text] of Object.entries(cases)) {
      const { unmount } = renderBuild({ job: job({ status }) })
      expect(screen.getByText(text)).toBeInTheDocument()
      unmount()
    }
  })

  it('a finished job: no cancel, log closed, reveal buttons and a Run-on-HPC link', () => {
    renderBuild({ job: job() })
    expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull()
    expect(screen.getByText('Log (2 lines)').closest('details')).not.toHaveAttribute('open')
    expect(screen.getByText(/line 1\s+line 2/)).toBeInTheDocument()
    // Reveal buttons show the file name of Windows and POSIX paths.
    fireEvent.click(screen.getByRole('button', { name: 'chip.aedt' }))
    expect(api.sim.reveal).toHaveBeenCalledWith('D:\\p\\chip.aedt')
    expect(screen.getByRole('button', { name: 'chip.gds' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Run on HPC/ })).toHaveAttribute('href', '/hpc?aedt=D%3A%5Cp%5Cchip.aedt')
  })

  it('an unknown elapsed time shows a dash', () => {
    renderBuild({ job: job({ elapsed_s: undefined }) })
    expect(screen.getByText(/Build · — s/)).toBeInTheDocument()
  })

  it('a failed result shows its error and opens the log', () => {
    renderBuild({ job: job({ status: 'failed', result: { ok: false, error: 'Boom' } }) })
    expect(screen.getByText('Boom')).toBeInTheDocument()
    expect(screen.getByText('Log (2 lines)').closest('details')).toHaveAttribute('open')
  })

  it('lists warnings', () => {
    renderBuild({ job: job({ result: { ok: true, warnings: ['w1', 'w2'] } }) })
    expect(screen.getByText('w1')).toBeInTheDocument()
    expect(screen.getByText('w2')).toBeInTheDocument()
  })

  it('a reveal failure is swallowed', async () => {
    api.sim.reveal.mockRejectedValueOnce(new Error('500 nope'))
    renderBuild({ job: job() })
    fireEvent.click(screen.getByRole('button', { name: 'chip.aedt' }))
    await Promise.resolve() // nothing thrown, nothing shown
    expect(screen.queryByText(/nope/)).toBeNull()
  })
})

describe('SimBuild: per-design results', () => {
  const withDesign = (kind, r) => renderBuild({ job: job({ result: { ok: true, designs: { [kind]: r } } }) })

  it('a failed design shows its name, simulation type and error', () => {
    withDesign('maxwell', { ok: false, design_name: 'Maxwell3D', error: 'no excitations' })
    expect(screen.getByText('Maxwell3D')).toBeInTheDocument()
    expect(screen.getByText('Maxwell 3D')).toBeInTheDocument()
    expect(screen.getByText('no excitations')).toBeInTheDocument()
  })

  it('eigenmode: a mode table and the pyEPR chi matrix', () => {
    withDesign('eigenmode', {
      ok: true,
      design_name: 'HFSS_Eigenmode',
      modes: [
        { mode: 1, freq_ghz: 5.123456789, q: 1234567 },
        { mode: 2, freq_ghz: 7.1, q: null },
      ],
      epr: { f_nd_mhz: [5100.5, 7050.25], chi_nd_mhz: [[-200.1, -1.5], [-1.5, -0.00012]] },
    })
    expect(screen.getByText('HFSS Eigenmode')).toBeInTheDocument()
    // 6 significant digits for frequencies; big Q in exponent form; null -> dash.
    expect(screen.getByText('5.12346')).toBeInTheDocument()
    expect(screen.getByText('1.235e+6')).toBeInTheDocument()
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
    expect(screen.getByText('Dressed frequencies (MHz): 5100.5, 7050.25')).toBeInTheDocument()
    expect(screen.getAllByText('mode 1')).toHaveLength(2) // row and column header of chi
    expect(screen.getByText('-1.200e-4')).toBeInTheDocument() // tiny values -> exponent
  })

  it('Q3D: capacitance matrix, file reveal, nets and convergence', () => {
    withDesign('q3d', {
      ok: true,
      design_name: 'Q3D',
      capacitance: { unit: 'fF', nets: ['a', 'b'], matrix: [[100, -2], [-2, 80]], file: 'D:/r/cap.txt' },
      nets: { ground: ['gnd'], signals: [{ net: 'a' }, { net: 'b' }] },
      convergence: {
        all_converged: false,
        checkable: true,
        n_converged: 0,
        n_total: 1,
        target_percent: 0.05,
        window: 2,
        passes: 50,
        max_passes: 50,
        hit_max_passes: true,
        unit: 'fF',
        elements: [{ nets: ['a', 'b'], value: -2, delta_percent: 0.3, converged: false }],
      },
    })
    expect(screen.getByText('Capacitance matrix (fF)')).toBeInTheDocument()
    const matrix = screen.getByText('Capacitance matrix (fF)').parentElement
    expect(within(matrix).getByText('100')).toHaveClass('diag')
    expect(screen.getByRole('button', { name: 'cap.txt' })).toBeInTheDocument()
    expect(screen.getByText('Nets: ground = gnd; signals: a, b')).toBeInTheDocument()
    // Convergence block: not converged, max passes hit, details open.
    expect(screen.getByText(/Matrix convergence: 0 \/ 1 within 0.05%/)).toBeInTheDocument()
    expect(screen.getByText(/last 2 pass steps; 50 of max 50 passes run - hit the maximum/)).toBeInTheDocument()
    expect(screen.getByText('1 not converged (worst first)').closest('details')).toHaveAttribute('open')
    expect(screen.getByText('C(a, b)')).toBeInTheDocument()
    expect(screen.getByText('✗')).toBeInTheDocument()
  })

  it('Q3D: the charge on each net when source voltages were set', () => {
    withDesign('q3d', {
      ok: true,
      design_name: 'Q3D',
      charges: { unit: 'fC', voltages: { a: 1, b: 0 }, values: { a: 100, b: -2 } },
    })
    const block = screen.getByText('Net charges Q = C·V (fC)').parentElement
    expect(within(block).getByText('a').closest('tr')).toHaveTextContent('1100')
    expect(within(block).getByText('b').closest('tr')).toHaveTextContent('0-2')
  })

  it('convergence that is fine, or not checkable yet', () => {
    const conv = { all_converged: true, checkable: false, window: 1, passes: 1, max_passes: 50, unit: 'fF',
      elements: [{ nets: ['a', 'b'], value: 1, delta_percent: 0, converged: true }] }
    withDesign('q3d', { ok: true, design_name: 'Q3D', convergence: conv, nets: { ground: ['g'], signals: [] } })
    expect(screen.getByText(/needs ≥ 2 passes/)).toBeInTheDocument()
    expect(screen.getByText(/last 1 pass step;/)).toBeInTheDocument()
    expect(screen.getByText('All elements (worst first)').closest('details')).not.toHaveAttribute('open')
    expect(screen.getByText('Nets: ground = g')).toBeInTheDocument() // no signals part
  })

  it('a capacitance export without a matrix is just a reveal button', () => {
    withDesign('q3d', { ok: true, design_name: 'Q3D', capacitance: { file: 'D:/r/cap.csv' } })
    expect(screen.getByRole('button', { name: 'Capacitance export' })).toBeInTheDocument()
  })

  it('driven modal: ports, junctions, excitations and every Touchstone file', () => {
    withDesign('drivenmodal', {
      ok: true,
      design_name: 'HFSS_DrivenModal',
      ports: ['P1', 'P2'],
      junctions: [{ sheet: 'jj_J', lj_var: 'Lj_J' }],
      excitations: ['E1'],
      touchstones: ['D:/r/Sweep1.s2p', 'D:/r/Sweep2.s2p'],
    })
    expect(screen.getByText('Ports: P1, P2')).toBeInTheDocument()
    expect(screen.getByText('Junctions: jj_J (Lj_J)')).toBeInTheDocument()
    expect(screen.getByText('Excitations: E1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sweep1.s2p' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sweep2.s2p' })).toBeInTheDocument()
  })

  it('several setups: each with its own results - its sweeps (or none) and its Touchstone files', () => {
    const { container } = withDesign('drivenmodal', {
      ok: true,
      design_name: 'DM',
      ports: ['P1'],
      touchstones: ['D:/r/DM_Wide.s1p', 'D:/r/DM_Fine_Low.s1p'],
      setups: [
        { setup: 'Setup1', sweeps: ['Wide'], touchstones: ['D:/r/DM_Wide.s1p'] },
        { setup: 'Coarse', sweeps: [], touchstones: [] },
        { setup: 'Fine', sweeps: ['Low'], touchstones: ['D:/r/DM_Fine_Low.s1p'] },
      ],
    })
    const blocks = [...container.querySelectorAll('.sim-setup-result')]
    expect(blocks.map((b) => b.querySelector('h5').textContent)).toEqual([
      'Setup Setup1 · sweeps: Wide', 'Setup Coarse · no sweep', 'Setup Fine · sweeps: Low'])
    expect(within(blocks[2]).getByRole('button', { name: 'DM_Fine_Low.s1p' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /\.s1p$/ })).toHaveLength(2) // each once, under its setup
    expect(screen.getByText('Ports: P1')).toBeInTheDocument()
  })

  it('several Q3D setups: a capacitance matrix per setup', () => {
    const cap = (file) => ({ unit: 'fF', file, nets: ['ground', 'Q1'], matrix: [[1, -0.5], [-0.5, 2]] })
    withDesign('q3d', { ok: true, design_name: 'Q3D', capacitance: cap('D:/r/Q3D_capacitance.txt'),
      setups: [{ setup: 'Setup1', capacitance: cap('D:/r/Q3D_capacitance.txt') }, { setup: 'Tight', capacitance: cap('D:/r/Q3D_Tight_capacitance.txt') }] })
    expect(screen.getAllByText('Capacitance matrix (fF)')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Q3D_Tight_capacitance.txt' })).toBeInTheDocument()
  })

  it('a ports-only setup says its results are the port solutions in AEDT, with no Touchstone', () => {
    withDesign('driventerminal', { ok: true, design_name: 'DT', ports_only: true, sweeps: [] })
    expect(screen.getByText(/Ports only: the port solutions \(Zo, gamma\) are in AEDT/)).toBeInTheDocument()
  })

  it('a result with a single touchstone shows it', () => {
    withDesign('drivenmodal', { ok: true, design_name: 'DM', touchstone: 'D:/r/old.s2p' })
    expect(screen.getByRole('button', { name: 'old.s2p' })).toBeInTheDocument()
  })
})
