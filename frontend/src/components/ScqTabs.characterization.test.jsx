import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import ScqCoherence from './ScqCoherence.jsx'
import ScqHamiltonian from './ScqHamiltonian.jsx'
import ScqMatrix from './ScqMatrix.jsx'
import ScqSpectrum from './ScqSpectrum.jsx'
import ScqSweep from './ScqSweep.jsx'
import ScqTools from './ScqTools.jsx'
import ScqWave from './ScqWave.jsx'
import {
  ABOUT,
  CATALOG,
  COHERENCE,
  DESCRIBE,
  HAMILTONIAN_BLOCK,
  HAMILTONIAN_CIRCUIT,
  MATRIX_Q1,
  PAIR,
  SPECTRUM_Q1,
  SPECTRUM_SYSTEM,
  SWEEP_MAP,
  SWEEP_SPECTRUM,
  WAVE_1D,
  WAVE_2D,
} from '../utils/scqTestData.js'

// Characterization of the scqubits analysis tabs: the markup of each tab with a result, fresh and stale, the data handed to
// the charts, and the text of every CSV.

const charts = []
vi.mock('./LineChart.jsx', () => ({
  default: (props) => {
    charts.push(JSON.stringify({ ...props, xFormat: props.xFormat?.(1.23456789) }))
    return <div className="linechart" />
  },
}))
vi.mock('./Heatmap.jsx', () => ({
  default: (props) => {
    charts.push(JSON.stringify(props))
    return <div className="heatmap" />
  },
}))
const downloads = []
vi.mock('../utils/scqAnalysis.js', async (importActual) => ({
  ...(await importActual()),
  download: (name, text) => downloads.push({ name, text }),
}))

const [Q1] = DESCRIBE.subsystems
const KEY = 'qudes.schematic.scq.panel.v1'

beforeEach(() => {
  localStorage.clear()
  charts.length = 0
  downloads.length = 0
})
afterEach(() => vi.restoreAllMocks())

async function exercise(Tab, props, button) {
  const all = { doc: PAIR, info: DESCRIBE, catalog: CATALOG, ready: true, onProblem: () => {}, onSelectPart: () => {}, ...props }
  const { container, rerender } = render(<Tab {...all} />)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: button })))
  const fresh = container.innerHTML
  for (const b of screen.queryAllByRole('button', { name: 'CSV' })) fireEvent.click(b)
  rerender(<Tab {...all} doc={{ ...PAIR, name: 'changed' }} />)
  return { fresh, stale: container.innerHTML, charts: [...charts], downloads: [...downloads] }
}

describe('scqubits tabs', () => {
  it('spectrum of a subsystem', async () => {
    vi.spyOn(api.schematic.scq, 'spectrum').mockResolvedValue(SPECTRUM_Q1)
    expect(await exercise(ScqSpectrum, { target: 'Q1', sub: Q1 }, /Compute spectrum/)).toMatchSnapshot()
  })

  it('spectrum of the system', async () => {
    vi.spyOn(api.schematic.scq, 'spectrum').mockResolvedValue(SPECTRUM_SYSTEM)
    expect(await exercise(ScqSpectrum, { target: '__system__', sub: null }, /Compute spectrum/)).toMatchSnapshot()
  })

  it('matrix elements', async () => {
    vi.spyOn(api.schematic.scq, 'matrix').mockResolvedValue(MATRIX_Q1)
    expect(await exercise(ScqMatrix, { target: 'Q1', sub: Q1 }, /Matrix elements/)).toMatchSnapshot()
  })

  it.each([
    ['block', HAMILTONIAN_BLOCK],
    ['circuit', HAMILTONIAN_CIRCUIT],
  ])('hamiltonian of a %s', async (_, h) => {
    vi.spyOn(api.schematic.scq, 'hamiltonian').mockResolvedValue(h)
    expect(await exercise(ScqHamiltonian, { target: 'Q1', sub: Q1 }, /Show Hamiltonian/)).toMatchSnapshot()
  })

  it.each([
    ['1D', WAVE_1D],
    ['2D', WAVE_2D],
  ])('wavefunctions %s', async (_, w) => {
    vi.spyOn(api.schematic.scq, 'wavefunction').mockResolvedValue(w)
    expect(await exercise(ScqWave, { target: 'Q1', sub: Q1 }, /Plot wavefunction/)).toMatchSnapshot()
  })

  const TRANSITIONS = { ok: true, target: '__system__', param: SWEEP_SPECTRUM.param, x: [10, 15, 20], subsystems: ['Q1', 'R1'], photon_number: 2, transitions: [{ initial: [0, 0], final: [1, 0], y: [1, 2, 3] }, { initial: [0, 0], final: [0, 1], y: [4, 5, 6] }] }
  const MATELEM = { ok: true, target: 'Q1', param: SWEEP_SPECTRUM.param, x: [10, 15, 20], operator: 'n_operator', levels: 3, abs: [[[0, 1, 0], [1, 0, 2], [0, 2, 0]], [[0, 1.5, 0], [1.5, 0, 2.5], [0, 2.5, 0]], [[0, 2, 0], [2, 0, 3], [0, 3, 0]]] }
  const DISP = { ok: true, target: 'Q1', param: SWEEP_SPECTRUM.param, x: [10, 15, 20], dispersion: 'ng', transition: [0, 1], dispersion_values: [1e-3, 1e-4, 1e-5], reference: { 'Q1.EC': 0.3 } }
  it.each([
    ['spectrum', { kind: 'spectrum', subtract: true }, SWEEP_SPECTRUM, null],
    ['transitions', { kind: 'transitions' }, TRANSITIONS, null],
    ['map', { kind: 'map' }, SWEEP_MAP, null],
    ['matelem', { kind: 'matelem', pairs: '0-1, 1-2, 5-6' }, MATELEM, Q1],
    ['dispersion', { kind: 'dispersion', ratio: true }, DISP, Q1],
    ['dispersion (no ratio)', { kind: 'dispersion' }, DISP, Q1],
  ])('sweep: %s', async (_, cfg, res, sub) => {
    localStorage.setItem(KEY, JSON.stringify({ sweep: cfg, sweepAxes: { a: { id: 'Q1.EJ', start: '10', stop: '20', points: '3' }, b: { id: 'Q1.EC', start: '0.2', stop: '0.3', points: '2' } } }))
    vi.spyOn(api.schematic.scq, 'sweep').mockResolvedValue(res)
    expect(await exercise(ScqSweep, { target: sub ? 'Q1' : '__system__', sub }, /Run sweep/)).toMatchSnapshot()
  })

  it('coherence at a point and against a parameter', async () => {
    const CURVE = { ok: true, target: 'Q1', levels: [0, 1], unit: 'ns', param: { id: 'Q1.EJ', label: 'Q1 Josephson energy EJ', unit: '' }, x: [10, 15], series: [{ channel: 't1_capacitive', kind: 't1', y: [3e4, 2e4] }], t1_effective: [3e4, 2e4], tphi_effective: [null, null], t2_effective: [6e4, 4e4] }
    localStorage.setItem(KEY, JSON.stringify({ coherence: { on: { t1_capacitive: true } }, coherenceAxis: { id: 'Q1.EJ', start: '10', stop: '15', points: '2' } }))
    const spy = vi.spyOn(api.schematic.scq, 'coherence').mockResolvedValueOnce(COHERENCE).mockResolvedValueOnce(CURVE)
    const all = { doc: PAIR, info: DESCRIBE, catalog: CATALOG, target: 'Q1', sub: Q1, ready: true, onProblem: () => {}, onSelectPart: () => {} }
    const { container, rerender } = render(<ScqCoherence {...all} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Compute coherence' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Coherence vs parameter' })))
    const fresh = container.innerHTML
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }))
    rerender(<ScqCoherence {...all} doc={{ ...PAIR, name: 'changed' }} />)
    expect({ fresh, stale: container.innerHTML, charts, downloads, sent: spy.mock.calls.map((c) => c.slice(1)) }).toMatchSnapshot()
  })

  it('units and about', async () => {
    vi.spyOn(api.schematic.scq, 'about').mockResolvedValue(ABOUT)
    const convert = vi
      .spyOn(api.schematic.scq, 'convert')
      .mockResolvedValueOnce({ ok: true, GHz: 5, MHz: 5000, K: 0.24, eV: 2e-5, period_ns: 0.2, omega_rad_per_ns: 31.4 })
      .mockResolvedValueOnce({ ok: true, EC_GHz: 0.242, C_fF: 80 })
      .mockResolvedValueOnce({ ok: false, error: 'bad value' })
      .mockRejectedValueOnce(new Error('offline'))
    const { container } = render(<ScqTools />)
    await screen.findByTestId('scq-about')
    const [freq, phys] = screen.getAllByRole('button', { name: /Convert/ })
    await act(async () => fireEvent.click(freq))
    await act(async () => fireEvent.click(phys))
    const done = container.innerHTML
    await act(async () => fireEvent.click(freq))
    const failed = container.innerHTML
    await act(async () => fireEvent.click(phys))
    expect({ done, failed, offline: container.innerHTML, sent: convert.mock.calls }).toMatchSnapshot()
  })
})
